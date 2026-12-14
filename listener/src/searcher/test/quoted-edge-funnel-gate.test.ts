import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AbiCoder, toBeHex } from "ethers";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { compileSelectorExecutionSource, readSelectorProgramSourcesSync } from "../build-selector-execution-source.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import {
  QuotedEdgeExclusionStore,
  definitionExecutionDigest,
} from "../quoted-edge-exclusion-store.js";
import {
  analyzeQuotedEdgeFunnel,
  classifyBatchProbeResults,
  classifyGraphPhysics,
  createRpcOnChainClassifier,
  decodeRevertSummary,
  edgePoolKey,
  relaxReturnedFloorToZero,
  selectSessionVariantOrder,
  WETH_ADDRESS,
  type FunnelEdgeInput,
  type OfflineContinuationSnapshot,
  type OnChainClassifier,
  type QuotedRowInfo,
} from "../quoted-edge-funnel-gate.js";
import type { StartupPrefixExecutionResult } from "../simulator/eth-simulate-v1.js";

const ABI = AbiCoder.defaultAbiCoder();
const addr = (n: number) => toBeHex(n, 20).toLowerCase();

function buildRealFamilyDef(selector: string, refreshPolicy: "on-touch" | "each-block") {
  const hex = selector.toLowerCase().replace(/^0x/, "");
  const dirUrl = new URL(`../venues/selector-native/selector-${hex}-family/`, import.meta.url);
  const execSrc = JSON.parse(readFileSync(new URL("execution.source.json", dirUrl), "utf8"));
  const [baseProg] = readSelectorProgramSourcesSync(dirUrl);
  const hash = "a".repeat(64);
  const rawDef = compileSelectorExecutionSource(execSrc, hash, undefined, [{ ...baseProg, id: `${baseProg!.id}-${refreshPolicy}`, refreshPolicy, sourceRefreshPolicy: refreshPolicy }]);
  return normalizeSelectorNativeExecutionDefinition(rawDef);
}

function makeEdge(input: {
  id: string;
  selector?: string;
  pool: string;
  poolId?: string | null;
  tokenIn: string;
  tokenOut: string;
}): FunnelEdgeInput {
  return {
    candidateInstanceKey: input.id,
    selector: (input.selector ?? "0x022c0d9f").toLowerCase(),
    poolAddress: input.pool.toLowerCase(),
    poolNamespace: null,
    poolId: input.poolId ?? null,
    tokenIn: input.tokenIn.toLowerCase(),
    tokenOut: input.tokenOut.toLowerCase(),
  };
}

function makeQuotedInfo(edge: FunnelEdgeInput, amountIn = 20_000_000_000_000_000n, amountOut = 1_000_000n, amountSpent = amountIn): QuotedRowInfo {
  return {
    edgeId: edge.candidateInstanceKey,
    tokenIn: edge.tokenIn,
    tokenOut: edge.tokenOut,
    poolKey: edgePoolKey(edge),
    amountIn,
    amountOut,
    amountSpent,
  };
}

