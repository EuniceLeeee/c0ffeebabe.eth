import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { classifyJsonRpcSubmissionReceipt } from "../../shared/builder-observations.js";
import { sendBundleToBuilder, type BuilderEndpoint } from "../../submitter.js";
import { BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import {
  brandCompiledExecutionLeg,
  brandExecutionLegSession,
} from "../execution/execution-leg-policy.js";
import { BackrunRouteCompilerImpl } from "../backrun/backrun-route-compiler.js";
import type { BackrunBlockHeader } from "../backrun/types.js";
import {
  VictimOverlayEvaluator,
  type BackrunEvaluatedWave,
} from "../backrun/victim-evaluator.js";
import { familyHasUniqueDirectionProgram } from "./protocol-acceptance-test.js";
import { computeEdgePricingDigests } from "../blockscan-live-continuation.js";
import { parseBlockScanObservedHeader, observedBlockTopLevelTargets } from "../blockscan-observed-header.js";
import { readBlockTouchedStateKeys } from "../blockscan-touched-state.js";
import {
  BuilderBundleExecutor,
  type StateStreamWaveDispositionEvent,
} from "../execution/builder-bundle-channel.js";
import { DEFAULT_BUILDER_STATE_STREAM_URL } from "../orderflow/builder-state-stream-source.js";
import {
  evaluateRule4RefreshCompleteness,
  resolveEdgeGroundTruthFromSubtrees,
  type EdgeGroundTruthRefreshFact,
} from "../parquet-edge-touch-bindings.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { blockScanEdgeKey } from "../venues/blockscan-state-capability.js";
import { edgeInstanceKey } from "../venues/route-instance-identity.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";
import {
  DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
  computeStateStreamEffectiveDeadlineMs,
} from "../runtime/builder-state-stream-trigger.js";
import { createNativeStateStreamRuntime } from "../simulator/rust-revm-state-bridge.js";
import type { StateStreamRuntimeConfigV15 } from "../simulator/state-stream-contracts.js";
import { importReadyPackageToIsolatedDir, verifyReadyPackage } from "../runtime/sql-ready-builder.js";
import {
  claimInstanceKey,
  writeClaimBindingStoreSync,
  writeClaimInstancesAndManifest,
  writeClaimTouchBindingsTableSync,
} from "../sql-claim-tables.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { sealSqlLiveInput } from "../sql-live-input-cli.js";
import {
  resolveVerifiedClaimBindingsFromEnvOrReceipt,
  resolveVerifiedClaimTouchBindingsFromEnvOrReceipt,
} from "../sql-live-intake.js";
import { loadLiveSqlTables } from "../sql-live-tables.js";
import { StrictCurrentRuntimeCoordinator } from "../strict-current-runtime-coordinator.js";
import { productionPoolLogScopes } from "../venues/production-pool-log-scopes.js";

const sha256Hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

function makeValidMinimalFundingDoc(fromBlock: number, toBlock: number, cutoffHash: string) {
  // Real Balancer V2 flashLoan (0x5c38449e) on 0xba12222222228d8ba445958a75a0704d566bf2c8 for WETH
  const balVault = "0xba12222222228d8ba445958a75a0704d566bf2c8";
  const weth = ADDR.WETH.toLowerCase();
  const iface = new ethers.Interface([
    "function flashLoan(address recipient, address[] tokens, uint256[] amounts, bytes userData)",
  ]);
  const calldata = iface.encodeFunctionData("flashLoan", [
    "0x1111111111111111111111111111111111111111",
    [weth],
    [1000000000000000000n],
    "0x",
  ]);
  const callbackSel = new ethers.Interface([
    "function receiveFlashLoan(address[],uint256[],uint256[],bytes)",
  ]).getFunction("receiveFlashLoan")!.selector;
  return {
    format: "sql-live-funding/v1",
    chainId: 1,
    window: {
      chainId: 1,
      fromBlock,
      toBlock,
      headHash: cutoffHash,
    },
    sourceCoverage: {
      firstBlock: String(fromBlock),
      lastBlock: String(toBlock),
      head: cutoffHash,
      activeHashes: String(toBlock - fromBlock + 1),
      transactions: "10",
      distinctTx: "10",
      missingTraces: "0",
    },
    rows: [
      {
        selector: "0x5c38449e",
        provider: balVault,
        asset: weth,
        callback: callbackSel,
        input: calldata,
        block_number: toBlock,
        block_hash: cutoffHash,
        tx_hash: "0x" + "aa".repeat(32),
        transaction_index: 1,
        trace_address: "0",
        callback_path: "0,1",
        observations: 5,
        offerKey: "", // filled dynamically below if needed
      },
    ],
    failures: [],
  };
}

test("F01: importReadyPackageToIsolatedDir preserves v2 as v2 and imports v3 claims (canonical & external paths) independently of source dir", async () => {
  const workRoot = mkdtempSync(join(tmpdir(), "f01-ready-import-"));
  try {
    const fromBlock = 100;
    const toBlock = 105;
    const cutoffHash = "0x" + "cc".repeat(32);

    // Load a real funding row offerKey from existing funding helper
    const { fundingBindingsFromCall, selectorFundingInstanceKey } = await import(
      "../venues/selector-native-funding-definition.js"
    );
    const { selectorAssetOfferKey } = await import("../venues/selector-execution-keys.js");
    const { GENERATED_PRODUCTION_FAMILY_ENTRIES } = await import(
      "../generated/production-family-entries.generated.js"
    );
    const balMod = GENERATED_PRODUCTION_FAMILY_ENTRIES.map((e) => e.module.selectorFamilyModule).find(
      (m) => m.definition.selector === "0x5c38449e",
    )!;
    const fundDoc = makeValidMinimalFundingDoc(fromBlock, toBlock, cutoffHash);
    const binding = fundingBindingsFromCall(balMod.definition as any, 1, {
      target: fundDoc.rows[0]!.provider,
      calldata: fundDoc.rows[0]!.input,
    })[0]!;
    fundDoc.rows[0]!.offerKey = selectorAssetOfferKey(selectorFundingInstanceKey(binding), {
      address: binding.asset,
    });

    const sampleEdge: SqlPriceEdge = {
      candidateInstanceKey: "",
      chainId: 1,
      selector: "0x128acb08",
      poolAddress: "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640",
      poolNamespace: null,
      poolId: null,
      tokenIn: ADDR.WETH.toLowerCase(),
      tokenInId: null,
      tokenOut: ADDR.USDC.toLowerCase(),
      tokenOutId: null,
    };
    (sampleEdge as { candidateInstanceKey: string }).candidateInstanceKey = sqlDirectionId(sampleEdge);
    const edgeGz = zlib.gzipSync(Buffer.from(JSON.stringify(sampleEdge) + "\n", "utf8"));
    const edgeSha = sha256Hex(edgeGz);

    // 1. V2 Ready package stays V2 after isolated import
    const srcV2Dir = join(workRoot, "src-v2");
    mkdirSync(srcV2Dir, { recursive: true });
    writeFileSync(join(srcV2Dir, "edges-custom.ndjson.gz"), edgeGz);
    writeFileSync(
      join(srcV2Dir, "swap-manifest.json"),
      JSON.stringify({
        format: "ready-fixed-edges/v1",
        edgeFile: "edges-custom.ndjson.gz",
        edgeSha256: edgeSha,
        rows: 1,
        fromBlock,
        toBlock,
        cutoffHash,
      }) + "\n",
    );
    writeFileSync(join(srcV2Dir, "funding-custom.json"), JSON.stringify(fundDoc) + "\n");
    await sealSqlLiveInput({
      manifest: join(srcV2Dir, "swap-manifest.json"),
      funding: join(srcV2Dir, "funding-custom.json"),
      out: join(srcV2Dir, "sql-live-input.json"),
    });

    const destRootV2 = join(workRoot, "dest-v2-root");
    const importedV2 = await importReadyPackageToIsolatedDir({
      sourceReadyDir: srcV2Dir,
      targetReadyRoot: destRootV2,
      subDirName: "pkg-v2",
    });
    rmSync(srcV2Dir, { recursive: true, force: true });
    const loadedV2 = await loadLiveSqlTables(importedV2.inputPath, importedV2.inputSha256);
    assert.equal(loadedV2.format, "sql-live-input/v2");
    assert.equal(importedV2.claimRows, undefined);

    // 2. V3 Ready package (both canonical AND non-canonical external relative paths + claim-bindings + claim-touch-bindings)
    const srcV3External = join(workRoot, "src-v3-ext");
    const srcV3Nested = join(srcV3External, "sub");
    mkdirSync(srcV3Nested, { recursive: true });
    writeFileSync(join(srcV3Nested, "candidate-instances.ndjson.gz"), edgeGz);
    writeFileSync(
      join(srcV3Nested, "fixed-edge-manifest.json"),
      JSON.stringify({
        format: "ready-fixed-edges/v1",
        edgeFile: "candidate-instances.ndjson.gz",
        edgeSha256: edgeSha,
        rows: 1,
        fromBlock,
        toBlock,
        cutoffHash,
      }) + "\n",
    );
    writeFileSync(join(srcV3Nested, "funding.json"), JSON.stringify(fundDoc) + "\n");

    const claimTarget = "0x6db0fe375ccb8ac3c2a0984d678bcd99981ddcb6";
    const cKey = claimInstanceKey({
      chainId: 1,
      selector: "0xbc25cf77",
      target: claimTarget,
      poolNamespace: null,
      poolId: null,
      tokenOut: ADDR.WETH.toLowerCase(),
    });
    const claimWritten = await writeClaimInstancesAndManifest({
      outDir: srcV3Nested,
      fromBlock,
      toBlock,
      cutoffHash,
      selectors: ["0xbc25cf77"],
      claimCensus: {
        "0xbc25cf77": {
          selectorTxCount: 10,
          coveredTxCount: 9,
          fullyCoveredTxCount: 9,
          classifiedExcludedTxCount: 1,
          uncoveredTargets: [],
        },
      },
      instances: [
        {
          claimInstanceKey: cKey,
          familyId: "selector-bc25cf77",
          chainId: 1,
          selector: "0xbc25cf77",
          target: claimTarget,
          poolNamespace: null,
          poolId: null,
          tokenOut: ADDR.WETH.toLowerCase(),
          observations: 2,
          witnesses: [
            {
              blockNumber: toBlock,
              blockHash: cutoffHash,
              txHash: "0x" + "bb".repeat(32),
              transactionIndex: 2,
              traceAddress: "0",
              calldata: "0xbc25cf77" + "00".repeat(20) + "11".repeat(12),
              recipient: "0x1111111111111111111111111111111111111111",
              amountOutRaw: "1000",
              netClaimRaw: "1000",
              prepaidInRaw: "0",
            },
          ],
        },
      ],
    });
    const cbWritten = writeClaimBindingStoreSync(join(srcV3External, "claim-bindings.json"), {
      format: "claim-bindings/v1",
      chainId: 1,
      anchorBlock: toBlock,
      anchorBlockHash: cutoffHash,
      sourceClaimsSha256: claimWritten.claimSha256,
      entries: {
        [cKey]: {
          claimInstanceKey: cKey,
          selector: "0xbc25cf77",
          target: claimTarget,
          poolNamespace: null,
          poolId: null,
          tokenOut: ADDR.WETH.toLowerCase(),
          programKey: "v2-skim",
          programId: "v2-skim",
          programHash: "a".repeat(64),
          sideKey: "token0",
          actionGroupKey: `claim:0xbc25cf77:${claimTarget}`,
          anchorBlock: toBlock,
          anchorBlockHash: cutoffHash,
        },
      },
    });
    writeClaimTouchBindingsTableSync(join(srcV3External, "claim-touch-bindings.ndjson.gz"), {
      sourceClaimsSha256: claimWritten.claimSha256,
      sourceClaimBindingsSha256: cbWritten.sha256,
      fromBlock,
      toBlock,
      rows: [
        {
          claimInstanceKey: cKey,
          selector: "0xbc25cf77",
          target: claimTarget,
          touches: [],
          resourceKeys: [],
          quarantined: false,
        },
      ],
    });

    // Seal non-canonical input in parent dir referencing sub/...
    await sealSqlLiveInput({
      manifest: join(srcV3Nested, "fixed-edge-manifest.json"),
      funding: join(srcV3Nested, "funding.json"),
      claims: claimWritten.manifestPath,
      out: join(srcV3External, "sql-live-input.json"),
    });

    const destRootV3 = join(workRoot, "dest-v3-root");
    const destRootV3Canon = join(workRoot, "dest-v3-canon-root");
    const importedNonCanon = await importReadyPackageToIsolatedDir({
      sourceReadyDir: srcV3External,
      targetReadyRoot: destRootV3,
      subDirName: "pkg-v3-noncanon",
    });
    // Also test canonical re-import from importedNonCanon -> pkg-v3-canon in disjoint target root
    const importedCanon = await importReadyPackageToIsolatedDir({
      sourceReadyDir: importedNonCanon.readyDir,
      targetReadyRoot: destRootV3Canon,
      subDirName: "pkg-v3-canon",
    });

    // Delete original source completely to prove 100% isolated self-containment!
    rmSync(srcV3External, { recursive: true, force: true });

    for (const [pkg, root] of [
      [importedNonCanon, destRootV3],
      [importedCanon, destRootV3Canon],
    ] as const) {
      const verified = await verifyReadyPackage(pkg.readyDir, { readyRoot: root });
      assert.equal(verified.claimRows, 1);
      const loaded = await loadLiveSqlTables(verified.inputPath, verified.inputSha256);
      assert.equal(loaded.format, "sql-live-input/v3");
      assert.equal(loaded.claimInstances.length, 1);
      assert.equal(loaded.claimManifest?.claimCensus?.["0xbc25cf77"]?.coveredTxCount, 9);

      const isolatedEnv = { SEARCHER_READY_ROOT: pkg.readyDir };
      const cb = resolveVerifiedClaimBindingsFromEnvOrReceipt({
        env: isolatedEnv,
        sqlInputPath: verified.inputPath,
        enforceClaimArtifacts: false,
        enforceSourceClaimsSha256: loaded.claimTableSha256,
      });
      assert.ok(cb, "claim-bindings.json must load inside isolated SEARCHER_READY_ROOT");
      const ctb = resolveVerifiedClaimTouchBindingsFromEnvOrReceipt({
        env: isolatedEnv,
        sqlInputPath: verified.inputPath,
        enforceClaimArtifacts: false,
        enforceSourceClaimsSha256: loaded.claimTableSha256,
        enforceSourceClaimBindingsSha256: cb!.sha256,
      });
      assert.ok(ctb, "claim-touch-bindings.ndjson.gz must load inside isolated SEARCHER_READY_ROOT");
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
});

test("F02 + F03 + F04: strict non-Titan JSON-RPC receipts, per-endpoint sendStartedAtMs/responseAtMs, pre-wire beforeSend abort after async auth, slot cutoff grace=0, quote withdrawal & keepalive version safety", async () => {
  const wallet = ethers.Wallet.createRandom();
  const builderWithAuth: BuilderEndpoint = {
    name: "buildernet",
    url: "https://rpc.buildernet.org",
    authSigner: true,
    supportsCancel: true,
  };

  // 1. F02: HTTP 200 HTML / missing result / null result must NOT return accepted: true
  for (const badBody of ["200 OK", "{}", '{"jsonrpc":"2.0","id":1}', '{"jsonrpc":"2.0","id":1,"result":null}']) {
    const res = await sendBundleToBuilder(
      builderWithAuth,
      { txs: ["0x02f800"], blockNumber: "0x100" },
      wallet,
      null,
      {
        txHash: "0x" + "11".repeat(32),
        submissionId: "sub-1",
        targetBlock: 256,
        fetch: async () => new Response(badBody, { status: 200 }),
      },
    );
    assert.equal(res.accepted, false);
    assert.equal(res.receiptStatus, "unconfirmed");
    assert.equal(typeof res.sendStartedAtMs, "number");
    assert.equal(typeof res.responseAtMs, "number");
  }

  // 2. F04: beforeSend abort AFTER async X-Flashbots-Signature prevents HTTP fetch completely
  let expiredDuringAuth = false;
  let fetchCalled = false;
  const origSign = wallet.signMessage.bind(wallet);
  (wallet as { signMessage: typeof wallet.signMessage }).signMessage = async (msg) => {
    const sig = await origSign(msg);
    expiredDuringAuth = true; // quote expires or slot deadline passes while signing header!
    return sig;
  };
  await assert.rejects(
    sendBundleToBuilder(
      builderWithAuth,
      { txs: ["0x02f800"], blockNumber: "0x100" },
      wallet,
      null,
      {
        txHash: "0x" + "22".repeat(32),
        submissionId: "sub-2",
        targetBlock: 256,
        beforeSend: () => {
          if (expiredDuringAuth) throw new Error("pre_wire_aborted:slot_deadline_exceeded");
        },
        fetch: async () => {
          fetchCalled = true;
          return new Response('{"jsonrpc":"2.0","id":1,"result":{"bundleHash":"0x' + "aa".repeat(32) + '"}}', { status: 200 });
        },
      },
    ),
    /pre_wire_aborted:slot_deadline_exceeded/,
  );
  assert.equal(fetchCalled, false, "HTTP fetch must never fire if quote/slot expired during async header signing");

  // 3. F04: Slot deadline with grace=0 and beacon missed-slot calculation
  const headTs = 1_606_824_023 + 10_000 * 12;
  const d0 = computeStateStreamEffectiveDeadlineMs({
    earliestExpiresAtMs: (headTs + 15) * 1_000,
    headTimestampSec: headTs,
    targetSlot: 10_001,
    slotCutoffGraceMs: 0,
  });
  assert.equal(d0.slotDeadlineMs, (headTs + 12) * 1_000);
  assert.equal(d0.effectiveDeadlineMs, (headTs + 12) * 1_000);

  const dMissedSlot = computeStateStreamEffectiveDeadlineMs({
    earliestExpiresAtMs: (headTs + 30) * 1_000,
    headTimestampSec: headTs,
    targetSlot: 10_002, // slot 10_001 was missed -> targetSlot is +24s!
    slotCutoffGraceMs: 250,
  });
  assert.equal(dMissedSlot.slotDeadlineMs, (headTs + 24) * 1_000 + 250);

  // 4. F04 S3: Rust NativeStateStreamRuntime — Keepalive preserves venueQuoteVersion without
  // reviving withdrawn quotes, and authoritative validateQuoteDependencies blocks stale/expired waves
  const f04Dir = mkdtempSync(join(tmpdir(), "astra-f04-"));
  const poolA = "0x111111111111111111111111111111111111111a";
  const poolB = "0x222222222222222222222222222222222222222b";
  const oracleA = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
  const slotA = "0x" + "01".repeat(32);
  const t0Ms = 1_800_000_000_000;
  const head: BackrunBlockHeader = {
    number: 500,
    hash: "0x" + "55".repeat(32),
    parentHash: "0x" + "44".repeat(32),
    timestamp: Math.floor(t0Ms / 1_000),
    baseFeePerGas: 100_000_000n,
    gasLimit: 36_000_000n,
    gasUsed: 18_000_000n,
  };
  const f04Cfg: StateStreamRuntimeConfigV15 = {
    runId: "astra-f04",
    chainId: 1,
    enableNetwork: false,
    streams: [
      {
        streamName: "bombora",
        wsUrl: DEFAULT_BUILDER_STATE_STREAM_URL,
        wsHeaders: {},
        feeRecipientSpec: { kind: "default_coinbase" },
        venueTtlMs: 1_500,
        strictWireProtocol: true,
      },
    ],
    multiCyclePackingEnabled: false,
    coarseGridWeth: DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
    requireTrustedMetadataForWave: true,
    slotCutoffGraceMs: 250,
    evalTimeoutMs: 500,
    minNetProfitWei: "1000000000000",
    authorizedRunDir: f04Dir,
    maxProbeEdges: 60,
    fineTopK: 28,
    watchdogTimeoutMs: 0,
    emitLiveCandidateLogs: false,
    reconnectBaseMs: 500,
    reconnectMaxMs: 15_000,
    handshakeTimeoutMs: 10_000,
    ttlSweepIntervalMs: 500,
    protectedAddresses: [],
  };
  const nativeRt = createNativeStateStreamRuntime(f04Cfg);
  try {
    nativeRt.commitBlockState({
      chainId: 1,
      headNumber: head.number,
      headHash: head.hash,
      parentHash: head.parentHash ?? `0x${"44".repeat(32)}`,
      headTimestampSec: head.timestamp,
      baseFeePerGasWei: head.baseFeePerGas.toString(),
      nextBaseFeeWei: head.baseFeePerGas.toString(),
      gasLimit: 36_000_000,
      gasUsed: 18_000_000,
      targetBlock: 501,
      graphGeneration: 500,
      wethAddress: ADDR.WETH.toLowerCase(),
      executorAddress: "0x3333333333333333333333333333333333333333",
      ownerAddress: "0x4444444444444444444444444444444444444444",
      executionAdapterTag: "astra-f04",
      propAmmR2Probes: [],
      propAmmPricedEdgesByAddress: { [poolA]: ["edge-a"] },
      propAmmStateDiffEdgesByAddress: { [oracleA]: ["edge-a"] },
      activeLegVersions: {},
      tokenToWethRatios: {},
      refreshedQuotes: [],
      blockTouchedStateKeys: [],
    });
    nativeRt.notifyStreamConnectivity("bombora", true, "ws_open", t0Ms);

    const makeMakerFrame = (maker: string, pool: string, slotVal: string, tsMs: number) =>
      JSON.stringify({
        venues: [
          {
            maker,
            quoteAddress: pool,
            blockNumber: 501,
            slot: 9001,
            timestamp: tsMs * 1_000_000,
            pricedAddresses: [pool],
            stateOverride: { [oracleA]: { stateDiff: { [slotA]: slotVal } } },
          },
        ],
      });

    nativeRt.ingestFramePayload("bombora", makeMakerFrame("MakerA", poolA, "0x10", t0Ms), t0Ms);
    const vks = nativeRt.resolvePropAmmVenueKeysForEdges("bombora", ["edge-a"]);
    const vkA = vks[0] ?? `quote:${poolA}`;
    const pinnedV1: ReadonlyArray<readonly [string, number]> = [[vkA, 1]];

    // Same-content keepalive preserves version=1
    nativeRt.ingestFramePayload("bombora", makeMakerFrame("MakerA", poolA, "0x10", t0Ms + 100), t0Ms + 100);
    assert.equal(
      nativeRt.validateQuoteDependencies({
        streamName: "bombora",
        targetBlock: 501,
        headHash: head.hash,
        graphGeneration: 500,
        connectionEpoch: 1,
        pinnedVenueVersions: pinnedV1,
        sharedStateVersions: [],
        quoteExpiryMs: t0Ms + 1_500,
        frameDeadlineMs: t0Ms + 1_500,
        nowMs: t0Ms + 200,
      }).valid,
      true,
      "same-content keepalive must keep venueQuoteVersion valid",
    );

    // Expired quote / stale target block / stale connection epoch fail closed
    assert.equal(
      nativeRt.validateQuoteDependencies({
        streamName: "bombora",
        targetBlock: 501,
        headHash: head.hash,
        graphGeneration: 500,
        connectionEpoch: 1,
        pinnedVenueVersions: pinnedV1,
        sharedStateVersions: [],
        quoteExpiryMs: t0Ms + 1_500,
        frameDeadlineMs: t0Ms + 1_500,
        nowMs: t0Ms + 1_500,
      }).valid,
      false,
      "expired quote must fail closed",
    );
    assert.equal(
      nativeRt.validateQuoteDependencies({
        streamName: "bombora",
        targetBlock: 500,
        headHash: head.hash,
        graphGeneration: 500,
        connectionEpoch: 1,
        pinnedVenueVersions: pinnedV1,
        sharedStateVersions: [],
        quoteExpiryMs: t0Ms + 1_500,
        frameDeadlineMs: t0Ms + 1_500,
        nowMs: t0Ms + 200,
      }).valid,
      false,
      "stale targetBlock must fail closed",
    );
    assert.equal(
      nativeRt.validateQuoteDependencies({
        streamName: "bombora",
        targetBlock: 501,
        headHash: head.hash,
        graphGeneration: 500,
        connectionEpoch: 0,
        pinnedVenueVersions: pinnedV1,
        sharedStateVersions: [],
        quoteExpiryMs: t0Ms + 1_500,
        frameDeadlineMs: t0Ms + 1_500,
        nowMs: t0Ms + 200,
      }).valid,
      false,
      "stale connectionEpoch must fail closed",
    );

    // Quote Y mutates slot to 0x20 -> bumps venueQuoteVersion so v1 fails closed!
    nativeRt.ingestFramePayload("bombora", makeMakerFrame("MakerA", poolA, "0x20", t0Ms + 250), t0Ms + 250);
    assert.equal(
      nativeRt.validateQuoteDependencies({
        streamName: "bombora",
        targetBlock: 501,
        headHash: head.hash,
        graphGeneration: 500,
        connectionEpoch: 1,
        pinnedVenueVersions: pinnedV1,
        sharedStateVersions: [],
        quoteExpiryMs: t0Ms + 1_500,
        frameDeadlineMs: t0Ms + 1_500,
        nowMs: t0Ms + 300,
      }).valid,
      false,
      "mutated quote must invalidate prior venueQuoteVersion",
    );

    // 5. F03: Wave terminal disposition tracking + dequeueGuard enforcement on BuilderBundleExecutor
    const dispositions: StateStreamWaveDispositionEvent[] = [];
    const exec = new BuilderBundleExecutor({
      bundleMode: "state-stream-atomic",
      builders: [builderWithAuth],
      dryRun: true,
      onWaveDisposition: (ev) => dispositions.push(ev),
    });
    const sampleWave: BackrunEvaluatedWave = {
      wave: 1,
      victimTxHash: ethers.id("disp-test"),
      targetBlock: 501,
      replacementUuid: "state-stream:bombora:501",
      edgeIds: ["edge-a"],
      amountInWeth: 10n ** 18n,
      executeCalldataHex: "0x061cf19405",
      sweepCalldataHex: "0x061cf19405",
      expectedGrossProfitWeth: 200_000_000_000_000n,
      expectedBaseGasCostWei: 20_000_000_000_000n,
      coinbaseBidWei: 150_000_000_000_000n,
      expectedNetProfitWei: 30_000_000_000_000n,
      gasUsed: 200_000n,
      nextBaseFeePerGas: 100_000_000n,
      evalMs: 4,
    };
    const pinnedV2: ReadonlyArray<readonly [string, number]> = [[vkA, 2]];
    const checkV2 = (nowMs: number) => {
      const r = nativeRt.validateQuoteDependencies({
        streamName: "bombora",
        targetBlock: 501,
        headHash: head.hash,
        graphGeneration: 500,
        connectionEpoch: 1,
        pinnedVenueVersions: pinnedV2,
        sharedStateVersions: [],
        quoteExpiryMs: t0Ms + 1_750,
        frameDeadlineMs: t0Ms + 1_750,
        nowMs,
      });
      return r.valid ? null : r.reason || "quote_dependency_stale";
    };
    assert.equal(checkV2(t0Ms + 350), null);
    await exec.enqueueStateStreamWave(sampleWave, {
      streamName: "bombora",
      snapshotSeq: 2,
      dequeueGuard: () => checkV2(t0Ms + 350),
    });
    await exec.enqueueStateStreamWave(sampleWave, { streamName: "bombora", snapshotSeq: 3 }); // non-improving bid!
    assert.equal(dispositions.length, 2);
    assert.equal(dispositions[0]!.disposition, "dry_run_logged");
    assert.equal(dispositions[1]!.disposition, "dropped_bid_step");

    // Withdrawal + re-quote never resurrects withdrawn v2 bundle!
    nativeRt.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          { maker: null, quoteAddress: poolA, blockNumber: 501 },
          {
            maker: "MakerB",
            quoteAddress: poolB,
            blockNumber: 501,
            slot: 9001,
            timestamp: (t0Ms + 400) * 1_000_000,
            pricedAddresses: [poolB],
            stateOverride: { [oracleA]: { stateDiff: { [slotA]: "0x20" } } },
          },
        ],
      }),
      t0Ms + 400,
    );
    assert.notEqual(checkV2(t0Ms + 400), null, "withdrawal must invalidate queued v2 wave");
    nativeRt.ingestFramePayload("bombora", makeMakerFrame("MakerA", poolA, "0x20", t0Ms + 450), t0Ms + 450);
    assert.notEqual(checkV2(t0Ms + 450), null, "reposting cannot revive a withdrawn v2 wave");

    // Disconnect invalidates immediately
    nativeRt.notifyStreamConnectivity("bombora", false, "ws_closed", t0Ms + 500);
    assert.notEqual(checkV2(t0Ms + 500), null, "stream disconnect must fail closed");

    // 6. F04: Slot deadline exceeded check (zero 60s heuristic)
    const slotDeadlines = computeStateStreamEffectiveDeadlineMs({
      earliestExpiresAtMs: (head.timestamp + 20) * 1_000,
      headTimestampSec: head.timestamp,
      targetSlot: null,
      slotCutoffGraceMs: 250,
    });
    assert.equal(slotDeadlines.slotDeadlineMs, (head.timestamp + 12) * 1_000 + 250);
    assert.equal(slotDeadlines.effectiveDeadlineMs, (head.timestamp + 12) * 1_000 + 250);
  } finally {
    nativeRt.stop();
    rmSync(f04Dir, { recursive: true, force: true });
  }
});

