import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import {
  canUseRawExecuteCalldata,
  buildRawExecuteCalldata,
} from "../../shared/executor/botvm-executor.js";
import {
  collectNeededPlanStaticCalls,
  collectPlanAllowancePairs,
  compressDirectScriptForV3,
  encodeEnsureAllowance,
  extractHopAmountsFromSimLogs,
  fuseConsecutiveUniV4Unlocks,
  lowerCallTreeToDirectScript,
  lowerResolvedPlanToDirectScript,
  tryBypassMorphoViaFirstHopFlashSwap,
  type BotVmCallTraceFrame,
  type StaticLoweringSimLog,
} from "../../shared/executor/botvm-static-lowering.js";
import { RuntimeAmountProgram, runtimeProgramScript } from "../../adapters/runtime-amount-program.js";
import { buildFastWethSweepCalldata } from "../../shared/coinbase-bribe.js";
import {
  concatBytes,
  encodeCall,
  encodeCallCb,
  encodeCallValue,
  encodeClearState,
  encodeReturn,
  encodeSetField2,
  uint24ToBytes,
  uint256ToBytes,
} from "../../encoder.js";
import "../../adapters/index.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { compilePlan } from "../../compiler.js";
import type { ResolvedPlanNode } from "../../shared/types/plan.js";

const EXECUTOR = "0x9232D606334Fd9B59C8E1735DE4b548cA769c038";
const OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
const WETH = ADDR.WETH;
const ETH = ethers.ZeroAddress;
const USDC = ADDR.USDC;
const WBTC = ADDR.WBTC;
const MORPHO = ADDR.MORPHO;
const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");
const WITHDRAWAL_TOPIC = ethers.id("Withdrawal(address,uint256)");
const DEPOSIT_TOPIC = ethers.id("Deposit(address,uint256)");

const padAddr = (addr: string) => ethers.zeroPadValue(addr.toLowerCase(), 32);
const padU256 = (v: bigint) => ethers.toBeHex(v, 32);

function makeTransferLog(token: string, from: string, to: string, amount: bigint): StaticLoweringSimLog {
  return {
    address: token.toLowerCase(),
    topics: [TRANSFER_TOPIC, padAddr(from), padAddr(to)],
    data: padU256(amount),
  };
}

test("canUseRawExecuteCalldata accepts valid direct BotVM v2 opcodes and rejects unsafe/bare scripts", () => {
  const target = "0x1111111111111111111111111111111111111111";
  const inner = concatBytes(
    encodeEnsureAllowance(USDC, target, 1000n),
    encodeCall(target, ethers.getBytes("0x12345678")),
    encodeCallValue(target, 123n, new Uint8Array(0)),
    encodeReturn(new Uint8Array(64)),
  );
  const directWithCallback = concatBytes(
    encodeSetField2(68),
    encodeCall(MORPHO, concatBytes(ethers.getBytes("0xe0232b42"), inner)),
    encodeClearState(),
  );
  assert.equal(canUseRawExecuteCalldata(directWithCallback), true);
  assert.ok(buildRawExecuteCalldata(directWithCallback).startsWith("0x061cf194"));

  // Bare 0x05 (no call) remains ABI-only per existing raw-entry test invariant
  assert.equal(canUseRawExecuteCalldata(Uint8Array.of(5)), false);
  // Truncated opcode stream must be rejected
  assert.equal(canUseRawExecuteCalldata(directWithCallback.slice(0, -2)), false);
  // Unknown opcode 0xfe must be rejected
  assert.equal(canUseRawExecuteCalldata(Uint8Array.of(0xfe, 0x00)), false);

  // Embedded 0x0e without op7 is allowed; with outer op7 is rejected
  const safe0eProgram = Uint8Array.of(1, 0, 1, ...new Uint8Array(32)); // version=1, CONST r1 = 0
  const safe0e = concatBytes(
    Uint8Array.of(0x0e),
    uint256ToBytes(100n),
    uint24ToBytes(safe0eProgram.length),
    safe0eProgram,
  );
  assert.equal(canUseRawExecuteCalldata(safe0e), true);

  const unsafe0eProgram = Uint8Array.of(1, 7, 1, 0, 0, 4); // version=1, LOAD_CALLDATA(r1, offset=4)
  const unsafe0e = concatBytes(
    Uint8Array.of(0x0e),
    uint256ToBytes(100n),
    uint24ToBytes(unsafe0eProgram.length),
    unsafe0eProgram,
  );
  assert.equal(canUseRawExecuteCalldata(unsafe0e), false);
});

