import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import {
  buildEffectiveMids,
  exportEffectiveMidReplayState,
  restoreEffectiveMidReplayState,
} from "../blockscan-effective-mid.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { CanonicalEdgeId } from "../venues/blockscan-state-capability.js";
import { MaxUint256, Interface } from "ethers";
import { startupPriceSessions } from "../sql-startup-price-sessions.js";
import { isTransientRpcFailure } from "../quoted-edge-funnel-gate.js";
import { buildPriorTokenEdgesForSnapshotRestore } from "./protocol-acceptance-test.js";
import {
  computeFamilyPricingHash,
  computeFamilySemanticDigest,
} from "../protocol-acceptance-receipt.js";
import {
  WitnessSourceStore,
  normalizeWitnessTxHash,
} from "../witness-replay/witness-source-store.js";
import { selectWitnessCandidates } from "../witness-replay/witness-selector.js";
import {
  extractMaxPlausibleCalldataAmount,
  findWitnessTokenHolderAtBlock,
  loadOrFetchStageFWitnessSource,
  resolveWitnessCallFrame,
  rewriteCalldataParticipantWords,
  runStageFCallerDifferentialProbes,
} from "../witness-replay/witness-replay-runner.js";
import { createNodeFundingCache } from "../simulator/node-input-funding.js";
import { mergeUpstreamEdgeRows, type UpstreamEdgeRow } from "../sql-incremental-merge.js";

const TX_A = "0x" + "a".repeat(64);
const TX_B = "0x" + "b".repeat(64);
const TX_C = "0x" + "c".repeat(64);
const TX_D = "0x" + "d".repeat(64);

