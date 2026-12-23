import assert from "node:assert/strict";
import test from "node:test";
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
  MAX_WITNESSED_SLOTS,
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
import {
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
