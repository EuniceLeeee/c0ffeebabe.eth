import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hexlify, keccak256, toBeHex } from "ethers";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { BlockScanAmountReference } from "../blockscan-amount-reference.js";
import {
  bindVerifiedSqlNativePoolRestore,
  buildEffectiveMids,
  effectiveAmountReferences,
  effectiveRowAmountReference,
  effectiveRowExecutionVerified,
  exportEffectiveMidReplayDelta,
  exportEffectiveMidReplayState,
  formalInputPathHops,
  hasPreparatoryFlashSeed,
  isReconciledFromAnchoredEffectiveTable,
  reconcileEffectiveMidSnapshotToReady,
  restoreEffectiveMidReplayState,
} from "../blockscan-effective-mid.js";
import {
  LivePricingContinuationStore,
  liveContinuationIdentity,
  reconcileContinuationAuxiliaryToReady,
  reviewedNativeSqlResume,
  sqlContinuationSourceFiles,
  validateLiveContinuationAnchors,
} from "../blockscan-live-continuation.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { createBlockScanStartupExecutionPreflight } from "../blockscan-startup-execution-preflight.js";
import type { StartupNodeInvocation, StartupNodeSimulation } from "../blockscan-startup-node-simulation.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { compileStartupPrefix } from "../simulator/startup-prefix-program.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";

const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const USDT = ADDR.USDT.toLowerCase();
const actor = toBeHex(0x400, 20);
const origin = toBeHex(0x401, 20);
const token = (n: number) => toBeHex(0x1000 + n, 20).toLowerCase();
const blockHash = (n: number) => toBeHex(0x9000 + n, 32).toLowerCase();
const sourceAt = (n: number) => Object.freeze({ number: n, hash: blockHash(n), generation: n });
const okProgram = hexlify(new RuntimeAmountProgram().constant(0, 1n).bytes());

function makeEdge(
  id: string,
  tokenIn: string,
  tokenOut: string,
  resourceKey = `res:${id}`,
  target = toBeHex(0x7000 + id.length, 20),
): TokenEdge {
  return Object.freeze({
    canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
    instanceKey: id,
    executionVariantKey: id,
    adapterId: "execution:0x128acb08:test",
    target,
    observationTarget: target,
    stateResourceKey: resourceKey,
    tokenIn: tokenIn.toLowerCase(),
    tokenOut: tokenOut.toLowerCase(),
    slotKind: "swap" as const,
    edgeKind: "swap" as const,
    leavesStandingPosition: false,
    executionVerification: "startup-simulation" as const,
  });
}

function pricingFor(edges: readonly TokenEdge[], src = sourceAt(100)) {
  return {
    sourceBlock: src.number,
    sourceBlockHash: src.hash,
    generation: src.generation,
    graph: { edges },
    pricingStateKeyByEdgeKey: new Map(edges.map(e => [String(e.canonicalEdgeId), e.stateResourceKey!])),
    mids: new Map(),
    coverage: { resolvedEdgeKeys: edges.map(e => String(e.canonicalEdgeId)) },
  };
}