test("Ruler 1 excludes unreachable, upstream-unquoted, cut-pool, partial-fill, while HARD-VETOING rescuable multihop conflicts", () => {
  const tokA = addr(0x101);
  const tokAlt = addr(0x102);
  const tokB = addr(0x103);
  const tokS = addr(0x104);
  const tokUnquotedBridge = addr(0x105);
  const tokDead = addr(0x106);
  const tokPartialOnly = addr(0x107);
  const tokPartialDest = addr(0x108);

  const poolS = addr(0x501);
  const poolCut = addr(0x502);
  const poolH = addr(0x503);
  const poolAlt1 = addr(0x504);
  const poolAlt2 = addr(0x505);
  const poolUnqBridge1 = addr(0x506);
  const poolUnqBridge2 = addr(0x507);
  const poolDead = addr(0x508);
  const poolPart = addr(0x509);
  const poolPartDown = addr(0x50a);

  // Quoted base edges
  const qS = makeEdge({ id: "qS", pool: poolS, tokenIn: WETH_ADDRESS, tokenOut: tokS });
  const qH1 = makeEdge({ id: "qH1", pool: poolH, tokenIn: WETH_ADDRESS, tokenOut: tokA }); // poolH is best 1-hop bridge WETH->tokA
  const qAlt1 = makeEdge({ id: "qAlt1", pool: poolAlt1, tokenIn: WETH_ADDRESS, tokenOut: tokAlt });
  const qAlt2 = makeEdge({ id: "qAlt2", pool: poolAlt2, tokenIn: tokAlt, tokenOut: tokA });
  const qPartSrc = makeEdge({ id: "qPartSrc", pool: poolPart, tokenIn: WETH_ADDRESS, tokenOut: tokPartialOnly });

  // Unquoted test edges
  const uDead = makeEdge({ id: "uDead", pool: poolDead, tokenIn: tokDead, tokenOut: WETH_ADDRESS });
  const uUnq1 = makeEdge({ id: "uUnq1", pool: poolUnqBridge1, tokenIn: WETH_ADDRESS, tokenOut: tokUnquotedBridge });
  const uUnq2 = makeEdge({ id: "uUnq2", pool: poolUnqBridge2, tokenIn: tokUnquotedBridge, tokenOut: WETH_ADDRESS });
  const uSingleRev = makeEdge({ id: "uSingleRev", pool: poolS, tokenIn: tokS, tokenOut: WETH_ADDRESS });
  const uRescuable = makeEdge({ id: "uRescuable", pool: poolH, tokenIn: tokA, tokenOut: tokB });
  const uPartialSelf = makeEdge({ id: "uPartialSelf", pool: poolPartDown, tokenIn: WETH_ADDRESS, tokenOut: addr(0x109) });
  // Because qPartSrc spent < 99% (partial fill), it MUST NOT act as upstream bridge for tokPartialOnly -> tokPartialDest!
  const uBehindPartial = makeEdge({ id: "uBehindPartial", pool: poolPartDown, tokenIn: tokPartialOnly, tokenOut: tokPartialDest });

  const edges = [
    qS, qH1, qAlt1, qAlt2, qPartSrc,
    uDead, uUnq1, uUnq2, uSingleRev, uRescuable, uPartialSelf, uBehindPartial,
  ];
  const quotedRows = new Map<string, QuotedRowInfo>([
    [qS.candidateInstanceKey, makeQuotedInfo(qS, 20_000n, 1_000_000n)],
    [qH1.candidateInstanceKey, makeQuotedInfo(qH1, 20_000n, 1_500_000n)],
    [qAlt1.candidateInstanceKey, makeQuotedInfo(qAlt1, 20_000n, 500_000n)],
    [qAlt2.candidateInstanceKey, makeQuotedInfo(qAlt2, 500_000n, 400_000n)],
    // Partial fill (< 99% spent): cannot bridge tokPartialOnly!
    [qPartSrc.candidateInstanceKey, makeQuotedInfo(qPartSrc, 20_000n, 100_000n, 10_000n)],
  ]);
  const rowStatusByEdgeId = new Map<string, string>([
    [uDead.candidateInstanceKey, "missing-valuation"],
    [uUnq1.candidateInstanceKey, "disabled-for-run"],
    [uUnq2.candidateInstanceKey, "missing-valuation"],
    [uSingleRev.candidateInstanceKey, "missing-valuation"],
    [uRescuable.candidateInstanceKey, "missing-valuation"],
    [uPartialSelf.candidateInstanceKey, "disabled-for-run"],
    [uBehindPartial.candidateInstanceKey, "missing-valuation"],
  ]);

  const continuation: OfflineContinuationSnapshot = {
    source: { number: 26527843, hash: "0x" + "11".repeat(32), generation: 1 },
    maxInputPathHops: 4,
    referenceWethInput: 20_000_000_000_000_000n,
    entryTokens: new Set<string>(),
    quotedRows,
    rowStatusByEdgeId,
    disabledEdgeIds: new Set<string>(),
    simRejectPools: new Set<string>(),
    startupObservations: new Map([
      [uPartialSelf.candidateInstanceKey, { status: "success", amountIn: 20_000n, amountSpent: 10_000n, amountOut: 500n }],
    ]),
  };

  const res = classifyGraphPhysics({ edges, continuation });

  assert.equal(res.excluded.get("uDead")?.reason, "topology-unreachable");
  assert.equal(res.excluded.get("uUnq2")?.reason, "upstream-all-unquoted");
  assert.equal(res.excluded.get("uBehindPartial")?.reason, "upstream-all-unquoted");
  assert.equal(res.excluded.get("uSingleRev")?.reason, "cut-pool-self-conflict");
  // uCutBot: tokA has 2 quoted edges to it: qH1 (poolH) and qCut (poolCut), plus qAlt1->qAlt2! Wait:
  // For uCutBot (poolCut), tokA ALSO has qH1 and [qAlt1, qAlt2], so tokA IS reachable without poolCut!
  // Let's test a true 2-hop cut-pool below using a separate isolated token tokC fed ONLY through poolCut!
  assert.equal(res.excluded.get("uPartialSelf")?.reason, "partial-fill-shallow-depth");
  // uRescuable (on poolH): bestPath(tokA) used qH1 (poolH), BUT alternate disjoint 2-hop path [qAlt1, qAlt2] exists!
  assert.equal(res.excluded.has("uRescuable"), false, "rescuable multihop conflict MUST NOT be excluded");
  assert.equal(res.rescuableMultihopConflict.has("uRescuable"), true);
  assert.deepEqual(res.rescuableMultihopConflict.get("uRescuable")?.prefixPath.map((p) => p.edgeId), ["qAlt1", "qAlt2"]);
  // uUnq1 has tokenIn=WETH, so it's funded!
  assert.equal(res.fundedTargets.has("uUnq1"), true);

  // Explicit 2-hop cut-pool bottleneck check: tokM1 -> tokM2 where poolCut2 is the ONLY bridge from WETH to tokM1 and also tokM2's edge!
  const tokM1 = addr(0x201);
  const tokM2 = addr(0x202);
  const tokM3 = addr(0x203);
  const poolCut2 = addr(0x601);
  const poolM2 = addr(0x602);
  const qM1 = makeEdge({ id: "qM1", pool: poolCut2, tokenIn: WETH_ADDRESS, tokenOut: tokM1 });
  const qM2 = makeEdge({ id: "qM2", pool: poolM2, tokenIn: tokM1, tokenOut: tokM2 });
  const uM3 = makeEdge({ id: "uM3", pool: poolCut2, tokenIn: tokM2, tokenOut: tokM3 });
  const resCut = classifyGraphPhysics({
    edges: [qM1, qM2, uM3],
    continuation: {
      ...continuation,
      quotedRows: new Map([
        ["qM1", makeQuotedInfo(qM1)],
        ["qM2", makeQuotedInfo(qM2)],
      ]),
      rowStatusByEdgeId: new Map([["uM3", "missing-valuation"]]),
    },
  });
  assert.equal(resCut.excluded.get("uM3")?.reason, "cut-pool-self-conflict");
});

