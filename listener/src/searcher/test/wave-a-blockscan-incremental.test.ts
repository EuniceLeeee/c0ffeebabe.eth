import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import {
  buildEffectiveMids,
  effectiveExecutionReceiptHash,
  effectiveHistoricalRankingById,
  effectiveMidPairStatistics,
  effectiveMidRowCarried,
  type EffectiveMidRow,
  type EffectiveMidSnapshot,
} from "../blockscan-effective-mid.js";
import { EffectiveMidHistoryReplay } from "../blockscan-effective-mid-history.js";
import {
  HistoricalRankingHistoryReplay,
  initBlockScanEnumerationSolverTelemetry,
  type CompactHistoricalRankingEntry,
} from "../blockscan-enumeration-solver-telemetry.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import {
  BackrunOverlayGraph,
  type NativeEndpointPrewarmRequest,
  type NativeJointGraphSession,
} from "../backrun/backrun-overlay-graph.js";
import type { BackrunBlockHeader } from "../backrun/types.js";
import { createExecutionCore } from "../execution/execution-core.js";
import type { BuilderStateStreamSnapshot } from "../orderflow/builder-state-stream-source.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import { createBackrunVictimRuntime } from "../runtime/backrun-victim-runtime.js";
import { computeStateDiffDigest, type SanitizedStateDiffOverrides } from "../simulator/state-diff-override.js";
import type { StrictPricingPublication } from "../strict-current-runtime-coordinator.js";
import {
  StateStreamLocalR2Runner,
  shouldDisableZombieR2LocalLoops,
  type NativeInProcessRevmEngine,
} from "../simulator/r2-local.js";
import type { RustRevmStateBridge } from "../simulator/rust-revm-state-bridge.js";
import { blockScanEdgeKey } from "../venues/blockscan-state-capability.js";
import type { RouteVenueMid } from "../venues/mid-readers.js";
import { edgeInstanceKey } from "../venues/route-instance-identity.js";

const WETH = ADDR.WETH.toLowerCase();
const SCRIPT_HASH = "0x" + "55".repeat(32);
const UNIT = 10n ** 18n;

type JsonRecord = Record<string, unknown>;

function addr(n: number): string {
  return `0x${n.toString(16).padStart(40, "0")}`;
}

function blockHash(block: number, fork = 0): string {
  const tag = fork > 0 ? fork.toString(16).padStart(8, "0") : "00000000";
  return `0x${tag}${block.toString(16).padStart(56, "0")}`;
}

function makeSimEdge(
  idSuffix: string,
  pool: string,
  tokenIn: string,
  tokenOut: string,
  stateKey?: string,
): TokenEdge {
  const canonicalEdgeId = `wave-a:${idSuffix}:${pool.toLowerCase()}:${tokenIn.toLowerCase()}->${tokenOut.toLowerCase()}`;
  return Object.freeze({
    adapterId: `execution:0x12345678:${idSuffix}`,
    target: pool.toLowerCase(),
    tokenIn: tokenIn.toLowerCase(),
    tokenOut: tokenOut.toLowerCase(),
    slotKind: "swap" as const,
    edgeKind: "swap" as const,
    feeBps: 30,
    leavesStandingPosition: false,
    executionVerification: "startup-simulation" as const,
    canonicalEdgeId,
    stateResourceKey: (stateKey ?? pool).toLowerCase(),
  }) as unknown as TokenEdge;
}

function makeRawMid(price: number, reserveA = 1_000n, reserveB = 2_000n): RouteVenueMid {
  return Object.freeze({
    kind: "v2",
    pool: addr(0xdead),
    edges: [],
    mid: price,
    feeBps: 30,
    reserveA,
    reserveB,
    depthProxy: Number(reserveA < reserveB ? reserveA : reserveB),
  });
}

async function withTempDir(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "mev-wave-a-incremental-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function readJsonl(path: string): Promise<JsonRecord[]> {
  return (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as JsonRecord);
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for telemetry worker");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function expectedFullEffectiveRecord(
  snapshot: EffectiveMidSnapshot,
  edges?: readonly TokenEdge[],
): JsonRecord {
  const summary = effectiveMidPairStatistics(snapshot, 100);
  const rows = [...snapshot.rows]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([edgeId, row]) => [
      edgeId,
      {
        edge_id: row.edgeId,
        instance_key: row.instanceKey,
        token_in: row.tokenIn,
        token_out: row.tokenOut,
        amount_in: row.amountIn === null ? null : row.amountIn.toString(),
        amount_out: row.amountOut === null ? null : row.amountOut.toString(),
        effective_mid: row.effectiveMid,
        status: row.status,
        ...(row.quotedAt === undefined ? {} : { quoted_at: row.quotedAt }),
        ...(effectiveMidRowCarried(snapshot, row) ? { carried: true } : {}),
        ...(row.executionVerification?.variantId === undefined
          ? {}
          : { variant_id: row.executionVerification.variantId }),
      },
    ]);
  const ranking = edges ? effectiveHistoricalRankingById(snapshot, edges) : undefined;
  const historicalRanking =
    ranking && ranking.size > 0
      ? [...ranking]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([id, entry]) => [
            id,
            {
              edge_id: entry.hint.edgeId,
              instance_key: entry.hint.instanceKey,
              token_in: entry.hint.tokenIn,
              token_out: entry.hint.tokenOut,
              amount_in: entry.hint.amountIn.toString(),
              amount_out: entry.hint.amountOut.toString(),
              effective_mid: entry.hint.effectiveMid,
              quoted_at: entry.hint.quotedAt,
              receipt_hash: entry.hint.receiptHash,
              variant_id: entry.hint.variantId,
            },
          ])
      : undefined;
  return {
    source: snapshot.source,
    reference: snapshot.reference,
    reference_weth_input: snapshot.referenceWethInput.toString(),
    complete: snapshot.complete,
    wall_ms: snapshot.wallMs,
    rows,
    summary: {
      directions: summary.directions,
      quoted: summary.quoted,
      by_status: summary.byStatus,
      comparable_pairs: summary.comparablePairs,
      pairs_above_threshold: summary.pairsAboveThreshold,
      threshold_bps: summary.thresholdBps,
    },
    ...(historicalRanking ? { historical_ranking: historicalRanking } : {}),
  };
}

function makePricingInput(
  block: number,
  edges: readonly TokenEdge[],
  mids: ReadonlyMap<string, RouteVenueMid>,
  opts?: {
    readonly generation?: number;
    readonly hash?: string;
    readonly effectiveMids?: EffectiveMidSnapshot;
  },
): StrictPricingPublication["snapshot"] {
  const hash = opts?.hash ?? blockHash(block);
  const generation = opts?.generation ?? block;
  const stateKeys = new Map<string, string>();
  for (const e of edges) {
    stateKeys.set(blockScanEdgeKey(e), (e.stateResourceKey ?? edgeInstanceKey(e)).toLowerCase());
  }
  return {
    generation,
    sourceBlock: block,
    sourceBlockHash: hash,
    graph: { edges },
    mids,
    coverage: { resolvedEdgeKeys: [...mids.keys()] },
    pricingStateKeyByEdgeKey: Object.freeze(stateKeys),
    ...(opts?.effectiveMids ? { effectiveMids: opts.effectiveMids } : {}),
  } as unknown as StrictPricingPublication["snapshot"];
}

async function buildSimulatedSnapshot(input: {
  readonly block: number;
  readonly generation?: number;
  readonly hash?: string;
  readonly edges: readonly TokenEdge[];
  readonly ratesByEdgeId: ReadonlyMap<string, { readonly num: bigint; readonly den: bigint; readonly variantId?: string }>;
  readonly failedEdgeIds?: ReadonlySet<string>;
  readonly previous?: EffectiveMidSnapshot;
  readonly touchedStateKeys?: ReadonlySet<string>;
  readonly enableHistoricalRanking?: boolean;
  readonly usePoolPlan?: boolean;
}): Promise<EffectiveMidSnapshot> {
  const pricing = makePricingInput(input.block, input.edges, new Map(), {
    generation: input.generation ?? input.block,
    hash: input.hash ?? blockHash(input.block),
  });
  const touched = input.touchedStateKeys;
  return buildEffectiveMids({
    pricing,
    weth: WETH,
    gasCostWei: null,
    fixedWethInput: UNIT,
    enumerationSpreadBps: 100,
    control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 60_000 },
    concurrency: 16,
    ...(input.previous ? { previous: input.previous } : {}),
    ...(touched ? { touchedStateKeys: touched } : {}),
    ...(input.enableHistoricalRanking
      ? {
          historicalRankingPolicy: {
            isCleanOnTouchReceipt: (_edge: TokenEdge, stateKey: string) =>
              !(touched?.has(stateKey.toLowerCase()) ?? false),
          },
        }
      : {}),
    ...(input.usePoolPlan && touched
      ? {
          poolPriceRefreshPlan: {
            shouldRefresh: (edge) =>
              touched.has((edge.stateResourceKey ?? edgeInstanceKey(edge)).toLowerCase()),
          },
        }
      : {}),
    quote: async (req) => {
      const id = blockScanEdgeKey(req.edge);
      if (input.failedEdgeIds?.has(id)) {
        throw new Error(`simulated quote failure for ${id}`);
      }
      const rate = input.ratesByEdgeId.get(id);
      if (!rate) {
        throw new Error(`missing simulated rate for ${id}`);
      }
      const amountOut = (req.amountIn * rate.num) / rate.den;
      const variantId = rate.variantId ?? "variant-default";
      const provisionalRow: EffectiveMidRow = {
        edgeId: id,
        instanceKey: edgeInstanceKey(req.edge),
        tokenIn: req.edge.tokenIn.toLowerCase(),
        tokenOut: req.edge.tokenOut.toLowerCase(),
        amountIn: req.amountIn,
        amountOut,
        amountSpent: req.amountIn,
        pricingMethod: "startup-simulation",
        effectiveMid: Number(amountOut) / Number(req.amountIn),
        status: "quoted",
        quotedAt: req.source,
      };
      const receiptHash = effectiveExecutionReceiptHash(
        provisionalRow,
        req.reference,
        req.maxInputPathHops,
        req.source.number + 1,
        SCRIPT_HASH,
        variantId,
      );
      return {
        source: req.source,
        amountIn: req.amountIn,
        amountOut,
        amountSpent: req.amountIn,
        pricingMethod: "startup-simulation",
        executionVerification: {
          kind: "startup-simulation",
          variantId,
          targetBlock: req.source.number + 1,
          scriptHash: SCRIPT_HASH,
          receiptHash,
        },
      };
    },
  });
}

function assertOverlayParity(
  incremental: BackrunOverlayGraph,
  full: BackrunOverlayGraph,
  edges: readonly TokenEdge[],
  tokens: readonly string[],
  label: string,
): void {
  assert.equal(incremental.quotedEdgeCount, full.quotedEdgeCount, `${label}: quotedEdgeCount`);
  assert.equal(
    incremental.historicalEdgeCount,
    full.historicalEdgeCount,
    `${label}: historicalEdgeCount`,
  );
  for (const e of edges) {
    const id = blockScanEdgeKey(e);
    assert.deepEqual(incremental.getQuote(id), full.getQuote(id), `${label}: quote mismatch on ${id}`);
  }
  for (const t of tokens) {
    assert.deepEqual(
      incremental.getTokenMark(t),
      full.getTokenMark(t),
      `${label}: mark mismatch on ${t}`,
    );
  }
}

