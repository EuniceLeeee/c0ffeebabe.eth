import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeMdbxR3aReqBin,
  decodeMdbxR3aRespBin,
  encodeMdbxR3aReqBin,
  encodeMdbxR3aRespBin,
  MAX_R3A_FINE_PROBES,
  MSG_MDBX_R3A_REQ,
  MSG_MDBX_R3A_RESP,
  type MdbxR3aTwoStageConfig,
  type MdbxWireR3aReq,
  type MdbxWireR3aResp,
} from "../simulator/hot-wire-codec.js";
import {
  RustRevmStateBridge,
  type MdbxR3aCycleOutcome,
  type NativeMdbxRevmEngine,
  type NativeMdbxRevmEngineCtor,
} from "../simulator/rust-revm-state-bridge.js";

const PARENT_HASH = `0x${"ab".repeat(32)}`;
const OWNER = "0x1010101010101010101010101010101010101010";
const EXECUTOR = "0x2020202020202020202020202020202020202020";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const FEE_RECIPIENT = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";

const SAMPLE_ENV = {
  number: 26_695_001,
  timestamp: 1_798_100_012,
  gasLimit: 60_000_000,
  baseFeePerGas: 1_000_000_000,
  feeRecipient: FEE_RECIPIENT,
  excessBlobGas: 0,
};

test("MVW1 msg 15/16 legacy backward compatibility when twoStage is omitted vs disabled", () => {
  const legacyReq: MdbxWireR3aReq = {
    chainId: 1,
    parentHash: PARENT_HASH,
    targetEnv: SAMPLE_ENV,
    requiredCodeBundleIds: ["b_exec"],
    stateOverrides: [],
    cycles: [
      {
        id: "c0",
        profitToken: WETH,
        executor: EXECUTOR,
        owner: OWNER,
        templateCalldataHex: `0x11111111${"00".repeat(32)}`,
        patchOffsets16: [20],
        patchOffsets32: [],
        amountsHex: ["0x2710", "0xea60"],
        gasLimit: 400_000,
      },
    ],
    maxThreads: 4,
    deadlineMsFromNow: 100,
  };
  const legacyBuf = encodeMdbxR3aReqBin(legacyReq);
  assert.equal(legacyBuf[6], MSG_MDBX_R3A_REQ);
  assert.equal(legacyBuf[7]! & 0x08, 0, "legacy req must leave HAS_TWO_STAGE bit 0");
  const decLegacy = decodeMdbxR3aReqBin(legacyBuf);
  assert.equal(decLegacy.twoStage, undefined);
  assert.equal(decLegacy.cycles[0]!.maxAmountIn, undefined);

  // Disabled twoStage config preserves enabled=false across round-trip
  const disabledReq: MdbxWireR3aReq = {
    ...legacyReq,
    twoStage: { enabled: false, wethAddress: WETH },
  };
  const decDisabled = decodeMdbxR3aReqBin(encodeMdbxR3aReqBin(disabledReq));
  assert.deepEqual(decDisabled.twoStage, { enabled: false, wethAddress: WETH });

  // Legacy response without twoStage summary fields leaves HAS_TWO_STAGE bit 0
  const legacyResp: MdbxWireR3aResp = {
    ok: true,
    missingCodeBundleIds: [],
    cycles: [
      {
        id: "c0",
        ok: true,
        trials: [
          {
            amountHex: "0x2710",
            ok: true,
            status: "0x1",
            gasUsed: "0x20000",
            preBalance: "0x100",
            postBalance: "0x200",
            grossProfit: "0x100",
            returnData: "0x",
          },
        ],
      },
    ],
    l2MdbxReads: 5,
    execMs: 0.75,
  };
  const decLegacyResp = decodeMdbxR3aRespBin(encodeMdbxR3aRespBin(legacyResp));
  assert.equal(decLegacyResp.cycles[0]!.prunedStage, undefined);
  assert.equal(decLegacyResp.cycles[0]!.bestAmountHex, undefined);
  assert.equal(decLegacyResp.cycles[0]!.trialsRun, undefined);
});