test("F05: unified SEARCHER_EFFECTIVE_FAILURE_DISABLE_MODE supports startup-only (default: !everQuoted disabled immediately, everQuoted exempt, continuation restore preserves everQuoted), always, and off", () => {
  const mkPricing = (
    blockNum: number,
    edges: readonly TokenEdge[],
    statuses: Readonly<Record<string, "quoted" | "quote-failed" | "no-output" | "unsupported" | "missing-valuation">>,
  ) => {
    const rows = new Map<string, any>();
    const sourceHash = "0x" + blockNum.toString(16).padStart(64, "0");
    for (const e of edges) {
      const eKey = blockScanEdgeKey(e);
      const st = statuses[e.adapterId]!;
      rows.set(eKey, {
        edgeId: eKey,
        status: st,
        effectiveMid: st === "quoted" ? 1 : null,
        tokenIn: e.tokenIn,
        tokenOut: e.tokenOut,
        instanceKey: edgeInstanceKey(e),
        amountIn: st === "missing-valuation" ? null : 10_000n,
        amountOut: st === "quoted" ? 10_000n : null,
      });
    }
    return {
      sourceBlock: blockNum,
      sourceBlockHash: sourceHash,
      generation: 1,
      graph: { edges },
      pricingFamilyIdByEdgeKey: new Map(edges.map((e) => [blockScanEdgeKey(e), "selector-95991276"])),
      pricingStateKeyByEdgeKey: new Map(edges.map((e) => [blockScanEdgeKey(e), `state:${e.target}`])),
      perBlockRefreshStateKeys: [],
      effectiveMids: {
        source: { number: blockNum, hash: sourceHash, generation: 1 },
        reference: "default" as const,
        referenceWethInput: 1n,
        complete: true,
        wallMs: 0,
        rows,
      },
    };
  };

  const psmEdge: TokenEdge = {
    adapterId: "candidate-edge:v1:" + "1".repeat(64),
    target: "0x89b78cfa322f6c5de0abceecab66aee45393cc5a",
    tokenIn: ADDR.USDC.toLowerCase(),
    tokenOut: "0x6b175474e89094c44da98b954eedeac495271d0f",
    slotKind: "swap",
    leavesStandingPosition: false,
  };
  const zombieEdge: TokenEdge = {
    adapterId: "candidate-edge:v1:" + "2".repeat(64),
    target: "0x000000000000000000000000000000000000dead",
    tokenIn: ADDR.WETH.toLowerCase(),
    tokenOut: ADDR.USDC.toLowerCase(),
    slotKind: "swap",
    leavesStandingPosition: false,
  };
  const lateZombieEdge: TokenEdge = {
    adapterId: "candidate-edge:v1:" + "9".repeat(64),
    target: "0x000000000000000000000000000000000000beef",
    tokenIn: ADDR.USDC.toLowerCase(),
    tokenOut: ADDR.WETH.toLowerCase(),
    slotKind: "swap",
    leavesStandingPosition: false,
  };
  const sharedEdges = Object.freeze([psmEdge, zombieEdge, lateZombieEdge]);
  const prevEnv = process.env.SEARCHER_EFFECTIVE_FAILURE_DISABLE_MODE;

  try {
    // 1. Default startup-only mode
    delete process.env.SEARCHER_EFFECTIVE_FAILURE_DISABLE_MODE;
    const coord = new StrictCurrentRuntimeCoordinator({} as any) as any;
    const index = coord.effectiveInstanceIndexFor(
      mkPricing(26629255, sharedEdges, {
        [psmEdge.adapterId]: "quoted",
        [zombieEdge.adapterId]: "quote-failed",
        [lateZombieEdge.adapterId]: "missing-valuation",
      }),
    );
    const psmGroupKey = index.groupKeyByEdgeId.get(blockScanEdgeKey(psmEdge));
    const zombieGroupKey = index.groupKeyByEdgeId.get(blockScanEdgeKey(zombieEdge));
    const lateZombieGroupKey = index.groupKeyByEdgeId.get(blockScanEdgeKey(lateZombieEdge));

    // Block 26629255 (cold startup): PSM quoted -> everQuoted; zombieEdge quote-failed -> disabled immediately; lateZombie missing-valuation -> pending
    const p255 = mkPricing(26629255, sharedEdges, {
      [psmEdge.adapterId]: "quoted",
      [zombieEdge.adapterId]: "quote-failed",
      [lateZombieEdge.adapterId]: "missing-valuation",
    });
    coord.recordFailedEffectiveInstances(p255);
    coord.publishedPricing = p255;
    assert.equal(coord.disabledEffectiveInstances.has(zombieGroupKey), true, "!everQuoted cold zombie must disable immediately");
    assert.equal(coord.disabledEffectiveInstances.has(psmGroupKey), false);
    assert.equal(coord.disabledEffectiveInstances.has(lateZombieGroupKey), false);

    // Block 26629256 (native delta): PSM hits transient quote-failed/no-output (exempt because everQuoted),
    // while lateZombie gets funded for the first time and fails (!everQuoted -> disabled immediately!)
    const p256 = mkPricing(26629256, sharedEdges, {
      [psmEdge.adapterId]: "no-output",
      [zombieEdge.adapterId]: "quote-failed",
      [lateZombieEdge.adapterId]: "quote-failed",
    });
    coord.recordFailedEffectiveInstances(p256);
    coord.publishedPricing = p256;
    assert.equal(
      coord.disabledEffectiveInstances.has(psmGroupKey),
      false,
      "startup-only must exempt everQuoted live pools from mid-run quote-failed/no-output lockout",
    );
    assert.equal(
      coord.disabledEffectiveInstances.has(lateZombieGroupKey),
      true,
      "startup-only must disable !everQuoted edge on its first-ever quote failure",
    );

    // Continuation restore parity: seedEverQuotedInstances restores everQuoted from snapshot so resumed runs keep PSM exempt
    const coordResumed = new StrictCurrentRuntimeCoordinator({} as any) as any;
    coordResumed.seedEverQuotedInstances(p255);
    coordResumed.publishedPricing = p255;
    coordResumed.recordFailedEffectiveInstances(p256);
    assert.equal(coordResumed.disabledEffectiveInstances.has(psmGroupKey), false, "resumed baseline preserves everQuoted exemption");
    assert.equal(coordResumed.disabledEffectiveInstances.has(lateZombieGroupKey), true);

    // 2. always mode: retains full-runtime interception even for everQuoted pools
    process.env.SEARCHER_EFFECTIVE_FAILURE_DISABLE_MODE = "always";
    const coordAlways = new StrictCurrentRuntimeCoordinator({} as any) as any;
    coordAlways.recordFailedEffectiveInstances(p255);
    coordAlways.publishedPricing = p255;
    assert.equal(coordAlways.disabledEffectiveInstances.has(zombieGroupKey), true);
    assert.equal(coordAlways.disabledEffectiveInstances.has(psmGroupKey), false);
    coordAlways.recordFailedEffectiveInstances(p256);
    assert.equal(coordAlways.disabledEffectiveInstances.has(psmGroupKey), true, "always mode disables everQuoted pool on failure");
    assert.equal(coordAlways.disabledEffectiveInstances.has(lateZombieGroupKey), true);

    // 3. off mode: disables automatic failure interception
    process.env.SEARCHER_EFFECTIVE_FAILURE_DISABLE_MODE = "off";
    const coordOff = new StrictCurrentRuntimeCoordinator({} as any) as any;
    coordOff.recordFailedEffectiveInstances(p255);
    assert.equal(coordOff.disabledEffectiveInstances.size, 0, "off mode never auto-disables");
  } finally {
    if (prevEnv === undefined) delete process.env.SEARCHER_EFFECTIVE_FAILURE_DISABLE_MODE;
    else process.env.SEARCHER_EFFECTIVE_FAILURE_DISABLE_MODE = prevEnv;
  }
});

