import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { ADDR } from "../../shared/constants/addresses.js";
import type { EffectiveMidRow } from "../blockscan-effective-mid.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import {
  BackrunOverlayGraph,
  type NativeAsyncOverlayResult,
  type NativeJointGraphSession,
} from "../backrun/backrun-overlay-graph.js";
import {
  RUST_ENUMERATOR_API_VERSION,
  RUST_ENUMERATOR_BINARY,
  verifyRustEnumerationArtifact,
} from "../detector/blockscan-rust-artifact.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";

const E18 = 10n ** 18n;
const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";

const addrN = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;
const bpsOut = (bps: number, base = E18): bigint => (base * BigInt(10_000 + bps)) / 10_000n;

interface TestEdgeSpec {
  readonly edgeId: string;
  readonly poolAddress: string;
  readonly instanceKey?: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly adapterId?: string;
  readonly slotKind?: "swap" | "lend" | "protocol";
  readonly protocolAction?: Parameters<typeof deriveEdgeTaxonomy>[1];
  readonly stateResourceKey?: string;
  readonly resources?: readonly string[];
  readonly quote?: { readonly amountIn: bigint; readonly amountOut: bigint };
}

function makeTokenEdge(spec: TestEdgeSpec): TokenEdge {
  const slotKind = spec.slotKind ?? "swap";
  const protocolAction = spec.protocolAction ?? (slotKind === "protocol" ? "redeem" : undefined);
  return {
    adapterId: spec.adapterId ?? "test:swap",
    target: spec.poolAddress.toLowerCase(),
    instanceKey: spec.instanceKey ?? spec.poolAddress.toLowerCase(),
    tokenIn: spec.tokenIn.toLowerCase(),
    tokenOut: spec.tokenOut.toLowerCase(),
    canonicalEdgeId: spec.edgeId,
    slotKind,
    ...(protocolAction ? { protocolAction } : {}),
    ...(spec.stateResourceKey ? { stateResourceKey: spec.stateResourceKey } : {}),
    ...(spec.resources ? { stateResourceKeys: spec.resources } : {}),
    ...deriveEdgeTaxonomy(slotKind, protocolAction),
  } as unknown as TokenEdge;
}

function makePricingPublication(
  specs: readonly TestEdgeSpec[],
  opts: { readonly block?: number; readonly hash?: string; readonly generation?: number; readonly edges?: readonly TokenEdge[] } = {},
): BlockScanStateSnapshot {
  const edges = opts.edges ?? Object.freeze(specs.map(makeTokenEdge));
  const block = opts.block ?? 26_700_000;
  const hash = opts.hash ?? `0x${block.toString(16).padStart(64, "0")}`;
  const generation = opts.generation ?? 1;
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
      instanceKey: (edge as { instanceKey?: string }).instanceKey ?? edge.target.toLowerCase(),
      tokenIn: edge.tokenIn,
      tokenOut: edge.tokenOut,
    } as EffectiveMidRow);
  });
  return {
    graph: { edges },
    sourceBlock: block,
    sourceBlockHash: hash,
    generation,
    effectiveMids: {
      source: { number: block, hash, generation },
      reference: "default",
      referenceWethInput: 1n,
      complete: true,
      wallMs: 0,
      rows,
    },
  } as unknown as BlockScanStateSnapshot;
}

function probeNativeClosureSupport(): { readonly supported: boolean; readonly reason?: string } {
  try {
    verifyRustEnumerationArtifact();
    const req = createRequire(import.meta.url);
    const addon = req(RUST_ENUMERATOR_BINARY) as {
      apiVersion(): number;
      JointGraphSession?: new () => NativeJointGraphSession;
    };
    if (addon.apiVersion() !== RUST_ENUMERATOR_API_VERSION || typeof addon.JointGraphSession !== "function") {
      return { supported: false, reason: "incompatible Rust enumerator native addon" };
    }
    const probe = new addon.JointGraphSession();
    if (
      typeof probe.buildFrozenClosure !== "function" ||
      typeof probe.enumerateWithFrozenClosure !== "function"
    ) {
      return {
        supported: false,
        reason: "native addon does not yet expose FrozenClosure N-API bindings (run npm run build:enumerator after lib.rs wiring)",
      };
    }
    return { supported: true };
  } catch (err) {
    return {
      supported: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

const NATIVE_CLOSURE = probeNativeClosureSupport();

// =============================================================================
// Part 1: TypeScript Wiring, Dynamic Hub Registration, Fallback & Contract Tests
// (Always execute, even prior to native `.node` rebuild!)
// =============================================================================

test("TS contract: dynamic PropAMM hub-token registration supports >8 arbitrary tokens without hardcoding", () => {
  const recordedBuildHubs: number[][] = [];
  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => ({}),
    buildFrozenClosure: (hubTokens) => {
      recordedBuildHubs.push([...hubTokens]);
      return { baseRevision: 1, hubCount: hubTokens.length, bucketCount: hubTokens.length * 2, totalPaths: 42, buildMs: 0.4 };
    },
    enumerateWithFrozenClosure: () => ({}),
  };

  const customTokens = Array.from({ length: 15 }, (_, i) => addrN(0x7000 + i));
  const specs: TestEdgeSpec[] = [];
  // Connect WETH <-> each custom token with a base edge + a dormant PropAMM standby edge
  for (let i = 0; i < customTokens.length; i++) {
    const tok = customTokens[i]!;
    specs.push({
      edgeId: `base:weth->t${i}`,
      poolAddress: addrN(0x8100 + i),
      tokenIn: WETH,
      tokenOut: tok,
      quote: { amountIn: E18, amountOut: E18 },
    });
    specs.push({
      edgeId: `base:t${i}->weth`,
      poolAddress: addrN(0x8200 + i),
      tokenIn: tok,
      tokenOut: WETH,
      quote: { amountIn: E18, amountOut: E18 },
    });
    specs.push({
      edgeId: `prop:t${i}->weth`,
      poolAddress: addrN(0x8300 + i),
      tokenIn: tok,
      tokenOut: WETH,
    });
  }

  const graph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
  graph.applyPricing(makePricingPublication(specs));
  assert.equal(graph.supportsNativeFrozenClosure, true);

  // Dynamically register all 15 PropAMM standby edges -> every endpoint must enter dynamic hub set H
  const allocated = graph.ensureStandbySlots(customTokens.map((_, i) => `prop:t${i}->weth`));
  assert.equal(allocated, 15);
  const hubs = graph.getClosureHubTokens();
  assert.equal(hubs.length, 16, "dynamic hub set H must contain WETH + all 15 custom tokens (never capped at 8)");
  for (const tok of customTokens) {
    assert.ok(hubs.includes(tok), `missing dynamic hub token ${tok}`);
  }

  const stats = graph.buildFrozenClosure();
  assert.ok(stats);
  assert.equal(stats.hubCount, 16);
  assert.equal(recordedBuildHubs.length, 1);
  assert.equal(recordedBuildHubs[0]!.length, 16);

  // Explicit token registration also works dynamically
  const extraTok = addrN(0x9999);
  assert.equal(graph.registerClosureHubTokens([extraTok, extraTok.toUpperCase(), "not-an-address"]), 1);
  assert.ok(graph.getClosureHubTokens().includes(extraTok));
});

test("TS contract: graceful fallback to enumerateWithOverlay[Async] and JS getClosureCorePools when native closure symbols are absent", async () => {
  let syncOverlayCalls = 0;
  let asyncOverlayCalls = 0;

  const legacySession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: (_input, onCycle) => {
      syncOverlayCalls++;
      onCycle([0, 2], 103n, 100n);
      return {};
    },
    enumerateWithOverlayAsync: async (): Promise<NativeAsyncOverlayResult> => {
      asyncOverlayCalls++;
      return { stats: {}, cycles: [{ indices: [0, 2], num: 103n, den: 100n }] };
    },
  };

  const poolBaseA = addrN(0x1101);
  const poolBaseB = addrN(0x1102);
  const poolProp = addrN(0x1103);
  const specs: TestEdgeSpec[] = [
    { edgeId: "base:weth->usdc", poolAddress: poolBaseA, tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: 3000n * E18 } },
    { edgeId: "base:usdc->weth", poolAddress: poolBaseB, tokenIn: USDC, tokenOut: WETH, quote: { amountIn: 3000n * E18, amountOut: bpsOut(-5) } },
    { edgeId: "prop:usdc->weth", poolAddress: poolProp, tokenIn: USDC, tokenOut: WETH },
  ];

  const graph = new BackrunOverlayGraph({ sessionFactory: () => legacySession });
  graph.applyPricing(makePricingPublication(specs));
  graph.ensureStandbySlots(["prop:usdc->weth"]);
  assert.equal(graph.supportsNativeFrozenClosure, false);
  assert.equal(graph.buildFrozenClosure(), undefined);
  assert.equal(await graph.buildFrozenClosureAsync(), undefined);

  // Both sync and async must fall back cleanly to legacy enumerateWithOverlay[Async]
  const resSync = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], useFrozenClosure: true },
  );
  assert.equal(syncOverlayCalls, 1);
  assert.equal(resSync.usedFrozenClosure, false);
  assert.equal(resSync.candidates.length, 1);
  assert.deepEqual(resSync.candidates[0]!.edgeIds, ["base:weth->usdc", "prop:usdc->weth"]);

  const resAsync = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH] },
  );
  assert.equal(asyncOverlayCalls, 1);
  assert.equal(resAsync.usedFrozenClosure, false);
  assert.equal(resAsync.candidates.length, 1);

  // JS fallback for getClosureCorePools must return deduplicated lowercase Ethereum base-pool addresses
  const corePools = graph.getClosureCorePools(80);
  assert.deepEqual([...corePools].sort(), [poolBaseA, poolBaseB].sort());
});