test("zero-quoted selector safety veto prevents BotVM zero-output guard from excluding broken selectors", () => {
  const zeroGuardResult: StartupPrefixExecutionResult = {
    kind: "revert",
    returnData: "0x4e487b710000000000000000000000000000000000000000000000000000000000000011",
    gasUsed: 180_000n,
    targetBlock: 26527844,
    scriptHash: "0x" + "22".repeat(32),
    inputFundingMode: "native-prefix",
    receipts: [],
  };
  const cbMismatchResult: StartupPrefixExecutionResult = {
    kind: "revert",
    returnData: "0x",
    gasUsed: 210_000n,
    targetBlock: 26527844,
    scriptHash: "0x" + "22".repeat(32),
    inputFundingMode: "native-prefix",
    receipts: [],
    failure: {
      hop: 0,
      callTarget: addr(0x999),
      reason: ABI.encode(["string"], ["runtime amount mismatch"]).replace(/^0x/, "0x08c379a0"),
    },
  };
  // Fix Error(string) encoding properly: selector 0x08c379a0 + ABI.encode(["string"], [...])
  const errMismatch: StartupPrefixExecutionResult = {
    ...cbMismatchResult,
    failure: {
      hop: 0,
      callTarget: addr(0x999),
      reason: "0x08c379a0" + ABI.encode(["string"], ["runtime amount mismatch"]).slice(2),
    },
  };

  // When selectorQuotedCount > 0: proven selector -> excluded as zero-executable-output
  const safeZero = classifyBatchProbeResults({
    selectorQuotedCount: 5,
    targetHop: 0,
    variantOutcomes: [{ scale: "micro", result: zeroGuardResult }],
  });
  assert.deepEqual(safeZero.resolved, {
    kind: "exclude",
    reason: "zero-executable-output",
    detail: "BotVM zero-output guard after external call",
  });

  const safeCbMismatch = classifyBatchProbeResults({
    selectorQuotedCount: 5,
    targetHop: 0,
    variantOutcomes: [{ scale: "micro", result: errMismatch }],
  });
  assert.deepEqual(safeCbMismatch.resolved, {
    kind: "exclude",
    reason: "zero-executable-output",
    detail: "BotVM zero-output guard after external call",
  });

  // When selectorQuotedCount === 0: MUST NOT exclude! Must remain external-call-revert in gap!
  const vetoedZero = classifyBatchProbeResults({
    selectorQuotedCount: 0,
    targetHop: 0,
    variantOutcomes: [{ scale: "micro", result: zeroGuardResult }],
  });
  assert.equal(vetoedZero.resolved?.kind, "gap");
  if (vetoedZero.resolved?.kind === "gap") {
    assert.equal(vetoedZero.resolved.category, "external-call-revert");
  }

  // Transient recovery check: if std succeeds cleanly with >=99% fill -> gap (transient-recovered), NOT excluded
  const okReceipt = (amt: bigint, out: bigint): StartupPrefixExecutionResult => ({
    kind: "success",
    returnData: "0x",
    gasUsed: 200_000n,
    targetBlock: 26527844,
    scriptHash: "0x" + "33".repeat(32),
    inputFundingMode: "native-prefix",
    receipts: [
      { hop: -1, amountIn: amt, amountSpent: amt, amountOut: amt },
      { hop: 0, amountIn: amt, amountSpent: amt, amountOut: out },
    ],
  });
  const transient = classifyBatchProbeResults({
    selectorQuotedCount: 5,
    targetHop: 0,
    variantOutcomes: [
      { scale: "micro", result: okReceipt(1_000_000_000n, 500n) },
      { scale: "std", result: okReceipt(20_000_000_000_000_000n, 10_000_000n) },
    ],
  });
  assert.deepEqual(transient.resolved, {
    kind: "gap",
    category: "transient-recovered",
    detail: "succeeded at standard notional",
  });

  // Revert decoder + opcode 11 floor relaxation tests
  assert.equal(decodeRevertSummary("0x08c379a0" + ABI.encode(["string"], ["EtherVistaPair: FORBIDDEN"]).slice(2)).label, "Error(EtherVistaPair: FORBIDDEN)");
  assert.equal(decodeRevertSummary("0xded0652d").label, "selector(0xded0652d)");

  const sub = new RuntimeAmountProgram().directCall(addr(0x1111), "0x12345678").returnedFloor(0, 1n).bytes();
  const outer = new RuntimeAmountProgram().run(sub, 0, 0, false).returnedFloor(0, 5n, true).bytes();
  const relaxedHex = relaxReturnedFloorToZero("0x" + Buffer.from(outer).toString("hex"));
  assert.notEqual(relaxedHex, null);
  assert.equal(relaxReturnedFloorToZero(relaxedHex!), null, "already 0 floor returns null");
});

