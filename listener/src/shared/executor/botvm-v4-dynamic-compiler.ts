import { AbiCoder, MaxUint256, ZeroAddress, getBytes, hexlify, id as keccakId } from "ethers";
import { RuntimeAmountProgram, runtimeProgramScript } from "../../adapters/runtime-amount-program.js";
import {
  addressToBytes,
  concatBytes,
  encodeAssertBalanceGte,
  encodeCall,
  encodeCallCb,
  encodeCallValue,
  encodeDynCallV4,
  encodeDynCbNegIntV4,
  encodeDynCbUintV4,
  encodeDynConstV4,
  encodeDynDeltaBalV4,
  encodeDynSnapBalV4,
  encodeProfitDeltaGuardV4,
  uint128ToBytes,
  uint256ToBytes,
  V4_DYN_CAP_DEBT_BY_AMT,
  V4_DYN_CAP_RET_NEG_INT,
  V4_DYN_CAP_RET_UINT,
  V4_DYN_HAS_CB,
  V4_DYN_LOAD_CB_DEBT,
  V4_DYN_PATCH_1,
  V4_DYN_PATCH_2,
  V4_DYN_USE_VALUE,
} from "../../encoder.js";
import type { ResolvedPlanNode } from "../../types.js";
import { decodeBotVmExecuteScript, supportsBotVmV4DynamicOpcodes } from "../coinbase-bribe.js";

const ZERO_ADDR_LOWER = ZeroAddress.toLowerCase();
const WETH_MAINNET_LOWER = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const BOTVM_SUBSCRIPT_SELECTOR = keccakId("execSubscript(bytes)").slice(0, 10);
const MAX_UINT96 = (1n << 96n) - 1n;
const MAX_UINT128 = (1n << 128n) - 1n;
const TWO_POW_120 = 1n << 120n;
const TWO_POW_255 = 1n << 255n;
const HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;

export interface BotVmV4CompileOptions {
  readonly executorRuntimeCode?: string;
  readonly warmAllowances?: ReadonlySet<string>;
  readonly forceBotVmV4?: boolean;
}

interface ParsedFlowLeg {
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly program: string;
  readonly inputMode?: "maximum";
}

