import { ethers } from "ethers";
import { ADDR } from "./constants/addresses.js";
import { buildExecuteCalldata } from "./executor/botvm-executor.js";
import { concatBytes, encodeAssertBalanceGte, encodeCallValue, uint24ToBytes, uint256ToBytes } from "../encoder.js";

export type BribePaymentMode = "gas-priority-fee" | "coinbase-transfer";

/** Arachnid's canonical deterministic CREATE2 proxy on Ethereum mainnet. */
export const CREATE2_DEPLOYER_ADDRESS = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
export const COINBASE_TIPPER_SALT =
  "0x36362d4745180758101c1be6f598bf3f14a562d5beebbf2a51a7bf8479eb989c";

/**
 * 16-byte ownerless, stateless coinbase forwarder:
 *   PUSH0 PUSH0 PUSH0 PUSH0 CALLVALUE COINBASE GAS CALL
 *   PUSH1 0x0e JUMPI PUSH0 PUSH0 REVERT JUMPDEST STOP
 * Forwards full available gas (unlike 2300-gas transfer) so smart-contract
 * builder feeRecipients (Titan, Beaverbuild, etc.) succeed, and reverts
 * atomically if block.coinbase rejects the ETH transfer.
 */
export const COINBASE_TIPPER_RUNTIME_HEX = "0x5f5f5f5f34415af1600e575f5ffd5b00";
export const COINBASE_TIPPER_INIT_HEX =
  "0x6010600a5f3960105ff35f5f5f5f34415af1600e575f5ffd5b00";
export const COINBASE_TIPPER_CREATE2_CALLDATA =
  COINBASE_TIPPER_SALT + COINBASE_TIPPER_INIT_HEX.slice(2);
export const COINBASE_TIPPER_ADDRESS = ethers.getCreate2Address(
  CREATE2_DEPLOYER_ADDRESS,
  COINBASE_TIPPER_SALT,
  ethers.keccak256(COINBASE_TIPPER_INIT_HEX),
);

/**
 * Measured gas delta for the legacy 0x0e execSubscript + CoinbaseTipper + Owner
 * native ETH sweep wrapper (~38.6k measured on mainnet block 26577017).
 */
export const COINBASE_SWEEP_GAS_OVERHEAD = 39_000n;

/**
 * Measured gas delta for BotVM v2 native opcode 0x10 delta-checked WETH.withdraw
 * + direct COINBASE CALL + Owner sweep (~14.5k-16.5k measured, no self-call or Tipper).
 */
export const NATIVE_COINBASE_SWEEP_GAS_OVERHEAD = 18_000n;

export const BOTVM_NATIVE_COINBASE_SWEEP_OPCODE = 0x10;
export const BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX = "424f54564d563210";
export const BOTVM_FAST_WETH_SWEEP_OPCODE = 0x12;
export const BOTVM_V3_FAST_OPCODES_MAGIC_HEX = "424f54564d563312";
export const BOTVM_DYN_CALL_OPCODE = 0x13;
export const BOTVM_DYN_CAPTURE_OPCODE = 0x14;
export const BOTVM_PROFIT_DELTA_GUARD_OPCODE = 0x15;
export const BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX = "424f54564d563415";
export const BOTVM_DYNAMIC_WETH_SWEEP_OPCODE = 0x17;
export const BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX = "424f54564d563517";
export const FAST_WETH_SWEEP_GAS_OVERHEAD = 15_000n;
/**
 * Mainnet-safe gas overhead for BotVM v5 opcode `0x17` (`DYNAMIC_WETH_SWEEP`:
 * pre/post WETH.balanceOf + WETH.withdraw on dust-seeded slot + LOG2(Withdrawal)
 * + 3 non-zero ETH transfers + dynamic gas/profit-sharing arithmetic + variance
 * buffer for Solidity 0.4.18 WETH9 & smart-contract builder coinbases).
 * Empirically measured on Anvil Osaka: ~20.3k (0x15 stripped) to ~22.0k (legacy
 * inner script), + ~0.5k Solidity 0.4.18 WETH9 + ~2.5k contract coinbase margin.
 * Ultra-thin trades below this threshold cleanly fall back to `gas-priority-fee` + `0x08`.
 */
export const DYNAMIC_WETH_SWEEP_GAS_OVERHEAD = 25_000n;
/**
 * Measured mainnet BotVM v3 gas overhead of appending trailing opcode `0x08`
 * (`ASSERT_BALANCE_GTE(WETH, preWeth + requiredProfit)`): 3,275 gas measured
 * (calldata + warm WETH.balanceOf + legacy handoff), rounded up to 3,500 gas.
 */
export const WETH_PROFIT_GUARD_GAS_OVERHEAD = 3_500n;
/**
 * Post-refund gas variance buffer applied when budgeting `gas-priority-fee`
 * bids and `0x08` minimum WETH profit floors so even at 99% bribe up to +2,000
 * gas of on-chain execution drift cannot turn a trade net-negative.
 */
export const PRIORITY_FEE_GAS_VARIANCE_BUFFER = 2_000n;

