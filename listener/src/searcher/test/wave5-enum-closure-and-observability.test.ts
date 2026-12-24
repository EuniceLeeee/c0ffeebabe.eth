import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import type { EffectiveMidRow } from "../blockscan-effective-mid.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import {
  BackrunOverlayGraph,
  type NativeAsyncOverlayResult,
  type NativeJointGraphSession,
} from "../backrun/backrun-overlay-graph.js";
import type { BackrunBlockHeader } from "../backrun/types.js";
import {
  VictimOverlayEvaluator,
  type BackrunEvaluationReport,
} from "../backrun/victim-evaluator.js";
import { createExecutionCore } from "../execution/execution-core.js";
import {
  DEFAULT_BUILDER_STATE_STREAM_URL,
  type BuilderStateStreamSnapshot,
  type BuilderStateStreamWebSocketLike,
} from "../orderflow/builder-state-stream-source.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import {
  PropAmmBlockQuoteCache,
  createBackrunVictimRuntime,
  type StateStreamSnapshotEvaluationReport,
} from "../runtime/backrun-victim-runtime.js";
import {
  formatStateStreamReportLogLine,
  startBuilderStateStreamTrigger,
} from "../runtime/builder-state-stream-trigger.js";
import { computeStateDiffDigest, type SanitizedStateDiffOverrides } from "../simulator/state-diff-override.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";

const E18 = 10n ** 18n;
const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const EXECUTOR = "0xfF09D458a414F624Ad2B9D6277e8b5f0AcB0d4aB".toLowerCase();
const OWNER = "0x1111111111111111111111111111111111111111";

const addrN = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;
const bpsOut = (bps: number): bigint => (E18 * BigInt(10_000 + bps)) / 10_000n;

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
  opts: {
    readonly block?: number;
    readonly hash?: string;
    readonly generation?: number;
    readonly edges?: readonly TokenEdge[];
  } = {},
): BlockScanStateSnapshot {
  const block = opts.block ?? 26_700_000;
  const generation = opts.generation ?? 1;
  const edges = opts.edges ?? Object.freeze(specs.map(makeTokenEdge));
  const hash = (opts.hash ?? `0x${block.toString(16).padStart(64, "0")}`).toLowerCase();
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

test("Wave 5 P0-4a: strictDeadline cold slow closure (500ms) never stalls live frame, falls back to DFS within 28ms, then hits Frozen Closure in <5ms once warm", async () => {
  let buildClosureCalls = 0;
  let closureAsyncCalls = 0;
  let dfsAsyncCalls = 0;
  let finishSlowBuild!: () => void;
  let slowBuildFinished = false;

  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => ({}),
    enumerateWithOverlayAsync: async (input): Promise<NativeAsyncOverlayResult> => {
      dfsAsyncCalls++;
      // Verify real signal seeding fed into Joint-DFS fallback if explicitly requested
      const sigBuys = input.signalBuys as Uint32Array;
      const sigSells = input.signalSells as Uint32Array;
      assert.ok(sigBuys.length > 0 && sigBuys.length === sigSells.length, "DFS fallback must receive real signal pairs");
      return { stats: {}, cycles: [{ indices: [0, 2], num: 105n, den: 100n }] };
    },
    buildFrozenClosure: (hubs) => {
      buildClosureCalls++;
      return { baseRevision: 1, hubCount: hubs.length, bucketCount: 2, totalPaths: 4, buildMs: 500 };
    },
    buildFrozenClosureAsync: async (hubs) => {
      buildClosureCalls++;
      // Simulate a 500ms cold closure build
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          slowBuildFinished = true;
          resolve();
        }, 500);
        finishSlowBuild = () => {
          clearTimeout(timer);
          slowBuildFinished = true;
          resolve();
        };
      });
      return { baseRevision: 1, hubCount: hubs.length, bucketCount: 2, totalPaths: 4, buildMs: 500 };
    },
    enumerateWithFrozenClosure: () => ({}),
    enumerateWithFrozenClosureAsync: async (): Promise<NativeAsyncOverlayResult> => {
      closureAsyncCalls++;
      return { stats: {}, cycles: [{ indices: [0, 2], num: 105n, den: 100n }] };
    },
  };

  const specs: TestEdgeSpec[] = [
    { edgeId: "base:weth->usdc", poolAddress: addrN(0x9001), tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: 3000n * E18 } },
    { edgeId: "base:usdc->weth", poolAddress: addrN(0x9002), tokenIn: USDC, tokenOut: WETH, quote: { amountIn: 3000n * E18, amountOut: bpsOut(-5) } },
    { edgeId: "prop:usdc->weth", poolAddress: addrN(0x9003), tokenIn: USDC, tokenOut: WETH },
  ];
  const graph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
  graph.applyPricing(makePricingPublication(specs));
  graph.ensureStandbySlots(["prop:usdc->weth"]);

  assert.equal(graph.hasReadyClosure([WETH, USDC], true, 4), false, "closure must start cold");

  // Frame 1: strictDeadline = true (28ms budget) while closure is cold/slow (500ms).
  // Must NOT stall 500ms AND must NOT fall back to legacy non-lossless DFS: bounds the
  // in-flight closure build wait strictly by deadlineAtMs while warming closure for Frame 2.
  const deadline1 = Date.now() + 28;
  const t1 = performance.now();
  const res1 = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], maxHops: 4, strictDeadline: true, deadlineAtMs: deadline1 },
  );
  const wall1 = performance.now() - t1;

  assert.ok(wall1 < 150, `Frame 1 must stay bounded by 28ms strict deadline without waiting 500ms (got ${wall1.toFixed(1)}ms)`);
  assert.equal(slowBuildFinished, false, "background 500ms closure build must still be in flight");
  assert.equal(buildClosureCalls, 1, "single deduplicated closure build must have been triggered");
  assert.equal(dfsAsyncCalls, 0, "must NEVER fall back to legacy non-lossless enumerateWithOverlayAsync");
  assert.equal(closureAsyncCalls, 0, "must NOT call enumerateWithFrozenClosureAsync after strictDeadline expired");
  assert.equal(res1.usedFrozenClosure, true);
  assert.equal(res1.closureFallbackNonBlocking, false);
  assert.ok((res1.closureWaitMs ?? 0) > 0, "closureWaitMs must record bounded wait");
  assert.equal(res1.candidates.length, 0);

  // Let the single background build complete -> closure becomes warm!
  finishSlowBuild();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(graph.hasReadyClosure([WETH, USDC], true, 4), true, "closure must now be ready");

  // Frame 2: strictDeadline = true once closure is ready -> hits Frozen Closure directly in <2ms!
  const t2 = performance.now();
  const res2 = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], maxHops: 4, strictDeadline: true, deadlineAtMs: Date.now() + 28 },
  );
  const wall2 = performance.now() - t2;

  assert.ok(wall2 < 10 && res2.rustMs < 5, `warm Frozen Closure frame must be ultra-fast (wall=${wall2.toFixed(2)}ms, rust=${res2.rustMs.toFixed(2)}ms)`);
  assert.equal(res2.usedFrozenClosure, true);
  assert.equal(res2.closureFallbackNonBlocking, false);
  assert.equal(res2.closureWaitMs, 0);
  assert.equal(closureAsyncCalls, 1);
  assert.equal(buildClosureCalls, 1, "warm closure must NOT rebuild");
  assert.equal(res2.candidates.length, 1);
});

