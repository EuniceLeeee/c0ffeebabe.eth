import { createRequire } from "node:module";
import { aboveSpread, resolvePairedEnumerationOptions, type DfsQuote, type enumeratePairedDfs, type PairedEnumerationInput, type PairedEnumerationMethod } from "./blockscan-paired-dfs.js";
import { cachedDfsQuoteFloats } from "./blockscan-hop-quotes.js";
import { RUST_ENUMERATOR_API_VERSION, RUST_ENUMERATOR_BINARY, verifyRustEnumerationArtifact } from "./blockscan-rust-artifact.js";

type EnumerationStats = ReturnType<typeof enumeratePairedDfs>;
type NativeQuote = Omit<DfsQuote, "value"> & { readonly value?: NonNullable<DfsQuote["value"]> };
type NativeInput = Omit<PairedEnumerationInput, "onCycle" | "quotes"> & {
  quotes: readonly NativeQuote[]; traversal: PairedEnumerationMethod;
  threads: number; memoryLimitBytes: number;
};
type CompactJointNativeInput = {
  from: Uint32Array;
  to: Uint32Array;
  pool: Uint32Array;
  hasValue: Uint8Array;
  valFloat: Float64Array;
  quoteFloat: Float64Array;
  bigintWords: Uint32Array;
  bigintOffsets: Uint32Array;
  tokenNames: string[];
  poolsLen: number;
  signalBuys: Uint32Array;
  signalSells: Uint32Array;
  fundingTokens: Uint32Array;
  fundingEmpty: boolean;
  minSpreadBps: number;
  maxHops: number;
  allowRepeatedPools: boolean;
  allowRepeatedTokens: boolean;
  prefixPruningEnabled: boolean;
  maxPrefixDrawdownBps: number;
  hopTokensPerStep: number;
  deadlineAtMs: number;
  threads: number;
  memoryLimitBytes: number;
};
interface NativeEnumerator {
  apiVersion(): number;
  enumerate(input: NativeInput, onCycle: (indices: number[], num: bigint, den: bigint) => void): EnumerationStats;
  enumerateJointCompact?: (input: CompactJointNativeInput, onCycle: (indices: number[], num: bigint, den: bigint) => void) => EnumerationStats;
}
let native: NativeEnumerator | undefined;
const require = createRequire(import.meta.url);

type PackedQuoteBigInts = {
  readonly words: Uint32Array;
  readonly o1: number;
  readonly o2: number;
  readonly o3: number;
};
const packedQuoteBigIntMemo = new WeakMap<DfsQuote, PackedQuoteBigInts>();

function pushBigIntU32(value: bigint, out: number[]): void {
  let v = value;
  while (v > 0n) {
    out.push(Number(v & 0xffffffffn));
    v >>= 32n;
  }
}

function getPackedQuoteBigInts(quote: DfsQuote): PackedQuoteBigInts {
  let hit = packedQuoteBigIntMemo.get(quote);
  if (hit !== undefined) return hit;
  const buf: number[] = [];
  pushBigIntU32(quote.num, buf);
  const o1 = buf.length;
  pushBigIntU32(quote.den, buf);
  const o2 = buf.length;
  if (quote.value !== null) {
    pushBigIntU32(quote.value.num, buf);
    const o3 = buf.length;
    pushBigIntU32(quote.value.den, buf);
    hit = { words: Uint32Array.from(buf), o1, o2, o3 };
  } else {
    hit = { words: Uint32Array.from(buf), o1, o2, o3: o2 };
  }
  packedQuoteBigIntMemo.set(quote, hit);
  return hit;
}

function load(): NativeEnumerator {
  if (!native) {
    try {
      verifyRustEnumerationArtifact();
      const candidate = require(RUST_ENUMERATOR_BINARY) as NativeEnumerator;
      if (candidate.apiVersion() !== RUST_ENUMERATOR_API_VERSION || typeof candidate.enumerate !== "function") {
        throw new Error("unsupported Rust enumeration interface");
      }
      native = candidate;
    } catch (cause) {
      // Never silently fall back: that would hide which engine a timed run used.
      throw new Error("Rust enumeration is unavailable; run npm run build:enumerator in listener, or explicitly select SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND=typescript", { cause });
    }
  }
  return native;
}