test("A01: full vs incremental Effective Mid block-by-block parity + 96k-scale cut-block latency (<15ms telemetry, <5ms overlay)", async () => {
  await withTempDir(async (directory) => {
    const eventsPath = join(directory, "events.jsonl");
    const historyPath = join(directory, "mids.jsonl");
    const routesPath = join(directory, "routes.jsonl");
    await writeFile(eventsPath, "");

    // Part 1: Real multi-block buildEffectiveMids parity across Telemetry + BackrunOverlayGraph
    const tokA = addr(0x101);
    const tokB = addr(0x102);
    const tokC = addr(0x103);
    const edgeList: TokenEdge[] = [
      makeSimEdge("p1-ab", addr(0x201), WETH, tokA),
      makeSimEdge("p1-ba", addr(0x201), tokA, WETH),
      makeSimEdge("p2-ab", addr(0x202), WETH, tokA),
      makeSimEdge("p2-ba", addr(0x202), tokA, WETH),
      makeSimEdge("p3-bc", addr(0x203), tokA, tokB),
      makeSimEdge("p3-cb", addr(0x203), tokB, tokA),
      makeSimEdge("p4-bc", addr(0x204), tokA, tokB),
      makeSimEdge("p4-cb", addr(0x204), tokB, tokA),
      makeSimEdge("p5-cw", addr(0x205), tokB, WETH),
      makeSimEdge("p5-wc", addr(0x205), WETH, tokB),
      makeSimEdge("p6-ac", addr(0x206), tokA, tokC),
      makeSimEdge("p6-ca", addr(0x206), tokC, tokA),
      makeSimEdge("p7-cw", addr(0x207), tokC, WETH),
      makeSimEdge("p7-wc", addr(0x207), WETH, tokC),
    ];
    // Add 300 more realistic two-pool tokens to exercise non-trivial graph projection.
    const allTokens: string[] = [WETH, tokA, tokB, tokC];
    for (let i = 0; i < 150; i++) {
      const tok = addr(0x5000 + i);
      allTokens.push(tok);
      const pool1 = addr(0x6000 + i * 2);
      const pool2 = addr(0x6000 + i * 2 + 1);
      edgeList.push(
        makeSimEdge(`bg1-in-${i}`, pool1, WETH, tok),
        makeSimEdge(`bg1-out-${i}`, pool1, tok, WETH),
        makeSimEdge(`bg2-in-${i}`, pool2, WETH, tok),
        makeSimEdge(`bg2-out-${i}`, pool2, tok, WETH),
      );
    }
    const edges = Object.freeze(edgeList);
    const rates = new Map<string, { num: bigint; den: bigint; variantId?: string }>();
    for (const e of edges) {
      rates.set(blockScanEdgeKey(e), { num: 100n, den: 100n, variantId: "var-a" });
    }
    // Give tokA and tokB distinct realistic spreads across pools.
    rates.set(blockScanEdgeKey(edges[0]!), { num: 2000n, den: 1000n, variantId: "var-a" });
    rates.set(blockScanEdgeKey(edges[1]!), { num: 500n, den: 1000n, variantId: "var-a" });
    rates.set(blockScanEdgeKey(edges[2]!), { num: 2050n, den: 1000n, variantId: "var-a" });
    rates.set(blockScanEdgeKey(edges[3]!), { num: 495n, den: 1000n, variantId: "var-a" });

    const sink = await initBlockScanEnumerationSolverTelemetry({
      path: routesPath,
      midHistoryPath: historyPath,
      eventsPath,
      runId: "wave-a-a01-parity",
      queueCredits: 16,
      minFreeBytes: 1,
    });
    const incOverlay = new BackrunOverlayGraph();
    const snapshots: EffectiveMidSnapshot[] = [];
    const steadyOverlayDeltaMs: number[] = [];

    try {
      const rawMids = new Map<string, RouteVenueMid>([
        [blockScanEdgeKey(edges[0]!), makeRawMid(2.0)],
      ]);

      // Block 1000: baseline
      const snap0 = await buildSimulatedSnapshot({ block: 1000, edges, ratesByEdgeId: rates });
      snapshots.push(snap0);
      const pub0: StrictPricingPublication = Object.freeze({
        kind: "baseline",
        graphFingerprint: "graph-a01",
        snapshot: makePricingInput(1000, edges, rawMids, { effectiveMids: snap0 }),
      });
      sink.recordPricing(pub0);
      assert.equal(incOverlay.applyPricing(pub0.snapshot).mode, "initial");

      // Blocks 1001..1004: consecutive incremental deltas touching different pools
      const touchSchedule: Array<{
        readonly block: number;
        readonly poolAddr: string;
        readonly edgeIdx: number;
        readonly num: bigint;
        readonly den: bigint;
      }> = [
        { block: 1001, poolAddr: addr(0x201), edgeIdx: 0, num: 2120n, den: 1000n },
        { block: 1002, poolAddr: addr(0x203), edgeIdx: 4, num: 1080n, den: 1000n },
        { block: 1003, poolAddr: addr(0x202), edgeIdx: 2, num: 2200n, den: 1000n },
        { block: 1004, poolAddr: addr(0x205), edgeIdx: 8, num: 530n, den: 1000n },
        { block: 1005, poolAddr: addr(0x206), edgeIdx: 10, num: 1140n, den: 1000n },
      ];

      let prevSnap = snap0;
      for (let stepIdx = 0; stepIdx < touchSchedule.length; stepIdx++) {
        const step = touchSchedule[stepIdx]!;
        rates.set(blockScanEdgeKey(edges[step.edgeIdx]!), {
          num: step.num,
          den: step.den,
          variantId: "var-a",
        });
        const touched = new Set([step.poolAddr.toLowerCase()]);
        const nextSnap = await buildSimulatedSnapshot({
          block: step.block,
          edges,
          ratesByEdgeId: rates,
          previous: prevSnap,
          touchedStateKeys: touched,
          usePoolPlan: true,
        });
        snapshots.push(nextSnap);
        const updatedMid = makeRawMid(Number(step.num) / Number(step.den));
        rawMids.set(blockScanEdgeKey(edges[step.edgeIdx]!), updatedMid);
        const deltaPub: StrictPricingPublication = Object.freeze({
          kind: "delta",
          graphFingerprint: "graph-a01",
          previousGeneration: step.block - 1,
          previousSourceBlock: step.block - 1,
          previousSourceBlockHash: blockHash(step.block - 1),
          updates: [[blockScanEdgeKey(edges[step.edgeIdx]!), updatedMid]],
          removals: [],
          snapshot: makePricingInput(step.block, edges, new Map(rawMids), {
            effectiveMids: nextSnap,
          }),
        });
        const tTel = performance.now();
        sink.recordPricing(deltaPub);
        const telMs = performance.now() - tTel;
        assert.ok(telMs < 15, `block ${step.block} recordPricing took ${telMs.toFixed(2)}ms (>=15ms)`);

        const tOverlay = performance.now();
        const ovRes = incOverlay.applyPricing(deltaPub.snapshot);
        const ovMs = performance.now() - tOverlay;
        assert.equal(ovRes.mode, "delta");
        // Skip very first cold-JIT delta (stepIdx === 0) for strict <5ms steady-state gate.
        if (stepIdx > 0) {
          steadyOverlayDeltaMs.push(ovMs);
          assert.ok(ovMs < 5, `block ${step.block} overlay applyPricing took ${ovMs.toFixed(2)}ms (>=5ms)`);
        }

        // Full rebuild oracle at the exact same block
        const fullOverlay = new BackrunOverlayGraph();
        fullOverlay.applyPricing(deltaPub.snapshot);
        assertOverlayParity(incOverlay, fullOverlay, edges, allTokens, `A01 block ${step.block}`);

        // Enumerate post-victim parity on updated edge
        const victimUpdate = {
          edgeId: blockScanEdgeKey(edges[0]!),
          amountIn: UNIT,
          amountOut: (UNIT * 2600n) / 1000n,
        };
        const incEnum = incOverlay.enumerateWithPostVictimOverlay([victimUpdate], { maxHops: 4 });
        const fullEnum = fullOverlay.enumerateWithPostVictimOverlay([victimUpdate], { maxHops: 4 });
        assert.deepEqual(
          incEnum.candidates.map((c) => ({ edgeIds: c.edgeIds, spreadNum: c.spreadNum, spreadDen: c.spreadDen })),
          fullEnum.candidates.map((c) => ({ edgeIds: c.edgeIds, spreadNum: c.spreadNum, spreadDen: c.spreadDen })),
          `A01 block ${step.block}: enumerateWithPostVictimOverlay mismatch`,
        );

        prevSnap = nextSnap;
      }
      await sink.shutdown(10_000);
      assert.equal(sink.telemetry().failed, false);
      assert.equal(sink.telemetry().effectiveBaselines, 1);
      assert.equal(sink.telemetry().effectiveDeltas, touchSchedule.length);

      const records = await readJsonl(historyPath);
      assert.equal(records.length, 1 + touchSchedule.length);
      const replay = new EffectiveMidHistoryReplay();
      const rankReplay = new HistoricalRankingHistoryReplay();
      for (let i = 0; i < snapshots.length; i++) {
        const rec = records[i]!;
        if (i > 0) {
          assert.equal((rec.effective_mids as JsonRecord).encoding, "delta");
          assert.equal(Object.hasOwn(rec.effective_mids as JsonRecord, "rows"), false);
        }
        const replayed = replay.apply(rec.effective_mids);
        const expected = expectedFullEffectiveRecord(snapshots[i]!);
        assert.deepEqual(replayed, expected, `A01 telemetry parity mismatch at block index ${i}`);

        const restoredRank = rankReplay.applyRecord(rec)!;
        const actualRank = effectiveHistoricalRankingById(snapshots[i]!, edges) ?? new Map();
        assert.equal(restoredRank.size, actualRank.size, `A01 ranking parity mismatch at block index ${i}`);
      }
    } finally {
      await sink.shutdown(1_000);
    }

    // Part 2: 96,000-row production-scale native + synthetic cut-block delta timing (< 15ms!)
    const scaleEventsPath = join(directory, "scale-events.jsonl");
    const scaleHistoryPath = join(directory, "scale-mids.jsonl");
    const scaleRoutesPath = join(directory, "scale-routes.jsonl");
    await writeFile(scaleEventsPath, "");
    const scaleSink = await initBlockScanEnumerationSolverTelemetry({
      path: scaleRoutesPath,
      midHistoryPath: scaleHistoryPath,
      eventsPath: scaleEventsPath,
      runId: "wave-a-96k-scale",
      minFreeBytes: 1,
    });
    try {
      // Build a real 96,000-edge frozen graph using buildEffectiveMids (exact production steady-state path!).
      const N = 96_000;
      const scaleEdgeList: TokenEdge[] = new Array(N);
      const scaleStateKeys = new Map<string, string>();
      const raw = new Map<string, RouteVenueMid>();
      const sharedRaw = makeRawMid(2.0);
      for (let i = 0; i < N; i++) {
        const pool = addr(0x200000 + (i >> 1));
        const tok = addr(0x100000 + (i >> 1));
        const isIn = (i & 1) === 0;
        const e = makeSimEdge(`s${i}`, pool, isIn ? WETH : tok, isIn ? tok : WETH, pool);
        scaleEdgeList[i] = e;
        const k = blockScanEdgeKey(e);
        scaleStateKeys.set(k, pool);
        raw.set(k, sharedRaw);
      }
      const scaleEdges = Object.freeze(scaleEdgeList);
      const frozenStateKeys = Object.freeze(scaleStateKeys);
      const planOwner = {};
      const dirtyCount = 350;
      const dirtyPools = new Set<string>();
      const dirtyEdgeIds = new Set<string>();
      for (let i = 0; i < dirtyCount; i++) {
        const e = scaleEdges[i]!;
        dirtyPools.add((e.stateResourceKey ?? e.target).toLowerCase());
        dirtyEdgeIds.add(blockScanEdgeKey(e));
      }
      // Build 96k baseline cleanly using non-sim fast quoting (first 400 quoted, rest missing-valuation -> full 96k table!).
      const basePricing = {
        generation: 1,
        sourceBlock: 20_000_000,
        sourceBlockHash: blockHash(20_000_000),
        graph: { edges: scaleEdges },
        mids: raw,
        coverage: { resolvedEdgeKeys: [] },
        pricingStateKeyByEdgeKey: frozenStateKeys,
      } as unknown as StrictPricingPublication["snapshot"];
      const baseSnap = await buildEffectiveMids({
        pricing: basePricing,
        weth: WETH,
        gasCostWei: null,
        fixedWethInput: UNIT,
        enumerationSpreadBps: 100,
        control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 120_000 },
        concurrency: 64,
        disabledEdgeIds: (() => {
          // Keep first 2000 edges active so baseline builds in <1s while retaining all 96,000 rows!
          const disabled = new Set<string>();
          for (let i = 2_000; i < N; i++) disabled.add(blockScanEdgeKey(scaleEdges[i]!));
          return disabled;
        })(),
        poolPriceRefreshPlan: {
          planOwner,
          shouldRefresh: () => true,
          candidateRefreshEdgeIds: () => dirtyEdgeIds,
        },
        quote: async (req) => {
          const id = blockScanEdgeKey(req.edge);
          const amountOut = req.amountIn * 2n;
          const provisional: EffectiveMidRow = {
            edgeId: id,
            instanceKey: edgeInstanceKey(req.edge),
            tokenIn: req.edge.tokenIn.toLowerCase(),
            tokenOut: req.edge.tokenOut.toLowerCase(),
            amountIn: req.amountIn,
            amountOut,
            amountSpent: req.amountIn,
            pricingMethod: "startup-simulation",
            effectiveMid: 2,
            status: "quoted",
            quotedAt: req.source,
          };
          const receiptHash = effectiveExecutionReceiptHash(
            provisional,
            req.reference,
            req.maxInputPathHops,
            req.source.number + 1,
            SCRIPT_HASH,
            "v1",
          );
          return {
            source: req.source,
            amountIn: req.amountIn,
            amountOut,
            amountSpent: req.amountIn,
            pricingMethod: "startup-simulation",
            executionVerification: {
              kind: "startup-simulation",
              variantId: "v1",
              targetBlock: req.source.number + 1,
              scriptHash: SCRIPT_HASH,
              receiptHash,
            },
          };
        },
      });
      assert.equal(baseSnap.rows.size, N);

      scaleSink.recordPricing({
        kind: "baseline",
        graphFingerprint: "prod-96k",
        snapshot: { ...basePricing, effectiveMids: baseSnap },
      });
      await waitFor(() => scaleSink.telemetry().acknowledged === 1, 30_000);

      // Build consecutive native 96,000-row delta refreshing 350 dirty edges via buildEffectiveMids!
      const nextPricing = {
        generation: 2,
        sourceBlock: 20_000_001,
        sourceBlockHash: blockHash(20_000_001),
        graph: { edges: scaleEdges },
        mids: raw,
        coverage: { resolvedEdgeKeys: [] },
        pricingStateKeyByEdgeKey: frozenStateKeys,
      } as unknown as StrictPricingPublication["snapshot"];
      const disabledRest = new Set<string>();
      for (let i = 2_000; i < N; i++) disabledRest.add(blockScanEdgeKey(scaleEdges[i]!));
      const deltaSnap = await buildEffectiveMids({
        pricing: nextPricing,
        weth: WETH,
        gasCostWei: null,
        fixedWethInput: UNIT,
        enumerationSpreadBps: 100,
        control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 120_000 },
        concurrency: 64,
        previous: baseSnap,
        touchedStateKeys: dirtyPools,
        disabledEdgeIds: disabledRest,
        poolPriceRefreshPlan: {
          planOwner,
          shouldRefresh: (edge) =>
            dirtyPools.has((edge.stateResourceKey ?? edge.target).toLowerCase()),
          candidateRefreshEdgeIds: () => dirtyEdgeIds,
        },
        quote: async (req) => {
          const id = blockScanEdgeKey(req.edge);
          const amountOut = req.amountIn * 2n + 10_000n;
          const provisional: EffectiveMidRow = {
            edgeId: id,
            instanceKey: edgeInstanceKey(req.edge),
            tokenIn: req.edge.tokenIn.toLowerCase(),
            tokenOut: req.edge.tokenOut.toLowerCase(),
            amountIn: req.amountIn,
            amountOut,
            amountSpent: req.amountIn,
            pricingMethod: "startup-simulation",
            effectiveMid: Number(amountOut) / Number(req.amountIn),
            status: "quoted",
            quotedAt: req.source,
          };
          const receiptHash = effectiveExecutionReceiptHash(
            provisional,
            req.reference,
            req.maxInputPathHops,
            req.source.number + 1,
            SCRIPT_HASH,
            "v1",
          );
          return {
            source: req.source,
            amountIn: req.amountIn,
            amountOut,
            amountSpent: req.amountIn,
            pricingMethod: "startup-simulation",
            executionVerification: {
              kind: "startup-simulation",
              variantId: "v1",
              targetBlock: req.source.number + 1,
              scriptHash: SCRIPT_HASH,
              receiptHash,
            },
          };
        },
      });
      assert.equal(deltaSnap.rows.size, N);

      const tDelta = performance.now();
      scaleSink.recordPricing({
        kind: "delta",
        graphFingerprint: "prod-96k",
        previousGeneration: 1,
        previousSourceBlock: 20_000_000,
        previousSourceBlockHash: blockHash(20_000_000),
        updates: [],
        removals: [],
        snapshot: { ...nextPricing, effectiveMids: deltaSnap },
      });
      const deltaEnqueueMs = performance.now() - tDelta;
      await scaleSink.shutdown(15_000);
      assert.equal(scaleSink.telemetry().failed, false);
      assert.equal(scaleSink.telemetry().effectiveDeltas, 1);
      assert.ok(
        deltaEnqueueMs < 15,
        `96k-row native delta recordPricing took ${deltaEnqueueMs.toFixed(2)}ms (must be < 15ms)`,
      );
      const scaleRecords = await readJsonl(scaleHistoryPath);
      assert.equal(scaleRecords.length, 2);
      const deltaUpdatesCount = ((scaleRecords[1]!.effective_mids as JsonRecord).updates as unknown[]).length;
      assert.ok(deltaUpdatesCount >= dirtyCount, `expected >= ${dirtyCount} updated rows, got ${deltaUpdatesCount}`);
      const maxOverlayMs = Math.max(...steadyOverlayDeltaMs);
      console.log(
        `[wave-a-a01-timing] 96k_native_telemetry_delta_ms=${deltaEnqueueMs.toFixed(2)} ` +
          `delta_rows=${deltaUpdatesCount} overlay_steady_max_ms=${maxOverlayMs.toFixed(2)}`,
      );
    } finally {
      await scaleSink.shutdown(1_000);
    }
  });
});

test("A02: Raw Mid unchanged (empty raw delta) while Effective Mid changed — zero missed updates", async () => {
  await withTempDir(async (directory) => {
    const eventsPath = join(directory, "events.jsonl");
    const historyPath = join(directory, "mids.jsonl");
    await writeFile(eventsPath, "");
    const sink = await initBlockScanEnumerationSolverTelemetry({
      path: join(directory, "routes.jsonl"),
      midHistoryPath: historyPath,
      eventsPath,
      runId: "wave-a-a02-raw-unchanged",
      minFreeBytes: 1,
    });
    const tokA = addr(0x301);
    const tokB = addr(0x302);
    const edges = Object.freeze([
      makeSimEdge("a2-1", addr(0x311), WETH, tokA),
      makeSimEdge("a2-2", addr(0x312), tokA, WETH),
      makeSimEdge("a2-3", addr(0x313), WETH, tokB),
      makeSimEdge("a2-4", addr(0x314), tokB, WETH),
    ]);
    const idEdge0 = blockScanEdgeKey(edges[0]!);
    const idUntouched = blockScanEdgeKey(edges[2]!);
    const rawMids = new Map<string, RouteVenueMid>([
      [idEdge0, makeRawMid(1.01)],
      [blockScanEdgeKey(edges[1]!), makeRawMid(1.0)],
      [idUntouched, makeRawMid(1.0)],
      [blockScanEdgeKey(edges[3]!), makeRawMid(1.0)],
    ]);
    const incOverlay = new BackrunOverlayGraph();
    try {
      const rates = new Map([
        [idEdge0, { num: 101n, den: 100n, variantId: "var-a" }],
        [blockScanEdgeKey(edges[1]!), { num: 100n, den: 100n, variantId: "var-a" }],
        [idUntouched, { num: 100n, den: 100n, variantId: "var-a" }],
        [blockScanEdgeKey(edges[3]!), { num: 100n, den: 100n, variantId: "var-a" }],
      ]);
      const snap0 = await buildSimulatedSnapshot({ block: 2000, edges, ratesByEdgeId: rates });
      const pub0: StrictPricingPublication = Object.freeze({
        kind: "baseline",
        graphFingerprint: "graph-a02",
        snapshot: makePricingInput(2000, edges, rawMids, { effectiveMids: snap0 }),
      });
      sink.recordPricing(pub0);
      incOverlay.applyPricing(pub0.snapshot);

      // Block 2001: Raw mids completely UNCHANGED (updates: [], removals: []),
      // but Effective Mid on edge 0 jumps from 1.01 to 1.03 (crossing >100bps threshold!).
      rates.set(idEdge0, { num: 103n, den: 100n, variantId: "var-a" });
      const snap1 = await buildSimulatedSnapshot({
        block: 2001,
        edges,
        ratesByEdgeId: rates,
        previous: snap0,
        touchedStateKeys: new Set([addr(0x311).toLowerCase()]),
        usePoolPlan: false,
      });
      const pub1: StrictPricingPublication = Object.freeze({
        kind: "delta",
        graphFingerprint: "graph-a02",
        previousGeneration: 2000,
        previousSourceBlock: 2000,
        previousSourceBlockHash: blockHash(2000),
        updates: [],
        removals: [],
        snapshot: makePricingInput(2001, edges, rawMids, { effectiveMids: snap1 }),
      });
      sink.recordPricing(pub1);
      const ovRes = incOverlay.applyPricing(pub1.snapshot);
      assert.equal(ovRes.mode, "delta");
      assert.ok(ovRes.applied >= 1);

      await sink.shutdown(10_000);
      const records = await readJsonl(historyPath);
      assert.equal(records.length, 2);
      assert.equal(records[1]!.update_count, 0);
      assert.equal(records[1]!.removal_count, 0);
      const effDelta = records[1]!.effective_mids as JsonRecord;
      assert.equal(effDelta.encoding, "delta");
      const updatedKeys = new Set(
        (effDelta.updates as Array<[string, JsonRecord]>).map(([k]) => k),
      );
      assert.equal(updatedKeys.has(idEdge0), true, "changed effective mid must be present in delta");
      assert.equal(updatedKeys.has(idUntouched), false, "unchanged carried effective mid must stay out of delta");
      assert.equal((effDelta.summary as JsonRecord).pairs_above_threshold, 1);

      const replay = new EffectiveMidHistoryReplay();
      replay.apply(records[0]!.effective_mids);
      const restored = replay.apply(records[1]!.effective_mids);
      assert.deepEqual(restored, expectedFullEffectiveRecord(snap1));
      assert.equal(
        incOverlay.getQuote(idEdge0)?.amountOut,
        (UNIT * 103n) / 100n,
      );
    } finally {
      await sink.shutdown(1_000);
    }
  });
});

