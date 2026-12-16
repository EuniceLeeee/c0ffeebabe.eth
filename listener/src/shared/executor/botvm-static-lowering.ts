import { MaxUint256, getBytes, hexlify } from "ethers";
import {
  addressToBytes,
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
import { runtimeProgramScript } from "../../adapters/runtime-amount-program.js";
import type { ResolvedPlanNode } from "../types/plan.js";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const WETH_DEPOSIT_TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WETH_WITHDRAWAL_TOPIC = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
const WETH_ADDRESS = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const UNIV4_POOL_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";
const MORPHO_ADDRESS = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
const MASK_256 = (1n << 256n) - 1n;
const MASK_128 = (1n << 128n) - 1n;

// Zero-patch STATICCALLs that are dynamic balance/allowance/reserves assertions (dropped by lowering).
const IGNORED_DYNAMIC_STATIC_SELECTORS = new Set([
  "0x70a08231", // balanceOf(address)
  "0xdd62ed3e", // allowance(address,address)
  "0x0902f1ac", // getReserves()
]);

// Strictly immutable contract-topology/config getters safe to cache permanently by (target, calldata).
const IMMUTABLE_STATIC_CALL_SELECTORS = new Set([
  "0xc6610657", // coins(uint256)
  "0x23746eb8", // coins(int128)
  "0xb9947eb0", // underlying_coins(uint256)
  "0xb739953e", // underlying_coins(int128)
  "0x5d6362bb", // base_pool()
  "0x4010f777", // to18ConversionFactor()
  "0xb7791bf2", // constantsView()
  "0xbcdb4dad", // getImmutables()
  "0x313ce567", // decimals()
  "0xc55dae63", // baseToken()
  "0xb16a19de", // UNDERLYING_ASSET_ADDRESS()
  "0x7535d246", // POOL()
  "0x93d9d94c", // CRYPTOPOOL()
  "0x2a943945", // amm()
  "0x0fc63d10", // tokenA()
  "0x5f64b55b", // tokenB()
  "0x22be3de1", // stable()
  "0x2c8ce6bc", // readTokens()
  "0xa5a4dcf7", // rusd()
  "0xa77576ef", // get_underlying_coins(address)
  "0x308d1b6d", // get_registry_handlers_from_pool(address)
]);

export interface PlanStaticCallSpec {
  readonly target: string;
  readonly data: string;
  readonly immutable: boolean;
}

export interface StaticLoweringSimLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
}

export interface LoweredHopAmounts {
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly amountIn: bigint;
  readonly amountOut: bigint;
}

export interface StaticLoweringResult {
  readonly script: Uint8Array;
  readonly scriptHex: string;
  readonly loweredLegs: number;
  readonly fallbackLegs: number;
  readonly hopAmounts: readonly LoweredHopAmounts[];
  readonly omittedAllowances: number;
  readonly emittedAllowances: number;
}

interface ParsedFlowLeg {
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly program: string;
  readonly inputMode?: "maximum";
}

function fastHexBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
  return Buffer.from(clean, "hex");
}

function readU24(buf: Uint8Array, offset: number): number {
  return (buf[offset]! << 16) | (buf[offset + 1]! << 8) | buf[offset + 2]!;
}

function readU256(buf: Uint8Array, offset: number): bigint {
  let out = 0n;
  for (let i = 0; i < 32; i++) out = (out << 8n) | BigInt(buf[offset + i]!);
  return out;
}

function readAddressHex(buf: Uint8Array, offset: number): string {
  return "0x" + Buffer.from(buf.subarray(offset, offset + 20)).toString("hex");
}

function topicAddress(topic: string | undefined): string | null {
  if (!topic || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return null;
  return ("0x" + topic.slice(26)).toLowerCase();
}

function parseLogUint256(data: string | undefined): bigint | null {
  if (!data || !/^0x[0-9a-fA-F]{64}$/.test(data)) return null;
  return BigInt(data);
}

/**
 * Encode BotVM v2 opcode 0x0a ENSURE_ALLOWANCE:
 * [0x0a][token:20][spender:20][minimum:32][grant:32] (105 bytes total).
 */
export function encodeEnsureAllowance(
  token: string,
  spender: string,
  minimum: bigint,
  grant: bigint = MaxUint256,
): Uint8Array {
  return concatBytes(
    Uint8Array.of(0x0a),
    addressToBytes(token),
    addressToBytes(spender),
    uint256ToBytes(minimum),
    uint256ToBytes(grant),
  );
}

type FlowTokenEvent = { readonly kind: "credit" | "debit"; readonly token: string; readonly amount: bigint };

function extractExecutorTokenEvents(
  logs: readonly StaticLoweringSimLog[],
  executorLower: string,
): readonly FlowTokenEvent[] {
  const events: FlowTokenEvent[] = [];
  for (const log of logs) {
    const addr = log.address?.toLowerCase();
    const t0 = log.topics?.[0]?.toLowerCase();
    if (!addr || !t0) continue;
    if (t0 === TRANSFER_TOPIC && log.topics.length >= 3) {
      const from = topicAddress(log.topics[1]);
      const to = topicAddress(log.topics[2]);
      const amt = parseLogUint256(log.data);
      if (!from || !to || amt === null || amt <= 0n || from === to) continue;
      if (from === executorLower) events.push({ kind: "debit", token: addr, amount: amt });
      if (to === executorLower) events.push({ kind: "credit", token: addr, amount: amt });
    } else if (t0 === WETH_DEPOSIT_TOPIC && addr === WETH_ADDRESS && log.topics.length >= 2) {
      const dst = topicAddress(log.topics[1]);
      const amt = parseLogUint256(log.data);
      if (dst === executorLower && amt !== null && amt > 0n) {
        events.push({ kind: "debit", token: ZERO_ADDRESS, amount: amt });
        events.push({ kind: "credit", token: WETH_ADDRESS, amount: amt });
      }
    } else if (t0 === WETH_WITHDRAWAL_TOPIC && addr === WETH_ADDRESS && log.topics.length >= 2) {
      const src = topicAddress(log.topics[1]);
      const amt = parseLogUint256(log.data);
      if (src === executorLower && amt !== null && amt > 0n) {
        events.push({ kind: "debit", token: WETH_ADDRESS, amount: amt });
        events.push({ kind: "credit", token: ZERO_ADDRESS, amount: amt });
      }
    }
  }
  return events;
}

/**
 * Extract claimed surplus and exact per-exit-hop (amountIn, amountOut) from the
 * ordered eth_simulateV1 logs of a verified `runtime-claim-exit-flow` execution.
 *
 * Fail-closed: returns null whenever the claimed surplus or any exit hop output
 * cannot be unambiguously reconstructed from logs.
 */
export function extractClaimExitHopAmountsFromSimLogs(input: {
  readonly claimToken: string;
  readonly settlementToken: string;
  readonly exitLegs: readonly ParsedFlowLeg[];
  readonly netProfit: bigint;
  readonly executor: string;
  readonly logs: readonly StaticLoweringSimLog[];
}): { readonly claimedAmount: bigint; readonly exitHopAmounts: readonly LoweredHopAmounts[] } | null {
  const { exitLegs, netProfit, logs } = input;
  if (netProfit <= 0n || exitLegs.length > 4) return null;
  const exec = input.executor.toLowerCase();
  const claimToken = input.claimToken.toLowerCase();
  const settlementToken = input.settlementToken.toLowerCase();
  const events = extractExecutorTokenEvents(logs, exec);

  if (exitLegs.length === 0) {
    if (claimToken !== settlementToken) return null;
    if (claimToken !== ZERO_ADDRESS) {
      let sum = 0n;
      for (const ev of events) {
        if (ev.kind === "credit" && ev.token === claimToken) sum += ev.amount;
      }
      if (sum !== netProfit) return null;
    }
    return { claimedAmount: netProfit, exitHopAmounts: [] };
  }

  if (claimToken === ZERO_ADDRESS) return null;
  let claimIdx = -1;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.kind === "credit" && ev.token === claimToken && ev.amount > 0n) {
      claimIdx = i;
      break;
    }
  }
  if (claimIdx < 0) return null;
  const claimedAmount = events[claimIdx]!.amount;
  let cursor = claimIdx + 1;
  let curIn = claimedAmount;
  const exitHopAmounts: LoweredHopAmounts[] = [];

  for (let i = 0; i < exitLegs.length; i++) {
    const leg = exitLegs[i]!;
    const tokIn = leg.tokenIn.toLowerCase();
    const tokOut = leg.tokenOut.toLowerCase();
    if (i === 0 && tokIn !== claimToken) return null;
    if (i === exitLegs.length - 1) {
      if (tokOut !== settlementToken) return null;
      if (tokOut !== ZERO_ADDRESS) {
        let matched = false;
        for (let j = cursor; j < events.length; j++) {
          const ev = events[j]!;
          if (ev.kind === "credit" && ev.token === tokOut && ev.amount === netProfit) {
            matched = true;
            break;
          }
        }
        if (!matched) {
          let sum = 0n;
          for (let j = cursor; j < events.length; j++) {
            const ev = events[j]!;
            if (ev.kind === "credit" && ev.token === tokOut) sum += ev.amount;
          }
          if (sum !== netProfit) return null;
        }
      }
      exitHopAmounts.push({ tokenIn: tokIn, tokenOut: tokOut, amountIn: curIn, amountOut: netProfit });
      break;
    }

    let matchedIdx = -1;
    for (let j = cursor; j < events.length; j++) {
      const ev = events[j]!;
      if (ev.kind === "credit" && ev.token === tokOut) {
        matchedIdx = j;
        break;
      }
    }
    if (matchedIdx < 0) return null;
    const outAmt = events[matchedIdx]!.amount;
    if (outAmt <= 0n) return null;
    exitHopAmounts.push({ tokenIn: tokIn, tokenOut: tokOut, amountIn: curIn, amountOut: outAmt });
    cursor = matchedIdx + 1;
    curIn = outAmt;
  }

  return { claimedAmount, exitHopAmounts };
}

/**
 * Extract exact per-hop (amountIn, amountOut) from the ordered eth_simulateV1
 * logs of a verified runtime-amount-flow execution.
 *
 * Fail-closed: returns null if any hop's exact output cannot be unambiguously
 * reconstructed from logs.
 */
export function extractHopAmountsFromSimLogs(input: {
  readonly legs: readonly ParsedFlowLeg[];
  readonly flashAmount: bigint;
  readonly netProfit: bigint;
  readonly executor: string;
  readonly hasFlashLoanWrapper: boolean;
  readonly logs: readonly StaticLoweringSimLog[];
}): readonly LoweredHopAmounts[] | null {
  const { legs, flashAmount, netProfit, hasFlashLoanWrapper, logs } = input;
  if (legs.length === 0 || flashAmount <= 0n || netProfit < 0n) return null;
  const exec = input.executor.toLowerCase();
  const flashToken = legs[0]!.tokenIn.toLowerCase();
  const events = extractExecutorTokenEvents(logs, exec);

  let cursor = 0;
  if (hasFlashLoanWrapper) {
    // Skip the opening flashloan disbursement credit(flashToken, flashAmount).
    let skipped = false;
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!;
      if (ev.kind === "credit" && ev.token === flashToken && ev.amount === flashAmount) {
        cursor = i + 1;
        skipped = true;
        break;
      }
    }
    if (!skipped) return null;
  }

  const result: LoweredHopAmounts[] = [];
  let curIn = flashAmount;
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i]!;
    const tokIn = leg.tokenIn.toLowerCase();
    const tokOut = leg.tokenOut.toLowerCase();
    if (i === legs.length - 1) {
      const expectedLastOut = flashAmount + netProfit;
      if (expectedLastOut <= 0n) return null;
      // Confirm a matching final credit exists (for ERC-20) so we never guess on exotic multi-transfer outputs.
      if (tokOut !== ZERO_ADDRESS) {
        let matched = false;
        for (let j = cursor; j < events.length; j++) {
          const ev = events[j]!;
          if (ev.kind === "credit" && ev.token === tokOut && ev.amount === expectedLastOut) {
            matched = true;
            break;
          }
        }
        if (!matched) {
          // Some protocols split output across 2 transfers or retain 1-unit dust; check sum of remaining credits.
          let sum = 0n;
          for (let j = cursor; j < events.length; j++) {
            const ev = events[j]!;
            if (ev.kind === "credit" && ev.token === tokOut) sum += ev.amount;
          }
          if (sum !== expectedLastOut) return null;
        }
      }
      result.push({ tokenIn: tokIn, tokenOut: tokOut, amountIn: curIn, amountOut: expectedLastOut });
      break;
    }

    // Intermediate hop: locate next credit(tokOut) from cursor onwards.
    let matchedIdx = -1;
    for (let j = cursor; j < events.length; j++) {
      const ev = events[j]!;
      if (ev.kind === "credit" && ev.token === tokOut) {
        matchedIdx = j;
        break;
      }
    }
    if (matchedIdx < 0) return null;
    const outAmt = events[matchedIdx]!.amount;
    if (outAmt <= 0n) return null;
    result.push({ tokenIn: tokIn, tokenOut: tokOut, amountIn: curIn, amountOut: outAmt });
    cursor = matchedIdx + 1;
    curIn = outAmt;
  }

  return result;
}