test("Wave 5 P0-4b: strictDeadline with already-expired deadline returns immediately with 0 Rust calls (both cold and warm closure)", async () => {
  let rustCalls = 0;
  let buildCalls = 0;
  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => {
      rustCalls++;
      return {};
    },
    enumerateWithOverlayAsync: async () => {
      rustCalls++;
      return { stats: {}, cycles: [{ indices: [0, 2], num: 105n, den: 100n }] };
    },
    buildFrozenClosure: (hubs) => {
      buildCalls++;
      return { baseRevision: 1, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 0.1 };
    },
    buildFrozenClosureAsync: async (hubs) => {
      buildCalls++;
      return { baseRevision: 1, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 0.1 };
    },
    enumerateWithFrozenClosure: () => {
      rustCalls++;
      return {};
    },
    enumerateWithFrozenClosureAsync: async () => {
      rustCalls++;
      return { stats: {}, cycles: [{ indices: [0, 2], num: 105n, den: 100n }] };
    },
  };

  const specs: TestEdgeSpec[] = [
    { edgeId: "base:weth->usdc", poolAddress: addrN(0x9101), tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: 3000n * E18 } },
    { edgeId: "base:usdc->weth", poolAddress: addrN(0x9102), tokenIn: USDC, tokenOut: WETH, quote: { amountIn: 3000n * E18, amountOut: bpsOut(-5) } },
    { edgeId: "prop:usdc->weth", poolAddress: addrN(0x9103), tokenIn: USDC, tokenOut: WETH },
  ];
  const graph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
  graph.applyPricing(makePricingPublication(specs));
  graph.ensureStandbySlots(["prop:usdc->weth"]);

  // 1. Cold closure + already-expired strict deadline -> 0 Rust calls, 0 build calls
  const resColdExpired = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], maxHops: 4, strictDeadline: true, deadlineAtMs: Date.now() - 5 },
  );
  assert.equal(resColdExpired.candidates.length, 0);
  assert.equal(rustCalls, 0, "cold expired strictDeadline must make 0 Rust enum calls");
  assert.equal(buildCalls, 0, "cold expired strictDeadline must make 0 closure build calls");

  // 2. Warm closure + already-expired strict deadline -> 0 Rust calls
  await graph.buildFrozenClosureAsync({ allowProtocolRepeats: true, maxBaseHops: 3 });
  assert.equal(buildCalls, 1);
  const resWarmExpired = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], maxHops: 4, strictDeadline: true, deadlineAtMs: Date.now() - 1 },
  );
  assert.equal(resWarmExpired.candidates.length, 0);
  assert.equal(rustCalls, 0, "warm expired strictDeadline must make 0 Rust enum calls");

  // 3. Sync path + already-expired strict deadline -> 0 Rust calls
  const resSyncExpired = graph.enumerateWithPostVictimOverlay(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], maxHops: 4, strictDeadline: true, deadlineAtMs: Date.now() - 1 },
  );
  assert.equal(resSyncExpired.candidates.length, 0);
  assert.equal(rustCalls, 0, "sync expired strictDeadline must make 0 Rust enum calls");
});

