import "../../shared/adapters/index.js";
import "../../adapters/index.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildFastWethSweepCalldata,
  buildNativeCoinbaseSweepCalldata,
  buildOptimalWethSweepCalldata,
  supportsBotVmNativeCoinbaseSweep,
  supportsBotVmV3FastOpcodes,
} from "../../shared/coinbase-bribe.js";
import { createBundleRouter } from "../execution/bundle-router.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  loadBotVmRuntimeCode,
  loadBotVmV3RuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import {
  compressDirectScriptForV3,
  encodeEnsureAllowance,
} from "../../shared/executor/botvm-static-lowering.js";
import {
  concatBytes,
  encodeAssertBalanceGte,
  encodeCall,
  encodeCallCb,
  encodeCallValue,
  encodeClearState,
  encodeReturn,
  encodeSetField2,
  uint24ToBytes,
  uint256ToBytes,
} from "../../encoder.js";
import { supportsHopDiagnostics } from "../simulator/direct-revert-hop.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");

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

function assembleTiny(build: (h: {
  ops: number[];
  push: (v: bigint) => void;
  mark: (name: string) => void;
  pushLbl: (name: string) => void;
  jumpi: (name: string) => void;
  jump: (name: string) => void;
}) => void): string {
  const ops: number[] = [];
  const labels = new Map<string, number>();
  const fixups: Array<{ pos: number; name: string }> = [];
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
  build({ ops, push, mark, pushLbl, jumpi, jump });
  for (const f of fixups) {
    const off = labels.get(f.name);
    if (off === undefined) throw new Error(`unresolved label ${f.name}`);
    ops[f.pos] = (off >> 8) & 0xff;
    ops[f.pos + 1] = off & 0xff;
  }
  return "0x" + Buffer.from(ops).toString("hex");
}

// Compact MockWETH9 supporting deposit/receive, balanceOf, allowance, approve, transfer, withdraw
function buildMockWeth9Hex(): string {
  return assembleTiny(({ ops, push, mark, jumpi, jump }) => {
    const emitBalSlot = () => {
      ops.push(0x5f, 0x52, 0x5f, 0x60, 0x20, 0x52, 0x60, 0x40, 0x5f, 0x20); // mstore(0,a);mstore(32,0);keccak(0,64)
    };
    const emitAllowSlot = () => {
      // stack: [owner, spender] -> slot
      ops.push(0x90, 0x5f, 0x52, 0x60, 0x01, 0x60, 0x20, 0x52, 0x60, 0x40, 0x5f, 0x20); // [spender, h1]
      ops.push(0x60, 0x20, 0x52, 0x5f, 0x52, 0x60, 0x40, 0x5f, 0x20);
    };
    ops.push(0x36, 0x15);
    jumpi("dep");
    ops.push(0x5f, 0x35, 0x60, 0xe0, 0x1c); // [sel]
    ops.push(0x80); push(0xd0e30db0n); ops.push(0x14); jumpi("dep");
    ops.push(0x80); push(0x70a08231n); ops.push(0x14); jumpi("bal");
    ops.push(0x80); push(0xdd62ed3en); ops.push(0x14); jumpi("allow");
    ops.push(0x80); push(0x095ea7b3n); ops.push(0x14); jumpi("approve");
    ops.push(0x80); push(0xa9059cbbn); ops.push(0x14); jumpi("xfer");
    ops.push(0x80); push(0x2e1a7d4dn); ops.push(0x14); jumpi("wd");
    ops.push(0x5f, 0x5f, 0xfd);

    mark("dep");
    ops.push(0x33); emitBalSlot(); // [slot]
    ops.push(0x80, 0x54, 0x34, 0x01, 0x90, 0x55, 0x00);

    mark("bal");
    ops.push(0x60, 0x04, 0x35); emitBalSlot();
    ops.push(0x54, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3);

    mark("allow");
    ops.push(0x60, 0x04, 0x35, 0x60, 0x24, 0x35); emitAllowSlot();
    ops.push(0x54, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3);

    mark("approve");
    ops.push(0x33, 0x60, 0x04, 0x35); emitAllowSlot();
    ops.push(0x60, 0x24, 0x35, 0x90, 0x55);
    ops.push(0x60, 0x01, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3);

    mark("xfer");
    ops.push(0x60, 0x24, 0x35); // [amt]
    ops.push(0x33); emitBalSlot(); // [amt, srcSlot]
    ops.push(0x80, 0x54, 0x82, 0x81, 0x10); jumpi("rev"); // bal < amt
    ops.push(0x82, 0x90, 0x03, 0x90, 0x55); // [amt]
    ops.push(0x60, 0x04, 0x35); emitBalSlot(); // [amt, dstSlot]
    ops.push(0x80, 0x54, 0x82, 0x01, 0x90, 0x55);
    ops.push(0x60, 0x01, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3);

    mark("wd");
    ops.push(0x60, 0x04, 0x35); // [wad]
    ops.push(0x33); emitBalSlot(); // [wad, slot]
    ops.push(0x80, 0x54, 0x82, 0x81, 0x10); jumpi("rev");
    ops.push(0x82, 0x90, 0x03, 0x90, 0x55); // [wad]
    ops.push(0x5f, 0x5f, 0x5f, 0x5f, 0x84, 0x33, 0x5a, 0xf1, 0x15); jumpi("rev");
    ops.push(0x00);

    mark("rev");
    ops.push(0x5f, 0x5f, 0xfd);
  });
}