test("QuotedEdgeExclusionStore standing cache persists, hits with 0 probes, prunes quoted, and self-heals on program edits", async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), "quoted-gate-cache-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const cacheFile = join(tmpDir, "quoted-edge-exclusions-cache.json");

  const selA = "0x022c0d9f";
  const selB = "0x128acb08";
  const defA = buildRealFamilyDef(selA, "on-touch");
  const defB = buildRealFamilyDef(selB, "on-touch");
  const defs = new Map([
    [selA, defA],
    [selB, defB],
  ]);

  const tok = addr(0x301);
  const qSeedA = makeEdge({ id: "qSeedA", selector: selA, pool: addr(0x700), tokenIn: WETH_ADDRESS, tokenOut: tok });
  const uShallow = makeEdge({ id: "uShallow", selector: selA, pool: addr(0x701), tokenIn: WETH_ADDRESS, tokenOut: tok });
  const uZeroOut = makeEdge({ id: "uZeroOut", selector: selA, pool: addr(0x702), tokenIn: WETH_ADDRESS, tokenOut: tok });
  const uZeroBal = makeEdge({ id: "uZeroBal", selector: selB, pool: addr(0x703), tokenIn: WETH_ADDRESS, tokenOut: tok });
  const uTokenDead = makeEdge({ id: "uTokenDead", selector: selB, pool: addr(0x704), tokenIn: WETH_ADDRESS, tokenOut: tok });
  const uGenuineRevert = makeEdge({ id: "uGenuineRevert", selector: selB, pool: addr(0x705), tokenIn: WETH_ADDRESS, tokenOut: tok });

  const edges = [qSeedA, uShallow, uZeroOut, uZeroBal, uTokenDead, uGenuineRevert];
  const continuation: OfflineContinuationSnapshot = {
    source: { number: 26527843, hash: "0x" + "aa".repeat(32), generation: 1 },
    maxInputPathHops: 4,
    referenceWethInput: 20_000_000_000_000_000n,
    entryTokens: new Set<string>(),
    quotedRows: new Map([[qSeedA.candidateInstanceKey, makeQuotedInfo(qSeedA)]]),
    rowStatusByEdgeId: new Map([
      [uShallow.candidateInstanceKey, "disabled-for-run"],
      [uZeroOut.candidateInstanceKey, "disabled-for-run"],
      [uZeroBal.candidateInstanceKey, "disabled-for-run"],
      [uTokenDead.candidateInstanceKey, "disabled-for-run"],
      [uGenuineRevert.candidateInstanceKey, "disabled-for-run"],
    ]),
    disabledEdgeIds: new Set<string>(),
    simRejectPools: new Set<string>(),
    startupObservations: new Map(),
  };

  let probeCalls = 0;
  const mockClassifier: OnChainClassifier = {
    async classifyTargets(targets) {
      probeCalls++;
      const out = new Map<string, any>();
      for (const req of targets) {
        const id = req.edge.candidateInstanceKey;
        if (id === "uShallow") out.set(id, { kind: "exclude", reason: "shallow-pool-depth" });
        else if (id === "uZeroOut") out.set(id, { kind: "exclude", reason: "zero-executable-output" });
        else if (id === "uZeroBal") out.set(id, { kind: "exclude", reason: "zero-pool-token-holding" });
        else if (id === "uTokenDead") out.set(id, { kind: "exclude", reason: "token-transfer-frozen-or-taxed" });
        else out.set(id, { kind: "gap", category: "external-call-revert", revertSummary: "Error(EtherVistaPair: FORBIDDEN)" });
      }
      return out;
    },
  };

  const store1 = new QuotedEdgeExclusionStore({ cacheFile });
  const r1 = await analyzeQuotedEdgeFunnel({
    edges,
    continuation,
    selectorDefinitions: defs,
    store: store1,
    classifier: mockClassifier,
  });
  assert.equal(probeCalls, 1);
  assert.equal(existsSync(cacheFile), true);
  assert.equal(r1.cacheStats.newlyRecorded, 4);
  assert.equal(r1.totals.objectiveExcluded, 4);
  assert.equal(r1.totals.effectiveUnquotedGap, 1);
  assert.equal(r1.topRevertGroups[0]?.revertSummary, "Error(EtherVistaPair: FORBIDDEN)");

  // selB fails (0/1 quoted), selA passes (1/1 quoted), and the total coverage is 50%.
  assert.equal(r1.totals.quoted + r1.totals.objectiveExcluded + r1.totals.effectiveUnquotedGap, r1.totals.discovered);
  assert.equal(r1.rows.find((r) => r.selector === selB)?.status, "FAIL");
  assert.equal(r1.totals.effectiveQuotedPct, 50);

  // Warm reload from disk with a classifier that ONLY expects uGenuineRevert (the 4 excluded items MUST hit cache!)
  const store2 = new QuotedEdgeExclusionStore({ cacheFile });
  let warmProbedIds: string[] = [];
  const warmClassifier: OnChainClassifier = {
    async classifyTargets(targets) {
      warmProbedIds = targets.map((t) => t.edge.candidateInstanceKey);
      return new Map([["uGenuineRevert", { kind: "gap", category: "external-call-revert", revertSummary: "Error(EtherVistaPair: FORBIDDEN)" }]]);
    },
  };
  const r2 = await analyzeQuotedEdgeFunnel({
    edges,
    continuation,
    selectorDefinitions: defs,
    store: store2,
    classifier: warmClassifier,
  });
  assert.deepEqual(warmProbedIds, ["uGenuineRevert"], "4 excluded items hit standing cache without re-probing");
  assert.equal(r2.cacheStats.hits, 4);
  assert.equal(r2.totals.objectiveExcluded, 4);

  // Export per-selector files and load via staticRoot
  const staticDir = join(tmpDir, "static");
  const exp = store2.exportSelectorFiles(staticDir);
  assert.equal(exp.filesWritten, 2);
  assert.equal(exp.totalEntries, 4);

  const staticStore = new QuotedEdgeExclusionStore({ staticRoot: staticDir });
  assert.equal(staticStore.getValidExclusion(defA, "uShallow")?.reason, "shallow-pool-depth");
  // Newer lastTouchBlock invalidates anchor-state entry
  assert.equal(staticStore.getValidExclusion(defA, "uShallow", { lastTouchBlock: 26527844 }), undefined);
  // maxAgeBlocks invalidates expired anchor-state entry
  assert.equal(staticStore.getValidExclusion(defA, "uShallow", { currentBlock: 26527900, maxAgeBlocks: 10 }), undefined);

  // Stage F immutable B_hist proofs stay reusable across maxAgeBlocks / anchor shifts as long as program digest is unchanged
  // and edge remains unquoted, while still invalidating on program edits or when the edge becomes quoted!
  const histStore = new QuotedEdgeExclusionStore();
  histStore.recordBatch([
    [
      "uHistInactive",
      {
        selector: selA,
        reason: "pool-inactive-at-anchor",
        definitionDigest: definitionExecutionDigest(defA),
        verifiedBlock: 26500000,
      },
    ],
    [
      "uHistEoa",
      {
        selector: selA,
        reason: "eoa-only-target",
        definitionDigest: definitionExecutionDigest(defA),
        verifiedBlock: 26500000,
      },
    ],
    [
      "uHistPriv",
      {
        selector: selA,
        reason: "caller-allowlisted-or-privileged",
        definitionDigest: definitionExecutionDigest(defA),
        verifiedBlock: 26500000,
      },
    ],
  ]);
  for (const [id, reason] of [
    ["uHistInactive", "pool-inactive-at-anchor"],
    ["uHistEoa", "eoa-only-target"],
    ["uHistPriv", "caller-allowlisted-or-privileged"],
  ] as const) {
    assert.equal(
      histStore.getValidExclusion(defA, id, {
        isCurrentlyQuoted: false,
        lastTouchBlock: 26600000,
        currentBlock: 26600000,
        maxAgeBlocks: 14400,
      })?.reason,
      reason,
      `${reason} must reuse across anchor/TTL when program digest is unchanged`,
    );
    assert.equal(
      histStore.getValidExclusion(defA, id, { isCurrentlyQuoted: true }),
      undefined,
      `${reason} must still self-heal immediately once edge becomes quoted`,
    );
  }

  // Editing selector A's execution program self-heals ONLY selector A while keeping selector B valid!
  const editedDefA = buildRealFamilyDef(selA, "each-block");
  assert.notEqual(definitionExecutionDigest(editedDefA), definitionExecutionDigest(defA));
  assert.equal(staticStore.getValidExclusion(editedDefA, "uShallow"), undefined);
  assert.equal(histStore.getValidExclusion(editedDefA, "uHistInactive"), undefined);
  assert.equal(histStore.getValidExclusion(editedDefA, "uHistEoa"), undefined);
  assert.equal(histStore.getValidExclusion(editedDefA, "uHistPriv"), undefined);
  assert.equal(staticStore.getValidExclusion(defB, "uZeroBal")?.reason, "zero-pool-token-holding");

  // Once uShallow becomes quoted in continuation, pruneQuoted removes it and keeps live quote!
  const contWithQuotedUShallow: OfflineContinuationSnapshot = {
    ...continuation,
    quotedRows: new Map([
      ...continuation.quotedRows,
      ["uShallow", makeQuotedInfo(uShallow)],
    ]),
  };
  const r3 = await analyzeQuotedEdgeFunnel({
    edges,
    continuation: contWithQuotedUShallow,
    selectorDefinitions: new Map([[selA, editedDefA], [selB, defB]]),
    store: store2,
    classifier: warmClassifier,
  });
  assert.equal(r3.cacheStats.prunedQuoted, 1);
  assert.equal(store2.getRawEntry(selA, "uShallow"), undefined);
  assert.equal(r3.totals.quoted + r3.totals.objectiveExcluded + r3.totals.effectiveUnquotedGap, r3.totals.discovered);
  assert.equal(r3.totals.quoted, 2);
  assert.equal(r3.totals.objectiveExcluded, 2);
  assert.equal(r3.rows.length, 2);
});

