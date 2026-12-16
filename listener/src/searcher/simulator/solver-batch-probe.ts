import { AbiCoder, concat, getAddress, getBytes, hexlify } from "ethers";

const ABI = AbiCoder.defaultAbiCoder();
const SOLVER_BATCH_MAGIC = 0xba7c1001n;

/**
 * Per-item gas ceiling inside SolverBatchProbe. Normal 2-5 hop arbitrage trials
 * consume ~180k-950k gas; any item reverting near this cap (or hitting an
 * observer anomaly) automatically falls back to standalone TX_GAS (16.77M)
 * simulation so zero false OOGs or altered observer verdicts can occur.
 */
export const SOLVER_BATCH_ITEM_GAS_CAP = 3_500_000n;
/**
 * Sized to EIP-7825 per-tx `TX_GAS` (16.77M) minus the 1.6M batch stop reserve:
 * 3-5 hop RuntimeAmountProgram trials average ~1.2M-1.6M gas, so 9 items fit in a
 * single outer call without overflowing into sequential `retryTail` round-trips.
 */
export const SOLVER_BATCH_MAX_ITEMS_PER_CALL = 4;
export const SOLVER_BATCH_MAX_CALLS_PER_SIM = 2;

interface AsmBuilder {
  op(...bytes: number[]): AsmBuilder;
  push1(v: number): AsmBuilder;
  push2(v: number): AsmBuilder;
  push3(v: number): AsmBuilder;
  push4(v: number): AsmBuilder;
  pushAddr(addr: string): AsmBuilder;
  label(name: string): AsmBuilder;
  jump(name: string): AsmBuilder;
  jumpi(name: string): AsmBuilder;
}

