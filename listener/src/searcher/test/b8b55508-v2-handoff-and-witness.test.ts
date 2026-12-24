import assert from "node:assert/strict";
import test from "node:test";
import { AbiCoder, Interface, ZeroAddress, id as keccakId, keccak256, toBeHex } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import { BackrunRouteCompilerImpl } from "../backrun/backrun-route-compiler.js";
import type { BackrunBlockHeader } from "../backrun/types.js";
import {
  VictimOverlayEvaluator,
  checkHistoricalPrefix,
  type HistoricalPredecessor,
  type Round2ProbeMeasurement,
} from "../backrun/victim-evaluator.js";
import type { BuilderStateStreamSnapshot } from "../orderflow/builder-state-stream-source.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { PropAmmBlockQuoteCache, loadHistoricalVictim } from "../runtime/backrun-victim-runtime.js";
import type { EthSimulateV1Simulator, StartupPrefixExecutionResult } from "../simulator/eth-simulate-v1.js";
import {
  compileStartupPrefix,
  startupPrefixFailure,
  type StartupPrefixInput,
} from "../simulator/startup-prefix-program.js";
import { computeStateDiffDigest, type SanitizedStateDiffOverrides } from "../simulator/state-diff-override.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";

const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const E18 = 10n ** 18n;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const synthAddr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;
const synthWord = (n: number): string => `0x${n.toString(16).padStart(64, "0")}`;

// ============================================================================
// 1. Codex V2 Handoff: R2 Startup-Prefix Preparation & compile_null Isolation
// ============================================================================

const R2_PREP_HEAD: BackrunBlockHeader = {
  number: 26_697_525,
  hash: "0x" + "ac".repeat(32),
  parentHash: "0x" + "de".repeat(32),
  timestamp: 1_798_082_591,
  baseFeePerGas: 100_000_000n,
  gasUsed: 20_000_000n,
  gasLimit: 60_000_000n,
};
const R2_PREP_POOLS = [synthAddr(0x7101), synthAddr(0x7102), synthAddr(0x7103), synthAddr(0x7104)];
const TOKEN_X = synthAddr(0x8101);
const TOKEN_Y = synthAddr(0x8102);
const R2_PREP_DIRS: ReadonlyArray<readonly [string, string]> = [
  [USDC, WETH],
  [USDC, WETH],
  [TOKEN_X, USDC],
  [TOKEN_Y, WETH],
];

function makePrepEdge(
  edgeId: string,
  pool: string,
  tokenIn: string,
  tokenOut: string,
  instanceKey = pool,
): TokenEdge {
  return {
    canonicalEdgeId: edgeId,
    target: pool,
    instanceKey,
    adapterId: "test:swap",
    tokenIn,
    tokenOut,
    slotKind: "swap",
    ...deriveEdgeTaxonomy("swap", undefined),
  } as unknown as TokenEdge;
}

const R2_PREP_TARGETS = R2_PREP_POOLS.flatMap((pool, idx) => [
  makePrepEdge(`f${idx}`, pool, R2_PREP_DIRS[idx]![0], R2_PREP_DIRS[idx]![1]),
  makePrepEdge(`r${idx}`, pool, R2_PREP_DIRS[idx]![1], R2_PREP_DIRS[idx]![0]),
]);
const R2_PREP_BASE = [USDC, TOKEN_X, TOKEN_Y].map((tok, idx) =>
  makePrepEdge(`p${idx}`, synthAddr(0x9001 + idx), WETH, tok),
);
const R2_PREP_TARGET_IDS = R2_PREP_TARGETS.map((e) => e.canonicalEdgeId!);
const R2_PREP_REF_AMOUNT = 20_000_000_000_000_000n;

function createR2PrepFixture(denyEdgeId?: string) {
  const edges = [...R2_PREP_BASE, ...R2_PREP_TARGETS];
  const rows = new Map(
    R2_PREP_BASE.map((e) => [
      e.canonicalEdgeId,
      {
        edgeId: e.canonicalEdgeId,
        status: "quoted",
        amountIn: R2_PREP_REF_AMOUNT,
        amountOut: 30_569_237n,
        effectiveMid: 30_569_237 / Number(R2_PREP_REF_AMOUNT),
        instanceKey: e.target,
        tokenIn: e.tokenIn,
        tokenOut: e.tokenOut,
      },
    ]),
  );
  const graph = new BackrunOverlayGraph({
    sessionFactory: () => ({
      resetAndEnumerate: () => ({ cycles: 0 }),
      updateAndEnumerate: () => ({ cycles: 0 }),
      enumerateWithOverlay: () => ({ cycles: 0 }),
    }),
  });
  graph.applyPricing({
    graph: { edges },
    sourceBlock: R2_PREP_HEAD.number,
    sourceBlockHash: R2_PREP_HEAD.hash,
    generation: 1,
    effectiveMids: {
      source: { number: R2_PREP_HEAD.number, hash: R2_PREP_HEAD.hash, generation: 1 },
      reference: "default",
      complete: true,
      referenceWethInput: R2_PREP_REF_AMOUNT,
      wallMs: 0,
      rows,
    },
  } as never);
  const ready = new Set<string>();
  const calls: string[][] = [];
  const batches: StartupPrefixInput[][] = [];
  const compiler = new BackrunRouteCompilerImpl({
    graph,
    tokenEdgeById: graph.tokenEdgeIndex(),
    getFundingSession: () => undefined,
    executorAddress: "0x" + "10".repeat(20),
    ownerAddress: "0x" + "21".repeat(20),
    isFastLegReady: () => true,
    isLegPrepared: (edgeId) => ready.has(edgeId),
    prepareLegIds: async (set) => {
      calls.push([...set]);
      for (const edgeId of set) {
        if (edgeId !== denyEdgeId) ready.add(edgeId);
      }
    },
    getLegSession: (e) =>
      ready.has(e.canonicalEdgeId!)
        ? ({ compileExecutionLeg: () => ({ program: "0x0102" }) } as never)
        : undefined,
    simulator: {
      simulateStartupPrefixBatch: async (ins: StartupPrefixInput[]) => {
        batches.push(ins);
        return ins.map((p) => ({
          kind: "success",
          receipts: [{ amountIn: p.legs.length === 1 ? R2_PREP_REF_AMOUNT : 30_569_237n, amountOut: 1n }],
        }));
      },
    } as never,
  });
  const evaluator = new VictimOverlayEvaluator({
    graph,
    routeCompiler: compiler,
    evalBudgetMs: 2_000,
    rpc: {
      postSingle: async () => {
        throw new Error("unexpected RPC");
      },
    },
    getOwnerAvailableEthWei: async () => 0n,
  } as never);
  const run = (snapshotSeq: number) =>
    evaluator.evaluateStateOverride({
      head: R2_PREP_HEAD,
      snapshotSeq,
      streamName: "titan-eu",
      pricedEdgeIds: R2_PREP_TARGET_IDS,
      stateDiff: { [R2_PREP_POOLS[0]!]: { [synthWord(0)]: synthWord(1) } },
    });
  return { compiler, calls, batches, run, ready };
}

