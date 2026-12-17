import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { FunctionFragment, Interface, hexlify, keccak256, toBeHex } from "ethers";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildEffectiveMids,
  exportEffectiveMidReplayState,
  reconcileEffectiveMidSnapshotToReady,
} from "../blockscan-effective-mid.js";
import { ContinuationMismatchError } from "../blockscan-live-continuation.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { createBlockScanStartupExecutionPreflight } from "../blockscan-startup-execution-preflight.js";
import type { StartupNodeInvocation, StartupNodeSimulation } from "../blockscan-startup-node-simulation.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";
import { selectorAssetOfferKey } from "../venues/selector-execution-keys.js";
import { selectorFundingInstanceKey } from "../venues/selector-native-funding-definition.js";
import {
  auditCrossScopeCacheReconciliation,
  resolveHostSelectorScope,
} from "../live-sql-pricing-admission.js";
import { stageLiveRunReadyInput } from "../live-run-victim-selector.js";
import {
  ObservedOrderflowJournal,
  ORDERFLOW_RECORD_BYTES,
  classifyVictimOrderflowVisibility,
  computeOrderflowRunIdHash64,
  decodeOrderflowBufferWithStats,
  indexOrderflowWindowFile,
  appendOrderflowBlockIntegritySeals,
  indexOrderflowWindowRecords,
  readOrderflowWindowFile,
} from "../orderflow/observed-orderflow-journal.js";
import {
  buildValidatedReplayAnalysisReport,
  evaluateReplayOrderflowEvidence,
  loadReadyTouchBindingsWithContract,
  type ReplayOrderflowTriageInput,
} from "../orderflow/orderflow-evidence.js";
import {
  loadVerifiedTouchBindingsTableSync,
  resolveEdgeGroundTruthFromSubtrees,
  writeTouchBindingsTableAtomic,
} from "../parquet-edge-touch-bindings.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { buildVerifiedCallTargetIndex } from "../runtime/backrun-victim-runtime.js";
import { resolveReplaySelectorActivationAndScope } from "../live-dryrun-replay-cli.js";
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_OWNER,
  PRODUCTION_READY_ARTIFACTS_MANIFEST_FILE,
  computeReadyTableRegistryDigest,
  copyRequiredAcceptanceTablesForRelease,
  listReleaseStagingSpecs,
  resolveRequiredReadyTables,
  validateReadyCompanionArtifactsContract,
  withScopedReadyTableExtensions,
} from "../production-startup-package.mjs";
import {
  executeReplayRecoveryPlan,
  isRecoverableSnapshotIncompatibilityError,
} from "../runtime/replay-recovery-orchestrator.js";
import {
  computeCurrentDiscoveryRulesDigest,
  importReadyPackageToIsolatedDir,
  loadSharedReady7200Pool,
  materializeReadyCompanionTables,
  verifyReadyPackage,
} from "../runtime/sql-ready-builder.js";
import { compileStartupPrefix } from "../simulator/startup-prefix-program.js";
import {
  CLAIM_BINDINGS_FORMAT,
  CLAIM_INSTANCES_FORMAT,
  claimInstanceKey,
  loadVerifiedClaimBindingStoreSync,
  loadVerifiedClaimTouchBindingsTableSync,
  writeClaimBindingStoreSync,
  writeClaimTouchBindingsTableSync,
  type ClaimInstanceRow,
} from "../sql-claim-tables.js";
import type { ClaimGate2Transport } from "../claim/claim-acceptance-gates.js";
import { resolveSelectorNativeClaimProgramDescriptors } from "../venues/selector-native-claim.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import {
  assertRequiredReadyTablesForStartup,
  resolveVerifiedClaimBindingsFromEnvOrReceipt,
  resolveVerifiedClaimTouchBindingsFromEnvOrReceipt,
  resolveVerifiedTouchBindingsFromEnvOrReceipt,
} from "../sql-live-intake.js";
import { sealSqlLiveInput } from "../sql-live-input-cli.js";
import { computeTouchedEngineFingerprint, productionPoolLogScopes } from "../venues/production-pool-log-scopes.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = resolve(__dirname, "../../../..");
const localExporterScript = join(repoRoot, "scripts", "export-live-readonly-snapshot.mjs");

const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const USDT = ADDR.USDT.toLowerCase();
const ACTOR = toBeHex(0x410, 20);
const ORIGIN = toBeHex(0x411, 20);
const sha256Hex = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

function makeTokenEdge(id: string, selector: string, tokenIn: string, tokenOut: string, targetNum: number): TokenEdge {
  const target = toBeHex(targetNum, 20);
  return Object.freeze({
    canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
    instanceKey: id,
    executionVariantKey: id,
    adapterId: `execution:${selector}:test`,
    target,
    observationTarget: target,
    stateResourceKey: `res:${id}`,
    tokenIn: tokenIn.toLowerCase(),
    tokenOut: tokenOut.toLowerCase(),
    slotKind: "swap" as const,
    edgeKind: "swap" as const,
    leavesStandingPosition: false,
    executionVerification: "startup-simulation" as const,
  });
}

function makeSqlEdge(selector: string, poolAddr: string, tokenIn: string, tokenOut: string): SqlPriceEdge {
  const base = {
    chainId: 1 as const,
    selector: selector.toLowerCase(),
    poolAddress: poolAddr.toLowerCase(),
    poolNamespace: null,
    poolId: null,
    tokenIn: tokenIn.toLowerCase(),
    tokenInId: null,
    tokenOut: tokenOut.toLowerCase(),
    tokenOutId: null,
  };
  return {
    candidateInstanceKey: sqlDirectionId(base),
    ...base,
  };
}