test("F06: BackrunRouteCompiler fails closed on unbound multi-variant dormant edge instead of caching wrong direction, and L1 computeEdgePricingDigests invalidates on programBinding change", () => {
  const edgeId = "candidate-edge:v1:" + "3".repeat(64);
  const tokenEdge = Object.freeze({
    id: edgeId,
    canonicalEdgeId: edgeId as TokenEdge["canonicalEdgeId"],
    instanceKey: "0x0337da0796be8b0ee666baceb70667c2953fa4b1:0xe24f0884",
    adapterId: edgeId,
    target: "0x0337da0796be8b0ee666baceb70667c2953fa4b1",
    tokenIn: ADDR.WETH.toLowerCase(),
    tokenOut: ADDR.USDC.toLowerCase(),
    slotKind: "swap" as const,
    ...deriveEdgeTaxonomy("swap"),
  }) as unknown as TokenEdge;
  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const src100 = { number: 100, hash: "0x" + "aa".repeat(32), generation: 100 };
  graph.applyPricing({
    graph: { edges: Object.freeze([tokenEdge]) },
    sourceBlock: src100.number,
    sourceBlockHash: src100.hash,
    generation: src100.generation,
    effectiveMids: {
      source: src100,
      reference: "default" as const,
      referenceWethInput: 1n,
      complete: true,
      wallMs: 0,
      rows: new Map(),
    },
  } as never);
  graph.ensureStandbySlots([edgeId]);

  let buildCalls = 0;
  // 1. Unbound multi-variant dormant edge (2 variants, no baseQuote.variantId) -> must return null without poisoning legCache
  const compilerUnbound = new BackrunRouteCompilerImpl({
    executorAddress: "0x1111111111111111111111111111111111111111",
    ownerAddress: "0x2222222222222222222222222222222222222222",
    graph,
    tokenEdgeById: new Map([[edgeId, tokenEdge]]),
    getLegSession: () =>
      brandExecutionLegSession({
        source: { number: 200, hash: "0x" + "22".repeat(32), generation: 200 },
        executor: "0x1111111111111111111111111111111111111111",
        executionVariantIds: () => ["one-for-zero", "zero-for-one"],
        ownsExecutionVariant: () => true,
        confirmExecutionVariant: () => {},
        compileExecutionLeg: ({ edge }) => {
          buildCalls++;
          return brandCompiledExecutionLeg({
            tokenIn: edge.tokenIn,
            tokenOut: edge.tokenOut,
            program: "0xdeadbeef",
          });
        },
      }),
  });
  assert.equal(compilerUnbound.compileQuoteProbeItem(edgeId), null);
  assert.equal(buildCalls, 0, "must not guess alphabetical variant #0 when multiple variants remain unbound");

  // 2. Once offline direction binding narrows executionVariantIds to 1 verified variant -> compiles cleanly at 0 RPC
  const compilerBound = new BackrunRouteCompilerImpl({
    executorAddress: "0x1111111111111111111111111111111111111111",
    ownerAddress: "0x2222222222222222222222222222222222222222",
    graph,
    tokenEdgeById: new Map([[edgeId, tokenEdge]]),
    getLegSession: () =>
      brandExecutionLegSession({
        source: { number: 200, hash: "0x" + "22".repeat(32), generation: 200 },
        executor: "0x1111111111111111111111111111111111111111",
        executionVariantIds: () => ["zero-for-one"],
        ownsExecutionVariant: (_e: TokenEdge, v: string) => v === "zero-for-one",
        confirmExecutionVariant: () => {},
        compileExecutionLeg: ({ edge }) => {
          buildCalls++;
          return brandCompiledExecutionLeg({
            tokenIn: edge.tokenIn,
            tokenOut: edge.tokenOut,
            program: "0x" + "00".repeat(32),
          });
        },
      }),
  });
  // Direct leg compile via startup prefix (WETH -> USDC has WETH as tokenIn, so 0 prefix hops needed!)
  const probeInput = compilerBound.compileStartupPrefixInput(edgeId);
  assert.ok(probeInput, "uniquely bound dormant WETH->USDC edge must compile cleanly at 0 RPC");
  assert.equal(buildCalls, 1);

  // 3. L1 digest changes whenever programBinding changes
  const dUnbound = computeEdgePricingDigests({ edges: [tokenEdge] }).get(edgeId);
  const dBoundA = computeEdgePricingDigests({
    edges: [tokenEdge],
    programBindingByEdgeId: new Map([[edgeId, "parameters:" + "a".repeat(64)]]),
  }).get(edgeId);
  const dBoundB = computeEdgePricingDigests({
    edges: [tokenEdge],
    programBindingByEdgeId: new Map([[edgeId, "parameters:" + "b".repeat(64)]]),
  }).get(edgeId);
  assert.notEqual(dUnbound, dBoundA);
  assert.notEqual(dBoundA, dBoundB);

  // 4. familyHasUniqueDirectionProgram distinguishes direction-partitioned Metric (true) from shared-direction V2 fee tiers (false)
  assert.equal(
    familyHasUniqueDirectionProgram(
      [
        { programKey: "p0", program: { routes: { directions: [{ id: "zero-for-one" }] } } } as any,
        { programKey: "p1", program: { routes: { directions: [{ id: "one-for-zero" }] } } } as any,
      ],
      "0xe24f0884",
      new Set(),
    ),
    true,
  );
  assert.equal(
    familyHasUniqueDirectionProgram(
      [
        { programKey: "v2-30", program: { routes: { directions: [{ id: "zero-for-one" }, { id: "one-for-zero" }] } } } as any,
        { programKey: "v2-25", program: { routes: { directions: [{ id: "zero-for-one" }, { id: "one-for-zero" }] } } } as any,
      ],
      "0x022c0d9f",
      new Set(),
    ),
    false,
  );
});