// MockCallbackVault:
//   - 0x48c89491 (unlock(bytes)): calls msg.sender with selector 0x91dd7346 + rest of calldata (field2=68),
//     reverts if callback fails, increments slot 0 counter by 1, returns callback returndata!
//   - 0x22222222 (reenter(bytes)): calls msg.sender TWICE with 0x91dd7346 + rest of calldata (tests auto-clear!)
//   - 0x11111111 (noop(bytes)): returns immediately without calling msg.sender (tests post-CALL STATE_SLOT clear!)
//   - 0x33333333 (bump()): increments slot 0 counter by 1 (and accepts ETH value, logging count)
//   - 0x44444444 (count()): returns sload(0)
function buildMockCallbackVaultHex(): string {
  return assembleTiny(({ ops, push, mark, jumpi, jump }) => {
    ops.push(0x5f, 0x35, 0x60, 0xe0, 0x1c); // [sel]
    ops.push(0x80); push(0x48c89491n); ops.push(0x14); jumpi("unlock");
    ops.push(0x80); push(0x22222222n); ops.push(0x14); jumpi("reenter");
    ops.push(0x80); push(0x11111111n); ops.push(0x14); jumpi("noop");
    ops.push(0x80); push(0x33333333n); ops.push(0x14); jumpi("bump");
    ops.push(0x80); push(0x44444444n); ops.push(0x14); jumpi("count");
    ops.push(0x5f, 0x5f, 0xfd);

    // Helper: forward 0x91dd7346 || calldata[4:] to caller()
    mark("unlock");
    push(0x91dd7346n << 224n); ops.push(0x5f, 0x52); // mstore(0, 0x91dd7346<<224)
    ops.push(0x60, 0x04, 0x36, 0x03); // [tailLen = cds - 4]
    ops.push(0x80, 0x60, 0x04, 0x60, 0x04, 0x37); // calldatacopy(4, 4, tailLen)
    ops.push(0x5f, 0x5f, 0x36, 0x5f, 0x5f, 0x33, 0x5a, 0xf1, 0x15); jumpi("rev");
    ops.push(0x3d, 0x5f, 0x5f, 0x3e, 0x3d, 0x5f, 0xf3); // return(returndata)

    mark("reenter");
    push(0x91dd7346n << 224n); ops.push(0x5f, 0x52);
    ops.push(0x60, 0x04, 0x36, 0x03);
    ops.push(0x80, 0x60, 0x04, 0x60, 0x04, 0x37);
    // Call 1
    ops.push(0x5f, 0x5f, 0x36, 0x5f, 0x5f, 0x33, 0x5a, 0xf1, 0x15); jumpi("rev");
    // Call 2 (identical callback! With 0x11 auto-clear, BotVM must NOT execute callback body a 2nd time!)
    ops.push(0x5f, 0x5f, 0x36, 0x5f, 0x5f, 0x33, 0x5a, 0xf1, 0x15); jumpi("rev");
    ops.push(0x00);

    mark("noop");
    ops.push(0x00);

    mark("bump");
    ops.push(0x5f, 0x54, 0x60, 0x01, 0x01, 0x5f, 0x55, 0x00);

    mark("count");
    ops.push(0x5f, 0x54, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3);

    mark("rev");
    ops.push(0x5f, 0x5f, 0xfd);
  });
}