test("extractHopAmountsFromSimLogs handles ERC-20, WETH withdraw, and callback ordering", () => {
  const flashAmount = 1000n;
  const wbtcOut = 500n;
  const wethOut = 1050n;
  const pool1 = "0x2222222222222222222222222222222222222222";
  const pool2 = "0x3333333333333333333333333333333333333333";

  // Hop 0: WETH -> ETH (WETH.Withdrawal)
  // Hop 1: ETH -> WBTC (Transfer pool1 -> executor)
  // Hop 2: WBTC -> WETH (UniV3 callback order: WETH arrives BEFORE WBTC leaves!)
  const logs: StaticLoweringSimLog[] = [
    makeTransferLog(WETH, MORPHO, EXECUTOR, flashAmount), // Morpho flashLoan in
    { address: WETH.toLowerCase(), topics: [WITHDRAWAL_TOPIC, padAddr(EXECUTOR)], data: padU256(flashAmount) },
    makeTransferLog(WBTC, pool1, EXECUTOR, wbtcOut),
    makeTransferLog(WETH, pool2, EXECUTOR, wethOut), // callback: out arrives first
    makeTransferLog(WBTC, EXECUTOR, pool2, wbtcOut), // callback: in paid second
    makeTransferLog(WETH, EXECUTOR, MORPHO, flashAmount), // Morpho repayment
  ];

  const hops = extractHopAmountsFromSimLogs({
    legs: [
      { tokenIn: WETH, tokenOut: ETH, program: "0x01" },
      { tokenIn: ETH, tokenOut: WBTC, program: "0x01" },
      { tokenIn: WBTC, tokenOut: WETH, program: "0x01" },
    ],
    executor: EXECUTOR,
    flashAmount,
    netProfit: 50n,
    hasFlashLoanWrapper: true,
    logs,
  });
  assert.ok(hops);
  assert.equal(hops.length, 3);
  assert.deepEqual(hops[0], { tokenIn: WETH.toLowerCase(), tokenOut: ETH.toLowerCase(), amountIn: 1000n, amountOut: 1000n });
  assert.deepEqual(hops[1], { tokenIn: ETH.toLowerCase(), tokenOut: WBTC.toLowerCase(), amountIn: 1000n, amountOut: 500n });
  assert.deepEqual(hops[2], { tokenIn: WBTC.toLowerCase(), tokenOut: WETH.toLowerCase(), amountIn: 500n, amountOut: 1050n });

  // Also test ETH -> WETH via Deposit log
  const depositLogs: StaticLoweringSimLog[] = [
    { address: WETH.toLowerCase(), topics: [DEPOSIT_TOPIC, padAddr(EXECUTOR)], data: padU256(777n) },
  ];
  const depHops = extractHopAmountsFromSimLogs({
    legs: [{ tokenIn: ETH, tokenOut: WETH, program: "0x01" }],
    executor: EXECUTOR,
    flashAmount: 777n,
    netProfit: 0n,
    hasFlashLoanWrapper: false,
    logs: depositLogs,
  });
  assert.ok(depHops);
  assert.deepEqual(depHops[0], { tokenIn: ETH.toLowerCase(), tokenOut: WETH.toLowerCase(), amountIn: 777n, amountOut: 777n });

  // Fail closed when expected output transfer is missing
  const missing = extractHopAmountsFromSimLogs({
    legs: [{ tokenIn: WETH, tokenOut: WBTC, program: "0x01" }],
    executor: EXECUTOR,
    flashAmount: 1000n,
    netProfit: 0n,
    hasFlashLoanWrapper: false,
    logs: [],
  });
  assert.equal(missing, null);
});

test("lowerCallTreeToDirectScript lowers arbitrary exotic callbacks without hardcoded selectors", () => {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const exoticVault = "0x7777777777777777777777777777777777777777";
  const exoticPool = "0x8888888888888888888888888888888888888888";
  const outerSel = "0xaabbccdd";
  const callbackSel = "0x11223344";
  const settleSel = "0x55667788";

  // Simulate an unknown protocol whose outer call packs (uint256 nonce, bytes userData)
  // and calls back BotVM with (address pool, uint256 id, bytes userData) expecting 64-byte return.
  const origOpaqueBytes = ethers.hexlify(new Uint8Array(128).fill(0xab));
  const outerCalldata = outerSel + abi.encode(["uint256", "bytes"], [42n, origOpaqueBytes]).slice(2);
  const callbackCalldata =
    callbackSel + abi.encode(["address", "uint256", "bytes"], [exoticPool, 7n, origOpaqueBytes]).slice(2);
  const settleCalldata = settleSel + abi.encode(["uint256"], [123456n]).slice(2);
  const coldApproveCalldata =
    "0x095ea7b3" + abi.encode(["address", "uint256"], [exoticVault, ethers.MaxUint256]).slice(2);
  const warmApproveCalldata =
    "0x095ea7b3" + abi.encode(["address", "uint256"], [exoticPool, ethers.MaxUint256]).slice(2);
  const callbackReturn = "0x" + "00".repeat(64);

  const trace: BotVmCallTraceFrame = {
    type: "CALL",
    from: OWNER,
    to: EXECUTOR,
    input: "0x061cf194",
    calls: [
      // Redundant STATICCALL must be stripped
      { type: "STATICCALL", from: EXECUTOR, to: WETH, input: "0x70a08231" + padAddr(EXECUTOR).slice(2) },
      // Warm approve must be omitted
      { type: "CALL", from: EXECUTOR, to: USDC, input: warmApproveCalldata },
      // Cold approve must become 0x0a ENSURE_ALLOWANCE
      { type: "CALL", from: EXECUTOR, to: WETH, input: coldApproveCalldata },
      // Exotic callback-bearing outer call
      {
        type: "CALL",
        from: EXECUTOR,
        to: exoticVault,
        input: outerCalldata,
        calls: [
          {
            type: "CALL",
            from: exoticVault,
            to: EXECUTOR,
            input: callbackCalldata,
            output: callbackReturn,
            calls: [
              // Redundant STATICCALL inside callback must be stripped too
              { type: "STATICCALL", from: EXECUTOR, to: exoticPool, input: "0x0902f1ac" },
              // Real state-changing call inside callback with ETH value
              { type: "CALL", from: EXECUTOR, to: exoticPool, value: "0xde0b6b3a7640000", input: settleCalldata },
            ],
          },
        ],
      },
    ],
  };

  const warm = new Set<string>([`${USDC.toLowerCase()}:${exoticPool.toLowerCase()}`]);
  const res = lowerCallTreeToDirectScript({ trace, executor: EXECUTOR, warmAllowances: warm });
  assert.ok(res, "protocol-agnostic call-tree lowering should succeed");
  assert.equal(res.callbackCount, 1);
  assert.equal(res.callCount, 3); // 0x0a (cold approve) + exoticVault + exoticPool
  assert.equal(canUseRawExecuteCalldata(res.script), true);

  // Verify the emitted script starts with 0x0a (WETH -> exoticVault) and NOT warm USDC approve
  assert.equal(res.script[0], 0x0a);
  const scriptHexLower = res.scriptHex.toLowerCase();
  assert.ok(scriptHexLower.includes(settleSel.slice(2)), "must embed inner settle call");
  assert.ok(!scriptHexLower.includes("70a08231"), "must strip balanceOf STATICCALL");
  assert.ok(!scriptHexLower.includes("0902f1ac"), "must strip getReserves STATICCALL");
  assert.ok(!scriptHexLower.includes(USDC.toLowerCase().slice(2)), "must omit warm approve");

  // Fail closed on DELEGATECALL
  const badTrace: BotVmCallTraceFrame = {
    type: "CALL",
    from: OWNER,
    to: EXECUTOR,
    input: "0x061cf194",
    calls: [{ type: "DELEGATECALL", from: EXECUTOR, to: exoticVault, input: "0x12345678" }],
  };
  assert.equal(lowerCallTreeToDirectScript({ trace: badTrace, executor: EXECUTOR }), null);
});

