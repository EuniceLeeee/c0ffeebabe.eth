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
type CompactJointDeltaNativeInput = {
  indices: Uint32Array;
  from: Uint32Array;
  to: Uint32Array;
  pool: Uint32Array;
  hasValue: Uint8Array;
  valFloat: Float64Array;
  quoteFloat: Float64Array;
  bigintWords: Uint32Array;
  bigintOffsets: Uint32Array;
  newTokenNames: string[];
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
  removedIndices?: Uint32Array;
  valueOnly?: Uint8Array;
  slotOrders?: Float64Array;
  slotsLen?: number;
};
interface NativeJointGraphSession {
  resetAndEnumerate(input: CompactJointNativeInput, onCycle: (indices: number[], num: bigint, den: bigint) => void): EnumerationStats;
  updateAndEnumerate(delta: CompactJointDeltaNativeInput, onCycle: (indices: number[], num: bigint, den: bigint) => void): EnumerationStats;
}
interface NativeEnumerator {
  apiVersion(): number;
  enumerate(input: NativeInput, onCycle: (indices: number[], num: bigint, den: bigint) => void): EnumerationStats;
  enumerateJointCompact?: (input: CompactJointNativeInput, onCycle: (indices: number[], num: bigint, den: bigint) => void) => EnumerationStats;
  JointGraphSession?: new () => NativeJointGraphSession;
}
let native: NativeEnumerator | undefined;
const require = createRequire(import.meta.url);

const SLOT_ORDER_STEP = 268_435_456; // 2^28; matches Rust SLOT_ORDER_STEP

interface CachedJointSession {
  readonly session: NativeJointGraphSession;
  prevQuotes: DfsQuote[];
  prevSlots: number[];
  slotQuote: (DfsQuote | undefined)[];
  slotOrder: number[];
  slotById: Map<string, number>;
  freeSlots: number[];
  tokenIds: Map<string, number>;
  tokenNames: string[];
  poolIds: Map<string, number>;
  poolOfSlot: number[];
  inUse: boolean;
}
let cachedJointSession: CachedJointSession | undefined;

let scratchWords = new Uint32Array(1 << 20);
let scratchCursor = 0;

function ensureScratchCapacity(extraWords: number): void {
  const needed = scratchCursor + extraWords;
  if (needed <= scratchWords.length) return;
  let nextLen = scratchWords.length * 2;
  while (nextLen < needed) nextLen *= 2;
  const next = new Uint32Array(nextLen);
  next.set(scratchWords.subarray(0, scratchCursor));
  scratchWords = next;
}

