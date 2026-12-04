import { ethers } from "ethers";
import type { StateBackend, StateCallControl } from "../shared/state/state-backend.js";
import { BLOCKSCAN_MULTICALL3, blockScanMulticallIface } from "./blockscan-multicall.js";
import { readDirectStateAssetHolderActivity } from "./blockscan-touched-state.js";
import type { StrictCanonicalActivityProof } from "./strict-current-runtime-coordinator.js";
import type { CanonicalSource } from "./venues/adapter-request-program.js";

const MULTICALL_CHUNK_SIZE = 512;
const BALANCE_OF_SELECTOR = "0x70a08231";
const GET_PROTOCOL_FEES_COLLECTOR_SELECTOR = "0xd2946c2b";
const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;

export interface SeedVerifiedEthCallTarget {
  seedVerifiedEthCalls(
    sourceBlockHash: string,
    entries: Iterable<{
      readonly to: string;
      readonly data: string;
      readonly from?: string;
      readonly returnData: string;
    }>,
  ): void;
}

export interface OnTouchFundingUnderlyingBackend extends Pick<StateBackend, "call"> {
  getCode?(address: string, control?: StateCallControl): Promise<string>;
  quoteBackendOwner?(): unknown;
}

export interface CachedFundingRead {
  readonly key: string;
  readonly to: string;
  readonly data: string;
  readonly returnData: string;
  readonly reverted?: boolean;
  readonly isBalanceOf: boolean;
  readonly asset: string;
  readonly holder?: string;
  readonly isDependent: boolean;
}

function makeDeterministicRevertError(revertData: string): Error {
  return Object.assign(new Error("execution reverted"), {
    code: "CALL_EXCEPTION",
    data: revertData,
  });
}

function extractDeterministicRevertBytes(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const rec = error as Record<string, unknown>;
  if (
    rec.code === "STATE_CALL_ABORTED" ||
    Number(rec.statusCode) >= 400 ||
    Number(rec.status) >= 400
  ) {
    return null;
  }
  const rpcInfo =
    rec.info !== null && typeof rec.info === "object"
      ? (rec.info as { readonly error?: unknown }).error
      : undefined;
  const nestedRec =
    rpcInfo !== null && typeof rpcInfo === "object"
      ? (rpcInfo as Record<string, unknown>)
      : undefined;
  const isDeterministicRevert =
    rec.code === 3 ||
    rec.code === "CALL_EXCEPTION" ||
    nestedRec?.code === 3;
  if (!isDeterministicRevert) return null;
  for (const src of [rec, nestedRec]) {
    if (!src) continue;
    for (const key of ["data", "returnData", "revert"]) {
      const value = src[key];
      if (typeof value === "string" && HEX_BYTES_RE.test(value)) {
        return value;
      }
    }
  }
  return "0x";
}

export interface OnTouchFundingBlockStats {
  readonly enabled: boolean;
  readonly carryAllowed: boolean;
  readonly carriedHits: number;
  readonly dirtyReads: number;
  readonly piggybackedReads: number;
  readonly multicallRequests: number;
  readonly multicallSubcalls: number;
  readonly fallbackCalls: number;
  readonly cachedEntries: number;
}

export interface OnTouchFundingBlockBackend extends Pick<StateBackend, "call"> {
  getCode?(address: string, control?: StateCallControl): Promise<string>;
  quoteBackendOwner(): unknown;
  commitIfComplete(): boolean;
  stats(): OnTouchFundingBlockStats;
}

interface PendingFundingCall {
  readonly key: string;
  readonly to: string;
  readonly data: string;
  readonly isBalanceOf: boolean;
  readonly holder?: string;
  readonly isDependent: boolean;
  readonly isPiggyback: boolean;
  readonly control?: StateCallControl;
  readonly resolve: (value: string) => void;
  readonly reject: (error: unknown) => void;
}

interface VerifiedFundingSnapshot {
  readonly source: { readonly number: number; readonly hash: string };
  readonly reads: ReadonlyMap<string, CachedFundingRead>;
  readonly dependentCalls: readonly CachedFundingRead[];
  readonly codes?: ReadonlyMap<string, string>;
}

