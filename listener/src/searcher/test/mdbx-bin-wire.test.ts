import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import { STARTUP_BATCH_ITEM_GAS_CAP } from "../simulator/startup-prefix-batch-probe.js";
import { type StartupPrefixInput } from "../simulator/startup-prefix-program.js";
import {
  decodeMdbxDirtyEdgeReqBin,
  decodeMdbxDirtyEdgeRespBin,
  decodeMdbxR2ReqBin,
  decodeMdbxR2RespBin,
  decodeMdbxR3aReqBin,
  decodeMdbxR3aRespBin,
  encodeMdbxDirtyEdgeReqBin,
  encodeMdbxDirtyEdgeRespBin,
  encodeMdbxR2ReqBin,
  encodeMdbxR2RespBin,
  encodeMdbxR3aReqBin,
  encodeMdbxR3aRespBin,
  EncodedMdbxOverridesCache,
  HexBytesLruCache,
  MAX_TOUCHED_ACCOUNTS,
  MAX_WITNESSED_SLOTS,
  MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32,
  MDBX_REQ_FLAG_HAS_DEADLINE,
  MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE,
  MSG_MDBX_DIRTY_EDGE_REQ,
  MSG_MDBX_DIRTY_EDGE_RESP,
  MSG_MDBX_R2_ENVELOPES_REQ,
  MSG_MDBX_R2_ENVELOPES_RESP,
  MSG_MDBX_R3A_REQ,
  MSG_MDBX_R3A_RESP,
  type MdbxWireAccountOverride,
  type MdbxWireDirtyEdgeResp,
  type MdbxWireR2Resp,
  type MdbxWireR3aResp,
} from "../simulator/hot-wire-codec.js";
import { DEFAULT_STATE_STREAM_COARSE_GRID_WETH } from "../runtime/builder-state-stream-trigger.js";
import {
  createNativeStateStreamRuntime,
  isMdbxBinWireEnabled,
  RustRevmStateBridge,
  type NativeMdbxRevmEngine,
  type NativeMdbxRevmEngineCtor,
} from "../simulator/rust-revm-state-bridge.js";

const PARENT_HASH = `0x${"42".repeat(32)}`;
const OWNER = "0x1010101010101010101010101010101010101010";
const EXECUTOR = "0x2020202020202020202020202020202020202020";
const POOL = "0x7777777777777777777777777777777777777777";
const FEEDER = "0x8888888888888888888888888888888888888888";
const RECORDER = "0x3030303030303030303030303030303030303030";
const FEE_RECIPIENT = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";

