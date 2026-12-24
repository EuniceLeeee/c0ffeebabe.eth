import { Interface, MaxUint256, ZeroAddress, getAddress, getBytes } from "ethers";
import { fastKeccak256Bytes, fastKeccak256Hex, fastKeccak256Utf8 } from "../fast-keccak.js";
import { RuntimeAmountProgram, runtimeProgramScript, runtimeSettlementFlowHash,
  withRuntimeHopContext } from "../../adapters/runtime-amount-program.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { RUNTIME_ERC20, RUNTIME_WRAP } from "../venues/runtime-execution.js";
import { effectiveInputPathHops } from "../effective-input-path-policy.js";

export interface StartupPrefixLeg {
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly program: string;
}
export interface StartupPrefixInput {
  readonly amount: bigint;
  /** The price snapshot's input preparation policy, not a separate funding cap. */
  readonly maxInputPathHops?: number;
  /** True when `legs[0]` is a preparatory Step-0 `WETH -> F` flash-entry seed leg. */
  readonly preparatorySeedLeg?: boolean;
  /** Original recorded input prefix, followed by the target operation. */
  readonly legs: readonly StartupPrefixLeg[];
}
export interface StartupPrefixReceipt {
  /** -1 is the initial native -> WETH seed; other indices identify actual legs. */
  readonly hop: number;
  readonly amountIn: bigint;
  /** Actual input-token debit; amountIn remains the available input budget. */
  readonly amountSpent: bigint;
  readonly amountOut: bigint;
}
export const STARTUP_RECEIPT_TOPIC = fastKeccak256Utf8("StartupPrefixReceipt(uint256,uint256,uint256,uint256)");
const DIAGNOSTIC_FLOW_SCRATCH = new Uint8Array(64);
const RECORD = new Interface(["function record(uint256 hop,uint256 amountIn,uint256 amountOut,uint256 amountSpent)"]);
const FAILURE = new Interface(["error RuntimeHopFailed(uint256 hop,address target,bytes32 flowHash,bytes reason,bytes32 proof)"]);
const FAILURE_SELECTOR = FAILURE.getError("RuntimeHopFailed")!.selector;
const HOP_AND_ADDRESS_PADDING = "0".repeat(64 + 24);
const REASON_OFFSET = "a0".padStart(64, "0");

/** Code-only observation overlay. Only the executor may emit a 4-word receipt.
 * No storage, balances, token calls or persistent contracts are introduced. */
function recorderCode(executor: string): string {
  const check = `3373${executor.slice(2)}146084361416`;
  const success = check.length / 2 + 9;
  return `0x${check}61${success.toString(16).padStart(4, "0")}5760006000fd` +
    `5b608060046000377f${STARTUP_RECEIPT_TOPIC.slice(2)}60806000a100`;
}

const WETH_CHECKSUM = getAddress(ADDR.WETH);
const DEPOSIT_CALLDATA = getBytes(RUNTIME_WRAP.encodeFunctionData("deposit"));
const RECORD_CALLDATA_BY_HOP = new Map<number, Uint8Array>();
function recordCalldataForHop(hop: number): Uint8Array {
  let cached = RECORD_CALLDATA_BY_HOP.get(hop);
  if (!cached) {
    cached = getBytes(RECORD.encodeFunctionData("record", [hop, 0n, 0n, 0n]));
    if (RECORD_CALLDATA_BY_HOP.size >= 64) RECORD_CALLDATA_BY_HOP.clear();
    RECORD_CALLDATA_BY_HOP.set(hop, cached);
  }
  return cached;
}
const startupActorCache = new Map<string, { actor: string; recorderCodeHex: string; balanceCalldata: Uint8Array }>();
const checksumCache = new Map<string, string>();
function fastChecksumAddress(addr: string): string {
  const hit = checksumCache.get(addr);
  if (hit !== undefined) return hit;
  const cs = getAddress(addr);
  if (checksumCache.size >= 8192) checksumCache.clear();
  checksumCache.set(addr, cs);
  checksumCache.set(cs, cs);
  return cs;
}
const HEX_PROGRAM_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const programHexBytesCache = new Map<string, { hex: string; bytes: Uint8Array }>();
function normalizedProgram(prog: string): { hex: string; bytes: Uint8Array } {
  const hit = programHexBytesCache.get(prog);
  if (hit !== undefined) return hit;
  let bytes: Uint8Array;
  let hex: string;
  if (typeof prog === "string" && HEX_PROGRAM_RE.test(prog)) {
    bytes = Buffer.from(prog.slice(2), "hex");
    hex = prog.toLowerCase();
  } else {
    bytes = getBytes(prog);
    hex = `0x${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex")}`;
  }
  const entry = { hex, bytes };
  if (programHexBytesCache.size >= 8192) programHexBytesCache.clear();
  programHexBytesCache.set(prog, entry);
  if (hex !== prog) programHexBytesCache.set(hex, entry);
  return entry;
}

/** One transaction, using the same Family-issued runtime legs and compiler as
 * live. Each next input is an actual receipt delta, never a quoted amount or
 * the executor's whole token balance. The independent old price table is not
 * mutated. This is an open-path diagnostic, not a profitable closed-loop plan. */
