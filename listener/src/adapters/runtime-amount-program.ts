import { ethers } from "ethers";
import { addressToBytes, concatBytes, uint24ToBytes, uint256ToBytes } from "../encoder.js";
import type { ActionAdapter, ResolvedPlanNode } from "../types.js";
import { assertExecutionRounding } from "../shared/executor/amount-rounding.js";

const HEX_DATA_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const LOWER_ADDR_RE = /^0x[0-9a-f]{40}$/;
const HEX_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
function fastBytes(data: string | Uint8Array): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (typeof data === "string" && HEX_DATA_RE.test(data)) {
    return Buffer.from(data.slice(2), "hex");
  }
  return ethers.getBytes(data);
}
const checksumAddressCache = new Map<string, string>();
function cachedGetAddress(addr: string): string {
  const hit = checksumAddressCache.get(addr);
  if (hit !== undefined) return hit;
  const checksum = ethers.getAddress(addr);
  if (checksumAddressCache.size >= 32_768) checksumAddressCache.clear();
  checksumAddressCache.set(addr, checksum);
  checksumAddressCache.set(checksum, checksum);
  return checksum;
}
function isValidAbiAddress(addr: unknown): addr is string {
  if (typeof addr !== "string") return false;
  if (LOWER_ADDR_RE.test(addr)) return true;
  if (!HEX_ADDR_RE.test(addr)) return false;
  try {
    cachedGetAddress(addr);
    return true;
  } catch {
    return false;
  }
}

/** Bounded protocol-neutral register program. r0 is the current leg's input.
 * Family modules own calldata, arithmetic and callback layout. No quote results
 * or amount-dependent off-chain reads are inputs to this format. */