/**
 * Splice a replacement dynamic `bytes` payload into an ABI-encoded calldata buffer
 * where `outgoingOffset` points to the first content byte of the `bytes` arg
 * (i.e. length word sits at `outgoingOffset - 32`).
 *
 * Supports:
 * 1. Trailing dynamic `bytes` (Morpho flashLoan, UniV3/PancakeV3 swap, UniV4 unlock, Balancer, etc.)
 * 2. Penultimate dynamic `bytes` followed strictly by one trailing dynamic `bytes` whose
 *    head word sits immediately after `outgoingOffset`'s head word (e.g. Metric OMM
 *    `swap(..., bytes callbackData, bytes hookData)`).
 */
function spliceTrailingAbiBytes(
  calldata: Uint8Array,
  outgoingOffset: number,
  replacement: Uint8Array,
): Uint8Array | null {
  if (outgoingOffset < 36 || outgoingOffset > calldata.length) return null;
  const origLen = Number(readU256(calldata, outgoingOffset - 32));
  if (!Number.isSafeInteger(origLen) || origLen < 0) return null;
  const origPadded = (origLen + 31) & ~31;
  const origEnd = outgoingOffset + origPadded;
  const newPadded = (replacement.length + 31) & ~31;
  const pad = new Uint8Array(newPadded - replacement.length);
  if (origEnd === calldata.length) {
    return concatBytes(
      calldata.subarray(0, outgoingOffset - 32),
      uint256ToBytes(BigInt(replacement.length)),
      replacement,
      pad,
    );
  }
  // Exact 2-dynamic-bytes tail layout: head[w] -> outgoingOffset-36, head[w+1] -> origEnd-4,
  // and tail bytes at origEnd reach calldata.length exactly.
  if (origEnd + 32 > calldata.length) return null;
  const targetRel = BigInt(outgoingOffset - 36);
  const nextRel = BigInt(origEnd - 4);
  const maxHeadWords = Math.min(12, Math.floor((outgoingOffset - 36) / 32));
  for (let w = 0; w + 1 < maxHeadWords; w++) {
    if (readU256(calldata, 4 + w * 32) !== targetRel) continue;
    if (readU256(calldata, 4 + (w + 1) * 32) !== nextRel) continue;
    const tailLen = Number(readU256(calldata, origEnd));
    if (!Number.isSafeInteger(tailLen) || tailLen < 0) return null;
    const tailPadded = (tailLen + 31) & ~31;
    if (origEnd + 32 + tailPadded !== calldata.length) return null;
    const delta = newPadded - origPadded;
    const updatedNextRel = nextRel + BigInt(delta);
    if (updatedNextRel < 32n) return null;
    const prefix = new Uint8Array(calldata.subarray(0, outgoingOffset - 32));
    prefix.set(uint256ToBytes(updatedNextRel), 4 + (w + 1) * 32);
    return concatBytes(
      prefix,
      uint256ToBytes(BigInt(replacement.length)),
      replacement,
      pad,
      calldata.subarray(origEnd),
    );
  }
  return null;
}

interface SymbolicLowerContext {
  readonly amountIn: bigint;
  readonly amountOut: bigint;
  readonly warmAllowances?: ReadonlySet<string>;
  readonly resolvedStaticCalls?: ReadonlyMap<string, string>;
  readonly callbackCalldata?: ReadonlyMap<number, bigint>;
  readonly depth: number;
  readonly counters: { omittedAllowances: number; emittedAllowances: number };
}

function evalMathOp(kind: number, a: bigint, b: bigint): bigint | null {
  switch (kind) {
    case 0: { const v = a + b; return v <= MASK_256 ? v : null; } // add
    case 1: return a >= b ? a - b : null; // sub
    case 2: { const v = a * b; return v <= MASK_256 ? v : null; } // mul
    case 3: return b > 0n ? a / b : null; // div
    case 4: return b <= 255n ? a >> b : null; // shr
    case 5: return a & b; // and
    case 6: return (a >> 255n) === 0n ? ((1n << 256n) - a) & MASK_256 : null; // neg
    case 7: return a === b ? 1n : 0n; // eq
    case 8: return a <= b ? a : b; // min
    default: return null;
  }
}

/**
 * Symbolically lower a single RuntimeAmountProgram (version 1) into direct
 * BotVM v2 opcodes (`0x00`, `0x01`, `0x02`, `0x03`, `0x05`, `0x0a`).
 *
 * Fail-closed: returns null if any emitted external call depends on an unknown
 * dynamic register or unsupported opcode, allowing the caller to fall back cleanly.
 */
