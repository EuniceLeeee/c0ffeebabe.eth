import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import test from "node:test";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  BOTVM_NATIVE_COINBASE_SWEEP_OPCODE,
  buildCoinbaseSweepCalldata,
  buildNativeCoinbaseSweepCalldata,
  COINBASE_SWEEP_GAS_OVERHEAD,
  COINBASE_TIPPER_ADDRESS,
  COINBASE_TIPPER_RUNTIME_HEX,
  minPostRefundGasUnits,
  NATIVE_COINBASE_SWEEP_GAS_OVERHEAD,
  resolveCoinbaseSweepGasOverhead,
  supportsBotVmNativeCoinbaseSweep,
} from "../../shared/coinbase-bribe.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  loadBotVmRuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import { createBundleRouter } from "../execution/bundle-router.js";
import { supportsHopDiagnostics } from "../simulator/direct-revert-hop.js";
import {
  buildDeclarativeQuotedFragment,
  buildDeclarativeRuntimeLeg,
  type DeclarativeConversionExecution,
} from "../venues/declarative-execution.js";

async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const a = srv.address();
      const port = typeof a === "object" && a ? a.port : 0;
      srv.close(() => resolvePort(port));
    });
    srv.on("error", reject);
  });
}

async function waitForAnvil(url: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Anvil failed to start");
}