export function supportsBotVmNativeCoinbaseSweep(runtimeCodeHex: string | undefined): boolean {
  return (
    typeof runtimeCodeHex === "string" &&
    runtimeCodeHex.toLowerCase().includes(BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX)
  );
}

export function supportsBotVmV3FastOpcodes(runtimeCodeHex: string | undefined): boolean {
  return (
    typeof runtimeCodeHex === "string" &&
    runtimeCodeHex.toLowerCase().includes(BOTVM_V3_FAST_OPCODES_MAGIC_HEX)
  );
}

export function supportsBotVmV4DynamicOpcodes(runtimeCodeHex: string | undefined): boolean {
  return (
    typeof runtimeCodeHex === "string" &&
    runtimeCodeHex.toLowerCase().includes(BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX)
  );
}

export function supportsBotVmV5DynamicSweep(runtimeCodeHex: string | undefined): boolean {
  return (
    typeof runtimeCodeHex === "string" &&
    runtimeCodeHex.toLowerCase().includes(BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX)
  );
}

export function resolveCoinbaseSweepGasOverhead(
  nativeSweepSupported = false,
  fastV3SweepSupported = false,
  dynamicShareSweepSupported = false,
): bigint {
  if (dynamicShareSweepSupported) return DYNAMIC_WETH_SWEEP_GAS_OVERHEAD;
  if (fastV3SweepSupported) return FAST_WETH_SWEEP_GAS_OVERHEAD;
  return nativeSweepSupported ? NATIVE_COINBASE_SWEEP_GAS_OVERHEAD : COINBASE_SWEEP_GAS_OVERHEAD;
}

/** Optimistic floor for pruning only. Final simulation decides if a guard can be appended. */
export function minimumPaymentGasOverhead(mode: BribePaymentMode | undefined, profitToken: string): bigint {
  return canPayBribeViaCoinbase(mode, profitToken) ? WETH_PROFIT_GUARD_GAS_OVERHEAD : 0n;
}

/**
 * Lower bound on post-refund transaction gas from an inner child-CALL gas delta
 * (such as SolverBatchProbe). Under EIP-3529, end-of-transaction SSTORE clear
 * refunds can return at most 1/5 (20%) of total gas, which inner GAS deltas
 * cannot observe. Pre-final_sim pruning must use this lower bound so genuinely
 * profitable flash-loan / ERC20-clear routes are verified by standalone final_sim.
 */
export function minPostRefundGasUnits(batchProbeGas: bigint): bigint {
  return batchProbeGas > 0n ? (batchProbeGas * 4n + 4n) / 5n : 0n;
}

const BOTVM_EXECUTE_SELECTOR = "0x09c5eabe";
const BOTVM_EXECUTE_RAW_SELECTOR = ethers.id("executeRaw()").slice(0, 10).toLowerCase();
const BOTVM_SUBSCRIPT_SELECTOR = ethers.id("execSubscript(bytes)").slice(0, 10);
const MAX_UINT96 = (1n << 96n) - 1n;
export const MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI = MAX_UINT96;
export const MAX_DYNAMIC_WETH_SWEEP_GAS_U32 = (1n << 32n) - 1n;
export const MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI = (1n << 64n) - 1n;
export const MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS = 10_000n;

export function resolveBribePaymentMode(value: string | undefined): BribePaymentMode {
  if (
    value === undefined ||
    value === "" ||
    value === "gas-priority-fee" ||
    value === "priority-fee"
  ) {
    return "gas-priority-fee";
  }
  if (value === "coinbase" || value === "coinbase-transfer") {
    return "coinbase-transfer";
  }
  throw new Error("SEARCHER_BRIBE_MODE must be gas-priority-fee or coinbase");
}

export function canPayBribeViaCoinbase(
  mode: BribePaymentMode | undefined,
  profitToken: string | undefined,
): boolean {
  return (
    mode === "coinbase-transfer" &&
    typeof profitToken === "string" &&
    profitToken.toLowerCase() === ADDR.WETH.toLowerCase()
  );
}

function fastValidHexToBuffer(hex: string): Buffer | null {
  if (typeof hex !== "string" || hex.length < 4 || (hex.length & 1) !== 0) return null;
  if (hex.charCodeAt(0) !== 48 || hex.charCodeAt(1) !== 120) return null; // "0x"
  const body = hex.slice(2);
  const buf = Buffer.from(body, "hex");
  return buf.length * 2 === body.length ? buf : null;
}

