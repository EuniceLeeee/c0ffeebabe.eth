import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ethers, hexlify } from "ethers";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import { BackrunOverlayGraph, type NativeJointGraphSession } from "../backrun/backrun-overlay-graph.js";
import type { BackrunBlockHeader } from "../backrun/types.js";
import {
  VictimOverlayEvaluator,
  type BackrunEvaluationReport,
  type Round2ProbeMeasurement,
} from "../backrun/victim-evaluator.js";
import { createExecutionCore } from "../execution/execution-core.js";
import {
  DEFAULT_BUILDER_STATE_STREAM_URL,
  type BuilderStateStreamSnapshot,
} from "../orderflow/builder-state-stream-source.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import { createBackrunVictimRuntime } from "../runtime/backrun-victim-runtime.js";
import { DEFAULT_STATE_STREAM_COARSE_GRID_WETH } from "../runtime/builder-state-stream-trigger.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import {
  createNativeStateStreamRuntime,
  loadNativeMdbxRevmEngineCtor,
  type MdbxDirtyEdgeBatchResult,
  type MdbxDirtyEdgeProbeInput,
  type RustRevmStateBridge,
} from "../simulator/rust-revm-state-bridge.js";
import type { StateStreamRuntimeConfigV15 } from "../simulator/state-stream-contracts.js";
import { STARTUP_BATCH_ITEM_GAS_CAP } from "../simulator/startup-prefix-batch-probe.js";
import { compileStartupPrefix, type StartupPrefixInput } from "../simulator/startup-prefix-program.js";
import { computeStateDiffDigest, type SanitizedStateDiffOverrides } from "../simulator/state-diff-override.js";

const E18 = 10n ** 18n;
const EXECUTOR = "0xfF09D458a414F624Ad2B9D6277e8b5f0AcB0d4aB".toLowerCase();
const OWNER = "0x1111111111111111111111111111111111111111";
const TOKEN_A = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

// Shared feeders modeled on real mainnet PropAMM shared storage contracts
const FEEDER_DA7A = "0xda7afeed00000000000000000000000000000001";
const FEEDER_E844 = "0xe844701900000000000000000000000000000002";
const POOL_A = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
const POOL_B = "0x00000003f1ec2379e79f58e12ec6c4f51ee92250";
const ADDR_B = "0x000000000000000000000000000000000000b00b";

const SLOT_A = "0x" + "01".repeat(32);
const SLOT_B = "0x" + "02".repeat(32);
const SLOT_C = "0x" + "03".repeat(32);
const SLOT_D = "0x" + "04".repeat(32);
const ZERO_WORD = "0x" + "00".repeat(32);
const VAL_1 = "0x" + "11".repeat(32);
const VAL_2 = "0x" + "22".repeat(32);
const VAL_3 = "0x" + "33".repeat(32);
const VAL_B1 = "0x" + "b1".repeat(32);
const VAL_B2 = "0x" + "b2".repeat(32);

const FEE_RECIPIENT_A = "0x85c2e985a4fb5c3ff25ee27ee424abd851e4cb33";
const FEE_RECIPIENT_B = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";

const BASE_HEAD: BackrunBlockHeader = {
  number: 22_000_100,
  hash: "0x" + "aa".repeat(32),
  parentHash: "0x" + "99".repeat(32),
  timestamp: 1_797_217_500,
  gasLimit: 36_000_000n,
  baseFeePerGas: 1_000_000_000n,
};

function createStubNativeGraphSession(): NativeJointGraphSession {
  return {
    resetAndEnumerate: () => ({ cycles: 0 }),
    updateAndEnumerate: () => ({ cycles: 0 }),
    enumerateWithOverlay: () => ({ cycles: 0 }),
  };
}

function makeManualSnapshot(opts: {
  readonly seq: number;
  readonly mergedStateDiff: SanitizedStateDiffOverrides;
  readonly venues: BuilderStateStreamSnapshot["venues"];
  readonly pricedAddresses: readonly string[];
  readonly stateDiffAddresses: readonly string[];
  readonly withdrawnAddresses?: readonly string[];
  readonly conflictingAddresses?: readonly string[];
  readonly feeRecipient?: string;
  readonly stateDiffDigest?: string;
  readonly targetBlock?: number;
  readonly targetSlot?: number | null;
  readonly expiresAtMs?: number;
}): BuilderStateStreamSnapshot {
  const now = BASE_HEAD.timestamp * 1_000 + opts.seq * 100;
  const expiresAtMs = opts.expiresAtMs ?? now + 5_000;
  let slotCount = 0;
  for (const slots of Object.values(opts.mergedStateDiff)) {
    slotCount += Object.keys(slots).length;
  }
  const venueInputDigests: Record<string, string> = {};
  for (const v of opts.venues) {
    venueInputDigests[v.venueKey] = v.inputDigest;
  }
  return {
    streamName: "bombora",
    wsUrl: "wss://mock.bombora",
    connectionEpoch: 1,
    seq: opts.seq,
    targetBlock: opts.targetBlock ?? BASE_HEAD.number + 1,
    targetSlot: opts.targetSlot === undefined ? 9001 : opts.targetSlot,
    ...(opts.feeRecipient ? { feeRecipient: opts.feeRecipient } : {}),
    hasTrustedMetadata: true,
    receivedAtMs: now,
    earliestExpiresAtMs: expiresAtMs,
    activeVenueCount: opts.venues.length,
    venues: opts.venues,
    pricedAddresses: opts.pricedAddresses,
    stateDiffAddresses: opts.stateDiffAddresses,
    withdrawnAddresses: opts.withdrawnAddresses ?? [],
    conflictingAddresses: opts.conflictingAddresses ?? [],
    mergedStateDiff: opts.mergedStateDiff,
    stateDiffDigest: opts.stateDiffDigest ?? computeStateDiffDigest(opts.mergedStateDiff),
    slotCount,
    venueInputDigests,
  };
}