test("lowerResolvedPlanToDirectScript lowers Morpho + runtime-amount-flow and collects allowances", () => {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const router = "0x5555555555555555555555555555555555555555";
  const swapSel = "0x38ed1739";
  const template = swapSel + abi.encode(["uint256", "address"], [0n, EXECUTOR]).slice(2);
  const templateBytes = ethers.getBytes(template);

  // Hop 0 (WETH -> USDC): op 4 (ENSURE_ALLOWANCE WETH -> router, r0), op 1 (INVOKE router patching offset 4 from r0)
  const runtimeProg0 = concatBytes(
    Uint8Array.of(1),
    Uint8Array.of(4),
    ethers.getBytes(WETH),
    ethers.getBytes(router),
    Uint8Array.of(0),
    uint256ToBytes(ethers.MaxUint256),
    Uint8Array.of(1),
    ethers.getBytes(router),
    Uint8Array.of(0, 255, 0, 0, 0, 0, 0, 0, 1),
    uint24ToBytes(4),
    Uint8Array.of(0),
    uint24ToBytes(templateBytes.length),
    templateBytes,
  );
  // Hop 1 (USDC -> WETH): op 1 (INVOKE router patching offset 4 from r0)
  const runtimeProg1 = concatBytes(
    Uint8Array.of(1),
    Uint8Array.of(1),
    ethers.getBytes(router),
    Uint8Array.of(0, 255, 0, 0, 0, 0, 0, 0, 1),
    uint24ToBytes(4),
    Uint8Array.of(0),
    uint24ToBytes(templateBytes.length),
    templateBytes,
  );

  const MORPHO_ADAPTER =
    "execution:0xe0232b42:abi-63b983bbdf20287268a7c62b4b9cb5ee476ada22bbb9c0155bf075b7cbd6b672:call";
  const rootNode: ResolvedPlanNode = {
    adapterId: MORPHO_ADAPTER,
    target: MORPHO,
    tokenIn: WETH,
    tokenOut: WETH,
    amount: 1000n,
    children: [
      {
        adapterId: "runtime-amount-flow",
        target: EXECUTOR,
        tokenIn: WETH,
        tokenOut: WETH,
        amount: 1000n,
        children: [],
        params: {
          legs: JSON.stringify([
            { tokenIn: WETH, tokenOut: USDC, program: ethers.hexlify(runtimeProg0) },
            { tokenIn: USDC, tokenOut: WETH, program: ethers.hexlify(runtimeProg1) },
          ]),
          minimumReturn: 1000n,
        },
      },
      {
        adapterId: "erc20-approve",
        target: WETH,
        tokenIn: WETH,
        tokenOut: WETH,
        amount: 1000n,
        children: [],
        params: {
          spender: MORPHO,
          minimumAllowance: 1000n,
          amount: ethers.MaxUint256,
        },
      },
    ],
    params: {},
  };

  const compiledInnerFlow = compilePlan(rootNode.children[0]!, EXECUTOR);
  const morphoCalldata = ethers.getBytes(
    "0xe0232b42" +
      abi.encode(["address", "uint256", "bytes"], [WETH, 1000n, compiledInnerFlow]).slice(2),
  );
  const outerFundingProg = concatBytes(
    Uint8Array.of(1, 1),
    ethers.getBytes(MORPHO),
    Uint8Array.of(0, 255),
    uint24ToBytes(68), // onMorphoFlashLoan(uint256,bytes): offset of bytes data length
    uint24ToBytes(132), // flashLoan(address,uint256,bytes): offset of bytes data payload (4+32*3+32)
    Uint8Array.of(0),
    uint24ToBytes(morphoCalldata.length),
    morphoCalldata,
  );
  const compiledRoot = concatBytes(
    Uint8Array.of(0x0e),
    uint256ToBytes(1000n),
    uint24ToBytes(outerFundingProg.length),
    outerFundingProg,
  );
  const pairs = collectPlanAllowancePairs(rootNode);
  assert.ok(pairs.some((p) => p.token === WETH.toLowerCase() && p.spender === MORPHO.toLowerCase()));
  assert.ok(pairs.some((p) => p.token === WETH.toLowerCase() && p.spender === router.toLowerCase()));

  const logs: StaticLoweringSimLog[] = [
    makeTransferLog(WETH, MORPHO, EXECUTOR, 1000n),
    makeTransferLog(WETH, EXECUTOR, router, 1000n),
    makeTransferLog(USDC, router, EXECUTOR, 2500n),
    makeTransferLog(USDC, EXECUTOR, router, 2500n),
    makeTransferLog(WETH, router, EXECUTOR, 1050n),
    makeTransferLog(WETH, EXECUTOR, MORPHO, 1000n),
  ];

  // Warm allowances -> omits both approvals
  const warm = new Set<string>([
    `${WETH.toLowerCase()}:${MORPHO.toLowerCase()}`,
    `${WETH.toLowerCase()}:${router.toLowerCase()}`,
  ]);
  const lowered = lowerResolvedPlanToDirectScript({
    root: rootNode,
    compiledRootScript: compiledRoot,
    executor: EXECUTOR,
    netProfit: 50n,
    logs,
    warmAllowances: warm,
  });
  assert.ok(lowered, "symbolic lowering should succeed");
  assert.equal(lowered.loweredLegs, 2);
  assert.equal(lowered.fallbackLegs, 0);
  assert.equal(lowered.omittedAllowances, 2);
  assert.equal(lowered.emittedAllowances, 0);
  assert.equal(canUseRawExecuteCalldata(lowered.script), true);
  assert.ok(lowered.script.length < compiledRoot.length);
  assert.ok(lowered.scriptHex.toLowerCase().includes(swapSel.slice(2)));
  assert.ok(lowered.scriptHex.toLowerCase().includes(padU256(1000n).slice(2)));
  assert.ok(lowered.scriptHex.toLowerCase().includes(padU256(2500n).slice(2)));

  // Cold allowances -> emits 0x0a ENSURE_ALLOWANCE for both
  const cold = lowerResolvedPlanToDirectScript({
    root: rootNode,
    compiledRootScript: compiledRoot,
    executor: EXECUTOR,
    netProfit: 50n,
    logs,
    warmAllowances: new Set(),
  });
  assert.ok(cold, "cold symbolic lowering should succeed");
  assert.equal(cold.omittedAllowances, 0);
  assert.equal(cold.emittedAllowances, 2);
  assert.equal(canUseRawExecuteCalldata(cold.script), true);
});