export class RuntimeAmountProgram {
  private readonly parts: Uint8Array[] = [new Uint8Array([1])];
  private count = 0;
  private push(...parts: Uint8Array[]): this {
    if (++this.count > 128) throw new Error("runtime program instruction limit");
    this.parts.push(...parts); return this;
  }
  constant(dst: number, value: bigint): this {
    if (value < 0n || value > ethers.MaxUint256) throw new Error("runtime constant uint256");
    return this.push(new Uint8Array([0, reg(dst)]), uint256ToBytes(value));
  }
  math(op: "add" | "sub" | "mul" | "div" | "shr" | "and" | "neg" | "eq" | "min", dst: number, a: number, b = a): this {
    return this.push(new Uint8Array([2, ["add", "sub", "mul", "div", "shr", "and", "neg", "eq", "min"].indexOf(op), reg(dst), reg(a), reg(b)]));
  }
  equal(a: number, b: number): this { return this.push(new Uint8Array([3, reg(a), reg(b)])); }
  /** Explicit new-runtime encoding of an ordinary CALL, with no value,
   * register patches or callback frame. The default call() ABI is unchanged. */
  directCall(target: string, data: string | Uint8Array): this {
    const bytes = fastBytes(data);
    return this.push(new Uint8Array([10]), addressToBytes(target), uint24ToBytes(bytes.length), bytes);
  }
  /** Check a returned unsigned word, or the magnitude of a negative signed
   * word, without loading constants and temporary registers into the VM. */
  returnedFloor(offset: number, minimum: bigint, negative = false): this {
    if (minimum < 0n || minimum > ethers.MaxUint256) throw new Error("runtime return floor uint256");
    return this.push(new Uint8Array([11, negative ? 1 : 0]), uint24ToBytes(offset), uint256ToBytes(minimum));
  }
  load(dst: number, offset: number): this { return this.push(new Uint8Array([6, reg(dst)]), uint24ToBytes(offset)); }
  /** Current executor native balance, without an external RPC or helper call. */
  nativeBalance(dst: number): this {
    return this.push(new Uint8Array([5, reg(dst)]));
  }
  calldata(dst: number, offset: number): this {
    return this.push(new Uint8Array([7, reg(dst)]), uint24ToBytes(offset));
  }
  /** Error context only: no external reads, balances or state changes. Child
   * programs inherit it; callback programs carry their own authenticated tag. */
  diagnosticHop(index: number, flowHash: string): this {
    if (!Number.isInteger(index) || index < 0 || index >= 6 || !ethers.isHexString(flowHash, 32) || flowHash === ethers.ZeroHash) {
      throw new Error("runtime diagnostic context");
    }
    return this.push(new Uint8Array([9, index]), ethers.getBytes(flowHash));
  }
  allowance(token: string, spender: string, amountReg = 0, grant = ethers.MaxUint256): this {
    return this.push(new Uint8Array([4]), addressToBytes(token), addressToBytes(spender),
      new Uint8Array([reg(amountReg)]), uint256ToBytes(grant));
  }
  call(target: string, data: string | Uint8Array, input: {
    static?: boolean; valueReg?: number; patches?: readonly { offset: number; reg: number }[];
    callback?: { incomingOffset: number; outgoingOffset: number };
    /** Accept only a reverted call with this exact byte length. No value or
     * callback is permitted; the Family validates the returned ABI bytes. */
    revertBytes?: number;
  } = {}): this {
    const bytes = fastBytes(data), patches = input.patches ?? [];
    if (patches.length > 255 || patches.some(p => !Number.isSafeInteger(p.offset) || p.offset < 4 || p.offset + 32 > bytes.length)) {
      throw new Error("runtime call patch bounds");
    }
    if (input.static && (input.valueReg !== undefined || input.callback)) throw new Error("runtime static call configuration");
    if (input.revertBytes !== undefined && (!Number.isSafeInteger(input.revertBytes) ||
        input.revertBytes < 0 || input.revertBytes > 65536 || input.static ||
        input.valueReg !== undefined || input.callback)) throw new Error("runtime reverted call configuration");
    return this.push(new Uint8Array([1]), addressToBytes(target),
      new Uint8Array([input.revertBytes !== undefined ? 2 : input.static ? 1 : 0, input.valueReg === undefined ? 255 : reg(input.valueReg)]),
      uint24ToBytes(input.callback?.incomingOffset ?? 0), uint24ToBytes(input.callback?.outgoingOffset ?? 0),
      new Uint8Array([patches.length]),
      ...(input.revertBytes === undefined ? [] : [uint24ToBytes(input.revertBytes)]),
      ...patches.map(p => concatBytes(uint24ToBytes(p.offset), new Uint8Array([reg(p.reg)]))),
      uint24ToBytes(bytes.length), bytes);
  }
  bytes(): Uint8Array {
    const result = concatBytes(...this.parts);
    if (result.length <= 1 || result.length > 65536) throw new Error("runtime program size");
    return result;
  }
  /** Invocation-local registers; only r0 is returned. Quote programs are
   * transitively read-only, enforced by the VM rather than an emitter label. */
  run(program: string | Uint8Array, inputReg = 0, outputReg = 0, readOnly = false): this {
    const bytes = fastBytes(program);
    if (bytes.length < 2 || bytes.length > 65536 || bytes[0] !== 1) throw new Error("runtime subprogram shape");
    return this.push(new Uint8Array([8, reg(inputReg), reg(outputReg), readOnly ? 1 : 0]),
      uint24ToBytes(bytes.length), bytes);
  }
}
function reg(n: number): number {
  if (!Number.isInteger(n) || n < 0 || n >= 16) throw new Error("runtime register bounds");
  return n;
}
/** Prepend metadata inside the caller's existing child frame. Do not allocate
 * a second register frame merely to set a hop tag. At the instruction bound,
 * preserve the original scoped form instead of making a valid program fail. */
export function withRuntimeHopContext(index: number, flowHash: string, program: string | Uint8Array): Uint8Array {
  const tag = new RuntimeAmountProgram().diagnosticHop(index, flowHash);
  const bytes = fastBytes(program);
  const scoped = () => tag.run(bytes).bytes();
  if (bytes.length < 2 || bytes.length > 65536 || bytes[0] !== 1) return scoped();
  const u24 = (at: number) => bytes[at]! * 65536 + bytes[at + 1]! * 256 + bytes[at + 2]!;
  const fixed: Record<number, number> = { 0: 34, 2: 5, 3: 3, 4: 74, 5: 2, 6: 5, 7: 5, 9: 34, 11: 37 };
  let count = 0, cursor = 1;
  while (cursor < bytes.length) {
    if (++count >= 128) return scoped();
    const opcode = bytes[cursor]!;
    let size = fixed[opcode];
    if (opcode === 1) {
      if (cursor + 30 > bytes.length) return scoped();
      const mode = bytes[cursor + 21]!;
      if (mode > 2) return scoped();
      const sizeAt = cursor + 30 + (mode === 2 ? 3 : 0) + bytes[cursor + 29]! * 4;
      if (sizeAt + 3 > bytes.length) return scoped();
      size = sizeAt + 3 + u24(sizeAt) - cursor;
    } else if (opcode === 10) {
      if (cursor + 24 > bytes.length) return scoped();
      size = 24 + u24(cursor + 21);
    } else if (opcode === 8) {
      if (cursor + 7 > bytes.length) return scoped();
      size = 7 + u24(cursor + 4);
    }
    if (size === undefined || cursor + size > bytes.length) return scoped();
    cursor += size;
  }
  const prefix = tag.bytes();
  if (prefix.length + bytes.length - 1 > 65536) return scoped();
  return concatBytes(prefix, bytes.slice(1));
}
export function runtimeProgramScript(program: Uint8Array, amount = 0n): Uint8Array {
  return concatBytes(new Uint8Array([0x0e]), uint256ToBytes(amount), uint24ToBytes(program.length), program);
}
/** Explicit compiler backend for the call-only subset. Unsupported dynamic
 * operations reject here instead of silently fixing their runtime amounts. */