test("Wave 5 P0-4c: two concurrent frames sharing (session, rev, hubs) deduplicate to ONE closure build (both strictDeadline and non-strict)", async () => {
  let buildCalls = 0;
  let closureEnumCalls = 0;
  let dfsEnumCalls = 0;
  const pendingResolvers: Array<() => void> = [];

  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => ({}),
    enumerateWithOverlayAsync: async () => {
      dfsEnumCalls++;
      return { stats: {}, cycles: [{ indices: [0, 2], num: 105n, den: 100n }] };
    },
    buildFrozenClosure: (hubs) => ({ baseRevision: 1, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 1 }),
    buildFrozenClosureAsync: async (hubs) => {
      buildCalls++;
      await new Promise<void>((resolve) => pendingResolvers.push(resolve));
      return { baseRevision: buildCalls, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 50 };
    },
    enumerateWithFrozenClosure: () => ({}),
    enumerateWithFrozenClosureAsync: async () => {
      closureEnumCalls++;
      return { stats: {}, cycles: [{ indices: [0, 2], num: 105n, den: 100n }] };
    },
  };

  const specs: TestEdgeSpec[] = [
    { edgeId: "base:weth->usdc", poolAddress: addrN(0x9201), tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: 3000n * E18 } },
    { edgeId: "base:usdc->weth", poolAddress: addrN(0x9202), tokenIn: USDC, tokenOut: WETH, quote: { amountIn: 3000n * E18, amountOut: bpsOut(-5) } },
    { edgeId: "prop:usdc->weth", poolAddress: addrN(0x9203), tokenIn: USDC, tokenOut: WETH },
  ];
  const edges = Object.freeze(specs.map(makeTokenEdge));
  const graph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
  graph.applyPricing(makePricingPublication(specs, { block: 100, generation: 1, edges }));
  graph.ensureStandbySlots(["prop:usdc->weth"]);

  // Part 1: Two concurrent strictDeadline:true frames share ONE deduplicated lossless build
  //         and BOTH execute lossless B&B with zero legacy DFS fallback!
  const p1 = graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(180) }],
    { fundingTokens: [WETH], maxHops: 4, strictDeadline: true, deadlineAtMs: Date.now() + 250 },
  );
  const p2 = graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(210) }],
    { fundingTokens: [WETH], maxHops: 4, strictDeadline: true, deadlineAtMs: Date.now() + 250 },
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(buildCalls, 1, "two concurrent strictDeadline frames must deduplicate to ONE lossless build");
  pendingResolvers.shift()!();
  const [f1, f2] = await Promise.all([p1, p2]);
  assert.equal(dfsEnumCalls, 0, "strictDeadline frames must NEVER fall back to legacy DFS");
  assert.equal(closureEnumCalls, 2, "both concurrent strictDeadline frames must execute lossless B&B");
  assert.equal(f1.usedFrozenClosure, true);
  assert.equal(f2.usedFrozenClosure, true);
  assert.equal(f1.closureFallbackNonBlocking, false);
  assert.equal(f2.closureFallbackNonBlocking, false);

  // Next frame hits warm Frozen Closure with 0 extra builds and 0 wait
  const f3 = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(200) }],
    { fundingTokens: [WETH], maxHops: 4, strictDeadline: true, deadlineAtMs: Date.now() + 50 },
  );
  assert.equal(f3.usedFrozenClosure, true);
  assert.equal(f3.closureWaitMs, 0);
  assert.equal(buildCalls, 1);
  assert.equal(closureEnumCalls, 3);

  // Part 2: New pricing delta bumps closureBaseRevision -> two concurrent non-strict callers
  // share ONE deduplicated in-flight build promise and record closureWaitMs > 0 separated from rustMs!
  const updatedSpecs = specs.map((s) =>
    s.edgeId === "base:weth->usdc" ? { ...s, quote: { amountIn: E18, amountOut: 3010n * E18 } } : s,
  );
  graph.applyPricing(makePricingPublication(updatedSpecs, { block: 101, generation: 2, edges }));
  assert.equal(graph.hasReadyClosure([WETH, USDC], true, 4), false);

  const pA = graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(190) }],
    { fundingTokens: [WETH], maxHops: 4, strictDeadline: false },
  );
  const pB = graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "prop:usdc->weth", amountIn: 3000n * E18, amountOut: bpsOut(220) }],
    { fundingTokens: [WETH], maxHops: 4, strictDeadline: false },
  );
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(buildCalls, 2, "two concurrent non-strict frames on new revision must share ONE build");
  pendingResolvers.shift()!();
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(resA.usedFrozenClosure, true);
  assert.equal(resB.usedFrozenClosure, true);
  assert.ok((resA.closureWaitMs ?? 0) >= 15, `resA closureWaitMs should reflect wait (got ${resA.closureWaitMs})`);
  assert.ok((resB.closureWaitMs ?? 0) >= 15, `resB closureWaitMs should reflect wait (got ${resB.closureWaitMs})`);
  assert.ok(resA.rustMs < 15, `rustMs must exclude closureWaitMs (got ${resA.rustMs})`);
});