test("selectSessionVariantOrder prioritizes owned preferred variant and drops superseded IDs", () => {
  assert.deepEqual(selectSessionVariantOrder(["v1", "v2", "v3"], "v2"), ["v2", "v1", "v3"]);
  assert.deepEqual(selectSessionVariantOrder(["v1", "v2"], "stale-old-key"), ["v1", "v2"]);
  assert.deepEqual(selectSessionVariantOrder([], "stale-old-key"), []);
  assert.deepEqual(selectSessionVariantOrder(undefined, "v1"), [undefined]);
  const h1 = "1".repeat(64);
  const h2 = "2".repeat(64);
  assert.deepEqual(
    selectSessionVariantOrder([`sql-source-template:v1:${h1}`, `sql-source-template:v1:${h2}`], `sql-trial:v1:${h2}:0xabcd`),
    [`sql-source-template:v1:${h2}`, `sql-source-template:v1:${h1}`],
  );
});

test("Stage F intra-block prefix 5B classifies same-block pull-oracle PropAMM pools as pool-inactive-at-anchor while keeping broken encodings in gap", async (t) => {
  const anchorBlock = 26626362;
  const anchorHash = "0x" + "aa".repeat(32);
  const bHist = 26620100;
  const preHash = "0x" + "bb".repeat(32);
  const postHash = "0x" + "cc".repeat(32);
  const witnessTxProp = "0x" + "d1".repeat(32);
  const witnessTxBroken = "0x" + "d2".repeat(32);
  const makerFeedTxHash = "0x" + "f0".repeat(32);
  const makerFeedSender = addr(0xfeed01);
  const oracleAddr = "0xda7afeed00000000000000000000000000000001";
  const executor = addr(0xb07001);
  const txOrigin = addr(0xb07002);
  const tokOut = addr(0x0a5dc1);
  const poolProp = addr(0x990801);
  const poolBroken = addr(0x990802);

  let fullBlockRequests = 0;
  let intraBlockPrefixSimCount = 0;

  const handleRpc = (reqItem: any) => {
    const { id, method, params } = reqItem;
    if (method === "eth_chainId") return { jsonrpc: "2.0", id, result: "0x1" };
    if (method === "eth_getCode") return { jsonrpc: "2.0", id, result: "0x6001600055" };
    if (method === "eth_getStorageAt") return { jsonrpc: "2.0", id, result: "0x" + "00".repeat(32) };
    if (method === "eth_call") {
      const data = String(params?.[0]?.data ?? "").toLowerCase();
      if (data.startsWith("0x70a08231") && data.endsWith(addr(0xbeef01).slice(2))) {
        return { jsonrpc: "2.0", id, result: ABI.encode(["uint256"], [10n ** 24n]) };
      }
      return { jsonrpc: "2.0", id, result: "0x" + "00".repeat(32) };
    }
    if (method === "debug_traceTransaction" || method === "debug_traceCall") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "eth_getTransactionByHash") {
      const h = String(params?.[0] ?? "").toLowerCase();
      if (h === witnessTxProp || h === witnessTxBroken) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            hash: h,
            type: "0x2",
            chainId: "0x1",
            from: addr(0xbeef01),
            to: h === witnessTxProp ? poolProp : poolBroken,
            input: "0x9908fc8b" + "00".repeat(192),
            value: "0x0",
            gas: "0x7a120",
            maxFeePerGas: "0x77359400",
            maxPriorityFeePerGas: "0x0",
            accessList: [],
            nonce: "0x5",
            blockNumber: `0x${bHist.toString(16)}`,
            blockHash: postHash,
            transactionIndex: h === witnessTxProp ? "0x1" : "0x2",
            yParity: "0x0",
            v: "0x0",
            r: "0x" + "11".repeat(32),
            s: "0x" + "22".repeat(32),
          },
        };
      }
      return { jsonrpc: "2.0", id, result: null };
    }
    if (method === "eth_getBlockByNumber") {
      const tag = String(params?.[0] ?? "").toLowerCase();
      const fullTxs = Boolean(params?.[1]);
      const num = tag === "latest" ? anchorBlock : Number(BigInt(tag));
      if (num === anchorBlock) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            number: `0x${anchorBlock.toString(16)}`,
            hash: anchorHash,
            parentHash: "0x" + "a9".repeat(32),
            timestamp: "0x67001000",
            gasUsed: "0x1000000",
            gasLimit: "0x2255100",
            baseFeePerGas: "0x3b9aca00",
            miner: addr(0xc01n),
            mixHash: "0x" + "55".repeat(32),
            transactions: [],
          },
        };
      }
      if (num === bHist - 1) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            number: `0x${(bHist - 1).toString(16)}`,
            hash: preHash,
            parentHash: "0x" + "b0".repeat(32),
            timestamp: "0x67000000",
            difficulty: "0x0",
            extraData: "0x",
            miner: addr(0x1111),
            gasUsed: "0x1000000",
            gasLimit: "0x2255100",
            baseFeePerGas: "0x3b9aca00",
            transactions: [],
          },
        };
      }
      if (num === bHist) {
        if (fullTxs) fullBlockRequests++;
        const txs = fullTxs
          ? [
              {
                hash: makerFeedTxHash,
                from: makerFeedSender,
                to: oracleAddr,
                input: "0xda7afeed00000001",
                value: "0x0",
                gas: "0x7a120",
                maxFeePerGas: "0x77359400",
                maxPriorityFeePerGas: "0x0",
                type: "0x2",
                transactionIndex: "0x0",
              },
              {
                hash: witnessTxProp,
                from: addr(0xbeef01),
                to: poolProp,
                input: "0x9908fc8b" + "00".repeat(192),
                value: "0x0",
                gas: "0x7a120",
                maxFeePerGas: "0x77359400",
                maxPriorityFeePerGas: "0x0",
                type: "0x2",
                transactionIndex: "0x1",
              },
              {
                hash: witnessTxBroken,
                from: addr(0xbeef01),
                to: poolBroken,
                input: "0x9908fc8b" + "00".repeat(192),
                value: "0x0",
                gas: "0x7a120",
                maxFeePerGas: "0x77359400",
                maxPriorityFeePerGas: "0x0",
                type: "0x2",
                transactionIndex: "0x2",
              },
            ]
          : [makerFeedTxHash, witnessTxProp, witnessTxBroken];
        return {
          jsonrpc: "2.0",
          id,
          result: {
            number: `0x${bHist.toString(16)}`,
            hash: postHash,
            parentHash: preHash,
            timestamp: "0x6700000c",
            difficulty: "0x0",
            extraData: "0x",
            gasUsed: "0x1000000",
            gasLimit: "0x2255100",
            baseFeePerGas: "0x3b9aca00",
            miner: addr(0x1111),
            mixHash: "0x" + "77".repeat(32),
            transactions: txs,
          },
        };
      }
    }
    if (method === "eth_simulateV1") {
      const blockState = params?.[0]?.blockStateCalls?.[0] ?? {};
      const pinHash = String(params?.[1]?.blockHash ?? "").toLowerCase();
      const simBlockNum = Number(BigInt(blockState?.blockOverrides?.number ?? `0x${(anchorBlock + 1).toString(16)}`));
      const calls: any[] = Array.isArray(blockState.calls) ? blockState.calls : [];

      // Check if this batch includes the maker 0-gwei oracle update tx_0 in the same block bHist!
      const hasSameBlockMakerFeed =
        pinHash === preHash &&
        simBlockNum === bHist &&
        calls.some(
          (c) =>
            String(c?.from ?? "").toLowerCase() === makerFeedSender &&
            String(c?.to ?? "").toLowerCase() === oracleAddr,
        );
      if (hasSameBlockMakerFeed) intraBlockPrefixSimCount++;

      // Pool identifier byte embedded inside our mock BotVM runtime program hex:
      // poolProp program embeds poolProp.slice(2); poolBroken program embeds poolBroken.slice(2).
      const propMarker = poolProp.slice(2).toLowerCase();
      const callResults = calls.map((c, idx) => {
        const to = String(c?.to ?? "").toLowerCase();
        const data = String(c?.data ?? "").toLowerCase();

        // ERC-20 balanceOf / transfer / approve calls
        if (data.startsWith("0x70a08231")) {
          const queriedAcct = "0x" + data.slice(-40);
          let transferredIn = 0n;
          for (let pi = 0; pi < idx; pi++) {
            const pc = calls[pi];
            const pd = String(pc?.data ?? "").toLowerCase();
            if (String(pc?.to ?? "").toLowerCase() === to && pd.startsWith("0xa9059cbb") && pd.length >= 138) {
              const rcpt = "0x" + pd.slice(34, 74);
              const amt = BigInt("0x" + pd.slice(74, 138));
              if (rcpt === queriedAcct) transferredIn += amt;
            }
          }
          // If reading executor's tokOut balance right AFTER a successful intra-block BotVM call on poolProp, return +500 USDC!
          const prevCall = idx > 0 ? calls[idx - 1] : null;
          const prevIsPropBotVm =
            prevCall &&
            String(prevCall.to ?? "").toLowerCase() === executor &&
            String(prevCall.data ?? "").toLowerCase().includes(propMarker);
          if (hasSameBlockMakerFeed && prevIsPropBotVm && queriedAcct === executor) {
            return { status: "0x1", returnData: ABI.encode(["uint256"], [500_000_000n]), gasUsed: "0x5000", logs: [] };
          }
          // Stage A pool balanceOf(pool) > 0 so neither pool is excluded as zero-pool-token-holding
          if (queriedAcct === poolProp || queriedAcct === poolBroken) {
            return {
              status: "0x1",
              returnData: ABI.encode(["uint256"], [10_000_000_000n + transferredIn]),
              gasUsed: "0x5000",
              logs: [],
            };
          }
          if (transferredIn > 0n) {
            return { status: "0x1", returnData: ABI.encode(["uint256"], [transferredIn]), gasUsed: "0x5000", logs: [] };
          }
          // NodeInputFunding verification balance check
          if (blockState?.stateOverrides?.[to]?.stateDiff) {
            return { status: "0x1", returnData: ABI.encode(["uint256"], [10n ** 24n]), gasUsed: "0x5000", logs: [] };
          }
          return { status: "0x1", returnData: ABI.encode(["uint256"], [0n]), gasUsed: "0x5000", logs: [] };
        }
        if (data.startsWith("0xa9059cbb") || data.startsWith("0x095ea7b3")) {
          // Standard ERC-20 transfer / approve succeeds (Stage E non-frozen token)
          return { status: "0x1", returnData: ABI.encode(["bool"], [true]), gasUsed: "0x8000", logs: [] };
        }
        if (String(c?.from ?? "").toLowerCase() === makerFeedSender && to === oracleAddr) {
          return { status: "0x1", returnData: "0x", gasUsed: "0x9000", logs: [] };
        }
        if (to === executor) {
          // BotVM call: ONLY poolProp succeeds, and ONLY inside block bHist after maker feed tx_0!
          // Reverts at anchorBlock, reverts at 0-prefix top-of-block bHist, and reverts at post-block bHist + 1!
          if (hasSameBlockMakerFeed && data.includes(propMarker)) {
            return { status: "0x1", returnData: "0x", gasUsed: "0x30000", logs: [] };
          }
          return {
            status: "0x0",
            returnData: "0x08c379a0" + ABI.encode(["string"], ["PropAMM: quote expired"]).slice(2),
            gasUsed: "0x15000",
            logs: [],
            error: { code: 3, message: "execution reverted" },
          };
        }
        // Any direct pool/forwarder call without same-block maker feed reverts
        return {
          status: "0x0",
          returnData: "0x08c379a0" + ABI.encode(["string"], ["PropAMM: inactive"]).slice(2),
          gasUsed: "0x10000",
          logs: [],
          error: { code: 3, message: "execution reverted" },
        };
      });
      const bo = blockState?.blockOverrides ?? {};
      return {
        jsonrpc: "2.0",
        id,
        result: [
          {
            parentHash: pinHash,
            number: bo.number ?? `0x${simBlockNum.toString(16)}`,
            timestamp: bo.time ?? "0x6700100c",
            gasLimit: bo.gasLimit ?? "0x2255100",
            baseFeePerGas: bo.baseFeePerGas ?? "0x3b9aca00",
            calls: callResults,
          },
        ],
      };
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `unhandled ${method}` } };
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const out = Array.isArray(parsed) ? parsed.map(handleRpc) : handleRpc(parsed);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const rpcUrl = `http://127.0.0.1:${port}`;

  const eSeed = {
    chainId: 1,
    candidateInstanceKey: "e-quoted-seed",
    selector: "0x9908fc8b",
    poolAddress: addr(0x990800),
    poolNamespace: null,
    poolId: null,
    tokenIn: WETH_ADDRESS,
    tokenOut: tokOut,
  };
  const eProp = {
    chainId: 1,
    candidateInstanceKey: "e-propamm-sameblock",
    selector: "0x9908fc8b",
    poolAddress: poolProp,
    poolNamespace: null,
    poolId: null,
    tokenIn: WETH_ADDRESS,
    tokenOut: tokOut,
  };
  const eBroken = {
    chainId: 1,
    candidateInstanceKey: "e-propamm-broken",
    selector: "0x9908fc8b",
    poolAddress: poolBroken,
    poolNamespace: null,
    poolId: null,
    tokenIn: WETH_ADDRESS,
    tokenOut: tokOut,
  };

  const propDef = buildRealFamilyDef("0x9908fc8b", "on-touch");
  const progForEdge = (edge: any) => {
    const compiled = compileSqlTrialLegs({
      definition: propDef,
      edge,
      source: { number: anchorBlock, hash: anchorHash, generation: 1 },
      executor,
      transactionOrigin: txOrigin,
    });
    assert.ok(compiled.legs.length > 0, "compiled real 0x9908fc8b runtime program");
    return compiled.legs[0]!.leg.program;
  };

  const rpcCtx = await createRpcOnChainClassifier({
    rpcUrl,
    source: { number: anchorBlock, hash: anchorHash, generation: 1 },
    referenceWethInput: 20_000_000_000_000_000n,
    entryTokens: new Set<string>(),
    executor,
    transactionOrigin: txOrigin,
    allEdges: [eSeed, eProp, eBroken] as any,
    quotedEdgeIds: new Set([eSeed.candidateInstanceKey]),
    upstreamWitnesses: new Map([
      [eProp.candidateInstanceKey, { txHash: witnessTxProp, callPath: "", amountPayerInRaw: "10000000000000000" }],
      [eBroken.candidateInstanceKey, { txHash: witnessTxBroken, callPath: "", amountPayerInRaw: "10000000000000000" }],
    ]),
    fundingAssets: [],
    fundingTableSha256: "0".repeat(64),
    openStageBProbeSession: async () =>
      ({
        unavailable: [],
        graph: [
          { canonicalEdgeId: eProp.candidateInstanceKey, tokenIn: WETH_ADDRESS, tokenOut: tokOut, edgeKind: "swap" },
          { canonicalEdgeId: eBroken.candidateInstanceKey, tokenIn: WETH_ADDRESS, tokenOut: tokOut, edgeKind: "swap" },
        ],
        strictQuotes: { sessionFor: () => ({ executionVariantIds: () => ["v1"] }) },
        sessions: {
          prepareQuote: async () => {},
          sessionFor: (g: { canonicalEdgeId: string }) => ({
            executionVariantIds: () => ["v1"],
            buildRuntimeAmountLeg: () => ({
              tokenIn: WETH_ADDRESS,
              tokenOut: tokOut,
              program: progForEdge(g.canonicalEdgeId === eProp.candidateInstanceKey ? eProp : eBroken),
            }),
          }),
        },
        close: async () => {},
      }) as any,
  });
  t.after(() => rpcCtx.destroy());

  const outcomes = await rpcCtx.classifier.classifyTargets([
    { edge: eProp, prefixPath: [], selectorQuotedCount: 14 },
    { edge: eBroken, prefixPath: [], selectorQuotedCount: 14 },
  ]);

  assert.equal(
    outcomes.get(eProp.candidateInstanceKey)?.kind,
    "exclude",
    "same-block pull-oracle PropAMM pool must be excluded once intra-block prefix 5B succeeds",
  );
  if (outcomes.get(eProp.candidateInstanceKey)?.kind === "exclude") {
    assert.equal(outcomes.get(eProp.candidateInstanceKey)?.reason, "pool-inactive-at-anchor");
  }
  assert.equal(
    outcomes.get(eBroken.candidateInstanceKey)?.kind,
    "gap",
    "broken encoding reverting even after intra-block prefix 5B must stay in gap (Rule 2 protection intact)",
  );
  assert.equal(fullBlockRequests, 1, "full block bHist with txs must be memoized across multiple edges sharing bHist");
  assert.ok(intraBlockPrefixSimCount >= 2, "intra-block prefix simulation ran with maker feed tx_0");
  assert.ok(
    intraBlockPrefixSimCount <= 5,
    `coalesced Step 2 must replay intra-block prefix <= 5 times across 2 edges instead of 11+, got ${intraBlockPrefixSimCount}`,
  );
});