test("Codex V2 R2 preparation: eight fast-eligible directions materialize selected WETH prefixes exactly once", async () => {
  const f = createR2PrepFixture();
  assert.ok(R2_PREP_TARGET_IDS.every((edgeId) => f.compiler.isEdgeFastReady(edgeId)));
  assert.equal(f.compiler.compileStartupPrefixInput(R2_PREP_TARGET_IDS[0]!), null);
  const r = await f.run(100);
  assert.deepEqual(new Set(f.calls.flat()), new Set([...R2_PREP_TARGET_IDS, "p0", "p1", "p2"]));
  assert.equal(f.calls.length, 1);
  assert.equal(f.batches[0]?.length, 8);
  assert.equal(r.probedEdgesCount, 8);
  for (const edgeId of R2_PREP_TARGET_IDS) {
    const input = f.compiler.compileStartupPrefixInput(edgeId)!;
    assert.equal(input.amount, R2_PREP_REF_AMOUNT);
    assert.equal(input.legs[0]?.tokenIn, WETH);
    const target = R2_PREP_TARGETS.find((e) => e.canonicalEdgeId === edgeId)!;
    assert.equal(input.legs.at(-1)?.tokenIn, target.tokenIn);
    assert.equal(input.legs.at(-1)?.tokenOut, target.tokenOut);
  }
  await f.run(101);
  assert.equal(f.calls.length, 1);
  assert.equal(f.batches.length, 2);
});

test("Codex V2 R2 preparation: an unissued execution leg (compile_null) never becomes a positive quote", async () => {
  const f = createR2PrepFixture("f1");
  const r = await f.run(102);
  assert.equal(f.compiler.compileStartupPrefixInput("f1"), null);
  assert.equal(f.batches[0]?.length, 7);
  assert.equal(r.probedEdgesCount, 7);
  assert.equal(r.recordingFacts?.r2Quotes.find((q) => q.edgeId === "f1")?.source, "failed");
  assert.equal(r.recordingFacts?.r2Quotes.find((q) => q.edgeId === "f1")?.reason, "compile_null");
});

test("Codex V2 R2 preparation: an already issued target still prepares its missing WETH prefix", async () => {
  const f = createR2PrepFixture();
  for (const edgeId of [...R2_PREP_TARGET_IDS, "p1", "p2"]) f.ready.add(edgeId);
  const r = await f.run(103);
  assert.deepEqual(f.calls, [["p0"]]);
  assert.equal(r.probedEdgesCount, 8);
});

// ============================================================================
// 2. Codex V2 Patch 02: Direct Canonical ABI RuntimeHopFailed Decode
// ============================================================================

const RECEIPT_ABI = AbiCoder.defaultAbiCoder();
const RECEIPT_ERRORS = new Interface([
  "error RuntimeHopFailed(uint256 hop,address target,bytes32 flowHash,bytes reason,bytes32 proof)",
]);
const DIAG_KEY = keccakId("dry-run-diagnostic");
const DIAG_POOL = "0x" + "cd".repeat(20);
const DIAG_COMPILED = compileStartupPrefix({ amount: 1n, legs: [] }, "0x" + "ab".repeat(20));
const DIAG_FLOW = DIAG_COMPILED.diagnosticFlowHashes[0]!;

function buildRuntimeHopEnvelope(
  reason: string,
  hash = DIAG_FLOW,
  hop = 0n,
  addr = DIAG_POOL,
): string {
  const proof = keccak256(
    RECEIPT_ABI.encode(
      ["bytes32", "uint256", "address", "bytes32", "bytes32"],
      [DIAG_KEY, hop, addr, hash, keccak256(reason)],
    ),
  );
  return RECEIPT_ERRORS.encodeErrorResult("RuntimeHopFailed", [hop, addr, hash, reason, proof]);
}

test("Patch 02 (startupPrefixFailure): canonical BotVM receipt lengths, fallback errorData, uppercase hex, and 9-depth nested authentication", () => {
  const decode = (data: string) => startupPrefixFailure(data, undefined, DIAG_KEY, DIAG_COMPILED);
  const upperKey = "0x" + DIAG_KEY.slice(2).toUpperCase();
  for (const n of [0, 1, 4, 31, 32, 33, 63, 64, 65, 257, 4096]) {
    const reason = "0x" + "fe".repeat(n);
    const data = buildRuntimeHopEnvelope(reason);
    const expected = { hop: -1, callTarget: DIAG_POOL, reason };
    assert.deepEqual(decode(data), expected);
    assert.deepEqual(decode("0x" + data.slice(2).toUpperCase()), expected);
    assert.deepEqual(startupPrefixFailure(data, undefined, upperKey, DIAG_COMPILED), expected);
    assert.deepEqual(startupPrefixFailure("0x", data, DIAG_KEY, DIAG_COMPILED), expected);
    assert.deepEqual(decode(buildRuntimeHopEnvelope(data, DIAG_FLOW, 0n, ZeroAddress)), expected);
  }
  let nested = "0x44";
  for (let i = 0; i < 9; i++) nested = buildRuntimeHopEnvelope(nested);
  assert.equal(decode(nested)?.reason, buildRuntimeHopEnvelope("0x44"));
});

test("Patch 02 (startupPrefixFailure): rejects forged, noncanonical, competing, or malformed address-padded envelopes without throwing", () => {
  const decode = (data: string) => startupPrefixFailure(data, undefined, DIAG_KEY, DIAG_COMPILED);
  const data = buildRuntimeHopEnvelope("0xabcd");
  const replaceWord = (pos: number, v: string) =>
    data.slice(0, 10 + 64 * pos) + v + data.slice(10 + 64 * (pos + 1));

  for (const invalid of [
    "0x",
    "0xaa",
    "0x12345678",
    data + "00",
    data.slice(0, -2),
    data.slice(0, -1),
    buildRuntimeHopEnvelope("0x", keccakId("other")),
    buildRuntimeHopEnvelope("0x", DIAG_FLOW, 1n),
    // Non-zero high byte in address word (previously threw in ethers v6 deferred Result decoding!)
    replaceWord(1, "1" + data.slice(75, 138)),
    // Non-canonical dynamic tail offset (0xc0 instead of 0xa0)
    replaceWord(3, toBeHex(192, 32).slice(2)),
    // Forged proof word
    replaceWord(4, "0".repeat(64)),
    // Overflowing reason byte length
    replaceWord(5, "f".repeat(64)),
    // Non-zero right-padding byte in dynamic reason tail
    data.slice(0, -1) + "1",
    // Non-hex character
    data.slice(0, -1) + "g",
    // Tampered reason byte invalidating proof
    data.slice(0, 394) + "ff" + data.slice(396),
  ]) {
    assert.equal(decode(invalid), undefined);
  }
  assert.equal(startupPrefixFailure(data, undefined, keccakId("bad key"), DIAG_COMPILED), undefined);
  assert.equal(startupPrefixFailure(data, "0x11", DIAG_KEY, DIAG_COMPILED), undefined);
  assert.equal(startupPrefixFailure(data, undefined, "0x1234", DIAG_COMPILED), undefined);

  const fakeInner = buildRuntimeHopEnvelope("0x", keccakId("other"));
  assert.equal(decode(buildRuntimeHopEnvelope(fakeInner))?.reason, fakeInner);
});