function pushBigIntScratch(value: bigint): void {
  let v = value;
  while (v > 0xffffffffn) {
    ensureScratchCapacity(2);
    const low64 = v & 0xffffffffffffffffn;
    scratchWords[scratchCursor++] = Number(low64 & 0xffffffffn);
    scratchWords[scratchCursor++] = Number(low64 >> 32n);
    v >>= 64n;
  }
  if (v > 0n) {
    ensureScratchCapacity(1);
    scratchWords[scratchCursor++] = Number(v);
  }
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
  emitWithQuotes: (quotes: readonly DfsQuote[], num: bigint, den: bigint) => void,
): EnumerationStats {
  const memoryLimitBytes = options.rustScratchMb * 1024 * 1024;
  if (!Number.isSafeInteger(input.minSpreadBps) || input.minSpreadBps < 0 ||
      !Number.isSafeInteger(input.maxHops) || input.maxHops < 2) {
    throw new Error("paired enumeration requires integer spread bps and maxHops >= 2");
  }
  const emitDirect = (indices: number[], num: bigint, den: bigint) => {
    emitWithQuotes(indices.map(index => input.quotes[index]!), num, den);
  };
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
  }, emitDirect);

  if (Date.now() >= input.deadlineAtMs) return emptyStats();

  const quotes = input.quotes;
  const quoteCount = quotes.length;
  const canUseSession = typeof addon.JointGraphSession === "function" && !(cachedJointSession?.inUse === true);

  // Fast incremental delta path supporting BOTH identical-ID steady-state updates
  // (with value-only fast packing) AND bounded ±delta quote additions/removals.
  const cached = canUseSession ? cachedJointSession : undefined;
  if (cached !== undefined && quoteCount > 0 && cached.prevQuotes.length > 0) {
    type DeltaItem = {
      readonly slot: number;
      readonly quote: DfsQuote;
      readonly valueOnly: boolean;
      readonly order: number;
      readonly isNew: boolean;
    };

    let canDelta = false;
    const deltaItems: DeltaItem[] = [];
    const removedSlots: number[] = [];
    const pendingSlotById = new Map<string, number>();
    const removedIds = new Set<string>();
    const pendingSlotQuote = new Map<number, DfsQuote>();
    const nextPrevSlots = new Array<number>(quoteCount);
    let nextSlotsLen = cached.slotQuote.length;
    let allocatedFreeCount = 0;

    if (cached.prevQuotes.length === quoteCount) {
      const prevQuotes = cached.prevQuotes;
      const prevSlots = cached.prevSlots;
      let idsUnchanged = true;
      for (let i = 0; i < quoteCount; i++) {
        if ((i & 4095) === 0 && Date.now() >= input.deadlineAtMs) return emptyStats();
        const q = quotes[i]!;
        const old = prevQuotes[i]!;
        const slot = prevSlots[i]!;
        nextPrevSlots[i] = slot;
        if (q === old) continue;
        if (q.id !== old.id) {
          idsUnchanged = false;
          break;
        }
        const valueOnly =
          q.tokenIn === old.tokenIn &&
          q.tokenOut === old.tokenOut &&
          q.instance === old.instance &&
          q.num === old.num &&
          q.den === old.den;
        deltaItems.push({ slot, quote: q, valueOnly, order: cached.slotOrder[slot]!, isNew: false });
        pendingSlotQuote.set(slot, q);
      }
      if (idsUnchanged && deltaItems.length <= ((quoteCount * 3) >> 2)) {
        canDelta = true;
      } else {
        deltaItems.length = 0;
        pendingSlotQuote.clear();
      }
    }

    if (!canDelta && Math.abs(quoteCount - cached.prevQuotes.length) <= 4096) {
      const oldSlotsLen = cached.slotQuote.length;
      const seenSlot = new Uint8Array(oldSlotsLen);
      const seenNewIds = new Set<string>();
      const addedPositions: number[] = [];
      let orderMonotonic = true;
      let prevOrder = 0;

      for (let i = 0; i < quoteCount; i++) {
        if ((i & 4095) === 0 && Date.now() >= input.deadlineAtMs) return emptyStats();
        const q = quotes[i]!;
        const slot = cached.slotById.get(q.id);
        if (slot !== undefined) {
          if (seenSlot[slot] === 1) throw new Error("duplicate directed quote id");
          seenSlot[slot] = 1;
          nextPrevSlots[i] = slot;
          const ord = cached.slotOrder[slot]!;
          if (ord <= prevOrder) orderMonotonic = false;
          prevOrder = ord;
          const old = cached.slotQuote[slot]!;
          if (q !== old) {
            const valueOnly =
              q.tokenIn === old.tokenIn &&
              q.tokenOut === old.tokenOut &&
              q.instance === old.instance &&
              q.num === old.num &&
              q.den === old.den;
            deltaItems.push({ slot, quote: q, valueOnly, order: ord, isNew: false });
            pendingSlotQuote.set(slot, q);
          }
        } else {
          if (seenNewIds.has(q.id)) throw new Error("duplicate directed quote id");
          seenNewIds.add(q.id);
          nextPrevSlots[i] = -1;
          addedPositions.push(i);
        }
      }

      if (orderMonotonic) {
        for (let s = 0; s < oldSlotsLen; s++) {
          const old = cached.slotQuote[s];
          if (old !== undefined && seenSlot[s] === 0) {
            removedSlots.push(s);
            removedIds.add(old.id);
          }
        }

        // Assign exact strictly-increasing midpoint orders to runs of newly added quotes.
        let gapsOk = true;
        let runIdx = 0;
        while (runIdx < addedPositions.length) {
          const startPos = addedPositions[runIdx]!;
          let endRunIdx = runIdx;
          while (endRunIdx + 1 < addedPositions.length && addedPositions[endRunIdx + 1]! === addedPositions[endRunIdx]! + 1) {
            endRunIdx++;
          }
          const endPos = addedPositions[endRunIdx]!;
          const runCount = endRunIdx - runIdx + 1;
          const leftOrder = startPos > 0 ? cached.slotOrder[nextPrevSlots[startPos - 1]!]! : 0;
          const rightOrder = endPos + 1 < quoteCount
            ? cached.slotOrder[nextPrevSlots[endPos + 1]!]!
            : leftOrder + (runCount + 1) * SLOT_ORDER_STEP;
          const span = rightOrder - leftOrder;
          if (span <= runCount || rightOrder > Number.MAX_SAFE_INTEGER) {
            gapsOk = false;
            break;
          }
          const step = Math.floor(span / (runCount + 1));
          if (step < 1) {
            gapsOk = false;
            break;
          }
          for (let j = 0; j < runCount; j++) {
            const pos = startPos + j;
            const q = quotes[pos]!;
            const order = leftOrder + step * (j + 1);
            let slot: number;
            if (allocatedFreeCount < cached.freeSlots.length) {
              slot = cached.freeSlots[cached.freeSlots.length - 1 - allocatedFreeCount]!;
              allocatedFreeCount++;
            } else {
              slot = nextSlotsLen++;
            }
            nextPrevSlots[pos] = slot;
            pendingSlotById.set(q.id, slot);
            pendingSlotQuote.set(slot, q);
            deltaItems.push({ slot, quote: q, valueOnly: false, order, isNew: true });
          }
          runIdx = endRunIdx + 1;
        }

        if (gapsOk && deltaItems.length + removedSlots.length <= ((quoteCount * 3) >> 2)) {
          canDelta = true;
        } else {
          deltaItems.length = 0;
          removedSlots.length = 0;
          pendingSlotById.clear();
          removedIds.clear();
          pendingSlotQuote.clear();
          nextSlotsLen = cached.slotQuote.length;
          allocatedFreeCount = 0;
        }
      }
    }

    if (canDelta) {
      // Validate every changed/added quote BEFORE mutating cached session state.
      for (let k = 0; k < deltaItems.length; k++) {
        const quote = deltaItems[k]!.quote;
        if (quote.num <= 0n || quote.den <= 0n) throw new Error("invalid directed quote amount");
        if (quote.value !== null && (quote.value.num <= 0n || quote.value.den <= 0n)) {
          throw new Error("invalid quote value");
        }
      }

      const deltaCount = deltaItems.length;
      const dIndices = new Uint32Array(deltaCount);
      const dFrom = new Uint32Array(deltaCount);
      const dTo = new Uint32Array(deltaCount);
      const dPool = new Uint32Array(deltaCount);
      const dHasValue = new Uint8Array(deltaCount);
      const dValFloat = new Float64Array(deltaCount);
      const dQuoteFloat = new Float64Array(deltaCount);
      const dValueOnly = new Uint8Array(deltaCount);
      const hasNewSlots = pendingSlotById.size > 0;
      const dSlotOrders = hasNewSlots ? new Float64Array(deltaCount) : undefined;
      const dBigintOffsets = new Uint32Array(deltaCount * 4 + 1);
      const newTokenNames: string[] = [];
      const pendingTokenIds = new Map<string, number>();
      const pendingPoolIds = new Map<string, number>();
      let nextTokenId = cached.tokenNames.length;
      let nextPoolId = cached.poolIds.size;

      const resolveTok = (tok: string): number => {
        let tid = cached.tokenIds.get(tok);
        if (tid !== undefined) return tid;
        tid = pendingTokenIds.get(tok);
        if (tid !== undefined) return tid;
        tid = nextTokenId++;
        pendingTokenIds.set(tok, tid);
        newTokenNames.push(tok);
        return tid;
      };
      const resolvePool = (inst: string): number => {
        let pid = cached.poolIds.get(inst);
        if (pid !== undefined) return pid;
        pid = pendingPoolIds.get(inst);
        if (pid !== undefined) return pid;
        pid = nextPoolId++;
        pendingPoolIds.set(inst, pid);
        return pid;
      };

      const changedPoolOverrides = new Map<number, number>();
      scratchCursor = 0;
      for (let k = 0; k < deltaCount; k++) {
        const item = deltaItems[k]!;
        const { slot, quote, valueOnly, order } = item;
        dIndices[k] = slot;
        dValueOnly[k] = valueOnly ? 1 : 0;
        if (dSlotOrders !== undefined) dSlotOrders[k] = order;
        const floats = cachedDfsQuoteFloats(quote);
        if (quote.value !== null) {
          dHasValue[k] = 1;
          dValFloat[k] = floats.val;
        } else {
          dHasValue[k] = 0;
          dValFloat[k] = 1;
        }
        const base = k * 4;
        if (valueOnly) {
          dBigintOffsets[base] = scratchCursor;
          dBigintOffsets[base + 1] = scratchCursor;
          dBigintOffsets[base + 2] = scratchCursor;
          if (quote.value !== null) {
            pushBigIntScratch(quote.value.num);
            dBigintOffsets[base + 3] = scratchCursor;
            pushBigIntScratch(quote.value.den);
          } else {
            dBigintOffsets[base + 3] = scratchCursor;
          }
        } else {
          const fi = resolveTok(quote.tokenIn);
          const ti = resolveTok(quote.tokenOut);
          const pi = resolvePool(quote.instance);
          dFrom[k] = fi;
          dTo[k] = ti;
          dPool[k] = pi;
          if (item.isNew || pi !== cached.poolOfSlot[slot]) changedPoolOverrides.set(slot, pi);
          dQuoteFloat[k] = floats.rate;
          dBigintOffsets[base] = scratchCursor;
          pushBigIntScratch(quote.num);
          dBigintOffsets[base + 1] = scratchCursor;
          pushBigIntScratch(quote.den);
          dBigintOffsets[base + 2] = scratchCursor;
          if (quote.value !== null) {
            pushBigIntScratch(quote.value.num);
            dBigintOffsets[base + 3] = scratchCursor;
            pushBigIntScratch(quote.value.den);
          } else {
            dBigintOffsets[base + 3] = scratchCursor;
          }
        }
      }
      dBigintOffsets[deltaCount * 4] = scratchCursor;
      const dBigintWords = scratchWords.subarray(0, scratchCursor);

      const resolveSlotForId = (id: string): number | undefined => {
        const addedSlot = pendingSlotById.get(id);
        if (addedSlot !== undefined) return addedSlot;
        if (removedIds.has(id)) return undefined;
        return cached.slotById.get(id);
      };

      // Validate signals BEFORE mutating cached maps so malformed inputs leave session untouched.
      const sigBuysList: number[] = [];
      const sigSellsList: number[] = [];
      const signals = input.signals;
      for (let i = 0; i < signals.length; i++) {
        if ((i & 1023) === 0 && Date.now() >= input.deadlineAtMs) return emptyStats();
        const signal = signals[i]!;
        const b = resolveSlotForId(signal.buy);
        const s = resolveSlotForId(signal.sell);
        if (b === undefined || s === undefined) continue;
        const buyQuote = pendingSlotQuote.get(b) ?? cached.slotQuote[b]!;
        const sellQuote = pendingSlotQuote.get(s) ?? cached.slotQuote[s]!;
        const bPool = changedPoolOverrides.get(b) ?? cached.poolOfSlot[b]!;
        const sPool = changedPoolOverrides.get(s) ?? cached.poolOfSlot[s]!;
        if (buyQuote.tokenOut !== signal.token || sellQuote.tokenIn !== signal.token ||
            (!options.allowRepeatedPools && bPool === sPool) ||
            signal.den <= 0n || signal.num <= 0n) {
          throw new Error("invalid directed price signal");
        }
        if (!aboveSpread(signal.num, signal.den, input.minSpreadBps)) continue;
        sigBuysList.push(b);
        sigSellsList.push(s);
      }

      const fundingList: number[] = [];
      for (const token of input.funding) {
        const tid = cached.tokenIds.get(token) ?? pendingTokenIds.get(token);
        if (tid !== undefined) fundingList.push(tid);
      }

      const commitJsMetadata = () => {
        for (const [tok, tid] of pendingTokenIds) {
          cached.tokenIds.set(tok, tid);
          cached.tokenNames.push(tok);
        }
        for (const [inst, pid] of pendingPoolIds) cached.poolIds.set(inst, pid);
        if (allocatedFreeCount > 0) {
          cached.freeSlots.length -= allocatedFreeCount;
        }
        for (let i = 0; i < removedSlots.length; i++) {
          const s = removedSlots[i]!;
          const old = cached.slotQuote[s];
          if (old !== undefined) cached.slotById.delete(old.id);
          cached.slotQuote[s] = undefined;
          cached.slotOrder[s] = 0;
          cached.freeSlots.push(s);
        }
        while (cached.slotQuote.length < nextSlotsLen) {
          cached.slotQuote.push(undefined);
          cached.slotOrder.push(0);
          cached.poolOfSlot.push(0);
        }
        for (let k = 0; k < deltaCount; k++) {
          const item = deltaItems[k]!;
          cached.slotQuote[item.slot] = item.quote;
          if (!item.valueOnly) {
            cached.poolOfSlot[item.slot] = dPool[k]!;
            if (item.isNew) {
              cached.slotOrder[item.slot] = item.order;
              cached.slotById.set(item.quote.id, item.slot);
            }
          }
        }
        cached.prevQuotes = quotes.slice();
        cached.prevSlots = nextPrevSlots;
      };

      let callbackThrew = false;
      const wrappedEmit = (slots: number[], num: bigint, den: bigint) => {
        try {
          emitWithQuotes(slots.map(s => pendingSlotQuote.get(s) ?? cached.slotQuote[s]!), num, den);
        } catch (err) {
          callbackThrew = true;
          throw err;
        }
      };

      cached.inUse = true;
      try {
        const stats = cached.session.updateAndEnumerate({
          indices: dIndices,
          from: dFrom,
          to: dTo,
          pool: dPool,
          hasValue: dHasValue,
          valFloat: dValFloat,
          quoteFloat: dQuoteFloat,
          bigintWords: dBigintWords,
          bigintOffsets: dBigintOffsets,
          newTokenNames,
          poolsLen: nextPoolId,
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
          ...(removedSlots.length > 0 ? { removedIndices: Uint32Array.from(removedSlots) } : {}),
          valueOnly: dValueOnly,
          ...(dSlotOrders !== undefined ? { slotOrders: dSlotOrders } : {}),
          ...(nextSlotsLen > cached.slotQuote.length ? { slotsLen: nextSlotsLen } : {}),
        }, wrappedEmit);

        // If update_and_enumerate returned early before mutating Rust state (already expired at entry),
        // keep JS cached state aligned with Rust by not committing pending changes when fwd===undefined.
        if (stats.hopTokenForwardQuotes !== undefined) {
          commitJsMetadata();
        }
        return stats;
      } catch (err) {
        if (callbackThrew) {
          commitJsMetadata();
        } else {
          cachedJointSession = undefined;
        }
        throw err;
      } finally {
        cached.inUse = false;
      }
    }
  }

  const from = new Uint32Array(quoteCount);
  const to = new Uint32Array(quoteCount);
  const pool = new Uint32Array(quoteCount);
  const hasValue = new Uint8Array(quoteCount);
  const valFloat = new Float64Array(quoteCount);
  const quoteFloat = new Float64Array(quoteCount);
  const bigintOffsets = new Uint32Array(quoteCount * 4 + 1);

  const tokenIds = new Map<string, number>();
  const tokenNames: string[] = [];
  const poolIds = new Map<string, number>();
  const byId = new Map<string, number>();
  scratchCursor = 0;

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

    const base = i * 4;
    bigintOffsets[base] = scratchCursor;
    pushBigIntScratch(quote.num);
    bigintOffsets[base + 1] = scratchCursor;
    pushBigIntScratch(quote.den);
    bigintOffsets[base + 2] = scratchCursor;
    if (quote.value !== null) {
      pushBigIntScratch(quote.value.num);
      bigintOffsets[base + 3] = scratchCursor;
      pushBigIntScratch(quote.value.den);
    } else {
      bigintOffsets[base + 3] = scratchCursor;
    }
  }
  bigintOffsets[quoteCount * 4] = scratchCursor;
  const bigintWords = scratchWords.subarray(0, scratchCursor);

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

  const compactPayload: CompactJointNativeInput = {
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
  };

  if (canUseSession && quoteCount > 0) {
    const sessionObj = cachedJointSession?.session ?? new addon.JointGraphSession!();
    const prevSlots = new Array<number>(quoteCount);
    const slotOrder = new Array<number>(quoteCount);
    const poolOfSlot = new Array<number>(quoteCount);
    for (let i = 0; i < quoteCount; i++) {
      prevSlots[i] = i;
      slotOrder[i] = (i + 1) * SLOT_ORDER_STEP;
      poolOfSlot[i] = pool[i]!;
    }
    const entry: CachedJointSession = {
      session: sessionObj,
      prevQuotes: quotes.slice(),
      prevSlots,
      slotQuote: quotes.slice(),
      slotOrder,
      slotById: byId,
      freeSlots: [],
      tokenIds,
      tokenNames: tokenNames.slice(),
      poolIds,
      poolOfSlot,
      inUse: true,
    };
    let callbackThrew = false;
    const wrappedEmit = (indices: number[], num: bigint, den: bigint) => {
      try {
        emitDirect(indices, num, den);
      } catch (err) {
        callbackThrew = true;
        throw err;
      }
    };
    try {
      const stats = sessionObj.resetAndEnumerate(compactPayload, wrappedEmit);
      if (stats.hopTokenForwardQuotes !== undefined) {
        cachedJointSession = entry;
      }
      return stats;
    } catch (err) {
      if (callbackThrew) {
        cachedJointSession = entry;
      } else {
        cachedJointSession = undefined;
      }
      throw err;
    } finally {
      entry.inUse = false;
    }
  }

  return addon.enumerateJointCompact!(compactPayload, emitDirect);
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
  const emitWithQuotes = (cycleQuotes: readonly DfsQuote[], num: bigint, den: bigint) => {
    const spread = (Number(num) / Number(den) - 1) * 10000;
    onCycle(cycleQuotes, Number.isFinite(spread) ? spread
      : Number(num * 1_000_000_000n / den - 1_000_000_000n) / 100_000);
  };
  if (traversal === "joint-dfs" && typeof addon.enumerateJointCompact === "function") {
    return invokeCompactJoint(addon, input, options, emitWithQuotes);
  }
  const emitCycle = (indices: number[], num: bigint, den: bigint) => {
    emitWithQuotes(indices.map(index => input.quotes[index]!), num, den);
  };
  return addon.enumerate({
    ...data, ...options, traversal,
    threads: options.rustThreads, memoryLimitBytes: options.rustScratchMb * 1024 * 1024,
    // napi-rs optional objects use undefined, while the TS contract uses null.
    // Keep original quote objects for callbacks and normalize only the wire shape.
    quotes: input.quotes.map(quote => ({ ...quote, value: quote.value ?? undefined })),
  }, emitCycle);
}