const UNIV4_PM = "0x000000000004444c5dc75cb358380d2e3de08a90";

function makeUniV4UnlockBlock(innerOps: Uint8Array[]): Uint8Array {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const payload = concatBytes(encodeClearState(), ...innerOps, encodeReturn(new Uint8Array(64)));
  const unlockData = ethers.getBytes("0x48c89491" + abi.encode(["bytes"], [payload]).slice(2));
  return concatBytes(encodeSetField2(68), encodeCall(UNIV4_PM, unlockData), encodeClearState());
}

function makeUniV4SwapCall(tag: number): Uint8Array {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  return encodeCall(
    UNIV4_PM,
    ethers.getBytes("0xf3cd914c" + abi.encode(["uint256"], [BigInt(tag)]).slice(2)),
  );
}

function makeUniV4TakeCall(currency: string, recipient: string, amount: bigint): Uint8Array {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  return encodeCall(
    UNIV4_PM,
    ethers.getBytes("0x0b0d9c09" + abi.encode(["address", "address", "uint256"], [currency, recipient, amount]).slice(2)),
  );
}

function makeUniV4Erc20Settle(currency: string, amount: bigint): Uint8Array[] {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  return [
    encodeCall(UNIV4_PM, ethers.getBytes("0xa5841194" + abi.encode(["address"], [currency]).slice(2))),
    encodeCall(currency, ethers.getBytes("0xa9059cbb" + abi.encode(["address", "uint256"], [UNIV4_PM, amount]).slice(2))),
    encodeCall(UNIV4_PM, ethers.getBytes("0x11da60b4")),
  ];
}

function makeUniV4EthSettle(amount: bigint): Uint8Array[] {
  return [encodeCallValue(UNIV4_PM, amount, ethers.getBytes("0x11da60b4"))];
}

function wrapInMorphoFlashLoan(flashToken: string, flashAmt: bigint, body: Uint8Array): Uint8Array {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const cb = concatBytes(encodeClearState(), body);
  const flData = ethers.getBytes("0xe0232b42" + abi.encode(["address", "uint256", "bytes"], [flashToken, flashAmt, cb]).slice(2));
  return concatBytes(encodeSetField2(132), encodeCall(MORPHO, flData), encodeClearState());
}

test("Optimization 1A: fuseConsecutiveUniV4Unlocks merges ETH and ERC-20 flash-accounting hops inside Morpho", () => {
  // Leg 1: USDC(1000) -> ETH(500); Leg 2: ETH(500) -> WBTC(250); Leg 3: WBTC(250) -> WETH(600)
  const leg1 = makeUniV4UnlockBlock([
    makeUniV4SwapCall(1),
    makeUniV4TakeCall(ETH, EXECUTOR, 500n),
    ...makeUniV4Erc20Settle(USDC, 1000n),
  ]);
  const leg2 = makeUniV4UnlockBlock([
    makeUniV4SwapCall(2),
    makeUniV4TakeCall(WBTC, EXECUTOR, 250n),
    ...makeUniV4EthSettle(500n),
  ]);
  const leg3 = makeUniV4UnlockBlock([
    makeUniV4SwapCall(3),
    makeUniV4TakeCall(WETH, EXECUTOR, 600n),
    ...makeUniV4Erc20Settle(WBTC, 250n),
  ]);

  const wrapped = wrapInMorphoFlashLoan(USDC, 1000n, concatBytes(leg1, leg2, leg3));
  const fused = fuseConsecutiveUniV4Unlocks(wrapped, EXECUTOR);
  assert.equal(fused.fusedCount, 2, "3 consecutive UniV4 legs should fuse twice into 1 unlock()");
  assert.ok(fused.script.length < wrapped.length - 400, "fusing should remove 2 unlock wrappers and intermediate transfers");
  assert.equal(canUseRawExecuteCalldata(fused.script), true);

  const hex = ethers.hexlify(fused.script).toLowerCase();
  // Exactly 1 occurrence of unlock selector 48c89491
  assert.equal(hex.split("48c89491").length - 1, 1);
  // All 3 swaps preserved
  assert.equal(hex.split("f3cd914c").length - 1, 3);
  // Only 1 take (WETH 600) and 1 sync/settle (USDC 1000); ETH & WBTC intermediate round-trips completely gone!
  assert.equal(hex.split("0b0d9c09").length - 1, 1);
  assert.equal(hex.split("a5841194").length - 1, 1);
  assert.equal(hex.split("11da60b4").length - 1, 1);
  assert.ok(!hex.includes(WBTC.toLowerCase().slice(2)), "WBTC transfer must be completely eliminated");
});

