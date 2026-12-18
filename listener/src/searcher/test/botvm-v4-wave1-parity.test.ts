import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer } from "node:net";
import { performance } from "node:perf_hooks";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import "../../adapters/index.js";
import { morphoFlashAdapter } from "../../adapters/morpho-flash.js";
import { register } from "../../adapters/registry.js";
import { RuntimeAmountProgram, runtimeAmountFlowAdapter } from "../../adapters/runtime-amount-program.js";
import { PRODUCTION_INFRA_ACTION_ADAPTERS } from "../venues/production-infra-actions.js";
import { compilePlan } from "../../shared/compiler/compiler.js";
import {
  buildFastWethSweepCalldata,
  buildNativeCoinbaseSweepCalldata,
  decodeBotVmExecuteScript,
  patchProfitDeltaGuardCalldata,
  supportsBotVmNativeCoinbaseSweep,
  supportsBotVmV3FastOpcodes,
  supportsBotVmV4DynamicOpcodes,
  unwrapTopLevelProfitDeltaGuard,
} from "../../shared/coinbase-bribe.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildRawExecuteCalldata,
  loadBotVmRuntimeCode,
  loadBotVmV4RuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import {
  isBotVmV4CompactDynamicScript,
  isHop0ExactInFlashCapableProgram,
} from "../../shared/executor/botvm-v4-dynamic-compiler.js";
import {
  compressDirectScriptForV3,
  encodeEnsureAllowance,
  tryBypassMorphoViaFirstHopFlashSwap,
} from "../../shared/executor/botvm-static-lowering.js";
import {
  concatBytes,
  encodeAssertBalanceGte,
  encodeCall,
  encodeClearState,
  encodeSetField2,
} from "../../encoder.js";
import { buildSignedBackrunTx } from "../../submitter.js";
import { BackrunRouteCompilerImpl } from "../backrun/backrun-route-compiler.js";
import { VictimOverlayEvaluator } from "../backrun/victim-evaluator.js";
import type { BackrunEvaluatedWave } from "../backrun/types.js";
import { PRODUCTION_EXECUTION_SETTINGS } from "../production-startup-package.mjs";
import { directRevertedRuntimeHop, supportsHopDiagnostics } from "../simulator/direct-revert-hop.js";
import { EthSimulateV1Simulator, executionSimulationOptions } from "../simulator/eth-simulate-v1.js";
import { runFinalSimWithLowering } from "../simulator/final-sim-lowering.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as familyCatalog } from "../venues/production-family-composition.js";
import { issueSelectorCurrentSourceRoutes } from "../venues/selector-source-issued-route.js";
import { buildFamilyRuntimeAmountLeg } from "../venues/adapter-family-runtime.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
const SOLVER_BATCH_PROBE_SELECTOR = "0xba7c1000";
const SOLVER_PARAMETRIC_PROBE_SELECTOR = "0xba7c2000";
import type { ResolvedPlan } from "../solver/solver.js";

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
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Timed out waiting for local Anvil instance");
}

/**
 * Minimal ERC-20 + WETH9 mock runtime supporting:
 *   deposit() payable, withdraw(uint256), balanceOf(address), transfer(address,uint256),
 *   approve(address,uint256), allowance(address,address), transferFrom(address,address,uint256),
 *   and mint(address,uint256) (0x40c10f19) for test setup.
 */
