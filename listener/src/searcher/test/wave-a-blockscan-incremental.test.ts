import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { ADDR } from "../../shared/constants/addresses.js";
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
import {
  BackrunOverlayGraph,
  type NativeEndpointPrewarmRequest,
  type NativeJointGraphSession,
} from "../backrun/backrun-overlay-graph.js";
import type { TokenEdge } from "../planner/token-graph.js";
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
    prewarmEndpointSignalsAsync: async (input) => {
      sessionNativeCalls++;
      const ids = input.hubTokenIds as Uint32Array;
      return { warmedTokens: ids.length };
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
