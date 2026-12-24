import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import type { EffectiveEnumerationPricing, EffectiveMidRow } from "../blockscan-runtime.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { PropAmmBlockQuoteCache } from "../runtime/backrun-victim-runtime.js";
import {
  DEFAULT_STATE_STREAM_MAX_PROBE_EDGES,
  DEFAULT_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK,
  DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS,
  parseBuilderStateStreamTriggerEnv,
} from "../runtime/builder-state-stream-trigger.js";
import type { BuilderStateStreamSnapshot } from "../orderflow/builder-state-stream-source.js";
import { scanBlockWindowTransactions, type BlockRpcCache } from "../competitor-triage.js";
import {
  buildLiveRunGapReport,
  formatLiveRunGapReport,
  normalizeBuilderFamily,
} from "../live-run-gap-report.js";
import { EMPTY_FAMILY_CALL_FOLDING_POLICY } from "../venues/selector-family-call-folding.js";

const E18 = 10n ** 18n;
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const POOL_METRIC_A = "0x2639728c00000000000000000000000000000001";
const POOL_METRIC_B = "0x8c75f6bb00000000000000000000000000000002";
const POOL_UNI = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
const POOL_EKUBO = "0x00000000000014aa86c5d3c41765bb24e11bd701";
const SHARED_ORACLE_RESOURCE = "execution-resource:0xdfddf9a300000000000000000000000000000009";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