export function decodeBotVmExecuteScript(executeCalldataHex: string): Uint8Array {
  const buf = fastValidHexToBuffer(executeCalldataHex);
  if (!buf) {
    throw new Error("invalid BotVM execute calldata hex");
  }
  if (buf.length < 4) {
    throw new Error("BotVM execute calldata shorter than 4-byte selector");
  }
  const selector = executeCalldataHex.slice(0, 10).toLowerCase();
  if (selector === BOTVM_EXECUTE_RAW_SELECTOR) {
    return new Uint8Array(buf.buffer, buf.byteOffset + 4, buf.byteLength - 4);
  }
  if (selector === BOTVM_EXECUTE_SELECTOR) {
    // Fast canonical ABI `execute(bytes)` unpack: 4B selector + 32B offset(0x20) + 32B len + bytes.
    if (buf.length >= 68 && buf[35] === 0x20) {
      let headerZero = true;
      for (let i = 4; i < 35; i++) {
        if (buf[i] !== 0) {
          headerZero = false;
          break;
        }
      }
      for (let i = 36; i < 64 && headerZero; i++) {
        if (buf[i] !== 0) {
          headerZero = false;
          break;
        }
      }
      if (headerZero) {
        const len =
          ((buf[64]! << 24) >>> 0) +
          (buf[65]! << 16) +
          (buf[66]! << 8) +
          buf[67]!;
        const paddedLen = (len + 31) & ~31;
        if (68 + paddedLen === buf.length) {
          return new Uint8Array(buf.buffer, buf.byteOffset + 68, len);
        }
      }
    }
    const [decoded] = ethers.AbiCoder.defaultAbiCoder().decode(
      ["bytes"],
      "0x" + executeCalldataHex.slice(10),
    );
    const fast = fastValidHexToBuffer(decoded);
    return fast ? new Uint8Array(fast.buffer, fast.byteOffset, fast.byteLength) : ethers.getBytes(decoded);
  }
  throw new Error(`unsupported BotVM execute selector ${selector}`);
}

function encodeRuntimeInvokeStatic(target: string, payloadHex: string): Uint8Array {
  const payload = ethers.getBytes(payloadHex);
  return concatBytes(
    Uint8Array.of(1),
    ethers.getBytes(target),
    Uint8Array.of(1, 255, 0, 0, 0, 0, 0, 0, 0),
    uint24ToBytes(payload.length),
    payload,
  );
}

function encodeRuntimeDirectCall(target: string, payloadHex: string): Uint8Array {
  const payload = ethers.getBytes(payloadHex);
  return concatBytes(
    Uint8Array.of(10),
    ethers.getBytes(target),
    uint24ToBytes(payload.length),
    payload,
  );
}

function encodeRuntimePatchedCall(
  target: string,
  payloadHex: string,
  patchOffset: number,
  regIndex: number,
): Uint8Array {
  const payload = ethers.getBytes(payloadHex);
  return concatBytes(
    Uint8Array.of(1),
    ethers.getBytes(target),
    Uint8Array.of(0, 255, 0, 0, 0, 0, 0, 0, 1),
    uint24ToBytes(patchOffset),
    Uint8Array.of(regIndex),
    uint24ToBytes(payload.length),
    payload,
  );
}

/**
 * Wraps an existing BotVM execute(bytes) / executeRaw() payload so that:
 *   1. Pre-arb WETH.balanceOf(botvm) is snapshotted into r[1].
 *   2. The original arbitrage script executes in an isolated execSubscript(bytes)
 *      frame (preserving exact calldata offsets, 0x0f headers, and 0x03 RETURN).
 *   3. Post-arb WETH.balanceOf(botvm) is read into r[2], and checked subtraction
 *      enforces (r[2] - r[1]) >= grossProfitWeth — guaranteeing pre-existing
 *      BotVM WETH inventory can never be consumed even if state moved.
 *   4. Exact grossProfitWeth is unwrapped via WETH.withdraw(grossProfitWeth).
 *   5. Exact bribeWei is forwarded to block.coinbase via CoinbaseTipper, and
 *      (grossProfitWeth - bribeWei) is swept in native ETH to ownerAddress
 *      (reimbursing base gas + delivering net profit directly to Owner EOA).
 */
export function buildCoinbaseSweepCalldata(input: {
  executeCalldataHex: string;
  botvmAddress: string;
  ownerAddress: string;
  grossProfitWeth: bigint;
  bribeWei: bigint;
  tipperAddress?: string;
}): {
  calldataHex: string;
  script: Uint8Array;
  ownerPayoutWei: bigint;
} {
  const { grossProfitWeth, bribeWei } = input;
  if (grossProfitWeth <= 0n || grossProfitWeth > MAX_UINT96) {
    throw new Error("coinbase sweep grossProfitWeth must be in (0, 2^96)");
  }
  if (bribeWei < 0n || bribeWei > grossProfitWeth) {
    throw new Error("coinbase sweep bribeWei must be in [0, grossProfitWeth]");
  }
  const botvm = ethers.getAddress(input.botvmAddress);
  const owner = ethers.getAddress(input.ownerAddress);
  const tipper = ethers.getAddress(input.tipperAddress ?? COINBASE_TIPPER_ADDRESS);
  const origScript = decodeBotVmExecuteScript(input.executeCalldataHex);

  const abi = ethers.AbiCoder.defaultAbiCoder();
  const balanceOfBotVm = "0x70a08231" + abi.encode(["address"], [botvm]).slice(2);
  const execSubscriptPayload =
    BOTVM_SUBSCRIPT_SELECTOR + abi.encode(["bytes"], [origScript]).slice(2);
  const withdrawTemplate = "0x2e1a7d4d" + "00".repeat(32);

  // RuntimeAmountKernel v1 slice: r[0] is initialized to outer 0x0e amount = grossProfitWeth.
  const runtimeProgram = concatBytes(
    Uint8Array.of(1),
    encodeRuntimeInvokeStatic(ADDR.WETH, balanceOfBotVm),
    Uint8Array.of(6, 1, 0, 0, 0),
    encodeRuntimeDirectCall(botvm, execSubscriptPayload),
    encodeRuntimeInvokeStatic(ADDR.WETH, balanceOfBotVm),
    Uint8Array.of(6, 2, 0, 0, 0),
    Uint8Array.of(2, 1, 3, 2, 1), // r[3] = r[2] - r[1] (reverts on underflow)
    Uint8Array.of(2, 1, 4, 3, 0), // r[4] = r[3] - r[0] (reverts if actualProfit < grossProfitWeth)
    encodeRuntimePatchedCall(ADDR.WETH, withdrawTemplate, 4, 0),
  );

  const ownerPayoutWei = grossProfitWeth - bribeWei;
  const segments: Uint8Array[] = [
    Uint8Array.of(0x0e),
    uint256ToBytes(grossProfitWeth),
    uint24ToBytes(runtimeProgram.length),
    runtimeProgram,
  ];
  if (bribeWei > 0n) {
    segments.push(encodeCallValue(tipper, bribeWei, new Uint8Array(0)));
  }
  if (ownerPayoutWei > 0n) {
    segments.push(encodeCallValue(owner, ownerPayoutWei, new Uint8Array(0)));
  }
  const script = concatBytes(...segments);
  return {
    calldataHex: buildExecuteCalldata(script),
    script,
    ownerPayoutWei,
  };
}

