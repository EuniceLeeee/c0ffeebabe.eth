import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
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
  BuilderStateStreamSource,
  type BuilderStateStreamSnapshot,
} from "../orderflow/builder-state-stream-source.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import {
  CHAIN_SLOT_SENTINEL,
  PropAmmBlockQuoteCache,
  createBackrunVictimRuntime,
  readMergedStateDiffSlot,
  witnessMatchesSnapshot,
} from "../runtime/backrun-victim-runtime.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import type {
  MdbxDirtyEdgeBatchResult,
  MdbxDirtyEdgeProbeInput,
  RustRevmStateBridge,
} from "../simulator/rust-revm-state-bridge.js";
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

test("readMergedStateDiffSlot handles canonical frozen, mixed-case frozen, mixed-case unfrozen, short-hex, and absent <chain>", () => {
  const mixedAddr = "0xDa7AfEeD00000000000000000000000000000001";
  const mixedSlot = "0x" + "00".repeat(31) + "Ab";
  const canonicalSlot = "0x" + "00".repeat(31) + "ab";
  const mixedVal = "0x" + "00".repeat(31) + "Cd";
  const canonicalVal = "0x" + "00".repeat(31) + "cd";

  // Unfrozen mixed-case object
  const unfrozen: SanitizedStateDiffOverrides = {
    [mixedAddr]: { [mixedSlot]: mixedVal },
  };
  assert.equal(readMergedStateDiffSlot(unfrozen, FEEDER_DA7A, canonicalSlot), canonicalVal);
  assert.equal(readMergedStateDiffSlot(unfrozen, mixedAddr, "0xab"), canonicalVal);
  assert.equal(readMergedStateDiffSlot(unfrozen, FEEDER_DA7A, SLOT_B), CHAIN_SLOT_SENTINEL);
  assert.equal(readMergedStateDiffSlot(unfrozen, FEEDER_E844, canonicalSlot), CHAIN_SLOT_SENTINEL);
  assert.equal(readMergedStateDiffSlot(unfrozen, "toString", "valueOf"), CHAIN_SLOT_SENTINEL);

  // Frozen mixed-case object (hits normalized WeakMap cache)
  const frozenMixed: SanitizedStateDiffOverrides = Object.freeze({
    [mixedAddr]: Object.freeze({ [mixedSlot]: mixedVal }),
  });
  assert.equal(readMergedStateDiffSlot(frozenMixed, FEEDER_DA7A, canonicalSlot), canonicalVal);
  assert.equal(readMergedStateDiffSlot(frozenMixed, FEEDER_DA7A, canonicalSlot), canonicalVal);
  assert.equal(readMergedStateDiffSlot(frozenMixed, FEEDER_DA7A, SLOT_B), CHAIN_SLOT_SENTINEL);

  // Frozen canonical lowercase object (hits fast canonical WeakMap cache)
  const frozenCanonical: SanitizedStateDiffOverrides = Object.freeze({
    [FEEDER_DA7A]: Object.freeze({ [canonicalSlot]: canonicalVal, [SLOT_B]: ZERO_WORD }),
  });
  assert.equal(readMergedStateDiffSlot(frozenCanonical, FEEDER_DA7A, canonicalSlot), canonicalVal);
  assert.equal(readMergedStateDiffSlot(frozenCanonical, FEEDER_DA7A, SLOT_B), ZERO_WORD);
  assert.notEqual(readMergedStateDiffSlot(frozenCanonical, FEEDER_DA7A, SLOT_B), CHAIN_SLOT_SENTINEL);
  assert.equal(readMergedStateDiffSlot(frozenCanonical, FEEDER_DA7A, SLOT_C), CHAIN_SLOT_SENTINEL);
});