test("TS contract: closure fast-path skips JS signal seeding, caches per base revision, packs roles/disabled slots, and respects fallback envelope", async () => {
  let buildAsyncCalls = 0;
  let closureSyncCalls = 0;
  let closureAsyncCalls = 0;
  let dfsAsyncCalls = 0;
  const capturedClosureInputs: Record<string, unknown>[] = [];

  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => ({}),
    enumerateWithOverlayAsync: async () => {
      dfsAsyncCalls++;
      return { stats: {}, cycles: [] };
    },
    buildFrozenClosure: (hubs) => ({
      baseRevision: 1,
      hubCount: hubs.length,
      bucketCount: 2,
      totalPaths: 4,
      buildMs: 0.2,
    }),
    buildFrozenClosureAsync: async (hubs) => {
      buildAsyncCalls++;
      return {
        baseRevision: 1,
        hubCount: hubs.length,
        bucketCount: 2,
        totalPaths: 4,
        buildMs: 0.2,
      };
    },
    getClosureCorePools: () => Uint32Array.of(0, 1, 2),
    enumerateWithFrozenClosure: (input, onCycle) => {
      closureSyncCalls++;
      capturedClosureInputs.push(input);
      onCycle([0, 3], 104n, 100n);
      return {};
    },
    enumerateWithFrozenClosureAsync: async (input) => {
      closureAsyncCalls++;
      capturedClosureInputs.push(input);
      return { stats: {}, cycles: [{ indices: [0, 3], num: 104n, den: 100n }] };
    },
  };

  const SHITCOIN = addrN(0xdead1);
  const POOL_BASE_WU = addrN(0x2001);
  const POOL_BASE_UW = addrN(0x2002);
  const POOL_SHIT = addrN(0x2003);
  const POOL_PROP = addrN(0x2004);
  const POOL_PASSIVE = addrN(0x2005);

  const specs: TestEdgeSpec[] = [
    { edgeId: "base:weth->usdc", poolAddress: POOL_BASE_WU, tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: 3000n * E18 } },
    { edgeId: "base:usdc->weth", poolAddress: POOL_BASE_UW, tokenIn: USDC, tokenOut: WETH, quote: { amountIn: 3000n * E18, amountOut: bpsOut(-5) } },
    { edgeId: "base:weth->shit", poolAddress: POOL_SHIT, tokenIn: WETH, tokenOut: SHITCOIN, quote: { amountIn: E18, amountOut: E18 } },
    { edgeId: "base:shit->weth", poolAddress: POOL_SHIT, tokenIn: SHITCOIN, tokenOut: WETH, quote: { amountIn: E18, amountOut: bpsOut(-10) } },
    { edgeId: "prop:usdc->weth", poolAddress: POOL_PROP, tokenIn: USDC, tokenOut: WETH },
    { edgeId: "passive:weth->usdc", poolAddress: POOL_PASSIVE, tokenIn: WETH, tokenOut: USDC },
  ];
  const edges = Object.freeze(specs.map(makeTokenEdge));
  const graph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
  graph.applyPricing(makePricingPublication(specs, { block: 100, generation: 1, edges }));
  graph.ensureStandbySlots(["prop:usdc->weth", "passive:weth->usdc"]);

  // 1. Prewarm builds frozen closure upfront off-thread
  await graph.prewarmEndpointSignals(2);
  assert.equal(buildAsyncCalls, 1);

  // 2. Async PropAMM evaluation hits closure fast-path WITHOUT rebuilding closure again (cached!)
  //    and WITHOUT JS signal seeding (signalBuys.length === 0)!
  const res1 = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    {
      fundingTokens: [WETH],
      passiveOverlayQuotes: [{ edgeId: "passive:weth->usdc", amountIn: E18, amountOut: 3050n * E18 }],
      requirePassiveEdge: false,
      disabledOverlayEdgeIds: ["base:usdc->weth"],
    },
  );
  assert.equal(buildAsyncCalls, 1, "cached closure must be reused on same base revision");
  assert.equal(closureAsyncCalls, 1);
  assert.equal(res1.usedFrozenClosure, true);
  assert.equal(res1.signalPairs, 0, "closure fast-path skips JS signal seeding");
  assert.equal(res1.endpointSignalPairs, 0);

  // Verify packed payload contains: 2 positive overlays (role 1 & role 2) + 1 disabled slot (hasValue=0)
  const packed = capturedClosureInputs[0]!;
  assert.equal((packed.signalBuys as Uint32Array).length, 0);
  assert.equal((packed.signalSells as Uint32Array).length, 0);
  const hasValue = packed.hasValue as Uint8Array;
  const roleMask = packed.overlayRoleMask as Uint8Array;
  assert.equal(hasValue.length, 3);
  assert.deepEqual([...hasValue], [1, 1, 0]);
  assert.deepEqual([...roleMask], [1, 2, 0]);
  assert.equal(packed.requiredRoleMask, 1);
  assert.equal(packed.fundingEmpty, false);

  // 3. Base-graph pricing delta invalidates TS closure cache -> next async eval rebuilds once!
  const updatedSpecs = specs.map((s) =>
    s.edgeId === "base:weth->usdc" ? { ...s, quote: { amountIn: E18, amountOut: 3010n * E18 } } : s,
  );
  const deltaRes = graph.applyPricing(makePricingPublication(updatedSpecs, { block: 101, generation: 2, edges }));
  assert.equal(deltaRes.mode, "delta");
  await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH] },
  );
  assert.equal(buildAsyncCalls, 2, "base-graph delta must invalidate cached closure and trigger 1 rebuild");

  // 4. Sync path dispatches to enumerateWithFrozenClosure
  const resSync = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH] },
  );
  assert.equal(closureSyncCalls, 1);
  assert.equal(resSync.usedFrozenClosure, true);

  // 5. Closure envelope fallback tests:
  // (a) explicit useFrozenClosure: false forces DFS
  const forcedDfs = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], useFrozenClosure: false },
  );
  assert.equal(forcedDfs.usedFrozenClosure, false);

  // (b) maxHops > 6 (or endpointSignalsPerToken === 0) falls back to DFS
  const deepHops = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], maxHops: 7 },
  );
  assert.equal(deepHops.usedFrozenClosure, false);
  const noEndpointSignals = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], endpointSignalsPerToken: 0 },
  );
  assert.equal(noEndpointSignals.usedFrozenClosure, false);

  // (c) requireOverlayEdge: false falls back to DFS
  const noOverlayReq = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], requireOverlayEdge: false },
  );
  assert.equal(noOverlayReq.usedFrozenClosure, false);

  // (d) unregistered long-tail shitcoin token NOT in H falls back to DFS without polluting H
  const shitRes = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "base:shit->weth", amountIn: E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH] },
  );
  assert.equal(shitRes.usedFrozenClosure, false);
  assert.ok(!graph.getClosureHubTokens().includes(SHITCOIN), "unregistered token must not pollute dynamic hub set H");
  assert.ok(dfsAsyncCalls >= 4);
});