test("Optimization 1A + 1B: pure 2-hop UniV4 cycle nets flashToken and eliminates Morpho completely", () => {
  // WETH(1000) -> USDC(2000) -> WETH(1050)
  const leg1 = makeUniV4UnlockBlock([
    makeUniV4SwapCall(10),
    makeUniV4TakeCall(USDC, EXECUTOR, 2000n),
    ...makeUniV4Erc20Settle(WETH, 1000n),
  ]);
  const leg2 = makeUniV4UnlockBlock([
    makeUniV4SwapCall(20),
    makeUniV4TakeCall(WETH, EXECUTOR, 1050n),
    ...makeUniV4Erc20Settle(USDC, 2000n),
  ]);
  const wrapped = wrapInMorphoFlashLoan(WETH, 1000n, concatBytes(leg1, leg2));
  const fused = fuseConsecutiveUniV4Unlocks(wrapped, EXECUTOR);
  assert.equal(fused.fusedCount, 1);
  const bypassed = tryBypassMorphoViaFirstHopFlashSwap(fused.script, EXECUTOR);
  assert.ok(bypassed, "pure netted UniV4 cycle must bypass Morpho");
  assert.equal(bypassed.mode, "univ4-netted");
  assert.equal(canUseRawExecuteCalldata(bypassed.script), true);
  const hex = bypassed.scriptHex.toLowerCase();
  assert.ok(!hex.includes("e0232b42"), "Morpho flashLoan must be completely removed");
  assert.ok(!hex.includes("a5841194"), "WETH sync/transfer/settle must be netted away");
  assert.ok(hex.includes(padU256(50n).slice(2)), "net profit take(WETH, 50) must be emitted");
});