test("F07: logs-mode readBlockTouchedStateKeys observes topLevelCallTargets from observed header & Gate 4 verifies call-target oracle witnesses while quarantining true silent poison pools", async () => {
  const feeder = "0x3bfd45d8c80fc8566253ffae7fd781b102c9493f";
  const goliathPool = "0x4367985a63063fc970b009c6e599e9225181f551";
  const silentOracle = "0xb0b0c665e91c77caf6c593552392ca0de7f31c79";

  // 1. Verify parseBlockScanObservedHeader + readBlockTouchedStateKeys in logs mode triggers call-target on 0-log tx.to!
  const bHash = "0x" + "ab".repeat(32);
  const pHash = "0x" + "cd".repeat(32);
  const txHash = "0x" + "ef".repeat(32);
  const rawHeader = {
    number: "0x100",
    hash: bHash,
    parentHash: pHash,
    timestamp: "0x" + (1767747672).toString(16),
    miner: "0x" + "cc".repeat(20),
    transactions: [
      {
        blockHash: bHash,
        blockNumber: "0x100",
        hash: txHash,
        type: "0x2",
        transactionIndex: "0x0",
        chainId: "0x1",
        from: "0x" + "11".repeat(20),
        to: feeder,
        nonce: "0x1",
        gas: "0x5208",
        gasPrice: "0x1",
        maxFeePerGas: "0x2",
        maxPriorityFeePerGas: "0x1",
        value: "0x0",
        input: "0x12345678",
        accessList: [],
        v: "0x0",
        r: "0x1",
        s: "0x2",
      },
    ],
    withdrawals: [],
    withdrawalsRoot: "0x" + "03".repeat(32),
    parentBeaconBlockRoot: "0x" + "04".repeat(32),
    requestsHash: "0x" + "05".repeat(32),
    blobGasUsed: "0x0",
    excessBlobGas: "0x0",
    difficulty: "0x0",
    nonce: "0x0000000000000000",
    uncles: [],
    sha3Uncles: "0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347",
    logsBloom: "0x" + "00".repeat(256),
    extraData: "0x",
    mixHash: "0x" + "06".repeat(32),
    stateRoot: "0x" + "07".repeat(32),
    transactionsRoot: "0x" + "08".repeat(32),
    receiptsRoot: "0x" + "09".repeat(32),
    gasUsed: "0x1000",
    gasLimit: "0x2000",
    baseFeePerGas: "0x400",
  };
  const obsHeader = parseBlockScanObservedHeader(rawHeader, 0x100, 1n);
  const topTargets = observedBlockTopLevelTargets(obsHeader);
  assert.deepEqual(topTargets, [feeder]);

  const seenCallObs: string[] = [];
  const touched = await readBlockTouchedStateKeys(
    {
      getLogs: async () => [], // 0 logs in block!
      send: async () => {
        throw new Error("logs mode must never call debug_traceBlock");
      },
    } as any,
    0x100,
    ADDR.UNISWAP_V4_POOL_MANAGER,
    {
      hash: obsHeader.hash,
      parentHash: obsHeader.parentHash,
      transactionHashes: obsHeader.transactionHashes,
      passiveTouchedAddresses: obsHeader.passiveTouchedAddresses,
      topLevelCallTargets: topTargets,
    },
    undefined,
    ((obs: any) => {
      if (obs.kind === "call") {
        seenCallObs.push(obs.target);
        if (obs.target === feeder) return ["state:goliath-edge"];
      }
      return [];
    }) as any,
    { mode: "logs" },
  );
  assert.deepEqual(seenCallObs, [feeder]);
  assert.equal(touched.has("state:goliath-edge"), true);
  assert.equal(touched.has(feeder), false, "topLevelCallTargets must not leak raw tx.to address into touched when resolver is present");

  // 2. Verify Gate 4 evaluateRule4RefreshCompleteness passes proven call-target oracle witness while failing unverified/silent ones
  const edgeOk: SqlPriceEdge = {
    candidateInstanceKey: "",
    chainId: 1,
    selector: "0x9908fc8b",
    poolAddress: goliathPool,
    poolNamespace: null,
    poolId: null,
    tokenIn: ADDR.WETH.toLowerCase(),
    tokenInId: null,
    tokenOut: ADDR.USDC.toLowerCase(),
    tokenOutId: null,
  };
  (edgeOk as { candidateInstanceKey: string }).candidateInstanceKey = sqlDirectionId(edgeOk);

  const transferLog = {
    address: ADDR.USDC.toLowerCase(),
    topics: [
      "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
      "0x000000000000000000000000" + goliathPool.slice(2),
      "0x000000000000000000000000" + "11".repeat(20),
    ],
    data: "0x" + "00".repeat(31) + "64",
  };
  const poolSwapLog = {
    address: goliathPool,
    topics: ["0x" + "22".repeat(32)],
    data: "0x01",
  };
  const callTouch = {
    poolAddress: feeder,
    poolId: null,
    activity: { on: ["call-target"] as const, assets: [] as const },
  };
  const factOk: EdgeGroundTruthRefreshFact = {
    edgeKey: edgeOk.candidateInstanceKey,
    selector: "0x9908fc8b",
    poolAddress: goliathPool,
    poolId: null,
    witnessTxHash: "0x" + "99".repeat(32),
    witnessRootPath: "0",
    selfSwapLogs: [poolSwapLog, transferLog],
    dependencies: [
      {
        touch: callTouch,
        kind: "staticcall",
        witnessLog: null,
        witnessCallTarget: feeder,
        sourceContract: silentOracle,
      },
    ],
    silentExternalTargets: [],
    unresolvedSingletonTargets: [],
  };

  const reportOk = evaluateRule4RefreshCompleteness({
    activeEdges: [edgeOk],
    edgeProgramKeyByEdgeId: new Map(),
    primaryPoolActivity: new Map([
      [
        edgeOk.candidateInstanceKey,
        {
          on: ["call-target", "log-emitter", "asset-transfer-endpoint"],
          assets: [edgeOk.tokenIn, edgeOk.tokenOut],
        },
      ],
    ]),
    runtimeExtraPoolTouches: new Map([[edgeOk.candidateInstanceKey, [callTouch]]]),
    poolLogScopes: productionPoolLogScopes(),
    scopedSingletonAddresses: new Set(),
    assetScopedAddresses: new Set(),
    edgeFacts: new Map([[edgeOk.candidateInstanceKey, factOk]]),
    externalContractFacts: new Map([[feeder, { address: feeder, logCount: 0, nonErc20LogCount: 0, distinctTransferTokens: 0, sampleLog: null }]]),
    singletonTopicFacts: [],
  });
  assert.equal(reportOk.passed, true, JSON.stringify([...reportOk.familyResults.values()]));

  // Negative check: true silent external target without proven call-target witness MUST FAIL Rule 4.4
  const factSilent: EdgeGroundTruthRefreshFact = {
    ...factOk,
    dependencies: [],
    silentExternalTargets: [silentOracle],
  };
  const reportSilent = evaluateRule4RefreshCompleteness({
    activeEdges: [edgeOk],
    edgeProgramKeyByEdgeId: new Map(),
    primaryPoolActivity: new Map([
      [
        edgeOk.candidateInstanceKey,
        {
          on: ["call-target", "log-emitter", "asset-transfer-endpoint"],
          assets: [edgeOk.tokenIn, edgeOk.tokenOut],
        },
      ],
    ]),
    runtimeExtraPoolTouches: new Map(),
    poolLogScopes: productionPoolLogScopes(),
    scopedSingletonAddresses: new Set(),
    assetScopedAddresses: new Set(),
    edgeFacts: new Map([[edgeOk.candidateInstanceKey, factSilent]]),
    externalContractFacts: new Map(),
    singletonTopicFacts: [],
  });
  assert.equal(reportSilent.passed, false);
  assert.match(reportSilent.familyResults.get("0x9908fc8b")!.failureReasons.join("\n"), /Rule 4\.2 FAIL/);
});