test("PROGRAM_INDEPENDENT_PHYSICAL_EXCLUSION_REASONS survive program edits while expiring on TTL/touch/quoted, and alreadyRevertedAtReference skips redundant Step1-StdConfirm", async () => {
  const sel = "0x128acb08";
  const defV1 = buildRealFamilyDef(sel, "on-touch");
  const defV2 = buildRealFamilyDef(sel, "each-block");
  assert.notEqual(definitionExecutionDigest(defV1), definitionExecutionDigest(defV2));

  const store = new QuotedEdgeExclusionStore();
  store.recordBatch([
    [
      "e-zero-bal",
      {
        selector: sel,
        reason: "zero-pool-token-holding",
        definitionDigest: definitionExecutionDigest(defV1),
        verifiedBlock: 26620000,
      },
    ],
    [
      "e-frozen-tok",
      {
        selector: sel,
        reason: "token-transfer-frozen-or-taxed",
        definitionDigest: definitionExecutionDigest(defV1),
        verifiedBlock: 26620000,
      },
    ],
    [
      "e-shallow",
      {
        selector: sel,
        reason: "shallow-pool-depth",
        definitionDigest: definitionExecutionDigest(defV1),
        verifiedBlock: 26620000,
      },
    ],
  ]);

  // Program edit invalidates shallow-pool-depth, but preserves pure physical holding/transfer exclusions!
  assert.equal(store.getValidExclusion(defV2, "e-shallow"), undefined);
  assert.equal(
    store.getValidExclusion(defV2, "e-zero-bal", { currentBlock: 26621000, maxAgeBlocks: 14400 })?.reason,
    "zero-pool-token-holding",
  );
  assert.equal(
    store.getValidExclusion(defV2, "e-frozen-tok", { currentBlock: 26621000, maxAgeBlocks: 14400 })?.reason,
    "token-transfer-frozen-or-taxed",
  );
  // Physical exclusions still respect TTL, touch, and isCurrentlyQuoted!
  assert.equal(store.getValidExclusion(defV2, "e-zero-bal", { currentBlock: 26640000, maxAgeBlocks: 14400 }), undefined);
  assert.equal(store.getValidExclusion(defV2, "e-zero-bal", { lastTouchBlock: 26620001 }), undefined);
  assert.equal(store.getValidExclusion(defV2, "e-frozen-tok", { isCurrentlyQuoted: true }), undefined);

  // Verify analyzeQuotedEdgeFunnel passes alreadyRevertedAtReference = true for disabled / reverted startup edges
  // and false for rescuable multihop conflicts!
  const tokA = addr(0xaaa1);
  const tokB = addr(0xbbb1);
  const eQuoted: FunnelEdgeInput = {
    candidateInstanceKey: "e-q",
    selector: sel,
    poolAddress: addr(0x1001),
    poolNamespace: null,
    poolId: null,
    tokenIn: WETH_ADDRESS,
    tokenOut: tokA,
  };
  const eDisabled: FunnelEdgeInput = {
    candidateInstanceKey: "e-disabled",
    selector: sel,
    poolAddress: addr(0x1002),
    poolNamespace: null,
    poolId: null,
    tokenIn: WETH_ADDRESS,
    tokenOut: tokB,
  };
  const eRescuable: FunnelEdgeInput = {
    candidateInstanceKey: "e-rescuable",
    selector: sel,
    poolAddress: addr(0x1003),
    poolNamespace: null,
    poolId: null,
    tokenIn: tokA,
    tokenOut: tokB,
  };
  let capturedTargets: readonly any[] = [];
  await analyzeQuotedEdgeFunnel({
    edges: [eQuoted, eDisabled, eRescuable],
    continuation: {
      source: { number: 26621000, hash: "0x" + "11".repeat(32), generation: 1 },
      maxInputPathHops: 4,
      referenceWethInput: 20_000_000_000_000_000n,
      entryTokens: new Set([WETH_ADDRESS]),
      quotedRows: new Map([
        [
          "e-q",
          {
            edgeId: "e-q",
            tokenIn: WETH_ADDRESS,
            tokenOut: tokA,
            poolKey: edgePoolKey(eQuoted),
            amountIn: 20_000_000_000_000_000n,
            amountOut: 50_000_000n,
          },
        ],
      ]),
      rowStatusByEdgeId: new Map([
        ["e-q", "quoted"],
        ["e-disabled", "unquoted"],
        ["e-rescuable", "missing-valuation"],
      ]),
      disabledEdgeIds: new Set(["e-disabled"]),
      simRejectPools: new Set(),
      startupObservations: new Map([["e-disabled", { status: "reverted" }]]),
    },
    selectorDefinitions: new Map([[sel, defV2]]),
    store: new QuotedEdgeExclusionStore(),
    classifier: {
      async classifyTargets(targets) {
        capturedTargets = targets;
        return new Map();
      },
    },
  });
  const byId = new Map(capturedTargets.map((t) => [t.edge.candidateInstanceKey, t]));
  assert.equal(byId.get("e-disabled")?.alreadyRevertedAtReference, true);
  assert.equal(byId.get("e-rescuable")?.alreadyRevertedAtReference, undefined);
});