test("A03: Historical Ranking independent change — rank & members identical across telemetry and overlay", async () => {
  await withTempDir(async (directory) => {
    const eventsPath = join(directory, "events.jsonl");
    const historyPath = join(directory, "mids.jsonl");
    await writeFile(eventsPath, "");
    const sink = await initBlockScanEnumerationSolverTelemetry({
      path: join(directory, "routes.jsonl"),
      midHistoryPath: historyPath,
      eventsPath,
      runId: "wave-a-a03-historical-ranking",
      minFreeBytes: 1,
    });
    const tokA = addr(0x401);
    const tokB = addr(0x402);
    const poolBridge1 = addr(0x411);
    const poolBridge2 = addr(0x412);
    const poolDownstream1 = addr(0x413);
    const poolDownstream2 = addr(0x414);
    const poolReturn1 = addr(0x415);
    const poolReturn2 = addr(0x416);
    // Directed cycle topology WETH -> tokA -> tokB -> WETH (no alternate funding path into tokA).
    const edges = Object.freeze([
      makeSimEdge("bridge1-in", poolBridge1, WETH, tokA),
      makeSimEdge("bridge1-out", poolBridge1, tokA, WETH),
      makeSimEdge("bridge2-in", poolBridge2, WETH, tokA),
      makeSimEdge("bridge2-out", poolBridge2, tokA, WETH),
      makeSimEdge("down1-ab", poolDownstream1, tokA, tokB),
      makeSimEdge("down2-ab", poolDownstream2, tokA, tokB),
      makeSimEdge("ret1-bw", poolReturn1, tokB, WETH),
      makeSimEdge("ret2-bw", poolReturn2, tokB, WETH),
    ]);
    const idBridge1In = blockScanEdgeKey(edges[0]!);
    const idBridge1Out = blockScanEdgeKey(edges[1]!);
    const idBridge2In = blockScanEdgeKey(edges[2]!);
    const idBridge2Out = blockScanEdgeKey(edges[3]!);
    const idDownAb = blockScanEdgeKey(edges[4]!);
    const rates = new Map<string, { num: bigint; den: bigint; variantId?: string }>([
      [idBridge1In, { num: 200n, den: 100n, variantId: "var-rank-1" }],
      [idBridge1Out, { num: 50n, den: 100n, variantId: "var-rank-1" }],
      [idBridge2In, { num: 200n, den: 100n, variantId: "var-rank-1" }],
      [idBridge2Out, { num: 50n, den: 100n, variantId: "var-rank-1" }],
      [idDownAb, { num: 300n, den: 100n, variantId: "var-rank-1" }],
      [blockScanEdgeKey(edges[5]!), { num: 295n, den: 100n, variantId: "var-rank-1" }],
      [blockScanEdgeKey(edges[6]!), { num: 17n, den: 100n, variantId: "var-rank-1" }],
      [blockScanEdgeKey(edges[7]!), { num: 17n, den: 100n, variantId: "var-rank-1" }],
    ]);
    const incOverlay = new BackrunOverlayGraph();
    const rawMids = new Map<string, RouteVenueMid>();
    const snapshots: EffectiveMidSnapshot[] = [];

    try {
      // Block 3000: all 8 edges quoted cleanly, 0 historical ranking hints.
      const snap0 = await buildSimulatedSnapshot({
        block: 3000,
        edges,
        ratesByEdgeId: rates,
        enableHistoricalRanking: true,
      });
      assert.equal(effectiveHistoricalRankingById(snap0, edges)?.size ?? 0, 0);
      snapshots.push(snap0);
      const pub0: StrictPricingPublication = Object.freeze({
        kind: "baseline",
        graphFingerprint: "graph-a03",
        snapshot: makePricingInput(3000, edges, rawMids, { effectiveMids: snap0 }),
      });
      sink.recordPricing(pub0);
      incOverlay.applyPricing(pub0.snapshot);

      // Block 3001: both WETH->tokA bridge pools fail to quote (touched), downstream pool untouched ->
      // `down1-ab` loses WETH prefix -> status becomes `missing-valuation` AND enters historicalRanking!
      const failedBridges = new Set([idBridge1In, idBridge1Out, idBridge2In, idBridge2Out]);
      const snap1 = await buildSimulatedSnapshot({
        block: 3001,
        edges,
        ratesByEdgeId: rates,
        failedEdgeIds: failedBridges,
        previous: snap0,
        touchedStateKeys: new Set([poolBridge1.toLowerCase(), poolBridge2.toLowerCase()]),
        enableHistoricalRanking: true,
        usePoolPlan: false,
      });
      const rank1 = effectiveHistoricalRankingById(snap1, edges);
      assert.ok(rank1 && rank1.has(idDownAb), "expected down1-ab to become a historical ranking hint at block 3001");
      assert.equal(snap1.rows.get(idDownAb)?.status, "missing-valuation");
      snapshots.push(snap1);
      const pub1: StrictPricingPublication = Object.freeze({
        kind: "delta",
        graphFingerprint: "graph-a03",
        previousGeneration: 3000,
        previousSourceBlock: 3000,
        previousSourceBlockHash: blockHash(3000),
        updates: [],
        removals: [],
        snapshot: makePricingInput(3001, edges, rawMids, { effectiveMids: snap1 }),
      });
      sink.recordPricing(pub1);
      incOverlay.applyPricing(pub1.snapshot);
      const full1 = new BackrunOverlayGraph();
      full1.applyPricing(pub1.snapshot);
      assertOverlayParity(incOverlay, full1, edges, [WETH, tokA, tokB], "A03 block 3001");
      assert.equal(incOverlay.getQuote(idDownAb)?.historical, true);

      // Block 3002: downstream pool 1 itself is now touched while bridges are STILL failed ->
      // `down1-ab` row stays `missing-valuation` (UNCHANGED!), yet its historical ranking hint is REMOVED!
      const snap2 = await buildSimulatedSnapshot({
        block: 3002,
        edges,
        ratesByEdgeId: rates,
        failedEdgeIds: failedBridges,
        previous: snap1,
        touchedStateKeys: new Set([poolDownstream1.toLowerCase()]),
        enableHistoricalRanking: true,
        usePoolPlan: false,
      });
      const rank2 = effectiveHistoricalRankingById(snap2, edges);
      assert.equal(snap2.rows.get(idDownAb)?.status, "missing-valuation");
      assert.equal(rank2?.has(idDownAb) ?? false, false, "expected down1-ab ranking hint removed at block 3002");
      snapshots.push(snap2);
      const pub2: StrictPricingPublication = Object.freeze({
        kind: "delta",
        graphFingerprint: "graph-a03",
        previousGeneration: 3001,
        previousSourceBlock: 3001,
        previousSourceBlockHash: blockHash(3001),
        updates: [],
        removals: [],
        snapshot: makePricingInput(3002, edges, rawMids, { effectiveMids: snap2 }),
      });
      sink.recordPricing(pub2);
      incOverlay.applyPricing(pub2.snapshot);
      const full2 = new BackrunOverlayGraph();
      full2.applyPricing(pub2.snapshot);
      assertOverlayParity(incOverlay, full2, edges, [WETH, tokA, tokB], "A03 block 3002");
      assert.equal(incOverlay.getQuote(idDownAb), undefined);

      // Block 3003: bridges and downstream1 recover cleanly (full wave propagation).
      const snap3 = await buildSimulatedSnapshot({
        block: 3003,
        edges,
        ratesByEdgeId: rates,
        previous: snap2,
        touchedStateKeys: new Set([
          poolBridge1.toLowerCase(),
          poolBridge2.toLowerCase(),
          poolDownstream1.toLowerCase(),
          poolDownstream2.toLowerCase(),
          poolReturn1.toLowerCase(),
          poolReturn2.toLowerCase(),
        ]),
        enableHistoricalRanking: true,
        usePoolPlan: false,
      });
      assert.equal(snap3.rows.get(idDownAb)?.status, "quoted");
      assert.equal(effectiveHistoricalRankingById(snap3, edges)?.size ?? 0, 0);
      snapshots.push(snap3);
      const pub3: StrictPricingPublication = Object.freeze({
        kind: "delta",
        graphFingerprint: "graph-a03",
        previousGeneration: 3002,
        previousSourceBlock: 3002,
        previousSourceBlockHash: blockHash(3002),
        updates: [],
        removals: [],
        snapshot: makePricingInput(3003, edges, rawMids, { effectiveMids: snap3 }),
      });
      sink.recordPricing(pub3);
      incOverlay.applyPricing(pub3.snapshot);
      const full3 = new BackrunOverlayGraph();
      full3.applyPricing(pub3.snapshot);
      assertOverlayParity(incOverlay, full3, edges, [WETH, tokA, tokB], "A03 block 3003");
      assert.equal(incOverlay.getQuote(idDownAb)?.historical, undefined);

      await sink.shutdown(10_000);
      assert.equal(sink.telemetry().failed, false);

      const records = await readJsonl(historyPath);
      assert.equal(records.length, 4);

      // Verify block 3002 emitted independent effective_historical_ranking delta removal even with 0 row updates!
      const eff2 = records[2]!.effective_mids as JsonRecord;
      assert.equal(eff2.encoding, "delta");
      assert.deepEqual(eff2.updates, []);
      assert.deepEqual(eff2.removals, []);
      const rankDelta2 = records[2]!.effective_historical_ranking as JsonRecord;
      assert.equal(rankDelta2.encoding, "delta");
      assert.deepEqual(rankDelta2.updates, []);
      assert.deepEqual(rankDelta2.removals, [idDownAb]);

      // Replay both EffectiveMidHistoryReplay and HistoricalRankingHistoryReplay across all 4 blocks!
      const midReplay = new EffectiveMidHistoryReplay();
      const rankReplay = new HistoricalRankingHistoryReplay();
      for (let i = 0; i < snapshots.length; i++) {
        const rec = records[i]!;
        const restoredMid = midReplay.apply(rec.effective_mids)!;
        const expectedMid = expectedFullEffectiveRecord(snapshots[i]!);
        assert.deepEqual(restoredMid, expectedMid, `A03 effective_mids parity mismatch at block index ${i}`);

        const restoredRank = rankReplay.applyRecord(rec)!;
        const actualRankMap = effectiveHistoricalRankingById(snapshots[i]!, edges) ?? new Map();
        assert.equal(restoredRank.size, actualRankMap.size, `A03 ranking size mismatch at block index ${i}`);
        for (const [edgeId, entry] of actualRankMap) {
          const got: CompactHistoricalRankingEntry | undefined = restoredRank.get(edgeId);
          assert.ok(got, `A03 missing ranking member ${edgeId} at block index ${i}`);
          assert.equal(got.amount_in, entry.hint.amountIn.toString());
          assert.equal(got.amount_out, entry.hint.amountOut.toString());
          assert.equal(got.effective_mid, entry.hint.effectiveMid);
          assert.equal(got.receipt_hash, entry.hint.receiptHash);
          assert.equal(got.variant_id, entry.hint.variantId);
          assert.deepEqual(got.quoted_at, entry.hint.quotedAt);
        }
      }
    } finally {
      await sink.shutdown(1_000);
    }
  });
});

test("A04: delete, restore (including unmarked->marked bridge restore), and execution variant switch with zero stale residue", async () => {
  await withTempDir(async (directory) => {
    const eventsPath = join(directory, "events.jsonl");
    const historyPath = join(directory, "mids.jsonl");
    await writeFile(eventsPath, "");
    const sink = await initBlockScanEnumerationSolverTelemetry({
      path: join(directory, "routes.jsonl"),
      midHistoryPath: historyPath,
      eventsPath,
      runId: "wave-a-a04-delete-restore-variant",
      minFreeBytes: 1,
    });
    const tokA = addr(0x501);
    const tokB = addr(0x502);
    const poolBridge1 = addr(0x511);
    const poolBridge2 = addr(0x512);
    const poolMid1 = addr(0x513);
    const poolMid2 = addr(0x514);
    const edges = Object.freeze([
      makeSimEdge("b1-wa", poolBridge1, WETH, tokA),
      makeSimEdge("b1-aw", poolBridge1, tokA, WETH),
      makeSimEdge("b2-wa", poolBridge2, WETH, tokA),
      makeSimEdge("b2-aw", poolBridge2, tokA, WETH),
      makeSimEdge("m1-ab", poolMid1, tokA, tokB),
      makeSimEdge("m1-ba", poolMid1, tokB, tokA),
      makeSimEdge("m2-ab", poolMid2, tokA, tokB),
      makeSimEdge("m2-ba", poolMid2, tokB, tokA),
    ]);
    const idB1Wa = blockScanEdgeKey(edges[0]!);
    const idB1Aw = blockScanEdgeKey(edges[1]!);
    const idB2Wa = blockScanEdgeKey(edges[2]!);
    const idB2Aw = blockScanEdgeKey(edges[3]!);
    const idM1Ab = blockScanEdgeKey(edges[4]!);
    const idM2Ba = blockScanEdgeKey(edges[7]!);

    const rates = new Map<string, { num: bigint; den: bigint; variantId: string }>([
      [idB1Wa, { num: 2000n, den: 1000n, variantId: "variant-v1" }],
      [idB1Aw, { num: 500n, den: 1000n, variantId: "variant-v1" }],
      [idB2Wa, { num: 2000n, den: 1000n, variantId: "variant-v1" }],
      [idB2Aw, { num: 500n, den: 1000n, variantId: "variant-v1" }],
      [idM1Ab, { num: 1500n, den: 1000n, variantId: "variant-v1" }],
      [blockScanEdgeKey(edges[5]!), { num: 660n, den: 1000n, variantId: "variant-v1" }],
      [blockScanEdgeKey(edges[6]!), { num: 1500n, den: 1000n, variantId: "variant-v1" }],
      [idM2Ba, { num: 700n, den: 1000n, variantId: "variant-v1" }],
    ]);

    const incOverlay = new BackrunOverlayGraph();
    const rawMids = new Map<string, RouteVenueMid>();
    const snapshots: EffectiveMidSnapshot[] = [];

    try {
      // Block 4000: baseline with variant-v1
      const snap0 = await buildSimulatedSnapshot({ block: 4000, edges, ratesByEdgeId: rates });
      snapshots.push(snap0);
      const pub0: StrictPricingPublication = Object.freeze({
        kind: "baseline",
        graphFingerprint: "graph-a04",
        snapshot: makePricingInput(4000, edges, rawMids, { effectiveMids: snap0 }),
      });
      sink.recordPricing(pub0);
      incOverlay.applyPricing(pub0.snapshot);
      assert.equal(incOverlay.getQuote(idB1Wa)?.variantId, "variant-v1");

      // Block 4001: Execution variant switch ONLY (identical amounts/mid, variant-v1 -> variant-v2)
      rates.set(idB1Wa, { num: 2000n, den: 1000n, variantId: "variant-v2" });
      const snap1 = await buildSimulatedSnapshot({
        block: 4001,
        edges,
        ratesByEdgeId: rates,
        previous: snap0,
        touchedStateKeys: new Set([poolBridge1.toLowerCase()]),
        usePoolPlan: true,
      });
      snapshots.push(snap1);
      const pub1: StrictPricingPublication = Object.freeze({
        kind: "delta",
        graphFingerprint: "graph-a04",
        previousGeneration: 4000,
        previousSourceBlock: 4000,
        previousSourceBlockHash: blockHash(4000),
        updates: [],
        removals: [],
        snapshot: makePricingInput(4001, edges, rawMids, { effectiveMids: snap1 }),
      });
      sink.recordPricing(pub1);
      incOverlay.applyPricing(pub1.snapshot);
      assert.equal(incOverlay.getQuote(idB1Wa)?.variantId, "variant-v2");
      const full1 = new BackrunOverlayGraph();
      full1.applyPricing(pub1.snapshot);
      assertOverlayParity(incOverlay, full1, edges, [WETH, tokA, tokB], "A04 block 4001 variant switch");

      // Block 4002: Delete BOTH WETH<->tokA bridge quotes so tokA and tokB lose WETH marks completely!
      // Also delete m1-ab outright from snapshot rows to exercise row removal + offer removal.
      const snap2Raw = await buildSimulatedSnapshot({
        block: 4002,
        edges,
        ratesByEdgeId: rates,
        failedEdgeIds: new Set([idB1Wa, idB1Aw, idB2Wa, idB2Aw]),
        previous: snap1,
        touchedStateKeys: new Set([poolBridge1.toLowerCase(), poolBridge2.toLowerCase()]),
        usePoolPlan: true,
      });
      // Simulate complete row deletion of m1-ab alongside bridge failure in a synthetic snapshot?
      // Keep snap2Raw native first so overlay exercises unmarked tokA/tokB while m1-ab/m2-ba stay quoted in another check!
      // Wait: in snap2Raw, tokA has no WETH funding so m1-ab becomes missing-valuation. Let's ALSO test direct
      // bridge deletion while m1-ab & m2-ba remain quoted (mark loss -> mark restore!) on overlay!
      snapshots.push(snap2Raw);
      const pub2: StrictPricingPublication = Object.freeze({
        kind: "delta",
        graphFingerprint: "graph-a04",
        previousGeneration: 4001,
        previousSourceBlock: 4001,
        previousSourceBlockHash: blockHash(4001),
        updates: [],
        removals: [],
        snapshot: makePricingInput(4002, edges, rawMids, { effectiveMids: snap2Raw }),
      });
      sink.recordPricing(pub2);
      incOverlay.applyPricing(pub2.snapshot);
      assert.equal(incOverlay.getTokenMark(tokA), undefined);
      assert.equal(incOverlay.getTokenMark(tokB), undefined);
      const full2 = new BackrunOverlayGraph();
      full2.applyPricing(pub2.snapshot);
      assertOverlayParity(incOverlay, full2, edges, [WETH, tokA, tokB], "A04 block 4002 delete");

      // Block 4003: Restore bridges & downstream quotes cleanly (full wave propagation).
      const snap3 = await buildSimulatedSnapshot({
        block: 4003,
        edges,
        ratesByEdgeId: rates,
        previous: snap2Raw,
        touchedStateKeys: new Set([
          poolBridge1.toLowerCase(),
          poolBridge2.toLowerCase(),
          poolMid1.toLowerCase(),
          poolMid2.toLowerCase(),
        ]),
        usePoolPlan: false,
      });
      snapshots.push(snap3);
      const pub3: StrictPricingPublication = Object.freeze({
        kind: "delta",
        graphFingerprint: "graph-a04",
        previousGeneration: 4002,
        previousSourceBlock: 4002,
        previousSourceBlockHash: blockHash(4002),
        updates: [],
        removals: [],
        snapshot: makePricingInput(4003, edges, rawMids, { effectiveMids: snap3 }),
      });
      sink.recordPricing(pub3);
      incOverlay.applyPricing(pub3.snapshot);
      const full3 = new BackrunOverlayGraph();
      full3.applyPricing(pub3.snapshot);
      assertOverlayParity(incOverlay, full3, edges, [WETH, tokA, tokB], "A04 block 4003 restore");
      assert.equal(incOverlay.getQuote(idB1Wa)?.variantId, "variant-v2");
      assert.ok(incOverlay.getTokenMark(tokA) !== undefined);
      assert.ok(incOverlay.getTokenMark(tokB) !== undefined);

      // Direct unmarked -> marked bridge restoration test where m1-ab & m2-ba remain quoted while bridges vanish & return!
      const nonSimEdges = Object.freeze([
        Object.freeze({ ...edges[0]!, executionVerification: undefined }),
        Object.freeze({ ...edges[1]!, executionVerification: undefined }),
        Object.freeze({ ...edges[2]!, executionVerification: undefined }),
        Object.freeze({ ...edges[3]!, executionVerification: undefined }),
        Object.freeze({ ...edges[4]!, executionVerification: undefined }),
        Object.freeze({ ...edges[5]!, executionVerification: undefined }),
        Object.freeze({ ...edges[6]!, executionVerification: undefined }),
        Object.freeze({ ...edges[7]!, executionVerification: undefined }),
      ]) as readonly TokenEdge[];
      const makeNonSimSnap = (block: number, omittedIds: ReadonlySet<string>): EffectiveMidSnapshot => {
        const src = { number: block, hash: blockHash(block), generation: block };
        const map = new Map<string, EffectiveMidRow>();
        for (const e of nonSimEdges) {
          const id = blockScanEdgeKey(e);
          if (omittedIds.has(id)) continue;
          const r = rates.get(id)!;
          const amountOut = (UNIT * r.num) / r.den;
          map.set(id, {
            edgeId: id,
            instanceKey: edgeInstanceKey(e),
            tokenIn: e.tokenIn,
            tokenOut: e.tokenOut,
            amountIn: UNIT,
            amountOut,
            effectiveMid: Number(amountOut) / Number(UNIT),
            status: "quoted",
            quotedAt: src,
          });
        }
        return {
          source: src,
          reference: "fixed",
          referenceWethInput: UNIT,
          rows: map,
          complete: true,
          wallMs: 1,
        };
      };
      const ovMarkInc = new BackrunOverlayGraph();
      // Step 1: all 8 edges quoted (tokA & tokB marked).
      ovMarkInc.applyPricing(
        makePricingInput(4100, nonSimEdges, new Map(), {
          effectiveMids: makeNonSimSnap(4100, new Set()),
        }),
      );
      // Step 2: remove all 4 WETH<->tokA bridges ONLY; tokA<->tokB stay quoted -> tokA & tokB lose marks & offer books clear!
      ovMarkInc.applyPricing(
        makePricingInput(4101, nonSimEdges, new Map(), {
          effectiveMids: makeNonSimSnap(4101, new Set([idB1Wa, idB1Aw, idB2Wa, idB2Aw])),
        }),
      );
      assert.equal(ovMarkInc.getTokenMark(tokA), undefined);
      assert.equal(ovMarkInc.getTokenMark(tokB), undefined);
      // Step 3: restore bridges ONLY (m1-ab & m2-ba quotes did NOT change!) -> m1-ab & m2-ba MUST regain offers & Rust hasValue!
      const restoredPub = makePricingInput(4102, nonSimEdges, new Map(), {
        effectiveMids: makeNonSimSnap(4102, new Set()),
      });
      ovMarkInc.applyPricing(restoredPub);
      const ovMarkFull = new BackrunOverlayGraph();
      ovMarkFull.applyPricing(restoredPub);
      assertOverlayParity(
        ovMarkInc,
        ovMarkFull,
        nonSimEdges,
        [WETH, tokA, tokB],
        "A04 unmarked->marked bridge restoration",
      );
      // Verify Rust enumeration finds the restored tokA->tokB->tokA cycle (proves hasValue=1 & offers restored!).
      const victimPulse = { edgeId: idM1Ab, amountIn: UNIT, amountOut: (UNIT * 1800n) / 1000n };
      const incRestoredCycles = ovMarkInc.enumerateWithPostVictimOverlay([victimPulse], {
        maxHops: 4,
        fundingTokens: [WETH, tokA],
      });
      const fullRestoredCycles = ovMarkFull.enumerateWithPostVictimOverlay([victimPulse], {
        maxHops: 4,
        fundingTokens: [WETH, tokA],
      });
      assert.ok(fullRestoredCycles.candidates.length > 0, "expected profitable cycle after bridge restore");
      assert.deepEqual(
        incRestoredCycles.candidates.map((c) => c.edgeIds),
        fullRestoredCycles.candidates.map((c) => c.edgeIds),
        "A04 incremental bridge restore must match fresh rebuild cycles identically",
      );

      await sink.shutdown(10_000);
      assert.equal(sink.telemetry().failed, false);

      const records = await readJsonl(historyPath);
      assert.equal(records.length, 4);
      const replay = new EffectiveMidHistoryReplay();
      for (let i = 0; i < snapshots.length; i++) {
        const restored = replay.apply(records[i]!.effective_mids)!;
        const expected = expectedFullEffectiveRecord(snapshots[i]!);
        assert.deepEqual(restored, expected, `A04 telemetry parity mismatch at block index ${i}`);
      }
      // Verify variant switch explicitly emitted in delta 1 with zero stale variant-v1
      const delta1Updates = new Map(
        ((records[1]!.effective_mids as JsonRecord).updates as Array<[string, JsonRecord]>),
      );
      assert.equal(delta1Updates.get(idB1Wa)?.variant_id, "variant-v2");
      // Verify block 4002 has zero stale quoted directions
      assert.equal(((records[2]!.effective_mids as JsonRecord).summary as JsonRecord).quoted, 0);
      assert.equal(((records[2]!.effective_mids as JsonRecord).summary as JsonRecord).comparable_pairs, 0);
    } finally {
      await sink.shutdown(1_000);
    }
  });
});

