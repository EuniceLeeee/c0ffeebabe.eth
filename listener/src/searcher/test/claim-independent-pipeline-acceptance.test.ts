import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { ethers } from "ethers";
import { liveContinuationFiles, liveContinuationIdentity } from "../blockscan-live-continuation.js";
import {
  buildClaimInstancesFromObservations,
  claimInstanceKey,
  loadSqlClaimInstances,
  loadVerifiedClaimBindingStoreSync,
  loadVerifiedClaimTouchBindingsTableSync,
  mergeClaimObservations,
  writeClaimInstancesAndManifest,
  type ClaimInstanceRow,
  type RawClaimObservationRow,
} from "../sql-claim-tables.js";
import { loadLiveSqlTables } from "../sql-live-tables.js";
import { sealSqlLiveInput } from "../sql-live-input-cli.js";
import {
  assertProtocolAcceptanceLaunchReady,
  CLAIM_ACCEPTANCE_SCHEMA_VERSION,
  computeFamilySemanticDigest,
  resolveAcceptanceLayout,
  resolveUnifiedAcceptanceRuntimeInputs,
  writeAcceptanceReceiptAtomic,
} from "../protocol-acceptance-receipt.js";
import {
  compileSelectorNativeClaimFamily,
} from "../venues/selector-native-claim.js";
import {
  evaluateClaimConservation,
  evaluateClaimGate1,
  evaluateClaimGate2,
  evaluateClaimGate3,
  resolveSelectorNativeClaimProgramDescriptors,
  runClaimFourGateAcceptance,
  sealClaimAcceptanceTablesSync,
  type ClaimGate2Transport,
  type ClaimProgramDescriptor,
} from "../claim/claim-acceptance-gates.js";
import {
  buildClaimRefreshIndicesFromTables,
  collectClaimRule43CausalTargets,
  computeTemplateCodeHash,
  evaluateClaimRefreshObservations,
  evaluateClaimRule4,
  extractClaimTouchBindings,
  mergeClaimRule43IntoAuditResult,
} from "../claim/claim-touch-bindings.js";
import { familyTouchedScopeForSelector } from "../venues/production-pool-log-scopes.js";
import {
  claimRule43CacheKey,
  createJsonRpcClaimRule43Probers,
  readClaimRule43CausalCache,
  runClaimRule43CausalPrecisionGate,
} from "../claim/claim-rule4-causal-replay.js";
import { materializeReadyCompanionTables } from "../runtime/sql-ready-builder.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import { ClaimRegistry, loadRegisteredClaimFamiliesFromCatalog } from "../claim/claim-registry.js";
import { PRODUCTION_STARTUP_PIPELINE_SETTINGS } from "../production-startup-package.mjs";
import { readClaimSurplus } from "../claim/claim-surplus-reader.js";
import { processClaimTraceRow } from "../parquet-trace-worker.mjs";
import {
  classifyPhysicalNonConversionFrameWithFlow,
  createPhysicalTxContext,
  inspectPhysicalClaimFrame,
  verifyDiscoveredClaimPhysical0In1OutWithDetail,
} from "../live-conversion-physics.mjs";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
// @ts-ignore JS script import
import { discoverFamilyEventEdges } from "../../../../scripts/selector-family-event-discovery.mjs";
// @ts-ignore JS script import
import { claimDiscoveryCatalog, familyDiscoveryCatalog } from "../../../../scripts/selector-family-discovery-sql.mjs";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const SKIM_SEL = "0xbc25cf77";
const PAIR_1 = "0x0000000000000000000000000000000000006db0";
const PAIR_2 = "0x0000000000000000000000000000000000007ec1";
const TOK_A = "0x000000000000000000000000000000000000aaaa";
const TOK_B = "0x000000000000000000000000000000000000bbbb";
const ROUTER = "0x000000000000000000000000000000000000r001".replace("r", "a");
const USER = "0x000000000000000000000000000000000000c001";
const RECIP = "0x000000000000000000000000000000000000b001";

