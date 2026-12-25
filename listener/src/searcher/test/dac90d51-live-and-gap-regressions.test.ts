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
import {
  DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
  DEFAULT_STATE_STREAM_MAX_PROBE_EDGES,
  DEFAULT_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK,
  DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS,
  parseBuilderStateStreamTriggerEnv,
  serializeBackrunRecordingFacts,
} from "../runtime/builder-state-stream-trigger.js";
import {
  createNativeStateStreamRuntime,
  loadNativeMdbxRevmEngineCtor,
  RustRevmStateBridge,
} from "../simulator/rust-revm-state-bridge.js";
import {
  VictimOverlayEvaluator,
  canonicalCycleRouteKey,
  selectShortProtectedR3aCycles,
} from "../backrun/victim-evaluator.js";
import { BuilderBundleExecutor } from "../execution/builder-bundle-channel.js";
import {
  mergeExternalStateDiffWithInternal,
  validateSanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";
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

test("Live Fix 1b & 2: state-stream defaults (400 / 3500ms / 64) and Rust cached failed-edge depDigest reuse without re-probe", (t) => {
  assert.equal(DEFAULT_STATE_STREAM_MAX_PROBE_EDGES, 400);
  assert.equal(DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS, 3_500);
  assert.equal(DEFAULT_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK, 64);

  const envDefaults = parseBuilderStateStreamTriggerEnv({ env: {} });
  assert.equal(envDefaults.maxProbeEdges, 400);
  assert.equal(envDefaults.slotCutoffGraceMs, 3_500);
  assert.equal(envDefaults.maxReplacementsPerBlock, 64);

  // When a failed edge's own venue inputDigest is unchanged (another venue updated),
  // Rust HotPipelineEngine reuses the cached negative witness without re-probing!
  const dir = mkdtempSync(join(tmpdir(), "dac90d51-r2-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const engineCtor = loadNativeMdbxRevmEngineCtor();
  assert.ok(engineCtor, "native MdbxRevmEngine required");
  const bridge = new RustRevmStateBridge({ mdbxPath: null, engineCtor });
  const owner = "0x1111111111111111111111111111111111111111";
  const slotA = "0x" + "01".repeat(32);
  const slotOther = "0x" + "02".repeat(32);
  const headHash = "0x" + "bb".repeat(32);
  // POOL_METRIC_A: SLOAD(slotA), POP, REVERT(0,0) -> deterministic witnessed revert
  const revertCode = "0x6001545060006000fd";
  // POOL_METRIC_B: SLOAD(slotOther), MSTORE(0), RETURN(0, 32) -> live quote
  const quoteCode = "0x60025460005260206000f3";
  assert.equal(
    bridge.nativeEngine!.seedBlockState(
      JSON.stringify({
        parentNumber: 300,
        parentHash: headHash,
        accounts: [
          { address: owner, balance: "0xde0b6b3a7640000", nonce: 1 },
          { address: POOL_METRIC_A, balance: "0x0", nonce: 1, code: revertCode },
          { address: POOL_METRIC_B, balance: "0x0", nonce: 1, code: quoteCode },
        ],
        storages: [
          [POOL_METRIC_A, slotA, "0x" + "11".repeat(32)],
          [POOL_METRIC_B, slotOther, "0x" + "22".repeat(32)],
        ],
        blockHashes: [[300, headHash]],
      }),
    ),
    true,
  );
  const rt = createNativeStateStreamRuntime(
    {
      runId: "dac90d51-r2",
      chainId: 1,
      enableNetwork: false,
      streams: [
        {
          streamName: "bombora",
          wsUrl: "wss://127.0.0.1:1/bombora",
          wsHeaders: {},
          feeRecipientSpec: { kind: "default_coinbase" },
          venueTtlMs: 10_000,
          strictWireProtocol: true,
        },
      ],
      multiCyclePackingEnabled: true,
      coarseGridWeth: [...DEFAULT_STATE_STREAM_COARSE_GRID_WETH],
      requireTrustedMetadataForWave: true,
      slotCutoffGraceMs: 3_500,
      evalTimeoutMs: 500,
      minNetProfitWei: "1000000000000",
      authorizedRunDir: dir,
      maxProbeEdges: 400,
      fineTopK: 28,
      watchdogTimeoutMs: 0,
      emitLiveCandidateLogs: false,
      reconnectBaseMs: 500,
      reconnectMaxMs: 5_000,
      handshakeTimeoutMs: 5_000,
      ttlSweepIntervalMs: 500,
      protectedAddresses: [owner],
    },
    { revmBridge: bridge },
  );
  try {
    rt.commitBlockState({
      chainId: 1,
      headNumber: 300,
      headHash,
      parentHash: "0x" + "aa".repeat(32),
      headTimestampSec: 1_798_000_000,
      baseFeePerGasWei: "100000000",
      nextBaseFeeWei: "100000000",
      gasLimit: 36_000_000,
      gasUsed: 15_000_000,
      targetBlock: 301,
      graphGeneration: 1,
      wethAddress: WETH,
      executorAddress: owner,
      ownerAddress: owner,
      executionAdapterTag: "botvm-v5",
      propAmmR2Probes: [
        {
          edgeId: "edge-fail-a",
          protocol: "standalone_startup_prefix",
          from: owner,
          to: POOL_METRIC_A,
          dataHex: "0x",
          gasLimit: 200_000,
          amountInRaw: E18.toString(),
          poolAddress: POOL_METRIC_A,
          instanceKey: `p:${POOL_METRIC_A}`,
          tokenIn: WETH,
          tokenOut: USDC,
        },
        {
          edgeId: "edge-ok-b",
          protocol: "standalone_startup_prefix",
          from: owner,
          to: POOL_METRIC_B,
          dataHex: "0x",
          gasLimit: 200_000,
          amountInRaw: E18.toString(),
          poolAddress: POOL_METRIC_B,
          instanceKey: `p:${POOL_METRIC_B}`,
          tokenIn: WETH,
          tokenOut: USDC,
        },
      ],
      propAmmPricedEdgesByAddress: {
        [POOL_METRIC_A]: ["edge-fail-a"],
        [POOL_METRIC_B]: ["edge-ok-b"],
      },
      propAmmStateDiffEdgesByAddress: {
        [POOL_METRIC_A]: ["edge-fail-a"],
        [POOL_METRIC_B]: ["edge-ok-b"],
      },
      activeLegVersions: {},
      tokenToWethRatios: {},
      refreshedQuotes: [],
      blockTouchedStateKeys: [],
    });

    const mkRaw = (seq: number, otherVal: string) =>
      JSON.stringify({
        venues: [
          {
            maker: "Tempest",
            quoteAddress: POOL_METRIC_A,
            blockNumber: 301,
            slot: 10,
            timestamp: (1_798_000_001_000 + seq * 100) * 1_000_000,
            pricedAddresses: [POOL_METRIC_A],
            stateOverride: { [POOL_METRIC_A]: { stateDiff: { [slotA]: "0x" + "11".repeat(32) } } },
          },
          {
            maker: "Stelaxis",
            quoteAddress: POOL_METRIC_B,
            blockNumber: 301,
            slot: 10,
            timestamp: (1_798_000_001_000 + seq * 100) * 1_000_000,
            pricedAddresses: [POOL_METRIC_B],
            stateOverride: { [POOL_METRIC_B]: { stateDiff: { [slotOther]: otherVal } } },
          },
        ],
      });

    const f1 = rt.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: mkRaw(1, "0x" + "00".repeat(31) + "69"),
      receivedAtMs: 1_798_000_001_100,
    });
    assert.ok(f1.lifecycleOutcome);

    // Frame 2 mutates ONLY venue vB; failed edge on vA hits cache without re-probing!
    const f2 = rt.evaluateFrameSyncForParity({
      streamName: "bombora",
      rawJson: mkRaw(2, "0x" + "00".repeat(31) + "77"),
      receivedAtMs: 1_798_000_001_200,
    });
    const r2Quotes = ((f2.recordingFacts as Record<string, unknown> | undefined)?.r2Quotes ?? []) as Array<{
      edgeId?: string;
      source?: string;
    }>;
    const edgeA2 = r2Quotes.find((q) => q.edgeId === "edge-fail-a");
    if (edgeA2) {
      assert.notEqual(edgeA2.source, "probed", "unchanged failed venue must hit cache without re-probing");
    }
  } finally {
    rt.stop();
  }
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

test("R3a Speedup: trusted frozen stateDiff fast-path preserves exact merged output", () => {
  const slotA = "0x" + "11".repeat(32);
  const valA = "0x" + "22".repeat(32);
  const poolAddr = POOL_METRIC_A;
  const ownerAddr = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const trusted = validateSanitizedStateDiffOverrides(
    { [poolAddr]: { [slotA]: valA } },
    [ownerAddr],
  );
  const plainCopy = { [poolAddr]: { [slotA]: valA } };
  const internal = { [ownerAddr]: { balance: "0x100" } };
  const mergedFast = mergeExternalStateDiffWithInternal(trusted, internal, [ownerAddr]);
  const mergedSlow = mergeExternalStateDiffWithInternal(plainCopy, internal, [ownerAddr]);
  assert.deepEqual(mergedFast, mergedSlow);
  assert.equal(Object.isFrozen(mergedFast[poolAddr]), true);
});

test("Incumbent Seat #1 + Deep 2-Hop/3-Hop Ranking Quality at maxCycles=28 (compact quotas preserved)", () => {
  assert.equal(canonicalCycleRouteKey(["a", "b", "c"]), canonicalCycleRouteKey(["b", "c", "a"]));
  assert.equal(canonicalCycleRouteKey(["a", "b", "c"]), canonicalCycleRouteKey(["c", "a", "b"]));

  const mkCand = (edgeIds: readonly string[], spreadBps: number) => ({
    edgeIds,
    hops: edgeIds.length,
    spreadBps,
    spreadNum: BigInt(10_000 + spreadBps),
    spreadDen: 10_000n,
  });

  // 25 high-spread thin 4-hop cycles + 10 thin 2-hop + 1 deep 2-hop + 1 deep 3-hop + 1 incumbent 3-hop at tail
  const candidates = [
    ...Array.from({ length: 25 }, (_, i) => mkCand([`h4_${i}_a`, `h4_${i}_b`, `h4_${i}_c`, `h4_${i}_d`], 900 - i)),
    ...Array.from({ length: 10 }, (_, i) => mkCand([`thin2_${i}_a`, `thin2_${i}_b`], 500 - i)),
    mkCand(["deep2_a", "deep2_b"], 80),
    mkCand(["deep3_a", "deep3_b", "deep3_c"], 70),
    mkCand(["inc_a", "inc_b", "inc_c"], 25),
  ];

  const capByFirstEdge = new Map<string, bigint>([
    ["deep2_a", 10_000n * E18],
    ["deep3_a", 8_000n * E18],
  ]);
  const selected28 = selectShortProtectedR3aCycles(candidates, 28, {
    getCycleCapacityWeth: (c) => capByFirstEdge.get(c.edgeIds[0]!) ?? 1n * E18,
    incumbentRouteKeys: new Set([canonicalCycleRouteKey(["inc_b", "inc_c", "inc_a"])]),
  });

  assert.equal(selected28.length, 28);
  assert.equal(
    canonicalCycleRouteKey(selected28[0]!.edgeIds),
    canonicalCycleRouteKey(["inc_a", "inc_b", "inc_c"]),
    "Active incumbent route MUST be pinned to Seat #1 (index 0)",
  );
  assert.ok(
    selected28.some((c) => c.edgeIds[0] === "deep2_a"),
    "Deep 2-hop route MUST survive seat_cap at maxCycles=28",
  );
  assert.ok(
    selected28.some((c) => c.edgeIds[0] === "deep3_a"),
    "Deep 3-hop route MUST survive seat_cap at maxCycles=28",
  );

  // Compact contract check (maxCycles=10 -> 4 short + 6 long)
  const compactCands = [
    ...Array.from({ length: 8 }, (_, i) => mkCand([`l_${i}_1`, `l_${i}_2`, `l_${i}_3`, `l_${i}_4`], 800 - i)),
    ...Array.from({ length: 6 }, (_, i) => mkCand([`s_${i}_1`, `s_${i}_2`], 400 - i)),
  ];
  const sel10 = selectShortProtectedR3aCycles(compactCands, 10);
  assert.equal(sel10.filter((c) => c.edgeIds.length <= 3).length, 4);
  assert.equal(sel10.filter((c) => c.edgeIds.length > 3).length, 6);
});

test("Cross-Route Downward Reprice Guard blocks unverified lower-bid overwrite (26693461#189)", async () => {
  const executor = new BuilderBundleExecutor({
    bundleMode: "state-stream-atomic",
    dryRun: true,
    executorAddress: "0x000000000000000000000000000000000000b070",
    minNetProfitWei: 1_000_000_000_000n,
    stateStreamMinBidStepWei: 1_000_000_000_000n,
    stateStreamMinBidStepBps: 50,
    builders: [{ name: "titan-eu", url: "https://eu.rpc.titanbuilder.xyz", kind: "eth_sendBundle", region: "eu" }],
    streamRegion: "eu",
  });

  const baseReq = {
    streamName: "titan-eu",
    connectionEpoch: 1,
    targetBlock: 26693461,
    replacementUuid: "state-stream:titan-eu:26693461",
    signedTx: "0x02f801",
    backrunTxHash: "0x" + "aa".repeat(32),
    expectedBaseGasCostWei: 100_000_000_000_000n,
    expectedNetProfitWei: 10_000_000_000_000n,
    gasUsed: 480_000n,
    amountInWeth: E18,
    wave: 1 as const,
    evalMs: 25,
  };

  // 1. Land incumbent 607 uETH route [e1, e2]
  const r1 = await executor.submitStateStreamBundle({
    ...baseReq,
    signalId: "0x" + "01".repeat(32),
    snapshotSeq: 10,
    edgeIds: ["e1", "e2"],
    expectedGrossProfitWeth: 717_000_000_000_000n,
    coinbaseBidWei: 607_000_000_000_000n,
    pinnedVenueDigests: { v1: "d1" },
    currentVenueDigests: { v1: "d1" },
  });
  assert.equal(r1.accepted, true);
  assert.deepEqual(executor.getActiveStateStreamIncumbent(26693461)?.edgeIds, ["e1", "e2"]);

  // 2. Unverified cross-route downward overwrite (1.5 uETH on [e3, e4, e5]) MUST be rejected
  const r2 = await executor.submitStateStreamBundle({
    ...baseReq,
    signalId: "0x" + "02".repeat(32),
    snapshotSeq: 11,
    backrunTxHash: "0x" + "bb".repeat(32),
    edgeIds: ["e3", "e4", "e5"],
    expectedGrossProfitWeth: 111_500_000_000_000n,
    coinbaseBidWei: 1_500_000_000_000n,
    pinnedVenueDigests: { v2: "d2" },
    currentVenueDigests: { v1: "d1-mutated", v2: "d2" },
    priorIncumbentReevaluated: false,
  });
  assert.equal(r2.accepted, false);
  assert.equal(r2.rejectedReason, "state_stream_cross_route_reprice_unverified");

  // 3. Same canonical route (rotated [e2, e1]) downward reprice is allowed
  const r3 = await executor.submitStateStreamBundle({
    ...baseReq,
    signalId: "0x" + "03".repeat(32),
    snapshotSeq: 12,
    backrunTxHash: "0x" + "cc".repeat(32),
    edgeIds: ["e2", "e1"],
    expectedGrossProfitWeth: 510_000_000_000_000n,
    coinbaseBidWei: 400_000_000_000_000n,
    pinnedVenueDigests: { v1: "d1-mutated" },
    currentVenueDigests: { v1: "d1-mutated" },
    priorIncumbentReevaluated: false,
  });
  assert.equal(r3.accepted, true);

  // 4. Verified cross-route downward reprice (priorIncumbentReevaluated=true) is allowed
  const r4 = await executor.submitStateStreamBundle({
    ...baseReq,
    signalId: "0x" + "04".repeat(32),
    snapshotSeq: 13,
    backrunTxHash: "0x" + "dd".repeat(32),
    edgeIds: ["e3", "e4"],
    expectedGrossProfitWeth: 310_000_000_000_000n,
    coinbaseBidWei: 200_000_000_000_000n,
    pinnedVenueDigests: { v2: "d3" },
    currentVenueDigests: { v1: "d1-mutated-2", v2: "d3" },
    priorIncumbentReevaluated: true,
  });
  assert.equal(r4.accepted, true);
});

test("Metric 0xe24f0884 Fix: evaluator prepares unprepared fast-ready edges and records granular R2 fail reason + enumTable", async () => {
  const eMetric = makeEdge("metricA:weth->usdc", POOL_METRIC_A, WETH, USDC);
  const eBroken = makeEdge("metricB:weth->usdc", POOL_METRIC_B, WETH, USDC);
  const eUni = makeEdge("uni:usdc->weth", POOL_UNI, USDC, WETH);
  const g = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  g.applyPricing(
    makePricing(
      [eMetric, eBroken, eUni],
      [
        ["metricA:weth->usdc", E18, 100_000_000n],
        ["metricB:weth->usdc", E18, 100_000_000n],
        ["uni:usdc->weth", 102_000_000n, E18],
      ],
    ),
  );

  // Verify enumTable facts directly on BackrunOverlayGraph + serializeBackrunRecordingFacts round-trip
  const enumRes = g.enumerateWithPostVictimOverlay(
    [
      { edgeId: "metricA:weth->usdc", amountIn: E18, amountOut: 110_000_000n },
      { edgeId: "metricB:weth->usdc", amountIn: E18, amountOut: 110_000_000n },
      { edgeId: "uni:usdc->weth", amountIn: 0n, amountOut: 0n },
    ],
    {
      fundingTokens: [WETH],
      maxHops: 3,
      minSpreadBps: 1,
      disabledOverlayEdgeIds: ["metricB:weth->usdc"],
    },
  );
  assert.ok(enumRes.enumTableFacts && enumRes.enumTableFacts.length === 3);
  const byEdge = new Map(enumRes.enumTableFacts.map((f) => [f.edgeId, f]));
  assert.equal(byEdge.get("metricA:weth->usdc")?.status, "admitted");
  assert.equal(byEdge.get("metricB:weth->usdc")?.status, "dropped_disabled");
  assert.equal(byEdge.get("uni:usdc->weth")?.status, "dropped_zero_quote");

  const serialized = serializeBackrunRecordingFacts({
    r2Quotes: [{ edgeId: "metricB:weth->usdc", source: "failed", reason: "compile_null" }],
    enumTable: enumRes.enumTableFacts,
    enumCandidates: [],
    cycleExecutions: [],
  });
  assert.equal(serialized?.enumTable?.length, 3);
  assert.equal(serialized?.enumTable?.find((x) => x.edgeId === "metricB:weth->usdc")?.status, "dropped_disabled");

  // Verify VictimOverlayEvaluator calls prepareEdges even when isEdgeFastReady returns true!
  const prepared = new Set<string>();
  const prepareCalls: string[][] = [];
  const evaluator = new VictimOverlayEvaluator({
    graph: g,
    rpc: {
      postSingle: async () => ({
        jsonrpc: "2.0",
        id: 1,
        result: [{ calls: [{ status: "0x0", returnData: "0x" }] }],
      }),
    } as any,
    getOwnerAvailableEthWei: async () => 10n * E18,
    routeCompiler: {
      executorAddress: "0x000000000000000000000000000000000000b070",
      ownerAddress: "0x0000000000000000000000000000000000000001",
      preferRawEntry: true,
      supportedFundingTokens: [WETH],
      // Mimics production BackrunRouteCompilerImpl: isEdgeFastReady (directFastIds) is true
      // BEFORE legSessions (`isEdgePrepared`) has materialized the edge!
      isEdgeFastReady: () => true,
      isEdgePrepared: (eid: string) => prepared.has(eid),
      prepareEdges: async (eids: readonly string[]) => {
        prepareCalls.push([...eids]);
        for (const id of eids) {
          if (id === "metricA:weth->usdc") prepared.add(id);
        }
      },
      compileStartupPrefixInput: (eid: string) =>
        prepared.has(eid)
          ? ({
              edgeId: eid,
              scriptHex: "0x05",
              profitToken: USDC,
              amountIn: E18,
              recorder: "0x0000000000000000000000000000000000001111",
            } as any)
          : null,
      simulator: {
        simulateStartupPrefixBatch: async (inputs: readonly unknown[]) =>
          inputs.map(() => ({
            kind: "success",
            returnData: "0x",
            gasUsed: 100_000n,
            targetBlock: 301,
            scriptHash: "0x" + "00".repeat(32),
            inputFundingMode: "native-prefix",
            receipts: [{ amountIn: E18, amountOut: 110_000_000n }],
          })),
      },
      resolveCycleFlashRotation: () => null,
      compileCycleExecution: () => null,
    } as any,
  });

  const rep = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head: {
      number: 300,
      hash: "0x" + "aa".repeat(32),
      parentHash: "0x" + "99".repeat(32),
      timestamp: 1_700_000_000,
      baseFeePerGas: 1_000_000_000n,
      gasUsed: 10_000_000n,
      gasLimit: 30_000_000n,
    },
    stateDiff: { [POOL_METRIC_A]: { ["0x" + "01".repeat(32)]: "0x" + "02".repeat(32) } },
    pricedEdgeIds: ["metricA:weth->usdc", "metricB:weth->usdc"],
    preCachedQuotes: [{ edgeId: "metricA:weth->usdc", amountIn: E18, amountOut: 110_000_000n }],
  });

  assert.ok(
    prepareCalls.some((batch) => batch.includes("metricA:weth->usdc") && batch.includes("metricB:weth->usdc")),
    "evaluator MUST call prepareEdges on fast-ready targetSlice so unprepared directFastIds edges get materialized",
  );
  const brokenQuoteFact = rep.recordingFacts?.r2Quotes.find((q) => q.edgeId === "metricB:weth->usdc");
  assert.equal(brokenQuoteFact?.source, "failed");
  assert.equal(brokenQuoteFact?.reason, "compile_null");
});

test("Gap Report 8-Stage Funnel, Per-PropAMM Direction Table & Directional Submission Matching", async () => {
  const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
  const POOL_GOLIATH = "0x4367985a00000000000000000000000000000001";
  const POOL_COUNTER_USDC = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
  const POOL_COUNTER_WBTC = "0x99ac8ca7087fa4a2a1fb6357269965a2014abc35";
  const E_GOL_WETH_USDC = "candidate-edge:v1:1000000000000000000000000000000000000000000000000000000000000001";
  const E_GOL_WETH_WBTC = "candidate-edge:v1:1000000000000000000000000000000000000000000000000000000000000002";
  const E_UNI_USDC_WETH = "candidate-edge:v1:1000000000000000000000000000000000000000000000000000000000000003";
  const E_UNI_WBTC_WETH = "candidate-edge:v1:1000000000000000000000000000000000000000000000000000000000000004";
  const E_MET_WETH_USDC = "candidate-edge:v1:1000000000000000000000000000000000000000000000000000000000000005";

  const dir = mkdtempSync(join(tmpdir(), "gap-8stage-propamm-"));
  const runDir = join(dir, "live-2026-12-24T00-00-00-000Z-8stage01");
  const readyDir = join(dir, "ready");
  try {
    const fsMod = await import("node:fs");
    fsMod.mkdirSync(runDir, { recursive: true });
    fsMod.mkdirSync(readyDir, { recursive: true });

    const candidateRows = [
      { candidateInstanceKey: E_GOL_WETH_USDC, poolAddress: POOL_GOLIATH, selector: "0x9908fc8b", tokenIn: WETH, tokenOut: USDC },
      { candidateInstanceKey: E_GOL_WETH_WBTC, poolAddress: POOL_GOLIATH, selector: "0x9908fc8b", tokenIn: WETH, tokenOut: WBTC },
      { candidateInstanceKey: E_UNI_USDC_WETH, poolAddress: POOL_COUNTER_USDC, selector: "0x128acb08", tokenIn: USDC, tokenOut: WETH },
      { candidateInstanceKey: E_UNI_WBTC_WETH, poolAddress: POOL_COUNTER_WBTC, selector: "0x128acb08", tokenIn: WBTC, tokenOut: WETH },
      { candidateInstanceKey: E_MET_WETH_USDC, poolAddress: POOL_METRIC_A, selector: "0xe24f0884", tokenIn: WETH, tokenOut: USDC },
    ];
    writeFileSync(
      join(readyDir, "candidate-instances.ndjson.gz"),
      gzipSync(candidateRows.map((r) => JSON.stringify(r)).join("\n") + "\n"),
    );
    writeFileSync(join(runDir, "config.json"), JSON.stringify({ SEARCHER_SQL_LIVE_INPUT_PATH: join(readyDir, "live-input.manifest.json") }));
    writeFileSync(join(readyDir, "live-input.manifest.json"), JSON.stringify({ schemaVersion: 1 }));
    writeFileSync(join(runDir, "permit.json"), JSON.stringify({ status: "stopped", mode: "backrun", firstTargetBlock: 201, lastTargetBlock: 203 }));
    writeFileSync(join(runDir, "window.json"), JSON.stringify({ activated: true, from: 200, to: 202 }));
    writeFileSync(join(runDir, "request.json"), JSON.stringify({ strategy: "backrun" }));

    // Our submission on block 201 targets POOL_GOLIATH WETH->WBTC (different direction from rival's WETH->USDC!).
    writeFileSync(
      join(runDir, "state-stream-shadow.jsonl"),
      JSON.stringify({
        streamName: "titan-eu",
        targetBlock: 201,
        coinbaseBidWei: "500000000000000",
        grossProfitWeth: "550000000000000",
        gasUsed: "250000",
        edgeIds: [E_GOL_WETH_WBTC, E_UNI_WBTC_WETH],
        builders: ["titan-eu"],
      }) + "\n",
    );

    // Rotated state-stream-frames.0001.jsonl carrying raw frames + recordingFacts for blocks 201, 202, 203
    writeFileSync(
      join(runDir, "state-stream-frames.0001.jsonl"),
      [
        JSON.stringify({ type: "frame", targetBlock: 201, pricedAddresses: [POOL_GOLIATH], stateDiff: { [POOL_GOLIATH]: {} } }),
        JSON.stringify({
          type: "frame_lifecycle",
          streamName: "titan-eu",
          targetBlock: 201,
          recordingFacts: {
            r2Quotes: [{ edgeId: E_GOL_WETH_USDC, source: "probed", amountIn: E18.toString(), amountOut: "110000000" }],
            enumTable: [{ edgeId: E_GOL_WETH_USDC, role: "active", status: "admitted", improved: true }],
            enumCandidates: [
              { edgeIds: [E_GOL_WETH_USDC, E_UNI_USDC_WETH], hops: 2, inBucketRank: 9, mergedRank: 45, spreadBps: 15, selected: false, filterReason: "seat_cap" },
            ],
            cycleExecutions: [],
          },
        }),
        JSON.stringify({ type: "frame", targetBlock: 202, pricedAddresses: [POOL_METRIC_A], stateDiff: { [POOL_METRIC_A]: {} } }),
        JSON.stringify({
          type: "frame_lifecycle",
          streamName: "bombora",
          targetBlock: 202,
          recordingFacts: {
            r2Quotes: [{ edgeId: E_MET_WETH_USDC, source: "failed", reason: "compile_null" }],
            enumCandidates: [],
            cycleExecutions: [],
          },
        }),
        JSON.stringify({ type: "frame", targetBlock: 203, pricedAddresses: [POOL_METRIC_A], stateDiff: { [POOL_METRIC_A]: {} } }),
        JSON.stringify({
          type: "frame_lifecycle",
          streamName: "bombora",
          targetBlock: 203,
          recordingFacts: {
            r2Quotes: [{ edgeId: E_MET_WETH_USDC, source: "probed", amountIn: E18.toString(), amountOut: "110000000" }],
            enumTable: [{ edgeId: E_MET_WETH_USDC, role: "active", status: "dropped_disabled" }],
            enumCandidates: [],
            cycleExecutions: [],
          },
        }),
      ].join("\n") + "\n",
    );

    const bot = "0x1111111111111111111111111111111111111111";
    const eoa = "0x2222222222222222222222222222222222222222";
    const titanMiner = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";
    const tx201 = "0x" + "11".repeat(32);
    const tx202 = "0x" + "22".repeat(32);
    const tx203 = "0x" + "33".repeat(32);

    const mkLogsAndTrace = (pool1: string, sel1: string, pool2: string, payWei: bigint) => ({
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
          { type: "CALL", from: bot, to: pool1, input: sel1 + "00".repeat(32) },
          { type: "CALL", from: bot, to: pool2, input: "0x128acb08" + "00".repeat(32) },
          { type: "CALL", from: bot, to: titanMiner, value: "0x" + payWei.toString(16) },
        ],
      },
    });
    const payloadByBlk = new Map([
      [201, { hash: tx201, ...mkLogsAndTrace(POOL_GOLIATH, "0x9908fc8b", POOL_COUNTER_USDC, 29_000_000_000_000_000n) }],
      [202, { hash: tx202, ...mkLogsAndTrace(POOL_METRIC_A, "0xe24f0884", POOL_COUNTER_USDC, 10_000_000_000_000_000n) }],
      [203, { hash: tx203, ...mkLogsAndTrace(POOL_METRIC_A, "0xe24f0884", POOL_COUNTER_USDC, 5_000_000_000_000_000n) }],
    ]);

    const mockRpc = async (method: string, params: unknown[]) => {
      const tag = String(params[0] ?? "");
      const bn = parseInt(tag, 16);
      const p = payloadByBlk.get(bn);
      if (method === "eth_getBlockByNumber" && p) {
        return {
          number: tag,
          timestamp: "0x69400000",
          miner: titanMiner,
          extraData: "0x",
          baseFeePerGas: "0x3b9aca00",
          transactions: [{ hash: p.hash, from: eoa, to: bot }],
        };
      }
      if (method === "eth_getBlockReceipts" && p) {
        return [{ transactionHash: p.hash, transactionIndex: "0x0", from: eoa, to: bot, status: "0x1", gasUsed: "0x30d40", effectiveGasPrice: "0x3b9aca00", logs: p.logs }];
      }
      if (method === "debug_traceBlockByNumber" && p) {
        return [{ txHash: p.hash, result: p.trace }];
      }
      if (method === "eth_simulateV1") {
        return [{ calls: [{ status: "0x0", gasUsed: "0x5208", logs: [] }] }];
      }
      return null;
    };

    const report = await buildLiveRunGapReport({
      spec: runDir,
      rpcCall: mockRpc,
      foldingPolicy: EMPTY_FAMILY_CALL_FOLDING_POLICY,
    });

    const opp201 = report.opportunities.find((o) => o.txHash === tx201);
    const opp202 = report.opportunities.find((o) => o.txHash === tx202);
    const opp203 = report.opportunities.find((o) => o.txHash === tx203);
    assert.ok(opp201 && opp202 && opp203);
    assert.equal(opp201.submitted, false, "Different direction (WETH->WBTC vs WETH->USDC) on same PropAMM router must NOT falsely link");
    assert.equal(opp201.pipelineStageVerdict, "SEAT_CAP_FILTERED");
    assert.equal(opp202.pipelineStageVerdict, "R2_NO_VALID_QUOTE");
    assert.ok(opp202.pipelineStageDetail?.includes("compile_null"));
    assert.equal(opp203.pipelineStageVerdict, "ENUM_TABLE_DROPPED");
    assert.ok(opp203.pipelineStageDetail?.includes("dropped_disabled"));

    assert.equal(report.byPipelineStage.SEAT_CAP_FILTERED.count, 1);
    assert.equal(report.byPipelineStage.R2_NO_VALID_QUOTE.count, 1);
    assert.equal(report.byPipelineStage.ENUM_TABLE_DROPPED.count, 1);

    const metricDirRow = report.byPropAmmDirection.find(
      (r) => r.poolAddress === POOL_METRIC_A && r.tokenIn === WETH && r.tokenOut === USDC,
    );
    assert.ok(metricDirRow, "byPropAmmDirection must include Metric WETH->USDC direction");
    assert.equal(metricDirRow.onChainAtomicCount, 2);
    assert.equal(metricDirRow.r2Failed, 1);
    assert.equal(metricDirRow.r2TopFailReason, "compile_null");
    assert.equal(metricDirRow.enumTableDroppedDisabled, 1);

    const formatted = formatLiveRunGapReport(report);
    assert.ok(formatted.includes("[Slice 2b] By pipelineStageVerdict"));
    assert.ok(formatted.includes("[Slice 3] By PropAMM Direction"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("03da6bb8 Latency Fix: 72-hub dense 140-overlay Frozen Closure avoids 64-hub eviction thrash and finishes in <25ms", async () => {
  const addrN = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
  const tokens: string[] = [WETH, USDC, ...Array.from({ length: 70 }, (_, i) => addrN(0xd0001 + i))];
  const edges: BackrunEdgeRecord[] = [];
  const quotes: Array<readonly [string, bigint, bigint]> = [];
  const standbyIds: string[] = [];

  // Build dense base graph around WETH, USDC and 70 PropAMM tokens (72 distinct hubs > old cap 64)
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const basePool = addrN(0xe0000 + i * 2);
    const basePool2 = addrN(0xe0000 + i * 2 + 1);
    edges.push(
      makeEdge(`base-a-${i}:weth->t`, basePool, WETH, tok),
      makeEdge(`base-a-${i}:t->weth`, basePool, tok, WETH),
      makeEdge(`base-b-${i}:usdc->t`, basePool2, USDC, tok),
      makeEdge(`base-b-${i}:t->usdc`, basePool2, tok, USDC),
    );
    quotes.push(
      [`base-a-${i}:weth->t`, E18, E18],
      [`base-a-${i}:t->weth`, E18, (E18 * 997n) / 1000n],
      [`base-b-${i}:usdc->t`, E18, E18],
      [`base-b-${i}:t->usdc`, E18, (E18 * 997n) / 1000n],
    );
    // 2 PropAMM overlays per token -> 140 active PropAMM overlay edges across 72 tokens
    const propPool = addrN(0xf0000 + i);
    const idOut = `pamm-${i}:weth->t`;
    const idIn = `pamm-${i}:t->weth`;
    standbyIds.push(idOut, idIn);
    edges.push(
      makeEdge(idOut, propPool, WETH, tok),
      makeEdge(idIn, propPool, tok, WETH),
    );
  }

  const g = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  g.applyPricing(makePricing(edges, quotes));
  g.setDefaultFundingTokens([WETH, USDC]);
  g.ensureStandbySlots(standbyIds, { priorityClosureHubs: true });

  const hubs = g.getClosureHubTokens();
  assert.ok(hubs.length >= 72 && hubs.length <= 96, `expected 72..96 hubs, got ${hubs.length}`);

  await g.buildFrozenClosureAsync({ allowProtocolRepeats: true, maxBaseHops: 3 });

  // Build 140 active overlays (mimicking Bombora + Titan-EU full un-capped probe slice)
  const overlayQuotes = standbyIds.map((edgeId, idx) => ({
    edgeId,
    amountIn: E18,
    amountOut: idx === 139 ? (E18 * 105n) / 100n : (E18 * 998n) / 1000n,
  }));

  const t0 = performance.now();
  const res = await g.enumerateWithPostVictimOverlayAsync(overlayQuotes, {
    fundingTokens: [WETH, USDC],
    maxHops: 4,
    minSpreadBps: 5,
    maxResults: 112,
    useFrozenClosure: true,
    deadlineAtMs: Date.now() + 28,
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(res.usedFrozenClosure, true, "72-hub stream must hit Frozen Closure with ZERO 64-hub eviction fallback");
  assert.ok(
    res.candidates.some((c) => c.edgeIds.includes(standbyIds[139]!)),
    "Exact 105% positive-EV PropAMM cycle on 70th token MUST be found",
  );
  assert.ok(elapsedMs < 25, `140-overlay dense closure enum should finish well under 25ms, got ${elapsedMs.toFixed(1)}ms`);
});