async function buildMinimalReadyDir(
  readyDir: string,
  edges: readonly SqlPriceEdge[],
  fromBlock: number,
  toBlock: number,
  cutoffHash: string,
): Promise<{ readonly inputPath: string; readonly edgeSha256: string }> {
  mkdirSync(readyDir, { recursive: true });
  const edgeGz = gzipSync(Buffer.from(edges.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8"));
  const edgeSha256 = sha256Hex(edgeGz);
  const edgeFile = join(readyDir, "candidate-instances.ndjson.gz");
  writeFileSync(edgeFile, edgeGz);
  const manifestPath = join(readyDir, "fixed-edge-manifest.json");
  writeFileSync(
    manifestPath,
    JSON.stringify({
      format: "ready-fixed-edges/v1",
      chainId: 1,
      edgeFile: "candidate-instances.ndjson.gz",
      edgeSha256,
      rows: edges.length,
      fromBlock,
      toBlock,
      cutoffHash,
    }) + "\n",
  );
  const fundingPath = join(readyDir, "funding.json");
  const morphoProvider = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
  const morphoSig = "flashLoan(address,uint256,bytes)";
  const morphoSel = FunctionFragment.from(`function ${morphoSig}`).selector.toLowerCase();
  const morphoAbi = new Interface([`function ${morphoSig}`]);
  writeFileSync(
    fundingPath,
    JSON.stringify({
      format: "sql-live-funding/v1",
      chainId: 1,
      window: {
        chainId: 1,
        fromBlock,
        toBlock,
        firstTime: "2026-12-01T00:00:00Z",
        lastTime: "2026-12-02T00:00:00Z",
        headHash: cutoffHash,
        transactions: "1",
      },
      rows: [
        {
          offerKey: selectorAssetOfferKey(
            selectorFundingInstanceKey({
              chainId: 1,
              provider: morphoProvider,
              asset: WETH,
              selector: morphoSel,
              signature: morphoSig,
            }),
            { address: WETH },
          ),
          provider: morphoProvider,
          selector: morphoSel,
          asset: WETH,
          input: morphoAbi.encodeFunctionData(morphoSel, [WETH, 1, "0x"]),
          callback: FunctionFragment.from("function onMorphoFlashLoan(uint256,bytes)").selector,
          block_number: toBlock,
          block_hash: cutoffHash,
          tx_hash: "0x" + "bc".repeat(32),
          transaction_index: 0,
          trace_address: "",
          callback_path: "0",
          observations: 1,
        },
      ],
      failures: [],
      sourceCoverage: {
        transactions: "1",
        distinctTx: "1",
        firstBlock: String(fromBlock),
        lastBlock: String(toBlock),
        head: cutoffHash,
        activeHashes: String(toBlock - fromBlock + 1),
        missingTraces: "0",
      },
    }) + "\n",
  );
  const inputPath = join(readyDir, "sql-live-input.json");
  await sealSqlLiveInput({ manifest: manifestPath, funding: fundingPath, out: inputPath });
  return { inputPath, edgeSha256 };
}

test("Gate 1: bidirectional selector admission and cross-scope cache isolation (Acceptance <-> Live)", async () => {
  const PASS_SEL = "0x128acb08";
  const CANDIDATE_SEL = "0xdeadbeef"; // brand-new / un-passed adapted selector

  // 1a) Host scope admission contracts:
  // - Acceptance admits all adapted candidates without requiring prior PASS or Live package.
  const acceptanceScope = resolveHostSelectorScope({
    hostKind: "acceptance",
    admitCandidateSelectors: true,
    activeSelectors: [PASS_SEL, CANDIDATE_SEL],
  });
  assert.equal(acceptanceScope.mode, "acceptance-all-adapted");
  assert.deepEqual(acceptanceScope.selectors, [PASS_SEL, CANDIDATE_SEL]);

  // - Live strictly forbids admitCandidateSelectors=true and admits ONLY sealed PASS selectors.
  assert.throws(
    () =>
      resolveHostSelectorScope({
        hostKind: "live",
        admitCandidateSelectors: true,
        activeSelectors: [PASS_SEL, CANDIDATE_SEL],
      }),
    /Live host forbids admitCandidateSelectors=true/,
  );
  const liveScope = resolveHostSelectorScope({
    hostKind: "live",
    admitCandidateSelectors: false,
    activeSelectors: [PASS_SEL],
  });
  assert.equal(liveScope.mode, "sealed-live-pass");
  assert.deepEqual(liveScope.selectors, [PASS_SEL]);

  // - Exact historical replay fails closed when original release scope is missing;
  //   standalone replay records explicit scope.
  assert.throws(
    () =>
      resolveHostSelectorScope({
        hostKind: "replay",
        activeSelectors: [PASS_SEL],
        pinnedReleaseSelectors: null,
        exactReproduction: true,
      }),
    /Exact historical reproduction requires pinned release selector scope/,
  );
  const replayExplicit = resolveHostSelectorScope({
    hostKind: "replay",
    activeSelectors: [PASS_SEL],
    exactReproduction: false,
  });
  assert.equal(replayExplicit.mode, "replay-explicit");
  assert.deepEqual(replayExplicit.selectors, [PASS_SEL]);

  // 1b) Build real anchored EffectiveMidSnapshots for Acceptance (superset) and Live (subset)
  // and verify cross-scope cache restoration in BOTH directions!
  const passEdgeId = "edge-pass-weth-usdc";
  const candEdgeId = "edge-candidate-weth-usdt";
  const passEdge = makeTokenEdge(passEdgeId, PASS_SEL, WETH, USDC, 0x8001);
  const candEdge = makeTokenEdge(candEdgeId, CANDIDATE_SEL, WETH, USDT, 0x8002);
  const acceptanceTokenEdges = Object.freeze([passEdge, candEdge]);
  const liveTokenEdges = Object.freeze([passEdge]);

  const buildSnapshotForEdges = async (edges: readonly TokenEdge[]) => {
    const src = Object.freeze({ number: 200, hash: toBeHex(0x9200, 32).toLowerCase(), generation: 200 });
    const progByEdge = new Map<string, string>();
    const edgeByKey = new Map<string, TokenEdge>();
    edges.forEach((e, idx) => {
      const prog = hexlify(new RuntimeAmountProgram().constant(0, BigInt(idx + 1)).bytes());
      progByEdge.set(String(e.canonicalEdgeId), prog);
      edgeByKey.set(`${e.tokenIn}:${e.tokenOut}:${prog}`, e);
    });
    const calls: StartupNodeInvocation[] = [];
    const simulateStandalone = Object.assign(
      async (inv: StartupNodeInvocation) => {
        calls.push(inv);
        const compiled = compileStartupPrefix(inv, ACTOR);
        let current = inv.amount;
        const receipts = [{ hop: -1, amountIn: current, amountOut: current, amountSpent: current }];
        for (let i = 0; i < inv.legs.length; i++) {
          const leg = inv.legs[i]!;
          const edge = edgeByKey.get(`${leg.tokenIn.toLowerCase()}:${leg.tokenOut.toLowerCase()}:${leg.program.toLowerCase()}`)!;
          assert(edge);
          const out = current * 2_000n;
          receipts.push({ hop: i, amountIn: current, amountOut: out, amountSpent: current });
          current = out;
        }
        return {
          kind: "success" as const,
          receipts,
          returnData: "0x",
          gasUsed: 80_000n,
          targetBlock: inv.source.number + 1,
          scriptHash: keccak256(compiled.scriptHex),
          inputFundingMode: "native-prefix" as const,
          simulationMs: 1,
          nodeQueueMs: 0,
        };
      },
      {
        stats: () => ({ requests: calls.length, retries: 0, simulations: calls.length, headers: 1, maxCuIn1000Ms: 40 }),
      },
    ) as StartupNodeSimulation;

    const preflight = createBlockScanStartupExecutionPreflight({
      executor: ACTOR,
      transactionOrigin: ORIGIN,
      concurrency: 4,
      simRejects: new BlockScanSimRejectCache(),
      simulateStandalone,
      filterTargetReverts: true,
    });
    const prepareQuote = async () => {};
    const sessionFor = (edge: TokenEdge) =>
      ({
        executionVariantIds: () => [`var:${edge.canonicalEdgeId}`],
        confirmExecutionVariant: () => {},
        buildRuntimeAmountLeg: () => ({ program: progByEdge.get(String(edge.canonicalEdgeId))! }),
      }) as unknown as StrictProductionRuntimeSession;

    const pricing = {
      sourceBlock: src.number,
      sourceBlockHash: src.hash,
      generation: src.generation,
      graph: { edges },
      pricingStateKeyByEdgeKey: new Map(edges.map((e) => [String(e.canonicalEdgeId), e.stateResourceKey!])),
      mids: new Map(),
      coverage: { resolvedEdgeKeys: edges.map((e) => String(e.canonicalEdgeId)) },
    };
    const snapshot = await buildEffectiveMids({
      pricing: pricing as any,
      weth: WETH,
      concurrency: 4,
      enumerationSpreadBps: 10,
      gasCostWei: null,
      fixedWethInput: 20_000_000_000_000_000n,
      maxInputPathHops: 4,
      control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
      prepareQuote,
      quote: async (req) => {
        const res = await preflight.quoteEffective({
          ...req,
          edges,
          control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
          prepareQuote,
          sessionFor,
        });
        assert(res, `expected simulation quote for ${req.edge.canonicalEdgeId}`);
        return res;
      },
    });
    const lineage = exportEffectiveMidReplayState(snapshot);
    return { snapshot, lineage };
  };

  const ownsVariant = (edge: TokenEdge, variantId: string) => variantId === `var:${edge.canonicalEdgeId}`;
  const passSqlEdge: SqlPriceEdge = { ...makeSqlEdge(PASS_SEL, passEdge.target, WETH, USDC), candidateInstanceKey: passEdgeId };
  const candSqlEdge: SqlPriceEdge = { ...makeSqlEdge(CANDIDATE_SEL, candEdge.target, WETH, USDT), candidateInstanceKey: candEdgeId };
  const allKnownById = new Map<string, SqlPriceEdge>([
    [passEdgeId, passSqlEdge],
    [candEdgeId, candSqlEdge],
  ]);

  // Direction A: Acceptance (PASS + un-passed candidate) cache -> Live (PASS only)
  const acceptanceCache = await buildSnapshotForEdges(acceptanceTokenEdges);
  assert.equal(acceptanceCache.snapshot.rows.get(passEdgeId)?.status, "quoted");
  assert.equal(acceptanceCache.snapshot.rows.get(candEdgeId)?.status, "quoted");

  const liveFromAcceptance = reconcileEffectiveMidSnapshotToReady({
    priorSnapshot: acceptanceCache.snapshot,
    priorLineage: acceptanceCache.lineage,
    priorEdges: acceptanceTokenEdges,
    nextEdges: liveTokenEdges,
    weth: WETH,
    ownsPaidVariant: ownsVariant,
  });
  assert.deepEqual([...liveFromAcceptance.retainedBoundEdgeIds], [passEdgeId]);
  assert.equal(
    liveFromAcceptance.snapshot.rows.has(candEdgeId),
    false,
    "un-passed candidate selector from Acceptance cache MUST NEVER enter Live reconciled snapshot",
  );
  const liveAudit = auditCrossScopeCacheReconciliation({
    priorSnapshot: acceptanceCache.snapshot,
    reconciledSnapshot: liveFromAcceptance.snapshot,
    admittedEdges: [passSqlEdge],
    admittedSelectors: new Set(liveScope.selectors),
    allKnownEdgesById: allKnownById,
  });
  assert.equal(liveAudit.ok, true);
  assert.deepEqual(liveAudit.leakedOutOfScopeEdgeIds, []);
  assert.deepEqual(liveAudit.reusedEdgeIds, [passEdgeId]);
  assert.deepEqual(liveAudit.excludedPriorEdgeIds, [candEdgeId]);

  // Direction B: Live (PASS only) cache -> Acceptance (PASS + un-passed candidate)
  const liveCache = await buildSnapshotForEdges(liveTokenEdges);
  const acceptanceFromLive = reconcileEffectiveMidSnapshotToReady({
    priorSnapshot: liveCache.snapshot,
    priorLineage: liveCache.lineage,
    priorEdges: liveTokenEdges,
    nextEdges: acceptanceTokenEdges,
    weth: WETH,
    ownsPaidVariant: ownsVariant,
  });
  assert.deepEqual([...acceptanceFromLive.retainedBoundEdgeIds], [passEdgeId]);
  assert.deepEqual(
    [...acceptanceFromLive.unboundEdgeIds],
    [candEdgeId],
    "Acceptance restoring Live subset cache MUST queue un-passed candidate edges for probing",
  );
  const acceptanceAudit = auditCrossScopeCacheReconciliation({
    priorSnapshot: liveCache.snapshot,
    reconciledSnapshot: acceptanceFromLive.snapshot,
    admittedEdges: [passSqlEdge, candSqlEdge],
    admittedSelectors: new Set(acceptanceScope.selectors),
    allKnownEdgesById: allKnownById,
  });
  assert.equal(acceptanceAudit.ok, true);
  assert.deepEqual(acceptanceAudit.reusedEdgeIds, [passEdgeId]);
  assert.deepEqual(acceptanceAudit.pendingCandidateEdgeIds, [candEdgeId]);
});

test("Gate 2: shared-module new required table inheritance across Live, Acceptance, Replay, staging, cache invalidation + double-missing loader counterexample", async () => {
  const root = mkdtempSync(join(tmpdir(), "ready7200-gate2-"));
  try {
    const cutoffHash = `0x${"ab".repeat(32)}`;
    const wrongBlockHash = `0x${"cd".repeat(32)}`;
    const poolAddr = toBeHex(0x8811, 20).toLowerCase();
    const oracleAddr = toBeHex(0x8822, 20).toLowerCase();
    const edge0 = makeSqlEdge("0x128acb08", poolAddr, WETH, USDC);
    const edgeKey = edge0.candidateInstanceKey;
    const edges = [edge0];

    // 2a) Build baseline Ready package + v2 Touch table + sealed receipt (OLD manifest without new table).
    const oldReleaseDir = join(root, "old-release");
    const oldReadyDir = join(oldReleaseDir, "runtime-input");
    const oldAcceptanceDir = join(oldReleaseDir, "acceptance");
    const oldTouchDir = join(oldAcceptanceDir, "tables", "touch-bindings");
    mkdirSync(oldTouchDir, { recursive: true });
    const { inputPath: oldInputPath, edgeSha256 } = await buildMinimalReadyDir(
      oldReadyDir,
      edges,
      26_630_000,
      26_637_199,
      cutoffHash,
    );
    const baselineTouchPath = join(oldTouchDir, "edge-touch-bindings.ndjson.gz");
    const writtenTouch = writeTouchBindingsTableAtomic({
      filePath: baselineTouchPath,
      sourceEdgesSha256: edgeSha256,
      fromBlock: 26_630_000,
      toBlock: 26_637_199,
      chainId: 1,
      anchorBlockHash: cutoffHash,
      edges,
      touchesByEdgeKey: new Map([
        [
          edgeKey,
          [{ poolAddress: oracleAddr, activity: { on: ["oracle", "log-emitter"] as ("oracle" | "log-emitter")[], assets: [] } }],
        ],
      ]),
      resourceKeysByEdgeKey: new Map(),
    });
    const oldReceiptPath = join(oldAcceptanceDir, "protocol-acceptance-receipt.json");
    writeFileSync(
      oldReceiptPath,
      JSON.stringify({
        schemaVersion: 1,
        tableAnchorBlock: 26_637_199,
        tableAnchorBlockHash: cutoffHash,
        touchBindings: {
          path: "tables/touch-bindings/edge-touch-bindings.ndjson.gz",
          sha256: writtenTouch.sha256,
        },
        families: {},
      }),
    );

    // Baseline passes Live startup required-table contract and staging caches old registryDigest.
    const baselineLiveCheck = assertRequiredReadyTablesForStartup({
      sqlInputPath: oldInputPath,
      receiptPath: oldReceiptPath,
      env: {},
      readyFormat: "sql-live-input/v2",
      hasClaimSelectors: false,
      enforce: true,
      sourceEdgesSha256: edgeSha256,
      anchorBlockHash: cutoffHash,
    });
    assert.equal(baselineLiveCheck.ok, true);
    const baselineRegistryDigest = computeReadyTableRegistryDigest();
    const baselineRulesDigest = await computeCurrentDiscoveryRulesDigest();

    // Stage old release once under baseline registryDigest (writes .staged-manifest-v2.json).
    const stageRoot = join(root, "staged-live-run");
    let streamCount = 0;
    const streamMock = (relDir: string, specs: readonly { stagedName: string; releaseRelPath: string }[]) => {
      streamCount++;
      const out = new Map<string, Buffer>();
      for (const s of specs) {
        const p = join(relDir, s.releaseRelPath);
        if (existsSync(p)) out.set(s.stagedName, readFileSync(p));
      }
      return out;
    };
    const stagedBefore = stageLiveRunReadyInput({
      runInfo: { releaseDir: oldReleaseDir, runtimeInputDir: oldReadyDir, runtimeInputEdgeSha256: edgeSha256 },
      stageRootDir: stageRoot,
      streamFromRelease: streamMock,
    });
    assert(stagedBefore !== null);
    assert.equal(streamCount, 1);

    // 2b) Register ONE new required table ONLY in shared production-startup-package.mjs!
    const NEW_TABLE_ID = "syntheticOracleFeeTable";
    const NEW_TABLE_FILE = "synthetic-oracle-fee-table.json";
    await withScopedReadyTableExtensions(
      [
        {
          id: NEW_TABLE_ID,
          readyFileName: NEW_TABLE_FILE,
          releaseRelPath: `acceptance/tables/${NEW_TABLE_FILE}`,
          acceptanceRelPath: `tables/${NEW_TABLE_FILE}`,
          receiptField: NEW_TABLE_ID,
          schemaVersion: 1,
          appliesToReadyFormats: ["sql-live-input/v2", "sql-live-input/v3"],
          requiresClaim: false,
          required: true,
          generate: (ctx) =>
            JSON.stringify({
              format: "synthetic-oracle-fee-table/v1",
              chainId: 1,
              sourceEdgesSha256: ctx.sourceEdgesSha256,
              anchorBlockHash: ctx.anchorBlockHash,
              feeBps: 7,
            }) + "\n",
          validate: (bytes, ctx) => {
            const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
            assert.equal(parsed.format, "synthetic-oracle-fee-table/v1");
            assert.equal(parsed.chainId, 1);
            if (ctx.sourceEdgesSha256) assert.equal(parsed.sourceEdgesSha256, ctx.sourceEdgesSha256);
            if (ctx.anchorBlockHash) assert.equal(parsed.anchorBlockHash, ctx.anchorBlockHash);
          },
        },
      ],
      async () => {
        // (1) Registry digest & Ready 7200 discovery rules digest BOTH change -> old caches auto-invalidate!
        const nextRegistryDigest = computeReadyTableRegistryDigest();
        const nextRulesDigest = await computeCurrentDiscoveryRulesDigest();
        assert.notEqual(nextRegistryDigest, baselineRegistryDigest);
        assert.notEqual(nextRulesDigest, baselineRulesDigest);
        assert(
          listReleaseStagingSpecs().some((s) => s.stagedName === NEW_TABLE_FILE),
          "staging allowlist must automatically inherit new registered table",
        );

        // Old staged cache directory is invalidated and re-streamed because registryDigest changed!
        stageLiveRunReadyInput({
          runInfo: { releaseDir: oldReleaseDir, runtimeInputDir: oldReadyDir, runtimeInputEdgeSha256: edgeSha256 },
          stageRootDir: stageRoot,
          streamFromRelease: streamMock,
        });
        assert.equal(streamCount, 2, "old staged cache with prior registryDigest MUST invalidate automatically");

        // (2) Live startup rejects old release lacking the newly registered required table!
        assert.throws(
          () =>
            assertRequiredReadyTablesForStartup({
              sqlInputPath: oldInputPath,
              receiptPath: oldReceiptPath,
              env: {},
              readyFormat: "sql-live-input/v2",
              hasClaimSelectors: false,
              enforce: true,
              sourceEdgesSha256: edgeSha256,
              anchorBlockHash: cutoffHash,
            }),
          /syntheticOracleFeeTable/,
        );

        // (3) Replay & Acceptance BOTH automatically generate, verify, import, and consume the new table!
        for (const hostKind of ["replay", "acceptance"] as const) {
          const hostReadyDir = join(root, `${hostKind}-ready`);
          const built = await buildMinimalReadyDir(hostReadyDir, edges, 26_630_000, 26_637_199, cutoffHash);
          assert(
            resolveRequiredReadyTables({ hostKind }).some((s) => s.id === NEW_TABLE_ID),
            `${hostKind} must resolve new required table from shared registry`,
          );
          const mat = await materializeReadyCompanionTables({
            readyDir: hostReadyDir,
            readyFormat: "sql-live-input/v2",
            hasClaimSelectors: false,
            hostKind,
            edges,
            sourceEdgesSha256: built.edgeSha256,
            fromBlock: 26_630_000,
            toBlock: 26_637_199,
            anchorBlockHash: cutoffHash,
            offlineTouchesByEdgeKey: new Map(),
          });
          assert(mat.tables[NEW_TABLE_ID], `${hostKind} must materialize ${NEW_TABLE_ID}`);
          assert(existsSync(join(hostReadyDir, NEW_TABLE_FILE)));
          assert(existsSync(join(hostReadyDir, PRODUCTION_READY_ARTIFACTS_MANIFEST_FILE)));

          const verified = await verifyReadyPackage(hostReadyDir, {
            requireCompleteCompanionTables: true,
            hostKind,
          });
          assert.equal(verified.edgeRows, 1);

          // Isolated import copies & verifies the new table too!
          const importRoot = join(root, `${hostKind}-imported`);
          const imported = await importReadyPackageToIsolatedDir({
            sourceReadyDir: hostReadyDir,
            targetReadyRoot: importRoot,
            subDirName: "pkg",
          });
          assert(existsSync(join(imported.readyDir, NEW_TABLE_FILE)));
          const consumed = validateReadyCompanionArtifactsContract({
            readyDir: imported.readyDir,
            readyFormat: "sql-live-input/v2",
            hasClaimSelectors: false,
            hostKind,
            strict: false,
            allowReadyManifestDigest: true,
            sourceEdgesSha256: built.edgeSha256,
            anchorBlockHash: cutoffHash,
          });
          assert.equal(consumed.ok, true);
          const consumedEntry = consumed.resolvedTables[NEW_TABLE_ID];
          assert(consumedEntry?.path && existsSync(consumedEntry.path));
          const parsedConsumed = JSON.parse(readFileSync(consumedEntry.path, "utf8")) as { feeBps: number };
          assert.equal(parsedConsumed.feeBps, 7);
        }
      },
    );

    // 2c) Close Astra's exact double-missing loader counterexample:
    // BOTH edge-touch-bindings.ndjson.gz AND receipt declaration are missing!
    const bothMissingDir = join(root, "both-missing-ready");
    const bothMissingBuilt = await buildMinimalReadyDir(bothMissingDir, edges, 26_630_000, 26_637_199, cutoffHash);
    assert.throws(
      () =>
        loadReadyTouchBindingsWithContract({
          readyDir: bothMissingDir,
          inputPath: bothMissingBuilt.inputPath,
          strictProduction: true,
        }),
      /missing/i,
      "strictProduction=true MUST throw fail-closed when both touch table and receipt declaration are missing",
    );
    const diagBothMissing = loadReadyTouchBindingsWithContract({
      readyDir: bothMissingDir,
      inputPath: bothMissingBuilt.inputPath,
      strictProduction: false,
    });
    assert.equal(diagBothMissing.table, null);
    assert(
      typeof diagBothMissing.unavailableReason === "string" && diagBothMissing.unavailableReason.length > 0,
      "diagnostic mode MUST populate unavailableReason when both table and receipt declaration are missing",
    );
    const winIdx = indexOrderflowWindowRecords(
      appendOrderflowBlockIntegritySeals([
        {
          kind: "head_observed",
          headBlock: 26_637_199,
          seenAtMs: 1_000,
          hash: cutoffHash,
          flagsMask: 0x13,
          flags: {
            mevBlockerConnected: true,
            publicMempoolConnected: true,
            publicMempoolSpan2: false,
            mevBlockerSpan2: false,
            stateStreamBomboraConnected: true,
          },
        },
        {
          kind: "head_observed",
          headBlock: 26_637_200,
          seenAtMs: 13_000,
          hash: wrongBlockHash,
          flagsMask: 0x13,
          flags: {
            mevBlockerConnected: true,
            publicMempoolConnected: true,
            publicMempoolSpan2: false,
            mevBlockerSpan2: false,
            stateStreamBomboraConnected: true,
          },
        },
      ]),
    );
    const propAmmTriage: ReplayOrderflowTriageInput = {
      strategyKind: "BACKRUN",
      blockNumber: 26_637_200,
      replayTargetBlock: 26_637_200,
      victimTxHash: `0x${"12".repeat(32)}`,
      victimTxTo: oracleAddr,
      legs: [{ pool: poolAddr, selector: "0x8201aa3f" }],
      coverage: { legs: [{ pool: poolAddr, selector: "0x8201aa3f", matchedEdgeIds: [edgeKey] }] },
    };
    const evBothMissing = evaluateReplayOrderflowEvidence({
      triageRecord: propAmmTriage,
      windowIndex: winIdx,
      touchBindings: diagBothMissing.table,
      touchBindingsUnavailableReason: diagBothMissing.unavailableReason,
      oracleTouchSelectors: new Set(["0x8201aa3f"]),
    });
    assert.equal(evBothMissing?.evidenceIncomplete, true);
    assert.equal(evBothMissing?.evidenceGapReason, "touch_bindings_unavailable");
    assert.equal(evBothMissing?.stateStreamStatus, "STATE_STREAM_EVIDENCE_INCOMPLETE");
    assert.notEqual(evBothMissing?.status, "STATE_STREAM_ADDRESS_NOT_SEEN");

    // 2d) Unified anchorBlockHash / chainId / engineFingerprint enforcement across Touch v2, Claim Bindings, and Claim Touch!
    assert.throws(
      () =>
        loadVerifiedTouchBindingsTableSync(baselineTouchPath, writtenTouch.sha256, {
          enforceSourceEdgesSha256: edgeSha256,
          enforceChainId: 1,
          enforceAnchorBlockHash: wrongBlockHash,
        }),
      /anchorBlockHash/,
    );
    assert.throws(
      () =>
        loadVerifiedTouchBindingsTableSync(baselineTouchPath, writtenTouch.sha256, {
          enforceSourceEdgesSha256: edgeSha256,
          enforceEngineFingerprint: "f".repeat(64),
        }),
      /engineFingerprint/,
    );
    const claimsSha = sha256Hex("claims-source");
    const cbPath = join(root, "claim-bindings.json");
    const cbWritten = writeClaimBindingStoreSync(cbPath, {
      format: CLAIM_BINDINGS_FORMAT,
      chainId: 1,
      anchorBlock: 26_637_199,
      anchorBlockHash: cutoffHash,
      sourceClaimsSha256: claimsSha,
      entries: {},
    });
    assert.throws(
      () =>
        loadVerifiedClaimBindingStoreSync(cbPath, cbWritten.sha256, {
          enforceSourceClaimsSha256: claimsSha,
          enforceAnchorBlockHash: wrongBlockHash,
        }),
      /anchorBlockHash/,
    );
    const ctbPath = join(root, "claim-touch-bindings.ndjson.gz");
    const ctbWritten = writeClaimTouchBindingsTableSync(ctbPath, {
      sourceClaimsSha256: claimsSha,
      sourceClaimBindingsSha256: cbWritten.sha256,
      fromBlock: 26_630_000,
      toBlock: 26_637_199,
      chainId: 1,
      anchorBlockHash: cutoffHash,
      rows: [],
      engineFingerprint: computeTouchedEngineFingerprint(),
    });
    assert.throws(
      () =>
        loadVerifiedClaimTouchBindingsTableSync(ctbPath, ctbWritten.sha256, {
          enforceSourceClaimsSha256: claimsSha,
          enforceSourceClaimBindingsSha256: cbWritten.sha256,
          enforceChainId: 1,
          enforceAnchorBlockHash: wrongBlockHash,
        }),
      /anchorBlockHash/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Gate 3: unified single/batch snapshot recovery fallback, independent journal decoupling, and 48B block_window_integrity verification", async () => {
  const anchorBlock = 26_637_199;

  // 3a) Scenario 1: valid snapshot hit -> Ready 7200 fallback never runs.
  let fallbackCalls = 0;
  const hit = await executeReplayRecoveryPlan({
    anchorBlock,
    isExactPinned: false,
    hasAutoSelectedLiveSnapshot: true,
    tryLiveSnapshot: async () => ({ source: "snap", quotedEdges: 42 }),
    tryReady7200Fallback: async () => {
      fallbackCalls++;
      return { source: "ready7200", quotedEdges: 42 };
    },
  });
  assert.equal(hit.summary.recoverySource, "live-snapshot");
  assert.equal(hit.summary.snapshotFallbackReason, null);
  assert.equal(hit.summary.rebuiltIsolatedReady, false);
  assert.equal(fallbackCalls, 0);

  // 3b) Scenario 2: recoverable warm/continuation incompatibility -> clean isolated dir, preserve reason, retry ONCE via Ready 7200 at exact same anchorBlock!
  let cleanedReasons: string[] = [];
  fallbackCalls = 0;
  const recovered = await executeReplayRecoveryPlan({
    anchorBlock,
    isExactPinned: false,
    hasAutoSelectedLiveSnapshot: true,
    tryLiveSnapshot: async () => {
      throw new ContinuationMismatchError("live continuation is incompatible with current SQL table");
    },
    onSnapshotFallback: async (reason) => {
      cleanedReasons.push(reason);
    },
    tryReady7200Fallback: async (reason) => {
      fallbackCalls++;
      assert(reason && reason.includes("incompatible"));
      return { source: "ready7200-fallback", anchorBlock };
    },
  });
  assert.equal(recovered.summary.recoverySource, "ready-7200-fallback");
  assert.equal(recovered.summary.rebuiltIsolatedReady, true);
  assert.equal(recovered.summary.anchorBlock, anchorBlock);
  assert(recovered.summary.snapshotFallbackReason?.includes("incompatible"));
  assert.equal(cleanedReasons.length, 1);
  assert.equal(fallbackCalls, 1);

  // 3c) Exact-pinned (--replay-mode=production or explicit --ready-dir) MUST NOT silently replace!
  fallbackCalls = 0;
  await assert.rejects(
    () =>
      executeReplayRecoveryPlan({
        anchorBlock,
        isExactPinned: true,
        hasAutoSelectedLiveSnapshot: true,
        tryLiveSnapshot: async () => {
          throw new ContinuationMismatchError("live continuation anchor reorged");
        },
        tryReady7200Fallback: async () => {
          fallbackCalls++;
          return { source: "forbidden" };
        },
      }),
    /forbids silent Ready 7200 fallback/,
  );
  assert.equal(fallbackCalls, 0);

  // 3d) Business simulation failures NEVER trigger rebuild!
  for (const businessMsg of [
    "victim_reverted: execution reverted",
    "no_profitable_amount after parabolic sizing",
    "final_verification_failed: below_ev_gate",
  ]) {
    assert.equal(isRecoverableSnapshotIncompatibilityError(new Error(businessMsg)), false);
    fallbackCalls = 0;
    await assert.rejects(
      () =>
        executeReplayRecoveryPlan({
          anchorBlock,
          isExactPinned: false,
          hasAutoSelectedLiveSnapshot: true,
          tryLiveSnapshot: async () => {
            throw new Error(businessMsg);
          },
          tryReady7200Fallback: async () => {
            fallbackCalls++;
            return { source: "forbidden" };
          },
        }),
      new RegExp(businessMsg.split(":")[0]!),
    );
    assert.equal(fallbackCalls, 0);
  }

  // 3e) Scenario 3 & 4: Zero Live data cold start + independent journal attachment changes ONLY attribution;
  // unsimulated profits remain null; address-only hit never fabricates tx admission/submission.
  const root = mkdtempSync(join(tmpdir(), "ready7200-gate3-"));
  try {
    const cold = await executeReplayRecoveryPlan({
      anchorBlock,
      isExactPinned: false,
      hasAutoSelectedLiveSnapshot: false,
      tryReady7200Fallback: async (reason) => {
        assert.equal(reason, null);
        return { quotedEdges: 100, candidateCount: 3, simGrossWei: "123456" };
      },
    });
    assert.equal(cold.summary.recoverySource, "ready-7200-cold");
    assert.equal(cold.summary.attemptedLiveSnapshot, false);

    const runId = "live-run-20261217-gate3";
    const h199 = `0x${"aa".repeat(32)}`;
    const h200 = `0x${"bb".repeat(32)}`;
    const wrongHash = `0x${"ff".repeat(32)}`;
    const txPresent = `0x${"11".repeat(32)}`;
    const txDropped = `0x${"22".repeat(32)}`;
    const txNeverSeen = `0x${"33".repeat(32)}`;
    const poolAddr = toBeHex(0x9001, 20).toLowerCase();
    const flags = {
      mevBlockerConnected: true,
      publicMempoolConnected: true,
      publicMempoolSpan2: false,
      mevBlockerSpan2: false,
      stateStreamBomboraConnected: true,
    };

    const journalDir = join(root, "journal");
    const journal = new ObservedOrderflowJournal({ directory: journalDir, runId });
    journal.recordHeadObserved({ headBlock: 199, blockHash: h199, flags, seenAtMs: 1_000 });
    journal.recordTxEvent(199, { kind: "tx_admitted", source: "mev-blocker", txHash: txPresent, seenAtMs: 1_500 });
    journal.recordTxEvent(199, { kind: "tx_admitted", source: "public-mempool", txHash: txDropped, seenAtMs: 1_800 });
    journal.recordStateStreamAddress({ targetBlock: 200, stream: "bombora", role: "priced", address: poolAddr, seenAtMs: 2_000 });
    journal.recordHeadObserved({ headBlock: 200, blockHash: h200, flags, seenAtMs: 13_000 });
    const closeReceipt = await journal.close();
    assert.equal(closeReceipt.clean, true);
    assert.equal(closeReceipt.runId, runId);
    assert.equal(closeReceipt.runIdHash64, computeOrderflowRunIdHash64(runId));
    assert.equal(closeReceipt.recordsWritten, closeReceipt.recordsQueued);

    // Verify intact segment file has verified block_window_integrity for blocks 199 and 200!
    const segPath = join(journalDir, "segment-192.bin");
    const rawSeg = readFileSync(segPath);
    const decoded = decodeOrderflowBufferWithStats(rawSeg);
    assert.equal(decoded.truncatedTailBytes, 0);
    assert.equal(decoded.invalidRecordsSkipped, 0);
    assert.equal(decoded.records.filter((r) => r.kind === "block_window_integrity").length, 2);

    const intactIdx = indexOrderflowWindowFile(segPath, {
      expectedRunId: runId,
      expectedBlockHashByBlock: new Map([
        [199, h199],
        [200, h200],
      ]),
      requireBlockSeal: true,
    })!;
    assert.equal(intactIdx.integrity.hasCorruption, false);
    assert.equal(intactIdx.integrity.integrityVerifiedBlocks.has(199), true);
    assert.equal(intactIdx.integrity.integrityVerifiedBlocks.has(200), true);

    // Without journal vs with journal: simulation stays identical, only attribution changes!
    const triageAddrOnly: ReplayOrderflowTriageInput = {
      strategyKind: "BACKRUN",
      blockNumber: 200,
      replayTargetBlock: 200,
      victimTxHash: txNeverSeen,
      legs: [{ pool: poolAddr, selector: "0x8201aa3f" }],
      coverage: { legs: [{ pool: poolAddr, selector: "0x8201aa3f" }] },
    };
    const visWithoutJournal = evaluateReplayOrderflowEvidence({
      triageRecord: triageAddrOnly,
      windowIndex: null,
      oracleTouchSelectors: new Set(["0x8201aa3f"]),
    });
    assert.equal(visWithoutJournal?.status, "JOURNAL_UNAVAILABLE");

    const visWithJournal = evaluateReplayOrderflowEvidence({
      triageRecord: triageAddrOnly,
      windowIndex: intactIdx,
      oracleTouchSelectors: new Set(["0x8201aa3f"]),
      expectedParentBlockHash: h199,
      expectedTargetBlockHash: h200,
      expectedRunId: runId,
      requireBlockSeal: true,
    });
    // Address-only state-stream hit proves priced address was observed, while keeping tx channel orthogonal!
    assert.equal(visWithJournal?.status, "SEEN_STATE_STREAM");
    assert.equal(visWithJournal?.stateStreamStatus, "SEEN_STATE_STREAM");
    assert.equal(visWithJournal?.txVisibilityStatus, "NOT_SEEN_IN_WINDOW");
    assert.equal(visWithJournal?.evidenceIncomplete, false);

    // Validated report preserves unsimulated profit as null (never fabricated "0").
    const report = buildValidatedReplayAnalysisReport({
      summary: {
        schema: "competitor-gap-summary/v1",
        dualColumnVerdictCounts: { ORDERFLOW_JOURNAL_UNAVAILABLE: 1 },
        orderflowVisibilityCounts: { JOURNAL_UNAVAILABLE: 1 },
      },
      transactions: [
        {
          txHash: txNeverSeen,
          ourBestSimGrossWei: null,
          ourBestSubmittedNetEvWei: null,
          dualColumnVerdict: "ORDERFLOW_JOURNAL_UNAVAILABLE",
          orderflowVisibility: visWithoutJournal,
          liveObservedReplay: {
            executed: false,
            mode: "not-triggered",
            outcome: "JOURNAL_UNAVAILABLE",
            bestSimGrossWei: null,
            bestSubmittedNetEvWei: null,
            simPositiveCount: 0,
            replayRunDir: null,
            error: null,
          },
        },
      ],
    });
    assert.equal(report.transactions[0]!.ourBestSimGrossWei, null);
    assert.equal(report.transactions[0]!.liveObservedReplay.bestSimGrossWei, null);

    // 3f) Tamper Case 1: Silently drop ONE whole 48B record (`txDropped`) from block 199!
    // Byte length remains an exact multiple of 48B (truncatedTailBytes === 0), yet kind=7 catches it!
    const keptChunks: Buffer[] = [];
    for (let off = 0; off < rawSeg.length; off += ORDERFLOW_RECORD_BYTES) {
      const chunk = rawSeg.subarray(off, off + ORDERFLOW_RECORD_BYTES);
      const rec = decodeOrderflowBufferWithStats(chunk).records[0];
      if (rec && rec.kind === "tx_admitted" && rec.hash === txDropped) continue; // drop whole 48B record!
      keptChunks.push(chunk);
    }
    const droppedPath = join(root, "dropped-record.bin");
    writeFileSync(droppedPath, Buffer.concat(keptChunks));
    const droppedIdx = indexOrderflowWindowFile(droppedPath)!;
    assert.equal(droppedIdx.integrity.truncatedTailBytes, 0);
    assert.equal(droppedIdx.integrity.integrityMismatchBlocks.has(199), true);

    // Dropped tx MUST be EVIDENCE_INCOMPLETE (record_integrity_mismatch), NEVER NOT_SEEN_IN_WINDOW!
    const visDroppedNeg = classifyVictimOrderflowVisibility(droppedIdx, 200, txDropped);
    assert.equal(visDroppedNeg.status, "EVIDENCE_INCOMPLETE");
    assert.equal(visDroppedNeg.evidenceIncomplete, true);
    assert.equal(visDroppedNeg.evidenceGapReason, "record_integrity_mismatch");

    // Surviving trusted positive hit (`txPresent`) MUST still be preserved as SEEN_ADMITTED with evidenceIncomplete=true!
    const visDroppedPos = classifyVictimOrderflowVisibility(droppedIdx, 200, txPresent);
    assert.equal(visDroppedPos.status, "SEEN_ADMITTED");
    assert.equal(visDroppedPos.evidenceIncomplete, true);
    assert.equal(visDroppedPos.evidenceGapReason, "record_integrity_mismatch");

    // 3g) Tamper Case 2: Missing block seal for block 199!
    const unsealedChunks: Buffer[] = [];
    for (let off = 0; off < rawSeg.length; off += ORDERFLOW_RECORD_BYTES) {
      const chunk = rawSeg.subarray(off, off + ORDERFLOW_RECORD_BYTES);
      const rec = decodeOrderflowBufferWithStats(chunk).records[0];
      if (rec && rec.headBlock === 199 && (rec.kind === "block_window_sealed" || rec.kind === "block_window_integrity")) {
        continue;
      }
      unsealedChunks.push(chunk);
    }
    const unsealedIdx = indexOrderflowWindowRecords(decodeOrderflowBufferWithStats(Buffer.concat(unsealedChunks)).records);
    const visUnsealedNeg = classifyVictimOrderflowVisibility(unsealedIdx, 200, txNeverSeen);
    assert.equal(visUnsealedNeg.status, "EVIDENCE_INCOMPLETE");
    assert.equal(visUnsealedNeg.evidenceIncomplete, true);
    assert.equal(visUnsealedNeg.evidenceGapReason, "missing_block_seal");
    const visUnsealedPos = classifyVictimOrderflowVisibility(unsealedIdx, 200, txPresent);
    assert.equal(visUnsealedPos.status, "SEEN_ADMITTED");
    assert.equal(visUnsealedPos.evidenceIncomplete, true);
    assert.equal(visUnsealedPos.evidenceGapReason, "missing_block_seal");

    // 3h) Tamper Case 3: Wrong canonical blockHash!
    const visWrongHashNeg = classifyVictimOrderflowVisibility(intactIdx, 200, txNeverSeen, {
      expectedParentBlockHash: wrongHash,
    });
    assert.equal(visWrongHashNeg.status, "EVIDENCE_INCOMPLETE");
    assert.equal(visWrongHashNeg.evidenceGapReason, "block_hash_mismatch");
    const visWrongHashPos = classifyVictimOrderflowVisibility(intactIdx, 200, txPresent, {
      expectedParentBlockHash: wrongHash,
    });
    assert.equal(visWrongHashPos.status, "SEEN_ADMITTED");
    assert.equal(visWrongHashPos.evidenceIncomplete, true);
    assert.equal(visWrongHashPos.evidenceGapReason, "block_hash_mismatch");

    // 3i) Tamper Case 4: Wrong runId!
    const visWrongRunNeg = classifyVictimOrderflowVisibility(intactIdx, 200, txNeverSeen, {
      expectedRunId: "some-other-live-run",
    });
    assert.equal(visWrongRunNeg.status, "EVIDENCE_INCOMPLETE");
    assert.equal(visWrongRunNeg.evidenceGapReason, "run_id_mismatch");
    const visWrongRunPos = classifyVictimOrderflowVisibility(intactIdx, 200, txPresent, {
      expectedRunId: "some-other-live-run",
    });
    assert.equal(visWrongRunPos.status, "SEEN_ADMITTED");
    assert.equal(visWrongRunPos.evidenceIncomplete, true);
    assert.equal(visWrongRunPos.evidenceGapReason, "run_id_mismatch");

    // 3j) Sanity check: untouched exporter script exists and stays clean
    assert.equal(existsSync(localExporterScript), true);
    assert.equal(readOrderflowWindowFile(segPath).length, decoded.records.length);

    // 3k) P1 #6 regression: stripping ALL kind=7 (or BOTH kind=6 and kind=7) across the ENTIRE window
    // MUST still prevent false NOT_SEEN_IN_WINDOW / STATE_STREAM_ADDRESS_NOT_SEEN while preserving positive hits!
    const stripAllKind7: Buffer[] = [];
    const stripAllKind6And7: Buffer[] = [];
    for (let off = 0; off < rawSeg.length; off += ORDERFLOW_RECORD_BYTES) {
      const chunk = rawSeg.subarray(off, off + ORDERFLOW_RECORD_BYTES);
      const rec = decodeOrderflowBufferWithStats(chunk).records[0];
      if (!rec) continue;
      if (rec.kind === "tx_admitted" && rec.hash === txDropped) continue;
      if (rec.kind === "block_window_integrity") continue;
      stripAllKind7.push(chunk);
      if (rec.kind === "block_window_sealed") continue;
      stripAllKind6And7.push(chunk);
    }

    for (const [label, buf] of [
      ["no-kind7-anywhere", Buffer.concat(stripAllKind7)],
      ["no-kind6-or-kind7-anywhere", Buffer.concat(stripAllKind6And7)],
    ] as const) {
      const unsealedAllIdx = indexOrderflowWindowRecords(decodeOrderflowBufferWithStats(buf).records);
      // Missing tx MUST be EVIDENCE_INCOMPLETE (missing_block_seal), NEVER NOT_SEEN_IN_WINDOW!
      const negTx = classifyVictimOrderflowVisibility(unsealedAllIdx, 200, txDropped);
      assert.equal(negTx.status, "EVIDENCE_INCOMPLETE", `${label}: missing tx must not become NOT_SEEN_IN_WINDOW`);
      assert.equal(negTx.evidenceIncomplete, true, `${label}: evidenceIncomplete must be true`);
      assert.equal(negTx.evidenceGapReason, "missing_block_seal", `${label}: gap reason must be missing_block_seal`);

      // Missing PropAMM address MUST be STATE_STREAM_EVIDENCE_INCOMPLETE, NEVER STATE_STREAM_ADDRESS_NOT_SEEN!
      const negPropAmm = classifyVictimOrderflowVisibility(unsealedAllIdx, 200, txNeverSeen, {
        candidateAddresses: [toBeHex(0x9999, 20).toLowerCase()],
        isPropAmmCandidate: true,
      });
      assert.equal(negPropAmm.status, "EVIDENCE_INCOMPLETE", `${label}: PropAMM miss must be EVIDENCE_INCOMPLETE`);
      assert.equal(
        negPropAmm.stateStreamStatus,
        "STATE_STREAM_EVIDENCE_INCOMPLETE",
        `${label}: PropAMM state-stream miss must not become STATE_STREAM_ADDRESS_NOT_SEEN`,
      );
      assert.equal(negPropAmm.evidenceGapReason, "missing_block_seal");

      // Surviving positive hit (`txPresent`) MUST stay SEEN_ADMITTED with evidenceIncomplete=true!
      const posTx = classifyVictimOrderflowVisibility(unsealedAllIdx, 200, txPresent);
      assert.equal(posTx.status, "SEEN_ADMITTED", `${label}: positive tx hit must be preserved`);
      assert.equal(posTx.evidenceIncomplete, true, `${label}: positive hit must flag evidenceIncomplete`);
      assert.equal(posTx.evidenceGapReason, "missing_block_seal", `${label}: positive hit gap reason`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Review e3df1616 regressions (P0 #1, P1 #2, P1 #3, P1 #4, P1 #5): split anchor/cutoff hashes, Goliath 2/2 Oracle + Claim cold start, sealed release activation pinning, incomplete cache rejection, and formal release copy", async () => {
  const root = mkdtempSync(join(tmpdir(), "ready7200-review-e3df1616-"));
  try {
    const discoveryFrom = 26_629_559;
    const discoveryTo = 26_636_758;
    const acceptanceAnchorBlock = 26_636_858; // +100 blocks after discovery cutoff!
    const discoveryCutoffHash = `0x${"11".repeat(32)}`;
    const acceptanceAnchorHash = `0x${"22".repeat(32)}`;
    const wrongAnchorHash = `0x${"ff".repeat(32)}`;
    const poolAddr = "0x4367985a63063fc970b009c6e599e9225181f551";
    const oracleStatic = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
    const oracleCall = "0x10e1a2b624e14ac59426199e520320313a98b0be";
    const unverifiedNeighbor = "0x9c41663bb8d6800c8050e2fbf98e86ad01c973e3";
    const edge = makeSqlEdge("0x9908fc8b", poolAddr, WETH, USDC);

    // ---- P0 #1: Acceptance pricing anchor (H_acc) differs from discovery cutoff (H_disc) by +100 blocks ----
    const accReleaseDir = join(root, "release-split-anchor");
    const accRuntimeInputDir = join(accReleaseDir, "runtime-input");
    const accTablesDir = join(accReleaseDir, "acceptance", "tables");
    const accTouchDir = join(accTablesDir, "touch-bindings");
    mkdirSync(accRuntimeInputDir, { recursive: true });
    mkdirSync(accTouchDir, { recursive: true });

    const { edgeSha256 } = await buildMinimalReadyDir(
      accRuntimeInputDir,
      [edge],
      discoveryFrom,
      discoveryTo,
      discoveryCutoffHash,
    );
    const claimGz = gzipSync(Buffer.from("", "utf8"));
    const claimsSha256 = sha256Hex(claimGz);
    writeFileSync(join(accRuntimeInputDir, "claim-instances.ndjson.gz"), claimGz);
    writeFileSync(
      join(accRuntimeInputDir, "claim-manifest.json"),
      JSON.stringify({
        format: CLAIM_INSTANCES_FORMAT,
        chainId: 1,
        claimFile: "claim-instances.ndjson.gz",
        claimSha256: claimsSha256,
        fromBlock: discoveryFrom,
        toBlock: discoveryTo,
        cutoffHash: discoveryCutoffHash,
        rows: 0,
        selectors: ["0xbc25cf77"],
      }),
    );
    rmSync(join(accRuntimeInputDir, "sql-live-input.json"), { force: true });
    const sealedInput = await sealSqlLiveInput({
      manifest: join(accRuntimeInputDir, "fixed-edge-manifest.json"),
      funding: join(accRuntimeInputDir, "funding.json"),
      claims: join(accRuntimeInputDir, "claim-manifest.json"),
      out: join(accRuntimeInputDir, "sql-live-input.json"),
    });

    const accTouchPath = join(accTouchDir, "edge-touch-bindings.ndjson.gz");
    const accTouchWritten = writeTouchBindingsTableAtomic({
      filePath: accTouchPath,
      sourceEdgesSha256: edgeSha256,
      fromBlock: discoveryFrom,
      toBlock: discoveryTo,
      chainId: 1,
      anchorBlockHash: acceptanceAnchorHash,
      edges: [edge],
      touchesByEdgeKey: new Map(),
      resourceKeysByEdgeKey: new Map(),
    });
    const accClaimBindingsPath = join(accReleaseDir, "acceptance", "claim-bindings.json");
    const accClaimBindingsWritten = writeClaimBindingStoreSync(accClaimBindingsPath, {
      format: CLAIM_BINDINGS_FORMAT,
      chainId: 1,
      anchorBlock: acceptanceAnchorBlock,
      anchorBlockHash: acceptanceAnchorHash,
      sourceClaimsSha256: claimsSha256,
      entries: {},
    });
    const accClaimTouchPath = join(accTouchDir, "claim-touch-bindings.ndjson.gz");
    const accClaimTouchWritten = writeClaimTouchBindingsTableSync(accClaimTouchPath, {
      sourceClaimsSha256: claimsSha256,
      sourceClaimBindingsSha256: accClaimBindingsWritten.sha256,
      fromBlock: discoveryFrom,
      toBlock: discoveryTo,
      chainId: 1,
      anchorBlockHash: acceptanceAnchorHash,
      rows: [],
      engineFingerprint: computeTouchedEngineFingerprint(),
    });
    const accReceiptPath = join(accReleaseDir, "acceptance", "protocol-acceptance-receipt.json");
    writeFileSync(
      accReceiptPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          tableAnchorBlock: acceptanceAnchorBlock,
          tableAnchorBlockHash: acceptanceAnchorHash,
          touchBindings: {
            path: "tables/touch-bindings/edge-touch-bindings.ndjson.gz",
            sha256: accTouchWritten.sha256,
            sourceEdgesSha256: edgeSha256,
            rowCount: 1,
            boundEdgeCount: 0,
          },
          claimBindings: {
            path: "claim-bindings.json",
            sha256: accClaimBindingsWritten.sha256,
            sourceClaimsSha256: claimsSha256,
            boundClaimCount: 0,
          },
          claimTouchBindings: {
            path: "tables/touch-bindings/claim-touch-bindings.ndjson.gz",
            sha256: accClaimTouchWritten.sha256,
            sourceClaimsSha256: claimsSha256,
            sourceClaimBindingsSha256: accClaimBindingsWritten.sha256,
            boundClaimCount: 0,
            quarantinedClaimCount: 0,
          },
        },
        null,
        2,
      ),
    );

    // Live strict intake, Replay strict contract, isolated import, AND verifyReadyPackage MUST ALL succeed with H_acc !== H_disc!
    const liveEnv: NodeJS.ProcessEnv = {
      SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH: accReceiptPath,
      SEARCHER_TOUCH_BINDINGS_PATH: accTouchPath,
      SEARCHER_TOUCH_BINDINGS_SHA256: accTouchWritten.sha256,
      SEARCHER_CLAIM_BINDINGS_PATH: accClaimBindingsPath,
      SEARCHER_CLAIM_BINDINGS_SHA256: accClaimBindingsWritten.sha256,
      SEARCHER_CLAIM_TOUCH_BINDINGS_PATH: accClaimTouchPath,
      SEARCHER_CLAIM_TOUCH_BINDINGS_SHA256: accClaimTouchWritten.sha256,
    };
    const liveContract = assertRequiredReadyTablesForStartup({
      env: liveEnv,
      sqlInputPath: sealedInput.path,
      receiptPath: accReceiptPath,
      readyFormat: "sql-live-input/v3",
      hasClaimSelectors: true,
      enforce: true,
      sourceEdgesSha256: edgeSha256,
    });
    assert.equal(liveContract.ok, true);
    assert(
      resolveVerifiedTouchBindingsFromEnvOrReceipt({
        env: liveEnv,
        enforceTouchBindings: true,
        enforceSourceEdgesSha256: edgeSha256,
      }),
    );
    const liveCb = resolveVerifiedClaimBindingsFromEnvOrReceipt({
      env: liveEnv,
      enforceClaimArtifacts: true,
      enforceSourceClaimsSha256: claimsSha256,
    });
    assert(liveCb);
    assert(
      resolveVerifiedClaimTouchBindingsFromEnvOrReceipt({
        env: liveEnv,
        enforceClaimArtifacts: true,
        enforceSourceClaimsSha256: claimsSha256,
        enforceSourceClaimBindingsSha256: liveCb.sha256,
      }),
    );
    const replayContract = loadReadyTouchBindingsWithContract({
      readyDir: accRuntimeInputDir,
      releaseDir: accReleaseDir,
      receiptPath: accReceiptPath,
      inputPath: sealedInput.path,
      strictProduction: true,
    });
    assert(replayContract.table !== null && replayContract.unavailableReason === null);

    const isolatedImportRoot = join(root, "isolated-split-import");
    const importedSplit = await importReadyPackageToIsolatedDir({
      sourceReadyDir: accRuntimeInputDir,
      targetReadyRoot: isolatedImportRoot,
      subDirName: "pkg",
    });
    assert.equal(
      existsSync(join(importedSplit.readyDir, "edge-touch-bindings.ndjson.gz")),
      true,
      "P0 #1: importReadyPackageToIsolatedDir must preserve Touch v2 when H_acc !== H_disc",
    );
    assert.equal(existsSync(join(importedSplit.readyDir, "claim-bindings.json")), true);
    assert.equal(existsSync(join(importedSplit.readyDir, "claim-touch-bindings.ndjson.gz")), true);
    await verifyReadyPackage(importedSplit.readyDir, {
      readyRoot: isolatedImportRoot,
      requireCompleteCompanionTables: true,
    });

    // Same-height wrong hash in Touch v2 MUST STILL fail closed in both Live and isolated import (never silently dropped)!
    const wrongHashReleaseDir = join(root, "release-wrong-hash");
    const wrongHashRuntimeDir = join(wrongHashReleaseDir, "runtime-input");
    const wrongHashTouchDir = join(wrongHashReleaseDir, "acceptance", "tables", "touch-bindings");
    mkdirSync(wrongHashRuntimeDir, { recursive: true });
    mkdirSync(wrongHashTouchDir, { recursive: true });
    for (const f of ["candidate-instances.ndjson.gz", "fixed-edge-manifest.json", "funding.json", "claim-instances.ndjson.gz", "claim-manifest.json", "sql-live-input.json"]) {
      writeFileSync(join(wrongHashRuntimeDir, f), readFileSync(join(accRuntimeInputDir, f)));
    }
    const badTouchPath = join(wrongHashTouchDir, "edge-touch-bindings.ndjson.gz");
    const badTouchWritten = writeTouchBindingsTableAtomic({
      filePath: badTouchPath,
      sourceEdgesSha256: edgeSha256,
      fromBlock: discoveryFrom,
      toBlock: discoveryTo,
      chainId: 1,
      anchorBlockHash: wrongAnchorHash,
      edges: [edge],
      touchesByEdgeKey: new Map(),
      resourceKeysByEdgeKey: new Map(),
    });
    writeFileSync(
      join(wrongHashReleaseDir, "acceptance", "protocol-acceptance-receipt.json"),
      JSON.stringify({
        schemaVersion: 1,
        tableAnchorBlock: acceptanceAnchorBlock,
        tableAnchorBlockHash: acceptanceAnchorHash,
        touchBindings: {
          path: "tables/touch-bindings/edge-touch-bindings.ndjson.gz",
          sha256: badTouchWritten.sha256,
          sourceEdgesSha256: edgeSha256,
          rowCount: 1,
          boundEdgeCount: 0,
        },
      }),
    );
    assert.throws(
      () =>
        resolveVerifiedTouchBindingsFromEnvOrReceipt({
          env: {
            SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH: join(
              wrongHashReleaseDir,
              "acceptance",
              "protocol-acceptance-receipt.json",
            ),
            SEARCHER_TOUCH_BINDINGS_PATH: badTouchPath,
            SEARCHER_TOUCH_BINDINGS_SHA256: badTouchWritten.sha256,
          },
          enforceTouchBindings: true,
          enforceSourceEdgesSha256: edgeSha256,
        }),
      /anchorBlockHash/,
    );
    await assert.rejects(
      () =>
        importReadyPackageToIsolatedDir({
          sourceReadyDir: wrongHashRuntimeDir,
          targetReadyRoot: join(root, "isolated-wrong-hash"),
          subDirName: "pkg",
        }),
      /anchorBlockHash/,
      "P0 #1: importReadyPackageToIsolatedDir must fail closed (not silently drop) when receipt-declared Touch has wrong anchorBlockHash",
    );

    // ---- P1 #2: Ready 7200 companion materialization threads per-edge Oracle proof (Goliath 2/2) + Claim tables ----
    const goliathReadyDir = join(root, "ready-goliath-oracle-claim");
    mkdirSync(goliathReadyDir, { recursive: true });
    let oracleResolverCalls = 0;
    let passedOracleTargetCount = 0;
    const sampleBizTopic = `0x${"11".repeat(32)}`;
    const matGoliath = await materializeReadyCompanionTables({
      readyDir: goliathReadyDir,
      readyFormat: "sql-live-input/v3",
      hasClaimSelectors: true,
      hostKind: "replay",
      edges: [edge],
      sourceEdgesSha256: edgeSha256,
      fromBlock: discoveryFrom,
      toBlock: discoveryTo,
      anchorBlockHash: discoveryCutoffHash,
      parquetStoreUri: "gs://synthetic-parquet-store",
      rpcUrl: "http://127.0.0.1:18545",
      sourceClaimsSha256: claimsSha256,
      claimInstances: [],
      resolveOracleTouchFacts: async () => {
        oracleResolverCalls++;
        return new Map([[edge.candidateInstanceKey, new Set([oracleStatic, oracleCall, WETH])]]);
      },
      extractParquetTouchBindings: async (opts) => {
        const verifiedForEdge = opts.verifiedOracleTouchTargetsByEdge?.get(edge.candidateInstanceKey);
        passedOracleTargetCount = verifiedForEdge?.size ?? 0;
        const derived = resolveEdgeGroundTruthFromSubtrees({
          edge,
          subtrees: [
            {
              txHash: `0x${"ab".repeat(32)}`,
              txFrom: ORIGIN,
              blockNumber: discoveryTo,
              poolAddr,
              rootPath: "0",
              rootTo: poolAddr,
              rootSelector: "0x9908fc8b",
              rootInputHead: "0x9908fc8b",
              settledTokens: [WETH, USDC],
              subtreeLogs: [],
              externalCalls: [
                { kind: "staticcall", sender: poolAddr, target: oracleStatic, sel: "0xfeaf968c", inputHead: "0xfeaf968c" },
                { kind: "call", sender: poolAddr, target: oracleCall, sel: "0x12345678", inputHead: "0x12345678" },
                { kind: "staticcall", sender: poolAddr, target: unverifiedNeighbor, sel: "0xabcdef01", inputHead: "0xabcdef01" },
              ],
            },
          ],
          externalContractFacts: new Map([
            [oracleStatic, { address: oracleStatic, logCount: 120, nonErc20LogCount: 120, distinctTransferTokens: 0, sampleLog: { address: oracleStatic, topics: [sampleBizTopic], data: "0x" } }],
            [oracleCall, { address: oracleCall, logCount: 64, nonErc20LogCount: 64, distinctTransferTokens: 4, sampleLog: { address: oracleCall, topics: [sampleBizTopic], data: "0x" } }],
            [unverifiedNeighbor, { address: unverifiedNeighbor, logCount: 50, nonErc20LogCount: 50, distinctTransferTokens: 2, sampleLog: { address: unverifiedNeighbor, topics: [sampleBizTopic], data: "0x" } }],
          ]),
          leafWriteFacts: new Map(),
          poolLogScopes: productionPoolLogScopes(),
          scopedSingletonAddresses: new Set(),
          assetScopedAddresses: new Set(),
          verifiedOracleTouchTargets: verifiedForEdge,
        });
        const filePath = join(opts.touchBindingsDir, "edge-touch-bindings.ndjson.gz");
        const written = writeTouchBindingsTableAtomic({
          filePath,
          sourceEdgesSha256: opts.sourceEdgesSha256,
          fromBlock: discoveryFrom,
          toBlock: discoveryTo,
          chainId: 1,
          anchorBlockHash: opts.anchorBlockHash,
          edges: opts.edges,
          touchesByEdgeKey: new Map([[edge.candidateInstanceKey, derived.touches]]),
          resourceKeysByEdgeKey: new Map([[edge.candidateInstanceKey, derived.resourceKeys]]),
        });
        const loaded = loadVerifiedTouchBindingsTableSync(filePath, written.sha256, {
          enforceSourceEdgesSha256: opts.sourceEdgesSha256,
          enforceChainId: 1,
          enforceAnchorBlockHash: opts.anchorBlockHash,
        });
        return {
          filePath,
          sha256: written.sha256,
          header: written.header,
          table: loaded,
          edgeFacts: new Map(),
          externalContractFacts: new Map(),
          leafWriteFacts: new Map(),
          singletonTopicsByAddr: new Map(),
          colabSessions: [],
        } as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof materializeReadyCompanionTables>[0]["extractParquetTouchBindings"]>>>;
      },
    });
    assert.equal(oracleResolverCalls, 1, "P1 #2: materializeReadyCompanionTables must invoke shared Oracle proof resolver");
    assert.equal(passedOracleTargetCount, 3, "P1 #2: verifiedOracleTouchTargetsByEdge must flow into Parquet Touch extractor");
    const loadedGoliathTouch = loadVerifiedTouchBindingsTableSync(
      matGoliath.tables.edgeTouchBindings!.path,
      matGoliath.tables.edgeTouchBindings!.sha256,
    );
    const goliathCallTargets = buildVerifiedCallTargetIndex({
      sqlEdges: [edge],
      touchBindings: loadedGoliathTouch,
    });
    assert.deepEqual(goliathCallTargets.get(oracleStatic), [edge.candidateInstanceKey], "Goliath feeder 1/2 must hit");
    assert.deepEqual(goliathCallTargets.get(oracleCall), [edge.candidateInstanceKey], "Goliath feeder 2/2 must hit");
    assert.equal(goliathCallTargets.has(unverifiedNeighbor), false, "unverified neighbor must stay excluded");
    assert.equal(existsSync(join(goliathReadyDir, "claim-bindings.json")), true, "v3 Ready 7200 must seal claim-bindings.json");
    assert.equal(existsSync(join(goliathReadyDir, "claim-touch-bindings.ndjson.gz")), true, "v3 Ready 7200 must seal claim-touch-bindings.ndjson.gz");

    // ---- P1 #3: Exact replay pins selector set from <releaseDir>/acceptance/activation.json (never workspace acceptance) ----
    const pinnedRelDir = join(root, "pinned-release-only-022c0d9f");
    mkdirSync(join(pinnedRelDir, "acceptance"), { recursive: true });
    writeFileSync(
      join(pinnedRelDir, "acceptance", "activation.json"),
      JSON.stringify({
        activeSelectors: ["0x022c0d9f"],
        familyEnv: {
          SEARCHER_FAMILY_SELECTOR_022C0D9F_ENABLED: "1",
          SEARCHER_FAMILY_SELECTOR_128ACB08_ENABLED: "0",
        },
        discoveryToBlock: discoveryTo,
        discoveryHash: discoveryCutoffHash,
      }),
    );
    const workspaceAccDir = join(root, "workspace-acceptance-only-128acb08");
    mkdirSync(workspaceAccDir, { recursive: true });
    writeFileSync(
      join(workspaceAccDir, "protocol-acceptance-receipt.json"),
      JSON.stringify({
        schemaVersion: 1,
        tableAnchorBlock: acceptanceAnchorBlock,
        tableAnchorBlockHash: acceptanceAnchorHash,
        families: {
          "0x128acb08": { status: "PASS", semanticDigest: "ignored" },
        },
      }),
    );
    const replayEnv: NodeJS.ProcessEnv = {
      SEARCHER_FAMILY_SELECTOR_128ACB08_ENABLED: "1",
    };
    const pinnedRes = resolveReplaySelectorActivationAndScope({
      env: replayEnv,
      botvmAddress: PRODUCTION_BOTVM_ADDRESS,
      botvmOwner: PRODUCTION_BOTVM_OWNER,
      codeOverride: "0",
      profitMode: "positive-ev",
      wethInput: "0.05",
      isPrefixReplay: false,
      venuesRoot: join(repoRoot, "listener/src/searcher/venues/selector-native"),
      acceptanceRoot: workspaceAccDir,
      releaseDir: pinnedRelDir,
      exactReproduction: true,
    });
    assert.equal(pinnedRes.effectiveSelectorScope.mode, "replay-pinned-release");
    assert.deepEqual(pinnedRes.effectiveSelectorScope.selectors, ["0x022c0d9f"]);
    assert.equal(replayEnv.SEARCHER_FAMILY_SELECTOR_022C0D9F_ENABLED, "1");
    assert.equal(replayEnv.SEARCHER_FAMILY_SELECTOR_128ACB08_ENABLED, "0");

    // Missing activation.json in exactReproduction mode MUST fail closed!
    const missingActRelDir = join(root, "release-missing-activation");
    mkdirSync(join(missingActRelDir, "acceptance"), { recursive: true });
    assert.throws(
      () =>
        resolveReplaySelectorActivationAndScope({
          env: {},
          botvmAddress: PRODUCTION_BOTVM_ADDRESS,
          botvmOwner: PRODUCTION_BOTVM_OWNER,
          codeOverride: "0",
          profitMode: "positive-ev",
          wethInput: "0.05",
          isPrefixReplay: false,
          venuesRoot: join(repoRoot, "listener/src/searcher/venues/selector-native"),
          acceptanceRoot: workspaceAccDir,
          releaseDir: missingActRelDir,
          exactReproduction: true,
        }),
      /sealed release activation/,
    );
    // Diagnostic mode without activation.json must NOT falsely claim replay-pinned-release
    const diagNoActRes = resolveReplaySelectorActivationAndScope({
      env: { SEARCHER_FAMILY_SELECTOR_128ACB08_ENABLED: "1" },
      botvmAddress: PRODUCTION_BOTVM_ADDRESS,
      botvmOwner: PRODUCTION_BOTVM_OWNER,
      codeOverride: "1",
      profitMode: "positive-ev",
      wethInput: "0.05",
      isPrefixReplay: false,
      venuesRoot: join(repoRoot, "listener/src/searcher/venues/selector-native"),
      acceptanceRoot: workspaceAccDir,
      releaseDir: missingActRelDir,
      exactReproduction: false,
    });
    assert.equal(diagNoActRes.effectiveSelectorScope.mode, "replay-explicit");

    // ---- P1 #4: Incomplete Ready 7200 cache dir (only base SQL, missing Touch & manifest) NEVER gets selected ----
    const incompletePoolRoot = join(root, "incomplete-ready7200-pool");
    const currentDigest = await computeCurrentDiscoveryRulesDigest();
    const incompleteEntryDir = join(incompletePoolRoot, `v-${currentDigest}`, `r-${discoveryFrom}-${discoveryTo}`);
    mkdirSync(incompleteEntryDir, { recursive: true });
    for (const f of ["candidate-instances.ndjson.gz", "fixed-edge-manifest.json", "funding.json"]) {
      writeFileSync(join(incompleteEntryDir, f), readFileSync(join(accRuntimeInputDir, f)));
    }
    await sealSqlLiveInput({
      manifest: join(incompleteEntryDir, "fixed-edge-manifest.json"),
      funding: join(incompleteEntryDir, "funding.json"),
      out: join(incompleteEntryDir, "sql-live-input.json"),
    });
    const scannedPool = await loadSharedReady7200Pool({ poolRoot: incompletePoolRoot });
    assert.equal(
      scannedPool.entries.length,
      0,
      "P1 #4: loadSharedReady7200Pool must reject cached dirs missing Touch/manifest companion tables",
    );
    await assert.rejects(
      () =>
        verifyReadyPackage(incompleteEntryDir, {
          readyRoot: join(incompletePoolRoot, `v-${currentDigest}`),
          requireCompleteCompanionTables: true,
        }),
      /companion table completeness contract/,
    );

    // ---- P1 #5: Formal release packaging copy step copies newly registered required tables automatically ----
    const syntheticOracleFeeTable = {
      id: "syntheticOracleFeeTable",
      readyFileName: "synthetic-oracle-fee-table.json",
      acceptanceRelPath: "tables/synthetic-oracle-fee-table.json",
      releaseRelPath: "acceptance/tables/synthetic-oracle-fee-table.json",
      receiptField: "syntheticOracleFeeTable",
      required: true,
      appliesTo: "all" as const,
      hostKinds: ["live", "acceptance", "replay"] as const,
      schemaVersion: 1,
    };
    const pkgAccRoot = join(root, "pkg-acc-root");
    const pkgStaging = join(root, "pkg-staging-release");
    mkdirSync(join(pkgAccRoot, "tables", "touch-bindings"), { recursive: true });
    mkdirSync(join(pkgStaging, "runtime-input"), { recursive: true });
    mkdirSync(join(pkgStaging, "acceptance"), { recursive: true });
    for (const f of ["candidate-instances.ndjson.gz", "fixed-edge-manifest.json", "funding.json"]) {
      writeFileSync(join(pkgStaging, "runtime-input", f), readFileSync(join(accRuntimeInputDir, f)));
    }
    await sealSqlLiveInput({
      manifest: join(pkgStaging, "runtime-input", "fixed-edge-manifest.json"),
      funding: join(pkgStaging, "runtime-input", "funding.json"),
      out: join(pkgStaging, "runtime-input", "sql-live-input.json"),
    });
    const pkgTouchPath = join(pkgAccRoot, "tables", "touch-bindings", "edge-touch-bindings.ndjson.gz");
    writeFileSync(pkgTouchPath, readFileSync(accTouchPath));
    const synBytes = Buffer.from(JSON.stringify({ format: "synthetic-oracle-fee/v1", fees: [] }) + "\n");
    const synSha = sha256Hex(synBytes);
    const synAccPath = join(pkgAccRoot, "tables", "synthetic-oracle-fee-table.json");
    writeFileSync(synAccPath, synBytes);
    const pkgReceiptPath = join(pkgStaging, "acceptance", "protocol-acceptance-receipt.json");
    writeFileSync(
      pkgReceiptPath,
      JSON.stringify({
        schemaVersion: 1,
        tableAnchorBlock: acceptanceAnchorBlock,
        tableAnchorBlockHash: acceptanceAnchorHash,
        touchBindings: {
          path: "tables/touch-bindings/edge-touch-bindings.ndjson.gz",
          sha256: accTouchWritten.sha256,
          sourceEdgesSha256: edgeSha256,
          rowCount: 1,
          boundEdgeCount: 0,
        },
        syntheticOracleFeeTable: {
          path: "tables/synthetic-oracle-fee-table.json",
          sha256: synSha,
        },
      }),
    );

    withScopedReadyTableExtensions([syntheticOracleFeeTable], () => {
      const copied = copyRequiredAcceptanceTablesForRelease({
        acceptanceRoot: pkgAccRoot,
        stagingRelease: pkgStaging,
        readyFormat: "sql-live-input/v2",
        hasClaimSelectors: false,
      });
      assert(copied.some((c) => c.id === "syntheticOracleFeeTable"));
      assert.equal(
        existsSync(join(pkgStaging, "acceptance", "tables", "synthetic-oracle-fee-table.json")),
        true,
        "P1 #5: formal release copy must copy newly registered required tables",
      );
      const liveCheck = assertRequiredReadyTablesForStartup({
        sqlInputPath: join(pkgStaging, "runtime-input", "sql-live-input.json"),
        receiptPath: pkgReceiptPath,
        readyFormat: "sql-live-input/v2",
        hasClaimSelectors: false,
        enforce: true,
        sourceEdgesSha256: edgeSha256,
      });
      assert.equal(liveCheck.ok, true);

      // Missing newly registered required table in acceptanceRoot must fail closed during formal release copy!
      rmSync(synAccPath);
      assert.throws(
        () =>
          copyRequiredAcceptanceTablesForRelease({
            acceptanceRoot: pkgAccRoot,
            stagingRelease: join(root, "pkg-staging-missing-syn"),
            readyFormat: "sql-live-input/v2",
            hasClaimSelectors: false,
          }),
        /syntheticOracleFeeTable/,
      );
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Review 5ed5e406 regressions (Items 1-4): clean-env CLI selector activation order, explicit Ready/seed without snapshot, missing Touch fallback, and 10/10 Claim cold-start binding parity", async () => {
  const root = mkdtempSync(join(tmpdir(), "ready7200-review-5ed5e406-"));
  const listenerRoot = resolve(repoRoot, "listener");
  const cleanChildEnv = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) {
      if (k.startsWith("SEARCHER_FAMILY_")) delete env[k];
    }
    return env;
  };
  try {
    const discoveryFrom = 26_622_373;
    const discoveryTo = 26_629_572;
    const targetBlock = 26_629_574;
    const cutoffHash = `0x${"44".repeat(32)}`;
    const edge = makeSqlEdge("0x022c0d9f", toBeHex(0x6601, 20), WETH, USDC);

    // ---- Item 1: Fresh subprocess with ZERO pre-set SEARCHER_FAMILY_* env vars ----
    // Importing live-dryrun-replay-cli.ts MUST NOT freeze Family activation before
    // resolveReplaySelectorActivationAndScope applies the sealed release activation.json!
    const pinnedRelDir = join(root, "pinned-rel-022c0d9f");
    mkdirSync(join(pinnedRelDir, "acceptance"), { recursive: true });
    writeFileSync(
      join(pinnedRelDir, "acceptance", "activation.json"),
      JSON.stringify({
        activeSelectors: ["0x022c0d9f"],
        familyEnv: {
          SEARCHER_FAMILY_SELECTOR_022C0D9F_ENABLED: "1",
          SEARCHER_FAMILY_SELECTOR_128ACB08_ENABLED: "0",
        },
        discoveryToBlock: discoveryTo,
        discoveryHash: cutoffHash,
      }),
    );
    const wsAccDir = join(root, "ws-acc-128acb08");
    mkdirSync(wsAccDir, { recursive: true });
    writeFileSync(
      join(wsAccDir, "protocol-acceptance-receipt.json"),
      JSON.stringify({
        schemaVersion: 1,
        tableAnchorBlock: discoveryTo,
        tableAnchorBlockHash: cutoffHash,
        families: { "0x128acb08": { status: "PASS", semanticDigest: "ignored" } },
      }),
    );

    const probeScript = `
      import assert from "node:assert/strict";
      const { resolveReplaySelectorActivationAndScope } = await import("./src/searcher/live-dryrun-replay-cli.js");
      const { PRODUCTION_BOTVM_ADDRESS, PRODUCTION_BOTVM_OWNER } = await import("./src/searcher/production-startup-package.mjs");
      const res = resolveReplaySelectorActivationAndScope({
        env: process.env,
        botvmAddress: PRODUCTION_BOTVM_ADDRESS,
        botvmOwner: PRODUCTION_BOTVM_OWNER,
        codeOverride: "0",
        profitMode: "positive-ev",
        wethInput: "0.05",
        isPrefixReplay: false,
        venuesRoot: ${JSON.stringify(join(listenerRoot, "src/searcher/venues/selector-native"))},
        acceptanceRoot: ${JSON.stringify(wsAccDir)},
        releaseDir: ${JSON.stringify(pinnedRelDir)},
        exactReproduction: true,
      });
      const { PRODUCTION_FAMILY_ACTIVATIONS } = await import("./src/searcher/venues/production-family-composition.js");
      const { assertFamilyActivationEnvironment } = await import("./src/searcher/venues/production-families/activation.js");
      assertFamilyActivationEnvironment(PRODUCTION_FAMILY_ACTIVATIONS, process.env);
      const act022c = PRODUCTION_FAMILY_ACTIVATIONS.find((a) => a.envKey === "SEARCHER_FAMILY_SELECTOR_022C0D9F_ENABLED");
      const act128a = PRODUCTION_FAMILY_ACTIVATIONS.find((a) => a.envKey === "SEARCHER_FAMILY_SELECTOR_128ACB08_ENABLED");
      assert.equal(res.effectiveSelectorScope.mode, "replay-pinned-release");
      assert.deepEqual(res.effectiveSelectorScope.selectors, ["0x022c0d9f"]);
      assert.equal(act022c?.enabled, true, "0x022c0d9f must be active in loaded Family catalog");
      assert.equal(act128a?.enabled, false, "0x128acb08 must be disabled in loaded Family catalog");
      console.log("ITEM1_SUBPROCESS_PASS");
    `;
    const item1Proc = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", probeScript], {
      cwd: listenerRoot,
      env: cleanChildEnv(),
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(
      item1Proc.status,
      0,
      `Item 1 clean subprocess failed (status=${item1Proc.status}):\nstdout=${item1Proc.stdout}\nstderr=${item1Proc.stderr}`,
    );
    assert(item1Proc.stdout.includes("ITEM1_SUBPROCESS_PASS"));

    // ---- Item 2: Explicit Ready / --warm-only / --no-shared-live-state / --seed-state-dir without Live snapshot ----
    let pinnedSnapCalls = 0;
    let pinnedNonSnapCalls = 0;
    const pinnedNoSnap = await executeReplayRecoveryPlan({
      anchorBlock: discoveryTo,
      isExactPinned: true,
      hasAutoSelectedLiveSnapshot: false,
      tryLiveSnapshot: async () => {
        pinnedSnapCalls++;
        throw new Error("autoMatchedLiveEpoch required for live-snapshot recovery");
      },
      tryReady7200Fallback: async (reason) => {
        pinnedNonSnapCalls++;
        assert.equal(reason, null);
        return { ok: true };
      },
    });
    assert.equal(pinnedSnapCalls, 0, "Item 2: tryLiveSnapshot must NOT run when hasAutoSelectedLiveSnapshot is false");
    assert.equal(pinnedNonSnapCalls, 1);
    assert.equal(pinnedNoSnap.summary.recoverySource, "explicit-pinned");
    assert.equal(pinnedNoSnap.summary.attemptedLiveSnapshot, false);

    // Real CLI subprocess smoke across all 3 flag combos reported by Astra (--warm-only, --no-shared-live-state, --seed-state-dir)
    const cliReadyDir = join(root, "explicit-ready-dir");
    const { edgeSha256 } = await buildMinimalReadyDir(cliReadyDir, [edge], discoveryFrom, discoveryTo, cutoffHash);
    writeTouchBindingsTableAtomic({
      filePath: join(cliReadyDir, "edge-touch-bindings.ndjson.gz"),
      sourceEdgesSha256: edgeSha256,
      fromBlock: discoveryFrom,
      toBlock: discoveryTo,
      chainId: 1,
      anchorBlockHash: cutoffHash,
      edges: [edge],
      touchesByEdgeKey: new Map(),
      resourceKeysByEdgeKey: new Map(),
    });
    const fakeSeedDir = join(root, "empty-seed-state");
    mkdirSync(fakeSeedDir, { recursive: true });
    for (const [label, extraFlags] of [
      ["warm-only", ["--warm-only"]],
      ["no-shared-live-state", ["--no-shared-live-state"]],
      ["seed-state-dir", ["--seed-state-dir", fakeSeedDir]],
    ] as const) {
      const cliRunDir = join(root, `cli-run-${label}`);
      const cliProc = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          join(listenerRoot, "src/searcher/live-dryrun-replay-cli.ts"),
          "--target-block",
          String(targetBlock),
          "--ready-dir",
          cliReadyDir,
          "--run-dir",
          cliRunDir,
          ...extraFlags,
        ],
        {
          cwd: listenerRoot,
          env: {
            ...cleanChildEnv(),
            SEARCHER_LIVE_RPC_URL: "http://127.0.0.1:1",
            MAINNET_RPC_URL: "http://127.0.0.1:1",
            SEARCHER_PROTOCOL_ACCEPTANCE_ROOT: wsAccDir,
          },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      const combined = `${cliProc.stdout}\n${cliProc.stderr}`;
      assert.equal(
        combined.includes("plugin activation fixed at startup"),
        false,
        `Item 1+2 (${label}): real CLI must never fail with plugin activation fixed at startup:\n${combined}`,
      );
      assert.equal(
        combined.includes("autoMatchedLiveEpoch required for live-snapshot recovery"),
        false,
        `Item 2 (${label}): real CLI must never fail with autoMatchedLiveEpoch required:\n${combined}`,
      );
      assert.equal(
        existsSync(join(cliRunDir, "ready", "package", "sql-live-input.json")),
        true,
        `Item 2 (${label}): real CLI must advance cleanly through activation and Ready import into isolated dir:\n${combined}`,
      );
    }

    // ---- Item 3: Auto-selected Live snapshot missing receipt-declared Touch table falls back ONCE to Ready 7200 ----
    const brokenSnapDir = join(root, "broken-snap-missing-touch");
    await buildMinimalReadyDir(brokenSnapDir, [edge], discoveryFrom, discoveryTo, cutoffHash);
    writeFileSync(
      join(brokenSnapDir, "protocol-acceptance-receipt.json"),
      JSON.stringify({
        schemaVersion: 1,
        tableAnchorBlock: discoveryTo,
        tableAnchorBlockHash: cutoffHash,
        touchBindings: {
          path: "tables/touch-bindings/edge-touch-bindings.ndjson.gz",
          sha256: "a".repeat(64),
          sourceEdgesSha256: edgeSha256,
          rowCount: 1,
          boundEdgeCount: 0,
        },
      }),
    );
    let missingTouchFallbackCalls = 0;
    const item3Auto = await executeReplayRecoveryPlan<unknown>({
      anchorBlock: discoveryTo,
      isExactPinned: false,
      hasAutoSelectedLiveSnapshot: true,
      tryLiveSnapshot: async () =>
        importReadyPackageToIsolatedDir({
          sourceReadyDir: brokenSnapDir,
          targetReadyRoot: join(root, "item3-auto-iso"),
          subDirName: "package",
        }),
      tryReady7200Fallback: async (reason) => {
        missingTouchFallbackCalls++;
        assert(reason && reason.includes("edge-touch-bindings.ndjson.gz"));
        return { rebuilt: true };
      },
    });
    assert.equal(missingTouchFallbackCalls, 1, "Item 3: auto snapshot missing Touch must trigger Ready 7200 rebuild once");
    assert.equal(item3Auto.summary.recoverySource, "ready-7200-fallback");
    assert.equal(item3Auto.summary.rebuiltIsolatedReady, true);

    let missingTouchPinnedCalls = 0;
    await assert.rejects(
      () =>
        executeReplayRecoveryPlan<unknown>({
          anchorBlock: discoveryTo,
          isExactPinned: true,
          hasAutoSelectedLiveSnapshot: true,
          tryLiveSnapshot: async () =>
            importReadyPackageToIsolatedDir({
              sourceReadyDir: brokenSnapDir,
              targetReadyRoot: join(root, "item3-pinned-iso"),
              subDirName: "package",
            }),
          tryReady7200Fallback: async () => {
            missingTouchPinnedCalls++;
            return { rebuilt: true };
          },
        }),
      /forbids silent Ready 7200 fallback/,
    );
    assert.equal(missingTouchPinnedCalls, 0, "Item 3: exact pinned mode must still forbid silent fallback");

    // ---- Item 4: Real 10-instance 0xbc25cf77 Claim cold start via materializeReadyCompanionTables binds 10/10 ----
    const claimDef = JSON.parse(
      readFileSync(
        join(listenerRoot, "src/searcher/venues/selector-native/selector-bc25cf77-family/selector-bc25cf77.json"),
        "utf8",
      ),
    );
    const expectedClaimProgs = resolveSelectorNativeClaimProgramDescriptors(claimDef);
    assert.equal(expectedClaimProgs.length, 1);
    assert.equal(expectedClaimProgs[0]!.programId, "v2-skim");

    const skimSel = "0xbc25cf77";
    const tokA = toBeHex(0xaaaa, 20).toLowerCase();
    const tokB = toBeHex(0xbbbb, 20).toLowerCase();
    const pairIface = new Interface([
      "function token0() view returns (address)",
      "function token1() view returns (address)",
      "function getReserves() view returns (uint112, uint112, uint32)",
    ]);
    const balIface = new Interface(["function balanceOf(address) view returns (uint256)"]);
    const claimTargets = Array.from({ length: 10 }, (_, i) => toBeHex(0x7000 + i, 20).toLowerCase());
    const claimInstances: ClaimInstanceRow[] = claimTargets.map((target, idx) => ({
      claimInstanceKey: claimInstanceKey({
        chainId: 1,
        selector: skimSel,
        target,
        poolNamespace: null,
        poolId: null,
        tokenOut: tokA,
      }),
      chainId: 1,
      familyId: "selector-native-0xbc25cf77",
      selector: skimSel,
      target,
      poolNamespace: null,
      poolId: null,
      tokenOut: tokA,
      observations: 1,
      witnesses: [
        {
          blockNumber: discoveryTo,
          blockHash: cutoffHash,
          txHash: `0x${String(idx + 1).padStart(64, "0")}`,
          transactionIndex: 10,
          traceAddress: "0",
          calldata: `${skimSel}${"0".repeat(24)}${ORIGIN.slice(2).toLowerCase()}`,
          recipient: ORIGIN.toLowerCase(),
          amountOutRaw: "203240000000000",
          netClaimRaw: "203240000000000",
          prepaidInRaw: "0",
        },
      ],
    }));
    const claimGate2Transport: ClaimGate2Transport = {
      async getCodeAtSource({ addresses }) {
        return new Map(addresses.map((a) => [a.toLowerCase(), "0x6080604052"]));
      },
      async batchEthCallAtSource({ calls, source }) {
        const prov = { kind: "revm-strict", fingerprint: "item4-cold-claim" };
        return calls.map((c) => {
          const sel = c.data.slice(0, 10).toLowerCase();
          if (sel === pairIface.getFunction("token0")!.selector.toLowerCase()) {
            return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("token0", [tokA]) };
          }
          if (sel === pairIface.getFunction("token1")!.selector.toLowerCase()) {
            return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("token1", [tokB]) };
          }
          if (sel === pairIface.getFunction("getReserves")!.selector.toLowerCase()) {
            return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("getReserves", [1000n, 2000n, 1]) };
          }
          if (sel === balIface.getFunction("balanceOf")!.selector.toLowerCase()) {
            return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: balIface.encodeFunctionResult("balanceOf", [1000n]) };
          }
          return { id: c.id, ok: false as const, source, failure: "rpc" as const };
        });
      },
    };
    const claimColdDir = join(root, "claim-cold-10-instances");
    mkdirSync(claimColdDir, { recursive: true });
    const claimsSha = sha256Hex("item4-10-claim-instances");
    const matClaim = await materializeReadyCompanionTables({
      readyDir: claimColdDir,
      readyFormat: "sql-live-input/v3",
      hasClaimSelectors: true,
      hostKind: "replay",
      edges: [edge],
      sourceEdgesSha256: edgeSha256,
      fromBlock: discoveryFrom,
      toBlock: discoveryTo,
      anchorBlockHash: cutoffHash,
      offlineTouchesByEdgeKey: new Map(),
      claimInstances,
      sourceClaimsSha256: claimsSha,
      claimGate2Transport,
      claimTraceCall: async () => [],
      claimProbeObservability: async () => ({
        observable: true,
        nonErc20LogCount: 1,
      }),
    });
    const loadedCb = loadVerifiedClaimBindingStoreSync(
      matClaim.tables.claimBindings!.path,
      matClaim.tables.claimBindings!.sha256,
      { enforceSourceClaimsSha256: claimsSha, enforceAnchorBlockHash: cutoffHash },
    );
    const loadedCtb = loadVerifiedClaimTouchBindingsTableSync(
      matClaim.tables.claimTouchBindings!.path,
      matClaim.tables.claimTouchBindings!.sha256,
      {
        enforceSourceClaimsSha256: claimsSha,
        enforceSourceClaimBindingsSha256: loadedCb.sha256,
        enforceChainId: 1,
        enforceAnchorBlockHash: cutoffHash,
      },
    );
    const boundEntries = Object.values(loadedCb.doc.entries);
    assert.equal(boundEntries.length, 10, "Item 4: cold Ready 7200 Claim materialization must bind 10/10 instances");
    assert.equal(loadedCtb.header.boundClaimCount, 10);
    for (const entry of boundEntries) {
      assert.equal(entry.programId, "v2-skim", "Item 4: cold Claim binding must use canonical Family programId");
      assert.equal(
        entry.programHash,
        expectedClaimProgs[0]!.programHash,
        "Item 4: cold Claim binding programHash must match shared Family descriptor hash used by Acceptance",
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