test("TS contract: getClosureCorePools maps native pool IDs back to deduplicated Ethereum pool addresses (including Curve LP split)", () => {
  const POOL_CURVE = addrN(0x3001);
  const POOL_V3 = addrN(0x3002);
  const POOL_V4_PM = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const LP_TOK = addrN(0x3999);

  // Mock returns pool IDs 0, 1, 2, 3 (where 0 & 1 are Curve #lp-mint / #lp-burn on the SAME POOL_CURVE!)
  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => ({}),
    buildFrozenClosure: (hubs) => ({ baseRevision: 1, hubCount: hubs.length, bucketCount: 2, totalPaths: 4, buildMs: 0.1 }),
    getClosureCorePools: (limit = 80) => Uint32Array.from([0, 1, 2, 3].slice(0, limit)),
    enumerateWithFrozenClosure: () => ({}),
  };

  const specs: TestEdgeSpec[] = [
    // Curve multi-coin mint + burn -> refined into POOL_CURVE#lp-mint (poolId 0) and POOL_CURVE#lp-burn (poolId 1)
    { edgeId: "crv:mint:weth", poolAddress: POOL_CURVE, adapterId: "crv:add", tokenIn: WETH, tokenOut: LP_TOK, quote: { amountIn: E18, amountOut: E18 } },
    { edgeId: "crv:mint:usdc", poolAddress: POOL_CURVE, adapterId: "crv:add", tokenIn: USDC, tokenOut: LP_TOK, quote: { amountIn: E18, amountOut: E18 } },
    { edgeId: "crv:burn:usdc", poolAddress: POOL_CURVE, adapterId: "crv:rem", tokenIn: LP_TOK, tokenOut: USDC, quote: { amountIn: E18, amountOut: E18 } },
    { edgeId: "crv:burn:weth", poolAddress: POOL_CURVE, adapterId: "crv:rem", tokenIn: LP_TOK, tokenOut: WETH, quote: { amountIn: E18, amountOut: E18 } },
    // UniV3 pool
    { edgeId: "v3:weth->usdc", poolAddress: POOL_V3, tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: E18 } },
    // UniV4-style keyed resource
    {
      edgeId: "v4:usdc->weth",
      poolAddress: POOL_V4_PM,
      instanceKey: `univ4:${POOL_V4_PM}:0x${"ab".repeat(32)}`,
      resources: [`univ4:${POOL_V4_PM}:0x${"ab".repeat(32)}`],
      tokenIn: USDC,
      tokenOut: WETH,
      quote: { amountIn: E18, amountOut: E18 },
    },
  ];

  const graph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
  graph.applyPricing(makePricingPublication(specs));
  graph.registerClosureHubTokens([WETH, USDC]);

  const pools = graph.getClosureCorePools(80);
  // POOL_CURVE must appear only ONCE even though #lp-mint and #lp-burn have distinct native poolIds!
  assert.equal(new Set(pools).size, pools.length, "returned pool addresses must be deduplicated");
  assert.deepEqual(pools, [POOL_CURVE, POOL_V3, POOL_V4_PM]);

  // Respects limit parameter
  assert.deepEqual(graph.getClosureCorePools(2), [POOL_CURVE, POOL_V3]);
  assert.deepEqual(graph.getClosureCorePools(0), []);
});

