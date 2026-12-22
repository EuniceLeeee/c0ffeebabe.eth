import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { AbiCoder, ethers, keccak256 } from "ethers";
import "../../adapters/index.js";
import { morphoFlashAdapter } from "../../adapters/morpho-flash.js";
import { register } from "../../adapters/registry.js";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { concatBytes } from "../../encoder.js";
import {
  buildDynamicWethSweepCalldata,
  buildNativeCoinbaseSweepCalldata,
  supportsBotVmV5DynamicSweep,
} from "../../shared/coinbase-bribe.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  loadBotVmV4RuntimeCode,
  loadBotVmV5RuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import {
  encodeWethPayment,
  paymentSigningParams,
  planExecutionPayment,
} from "../../shared/submission-fees.js";
import { buildSignedBackrunTx } from "../../submitter.js";
import type { EffectiveMidRow } from "../blockscan-effective-mid.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import {
  BackrunOverlayGraph,
  type NativeJointGraphSession,
} from "../backrun/backrun-overlay-graph.js";
import { BackrunRouteCompilerImpl } from "../backrun/backrun-route-compiler.js";
import type { BackrunOverlayCycleCandidate } from "../backrun/types.js";
import { selectShortProtectedR3aCycles } from "../backrun/victim-evaluator.js";
import {
  RUST_ENUMERATOR_API_VERSION,
  RUST_ENUMERATOR_BINARY,
  verifyRustEnumerationArtifact,
} from "../detector/blockscan-rust-artifact.js";
import type { TokenEdge } from "../planner/token-graph.js";
import {
  EthSimulateV1Simulator,
  getPreRefundInnerGasUsed,
} from "../simulator/eth-simulate-v1.js";
import type { ResolvedPlan } from "../solver/solver.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";

register({
  ...morphoFlashAdapter,
  descriptor: {
    adapterId: "morpho-flash",
    lineage: "erc20-infra",
    edgeKind: null,
    action: "guard",
    canSendValue: false,
    leavesStandingPositionDefault: false,
  },
});

const ABI = AbiCoder.defaultAbiCoder();
const E18 = 10n ** 18n;
const WETH = ADDR.WETH;
const WETH_LOWER = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC;
const USDC_LOWER = ADDR.USDC.toLowerCase();
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const USDT_LOWER = USDT.toLowerCase();
const WBTC = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599";
const WBTC_LOWER = WBTC.toLowerCase();
const MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const COINBASE = "0x4838B106FCe9647Bdf1E7877BF73cE8B0BAD5f97";

const addrN = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;

interface TestEdgeSpec {
  readonly edgeId: string;
  readonly poolAddress: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly quote?: { readonly amountIn: bigint; readonly amountOut: bigint };
}

function makeTokenEdge(spec: TestEdgeSpec): TokenEdge {
  return {
    adapterId: "test:swap",
    target: spec.poolAddress.toLowerCase(),
    instanceKey: spec.poolAddress.toLowerCase(),
    tokenIn: spec.tokenIn.toLowerCase(),
    tokenOut: spec.tokenOut.toLowerCase(),
    canonicalEdgeId: spec.edgeId,
    slotKind: "swap",
    ...deriveEdgeTaxonomy("swap", undefined),
  } as unknown as TokenEdge;
}

function makePricingPublication(
  specs: readonly TestEdgeSpec[],
  block = 26_701_000,
): BlockScanStateSnapshot {
  const edges = Object.freeze(specs.map(makeTokenEdge));
  const hash = `0x${block.toString(16).padStart(64, "0")}`;
  const rows = new Map<string, EffectiveMidRow>();
  specs.forEach((spec, idx) => {
    if (!spec.quote) return;
    const edge = edges[idx]!;
    rows.set(spec.edgeId, {
      edgeId: spec.edgeId,
      status: "quoted",
      effectiveMid: Number(spec.quote.amountOut) / Number(spec.quote.amountIn),
      amountIn: spec.quote.amountIn,
      amountOut: spec.quote.amountOut,
      instanceKey: edge.target.toLowerCase(),
      tokenIn: edge.tokenIn,
      tokenOut: edge.tokenOut,
    } as EffectiveMidRow);
  });
  return {
    graph: { edges },
    sourceBlock: block,
    sourceBlockHash: hash,
    generation: 1,
    effectiveMids: {
      source: { number: block, hash, generation: 1 },
      reference: "default",
      referenceWethInput: E18,
      complete: true,
      wallMs: 0,
      rows,
    },
  } as unknown as BlockScanStateSnapshot;
}

function loadNativeJointSession(): NativeJointGraphSession | null {
  try {
    verifyRustEnumerationArtifact();
    const req = createRequire(import.meta.url);
    const addon = req(RUST_ENUMERATOR_BINARY) as {
      apiVersion(): number;
      JointGraphSession?: new () => NativeJointGraphSession;
    };
    if (addon.apiVersion() !== RUST_ENUMERATOR_API_VERSION || !addon.JointGraphSession) {
      return null;
    }
    return new addon.JointGraphSession();
  } catch {
    return null;
  }
}

// =============================================================================
// 1. P0-1: Hop-bucketed Enumeration & Short-Cycle R3a Guaranteed Seats
// =============================================================================

test("P0-1: hop-bucketed enumeration (JS + native FrozenClosure) and selectShortProtectedR3aCycles preserve 2-hop & 3-hop short cycles against 12 higher-spread 6-hop monster cycles", async () => {
  const specs: TestEdgeSpec[] = [];
  const tokA = addrN(0x9001);
  const tokB1 = addrN(0x9002);
  const tokB2 = addrN(0x9003);
  const tokC1 = addrN(0x9004);
  const tokC2 = addrN(0x9005);
  const tokC3 = addrN(0x9006);

  // Shared active PropAMM standby edge: WETH -> tokA (dormant in base graph; 1.02x after State-Stream overlay update)
  specs.push({
    edgeId: "prop:weth->a",
    poolAddress: addrN(0xa000),
    tokenIn: WETH_LOWER,
    tokenOut: tokA,
  });

  // 2-hop completion: tokA -> WETH (total spread ~1.02x, ~220k gas)
  specs.push({
    edgeId: "short2:a->weth",
    poolAddress: addrN(0xa001),
    tokenIn: tokA,
    tokenOut: WETH_LOWER,
    quote: { amountIn: E18, amountOut: E18 },
  });

  // 3-hop completion: tokA -> tokB1 -> WETH (total spread ~1.025x, ~310k gas)
  specs.push(
    {
      edgeId: "short3:a->b1",
      poolAddress: addrN(0xa002),
      tokenIn: tokA,
      tokenOut: tokB1,
      quote: { amountIn: E18, amountOut: (E18 * 10_050n) / 10_000n },
    },
    {
      edgeId: "short3:b1->weth",
      poolAddress: addrN(0xa003),
      tokenIn: tokB1,
      tokenOut: WETH_LOWER,
      quote: { amountIn: E18, amountOut: E18 },
    },
  );

  // 4-hop completion: tokA -> tokC1 -> tokC2 -> WETH (total spread ~1.035x)
  specs.push(
    {
      edgeId: "mid4:a->c1",
      poolAddress: addrN(0xa010),
      tokenIn: tokA,
      tokenOut: tokC1,
      quote: { amountIn: E18, amountOut: (E18 * 10_150n) / 10_000n },
    },
    {
      edgeId: "mid4:c1->c2",
      poolAddress: addrN(0xa011),
      tokenIn: tokC1,
      tokenOut: tokC2,
      quote: { amountIn: E18, amountOut: E18 },
    },
    {
      edgeId: "mid4:c2->weth",
      poolAddress: addrN(0xa012),
      tokenIn: tokC2,
      tokenOut: WETH_LOWER,
      quote: { amountIn: E18, amountOut: E18 },
    },
  );
  void tokB2;
  void tokC3;

  // 12 distinct 6-hop monster cycles: WETH -> tokA -> m1_i -> m2_i -> m3_i -> m4_i -> WETH
  // Raw spread = 1.08x .. 1.19x (all higher raw ratio than 2-hop/3-hop, yet ~1.6M gas!)
  for (let i = 0; i < 12; i++) {
    const m1 = addrN(0xb100 + i);
    const m2 = addrN(0xb200 + i);
    const m3 = addrN(0xb300 + i);
    const m4 = addrN(0xb400 + i);
    const gainBps = 10_600n + BigInt(i * 100);
    specs.push(
      {
        edgeId: `deep6:${i}:a->m1`,
        poolAddress: addrN(0xc100 + i),
        tokenIn: tokA,
        tokenOut: m1,
        quote: { amountIn: E18, amountOut: (E18 * gainBps) / 10_000n },
      },
      {
        edgeId: `deep6:${i}:m1->m2`,
        poolAddress: addrN(0xc200 + i),
        tokenIn: m1,
        tokenOut: m2,
        quote: { amountIn: E18, amountOut: E18 },
      },
      {
        edgeId: `deep6:${i}:m2->m3`,
        poolAddress: addrN(0xc300 + i),
        tokenIn: m2,
        tokenOut: m3,
        quote: { amountIn: E18, amountOut: E18 },
      },
      {
        edgeId: `deep6:${i}:m3->m4`,
        poolAddress: addrN(0xc400 + i),
        tokenIn: m3,
        tokenOut: m4,
        quote: { amountIn: E18, amountOut: E18 },
      },
      {
        edgeId: `deep6:${i}:m4->weth`,
        poolAddress: addrN(0xc500 + i),
        tokenIn: m4,
        tokenOut: WETH_LOWER,
        quote: { amountIn: E18, amountOut: E18 },
      },
    );
  }

  const pub = makePricingPublication(specs);
  const overlayQuotes = [
    {
      edgeId: "prop:weth->a",
      amountIn: E18,
      amountOut: (E18 * 10_200n) / 10_000n,
    },
  ];

  // (A) Native Rust FrozenClosure + JS hop-bucketed finalizer
  const nativeGraph = new BackrunOverlayGraph();
  nativeGraph.applyPricing(pub);
  nativeGraph.ensureStandbySlots(["prop:weth->a"]);
  const closureStats = nativeGraph.buildFrozenClosure();
  assert(closureStats !== null, "Native FrozenClosure must build");
  const nativeRes = await nativeGraph.enumerateWithPostVictimOverlayAsync(overlayQuotes, {
    fundingTokens: [WETH_LOWER],
    maxHops: 6,
    minSpreadBps: 10,
    maxCandidates: 8,
    requireOverlayEdge: true,
    requirePassiveEdge: false,
  });
  assert.equal(nativeRes.usedFrozenClosure, true, "Must execute via native Rust FrozenClosure");
  const nativeHopSet = new Set(nativeRes.candidates.map((c) => c.edgeIds.length));
  assert(nativeHopSet.has(2), `Native Rust FrozenClosure must keep 2-hop cycle, got hops=${[...nativeHopSet]}`);
  assert(nativeHopSet.has(3), `Native Rust FrozenClosure must keep 3-hop cycle, got hops=${[...nativeHopSet]}`);

  // (B) R3a seat reservation (`maxCycles = 3`) guarantees seats for both 2-hop and 3-hop short cycles!
  const r3aSelected = selectShortProtectedR3aCycles(nativeRes.candidates, 3);
  assert.equal(r3aSelected.length, 3);
  const r3aHops = r3aSelected.map((c) => c.edgeIds.length);
  assert(r3aHops.includes(2), `R3a selection must include 2-hop short cycle, got ${r3aHops}`);
  assert(r3aHops.includes(3), `R3a selection must include 3-hop short cycle, got ${r3aHops}`);
  assert(r3aHops.some((h) => h >= 4), `R3a selection must leave 1 seat for top deep cycle, got ${r3aHops}`);

  // (C) Joint-DFS fallback (without FrozenClosure) + JS hop-bucketed finalizer
  const rawSession = loadNativeJointSession();
  if (rawSession) {
    const jointOnlySession: NativeJointGraphSession = {
      resetAndEnumerate: rawSession.resetAndEnumerate.bind(rawSession),
      updateAndEnumerate: rawSession.updateAndEnumerate.bind(rawSession),
      enumerateWithOverlay: rawSession.enumerateWithOverlay.bind(rawSession),
    };
    const jsGraph = new BackrunOverlayGraph({ sessionFactory: () => jointOnlySession });
    jsGraph.applyPricing(pub);
    jsGraph.ensureStandbySlots(["prop:weth->a"]);
    const jsRes = jsGraph.enumerateWithPostVictimOverlay(overlayQuotes, {
      fundingTokens: [WETH_LOWER],
      maxHops: 6,
      minSpreadBps: 10,
      maxCandidates: 8,
      requireOverlayEdge: true,
    });
    const jsHopSet = new Set(jsRes.candidates.map((c) => c.edgeIds.length));
    assert(jsHopSet.has(2), `Joint-DFS + JS finalizer must keep 2-hop cycle, got hops=${[...jsHopSet]}`);
    assert(jsHopSet.has(3), `Joint-DFS + JS finalizer must keep 3-hop cycle, got hops=${[...jsHopSet]}`);
  }

  // Also test `selectShortProtectedR3aCycles` directly on adversarial spread-sorted input
  const mkCand = (hops: number, spreadBps: number, tag: string): BackrunOverlayCycleCandidate => ({
    startToken: WETH_LOWER,
    edgeIds: Array.from({ length: hops }, (_, k) => `${tag}:${k}`),
    spreadBps,
  });
  const adversarial = [
    mkCand(6, 950, "d1"),
    mkCand(6, 900, "d2"),
    mkCand(5, 850, "d3"),
    mkCand(4, 500, "m4"),
    mkCand(3, 180, "s3"),
    mkCand(2, 120, "s2"),
  ];
  const seats3 = selectShortProtectedR3aCycles(adversarial, 3);
  assert.deepEqual(
    seats3.map((c) => c.edgeIds[0]),
    ["d1:0", "s3:0", "s2:0"],
    "maxCycles=3 must reserve seats for best 2-hop and best 3-hop alongside top deep cycle in spread order",
  );
});