export function compileStartupPrefix(input: StartupPrefixInput, executor: string) {
  let actorInfo = startupActorCache.get(executor);
  if (!actorInfo) {
    const actorCs = getAddress(executor);
    actorInfo = {
      actor: actorCs,
      recorderCodeHex: recorderCode(actorCs),
      balanceCalldata: getBytes(RUNTIME_ERC20.encodeFunctionData("balanceOf", [actorCs])),
    };
    if (startupActorCache.size >= 64) startupActorCache.clear();
    startupActorCache.set(executor, actorInfo);
  }
  const { actor, recorderCodeHex, balanceCalldata } = actorInfo;
  const weth = WETH_CHECKSUM;
  const maxInputPathHops = effectiveInputPathHops(input.maxInputPathHops);
  const maxAllowedLegs = maxInputPathHops + 1 + (input.preparatorySeedLeg === true ? 1 : 0);
  const fundingContext = input.legs.length;
  if (actor === weth || actor === "0x0000000000000000000000000000000000000000" ||
      typeof input.amount !== "bigint" || input.amount <= 0n || input.amount > MaxUint256 ||
      input.legs.length > maxAllowedLegs) {
    throw new Error("invalid startup prefix input");
  }
  const legsWithBytes = input.legs.map(leg => {
    const p = normalizedProgram(leg.program);
    return {
      leg: Object.freeze({
        tokenIn: fastChecksumAddress(leg.tokenIn),
        tokenOut: fastChecksumAddress(leg.tokenOut),
        program: p.hex,
      }),
      bytes: p.bytes,
    };
  });
  const legs = legsWithBytes.map(x => x.leg);
  for (let i = 0; i < legsWithBytes.length; i++) {
    const { leg, bytes } = legsWithBytes[i]!;
    if (leg.tokenIn !== (i ? legs[i - 1]!.tokenOut : weth) || leg.tokenIn === leg.tokenOut ||
        leg.tokenIn === actor || leg.tokenOut === actor ||
        bytes[0] !== 1 || bytes.length < 2) {
      throw new Error("invalid startup prefix continuity or program");
    }
  }
  const flowHash = runtimeSettlementFlowHash(input.amount, 0n, legs, fastKeccak256Bytes);
  // Existing deployed executors accept a bounded diagnostic tag. Keep tag zero
  // and authenticate each logical hop with a distinct flow hash instead of
  // requiring new executor code when the price-path policy changes.
  for (let i = 0; i < 32; i++) {
    DIAGNOSTIC_FLOW_SCRATCH[i] = parseInt(flowHash.slice(2 + i * 2, 4 + i * 2), 16);
  }
  const diagnosticFlowHashes = Object.freeze([-1, ...legs.map((_, index) => index)]
    .map(index => {
      if (index < 0) {
        DIAGNOSTIC_FLOW_SCRATCH.fill(0xff, 32, 64);
      } else {
        DIAGNOSTIC_FLOW_SCRATCH.fill(0, 32, 64);
        let v = index;
        for (let pos = 63; v > 0 && pos >= 32; pos--) {
          DIAGNOSTIC_FLOW_SCRATCH[pos] = v & 0xff;
          v >>>= 8;
        }
      }
      return fastKeccak256Bytes(DIAGNOSTIC_FLOW_SCRATCH);
    }));
  const recorder = fastChecksumAddress(`0x${fastKeccak256Utf8(`startup-prefix-receipt:${actor}:${flowHash}`).slice(-40)}`);
  if (actor === recorder || weth === recorder || legs.some(leg => leg.tokenIn === recorder || leg.tokenOut === recorder)) {
    throw new Error("startup prefix recorder collision");
  }
  const readAssetBalance = (p: RuntimeAmountProgram, asset: string, reg: number) =>
    asset === ZeroAddress ? p.nativeBalance(reg) : p.call(asset, balanceCalldata, { static: true }).load(reg, 0);
  const emit = (p: RuntimeAmountProgram, hop: number, inputReg: number, outputReg: number, spentReg: number) => p.call(recorder,
    recordCalldataForHop(hop),
    { patches: [{ offset: 36, reg: inputReg }, { offset: 68, reg: outputReg }, { offset: 100, reg: spentReg }] });
  const program = new RuntimeAmountProgram().diagnosticHop(0, diagnosticFlowHashes[0]!)
    .call(weth, balanceCalldata, { static: true }).load(1, 0)
    .call(weth, DEPOSIT_CALLDATA, { valueReg: 0 })
    .call(weth, balanceCalldata, { static: true }).load(2, 0).math("sub", 2, 2, 1).equal(2, 0);
  emit(program, fundingContext, 0, 2, 0);
  legsWithBytes.forEach(({ leg, bytes }, index) => {
    const diagnosticFlowHash = diagnosticFlowHashes[index + 1]!;
    const p = new RuntimeAmountProgram().diagnosticHop(0, diagnosticFlowHash);
    readAssetBalance(p, leg.tokenIn, 1).math("sub", 1, 1, 0);
    readAssetBalance(p, leg.tokenOut, 2)
      .constant(7, 0n).math("add", 7, 0, 7)
      .run(withRuntimeHopContext(0, diagnosticFlowHash, bytes), 0, 3);
    readAssetBalance(p, leg.tokenIn, 4).math("sub", 4, 4, 1)
      .math("sub", 5, 7, 4);
    readAssetBalance(p, leg.tokenOut, 4).math("sub", 0, 4, 2);
    emit(p, index, 7, 0, 5);
    program.run(p.bytes(), 0, 0);
  });
  const scriptBytes = runtimeProgramScript(program.bytes(), input.amount);
  return Object.freeze({ amount: input.amount, maxInputPathHops, fundingContext, legs: Object.freeze(legs), flowHash,
    diagnosticFlowHashes, recorder,
    recorderCode: recorderCodeHex,
    scriptBytes,
    scriptHex: `0x${Buffer.from(scriptBytes.buffer, scriptBytes.byteOffset, scriptBytes.byteLength).toString("hex")}` });
}