test("F08: maxRound2Edges < 8 cap is strictly respected on fallback dependency probes and round2Funnel stage telemetry is recorded", async () => {
  const head: BackrunBlockHeader = {
    number: 600,
    hash: "0x" + "66".repeat(32),
    parentHash: "0x" + "55".repeat(32),
    timestamp: Math.floor(Date.now() / 1_000) - 1,
    baseFeePerGas: 100_000_000n,
    gasLimit: 36_000_000n,
    gasUsed: 18_000_000n,
  };
  const depEdges = Array.from({ length: 6 }, (_, i) =>
    Object.freeze({
      id: `dep-${i}`,
      canonicalEdgeId: `dep-${i}` as TokenEdge["canonicalEdgeId"],
      instanceKey: `0x000000000000000000000000000000000000010${i}:0x9908fc8b`,
      adapterId: `dep-${i}`,
      target: `0x000000000000000000000000000000000000010${i}`,
      tokenIn: ADDR.WETH.toLowerCase(),
      tokenOut: ADDR.USDC.toLowerCase(),
      slotKind: "swap" as const,
      ...deriveEdgeTaxonomy("swap"),
    }) as unknown as TokenEdge,
  );
  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const src600 = { number: 600, hash: head.hash, generation: 600 };
  graph.applyPricing({
    graph: { edges: Object.freeze(depEdges) },
    sourceBlock: 600,
    sourceBlockHash: head.hash,
    generation: 600,
    effectiveMids: {
      source: src600,
      reference: "default" as const,
      referenceWethInput: 1n,
      complete: true,
      wallMs: 0,
      rows: new Map(),
    },
  } as never);

  const compiledIds: string[] = [];
  const evaluator = new VictimOverlayEvaluator({
    getOwnerAvailableEthWei: () => 100n * 10n ** 18n,
    graph,
    executorAddress: "0x1111111111111111111111111111111111111111",
    ownerAddress: "0x2222222222222222222222222222222222222222",
    routeCompiler: {
      compileQuoteProbeItem: (edgeId: string) => {
        compiledIds.push(edgeId);
        return null; // stop right after cap selection!
      },
    } as any,
    simulator: {} as any,
    logImpact: {} as any,
  });

  // Pass 0 pricedEdgeIds + 6 stateDiffEdgeIds with maxProbeEdges=3 (< 8) and allowFullDependencyProbe=false via victim fallback:
  // Even on state-stream with maxProbeEdges=3, cap must NEVER exceed 3!
  const report = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: {
      "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1": {
        stateDiff: { ["0x" + "01".repeat(32)]: "0x" + "02".repeat(32) },
      },
    },
    pricedEdgeIds: [],
    stateDiffEdgeIds: depEdges.map((e) => e.id),
    maxProbeEdges: 3,
  });
  assert.equal(compiledIds.length, 3, "maxProbeEdges=3 (< 8) must cap compiled Round 2 probes to 3");
  assert.ok(report.round2Funnel, "round2Funnel telemetry must be populated");
  assert.equal(report.round2Funnel!.resolved, 6);
  assert.equal(report.round2Funnel!.capped, 3);
  assert.equal(report.round2Funnel!.compiled, 0);
});