test("MVW1 msg 15/16 two-stage round-trip covers all summary fields, truncation, and bounds checks", () => {
  const twoStage: MdbxR3aTwoStageConfig = {
    enabled: true,
    wethAddress: WETH,
    minNetProfitWei: "50000000000000", // decimal string -> normalized to hex on decode
    fineTopK: 3,
    fineCount: 4,
  };
  const req: MdbxWireR3aReq = {
    chainId: 1,
    parentHash: PARENT_HASH,
    targetEnv: { ...SAMPLE_ENV, blobBaseFee: "0x100" },
    requiredCodeBundleIds: ["b_exec"],
    stateOverrides: [{ address: OWNER, balance: "0xde0b6b3a7640000" }],
    cycles: [
      {
        id: "c-weth",
        profitToken: WETH,
        executor: EXECUTOR,
        owner: OWNER,
        templateCalldataHex: `0xaabbccdd${"00".repeat(32)}`,
        patchOffsets16: [20],
        patchOffsets32: [],
        amountsHex: ["0x2386f26fc10000", "0xd529ae9e860000", "0x21e19e0c9bab2400000"],
        maxAmountIn: "0x3782dace9d9000000",
        preBalanceSlot: `0x${"00".repeat(32)}`,
        gasLimit: 600_000,
        gasPrice: 1_000_000_000,
      },
      {
        id: "c-usdc",
        profitToken: USDC,
        executor: EXECUTOR,
        owner: OWNER,
        templateCalldataHex: `0xaabbccdd${"00".repeat(32)}`,
        patchOffsets16: [20],
        amountsHex: ["0x1000"],
        gasLimit: 600_000,
      },
    ],
    maxThreads: 6,
    deadlineMsFromNow: 120,
    twoStage,
  };
  const reqBuf = encodeMdbxR3aReqBin(req);
  const decReq = decodeMdbxR3aReqBin(reqBuf);
  assert.deepEqual(decReq.twoStage, {
    enabled: true,
    wethAddress: WETH,
    minNetProfitWei: `0x${50_000_000_000_000n.toString(16)}`,
    fineTopK: 3,
    fineCount: 4,
  });
  assert.equal(decReq.cycles[0]!.maxAmountIn, "0x3782dace9d9000000");
  assert.equal(decReq.cycles[1]!.maxAmountIn, undefined);

  const resp: MdbxWireR3aResp = {
    ok: true,
    missingCodeBundleIds: [],
    cycles: [
      {
        id: "c-stage-a",
        ok: true,
        trials: [
          {
            amountHex: "0x2386f26fc10000",
            ok: true,
            status: "0x0",
            gasUsed: "0xb000",
            preBalance: "0x1000",
            postBalance: "0x1000",
            grossProfit: "0x0",
            returnData: "0xdeadc0de",
            error: "revert",
          },
        ],
        prunedStage: "stage_a",
        trialsRun: 1,
      },
      {
        id: "c-stage-b-ev",
        ok: true,
        trials: [],
        prunedStage: "stage_b_ev",
        bestAmountHex: "0x2386f26fc10000",
        bestGrossProfit: "0x3a35294400",
        bestGasUsed: 185_000,
        bestPreBalance: "0x1000",
        bestPostBalance: "0x3a35295400",
        trialsRun: 2,
      },
      {
        id: "c-fine-winner",
        ok: true,
        trials: [],
        bestAmountHex: "0x1388",
        bestGrossProfit: "0x1c6bf52634000",
        bestGasUsed: 210_000,
        bestPreBalance: "0x1000",
        bestPostBalance: "0x1c6bf52635000",
        fineProbes: ["0x1388", "0x1130", "0x15e0", "0xdac"],
        xVertex: "0x1388",
        trialsRun: 8,
      },
      {
        id: "c-topk",
        ok: true,
        trials: [],
        prunedStage: "stage_b_topk",
        bestAmountHex: "0x7d0",
        bestGrossProfit: "-42",
        bestGasUsed: 195_000,
        bestPreBalance: "0x500",
        bestPostBalance: "0x4d6",
        trialsRun: 4,
      },
    ],
    l2MdbxReads: 42,
    execMs: 2.5,
  };
  const respBuf = encodeMdbxR3aRespBin(resp);
  assert.equal(respBuf[6], MSG_MDBX_R3A_RESP);
  const decResp = decodeMdbxR3aRespBin(respBuf);
  assert.deepEqual(decResp, resp);

  // Truncation at every byte offset + trailing byte rejection
  for (let cut = 0; cut < reqBuf.length; cut++) {
    assert.throws(() => decodeMdbxR3aReqBin(reqBuf.subarray(0, cut)));
  }
  for (let cut = 0; cut < respBuf.length; cut++) {
    assert.throws(() => decodeMdbxR3aRespBin(respBuf.subarray(0, cut)));
  }
  assert.throws(() => decodeMdbxR3aReqBin(Buffer.concat([reqBuf, Buffer.from([0])])));
  assert.throws(() => decodeMdbxR3aRespBin(Buffer.concat([respBuf, Buffer.from([0])])));

  // Reject fineProbes overflow (> MAX_R3A_FINE_PROBES)
  assert.throws(
    () =>
      encodeMdbxR3aRespBin({
        ...resp,
        cycles: [
          {
            id: "overflow",
            ok: true,
            trials: [],
            fineProbes: Array.from({ length: MAX_R3A_FINE_PROBES + 1 }, (_, i) => `0x${(i + 1).toString(16)}`),
          },
        ],
      }),
    /fineProbes count/,
  );

  // Reject malformed MSG 15 header flags
  const badReq = Buffer.from(reqBuf);
  badReq[7] = (badReq[7]! | 0x02) & 0xff;
  assert.throws(() => decodeMdbxR3aReqBin(badReq), /invalid mdbx_r3a_req_flags/);

  // Reject malformed MSG 16 summary flags (BEST_GROSS_NEG without HAS_BEST)
  const minimalResp = encodeMdbxR3aRespBin({
    ok: true,
    missingCodeBundleIds: [],
    cycles: [{ id: "", ok: true, trials: [], trialsRun: 1 }],
    l2MdbxReads: 0,
    execMs: 0.1,
  });
  // Last 5 bytes are [sf, trialsRun:u32]. Replace sf with BEST_GROSS_NEG (0x08) without HAS_BEST (0x04).
  const badResp = Buffer.from(minimalResp);
  badResp[badResp.length - 5] = 0x08 | 0x40;
  assert.throws(() => decodeMdbxR3aRespBin(badResp), /invalid mdbx_r3a_ts_summary_flags/);
});