function lowerRuntimeAmountProgram(
  program: Uint8Array,
  ctx: SymbolicLowerContext,
): Uint8Array | null {
  if (ctx.depth > 4 || program.length < 2 || program[0] !== 1) return null;

  const regs: Array<bigint | null> = new Array(16).fill(0n);
  regs[0] = ctx.amountIn;

  const emitted: Uint8Array[] = [];
  let lastReturnWord0: bigint | null = null;
  let lastReturnWord1: bigint | null = null;
  let lastReturnBytes: Uint8Array | null = null;

  let p = 1;
  let instr = 0;
  while (p < program.length) {
    if (++instr > 128) return null;
    const op = program[p++]!;

    if (op === 0) {
      // CONST dst(1), val(32)
      if (p + 33 > program.length) return null;
      const dst = program[p++]!;
      if (dst > 15) return null;
      regs[dst] = readU256(program, p);
      p += 32;
    } else if (op === 2) {
      // MATH kind(1), dst(1), a(1), b(1)
      if (p + 4 > program.length) return null;
      const kind = program[p++]!;
      const dst = program[p++]!;
      const a = program[p++]!;
      const b = program[p++]!;
      if (dst > 15 || a > 15 || b > 15) return null;
      const va = regs[a]!;
      const vb = regs[b]!;
      if (va === null || vb === null) {
        regs[dst] = null;
      } else {
        const res = evalMathOp(kind, va, vb);
        if (res === null) return null;
        regs[dst] = res;
      }
    } else if (op === 3) {
      // EQ a(1), b(1)
      if (p + 2 > program.length) return null;
      const a = program[p++]!;
      const b = program[p++]!;
      if (a > 15 || b > 15) return null;
      const va = regs[a]!;
      const vb = regs[b]!;
      if (va !== null && vb !== null && va !== vb) return null;
    } else if (op === 4) {
      // ALLOWANCE token(20), spender(20), amountReg(1), grant(32)
      if (p + 73 > program.length) return null;
      const token = readAddressHex(program, p);
      const spender = readAddressHex(program, p + 20);
      const amountReg = program[p + 40]!;
      const grant = readU256(program, p + 41);
      p += 73;
      if (amountReg > 15) return null;
      const req = regs[amountReg]!;
      if (req === null || req <= 0n) return null;
      const key = `${token.toLowerCase()}:${spender.toLowerCase()}`;
      if (ctx.warmAllowances?.has(key)) {
        ctx.counters.omittedAllowances++;
      } else {
        emitted.push(encodeEnsureAllowance(token, spender, req, grant));
        ctx.counters.emittedAllowances++;
      }
    } else if (op === 5) {
      // NATIVE_BAL dst(1) — only used for boundary assertions; mark dynamic
      if (p + 1 > program.length) return null;
      const dst = program[p++]!;
      if (dst > 15) return null;
      regs[dst] = null;
    } else if (op === 6) {
      // LOAD dst(1), offset(3)
      if (p + 4 > program.length) return null;
      const dst = program[p++]!;
      const offset = readU24(program, p);
      p += 3;
      if (dst > 15) return null;
      if (lastReturnBytes && offset + 32 <= lastReturnBytes.length) {
        regs[dst] = readU256(lastReturnBytes, offset);
      } else if (offset === 0) {
        regs[dst] = lastReturnWord0;
      } else if (offset === 32) {
        regs[dst] = lastReturnWord1;
      } else {
        regs[dst] = null;
      }
    } else if (op === 7) {
      // CALLDATA dst(1), offset(3)
      if (p + 4 > program.length) return null;
      const dst = program[p++]!;
      const offset = readU24(program, p);
      p += 3;
      if (dst > 15) return null;
      const val = ctx.callbackCalldata?.get(offset);
      regs[dst] = val !== undefined ? val : null;
    } else if (op === 8) {
      // RUN inReg(1), outReg(1), readOnly(1), len(3), sub(len)
      if (p + 6 > program.length) return null;
      const inReg = program[p++]!;
      const outReg = program[p++]!;
      const readOnly = program[p++]!;
      const len = readU24(program, p);
      p += 3;
      if (p + len > program.length || inReg > 15 || outReg > 15) return null;
      const sub = program.subarray(p, p + len);
      p += len;
      if (readOnly === 1) {
        regs[outReg] = null;
        continue;
      }
      const inVal = regs[inReg]!;
      if (inVal === null) return null;
      const loweredSub = lowerRuntimeAmountProgram(sub, { ...ctx, amountIn: inVal, depth: ctx.depth + 1 });
      if (!loweredSub) return null;
      emitted.push(loweredSub);
      regs[outReg] = inVal;
    } else if (op === 9) {
      // DIAG_HOP hop(1), flowHash(32) — drop in lowered direct production bytecode
      if (p + 33 > program.length) return null;
      p += 33;
    } else if (op === 10) {
      // DIRECT_CALL target(20), len(3), data(len)
      if (p + 23 > program.length) return null;
      const target = readAddressHex(program, p);
      const len = readU24(program, p + 20);
      p += 23;
      if (p + len > program.length) return null;
      const data = program.subarray(p, p + len);
      p += len;
      emitted.push(encodeCall(target, data));
      lastReturnWord0 = null;
      lastReturnWord1 = null;
      lastReturnBytes = null;
    } else if (op === 11) {
      // RET_FLOOR neg(1), offset(3), min(32) — drop (outer 0x10 enforces final profit floor)
      if (p + 36 > program.length) return null;
      p += 36;
    } else if (op === 1) {
      // CALL target(20), mode(1), valueReg(1), incoming(3), outgoing(3), patchCount(1), [revertSize(3)], patches(4*N), len(3), data(len)
      if (p + 29 > program.length) return null;
      const target = readAddressHex(program, p);
      const mode = program[p + 20]!;
      const valueReg = program[p + 21]!;
      const incoming = readU24(program, p + 22);
      const outgoing = readU24(program, p + 25);
      const patchCount = program[p + 28]!;
      p += 29;
      if (mode === 2) {
        // Expected-revert quote call — cannot statically lower.
        return null;
      }
      const patches: Array<{ offset: number; reg: number }> = [];
      if (p + patchCount * 4 + 3 > program.length) return null;
      for (let i = 0; i < patchCount; i++) {
        const offset = readU24(program, p);
        const reg = program[p + 3]!;
        p += 4;
        if (reg > 15) return null;
        patches.push({ offset, reg });
      }
      const len = readU24(program, p);
      p += 3;
      if (p + len > program.length) return null;
      const rawCalldata = program.subarray(p, p + len);
      p += len;

      if (mode === 1) {
        // STATICCALL: if caller supplied a resolved return payload for this zero-patch
        // config/topology read (e.g. Curve coins(i), PSM tout(), Metric getImmutables()),
        // feed its exact words into symbolic registers so dependent CALL args lower cleanly;
        // otherwise drop (balanceOf, getReserves, allowance, etc.) and leave registers null.
        lastReturnWord0 = null;
        lastReturnWord1 = null;
        lastReturnBytes = null;
        if (patches.length === 0 && ctx.resolvedStaticCalls && ctx.resolvedStaticCalls.size > 0) {
          const callHex = "0x" + Buffer.from(rawCalldata).toString("hex");
          const resolvedHex = ctx.resolvedStaticCalls.get(`${target.toLowerCase()}:${callHex}`);
          if (resolvedHex && /^0x(?:[0-9a-fA-F]{2})+$/.test(resolvedHex)) {
            const retBytes = fastHexBytes(resolvedHex);
            if (retBytes.length >= 32) {
              lastReturnBytes = retBytes;
              lastReturnWord0 = readU256(retBytes, 0);
              lastReturnWord1 = retBytes.length >= 64 ? readU256(retBytes, 32) : null;
            }
          }
        }
        continue;
      }

      const callValue = valueReg === 255 ? 0n : regs[valueReg]!;
      if (callValue === null) return null;
      const sel = len >= 4 ? "0x" + Buffer.from(rawCalldata.subarray(0, 4)).toString("hex") : "0x";

      if (incoming === 0) {
        const patched = new Uint8Array(rawCalldata);
        for (const patch of patches) {
          if (patch.offset < 4 || patch.offset + 32 > patched.length) return null;
          let v = regs[patch.reg]!;
          if (v === null) {
            // Standard Uniswap V2 swap(amount0Out, amount1Out, to, data): exact single output word!
            if (
              sel === "0x022c0d9f" &&
              patches.length === 1 &&
              (patch.offset === 4 || patch.offset === 36)
            ) {
              v = ctx.amountOut;
            } else {
              return null;
            }
          }
          patched.set(uint256ToBytes(v), patch.offset);
        }
        if (callValue === 0n) {
          emitted.push(encodeCall(target, patched));
        } else {
          if (callValue > (1n << 96n) - 1n) return null;
          emitted.push(encodeCallValue(target, callValue, patched));
        }

        // Synthesize known return values for intra-callback steps (e.g. UniV4 PoolManager.swap BalanceDelta)
        lastReturnBytes = null;
        if (sel === "0xf3cd914c" && patched.length >= 228) {
          // swap(PoolKey(5 words), SwapParams(zeroForOne, amountSpecified, sqrtPriceLimitX96), hookData)
          const zeroForOne = readU256(patched, 4 + 5 * 32) !== 0n;
          const delta0 = zeroForOne ? -ctx.amountIn : ctx.amountOut;
          const delta1 = zeroForOne ? ctx.amountOut : -ctx.amountIn;
          lastReturnWord0 = ((delta0 & MASK_128) << 128n) | (delta1 & MASK_128);
          lastReturnWord1 = null;
        } else if (sel === "0x11da60b4") {
          // UniV4 settle() returns uint256 paid == amountIn
          lastReturnWord0 = ctx.amountIn;
          lastReturnWord1 = null;
        } else {
          lastReturnWord0 = null;
          lastReturnWord1 = null;
        }
      } else {
        // Callback CALL (e.g. UniV3 swap 0x128acb08, UniV4 unlock 0x48c89491)
        if (outgoing < 36 || outgoing > rawCalldata.length) return null;
        const scriptLen = Number(readU256(rawCalldata, outgoing - 32));
        if (outgoing + scriptLen > rawCalldata.length) return null;

        // Apply ALL patches (both outer args and nested-script amount constants)
        // before slicing out nestedScript so inner caps like UniV3's debt cap see exact amountIn.
        const patched = new Uint8Array(rawCalldata);
        for (const patch of patches) {
          if (patch.offset < 4 || patch.offset + 32 > patched.length) return null;
          const v = regs[patch.reg]!;
          if (v === null) return null;
          patched.set(uint256ToBytes(v), patch.offset);
        }

        // Extract nested BotVM script: must start with 0x0e (RuntimeAmountProgram), optional trailing 0x03 RETURN
        const nestedScript = patched.subarray(outgoing, outgoing + scriptLen);
        if (nestedScript.length < 38 || nestedScript[0] !== 0x0e) return null;
        const innerProgLen = readU24(nestedScript, 33);
        if (36 + innerProgLen > nestedScript.length) return null;
        const innerProg = nestedScript.subarray(36, 36 + innerProgLen);
        const trailing = nestedScript.subarray(36 + innerProgLen);
        // Only allow empty trailing or a single 0x03 RETURN opcode (as used by UniV4 unlockCallback)
        if (trailing.length > 0) {
          if (trailing.length < 4 || trailing[0] !== 0x03) return null;
          const retLen = readU24(trailing, 1);
          if (4 + retLen !== trailing.length) return null;
        }

        // Prepare callback calldata environment for V3 / Metric / Algebra / Muffin / UniV4 callbacks.
        // Intentionally leave offset 0 (the 4-byte callback selector) unset so OP7 CALLDATA(0) ->
        // SHR 224 -> OP3 EQ(expectedSel) succeeds generically across UniV3 (0xfa461e33), PancakeV3
        // (0x23a69e75), Metric OMM, Algebra, Kyber Elastic, Muffin, UniV4, and any future fork
        // without hardcoded callback selector mismatches.
        const cbCalldata = new Map<number, bigint>();
        if ((sel === "0x128acb08" || sel === "0xe24f0884") && patched.length >= 100) {
          // UniV3 / PancakeV3 / Metric OMM: swap(recipient, bool zeroForOne, amountSpecified, ...)
          // -> callback(int256 amount0Delta, int256 amount1Delta, bytes data)
          const zeroForOne = readU256(patched, 36) !== 0n;
          cbCalldata.set(4, zeroForOne ? ctx.amountIn : BigInt.asUintN(256, -ctx.amountOut));
          cbCalldata.set(36, zeroForOne ? BigInt.asUintN(256, -ctx.amountOut) : ctx.amountIn);
        } else if (sel === "0x24b31a0c" && patched.length >= 100) {
          // Algebra / Kyber Elastic: swap(recipient, int256 amountSpecified, bool zeroForOne, ...)
          // -> callback(int256 amount0Delta, int256 amount1Delta, bytes data)
          const zeroForOne = readU256(patched, 68) !== 0n;
          cbCalldata.set(4, zeroForOne ? ctx.amountIn : BigInt.asUintN(256, -ctx.amountOut));
          cbCalldata.set(36, zeroForOne ? BigInt.asUintN(256, -ctx.amountOut) : ctx.amountIn);
        } else if (sel === "0x2ec31fbc" && patched.length >= 132) {
          // Muffin: swap(tokenIn, tokenOut, tierChoices, amountDesired, ...)
          // -> muffinSwapCallback(address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut, bytes data)
          cbCalldata.set(4, readU256(patched, 4));
          cbCalldata.set(36, readU256(patched, 36));
          cbCalldata.set(68, ctx.amountIn);
          cbCalldata.set(100, ctx.amountOut);
        }

        const loweredInner = lowerRuntimeAmountProgram(innerProg, {
          ...ctx,
          callbackCalldata: cbCalldata,
          depth: ctx.depth + 1,
        });
        if (!loweredInner) return null;

        // Prepend 0x05 CLEAR_STATE on callback entry so nested calls cannot re-enter fallback()!
        const loweredCbScript = concatBytes(encodeClearState(), loweredInner, trailing);
        const spliced = spliceTrailingAbiBytes(patched, outgoing, loweredCbScript);
        if (!spliced) return null;

        emitted.push(encodeSetField2(incoming));
        if (callValue === 0n) {
          emitted.push(encodeCall(target, spliced));
        } else {
          if (callValue > (1n << 96n) - 1n) return null;
          emitted.push(encodeCallValue(target, callValue, spliced));
        }
        emitted.push(encodeClearState());
        lastReturnWord0 = null;
        lastReturnWord1 = null;
        lastReturnBytes = null;
      }
    } else {
      return null;
    }
  }

  return concatBytes(...emitted);
}

/**
 * Extract the outer funding callback call metadata from a compiled funding
 * wrapper script emitted by `selector-native-funding.ts`:
 *   0x0e [amount:32] [len:3] [0x01, (optional 0x09 DIAG_HOP), 0x01 CALL(provider, data, cb={incoming, outgoing})]
 */
function parseOuterFundingCall(compiledRootScript: Uint8Array): {
  readonly provider: string;
  readonly incomingOffset: number;
  readonly outgoingOffset: number;
  readonly callData: Uint8Array;
} | null {
  if (compiledRootScript.length < 40 || compiledRootScript[0] !== 0x0e) return null;
  const progLen = readU24(compiledRootScript, 33);
  if (36 + progLen !== compiledRootScript.length) return null;
  const prog = compiledRootScript.subarray(36);
  if (prog.length < 2 || prog[0] !== 1) return null;
  let p = 1;
  while (p < prog.length) {
    const op = prog[p++]!;
    if (op === 9) {
      // DIAG_HOP
      if (p + 33 > prog.length) return null;
      p += 33;
      continue;
    }
    if (op === 1) {
      if (p + 29 > prog.length) return null;
      const provider = readAddressHex(prog, p);
      const mode = prog[p + 20]!;
      const valueReg = prog[p + 21]!;
      const incomingOffset = readU24(prog, p + 22);
      const outgoingOffset = readU24(prog, p + 25);
      const patchCount = prog[p + 28]!;
      p += 29;
      if (mode !== 0 || valueReg !== 255 || incomingOffset === 0 || outgoingOffset < 36 || patchCount !== 0) {
        return null;
      }
      if (p + 3 > prog.length) return null;
      const len = readU24(prog, p);
      p += 3;
      if (p + len !== prog.length) return null;
      return {
        provider,
        incomingOffset,
        outgoingOffset,
        callData: prog.subarray(p, p + len),
      };
    }
    return null;
  }
  return null;
}

/**
 * Lower a verified `ResolvedPlanNode` tree (funding wrapper + `runtime-amount-flow`
 * or direct `runtime-amount-flow`) into a compact BotVM v2 direct-opcode script
 * (`0x00`, `0x01`, `0x02`, `0x03`, `0x05`, `0x0a`) with automatic per-leg `0x0e`
 * fallback for any non-lowerable exotic leg.
 *
 * Strictly preserves the outer flashloan provider (e.g. Morpho `0xe0232b42`) and
 * repayment semantics, while eliminating:
 * - Outer `0x0c` / `0x0e` RuntimeAmountFlow wrapper + 16–18 redundant `balanceOf`s
 * - Morpho callback `guard` VM + duplicate `assert-balance`
 * - Per-hop `RuntimeAmountKernel` interpreter frames, `DIAG_HOP`, and callback `keccak256`s
 * - UniV2 `getReserves` + `balanceOf` static reads
 *
 * Caller MUST still verify the lowered script via `eth_simulateV1` and wrap with
 * `0x10` Native Coinbase Sweep (`postWeth - preWeth >= minProfitWei`) on submission.
 */