/**
 * Encodes BotVM v2 native coinbase sweep envelope (opcode 0x10):
 *   [0x10][bribeWei:12][grossProfitWeth:12][origScript...]
 * Executed in-place over calldata without execSubscript self-call or external
 * CoinbaseTipper contract hop, while enforcing (postWeth - preWeth) >= grossProfitWeth.
 */
export function buildNativeCoinbaseSweepCalldata(input: {
  executeCalldataHex: string;
  grossProfitWeth: bigint;
  bribeWei: bigint;
  useRawEntry?: boolean;
}): {
  calldataHex: string;
  script: Uint8Array;
  ownerPayoutWei: bigint;
} {
  const { grossProfitWeth, bribeWei } = input;
  if (grossProfitWeth <= 0n || grossProfitWeth > MAX_UINT96) {
    throw new Error("coinbase sweep grossProfitWeth must be in (0, 2^96)");
  }
  if (bribeWei < 0n || bribeWei > grossProfitWeth) {
    throw new Error("coinbase sweep bribeWei must be in [0, grossProfitWeth]");
  }
  const decoded = decodeBotVmExecuteScript(input.executeCalldataHex);
  const wethDelta = unwrapTopLevelProfitDeltaGuard(decoded, ADDR.WETH);
  const origScript = wethDelta ? wethDelta.innerScript : decoded;
  const bribe12 = uint256ToBytes(bribeWei).slice(20);
  const minProfit12 = uint256ToBytes(grossProfitWeth).slice(20);
  const script = concatBytes(
    Uint8Array.of(BOTVM_NATIVE_COINBASE_SWEEP_OPCODE),
    bribe12,
    minProfit12,
    origScript,
  );
  const calldataHex = input.useRawEntry
    ? BOTVM_EXECUTE_RAW_SELECTOR + ethers.hexlify(script).slice(2)
    : buildExecuteCalldata(script);
  return {
    calldataHex,
    script,
    ownerPayoutWei: grossProfitWeth - bribeWei,
  };
}

/**
 * Encodes BotVM v3 fast WETH sweep envelope (opcode 0x12):
 *   [0x12][bribeWei:12][minPostWeth:12][withdrawAmt:12][origScript...]
 * Skips the cold pre-arb WETH.balanceOf(this) call (~2,534 gas saved) while
 * enforcing postWeth >= preWethBalance + grossProfitWeth so pre-existing dust
 * is never touched, withdrawing exact grossProfitWeth, tipping coinbase, and
 * sweeping the remainder to owner.
 */
export function buildFastWethSweepCalldata(input: {
  executeCalldataHex: string;
  preWethBalance: bigint;
  grossProfitWeth: bigint;
  bribeWei: bigint;
  useRawEntry?: boolean;
}): {
  calldataHex: string;
  script: Uint8Array;
  ownerPayoutWei: bigint;
  minPostWeth: bigint;
} {
  const { preWethBalance, grossProfitWeth, bribeWei } = input;
  if (preWethBalance < 0n) {
    throw new Error("fast WETH sweep preWethBalance must be >= 0");
  }
  if (grossProfitWeth <= 0n || grossProfitWeth > MAX_UINT96) {
    throw new Error("fast WETH sweep grossProfitWeth must be in (0, 2^96)");
  }
  const minPostWeth = preWethBalance + grossProfitWeth;
  if (minPostWeth > MAX_UINT96) {
    throw new Error("fast WETH sweep minPostWeth exceeds uint96");
  }
  if (bribeWei < 0n || bribeWei > grossProfitWeth) {
    throw new Error("fast WETH sweep bribeWei must be in [0, grossProfitWeth]");
  }
  const decoded = decodeBotVmExecuteScript(input.executeCalldataHex);
  const wethDelta = unwrapTopLevelProfitDeltaGuard(decoded, ADDR.WETH);
  const origScript = wethDelta ? wethDelta.innerScript : decoded;
  const bribe12 = uint256ToBytes(bribeWei).slice(20);
  const minPost12 = uint256ToBytes(minPostWeth).slice(20);
  const withdraw12 = uint256ToBytes(grossProfitWeth).slice(20);
  const script = concatBytes(
    Uint8Array.of(BOTVM_FAST_WETH_SWEEP_OPCODE),
    bribe12,
    minPost12,
    withdraw12,
    origScript,
  );
  const calldataHex = input.useRawEntry
    ? BOTVM_EXECUTE_RAW_SELECTOR + ethers.hexlify(script).slice(2)
    : buildExecuteCalldata(script);
  return {
    calldataHex,
    script,
    ownerPayoutWei: grossProfitWeth - bribeWei,
    minPostWeth,
  };
}

