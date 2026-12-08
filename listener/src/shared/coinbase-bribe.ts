import { ethers } from "ethers";
import { ADDR } from "./constants/addresses.js";
import { buildExecuteCalldata } from "./executor/botvm-executor.js";
import { concatBytes, encodeCallValue, uint24ToBytes, uint256ToBytes } from "../encoder.js";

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

export function supportsBotVmNativeCoinbaseSweep(runtimeCodeHex: string | undefined): boolean {
  return (
    typeof runtimeCodeHex === "string" &&
    runtimeCodeHex.toLowerCase().includes(BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX)
  );
}

export function resolveCoinbaseSweepGasOverhead(nativeSweepSupported = false): bigint {
  return nativeSweepSupported ? NATIVE_COINBASE_SWEEP_GAS_OVERHEAD : COINBASE_SWEEP_GAS_OVERHEAD;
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

export function decodeBotVmExecuteScript(executeCalldataHex: string): Uint8Array {
  if (typeof executeCalldataHex !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(executeCalldataHex)) {
    throw new Error("invalid BotVM execute calldata hex");
  }
  if (executeCalldataHex.length < 10) {
    throw new Error("BotVM execute calldata shorter than 4-byte selector");
  }
  const selector = executeCalldataHex.slice(0, 10).toLowerCase();
  if (selector === BOTVM_EXECUTE_SELECTOR) {
    const [decoded] = ethers.AbiCoder.defaultAbiCoder().decode(
      ["bytes"],
      "0x" + executeCalldataHex.slice(10),
    );
    return ethers.getBytes(decoded);
  }
  if (selector === BOTVM_EXECUTE_RAW_SELECTOR) {
    return ethers.getBytes("0x" + executeCalldataHex.slice(10));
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
  const origScript = decodeBotVmExecuteScript(input.executeCalldataHex);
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