function padTopicAddress(addr: string): string {
  return "0x" + addr.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

function padUint256(v: bigint): string {
  return "0x" + v.toString(16).padStart(64, "0");
}

function makeEdge(
  id: string,
  target: string,
  tokenIn: string,
  tokenOut: string,
  stateResourceKeys?: readonly string[],
): TokenEdge {
  return Object.freeze({
    id,
    canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
    instanceKey: `${target.toLowerCase()}:0xe24f0884`,
    adapterId: "selector-e24f0884",
    target: target.toLowerCase(),
    tokenIn: tokenIn.toLowerCase(),
    tokenOut: tokenOut.toLowerCase(),
    slotKind: "swap" as const,
    ...deriveEdgeTaxonomy("swap"),
    ...(stateResourceKeys ? { stateResourceKeys: Object.freeze([...stateResourceKeys]) } : {}),
  }) as unknown as TokenEdge;
}

function makePricing(
  edges: readonly TokenEdge[],
  quotes: ReadonlyArray<readonly [string, bigint, bigint]>,
): EffectiveEnumerationPricing {
  const src = { number: 300, hash: "0x" + "aa".repeat(32), generation: 300 };
  const byId = new Map(edges.map((e) => [e.canonicalEdgeId as string, e]));
  const rows = new Map<string, EffectiveMidRow>();
  for (const [edgeId, amountIn, amountOut] of quotes) {
    const e = byId.get(edgeId)!;
    rows.set(edgeId, {
      edgeId,
      status: "quoted",
      effectiveMid: Number(amountOut) / Number(amountIn),
      amountIn,
      amountOut,
      instanceKey: (e as unknown as { instanceKey?: string }).instanceKey ?? e.target.toLowerCase(),
      tokenIn: e.tokenIn,
      tokenOut: e.tokenOut,
    } as EffectiveMidRow);
  }
  return {
    graph: { edges },
    sourceBlock: src.number,
    sourceBlockHash: src.hash,
    generation: src.generation,
    effectiveMids: { source: src, reference: "default" as const, referenceWethInput: 1n, complete: true, wallMs: 0, rows },
  } as unknown as EffectiveEnumerationPricing;
}

test("Live Fix 1a: shared execution-resource disabled siblings & 1-sided reverse failure must not wipe fresh overlay quotes", () => {
  // Metric Pool A and Metric Pool B share the same read-only oracle execution-resource.
  const eAFwd = makeEdge("metricA:weth->usdc", POOL_METRIC_A, WETH, USDC, [
    `execution-resource:${POOL_METRIC_A}`,
    SHARED_ORACLE_RESOURCE,
  ]);
  const eARev = makeEdge("metricA:usdc->weth", POOL_METRIC_A, USDC, WETH, [
    `execution-resource:${POOL_METRIC_A}`,
    SHARED_ORACLE_RESOURCE,
  ]);
  const eBFwd = makeEdge("metricB:weth->usdc", POOL_METRIC_B, WETH, USDC, [
    `execution-resource:${POOL_METRIC_B}`,
    SHARED_ORACLE_RESOURCE,
  ]);
  const eUni = makeEdge("uni:usdc->weth", POOL_UNI, USDC, WETH);

  const g = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  g.applyPricing(
    makePricing(
      [eAFwd, eARev, eBFwd, eUni],
      [
        ["metricA:weth->usdc", E18, 100_000_000n],
        ["metricA:usdc->weth", 100_000_000n, E18],
        // Stale block-N quote on Pool B that looks very profitable if leaked:
        ["metricB:weth->usdc", E18, 120_000_000n],
        ["uni:usdc->weth", 102_000_000n, E18],
      ],
    ),
  );

  // Pool A forward succeeds freshly (105 USDC > 102 USDC uni), while:
  // - Pool A reverse failed in R2 (`metricA:usdc->weth` in disabledOverlayEdgeIds)
  // - Pool B was capped/failed in R2 (`metricB:weth->usdc` in disabledOverlayEdgeIds, sharing SHARED_ORACLE_RESOURCE)
  const res = g.enumerateWithPostVictimOverlay(
    [{ edgeId: "metricA:weth->usdc", amountIn: E18, amountOut: 105_000_000n }],
    {
      disabledOverlayEdgeIds: ["metricA:usdc->weth", "metricB:weth->usdc"],
      onlyImprovedSignals: false,
      requireOverlayEdge: true,
    },
  );
  const paths = res.candidates.map((c) => c.edgeIds.join("->"));
  assert.ok(
    paths.includes("metricA:weth->usdc->uni:usdc->weth"),
    `freshly probed Metric Pool A must survive shared-oracle & reverse-dir disable; got ${JSON.stringify(paths)}`,
  );
  assert.ok(
    !paths.some((p) => p.includes("metricB:weth->usdc")),
    `disabled Pool B must remain strictly masked (no stale base-graph fallback); got ${JSON.stringify(paths)}`,
  );

  // Passive overlay quote on Pool A must also survive Pool B sharing SHARED_ORACLE_RESOURCE
  const resPassive = g.enumerateWithPostVictimOverlay(
    [{ edgeId: "uni:usdc->weth", amountIn: 101_000_000n, amountOut: E18 }],
    {
      passiveOverlayQuotes: [{ edgeId: "metricA:weth->usdc", amountIn: E18, amountOut: 105_000_000n }],
      disabledOverlayEdgeIds: ["metricB:weth->usdc"],
      onlyImprovedSignals: false,
      requireOverlayEdge: true,
    },
  );
  assert.ok(
    resPassive.candidates.some((c) => c.edgeIds.includes("metricA:weth->usdc")),
    "fresh passiveOverlayQuotes must not be wiped by a sibling pool sharing an execution-resource",
  );
});

test("Live Fix 1b & 2: state-stream defaults (400 / 3500ms / 64) and cached failed-edge depDigest reuse without re-probe", () => {
  assert.equal(DEFAULT_STATE_STREAM_MAX_PROBE_EDGES, 400);
  assert.equal(DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS, 3_500);
  assert.equal(DEFAULT_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK, 64);

  const envDefaults = parseBuilderStateStreamTriggerEnv({ env: {} });
  assert.equal(envDefaults.maxProbeEdges, 400);
  assert.equal(envDefaults.slotCutoffGraceMs, 3_500);
  assert.equal(envDefaults.maxReplacementsPerBlock, 64);

  // When a failed edge's own venue inputDigest is unchanged (another venue updated), it hits depDigest cache without re-probing.
  const cache = new PropAmmBlockQuoteCache();
  const slotA = "0x" + "01".repeat(32);
  const slotOther = "0x" + "02".repeat(32);
  const head = {
    number: 300,
    hash: "0x" + "bb".repeat(32),
    timestamp: 1_798_000_000,
    baseFeePerGas: 100_000_000n,
  };
  const makeSnap = (seq: number, otherVal: string): BuilderStateStreamSnapshot => ({
    streamName: "bombora",
    connectionEpoch: 1,
    seq,
    targetBlock: 301,
    targetSlot: 10,
    receivedAtMs: 1_798_000_001_000 + seq * 100,
    earliestExpiresAtMs: 1_798_000_010_000,
    hasTrustedMetadata: true,
    stateDiffDigest: `digest-${seq}`,
    pricedAddresses: [POOL_METRIC_A, POOL_METRIC_B],
    stateDiffAddresses: [POOL_METRIC_A, POOL_METRIC_B],
    withdrawnAddresses: [],
    conflictingAddresses: [],
    mergedStateDiff: {
      [POOL_METRIC_A]: { [slotA]: "0x" + "11".repeat(32) },
      [POOL_METRIC_B]: { [slotOther]: otherVal },
    },
    venues: [
      {
        venueKey: "vA",
        inputDigest: "vA-stable",
        pricedAddresses: [POOL_METRIC_A],
        stateDiffAddresses: [POOL_METRIC_A],
        expiresAtMs: 1_798_000_010_000,
      } as any,
      {
        venueKey: "vB",
        inputDigest: `vB-${seq}`,
        pricedAddresses: [POOL_METRIC_B],
        stateDiffAddresses: [POOL_METRIC_B],
        expiresAtMs: 1_798_000_010_000,
      } as any,
    ],
  });
  const resolveAddrs = (addrs: readonly string[]) => {
    const ids: string[] = [];
    if (addrs.includes(POOL_METRIC_A)) ids.push("edge-fail-a");
    if (addrs.includes(POOL_METRIC_B)) ids.push("edge-ok-b");
    return { edgeIds: ids, skippedBlockMismatch: false };
  };
  const expand = (ids: Iterable<string>) => new Set(ids);

  const plan1 = cache.prepareSnapshot({
    snapshot: makeSnap(1, "0x" + "22".repeat(32)),
    head,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan1.status, "ready");
  assert.deepEqual(plan1.dirtyPricedEdgeIds.sort(), ["edge-fail-a", "edge-ok-b"]);

  cache.commitMeasurement(
    plan1,
    {
      quotes: [{ edgeId: "edge-ok-b", amountIn: E18, amountOut: 105_000_000n }],
      attemptedEdgeIds: ["edge-fail-a", "edge-ok-b"],
      failedEdgeIds: ["edge-fail-a"],
      deferredEdgeIds: [],
      cappedEdgeIds: [],
      round2Ms: 1,
    },
    expand,
  );

  // Frame 2 mutates ONLY venue vB; failed edge on vA hits depDigest cache (only vB is dirty).
  const plan2 = cache.prepareSnapshot({
    snapshot: makeSnap(2, "0x" + "33".repeat(32)),
    head,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan2.status, "ready");
  assert.deepEqual(plan2.dirtyPricedEdgeIds, ["edge-ok-b"], "unchanged failed venue must hit depDigest cache without re-probing");
  assert.ok(plan2.disabledEdgeIds.includes("edge-fail-a"), "cached failed edge must stay disabled");
});

test("Gap P0-4: scanBlockWindowTransactions retries transient trace failures and surfaces permanent failures in traceFailedBlocks", async () => {
  const miner = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97"; // titan
  const tx1 = "0x" + "11".repeat(32);
  const tx2 = "0x" + "22".repeat(32);
  let blk101Attempts = 0;

  const mockRpc = async (method: string, params: unknown[]) => {
    const tag = String(params[0] ?? "");
    const bn = parseInt(tag, 16);
    const txHash = bn === 101 ? tx1 : tx2;
    if (method === "eth_getBlockByNumber") {
      return {
        number: tag,
        timestamp: "0x69400000",
        miner,
        extraData: "0x",
        baseFeePerGas: "0x3b9aca00",
        transactions: [{ hash: txHash, from: "0x" + "aa".repeat(20), to: "0x" + "bb".repeat(20) }],
      };
    }
    if (method === "eth_getBlockReceipts") {
      return [
        {
          transactionHash: txHash,
          transactionIndex: "0x0",
          from: "0x" + "aa".repeat(20),
          to: "0x" + "bb".repeat(20),
          status: "0x1",
          gasUsed: "0x5208",
          effectiveGasPrice: "0x3b9aca00",
          logs: [],
        },
      ];
    }
    if (method === "debug_traceBlockByNumber") {
      if (bn === 101) {
        blk101Attempts++;
        if (blk101Attempts === 1) throw new Error("transient timeout");
        return [
          {
            txHash: tx1,
            result: {
              type: "CALL",
              from: "0x" + "aa".repeat(20),
              to: "0x" + "bb".repeat(20),
              calls: [{ type: "CALL", from: "0x" + "bb".repeat(20), to: miner, value: "0xde0b6b3a7640000" }],
            },
          },
        ];
      }
      // Block 102 permanently fails trace
      throw new Error("trace node overloaded");
    }
    throw new Error(`Unexpected RPC ${method}`);
  };

  const cache: BlockRpcCache = new Map();
  const res = await scanBlockWindowTransactions({
    blockNumbers: [101, 102],
    rpcUrl: "http://127.0.0.1:1",
    rpcCall: mockRpc,
    blockCache: cache,
    concurrency: 2,
  });

  assert.equal(res.txByHash.get(tx1)?.coinbaseTransferWei, E18, "block 101 must recover coinbase after retry");
  assert.deepEqual(res.traceFailedBlocks, [102], "permanently failed block 102 must be surfaced in traceFailedBlocks");
  assert.ok(blk101Attempts >= 2);
});

test("Gap P0-1, P0-2, P0-3, P1 & P2: edgeId->pool resolution, cross-builder isolation, target-block window, builder_stats_snapshot, and full 42-char addresses", async () => {
  assert.equal(normalizeBuilderFamily("titan-eu"), "titan");
  assert.equal(normalizeBuilderFamily("bombora.build"), "bombora");
  assert.equal(normalizeBuilderFamily("rsync-builder.xyz"), "bombora");
  assert.equal(normalizeBuilderFamily("BuilderNet"), "buildernet");

  const dir = mkdtempSync(join(tmpdir(), "gap-dac90d51-reg-"));
  try {
    const runDir = join(dir, "live-2026-12-23T00-00-00-000Z-regtest1");
    const releaseDir = join(dir, "rel");
    const runtimeInputDir = join(releaseDir, "runtime-input");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(runDir, { recursive: true });
    mkdirSync(runtimeInputDir, { recursive: true });

    const edgeHashMetricA = "candidate-edge:v1:" + "a1".repeat(32);
    const edgeHashUni = "candidate-edge:v1:" + "b2".repeat(32);
    writeFileSync(join(releaseDir, "profile.json"), JSON.stringify({ ok: true }));
    writeFileSync(
      join(runtimeInputDir, "sql-live-input.json"),
      JSON.stringify({ swaps: { edgeSha256: "c".repeat(64) } }),
    );
    writeFileSync(
      join(runtimeInputDir, "candidate-instances.ndjson.gz"),
      gzipSync(
        [
          JSON.stringify({ candidateInstanceKey: edgeHashMetricA, poolAddress: POOL_METRIC_A, selector: "0xe24f0884" }),
          JSON.stringify({ candidateInstanceKey: edgeHashUni, poolAddress: POOL_UNI, selector: "0x128acb08" }),
        ].join("\n") + "\n",
      ),
    );

    // P0-3: window.json has source blocks [100..101], permit.json has target blocks [101..102].
    writeFileSync(
      join(runDir, "permit.json"),
      JSON.stringify({ status: "stopped", mode: "backrun", firstTargetBlock: 101, lastTargetBlock: 102 }),
    );
    writeFileSync(join(runDir, "window.json"), JSON.stringify({ activated: true, from: 100, to: 101 }));
    writeFileSync(
      join(runDir, "request.json"),
      JSON.stringify({ strategy: "backrun", profilePath: join(releaseDir, "profile.json") }),
    );

    // P0-1 + P0-2: titan-eu submitted on block 101 (Titan block, pool=MetricA) AND block 102 (Bombora block, pool=MetricA)
    writeFileSync(
      join(runDir, "state-stream-shadow.jsonl"),
      [
        JSON.stringify({
          streamName: "titan-eu",
          targetBlock: 101,
          signalId: "sig-101",
          builders: ["titan-eu"],
          builderResults: [{ builder: "titan-eu", accepted: true }],
          coinbaseBidWei: "500000000000000",
          grossProfitWeth: "600000000000000",
          gasUsed: "250000",
          edgeIds: [edgeHashMetricA, edgeHashUni],
        }),
        JSON.stringify({
          streamName: "titan-eu",
          targetBlock: 102,
          signalId: "sig-102",
          builders: ["titan-eu"],
          builderResults: [{ builder: "titan-eu", accepted: true }],
          coinbaseBidWei: "500000000000000",
          grossProfitWeth: "600000000000000",
          gasUsed: "250000",
          edgeIds: [edgeHashMetricA, edgeHashUni],
        }),
      ].join("\n") + "\n",
    );

    // State-stream frames pushed MetricA on blocks 101 & 102
    writeFileSync(
      join(runDir, "state-stream-frames.jsonl"),
      [
        JSON.stringify({ parentBlock: 100, frame: { targetBlock: 101, pricedAddresses: [POOL_METRIC_A] } }),
        JSON.stringify({ parentBlock: 101, frame: { targetBlock: 102, pricedAddresses: [POOL_METRIC_A] } }),
      ].join("\n") + "\n",
    );

    // P1: events.jsonl has builder_stats_snapshot for Titan on block 101
    writeFileSync(
      join(runDir, "events.jsonl"),
      [
        JSON.stringify({ blockNumber: 100, headerLagMs: 100, blockPricingMs: 100 }),
        JSON.stringify({ blockNumber: 101, headerLagMs: 100, blockPricingMs: 100 }),
        JSON.stringify({
          type: "builder_stats_snapshot",
          builder: "titan",
          target_block: 101,
          tx_hash: "0x" + "99".repeat(32),
          result: {
            status: "SimulationPass",
            builderPayment: "500000000000000",
            pammStatus: "swappedThroughPamm",
          },
        }),
      ].join("\n") + "\n",
    );

    const bot = "0x1111111111111111111111111111111111111111";
    const eoa = "0x2222222222222222222222222222222222222222";
    const titanMiner = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";
    const bomboraMiner = "0x1f9090aae28b8a3dceadf281b0f12828e676c326"; // rsync / bombora

    const tx101Ekubo = "0x" + "01".repeat(32); // Block 101 (Titan): Ekubo + UniV3 (NO MetricA!)
    const tx102MetricA = "0x" + "02".repeat(32); // Block 102 (Bombora): MetricA + UniV3

    const makeClosedLoopLogsAndTrace = (pool1: string, pool2: string, miner: string, payWei: bigint) => ({
      logs: [
        { address: WETH, topics: [TRANSFER_TOPIC, padTopicAddress(bot), padTopicAddress(pool1)], data: padUint256(E18) },
        { address: USDC, topics: [TRANSFER_TOPIC, padTopicAddress(pool1), padTopicAddress(bot)], data: padUint256(1000n) },
        { address: USDC, topics: [TRANSFER_TOPIC, padTopicAddress(bot), padTopicAddress(pool2)], data: padUint256(1000n) },
        { address: WETH, topics: [TRANSFER_TOPIC, padTopicAddress(pool2), padTopicAddress(bot)], data: padUint256(E18 + payWei * 2n) },
      ],
      trace: {
        type: "CALL",
        from: eoa,
        to: bot,
        calls: [
          { type: "CALL", from: bot, to: pool1, input: "0xe24f0884" + "00".repeat(32) },
          { type: "CALL", from: bot, to: pool2, input: "0x128acb08" + "00".repeat(32) },
          { type: "CALL", from: bot, to: miner, value: "0x" + payWei.toString(16) },
        ],
      },
    });

    const p101 = makeClosedLoopLogsAndTrace(POOL_EKUBO, POOL_UNI, titanMiner, 2_000_000_000_000_000n);
    const p102 = makeClosedLoopLogsAndTrace(POOL_METRIC_A, POOL_UNI, bomboraMiner, 3_000_000_000_000_000n);

    const mockRpc = async (method: string, params: unknown[]) => {
      const tag = String(params[0] ?? "");
      const bn = parseInt(tag, 16);
      if (method === "eth_getBlockByNumber") {
        assert.ok(bn === 101 || bn === 102, `must only scan target blocks [101..102], got ${bn}`);
        return {
          number: tag,
          timestamp: "0x69400000",
          miner: bn === 101 ? titanMiner : bomboraMiner,
          extraData: bn === 102 ? "0x" + Buffer.from("bombora.build").toString("hex") : "0x",
          baseFeePerGas: "0x3b9aca00",
          transactions: [{ hash: bn === 101 ? tx101Ekubo : tx102MetricA, from: eoa, to: bot }],
        };
      }
      if (method === "eth_getBlockReceipts") {
        return [
          {
            transactionHash: bn === 101 ? tx101Ekubo : tx102MetricA,
            transactionIndex: "0x0",
            from: eoa,
            to: bot,
            status: "0x1",
            gasUsed: "0x30d40",
            effectiveGasPrice: "0x3b9aca00",
            logs: bn === 101 ? p101.logs : p102.logs,
          },
        ];
      }
      if (method === "debug_traceBlockByNumber") {
        return [{ txHash: bn === 101 ? tx101Ekubo : tx102MetricA, result: bn === 101 ? p101.trace : p102.trace }];
      }
      if (method === "eth_simulateV1") {
        // Simulate reverting at block top so canonical strategy is BACKRUN (testing pool/builder matching cleanly)
        return [{ calls: [{ status: "0x0", gasUsed: "0x5208", logs: [] }] }];
      }
      return null;
    };

    const report = await buildLiveRunGapReport({
      spec: runDir,
      rpcCall: mockRpc,
      foldingPolicy: EMPTY_FAMILY_CALL_FOLDING_POLICY,
    });

    // P0-3: scanned exact target blocks [101..102], NOT source blocks [100..101]
    assert.equal(report.firstBlock, 101);
    assert.equal(report.lastBlock, 102);
    assert.deepEqual(report.traceFailedBlocks, []);

    // P0-1 & P2: Block 101 Ekubo+UniV3 tx MUST NOT be matched to our titan-eu MetricA submission,
    // AND its uncovered pool detail must render the FULL 42-char Ekubo address (never `0x00000000`).
    const opp101 = report.opportunities.find((o) => o.txHash === tx101Ekubo);
    assert.ok(opp101, "missing block 101 Ekubo tx");
    assert.equal(opp101.submitted, false, "non-overlapping Ekubo+UniV3 tx must not link to MetricA state-stream sub");
    assert.equal(opp101.gapVerdict, "LOSS_UNCOVERED_POOL");
    assert.ok(opp101.detail.includes(POOL_EKUBO), `expected full Ekubo address in detail, got: ${opp101.detail}`);

    // P1: Unmatched block 101 titan-eu sub must carry Titan SimulationPass builderStatsSummary
    const unlinked101 = report.opportunities.find((o) => o.blockNumber === 101 && o.submitted && o.txHash === null);
    assert.ok(unlinked101, "expected unlinked block 101 titan-eu submission");
    assert.ok(
      unlinked101.builderStatsSummary?.includes("SimulationPass=1") &&
        unlinked101.builderStatsSummary?.includes("swappedThroughPamm"),
      `expected Titan SimulationPass stats, got: ${unlinked101.builderStatsSummary}`,
    );

    // P0-2: Block 102 (mined by bombora.build) MetricA winner MUST NOT be falsely matched to titan-eu-only submission!
    const opp102 = report.opportunities.find((o) => o.txHash === tx102MetricA);
    assert.ok(opp102, "missing block 102 Bombora MetricA tx");
    assert.equal(
      opp102.submitted,
      false,
      "titan-eu-only submission must NEVER match a block mined by bombora.build",
    );
    const unlinked102 = report.opportunities.find((o) => o.blockNumber === 102 && o.submitted && o.txHash === null);
    assert.ok(unlinked102, "expected unlinked block 102 titan-eu submission");
    assert.ok(
      unlinked102.detail.includes("builder_mismatch"),
      `expected builder_mismatch detail on block 102 titan-eu sub, got: ${unlinked102.detail}`,
    );

    // Verify formatLiveRunGapReport displays full address and warning banner when traceFailedBlocks is non-empty
    const formattedWithWarn = formatLiveRunGapReport({ ...report, traceFailedBlocks: [102] });
    assert.ok(formattedWithWarn.includes("INCOMPLETE_TRACE_COVERAGE"));
    assert.ok(formattedWithWarn.includes(POOL_EKUBO));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