function fastHexBytes(hex: string): Uint8Array {
  if (
    typeof hex === "string" &&
    hex.length >= 2 &&
    (hex.length & 1) === 0 &&
    hex.charCodeAt(0) === 48 &&
    hex.charCodeAt(1) === 120
  ) {
    if (hex.length === 2) return new Uint8Array(0);
    const body = hex.slice(2);
    const buf = Buffer.from(body, "hex");
    if (buf.length * 2 === body.length) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return getBytes(hex);
}

function readU24(buf: Uint8Array, offset: number): number {
  return (buf[offset]! << 16) | (buf[offset + 1]! << 8) | buf[offset + 2]!;
}

function readU256(buf: Uint8Array, offset: number): bigint {
  let acc = 0n;
  for (let i = 0; i < 32; i++) {
    acc = (acc << 8n) | BigInt(buf[offset + i]!);
  }
  return acc;
}

function readAddressHex(buf: Uint8Array, offset: number): string {
  return "0x" + Buffer.from(buf.buffer, buf.byteOffset + offset, 20).toString("hex").toLowerCase();
}

function selectorHex(buf: Uint8Array): string {
  if (buf.length < 4) return "0x";
  return "0x" + Buffer.from(buf.buffer, buf.byteOffset, 4).toString("hex").toLowerCase();
}

function encodeEnsureAllowanceOp(
  token: string,
  spender: string,
  minAllowance: bigint,
  grantAmount = MaxUint256,
): Uint8Array {
  return concatBytes(
    Uint8Array.of(0x0a),
    addressToBytes(token),
    addressToBytes(spender),
    uint256ToBytes(minAllowance),
    uint256ToBytes(grantAmount),
  );
}

function encodeCompactCbDebtPayV4(input: {
  readonly payToken: string;
  readonly payRecipient: string;
  readonly callbackCallerPool: string;
  readonly debtCdOff: number;
  readonly capByDynAmt: boolean;
}): Uint8Array {
  if (input.debtCdOff >= 0 && input.debtCdOff <= 0xff) {
    const flags = input.capByDynAmt ? 0x80 : 0x00;
    if (input.payRecipient.toLowerCase() === input.callbackCallerPool.toLowerCase()) {
      // 24 bytes total -> fits in 1 single 32-byte ABI bytes word (vs 100B = 4 words)!
      return concatBytes(
        Uint8Array.of(0x14, 0x05, flags, input.debtCdOff),
        addressToBytes(input.payToken),
      );
    }
    return concatBytes(
      Uint8Array.of(0x14, 0x06, flags, input.debtCdOff),
      addressToBytes(input.payToken),
      addressToBytes(input.payRecipient),
    );
  }
  return encodeDynCallV4({
    flags: V4_DYN_LOAD_CB_DEBT | (input.capByDynAmt ? V4_DYN_CAP_DEBT_BY_AMT : 0) | V4_DYN_PATCH_1,
    target: input.payToken,
    retOff: input.debtCdOff,
    patch1: 36,
    payload: buildErc20TransferCalldata(input.payRecipient, 0n),
  });
}

function buildErc20TransferCalldata(to: string, amount: bigint): Uint8Array {
  return concatBytes(
    Uint8Array.of(0xa9, 0x05, 0x9c, 0xbb),
    new Uint8Array(12),
    addressToBytes(to),
    uint256ToBytes(amount),
  );
}

/**
 * Splices `newPayload` into an ABI-encoded trailing `bytes` argument whose raw byte data
 * starts at `outgoingOffset` (with its 32-byte length word at `outgoingOffset - 32`).
 */
function spliceTrailingAbiBytes(
  callData: Uint8Array,
  outgoingOffset: number,
  newPayload: Uint8Array,
): Uint8Array | null {
  if (outgoingOffset < 36 || outgoingOffset > callData.length) return null;
  const oldLen = Number(readU256(callData, outgoingOffset - 32));
  if (!Number.isSafeInteger(oldLen) || oldLen < 0 || outgoingOffset + oldLen > callData.length) return null;
  const oldPaddedEnd = outgoingOffset + ((oldLen + 31) & ~31);
  if (oldPaddedEnd !== callData.length) return null;
  const newPaddedLen = (newPayload.length + 31) & ~31;
  const out = new Uint8Array(outgoingOffset + newPaddedLen);
  out.set(callData.subarray(0, outgoingOffset - 32), 0);
  out.set(uint256ToBytes(BigInt(newPayload.length)), outgoingOffset - 32);
  out.set(newPayload, outgoingOffset);
  return out;
}

type SymVal =
  | { readonly kind: "const"; readonly value: bigint }
  | { readonly kind: "in_amt" }
  | { readonly kind: "ret_word"; readonly callIdx: number; readonly retOff: number }
  | { readonly kind: "ones_comp_ret"; readonly callIdx: number; readonly retOff: number }
  | { readonly kind: "neg_ret_word"; readonly callIdx: number; readonly retOff: number }
  | { readonly kind: "out_bal_before" }
  | { readonly kind: "out_bal_after" }
  | { readonly kind: "out_bal_delta" }
  | { readonly kind: "cb_word"; readonly cdOff: number }
  | { readonly kind: "ones_comp_cb"; readonly cdOff: number }
  | { readonly kind: "neg_cb_word"; readonly cdOff: number }
  | { readonly kind: "unknown" };

function evalConstMath(kind: number, a: bigint, b: bigint): bigint | null {
  if (kind === 0) {
    const r = a + b;
    return r <= MaxUint256 ? r : null;
  }
  if (kind === 1) return a >= b ? a - b : null;
  if (kind === 2) {
    const r = a * b;
    return r <= MaxUint256 ? r : null;
  }
  if (kind === 3) return b === 0n ? null : a / b;
  if (kind === 4) return b >= 256n ? 0n : a >> b;
  if (kind === 5) return a & b;
  if (kind === 6) return a === 0n ? 0n : a < TWO_POW_255 ? MaxUint256 - a + 1n : null;
  if (kind === 7) return a === b ? 1n : 0n;
  if (kind === 8) return a < b ? a : b;
  return null;
}

interface CallbackInnerSummary {
  readonly payToken: string;
  readonly payRecipient: string;
  readonly debtCdOff: number | null;
  readonly usesDirectInputAmt: boolean;
  readonly creditCbCapture: { readonly mode: "neg_int" | "uint"; readonly cdOff: number } | null;
}

function analyzeCallbackInnerProgram(
  innerProg: Uint8Array,
  expectedTokenInLower: string,
  seededRegs: ReadonlyMap<number, SymVal>,
): CallbackInnerSummary | null {
  if (innerProg.length < 2 || innerProg[0] !== 1) return null;
  const regs: SymVal[] = Array.from({ length: 16 }, (_, idx) =>
    seededRegs.get(idx) ?? (idx === 0 ? { kind: "in_amt" } : { kind: "const", value: 0n }),
  );
  const verifiedNegCb = new Set<number>();
  const verifiedPosCb = new Set<number>();
  let payment: { payToken: string; payRecipient: string; debtCdOff: number | null; usesDirectInputAmt: boolean } | null =
    null;

  let p = 1;
  let steps = 0;
  while (p < innerProg.length) {
    if (++steps > 128) return null;
    const op = innerProg[p++]!;
    if (op === 0) {
      if (p + 33 > innerProg.length) return null;
      const dst = innerProg[p++]!;
      const v = readU256(innerProg, p);
      p += 32;
      if (dst > 15) return null;
      // Preserve parent-seeded register if constant placeholder was patched from outer call
      if (!seededRegs.has(dst)) regs[dst] = { kind: "const", value: v };
    } else if (op === 2) {
      if (p + 4 > innerProg.length) return null;
      const kind = innerProg[p++]!;
      const dst = innerProg[p++]!;
      const a = innerProg[p++]!;
      const b = innerProg[p++]!;
      if (dst > 15 || a > 15 || b > 15) return null;
      const va = regs[a]!;
      const vb = regs[b]!;
      if (va.kind === "const" && vb.kind === "const") {
        const r = evalConstMath(kind, va.value, vb.value);
        regs[dst] = r !== null ? { kind: "const", value: r } : { kind: "unknown" };
      } else if (kind === 0 && va.kind === "ones_comp_cb" && vb.kind === "const" && vb.value === 1n) {
        regs[dst] = { kind: "neg_cb_word", cdOff: va.cdOff };
      } else if (kind === 0 && vb.kind === "ones_comp_cb" && va.kind === "const" && va.value === 1n) {
        regs[dst] = { kind: "neg_cb_word", cdOff: vb.cdOff };
      } else if (kind === 0 && va.kind === "in_amt" && vb.kind === "const" && vb.value === 0n) {
        regs[dst] = va;
      } else if (kind === 0 && vb.kind === "in_amt" && va.kind === "const" && va.value === 0n) {
        regs[dst] = vb;
      } else if (kind === 1 && va.kind === "const" && va.value === MaxUint256 && vb.kind === "cb_word") {
        regs[dst] = { kind: "ones_comp_cb", cdOff: vb.cdOff };
      } else if (kind === 6 && va.kind === "cb_word") {
        regs[dst] = { kind: "neg_cb_word", cdOff: va.cdOff };
      } else {
        if (kind === 1 && va.kind === "neg_cb_word" && vb.kind === "const" && vb.value === 1n) {
          verifiedNegCb.add(va.cdOff);
        } else if (kind === 1 && va.kind === "cb_word" && vb.kind === "const" && vb.value === 1n && va.cdOff >= 4) {
          verifiedPosCb.add(va.cdOff);
        }
        regs[dst] = { kind: "unknown" };
      }
    } else if (op === 3) {
      if (p + 2 > innerProg.length) return null;
      p += 2;
    } else if (op === 5) {
      if (p + 1 > innerProg.length) return null;
      const dst = innerProg[p++]!;
      if (dst > 15) return null;
      regs[dst] = { kind: "unknown" };
    } else if (op === 6) {
      if (p + 4 > innerProg.length) return null;
      const dst = innerProg[p]!;
      p += 4;
      if (dst > 15) return null;
      regs[dst] = { kind: "unknown" };
    } else if (op === 7) {
      if (p + 4 > innerProg.length) return null;
      const dst = innerProg[p++]!;
      const cdOff = readU24(innerProg, p);
      p += 3;
      if (dst > 15) return null;
      regs[dst] = { kind: "cb_word", cdOff };
    } else if (op === 9) {
      if (p + 33 > innerProg.length) return null;
      p += 33;
    } else if (op === 11) {
      if (p + 36 > innerProg.length) return null;
      p += 36;
    } else if (op === 1) {
      if (p + 29 > innerProg.length) return null;
      const target = readAddressHex(innerProg, p);
      const mode = innerProg[p + 20]!;
      const valueReg = innerProg[p + 21]!;
      const incoming = readU24(innerProg, p + 22);
      const patchCount = innerProg[p + 28]!;
      p += 29;
      if (mode === 2) return null;
      const patches: Array<{ offset: number; reg: number }> = [];
      if (p + patchCount * 4 + 3 > innerProg.length) return null;
      for (let i = 0; i < patchCount; i++) {
        patches.push({ offset: readU24(innerProg, p), reg: innerProg[p + 3]! });
        p += 4;
      }
      const len = readU24(innerProg, p);
      p += 3;
      if (p + len > innerProg.length) return null;
      const data = innerProg.subarray(p, p + len);
      p += len;
      if (mode === 1) continue; // ignore static balanceOf checks inside callback
      // Must be single simple ERC20.transfer(payRecipient, payAmt)
      if (payment !== null || incoming !== 0 || valueReg !== 255) return null;
      if (target !== expectedTokenInLower || len !== 68 || selectorHex(data) !== "0xa9059cbb") return null;
      const payRecipient = readAddressHex(data, 16);
      if (patches.length !== 1 || patches[0]!.offset !== 36 || patches[0]!.reg > 15) return null;
      const amtSym = regs[patches[0]!.reg]!;
      if (amtSym.kind === "cb_word") {
        payment = { payToken: target, payRecipient, debtCdOff: amtSym.cdOff, usesDirectInputAmt: false };
      } else if (amtSym.kind === "in_amt" || amtSym.kind === "const") {
        payment = { payToken: target, payRecipient, debtCdOff: null, usesDirectInputAmt: true };
      } else {
        return null;
      }
    } else {
      return null;
    }
  }

  if (!payment) return null;
  let creditCbCapture: CallbackInnerSummary["creditCbCapture"] = null;
  const negCandidates = [...verifiedNegCb].filter((off) => off !== payment!.debtCdOff && off >= 4 && off <= 0xffff);
  if (negCandidates.length === 1) {
    creditCbCapture = { mode: "neg_int", cdOff: negCandidates[0]! };
  } else {
    const posCandidates = [...verifiedPosCb].filter((off) => off !== payment!.debtCdOff && off >= 4 && off <= 0xffff);
    if (posCandidates.length === 1) {
      creditCbCapture = { mode: "uint", cdOff: posCandidates[0]! };
    }
  }

  return {
    ...payment,
    creditCbCapture,
  };
}

interface AnalyzedAllowanceOp {
  readonly kind: "allowance";
  readonly token: string;
  readonly spender: string;
  readonly minAmount: bigint;
  readonly grant: bigint;
}

interface AnalyzedDirectCallOp {
  readonly kind: "direct_call";
  readonly target: string;
  readonly value: { readonly kind: "const"; readonly value: bigint } | { readonly kind: "in_amt" };
  readonly dynPatches: readonly number[];
  readonly payload: Uint8Array; // mutable copy for recipient piping if selected
  readonly isPushTransferTo: string | null;
}

interface AnalyzedCallbackCallOp {
  readonly kind: "callback_call";
  readonly target: string;
  readonly incomingOffset: number;
  readonly outgoingOffset: number;
  readonly outerDynPatches: readonly number[];
  readonly outerPatchedCalldata: Uint8Array; // mutable copy before final callback splicing
  readonly cbSummary: CallbackInnerSummary;
}

type AnalyzedActionStep = AnalyzedAllowanceOp | AnalyzedDirectCallOp | AnalyzedCallbackCallOp;

interface AnalyzedLegPlan {
  readonly tokenInLower: string;
  readonly tokenOutLower: string;
  readonly inputMode?: "maximum";
  readonly isFirstHop: boolean;
  readonly fixedFirstHopAmount: bigint;
  readonly steps: AnalyzedActionStep[];
  readonly returnCapture:
    | { readonly mode: "uint" | "neg_int"; readonly stepIdx: number; readonly retOff: number }
    | { readonly mode: "delta_bal" };
  readonly canActAsHop0FlashSwap: boolean;
  dropLeadingPushTransfer: boolean;
}

function findSingleExecutorRecipientWordOffset(
  payload: Uint8Array,
  maxExclusiveOffset: number,
  executorLower: string,
  forbiddenOffsets: readonly number[],
): number | null {
  const execBytes = addressToBytes(executorLower);
  let foundOffset: number | null = null;
  const limit = Math.min(maxExclusiveOffset, payload.length);
  for (let off = 4; off + 32 <= limit; off += 32) {
    if (forbiddenOffsets.includes(off)) continue;
    let zeroPrefix = true;
    for (let z = 0; z < 12; z++) {
      if (payload[off + z] !== 0) {
        zeroPrefix = false;
        break;
      }
    }
    if (!zeroPrefix) continue;
    let match = true;
    for (let b = 0; b < 20; b++) {
      if (payload[off + 12 + b] !== execBytes[b]) {
        match = false;
        break;
      }
    }
    if (match) {
      if (foundOffset !== null) return null; // ambiguous (>= 2 occurrences such as sender + recipient)
      foundOffset = off;
    }
  }
  return foundOffset;
}

function analyzeLegForBotVmV4(input: {
  readonly leg: ParsedFlowLeg;
  readonly executorLower: string;
  readonly isFirstHop: boolean;
  readonly fixedFirstHopAmount: bigint;
  readonly warmAllowances?: ReadonlySet<string>;
}): AnalyzedLegPlan | null {
  const { leg, executorLower, isFirstHop, fixedFirstHopAmount, warmAllowances } = input;
  const tokenInLower = leg.tokenIn.toLowerCase();
  const tokenOutLower = leg.tokenOut.toLowerCase();
  const prog = fastHexBytes(leg.program);
  if (prog.length < 2 || prog[0] !== 1) return null;

  const regs: SymVal[] = Array.from({ length: 16 }, (_, idx) =>
    idx === 0
      ? isFirstHop
        ? { kind: "const", value: fixedFirstHopAmount }
        : { kind: "in_amt" }
      : { kind: "const", value: 0n },
  );

  const steps: AnalyzedActionStep[] = [];
  const verifiedUintReturns = new Map<number, number>();
  const verifiedNegIntReturns = new Map<number, number>();
  const hintUintReturns = new Map<number, number>();
  const hintNegIntReturns = new Map<number, number>();

  let actionCallCount = 0;
  let lastCallWasOutBalStatic = false;
  let lastActionStepIdx: number | null = null;

  const runSub = (buf: Uint8Array, depth: number): boolean => {
    if (depth > 3 || buf.length < 2 || buf[0] !== 1) return false;
    let p = 1;
    let count = 0;
    while (p < buf.length) {
      if (++count > 128) return false;
      const op = buf[p++]!;
      if (op === 0) {
        if (p + 33 > buf.length) return false;
        const dst = buf[p++]!;
        const v = readU256(buf, p);
        p += 32;
        if (dst > 15) return false;
        regs[dst] = { kind: "const", value: v };
      } else if (op === 2) {
        if (p + 4 > buf.length) return false;
        const kind = buf[p++]!;
        const dst = buf[p++]!;
        const a = buf[p++]!;
        const b = buf[p++]!;
        if (dst > 15 || a > 15 || b > 15) return false;
        const va = regs[a]!;
        const vb = regs[b]!;
        if (va.kind === "const" && vb.kind === "const") {
          const r = evalConstMath(kind, va.value, vb.value);
          if (r === null) return false;
          regs[dst] = { kind: "const", value: r };
        } else if (kind === 0 && va.kind === "in_amt" && vb.kind === "const" && vb.value === 0n) {
          regs[dst] = va;
        } else if (kind === 0 && vb.kind === "in_amt" && va.kind === "const" && va.value === 0n) {
          regs[dst] = vb;
        } else if (kind === 1 && va.kind === "in_amt" && vb.kind === "const" && vb.value === 0n) {
          regs[dst] = va;
        } else if ((kind === 2 || kind === 3) && va.kind === "in_amt" && vb.kind === "const" && vb.value === 1n) {
          regs[dst] = va;
        } else if (kind === 2 && vb.kind === "in_amt" && va.kind === "const" && va.value === 1n) {
          regs[dst] = vb;
        } else if (kind === 5 && va.kind === "in_amt" && vb.kind === "const" && vb.value === MaxUint256) {
          regs[dst] = va;
        } else if (kind === 1 && va.kind === "const" && va.value === MaxUint256 && vb.kind === "ret_word") {
          regs[dst] = { kind: "ones_comp_ret", callIdx: vb.callIdx, retOff: vb.retOff };
        } else if (kind === 0 && va.kind === "ones_comp_ret" && vb.kind === "const" && vb.value === 1n) {
          regs[dst] = { kind: "neg_ret_word", callIdx: va.callIdx, retOff: va.retOff };
        } else if (kind === 0 && vb.kind === "ones_comp_ret" && va.kind === "const" && va.value === 1n) {
          regs[dst] = { kind: "neg_ret_word", callIdx: vb.callIdx, retOff: vb.retOff };
        } else if (kind === 6 && va.kind === "ret_word") {
          regs[dst] = { kind: "neg_ret_word", callIdx: va.callIdx, retOff: va.retOff };
        } else if (kind === 1 && va.kind === "out_bal_after" && vb.kind === "out_bal_before") {
          regs[dst] = { kind: "out_bal_delta" };
        } else {
          if (kind === 1 && va.kind === "ret_word" && vb.kind === "const" && vb.value === TWO_POW_255) {
            verifiedNegIntReturns.set(va.callIdx, va.retOff);
          }
          regs[dst] = { kind: "unknown" };
        }
      } else if (op === 3) {
        if (p + 2 > buf.length) return false;
        const a = buf[p++]!;
        const b = buf[p++]!;
        if (a > 15 || b > 15) return false;
        const va = regs[a]!;
        const vb = regs[b]!;
        if (va.kind === "const" && vb.kind === "const" && va.value !== vb.value) return false;
        if (va.kind === "out_bal_delta" && vb.kind === "ret_word") {
          verifiedUintReturns.set(vb.callIdx, vb.retOff);
        } else if (vb.kind === "out_bal_delta" && va.kind === "ret_word") {
          verifiedUintReturns.set(va.callIdx, va.retOff);
        } else if (va.kind === "out_bal_delta" && vb.kind === "neg_ret_word") {
          verifiedNegIntReturns.set(vb.callIdx, vb.retOff);
        } else if (vb.kind === "out_bal_delta" && va.kind === "neg_ret_word") {
          verifiedNegIntReturns.set(va.callIdx, va.retOff);
        }
      } else if (op === 4) {
        if (p + 73 > buf.length) return false;
        const token = readAddressHex(buf, p);
        const spender = readAddressHex(buf, p + 20);
        const amountReg = buf[p + 40]!;
        const grant = readU256(buf, p + 41);
        p += 73;
        if (amountReg > 15) return false;
        const req = regs[amountReg]!;
        if (!warmAllowances?.has(`${token}:${spender}`)) {
          if (req.kind === "const") {
            if (req.value <= 0n) return false;
            steps.push({ kind: "allowance", token, spender, minAmount: req.value, grant });
          } else if (req.kind === "in_amt" && grant >= MAX_UINT128) {
            steps.push({ kind: "allowance", token, spender, minAmount: TWO_POW_120, grant });
          } else {
            return false;
          }
        }
      } else if (op === 5) {
        if (p + 1 > buf.length) return false;
        const dst = buf[p++]!;
        if (dst > 15) return false;
        if (tokenOutLower === ZERO_ADDR_LOWER) {
          regs[dst] = actionCallCount === 0 ? { kind: "out_bal_before" } : { kind: "out_bal_after" };
        } else {
          regs[dst] = { kind: "unknown" };
        }
      } else if (op === 6) {
        if (p + 4 > buf.length) return false;
        const dst = buf[p++]!;
        const offset = readU24(buf, p);
        p += 3;
        if (dst > 15) return false;
        if (lastCallWasOutBalStatic) {
          regs[dst] = actionCallCount === 0 ? { kind: "out_bal_before" } : { kind: "out_bal_after" };
        } else if (lastActionStepIdx !== null && offset <= 0xffff) {
          regs[dst] = { kind: "ret_word", callIdx: lastActionStepIdx, retOff: offset };
        } else {
          regs[dst] = { kind: "unknown" };
        }
      } else if (op === 7) {
        return false; // outer leg program cannot read callback calldata directly
      } else if (op === 8) {
        if (p + 6 > buf.length) return false;
        const inReg = buf[p++]!;
        const outReg = buf[p++]!;
        const readOnly = buf[p++]!;
        const len = readU24(buf, p);
        p += 3;
        if (p + len > buf.length || inReg > 15 || outReg > 15) return false;
        const sub = buf.subarray(p, p + len);
        p += len;
        if (readOnly === 1) {
          regs[outReg] = { kind: "unknown" };
          continue;
        }
        const savedIn = regs[inReg]!;
        if (savedIn.kind !== "const" && savedIn.kind !== "in_amt") return false;
        const snapshot = [...regs];
        regs[0] = savedIn;
        for (let r = 1; r < 16; r++) regs[r] = { kind: "const", value: 0n };
        if (!runSub(sub, depth + 1)) return false;
        const subOut = regs[0]!;
        for (let r = 0; r < 16; r++) regs[r] = snapshot[r]!;
        regs[outReg] = subOut;
      } else if (op === 9) {
        if (p + 33 > buf.length) return false;
        p += 33;
      } else if (op === 10) {
        if (p + 23 > buf.length) return false;
        const target = readAddressHex(buf, p);
        const len = readU24(buf, p + 20);
        p += 23;
        if (p + len > buf.length || len > 0xffff) return false;
        const payload = new Uint8Array(buf.subarray(p, p + len));
        p += len;
        const stepIdx = steps.length;
        steps.push({
          kind: "direct_call",
          target,
          value: { kind: "const", value: 0n },
          dynPatches: [],
          payload,
          isPushTransferTo: null,
        });
        actionCallCount++;
        lastCallWasOutBalStatic = false;
        lastActionStepIdx = stepIdx;
      } else if (op === 11) {
        if (p + 36 > buf.length) return false;
        const neg = buf[p]!;
        const off = readU24(buf, p + 1);
        const min = readU256(buf, p + 4);
        p += 36;
        if (lastActionStepIdx !== null && off <= 0xffff && min <= 1n) {
          if (neg === 1) hintNegIntReturns.set(lastActionStepIdx, off);
          else hintUintReturns.set(lastActionStepIdx, off);
        }
      } else if (op === 1) {
        if (p + 29 > buf.length) return false;
        const target = readAddressHex(buf, p);
        const mode = buf[p + 20]!;
        const valueReg = buf[p + 21]!;
        const incoming = readU24(buf, p + 22);
        const outgoing = readU24(buf, p + 25);
        const patchCount = buf[p + 28]!;
        p += 29;
        if (mode === 2) return false;
        if (p + patchCount * 4 + 3 > buf.length) return false;
        const patches: Array<{ offset: number; reg: number }> = [];
        for (let i = 0; i < patchCount; i++) {
          const offset = readU24(buf, p);
          const reg = buf[p + 3]!;
          p += 4;
          if (reg > 15) return false;
          patches.push({ offset, reg });
        }
        const len = readU24(buf, p);
        p += 3;
        if (p + len > buf.length) return false;
        const rawCalldata = buf.subarray(p, p + len);
        p += len;

        if (mode === 1) {
          lastActionStepIdx = null;
          lastCallWasOutBalStatic =
            patches.length === 0 &&
            target === tokenOutLower &&
            len === 36 &&
            selectorHex(rawCalldata) === "0x70a08231" &&
            readAddressHex(rawCalldata, 16) === executorLower;
          continue;
        }

        lastCallWasOutBalStatic = false;
        const callVal: AnalyzedDirectCallOp["value"] =
          valueReg === 255
            ? { kind: "const", value: 0n }
            : regs[valueReg]!.kind === "const"
              ? { kind: "const", value: (regs[valueReg] as { kind: "const"; value: bigint }).value }
              : regs[valueReg]!.kind === "in_amt"
                ? { kind: "in_amt" }
                : (null as never);
        if (!callVal) return false;

        if (incoming === 0) {
          if (len > 0xffff) return false;
          const patched = new Uint8Array(rawCalldata);
          const dynPatches: number[] = [];
          for (const patch of patches) {
            if (patch.offset < 4 || patch.offset + 32 > patched.length || patch.offset > 0xffff) return false;
            const pv = regs[patch.reg]!;
            if (pv.kind === "const") {
              patched.set(uint256ToBytes(pv.value), patch.offset);
            } else if (pv.kind === "in_amt") {
              patched.set(new Uint8Array(32), patch.offset);
              if (!dynPatches.includes(patch.offset)) dynPatches.push(patch.offset);
            } else {
              return false;
            }
          }
          if (dynPatches.length > 2) return false;
          if (callVal.kind === "const" && callVal.value > MAX_UINT96) return false;

          let isPushTransferTo: string | null = null;
          if (
            target === tokenInLower &&
            callVal.kind === "const" &&
            callVal.value === 0n &&
            patched.length === 68 &&
            selectorHex(patched) === "0xa9059cbb" &&
            (isFirstHop
              ? dynPatches.length === 0 && readU256(patched, 36) === fixedFirstHopAmount
              : dynPatches.length === 1 && dynPatches[0] === 36)
          ) {
            isPushTransferTo = readAddressHex(patched, 16);
          }

          const stepIdx = steps.length;
          steps.push({
            kind: "direct_call",
            target,
            value: callVal,
            dynPatches,
            payload: patched,
            isPushTransferTo,
          });
          actionCallCount++;
          lastActionStepIdx = stepIdx;
        } else {
          // Callback-bearing CALL (e.g. UniV3, PancakeV3, Algebra, Metric, Muffin)
          if (callVal.kind !== "const" || callVal.value !== 0n) return false;
          if (incoming > 0xffff || outgoing < 36 || outgoing > rawCalldata.length) return false;
          const scriptLen = Number(readU256(rawCalldata, outgoing - 32));
          if (!Number.isSafeInteger(scriptLen) || scriptLen < 38 || outgoing + scriptLen > rawCalldata.length) {
            return false;
          }
          const patched = new Uint8Array(rawCalldata);
          const outerDynPatches: number[] = [];
          const seededInnerRegs = new Map<number, SymVal>();

          for (const patch of patches) {
            if (patch.offset < 4 || patch.offset + 32 > patched.length) return false;
            const pv = regs[patch.reg]!;
            if (pv.kind !== "const" && pv.kind !== "in_amt") return false;
            if (patch.offset < outgoing - 32) {
              if (pv.kind === "const") {
                patched.set(uint256ToBytes(pv.value), patch.offset);
              } else {
                if (patch.offset > 0xffff) return false;
                patched.set(new Uint8Array(32), patch.offset);
                if (!outerDynPatches.includes(patch.offset)) outerDynPatches.push(patch.offset);
              }
            } else if (patch.offset >= outgoing) {
              const rel = patch.offset - outgoing;
              if (rel === 1) {
                seededInnerRegs.set(0, pv);
              } else if (rel >= 38) {
                // Inside innerProg: [0 (OP_CONST), reg, 32-byte value] -> value starts at innerOffset + 2
                const innerValOff = rel - 36;
                if (innerValOff >= 2 && patched[outgoing + 36 + innerValOff - 2] === 0) {
                  const dstReg = patched[outgoing + 36 + innerValOff - 1]!;
                  if (dstReg <= 15) seededInnerRegs.set(dstReg, pv);
                }
              }
              if (pv.kind === "const") patched.set(uint256ToBytes(pv.value), patch.offset);
            } else {
              return false;
            }
          }

          if (outerDynPatches.length > 1) return false;
          const nestedScript = patched.subarray(outgoing, outgoing + scriptLen);
          if (nestedScript[0] !== 0x0e) return false;
          const innerProgLen = readU24(nestedScript, 33);
          if (36 + innerProgLen !== nestedScript.length) return false; // reject trailing 0x03 multi-step unlocks -> 0x0e fallback
          const innerProg = nestedScript.subarray(36, 36 + innerProgLen);
          const cbSummary = analyzeCallbackInnerProgram(innerProg, tokenInLower, seededInnerRegs);
          if (!cbSummary) return false;
          if (leg.inputMode === "maximum" && cbSummary.debtCdOff === null) return false;

          const stepIdx = steps.length;
          steps.push({
            kind: "callback_call",
            target,
            incomingOffset: incoming,
            outgoingOffset: outgoing,
            outerDynPatches,
            outerPatchedCalldata: patched,
            cbSummary,
          });
          actionCallCount++;
          lastActionStepIdx = stepIdx;
        }
      } else {
        return false;
      }
    }
    return true;
  };

  if (!runSub(prog, 0) || actionCallCount === 0) return null;

  // Determine exact output capture mode from the final action step
  let lastCallStepIdx = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]!.kind !== "allowance") {
      lastCallStepIdx = i;
      break;
    }
  }
  if (lastCallStepIdx < 0) return null;

  let returnCapture: AnalyzedLegPlan["returnCapture"] = { mode: "delta_bal" };
  if (verifiedUintReturns.has(lastCallStepIdx)) {
    returnCapture = { mode: "uint", stepIdx: lastCallStepIdx, retOff: verifiedUintReturns.get(lastCallStepIdx)! };
  } else if (verifiedNegIntReturns.has(lastCallStepIdx)) {
    returnCapture = { mode: "neg_int", stepIdx: lastCallStepIdx, retOff: verifiedNegIntReturns.get(lastCallStepIdx)! };
  } else if (actionCallCount === 1 && hintNegIntReturns.has(lastCallStepIdx)) {
    returnCapture = { mode: "neg_int", stepIdx: lastCallStepIdx, retOff: hintNegIntReturns.get(lastCallStepIdx)! };
  } else if (
    actionCallCount === 1 &&
    hintUintReturns.has(lastCallStepIdx) &&
    steps[lastCallStepIdx]!.kind === "direct_call" &&
    (steps[lastCallStepIdx] as AnalyzedDirectCallOp).isPushTransferTo === null
  ) {
    returnCapture = { mode: "uint", stepIdx: lastCallStepIdx, retOff: hintUintReturns.get(lastCallStepIdx)! };
  }

  // Hop-0 Native Flash-Swap capability: single output-first callback_call with no pre-transfers,
  // exact-input OR `maximum` with readable callback debt word (`debtCdOff !== null`),
  // non-native ERC20 sides, and known callback output word.
  const canActAsHop0FlashSwap =
    steps.length === 1 &&
    steps[0]!.kind === "callback_call" &&
    (leg.inputMode === undefined || (leg.inputMode === "maximum" && steps[0]!.cbSummary.debtCdOff !== null)) &&
    tokenInLower !== ZERO_ADDR_LOWER &&
    tokenOutLower !== ZERO_ADDR_LOWER &&
    steps[0]!.cbSummary.creditCbCapture !== null;

  return {
    tokenInLower,
    tokenOutLower,
    ...(leg.inputMode !== undefined ? { inputMode: leg.inputMode } : {}),
    isFirstHop,
    fixedFirstHopAmount,
    steps,
    returnCapture,
    canActAsHop0FlashSwap,
    dropLeadingPushTransfer: false,
  };
}