export function lowerResolvedPlanToDirectScript(input: {
  readonly root: ResolvedPlanNode;
  readonly compiledRootScript: Uint8Array;
  readonly executor: string;
  readonly netProfit: bigint;
  readonly logs: readonly StaticLoweringSimLog[];
  readonly warmAllowances?: ReadonlySet<string>;
  readonly resolvedStaticCalls?: ReadonlyMap<string, string>;
  readonly preProfitTokenBalance?: bigint;
}): StaticLoweringResult | null {
  const { root, compiledRootScript, executor, netProfit, logs, warmAllowances, resolvedStaticCalls, preProfitTokenBalance } = input;
  if (netProfit <= 0n) return null;

  // Native Tier-1 lowering for zero-flash `runtime-claim-exit-flow` (0..4 exit hops):
  // lowers the claim action and/or exit swap legs into direct BotVM opcodes while
  // appending an atomic `0x08 ASSERT_BALANCE_GTE(settlementToken, preBalance + minimumReturn)`
  // conservation & minimum-return guard (fail-closed if preProfitTokenBalance is absent or native ETH).
  if (root.adapterId === "runtime-claim-exit-flow") {
    if (
      typeof root.params.claimProgram !== "string" ||
      typeof root.params.exitLegs !== "string" ||
      root.children.length > 0 ||
      root.amount !== 0n
    ) {
      return null;
    }
    const settlementToken = root.tokenOut.toLowerCase();
    if (settlementToken === ZERO_ADDRESS || preProfitTokenBalance === undefined || preProfitTokenBalance < 0n) {
      return null;
    }
    const minimumReturn =
      typeof root.params.minimumReturn === "bigint"
        ? root.params.minimumReturn
        : typeof root.params.minimumReturn === "string" || typeof root.params.minimumReturn === "number"
          ? BigInt(root.params.minimumReturn)
          : 1n;
    if (minimumReturn < 1n || netProfit < minimumReturn) return null;
    const minPostSettlement = preProfitTokenBalance + minimumReturn;
    if (minPostSettlement > MaxUint256) return null;

    let exitLegs: ParsedFlowLeg[];
    try {
      exitLegs = JSON.parse(root.params.exitLegs) as ParsedFlowLeg[];
    } catch {
      return null;
    }
    if (!Array.isArray(exitLegs) || exitLegs.length > 4) return null;

    const claimAmounts = extractClaimExitHopAmountsFromSimLogs({
      claimToken: root.tokenIn,
      settlementToken: root.tokenOut,
      exitLegs,
      netProfit,
      executor,
      logs,
    });
    if (!claimAmounts) return null;

    const counters = { omittedAllowances: 0, emittedAllowances: 0 };
    const chunks: Uint8Array[] = [];
    let loweredLegs = 0;
    let fallbackLegs = 0;

    const claimProgBytes = fastHexBytes(root.params.claimProgram);
    const loweredClaim = lowerRuntimeAmountProgram(claimProgBytes, {
      amountIn: 0n,
      amountOut: claimAmounts.claimedAmount,
      warmAllowances,
      resolvedStaticCalls,
      depth: 0,
      counters,
    });
    if (loweredClaim && loweredClaim.length > 0) {
      chunks.push(loweredClaim);
      loweredLegs++;
    } else {
      chunks.push(runtimeProgramScript(claimProgBytes, 0n));
      fallbackLegs++;
    }

    for (let i = 0; i < exitLegs.length; i++) {
      const leg = exitLegs[i]!;
      const amounts = claimAmounts.exitHopAmounts[i]!;
      const progBytes = fastHexBytes(leg.program);
      const lowered = lowerRuntimeAmountProgram(progBytes, {
        amountIn: amounts.amountIn,
        amountOut: amounts.amountOut,
        warmAllowances,
        resolvedStaticCalls,
        depth: 0,
        counters,
      });
      if (lowered && lowered.length > 0) {
        chunks.push(lowered);
        loweredLegs++;
      } else {
        chunks.push(runtimeProgramScript(progBytes, amounts.amountIn));
        fallbackLegs++;
      }
    }

    if (loweredLegs === 0) return null;

    // Atomic conservation & minimum-return guard for zero-flash Claim execution.
    chunks.push(encodeAssertBalanceGte(root.tokenOut, minPostSettlement));
    const rawScript = concatBytes(...chunks);
    const fused = fuseConsecutiveUniV4Unlocks(rawScript, executor);
    const script = fused.script;
    const hopAmounts: LoweredHopAmounts[] = [
      {
        tokenIn: root.tokenIn.toLowerCase(),
        tokenOut: root.tokenIn.toLowerCase(),
        amountIn: 0n,
        amountOut: claimAmounts.claimedAmount,
      },
      ...claimAmounts.exitHopAmounts,
    ];
    return {
      script,
      scriptHex: hexlify(script),
      loweredLegs,
      fallbackLegs,
      hopAmounts,
      ...counters,
    };
  }

  const isDirectFlow = root.adapterId === "runtime-amount-flow";
  const flowNode = isDirectFlow
    ? root
    : root.children.find((c) => c.adapterId === "runtime-amount-flow");
  if (!flowNode || typeof flowNode.params.legs !== "string") return null;

  // Do not lower settlementProgram / call-sequence-v2 roots (already specialized).
  if (flowNode.params.settlementProgram !== undefined) return null;

  let legs: ParsedFlowLeg[];
  try {
    legs = JSON.parse(flowNode.params.legs) as ParsedFlowLeg[];
  } catch {
    return null;
  }
  if (!Array.isArray(legs) || legs.length === 0 || legs.length > 6) return null;

  const hopAmounts = extractHopAmountsFromSimLogs({
    legs,
    flashAmount: flowNode.amount,
    netProfit,
    executor,
    hasFlashLoanWrapper: !isDirectFlow,
    logs,
  });
  if (!hopAmounts || hopAmounts.length !== legs.length) return null;

  const counters = { omittedAllowances: 0, emittedAllowances: 0 };
  const loweredHopChunks: Uint8Array[] = [];
  let loweredLegs = 0;
  let fallbackLegs = 0;

  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i]!;
    const amounts = hopAmounts[i]!;
    const progBytes = fastHexBytes(leg.program);
    const lowered = lowerRuntimeAmountProgram(progBytes, {
      amountIn: amounts.amountIn,
      amountOut: amounts.amountOut,
      warmAllowances,
      resolvedStaticCalls,
      depth: 0,
      counters,
    });
    if (lowered && lowered.length > 0) {
      loweredHopChunks.push(lowered);
      loweredLegs++;
    } else {
      // Mixed-mode per-leg fallback: execute ONLY this exotic leg via 0x0e with exact amountIn.
      loweredHopChunks.push(runtimeProgramScript(progBytes, amounts.amountIn));
      fallbackLegs++;
    }
  }

  // Must actually lower at least one leg or eliminate the funding/flow wrapper overhead.
  if (isDirectFlow) {
    if (loweredLegs === 0) return null;
    const rawScript = concatBytes(...loweredHopChunks);
    const fused = fuseConsecutiveUniV4Unlocks(rawScript, executor);
    const script = fused.script;
    return {
      script,
      scriptHex: hexlify(script),
      loweredLegs,
      fallbackLegs,
      hopAmounts,
      ...counters,
    };
  }

  // Flashloan wrapper path (e.g., Morpho 0xe0232b42, Balancer, Aave)
  const outer = parseOuterFundingCall(compiledRootScript);
  if (!outer) return null;

  // Preserve repayment tail from root.children (skipping flowNode and redundant assert-balance)
  const repaymentChunks: Uint8Array[] = [];
  for (const child of root.children) {
    if (child === flowNode || child.adapterId === "assert-balance") continue;
    if (child.adapterId === "erc20-approve") {
      const spender = String(child.params.spender ?? "").toLowerCase();
      const token = child.target.toLowerCase();
      const minAllow = BigInt((child.params.minimumAllowance as bigint | string | number | undefined) ?? child.amount);
      const grant = BigInt((child.params.amount as bigint | string | number | undefined) ?? MaxUint256);
      if (!spender || !token) return null;
      if (warmAllowances?.has(`${token}:${spender}`)) {
        counters.omittedAllowances++;
      } else {
        repaymentChunks.push(encodeEnsureAllowance(token, spender, minAllow, grant));
        counters.emittedAllowances++;
      }
    } else if (child.adapterId === "erc20-transfer") {
      const to = String(child.params.to ?? "");
      const amt = BigInt((child.params.amount as bigint | string | number | undefined) ?? child.amount);
      if (!to || amt <= 0n) return null;
      const transferData = concatBytes(
        Uint8Array.of(0xa9, 0x05, 0x9c, 0xbb),
        new Uint8Array(12),
        addressToBytes(to),
        uint256ToBytes(amt),
      );
      repaymentChunks.push(encodeCall(child.target, transferData));
    } else {
      // Unknown post-flow child — fail closed!
      return null;
    }
  }

  const innerCallbackPayload = concatBytes(
    encodeClearState(),
    ...loweredHopChunks,
    ...repaymentChunks,
  );
  const splicedOuterData = spliceTrailingAbiBytes(
    outer.callData,
    outer.outgoingOffset,
    innerCallbackPayload,
  );
  if (!splicedOuterData) return null;

  const rawScript = concatBytes(
    encodeSetField2(outer.incomingOffset),
    encodeCall(outer.provider, splicedOuterData),
    encodeClearState(),
  );
  const fused = fuseConsecutiveUniV4Unlocks(rawScript, executor);
  const script = fused.script;
  if (script.length >= compiledRootScript.length) return null;

  return {
    script,
    scriptHex: hexlify(script),
    loweredLegs,
    fallbackLegs,
    hopAmounts,
    ...counters,
  };
}

/**
 * Collect distinct (token, spender) allowance pairs referenced by a ResolvedPlanNode
 * (both funding repayment `erc20-approve` and `op 4` inside `runtime-amount-flow` legs)
 * so the simulator can lazily verify and cache warm on-chain `MaxUint256` allowances.
 */