// =============================================================================
// Part 2: Native Rust Frozen Base-Graph Closure Parity & P0-6 Counterexamples
// (Runs live against the compiled Rust addon once `npm run build:enumerator` completes!)
// =============================================================================

function canonicalCycleSet(candidates: readonly { readonly edgeIds: readonly string[]; readonly spreadNum: bigint; readonly spreadDen: bigint }[]): string[] {
  return candidates
    .map((c) => {
      // Normalize ratio by exact cross-product string via GCD reduction for comparison
      const g = gcdBigInt(c.spreadNum, c.spreadDen);
      return `${c.edgeIds.join("->")}@${(c.spreadNum / g).toString()}/${(c.spreadDen / g).toString()}`;
    })
    .sort();
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

test("Native Rust P0-6: per-bucket pool diversity cap prevents bottleneck pool starvation", (t) => {
  if (!NATIVE_CLOSURE.supported) {
    t.skip(NATIVE_CLOSURE.reason);
    return;
  }
  const MID0 = addrN(0x5001);
  const POOL_BOTTLENECK = addrN(0x5100);
  const POOL_BACKUP = addrN(0x5200);
  const specs: TestEdgeSpec[] = [
    // Bottleneck pool P0: WETH -> MID0 (+500 bps), plus 30 distinct MID0 -> USDC pools (+100 bps)
    { edgeId: "p0:weth->mid0", poolAddress: POOL_BOTTLENECK, tokenIn: WETH, tokenOut: MID0, quote: { amountIn: E18, amountOut: bpsOut(500) } },
    // Reference base pricing back to WETH for MID0/USDC valuation marks
    { edgeId: "ref:mid0->weth", poolAddress: addrN(0x50fe), tokenIn: MID0, tokenOut: WETH, quote: { amountIn: E18, amountOut: bpsOut(-100) } },
    { edgeId: "ref:usdc->weth", poolAddress: addrN(0x50ff), tokenIn: USDC, tokenOut: WETH, quote: { amountIn: E18, amountOut: bpsOut(-100) } },
  ];
  for (let i = 1; i <= 30; i++) {
    specs.push({
      edgeId: `mid${i}:mid0->usdc`,
      poolAddress: addrN(0x5100 + i),
      tokenIn: MID0,
      tokenOut: USDC,
      quote: { amountIn: E18, amountOut: bpsOut(100) },
    });
  }
  // Disjoint backup pool WETH -> USDC (lower rate than bottleneck 2-hop, 0 bps)
  specs.push({
    edgeId: "backup:weth->usdc",
    poolAddress: POOL_BACKUP,
    tokenIn: WETH,
    tokenOut: USDC,
    quote: { amountIn: E18, amountOut: E18 },
  });
  // Standby overlay edge USDC -> WETH sharing POOL_BOTTLENECK (collides with all 30 bottleneck paths!)
  specs.push({
    edgeId: "ov_p0:usdc->weth",
    poolAddress: POOL_BOTTLENECK,
    tokenIn: USDC,
    tokenOut: WETH,
  });

  const graph = new BackrunOverlayGraph();
  graph.applyPricing(makePricingPublication(specs));
  graph.ensureStandbySlots(["ov_p0:usdc->weth"]);

  const closureRes = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "ov_p0:usdc->weth", amountIn: E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], minSpreadBps: 5, maxHops: 4, useFrozenClosure: true },
  );
  const dfsRes = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "ov_p0:usdc->weth", amountIn: E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], minSpreadBps: 5, maxHops: 4, useFrozenClosure: false },
  );

  assert.equal(closureRes.usedFrozenClosure, true);
  assert.ok(
    closureRes.candidates.some((c) => c.edgeIds.join(",") === "backup:weth->usdc,ov_p0:usdc->weth"),
    "disjoint backup pool must survive bucket diversity cap and close when overlay collides with bottleneck pool",
  );
  assert.deepEqual(canonicalCycleSet(closureRes.candidates), canonicalCycleSet(dfsRes.candidates));
});