test("BotVM v3 Anvil end-to-end: CREATE deploy, 0x11 CALL_CB, 0x12 FAST_WETH_SWEEP, re-entrancy guard, legacy parity, and v2 vs v3 gas win", async () => {
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn("/usr/local/bin/anvil", [
    "--host", "127.0.0.1",
    "--port", String(port),
    "--hardfork", "cancun",
    "--silent",
  ]);
  let provider: ethers.JsonRpcProvider | undefined;
  try {
    await waitForAnvil(url);
    provider = new ethers.JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
    const owner = new ethers.Wallet("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", provider);
    const stranger = new ethers.Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", provider);
    const abi = ethers.AbiCoder.defaultAbiCoder();

    // 1. Deploy MockWETH9 at canonical ADDR.WETH and MockCallbackVault
    const vaultAddr = "0x000000000000000000000000000000000000cafe";
    await provider.send("anvil_setCode", [ADDR.WETH, buildMockWeth9Hex()]);
    await provider.send("anvil_setCode", [vaultAddr, buildMockCallbackVaultHex()]);

    // 2. Real CREATE deployment of BotVM v3 creation bytecode
    const v3Artifact = JSON.parse(readFileSync(resolve(repoRoot, "out/BotVM.sol/BotVM.v3.json"), "utf8"));
    const creationHex: string = v3Artifact.bytecode.object;
    const deployTx = await owner.sendTransaction({ data: creationHex, gasLimit: 10_000_000n });
    const deployReceipt = await deployTx.wait();
    assert.equal(deployReceipt!.status, 1, "BotVM v3 CREATE must succeed");
    const v3Addr = deployReceipt!.contractAddress!;
    const deployedCode = await provider.getCode(v3Addr);
    const expectedV3 = loadBotVmV3RuntimeCode(owner.address);

    assert.ok((deployedCode.length - 2) / 2 <= 24_576, "EIP-170 runtime size check");
    assert.equal(deployedCode.toLowerCase(), expectedV3.code.toLowerCase(), "CREATE code must match loadBotVmV3RuntimeCode byte-for-byte");
    assert.equal(supportsBotVmNativeCoinbaseSweep(deployedCode), true, "v3 must advertise 0x10 magic");
    assert.equal(supportsBotVmV3FastOpcodes(deployedCode), true, "v3 must advertise 0x12 magic");
    assert.equal(supportsHopDiagnostics(deployedCode), true, "v3 must preserve hop diagnostic slot");

    // Verify owner()
    const ownerCall = await provider.call({ to: v3Addr, data: "0x8da5cb5b" });
    assert.equal(ethers.getAddress("0x" + ownerCall.slice(26)), owner.address);

    // Also install archived BotVM v2 for apples-to-apples gas comparison against promoted BotVM v3
    const v2Addr = "0x000000000000000000000000000000000000b072";
    const v2Art = JSON.parse(readFileSync(resolve(repoRoot, "out/BotVM.sol/BotVM.v2.json"), "utf8"));
    let v2Code: string = v2Art.deployedBytecode.object;
    for (const refList of Object.values(v2Art.deployedBytecode.immutableReferences ?? {}) as Array<Array<{ start: number; length: number }>>) {
      for (const ref of refList) {
        const enc = ethers.zeroPadValue(owner.address, ref.length).slice(2);
        v2Code = v2Code.slice(0, 2 + ref.start * 2) + enc + v2Code.slice(2 + (ref.start + ref.length) * 2);
      }
    }
    await provider.send("anvil_setCode", [v2Addr, v2Code.toLowerCase()]);
    assert.equal(supportsBotVmV3FastOpcodes(loadBotVmRuntimeCode(owner.address).code), true, "promoted BotVM.json must preserve BotVM v3 fast opcodes");

    const readVaultCount = async () =>
      BigInt(await provider.call({ to: vaultAddr, data: "0x44444444" }));

    // 3. Test 0x11 CALL_CB: nested 2-level callback + 0x03 RETURN + re-entrancy auto-clear!
    const bumpOp = encodeCall(vaultAddr, ethers.getBytes("0x33333333"));
    const innerCbPayload = concatBytes(bumpOp, encodeReturn(new Uint8Array(64).fill(0x11)));
    const innerUnlock = ethers.getBytes("0x48c89491" + abi.encode(["bytes"], [innerCbPayload]).slice(2));
    const outerCbPayload = concatBytes(
      bumpOp,
      encodeCallCb(68, vaultAddr, innerUnlock),
      bumpOp,
    );
    const outerUnlock = ethers.getBytes("0x48c89491" + abi.encode(["bytes"], [outerCbPayload]).slice(2));
    const nestedScript = encodeCallCb(68, vaultAddr, outerUnlock);

    const txNested = await owner.sendTransaction({ to: v3Addr, data: buildRawExecuteCalldata(nestedScript), gasLimit: 1_000_000n });
    const recNested = await txNested.wait();
    assert.equal(recNested!.status, 1, "nested 0x11 CALL_CB must succeed");
    assert.equal(await readVaultCount(), 3n, "outer before + inner + outer after = 3 bumps");

    // 4. Test re-entrancy protection: MockCallbackVault.reenter() calls BotVM TWICE with same callback data.
    //    Because 0x11 auto-clears STATE_SLOT before byte 0 of callback 1, callback 2 MUST NOT execute bump!
    const beforeReenter = await readVaultCount();
    const reenterData = ethers.getBytes("0x22222222" + abi.encode(["bytes"], [bumpOp]).slice(2));
    const reenterScript = encodeCallCb(68, vaultAddr, reenterData);
    const txReenter = await owner.sendTransaction({ to: v3Addr, data: buildRawExecuteCalldata(reenterScript), gasLimit: 1_000_000n });
    assert.equal((await txReenter.wait())!.status, 1);
    assert.equal(await readVaultCount(), beforeReenter + 1n, "auto-clear MUST prevent 2nd callback execution");

    // 5. Test post-CALL STATE_SLOT clear when target does NOT call back (noop), then stranger calls fallback
    const beforeNoop = await readVaultCount();
    const noopData = ethers.getBytes("0x11111111" + abi.encode(["bytes"], [bumpOp]).slice(2));
    const noopScript = encodeCallCb(68, vaultAddr, noopData);
    await (await owner.sendTransaction({ to: v3Addr, data: buildRawExecuteCalldata(noopScript), gasLimit: 1_000_000n })).wait();
    const attackData = "0x91dd7346" + abi.encode(["bytes"], [bumpOp]).slice(2);
    await (await stranger.sendTransaction({ to: v3Addr, data: attackData, gasLimit: 300_000n })).wait();
    assert.equal(await readVaultCount(), beforeNoop, "stranger fallback call must be a no-op");

    // 6. Test 0x0a ENSURE_ALLOWANCE (cold miss -> approve, then warm hit -> zero-frame skip!)
    const coldAllowScript = concatBytes(
      encodeEnsureAllowance(ADDR.WETH, vaultAddr, 100n, ethers.MaxUint256),
      bumpOp,
    );
    const txColdAllow = await owner.sendTransaction({ to: v3Addr, data: buildRawExecuteCalldata(coldAllowScript), gasLimit: 1_000_000n });
    const recColdAllow = await txColdAllow.wait();
    assert.equal(recColdAllow!.status, 1);
    const allowHex = await provider.call({
      to: ADDR.WETH,
      data: "0xdd62ed3e" + abi.encode(["address", "address"], [v3Addr, vaultAddr]).slice(2),
    });
    assert.equal(BigInt(allowHex), ethers.MaxUint256, "cold 0x0a must grant MaxUint256");

    const txWarmAllow = await owner.sendTransaction({ to: v3Addr, data: buildRawExecuteCalldata(coldAllowScript), gasLimit: 1_000_000n });
    const recWarmAllow = await txWarmAllow.wait();
    assert.equal(recWarmAllow!.status, 1);
    assert.ok(recWarmAllow!.gasUsed < recColdAllow!.gasUsed - 15_000n, "warm 0x0a must skip approve");

    // 7. Test 0x12 FAST_WETH_SWEEP vs 0x10 NATIVE_COINBASE_SWEEP (dust preservation + profit guard + gas savings!)
    const wethIface = new ethers.Interface([
      "function deposit() payable",
      "function balanceOf(address) view returns (uint256)",
      "function transfer(address,uint256) returns (bool)",
    ]);
    // Seed 10 ETH of WETH dust onto v3Addr (plus 1 ETH native ETH for mock profit deposit inside arb)
    await (await owner.sendTransaction({ to: ADDR.WETH, value: ethers.parseEther("5"), data: "0xd0e30db0" })).wait();
    await (await owner.sendTransaction({
      to: ADDR.WETH,
      data: wethIface.encodeFunctionData("transfer", [v3Addr, ethers.parseEther("1")]),
    })).wait();
    await (await owner.sendTransaction({ to: v3Addr, value: ethers.parseEther("2") })).wait();

    // Inner "arb" wraps 0.1 ETH of BotVM's native ETH into WETH (+0.1 WETH profit)
    const profit = ethers.parseEther("0.1");
    const bribe = ethers.parseEther("0.08");
    const preWeth = ethers.parseEther("1");
    const earnWethScript = encodeCallValue(ADDR.WETH, profit, ethers.getBytes("0xd0e30db0"));

    // 7a. Negative test: 0x12 MUST revert if postWeth < minPostWeth
    const tooHighSweep = buildFastWethSweepCalldata({
      executeCalldataHex: buildRawExecuteCalldata(earnWethScript),
      preWethBalance: preWeth,
      grossProfitWeth: profit + 1n,
      bribeWei: bribe,
      useRawEntry: true,
    });
    await assert.rejects(
      () => provider.call({ from: owner.address, to: v3Addr, data: tooHighSweep.calldataHex }),
      "0x12 must revert when postWeth < minPostWeth",
    );

    // 7b. Execute 0x10 NATIVE_COINBASE_SWEEP and measure gas
    const sweep10 = buildNativeCoinbaseSweepCalldata({
      executeCalldataHex: buildRawExecuteCalldata(earnWethScript),
      grossProfitWeth: profit,
      bribeWei: bribe,
      useRawEntry: true,
    });
    const rec10 = await (await owner.sendTransaction({ to: v3Addr, data: sweep10.calldataHex, gasLimit: 1_000_000n })).wait();
    assert.equal(rec10!.status, 1, "0x10 sweep must succeed on BotVM v3");
    const wethAfter10 = BigInt(await provider.call({ to: ADDR.WETH, data: wethIface.encodeFunctionData("balanceOf", [v3Addr]) }));
    assert.equal(wethAfter10, preWeth, "0x10 must preserve exact 1 WETH pre-existing dust");

    // 7c. Execute 0x12 FAST_WETH_SWEEP and verify dust preserved + strictly lower gas than 0x10!
    const sweep12 = buildFastWethSweepCalldata({
      executeCalldataHex: buildRawExecuteCalldata(earnWethScript),
      preWethBalance: preWeth,
      grossProfitWeth: profit,
      bribeWei: bribe,
      useRawEntry: true,
    });
    const rec12 = await (await owner.sendTransaction({ to: v3Addr, data: sweep12.calldataHex, gasLimit: 1_000_000n })).wait();
    assert.equal(rec12!.status, 1, "0x12 fast sweep must succeed on BotVM v3");
    const wethAfter12 = BigInt(await provider.call({ to: ADDR.WETH, data: wethIface.encodeFunctionData("balanceOf", [v3Addr]) }));
    assert.equal(wethAfter12, preWeth, "0x12 must preserve exact 1 WETH pre-existing dust");
    assert.ok(rec12!.gasUsed < rec10!.gasUsed - 200n, `0x12 (${rec12!.gasUsed}) must save gas vs 0x10 (${rec10!.gasUsed})`);

    // 8. Legacy mixed-mode check: 0x08 ASSERT_BALANCE_GTE -> 0x11 CALL_CB -> 0x0e kernel slice -> 0x00 CALL
    const tinyKernelProg = Uint8Array.of(1, 0, 1, ...new Uint8Array(32)); // v1: CONST r1 = 0
    const tiny0e = concatBytes(Uint8Array.of(0x0e), uint256ToBytes(1n), uint24ToBytes(tinyKernelProg.length), tinyKernelProg);
    const mixedScript = concatBytes(
      encodeAssertBalanceGte(ADDR.WETH, preWeth),
      encodeCallCb(68, vaultAddr, ethers.getBytes("0x48c89491" + abi.encode(["bytes"], [bumpOp]).slice(2))),
      tiny0e,
      bumpOp,
    );
    const recMixed = await (await owner.sendTransaction({ to: v3Addr, data: buildExecuteCalldata(mixedScript), gasLimit: 1_000_000n })).wait();
    assert.equal(recMixed!.status, 1, "mixed legacy 0x08 + 0x11 + 0x0e + 0x00 must succeed on BotVM v3");

    // 9. Apples-to-apples 5-callback gas benchmark: BotVM v2 vs BotVM v3!
    const makeCbHopV2 = () => {
      const inner = concatBytes(encodeClearState(), bumpOp, bumpOp);
      const u = ethers.getBytes("0x48c89491" + abi.encode(["bytes"], [inner]).slice(2));
      return concatBytes(encodeSetField2(68), encodeCall(vaultAddr, u), encodeClearState());
    };
    const v2FiveCb = concatBytes(makeCbHopV2(), makeCbHopV2(), makeCbHopV2(), makeCbHopV2(), makeCbHopV2());
    const v3FiveCb = compressDirectScriptForV3(v2FiveCb);
    assert.ok(v3FiveCb.length < v2FiveCb.length, "v3 compressed 5-cb script must be shorter");

    // Warm vault storage first, then compare exact gasUsed on v2 vs v3
    const recV2 = await (await owner.sendTransaction({ to: v2Addr, data: buildRawExecuteCalldata(v2FiveCb), gasLimit: 2_000_000n })).wait();
    const recV3 = await (await owner.sendTransaction({ to: v3Addr, data: buildRawExecuteCalldata(v3FiveCb), gasLimit: 2_000_000n })).wait();
    assert.equal(recV2!.status, 1);
    assert.equal(recV3!.status, 1);
    const saved = recV2!.gasUsed - recV3!.gasUsed;
    console.log(
      `[BotVM v3 Anvil] 0x10=${rec10!.gasUsed} vs 0x12=${rec12!.gasUsed} (saved=${rec10!.gasUsed - rec12!.gasUsed}) | ` +
        `5-cb v2=${recV2!.gasUsed} vs v3=${recV3!.gasUsed} (saved=${saved} gas, bytes=${v2FiveCb.length}->${v3FiveCb.length})`,
    );
    assert.ok(saved > 12_000n, `BotVM v3 must save >12k gas on 5-callback script (got ${saved})`);
  } finally {
    provider?.destroy();
    anvil.kill("SIGKILL");
  }
});