function assembleEvm(build: (c: AsmBuilder) => void): string {
  const ops: number[] = [];
  const labels = new Map<string, number>();
  const refs: Array<[number, string]> = [];
  const ctx: AsmBuilder = {
    op(...bytes) {
      for (const b of bytes) ops.push(b);
      return ctx;
    },
    push1(v) {
      ops.push(0x60, v & 0xff);
      return ctx;
    },
    push2(v) {
      ops.push(0x61, (v >> 8) & 0xff, v & 0xff);
      return ctx;
    },
    push3(v) {
      ops.push(0x62, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff);
      return ctx;
    },
    push4(v) {
      ops.push(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
      return ctx;
    },
    pushAddr(addr) {
      ops.push(0x73, ...getBytes(addr));
      return ctx;
    },
    label(name) {
      labels.set(name, ops.length);
      ops.push(0x5b);
      return ctx;
    },
    jump(name) {
      ops.push(0x61, 0, 0);
      refs.push([ops.length - 2, name]);
      ops.push(0x56);
      return ctx;
    },
    jumpi(name) {
      ops.push(0x61, 0, 0);
      refs.push([ops.length - 2, name]);
      ops.push(0x57);
      return ctx;
    },
  };
  build(ctx);
  for (const [pos, name] of refs) {
    const dest = labels.get(name);
    if (dest === undefined) throw new Error(`missing EVM label ${name}`);
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return hexlify(Uint8Array.from(ops));
}

const solverOwnerCodeCache = new Map<string, string>();

/**
 * Installed on `owner` ONLY inside `eth_simulateV1` stateOverrides (`validation: false`).
 * Preserves exact `tx.origin == owner` and `msg.sender == owner` at `BotVM`, measures
 * pre/post `profitToken.balanceOf(executor)` via STATICCALL inside the same child frame,
 * and reverts the child frame after packing `(magic, status, gasUsed, preBalance, postBalance, returnData)`
 * so pool reserves, flashloans, ticks, balances, and transient storage roll back 100% between trials.
 */
export function buildSolverBatchOwnerCode(executor: string): string {
  const cacheKey = executor.toLowerCase();
  const cached = solverOwnerCodeCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const code = assembleEvm((c) => {
    c.push1(0x04).op(0x36, 0x10).jumpi("stop");
    c.op(0x5f, 0x35).push1(0xe0).op(0x1c);
    c.op(0x80).push4(0xba7c1001).op(0x14).jumpi("probeOne");
    c.push4(0xba7c1000).op(0x14).jumpi("runBatch");
    c.op(0x5f, 0x5f, 0xfd);
    c.label("stop").op(0x00);

    // probeOne: [0xba7c1001:4][profitToken:32][gasCap:32][botvmCalldata:len]
    c.label("probeOne");
    c.op(0x50).op(0x33, 0x30, 0x14).jumpi("selfOk").op(0x5f, 0x5f, 0xfd);
    c.label("selfOk");
    c.push1(0x44).op(0x36, 0x10, 0x15).jumpi("sizeOk").op(0x5f, 0x5f, 0xfd);
    c.label("sizeOk");
    // mem[0x60] = profitToken
    c.push1(0x04).op(0x35).push1(0x60).op(0x52);
    // mem[0x00..0x24] = balanceOf(executor)
    c.push4(0x70a08231).push1(0xe0).op(0x1b, 0x5f, 0x52);
    c.pushAddr(executor).push1(0x04).op(0x52);
    // STATICCALL(gas, profitToken, 0, 0x24, 0x40, 0x20)
    c.push1(0x20)
      .push1(0x40)
      .push1(0x24)
      .op(0x5f)
      .push1(0x60)
      .op(0x51, 0x5a, 0xfa);
    c.op(0x3d).push1(0x20).op(0x14, 0x16).jumpi("preOk");
    c.jump("observerFailed");

    c.label("preOk");
    // mem[0x80] = preBalance
    c.push1(0x40).op(0x51).push1(0x80).op(0x52);
    // len = calldatasize - 0x44 -> mem[0x00], copy botvmCalldata to mem[0x0100]
    c.push1(0x44).op(0x36, 0x03).op(0x5f, 0x52);
    c.op(0x5f, 0x51).push1(0x44).push2(0x0100).op(0x37);
    // mem[0xc0] = gasBefore
    c.op(0x5a).push1(0xc0).op(0x52);
    // CALL(gasCap, executor, 0, 0x0100, len, 0, 0)
    c.op(0x5f, 0x5f)
      .op(0x5f, 0x51)
      .push2(0x0100)
      .op(0x5f)
      .pushAddr(executor)
      .push1(0x24)
      .op(0x35, 0xf1);
    c.push1(0xe0).op(0x52);
    // mem[0xc0] = gasBefore - gasAfter
    c.op(0x5a).push1(0xc0).op(0x51).op(0x03).push1(0xc0).op(0x52);

    c.push1(0xe0).op(0x51).jumpi("mainSuccess");
    // Main reverted (status = 0): pack [magic, 0, gasUsed, preBalance, 0, retLen, returnData] and REVERT
    c.push4(0xba7c1001).push3(0x010000).op(0x52);
    c.op(0x5f).push3(0x010020).op(0x52);
    c.push1(0xc0).op(0x51).push3(0x010040).op(0x52);
    c.push1(0x80).op(0x51).push3(0x010060).op(0x52);
    c.op(0x5f).push3(0x010080).op(0x52);
    c.op(0x3d).push3(0x0100a0).op(0x52);
    c.op(0x3d, 0x5f).push3(0x0100c0).op(0x3e);
    c.op(0x3d).push1(0xc0).op(0x01).push3(0x010000).op(0xfd);

    c.label("mainSuccess");
    // Measure postBalance via STATICCALL(gas, profitToken, 0, 0x24, 0x40, 0x20)
    c.push4(0x70a08231).push1(0xe0).op(0x1b, 0x5f, 0x52);
    c.pushAddr(executor).push1(0x04).op(0x52);
    c.push1(0x20)
      .push1(0x40)
      .push1(0x24)
      .op(0x5f)
      .push1(0x60)
      .op(0x51, 0x5a, 0xfa);
    c.op(0x3d).push1(0x20).op(0x14, 0x16).jumpi("postOk");
    c.jump("observerFailed");

    c.label("postOk");
    c.push1(0x40).op(0x51).push3(0x010080).op(0x52);
    c.push4(0xba7c1001).push3(0x010000).op(0x52);
    c.push1(0x01).push3(0x010020).op(0x52);
    c.push1(0xc0).op(0x51).push3(0x010040).op(0x52);
    c.push1(0x80).op(0x51).push3(0x010060).op(0x52);
    c.op(0x5f).push3(0x0100a0).op(0x52);
    c.push1(0xc0).push3(0x010000).op(0xfd);

    c.label("observerFailed");
    c.push4(0xba7c1001).push3(0x010000).op(0x52);
    c.push1(0x02).push3(0x010020).op(0x52);
    c.op(0x5f).push3(0x010040).op(0x52);
    c.op(0x5f).push3(0x010060).op(0x52);
    c.op(0x5f).push3(0x010080).op(0x52);
    c.op(0x5f).push3(0x0100a0).op(0x52);
    c.push1(0xc0).push3(0x010000).op(0xfd);

    // runBatch: stream of [profitToken:32][gasCap:32][len:32][botvmCalldata:len]
    c.label("runBatch");
    c.push1(0x04).op(0x5f, 0x52);
    c.op(0x5f).push1(0x20).op(0x52);
    c.push3(0x010020).push1(0x40).op(0x52);

    c.label("batchLoop");
    c.op(0x36).op(0x5f, 0x51).op(0x10).jumpi("batchBody");
    c.jump("batchFinish");
    c.label("batchBody");
    c.op(0x36).op(0x5f, 0x51).push1(0x60).op(0x01).op(0x11).jumpi("batchFinish");
    c.op(0x5f, 0x51, 0x35).push1(0x60).op(0x52);
    c.op(0x5f, 0x51).push1(0x20).op(0x01, 0x35).push1(0x80).op(0x52);
    c.op(0x5f, 0x51).push1(0x40).op(0x01, 0x35).push1(0xa0).op(0x52);
    c.push2(0xfd00).push1(0xa0).op(0x51).push1(0x44).op(0x01).op(0x11).jumpi("batchFinish");
    c.push3(0x186a00).op(0x5a, 0x10).jumpi("batchFinish");

    c.push4(0xba7c1001).push1(0xe0).op(0x1b).push2(0x0100).op(0x52);
    c.push1(0x60).op(0x51).push2(0x0104).op(0x52);
    c.push1(0x80).op(0x51).push2(0x0124).op(0x52);
    c.push1(0xa0).op(0x51).op(0x5f, 0x51).push1(0x60).op(0x01).push2(0x0144).op(0x37);
    c.op(0x5f, 0x5f)
      .push1(0xa0)
      .op(0x51)
      .push1(0x44)
      .op(0x01)
      .push2(0x0100)
      .op(0x5f, 0x30)
      .push2(0xea60)
      .op(0x5a, 0x03)
      .op(0xf1);
    c.jumpi("batchFinish");
    c.push1(0xc0).op(0x3d, 0x10).jumpi("batchFinish");
    c.push1(0x20).op(0x5f).push1(0xc0).op(0x3e);
    c.push1(0xc0).op(0x51).push4(0xba7c1001).op(0x14, 0x15).jumpi("batchFinish");
    c.push1(0x40)
      .op(0x51)
      .op(0x3d, 0x81, 0x52)
      .op(0x3d, 0x5f)
      .op(0x82)
      .push1(0x20)
      .op(0x01)
      .op(0x3e);
    c.op(0x3d).push1(0x20).op(0x01).op(0x01).push1(0x40).op(0x52);
    c.push1(0x20).op(0x51).push1(0x01).op(0x01).push1(0x20).op(0x52);
    c.op(0x5f, 0x51).push1(0x60).op(0x01).push1(0xa0).op(0x51).op(0x01).op(0x5f, 0x52);
    c.jump("batchLoop");
    c.label("batchFinish");
    c.push1(0x20).op(0x51).push3(0x010000).op(0x52);
    c.push3(0x010000).push1(0x40).op(0x51).op(0x03).push3(0x010000).op(0xf3);
  });
  solverOwnerCodeCache.set(cacheKey, code);
  return code;
}

import { addressToBytes, uint256ToBytes } from "../../shared/compiler/encoder.js";

const solverBatchAddrCache = new Map<string, string>();
function fastSolverChecksum(addr: string): string {
  const hit = solverBatchAddrCache.get(addr);
  if (hit !== undefined) return hit;
  const cs = getAddress(addr);
  if (solverBatchAddrCache.size >= 4096) solverBatchAddrCache.clear();
  solverBatchAddrCache.set(addr, cs);
  solverBatchAddrCache.set(cs, cs);
  return cs;
}

export interface CompiledSolverBatchItem {
  readonly profitToken: string;
  readonly executeCalldata: Uint8Array;
}

const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
function fastSolverBytes(hex: string): Uint8Array {
  if (HEX_BYTES_RE.test(hex)) return Buffer.from(hex.slice(2), "hex");
  return getBytes(hex);
}

export function buildSolverBatchItem(
  profitToken: string,
  calldataHex: string,
): CompiledSolverBatchItem | null {
  const executeCalldata = fastSolverBytes(calldataHex);
  if (68 + executeCalldata.length > 0xfd00) return null;
  return {
    profitToken: fastSolverChecksum(profitToken),
    executeCalldata,
  };
}

export function encodeSolverBatchCalldata(
  items: readonly CompiledSolverBatchItem[],
  gasCap = SOLVER_BATCH_ITEM_GAS_CAP,
): string {
  const gasBytes = uint256ToBytes(gasCap);
  let totalLen = 4;
  for (let i = 0; i < items.length; i++) {
    totalLen += 96 + items[i]!.executeCalldata.length;
  }
  const out = new Uint8Array(totalLen);
  out[0] = 0xba;
  out[1] = 0x7c;
  out[2] = 0x10;
  out[3] = 0x00;
  let offset = 4;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    out.set(addressToBytes(item.profitToken), offset + 12);
    out.set(gasBytes, offset + 32);
    out.set(uint256ToBytes(BigInt(item.executeCalldata.length)), offset + 64);
    out.set(item.executeCalldata, offset + 96);
    offset += 96 + item.executeCalldata.length;
  }
  return "0x" + Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString("hex");
}

export interface DecodedSolverBatchOutcome {
  readonly status: "success" | "revert" | "observer-failed";
  readonly gasUsed: bigint;
  readonly preBalance: bigint;
  readonly postBalance: bigint;
  readonly returnData: string;
  readonly nearGasCap: boolean;
}

export function decodeSolverBatchReturnData(
  returnDataHex: string,
  expectedMaxItems: number,
  gasCap = SOLVER_BATCH_ITEM_GAS_CAP,
): DecodedSolverBatchOutcome[] {
  const bytes = fastSolverBytes(returnDataHex);
  const ret = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Read full-width words directly from the checked frame, including high balance bits.
  const word = (offset: number) => BigInt("0x" + ret.toString("hex", offset, offset + 32));
  if (ret.length < 32) throw new Error("malformed SolverBatchProbe returnData");
  const processed = Number(word(0));
  if (!Number.isSafeInteger(processed) || processed < 0 || processed > expectedMaxItems) {
    throw new Error(`invalid SolverBatchProbe processed count ${processed}`);
  }
  let pos = 32;
  const out: DecodedSolverBatchOutcome[] = [];
  for (let i = 0; i < processed; i++) {
    if (pos + 32 > ret.length) throw new Error("truncated SolverBatchProbe item length");
    const rsize = Number(word(pos));
    pos += 32;
    if (rsize < 192 || pos + rsize > ret.length) throw new Error("truncated SolverBatchProbe item body");
    const start = pos;
    pos += rsize;
    const magic = word(start);
    if (magic !== SOLVER_BATCH_MAGIC) throw new Error("invalid SolverBatchProbe item magic");
    const statusWord = word(start + 32);
    const gasUsed = word(start + 64);
    const preBalance = word(start + 96);
    const postBalance = word(start + 128);
    const retLen = Number(word(start + 160));
    if (statusWord === 1n) {
      out.push({
        status: "success",
        gasUsed,
        preBalance,
        postBalance,
        returnData: "0x",
        nearGasCap: false,
      });
    } else if (statusWord === 0n) {
      if (192 + retLen > rsize) {
        throw new Error("truncated SolverBatchProbe revert payload");
      }
      const rawErr = "0x" + ret.toString("hex", start + 192, start + 192 + retLen);
      out.push({
        status: "revert",
        gasUsed,
        preBalance,
        postBalance: 0n,
        returnData: rawErr,
        nearGasCap: gasUsed >= gasCap - 150_000n,
      });
    } else {
      out.push({
        status: "observer-failed",
        gasUsed: 0n,
        preBalance: 0n,
        postBalance: 0n,
        returnData: "0x",
        nearGasCap: false,
      });
    }
  }
  return out;
}

export interface DeduplicatedSolverBatchPlan<T> {
  /** Unique leader items in deterministic first-seen order (executed once in EVM). */
  readonly uniqueItems: readonly T[];
  /** Mapping from every original input index `i` to its leader index in `uniqueItems`. */
  readonly originalToUnique: readonly number[];
  /** Grouping of all original indices sharing each leader index in `uniqueItems`. */
  readonly groupsByUnique: ReadonlyArray<readonly number[]>;
  /** Number of redundant trials eliminated before RPC dispatch. */
  readonly duplicateCount: number;
}

/**
 * Canonical intra-context execution key for `SolverBatchProbe` deduplication.
 * Callers MUST only deduplicate items that already share the exact same pinned state
 * context (`source`, `header`, `prefixCalls`, `extraStateDiffOverrides`, `blockFeeRecipient`).
 */
export function solverBatchExecutionDedupKey(
  profitToken: string,
  flashAmount: bigint,
  calldataHex: string,
): string {
  return `${profitToken.toLowerCase()}:${flashAmount.toString(16)}:${calldataHex.toLowerCase()}`;
}

/**
 * Shared batch-level deduplication for BlockScan, Backrun, and State-Stream solver waves.
 * Collapses identical intra-context trials before chunking into `SolverBatchProbe` envelopes
 * while preserving exact 1-to-1 result restoration for every original caller slot.
 */
export function deduplicateSolverBatchItems<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): DeduplicatedSolverBatchPlan<T> {
  if (items.length <= 1) {
    return {
      uniqueItems: items,
      originalToUnique: items.length === 1 ? [0] : [],
      groupsByUnique: items.length === 1 ? [[0]] : [],
      duplicateCount: 0,
    };
  }
  const uniqueItems: T[] = [];
  const originalToUnique = new Array<number>(items.length);
  const groupsByUnique: number[][] = [];
  const keyToUniqueIdx = new Map<string, number>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const key = keyOf(item);
    let uIdx = keyToUniqueIdx.get(key);
    if (uIdx === undefined) {
      uIdx = uniqueItems.length;
      keyToUniqueIdx.set(key, uIdx);
      uniqueItems.push(item);
      groupsByUnique.push([i]);
    } else {
      groupsByUnique[uIdx]!.push(i);
    }
    originalToUnique[i] = uIdx;
  }

  return {
    uniqueItems,
    originalToUnique,
    groupsByUnique,
    duplicateCount: items.length - uniqueItems.length,
  };
}