test("Wave 5 P0-4d: BackrunVictimRuntime prebuilds frozen closure immediately after block pricing update using observedStateStreamHubTokens", async () => {
  const TOK_LIVE = addrN(0x93aa);
  const POOL_BASE_1 = addrN(0x9301);
  const POOL_BASE_2 = addrN(0x9302);
  const POOL_LIVE = addrN(0x9303);
  const headHash100 = "0x" + "10".repeat(32);
  const headHash101 = "0x" + "11".repeat(32);
  const parentHash99 = "0x" + "09".repeat(32);

  const specs100: TestEdgeSpec[] = [
    { edgeId: "base:weth->usdc", poolAddress: POOL_BASE_1, tokenIn: WETH, tokenOut: USDC, quote: { amountIn: E18, amountOut: 3000n * E18 } },
    { edgeId: "base:usdc->weth", poolAddress: POOL_BASE_2, tokenIn: USDC, tokenOut: WETH, quote: { amountIn: 3000n * E18, amountOut: bpsOut(-5) } },
    { edgeId: "base:weth->live", poolAddress: POOL_BASE_1, tokenIn: WETH, tokenOut: TOK_LIVE, quote: { amountIn: E18, amountOut: 100n * E18 } },
    { edgeId: "base:live->weth", poolAddress: POOL_BASE_2, tokenIn: TOK_LIVE, tokenOut: WETH, quote: { amountIn: 100n * E18, amountOut: bpsOut(-5) } },
    { edgeId: "prop:live->weth", poolAddress: POOL_LIVE, tokenIn: TOK_LIVE, tokenOut: WETH },
  ];
  const edges = Object.freeze(specs100.map(makeTokenEdge));
  const snap100WithHash = makePricingPublication(specs100, {
    block: 100,
    hash: headHash100,
    generation: 1,
    edges,
  });

  const specs101 = specs100.map((s) =>
    s.edgeId === "base:weth->usdc" ? { ...s, quote: { amountIn: E18, amountOut: 3010n * E18 } } : s,
  );
  const snap101 = makePricingPublication(specs101, {
    block: 101,
    hash: headHash101,
    generation: 2,
    edges,
  });

  const head100: BlockScanObservedHeader = {
    number: 100,
    hash: headHash100,
    parentHash: parentHash99,
    timestamp: Math.floor(Date.now() / 1_000),
    gasLimit: 36_000_000n,
    gasUsed: 15_000_000n,
    baseFeePerGas: 1_000_000_000n,
    transactionHashes: [],
  };
  const head101: BlockScanObservedHeader = {
    ...head100,
    number: 101,
    hash: headHash101,
    parentHash: headHash100,
    timestamp: head100.timestamp + 12,
  };

  let buildAsyncCalls = 0;
  const builtHubSets: number[][] = [];
  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => ({}),
    enumerateWithOverlayAsync: async () => ({ stats: {}, cycles: [] }),
    buildFrozenClosure: (hubs) => ({ baseRevision: 1, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 0.1 }),
    buildFrozenClosureAsync: async (hubs) => {
      buildAsyncCalls++;
      builtHubSets.push([...hubs]);
      return { baseRevision: buildAsyncCalls, hubCount: hubs.length, bucketCount: 2, totalPaths: 4, buildMs: 0.5 };
    },
    enumerateWithFrozenClosure: () => ({}),
    enumerateWithFrozenClosureAsync: async () => ({ stats: {}, cycles: [] }),
  };

  let pricingListener: ((snap: BlockScanStateSnapshot, hdr?: BlockScanObservedHeader) => void) | undefined;
  const passiveResolver = Object.assign(() => [], {
    passiveStateKeys: (addrs: readonly string[]) =>
      addrs.some((a) => a.toLowerCase() === POOL_LIVE) ? ["prop:live->weth"] : [],
  });
  const mockRuntime = {
    sqlProducer: { trials: { ids: new Set<string>() }, flashTokens: [] as string[] },
    rethTransportScheduler: new RethTransportScheduler({ capacity: 4, producerReserved: 1 }),
    enumerationMaxHops: 4,
    executionCore: createExecutionCore({
      dryRun: true,
      env: {},
      rpcUrl: "http://127.0.0.1:1",
      executor: EXECUTOR,
      owner: OWNER,
      executorCode: "0x",
      override: loadBotVmRuntimeCode(OWNER),
    }),
    latestPricingSnapshot: () => snap100WithHash,
    onPricingPublished: (fn: (snap: BlockScanStateSnapshot, hdr?: BlockScanObservedHeader) => void) => {
      pricingListener = fn;
      return () => {};
    },
    headerFor: (h: string) =>
      h.toLowerCase() === headHash100 ? head100 : h.toLowerCase() === headHash101 ? head101 : undefined,
    strictRuntimeRoot: () => ({ resolveBlockTouchedStateKeys: passiveResolver }),
    openExecutionLegSession: () => ({
      source: { number: 100, hash: headHash100, generation: 1 },
      executor: EXECUTOR,
      prepareEdges: async () => {},
      isPrepared: () => true,
      preparedCount: () => 1,
      preparedEdgeIds: () => ["prop:live->weth"],
      sessionFor: () => undefined,
      close: async () => {},
    }),
    strictSessionFor: async () => ({
      fundingChoices: () => [],
      fundingLiquidityView: () => ({ borrowable: () => 0n, source: () => null }),
    }),
  } as unknown as Parameters<typeof createBackrunVictimRuntime>[0]["runtime"];

  const origEvaluateStateOverride = VictimOverlayEvaluator.prototype.evaluateStateOverride;
  VictimOverlayEvaluator.prototype.evaluateStateOverride = async function stubEval(input) {
    input.onRound2Measured?.({
      quotes: [{ edgeId: "prop:live->weth", amountIn: 100n * E18, amountOut: bpsOut(200) }],
      attemptedEdgeIds: ["prop:live->weth"],
      failedEdgeIds: [],
      deferredEdgeIds: [],
      cappedEdgeIds: [],
      round2Ms: 1,
    });
    return {
      victimTxHash: ethers.id(`ss:${input.snapshotSeq}`),
      outcome: "no_overlay_cycles",
      targetBlock: input.head.number + 1,
      timingsMs: { total: 1, round1: 0, round2: 1, enumerate: 0, round3a: 0 },
    };
  };

  let victimRuntime: Awaited<ReturnType<typeof createBackrunVictimRuntime>> | undefined;
  try {
    victimRuntime = await createBackrunVictimRuntime({
      runtime: mockRuntime,
      provider: { getCode: async () => "0x" } as unknown as ethers.JsonRpcProvider,
      rpcUrl: "http://127.0.0.1:1",
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      dryRun: true,
      // Explicitly disable localR2Runner to prove closure prebuild still fires after block pricing updates!
      stateStreamR2LocalMode: "off",
      stateStreamR3aLocalMode: "off",
      graphSessionFactory: () => mockSession,
      log: () => {},
    });
    await victimRuntime.ready();
    await victimRuntime.settled();
    assert.ok(buildAsyncCalls >= 1, "initial pricing publication must trigger background closure prebuild");

    // Observe TOK_LIVE on block 100 state-stream frame and verify report carries r2WitnessFunnel!
    const merged: SanitizedStateDiffOverrides = Object.freeze({
      [POOL_LIVE]: Object.freeze({ ["0x" + "01".repeat(32)]: "0x" + "11".repeat(32) }),
    });
    const now = Date.now();
    const frameReport = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: {
        streamName: "bombora",
        wsUrl: "wss://mock.bombora",
        connectionEpoch: 1,
        seq: 1,
        targetBlock: 101,
        targetSlot: 1001,
        hasTrustedMetadata: true,
        receivedAtMs: now,
        earliestExpiresAtMs: now + 5_000,
        activeVenueCount: 1,
        venues: [
          {
            venueKey: `quote:${POOL_LIVE}`,
            quoteAddress: POOL_LIVE,
            maker: "M1",
            pricedAddresses: [POOL_LIVE],
            stateDiffAddresses: [POOL_LIVE],
            stateDiff: merged,
            inputDigest: computeStateDiffDigest(merged),
            updatedAtMs: now,
            expiresAtMs: now + 5_000,
          },
        ],
        pricedAddresses: [POOL_LIVE],
        stateDiffAddresses: [POOL_LIVE],
        withdrawnAddresses: [],
        conflictingAddresses: [],
        mergedStateDiff: merged,
        stateDiffDigest: computeStateDiffDigest(merged),
        slotCount: 1,
      },
    });
    assert.deepEqual(frameReport.r2WitnessFunnel, {
      originalImpacted: 1,
      cacheHits: 0,
      witnessHits: 0,
      dirtyProbes: 1,
      cappedEdges: 0,
      unwitnessedEdges: 1,
    });

    const buildsBeforeBlock101 = buildAsyncCalls;
    // Publish block 101 delta pricing -> MUST immediately prebuild closure in the background WITH TOK_LIVE!
    pricingListener!(snap101, head101);
    await victimRuntime.settled();
    await new Promise((r) => setTimeout(r, 15));

    assert.ok(
      buildAsyncCalls > buildsBeforeBlock101,
      "block 101 pricing delta must trigger background closure prebuild immediately outside live frame path",
    );
    assert.equal(
      victimRuntime.graph.hasReadyClosure([WETH, TOK_LIVE], true, 4),
      true,
      "block 101 closure must ALREADY be warm for observedStateStreamHubTokens before first frame arrives",
    );
  } finally {
    VictimOverlayEvaluator.prototype.evaluateStateOverride = origEvaluateStateOverride;
    await victimRuntime?.shutdown();
  }
});