// Minimal canonical WETH9 + MockSwapPool Solidity-equivalent EVM bytecodes for offline Anvil tests:
// Canonical WETH9 mainnet runtime bytecode check or lightweight ERC20/WETH9 state mock:
// Storage layout for MockWETH9:
//   balanceOf[addr] -> slot keccak256(abi.encode(addr, 0))
//   allowance[owner][spender] -> slot keccak256(abi.encode(spender, keccak256(abi.encode(owner, 1))))
function buildMockWeth9RuntimeHex(): string {
  // Hand-assembled compact Cancun WETH9 supporting deposit(), withdraw(uint256),
  // balanceOf(address), allowance(address,address), approve(address,uint256),
  // transfer(address,uint256), transferFrom(address,address,uint256), and payable receive().
  // Selector dispatch:
  //   calldatasize == 0 or 0xd0e30db0 (deposit): bal[caller] += callvalue; STOP
  //   0x70a08231 (balanceOf): return sload(keccak(addr, 0))
  //   0xdd62ed3e (allowance): return sload(keccak(spender, keccak(owner, 1)))
  //   0x095ea7b3 (approve): sstore(keccak(spender, keccak(caller, 1)), amt); return 1
  //   0xa9059cbb (transfer): debit caller, credit to; return 1
  //   0x23b872dd (transferFrom): check/debit allowance (if != max), debit from, credit to; return 1
  //   0x2e1a7d4d (withdraw): debit caller, CALL(caller, wad); return
  const ops: number[] = [];
  const push = (v: bigint) => {
    if (v === 0n) {
      ops.push(0x5f);
      return;
    }
    let h = v.toString(16);
    if (h.length % 2) h = "0" + h;
    const b = Buffer.from(h, "hex");
    ops.push(0x5f + b.length, ...b);
  };
  const labels = new Map<string, number>();
  const fixups: Array<{ pos: number; name: string }> = [];
  const mark = (name: string) => {
    labels.set(name, ops.length);
    ops.push(0x5b);
  };
  const pushLbl = (name: string) => {
    ops.push(0x61);
    fixups.push({ pos: ops.length, name });
    ops.push(0, 0);
  };
  const jumpi = (name: string) => {
    pushLbl(name);
    ops.push(0x57);
  };
  const jump = (name: string) => {
    pushLbl(name);
    ops.push(0x56);
  };
  // balSlot(addr on stack) -> slot on stack: mstore(0, addr); mstore(32, 0); keccak(0, 64)
  const balSlot = () => {
    push(0n);
    ops.push(0x52);
    push(0n);
    push(32n);
    ops.push(0x52);
    push(64n);
    push(0n);
    ops.push(0x20);
  };
  // allowSlot: expects [owner, spender] (spender on top) -> pushes slot
  const allowSlot = () => {
    // [owner, spender] -> swap1 -> [spender, owner]
    ops.push(0x90);
    push(0n);
    ops.push(0x52);
    push(1n);
    push(32n);
    ops.push(0x52);
    push(64n);
    push(0n);
    ops.push(0x20); // [spender, innerHash]
    push(32n);
    ops.push(0x52); // mstore(32, innerHash) -> [spender]
    push(0n);
    ops.push(0x52); // mstore(0, spender)
    push(64n);
    push(0n);
    ops.push(0x20); // keccak(0, 64)
  };

  // calldatasize == 0 -> deposit
  ops.push(0x36, 0x15);
  jumpi("deposit");
  push(0n);
  ops.push(0x35);
  push(224n);
  ops.push(0x1c); // sel

  ops.push(0x80);
  push(0xd0e30db0n);
  ops.push(0x14);
  jumpi("deposit");

  ops.push(0x80);
  push(0x70a08231n);
  ops.push(0x14);
  jumpi("balanceOf");

  ops.push(0x80);
  push(0xdd62ed3en);
  ops.push(0x14);
  jumpi("allowance");

  ops.push(0x80);
  push(0x095ea7b3n);
  ops.push(0x14);
  jumpi("approve");

  ops.push(0x80);
  push(0xa9059cbbn);
  ops.push(0x14);
  jumpi("transfer");

  ops.push(0x80);
  push(0x23b872ddn);
  ops.push(0x14);
  jumpi("transferFrom");

  ops.push(0x80);
  push(0x2e1a7d4dn);
  ops.push(0x14);
  jumpi("withdraw");

  push(0n);
  push(0n);
  ops.push(0xfd);

  mark("deposit");
  ops.push(0x33); // caller
  balSlot();
  ops.push(0x80, 0x54, 0x34, 0x01, 0x90, 0x55, 0x00); // sstore(slot, sload(slot)+callvalue); stop

  mark("balanceOf");
  push(4n);
  ops.push(0x35);
  balSlot();
  ops.push(0x54);
  push(0n);
  ops.push(0x52);
  push(32n);
  push(0n);
  ops.push(0xf3);

  mark("allowance");
  push(4n);
  ops.push(0x35);
  push(36n);
  ops.push(0x35);
  allowSlot();
  ops.push(0x54);
  push(0n);
  ops.push(0x52);
  push(32n);
  push(0n);
  ops.push(0xf3);

  mark("approve");
  push(36n);
  ops.push(0x35); // [sel, amt]
  ops.push(0x33);
  push(4n);
  ops.push(0x35);
  allowSlot(); // [sel, amt, slot]
  ops.push(0x55); // sstore(slot, amt)
  // track approve count in slot 0x9999
  push(0x9999n);
  ops.push(0x54);
  push(1n);
  ops.push(0x01);
  push(0x9999n);
  ops.push(0x55);
  jump("retTrue");

  mark("transfer");
  ops.push(0x33); // from = caller
  push(4n);
  ops.push(0x35); // to
  push(36n);
  ops.push(0x35); // amt
  jump("doMove");

  mark("transferFrom");
  // check allowance(from=cd[4], spender=caller)
  push(4n);
  ops.push(0x35);
  ops.push(0x33);
  allowSlot(); // [sel, aSlot]
  ops.push(0x80, 0x54); // [sel, aSlot, curAllow]
  push(36n + 32n);
  ops.push(0x35); // amt at cd[68]
  // if curAllow < amt -> revert
  ops.push(0x81, 0x10); // curAllow < amt (top is curAllow, 2nd is amt) -> wait: [sel, aSlot, curAllow, amt] -> DUP2 (curAllow), LT (curAllow < amt)
  jumpi("rev");
  // if curAllow != MaxUint256 -> sstore(aSlot, curAllow - amt)
  ops.push(0x80); // [sel, aSlot, curAllow]
  push((1n << 256n) - 1n);
  ops.push(0x14);
  jumpi("skipAllowSub");
  push(68n);
  ops.push(0x35); // [sel, aSlot, curAllow, amt]
  ops.push(0x90, 0x03); // curAllow - amt
  ops.push(0x81, 0x55); // sstore(aSlot, newAllow) -> [sel, aSlot]
  ops.push(0x50);
  jump("afterAllow");
  mark("skipAllowSub");
  ops.push(0x50, 0x50);
  mark("afterAllow");
  push(4n);
  ops.push(0x35); // from
  push(36n);
  ops.push(0x35); // to
  push(68n);
  ops.push(0x35); // amt

  mark("doMove");
  // stack: [..., from, to, amt]
  // store amt at 0x80, to at 0xa0, from at 0xc0
  push(0x80n);
  ops.push(0x52);
  push(0xa0n);
  ops.push(0x52);
  push(0xc0n);
  ops.push(0x52);
  push(0xc0n);
  ops.push(0x51);
  balSlot(); // fromSlot
  ops.push(0x80, 0x54); // [fromSlot, fromBal]
  push(0x80n);
  ops.push(0x51); // [fromSlot, fromBal, amt]
  ops.push(0x81, 0x10); // fromBal < amt
  jumpi("rev");
  push(0x80n);
  ops.push(0x51);
  ops.push(0x90, 0x03); // fromBal - amt
  ops.push(0x90, 0x55); // sstore(fromSlot, newBal)
  push(0xa0n);
  ops.push(0x51);
  balSlot(); // toSlot
  ops.push(0x80, 0x54);
  push(0x80n);
  ops.push(0x51);
  ops.push(0x01, 0x90, 0x55); // sstore(toSlot, toBal + amt)
  jump("retTrue");

  mark("withdraw");
  push(4n);
  ops.push(0x35);
  push(0x80n);
  ops.push(0x52); // wad at 0x80
  ops.push(0x33);
  balSlot();
  ops.push(0x80, 0x54);
  push(0x80n);
  ops.push(0x51);
  ops.push(0x81, 0x10); // bal < wad
  jumpi("rev");
  push(0x80n);
  ops.push(0x51);
  ops.push(0x90, 0x03, 0x90, 0x55);
  // CALL(gas, caller, wad, 0, 0, 0, 0)
  push(0n);
  push(0n);
  push(0n);
  push(0n);
  push(0x80n);
  ops.push(0x51); // wad
  ops.push(0x33); // caller
  ops.push(0x5a); // gas
  ops.push(0xf1);
  ops.push(0x15);
  jumpi("rev");
  ops.push(0x00);

  mark("retTrue");
  push(1n);
  push(0n);
  ops.push(0x52);
  push(32n);
  push(0n);
  ops.push(0xf3);

  mark("rev");
  push(0n);
  push(0n);
  ops.push(0xfd);

  for (const f of fixups) {
    const target = labels.get(f.name);
    assert(target !== undefined, `missing label ${f.name}`);
    ops[f.pos] = (target >> 8) & 0xff;
    ops[f.pos + 1] = target & 0xff;
  }
  return "0x" + Buffer.from(ops).toString("hex");
}

