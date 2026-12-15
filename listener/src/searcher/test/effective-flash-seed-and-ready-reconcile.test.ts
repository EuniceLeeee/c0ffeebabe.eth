import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hexlify, keccak256, toBeHex, ZeroAddress } from "ethers";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { BlockScanAmountReference } from "../blockscan-amount-reference.js";
import {
  NATIVE_ETH_ENTRY_TOKEN,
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

test("Module 2: L0 decouples Ready topology/fingerprint so Ready updates reconcile via L1 digests with exact conservation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "l0-l1-ready-reconcile-"));
  try {
    const realRoot = new URL("../../", import.meta.url).pathname;
    const oldCtx = {
      chainId: "1",
      fixedWethInput: "20000000000000000",
      topology: "sql-edges:100:" + "1".repeat(64),
      sqlInputFingerprint: "a".repeat(64),
    };
    const newCtx = {
      chainId: "1",
      fixedWethInput: "20000000000000000",
      topology: "sql-edges:100:" + "2".repeat(64),
      sqlInputFingerprint: "b".repeat(64),
    };
    const producerId = liveContinuationIdentity(oldCtx, realRoot);
    const consumerId = liveContinuationIdentity(newCtx, realRoot);
    assert.equal(producerId, consumerId, "L0 must be invariant to Ready topology and sqlInputFingerprint");

    const tokA = token(21);
    const tokB = token(22);
    const tokC = token(23);
    const eStable = makeEdge("stable-weth-usdc", WETH, USDC, "pool:stable");
    const eChanged = makeEdge("changed-weth-a", WETH, tokA, "pool:changed");
    const eDownstream = makeEdge("downstream-a-b", tokA, tokB, "pool:downstream");
    const eDeadChanged = makeEdge("dead-usdc-c", USDC, tokC, "pool:dead-changed");
    const eRemoved = makeEdge("removed-weth-c", WETH, tokC, "pool:removed");
    const eAdded = makeEdge("added-weth-b", WETH, tokB, "pool:added");
    const priorEdges = [eStable, eChanged, eDownstream, eDeadChanged, eRemoved];
    const nextEdges = [eStable, eChanged, eDownstream, eDeadChanged, eAdded];

    const src = sourceAt(700);
    const h = createSimHarness(priorEdges, {
      "stable-weth-usdc": () => 60_000_000n,
      "changed-weth-a": () => 50_000_000n,
      "downstream-a-b": (amt) => amt * 2n,
      "dead-usdc-c": () => "revert",
      "removed-weth-c": () => 40_000_000n,
    });
    const entryTokens = new Set([USDC]);
    const s1 = await buildEffectiveMids({
      pricing: pricingFor(priorEdges, src),
      weth: WETH,
      entryTokens,
      fixedWethInput: 20_000_000_000_000_000n,
      maxInputPathHops: 4,
      gasCostWei: null,
      enumerationSpreadBps: 10,
      control: {},
      concurrency: 2,
      prepareQuote: h.prepareQuote,
      quote: async (req) =>
        (await h.preflight.quoteEffective({
          ...req,
          entryTokens,
          edges: priorEdges,
          control: {},
          prepareQuote: h.prepareQuote,
          sessionFor: h.sessionFor,
        }))!,
    });

    const priorDigests = new Map<string, string>([
      ["stable-weth-usdc", "dig-stable"],
      ["changed-weth-a", "dig-changed-v1"],
      ["downstream-a-b", "dig-downstream"],
      ["dead-usdc-c", "dig-dead-v1"],
      ["removed-weth-c", "dig-removed"],
    ]);
    const nextDigests = new Map<string, string>([
      ["stable-weth-usdc", "dig-stable"],
      ["changed-weth-a", "dig-changed-v2"], // L1 changed!
      ["downstream-a-b", "dig-downstream"], // own L1 unchanged, but ref.path crosses changed-weth-a!
      ["dead-usdc-c", "dig-dead-v2"], // previously unquoted dead edge whose L1 changed -> must revive/re-probe!
      ["added-weth-b", "dig-added"],
    ]);

    const rec = reconcileEffectiveMidSnapshotToReady({
      priorSnapshot: s1,
      priorLineage: exportEffectiveMidReplayState(s1),
      priorEdges,
      nextEdges,
      weth: WETH,
      entryTokens,
      ownsPaidVariant: () => true,
      priorEdgePricingDigests: priorDigests,
      nextEdgePricingDigests: nextDigests,
      retainUnquotedUnchangedEdge: () => true,
    });

    // Exact set verification:
    assert.equal(rec.retainedBoundEdgeIds.has("stable-weth-usdc"), true, "unchanged family edge keeps quote (0 RPC)");
    assert.equal(rec.unboundEdgeIds.has("changed-weth-a"), true, "L1-changed edge must be unbound");
    assert.equal(rec.unboundEdgeIds.has("downstream-a-b"), true, "downstream edge crossing L1-changed ref.path must be unbound");
    assert.equal(rec.unboundEdgeIds.has("dead-usdc-c"), true, "previously unquoted dead edge with L1 change must be unbound to re-probe");
    assert.equal(rec.unboundEdgeIds.has("added-weth-b"), true, "newly added edge must be unbound");
    assert.equal(rec.removedDirections, 1);
    assert.equal(rec.addedDirections, 1);
    assert.equal(rec.snapshot.rows.has("removed-weth-c"), false);

    // Exact conservation equations:
    assert.equal(
      rec.retainedBoundEdgeIds.size + rec.unboundEdgeIds.size + rec.unsupportedEdgeIds.size,
      rec.nextConsumedDirections,
    );
    assert.equal(
      rec.priorConsumedDirections - rec.removedDirections + rec.addedDirections,
      rec.nextConsumedDirections,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Native ETH (0x0000...0000) acts as zero-slippage Step-0 entry alongside WETH/entryTokens so ETH->Token beats Hop-1 dust pools", async () => {
  const ETH0 = ZeroAddress.toLowerCase();
  assert.equal(ETH0, NATIVE_ETH_ENTRY_TOKEN);
  const tokenV4 = token(44);
  const tokenB = token(45);
  const tokenC = token(46);
  const tokenD = token(47);
  const tokenE = token(48);

  const edges = Object.freeze([
    // Step 0: WETH -> ETH (1:1 unwrap + runner-up V4 WETH->ETH) and WETH -> USDC
    makeEdge("weth-eth-unwrap", WETH, ETH0, "pool:weth-contract"),
    makeEdge("eth-weth-wrap", ETH0, WETH, "pool:weth-contract"),
    makeEdge("weth-eth-v4", WETH, ETH0, "pool:v4-weth-eth"),
    makeEdge("weth-usdc-main", WETH, USDC, "pool:weth-usdc"),
    // Formal Hop 1: deep native ETH -> tokenV4 (1,988,350 tokens) vs dust USDC -> tokenV4 (3,132 tokens)
    makeEdge("eth-v4-deep", ETH0, tokenV4, "pool:v4-0x37681610"),
    makeEdge("v4-eth-reverse", tokenV4, ETH0, "pool:v4-0x37681610"),
    makeEdge("usdc-v4-dust", USDC, tokenV4, "pool:v4-eb2d56da"),
    // Downstream shallow pool tokenV4 -> USDC capped at 100_000 raw ($0.10 USDC)
    makeEdge("v4-usdc-shallow", tokenV4, USDC, "pool:v4-0x25b812bc"),
    // Full 4 formal hops downstream of ETH: ETH -> tokenV4 -> B -> C -> D -> E (6 physical legs)
    makeEdge("v4-b", tokenV4, tokenB, "pool:v4-b"),
    makeEdge("b-c", tokenB, tokenC, "pool:b-c"),
    makeEdge("c-d", tokenC, tokenD, "pool:c-d"),
    makeEdge("d-e", tokenD, tokenE, "pool:d-e"),
  ]);

  // Pass only ERC20 flash-loan tokens (USDC, USDT) — ETH0 must be automatically included!
  const entryTokens = new Set([USDC, USDT]);
  const rates: Record<string, (amountIn: bigint) => bigint> = {
    "weth-eth-unwrap": amt => amt,                      // 1:1 exact 0.02 ETH
    "weth-eth-v4": amt => (amt * 9995n) / 10000n,       // runner-up 0.01999 ETH
    "eth-weth-wrap": amt => amt,
    "weth-usdc-main": () => 33_353_756n,                // $33.35 USDC
    "eth-v4-deep": () => 1_988_350_000_000n,            // 1.988M units (635x larger!)
    "v4-eth-reverse": amt => amt / 100_000n,
    "usdc-v4-dust": () => 3_132_000_000n,               // 3.132K units (dust pool!)
    // Shallow pool capped at ~100,000 raw ($0.10 USDC):
    // - at dust input 3.132B -> returns 56,811 (marginal rate ~1.81e-5 -> phantom profit!)
    // - at real input 1.988T -> returns 99,900 (rate ~5.02e-8 -> true -99.7% loss, 0 false positives!)
    "v4-usdc-shallow": amt => (100_000n * amt) / (amt + 2_380_000_000n),
    "v4-b": amt => amt * 2n,
    "b-c": amt => amt * 3n,
    "c-d": amt => amt * 4n,
    "d-e": amt => amt * 5n,
  };

  const src = sourceAt(800);
  const h = createSimHarness(edges, rates);
  const snapshot = await buildEffectiveMids({
    pricing: pricingFor(edges, src),
    weth: WETH,
    entryTokens,
    fixedWethInput: 20_000_000_000_000_000n,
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
  assert.equal(h.calls.length, edges.length, "0 extra RPC simulations");
  assert(snapshot.entryTokens?.includes(ETH0), "snapshot.entryTokens automatically includes native ETH");

  const refs = effectiveAmountReferences(snapshot)!;
  // ETH0 seeded at Step 0 (formalInputPathHops = 0) via 1:1 WETH unwrap
  assert.equal(refs.get(ETH0)?.amountIn, 20_000_000_000_000_000n);
  assert.deepEqual(refs.get(ETH0)?.path.map(r => r.edgeId), ["weth-eth-unwrap"]);
  assert.equal(formalInputPathHops(refs.get(ETH0)!.path, WETH, entryTokens), 0);

  // Reverse `eth-weth-wrap` on `pool:weth-contract` used same-wave runner-up `weth-eth-v4`!
  const ethWrapRow = snapshot.rows.get("eth-weth-wrap")!;
  assert.equal(ethWrapRow.status, "quoted");
  assert.equal(ethWrapRow.amountIn, 19_990_000_000_000_000n);

  // Hop 1 competition: `eth-v4-deep` (1.988T) crushed `usdc-v4-dust` (3.132B)!
  assert.equal(refs.get(tokenV4)?.amountIn, 1_988_350_000_000n);
  assert.deepEqual(refs.get(tokenV4)?.path.map(r => r.edgeId), ["weth-eth-unwrap", "eth-v4-deep"]);
  assert.equal(hasPreparatoryFlashSeed(refs.get(tokenV4)!.path, WETH, entryTokens), true);
  assert.equal(formalInputPathHops(refs.get(tokenV4)!.path, WETH, entryTokens), 1);

  // Reverse `v4-eth-reverse` on `pool:v4-0x37681610` fell back to `usdc-v4-dust` in same wave!
  assert.equal(snapshot.rows.get("v4-eth-reverse")?.amountIn, 3_132_000_000n);

  // Shallow `v4-usdc-shallow` was quoted at realistic 1.988T notional -> cycle product << 1 (no phantom arb!)
  const shallowRow = snapshot.rows.get("v4-usdc-shallow")!;
  assert.equal(shallowRow.amountIn, 1_988_350_000_000n);
  assert(shallowRow.amountOut! < 100_000n);
  const cycleProduct =
    snapshot.rows.get("weth-eth-unwrap")!.effectiveMid! *
    snapshot.rows.get("eth-v4-deep")!.effectiveMid! *
    shallowRow.effectiveMid! *
    (20_000_000_000_000_000 / 33_353_756);
  assert(cycleProduct < 0.01, `expected deep loss (< 0.01) instead of phantom > 1 arb, got ${cycleProduct}`);

  // Full 4 formal hops downstream of ETH (`d-e` has 5 prefix legs) verified & preflight-reused with 0 extra sims
  const deRow = snapshot.rows.get("d-e")!;
  assert.equal(deRow.status, "quoted");
  assert.equal(effectiveRowAmountReference(deRow)?.path.length, 5);
  assert.equal(formalInputPathHops(effectiveRowAmountReference(deRow)!.path, WETH, entryTokens), 4);
  assert.equal(effectiveRowExecutionVerified(snapshot, deRow, edges.at(-1)!), true);

  await h.preflight.run({
    effective: snapshot,
    edges,
    control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
    prepareQuote: h.prepareQuote,
    sessionFor: h.sessionFor,
  });
  assert.equal(h.calls.length, edges.length);

  // Replay restore also accepts pre-change snapshots whose `entryTokens` omitted ETH0
  const legacyExport = structuredClone({
    snapshot: { ...snapshot, entryTokens: [USDC, USDT], rows: new Map(snapshot.rows) },
    lineage: { ...exportEffectiveMidReplayState(snapshot), entryTokens: [USDC, USDT] },
  });
  restoreEffectiveMidReplayState(legacyExport.snapshot, legacyExport.lineage, edges, WETH);
  assert.equal(effectiveRowExecutionVerified(legacyExport.snapshot, legacyExport.snapshot.rows.get("d-e")!, edges.at(-1)!), true);
});

test("reconcileEffectiveMidSnapshotToReady retainUnquotedUnchangedEdge keeps stable dead edges, unbinds when tokenIn valuation path changes, and preserves cascade", async () => {
  const tokA = "0x000000000000000000000000000000000000a001";
  const tokB = "0x000000000000000000000000000000000000a002";
  const tokC = "0x000000000000000000000000000000000000a003";
  const tokUnval = "0x000000000000000000000000000000000000a004";
  const vStable = "sql-source-template:v1:" + "1".repeat(64);
  const vChangedOld = "sql-source-template:v1:" + "2".repeat(64);
  const vChangedNew = "sql-source-template:v1:" + "3".repeat(64);

  const mkEdge = (id: string, adapterId: string, tokenIn: string, tokenOut: string, pool: string): TokenEdge =>
    Object.freeze({
      ...makeEdge(id, tokenIn, tokenOut, pool),
      adapterId,
    });

  const selStable = "execution:0x11111111:test";
  const selChanged = "execution:0x22222222:test";

  const oldEdges: TokenEdge[] = [
    mkEdge("stable-weth-usdc", selStable, WETH, USDC, "pool:weth-usdc"),
    mkEdge("changed-weth-tokA", selChanged, WETH, tokA, "pool:weth-tokA"),
    mkEdge("cascade-tokA-tokB", selStable, tokA, tokB, "pool:tokA-tokB"),
    mkEdge("dead-usdc-stable", selStable, USDC, tokC, "pool:dead-usdc"),
    mkEdge("dead-tokA-broken-val", selStable, tokA, tokC, "pool:dead-tokA"),
    mkEdge("dead-unval-unlocked", selStable, tokUnval, tokC, "pool:dead-unval"),
  ];

  const src1 = sourceAt(700);
  const entryTokens = new Set([USDC]);
  const h1 = createSimHarness(
    oldEdges,
    {
      "stable-weth-usdc": () => 60_000_000n,
      "changed-weth-tokA": () => 50_000_000n,
      "cascade-tokA-tokB": (amt) => amt * 2n,
      "dead-usdc-stable": () => "revert",
      "dead-tokA-broken-val": () => "revert",
      "dead-unval-unlocked": () => "revert",
    },
    {
      "stable-weth-usdc": vStable,
      "changed-weth-tokA": vChangedOld,
      "cascade-tokA-tokB": vStable,
      "dead-usdc-stable": vStable,
      "dead-tokA-broken-val": vStable,
      "dead-unval-unlocked": vStable,
    },
  );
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
    quote: async (req) =>
      (await h1.preflight.quoteEffective({
        ...req,
        entryTokens,
        edges: oldEdges,
        control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
        prepareQuote: h1.prepareQuote,
        sessionFor: h1.sessionFor,
      }))!,
  });
  assert.equal(s1.rows.get("stable-weth-usdc")?.status, "quoted");
  assert.equal(s1.rows.get("changed-weth-tokA")?.status, "quoted");
  assert.equal(s1.rows.get("cascade-tokA-tokB")?.status, "quoted");
  assert.equal(s1.rows.get("dead-usdc-stable")?.status, "quote-failed");
  assert.equal(s1.rows.get("dead-tokA-broken-val")?.status, "quote-failed");
  assert.equal(s1.rows.get("dead-unval-unlocked")?.status, "missing-valuation");

  const lineage = exportEffectiveMidReplayState(s1);
  // Next graph adds a new edge outputting tokUnval and upgrades changed-weth-tokA variant
  const nextEdges: TokenEdge[] = [
    ...oldEdges,
    mkEdge("new-weth-tokUnval", selChanged, WETH, tokUnval, "pool:weth-unval"),
  ];
  const reconciled = reconcileEffectiveMidSnapshotToReady({
    priorSnapshot: s1,
    priorLineage: lineage,
    priorEdges: oldEdges,
    nextEdges,
    weth: WETH,
    entryTokens: new Set([USDC]),
    ownsPaidVariant: (edge, variantId) =>
      edge.canonicalEdgeId === "changed-weth-tokA" ? variantId === vChangedNew : variantId === vStable,
    retainUnquotedUnchangedEdge: (edge) => edge.adapterId.toLowerCase() !== selChanged,
  });

  // 1. Stable quoted edge AND unchanged unquoted edge with stable tokenIn (USDC) stay retained (0 RPC)
  assert.equal(reconciled.retainedBoundEdgeIds.has("stable-weth-usdc"), true);
  assert.equal(reconciled.retainedBoundEdgeIds.has("dead-usdc-stable"), true);
  assert.equal(reconciled.snapshot.rows.get("dead-usdc-stable")?.status, "quote-failed");

  // 2. Quoted downstream edge whose ref.path crossed changed-weth-tokA MUST still be unbound (cascade preserved!)
  assert.equal(reconciled.unboundEdgeIds.has("changed-weth-tokA"), true);
  assert.equal(reconciled.unboundEdgeIds.has("cascade-tokA-tokB"), true);

  // 3. Unchanged unquoted edge whose tokenIn (tokA) lost its valuation path MUST be unbound!
  assert.equal(reconciled.unboundEdgeIds.has("dead-tokA-broken-val"), true);

  // 4. Unchanged missing-valuation edge whose previously unvalued tokenIn (tokUnval) gained a new producer MUST be unbound!
  assert.equal(reconciled.unboundEdgeIds.has("dead-unval-unlocked"), true);
  assert.equal(reconciled.unboundEdgeIds.has("new-weth-tokUnval"), true);
});

test("reconcileEffectiveMidSnapshotToReady unbinds historical quoted edges whose ref.path broke even when tokenInValuationPathChanged is false", async () => {
  const tokMid = "0x000000000000000000000000000000000000b001";
  const tokLeaf = "0x000000000000000000000000000000000000b002";
  const tokDead = "0x000000000000000000000000000000000000b003";
  const vStable = "sql-source-template:v1:" + "1".repeat(64);
  const vOldHub = "sql-source-template:v1:" + "2".repeat(64);
  const vNewHub = "sql-source-template:v1:" + "3".repeat(64);

  // `hub-old` (WETH -> USDC) feeds `usdc-mid` (USDC -> tokMid) -> `hist-mid-leaf` (tokMid -> tokLeaf).
  // When `hub-old` unbinds on an incremental delta snapshot `s2`, `changedOrAddedOutputTokens` contains
  // only `USDC` (NOT `tokMid`), and `s2`'s `references` only has `WETH` -> `tokenInValuationPathChanged`
  // is FALSE for `hist-mid-leaf`! Without `!wasPriorQuoted`, `hist-mid-leaf` would be silently erased
  // into `retainedBoundEdgeIds` as `missing-valuation` instead of entering `unboundEdgeIds` for re-quoting.
  const edges = Object.freeze([
    makeEdge("hub-old", WETH, USDC, "pool:hub-old"),
    makeEdge("hub-keep", WETH, USDC, "pool:hub-keep"),
    makeEdge("usdc-mid", USDC, tokMid, "pool:usdc-mid"),
    makeEdge("hist-mid-leaf", tokMid, tokLeaf, "pool:hist-mid-leaf"),
    makeEdge("dead-weth-fail", WETH, tokDead, "pool:dead-weth-fail"),
  ]);

  const src1 = sourceAt(800);
  const src2 = sourceAt(801);
  const entryTokens = new Set([USDC]);
  const h = createSimHarness(
    edges,
    {
      "hub-old": () => 68_000_000n,
      "hub-keep": () => 66_000_000n,
      "usdc-mid": (amt) => amt * 2n,
      "hist-mid-leaf": (amt) => amt * 3n,
      "dead-weth-fail": () => "revert",
    },
    {
      "hub-old": vOldHub,
      "hub-keep": vStable,
      "usdc-mid": vStable,
      "hist-mid-leaf": vStable,
      "dead-weth-fail": vStable,
    },
  );
  const s1 = await buildEffectiveMids({
    pricing: pricingFor(edges, src1),
    weth: WETH,
    entryTokens,
    fixedWethInput: 20_000_000_000_000_000n,
    maxInputPathHops: 4,
    gasCostWei: null,
    enumerationSpreadBps: 10,
    control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
    concurrency: 4,
    prepareQuote: h.prepareQuote,
    quote: async (req) =>
      (await h.preflight.quoteEffective({
        ...req,
        entryTokens,
        edges,
        control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
        prepareQuote: h.prepareQuote,
        sessionFor: h.sessionFor,
      }))!,
  });
  assert.equal(s1.rows.get("hist-mid-leaf")?.status, "quoted");
  assert.deepEqual(
    effectiveRowAmountReference(s1.rows.get("hist-mid-leaf")!)?.path.map((r) => r.edgeId),
    ["hub-old", "usdc-mid"],
  );

  // Quiet incremental delta block: refresh ONLY `hub-keep`, leaving `usdc-mid` and `hist-mid-leaf`
  // demoted in `s2.rows` to `"missing-valuation"` with their real quotes in replay origins.
  const s2 = await buildEffectiveMids({
    pricing: pricingFor(edges, src2),
    previous: s1,
    touchedStateKeys: new Set(["pool:hub-keep"]),
    cascadeAmountChanges: false,
    poolPriceRefreshPlan: { shouldRefresh: (e) => String(e.canonicalEdgeId) === "hub-keep" },
    weth: WETH,
    entryTokens,
    fixedWethInput: 20_000_000_000_000_000n,
    maxInputPathHops: 4,
    gasCostWei: null,
    enumerationSpreadBps: 10,
    control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
    concurrency: 4,
    prepareQuote: h.prepareQuote,
    quote: async (req) =>
      (await h.preflight.quoteEffective({
        ...req,
        entryTokens,
        edges,
        control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 30_000 },
        prepareQuote: h.prepareQuote,
        sessionFor: h.sessionFor,
      }))!,
  });
  assert.equal(s2.rows.get("hist-mid-leaf")?.status, "missing-valuation", "untouched historical edge lives in replay origins");

  const lineage2 = exportEffectiveMidReplayState(s2);
  const reconciled = reconcileEffectiveMidSnapshotToReady({
    priorSnapshot: s2,
    priorLineage: lineage2,
    priorEdges: edges,
    nextEdges: edges,
    weth: WETH,
    entryTokens,
    ownsPaidVariant: (edge, variantId) =>
      edge.canonicalEdgeId === "hub-old" ? variantId === vNewHub : variantId === vStable,
    retainUnquotedUnchangedEdge: (edge) => edge.canonicalEdgeId !== "hub-old",
  });

  // Regression: `hist-mid-leaf` (and `usdc-mid`) WERE previously quoted historically and lost their
  // `ref.path` (`hub-old`); they MUST enter `unboundEdgeIds` instead of being silently trapped in `retainedBoundEdgeIds`!
  assert.equal(reconciled.unboundEdgeIds.has("hub-old"), true);
  assert.equal(reconciled.unboundEdgeIds.has("usdc-mid"), true);
  assert.equal(reconciled.unboundEdgeIds.has("hist-mid-leaf"), true);
  assert.equal(reconciled.retainedBoundEdgeIds.has("hist-mid-leaf"), false);
  // Meanwhile `hub-keep` (bound) and `dead-weth-fail` (genuinely never quoted, stable WETH root) stay retained.
  assert.equal(reconciled.retainedBoundEdgeIds.has("hub-keep"), true);
  assert.equal(reconciled.retainedBoundEdgeIds.has("dead-weth-fail"), true);
});