export function runtimeCallSequenceScript(program: Uint8Array): Uint8Array {
  if (program.length < 2 || program[0] !== 1) throw new Error("runtime call sequence shape");
  const u24 = (p: number) => program[p]! * 65536 + program[p + 1]! * 256 + program[p + 2]!;
  const chunks: Uint8Array[] = [new Uint8Array([2])];
  let p = 1, count = 0;
  while (p < program.length) {
    if (++count > 128) throw new Error("runtime call sequence limit");
    const op = program[p]!;
    let size = op === 9 ? 34 : op === 11 ? 37 : 0;
    if (op === 10) {
      if (p + 24 > program.length) throw new Error("runtime call sequence bounds");
      size = 24 + u24(p + 21);
    } else if (op === 1) {
      if (p + 33 > program.length || program[p + 21] !== 0 || program[p + 22] !== 255 || program[p + 29] !== 0
        || u24(p + 23) < 32 || u24(p + 26) < 32) throw new Error("runtime call sequence options");
      size = 33 + u24(p + 30);
    }
    if (!size || p + size > program.length) throw new Error("runtime call sequence unsupported operation");
    chunks.push(op === 1
      ? concatBytes(new Uint8Array([12]), program.slice(p + 1, p + 21), program.slice(p + 23, p + 29), program.slice(p + 30, p + size))
      : program.slice(p, p + size));
    p += size;
  }
  const compiled = concatBytes(...chunks);
  if (compiled.length > 65536) throw new Error("runtime call sequence size");
  // Version 2 cannot read r0. Do not transmit an unused 32-byte initial
  // amount or a second copy of the enclosing call's length.
  return concatBytes(new Uint8Array([0x0f]), compiled);
}
/** The quoted-construction path can execute the same Family runtime program
 * with its fixed trial input. This is data, not a second execution policy. */
export function encodeRuntimeAmountNode(node: ResolvedPlanNode, innerScript: Uint8Array): Uint8Array | null {
  const program = node.params.runtimeAmountProgram;
  if (program === undefined) return null;
  if (typeof program !== "string" || !ethers.isHexString(program, true) ||
      !program.startsWith("0x01") || program.length <= 4 || program.length > 2 + 65536 * 2 ||
      node.amount <= 0n || node.amount > ethers.MaxUint256 || node.children.length || innerScript.length) {
    throw new Error("runtime program node shape");
  }
  return runtimeProgramScript(ethers.getBytes(program), node.amount);
}

const TRANSFER = new ethers.Interface(["function transfer(address to,uint256 amount)"]);
const BALANCE = new ethers.Interface(["function balanceOf(address) view returns(uint256)"]);
/** The outer Family patches the callback's opening balance floor from a read
 * made BEFORE it releases output. Existing inventory cannot fund the prefix. */
export function runtimeDeferredPayment(input: {
  tokenOut: string; executor: string; paymentAmount: bigint; paymentProgram: string; debtOffset?: number;
  paymentInput?: "debt";
}): { script: Uint8Array; floorOffset: number; limitOffset: number } {
  const p = new RuntimeAmountProgram().constant(5, 0n)
    .call(input.tokenOut, BALANCE.encodeFunctionData("balanceOf", [input.executor]), { static: true }).load(6, 0)
    .math("sub", 7, 6, 5);
  if (input.debtOffset === undefined) p.constant(2, 0n).math("add", 1, 0, 2);
  else p.calldata(1, input.debtOffset);
  runtimePayment(p, 1, 2);
  p.constant(3, input.paymentAmount).run(input.paymentProgram, input.paymentInput === "debt" ? 1 : 3, 4).equal(4, 1);
  return { script: runtimeProgramScript(p.bytes()), floorOffset: 36 + 3, limitOffset: 1 };
}
export function runtimeDeferredOpeningFloor(p: RuntimeAmountProgram, tokenOut: string, executor: string, paymentAmount: bigint): void {
  p.call(tokenOut, BALANCE.encodeFunctionData("balanceOf", [executor]), { static: true }).load(13, 0)
    .constant(14, paymentAmount).math("add", 13, 13, 14);
}
/** Bind a protocol-decoded unsigned debt to this invocation's input cap once.
 * All payment forms and optional settlement-credit verification use that same
 * debt register. ABI decoding and protocol-specific sync/wrap steps stay owned
 * by the emitter; no additional chain reads or calls are introduced here. */