// Mock swap pool: swap(address tokenIn, address tokenOut, uint256 amountIn) returns (uint256 amountOut)
// Pulls `amountIn` of `tokenIn` from `msg.sender` via `transferFrom`, sends `amountIn + bonus` of `tokenOut` to `msg.sender`.
function buildMockSwapPoolRuntimeHex(bonus: bigint): string {
  const ops: number[] = [];
  const push = (v: bigint) => {
    if (v === 0n) {
      ops.push(0x5f);
      return;
    }
    let h = v.toString(16);
    if (h.length % 2) h = "0" + h;
    const b = Buffer.from(h, "hex");
    ops.push(0x5f + b.length, ...b);
  };
  // tokenIn = cd[4], tokenOut = cd[36], amountIn = cd[68]
  // 1. Call tokenIn.transferFrom(caller, address(this), amountIn)
  push(0x23b872ddn);
  push(224n);
  ops.push(0x1b);
  push(0n);
  ops.push(0x52);
  ops.push(0x33);
  push(4n);
  ops.push(0x52);
  ops.push(0x30);
  push(36n);
  ops.push(0x52);
  push(68n);
  ops.push(0x35);
  push(68n);
  ops.push(0x52);
  push(32n);
  push(0n);
  push(100n);
  push(0n);
  push(0n);
  push(4n);
  ops.push(0x35); // tokenIn
  ops.push(0x5a, 0xf1); // CALL
  ops.push(0x15);
  ops.push(0x60, 0, 0x57); // placeholder JUMPI rev
  const revFix1 = ops.length - 2;

  // 2. amountOut = amountIn + bonus; call tokenOut.transfer(caller, amountOut)
  push(0xa9059cbbn);
  push(224n);
  ops.push(0x1b);
  push(0n);
  ops.push(0x52);
  ops.push(0x33);
  push(4n);
  ops.push(0x52);
  push(68n);
  ops.push(0x35);
  push(bonus);
  ops.push(0x01); // amountOut
  ops.push(0x80);
  push(0x80n);
  ops.push(0x52); // save amountOut at 0x80
  push(36n);
  ops.push(0x52);
  push(32n);
  push(0n);
  push(68n);
  push(0n);
  push(0n);
  push(36n);
  ops.push(0x35); // tokenOut
  ops.push(0x5a, 0xf1);
  ops.push(0x15);
  ops.push(0x60, 0, 0x57);
  const revFix2 = ops.length - 2;

  push(32n);
  push(0x80n);
  ops.push(0xf3); // RETURN(0x80, 32)

  const revPos = ops.length;
  ops.push(0x5b, 0x5f, 0x5f, 0xfd);
  ops[revFix1] = revPos;
  ops[revFix2] = revPos;
  return "0x" + Buffer.from(ops).toString("hex");
}