test("Native Rust P0-6: Mode A (1/2/3-hop base), Mode B (direct/chained/bridged dual-PropAMM), and Mode C (pure PropAMM 3/4-hop) full parity", async (t) => {
  if (!NATIVE_CLOSURE.supported) {
    t.skip(NATIVE_CLOSURE.reason);
    return;
  }
  const T_EXTRA = addrN(0x6101);
  const specs: TestEdgeSpec[] = [
    // Base graph forming 1-hop, 2-hop, and 3-hop paths across WETH, USDC, DAI, USDT, WBTC, T_EXTRA
    { edgeId: "b:weth->usdc", poolAddress: addrN(0x6201), tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: bpsOut(-5) } },
    { edgeId: "b:usdc->dai", poolAddress: addrN(0x6202), tokenIn: USDC, tokenOut: DAI, quote: { amountIn: E18, amountOut: bpsOut(-5) } },
    { edgeId: "b:dai->usdt", poolAddress: addrN(0x6203), tokenIn: DAI, tokenOut: USDT, quote: { amountIn: E18, amountOut: bpsOut(-5) } },
    { edgeId: "b:usdt->weth", poolAddress: addrN(0x6204), tokenIn: USDT, tokenOut: WETH, quote: { amountIn: E18, amountOut: bpsOut(-5) } },
    { edgeId: "b:usdc->weth", poolAddress: addrN(0x6205), tokenIn: USDC, tokenOut: WETH, quote: { amountIn: E18, amountOut: bpsOut(-5) } },
    { edgeId: "b:dai->weth", poolAddress: addrN(0x6206), tokenIn: DAI, tokenOut: WETH, quote: { amountIn: E18, amountOut: bpsOut(-5) } },
    { edgeId: "b:weth->t_extra", poolAddress: addrN(0x6207), tokenIn: WETH, tokenOut: T_EXTRA, quote: { amountIn: E18, amountOut: bpsOut(-5) } },
    { edgeId: "b:t_extra->weth", poolAddress: addrN(0x6208), tokenIn: T_EXTRA, tokenOut: WETH, quote: { amountIn: E18, amountOut: bpsOut(-5) } },
    { edgeId: "b:wbtc->weth", poolAddress: addrN(0x6209), tokenIn: WBTC, tokenOut: WETH, quote: { amountIn: E18, amountOut: bpsOut(-5) } },
    { edgeId: "b:weth->wbtc", poolAddress: addrN(0x620a), tokenIn: WETH, tokenOut: WBTC, quote: { amountIn: E18, amountOut: bpsOut(-5) } },
    // Standby PropAMM overlay edges
    { edgeId: "p:usdt->weth", poolAddress: addrN(0x6301), tokenIn: USDT, tokenOut: WETH },
    { edgeId: "p:weth->usdc", poolAddress: addrN(0x6302), tokenIn: WETH, tokenOut: USDC },
    { edgeId: "p:dai->usdt", poolAddress: addrN(0x6303), tokenIn: DAI, tokenOut: USDT },
    { edgeId: "p:usdc->dai", poolAddress: addrN(0x6304), tokenIn: USDC, tokenOut: DAI },
    { edgeId: "p:dai->usdc", poolAddress: addrN(0x6305), tokenIn: DAI, tokenOut: USDC }, // Unfunded 2-cycle with p:usdc->dai!
    { edgeId: "p:usdt->wbtc", poolAddress: addrN(0x6306), tokenIn: USDT, tokenOut: WBTC },
    { edgeId: "p:wbtc->weth", poolAddress: addrN(0x6307), tokenIn: WBTC, tokenOut: WETH },
  ];

  const graph = new BackrunOverlayGraph();
  graph.applyPricing(makePricingPublication(specs));
  graph.ensureStandbySlots([
    "p:usdt->weth",
    "p:weth->usdc",
    "p:dai->usdt",
    "p:usdc->dai",
    "p:dai->usdc",
    "p:usdt->wbtc",
    "p:wbtc->weth",
  ]);
  await graph.prewarmEndpointSignals(8);

  // Mode A (1 overlay + 3-hop base): WETH -> USDC -> DAI -> USDT -(p:usdt->weth)-> WETH
  const modeAClosure = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "p:usdt->weth", amountIn: E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], minSpreadBps: 5, maxHops: 4, maxCandidates: 16, useFrozenClosure: true },
  );
  const modeADfs = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "p:usdt->weth", amountIn: E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], minSpreadBps: 5, maxHops: 4, maxCandidates: 16, useFrozenClosure: false },
  );
  assert.equal(modeAClosure.usedFrozenClosure, true);
  assert.ok(modeAClosure.candidates.some((c) => c.edgeIds.join(",") === "b:weth->usdc,b:usdc->dai,b:dai->usdt,p:usdt->weth"));
  assert.deepEqual(canonicalCycleSet(modeAClosure.candidates), canonicalCycleSet(modeADfs.candidates));

  // Mode B (bridged 4-hop Bucket B active + passive with requirePassiveEdge: true):
  // WETH -(p:weth->usdc active)-> USDC -(b:usdc->dai)-> DAI -(p:dai->usdt passive)-> USDT -(b:usdt->weth)-> WETH
  const modeBClosure = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "p:weth->usdc", amountIn: E18, amountOut: bpsOut(100) }],
    {
      fundingTokens: [WETH],
      passiveOverlayQuotes: [{ edgeId: "p:dai->usdt", amountIn: E18, amountOut: bpsOut(100) }],
      requireOverlayEdge: true,
      requirePassiveEdge: true,
      minSpreadBps: 5,
      maxHops: 4,
      maxCandidates: 16,
      useFrozenClosure: true,
    },
  );
  const modeBDfs = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "p:weth->usdc", amountIn: E18, amountOut: bpsOut(100) }],
    {
      fundingTokens: [WETH],
      passiveOverlayQuotes: [{ edgeId: "p:dai->usdt", amountIn: E18, amountOut: bpsOut(100) }],
      requireOverlayEdge: true,
      requirePassiveEdge: true,
      minSpreadBps: 5,
      maxHops: 4,
      maxCandidates: 16,
      useFrozenClosure: false,
    },
  );
  assert.equal(modeBClosure.usedFrozenClosure, true);
  assert.ok(modeBClosure.candidates.some((c) => c.edgeIds.join(",") === "p:weth->usdc,b:usdc->dai,p:dai->usdt,b:usdt->weth"));
  assert.deepEqual(canonicalCycleSet(modeBClosure.candidates), canonicalCycleSet(modeBDfs.candidates));

  // Mode C (P0-6 pure PropAMM 3-hop & 4-hop cycles + unfunded rejection + disabled base edge masking)
  const modeCClosure = await graph.enumerateWithPostVictimOverlayAsync(
    [
      { edgeId: "p:weth->usdc", amountIn: E18, amountOut: bpsOut(80) },
      { edgeId: "p:usdc->dai", amountIn: E18, amountOut: bpsOut(300) },
      { edgeId: "p:dai->usdc", amountIn: E18, amountOut: bpsOut(300) }, // Unfunded huge spread!
      { edgeId: "p:dai->usdt", amountIn: E18, amountOut: bpsOut(80) },
      { edgeId: "p:usdt->weth", amountIn: E18, amountOut: bpsOut(80) },
    ],
    {
      fundingTokens: [WETH],
      disabledOverlayEdgeIds: ["b:usdc->weth", "b:dai->weth", "b:usdt->weth"],
      minSpreadBps: 5,
      maxHops: 4,
      maxCandidates: 32,
      useFrozenClosure: true,
    },
  );
  assert.equal(modeCClosure.usedFrozenClosure, true);
  // Disabled base edges must never appear
  for (const c of modeCClosure.candidates) {
    assert.ok(!c.edgeIds.includes("b:usdc->weth"));
    assert.ok(!c.edgeIds.includes("b:dai->weth"));
    assert.ok(!c.edgeIds.includes("b:usdt->weth"));
    // Unfunded USDC<->DAI cycle must NOT be emitted when fundingTokens=[WETH]
    assert.ok(
      !(c.edgeIds.length === 2 && c.edgeIds.includes("p:usdc->dai") && c.edgeIds.includes("p:dai->usdc")),
      "unfunded USDC<->DAI cycle must be rejected when fundingTokens=[WETH]",
    );
  }
  // 4-hop pure PropAMM WETH -> USDC -> DAI -> USDT -> WETH must be discovered!
  assert.ok(
    modeCClosure.candidates.some((c) => c.edgeIds.join(",") === "p:weth->usdc,p:usdc->dai,p:dai->usdt,p:usdt->weth"),
    "4-hop pure PropAMM cycle must be found by Mode C",
  );

  // Core counterparty pools export from native closure
  const corePools = graph.getClosureCorePools(80);
  assert.ok(corePools.length > 0, "native getClosureCorePools must return ranked base counterparty pool addresses");
  assert.equal(new Set(corePools).size, corePools.length, "core pools must be deduplicated");
  for (const addr of corePools) {
    assert.match(addr, /^0x[0-9a-f]{40}$/);
  }
});