test("Astra P0-1 & P0-2 regressions: Joint-DFS non-hub victim path, 28+ deep FrozenClosure bucket build, and empty-bucket seat rollover preserve 2/3/4-hop cycles", async () => {
  // ── 1) Astra P0-1: Non-hub victim swap (`usedFrozenClosure === false`) with 36 valid 6-hop cycles
  //    all within `maxPrefixDrawdownBps = 500` MUST NOT evict 2-hop, 3-hop, or 4-hop cycles in Rust Joint-DFS! ──
  const xTok = addrN(0xe001);
  const yTok = addrN(0xe002);
  const zTok = addrN(0xe003);
  const jointSpecs: TestEdgeSpec[] = [
    // Base non-hub edge that a victim swap moves to 1.025x
    { edgeId: "victim:x->y", poolAddress: addrN(0xe100), tokenIn: xTok, tokenOut: yTok, quote: { amountIn: E18, amountOut: E18 } },
    // 2-hop completion (`x -> y -> x`, fundingToken = xTok)
    { edgeId: "j2:y->x", poolAddress: addrN(0xe101), tokenIn: yTok, tokenOut: xTok, quote: { amountIn: E18, amountOut: E18 } },
    // 3-hop completion (`WETH -> x -> y -> WETH`)
    { edgeId: "j3:weth->x", poolAddress: addrN(0xe102), tokenIn: WETH_LOWER, tokenOut: xTok, quote: { amountIn: E18, amountOut: E18 } },
    { edgeId: "j3:y->weth", poolAddress: addrN(0xe103), tokenIn: yTok, tokenOut: WETH_LOWER, quote: { amountIn: E18, amountOut: (E18 * 10_020n) / 10_000n } },
    // 4-hop completion (`WETH -> x -> y -> z -> WETH`)
    { edgeId: "j4:y->z", poolAddress: addrN(0xe104), tokenIn: yTok, tokenOut: zTok, quote: { amountIn: E18, amountOut: (E18 * 10_060n) / 10_000n } },
    { edgeId: "j4:z->weth", poolAddress: addrN(0xe105), tokenIn: zTok, tokenOut: WETH_LOWER, quote: { amountIn: E18, amountOut: E18 } },
  ];
  // 36 pool-disjoint 6-hop completions (`WETH -> x -> y -> a_i -> b_i -> c_i -> WETH`, 1.040x..1.058x, zero prefix drawdown!)
  for (let i = 0; i < 36; i++) {
    const a = addrN(0xe200 + i);
    const b = addrN(0xe300 + i);
    const c = addrN(0xe400 + i);
    const outBps = 10_150n + BigInt(i * 5); // * 1.025 victim => ~1.040x..1.058x (well above 2/3/4-hop, zero drawdown)
    jointSpecs.push(
      { edgeId: `j6:${i}:y->a`, poolAddress: addrN(0xe500 + i), tokenIn: yTok, tokenOut: a, quote: { amountIn: E18, amountOut: (E18 * outBps) / 10_000n } },
      { edgeId: `j6:${i}:a->b`, poolAddress: addrN(0xe600 + i), tokenIn: a, tokenOut: b, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: `j6:${i}:b->c`, poolAddress: addrN(0xe700 + i), tokenIn: b, tokenOut: c, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: `j6:${i}:c->weth`, poolAddress: addrN(0xe800 + i), tokenIn: c, tokenOut: WETH_LOWER, quote: { amountIn: E18, amountOut: E18 } },
    );
  }
  const rawJoint = loadNativeJointSession()!;
  const jointOnlyNativeSession: NativeJointGraphSession = {
    resetAndEnumerate: rawJoint.resetAndEnumerate.bind(rawJoint),
    updateAndEnumerate: rawJoint.updateAndEnumerate.bind(rawJoint),
    enumerateWithOverlay: rawJoint.enumerateWithOverlay.bind(rawJoint),
    ...(rawJoint.enumerateWithOverlayAsync
      ? { enumerateWithOverlayAsync: rawJoint.enumerateWithOverlayAsync.bind(rawJoint) }
      : {}),
  };
  const jointGraph = new BackrunOverlayGraph({ sessionFactory: () => jointOnlyNativeSession });
  jointGraph.applyPricing(makePricingPublication(jointSpecs, 26_702_000));
  const jointRes = await jointGraph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "victim:x->y", amountIn: E18, amountOut: (E18 * 10_250n) / 10_000n }],
    {
      fundingTokens: [WETH_LOWER, xTok],
      maxHops: 6,
      minSpreadBps: 10,
      maxPrefixDrawdownBps: 500,
      maxCandidates: 16,
      requireOverlayEdge: true,
    },
  );
  assert.equal(jointRes.usedFrozenClosure, false, "Non-hub victim swap must exercise Joint-DFS path");
  const jointHops = new Set(jointRes.candidates.map((c) => c.edgeIds.length));
  assert(jointHops.has(2), `Joint-DFS must retain 2-hop cycle against 36 6-hop cycles, got ${[...jointHops]}`);
  assert(jointHops.has(3), `Joint-DFS must retain 3-hop cycle against 36 6-hop cycles, got ${[...jointHops]}`);
  assert(jointHops.has(4), `Joint-DFS must retain 4-hop cycle against 36 6-hop cycles, got ${[...jointHops]}`);

  // ── 2) Astra P0-2a: `finalize_bucket` with 28 pool-disjoint 5-hop base paths in `(tokHub -> WETH)`
  //    (> BUCKET_MAX_PATHS = 24) MUST NOT evict 1-hop, 2-hop, or 3-hop base paths at closure build time! ──
  const tokHub = addrN(0xf001);
  const m2a = addrN(0xf002);
  const m3a = addrN(0xf003);
  const m3b = addrN(0xf004);
  const closureBuildSpecs: TestEdgeSpec[] = [
    { edgeId: "prop:weth->hub", poolAddress: addrN(0xf010), tokenIn: WETH_LOWER, tokenOut: tokHub },
    // len=1 base path -> 2-hop cycle
    { edgeId: "cb1:hub->weth", poolAddress: addrN(0xf011), tokenIn: tokHub, tokenOut: WETH_LOWER, quote: { amountIn: E18, amountOut: E18 } },
    // len=2 base path -> 3-hop cycle
    { edgeId: "cb2:hub->m2a", poolAddress: addrN(0xf012), tokenIn: tokHub, tokenOut: m2a, quote: { amountIn: E18, amountOut: (E18 * 10_020n) / 10_000n } },
    { edgeId: "cb2:m2a->weth", poolAddress: addrN(0xf013), tokenIn: m2a, tokenOut: WETH_LOWER, quote: { amountIn: E18, amountOut: E18 } },
    // len=3 base path -> 4-hop cycle
    { edgeId: "cb3:hub->m3a", poolAddress: addrN(0xf014), tokenIn: tokHub, tokenOut: m3a, quote: { amountIn: E18, amountOut: (E18 * 10_040n) / 10_000n } },
    { edgeId: "cb3:m3a->m3b", poolAddress: addrN(0xf015), tokenIn: m3a, tokenOut: m3b, quote: { amountIn: E18, amountOut: E18 } },
    { edgeId: "cb3:m3b->weth", poolAddress: addrN(0xf016), tokenIn: m3b, tokenOut: WETH_LOWER, quote: { amountIn: E18, amountOut: E18 } },
  ];
  for (let i = 0; i < 28; i++) {
    const p1 = addrN(0xf100 + i);
    const p2 = addrN(0xf200 + i);
    const p3 = addrN(0xf300 + i);
    const p4 = addrN(0xf400 + i);
    const gainBps = 10_100n + BigInt(i * 5); // 1.010x..1.0235x (within drawdown, higher than len=1/2/3!)
    closureBuildSpecs.push(
      { edgeId: `cb5:${i}:0`, poolAddress: addrN(0xf500 + i), tokenIn: tokHub, tokenOut: p1, quote: { amountIn: E18, amountOut: (E18 * gainBps) / 10_000n } },
      { edgeId: `cb5:${i}:1`, poolAddress: addrN(0xf600 + i), tokenIn: p1, tokenOut: p2, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: `cb5:${i}:2`, poolAddress: addrN(0xf700 + i), tokenIn: p2, tokenOut: p3, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: `cb5:${i}:3`, poolAddress: addrN(0xf800 + i), tokenIn: p3, tokenOut: p4, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: `cb5:${i}:4`, poolAddress: addrN(0xf900 + i), tokenIn: p4, tokenOut: WETH_LOWER, quote: { amountIn: E18, amountOut: E18 } },
    );
  }
  const cbGraph = new BackrunOverlayGraph();
  cbGraph.applyPricing(makePricingPublication(closureBuildSpecs, 26_703_000));
  cbGraph.ensureStandbySlots(["prop:weth->hub"]);
  cbGraph.buildFrozenClosure();
  const cbRes = await cbGraph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:weth->hub", amountIn: E18, amountOut: (E18 * 10_200n) / 10_000n }],
    {
      fundingTokens: [WETH_LOWER],
      maxHops: 6,
      minSpreadBps: 10,
      maxCandidates: 16,
      requireOverlayEdge: true,
    },
  );
  assert.equal(cbRes.usedFrozenClosure, true);
  const cbHops = new Set(cbRes.candidates.map((c) => c.edgeIds.length));
  assert(cbHops.has(2), `FrozenClosure build must retain 2-hop cycle against 28 5-hop base paths, got ${[...cbHops]}`);
  assert(cbHops.has(3), `FrozenClosure build must retain 3-hop cycle against 28 5-hop base paths, got ${[...cbHops]}`);
  assert(cbHops.has(4), `FrozenClosure build must retain 4-hop cycle against 28 5-hop base paths, got ${[...cbHops]}`);

  // ── 3) Astra P0-2b: Empty-bucket seat rollover: 16 pool-disjoint 2-hop cycles and 0 deeper cycles
  //    MUST return all 16 2-hop cycles (never truncated at ceil(32/4) = 8)! ──
  const rollTok = addrN(0xfa01);
  const rolloverSpecs: TestEdgeSpec[] = [
    { edgeId: "prop:weth->roll", poolAddress: addrN(0xfa10), tokenIn: WETH_LOWER, tokenOut: rollTok },
  ];
  for (let i = 0; i < 16; i++) {
    rolloverSpecs.push({
      edgeId: `roll2:${i}`,
      poolAddress: addrN(0xfa20 + i),
      tokenIn: rollTok,
      tokenOut: WETH_LOWER,
      quote: { amountIn: E18, amountOut: (E18 * (10_000n + BigInt(i))) / 10_000n },
    });
  }
  const rollGraph = new BackrunOverlayGraph();
  rollGraph.applyPricing(makePricingPublication(rolloverSpecs, 26_704_000));
  rollGraph.ensureStandbySlots(["prop:weth->roll"]);
  rollGraph.buildFrozenClosure();
  const rollRes = await rollGraph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:weth->roll", amountIn: E18, amountOut: (E18 * 10_200n) / 10_000n }],
    {
      fundingTokens: [WETH_LOWER],
      maxHops: 6,
      minSpreadBps: 10,
      maxCandidates: 16,
      requireOverlayEdge: true,
    },
  );
  assert.equal(rollRes.usedFrozenClosure, true);
  assert.equal(rollRes.candidates.length, 16, `Empty-bucket rollover must emit all 16 2-hop cycles, got ${rollRes.candidates.length}`);
});