test("P0: EIP-3529 post-refund gas lower bound and sweep overhead calibration", () => {
  assert.equal(COINBASE_SWEEP_GAS_OVERHEAD, 39_000n);
  assert.equal(NATIVE_COINBASE_SWEEP_GAS_OVERHEAD, 18_000n);
  assert.equal(resolveCoinbaseSweepGasOverhead(false), 39_000n);
  assert.equal(resolveCoinbaseSweepGasOverhead(true), 18_000n);

  // Block 26577017 R53 exact case: SolverBatchProbe measured 1,099,353 pre-refund gas,
  // while actual standalone final_sim gas was 958,836 (due to SSTORE clear refunds).
  const batchProbeGas = 1_099_353n;
  const refundFloor = minPostRefundGasUnits(batchProbeGas);
  assert.equal(refundFloor, 879_483n);
  assert(refundFloor < 958_836n, "refund floor must never overestimate actual post-refund tx gas");
  assert.equal(minPostRefundGasUnits(0n), 0n);
});

const SIMPLE_VALUES = {
  evaluate(value: any, env: Record<string, any>): any {
    if (typeof value === "string" && value.startsWith("$")) {
      return value
        .slice(1)
        .split(".")
        .reduce((v, key) => v?.[key], env);
    }
    if (Array.isArray(value)) return value.map((item) => this.evaluate(item, env));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, this.evaluate(item, env)]));
    }
    return value;
  },
};

const TEST_SWAP_DEF: DeclarativeConversionExecution = {
  version: 2,
  protectedAddresses: ["$route.tokenIn", "$route.tokenOut", "$route.target"] as any,
  effects: [
    { kind: "debit", token: "$route.tokenIn", account: "$executor", equals: { runtime: "amountIn" } },
    { kind: "credit", token: "$route.tokenOut", account: "$recipient", minimum: 1n },
    { kind: "unchanged-native" },
  ],
  settlement: { directOutput: false },
  steps: [
    {
      id: "swap",
      approval: {
        token: "$route.tokenIn",
        spender: "$route.target",
        mode: "exact-clear",
      },
      call: {
        target: "$route.target",
        signature: "function swap(address tokenIn, address tokenOut, uint256 amountIn) returns (uint256)",
        args: ["$route.tokenIn", "$route.tokenOut", { runtime: "amountIn" }],
      },
    },
  ],
};