/**
 * Fast (< 0.03 ms), zero-hardcode structural check used by shared Flash-First Cycle Rotation
 * (`BackrunRouteCompiler.resolveCycleFlashRotations`) to detect whether a candidate Hop-0 leg
 * supports zero-Morpho output-first exact-input flash-swap on BotVM v4.
 */
const hop0FlashCapCache = new Map<string, boolean>();
export function isHop0ExactInFlashCapableProgram(
  programHex: string,
  executor: string,
  inputMode?: "maximum",
): boolean {
  const execLower = executor.toLowerCase();
  const key = `${execLower}|${inputMode ?? "exact"}|${programHex}`;
  const hit = hop0FlashCapCache.get(key);
  if (hit !== undefined) return hit;
  // Dummy non-zero ERC20 endpoints to verify structural callback-swap shape
  let probeTokenIn = "0x00000000000000000000000000000000000000aa";
  try {
    // Extract actual payToken from inner callback 0xa9059cbb call so tokenIn matches leg's real payment token
    const prog = fastHexBytes(programHex);
    const u24 = (p: number) => readU24(prog, p);
    let p = 1;
    while (p < prog.length) {
      const op = prog[p++]!;
      if (op === 0 || op === 9) p += 33;
      else if (op === 2 || op === 6 || op === 7) p += 4;
      else if (op === 3) p += 2;
      else if (op === 4) p += 73;
      else if (op === 5) p += 1;
      else if (op === 8) p += 6 + u24(p + 3);
      else if (op === 10) p += 23 + u24(p + 20);
      else if (op === 11) p += 36;
      else if (op === 1) {
        const mode = prog[p + 20]!;
        const inc = readU24(prog, p + 22);
        const out = readU24(prog, p + 25);
        const pc = prog[p + 28]!;
        p += 29 + (mode === 2 ? 3 : 0) + pc * 4;
        const len = readU24(prog, p);
        p += 3;
        if (mode === 0 && inc > 0 && out >= 36 && out <= len) {
          const cd = prog.subarray(p, p + len);
          const sLen = Number(readU256(cd, out - 32));
          if (sLen >= 38 && out + sLen <= cd.length && cd[out] === 0x0e) {
            const inner = cd.subarray(out + 36, out + sLen);
            let ip = 1;
            while (ip < inner.length) {
              const iop = inner[ip++]!;
              if (iop === 0 || iop === 9) ip += 33;
              else if (iop === 2 || iop === 6 || iop === 7) ip += 4;
              else if (iop === 3) ip += 2;
              else if (iop === 4) ip += 73;
              else if (iop === 5) ip += 1;
              else if (iop === 8) ip += 6 + readU24(inner, ip + 3);
              else if (iop === 10) ip += 23 + readU24(inner, ip + 20);
              else if (iop === 11) ip += 36;
              else if (iop === 1) {
                const imode = inner[ip + 20]!;
                const ipc = inner[ip + 28]!;
                const itarget = readAddressHex(inner, ip);
                ip += 29 + (imode === 2 ? 3 : 0) + ipc * 4;
                const ilen = readU24(inner, ip);
                ip += 3 + ilen;
                if (imode === 0) {
                  probeTokenIn = itarget;
                  break;
                }
              } else break;
            }
          }
        }
        p += len;
      } else break;
    }
  } catch {
    return false;
  }
  const analyzed = analyzeLegForBotVmV4({
    leg: {
      tokenIn: probeTokenIn,
      tokenOut: "0x00000000000000000000000000000000000000bb",
      program: programHex,
      ...(inputMode !== undefined ? { inputMode } : {}),
    },
    executorLower: execLower,
    isFirstHop: true,
    fixedFirstHopAmount: 1_000_000n,
  });
  const ok = Boolean(analyzed?.canActAsHop0FlashSwap);
  if (hop0FlashCapCache.size >= 16_384) hop0FlashCapCache.clear();
  hop0FlashCapCache.set(key, ok);
  return ok;
}