test("A05: reorg (same-height & regression), generation jump, graphFingerprint change, and dropped batch force full baseline recovery", async () => {
  await withTempDir(async (directory) => {
    const eventsPath = join(directory, "events.jsonl");
    const historyPath = join(directory, "mids.jsonl");
    await writeFile(eventsPath, "");
    const sink = await initBlockScanEnumerationSolverTelemetry({
      path: join(directory, "routes.jsonl"),
      midHistoryPath: historyPath,
      eventsPath,
      runId: "wave-a-a05-recovery",
      queueCredits: 1,
      minFreeBytes: 1,
    });

    const mkSnap = (
      block: number,
      gen: number,
      fork: number,
      mult: bigint,
    ): EffectiveMidSnapshot => {
      const src = { number: block, hash: blockHash(block, fork), generation: gen };
      const rows = new Map<string, EffectiveMidRow>([
        [
          "edge-a",
          Object.freeze({
            edgeId: "edge-a",
            instanceKey: "venue-a",
            tokenIn: addr(1),
            tokenOut: addr(2),
            amountIn: UNIT,
            amountOut: UNIT * mult,
            effectiveMid: Number(mult),
            status: "quoted",
            quotedAt: src,
          }),
        ],
        [
          "edge-b",
          Object.freeze({
            edgeId: "edge-b",
            instanceKey: "venue-b",
            tokenIn: addr(2),
            tokenOut: addr(1),
            amountIn: UNIT,
            amountOut: UNIT,
            effectiveMid: 1,
            status: "quoted",
            quotedAt: src,
          }),
        ],
      ]);
      return {
        source: src,
        reference: "gas",
        referenceWethInput: UNIT,
        rows,
        complete: true,
        wallMs: 2,
      };
    };

    const raw = new Map<string, RouteVenueMid>([["edge-a", makeRawMid(2)]]);
    const expectedSnaps: EffectiveMidSnapshot[] = [];

    try {
      // 0: Initial baseline at block 5000 gen 5000
      const s0 = mkSnap(5000, 5000, 0, 2n);
      expectedSnaps.push(s0);
      sink.recordPricing({
        kind: "baseline",
        graphFingerprint: "graph-v1",
        snapshot: {
          generation: 5000,
          sourceBlock: 5000,
          sourceBlockHash: blockHash(5000, 0),
          mids: raw,
          effectiveMids: s0,
        } as StrictPricingPublication["snapshot"],
      });
      await waitFor(() => sink.telemetry().acknowledged === 1);

      // 1: Normal consecutive delta at block 5001 gen 5001
      const s1 = mkSnap(5001, 5001, 0, 3n);
      expectedSnaps.push(s1);
      sink.recordPricing({
        kind: "delta",
        graphFingerprint: "graph-v1",
        previousGeneration: 5000,
        previousSourceBlock: 5000,
        previousSourceBlockHash: blockHash(5000, 0),
        updates: [],
        removals: [],
        snapshot: {
          generation: 5001,
          sourceBlock: 5001,
          sourceBlockHash: blockHash(5001, 0),
          mids: raw,
          effectiveMids: s1,
        } as StrictPricingPublication["snapshot"],
      });
      await waitFor(() => sink.telemetry().acknowledged === 2);

      // 2: Same-height reorg at block 5001 (fork=1 hash differs!) sent as kind="delta" -> MUST force full baseline!
      const s2 = mkSnap(5001, 5002, 1, 4n);
      expectedSnaps.push(s2);
      sink.recordPricing({
        kind: "delta",
        graphFingerprint: "graph-v1",
        previousGeneration: 5001,
        previousSourceBlock: 5001,
        previousSourceBlockHash: blockHash(5001, 0),
        updates: [],
        removals: [],
        snapshot: {
          generation: 5002,
          sourceBlock: 5001,
          sourceBlockHash: blockHash(5001, 1),
          mids: raw,
          effectiveMids: s2,
        } as StrictPricingPublication["snapshot"],
      });
      await waitFor(() => sink.telemetry().acknowledged === 3);

      // 3: Height regression reorg (block 5000 fork=2) sent as kind="delta" -> MUST force full baseline!
      const s3 = mkSnap(5000, 5003, 2, 5n);
      expectedSnaps.push(s3);
      sink.recordPricing({
        kind: "delta",
        graphFingerprint: "graph-v1",
        previousGeneration: 5002,
        previousSourceBlock: 5001,
        previousSourceBlockHash: blockHash(5001, 1),
        updates: [],
        removals: [],
        snapshot: {
          generation: 5003,
          sourceBlock: 5000,
          sourceBlockHash: blockHash(5000, 2),
          mids: raw,
          effectiveMids: s3,
        } as StrictPricingPublication["snapshot"],
      });
      await waitFor(() => sink.telemetry().acknowledged === 4);

      // 4: Generation jump (previousGeneration=5099 != 5003) -> MUST force full baseline!
      const s4 = mkSnap(5002, 5100, 2, 6n);
      expectedSnaps.push(s4);
      sink.recordPricing({
        kind: "delta",
        graphFingerprint: "graph-v1",
        previousGeneration: 5099,
        previousSourceBlock: 5000,
        previousSourceBlockHash: blockHash(5000, 2),
        updates: [],
        removals: [],
        snapshot: {
          generation: 5100,
          sourceBlock: 5002,
          sourceBlockHash: blockHash(5002, 2),
          mids: raw,
          effectiveMids: s4,
        } as StrictPricingPublication["snapshot"],
      });
      await waitFor(() => sink.telemetry().acknowledged === 5);

      // 5: Graph fingerprint change (graph-v1 -> graph-v2) -> MUST force full baseline!
      const s5 = mkSnap(5003, 5101, 2, 7n);
      expectedSnaps.push(s5);
      sink.recordPricing({
        kind: "delta",
        graphFingerprint: "graph-v2",
        previousGeneration: 5100,
        previousSourceBlock: 5002,
        previousSourceBlockHash: blockHash(5002, 2),
        updates: [],
        removals: [],
        snapshot: {
          generation: 5101,
          sourceBlock: 5003,
          sourceBlockHash: blockHash(5003, 2),
          mids: raw,
          effectiveMids: s5,
        } as StrictPricingPublication["snapshot"],
      });
      await waitFor(() => sink.telemetry().acknowledged === 6);

      // 6: Dropped batch via queueCredits=1 saturation: enqueue 5004 (accepted) + 5005 (dropped!), then recover on 5006!
      const s6 = mkSnap(5004, 5102, 2, 8n);
      expectedSnaps.push(s6);
      sink.recordPricing({
        kind: "delta",
        graphFingerprint: "graph-v2",
        previousGeneration: 5101,
        previousSourceBlock: 5003,
        previousSourceBlockHash: blockHash(5003, 2),
        updates: [],
        removals: [],
        snapshot: {
          generation: 5102,
          sourceBlock: 5004,
          sourceBlockHash: blockHash(5004, 2),
          mids: raw,
          effectiveMids: s6,
        } as StrictPricingPublication["snapshot"],
      });
      // Immediately enqueue 5005 while queueCredit=1 is occupied -> dropped!
      const sDropped = mkSnap(5005, 5103, 2, 9n);
      sink.recordPricing({
        kind: "delta",
        graphFingerprint: "graph-v2",
        previousGeneration: 5102,
        previousSourceBlock: 5004,
        previousSourceBlockHash: blockHash(5004, 2),
        updates: [],
        removals: [],
        snapshot: {
          generation: 5103,
          sourceBlock: 5005,
          sourceBlockHash: blockHash(5005, 2),
          mids: raw,
          effectiveMids: sDropped,
        } as StrictPricingPublication["snapshot"],
      });
      assert.equal(sink.telemetry().droppedMidPublications, 1);
      await waitFor(() => sink.telemetry().acknowledged === 7);

      // 7: Recovery after dropped batch -> MUST force full baseline with dropped_publications_before=1!
      const s7 = mkSnap(5006, 5104, 2, 10n);
      expectedSnaps.push(s7);
      sink.recordPricing({
        kind: "delta",
        graphFingerprint: "graph-v2",
        previousGeneration: 5103,
        previousSourceBlock: 5005,
        previousSourceBlockHash: blockHash(5005, 2),
        updates: [],
        removals: [],
        snapshot: {
          generation: 5104,
          sourceBlock: 5006,
          sourceBlockHash: blockHash(5006, 2),
          mids: raw,
          effectiveMids: s7,
        } as StrictPricingPublication["snapshot"],
      });
      await sink.shutdown(10_000);
      assert.equal(sink.telemetry().failed, false);
      assert.equal(sink.telemetry().effectiveDeltas, 2); // records 1 and 6
      assert.equal(sink.telemetry().effectiveBaselines, 6); // records 0, 2, 3, 4, 5, 7
      assert.equal(sink.telemetry().effectiveBaselineFallbacks, 5); // records 2, 3, 4, 5, 7

      const records = await readJsonl(historyPath);
      assert.equal(records.length, 8);
      for (const baselineIdx of [0, 2, 3, 4, 5, 7]) {
        assert.equal(records[baselineIdx]!.type, "block_scan_mid_baseline", `index ${baselineIdx} must be baseline`);
        const eff = records[baselineIdx]!.effective_mids as JsonRecord;
        assert.equal(Object.hasOwn(eff, "encoding"), false, `index ${baselineIdx} effective_mids must be baseline`);
        assert.equal(Object.hasOwn(eff, "rows"), true, `index ${baselineIdx} effective_mids must carry full rows`);
      }
      assert.equal(records[7]!.dropped_publications_before, 1);
      assert.equal(records[7]!.first_dropped_block, 5005);
      assert.equal(records[7]!.last_dropped_block, 5005);

      // Full replay parity across every single block including all 5 recoveries!
      const replay = new EffectiveMidHistoryReplay();
      for (let i = 0; i < expectedSnaps.length; i++) {
        const restored = replay.apply(records[i]!.effective_mids);
        assert.deepEqual(restored, expectedFullEffectiveRecord(expectedSnaps[i]!), `A05 replay mismatch at index ${i}`);
      }
    } finally {
      await sink.shutdown(1_000);
    }
  });
});

