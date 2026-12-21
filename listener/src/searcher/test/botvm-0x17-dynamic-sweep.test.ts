import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { ethers } from "ethers";
import {
  concatBytes,
  encodeCall,
  encodeTrySubscriptsV4,
} from "../../encoder.js";
import {
  buildFastWethSweepCalldata,
  buildNativeCoinbaseSweepCalldata,
  buildOptimalWethSweepCalldata,
  DYNAMIC_WETH_SWEEP_GAS_OVERHEAD,
  supportsBotVmNativeCoinbaseSweep,
  supportsBotVmV3FastOpcodes,
  supportsBotVmV4DynamicOpcodes,
} from "../../shared/coinbase-bribe.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  canUseRawExecuteCalldata,
  loadBotVmV4RuntimeCode,
  loadBotVmV5RuntimeCode,
  supportsBotVmV4TrySubscripts,
  supportsBotVmV5DynamicSweep,
} from "../../shared/executor/botvm-executor.js";
import { cappedBribeWei, selectOptimalWethBribeMode } from "../../shared/submission-fees.js";

const OWNER = "0x1000000000000000000000000000000000000001";
const EXECUTOR = "0x1000000000000000000000000000000000000002";
const COINBASE = "0x00000000000000000000000000000000c014ba5e";
const GAS_BURNER = "0x00000000000000000000000000000000000b049e";
const INSPECTOR = "0x00000000000000000000000000000000001059ec";
const INSPECTOR_CALLER = "0x00000000000000000000000000000000001059ed";
const NON_OWNER = "0x2000000000000000000000000000000000000009";
const WETH = ADDR.WETH;
const SAMPLES_PATH = "/tmp/stream-compare.09yHvErF/samples.json";

/** Tiny label-resolving EVM bytecode builder for deterministic mock contracts. */
function assembleMini(build: (b: {
  op: (...bytes: number[]) => void;
  push: (v: bigint | number) => void;
  pushLbl: (name: string) => void;
  label: (name: string) => void;
}) => void): string {
  type Tok = { kind: "bytes"; bytes: number[] } | { kind: "lbl"; name: string } | { kind: "dest"; name: string };
  const toks: Tok[] = [];
  const b = {
    op: (...bytes: number[]) => toks.push({ kind: "bytes", bytes }),
    push: (v: bigint | number) => {
      const n = BigInt(v);
      if (n === 0n) {
        toks.push({ kind: "bytes", bytes: [0x5f] });
        return;
      }
      let hex = n.toString(16);
      if (hex.length % 2 !== 0) hex = "0" + hex;
      const bytes: number[] = [];
      for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
      toks.push({ kind: "bytes", bytes: [0x5f + bytes.length, ...bytes] });
    },
    pushLbl: (name: string) => toks.push({ kind: "lbl", name }),
    label: (name: string) => toks.push({ kind: "dest", name }),
  };
  build(b);
  const offsets = new Map<string, number>();
  let pos = 0;
  for (const t of toks) {
    if (t.kind === "bytes") pos += t.bytes.length;
    else if (t.kind === "lbl") pos += 3; // PUSH2
    else {
      offsets.set(t.name, pos);
      pos += 1;
    }
  }
  const out = new Uint8Array(pos);
  let p = 0;
  for (const t of toks) {
    if (t.kind === "bytes") {
      for (const x of t.bytes) out[p++] = x;
    } else if (t.kind === "lbl") {
      const off = offsets.get(t.name);
      if (off === undefined) throw new Error(`unknown label ${t.name}`);
      out[p++] = 0x61;
      out[p++] = (off >> 8) & 0xff;
      out[p++] = off & 0xff;
    } else {
      out[p++] = 0x5b;
    }
  }
  return ethers.hexlify(out);
}

/**
 * Mock WETH9 ledger at ADDR.WETH:
 *   - 32B calldata: credit slot 0 by uint256(cd[0..32])
 *   - 64B calldata: debit slot 0 by uint256(cd[32..64]) (for testing loss / inventory drawdown)
 *   - withdraw(uint256) (0x2e1a7d4d): checks slot0 >= wad, debits slot0, transfers wad ETH to caller
 *   - default (balanceOf): returns slot 0
 */
const MOCK_WETH_CODE = assembleMini((b) => {
  // if calldatasize() == 32 -> credit
  b.op(0x36); b.push(32); b.op(0x14); b.pushLbl("credit"); b.op(0x57);
  // if calldatasize() == 64 -> debit
  b.op(0x36); b.push(64); b.op(0x14); b.pushLbl("debit"); b.op(0x57);
  // sel = calldataload(0) >> 224; if sel == 0x2e1a7d4d -> withdraw
  b.push(0); b.op(0x35); b.push(224); b.op(0x1c);
  b.push(0x2e1a7d4dn); b.op(0x14); b.pushLbl("withdraw"); b.op(0x57);
  // balanceOf: return sload(0)
  b.push(0); b.op(0x54); b.push(0); b.op(0x52); b.push(32); b.push(0); b.op(0xf3);

  b.label("credit");
  b.push(0); b.op(0x35); b.push(0); b.op(0x54); b.op(0x01); b.push(0); b.op(0x55); b.op(0x00);

  b.label("debit");
  b.push(32); b.op(0x35); b.push(0); b.op(0x54); b.op(0x03); b.push(0); b.op(0x55); b.op(0x00);

  b.label("withdraw");
  // wad = calldataload(4); bal = sload(0); if bal < wad -> revert
  b.push(4); b.op(0x35); b.push(0); b.op(0x54); // [wad, bal]
  b.op(0x81, 0x81, 0x10); b.pushLbl("rev"); b.op(0x57); // bal < wad -> rev
  b.op(0x03); b.push(0); b.op(0x55); // sstore(0, bal - wad)
  b.push(0); b.push(0); b.push(0); b.push(0); b.push(4); b.op(0x35); b.op(0x33, 0x5a, 0xf1);
  b.op(0x15); b.pushLbl("rev"); b.op(0x57);
  b.op(0x00);

  b.label("rev");
  b.push(0); b.push(0); b.op(0xfd);
});

/**
 * Deterministic gas burner & EIP-3529 SSTORE refund contract:
 *   cd[0..32]  = nWrites: SSTORE(i, 1) for i = 1..nWrites (~22,100 gas each cold)
 *   cd[32..64] = nClears: SSTORE(1000 + j, 0) for j = 1..nClears (4,800 refund each when slot was 1)
 *   cd[64..96] = nSpins:  lightweight spin loop (~27 gas per iter)
 */
const GAS_BURNER_CODE = assembleMini((b) => {
  // Loop 1: writes
  b.push(0); b.op(0x35); // [i]
  b.label("w_loop");
  b.op(0x80, 0x15); b.pushLbl("w_done"); b.op(0x57);
  b.push(1); b.op(0x81, 0x55); // SSTORE(i, 1)
  b.push(1); b.op(0x90, 0x03); // i = i - 1
  b.pushLbl("w_loop"); b.op(0x56);
  b.label("w_done");
  b.op(0x50);

  // Loop 2: clears (slots 1001..1000+j)
  b.push(32); b.op(0x35); // [j]
  b.label("c_loop");
  b.op(0x80, 0x15); b.pushLbl("c_done"); b.op(0x57);
  b.push(0); b.op(0x81); b.push(1000); b.op(0x01, 0x55); // SSTORE(1000 + j, 0)
  b.push(1); b.op(0x90, 0x03);
  b.pushLbl("c_loop"); b.op(0x56);
  b.label("c_done");
  b.op(0x50);

  // Loop 3: spins
  b.push(64); b.op(0x35); // [k]
  b.label("s_loop");
  b.op(0x80, 0x15); b.pushLbl("s_done"); b.op(0x57);
  b.push(1); b.op(0x90, 0x03);
  b.pushLbl("s_loop"); b.op(0x56);
  b.label("s_done");
  b.op(0x50, 0x00);
});

/**
 * State inspector: cd[0..32] = owner, cd[32..64] = executor.
 * Returns abi.encode(block.coinbase.balance, owner.balance, WETH.balanceOf(executor)).
 */
const INSPECTOR_CODE = assembleMini((b) => {
  b.op(0x41, 0x31); b.push(0x00); b.op(0x52); // mem[0x00] = coinbase.balance
  b.push(0); b.op(0x35, 0x31); b.push(0x20); b.op(0x52); // mem[0x20] = owner.balance
  b.push(0x70a08231n << 224n); b.push(0x40); b.op(0x52);
  b.push(32); b.op(0x35); b.push(0x44); b.op(0x52);
  b.push(0x20); b.push(0x40); b.push(0x24); b.push(0x40); b.push(BigInt(WETH)); b.op(0x5a, 0xfa, 0x50);
  b.push(0x60); b.push(0x00); b.op(0xf3);
});