function emitAnalyzedLeg(
  analyzed: AnalyzedLegPlan,
  captureOutput: boolean,
): Uint8Array | null {
  const chunks: Uint8Array[] = [];
  const needDeltaBal = captureOutput && analyzed.returnCapture.mode === "delta_bal";
  if (needDeltaBal) {
    chunks.push(encodeDynSnapBalV4(analyzed.tokenOutLower));
  }

  for (let sIdx = 0; sIdx < analyzed.steps.length; sIdx++) {
    const step = analyzed.steps[sIdx]!;
    if (sIdx === 0 && analyzed.dropLeadingPushTransfer && step.kind === "direct_call" && step.isPushTransferTo) {
      continue;
    }
    if (step.kind === "allowance") {
      chunks.push(encodeEnsureAllowanceOp(step.token, step.spender, step.minAmount, step.grant));
      continue;
    }

    const attachCap =
      captureOutput &&
      analyzed.returnCapture.mode !== "delta_bal" &&
      analyzed.returnCapture.stepIdx === sIdx
        ? analyzed.returnCapture
        : null;

    if (step.kind === "direct_call") {
      const capFlag =
        attachCap === null
          ? 0
          : attachCap.mode === "uint"
            ? V4_DYN_CAP_RET_UINT
            : V4_DYN_CAP_RET_NEG_INT;
      const useDynVal = step.value.kind === "in_amt";
      if (!useDynVal && step.dynPatches.length === 0 && capFlag === 0) {
        if (step.value.value === 0n) {
          chunks.push(encodeCall(step.target, step.payload));
        } else {
          chunks.push(encodeCallValue(step.target, step.value.value, step.payload));
        }
      } else if (!useDynVal && step.value.value > 0n) {
        // Static non-zero ETH value + dynamic calldata patch or return capture: not supported in 0x13 without USE_VALUE
        return null;
      } else {
        let flags = capFlag | (useDynVal ? V4_DYN_USE_VALUE : 0);
        let patch1 = 0;
        let patch2 = 0;
        if (step.dynPatches.length >= 1) {
          flags |= V4_DYN_PATCH_1;
          patch1 = step.dynPatches[0]!;
        }
        if (step.dynPatches.length >= 2) {
          flags |= V4_DYN_PATCH_2;
          patch2 = step.dynPatches[1]!;
        }
        chunks.push(
          encodeDynCallV4({
            flags,
            target: step.target,
            patch1,
            patch2,
            retOff: attachCap?.retOff ?? 0,
            payload: step.payload,
          }),
        );
      }
    } else {
      // callback_call
      const { cbSummary } = step;
      let cbBytes: Uint8Array;
      let patch2 = 0;
      let useOuterPatch2 = false;

      if (analyzed.inputMode === "maximum" && cbSummary.debtCdOff !== null) {
        const payOp = encodeCompactCbDebtPayV4({
          payToken: cbSummary.payToken,
          payRecipient: cbSummary.payRecipient,
          callbackCallerPool: step.target,
          debtCdOff: cbSummary.debtCdOff,
          capByDynAmt: true,
        });
        if (analyzed.isFirstHop) {
          cbBytes = concatBytes(
            encodeDynConstV4(analyzed.fixedFirstHopAmount <= MAX_UINT128 ? analyzed.fixedFirstHopAmount : MAX_UINT128),
            payOp,
          );
        } else {
          cbBytes = payOp;
        }
      } else if (analyzed.isFirstHop) {
        cbBytes = encodeCall(
          cbSummary.payToken,
          buildErc20TransferCalldata(cbSummary.payRecipient, analyzed.fixedFirstHopAmount),
        );
      } else {
        cbBytes = encodeCall(cbSummary.payToken, buildErc20TransferCalldata(cbSummary.payRecipient, 0n));
        // Inside encodeCall(token, transfer(to, 0)): [0x00:1][token:20][len=68:3][sel:4][to:32][amount:32] => amount @ 60
        patch2 = step.outgoingOffset + 60;
        useOuterPatch2 = true;
      }

      const spliced = spliceTrailingAbiBytes(step.outerPatchedCalldata, step.outgoingOffset, cbBytes);
      if (!spliced || spliced.length > 0xffff) return null;

      const capFlag =
        attachCap === null
          ? 0
          : attachCap.mode === "uint"
            ? V4_DYN_CAP_RET_UINT
            : V4_DYN_CAP_RET_NEG_INT;

      let flags = V4_DYN_HAS_CB | capFlag;
      let patch1 = 0;
      if (step.outerDynPatches.length === 1) {
        flags |= V4_DYN_PATCH_1;
        patch1 = step.outerDynPatches[0]!;
      }
      if (useOuterPatch2) {
        if (patch2 > 0xffff) return null;
        flags |= V4_DYN_PATCH_2;
      }

      if (flags === V4_DYN_HAS_CB) {
        chunks.push(encodeCallCb(step.incomingOffset, step.target, spliced));
      } else {
        chunks.push(
          encodeDynCallV4({
            flags,
            field2: step.incomingOffset,
            target: step.target,
            patch1,
            patch2: useOuterPatch2 ? patch2 : 0,
            retOff: attachCap?.retOff ?? 0,
            payload: spliced,
          }),
        );
      }
    }
  }

  if (needDeltaBal) {
    chunks.push(encodeDynDeltaBalV4(analyzed.tokenOutLower));
  }
  return concatBytes(...chunks);
}