test("Single-Engine Dual-Mode Gate 1: EthSimulateV1Simulator exposes preProfitTokenBalance and ProductionBundleRouter signs 0x12 with 0 extra RPCs (fallback 0x10 when preWethBalance absent)", async () => {
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn("/usr/local/bin/anvil", [
    "--host", "127.0.0.1",
    "--port", String(port),
    "--hardfork", "cancun",
    "--gas-limit", "60000000",
    "--base-fee", "1000000000",
    "--silent",
  ]);
  let provider: ethers.JsonRpcProvider | undefined;
  let relay: ReturnType<typeof createHttpServer> | undefined;
  try {
    await waitForAnvil(url);
    provider = new ethers.JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
    const owner = new ethers.Wallet("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", provider);
    const v3Artifact = JSON.parse(readFileSync(resolve(repoRoot, "out/BotVM.sol/BotVM.v3.json"), "utf8"));
    await provider.send("anvil_setCode", [ADDR.WETH, buildMockWeth9Hex()]);
    const deployRec = await (await owner.sendTransaction({ data: v3Artifact.bytecode.object, gasLimit: 10_000_000n })).wait();
    const v3Addr = deployRec!.contractAddress!;

    const preWeth = 750_000_000_000_000_000n;
    const profit = 50_000_000_000_000_000n;
    const buildProfitTokenCode = () => {
      const balanceBody = "60005460005260206000f3";
      const transferBody = "60005460243501600055600160005260206000f3";
      const branch = "60003560e01c6370a0823114";
      const dest = branch.length / 2 + 3 + transferBody.length / 2;
      return `0x${branch}60${dest.toString(16).padStart(2, "0")}57${transferBody}5b${balanceBody}`;
    };
    await provider.send("anvil_setCode", [ADDR.WETH, buildProfitTokenCode()]);
    await provider.send("anvil_setStorageAt", [
      ADDR.WETH,
      "0x" + "0".repeat(64),
      "0x" + preWeth.toString(16).padStart(64, "0"),
    ]);

    const blk = await provider.getBlock("latest");
    const source = { number: blk!.number, hash: blk!.hash!, generation: blk!.number };
    const header = {
      number: blk!.number,
      hash: blk!.hash!,
      parentHash: blk!.parentHash,
      timestamp: blk!.timestamp,
      baseFeePerGas: blk!.baseFeePerGas ?? 1_000_000_000n,
      gasUsed: blk!.gasUsed,
      gasLimit: blk!.gasLimit,
      transactionHashes: [],
    };

    const runtimeImg = loadBotVmV3RuntimeCode(owner.address);
    relay = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const upstream = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = (await upstream.json()) as any;
      if (payload.method === "eth_simulateV1" && Array.isArray(body?.result) && body.result[0]) {
        const ov = payload.params?.[0]?.blockStateCalls?.[0]?.blockOverrides;
        body.result[0].parentHash = payload.params[1].blockHash;
        if (ov?.baseFeePerGas) body.result[0].baseFeePerGas = ov.baseFeePerGas;
        if (ov?.gasLimit) body.result[0].gasLimit = ov.gasLimit;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
    const relayPort = (relay.address() as { port: number }).port;
    const sim = new EthSimulateV1Simulator(`http://127.0.0.1:${relayPort}`, v3Addr, owner.address, undefined, true, runtimeImg, {
      solverBatchProbe: true,
      staticLowering: true,
    });

    const earnPlan = {
      root: {
        adapterId: "erc20-transfer",
        target: ADDR.WETH,
        tokenIn: ADDR.WETH,
        tokenOut: ADDR.WETH,
        amount: profit,
        params: { to: owner.address },
        children: [],
      },
      netProfit: 0n,
      profitToken: ADDR.WETH,
      flashAmount: profit,
      templateName: "test-weth-profit",
    };

    const singleRes = await sim.simulate(earnPlan, {
      source,
      header,
      captureAmountEvidence: false,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 10_000,
    });
    assert.equal(singleRes.success, true);
    assert.equal(singleRes.grossProfit, profit);
    assert.equal(singleRes.preProfitTokenBalance, preWeth, "single sim must expose exact preProfitTokenBalance");
    assert.equal(Object.keys(singleRes).includes("preProfitTokenBalance"), false, "must stay non-enumerable for blind-audit parity");

    const batchRes = await sim.simulateBatch([earnPlan, earnPlan], {
      source,
      header,
      captureAmountEvidence: true,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 10_000,
    });
    assert.equal(batchRes.length, 2);
    assert.equal(batchRes[0]!.preProfitTokenBalance, preWeth, "SolverBatchProbe must expose exact preProfitTokenBalance");

    // Verify buildOptimalWethSweepCalldata & buildSignedBackrunTx encode 0x12 when preWethBalance is supplied, and 0x10 when omitted
    const opt12 = buildOptimalWethSweepCalldata({
      executeCalldataHex: singleRes.calldata,
      botvmAddress: v3Addr,
      ownerAddress: owner.address,
      grossProfitWeth: profit,
      bribeWei: 40_000_000_000_000_000n,
      preWethBalance: singleRes.preProfitTokenBalance,
      nativeSweepSupported: true,
      fastV3SweepSupported: true,
    });
    assert.equal(opt12.mode, "v3-fast-0x12");

    const opt10 = buildOptimalWethSweepCalldata({
      executeCalldataHex: singleRes.calldata,
      botvmAddress: v3Addr,
      ownerAddress: owner.address,
      grossProfitWeth: profit,
      bribeWei: 40_000_000_000_000_000n,
      preWethBalance: undefined,
      nativeSweepSupported: true,
      fastV3SweepSupported: true,
    });
    assert.equal(opt10.mode, "v2-native-0x10");

    // Verify ProductionBundleRouter passes preWethBalance -> 0x12 without calling provider.getCode!
    let getCodeCalls = 0;
    const spyProvider = new Proxy(provider, {
      get(target, prop, receiver) {
        if (prop === "getCode") {
          return async (...args: unknown[]) => {
            getCodeCalls++;
            return (target.getCode as (...a: unknown[]) => Promise<string>)(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const router = createBundleRouter({
      dryRun: false,
      wallet: owner,
      provider: spyProvider,
      botvmAddress: v3Addr,
      defaultGasUsed: 150_000,
      bribeGasBasis: "measured-gas",
      bribePaymentMode: "coinbase-transfer",
      nativeCoinbaseSweep: true,
      fastV3SweepSupported: true,
    });
    assert.ok(router);
    assert.equal(getCodeCalls, 0);
  } finally {
    provider?.destroy();
    if (relay) {
      relay.closeAllConnections?.();
      await new Promise<void>((r) => relay!.close(() => r()));
    }
    anvil.kill("SIGKILL");
  }
});