test("Invariant 1: shared feeder (0xda7afeed / 0xe8447019) unrelated slot_B mutation is a witness cache HIT and stays published in commitMeasurement().quotes", () => {
  const now = BASE_HEAD.timestamp * 1_000;
  const blockNumber = BASE_HEAD.number + 1;
  const src = new BuilderStateStreamSource({ strictWireProtocol: true });
  const cache = new PropAmmBlockQuoteCache();
  const expand = (ids: Iterable<string>) => new Set(ids);

  const edgeMap = new Map<string, readonly string[]>([
    [POOL_A, ["edgePricedA"]],
    [POOL_B, ["edgePricedB"]],
    [FEEDER_DA7A, ["edgeDiffShared"]],
    [FEEDER_E844, ["edgeDiffShared"]],
  ]);
  const resolveAddrs = (addresses: readonly string[]) => ({
    edgeIds: addresses.flatMap((a) => edgeMap.get(a.toLowerCase()) ?? []),
    skippedBlockMismatch: false,
  });

  // Frame 1: Venue A writes FEEDER_DA7A[SLOT_A]=VAL_1 and POOL_A[SLOT_A]=VAL_1; Venue B writes FEEDER_DA7A[SLOT_B]=VAL_B1 and FEEDER_E844[SLOT_B]=VAL_B1.
  const snap1 = src.ingestMessage(
    {
      venues: [
        {
          maker: "MakerA",
          quoteAddress: POOL_A,
          blockNumber,
          timestamp: now,
          pricedAddresses: [POOL_A],
          stateOverride: {
            [POOL_A]: { stateDiff: { [SLOT_A]: VAL_1 } },
            [FEEDER_DA7A]: { stateDiff: { [SLOT_A]: VAL_1 } },
          },
        },
        {
          maker: "MakerB",
          quoteAddress: POOL_B,
          blockNumber,
          timestamp: now,
          pricedAddresses: [POOL_B],
          stateOverride: {
            [FEEDER_DA7A]: { stateDiff: { [SLOT_B]: VAL_B1 } },
            [FEEDER_E844]: { stateDiff: { [SLOT_B]: VAL_B1 } },
          },
        },
      ],
    },
    now,
  )!;

  const plan1 = cache.prepareSnapshot({
    snapshot: snap1,
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan1.status, "ready");
  if (plan1.status !== "ready") throw new Error("expected ready");
  assert.deepEqual([...plan1.dirtyPricedEdgeIds].sort(), ["edgePricedA", "edgePricedB"]);
  assert.deepEqual(plan1.dirtyStateDiffEdgeIds, ["edgeDiffShared"]);

  const quoteA = { edgeId: "edgePricedA", amountIn: 100n, amountOut: 210n };
  const quoteB = { edgeId: "edgePricedB", amountIn: 100n, amountOut: 220n };
  const quoteShared = { edgeId: "edgeDiffShared", amountIn: 100n, amountOut: 230n };

  // Commit Frame 1: edgeDiffShared ONLY read (FEEDER_DA7A, SLOT_A); edgePricedA ONLY read (POOL_A, SLOT_A)
  cache.commitMeasurement(
    plan1,
    {
      quotes: [quoteA, quoteB, quoteShared],
      attemptedEdgeIds: ["edgePricedA", "edgePricedB", "edgeDiffShared"],
      failedEdgeIds: [],
      deferredEdgeIds: [],
      cappedEdgeIds: [],
      round2Ms: 2,
      witnessedSlotsByEdgeId: new Map([
        ["edgeDiffShared", [[FEEDER_DA7A.toUpperCase(), SLOT_A.toUpperCase()]]],
        ["edgePricedA", [[POOL_A, SLOT_A]]],
        ["edgePricedB", [[FEEDER_DA7A, SLOT_B], [FEEDER_E844, SLOT_B]]],
      ]),
    },
    expand,
    now,
  );
  assert.equal(cache.witnessCacheHits, 0);

  // Frame 2: MakerB mutates FEEDER_DA7A[SLOT_B] and FEEDER_E844[SLOT_B], AND directly writes unrelated SLOT_D onto POOL_A!
  // This changes depDigest for BOTH edgeDiffShared AND edgePricedA, while neither edge's witnessed slots changed!
  const snap2 = src.ingestMessage(
    {
      venues: [
        {
          maker: "MakerB",
          quoteAddress: POOL_B,
          blockNumber,
          timestamp: now + 100,
          pricedAddresses: [POOL_B],
          stateOverride: {
            [FEEDER_DA7A]: { stateDiff: { [SLOT_B]: VAL_B2 } },
            [FEEDER_E844]: { stateDiff: { [SLOT_B]: VAL_B2 } },
            [POOL_A]: { stateDiff: { [SLOT_D]: VAL_3 } },
          },
        },
      ],
    },
    now + 100,
  )!;

  const plan2 = cache.prepareSnapshot({
    snapshot: snap2,
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan2.status, "ready");
  if (plan2.status !== "ready") throw new Error("expected ready");

  // Only edgePricedB (which witnessed SLOT_B) is dirty! Both edgePricedA and edgeDiffShared are witness cache HITs!
  assert.deepEqual(plan2.dirtyPricedEdgeIds, ["edgePricedB"]);
  assert.deepEqual(plan2.dirtyStateDiffEdgeIds, []);
  assert.deepEqual(
    plan2.preCachedQuotes.map((q) => q.edgeId).sort(),
    ["edgeDiffShared", "edgePricedA"],
  );
  assert.equal(cache.witnessCacheHits, 2, "both witness-reused edges must increment witnessCacheHits");

  // Commit Frame 2 (only edgePricedB was probed): witness-reused edges MUST be published in overlay.quotes & NOT disabled!
  const ov2 = cache.commitMeasurement(
    plan2,
    {
      quotes: [{ edgeId: "edgePricedB", amountIn: 100n, amountOut: 225n }],
      attemptedEdgeIds: ["edgePricedB"],
      failedEdgeIds: [],
      deferredEdgeIds: [],
      cappedEdgeIds: [],
      round2Ms: 1,
      witnessedSlotsByEdgeId: new Map([
        ["edgePricedB", [[FEEDER_DA7A, SLOT_B], [FEEDER_E844, SLOT_B]]],
      ]),
    },
    expand,
    now + 100,
  )!;
  assert.ok(ov2);
  assert.deepEqual(
    ov2.quotes.map((q) => q.edgeId).sort(),
    ["edgeDiffShared", "edgePricedA", "edgePricedB"],
    "witness-reused edges MUST be published in commitMeasurement().quotes",
  );
  assert.equal(ov2.quotesByEdgeId.get("edgeDiffShared")?.amountOut, 230n);
  assert.equal(ov2.quotesByEdgeId.get("edgePricedA")?.amountOut, 210n);
  assert.deepEqual(ov2.disabledEdgeIds, [], "witness-reused edges MUST NOT be disabled");
});

test("Invariant 2 & 3: watched slot_A value change (V1 -> V2) or removal (V1 -> <chain>, 0x0 -> <chain>) is a cache MISS", () => {
  const cache = new PropAmmBlockQuoteCache();
  const expand = (ids: Iterable<string>) => new Set(ids);
  const resolveAddrs = (addrs: readonly string[]) => ({
    edgeIds: addrs.some((a) => a.toLowerCase() === FEEDER_DA7A) ? ["edgeShared"] : [],
    skippedBlockMismatch: false,
  });

  const makeSnap = (seq: number, slots: Record<string, string>) => {
    const diff: SanitizedStateDiffOverrides = Object.freeze({
      [FEEDER_DA7A]: Object.freeze(slots),
    });
    const digest = computeStateDiffDigest(diff);
    return makeManualSnapshot({
      seq,
      mergedStateDiff: diff,
      venues: [
        {
          venueKey: "v1",
          quoteAddress: FEEDER_DA7A,
          maker: "M1",
          pricedAddresses: [],
          stateDiffAddresses: [FEEDER_DA7A],
          stateDiff: diff,
          inputDigest: digest,
          updatedAtMs: BASE_HEAD.timestamp * 1_000 + seq * 100,
          expiresAtMs: BASE_HEAD.timestamp * 1_000 + 10_000,
        },
      ],
      pricedAddresses: [],
      stateDiffAddresses: [FEEDER_DA7A],
    });
  };

  // Frame 1: SLOT_A = VAL_1, SLOT_B = ZERO_WORD
  const plan1 = cache.prepareSnapshot({
    snapshot: makeSnap(1, { [SLOT_A]: VAL_1, [SLOT_B]: ZERO_WORD }),
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan1.status, "ready");
  if (plan1.status !== "ready") throw new Error("expected ready");
  cache.commitMeasurement(
    plan1,
    {
      quotes: [{ edgeId: "edgeShared", amountIn: 100n, amountOut: 150n }],
      attemptedEdgeIds: ["edgeShared"],
      failedEdgeIds: [],
      deferredEdgeIds: [],
      cappedEdgeIds: [],
      round2Ms: 1,
      witnessedSlotsByEdgeId: new Map([["edgeShared", [[FEEDER_DA7A, SLOT_A], [FEEDER_DA7A, SLOT_B]]]]),
    },
    expand,
  );

  // Invariant 2: SLOT_A changes V1 -> V2 -> MISS!
  const plan2 = cache.prepareSnapshot({
    snapshot: makeSnap(2, { [SLOT_A]: VAL_2, [SLOT_B]: ZERO_WORD }),
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan2.status, "ready");
  if (plan2.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(plan2.dirtyStateDiffEdgeIds, ["edgeShared"], "watched V1 -> V2 must miss");
  assert.deepEqual(plan2.preCachedQuotes, []);

  // If capped on Frame 2, stale Frame 1 quote MUST NOT leak into published overlay!
  const ovCapped = cache.commitMeasurement(
    plan2,
    {
      quotes: [],
      attemptedEdgeIds: [],
      failedEdgeIds: [],
      deferredEdgeIds: [],
      cappedEdgeIds: ["edgeShared"],
      round2Ms: 0,
    },
    expand,
  )!;
  assert.deepEqual(ovCapped.quotes, []);
  assert.equal(ovCapped.disabledEdgeIds.includes("edgeShared"), true);

  // Re-probe and commit Frame 2 with SLOT_A = VAL_2, SLOT_B = ZERO_WORD
  const plan2Retry = cache.prepareSnapshot({
    snapshot: makeSnap(3, { [SLOT_A]: VAL_2, [SLOT_B]: ZERO_WORD }),
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan2Retry.status, "ready");
  if (plan2Retry.status !== "ready") throw new Error("expected ready");
  cache.commitMeasurement(
    plan2Retry,
    {
      quotes: [{ edgeId: "edgeShared", amountIn: 100n, amountOut: 160n }],
      attemptedEdgeIds: ["edgeShared"],
      failedEdgeIds: [],
      deferredEdgeIds: [],
      cappedEdgeIds: [],
      round2Ms: 1,
      witnessedSlotsByEdgeId: new Map([["edgeShared", [[FEEDER_DA7A, SLOT_A], [FEEDER_DA7A, SLOT_B]]]]),
    },
    expand,
  );

  // Invariant 3a: watched SLOT_A removed from mergedStateDiff (VAL_2 -> <chain>) -> MISS!
  const plan3a = cache.prepareSnapshot({
    snapshot: makeSnap(4, { [SLOT_B]: ZERO_WORD, [SLOT_C]: VAL_3 }),
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan3a.status, "ready");
  if (plan3a.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(plan3a.dirtyStateDiffEdgeIds, ["edgeShared"], "watched V2 -> <chain> removal must miss");
  assert.deepEqual(plan3a.preCachedQuotes, []);

  // Invariant 3b: watched explicit-zero slot SLOT_B removed (0x00...00 -> <chain>) -> MISS!
  const plan3b = cache.prepareSnapshot({
    snapshot: makeSnap(5, { [SLOT_A]: VAL_2 }),
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan3b.status, "ready");
  if (plan3b.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(plan3b.dirtyStateDiffEdgeIds, ["edgeShared"], "explicit 0x0 -> <chain> removal must miss");
  assert.deepEqual(plan3b.preCachedQuotes, []);
});

test("Invariant 4: edge witnessing absent (addr_B, slot_C) = <chain> misses when Frame 2 adds addr_B: { slot_C: V3 } even if edge depDigest is unchanged", () => {
  const now = BASE_HEAD.timestamp * 1_000;
  const blockNumber = BASE_HEAD.number + 1;
  const src = new BuilderStateStreamSource({ strictWireProtocol: true });
  const cache = new PropAmmBlockQuoteCache();
  const expand = (ids: Iterable<string>) => new Set(ids);

  const edgeMap = new Map<string, readonly string[]>([
    [POOL_A, ["edgeA"]],
    [POOL_B, ["edgeB"]],
  ]);
  const resolveAddrs = (addresses: readonly string[]) => ({
    edgeIds: addresses.flatMap((a) => edgeMap.get(a.toLowerCase()) ?? []),
    skippedBlockMismatch: false,
  });

  // Frame 1: Venue A prices POOL_A; ADDR_B is COMPLETELY ABSENT from mergedStateDiff (<chain>)!
  const snap1 = src.ingestMessage(
    {
      venues: [
        {
          maker: "MakerA",
          quoteAddress: POOL_A,
          blockNumber,
          timestamp: now,
          pricedAddresses: [POOL_A],
          stateOverride: { [POOL_A]: { stateDiff: { [SLOT_A]: VAL_1 } } },
        },
      ],
    },
    now,
  )!;
  const plan1 = cache.prepareSnapshot({
    snapshot: snap1,
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan1.status, "ready");
  if (plan1.status !== "ready") throw new Error("expected ready");
  cache.commitMeasurement(
    plan1,
    {
      quotes: [{ edgeId: "edgeA", amountIn: 100n, amountOut: 200n }],
      attemptedEdgeIds: ["edgeA"],
      failedEdgeIds: [],
      deferredEdgeIds: [],
      cappedEdgeIds: [],
      round2Ms: 1,
      // edgeA read POOL_A[SLOT_A] (=VAL_1) AND external ADDR_B[SLOT_C] (=<chain>)!
      witnessedSlotsByEdgeId: new Map([
        ["edgeA", [[POOL_A, SLOT_A], [ADDR_B, SLOT_C]]],
      ]),
    },
    expand,
    now,
  );

  // Frame 2: Unrelated Venue B joins and writes ADDR_B[SLOT_C] = VAL_3 while MakerA & POOL_A are UNCHANGED!
  // Notice edgeA's depDigest (pool:POOL_A + venue:MakerA) is IDENTICAL to Frame 1, yet witness MUST miss!
  const snap2 = src.ingestMessage(
    {
      venues: [
        {
          maker: "MakerB",
          quoteAddress: POOL_B,
          blockNumber,
          timestamp: now + 100,
          pricedAddresses: [POOL_B],
          stateOverride: { [ADDR_B]: { stateDiff: { [SLOT_C]: VAL_3 } } },
        },
      ],
    },
    now + 100,
  )!;
  const plan2 = cache.prepareSnapshot({
    snapshot: snap2,
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan2.status, "ready");
  if (plan2.status !== "ready") throw new Error("expected ready");
  assert.equal(
    plan2.depDigestByEdgeId.get("edgeA"),
    plan1.depDigestByEdgeId.get("edgeA"),
    "sanity check: depDigest for edgeA is unchanged across cross-venue ADDR_B write",
  );
  assert.deepEqual(
    [...plan2.dirtyPricedEdgeIds].sort(),
    ["edgeA", "edgeB"],
    "edgeA MUST miss when previously-<chain> witnessed slot (addr_B, slot_C) is added",
  );
  assert.deepEqual(plan2.preCachedQuotes, []);

  // Even if edgeA is CAPPED in Frame 2 (not re-probed), commitMeasurement MUST NOT publish stale Frame 1 quote!
  const ov2Capped = cache.commitMeasurement(
    plan2,
    {
      quotes: [{ edgeId: "edgeB", amountIn: 100n, amountOut: 300n }],
      attemptedEdgeIds: ["edgeB"],
      failedEdgeIds: [],
      deferredEdgeIds: [],
      cappedEdgeIds: ["edgeA"],
      round2Ms: 1,
    },
    expand,
    now + 100,
  )!;
  assert.deepEqual(ov2Capped.quotes.map((q) => q.edgeId), ["edgeB"]);
  assert.equal(ov2Capped.disabledEdgeIds.includes("edgeA"), true, "capped stale-<chain> edge MUST be disabled");

  // Also test <chain> -> explicit ZERO_WORD override -> MUST MISS!
  const snap3 = src.ingestMessage(
    {
      venues: [
        {
          maker: "MakerB",
          quoteAddress: POOL_B,
          blockNumber,
          timestamp: now + 200,
          pricedAddresses: [POOL_B],
          stateOverride: { [ADDR_B]: { stateDiff: { [SLOT_C]: ZERO_WORD } } },
        },
      ],
    },
    now + 200,
  )!;
  const plan3 = cache.prepareSnapshot({
    snapshot: snap3,
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan3.status, "ready");
  if (plan3.status !== "ready") throw new Error("expected ready");
  assert.equal(plan3.dirtyPricedEdgeIds.includes("edgeA"), true, "<chain> -> 0x00..00 must miss");
});

test("Invariant 5: unwitnessedEdgeIds, empty witnessedSlots, and missing witnessedSlots fail closed to depDigest (while witnessed failed probes reuse witness & stay disabled)", () => {
  const cache = new PropAmmBlockQuoteCache();
  const expand = (ids: Iterable<string>) => new Set(ids);
  const resolveAddrs = (addrs: readonly string[]) => ({
    edgeIds: addrs.some((a) => a.toLowerCase() === FEEDER_DA7A)
      ? [
          "edgeUnwitnessed",
          "edgeEmpty",
          "edgeMissing",
          "edgeFailedUnwitnessed",
          "edgeFailedMissing",
          "edgeFailedWitnessed",
          "edgeValid",
        ]
      : [],
    skippedBlockMismatch: false,
  });

  const makeSnap = (seq: number, slots: Record<string, string>) => {
    const diff: SanitizedStateDiffOverrides = Object.freeze({
      [FEEDER_DA7A]: Object.freeze(slots),
    });
    const digest = computeStateDiffDigest(diff);
    return makeManualSnapshot({
      seq,
      mergedStateDiff: diff,
      venues: [
        {
          venueKey: "v1",
          quoteAddress: FEEDER_DA7A,
          maker: "M1",
          pricedAddresses: [],
          stateDiffAddresses: [FEEDER_DA7A],
          stateDiff: diff,
          inputDigest: digest,
          updatedAtMs: BASE_HEAD.timestamp * 1_000 + seq * 100,
          expiresAtMs: BASE_HEAD.timestamp * 1_000 + 10_000,
        },
      ],
      pricedAddresses: [],
      stateDiffAddresses: [FEEDER_DA7A],
    });
  };

  // Frame 1: SLOT_A = VAL_1, SLOT_B = VAL_B1
  const snap1 = makeSnap(1, { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B1 });
  const plan1 = cache.prepareSnapshot({
    snapshot: snap1,
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan1.status, "ready");
  if (plan1.status !== "ready") throw new Error("expected ready");

  cache.commitMeasurement(
    plan1,
    {
      quotes: [
        { edgeId: "edgeUnwitnessed", amountIn: 100n, amountOut: 110n },
        { edgeId: "edgeEmpty", amountIn: 100n, amountOut: 120n },
        { edgeId: "edgeMissing", amountIn: 100n, amountOut: 130n },
        { edgeId: "edgeValid", amountIn: 100n, amountOut: 140n },
      ],
      attemptedEdgeIds: [
        "edgeUnwitnessed",
        "edgeEmpty",
        "edgeMissing",
        "edgeFailedUnwitnessed",
        "edgeFailedMissing",
        "edgeFailedWitnessed",
        "edgeValid",
      ],
      failedEdgeIds: ["edgeFailedUnwitnessed", "edgeFailedMissing", "edgeFailedWitnessed"],
      deferredEdgeIds: [],
      cappedEdgeIds: [],
      round2Ms: 2,
      // Entries in unwitnessedEdgeIds MUST ignore witnessedSlotsByEdgeId for both quoted and failed probes!
      witnessedSlotsByEdgeId: new Map([
        ["edgeUnwitnessed", [[FEEDER_DA7A, SLOT_A]]],
        ["edgeEmpty", []],
        ["edgeFailedUnwitnessed", [[FEEDER_DA7A, SLOT_A]]],
        ["edgeFailedWitnessed", [[FEEDER_DA7A, SLOT_A]]],
        ["edgeValid", [[FEEDER_DA7A, SLOT_A]]],
      ]),
      unwitnessedEdgeIds: ["edgeUnwitnessed", "edgeFailedUnwitnessed"],
      failureKindByEdgeId: new Map([
        ["edgeFailedUnwitnessed", "revert"],
        ["edgeFailedMissing", "revert"],
        ["edgeFailedWitnessed", "revert"],
      ]),
      touchedAccountsByEdgeId: new Map([
        ["edgeFailedUnwitnessed", [FEEDER_DA7A]],
        ["edgeFailedMissing", [FEEDER_DA7A]],
        ["edgeFailedWitnessed", [FEEDER_DA7A]],
      ]),
    },
    expand,
  );

  // Frame 1b: identical snapshot -> depDigest/witness hits for all 4 quoted + witness-backed deterministic revert;
  // unwitnessed/empty-witness failed probes MUST NOT poison the cache even on unchanged depDigest (v2.5 Revert 3-guard).
  const planSame = cache.prepareSnapshot({
    snapshot: snap1,
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(planSame.status, "ready");
  if (planSame.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(
    [...planSame.dirtyStateDiffEdgeIds].sort(),
    ["edgeFailedMissing", "edgeFailedUnwitnessed"],
  );
  assert.equal(planSame.preCachedQuotes.length, 4);
  assert.equal(planSame.disabledEdgeIds.includes("edgeFailedWitnessed"), true);
  assert.equal(cache.witnessCacheHits, 0, "exact depDigest match must not count as witnessCacheHit");

  // Frame 2: mutate unrelated SLOT_B -> edgeValid (quoted) and edgeFailedWitnessed (failed, stays disabled!)
  // hit via witness, while all unwitnessed/empty/missing quoted & failed edges MUST fail closed and re-probe!
  const snap2 = makeSnap(2, { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B2 });
  const plan2 = cache.prepareSnapshot({
    snapshot: snap2,
    head: BASE_HEAD,
    graphGeneration: 1,
    expandRelatedEdgeIds: expand,
    resolveEdgesForAddresses: resolveAddrs,
  });
  assert.equal(plan2.status, "ready");
  if (plan2.status !== "ready") throw new Error("expected ready");
  assert.deepEqual(plan2.preCachedQuotes.map((q) => q.edgeId), ["edgeValid"]);
  assert.equal(
    plan2.disabledEdgeIds.includes("edgeFailedWitnessed"),
    true,
    "witness-cached failed edge must remain disabled and never leak into preCachedQuotes",
  );
  assert.deepEqual(
    [...plan2.dirtyStateDiffEdgeIds].sort(),
    ["edgeEmpty", "edgeFailedMissing", "edgeFailedUnwitnessed", "edgeMissing", "edgeUnwitnessed"],
    "unwitnessed/empty/missing quoted & failed edges MUST fail closed to depDigest",
  );
  assert.equal(cache.witnessCacheHits, 2);
});

test("Invariant 6: venue withdrawal, !isPriced shared withdrawal, conflictingAddresses, feeRecipient change, and head.hash change all invalidate", () => {
  const now = BASE_HEAD.timestamp * 1_000;
  const blockNumber = BASE_HEAD.number + 1;
  const expand = (ids: Iterable<string>) => new Set(ids);

  // 6a. Venue withdrawal drops edge from activeCandidateSet and deletes its witness (even on later re-entry)
  {
    const src = new BuilderStateStreamSource({ strictWireProtocol: true });
    const cache = new PropAmmBlockQuoteCache();
    const edgeMap = new Map<string, readonly string[]>([
      [POOL_A, ["edgeA"]],
      [POOL_B, ["edgeB"]],
      [FEEDER_DA7A, ["edgeDiffShared"]],
    ]);
    const resolveAddrs = (addrs: readonly string[]) => ({
      edgeIds: addrs.flatMap((a) => edgeMap.get(a.toLowerCase()) ?? []),
      skippedBlockMismatch: false,
    });

    const snap1 = src.ingestMessage(
      {
        venues: [
          {
            maker: "MakerA",
            quoteAddress: POOL_A,
            blockNumber,
            timestamp: now,
            pricedAddresses: [POOL_A],
            stateOverride: {
              [POOL_A]: { stateDiff: { [SLOT_A]: VAL_1 } },
              [FEEDER_DA7A]: { stateDiff: { [SLOT_A]: VAL_1 } },
            },
          },
          {
            maker: "MakerB",
            quoteAddress: POOL_B,
            blockNumber,
            timestamp: now,
            pricedAddresses: [POOL_B],
            stateOverride: {
              [FEEDER_DA7A]: { stateDiff: { [SLOT_B]: VAL_B1 } },
            },
          },
        ],
      },
      now,
    )!;
    const p1 = cache.prepareSnapshot({
      snapshot: snap1,
      head: BASE_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(p1.status, "ready");
    if (p1.status !== "ready") throw new Error("expected ready");
    cache.commitMeasurement(
      p1,
      {
        quotes: [
          { edgeId: "edgeA", amountIn: 100n, amountOut: 200n },
          { edgeId: "edgeB", amountIn: 100n, amountOut: 210n },
          { edgeId: "edgeDiffShared", amountIn: 100n, amountOut: 220n },
        ],
        attemptedEdgeIds: ["edgeA", "edgeB", "edgeDiffShared"],
        failedEdgeIds: [],
        deferredEdgeIds: [],
        cappedEdgeIds: [],
        round2Ms: 1,
        witnessedSlotsByEdgeId: new Map([
          ["edgeA", [[POOL_A, SLOT_A]]],
          ["edgeB", [[FEEDER_DA7A, SLOT_B]]],
          ["edgeDiffShared", [[FEEDER_DA7A, SLOT_A]]],
        ]),
      },
      expand,
      now,
    );

    // Withdraw MakerB -> edgeB is dropped & disabled, AND diff-only edgeDiffShared (on withdrawn shared FEEDER_DA7A) MUST re-probe!
    const snapWithdrawB = src.ingestMessage(
      { venues: [{ maker: null, quoteAddress: POOL_B, blockNumber }] },
      now + 100,
    )!;
    const p2 = cache.prepareSnapshot({
      snapshot: snapWithdrawB,
      head: BASE_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(p2.status, "ready");
    if (p2.status !== "ready") throw new Error("expected ready");
    assert.equal(p2.disabledEdgeIds.includes("edgeB"), true, "withdrawn edgeB must be disabled");
    assert.deepEqual(p2.dirtyStateDiffEdgeIds, ["edgeDiffShared"], "!isPriced edge on withdrawn shared address must be deleted and re-probed");
    assert.deepEqual(p2.preCachedQuotes.map((q) => q.edgeId), ["edgeA"]);

    // Re-add MakerB with identical slot -> edgeB was deleted on withdrawal, so MUST re-probe!
    const snapReaddB = src.ingestMessage(
      {
        venues: [
          {
            maker: "MakerB",
            quoteAddress: POOL_B,
            blockNumber,
            timestamp: now + 200,
            pricedAddresses: [POOL_B],
            stateOverride: { [FEEDER_DA7A]: { stateDiff: { [SLOT_B]: VAL_B1 } } },
          },
        ],
      },
      now + 200,
    )!;
    const p3 = cache.prepareSnapshot({
      snapshot: snapReaddB,
      head: BASE_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(p3.status, "ready");
    if (p3.status !== "ready") throw new Error("expected ready");
    assert.equal(p3.dirtyPricedEdgeIds.includes("edgeB"), true, "re-added withdrawn edgeB must miss");
  }

  // 6b. conflictingAddresses invalidates and disables witnessed edges
  {
    const cache = new PropAmmBlockQuoteCache();
    const resolveAddrs = (addrs: readonly string[]) => ({
      edgeIds: addrs.some((a) => a.toLowerCase() === POOL_A) ? ["edgeA"] : [],
      skippedBlockMismatch: false,
    });
    const diff: SanitizedStateDiffOverrides = Object.freeze({
      [POOL_A]: Object.freeze({ [SLOT_A]: VAL_1 }),
    });
    const digest = computeStateDiffDigest(diff);
    const baseVenue = {
      venueKey: `quote:${POOL_A}`,
      quoteAddress: POOL_A,
      maker: "MakerA",
      pricedAddresses: [POOL_A],
      stateDiffAddresses: [POOL_A],
      stateDiff: diff,
      inputDigest: digest,
      updatedAtMs: now,
      expiresAtMs: now + 5_000,
    };
    const p1 = cache.prepareSnapshot({
      snapshot: makeManualSnapshot({
        seq: 1,
        mergedStateDiff: diff,
        venues: [baseVenue],
        pricedAddresses: [POOL_A],
        stateDiffAddresses: [POOL_A],
        feeRecipient: FEE_RECIPIENT_A,
      }),
      head: BASE_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(p1.status, "ready");
    if (p1.status !== "ready") throw new Error("expected ready");
    cache.commitMeasurement(
      p1,
      {
        quotes: [{ edgeId: "edgeA", amountIn: 100n, amountOut: 200n }],
        attemptedEdgeIds: ["edgeA"],
        failedEdgeIds: [],
        deferredEdgeIds: [],
        cappedEdgeIds: [],
        round2Ms: 1,
        witnessedSlotsByEdgeId: new Map([["edgeA", [[POOL_A, SLOT_A]]]]),
      },
      expand,
      now,
    );

    // Direct witnessMatchesSnapshot check rejects mismatched feeRecipient
    assert.equal(
      witnessMatchesSnapshot(
        { feeRecipient: FEE_RECIPIENT_A, slots: [[POOL_A, SLOT_A]], values: [VAL_1] },
        diff,
        FEE_RECIPIENT_B,
      ),
      false,
    );

    // Conflicting address -> edgeA deleted, NOT preCached, NOT dirty, IS disabled!
    const pConflict = cache.prepareSnapshot({
      snapshot: makeManualSnapshot({
        seq: 2,
        mergedStateDiff: diff,
        venues: [baseVenue],
        pricedAddresses: [POOL_A],
        stateDiffAddresses: [POOL_A],
        withdrawnAddresses: [POOL_A],
        conflictingAddresses: [POOL_A],
        feeRecipient: FEE_RECIPIENT_A,
      }),
      head: BASE_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(pConflict.status, "ready");
    if (pConflict.status !== "ready") throw new Error("expected ready");
    assert.deepEqual(pConflict.preCachedQuotes, []);
    assert.deepEqual(pConflict.dirtyPricedEdgeIds, []);
    assert.equal(pConflict.disabledEdgeIds.includes("edgeA"), true);

    // Next frame after conflict clears -> edgeA MUST re-probe (was deleted on conflict)!
    const pAfterConflict = cache.prepareSnapshot({
      snapshot: makeManualSnapshot({
        seq: 3,
        mergedStateDiff: diff,
        venues: [baseVenue],
        pricedAddresses: [POOL_A],
        stateDiffAddresses: [POOL_A],
        feeRecipient: FEE_RECIPIENT_A,
      }),
      head: BASE_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(pAfterConflict.status, "ready");
    if (pAfterConflict.status !== "ready") throw new Error("expected ready");
    assert.deepEqual(pAfterConflict.dirtyPricedEdgeIds, ["edgeA"]);
    cache.commitMeasurement(
      pAfterConflict,
      {
        quotes: [{ edgeId: "edgeA", amountIn: 100n, amountOut: 200n }],
        attemptedEdgeIds: ["edgeA"],
        failedEdgeIds: [],
        deferredEdgeIds: [],
        cappedEdgeIds: [],
        round2Ms: 1,
        witnessedSlotsByEdgeId: new Map([["edgeA", [[POOL_A, SLOT_A]]]]),
      },
      expand,
      now + 200,
    );

    // feeRecipient change -> scopeKey clears cache -> MISS!
    const pFeeChange = cache.prepareSnapshot({
      snapshot: makeManualSnapshot({
        seq: 4,
        mergedStateDiff: diff,
        venues: [baseVenue],
        pricedAddresses: [POOL_A],
        stateDiffAddresses: [POOL_A],
        feeRecipient: FEE_RECIPIENT_B,
      }),
      head: BASE_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(pFeeChange.status, "ready");
    if (pFeeChange.status !== "ready") throw new Error("expected ready");
    assert.deepEqual(pFeeChange.dirtyPricedEdgeIds, ["edgeA"], "feeRecipient change must invalidate cache");
    assert.deepEqual(pFeeChange.preCachedQuotes, []);
    cache.commitMeasurement(
      pFeeChange,
      {
        quotes: [{ edgeId: "edgeA", amountIn: 100n, amountOut: 205n }],
        attemptedEdgeIds: ["edgeA"],
        failedEdgeIds: [],
        deferredEdgeIds: [],
        cappedEdgeIds: [],
        round2Ms: 1,
        witnessedSlotsByEdgeId: new Map([["edgeA", [[POOL_A, SLOT_A]]]]),
      },
      expand,
      now + 300,
    );

    // head.hash change (same block number reorg) -> scopeKey clears cache -> MISS!
    const reorgHead: BackrunBlockHeader = { ...BASE_HEAD, hash: "0x" + "bb".repeat(32) };
    const pReorg = cache.prepareSnapshot({
      snapshot: makeManualSnapshot({
        seq: 5,
        mergedStateDiff: diff,
        venues: [baseVenue],
        pricedAddresses: [POOL_A],
        stateDiffAddresses: [POOL_A],
        feeRecipient: FEE_RECIPIENT_B,
      }),
      head: reorgHead,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(pReorg.status, "ready");
    if (pReorg.status !== "ready") throw new Error("expected ready");
    assert.deepEqual(pReorg.dirtyPricedEdgeIds, ["edgeA"], "head.hash reorg must invalidate cache");
    assert.deepEqual(pReorg.preCachedQuotes, []);
  }
});

test("Invariant 7: evaluateStateStreamSnapshot uses snapshot.stateDiffDigest without recomputing computeStateDiffDigest and publishes witness-reused quotes", async () => {
  const headHash100 = "0x" + "10".repeat(32);
  const parentHash99 = "0x" + "09".repeat(32);
  const edgeId = "propamm-witness-edge-1";
  const tokenEdge: TokenEdge = Object.freeze({
    id: edgeId,
    canonicalEdgeId: edgeId as TokenEdge["canonicalEdgeId"],
    instanceKey: `${POOL_A}:0x9908fc8b`,
    adapterId: "selector-9908fc8b",
    target: POOL_A,
    tokenIn: ADDR.WETH.toLowerCase(),
    tokenOut: TOKEN_A,
    conversion: true,
    leavesStandingPosition: false,
    slotKind: "swap",
    protocolAction: "swap",
  } as unknown as TokenEdge);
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
  const backrunHead100: BackrunBlockHeader = {
    number: head100.number,
    hash: head100.hash,
    parentHash: head100.parentHash,
    timestamp: head100.timestamp,
    gasLimit: head100.gasLimit,
    gasUsed: head100.gasUsed,
    baseFeePerGas: head100.baseFeePerGas ?? 0n,
  };
  const snap100: BlockScanStateSnapshot = {
    sourceBlock: 100,
    sourceBlockHash: headHash100,
    generation: 1,
    graph: {
      id: "test-graph:100",
      edges: [tokenEdge],
    },
    effectiveMids: {
      complete: true,
      source: { number: 100, hash: headHash100, generation: 1 },
      rows: new Map([
        [
          edgeId,
          {
            edgeId,
            amountIn: E18,
            amountOut: 2_000n * 10n ** 6n,
            sourceBlock: 100,
            sourceBlockHash: headHash100,
          },
        ],
      ]),
    },
  } as unknown as BlockScanStateSnapshot;

  const passiveResolver = Object.assign(() => [], {
    passiveStateKeys: (addrs: readonly string[]) =>
      addrs.some((a) => a.toLowerCase() === POOL_A) ? [edgeId] : [],
  });
  const scheduler = new RethTransportScheduler({ capacity: 4, producerReserved: 1 });
  const mockRuntime = {
    sqlProducer: { trials: { ids: new Set<string>() }, flashTokens: [] as string[] },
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
    latestPricingSnapshot: () => snap100,
    onPricingPublished: () => () => {},
    headerFor: (h: string) => (h.toLowerCase() === headHash100 ? head100 : undefined),
    strictRuntimeRoot: () => ({ resolveBlockTouchedStateKeys: passiveResolver }),
    openExecutionLegSession: () => ({
      source: { number: 100, hash: headHash100, generation: 1 },
      executor: EXECUTOR,
      prepareEdges: async () => {},
      isPrepared: () => true,
      preparedCount: () => 1,
      preparedEdgeIds: () => [edgeId],
      sessionFor: () => undefined,
      close: async () => {},
    }),
    strictSessionFor: async () => ({
      fundingChoices: () => [],
      fundingLiquidityView: () => ({ borrowable: () => 0n, source: () => null }),
    }),
  } as unknown as Parameters<typeof createBackrunVictimRuntime>[0]["runtime"];
  const mockProvider = { getCode: async () => "0x" } as unknown as ethers.JsonRpcProvider;

  const evalInputs: Array<{ readonly priced: readonly string[]; readonly preCached: readonly string[] }> = [];
  const origEvaluateStateOverride = VictimOverlayEvaluator.prototype.evaluateStateOverride;
  VictimOverlayEvaluator.prototype.evaluateStateOverride = async function stubEvaluateStateOverride(
    input,
  ): Promise<BackrunEvaluationReport> {
    evalInputs.push({
      priced: [...input.pricedEdgeIds],
      preCached: (input.preCachedQuotes ?? []).map((q) => q.edgeId),
    });
    if (input.pricedEdgeIds.length > 0) {
      input.onRound2Measured?.({
        quotes: input.pricedEdgeIds.map((id) => ({
          edgeId: id,
          amountIn: E18,
          amountOut: 2_050n * 10n ** 6n,
        })),
        attemptedEdgeIds: [...input.pricedEdgeIds],
        failedEdgeIds: [],
        deferredEdgeIds: [],
        cappedEdgeIds: [],
        round2Ms: 1,
        witnessedSlotsByEdgeId: new Map([[edgeId, [[POOL_A, SLOT_A]]]]),
      });
    } else {
      input.onRound2Measured?.({
        quotes: [],
        attemptedEdgeIds: [],
        failedEdgeIds: [],
        deferredEdgeIds: [],
        cappedEdgeIds: [],
        round2Ms: 0,
      });
    }
    return {
      victimTxHash: ethers.id(`ss:${input.snapshotSeq}`),
      outcome: "no_overlay_cycles",
      targetBlock: input.head.number + 1,
      timingsMs: { total: 1, round1: 0, round2: 0, enumerate: 0, round3a: 0 },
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
      stateStreamR2LocalMode: "off",
      stateStreamR3aLocalMode: "off",
      graphSessionFactory: createStubNativeGraphSession,
      log: () => {},
    });
    await victimRuntime.ready();
    await victimRuntime.settled();

    const makeSnap = (opts: {
      readonly seq: number;
      readonly stateDiffDigest: string;
      readonly poolSlots: Record<string, string>;
      readonly venueDigest: string;
    }): BuilderStateStreamSnapshot => {
      const merged: SanitizedStateDiffOverrides = Object.freeze({
        [POOL_A]: Object.freeze(opts.poolSlots),
      });
      const expiresAtMs = Date.now() + 10_000;
      return {
        streamName: "bombora",
        wsUrl: "wss://mock.bombora",
        connectionEpoch: 1,
        seq: opts.seq,
        targetBlock: 101,
        targetSlot: 1001,
        feeRecipient: FEE_RECIPIENT_A,
        hasTrustedMetadata: true,
        receivedAtMs: Date.now(),
        earliestExpiresAtMs: expiresAtMs,
        activeVenueCount: 1,
        venues: [
          {
            venueKey: `quote:${POOL_A}`,
            quoteAddress: POOL_A,
            maker: "M1",
            pricedAddresses: [POOL_A],
            stateDiffAddresses: [POOL_A],
            stateDiff: merged,
            inputDigest: opts.venueDigest,
            updatedAtMs: Date.now(),
            expiresAtMs,
          },
        ],
        pricedAddresses: [POOL_A],
        stateDiffAddresses: [POOL_A],
        withdrawnAddresses: [],
        conflictingAddresses: [],
        mergedStateDiff: merged,
        stateDiffDigest: opts.stateDiffDigest,
        slotCount: Object.keys(opts.poolSlots).length,
        venueInputDigests: { [`quote:${POOL_A}`]: opts.venueDigest },
      };
    };

    // Frame 1: probes edgeId with witness (POOL_A, SLOT_A) = VAL_1 and explicit stateDiffDigest "custom-digest-1"
    const r1 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnap({
        seq: 1,
        stateDiffDigest: "custom-digest-1",
        poolSlots: { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B1 },
        venueDigest: "vdig-1",
      }),
      head: backrunHead100,
    });
    assert.equal(r1.shortCircuitedEmptyFrame, undefined);
    assert.equal(evalInputs.length, 1);
    assert.deepEqual(evalInputs[0], { priced: [edgeId], preCached: [] });

    // Frame 2: IDENTICAL mergedStateDiff & stateDiffDigest "custom-digest-1" -> short-circuits!
    const r2 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnap({
        seq: 2,
        stateDiffDigest: "custom-digest-1",
        poolSlots: { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B1 },
        venueDigest: "vdig-1",
      }),
      head: backrunHead100,
    });
    assert.equal(r2.shortCircuitedEmptyFrame, true);
    assert.equal(evalInputs.length, 1);

    // Frame 3: IDENTICAL mergedStateDiff, DIFFERENT snapshot.stateDiffDigest ("custom-digest-3") ->
    // MUST NOT short-circuit! Proves evaluateStateStreamSnapshot trusts input.snapshot.stateDiffDigest
    // directly instead of recomputing computeStateDiffDigest(input.snapshot.mergedStateDiff)!
    const r3 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnap({
        seq: 3,
        stateDiffDigest: "custom-digest-3",
        poolSlots: { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B1 },
        venueDigest: "vdig-1",
      }),
      head: backrunHead100,
    });
    assert.equal(r3.shortCircuitedEmptyFrame, undefined, "changing snapshot.stateDiffDigest must bypass short-circuit");
    assert.equal(evalInputs.length, 2);
    assert.deepEqual(evalInputs[1], { priced: [], preCached: [edgeId] });

    // Frame 4: mutate UNWATCHED SLOT_B (new venueDigest + new stateDiffDigest) -> witness cache HIT (0 dirty probes!)
    // and published overlay STILL retains edgeId in quotes with 0 disabled edges!
    const r4 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnap({
        seq: 4,
        stateDiffDigest: "custom-digest-4",
        poolSlots: { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B2 },
        venueDigest: "vdig-4",
      }),
      head: backrunHead100,
    });
    assert.equal(r4.shortCircuitedEmptyFrame, undefined);
    assert.equal(evalInputs.length, 3);
    assert.deepEqual(evalInputs[2], { priced: [], preCached: [edgeId] });
    assert.equal(victimRuntime.propAmmCache.witnessCacheHits, 1);
    const ov4 = victimRuntime.getFreshBlockPropAmmOverlay(backrunHead100, { streamName: "bombora" });
    assert.ok(ov4);
    assert.deepEqual(ov4.quotes.map((q) => q.edgeId), [edgeId]);
    assert.deepEqual(ov4.disabledEdgeIds, []);
  } finally {
    VictimOverlayEvaluator.prototype.evaluateStateOverride = origEvaluateStateOverride;
    await victimRuntime?.shutdown();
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

    const cache = new PropAmmBlockQuoteCache();
    const expand = (ids: Iterable<string>) => new Set(ids);
    const resolveAddrs = (addrs: readonly string[]) => ({
      edgeIds: addrs.some((a) => a.toLowerCase() === FEEDER_DA7A) ? [...ALL_EDGES] : [],
      skippedBlockMismatch: false,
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

    // --- FRAME 1: Probe all 6 edges through real EthSimulateV1Simulator -> VictimOverlayEvaluator -> PropAmmBlockQuoteCache ---
    const snap1 = makeSnap(1, { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B1, [SLOT_C]: VAL_3 });
    const plan1 = cache.prepareSnapshot({
      snapshot: snap1,
      head: E2E_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(plan1.status, "ready");
    if (plan1.status !== "ready") throw new Error("expected ready");
    currentProbeOrder = [...plan1.dirtyPricedEdgeIds] as TestEdgeId[];

    let measured1: Round2ProbeMeasurement | undefined;
    const eval1 = await evaluator.evaluateStateOverride({
      streamName: "bombora",
      snapshotSeq: 1,
      head: E2E_HEAD,
      stateDiff: snap1.mergedStateDiff,
      pricedEdgeIds: plan1.dirtyPricedEdgeIds,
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

    const ov1 = cache.commitMeasurement(plan1, measured1, expand)!;
    assert.deepEqual(ov1.quotes.map((q) => q.edgeId), ["edge_quoted"]);
    assert.deepEqual([...ov1.disabledEdgeIds].sort(), [
      "edge_det_inner_rev",
      "edge_det_outer_rev",
      "edge_near_gas",
      "edge_unverified_outer_halt",
      "edge_zero",
    ]);

    // --- FRAME 2: Mutate unrelated SLOT_B (changes depDigest for all 6 edges; watched SLOT_A & SLOT_C unchanged!) ---
    const snap2 = makeSnap(2, { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B2, [SLOT_C]: VAL_3 });
    const plan2 = cache.prepareSnapshot({
      snapshot: snap2,
      head: E2E_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(plan2.status, "ready");
    if (plan2.status !== "ready") throw new Error("expected ready");

    // edge_quoted, edge_det_inner_rev (Case A), and edge_det_outer_rev (Case B) ALL hit witness cache (0 re-probe)!
    // edge_zero (zero_out), edge_near_gas, and edge_unverified_outer_halt MUST ALL re-probe!
    assert.deepEqual(plan2.preCachedQuotes.map((q) => q.edgeId), ["edge_quoted"]);
    assert.deepEqual(
      [...plan2.disabledEdgeIds].sort(),
      ["edge_det_inner_rev", "edge_det_outer_rev"],
      "verified deterministic Case A & Case B reverts must reuse failed-witness cache and stay disabled",
    );
    assert.deepEqual(
      [...plan2.dirtyPricedEdgeIds].sort(),
      ["edge_near_gas", "edge_unverified_outer_halt", "edge_zero"],
      "zero_out, nearGasCap, and unverified outer halt must NEVER be negative-cached",
    );

    // Execute Frame 2 probes through evaluator & verify Case A / Case B are NOT sent to MDBX!
    currentProbeOrder = [...plan2.dirtyPricedEdgeIds] as TestEdgeId[];
    await evaluator.evaluateStateOverride({
      streamName: "bombora",
      snapshotSeq: 2,
      head: E2E_HEAD,
      stateDiff: snap2.mergedStateDiff,
      pricedEdgeIds: plan2.dirtyPricedEdgeIds,
      preCachedQuotes: plan2.preCachedQuotes,
      disabledOverlayEdgeIds: plan2.disabledEdgeIds,
      blockFeeRecipient: FEE_RECIPIENT_A,
    });
    assert.deepEqual(
      [...(mdbxBatchesSeen[1] ?? [])].sort(),
      ["edge_near_gas", "edge_unverified_outer_halt", "edge_zero"],
      "Frame 2 must NOT re-probe cached deterministic reverts",
    );

    // --- FRAME 3a/3b/3c/3d: Non-storage account overrides (balance, nonce, code, stateClear) on touchedAccounts ---
    // 3a: balance override on ADDR_B -> invalidates edge_det_inner_rev immediately (while edge_det_outer_rev stays cached!)
    const planBalance = cache.prepareSnapshot({
      snapshot: makeSnap(3, { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B2, [SLOT_C]: VAL_3 }, {
        [ADDR_B]: Object.freeze({ balance: "0x1000" }),
      }),
      head: E2E_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(planBalance.status, "ready");
    if (planBalance.status !== "ready") throw new Error("expected ready");
    assert.equal(
      planBalance.dirtyPricedEdgeIds.includes("edge_det_inner_rev"),
      true,
      "balance override on touchedAccount ADDR_B must invalidate Case A revert witness",
    );
    assert.equal(
      planBalance.disabledEdgeIds.includes("edge_det_outer_rev"),
      true,
      "untouched Case B revert witness must remain cached when only ADDR_B balance changes",
    );

    // 3b: nonce override on ADDR_B -> invalidates edge_det_inner_rev immediately
    const planNonce = cache.prepareSnapshot({
      snapshot: makeSnap(4, { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B2, [SLOT_C]: VAL_3 }, {
        [ADDR_B]: Object.freeze({ nonce: "0x7" }),
      }),
      head: E2E_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(planNonce.status, "ready");
    if (planNonce.status !== "ready") throw new Error("expected ready");
    assert.equal(
      planNonce.dirtyPricedEdgeIds.includes("edge_det_inner_rev"),
      true,
      "nonce override on touchedAccount ADDR_B must invalidate Case A revert witness",
    );

    // 3c: code override on ADDR_B -> invalidates edge_det_inner_rev immediately
    const planCode = cache.prepareSnapshot({
      snapshot: makeSnap(5, { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B2, [SLOT_C]: VAL_3 }, {
        [ADDR_B]: Object.freeze({ code: "0x60006000fd" }),
      }),
      head: E2E_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(planCode.status, "ready");
    if (planCode.status !== "ready") throw new Error("expected ready");
    assert.equal(
      planCode.dirtyPricedEdgeIds.includes("edge_det_inner_rev"),
      true,
      "code override on touchedAccount ADDR_B must invalidate Case A revert witness",
    );

    // 3d: stateClear override on POOL_B -> invalidates edge_det_outer_rev immediately (while edge_det_inner_rev stays cached!)
    const planStateClear = cache.prepareSnapshot({
      snapshot: makeSnap(6, { [SLOT_A]: VAL_1, [SLOT_B]: VAL_B2, [SLOT_C]: VAL_3 }, {
        [POOL_B]: Object.freeze({ stateClear: true }),
      }),
      head: E2E_HEAD,
      graphGeneration: 1,
      expandRelatedEdgeIds: expand,
      resolveEdgesForAddresses: resolveAddrs,
    });
    assert.equal(planStateClear.status, "ready");
    if (planStateClear.status !== "ready") throw new Error("expected ready");
    assert.equal(
      planStateClear.dirtyPricedEdgeIds.includes("edge_det_outer_rev"),
      true,
      "stateClear override on touchedAccount POOL_B must invalidate Case B revert witness",
    );
    assert.equal(
      planStateClear.disabledEdgeIds.includes("edge_det_inner_rev"),
      true,
      "untouched Case A revert witness must remain cached when only POOL_B stateClear is set",
    );
  } finally {
    rpcServer.closeAllConnections();
    await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
  }
});