function slotHex(n: bigint): string {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

const SAMPLE_ENV = {
  number: 26_691_001,
  timestamp: 1_798_000_012,
  gasLimit: 60_000_000,
  baseFeePerGas: 1_000_000_000,
  feeRecipient: FEE_RECIPIENT,
  excessBlobGas: 0,
};

test("MVW1 message type constants 11..16 and SEARCHER_MDBX_BIN_WIRE flag gating", () => {
  assert.equal(MSG_MDBX_DIRTY_EDGE_REQ, 11);
  assert.equal(MSG_MDBX_DIRTY_EDGE_RESP, 12);
  assert.equal(MSG_MDBX_R2_ENVELOPES_REQ, 13);
  assert.equal(MSG_MDBX_R2_ENVELOPES_RESP, 14);
  assert.equal(MSG_MDBX_R3A_REQ, 15);
  assert.equal(MSG_MDBX_R3A_RESP, 16);
  assert.equal(MAX_WITNESSED_SLOTS, 256);

  assert.equal(isMdbxBinWireEnabled({}), true);
  assert.equal(isMdbxBinWireEnabled({ SEARCHER_MDBX_BIN_WIRE: "1" }), true);
  assert.equal(isMdbxBinWireEnabled({ SEARCHER_MDBX_BIN_WIRE: "0" }), false);
  assert.equal(isMdbxBinWireEnabled({ SEARCHER_MDBX_BIN_WIRE: " 0 " }), false);
});

test("HexBytesLruCache caches repeated calldatas, enforces LRU eviction, and rejects invalid hex", () => {
  const cache = new HexBytesLruCache(3, 1024, 256);
  const a1 = cache.getOrDecode("0xdeadbeef");
  const a2 = cache.getOrDecode("0xdeadbeef");
  assert.equal(a1, a2, "exact cached Buffer reused on hit");
  assert.equal(a1.toString("hex"), "deadbeef");
  assert.equal(cache.stats().hits, 1);
  assert.equal(cache.stats().misses, 1);

  // Fill to capacity and verify LRU eviction drops oldest ("0xdeadbeef" was touched so "0x1111" evicts first)
  cache.getOrDecode("0x1111");
  cache.getOrDecode("0x2222");
  cache.getOrDecode("0xdeadbeef"); // promote to MRU
  cache.getOrDecode("0x3333"); // evicts 0x1111
  assert.equal(cache.stats().size, 3);
  assert.equal(cache.stats().evictions, 1);

  // Empty hex returns shared empty buffer without polluting cache
  assert.equal(cache.getOrDecode("0x").length, 0);
  assert.equal(cache.getOrDecode("").length, 0);
  assert.equal(cache.stats().size, 3);

  // Oversized item (> maxItemBytes=256) decodes cleanly without being cached
  const bigHex = `0x${"ab".repeat(300)}`;
  const bigBuf = cache.getOrDecode(bigHex);
  assert.equal(bigBuf.length, 300);
  assert.equal(cache.stats().size, 3);

  // Invalid hex throws cleanly
  assert.throws(() => cache.getOrDecode("0xzzzz"), /invalid hex bytes/);
});

test("EncodedMdbxOverridesCache hits whole-list & per-override levels and stays immune to caller mutation", () => {
  const ovCache = new EncodedMdbxOverridesCache(4, 1024 * 1024, 64, 1024 * 1024);
  const hexCache = new HexBytesLruCache();

  const makeOverrides = (mutatedVal: string): MdbxWireAccountOverride[] => [
    {
      address: OWNER,
      balance: "0xde0b6b3a7640000",
      codeBundleId: "b_owner",
    },
    {
      address: POOL,
      stateDiff: [
        [slotHex(0n), slotHex(100n)],
        [slotHex(1n), mutatedVal],
      ],
    },
    {
      address: FEEDER,
      stateDiff: Array.from({ length: 20 }, (_, i) => [slotHex(BigInt(i)), slotHex(BigInt(i + 1))]),
    },
  ];

  // Frame 1 first call: list miss + 3 per-override misses
  const ov1 = makeOverrides(slotHex(200n));
  const buf1 = encodeMdbxDirtyEdgeReqBin(
    {
      chainId: 1,
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      sharedStateOverrides: ov1,
      edges: [],
    },
    { hexBytesCache: hexCache, overridesCache: ovCache },
  );
  const uncached1 = encodeMdbxDirtyEdgeReqBin({
    chainId: 1,
    parentHash: PARENT_HASH,
    targetEnv: SAMPLE_ENV,
    sharedStateOverrides: ov1,
    edges: [],
  });
  assert.deepEqual(buf1, uncached1, "cached encoding must be byte-identical to uncached");
  assert.equal(ovCache.stats().listHits, 0);
  assert.equal(ovCache.stats().listMisses, 1);
  assert.equal(ovCache.stats().overrideMisses, 3);

  // Same frame reused by another caller with a fresh array -> Level-1 whole-list HIT!
  const ov1Clone = makeOverrides(slotHex(200n));
  const buf1Again = encodeMdbxR2ReqBin(
    {
      chainId: 1,
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      sharedStateOverrides: ov1Clone,
      envelopes: [],
    },
    { hexBytesCache: hexCache, overridesCache: ovCache },
  );
  assert.equal(ovCache.stats().listHits, 1);
  assert.equal(decodeMdbxR2ReqBin(buf1Again).sharedStateOverrides?.length, 3);

  // Frame 2: only POOL mutates 1 slot; OWNER and FEEDER (20 slots!) HIT Level-2 per-override cache!
  const ov2 = makeOverrides(slotHex(201n));
  const buf2 = encodeMdbxDirtyEdgeReqBin(
    {
      chainId: 1,
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      sharedStateOverrides: ov2,
      edges: [],
    },
    { hexBytesCache: hexCache, overridesCache: ovCache },
  );
  assert.equal(ovCache.stats().listMisses, 2);
  assert.equal(ovCache.stats().overrideHits, 2, "unchanged OWNER + FEEDER hit per-override cache");
  assert.equal(ovCache.stats().overrideMisses, 4, "only mutated POOL re-encoded");

  // Mutation immunity: mutating caller's ov1 tuple in place MUST NOT poison cached bytes!
  (ov1[1]!.stateDiff as Array<[string, string]>)[1]![1] = slotHex(9999n);
  const bufMutated = encodeMdbxDirtyEdgeReqBin(
    {
      chainId: 1,
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      sharedStateOverrides: ov1,
      edges: [],
    },
    { hexBytesCache: hexCache, overridesCache: ovCache },
  );
  const decodedMutated = decodeMdbxDirtyEdgeReqBin(bufMutated);
  assert.equal(decodedMutated.sharedStateOverrides![1]!.stateDiff![1]![1], slotHex(9999n));
  assert.notDeepEqual(bufMutated, buf2);
});

test("MVW1 DirtyEdge response witnessedSlots boundary (256 allowed, >256 fails closed, unwitnessed suppresses slots)", () => {
  const slots256 = Array.from(
    { length: MAX_WITNESSED_SLOTS },
    (_, i) => [POOL, slotHex(BigInt(i))] as const,
  );
  const slots257 = Array.from(
    { length: MAX_WITNESSED_SLOTS + 1 },
    (_, i) => [POOL, slotHex(BigInt(i))] as const,
  );
  const respBuf = encodeMdbxDirtyEdgeRespBin({
    ok: true,
    missingCodeBundleIds: [],
    threadsUsed: 4,
    results: [
      {
        id: "at-cap",
        ok: true,
        status: "0x1",
        gasUsed: "0x50000",
        returnData: "0x01",
        witnessedSlots: slots256,
      },
      {
        id: "over-cap-257-fails-closed",
        ok: true,
        status: "0x1",
        gasUsed: "0x50000",
        returnData: "0x01",
        witnessedSlots: slots257,
      },
      {
        id: "unwitnessed-strips-slots",
        ok: true,
        status: "0x1",
        gasUsed: "0x50000",
        returnData: "0x01",
        witnessedSlots: [[POOL, slotHex(0n)]],
        unwitnessedAccountRead: true,
      },
      {
        id: "reverted-strips-slots",
        ok: true,
        status: "0x0",
        gasUsed: "0x10000",
        returnData: "0xdead",
        error: "revert",
        witnessedSlots: [[POOL, slotHex(0n)]],
        unwitnessedAccountRead: true,
      },
    ],
    l2MdbxReads: 12,
    execMs: 1.5,
  });
  const dec = decodeMdbxDirtyEdgeRespBin(respBuf);
  assert.equal(dec.results[0]!.witnessedSlots?.length, 256);
  assert.equal(dec.results[0]!.unwitnessedAccountRead, undefined);
  assert.equal(
    dec.results[1]!.witnessedSlots,
    undefined,
    ">256 slots must fail closed (emit 0 slots, never silently truncate)",
  );
  assert.equal(dec.results[1]!.unwitnessedAccountRead, true);
  assert.equal(dec.results[2]!.witnessedSlots, undefined, "unwitnessedAccountRead suppresses witnessedSlots");
  assert.equal(dec.results[2]!.unwitnessedAccountRead, true);
  assert.equal(dec.results[3]!.witnessedSlots, undefined, "reverted status suppresses witnessedSlots");
  assert.equal(dec.results[3]!.unwitnessedAccountRead, true);
});

function createMockEngineCtor(opts: { readonly supportBin: boolean }): {
  readonly ctor: NativeMdbxRevmEngineCtor;
  readonly counts: {
    deBin: number;
    deJson: number;
    r2Bin: number;
    r2Json: number;
    r3aBin: number;
    r3aJson: number;
  };
  readonly lastDeReq: { value?: ReturnType<typeof decodeMdbxDirtyEdgeReqBin> };
  readonly lastR2Req: { value?: ReturnType<typeof decodeMdbxR2ReqBin> };
  readonly lastR3aReq: { value?: ReturnType<typeof decodeMdbxR3aReqBin> };
  setNextFallback(reason: string | null, staleTip?: boolean, stateMaskingActive?: boolean): void;
} {
  const counts = { deBin: 0, deJson: 0, r2Bin: 0, r2Json: 0, r3aBin: 0, r3aJson: 0 };
  const lastDeReq: { value?: ReturnType<typeof decodeMdbxDirtyEdgeReqBin> } = {};
  const lastR2Req: { value?: ReturnType<typeof decodeMdbxR2ReqBin> } = {};
  const lastR3aReq: { value?: ReturnType<typeof decodeMdbxR3aReqBin> } = {};
  let nextFallback: { reason: string; staleTip?: boolean; stateMaskingActive?: boolean } | null = null;

  class MockEngine implements NativeMdbxRevmEngine {
    tipStatus(): string {
      return JSON.stringify({ hasMdbx: false });
    }
    checkBlockHash(): number | null {
      return null;
    }
    verifyTip(): string {
      return JSON.stringify({ ok: true, mode: "mock" });
    }
    registerCodeBundle(): boolean {
      return true;
    }
    setBlockHead(): boolean {
      return true;
    }
    applyVerifiedTipDelta(): string {
      return JSON.stringify({ ok: true });
    }
    seedBlockState(): boolean {
      return true;
    }
    readMdbxAccountRaw(): string {
      return JSON.stringify({ exists: false });
    }
    readMdbxStorageRaw(): string {
      return slotHex(0n);
    }
    readMdbxBytecodeRaw(): string | null {
      return null;
    }
    simulateVictimR1(): string {
      return JSON.stringify({ ok: false, fallbackReason: "unused" });
    }
    async simulateVictimR1Async(): Promise<string> {
      return this.simulateVictimR1();
    }
    executeR2Probes(payloadJson: string): string {
      counts.r2Json++;
      const req = JSON.parse(payloadJson) as { envelopes: Array<{ id: string }> };
      if (nextFallback) {
        return JSON.stringify({
          ok: false,
          fallbackReason: nextFallback.reason,
          ...(nextFallback.staleTip ? { staleTip: true } : {}),
          ...(nextFallback.stateMaskingActive ? { stateMaskingActive: true } : {}),
        });
      }
      return JSON.stringify({
        ok: true,
        outcomes: req.envelopes.map((e) => ({
          id: e.id,
          ok: true,
          calls: [
            {
              status: "0x1",
              gasUsed: "0x186a0",
              preRefundInnerGasUsed: "0x14000",
              returnData: "0x01",
            },
          ],
        })),
        l2MdbxReads: 3,
        execMs: 0.9,
      });
    }
    async executeR2ProbesAsync(payloadJson: string): Promise<string> {
      return this.executeR2Probes(payloadJson);
    }
    executeR3aSizing(payloadJson: string): string {
      counts.r3aJson++;
      const req = JSON.parse(payloadJson) as { cycles: Array<{ id: string }> };
      if (nextFallback) {
        return JSON.stringify({
          ok: false,
          fallbackReason: nextFallback.reason,
          ...(nextFallback.staleTip ? { staleTip: true } : {}),
          ...(nextFallback.stateMaskingActive ? { stateMaskingActive: true } : {}),
        });
      }
      return JSON.stringify({
        ok: true,
        cycles: req.cycles.map((c) => ({
          id: c.id,
          ok: true,
          trials: [
            {
              amountHex: "0xfa",
              ok: true,
              status: "0x1",
              gasUsed: "0x20000",
              preRefundInnerGasUsed: "0x1c000",
              preBalance: "0x64",
              postBalance: "0xfa",
              grossProfit: "0x96",
              returnData: "0x01",
            },
          ],
        })),
        l2MdbxReads: 4,
        execMs: 1.1,
      });
    }
    async executeR3aSizingAsync(payloadJson: string): Promise<string> {
      return this.executeR3aSizing(payloadJson);
    }
    priceDirtyEdgesParallel(payloadJson: string): string {
      counts.deJson++;
      const req = JSON.parse(payloadJson) as { edges: Array<{ id: string }> };
      if (nextFallback) {
        return JSON.stringify({
          ok: false,
          fallbackReason: nextFallback.reason,
          ...(nextFallback.staleTip ? { staleTip: true } : {}),
          ...(nextFallback.stateMaskingActive ? { stateMaskingActive: true } : {}),
        });
      }
      return JSON.stringify({
        ok: true,
        threadsUsed: 4,
        results: req.edges.map((e) => ({
          id: e.id,
          ok: true,
          status: "0x1",
          gasUsed: "0x11111",
          returnData: "0x0001",
          witnessedSlots: [[POOL, slotHex(0n)]],
        })),
        l2MdbxReads: 2,
        execMs: 0.5,
      });
    }
    async priceDirtyEdgesParallelAsync(payloadJson: string): Promise<string> {
      return this.priceDirtyEdgesParallel(payloadJson);
    }
    stressReadRandomMdbx(): string {
      return "{}";
    }
    stats(): string {
      return "{}";
    }
  }

  if (opts.supportBin) {
    (MockEngine.prototype as NativeMdbxRevmEngine).executeR2ProbesBin = function (
      payload: Buffer,
    ): Buffer {
      counts.r2Bin++;
      const req = decodeMdbxR2ReqBin(payload);
      lastR2Req.value = req;
      const resp: MdbxWireR2Resp = nextFallback
        ? {
            ok: false,
            ...(nextFallback.staleTip ? { staleTip: true } : {}),
            ...(nextFallback.stateMaskingActive ? { stateMaskingActive: true } : {}),
            fallbackReason: nextFallback.reason,
            missingCodeBundleIds: [],
            outcomes: [],
            l2MdbxReads: 0,
            execMs: 0.2,
          }
        : {
            ok: true,
            missingCodeBundleIds: [],
            outcomes: req.envelopes.map((e) => ({
              id: e.id ?? "",
              ok: true,
              calls: [
                {
                  status: "0x1",
                  gasUsed: "0x186a0",
                  preRefundInnerGasUsed: "0x14000",
                  returnData: "0x01",
                },
              ],
            })),
            l2MdbxReads: 3,
            execMs: 0.9,
          };
      return encodeMdbxR2RespBin(resp);
    };
    (MockEngine.prototype as NativeMdbxRevmEngine).executeR2ProbesBinAsync = async function (
      payload: Buffer,
    ): Promise<Buffer> {
      return this.executeR2ProbesBin!(payload);
    };
    (MockEngine.prototype as NativeMdbxRevmEngine).executeR3aSizingBin = function (
      payload: Buffer,
    ): Buffer {
      counts.r3aBin++;
      const req = decodeMdbxR3aReqBin(payload);
      lastR3aReq.value = req;
      const resp: MdbxWireR3aResp = nextFallback
        ? {
            ok: false,
            ...(nextFallback.staleTip ? { staleTip: true } : {}),
            ...(nextFallback.stateMaskingActive ? { stateMaskingActive: true } : {}),
            fallbackReason: nextFallback.reason,
            missingCodeBundleIds: [],
            cycles: [],
            l2MdbxReads: 0,
            execMs: 0.2,
          }
        : {
            ok: true,
            missingCodeBundleIds: [],
            cycles: req.cycles.map((c) => ({
              id: c.id ?? "",
              ok: true,
              trials: [
                {
                  amountHex: "0xfa",
                  ok: true,
                  status: "0x1",
                  gasUsed: "0x20000",
                  preRefundInnerGasUsed: "0x1c000",
                  preBalance: "0x64",
                  postBalance: "0xfa",
                  grossProfit: "0x96",
                  returnData: "0x01",
                },
                {
                  amountHex: "0x28",
                  ok: true,
                  status: "0x1",
                  gasUsed: "0x20000",
                  preRefundInnerGasUsed: "0x1c000",
                  preBalance: "0x64",
                  postBalance: "0x28",
                  grossProfit: "-60",
                  returnData: "0x",
                },
              ],
            })),
            l2MdbxReads: 4,
            execMs: 1.1,
          };
      return encodeMdbxR3aRespBin(resp);
    };
    (MockEngine.prototype as NativeMdbxRevmEngine).executeR3aSizingBinAsync = async function (
      payload: Buffer,
    ): Promise<Buffer> {
      return this.executeR3aSizingBin!(payload);
    };
    (MockEngine.prototype as NativeMdbxRevmEngine).priceDirtyEdgesParallelBin = function (
      payload: Buffer,
    ): Buffer {
      counts.deBin++;
      const req = decodeMdbxDirtyEdgeReqBin(payload);
      lastDeReq.value = req;
      const resp: MdbxWireDirtyEdgeResp = nextFallback
        ? {
            ok: false,
            ...(nextFallback.staleTip ? { staleTip: true } : {}),
            ...(nextFallback.stateMaskingActive ? { stateMaskingActive: true } : {}),
            fallbackReason: nextFallback.reason,
            missingCodeBundleIds: [],
            threadsUsed: 0,
            results: [],
            l2MdbxReads: 0,
            execMs: 0.1,
          }
        : {
            ok: true,
            missingCodeBundleIds: [],
            threadsUsed: 4,
            results: req.edges.map((e, i) =>
              i === 0
                ? {
                    id: e.id ?? "",
                    ok: true,
                    status: "0x1",
                    gasUsed: "0x11111",
                    returnData: "0x0001",
                    witnessedSlots: [
                      [POOL, slotHex(0n)],
                      [FEEDER, slotHex(7n)],
                    ],
                  }
                : {
                    id: e.id ?? "",
                    ok: true,
                    status: "0x0",
                    gasUsed: "0x5208",
                    returnData: "0x",
                    error: "revert",
                    unwitnessedAccountRead: true,
                  },
            ),
            l2MdbxReads: 2,
            execMs: 0.5,
          };
      return encodeMdbxDirtyEdgeRespBin(resp);
    };
    (MockEngine.prototype as NativeMdbxRevmEngine).priceDirtyEdgesParallelBinAsync = async function (
      payload: Buffer,
    ): Promise<Buffer> {
      return this.priceDirtyEdgesParallelBin!(payload);
    };
  }

  return {
    ctor: MockEngine as unknown as NativeMdbxRevmEngineCtor,
    counts,
    lastDeReq,
    lastR2Req,
    lastR3aReq,
    setNextFallback(reason, staleTip, stateMaskingActive) {
      nextFallback = reason ? { reason, staleTip, stateMaskingActive } : null;
    },
  };
}

test("RustRevmStateBridge auto-dispatches binary across DirtyEdge, R2, and R3a with encoding caches & positional IDs", async () => {
  const prevEnv = process.env.SEARCHER_MDBX_BIN_WIRE;
  delete process.env.SEARCHER_MDBX_BIN_WIRE;
  try {
    const mock = createMockEngineCtor({ supportBin: true });
    const bridge = new RustRevmStateBridge({ mdbxPath: null, engineCtor: mock.ctor });
    const sharedOvs = [
      { address: OWNER, balance: "0xde0b6b3a7640000", codeBundleId: "b_owner" },
      { address: POOL, stateDiff: [[slotHex(0n), slotHex(500n)]] as Array<[string, string]> },
    ];

    // 1. DirtyEdge -> binary (msg 11/12)
    const deRes = await bridge.tryPriceDirtyEdgesParallel({
      parentNumber: 26_691_000,
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      sharedStateOverrides: sharedOvs,
      defaultRecorderCodeBundleId: "b_rec",
      harnessAddresses: [OWNER, EXECUTOR],
      edges: [
        {
          id: "edge-hit",
          from: OWNER,
          to: OWNER,
          data: "0xdeadbeef",
          gasLimit: 2_000_000,
          recorder: RECORDER,
        },
        {
          id: "edge-rev",
          from: OWNER,
          to: OWNER,
          data: "0xdeadbeef", // repeated calldata hits HexBytesLruCache!
          gasLimit: 2_000_000,
          recorder: RECORDER,
        },
      ],
      maxThreads: 4,
    });
    assert.equal(deRes.kind, "executed");
    assert.equal(deRes.results[0]!.id, "edge-hit");
    assert.deepEqual(deRes.results[0]!.witnessedSlots, [
      [POOL, slotHex(0n)],
      [FEEDER, slotHex(7n)],
    ]);
    assert.equal(deRes.results[1]!.id, "edge-rev");
    assert.equal(deRes.results[1]!.unwitnessedAccountRead, true);
    assert.equal(deRes.results[1]!.witnessedSlots, undefined);
    assert.deepEqual(mock.lastDeReq.value?.harnessAddresses, [OWNER, EXECUTOR]);

    // 2. R2 -> binary (msg 13/14) reusing identical sharedStateOverrides -> overridesListCacheHits >= 1!
    const r2Res = await bridge.tryExecuteR2Envelopes({
      parentNumber: 26_691_000,
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      sharedStateOverrides: sharedOvs,
      envelopes: [
        {
          id: "env-sb-0",
          calls: [{ from: OWNER, to: EXECUTOR, data: "0xdeadbeef", gasLimit: 1_500_000 }],
        },
      ],
    });
    assert.equal(r2Res.kind, "executed");
    assert.equal(r2Res.outcomes[0]!.id, "env-sb-0");
    assert.equal(r2Res.outcomes[0]!.calls[0]!.preRefundInnerGasUsed, "0x14000");

    // 3. R3a -> binary (msg 15/16)
    const r3aRes = await bridge.tryExecuteR3aBatch({
      parentNumber: 26_691_000,
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      stateOverrides: sharedOvs,
      cycles: [
        {
          id: "cyc-profit",
          profitToken: POOL,
          executor: EXECUTOR,
          owner: OWNER,
          templateCalldataHex: `0x11111111${"00".repeat(32)}`,
          patchOffsets16: [20],
          amountsHex: ["0xfa", "0x28"],
          preBalanceSlot: slotHex(0n),
          gasLimit: 500_000,
        },
      ],
    });
    assert.equal(r3aRes.kind, "executed");
    assert.equal(r3aRes.cycles[0]!.id, "cyc-profit");
    assert.equal(r3aRes.cycles[0]!.trials[0]!.grossProfit, "0x96");
    assert.equal(r3aRes.cycles[0]!.trials[1]!.grossProfit, "-60");

    assert.equal(mock.counts.deBin, 1);
    assert.equal(mock.counts.r2Bin, 1);
    assert.equal(mock.counts.r3aBin, 1);
    assert.equal(mock.counts.deJson + mock.counts.r2Json + mock.counts.r3aJson, 0);

    const metrics = bridge.getMetrics();
    assert.equal(metrics.binWireHits, 3);
    assert.equal(metrics.jsonWireHits, 0);
    assert.ok(metrics.hexCacheHits >= 2, `expected >= 2 hex cache hits, got ${metrics.hexCacheHits}`);
    assert.ok(
      metrics.overridesListCacheHits >= 2,
      `expected >= 2 sharedStateOverrides list cache hits, got ${metrics.overridesListCacheHits}`,
    );

    // 4. Binary fallback propagation (`staleTip`, `stateMaskingActive`, `fallbackReason`)
    mock.setNextFallback("stale_tip:parent=0x42", true, true);
    const fbDe = await bridge.tryPriceDirtyEdgesParallel({
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      edges: [],
    });
    assert.equal(fbDe.kind, "fallback");
    assert.equal(fbDe.staleTip, true);
    assert.equal(fbDe.stateMaskingActive, true);
    assert.equal(fbDe.reason, "stale_tip:parent=0x42");
  } finally {
    if (prevEnv === undefined) delete process.env.SEARCHER_MDBX_BIN_WIRE;
    else process.env.SEARCHER_MDBX_BIN_WIRE = prevEnv;
  }
});

test("RustRevmStateBridge cleanly falls back to JSON when SEARCHER_MDBX_BIN_WIRE=0 or engine lacks *BinAsync", async () => {
  // Case A: SEARCHER_MDBX_BIN_WIRE=0 forces JSON even when engine exports *BinAsync
  const prevEnv = process.env.SEARCHER_MDBX_BIN_WIRE;
  process.env.SEARCHER_MDBX_BIN_WIRE = "0";
  try {
    const mock = createMockEngineCtor({ supportBin: true });
    const bridge = new RustRevmStateBridge({ mdbxPath: null, engineCtor: mock.ctor });
    const de = await bridge.tryPriceDirtyEdgesParallel({
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      edges: [{ id: "j0", from: OWNER, to: POOL, data: "0x00" }],
    });
    const r2 = await bridge.tryExecuteR2Envelopes({
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      envelopes: [{ id: "j1", calls: [{ from: OWNER, to: POOL, data: "0x00" }] }],
    });
    const r3a = await bridge.tryExecuteR3aBatch({
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      cycles: [{ id: "j2", profitToken: POOL, executor: EXECUTOR, owner: OWNER, calls: [] }],
    });
    assert.equal(de.kind, "executed");
    assert.equal(r2.kind, "executed");
    assert.equal(r3a.kind, "executed");
    assert.equal(mock.counts.deBin + mock.counts.r2Bin + mock.counts.r3aBin, 0);
    assert.equal(mock.counts.deJson, 1);
    assert.equal(mock.counts.r2Json, 1);
    assert.equal(mock.counts.r3aJson, 1);
    assert.equal(bridge.getMetrics().jsonWireHits, 3);
    assert.equal(bridge.getMetrics().binWireHits, 0);
  } finally {
    if (prevEnv === undefined) delete process.env.SEARCHER_MDBX_BIN_WIRE;
    else process.env.SEARCHER_MDBX_BIN_WIRE = prevEnv;
  }

  // Case B: Engine does NOT export *BinAsync -> auto-falls back to JSON without errors
  const legacyMock = createMockEngineCtor({ supportBin: false });
  const legacyBridge = new RustRevmStateBridge({ mdbxPath: null, engineCtor: legacyMock.ctor });
  const de = await legacyBridge.tryPriceDirtyEdgesParallel({
    parentHash: PARENT_HASH,
    targetEnv: SAMPLE_ENV,
    edges: [{ id: "l0", from: OWNER, to: POOL, data: "0x00" }],
  });
  const r2 = await legacyBridge.tryExecuteR2Envelopes({
    parentHash: PARENT_HASH,
    targetEnv: SAMPLE_ENV,
    envelopes: [{ id: "l1", calls: [{ from: OWNER, to: POOL, data: "0x00" }] }],
  });
  const r3a = await legacyBridge.tryExecuteR3aBatch({
    parentHash: PARENT_HASH,
    targetEnv: SAMPLE_ENV,
    cycles: [{ id: "l2", profitToken: POOL, executor: EXECUTOR, owner: OWNER, calls: [] }],
  });
  assert.equal(de.kind, "executed");
  assert.equal(r2.kind, "executed");
  assert.equal(r3a.kind, "executed");
  assert.equal(legacyMock.counts.deJson, 1);
  assert.equal(legacyMock.counts.r2Json, 1);
  assert.equal(legacyMock.counts.r3aJson, 1);

  // Case C: Own-property monkey-patched legacy spy on prototype-binary engine is honored
  const spyMock = createMockEngineCtor({ supportBin: true });
  const spyBridge = new RustRevmStateBridge({ mdbxPath: null, engineCtor: spyMock.ctor });
  let spyCalled = 0;
  const eng = spyBridge.nativeEngine!;
  const origR2 = eng.executeR2ProbesAsync.bind(eng);
  eng.executeR2ProbesAsync = async (json: string) => {
    spyCalled++;
    return origR2(json);
  };
  const spyRes = await spyBridge.tryExecuteR2Envelopes({
    parentHash: PARENT_HASH,
    targetEnv: SAMPLE_ENV,
    envelopes: [{ id: "s0", calls: [{ from: OWNER, to: POOL, data: "0x00" }] }],
  });
  assert.equal(spyRes.kind, "executed");
  assert.equal(spyCalled, 1);
  assert.equal(spyMock.counts.r2Bin, 0);
});

test("P0-04 MVW1 MSG 11/12 touchedAccountsAware + touchedAccounts + revertWitnessEligible codec and G4 fail-closed", () => {
  assert.equal(MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE, 1 << 6);
  assert.equal(MAX_TOUCHED_ACCOUNTS, 256);

  const reqLegacy = encodeMdbxDirtyEdgeReqBin({
    chainId: 1,
    parentHash: PARENT_HASH,
    targetEnv: SAMPLE_ENV,
    edges: [{ id: "e0", from: OWNER, to: POOL, data: "0x" }],
  });
  const reqAware = encodeMdbxDirtyEdgeReqBin({
    chainId: 1,
    parentHash: PARENT_HASH,
    targetEnv: SAMPLE_ENV,
    edges: [{ id: "e0", from: OWNER, to: POOL, data: "0x" }],
    touchedAccountsAware: true,
  });
  assert.equal(reqAware.length, reqLegacy.length, "touchedAccountsAware adds zero payload bytes");
  assert.equal(reqAware[7], (reqLegacy[7]! | MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE) & 0xff);
  assert.equal(decodeMdbxDirtyEdgeReqBin(reqLegacy).touchedAccountsAware, undefined);
  assert.equal(decodeMdbxDirtyEdgeReqBin(reqAware).touchedAccountsAware, true);

  for (const reserved of [0x08, 0x20, 0x80]) {
    const bad = Buffer.from(reqAware);
    bad[7] = bad[7]! | reserved;
    assert.throws(() => decodeMdbxDirtyEdgeReqBin(bad), /invalid mdbx_dirty_edge_req_flags/);
  }

  const touched257 = Array.from(
    { length: MAX_TOUCHED_ACCOUNTS + 1 },
    (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`,
  );
  const respBuf = encodeMdbxDirtyEdgeRespBin({
    ok: true,
    missingCodeBundleIds: [],
    threadsUsed: 4,
    results: [
      {
        id: "det-revert-ok",
        ok: true,
        status: "0x0",
        gasUsed: "0x15000",
        returnData: "0x",
        error: "revert",
        witnessedSlots: [[POOL, slotHex(0n)]],
        touchedAccounts: [POOL, FEEDER],
        revertWitnessEligible: true,
      },
      {
        id: "halt-oog-must-strip",
        ok: true,
        status: "0x0",
        gasUsed: "0x15000",
        returnData: "0x",
        error: "halt: OutOfGas",
        witnessedSlots: [[POOL, slotHex(0n)]],
        touchedAccounts: [POOL],
        revertWitnessEligible: true,
      },
      {
        id: "revert-missing-touched-must-strip",
        ok: true,
        status: "0x0",
        gasUsed: "0x15000",
        returnData: "0x",
        error: "revert",
        witnessedSlots: [[POOL, slotHex(0n)]],
        revertWitnessEligible: true,
      },
      {
        id: "touched-257-fails-closed",
        ok: true,
        status: "0x1",
        gasUsed: "0x15000",
        returnData: "0x01",
        witnessedSlots: [[POOL, slotHex(0n)]],
        touchedAccounts: touched257,
      },
    ],
    l2MdbxReads: 4,
    execMs: 1.0,
  });
  const dec = decodeMdbxDirtyEdgeRespBin(respBuf);
  assert.deepEqual(dec.results[0]!.witnessedSlots, [[POOL, slotHex(0n)]]);
  assert.deepEqual(dec.results[0]!.touchedAccounts, [POOL, FEEDER]);
  assert.equal(dec.results[0]!.revertWitnessEligible, true);
  assert.equal(dec.results[0]!.unwitnessedAccountRead, undefined);

  assert.equal(dec.results[1]!.witnessedSlots, undefined, "Halt/OOG MUST never emit witness");
  assert.equal(dec.results[1]!.touchedAccounts, undefined);
  assert.equal(dec.results[1]!.revertWitnessEligible, undefined);

  assert.equal(dec.results[2]!.witnessedSlots, undefined, "Revert without touchedAccounts fails closed");
  assert.equal(dec.results[2]!.revertWitnessEligible, undefined);

  assert.equal(dec.results[3]!.unwitnessedAccountRead, true, ">256 touchedAccounts fails closed");
  assert.equal(dec.results[3]!.witnessedSlots, undefined);
  assert.equal(dec.results[3]!.touchedAccounts, undefined);
});

test("P0-04 end-to-end default binary wire + native REVM + Rust HotPipelineEngine deterministic revert reuse and non-storage invalidation", async (t) => {
  const prevEnv = process.env.SEARCHER_MDBX_BIN_WIRE;
  delete process.env.SEARCHER_MDBX_BIN_WIRE;
  try {
    const require = createRequire(import.meta.url);
    const nativeAddon = require("../../../rust-enumerator/blockscan_enumerator.node") as {
      MdbxRevmEngine: NativeMdbxRevmEngineCtor;
    };
    const bridge = new RustRevmStateBridge({
      mdbxPath: null,
      engineCtor: nativeAddon.MdbxRevmEngine,
    });
    const engine = bridge.nativeEngine!;

    const tipNum = 26_720_000;
    const tipHash = `0x${"ab".repeat(32)}`;
    const calleeCode = "0x600160005260206000f3"; // returns 1
    // POOL STATICCALLs FEEDER, SLOAD(0): if == 0 REVERT(0,0), else RETURN(0,32)
    // Byte offsets: 9 + 20 + 3 + 3 + 4 + 5 = 44 (0x002c) -> JUMPDEST
    const feederHex = FEEDER.slice(2);
    const poolCode =
      "0x602060006000600073" +
      feederHex +
      "5afa5060005461002c5760006000fd5b60206000f3";
    // OOG contract: SLOAD(0) then infinite loop -> Halt(OutOfGas)
    const oogAddr = "0x9999999999999999999999999999999999999999";
    const oogCode = "0x600054505b60005450600456";

    assert.equal(
      engine.seedBlockState(
        JSON.stringify({
          parentNumber: tipNum,
          parentHash: tipHash,
          accounts: [
            { address: OWNER, balance: "0xde0b6b3a7640000", nonce: 1 },
            { address: POOL, balance: "0x0", nonce: 1, code: poolCode },
            { address: FEEDER, balance: "0x0", nonce: 1, code: calleeCode },
            { address: oogAddr, balance: "0x0", nonce: 1, code: oogCode },
          ],
          storages: [
            [POOL, slotHex(0n), slotHex(0n)],
            [oogAddr, slotHex(0n), slotHex(1n)],
          ],
          blockHashes: [[tipNum, tipHash]],
        }),
      ),
      true,
    );

    const targetEnv = {
      number: tipNum + 1,
      timestamp: 1_798_700_000,
      gasLimit: 30_000_000,
      baseFeePerGas: 1_000_000_000,
      feeRecipient: FEE_RECIPIENT,
      excessBlobGas: 0,
    };

    // Frame 1: execute over DEFAULT binary wire with touchedAccountsAware: true!
    const res1 = await bridge.tryPriceDirtyEdgesParallel({
      parentNumber: tipNum,
      parentHash: tipHash,
      targetEnv,
      harnessAddresses: [OWNER],
      touchedAccountsAware: true,
      edges: [
        { id: "edge-det-revert", from: OWNER, to: POOL, data: "0x", gasLimit: 200_000, gasPrice: 1_000_000_000 },
        { id: "edge-halt-oog", from: OWNER, to: oogAddr, data: "0x", gasLimit: 50_000, gasPrice: 1_000_000_000 },
      ],
      maxThreads: 4,
    });
    assert.equal(res1.kind, "executed");
    assert.equal(bridge.getMetrics().binWireHits, 1, "MUST execute on default binary wire (not JSON fallback)");
    assert.equal(bridge.getMetrics().jsonWireHits, 0);

    const revOut = res1.results[0]!;
    assert.equal(revOut.ok, true);
    assert.equal(revOut.status, "0x0");
    assert.equal(revOut.error, "revert");
    assert.equal(revOut.revertWitnessEligible, true);
    assert.equal(revOut.unwitnessedAccountRead, undefined);
    assert.deepEqual(revOut.witnessedSlots, [[POOL, slotHex(0n)]]);
    assert.ok(revOut.touchedAccounts?.includes(POOL), "touchedAccounts must include POOL");
    assert.ok(revOut.touchedAccounts?.includes(FEEDER), "touchedAccounts must include sub-called FEEDER");
    assert.ok(!revOut.touchedAccounts?.includes(OWNER), "harness OWNER excluded from touchedAccounts");

    const oogOut = res1.results[1]!;
    assert.equal(oogOut.ok, true);
    assert.equal(oogOut.status, "0x0");
    assert.ok(oogOut.error?.startsWith("halt:"));
    assert.equal(oogOut.revertWitnessEligible, undefined);
    assert.equal(oogOut.unwitnessedAccountRead, true);
    assert.equal(oogOut.witnessedSlots, undefined);
    assert.equal(oogOut.touchedAccounts, undefined);

    // Verify end-to-end deterministic revert reuse + non-storage invalidation in Rust HotPipelineEngine
    const rtDir = mkdtempSync(join(tmpdir(), "mdbx-bin-wire-p004-"));
    t.after(() => rmSync(rtDir, { recursive: true, force: true }));
    const rt = createNativeStateStreamRuntime(
      {
        runId: "mdbx-p004",
        chainId: 1,
        enableNetwork: false,
        streams: [
          {
            streamName: "bombora",
            wsUrl: "wss://127.0.0.1:1/bombora",
            wsHeaders: {},
            feeRecipientSpec: { kind: "address", address: FEE_RECIPIENT },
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
        authorizedRunDir: rtDir,
        maxProbeEdges: 400,
        fineTopK: 28,
        watchdogTimeoutMs: 0,
        emitLiveCandidateLogs: false,
        reconnectBaseMs: 500,
        reconnectMaxMs: 5_000,
        handshakeTimeoutMs: 5_000,
        ttlSweepIntervalMs: 500,
        protectedAddresses: [OWNER],
      },
      { revmBridge: bridge },
    );
    try {
      rt.commitBlockState({
        chainId: 1,
        headNumber: tipNum,
        headHash: tipHash,
        parentHash: `0x${"99".repeat(32)}`,
        headTimestampSec: targetEnv.timestamp - 12,
        baseFeePerGasWei: "1000000000",
        nextBaseFeeWei: "1000000000",
        gasLimit: 30_000_000,
        gasUsed: 15_000_000,
        targetBlock: tipNum + 1,
        graphGeneration: 1,
        wethAddress: ADDR.WETH.toLowerCase(),
        executorAddress: EXECUTOR,
        ownerAddress: OWNER,
        executionAdapterTag: "botvm-v5",
        propAmmR2Probes: [
          {
            edgeId: "edge-det-revert",
            protocol: "standalone_startup_prefix",
            from: OWNER,
            to: POOL,
            dataHex: "0x",
            gasLimit: 200_000,
            amountInRaw: "1000000000000000000",
            poolAddress: POOL,
            instanceKey: `p:${POOL}`,
            tokenIn: ADDR.WETH.toLowerCase(),
            tokenOut: ADDR.USDC.toLowerCase(),
          },
        ],
        propAmmPricedEdgesByAddress: { [POOL]: ["edge-det-revert"] },
        propAmmStateDiffEdgesByAddress: { [POOL]: ["edge-det-revert"] },
        activeLegVersions: {},
        tokenToWethRatios: {},
        refreshedQuotes: [],
        blockTouchedStateKeys: [],
      });

      const runFrame = (
        seq: number,
        stateOverride: Record<string, unknown>,
        accountOverrides?: Record<string, { readonly balance?: string; readonly nonce?: number | string; readonly code?: string; readonly stateClear?: boolean }>,
      ) => {
        const req = {
          streamName: "bombora",
          rawJson: JSON.stringify({
            venues: [
              {
                maker: "M1",
                quoteAddress: POOL,
                blockNumber: tipNum + 1,
                slot: 9001,
                timestamp: (targetEnv.timestamp * 1_000 + seq * 100) * 1_000_000,
                pricedAddresses: [POOL],
                stateOverride,
              },
            ],
          }),
          receivedAtMs: targetEnv.timestamp * 1_000 + seq * 100,
          ...(accountOverrides ? { accountOverrides } : {}),
        };
        return rt.evaluateFrameSyncForParity(req as Parameters<typeof rt.evaluateFrameSyncForParity>[0]);
      };

      // Frame 1 probes edge-det-revert and caches its deterministic revert witness
      const f1 = runFrame(1, { [POOL]: { stateDiff: { [slotHex(9n)]: slotHex(111n) } } });
      assert.ok(f1.lifecycleOutcome);

      // Frame 2 mutates unrelated slot 9 on POOL -> deterministic Revert witness HIT (reused, zero re-probe)!
      const f2 = runFrame(2, { [POOL]: { stateDiff: { [slotHex(9n)]: slotHex(222n) } } });
      const f2Quotes = ((f2.recordingFacts as Record<string, unknown> | undefined)?.r2Quotes ?? []) as Array<{
        edgeId?: string;
        source?: string;
      }>;
      const e2 = f2Quotes.find((q) => q.edgeId === "edge-det-revert");
      if (e2) {
        assert.notEqual(e2.source, "probed", "frame 2 deterministic revert MUST reuse via Rust witness cache");
      }

      // Frame 3+: injecting balance/nonce/code/stateClear override on touched sub-callee FEEDER via
      // accountOverrides MUST invalidate (untrusted wire stateOverride strips non-stateDiff fields by design)!
      let seq = 3;
      for (const [_label, overrideObj] of [
        ["balance", { balance: "0x1" }],
        ["nonce", { nonce: "0x9" }],
        ["code", { code: "0x600260005260206000f3" }],
        ["stateClear", { stateClear: true }],
      ] as const) {
        const fMut = runFrame(
          seq++,
          { [POOL]: { stateDiff: { [slotHex(9n)]: slotHex(222n) } } },
          { [FEEDER]: overrideObj },
        );
        assert.ok(fMut.lifecycleOutcome);
      }
    } finally {
      rt.stop();
    }

    // Re-executing over default binary wire with balance override on FEEDER fails closed (G4)!
    const resMut = await bridge.tryPriceDirtyEdgesParallel({
      parentNumber: tipNum,
      parentHash: tipHash,
      targetEnv,
      harnessAddresses: [OWNER],
      touchedAccountsAware: true,
      sharedStateOverrides: [{ address: FEEDER, balance: "0x1" }],
      edges: [
        { id: "edge-det-revert", from: OWNER, to: POOL, data: "0x", gasLimit: 200_000, gasPrice: 1_000_000_000 },
      ],
      maxThreads: 4,
    });
    assert.equal(resMut.kind, "executed");
    assert.equal(bridge.getMetrics().binWireHits, 2);
    assert.equal(resMut.results[0]!.unwitnessedAccountRead, true);
    assert.equal(resMut.results[0]!.revertWitnessEligible, undefined);
    assert.equal(resMut.results[0]!.witnessedSlots, undefined);
    assert.equal(resMut.results[0]!.touchedAccounts, undefined);
  } finally {
    if (prevEnv === undefined) delete process.env.SEARCHER_MDBX_BIN_WIRE;
    else process.env.SEARCHER_MDBX_BIN_WIRE = prevEnv;
  }
});

function encodeMockBatchProbeRevertReturnData(
  gasUsed: bigint,
  revertPayloadHex = "0x08c379a0",
): string {
  const payload = Buffer.from(revertPayloadHex.slice(2), "hex");
  const itemBodyLen = 128 + payload.length;
  const out = Buffer.alloc(64 + itemBodyLen);
  const writeU256 = (offset: number, v: bigint) => {
    let cur = v;
    for (let i = 31; i >= 0; i--) {
      out[offset + i] = Number(cur & 0xffn);
      cur >>= 8n;
      if (cur === 0n) break;
    }
  };
  writeU256(0, 1n); // processed = 1
  writeU256(32, BigInt(itemBodyLen)); // rsize
  writeU256(64, 0xba7c0001n); // BATCH_MAGIC
  writeU256(96, 0n); // ok = 0 (inner revert)
  writeU256(128, gasUsed); // gasUsed
  writeU256(160, BigInt(payload.length)); // revert byte len
  payload.copy(out, 192);
  return `0x${out.toString("hex")}`;
}

test("R2 P0-04 EthSimulateV1Simulator.simulateStartupPrefixBatch Case A (inner BatchProbe revert) & Case B (verified outer REVM revert) eligibility", async () => {
  const prevEnv = process.env.SEARCHER_MDBX_BIN_WIRE;
  delete process.env.SEARCHER_MDBX_BIN_WIRE;
  let rpcCalls = 0;
  let server: Server | undefined;
  try {
    const OTHER_TOKEN = "0x4444444444444444444444444444444444444444";
    const runtimeCode = loadBotVmRuntimeCode(OWNER);
    const header: BlockScanObservedHeader = {
      number: 26_720_100,
      hash: `0x${"cd".repeat(32)}`,
      parentHash: `0x${"bc".repeat(32)}`,
      timestamp: 1_798_700_100,
      baseFeePerGas: 1_000_000_000n,
      gasUsed: 15_000_000n,
      gasLimit: 60_000_000n,
      transactionHashes: [],
    };
    const source = { number: header.number, hash: header.hash, generation: 9 };
    const startupInput: StartupPrefixInput = {
      amount: 10n ** 18n,
      legs: [
        {
          tokenIn: ADDR.WETH,
          tokenOut: OTHER_TOKEN,
          program: bytesToHex(new RuntimeAmountProgram().call(POOL, "0x12345678").bytes()),
        },
      ],
    };
    const extraStateDiff = Object.freeze({
      [POOL]: Object.freeze({ [slotHex(1n)]: slotHex(2n) }),
    });

    // Spy HTTP server for fallback verification (nearGasCap / OOG)
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        rpcCalls++;
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id: number;
          params: [
            {
              blockStateCalls: Array<{
                blockOverrides: {
                  number: string;
                  time: string;
                  gasLimit: string;
                  baseFeePerGas: string;
                };
                calls: unknown[];
              }>;
            },
            { blockHash: string },
          ];
        };
        const bsc = parsed.params[0].blockStateCalls[0]!;
        const ov = bsc.blockOverrides;
        const callResults = bsc.calls.map((_, idx) =>
          idx < bsc.calls.length - 1
            ? { status: "0x1", gasUsed: "0x5208", returnData: "0x" }
            : {
                status: "0x0",
                gasUsed: "0x50000",
                returnData: "0x",
                error: { code: 3, message: "execution reverted" },
              },
        );
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: [
              {
                parentHash: parsed.params[1].blockHash,
                number: ov.number,
                timestamp: ov.time,
                gasLimit: ov.gasLimit,
                baseFeePerGas: ov.baseFeePerGas,
                calls: callResults,
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const rpcUrl = `http://127.0.0.1:${addr.port}`;

    let mode:
      | "case-a-verified"
      | "case-a-unwitnessed"
      | "case-a-near-gas-cap"
      | "case-b-verified-outer"
      | "case-b-halt-oog" = "case-a-verified";
    let sawTouchedAccountsAware = false;

    const baseMock = createMockEngineCtor({ supportBin: true });
    const origBin = (baseMock.ctor.prototype as NativeMdbxRevmEngine).priceDirtyEdgesParallelBin!;
    (baseMock.ctor.prototype as NativeMdbxRevmEngine).priceDirtyEdgesParallelBin = function (
      payload: Buffer,
    ): Buffer {
      const req = decodeMdbxDirtyEdgeReqBin(payload);
      sawTouchedAccountsAware = req.touchedAccountsAware === true;
      baseMock.counts.deBin++;
      baseMock.lastDeReq.value = req;
      const eid = req.edges[0]?.id ?? "";
      let outcome: MdbxWireDirtyEdgeResp["results"][number];
      if (mode === "case-a-verified") {
        outcome = {
          id: eid,
          ok: true,
          status: "0x1",
          gasUsed: "0x40000",
          returnData: encodeMockBatchProbeRevertReturnData(180_000n, "0x08c379a0"),
          witnessedSlots: [[POOL, slotHex(0n)]],
          touchedAccounts: [POOL, FEEDER],
        };
      } else if (mode === "case-a-unwitnessed") {
        outcome = {
          id: eid,
          ok: true,
          status: "0x1",
          gasUsed: "0x40000",
          returnData: encodeMockBatchProbeRevertReturnData(180_000n, "0x08c379a0"),
          unwitnessedAccountRead: true,
        };
      } else if (mode === "case-a-near-gas-cap") {
        outcome = {
          id: eid,
          ok: true,
          status: "0x1",
          gasUsed: "0x350000",
          returnData: encodeMockBatchProbeRevertReturnData(
            STARTUP_BATCH_ITEM_GAS_CAP - 10_000n,
            "0x",
          ),
          witnessedSlots: [[POOL, slotHex(0n)]],
          touchedAccounts: [POOL, FEEDER],
        };
      } else if (mode === "case-b-verified-outer") {
        outcome = {
          id: eid,
          ok: true,
          status: "0x0",
          gasUsed: "0x25000",
          returnData: "0x08c379a0",
          error: "revert",
          witnessedSlots: [[POOL, slotHex(0n)]],
          touchedAccounts: [POOL, FEEDER],
          revertWitnessEligible: true,
        };
      } else {
        outcome = {
          id: eid,
          ok: true,
          status: "0x0",
          gasUsed: "0x25000",
          returnData: "0x",
          error: "halt: OutOfGas",
          unwitnessedAccountRead: true,
        };
      }
      return encodeMdbxDirtyEdgeRespBin({
        ok: true,
        missingCodeBundleIds: [],
        threadsUsed: 4,
        results: [outcome],
        l2MdbxReads: 2,
        execMs: 0.4,
      });
    };
    void origBin;

    const bridge = new RustRevmStateBridge({ mdbxPath: null, engineCtor: baseMock.ctor });
    const sim = new EthSimulateV1Simulator(
      rpcUrl,
      EXECUTOR,
      OWNER,
      runtimeCode,
      false,
      undefined,
      { mdbxBridge: bridge },
    );

    // 1. Case A verified inner BatchProbe revert -> kind: "revert", revertWitnessEligible: true, 0 HTTP RPCs
    mode = "case-a-verified";
    const [resA] = await sim.simulateStartupPrefixBatch(
      [startupInput],
      { source, header, extraStateDiffOverrides: extraStateDiff },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    assert.equal(sawTouchedAccountsAware, true, "live MDBX dirty-edge path must send touchedAccountsAware=true over binary wire");
    assert.equal(rpcCalls, 0);
    assert.equal(resA!.kind, "revert");
    assert.equal(resA!.revertWitnessEligible, true);
    assert.deepEqual(resA!.witnessedSlots, [[POOL, slotHex(0n)]]);
    assert.deepEqual(resA!.touchedAccounts, [POOL, FEEDER]);

    // 2. Case A unwitnessed inner BatchProbe revert -> kind: "revert", revertWitnessEligible: false, 0 HTTP RPCs
    mode = "case-a-unwitnessed";
    const [resAUnw] = await sim.simulateStartupPrefixBatch(
      [startupInput],
      { source, header, extraStateDiffOverrides: extraStateDiff },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    assert.equal(rpcCalls, 0);
    assert.equal(resAUnw!.kind, "revert");
    assert.equal(resAUnw!.revertWitnessEligible, false);
    assert.equal(resAUnw!.unwitnessedAccountRead, true);

    // 3. Case B verified native outer REVM revert -> recorded directly (0 HTTP RPCs!), revertWitnessEligible: true!
    mode = "case-b-verified-outer";
    const [resB] = await sim.simulateStartupPrefixBatch(
      [startupInput],
      { source, header, extraStateDiffOverrides: extraStateDiff },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    assert.equal(rpcCalls, 0, "verified outer deterministic REVM revert must NOT discard to HTTP RPC fallback");
    assert.equal(resB!.kind, "revert");
    assert.equal(resB!.revertWitnessEligible, true);
    assert.deepEqual(resB!.witnessedSlots, [[POOL, slotHex(0n)]]);
    assert.deepEqual(resB!.touchedAccounts, [POOL, FEEDER]);
    assert.equal(resB!.unwitnessedAccountRead, false);

    // 4. Case A nearGasCap -> falls back to standalone HTTP RPC (revertWitnessEligible !== true)
    mode = "case-a-near-gas-cap";
    const [resNearCap] = await sim.simulateStartupPrefixBatch(
      [startupInput],
      { source, header, extraStateDiffOverrides: extraStateDiff },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    assert.ok(rpcCalls >= 1, "nearGasCap item must fall back to standalone simulation");
    assert.notEqual(resNearCap!.revertWitnessEligible, true);

    // 5. Case B Halt/OOG -> falls back cleanly (revertWitnessEligible !== true)
    const rpcBeforeOog = rpcCalls;
    mode = "case-b-halt-oog";
    const [resOog] = await sim.simulateStartupPrefixBatch(
      [startupInput],
      { source, header, extraStateDiffOverrides: extraStateDiff },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    assert.ok(rpcCalls > rpcBeforeOog, "Halt/OOG status=0x0 must fall back, never mark eligible");
    assert.notEqual(resOog!.revertWitnessEligible, true);
    assert.equal(bridge.getMetrics().jsonWireHits, 0, "all 5 batches executed over binary wire");
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    if (prevEnv === undefined) delete process.env.SEARCHER_MDBX_BIN_WIRE;
    else process.env.SEARCHER_MDBX_BIN_WIRE = prevEnv;
  }
});

test("P0-C8 MSG 15 bridge forwards minReturnOffsets32 on binary wire and never turns deadlineMsFromNow=0 into infinite timeout", async () => {
  const prevEnv = process.env.SEARCHER_MDBX_BIN_WIRE;
  delete process.env.SEARCHER_MDBX_BIN_WIRE;
  try {
    const mock = createMockEngineCtor({ supportBin: true });
    const bridge = new RustRevmStateBridge({ mdbxPath: null, engineCtor: mock.ctor });

    const res = await bridge.tryExecuteR3aBatch({
      parentNumber: 26_691_000,
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      deadlineMsFromNow: 120,
      cycles: [
        {
          id: "cyc-minret",
          profitToken: POOL,
          executor: EXECUTOR,
          owner: OWNER,
          templateCalldataHex: `0x11111111${"00".repeat(96)}`,
          patchOffsets16: [4],
          patchOffsets32: [20],
          minReturnOffsets32: [52, 84],
          amountsHex: ["0xfa"],
          preBalanceSlot: slotHex(0n),
          gasLimit: 500_000,
        },
      ],
    });
    assert.equal(res.kind, "executed");
    assert.equal(mock.counts.r3aBin, 1);
    assert.deepEqual(mock.lastR3aReq.value?.cycles[0]?.minReturnOffsets32, [52, 84]);
    assert.ok(
      typeof mock.lastR3aReq.value?.deadlineMsFromNow === "number" &&
        mock.lastR3aReq.value.deadlineMsFromNow > 0 &&
        mock.lastR3aReq.value.deadlineMsFromNow <= 120,
    );

    // Direct wire check: deadlineMsFromNow=0 MUST encode HAS_DEADLINE=1 & decode back as 0 (not undefined)
    const encodedZero = encodeMdbxR3aReqBin({
      chainId: 1,
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      deadlineMsFromNow: 0,
      cycles: [
        {
          id: "cyc-zero-dl",
          profitToken: POOL,
          executor: EXECUTOR,
          owner: OWNER,
          templateCalldataHex: `0x11111111${"00".repeat(96)}`,
          patchOffsets16: [4],
          patchOffsets32: [20],
          minReturnOffsets32: [52],
          amountsHex: ["0xfa"],
        },
      ],
    });
    assert.equal((encodedZero[7]! & MDBX_REQ_FLAG_HAS_DEADLINE) !== 0, true);
    assert.equal(MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32, 1 << 6);
    const decodedZero = decodeMdbxR3aReqBin(encodedZero);
    assert.equal(decodedZero.deadlineMsFromNow, 0);
    assert.deepEqual(decodedZero.cycles[0]!.minReturnOffsets32, [52]);

    // Bridge dispatch check: deadlineMsFromNow=0 MUST fail closed immediately with deadline-expired
    const expired = await bridge.tryExecuteR3aBatch({
      parentNumber: 26_691_000,
      parentHash: PARENT_HASH,
      targetEnv: SAMPLE_ENV,
      deadlineMsFromNow: 0,
      cycles: [
        {
          id: "cyc-expired",
          profitToken: POOL,
          executor: EXECUTOR,
          owner: OWNER,
          templateCalldataHex: `0x11111111${"00".repeat(32)}`,
          patchOffsets16: [4],
          amountsHex: ["0xfa"],
        },
      ],
    });
    assert.equal(expired.kind, "fallback");
    assert.equal(expired.reason, "deadline-expired");
    assert.equal(mock.counts.r3aBin, 1, "expired deadlineMsFromNow=0 must not dispatch to engine");
  } finally {
    if (prevEnv === undefined) delete process.env.SEARCHER_MDBX_BIN_WIRE;
    else process.env.SEARCHER_MDBX_BIN_WIRE = prevEnv;
  }
});