function applyPoolToPoolDirectPiping(
  analyzedLegs: readonly (AnalyzedLegPlan | null)[],
  legs: readonly ParsedFlowLeg[],
  executorLower: string,
  hop0IsOuterFlash: boolean,
): void {
  for (let i = 0; i < analyzedLegs.length - 1; i++) {
    if (i === 0 && hop0IsOuterFlash) continue; // Keep outer Hop-0 flash-swap recipient == executor
    const cur = analyzedLegs[i];
    const next = analyzedLegs[i + 1];
    if (!cur || !next) continue;
    // Current hop must capture exact output via returndata (never executor balanceOf delta!)
    if (cur.returnCapture.mode === "delta_bal") continue;
    if (cur.tokenOutLower === ZERO_ADDR_LOWER || cur.tokenOutLower !== next.tokenInLower) continue;
    // Next hop's very first step must be a plain ERC20.transfer(pushReceiver, amountIn)
    const nextFirst = next.steps[0];
    if (!nextFirst || nextFirst.kind !== "direct_call" || !nextFirst.isPushTransferTo) continue;
    const pushReceiver = nextFirst.isPushTransferTo.toLowerCase();
    // Ensure next hop does not mention executor receipt or conflict with current hop's pool/tokens
    const curSwapStep = cur.steps[cur.returnCapture.stepIdx]!;
    if (curSwapStep.kind === "allowance") continue;
    if (
      pushReceiver === curSwapStep.target ||
      pushReceiver === cur.tokenInLower ||
      pushReceiver === cur.tokenOutLower ||
      pushReceiver === ZERO_ADDR_LOWER
    ) {
      continue;
    }

    if (curSwapStep.kind === "direct_call") {
      if (curSwapStep.isPushTransferTo !== null) continue;
      const recOff = findSingleExecutorRecipientWordOffset(
        curSwapStep.payload,
        curSwapStep.payload.length,
        executorLower,
        curSwapStep.dynPatches,
      );
      if (recOff === null) continue;
      curSwapStep.payload.set(addressToBytes(pushReceiver), recOff + 12);
      next.dropLeadingPushTransfer = true;
    } else if (curSwapStep.kind === "callback_call") {
      const recOff = findSingleExecutorRecipientWordOffset(
        curSwapStep.outerPatchedCalldata,
        curSwapStep.outgoingOffset - 32,
        executorLower,
        curSwapStep.outerDynPatches,
      );
      if (recOff === null) continue;
      curSwapStep.outerPatchedCalldata.set(addressToBytes(pushReceiver), recOff + 12);
      next.dropLeadingPushTransfer = true;
    }
  }
}