export interface DynamicWethSweepParams {
  readonly gasBudgetFloorWei: bigint;
  readonly baseBilledGas: bigint;
  readonly expectedInnerGas: bigint;
  readonly minNetProfitWei: bigint;
  readonly shareBps: bigint;
}

/**
 * Encodes BotVM v5 dynamic WETH profit-sharing sweep envelope (opcode 0x17):
 *   [0x17:1][gasBudgetFloorWei:12][baseBilledGas:4][expectedInnerGas:4][minNetProfitWei:8][shareBps:2][origScript...]
 * Strips any top-level WETH `0x15` profit delta guard before wrapping so WETH
 * balances are never read twice.
 */
export function buildDynamicWethSweepCalldata(input: {
  readonly executeCalldataHex: string;
  readonly gasBudgetFloorWei: bigint;
  readonly baseBilledGas: bigint;
  readonly expectedInnerGas: bigint;
  readonly minNetProfitWei: bigint;
  readonly shareBps: bigint;
  readonly grossProfitWeth?: bigint;
  readonly bribeWei?: bigint;
  readonly useRawEntry?: boolean;
}): {
  readonly calldataHex: string;
  readonly script: Uint8Array;
  readonly ownerPayoutWei: bigint;
  readonly mode: "v5-dynamic-0x17";
} {
  const {
    executeCalldataHex,
    gasBudgetFloorWei,
    baseBilledGas,
    expectedInnerGas,
    minNetProfitWei,
    shareBps,
    grossProfitWeth,
    bribeWei,
  } = input;
  if (gasBudgetFloorWei < 0n || gasBudgetFloorWei > MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI) {
    throw new Error("dynamic WETH sweep gasBudgetFloorWei must be in [0, 2^96 - 1]");
  }
  if (baseBilledGas < 1n || baseBilledGas > MAX_DYNAMIC_WETH_SWEEP_GAS_U32) {
    throw new Error("dynamic WETH sweep baseBilledGas must be in [1, 2^32 - 1]");
  }
  if (expectedInnerGas < 0n || expectedInnerGas > MAX_DYNAMIC_WETH_SWEEP_GAS_U32) {
    throw new Error("dynamic WETH sweep expectedInnerGas must be in [0, 2^32 - 1]");
  }
  if (minNetProfitWei < 1n || minNetProfitWei > MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI) {
    throw new Error("dynamic WETH sweep minNetProfitWei must be in [1, 2^64 - 1]");
  }
  if (shareBps < 1n || shareBps > MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS) {
    throw new Error("dynamic WETH sweep shareBps must be in [1, 10000]");
  }
  const decoded = decodeBotVmExecuteScript(executeCalldataHex);
  const wethDelta = unwrapTopLevelProfitDeltaGuard(decoded, ADDR.WETH);
  const origScript = wethDelta ? wethDelta.innerScript : decoded;

  const gasBudgetFloor12 = uint256ToBytes(gasBudgetFloorWei).slice(20);
  const baseBilledGas4 = uint256ToBytes(baseBilledGas).slice(28);
  const expectedInnerGas4 = uint256ToBytes(expectedInnerGas).slice(28);
  const minNetProfit8 = uint256ToBytes(minNetProfitWei).slice(24);
  const shareBps2 = uint256ToBytes(shareBps).slice(30);

  const script = concatBytes(
    Uint8Array.of(BOTVM_DYNAMIC_WETH_SWEEP_OPCODE),
    gasBudgetFloor12,
    baseBilledGas4,
    expectedInnerGas4,
    minNetProfit8,
    shareBps2,
    origScript,
  );
  const resolvedRawEntry =
    input.useRawEntry ??
    (executeCalldataHex.slice(0, 10).toLowerCase() === BOTVM_EXECUTE_RAW_SELECTOR);
  const calldataHex = resolvedRawEntry
    ? BOTVM_EXECUTE_RAW_SELECTOR + ethers.hexlify(script).slice(2)
    : buildExecuteCalldata(script);

  let ownerPayoutWei: bigint;
  if (grossProfitWeth !== undefined && bribeWei !== undefined) {
    ownerPayoutWei = grossProfitWeth >= bribeWei ? grossProfitWeth - bribeWei : 0n;
  } else if (grossProfitWeth !== undefined) {
    if (grossProfitWeth > gasBudgetFloorWei) {
      const distributable = grossProfitWeth - gasBudgetFloorWei;
      const cap = distributable > minNetProfitWei ? distributable - minNetProfitWei : 0n;
      const rawBid = (distributable * shareBps) / MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS;
      const estBid = rawBid < cap ? rawBid : cap;
      ownerPayoutWei = grossProfitWeth - estBid;
    } else {
      ownerPayoutWei = 0n;
    }
  } else {
    ownerPayoutWei = gasBudgetFloorWei + minNetProfitWei;
  }

  return {
    calldataHex,
    script,
    ownerPayoutWei,
    mode: "v5-dynamic-0x17",
  };
}