function buildMockErc20Hex(): string {
  const sol = [
    // selector = shr(224, calldataload(0))
    "361561001c575f3560e01c",
    // balanceOf(address) 0x70a08231 -> slot = keccak256(addr . 0)
    "806370a082311461002557",
    // transfer(address,uint256) 0xa9059cbb
    "8063a9059cbb1461003d57",
    // approve(address,uint256) 0x095ea7b3
    "8063095ea7b31461008557",
    // allowance(address,address) 0xdd62ed3e
    "8063dd62ed3e146100ad57",
    // transferFrom(address,address,uint256) 0x23b872dd
    "806323b872dd146100d557",
    // mint(address,uint256) 0x40c10f19
    "806340c10f191461013b57",
    // deposit() 0xd0e30db0
    "8063d0e30db01461001c57",
    "5f5ffd",
    // JUMPDEST 0x001c: receive/deposit -> bal[caller] += callvalue; stop
    "5b335f525f60205260405f2080543401905500", // Wait: verify jumpdest offsets via EvmBuilder below!
  ];
  void sol;
  // Assemble exact offset-safe ERC20 runtime via label table
  const code: number[] = [];
  const labels = new Map<string, number>();
  const fixups: Array<{ pos: number; label: string }> = [];
  const emit = (...bs: number[]) => code.push(...bs);
  const push1 = (v: number) => emit(0x60, v & 0xff);
  const push4 = (v: number) => emit(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const jmpTo = (lbl: string, cond: boolean) => {
    emit(0x61, 0, 0);
    fixups.push({ pos: code.length - 2, label: lbl });
    emit(cond ? 0x57 : 0x56);
  };
  const mark = (lbl: string) => {
    labels.set(lbl, code.length);
    emit(0x5b);
  };
  // balSlot(addr on stack) -> pushes keccak256(addr, 0)
  const balSlotTop = () => {
    emit(0x5f, 0x52); // mstore(0, addr)
    push1(0x00); push1(0x20); emit(0x52); // mstore(0x20, 0)
    push1(0x40); emit(0x5f, 0x20); // keccak256(0, 0x40)
  };
  // allowSlot(owner, spender) -> stack top is owner, next is spender
  const allowSlot = () => {
    emit(0x5f, 0x52); // mstore(0, owner)
    push1(0x01); push1(0x20); emit(0x52); // mstore(0x20, 1)
    push1(0x40); emit(0x5f, 0x20); // h1 = keccak(owner, 1)
    push1(0x20); emit(0x52); // mstore(0x20, h1)
    emit(0x5f, 0x52); // mstore(0, spender)
    push1(0x40); emit(0x5f, 0x20);
  };

  emit(0x36, 0x15); jmpTo("deposit", true);
  emit(0x5f, 0x35); push1(224); emit(0x1c); // sel
  emit(0x80); push4(0x70a08231); emit(0x14); jmpTo("balanceOf", true);
  emit(0x80); push4(0xa9059cbb); emit(0x14); jmpTo("transfer", true);
  emit(0x80); push4(0x095ea7b3); emit(0x14); jmpTo("approve", true);
  emit(0x80); push4(0xdd62ed3e); emit(0x14); jmpTo("allowance", true);
  emit(0x80); push4(0x23b872dd); emit(0x14); jmpTo("transferFrom", true);
  emit(0x80); push4(0x40c10f19); emit(0x14); jmpTo("mint", true);
  emit(0x80); push4(0xd0e30db0); emit(0x14); jmpTo("depositPop", true);
  emit(0x5f, 0x5f, 0xfd);

  mark("depositPop");
  emit(0x50);
  mark("deposit");
  emit(0x33); balSlotTop(); emit(0x80, 0x54, 0x34, 0x01, 0x90, 0x55, 0x00);

  mark("balanceOf");
  emit(0x50); push1(0x04); emit(0x35); balSlotTop(); emit(0x54, 0x5f, 0x52); push1(0x20); emit(0x5f, 0xf3);

  mark("mint");
  emit(0x50); push1(0x04); emit(0x35); balSlotTop(); emit(0x80, 0x54); push1(0x24); emit(0x35, 0x01, 0x90, 0x55);
  push1(0x01); emit(0x5f, 0x52); push1(0x20); emit(0x5f, 0xf3);

  mark("transfer");
  emit(0x50);
  push1(0x24); emit(0x35); // [amt]
  emit(0x33); balSlotTop(); // [amt, fromSlot]
  emit(0x80, 0x54); // [amt, fromSlot, fromBal]
  emit(0x82, 0x81, 0x10); jmpTo("rev", true); // fromBal < amt
  emit(0x82, 0x90, 0x03, 0x90, 0x55); // sstore(fromSlot, fromBal - amt) -> [amt]
  push1(0x04); emit(0x35); balSlotTop(); // [amt, toSlot]
  emit(0x80, 0x54, 0x91, 0x90, 0x91, 0x01, 0x90, 0x55);
  push1(0x01); emit(0x5f, 0x52); push1(0x20); emit(0x5f, 0xf3);

  mark("approve");
  emit(0x50);
  push1(0x04); emit(0x35); // [spender]
  emit(0x33); // [spender, owner]
  allowSlot(); // [slot]
  push1(0x24); emit(0x35, 0x90, 0x55);
  push1(0x01); emit(0x5f, 0x52); push1(0x20); emit(0x5f, 0xf3);

  mark("allowance");
  emit(0x50);
  push1(0x24); emit(0x35); // [spender]
  push1(0x04); emit(0x35); // [spender, owner]
  allowSlot(); emit(0x54, 0x5f, 0x52); push1(0x20); emit(0x5f, 0xf3);

  mark("transferFrom");
  emit(0x50);
  push1(0x44); emit(0x35); // [amt]
  emit(0x33); push1(0x04); emit(0x35); allowSlot(); // [amt, allowSlot]
  emit(0x80, 0x54); // [amt, allowSlot, curAllow]
  emit(0x80, 0x19); jmpTo("checkAllow", true); // if curAllow != MaxUint256 -> checkAllow
  emit(0x50, 0x50); jmpTo("doTf", false);
  mark("checkAllow");
  emit(0x82, 0x81, 0x10); jmpTo("rev", true); // curAllow < amt
  emit(0x82, 0x90, 0x03, 0x90, 0x55); // sstore(allowSlot, curAllow - amt)
  mark("doTf"); // [amt]
  push1(0x04); emit(0x35); balSlotTop(); // [amt, fromSlot]
  emit(0x80, 0x54);
  emit(0x82, 0x81, 0x10); jmpTo("rev", true);
  emit(0x82, 0x90, 0x03, 0x90, 0x55);
  push1(0x24); emit(0x35); balSlotTop();
  emit(0x80, 0x54, 0x91, 0x90, 0x91, 0x01, 0x90, 0x55);
  push1(0x01); emit(0x5f, 0x52); push1(0x20); emit(0x5f, 0xf3);

  mark("rev");
  emit(0x5f, 0x5f, 0xfd);

  for (const f of fixups) {
    const dest = labels.get(f.label);
    assert(dest !== undefined, `missing label ${f.label}`);
    code[f.pos] = (dest >>> 8) & 0xff;
    code[f.pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(code).toString("hex");
}

/**
 * Mock Morpho Blue flashLoan(address token, uint256 assets, bytes data) (0xe0232b42):
 *   1. token.transfer(caller, assets)
 *   2. caller.onMorphoFlashLoan(assets, data) (0x31f57072)
 *   3. token.transferFrom(caller, address(this), assets)
 */
function buildMockMorphoHex(): string {
  const code: number[] = [];
  const emit = (...bs: number[]) => code.push(...bs);
  const push1 = (v: number) => emit(0x60, v & 0xff);
  const push4 = (v: number) => emit(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  // Step 1: token (@4).transfer(caller, assets (@36))
  push4(0xa9059cbb); push1(224); emit(0x1b, 0x5f, 0x52);
  emit(0x33); push1(0x04); emit(0x52);
  push1(0x24); emit(0x35); push1(0x24); emit(0x52);
  push1(0x20); emit(0x5f); push1(0x44); emit(0x5f, 0x5f); push1(0x04); emit(0x35, 0x5a, 0xf1);
  emit(0x15); push1(0, ); // placeholder
  // Use simple Solidity-ABI layout in memory:
  code.length = 0;
  const labels = new Map<string, number>();
  const fixups: Array<{ pos: number; label: string }> = [];
  const jmpTo = (lbl: string, cond: boolean) => {
    emit(0x61, 0, 0);
    fixups.push({ pos: code.length - 2, label: lbl });
    emit(cond ? 0x57 : 0x56);
  };
  const mark = (lbl: string) => {
    labels.set(lbl, code.length);
    emit(0x5b);
  };

  // 1. token.transfer(caller, assets)
  push4(0xa9059cbb); push1(224); emit(0x1b, 0x5f, 0x52);
  emit(0x33); push1(0x04); emit(0x52);
  push1(0x24); emit(0x35); push1(0x24); emit(0x52);
  push1(0x20); emit(0x5f); push1(0x44); emit(0x5f, 0x5f); push1(0x04); emit(0x35, 0x5a, 0xf1);
  emit(0x15); jmpTo("rev", true);

  // 2. caller.onMorphoFlashLoan(uint256 assets, bytes data)
  // calldata layout of flashLoan(token @4, assets @36, offset=0x60 @68, len @100, data @132)
  push4(0x31f57072); push1(224); emit(0x1b); push1(0x80); emit(0x52);
  push1(0x24); emit(0x35); push1(0x84); emit(0x52); // assets
  push1(0x40); push1(0xa4); emit(0x52);             // offset = 64
  push1(0x64); emit(0x35);                          // [dataLen]
  emit(0x80); push1(0xc4); emit(0x52);              // store dataLen @0xc4
  // calldatacopy(0xe4, 0x84, dataLen)
  emit(0x80); push1(0x84); push1(0xe4); emit(0x37);
  // total argSize = 0x64 + ((dataLen + 31) & ~31)
  push1(31); emit(0x01); push1(31); emit(0x19, 0x16); push1(0x64); emit(0x01); // [argSize]
  emit(0x5f, 0x5f, 0x91); push1(0x80); emit(0x5f, 0x33, 0x5a, 0xf1);
  emit(0x15); jmpTo("rev", true);

  // 3. token.transferFrom(caller, address(this), assets)
  push4(0x23b872dd); push1(224); emit(0x1b, 0x5f, 0x52);
  emit(0x33); push1(0x04); emit(0x52);
  emit(0x30); push1(0x24); emit(0x52);
  push1(0x24); emit(0x35); push1(0x44); emit(0x52);
  push1(0x20); emit(0x5f); push1(0x64); emit(0x5f, 0x5f); push1(0x04); emit(0x35, 0x5a, 0xf1);
  emit(0x15); jmpTo("rev", true);
  emit(0x00);

  mark("rev");
  emit(0x5f, 0x5f, 0xfd);
  for (const f of fixups) {
    const dest = labels.get(f.label)!;
    code[f.pos] = (dest >>> 8) & 0xff;
    code[f.pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(code).toString("hex");
}

/**
 * Mock Push-Swap Pool (Prio-style `swap(address tokenIn, uint256 amountIn, address tokenOut, address recipient) returns (uint256)` 0x5a837efd):
 *   Verifies actual `tokenIn.balanceOf(address(this)) >= slot[1] + amountIn` (enforces real tokenIn push receipt!),
 *   computes `out = (amountIn * sload(0)) / 1_000_000`, updates `slot[1]`, transfers `out` of `tokenOut` to `recipient`,
 *   and returns `out` (32 bytes).
 */
function buildMockPrioPoolHex(): string {
  const code: number[] = [];
  const labels = new Map<string, number>();
  const fixups: Array<{ pos: number; label: string }> = [];
  const emit = (...bs: number[]) => code.push(...bs);
  const push1 = (v: number) => emit(0x60, v & 0xff);
  const push3 = (v: number) => emit(0x62, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const push4 = (v: number) => emit(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const jmpTo = (lbl: string, cond: boolean) => {
    emit(0x61, 0, 0);
    fixups.push({ pos: code.length - 2, label: lbl });
    emit(cond ? 0x57 : 0x56);
  };
  const mark = (lbl: string) => {
    labels.set(lbl, code.length);
    emit(0x5b);
  };

  // Check tokenIn(@4).balanceOf(this) >= sload(1) + amountIn(@36)
  push4(0x70a08231); push1(224); emit(0x1b, 0x5f, 0x52);
  emit(0x30); push1(0x04); emit(0x52);
  push1(0x20); emit(0x5f); push1(0x24); emit(0x5f); push1(0x04); emit(0x35, 0x5a, 0xfa);
  emit(0x15); jmpTo("rev", true);
  emit(0x5f, 0x51); // [curBal]
  push1(0x01); emit(0x54); push1(0x24); emit(0x35, 0x01); // [curBal, tracked + amountIn]
  emit(0x81, 0x10); jmpTo("rev", true); // curBal < tracked + amountIn -> revert!
  push1(0x01); emit(0x55); // sload(1) = curBal

  // effRate = sload(0) - (amountIn(@36) * sload(2)) / 1000 (when slot[2] == 0, effRate == sload(0))
  push1(0x02); emit(0x54); push1(0x24); emit(0x35, 0x02); // [amountIn * sload(2)]
  emit(0x61, 0x03, 0xe8, 0x90, 0x04); // [slip = (amountIn * sload(2)) / 1000]
  emit(0x5f, 0x54); // [sload(0), slip]
  emit(0x81, 0x81, 0x11); jmpTo("rateOk", true); // sload(0) > slip -> rateOk
  jmpTo("rev", false);
  mark("rateOk");
  emit(0x03); // [effRate = sload(0) - slip]
  // outAmt = (amountIn(@36) * effRate) / 1_000_000
  push1(0x24); emit(0x35, 0x02); // [amountIn * effRate]
  push3(1_000_000); emit(0x90, 0x04); // [outAmt]
  emit(0x80, 0x15); jmpTo("rev", true);
  emit(0x80); push1(0x60); emit(0x52); // mem[0x60] = outAmt

  // tokenOut(@68).transfer(recipient(@100), outAmt)
  push4(0xa9059cbb); push1(224); emit(0x1b, 0x5f, 0x52);
  push1(0x64); emit(0x35); push1(0x04); emit(0x52);
  push1(0x24); emit(0x52);
  push1(0x20); emit(0x5f); push1(0x44); emit(0x5f, 0x5f); push1(0x44); emit(0x35, 0x5a, 0xf1);
  emit(0x15); jmpTo("rev", true);

  push1(0x20); push1(0x60); emit(0xf3);
  mark("rev");
  emit(0x5f, 0x5f, 0xfd);
  for (const f of fixups) {
    const dest = labels.get(f.label)!;
    code[f.pos] = (dest >>> 8) & 0xff;
    code[f.pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(code).toString("hex");
}

/**
 * Mock UniV3 Pool `swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes data) returns (int256 amount0, int256 amount1)` (0x128acb08):
 *   Storage: slot 0 = token0 (paid out when zeroForOne=false), slot 1 = token1 (paid in when zeroForOne=false), slot 2 = rateNum (scaled by 1_000_000).
 *   1. Requires amountSpecified > 0 (`zeroForOne == false` exact-in token1 -> token0)
 *   2. Computes `out0 = (amountSpecified * sload(2)) / 1_000_000`
 *   3. Snapshots `preIn = token1.balanceOf(this)`
 *   4. Transfers `out0` of `token0` to `recipient` (@4) FIRST (output-first flash-swap!)
 *   5. Calls `caller.uniswapV3SwapCallback(-int256(out0), int256(amountSpecified), data)` (0xfa461e33)
 *   6. Verifies `token1.balanceOf(this) >= preIn + amountSpecified`!
 *   7. Returns `(-int256(out0), int256(amountSpecified))` (64 bytes).
 */
function buildMockUniV3PoolHex(): string {
  const code: number[] = [];
  const labels = new Map<string, number>();
  const fixups: Array<{ pos: number; label: string }> = [];
  const emit = (...bs: number[]) => code.push(...bs);
  const push1 = (v: number) => emit(0x60, v & 0xff);
  const push3 = (v: number) => emit(0x62, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const push4 = (v: number) => emit(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const jmpTo = (lbl: string, cond: boolean) => {
    emit(0x61, 0, 0);
    fixups.push({ pos: code.length - 2, label: lbl });
    emit(cond ? 0x57 : 0x56);
  };
  const mark = (lbl: string) => {
    labels.set(lbl, code.length);
    emit(0x5b);
  };

  // amtIn = calldataload(0x44) (@68)
  push1(0x44); emit(0x35);
  emit(0x80, 0x15); jmpTo("rev", true); // amtIn == 0 -> rev
  // out0 = (amtIn * sload(2)) / 1_000_000
  push3(1_000_000); push1(0x02); emit(0x54); push1(0x44); emit(0x35, 0x02, 0x04); // [amtIn, out0]
  emit(0x80, 0x15); jmpTo("rev", true);

  // preIn = token1(sload(1)).balanceOf(this)
  push4(0x70a08231); push1(224); emit(0x1b, 0x5f, 0x52);
  emit(0x30); push1(0x04); emit(0x52);
  push1(0x20); emit(0x5f); push1(0x24); emit(0x5f); push1(0x01); emit(0x54, 0x5a, 0xfa);
  emit(0x15); jmpTo("rev", true);
  emit(0x5f, 0x51); // [amtIn, out0, preIn]

  // token0(sload(0)).transfer(recipient(@4), out0)
  push4(0xa9059cbb); push1(224); emit(0x1b, 0x5f, 0x52);
  push1(0x04); emit(0x35); push1(0x04); emit(0x52);
  emit(0x81); push1(0x24); emit(0x52);
  push1(0x20); emit(0x5f); push1(0x44); emit(0x5f, 0x5f, 0x5f, 0x54, 0x5a, 0xf1);
  emit(0x15); jmpTo("rev", true);

  // Build uniswapV3SwapCallback(int256 -out0, int256 amtIn, bytes data) at mem[0x80..]
  // In swap(recipient @4, zfo @36, amt @68, limit @100, offset=0xa0 @132, dataLen @164 (0xa4), data @196 (0xc4))
  push4(0xfa461e33); push1(224); emit(0x1b); push1(0x80); emit(0x52);
  emit(0x81, 0x5f, 0x03); push1(0x84); emit(0x52); // -out0 @0x84
  emit(0x82); push1(0xa4); emit(0x52);             // +amtIn @0xa4
  push1(0x60); push1(0xc4); emit(0x52);            // bytes offset = 96 @0xc4
  push1(0xa4); emit(0x35);                         // [amtIn, out0, preIn, dataLen]
  emit(0x80); push1(0xe4); emit(0x52);             // dataLen @0xe4
  emit(0x80); push1(0xc4); emit(0x61, 0x01, 0x04, 0x37); // calldatacopy(0x0104, 0xc4, dataLen)
  push1(31); emit(0x01); push1(31); emit(0x19, 0x16); push1(0x84); emit(0x01); // argSize = 0x84 + paddedLen
  emit(0x5f, 0x5f, 0x91); push1(0x80); emit(0x5f, 0x33, 0x5a, 0xf1);
  emit(0x15); jmpTo("rev", true);

  // Verify token1.balanceOf(this) >= preIn + amtIn
  push4(0x70a08231); push1(224); emit(0x1b, 0x5f, 0x52);
  emit(0x30); push1(0x04); emit(0x52);
  push1(0x20); emit(0x5f); push1(0x24); emit(0x5f); push1(0x01); emit(0x54, 0x5a, 0xfa);
  emit(0x15); jmpTo("rev", true);
  emit(0x5f, 0x51); // [amtIn, out0, preIn, postIn]
  emit(0x81, 0x84, 0x01); // [amtIn, out0, preIn, postIn, preIn + amtIn]
  emit(0x90, 0x10); jmpTo("rev", true); // postIn < preIn + amtIn -> rev!

  // Return (-out0, amtIn)
  emit(0x50); // [amtIn, out0]
  emit(0x5f, 0x03, 0x5f, 0x52); // mem[0] = -out0
  push1(0x20); emit(0x52);      // mem[0x20] = amtIn
  push1(0x40); emit(0x5f, 0xf3);

  mark("rev");
  emit(0x5f, 0x5f, 0xfd);
  for (const f of fixups) {
    const dest = labels.get(f.label)!;
    code[f.pos] = (dest >>> 8) & 0xff;
    code[f.pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(code).toString("hex");
}

function buildFamilyStylePrioProgram(tokenIn: string, tokenOut: string, pool: string, executor: string): string {
  const erc20 = new ethers.Interface([
    "function balanceOf(address) view returns (uint256)",
    "function transfer(address,uint256) returns (bool)",
  ]);
  const prio = new ethers.Interface([
    "function swap(address tokenIn, uint256 amountIn, address tokenOut, address recipient) returns (uint256)",
  ]);
  const balData = erc20.encodeFunctionData("balanceOf", [executor]);
  const p = new RuntimeAmountProgram()
    .constant(14, 0n)
    .constant(15, 1n)
    .math("sub", 1, 0, 15)
    .call(tokenOut, balData, { static: true })
    .load(1, 0)
    .call(tokenIn, erc20.encodeFunctionData("transfer", [pool, 0n]), { patches: [{ offset: 36, reg: 0 }] })
    .call(pool, prio.encodeFunctionData("swap", [tokenIn, 0n, tokenOut, executor]), {
      patches: [{ offset: 36, reg: 0 }],
    })
    .load(2, 0)
    .math("sub", 3, 2, 15)
    .call(tokenOut, balData, { static: true })
    .load(3, 0)
    .math("sub", 4, 3, 1)
    .math("sub", 1, 4, 15)
    .equal(4, 2);
  return ethers.hexlify(p.bytes());
}

function buildFamilyStyleUniV3Program(tokenIn: string, pool: string, executor: string): string {
  const erc20 = new ethers.Interface(["function transfer(address,uint256) returns (bool)"]);
  const univ3 = new ethers.Interface([
    "function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes data) returns (int256 amount0, int256 amount1)",
  ]);
  const maxSqrtMinus1 = 1461446703485210103287273052203988822378723970341n;
  const inner = new RuntimeAmountProgram()
    .constant(14, 0n)
    .constant(15, 1n)
    .calldata(1, 0)
    .constant(2, 224n)
    .math("shr", 1, 1, 2)
    .constant(2, 0xfa461e33n)
    .equal(1, 2)
    .constant(1, 0n) // seeded parent capital @ innerOffset 34 + 34 + 2 + 5 + 34 + 2 + 2 = patched dynamically
    .calldata(2, 36) // amount1Delta = positive debt
    .math("sub", 3, 2, 15)
    .math("sub", 3, 1, 2)
    .calldata(1, 4) // amount0Delta = negative output
    .constant(3, ethers.MaxUint256)
    .math("sub", 1, 3, 1)
    .math("add", 1, 1, 15)
    .math("sub", 3, 1, 15)
    .call(tokenIn, erc20.encodeFunctionData("transfer", [pool, 0n]), { patches: [{ offset: 36, reg: 2 }] });

  const innerBytes = inner.bytes();
  // Find offset of `.constant(1, 0n)` inside innerBytes: after CONST(r14), CONST(r15), CD(r1,0), CONST(r2,224), MATH(shr), CONST(r2,sel), EQ(1,2)
  const seedValueInInner = 1 + 34 + 34 + 5 + 34 + 5 + 34 + 3 + 2;
  const cbScript = concatBytes(
    Uint8Array.of(0x0e),
    new Uint8Array(32),
    Uint8Array.of((innerBytes.length >>> 16) & 0xff, (innerBytes.length >>> 8) & 0xff, innerBytes.length & 0xff),
    innerBytes,
  );
  const swapData = univ3.encodeFunctionData("swap", [executor, false, 0n, maxSqrtMinus1, cbScript]);
  const outer = new RuntimeAmountProgram()
    .constant(14, 0n)
    .constant(15, 1n)
    .math("sub", 1, 0, 15)
    .constant(1, (1n << 255n) - 1n)
    .math("sub", 2, 1, 0)
    .call(pool, swapData, {
      callback: { incomingOffset: 132, outgoingOffset: 196 },
      patches: [
        { offset: 68, reg: 0 },
        { offset: 196 + 1, reg: 0 },
        { offset: 196 + 36 + seedValueInInner, reg: 0 },
      ],
    })
    .load(1, 32)
    .load(2, 0)
    .math("sub", 3, 0, 1)
    .constant(1, 1n << 255n)
    .math("sub", 3, 2, 1);
  return ethers.hexlify(outer.bytes());
}

const selector128Definition = normalizeSelectorNativeExecutionDefinition(
  JSON.parse(
    readFileSync(
      new URL("../venues/selector-native/selector-128acb08-family/selector-128acb08.json", import.meta.url),
      "utf8",
    ),
  ),
);
const selector5a8Definition = normalizeSelectorNativeExecutionDefinition(
  JSON.parse(
    readFileSync(
      new URL("../venues/selector-native/selector-5a837efd-family/selector-5a837efd.json", import.meta.url),
      "utf8",
    ),
  ),
);

async function compileRealProductionFamilyLeg(input: {
  readonly selector: "0x128acb08" | "0x5a837efd";
  readonly poolAddress: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly executor: string;
  readonly origin: string;
  readonly token0?: string;
  readonly token1?: string;
  readonly quoteToken?: string;
  readonly rpcRead?: (to: string, data: string) => Promise<string>;
  readonly rpcReadCode?: (addr: string) => Promise<string>;
}) {
  const def = input.selector === "0x128acb08" ? selector128Definition : selector5a8Definition;
  const src = { number: 26654541, generation: 1, hash: "0x" + "11".repeat(32) };
  const wordAddr = (a: string) => "0x" + "00".repeat(12) + a.toLowerCase().replace(/^0x/, "");
  const issued = await issueSelectorCurrentSourceRoutes({
    catalog: familyCatalog,
    definition: def,
    edge: {
      chainId: 1 as const,
      selector: input.selector,
      poolAddress: input.poolAddress.toLowerCase(),
      tokenIn: input.tokenIn.toLowerCase(),
      tokenOut: input.tokenOut.toLowerCase(),
    },
    source: src,
    executor: input.executor.toLowerCase(),
    transactionOrigin: input.origin.toLowerCase(),
    read:
      input.rpcRead ??
      (async (_to, data) => {
        const sel = data.slice(0, 10).toLowerCase();
        if (sel === "0x0dfe1681") return wordAddr(input.token0!);
        if (sel === "0xd21220a7") return wordAddr(input.token1!);
        if (sel === "0x78892cea") return wordAddr(input.quoteToken!);
        return "0x" + "00".repeat(32);
      }),
    readCode: input.rpcReadCode ?? (async () => "0x6001"),
  });
  assert(issued.alternatives.length >= 1, `expected issued route for ${input.selector}: ${issued.issues.join("; ")}`);
  const rt = createStrictCentralAdapterRuntime({
    executor: input.executor.toLowerCase(),
    transactionOrigin: input.origin.toLowerCase(),
    provider: {
      call: async () => { throw new Error("no unexpected rpc"); },
      getCode: async () => { throw new Error("no unexpected rpc"); },
      getStorage: async () => { throw new Error("no unexpected rpc"); },
    },
    generationFence: { assertCurrent() {} },
  });
  const compiledLegs = issued.alternatives
    .map((alt) => {
      const handle = alt.instance.routeHandles.find((h) => h.routeKey === alt.routeKey)!;
      return buildFamilyRuntimeAmountLeg({
        family: familyCatalog.forFamily(alt.instance.familyId),
        route: handle,
        source: src,
        runtime: rt,
        executor: input.executor.toLowerCase(),
        runtimeEvidence: [],
        actionOwnership: familyCatalog,
      });
    })
    .filter((l): l is NonNullable<typeof l> => Boolean(l?.program));
  const leg =
    compiledLegs.find((l) => l.program.toLowerCase().includes("fa461e33")) ??
    compiledLegs[0];
  assert(leg?.program, `expected compiled FamilyRuntimeAmountLeg for ${input.selector}`);
  assert.equal(leg.inputMode, "maximum", `real Family ${input.selector} leg must have inputMode='maximum'`);
  return leg;
}

test("BotVM v4 Hard Gates 1..4: CREATE parity, Wave1 <= OriginalWave2 Gas, 4-Tier Cycle Rotation, M0..M4 Anti-Cheat + 2-wei Dust + 0x15 Non-WETH Floor, 0 Wave2, 1-RTT BatchProbe & <1ms Compile", async () => {
  register({
    ...morphoFlashAdapter,
    descriptor: {
      adapterId: "morpho-flash",
      lineage: "erc20-infra",
      edgeKind: null,
      action: "guard",
      canSendValue: false,
      leavesStandingPositionDefault: false,
    },
  });
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil: ChildProcess = spawn("anvil", ["--port", String(port), "--hardfork", "cancun", "--gas-limit", "36000000", "--silent"], {
    stdio: "ignore",
  });
  let relay: HttpServer | undefined;

  try {
    await waitForAnvil(url);
    const provider = new ethers.JsonRpcProvider(url, undefined, { staticNetwork: true, batchMaxCount: 1 });
    const owner = new ethers.Wallet(
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
      provider,
    );

    // ──────────────────────────────────────────────────────────────────────────
    // GATE 3c: EIP-170 Headroom & Real CREATE Deployment Byte-for-Byte Parity
    // ──────────────────────────────────────────────────────────────────────────
    const v4Artifact = JSON.parse(readFileSync(resolve(repoRoot, "out/BotVM.sol/BotVM.v4.json"), "utf8"));
    const deployTx = await owner.sendTransaction({ data: v4Artifact.bytecode.object, gasLimit: 10_000_000n });
    const deployRec = await deployTx.wait();
    assert.equal(deployRec!.status, 1, "BotVM v4 CREATE deployment must succeed");
    const v4Addr = deployRec!.contractAddress!;
    const deployedCode = (await provider.getCode(v4Addr)).toLowerCase();
    const runtimeByteLen = (deployedCode.length - 2) / 2;

    assert.ok(runtimeByteLen <= 24_000, `Gate-EIP170: runtimeBytes=${runtimeByteLen} must be <= 24,000B`);
    const expectedV4 = loadBotVmV4RuntimeCode(owner.address);
    assert.equal(deployedCode, expectedV4.code, "CREATE runtime must match loadBotVmV4RuntimeCode byte-for-byte");
    assert.equal(loadBotVmRuntimeCode(owner.address).code, expectedV4.code, "Promoted BotVM.json must match BotVM v4");
    assert.equal(supportsBotVmV4DynamicOpcodes(deployedCode), true);
    assert.equal(supportsBotVmV3FastOpcodes(deployedCode), true);
    assert.equal(supportsBotVmNativeCoinbaseSweep(deployedCode), true);
    assert.equal(supportsHopDiagnostics(deployedCode), true);
    const ownerWord = await provider.call({ to: v4Addr, data: "0x8da5cb5b" });
    assert.equal(ethers.getAddress("0x" + ownerWord.slice(26)), owner.address);

    // Install mock tokens, Morpho, Prio pool, and 2 UniV3 pools (3-hop 26654541 topology!)
    const WBTC = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599";
    const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
    const MID = "0x72dfb2e44f59c5ad2bafe84314e5b99a7cd5075e";
    const MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
    const PRIO_POOL = "0x000000000000000000000000000000000000b101"; // WBTC -> USDC
    const UNIV3_1 = "0x000000000000000000000000000000000000b201";   // USDC (token1) -> MID (token0)
    const UNIV3_2 = "0x000000000000000000000000000000000000b202";   // MID (token1) -> WBTC (token0)

    const erc20Code = buildMockErc20Hex();
    for (const tok of [ADDR.WETH, WBTC, USDC, MID]) {
      await provider.send("anvil_setCode", [tok, erc20Code]);
    }
    await provider.send("anvil_setCode", [MORPHO, buildMockMorphoHex()]);
    await provider.send("anvil_setCode", [PRIO_POOL, buildMockPrioPoolHex()]);
    await provider.send("anvil_setCode", [UNIV3_1, buildMockUniV3PoolHex()]);
    await provider.send("anvil_setCode", [UNIV3_2, buildMockUniV3PoolHex()]);

    const mintIface = new ethers.Interface([
      "function mint(address,uint256) returns (bool)",
      "function balanceOf(address) view returns (uint256)",
      "function transfer(address,uint256) returns (bool)",
    ]);
    const mint = async (tok: string, to: string, amt: bigint) => {
      const nonce = Number(await provider.send("eth_getTransactionCount", [owner.address, "latest"]));
      const tx = await owner.sendTransaction({ to: tok, data: mintIface.encodeFunctionData("mint", [to, amt]), nonce });
      await tx.wait();
    };
    const readBal = async (tok: string, who: string) =>
      BigInt(await provider.call({ to: tok, data: mintIface.encodeFunctionData("balanceOf", [who]) }));

    await mint(WBTC, MORPHO, 50_000_000_000n);
    await mint(USDC, MORPHO, 50_000_000_000_000n);
    await mint(USDC, PRIO_POOL, 50_000_000_000_000n);
    await mint(MID, UNIV3_1, 50_000_000_000n);
    await mint(WBTC, UNIV3_2, 50_000_000_000n);

    // Configure pool rates:
    // WBTC in = 1,000,000 -> Prio gives 1,020,000 USDC -> UniV3_1 gives 1,000,000 MID -> UniV3_2 gives 1,005,000 WBTC (+5,000 profit!)
    // Rotated USDC in = 1,000,000 -> UniV3_1 gives 980,392 MID -> UniV3_2 gives 985,293 WBTC -> Prio gives 1,004,998 USDC (+4,998 USDC profit!)
    const setSlot = async (addr: string, slot: number, val: bigint | string) => {
      const word = typeof val === "string" ? ethers.zeroPadValue(val, 32) : ethers.toBeHex(val, 32);
      await provider.send("anvil_setStorageAt", [addr, ethers.toBeHex(slot, 32), word]);
    };
    await setSlot(UNIV3_1, 0, MID);
    await setSlot(UNIV3_1, 1, USDC);
    await setSlot(UNIV3_1, 2, 980_393n);
    await setSlot(UNIV3_2, 0, WBTC);
    await setSlot(UNIV3_2, 1, MID);
    await setSlot(UNIV3_2, 2, 1_005_000n);
    await setSlot(PRIO_POOL, 0, 1_020_000n);

    // Compile REAL production Family legs (`selector-128acb08` & `selector-5a837efd`, all carrying `inputMode: "maximum"`)!
    // Note canonical UniV3 token0 < token1 ordering on UNIV3_1 (MID 0x72df.. < USDC 0xa0b8..) & UNIV3_2 (WBTC 0x2260.. < MID 0x72df..).
    const realLegPrio = await compileRealProductionFamilyLeg({
      selector: "0x5a837efd",
      poolAddress: PRIO_POOL,
      tokenIn: WBTC,
      tokenOut: USDC,
      executor: v4Addr,
      origin: owner.address,
      quoteToken: USDC,
    });
    const realLegV3_1 = await compileRealProductionFamilyLeg({
      selector: "0x128acb08",
      poolAddress: UNIV3_1,
      tokenIn: USDC,
      tokenOut: MID,
      executor: v4Addr,
      origin: owner.address,
      token0: MID,
      token1: USDC,
    });
    const realLegV3_2 = await compileRealProductionFamilyLeg({
      selector: "0x128acb08",
      poolAddress: UNIV3_2,
      tokenIn: MID,
      tokenOut: WBTC,
      executor: v4Addr,
      origin: owner.address,
      token0: WBTC,
      token1: MID,
    });
    const progPrio = realLegPrio.program;
    const progV3_1 = realLegV3_1.program;
    const progV3_2 = realLegV3_2.program;

    assert.equal(isHop0ExactInFlashCapableProgram(progPrio, v4Addr, realLegPrio.inputMode), false, "Push-first Prio is NOT Hop-0 flash capable");
    assert.equal(isHop0ExactInFlashCapableProgram(progV3_1, v4Addr, realLegV3_1.inputMode), true, "Real Family maximum UniV3_1 MUST be Hop-0 flash capable");
    assert.equal(isHop0ExactInFlashCapableProgram(progV3_2, v4Addr, realLegV3_2.inputMode), true, "Real Family maximum UniV3_2 MUST be Hop-0 flash capable");

    // ──────────────────────────────────────────────────────────────────────────
    // GATE 1a: 4-Tier Shared Flash-First Cycle Rotation Verification
    // ──────────────────────────────────────────────────────────────────────────
    const ePrio = "edge:prio:wbtc-usdc";
    const eV3_1 = "edge:v3:usdc-mid";
    const eV3_2 = "edge:v3:mid-wbtc";
    const edgeMap = new Map<string, any>([
      [ePrio, { edgeId: ePrio, target: PRIO_POOL, tokenIn: WBTC, tokenOut: USDC, adapterId: "prio", slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false, instanceKey: PRIO_POOL, resources: [PRIO_POOL], tokenEdge: { target: PRIO_POOL, tokenIn: WBTC, tokenOut: USDC, adapterId: "prio", slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false } }],
      [eV3_1, { edgeId: eV3_1, target: UNIV3_1, tokenIn: USDC, tokenOut: MID, adapterId: "univ3", slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false, instanceKey: UNIV3_1, resources: [UNIV3_1], tokenEdge: { target: UNIV3_1, tokenIn: USDC, tokenOut: MID, adapterId: "univ3", slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false } }],
      [eV3_2, { edgeId: eV3_2, target: UNIV3_2, tokenIn: MID, tokenOut: WBTC, adapterId: "univ3", slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false, instanceKey: UNIV3_2, resources: [UNIV3_2], tokenEdge: { target: UNIV3_2, tokenIn: MID, tokenOut: WBTC, adapterId: "univ3", slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false } }],
    ]);
    const realLegByEdge = new Map<string, typeof realLegV3_1>([
      [ePrio, realLegPrio],
      [eV3_1, realLegV3_1],
      [eV3_2, realLegV3_2],
    ]);
    let graphWethToUsdc = 1_000_000n;
    const routeCompiler = new BackrunRouteCompilerImpl({
      graph: {
        getEdge: (id: string) => edgeMap.get(id),
        getQuote: () => ({ amountIn: 1_000_000n, amountOut: 1_000_000n }),
        getPublicQuote: () => undefined,
        // Make WBTC borrow depth LARGER in WETH terms than USDC (just like 26654541!),
        // proving Tier-2 Flash-First Rotation beats deeper Tier-4 Morpho WBTC!
        valueTokenInWeth: (tok: string, amtRaw: bigint) =>
          tok.toLowerCase() === WBTC.toLowerCase()
            ? amtRaw * 50_000_000_000_000n
            : (amtRaw * 1_000_000_000_000_000_000n) / graphWethToUsdc,
        wethToTokenAmount: (_tok: string, wethAmt: bigint) =>
          (wethAmt * graphWethToUsdc) / 1_000_000_000_000_000_000n,
      } as any,
      getFundingSession: () =>
        ({
          fundingLiquidityView: () => ({
            borrowable: (tok: string) => (tok.toLowerCase() === MID.toLowerCase() ? 0n : 100_000_000_000n),
          }),
          fundingChoices: (tok: string, reqAmt = 0n) =>
            tok.toLowerCase() === MID.toLowerCase() || reqAmt > 100_000_000_000n
              ? [] // MID is NOT a settlement asset in funding.json!
              : [{ actionAdapterId: "morpho-flash", fundingId: `morpho:${tok}`, maxBorrow: 100_000_000_000n }],
          buildFundingRoot: (req: { asset: string; amount: bigint; children: readonly ResolvedPlan["root"][] }): ResolvedPlan["root"] => ({
            adapterId: "morpho-flash",
            target: MORPHO,
            tokenIn: req.asset,
            tokenOut: req.asset,
            amount: req.amount,
            params: {},
            children: [
              ...req.children,
              {
                adapterId: "erc20-approve",
                target: req.asset,
                tokenIn: req.asset,
                tokenOut: req.asset,
                amount: ethers.MaxUint256,
                params: { spender: MORPHO, amount: ethers.MaxUint256, minimumAllowance: req.amount },
                children: [],
              },
            ],
          }),
        }) as any,
      getLegSession: (edge: any) =>
        ({
          compileExecutionLeg: () => {
            const eid = edge === edgeMap.get(ePrio) ? ePrio : edge === edgeMap.get(eV3_1) ? eV3_1 : eV3_2;
            const rl = realLegByEdge.get(eid)!;
            return { actionAdapterId: edge.adapterId, program: rl.program, inputMode: rl.inputMode };
          },
        }) as any,
      tokenEdgeById: edgeMap,
      executorAddress: v4Addr,
      ownerAddress: owner.address,
      executorRuntimeCode: expectedV4.code,
      supportedFundingTokens: [ADDR.WETH.toLowerCase(), WBTC.toLowerCase(), USDC.toLowerCase()],
    });

    const rotations = routeCompiler.resolveCycleFlashRotations([ePrio, eV3_1, eV3_2], 3);
    assert.equal(rotations.length, 2, "Only settlement tokens (USDC, WBTC) are eligible; illiquid MID is excluded");
    assert.equal(rotations[0]!.flashToken.toLowerCase(), USDC.toLowerCase(), "Flash-First Rotation MUST promote USDC->UniV3 to Hop 0 ahead of deeper Morpho WBTC->Prio!");
    assert.equal(rotations[0]!.hop0FlashSwapCapable, true);
    assert.deepEqual(rotations[0]!.rotatedEdgeIds, [eV3_1, eV3_2, ePrio]);

    // ──────────────────────────────────────────────────────────────────────────
    // GATE 1b: Wave 1 Gas <= Original Wave 2 Gas Parity (Morpho & Rotated Flash)
    // ──────────────────────────────────────────────────────────────────────────
    const amountIn = 1_000_000n;
    const mkMorphoRoot = (
      flashTok: string,
      legs: Array<{ tokenIn: string; tokenOut: string; program: string; inputMode?: "maximum" }>,
    ): ResolvedPlan["root"] => ({
      adapterId: "morpho-flash",
      target: MORPHO,
      tokenIn: flashTok,
      tokenOut: flashTok,
      amount: amountIn,
      params: {},
      children: [
        {
          adapterId: "runtime-amount-flow",
          target: v4Addr,
          tokenIn: flashTok,
          tokenOut: flashTok,
          amount: amountIn,
          params: { legs: JSON.stringify(legs), quoteToleranceRawUnits: 0n, minimumReturn: amountIn + 1n },
          children: [],
        },
        {
          adapterId: "erc20-approve",
          target: flashTok,
          tokenIn: flashTok,
          tokenOut: flashTok,
          amount: ethers.MaxUint256,
          params: { spender: MORPHO, amount: ethers.MaxUint256, minimumAllowance: amountIn },
          children: [],
        },
      ],
    });

    const unrotatedRoot = mkMorphoRoot(WBTC, [
      { tokenIn: WBTC, tokenOut: USDC, program: progPrio, inputMode: realLegPrio.inputMode },
      { tokenIn: USDC, tokenOut: MID, program: progV3_1, inputMode: realLegV3_1.inputMode },
      { tokenIn: MID, tokenOut: WBTC, program: progV3_2, inputMode: realLegV3_2.inputMode },
    ]);
    const compiledViaProdCompiler = routeCompiler.compileCycleExecution({
      edgeIds: [ePrio, eV3_1, eV3_2],
      amountInWeth: ethers.parseEther("1"),
      amountIn,
      sourceBlock: 100,
      sourceBlockHash: "0x" + "11".repeat(32),
    });
    assert(compiledViaProdCompiler !== null, "BackrunRouteCompilerImpl.compileCycleExecution must succeed on real Family legs");
    assert.equal(compiledViaProdCompiler.profitToken.toLowerCase(), USDC.toLowerCase());
    const rotatedRoot = compiledViaProdCompiler.plan.root;

    // Build Original Wave 1 (exact production selector-native-funding 0x0e Morpho + 0x0c 3-hop)
    const unrotatedFlowScript = compilePlan(unrotatedRoot.children[0]!, v4Addr);
    const morphoIfaceForLegacy = new ethers.Interface(["function flashLoan(address token, uint256 assets, bytes data)"]);
    const legacyGuardProg = new RuntimeAmountProgram()
      .calldata(1, 0).constant(2, 224n).math("shr", 1, 1, 2).constant(2, 0x31f57072n).equal(1, 2)
      .calldata(1, 4).constant(2, amountIn).equal(1, 2)
      .calldata(1, 36).constant(2, 64n).equal(1, 2);
    const wrap0e = (pBytes: Uint8Array) =>
      concatBytes(
        Uint8Array.of(0x0e),
        new Uint8Array(32),
        Uint8Array.of((pBytes.length >>> 16) & 0xff, (pBytes.length >>> 8) & 0xff, pBytes.length & 0xff),
        pBytes,
      );
    const legacyCbInner = concatBytes(
      wrap0e(legacyGuardProg.bytes()),
      unrotatedFlowScript,
      encodeAssertBalanceGte(WBTC, amountIn + 1n),
      encodeEnsureAllowance(WBTC, MORPHO, amountIn, ethers.MaxUint256),
    );
    const legacyFlashData = ethers.getBytes(morphoIfaceForLegacy.encodeFunctionData("flashLoan", [WBTC, amountIn, legacyCbInner]));
    const legacyWave1Script = wrap0e(
      new RuntimeAmountProgram()
        .call(MORPHO, legacyFlashData, { callback: { incomingOffset: 100, outgoingOffset: 132 } })
        .bytes(),
    );
    const v4MorphoWave1Script = compilePlan(unrotatedRoot, v4Addr, { executorRuntimeCode: expectedV4.code });
    const v4RotatedFlashWave1Script = compilePlan(rotatedRoot, v4Addr, { executorRuntimeCode: expectedV4.code });

    assert.equal(isBotVmV4CompactDynamicScript(v4MorphoWave1Script), true);
    assert.equal(isBotVmV4CompactDynamicScript(v4RotatedFlashWave1Script), true);
    // Verify Rotated Wave 1 completely eliminated MORPHO address from bytecode!
    assert.equal(
      ethers.hexlify(v4RotatedFlashWave1Script).toLowerCase().includes(MORPHO.slice(2).toLowerCase()),
      false,
      "Rotated Wave 1 Hop-0 Flash-Swap must eliminate Morpho completely!",
    );

    // Build Original Static Wave 2 reference scripts (hardcoded exact amounts: 1,000,000 -> 1,020,000 -> 1,000,000 -> 1,005,000)
    const maxSqrtMinus1 = 1461446703485210103287273052203988822378723970341n;
    const univ3Iface = new ethers.Interface([
      "function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes data) returns (int256,int256)",
    ]);
    const prioIface = new ethers.Interface([
      "function swap(address tokenIn, uint256 amountIn, address tokenOut, address recipient) returns (uint256)",
    ]);
    const morphoIface = new ethers.Interface(["function flashLoan(address token, uint256 assets, bytes data)"]);
    const buildStaticOrigWave2 = (lastFlash: boolean): Uint8Array => {
      const cb1 = concatBytes(encodeClearState(), encodeCall(USDC, ethers.getBytes(mintIface.encodeFunctionData("transfer", [UNIV3_1, 1_020_000n]))));
      const h1 = concatBytes(encodeSetField2(132), encodeCall(UNIV3_1, ethers.getBytes(univ3Iface.encodeFunctionData("swap", [v4Addr, false, 1_020_000n, maxSqrtMinus1, cb1]))), encodeClearState());
      const cb2 = concatBytes(encodeClearState(), encodeCall(MID, ethers.getBytes(mintIface.encodeFunctionData("transfer", [UNIV3_2, 1_000_000n]))));
      const h2 = concatBytes(encodeSetField2(132), encodeCall(UNIV3_2, ethers.getBytes(univ3Iface.encodeFunctionData("swap", [v4Addr, false, 1_000_000n, maxSqrtMinus1, cb2]))), encodeClearState());
      const inner = concatBytes(
        encodeClearState(),
        encodeCall(WBTC, ethers.getBytes(mintIface.encodeFunctionData("transfer", [PRIO_POOL, amountIn]))),
        encodeCall(PRIO_POOL, ethers.getBytes(prioIface.encodeFunctionData("swap", [WBTC, amountIn, USDC, v4Addr]))),
        h1,
        h2,
        encodeEnsureAllowance(WBTC, MORPHO, amountIn, ethers.MaxUint256),
      );
      const v2 = concatBytes(
        encodeSetField2(100),
        encodeCall(MORPHO, ethers.getBytes(morphoIface.encodeFunctionData("flashLoan", [WBTC, amountIn, inner]))),
        encodeClearState(),
      );
      if (lastFlash) {
        return concatBytes(
          Uint8Array.of(0x15),
          ethers.getBytes(WBTC),
          new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
          compressDirectScriptForV3(tryBypassMorphoViaFirstHopFlashSwap(v2, v4Addr)!.script),
        );
      }
      return concatBytes(
        Uint8Array.of(0x15),
        ethers.getBytes(WBTC),
        new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
        compressDirectScriptForV3(v2),
      );
    };
    const origWave2MorphoScript = buildStaticOrigWave2(false);
    const origWave2LastFlashScript = buildStaticOrigWave2(true);

    // Pre-seed 2-wei warm dust across WBTC, USDC, MID on BotVM v4 (matching production seed-botvm-dust.mts!)
    await mint(WBTC, v4Addr, 2n);
    await mint(USDC, v4Addr, 2n);
    await mint(MID, v4Addr, 2n);

    const measureTxGas = async (script: Uint8Array, label = "tx"): Promise<bigint> => {
      const snap = await provider.send("evm_snapshot", []);
      const data = buildRawExecuteCalldata(script);
      try {
        await provider.call({ from: owner.address, to: v4Addr, data, gasLimit: 2_000_000n });
        const nonce = Number(await provider.send("eth_getTransactionCount", [owner.address, "latest"]));
        const tx = await owner.sendTransaction({
          to: v4Addr,
          data,
          gasLimit: 2_000_000n,
          nonce,
        });
        const rec = await tx.wait();
        assert.equal(rec!.status, 1, `${label} status`);
        return rec!.gasUsed;
      } catch (err: any) {
        const tr = await provider.send("debug_traceCall", [{ from: owner.address, to: v4Addr, data }, "latest", { tracer: "callTracer" }]).catch(() => null);
        throw new Error(`[${label}] reverted: ${err?.shortMessage ?? err?.message} trace=${JSON.stringify(tr)}`);
      } finally {
        await provider.send("evm_revert", [snap]);
      }
    };

    const gasV4RotatedFlashWave1 = await measureTxGas(v4RotatedFlashWave1Script, "v4RotatedFlashWave1");
    const gasV4MorphoWave1 = await measureTxGas(v4MorphoWave1Script, "v4MorphoWave1");
    const gasOrigWave2LastFlash = await measureTxGas(origWave2LastFlashScript, "origWave2LastFlash");
    const gasOrigWave2Morpho = await measureTxGas(origWave2MorphoScript, "origWave2Morpho");
    const gasOrigWave1 = await measureTxGas(legacyWave1Script, "origWave1");

    console.log(
      `[BotVM v4 Gate-Parity] OrigWave1=${gasOrigWave1} | OrigWave2Morpho=${gasOrigWave2Morpho} vs v4MorphoWave1=${gasV4MorphoWave1} (+${gasV4MorphoWave1 - gasOrigWave2Morpho}) | OrigWave2LastFlash=${gasOrigWave2LastFlash} vs v4RotatedFlashWave1=${gasV4RotatedFlashWave1} (${gasV4RotatedFlashWave1 - gasOrigWave2LastFlash})`,
    );
    assert.ok(
      gasV4MorphoWave1 <= gasOrigWave2Morpho + 2_000n,
      `Gate-Parity (Morpho): v4 Wave1 (${gasV4MorphoWave1}) must be <= OrigWave2 Morpho (${gasOrigWave2Morpho}) + 2,000`,
    );
    assert.ok(
      gasV4RotatedFlashWave1 <= gasOrigWave2LastFlash + 2_000n,
      `Gate-Parity (Flash): v4 Rotated Wave1 (${gasV4RotatedFlashWave1}) must be <= OrigWave2 LastFlash (${gasOrigWave2LastFlash}) + 2,000 (orig Wave1 was ${gasOrigWave1})`,
    );
    assert.ok(
      gasV4RotatedFlashWave1 < gasOrigWave2LastFlash,
      `Pool-to-Pool direct push makes v4 Rotated Wave1 (${gasV4RotatedFlashWave1}) strictly beat OrigWave2 LastFlash (${gasOrigWave2LastFlash})!`,
    );

    // ──────────────────────────────────────────────────────────────────────────
    // GATE 2: Zero-Recompile Dynamic Mutations M0..M4 + 2-wei Dust / 1,000,000 Inventory + 0x15 Floor
    // ──────────────────────────────────────────────────────────────────────────
    const fixedRotatedCalldata = buildRawExecuteCalldata(v4RotatedFlashWave1Script);

    const runRotatedWithPrioRate = async (prioRate: bigint, seedInventory = 0n, customCalldata = fixedRotatedCalldata) => {
      const snap = await provider.send("evm_snapshot", []);
      try {
        if (seedInventory > 0n) {
          await mint(WBTC, v4Addr, seedInventory);
          await mint(USDC, v4Addr, seedInventory);
          await mint(MID, v4Addr, seedInventory);
        }
        await setSlot(PRIO_POOL, 0, prioRate);
        const preWbtc = await readBal(WBTC, v4Addr);
        const preUsdc = await readBal(USDC, v4Addr);
        const preMid = await readBal(MID, v4Addr);
        let ok = true;
        try {
          const nonce = Number(await provider.send("eth_getTransactionCount", [owner.address, "latest"]));
          const tx = await owner.sendTransaction({ to: v4Addr, data: customCalldata, gasLimit: 1_500_000n, nonce });
          const rawRec = await provider.send("eth_getTransactionReceipt", [tx.hash]);
          ok = rawRec !== null && BigInt(rawRec.status) === 1n;
        } catch {
          ok = false;
        }
        const postWbtc = await readBal(WBTC, v4Addr);
        const postUsdc = await readBal(USDC, v4Addr);
        const postMid = await readBal(MID, v4Addr);
        return {
          ok,
          dWbtc: postWbtc - preWbtc,
          dUsdc: postUsdc - preUsdc,
          dMid: postMid - preMid,
        };
      } finally {
        await provider.send("evm_revert", [snap]);
      }
    };

    // M0: Baseline (2-wei warm dust only: floor(1_000_000 * 980_393 / 1e6 * 1_005_000 / 1e6 * 1_020_000 / 1e6) - 1_000_000 = 4_999)
    const m0 = await runRotatedWithPrioRate(1_020_000n, 0n);
    assert.equal(m0.ok, true);
    assert.equal(m0.dUsdc, 4_999n);
    assert.equal(m0.dWbtc, 0n, "M0: 2-wei WBTC dust must remain untouched");
    assert.equal(m0.dMid, 0n, "M0: 2-wei MID dust must remain untouched");

    // M1: +8% Positive Quote Shift (ZERO recompile!)
    const m1 = await runRotatedWithPrioRate(1_101_600n, 1_000_000n);
    assert.equal(m1.ok, true);
    assert.ok(m1.dUsdc > 80_000n, `M1: dynamic downstream compounding must capture full +8% surplus (got ${m1.dUsdc})`);
    assert.equal(m1.dWbtc, 0n, "M1: inventory untouched");
    assert.equal(m1.dMid, 0n, "M1: inventory untouched");

    // M2: Slight Negative Slippage Still Profitable (1,016,000 -> +1,060 USDC, with 1,000,000 existing inventory!)
    const m2 = await runRotatedWithPrioRate(1_016_000n, 1_000_000n);
    assert.equal(m2.ok, true);
    assert.ok(m2.dUsdc > 0n && m2.dUsdc < m0.dUsdc, `M2: micro-slippage shrinks profit cleanly (${m2.dUsdc})`);
    assert.equal(m2.dWbtc, 0n, "M2: existing 1,000,000 WBTC inventory strictly untouched");
    assert.equal(m2.dMid, 0n, "M2: existing 1,000,000 MID inventory strictly untouched");

    // M3a: Net Loss (-2% quote shift, EVEN with 1,000,000 pre-existing USDC/WBTC/MID inventory!)
    const m3a = await runRotatedWithPrioRate(995_000n, 1_000_000n);
    assert.equal(m3a.ok, false, "M3a: net loss must atomically revert even when BotVM holds 1,000,000 inventory!");
    assert.equal(m3a.dUsdc, 0n);

    // M3b: Non-WETH `gas-priority-fee` Signing patches `0x15` minProfitRaw to cover EOA gas + bribe (26654532 fix!)
    const signedNonWeth = await buildSignedBackrunTx({
      calldataHex: fixedRotatedCalldata,
      gasUsed: Number(gasV4RotatedFlashWave1),
      wallet: owner,
      botvmAddress: v4Addr,
      bribeWei: ethers.parseUnits("0.000010", "ether"),
      maxBaseFeePerGas: ethers.parseUnits("0.1", "gwei"),
      targetBlock: 100,
      chainId: 31337n,
      nonceOverride: 99,
      walletBalanceOverride: ethers.parseEther("5"),
      bribeGasBasis: "measured-gas",
      bribePaymentMode: "gas-priority-fee",
      profitToken: USDC,
      expectedProfit: 5_000n, // 5,000 USDC raw = 0.000050 ETH
      expectedProfitEth: ethers.parseUnits("0.000050", "ether"),
    });
    const parsedSignedTx = ethers.Transaction.from(signedNonWeth.signedBackrunTx);
    const signedScript = decodeBotVmExecuteScript(parsedSignedTx.data);
    const guardInfo = unwrapTopLevelProfitDeltaGuard(signedScript, USDC);
    assert(guardInfo !== null && guardInfo.minProfit >= 2_500n && guardInfo.minProfit <= 5_000n,
      `0x15 minProfit must be patched in-place to cover baseGas + priorityFee (got ${guardInfo?.minProfit})`);
    // Slippage to +1,060 USDC (> 0 gross, < ~3,480 required cost floor) MUST revert!
    const m3b = await runRotatedWithPrioRate(1_016_000n, 1_000_000n, parsedSignedTx.data);
    assert.equal(m3b.ok, false, "M3b: positive gross profit below EOA gas+bribe floor must atomically revert!");

    // M4: Unauthorized external caller / callback spoof checks:
    // (a) Non-owner calling executeRaw or sweep must revert ("not owner")
    // (b) External caller calling execSubscript must revert ("not self")
    // (c) Unarmed fallback() executes 0 instructions and leaves seeded 1,000,000 inventory 100% untouched
    const attacker = new ethers.Wallet(
      "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
      provider,
    );
    await assert.rejects(
      provider.call({ from: attacker.address, to: v4Addr, data: fixedRotatedCalldata }),
      /not owner/,
      "M4a: non-owner executeRaw must revert with 'not owner'",
    );
    await assert.rejects(
      provider.call({
        from: owner.address,
        to: v4Addr,
        data: ethers.id("execSubscript(bytes)").slice(0, 10) + ethers.AbiCoder.defaultAbiCoder().encode(["bytes"], [v4RotatedFlashWave1Script]).slice(2),
      }),
      /not self/,
      "M4b: external execSubscript must revert with 'not self'",
    );
    const m4Snap = await provider.send("evm_snapshot", []);
    try {
      await mint(USDC, v4Addr, 1_000_000n);
      const preSpoofUsdc = await readBal(USDC, v4Addr);
      const spoofNonce = Number(await provider.send("eth_getTransactionCount", [attacker.address, "latest"]));
      const spoofTx = await attacker.sendTransaction({
        to: v4Addr,
        data: "0xfa461e33" + "00".repeat(96) + Buffer.from(v4RotatedFlashWave1Script).toString("hex"),
        gasLimit: 200_000n,
        nonce: spoofNonce,
      });
      await spoofTx.wait();
      assert.equal(await readBal(USDC, v4Addr), preSpoofUsdc, "M4c: unarmed spoof callback must execute 0 instructions");
    } finally {
      await provider.send("evm_revert", [m4Snap]);
    }

    // WETH native coinbase sweep (`0x12` & `0x10`) must unwrap top-level `0x15` and still detect v4 dynamic opcodes
    const wethRoot = mkMorphoRoot(ADDR.WETH, [
      { tokenIn: ADDR.WETH, tokenOut: MID, program: buildFamilyStyleUniV3Program(ADDR.WETH, UNIV3_1, v4Addr) },
      { tokenIn: MID, tokenOut: WBTC, program: progV3_2 },
      { tokenIn: WBTC, tokenOut: ADDR.WETH, program: buildFamilyStylePrioProgram(WBTC, ADDR.WETH, PRIO_POOL, v4Addr) },
    ]);
    const wethV4Script = compilePlan(wethRoot, v4Addr, { executorRuntimeCode: expectedV4.code });
    assert.equal(wethV4Script[0], 0x15);
    const swept0x12 = buildFastWethSweepCalldata({
      executeCalldataHex: buildRawExecuteCalldata(wethV4Script),
      bribeWei: 1_000n,
      grossProfitWeth: 2_000n,
      preWethBalance: 2n,
      useRawEntry: true,
    }).calldataHex;
    const swept0x10 = buildNativeCoinbaseSweepCalldata({
      executeCalldataHex: buildRawExecuteCalldata(wethV4Script),
      bribeWei: 1_000n,
      grossProfitWeth: 2_000n,
      useRawEntry: true,
    }).calldataHex;
    assert.equal(decodeBotVmExecuteScript(swept0x12)[0], 0x12);
    assert.equal(decodeBotVmExecuteScript(swept0x10)[0], 0x10);
    assert.equal(isBotVmV4CompactDynamicScript(swept0x12), true, "0x12-wrapped v4 script must be detected as v4");
    assert.equal(isBotVmV4CompactDynamicScript(swept0x10), true, "0x10-wrapped v4 script must be detected as v4");
    assert.equal(isBotVmV4CompactDynamicScript(origWave2MorphoScript.subarray(33)), false, "Static v3 Wave 2 body must NOT be detected as v4");

    // Mixed-mode exotic `0x0e(MaxUint256)` dynamic fallback verification:
    // Force Hop 1 to carry a revert-expecting dummy check or multi-step subprogram that triggers 0x0e fallback,
    // verifying `0x0e(MaxUint256)` reads `TLOAD(DYN_AMT_SLOT)` dynamically!
    const exoticV3_2Prog = ethers.hexlify(
      new RuntimeAmountProgram()
        .nativeBalance(5) // NATIVE_BAL on non-native tokenOut forces unknown -> safe per-leg 0x0e fallback if used in patch, or test direct 0x0e(MaxUint256)
        .run(progV3_2, 0, 0)
        .bytes(),
    );
    const mixedRoot = mkMorphoRoot(USDC, [
      { tokenIn: USDC, tokenOut: MID, program: progV3_1 },
      { tokenIn: MID, tokenOut: WBTC, program: exoticV3_2Prog },
      { tokenIn: WBTC, tokenOut: USDC, program: progPrio },
    ]);
    const mixedScript = compilePlan(mixedRoot, v4Addr, { executorRuntimeCode: expectedV4.code });
    const mixedGas = await measureTxGas(mixedScript);
    assert.ok(mixedGas > 0n, "Mixed-mode route must execute cleanly on BotVM v4");

    // ──────────────────────────────────────────────────────────────────────────
    // GATE 3 & 1c: 1-RTT SolverBatchProbe Wire Envelope, 0 Lowering/Wave 2, < 1.0 ms Compile
    // ──────────────────────────────────────────────────────────────────────────
    const wireMethods: string[] = [];
    const wireBatchIncludesProbeSelector: boolean[] = [];
    const wireBatchIncludesParametricSelector: boolean[] = [];
    relay = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const payload = JSON.parse(rawBody);
      const items = Array.isArray(payload) ? payload : [payload];
      for (const it of items) {
        wireMethods.push(it.method);
        if (it.method === "eth_simulateV1") {
          wireBatchIncludesProbeSelector.push(rawBody.toLowerCase().includes(SOLVER_BATCH_PROBE_SELECTOR.slice(2)));
          wireBatchIncludesParametricSelector.push(rawBody.toLowerCase().includes(SOLVER_PARAMETRIC_PROBE_SELECTOR.slice(2)));
        }
      }
      const upstream = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      });
      const body = (await upstream.json()) as any;
      const patchSim = (b: any, p: any) => {
        if (p.method === "eth_simulateV1" && Array.isArray(b?.result) && b.result[0]) {
          const ov = p.params?.[0]?.blockStateCalls?.[0]?.blockOverrides;
          b.result[0].parentHash = p.params[1].blockHash;
          if (ov?.baseFeePerGas) b.result[0].baseFeePerGas = ov.baseFeePerGas;
          if (ov?.gasLimit) b.result[0].gasLimit = ov.gasLimit;
        }
      };
      if (Array.isArray(payload) && Array.isArray(body)) {
        for (let i = 0; i < payload.length; i++) patchSim(body[i], payload[i]);
      } else {
        patchSim(body, payload);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => relay!.listen(0, "127.0.0.1", r));
    const relayPort = (relay.address() as { port: number }).port;

    const rawLatestBlk = await provider.send("eth_getBlockByNumber", ["latest", false]);
    const simSource = { number: Number(BigInt(rawLatestBlk.number)), hash: rawLatestBlk.hash as string, generation: 1 };
    const simHeader = {
      number: Number(BigInt(rawLatestBlk.number)),
      hash: rawLatestBlk.hash as string,
      parentHash: rawLatestBlk.parentHash as string,
      timestamp: Number(BigInt(rawLatestBlk.timestamp)),
      baseFeePerGas: rawLatestBlk.baseFeePerGas ? BigInt(rawLatestBlk.baseFeePerGas) : 1_000_000_000n,
      gasUsed: BigInt(rawLatestBlk.gasUsed),
      gasLimit: BigInt(rawLatestBlk.gasLimit),
      transactionHashes: [],
    };
    // Configure EthSimulateV1Simulator directly with unmodified `PRODUCTION_EXECUTION_SETTINGS`
    // (`SEARCHER_SOLVER_BATCH_ITEMS_PER_CALL = "4"`, `SEARCHER_SOLVER_BATCH_CALLS_PER_SIM = "1"`).
    const prodSimOpts = executionSimulationOptions(
      PRODUCTION_EXECUTION_SETTINGS as unknown as NodeJS.ProcessEnv,
    );
    assert.equal(prodSimOpts.solverBatchItemsPerCall, 4);
    assert.equal(prodSimOpts.solverBatchCallsPerSim, 1);
    const sim = new EthSimulateV1Simulator(
      `http://127.0.0.1:${relayPort}`,
      v4Addr,
      owner.address,
      undefined,
      true,
      expectedV4,
      prodSimOpts,
    );
    (routeCompiler as any).simulator = sim;

    const gridAmounts = [400_000n, 600_000n, 800_000n, 1_000_000n, 1_200_000n, 1_500_000n];
    const mkPlanAt = (amt: bigint): ResolvedPlan =>
      routeCompiler.compileCycleExecution({
        edgeIds: [eV3_1, eV3_2, ePrio],
        amountInWeth: amt,
        amountIn: amt,
        sourceBlock: simSource.number,
        sourceBlockHash: simSource.hash,
        alreadyRotated: true,
      })!.plan;
    const gridPlans: ResolvedPlan[] = gridAmounts.map(mkPlanAt);

    wireMethods.length = 0;
    wireBatchIncludesParametricSelector.length = 0;
    const ctrl = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };
    // Under exact PRODUCTION_EXECUTION_SETTINGS (ITEMS_PER_CALL=4, CALLS_PER_SIM=1),
    // 1..3 parametric candidate cycles (each doing 6 coarse + 4 parabolic fine = 10 trials!)
    // MUST issue strictly 1 eth_simulateV1 RPC!
    const paramReq = {
      profitToken: USDC,
      maxAmountIn: 100_000_000_000n,
      fineCount: 4,
      coarsePlans: gridPlans,
      materializePlanAtAmount: (amt: bigint) => ({ plan: mkPlanAt(amt) }),
    };
    const paramOutcomes = await sim.simulateParametricCycles(
      [paramReq, paramReq, paramReq],
      {
        source: simSource,
        header: simHeader,
        captureAmountEvidence: true,
        ...ctrl,
      },
    );
    assert.equal(paramOutcomes.length, 3);
    assert.ok(paramOutcomes.every((o) => o.bestResult.success && o.bestResult.netProfit > 0n && o.trialsRun === 10));
    assert.equal(
      wireMethods.filter((m) => m === "eth_simulateV1").length,
      1,
      "Gate-BatchLatency (PRODUCTION_EXECUTION_SETTINGS): 3 cycles × (6 coarse + 4 parabolic fine) MUST issue strictly 1 eth_simulateV1 RPC",
    );
    assert.equal(wireBatchIncludesParametricSelector[0], true, "Must pack inside SolverBatchProbe 0xba7c2000");
    assert.equal(wireMethods.includes("debug_traceCall"), false, "Zero debug_traceCall allowed");

    // End-to-End `VictimOverlayEvaluator` (`builder-state-stream`) Off-Grid Parabolic Peak Test:
    // Use standard 6-point production coarse grid (0.01, 0.06, 0.35, 2, 11, 64 WETH -> 10k, 60k, 350k, 2M, 11M, 64M USDC).
    // Configure PRIO_POOL concave quadratic slippage so true profit peaks strictly OFF-GRID between 0.01 and 0.06 WETH:
    //   Subcase 1 (`slot[2] = 500`): both 0.01 (10k -> +247) and 0.06 (60k -> +4) are positive -> Zero-Anchored AMM Parabola solves vertex ~29,700 (+441 >> +247)!
    //   Subcase 2 (`slot[2] = 667`): 0.01 (10k -> +230) is positive and 0.06 (60k) reverts -> 1-point AMM bracket hits 22,500 (0.0225 WETH -> +334 >> +230)!
    const concSnap = await provider.send("evm_snapshot", []);
    try {
      graphWethToUsdc = 1_000_000n; // 1 WETH = 1,000,000 USDC raw -> 0.01 WETH = 10,000, 0.0225 WETH = 22,500, 0.06 WETH = 60,000!
      const evaluatorGraph = {
        currentSourceBlock: simSource.number,
        currentSourceBlockHash: simSource.hash.toLowerCase(),
        currentSourceGeneration: simSource.generation,
        getEdge: (id: string) => edgeMap.get(id),
        getEdgesByPool: () => [edgeMap.get(ePrio)!],
        getQuote: () => ({ amountIn: 10_000n, amountOut: 10_300n }),
        getPublicQuote: () => undefined,
        valueTokenInWeth: (tok: string, amtRaw: bigint) =>
          tok.toLowerCase() === USDC.toLowerCase()
            ? amtRaw * 1_000_000_000_000n // 1 USDC raw = 1e12 wei (1e6 raw = 1 WETH)
            : amtRaw * 50_000_000_000_000n,
        wethToTokenAmount: (_tok: string, wethAmt: bigint) => wethAmt / 1_000_000_000_000n,
        enumerateWithPostVictimOverlay: () => ({
          candidates: [
            {
              edgeIds: [ePrio, eV3_1, eV3_2],
              hopCount: 3,
              estimatedCycleReturnBps: 150,
              estimatedGrossProfitWei: ethers.parseUnits("0.0004", "ether"),
            },
          ],
          visitedPaths: 3,
          elapsedMs: 0.2,
          seedMs: 0.1,
          rustMs: 0.1,
          seedDetail: { localMs: 0.1, endpointMs: 0 },
          abortedByDeadline: false,
        }),
      };

      for (const [slipCoeff, label, minExpectedProfitRaw] of [
        [500n, "2pt-parabola", 400n],
        [667n, "1pt-0.0225-peak", 310n],
      ] as const) {
        await setSlot(PRIO_POOL, 0, 1_045_000n);
        await setSlot(PRIO_POOL, 2, slipCoeff);
        const latestBlk = await provider.send("eth_getBlockByNumber", ["latest", false]);
        const curHead = {
          number: Number(BigInt(latestBlk.number)),
          hash: latestBlk.hash as string,
          parentHash: latestBlk.parentHash as string,
          timestamp: Number(BigInt(latestBlk.timestamp)),
          baseFeePerGas: 1_000_000n, // tiny baseFee so sub-milli-ETH test profit clears gas floor cleanly
          gasLimit: BigInt(latestBlk.gasLimit),
          gasUsed: BigInt(latestBlk.gasUsed),
        };
        simSource.number = curHead.number;
        simSource.hash = curHead.hash;

        const evaluator = new VictimOverlayEvaluator({
          graph: evaluatorGraph as any,
          rpc: {
            postSingle: async () => {
              throw new Error("unexpected legacy postSingle RPC");
            },
          } as any,
          routeCompiler,
          getOwnerAvailableEthWei: () => ethers.parseEther("10"),
          minNetProfitWei: 1n,
          bribeShareBps: 5000,
          enableWave2Refine: true,
        });

        const emittedWaves: BackrunEvaluatedWave[] = [];
        wireMethods.length = 0;
        const evalRes = await evaluator.evaluateStateOverride({
          streamName: "titan-eu",
          snapshotSeq: Number(slipCoeff),
          head: curHead,
          stateDiff: {
            [PRIO_POOL.toLowerCase()]: {
              [ethers.toBeHex(0, 32)]: ethers.toBeHex(1_045_000n, 32),
              [ethers.toBeHex(2, 32)]: ethers.toBeHex(slipCoeff, 32),
            },
          },
          pricedEdgeIds: [ePrio],
          preCachedQuotes: [
            {
              edgeId: ePrio,
              tokenIn: WBTC,
              tokenOut: USDC,
              amountIn: 10_000n,
              amountOut: 10_400n,
              spotRateBps: 10_400,
            } as any,
          ],
          onWaveReady: async (w) => {
            emittedWaves.push(w);
          },
        });

        assert.equal(evalRes.outcome, "profitable_opportunity", `${label}: outcome=${evalRes.outcome} err=${evalRes.errorMessage}`);
        assert.equal(
          wireMethods.filter((m) => m === "eth_simulateV1").length,
          1,
          `${label}: VictimOverlayEvaluator under PRODUCTION_EXECUTION_SETTINGS must issue strictly 1 eth_simulateV1 RPC`,
        );
        assert.equal(emittedWaves.length, 1, `${label}: strictly 1 Wave dispatched (0 Wave 2)`);
        assert.equal(emittedWaves[0]!.wave, 1);
        assert.equal(evalRes.diagnostics?.trialsSimulated, 10, `${label}: 6 coarse + 4 parabolic fine = 10 trials in 1 RPC`);
        const chosenRaw = emittedWaves[0]!.amountInWeth / 1_000_000_000_000n;
        assert.ok(
          chosenRaw > 10_000n && chosenRaw < 60_000n,
          `${label}: Wave 1 must pick off-grid parabolic peak inside (10_000, 60_000), got ${chosenRaw}`,
        );
        if (slipCoeff === 667n) {
          assert.equal(chosenRaw, 22_500n, "1pt wide bracket must hit exact 0.0225 WETH (22,500) peak");
        }
        assert.ok(
          emittedWaves[0]!.expectedGrossProfitRaw >= minExpectedProfitRaw,
          `${label}: parabolic peak profit (${emittedWaves[0]!.expectedGrossProfitRaw}) must beat coarse grid (~240)`,
        );
      }
    } finally {
      graphWethToUsdc = 1_000_000n;
      await provider.send("evm_revert", [concSnap]);
    }
    const batchResults = [paramOutcomes[0]!.bestResult, paramOutcomes[0]!.bestResult, paramOutcomes[0]!.bestResult, paramOutcomes[0]!.bestResult];

    // Verify tryLowerProfitablePlan & runFinalSimWithLowering issue ZERO RPCs and ZERO Wave 2!
    const rpcCountBeforeLowering = wireMethods.length;
    let lowerCalls = 0;
    const dispatchedWaves: number[] = [];
    const loweringRes = await runFinalSimWithLowering<number>({
      mode: "early-wave1-plus-lowered",
      plan: gridPlans[3]!,
      unloweredSim: batchResults[3]!,
      lowerProfitableSimulation: async (p, s, c) => {
        lowerCalls++;
        return sim.tryLowerProfitablePlan(p, s, c);
      },
      buildEarlyWave: () => 1,
      dispatchEarlyWaveAsync: (w) => {
        dispatchedWaves.push(w);
      },
      ...ctrl,
    });
    await loweringRes.earlyWaveDispatchPromise;
    assert.equal(loweringRes.lowered, false, "Gate-Parity: Wave 2 static lowering must be completely bypassed on BotVM v4");
    assert.equal(lowerCalls, 0, "lowerProfitableSimulation must be called 0 times");
    assert.deepEqual(dispatchedWaves, [1], "Only Wave 1 may be dispatched; Wave 2 is retired");
    const directTryLower = await sim.tryLowerProfitablePlan(gridPlans[3]!, batchResults[3]!, ctrl);
    assert.equal(directTryLower, batchResults[3]!);
    assert.equal(wireMethods.length, rpcCountBeforeLowering, "Zero extra RPCs after Wave 1");

    // Verify directRevertedRuntimeHop returns null (`unattributed`) for v4 scripts (never false-blacklists pools)
    const dummyEdges = [edgeMap.get(eV3_1)!, edgeMap.get(eV3_2)!, edgeMap.get(ePrio)!];
    assert.equal(
      directRevertedRuntimeHop(gridPlans[3]!, dummyEdges, {
        executionInput: {
          schemaVersion: 8,
          source: simSource,
          sourceHeader: {
            number: String(simHeader.number),
            hash: simHeader.hash,
            parentHash: simHeader.parentHash,
            timestamp: String(simHeader.timestamp),
            baseFeePerGas: simHeader.baseFeePerGas.toString(),
            gasUsed: simHeader.gasUsed.toString(),
            gasLimit: simHeader.gasLimit.toString(),
          },
          owner: owner.address,
          executor: v4Addr,
          profitToken: USDC,
          scriptHex: batchResults[3]!.scriptHex,
          calldata: batchResults[3]!.calldata,
          chainExecutorRuntimeCode: expectedV4,
          diagnosticKey: "0x" + "55".repeat(32),
          simulateParams: [{ blockStateCalls: [], traceTransfers: false, validation: false }, { blockHash: simSource.hash, requireCanonical: true }] as any,
        } as any,
        returnData: "0xdeadbeef",
        gasUsed: "100000",
      }),
      null,
      "BotVM v4 compact dynamic scripts must never falsely attribute reverts to a pool",
    );

    // CPU Compile Latency P95 <= 1.0 ms (200 iterations with varied trial amounts to bypass string caches)
    const latenciesMs: number[] = [];
    for (let i = 0; i < 200; i++) {
      const amt = 500_000n + BigInt(i * 1_337);
      const trialRoot: ResolvedPlan["root"] = {
        ...rotatedRoot,
        amount: amt,
        children: [
          {
            ...rotatedRoot.children[0]!,
            amount: amt,
            params: { ...rotatedRoot.children[0]!.params, minimumReturn: amt + 1n },
          },
          rotatedRoot.children[1]!,
        ],
      };
      const t0 = performance.now();
      const out = compilePlan(trialRoot, v4Addr, { forceBotVmV4: true });
      latenciesMs.push(performance.now() - t0);
      assert.equal(out[0], 0x15);
    }
    latenciesMs.sort((a, b) => a - b);
    const p95Ms = latenciesMs[Math.floor(latenciesMs.length * 0.95)]!;
    assert.ok(p95Ms <= 1.0, `Gate-BatchLatency: P95 CPU compile latency=${p95Ms.toFixed(3)}ms must be <= 1.0ms`);
  } finally {
    if (relay) await new Promise<void>((r) => relay!.close(() => r()));
    anvil.kill("SIGTERM");
  }
});

test("BotVM v4 Mainnet eth_simulateV1 26654541 Historical Parity: Rotated Hop-0 Flash Wave 1 <= Original univ3-last-flash Wave 2", async (t) => {
  const rpcCfgPath = "/home/eunice/ds-rpc.json";
  if (!existsSync(rpcCfgPath)) {
    t.skip("ds-rpc.json not present; skipping mainnet eth_simulateV1 historical block parity subtest");
    return;
  }
  const rpcUrl = JSON.parse(readFileSync(rpcCfgPath, "utf8")).MAINNET_RPC_URL as string | undefined;
  if (!rpcUrl) {
    t.skip("MAINNET_RPC_URL missing; skipping mainnet eth_simulateV1 subtest");
    return;
  }
  const rpc = async (method: string, params: unknown[]) => {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const j = (await res.json()) as { result?: any; error?: unknown };
    if (j.error) throw new Error(`${method} failed`);
    return j.result;
  };

  // Use deterministic synthetic test caller/executor addresses on mainnet state (0 real addresses read or printed!)
  const synthOwner = "0x1000000000000000000000000000000000004001";
  const synthExec = "0x1000000000000000000000000000000000004002";
  const v4Runtime = loadBotVmV4RuntimeCode(synthOwner);

  const WBTC = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599";
  const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
  const MID_541 = "0x72dFB2E44f59c5aD2bAfe84314e5B99A7cD5075E";
  const PRIO_541 = "0x5cdbe59400cc2efdcc2b54acca4a99fe00dd588c";
  const POOL1_541 = "0x09c5f9b273de8d41e5dce0867ca67e78c92a3a32";
  const POOL2_541 = "0xcceef8a17d01e0097bd1ab51687754c86456363b";

  const blk541 = await rpc("eth_getBlockByNumber", ["0x" + (26654541).toString(16), false]);
  const mainnetRead = async (to: string, data: string): Promise<string> =>
    rpc("eth_call", [{ to, data }, blk541.parentHash]);
  const mainnetReadCode = async (addr: string): Promise<string> =>
    rpc("eth_getCode", [addr, blk541.parentHash]);

  // Compile all 3 legs of 26654541 via REAL Family `issueSelectorCurrentSourceRoutes` + `buildFamilyRuntimeAmountLeg`
  // against live historical 26654541.parentHash state (producing `inputMode = "maximum"` on all 3 legs!).
  const realPool1Leg = await compileRealProductionFamilyLeg({
    selector: "0x128acb08",
    poolAddress: POOL1_541,
    tokenIn: USDC,
    tokenOut: MID_541,
    executor: synthExec,
    origin: synthOwner,
    rpcRead: mainnetRead,
    rpcReadCode: mainnetReadCode,
  });
  const realPool2Leg = await compileRealProductionFamilyLeg({
    selector: "0x128acb08",
    poolAddress: POOL2_541,
    tokenIn: MID_541,
    tokenOut: WBTC,
    executor: synthExec,
    origin: synthOwner,
    rpcRead: mainnetRead,
    rpcReadCode: mainnetReadCode,
  });
  const realPrioLeg = await compileRealProductionFamilyLeg({
    selector: "0x5a837efd",
    poolAddress: PRIO_541,
    tokenIn: WBTC,
    tokenOut: USDC,
    executor: synthExec,
    origin: synthOwner,
    quoteToken: USDC,
    rpcReadCode: async () => "0x6001",
  });

  const usdcIn = 497_666_872n;
  const ePrio541 = "edge:541:prio";
  const ePool1541 = "edge:541:pool1";
  const ePool2541 = "edge:541:pool2";
  const edgeMap541 = new Map<string, any>([
    [ePrio541, { target: PRIO_541, tokenIn: WBTC, tokenOut: USDC, adapterId: "prio", slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false, instanceKey: PRIO_541, resources: [PRIO_541] }],
    [ePool1541, { target: POOL1_541, tokenIn: USDC, tokenOut: MID_541, adapterId: "univ3", slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false, instanceKey: POOL1_541, resources: [POOL1_541] }],
    [ePool2541, { target: POOL2_541, tokenIn: MID_541, tokenOut: WBTC, adapterId: "univ3", slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false, instanceKey: POOL2_541, resources: [POOL2_541] }],
  ]);
  const legByEdge541 = new Map<string, typeof realPool1Leg>([
    [ePrio541, realPrioLeg],
    [ePool1541, realPool1Leg],
    [ePool2541, realPool2Leg],
  ]);
  const MORPHO_ADDR = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
  const mainnetRouteCompiler = new BackrunRouteCompilerImpl({
    graph: {
      getEdge: (id: string) => edgeMap541.get(id),
      getQuote: () => ({ amountIn: usdcIn, amountOut: usdcIn }),
      getPublicQuote: () => undefined,
      valueTokenInWeth: (tok: string) =>
        tok.toLowerCase() === WBTC.toLowerCase() ? ethers.parseEther("5") : ethers.parseEther("2"),
      wethToTokenAmount: () => usdcIn,
    } as any,
    getFundingSession: () =>
      ({
        fundingLiquidityView: () => ({
          borrowable: (tok: string) => (tok.toLowerCase() === MID_541.toLowerCase() ? 0n : 50_000_000_000_000n),
        }),
        fundingChoices: (tok: string) =>
          tok.toLowerCase() === MID_541.toLowerCase()
            ? []
            : [{ actionAdapterId: "morpho-flash", fundingId: `morpho:${tok}`, maxBorrow: 50_000_000_000_000n }],
        buildFundingRoot: (req: { asset: string; amount: bigint; children: readonly ResolvedPlan["root"][] }): ResolvedPlan["root"] => ({
          adapterId: "morpho-flash",
          target: MORPHO_ADDR,
          tokenIn: req.asset,
          tokenOut: req.asset,
          amount: req.amount,
          params: {},
          children: req.children as ResolvedPlan["root"][],
        }),
      }) as any,
    getLegSession: (edge: any) =>
      ({
        compileExecutionLeg: () => {
          const eid = edge === edgeMap541.get(ePrio541) ? ePrio541 : edge === edgeMap541.get(ePool1541) ? ePool1541 : ePool2541;
          const rl = legByEdge541.get(eid)!;
          return { actionAdapterId: edge.adapterId, program: rl.program, inputMode: rl.inputMode };
        },
      }) as any,
    tokenEdgeById: edgeMap541,
    executorAddress: synthExec,
    ownerAddress: synthOwner,
    executorRuntimeCode: v4Runtime.code,
    supportedFundingTokens: [ADDR.WETH.toLowerCase(), WBTC.toLowerCase(), USDC.toLowerCase()],
  });

  // Pass unrotated [Prio(WBTC->USDC), Pool1(USDC->MID), Pool2(MID->WBTC)] into BackrunRouteCompilerImpl!
  const mainnetCompiled = mainnetRouteCompiler.compileCycleExecution({
    edgeIds: [ePrio541, ePool1541, ePool2541],
    amountInWeth: ethers.parseEther("0.35"),
    amountIn: usdcIn,
    sourceBlock: 26654540,
    sourceBlockHash: blk541.parentHash,
  });
  assert(mainnetCompiled !== null, "Mainnet 26654541 real Family compileCycleExecution must succeed");
  assert.deepEqual(mainnetCompiled.rotatedEdgeIds, [ePool1541, ePool2541, ePrio541], "Auto-rotation must promote maximum UniV3 USDC leg to Hop 0");
  const v4RotatedWave1 = compilePlan(mainnetCompiled.plan.root, synthExec, { executorRuntimeCode: v4Runtime.code });
  assert.equal(isBotVmV4CompactDynamicScript(v4RotatedWave1), true);
  assert.equal(
    ethers.hexlify(v4RotatedWave1).toLowerCase().includes(MORPHO_ADDR.slice(2).toLowerCase()),
    false,
    "Real Family 26654541 Wave 1 must completely eliminate Morpho!",
  );

  // Build Original univ3-last-flash Wave 2 on exact 26654541 amounts (1,117,982 WBTC -> 497,666,872 USDC -> 1,119,893 MID -> 1,118,180 WBTC)
  const maxSqrtMinus1 = 1461446703485210103287273052203988822378723970341n;
  const erc20Iface = new ethers.Interface(["function transfer(address,uint256) returns (bool)"]);
  const univ3Iface = new ethers.Interface([
    "function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes data) returns (int256,int256)",
  ]);
  const prioIface = new ethers.Interface(["function swap(address,uint256,address,address) returns (uint256)"]);
  const morphoIface = new ethers.Interface(["function flashLoan(address,uint256,bytes)"]);
  const wbtcIn = 1_117_982n;
  const rawPrioStatic = ethers.getBytes("0x5a837efd" + prioIface.encodeFunctionData("swap", [WBTC, wbtcIn, USDC, synthExec]).slice(10));
  const cb1 = concatBytes(encodeClearState(), encodeCall(USDC, ethers.getBytes(erc20Iface.encodeFunctionData("transfer", [POOL1_541, usdcIn]))));
  const h1 = concatBytes(encodeSetField2(132), encodeCall(POOL1_541, ethers.getBytes(univ3Iface.encodeFunctionData("swap", [synthExec, false, usdcIn, maxSqrtMinus1, cb1]))), encodeClearState());
  const cb2 = concatBytes(encodeClearState(), encodeCall(MID_541, ethers.getBytes(erc20Iface.encodeFunctionData("transfer", [POOL2_541, 1_119_893n]))));
  const h2 = concatBytes(encodeSetField2(132), encodeCall(POOL2_541, ethers.getBytes(univ3Iface.encodeFunctionData("swap", [synthExec, false, 1_119_893n, maxSqrtMinus1, cb2]))), encodeClearState());
  const innerStatic = concatBytes(
    encodeClearState(),
    encodeCall(WBTC, ethers.getBytes(erc20Iface.encodeFunctionData("transfer", [PRIO_541, wbtcIn]))),
    encodeCall(PRIO_541, rawPrioStatic),
    h1,
    h2,
  );
  const v2Static = concatBytes(
    encodeSetField2(100),
    encodeCall("0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb", ethers.getBytes(morphoIface.encodeFunctionData("flashLoan", [WBTC, wbtcIn, innerStatic]))),
    encodeClearState(),
  );
  const origWave2LastFlash = concatBytes(
    Uint8Array.of(0x15),
    ethers.getBytes(WBTC),
    new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
    compressDirectScriptForV3(tryBypassMorphoViaFirstHopFlashSwap(v2Static, synthExec)!.script),
  );

  const usdcBytes = Buffer.from(USDC.slice(2), "hex");
  const ops = [0x62, 0x11, 0x0f, 0x1e, 0x5f, 0x54, 0x60, 0x24, 0x35, 0x02, 0x04, 0x80, 0x60, 0x60, 0x52, 0x60, 0x24, 0x52, 0x63, 0xa9, 0x05, 0x9c, 0xbb, 0x60, 0xe0, 0x1b, 0x5f, 0x52, 0x60, 0x64, 0x35, 0x60, 0x04, 0x52, 0x60, 0x20, 0x5f, 0x60, 0x44, 0x5f, 0x5f, 0x73, ...usdcBytes, 0x5a, 0xf1, 0x60, 0x48, 0x57, 0x5f, 0x5f, 0xfd, 0x5b, 0x60, 0x20, 0x60, 0x60, 0xf3];
  ops[ops.indexOf(0x57) - 1] = ops.indexOf(0x5b);
  const prioMockCodeHex = "0x" + Buffer.from(ops).toString("hex");
  const slotFor = (s: number, h: string) => ethers.solidityPackedKeccak256(["uint256", "uint256"], [h, s]);

  const simMainnet = async (script: Uint8Array) => {
    const res = await rpc("eth_simulateV1", [
      {
        blockStateCalls: [
          {
            blockOverrides: { baseFeePerGas: "0x0" },
            stateOverrides: {
              [synthOwner]: { balance: "0x56bc75e2d63100000" },
              [synthExec]: { code: v4Runtime.code },
              [PRIO_541]: { code: prioMockCodeHex, stateDiff: { ["0x" + "0".repeat(64)]: ethers.toBeHex(497_666_872n, 32) } },
              [USDC]: { stateDiff: { [slotFor(9, PRIO_541)]: ethers.toBeHex(50_000_000_000_000n, 32), [slotFor(9, synthExec)]: ethers.toBeHex(2n, 32) } },
              [WBTC]: { stateDiff: { [slotFor(0, synthExec)]: ethers.toBeHex(2n, 32) } },
            },
            calls: [{ from: synthOwner, to: synthExec, data: buildRawExecuteCalldata(script), gas: "0x200000" }],
          },
        ],
        validation: false,
        traceTransfers: false,
      },
      blk541.parentHash,
    ]);
    const c = res[0].calls[0];
    assert.equal(c.status, "0x1");
    return BigInt(c.gasUsed);
  };

  const mainnetRotatedWave1Gas = await simMainnet(v4RotatedWave1);
  const mainnetOrigWave2FlashGas = await simMainnet(origWave2LastFlash);
  console.log(
    `[BotVM v4 Mainnet 26654541] OrigWave2LastFlash=${mainnetOrigWave2FlashGas} (${origWave2LastFlash.length}B) vs v4RotatedFlashWave1=${mainnetRotatedWave1Gas} (${v4RotatedWave1.length}B, delta=${mainnetRotatedWave1Gas - mainnetOrigWave2FlashGas})`,
  );
  assert.ok(
    mainnetRotatedWave1Gas <= mainnetOrigWave2FlashGas + 2_000n,
    `Mainnet 26654541 Rotated Flash Wave 1 (${mainnetRotatedWave1Gas}) must be <= OrigWave2 LastFlash (${mainnetOrigWave2FlashGas}) + 2,000`,
  );
});