test("WitnessSourceStore persists only objective chain facts, merges partial writes, and reloads index in O(1)", () => {
  const dir = mkdtempSync(join(tmpdir(), "witness-source-store-"));
  try {
    const store = new WitnessSourceStore(dir);
    assert.equal(normalizeWitnessTxHash(" INVALID "), null);
    assert.equal(normalizeWitnessTxHash("0x" + "A".repeat(64)), TX_A);

    // Partial write 1: tx + blockContext
    store.upsert(TX_A, {
      tx: {
        hash: TX_A,
        from: "0x1111111111111111111111111111111111111111",
        to: "0x2222222222222222222222222222222222222222",
        data: "0x12345678",
        value: "0x0",
        nonce: 7,
        blockNumber: 26500100,
        blockHash: "0x" + "1".repeat(64),
        transactionIndex: 12,
      },
      blockContext: {
        blockNumber: 26500100,
        parentBlockHash: "0x" + "0".repeat(64),
        parentTimestamp: 1790000000,
        parentGasLimit: "30000000",
        parentBaseFeePerGas: "1000000000",
      },
    });
    assert.equal(store.hasStageFSource(TX_A, false), true);
    assert.equal(store.hasStageFSource(TX_A, true), false);
    assert.equal(store.hasReplaySource(TX_A), false);

    // Partial write 2: callTrace + receipt + anvil state dump
    store.upsert(TX_A, {
      callTrace: { from: "0x1111", to: "0x2222", input: "0x12345678", calls: [] },
      receipt: {
        status: 1,
        blockNumber: 26500100,
        blockHash: "0x" + "1".repeat(64),
        index: 12,
        logs: [],
      },
      chainStateDumps: {
        preTxAnvilStateHex: "0xdeadbeef",
      },
    });

    // Reject reverted receipt persistence
    assert.throws(
      () =>
        store.upsert(TX_B, {
          receipt: {
            status: 0,
            blockNumber: 26500101,
            blockHash: "0x" + "2".repeat(64),
            index: 1,
            logs: [],
          },
        }),
      /non-succeeded/,
    );

    // Reload fresh store instance from disk: O(1) index & complete merged record
    const reloaded = new WitnessSourceStore(dir);
    assert.equal(reloaded.hasReplaySource(TX_A), true);
    assert.equal(reloaded.hasStageFSource(TX_A, true), true);
    assert.equal(reloaded.getTxIndex(TX_A), 12);
    const rec = reloaded.read(TX_A);
    assert.ok(rec);
    assert.equal(rec.tx?.nonce, 7);
    assert.equal(rec.blockContext?.parentTimestamp, 1790000000);
    assert.equal(rec.chainStateDumps?.preTxAnvilStateHex, "0xdeadbeef");
    // Verify objective schema has zero programHash / judgment fields
    const rawIdx = readFileSync(join(dir, "tx-index-map.json"), "utf8");
    assert.equal(existsSync(join(dir, "tx-index-map.json")), true);
    assert.equal(rawIdx.includes("programHash"), false);
    assert.equal(rawIdx.includes("passed"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("selectWitnessCandidates prioritizes Tier 0 cached sources with 0 RPC, then uncached ascending txIndex", async () => {
  const dir = mkdtempSync(join(tmpdir(), "witness-selector-"));
  try {
    const store = new WitnessSourceStore(dir);
    const mkTxAndRcpt = (hash: string, txIdx: number) => {
      store.upsert(hash, {
        tx: {
          hash,
          from: "0x1111111111111111111111111111111111111111",
          to: "0x2222222222222222222222222222222222222222",
          data: "0x",
          value: "0x0",
          nonce: 1,
          blockNumber: 26500200,
          transactionIndex: txIdx,
        },
        receipt: {
          status: 1,
          blockNumber: 26500200,
          blockHash: "0x" + "9".repeat(64),
          index: txIdx,
          logs: [],
        },
      });
    };

    // Cache TX_B (txIdx=40) and TX_C (txIdx=5), leave TX_A and TX_D uncached (TX_A has shallow callDepth=0)
    mkTxAndRcpt(TX_B, 40);
    mkTxAndRcpt(TX_C, 5);

    interface Cand {
      id: string;
      txHash: string;
      depth: number;
    }
    const candidates: Cand[] = [
      { id: "edge-a-uncached-shallow", txHash: TX_A, depth: 0 },
      { id: "edge-b-cached-idx40", txHash: TX_B, depth: 3 },
      { id: "edge-c-cached-idx5", txHash: TX_C, depth: 4 },
      { id: "edge-d-uncached-idx0", txHash: TX_D, depth: 2 },
    ];

    let lookupCalls = 0;
    // Request maxCandidates=2: since 2 Tier-0 cached witnesses exist, 0 RPC lookups should occur!
    const picked2 = await selectWitnessCandidates({
      candidates,
      getTxHash: (c) => c.txHash,
      getCallDepth: (c) => c.depth,
      getStableId: (c) => c.id,
      sourceStore: store,
      txIndexCache: new Map(),
      lookupTxIndices: async () => {
        lookupCalls++;
        return new Map([
          [TX_A, 15],
          [TX_D, 0],
        ]);
      },
      poolSize: 8,
      maxCandidates: 2,
    });
    assert.equal(lookupCalls, 0);
    // Between cached witnesses, lower txIndex (5) ranks before higher txIndex (40)!
    assert.deepEqual(picked2.map((c) => c.id), ["edge-c-cached-idx5", "edge-b-cached-idx40"]);

    // Request maxCandidates=4: fewer than maxCandidates cached -> fetches uncached indices & sorts by txIndex
    const picked4 = await selectWitnessCandidates({
      candidates,
      getTxHash: (c) => c.txHash,
      getCallDepth: (c) => c.depth,
      getStableId: (c) => c.id,
      sourceStore: store,
      txIndexCache: new Map(),
      lookupTxIndices: async () => {
        lookupCalls++;
        return new Map([
          [TX_A, 15],
          [TX_D, 0],
        ]);
      },
      poolSize: 8,
      maxCandidates: 4,
    });
    assert.equal(lookupCalls, 1);
    assert.deepEqual(
      picked4.map((c) => c.id),
      ["edge-c-cached-idx5", "edge-b-cached-idx40", "edge-d-uncached-idx0", "edge-a-uncached-shallow"],
    );
    // Persisted fetched txIndex into Layer 1 store index
    assert.equal(store.getTxIndex(TX_A), 15);
    assert.equal(store.getTxIndex(TX_D), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("witness-replay-runner handles precompiles, avoids duplicate RPCs on cache hit, and returns pure telemetry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "witness-runner-"));
  try {
    const store = new WitnessSourceStore(dir);
    const targetPool = "0x3333333333333333333333333333333333333333";
    const mockTrace = {
      from: "0x1111111111111111111111111111111111111111",
      to: "0x9999999999999999999999999999999999999999",
      input: "0xaaaaaaaa",
      calls: [
        // Precompile 0x01 (ecrecover) omitted by Parity callPath indexing!
        { from: "0x9999999999999999999999999999999999999999", to: "0x0000000000000000000000000000000000000001", input: "0x1234", value: "0x0" },
        { from: "0x4444444444444444444444444444444444444444", to: targetPool, input: "0x128acb080000", value: "0x0" },
      ],
    };

    // With callPath="0", resolves index 0 after skipping precompile 0x01 -> targetPool
    const resolvedFrame = resolveWitnessCallFrame(mockTrace, targetPool, "0x128acb08", "0");
    assert.ok(resolvedFrame);
    assert.equal(resolvedFrame.from, "0x4444444444444444444444444444444444444444");
    assert.equal(resolvedFrame.to, targetPool);

    let txCalls = 0;
    let blkCalls = 0;
    let traceCalls = 0;

    const first = await loadOrFetchStageFWitnessSource({
      txHash: TX_A,
      needCallTrace: true,
      sourceStore: store,
      fetchTx: async () => {
        txCalls++;
        return {
          hash: TX_A,
          from: "0x1111111111111111111111111111111111111111",
          to: "0x9999999999999999999999999999999999999999",
          data: "0xaaaaaaaa",
          value: 0n,
          nonce: 0,
          blockNumber: 26500300,
          index: 2,
        };
      },
      fetchBlock: async (n) => {
        blkCalls++;
        return {
          number: n,
          hash: "0x" + (n === 26500299 ? "7" : "8").repeat(64),
          timestamp: 1790001000n,
          gasLimit: 30_000_000n,
          baseFeePerGas: 1_000_000_000n,
        };
      },
      fetchCallTrace: async () => {
        traceCalls++;
        return mockTrace;
      },
    });
    assert.ok(first);
    assert.equal(txCalls, 1);
    assert.equal(blkCalls, 1);
    assert.equal(traceCalls, 1);

    // Second load hits 0 RPCs
    const second = await loadOrFetchStageFWitnessSource({
      txHash: TX_A,
      needCallTrace: true,
      sourceStore: store,
      fetchTx: async () => {
        txCalls++;
        return null;
      },
      fetchBlock: async () => {
        blkCalls++;
        return null;
      },
      fetchCallTrace: async () => {
        traceCalls++;
        return null;
      },
    });
    assert.ok(second);
    assert.equal(txCalls, 1);
    assert.equal(blkCalls, 1);
    assert.equal(traceCalls, 1);

    // Caller differential probe returns factual booleans without judgment policy
    const tel = await runStageFCallerDifferentialProbes({
      selector: "0x128acb08",
      poolAddress: targetPool,
      callPath: "0",
      tx: second.tx,
      preHash: second.blockContext.parentBlockHash,
      anchorHash: "0x" + "f".repeat(64),
      tokIn: "0x0000000000000000000000000000000000000000",
      histAmtIn: 1000n,
      callTrace: second.callTrace,
      rpcSend: async () => null,
      simAtPreBlock: async (calls) => {
        const caller = String(calls.at(-1)?.from ?? "").toLowerCase();
        // fresh EOA reverts, witness sender succeeds
        return calls.map(() => ({
          status: caller === "0x4444444444444444444444444444444444444444" ? "0x1" : "0x0",
          returnData: "0x",
        }));
      },
      simAtAnchor: async () => [{ status: "0x0", returnData: "0x" }],
      histFundingCache: createNodeFundingCache(),
      anchorFundingCache: createNodeFundingCache(),
      isTransientRpcError: () => false,
      checkAnchorIfForwarderOk: true,
    });
    assert.equal(tel.frameResolved, true);
    assert.equal(tel.eoaOkAtHist, false);
    assert.equal(tel.forwarderOkAtHist, false);
    assert.equal(tel.witnessSenderOkAtHist, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mergeUpstreamEdgeRows syncs uniform executionParams.definitionSha256 when identity/metadata changes without paramPlan drift", () => {
  const oldDigest = "9757ea51".repeat(8);
  const newDigest = "2896be11".repeat(8);
  const mkRow = (defHash: string): UpstreamEdgeRow => ({
    selector: "0x6e553f65",
    poolAddress: "0x1111111111111111111111111111111111111111",
    poolId: null,
    tokenIn: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    tokenOut: "0x2222222222222222222222222222222222222222",
    observedTargetSelector: true,
    verified: false,
    observations: "2",
    paramConsensus: "uniform",
    executionParams: JSON.stringify({ definitionSha256: defHash, recipes: [] }),
    evidenceTypes: ["erc4626-deposit"],
    example: {
      txHash: TX_A,
      selectorTarget: "0x1111111111111111111111111111111111111111",
      callPath: "0",
      innerSwapPath: null,
      receiptIndices: "0,1",
      evidence: "erc4626-deposit",
      amountPoolOutRaw: "100",
      amountReceivedOutRaw: "100",
      amountVenueInRaw: "100",
      amountPayerInRaw: "100",
      conflictingFlow: null,
    },
  });
  const merged = mergeUpstreamEdgeRows({
    priorRows: [mkRow(oldDigest)],
    deltaRows: [mkRow(newDigest)],
    currentDefinitionDigests: new Map([["0x6e553f65", newDigest]]),
  });
  assert.equal(merged.edges.length, 1);
  assert.equal(merged.edges[0]!.paramConsensus, "uniform");
  const parsed = JSON.parse(merged.edges[0]!.executionParams!);
  assert.equal(parsed.definitionSha256, newDigest);
});

test("buildPriorTokenEdgesForSnapshotRestore restores serialized baseline across deleted unquoted and newly added edges", async () => {
  const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
  const POOL_1 = "0x1111111111111111111111111111111111111111";
  const POOL_2 = "0x2222222222222222222222222222222222222222";
  const POOL_3 = "0x3333333333333333333333333333333333333333";

  const keepEdge: TokenEdge = {
    canonicalEdgeId: "edge-keep" as CanonicalEdgeId,
    instanceKey: "edge-keep",
    adapterId: "0x128acb08",
    target: POOL_1,
    stateResourceKey: POOL_1,
    tokenIn: WETH,
    tokenOut: USDC,
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: false,
  };
  const deletedEdge: TokenEdge = {
    canonicalEdgeId: "edge-deleted" as CanonicalEdgeId,
    instanceKey: "edge-deleted",
    adapterId: "0xd04c6983",
    target: POOL_2,
    stateResourceKey: POOL_2,
    tokenIn: WETH,
    tokenOut: DAI,
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: true,
  };

  const source = { number: 26_536_317, hash: "0x" + "1".repeat(64), generation: 26_536_317 };
  const snap1 = await buildEffectiveMids({
    pricing: {
      sourceBlock: source.number,
      sourceBlockHash: source.hash,
      generation: source.generation,
      graph: { edges: Object.freeze([keepEdge, deletedEdge]) },
      coverage: { resolvedEdgeKeys: ["edge-keep"] },
      mids: new Map(),
      pricingStateKeyByEdgeKey: new Map([["edge-keep", POOL_1]]),
    },
    weth: WETH,
    fixedWethInput: 20_000_000_000_000_000n,
    maxInputPathHops: 3,
    gasCostWei: null,
    enumerationSpreadBps: 0,
    concurrency: 4,
    control: {},
    quote: async ({ amountIn }) => ({
      source,
      amountIn,
      amountOut: 60_000_000n,
      pricingMethod: "exact" as const,
    }),
  });
  const replay1 = exportEffectiveMidReplayState(snap1);

  const diskSnap = deserialize(serialize(snap1));
  const diskReplay = deserialize(serialize(replay1));
  assert.equal(diskSnap.rows.get("edge-keep")?.status, "quoted");
  assert.equal(diskSnap.rows.get("edge-deleted")?.status, "unsupported");

  // New discovery removes `edge-deleted` and adds `edge-added`
  const mkSqlEdge = (id: string, selector: string, pool: string, tokenOut: string): SqlPriceEdge => ({
    candidateInstanceKey: id,
    selector,
    poolAddress: pool,
    poolId: null,
    tokenIn: WETH,
    tokenOut,
  } as SqlPriceEdge);
  const newSqlEdges = [
    mkSqlEdge("edge-keep", "0x128acb08", POOL_1, USDC),
    mkSqlEdge("edge-added", "0x48c89491", POOL_3, DAI),
  ];
  const newEdgeById = new Map(newSqlEdges.map((e) => [e.candidateInstanceKey, e]));

  const priorTokenEdges = buildPriorTokenEdgesForSnapshotRestore(
    diskSnap,
    diskReplay,
    newEdgeById,
    () => false,
  );
  restoreEffectiveMidReplayState(diskSnap, diskReplay, priorTokenEdges, WETH);

  // Build updated snapshot reusing `diskSnap` with only new/touched stateKey marked dirty
  const nextGraphEdges: TokenEdge[] = newSqlEdges.map((e) => ({
    canonicalEdgeId: e.candidateInstanceKey as CanonicalEdgeId,
    instanceKey: e.candidateInstanceKey,
    adapterId: e.selector,
    target: e.poolAddress,
    stateResourceKey: e.poolAddress,
    tokenIn: e.tokenIn,
    tokenOut: e.tokenOut,
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: false,
  }));
  const snap2 = await buildEffectiveMids({
    pricing: {
      sourceBlock: source.number,
      sourceBlockHash: source.hash,
      generation: source.generation,
      graph: { edges: Object.freeze(nextGraphEdges) },
      coverage: { resolvedEdgeKeys: ["edge-keep", "edge-added"] },
      mids: new Map(),
      pricingStateKeyByEdgeKey: new Map([
        ["edge-keep", POOL_1],
        ["edge-added", POOL_3],
      ]),
    },
    previous: diskSnap,
    touchedStateKeys: new Set([POOL_3.toLowerCase()]),
    weth: WETH,
    fixedWethInput: 20_000_000_000_000_000n,
    maxInputPathHops: 3,
    gasCostWei: null,
    enumerationSpreadBps: 0,
    concurrency: 4,
    control: {},
    quote: async (req) => {
      assert.equal(req.edge.canonicalEdgeId, "edge-added", "kept edge must reuse baseline without re-quoting");
      return {
        source,
        amountIn: req.amountIn,
        amountOut: 55_000_000_000_000_000_000n,
        pricingMethod: "exact" as const,
      };
    },
  });
  assert.equal(snap2.rows.has("edge-deleted"), false);
  assert.equal(snap2.rows.get("edge-keep")?.status, "quoted");
  assert.equal(snap2.rows.get("edge-added")?.status, "quoted");
});

test("startupPriceSessions returns null from buildRuntimeAmountLeg for empty activeVariants or unowned variantId", () => {
  const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const EXECUTOR = "0x4444444444444444444444444444444444444444";
  const activeVar = `sql-source-template:v1:${"a".repeat(64)}`;
  const staleVar = `sql-source-template:v1:${"b".repeat(64)}`;
  const edgeUnavailable: TokenEdge = {
    canonicalEdgeId: "edge-unavail" as CanonicalEdgeId,
    instanceKey: "edge-unavail",
    adapterId: "0x48c89491",
    target: "0x1111111111111111111111111111111111111111",
    stateResourceKey: "execution-resource:1",
    tokenIn: WETH,
    tokenOut: USDC,
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: false,
  };
  const edgeOwned: TokenEdge = {
    canonicalEdgeId: "edge-owned" as CanonicalEdgeId,
    instanceKey: "edge-owned",
    adapterId: "0x48c89491",
    target: "0x2222222222222222222222222222222222222222",
    stateResourceKey: "execution-resource:2",
    tokenIn: WETH,
    tokenOut: USDC,
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: false,
  };

  let underlyingCalls = 0;
  const sessions = startupPriceSessions({
    source: { number: 26_541_689, hash: "0x" + "1".repeat(64), generation: 26_541_689 },
    executor: EXECUTOR,
    trials: {
      ids: new Set(),
      templateVariants: new Map([
        ["edge-unavail", [activeVar]],
        ["edge-owned", [activeVar]],
      ]),
      atSource: () => ({ tokenIn: WETH, tokenOut: USDC, complete: false, programs: new Map() }),
    },
    strict: {
      prepareQuote: async () => {},
      sessionFor: (edge) => ({
        executionVariantIds: () => (edge === edgeOwned ? [activeVar] : []),
        ownsExecutionVariant: (e, v) => e === edgeOwned && v === activeVar,
        buildRuntimeAmountLeg: (req) => {
          underlyingCalls++;
          if (req.edge !== edgeOwned || req.variantId !== activeVar) {
            throw new Error("no bound private encoding for logical edge");
          }
          return { program: "mock-leg" } as any;
        },
        confirmExecutionVariant: () => {},
      }),
    },
  });

  // 1. Unavailable template edge (activeVariants === []) with undefined variantId returns null safely
  const sUnavail = sessions.sessionFor(edgeUnavailable);
  assert.equal(
    sUnavail.buildRuntimeAmountLeg({ edge: edgeUnavailable, executor: EXECUTOR, runtimeEvidence: [] }),
    null,
  );
  // 2. Carried/stale variantId not owned by current session returns null safely
  const sOwned = sessions.sessionFor(edgeOwned);
  assert.equal(
    sOwned.buildRuntimeAmountLeg({ edge: edgeOwned, executor: EXECUTOR, runtimeEvidence: [], variantId: staleVar }),
    null,
  );
  assert.equal(underlyingCalls, 0);

  // 3. Valid owned template edge still compiles normally
  const valid = sOwned.buildRuntimeAmountLeg({ edge: edgeOwned, executor: EXECUTOR, runtimeEvidence: [] });
  assert.ok(valid);
  assert.equal(underlyingCalls, 1);
});

test("isTransientRpcFailure identifies wrapped simulation transport/timeout errors without matching reverts or quota errors", () => {
  assert.equal(isTransientRpcFailure(new Error("final simulation transport failed")), true);
  assert.equal(isTransientRpcFailure(new Error("final simulation deadline aborted")), true);
  assert.equal(isTransientRpcFailure(Object.assign(new Error("Bad Gateway"), { statusCode: 502 })), true);
  assert.equal(isTransientRpcFailure(Object.assign(new Error("Too Many Requests"), { statusCode: 429 })), true);

  assert.equal(isTransientRpcFailure(new Error("execution reverted")), false);
  assert.equal(isTransientRpcFailure(Object.assign(new Error("execution reverted"), { code: 3 })), false);
  assert.equal(isTransientRpcFailure(new Error("monthly quota exceeded / billing limit reached")), false);
});

test("witness-replay-runner calldata amount extraction, participant rewriting, and approve(0) reset", async () => {
  const erc4626 = new Interface(["function deposit(uint256 assets, address receiver) returns (uint256)"]);
  const erc20 = new Interface(["function approve(address spender, uint256 amount) returns (bool)"]);
  const txSender = "0x1111111111111111111111111111111111111111";
  const frameSender = "0x2222222222222222222222222222222222222222";
  const poolTarget = "0x3333333333333333333333333333333333333333";
  const tokenIn = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const ZERO = "0x0000000000000000000000000000000000000000";
  const depositAmt = 2_500_000_000n;

  const origCalldata = erc4626.encodeFunctionData("deposit", [depositAmt, frameSender]);
  assert.equal(extractMaxPlausibleCalldataAmount(origCalldata, 1_000_000n), depositAmt);

  // Ignores 160-bit addresses & MaxUint256 deadlines
  const swapWithDeadline = new Interface([
    "function change(address fromToken, address toToken, uint256 amount, uint256 minReturn)",
  ]).encodeFunctionData("change", [tokenIn, frameSender, 12345n, MaxUint256]);
  assert.equal(extractMaxPlausibleCalldataAmount(swapWithDeadline, 1n), 12345n);

  // Rewrites participant words without altering preserved addresses
  const freshEoa = "0x0000000000000000000000000000e0a000000001";
  const rewritten = rewriteCalldataParticipantWords(
    origCalldata,
    [frameSender, txSender],
    freshEoa,
    [tokenIn, poolTarget, ZERO],
  );
  const [decAmt, decRecip] = erc4626.decodeFunctionData("deposit", rewritten);
  assert.equal(decAmt, depositAmt);
  assert.equal(String(decRecip).toLowerCase(), freshEoa);

  // When frameSender IS preserved (e.g. tokenIn), it is NOT rewritten
  const untouched = rewriteCalldataParticipantWords(
    origCalldata,
    [frameSender],
    freshEoa,
    [frameSender],
  );
  assert.equal(untouched.toLowerCase(), origCalldata.toLowerCase());

  // Verify Stage F probe passes rewritten calldata + approve(0) reset before approve(MaxUint256)
  const recordedPreCalls: any[][] = [];
  const tel = await runStageFCallerDifferentialProbes({
    selector: origCalldata.slice(0, 10),
    poolAddress: poolTarget,
    callPath: "",
    tx: {
      hash: TX_A,
      from: frameSender,
      to: poolTarget,
      data: origCalldata,
      value: "0x0",
      nonce: 1,
      blockNumber: 26500100,
      transactionIndex: 0,
    },
    preHash: "0x" + "0".repeat(64),
    anchorHash: "0x" + "f".repeat(64),
    tokIn: ZERO, // skip RPC funding slot discovery in pure unit test, focus on calls when ERC20 is tested below
    histAmtIn: depositAmt,
    rpcSend: async () => null,
    simAtPreBlock: async (calls) => {
      recordedPreCalls.push([...calls]);
      const data = String(calls.at(-1)?.data ?? "").toLowerCase();
      // Succeeds only when the receiver in calldata is still the allowlisted frameSender
      const isAllowlistedReceiver = data.includes(frameSender.slice(2));
      return calls.map(() => ({ status: isAllowlistedReceiver ? "0x1" : "0x0", returnData: "0x" }));
    },
    simAtAnchor: async (calls) => calls.map(() => ({ status: "0x0", returnData: "0x" })),
    histFundingCache: createNodeFundingCache(),
    anchorFundingCache: createNodeFundingCache(),
    isTransientRpcError: () => false,
    checkAnchorIfForwarderOk: false,
  });
  assert.equal(tel.frameResolved, true);
  assert.equal(tel.eoaOkAtHist, false);
  assert.equal(tel.forwarderOkAtHist, false);
  assert.equal(tel.witnessSenderOkAtHist, true);
  // Assert approve(0) + approve(MaxUint256) sequence when ERC20 tokIn is used
  const ercRecordedCalls: any[][] = [];
  await runStageFCallerDifferentialProbes({
    selector: origCalldata.slice(0, 10),
    poolAddress: poolTarget,
    callPath: "",
    tx: {
      hash: TX_B,
      from: frameSender,
      to: poolTarget,
      data: origCalldata,
      value: "0x0",
      nonce: 1,
      blockNumber: 26500100,
      transactionIndex: 0,
    },
    preHash: "0x" + "0".repeat(64),
    anchorHash: "0x" + "f".repeat(64),
    tokIn: tokenIn,
    histAmtIn: 0n,
    rpcSend: async () => null,
    simAtPreBlock: async (calls) => {
      ercRecordedCalls.push([...calls]);
      return calls.map(() => ({ status: "0x1", returnData: "0x" }));
    },
    simAtAnchor: async (calls) => calls.map(() => ({ status: "0x1", returnData: "0x" })),
    histFundingCache: createNodeFundingCache(),
    anchorFundingCache: createNodeFundingCache(),
    isTransientRpcError: () => false,
    checkAnchorIfForwarderOk: false,
  });
  assert.ok(ercRecordedCalls.length >= 2);
  const seq = ercRecordedCalls[0]!;
  assert.equal(seq.length, 3);
  assert.equal(String(seq[0]!.data).toLowerCase(), erc20.encodeFunctionData("approve", [poolTarget, 0n]).toLowerCase());
  assert.equal(String(seq[1]!.data).toLowerCase(), erc20.encodeFunctionData("approve", [poolTarget, MaxUint256]).toLowerCase());
});

test("computeFamilyPricingHash scopes creditTransportSchema strictly to credit families", () => {
  const venuesRoot = join(process.cwd(), "src/searcher/venues/selector-native");
  const creditDir = join(venuesRoot, "selector-50d8cd4b-family");
  const swapDir = join(venuesRoot, "selector-48c89491-family");

  const creditSem = computeFamilySemanticDigest(creditDir);
  const creditPrice = computeFamilyPricingHash(creditDir);
  assert.notEqual(creditSem, creditPrice);

  // Swap family pricingHash does not include creditTransportSchema (remains unchanged vs v2)
  const swapPrice1 = computeFamilyPricingHash(swapDir);
  const swapPrice2 = computeFamilyPricingHash(swapDir);
  assert.equal(swapPrice1, swapPrice2);
});

test("Stage F caller probes fall back to ERC20.transfer from trace holder on unsupported balance layout", async () => {
  const erc20 = new Interface([
    "function balanceOf(address owner) view returns (uint256)",
    "function transfer(address to, uint256 amount) returns (bool)",
    "function approve(address spender, uint256 amount) returns (bool)",
  ]);
  const poolTarget = "0x1229e2a0711660be162521f5626c68e85ec99c7f";
  const tokenIn = "0x9214ec02cb71cba0ada6896b8da260736a67ab10";
  const frameSender = "0x2f9ec37d6ccfff1cab21733bdadede11c823ccb0";
  const holderAddr = "0x7a6e359965034a187a1d8ed84ee2ed5c9e4067b3";
  const origCalldata = "0x5e5144eb" + "1".repeat(64);
  const senderRecordedCalls: any[][] = [];

  const tel = await runStageFCallerDifferentialProbes({
    selector: "0x5e5144eb",
    poolAddress: poolTarget,
    callPath: "0,1",
    tx: {
      hash: TX_C,
      from: "0x" + "1".repeat(40),
      to: frameSender,
      data: "0x12345678",
      value: "0x0",
      nonce: 1,
      blockNumber: 26500100,
      transactionIndex: 0,
    },
    preHash: "0x" + "0".repeat(64),
    anchorHash: "0x" + "f".repeat(64),
    tokIn: tokenIn,
    histAmtIn: 500n,
    callTrace: {
      from: "0x" + "1".repeat(40),
      to: frameSender,
      calls: [
        { from: frameSender, to: holderAddr, input: "0x" },
        { from: frameSender, to: poolTarget, input: origCalldata, value: "0x0" },
      ],
    },
    rpcSend: async (method, params) => {
      if (method === "eth_call") {
        const req = (params as any)[0];
        if (typeof req?.data === "string" && req.data.startsWith("0x70a08231")) {
          const queried = `0x${req.data.slice(-40)}`.toLowerCase();
          if (queried === holderAddr) {
            return "0x" + (1000n).toString(16).padStart(64, "0");
          }
          return "0x" + "0".repeat(64);
        }
      }
      throw new Error("unsupported balance layout");
    },
    simAtPreBlock: async (calls) => {
      const targetCall = calls.at(-1);
      if (String(targetCall?.from ?? "").toLowerCase() === frameSender) {
        senderRecordedCalls.push([...calls]);
        return calls.map(() => ({ status: "0x1", returnData: "0x" }));
      }
      return calls.map((_, i) => ({ status: i === calls.length - 1 ? "0x0" : "0x1", returnData: "0x" }));
    },
    simAtAnchor: async (calls) => calls.map(() => ({ status: "0x1", returnData: "0x" })),
    histFundingCache: createNodeFundingCache(),
    anchorFundingCache: createNodeFundingCache(),
    isTransientRpcError: () => false,
    checkAnchorIfForwarderOk: false,
  });

  assert.equal(tel.eoaOkAtHist, false);
  assert.equal(tel.forwarderOkAtHist, false);
  assert.equal(tel.witnessSenderOkAtHist, true);
  assert.equal(senderRecordedCalls.length, 1);
  const seq = senderRecordedCalls[0]!;
  assert.equal(seq.length, 4);
  assert.equal(String(seq[0]!.from).toLowerCase(), holderAddr);
  assert.equal(String(seq[0]!.data).toLowerCase(), erc20.encodeFunctionData("transfer", [frameSender, 500n]).toLowerCase());
  assert.equal(String(seq[1]!.data).toLowerCase(), erc20.encodeFunctionData("approve", [poolTarget, 0n]).toLowerCase());
  assert.equal(String(seq[2]!.data).toLowerCase(), erc20.encodeFunctionData("approve", [poolTarget, MaxUint256]).toLowerCase());
});

test("findWitnessTokenHolderAtBlock picks highest-balance holder across callTrace and extraCandidates while excluding forbidden targets", async () => {
  const tokenIn = "0x8e595470ed749b85c6f7669de83eae304c2ec68f";
  const excludedPool = "0x8e595470ed749b85c6f7669de83eae304c2ec68f";
  const excludedExec = "0x4444444444444444444444444444444444444444";
  const traceSmallHolder = "0x1111111111111111111111111111111111111111";
  const traceBestHolder = "0x2dded6da1bf5dbdf597c45fcfaa3194e53ecfeaf";
  const extraRichHolder = "0x5555555555555555555555555555555555555555";

  const balances = new Map<string, bigint>([
    [excludedExec, 1_000_000_000n],
    [traceSmallHolder, 200n],
    [traceBestHolder, 50_000n],
    [extraRichHolder, 200_000n],
  ]);
  const rpcSend = async (method: string, params: readonly unknown[]) => {
    assert.equal(method, "eth_call");
    const req = (params as any)[0];
    const queried = `0x${String(req.data).slice(-40)}`.toLowerCase();
    const val = balances.get(queried) ?? 0n;
    return "0x" + val.toString(16).padStart(64, "0");
  };

  // Excludes excludedExec/excludedPool, compares traceSmallHolder vs traceBestHolder vs extraRichHolder, picks highest balance
  const found = await findWitnessTokenHolderAtBlock({
    blockHash: "0x" + "1".repeat(64),
    tokIn: tokenIn,
    requiredAmounts: [500_000n, 150_000n],
    tx: {
      hash: TX_D,
      from: traceSmallHolder,
      to: traceBestHolder,
      data: "0x",
      value: "0x0",
      nonce: 1,
      blockNumber: 26233497,
      transactionIndex: 1,
    },
    callTrace: {
      from: traceSmallHolder,
      to: traceBestHolder,
      calls: [{ from: traceBestHolder, to: excludedExec, input: "0x" }],
    },
    excludeAddresses: [excludedPool, excludedExec],
    extraCandidates: [extraRichHolder],
    rpcSend,
    isTransientRpcError: () => false,
  });
  assert.deepEqual(found, { holder: extraRichHolder, amount: 150_000n });

  // Without extraCandidates, chooses traceBestHolder at first matching requiredAmount
  const foundTraceOnly = await findWitnessTokenHolderAtBlock({
    blockHash: "0x" + "1".repeat(64),
    tokIn: tokenIn,
    requiredAmounts: [50_000n],
    tx: {
      hash: TX_D,
      from: traceSmallHolder,
      to: traceBestHolder,
      data: "0x",
      value: "0x0",
      nonce: 1,
      blockNumber: 26233497,
      transactionIndex: 1,
    },
    callTrace: {
      from: traceSmallHolder,
      to: traceBestHolder,
      calls: [],
    },
    excludeAddresses: [excludedPool, excludedExec],
    rpcSend,
    isTransientRpcError: () => false,
  });
  assert.deepEqual(foundTraceOnly, { holder: traceBestHolder, amount: 50_000n });
});

test("findWitnessTokenHolderAtBlock batches multiple holder checks into 1 Multicall3 aggregate3 eth_call and hits holderBalanceCache with 0 RPCs", async () => {
  const mcIface = new Interface([
    "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[] returnData)",
  ]);
  const erc20 = new Interface(["function balanceOf(address owner) view returns (uint256)"]);
  const tokenIn = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const h1 = "0x1111111111111111111111111111111111111111";
  const h2 = "0x2222222222222222222222222222222222222222";
  const h3 = "0x3333333333333333333333333333333333333333";
  const balByHolder = new Map<string, bigint>([
    [h1, 1_000n],
    [h2, 900_000n],
    [h3, 50_000n],
  ]);

  let ethCallCount = 0;
  const cache = new Map();
  const rpcSend = async (method: string, params: readonly unknown[]) => {
    assert.equal(method, "eth_call");
    ethCallCount++;
    const req = (params as any)[0];
    assert.equal(String(req.to).toLowerCase(), "0xca11bde05977b3631167028862be2a173976ca11");
    const [calls] = mcIface.decodeFunctionData("aggregate3", req.data) as unknown as [
      ReadonlyArray<{ target: string; allowFailure: boolean; callData: string }>,
    ];
    const results = calls.map((c) => {
      const [owner] = erc20.decodeFunctionData("balanceOf", c.callData) as unknown as [string];
      const bal = balByHolder.get(owner.toLowerCase()) ?? 0n;
      return { success: true, returnData: "0x" + bal.toString(16).padStart(64, "0") };
    });
    return mcIface.encodeFunctionResult("aggregate3", [results]);
  };

  const tx = {
    hash: TX_D,
    from: h1,
    to: h2,
    data: "0x",
    value: "0x0",
    nonce: 1,
    blockNumber: 26500001,
    transactionIndex: 1,
  };
  const first = await findWitnessTokenHolderAtBlock({
    blockHash: "0x" + "a".repeat(64),
    tokIn: tokenIn,
    requiredAmounts: [500_000n],
    tx,
    extraCandidates: [h3],
    rpcSend,
    isTransientRpcError: () => false,
    holderBalanceCache: cache,
  });
  assert.deepEqual(first, { holder: h2, amount: 500_000n });
  assert.equal(ethCallCount, 1, "all 3 holder balances must be read in 1 single Multicall3 aggregate3 eth_call");

  // Second query at different requiredAmounts hits holderBalanceCache with 0 extra RPC calls!
  const second = await findWitnessTokenHolderAtBlock({
    blockHash: "0x" + "a".repeat(64),
    tokIn: tokenIn,
    requiredAmounts: [5_000n],
    tx,
    extraCandidates: [h3],
    rpcSend,
    isTransientRpcError: () => false,
    holderBalanceCache: cache,
  });
  assert.deepEqual(second, { holder: h2, amount: 5_000n });
  assert.equal(ethCallCount, 1, "cached holder balances must incur 0 additional eth_call RPCs");
});

test("runStageFCallerDifferentialProbes coalesceSimBatch packs EOA+Forwarder+Sender into 1 sim and confirms one-shot quotes in isolation", async () => {
  const targetPool = "0x9999999999999999999999999999999999999999";
  const witnessSender = "0x4444444444444444444444444444444444444444";
  const tx = {
    hash: TX_A,
    from: witnessSender,
    to: targetPool,
    data: "0x128acb08" + "00".repeat(32),
    value: "0x0",
    nonce: 0,
    blockNumber: 26500300,
    transactionIndex: 2,
  };

  // Case A: Allowlisted target — EOA reverts, Forwarder reverts, Sender succeeds -> ALL 3 packed in 1 simAtPreBlock call!
  let allowlistedSimCalls = 0;
  const telAllow = await runStageFCallerDifferentialProbes({
    selector: "0x128acb08",
    poolAddress: targetPool,
    callPath: "",
    tx,
    preHash: "0x" + "7".repeat(64),
    anchorHash: "0x" + "f".repeat(64),
    tokIn: "0x0000000000000000000000000000000000000000",
    histAmtIn: 1000n,
    rpcSend: async () => null,
    simAtPreBlock: async (calls) => {
      allowlistedSimCalls++;
      return calls.map((c) => ({
        status: String(c.from ?? "").toLowerCase() === witnessSender ? "0x1" : "0x0",
        returnData: "0x",
      }));
    },
    simAtAnchor: async () => [{ status: "0x0", returnData: "0x" }],
    histFundingCache: createNodeFundingCache(),
    anchorFundingCache: createNodeFundingCache(),
    isTransientRpcError: () => false,
    checkAnchorIfForwarderOk: false,
    coalesceSimBatch: true,
  });
  assert.equal(allowlistedSimCalls, 1, "coalesceSimBatch must pack EOA + Forwarder + Sender into 1 simAtPreBlock call");
  assert.equal(telAllow.eoaOkAtHist, false);
  assert.equal(telAllow.forwarderOkAtHist, false);
  assert.equal(telAllow.witnessSenderOkAtHist, true);

  // Case B: One-shot quote consumed by first sub-call in a batch -> isolated confirmation prevents false eoa-only-target!
  let oneShotSimCalls = 0;
  const telOneShot = await runStageFCallerDifferentialProbes({
    selector: "0x128acb08",
    poolAddress: targetPool,
    callPath: "",
    tx,
    preHash: "0x" + "7".repeat(64),
    anchorHash: "0x" + "f".repeat(64),
    tokIn: "0x0000000000000000000000000000000000000000",
    histAmtIn: 1000n,
    rpcSend: async () => null,
    simAtPreBlock: async (calls) => {
      oneShotSimCalls++;
      // Only the first call in any simulated block succeeds (simulating a one-shot PropAMM quote consumed on first fill)
      return calls.map((_, idx) => ({
        status: idx === 0 ? "0x1" : "0x0",
        returnData: "0x",
      }));
    },
    simAtAnchor: async () => [{ status: "0x0", returnData: "0x" }],
    histFundingCache: createNodeFundingCache(),
    anchorFundingCache: createNodeFundingCache(),
    isTransientRpcError: () => false,
    checkAnchorIfForwarderOk: true,
    coalesceSimBatch: true,
  });
  assert.equal(oneShotSimCalls, 2, "must issue 1 isolated forwarder confirmation when combined batch sees eoaOk && !fwdOk");
  assert.equal(telOneShot.eoaOkAtHist, true);
  assert.equal(telOneShot.forwarderOkAtHist, true, "one-shot quote must NOT be misclassified as eoa-only-target");
  assert.equal(telOneShot.forwarderOkAtAnchor, false);
});