function legMentionsAddress(leg: ParsedFlowLeg, analyzed: AnalyzedLegPlan | null, addrLower: string): boolean {
  if (analyzed) {
    for (const s of analyzed.steps) {
      if (s.kind === "allowance" && (s.token === addrLower || s.spender === addrLower)) return true;
      if (s.kind === "direct_call" && (s.target === addrLower || s.isPushTransferTo === addrLower)) return true;
      if (s.kind === "callback_call" && (s.target === addrLower || s.cbSummary.payRecipient === addrLower)) return true;
    }
    return false;
  }
  return leg.program.toLowerCase().includes(addrLower.slice(2));
}

function parseOuterFundingWrapper(
  root: ResolvedPlanNode,
  flowNode: ResolvedPlanNode,
  legacyOuterScript: Uint8Array,
  warmAllowances?: ReadonlySet<string>,
): {
  readonly provider: string;
  readonly incomingOffset: number;
  readonly outgoingOffset: number;
  readonly callData: Uint8Array;
  readonly repaymentChunks: readonly Uint8Array[];
} | null {
  const repaymentChunks: Uint8Array[] = [];
  for (const child of root.children) {
    if (child === flowNode || child.adapterId === "assert-balance" || child.adapterId === "skip") continue;
    if (child.adapterId === "erc20-approve") {
      const spender = String(child.params.spender ?? "").toLowerCase();
      const token = child.target.toLowerCase();
      const minAllow = BigInt((child.params.minimumAllowance as bigint | string | number | undefined) ?? child.amount);
      const grant = BigInt((child.params.amount as bigint | string | number | undefined) ?? MaxUint256);
      if (!spender || !token) return null;
      if (!warmAllowances?.has(`${token}:${spender}`)) {
        repaymentChunks.push(encodeEnsureAllowanceOp(token, spender, minAllow, grant));
      }
    } else if (child.adapterId === "erc20-transfer") {
      const to = String(child.params.to ?? "");
      const amt = BigInt((child.params.amount as bigint | string | number | undefined) ?? child.amount);
      if (!to || amt <= 0n) return null;
      repaymentChunks.push(encodeCall(child.target, buildErc20TransferCalldata(to, amt)));
    } else {
      return null;
    }
  }

  // Case 1: selector-native-funding wrapper (0x0e [amount:32] [len:3] [0x01, optional 0x09, 0x01 CALL(...)])
  if (legacyOuterScript.length >= 40 && legacyOuterScript[0] === 0x0e) {
    const progLen = readU24(legacyOuterScript, 33);
    if (36 + progLen === legacyOuterScript.length) {
      const prog = legacyOuterScript.subarray(36);
      if (prog.length >= 2 && prog[0] === 1) {
        let p = 1;
        while (p < prog.length) {
          const op = prog[p++]!;
          if (op === 9) {
            if (p + 33 > prog.length) break;
            p += 33;
            continue;
          }
          if (op === 1 && p + 29 <= prog.length) {
            const provider = readAddressHex(prog, p);
            const mode = prog[p + 20]!;
            const valueReg = prog[p + 21]!;
            const incomingOffset = readU24(prog, p + 22);
            const outgoingOffset = readU24(prog, p + 25);
            const patchCount = prog[p + 28]!;
            p += 29;
            if (mode === 0 && valueReg === 255 && incomingOffset > 0 && outgoingOffset >= 36 && patchCount === 0 && p + 3 <= prog.length) {
              const len = readU24(prog, p);
              p += 3;
              if (p + len === prog.length) {
                return {
                  provider,
                  incomingOffset,
                  outgoingOffset,
                  callData: prog.subarray(p, p + len),
                  repaymentChunks,
                };
              }
            }
          }
          break;
        }
      }
    }
  }

  // Case 2: legacy direct wrapper [0x02 SET_FIELD2(f2:3)] [0x00 CALL(provider:20, len:3, data:len)] [0x05 CLEAR_STATE]
  if (
    legacyOuterScript.length >= 29 &&
    legacyOuterScript[0] === 0x02 &&
    legacyOuterScript[4] === 0x00 &&
    legacyOuterScript[legacyOuterScript.length - 1] === 0x05
  ) {
    const incomingOffset = readU24(legacyOuterScript, 1);
    const provider = readAddressHex(legacyOuterScript, 5);
    const len = readU24(legacyOuterScript, 25);
    if (28 + len + 1 === legacyOuterScript.length && incomingOffset > 0 && incomingOffset <= 0xffff) {
      const callData = legacyOuterScript.subarray(28, 28 + len);
      // Locate trailing ABI bytes slot (`flashLoan(address,uint256,bytes)` -> outgoingOffset = 132)
      for (let head = 4; head + 32 <= Math.min(callData.length, 260); head += 32) {
        const rel = readU256(callData, head);
        if (rel >= 32n && rel <= BigInt(callData.length)) {
          const outOff = 4 + Number(rel) + 32;
          if (outOff >= 36 && outOff <= callData.length) {
            const bLen = Number(readU256(callData, outOff - 32));
            if (Number.isSafeInteger(bLen) && outOff + ((bLen + 31) & ~31) === callData.length) {
              return { provider, incomingOffset, outgoingOffset: outOff, callData, repaymentChunks };
            }
          }
        }
      }
    }
  }

  return null;
}

function scriptContainsV4DynamicOps(buf: Uint8Array, depth = 0): boolean {
  if (depth > 2 || buf.length === 0) return false;
  let pos = 0;
  if (buf[0] === 0x12 && buf.length > 37) pos = 37;
  else if (buf[0] === 0x17 && buf.length > 31) pos = 31;
  else if (buf[0] === 0x10 && buf.length > 25) pos = 25;

  while (pos < buf.length) {
    const op = buf[pos]!;
    if (op === 0x13 || op === 0x14 || op === 0x15) return true;
    if (op === 0x00) {
      if (pos + 24 > buf.length) return false;
      pos += 24 + readU24(buf, pos + 21);
    } else if (op === 0x01) {
      if (pos + 36 > buf.length) return false;
      pos += 36 + readU24(buf, pos + 33);
    } else if (op === 0x02 || op === 0x04) {
      pos += 4;
    } else if (op === 0x03) {
      if (pos + 4 > buf.length) return false;
      pos += 4 + readU24(buf, pos + 1);
    } else if (op === 0x05) {
      pos += 1;
    } else if (op === 0x08) {
      pos += 53;
    } else if (op === 0x0a) {
      pos += 105;
    } else if (op === 0x0e) {
      if (pos + 36 > buf.length) return false;
      if (readU256(buf, pos + 1) === MaxUint256) return true;
      pos += 36 + readU24(buf, pos + 33);
    } else if (op === 0x11) {
      if (pos + 25 > buf.length) return false;
      const len = (buf[pos + 23]! << 8) | buf[pos + 24]!;
      if (pos + 25 + len > buf.length) return false;
      const callData = buf.subarray(pos + 25, pos + 25 + len);
      for (let head = 4; head + 32 <= Math.min(callData.length, 260); head += 32) {
        const rel = readU256(callData, head);
        if (rel >= 32n && rel <= BigInt(callData.length)) {
          const outOff = 4 + Number(rel) + 32;
          if (outOff >= 36 && outOff <= callData.length) {
            const bLen = Number(readU256(callData, outOff - 32));
            if (Number.isSafeInteger(bLen) && bLen > 0 && outOff + bLen <= callData.length) {
              if (scriptContainsV4DynamicOps(callData.subarray(outOff, outOff + bLen), depth + 1)) {
                return true;
              }
            }
          }
        }
      }
      pos += 25 + len;
    } else {
      return false;
    }
  }
  return false;
}

/**
 * Returns true if `scriptOrCalldata` is a BotVM v4 compact dynamic script (uses `0x13`, `0x14`, or `0x15`).
 */
const V4_COMPACT_SCRIPT_CACHE_MAX = 2048;
const v4CompactScriptCache = new Map<string, boolean>();

export function isBotVmV4CompactDynamicScript(scriptOrCalldata: Uint8Array | string | undefined): boolean {
  if (scriptOrCalldata === undefined) return false;
  if (typeof scriptOrCalldata === "string") {
    const cached = v4CompactScriptCache.get(scriptOrCalldata);
    if (cached !== undefined) return cached;
  }
  let result = false;
  try {
    let bytes: Uint8Array;
    if (typeof scriptOrCalldata === "string") {
      const sel = scriptOrCalldata.length >= 10 ? scriptOrCalldata.slice(0, 10).toLowerCase() : "";
      if (sel === "0x09c5eabe" || sel === "0x061cf194") {
        bytes = decodeBotVmExecuteScript(scriptOrCalldata);
      } else {
        bytes = fastHexBytes(scriptOrCalldata);
      }
    } else {
      bytes = scriptOrCalldata;
    }
    result = scriptContainsV4DynamicOps(bytes, 0);
  } catch {
    result = false;
  }
  if (typeof scriptOrCalldata === "string") {
    if (v4CompactScriptCache.size >= V4_COMPACT_SCRIPT_CACHE_MAX) {
      const oldest = v4CompactScriptCache.keys().next();
      if (!oldest.done) v4CompactScriptCache.delete(oldest.value);
    }
    v4CompactScriptCache.set(scriptOrCalldata, result);
  }
  return result;
}