export function startupPrefixReceipts(logs: unknown, compiled: ReturnType<typeof compileStartupPrefix>): readonly StartupPrefixReceipt[] {
  if (!Array.isArray(logs)) throw new Error("startup prefix receipts missing");
  const recorderLower = compiled.recorder.toLowerCase();
  const receipts: StartupPrefixReceipt[] = [];
  for (const log of logs) {
    if (!log || typeof log.address !== "string" || log.address.toLowerCase() !== recorderLower) continue;
    if (!Array.isArray(log.topics) || log.topics.length !== 1 || log.topics[0]?.toLowerCase() !== STARTUP_RECEIPT_TOPIC ||
        typeof log.data !== "string" || log.data.length !== 258 || !/^0x[0-9a-fA-F]{256}$/.test(log.data)) {
      throw new Error("invalid startup prefix receipt");
    }
    const hop = BigInt(`0x${log.data.slice(2, 66)}`);
    const amountIn = BigInt(`0x${log.data.slice(66, 130)}`);
    const amountOut = BigInt(`0x${log.data.slice(130, 194)}`);
    const amountSpent = BigInt(`0x${log.data.slice(194, 258)}`);
    const expectedHop = receipts.length === 0 ? compiled.fundingContext : receipts.length - 1;
    const expectedIn = receipts.at(-1)?.amountOut ?? compiled.amount;
    if (hop !== BigInt(expectedHop) || amountIn !== expectedIn || amountSpent > amountIn ||
        receipts.length === 0 && (amountOut !== compiled.amount || amountSpent !== compiled.amount)) {
      throw new Error("startup prefix receipt continuity mismatch");
    }
    receipts.push(Object.freeze({ hop: receipts.length === 0 ? -1 : expectedHop,
      amountIn, amountSpent, amountOut }));
  }
  if (receipts.length !== compiled.legs.length + 1) throw new Error("startup prefix receipt coverage mismatch");
  return Object.freeze(receipts);
}

/** Same authenticated production hop envelope. No guessed hop from strings,
 * selectors or an unauthenticated pool-supplied error. */
export function startupPrefixFailure(raw: string, errorData: unknown, key: string,
  compiled: ReturnType<typeof compileStartupPrefix>): { hop: number; callTarget: string; reason: string } | undefined {
  if (typeof errorData === "string" && errorData !== "0x" && raw !== "0x" && errorData.toLowerCase() !== raw.toLowerCase()) return;
  let data = raw === "0x" && typeof errorData === "string" ? errorData : raw;
  let result: { hop: number; callTarget: string; reason: string } | undefined;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key) || !/^0x[0-9a-fA-F]*$/.test(data)) return;
  data = data.toLowerCase();
  for (let depth = 0; depth < 8; depth++) {
    // RuntimeHopFailed has five head words and one dynamic tail. Enforce canonical
    // ABI layout directly so a batch of reverts needs no per-item ABI round trip.
    if (!data.startsWith(FAILURE_SELECTOR)) break;
    const body = data.slice(10);
    if (body.length < 384 || !body.startsWith(HOP_AND_ADDRESS_PADDING) ||
        body.slice(192, 256) !== REASON_OFFSET) break;
    const size = Number.parseInt(body.slice(320, 384), 16);
    if (!Number.isSafeInteger(size) || body.length !== 384 + Math.ceil(size / 32) * 64 ||
        /[^0]/.test(body.slice(384 + size * 2))) break;
    const flow = "0x" + body.slice(128, 192);
    const logicalHop = compiled.diagnosticFlowHashes.indexOf(flow) - 1;
    if (logicalHop < -1 || logicalHop >= compiled.legs.length) break;
    const reason = "0x" + body.slice(384, 384 + size * 2);
    // abi.encode(key, hop, target, flow, keccak256(reason)) consists of five static words.
    const expected = fastKeccak256Hex(key + body.slice(0, 192) + fastKeccak256Hex(reason).slice(2));
    if (expected.slice(2) !== body.slice(256, 320)) break;
    result = { hop: logicalHop, callTarget: "0x" + body.slice(88, 128), reason };
    data = reason;
  }
  return result;
}