function createSimHarness(
  edges: readonly TokenEdge[],
  rateByEdgeId: Readonly<Record<string, (amountIn: bigint) => bigint | "revert">>,
  variantByEdgeId: Readonly<Record<string, string>> = {},
) {
  const edgeByPairProg = new Map<string, TokenEdge>();
  const progByEdge = new Map<string, string>();
  edges.forEach((e, idx) => {
    const p = hexlify(new RuntimeAmountProgram().constant(0, BigInt(idx + 1)).bytes());
    progByEdge.set(String(e.canonicalEdgeId), p);
    edgeByPairProg.set(`${e.tokenIn}:${e.tokenOut}:${p}`, e);
  });
  const calls: StartupNodeInvocation[] = [];
  const simRejects = new BlockScanSimRejectCache();
  const simulateStandalone = Object.assign(async (inv: StartupNodeInvocation) => {
    calls.push(inv);
    const compiled = compileStartupPrefix(inv, actor);
    let current = inv.amount;
    const receipts = [{ hop: -1, amountIn: current, amountOut: current, amountSpent: current }];
    for (let i = 0; i < inv.legs.length; i++) {
      const leg = inv.legs[i]!;
      const edge = edgeByPairProg.get(`${leg.tokenIn.toLowerCase()}:${leg.tokenOut.toLowerCase()}:${leg.program.toLowerCase()}`)!;
      assert(edge, `missing edge for leg ${i}`);
      const out = rateByEdgeId[String(edge.canonicalEdgeId)]!(current);
      if (out === "revert") {
        return {
          kind: "revert" as const,
          receipts: [],
          returnData: "0xdead",
          gasUsed: 50_000n,
          targetBlock: inv.source.number + 1,
          scriptHash: keccak256(compiled.scriptHex),
          inputFundingMode: "native-prefix" as const,
          failure: { hop: i, callTarget: edge.target, reason: "0xdead" },
          simulationMs: 1,
          nodeQueueMs: 0,
        };
      }
      receipts.push({ hop: i, amountIn: current, amountOut: out, amountSpent: current });
      current = out;
    }
    return {
      kind: "success" as const,
      receipts,
      returnData: "0x",
      gasUsed: 50_000n,
      targetBlock: inv.source.number + 1,
      scriptHash: keccak256(compiled.scriptHex),
      inputFundingMode: "native-prefix" as const,
      simulationMs: 1,
      nodeQueueMs: 0,
    };
  }, {
    stats: () => ({ requests: calls.length, retries: 0, simulations: calls.length, headers: 1, maxCuIn1000Ms: 40 }),
  }) as StartupNodeSimulation;

  const preflight = createBlockScanStartupExecutionPreflight({
    executor: actor,
    transactionOrigin: origin,
    concurrency: 4,
    simRejects,
    simulateStandalone,
    filterTargetReverts: true,
  });
  const prepareQuote = async () => {};
  const sessionFor = (edge: TokenEdge) => ({
    executionVariantIds: () => [variantByEdgeId[String(edge.canonicalEdgeId)] ?? "sql-source-template:v1:" + "a".repeat(64)],
    confirmExecutionVariant: () => {},
    buildRuntimeAmountLeg: () => ({ program: progByEdge.get(String(edge.canonicalEdgeId)) ?? okProgram }),
  }) as unknown as StrictProductionRuntimeSession;
  return { calls, simRejects, preflight, prepareQuote, sessionFor };
}