export type WethSweepEncodingMode =
  | "v5-dynamic-0x17"
  | "v3-fast-0x12"
  | "v2-native-0x10"
  | "legacy-tipper"
  | "priority-fee-0x08";

const WETH_ADDR_BYTES = ethers.getBytes(ADDR.WETH);

export function unwrapTopLevelProfitDeltaGuard(
  script: Uint8Array,
  expectedToken?: string,
): {
  readonly tokenHex: string;
  readonly minProfit: bigint;
  readonly innerScript: Uint8Array;
} | null {
  if (script.length <= 33 || script[0] !== BOTVM_PROFIT_DELTA_GUARD_OPCODE) return null;
  const tokenHex = "0x" + Buffer.from(script.buffer, script.byteOffset + 1, 20).toString("hex").toLowerCase();
  if (expectedToken !== undefined && tokenHex !== expectedToken.toLowerCase()) return null;
  let minProfit = 0n;
  for (let i = 21; i < 33; i++) {
    minProfit = (minProfit << 8n) | BigInt(script[i]!);
  }
  return {
    tokenHex,
    minProfit,
    innerScript: script.subarray(33),
  };
}

export function hasTopLevelWethProfitDeltaGuard(executeCalldataHex: string): boolean {
  try {
    const script = decodeBotVmExecuteScript(executeCalldataHex);
    return unwrapTopLevelProfitDeltaGuard(script, ADDR.WETH) !== null;
  } catch {
    return false;
  }
}

export function patchProfitDeltaGuardCalldata(input: {
  readonly executeCalldataHex: string;
  readonly profitToken: string;
  readonly minProfitRaw: bigint;
  readonly useRawEntry?: boolean;
}): {
  readonly calldataHex: string;
  readonly script: Uint8Array;
  readonly patched: boolean;
  readonly minProfitRaw: bigint;
} {
  const { executeCalldataHex, profitToken, minProfitRaw } = input;
  const origScript = decodeBotVmExecuteScript(executeCalldataHex);
  const parsed = unwrapTopLevelProfitDeltaGuard(origScript, profitToken);
  if (!parsed || minProfitRaw <= 0n) {
    return { calldataHex: executeCalldataHex, script: origScript, patched: false, minProfitRaw: parsed?.minProfit ?? 0n };
  }
  const effectiveMin = minProfitRaw > MAX_UINT96 ? MAX_UINT96 : minProfitRaw < parsed.minProfit ? parsed.minProfit : minProfitRaw;
  const script = new Uint8Array(origScript);
  script.set(uint256ToBytes(effectiveMin).slice(20), 21);
  const resolvedRawEntry =
    input.useRawEntry ??
    (executeCalldataHex.slice(0, 10).toLowerCase() === BOTVM_EXECUTE_RAW_SELECTOR);
  const calldataHex = resolvedRawEntry
    ? BOTVM_EXECUTE_RAW_SELECTOR + ethers.hexlify(script).slice(2)
    : buildExecuteCalldata(script);
  return {
    calldataHex,
    script,
    patched: true,
    minProfitRaw: effectiveMin,
  };
}

function walkTopLevelDirectScriptForGuard(script: Uint8Array): {
  readonly appendable: boolean;
  readonly endsWithWethAssert: boolean;
} {
  if (script.length === 0) return { appendable: false, endsWithWethAssert: false };
  const u24 = (off: number) => ((script[off]! << 16) | (script[off + 1]! << 8) | script[off + 2]!) >>> 0;
  let ip = 0;
  let ops = 0;
  let lastOpWasWethAssert = false;
  while (ip < script.length) {
    if (++ops > 256) return { appendable: false, endsWithWethAssert: false };
    const op = script[ip++]!;
    lastOpWasWethAssert = false;
    if (op === 0x00) {
      if (ip + 23 > script.length) return { appendable: false, endsWithWethAssert: false };
      const len = u24(ip + 20);
      ip += 23 + len;
    } else if (op === 0x01) {
      if (ip + 35 > script.length) return { appendable: false, endsWithWethAssert: false };
      const len = u24(ip + 32);
      ip += 35 + len;
    } else if (op === 0x02 || op === 0x06) {
      ip += 3;
    } else if (op === 0x04 || op === 0x05 || op === 0x07) {
      // 0-byte payload
    } else if (op === 0x08) {
      if (ip + 52 > script.length) return { appendable: false, endsWithWethAssert: false };
      let isWeth = true;
      for (let k = 0; k < 20; k++) {
        if (script[ip + k] !== WETH_ADDR_BYTES[k]) {
          isWeth = false;
          break;
        }
      }
      lastOpWasWethAssert = isWeth;
      ip += 52;
    } else if (op === 0x0a) {
      ip += 104;
    } else if (op === 0x0e) {
      if (ip + 35 > script.length) return { appendable: false, endsWithWethAssert: false };
      const len = u24(ip + 32);
      ip += 35 + len;
    } else if (op === 0x11) {
      if (ip + 24 > script.length) return { appendable: false, endsWithWethAssert: false };
      const field2 = (script[ip]! << 8) | script[ip + 1]!;
      if (field2 === 0) return { appendable: false, endsWithWethAssert: false };
      const len = (script[ip + 22]! << 8) | script[ip + 23]!;
      ip += 24 + len;
    } else {
      // Reject 0x03 (top-level RETURN would skip trailing guard), 0x0f (unbounded envelope),
      // 0x10/0x12/0x17 (already wrapped in sweep), and any unknown opcode.
      return { appendable: false, endsWithWethAssert: false };
    }
    if (ip > script.length) return { appendable: false, endsWithWethAssert: false };
  }
  return { appendable: ip === script.length, endsWithWethAssert: lastOpWasWethAssert };
}