export function runtimePayment(program: RuntimeAmountProgram, debtReg: number, checkReg: number) {
  if (debtReg === 0 || checkReg === 0 || debtReg === checkReg) throw new Error("runtime payment registers");
  program.math("sub", checkReg, 0, debtReg);
  return {
    transfer(token: string, recipient: string): void {
      program.call(token, TRANSFER.encodeFunctionData("transfer", [recipient, 0n]), {
        patches: [{ offset: 36, reg: debtReg }],
      });
    },
    callValue(target: string, data: string): void {
      program.call(target, data, { valueReg: debtReg });
    },
    verifySettled(resultReg: number): void {
      if (resultReg === 0 || resultReg === debtReg) throw new Error("runtime settlement register");
      program.load(resultReg, 0).equal(resultReg, debtReg);
    },
  };
}
/** Generic bounded callback settlement. The owner declares the debt word's ABI
 * offset; the VM authenticates the callback scope and enforces this trial's cap.
 * r0 is patched by the enclosing call with the current working amount. */
export function runtimeCallbackPayment(token: string, recipient: string, debtOffset: number): {
  script: Uint8Array; limitOffset: number;
} {
  const program = new RuntimeAmountProgram().calldata(1, debtOffset);
  runtimePayment(program, 1, 2).transfer(token, recipient);
  return { script: runtimeProgramScript(program.bytes()), limitOffset: 1 };
}
export interface RuntimeAmountLeg {
  readonly actionAdapterId: string;
  readonly program: string;
  /** Positive actual debit bounded by the budget; retained input stays protected. */
  readonly inputMode?: "maximum";
  /** Optional, Family-owned settlement facts. These do not grant admission. */
  readonly settlement?: RuntimeSettlementCapabilities;
  readonly settlementRequest?: RuntimeSettlementRequest;
}
export interface RuntimeSettlementCapabilities {
  readonly quoteOutput?: true;
  readonly directOutput?: true;
  /** Can pay a bounded, fixed input and deliver the callback's actual debt
   * directly to its recipient. The receiving venue enforces credited payment. */
  readonly settleOutput?: true;
  /** Recipient of this leg's deferred input, not necessarily the pool address. */
  readonly deferredInput?: string;
  /** Accepts paymentInput=debt; absence retains measured-prefix settlement. */
  readonly deferredDebtInput?: true;
}
export type RuntimeSettlementRequest =
  | { readonly kind: "quote-output"; readonly recipient?: string }
  | { readonly kind: "direct-output"; readonly recipient: string }
  | { readonly kind: "settle-output"; readonly recipient: string; readonly amountIn: bigint }
  | { readonly kind: "deferred-input"; readonly paymentProgram: string; readonly paymentAmount: bigint;
      readonly paymentInput?: "debt" };

/** This route witness excludes its own diagnostic tags. The simulator also
 * checks the complete compiled execution input before trusting an envelope. */
let flowScratchBuf = Buffer.allocUnsafe(8192);

function writeUint256BE(buf: Uint8Array, offset: number, value: bigint): void {
  let v = value;
  for (let i = 31; i >= 0 && v > 0n; i--) {
    buf[offset + i] = Number(v & 0xffn);
    v >>= 8n;
  }
}