test("Module 1: Preparatory Step WETH->F + Hop-1 WETH->A vs F->A selects max amountOut with 0 extra sims and full 4 formal hops", async () => {
  const tokenA = token(1);
  const tokenB = token(2);
  const tokenC = token(3);
  const tokenD = token(4);
  const tokenE = token(5);

  const edges = Object.freeze([
    // Preparatory Step (WETH -> USDC across two pools + reverse USDC -> WETH on winning pool, plus WETH -> USDT)
    makeEdge("weth-usdc-best", WETH, USDC, "pool:weth-usdc-1"),
    makeEdge("usdc-weth-same-pool", USDC, WETH, "pool:weth-usdc-1"),
    makeEdge("weth-usdc-runner", WETH, USDC, "pool:weth-usdc-2"),
    makeEdge("weth-usdt-best", WETH, USDT, "pool:weth-usdt-1"),
    // Formal Hop 1: shallow dust WETH -> A vs deep 0x9a84a185 USDC -> A + reverse A -> USDC on winning pool
    makeEdge("weth-a-dust", WETH, tokenA, "pool:weth-a-dust"),
    makeEdge("usdc-a-deep", USDC, tokenA, "pool:usdc-a-deep"),
    makeEdge("a-usdc-same-pool", tokenA, USDC, "pool:usdc-a-deep"),
    makeEdge("usdt-a-mid", USDT, tokenA, "pool:usdt-a-mid"),
    // Formal Hops 2, 3, 4 + outgoing target leg from Hop 4 (D -> E = 6 physical legs, 4 formal hops)
    makeEdge("a-b-0x18a3c681", tokenA, tokenB, "pool:a-b"),
    makeEdge("b-c", tokenB, tokenC, "pool:b-c"),
    makeEdge("c-d", tokenC, tokenD, "pool:c-d"),
    makeEdge("d-e", tokenD, tokenE, "pool:d-e"),
  ]);

  const entryTokens = new Set([USDC, USDT]);
  const rates: Record<string, (amountIn: bigint) => bigint> = {
    "weth-usdc-best": () => 68_000_000n,      // 68 USDC
    "weth-usdc-runner": () => 66_000_000n,    // 66 USDC
    "usdc-weth-same-pool": amt => amt * 290_000_000_000n,
    "weth-usdt-best": () => 67_500_000n,      // 67.5 USDT
    "weth-a-dust": () => 120n,                // dust shallow WETH->A pool
    "usdc-a-deep": amt => amt * 1_000n,       // 68,000,000,000 TokenA (wins Hop 1!)
    "usdt-a-mid": amt => amt * 900n,          // 60,750,000,000 TokenA (runner-up Hop 1!)
    "a-usdc-same-pool": amt => amt / 1_000n,
    "a-b-0x18a3c681": amt => amt * 2n,
    "b-c": amt => amt * 3n,
    "c-d": amt => amt * 4n,
    "d-e": amt => amt * 5n,
  };

  const src = sourceAt(500);
  const h = createSimHarness(edges, rates);
  const snapshot = await buildEffectiveMids({
    pricing: pricingFor(edges, src),
    weth: WETH,
    entryTokens,
    fixedWethInput: 20_000_000_000_000_000n, // 0.02 WETH
    maxInputPathHops: 4,
    gasCostWei: null,
    enumerationSpreadBps: 10,
    control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
    concurrency: 4,
    prepareQuote: h.prepareQuote,
    quote: async req => {
      const res = await h.preflight.quoteEffective({
        ...req,
        entryTokens,
        edges,
        control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
        prepareQuote: h.prepareQuote,
        sessionFor: h.sessionFor,
      });
      assert(res, `expected simulation quote for ${req.edge.canonicalEdgeId}`);
      return res;
    },
  });

  assert.equal(snapshot.complete, true);
  // Zero extra simulations: 12 edges in graph -> exactly 12 simulations!
  assert.equal(h.calls.length, edges.length, "every edge in the table must be simulated at most once");

  const refs = effectiveAmountReferences(snapshot)!;
  // Preparatory Step picked 68 USDC (`weth-usdc-best`) over 66 USDC (`weth-usdc-runner`)
  assert.equal(refs.get(USDC)?.amountIn, 68_000_000n);
  assert.deepEqual(refs.get(USDC)?.path.map(r => r.edgeId), ["weth-usdc-best"]);
  assert.equal(formalInputPathHops(refs.get(USDC)!.path, WETH, entryTokens), 0);

  // Reverse direction `usdc-weth-same-pool` on `pool:weth-usdc-1` used runner-up `weth-usdc-runner` (66 USDC) in same wave!
  const usdcToWethRow = snapshot.rows.get("usdc-weth-same-pool")!;
  assert.equal(usdcToWethRow.status, "quoted");
  assert.equal(usdcToWethRow.amountIn, 66_000_000n);
  assert.deepEqual(effectiveRowAmountReference(usdcToWethRow)?.path.map(r => r.edgeId), ["weth-usdc-runner"]);

  // Formal Hop 1 picked `usdc-a-deep` (68B TokenA) over `weth-a-dust` (120 TokenA) and `usdt-a-mid` (60.75B TokenA)!
  assert.equal(refs.get(tokenA)?.amountIn, 68_000_000_000n);
  assert.deepEqual(refs.get(tokenA)?.path.map(r => r.edgeId), ["weth-usdc-best", "usdc-a-deep"]);
  assert.equal(hasPreparatoryFlashSeed(refs.get(tokenA)!.path, WETH, entryTokens), true);
  assert.equal(formalInputPathHops(refs.get(tokenA)!.path, WETH, entryTokens), 1);

  // Reverse direction `a-usdc-same-pool` on `pool:usdc-a-deep` fell back to Hop-1 runner-up `usdt-a-mid` (60.75B TokenA)!
  const aToUsdcRow = snapshot.rows.get("a-usdc-same-pool")!;
  assert.equal(aToUsdcRow.status, "quoted");
  assert.equal(aToUsdcRow.amountIn, 60_750_000_000n);
  assert.deepEqual(effectiveRowAmountReference(aToUsdcRow)?.path.map(r => r.edgeId), ["weth-usdt-best", "usdt-a-mid"]);

  // `a-b-0x18a3c681` received realistic 68B TokenA input, and full 4 formal hops reached `d-e` (5 prefix legs + 1 target = 6 legs)!
  assert.equal(snapshot.rows.get("a-b-0x18a3c681")?.amountIn, 68_000_000_000n);
  const deRow = snapshot.rows.get("d-e")!;
  assert.equal(deRow.status, "quoted");
  const deRef = effectiveRowAmountReference(deRow)!;
  assert.equal(deRef.path.length, 5, "Step-0 seed + 4 formal hops = 5 prefix legs");
  assert.equal(formalInputPathHops(deRef.path, WETH, entryTokens), 4);
  assert.equal(effectiveRowExecutionVerified(snapshot, deRow, edges.at(-1)!), true);

  // Preflight run reuses all 12 pricing simulations with 0 extra RPCs
  await h.preflight.run({
    effective: snapshot,
    edges,
    control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
    prepareQuote: h.prepareQuote,
    sessionFor: h.sessionFor,
  });
  assert.equal(h.calls.length, edges.length, "preflight must reuse 6-leg preparatory-seeded receipts without re-simulating");

  // Checkpoint export + restore preserves 5-leg preparatory-seeded lineages
  const exported = structuredClone({
    snapshot: { ...snapshot, rows: new Map(snapshot.rows) },
    lineage: exportEffectiveMidReplayState(snapshot),
  });
  restoreEffectiveMidReplayState(exported.snapshot, exported.lineage, edges, WETH);
  assert.equal(effectiveRowExecutionVerified(exported.snapshot, exported.snapshot.rows.get("d-e")!, edges.at(-1)!), true);
});