test("P1: elideEnclosingFlowBoundaryChecks and persistentEnsureAllowance shrink bytecode and reuse MaxUint256 allowance", () => {
  const env = {
    executor: "0x00000000000000000000000000000000b07c0de5",
    route: {
      adapterId: "test-swap",
      target: "0x0000000000000000000000000000000000000aa1",
      tokenIn: "0x0000000000000000000000000000000000000bb1",
      tokenOut: "0x0000000000000000000000000000000000000bb2",
    },
  };

  const baselineLeg = buildDeclarativeRuntimeLeg(TEST_SWAP_DEF, env, SIMPLE_VALUES as any, {
    streamlineExactClearApproval: true,
  });
  const optimizedLeg = buildDeclarativeRuntimeLeg(TEST_SWAP_DEF, env, SIMPLE_VALUES as any, {
    streamlineExactClearApproval: true,
    persistentEnsureAllowance: true,
    elideEnclosingFlowBoundaryChecks: true,
  });
  assert(baselineLeg && optimizedLeg);

  const baseHex = baselineLeg.program.toLowerCase();
  const optHex = optimizedLeg.program.toLowerCase();
  assert(
    optHex.length < baseHex.length,
    `expected optimized leg (${optHex.length / 2}B) < baseline leg (${baseHex.length / 2}B)`,
  );
  // Baseline leg embeds 4 inner balanceOf(0x70a08231) calls + approve(0x095ea7b3);
  // optimized leg inside 0x0c has 0 inner balanceOf calls and uses op 4 ENSURE_ALLOWANCE!
  assert(baseHex.includes("70a08231"), "baseline leg contains inner balanceOf checks");
  assert(!optHex.includes("70a08231"), "optimized 0x0c leg elides redundant inner balanceOf checks");
  assert(!optHex.includes("095ea7b3"), "optimized leg uses kernel op4 ENSURE_ALLOWANCE instead of raw approve");

  // Safety invariant: buildDeclarativeQuotedFragment MUST preserve standalone boundary checks!
  const quoted = buildDeclarativeQuotedFragment(
    TEST_SWAP_DEF,
    { ...env, amountIn: 1000n, minAmountOut: 900n },
    SIMPLE_VALUES as any,
    {
      streamlineExactClearApproval: true,
      persistentEnsureAllowance: true,
      elideEnclosingFlowBoundaryChecks: true,
    },
  );
  const quotedHex = String(quoted.nodes[0]!.params.runtimeAmountProgram).toLowerCase();
  assert(quotedHex.includes("70a08231"), "standalone quoted fragment must retain its own balanceOf guards");
});