test("Optimization 1B: UniV3 / UniV4 / UniV2 Hop-0 flash-swap eliminates Morpho and fails closed on pool reuse", () => {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const poolV3 = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
  const poolV2 = "0x0d4a11d5eeaac28ec3f61d100daf4d40471f1852";
  const poolOther = "0x3333333333333333333333333333333333333333";

  // 1) UniV3 Hop-0 -> UniV2 Hop-1
  const v3Transfer = encodeCall(WETH, ethers.getBytes("0xa9059cbb" + abi.encode(["address", "uint256"], [poolV3, 1000n]).slice(2)));
  const v3Cb = concatBytes(encodeClearState(), v3Transfer);
  const v3SwapData = ethers.getBytes(
    "0x128acb08" + abi.encode(["address", "bool", "int256", "uint160", "bytes"], [EXECUTOR, false, 1000n, 999999n, v3Cb]).slice(2),
  );
  const hop0V3 = concatBytes(encodeSetField2(132), encodeCall(poolV3, v3SwapData), encodeClearState());
  const hop1Other = encodeCall(poolOther, ethers.getBytes("0x022c0d9f" + abi.encode(["uint256", "uint256", "address", "bytes"], [1050n, 0n, EXECUTOR, "0x"]).slice(2)));
  const morphoApprove = encodeEnsureAllowance(WETH, MORPHO, 1000n);

  const v3Wrapped = wrapInMorphoFlashLoan(WETH, 1000n, concatBytes(hop0V3, hop1Other, morphoApprove));
  const v3Bypass = tryBypassMorphoViaFirstHopFlashSwap(v3Wrapped, EXECUTOR);
  assert.ok(v3Bypass);
  assert.equal(v3Bypass.mode, "univ3-flash");
  assert.equal(canUseRawExecuteCalldata(v3Bypass.script), true);
  assert.ok(!v3Bypass.scriptHex.toLowerCase().includes("e0232b42"));
  assert.ok(!v3Bypass.scriptHex.toLowerCase().includes(MORPHO.toLowerCase().slice(2)));
  // hop1Other must appear BEFORE v3Transfer inside the callback
  const idxHop1 = v3Bypass.scriptHex.toLowerCase().indexOf(poolOther.slice(2));
  const idxPay = v3Bypass.scriptHex.toLowerCase().indexOf("a9059cbb");
  assert.ok(idxHop1 > 0 && idxPay > idxHop1);

  // Fail closed when restOps re-enters poolV3
  const reentrantWrapped = wrapInMorphoFlashLoan(WETH, 1000n, concatBytes(hop0V3, encodeCall(poolV3, ethers.getBytes("0x12345678"))));
  assert.equal(tryBypassMorphoViaFirstHopFlashSwap(reentrantWrapped, EXECUTOR), null);

  // 2) UniV4 Hop-0 -> UniV2 Hop-1
  const hop0V4 = makeUniV4UnlockBlock([
    makeUniV4SwapCall(1),
    makeUniV4TakeCall(USDC, EXECUTOR, 2000n),
    ...makeUniV4Erc20Settle(WETH, 1000n),
  ]);
  const v4Wrapped = wrapInMorphoFlashLoan(WETH, 1000n, concatBytes(hop0V4, hop1Other));
  const v4Bypass = tryBypassMorphoViaFirstHopFlashSwap(v4Wrapped, EXECUTOR);
  assert.ok(v4Bypass);
  assert.equal(v4Bypass.mode, "univ4-flash");
  assert.ok(!v4Bypass.scriptHex.toLowerCase().includes("e0232b42"));
  assert.equal(canUseRawExecuteCalldata(v4Bypass.script), true);

  // 3) UniV2 Hop-0 -> poolOther Hop-1
  const v2Transfer = encodeCall(WETH, ethers.getBytes("0xa9059cbb" + abi.encode(["address", "uint256"], [poolV2, 1000n]).slice(2)));
  const v2Swap = encodeCall(poolV2, ethers.getBytes("0x022c0d9f" + abi.encode(["uint256", "uint256", "address", "bytes"], [0n, 2000n, EXECUTOR, "0x"]).slice(2)));
  const v2Wrapped = wrapInMorphoFlashLoan(WETH, 1000n, concatBytes(v2Transfer, v2Swap, hop1Other));
  const v2Bypass = tryBypassMorphoViaFirstHopFlashSwap(v2Wrapped, EXECUTOR);
  assert.ok(v2Bypass);
  assert.equal(v2Bypass.mode, "univ2-flash");
  assert.ok(!v2Bypass.scriptHex.toLowerCase().includes("e0232b42"));
  assert.equal(canUseRawExecuteCalldata(v2Bypass.script), true);

  // 4) Last-Hop UniV3 Flash-Swap Bypass (Hop 0 is WETH.withdraw + exotic pool, Hop K-1 is UniV3 USDC -> WETH)
  const wethWithdrawOp = encodeCall(WETH, ethers.getBytes("0x2e1a7d4d" + abi.encode(["uint256"], [1000n]).slice(2)));
  const exoticSwapOp = encodeCallValue(poolOther, 1000n, ethers.getBytes("0xd5bcb9b5"));
  const v3LastPayUsdc = encodeCall(USDC, ethers.getBytes("0xa9059cbb" + abi.encode(["address", "uint256"], [poolV3, 2500n]).slice(2)));
  const v3LastCb = concatBytes(encodeClearState(), v3LastPayUsdc);
  const v3LastSwapData = ethers.getBytes(
    "0x128acb08" + abi.encode(["address", "bool", "int256", "uint160", "bytes"], [EXECUTOR, true, 2500n, 4295128740n, v3LastCb]).slice(2),
  );
  const lastHopV3 = concatBytes(encodeSetField2(132), encodeCall(poolV3, v3LastSwapData), encodeClearState());
  const lastHopV3Wrapped = wrapInMorphoFlashLoan(WETH, 1000n, concatBytes(wethWithdrawOp, exoticSwapOp, lastHopV3, morphoApprove));
  const lastHopV3Bypass = tryBypassMorphoViaFirstHopFlashSwap(lastHopV3Wrapped, EXECUTOR);
  assert.ok(lastHopV3Bypass, "last-hop UniV3 outputting flashToken must bypass Morpho");
  assert.equal(lastHopV3Bypass.mode, "univ3-last-flash");
  assert.ok(!lastHopV3Bypass.scriptHex.toLowerCase().includes("e0232b42"));
  assert.equal(canUseRawExecuteCalldata(lastHopV3Bypass.script), true);
  // WETH.withdraw and exoticSwap must appear BEFORE USDC.transfer inside the callback
  const idxWithdraw = lastHopV3Bypass.scriptHex.toLowerCase().indexOf("2e1a7d4d");
  const idxUsdcPay = lastHopV3Bypass.scriptHex.toLowerCase().indexOf("a9059cbb");
  assert.ok(idxWithdraw > 0 && idxUsdcPay > idxWithdraw);

  // 5) Last-Hop UniV4 Flash-Accounting Bypass (Hop 0 is exotic pool, Hop K-1 is UniV4 USDC -> WETH)
  const lastHopV4 = makeUniV4UnlockBlock([
    makeUniV4SwapCall(99),
    makeUniV4TakeCall(WETH, EXECUTOR, 1050n),
    ...makeUniV4Erc20Settle(USDC, 2500n),
  ]);
  const lastHopV4Wrapped = wrapInMorphoFlashLoan(WETH, 1000n, concatBytes(exoticSwapOp, lastHopV4));
  const lastHopV4Bypass = tryBypassMorphoViaFirstHopFlashSwap(lastHopV4Wrapped, EXECUTOR);
  assert.ok(lastHopV4Bypass, "last-hop UniV4 taking >= flashAmt of flashToken must bypass Morpho");
  assert.equal(lastHopV4Bypass.mode, "univ4-last-flash");
  assert.ok(!lastHopV4Bypass.scriptHex.toLowerCase().includes("e0232b42"));
  assert.equal(canUseRawExecuteCalldata(lastHopV4Bypass.script), true);
});

test("Optimization 2 encoder: compressDirectScriptForV3 folds [0x02,0x00,0x05] into 0x11 CALL_CB and supports 0x12 FAST_WETH_SWEEP", () => {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const poolV3 = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
  const pay = encodeCall(WETH, ethers.getBytes("0xa9059cbb" + abi.encode(["address", "uint256"], [poolV3, 1000n]).slice(2)));
  const innerCb = concatBytes(encodeClearState(), pay);
  const v3SwapData = ethers.getBytes(
    "0x128acb08" + abi.encode(["address", "bool", "int256", "uint160", "bytes"], [EXECUTOR, false, 1000n, 999999n, innerCb]).slice(2),
  );
  const v2Script = wrapInMorphoFlashLoan(
    WETH,
    1000n,
    concatBytes(encodeSetField2(132), encodeCall(poolV3, v3SwapData), encodeClearState()),
  );
  const v3Script = compressDirectScriptForV3(v2Script);
  assert.equal(v3Script[0], 0x11, "outer Morpho call must fold to 0x11 CALL_CB");
  assert.ok(v3Script.length < v2Script.length, "v3 compressed script must be strictly shorter than v2");
  assert.equal(canUseRawExecuteCalldata(v3Script), true);

  // Direct encodeCallCb + buildFastWethSweepCalldata validation
  const manual = encodeCallCb(132, poolV3, v3SwapData);
  assert.equal(canUseRawExecuteCalldata(manual), true);
  const rawExec = buildRawExecuteCalldata(v3Script);
  const sweep = buildFastWethSweepCalldata({
    executeCalldataHex: rawExec,
    preWethBalance: 10_000_000_000_000n,
    grossProfitWeth: 500_000_000_000_000n,
    bribeWei: 450_000_000_000_000n,
    useRawEntry: true,
  });
  assert.equal(sweep.script[0], 0x12);
  assert.equal(sweep.minPostWeth, 510_000_000_000_000n);
  assert.equal(sweep.ownerPayoutWei, 50_000_000_000_000n);
  assert.equal(canUseRawExecuteCalldata(sweep.script), true);
  assert.ok(sweep.calldataHex.startsWith("0x061cf19412"));
});