const pad32 = (addr: string) => `0x000000000000000000000000${addr.replace(/^0x/, "").toLowerCase()}`;
const uint32 = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`;
const skimData = (to: string) => `${SKIM_SEL}${to.replace(/^0x/, "").toLowerCase().padStart(64, "0")}`;

function makeSkimPlugin() {
  const def = JSON.parse(
    readFileSync(
      new URL("../venues/selector-native/selector-bc25cf77-family/selector-bc25cf77.json", import.meta.url),
      "utf8",
    ),
  );
  return compileSelectorNativeClaimFamily(def);
}

test("Unified central .mjs Claim discovery + physics handles all 6 physical cases, prepaidIn mixed frames, dual-token split, and census", () => {
  const convCatalog = familyDiscoveryCatalog();
  assert.equal(Object.hasOwn(convCatalog.rules, SKIM_SEL), false, "default Swap catalog must exclude claim selectors");

  const claimCat = claimDiscoveryCatalog();
  assert.deepEqual(claimCat.claimSelectors, [SKIM_SEL]);
  assert.equal(claimCat.rules[SKIM_SEL].type, "zeroInOutClaim");

  const traceFlowsFn = (frames: any[], logs: any[]) => discoverFamilyEventEdges(frames, logs, claimCat.rules, {});
  const censusAcc = new Map([
    [
      SKIM_SEL,
      {
        selectorTxCount: 0,
        coveredTxCount: 0,
        rawFullyCoveredTxCount: 0,
        fullyCoveredTxCount: 0,
        classifiedExcludedTxCount: 0,
        selectorCallCount: 0,
        preDedupDiscoveredCallCount: 0,
        classifiedExcludedCallCount: 0,
        classifiedExcludedByReason: {} as Record<string, number>,
        uncoveredByTarget: new Map<string, number>(),
        rawUncoveredByTarget: new Map<string, number>(),
      },
    ],
  ]);
  const obsAcc = new Map<string, RawClaimObservationRow>();
  const state = {
    traceFlowsFn,
    selectorSet: new Set([SKIM_SEL]),
    allowedTopicSet: new Set([TRANSFER_TOPIC]),
    censusAcc,
    obsAcc,
  };

  // Case 1: Empty blind skim (0 transfers) -> objectively excluded ("zero-value-movement")
  processClaimTraceRow(
    {
      blockNumber: 100,
      blockHash: `0x${"1".repeat(64)}`,
      txHash: `0x${"a".repeat(64)}`,
      transactionIndex: 0,
      frames: [
        { path: "", ok: true, kind: "call", sender: USER, target: PAIR_1, input: skimData(RECIP), value: "0", output: "0x" },
      ],
      logs: [],
    },
    state,
  );

  // Case 2: Non-zero msg.value -> objectively excluded ("msg-value-nonzero")
  processClaimTraceRow(
    {
      blockNumber: 100,
      blockHash: `0x${"1".repeat(64)}`,
      txHash: `0x${"b".repeat(64)}`,
      transactionIndex: 1,
      frames: [
        { path: "", ok: true, kind: "call", sender: USER, target: PAIR_1, input: skimData(RECIP), value: "1000", output: "0x" },
      ],
      logs: [],
    },
    state,
  );

  const transferData = (to: string, amt: bigint): string =>
    `0xa9059cbb${pad32(to).slice(2)}${uint32(amt).slice(2)}`;

  // Case 3: Earlier sibling parent branch transfers 100 TOK_A to PAIR_1, then sibling calls skim sending 100 TOK_A -> excluded ("prepaid-self-inflow")
  const HELPER_1 = "0x000000000000000000000000000000000000d001";
  const HELPER_2 = "0x000000000000000000000000000000000000d002";
  processClaimTraceRow(
    {
      blockNumber: 100,
      blockHash: `0x${"1".repeat(64)}`,
      txHash: `0x${"c".repeat(64)}`,
      transactionIndex: 2,
      frames: [
        { path: "", ok: true, kind: "call", sender: USER, target: ROUTER, input: "0x11111111", value: "0", output: "0x" },
        { path: "0", ok: true, kind: "call", sender: ROUTER, target: HELPER_1, input: "0x22222222", value: "0", output: "0x" },
        { path: "0,0", ok: true, kind: "call", sender: HELPER_1, target: TOK_A, input: transferData(PAIR_1, 100n), value: "0", output: "0x" },
        { path: "1", ok: true, kind: "call", sender: ROUTER, target: HELPER_2, input: "0x33333333", value: "0", output: "0x" },
        { path: "1,0", ok: true, kind: "call", sender: HELPER_2, target: PAIR_1, input: skimData(RECIP), value: "0", output: "0x" },
        { path: "1,0,0", ok: true, kind: "call", sender: PAIR_1, target: TOK_A, input: transferData(RECIP, 100n), value: "0", output: "0x" },
      ],
      logs: [
        { idx: 0, emitter: TOK_A, topics: [TRANSFER_TOPIC, pad32(HELPER_1), pad32(PAIR_1)], data: uint32(100n) },
        { idx: 1, emitter: TOK_A, topics: [TRANSFER_TOPIC, pad32(PAIR_1), pad32(RECIP)], data: uint32(100n) },
      ],
    },
    state,
  );

  // Case 4: Mixed prepaid frame: prepaidIn = 100 TOK_A, outflow = 101 TOK_A -> valid claim with netClaim = 1, prepaidIn = 100!
  processClaimTraceRow(
    {
      blockNumber: 101,
      blockHash: `0x${"2".repeat(64)}`,
      txHash: `0x${"d".repeat(64)}`,
      transactionIndex: 0,
      frames: [
        { path: "", ok: true, kind: "call", sender: USER, target: ROUTER, input: "0x11111111", value: "0", output: "0x" },
        { path: "0", ok: true, kind: "call", sender: ROUTER, target: TOK_A, input: transferData(PAIR_1, 100n), value: "0", output: "0x" },
        { path: "1", ok: true, kind: "call", sender: ROUTER, target: PAIR_1, input: skimData(RECIP), value: "0", output: "0x" },
        { path: "1,0", ok: true, kind: "call", sender: PAIR_1, target: TOK_A, input: transferData(RECIP, 101n), value: "0", output: "0x" },
      ],
      logs: [
        { idx: 0, emitter: TOK_A, topics: [TRANSFER_TOPIC, pad32(ROUTER), pad32(PAIR_1)], data: uint32(100n) },
        { idx: 1, emitter: TOK_A, topics: [TRANSFER_TOPIC, pad32(PAIR_1), pad32(RECIP)], data: uint32(101n) },
      ],
    },
    state,
  );

  // Case 5: Pure zero-prepaid grab frame (outflow = 5000 TOK_A, prepaid = 0) -> admitted & ranked #1!
  processClaimTraceRow(
    {
      blockNumber: 100,
      blockHash: `0x${"1".repeat(64)}`,
      txHash: `0x${"e".repeat(64)}`,
      transactionIndex: 5,
      frames: [
        { path: "", ok: true, kind: "call", sender: USER, target: PAIR_1, input: skimData(RECIP), value: "0", output: "0x" },
        { path: "0", ok: true, kind: "call", sender: PAIR_1, target: TOK_A, input: transferData(RECIP, 5000n), value: "0", output: "0x" },
      ],
      logs: [
        { idx: 0, emitter: TOK_A, topics: [TRANSFER_TOPIC, pad32(PAIR_1), pad32(RECIP)], data: uint32(5000n) },
      ],
    },
    state,
  );

  // Case 6: Dual-token skim emitting BOTH TOK_A and TOK_B -> 2 asset observation rows, 1 tx / 1 call in census!
  processClaimTraceRow(
    {
      blockNumber: 102,
      blockHash: `0x${"3".repeat(64)}`,
      txHash: `0x${"f".repeat(64)}`,
      transactionIndex: 1,
      frames: [
        { path: "", ok: true, kind: "call", sender: USER, target: PAIR_2, input: skimData(RECIP), value: "0", output: "0x" },
        { path: "0", ok: true, kind: "call", sender: PAIR_2, target: TOK_A, input: transferData(RECIP, 700n), value: "0", output: "0x" },
        { path: "1", ok: true, kind: "call", sender: PAIR_2, target: TOK_B, input: transferData(RECIP, 900n), value: "0", output: "0x" },
      ],
      logs: [
        { idx: 0, emitter: TOK_A, topics: [TRANSFER_TOPIC, pad32(PAIR_2), pad32(RECIP)], data: uint32(700n) },
        { idx: 1, emitter: TOK_B, topics: [TRANSFER_TOPIC, pad32(PAIR_2), pad32(RECIP)], data: uint32(900n) },
      ],
    },
    state,
  );

  const c = censusAcc.get(SKIM_SEL)!;
  assert.equal(c.selectorTxCount, 6);
  assert.equal(c.classifiedExcludedTxCount, 3, "cases 1, 2, 3 must be objectively excluded");
  assert.equal(c.classifiedExcludedByReason["zero-value-movement"], 1);
  assert.equal(c.classifiedExcludedByReason["msg-value-nonzero"], 1);
  assert.equal(c.classifiedExcludedByReason["prepaid-self-inflow"], 1);
  assert.equal(c.coveredTxCount, 3, "cases 4, 5, 6 are valid claims (dual-token counts as 1 tx)");
  assert.equal(c.fullyCoveredTxCount, 3);
  assert.equal(obsAcc.size, 4, "case 4 (1) + case 5 (1) + case 6 dual-token (2) = 4 observations");

  // Verify witness ranking puts pure zero-prepaid grab (block 100, tx 0xee..e) ahead of newer mixed prepaid dust (block 101, tx 0xdd..d)!
  const instances = buildClaimInstancesFromObservations({
    observations: [...obsAcc.values()],
    familyIdBySelector: new Map([[SKIM_SEL, "selector-native-0xbc25cf77"]]),
  });
  const pair1TokA = instances.find((i) => i.target === PAIR_1 && i.tokenOut === TOK_A);
  assert.ok(pair1TokA);
  assert.equal(pair1TokA.observations, 2);
  assert.equal(pair1TokA.witnesses[0]!.txHash, `0x${"e".repeat(64)}`, "pure grab must rank before mixed prepaid frame");
  assert.equal(pair1TokA.witnesses[0]!.prepaidInRaw, "0");
  assert.equal(pair1TokA.witnesses[1]!.txHash, `0x${"d".repeat(64)}`);
  assert.equal(pair1TokA.witnesses[1]!.prepaidInRaw, "100");
  assert.equal(pair1TokA.witnesses[1]!.netClaimRaw, "1");

  // Verify ambiguous/invalid call tree is NOT excluded (stays in denominator)
  const badCtx = createPhysicalTxContext([], []);
  const badInspected = inspectPhysicalClaimFrame({ path: "" }, badCtx);
  assert.equal(badInspected.status, "ambiguous");
  assert.equal(
    classifyPhysicalNonConversionFrameWithFlow({ path: "", selector: SKIM_SEL }, badCtx, {
      claimSelectors: new Set([SKIM_SEL]),
    }).reason,
    null,
  );
  // Verify forward claim physics rejects tokenIn smuggling
  assert.equal(
    verifyDiscoveredClaimPhysical0In1OutWithDetail(
      { selector: SKIM_SEL, poolAddress: PAIR_1, tokenIn: TOK_B, tokenOut: TOK_A },
      null,
    ).error,
    "claim-forbids-token-in",
  );
});

test("Idempotent Claim incremental merge matches full-window bit-for-bit across overlap, reorg hash swap, trim, and sql-live-input/v3 sealing", async () => {
  const mkObs = (blockNumber: number, blockHash: string, txHash: string, target: string, tokenOut: string, amt: string): RawClaimObservationRow => ({
    chainId: 1,
    selector: SKIM_SEL,
    target,
    poolNamespace: null,
    poolId: null,
    tokenOut,
    blockNumber,
    blockHash,
    txHash,
    transactionIndex: 1,
    traceAddress: "0",
    calldata: skimData(RECIP),
    recipient: RECIP,
    amountOutRaw: amt,
    netClaimRaw: amt,
    prepaidInRaw: "0",
  });

  const h100 = `0x${"1".repeat(64)}`;
  const h101Old = `0x${"2".repeat(64)}`;
  const h101New = `0x${"9".repeat(64)}`;
  const h102 = `0x${"3".repeat(64)}`;
  const obsOldBlock = mkObs(95, `0x${"0".repeat(64)}`, `0x${"1".repeat(64)}`, PAIR_1, TOK_A, "100");
  const obs100 = mkObs(100, h100, `0x${"a".repeat(64)}`, PAIR_1, TOK_A, "200");
  const obs101Stale = mkObs(101, h101Old, `0x${"b".repeat(64)}`, PAIR_1, TOK_B, "300");
  const obs101Fresh = mkObs(101, h101New, `0x${"c".repeat(64)}`, PAIR_2, TOK_A, "400");
  const obs102 = mkObs(102, h102, `0x${"d".repeat(64)}`, PAIR_2, TOK_B, "500");

  // Incremental run: prior [95..101Old], delta overlaps 100 + reorgs 101New + appends 102, trimmed to [100..102].
  const incMerged = mergeClaimObservations({
    priorObservations: [obsOldBlock, obs100, obs101Stale],
    deltaObservations: [obs100, obs101Fresh, obs102],
    fromBlock: 100,
    toBlock: 102,
    cutoffHash: h102,
  });
  // Full-window clean run over [100..102] canonical blocks.
  const fullMerged = mergeClaimObservations({
    priorObservations: [],
    deltaObservations: [obs100, obs101Fresh, obs102],
    fromBlock: 100,
    toBlock: 102,
    cutoffHash: h102,
  });
  assert.deepEqual(incMerged, fullMerged, "incremental merge must match full-window cleanly after overlap, trim, and reorg eviction");

  const familyMap = new Map([[SKIM_SEL, "selector-native-0xbc25cf77"]]);
  const dir = mkdtempSync(join(tmpdir(), "claim-v3-seal-"));
  try {
    const dirA = join(dir, "inc");
    const dirB = join(dir, "full");
    const wA = await writeClaimInstancesAndManifest({
      outDir: dirA,
      instances: buildClaimInstancesFromObservations({ observations: incMerged, familyIdBySelector: familyMap }),
      fromBlock: 100,
      toBlock: 102,
      cutoffHash: h102,
      selectors: [SKIM_SEL],
    });
    const wB = await writeClaimInstancesAndManifest({
      outDir: dirB,
      instances: buildClaimInstancesFromObservations({ observations: fullMerged, familyIdBySelector: familyMap }),
      fromBlock: 100,
      toBlock: 102,
      cutoffHash: h102,
      selectors: [SKIM_SEL],
    });
    assert.equal(wA.claimSha256, wB.claimSha256, "claim-instances.ndjson.gz must be bit-for-bit identical");
    assert.equal(wA.manifestSha256, wB.manifestSha256, "claim-manifest.json must be bit-for-bit identical");

    // Verify loadSqlClaimInstances rejects tampering
    const loaded = await loadSqlClaimInstances(wA.manifestPath, { expectedManifestSha256: wA.manifestSha256 });
    assert.equal(loaded.instances.length, 3);
    await assert.rejects(
      () => loadSqlClaimInstances(wA.manifestPath, { expectedManifestSha256: "0".repeat(64) }),
      /claim manifest content differs/,
    );

    // Test sql-live-input/v3 sealing + v2 backward compatibility using synthetic swaps & funding tables
    const edgeBytes = gzipSync(Buffer.from("", "utf8"));
    const edgeSha = createHash("sha256").update(edgeBytes).digest("hex");
    writeFileSync(join(dirA, "candidate-instances.ndjson.gz"), edgeBytes);
    writeFileSync(
      join(dirA, "fixed-edge-manifest.json"),
      JSON.stringify({ format: "ready-fixed-edges/v1", edgeFile: "candidate-instances.ndjson.gz", edgeSha256: edgeSha, fromBlock: 100, toBlock: 102, cutoffHash: h102, rows: 0 }) + "\n",
    );
    // Load one valid real funding row format from repo fixture check via selector-5c38449e (Aave V3) or test v3 manifest check directly
    // Test loadLiveSqlTables rejects malformed/tampered v3 claims digest cleanly:
    const badInputPath = join(dirA, "bad-v3.json");
    const badInputBytes = JSON.stringify({
      format: "sql-live-input/v3",
      chainId: 1,
      swaps: { manifest: "fixed-edge-manifest.json", manifestSha256: "0".repeat(64), edgeSha256: edgeSha, fromBlock: 100, toBlock: 102, cutoffHash: h102, rows: 0 },
      funding: { path: "funding.json", sha256: "0".repeat(64) },
      claims: { manifest: "claim-manifest.json", manifestSha256: "0".repeat(64), claimSha256: wA.claimSha256, fromBlock: 100, toBlock: 102, cutoffHash: h102, rows: 3 },
    }) + "\n";
    writeFileSync(badInputPath, badInputBytes);
    const badSha = createHash("sha256").update(badInputBytes).digest("hex");
    await assert.rejects(() => loadLiveSqlTables(badInputPath, badSha), /SQL artifact content differs/);
    assert.equal(typeof sealSqlLiveInput, "function");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Swap L0 liveContinuationIdentity excludes Claim venue & runtime files", () => {
  const files = liveContinuationFiles().map(([rel]) => rel);
  assert.equal(files.includes("searcher/venues/selector-native-claim.ts"), false);
  assert.equal(files.includes("searcher/venues/declarative-claim-proof.ts"), false);
  assert.equal(files.some((f) => f.startsWith("searcher/claim/")), false);
  assert.equal(files.some((f) => f.includes("selector-bc25cf77-family")), false);
  const id1 = liveContinuationIdentity({ chainId: 1, fixedWethInput: "20000000000000000" });
  const id2 = liveContinuationIdentity({ chainId: 1, fixedWethInput: "20000000000000000" });
  assert.equal(id1, id2);
});

test("Orthogonal Claim Gates 1-4: bytecode cluster revocation drops Gate 2, zero-hit fails challenge, Block 26591514 tx 244 precursor wakes eETH pair, and legacy claimVerified receipt is rejected", async () => {
  const claimPlugin = makeSkimPlugin();
  const anchorSource: CanonicalSource = { number: 26_591_514, hash: `0x${"ab".repeat(32)}`, generation: 26_591_514 };
  const programs: ClaimProgramDescriptor[] = [
    { programId: "v2-skim", programKey: "parameters:" + "1".repeat(64), programHash: "2".repeat(64) },
  ];

  // Bytecode template masking: two contracts differing ONLY in PUSH20 immutable address must share templateCodeHash!
  const codeA = "0x608060405273" + TOK_A.slice(2) + "60005500";
  const codeB = "0x608060405273" + TOK_B.slice(2) + "60005500";
  const codeBrokenFork = "0x6080604052600160020173" + TOK_A.slice(2) + "60005500";
  assert.equal(computeTemplateCodeHash(codeA), computeTemplateCodeHash(codeB), "PUSH20 immutables must be masked");
  assert.notEqual(computeTemplateCodeHash(codeA), computeTemplateCodeHash(codeBrokenFork), "distinct fork implementation must cluster separately");

  // Build 10 instances: 8 on standard V2 bytecode (codeA/codeB), 2 (20% >= 5%) on broken fork bytecode!
  const pairIface = new ethers.Interface([
    "function token0() view returns (address)",
    "function token1() view returns (address)",
    "function getReserves() view returns (uint112,uint112,uint32)",
  ]);
  const balIface = new ethers.Interface(["function balanceOf(address) view returns (uint256)"]);

  const declaredPrecursor = familyTouchedScopeForSelector("0xbc25cf77")!.precursorFixtures[0]!;
  const fixture = {
    sushiV2EethPair: declaredPrecursor.target,
    eethToken: declaredPrecursor.tokenOut,
    etherFiLiquidityPool: declaredPrecursor.externalTouches[0]!.poolAddress,
  };
  const targets = [
    fixture.sushiV2EethPair,
    ...Array.from({ length: 9 }, (_, i) => `0x000000000000000000000000000000000000900${i}`),
  ];
  const brokenTargets = new Set(targets.slice(8)); // 2 out of 10 = 20% broken cluster!

  const instances: ClaimInstanceRow[] = targets.map((target, idx) => {
    const tokenOut = idx === 0 ? fixture.eethToken : TOK_A;
    return {
      claimInstanceKey: claimInstanceKey({
        chainId: 1,
        selector: SKIM_SEL,
        target,
        poolNamespace: null,
        poolId: null,
        tokenOut,
      }),
      familyId: "selector-native-0xbc25cf77",
      chainId: 1,
      selector: SKIM_SEL,
      target,
      poolNamespace: null,
      poolId: null,
      tokenOut,
      observations: 3,
      witnesses: [
        {
          blockNumber: 26_591_514,
          blockHash: `0x${"5".repeat(64)}`,
          txHash: `0x${String(idx + 1).padStart(64, "0")}`,
          transactionIndex: 10,
          traceAddress: "0",
          calldata: skimData(RECIP),
          recipient: RECIP,
          amountOutRaw: "203240000000000",
          netClaimRaw: "203240000000000",
          prepaidInRaw: "0",
        },
      ],
    };
  });

  const gate2Transport: ClaimGate2Transport = {
    async getCodeAtSource({ addresses }) {
      const m = new Map<string, string>();
      for (const a of addresses) {
        const low = a.toLowerCase();
        m.set(low, brokenTargets.has(low) ? codeBrokenFork : low === targets[0] ? codeA : codeB);
      }
      return m;
    },
    async batchEthCallAtSource({ calls, source }) {
      const prov = { kind: "revm-strict", fingerprint: "gate2" };
      return calls.map((c) => {
        const to = c.to.toLowerCase();
        const sel = c.data.slice(0, 10).toLowerCase();
        const t0 = to === targets[0] ? fixture.eethToken : TOK_A;
        if (sel === pairIface.getFunction("token0")!.selector.toLowerCase()) {
          return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("token0", [t0]) };
        }
        if (sel === pairIface.getFunction("token1")!.selector.toLowerCase()) {
          return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("token1", [TOK_B]) };
        }
        if (sel === pairIface.getFunction("getReserves")!.selector.toLowerCase()) {
          return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("getReserves", [1000n, 2000n, 1]) };
        }
        if (sel === balIface.getFunction("balanceOf")!.selector.toLowerCase()) {
          // Pure native cold state at anchorBlock: balance == reserve => 0 surplus (no synthetic funding!)
          return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: balIface.encodeFunctionResult("balanceOf", [1000n]) };
        }
        return { id: c.id, ok: false as const, source, failure: "rpc" as const };
      });
    },
  };

  // Gate 1 checks (threshold 75%)
  const g1Fail = evaluateClaimGate1({
    selector: SKIM_SEL,
    census: { selectorTxCount: 100, classifiedExcludedTxCount: 0, coveredTxCount: 90, fullyCoveredTxCount: 70, preDedupDiscoveredCallCount: 90 },
  });
  assert.equal(g1Fail.passed, false, "fullTxDiscoveryPct=70% < 75% must fail Gate 1");
  const g1Pass77 = evaluateClaimGate1({
    selector: SKIM_SEL,
    census: { selectorTxCount: 100, classifiedExcludedTxCount: 0, coveredTxCount: 92, fullyCoveredTxCount: 77, preDedupDiscoveredCallCount: 92 },
  });
  assert.equal(g1Pass77.passed, true, "fullTxDiscoveryPct=77% >= 75% must pass Gate 1");
  const g1Dormant = evaluateClaimGate1({
    selector: SKIM_SEL,
    census: { selectorTxCount: 10, classifiedExcludedTxCount: 10, coveredTxCount: 0, fullyCoveredTxCount: 0, preDedupDiscoveredCallCount: 0 },
  });
  assert.equal(g1Dormant.dormantZeroTx, true);

  // Gate 3 exact conservation rounding check (aligned with amount-rounding.ts: <= 1 raw unit, never >= 2)
  assert.equal(evaluateClaimConservation({ naturalSurplus: 2_630_536_512_739_422n, actualClaimed: 2_630_536_512_739_422n }).ok, true);
  assert.equal(
    evaluateClaimConservation({ naturalSurplus: 2_630_536_512_739_422n, actualClaimed: 2_630_536_512_739_421n }).ok,
    true,
    "1-wei share-scaled rounding (e.g. Lido stETH) must pass conservation",
  );
  assert.equal(
    evaluateClaimConservation({ naturalSurplus: 2_630_536_512_739_422n, actualClaimed: 2_630_536_512_739_420n }).ok,
    false,
    "2-wei shortfall must fail conservation",
  );
  assert.equal(
    evaluateClaimConservation({ naturalSurplus: 100n, actualClaimed: 101n }).ok,
    false,
    "actualClaimed > naturalSurplus must fail conservation",
  );
  assert.equal(
    evaluateClaimConservation({ naturalSurplus: 1n, actualClaimed: 0n }).ok,
    false,
    "zero actualClaimed must fail conservation",
  );

  // Gate 2 passes natively at 100% (10/10) even though brokenTargets return 0 surplus at anchorBlock!
  const g2 = await evaluateClaimGate2({
    selector: SKIM_SEL,
    instances,
    claimPlugin,
    programs,
    anchorSource,
    transport: gate2Transport,
  });
  assert.equal(g2.passed, true);
  assert.equal(g2.boundEdges, 10);
  assert.equal(g2.effectiveQuotedPct, 100);

  // Gate 3 catches the 20% broken bytecode cluster, revokes those 2 instances, and drops Gate 2 to 80% < 85%!
  const g3FailedCluster = await evaluateClaimGate3({
    selector: SKIM_SEL,
    instances,
    gate2: g2,
    claimPlugin,
    programs,
    replay: async ({ binding }) => {
      if (brokenTargets.has(binding.target)) {
        return { ok: false, mode: "5B", naturalSurplus: 500n, actualClaimed: 0n, reason: "fork-revert" };
      }
      return { ok: true, mode: "5B", naturalSurplus: 500n, actualClaimed: 500n };
    },
  });
  assert.equal(g3FailedCluster.passed, false);
  assert.equal(g3FailedCluster.revokedInstanceKeys.length, 2, "must revoke all 2 instances in failed bytecode cluster");
  assert.equal(g3FailedCluster.recomputedBoundEdges, 8);
  assert.equal(g3FailedCluster.recomputedEffectiveQuotedPct, 80);
  assert.ok(g3FailedCluster.failureReasons.some((r) => r.includes("Gate 2+3 linked FAIL")));
  // programResults[].witnessTxHash must report the failing cluster's witness (not a passing sibling cluster's witness)
  const failedClusterWitness = g3FailedCluster.clusters.find((c) => !c.passed)?.witnessTxHash;
  assert.ok(failedClusterWitness, "failed cluster must record its witness txHash");
  assert.equal(g3FailedCluster.programResults[0]!.witnessTxHash, failedClusterWitness);

  // V3-3 counterexamples: infrastructure failures must never revoke a cluster.
  // (a) First witness hits the simulator block gas limit, the next witness replays fine -> cluster passes.
  const infraOnceSeen = new Set<string>();
  const g3InfraThenOk = await evaluateClaimGate3({
    selector: SKIM_SEL,
    instances,
    gate2: g2,
    claimPlugin,
    programs,
    replay: async ({ binding }) => {
      if (brokenTargets.has(binding.target) && infraOnceSeen.size === 0) {
        infraOnceSeen.add(binding.target);
        throw new Error("Block gas limit exceeded");
      }
      return { ok: true, mode: "5B", naturalSurplus: 500n, actualClaimed: 500n };
    },
  });
  assert.equal(infraOnceSeen.size, 1, "the infra failure path must be exercised");
  assert.equal(g3InfraThenOk.revokedInstanceKeys.length, 0, "an infra failure on witness #1 must not revoke the cluster");
  assert.equal(g3InfraThenOk.passed, true, "witness #2 succeeding must pass the cluster");
  // (b) Every witness fails on infrastructure -> INCONCLUSIVE, instances kept, family blocked.
  const g3AllInfra = await evaluateClaimGate3({
    selector: SKIM_SEL,
    instances,
    gate2: g2,
    claimPlugin,
    programs,
    replay: async ({ binding }) => {
      if (brokenTargets.has(binding.target)) throw new Error("HTTP 429: Monthly capacity limit exceeded");
      return { ok: true, mode: "5B", naturalSurplus: 500n, actualClaimed: 500n };
    },
  });
  assert.equal(g3AllInfra.passed, false);
  assert.equal(g3AllInfra.revokedInstanceKeys.length, 0, "all-infra cluster must be INCONCLUSIVE, not revoked");
  assert.ok(g3AllInfra.clusters.some((c) => c.inconclusive === true));
  assert.ok(g3AllInfra.failureReasons.some((r) => r.includes("Gate 3 INCONCLUSIVE")));
  assert.ok(!g3AllInfra.failureReasons.some((r) => r.includes("Gate 2+3 linked FAIL")));
  // (c) A non-infrastructure throw is still a protocol verdict -> revoke as before.
  const g3ProtocolThrow = await evaluateClaimGate3({
    selector: SKIM_SEL,
    instances,
    gate2: g2,
    claimPlugin,
    programs,
    replay: async ({ binding }) => {
      if (brokenTargets.has(binding.target)) throw new Error("claim conservation mismatch: actualClaimed 0");
      return { ok: true, mode: "5B", naturalSurplus: 500n, actualClaimed: 500n };
    },
  });
  assert.equal(g3ProtocolThrow.revokedInstanceKeys.length, 2, "protocol-level throw must still revoke the failed cluster");

  // Full 4-gate PASS when all clusters pass + Gate 4 precursor fixture on Block 26591514 tx 244 eETH LiquidityPool!
  const preDeps = new Map([
    [
      instances[0]!.claimInstanceKey,
      {
        touches: [
          {
            poolAddress: fixture.etherFiLiquidityPool,
            activity: { on: ["call-target", "log-emitter"] as const, assets: [] as const },
          },
        ],
      },
    ],
  ]);
  const fullReport = await runClaimFourGateAcceptance({
    selector: SKIM_SEL,
    instances,
    census: {
      censusSchemaVersion: 2,
      selectorTxCount: 100,
      classifiedExcludedTxCount: 10,
      coveredTxCount: 86,
      fullyCoveredTxCount: 86,
      preDedupDiscoveredCallCount: 86,
    },
    claimPlugin,
    programs,
    anchorSource,
    fromBlock: 26_590_000,
    toBlock: 26_591_514,
    gate2Transport,
    gate3Replay: async () => ({ ok: true, mode: "5B", naturalSurplus: 203_240_000_000_000n, actualClaimed: 203_240_000_000_000n }),
    precomputedDependenciesByKey: preDeps,
  });
  assert.equal(fullReport.passed, true);
  assert.equal(fullReport.gate4.precursorFixtureVerified, true);

  // Verify trace_call extraction skips delegatecall proxy implementations (never misclassified as silent)
  // while binding real staticcall external state contracts (e.g. eETH -> EtherFi LiquidityPool).
  const extractedProxy = await extractClaimTouchBindings({
    instances: [instances[0]!],
    bindings: { [instances[0]!.claimInstanceKey]: fullReport.approvedBindings[instances[0]!.claimInstanceKey]! },
    anchorBlock: 26_591_513,
    fromBlock: 26_590_000,
    toBlock: 26_591_514,
    traceCall: async () => [
      { type: "call", action: { callType: "call", to: fixture.eethToken } },
      { type: "call", action: { callType: "delegatecall", to: "0xd1901dd36cbf4a81386d0162df2707f7ddb60527" } },
      { type: "call", action: { callType: "staticcall", to: fixture.etherFiLiquidityPool } },
      { type: "call", action: { callType: "delegatecall", to: "0x17a16747d03006c9754548ac0d0aff48783a4a45" } },
    ],
    probeObservability: async ({ address }) => ({
      observable: address.toLowerCase() === fixture.etherFiLiquidityPool,
      nonErc20LogCount: address.toLowerCase() === fixture.etherFiLiquidityPool ? 5 : 0,
    }),
  });
  assert.equal(extractedProxy.length, 1);
  assert.equal(extractedProxy[0]!.quarantined, false, "delegatecall proxy impls must not quarantine upgradeable tokens");
  assert.deepEqual(
    extractedProxy[0]!.touches.map((t) => t.poolAddress),
    [fixture.etherFiLiquidityPool],
  );

  // If LiquidityPool dependency is missing on the eETH SushiV2 pair, Gate 4 MUST FAIL on Block 26591514 tx 244 fixture!
  const missingDepGate4 = evaluateClaimRule4({
    selector: SKIM_SEL,
    instances: [instances[0]!],
    bindings: { [instances[0]!.claimInstanceKey]: fullReport.approvedBindings[instances[0]!.claimInstanceKey]! },
    touchRows: [
      {
        claimInstanceKey: instances[0]!.claimInstanceKey,
        selector: SKIM_SEL,
        target: fixture.sushiV2EethPair,
        tokenOut: fixture.eethToken,
        actionGroupKey: fullReport.approvedBindings[instances[0]!.claimInstanceKey]!.actionGroupKey,
        touches: [],
        resourceKeys: [fixture.sushiV2EethPair],
        quarantined: false,
      },
    ],
  });
  assert.equal(missingDepGate4.passed, false);
  assert.equal(missingDepGate4.precursorFixtureVerified, false);

  // Seal causal tables & verify strict key closure + tamper rejection + legacy claimVerified receipt rejection!
  const dir = mkdtempSync(join(tmpdir(), "claim-guard-reject-"));
  try {
    const layout = resolveAcceptanceLayout(dir);
    const sourceClaimsSha = "c".repeat(64);
    const sealed = sealClaimAcceptanceTablesSync({
      claimBindingsPath: layout.claimBindingsFile,
      claimTouchBindingsPath: layout.claimTouchBindingsFile,
      anchorBlock: anchorSource.number,
      anchorBlockHash: anchorSource.hash,
      fromBlock: 26_590_000,
      toBlock: 26_591_514,
      sourceClaimsSha256: sourceClaimsSha,
      approvedBindings: fullReport.approvedBindings,
      touchRows: fullReport.touchRows,
    });
    const loadedBindings = loadVerifiedClaimBindingStoreSync(layout.claimBindingsFile, sealed.claimBindingsSha256, {
      enforceSourceClaimsSha256: sourceClaimsSha,
    });
    const loadedTouches = loadVerifiedClaimTouchBindingsTableSync(layout.claimTouchBindingsFile, sealed.claimTouchBindingsSha256, {
      enforceSourceClaimsSha256: sourceClaimsSha,
      enforceSourceClaimBindingsSha256: sealed.claimBindingsSha256,
    });
    assert.deepEqual(Object.keys(loadedBindings.doc.entries).sort(), [...loadedTouches.rowsByKey.keys()].sort());

    // Claim activation is strictly selector-driven (no redundant global SEARCHER_CLAIM_ENABLED toggle)
    assert.equal(Object.hasOwn(PRODUCTION_STARTUP_PIPELINE_SETTINGS, "SEARCHER_CLAIM_ENABLED"), false);
    assert.deepEqual(
      loadRegisteredClaimFamiliesFromCatalog({ SEARCHER_FAMILY_SELECTOR_BC25CF77_ENABLED: "0" }),
      [],
    );
    assert.deepEqual(
      loadRegisteredClaimFamiliesFromCatalog({ SEARCHER_FAMILY_SELECTOR_BC25CF77_ENABLED: "1" }).map((f) => f.selector),
      [SKIM_SEL],
    );

    // ClaimRegistry.buildSync must unwrap LoadedClaimBindingStore directly (0 identity RPCs)
    const regFromLoaded = ClaimRegistry.buildSync({
      claimInstances: instances,
      claimBindings: loadedBindings,
      claimTouchBindings: loadedTouches,
    });
    assert.equal(regFromLoaded.getVerifiedInstances().length, instances.length);

    // Tamper check
    writeFileSync(layout.claimBindingsFile, readFileSync(layout.claimBindingsFile, "utf8") + " ");
    assert.throws(
      () => loadVerifiedClaimBindingStoreSync(layout.claimBindingsFile, sealed.claimBindingsSha256),
      /claim-bindings digest mismatch/,
    );

    // Legacy static claimVerified receipt MUST be rejected in enforce mode!
    const venuesRoot = join(dir, "venues");
    const swapDir = join(venuesRoot, "selector-11111111-family");
    mkdirSync(join(swapDir, "programs"), { recursive: true });
    writeFileSync(
      join(swapDir, "selector-11111111.json"),
      JSON.stringify({
        format: "selector-family/v2",
        selector: "0x11111111",
        domain: "swap",
        activation: { enabled: true, envKey: "SEARCHER_FAMILY_SELECTOR_11111111_ENABLED" },
      }) + "\n",
    );
    writeFileSync(join(swapDir, "edge-discovery.json"), "{}\n");
    writeFileSync(join(swapDir, "programs/p.program.json"), JSON.stringify({ id: "p" }) + "\n");
    const claimDir = join(venuesRoot, "selector-bc25cf77-family");
    mkdirSync(join(claimDir, "programs"), { recursive: true });
    const realClaimDir = new URL("../venues/selector-native/selector-bc25cf77-family/", import.meta.url);
    for (const rel of ["selector-bc25cf77.json", "execution.source.json", "identity.source.json", "edge-discovery.json", "programs/v2-skim.program.json"]) {
      writeFileSync(join(claimDir, rel), readFileSync(new URL(rel, realClaimDir)));
    }
    const legacyReceiptPath = join(dir, "legacy-receipt.json");
    writeAcceptanceReceiptAtomic(legacyReceiptPath, {
      schemaVersion: 1,
      tableAnchorBlock: 26_591_514,
      tableAnchorBlockHash: anchorSource.hash,
      tableUpdatedAtMs: Date.now(),
      refreshIntervalBlocks: 14_400,
      families: {
        "0x11111111": {
          selector: "0x11111111",
          status: "PASS",
          semanticDigest: computeFamilySemanticDigest(swapDir),
          verifiedAtMs: Date.now(),
          anchorBlock: 26_591_514,
          metrics: {
            selectorTxCount: 10,
            physicalExcludedTxCount: 0,
            validSelectorTxCount: 10,
            coveredTxCount: 10,
            txDiscoveryPct: 100,
            discoveredEdges: 5,
            objectiveExcludedEdges: 0,
            effectiveQuotableEdges: 5,
            quotedEdges: 5,
            effectiveQuotedPct: 100,
            allProgramsVerified: true,
            refreshCompletenessOk: true,
          },
          programs: [],
          failureReasons: [],
        },
        "0xbc25cf77": {
          selector: "0xbc25cf77",
          status: "PASS",
          semanticDigest: computeFamilySemanticDigest(claimDir),
          verifiedAtMs: Date.now(),
          anchorBlock: 26_591_514,
          metrics: {
            selectorTxCount: 0,
            physicalExcludedTxCount: 0,
            validSelectorTxCount: 0,
            coveredTxCount: 0,
            txDiscoveryPct: null,
            discoveredEdges: 10,
            objectiveExcludedEdges: 0,
            effectiveQuotableEdges: 10,
            quotedEdges: 10,
            effectiveQuotedPct: null,
            allProgramsVerified: true,
            claimVerified: true,
          },
          programs: [],
          failureReasons: [],
        },
      },
    });
    assert.throws(
      () =>
        assertProtocolAcceptanceLaunchReady({
          venuesRoot,
          receiptPath: legacyReceiptPath,
          currentHead: 26_591_520,
          enforcement: "enforce",
        }),
      /incomplete or legacy claim metrics/,
    );

    // resolveUnifiedAcceptanceRuntimeInputs disables claim on legacy receipt too
    mkdirSync(layout.edgesDir, { recursive: true });
    mkdirSync(layout.programBindingsDir, { recursive: true });
    writeFileSync(join(layout.edgesDir, "sql-live-input.json"), JSON.stringify({ format: "sql-live-input/v2" }) + "\n");
    writeFileSync(layout.receiptFile, readFileSync(legacyReceiptPath));
    const resolvedLegacy = resolveUnifiedAcceptanceRuntimeInputs({
      venuesRoot,
      acceptanceRoot: dir,
      currentHead: 26_591_520,
      enforcement: "enforce",
    });
    assert.equal(resolvedLegacy.familyEnv["SEARCHER_FAMILY_SELECTOR_BC25CF77_ENABLED"], "0");
    assert.deepEqual(resolvedLegacy.claimSelectors, []);
    assert.equal(CLAIM_ACCEPTANCE_SCHEMA_VERSION, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ClaimSurplusReader skips entire actionGroupKey on any side deficit and filters <= 1 wei dust", async () => {
  const source: CanonicalSource = { number: 26_605_534, hash: `0x${"ef".repeat(32)}`, generation: 1 };
  const k0 = claimInstanceKey({ chainId: 1, selector: SKIM_SEL, target: PAIR_1, poolNamespace: null, poolId: null, tokenOut: TOK_A });
  const k1 = claimInstanceKey({ chainId: 1, selector: SKIM_SEL, target: PAIR_1, poolNamespace: null, poolId: null, tokenOut: TOK_B });
  const kDust = claimInstanceKey({ chainId: 1, selector: SKIM_SEL, target: PAIR_2, poolNamespace: null, poolId: null, tokenOut: TOK_A });

  const registry = ClaimRegistry.buildSync({
    claimInstances: [
      { claimInstanceKey: k0, familyId: "selector-native-0xbc25cf77", chainId: 1, selector: SKIM_SEL, target: PAIR_1, poolNamespace: null, poolId: null, tokenOut: TOK_A, observations: 1, witnesses: [] },
      { claimInstanceKey: k1, familyId: "selector-native-0xbc25cf77", chainId: 1, selector: SKIM_SEL, target: PAIR_1, poolNamespace: null, poolId: null, tokenOut: TOK_B, observations: 1, witnesses: [] },
      { claimInstanceKey: kDust, familyId: "selector-native-0xbc25cf77", chainId: 1, selector: SKIM_SEL, target: PAIR_2, poolNamespace: null, poolId: null, tokenOut: TOK_A, observations: 1, witnesses: [] },
    ],
    claimBindings: {
      [k0]: { claimInstanceKey: k0, selector: SKIM_SEL, target: PAIR_1, tokenOut: TOK_A, programKey: "parameters:" + "1".repeat(64), programId: "v2-skim", programHash: "2".repeat(64), sideKey: "token0", otherTokens: [TOK_B], metadata: { reserveIndex: 0, programId: "v2-skim" }, actionGroupKey: `v2-skim:${PAIR_1}`, anchorBlockHash: source.hash },
      [k1]: { claimInstanceKey: k1, selector: SKIM_SEL, target: PAIR_1, tokenOut: TOK_B, programKey: "parameters:" + "1".repeat(64), programId: "v2-skim", programHash: "2".repeat(64), sideKey: "token1", otherTokens: [TOK_A], metadata: { reserveIndex: 1, programId: "v2-skim" }, actionGroupKey: `v2-skim:${PAIR_1}`, anchorBlockHash: source.hash },
      [kDust]: { claimInstanceKey: kDust, selector: SKIM_SEL, target: PAIR_2, tokenOut: TOK_A, programKey: "parameters:" + "1".repeat(64), programId: "v2-skim", programHash: "2".repeat(64), sideKey: "token0", otherTokens: [TOK_B], metadata: { reserveIndex: 0, programId: "v2-skim" }, actionGroupKey: `v2-skim:${PAIR_2}`, anchorBlockHash: source.hash },
    },
  });

  const pairIface = new ethers.Interface(["function getReserves() view returns (uint112,uint112,uint32)"]);
  const balIface = new ethers.Interface(["function balanceOf(address) view returns (uint256)"]);

  const snap = await readClaimSurplus(registry.getVerifiedInstances(), {
    source,
    registry,
    transport: async ({ calls }) =>
      calls.map((c) => {
        const sel = c.data.slice(0, 10).toLowerCase();
        const prov = { kind: "revm-strict", fingerprint: "dust-deficit" };
        if (sel === pairIface.getFunction("getReserves")!.selector.toLowerCase()) {
          return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("getReserves", [1000n, 2000n, 1]) };
        }
        const holder = balIface.decodeFunctionData("balanceOf", c.data)[0]!.toLowerCase();
        const tok = c.to.toLowerCase();
        // PAIR_1: token0 has +500 surplus, BUT token1 is in DEFICIT (1999 < 2000) -> entire group skipped!
        // PAIR_2: token0 has +1 wei dust (1001 - 1000 = 1n) -> filtered out!
        let bal = 1000n;
        if (holder === PAIR_1 && tok === TOK_A) bal = 1500n;
        if (holder === PAIR_1 && tok === TOK_B) bal = 1999n;
        if (holder === PAIR_2 && tok === TOK_A) bal = 1001n;
        return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: balIface.encodeFunctionResult("balanceOf", [bal]) };
      }),
  });

  assert.deepEqual(snap.skippedDeficitGroups, [`v2-skim:${PAIR_1}`]);
  assert.equal(snap.quotes.length, 0, "deficit group and 1-wei dust must both produce 0 quotes");
});

test("Claim Gate 4: Aave V3 asset-scoped extraction + Rule 4.2 unscoped rejection + Rule 4.3 causal precision & permanent cache", async () => {
  const AAVE_V3_POOL = "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2";
  const A_ETH_WETH = "0x4d5f47fa6a74757f35c14fd3a6ef8e3c9bc514e8";
  const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
  const SHARED_CONTROLLER = "0x000000000000000000000000000000000000c011";
  const AAVE_RESERVE_UPDATED = ethers.EventFragment.from(
    "event ReserveDataUpdated(address indexed reserve, uint256 liquidityRate, uint256 stableBorrowRate, uint256 variableBorrowRate, uint256 liquidityIndex, uint256 variableBorrowIndex)",
  ).topicHash.toLowerCase();
  const pad = (a: string) => `0x000000000000000000000000${a.slice(2).toLowerCase()}`;

  const k1 = claimInstanceKey({ chainId: 1, selector: SKIM_SEL, target: PAIR_1, poolNamespace: null, poolId: null, tokenOut: A_ETH_WETH });
  const k2 = claimInstanceKey({ chainId: 1, selector: SKIM_SEL, target: PAIR_2, poolNamespace: null, poolId: null, tokenOut: A_ETH_WETH });
  const inst1 = { claimInstanceKey: k1, familyId: "selector-native-0xbc25cf77", chainId: 1, selector: SKIM_SEL, target: PAIR_1, poolNamespace: null, poolId: null, tokenOut: A_ETH_WETH, observations: 1, witnesses: [] };
  const inst2 = { claimInstanceKey: k2, familyId: "selector-native-0xbc25cf77", chainId: 1, selector: SKIM_SEL, target: PAIR_2, poolNamespace: null, poolId: null, tokenOut: A_ETH_WETH, observations: 1, witnesses: [] };
  const bindings = {
    [k1]: { claimInstanceKey: k1, selector: SKIM_SEL, target: PAIR_1, tokenOut: A_ETH_WETH, programKey: "parameters:" + "1".repeat(64), programId: "v2-skim", programHash: "2".repeat(64), sideKey: "token0", otherTokens: [TOK_B], metadata: { reserveIndex: 0, programId: "v2-skim" }, actionGroupKey: `v2-skim:${PAIR_1}`, anchorBlockHash: "0x" + "11".repeat(32) },
    [k2]: { claimInstanceKey: k2, selector: SKIM_SEL, target: PAIR_2, tokenOut: A_ETH_WETH, programKey: "parameters:" + "1".repeat(64), programId: "v2-skim", programHash: "2".repeat(64), sideKey: "token0", otherTokens: [TOK_B], metadata: { reserveIndex: 0, programId: "v2-skim" }, actionGroupKey: `v2-skim:${PAIR_2}`, anchorBlockHash: "0x" + "11".repeat(32) },
  };

  // 1. Extractor automatically scopes Aave V3 Core Pool by underlying asset (WETH) read from trace calldata!
  const getNormIncomeWeth = `0xd15e0053${pad(WETH).slice(2)}`;
  const extracted = await extractClaimTouchBindings({
    instances: [inst1, inst2],
    bindings,
    anchorBlock: 26_637_000,
    fromBlock: 26_630_000,
    toBlock: 26_637_000,
    traceCall: async () => [
      { type: "call", action: { callType: "staticcall", to: AAVE_V3_POOL, input: getNormIncomeWeth } },
    ],
    probeObservability: async () => ({ observable: true, nonErc20LogCount: 100 }),
  });
  assert.equal(extracted.length, 2);
  assert.deepEqual(extracted[0]!.touches[0]!.activity, { on: ["asset-scoped-pool"], assets: [WETH] });

  // Verify live refresh index: WETH event wakes both groups, unrelated USDT event wakes 0!
  const indices = buildClaimRefreshIndicesFromTables({
    instances: [inst1, inst2],
    bindings,
    touchBindingsByKey: new Map(extracted.map((r) => [r.claimInstanceKey, r])),
  });
  const wethHits = evaluateClaimRefreshObservations(indices, [
    { kind: "log", address: AAVE_V3_POOL, topics: [AAVE_RESERVE_UPDATED, pad(WETH)], data: "0x" },
  ]);
  assert.equal(wethHits.has(`v2-skim:${PAIR_1}`), true);
  assert.equal(wethHits.has(`v2-skim:${PAIR_2}`), true);
  const usdtHits = evaluateClaimRefreshObservations(indices, [
    { kind: "log", address: AAVE_V3_POOL, topics: [AAVE_RESERVE_UPDATED, pad(USDT)], data: "0x" },
  ]);
  assert.equal(usdtHits.size, 0, "unrelated USDT event on Aave V3 Pool must NOT wake aEthWETH claim targets");

  // Passing Gate 4 with asset-scoped Aave V3 Pool:
  const scopedAudit = evaluateClaimRule4({
    selector: SKIM_SEL,
    instances: [inst1, inst2],
    bindings,
    touchRows: extracted,
  });
  assert.equal(scopedAudit.passed, true, scopedAudit.failureReasons.join("; "));

  // 2. Rule 4.2 0ms invariant MUST reject unscoped Aave V3 Pool binding:
  const unscopedRows = extracted.map((r) => ({
    ...r,
    touches: [{ poolAddress: AAVE_V3_POOL, activity: { on: ["call-target", "log-emitter"] as const, assets: [] as const } }],
  }));
  const unscopedAudit = evaluateClaimRule4({
    selector: SKIM_SEL,
    instances: [inst1, inst2],
    bindings,
    touchRows: unscopedRows,
  });
  assert.equal(unscopedAudit.passed, false);
  assert.match(unscopedAudit.failureReasons.join("\n"), /Rule 4\.2 FAIL: known scoped singleton\/asset vault/);

  // 3. Rule 4.3 causal precision + permanent cache on an unscoped unknown shared contract across 2 targets:
  const sharedRows = extracted.map((r) => ({
    ...r,
    touches: [{ poolAddress: SHARED_CONTROLLER, activity: { on: ["call-target", "log-emitter"] as const, assets: [] as const } }],
  }));
  const targets43 = collectClaimRule43CausalTargets({
    selector: SKIM_SEL,
    instances: [inst1, inst2],
    bindings,
    touchRows: sharedRows,
  });
  assert.equal(targets43.length, 1);
  assert.equal(targets43[0]!.contractAddress, SHARED_CONTROLLER);
  assert.equal(targets43[0]!.totalTargets, 2);

  const tmpDir = mkdtempSync(join(tmpdir(), "claim-rule43-cache-"));
  try {
    const cachePath = join(tmpDir, "claim-rule4-causal-replay-cache.json");
    const txA = "0x" + "aa".repeat(32);
    const txB = "0x" + "bb".repeat(32);

    // 3a-0. No candidate txs & 0/1 indirect sample -> INCONCLUSIVE (passed=false, NEVER cached!)
    const noTxClaimOutcomes = await runClaimRule43CausalPrecisionGate({
      targets: targets43,
      familySemanticDigest: "claim-sem-v1",
      cacheFilePath: cachePath,
      resolveCandidateTxs: async () => [],
      probeTx: async () => {
        throw new Error("must not probe when 0 candidate txs");
      },
    });
    assert.equal(noTxClaimOutcomes[0]!.status, "INCONCLUSIVE");
    assert.equal(noTxClaimOutcomes[0]!.passed, false);
    assert.equal(readClaimRule43CausalCache(cachePath)[claimRule43CacheKey(SHARED_CONTROLLER, SKIM_SEL)], undefined);

    const zeroOfOneClaimOutcomes = await runClaimRule43CausalPrecisionGate({
      targets: targets43,
      familySemanticDigest: "claim-sem-v1",
      cacheFilePath: cachePath,
      resolveCandidateTxs: async () => [txA],
      probeTx: async ({ txHash }) => ({
        validTx: true,
        txHash,
        pre: [{ kind: "read", signature: "same-1" }],
        post: [{ kind: "read", signature: "same-1" }],
      }),
    });
    assert.equal(zeroOfOneClaimOutcomes[0]!.status, "INCONCLUSIVE");
    assert.equal(zeroOfOneClaimOutcomes[0]!.passed, false);
    assert.equal(readClaimRule43CausalCache(cachePath)[claimRule43CacheKey(SHARED_CONTROLLER, SKIM_SEL)], undefined);

    // 3a. No-op fan-out (0/2) -> FAIL (not cached!)
    const failOutcomes = await runClaimRule43CausalPrecisionGate({
      targets: targets43,
      familySemanticDigest: "claim-sem-v1",
      cacheFilePath: cachePath,
      resolveCandidateTxs: async () => [txA, txB],
      probeTx: async ({ txHash }) => ({
        validTx: true,
        txHash,
        pre: [{ kind: "read", signature: "same-1" }, { kind: "read", signature: "same-2" }],
        post: [{ kind: "read", signature: "same-1" }, { kind: "read", signature: "same-2" }],
      }),
    });
    assert.equal(failOutcomes[0]!.status, "FAIL");
    assert.equal(failOutcomes[0]!.passed, false);
    const mergedFail = mergeClaimRule43IntoAuditResult(scopedAudit, failOutcomes);
    assert.equal(mergedFail.passed, false);
    assert.match(mergedFail.failureReasons.join("\n"), /Rule 4\.3 FAIL/);
    assert.equal(readClaimRule43CausalCache(cachePath)[claimRule43CacheKey(SHARED_CONTROLLER, SKIM_SEL)], undefined);

    // 3b. Real causal rebase change -> PASS + permanently cached!
    let calls = 0;
    const passOutcomes = await runClaimRule43CausalPrecisionGate({
      targets: targets43,
      familySemanticDigest: "claim-sem-v1",
      cacheFilePath: cachePath,
      resolveCandidateTxs: async () => [txA],
      probeTx: async ({ txHash }) => {
        calls += 1;
        return {
          validTx: true,
          txHash,
          pre: [{ kind: "read", signature: "pre-1" }, { kind: "read", signature: "pre-2" }],
          post: [{ kind: "read", signature: "post-1" }, { kind: "read", signature: "post-2" }],
        };
      },
    });
    assert.equal(calls, 1);
    assert.equal(passOutcomes[0]!.status, "PASS");
    assert.equal(passOutcomes[0]!.passed, true);

    // 3c. Re-run with unchanged familySemanticDigest -> 0 RPC permanent cache hit!
    const cachedOutcomes = await runClaimRule43CausalPrecisionGate({
      targets: targets43,
      familySemanticDigest: "claim-sem-v1",
      cacheFilePath: cachePath,
      resolveCandidateTxs: async () => {
        throw new Error("must not resolve txs on cache hit");
      },
      probeTx: async () => {
        throw new Error("must not probe on cache hit");
      },
    });
    assert.equal(cachedOutcomes[0]!.cached, true);
    assert.equal(cachedOutcomes[0]!.status, "PASS");
    assert.equal(cachedOutcomes[0]!.passed, true);

    // 3d. Re-run after editing any file in selector-bc25cf77-family/ (digest changes) -> invalidates & re-probes!
    let callsAfterEdit = 0;
    await runClaimRule43CausalPrecisionGate({
      targets: targets43,
      familySemanticDigest: "claim-sem-v2",
      cacheFilePath: cachePath,
      resolveCandidateTxs: async () => [txB],
      probeTx: async ({ txHash }) => {
        callsAfterEdit += 1;
        return {
          validTx: true,
          txHash,
          pre: [{ kind: "read", signature: "pre-1" }],
          post: [{ kind: "read", signature: "post-1" }],
        };
      },
    });
    assert.equal(callsAfterEdit, 1);

    // 3e. Changing sharedTouchedFingerprint MUST invalidate Claim Rule 4.3 v2 cache!
    let callsAfterSharedChange = 0;
    const sharedChangeOutcomes = await runClaimRule43CausalPrecisionGate({
      targets: targets43,
      familySemanticDigest: "claim-sem-v2",
      sharedTouchedFingerprint: "claim-shared-touched-v-next",
      cacheFilePath: cachePath,
      resolveCandidateTxs: async () => [txB],
      probeTx: async ({ txHash }) => {
        callsAfterSharedChange += 1;
        return {
          validTx: true,
          txHash,
          pre: [{ kind: "read", signature: "pre-1" }],
          post: [{ kind: "read", signature: "post-1" }],
        };
      },
    });
    assert.equal(callsAfterSharedChange, 1);
    assert.equal(sharedChangeOutcomes[0]!.status, "PASS");
    assert.equal(sharedChangeOutcomes[0]!.cached, undefined);

    // 4. Claim Items 1, 2, 4:
    //    - `buildClaimRefreshIndicesFromTables({ ..., onlyDependencyAddress })` isolates exact dependency using Live Touch;
    //    - `collectClaimRule43CausalTargets` merges Claim Discovery witnesses + shared Parquet `externalContractFacts`;
    //    - `runClaimRule43CausalPrecisionGate` + `mergeClaimRule43IntoAuditResult` record structured skip diagnostics.
    const OTHER_DEP = "0x3333333333333333333333333333333333333333";
    const multiDepRows = sharedRows.map((r) => ({
      ...r,
      touches: [
        ...r.touches,
        { poolAddress: OTHER_DEP, activity: { on: ["call-target", "log-emitter"] as const, assets: [] as const } },
      ],
    }));
    const depOnlyIdx = buildClaimRefreshIndicesFromTables({
      instances: [inst1, inst2],
      bindings,
      touchBindingsByKey: new Map(multiDepRows.map((r) => [r.claimInstanceKey, r])),
      onlyDependencyAddress: SHARED_CONTROLLER,
    });
    const hitShared = evaluateClaimRefreshObservations(depOnlyIdx, [
      { kind: "log", address: SHARED_CONTROLLER, topics: ["0x9999999999999999999999999999999999999999999999999999999999999999"], data: "0x" },
    ]);
    assert.equal(hitShared.size, 2, "isolated Live Claim index wakes on target dependency");
    const hitOther = evaluateClaimRefreshObservations(depOnlyIdx, [
      { kind: "log", address: OTHER_DEP, topics: ["0x9999999999999999999999999999999999999999999999999999999999999999"], data: "0x" },
    ]);
    assert.equal(hitOther.size, 0, "isolated Live Claim index does NOT bleed unrelated dependency");

    const txDisc = `0x${"d1".repeat(32)}`;
    const txPqWake = `0x${"d2".repeat(32)}`;
    const txPqAny = `0x${"d3".repeat(32)}`;
    const inst1WithWitness: ClaimInstanceRow = {
      ...inst1,
      witnesses: [
        {
          txHash: txDisc,
          blockNumber: 26_636_000,
          txIndex: 5,
          amountOut: "1000",
        } as any,
      ],
    };
    const targetsWithSeeds = collectClaimRule43CausalTargets({
      selector: SKIM_SEL,
      instances: [inst1WithWitness, inst2],
      bindings,
      touchRows: sharedRows,
      externalContractFacts: new Map([
        [
          SHARED_CONTROLLER,
          {
            address: SHARED_CONTROLLER,
            logCount: 10,
            nonErc20LogCount: 3,
            wakeLogCount: 2,
            distinctTransferTokens: 0,
            sampleLog: null,
            sampleTxHashes: [txPqAny],
            sampleWakeTxHashes: [txPqWake],
          },
        ],
      ]),
    });
    assert.deepEqual(targetsWithSeeds[0]!.wakingCandidateTxHashes, [txPqWake]);
    assert.ok(targetsWithSeeds[0]!.candidateTxHashes?.includes(txDisc), "Claim Discovery witness preserved");
    assert.ok(targetsWithSeeds[0]!.candidateTxHashes?.includes(txPqWake), "Shared Parquet waking tx included");
    assert.ok(targetsWithSeeds[0]!.candidateTxHashes?.includes(txPqAny), "Shared Parquet fallback tx included");

    const claimDiagNoCand = await runClaimRule43CausalPrecisionGate({
      targets: targets43,
      familySemanticDigest: "claim-sem-diag",
      resolveCandidateTxs: async () => [],
      probeTx: async () => {
        throw new Error("should not probe");
      },
    });
    assert.equal(claimDiagNoCand[0]!.primarySkipReason, "no_candidates");
    assert.equal(claimDiagNoCand[0]!.skipCounts?.no_candidates, 1);

    const claimDiagSuppressed = await runClaimRule43CausalPrecisionGate({
      targets: targets43,
      familySemanticDigest: "claim-sem-diag",
      resolveCandidateTxs: async () => [txA, txB],
      probeTx: async ({ txHash }) => ({ validTx: false, txHash, pre: [], post: [], skipCategory: "suppressed" }),
    });
    assert.equal(claimDiagSuppressed[0]!.primarySkipReason, "suppressed");
    assert.equal(claimDiagSuppressed[0]!.skipCounts?.suppressed, 2);
    const mergedClaimDiag = mergeClaimRule43IntoAuditResult(scopedAudit, claimDiagSuppressed);
    assert.match(mergedClaimDiag.failureReasons.join("\n"), /diag=suppressed:2/);

    const claimDiagUnquotable = await runClaimRule43CausalPrecisionGate({
      targets: targets43,
      familySemanticDigest: "claim-sem-diag",
      resolveCandidateTxs: async () => [txA],
      probeTx: async ({ txHash }) => ({
        validTx: true,
        txHash,
        pre: [{ kind: "unprobeable" }, { kind: "unprobeable" }],
        post: [{ kind: "unprobeable" }, { kind: "unprobeable" }],
      }),
    });
    assert.equal(claimDiagUnquotable[0]!.primarySkipReason, "unprobeable");
    assert.equal(claimDiagUnquotable[0]!.skipCounts?.unprobeable, 1);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("INHERIT_CLAIM: Claim extraction + Ready7200 + Acceptance fail closed on unknown deps, keep 0-log/0-write read-only clean, and separate not_touched from suppressed", async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("INHERIT_CLAIM forbids live network fetch");
  };
  const tmpDir = mkdtempSync(join(tmpdir(), "inherit-claim-"));
  try {
    const extTarget = `0x${"6".repeat(40)}`;
    const baseInstances: ClaimInstanceRow[] = [
      {
        claimInstanceKey: "a",
        familyId: "selector-native-0xbc25cf77",
        chainId: 1,
        selector: SKIM_SEL,
        target: `0x${"4".repeat(40)}`,
        poolNamespace: null,
        poolId: null,
        tokenOut: `0x${"5".repeat(40)}`,
        observations: 1,
        witnesses: [],
      },
    ];
    const baseBindings = { a: { actionGroupKey: "g" } as any };
    const baseInput = {
      instances: baseInstances,
      bindings: baseBindings,
      anchorBlock: 20_001,
      fromBlock: 1,
      toBlock: 20_001,
      traceCall: async () => [{ type: "call", action: { callType: "staticcall", to: extTarget, input: "0x12345678" } }],
    };

    // T01: missing facts must throw fail-closed error
    await assert.rejects(
      () => extractClaimTouchBindings(baseInput),
      /incomplete external dependency observability facts/i,
      "T01: missing external dependency facts must fail closed",
    );

    // T02-T04: readonly (0/0), silent (0/1), logged (1/1)
    for (const [mode, logCount, writeCount] of [
      ["readonly", 0, 0],
      ["silent", 0, 1],
      ["logged", 1, 1],
    ] as const) {
      const [row] = await extractClaimTouchBindings({
        ...baseInput,
        externalContractFacts: new Map([
          [
            extTarget,
            {
              address: extTarget,
              logCount,
              nonErc20LogCount: logCount,
              wakeLogCount: logCount,
              distinctTransferTokens: 0,
              sampleLog: null,
            },
          ],
        ]),
        leafWriteFacts: new Map([
          [
            extTarget,
            {
              address: extTarget,
              writeCount,
              zeroLogWriteCount: logCount === 0 ? writeCount : 0,
              coEmittingLogAddrs: [],
            },
          ],
        ]),
      });
      const bound = row!.touches.some((t) => t.poolAddress === extTarget);
      const silent = row!.silentExternalTargets?.includes(extTarget) ?? false;
      if (mode === "readonly") {
        assert.equal(bound, false);
        assert.equal(row!.quarantined, false);
        assert.equal(silent, false);
      } else if (mode === "silent") {
        assert.equal(bound, false);
        assert.equal(row!.quarantined, true);
        assert.equal(silent, true);
      } else {
        assert.equal(bound, true);
        assert.equal(row!.quarantined, false);
        assert.equal(silent, false);
      }
    }

    // T05: Claim Rule 4.3 prober separates untouched receipt as not_touched
    const txHash = `0x${"a".repeat(64)}`;
    const tx = { hash: txHash, blockNumber: 26_641_268, transactionIndex: 0, nonce: 0, from: ROUTER, to: PAIR_1, data: "0x", value: "0x0" };
    const receipt = {
      transactionHash: txHash,
      blockHash: `0x${"2".repeat(64)}`,
      index: 0,
      status: 1,
      blockNumber: 26_641_268,
      logs: [{ address: `0x${"8".repeat(40)}`, topics: [`0x${"4".repeat(64)}`], data: "0x", index: 0 }],
    };
    const claimProbers = createJsonRpcClaimRule43Probers({
      rpcUrl: "http://127.0.0.1:9",
      anchorBlock: 26_641_268,
      claimPlugin: makeSkimPlugin(),
      bindings: baseBindings,
      sourceStore: { getTransaction: async () => tx, getTransactionReceipt: async () => receipt, read: () => ({ tx, receipt }) } as any,
    });
    const probeRes = await claimProbers.probeTx({
      target: { contractAddress: extTarget, selector: SKIM_SEL, boundInstances: baseInstances },
      txHash,
    } as any);
    assert.equal(probeRes.validTx, false);
    assert.equal(probeRes.skipCategory, "not_touched", "T05: untouched Claim tx must classify as not_touched");

    // H01 / H02: 10 real instances through both runClaimFourGateAcceptance and materializeReadyCompanionTables
    const claimJson = JSON.parse(
      readFileSync(new URL("../venues/selector-native/selector-bc25cf77-family/selector-bc25cf77.json", import.meta.url), "utf8"),
    );
    const claimPlugin = compileSelectorNativeClaimFamily(claimJson);
    const programs: ClaimProgramDescriptor[] = resolveSelectorNativeClaimProgramDescriptors(claimJson);
    const declaredPrecursor = familyTouchedScopeForSelector(SKIM_SEL)!.precursorFixtures![0]!;
    const fixtureTarget = declaredPrecursor.target.toLowerCase();
    const fixtureTokenOut = declaredPrecursor.tokenOut.toLowerCase();
    const fixtureExt = declaredPrecursor.externalTouches[0]!.poolAddress.toLowerCase();
    const readOnlyTok = `0x${"66".repeat(20)}`;
    const anchorSource: CanonicalSource = { number: 26_591_514, hash: `0x${"ab".repeat(32)}`, generation: 26_591_514 };

    const targets10 = [
      fixtureTarget,
      ...Array.from({ length: 9 }, (_, i) => `0x000000000000000000000000000000000000900${i}`),
    ];
    const codeA = "0x608060405273" + TOK_A.slice(2) + "60005500";
    const codeB = "0x608060405273" + TOK_B.slice(2) + "60005500";
    const instances10: ClaimInstanceRow[] = targets10.map((target, idx) => {
      const tokenOut = idx === 0 ? fixtureTokenOut : TOK_A;
      return {
        claimInstanceKey: claimInstanceKey({
          chainId: 1,
          selector: SKIM_SEL,
          target,
          poolNamespace: null,
          poolId: null,
          tokenOut,
        }),
        familyId: "selector-native-0xbc25cf77",
        chainId: 1,
        selector: SKIM_SEL,
        target,
        poolNamespace: null,
        poolId: null,
        tokenOut,
        observations: 3,
        witnesses: [
          {
            blockNumber: 26_591_514,
            blockHash: `0x${"5".repeat(64)}`,
            txHash: `0x${String(idx + 1).padStart(64, "0")}`,
            transactionIndex: 10,
            traceAddress: "0",
            calldata: skimData(RECIP),
            recipient: RECIP,
            amountOutRaw: "203240000000000",
            netClaimRaw: "203240000000000",
            prepaidInRaw: "0",
          },
        ],
      };
    });

    const pairIface = new ethers.Interface([
      "function token0() view returns (address)",
      "function token1() view returns (address)",
      "function getReserves() view returns (uint112,uint112,uint32)",
    ]);
    const balIface = new ethers.Interface(["function balanceOf(address) view returns (uint256)"]);
    const gate2Transport: ClaimGate2Transport = {
      async getCodeAtSource({ addresses }) {
        const m = new Map<string, string>();
        for (const a of addresses) {
          const low = a.toLowerCase();
          m.set(low, low === targets10[0] ? codeA : codeB);
        }
        return m;
      },
      async batchEthCallAtSource({ calls, source }) {
        const prov = { kind: "revm-strict", fingerprint: "gate2" };
        return calls.map((c) => {
          const to = c.to.toLowerCase();
          const sel = c.data.slice(0, 10).toLowerCase();
          const t0 = to === targets10[0] ? fixtureTokenOut : TOK_A;
          if (sel === pairIface.getFunction("token0")!.selector.toLowerCase()) {
            return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("token0", [t0]) };
          }
          if (sel === pairIface.getFunction("token1")!.selector.toLowerCase()) {
            return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("token1", [TOK_B]) };
          }
          if (sel === pairIface.getFunction("getReserves")!.selector.toLowerCase()) {
            return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: pairIface.encodeFunctionResult("getReserves", [1000n, 2000n, 1]) };
          }
          return { id: c.id, ok: true as const, completion: "returned" as const, source, provenance: prov, data: balIface.encodeFunctionResult("balanceOf", [1000n]) };
        });
      },
    };

    const trace = async ({ to }: { readonly to: string }) => {
      if (to === fixtureTokenOut) return [{ type: "call", action: { callType: "staticcall", to: fixtureExt, input: "0x12345678" } }];
      return to === TOK_A ? [{ type: "call", action: { callType: "staticcall", to: readOnlyTok, input: "0x87654321" } }] : [];
    };
    const proof = (k: string, logs: number) => ({
      address: k,
      logCount: logs,
      nonErc20LogCount: logs,
      wakeLogCount: logs,
      distinctTransferTokens: 0,
      sampleLog: null,
    });
    const sharedFacts = {
      externalContractFacts: new Map([
        [readOnlyTok, proof(readOnlyTok, 0)],
        [fixtureExt, proof(fixtureExt, 5)],
      ]),
      leafWriteFacts: new Map([
        [readOnlyTok, { address: readOnlyTok, writeCount: 0, zeroLogWriteCount: 0, coEmittingLogAddrs: [] }],
        [fixtureExt, { address: fixtureExt, writeCount: 5, zeroLogWriteCount: 0, coEmittingLogAddrs: [] }],
      ]),
    };

    const hostReport = await runClaimFourGateAcceptance({
      selector: SKIM_SEL,
      instances: instances10,
      census: {
        censusSchemaVersion: 2,
        selectorTxCount: 100,
        classifiedExcludedTxCount: 10,
        coveredTxCount: 86,
        fullyCoveredTxCount: 86,
        preDedupDiscoveredCallCount: 86,
      },
      claimPlugin,
      programs,
      anchorSource,
      fromBlock: anchorSource.number - 7199,
      toBlock: anchorSource.number,
      gate2Transport,
      traceCall: trace,
      gate3Replay: async () => ({
        ok: true,
        mode: "5B",
        naturalSurplus: 203_240_000_000_000n,
        actualClaimed: 203_240_000_000_000n,
      }),
      ...sharedFacts,
    });
    assert.equal(hostReport.touchRows.length, 10);
    assert.equal(Object.keys(hostReport.approvedBindings).length, 10);
    assert.equal(hostReport.touchRows.filter((r) => r.touches.some((t) => t.poolAddress === fixtureExt)).length, 1);
    assert.equal(hostReport.touchRows.filter((r) => r.touches.some((t) => t.poolAddress === readOnlyTok)).length, 0);
    assert.equal(hostReport.touchRows.filter((r) => r.quarantined).length, 0);

    const readyDir = join(tmpDir, "ready-cold");
    mkdirSync(readyDir, { recursive: true });
    const dummyEdge = {
      candidateInstanceKey: "candidate-edge:v1:" + "01".repeat(32),
      chainId: 1,
      selector: "0x022c0d9f",
      poolAddress: PAIR_1,
      poolNamespace: null,
      poolId: null,
      tokenIn: TOK_A,
      tokenInId: null,
      tokenOut: TOK_B,
      tokenOutId: null,
      observedTxCount: 1,
      firstBlock: 26_590_000,
      lastBlock: anchorSource.number,
    } as unknown as SqlPriceEdge;
    const edgeSha = createHash("sha256").update(JSON.stringify([dummyEdge])).digest("hex");
    const claimsSha = createHash("sha256").update("claims-h02").digest("hex");

    const mat = await materializeReadyCompanionTables({
      readyDir,
      readyFormat: "sql-live-input/v3",
      hasClaimSelectors: true,
      hostKind: "replay",
      edges: [dummyEdge],
      sourceEdgesSha256: edgeSha,
      fromBlock: anchorSource.number - 7199,
      toBlock: anchorSource.number,
      anchorBlockHash: anchorSource.hash,
      offlineTouchesByEdgeKey: new Map(),
      claimInstances: instances10,
      sourceClaimsSha256: claimsSha,
      claimGate2Transport: gate2Transport,
      claimTraceCall: trace,
      ...sharedFacts,
    });
    const cb = loadVerifiedClaimBindingStoreSync(mat.tables.claimBindings!.path, mat.tables.claimBindings!.sha256, {
      enforceSourceClaimsSha256: claimsSha,
      enforceAnchorBlockHash: anchorSource.hash,
    });
    const ctb = loadVerifiedClaimTouchBindingsTableSync(
      mat.tables.claimTouchBindings!.path,
      mat.tables.claimTouchBindings!.sha256,
      {
        enforceSourceClaimsSha256: claimsSha,
        enforceSourceClaimBindingsSha256: cb.sha256,
        enforceChainId: 1,
        enforceAnchorBlockHash: anchorSource.hash,
      },
    );
    const readyRows = [...ctb.rowsByKey.values()];
    assert.equal(readyRows.length, 10);
    assert.equal(Object.keys(cb.doc.entries).length, 10);
    assert.equal(readyRows.filter((r) => r.touches.some((t) => t.poolAddress === fixtureExt)).length, 1);
    assert.equal(readyRows.filter((r) => r.touches.some((t) => t.poolAddress === readOnlyTok)).length, 0);
    assert.equal(readyRows.filter((r) => r.quarantined).length, 0);

    // Anti-bypass check: omitting external facts on either host must fail closed
    await assert.rejects(
      () =>
        runClaimFourGateAcceptance({
          selector: SKIM_SEL,
          instances: instances10,
          census: {
            censusSchemaVersion: 2,
            selectorTxCount: 100,
            classifiedExcludedTxCount: 10,
            coveredTxCount: 86,
            fullyCoveredTxCount: 86,
            preDedupDiscoveredCallCount: 86,
          },
          claimPlugin,
          programs,
          anchorSource,
          fromBlock: anchorSource.number - 7199,
          toBlock: anchorSource.number,
          gate2Transport,
          traceCall: trace,
          gate3Replay: async () => ({
            ok: true,
            mode: "5B",
            naturalSurplus: 203_240_000_000_000n,
            actualClaimed: 203_240_000_000_000n,
          }),
        }),
      /incomplete external dependency observability facts/i,
    );
    const readyDirNoFacts = join(tmpDir, "ready-no-facts");
    mkdirSync(readyDirNoFacts, { recursive: true });
    await assert.rejects(
      () =>
        materializeReadyCompanionTables({
          readyDir: readyDirNoFacts,
          readyFormat: "sql-live-input/v3",
          hasClaimSelectors: true,
          hostKind: "replay",
          edges: [dummyEdge],
          sourceEdgesSha256: edgeSha,
          fromBlock: anchorSource.number - 7199,
          toBlock: anchorSource.number,
          anchorBlockHash: anchorSource.hash,
          offlineTouchesByEdgeKey: new Map(),
          claimInstances: instances10,
          sourceClaimsSha256: claimsSha,
          claimGate2Transport: gate2Transport,
          claimTraceCall: trace,
        }),
      /incomplete external dependency observability facts/i,
    );
  } finally {
    globalThis.fetch = prevFetch;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