/**
 * Protocol-neutral shared Wave-1 compiler targeting BotVM v4 (`0x13`, `0x14`, `0x15`, `0x11`, `0x08`).
 *
 * Returns `null` when `options` does not enable BotVM v4 or when `root` is not a closed
 * `runtime-amount-flow` plan (e.g. specialized `settlementProgram`, claim, or unit-test mock),
 * seamlessly delegating to the standard adapter tree compiler.
 */
export function compileResolvedPlanForBotVmV4(
  root: ResolvedPlanNode,
  executor: string,
  compileLegacyNode: (node: ResolvedPlanNode, executor: string) => Uint8Array,
  options?: BotVmV4CompileOptions,
): Uint8Array | null {
  const enabled =
    options?.forceBotVmV4 === true ||
    supportsBotVmV4DynamicOpcodes(options?.executorRuntimeCode);
  if (!enabled) return null;

  const isDirectFlow = root.adapterId === "runtime-amount-flow";
  const flowNode = isDirectFlow
    ? root
    : root.children.find((c) => c.adapterId === "runtime-amount-flow");
  if (!flowNode || flowNode.children.length > 0 || flowNode.amount <= 0n) return null;
  if (typeof flowNode.params.legs !== "string" || flowNode.params.settlementProgram !== undefined) {
    return null;
  }

  const tolerance = flowNode.params.quoteToleranceRawUnits ?? 0n;
  if (typeof tolerance !== "bigint" || tolerance < 0n) return null;

  const flashTokenLower = flowNode.tokenIn.toLowerCase();
  if (flowNode.tokenOut.toLowerCase() !== flashTokenLower) return null;
  const flashAmount = flowNode.amount;
  const minimumReturn = flowNode.params.minimumReturn;
  if (typeof minimumReturn !== "bigint" || minimumReturn < flashAmount) return null;
  const rawMinProfit = minimumReturn > flashAmount ? minimumReturn - flashAmount : 1n;

  let legs: ParsedFlowLeg[];
  try {
    legs = JSON.parse(flowNode.params.legs) as ParsedFlowLeg[];
  } catch {
    return null;
  }
  if (!Array.isArray(legs) || legs.length < 2 || legs.length > 6) return null;

  // Verify closed token continuity
  let cursorTok = flashTokenLower;
  for (const leg of legs) {
    if (!leg || typeof leg.tokenIn !== "string" || typeof leg.tokenOut !== "string" || typeof leg.program !== "string") {
      return null;
    }
    if (leg.inputMode !== undefined && leg.inputMode !== "maximum") return null;
    const inLow = leg.tokenIn.toLowerCase();
    const outLow = leg.tokenOut.toLowerCase();
    if (inLow !== cursorTok || inLow === outLow) return null;
    cursorTok = outLow;
  }
  if (cursorTok !== flashTokenLower) return null;

  // Optional 1-hop tail conversion (`flashToken -> WETH`) that swaps ONLY the realized dynamic
  // `flashToken` profit delta (`postBal - preBal`) into WETH after flashloan principal repayment,
  // enabling zero-capital-padding `0x17 DYNAMIC_WETH_SWEEP` settlement on pure non-WETH cycles.
  let profitTailLeg: ParsedFlowLeg | undefined;
  if (flowNode.params.profitTailLegs !== undefined) {
    if (typeof flowNode.params.profitTailLegs !== "string" || flashTokenLower === WETH_MAINNET_LOWER) {
      return null;
    }
    let parsedTail: ParsedFlowLeg[];
    try {
      parsedTail = JSON.parse(flowNode.params.profitTailLegs) as ParsedFlowLeg[];
    } catch {
      return null;
    }
    if (!Array.isArray(parsedTail) || parsedTail.length !== 1) return null;
    const t0 = parsedTail[0];
    if (
      !t0 ||
      typeof t0.tokenIn !== "string" ||
      typeof t0.tokenOut !== "string" ||
      typeof t0.program !== "string" ||
      (t0.inputMode !== undefined && t0.inputMode !== "maximum") ||
      t0.tokenIn.toLowerCase() !== flashTokenLower ||
      t0.tokenOut.toLowerCase() !== WETH_MAINNET_LOWER
    ) {
      return null;
    }
    profitTailLeg = t0;
  }

  const executorLower = executor.toLowerCase();
  const analyzedLegs = legs.map((leg, idx) =>
    analyzeLegForBotVmV4({
      leg,
      executorLower,
      isFirstHop: idx === 0,
      fixedFirstHopAmount: flashAmount,
      warmAllowances: options?.warmAllowances,
    }),
  );
  const analyzedTail = profitTailLeg
    ? analyzeLegForBotVmV4({
        leg: profitTailLeg,
        executorLower,
        isFirstHop: false,
        fixedFirstHopAmount: 0n,
        warmAllowances: options?.warmAllowances,
      })
    : null;

  // Check Hop-0 Native Flash-Swap eligibility (0 Morpho!)
  const hop0 = analyzedLegs[0];
  const hop0Step = hop0?.steps[0];
  const canUseHop0FlashSwap =
    Boolean(
      hop0 &&
        hop0.canActAsHop0FlashSwap &&
        hop0Step &&
        hop0Step.kind === "callback_call" &&
        flashAmount <= MAX_UINT128 &&
        (profitTailLeg !== undefined || rawMinProfit <= MAX_UINT96) &&
        legs.slice(1).every((leg, idx) => !legMentionsAddress(leg, analyzedLegs[idx + 1] ?? null, hop0Step.target)) &&
        (!profitTailLeg || !legMentionsAddress(profitTailLeg, analyzedTail, hop0Step.target)),
    );

  // Apply Pool-to-Pool direct piping (`recipient = nextPushPool`) across consecutive cycle hops
  applyPoolToPoolDirectPiping(analyzedLegs, legs, executorLower, canUseHop0FlashSwap);

  let cycleUsesDynBaseSlot = false;
  // Emit hops 0 .. K-1 (with automatic per-leg `0x0e(MaxUint256)` dynamic fallback for exotic legs!)
  const emitHopChunk = (idx: number): Uint8Array => {
    const leg = legs[idx]!;
    const analyzed = analyzedLegs[idx];
    const isLast = idx === legs.length - 1;
    if (analyzed) {
      const emitted = emitAnalyzedLeg(analyzed, !isLast);
      if (emitted) {
        if (!isLast && analyzed.returnCapture.mode === "delta_bal") {
          cycleUsesDynBaseSlot = true;
        }
        return emitted;
      }
    }
    const progBytes = fastHexBytes(leg.program);
    const seedAmt = idx === 0 ? flashAmount : MaxUint256;
    if (isLast) {
      return runtimeProgramScript(progBytes, seedAmt);
    }
    cycleUsesDynBaseSlot = true;
    return concatBytes(
      encodeDynSnapBalV4(leg.tokenOut),
      runtimeProgramScript(progBytes, seedAmt),
      encodeDynDeltaBalV4(leg.tokenOut),
    );
  };

  const wrapWithOptionalWethTail = (cycleCoreBytes: Uint8Array): Uint8Array | null => {
    if (!profitTailLeg) return null;
    if (!cycleUsesDynBaseSlot) {
      const tailChunk =
        (analyzedTail ? emitAnalyzedLeg(analyzedTail, false) : null) ??
        runtimeProgramScript(fastHexBytes(profitTailLeg.program), MaxUint256);
      const converted = concatBytes(
        encodeDynSnapBalV4(flowNode.tokenIn),
        cycleCoreBytes,
        encodeDynDeltaBalV4(flowNode.tokenIn),
        tailChunk,
      );
      return encodeProfitDeltaGuardV4(WETH_MAINNET_LOWER, 1n, converted);
    }
    // Cycle touched DYN_BASE_SLOT internally: snapshot pre/post flashToken balance in isolated
    // RuntimeAmountProgram memory registers (`r[1]`, `r[2]`) and run `cycleCoreBytes` via execSubscript.
    const balanceOfBotVm = "0x70a08231" + "000000000000000000000000" + executorLower.slice(2);
    const execSubscriptPayload =
      BOTVM_SUBSCRIPT_SELECTOR + AbiCoder.defaultAbiCoder().encode(["bytes"], [cycleCoreBytes]).slice(2);
    const prog = new RuntimeAmountProgram()
      .call(flowNode.tokenIn, balanceOfBotVm, { static: true })
      .load(1, 0)
      .directCall(executorLower, execSubscriptPayload)
      .call(flowNode.tokenIn, balanceOfBotVm, { static: true })
      .load(2, 0)
      .math("sub", 3, 2, 1)
      .constant(4, 1n)
      .math("sub", 4, 3, 4)
      .run(profitTailLeg.program, 3, 5);
    return encodeProfitDeltaGuardV4(WETH_MAINNET_LOWER, 1n, runtimeProgramScript(prog.bytes(), 1n));
  };

  if (canUseHop0FlashSwap && hop0 && hop0Step && hop0Step.kind === "callback_call") {
    const creditCap = hop0Step.cbSummary.creditCbCapture!;
    const captureHop0Out =
      creditCap.mode === "neg_int"
        ? encodeDynCbNegIntV4(creditCap.cdOff)
        : encodeDynCbUintV4(creditCap.cdOff);
    const downstreamChunks: Uint8Array[] = [captureHop0Out];
    for (let i = 1; i < legs.length; i++) {
      downstreamChunks.push(emitHopChunk(i));
    }
    // Repay Hop 0: for `maximum` legs with verified callback debt offset, repay exact callback debt (<= flashAmount);
    // otherwise repay exact known flashAmount.
    if (hop0.inputMode === "maximum" && hop0Step.cbSummary.debtCdOff !== null) {
      downstreamChunks.push(
        encodeDynConstV4(flashAmount),
        encodeCompactCbDebtPayV4({
          payToken: hop0Step.cbSummary.payToken,
          payRecipient: hop0Step.cbSummary.payRecipient,
          callbackCallerPool: hop0Step.target,
          debtCdOff: hop0Step.cbSummary.debtCdOff,
          capByDynAmt: true,
        }),
      );
    } else {
      downstreamChunks.push(
        encodeCall(
          hop0Step.cbSummary.payToken,
          buildErc20TransferCalldata(hop0Step.cbSummary.payRecipient, flashAmount),
        ),
      );
    }
    const hop0CbScript = concatBytes(...downstreamChunks);
    const splicedHop0 = spliceTrailingAbiBytes(
      hop0Step.outerPatchedCalldata,
      hop0Step.outgoingOffset,
      hop0CbScript,
    );
    if (splicedHop0 && splicedHop0.length <= 0xffff) {
      const hop0Call = encodeCallCb(hop0Step.incomingOffset, hop0Step.target, splicedHop0);
      if (profitTailLeg) {
        return wrapWithOptionalWethTail(hop0Call);
      }
      return encodeProfitDeltaGuardV4(flowNode.tokenIn, rawMinProfit, hop0Call);
    }
    // Reset cycleUsesDynBaseSlot before building full allHopChunks fallback
    cycleUsesDynBaseSlot = false;
  }

  // Standard funded (Morpho / Balancer / Aave) or direct unfunded flow
  const allHopChunks: Uint8Array[] = [];
  for (let i = 0; i < legs.length; i++) {
    allHopChunks.push(emitHopChunk(i));
  }

  if (isDirectFlow) {
    const body = concatBytes(...allHopChunks);
    if (profitTailLeg) {
      return wrapWithOptionalWethTail(body);
    }
    if (rawMinProfit <= MAX_UINT96) {
      return encodeProfitDeltaGuardV4(flowNode.tokenIn, rawMinProfit, body);
    }
    return null;
  }

  // Extract outer flashloan call without re-encoding the heavy 0x0c inner flow
  const dummyOuterRoot: ResolvedPlanNode = {
    ...root,
    children: root.children.map((c) =>
      c === flowNode
        ? { adapterId: "skip", target: c.target, tokenIn: c.tokenIn, tokenOut: c.tokenOut, amount: 0n, params: {}, children: [] }
        : c,
    ),
  };
  let legacyOuterScript: Uint8Array;
  try {
    legacyOuterScript = compileLegacyNode(dummyOuterRoot, executor);
  } catch {
    return null;
  }
  const outer = parseOuterFundingWrapper(root, flowNode, legacyOuterScript, options?.warmAllowances);
  if (!outer || outer.incomingOffset > 0xffff) return null;

  if (profitTailLeg) {
    const innerCbBody = concatBytes(...allHopChunks, ...outer.repaymentChunks);
    const splicedOuter = spliceTrailingAbiBytes(outer.callData, outer.outgoingOffset, innerCbBody);
    if (!splicedOuter || splicedOuter.length > 0xffff) return null;
    const outerCallCb = encodeCallCb(outer.incomingOffset, outer.provider, splicedOuter);
    return wrapWithOptionalWethTail(outerCallCb);
  }

  const useTopDeltaGuard = rawMinProfit <= MAX_UINT96;
  const innerCbBody = concatBytes(
    ...allHopChunks,
    ...(useTopDeltaGuard ? [] : [encodeAssertBalanceGte(flowNode.tokenIn, flashAmount + rawMinProfit)]),
    ...outer.repaymentChunks,
  );
  const splicedOuter = spliceTrailingAbiBytes(outer.callData, outer.outgoingOffset, innerCbBody);
  if (!splicedOuter || splicedOuter.length > 0xffff) return null;

  const outerCallCb = encodeCallCb(outer.incomingOffset, outer.provider, splicedOuter);
  return useTopDeltaGuard
    ? encodeProfitDeltaGuardV4(flowNode.tokenIn, rawMinProfit, outerCallCb)
    : outerCallCb;
}