// =============================================================================
// EVM Bytecode Helpers for 选法 A (① + ②) Real Osaka EVM Execution
// =============================================================================

function buildMockErc20WithWithdrawHex(): string {
  const code: number[] = [];
  const labels = new Map<string, number>();
  const fixups: Array<{ pos: number; label: string }> = [];
  const emit = (...bs: number[]) => code.push(...bs);
  const push1 = (v: number) => emit(0x60, v & 0xff);
  const push4 = (v: number) =>
    emit(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const jmpTo = (lbl: string, cond: boolean) => {
    emit(0x61, 0, 0);
    fixups.push({ pos: code.length - 2, label: lbl });
    emit(cond ? 0x57 : 0x56);
  };
  const mark = (lbl: string) => {
    labels.set(lbl, code.length);
    emit(0x5b);
  };
  const balSlotTop = () => {
    emit(0x5f, 0x52);
    push1(0x00);
    push1(0x20);
    emit(0x52);
    push1(0x40);
    emit(0x5f, 0x20);
  };
  const allowSlot = () => {
    emit(0x5f, 0x52);
    push1(0x01);
    push1(0x20);
    emit(0x52);
    push1(0x40);
    emit(0x5f, 0x20);
    push1(0x20);
    emit(0x52);
    emit(0x5f, 0x52);
    push1(0x40);
    emit(0x5f, 0x20);
  };

  emit(0x36, 0x15);
  jmpTo("deposit", true);
  emit(0x5f, 0x35);
  push1(224);
  emit(0x1c);
  emit(0x80);
  push4(0x70a08231);
  emit(0x14);
  jmpTo("balanceOf", true);
  emit(0x80);
  push4(0xa9059cbb);
  emit(0x14);
  jmpTo("transfer", true);
  emit(0x80);
  push4(0x095ea7b3);
  emit(0x14);
  jmpTo("approve", true);
  emit(0x80);
  push4(0xdd62ed3e);
  emit(0x14);
  jmpTo("allowance", true);
  emit(0x80);
  push4(0x23b872dd);
  emit(0x14);
  jmpTo("transferFrom", true);
  emit(0x80);
  push4(0x2e1a7d4d);
  emit(0x14);
  jmpTo("withdraw", true);
  emit(0x80);
  push4(0xd0e30db0);
  emit(0x14);
  jmpTo("depositPop", true);
  emit(0x5f, 0x5f, 0xfd);

  mark("depositPop");
  emit(0x50);
  mark("deposit");
  emit(0x33);
  balSlotTop();
  emit(0x80, 0x54, 0x34, 0x01, 0x90, 0x55, 0x00);

  mark("balanceOf");
  emit(0x50);
  push1(0x04);
  emit(0x35);
  balSlotTop();
  emit(0x54, 0x5f, 0x52);
  push1(0x20);
  emit(0x5f, 0xf3);

  mark("transfer");
  emit(0x50);
  push1(0x24);
  emit(0x35);
  emit(0x33);
  balSlotTop();
  emit(0x80, 0x54);
  emit(0x82, 0x81, 0x10);
  jmpTo("rev", true);
  emit(0x82, 0x90, 0x03, 0x90, 0x55);
  push1(0x04);
  emit(0x35);
  balSlotTop();
  emit(0x80, 0x54, 0x91, 0x90, 0x91, 0x01, 0x90, 0x55);
  push1(0x01);
  emit(0x5f, 0x52);
  push1(0x20);
  emit(0x5f, 0xf3);

  mark("approve");
  emit(0x50);
  push1(0x04);
  emit(0x35);
  emit(0x33);
  allowSlot();
  push1(0x24);
  emit(0x35, 0x90, 0x55);
  push1(0x01);
  emit(0x5f, 0x52);
  push1(0x20);
  emit(0x5f, 0xf3);

  mark("allowance");
  emit(0x50);
  push1(0x24);
  emit(0x35);
  push1(0x04);
  emit(0x35);
  allowSlot();
  emit(0x54, 0x5f, 0x52);
  push1(0x20);
  emit(0x5f, 0xf3);

  mark("transferFrom");
  emit(0x50);
  push1(0x44);
  emit(0x35);
  emit(0x33);
  push1(0x04);
  emit(0x35);
  allowSlot();
  emit(0x80, 0x54);
  emit(0x80, 0x19);
  jmpTo("checkAllow", true);
  emit(0x50, 0x50);
  jmpTo("doTf", false);
  mark("checkAllow");
  emit(0x82, 0x81, 0x10);
  jmpTo("rev", true);
  emit(0x82, 0x90, 0x03, 0x90, 0x55);
  mark("doTf");
  push1(0x04);
  emit(0x35);
  balSlotTop();
  emit(0x80, 0x54);
  emit(0x82, 0x81, 0x10);
  jmpTo("rev", true);
  emit(0x82, 0x90, 0x03, 0x90, 0x55);
  push1(0x24);
  emit(0x35);
  balSlotTop();
  emit(0x80, 0x54, 0x91, 0x90, 0x91, 0x01, 0x90, 0x55);
  push1(0x01);
  emit(0x5f, 0x52);
  push1(0x20);
  emit(0x5f, 0xf3);

  mark("withdraw");
  emit(0x50);
  push1(0x04);
  emit(0x35); // [wad]
  emit(0x33);
  balSlotTop(); // [wad, slot]
  emit(0x80, 0x54); // [wad, slot, bal]
  emit(0x82, 0x81, 0x10);
  jmpTo("rev", true);
  emit(0x82, 0x90, 0x03, 0x90, 0x55); // [wad]
  emit(0x5f, 0x5f, 0x5f, 0x5f, 0x84, 0x33, 0x5a, 0xf1, 0x15);
  jmpTo("rev", true);
  emit(0x50, 0x00);

  mark("rev");
  emit(0x5f, 0x5f, 0xfd);

  for (const f of fixups) {
    const dest = labels.get(f.label)!;
    code[f.pos] = (dest >>> 8) & 0xff;
    code[f.pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(code).toString("hex");
}

function buildMockMorphoHex(): string {
  const code: number[] = [];
  const labels = new Map<string, number>();
  const fixups: Array<{ pos: number; label: string }> = [];
  const emit = (...bs: number[]) => code.push(...bs);
  const push1 = (v: number) => emit(0x60, v & 0xff);
  const push4 = (v: number) =>
    emit(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const jmpTo = (lbl: string, cond: boolean) => {
    emit(0x61, 0, 0);
    fixups.push({ pos: code.length - 2, label: lbl });
    emit(cond ? 0x57 : 0x56);
  };
  const mark = (lbl: string) => {
    labels.set(lbl, code.length);
    emit(0x5b);
  };

  push4(0xa9059cbb);
  push1(224);
  emit(0x1b, 0x5f, 0x52);
  emit(0x33);
  push1(0x04);
  emit(0x52);
  push1(0x24);
  emit(0x35);
  push1(0x24);
  emit(0x52);
  push1(0x20);
  emit(0x5f);
  push1(0x44);
  emit(0x5f, 0x5f);
  push1(0x04);
  emit(0x35, 0x5a, 0xf1);
  emit(0x15);
  jmpTo("rev", true);

  push4(0x31f57072);
  push1(224);
  emit(0x1b);
  push1(0x80);
  emit(0x52);
  push1(0x24);
  emit(0x35);
  push1(0x84);
  emit(0x52);
  push1(0x40);
  push1(0xa4);
  emit(0x52);
  push1(0x64);
  emit(0x35);
  emit(0x80);
  push1(0xc4);
  emit(0x52);
  emit(0x80);
  push1(0x84);
  push1(0xe4);
  emit(0x37);
  push1(31);
  emit(0x01);
  push1(31);
  emit(0x19, 0x16);
  push1(0x64);
  emit(0x01);
  emit(0x5f, 0x5f, 0x91);
  push1(0x80);
  emit(0x5f, 0x33, 0x5a, 0xf1);
  emit(0x15);
  jmpTo("rev", true);

  push4(0x23b872dd);
  push1(224);
  emit(0x1b, 0x5f, 0x52);
  emit(0x33);
  push1(0x04);
  emit(0x52);
  emit(0x30);
  push1(0x24);
  emit(0x52);
  push1(0x24);
  emit(0x35);
  push1(0x44);
  emit(0x52);
  push1(0x20);
  emit(0x5f);
  push1(0x64);
  emit(0x5f, 0x5f);
  push1(0x04);
  emit(0x35, 0x5a, 0xf1);
  emit(0x15);
  jmpTo("rev", true);
  emit(0x00);

  mark("rev");
  emit(0x5f, 0x5f, 0xfd);
  for (const f of fixups) {
    const dest = labels.get(f.label)!;
    code[f.pos] = (dest >>> 8) & 0xff;
    code[f.pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(code).toString("hex");
}

/**
 * Push-Swap Pool (`swap(address tokenIn, uint256 amountIn, address tokenOut, address recipient) returns (uint256)` 0x5a837efd):
 *   slot 0 = numerator, slot 1 = tracked tokenIn balance, slot 3 = denominator (defaults to 1_000_000 when 0).
 *   Supporting arbitrary `slot 3` denominator allows exact 6-decimal USDC -> 18-decimal WETH pricing!
 */
function buildMockPrioPoolHex(): string {
  const code: number[] = [];
  const labels = new Map<string, number>();
  const fixups: Array<{ pos: number; label: string }> = [];
  const emit = (...bs: number[]) => code.push(...bs);
  const push1 = (v: number) => emit(0x60, v & 0xff);
  const push3 = (v: number) => emit(0x62, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const push4 = (v: number) =>
    emit(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const jmpTo = (lbl: string, cond: boolean) => {
    emit(0x61, 0, 0);
    fixups.push({ pos: code.length - 2, label: lbl });
    emit(cond ? 0x57 : 0x56);
  };
  const mark = (lbl: string) => {
    labels.set(lbl, code.length);
    emit(0x5b);
  };

  // Verify tokenIn(@4).balanceOf(this) >= sload(1) + amountIn(@36)
  push4(0x70a08231);
  push1(224);
  emit(0x1b, 0x5f, 0x52);
  emit(0x30);
  push1(0x04);
  emit(0x52);
  push1(0x20);
  emit(0x5f);
  push1(0x24);
  emit(0x5f);
  push1(0x04);
  emit(0x35, 0x5a, 0xfa);
  emit(0x15);
  jmpTo("rev", true);
  emit(0x5f, 0x51); // [curBal]
  push1(0x01);
  emit(0x54);
  push1(0x24);
  emit(0x35, 0x01); // [curBal, tracked + amountIn]
  emit(0x81, 0x10);
  jmpTo("rev", true);
  push1(0x01);
  emit(0x55);

  // denom = sload(3); if denom == 0 -> 1_000_000
  push1(0x03);
  emit(0x54);
  emit(0x80);
  jmpTo("haveDenom", true);
  emit(0x50);
  push3(1_000_000);
  mark("haveDenom"); // [denom]
  // num = amountIn(@36) * sload(0)
  emit(0x5f, 0x54);
  push1(0x24);
  emit(0x35, 0x02); // [denom, amountIn * sload(0)]
  emit(0x04); // [outAmt = (amountIn * sload(0)) / denom]
  emit(0x80, 0x15);
  jmpTo("rev", true);
  emit(0x80);
  push1(0x60);
  emit(0x52);

  // tokenOut(@68).transfer(recipient(@100), outAmt)
  push4(0xa9059cbb);
  push1(224);
  emit(0x1b, 0x5f, 0x52);
  push1(0x64);
  emit(0x35);
  push1(0x04);
  emit(0x52);
  push1(0x24);
  emit(0x52);
  push1(0x20);
  emit(0x5f);
  push1(0x44);
  emit(0x5f, 0x5f);
  push1(0x44);
  emit(0x35, 0x5a, 0xf1);
  emit(0x15);
  jmpTo("rev", true);

  push1(0x20);
  push1(0x60);
  emit(0xf3);
  mark("rev");
  emit(0x5f, 0x5f, 0xfd);
  for (const f of fixups) {
    const dest = labels.get(f.label)!;
    code[f.pos] = (dest >>> 8) & 0xff;
    code[f.pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(code).toString("hex");
}

function buildMockUniV3PoolHex(): string {
  const code: number[] = [];
  const labels = new Map<string, number>();
  const fixups: Array<{ pos: number; label: string }> = [];
  const emit = (...bs: number[]) => code.push(...bs);
  const push1 = (v: number) => emit(0x60, v & 0xff);
  const push3 = (v: number) => emit(0x62, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const push4 = (v: number) =>
    emit(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const jmpTo = (lbl: string, cond: boolean) => {
    emit(0x61, 0, 0);
    fixups.push({ pos: code.length - 2, label: lbl });
    emit(cond ? 0x57 : 0x56);
  };
  const mark = (lbl: string) => {
    labels.set(lbl, code.length);
    emit(0x5b);
  };

  push1(0x44);
  emit(0x35);
  emit(0x80, 0x15);
  jmpTo("rev", true);
  push3(1_000_000);
  push1(0x02);
  emit(0x54);
  push1(0x44);
  emit(0x35, 0x02, 0x04);
  emit(0x80, 0x15);
  jmpTo("rev", true);

  push4(0x70a08231);
  push1(224);
  emit(0x1b, 0x5f, 0x52);
  emit(0x30);
  push1(0x04);
  emit(0x52);
  push1(0x20);
  emit(0x5f);
  push1(0x24);
  emit(0x5f);
  push1(0x01);
  emit(0x54, 0x5a, 0xfa);
  emit(0x15);
  jmpTo("rev", true);
  emit(0x5f, 0x51);

  push4(0xa9059cbb);
  push1(224);
  emit(0x1b, 0x5f, 0x52);
  push1(0x04);
  emit(0x35);
  push1(0x04);
  emit(0x52);
  emit(0x81);
  push1(0x24);
  emit(0x52);
  push1(0x20);
  emit(0x5f);
  push1(0x44);
  emit(0x5f, 0x5f, 0x5f, 0x54, 0x5a, 0xf1);
  emit(0x15);
  jmpTo("rev", true);

  push4(0xfa461e33);
  push1(224);
  emit(0x1b);
  push1(0x80);
  emit(0x52);
  emit(0x81, 0x5f, 0x03);
  push1(0x84);
  emit(0x52);
  emit(0x82);
  push1(0xa4);
  emit(0x52);
  push1(0x60);
  push1(0xc4);
  emit(0x52);
  push1(0xa4);
  emit(0x35);
  emit(0x80);
  push1(0xe4);
  emit(0x52);
  emit(0x80);
  push1(0xc4);
  emit(0x61, 0x01, 0x04, 0x37);
  push1(31);
  emit(0x01);
  push1(31);
  emit(0x19, 0x16);
  push1(0x84);
  emit(0x01);
  emit(0x5f, 0x5f, 0x91);
  push1(0x80);
  emit(0x5f, 0x33, 0x5a, 0xf1);
  emit(0x15);
  jmpTo("rev", true);

  push4(0x70a08231);
  push1(224);
  emit(0x1b, 0x5f, 0x52);
  emit(0x30);
  push1(0x04);
  emit(0x52);
  push1(0x20);
  emit(0x5f);
  push1(0x24);
  emit(0x5f);
  push1(0x01);
  emit(0x54, 0x5a, 0xfa);
  emit(0x15);
  jmpTo("rev", true);
  emit(0x5f, 0x51);
  emit(0x81, 0x84, 0x01);
  emit(0x90, 0x10);
  jmpTo("rev", true);

  emit(0x50);
  emit(0x5f, 0x03, 0x5f, 0x52);
  push1(0x20);
  emit(0x52);
  push1(0x40);
  emit(0x5f, 0xf3);

  mark("rev");
  emit(0x5f, 0x5f, 0xfd);
  for (const f of fixups) {
    const dest = labels.get(f.label)!;
    code[f.pos] = (dest >>> 8) & 0xff;
    code[f.pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(code).toString("hex");
}

function buildFamilyStylePrioProgram(
  tokenIn: string,
  tokenOut: string,
  pool: string,
  executor: string,
  forceDeltaBalOnly = false,
): string {
  const erc20 = new ethers.Interface([
    "function balanceOf(address) view returns (uint256)",
    "function transfer(address,uint256) returns (bool)",
  ]);
  const prio = new ethers.Interface([
    "function swap(address tokenIn, uint256 amountIn, address tokenOut, address recipient) returns (uint256)",
  ]);
  const balData = erc20.encodeFunctionData("balanceOf", [executor]);
  if (forceDeltaBalOnly) {
    // Void-style balance-delta capture (`returnCapture.mode === "delta_bal"` -> `cycleUsesDynBaseSlot = true`)
    const p = new RuntimeAmountProgram()
      .constant(14, 0n)
      .constant(15, 1n)
      .math("sub", 1, 0, 15)
      .call(tokenOut, balData, { static: true })
      .load(1, 0)
      .call(tokenIn, erc20.encodeFunctionData("transfer", [pool, 0n]), { patches: [{ offset: 36, reg: 0 }] })
      .call(pool, prio.encodeFunctionData("swap", [tokenIn, 0n, tokenOut, executor]), {
        patches: [{ offset: 36, reg: 0 }],
      })
      .call(tokenOut, balData, { static: true })
      .load(3, 0)
      .math("sub", 0, 3, 1)
      .math("sub", 1, 0, 15);
    return ethers.hexlify(p.bytes());
  }
  const p = new RuntimeAmountProgram()
    .constant(14, 0n)
    .constant(15, 1n)
    .math("sub", 1, 0, 15)
    .call(tokenOut, balData, { static: true })
    .load(1, 0)
    .call(tokenIn, erc20.encodeFunctionData("transfer", [pool, 0n]), { patches: [{ offset: 36, reg: 0 }] })
    .call(pool, prio.encodeFunctionData("swap", [tokenIn, 0n, tokenOut, executor]), {
      patches: [{ offset: 36, reg: 0 }],
    })
    .load(2, 0)
    .math("sub", 3, 2, 15)
    .call(tokenOut, balData, { static: true })
    .load(3, 0)
    .math("sub", 4, 3, 1)
    .math("sub", 1, 4, 15)
    .equal(4, 2);
  return ethers.hexlify(p.bytes());
}

function buildFamilyStyleUniV3Program(tokenIn: string, pool: string, executor: string): string {
  const erc20 = new ethers.Interface(["function transfer(address,uint256) returns (bool)"]);
  const univ3 = new ethers.Interface([
    "function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes data) returns (int256 amount0, int256 amount1)",
  ]);
  const maxSqrtMinus1 = 1461446703485210103287273052203988822378723970341n;
  const inner = new RuntimeAmountProgram()
    .constant(14, 0n)
    .constant(15, 1n)
    .calldata(1, 0)
    .constant(2, 224n)
    .math("shr", 1, 1, 2)
    .constant(2, 0xfa461e33n)
    .equal(1, 2)
    .constant(1, 0n)
    .calldata(2, 36)
    .math("sub", 3, 2, 15)
    .math("sub", 3, 1, 2)
    .calldata(1, 4)
    .constant(3, ethers.MaxUint256)
    .math("sub", 1, 3, 1)
    .math("add", 1, 1, 15)
    .math("sub", 3, 1, 15)
    .call(tokenIn, erc20.encodeFunctionData("transfer", [pool, 0n]), { patches: [{ offset: 36, reg: 2 }] });

  const innerBytes = inner.bytes();
  const seedValueInInner = 1 + 34 + 34 + 5 + 34 + 5 + 34 + 3 + 2;
  const cbScript = concatBytes(
    Uint8Array.of(0x0e),
    new Uint8Array(32),
    Uint8Array.of(
      (innerBytes.length >>> 16) & 0xff,
      (innerBytes.length >>> 8) & 0xff,
      innerBytes.length & 0xff,
    ),
    innerBytes,
  );
  const swapData = univ3.encodeFunctionData("swap", [executor, false, 0n, maxSqrtMinus1, cbScript]);
  const outer = new RuntimeAmountProgram()
    .constant(14, 0n)
    .constant(15, 1n)
    .math("sub", 1, 0, 15)
    .constant(1, (1n << 255n) - 1n)
    .math("sub", 2, 1, 0)
    .call(pool, swapData, {
      callback: { incomingOffset: 132, outgoingOffset: 196 },
      patches: [
        { offset: 68, reg: 0 },
        { offset: 196 + 1, reg: 0 },
        { offset: 196 + 36 + seedValueInInner, reg: 0 },
      ],
    })
    .load(1, 32)
    .load(2, 0)
    .math("sub", 3, 0, 1)
    .constant(1, 1n << 255n)
    .math("sub", 3, 2, 1);
  return ethers.hexlify(outer.bytes());
}

// =============================================================================
// 2. 选法 A ①: WETH-Priority Rotation (0 Extra Gas When Cycle Traverses WETH)
// =============================================================================

test("选法 A ①: resolveCycleFlashRotations prioritizes WETH start/end ahead of non-WETH Hop-0 Flash-Swap on WETH cycles, while preserving Hop-0 Flash-Swap priority on pure non-WETH cycles", () => {
  const executor = "0x00000000000000000000000000000000b07c0de5";
  const owner = "0x1111111111111111111111111111111111111111";
  const v5Code = loadBotVmV5RuntimeCode(owner).code;
  const MID = addrN(0xd001);
  const pWethToUsdc = addrN(0xd101);
  const pUsdcToMid = addrN(0xd102);
  const pMidToWeth = addrN(0xd103);
  const pWbtcToUsdc = addrN(0xd104);
  const pMidToWbtc = addrN(0xd105);

  const mkShadow = (id: string, pool: string, tokenIn: string, tokenOut: string) => ({
    edgeId: id,
    instanceKey: pool,
    resources: [pool],
    tokenIn,
    tokenOut,
    adapterId: "test",
    leavesStandingPosition: false,
  });

  const shadows = new Map([
    ["e:weth->usdc", mkShadow("e:weth->usdc", pWethToUsdc, WETH_LOWER, USDC_LOWER)],
    ["e:usdc->mid", mkShadow("e:usdc->mid", pUsdcToMid, USDC_LOWER, MID)],
    ["e:mid->weth", mkShadow("e:mid->weth", pMidToWeth, MID, WETH_LOWER)],
    ["e:wbtc->usdc", mkShadow("e:wbtc->usdc", pWbtcToUsdc, WBTC_LOWER, USDC_LOWER)],
    ["e:mid->wbtc", mkShadow("e:mid->wbtc", pMidToWbtc, MID, WBTC_LOWER)],
  ]);

  const edgeMap = new Map<string, TokenEdge>();
  for (const [id, s] of shadows) {
    edgeMap.set(
      id,
      makeTokenEdge({
        edgeId: id,
        poolAddress: s.instanceKey,
        tokenIn: s.tokenIn,
        tokenOut: s.tokenOut,
        quote: { amountIn: E18, amountOut: E18 },
      }),
    );
  }

  const progByEdge = new Map<string, string>([
    // WETH -> USDC is a non-flash-swap push pool (Morpho required), whereas USDC -> MID IS UniV3 Hop-0 Flash-Swap capable!
    ["e:weth->usdc", buildFamilyStylePrioProgram(WETH, USDC, pWethToUsdc, executor)],
    ["e:usdc->mid", buildFamilyStyleUniV3Program(USDC, pUsdcToMid, executor)],
    ["e:mid->weth", buildFamilyStylePrioProgram(MID, WETH, pMidToWeth, executor)],
    ["e:wbtc->usdc", buildFamilyStylePrioProgram(WBTC, USDC, pWbtcToUsdc, executor)],
    ["e:mid->wbtc", buildFamilyStylePrioProgram(MID, WBTC, pMidToWbtc, executor)],
  ]);

  const compiler = new BackrunRouteCompilerImpl({
    graph: {
      getEdge: (id: string) => shadows.get(id),
      getQuote: () => ({ amountIn: 1_000_000n, amountOut: 1_000_000n }),
      getPublicQuote: () => undefined,
      valueTokenInWeth: (tok: string, amt: bigint) => {
        const low = tok.toLowerCase();
        if (low === WETH_LOWER) return amt;
        if (low === USDC_LOWER) return (amt * E18) / 2_000_000_000n; // 2000 USDC / WETH
        if (low === WBTC_LOWER) return amt * 20n * 10n ** 10n; // 20 WETH / WBTC (8 dec)
        return null;
      },
      wethToTokenAmount: (tok: string, weth: bigint) => {
        const low = tok.toLowerCase();
        if (low === WETH_LOWER) return weth;
        if (low === USDC_LOWER) return (weth * 2_000_000_000n) / E18;
        if (low === WBTC_LOWER) return weth / (20n * 10n ** 10n);
        return null;
      },
    } as any,
    getFundingSession: () =>
      ({
        fundingLiquidityView: () => ({
          borrowable: (tok: string) => (tok.toLowerCase() === MID ? 0n : 100n * E18),
        }),
        fundingChoices: (tok: string) =>
          tok.toLowerCase() === MID
            ? []
            : [{ actionAdapterId: "morpho-flash", fundingId: `morpho:${tok}`, maxBorrow: 100n * E18 }],
        buildFundingRoot: (req: {
          asset: string;
          amount: bigint;
          children: readonly ResolvedPlan["root"][];
        }): ResolvedPlan["root"] => ({
          adapterId: "morpho-flash",
          target: MORPHO,
          tokenIn: req.asset,
          tokenOut: req.asset,
          amount: req.amount,
          params: {},
          children: [...req.children],
        }),
      }) as any,
    getLegSession: (edge: TokenEdge) =>
      ({
        compileExecutionLeg: () => ({
          actionAdapterId: "test",
          program: progByEdge.get(edge.canonicalEdgeId!)!,
        }),
      }) as any,
    tokenEdgeById: edgeMap,
    executorAddress: executor,
    ownerAddress: owner,
    executorRuntimeCode: v5Code,
    supportedFundingTokens: [WETH_LOWER, USDC_LOWER, WBTC_LOWER],
  });

  // Case A: Cycle contains WETH (`USDC -> MID -> WETH -> USDC`) -> rotates WETH to Hop 0 (0 tail-swap gas, native WETH!)
  const wethCycleRots = compiler.resolveCycleFlashRotations(
    ["e:usdc->mid", "e:mid->weth", "e:weth->usdc"],
    3,
  );
  assert.equal(wethCycleRots.length, 2);
  assert.equal(
    wethCycleRots[0]!.flashToken.toLowerCase(),
    WETH_LOWER,
    "Cycle containing WETH must rotate WETH to start/end even when USDC leg is Hop-0 Flash-Swap",
  );
  assert.deepEqual(wethCycleRots[0]!.rotatedEdgeIds, ["e:weth->usdc", "e:usdc->mid", "e:mid->weth"]);
  assert.equal(wethCycleRots[1]!.flashToken.toLowerCase(), USDC_LOWER);
  assert.equal(wethCycleRots[1]!.hop0FlashSwapCapable, true);

  // Case B: Pure non-WETH cycle (`WBTC -> USDC -> MID -> WBTC`) -> keeps USDC Hop-0 Flash-Swap ahead of WBTC Morpho
  const nonWethRots = compiler.resolveCycleFlashRotations(
    ["e:wbtc->usdc", "e:usdc->mid", "e:mid->wbtc"],
    3,
  );
  assert.equal(nonWethRots.length, 2);
  assert.equal(nonWethRots[0]!.flashToken.toLowerCase(), USDC_LOWER);
  assert.equal(nonWethRots[0]!.hop0FlashSwapCapable, true);
});

// =============================================================================
// 3. 选法 A ②: Pure Non-WETH Cycle + 1-Hop Profit->WETH Tail + 0x17 On-Chain EVM
// =============================================================================

interface SharedAnvilOsaka {
  readonly rpcUrl: string;
  readonly close: () => Promise<void>;
}

async function spawnAnvilOsaka(): Promise<SharedAnvilOsaka> {
  const child: ChildProcess = spawn("anvil", [
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--accounts",
    "0",
    "--hardfork",
    "osaka",
    "--block-gas-limit",
    "60000000",
  ]);
  const port = await new Promise<number>((resolvePort, rejectPort) => {
    child.once("error", rejectPort);
    child.once("exit", () => rejectPort(new Error("Anvil osaka exited before startup")));
    let out = "";
    child.stdout?.on("data", (buf: Buffer) => {
      out += buf.toString();
      const m = out.match(/Listening on 127\.0\.0\.1:(\d+)/);
      if (m) resolvePort(Number(m[1]));
    });
  });
  const upstreamUrl = `http://127.0.0.1:${port}`;
  const relay = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const ch of req) chunks.push(ch as Buffer);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const payload = JSON.parse(rawBody);
    const upstream = await fetch(upstreamUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: rawBody,
    });
    const body = (await upstream.json()) as any;
    const patchSim = (b: any, p: any) => {
      if (p?.method === "eth_simulateV1" && Array.isArray(b?.result) && b.result[0]) {
        const ov = p.params?.[0]?.blockStateCalls?.[0]?.blockOverrides;
        if (p.params?.[1]?.blockHash) b.result[0].parentHash = p.params[1].blockHash;
        if (ov?.baseFeePerGas) b.result[0].baseFeePerGas = ov.baseFeePerGas;
        if (ov?.gasLimit) b.result[0].gasLimit = ov.gasLimit;
      }
    };
    if (Array.isArray(payload) && Array.isArray(body)) {
      for (let i = 0; i < payload.length; i++) patchSim(body[i], payload[i]);
    } else {
      patchSim(body, payload);
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
  const relayPort = (relay.address() as { port: number }).port;
  return {
    rpcUrl: `http://127.0.0.1:${relayPort}`,
    close: async () => {
      await new Promise<void>((r) => relay.close(() => r()));
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const done = once(child, "exit");
        child.kill("SIGTERM");
        await done;
      }
    },
  };
}

function erc20BalSlot(account: string): string {
  return keccak256(ABI.encode(["address", "uint256"], [account, 0n]));
}

function word32(n: bigint): string {
  return ethers.toBeHex(n, 32);
}

test("选法 A ②: pure stablecoin cycle (Hop-0 Flash-Swap, Morpho, and delta_bal) converts realized profit to WETH in-contract and settles via 0x17 with priorityFee=0, preserving dust and surviving MM price drop", async (t) => {
  const anvil = await spawnAnvilOsaka();
  t.after(async () => {
    await anvil.close();
  });
  const rpc = async (method: string, params: unknown[] = []): Promise<any> => {
    const res = await fetch(anvil.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const json = (await res.json()) as { result?: any; error?: { message?: string } };
    if (json.error) throw new Error(`${method} failed: ${json.error.message}`);
    return json.result;
  };

  const ownerWallet = new ethers.Wallet("0x" + "22".repeat(32));
  const botVmV5Addr = "0x00000000000000000000000000000000b07c0de5";
  const botVmV4Addr = "0x00000000000000000000000000000000b07c0de4";
  const botVmV5Runtime = loadBotVmV5RuntimeCode(ownerWallet.address);
  const botVmV4Runtime = loadBotVmV4RuntimeCode(ownerWallet.address);
  const botVmV5Code = botVmV5Runtime.code;
  const botVmV4Code = botVmV4Runtime.code;
  assert.equal(supportsBotVmV5DynamicSweep(botVmV5Code), true);

  const poolUsdcToUsdtV3 = "0x000000000000000000000000000000000000c101";
  const poolUsdcToUsdtPush = "0x000000000000000000000000000000000000c102";
  const poolUsdtToUsdcPush = "0x000000000000000000000000000000000000c103";
  const poolUsdcToWethTail = "0x000000000000000000000000000000000000c104";

  const erc20Code = buildMockErc20WithWithdrawHex();
  const morphoCode = buildMockMorphoHex();
  const prioPoolCode = buildMockPrioPoolHex();
  const uniV3PoolCode = buildMockUniV3PoolHex();

  await rpc("anvil_setCode", [botVmV5Addr, botVmV5Code]);
  await rpc("anvil_setCode", [botVmV4Addr, botVmV4Code]);
  await rpc("anvil_setCode", [WETH, erc20Code]);
  await rpc("anvil_setCode", [USDC, erc20Code]);
  await rpc("anvil_setCode", [USDT, erc20Code]);
  await rpc("anvil_setCode", [MORPHO, morphoCode]);
  await rpc("anvil_setCode", [poolUsdcToUsdtV3, uniV3PoolCode]);
  await rpc("anvil_setCode", [poolUsdcToUsdtPush, prioPoolCode]);
  await rpc("anvil_setCode", [poolUsdtToUsdcPush, prioPoolCode]);
  await rpc("anvil_setCode", [poolUsdcToWethTail, prioPoolCode]);

  // Wallet only needs tiny ETH for baseFee (0.015 ETH, zero tip padding!)
  const initialOwnerEth = 15_000_000_000_000_000n; // 0.015 ETH
  await rpc("anvil_setBalance", [ownerWallet.address, ethers.toBeHex(initialOwnerEth)]);
  // Back WETH contract with native ETH so `WETH.withdraw()` pays ETH
  await rpc("anvil_setBalance", [WETH, ethers.toBeHex(1_000n * E18)]);
  await rpc("anvil_setCoinbase", [COINBASE]);
  await rpc("anvil_setNextBlockBaseFeePerGas", ["0x3b9aca00"]); // 1 gwei

  // Seed pre-existing dust on BotVM v5 and v4 (`777,777` raw USDC = 0.777777 USDC, `0.05` WETH)
  const dustUsdc = 777_777n;
  const dustWeth = 50_000_000_000_000_000n;
  for (const botAddr of [botVmV5Addr, botVmV4Addr]) {
    await rpc("anvil_setStorageAt", [USDC, erc20BalSlot(botAddr), word32(dustUsdc)]);
    await rpc("anvil_setStorageAt", [WETH, erc20BalSlot(botAddr), word32(dustWeth)]);
  }

  // Seed pool liquidity & rates:
  // 1) UniV3 USDC -> USDT: token0 = USDT (slot 0), token1 = USDC (slot 1), rate = 1.000000 (slot 2 = 1_000_000)
  await rpc("anvil_setStorageAt", [poolUsdcToUsdtV3, word32(0n), word32(BigInt(USDT))]);
  await rpc("anvil_setStorageAt", [poolUsdcToUsdtV3, word32(1n), word32(BigInt(USDC))]);
  await rpc("anvil_setStorageAt", [poolUsdcToUsdtV3, word32(2n), word32(1_000_000n)]);
  await rpc("anvil_setStorageAt", [USDT, erc20BalSlot(poolUsdcToUsdtV3), word32(50_000_000_000_000n)]);

  // 2) Push USDC -> USDT: rate = 1.000000 (slot 0 = 1_000_000, slot 1 = initial USDC bal = 0)
  await rpc("anvil_setStorageAt", [poolUsdcToUsdtPush, word32(0n), word32(1_000_000n)]);
  await rpc("anvil_setStorageAt", [USDT, erc20BalSlot(poolUsdcToUsdtPush), word32(50_000_000_000_000n)]);

  // 3) Push USDT -> USDC: rate = 1.020000 (+2% spread: 10,000 USDC -> 10,200 USDC -> +200 USDC profit!)
  await rpc("anvil_setStorageAt", [poolUsdtToUsdcPush, word32(0n), word32(1_020_000n)]);
  await rpc("anvil_setStorageAt", [USDC, erc20BalSlot(poolUsdtToUsdcPush), word32(50_000_000_000_000n)]);

  // 4) Tail Push USDC -> WETH: 2,000 USDC (2_000_000_000 raw 6-dec) == 1 WETH (10^18 wei)
  //    => outWeth = (inUsdc * 500_000_000_000) / 1_000 = inUsdc * 5e8! (200 USDC = 200_000_000 raw -> 0.1 WETH = 10^17 wei)
  await rpc("anvil_setStorageAt", [poolUsdcToWethTail, word32(0n), word32(500_000_000n)]);
  await rpc("anvil_setStorageAt", [poolUsdcToWethTail, word32(3n), word32(1n)]);
  await rpc("anvil_setStorageAt", [WETH, erc20BalSlot(poolUsdcToWethTail), word32(500n * E18)]);

  // 5) Morpho USDC liquidity
  await rpc("anvil_setStorageAt", [USDC, erc20BalSlot(MORPHO), word32(50_000_000_000_000n)]);

  await rpc("evm_mine", []);
  const baseBlock = await rpc("eth_getBlockByNumber", ["latest", false]);
  const baseBlockNum = Number(BigInt(baseBlock.number));
  const baseBlockHash = baseBlock.hash as string;

  const makeCompiler = (executorAddr: string, executorCode: string, forceDeltaBal = false) => {
    const mkShadow = (id: string, pool: string, tokenIn: string, tokenOut: string) => ({
      edgeId: id,
      instanceKey: pool,
      resources: [pool],
      tokenIn,
      tokenOut,
      adapterId: "test",
      leavesStandingPosition: false,
    });
    const shadows = new Map([
      ["v3:usdc->usdt", mkShadow("v3:usdc->usdt", poolUsdcToUsdtV3, USDC_LOWER, USDT_LOWER)],
      ["push:usdc->usdt", mkShadow("push:usdc->usdt", poolUsdcToUsdtPush, USDC_LOWER, USDT_LOWER)],
      ["push:usdt->usdc", mkShadow("push:usdt->usdc", poolUsdtToUsdcPush, USDT_LOWER, USDC_LOWER)],
      ["tail:usdc->weth", mkShadow("tail:usdc->weth", poolUsdcToWethTail, USDC_LOWER, WETH_LOWER)],
    ]);
    const edgeMap = new Map<string, TokenEdge>();
    for (const [id, s] of shadows) {
      edgeMap.set(
        id,
        makeTokenEdge({
          edgeId: id,
          poolAddress: s.instanceKey,
          tokenIn: s.tokenIn,
          tokenOut: s.tokenOut,
          quote: { amountIn: 1_000_000_000n, amountOut: 1_000_000_000n },
        }),
      );
    }
    const progs = new Map<string, string>([
      ["v3:usdc->usdt", buildFamilyStyleUniV3Program(USDC, poolUsdcToUsdtV3, executorAddr)],
      ["push:usdc->usdt", buildFamilyStylePrioProgram(USDC, USDT, poolUsdcToUsdtPush, executorAddr, forceDeltaBal)],
      ["push:usdt->usdc", buildFamilyStylePrioProgram(USDT, USDC, poolUsdtToUsdcPush, executorAddr, forceDeltaBal)],
      ["tail:usdc->weth", buildFamilyStylePrioProgram(USDC, WETH, poolUsdcToWethTail, executorAddr)],
    ]);

    return new BackrunRouteCompilerImpl({
      graph: {
        getEdge: (id: string) => shadows.get(id),
        getQuote: (id: string) =>
          id === "tail:usdc->weth"
            ? { amountIn: 2_000_000_000n, amountOut: E18 }
            : id === "push:usdt->usdc"
              ? { amountIn: 2_000_000_000n, amountOut: 2_040_000_000n }
              : { amountIn: 2_000_000_000n, amountOut: 2_000_000_000n },
        getPublicQuote: () => undefined,
        getEdgeQualityScore: () => 50,
        valueTokenInWeth: (tok: string, amt: bigint) => {
          const low = tok.toLowerCase();
          if (low === WETH_LOWER) return amt;
          if (low === USDC_LOWER || low === USDT_LOWER) return amt * 500_000_000n;
          return null;
        },
        wethToTokenAmount: (tok: string, weth: bigint) => {
          const low = tok.toLowerCase();
          if (low === WETH_LOWER) return weth;
          if (low === USDC_LOWER || low === USDT_LOWER) return weth / 500_000_000n;
          return null;
        },
      } as any,
      getFundingSession: () =>
        ({
          fundingLiquidityView: () => ({
            borrowable: (tok: string) =>
              tok.toLowerCase() === USDC_LOWER ? 5_000_000_000_000n : 0n,
          }),
          fundingChoices: (tok: string, reqAmt = 0n) =>
            tok.toLowerCase() === USDC_LOWER && reqAmt <= 5_000_000_000_000n
              ? [{ actionAdapterId: "morpho-flash", fundingId: "morpho:usdc", maxBorrow: 5_000_000_000_000n }]
              : [],
          buildFundingRoot: (req: {
            asset: string;
            amount: bigint;
            children: readonly ResolvedPlan["root"][];
          }): ResolvedPlan["root"] => ({
            adapterId: "morpho-flash",
            target: MORPHO,
            tokenIn: req.asset,
            tokenOut: req.asset,
            amount: req.amount,
            params: {},
            children: [
              ...req.children,
              {
                adapterId: "erc20-approve",
                target: req.asset,
                tokenIn: req.asset,
                tokenOut: req.asset,
                amount: ethers.MaxUint256,
                params: { spender: MORPHO, amount: ethers.MaxUint256, minimumAllowance: req.amount },
                children: [],
              },
            ],
          }),
        }) as any,
      getLegSession: (edge: TokenEdge) =>
        ({
          compileExecutionLeg: () => ({
            actionAdapterId: "test",
            program: progs.get(edge.canonicalEdgeId!)!,
          }),
        }) as any,
      tokenEdgeById: edgeMap,
      executorAddress: executorAddr,
      ownerAddress: ownerWallet.address,
      executorRuntimeCode: executorCode,
      supportedFundingTokens: [WETH_LOWER, USDC_LOWER],
    });
  };

  const readErc20Bal = async (token: string, who: string): Promise<bigint> => {
    const data = "0x70a08231" + "000000000000000000000000" + who.toLowerCase().slice(2);
    return BigInt((await rpc("eth_call", [{ to: token, data }, "latest"])) as string);
  };

  // ── Subtest A: Hop-0 UniV3 Flash-Swap Pure Stablecoin Cycle + Tail -> WETH + 0x17 On-Chain ──
  const compilerV5 = makeCompiler(botVmV5Addr, botVmV5Code, false);
  const borrowUsdc = 10_000_000_000n; // 10,000 USDC -> +200 USDC profit -> 0.10 WETH (10^17 wei)!
  const compiledFlashSwap = compilerV5.compileCycleExecution({
    edgeIds: ["v3:usdc->usdt", "push:usdt->usdc"],
    amountInWeth: 5n * E18,
    amountIn: borrowUsdc,
    sourceBlock: baseBlockNum,
    sourceBlockHash: baseBlockHash,
  });
  assert(compiledFlashSwap !== null, "Hop-0 Flash-Swap stablecoin cycle with WETH tail must compile");
  assert.equal(compiledFlashSwap.profitToken.toLowerCase(), WETH_LOWER);
  assert.equal(compiledFlashSwap.tailConversionEdgeId, "tail:usdc->weth");
  assert.equal(compiledFlashSwap.plan.flashAmount, borrowUsdc);
  assert.equal(compiledFlashSwap.plan.profitToken.toLowerCase(), WETH_LOWER);

  const simCtx = {
    source: { number: baseBlockNum, hash: baseBlockHash, generation: 1 },
    header: {
      number: baseBlockNum,
      hash: baseBlockHash,
      parentHash: baseBlock.parentHash as string,
      timestamp: Number(BigInt(baseBlock.timestamp)),
      baseFeePerGas: BigInt(baseBlock.baseFeePerGas),
      gasUsed: BigInt(baseBlock.gasUsed),
      gasLimit: BigInt(baseBlock.gasLimit),
      transactionHashes: [] as string[],
    },
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 30_000,
  };
  const simV5 = new EthSimulateV1Simulator(
    anvil.rpcUrl,
    botVmV5Addr,
    ownerWallet.address,
    undefined,
    true,
    botVmV5Runtime,
    { solverBatchProbe: true, v4DynamicOpcodes: true },
  );
  const simRes = await simV5.simulate(compiledFlashSwap.plan, simCtx);
  assert.equal(simRes.success, true, `simulate failed: ${JSON.stringify(simRes.failure)}`);
  assert.equal(simRes.grossProfit, 100_000_000_000_000_000n, "200 USDC profit must convert to exact 0.10 WETH");

  const expectedInnerGas = getPreRefundInnerGasUsed(simRes) ?? simRes.gasUsed;
  const baseBilledGas = simRes.gasUsed + 25_000n;
  const baseFeeWei = 1_000_000_000n;
  const minNetProfitWei = 1_000_000_000_000n;
  const sweep0x17 = buildDynamicWethSweepCalldata({
    executeCalldataHex: compiledFlashSwap.executeCalldataHex,
    gasBudgetFloorWei: baseBilledGas * baseFeeWei,
    baseBilledGas,
    expectedInnerGas,
    minNetProfitWei,
    shareBps: 9900n,
    grossProfitWeth: simRes.grossProfit,
  });
  assert.equal(sweep0x17.mode, "v5-dynamic-0x17");

  // Also verify production `planExecutionPayment` -> `encodeWethPayment` -> `buildSignedBackrunTx`
  // succeeds with only 0.015 ETH in hot wallet (smaller than 0.099 ETH bribe!) and signs priorityFee = 0!
  const payment = planExecutionPayment({
    profitToken: WETH,
    rawSwapGasUsed: simRes.gasUsed,
    nextBaseFee: baseFeeWei,
    grossProfitWeth: simRes.grossProfit,
    minNetProfitWei,
    bribeBps: 9900n,
    walletBalance: initialOwnerEth,
    preWethBalance: dustWeth,
    executeCalldataHex: compiledFlashSwap.executeCalldataHex,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    dynamicShareSweepSupported: true,
    preferDynamicShareSweep: true,
    preRefundInnerGasUsed: expectedInnerGas,
  });
  assert(
    payment !== null && payment.wethPayment?.dynamicShareSweep !== undefined,
    "must pick v5 0x17 dynamic WETH sweep",
  );
  const encodedPayment = encodeWethPayment(payment.wethPayment, botVmV5Addr, ownerWallet.address);
  assert.equal(encodedPayment.mode, "v5-dynamic-0x17");

  // Sign ONCE with priorityFee = 0 (zero ETH tip padding in hot wallet!)
  const snapId = (await rpc("evm_snapshot", [])) as string;
  const nonce0 = Number(BigInt((await rpc("eth_getTransactionCount", [ownerWallet.address, "latest"])) as string));
  const prodSigned = await buildSignedBackrunTx({
    calldataHex: compiledFlashSwap.executeCalldataHex,
    gasUsed: Number(payment.totalGasUsed),
    bribeWei: payment.coinbaseBidWei,
    ...paymentSigningParams(payment.wethPayment, {
      bribeGasBasis: "measured-gas",
      bribePaymentMode: "coinbase-transfer",
      nativeCoinbaseSweep: true,
      fastV3SweepSupported: true,
      dynamicShareSweepSupported: true,
      preWethBalance: dustWeth,
    }),
    wallet: ownerWallet,
    botvmAddress: botVmV5Addr,
    chainId: 31337,
    nonceOverride: nonce0,
    walletBalanceOverride: initialOwnerEth,
    maxBaseFeePerGas: baseFeeWei,
    profitToken: WETH,
    expectedProfit: simRes.grossProfit,
    expectedProfitEth: simRes.grossProfit,
  });
  assert.equal(prodSigned.sweepMode, "v5-dynamic-0x17");
  assert.equal(prodSigned.fees.priorityFee, 0n, "0x17 settlement must compute priorityFee = 0");
  const rawSignedTx = prodSigned.signedBackrunTx;
  const parsedTx = ethers.Transaction.from(rawSignedTx);
  assert.equal(
    parsedTx.maxPriorityFeePerGas,
    0n,
    "0x17 settlement must sign EIP-1559 tx with maxPriorityFeePerGas = 0",
  );

  // Execute on-chain at baseline quote (+200 USDC -> 0.10 WETH)
  const preCoinbaseEth = BigInt((await rpc("eth_getBalance", [COINBASE, "latest"])) as string);
  const preOwnerEth = BigInt((await rpc("eth_getBalance", [ownerWallet.address, "latest"])) as string);
  await rpc("anvil_setNextBlockBaseFeePerGas", ["0x3b9aca00"]);
  const txHash1 = (await rpc("eth_sendRawTransaction", [rawSignedTx])) as string;
  const receipt1 = await rpc("eth_getTransactionReceipt", [txHash1]);
  assert.equal(receipt1.status, "0x1", "0x17 dynamic WETH sweep tx must succeed with priorityFee=0");

  const postCoinbaseEth1 = BigInt((await rpc("eth_getBalance", [COINBASE, "latest"])) as string);
  const postOwnerEth1 = BigInt((await rpc("eth_getBalance", [ownerWallet.address, "latest"])) as string);
  const bribePaid1 = postCoinbaseEth1 - preCoinbaseEth;
  assert(bribePaid1 > 98_000_000_000_000_000n, `expected ~0.099 ETH bribe, got ${bribePaid1}`);
  assert(postOwnerEth1 > preOwnerEth, "owner net ETH balance must increase after paying baseFee from tiny 0.015 ETH");
  assert.equal(await readErc20Bal(USDC, botVmV5Addr), dustUsdc, "BotVM pre-existing USDC dust must remain untouched");
  assert.equal(await readErc20Bal(WETH, botVmV5Addr), dustWeth, "BotVM pre-existing WETH dust must remain untouched");

  // ── Resilience Test: Revert chain to snapshot, drop MM quote by 40% (+120 USDC -> 0.06 WETH),
  //    broadcast the EXACT SAME SIGNED TX (no re-sign!), and verify 0x17 dynamically adapts! ──
  await rpc("evm_revert", [snapId]);
  const snapId2 = (await rpc("evm_snapshot", [])) as string;
  await rpc("anvil_setCoinbase", [COINBASE]);
  await rpc("anvil_setStorageAt", [poolUsdtToUsdcPush, word32(0n), word32(1_012_000n)]); // +1.2% -> +120 USDC -> 0.06 WETH
  const preCb2 = BigInt((await rpc("eth_getBalance", [COINBASE, "latest"])) as string);
  await rpc("anvil_setNextBlockBaseFeePerGas", ["0x3b9aca00"]);
  const txHash2 = (await rpc("eth_sendRawTransaction", [rawSignedTx])) as string;
  const receipt2 = await rpc("eth_getTransactionReceipt", [txHash2]);
  assert.equal(receipt2.status, "0x1", "Same signed 0x17 tx must STILL succeed after 40% MM profit drop!");
  const bribePaid2 = BigInt((await rpc("eth_getBalance", [COINBASE, "latest"])) as string) - preCb2;
  assert(
    bribePaid2 > 58_000_000_000_000_000n && bribePaid2 < 60_000_000_000_000_000n,
    `expected ~0.059 ETH dynamically scaled bribe after price shift, got ${bribePaid2}`,
  );
  assert.equal(await readErc20Bal(USDC, botVmV5Addr), dustUsdc);
  assert.equal(await readErc20Bal(WETH, botVmV5Addr), dustWeth);

  // And if quote drops below cost (`rate = 1.00001` -> +0.1 USDC = 0.00005 WETH < gasCost), 0x17 cleanly reverts!
  await rpc("evm_revert", [snapId2]);
  const snapId3 = (await rpc("evm_snapshot", [])) as string;
  await rpc("anvil_setStorageAt", [poolUsdtToUsdcPush, word32(0n), word32(1_000_010n)]);
  const revertCall = await rpc("eth_call", [
    { from: ownerWallet.address, to: botVmV5Addr, data: sweep0x17.calldataHex, gasPrice: "0x3b9aca00" },
    "latest",
  ]).then(
    () => false,
    () => true,
  );
  assert.equal(revertCall, true, "0x17 must revert when dynamic WETH output falls below gasCost + minNetProfit");
  await rpc("evm_revert", [snapId3]);

  // ── Subtest B: Morpho Flashloan Cycle + Batch Parametric Template + SolverBatchProbe Parity ──
  const batchAmounts = [
    { amountInWeth: 1n * E18, amountIn: 2_000_000_000n },
    { amountInWeth: 4n * E18, amountIn: 8_000_000_000n },
    { amountInWeth: 8n * E18, amountIn: 16_000_000_000n },
  ];
  const batchCompiled = compilerV5.compileCycleExecutionBatch({
    edgeIds: ["push:usdc->usdt", "push:usdt->usdc"],
    amounts: batchAmounts,
    sourceBlock: baseBlockNum,
    sourceBlockHash: baseBlockHash,
  });
  assert.equal(batchCompiled.length, 3);
  for (const item of batchCompiled) {
    assert.equal(item.profitToken.toLowerCase(), WETH_LOWER);
    assert.equal(item.tailConversionEdgeId, "tail:usdc->weth");
    const single = compilerV5.compileCycleExecution({
      edgeIds: ["push:usdc->usdt", "push:usdt->usdc"],
      amountInWeth: item.amountInWeth,
      amountIn: item.amountIn,
      alreadyRotated: true,
      knownMaxFlashAmount: item.maxFlashAmount,
      sourceBlock: baseBlockNum + 1, // distinct block hash forces uncached compile comparison
      sourceBlockHash: "0x" + "ee".repeat(32),
    });
    assert(single !== null);
    assert.equal(item.executeCalldataHex, single.executeCalldataHex, "Parametric template batch must match uncached compile byte-for-byte");
  }

  const probeResults = await simV5.simulateParametricCycles(
    [
      {
        profitToken: WETH,
        maxAmountIn: 20_000_000_000n,
        fineCount: 4,
        coarsePlans: batchCompiled.map((b) => b.plan),
        coarseMetaByAmount: new Map(batchCompiled.map((b) => [b.amountIn, { amountIn: b.amountIn }])),
        materializePlanAtAmount: (amtUsdc: bigint) => {
          const c = compilerV5.compileCycleExecution({
            edgeIds: ["push:usdc->usdt", "push:usdt->usdc"],
            amountInWeth: amtUsdc * 500_000_000n,
            amountIn: amtUsdc,
            alreadyRotated: true,
            knownMaxFlashAmount: 20_000_000_000n,
            sourceBlock: baseBlockNum,
            sourceBlockHash: baseBlockHash,
          })!;
          return { plan: c.plan, meta: { amountIn: amtUsdc } };
        },
      },
    ],
    simCtx,
  );
  assert.equal(probeResults.length, 1);
  assert.equal(probeResults[0]!.bestResult.success, true, `SolverBatchProbe failed: ${JSON.stringify(probeResults[0]!.bestResult.failure)}`);
  const bestProbeAmt = probeResults[0]!.bestAmount;
  assert(bestProbeAmt > 16_000_000_000n && bestProbeAmt <= 20_000_000_000n, `expected fine expansion > 16k USDC, got ${bestProbeAmt}`);
  const expectedUsdcGain = (bestProbeAmt * 1_020_000n) / 1_000_000n - bestProbeAmt;
  assert.equal(
    probeResults[0]!.bestResult.grossProfit,
    expectedUsdcGain * 500_000_000n,
    "SolverBatchProbe fine probe must convert exact realized USDC profit to WETH",
  );

  // ── Subtest C: `delta_bal` (`cycleUsesDynBaseSlot = true`) Isolated Register-Frame + execSubscript Fallback ──
  const compilerDeltaBal = makeCompiler(botVmV5Addr, botVmV5Code, true);
  const compiledDeltaBal = compilerDeltaBal.compileCycleExecution({
    edgeIds: ["push:usdc->usdt", "push:usdt->usdc"],
    amountInWeth: 5n * E18,
    amountIn: borrowUsdc,
    sourceBlock: baseBlockNum,
    sourceBlockHash: baseBlockHash,
  });
  assert(compiledDeltaBal !== null, "delta_bal cycle with WETH tail must compile via execSubscript isolation");
  const deltaBalSim = await simV5.simulate(compiledDeltaBal.plan, simCtx);
  assert.equal(deltaBalSim.success, true, `delta_bal + WETH tail simulation failed: ${JSON.stringify(deltaBalSim.failure)}`);
  assert.equal(deltaBalSim.grossProfit, 100_000_000_000_000_000n);

  // ── Subtest D: Backward compatibility with currently deployed BotVM v4 (`0x10` native coinbase sweep) ──
  const compilerV4 = makeCompiler(botVmV4Addr, botVmV4Code, false);
  const compiledV4 = compilerV4.compileCycleExecution({
    edgeIds: ["v3:usdc->usdt", "push:usdt->usdc"],
    amountInWeth: 5n * E18,
    amountIn: borrowUsdc,
    sourceBlock: baseBlockNum,
    sourceBlockHash: baseBlockHash,
  });
  assert(compiledV4 !== null);
  assert.equal(compiledV4.profitToken.toLowerCase(), WETH_LOWER);
  const sweepV4 = buildNativeCoinbaseSweepCalldata({
    executeCalldataHex: compiledV4.executeCalldataHex,
    grossProfitWeth: 100_000_000_000_000_000n,
    bribeWei: 90_000_000_000_000_000n,
  });
  const v4CallOut = await rpc("eth_call", [
    { from: ownerWallet.address, to: botVmV4Addr, data: sweepV4.calldataHex },
    "latest",
  ]);
  assert.equal(v4CallOut, "0x");
});