test("P2: BotVM v2 EIP-170 CREATE deployment, zero-copy 0x0c execution, persistent op4 allowance, and native 0x10 coinbase sweep", async () => {
  const artifact = JSON.parse(
    readFileSync(new URL("../../../../out/BotVM.sol/BotVM.json", import.meta.url), "utf8"),
  );
  const templateBytes = (artifact.deployedBytecode.object.length - 2) / 2;
  assert(templateBytes <= 24_576, `EIP-170 limit exceeded: ${templateBytes} > 24576`);

  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn("/usr/local/bin/anvil", ["--host", "127.0.0.1", "--port", String(port), "--hardfork", "cancun", "--silent"], {
    stdio: "ignore",
  });
  try {
    await waitForAnvil(url);
    const provider = new ethers.JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
    const wallet = new ethers.Wallet(ethers.id("botvm-v2-unit-test-owner"), provider);
    const coinbaseAddr = "0x00000000000000000000000000000000c014ba5e";
    const tokenB = "0x0000000000000000000000000000000000000bb2";
    const pool1 = "0x0000000000000000000000000000000000000aa1";
    const pool2 = "0x0000000000000000000000000000000000000aa2";

    await provider.send("anvil_setBalance", [wallet.address, ethers.toBeHex(ethers.parseEther("10"))]);
    await provider.send("anvil_setCoinbase", [coinbaseAddr]);
    await provider.send("anvil_setCode", [ADDR.WETH, buildMockWeth9RuntimeHex()]);
    await provider.send("anvil_setCode", [tokenB, buildMockWeth9RuntimeHex()]);
    await provider.send("anvil_setCode", [pool1, buildMockSwapPoolRuntimeHex(ethers.parseEther("0.005"))]);
    await provider.send("anvil_setCode", [pool2, buildMockSwapPoolRuntimeHex(ethers.parseEther("0.007"))]);
    await provider.send("anvil_setCode", [COINBASE_TIPPER_ADDRESS, COINBASE_TIPPER_RUNTIME_HEX]);

    // 1. Real CREATE deployment of BotVM v2 creation bytecode
    const deployTx = await wallet.sendTransaction({ data: artifact.bytecode.object });
    const deployReceipt = await deployTx.wait();
    assert(deployReceipt && deployReceipt.status === 1 && deployReceipt.contractAddress);
    const botvmAddr = deployReceipt.contractAddress;

    const deployedCode = (await provider.getCode(botvmAddr)).toLowerCase();
    const expectedLoaded = loadBotVmRuntimeCode(wallet.address);
    assert.equal(deployedCode, expectedLoaded.code, "CREATE deployed runtime must match loadBotVmRuntimeCode(owner)");
    assert.equal(supportsBotVmNativeCoinbaseSweep(deployedCode), true);
    assert.equal(supportsBotVmNativeCoinbaseSweep(COINBASE_TIPPER_RUNTIME_HEX), false);
    assert.equal(supportsHopDiagnostics(deployedCode), true);

    const botvm = new ethers.Contract(botvmAddr, artifact.abi, wallet);
    assert.equal((await botvm.owner()).toLowerCase(), wallet.address.toLowerCase());

    // Fund liquidity in pools and pre-existing WETH inventory in BotVM
    const weth = new ethers.Contract(
      ADDR.WETH,
      [
        "function deposit() payable",
        "function transfer(address,uint256) returns (bool)",
        "function balanceOf(address) view returns (uint256)",
      ],
      wallet,
    );
    const tokB = new ethers.Contract(
      tokenB,
      [
        "function deposit() payable",
        "function transfer(address,uint256) returns (bool)",
        "function balanceOf(address) view returns (uint256)",
      ],
      wallet,
    );
    await (await weth.deposit({ value: ethers.parseEther("2") })).wait();
    await (await tokB.deposit({ value: ethers.parseEther("2") })).wait();
    await (await tokB.transfer(pool1, ethers.parseEther("1"))).wait();
    await (await weth.transfer(pool2, ethers.parseEther("1"))).wait();

    const preBotWeth = ethers.parseEther("0.1");
    await (await weth.transfer(botvmAddr, preBotWeth)).wait();

    // 2. Build a 2-hop 0x0c runtime-amount-flow (WETH -> tokenB -> WETH) using P1 optimized declarative legs
    const optFlags = {
      streamlineExactClearApproval: true,
      persistentEnsureAllowance: true,
      elideEnclosingFlowBoundaryChecks: true,
    };
    const leg1 = buildDeclarativeRuntimeLeg(
      TEST_SWAP_DEF,
      { executor: botvmAddr, route: { adapterId: "s1", target: pool1, tokenIn: ADDR.WETH, tokenOut: tokenB } },
      SIMPLE_VALUES as any,
      optFlags,
    )!;
    const leg2 = buildDeclarativeRuntimeLeg(
      TEST_SWAP_DEF,
      { executor: botvmAddr, route: { adapterId: "s2", target: pool2, tokenIn: tokenB, tokenOut: ADDR.WETH } },
      SIMPLE_VALUES as any,
      optFlags,
    )!;

    const amountIn = ethers.parseEther("0.02");
    const expectedGrossProfit = ethers.parseEther("0.012"); // +0.005 on hop1 + 0.007 on hop2
    const leg1Bytes = ethers.getBytes(leg1.program);
    const leg2Bytes = ethers.getBytes(leg2.program);
    const u24 = (n: number) => Uint8Array.of((n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff);
    const flowBody = ethers.getBytes(
      ethers.concat([
        ethers.getBytes(ethers.toBeHex(amountIn, 32)),
        Uint8Array.of(2), // 2 legs, exact conservation
        ethers.getBytes(ADDR.WETH),
        ethers.getBytes(tokenB),
        ethers.getBytes(ethers.toBeHex(1n, 32)),
        u24(leg1Bytes.length),
        leg1Bytes,
        ethers.getBytes(tokenB),
        ethers.getBytes(ADDR.WETH),
        ethers.getBytes(ethers.toBeHex(amountIn + expectedGrossProfit, 32)),
        u24(leg2Bytes.length),
        leg2Bytes,
      ]),
    );
    const arbScript = ethers.getBytes(ethers.concat([Uint8Array.of(0x0c), u24(flowBody.length), flowBody]));
    const arbExecuteCalldata = buildExecuteCalldata(arbScript);

    // 3. Compare gas of legacy 0x0e CoinbaseTipper sweep vs BotVM v2 native 0x10 sweep on identical state!
    const bribeWei = (expectedGrossProfit * 9900n) / 10000n;
    const legacyWrapped = buildCoinbaseSweepCalldata({
      executeCalldataHex: arbExecuteCalldata,
      botvmAddress: botvmAddr,
      ownerAddress: wallet.address,
      grossProfitWeth: expectedGrossProfit,
      bribeWei,
    });
    const nativeWrapped = buildNativeCoinbaseSweepCalldata({
      executeCalldataHex: arbExecuteCalldata,
      grossProfitWeth: expectedGrossProfit,
      bribeWei,
      useRawEntry: true,
    });
    assert.equal(nativeWrapped.script[0], BOTVM_NATIVE_COINBASE_SWEEP_OPCODE);
    assert(nativeWrapped.calldataHex.length < legacyWrapped.calldataHex.length);

    const snapId = await provider.send("evm_snapshot", []);
    const legacyReceipt = await (
      await wallet.sendTransaction({ to: botvmAddr, data: legacyWrapped.calldataHex, maxPriorityFeePerGas: 0n })
    ).wait();
    await provider.send("evm_revert", [snapId]);

    const coinbaseBefore = await provider.getBalance(coinbaseAddr);
    const ownerBefore = await provider.getBalance(wallet.address);
    const nativeReceipt = await (
      await wallet.sendTransaction({ to: botvmAddr, data: nativeWrapped.calldataHex, maxPriorityFeePerGas: 0n })
    ).wait();
    assert(legacyReceipt && nativeReceipt);

    // Native 0x10 sweep must save > 15,000 gas vs legacy 0x0e execSubscript + CoinbaseTipper!
    const sweepGasSaved = legacyReceipt.gasUsed - nativeReceipt.gasUsed;
    assert(
      sweepGasSaved > 15_000n,
      `expected native 0x10 sweep to save > 15k gas vs legacy sweep (legacy=${legacyReceipt.gasUsed}, native=${nativeReceipt.gasUsed}, saved=${sweepGasSaved})`,
    );

    // Verify exact balance conservation on first run
    const gasCost1 = nativeReceipt.gasUsed * nativeReceipt.gasPrice;
    assert.equal(await weth.balanceOf(botvmAddr), preBotWeth, "pre-existing BotVM WETH inventory must remain intact");
    assert((await provider.getBalance(coinbaseAddr)) - coinbaseBefore >= bribeWei);
    assert.equal((await provider.getBalance(wallet.address)) - (ownerBefore - gasCost1), expectedGrossProfit - bribeWei);

    // Verify persistent MaxUint256 allowance on second execution: 0 additional approve() calls!
    const wethApprovesAfter1 = BigInt(await provider.getStorage(ADDR.WETH, "0x9999"));
    const tokBApprovesAfter1 = BigInt(await provider.getStorage(tokenB, "0x9999"));
    assert.equal(wethApprovesAfter1, 1n);
    assert.equal(tokBApprovesAfter1, 1n);

    const nativeReceipt2 = await (
      await wallet.sendTransaction({ to: botvmAddr, data: nativeWrapped.calldataHex, maxPriorityFeePerGas: 0n })
    ).wait();
    assert(nativeReceipt2);
    assert.equal(BigInt(await provider.getStorage(ADDR.WETH, "0x9999")), 1n, "second swap must reuse persistent WETH allowance");
    assert.equal(BigInt(await provider.getStorage(tokenB, "0x9999")), 1n, "second swap must reuse persistent tokenB allowance");
    assert(
      nativeReceipt2.gasUsed < nativeReceipt.gasUsed - 30_000n,
      `second swap with warm persistent allowance must save >30k gas (first=${nativeReceipt.gasUsed}, second=${nativeReceipt2.gasUsed})`,
    );

    // Verify minProfit revert guard when demanded profit exceeds actual profit
    const impossibleSweep = buildNativeCoinbaseSweepCalldata({
      executeCalldataHex: arbExecuteCalldata,
      grossProfitWeth: expectedGrossProfit + 1n,
      bribeWei,
      useRawEntry: true,
    });
    await assert.rejects(
      provider.call({ from: wallet.address, to: botvmAddr, data: impossibleSweep.calldataHex }),
    );

    // 4. Verify ProductionBundleRouter + nativeCoinbaseSweep=true skips CoinbaseTipper getCode and signs 0x10 calldata
    const oldFetch = globalThis.fetch;
    const oldSession = process.env.SEARCHER_LIVE_SESSION_PATH;
    delete process.env.SEARCHER_LIVE_SESSION_PATH;
    try {
      let getCodeCalls = 0;
      const sentBodies: Array<Record<string, unknown>> = [];
      const rawInner = buildRawExecuteCalldata(
        ethers.getBytes(
          ethers.concat([Uint8Array.of(0x0f, 0x02, 10), ethers.getBytes(ADDR.WETH), u24(4), ethers.getBytes("0x70a08231")]),
        ),
      );
      const mockProvider = {
        getBalance: async () => ethers.parseEther("0.01"),
        getCode: async () => {
          getCodeCalls++;
          return "0x";
        },
      } as unknown as ethers.JsonRpcProvider;
      const mockWallet = {
        address: wallet.address,
        getNonce: async () => 7,
        signTransaction: async (tx: ethers.TransactionLike) => wallet.signTransaction(tx),
        signMessage: async (m: string) => wallet.signMessage(m),
      } as unknown as ethers.Wallet;
      globalThis.fetch = async (_u, init) => {
        sentBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: "0x" + "bb".repeat(32) } }));
      };
      const router = createBundleRouter({
        dryRun: false,
        wallet: mockWallet,
        provider: mockProvider,
        botvmAddress: botvmAddr,
        defaultGasUsed: 300_000,
        bribeGasBasis: "measured-gas",
        bribePaymentMode: "coinbase-transfer",
        nativeCoinbaseSweep: true,
      });
      const res = await router.submit({
        mode: "standalone",
        profitMode: "positive-ev",
        profitToken: ADDR.WETH,
        victimTxHash: "",
        backrunCalldata: rawInner,
        targetBlock: 26_577_018,
        expectedProfit: expectedGrossProfit,
        expectedProfitEth: expectedGrossProfit,
        bribeBps: 9900,
        bribeWei,
        maxBaseFeePerGas: 115_000_000n,
        gasUsed: 250_000n,
      });
      assert.equal(res.filter((r) => r.accepted).length, 5);
      assert.equal(getCodeCalls, 0, "nativeCoinbaseSweep=true must not query external CoinbaseTipper code");
      const rawSigned = ((sentBodies[0]!.params as Array<{ txs: string[] }>)[0]!.txs)[0]!;
      const parsedTx = ethers.Transaction.from(rawSigned);
      const expectedNative = buildNativeCoinbaseSweepCalldata({
        executeCalldataHex: rawInner,
        grossProfitWeth: expectedGrossProfit,
        bribeWei,
        useRawEntry: true,
      });
      assert.equal(parsedTx.data.toLowerCase(), expectedNative.calldataHex.toLowerCase());
    } finally {
      globalThis.fetch = oldFetch;
      if (oldSession !== undefined) process.env.SEARCHER_LIVE_SESSION_PATH = oldSession;
    }
  } finally {
    child.kill("SIGTERM");
  }
});