function isBalanceOfCalldata(data: string): boolean {
  return data.length === 74 && data.startsWith(BALANCE_OF_SELECTOR);
}

function extractBalanceOfHolder(data: string): string | undefined {
  if (!isBalanceOfCalldata(data)) return undefined;
  if (data.slice(10, 34) !== "000000000000000000000000") return undefined;
  return `0x${data.slice(34, 74).toLowerCase()}`;
}

function canCarryFromPrevious(
  prev: VerifiedFundingSnapshot | null,
  source: CanonicalSource,
  activity?: StrictCanonicalActivityProof,
): boolean {
  if (prev === null || activity?.complete !== true || activity.reorg !== undefined) {
    return false;
  }
  const sourceHash = source.hash.toLowerCase();
  if (source.number === prev.source.number && sourceHash === prev.source.hash) {
    return true;
  }
  if (
    source.number === prev.source.number + 1 &&
    activity.parentHash?.toLowerCase() === prev.source.hash
  ) {
    return true;
  }
  if (
    activity.previousSource !== undefined &&
    activity.previousSource.number === prev.source.number &&
    activity.previousSource.hash.toLowerCase() === prev.source.hash &&
    source.number > prev.source.number
  ) {
    return true;
  }
  return false;
}

function isCachedReadDirty(
  entry: CachedFundingRead,
  touched: ReadonlySet<string>,
  dependentCalls: readonly CachedFundingRead[],
  holderScope?: { isAssetHolderDirty(asset: string, holder: string): boolean },
  directStateHolders?: ReadonlySet<string>,
): boolean {
  if (entry.isBalanceOf) {
    if (
      entry.holder !== undefined &&
      holderScope !== undefined &&
      (directStateHolders === undefined || directStateHolders.has(entry.holder))
    ) {
      return holderScope.isAssetHolderDirty(entry.asset, entry.holder);
    }
    return touched.has(entry.asset);
  }
  if (entry.data === GET_PROTOCOL_FEES_COLLECTOR_SELECTOR) {
    // Balancer Vault emits Swap logs in almost every block without changing its
    // immutable ProtocolFeesCollector address; invalidate only when a dependent
    // collector contract was touched (or fallback to entry.to if unknown).
    if (dependentCalls.length > 0) {
      return dependentCalls.some((dep) => touched.has(dep.to));
    }
    return touched.has(entry.to);
  }
  return touched.has(entry.to);
}

function combineChunkControl(items: readonly PendingFundingCall[]): StateCallControl {
  let maxDeadline: number | undefined;
  let sharedSignal: AbortSignal | undefined;
  let mixedSignals = false;
  for (const item of items) {
    const d = item.control?.deadlineAtMs;
    if (d !== undefined) {
      maxDeadline = maxDeadline === undefined ? d : Math.max(maxDeadline, d);
    }
    const sig = item.control?.signal;
    if (sig === undefined) {
      mixedSignals = true;
    } else if (!mixedSignals) {
      if (sharedSignal === undefined) sharedSignal = sig;
      else if (sharedSignal !== sig) mixedSignals = true;
    }
  }
  return {
    ...(maxDeadline === undefined ? {} : { deadlineAtMs: maxDeadline }),
    ...(mixedSignals || sharedSignal === undefined ? {} : { signal: sharedSignal }),
  };
}

/**
 * Maintains cross-block verified Funding view-call state across consecutive canonical
 * blocks using already-fetched eth_getLogs touchedStateKeys, batching any dirty reads
 * through a single Multicall3.aggregate3 eth_call per round.
 */
export class OnTouchMulticallFundingCache {
  private lastVerified: VerifiedFundingSnapshot | null = null;
  private readonly enabledOverride?: boolean;
  private directStateHolders?: ReadonlySet<string>;

  constructor(
    options?: boolean | {
      readonly enabled?: boolean;
      readonly directStateHolders?: ReadonlySet<string>;
    },
  ) {
    if (typeof options === "boolean") {
      this.enabledOverride = options;
    } else if (options !== undefined) {
      this.enabledOverride = options.enabled;
      this.directStateHolders = options.directStateHolders;
    }
  }