export function collectPlanAllowancePairs(
  root: ResolvedPlanNode,
): readonly { readonly token: string; readonly spender: string }[] {
  const seen = new Set<string>();
  const out: Array<{ readonly token: string; readonly spender: string }> = [];
  const add = (tokenRaw: string, spenderRaw: string) => {
    const token = tokenRaw.toLowerCase();
    const spender = spenderRaw.toLowerCase();
    const key = `${token}:${spender}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ token, spender });
    }
  };

  const scanProg = (prog: Uint8Array, depth: number) => {
    if (depth > 4 || prog.length < 2 || prog[0] !== 1) return;
    let p = 1;
    let instr = 0;
    while (p < prog.length && ++instr <= 128) {
      const op = prog[p++]!;
      if (op === 0) p += 33;
      else if (op === 2) p += 4;
      else if (op === 3) p += 2;
      else if (op === 4) {
        if (p + 73 > prog.length) return;
        add(readAddressHex(prog, p), readAddressHex(prog, p + 20));
        p += 73;
      } else if (op === 5) p += 1;
      else if (op === 6 || op === 7) p += 4;
      else if (op === 8) {
        if (p + 6 > prog.length) return;
        const len = readU24(prog, p + 3);
        p += 6;
        if (p + len > prog.length) return;
        scanProg(prog.subarray(p, p + len), depth + 1);
        p += len;
      } else if (op === 9) p += 33;
      else if (op === 10) {
        if (p + 23 > prog.length) return;
        p += 23 + readU24(prog, p + 20);
      } else if (op === 11) p += 36;
      else if (op === 1) {
        if (p + 29 > prog.length) return;
        const mode = prog[p + 20]!;
        const patchCount = prog[p + 28]!;
        p += 29 + (mode === 2 ? 3 : 0) + patchCount * 4;
        if (p + 3 > prog.length) return;
        p += 3 + readU24(prog, p);
      } else return;
    }
  };

  const visit = (node: ResolvedPlanNode) => {
    if (node.adapterId === "erc20-approve") {
      const spender = String(node.params.spender ?? "");
      if (spender) add(node.target, spender);
    } else if (node.adapterId === "runtime-amount-flow" && typeof node.params.legs === "string") {
      try {
        const legs = JSON.parse(node.params.legs) as ParsedFlowLeg[];
        for (const leg of legs) scanProg(fastHexBytes(leg.program), 0);
      } catch { /* ignore malformed */ }
    } else if (node.adapterId === "runtime-claim-exit-flow") {
      try {
        if (typeof node.params.claimProgram === "string") {
          scanProg(fastHexBytes(node.params.claimProgram), 0);
        }
        if (typeof node.params.exitLegs === "string") {
          const legs = JSON.parse(node.params.exitLegs) as ParsedFlowLeg[];
          for (const leg of legs) scanProg(fastHexBytes(leg.program), 0);
        }
      } catch { /* ignore malformed */ }
    }
    for (const c of node.children) visit(c);
  };
  visit(root);
  return out;
}

/**
 * Fast zero-RPC scan: identifies zero-patch `STATICCALL`s (`mode === 1`, excluding
 * balance/allowance/reserves checks) ONLY inside legs that currently fail Tier-1
 * symbolic lowering without `resolvedStaticCalls` (e.g. unfolded Curve `coins(i)`,
 * Sky/Maker PSM `tout()`, Metric `getImmutables()`).
 *
 * Returns `[]` whenever all legs already lower cleanly so common routes pay 0 RPCs.
 */
export function collectNeededPlanStaticCalls(input: {
  readonly root: ResolvedPlanNode;
  readonly executor: string;
  readonly netProfit: bigint;
  readonly logs: readonly StaticLoweringSimLog[];
  readonly warmAllowances?: ReadonlySet<string>;
  readonly resolvedStaticCalls?: ReadonlyMap<string, string>;
}): readonly PlanStaticCallSpec[] {
  const { root, executor, netProfit, logs, warmAllowances, resolvedStaticCalls } = input;
  if (netProfit <= 0n) return [];
  let legs: ParsedFlowLeg[];
  let hopAmounts: readonly LoweredHopAmounts[] | null;
  if (root.adapterId === "runtime-claim-exit-flow") {
    if (typeof root.params.claimProgram !== "string" || typeof root.params.exitLegs !== "string") {
      return [];
    }
    let exitLegs: ParsedFlowLeg[];
    try {
      exitLegs = JSON.parse(root.params.exitLegs) as ParsedFlowLeg[];
    } catch {
      return [];
    }
    if (!Array.isArray(exitLegs) || exitLegs.length > 4) return [];
    const claimAmounts = extractClaimExitHopAmountsFromSimLogs({
      claimToken: root.tokenIn,
      settlementToken: root.tokenOut,
      exitLegs,
      netProfit,
      executor,
      logs,
    });
    if (!claimAmounts) return [];
    legs = [
      { tokenIn: root.tokenIn, tokenOut: root.tokenIn, program: root.params.claimProgram },
      ...exitLegs,
    ];
    hopAmounts = [
      {
        tokenIn: root.tokenIn.toLowerCase(),
        tokenOut: root.tokenIn.toLowerCase(),
        amountIn: 0n,
        amountOut: claimAmounts.claimedAmount,
      },
      ...claimAmounts.exitHopAmounts,
    ];
  } else {
    const isDirectFlow = root.adapterId === "runtime-amount-flow";
    const flowNode = isDirectFlow
      ? root
      : root.children.find((c) => c.adapterId === "runtime-amount-flow");
    if (!flowNode || typeof flowNode.params.legs !== "string" || flowNode.params.settlementProgram !== undefined) {
      return [];
    }
    try {
      legs = JSON.parse(flowNode.params.legs) as ParsedFlowLeg[];
    } catch {
      return [];
    }
    if (!Array.isArray(legs) || legs.length === 0 || legs.length > 6) return [];

    hopAmounts = extractHopAmountsFromSimLogs({
      legs,
      flashAmount: flowNode.amount,
      netProfit,
      executor,
      hasFlashLoanWrapper: !isDirectFlow,
      logs,
    });
  }
  if (!hopAmounts || hopAmounts.length !== legs.length) return [];

  const seen = new Set<string>();
  const needed: PlanStaticCallSpec[] = [];
  const scanZeroPatchStaticCalls = (prog: Uint8Array, depth: number) => {
    if (depth > 4 || prog.length < 2 || prog[0] !== 1) return;
    let p = 1;
    let instr = 0;
    while (p < prog.length && ++instr <= 128) {
      const op = prog[p++]!;
      if (op === 0) p += 33;
      else if (op === 2) p += 4;
      else if (op === 3) p += 2;
      else if (op === 4) p += 73;
      else if (op === 5) p += 1;
      else if (op === 6 || op === 7) p += 4;
      else if (op === 8) {
        if (p + 6 > prog.length) return;
        const len = readU24(prog, p + 3);
        p += 6;
        if (p + len > prog.length) return;
        scanZeroPatchStaticCalls(prog.subarray(p, p + len), depth + 1);
        p += len;
      } else if (op === 9) p += 33;
      else if (op === 10) {
        if (p + 23 > prog.length) return;
        p += 23 + readU24(prog, p + 20);
      } else if (op === 11) p += 36;
      else if (op === 1) {
        if (p + 29 > prog.length) return;
        const target = readAddressHex(prog, p).toLowerCase();
        const mode = prog[p + 20]!;
        const patchCount = prog[p + 28]!;
        p += 29 + (mode === 2 ? 3 : 0) + patchCount * 4;
        if (p + 3 > prog.length) return;
        const dlen = readU24(prog, p);
        p += 3;
        if (p + dlen > prog.length) return;
        const rawData = prog.subarray(p, p + dlen);
        p += dlen;
        if (mode === 1 && patchCount === 0 && dlen >= 4) {
          const sel = "0x" + Buffer.from(rawData.subarray(0, 4)).toString("hex");
          if (!IGNORED_DYNAMIC_STATIC_SELECTORS.has(sel)) {
            const data = "0x" + Buffer.from(rawData).toString("hex");
            const key = `${target}:${data}`;
            if (!seen.has(key) && !resolvedStaticCalls?.has(key)) {
              seen.add(key);
              needed.push({
                target,
                data,
                immutable: IMMUTABLE_STATIC_CALL_SELECTORS.has(sel),
              });
            }
          }
        }
      } else return;
    }
  };

  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i]!;
    const amounts = hopAmounts[i]!;
    const progBytes = fastHexBytes(leg.program);
    const counters = { omittedAllowances: 0, emittedAllowances: 0 };
    const lowered = lowerRuntimeAmountProgram(progBytes, {
      amountIn: amounts.amountIn,
      amountOut: amounts.amountOut,
      warmAllowances,
      resolvedStaticCalls,
      depth: 0,
      counters,
    });
    if (!lowered || lowered.length === 0) {
      scanZeroPatchStaticCalls(progBytes, 0);
    }
  }
  return needed;
}

export interface BotVmCallTraceFrame {
  readonly type: string;
  readonly from: string;
  readonly to?: string;
  readonly value?: string;
  readonly input?: string;
  readonly output?: string;
  readonly calls?: readonly BotVmCallTraceFrame[];
}

function findAbiBytesMatch(
  outerCalldata: Uint8Array,
  callbackCalldata: Uint8Array,
): { readonly outgoingOffset: number; readonly incomingOffset: number } | null {
  if (outerCalldata.length < 68 || callbackCalldata.length < 68) return null;
  // Scan ABI dynamic `bytes` offset heads in callbackCalldata to find the exact
  // embedded BotVM callback payload that was passed through outerCalldata's trailing `bytes`.
  const maxCbWords = Math.min(8, Math.floor((callbackCalldata.length - 4) / 32));
  for (let w = 0; w < maxCbWords; w++) {
    const relOff = Number(readU256(callbackCalldata, 4 + w * 32));
    if (!Number.isSafeInteger(relOff) || relOff < 32 || (relOff & 31) !== 0) continue;
    const lenPos = 4 + relOff;
    if (lenPos + 32 > callbackCalldata.length) continue;
    const cbLen = Number(readU256(callbackCalldata, lenPos));
    const incomingOffset = lenPos + 32;
    if (cbLen < 2 || incomingOffset + cbLen > callbackCalldata.length) continue;
    const cbBytes = callbackCalldata.subarray(incomingOffset, incomingOffset + cbLen);

    // Match the exact same bytes payload as the trailing ABI `bytes` argument of outerCalldata.
    const maxOutWords = Math.min(10, Math.floor((outerCalldata.length - 4) / 32));
    for (let ow = 0; ow < maxOutWords; ow++) {
      const oRel = Number(readU256(outerCalldata, 4 + ow * 32));
      if (!Number.isSafeInteger(oRel) || oRel < 32 || (oRel & 31) !== 0) continue;
      const oLenPos = 4 + oRel;
      if (oLenPos + 32 > outerCalldata.length) continue;
      const oLen = Number(readU256(outerCalldata, oLenPos));
      const outgoingOffset = oLenPos + 32;
      const oPadded = (oLen + 31) & ~31;
      if (oLen !== cbLen || outgoingOffset + oPadded !== outerCalldata.length) continue;
      const outSlice = outerCalldata.subarray(outgoingOffset, outgoingOffset + oLen);
      if (Buffer.compare(cbBytes, outSlice) === 0) {
        return { outgoingOffset, incomingOffset };
      }
    }
  }
  return null;
}

function findNestedExecutorCallback(
  calls: readonly BotVmCallTraceFrame[] | undefined,
  execLower: string,
): BotVmCallTraceFrame | null {
  if (!calls) return null;
  for (const c of calls) {
    if (
      c.type === "CALL" &&
      c.to?.toLowerCase() === execLower &&
      c.input &&
      c.input.length > 10
    ) {
      return c;
    }
    const deeper = findNestedExecutorCallback(c.calls, execLower);
    if (deeper) return deeper;
  }
  return null;
}

/**
 * 100% protocol-agnostic call-tree lowerer: lowers ANY verified BotVM execution
 * trace (Morpho, Balancer, Aave, UniV2, UniV3, UniV4, Ekubo, Curve, Maverick,
 * Clear, DollarStore, or any future protocol) into BotVM v2 direct opcodes
 * (`0x00`, `0x01`, `0x02`, `0x03`, `0x05`, `0x0a`) with ZERO hardcoded selectors.
 *
 * Automatically strips all STATICCALLs (`balanceOf`, `getReserves`, `allowance`),
 * converts cold `approve` calls into idempotent `0x0a ENSURE_ALLOWANCE`, preserves
 * arbitrary-depth nested protocol callbacks and ABI return values (`0x03 RETURN`),
 * and guards every callback entry with `0x05 CLEAR_STATE`.
 */
export function lowerCallTreeToDirectScript(input: {
  readonly trace: BotVmCallTraceFrame;
  readonly executor: string;
  readonly warmAllowances?: ReadonlySet<string>;
}): { readonly script: Uint8Array; readonly scriptHex: string; readonly callCount: number; readonly callbackCount: number } | null {
  const execLower = input.executor.toLowerCase();
  if (input.trace.to?.toLowerCase() !== execLower) return null;

  let callCount = 0;
  let callbackCount = 0;

  const lowerFrame = (frame: BotVmCallTraceFrame, depth: number): Uint8Array | null => {
    if (depth > 6) return null;
    const chunks: Uint8Array[] = [];
    for (const child of frame.calls ?? []) {
      if (child.from?.toLowerCase() !== execLower) continue;
      if (child.type !== "CALL") continue; // Drop STATICCALL, DELEGATECALL, etc.
      const target = child.to?.toLowerCase();
      if (!target || target === execLower) continue;
      const rawIn = fastHexBytes(child.input ?? "0x");
      const value = child.value ? BigInt(child.value) : 0n;

      const cb = findNestedExecutorCallback(child.calls, execLower);
      if (!cb) {
        // Convert cold ERC-20 approve(spender, amount) into idempotent 0x0a ENSURE_ALLOWANCE
        if (value === 0n && rawIn.length === 68 && rawIn[0] === 0x09 && rawIn[1] === 0x5e && rawIn[2] === 0xa7 && rawIn[3] === 0xb3) {
          const spender = readAddressHex(rawIn, 16);
          const grant = readU256(rawIn, 36);
          if (grant > 0n) {
            if (!input.warmAllowances?.has(`${target}:${spender.toLowerCase()}`)) {
              chunks.push(encodeEnsureAllowance(target, spender, 1n, grant));
              callCount++;
            }
            continue;
          }
        }
        if (value === 0n) {
          chunks.push(encodeCall(target, rawIn));
        } else {
          if (value > (1n << 96n) - 1n) return null;
          chunks.push(encodeCallValue(target, value, rawIn));
        }
        callCount++;
      } else {
        const cbIn = fastHexBytes(cb.input ?? "0x");
        const offsets = findAbiBytesMatch(rawIn, cbIn);
        if (!offsets) return null;
        const innerOps = lowerFrame(cb, depth + 1);
        if (!innerOps) return null;
        const cbOut = fastHexBytes(cb.output ?? "0x");
        const loweredCb = concatBytes(
          encodeClearState(),
          innerOps,
          cbOut.length > 0 ? encodeReturn(cbOut) : new Uint8Array(0),
        );
        const spliced = spliceTrailingAbiBytes(rawIn, offsets.outgoingOffset, loweredCb);
        if (!spliced) return null;
        chunks.push(encodeSetField2(offsets.incomingOffset));
        if (value === 0n) {
          chunks.push(encodeCall(target, spliced));
        } else {
          if (value > (1n << 96n) - 1n) return null;
          chunks.push(encodeCallValue(target, value, spliced));
        }
        chunks.push(encodeClearState());
        callCount++;
        callbackCount++;
      }
    }
    return concatBytes(...chunks);
  };

  const rawScript = lowerFrame(input.trace, 0);
  if (!rawScript || rawScript.length === 0) return null;
  const fused = fuseConsecutiveUniV4Unlocks(rawScript, input.executor);
  const script = fused.script;
  return { script, scriptHex: hexlify(script), callCount, callbackCount: Math.max(0, callbackCount - fused.fusedCount) };
}

// ═══════════════════════════════════════════════════════════════════════════
// Direct-Script AST Peephole Passes:
//   1A. fuseConsecutiveUniV4Unlocks — merge adjacent UniV4 unlock() frames
//   1B. tryBypassMorphoViaFirstHopFlashSwap — eliminate Morpho flashLoan via
//       Hop-0 UniV3 / UniV4 / UniV2 flash-swap callback nesting
//   2.  compressDirectScriptForV3 — fold [0x02, 0x00, 0x05] + inner leading
//       0x05 into BotVM v3 opcode 0x11 CALL_CB
// ═══════════════════════════════════════════════════════════════════════════

type DirectOp =
  | { readonly kind: "call"; readonly target: string; readonly data: Uint8Array; readonly value: bigint }
  | { readonly kind: "set_field2"; readonly offset: number }
  | { readonly kind: "clear_state" }
  | { readonly kind: "return"; readonly data: Uint8Array }
  | { readonly kind: "call_cb"; readonly field2: number; readonly target: string; readonly data: Uint8Array }
  | {
      readonly kind: "ensure_allowance";
      readonly token: string;
      readonly spender: string;
      readonly min: bigint;
      readonly grant: bigint;
      readonly raw: Uint8Array;
    }
  | { readonly kind: "raw"; readonly bytes: Uint8Array };

function readU16(buf: Uint8Array, offset: number): number {
  return (buf[offset]! << 8) | buf[offset + 1]!;
}

function readU96(buf: Uint8Array, offset: number): bigint {
  let out = 0n;
  for (let i = 0; i < 12; i++) out = (out << 8n) | BigInt(buf[offset + i]!);
  return out;
}

function selectorOf(data: Uint8Array): string {
  if (data.length < 4) return "0x";
  return "0x" + Buffer.from(data.subarray(0, 4)).toString("hex");
}

function parseDirectScriptOps(script: Uint8Array): DirectOp[] | null {
  const ops: DirectOp[] = [];
  let ip = 0;
  let count = 0;
  while (ip < script.length) {
    if (++count > 256) return null;
    const op = script[ip++]!;
    if (op === 0x00) {
      if (ip + 23 > script.length) return null;
      const target = readAddressHex(script, ip).toLowerCase();
      const len = readU24(script, ip + 20);
      ip += 23;
      if (ip + len > script.length) return null;
      ops.push({ kind: "call", target, data: script.subarray(ip, ip + len), value: 0n });
      ip += len;
    } else if (op === 0x01) {
      if (ip + 35 > script.length) return null;
      const target = readAddressHex(script, ip).toLowerCase();
      const value = readU96(script, ip + 20);
      const len = readU24(script, ip + 32);
      ip += 35;
      if (ip + len > script.length) return null;
      ops.push({ kind: "call", target, data: script.subarray(ip, ip + len), value });
      ip += len;
    } else if (op === 0x02) {
      if (ip + 3 > script.length) return null;
      ops.push({ kind: "set_field2", offset: readU24(script, ip) });
      ip += 3;
    } else if (op === 0x03) {
      if (ip + 3 > script.length) return null;
      const len = readU24(script, ip);
      ip += 3;
      if (ip + len > script.length) return null;
      ops.push({ kind: "return", data: script.subarray(ip, ip + len) });
      ip += len;
    } else if (op === 0x04) {
      ops.push({ kind: "raw", bytes: script.subarray(ip - 1, ip) });
    } else if (op === 0x05) {
      ops.push({ kind: "clear_state" });
    } else if (op === 0x08) {
      if (ip + 52 > script.length) return null;
      ops.push({ kind: "raw", bytes: script.subarray(ip - 1, ip + 52) });
      ip += 52;
    } else if (op === 0x0a) {
      if (ip + 104 > script.length) return null;
      const raw = script.subarray(ip - 1, ip + 104);
      ops.push({
        kind: "ensure_allowance",
        token: readAddressHex(script, ip).toLowerCase(),
        spender: readAddressHex(script, ip + 20).toLowerCase(),
        min: readU256(script, ip + 40),
        grant: readU256(script, ip + 72),
        raw,
      });
      ip += 104;
    } else if (op === 0x0e) {
      if (ip + 35 > script.length) return null;
      const len = readU24(script, ip + 32);
      if (ip + 35 + len > script.length) return null;
      ops.push({ kind: "raw", bytes: script.subarray(ip - 1, ip + 35 + len) });
      ip += 35 + len;
    } else if (op === 0x11) {
      if (ip + 24 > script.length) return null;
      const field2 = readU16(script, ip);
      const target = readAddressHex(script, ip + 2).toLowerCase();
      const len = readU16(script, ip + 22);
      ip += 24;
      if (field2 === 0 || ip + len > script.length) return null;
      ops.push({ kind: "call_cb", field2, target, data: script.subarray(ip, ip + len) });
      ip += len;
    } else {
      return null;
    }
  }
  return ops;
}

function encodeDirectScriptOps(ops: readonly DirectOp[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const op of ops) {
    switch (op.kind) {
      case "call":
        parts.push(op.value === 0n ? encodeCall(op.target, op.data) : encodeCallValue(op.target, op.value, op.data));
        break;
      case "set_field2":
        parts.push(encodeSetField2(op.offset));
        break;
      case "clear_state":
        parts.push(encodeClearState());
        break;
      case "return":
        parts.push(encodeReturn(op.data));
        break;
      case "call_cb":
        parts.push(encodeCallCb(op.field2, op.target, op.data));
        break;
      case "ensure_allowance":
        parts.push(op.raw);
        break;
      case "raw":
        parts.push(op.bytes);
        break;
    }
  }
  return concatBytes(...parts);
}

/**
 * Locate the trailing ABI dynamic `bytes` parameter of a callback-bearing call
 * whose padded body reaches `calldata.length`.
 */
function findTrailingAbiBytes(
  calldata: Uint8Array,
): { readonly outgoingOffset: number; readonly payload: Uint8Array } | null {
  if (calldata.length < 68) return null;
  const maxWords = Math.min(10, Math.floor((calldata.length - 4) / 32));
  // Pass 1: scan from the last head word backwards so trailing `bytes` is matched first.
  for (let w = maxWords - 1; w >= 0; w--) {
    const rel = Number(readU256(calldata, 4 + w * 32));
    if (!Number.isSafeInteger(rel) || rel < 32 || (rel & 31) !== 0) continue;
    const lenPos = 4 + rel;
    if (lenPos + 32 > calldata.length) continue;
    const len = Number(readU256(calldata, lenPos));
    const outgoingOffset = lenPos + 32;
    const padded = (len + 31) & ~31;
    if (len > 0 && outgoingOffset + padded === calldata.length) {
      return { outgoingOffset, payload: calldata.subarray(outgoingOffset, outgoingOffset + len) };
    }
  }
  // Pass 2: exact penultimate dynamic `bytes` followed by one trailing `bytes` (e.g. Metric OMM callbackData + hookData).
  for (let w = 0; w + 1 < maxWords; w++) {
    const rel = Number(readU256(calldata, 4 + w * 32));
    if (!Number.isSafeInteger(rel) || rel < 32 || (rel & 31) !== 0) continue;
    const lenPos = 4 + rel;
    if (lenPos + 32 > calldata.length) continue;
    const len = Number(readU256(calldata, lenPos));
    const outgoingOffset = lenPos + 32;
    const padded = (len + 31) & ~31;
    const endPos = outgoingOffset + padded;
    if (len <= 0 || endPos + 32 > calldata.length) continue;
    const nextRel = Number(readU256(calldata, 4 + (w + 1) * 32));
    if (nextRel !== endPos - 4) continue;
    const tailLen = Number(readU256(calldata, endPos));
    if (!Number.isSafeInteger(tailLen) || tailLen < 0) continue;
    const tailPadded = (tailLen + 31) & ~31;
    if (endPos + 32 + tailPadded === calldata.length) {
      return { outgoingOffset, payload: calldata.subarray(outgoingOffset, outgoingOffset + len) };
    }
  }
  return null;
}

interface ParsedCallbackBlock {
  readonly startIdx: number;
  readonly endIdx: number; // exclusive
  readonly field2: number;
  readonly target: string;
  readonly data: Uint8Array;
  readonly value: bigint;
  readonly isCallCb: boolean;
}

function matchCallbackBlockAt(ops: readonly DirectOp[], i: number): ParsedCallbackBlock | null {
  const cur = ops[i];
  if (!cur) return null;
  if (cur.kind === "call_cb") {
    return {
      startIdx: i,
      endIdx: i + 1,
      field2: cur.field2,
      target: cur.target,
      data: cur.data,
      value: 0n,
      isCallCb: true,
    };
  }
  if (
    cur.kind === "set_field2" &&
    i + 2 < ops.length &&
    ops[i + 1]!.kind === "call" &&
    ops[i + 2]!.kind === "clear_state"
  ) {
    const callOp = ops[i + 1] as Extract<DirectOp, { kind: "call" }>;
    return {
      startIdx: i,
      endIdx: i + 3,
      field2: cur.offset,
      target: callOp.target,
      data: callOp.data,
      value: callOp.value,
      isCallCb: false,
    };
  }
  return null;
}

function rebuildCallbackBlock(
  block: ParsedCallbackBlock,
  newData: Uint8Array,
): DirectOp[] {
  if (block.isCallCb && block.value === 0n && block.field2 <= 0xffff && newData.length <= 0xffff) {
    return [{ kind: "call_cb", field2: block.field2, target: block.target, data: newData }];
  }
  return [
    { kind: "set_field2", offset: block.field2 },
    { kind: "call", target: block.target, data: newData, value: block.value },
    { kind: "clear_state" },
  ];
}

interface DecomposedUniV4Unlock {
  readonly block: ParsedCallbackBlock;
  readonly outgoingOffset: number;
  readonly hadLeadingClearState: boolean;
  readonly trailingReturn: Uint8Array | null;
  readonly swaps: DirectOp[];
  readonly takes: Array<{ readonly currency: string; readonly recipient: string; readonly amount: bigint; readonly op: DirectOp }>;
  readonly settles: Array<{ readonly currency: string; readonly amount: bigint; readonly ops: DirectOp[] }>;
}

function encodeUniV4TakeOp(currency: string, recipient: string, amount: bigint): DirectOp {
  const data = concatBytes(
    Uint8Array.of(0x0b, 0x0d, 0x9c, 0x09),
    new Uint8Array(12),
    addressToBytes(currency),
    new Uint8Array(12),
    addressToBytes(recipient),
    uint256ToBytes(amount),
  );
  return { kind: "call", target: UNIV4_POOL_MANAGER, data, value: 0n };
}

function decomposeUniV4Unlock(block: ParsedCallbackBlock): DecomposedUniV4Unlock | null {
  if (block.target !== UNIV4_POOL_MANAGER || block.value !== 0n) return null;
  if (selectorOf(block.data) !== "0x48c89491") return null;
  const abiBytes = findTrailingAbiBytes(block.data);
  if (!abiBytes || abiBytes.outgoingOffset !== 68) return null;
  const inner = parseDirectScriptOps(abiBytes.payload);
  if (!inner || inner.length === 0) return null;

  let start = 0;
  let hadLeadingClearState = false;
  if (inner[0]!.kind === "clear_state") {
    hadLeadingClearState = true;
    start = 1;
  }
  let end = inner.length;
  let trailingReturn: Uint8Array | null = null;
  if (end > start && inner[end - 1]!.kind === "return") {
    trailingReturn = (inner[end - 1] as Extract<DirectOp, { kind: "return" }>).data;
    end -= 1;
  }

  const swaps: DirectOp[] = [];
  const takes: Array<{ readonly currency: string; readonly recipient: string; readonly amount: bigint; readonly op: DirectOp }> = [];
  const settles: Array<{ readonly currency: string; readonly amount: bigint; readonly ops: DirectOp[] }> = [];

  for (let i = start; i < end; ) {
    const op = inner[i]!;
    if (op.kind !== "call") return null;
    const sel = selectorOf(op.data);
    if (op.target === UNIV4_POOL_MANAGER && op.value === 0n && sel === "0xf3cd914c") {
      swaps.push(op);
      i += 1;
    } else if (op.target === UNIV4_POOL_MANAGER && op.value === 0n && sel === "0x0b0d9c09" && op.data.length === 100) {
      const currency = readAddressHex(op.data, 16).toLowerCase();
      const recipient = readAddressHex(op.data, 48).toLowerCase();
      const amount = readU256(op.data, 68);
      if (amount <= 0n) return null;
      takes.push({ currency, recipient, amount, op });
      i += 1;
    } else if (op.target === UNIV4_POOL_MANAGER && op.value > 0n && sel === "0x11da60b4" && op.data.length === 4) {
      // Native ETH settle{value: amt}()
      settles.push({ currency: ZERO_ADDRESS, amount: op.value, ops: [op] });
      i += 1;
    } else if (
      op.target === UNIV4_POOL_MANAGER &&
      op.value === 0n &&
      sel === "0xa5841194" &&
      op.data.length === 36 &&
      i + 2 < end
    ) {
      // ERC-20 sync(currency) + currency.transfer(PM, amount) + PM.settle()
      const currency = readAddressHex(op.data, 16).toLowerCase();
      const xfer = inner[i + 1]!;
      const settleOp = inner[i + 2]!;
      if (
        xfer.kind !== "call" ||
        xfer.target !== currency ||
        xfer.value !== 0n ||
        selectorOf(xfer.data) !== "0xa9059cbb" ||
        xfer.data.length !== 68 ||
        readAddressHex(xfer.data, 16).toLowerCase() !== UNIV4_POOL_MANAGER
      ) {
        return null;
      }
      const amount = readU256(xfer.data, 36);
      if (
        amount <= 0n ||
        settleOp.kind !== "call" ||
        settleOp.target !== UNIV4_POOL_MANAGER ||
        settleOp.value !== 0n ||
        selectorOf(settleOp.data) !== "0x11da60b4" ||
        settleOp.data.length !== 4
      ) {
        return null;
      }
      settles.push({ currency, amount, ops: [op, xfer, settleOp] });
      i += 3;
    } else {
      return null;
    }
  }

  if (swaps.length === 0) return null;
  return {
    block,
    outgoingOffset: abiBytes.outgoingOffset,
    hadLeadingClearState,
    trailingReturn,
    swaps,
    takes,
    settles,
  };
}

function rebuildUniV4UnlockBlock(
  d: DecomposedUniV4Unlock,
  extraMiddleOps: readonly DirectOp[] = [],
): DirectOp[] | null {
  const innerOps: DirectOp[] = [];
  if (d.hadLeadingClearState) innerOps.push({ kind: "clear_state" });
  innerOps.push(...d.swaps);
  for (const t of d.takes) innerOps.push(t.op);
  innerOps.push(...extraMiddleOps);
  for (const s of d.settles) innerOps.push(...s.ops);
  if (d.trailingReturn) innerOps.push({ kind: "return", data: d.trailingReturn });
  const encodedInner = encodeDirectScriptOps(innerOps);
  const spliced = spliceTrailingAbiBytes(d.block.data, d.outgoingOffset, encodedInner);
  if (!spliced) return null;
  return rebuildCallbackBlock(d.block, spliced);
}

/**
 * Optimization 1A: Fuse consecutive UniV4 `PoolManager.unlock(bytes)` blocks
 * whenever leg `i` does `take(midCurrency, executor, midAmt)` and leg `i+1`
 * immediately settles the exact same `(midCurrency, midAmt)` back into
 * PoolManager (ERC-20 `sync+transfer+settle` or native ETH `settle{value}`).
 *
 * Eliminates the redundant `unlock()` callback AND all intermediate ERC-20 /
 * ETH round-trip transfers via UniV4 flash accounting (~31k+ gas saved per
 * fused leg). Recursively optimizes inside outer callbacks (e.g. Morpho).
 */
export function fuseConsecutiveUniV4Unlocks(
  script: Uint8Array,
  executor: string,
): { readonly script: Uint8Array; readonly fusedCount: number } {
  const execLower = executor.toLowerCase();
  let totalFused = 0;

  const optimizeOps = (ops: DirectOp[], depth: number): DirectOp[] => {
    if (depth > 5) return ops;

    // Step 1: recursively optimize nested callback payloads first
    const recursed: DirectOp[] = [];
    for (let i = 0; i < ops.length; ) {
      const cb = matchCallbackBlockAt(ops, i);
      if (cb && cb.target !== UNIV4_POOL_MANAGER) {
        const abiBytes = findTrailingAbiBytes(cb.data);
        if (abiBytes) {
          const innerOps = parseDirectScriptOps(abiBytes.payload);
          if (innerOps && innerOps.length > 0) {
            const optInner = optimizeOps(innerOps, depth + 1);
            const encodedInner = encodeDirectScriptOps(optInner);
            if (Buffer.compare(encodedInner, abiBytes.payload) !== 0) {
              const spliced = spliceTrailingAbiBytes(cb.data, abiBytes.outgoingOffset, encodedInner);
              if (spliced) {
                recursed.push(...rebuildCallbackBlock(cb, spliced));
                i = cb.endIdx;
                continue;
              }
            }
          }
        }
        for (let k = cb.startIdx; k < cb.endIdx; k++) recursed.push(ops[k]!);
        i = cb.endIdx;
        continue;
      }
      recursed.push(ops[i]!);
      i += 1;
    }

    // Step 2: fuse adjacent UniV4 unlock() blocks iteratively
    const out: DirectOp[] = [];
    for (let i = 0; i < recursed.length; ) {
      const cbA = matchCallbackBlockAt(recursed, i);
      const decA = cbA ? decomposeUniV4Unlock(cbA) : null;
      if (!decA) {
        out.push(recursed[i]!);
        i += 1;
        continue;
      }

      let cur: DecomposedUniV4Unlock = decA;
      let nextIdx = cbA!.endIdx;
      let mergedAny = false;

      while (nextIdx < recursed.length) {
        const cbB = matchCallbackBlockAt(recursed, nextIdx);
        const decB = cbB ? decomposeUniV4Unlock(cbB) : null;
        if (!decB) break;

        // Find exact flash-accounting cancellation: take(mid, exec, amt) in cur
        // matched with settle(mid, amt) in decB.
        let matchTakeIdx = -1;
        let matchSettleIdx = -1;
        for (let ti = 0; ti < cur.takes.length && matchTakeIdx < 0; ti++) {
          const t = cur.takes[ti]!;
          if (t.recipient !== execLower) continue;
          for (let si = 0; si < decB.settles.length; si++) {
            const s = decB.settles[si]!;
            if (s.currency === t.currency && s.amount === t.amount) {
              matchTakeIdx = ti;
              matchSettleIdx = si;
              break;
            }
          }
        }
        if (matchTakeIdx < 0 || matchSettleIdx < 0) break;

        const nextTakes = [
          ...cur.takes.filter((_, idx) => idx !== matchTakeIdx),
          ...decB.takes,
        ];
        const nextSettles = [
          ...decB.settles.filter((_, idx) => idx !== matchSettleIdx),
          ...cur.settles,
        ];

        // Bonus netting: if same currency appears in both remaining takes & settles
        // (e.g. pure 2-hop UniV4 cycle WETH -> X -> WETH), net into pure profit take!
        const nettedTakes: typeof nextTakes = [];
        const usedSettles = new Set<number>();
        for (const t of nextTakes) {
          let netted = false;
          if (t.recipient === execLower) {
            for (let si = 0; si < nextSettles.length; si++) {
              if (usedSettles.has(si)) continue;
              const s = nextSettles[si]!;
              if (s.currency === t.currency) {
                if (t.amount > s.amount) {
                  const diff = t.amount - s.amount;
                  nettedTakes.push({
                    currency: t.currency,
                    recipient: t.recipient,
                    amount: diff,
                    op: encodeUniV4TakeOp(t.currency, t.recipient, diff),
                  });
                  usedSettles.add(si);
                  netted = true;
                  break;
                } else if (t.amount === s.amount) {
                  usedSettles.add(si);
                  netted = true;
                  break;
                }
              }
            }
          }
          if (!netted) nettedTakes.push(t);
        }
        const nettedSettles = nextSettles.filter((_, si) => !usedSettles.has(si));

        cur = {
          block: cur.block,
          outgoingOffset: cur.outgoingOffset,
          hadLeadingClearState: cur.hadLeadingClearState,
          trailingReturn: cur.trailingReturn ?? decB.trailingReturn,
          swaps: [...cur.swaps, ...decB.swaps],
          takes: nettedTakes,
          settles: nettedSettles,
        };
        nextIdx = cbB!.endIdx;
        mergedAny = true;
        totalFused += 1;
      }

      if (mergedAny) {
        const rebuilt = rebuildUniV4UnlockBlock(cur);
        if (rebuilt) {
          out.push(...rebuilt);
          i = nextIdx;
          continue;
        }
      }
      for (let k = cbA!.startIdx; k < cbA!.endIdx; k++) out.push(recursed[k]!);
      i = cbA!.endIdx;
    }

    return out;
  };

  const parsed = parseDirectScriptOps(script);
  if (!parsed) return { script, fusedCount: 0 };
  const optimized = optimizeOps(parsed, 0);
  if (totalFused === 0) return { script, fusedCount: 0 };
  return { script: encodeDirectScriptOps(optimized), fusedCount: totalFused };
}

function opsMentionAddress(ops: readonly DirectOp[], targetLower: string, depth = 0): boolean {
  if (depth > 5) return true; // fail closed
  for (const op of ops) {
    if (op.kind === "call" || op.kind === "call_cb") {
      if (op.target === targetLower) return true;
      const abiBytes = findTrailingAbiBytes(op.data);
      if (abiBytes) {
        const inner = parseDirectScriptOps(abiBytes.payload);
        if (inner && opsMentionAddress(inner, targetLower, depth + 1)) return true;
      }
    } else if (op.kind === "ensure_allowance") {
      if (op.token === targetLower || op.spender === targetLower) return true;
    } else if (op.kind === "raw") {
      // Conservative substring check for opaque 0x0e segments
      const needle = targetLower.slice(2);
      if (Buffer.from(op.bytes).toString("hex").includes(needle)) return true;
    }
  }
  return false;
}

function isMorphoRepaymentOp(op: DirectOp, flashToken: string, flashAmt: bigint): boolean {
  if (op.kind === "ensure_allowance") {
    return op.token === flashToken && op.spender === MORPHO_ADDRESS;
  }
  if (op.kind === "call" && op.value === 0n && op.target === flashToken) {
    const sel = selectorOf(op.data);
    if (sel === "0x095ea7b3" && op.data.length === 68) {
      return readAddressHex(op.data, 16).toLowerCase() === MORPHO_ADDRESS;
    }
    if (sel === "0xa9059cbb" && op.data.length === 68) {
      return readAddressHex(op.data, 16).toLowerCase() === MORPHO_ADDRESS && readU256(op.data, 36) === flashAmt;
    }
  }
  return false;
}

/**
 * Optimization 1B: First-Hop Flash-Swap Morpho Bypass.
 *
 * When a lowered script wraps an arbitrage inside Morpho `flashLoan(flashToken,
 * flashAmt, cb)` and Hop 0 supports native flash-swap / flash-accounting:
 *   - UniV3 `swap(recipient=exec, zfo, amountSpecified=flashAmt, limit, cb0)`
 *   - UniV4 `PoolManager.unlock(...)` settling `(flashToken, flashAmt)`
 *   - UniV2 `transfer(pool0, flashAmt) + swap(amt0Out, amt1Out, exec, "")`
 *   - Netted pure-UniV4 cycle (zero external flashToken settlement needed)
 *
 * Moves Hops `1..K-1` INSIDE Hop 0's callback before repaying Hop 0, completely
 * eliminating Morpho `flashLoan`, `onMorphoFlashLoan`, and 2× flash-token transfers
 * (~25k–35k gas saved). Caller MUST verify the returned script via `eth_simulateV1`
 * fail-closed against the Morpho-wrapped baseline.
 */
export function tryBypassMorphoViaFirstHopFlashSwap(
  script: Uint8Array,
  executor: string,
): {
  readonly script: Uint8Array;
  readonly scriptHex: string;
  readonly mode:
    | "univ3-flash"
    | "univ4-flash"
    | "univ2-flash"
    | "univ4-netted"
    | "univ3-last-flash"
    | "univ4-last-flash";
} | null {
  const execLower = executor.toLowerCase();
  const topOps = parseDirectScriptOps(script);
  if (!topOps || topOps.length === 0) return null;

  const morphoBlock = matchCallbackBlockAt(topOps, 0);
  if (
    !morphoBlock ||
    morphoBlock.endIdx !== topOps.length ||
    morphoBlock.target !== MORPHO_ADDRESS ||
    morphoBlock.value !== 0n ||
    selectorOf(morphoBlock.data) !== "0xe0232b42" ||
    morphoBlock.data.length < 132
  ) {
    return null;
  }

  const flashToken = readAddressHex(morphoBlock.data, 16).toLowerCase();
  const flashAmt = readU256(morphoBlock.data, 36);
  if (flashAmt <= 0n) return null;
  const morphoAbiBytes = findTrailingAbiBytes(morphoBlock.data);
  if (!morphoAbiBytes || morphoAbiBytes.outgoingOffset !== 132) return null;

  const cbOpsRaw = parseDirectScriptOps(morphoAbiBytes.payload);
  if (!cbOpsRaw || cbOpsRaw.length === 0) return null;

  // Strip leading CLEAR_STATE and Morpho repayment/approval ops
  let bodyStart = cbOpsRaw[0]!.kind === "clear_state" ? 1 : 0;
  let bodyEnd = cbOpsRaw.length;
  while (bodyEnd > bodyStart && isMorphoRepaymentOp(cbOpsRaw[bodyEnd - 1]!, flashToken, flashAmt)) {
    bodyEnd -= 1;
  }
  while (bodyStart < bodyEnd && isMorphoRepaymentOp(cbOpsRaw[bodyStart]!, flashToken, flashAmt)) {
    bodyStart += 1;
  }
  const body = cbOpsRaw.slice(bodyStart, bodyEnd);
  if (body.length === 0) return null;

  // Check Case 1 & 2 & 3: callback-bearing Hop 0 (UniV3 or UniV4)
  const firstCb = matchCallbackBlockAt(body, 0);
  if (firstCb) {
    const restOps = body.slice(firstCb.endIdx);
    if (opsMentionAddress(restOps, MORPHO_ADDRESS)) return null;

    // Case A & C: UniV4 PoolManager.unlock(...)
    const u4 = decomposeUniV4Unlock(firstCb);
    if (u4) {
      // Case A: Pure netted UniV4 cycle (no flashToken settlement needed at all!)
      if (restOps.length === 0 && u4.settles.length === 0) {
        const out = encodeDirectScriptOps(body.slice(0, firstCb.endIdx));
        return { script: out, scriptHex: hexlify(out), mode: "univ4-netted" };
      }
      // Case C: UniV4 Hop 0 settles (flashToken, flashAmt) via ERC-20 sync/transfer/settle
      if (
        restOps.length > 0 &&
        u4.settles.length === 1 &&
        u4.settles[0]!.currency === flashToken &&
        u4.settles[0]!.amount === flashAmt &&
        !opsMentionAddress(restOps, UNIV4_POOL_MANAGER)
      ) {
        const rebuilt = rebuildUniV4UnlockBlock(u4, restOps);
        if (!rebuilt) return null;
        const out = encodeDirectScriptOps(rebuilt);
        return { script: out, scriptHex: hexlify(out), mode: "univ4-flash" };
      }
    }

    // Case B: UniV3 swap(recipient, zeroForOne, amountSpecified, sqrtPriceLimitX96, cbBytes)
    if (
      restOps.length > 0 &&
      firstCb.value === 0n &&
      selectorOf(firstCb.data) === "0x128acb08" &&
      firstCb.data.length >= 196 &&
      !opsMentionAddress(restOps, firstCb.target)
    ) {
      const recipient = readAddressHex(firstCb.data, 16).toLowerCase();
      const amountSpecified = readU256(firstCb.data, 68);
      // Exact-in UniV3 swap with recipient == executor and positive int256 amountSpecified == flashAmt
      if (recipient === execLower && amountSpecified === flashAmt && (amountSpecified >> 255n) === 0n) {
        const v3AbiBytes = findTrailingAbiBytes(firstCb.data);
        if (v3AbiBytes && v3AbiBytes.outgoingOffset === 196) {
          const v3CbOps = parseDirectScriptOps(v3AbiBytes.payload);
          if (v3CbOps && v3CbOps.length > 0) {
            const v3Start = v3CbOps[0]!.kind === "clear_state" ? 1 : 0;
            const v3Body = v3CbOps.slice(v3Start);
            // Verify Hop 0 callback pays exactly flashToken.transfer(pool0, flashAmt)
            if (
              v3Body.length === 1 &&
              v3Body[0]!.kind === "call" &&
              v3Body[0]!.target === flashToken &&
              v3Body[0]!.value === 0n &&
              selectorOf(v3Body[0]!.data) === "0xa9059cbb" &&
              v3Body[0]!.data.length === 68 &&
              readAddressHex(v3Body[0]!.data, 16).toLowerCase() === firstCb.target &&
              readU256(v3Body[0]!.data, 36) === flashAmt
            ) {
              const newV3CbOps: DirectOp[] = [
                { kind: "clear_state" },
                ...restOps,
                v3Body[0]!,
              ];
              const spliced = spliceTrailingAbiBytes(
                firstCb.data,
                v3AbiBytes.outgoingOffset,
                encodeDirectScriptOps(newV3CbOps),
              );
              if (!spliced) return null;
              const out = encodeDirectScriptOps(rebuildCallbackBlock(firstCb, spliced));
              return { script: out, scriptHex: hexlify(out), mode: "univ3-flash" };
            }
          }
        }
      }
    }
  }

  // Case D: UniV2 Hop 0: [CALL(flashToken, transfer(pool0, flashAmt)), CALL(pool0, swap(amt0Out, amt1Out, exec, ""))]
  if (
    body.length >= 3 &&
    body[0]!.kind === "call" &&
    body[1]!.kind === "call" &&
    body[0]!.value === 0n &&
    body[1]!.value === 0n &&
    body[0]!.target === flashToken &&
    selectorOf(body[0]!.data) === "0xa9059cbb" &&
    body[0]!.data.length === 68 &&
    readU256(body[0]!.data, 36) === flashAmt
  ) {
    const pool0 = readAddressHex(body[0]!.data, 16).toLowerCase();
    const swapOp = body[1]!;
    const restOps = body.slice(2);
    if (
      swapOp.target === pool0 &&
      selectorOf(swapOp.data) === "0x022c0d9f" &&
      swapOp.data.length === 164 &&
      readAddressHex(swapOp.data, 80).toLowerCase() === execLower &&
      readU256(swapOp.data, 100) === 128n &&
      readU256(swapOp.data, 132) === 0n &&
      !opsMentionAddress(restOps, pool0) &&
      !opsMentionAddress(restOps, MORPHO_ADDRESS)
    ) {
      const cbPayload = encodeDirectScriptOps([
        { kind: "clear_state" },
        ...restOps,
        body[0]!,
      ]);
      const splicedSwap = spliceTrailingAbiBytes(swapOp.data, 164, cbPayload);
      if (!splicedSwap) return null;
      const out = encodeDirectScriptOps([
        { kind: "set_field2", offset: 164 },
        { kind: "call", target: pool0, data: splicedSwap, value: 0n },
        { kind: "clear_state" },
      ]);
      return { script: out, scriptHex: hexlify(out), mode: "univ2-flash" };
    }
  }

  // Case E & F: Last-Hop Flash-Swap Morpho Bypass!
  // When Hop 0 is not flash-swap capable (e.g. WETH.withdraw, Curve, Ekubo, Fluid,
  // Clear), but the LAST hop (K-1) is UniV3 swap (0x128acb08) or UniV4 unlock
  // (0x48c89491) outputting `flashToken` (`flashAmt + profit`) to `executor` BEFORE
  // collecting its input token in its callback: lift Hop K-1 to the outer call and
  // execute Hops 0..K-2 INSIDE Hop K-1's callback! Eliminates Morpho completely.
  let lastBlock: ParsedCallbackBlock | null = null;
  for (let i = 0; i < body.length; ) {
    const cb = matchCallbackBlockAt(body, i);
    if (cb) {
      if (cb.endIdx === body.length) lastBlock = cb;
      i = cb.endIdx;
    } else {
      i += 1;
    }
  }
  if (lastBlock && lastBlock.startIdx > 0) {
    const prevOps = body.slice(0, lastBlock.startIdx);
    if (!opsMentionAddress(prevOps, MORPHO_ADDRESS)) {
      // Case E: Last hop is UniV3 swap(recipient=exec, zfo, amountSpecified>0, limit, cb)
      if (
        lastBlock.value === 0n &&
        selectorOf(lastBlock.data) === "0x128acb08" &&
        lastBlock.data.length >= 196 &&
        !opsMentionAddress(prevOps, lastBlock.target)
      ) {
        const recipient = readAddressHex(lastBlock.data, 16).toLowerCase();
        const amountSpecified = readU256(lastBlock.data, 68);
        if (recipient === execLower && amountSpecified > 0n && (amountSpecified >> 255n) === 0n) {
          const v3AbiBytes = findTrailingAbiBytes(lastBlock.data);
          if (v3AbiBytes && v3AbiBytes.outgoingOffset === 196) {
            const v3CbOps = parseDirectScriptOps(v3AbiBytes.payload);
            if (v3CbOps && v3CbOps.length > 0) {
              const v3Start = v3CbOps[0]!.kind === "clear_state" ? 1 : 0;
              const v3Body = v3CbOps.slice(v3Start);
              // Confirm callback ends by paying a non-flashToken input to lastBlock.target
              const tailPay = v3Body[v3Body.length - 1]!;
              if (
                v3Body.length >= 1 &&
                !opsMentionAddress(v3Body, MORPHO_ADDRESS) &&
                tailPay.kind === "call" &&
                tailPay.target !== flashToken &&
                tailPay.value === 0n &&
                selectorOf(tailPay.data) === "0xa9059cbb" &&
                tailPay.data.length === 68 &&
                readAddressHex(tailPay.data, 16).toLowerCase() === lastBlock.target
              ) {
                const newV3CbOps: DirectOp[] = [
                  { kind: "clear_state" },
                  ...prevOps,
                  ...v3Body,
                ];
                const spliced = spliceTrailingAbiBytes(
                  lastBlock.data,
                  v3AbiBytes.outgoingOffset,
                  encodeDirectScriptOps(newV3CbOps),
                );
                if (spliced) {
                  const out = encodeDirectScriptOps(rebuildCallbackBlock(lastBlock, spliced));
                  return { script: out, scriptHex: hexlify(out), mode: "univ3-last-flash" };
                }
              }
            }
          }
        }
      }

      // Case F: Last hop is UniV4 unlock() taking >= flashAmt of flashToken to executor
      const u4Last = decomposeUniV4Unlock(lastBlock);
      if (
        u4Last &&
        !opsMentionAddress(prevOps, UNIV4_POOL_MANAGER) &&
        u4Last.takes.some((t) => t.currency === flashToken && t.recipient === execLower && t.amount >= flashAmt)
      ) {
        const rebuilt = rebuildUniV4UnlockBlock(u4Last, prevOps);
        if (rebuilt) {
          const out = encodeDirectScriptOps(rebuilt);
          return { script: out, scriptHex: hexlify(out), mode: "univ4-last-flash" };
        }
      }
    }
  }

  return null;
}

/**
 * Optimization 2 (Encoder Pass): Compress a direct BotVM v2 script for BotVM v3
 * by folding `[0x02 SET_FIELD2(f2), 0x00 CALL(target, data), 0x05 CLEAR_STATE]`
 * into BotVM v3's fused `0x11 CALL_CB(f2, target, data')` opcode and stripping
 * the now-redundant leading `0x05 CLEAR_STATE` inside each callback payload
 * (BotVM v3's `0x11` auto-clears `STATE_SLOT` on callback entry).
 */
export function compressDirectScriptForV3(script: Uint8Array): Uint8Array {
  const compressOps = (ops: DirectOp[], stripLeadingClear: boolean, depth: number): DirectOp[] => {
    if (depth > 6) return ops;
    const start = stripLeadingClear && ops.length > 0 && ops[0]!.kind === "clear_state" ? 1 : 0;
    const out: DirectOp[] = [];
    for (let i = start; i < ops.length; ) {
      const cb = matchCallbackBlockAt(ops, i);
      if (cb && cb.value === 0n && cb.field2 >= 1 && cb.field2 <= 0xffff) {
        let newData = cb.data;
        const abiBytes = findTrailingAbiBytes(cb.data);
        if (abiBytes) {
          const innerOps = parseDirectScriptOps(abiBytes.payload);
          if (innerOps && innerOps.length > 0) {
            const compressedInner = compressOps(innerOps, true, depth + 1);
            const encodedInner = encodeDirectScriptOps(compressedInner);
            const spliced = spliceTrailingAbiBytes(cb.data, abiBytes.outgoingOffset, encodedInner);
            if (spliced) newData = spliced;
          }
        }
        if (newData.length <= 0xffff) {
          out.push({ kind: "call_cb", field2: cb.field2, target: cb.target, data: newData });
        } else {
          out.push(...rebuildCallbackBlock(cb, newData));
        }
        i = cb.endIdx;
        continue;
      }
      out.push(ops[i]!);
      i += 1;
    }
    return out;
  };

  const parsed = parseDirectScriptOps(script);
  if (!parsed) return script;
  return encodeDirectScriptOps(compressOps(parsed, false, 0));
}