test("Native Rust P0-6: overridden active overlay edge masks its stale pre-victim base quote and exact BigUint precision holds", (t) => {
  if (!NATIVE_CLOSURE.supported) {
    t.skip(NATIVE_CLOSURE.reason);
    return;
  }
  const huge = 10n ** 60n;
  const specs: TestEdgeSpec[] = [
    // Base edge A was super profitable (+500 bps) pre-victim, then victim worsens it to -200 bps!
    { edgeId: "a:weth->usdc", poolAddress: addrN(0x6401), tokenIn: WETH, tokenOut: USDC, quote: { amountIn: huge, amountOut: (huge * 105n) / 100n } },
    // Base edge B is 1:1
    { edgeId: "b:usdc->weth", poolAddress: addrN(0x6402), tokenIn: USDC, tokenOut: WETH, quote: { amountIn: huge, amountOut: huge } },
  ];
  const graph = new BackrunOverlayGraph();
  graph.applyPricing(makePricingPublication(specs));
  graph.registerClosureHubTokens([WETH, USDC]);

  // Victim worsens A to -200 bps AND updates B to +100 bps (net -100 bps, UNPROFITABLE!).
  // If Mode A for B leaked A's stale pre-victim +500 bps base quote, it would falsely emit [a, b]!
  const worsened = graph.enumerateWithPostVictimOverlay(
    [
      { edgeId: "a:weth->usdc", amountIn: huge, amountOut: (huge * 98n) / 100n },
      { edgeId: "b:usdc->weth", amountIn: huge, amountOut: (huge * 101n) / 100n },
    ],
    { fundingTokens: [WETH], minSpreadBps: 0, maxHops: 4, useFrozenClosure: true },
  );
  assert.equal(worsened.usedFrozenClosure, true);
  assert.equal(worsened.candidates.length, 0, "stale pre-victim base quote of overridden edge A must never leak into Mode A for B");

  // Exact BigUint test: 1 wei above 1.0 on 10^60 scale (lost to IEEE-754 f64!) MUST pass minSpreadBps=0
  const exactPlusOneWei = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "a:weth->usdc", amountIn: huge, amountOut: huge + 1n }],
    { fundingTokens: [WETH], minSpreadBps: 0, maxHops: 4, useFrozenClosure: true },
  );
  assert.equal(exactPlusOneWei.candidates.length, 1, "exact BigUint spread 1 wei above 1.0 must not be rounded away");
  assert.equal(exactPlusOneWei.candidates[0]!.spreadNum, (huge + 1n) * huge);
  assert.equal(exactPlusOneWei.candidates[0]!.spreadDen, huge * huge);

  // Exact equality 1.0 MUST be rejected at minSpreadBps=0 (`n * 10000 > d * 10000` is strict)
  const exactTie = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "a:weth->usdc", amountIn: huge, amountOut: huge }],
    { fundingTokens: [WETH], minSpreadBps: 0, maxHops: 4, useFrozenClosure: true },
  );
  assert.equal(exactTie.candidates.length, 0);
});