  setDirectStateHolders(holders?: ReadonlySet<string>): void {
    this.directStateHolders = holders;
  }

  get isEnabled(): boolean {
    if (this.enabledOverride !== undefined) return this.enabledOverride;
    return process.env.SEARCHER_FUNDING_ON_TOUCH_CACHE !== "0";
  }

  reset(): void {
    this.lastVerified = null;
  }

  /**
   * Mirror a pricing-only publication (price catch-up / reorg repair) that ran no
   * Funding reads: advance the verified Funding view to the same canonical source
   * using the exact activity proof the pricing table just consumed, dropping every
   * read that activity dirtied. If the proof cannot chain from the last verified
   * source (reorg, gap), the stale view is retired so the next block re-reads it.
   * Older sources never move the view backwards.
   */
  advanceWithActivity(
    source: CanonicalSource,
    activity?: StrictCanonicalActivityProof,
  ): boolean {
    const prev = this.lastVerified;
    if (!this.isEnabled || prev === null) return false;
    const sourceHash = source.hash.toLowerCase();
    if (source.number < prev.source.number) return false;
    if (source.number === prev.source.number && sourceHash === prev.source.hash) return true;
    if (!canCarryFromPrevious(prev, source, activity)) {
      this.lastVerified = null;
      return false;
    }
    const touched = activity!.touchedStateKeys;
    const holderScope = readDirectStateAssetHolderActivity(touched);
    const nextReads = new Map<string, CachedFundingRead>();
    for (const [k, v] of prev.reads) {
      if (!isCachedReadDirty(v, touched, prev.dependentCalls, holderScope, this.directStateHolders)) {
        nextReads.set(k, v);
      }
    }
    const dependentCalls: CachedFundingRead[] = [];
    for (const entry of nextReads.values()) {
      if (entry.isDependent) dependentCalls.push(entry);
    }
    let nextCodes: Map<string, string> | undefined;
    if (prev.codes) {
      nextCodes = new Map();
      for (const [addr, code] of prev.codes) {
        if (!touched.has(addr)) nextCodes.set(addr, code);
      }
    }
    this.lastVerified = {
      source: Object.freeze({ number: source.number, hash: sourceHash }),
      reads: nextReads,
      dependentCalls: Object.freeze(dependentCalls),
      ...(nextCodes ? { codes: nextCodes } : {}),
    };
    return true;
  }