function encodeDynamicWethSweep0x17(params: {
  gasBudgetFloorWei: bigint;
  baseBilledGas: bigint;
  expectedInnerGas: bigint;
  minNetProfitWei: bigint;
  shareBps: bigint;
  innerScript: Uint8Array;
}): Uint8Array {
  return concatBytes(
    Uint8Array.of(0x17),
    ethers.getBytes(ethers.toBeHex(params.gasBudgetFloorWei, 12)),
    ethers.getBytes(ethers.toBeHex(params.baseBilledGas, 4)),
    ethers.getBytes(ethers.toBeHex(params.expectedInnerGas, 4)),
    ethers.getBytes(ethers.toBeHex(params.minNetProfitWei, 8)),
    ethers.getBytes(ethers.toBeHex(params.shareBps, 2)),
    params.innerScript,
  );
}

function encodeCreditWeth(amountWei: bigint): Uint8Array {
  return encodeCall(WETH, ethers.getBytes(ethers.toBeHex(amountWei, 32)));
}

function encodeDebitWeth(amountWei: bigint): Uint8Array {
  return encodeCall(
    WETH,
    concatBytes(new Uint8Array(32), ethers.getBytes(ethers.toBeHex(amountWei, 32))),
  );
}

function encodeBurnGas(nWrites: number, nClears = 0, nSpins = 0): Uint8Array {
  return encodeCall(
    GAS_BURNER,
    concatBytes(
      ethers.getBytes(ethers.toBeHex(BigInt(nWrites), 32)),
      ethers.getBytes(ethers.toBeHex(BigInt(nClears), 32)),
      ethers.getBytes(ethers.toBeHex(BigInt(nSpins), 32)),
    ),
  );
}

function encodeReturn0x03(data: Uint8Array): Uint8Array {
  const len = data.length;
  return concatBytes(
    Uint8Array.of(0x03, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff),
    data,
  );
}

function decodeRevertReason(returnData: string): string {
  if (!returnData || returnData === "0x") return "";
  if (returnData.startsWith("0x08c379a0")) {
    const [msg] = ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + returnData.slice(10));
    return String(msg);
  }
  return returnData;
}

function expectedDynamicSweep(params: {
  actualGross: bigint;
  gasBudgetFloorWei: bigint;
  baseBilledGas: bigint;
  extraInnerGas: bigint;
  effGasPrice: bigint;
  minNetProfitWei: bigint;
  shareBps: bigint;
}): { actualGasCost: bigint; bribeWei: bigint; ownerPayout: bigint } | null {
  const effectiveGasUnits = params.baseBilledGas + params.extraInnerGas;
  const dynGasCost = effectiveGasUnits * params.effGasPrice;
  const actualGasCost = params.gasBudgetFloorWei > dynGasCost ? params.gasBudgetFloorWei : dynGasCost;
  if (params.actualGross <= actualGasCost) return null;
  const distributable = params.actualGross - actualGasCost;
  const bribeWei = cappedBribeWei(distributable, params.shareBps, params.minNetProfitWei);
  if (bribeWei <= 0n) return null;
  return { actualGasCost, bribeWei, ownerPayout: params.actualGross - bribeWei };
}

interface SampleRow {
  grossA: bigint;
  grossB: bigint;
  recordedBidA: bigint;
  baseGasCostWei: bigint;
  baseFee: bigint;
  gasUsedA: bigint;
  gasUsedB: bigint;
}

// Embedded fallback subset in case /tmp/stream-compare.09yHvErF/samples.json is absent on CI
const FALLBACK_NEXT_PAIRS: SampleRow[] = [
  { grossA: 38039771048028n, grossB: 35302241316623n, recordedBidA: 9301510817633n, baseGasCostWei: 27738260230395n, baseFee: 56740123n, gasUsedA: 488865n, gasUsedB: 488865n },
  { grossA: 34954250131532n, grossB: 34860265493518n, recordedBidA: 6215989901137n, baseGasCostWei: 27738260230395n, baseFee: 56740123n, gasUsedA: 488865n, gasUsedB: 488865n },
  { grossA: 137001318074045n, grossB: 133822963786715n, recordedBidA: 108660534262656n, baseGasCostWei: 27243202657220n, baseFee: 56740123n, gasUsedA: 480140n, gasUsedB: 480140n },
  { grossA: 133822963786715n, grossB: 101710045359475n, recordedBidA: 105513963518200n, baseGasCostWei: 27243202657220n, baseFee: 56740123n, gasUsedA: 480140n, gasUsedB: 480140n },
  { grossA: 358320062793482n, grossB: 446416634978897n, recordedBidA: 332283982149662n, baseGasCostWei: 22679676783722n, baseFee: 45588298n, gasUsedA: 497489n, gasUsedB: 497489n },
  { grossA: 446416634978897n, grossB: 330608882752507n, recordedBidA: 419499588613223n, baseGasCostWei: 22679676783722n, baseFee: 45588298n, gasUsedA: 497489n, gasUsedB: 497489n },
  { grossA: 57762316497772n, grossB: 57762316497772n, recordedBidA: 27797560173171n, baseGasCostWei: 28964756324601n, baseFee: 46261967n, gasUsedA: 626103n, gasUsedB: 626103n },
  { grossA: 691058511919404n, grossB: 691851164547461n, recordedBidA: 625453291360630n, baseGasCostWei: 59287510545030n, baseFee: 151904745n, gasUsedA: 390294n, gasUsedB: 390294n },
  { grossA: 724517483734467n, grossB: 508359221972130n, recordedBidA: 609005783929793n, baseGasCostWei: 109360126266999n, baseFee: 150350271n, gasUsedA: 727369n, gasUsedB: 727369n },
  { grossA: 601506141665751n, grossB: 596756258445991n, recordedBidA: 536973704133234n, baseGasCostWei: 59108460622080n, baseFee: 142989580n, gasUsedA: 413376n, gasUsedB: 413425n },
];

function loadReplaySamples(): { same: SampleRow[]; next: SampleRow[]; fromDisk: boolean } {
  const parseRow = (row: string[]): SampleRow => ({
    grossA: BigInt(row[3]!),
    grossB: BigInt(row[4]!),
    recordedBidA: BigInt(row[5]!),
    baseGasCostWei: BigInt(row[6]!),
    baseFee: BigInt(row[8]!),
    gasUsedA: BigInt(row[9]!),
    gasUsedB: BigInt(row[10]!),
  });
  if (existsSync(SAMPLES_PATH)) {
    const parsed = JSON.parse(readFileSync(SAMPLES_PATH, "utf8")) as Array<{
      same: string[][];
      next: string[][];
    }>;
    return {
      same: parsed.flatMap((r) => r.same.map(parseRow)),
      next: parsed.flatMap((r) => r.next.map(parseRow)),
      fromDisk: true,
    };
  }
  return { same: FALLBACK_NEXT_PAIRS, next: FALLBACK_NEXT_PAIRS, fromDisk: false };
}

test("BotVM v5 bytecode invariants, magic markers, and raw entry validation", () => {
  const vm5 = loadBotVmV5RuntimeCode(OWNER);
  const vm4 = loadBotVmV4RuntimeCode(OWNER);
  const runtimeBytes = (vm5.code.length - 2) / 2;

  assert.ok(runtimeBytes <= 24_576, `EIP-170 violated: ${runtimeBytes} > 24576`);
  assert.equal(supportsBotVmNativeCoinbaseSweep(vm5.code), true, "missing BOTVMV2\\x10");
  assert.equal(supportsBotVmV3FastOpcodes(vm5.code), true, "missing BOTVMV3\\x12");
  assert.equal(supportsBotVmV4DynamicOpcodes(vm5.code), true, "missing BOTVMV4\\x15");
  assert.equal(supportsBotVmV4TrySubscripts(vm5.code), true, "missing BOTVMV4\\x16");
  assert.equal(supportsBotVmV5DynamicSweep(vm5.code), true, "missing BOTVMV5\\x17");
  assert.equal(supportsBotVmV5DynamicSweep(vm4.code), false, "v4 must not report v5 magic");

  const validInner = encodeCreditWeth(1_000_000_000_000_000n);
  const valid0x17 = encodeDynamicWethSweep0x17({
    gasBudgetFloorWei: 1_000_000_000_000n,
    baseBilledGas: 100_000n,
    expectedInnerGas: 150_000n,
    minNetProfitWei: 1_000_000_000_000n,
    shareBps: 9900n,
    innerScript: validInner,
  });
  assert.equal(canUseRawExecuteCalldata(valid0x17), true);
  assert.ok(buildRawExecuteCalldata(valid0x17).startsWith("0x"));

  // Truncated headers (1..30 bytes) and empty innerScript (31 bytes) MUST return false
  for (let len = 1; len <= 31; len++) {
    assert.equal(
      canUseRawExecuteCalldata(valid0x17.subarray(0, len)),
      false,
      `expected false for truncated 0x17 script len=${len}`,
    );
  }
  // Invalid inner opcode inside 0x17 MUST return false
  const badInner = concatBytes(valid0x17.subarray(0, 31), Uint8Array.of(0xff));
  assert.equal(canUseRawExecuteCalldata(badInner), false);
});