function invokeCompactJoint(
  addon: NativeEnumerator,
  input: PairedEnumerationInput,
  options: ReturnType<typeof resolvePairedEnumerationOptions>,
  emitCycle: (indices: number[], num: bigint, den: bigint) => void,
): EnumerationStats {
  const memoryLimitBytes = options.rustScratchMb * 1024 * 1024;
  if (!Number.isSafeInteger(input.minSpreadBps) || input.minSpreadBps < 0 ||
      !Number.isSafeInteger(input.maxHops) || input.maxHops < 2) {
    throw new Error("paired enumeration requires integer spread bps and maxHops >= 2");
  }
  const emptyStats = (): EnumerationStats => addon.enumerateJointCompact!({
    from: new Uint32Array(0),
    to: new Uint32Array(0),
    pool: new Uint32Array(0),
    hasValue: new Uint8Array(0),
    valFloat: new Float64Array(0),
    quoteFloat: new Float64Array(0),
    bigintWords: new Uint32Array(0),
    bigintOffsets: new Uint32Array([0]),
    tokenNames: [],
    poolsLen: 0,
    signalBuys: new Uint32Array(0),
    signalSells: new Uint32Array(0),
    fundingTokens: new Uint32Array(0),
    fundingEmpty: true,
    minSpreadBps: input.minSpreadBps,
    maxHops: input.maxHops,
    allowRepeatedPools: options.allowRepeatedPools,
    allowRepeatedTokens: options.allowRepeatedTokens,
    prefixPruningEnabled: options.prefixPruningEnabled,
    maxPrefixDrawdownBps: options.maxPrefixDrawdownBps,
    hopTokensPerStep: options.hopTokensPerStep,
    deadlineAtMs: input.deadlineAtMs,
    threads: options.rustThreads,
    memoryLimitBytes,
  }, emitCycle);

  if (Date.now() >= input.deadlineAtMs) return emptyStats();

  const quotes = input.quotes;
  const quoteCount = quotes.length;
  const from = new Uint32Array(quoteCount);
  const to = new Uint32Array(quoteCount);
  const pool = new Uint32Array(quoteCount);
  const hasValue = new Uint8Array(quoteCount);
  const valFloat = new Float64Array(quoteCount);
  const quoteFloat = new Float64Array(quoteCount);
  const packed = new Array<PackedQuoteBigInts>(quoteCount);

  const tokenIds = new Map<string, number>();
  const tokenNames: string[] = [];
  const poolIds = new Map<string, number>();
  const byId = new Map<string, number>();
  let totalWords = 0;

  for (let i = 0; i < quoteCount; i++) {
    if ((i & 1023) === 0 && Date.now() >= input.deadlineAtMs) return emptyStats();
    const quote = quotes[i]!;
    if (byId.has(quote.id)) throw new Error("duplicate directed quote id");
    if (quote.num <= 0n || quote.den <= 0n) throw new Error("invalid directed quote amount");
    if (quote.value !== null && (quote.value.num <= 0n || quote.value.den <= 0n)) {
      throw new Error("invalid quote value");
    }
    byId.set(quote.id, i);

    let fi = tokenIds.get(quote.tokenIn);
    if (fi === undefined) {
      fi = tokenNames.length;
      tokenIds.set(quote.tokenIn, fi);
      tokenNames.push(quote.tokenIn);
    }
    let ti = tokenIds.get(quote.tokenOut);
    if (ti === undefined) {
      ti = tokenNames.length;
      tokenIds.set(quote.tokenOut, ti);
      tokenNames.push(quote.tokenOut);
    }
    let pi = poolIds.get(quote.instance);
    if (pi === undefined) {
      pi = poolIds.size;
      poolIds.set(quote.instance, pi);
    }
    from[i] = fi;
    to[i] = ti;
    pool[i] = pi;

    const floats = cachedDfsQuoteFloats(quote);
    if (quote.value !== null) {
      hasValue[i] = 1;
      valFloat[i] = floats.val;
    } else {
      hasValue[i] = 0;
      valFloat[i] = 1;
    }
    quoteFloat[i] = floats.rate;

    const p = getPackedQuoteBigInts(quote);
    packed[i] = p;
    totalWords += p.words.length;
  }

  const bigintWords = new Uint32Array(totalWords);
  const bigintOffsets = new Uint32Array(quoteCount * 4 + 1);
  let cursor = 0;
  for (let i = 0; i < quoteCount; i++) {
    const p = packed[i]!;
    const base = i * 4;
    bigintWords.set(p.words, cursor);
    bigintOffsets[base] = cursor;
    bigintOffsets[base + 1] = cursor + p.o1;
    bigintOffsets[base + 2] = cursor + p.o2;
    bigintOffsets[base + 3] = cursor + p.o3;
    cursor += p.words.length;
  }
  bigintOffsets[quoteCount * 4] = cursor;

  const sigBuysList: number[] = [];
  const sigSellsList: number[] = [];
  const signals = input.signals;
  for (let i = 0; i < signals.length; i++) {
    if ((i & 1023) === 0 && Date.now() >= input.deadlineAtMs) return emptyStats();
    const signal = signals[i]!;
    const b = byId.get(signal.buy);
    const s = byId.get(signal.sell);
    if (b === undefined || s === undefined) continue;
    const buyQuote = quotes[b]!;
    const sellQuote = quotes[s]!;
    if (buyQuote.tokenOut !== signal.token || sellQuote.tokenIn !== signal.token ||
        (!options.allowRepeatedPools && pool[b] === pool[s]) ||
        signal.den <= 0n || signal.num <= 0n) {
      throw new Error("invalid directed price signal");
    }
    if (!aboveSpread(signal.num, signal.den, input.minSpreadBps)) continue;
    sigBuysList.push(b);
    sigSellsList.push(s);
  }

  const fundingList: number[] = [];
  for (const token of input.funding) {
    const tid = tokenIds.get(token);
    if (tid !== undefined) fundingList.push(tid);
  }

  return addon.enumerateJointCompact!({
    from,
    to,
    pool,
    hasValue,
    valFloat,
    quoteFloat,
    bigintWords,
    bigintOffsets,
    tokenNames,
    poolsLen: poolIds.size,
    signalBuys: Uint32Array.from(sigBuysList),
    signalSells: Uint32Array.from(sigSellsList),
    fundingTokens: Uint32Array.from(fundingList),
    fundingEmpty: input.funding.length === 0,
    minSpreadBps: input.minSpreadBps,
    maxHops: input.maxHops,
    allowRepeatedPools: options.allowRepeatedPools,
    allowRepeatedTokens: options.allowRepeatedTokens,
    prefixPruningEnabled: options.prefixPruningEnabled,
    maxPrefixDrawdownBps: options.maxPrefixDrawdownBps,
    hopTokensPerStep: options.hopTokensPerStep,
    deadlineAtMs: input.deadlineAtMs,
    threads: options.rustThreads,
    memoryLimitBytes,
  }, emitCycle);
}