export function runtimeSettlementFlowHash(amount: bigint, minimumReturn: bigint,
  legs: readonly { tokenIn: string; tokenOut: string; program: string }[],
  keccakBytes: (bytes: Uint8Array) => string = ethers.keccak256): string {
  if (amount >= 0n && amount <= ethers.MaxUint256 && minimumReturn >= 0n && minimumReturn <= ethers.MaxUint256) {
    const n = legs.length;
    let valid = true;
    let tuplesTotal = 0;
    for (let i = 0; i < n; i++) {
      const l = legs[i];
      if (!l || !isValidAbiAddress(l.tokenIn) || !isValidAbiAddress(l.tokenOut) ||
          typeof l.program !== "string" || !HEX_DATA_RE.test(l.program)) {
        valid = false;
        break;
      }
      const progByteLen = (l.program.length - 2) >>> 1;
      const padded = (progByteLen + 31) & ~31;
      tuplesTotal += 128 + padded;
      if (tuplesTotal > 0x7fff_0000) {
        valid = false;
        break;
      }
    }
    if (valid) {
      const needed = 128 + n * 32 + tuplesTotal;
      if (flowScratchBuf.length < needed) {
        flowScratchBuf = Buffer.allocUnsafe(Math.max(needed, flowScratchBuf.length * 2));
      }
      flowScratchBuf.fill(0, 0, needed);
      writeUint256BE(flowScratchBuf, 0, amount);
      writeUint256BE(flowScratchBuf, 32, minimumReturn);
      flowScratchBuf.writeUInt32BE(96, 64 + 28);
      flowScratchBuf.writeUInt32BE(n >>> 0, 96 + 28);
      let headPos = 128;
      let bodyRel = n * 32;
      let bodyPos = 128 + n * 32;
      for (let i = 0; i < n; i++) {
        const l = legs[i]!;
        const progByteLen = (l.program.length - 2) >>> 1;
        const padded = (progByteLen + 31) & ~31;
        flowScratchBuf.writeUInt32BE(bodyRel >>> 0, headPos + 28);
        flowScratchBuf.write(l.tokenIn.slice(2), bodyPos + 12, 20, "hex");
        flowScratchBuf.write(l.tokenOut.slice(2), bodyPos + 44, 20, "hex");
        flowScratchBuf.writeUInt32BE(96, bodyPos + 64 + 28);
        flowScratchBuf.writeUInt32BE(progByteLen >>> 0, bodyPos + 96 + 28);
        if (progByteLen > 0) {
          flowScratchBuf.write(l.program.slice(2), bodyPos + 128, progByteLen, "hex");
        }
        headPos += 32;
        bodyRel += 128 + padded;
        bodyPos += 128 + padded;
      }
      return keccakBytes(flowScratchBuf.subarray(0, needed));
    }
  }
  return keccakBytes(ethers.getBytes(ethers.AbiCoder.defaultAbiCoder().encode(
    ["uint256", "uint256", "tuple(address tokenIn,address tokenOut,bytes program)[]"],
    [amount, minimumReturn, legs],
  )));
}
interface CachedRuntimeFlowTemplate {
  readonly legs: readonly {
    readonly tokenIn: string;
    readonly tokenOut: string;
    readonly tokenInChecksum: string;
    readonly tokenOutChecksum: string;
    readonly tokenInLower: string;
    readonly tokenOutLower: string;
    readonly program: string;
    readonly inputMode?: "maximum";
  }[];
  readonly maximumInputMask: number;
  readonly prefixRecords: readonly Uint8Array[];
  readonly lastAddrIn: Uint8Array;
  readonly lastAddrOut: Uint8Array;
  readonly lastLenBytes: Uint8Array;
  readonly lastProgBytes: Uint8Array;
  readonly touchesNativeEth: boolean;
  readonly routeTokens: readonly string[];
  readonly routeTokenChecksums: readonly string[];
}
const runtimeFlowTemplateCache = new Map<string, CachedRuntimeFlowTemplate>();