test("Tier-1 symbolic lowering supports PancakeV3 (0x23a69e75) and Metric OMM (0xe24f0884 non-trailing callbackData + hookData) with 0 fallbackLegs", () => {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const pancakePool = "0x48da0965ab2d2cbf1c17c09cfb5cbe67ad5b1406";
  const metricPool = "0x30a88bf834162c3f629a578f242c5c657e636285";
  const transferTemplate = ethers.getBytes(
    "0xa9059cbb" + abi.encode(["address", "uint256"], [pancakePool, 0n]).slice(2),
  );
  const transferMetricTemplate = ethers.getBytes(
    "0xa9059cbb" + abi.encode(["address", "uint256"], [metricPool, 0n]).slice(2),
  );

  // Leg 0: PancakeSwap V3 swap(0x128acb08) whose callback checks 0x23a69e75 (NOT UniV3 0xfa461e33)
  const pancakeCbInner = new RuntimeAmountProgram()
    .calldata(1, 0)
    .constant(2, 224n)
    .math("shr", 1, 1, 2)
    .constant(3, 0x23a69e75n)
    .equal(1, 3)
    .calldata(4, 4) // amount0Delta == amountIn (zeroForOne=true)
    .call(WETH, transferTemplate, { patches: [{ offset: 36, reg: 4 }] })
    .bytes();
  const pancakeCbWrapped = runtimeProgramScript(pancakeCbInner, 0n);
  const pancakeSwapData = ethers.getBytes(
    "0x128acb08" +
      abi.encode(["address", "bool", "int256", "uint160", "bytes"], [EXECUTOR, true, 0n, 4295128740n, pancakeCbWrapped]).slice(2),
  );
  const leg0Prog = new RuntimeAmountProgram()
    .call(pancakePool, pancakeSwapData, {
      callback: { incomingOffset: 132, outgoingOffset: 196 },
      patches: [{ offset: 68, reg: 0 }],
    })
    .bytes();

  // Leg 1: Metric OMM swap(0xe24f0884) with non-trailing `bytes callbackData` followed by `bytes hookData`
  const metricCbInner = new RuntimeAmountProgram()
    .calldata(1, 0)
    .constant(2, 224n)
    .math("shr", 1, 1, 2)
    .constant(3, 0x11223344n) // metricOmmSwapCallback selector
    .equal(1, 3)
    .calldata(4, 36) // amount1Delta == amountIn (zeroForOne=false)
    .call(USDC, transferMetricTemplate, { patches: [{ offset: 36, reg: 4 }] })
    .bytes();
  const metricCbWrapped = runtimeProgramScript(metricCbInner, 0n);
  const metricSwapData = ethers.getBytes(
    "0xe24f0884" +
      abi
        .encode(
          ["address", "bool", "int128", "uint128", "bytes", "bytes"],
          [EXECUTOR, false, 0n, 0n, metricCbWrapped, "0x"],
        )
        .slice(2),
  );
  // Head has 6 words (4 + 6*32 = 196); callbackData len at 196, bytes start at 228
  const leg1Prog = new RuntimeAmountProgram()
    .call(metricPool, metricSwapData, {
      callback: { incomingOffset: 132, outgoingOffset: 228 },
      patches: [{ offset: 68, reg: 0 }],
    })
    .bytes();

  const rootNode: ResolvedPlanNode = {
    adapterId: "runtime-amount-flow",
    target: EXECUTOR,
    tokenIn: WETH,
    tokenOut: WETH,
    amount: 1000n,
    params: {
      legs: JSON.stringify([
        { tokenIn: WETH, tokenOut: USDC, program: ethers.hexlify(leg0Prog) },
        { tokenIn: USDC, tokenOut: WETH, program: ethers.hexlify(leg1Prog) },
      ]),
      minimumReturn: 1050n,
    },
    children: [],
  };
  const compiled = compilePlan(rootNode, EXECUTOR);
  const logs: StaticLoweringSimLog[] = [
    makeTransferLog(WETH, EXECUTOR, pancakePool, 1000n),
    makeTransferLog(USDC, pancakePool, EXECUTOR, 2500n),
    makeTransferLog(USDC, EXECUTOR, metricPool, 2500n),
    makeTransferLog(WETH, metricPool, EXECUTOR, 1050n),
  ];

  // Zero static calls needed because both callback legs lower natively!
  assert.deepEqual(
    collectNeededPlanStaticCalls({ root: rootNode, executor: EXECUTOR, netProfit: 50n, logs }),
    [],
  );

  const lowered = lowerResolvedPlanToDirectScript({
    root: rootNode,
    compiledRootScript: compiled,
    executor: EXECUTOR,
    netProfit: 50n,
    logs,
  });
  assert.ok(lowered, "both PancakeV3 and Metric OMM must lower in Tier-1");
  assert.equal(lowered.loweredLegs, 2);
  assert.equal(lowered.fallbackLegs, 0);
  assert.ok(lowered.scriptHex.toLowerCase().includes(padU256(1000n).slice(2)));
  assert.ok(lowered.scriptHex.toLowerCase().includes(padU256(2500n).slice(2)));

  // V3 compression must fold BOTH PancakeV3 and non-trailing Metric OMM callbacks into 0x11 CALL_CB!
  const v3 = compressDirectScriptForV3(lowered.script);
  assert.equal(v3[0], 0x11);
  assert.ok(v3.length < lowered.script.length);
  assert.equal(canUseRawExecuteCalldata(v3), true);
});