/** Only successful cycles cross the native boundary. The synchronous callback's
 * admission/ranking cost still consumes the caller's original absolute deadline. */
export function enumerateRustPaired(input: PairedEnumerationInput, traversal: PairedEnumerationMethod): EnumerationStats {
  const { onCycle, ...data } = input;
  const options = resolvePairedEnumerationOptions(input);
  if (!options.allowRepeatedTokens && traversal !== "joint-dfs") {
    throw new Error("disabling repeated tokens requires the typescript backend");
  }
  const addon = load();
  const emitCycle = (indices: number[], num: bigint, den: bigint) => {
    const spread = (Number(num) / Number(den) - 1) * 10000;
    onCycle(indices.map(index => input.quotes[index]!), Number.isFinite(spread) ? spread
      : Number(num * 1_000_000_000n / den - 1_000_000_000n) / 100_000);
  };
  if (traversal === "joint-dfs" && typeof addon.enumerateJointCompact === "function") {
    return invokeCompactJoint(addon, input, options, emitCycle);
  }
  return addon.enumerate({
    ...data, ...options, traversal,
    threads: options.rustThreads, memoryLimitBytes: options.rustScratchMb * 1024 * 1024,
    // napi-rs optional objects use undefined, while the TS contract uses null.
    // Keep original quote objects for callbacks and normalize only the wire shape.
    quotes: input.quotes.map(quote => ({ ...quote, value: quote.value ?? undefined })),
  }, emitCycle);
}