/**
 * Returns true iff `executeCalldataHex` is a top-level BotVM direct script to
 * which trailing opcode `0x08` (`ASSERT_BALANCE_GTE`) can be safely appended
 * without being skipped by a top-level `0x03 RETURN` or unbounded `0x0f`.
 */
export function canAppendWethProfitGuard(executeCalldataHex: string): boolean {
  try {
    const script = decodeBotVmExecuteScript(executeCalldataHex);
    if (unwrapTopLevelProfitDeltaGuard(script, ADDR.WETH) !== null) return true;
    return walkTopLevelDirectScriptForGuard(script).appendable;
  } catch {
    return false;
  }
}

export function hasTrailingWethProfitGuard(executeCalldataHex: string): boolean {
  try {
    const script = decodeBotVmExecuteScript(executeCalldataHex);
    const delta = unwrapTopLevelProfitDeltaGuard(script, ADDR.WETH);
    if (delta !== null) return delta.minProfit > 1n;
    const res = walkTopLevelDirectScriptForGuard(script);
    return res.appendable && res.endsWithWethAssert;
  } catch {
    return false;
  }
}

/**
 * Appends atomic BotVM opcode `0x08` (`ASSERT_BALANCE_GTE(WETH, preWeth + minProfitWeth)`)
 * for `gas-priority-fee` execution so:
 *   1. No `WETH.withdraw`, `COINBASE.call`, or owner ETH sweep runs (~12k–24k gas saved vs 0x12).
 *   2. Pre-existing Executor WETH inventory can never be consumed and WETH profit stays in Executor.
 *   3. Transaction atomically reverts on-chain if post-arb WETH gain < `minProfitWeth`.
 */
export function buildWethProfitGuardCalldata(input: {
  readonly executeCalldataHex: string;
  readonly preWethBalance: bigint;
  readonly minProfitWeth: bigint;
  readonly useRawEntry?: boolean;
}): {
  readonly calldataHex: string;
  readonly script: Uint8Array;
  readonly minPostWeth: bigint;
  readonly mode: "priority-fee-0x08";
} {
  const { executeCalldataHex, preWethBalance, minProfitWeth } = input;
  if (preWethBalance < 0n) {
    throw new Error("WETH profit guard preWethBalance must be >= 0");
  }
  if (minProfitWeth <= 0n) {
    throw new Error("WETH profit guard minProfitWeth must be > 0");
  }
  const origScript = decodeBotVmExecuteScript(executeCalldataHex);
  const deltaGuard = unwrapTopLevelProfitDeltaGuard(origScript, ADDR.WETH);
  if (deltaGuard !== null && minProfitWeth <= MAX_UINT96) {
    const patched = patchProfitDeltaGuardCalldata({
      executeCalldataHex,
      profitToken: ADDR.WETH,
      minProfitRaw: minProfitWeth,
      useRawEntry: input.useRawEntry,
    });
    return {
      calldataHex: patched.calldataHex,
      script: patched.script,
      minPostWeth: preWethBalance + patched.minProfitRaw,
      mode: "priority-fee-0x08",
    };
  }
  const walk = walkTopLevelDirectScriptForGuard(origScript);
  if (!walk.appendable) {
    throw new Error("executeCalldataHex is not eligible for trailing 0x08 WETH profit guard");
  }
  const minPostWeth = preWethBalance + minProfitWeth;
  if (minPostWeth >= 1n << 256n) throw new Error("WETH profit guard exceeds uint256");
  const script = concatBytes(origScript, encodeAssertBalanceGte(ADDR.WETH, minPostWeth));
  const resolvedRawEntry =
    input.useRawEntry ??
    (executeCalldataHex.slice(0, 10).toLowerCase() === BOTVM_EXECUTE_RAW_SELECTOR);
  const calldataHex = resolvedRawEntry
    ? BOTVM_EXECUTE_RAW_SELECTOR + ethers.hexlify(script).slice(2)
    : buildExecuteCalldata(script);
  return {
    calldataHex,
    script,
    minPostWeth,
    mode: "priority-fee-0x08",
  };
}