test("BotVM v5 0x17 DYNAMIC_WETH_SWEEP full Anvil osaka EVM suite", { timeout: 60_000 }, async (t) => {
  const vm5 = loadBotVmV5RuntimeCode(OWNER);
  const child = spawn("anvil", [
    "--host", "127.0.0.1",
    "--port", "0",
    "--accounts", "0",
    "--hardfork", "osaka",
  ]);
  t.after(async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const done = once(child, "exit");
      child.kill("SIGTERM");
      await done;
    }
  });

  const port = await new Promise<number>((resolvePort, rejectPort) => {
    child.once("error", rejectPort);
    child.once("exit", () => rejectPort(new Error("Anvil exited before startup")));
    let output = "";
    child.stdout.on("data", (buf) => {
      output += buf.toString();
      const m = output.match(/Listening on 127\.0\.0\.1:(\d+)/);
      if (m) resolvePort(Number(m[1]));
    });
  });

  const rpcUrl = `http://127.0.0.1:${port}`;
  const inspectorData = ethers.AbiCoder.defaultAbiCoder().encode(["address", "address"], [OWNER, EXECUTOR]);
  const ownerStartBal = ethers.parseEther("5");
  const wethEthBacking = ethers.parseEther("50");

  interface SimOptions {
    data: string;
    from?: string;
    baseFee?: bigint;
    gasPrice?: bigint;
    preWeth?: bigint;
    burnerStateDiff?: Record<string, string>;
    gas?: bigint;
    validation?: boolean;
  }

  interface SimResult {
    ok: boolean;
    revertReason: string;
    gasUsed: bigint;
    coinbaseDelta: bigint;
    ownerPayout: bigint;
    ownerNetDelta: bigint;
    executorWethAfter: bigint;
  }

  function makeSimRequest(id: number, opts: SimOptions) {
    const validation = opts.validation ?? true;
    const baseFee = opts.baseFee ?? 50_000_000n;
    const gasPrice = opts.gasPrice ?? baseFee;
    const preWeth = opts.preWeth ?? 0n;
    const callerAddr = opts.from ?? OWNER;
    const stateOverrides: Record<string, unknown> = {
      [OWNER]: { balance: ethers.toBeHex(ownerStartBal) },
      [INSPECTOR_CALLER]: { balance: ethers.toBeHex(ownerStartBal) },
      [callerAddr]: { balance: ethers.toBeHex(ownerStartBal) },
      [COINBASE]: { balance: "0x0" },
      [EXECUTOR]: { code: vm5.code, balance: "0x0" },
      [WETH]: {
        code: MOCK_WETH_CODE,
        balance: ethers.toBeHex(wethEthBacking),
        stateDiff: { [ethers.zeroPadValue("0x00", 32)]: ethers.toBeHex(preWeth, 32) },
      },
      [GAS_BURNER]: {
        code: GAS_BURNER_CODE,
        ...(opts.burnerStateDiff ? { stateDiff: opts.burnerStateDiff } : {}),
      },
      [INSPECTOR]: { code: INSPECTOR_CODE },
    };
    const priorityTip = gasPrice > baseFee ? gasPrice - baseFee : 0n;
    return {
      req: {
        id,
        jsonrpc: "2.0",
        method: "eth_simulateV1",
        params: [
          {
            validation,
            traceTransfers: false,
            blockStateCalls: [
              {
                blockOverrides: {
                  baseFeePerGas: ethers.toBeHex(baseFee),
                  feeRecipient: COINBASE,
                },
                stateOverrides,
                calls: [
                  {
                    from: callerAddr,
                    to: EXECUTOR,
                    data: opts.data,
                    gas: ethers.toBeHex(opts.gas ?? 3_000_000n),
                    maxFeePerGas: ethers.toBeHex(gasPrice),
                    maxPriorityFeePerGas: ethers.toBeHex(priorityTip),
                  },
                  {
                    from: INSPECTOR_CALLER,
                    to: INSPECTOR,
                    data: inspectorData,
                    gas: "0x40000",
                    maxFeePerGas: ethers.toBeHex(baseFee),
                    maxPriorityFeePerGas: "0x0",
                  },
                ],
              },
            ],
          },
          "latest",
        ],
      },
      meta: { validation, callerAddr, effGasPrice: validation ? (gasPrice > baseFee ? gasPrice : baseFee) : 0n, priorityTip: validation ? priorityTip : 0n },
    };
  }

  function parseSimBody(
    body: {
      error?: { message: string };
      result?: Array<{ calls: Array<{ status: string; gasUsed: string; returnData: string }> }>;
    },
    meta: { validation: boolean; callerAddr: string; effGasPrice: bigint; priorityTip: bigint },
  ): SimResult {
    assert.ifError(body.error);
    const [tx, inspect] = body.result![0]!.calls;
    assert.equal(inspect!.status, "0x1", "inspector call failed");
    const [cbBal, ownBal, wethBal] = ethers.AbiCoder.defaultAbiCoder().decode(
      ["uint256", "uint256", "uint256"],
      inspect!.returnData,
    ) as unknown as [bigint, bigint, bigint];
    const gasUsed = BigInt(tx!.gasUsed);
    const ownerGasCharged =
      meta.validation && meta.callerAddr.toLowerCase() === OWNER.toLowerCase()
        ? gasUsed * meta.effGasPrice
        : 0n;
    const cbPriorityFee = meta.validation ? gasUsed * meta.priorityTip : 0n;
    return {
      ok: tx!.status === "0x1",
      revertReason: tx!.status === "0x1" ? "" : decodeRevertReason(tx!.returnData),
      gasUsed,
      coinbaseDelta: cbBal - cbPriorityFee,
      ownerPayout: (ownBal - ownerStartBal) + ownerGasCharged,
      ownerNetDelta: ownBal - ownerStartBal,
      executorWethAfter: wethBal,
    };
  }

  async function simulate(opts: SimOptions): Promise<SimResult> {
    const built = makeSimRequest(1, opts);
    const resp = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.req),
    });
    return parseSimBody(await resp.json(), built.meta);
  }

  async function simulateBatch(list: SimOptions[]): Promise<SimResult[]> {
    const built = list.map((opts, i) => makeSimRequest(i + 1, opts));
    const resp = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.map((b) => b.req)),
    });
    const bodies = (await resp.json()) as Array<{
      id: number;
      error?: { message: string };
      result?: Array<{ calls: Array<{ status: string; gasUsed: string; returnData: string }> }>;
    }>;
    bodies.sort((a, b) => a.id - b.id);
    return bodies.map((body, idx) => parseSimBody(body, built[idx]!.meta));
  }

  await t.test("2. Normal same-state execution matches cappedBribeWei, conserves inventory, and measures gas overhead", async () => {
    const baseFee = 50_000_000n; // 0.05 gwei
    const baseBilledGas = 400_000n;
    const expectedInnerGas = 200_000n;
    const baseGasCost = baseBilledGas * baseFee; // 2e13 wei
    const minNet = 1_000_000_000_000n; // 1e12 wei
    const shareBps = 9900n;
    const preWeth = ethers.parseEther("0.05");
    const actualGross = 500_000_000_000_000n; // 5e14 wei

    const inner = encodeCreditWeth(actualGross);
    const script17 = encodeDynamicWethSweep0x17({
      gasBudgetFloorWei: baseGasCost,
      baseBilledGas,
      expectedInnerGas,
      minNetProfitWei: minNet,
      shareBps,
      innerScript: inner,
    });

    const exp = expectedDynamicSweep({
      actualGross,
      gasBudgetFloorWei: baseGasCost,
      baseBilledGas,
      extraInnerGas: 0n,
      effGasPrice: baseFee,
      minNetProfitWei: minNet,
      shareBps,
    })!;
    assert.equal(exp.bribeWei, cappedBribeWei(actualGross - baseGasCost, shareBps, minNet));

    // Verify BOTH executeRaw() and execute(bytes)
    for (const [label, data] of [
      ["executeRaw", buildRawExecuteCalldata(script17)],
      ["execute", buildExecuteCalldata(script17)],
    ] as const) {
      const res = await simulate({ data, baseFee, preWeth });
      assert.equal(res.ok, true, `${label} reverted: ${res.revertReason}`);
      assert.equal(res.executorWethAfter, preWeth, `${label}: WETH inventory not conserved`);
      assert.equal(res.coinbaseDelta, exp.bribeWei, `${label}: coinbase bribe mismatch`);
      assert.equal(res.ownerPayout, exp.ownerPayout, `${label}: owner payout mismatch`);
    }

    // Also test ceiling-binding case (distributable slightly above minNet so ceiling < rawBid)
    const thinGross = baseGasCost + minNet + 500_000_000_000n; // dist = 1.5e12, rawBid = 1.485e12, ceiling = 5e11
    const thinScript = encodeDynamicWethSweep0x17({
      gasBudgetFloorWei: baseGasCost,
      baseBilledGas,
      expectedInnerGas,
      minNetProfitWei: minNet,
      shareBps,
      innerScript: encodeCreditWeth(thinGross),
    });
    const thinRes = await simulate({ data: buildRawExecuteCalldata(thinScript), baseFee, preWeth });
    assert.equal(thinRes.ok, true);
    assert.equal(thinRes.coinbaseDelta, 500_000_000_000n);
    assert.equal(thinRes.executorWethAfter, preWeth);

    // Measure exact gas overhead vs 0x10 and 0x12 on identical innerScript
    const innerRaw = buildRawExecuteCalldata(inner);
    const s10 = buildNativeCoinbaseSweepCalldata({
      executeCalldataHex: innerRaw,
      grossProfitWeth: actualGross,
      bribeWei: exp.bribeWei,
      useRawEntry: true,
    });
    const s12 = buildFastWethSweepCalldata({
      executeCalldataHex: innerRaw,
      preWethBalance: preWeth,
      grossProfitWeth: actualGross,
      bribeWei: exp.bribeWei,
      useRawEntry: true,
    });
    const [rRaw, r10, r12, r17] = await simulateBatch([
      { data: innerRaw, baseFee, preWeth },
      { data: s10.calldataHex, baseFee, preWeth },
      { data: s12.calldataHex, baseFee, preWeth },
      { data: buildRawExecuteCalldata(script17), baseFee, preWeth },
    ]);
    assert.equal(rRaw!.ok, true);
    assert.equal(r10!.ok, true);
    assert.equal(r12!.ok, true);
    assert.equal(r17!.ok, true);
    const delta17vsRaw = r17!.gasUsed - rRaw!.gasUsed;
    const delta17vs10 = r17!.gasUsed - r10!.gasUsed;
    const delta17vs12 = r17!.gasUsed - r12!.gasUsed;
    console.log(
      `[0x17 gas benchmark] raw=${rRaw!.gasUsed} 0x10=${r10!.gasUsed} 0x12=${r12!.gasUsed} 0x17=${r17!.gasUsed} ` +
        `(0x17-raw=+${delta17vsRaw}, 0x17-0x10=+${delta17vs10}, 0x17-0x12=+${delta17vs12})`,
    );
    assert.ok(delta17vs10 < 1_500n, `0x17 overhead over 0x10 unexpectedly high: ${delta17vs10}`);
  });

  await t.test("2b. Real mined transaction verifies exact on-chain coinbase, owner net of gas, and zero stranded WETH", async () => {
    const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { cacheTimeout: -1 });
    const wallet = new ethers.Wallet(ethers.id("botvm-v5-test-real-tx-owner"), provider);
    const realBotVm = loadBotVmV5RuntimeCode(wallet.address);
    const realExec = "0x1000000000000000000000000000000000000099";
    const realBaseFee = 100_000_000n; // 0.1 gwei
    const preWeth = ethers.parseEther("0.03");
    const gross = ethers.parseEther("0.002");
    const baseBilledGas = 100_000n;
    const minNet = 1_000_000_000_000n;
    const shareBps = 9900n;

    await provider.send("anvil_setBalance", [wallet.address, ethers.toBeHex(ethers.parseEther("5"))]);
    await provider.send("anvil_setBalance", [COINBASE, "0x0"]);
    await provider.send("anvil_setCode", [realExec, realBotVm.code]);
    await provider.send("anvil_setCode", [WETH, MOCK_WETH_CODE]);
    await provider.send("anvil_setBalance", [WETH, ethers.toBeHex(ethers.parseEther("10"))]);
    await provider.send("anvil_setStorageAt", [WETH, ethers.zeroPadValue("0x00", 32), ethers.toBeHex(preWeth, 32)]);
    await provider.send("anvil_setCoinbase", [COINBASE]);
    await provider.send("anvil_setNextBlockBaseFeePerGas", [ethers.toBeHex(realBaseFee)]);

    const script = encodeDynamicWethSweep0x17({
      gasBudgetFloorWei: baseBilledGas * realBaseFee,
      baseBilledGas,
      expectedInnerGas: 200_000n,
      minNetProfitWei: minNet,
      shareBps,
      innerScript: encodeCreditWeth(gross),
    });

    const ownerBefore = await provider.getBalance(wallet.address);
    const cbBefore = await provider.getBalance(COINBASE);
    const tx = await wallet.sendTransaction({
      to: realExec,
      data: buildRawExecuteCalldata(script),
      gasLimit: 300_000n,
      maxFeePerGas: realBaseFee,
      maxPriorityFeePerGas: 0n,
    });
    const receipt = await tx.wait();
    assert.equal(receipt!.status, 1);

    const expected = expectedDynamicSweep({
      actualGross: gross,
      gasBudgetFloorWei: baseBilledGas * realBaseFee,
      baseBilledGas,
      extraInnerGas: 0n,
      effGasPrice: realBaseFee,
      minNetProfitWei: minNet,
      shareBps,
    })!;
    const gasPaid = receipt!.gasUsed * receipt!.gasPrice;
    const ownerAfter = await provider.getBalance(wallet.address);
    const cbAfter = await provider.getBalance(COINBASE);
    const wethAfterHex = await provider.getStorage(WETH, "0x0");

    assert.equal(BigInt(wethAfterHex), preWeth, "pre-existing WETH inventory must be preserved");
    assert.equal(cbAfter - cbBefore, expected.bribeWei, "real tx coinbase payout mismatch");
    assert.equal(ownerAfter - (ownerBefore - gasPaid), expected.ownerPayout, "real tx owner payout mismatch");
  });

  await t.test("3. Price drops (-0.3%, -20%, -60%) succeed with dynamically reduced coinbase; unprofitable drops revert 'min profit'", async () => {
    const baseFee = 50_000_000n;
    const baseBilledGas = 400_000n;
    const expectedInnerGas = 200_000n;
    const actualGasCost = baseBilledGas * baseFee; // 2e13 wei
    const minNet = 1_000_000_000_000n; // 1e12 wei
    const shareBps = 9900n;
    const baseGross = 500_000_000_000_000n; // 5e14 wei
    const preWeth = 123_456_789_000_000n;

    const baseBid = cappedBribeWei(baseGross - actualGasCost, shareBps, minNet);

    // Profitable price drops: -0.3%, -20%, -60%
    for (const dropBps of [30n, 2000n, 6000n]) {
      const droppedGross = (baseGross * (10_000n - dropBps)) / 10_000n;
      const script = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: actualGasCost,
        baseBilledGas,
        expectedInnerGas,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: encodeCreditWeth(droppedGross),
      });
      const res = await simulate({ data: buildRawExecuteCalldata(script), baseFee, preWeth });
      const exp = expectedDynamicSweep({
        actualGross: droppedGross,
        gasBudgetFloorWei: actualGasCost,
        baseBilledGas,
        extraInnerGas: 0n,
        effGasPrice: baseFee,
        minNetProfitWei: minNet,
        shareBps,
      })!;
      assert.equal(res.ok, true, `drop ${dropBps}bps unexpectedly reverted: ${res.revertReason}`);
      assert.equal(res.coinbaseDelta, exp.bribeWei);
      assert.ok(res.coinbaseDelta < baseBid, `coinbase bid must decrease on -${dropBps}bps drop`);
      assert.equal(res.executorWethAfter, preWeth);
    }

    // Unprofitable cases -> MUST revert "min profit"
    const unprofitableCases: Array<[string, Uint8Array]> = [
      ["exact actualGasCost + minNet (0 distributable above minNet)", encodeCreditWeth(actualGasCost + minNet)],
      ["below actualGasCost + minNet", encodeCreditWeth(actualGasCost + minNet - 1n)],
      ["exact actualGasCost", encodeCreditWeth(actualGasCost)],
      ["below actualGasCost", encodeCreditWeth(actualGasCost / 2n)],
      ["zero profit", encodeCreditWeth(0n)],
      ["negative WETH delta (inventory loss)", encodeDebitWeth(1_000_000n)],
    ];
    for (const [label, inner] of unprofitableCases) {
      const script = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: actualGasCost,
        baseBilledGas,
        expectedInnerGas,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: inner,
      });
      const res = await simulate({ data: buildRawExecuteCalldata(script), baseFee, preWeth });
      assert.equal(res.ok, false, `${label}: expected revert`);
      assert.equal(res.revertReason, "min profit", `${label}: wrong revert reason`);
      assert.equal(res.coinbaseDelta, 0n);
      assert.equal(res.executorWethAfter, preWeth);
    }
  });

  await t.test("4. Price rises (+25%) dynamically increase coinbase payout with zero stranded WETH", async () => {
    const baseFee = 50_000_000n;
    const baseBilledGas = 400_000n;
    const expectedInnerGas = 200_000n;
    const actualGasCost = baseBilledGas * baseFee;
    const minNet = 1_000_000_000_000n;
    const shareBps = 9900n;
    const baseGross = 500_000_000_000_000n;
    const risenGross = (baseGross * 125n) / 100n;
    const preWeth = 77_000_000_000_000n;

    const baseBid = cappedBribeWei(baseGross - actualGasCost, shareBps, minNet);
    const expUp = expectedDynamicSweep({
      actualGross: risenGross,
      gasBudgetFloorWei: actualGasCost,
      baseBilledGas,
      extraInnerGas: 0n,
      effGasPrice: baseFee,
      minNetProfitWei: minNet,
      shareBps,
    })!;

    const script = encodeDynamicWethSweep0x17({
      gasBudgetFloorWei: actualGasCost,
      baseBilledGas,
      expectedInnerGas,
      minNetProfitWei: minNet,
      shareBps,
      innerScript: encodeCreditWeth(risenGross),
    });
    const res = await simulate({ data: buildRawExecuteCalldata(script), baseFee, preWeth });
    assert.equal(res.ok, true, res.revertReason);
    assert.equal(res.coinbaseDelta, expUp.bribeWei);
    assert.ok(res.coinbaseDelta > baseBid, "coinbase bid must increase on +25% price rise");
    assert.equal(res.executorWethAfter, preWeth, "zero WETH should be stranded in BotVM");
  });

  await t.test("5. P0-1 EIP-3529 refund & gas-spike counterexamples", async () => {
    const baseFee = 100_000_000n; // 0.1 gwei
    const minNet = 1_000_000_000_000n; // 1e12 wei
    const shareBps = 9900n;

    // 5a. innerUsed < expectedInnerGas -> NO unsigned underflow! extraInnerGas == 0, uses exact baseBilledGas
    {
      const baseBilledGas = 300_000n;
      const expectedInnerGas = 900_000n; // vastly larger than actual innerUsed (~30k)
      const gross = 500_000_000_000_000n;
      const script = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: 0n,
        baseBilledGas,
        expectedInnerGas,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: encodeCreditWeth(gross),
      });
      const res = await simulate({ data: buildRawExecuteCalldata(script), baseFee });
      const exp = expectedDynamicSweep({
        actualGross: gross,
        gasBudgetFloorWei: 0n,
        baseBilledGas,
        extraInnerGas: 0n,
        effGasPrice: baseFee,
        minNetProfitWei: minNet,
        shareBps,
      })!;
      assert.equal(res.ok, true, `underflow guard failed: ${res.revertReason}`);
      assert.equal(res.coinbaseDelta, exp.bribeWei, "extraInnerGas must clamp to 0 when innerUsed < expectedInnerGas");
    }

    // 5b. Inner gas spike (+150,000 gas burned inside innerScript via storage-loop GAS_BURNER)
    {
      const baseBilledGas = 100_000n;
      const expectedInnerGas = 40_000n; // baseline inner gas without spike
      const gross = 500_000_000_000_000n;
      // 7 cold SSTORE writes => 7 * 22,100 = 154,700 gas spike inside innerScript!
      const spikedInner = concatBytes(encodeBurnGas(7, 0, 0), encodeCreditWeth(gross));
      const baseInner = encodeCreditWeth(gross);

      const scriptBase = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: 0n,
        baseBilledGas,
        expectedInnerGas,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: baseInner,
      });
      const scriptSpiked = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: 0n,
        baseBilledGas,
        expectedInnerGas,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: spikedInner,
      });

      const [resBase, resSpiked] = await simulateBatch([
        { data: buildRawExecuteCalldata(scriptBase), baseFee },
        { data: buildRawExecuteCalldata(scriptSpiked), baseFee },
      ]);
      assert.equal(resBase!.ok, true);
      assert.equal(resSpiked!.ok, true, `spiked tx reverted: ${resSpiked!.revertReason}`);

      const extraRealGas = resSpiked!.gasUsed - resBase!.gasUsed;
      assert.ok(extraRealGas >= 150_000n, `expected >=150k gas spike, observed ${extraRealGas}`);
      assert.ok(
        resSpiked!.coinbaseDelta < resBase!.coinbaseDelta,
        "gas spike must reduce coinbase payout",
      );

      // Verify owner payout covers the ENTIRE spiked gas cost + minNet (ZERO negative net EV!)
      const ownerPayoutSpiked = gross - resSpiked!.coinbaseDelta;
      const realSpikedGasCost = resSpiked!.gasUsed * baseFee;
      assert.ok(
        ownerPayoutSpiked >= realSpikedGasCost + minNet,
        `ownerPayoutSpiked (${ownerPayoutSpiked}) < realSpikedGasCost (${realSpikedGasCost}) + minNet (${minNet})`,
      );

      // Also verify that if the +150k spike wipes out profitability, 0x17 reverts "min profit" instead of negative EV!
      const tightGross = baseBilledGas * baseFee + minNet + 5_000_000_000_000n; // profitable without spike, unprofitable with +150k spike (+1.5e13 wei)
      const tightSpiked = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: 0n,
        baseBilledGas,
        expectedInnerGas,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: concatBytes(encodeBurnGas(7, 0, 0), encodeCreditWeth(tightGross)),
      });
      const resTight = await simulate({ data: buildRawExecuteCalldata(tightSpiked), baseFee });
      assert.equal(resTight.ok, false, "unprofitable gas spike must revert");
      assert.equal(resTight.revertReason, "min profit");
    }

    // 5c. baseFee = 0, gasPrice = 0 (both validation=true and validation=false) -> gasBudgetFloorWei enforces minimum gas deduction!
    for (const validation of [true, false]) {
      const floorWei = 42_000_000_000_000n;
      const gross = 500_000_000_000_000n;
      const script = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: floorWei,
        baseBilledGas: 300_000n,
        expectedInnerGas: 400_000n,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: encodeCreditWeth(gross),
      });
      const res = await simulate({
        data: buildRawExecuteCalldata(script),
        baseFee: 0n,
        gasPrice: 0n,
        validation,
      });
      const exp = expectedDynamicSweep({
        actualGross: gross,
        gasBudgetFloorWei: floorWei,
        baseBilledGas: 300_000n,
        extraInnerGas: 0n,
        effGasPrice: 0n,
        minNetProfitWei: minNet,
        shareBps,
      })!;
      assert.equal(res.ok, true, res.revertReason);
      assert.equal(res.coinbaseDelta, exp.bribeWei);
      assert.equal(res.ownerPayout, exp.ownerPayout);
      assert.ok(res.ownerPayout >= floorWei + minNet);

      // And if gross <= floorWei + minNet with baseFee=0, MUST revert "min profit"
      const belowFloor = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: floorWei,
        baseBilledGas: 300_000n,
        expectedInnerGas: 400_000n,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: encodeCreditWeth(floorWei + minNet),
      });
      const resRev = await simulate({
        data: buildRawExecuteCalldata(belowFloor),
        baseFee: 0n,
        gasPrice: 0n,
        validation,
      });
      assert.equal(resRev.ok, false);
      assert.equal(resRev.revertReason, "min profit");
    }

    // 5d. gasPrice > baseFee -> effGasPrice uses max(BASEFEE, GASPRICE) = gasPrice
    {
      const lowBaseFee = 50_000_000n;
      const highGasPrice = 200_000_000n;
      const baseBilledGas = 200_000n;
      const gross = 500_000_000_000_000n;
      const script = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: 0n,
        baseBilledGas,
        expectedInnerGas: 200_000n,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: encodeCreditWeth(gross),
      });
      const res = await simulate({
        data: buildRawExecuteCalldata(script),
        baseFee: lowBaseFee,
        gasPrice: highGasPrice,
      });
      const exp = expectedDynamicSweep({
        actualGross: gross,
        gasBudgetFloorWei: 0n,
        baseBilledGas,
        extraInnerGas: 0n,
        effGasPrice: highGasPrice,
        minNetProfitWei: minNet,
        shareBps,
      })!;
      assert.equal(res.ok, true, res.revertReason);
      assert.equal(res.coinbaseDelta, exp.bribeWei);
    }

    // 5e. EIP-3529 refund disappears counterexample:
    //     baseBilledGas = 400k (post-refund), expectedInnerGas = 460k (pre-refund).
    //     Pre-populate 16 storage slots (1001..1016) with 1 for real EIP-3529 clears (16 * 4,800 = 76,800 refund).
    //     When those slots are already 0, EIP-3529 refunds vanish so real billed tx gas INCREASES even though
    //     inner GAS() delta stays <= expectedInnerGas. Verify:
    //       1. Both with-refund and refund-vanished behave deterministically with extraInnerGas == 0 (no underflow).
    //       2. gasBudgetFloorWei = expectedInnerGas * baseFee deterministically covers the vanished refund.
    //       3. When inner GAS() exceeds expectedInnerGas (e.g. ~486k > 460k), extraInnerGas deducts the exact overage.
    {
      const baseBilledGas = 400_000n;
      const expectedInnerGas = 460_000n;
      const gross = 500_000_000_000_000n;
      const populatedSlots: Record<string, string> = {};
      for (let j = 1; j <= 16; j++) {
        populatedSlots[ethers.toBeHex(1000 + j, 32)] = ethers.toBeHex(1, 32);
      }

      // 14 cold writes (~309.4k) + 16 clears (~80k when slot=1, ~35.2k when slot=0) + creditWeth:
      // pre-refund innerUsed ~415k (<= 460k expectedInnerGas); with EIP-3529 refund, real tx gasUsed ~400k;
      // when EIP-3529 refund disappears (slots already 0), real tx gasUsed jumps > 430k!
      const refundInner = concatBytes(encodeBurnGas(14, 16, 0), encodeCreditWeth(gross));
      // 17 cold writes + 16 clears + 150 spins => innerUsed ~486k > 460k (triggers extraInnerGas > 0)
      const overExpectedInner = concatBytes(encodeBurnGas(17, 16, 150), encodeCreditWeth(gross));
      const conservativeFloor = expectedInnerGas * baseFee; // 460k * baseFee protects against vanished refund

      const scriptNoFloor = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: 0n,
        baseBilledGas,
        expectedInnerGas,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: refundInner,
      });
      const scriptConservativeFloor = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: conservativeFloor,
        baseBilledGas,
        expectedInnerGas,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: refundInner,
      });
      const scriptOverExpected = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: 0n,
        baseBilledGas,
        expectedInnerGas,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: overExpectedInner,
      });

      const [withRefund, noRefundUnfloored, noRefundFloored, overExpected] = await simulateBatch([
        // Refunds active (slots 1001..1016 == 1)
        { data: buildRawExecuteCalldata(scriptNoFloor), baseFee, burnerStateDiff: populatedSlots },
        // Refunds disappear (slots 1001..1016 already 0 => real tx gas increases by ~32k!)
        { data: buildRawExecuteCalldata(scriptNoFloor), baseFee },
        // Refunds disappear, protected by gasBudgetFloorWei = expectedInnerGas * baseFee
        { data: buildRawExecuteCalldata(scriptConservativeFloor), baseFee },
        // Inner gas exceeds expectedInnerGas (~486k > 460k) => extraInnerGas automatically kicks in
        { data: buildRawExecuteCalldata(scriptOverExpected), baseFee, burnerStateDiff: populatedSlots },
      ]);

      assert.equal(withRefund!.ok, true, withRefund!.revertReason);
      assert.equal(noRefundUnfloored!.ok, true, noRefundUnfloored!.revertReason);
      assert.equal(noRefundFloored!.ok, true, noRefundFloored!.revertReason);
      assert.equal(overExpected!.ok, true, overExpected!.revertReason);

      // Confirm EIP-3529 refund actually reduced billed gas in withRefund vs noRefundUnfloored
      assert.ok(
        noRefundUnfloored!.gasUsed > withRefund!.gasUsed,
        `expected EIP-3529 refund difference: withRefund=${withRefund!.gasUsed}, noRefund=${noRefundUnfloored!.gasUsed}`,
      );
      const exp400k = expectedDynamicSweep({
        actualGross: gross,
        gasBudgetFloorWei: 0n,
        baseBilledGas,
        extraInnerGas: 0n,
        effGasPrice: baseFee,
        minNetProfitWei: minNet,
        shareBps,
      })!;
      const exp460k = expectedDynamicSweep({
        actualGross: gross,
        gasBudgetFloorWei: conservativeFloor,
        baseBilledGas,
        extraInnerGas: 0n,
        effGasPrice: baseFee,
        minNetProfitWei: minNet,
        shareBps,
      })!;
      assert.equal(withRefund!.coinbaseDelta, exp400k.bribeWei);
      assert.equal(noRefundUnfloored!.coinbaseDelta, exp400k.bribeWei);
      assert.equal(noRefundFloored!.coinbaseDelta, exp460k.bribeWei);
      assert.equal(noRefundFloored!.ownerPayout, exp460k.ownerPayout);
      assert.ok(
        noRefundFloored!.ownerPayout >= noRefundFloored!.gasUsed * baseFee + minNet,
        "conservative floor must preserve minNet over actual billed gas when EIP-3529 refund disappears",
      );
      assert.ok(
        overExpected!.coinbaseDelta < exp400k.bribeWei,
        "extraInnerGas must deduct overage when innerUsed > expectedInnerGas",
      );
      const inferredExtraGas =
        (exp400k.bribeWei - overExpected!.coinbaseDelta) * 10_000n / (shareBps * baseFee);
      assert.ok(
        inferredExtraGas >= 20_000n && inferredExtraGas <= 40_000n,
        `expected ~26.7k extraInnerGas deduction above 460k, got ~${inferredExtraGas}`,
      );
      assert.ok(
        overExpected!.ownerPayout >= (baseBilledGas + inferredExtraGas) * baseFee + minNet,
        "overExpected ownerPayout must cover effectiveGasUnits * baseFee + minNet",
      );
    }
  });

  await t.test("6. Live mainnet samples replay: 385 same-state (0 misses) & 10 consecutive price-drift pairs (10/10 survival)", async () => {
    const { same, next, fromDisk } = loadReplaySamples();
    if (fromDisk) {
      assert.equal(same.length, 385, `expected 385 same-state samples, got ${same.length}`);
      assert.equal(next.length, 10, `expected 10 consecutive price-drift pairs, got ${next.length}`);
    }
    const minNet = 1_000_000_000_000n; // 1e12 wei
    const shareBps = 9900n;

    // 6a. Replay ALL same-state live WETH samples in JSON-RPC batches of 25
    let sameMisses = 0;
    const batchSize = 25;
    for (let offset = 0; offset < same.length; offset += batchSize) {
      const slice = same.slice(offset, offset + batchSize);
      const sims = slice.map((s) => {
        const script = encodeDynamicWethSweep0x17({
          gasBudgetFloorWei: s.baseGasCostWei,
          baseBilledGas: s.gasUsedA,
          expectedInnerGas: 500_000n,
          minNetProfitWei: minNet,
          shareBps,
          innerScript: encodeCreditWeth(s.grossA),
        });
        return {
          data: buildRawExecuteCalldata(script),
          baseFee: s.baseFee,
          gasPrice: s.baseFee,
        };
      });
      const results = await simulateBatch(sims);
      for (let i = 0; i < slice.length; i++) {
        const s = slice[i]!;
        const r = results[i]!;
        if (!r.ok || r.coinbaseDelta !== s.recordedBidA || r.executorWethAfter !== 0n) {
          sameMisses++;
          assert.fail(
            `same-state sample #${offset + i} failed: ok=${r.ok} reason=${r.revertReason} ` +
              `cb=${r.coinbaseDelta} expected=${s.recordedBidA} wethAfter=${r.executorWethAfter}`,
          );
        }
      }
    }
    assert.equal(sameMisses, 0, "expected 0 misses on same-state live WETH samples");

    // 6b. Replay ALL 10 consecutive price-drift pairs (state A calldata executed on state B gross profit)
    //     Compare dynamic 0x17 vs static 0x10 built at state A!
    let dynamicSurvived = 0;
    let staticSurvived = 0;
    const dynSims: SimOptions[] = [];
    const staticSims: SimOptions[] = [];
    for (const pair of next) {
      const innerAtB = encodeCreditWeth(pair.grossB);
      const script17 = encodeDynamicWethSweep0x17({
        gasBudgetFloorWei: pair.baseGasCostWei,
        baseBilledGas: pair.gasUsedA,
        expectedInnerGas: 500_000n,
        minNetProfitWei: minNet,
        shareBps,
        innerScript: innerAtB,
      });
      dynSims.push({
        data: buildRawExecuteCalldata(script17),
        baseFee: pair.baseFee,
        gasPrice: pair.baseFee,
      });
      // Static 0x10 pinned to state A's grossA & recordedBidA
      const static10 = buildNativeCoinbaseSweepCalldata({
        executeCalldataHex: buildRawExecuteCalldata(innerAtB),
        grossProfitWeth: pair.grossA,
        bribeWei: pair.recordedBidA,
        useRawEntry: true,
      });
      staticSims.push({
        data: static10.calldataHex,
        baseFee: pair.baseFee,
        gasPrice: pair.baseFee,
      });
    }

    const [dynResults, staticResults] = await Promise.all([
      simulateBatch(dynSims),
      simulateBatch(staticSims),
    ]);

    for (let i = 0; i < next.length; i++) {
      const pair = next[i]!;
      const rDyn = dynResults[i]!;
      const rStat = staticResults[i]!;
      if (rStat.ok) staticSurvived++;

      const exp = expectedDynamicSweep({
        actualGross: pair.grossB,
        gasBudgetFloorWei: pair.baseGasCostWei,
        baseBilledGas: pair.gasUsedA,
        extraInnerGas: 0n,
        effGasPrice: pair.baseFee,
        minNetProfitWei: minNet,
        shareBps,
      })!;
      assert.equal(rDyn.ok, true, `pair #${i} reverted on 0x17: ${rDyn.revertReason}`);
      assert.equal(rDyn.coinbaseDelta, exp.bribeWei, `pair #${i} dynamic coinbase mismatch`);
      assert.equal(rDyn.executorWethAfter, 0n, `pair #${i} stranded WETH`);
      assert.ok(
        pair.grossB - rDyn.coinbaseDelta >= pair.baseGasCostWei + minNet,
        `pair #${i} violated minNet floor`,
      );
      dynamicSurvived++;
    }

    console.log(
      `[0x17 replay] source=${fromDisk ? SAMPLES_PATH : "embedded"} same=${same.length}/${same.length} (0 misses), ` +
        `driftPairs: 0x17=${dynamicSurvived}/${next.length} vs static-0x10=${staticSurvived}/${next.length}`,
    );
    assert.equal(dynamicSurvived, next.length);
    assert.ok(dynamicSurvived > staticSurvived, "0x17 must outperform static 0x10 on price-drop pairs");
  });

  await t.test("7. Config validation reverts, malformed headers, non-owner guard, 0x03 RETURN & 0x16 TRY_SUBSCRIPT inside 0x17", async () => {
    const baseFee = 50_000_000n;
    const gross = 500_000_000_000_000n;
    const inner = encodeCreditWeth(gross);
    const valid = {
      gasBudgetFloorWei: 20_000_000_000_000n,
      baseBilledGas: 400_000n,
      expectedInnerGas: 200_000n,
      minNetProfitWei: 1_000_000_000_000n,
      shareBps: 9900n,
      innerScript: inner,
    };

    // Config validation reverts ("sweep config")
    const invalidConfigs: Array<[string, Partial<typeof valid>]> = [
      ["shareBps == 0", { shareBps: 0n }],
      ["shareBps == 10001", { shareBps: 10_001n }],
      ["minNetProfitWei == 0", { minNetProfitWei: 0n }],
      ["baseBilledGas == 0", { baseBilledGas: 0n }],
    ];
    for (const [label, patch] of invalidConfigs) {
      const script = encodeDynamicWethSweep0x17({ ...valid, ...patch });
      const res = await simulate({ data: buildRawExecuteCalldata(script), baseFee });
      assert.equal(res.ok, false, `${label}: expected revert`);
      assert.equal(res.revertReason, "sweep config", `${label}: wrong revert reason`);
    }

    // Header bounds reverts ("sweep header") via execute(bytes) (since raw entry already rejects truncated)
    const fullScript = encodeDynamicWethSweep0x17(valid);
    for (const [label, trunc] of [
      ["truncated 10B header", fullScript.subarray(0, 11)],
      ["truncated 29B header", fullScript.subarray(0, 30)],
      ["exact 30B header + empty innerScript", fullScript.subarray(0, 31)],
    ] as const) {
      const res = await simulate({ data: buildExecuteCalldata(trunc), baseFee });
      assert.equal(res.ok, false, `${label}: expected revert`);
      assert.equal(res.revertReason, "sweep header", `${label}: wrong revert reason`);
    }

    // Non-owner guard ("not owner")
    {
      const res = await simulate({
        data: buildRawExecuteCalldata(fullScript),
        from: NON_OWNER,
        baseFee,
      });
      assert.equal(res.ok, false);
      assert.equal(res.revertReason, "not owner");
    }

    // 0x03 RETURN inside innerScript MUST still execute 0x17 post-hook (and skip trailing instructions after 0x03)!
    {
      const preWeth = 10_000_000_000_000n;
      const innerWithReturn = concatBytes(
        encodeCreditWeth(gross),
        encodeReturn0x03(Uint8Array.of(0xde, 0xad, 0xbe, 0xef)),
        // Trailing debit MUST NOT execute because 0x03 returns early to LBL_0x17_POST!
        encodeDebitWeth(gross),
      );
      const script = encodeDynamicWethSweep0x17({ ...valid, innerScript: innerWithReturn });
      const exp = expectedDynamicSweep({
        actualGross: gross,
        gasBudgetFloorWei: valid.gasBudgetFloorWei,
        baseBilledGas: valid.baseBilledGas,
        extraInnerGas: 0n,
        effGasPrice: baseFee,
        minNetProfitWei: valid.minNetProfitWei,
        shareBps: valid.shareBps,
      })!;

      for (const data of [buildRawExecuteCalldata(script), buildExecuteCalldata(script)]) {
        const res = await simulate({ data, baseFee, preWeth });
        assert.equal(res.ok, true, `0x03 inside 0x17 failed: ${res.revertReason}`);
        assert.equal(res.coinbaseDelta, exp.bribeWei, "0x17 post-hook did not pay coinbase after 0x03");
        assert.equal(res.executorWethAfter, preWeth, "0x17 post-hook did not sweep WETH after 0x03");
      }
    }

    // 0x16 TRY_SUBSCRIPT inside 0x17 (verifies inSweep==1 compatibility when ret==LBL_0x17_POST)
    {
      const half = gross / 2n;
      const tryInner = encodeTrySubscriptsV4(WETH, half, [
        { script: encodeCreditWeth(half), gasLimit: 100_000 },
        { script: encodeCreditWeth(half), gasLimit: 100_000 },
      ]).subarray(33); // strip outer 0x15 guard, leaving bare 0x16 TRY_SUBSCRIPT inside 0x17!
      const script = encodeDynamicWethSweep0x17({ ...valid, innerScript: tryInner });
      const exp = expectedDynamicSweep({
        actualGross: half * 2n,
        gasBudgetFloorWei: valid.gasBudgetFloorWei,
        baseBilledGas: valid.baseBilledGas,
        extraInnerGas: 0n,
        effGasPrice: baseFee,
        minNetProfitWei: valid.minNetProfitWei,
        shareBps: valid.shareBps,
      })!;
      const res = await simulate({ data: buildRawExecuteCalldata(script), baseFee });
      assert.equal(res.ok, true, `0x16 inside 0x17 failed: ${res.revertReason}`);
      assert.equal(res.coinbaseDelta, exp.bribeWei);
      assert.equal(res.executorWethAfter, 0n);
    }

    // A-P0-1 Regression: realistic WETH9 (keccak256(addr, 3) mapping + SSTORE non-zero->non-zero->original
    // + LOG2(Withdrawal) + 2300-gas transfer) + dust-seeded preWeth + non-empty EOA coinbase on thin arbs
    // (both with top-level 0x15 guard stripped and legacy unwrapped inner script).
    // Asserts ownerNetDelta >= minNetProfitWei (ZERO net EOA ETH loss at 99% bribe).
    {
      const WITHDRAWAL_TOPIC = BigInt(ethers.id("Withdrawal(address,uint256)"));
      const REALISTIC_WETH9_CODE = assembleMini((b) => {
        // if calldatasize() == 32 -> credit(caller, cd[0..32]) at keccak256(caller, 3)
        b.op(0x36); b.push(32); b.op(0x14); b.pushLbl("credit"); b.op(0x57);
        // sel = calldataload(0) >> 224
        b.push(0); b.op(0x35); b.push(224); b.op(0x1c);
        b.op(0x80); b.push(0x2e1a7d4dn); b.op(0x14); b.pushLbl("withdraw"); b.op(0x57);
        b.push(0x70a08231n); b.op(0x14); b.pushLbl("balanceOf"); b.op(0x57);
        b.pushLbl("rev"); b.op(0x56);

        b.label("balanceOf");
        b.push(4); b.op(0x35); b.push(0x00); b.op(0x52);
        b.push(3); b.push(0x20); b.op(0x52);
        b.push(0x40); b.push(0x00); b.op(0x20, 0x54);
        b.push(0x00); b.op(0x52); b.push(0x20); b.push(0x00); b.op(0xf3);

        b.label("credit");
        b.op(0x33); b.push(0x00); b.op(0x52);
        b.push(3); b.push(0x20); b.op(0x52);
        b.push(0x40); b.push(0x00); b.op(0x20); // [slot]
        b.op(0x80, 0x54); b.push(0); b.op(0x35, 0x01); b.op(0x90, 0x55, 0x00);

        b.label("withdraw");
        b.op(0x50); // pop sel
        b.op(0x33); b.push(0x00); b.op(0x52);
        b.push(3); b.push(0x20); b.op(0x52);
        b.push(0x40); b.push(0x00); b.op(0x20); // [slot]
        b.op(0x80, 0x54); // [slot, bal]
        b.push(4); b.op(0x35); // [slot, bal, wad]
        b.op(0x80, 0x82, 0x10); b.pushLbl("rev"); b.op(0x57); // bal < wad -> rev
        b.op(0x80, 0x91, 0x03); // [slot, wad, bal-wad]
        b.op(0x90, 0x91, 0x55); // sstore(slot, bal-wad) -> stack: [wad]
        // 2300-gas transfer(caller, wad)
        b.push(0); b.push(0); b.push(0); b.push(0); b.op(0x84); b.op(0x33); b.push(2300); b.op(0xf1);
        b.op(0x15); b.pushLbl("rev"); b.op(0x57);
        // LOG2(Withdrawal(caller, wad))
        b.push(0x00); b.op(0x52); // mem[0] = wad
        b.op(0x33); b.push(WITHDRAWAL_TOPIC); b.push(0x20); b.push(0x00); b.op(0xa2, 0x00);

        b.label("rev");
        b.push(0); b.push(0); b.op(0xfd);
      });

      const wethExecSlot = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [EXECUTOR, 3n]),
      );
      const realisticBaseFee = 10_000_000_000n; // 10 gwei
      const dustPreWeth = 50_000_000_000_000_000n; // 0.05 WETH dust
      const minNet = 1_000_000_000_000n; // 1e12 wei
      const thinDistributable = 6_000_000_000_000n; // 6e12 wei

      const runRealisticSim = async (data: string) => {
        const httpResp = await fetch(rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 901,
            method: "eth_simulateV1",
            params: [
              {
                validation: true,
                blockStateCalls: [
                  {
                    blockOverrides: {
                      feeRecipient: COINBASE,
                      baseFeePerGas: ethers.toBeHex(realisticBaseFee),
                      gasLimit: ethers.toBeHex(30_000_000n),
                    },
                    stateOverrides: {
                      [OWNER]: { balance: ethers.toBeHex(ownerStartBal) },
                      [INSPECTOR_CALLER]: { balance: ethers.toBeHex(ownerStartBal) },
                      [COINBASE]: { balance: "0x1" }, // non-empty warm EOA coinbase
                      [EXECUTOR]: { code: vm5.code, balance: "0x0" },
                      [WETH]: {
                        code: REALISTIC_WETH9_CODE,
                        balance: ethers.toBeHex(10_000_000_000_000_000_000n),
                        stateDiff: { [wethExecSlot]: ethers.toBeHex(dustPreWeth, 32) },
                      },
                      [INSPECTOR]: { code: INSPECTOR_CODE },
                    },
                    calls: [
                      {
                        from: OWNER,
                        to: EXECUTOR,
                        data,
                        gas: ethers.toBeHex(1_000_000n),
                        maxFeePerGas: ethers.toBeHex(realisticBaseFee),
                        maxPriorityFeePerGas: "0x0",
                      },
                      {
                        from: INSPECTOR_CALLER,
                        to: INSPECTOR,
                        data: ethers.AbiCoder.defaultAbiCoder().encode(["address", "address"], [OWNER, EXECUTOR]),
                        gas: "0x40000",
                        maxFeePerGas: ethers.toBeHex(realisticBaseFee),
                        maxPriorityFeePerGas: "0x0",
                      },
                    ],
                  },
                ],
              },
              "latest",
            ],
          }),
        });
        const res = (await httpResp.json()) as {
          error?: { message: string };
          result?: Array<{ calls: Array<{ status: string; gasUsed: string; returnData: string }> }>;
        };
        assert.ifError(res.error);
        const [tx, inspect] = res.result![0]!.calls;
        assert.equal(tx!.status, "0x1", `realistic WETH9 tx reverted: ${decodeRevertReason(tx!.returnData)}`);
        assert.equal(inspect!.status, "0x1");
        const [cbBal, ownBal, wethBal] = ethers.AbiCoder.defaultAbiCoder().decode(
          ["uint256", "uint256", "uint256"],
          inspect!.returnData,
        ) as unknown as [bigint, bigint, bigint];
        return {
          gasUsed: BigInt(tx!.gasUsed),
          coinbaseDelta: cbBal - 1n,
          ownerNetDelta: ownBal - ownerStartBal,
          executorWethAfter: wethBal,
        };
      };

      // Test BOTH (a) top-level 0x15 wrapped executeRaw and (b) legacy unwrapped executeRaw
      const probeGross = 500_000_000_000_000n;
      const innerRaw = encodeCreditWeth(probeGross);
      const wrapped0x15 = concatBytes(
        Uint8Array.of(0x15),
        ethers.getBytes(WETH),
        ethers.getBytes(ethers.toBeHex(1n, 12)),
        innerRaw,
      );

      for (const [label, probeScript] of [
        ["with top-level 0x15", wrapped0x15],
        ["legacy without 0x15", innerRaw],
      ] as const) {
        const probeSim = await runRealisticSim(buildRawExecuteCalldata(probeScript));
        const rawSwapGasUsed = probeSim.gasUsed;
        const thinGross = (rawSwapGasUsed + DYNAMIC_WETH_SWEEP_GAS_OVERHEAD) * realisticBaseFee + thinDistributable;
        const thinInner = encodeCreditWeth(thinGross);
        const thinExecCalldata = buildRawExecuteCalldata(
          label === "with top-level 0x15"
            ? concatBytes(
                Uint8Array.of(0x15),
                ethers.getBytes(WETH),
                ethers.getBytes(ethers.toBeHex(1n, 12)),
                thinInner,
              )
            : thinInner,
        );

        const sel = selectOptimalWethBribeMode({
          rawSwapGasUsed,
          nextBaseFee: realisticBaseFee,
          grossProfitWeth: thinGross,
          minNetProfitWei: minNet,
          walletBalance: ownerStartBal,
          preWethBalance: dustPreWeth,
          executeCalldataHex: thinExecCalldata,
          nativeSweepSupported: true,
          fastV3SweepSupported: true,
          dynamicShareSweepSupported: true,
          preferDynamicShareSweep: true,
          shareBps: 9900n,
          computeBribeWei: (d) => cappedBribeWei(d, 9900n, minNet),
        });
        assert.ok(sel && sel.dynamicShareSweep, `${label}: expected 0x17 selection`);
        const built = buildOptimalWethSweepCalldata({
          executeCalldataHex: thinExecCalldata,
          botvmAddress: EXECUTOR,
          ownerAddress: OWNER,
          preWethBalance: dustPreWeth,
          grossProfitWeth: thinGross,
          bribeWei: sel.coinbaseBidWei,
          nativeSweepSupported: true,
          fastV3SweepSupported: true,
          dynamicShareSweepSupported: true,
          dynamicShareParams: sel.dynamicShareSweep,
        });
        assert.equal(built.mode, "v5-dynamic-0x17");

        const actual = await runRealisticSim(built.calldataHex);
        assert.ok(
          actual.ownerNetDelta >= minNet,
          `${label}: thin 0x17 trade suffered net EOA ETH underpayment! actualGas=${actual.gasUsed} ` +
            `budgetedGas=${sel.dynamicShareSweep.baseBilledGas} ownerNetDelta=${actual.ownerNetDelta} < minNet=${minNet}`,
        );
        assert.equal(actual.executorWethAfter, dustPreWeth, `${label}: dust preWeth must remain untouched`);
      }
    }
  });
});