test("Deliverable 4b: BackrunOverlayGraph exposes Rust prewarmEndpointSignals delegation hook with clean fallback", async () => {
  const tokA = addr(0x701);
  const tokB = addr(0x702);
  const edges = Object.freeze([
    Object.freeze({ ...makeSimEdge("pw1", addr(0x711), WETH, tokA), executionVerification: undefined }),
    Object.freeze({ ...makeSimEdge("pw2", addr(0x712), tokA, WETH), executionVerification: undefined }),
    Object.freeze({ ...makeSimEdge("pw3", addr(0x713), tokA, tokB), executionVerification: undefined }),
    Object.freeze({ ...makeSimEdge("pw4", addr(0x714), tokB, tokA), executionVerification: undefined }),
    Object.freeze({ ...makeSimEdge("pw5", addr(0x715), tokB, WETH), executionVerification: undefined }),
    Object.freeze({ ...makeSimEdge("pw6", addr(0x716), WETH, tokB), executionVerification: undefined }),
  ]) as readonly TokenEdge[];

  const src = { number: 6000, hash: blockHash(6000), generation: 6000 };
  const rows = new Map<string, EffectiveMidRow>();
  for (const e of edges) {
    const id = blockScanEdgeKey(e);
    rows.set(id, {
      edgeId: id,
      instanceKey: edgeInstanceKey(e),
      tokenIn: e.tokenIn,
      tokenOut: e.tokenOut,
      amountIn: UNIT,
      amountOut: (UNIT * 105n) / 100n,
      effectiveMid: 1.05,
      status: "quoted",
      quotedAt: src,
    });
  }
  const snap: EffectiveMidSnapshot = {
    source: src,
    reference: "fixed",
    referenceWethInput: UNIT,
    rows,
    complete: true,
    wallMs: 1,
  };

  let delegateCalls = 0;
  let lastReq: NativeEndpointPrewarmRequest | undefined;
  const graph = new BackrunOverlayGraph({
    nativeEndpointPrewarmDelegate: async (req) => {
      delegateCalls++;
      lastReq = req;
      return {
        tokenIds: req.hubTokenIds,
        pairOffsets: Uint32Array.from(
          Array.from({ length: req.hubTokenIds.length + 1 }, () => 0),
        ),
        buySlots: new Uint32Array(0),
        sellSlots: new Uint32Array(0),
      };
    },
  });
  graph.applyPricing(makePricingInput(6000, edges, new Map(), { effectiveMids: snap }));
  assert.equal(graph.supportsNativeEndpointPrewarm, true);

  const warmed = await graph.prewarmEndpointSignals(3);
  assert.equal(delegateCalls, 1);
  assert.ok(lastReq !== undefined && lastReq.hubTokenIds.length === 3);
  assert.equal(warmed, 3);

  // Calling again on the same generation is a 0-work cache hit!
  const warmedAgain = await graph.prewarmEndpointSignals(3);
  assert.equal(delegateCalls, 1);
  assert.equal(warmedAgain, 0);

  // Also test direct session.prewarmEndpointSignalsAsync wiring (future W3 Rust method)
  let sessionNativeCalls = 0;
  const mockSession: NativeJointGraphSession = {
    resetSlots: () => {},
    updateSlots: () => true,
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => ({}),
    prewarmEndpointSignalsAsync: async (maxTokens) => {
      sessionNativeCalls++;
      return { warmedTokens: maxTokens ?? 0 };
    },
  };
  const sessionGraph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
  sessionGraph.applyPricing(makePricingInput(6000, edges, new Map(), { effectiveMids: snap }));
  assert.equal(sessionGraph.supportsNativeEndpointPrewarm, true);
  const nativeWarmed = await sessionGraph.prewarmEndpointSignals(2);
  assert.equal(sessionNativeCalls, 1);
  assert.equal(nativeWarmed, 2);
});

test("Deliverable 4c: hotEngineMode === 'mdbx' completely disables zombie r2-local warmup, learner, and CacheDB fallback (0 misses)", async () => {
  assert.equal(shouldDisableZombieR2LocalLoops("mdbx"), true);
  assert.equal(shouldDisableZombieR2LocalLoops("phase1-bin"), false);
  assert.equal(shouldDisableZombieR2LocalLoops("legacy"), false);

  let prewarmRpcCalls = 0;
  let inprocCtorCalls = 0;
  let mdbxR2Calls = 0;
  let mdbxR3aCalls = 0;
  let forceMdbxFallback = false;

  const failingInProcCtor = class {
    constructor() {
      inprocCtorCalls++;
      throw new Error("zombie InProcessRevmEngine must NEVER be instantiated in mdbx mode");
    }
  } as unknown as new (maxThreads: number, maxWitnessEntries: number) => NativeInProcessRevmEngine;

  const mockBridge = {
    available: true,
    nativeEngine: {
      registerCodeBundle: () => true,
    },
    tryExecuteR2Envelopes: async () => {
      mdbxR2Calls++;
      if (forceMdbxFallback) {
        return { kind: "fallback" as const, reason: "mdbx-stale-tip", staleTip: true };
      }
      return {
        kind: "executed" as const,
        l2MdbxReads: 4,
        execMs: 0.4,
        outcomes: [
          {
            id: "env-1",
            ok: true,
            calls: [{ status: "0x1", gasUsed: "0x5208", returnData: "0x01" }],
          },
        ],
      };
    },
    tryExecuteR3aBatch: async () => {
      mdbxR3aCalls++;
      if (forceMdbxFallback) {
        return { kind: "fallback" as const, reason: "mdbx-concurrent-commit" };
      }
      return {
        kind: "executed" as const,
        l2MdbxReads: 6,
        execMs: 0.6,
        cycles: [
          {
            id: "cyc-1",
            ok: true,
            trials: [
              {
                amountHex: "0x1",
                ok: true,
                status: "0x1",
                gasUsed: "0x5208",
                returnData: "0x",
              },
            ],
          },
        ],
      };
    },
  } as unknown as RustRevmStateBridge;

  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: "on",
    hotEngineMode: "mdbx",
    rpcUrl: "http://127.0.0.1:1",
    prewarmRpcBatch: async () => {
      prewarmRpcCalls++;
      throw new Error("zombie prewarm RPC must NEVER fire in mdbx mode");
    },
    inprocEngineCtor: failingInProcCtor,
    mdbxBridge: mockBridge,
    staticHotAddresses: [addr(0x9001), addr(0x9002)],
  });

  assert.equal(runner.isMdbxDirectMode, true);
  assert.equal(runner.stats().hotAccountCount, 0);

  const header = {
    number: 22_000_000,
    hash: blockHash(22_000_000),
    parentHash: blockHash(21_999_999),
    stateRoot: "0x" + "11".repeat(32),
    timestamp: 1_800_000_000,
    gasLimit: 60_000_000n,
    baseFeePerGas: 1_000_000_000n,
  };
  const targetEnv = {
    number: 22_000_001,
    timestamp: 1_800_000_012,
    gasLimit: 60_000_000,
    baseFeePerGas: 1_000_000_000,
    feeRecipient: addr(0xfeed),
  };

  // 1. setBlock + prewarmBaseBlock + patchBase must be 0-RPC, 0-inproc, 0-hotAccount no-ops!
  const setRes = await runner.setBlock({ header, feeRecipient: targetEnv.feeRecipient });
  assert.equal(setRes.ok, true);
  const prewarmRes = await runner.prewarmBaseBlock({
    header,
    coreClosureAddresses: Array.from({ length: 50 }, (_, i) => addr(0x8000 + i)),
  });
  assert.equal(prewarmRes.ok, true);
  assert.equal(prewarmRes.addedAccounts, 0);
  const patchRes = await runner.patchBase({ parentHash: header.hash, accounts: [], storage: [] });
  assert.equal(patchRes.ok, true);

  // 2. Normal MDBX execution for R2 and R3a
  const r2Ok = await runner.runEnvelopes({
    header,
    targetEnv,
    requiredCodeBundleIds: [],
    envelopes: [{ id: "env-1", stateOverrides: [], calls: [] }],
  });
  assert.equal(r2Ok.kind, "executed");
  assert.equal(mdbxR2Calls, 1);

  const r3aOk = await runner.runR3aLocalBatch({
    header,
    targetEnv,
    cycles: [
      {
        id: "cyc-1",
        profitToken: WETH,
        executor: addr(0xabc1),
        owner: addr(0xabc2),
        calls: [{ amountHex: "0x1", data: "0x" }],
      },
    ],
  });
  assert.equal(r3aOk.kind, "executed");
  assert.equal(mdbxR3aCalls, 1);

  // 3. When MDBX fails closed (e.g. stale tip / concurrent commit), MUST return fallback
  // immediately and NEVER fall through to zombie InProcessRevmEngine or enqueue learner!
  forceMdbxFallback = true;
  const r2Fb = await runner.runEnvelopes({
    header,
    targetEnv,
    requiredCodeBundleIds: [],
    envelopes: [{ id: "env-2", stateOverrides: [], calls: [] }],
    learnOnMiss: true,
  });
  assert.equal(r2Fb.kind, "fallback");
  assert.equal(r2Fb.reason, "mdbx-stale-tip");
  assert.equal(r2Fb.staleParent, true);

  const r3aFb = await runner.runR3aLocalBatch({
    header,
    targetEnv,
    cycles: [
      {
        id: "cyc-2",
        profitToken: WETH,
        executor: addr(0xabc1),
        owner: addr(0xabc2),
        calls: [{ amountHex: "0x1", data: "0x" }],
      },
    ],
    learnOnMiss: true,
  });
  assert.equal(r3aFb.kind, "fallback");
  assert.equal(r3aFb.reason, "mdbx-concurrent-commit");

  await runner.waitForPrewarm();
  const st = runner.stats();
  assert.equal(inprocCtorCalls, 0, "zero zombie InProcessRevmEngine instantiations");
  assert.equal(prewarmRpcCalls, 0, "zero zombie prewarm RPC calls");
  assert.equal(st.prewarmRuns, 0, "zero prewarm runs");
  assert.equal(st.learnerEnqueued, 0, "zero learner jobs enqueued");
  assert.equal(st.localMissEnvelopes, 0, "zero wasted local misses");
  assert.equal(st.witnessMisses ?? 0, 0, "zero witness misses");
  assert.equal(st.daemonSpawnCount, 0, "zero daemon spawns");
  assert.equal(st.hotAccountCount, 0, "zero hot accounts accumulated");
  await runner.close();
});