test("Module 2: Cross-live Ready reconciliation applies one-cut rule (!retainedBoundEdgeIds) and rotates baseline cleanly", async () => {
  const tokenA = token(21);
  const tokenB = token(22);
  const tokenC = token(23);
  const entryTokens = new Set([USDC]);

  const vUnchanged = "sql-source-template:v1:" + "1".repeat(64);
  const vOldUsdt = "sql-source-template:v1:" + "2".repeat(64);
  const vNewUsdt = "sql-source-template:v1:" + "3".repeat(64);
  const vNewCurve = "sql-source-template:v1:" + "4".repeat(64);

  const oldEdges = Object.freeze([
    makeEdge("keep-weth-usdc", WETH, USDC, "pool:keep-1"),
    makeEdge("keep-usdc-a", USDC, tokenA, "pool:keep-2"),
    makeEdge("usdt-template-changed", USDC, USDT, "pool:usdt-changed"),
    makeEdge("failed-pancake", WETH, tokenB, "pool:pancake-v3"),
    makeEdge("removed-0xdf791e50", WETH, tokenC, "pool:removed"),
    makeEdge("broken-prefix-child", tokenC, tokenB, "pool:broken-child"),
  ]);

  const src1 = sourceAt(600);
  const h1 = createSimHarness(oldEdges, {
    "keep-weth-usdc": () => 68_000_000n,
    "keep-usdc-a": amt => amt * 10n,
    "usdt-template-changed": amt => amt,
    "failed-pancake": () => "revert",
    "removed-0xdf791e50": () => 500n,
    "broken-prefix-child": amt => amt * 2n,
  }, {
    "keep-weth-usdc": vUnchanged,
    "keep-usdc-a": vUnchanged,
    "usdt-template-changed": vOldUsdt,
    "failed-pancake": vUnchanged,
    "removed-0xdf791e50": vUnchanged,
    "broken-prefix-child": vUnchanged,
  });

  const s1 = await buildEffectiveMids({
    pricing: pricingFor(oldEdges, src1),
    weth: WETH,
    entryTokens,
    fixedWethInput: 20_000_000_000_000_000n,
    maxInputPathHops: 4,
    gasCostWei: null,
    enumerationSpreadBps: 10,
    control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
    concurrency: 4,
    prepareQuote: h1.prepareQuote,
    quote: async req => (await h1.preflight.quoteEffective({
      ...req, entryTokens, edges: oldEdges,
      control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
      prepareQuote: h1.prepareQuote, sessionFor: h1.sessionFor,
    }))!,
  });
  await h1.preflight.run({
    effective: s1,
    edges: oldEdges,
    control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
    prepareQuote: h1.prepareQuote,
    sessionFor: h1.sessionFor,
  });
  assert.equal(h1.simRejects.hasPool(oldEdges[3]!), true, "failed-pancake was pool-filtered in prior round");

  const dir = await mkdtemp(join(tmpdir(), "ready-reconcile-"));
  try {
    const store1 = new LivePricingContinuationStore(dir, "a".repeat(64));
    await store1.write({
      version: 1,
      identity: store1.identity,
      pricing: {
        version: 1,
        raw: pricingFor(oldEdges, src1) as any,
        pricing: { ...pricingFor(oldEdges, src1), effectiveMids: s1 } as any,
        lineage: exportEffectiveMidReplayState(s1),
        disabledInstances: [],
      },
      startup: h1.preflight.exportContinuation(),
      simRejects: h1.simRejects.exportContinuation(),
      amounts: new BlockScanAmountReference().exportHistoricalBaseline(),
    });

    // Advance one SQL pool-plan block so `keep-usdc-a` moves into `poolOrigins` ("missing-valuation" in `rows`)
    const restoredForPoolPlan = (await store1.read())!;
    await validateLiveContinuationAnchors(restoredForPoolPlan, new BlockScanAmountReference(), async n => ({ hash: blockHash(n) }));
    restoreEffectiveMidReplayState(
      restoredForPoolPlan.pricing.pricing.effectiveMids!,
      restoredForPoolPlan.pricing.lineage,
      oldEdges,
      WETH,
    );
    bindVerifiedSqlNativePoolRestore(
      restoredForPoolPlan.pricing.pricing.effectiveMids!,
      oldEdges,
      src1,
      () => true,
    );
    const src2 = sourceAt(601);
    const s2 = await buildEffectiveMids({
      pricing: pricingFor(oldEdges, src2),
      quoteGraph: { ...pricingFor(oldEdges, src2).graph, sourceBlock: src2.number, sourceBlockHash: src2.hash, generation: src2.generation } as any,
      weth: WETH,
      entryTokens,
      fixedWethInput: 20_000_000_000_000_000n,
      maxInputPathHops: 4,
      gasCostWei: null,
      enumerationSpreadBps: 10,
      previous: restoredForPoolPlan.pricing.pricing.effectiveMids!,
      touchedStateKeys: new Set(),
      poolPriceRefreshPlan: { shouldRefresh: () => false },
      control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
      concurrency: 4,
      quote: async () => { throw new Error("no quotes expected on clean block"); },
    });
    assert.equal(s2.rows.get("keep-usdc-a")?.status, "missing-valuation", "clean SQL row moved to poolOrigins");
    await store1.append({
      version: 2,
      previous: src1,
      source: src2,
      effective: exportEffectiveMidReplayDelta(s2, restoredForPoolPlan.pricing.pricing.effectiveMids!),
      disabled: [],
      amounts: { reset: false, headers: [], samples: [], removedHeaders: [], removedSamples: [] },
      startup: { reset: false, rows: [] },
      simRejects: { reset: false, routes: [], pools: [] },
    });

    // Now launch Round 2 with UPDATED Ready:
    // - `removed-0xdf791e50` removed
    // - `added-curve-add-liq` added
    // - `usdt-template-changed` now owns `vNewUsdt` (not `vOldUsdt`)
    // - `failed-pancake` now has a working recipe
    const nextEdges = Object.freeze([
      makeEdge("keep-weth-usdc", WETH, USDC, "pool:keep-1"),
      makeEdge("keep-usdc-a", USDC, tokenA, "pool:keep-2"),
      makeEdge("usdt-template-changed", USDC, USDT, "pool:usdt-changed"),
      makeEdge("failed-pancake", WETH, tokenB, "pool:pancake-v3"),
      makeEdge("broken-prefix-child", tokenC, tokenB, "pool:broken-child"),
      makeEdge("added-curve-add-liq", USDC, tokenC, "pool:curve-add"),
    ]);

    const store2 = new LivePricingContinuationStore(dir, "b".repeat(64), ["a".repeat(64)]);
    const restored = (await store2.read())!;
    await validateLiveContinuationAnchors(restored, new BlockScanAmountReference(), async n => ({ hash: blockHash(n) }));

    const ownsPaidVariant = (edge: TokenEdge, variantId: string) => {
      if (edge.canonicalEdgeId === "usdt-template-changed") return variantId === vNewUsdt;
      if (edge.canonicalEdgeId === "added-curve-add-liq") return variantId === vNewCurve;
      return variantId === vUnchanged;
    };

    const reconciled = reconcileEffectiveMidSnapshotToReady({
      priorSnapshot: restored.pricing.pricing.effectiveMids!,
      priorLineage: restored.pricing.lineage,
      priorEdges: oldEdges,
      nextEdges,
      weth: WETH,
      entryTokens,
      ownsPaidVariant,
    });

    // One-cut check: ONLY `keep-weth-usdc` and `keep-usdc-a` stay bound; ALL 4 others enter `unboundEdgeIds`!
    assert.deepEqual([...reconciled.retainedBoundEdgeIds].sort(), ["keep-usdc-a", "keep-weth-usdc"]);
    assert.deepEqual([...reconciled.unboundEdgeIds].sort(), [
      "added-curve-add-liq",
      "broken-prefix-child",
      "failed-pancake",
      "usdt-template-changed",
    ]);
    for (const id of reconciled.unboundEdgeIds) {
      assert.equal(reconciled.snapshot.rows.get(id)?.status, "missing-valuation");
    }
    assert.equal(isReconciledFromAnchoredEffectiveTable(restored.pricing.pricing.effectiveMids, reconciled.snapshot), true);
    assert.equal(store2.ownsAnchoredEffectiveTable(restored, reconciled.snapshot), true);

    const boundCount = bindVerifiedSqlNativePoolRestore(reconciled.snapshot, nextEdges, src2, ownsPaidVariant);
    assert.equal(boundCount, 2, "both surviving bound edges (including poolOrigins) bind at 0 RPC");

    // Auxiliary reconciliation clears `failed-pancake` from simRejects and removes stale pools
    const aux = reconcileContinuationAuxiliaryToReady({
      startup: restored.startup,
      simRejects: restored.simRejects,
      nextEdges,
      retainedBoundEdgeIds: reconciled.retainedBoundEdgeIds,
      unboundEdgeIds: reconciled.unboundEdgeIds,
    });
    assert.equal(aux.simRejects.pools.length, 0, "unbound pancake pool reopened for fresh quoting");

    // Catch-up to Head (src3 = 602) quotes ONLY the 4 unbound edges (`keep-weth-usdc` & `keep-usdc-a` stay clean at 0 sims!),
    // AND newly added `added-curve-add-liq` (USDC -> tokenC) automatically funds `broken-prefix-child` (tokenC -> tokenB)!
    const src3 = sourceAt(602);
    const h2 = createSimHarness(nextEdges, {
      "keep-weth-usdc": () => 68_000_000n,
      "keep-usdc-a": amt => amt * 10n,
      "usdt-template-changed": amt => amt,
      "failed-pancake": () => 999_000n,
      "added-curve-add-liq": amt => amt * 5n,
      "broken-prefix-child": amt => amt * 2n,
    }, {
      "keep-weth-usdc": vUnchanged,
      "keep-usdc-a": vUnchanged,
      "usdt-template-changed": vNewUsdt,
      "failed-pancake": vUnchanged,
      "added-curve-add-liq": vNewCurve,
      "broken-prefix-child": vUnchanged,
    });
    const s3 = await buildEffectiveMids({
      pricing: pricingFor(nextEdges, src3),
      quoteGraph: { ...pricingFor(nextEdges, src3).graph, sourceBlock: src3.number, sourceBlockHash: src3.hash, generation: src3.generation } as any,
      weth: WETH,
      entryTokens,
      fixedWethInput: 20_000_000_000_000_000n,
      maxInputPathHops: 4,
      gasCostWei: null,
      enumerationSpreadBps: 10,
      previous: reconciled.snapshot,
      touchedStateKeys: new Set(),
      requireFreshEdgeIds: reconciled.unboundEdgeIds,
      poolPriceRefreshPlan: { shouldRefresh: () => false },
      control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
      concurrency: 4,
      prepareQuote: h2.prepareQuote,
      quote: async req => (await h2.preflight.quoteEffective({
        ...req, entryTokens, edges: nextEdges,
        control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
        prepareQuote: h2.prepareQuote, sessionFor: h2.sessionFor,
      }))!,
    });

    assert.equal(h2.calls.length, 4, "0 RPCs for the 2 retained bound edges; only the 4 unbound edges simulated");
    for (const id of reconciled.unboundEdgeIds) {
      assert.equal(s3.rows.get(id)?.status, "quoted", `${id} quoted cleanly at catch-up`);
    }

    // Rotate baseline at Head (`beginFreshRound` + `write`) and verify Round 3 can read it directly
    const archived = await store2.beginFreshRound();
    assert(archived, "previous checkpoint archived");
    await store2.write({
      version: 1,
      identity: store2.identity,
      pricing: {
        version: 1,
        raw: pricingFor(nextEdges, src3) as any,
        pricing: { ...pricingFor(nextEdges, src3), effectiveMids: s3 } as any,
        lineage: exportEffectiveMidReplayState(s3),
        disabledInstances: [],
      },
      startup: h2.preflight.exportContinuation(),
      simRejects: h2.simRejects.exportContinuation(),
      amounts: new BlockScanAmountReference().exportHistoricalBaseline(),
    });
    const round3 = (await new LivePricingContinuationStore(dir, "b".repeat(64)).read())!;
    assert.equal(round3.pricing.pricing.sourceBlock, 602);
    // `poolOrigins` in the rotated baseline still carries the 2 untouched bound edges from Round 1!
    assert.equal(round3.pricing.lineage.poolOrigins?.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Module 2: reviewedNativeSqlResume accepts Ready-only topology + fingerprint migration with 0 code changes", async () => {
  const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
  const dir = await mkdtemp(join(tmpdir(), "native-sql-ready-only-"));
  try {
    const srcRoot = join(dir, "src");
    await writeFile(join(dir, "evidence.json"), '{"ok":true}\n');
    await rm(srcRoot, { recursive: true, force: true });
    await import("node:fs/promises").then(fs => fs.mkdir(join(srcRoot, "searcher"), { recursive: true }));
    // Minimal source tree with required liveContinuationFiles layout is not needed if we copy tiny dummy or use real src:
    // Use actual listener/src directory as both producerRoot and consumer root (0 code changes, Ready-only update)!
    const realRoot = new URL("../../", import.meta.url).pathname;
    const oldCtx = {
      chainId: "1",
      topology: "sql-edges:100:" + "1".repeat(64),
      sqlInputFingerprint: "a".repeat(64),
    };
    const newCtx = {
      chainId: "1",
      topology: "sql-edges:100:" + "2".repeat(64),
      sqlInputFingerprint: "b".repeat(64),
    };
    const producerId = liveContinuationIdentity(oldCtx, realRoot);
    const consumerId = liveContinuationIdentity(newCtx, realRoot);
    assert.notEqual(producerId, consumerId);

    const contDir = join(dir, "cont");
    const store = new LivePricingContinuationStore(contDir, producerId);
    const e = makeEdge("only", WETH, USDC);
    const src = sourceAt(700);
    const snap = await buildEffectiveMids({
      pricing: pricingFor([e], src),
      weth: WETH,
      fixedWethInput: 100n,
      gasCostWei: null,
      enumerationSpreadBps: 0,
      control: {},
      concurrency: 1,
      quote: async ({ amountIn }) => ({ source: src, amountIn, amountOut: amountIn * 2n }),
    });
    // Override edge verification check not needed for plain swap edge in store.write
    await store.write({
      version: 1,
      identity: producerId,
      pricing: {
        version: 1,
        raw: pricingFor([e], src) as any,
        pricing: { ...pricingFor([e], src), effectiveMids: snap } as any,
        lineage: exportEffectiveMidReplayState(snap),
        disabledInstances: [],
      },
      startup: { version: 1, rows: [] },
      simRejects: { version: 1, routes: [], pools: [] },
      amounts: { version: 1, headers: [], samples: [] },
    });

    const files = sqlContinuationSourceFiles(realRoot);
    const filesSha = sha(JSON.stringify(files));
    const curBytes = await import("node:fs/promises").then(fs => fs.readFile(join(contDir, "current.bin")));
    const pointerSha256 = sha(curBytes);
    const evPath = join(dir, "evidence.json");
    const evSha = sha(await import("node:fs/promises").then(fs => fs.readFile(evPath)));
    const newSqlSha = "c".repeat(64);
    const manifestObj = {
      schema: "reviewed-native-sql-resume-v1",
      verdict: "approved-for-bounded-dry-run",
      pointerFormat: 2,
      scope: "native-source-bound-pricing-only",
      executionAuthorityUpgrade: false,
      sqlInputSha256: newSqlSha,
      consumerAllSourceSha256: filesSha,
      pointerSha256,
      source: src,
      rawSource: src,
      producerRoot: realRoot,
      producerAllSourceSha256: filesSha,
      producerIdentity: producerId,
      producerTopology: oldCtx.topology,
      producerSqlInputFingerprint: oldCtx.sqlInputFingerprint,
      changes: [],
      independentEvidencePath: evPath,
      independentEvidenceSha256: evSha,
    };
    const manifestPath = join(dir, "proof.json");
    const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2));
    await writeFile(manifestPath, manifestBytes);

    const reviewed = reviewedNativeSqlResume({
      manifest: manifestPath,
      releasePin: sha(manifestBytes),
      directory: contDir,
      dryOnly: true,
      sqlInputSha256: newSqlSha,
      context: newCtx,
      root: realRoot,
    });
    assert.deepEqual(reviewed.producerIdentities, [producerId]);
    const consumerStore = new LivePricingContinuationStore(contDir, consumerId, reviewed.producerIdentities);
    const readBack = await consumerStore.read();
    reviewed.checkRead(consumerStore, readBack);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