test("RustRevmStateBridge.tryExecuteR3aBatch forwards twoStage & decodes summary fields on BOTH binary and JSON paths", async () => {
  const seenBinReqs: MdbxWireR3aReq[] = [];
  const seenJsonReqs: Array<Record<string, unknown>> = [];

  const mockCyclesOut = (ids: readonly string[]): MdbxR3aCycleOutcome[] => [
    {
      id: ids[0] ?? "c0",
      ok: true,
      trials: [
        {
          amountHex: "0x2710",
          ok: true,
          status: "0x0",
          gasUsed: "0xb000",
          preBalance: "0x0",
          postBalance: "0x0",
          grossProfit: "0x0",
          returnData: "0xdeadc0de",
          error: "revert",
        },
      ],
      prunedStage: "stage_a",
      trialsRun: 1,
    },
    {
      id: ids[1] ?? "c1",
      ok: true,
      trials: [
        {
          amountHex: "0x2710",
          ok: true,
          status: "0x1",
          gasUsed: "0x30000",
          preBalance: "0x1000",
          postBalance: "0x5000",
          grossProfit: "0x4000",
          returnData: "0x",
        },
        {
          amountHex: "0x1388",
          ok: true,
          status: "0x1",
          gasUsed: "0x31000",
          preBalance: "0x1000",
          postBalance: "0x9000",
          grossProfit: "0x8000",
          returnData: "0x",
        },
      ],
      bestAmountHex: "0x1388",
      bestGrossProfit: "0x8000",
      bestGasUsed: 0x31000,
      bestPreBalance: "0x1000",
      bestPostBalance: "0x9000",
      fineProbes: ["0x1388", "0x1130"],
      xVertex: "0x1388",
      trialsRun: 2,
    },
  ];

  class TwoStageMockEngine implements NativeMdbxRevmEngine {
    tipStatus(): string { return JSON.stringify({ hasMdbx: false }); }
    checkBlockHash(): number | null { return null; }
    verifyTip(): string { return JSON.stringify({ ok: true }); }
    registerCodeBundle(): boolean { return true; }
    setBlockHead(): boolean { return true; }
    applyVerifiedTipDelta(): string { return JSON.stringify({ ok: true }); }
    seedBlockState(): boolean { return true; }
    readMdbxAccountRaw(): string { return JSON.stringify({ exists: false }); }
    readMdbxStorageRaw(): string { return `0x${"00".repeat(32)}`; }
    readMdbxBytecodeRaw(): string | null { return null; }
    simulateVictimR1(): string { return JSON.stringify({ ok: false }); }
    async simulateVictimR1Async(): Promise<string> { return this.simulateVictimR1(); }
    executeR2Probes(): string { return JSON.stringify({ ok: false }); }
    async executeR2ProbesAsync(): Promise<string> { return this.executeR2Probes(); }
    priceDirtyEdgesParallel(): string { return JSON.stringify({ ok: false }); }
    async priceDirtyEdgesParallelAsync(): Promise<string> { return this.priceDirtyEdgesParallel(); }
    stressReadRandomMdbx(): string { return "{}"; }
    stats(): string { return "{}"; }

    executeR3aSizing(payloadJson: string): string {
      const req = JSON.parse(payloadJson) as Record<string, unknown> & { cycles: Array<{ id: string }> };
      seenJsonReqs.push(req);
      return JSON.stringify({
        ok: true,
        cycles: mockCyclesOut(req.cycles.map((c) => c.id)),
        l2MdbxReads: 9,
        execMs: 1.2,
      });
    }
    async executeR3aSizingAsync(payloadJson: string): Promise<string> {
      return this.executeR3aSizing(payloadJson);
    }
    executeR3aSizingBin(payload: Buffer): Buffer {
      const req = decodeMdbxR3aReqBin(payload);
      seenBinReqs.push(req);
      return encodeMdbxR3aRespBin({
        ok: true,
        missingCodeBundleIds: [],
        cycles: mockCyclesOut(req.cycles.map((c) => c.id ?? "")),
        l2MdbxReads: 9,
        execMs: 1.2,
      });
    }
    async executeR3aSizingBinAsync(payload: Buffer): Promise<Buffer> {
      return this.executeR3aSizingBin(payload);
    }
  }

  const ctor = TwoStageMockEngine as unknown as NativeMdbxRevmEngineCtor;
  const input = {
    parentNumber: 26_695_000,
    parentHash: PARENT_HASH,
    targetEnv: SAMPLE_ENV,
    cycles: [
      {
        id: "r3a-2s-c0",
        profitToken: WETH,
        executor: EXECUTOR,
        owner: OWNER,
        templateCalldataHex: `0x11111111${"00".repeat(32)}`,
        patchOffsets16: [20],
        amountsHex: ["0x2710", "0xea60"],
        maxAmountIn: "0x100000",
        gasLimit: 500_000,
      },
      {
        id: "r3a-2s-c1",
        profitToken: WETH,
        executor: EXECUTOR,
        owner: OWNER,
        templateCalldataHex: `0x11111111${"00".repeat(32)}`,
        patchOffsets16: [20],
        amountsHex: ["0x2710", "0xea60"],
        gasLimit: 500_000,
      },
    ],
    twoStage: {
      enabled: true,
      wethAddress: WETH.toUpperCase().replace("0X", "0x"), // mixed/uppercase normalized to lowercase
      minNetProfitWei: "0x1000",
      fineTopK: 3,
      fineCount: 4,
    },
  };

  const prevEnv = process.env.SEARCHER_MDBX_BIN_WIRE;
  try {
    // 1. Binary wire path
    delete process.env.SEARCHER_MDBX_BIN_WIRE;
    const binBridge = new RustRevmStateBridge({ mdbxPath: null, engineCtor: ctor });
    const binRes = await binBridge.tryExecuteR3aBatch(input);
    assert.equal(binRes.kind, "executed");
    assert.equal(seenBinReqs.length, 1);
    assert.equal(seenJsonReqs.length, 0);
    assert.deepEqual(seenBinReqs[0]!.twoStage, {
      enabled: true,
      wethAddress: WETH,
      minNetProfitWei: "0x1000",
      fineTopK: 3,
      fineCount: 4,
    });
    assert.equal(seenBinReqs[0]!.cycles[0]!.maxAmountIn, "0x100000");
    assert.equal(binRes.cycles[0]!.id, "r3a-2s-c0");
    assert.equal(binRes.cycles[0]!.prunedStage, "stage_a");
    assert.equal(binRes.cycles[0]!.trials[0]!.returnData, "0xdeadc0de");
    assert.equal(binRes.cycles[0]!.trials[0]!.error, "revert");
    assert.equal(binRes.cycles[0]!.trialsRun, 1);
    assert.equal(binRes.cycles[1]!.id, "r3a-2s-c1");
    assert.equal(binRes.cycles[1]!.prunedStage, undefined);
    assert.equal(binRes.cycles[1]!.bestAmountHex, "0x1388");
    assert.equal(binRes.cycles[1]!.bestGrossProfit, "0x8000");
    assert.equal(binRes.cycles[1]!.bestGasUsed, 0x31000);
    assert.equal(binRes.cycles[1]!.bestPreBalance, "0x1000");
    assert.equal(binRes.cycles[1]!.bestPostBalance, "0x9000");
    assert.deepEqual(binRes.cycles[1]!.fineProbes, ["0x1388", "0x1130"]);
    assert.equal(binRes.cycles[1]!.xVertex, "0x1388");
    assert.equal(binRes.cycles[1]!.trialsRun, 2);

    // 2. JSON fallback path (`SEARCHER_MDBX_BIN_WIRE=0`)
    process.env.SEARCHER_MDBX_BIN_WIRE = "0";
    const jsonBridge = new RustRevmStateBridge({ mdbxPath: null, engineCtor: ctor });
    const jsonRes = await jsonBridge.tryExecuteR3aBatch(input);
    assert.equal(jsonRes.kind, "executed");
    assert.equal(seenJsonReqs.length, 1);
    assert.deepEqual(seenJsonReqs[0]!.twoStage, {
      enabled: true,
      wethAddress: WETH,
      minNetProfitWei: "0x1000",
      fineTopK: 3,
      fineCount: 4,
    });
    assert.deepEqual(jsonRes.cycles, binRes.cycles, "binary and JSON paths must return identical cycles");
  } finally {
    if (prevEnv === undefined) delete process.env.SEARCHER_MDBX_BIN_WIRE;
    else process.env.SEARCHER_MDBX_BIN_WIRE = prevEnv;
  }
});