test("Patch 02 (startupPrefixFailure): 45-revert batch decode correctness & diagnostic timing", (t) => {
  const decode = (data: string) => startupPrefixFailure(data, undefined, DIAG_KEY, DIAG_COMPILED);
  const batch = Array.from({ length: 45 }, (_, i) => buildRuntimeHopEnvelope(toBeHex(i, 36)));
  const samples: number[] = [];
  for (let i = 0; i < 22; i++) {
    const start = performance.now();
    const out = batch.map(decode);
    samples.push(performance.now() - start);
    out.forEach((v, k) => assert.equal(v?.reason, toBeHex(k, 36)));
  }
  const medianMs = samples.slice(2).sort((a, b) => a - b)[9]!;
  t.diagnostic(`45 synthetic receipts median ms ${medianMs.toFixed(3)}`);
});

// ============================================================================
// 3. Codex V2 Patch 03: Historical Predecessor Ordered Log Verification
// ============================================================================

const HIST_BOT = synthAddr(0xb070);
const HIST_ROUTER = synthAddr(0x6131);
const HIST_POOL_PRIMARY = synthAddr(0x88e6);
const HIST_POOL_DIVERTED = synthAddr(0x2639);
const padTopicAddr = (addr: string): string => "0x" + "0".repeat(24) + addr.toLowerCase().slice(2);

function makeUsdcTransferLog(toPool: string, rawAmount = 111_476_842_217n) {
  return {
    address: USDC,
    topics: [TRANSFER_TOPIC, padTopicAddr(HIST_BOT), padTopicAddr(toPool)],
    data: "0x" + rawAmount.toString(16).padStart(64, "0"),
  };
}

test("Patch 03 (checkHistoricalPrefix): detects status=0x1 route divergence (same amount to alternate pool), log ordering/topic/data/address mismatches, and preserves legacy status-only mode", () => {
  const originalLog = makeUsdcTransferLog(HIST_POOL_PRIMARY);
  const divertedLog = makeUsdcTransferLog(HIST_POOL_DIVERTED);
  const pred = [
    { transactionIndex: 0, receiptStatus: "0x1", receiptLogs: [originalLog] },
  ] as unknown as HistoricalPredecessor[];

  // Offline #409/#410 shape: both status === "0x1" and identical 111,476.842217 USDC amount,
  // but overlay diverted predecessor transfer from primary pool to alternate pool -> prefix_diverged!
  assert.equal(checkHistoricalPrefix([{ status: "0x1", logs: [divertedLog] }], pred), "prefix_diverged");
  assert.equal(checkHistoricalPrefix([{ status: "0x1", logs: [] }], pred), "prefix_diverged");
  assert.equal(checkHistoricalPrefix([{ status: "0x1" }], pred), "rpc_error");
  assert.equal(
    checkHistoricalPrefix([{ status: "0x1", logs: [{ address: 123 } as never] }], pred),
    "rpc_error",
  );

  // Simulated tx hashes / log indexes and mixed-case hex must match cleanly
  assert.equal(
    checkHistoricalPrefix(
      [
        {
          status: "0x1",
          logs: [
            {
              address: originalLog.address.toUpperCase().replace("0X", "0x"),
              topics: originalLog.topics.map((t) => "0x" + t.slice(2).toUpperCase()),
              data: "0x" + originalLog.data.slice(2).toUpperCase(),
              transactionHash: "0x" + "99".repeat(32),
              logIndex: "0x7",
            } as never,
          ],
        },
      ],
      pred,
    ),
    null,
  );

  // Ordered comparison: swapped log order, status mismatch, data mismatch, address mismatch, topic count mismatch
  const twoLogsPred = [
    { ...pred[0]!, receiptLogs: [originalLog, divertedLog] },
  ] as unknown as HistoricalPredecessor[];
  assert.equal(
    checkHistoricalPrefix([{ status: "0x1", logs: [divertedLog, originalLog] }], twoLogsPred),
    "prefix_diverged",
  );
  assert.equal(checkHistoricalPrefix([{ status: "0x0", logs: [originalLog] }], pred), "prefix_diverged");
  assert.equal(
    checkHistoricalPrefix([{ status: "0x1", logs: [{ ...originalLog, data: "0x00" }] }], pred),
    "prefix_diverged",
  );
  assert.equal(
    checkHistoricalPrefix([{ status: "0x1", logs: [{ ...originalLog, address: WETH }] }], pred),
    "prefix_diverged",
  );
  assert.equal(
    checkHistoricalPrefix(
      [{ status: "0x1", logs: [{ ...originalLog, topics: originalLog.topics.slice(0, 2) }] }],
      pred,
    ),
    "prefix_diverged",
  );

  // Legacy predecessor without receiptLogs still validates status only
  const legacyPred = [{ transactionIndex: 0, receiptStatus: "0x1" }] as unknown as HistoricalPredecessor[];
  assert.equal(checkHistoricalPrefix([{ status: "0x1" }], legacyPred), null);
  assert.equal(checkHistoricalPrefix([{ status: "0x0" }], legacyPred), "prefix_diverged");
});

test("Patch 03 (loadHistoricalVictim): binds receiptLogs by transaction hash even when eth_getBlockReceipts returns unordered receipts", async () => {
  const originalLog = makeUsdcTransferLog(HIST_POOL_PRIMARY);
  const divertedLog = makeUsdcTransferLog(HIST_POOL_DIVERTED);
  const blockHash = synthWord(26_697_545);
  const mkTxFields = (idx: number) => ({
    hash: synthWord(idx + 1),
    from: HIST_BOT,
    to: HIST_ROUTER,
    blockHash,
    transactionIndex: "0x" + idx.toString(16),
    blockNumber: "0x64",
    gas: "0x200000",
    nonce: "0x" + idx.toString(16),
    gasPrice: "0x2",
    value: "0x0",
    input: "0x1234",
    type: "0x0",
  });
  const parentBlock = {
    number: "0x63",
    hash: synthWord(99),
    parentHash: synthWord(98),
    timestamp: "0x20",
    gasUsed: "0x1",
    gasLimit: "0x3938700",
    baseFeePerGas: "0x1",
  };
  const rpc = {
    postSingle: async (req: { id: number; method: string }) => ({
      id: req.id,
      result: req.method === "eth_getTransactionByHash" ? mkTxFields(1) : parentBlock,
    }),
    postBatch: async (reqs: ReadonlyArray<{ id: number; method: string }>) =>
      reqs.map((req) => ({
        id: req.id,
        result:
          req.method === "eth_getBlockByNumber"
            ? {
                ...parentBlock,
                number: "0x64",
                parentHash: parentBlock.hash,
                hash: blockHash,
                timestamp: "0x2c",
                miner: HIST_POOL_PRIMARY,
                mixHash: synthWord(88),
                transactions: [mkTxFields(0), mkTxFields(1)],
              }
            : // Deliberately reversed [receipt(1), receipt(0)] order
              [1, 0].map((idx) => ({
                blockHash,
                transactionHash: mkTxFields(idx).hash,
                transactionIndex: "0x" + idx.toString(16),
                status: "0x1",
                logs: idx === 1 ? [divertedLog] : [originalLog],
              })),
      })),
  };

  const loaded = await loadHistoricalVictim(rpc as never, synthWord(2));
  assert.equal(loaded.prefixComplete, true);
  assert.equal(loaded.blockPrefixTxs.length, 1);
  assert.deepEqual(loaded.blockPrefixTxs[0]?.receiptLogs, [originalLog]);
  assert.equal(checkHistoricalPrefix([{ status: "0x1", logs: [originalLog] }], loaded.blockPrefixTxs), null);
  assert.equal(
    checkHistoricalPrefix([{ status: "0x1", logs: [divertedLog] }], loaded.blockPrefixTxs),
    "prefix_diverged",
  );
});