test("Tier-1 symbolic lowering resolves needed zero-patch STATICCALLs (Curve coins(i) + multi-word LOAD) with 0 fallbackLegs", () => {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const curvePool = "0xd51a44d3fae010294c616388b506acda1bfaae46";
  const coins0Data = "0xc6610657" + abi.encode(["uint256"], [0n]).slice(2);
  const coins1Data = "0xc6610657" + abi.encode(["uint256"], [1n]).slice(2);
  const immData = "0xbcdb4dad"; // getImmutables() multi-word struct
  const exchangeTemplate = ethers.getBytes(
    "0x5b41b908" + abi.encode(["uint256", "uint256", "uint256", "uint256"], [0n, 0n, 0n, 1n]).slice(2),
  );

  // Leg 0: reads coins(0), coins(1) and word offset 64 of getImmutables(), computes index i=eq(coin0,WETH)?0:1 and patches into exchange()
  const leg0Prog = new RuntimeAmountProgram()
    .constant(15, 1n)
    .call(curvePool, coins0Data, { static: true })
    .load(1, 0) // r1 = coins(0)
    .call(curvePool, coins1Data, { static: true })
    .load(2, 0) // r2 = coins(1)
    .call(curvePool, immData, { static: true })
    .load(5, 64) // r5 = word #2 (offset 64) from multi-word STATICCALL return
    .constant(3, BigInt(WETH))
    .math("eq", 4, 1, 3) // r4 = (coin0 == WETH ? 1 : 0)
    .math("sub", 4, 15, 4) // r4 = i (0 when coin0==WETH)
    .call(curvePool, exchangeTemplate, {
      patches: [
        { offset: 4, reg: 4 },
        { offset: 36, reg: 5 },
        { offset: 68, reg: 0 },
      ],
    })
    .bytes();

  const leg1Simple = new RuntimeAmountProgram()
    .call(curvePool, ethers.getBytes("0x38ed1739" + abi.encode(["uint256"], [0n]).slice(2)), {
      patches: [{ offset: 4, reg: 0 }],
    })
    .bytes();

  const rootNode: ResolvedPlanNode = {
    adapterId: "runtime-amount-flow",
    target: EXECUTOR,
    tokenIn: WETH,
    tokenOut: WETH,
    amount: 1000n,
    params: {
      legs: JSON.stringify([
        { tokenIn: WETH, tokenOut: USDC, program: ethers.hexlify(leg0Prog) },
        { tokenIn: USDC, tokenOut: WETH, program: ethers.hexlify(leg1Simple) },
      ]),
      minimumReturn: 1050n,
    },
    children: [],
  };
  const compiled = compilePlan(rootNode, EXECUTOR);
  const logs: StaticLoweringSimLog[] = [
    makeTransferLog(WETH, EXECUTOR, curvePool, 1000n),
    makeTransferLog(USDC, curvePool, EXECUTOR, 2500n),
    makeTransferLog(USDC, EXECUTOR, curvePool, 2500n),
    makeTransferLog(WETH, curvePool, EXECUTOR, 1050n),
  ];

  // Without resolvedStaticCalls, leg0 falls back (fallbackLegs=1) and collectNeededPlanStaticCalls finds all 3 immutable reads
  const withoutStatic = lowerResolvedPlanToDirectScript({ root: rootNode, compiledRootScript: compiled, executor: EXECUTOR, netProfit: 50n, logs });
  assert.ok(withoutStatic);
  assert.equal(withoutStatic.loweredLegs, 1);
  assert.equal(withoutStatic.fallbackLegs, 1);
  const needed = collectNeededPlanStaticCalls({ root: rootNode, executor: EXECUTOR, netProfit: 50n, logs });
  assert.equal(needed.length, 3);
  assert.equal(needed.every((n) => n.immutable), true);

  // With resolvedStaticCalls supplied, Tier-1 lowers BOTH legs cleanly with 0 fallbackLegs!
  const resolved = new Map<string, string>([
    [`${curvePool}:${coins0Data.toLowerCase()}`, abi.encode(["address"], [WETH])],
    [`${curvePool}:${coins1Data.toLowerCase()}`, abi.encode(["address"], [USDC])],
    [`${curvePool}:${immData}`, abi.encode(["uint256", "uint256", "uint256"], [11n, 22n, 2n])],
  ]);
  const lowered = lowerResolvedPlanToDirectScript({
    root: rootNode,
    compiledRootScript: compiled,
    executor: EXECUTOR,
    netProfit: 50n,
    logs,
    resolvedStaticCalls: resolved,
  });
  assert.ok(lowered, "STATICCALL-dependent leg must lower once resolvedStaticCalls is provided");
  assert.equal(lowered.loweredLegs, 2);
  assert.equal(lowered.fallbackLegs, 0);
  // exchange(i=0, j=2, dx=1000, min_dy=1)
  const expectedCall = ("5b41b908" + abi.encode(["uint256", "uint256", "uint256", "uint256"], [0n, 2n, 1000n, 1n]).slice(2)).toLowerCase();
  assert.ok(lowered.scriptHex.toLowerCase().includes(expectedCall));
});