/**
 * Unified WETH coinbase-sweep encoder shared across BlockScan, OFA-Backrun, and Replay.
 * Automatically picks the optimal supported BotVM envelope:
 *   1. BotVM v5 `0x17` DYNAMIC_WETH_SWEEP when `dynamicShareSweepSupported` and valid
 *      `dynamicShareParams` are provided (~18.5k gas, on-chain profit-sharing resilient to drift).
 *   2. BotVM v3 `0x12` FAST_WETH_SWEEP when `fastV3SweepSupported` and `preWethBalance` is known
 *      (and `preWethBalance + grossProfitWeth <= uint96`), skipping cold pre-balance reads (~15k gas).
 *   3. BotVM v2 `0x10` NATIVE_COINBASE_SWEEP when `nativeSweepSupported || fastV3SweepSupported || dynamicShareSweepSupported` (~18k gas).
 *   4. Legacy external CoinbaseTipper envelope otherwise (~39k gas).
 */
export function canUseDynamicV5WethSweep(
  dynamicShareSweepSupported: boolean | undefined,
  params: DynamicWethSweepParams | undefined,
): params is DynamicWethSweepParams {
  return (
    dynamicShareSweepSupported === true &&
    params !== undefined &&
    params.gasBudgetFloorWei >= 0n &&
    params.gasBudgetFloorWei <= MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI &&
    params.baseBilledGas >= 1n &&
    params.baseBilledGas <= MAX_DYNAMIC_WETH_SWEEP_GAS_U32 &&
    params.expectedInnerGas >= 0n &&
    params.expectedInnerGas <= MAX_DYNAMIC_WETH_SWEEP_GAS_U32 &&
    params.minNetProfitWei >= 1n &&
    params.minNetProfitWei <= MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI &&
    params.shareBps >= 1n &&
    params.shareBps <= MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS
  );
}

export function canUseFastV3WethSweep(
  fastV3SweepSupported: boolean | undefined,
  preWethBalance: bigint | undefined,
  grossProfitWeth: bigint,
): preWethBalance is bigint {
  return (
    fastV3SweepSupported === true &&
    preWethBalance !== undefined &&
    preWethBalance >= 0n &&
    grossProfitWeth > 0n &&
    preWethBalance + grossProfitWeth <= MAX_UINT96
  );
}

export function buildOptimalWethSweepCalldata(input: {
  readonly executeCalldataHex: string;
  readonly botvmAddress: string;
  readonly ownerAddress: string;
  readonly grossProfitWeth: bigint;
  readonly bribeWei: bigint;
  readonly preWethBalance?: bigint;
  readonly nativeSweepSupported?: boolean;
  readonly fastV3SweepSupported?: boolean;
  readonly dynamicShareSweepSupported?: boolean;
  readonly dynamicShareParams?: DynamicWethSweepParams;
  readonly useRawEntry?: boolean;
  readonly tipperAddress?: string;
}): {
  readonly calldataHex: string;
  readonly script: Uint8Array;
  readonly ownerPayoutWei: bigint;
  readonly mode: WethSweepEncodingMode;
  readonly minPostWeth?: bigint;
} {
  const {
    executeCalldataHex,
    botvmAddress,
    ownerAddress,
    grossProfitWeth,
    bribeWei,
    preWethBalance,
    nativeSweepSupported = false,
    fastV3SweepSupported = false,
    dynamicShareSweepSupported = false,
    dynamicShareParams,
    useRawEntry,
    tipperAddress,
  } = input;
  const resolvedRawEntry =
    useRawEntry ??
    (executeCalldataHex.slice(0, 10).toLowerCase() === BOTVM_EXECUTE_RAW_SELECTOR);

  if (canUseDynamicV5WethSweep(dynamicShareSweepSupported, dynamicShareParams)) {
    return buildDynamicWethSweepCalldata({
      executeCalldataHex,
      ...dynamicShareParams,
      grossProfitWeth,
      bribeWei,
      useRawEntry: resolvedRawEntry,
    });
  }

  if (canUseFastV3WethSweep(fastV3SweepSupported, preWethBalance, grossProfitWeth)) {
    const fast = buildFastWethSweepCalldata({
      executeCalldataHex,
      preWethBalance,
      grossProfitWeth,
      bribeWei,
      useRawEntry: resolvedRawEntry,
    });
    return { ...fast, mode: "v3-fast-0x12" };
  }

  if (nativeSweepSupported || fastV3SweepSupported || dynamicShareSweepSupported) {
    const native = buildNativeCoinbaseSweepCalldata({
      executeCalldataHex,
      grossProfitWeth,
      bribeWei,
      useRawEntry: resolvedRawEntry,
    });
    return { ...native, mode: "v2-native-0x10" };
  }

  const legacy = buildCoinbaseSweepCalldata({
    executeCalldataHex,
    botvmAddress,
    ownerAddress,
    grossProfitWeth,
    bribeWei,
    tipperAddress,
  });
  return { ...legacy, mode: "legacy-tipper" };
}