export const runtimeAmountFlowAdapter: ActionAdapter = {
  id: "runtime-amount-flow", isWrapper: false, field2Offset: null,
  descriptor: { adapterId: "runtime-amount-flow", lineage: "erc20-infra", edgeKind: null,
    action: "guard", canSendValue: false, leavesStandingPositionDefault: false },
  matchTrace: () => false,
  encode(node, executor) {
    if (typeof node.params.legs !== "string" || node.children.length || node.amount <= 0n) throw new Error("runtime flow shape");
    if (node.params.profitTailLegs !== undefined) {
      throw new Error("runtime flow profitTailLegs requires BotVM v4 dynamic lowering");
    }
    const tolerance = node.params.quoteToleranceRawUnits ?? 0n;
    if (typeof tolerance !== "bigint") throw new Error("runtime flow tolerance type");
    assertExecutionRounding(tolerance);
    const tokenInLower = node.tokenIn.toLowerCase();
    const tokenOutLower = node.tokenOut.toLowerCase();
    const cacheKey = `${tokenInLower}|${tokenOutLower}|${node.params.legs}`;
    const minimumReturn = node.params.minimumReturn;
    let template = runtimeFlowTemplateCache.get(cacheKey);
    if (!template) {
      const rawLegs = JSON.parse(node.params.legs) as { tokenIn: string; tokenOut: string; program: string; inputMode?: "maximum" }[];
      if (!Array.isArray(rawLegs) || !rawLegs.length || rawLegs.length > 6) throw new Error("runtime flow length");
      if (typeof minimumReturn !== "bigint" || minimumReturn < node.amount || minimumReturn > ethers.MaxUint256) {
        throw new Error("runtime flow return constraint");
      }
      let token = tokenInLower;
      let maximumInputMask = 0;
      const prefixRecords: Uint8Array[] = [];
      let lastAddrIn!: Uint8Array, lastAddrOut!: Uint8Array, lastLenBytes!: Uint8Array, lastProgBytes!: Uint8Array;
      const zero = ethers.ZeroAddress.toLowerCase();
      let touchesNativeEth = false;
      const normalizedLegs = rawLegs.map((leg, index) => {
        if (leg.inputMode !== undefined && leg.inputMode !== "maximum") throw new Error("runtime input mode");
        if (leg.inputMode === "maximum") maximumInputMask |= 1 << index;
        if (leg.tokenIn.toLowerCase() !== token || leg.tokenOut.toLowerCase() === token) throw new Error("runtime flow continuity");
        token = leg.tokenOut.toLowerCase();
        const bytes = fastBytes(leg.program);
        if (!bytes.length || bytes.length > 65536) throw new Error("runtime flow program bounds");
        const addrIn = addressToBytes(leg.tokenIn);
        const addrOut = addressToBytes(leg.tokenOut);
        const lenBytes = uint24ToBytes(bytes.length);
        if (index < rawLegs.length - 1) {
          prefixRecords.push(concatBytes(addrIn, addrOut, uint256ToBytes(1n), lenBytes, bytes));
        } else {
          lastAddrIn = addrIn;
          lastAddrOut = addrOut;
          lastLenBytes = lenBytes;
          lastProgBytes = bytes;
        }
        const inCs = cachedGetAddress(leg.tokenIn), outCs = cachedGetAddress(leg.tokenOut);
        const inLow = inCs.toLowerCase(), outLow = outCs.toLowerCase();
        if (inLow === zero || outLow === zero) touchesNativeEth = true;
        return {
          tokenIn: leg.tokenIn,
          tokenOut: leg.tokenOut,
          tokenInChecksum: inCs,
          tokenOutChecksum: outCs,
          tokenInLower: inLow,
          tokenOutLower: outLow,
          program: leg.program,
          ...(leg.inputMode === undefined ? {} : { inputMode: leg.inputMode }),
        };
      });
      if (token !== tokenInLower || token !== tokenOutLower) throw new Error("runtime flow not closed");
      const routeTokens = [...new Set(normalizedLegs.map(l => l.tokenInLower))];
      const routeTokenChecksums = routeTokens.map(cachedGetAddress);
      template = {
        legs: normalizedLegs,
        maximumInputMask,
        prefixRecords,
        lastAddrIn,
        lastAddrOut,
        lastLenBytes,
        lastProgBytes,
        touchesNativeEth,
        routeTokens,
        routeTokenChecksums,
      };
      if (runtimeFlowTemplateCache.size >= 1024) runtimeFlowTemplateCache.clear();
      runtimeFlowTemplateCache.set(cacheKey, template);
    } else {
      if (typeof minimumReturn !== "bigint" || minimumReturn < node.amount || minimumReturn > ethers.MaxUint256) {
        throw new Error("runtime flow return constraint");
      }
    }
    const { legs, maximumInputMask } = template;
    if (node.params.settlementProgram !== undefined) {
      if (typeof node.params.settlementProgram !== "string") throw new Error("runtime settlement program shape");
      const program = fastBytes(node.params.settlementProgram);
      if (program.length < 2 || program.length > 65536 || program[0] !== 1 ||
          maximumInputMask !== 0 && maximumInputMask !== 1 << (legs.length - 1)) throw new Error("runtime settlement program bounds");
      if (node.params.settlementEncoding !== undefined) {
        if (node.params.settlementEncoding !== "call-sequence-v2") throw new Error("runtime settlement encoding");
        return runtimeCallSequenceScript(program);
      }
      return runtimeProgramScript(program, node.amount);
    }
    // When any hop touches native ETH (ZeroAddress), emit a 0x0e RuntimeAmountProgram
    // using opcode 5 (nativeBalance) so the deployed RuntimeAmountKernel executes it natively.
    const zero = ethers.ZeroAddress.toLowerCase();
    if (template.touchesNativeEth) {
      const actor = cachedGetAddress(executor);
      const balanceCalldata = BALANCE.encodeFunctionData("balanceOf", [actor]);
      const { routeTokens, routeTokenChecksums } = template;
      const slotOf = (assetLower: string) => routeTokens.indexOf(assetLower) + 1;
      const readBal = (p: RuntimeAmountProgram, assetLower: string, assetChecksum: string, dst: number) =>
        assetLower === zero
          ? p.nativeBalance(dst)
          : p.call(assetChecksum, balanceCalldata, { static: true }).load(dst, 0);
      const flowHash = runtimeSettlementFlowHash(node.amount, minimumReturn, legs);
      const p = new RuntimeAmountProgram();
      routeTokens.forEach((assetLower, idx) => readBal(p, assetLower, routeTokenChecksums[idx]!, idx + 1));
      // r7 = beforeInput (starts at routeBalances[0]), routeBalances[0] -= amount (r0)
      p.constant(14, 0n).constant(15, 1n).math("add", 7, 1, 14).math("sub", 1, 1, 0);
      legs.forEach((leg, i) => {
        const inSlot = slotOf(leg.tokenInLower), outSlot = slotOf(leg.tokenOutLower);
        p.run(withRuntimeHopContext(i, flowHash, leg.program), 0, 8);
        readBal(p, leg.tokenInLower, leg.tokenInChecksum, 8);
        // spent (r9) = beforeInput (r7) - afterInput (r8); require spent >= 1 and spent <= amount (r0)
        p.math("sub", 9, 7, 8).math("sub", 10, 9, 15).math("sub", 10, 0, 9);
        if ((maximumInputMask & (1 << i)) === 0) {
          if (tolerance === 0n) p.equal(10, 14);
          else p.constant(11, tolerance).math("sub", 11, 11, 10);
        }
        // Protect unspent input (r10 = amount - spent) inside routeBalances[inSlot]
        p.math("add", inSlot, inSlot, 10);
        // Measure receipt: r0 = afterOut (r8) - routeBalances[outSlot]; beforeInput (r7) = afterOut (r8)
        readBal(p, leg.tokenOutLower, leg.tokenOutChecksum, 8).math("sub", 0, 8, outSlot).math("add", 7, 8, 14);
        const floor = i === legs.length - 1 ? minimumReturn : 1n;
        if (floor === 1n) p.math("sub", 11, 0, 15);
        else p.constant(11, floor).math("sub", 11, 0, 11);
      });
      for (let idx = 1; idx < routeTokens.length; idx++) {
        readBal(p, routeTokens[idx]!, routeTokenChecksums[idx]!, 8).math("sub", 9, 8, idx + 1);
        if (tolerance === 0n) p.equal(9, 14);
        else p.constant(11, tolerance).math("sub", 11, 11, 9);
      }
      return runtimeProgramScript(p.bytes(), node.amount);
    }
    const lastRecord = concatBytes(template.lastAddrIn, template.lastAddrOut, uint256ToBytes(minimumReturn), template.lastLenBytes, template.lastProgBytes);
    const data = concatBytes(uint256ToBytes(node.amount),
      new Uint8Array([legs.length | (Number(tolerance) << 7) | (maximumInputMask ? 0x40 : 0)]),
      maximumInputMask ? new Uint8Array([maximumInputMask]) : new Uint8Array(), ...template.prefixRecords, lastRecord);
    return concatBytes(new Uint8Array([0x0c]), uint24ToBytes(data.length), data);
  },
};