test("Wave 5 P1-1 & P1-2: PropAmmBlockQuoteCache witness funnel accounting, state-stream metrics propAmmQuoteCacheStats, and live log telemetry fields", async () => {
  const FEEDER = addrN(0xda7a);
  const POOL_WIT = addrN(0x9401);
  const POOL_UNWIT = addrN(0x9402);
  const POOL_MISSING = addrN(0x9403);
  const POOL_CAPPED = addrN(0x9404);
  const SLOT_A = "0x" + "01".repeat(32);
  const SLOT_B = "0x" + "02".repeat(32);
  const VAL_1 = "0x" + "11".repeat(32);
  const VAL_B1 = "0x" + "b1".repeat(32);
  const VAL_B2 = "0x" + "b2".repeat(32);

  const BASE_HEAD: BackrunBlockHeader = {
    number: 22_000_500,
    hash: "0x" + "aa".repeat(32),
    parentHash: "0x" + "99".repeat(32),
    timestamp: Math.floor(Date.now() / 1_000),
    gasLimit: 36_000_000n,
    baseFeePerGas: 1_000_000_000n,
  };

  // Part 1: Exact PropAmmBlockQuoteCache per-edge accounting across witness hits, depDigest hits,
  // dirty probes, unwitnessed fallbacks, capped edges, and scope invalidations.
  const cache = new PropAmmBlockQuoteCache();
  const expand = (ids: Iterable<string>) => new Set(ids);
  const resolveAddrs = (addrs: readonly string[]) => {
    const out: string[] = [];
    for (const a of addrs) {
      const lower = a.toLowerCase();
      if (lower === POOL_WIT) out.push("eWit");
      if (lower === POOL_UNWIT) out.push("eUnwit");
      if (lower === POOL_MISSING) out.push("eMissing");
      if (lower === POOL_CAPPED) out.push("eCapped");
      if (lower === FEEDER) out.push("eWit", "eUnwit", "eMissing", "eCapped");
    }
    return { edgeIds: [...new Set(out)], skippedBlockMismatch: false };
  };

  const mkSnap = (seq: number, slotBVal: string, headNum = BASE_HEAD.number): BuilderStateStreamSnapshot => {
    const diff: SanitizedStateDiffOverrides = Object.freeze({
      [FEEDER]: Object.freeze({ [SLOT_A]: VAL_1, [SLOT_B]: slotBVal }),
    });
    const digest = computeStateDiffDigest(diff);
    const now = Date.now();
    return {
      streamName: "bombora",
      wsUrl: DEFAULT_BUILDER_STATE_STREAM_URL,
      connectionEpoch: 1,
      seq,
      targetBlock: headNum + 1,
      targetSlot: 9001,
      hasTrustedMetadata: true,
      receivedAtMs: now,
      earliestExpiresAtMs: now + 5_000,
      activeVenueCount: 1,
      venues: [
        {
          venueKey: "v1",
          quoteAddress: POOL_WIT,
          maker: "M1",
          pricedAddresses: [POOL_WIT, POOL_UNWIT, POOL_MISSING, POOL_CAPPED],
          stateDiffAddresses: [FEEDER],
          stateDiff: diff,
          inputDigest: digest,
          updatedAtMs: now,
          expiresAtMs: now + 5_000,
        },
      ],
      pricedAddresses: [POOL_WIT, POOL_UNWIT, POOL_MISSING, POOL_CAPPED],
      stateDiffAddresses: [FEEDER],
      withdrawnAddresses: [],
      conflictingAddresses: [],
      mergedStateDiff: diff,
      stateDiffDigest: digest,
      slotCount: 2,
      venueInputDigests: { v1: digest },
    };
  };

  // Frame 1: all 4 edges dirty
  const p1 = cache.prepareSnapshot({
    snapshot: mkSnap(1, VAL_B1),
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(p1.status, "ready");
  if (p1.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(p1.funnel, {
    originalImpacted: 4,
    cacheHits: 0,
    witnessHits: 0,
    dirtyProbes: 4,
  });
  cache.commitMeasurement(
    p1,
    {
      quotes: [
        { edgeId: "eWit", amountIn: 100n, amountOut: 200n },
        { edgeId: "eUnwit", amountIn: 100n, amountOut: 210n },
        { edgeId: "eMissing", amountIn: 100n, amountOut: 220n },
      ],
      attemptedEdgeIds: ["eWit", "eUnwit", "eMissing"],
      failedEdgeIds: [],
      deferredEdgeIds: [],
      cappedEdgeIds: ["eCapped"],
      round2Ms: 2,
      witnessedSlotsByEdgeId: new Map([
        ["eWit", [[FEEDER, SLOT_A]]],
        ["eUnwit", [[FEEDER, SLOT_A]]],
      ]),
      unwitnessedEdgeIds: ["eUnwit"],
    },
    expand,
  );
  assert.deepEqual(cache.stats(), {
    witnessCacheHits: 0,
    cacheHits: 0,
    dirtyProbes: 4,
    invalidations: 0,
    unwitnessedFallbacks: 2, // eUnwit + eMissing
    keepaliveRenewals: 0,
    cachedEdges: 3,
  });

  // Frame 2: identical snapshot -> 3 depDigest hits, 0 witness hits, 1 dirty (previously capped eCapped)
  const p2 = cache.prepareSnapshot({
    snapshot: mkSnap(2, VAL_B1),
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(p2.status, "ready");
  if (p2.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(p2.funnel, {
    originalImpacted: 4,
    cacheHits: 3,
    witnessHits: 0,
    dirtyProbes: 1,
  });

  // Frame 3: mutate unrelated SLOT_B -> eWit hits via witness (1), eUnwit/eMissing/eCapped dirty (3)
  const p3 = cache.prepareSnapshot({
    snapshot: mkSnap(3, VAL_B2),
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(p3.status, "ready");
  if (p3.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(p3.funnel, {
    originalImpacted: 4,
    cacheHits: 1,
    witnessHits: 1,
    dirtyProbes: 3,
  });
  assert.deepEqual(cache.stats(), {
    witnessCacheHits: 1,
    cacheHits: 4,
    dirtyProbes: 8,
    invalidations: 0,
    unwitnessedFallbacks: 2,
    keepaliveRenewals: 0,
    cachedEdges: 3,
  });

  // Frame 4: head reorg invalidates scope -> invalidations increments to 1
  const reorgHead: BackrunBlockHeader = { ...BASE_HEAD, hash: "0x" + "bb".repeat(32) };
  const p4 = cache.prepareSnapshot({
    snapshot: mkSnap(4, VAL_B2),
    head: reorgHead,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(p4.status, "ready");
  assert.equal(cache.stats().invalidations, 1);

  // Part 2: Verify propAmmQuoteCacheStats in startBuilderStateStreamTrigger metrics() JSON
  const tmpDir = mkdtempSync(join(tmpdir(), "wave5-ss-metrics-"));
  try {
    const sharedVictimRuntime = {
      graph: {
        currentSourceBlock: BASE_HEAD.number,
        currentSourceBlockHash: BASE_HEAD.hash,
        currentSourceGeneration: 1,
        quotedEdgeCount: 10,
        standbyEdgeCount: 4,
        getEdge: () => undefined,
      },
      rpc: { postSingle: async () => ({ id: 1 }), postBatch: async () => [] },
      propAmmCache: cache,
      getPropAmmCacheForStream: () => cache,
      currentHead: () => BASE_HEAD,
      timeline: () => ({
        observedHeadNumber: BASE_HEAD.number,
        observedHeadHash: BASE_HEAD.hash,
        pricedHeadNumber: BASE_HEAD.number,
        pricedHeadHash: BASE_HEAD.hash,
        graphSourceBlock: BASE_HEAD.number,
        graphSourceHash: BASE_HEAD.hash,
        graphGeneration: 1,
        lastHeaderWaitMs: 0,
      }),
      onHeadResolved: () => () => {},
      ready: async () => BASE_HEAD,
      settled: async () => {},
      evaluate: async () => {
        throw new Error("unused");
      },
      resolveStateStreamEdges: () => ({ pricedEdgeIds: [], stateDiffEdgeIds: [], skippedBlockMismatch: false }),
      evaluateStateOverride: async () => {
        throw new Error("unused");
      },
      applyPropAmmKeepalive: () => {},
      clearPropAmmOverlay: () => {},
      getFreshBlockPropAmmOverlay: () => null,
      getFreshBlockPropAmmOverlays: () => [],
      shutdown: async () => {},
    };

    const trigger = await startBuilderStateStreamTrigger({
      runtime: {} as never,
      provider: { send: async () => "0x0" } as never,
      rpcUrl: "http://127.0.0.1:8545",
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      dryRun: true,
      recordFrames: false,
      env: {
        SEARCHER_BUILDER_STATE_STREAM_URLS: DEFAULT_BUILDER_STATE_STREAM_URL,
        SEARCHER_STATE_STREAM_SHADOW_LOG: join(tmpDir, "shadow.jsonl"),
      },
      sharedVictimRuntime: sharedVictimRuntime as never,
      webSocketFactory: (): BuilderStateStreamWebSocketLike => {
        const sock: BuilderStateStreamWebSocketLike = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          close() {
            this.readyState = 3;
          },
        };
        queueMicrotask(() => sock.onopen?.({}));
        return sock;
      },
    });
    try {
      const m = trigger.metrics() as {
        propAmmQuoteCacheStats: Record<string, Record<string, number>>;
        streams: Record<string, { propAmmQuoteCacheStats: Record<string, number> }>;
      };
      assert.ok(m.propAmmQuoteCacheStats.bombora, "top-level metrics must expose per-stream propAmmQuoteCacheStats");
      assert.equal(m.propAmmQuoteCacheStats.bombora.witnessCacheHits, 1);
      assert.equal(m.propAmmQuoteCacheStats.bombora.cacheHits, 4);
      assert.equal(m.propAmmQuoteCacheStats.bombora.dirtyProbes, 12);
      assert.equal(m.propAmmQuoteCacheStats.bombora.invalidations, 1);
      assert.equal(m.propAmmQuoteCacheStats.bombora.unwitnessedFallbacks, 2);
      assert.deepEqual(
        m.streams.bombora?.propAmmQuoteCacheStats,
        m.propAmmQuoteCacheStats.bombora,
        "per-stream metrics entry must expose matching propAmmQuoteCacheStats",
      );
    } finally {
      await trigger.stop();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // Part 3: Verify live `[searcher/state-stream] stream=...` log line prints enum breakdown,
  // R2 witness funnel, and R3a native Rust timing fields!
  const sampleReport: StateStreamSnapshotEvaluationReport = {
    victimTxHash: ethers.id("ss:sample"),
    outcome: "no_profitable_amount",
    targetBlock: BASE_HEAD.number + 1,
    probedEdgesCount: 4,
    overlayCandidatesCount: 6,
    timingsMs: {
      total: 31.4,
      round2: 5.2,
      enumerate: 8.7,
      enumerateSeed: 1.1,
      enumerateRust: 7.6,
      round3a: 15.8,
      round3aBuildMs: 2.3,
      // Optional fields added by @w5-hot-js on timingsMs / diagnostics
      round3aLocalExecMs: 11.4,
      round3aTrialsRun: 34,
      round3aL2Reads: 128,
    } as BackrunEvaluationReport["timingsMs"],
    r2WitnessFunnel: {
      originalImpacted: 10,
      cacheHits: 6,
      witnessHits: 4,
      dirtyProbes: 4,
      cappedEdges: 1,
      unwitnessedEdges: 2,
    },
    enumBreakdown: {
      closureWaitMs: 0,
      closureFallbackNonBlocking: true,
      usedFrozenClosure: false,
    },
  };
  const logLineFb = formatStateStreamReportLogLine(
    { streamName: "bombora", seq: 77, activeVenueCount: 3, slotCount: 42 },
    sampleReport,
    { receivedAtMs: 1000, queuedAtMs: 1001, evalStartedAtMs: 1003 },
  );
  assert.ok(logLineFb.includes("closureWait=0.0ms"), `expected closureWait in: ${logLineFb}`);
  assert.ok(logLineFb.includes("closureFb=1"), `expected closureFb=1 in: ${logLineFb}`);
  assert.ok(logLineFb.includes("r2CacheHit=6"), `expected r2CacheHit=6 in: ${logLineFb}`);
  assert.ok(logLineFb.includes("r2WitHit=4"), `expected r2WitHit=4 in: ${logLineFb}`);
  assert.ok(logLineFb.includes("r2Dirty=4"), `expected r2Dirty=4 in: ${logLineFb}`);
  assert.ok(logLineFb.includes("r2Cap=1"), `expected r2Cap=1 in: ${logLineFb}`);
  assert.ok(logLineFb.includes("r2Unwit=2"), `expected r2Unwit=2 in: ${logLineFb}`);
  assert.ok(logLineFb.includes("r3aRustMs=11.4ms"), `expected r3aRustMs=11.4ms in: ${logLineFb}`);
  assert.ok(logLineFb.includes("r3aTrials=34"), `expected r3aTrials=34 in: ${logLineFb}`);
  assert.ok(logLineFb.includes("r3aL2=128"), `expected r3aL2=128 in: ${logLineFb}`);

  // Warm closure line must NOT print closureFb=1
  const logLineWarm = formatStateStreamReportLogLine(
    { streamName: "titan-eu", seq: 78, activeVenueCount: 2, slotCount: 19 },
    {
      ...sampleReport,
      enumBreakdown: {
        closureWaitMs: 0,
        closureFallbackNonBlocking: false,
        usedFrozenClosure: true,
      },
    },
    { receivedAtMs: 2000, queuedAtMs: 2000, evalStartedAtMs: 2001 },
  );
  assert.ok(logLineWarm.includes("closureWait=0.0ms"));
  assert.equal(logLineWarm.includes("closureFb=1"), false, "warm closure frame must NOT print closureFb=1");
});