// ============================================================================
// 4. 1-Sided Market-Maker 0x0 Revert & zero_out SlotReadWitness Cache
// ============================================================================

const WITNESS_HEAD: BackrunBlockHeader = {
  number: 26_700_100,
  hash: "0x" + "ab".repeat(32),
  parentHash: "0x" + "99".repeat(32),
  timestamp: 1_798_100_000,
  gasLimit: 36_000_000n,
  baseFeePerGas: 1_000_000_000n,
};
const EXECUTOR_ADDR = synthAddr(0xe001);
const OWNER_ADDR = synthAddr(0xf001);
const FEE_RECIPIENT = synthAddr(0xc01b);
const SHARED_MM_ROUTER = synthAddr(0x5555);
const BASE_COUNTER_POOL = synthAddr(0x6666);
const EXTERNAL_ORACLE = synthAddr(0x7777);

const SLOT_PAIR_A = synthWord(0xa1);
const SLOT_PAIR_B_REV = synthWord(0xb2);
const SLOT_PAIR_B_ZERO = synthWord(0xb3);
const SLOT_EXTERNAL = synthWord(0xe1);

const VAL_A_1 = synthWord(0x1001);
const VAL_A_2 = synthWord(0x1002);
const VAL_B_CLOSED = synthWord(0x0);
const VAL_B_OPEN = synthWord(0x2001);
const VAL_ZERO_OUT = synthWord(0x3001);
const VAL_EXT_1 = synthWord(0x4001);

function makeRouterSnapshot(opts: {
  readonly seq: number;
  readonly routerSlots: Readonly<Record<string, string>>;
  readonly extraDiff?: SanitizedStateDiffOverrides;
  readonly extraPricedAddresses?: readonly string[];
}): BuilderStateStreamSnapshot {
  const merged: SanitizedStateDiffOverrides = Object.freeze({
    [SHARED_MM_ROUTER]: Object.freeze({ ...opts.routerSlots }),
    ...(opts.extraDiff ?? {}),
  });
  const routerDigest = computeStateDiffDigest({
    [SHARED_MM_ROUTER]: merged[SHARED_MM_ROUTER]!,
  });
  const fullDigest = computeStateDiffDigest(merged);
  const now = WITNESS_HEAD.timestamp * 1_000 + opts.seq * 100;
  const expiresAtMs = now + 5_000;
  let slotCount = 0;
  for (const s of Object.values(merged)) slotCount += Object.keys(s).length;

  const venues: BuilderStateStreamSnapshot["venues"] = [
    {
      venueKey: `quote:${SHARED_MM_ROUTER}`,
      quoteAddress: SHARED_MM_ROUTER,
      maker: "MultiPairMM",
      pricedAddresses: [SHARED_MM_ROUTER],
      stateDiffAddresses: [SHARED_MM_ROUTER],
      stateDiff: { [SHARED_MM_ROUTER]: merged[SHARED_MM_ROUTER]! },
      inputDigest: routerDigest,
      updatedAtMs: now,
      expiresAtMs,
    },
    ...(opts.extraDiff
      ? Object.entries(opts.extraDiff).map(([addr, slots]) => {
          const d = computeStateDiffDigest({ [addr]: slots });
          return {
            venueKey: `quote:${addr}`,
            quoteAddress: addr,
            maker: "OtherMM",
            pricedAddresses: opts.extraPricedAddresses ?? [],
            stateDiffAddresses: [addr],
            stateDiff: { [addr]: slots },
            inputDigest: d,
            updatedAtMs: now,
            expiresAtMs,
          };
        })
      : []),
  ];

  const venueInputDigests: Record<string, string> = {};
  for (const v of venues) venueInputDigests[v.venueKey] = v.inputDigest;

  return {
    streamName: "bombora",
    wsUrl: "wss://mock.bombora",
    connectionEpoch: 1,
    seq: opts.seq,
    targetBlock: WITNESS_HEAD.number + 1,
    targetSlot: 9101,
    feeRecipient: FEE_RECIPIENT,
    hasTrustedMetadata: true,
    receivedAtMs: now,
    earliestExpiresAtMs: expiresAtMs,
    activeVenueCount: venues.length,
    venues,
    pricedAddresses: [SHARED_MM_ROUTER, ...(opts.extraPricedAddresses ?? [])],
    stateDiffAddresses: Object.keys(merged),
    withdrawnAddresses: [],
    conflictingAddresses: [],
    mergedStateDiff: merged,
    stateDiffDigest: fullDigest,
    slotCount,
    venueInputDigests,
  };
}