test("Invariants 1-7: Rust NativeStateStreamRuntime R2 witness cache (shared feeder unrelated slot hit, watched slot change/removal miss, <chain> slot addition miss, unwitnessed COINBASE fail-closed, feeRecipient & reorg invalidation)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dirty-r2-rust-wit-"));
  try {
    const MdbxCtor = loadNativeMdbxRevmEngineCtor();
    assert.ok(MdbxCtor, "addon must expose MdbxRevmEngine");
    const engine = new MdbxCtor();

    const mkReadSlotCode = (slotHex: string) =>
      "0x7f" + slotHex.slice(2) + "5460005260206000f3";
    const mkUnwitCode = (slotHex: string) =>
      "0x41507f" + slotHex.slice(2) + "5460005260206000f3";

    const seedHead = (head: BackrunBlockHeader) =>
      engine.seedBlockState(
        JSON.stringify({
          parentNumber: head.number,
          parentHash: head.hash,
          accounts: [
            { address: OWNER, balance: "0xde0b6b3a7640000", nonce: 1 },
            { address: POOL_A, balance: "0x0", nonce: 1, code: mkReadSlotCode(SLOT_A) },
            { address: POOL_B, balance: "0x0", nonce: 1, code: mkReadSlotCode(SLOT_C) },
            { address: ADDR_B, balance: "0x0", nonce: 1, code: mkUnwitCode(SLOT_A) },
          ],
          storages: [
            [POOL_A, SLOT_A, VAL_1],
            [POOL_A, SLOT_B, VAL_B1],
            [POOL_B, SLOT_C, ZERO_WORD],
            [ADDR_B, SLOT_A, VAL_1],
          ],
          blockHashes: [[head.number, head.hash]],
        }),
      );
    assert.equal(seedHead(BASE_HEAD), true);

    const cfg: StateStreamRuntimeConfigV15 = {
      runId: "dirty-r2-invariants",
      chainId: 1,
      enableNetwork: false,
      streams: [
        {
          streamName: "bombora",
          wsUrl: DEFAULT_BUILDER_STATE_STREAM_URL,
          wsHeaders: {},
          feeRecipientSpec: { kind: "default_coinbase" },
          venueTtlMs: 5_000,
          strictWireProtocol: false,
        },
      ],
      multiCyclePackingEnabled: false,
      coarseGridWeth: DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
      requireTrustedMetadataForWave: false,
      slotCutoffGraceMs: 3_500,
      evalTimeoutMs: 500,
      minNetProfitWei: "1000000000000",
      authorizedRunDir: dir,
      maxProbeEdges: 64,
      fineTopK: 28,
      watchdogTimeoutMs: 0,
      emitLiveCandidateLogs: false,
      reconnectBaseMs: 500,
      reconnectMaxMs: 15_000,
      handshakeTimeoutMs: 10_000,
      ttlSweepIntervalMs: 500,
      protectedAddresses: [],
    };
    const nativeRt = createNativeStateStreamRuntime(cfg, { mdbxEngine: engine });
    const commitHead = (head: BackrunBlockHeader, gen: number) =>
      nativeRt.commitBlockState({
        chainId: 1,
        headNumber: head.number,
        headHash: head.hash,
        parentHash: head.parentHash ?? "0x" + "99".repeat(32),
        headTimestampSec: head.timestamp,
        baseFeePerGasWei: head.baseFeePerGas.toString(),
        nextBaseFeeWei: head.baseFeePerGas.toString(),
        gasLimit: 36_000_000,
        gasUsed: 15_000_000,
        targetBlock: head.number + 1,
        graphGeneration: gen,
        wethAddress: ADDR.WETH.toLowerCase(),
        executorAddress: EXECUTOR,
        ownerAddress: OWNER,
        executionAdapterTag: "dirty-r2-wit",
        propAmmR2Probes: [
          {
            edgeId: "eA",
            protocol: "node_program_quote",
            from: OWNER,
            to: POOL_A,
            dataHex: "0x01",
            gasLimit: 200_000,
            amountInRaw: E18.toString(),
            poolAddress: POOL_A,
            instanceKey: POOL_A,
            tokenIn: ADDR.WETH.toLowerCase(),
            tokenOut: TOKEN_A,
          },
          {
            edgeId: "eB",
            protocol: "node_program_quote",
            from: OWNER,
            to: POOL_B,
            dataHex: "0x01",
            gasLimit: 200_000,
            amountInRaw: E18.toString(),
            poolAddress: POOL_B,
            instanceKey: POOL_B,
            tokenIn: ADDR.WETH.toLowerCase(),
            tokenOut: TOKEN_A,
          },
          {
            edgeId: "eUnwit",
            protocol: "node_program_quote",
            from: OWNER,
            to: ADDR_B,
            dataHex: "0x01",
            gasLimit: 200_000,
            amountInRaw: E18.toString(),
            poolAddress: ADDR_B,
            instanceKey: ADDR_B,
            tokenIn: ADDR.WETH.toLowerCase(),
            tokenOut: TOKEN_A,
          },
        ],
        propAmmPricedEdgesByAddress: { [POOL_A]: ["eA"], [POOL_B]: ["eB"], [ADDR_B]: ["eUnwit"] },
        propAmmStateDiffEdgesByAddress: { [POOL_A]: ["eA"], [POOL_B]: ["eB"], [ADDR_B]: ["eUnwit"] },
        activeLegVersions: {},
        tokenToWethRatios: {},
        refreshedQuotes: [],
        blockTouchedStateKeys: [],
      });

    try {
      commitHead(BASE_HEAD, 1);
      const evalWire = (
        seq: number,
        stateOverride: Record<string, { stateDiff: Record<string, string> }>,
        opts?: { readonly feeRecipient?: string; readonly head?: BackrunBlockHeader },
      ) => {
        const h = opts?.head ?? BASE_HEAD;
        const now = h.timestamp * 1_000 + seq * 100;
        return nativeRt.evaluateFrameSyncForParity({
          streamName: "bombora",
          rawJson: JSON.stringify({
            feeRecipient: opts?.feeRecipient ?? FEE_RECIPIENT_A,
            venues: [
              {
                maker: "Maker1",
                quoteAddress: POOL_A,
                blockNumber: h.number + 1,
                slot: 9001,
                timestamp: (BigInt(now) * 1_000_000n).toString(),
                pricedAddresses: [POOL_A, POOL_B, ADDR_B],
                stateOverride,
              },
            ],
          }),
          receivedAtMs: now,
        });
      };

      assert.equal(evalWire(1, { [POOL_A]: { stateDiff: { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B1 } }, [ADDR_B]: { stateDiff: { [SLOT_A]: VAL_1 } } }).ok, true);
      assert.equal(evalWire(2, { [POOL_A]: { stateDiff: { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B2 } }, [ADDR_B]: { stateDiff: { [SLOT_A]: VAL_1 } } }).ok, true);
      assert.equal(evalWire(3, { [POOL_A]: { stateDiff: { [SLOT_A]: VAL_2, [SLOT_B]: VAL_B2 } } }).ok, true);
      assert.equal(evalWire(4, { [POOL_A]: { stateDiff: { [SLOT_A]: VAL_2, [SLOT_B]: VAL_B2 } }, [POOL_B]: { stateDiff: { [SLOT_C]: VAL_3 } } }).ok, true);
      assert.equal(evalWire(5, { [POOL_A]: { stateDiff: { [SLOT_A]: VAL_2, [SLOT_B]: VAL_B2 } } }, { feeRecipient: FEE_RECIPIENT_B }).ok, true);

      const reorgHead: BackrunBlockHeader = { ...BASE_HEAD, hash: "0x" + "bb".repeat(32) };
      assert.equal(seedHead(reorgHead), true);
      nativeRt.invalidateExecutionContext({
        newHeadNumber: reorgHead.number,
        newHeadHash: reorgHead.hash,
        newHeadTimestampSec: reorgHead.timestamp,
        nowMs: reorgHead.timestamp * 1_000 + 600,
      });
      commitHead(reorgHead, 2);
      assert.equal(evalWire(6, { [POOL_A]: { stateDiff: { [SLOT_A]: VAL_2 } } }, { head: reorgHead, feeRecipient: FEE_RECIPIENT_B }).ok, true);
    } finally {
      nativeRt.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VictimOverlayEvaluator witness plumbing forwards witnessedSlotsByEdgeId & unwitnessedEdgeIds on both normal completion and catch partial-salvage path", async () => {
  const graph = new BackrunOverlayGraph({
    hopTokensPerStep: 0,
    sessionFactory: createStubNativeGraphSession,
  });
  const makeEdge = (id: string, pool: string): TokenEdge =>
    Object.freeze({
      id,
      canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
      instanceKey: `${pool}:0x9908fc8b`,
      adapterId: "selector-9908fc8b",
      target: pool,
      tokenIn: ADDR.WETH.toLowerCase(),
      tokenOut: TOKEN_A,
      conversion: true,
      leavesStandingPosition: false,
      slotKind: "swap",
      protocolAction: "swap",
    } as unknown as TokenEdge);
  const e1 = makeEdge("e1", POOL_A);
  const e2 = makeEdge("e2", POOL_B);
  const e3 = makeEdge("e3", ADDR_B);
  const e4 = makeEdge("e4", FEEDER_E844);
  graph.applyPricing({
    sourceBlock: BASE_HEAD.number,
    sourceBlockHash: BASE_HEAD.hash,
    generation: 1,
    graph: {
      id: `test-graph:${BASE_HEAD.number}`,
      edges: Object.freeze([e1, e2, e3, e4]),
    },
    effectiveMids: {
      complete: true,
      source: { number: BASE_HEAD.number, hash: BASE_HEAD.hash, generation: 1 },
      rows: new Map([
        ["e1", { edgeId: "e1", amountIn: E18, amountOut: 2_000n * 10n ** 6n, sourceBlock: BASE_HEAD.number, sourceBlockHash: BASE_HEAD.hash }],
        ["e2", { edgeId: "e2", amountIn: E18, amountOut: 2_000n * 10n ** 6n, sourceBlock: BASE_HEAD.number, sourceBlockHash: BASE_HEAD.hash }],
        ["e3", { edgeId: "e3", amountIn: E18, amountOut: 2_000n * 10n ** 6n, sourceBlock: BASE_HEAD.number, sourceBlockHash: BASE_HEAD.hash }],
        ["e4", { edgeId: "e4", amountIn: E18, amountOut: 2_000n * 10n ** 6n, sourceBlock: BASE_HEAD.number, sourceBlockHash: BASE_HEAD.hash }],
      ]),
    },
  } as unknown as BlockScanStateSnapshot);

  let mode: "normal" | "abort_partial" = "normal";
  const fakeSim = {
    simulateStartupPrefixBatch: async (
      inputs: readonly unknown[],
      _ctx: unknown,
      opts?: { readonly onItemResult?: (index: number, res: unknown) => void },
    ) => {
      const r0 = {
        kind: "success" as const,
        receipts: [{ amountIn: E18, amountOut: 2_100n * 10n ** 6n }],
        witnessedSlots: [[FEEDER_DA7A, SLOT_A]] as const,
      };
      const r1 = {
        kind: "success" as const,
        receipts: [{ amountIn: E18, amountOut: 2_200n * 10n ** 6n }],
        witnessedSlots: [[FEEDER_DA7A, SLOT_B]] as const,
        unwitnessedAccountRead: true,
      };
      const r2 = {
        kind: "revert" as const,
        receipts: [],
        witnessedSlots: [[FEEDER_DA7A, SLOT_C]] as const,
      };
      const r3 = {
        kind: "revert" as const,
        receipts: [],
        witnessedSlots: [[FEEDER_DA7A, SLOT_D]] as const,
        unwitnessedAccountRead: true,
      };
      if (mode === "abort_partial") {
        opts?.onItemResult?.(0, r0);
        opts?.onItemResult?.(1, r1);
        throw new Error("aborted mid-batch");
      }
      assert.equal(inputs.length, 4);
      return [r0, r1, r2, r3];
    },
  };

  const evaluator = new VictimOverlayEvaluator({
    getOwnerAvailableEthWei: () => 100n * E18,
    graph,
    rpc: { postSingle: async () => ({ id: 1, result: [] }), postBatch: async () => [] },
    classifyVictimLogs: () => ({ pools: [], tokenEdges: [] }),
    standingMarkerPath: "/nonexistent/credit-live.marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      supportedFundingTokens: [ADDR.WETH],
      simulator: fakeSim as unknown as EthSimulateV1Simulator,
      compileStartupPrefixInput: () => ({ amount: E18, legs: [] }),
    },
    evalBudgetMs: 500,
  });

  // 1. Normal completion path
  const normalMeasured: Round2ProbeMeasurement[] = [];
  await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head: BASE_HEAD,
    stateDiff: { [FEEDER_DA7A]: { [SLOT_A]: VAL_1 } },
    pricedEdgeIds: ["e1", "e2", "e3", "e4"],
    onRound2Measured: (m) => normalMeasured.push(m),
  });
  assert.equal(normalMeasured.length, 1);
  const mNormal = normalMeasured[0]!;
  assert.deepEqual(mNormal.quotes.map((q) => q.edgeId), ["e1", "e2"]);
  assert.deepEqual(mNormal.failedEdgeIds, ["e3", "e4"]);
  assert.deepEqual(mNormal.witnessedSlotsByEdgeId?.get("e1"), [[FEEDER_DA7A, SLOT_A]]);
  assert.equal(mNormal.witnessedSlotsByEdgeId?.has("e2"), false, "unwitnessedAccountRead must suppress witnessedSlots");
  assert.deepEqual(
    mNormal.witnessedSlotsByEdgeId?.get("e3"),
    [[FEEDER_DA7A, SLOT_C]],
    "deterministic witnessed revert must record witnessedSlots",
  );
  assert.equal(
    mNormal.witnessedSlotsByEdgeId?.has("e4"),
    false,
    "unwitnessedAccountRead on revert must suppress witnessedSlots",
  );
  assert.deepEqual(mNormal.unwitnessedEdgeIds, ["e2", "e4"]);

  // 2. Partial-salvage catch path (aborted after items 0 & 1 settle via onItemResult)
  mode = "abort_partial";
  const salvagedMeasured: Round2ProbeMeasurement[] = [];
  const abortReport = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 2,
    head: BASE_HEAD,
    stateDiff: { [FEEDER_DA7A]: { [SLOT_A]: VAL_1 } },
    pricedEdgeIds: ["e1", "e2", "e3", "e4"],
    onRound2Measured: (m) => salvagedMeasured.push(m),
  });
  assert.equal(abortReport.outcome, "deadline_or_aborted");
  assert.equal(salvagedMeasured.length, 1);
  const mSalvage = salvagedMeasured[0]!;
  assert.deepEqual(mSalvage.quotes.map((q) => q.edgeId), ["e1", "e2"]);
  assert.deepEqual(mSalvage.deferredEdgeIds, ["e3", "e4"]);
  assert.deepEqual(mSalvage.witnessedSlotsByEdgeId?.get("e1"), [[FEEDER_DA7A, SLOT_A]]);
  assert.equal(mSalvage.witnessedSlotsByEdgeId?.has("e2"), false);
  assert.deepEqual(mSalvage.unwitnessedEdgeIds, ["e2"]);
});