test("B-P0-3: updateStandbySlots invalidates closure revision and async slot recycling never emits corrupted edgeIds", async () => {
  const POOL_A = addrN(0x7001);
  const POOL_B = addrN(0x7002);
  const POOL_C = addrN(0x7003);
  const POOL_P = addrN(0x7004);
  let buildClosureCalls = 0;
  let enumClosureCalls = 0;
  let releaseAsyncClosureBuild: (() => void) | undefined;
  let releaseAsyncEnum: (() => void) | undefined;

  // Part 1: `updateStandbySlots` (via `registerStandbyEdgeIds`) MUST bump closureBaseRevision so
  // subsequent enumeration rebuilds the invalidated closure instead of assuming it's still valid!
  {
    const mockSession: NativeJointGraphSession = {
      resetAndEnumerate: () => ({}),
      updateAndEnumerate: () => ({}),
      enumerateWithOverlay: () => ({}),
      buildFrozenClosure: (hubs) => {
        buildClosureCalls++;
        return { baseRevision: buildClosureCalls, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 0.1 };
      },
      enumerateWithFrozenClosure: () => {
        enumClosureCalls++;
        return {};
      },
    };
    const specs: TestEdgeSpec[] = [
      { edgeId: "e:weth->usdc", poolAddress: POOL_A, tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: "e:usdc->weth", poolAddress: POOL_B, tokenIn: USDC, tokenOut: WETH, quote: { amountIn: E18, amountOut: E18 } },
      // Standby-eligible edge without initial quote
      { edgeId: "p:usdc->weth", poolAddress: POOL_P, tokenIn: USDC, tokenOut: WETH },
    ];
    const graph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
    graph.applyPricing(makePricingPublication(specs));
    graph.registerClosureHubTokens([WETH, USDC]);

    graph.enumerateWithPostVictimOverlay(
      [{ edgeId: "e:usdc->weth", amountIn: E18, amountOut: bpsOut(100) }],
      { fundingTokens: [WETH], useFrozenClosure: true },
    );
    assert.equal(buildClosureCalls, 1);

    // Calling ensureStandbySlots calls updateStandbySlots -> updateAndEnumerate (which clears Rust frozen_closure)
    graph.ensureStandbySlots(["p:usdc->weth"]);
    graph.enumerateWithPostVictimOverlay(
      [{ edgeId: "e:usdc->weth", amountIn: E18, amountOut: bpsOut(100) }],
      { fundingTokens: [WETH], useFrozenClosure: true },
    );
    assert.equal(buildClosureCalls, 2, "updateStandbySlots MUST invalidate JS closureBuiltRevision and trigger rebuild");
    assert.equal(enumClosureCalls, 2);
  }

  // Part 2: Mid-await base-graph slot retirement + reuse during BOTH `await ensureClosureReadyAsync`
  // AND `await enumerateWithFrozenClosureAsync` MUST fail closed with 0 corrupted edgeIds!
  {
    let receivedEnumAfterBuild = 0;
    const mockSession: NativeJointGraphSession = {
      resetAndEnumerate: () => ({}),
      updateAndEnumerate: () => ({}),
      enumerateWithOverlay: () => ({}),
      buildFrozenClosureAsync: async (hubs) => {
        await new Promise<void>((r) => {
          releaseAsyncClosureBuild = r;
        });
        return { baseRevision: 1, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 0.1 };
      },
      enumerateWithFrozenClosureAsync: async () => {
        receivedEnumAfterBuild++;
        return { stats: {}, cycles: [{ indices: [0, 1], num: 105n, den: 100n }] };
      },
    };
    const specs1: TestEdgeSpec[] = [
      { edgeId: "a:weth->usdc", poolAddress: POOL_A, tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: "b:usdc->weth", poolAddress: POOL_B, tokenIn: USDC, tokenOut: WETH, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: "c:dai->wbtc", poolAddress: POOL_C, tokenIn: DAI, tokenOut: WBTC },
    ];
    const graph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
    graph.applyPricing(makePricingPublication(specs1, 1));
    graph.registerClosureHubTokens([WETH, USDC]);

    const inFlight = graph.enumerateWithPostVictimOverlayAsync(
      [{ edgeId: "a:weth->usdc", amountIn: E18, amountOut: bpsOut(200) }],
      { fundingTokens: [WETH], useFrozenClosure: true },
    );
    // While suspended in `await ensureClosureReadyAsync`, retire slot 1 (`b:usdc->weth`) and recycle slot 1 for `c:dai->wbtc`!
    graph.applyPricing(
      makePricingPublication(
        [
          { edgeId: "a:weth->usdc", poolAddress: POOL_A, tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: E18 } },
          { edgeId: "b:usdc->weth", poolAddress: POOL_B, tokenIn: USDC, tokenOut: WETH },
          { edgeId: "c:dai->wbtc", poolAddress: POOL_C, tokenIn: DAI, tokenOut: WBTC, quote: { amountIn: E18, amountOut: E18 } },
        ],
        2,
      ),
    );
    releaseAsyncClosureBuild?.();
    const res1 = await inFlight;
    assert.equal(receivedEnumAfterBuild, 0, "mutated base revision during ensureClosureReadyAsync MUST abort before feeding stale slot indices to Rust");
    assert.equal(res1.candidates.length, 0);
  }

  // Part 3: Regular base-graph slot recycled WHILE suspended inside `await enumerateWithFrozenClosureAsync`
  {
    const mockSession: NativeJointGraphSession = {
      resetAndEnumerate: () => ({}),
      updateAndEnumerate: () => ({}),
      enumerateWithOverlay: () => ({}),
      buildFrozenClosureAsync: async (hubs) => ({ baseRevision: 1, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 0.1 }),
      enumerateWithFrozenClosureAsync: async () => {
        await new Promise<void>((r) => {
          releaseAsyncEnum = r;
        });
        // Returns pre-mutation slot path [0, 1] where slot 1 used to be `b:usdc->weth`!
        return { stats: {}, cycles: [{ indices: [0, 1], num: 105n, den: 100n }] };
      },
    };
    const specs: TestEdgeSpec[] = [
      { edgeId: "a:weth->usdc", poolAddress: POOL_A, tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: "b:usdc->weth", poolAddress: POOL_B, tokenIn: USDC, tokenOut: WETH, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: "c:dai->wbtc", poolAddress: POOL_C, tokenIn: DAI, tokenOut: WBTC },
    ];
    const graph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
    graph.applyPricing(makePricingPublication(specs, 1));
    graph.registerClosureHubTokens([WETH, USDC]);
    await graph.buildFrozenClosureAsync({ extraHubTokens: [WETH, USDC] });

    const inFlight = graph.enumerateWithPostVictimOverlayAsync(
      [{ edgeId: "a:weth->usdc", amountIn: E18, amountOut: bpsOut(200) }],
      { fundingTokens: [WETH], useFrozenClosure: true },
    );
    // While Rust worker is running, retire `b:usdc->weth` (slot 1) and recycle slot 1 to `c:dai->wbtc`!
    graph.applyPricing(
      makePricingPublication(
        [
          { edgeId: "a:weth->usdc", poolAddress: POOL_A, tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: E18 } },
          { edgeId: "b:usdc->weth", poolAddress: POOL_B, tokenIn: USDC, tokenOut: WETH },
          { edgeId: "c:dai->wbtc", poolAddress: POOL_C, tokenIn: DAI, tokenOut: WBTC, quote: { amountIn: E18, amountOut: E18 } },
        ],
        2,
      ),
    );
    releaseAsyncEnum?.();
    const res2 = await inFlight;
    assert.equal(res2.candidates.length, 0, "recycled regular base-graph slot during async enum MUST be rejected instead of emitting [a:weth->usdc, c:dai->wbtc]");
  }
});