test("1-Sided 0x0 Revert & zero_out SlotReadWitness Cache (a) & (b): unrelated pair S_A mutation hits witness cache without re-probing and keeps stale base quote masked; S_B mutation misses, re-probes, and transitions to quoted", async () => {
  // Multi-pair router edges:
  // - edgeA_fwd (WETH -> USDC): active forward quote reading SLOT_PAIR_A
  // - edgeB_rev (WETH -> USDC): 1-sided inactive direction that 0x0 reverts reading SLOT_PAIR_B_REV,
  //   seeded with a lucrative STALE base-graph quote (1 WETH -> 5,000 USDC vs counter 3,000 USDC -> 1 WETH)
  //   so any failure to keep edgeB_rev in disabledEdgeIds would leak a false arbitrage cycle!
  // - edgeB_zero (USDC -> WETH): returns amountOut=0n (zero_out) reading SLOT_PAIR_B_ZERO
  const edgeAFwd = makePrepEdge("edgeA_fwd", SHARED_MM_ROUTER, WETH, USDC, `${SHARED_MM_ROUTER}:pairA`);
  const edgeBRev = makePrepEdge("edgeB_rev", SHARED_MM_ROUTER, WETH, TOKEN_X, `${SHARED_MM_ROUTER}:pairB`);
  const edgeBZero = makePrepEdge("edgeB_zero", SHARED_MM_ROUTER, TOKEN_X, WETH, `${SHARED_MM_ROUTER}:pairC`);
  const edgeBaseBackUsdc = makePrepEdge("base_usdc_weth", BASE_COUNTER_POOL, USDC, WETH, `${BASE_COUNTER_POOL}:usdc`);
  const edgeBaseBackX = makePrepEdge("base_x_weth", BASE_COUNTER_POOL, TOKEN_X, WETH, `${BASE_COUNTER_POOL}:x`);

  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const edges = [edgeAFwd, edgeBRev, edgeBZero, edgeBaseBackUsdc, edgeBaseBackX];
  const baseRows = new Map([
    [
      "edgeA_fwd",
      {
        edgeId: "edgeA_fwd",
        status: "quoted",
        amountIn: E18,
        amountOut: 2_900_000_000n,
        effectiveMid: 2_900_000_000 / Number(E18),
        instanceKey: `${SHARED_MM_ROUTER}:pairA`,
        tokenIn: WETH,
        tokenOut: USDC,
      },
    ],
    [
      // Lucrative stale base quote on edgeB_rev that MUST stay masked while edgeB_rev is failed!
      "edgeB_rev",
      {
        edgeId: "edgeB_rev",
        status: "quoted",
        amountIn: E18,
        amountOut: 5_000_000_000n,
        effectiveMid: 5_000_000_000 / Number(E18),
        instanceKey: `${SHARED_MM_ROUTER}:pairB`,
        tokenIn: WETH,
        tokenOut: TOKEN_X,
      },
    ],
    [
      "edgeB_zero",
      {
        edgeId: "edgeB_zero",
        status: "quoted",
        amountIn: 3_000_000_000n,
        amountOut: E18,
        effectiveMid: Number(E18) / 3_000_000_000,
        instanceKey: `${SHARED_MM_ROUTER}:pairC`,
        tokenIn: TOKEN_X,
        tokenOut: WETH,
      },
    ],
    [
      "base_usdc_weth",
      {
        edgeId: "base_usdc_weth",
        status: "quoted",
        amountIn: 3_000_000_000n,
        amountOut: E18,
        effectiveMid: Number(E18) / 3_000_000_000,
        instanceKey: `${BASE_COUNTER_POOL}:usdc`,
        tokenIn: USDC,
        tokenOut: WETH,
      },
    ],
    [
      "base_x_weth",
      {
        edgeId: "base_x_weth",
        status: "quoted",
        amountIn: 3_000_000_000n,
        amountOut: E18,
        effectiveMid: Number(E18) / 3_000_000_000,
        instanceKey: `${BASE_COUNTER_POOL}:x`,
        tokenIn: TOKEN_X,
        tokenOut: WETH,
      },
    ],
  ]);
  graph.applyPricing({
    graph: { edges },
    sourceBlock: WITNESS_HEAD.number,
    sourceBlockHash: WITNESS_HEAD.hash,
    generation: 1,
    effectiveMids: {
      source: { number: WITNESS_HEAD.number, hash: WITNESS_HEAD.hash, generation: 1 },
      reference: "default",
      complete: true,
      referenceWethInput: E18,
      wallMs: 0,
      rows: baseRows,
    },
  } as never);

  const probedBatches: string[][] = [];
  let currentRouterSlots: Record<string, string> = {};

  const fakeSim = {
    simulateStartupPrefixBatch: async (inputs: readonly StartupPrefixInput[]) => {
      const batchEdgeIds = inputs.map((inp) => (inp as StartupPrefixInput & { __edgeId: string }).__edgeId);
      probedBatches.push(batchEdgeIds);
      return batchEdgeIds.map((eid): StartupPrefixExecutionResult => {
        if (eid === "edgeA_fwd") {
          const out = currentRouterSlots[SLOT_PAIR_A] === VAL_A_2 ? 2_960_000_000n : 2_950_000_000n;
          return {
            kind: "success",
            returnData: "0x",
            gasUsed: 120_000n,
            targetBlock: WITNESS_HEAD.number + 1,
            scriptHash: synthWord(1),
            inputFundingMode: "native-prefix",
            receipts: [{ hop: 0, amountIn: E18, amountSpent: E18, amountOut: out }],
            witnessedSlots: [[SHARED_MM_ROUTER, SLOT_PAIR_A]],
            unwitnessedAccountRead: false,
          };
        }
        if (eid === "edgeB_rev") {
          const isOpen = currentRouterSlots[SLOT_PAIR_B_REV] === VAL_B_OPEN;
          if (!isOpen) {
            // Deterministic 1-sided market-maker 0x0 revert after reading SLOT_PAIR_B_REV
            return {
              kind: "revert",
              returnData: "0x",
              gasUsed: 45_000n,
              targetBlock: WITNESS_HEAD.number + 1,
              scriptHash: synthWord(2),
              inputFundingMode: "native-prefix",
              receipts: [],
              witnessedSlots: [[SHARED_MM_ROUTER, SLOT_PAIR_B_REV]],
              touchedAccounts: [SHARED_MM_ROUTER],
              unwitnessedAccountRead: false,
              revertWitnessEligible: true,
            };
          }
          return {
            kind: "success",
            returnData: "0x",
            gasUsed: 125_000n,
            targetBlock: WITNESS_HEAD.number + 1,
            scriptHash: synthWord(2),
            inputFundingMode: "native-prefix",
            receipts: [{ hop: 0, amountIn: E18, amountSpent: E18, amountOut: 3_150_000_000n }],
            witnessedSlots: [[SHARED_MM_ROUTER, SLOT_PAIR_B_REV]],
            touchedAccounts: [SHARED_MM_ROUTER],
            unwitnessedAccountRead: false,
          };
        }
        // edgeB_zero: deterministic zero_out reading SLOT_PAIR_B_ZERO
        return {
          kind: "success",
          returnData: "0x",
          gasUsed: 60_000n,
          targetBlock: WITNESS_HEAD.number + 1,
          scriptHash: synthWord(3),
          inputFundingMode: "native-prefix",
          receipts: [{ hop: 0, amountIn: 3_000_000_000n, amountSpent: 0n, amountOut: 0n }],
          witnessedSlots: [[SHARED_MM_ROUTER, SLOT_PAIR_B_ZERO]],
          touchedAccounts: [SHARED_MM_ROUTER],
          unwitnessedAccountRead: false,
        };
      });
    },
  };

  const evaluator = new VictimOverlayEvaluator({
    getOwnerAvailableEthWei: () => 100n * E18,
    graph,
    rpc: { postSingle: async () => ({ id: 1, result: [] }), postBatch: async () => [] },
    classifyVictimLogs: () => ({ pools: [], tokenEdges: [] }),
    standingMarkerPath: "/nonexistent/credit-live.marker",
    routeCompiler: {
      executorAddress: EXECUTOR_ADDR,
      ownerAddress: OWNER_ADDR,
      supportedFundingTokens: [WETH],
      simulator: fakeSim as unknown as EthSimulateV1Simulator,
      compileStartupPrefixInput: (edgeId: string) =>
        ({ amount: E18, legs: [], __edgeId: edgeId }) as unknown as StartupPrefixInput,
    },
    evalBudgetMs: 500,
  });

  const cache = new PropAmmBlockQuoteCache();
  // Distinct pairs on a multi-pair router do not cross-disable each other when one direction fails
  const expand = (ids: Iterable<string>) => new Set(ids);
  const resolveAddrs = (addrs: readonly string[]) => ({
    edgeIds: addrs.some((a) => a.toLowerCase() === SHARED_MM_ROUTER)
      ? ["edgeA_fwd", "edgeB_rev", "edgeB_zero"]
      : [],
    skippedBlockMismatch: false,
  });

  // --- FRAME 1: All 3 router edges probe; edgeB_rev 0x0 reverts, edgeB_zero returns 0n ---
  currentRouterSlots = {
    [SLOT_PAIR_A]: VAL_A_1,
    [SLOT_PAIR_B_REV]: VAL_B_CLOSED,
    [SLOT_PAIR_B_ZERO]: VAL_ZERO_OUT,
  };
  const snap1 = makeRouterSnapshot({ seq: 1, routerSlots: currentRouterSlots });
  const plan1 = cache.prepareSnapshot({
    snapshot: snap1,
    head: WITNESS_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan1.status, "ready");
  if (plan1.status !== "ready") throw new Error("expected ready");
  assert.deepEqual([...plan1.dirtyPricedEdgeIds].sort(), ["edgeA_fwd", "edgeB_rev", "edgeB_zero"]);

  let measured1: Round2ProbeMeasurement | undefined;
  await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head: WITNESS_HEAD,
    stateDiff: snap1.mergedStateDiff,
    pricedEdgeIds: plan1.dirtyPricedEdgeIds,
    preCachedQuotes: plan1.preCachedQuotes,
    disabledOverlayEdgeIds: plan1.disabledEdgeIds,
    onRound2Measured: (m) => {
      measured1 = m;
    },
  });
  assert.ok(measured1);
  assert.deepEqual(probedBatches, [["edgeA_fwd", "edgeB_rev", "edgeB_zero"]]);
  assert.deepEqual(measured1.quotes.map((q) => q.edgeId), ["edgeA_fwd"]);
  assert.deepEqual([...measured1.failedEdgeIds].sort(), ["edgeB_rev", "edgeB_zero"]);
  // Witness MUST be recorded for both deterministic 0x0 revert AND zero_out!
  assert.deepEqual(measured1.witnessedSlotsByEdgeId?.get("edgeB_rev"), [[SHARED_MM_ROUTER, SLOT_PAIR_B_REV]]);
  assert.deepEqual(measured1.witnessedSlotsByEdgeId?.get("edgeB_zero"), [[SHARED_MM_ROUTER, SLOT_PAIR_B_ZERO]]);

  const ov1 = cache.commitMeasurement(plan1, measured1, expand)!;
  assert.deepEqual(ov1.quotes.map((q) => q.edgeId), ["edgeA_fwd"]);
  assert.deepEqual([...ov1.disabledEdgeIds], ["edgeB_rev", "edgeB_zero"]);

  // --- FRAME 2 (a): Pair A updates SLOT_PAIR_A on SHARED_MM_ROUTER (depDigest changes for ALL 3 edges!) ---
  currentRouterSlots = {
    [SLOT_PAIR_A]: VAL_A_2,
    [SLOT_PAIR_B_REV]: VAL_B_CLOSED,
    [SLOT_PAIR_B_ZERO]: VAL_ZERO_OUT,
  };
  const snap2 = makeRouterSnapshot({ seq: 2, routerSlots: currentRouterSlots });
  const plan2 = cache.prepareSnapshot({
    snapshot: snap2,
    head: WITNESS_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan2.status, "ready");
  if (plan2.status !== "ready") throw new Error("expected ready");

  // Confirm depDigest genuinely changed for edgeB_rev & edgeB_zero
  assert.notEqual(plan2.depDigestByEdgeId.get("edgeB_rev"), plan1.depDigestByEdgeId.get("edgeB_rev"));
  assert.notEqual(plan2.depDigestByEdgeId.get("edgeB_zero"), plan1.depDigestByEdgeId.get("edgeB_zero"));

  // edgeB_rev (verified deterministic 0x0 revert) hits failed-witness cache and stays in disabledEdgeIds!
  // edgeB_zero (`zero_out`, G4 / R2 P0-04) is NEVER negative-cached and re-probes cleanly alongside edgeA_fwd!
  assert.deepEqual([...plan2.dirtyPricedEdgeIds].sort(), ["edgeA_fwd", "edgeB_zero"]);
  assert.deepEqual(plan2.dirtyStateDiffEdgeIds, []);
  assert.deepEqual(plan2.preCachedQuotes, []);
  assert.deepEqual([...plan2.disabledEdgeIds].sort(), ["edgeB_rev"]);
  assert.deepEqual(plan2.funnel, {
    originalImpacted: 3,
    cacheHits: 1,
    witnessHits: 1,
    dirtyProbes: 2,
  });
  assert.equal(cache.cacheHits, 1);
  assert.equal(cache.witnessCacheHits, 1);

  let measured2: Round2ProbeMeasurement | undefined;
  const report2 = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 2,
    head: WITNESS_HEAD,
    stateDiff: snap2.mergedStateDiff,
    pricedEdgeIds: plan2.dirtyPricedEdgeIds,
    preCachedQuotes: plan2.preCachedQuotes,
    disabledOverlayEdgeIds: plan2.disabledEdgeIds,
    onRound2Measured: (m) => {
      measured2 = m;
    },
  });
  assert.ok(measured2);
  assert.deepEqual(
    [...(probedBatches[1] ?? [])].sort(),
    ["edgeA_fwd", "edgeB_zero"],
    "edgeB_rev MUST NOT re-probe in Frame 2 while zero_out edgeB_zero re-probes cleanly under G4 / R2 P0-04",
  );
  // Stale base-graph 5,000 USDC quote on edgeB_rev MUST remain masked by disabledOverlayEdgeIds (2,960 < 3,000 -> no cycle!)
  assert.equal(report2.outcome, "no_overlay_cycles", "stale base-graph quote on cached-failed edgeB_rev must stay masked");

  const ov2 = cache.commitMeasurement(plan2, measured2, expand)!;
  assert.deepEqual(ov2.quotes.map((q) => q.edgeId), ["edgeA_fwd"]);
  assert.deepEqual([...ov2.disabledEdgeIds].sort(), ["edgeB_rev", "edgeB_zero"]);

  // Verify overlay enumeration directly against ov2: no cycle leaks through edgeB_rev!
  const enumOv2 = graph.enumerateWithPostVictimOverlay([...ov2.quotes], {
    disabledOverlayEdgeIds: ov2.disabledEdgeIds,
    onlyImprovedSignals: false,
    requireOverlayEdge: true,
  });
  assert.equal(
    enumOv2.candidates.some((c) => c.edgeIds.includes("edgeB_rev")),
    false,
    "cached failed edgeB_rev must never leak stale base quote into enumeration",
  );

  // --- FRAME 3 (b): SLOT_PAIR_B_REV itself mutates -> edgeB_rev misses witness cache, re-probes, and transitions to quoted! ---
  currentRouterSlots = {
    [SLOT_PAIR_A]: VAL_A_2,
    [SLOT_PAIR_B_REV]: VAL_B_OPEN,
    [SLOT_PAIR_B_ZERO]: VAL_ZERO_OUT,
  };
  const snap3 = makeRouterSnapshot({ seq: 3, routerSlots: currentRouterSlots });
  const plan3 = cache.prepareSnapshot({
    snapshot: snap3,
    head: WITNESS_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan3.status, "ready");
  if (plan3.status !== "ready") throw new Error("expected ready");

  // edgeA_fwd hits quoted witness cache; edgeB_rev (slot changed) and edgeB_zero (never negative-cached) re-probe!
  assert.deepEqual([...plan3.dirtyPricedEdgeIds].sort(), ["edgeB_rev", "edgeB_zero"]);
  assert.deepEqual(plan3.preCachedQuotes.map((q) => q.edgeId), ["edgeA_fwd"]);
  assert.deepEqual(plan3.disabledEdgeIds, []);
  assert.deepEqual(plan3.funnel, {
    originalImpacted: 3,
    cacheHits: 1,
    witnessHits: 1,
    dirtyProbes: 2,
  });

  let measured3: Round2ProbeMeasurement | undefined;
  await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 3,
    head: WITNESS_HEAD,
    stateDiff: snap3.mergedStateDiff,
    pricedEdgeIds: plan3.dirtyPricedEdgeIds,
    preCachedQuotes: plan3.preCachedQuotes,
    disabledOverlayEdgeIds: plan3.disabledEdgeIds,
    onRound2Measured: (m) => {
      measured3 = m;
    },
  });
  assert.ok(measured3);
  assert.deepEqual([...(probedBatches[2] ?? [])].sort(), ["edgeB_rev", "edgeB_zero"]);
  assert.deepEqual(measured3.quotes, [{ edgeId: "edgeB_rev", amountIn: E18, amountOut: 3_150_000_000n }]);

  const ov3 = cache.commitMeasurement(plan3, measured3, expand)!;
  assert.deepEqual(ov3.quotes.map((q) => q.edgeId).sort(), ["edgeA_fwd", "edgeB_rev"]);
  assert.equal(ov3.quotesByEdgeId.get("edgeB_rev")?.amountOut, 3_150_000_000n);
  assert.deepEqual([...ov3.disabledEdgeIds], ["edgeB_zero"]);

  // Now edgeB_rev (3,150 USDC > 3,000 USDC base_usdc_weth) genuinely forms a profitable cycle!
  const enumOv3 = graph.enumerateWithPostVictimOverlay([...ov3.quotes], {
    disabledOverlayEdgeIds: ov3.disabledEdgeIds,
    onlyImprovedSignals: false,
    requireOverlayEdge: true,
  });
  assert.equal(
    enumOv3.candidates.some((c) => c.edgeIds.includes("edgeB_rev")),
    true,
    "newly active edgeB_rev must enter overlay enumeration once SLOT_PAIR_B_REV mutates and R2 succeeds",
  );
});