test("Wave A R2 P0-04 end-to-end (EthSimulateV1Simulator -> VictimOverlayEvaluator -> PropAmmBlockQuoteCache): strict revertWitnessEligible gating, zero_out/nearGasCap/halt never negative-cached, Case A/B deterministic reverts reused & invalidated on balance/nonce/code/stateClear", async () => {
  const STARTUP_BATCH_MAGIC = 0xba7c0001n;
  const wordRaw = (n: bigint): string => n.toString(16).padStart(64, "0");
  const encodeBatchSuccess = (
    compiled: ReturnType<typeof compileStartupPrefix>,
    amountOutHop0: bigint,
    gasUsed = 120_000n,
  ): string => {
    const receiptWords =
      wordRaw(BigInt(compiled.fundingContext)) +
      wordRaw(compiled.amount) +
      wordRaw(compiled.amount) +
      wordRaw(compiled.amount) +
      wordRaw(0n) +
      wordRaw(compiled.amount) +
      wordRaw(amountOutHop0) +
      wordRaw(compiled.amount);
    const bodySize = BigInt(128 + 2 * 128);
    return (
      "0x" +
      wordRaw(1n) +
      wordRaw(bodySize) +
      wordRaw(STARTUP_BATCH_MAGIC) +
      wordRaw(1n) +
      wordRaw(gasUsed) +
      wordRaw(2n) +
      receiptWords
    );
  };
  const encodeBatchRevert = (gasUsed: bigint): string => {
    const bodySize = 128n;
    return (
      "0x" +
      wordRaw(1n) +
      wordRaw(bodySize) +
      wordRaw(STARTUP_BATCH_MAGIC) +
      wordRaw(0n) +
      wordRaw(gasUsed) +
      wordRaw(0n)
    );
  };

  // Start lightweight mock JSON-RPC server ONLY to serve standalone RPC fallbacks
  // (e.g. nearGasCap / unverified outer halt) while asserting Case A & Case B never hit RPC.
  const E2E_HEAD: BackrunBlockHeader = { ...BASE_HEAD, gasUsed: 15_000_000n };
  let rpcSimCallCount = 0;
  const rpcRawBodies: string[] = [];
  const rpcServer: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    rpcRawBodies.push(rawBody.toLowerCase());
    const payload = JSON.parse(rawBody) as {
      id: number;
      method: string;
      params: unknown[];
    };
    rpcSimCallCount++;
    const simReq = payload.params[0] as {
      blockStateCalls: Array<{
        blockOverrides: { number: string; time: string; gasLimit: string; baseFeePerGas: string };
        calls: unknown[];
      }>;
    };
    const pinned = payload.params[1] as { blockHash: string };
    const ov = simReq.blockStateCalls[0]!.blockOverrides;
    const callCount = simReq.blockStateCalls[0]!.calls.length;
    const result = [
      {
        parentHash: pinned.blockHash,
        number: ov.number,
        timestamp: ov.time,
        gasLimit: ov.gasLimit,
        baseFeePerGas: ov.baseFeePerGas,
        calls: Array.from({ length: callCount }, () => ({
          status: "0x0",
          gasUsed: "0x15000",
          returnData: "0x",
          error: { code: 3, message: "execution reverted", data: "0x" },
        })),
      },
    ];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result }));
  });
  await new Promise<void>((resolve) => rpcServer.listen(0, "127.0.0.1", resolve));
  const rpcAddr = rpcServer.address();
  assert(rpcAddr && typeof rpcAddr === "object");
  const rpcUrl = `http://127.0.0.1:${rpcAddr.port}`;

  try {
    const ALL_EDGES = [
      "edge_quoted",
      "edge_zero",
      "edge_near_gas",
      "edge_det_inner_rev",
      "edge_det_outer_rev",
      "edge_unverified_outer_halt",
    ] as const;
    type TestEdgeId = (typeof ALL_EDGES)[number];

    const graph = new BackrunOverlayGraph({
      hopTokensPerStep: 0,
      sessionFactory: createStubNativeGraphSession,
    });
    const tokenEdges = ALL_EDGES.map((id, i) =>
      Object.freeze({
        id,
        canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
        instanceKey: `${FEEDER_DA7A}:0x9908fc8${i}`,
        adapterId: `selector-9908fc8${i}`,
        target: FEEDER_DA7A,
        tokenIn: ADDR.WETH.toLowerCase(),
        tokenOut: TOKEN_A,
        conversion: true,
        leavesStandingPosition: false,
        slotKind: "swap",
        protocolAction: "swap",
      } as unknown as TokenEdge),
    );
    graph.applyPricing({
      sourceBlock: BASE_HEAD.number,
      sourceBlockHash: BASE_HEAD.hash,
      generation: 1,
      graph: { id: `p004-e2e:${BASE_HEAD.number}`, edges: Object.freeze(tokenEdges) },
      effectiveMids: {
        complete: true,
        source: { number: BASE_HEAD.number, hash: BASE_HEAD.hash, generation: 1 },
        rows: new Map(),
      },
    } as unknown as BlockScanStateSnapshot);

    const startupInputsByEdge = new Map<TestEdgeId, StartupPrefixInput>();
    const compiledByEdge = new Map<TestEdgeId, ReturnType<typeof compileStartupPrefix>>();
    const selectorHexByEdge = new Map<TestEdgeId, string>();
    for (let i = 0; i < ALL_EDGES.length; i++) {
      const eid = ALL_EDGES[i]!;
      const sel = `1234567${i}`;
      selectorHexByEdge.set(eid, sel);
      const legProg = hexlify(
        new RuntimeAmountProgram()
          .directCall(FEEDER_DA7A, `0x${sel}`)
          .bytes(),
      );
      const inp: StartupPrefixInput = {
        amount: E18,
        legs: [{ tokenIn: ADDR.WETH.toLowerCase(), tokenOut: TOKEN_A, program: legProg }],
        maxInputPathHops: 4,
      };
      startupInputsByEdge.set(eid, inp);
      compiledByEdge.set(eid, compileStartupPrefix(inp, EXECUTOR));
    }

    let currentProbeOrder: TestEdgeId[] = [];
    const mdbxBatchesSeen: TestEdgeId[][] = [];
    const mockBridge = {
      available: true,
      registerCodeBundle: (code: string) => `bundle_${code.length}_${code.slice(0, 10)}`,
      tryPriceDirtyEdgesParallel: async (req: {
        readonly edges: readonly MdbxDirtyEdgeProbeInput[];
      }): Promise<MdbxDirtyEdgeBatchResult> => {
        const edgeIdsInBatch = req.edges.map((e) => {
          const idx = Number.parseInt(e.id.slice(1), 10);
          return currentProbeOrder[idx]!;
        });
        mdbxBatchesSeen.push(edgeIdsInBatch);
        return {
          kind: "executed",
          threadsUsed: 2,
          l2MdbxReads: edgeIdsInBatch.length,
          execMs: 0.4,
          results: req.edges.map((e, i) => {
            const eid = edgeIdsInBatch[i]!;
            const compiled = compiledByEdge.get(eid)!;
            if (eid === "edge_quoted") {
              return {
                id: e.id,
                ok: true,
                status: "0x1",
                gasUsed: "0x20000",
                returnData: encodeBatchSuccess(compiled, 2_500n * 10n ** 6n),
                witnessedSlots: [[FEEDER_DA7A, SLOT_A]],
                touchedAccounts: [FEEDER_DA7A],
                unwitnessedAccountRead: false,
              };
            }
            if (eid === "edge_zero") {
              // BatchProbe outer 0x1, inner ok=1 with amountOut=0n (`zero_out`) -> NEVER negative-cached!
              return {
                id: e.id,
                ok: true,
                status: "0x1",
                gasUsed: "0x18000",
                returnData: encodeBatchSuccess(compiled, 0n),
                witnessedSlots: [[FEEDER_DA7A, SLOT_A]],
                touchedAccounts: [FEEDER_DA7A],
                unwitnessedAccountRead: false,
              };
            }
            if (eid === "edge_near_gas") {
              // BatchProbe outer 0x1, inner revert near gasCap -> nearGasCap=true -> fallback, NEVER negative-cached!
              return {
                id: e.id,
                ok: true,
                status: "0x1",
                gasUsed: "0x300000",
                returnData: encodeBatchRevert(STARTUP_BATCH_ITEM_GAS_CAP - 50_000n),
                witnessedSlots: [[FEEDER_DA7A, SLOT_A]],
                touchedAccounts: [FEEDER_DA7A],
                unwitnessedAccountRead: false,
              };
            }
            if (eid === "edge_det_inner_rev") {
              // Case A: BatchProbe outer 0x1, inner deterministic revert (!nearGasCap) with full slot+account witness!
              return {
                id: e.id,
                ok: true,
                status: "0x1",
                gasUsed: "0x18000",
                returnData: encodeBatchRevert(95_000n),
                witnessedSlots: [[FEEDER_DA7A, SLOT_A]],
                touchedAccounts: [FEEDER_DA7A, ADDR_B],
                unwitnessedAccountRead: false,
              };
            }
            if (eid === "edge_det_outer_rev") {
              // Case B: Verified deterministic native top-level REVM Revert (status 0x0, error="revert", revertWitnessEligible=true)
              return {
                id: e.id,
                ok: true,
                status: "0x0",
                error: "revert",
                gasUsed: "0x14000",
                returnData: "0x",
                witnessedSlots: [[FEEDER_DA7A, SLOT_C]],
                touchedAccounts: [FEEDER_DA7A, POOL_B],
                unwitnessedAccountRead: false,
                revertWitnessEligible: true,
              };
            }
            // edge_unverified_outer_halt: outer halt / revertWitnessEligible=false -> fallback, NEVER negative-cached!
            return {
              id: e.id,
              ok: true,
              status: "0x0",
              error: "halt",
              gasUsed: "0x14000",
              returnData: "0x",
              witnessedSlots: [[FEEDER_DA7A, SLOT_C]],
              touchedAccounts: [FEEDER_DA7A, POOL_B],
              unwitnessedAccountRead: false,
              revertWitnessEligible: false,
            };
          }),
        };
      },
    } as unknown as RustRevmStateBridge;

    const realSim = new EthSimulateV1Simulator(
      rpcUrl,
      EXECUTOR,
      OWNER,
      loadBotVmRuntimeCode(OWNER),
      false,
      undefined,
      { mdbxBridge: mockBridge },
    );

    const evaluator = new VictimOverlayEvaluator({
      getOwnerAvailableEthWei: () => 100n * E18,
      graph,
      rpc: { postSingle: async () => ({ id: 1, result: [] }), postBatch: async () => [] },
      classifyVictimLogs: () => ({ pools: [], tokenEdges: [] }),
      standingMarkerPath: "/nonexistent/credit-live.marker",
      routeCompiler: {
        executorAddress: EXECUTOR,
        ownerAddress: OWNER,
        supportedFundingTokens: [ADDR.WETH],
        simulator: realSim,
        compileStartupPrefixInput: (edgeId: string) => startupInputsByEdge.get(edgeId as TestEdgeId) ?? null,
      },
      evalBudgetMs: 1_000,
    });

    const makeSnap = (
      seq: number,
      slots: Record<string, string>,
      extraAccounts?: Record<string, Record<string, unknown>>,
    ): BuilderStateStreamSnapshot => {
      const merged: Record<string, Record<string, unknown>> = {
        [FEEDER_DA7A]: Object.freeze({ ...slots }),
        ...(extraAccounts ?? {}),
      };
      const frozenDiff = Object.freeze(merged) as unknown as SanitizedStateDiffOverrides;
      const digest = computeStateDiffDigest(frozenDiff);
      return makeManualSnapshot({
        seq,
        mergedStateDiff: frozenDiff,
        venues: [
          {
            venueKey: `quote:${FEEDER_DA7A}`,
            quoteAddress: FEEDER_DA7A,
            maker: "MakerE2E",
            pricedAddresses: [FEEDER_DA7A],
            stateDiffAddresses: [FEEDER_DA7A],
            stateDiff: frozenDiff,
            inputDigest: digest,
            updatedAtMs: BASE_HEAD.timestamp * 1_000 + seq * 100,
            expiresAtMs: BASE_HEAD.timestamp * 1_000 + 10_000,
          },
        ],
        pricedAddresses: [FEEDER_DA7A],
        stateDiffAddresses: [FEEDER_DA7A],
        feeRecipient: FEE_RECIPIENT_A,
      });
    };

    // --- FRAME 1: Probe all 6 edges through real EthSimulateV1Simulator -> VictimOverlayEvaluator ---
    const snap1 = makeSnap(1, { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B1, [SLOT_C]: VAL_3 });
    currentProbeOrder = [...ALL_EDGES] as TestEdgeId[];

    let measured1: Round2ProbeMeasurement | undefined;
    const eval1 = await evaluator.evaluateStateOverride({
      streamName: "bombora",
      snapshotSeq: 1,
      head: E2E_HEAD,
      stateDiff: snap1.mergedStateDiff,
      pricedEdgeIds: [...ALL_EDGES],
      blockFeeRecipient: FEE_RECIPIENT_A,
      onRound2Measured: (m) => {
        measured1 = m;
      },
    });
    assert.ok(measured1, `expected measured1, got outcome=${eval1.outcome} error=${eval1.errorMessage ?? ""}`);
    assert.deepEqual(measured1.deferredEdgeIds, [], "all 6 probes must settle cleanly without abort/salvage");
    assert.deepEqual(measured1.quotes.map((q) => q.edgeId), ["edge_quoted"]);
    assert.deepEqual([...measured1.failedEdgeIds].sort(), [
      "edge_det_inner_rev",
      "edge_det_outer_rev",
      "edge_near_gas",
      "edge_unverified_outer_halt",
      "edge_zero",
    ]);
    assert.equal(measured1.failureKindByEdgeId?.get("edge_zero"), "zero_out");
    assert.equal(measured1.failureKindByEdgeId?.get("edge_det_inner_rev"), "revert");
    assert.equal(measured1.failureKindByEdgeId?.get("edge_det_outer_rev"), "revert");
    // ONLY verified Case A (inner deterministic revert) & Case B (outer deterministic revert) may be eligible!
    assert.deepEqual(
      [...(measured1.revertWitnessEligibleEdgeIds ?? [])].sort(),
      ["edge_det_inner_rev", "edge_det_outer_rev"],
      "ONLY verified deterministic Case A & Case B reverts may be marked revertWitnessEligible",
    );
    assert.ok(rpcSimCallCount >= 1, "nearGasCap & unverified outer halt must fall back to RPC");
    const allRpcText = rpcRawBodies.join("\n");
    assert.equal(
      allRpcText.includes(selectorHexByEdge.get("edge_near_gas")!),
      true,
      "nearGasCap edge must fall back to RPC",
    );
    assert.equal(
      allRpcText.includes(selectorHexByEdge.get("edge_unverified_outer_halt")!),
      true,
      "unverified outer halt edge must fall back to RPC",
    );
    assert.equal(
      allRpcText.includes(selectorHexByEdge.get("edge_det_inner_rev")!),
      false,
      "verified Case A inner revert must never fall back to RPC",
    );
    assert.equal(
      allRpcText.includes(selectorHexByEdge.get("edge_det_outer_rev")!),
      false,
      "verified Case B outer revert must never fall back to RPC",
    );
    assert.deepEqual(
      measured1.touchedAccountsByEdgeId?.get("edge_det_inner_rev")?.slice().sort(),
      [ADDR_B, FEEDER_DA7A].sort(),
      "Case A deterministic revert must carry touchedAccounts for account-level invalidation",
    );
    assert.deepEqual(
      measured1.touchedAccountsByEdgeId?.get("edge_det_outer_rev")?.slice().sort(),
      [FEEDER_DA7A, POOL_B].sort(),
      "Case B deterministic revert must carry touchedAccounts for account-level invalidation",
    );

    // --- FRAME 2: Re-evaluate only dirty non-negative-cached edges while masking deterministic reverts ---
    const dirtyFrame2: TestEdgeId[] = ["edge_near_gas", "edge_unverified_outer_halt", "edge_zero"];
    const snap2 = makeSnap(2, { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B2, [SLOT_C]: VAL_3 });
    currentProbeOrder = [...dirtyFrame2];
    await evaluator.evaluateStateOverride({
      streamName: "bombora",
      snapshotSeq: 2,
      head: E2E_HEAD,
      stateDiff: snap2.mergedStateDiff,
      pricedEdgeIds: dirtyFrame2,
      preCachedQuotes: measured1.quotes,
      disabledOverlayEdgeIds: ["edge_det_inner_rev", "edge_det_outer_rev"],
      blockFeeRecipient: FEE_RECIPIENT_A,
    });
    assert.deepEqual(
      [...(mdbxBatchesSeen[1] ?? [])].sort(),
      ["edge_near_gas", "edge_unverified_outer_halt", "edge_zero"],
      "Frame 2 must NOT re-probe cached deterministic reverts",
    );
  } finally {
    rpcServer.closeAllConnections();
    await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
  }
});