test("Audit resolveEdgePoolIds: multi-resource non-collapse, #lp-mint/#lp-burn split, stateless router, absent/duplicated stateResourceKey, and conflict preservation", () => {
  const mkEdge = (opts: {
    readonly idSuffix: string;
    readonly adapterId?: string;
    readonly target: string;
    readonly tokenIn: string;
    readonly tokenOut: string;
    readonly stateResourceKey?: string;
    readonly stateResourceKeys?: readonly string[];
  }): TokenEdge =>
    Object.freeze({
      adapterId: opts.adapterId ?? `execution:0x12345678:${opts.idSuffix}`,
      target: opts.target.toLowerCase(),
      tokenIn: opts.tokenIn.toLowerCase(),
      tokenOut: opts.tokenOut.toLowerCase(),
      slotKind: "swap" as const,
      edgeKind: "swap" as const,
      feeBps: 30,
      leavesStandingPosition: false,
      canonicalEdgeId: `audit-poolids:${opts.idSuffix}`,
      ...(opts.stateResourceKey !== undefined ? { stateResourceKey: opts.stateResourceKey } : {}),
      ...(opts.stateResourceKeys !== undefined
        ? { stateResourceKeys: Object.freeze([...opts.stateResourceKeys]) }
        : {}),
    }) as unknown as TokenEdge;

  const mkSnap = (
    block: number,
    edges: readonly TokenEdge[],
    rates: ReadonlyMap<string, { readonly num: bigint; readonly den: bigint }>,
  ) => {
    const src = { number: block, hash: blockHash(block), generation: block };
    const rows = new Map<string, EffectiveMidRow>();
    for (const e of edges) {
      const id = blockScanEdgeKey(e);
      const r = rates.get(id) ?? { num: 100n, den: 100n };
      const amountOut = (UNIT * r.num) / r.den;
      rows.set(id, {
        edgeId: id,
        instanceKey: edgeInstanceKey(e),
        tokenIn: e.tokenIn,
        tokenOut: e.tokenOut,
        amountIn: UNIT,
        amountOut,
        effectiveMid: Number(amountOut) / Number(UNIT),
        status: "quoted",
        quotedAt: src,
      });
    }
    return makePricingInput(block, edges, new Map(), {
      effectiveMids: {
        source: src,
        reference: "fixed",
        referenceWethInput: UNIT,
        rows,
        complete: true,
        wallMs: 1,
      },
    });
  };

  const captureSlotPools = (
    edges: readonly TokenEdge[],
  ): Map<string, { readonly primaryPoolId: number; readonly extraPoolIds: readonly number[]; readonly allPoolIds: ReadonlySet<number> }> => {
    let capturedPayload: Record<string, unknown> | undefined;
    const mockSession: NativeJointGraphSession = {
      resetSlots: (payload) => {
        capturedPayload = payload;
      },
      updateSlots: () => true,
      resetAndEnumerate: (payload) => {
        capturedPayload = payload;
        return {};
      },
      updateAndEnumerate: () => ({}),
      enumerateWithOverlay: () => ({}),
    };
    const g = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
    g.applyPricing(mkSnap(7000, edges, new Map()));
    assert.ok(capturedPayload, "expected resetSlots payload to be captured");
    const poolArr = capturedPayload.pool as Uint32Array;
    const extraOffsets = capturedPayload.extraResourceOffsets as Uint32Array;
    const extraPools = capturedPayload.extraResourcePools as Uint32Array;
    const slotByEdgeId = (g as unknown as { slotByEdgeId: Map<string, number> }).slotByEdgeId;
    const out = new Map<
      string,
      { readonly primaryPoolId: number; readonly extraPoolIds: readonly number[]; readonly allPoolIds: ReadonlySet<number> }
    >();
    for (const [edgeId, slot] of slotByEdgeId) {
      const primaryPoolId = poolArr[slot]!;
      const start = extraOffsets[slot]!;
      const end = extraOffsets[slot + 1]!;
      const extraPoolIds = Array.from(extraPools.subarray(start, end));
      assert.equal(
        extraPoolIds.includes(primaryPoolId),
        false,
        `${edgeId}: primaryPoolId must never be duplicated inside extraPoolIds`,
      );
      assert.equal(
        new Set(extraPoolIds).size,
        extraPoolIds.length,
        `${edgeId}: extraPoolIds must be deduplicated`,
      );
      out.set(edgeId, {
        primaryPoolId,
        extraPoolIds,
        allPoolIds: new Set([primaryPoolId, ...extraPoolIds]),
      });
    }
    return out;
  };

  // 1. Multi-resource Curve metapools sharing a lexicographically smaller base pool:
  //    distinct primaryPoolIds (no collapse), exact shared base-pool conflict preserved,
  //    and duplicated stateResourceKey across opposite directions maps identically.
  const tokA = addr(0x801);
  const tokB = addr(0x802);
  const sharedBase = addr(0x0010); // lexicographically smaller than meta1/meta2!
  const meta1 = addr(0x9011);
  const meta2 = addr(0x9012);
  const extPool = addr(0x9013);
  const baseKey = `execution-resource:chain=1:target=${sharedBase}`;
  const meta1Key = `execution-resource:chain=1:target=${meta1}`;
  const meta2Key = `execution-resource:chain=1:target=${meta2}`;
  const extKey = `execution-resource:chain=1:target=${extPool}`;

  const metaEdges = Object.freeze([
    mkEdge({
      idSuffix: "m1-wa",
      target: meta1,
      tokenIn: WETH,
      tokenOut: tokA,
      stateResourceKey: meta1Key,
      stateResourceKeys: [baseKey, meta1Key],
    }),
    mkEdge({
      idSuffix: "m1-aw",
      target: meta1,
      tokenIn: tokA,
      tokenOut: WETH,
      stateResourceKey: meta1Key,
      stateResourceKeys: [baseKey, meta1Key],
    }),
    mkEdge({
      idSuffix: "m2-aw",
      target: meta2,
      tokenIn: tokA,
      tokenOut: WETH,
      stateResourceKey: meta2Key,
      stateResourceKeys: [baseKey, meta2Key],
    }),
    mkEdge({
      idSuffix: "m2-wa",
      target: meta2,
      tokenIn: WETH,
      tokenOut: tokA,
      stateResourceKey: meta2Key,
      stateResourceKeys: [baseKey, meta2Key],
    }),
    mkEdge({
      idSuffix: "ext-aw",
      target: extPool,
      tokenIn: tokA,
      tokenOut: WETH,
      stateResourceKey: extKey,
    }),
    mkEdge({
      idSuffix: "ext-wa",
      target: extPool,
      tokenIn: WETH,
      tokenOut: tokA,
      stateResourceKey: extKey,
    }),
    // Direct swap on sharedBase so we can verify its exact interned pool ID matches extraPoolIds.
    mkEdge({
      idSuffix: "base-wb",
      target: sharedBase,
      tokenIn: WETH,
      tokenOut: tokB,
      stateResourceKey: baseKey,
    }),
    mkEdge({
      idSuffix: "base-bw",
      target: sharedBase,
      tokenIn: tokB,
      tokenOut: WETH,
      stateResourceKey: baseKey,
    }),
    mkEdge({
      idSuffix: "ext-wb",
      target: extPool,
      tokenIn: WETH,
      tokenOut: tokB,
      stateResourceKey: extKey,
    }),
    mkEdge({
      idSuffix: "ext-bw",
      target: extPool,
      tokenIn: tokB,
      tokenOut: WETH,
      stateResourceKey: extKey,
    }),
  ]);

  const metaCaptured = captureSlotPools(metaEdges);
  const idM1Wa = blockScanEdgeKey(metaEdges[0]!);
  const idM1Aw = blockScanEdgeKey(metaEdges[1]!);
  const idM2Aw = blockScanEdgeKey(metaEdges[2]!);
  const idExtAw = blockScanEdgeKey(metaEdges[4]!);
  const idBaseWb = blockScanEdgeKey(metaEdges[6]!);

  const m1WaInfo = metaCaptured.get(idM1Wa)!;
  const m1AwInfo = metaCaptured.get(idM1Aw)!;
  const m2AwInfo = metaCaptured.get(idM2Aw)!;
  const baseInfo = metaCaptured.get(idBaseWb)!;

  assert.notEqual(
    m1WaInfo.primaryPoolId,
    m2AwInfo.primaryPoolId,
    "distinct metapools sharing a smaller base pool must keep distinct primaryPoolIds",
  );
  assert.notEqual(m1WaInfo.primaryPoolId, baseInfo.primaryPoolId);
  assert.notEqual(m2AwInfo.primaryPoolId, baseInfo.primaryPoolId);
  assert.deepEqual(m1WaInfo.extraPoolIds, [baseInfo.primaryPoolId]);
  assert.deepEqual(m2AwInfo.extraPoolIds, [baseInfo.primaryPoolId]);
  // Opposite directions sharing the same stateResourceKey MUST resolve identically.
  assert.equal(m1WaInfo.primaryPoolId, m1AwInfo.primaryPoolId);
  assert.deepEqual(m1WaInfo.extraPoolIds, m1AwInfo.extraPoolIds);

  // Real Rust enforcement: M1 -> M2 MUST be blocked (shared baseKey), M1 -> extPool ALLOWED, M1 -> M1 BLOCKED!
  const metaRates = new Map<string, { num: bigint; den: bigint }>([
    [idM1Wa, { num: 200n, den: 100n }],
    [idM1Aw, { num: 90n, den: 100n }], // 2.0 * 0.9 = 1.8x if same-pool roundtrip weren't blocked
    [idM2Aw, { num: 80n, den: 100n }], // 2.0 * 0.8 = 1.6x if shared baseKey conflict weren't enforced
    [idExtAw, { num: 55n, den: 100n }], // 2.0 * 0.55 = 1.1x legitimate disjoint cycle
  ]);
  const metaGraph = new BackrunOverlayGraph();
  metaGraph.applyPricing(mkSnap(7001, metaEdges, metaRates));
  const pulseM1 = [{ edgeId: idM1Wa, amountIn: UNIT, amountOut: (UNIT * 210n) / 100n }];
  const strictMeta = metaGraph.enumerateWithPostVictimOverlay(pulseM1, {
    maxHops: 4,
    allowRepeatedPools: false,
    useFrozenClosure: false,
  });
  const strictRoutes = strictMeta.candidates.map((c) => c.edgeIds.join("->"));
  assert.equal(
    strictRoutes.includes(`${idM1Wa}->${idExtAw}`),
    true,
    "disjoint M1 -> extPool cycle must be emitted",
  );
  assert.equal(
    strictRoutes.includes(`${idM1Wa}->${idM2Aw}`),
    false,
    "M1 -> M2 sharing baseKey in extraPoolIds must be blocked when allowRepeatedPools=false",
  );
  assert.equal(
    strictRoutes.includes(`${idM1Wa}->${idM1Aw}`),
    false,
    "M1 -> M1 opposite direction sharing stateResourceKey must be blocked when allowRepeatedPools=false",
  );
  const relaxedMeta = metaGraph.enumerateWithPostVictimOverlay(pulseM1, {
    maxHops: 4,
    allowRepeatedPools: true,
    useFrozenClosure: false,
  });
  assert.equal(
    relaxedMeta.candidates.some((c) => c.edgeIds.join("->") === `${idM1Wa}->${idM2Aw}`),
    true,
    "M1 -> M2 is genuinely profitable when allowRepeatedPools=true (proving strict block came from conflict set)",
  );

  // 2. Multi-coin LP #lp-mint / #lp-burn split (single-resource AND multi-resource with shared extra resource):
  const lpToken = addr(0x803);
  const coin1 = addr(0x804);
  const curvePool = addr(0x9020);
  const curvePoolKey = `execution-resource:chain=1:target=${curvePool}`;
  const extPool2 = addr(0x9021);
  const lpEdges = Object.freeze([
    // Mint adapter (coin_i -> LP across >= 2 coins)
    mkEdge({
      idSuffix: "lp-mint-w",
      adapterId: "curve:add_liquidity",
      target: curvePool,
      tokenIn: WETH,
      tokenOut: lpToken,
      stateResourceKey: curvePoolKey,
    }),
    mkEdge({
      idSuffix: "lp-mint-c1",
      adapterId: "curve:add_liquidity",
      target: curvePool,
      tokenIn: coin1,
      tokenOut: lpToken,
      stateResourceKey: curvePoolKey,
    }),
    // Burn adapter (LP -> coin_j across >= 2 coins)
    mkEdge({
      idSuffix: "lp-burn-w",
      adapterId: "curve:remove_liquidity_one_coin",
      target: curvePool,
      tokenIn: lpToken,
      tokenOut: WETH,
      stateResourceKey: curvePoolKey,
    }),
    mkEdge({
      idSuffix: "lp-burn-c1",
      adapterId: "curve:remove_liquidity_one_coin",
      target: curvePool,
      tokenIn: lpToken,
      tokenOut: coin1,
      stateResourceKey: curvePoolKey,
    }),
    // Direct swap adapter on the same Curve pool (must conflict with BOTH #lp-mint AND #lp-burn!)
    mkEdge({
      idSuffix: "lp-swap-wc1",
      adapterId: "curve:exchange",
      target: curvePool,
      tokenIn: WETH,
      tokenOut: coin1,
      stateResourceKey: curvePoolKey,
    }),
    mkEdge({
      idSuffix: "lp-swap-c1w",
      adapterId: "curve:exchange",
      target: curvePool,
      tokenIn: coin1,
      tokenOut: WETH,
      stateResourceKey: curvePoolKey,
    }),
    // External return pool to close coin1 <-> WETH
    mkEdge({
      idSuffix: "ext2-c1w",
      target: extPool2,
      tokenIn: coin1,
      tokenOut: WETH,
      stateResourceKey: `execution-resource:chain=1:target=${extPool2}`,
    }),
    mkEdge({
      idSuffix: "ext2-wc1",
      target: extPool2,
      tokenIn: WETH,
      tokenOut: coin1,
      stateResourceKey: `execution-resource:chain=1:target=${extPool2}`,
    }),
  ]);
  const lpCaptured = captureSlotPools(lpEdges);
  const idMintW = blockScanEdgeKey(lpEdges[0]!);
  const idBurnC1 = blockScanEdgeKey(lpEdges[3]!);
  const idSwapWC1 = blockScanEdgeKey(lpEdges[4]!);
  const idSwapC1W = blockScanEdgeKey(lpEdges[5]!);
  const idExt2C1W = blockScanEdgeKey(lpEdges[6]!);

  const mintInfo = lpCaptured.get(idMintW)!;
  const burnInfo = lpCaptured.get(idBurnC1)!;
  const swapInfo = lpCaptured.get(idSwapWC1)!;
  assert.notEqual(
    mintInfo.primaryPoolId,
    burnInfo.primaryPoolId,
    "#lp-mint and #lp-burn must receive distinct primaryPoolIds",
  );
  assert.deepEqual(mintInfo.extraPoolIds, []);
  assert.deepEqual(burnInfo.extraPoolIds, []);
  assert.equal(swapInfo.primaryPoolId, mintInfo.primaryPoolId, "direct swap primary must be #lp-mint");
  assert.deepEqual(
    swapInfo.extraPoolIds,
    [burnInfo.primaryPoolId],
    "direct swap extraPoolIds must contain #lp-burn so swap conflicts with both mint and burn",
  );

  // Real Rust check: WETH -> LP (mint) -> coin1 (burn) -> WETH (ext2) ALLOWED;
  // WETH -> LP (mint) -> coin1 (burn) -> WETH (swap on same pool) BLOCKED!
  const lpRates = new Map<string, { num: bigint; den: bigint }>([
    [idMintW, { num: 120n, den: 100n }],
    [idBurnC1, { num: 110n, den: 100n }],
    [idExt2C1W, { num: 100n, den: 100n }], // 1.2 * 1.1 * 1.0 = 1.32x legal fee-bypass
    [idSwapC1W, { num: 150n, den: 100n }], // 1.2 * 1.1 * 1.5 = 1.98x illegal swap+mint+burn
  ]);
  const lpGraph = new BackrunOverlayGraph();
  lpGraph.applyPricing(mkSnap(7002, lpEdges, lpRates));
  const lpRes = lpGraph.enumerateWithPostVictimOverlay(
    [{ edgeId: idMintW, amountIn: UNIT, amountOut: (UNIT * 125n) / 100n }],
    { maxHops: 4, allowRepeatedPools: false, useFrozenClosure: false },
  );
  const lpRoutes = lpRes.candidates.map((c) => c.edgeIds.join("->"));
  assert.equal(
    lpRoutes.includes(`${idMintW}->${idBurnC1}->${idExt2C1W}`),
    true,
    "multi-coin LP mint -> burn -> external pool cycle must be allowed",
  );
  assert.equal(
    lpRoutes.includes(`${idMintW}->${idBurnC1}->${idSwapC1W}`),
    false,
    "direct swap on same LP pool must remain blocked against mint/burn",
  );

  // 3. Multi-resource LP pool carrying a lexicographically smaller shared base resource:
  //    #lp-mint and #lp-burn STILL choose ownKey#lp-mint / ownKey#lp-burn as primaryPoolId
  //    while keeping sharedBase in extraPoolIds!
  //    Include an independent LP pool on lpToken so lpToken stays in the lossless 2-pool core.
  const extLpPool = addr(0x9022);
  const extLpKey = `execution-resource:chain=1:target=${extLpPool}`;
  const lpMultiEdges = Object.freeze([
    ...lpEdges.map((e, idx) =>
      idx < 6
        ? mkEdge({
            idSuffix: `multi-${idx}`,
            adapterId: e.adapterId,
            target: e.target,
            tokenIn: e.tokenIn,
            tokenOut: e.tokenOut,
            stateResourceKey: curvePoolKey,
            stateResourceKeys: [baseKey, curvePoolKey],
          })
        : e,
    ),
    mkEdge({
      idSuffix: "multi-ext-lp-w",
      target: extLpPool,
      tokenIn: lpToken,
      tokenOut: WETH,
      stateResourceKey: extLpKey,
    }),
    mkEdge({
      idSuffix: "multi-ext-w-lp",
      target: extLpPool,
      tokenIn: WETH,
      tokenOut: lpToken,
      stateResourceKey: extLpKey,
    }),
  ]);
  const lpMultiCaptured = captureSlotPools(lpMultiEdges);
  const multiMint = lpMultiCaptured.get(blockScanEdgeKey(lpMultiEdges[0]!))!;
  const multiBurn = lpMultiCaptured.get(blockScanEdgeKey(lpMultiEdges[3]!))!;
  const multiSwap = lpMultiCaptured.get(blockScanEdgeKey(lpMultiEdges[4]!))!;
  assert.notEqual(
    multiMint.primaryPoolId,
    multiBurn.primaryPoolId,
    "multi-resource LP mint & burn must keep distinct primaryPoolIds instead of collapsing onto baseKey",
  );
  assert.equal(multiMint.extraPoolIds.length, 1, "multi-resource LP mint keeps shared baseKey in extraPoolIds");
  assert.deepEqual(multiMint.extraPoolIds, multiBurn.extraPoolIds, "both share the same baseKey pool ID");
  assert.equal(
    multiSwap.allPoolIds.size,
    3,
    "multi-resource LP direct swap must carry all 3 conflict resources {#lp-mint, #lp-burn, baseKey}",
  );
  assert.equal(multiSwap.allPoolIds.has(multiMint.primaryPoolId), true);
  assert.equal(multiSwap.allPoolIds.has(multiBurn.primaryPoolId), true);
  assert.equal(multiSwap.allPoolIds.has(multiMint.extraPoolIds[0]!), true);

  // 4. Absent stateResourceKey AND stateless router (ownKey excluded from stateResourceKeys):
  //    exact conflictResources preserved with zero phantom router conflict!
  const routerAddr = addr(0x9099);
  const routerKey = `execution-resource:chain=1:target=${routerAddr}`;
  const poolP1 = addr(0x9031);
  const poolP2 = addr(0x9032);
  const poolP3 = addr(0x9033);
  const poolP4 = addr(0x9034);
  const edgeCaseEdges = Object.freeze([
    // Absent stateResourceKey with 2 stateResourceKeys
    mkEdge({
      idSuffix: "absent-sk-wa",
      target: poolP1,
      tokenIn: WETH,
      tokenOut: tokA,
      stateResourceKeys: [`pool:${poolP1}`, `pool:${poolP2}`],
    }),
    mkEdge({
      idSuffix: "absent-sk-aw",
      target: poolP2,
      tokenIn: tokA,
      tokenOut: WETH,
      stateResourceKeys: [`pool:${poolP2}`],
    }),
    // Two disjoint routes through the SAME stateless router (routerKey NOT in stateResourceKeys)
    mkEdge({
      idSuffix: "router-wb",
      target: routerAddr,
      tokenIn: WETH,
      tokenOut: tokB,
      stateResourceKey: routerKey,
      stateResourceKeys: [`pool:${poolP3}`],
    }),
    mkEdge({
      idSuffix: "router-bw",
      target: routerAddr,
      tokenIn: tokB,
      tokenOut: WETH,
      stateResourceKey: routerKey,
      stateResourceKeys: [`pool:${poolP4}`],
    }),
    // Extra edges so tokA & tokB stay in the lossless 2-pool core
    mkEdge({
      idSuffix: "core-aw",
      target: poolP3,
      tokenIn: tokA,
      tokenOut: WETH,
      stateResourceKey: `pool:${poolP3}`,
    }),
    mkEdge({
      idSuffix: "core-bw2",
      target: poolP1,
      tokenIn: tokB,
      tokenOut: WETH,
      stateResourceKey: `pool:${poolP1}`,
    }),
  ]);
  const ecCaptured = captureSlotPools(edgeCaseEdges);
  const absent1 = ecCaptured.get(blockScanEdgeKey(edgeCaseEdges[0]!))!;
  const absent2 = ecCaptured.get(blockScanEdgeKey(edgeCaseEdges[1]!))!;
  const router1 = ecCaptured.get(blockScanEdgeKey(edgeCaseEdges[2]!))!;
  const router2 = ecCaptured.get(blockScanEdgeKey(edgeCaseEdges[3]!))!;

  assert.equal(absent1.allPoolIds.size, 2, "absent stateResourceKey edge must preserve both resources");
  assert.equal(
    absent1.allPoolIds.has(absent2.primaryPoolId),
    true,
    "absent stateResourceKey edge must still overlap with poolP2",
  );
  assert.notEqual(
    router1.primaryPoolId,
    router2.primaryPoolId,
    "disjoint stateless-router edges must not collapse onto routerKey",
  );
  assert.deepEqual(router1.extraPoolIds, []);
  assert.deepEqual(router2.extraPoolIds, []);

  // Verify stateless router disjoint cycle WETH -> tokB (poolP3) -> WETH (poolP4) is ALLOWED by Rust!
  const ecGraph = new BackrunOverlayGraph();
  const idRouterWb = blockScanEdgeKey(edgeCaseEdges[2]!);
  const idRouterBw = blockScanEdgeKey(edgeCaseEdges[3]!);
  ecGraph.applyPricing(
    mkSnap(
      7003,
      edgeCaseEdges,
      new Map([
        [idRouterWb, { num: 130n, den: 100n }],
        [idRouterBw, { num: 100n, den: 100n }],
      ]),
    ),
  );
  const ecRes = ecGraph.enumerateWithPostVictimOverlay(
    [{ edgeId: idRouterWb, amountIn: UNIT, amountOut: (UNIT * 135n) / 100n }],
    { maxHops: 4, allowRepeatedPools: false, useFrozenClosure: false },
  );
  assert.equal(
    ecRes.candidates.some((c) => c.edgeIds.join("->") === `${idRouterWb}->${idRouterBw}`),
    true,
    "disjoint pools routed through a shared stateless router must not suffer a false conflict",
  );
});

function makeClosureTestEdge(
  idSuffix: string,
  pool: string,
  tokenIn: string,
  tokenOut: string,
): TokenEdge {
  const poolLower = pool.toLowerCase();
  const inLower = tokenIn.toLowerCase();
  const outLower = tokenOut.toLowerCase();
  return Object.freeze({
    adapterId: `test:p001:${idSuffix}`,
    target: poolLower,
    tokenIn: inLower,
    tokenOut: outLower,
    slotKind: "swap" as const,
    edgeKind: "swap" as const,
    feeBps: 30,
    leavesStandingPosition: false,
    canonicalEdgeId: `wave-a:${idSuffix}:${poolLower}:${inLower}->${outLower}`,
    stateResourceKey: poolLower,
  }) as unknown as TokenEdge;
}

function mkPartialClosureSnap(
  block: number,
  edges: readonly TokenEdge[],
  rates: ReadonlyMap<string, { readonly num: bigint; readonly den: bigint }>,
) {
  const src = { number: block, hash: blockHash(block), generation: block };
  const rows = new Map<string, EffectiveMidRow>();
  for (const e of edges) {
    const id = blockScanEdgeKey(e);
    const r = rates.get(id);
    if (!r) continue;
    const amountOut = (UNIT * r.num) / r.den;
    rows.set(id, {
      edgeId: id,
      instanceKey: edgeInstanceKey(e),
      tokenIn: e.tokenIn,
      tokenOut: e.tokenOut,
      amountIn: UNIT,
      amountOut,
      effectiveMid: Number(amountOut) / Number(UNIT),
      status: "quoted",
      quotedAt: src,
    });
  }
  return makePricingInput(block, edges, new Map(), {
    effectiveMids: {
      source: src,
      reference: "fixed",
      referenceWethInput: UNIT,
      rows,
      complete: true,
      wallMs: 1,
    },
  });
}