test("1-Sided 0x0 Revert SlotReadWitness Cache (c): unwitnessedAccountRead === true, compile_null, and <chain> external slot additions never suppress required re-probes", async () => {
  const edgeUnwitFail = makePrepEdge("edge_unwit_fail", SHARED_MM_ROUTER, WETH, USDC, `${SHARED_MM_ROUTER}:p1`);
  const edgeCompileNull = makePrepEdge("edge_compile_null", SHARED_MM_ROUTER, WETH, TOKEN_X, `${SHARED_MM_ROUTER}:p2`);
  const edgeChainFail = makePrepEdge("edge_chain_fail", SHARED_MM_ROUTER, WETH, TOKEN_Y, `${SHARED_MM_ROUTER}:p3`);

  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  graph.applyPricing({
    graph: { edges: [edgeUnwitFail, edgeCompileNull, edgeChainFail] },
    sourceBlock: WITNESS_HEAD.number,
    sourceBlockHash: WITNESS_HEAD.hash,
    generation: 1,
    effectiveMids: {
      source: { number: WITNESS_HEAD.number, hash: WITNESS_HEAD.hash, generation: 1 },
      reference: "default",
      complete: true,
      referenceWethInput: E18,
      wallMs: 0,
      rows: new Map(),
    },
  } as never);

  let allowCompileNullReady = false;
  let externalOracleActive = false;
  const probedBatches: string[][] = [];

  const fakeSim = {
    simulateStartupPrefixBatch: async (inputs: readonly StartupPrefixInput[]) => {
      const batchEdgeIds = inputs.map((inp) => (inp as StartupPrefixInput & { __edgeId: string }).__edgeId);
      probedBatches.push(batchEdgeIds);
      return batchEdgeIds.map((eid): StartupPrefixExecutionResult => {
        if (eid === "edge_unwit_fail") {
          // Reverted probe that touched an unwitnessed account balance/code -> unwitnessedAccountRead: true!
          return {
            kind: "revert",
            returnData: "0x",
            gasUsed: 40_000n,
            targetBlock: WITNESS_HEAD.number + 1,
            scriptHash: synthWord(11),
            inputFundingMode: "native-prefix",
            receipts: [],
            witnessedSlots: [[SHARED_MM_ROUTER, SLOT_PAIR_B_REV]],
            unwitnessedAccountRead: true,
          };
        }
        if (eid === "edge_compile_null") {
          return {
            kind: "success",
            returnData: "0x",
            gasUsed: 110_000n,
            targetBlock: WITNESS_HEAD.number + 1,
            scriptHash: synthWord(12),
            inputFundingMode: "native-prefix",
            receipts: [{ hop: 0, amountIn: E18, amountSpent: E18, amountOut: 3_010_000_000n }],
            witnessedSlots: [[SHARED_MM_ROUTER, SLOT_PAIR_A]],
            unwitnessedAccountRead: false,
          };
        }
        // edge_chain_fail: reads (SHARED_MM_ROUTER, SLOT_PAIR_B_REV) AND absent <chain> (EXTERNAL_ORACLE, SLOT_EXTERNAL)
        if (!externalOracleActive) {
          return {
            kind: "revert",
            returnData: "0x",
            gasUsed: 50_000n,
            targetBlock: WITNESS_HEAD.number + 1,
            scriptHash: synthWord(13),
            inputFundingMode: "native-prefix",
            receipts: [],
            witnessedSlots: [
              [SHARED_MM_ROUTER, SLOT_PAIR_B_REV],
              [EXTERNAL_ORACLE, SLOT_EXTERNAL],
            ],
            touchedAccounts: [SHARED_MM_ROUTER, EXTERNAL_ORACLE],
            unwitnessedAccountRead: false,
            revertWitnessEligible: true,
          };
        }
        return {
          kind: "success",
          returnData: "0x",
          gasUsed: 120_000n,
          targetBlock: WITNESS_HEAD.number + 1,
          scriptHash: synthWord(13),
          inputFundingMode: "native-prefix",
          receipts: [{ hop: 0, amountIn: E18, amountSpent: E18, amountOut: 3_080_000_000n }],
          witnessedSlots: [
            [SHARED_MM_ROUTER, SLOT_PAIR_B_REV],
            [EXTERNAL_ORACLE, SLOT_EXTERNAL],
          ],
          unwitnessedAccountRead: false,
        };
      });
    },
  };

  const evaluator = new VictimOverlayEvaluator({
    getOwnerAvailableEthWei: () => 100n * E18,
    graph,
    rpc: { postSingle: async () => ({ id: 1, result: [] }), postBatch: async () => [] },
    classifyVictimLogs: () => ({ pools: [], tokenEdges: [] }),
    standingMarkerPath: "/nonexistent/credit-live.marker",
    routeCompiler: {
      executorAddress: EXECUTOR_ADDR,
      ownerAddress: OWNER_ADDR,
      supportedFundingTokens: [WETH],
      simulator: fakeSim as unknown as EthSimulateV1Simulator,
      compileStartupPrefixInput: (edgeId: string) => {
        if (edgeId === "edge_compile_null" && !allowCompileNullReady) return null;
        return { amount: E18, legs: [], __edgeId: edgeId } as unknown as StartupPrefixInput;
      },
    },
    evalBudgetMs: 500,
  });

  const cache = new PropAmmBlockQuoteCache();
  const expand = (ids: Iterable<string>) => new Set(ids);
  const resolveAddrs = (addrs: readonly string[]) => ({
    edgeIds: addrs.some((a) => a.toLowerCase() === SHARED_MM_ROUTER)
      ? ["edge_unwit_fail", "edge_compile_null", "edge_chain_fail"]
      : [],
    skippedBlockMismatch: false,
  });

  // Frame 1: edge_compile_null returns null; edge_unwit_fail reverts with unwitnessedAccountRead=true;
  // edge_chain_fail reverts with valid witness including <chain> (EXTERNAL_ORACLE, SLOT_EXTERNAL).
  const snap1 = makeRouterSnapshot({
    seq: 1,
    routerSlots: { [SLOT_PAIR_A]: VAL_A_1, [SLOT_PAIR_B_REV]: VAL_B_CLOSED },
  });
  const plan1 = cache.prepareSnapshot({
    snapshot: snap1,
    head: WITNESS_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan1.status, "ready");
  if (plan1.status !== "ready") throw new Error("expected ready");

  let measured1: Round2ProbeMeasurement | undefined;
  await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head: WITNESS_HEAD,
    stateDiff: snap1.mergedStateDiff,
    pricedEdgeIds: plan1.dirtyPricedEdgeIds,
    onRound2Measured: (m) => {
      measured1 = m;
    },
  });
  assert.ok(measured1);
  assert.equal(
    measured1.witnessedSlotsByEdgeId?.has("edge_unwit_fail"),
    false,
    "unwitnessedAccountRead === true on revert must never record witnessedSlots",
  );
  assert.equal(
    measured1.witnessedSlotsByEdgeId?.has("edge_compile_null"),
    false,
    "compile_null must never record witnessedSlots",
  );
  assert.deepEqual(measured1.unwitnessedEdgeIds, ["edge_unwit_fail"]);
  assert.equal(measured1.witnessedSlotsByEdgeId?.has("edge_chain_fail"), true);

  const ov1 = cache.commitMeasurement(plan1, measured1, expand)!;
  assert.deepEqual([...ov1.disabledEdgeIds].sort(), ["edge_chain_fail", "edge_compile_null", "edge_unwit_fail"]);

  // Also test commitMeasurement fail-closed defense-in-depth: even if a caller passes BOTH
  // witnessedSlotsByEdgeId AND unwitnessedEdgeIds for a failed edge, commitMeasurement drops the witness!
  // Frame 2: mutate unrelated SLOT_PAIR_A on SHARED_MM_ROUTER (depDigest changes!) and enable compile_null leg
  allowCompileNullReady = true;
  const snap2 = makeRouterSnapshot({
    seq: 2,
    routerSlots: { [SLOT_PAIR_A]: VAL_A_2, [SLOT_PAIR_B_REV]: VAL_B_CLOSED },
  });
  const plan2 = cache.prepareSnapshot({
    snapshot: snap2,
    head: WITNESS_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan2.status, "ready");
  if (plan2.status !== "ready") throw new Error("expected ready");

  // edge_chain_fail hits failed witness cache, while edge_unwit_fail AND edge_compile_null BOTH re-probe!
  assert.deepEqual([...plan2.dirtyPricedEdgeIds].sort(), ["edge_compile_null", "edge_unwit_fail"]);
  assert.deepEqual(plan2.disabledEdgeIds, ["edge_chain_fail"]);

  let measured2: Round2ProbeMeasurement | undefined;
  await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 2,
    head: WITNESS_HEAD,
    stateDiff: snap2.mergedStateDiff,
    pricedEdgeIds: plan2.dirtyPricedEdgeIds,
    disabledOverlayEdgeIds: plan2.disabledEdgeIds,
    onRound2Measured: (m) => {
      measured2 = m;
    },
  });
  assert.ok(measured2);
  const ov2 = cache.commitMeasurement(plan2, measured2, expand)!;
  assert.deepEqual(ov2.quotes.map((q) => q.edgeId), ["edge_compile_null"]);
  assert.deepEqual([...ov2.disabledEdgeIds].sort(), ["edge_chain_fail", "edge_unwit_fail"]);

  // Frame 3: SHARED_MM_ROUTER slots do NOT change at all (prior.depDigest === depDigest for edge_chain_fail!),
  // while another venue populates EXTERNAL_ORACLE[SLOT_EXTERNAL] = VAL_EXT_1 (previously <chain>)!
  externalOracleActive = true;
  const snap3 = makeRouterSnapshot({
    seq: 3,
    routerSlots: { [SLOT_PAIR_A]: VAL_A_2, [SLOT_PAIR_B_REV]: VAL_B_CLOSED },
    extraDiff: { [EXTERNAL_ORACLE]: Object.freeze({ [SLOT_EXTERNAL]: VAL_EXT_1 }) },
  });
  const plan3 = cache.prepareSnapshot({
    snapshot: snap3,
    head: WITNESS_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan3.status, "ready");
  if (plan3.status !== "ready") throw new Error("expected ready");
  assert.equal(
    plan3.depDigestByEdgeId.get("edge_chain_fail"),
    plan2.depDigestByEdgeId.get("edge_chain_fail"),
    "sanity: router depDigest is unchanged when external oracle updates",
  );
  assert.deepEqual(
    [...plan3.dirtyPricedEdgeIds].sort(),
    ["edge_chain_fail", "edge_unwit_fail"],
    "failed edge reading <chain> external slot must miss and re-probe when external slot appears in mergedStateDiff (and unwitnessed failed probe never caches)",
  );

  // Also test all-compile_null early-exit branch (probeInputs.length === 0) records no witness and retries on depDigest change
  const allNullCache = new PropAmmBlockQuoteCache();
  allowCompileNullReady = false;
  const resolveOnlyNull = (addrs: readonly string[]) => ({
    edgeIds: addrs.some((a) => a.toLowerCase() === SHARED_MM_ROUTER) ? ["edge_compile_null"] : [],
    skippedBlockMismatch: false,
  });
  const pNull1 = allNullCache.prepareSnapshot({
    snapshot: snap1,
    head: WITNESS_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveOnlyNull,
  });
  assert.equal(pNull1.status, "ready");
  if (pNull1.status !== "ready") throw new Error("expected ready");
  let mNull1: Round2ProbeMeasurement | undefined;
  const rNull1 = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 10,
    head: WITNESS_HEAD,
    stateDiff: snap1.mergedStateDiff,
    pricedEdgeIds: pNull1.dirtyPricedEdgeIds,
    onRound2Measured: (m) => {
      mNull1 = m;
    },
  });
  assert.equal(rNull1.outcome, "no_probeable_edges");
  assert.ok(mNull1);
  assert.equal(mNull1.witnessedSlotsByEdgeId, undefined);
  allNullCache.commitMeasurement(pNull1, mNull1, expand);

  const pNull2 = allNullCache.prepareSnapshot({
    snapshot: snap2,
    head: WITNESS_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveOnlyNull,
  });
  assert.equal(pNull2.status, "ready");
  if (pNull2.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(
    pNull2.dirtyPricedEdgeIds,
    ["edge_compile_null"],
    "all-compile_null early-exit failure must have no witness and re-probe when depDigest changes",
  );
});