export const runtimeClaimExitFlowAdapter: ActionAdapter = {
  id: "runtime-claim-exit-flow",
  isWrapper: false,
  field2Offset: null,
  descriptor: {
    adapterId: "runtime-claim-exit-flow",
    lineage: "erc20-infra",
    edgeKind: null,
    action: "guard",
    canSendValue: false,
    leavesStandingPositionDefault: false,
  },
  matchTrace: () => false,
  encode(node, executor) {
    if (
      typeof node.params.claimProgram !== "string" ||
      typeof node.params.exitLegs !== "string" ||
      node.children.length > 0 ||
      node.amount !== 0n
    ) {
      throw new Error("runtime claim exit flow shape");
    }
    const tolerance = node.params.quoteToleranceRawUnits ?? 0n;
    if (typeof tolerance !== "bigint") throw new Error("runtime claim exit tolerance type");
    assertExecutionRounding(tolerance);
    const minimumReturn = node.params.minimumReturn;
    if (typeof minimumReturn !== "bigint" || minimumReturn < 1n || minimumReturn > ethers.MaxUint256) {
      throw new Error("runtime claim exit return constraint");
    }
    const claimProgramBytes = fastBytes(node.params.claimProgram);
    if (claimProgramBytes.length < 2 || claimProgramBytes.length > 65536 || claimProgramBytes[0] !== 1) {
      throw new Error("runtime claim exit claim program shape");
    }
    const rawExitLegs = JSON.parse(node.params.exitLegs) as {
      tokenIn: string;
      tokenOut: string;
      program: string;
      inputMode?: "maximum";
    }[];
    if (!Array.isArray(rawExitLegs) || rawExitLegs.length > 4) {
      throw new Error("runtime claim exit legs length");
    }
    const claimTokenCs = cachedGetAddress(node.tokenIn);
    const settlementTokenCs = cachedGetAddress(node.tokenOut);
    const claimTokenLower = claimTokenCs.toLowerCase();
    const settlementTokenLower = settlementTokenCs.toLowerCase();
    let expectedTokenLower = claimTokenLower;
    const exitLegs = rawExitLegs.map((leg) => {
      if (leg.inputMode !== undefined && leg.inputMode !== "maximum") {
        throw new Error("runtime claim exit input mode");
      }
      const inCs = cachedGetAddress(leg.tokenIn);
      const outCs = cachedGetAddress(leg.tokenOut);
      const inLower = inCs.toLowerCase();
      const outLower = outCs.toLowerCase();
      if (inLower !== expectedTokenLower || outLower === inLower) {
        throw new Error("runtime claim exit continuity");
      }
      expectedTokenLower = outLower;
      const bytes = fastBytes(leg.program);
      if (bytes.length < 2 || bytes.length > 65536 || bytes[0] !== 1) {
        throw new Error("runtime claim exit leg program bounds");
      }
      return {
        tokenIn: leg.tokenIn,
        tokenOut: leg.tokenOut,
        tokenInChecksum: inCs,
        tokenOutChecksum: outCs,
        tokenInLower: inLower,
        tokenOutLower: outLower,
        program: leg.program,
        inputMode: leg.inputMode,
      };
    });
    if (expectedTokenLower !== settlementTokenLower) {
      throw new Error("runtime claim exit settlement token mismatch");
    }

    const actor = cachedGetAddress(executor);
    const zero = ethers.ZeroAddress.toLowerCase();
    const balanceCalldata = BALANCE.encodeFunctionData("balanceOf", [actor]);
    const readBal = (p: RuntimeAmountProgram, assetLower: string, assetChecksum: string, dst: number) =>
      assetLower === zero
        ? p.nativeBalance(dst)
        : p.call(assetChecksum, balanceCalldata, { static: true }).load(dst, 0);

    const flowHash = runtimeSettlementFlowHash(
      0n,
      minimumReturn,
      [
        { tokenIn: claimTokenCs, tokenOut: claimTokenCs, program: node.params.claimProgram },
        ...exitLegs.map((leg) => ({
          tokenIn: leg.tokenIn,
          tokenOut: leg.tokenOut,
          program: leg.program,
        })),
      ],
    );
    const prog = new RuntimeAmountProgram();
    prog.constant(14, 0n).constant(15, 1n);
    prog.run(withRuntimeHopContext(0, flowHash, claimProgramBytes), 0, 0);
    // Require claimed surplus >= 1 (reverts underflow if r0 == 0).
    prog.math("sub", 11, 0, 15);

    if (exitLegs.length === 0) {
      if (minimumReturn > 1n) {
        prog.constant(11, minimumReturn).math("sub", 11, 0, 11);
      }
      return runtimeProgramScript(prog.bytes(), 0n);
    }

    for (let i = 0; i < exitLegs.length; i++) {
      const leg = exitLegs[i]!;
      readBal(prog, leg.tokenInLower, leg.tokenInChecksum, 7);
      readBal(prog, leg.tokenOutLower, leg.tokenOutChecksum, 6);
      prog.run(withRuntimeHopContext(i + 1, flowHash, leg.program), 0, 8);
      readBal(prog, leg.tokenInLower, leg.tokenInChecksum, 8);
      // spent (r9) = beforeIn (r7) - afterIn (r8); require 1 <= spent <= r0.
      prog.math("sub", 9, 7, 8).math("sub", 10, 9, 15).math("sub", 10, 0, 9);
      if (leg.inputMode !== "maximum") {
        if (tolerance === 0n) prog.equal(10, 14);
        else prog.constant(11, tolerance).math("sub", 11, 11, 10);
      }
      readBal(prog, leg.tokenOutLower, leg.tokenOutChecksum, 8);
      // actualOut (r0) = afterOut (r8) - beforeOut (r6); enforce hop minimum.
      prog.math("sub", 0, 8, 6);
      const floor = i === exitLegs.length - 1 ? minimumReturn : 1n;
      if (floor === 1n) prog.math("sub", 11, 0, 15);
      else prog.constant(11, floor).math("sub", 11, 0, 11);
    }
    return runtimeProgramScript(prog.bytes(), 0n);
  },
};