test("Wave A P0-01a: >96 dynamic overlay endpoints (97th/100th token) and unregistered long-tail endpoints always route through lossless B&B with zero DFS fallback", async () => {
  const tokenCount = 100; // WETH + 100 distinct dynamic endpoints = 101 tokens (> old 96-hub cap)
  const longTailTok = addr(0x88ff01);
  const edges: TokenEdge[] = [];
  const quotes = new Map<string, { num: bigint; den: bigint }>();
  const standbyIds: string[] = [];

  for (let i = 0; i < tokenCount; i++) {
    const tok = addr(0x880000 + i);
    const eBaseIn = makeClosureTestEdge(`p001-base-in-${i}`, addr(0x890000 + i * 3), WETH, tok);
    const eBaseOut = makeClosureTestEdge(`p001-base-out-${i}`, addr(0x890000 + i * 3 + 1), tok, WETH);
    const ePropOut = makeClosureTestEdge(`p001-prop-out-${i}`, addr(0x890000 + i * 3 + 2), tok, WETH);
    edges.push(eBaseIn, eBaseOut, ePropOut);
    quotes.set(blockScanEdgeKey(eBaseIn), { num: 100n, den: 100n });
    quotes.set(blockScanEdgeKey(eBaseOut), { num: 99n, den: 100n });
    standbyIds.push(blockScanEdgeKey(ePropOut));
  }

  // Unregistered long-tail token (2 distinct pools -> in 2-pool core with valid slot, degree 2 < 3 so NOT in autoCoreHubTokens or H)
  const eLongIn = makeClosureTestEdge("p001-longtail-in", addr(0x8a0001), WETH, longTailTok);
  const eLongOut = makeClosureTestEdge("p001-longtail-out", addr(0x8a0002), longTailTok, WETH);
  edges.push(eLongIn, eLongOut);
  const idLongIn = blockScanEdgeKey(eLongIn);
  const idLongOut = blockScanEdgeKey(eLongOut);
  quotes.set(idLongIn, { num: 100n, den: 100n });
  quotes.set(idLongOut, { num: 99n, den: 100n });

  const frozenEdges = Object.freeze(edges);
  const snap = mkPartialClosureSnap(8100, frozenEdges, quotes);

  // 1. Contract check via mock session: 0 legacy DFS calls, uncapped >96 hub propagation,
  //    and unregistered long-tail endpoint routes through lossless closure without polluting H.
  let mockDfsCalls = 0;
  let mockClosureCalls = 0;
  const mockBuiltHubCounts: number[] = [];
  let slotBase96 = -1;
  let slotProp96 = -1;
  let slotLongIn = -1;
  let slotLongOut = -1;

  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => {
      mockDfsCalls++;
      return {};
    },
    enumerateWithOverlayAsync: async () => {
      mockDfsCalls++;
      return { stats: {}, cycles: [] };
    },
    buildFrozenClosure: (hubs) => {
      mockBuiltHubCounts.push(hubs.length);
      return { baseRevision: 1, hubCount: hubs.length, bucketCount: hubs.length, totalPaths: hubs.length, buildMs: 0.2 };
    },
    buildFrozenClosureAsync: async (hubs) => {
      mockBuiltHubCounts.push(hubs.length);
      return { baseRevision: 1, hubCount: hubs.length, bucketCount: hubs.length, totalPaths: hubs.length, buildMs: 0.2 };
    },
    enumerateWithFrozenClosure: () => {
      mockClosureCalls++;
      return {};
    },
    enumerateWithFrozenClosureAsync: async (input) => {
      mockClosureCalls++;
      const idx = input.indices as Uint32Array;
      if (idx.includes(slotProp96)) {
        return { stats: {}, cycles: [{ indices: [slotBase96, slotProp96], num: 103n, den: 100n }] };
      }
      if (idx.includes(slotLongOut)) {
        return { stats: {}, cycles: [{ indices: [slotLongIn, slotLongOut], num: 104n, den: 100n }] };
      }
      return { stats: {}, cycles: [] };
    },
  };

  const mockGraph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
  mockGraph.applyPricing(snap);
  mockGraph.setDefaultFundingTokens([WETH]);
  assert.equal(mockGraph.ensureStandbySlots(standbyIds, { priorityClosureHubs: true }), tokenCount);
  assert.equal(
    mockGraph.getClosureHubTokens().length,
    tokenCount + 1,
    "getClosureHubTokens() must NOT truncate at 96 hubs (expected WETH + 100 dynamic hubs = 101)",
  );

  const idBase96 = blockScanEdgeKey(edges[96 * 3]!);
  const idProp96 = standbyIds[96]!;
  const idBase99 = blockScanEdgeKey(edges[99 * 3]!);
  const idProp99 = standbyIds[99]!;
  const slotMap = (mockGraph as unknown as { slotByEdgeId: Map<string, number> }).slotByEdgeId;
  slotBase96 = slotMap.get(idBase96)!;
  slotProp96 = slotMap.get(idProp96)!;
  slotLongIn = slotMap.get(idLongIn)!;
  slotLongOut = slotMap.get(idLongOut)!;

  // Call WITHOUT `useFrozenClosure` (exact production Backrun entrypoint options!)
  const mockRes97 = await mockGraph.enumerateWithPostVictimOverlayAsync(
    [
      { edgeId: idProp96, amountIn: UNIT, amountOut: (UNIT * 103n) / 100n },
      { edgeId: idProp99, amountIn: UNIT, amountOut: (UNIT * 104n) / 100n },
    ],
    { fundingTokens: [WETH], maxHops: 4, minSpreadBps: 2, requireOverlayEdge: true },
  );
  assert.equal(mockRes97.usedFrozenClosure, true, "97th/100th dynamic overlay endpoints must route through lossless B&B");
  assert.equal(mockRes97.closureFallbackNonBlocking, false);
  assert.equal(mockDfsCalls, 0, "legacy DFS must NEVER be invoked for >96 hub endpoints");
  assert.equal(mockClosureCalls, 1);
  assert.ok((mockBuiltHubCounts[0] ?? 0) >= 101, `closure build must receive all >=101 hubs, got ${mockBuiltHubCounts[0]}`);
  assert.ok(mockRes97.candidates.some((c) => c.edgeIds.join("->") === `${idBase96}->${idProp96}`));

  // Unregistered long-tail Mempool / MEV-Blocker token must ALSO route through lossless B&B without polluting H!
  const mockLongRes = await mockGraph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: idLongOut, amountIn: UNIT, amountOut: (UNIT * 104n) / 100n }],
    { fundingTokens: [WETH], maxHops: 4, minSpreadBps: 2, requireOverlayEdge: true },
  );
  assert.equal(mockLongRes.usedFrozenClosure, true, "unregistered long-tail endpoint must route through lossless B&B");
  assert.equal(mockLongRes.closureFallbackNonBlocking, false);
  assert.equal(mockDfsCalls, 0, "legacy DFS must NEVER be invoked for unregistered long-tail endpoints");
  assert.equal(mockClosureCalls, 2);
  assert.equal(
    mockGraph.getClosureHubTokens().includes(longTailTok),
    false,
    "unregistered long-tail token must not pollute persistent closure hub registry",
  );
  assert.ok(mockLongRes.candidates.some((c) => c.edgeIds.join("->") === `${idLongIn}->${idLongOut}`));

  // 2. Real native Rust JointGraphSession end-to-end verification (>96 endpoints + unregistered long-tail token)
  const nativeGraph = new BackrunOverlayGraph();
  nativeGraph.applyPricing(snap);
  nativeGraph.setDefaultFundingTokens([WETH]);
  nativeGraph.ensureStandbySlots(standbyIds, { priorityClosureHubs: true });
  await nativeGraph.buildFrozenClosureAsync({ allowProtocolRepeats: true, maxBaseHops: 3 });

  const nativeRes97 = await nativeGraph.enumerateWithPostVictimOverlayAsync(
    [
      { edgeId: idProp96, amountIn: UNIT, amountOut: (UNIT * 103n) / 100n },
      { edgeId: idProp99, amountIn: UNIT, amountOut: (UNIT * 105n) / 100n },
    ],
    { fundingTokens: [WETH], maxHops: 4, minSpreadBps: 2, maxCandidates: 16, requireOverlayEdge: true },
  );
  assert.equal(nativeRes97.usedFrozenClosure, true);
  assert.equal(nativeRes97.closureFallbackNonBlocking, false);
  assert.ok(
    nativeRes97.candidates.some((c) => c.edgeIds.join("->") === `${idBase96}->${idProp96}`),
    "native lossless B&B must discover exact cycle on 97th token",
  );
  assert.ok(
    nativeRes97.candidates.some((c) => c.edgeIds.join("->") === `${idBase99}->${idProp99}`),
    "native lossless B&B must discover exact cycle on 100th token",
  );

  const nativeLongRes = await nativeGraph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: idLongOut, amountIn: UNIT, amountOut: (UNIT * 104n) / 100n }],
    { fundingTokens: [WETH], maxHops: 4, minSpreadBps: 2, maxCandidates: 16, requireOverlayEdge: true },
  );
  assert.equal(nativeLongRes.usedFrozenClosure, true);
  assert.equal(nativeLongRes.closureFallbackNonBlocking, false);
  assert.ok(
    nativeLongRes.candidates.some((c) => c.edgeIds.join("->") === `${idLongIn}->${idLongOut}`),
    "native lossless B&B must discover exact cycle on unregistered long-tail token",
  );
});

test("Wave A P0-01b: cut-block first frame under strictDeadline: true awaits deduplicated lossless B&B build with zero legacy DFS fallback", async () => {
  const tokA = addr(0x8b9901);
  const eBaseIn = makeClosureTestEdge("p001b-base-in", addr(0x8b0001), WETH, tokA);
  const eBaseOut = makeClosureTestEdge("p001b-base-out", addr(0x8b0002), tokA, WETH);
  const ePropOut = makeClosureTestEdge("p001b-prop-out", addr(0x8b0003), tokA, WETH);
  const edges = Object.freeze([eBaseIn, eBaseOut, ePropOut]);
  const idBaseIn = blockScanEdgeKey(eBaseIn);
  const idBaseOut = blockScanEdgeKey(eBaseOut);
  const idPropOut = blockScanEdgeKey(ePropOut);

  const snap8200 = mkPartialClosureSnap(
    8200,
    edges,
    new Map([
      [idBaseIn, { num: 100n, den: 100n }],
      [idBaseOut, { num: 99n, den: 100n }],
    ]),
  );
  const snap8201 = mkPartialClosureSnap(
    8201,
    edges,
    new Map([
      [idBaseIn, { num: 101n, den: 100n }],
      [idBaseOut, { num: 99n, den: 100n }],
    ]),
  );

  // 1. Mock contract: two concurrent cut-block first frames with strictDeadline: true share ONE
  //    in-flight lossless build (~15ms) and BOTH execute lossless B&B (0 legacy DFS calls).
  let buildCalls = 0;
  let dfsCalls = 0;
  let closureCalls = 0;
  let buildDelayMs = 15;
  let releaseSlowBuild: (() => void) | undefined;

  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => {
      dfsCalls++;
      return {};
    },
    enumerateWithOverlayAsync: async () => {
      dfsCalls++;
      return { stats: {}, cycles: [{ indices: [0, 2], num: 105n, den: 100n }] };
    },
    buildFrozenClosure: (hubs) => {
      buildCalls++;
      return { baseRevision: buildCalls, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 1 };
    },
    buildFrozenClosureAsync: async (hubs) => {
      buildCalls++;
      if (buildDelayMs > 0) {
        await new Promise<void>((r) => setTimeout(r, buildDelayMs));
      } else {
        await new Promise<void>((r) => {
          releaseSlowBuild = r;
        });
      }
      return { baseRevision: buildCalls, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 12 };
    },
    enumerateWithFrozenClosure: () => {
      closureCalls++;
      return {};
    },
    enumerateWithFrozenClosureAsync: async () => {
      closureCalls++;
      return { stats: {}, cycles: [{ indices: [0, 2], num: 106n, den: 100n }] };
    },
  };

  const mockGraph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
  mockGraph.applyPricing(snap8200);
  mockGraph.setDefaultFundingTokens([WETH]);
  mockGraph.ensureStandbySlots([idPropOut], { priorityClosureHubs: true });
  await mockGraph.buildFrozenClosureAsync({ allowProtocolRepeats: true, maxBaseHops: 3 });
  assert.equal(buildCalls, 1);

  // Cut block 8200 -> 8201: closure becomes cold (hasReadyClosure === false)
  mockGraph.applyPricing(snap8201);
  assert.equal(mockGraph.hasReadyClosure([WETH, tokA], true, 4), false);

  const [cutRes1, cutRes2] = await Promise.all([
    mockGraph.enumerateWithPostVictimOverlayAsync(
      [{ edgeId: idPropOut, amountIn: UNIT, amountOut: (UNIT * 105n) / 100n }],
      { fundingTokens: [WETH], maxHops: 4, strictDeadline: true, deadlineAtMs: Date.now() + 250 },
    ),
    mockGraph.enumerateWithPostVictimOverlayAsync(
      [{ edgeId: idPropOut, amountIn: UNIT, amountOut: (UNIT * 106n) / 100n }],
      { fundingTokens: [WETH], maxHops: 4, strictDeadline: true, deadlineAtMs: Date.now() + 250 },
    ),
  ]);
  assert.equal(buildCalls, 2, "concurrent cut-block first frames must deduplicate onto ONE lossless build");
  assert.equal(dfsCalls, 0, "cut-block strictDeadline first frames must NEVER fall back to legacy DFS");
  assert.equal(closureCalls, 2, "both cut-block first frames must execute lossless B&B");
  assert.equal(cutRes1.usedFrozenClosure, true);
  assert.equal(cutRes2.usedFrozenClosure, true);
  assert.equal(cutRes1.closureFallbackNonBlocking, false);
  assert.equal(cutRes2.closureFallbackNonBlocking, false);
  assert.ok((cutRes1.closureWaitMs ?? 0) >= 8, `expected closureWaitMs >= 8ms, got ${cutRes1.closureWaitMs}`);
  assert.deepEqual(cutRes1.candidates[0]?.edgeIds, [idBaseIn, idPropOut]);

  // Verify strict deadline bound when an abnormally slow build exceeds remaining budget:
  // must bound wait to deadlineAtMs and STILL NEVER fall back to legacy DFS.
  const snap8202 = mkPartialClosureSnap(
    8202,
    edges,
    new Map([
      [idBaseIn, { num: 102n, den: 100n }],
      [idBaseOut, { num: 99n, den: 100n }],
    ]),
  );
  buildDelayMs = 0; // block on manual releaseSlowBuild
  mockGraph.applyPricing(snap8202);
  const tTimeout0 = performance.now();
  const timedOutRes = await mockGraph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: idPropOut, amountIn: UNIT, amountOut: (UNIT * 105n) / 100n }],
    { fundingTokens: [WETH], maxHops: 4, strictDeadline: true, deadlineAtMs: Date.now() + 20 },
  );
  const timeoutWallMs = performance.now() - tTimeout0;
  assert.ok(timeoutWallMs < 150, `strictDeadline must bound build wait (got ${timeoutWallMs.toFixed(1)}ms)`);
  assert.equal(dfsCalls, 0, "strictDeadline timeout during slow build must STILL never fall back to legacy DFS");
  assert.equal(timedOutRes.usedFrozenClosure, true);
  assert.equal(timedOutRes.closureFallbackNonBlocking, false);
  assert.equal(timedOutRes.candidates.length, 0);
  // Release slow background build -> next frame immediately hits warm lossless B&B with 0 wait!
  releaseSlowBuild?.();
  await new Promise((r) => setTimeout(r, 10));
  const afterWarmRes = await mockGraph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: idPropOut, amountIn: UNIT, amountOut: (UNIT * 105n) / 100n }],
    { fundingTokens: [WETH], maxHops: 4, strictDeadline: true, deadlineAtMs: Date.now() + 100 },
  );
  assert.equal(afterWarmRes.usedFrozenClosure, true);
  assert.equal(afterWarmRes.closureWaitMs, 0);
  assert.equal(dfsCalls, 0);
  assert.deepEqual(afterWarmRes.candidates[0]?.edgeIds, [idBaseIn, idPropOut]);

  // 2. Real native Rust JointGraphSession: cut-block first frame under strictDeadline: true (cold closure)
  const nativeGraph = new BackrunOverlayGraph();
  nativeGraph.applyPricing(snap8200);
  nativeGraph.setDefaultFundingTokens([WETH]);
  nativeGraph.ensureStandbySlots([idPropOut], { priorityClosureHubs: true });
  await nativeGraph.buildFrozenClosureAsync({ allowProtocolRepeats: true, maxBaseHops: 3 });

  // Cut block 8200 -> 8201 without pre-awaiting buildFrozenClosureAsync
  nativeGraph.applyPricing(snap8201);
  assert.equal(nativeGraph.hasReadyClosure([WETH, tokA], true, 4), false);

  const nativeCutRes = await nativeGraph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: idPropOut, amountIn: UNIT, amountOut: (UNIT * 105n) / 100n }],
    { fundingTokens: [WETH], maxHops: 4, minSpreadBps: 2, strictDeadline: true, deadlineAtMs: Date.now() + 250 },
  );
  assert.equal(nativeCutRes.usedFrozenClosure, true, "native cut-block first frame under strictDeadline must use lossless B&B");
  assert.equal(nativeCutRes.closureFallbackNonBlocking, false);
  assert.ok(
    nativeCutRes.candidates.some((c) => c.edgeIds.join("->") === `${idBaseIn}->${idPropOut}`),
    "native cut-block first frame must return exact winning cycle on new block pricing",
  );
});