test("Native 8ff6a565 Lock-Free Regression: resetSlots/updateSlots preserve warm FrozenClosure across mid-block dormant standby allocations, double-buffer applyPricing swaps, and >=80 hubs never truncate to 64", async (t) => {
  if (!NATIVE_CLOSURE.supported) {
    t.skip(NATIVE_CLOSURE.reason);
    return;
  }

  // 1. Verify native addon exposes `resetSlots` and `updateSlots`
  const req = createRequire(import.meta.url);
  const addon = req(RUST_ENUMERATOR_BINARY) as { JointGraphSession: new () => NativeJointGraphSession };
  const probe = new addon.JointGraphSession();
  assert.equal(typeof probe.resetSlots, "function", "native JointGraphSession must expose resetSlots");
  assert.equal(typeof probe.updateSlots, "function", "native JointGraphSession must expose updateSlots");

  // 2. Build an 80-hub (>64, <=96) graph with base pools, stream standby pools, an unslotted mid-block
  //    standby edge on existing hubs, and a zero-log call-target edge excluded from hub auto-registration.
  const hubTokens: string[] = [USDC];
  for (let i = 0; i < 78; i++) {
    hubTokens.push(addrN(0xa100 + i));
  }
  const zeroLogTok = addrN(0xb999);
  const specs: TestEdgeSpec[] = [];
  const streamStandbyIds: string[] = [];

  for (let i = 0; i < hubTokens.length; i++) {
    const tok = hubTokens[i]!;
    specs.push(
      { edgeId: `base:${i}:weth->t`, poolAddress: addrN(0xc000 + i * 2), tokenIn: WETH, tokenOut: tok, quote: { amountIn: E18, amountOut: E18 } },
      { edgeId: `base:${i}:t->weth`, poolAddress: addrN(0xc000 + i * 2 + 1), tokenIn: tok, tokenOut: WETH, quote: { amountIn: E18, amountOut: bpsOut(-10) } },
    );
    const sbId = `stream:${i}:t->weth`;
    streamStandbyIds.push(sbId);
    specs.push({ edgeId: sbId, poolAddress: addrN(0xd000 + i), tokenIn: tok, tokenOut: WETH });
  }

  // Unslotted mid-block edge on already-registered hubs (USDC -> WETH)
  const midBlockStandbyId = "midblock:usdc->weth";
  specs.push({ edgeId: midBlockStandbyId, poolAddress: addrN(0xe001), tokenIn: USDC, tokenOut: WETH });

  // Zero-log edge on long-tail token (2-pool routable via a base pool, excluded with registerClosureHubs: false)
  const zeroLogStandbyId = "zerolog:tok->weth";
  specs.push(
    { edgeId: "zerolog:base:weth->tok", poolAddress: addrN(0xe010), tokenIn: WETH, tokenOut: zeroLogTok, quote: { amountIn: E18, amountOut: E18 } },
    { edgeId: zeroLogStandbyId, poolAddress: addrN(0xe011), tokenIn: zeroLogTok, tokenOut: WETH },
  );

  const sharedEdges = Object.freeze(specs.map(makeTokenEdge));
  const graph = new BackrunOverlayGraph();
  assert.equal(graph.applyPricing(makePricingPublication(specs, { block: 100, generation: 1, edges: sharedEdges })).mode, "initial");
  graph.setDefaultFundingTokens([WETH]);

  // Exclude zero-log standby from hub set, register 79 stream tokens as priority hubs -> 80 hubs total (WETH + 79)
  assert.equal(graph.ensureStandbySlots([zeroLogStandbyId], { registerClosureHubs: false }), 1);
  assert.equal(graph.ensureStandbySlots(streamStandbyIds, { priorityClosureHubs: true }), streamStandbyIds.length);
  assert.equal(graph.getClosureHubTokens().includes(zeroLogTok), false);
  assert.equal(graph.getClosureHubTokens().length, 80);

  const buildStats = await graph.prewarmClosureAsync({ allowProtocolRepeats: true, maxBaseHops: 3 });
  assert.ok(buildStats && buildStats.hubCount >= 80, `expected >=80 hubs in frozen closure, got ${buildStats?.hubCount}`);
  assert.equal(graph.hasReadyClosure(hubTokens, true, 4), true);

  // 3. Mid-block mempool evaluation touches `zeroLogStandbyId` with `{ priorityClosureHubs: false }` AND
  //    allocates a brand-new dormant standby slot for `midBlockStandbyId`:
  //    - `zeroLogTok` MUST remain excluded from `getClosureHubTokens()`
  //    - Warm FrozenClosure MUST remain 100% ready (`hasReadyClosure === true`, `closureFb === false` under strictDeadline!)
  assert.equal(graph.ensureStandbySlots([zeroLogStandbyId, midBlockStandbyId], { priorityClosureHubs: false }), 1);
  assert.equal(graph.getClosureHubTokens().includes(zeroLogTok), false, "mempool ensureStandbySlots({ priorityClosureHubs: false }) must not un-exclude zero-log hubs");
  assert.equal(graph.hasReadyClosure(hubTokens, true, 4), true, "dormant tail standby allocation via updateSlots MUST preserve warm FrozenClosure");

  const midBlockRes = await graph.enumerateWithPostVictimOverlayAsync(
    [
      { edgeId: midBlockStandbyId, amountIn: E18, amountOut: bpsOut(150) },
      { edgeId: streamStandbyIds[78]!, amountIn: E18, amountOut: bpsOut(220) },
    ],
    { fundingTokens: [WETH], maxHops: 4, minSpreadBps: 10, strictDeadline: true, deadlineAtMs: Date.now() + 200 },
  );
  assert.equal(midBlockRes.usedFrozenClosure, true, "strictDeadline State-Stream frame after mid-block ensureStandbySlots must hit FrozenClosure without closureFb=1");
  assert.equal(midBlockRes.closureFallbackNonBlocking, false);
  assert.ok(midBlockRes.candidates.some((c) => c.edgeIds.includes(midBlockStandbyId)));
  assert.ok(midBlockRes.candidates.some((c) => c.edgeIds.includes(streamStandbyIds[78]!)));

  // 4. Double-buffered block transitions (`applyPricing` delta across blocks 101 & 102 without awaiting setImmediate in between)
  //    must swap sessions cleanly and keep all standby slots & updated quotes synchronized on both native sessions.
  const sessionBeforeDelta = (graph as unknown as { session: NativeJointGraphSession }).session;
  const specs101 = specs.map((s) =>
    s.edgeId === "base:78:weth->t" ? { ...s, quote: { amountIn: E18, amountOut: bpsOut(50) } } : s,
  );
  assert.equal(graph.applyPricing(makePricingPublication(specs101, { block: 101, generation: 2, edges: sharedEdges })).mode, "delta");
  const sessionAfter101 = (graph as unknown as { session: NativeJointGraphSession }).session;
  assert.notEqual(sessionAfter101, sessionBeforeDelta, "double-buffered applyPricing delta must swap active native JointGraphSession");

  const specs102 = specs101.map((s) =>
    s.edgeId === "base:0:weth->t" ? { ...s, quote: { amountIn: E18, amountOut: bpsOut(80) } } : s,
  );
  assert.equal(graph.applyPricing(makePricingPublication(specs102, { block: 102, generation: 3, edges: sharedEdges })).mode, "delta");
  const sessionAfter102 = (graph as unknown as { session: NativeJointGraphSession }).session;
  assert.equal(sessionAfter102, sessionBeforeDelta, "second synchronous delta must flush pending staging ops and swap back cleanly");

  await graph.prewarmClosureAsync({ allowProtocolRepeats: true, maxBaseHops: 3 });
  const postSwapRes = await graph.enumerateWithPostVictimOverlayAsync(
    [
      { edgeId: midBlockStandbyId, amountIn: E18, amountOut: bpsOut(100) },
      { edgeId: streamStandbyIds[78]!, amountIn: E18, amountOut: bpsOut(100) },
    ],
    { fundingTokens: [WETH], maxHops: 4, minSpreadBps: 10, strictDeadline: true, deadlineAtMs: Date.now() + 200 },
  );
  assert.equal(postSwapRes.usedFrozenClosure, true);
  assert.equal(postSwapRes.closureFallbackNonBlocking, false);
  // `base:0:weth->t` (+80 bps) + `midblock:usdc->weth` (+100 bps) = ~+180.8 bps
  const usdcCycle = postSwapRes.candidates.find((c) => c.edgeIds.includes(midBlockStandbyId));
  assert.ok(usdcCycle && usdcCycle.spreadBps > 175, `expected updated block-102 base quote + midblock standby slot on swapped session, got ${usdcCycle?.spreadBps}`);
});

export { makePricingPublication as frozenGraphPricing };