test("BackrunRouteCompilerImpl & compileClaimExitRuntimeLeg preserve inputMode=maximum (18->6 decimal truncation) and default 1-wei tolerance", async () => {
  const { compileClaimExitRuntimeLeg } = await import("../claim/claim-exit-planner.js");
  const { ethers } = await import("ethers");

  const USDS = "0xdc035d45d973e3ec169d2276ddab16f1e407384f";
  const makeTokEdge = (id: string, pool: string, selector: string, tokenIn: string, tokenOut: string) =>
    Object.freeze({
      canonicalEdgeId: id as CanonicalEdgeId,
      instanceKey: `${selector}:${pool}`,
      poolAddress: pool,
      selector,
      tokenIn,
      tokenOut,
      slotKind: "swap" as const,
      ...deriveEdgeTaxonomy("swap"),
    }) as unknown as TokenEdge;

  const e1 = makeTokEdge("e1", "0x1111111111111111111111111111111111111111", "0xf2c07aae", ADDR.WETH.toLowerCase(), USDS);
  const e2 = makeTokEdge("e2", "0xa188eec8f81263234da3622a406892f3d630f98c", "0x8d7ef9bb", USDS, ADDR.USDC.toLowerCase());
  const e3 = makeTokEdge("e3", "0x3333333333333333333333333333333333333333", "0x128acb08", ADDR.USDC.toLowerCase(), ADDR.WETH.toLowerCase());

  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const src = { number: 700, hash: "0x" + "77".repeat(32), generation: 700 };
  graph.applyPricing({
    graph: { edges: Object.freeze([e1, e2, e3]) },
    sourceBlock: src.number,
    sourceBlockHash: src.hash,
    generation: src.generation,
    effectiveMids: {
      source: src,
      reference: "default" as const,
      referenceWethInput: 1n,
      complete: true,
      wallMs: 0,
      rows: new Map(),
    },
  } as never);
  graph.ensureStandbySlots(["e1", "e2", "e3"]);

  let buildCount = 0;
  const legSession = brandExecutionLegSession({
    source: src,
    executor: "0xfF09D458a414F624Ad2B9D6277e8b5f0AcB0d4aB",
    executionVariantIds: () => ["v0"],
    ownsExecutionVariant: () => true,
    confirmExecutionVariant: () => {},
    compileExecutionLeg: ({ edge }: { edge: TokenEdge }) => {
      buildCount++;
      return brandCompiledExecutionLeg(
        edge.selector === "0x8d7ef9bb"
          ? { tokenIn: edge.tokenIn, tokenOut: edge.tokenOut, program: "0x0100", inputMode: "maximum" as const }
          : { tokenIn: edge.tokenIn, tokenOut: edge.tokenOut, program: "0x0100" },
      );
    },
  });

  const fundingSession = {
    fundingLiquidityView: () => ({ borrowable: () => 10n * 10n ** 18n }),
    fundingChoices: () => [{ actionAdapterId: "mock-flash", fundingId: "mock-1" }],
    buildFundingRoot: (req: { children: readonly any[] }) => req.children[0],
  };

  const compiler = new BackrunRouteCompilerImpl({
    graph,
    getFundingSession: () => fundingSession as any,
    getLegSession: () => legSession,
    tokenEdgeById: new Map([["e1", e1], ["e2", e2], ["e3", e3]]),
    executorAddress: "0xfF09D458a414F624Ad2B9D6277e8b5f0AcB0d4aB",
    ownerAddress: "0x2222222222222222222222222222222222222222",
    supportedFundingTokens: [ADDR.WETH.toLowerCase()],
  });

  // First compilation + second cached compilation must BOTH preserve inputMode="maximum" on hop index 1 (mask 0x02)
  for (let pass = 0; pass < 2; pass++) {
    const out = compiler.compileCycleExecution({
      edgeIds: ["e1", "e2", "e3"],
      amountInWeth: 10n ** 18n,
      amountIn: 10n ** 18n,
      sourceBlock: src.number,
      sourceBlockHash: src.hash,
      alreadyRotated: true,
    });
    assert.ok(out, `compileCycleExecution pass=${pass} must succeed`);
    assert.equal(out.plan.root.params.quoteToleranceRawUnits, 1n);
    const legs = JSON.parse(String(out.plan.root.params.legs));
    assert.deepEqual(
      legs.map((l: any) => l.inputMode),
      [undefined, "maximum", undefined],
    );
    // Verify compiled 0x0c bytecode carries tolerance bit (0x80) | maximumInputMask bit (0x40) | count (3) = 0xc3, followed by mask byte 0x02 (1 << 1)
    const { compilePlan } = await import("../../shared/compiler/compiler.js");
    const scriptBytes = compilePlan(out.plan.root, "0xfF09D458a414F624Ad2B9D6277e8b5f0AcB0d4aB");
    assert.equal(scriptBytes[0], 0x0c);
    assert.equal(scriptBytes[36], 0xc3);
    assert.equal(scriptBytes[37], 0x02);
  }
  assert.equal(buildCount, 3, "second pass must hit legCache while preserving inputMode");

  // Claim exit leg compilation must also preserve inputMode="maximum"
  const claimExit = compileClaimExitRuntimeLeg(
    legSession,
    e2,
    "0xfF09D458a414F624Ad2B9D6277e8b5f0AcB0d4aB",
  );
  assert.ok(claimExit);
  assert.equal(claimExit.inputMode, "maximum");
});