  createBlockBackend(input: {
    readonly source: CanonicalSource;
    readonly canonicalActivity?: StrictCanonicalActivityProof;
    readonly underlying: OnTouchFundingUnderlyingBackend;
    readonly seedTarget?: SeedVerifiedEthCallTarget;
    readonly directStateHolders?: ReadonlySet<string>;
  }): OnTouchFundingBlockBackend {
    const enabled = this.isEnabled;
    const sourceHash = input.source.hash.toLowerCase();
    const prev = this.lastVerified;
    const carryAllowed = enabled && canCarryFromPrevious(prev, input.source, input.canonicalActivity);
    const touched = input.canonicalActivity?.touchedStateKeys ?? new Set<string>();
    const holderScope = readDirectStateAssetHolderActivity(touched);
    const directStateHolders = input.directStateHolders ?? this.directStateHolders;
    const prevDependentCalls = prev?.dependentCalls ?? [];

    const inFlightOrResolved = new Map<string, Promise<string>>();
    const inFlightOrResolvedCode = new Map<string, Promise<string>>();
    const verifiedThisBlock = new Map<string, CachedFundingRead>();
    const verifiedCodesThisBlock = new Map<string, string>();
    const pendingBatch: PendingFundingCall[] = [];
    let flushScheduled = false;
    let flushCount = 0;

    let carriedHits = 0;
    let dirtyReads = 0;
    let piggybackedReads = 0;
    let multicallRequests = 0;
    let multicallSubcalls = 0;
    let fallbackCalls = 0;
    let committed = false;

    const recordVerified = (
      entry: CachedFundingRead,
      seedIfNeeded: boolean,
    ): void => {
      verifiedThisBlock.set(entry.key, entry);
      if (seedIfNeeded) {
        input.seedTarget?.seedVerifiedEthCalls(sourceHash, [
          { to: entry.to, data: entry.data, returnData: entry.returnData },
        ]);
      }
    };

    const runSingleFallback = async (item: PendingFundingCall): Promise<void> => {
      try {
        const result = await input.underlying.call(
          { to: item.to, data: item.data },
          item.control,
        );
        if (typeof result === "string" && HEX_BYTES_RE.test(result)) {
          recordVerified(
            {
              key: item.key,
              to: item.to,
              data: item.data,
              returnData: result,
              isBalanceOf: item.isBalanceOf,
              asset: item.to,
              ...(item.holder === undefined ? {} : { holder: item.holder }),
              isDependent: item.isDependent,
            },
            true,
          );
        }
        item.resolve(result);
      } catch (error) {
        const revertData = extractDeterministicRevertBytes(error);
        const aborted =
          item.control?.signal?.aborted === true ||
          (item.control?.deadlineAtMs !== undefined && Date.now() >= item.control.deadlineAtMs);
        if (revertData !== null && !aborted) {
          recordVerified(
            {
              key: item.key,
              to: item.to,
              data: item.data,
              returnData: revertData,
              reverted: true,
              isBalanceOf: item.isBalanceOf,
              asset: item.to,
              ...(item.holder === undefined ? {} : { holder: item.holder }),
              isDependent: item.isDependent,
            },
            false,
          );
          item.reject(makeDeterministicRevertError(revertData));
          return;
        }
        item.reject(error);
      }
    };

    const flushPendingBatch = async (): Promise<void> => {
      flushScheduled = false;
      const batch = pendingBatch.splice(0, pendingBatch.length);
      if (batch.length === 0) return;
      flushCount += 1;

      const allItems: PendingFundingCall[] = [...batch];
      if (carryAllowed && prev !== null) {
        const queuedKeys = new Set(batch.map((item) => item.key));
        const piggybackCandidates: CachedFundingRead[] = [];
        for (const entry of prev.reads.values()) {
          if (entry.reverted !== true && entry.data === GET_PROTOCOL_FEES_COLLECTOR_SELECTOR) {
            piggybackCandidates.push(entry);
          }
        }
        for (const dep of prevDependentCalls) {
          if (dep.reverted !== true) piggybackCandidates.push(dep);
        }
        for (const extra of piggybackCandidates) {
          if (queuedKeys.has(extra.key)) continue;
          queuedKeys.add(extra.key);
          piggybackedReads += 1;
          if (!inFlightOrResolved.has(extra.key)) {
            let resolveExtra!: (val: string) => void;
            let rejectExtra!: (err: unknown) => void;
            const promise = new Promise<string>((resolve, reject) => {
              resolveExtra = resolve;
              rejectExtra = reject;
            });
            promise.catch(() => {});
            inFlightOrResolved.set(extra.key, promise);
            allItems.push({
              key: extra.key,
              to: extra.to,
              data: extra.data,
              isBalanceOf: extra.isBalanceOf,
              isDependent: extra.isDependent,
              isPiggyback: true,
              control: batch[0]!.control,
              resolve: resolveExtra,
              reject: rejectExtra,
            });
          } else {
            allItems.push({
              key: extra.key,
              to: extra.to,
              data: extra.data,
              isBalanceOf: extra.isBalanceOf,
              isDependent: extra.isDependent,
              isPiggyback: true,
              control: batch[0]!.control,
              resolve: () => {},
              reject: () => {},
            });
          }
        }
      }

      const chunks: PendingFundingCall[][] = [];
      for (let i = 0; i < allItems.length; i += MULTICALL_CHUNK_SIZE) {
        chunks.push(allItems.slice(i, i + MULTICALL_CHUNK_SIZE));
      }

      await Promise.all(
        chunks.map(async (chunk) => {
          const chunkControl = combineChunkControl(chunk);
          multicallRequests += 1;
          multicallSubcalls += chunk.length;
          const callData = blockScanMulticallIface.encodeFunctionData("aggregate3", [
            chunk.map((item) => ({
              target: item.to,
              allowFailure: true,
              callData: item.data,
            })),
          ]);
          let rawResult: string;
          let decoded: readonly { readonly success: boolean; readonly returnData: string }[];
          try {
            rawResult = await input.underlying.call(
              { to: BLOCKSCAN_MULTICALL3, data: callData },
              chunkControl,
            );
            decoded = blockScanMulticallIface.decodeFunctionResult(
              "aggregate3",
              rawResult,
            )[0] as readonly { readonly success: boolean; readonly returnData: string }[];
            if (!Array.isArray(decoded) || decoded.length !== chunk.length) {
              throw new Error("Multicall3 funding aggregate3 returned mismatched length");
            }
          } catch (error) {
            const aborted =
              chunkControl.signal?.aborted === true ||
              (chunkControl.deadlineAtMs !== undefined && Date.now() >= chunkControl.deadlineAtMs);
            if (aborted) {
              for (const item of chunk) item.reject(error);
              return;
            }
            fallbackCalls += chunk.length;
            await Promise.all(chunk.map((item) => runSingleFallback(item)));
            return;
          }

          const fallbackItems: PendingFundingCall[] = [];
          for (let i = 0; i < chunk.length; i++) {
            const item = chunk[i]!;
            const res = decoded[i]!;
            if (res.success === true && typeof res.returnData === "string" && HEX_BYTES_RE.test(res.returnData)) {
              recordVerified(
                {
                  key: item.key,
                  to: item.to,
                  data: item.data,
                  returnData: res.returnData,
                  isBalanceOf: item.isBalanceOf,
                  asset: item.to,
                  ...(item.holder === undefined ? {} : { holder: item.holder }),
                  isDependent: item.isDependent,
                },
                true,
              );
              item.resolve(res.returnData);
            } else {
              fallbackItems.push(item);
            }
          }
          if (fallbackItems.length > 0) {
            fallbackCalls += fallbackItems.length;
            await Promise.all(fallbackItems.map((item) => runSingleFallback(item)));
          }
        }),
      );
    };

    const scheduleFlush = (): void => {
      if (flushScheduled) return;
      flushScheduled = true;
      setImmediate(() => {
        void flushPendingBatch();
      });
    };

    return {
      quoteBackendOwner: () => input.underlying,
      ...(typeof input.underlying.getCode === "function"
        ? {
            getCode: (address: string, control?: StateCallControl): Promise<string> => {
              if (!enabled || !ethers.isAddress(address)) {
                return input.underlying.getCode!(address, control);
              }
              if (
                control?.signal?.aborted ||
                (control?.deadlineAtMs !== undefined && control.deadlineAtMs <= Date.now())
              ) {
                return input.underlying.getCode!(address, control);
              }
              const addr = ethers.getAddress(address).toLowerCase();
              const existing = inFlightOrResolvedCode.get(addr);
              if (existing !== undefined) return existing;
              const cachedCode = carryAllowed ? prev?.codes?.get(addr) : undefined;
              if (cachedCode !== undefined && !touched.has(addr)) {
                carriedHits += 1;
                verifiedCodesThisBlock.set(addr, cachedCode);
                const resolved = Promise.resolve(cachedCode);
                inFlightOrResolvedCode.set(addr, resolved);
                return resolved;
              }
              const pending = input.underlying.getCode!(addr, control).then((code) => {
                if (typeof code === "string" && HEX_BYTES_RE.test(code)) {
                  verifiedCodesThisBlock.set(addr, code);
                }
                return code;
              });
              inFlightOrResolvedCode.set(addr, pending);
              void pending.catch(() => {
                if (inFlightOrResolvedCode.get(addr) === pending) {
                  inFlightOrResolvedCode.delete(addr);
                }
              });
              return pending;
            },
          }
        : {}),
      call: (req: { to: string; data: string; from?: string }, control?: StateCallControl): Promise<string> => {
        if (!enabled || req.from !== undefined || !ethers.isAddress(req.to)) {
          return input.underlying.call(req, control);
        }
        if (
          control?.signal?.aborted ||
          (control?.deadlineAtMs !== undefined && control.deadlineAtMs <= Date.now())
        ) {
          return input.underlying.call(req, control);
        }
        const to = ethers.getAddress(req.to).toLowerCase();
        const data = req.data.toLowerCase();
        const key = `${to}:${data}`;
        const existing = inFlightOrResolved.get(key);
        if (existing !== undefined) {
          return existing;
        }

        const isBalanceOf = isBalanceOfCalldata(data);
        const holder = isBalanceOf ? extractBalanceOfHolder(data) : undefined;
        const isCollectorGetter = data === GET_PROTOCOL_FEES_COLLECTOR_SELECTOR;
        const cachedEntry = carryAllowed ? prev!.reads.get(key) : undefined;
        if (
          cachedEntry !== undefined &&
          !isCachedReadDirty(cachedEntry, touched, prevDependentCalls, holderScope, directStateHolders)
        ) {
          carriedHits += 1;
          if (cachedEntry.reverted === true) {
            recordVerified(
              {
                key,
                to,
                data,
                returnData: cachedEntry.returnData,
                reverted: true,
                isBalanceOf,
                asset: to,
                ...(holder === undefined ? {} : { holder }),
                isDependent: cachedEntry.isDependent,
              },
              false,
            );
            const rejectedPromise = Promise.reject(
              makeDeterministicRevertError(cachedEntry.returnData),
            );
            rejectedPromise.catch(() => {});
            inFlightOrResolved.set(key, rejectedPromise);
            return rejectedPromise;
          }
          recordVerified(
            {
              key,
              to,
              data,
              returnData: cachedEntry.returnData,
              isBalanceOf,
              asset: to,
              ...(holder === undefined ? {} : { holder }),
              isDependent: cachedEntry.isDependent,
            },
            true,
          );
          const resolvedPromise = Promise.resolve(cachedEntry.returnData);
          inFlightOrResolved.set(key, resolvedPromise);
          return resolvedPromise;
        }

        const isDependent =
          cachedEntry?.isDependent === true ||
          (!isBalanceOf && !isCollectorGetter && flushCount > 0);
        dirtyReads += 1;
        let resolveCall!: (val: string) => void;
        let rejectCall!: (err: unknown) => void;
        const promise = new Promise<string>((resolve, reject) => {
          resolveCall = resolve;
          rejectCall = reject;
        });
        inFlightOrResolved.set(key, promise);
        pendingBatch.push({
          key,
          to,
          data,
          isBalanceOf,
          ...(holder === undefined ? {} : { holder }),
          isDependent,
          isPiggyback: false,
          control,
          resolve: resolveCall,
          reject: rejectCall,
        });
        scheduleFlush();
        return promise;
      },
      commitIfComplete: (): boolean => {
        if (!enabled || committed || (verifiedThisBlock.size === 0 && verifiedCodesThisBlock.size === 0)) return false;
        committed = true;
        const nextReads = new Map<string, CachedFundingRead>();
        if (carryAllowed && prev !== null) {
          for (const [k, v] of prev.reads) {
            if (!isCachedReadDirty(v, touched, prevDependentCalls, holderScope, directStateHolders)) {
              nextReads.set(k, v);
            }
          }
        }
        for (const [k, v] of verifiedThisBlock) {
          nextReads.set(k, v);
        }
        const nextCodes = new Map<string, string>();
        if (carryAllowed && prev?.codes) {
          for (const [addr, code] of prev.codes) {
            if (!touched.has(addr)) nextCodes.set(addr, code);
          }
        }
        for (const [addr, code] of verifiedCodesThisBlock) {
          nextCodes.set(addr, code);
        }
        const dependentCalls: CachedFundingRead[] = [];
        for (const entry of nextReads.values()) {
          if (entry.isDependent) dependentCalls.push(entry);
        }
        this.lastVerified = {
          source: Object.freeze({ number: input.source.number, hash: sourceHash }),
          reads: nextReads,
          dependentCalls: Object.freeze(dependentCalls),
          codes: nextCodes,
        };
        return true;
      },
      stats: (): OnTouchFundingBlockStats =>
        Object.freeze({
          enabled,
          carryAllowed,
          carriedHits,
          dirtyReads,
          piggybackedReads,
          multicallRequests,
          multicallSubcalls,
          fallbackCalls,
          cachedEntries: this.lastVerified?.reads.size ?? 0,
        }),
    };
  }
}