export interface BotVmV4ParametricTemplate {
  readonly templateCalldata: Uint8Array;
  /** Byte offsets inside `templateCalldata` where big-endian `uint128(amountIn)` is patched. */
  readonly patchOffsets16: readonly number[];
}

/**
 * Applies `uint128(amountIn)` in-place onto a copy of `templateCalldata` at each `patchOffsets16`.
 * Works identically for both 16-byte `uint128` fields (`0x14 0x04`) and 32-byte `uint256` ABI words
 * (whose upper 16 bytes are zero in `templateCalldata` and `patchOffset` points to `wordOffset + 16`).
 */
export function applyBotVmV4ParametricPatches(
  templateCalldata: Uint8Array,
  patchOffsets16: readonly number[],
  amountIn: bigint,
): Uint8Array {
  if (amountIn <= 0n || amountIn > MAX_UINT128) {
    throw new Error(`parametric amountIn out of uint128 range: ${amountIn}`);
  }
  const out = new Uint8Array(templateCalldata);
  const amt16 = uint128ToBytes(amountIn);
  for (const off of patchOffsets16) {
    out.set(amt16, off);
  }
  return out;
}

export function applyBotVmV4ParametricPatchesHex(
  templateCalldata: Uint8Array,
  patchOffsets16: readonly number[],
  amountIn: bigint,
): string {
  return hexlify(applyBotVmV4ParametricPatches(templateCalldata, patchOffsets16, amountIn));
}

/**
 * Extracts a fail-closed fixed-length parametric BotVM v4 template `T(X)` from a compiled cycle's
 * coarse trials, using a valid in-domain 1-bit neighbor probe (`probeB = probeA ^ 1n <= maxAmountIn`)
 * so `buildFundingRoot` / `selector-native-funding` never sees an out-of-range sentinel, and
 * verifying 100% byte-for-byte identity against ALL supplied coarse trials.
 * Returns `null` if any byte outside `1..16` exact `uint128` patch sites varies with `amountIn`.
 */
export function extractBotVmV4ParametricTemplate(input: {
  readonly maxAmountIn?: bigint;
  readonly compileAmountToCalldata: (amountIn: bigint) => string | null;
  readonly verifiedTrials: ReadonlyArray<{ readonly amountIn: bigint; readonly calldataHex: string }>;
}): BotVmV4ParametricTemplate | null {
  const { compileAmountToCalldata, verifiedTrials } = input;
  if (verifiedTrials.length < 2) return null;
  const maxCap =
    input.maxAmountIn !== undefined && input.maxAmountIn > 0n
      ? (input.maxAmountIn > MAX_UINT128 ? MAX_UINT128 : input.maxAmountIn)
      : MAX_UINT128;
  if (maxCap < 3n) return null;

  const sortedTrials = [...verifiedTrials].sort((a, b) =>
    a.amountIn < b.amountIn ? -1 : a.amountIn > b.amountIn ? 1 : 0,
  );
  let probeA = 0n;
  let cdAHex: string | null = null;
  for (const t of sortedTrials) {
    if (t.amountIn >= 2n && (t.amountIn ^ 1n) <= maxCap) {
      probeA = t.amountIn;
      cdAHex = t.calldataHex;
      break;
    }
  }
  if (probeA === 0n || cdAHex === null) {
    probeA = 2n;
    cdAHex = compileAmountToCalldata(probeA);
    if (!cdAHex) return null;
  }
  const probeB = probeA ^ 1n;
  if (probeB <= 0n || probeB > maxCap) return null;
  const cdBHex = compileAmountToCalldata(probeB);
  if (!cdBHex) return null;

  let cdA: Uint8Array;
  let cdB: Uint8Array;
  try {
    cdA = fastHexBytes(cdAHex);
    cdB = fastHexBytes(cdBHex);
  } catch {
    return null;
  }
  if (cdA.length < 20 || cdA.length !== cdB.length || 68 + cdA.length > 0xfd00) {
    return null;
  }

  const bytesA16 = uint128ToBytes(probeA);
  const bytesB16 = uint128ToBytes(probeB);
  const patchOffsets16: number[] = [];
  for (let i = 0; i < cdA.length; i++) {
    if (cdA[i] === cdB[i]) continue;
    // Only bit 0 (the LSB at off16 + 15) differs between probeA and probeA ^ 1n.
    const off16 = i - 15;
    if (off16 < 0 || off16 + 16 > cdA.length || off16 > 0xffff) return null;
    if (patchOffsets16.length > 0 && off16 < patchOffsets16[patchOffsets16.length - 1]! + 16) {
      return null;
    }
    for (let k = 0; k < 16; k++) {
      if (cdA[off16 + k] !== bytesA16[k] || cdB[off16 + k] !== bytesB16[k]) {
        return null;
      }
    }
    patchOffsets16.push(off16);
  }
  if (patchOffsets16.length === 0 || patchOffsets16.length > 16) {
    return null;
  }

  const templateCalldata = new Uint8Array(cdA);
  const zero16 = new Uint8Array(16);
  for (const off of patchOffsets16) {
    templateCalldata.set(zero16, off);
  }

  // Verify 100% byte-for-byte identity across ALL compiled multi-byte coarse trials.
  for (const trial of verifiedTrials) {
    if (trial.amountIn <= 0n || trial.amountIn > MAX_UINT128) return null;
    const expected = fastHexBytes(trial.calldataHex);
    if (expected.length !== templateCalldata.length) return null;
    const patched = applyBotVmV4ParametricPatches(templateCalldata, patchOffsets16, trial.amountIn);
    for (let b = 0; b < expected.length; b++) {
      if (patched[b] !== expected[b]) return null;
    }
  }

  return {
    templateCalldata,
    patchOffsets16,
  };
}