test("F09: 0x9908fc8b touched.json discovers Goliath pair-vault + 0x5f16633c storage via 0xbbd7edc5 & swap(6-arg) trace, persists BOTH storage target and top-level feeder in touch bindings, and passes Rule 4 + passiveStateKeys", async () => {
  const { resolveSqlOracleTouchDependencies } = await import("../sql-oracle-touch-dependencies.js");
  const { buildSqlPoolLegResolverFromActivity } = await import("../sql-pool-leg-resolver.js");
  const { observePoolBalanceRefresh } = await import("../pool-leg-refresh.js");

  const oracleDecl = JSON.parse(
    readFileSync(
      join(
        process.cwd(),
        "src/searcher/venues/selector-native/selector-9908fc8b-family/touched.json",
      ),
      "utf8",
    ),
  );
  const goliathPool = "0x4367985a63063fc970b009c6e599e9225181f551";
  const pairVault = "0x93bf01ce72ea0789166f2b6a693dd6e60873ff29";
  const silentOracleStorage = "0x5f16633c19272ae6fd966549a2797c52a8cf7ee1";
  const topLevelFeeder = "0x3bfd45d8b2be84fd3ae76128a105c0e83440bf29";

  const goliathEdge: SqlPriceEdge = {
    candidateInstanceKey: "",
    chainId: 1,
    selector: "0x9908fc8b",
    poolAddress: goliathPool,
    poolNamespace: null,
    poolId: null,
    tokenIn: ADDR.USDC.toLowerCase(),
    tokenInId: null,
    tokenOut: ADDR.WETH.toLowerCase(),
    tokenOutId: null,
  };
  (goliathEdge as { candidateInstanceKey: string }).candidateInstanceKey = sqlDirectionId(goliathEdge);

  const getterInputs = new Set<string>();
  const discovered = await resolveSqlOracleTouchDependencies({
    edges: [goliathEdge],
    declarationsBySelector: new Map([["0x9908fc8b", oracleDecl]]),
    call: async (to, data) => {
      if (to.toLowerCase() === goliathPool && data.toLowerCase().startsWith("0xbbd7edc5")) {
        getterInputs.add(data.toLowerCase());
        return "0x000000000000000000000000" + pairVault.slice(2);
      }
      throw new Error("dormant getter reverted");
    },
    traceCall: async (to, data) => {
      if (to.toLowerCase() === goliathPool && data.toLowerCase().startsWith("0x9908fc8b")) {
        return {
          type: "CALL",
          to: goliathPool,
          input: data,
          error: "execution reverted",
          calls: [
            {
              type: "STATICCALL",
              to: pairVault,
              input: "0x12345678",
              calls: [
                {
                  type: "STATICCALL",
                  to: silentOracleStorage,
                  input: "0xabcdef01",
                },
              ],
            },
          ],
        };
      }
      return null;
    },
  });

  assert.equal(ethers.id("swap(address,address,uint256,uint256,address,uint256)").slice(0, 10), "0x9908fc8b");
  const pair = [goliathEdge.tokenIn, goliathEdge.tokenOut];
  for (const tokens of [pair, [...pair].reverse()]) {
    assert.ok(getterInputs.has("0xbbd7edc5" + ethers.AbiCoder.defaultAbiCoder().encode(["address", "address"], tokens).slice(2)));
  }
  const oracleTouches = discovered.get(goliathEdge.candidateInstanceKey) ?? [];
  const verifiedAddrs = new Set(oracleTouches.map((t) => t.poolAddress.toLowerCase()));
  assert.ok(verifiedAddrs.has(pairVault), "0xbbd7edc5 getter must discover pair vault");
  assert.ok(verifiedAddrs.has(silentOracleStorage), "0x9908fc8b swap trace must discover 0x5f16633c oracle storage");

  const poolSwapLog = {
    address: goliathPool,
    topics: ["0x" + "77".repeat(32)],
    data: "0x01",
  };
  const resolveGt = (writer: string, missing = 0, verified = verifiedAddrs, emitters: string[] = []) => resolveEdgeGroundTruthFromSubtrees({
    edge: goliathEdge,
    subtrees: [
      {
        txHash: "0x" + "88".repeat(32),
        blockNumber: 26636047,
        txFrom: "0x" + "11".repeat(20),
        rootPath: "0",
        poolAddr: goliathPool,
        rootTo: goliathPool,
        rootSelector: "0x9908fc8b",
        rootInputHead: "0x9908fc8b",
        externalCalls: [
          {
            target: silentOracleStorage,
            kind: "staticcall",
            sel: "0xabcdef01",
            inputHead: "0xabcdef01",
            sender: pairVault,
          },
        ],
        settledTokens: [ADDR.USDC.toLowerCase(), ADDR.WETH.toLowerCase()],
        subtreeLogs: [poolSwapLog],
      },
    ],
    externalContractFacts: new Map(),
    leafWriteFacts: new Map([
      [
        silentOracleStorage,
        {
          target: silentOracleStorage,
          writeCount: 42,
          coEmittingLogAddrs: emitters,
          zeroLogWriteCount: 42 - emitters.length,
          zeroLogTopLevelTargets: [writer],
          missingTopLevelZeroLogWrites: missing,
        },
      ],
    ]),
    poolLogScopes: productionPoolLogScopes(),
    scopedSingletonAddresses: new Set(),
    assetScopedAddresses: new Set(),
    verifiedOracleTouchTargets: verified,
  });

  for (const invalid of [
    resolveGt(goliathEdge.tokenIn), resolveGt(ethers.ZeroAddress),
    resolveGt(topLevelFeeder, 1), resolveGt(topLevelFeeder, 0, new Set()),
  ]) {
    assert.deepEqual(invalid.touches, []);
    assert.deepEqual(invalid.fact.silentExternalTargets, [silentOracleStorage]);
  }
  const resolvedGt = resolveGt(topLevelFeeder);
  const mixed = resolveGt(topLevelFeeder, 0, verifiedAddrs, [goliathPool]);
  assert.deepEqual(mixed.touches, resolvedGt.touches);
  const both = resolveGt(topLevelFeeder, 0, verifiedAddrs, [topLevelFeeder]);
  assert.equal(both.touches.length, 2);
  assert.deepEqual(both.touches.find(t => t.poolAddress === topLevelFeeder)?.activity?.on,
    ["call-target", "oracle", "log-emitter"]);
  assert.deepEqual(resolveGt(topLevelFeeder, 1, verifiedAddrs, [goliathPool]).fact.silentExternalTargets,
    [silentOracleStorage]);
  const { writeTouchBindingsTableAtomic, loadVerifiedTouchBindingsTableSync } = await import("../parquet-edge-touch-bindings.js");
  const { buildVerifiedCallTargetIndex } = await import("../runtime/backrun-victim-runtime.js");
  const { buildPublicMempoolTouchAddressSet } = await import("../orderflow/public-mempool-source.js");
  const dir = mkdtempSync(join(tmpdir(), "sealed-oracle-"));
  const filePath = join(dir, "bindings.ndjson.gz");
  const loaded = (() => {
    try {
      const sealed = writeTouchBindingsTableAtomic({
        filePath, sourceEdgesSha256: "a".repeat(64), fromBlock: 26635913, toBlock: 26636412,
        edges: [goliathEdge], resourceKeysByEdgeKey: new Map(),
        touchesByEdgeKey: new Map([[goliathEdge.candidateInstanceKey, resolvedGt.touches]]),
      });
      return loadVerifiedTouchBindingsTableSync(filePath, sealed.sha256);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  const targets = buildVerifiedCallTargetIndex({ sqlEdges: [goliathEdge], touchBindings: loaded });
  for (const addr of [topLevelFeeder, silentOracleStorage]) assert.deepEqual(targets.get(addr), [goliathEdge.candidateInstanceKey]);
  assert.equal(targets.has(goliathEdge.tokenIn), false);
  const persistedAddrs = new Map(
    loaded.sqlExtraPoolTouches.get(goliathEdge.candidateInstanceKey)!.map((t) => [t.poolAddress.toLowerCase(), t]),
  );
  assert.ok(
    persistedAddrs.has(silentOracleStorage),
    "touch bindings MUST persist 0-log oracle storage target itself for state-stream stateDiff lookup",
  );
  assert.ok(
    persistedAddrs.has(topLevelFeeder),
    "touch bindings MUST persist top-level feeder for 0-log block/victim call-target lookup",
  );

  // Verify passive stateDiff lookup (used by builder-state-stream) resolves 0x5f16633c directly!
  const resolverOut = buildSqlPoolLegResolverFromActivity({
    edges: [goliathEdge],
    primaryPoolActivity: new Map([
      [
        goliathEdge.candidateInstanceKey,
        { on: ["call-target", "log-emitter", "asset-transfer-endpoint"], assets: [goliathEdge.tokenIn, goliathEdge.tokenOut] },
      ],
    ]),
    extraPoolTouches: loaded.sqlExtraPoolTouches,
    poolLogScopes: productionPoolLogScopes(),
  });
  const intake = buildPublicMempoolTouchAddressSet({ poolLegResolver: resolverOut });
  assert.ok(intake.addresses.has(topLevelFeeder));
  assert.ok(resolverOut.extraIndex);
  const stateDiffHit = observePoolBalanceRefresh(resolverOut.extraIndex!, [silentOracleStorage]);
  assert.deepEqual(stateDiffHit.legIds, [goliathEdge.candidateInstanceKey]);

  const rule4 = evaluateRule4RefreshCompleteness({
    activeEdges: [goliathEdge],
    edgeProgramKeyByEdgeId: new Map(),
    primaryPoolActivity: new Map([
      [
        goliathEdge.candidateInstanceKey,
        { on: ["call-target", "log-emitter", "asset-transfer-endpoint"], assets: [goliathEdge.tokenIn, goliathEdge.tokenOut] },
      ],
    ]),
    runtimeExtraPoolTouches: loaded.sqlExtraPoolTouches,
    poolLogScopes: productionPoolLogScopes(),
    scopedSingletonAddresses: new Set(),
    assetScopedAddresses: new Set(),
    edgeFacts: new Map([[goliathEdge.candidateInstanceKey, resolvedGt.fact]]),
    externalContractFacts: new Map(),
    singletonTopicFacts: [],
  });
  assert.equal(rule4.passed, true, JSON.stringify([...rule4.familyResults.values()]));
});

test("F10: 0-log victim call-target wakes dormant standby edges and historical prefix failures report prefix_diverged instead of victim_reverted", async () => {
  const { classifyVictimLogs } = await import("../backrun/victim-touch.js");

  const feeder = "0x3bfd45d8b2be84fd3ae76128a105c0e83440bf29";
  const dormantEdgeId = "goliath-dormant-usdt-weth";
  const impact = classifyVictimLogs({
    resolver: (() => []) as any,
    source: { number: 26636046, hash: "0x" + "11".repeat(32) },
    logs: [],
    victimCallTarget: feeder,
    victimSender: "0x" + "22".repeat(20),
    resolveCallTargetEdges: (addr) => (addr === feeder ? [dormantEdgeId] : []),
    isRoutable: () => false, // dormant edge has no base head quote!
    isWakeableViaCallTarget: (id) => id === dormantEdgeId,
  });
  assert.deepEqual(impact.triggeredEdgeIds, [dormantEdgeId]);
  assert.deepEqual(impact.dependencyEdgeIds, [dormantEdgeId]);

  const head: BackrunBlockHeader = {
    number: 26635912,
    hash: "0x" + "aa".repeat(32),
    parentHash: "0x" + "99".repeat(32),
    timestamp: 1_760_000_000,
    baseFeePerGas: 100_000_000n,
    gasLimit: 36_000_000n,
    gasUsed: 18_000_000n,
  };
  let recordedBlockRevert = false;
  let statuses = ["0x0", "0x1"];
  const evaluator = new VictimOverlayEvaluator({
    rpc: {
      postSingle: async () => ({ jsonrpc: "2.0", id: 1, result: null }),
      postBatch: async () => [
        {
          jsonrpc: "2.0",
          id: 1,
          result: [
            {
              calls: statuses.map(status => ({ status, logs: [] })),
            },
          ],
        },
      ],
    },
    graph: new BackrunOverlayGraph({ hopTokensPerStep: 0 }),
    classifyVictimLogs: () => ({ triggeredEdgeIds: [], directPhysicalEdgeIds: [], dependencyEdgeIds: [] }),
    getOwnerAvailableEthWei: () => 0n,
    standingMarkerPath: "/nonexistent/marker",
    collector: {
      recordBlockRevert: () => {
        recordedBlockRevert = true;
      },
    },
  });

  const input = {
    tx: {
      source: "historical-replay",
      receivedAtMs: Date.now(),
      hash: "0x" + "bb".repeat(32),
      from: "0x" + "11".repeat(20),
      to: feeder,
      data: "0x12345678",
      value: "0x0",
      gas: "0x50000",
      nonce: "0x1",
      maxFeePerGas: "0x3b9aca00",
    },
    head,
    skipSenderNonceCheck: true,
    blockPrefixTxs: [
      {
        source: "historical-replay",
        receivedAtMs: Date.now(),
        hash: "0x" + "cc".repeat(32),
        from: "0x" + "33".repeat(20),
        to: "0x" + "44".repeat(20),
        data: "0xabcdef01",
        value: "0x0",
        gas: "0x50000",
        nonce: "0x0",
        maxFeePerGas: "0x3b9aca00",
      },
    ],
  } as const;
  assert.equal((await evaluator.evaluate(input)).outcome, "prefix_diverged");
  const mined = (receiptStatus: "0x0" | "0x1" | null) => evaluator.evaluate({
    ...input, historicalPrefix: [{ ...input.blockPrefixTxs[0], transactionIndex: 0, receiptStatus }],
  });
  assert.equal((await mined("0x0")).outcome, "no_impacted_pools");
  assert.equal((await mined("0x1")).outcome, "prefix_diverged");
  assert.equal((await mined(null)).outcome, "prefix_incomplete");
  statuses = ["0x0", "0x0"];
  assert.equal((await mined("0x0")).outcome, "victim_reverted");
  statuses = ["0x0"];
  assert.equal((await mined("0x0")).outcome, "rpc_error");
  statuses = ["0x0", "malformed"];
  assert.equal((await mined("0x0")).outcome, "rpc_error");
  assert.equal(recordedBlockRevert, false, "prefix_diverged must never cache victim as a known block revert");
});

test("F11: parseBackrunReplaySummary separates coarse solver gross from final-sim waves, and annotateSignedOrderLegs tags 0xd2f1d956 & ecrecover legs", async () => {
  const { parseBackrunReplaySummary } = await import("../live-dryrun-replay-cli.js");
  const { annotateSignedOrderLegs } = await import("../competitor-triage.js");

  const coarseOnly = parseBackrunReplaySummary(
    {
      report: {
        outcome: "final_verification_failed",
        diagnostics: { bestGrossWeth: "250000000000000" },
      },
      waves: [],
    },
    "/tmp/nonexistent-replay-dir",
  );
  assert.equal(coarseOnly.outcome, "final_verification_failed");
  assert.equal(coarseOnly.bestSimGrossWei, "0");
  assert.equal(coarseOnly.bestCoarseGrossWei, "250000000000000");
  assert.equal(coarseOnly.simPositiveCount, 0);

  const finalWaveOk = parseBackrunReplaySummary(
    {
      report: {
        outcome: "profitable_opportunity",
        diagnostics: { bestGrossWeth: "250000000000000" },
        winningWave: {
          expectedGrossProfitWeth: "240000000000000",
          expectedNetProfitWei: "12000000000000",
        },
      },
      waves: [
        {
          expectedGrossProfitWeth: "240000000000000",
          expectedNetProfitWei: "12000000000000",
        },
      ],
      builderBundles: [
        {
          mode: "dry-run",
          targetBlock: 26_640_000,
          expectedNetProfitWei: "12000000000000",
        },
      ],
    },
    "/tmp/nonexistent-replay-dir",
  );
  assert.equal(finalWaveOk.bestSimGrossWei, "240000000000000");
  assert.equal(finalWaveOk.bestProductionNetEvWei, "12000000000000");
  assert.equal(finalWaveOk.bestSubmittedNetEvWei, "12000000000000");
  assert.equal(finalWaveOk.submissionStage, "dry_run_accepted");
  assert.equal(finalWaveOk.simPositiveCount, 1);

  const kyberDslo = "0xcab2fa2eeab7065b45cbcf6e3936dde2506b4f6c";
  const customRfq = "0x4777a6b311111111111111111111111111111111";
  const coverage = {
    readyFromBlock: 1,
    readyToBlock: 2,
    continuationBaselineBlock: 1,
    continuationSourceBlock: 2,
    routeVerdict: "GAP_UNADAPTED_SELECTOR",
    flashAssetSupported: true,
    legs: [
      {
        pool: kyberDslo,
        selector: "0xd2f1d956",
        tokenIn: ADDR.WETH.toLowerCase(),
        tokenOut: ADDR.USDC.toLowerCase(),
        status: "UNADAPTED_SELECTOR",
        matchedEdgeIds: [],
      },
      {
        pool: customRfq,
        selector: "0x7083527c",
        tokenIn: ADDR.USDC.toLowerCase(),
        tokenOut: ADDR.WETH.toLowerCase(),
        status: "UNADAPTED_SELECTOR",
        matchedEdgeIds: [],
      },
    ],
  } as const;
  const frames = [
    {
      ok: true,
      kind: "call",
      sender: "0x" + "11".repeat(20),
      target: customRfq,
      value: "0x0",
      selector: "0x7083527c",
      path: [0, 2],
    },
    {
      ok: true,
      kind: "staticcall",
      sender: customRfq,
      target: "0x0000000000000000000000000000000000000001",
      value: "0x0",
      path: "0,2,1",
    },
  ] as const;
  const annotations = annotateSignedOrderLegs(coverage, frames);
  const [root, recovery] = frames;
  const collision = { ...coverage, legs: [{ ...coverage.legs[1], selector: "0xd2f1d956" }] };
  assert.deepEqual(annotateSignedOrderLegs(collision, []), []);
  const unknown = { ...coverage, legs: [coverage.legs[1]] };
  for (const other of [
    { ...recovery, path: "0,2" }, { ...recovery, path: "0,20,1" },
    { ...recovery, ok: false }, { ...recovery, target: null },
  ]) assert.deepEqual(annotateSignedOrderLegs(unknown, [root, other]), []);
  assert.deepEqual(annotations, [
    { pool: kyberDslo, selector: "0xd2f1d956", requirement: "SIGNED_ORDER_REQUIRED" },
    { pool: customRfq, selector: "0x7083527c", requirement: "SUSPECTED_SIGNED_ORDER" },
  ]);
});