test("Wave A R2 P0-01: cut-block closure timeout and native deadlineHit classify as deadline_or_aborted and NEVER convergence-cache empty frames", async () => {
  const OWNER = "0x1111111111111111111111111111111111111111";
  const EXECUTOR = "0xfF09D458a414F624Ad2B9D6277e8b5f0AcB0d4aB".toLowerCase();
  const FEE_RECIPIENT = "0x85c2e985a4fb5c3ff25ee27ee424abd851e4cb33";
  const SLOT_1 = "0x" + "01".repeat(32);
  const VAL_1 = "0x" + "11".repeat(32);

  const tokA = addr(0x8c9901);
  const poolBaseIn = addr(0x8c0001);
  const poolBaseOut = addr(0x8c0002);
  const poolProp = addr(0x8c0003);
  const eBaseIn = makeClosureTestEdge("r2p001-base-in", poolBaseIn, WETH, tokA);
  const eBaseOut = makeClosureTestEdge("r2p001-base-out", poolBaseOut, tokA, WETH);
  const ePropOut = makeClosureTestEdge("r2p001-prop-out", poolProp, tokA, WETH);
  const edges = Object.freeze([eBaseIn, eBaseOut, ePropOut]);
  const idBaseIn = blockScanEdgeKey(eBaseIn);
  const idBaseOut = blockScanEdgeKey(eBaseOut);
  const idPropOut = blockScanEdgeKey(ePropOut);

  const snap8300 = mkPartialClosureSnap(
    8300,
    edges,
    new Map([
      [idBaseIn, { num: 100n, den: 100n }],
      [idBaseOut, { num: 99n, den: 100n }],
      [idPropOut, { num: 98n, den: 100n }],
    ]),
  );
  const snap8301 = mkPartialClosureSnap(
    8301,
    edges,
    new Map([
      [idBaseIn, { num: 101n, den: 100n }],
      [idBaseOut, { num: 99n, den: 100n }],
      [idPropOut, { num: 98n, den: 100n }],
    ]),
  );

  const makeHeader = (num: number): BlockScanObservedHeader => ({
    number: num,
    hash: blockHash(num),
    parentHash: blockHash(num - 1),
    timestamp: Math.floor(Date.now() / 1_000),
    gasLimit: 36_000_000n,
    gasUsed: 15_000_000n,
    baseFeePerGas: 1_000_000_000n,
    transactionHashes: [],
  });
  const obs8300 = makeHeader(8300);
  const obs8301 = makeHeader(8301);
  const head8301: BackrunBlockHeader = {
    number: obs8301.number,
    hash: obs8301.hash,
    parentHash: obs8301.parentHash,
    timestamp: obs8301.timestamp,
    gasLimit: obs8301.gasLimit,
    gasUsed: obs8301.gasUsed,
    baseFeePerGas: obs8301.baseFeePerGas ?? 0n,
  };

  let buildCalls = 0;
  let closureEnumCalls = 0;
  let releaseCutBlockBuild: (() => void) | undefined;
  let enumMode: "win" | "native_deadline_hit" | "empty" = "win";
  let slotBaseIn = 0;
  let slotPropOut = 2;

  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => ({}),
    enumerateWithOverlayAsync: async () => ({ stats: {}, cycles: [] }),
    buildFrozenClosure: (hubs) => {
      buildCalls++;
      return { baseRevision: buildCalls, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 0.2 };
    },
    buildFrozenClosureAsync: async (hubs) => {
      buildCalls++;
      if (buildCalls === 2) {
        // Cut-block 8300 -> 8301 build stalls past strict enum sub-budget (~28ms) while 500ms frame budget is still alive.
        await new Promise<void>((resolve) => {
          releaseCutBlockBuild = resolve;
        });
      }
      return { baseRevision: buildCalls, hubCount: hubs.length, bucketCount: 1, totalPaths: 1, buildMs: 1.0 };
    },
    enumerateWithFrozenClosure: () => ({}),
    enumerateWithFrozenClosureAsync: async () => {
      closureEnumCalls++;
      if (enumMode === "native_deadline_hit") {
        return { stats: { deadlineHit: true }, cycles: [] };
      }
      if (enumMode === "empty") {
        return { stats: { deadlineHit: false }, cycles: [] };
      }
      return {
        stats: { deadlineHit: false },
        cycles: [{ indices: [slotBaseIn, slotPropOut], num: 106n, den: 100n }],
      };
    },
  };

  let latestSnap: BlockScanStateSnapshot = snap8300 as unknown as BlockScanStateSnapshot;
  let pricingListener:
    | ((snapshot: BlockScanStateSnapshot, header?: BlockScanObservedHeader) => void)
    | undefined;
  const passiveResolver = Object.assign(() => [], {
    passiveStateKeys: (addrs: readonly string[]) =>
      addrs.some((a) => a.toLowerCase() === poolProp) ? [idPropOut] : [],
  });
  const scheduler = new RethTransportScheduler({ capacity: 4, producerReserved: 1 });
  const mockRuntime = {
    sqlProducer: { trials: { ids: new Set<string>() }, flashTokens: [WETH] },
    rethTransportScheduler: scheduler,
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
    latestPricingSnapshot: () => latestSnap,
    onPricingPublished: (cb: (snapshot: BlockScanStateSnapshot, header?: BlockScanObservedHeader) => void) => {
      pricingListener = cb;
      return () => {
        if (pricingListener === cb) pricingListener = undefined;
      };
    },
    headerFor: (h: string) => {
      const low = h.toLowerCase();
      if (low === obs8300.hash.toLowerCase()) return obs8300;
      if (low === obs8301.hash.toLowerCase()) return obs8301;
      return undefined;
    },
    strictRuntimeRoot: () => ({ resolveBlockTouchedStateKeys: passiveResolver }),
    openExecutionLegSession: () => ({
      source: { number: latestSnap.sourceBlock, hash: latestSnap.sourceBlockHash, generation: latestSnap.generation },
      executor: EXECUTOR,
      prepareEdges: async () => {},
      isPrepared: () => true,
      preparedCount: () => edges.length,
      preparedEdgeIds: () => [idBaseIn, idBaseOut, idPropOut],
      sessionFor: () => undefined,
      close: async () => {},
    }),
    strictSessionFor: async () => ({
      fundingChoices: () => [],
      fundingLiquidityView: () => ({ borrowable: () => 0n, source: () => null }),
    }),
  } as unknown as Parameters<typeof createBackrunVictimRuntime>[0]["runtime"];
  const mockProvider = { getCode: async () => "0x" } as unknown as ethers.JsonRpcProvider;

  const makeStreamSnap = (seq: number, digestSuffix: string): BuilderStateStreamSnapshot => {
    const merged: SanitizedStateDiffOverrides = Object.freeze({
      [poolProp]: Object.freeze({ [SLOT_1]: VAL_1 }),
    });
    const stateDiffDigest = `${computeStateDiffDigest(merged)}:${digestSuffix}`;
    const now = Date.now();
    return {
      streamName: "bombora",
      wsUrl: "wss://mock.bombora",
      connectionEpoch: 1,
      seq,
      targetBlock: 8302,
      targetSlot: 9302,
      feeRecipient: FEE_RECIPIENT,
      hasTrustedMetadata: true,
      receivedAtMs: now,
      earliestExpiresAtMs: now + 10_000,
      activeVenueCount: 1,
      venues: [
        {
          venueKey: `quote:${poolProp}`,
          quoteAddress: poolProp,
          maker: "MakerProp",
          pricedAddresses: [poolProp],
          stateDiffAddresses: [poolProp],
          stateDiff: merged,
          inputDigest: `vd-${digestSuffix}`,
          updatedAtMs: now,
          expiresAtMs: now + 10_000,
        },
      ],
      pricedAddresses: [poolProp],
      stateDiffAddresses: [poolProp],
      withdrawnAddresses: [],
      conflictingAddresses: [],
      mergedStateDiff: merged,
      stateDiffDigest,
      slotCount: 1,
      venueInputDigests: { [`quote:${poolProp}`]: `vd-${digestSuffix}` },
    };
  };

  let victimRuntime: Awaited<ReturnType<typeof createBackrunVictimRuntime>> | undefined;
  try {
    victimRuntime = await createBackrunVictimRuntime({
      runtime: mockRuntime,
      provider: mockProvider,
      rpcUrl: "http://127.0.0.1:1",
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      dryRun: true,
      graphSessionFactory: () => mockSession,
      log: () => {},
    });
    await victimRuntime.ready();
    await victimRuntime.settled();

    const slotMap = (victimRuntime.graph as unknown as { slotByEdgeId: Map<string, number> }).slotByEdgeId;
    slotBaseIn = slotMap.get(idBaseIn)!;
    slotPropOut = slotMap.get(idPropOut)!;
    assert.equal(buildCalls, 1, "block 8300 initial closure build should complete");

    // Cut block 8300 -> 8301: closure becomes cold and build #2 blocks on releaseCutBlockBuild.
    latestSnap = snap8301 as unknown as BlockScanStateSnapshot;
    pricingListener?.(latestSnap, obs8301);
    assert.equal(victimRuntime.graph.hasReadyClosure([WETH, tokA], true, 4), false);
    assert.equal(
      "getPropAmmCacheForStream" in victimRuntime,
      false,
      "legacy JS PropAmmBlockQuoteCache must be physically deleted",
    );

    const preCachedQuote = [{ edgeId: idPropOut, amountIn: UNIT, amountOut: (UNIT * 106n) / 100n }];

    // 1. Cut-block Frame 1: 500ms frame budget is NOT expired, yet strict ~28ms enum sub-budget
    //    hits deadlineAtMs waiting on closure build #2 -> MUST classify as `deadline_or_aborted`
    //    (NEVER `no_overlay_cycles`)!
    const snapA1 = makeStreamSnap(1, "cut-block-same");
    const r1 = await victimRuntime.evaluateStateOverride({
      streamName: snapA1.streamName,
      snapshotSeq: snapA1.seq,
      head: head8301,
      stateDiff: snapA1.mergedStateDiff,
      pricedEdgeIds: [],
      preCachedQuotes: preCachedQuote,
      evalBudgetMs: 500,
    });
    assert.equal(
      r1.outcome,
      "deadline_or_aborted",
      `cut-block closure enum timeout inside 500ms frame must be deadline_or_aborted, got ${r1.outcome}`,
    );
    assert.ok(
      r1.timingsMs.total < 350,
      `frame budget (500ms) must not be expired when enum sub-budget times out (got ${r1.timingsMs.total}ms)`,
    );
    assert.equal(closureEnumCalls, 0);

    // Release background closure build #2 -> closure becomes warm.
    releaseCutBlockBuild?.();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(victimRuntime.graph.hasReadyClosure([WETH, tokA], true, 4), true);

    // Frame 2 with IDENTICAL head, stateDiff, and preCachedQuote:
    // MUST re-enumerate and discover the winning cycle [idBaseIn, idPropOut]!
    const snapA2 = makeStreamSnap(2, "cut-block-same");
    assert.equal(snapA2.stateDiffDigest, snapA1.stateDiffDigest);
    const r2 = await victimRuntime.evaluateStateOverride({
      streamName: snapA2.streamName,
      snapshotSeq: snapA2.seq,
      head: head8301,
      stateDiff: snapA2.mergedStateDiff,
      pricedEdgeIds: [],
      preCachedQuotes: preCachedQuote,
      evalBudgetMs: 500,
    });
    assert.equal(closureEnumCalls, 1, "Frame 2 MUST re-enumerate once closure is ready");
    assert.notEqual(r2.outcome, "no_overlay_cycles");
    assert.notEqual(r2.outcome, "deadline_or_aborted");
    assert.ok(
      (r2.overlayCandidatesCount ?? 0) >= 1,
      `Frame 2 must discover winning cycle, got overlayCandidatesCount=${r2.overlayCandidatesCount}`,
    );
    assert.equal(
      r2.topCandidates?.some((c) => c.edgeIds.join("->") === `${idBaseIn}->${idPropOut}`),
      true,
      "Frame 2 topCandidates must contain winning cycle [idBaseIn, idPropOut]",
    );

    // 2. Native Rust mid-flight `stats: { deadlineHit: true }` with `cycles: []` inside 500ms budget:
    //    MUST also classify as `deadline_or_aborted`!
    enumMode = "native_deadline_hit";
    const snapB1 = makeStreamSnap(3, "native-deadline-same");
    const r3 = await victimRuntime.evaluateStateOverride({
      streamName: snapB1.streamName,
      snapshotSeq: snapB1.seq,
      head: head8301,
      stateDiff: snapB1.mergedStateDiff,
      pricedEdgeIds: [],
      preCachedQuotes: preCachedQuote,
      evalBudgetMs: 500,
    });
    assert.equal(r3.outcome, "deadline_or_aborted");
    assert.equal(closureEnumCalls, 2);

    enumMode = "win";
    const snapB2 = makeStreamSnap(4, "native-deadline-same");
    const r4 = await victimRuntime.evaluateStateOverride({
      streamName: snapB2.streamName,
      snapshotSeq: snapB2.seq,
      head: head8301,
      stateDiff: snapB2.mergedStateDiff,
      pricedEdgeIds: [],
      preCachedQuotes: preCachedQuote,
      evalBudgetMs: 500,
    });
    assert.equal(closureEnumCalls, 3);
    assert.equal(
      r4.topCandidates?.some((c) => c.edgeIds.join("->") === `${idBaseIn}->${idPropOut}`),
      true,
    );

    // 3. Control: genuine warm empty enumeration (deadlineHit: false, cycles: []) returns `no_overlay_cycles`.
    enumMode = "empty";
    const snapC1 = makeStreamSnap(5, "warm-empty-same");
    const r5 = await victimRuntime.evaluateStateOverride({
      streamName: snapC1.streamName,
      snapshotSeq: snapC1.seq,
      head: head8301,
      stateDiff: snapC1.mergedStateDiff,
      pricedEdgeIds: [],
      preCachedQuotes: preCachedQuote,
      evalBudgetMs: 500,
    });
    assert.equal(r5.outcome, "no_overlay_cycles");
    assert.equal(closureEnumCalls, 4);
  } finally {
    releaseCutBlockBuild?.();
    await victimRuntime?.shutdown();
  }
});

test("State stream reserves dependency-only slots before the native block snapshot", async () => {
  const owner = addr(0xa011);
  const executor = addr(0xa012);
  const token = addr(0xa013);
  const oracle = addr(0xa014);
  const base = makeClosureTestEdge("base", addr(0xa015), WETH, token);
  const passive = makeClosureTestEdge("pool", addr(0xa016), token, WETH);
  const baseId = blockScanEdgeKey(base);
  const passiveId = blockScanEdgeKey(passive);
  const snap = mkPartialClosureSnap(8710, [base, passive], new Map([
    [baseId, { num: 1n, den: 1n }],
  ])) as unknown as BlockScanStateSnapshot;
  const header = {
    number: 8710, hash: blockHash(8710), parentHash: blockHash(8709),
    timestamp: Math.floor(Date.now() / 1000), baseFeePerGas: 1_000_000_000n,
    gasLimit: 36_000_000n, gasUsed: 15_000_000n, transactionHashes: [],
  };
  const root = {
    blockTouchedDependencyAddresses: () => [oracle],
    resolveBlockTouchedStateKeys: Object.assign(() => [], {
      passiveStateKeys: (addresses: readonly string[]) => addresses.includes(oracle) ? [passiveId] : [],
    }),
  };
  const runtime = {
    sqlProducer: { trials: { ids: new Set<string>() }, flashTokens: [WETH] },
    rethTransportScheduler: new RethTransportScheduler({ capacity: 4, producerReserved: 1 }),
    enumerationMaxHops: 6,
    executionCore: createExecutionCore({
      dryRun: true, env: {}, rpcUrl: "http://127.0.0.1:1", executor, owner,
      executorCode: "0x", override: loadBotVmRuntimeCode(owner),
    }),
    latestPricingSnapshot: () => snap,
    onPricingPublished: () => () => {},
    headerFor: () => header,
    strictRuntimeRoot: () => root,
    openExecutionLegSession: () => ({
      source: { number: header.number, hash: header.hash, generation: header.number },
      executor, prepareEdges: async () => {}, isPrepared: () => false,
      preparedCount: () => 0, preparedEdgeIds: () => [],
      sessionFor: () => undefined, close: async () => {},
    }),
    strictSessionFor: async () => ({
      fundingChoices: () => [],
      fundingLiquidityView: () => ({ borrowable: () => 0n, source: () => null }),
    }),
  } as unknown as Parameters<typeof createBackrunVictimRuntime>[0]["runtime"];
  const victim = await createBackrunVictimRuntime({
    runtime, provider: { getCode: async () => "0x" } as unknown as ethers.JsonRpcProvider,
    rpcUrl: "http://127.0.0.1:1", executorAddress: executor, ownerAddress: owner,
    dryRun: true, log: () => {},
  });
  try {
    await victim.ready();
    await victim.settled();
    type Handle = Parameters<typeof victim.attachStateStreamRuntime>[0];
    const commits: Parameters<Handle["commitBlockState"]>[0][] = [];
    const detach = victim.attachStateStreamRuntime({
      commitBlockState(req: Parameters<Handle["commitBlockState"]>[0]) { commits.push(req); return {}; },
    } as unknown as Handle);
    detach();
    assert.equal(commits.length, 1);
    const commit = commits[0]!;
    assert.deepEqual(commit.propAmmStateDiffEdgesByAddress?.[oracle], [passiveId]);
    const slot = commit.edgeSlotMap?.[passiveId];
    assert.ok(typeof slot === "number");
    assert.equal(slot, victim.graph.getEdgeSlotMap()[passiveId]);
    assert.notEqual(slot, commit.edgeSlotMap?.[baseId]);
    assert.equal(commit.edgeTopology?.find(e => e.edgeId === passiveId)?.slotIndex, slot);
    assert.equal(victim.graph.getQuote(passiveId), undefined);
    assert.equal(commit.refreshedQuotes.some(q => q.edgeId === passiveId), false);
  } finally {
    await victim.shutdown();
  }
});
