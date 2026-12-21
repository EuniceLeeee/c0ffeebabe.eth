import { MaxUint256, Interface, toBeHex, Transaction } from "ethers";
import type { AnvilStateBackend } from "../../shared/state/state-backend.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import { NodeInputFunding, createNodeFundingCache } from "../simulator/node-input-funding.js";
import {
  normalizeWitnessTxHash,
  type WitnessBlockContextRecord,
  type WitnessReceiptRecord,
  type WitnessSourceRecord,
  type WitnessSourceStore,
  type WitnessTxRecord,
} from "./witness-source-store.js";

const ERC20_IFACE = new Interface([
  "function balanceOf(address owner) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const MULTICALL3_ADDRESS = "0xca11bde05977b3631167028862be2a173976ca11";
const MULTICALL3_IFACE = new Interface([
  "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[] returnData)",
]);
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export interface ResolvedWitnessCallFrame {
  readonly from: string;
  readonly to: string;
  readonly input: string;
  readonly value: bigint;
}

export interface StageFWitnessSource {
  readonly tx: WitnessTxRecord;
  readonly bHist: number;
  readonly blockContext: WitnessBlockContextRecord;
  readonly callTrace?: unknown;
}

export interface CallerDifferentialTelemetry {
  readonly frameResolved: boolean;
  readonly frameSender: string | null;
  readonly eoaOkAtHist: boolean;
  readonly forwarderOkAtHist: boolean;
  readonly witnessSenderOkAtHist?: boolean;
  readonly forwarderOkAtAnchor?: boolean;
}

export function isEvmPrecompileAddress(addr: unknown): boolean {
  if (typeof addr !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(addr)) return false;
  const n = BigInt(addr);
  return n >= 1n && n <= 10n;
}

const MAX_PLAUSIBLE_CALLDATA_AMOUNT = 10n ** 32n;

/**
 * Extract the largest plausible uint256 token amount from 32-byte ABI words in calldata
 * (ignoring >= 2^128 words such as 160-bit addresses and max-uint deadlines) so caller
 * differential probes fund contract callers with sufficient balance even without amount logs.
 */
export function extractMaxPlausibleCalldataAmount(calldata: string, fallbackAmt: bigint): bigint {
  if (!calldata || !calldata.startsWith("0x") || calldata.length < 10 + 64) {
    return fallbackAmt;
  }
  let best = fallbackAmt;
  for (let pos = 10; pos + 64 <= calldata.length; pos += 64) {
    const word = calldata.slice(pos, pos + 64);
    if (!/^[0-9a-fA-F]{64}$/.test(word)) continue;
    // Upper 128 bits must be zero to exclude right-aligned addresses and max-uint sentinels.
    if (word.slice(0, 32) !== "00000000000000000000000000000000") continue;
    const val = BigInt("0x" + word);
    if (val > 0n && val <= MAX_PLAUSIBLE_CALLDATA_AMOUNT && val > best) {
      best = val;
    }
  }
  return best;
}

/**
 * Rewrite 32-byte ABI address words matching any participant caller (`frameSender` / `tx.from`,
 * excluding preserved protocol/token/zero addresses) to `replacementAddr` so vault/receiver-checked
 * `deposit(assets, receiver)` probes evaluate permission under the probe caller rather than the
 * original allowlisted witness beneficiary.
 */
export function rewriteCalldataParticipantWords(
  calldata: string,
  participants: readonly string[],
  replacementAddr: string,
  preserveAddrs: readonly string[],
): string {
  const normRepl = replacementAddr.toLowerCase();
  if (!calldata || !calldata.startsWith("0x") || calldata.length < 10 + 64 || !/^0x[0-9a-f]{40}$/.test(normRepl)) {
    return calldata;
  }
  const preserveSet = new Set(preserveAddrs.map((a) => a.toLowerCase()));
  const participantSet = new Set(
    participants
      .map((a) => a.toLowerCase())
      .filter((a) => /^0x[0-9a-f]{40}$/.test(a) && !preserveSet.has(a)),
  );
  if (participantSet.size === 0) return calldata;

  const replWord = `000000000000000000000000${normRepl.slice(2)}`;
  const chunks: string[] = [calldata.slice(0, 10)];
  let changed = false;
  let pos = 10;
  for (; pos + 64 <= calldata.length; pos += 64) {
    const word = calldata.slice(pos, pos + 64);
    if (word.slice(0, 24).toLowerCase() === "000000000000000000000000") {
      const addr = `0x${word.slice(24).toLowerCase()}`;
      if (participantSet.has(addr)) {
        chunks.push(replWord);
        changed = true;
        continue;
      }
    }
    chunks.push(word);
  }
  if (!changed) return calldata;
  if (pos < calldata.length) chunks.push(calldata.slice(pos));
  return chunks.join("");
}

/**
 * Resolve the exact call frame matching `(expectedTarget, expectedSelector)` from a
 * `debug_traceTransaction(..., { tracer: "callTracer" })` tree using a Parquet/Parity
 * callPath (which omits precompiles 0x01..0x0a), falling back to raw indexing and DFS.
 */
export function resolveWitnessCallFrame(
  rootTrace: any,
  expectedTarget: string,
  expectedSelector: string,
  callPath: string | undefined,
): ResolvedWitnessCallFrame | null {
  if (!rootTrace || typeof rootTrace !== "object") return null;
  const targetLower = expectedTarget.toLowerCase();
  const selLower = expectedSelector.toLowerCase();
  const matchesTargetAndSel = (node: any): boolean =>
    Boolean(
      node &&
        typeof node.from === "string" &&
        typeof node.to === "string" &&
        typeof node.input === "string" &&
        node.to.toLowerCase() === targetLower &&
        node.input.slice(0, 10).toLowerCase() === selLower,
    );

  const segs = callPath ? callPath.split(",").filter(Boolean).map(Number) : [];
  // 1. Parity/Parquet semantics (precompiles 0x01..0x0a omitted from child indices)
  let curFiltered = rootTrace;
  for (const idx of segs) {
    const kids = Array.isArray(curFiltered?.calls)
      ? curFiltered.calls.filter((c: any) => !isEvmPrecompileAddress(c?.to))
      : null;
    curFiltered = kids ? kids[idx] : null;
    if (!curFiltered) break;
  }
  const picked = matchesTargetAndSel(curFiltered)
    ? curFiltered
    : (() => {
        // 2. Raw callTracer child indices
        let curRaw = rootTrace;
        for (const idx of segs) {
          curRaw = Array.isArray(curRaw?.calls) ? curRaw.calls[idx] : null;
          if (!curRaw) break;
        }
        if (matchesTargetAndSel(curRaw)) return curRaw;
        // 3. DFS fallback across call tree for matching (target, selector)
        const found: any[] = [];
        const walk = (node: any) => {
          if (!node) return;
          if (matchesTargetAndSel(node)) found.push(node);
          if (Array.isArray(node.calls)) {
            for (const child of node.calls) walk(child);
          }
        };
        walk(rootTrace);
        if (found.length >= 1) return found[0];
        return curFiltered ?? curRaw ?? null;
      })();

  if (!picked || typeof picked.from !== "string" || typeof picked.to !== "string" || typeof picked.input !== "string") {
    return null;
  }
  const value = typeof picked.value === "string" && picked.value !== "0x" ? BigInt(picked.value) : 0n;
  return {
    from: picked.from.toLowerCase(),
    to: picked.to.toLowerCase(),
    input: picked.input,
    value,
  };
}

export function extractSerializedRawTx(rpcTx: any): string | undefined {
  if (typeof rpcTx?.serialized === "string" && rpcTx.serialized.startsWith("0x")) {
    return rpcTx.serialized;
  }
  try {
    if (rpcTx?.signature) {
      const rebuilt = Transaction.from({
        type: rpcTx.type ?? undefined,
        chainId: rpcTx.chainId ?? 1,
        nonce: Number(rpcTx.nonce),
        gasLimit: rpcTx.gasLimit,
        gasPrice: rpcTx.gasPrice ?? undefined,
        maxFeePerGas: rpcTx.maxFeePerGas ?? undefined,
        maxPriorityFeePerGas: rpcTx.maxPriorityFeePerGas ?? undefined,
        to: rpcTx.to ?? null,
        value: rpcTx.value ?? 0n,
        data: rpcTx.data ?? rpcTx.input ?? "0x",
        accessList: rpcTx.accessList ?? undefined,
        signature: rpcTx.signature,
      });
      return rebuilt.serialized;
    }
  } catch {
    // Ignore if provider response lacks recoverable signature fields
  }
  return undefined;
}

export function normalizeRpcTxToRecord(rpcTx: any, fallbackIndex?: number): WitnessTxRecord | null {
  if (!rpcTx) return null;
  const hash = normalizeWitnessTxHash(rpcTx.hash);
  if (!hash || typeof rpcTx.from !== "string" || rpcTx.blockNumber == null) return null;
  const blockNumber = Number(rpcTx.blockNumber);
  if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) return null;
  const transactionIndex =
    typeof rpcTx.index === "number"
      ? rpcTx.index
      : typeof rpcTx.transactionIndex === "number"
        ? rpcTx.transactionIndex
        : typeof fallbackIndex === "number"
          ? fallbackIndex
          : 0;
  const data = typeof rpcTx.data === "string" ? rpcTx.data : typeof rpcTx.input === "string" ? rpcTx.input : "0x";
  const valRaw = rpcTx.value ?? 0n;
  const value = typeof valRaw === "bigint" ? toBeHex(valRaw) : String(valRaw);
  const serialized = extractSerializedRawTx(rpcTx);
  return {
    hash,
    from: rpcTx.from.toLowerCase(),
    to: typeof rpcTx.to === "string" ? rpcTx.to.toLowerCase() : null,
    data,
    value,
    nonce: Number(rpcTx.nonce ?? 0),
    blockNumber,
    ...(typeof rpcTx.blockHash === "string" ? { blockHash: rpcTx.blockHash.toLowerCase() } : {}),
    transactionIndex,
    ...(serialized ? { serialized } : {}),
  };
}

export function normalizeRpcReceiptToRecord(rpcReceipt: any): WitnessReceiptRecord | null {
  if (!rpcReceipt || rpcReceipt.blockNumber == null || typeof rpcReceipt.blockHash !== "string") return null;
  const status = typeof rpcReceipt.status === "number" ? rpcReceipt.status : Number(rpcReceipt.status);
  const blockNumber = Number(rpcReceipt.blockNumber);
  const index = typeof rpcReceipt.index === "number" ? rpcReceipt.index : Number(rpcReceipt.transactionIndex ?? 0);
  if (!Number.isSafeInteger(status) || !Number.isSafeInteger(blockNumber) || !Number.isSafeInteger(index)) {
    return null;
  }
  const logs = Array.isArray(rpcReceipt.logs)
    ? rpcReceipt.logs.map((l: any, idx: number) => ({
        address: String(l.address).toLowerCase(),
        topics: Array.isArray(l.topics) ? l.topics.map((t: unknown) => String(t).toLowerCase()) : [],
        data: String(l.data ?? "0x"),
        index: typeof l.index === "number" ? l.index : Number(l.logIndex ?? idx),
      }))
    : [];
  return {
    status,
    blockNumber,
    blockHash: rpcReceipt.blockHash.toLowerCase(),
    index,
    ...(rpcReceipt.gasUsed != null ? { gasUsed: String(rpcReceipt.gasUsed) } : {}),
    logs,
  };
}

export async function loadOrFetchWitnessTxAndReceipt(input: {
  readonly txHash: string;
  readonly sourceStore?: WitnessSourceStore;
  readonly fetchTx: (txHash: string) => Promise<any>;
  readonly fetchReceipt: (txHash: string) => Promise<any>;
}): Promise<
  | { readonly ok: true; readonly tx: WitnessTxRecord; readonly receipt: WitnessReceiptRecord; readonly cachedRecord: WitnessSourceRecord | null }
  | { readonly ok: false; readonly reason: string }
> {
  const norm = normalizeWitnessTxHash(input.txHash);
  if (!norm) {
    return { ok: false, reason: `invalid witness txHash ${input.txHash}` };
  }
  const existing = input.sourceStore?.read(norm) ?? null;
  if (existing?.tx && existing?.receipt && existing.receipt.status === 1) {
    return { ok: true, tx: existing.tx, receipt: existing.receipt, cachedRecord: existing };
  }

  const [rawTx, rawReceipt] = await Promise.all([
    existing?.tx ? Promise.resolve(null) : input.fetchTx(norm),
    existing?.receipt ? Promise.resolve(null) : input.fetchReceipt(norm),
  ]);
  const receipt = existing?.receipt ?? normalizeRpcReceiptToRecord(rawReceipt);
  const tx = existing?.tx ?? normalizeRpcTxToRecord(rawTx, receipt?.index);

  if (!tx || !receipt || !receipt.blockNumber || receipt.status !== 1) {
    return { ok: false, reason: `witness tx ${norm} missing or reverted on chain` };
  }

  const saved = input.sourceStore
    ? input.sourceStore.upsert(norm, {
        blockNumber: receipt.blockNumber,
        blockHash: receipt.blockHash,
        transactionIndex: receipt.index,
        tx,
        receipt,
      })
    : existing;

  return { ok: true, tx, receipt, cachedRecord: saved ?? null };
}

/**
 * Layer 2b helper for Stage F: load/backfill ONLY objective chain source data (`tx`, `bHist - 1`
 * block header context, optional `bHist` block header context, and optional `callTrace`) via
 * `WitnessSourceStore` before executing any historical simulations.
 */
export async function loadOrFetchStageFWitnessSource(input: {
  readonly txHash: string;
  readonly needCallTrace: boolean;
  readonly needPostBlock?: boolean;
  readonly sourceStore?: WitnessSourceStore;
  readonly fetchTx: (txHash: string) => Promise<any>;
  readonly fetchBlock: (blockNumber: number) => Promise<any>;
  readonly fetchCallTrace: (txHash: string) => Promise<any>;
}): Promise<StageFWitnessSource | null> {
  const norm = normalizeWitnessTxHash(input.txHash);
  if (!norm) return null;

  const existing = input.sourceStore?.read(norm) ?? null;
  let tx = existing?.tx ?? null;
  if (!tx) {
    const rawTx = await input.fetchTx(norm);
    tx = normalizeRpcTxToRecord(rawTx);
    if (!tx) return null;
  }
  const bHist = tx.blockNumber;
  if (!Number.isSafeInteger(bHist) || bHist <= 1) return null;

  const needPreBlock =
    !existing?.blockContext ||
    existing.blockContext.blockNumber !== bHist ||
    !existing.blockContext.parentBlockHash ||
    existing.blockContext.parentTimestamp === undefined;
  const needPostBlock =
    Boolean(input.needPostBlock) &&
    (!existing?.blockContext?.blockHash || existing?.blockContext?.timestamp === undefined);
  const needTrace = input.needCallTrace && existing?.callTrace === undefined;

  const [preBlockRaw, postBlockRaw, traceRaw] = await Promise.all([
    needPreBlock ? input.fetchBlock(bHist - 1) : Promise.resolve(null),
    needPostBlock ? input.fetchBlock(bHist) : Promise.resolve(null),
    needTrace ? input.fetchCallTrace(norm).catch(() => null) : Promise.resolve(undefined),
  ]);

  let blockContext: WitnessBlockContextRecord | undefined = existing?.blockContext;
  if (needPreBlock) {
    if (!preBlockRaw?.hash) return null;
    blockContext = {
      ...(blockContext ?? {}),
      blockNumber: bHist,
      parentBlockHash: String(preBlockRaw.hash).toLowerCase(),
      parentTimestamp: Number(preBlockRaw.timestamp ?? 0),
      parentGasLimit: String(preBlockRaw.gasLimit ?? 30_000_000n),
      parentBaseFeePerGas: String(preBlockRaw.baseFeePerGas ?? 1_000_000_000n),
    };
  }
  if (!blockContext?.parentBlockHash) return null;

  if (needPostBlock && postBlockRaw?.hash) {
    blockContext = {
      ...blockContext,
      blockHash: String(postBlockRaw.hash).toLowerCase(),
      timestamp: Number(postBlockRaw.timestamp ?? (blockContext.parentTimestamp ?? 0) + 12),
      gasLimit: String(postBlockRaw.gasLimit ?? blockContext.parentGasLimit ?? 30_000_000n),
      baseFeePerGas: String(postBlockRaw.baseFeePerGas ?? blockContext.parentBaseFeePerGas ?? 1_000_000_000n),
    };
  }

  const callTrace = needTrace ? traceRaw : existing?.callTrace;

  if (input.sourceStore && (!existing?.tx || needPreBlock || (needPostBlock && postBlockRaw?.hash) || (needTrace && traceRaw != null))) {
    input.sourceStore.upsert(norm, {
      blockNumber: bHist,
      ...(blockContext.blockHash ? { blockHash: blockContext.blockHash } : {}),
      transactionIndex: tx.transactionIndex,
      tx,
      blockContext,
      ...(needTrace && traceRaw != null ? { callTrace: traceRaw } : {}),
    });
  }

  return {
    tx,
    bHist,
    blockContext,
    ...(callTrace !== undefined ? { callTrace } : {}),
  };
}

function collectWitnessCandidateHolders(
  callTrace: unknown,
  tx: WitnessTxRecord,
  frameInput: string,
  excludeLower: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (addr: unknown) => {
    if (typeof addr !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(addr)) return;
    const lower = addr.toLowerCase();
    if (lower === ZERO_ADDRESS || excludeLower.has(lower) || seen.has(lower)) return;
    seen.add(lower);
    out.push(lower);
  };
  add(tx.from);
  add(tx.to);
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const rec = node as { readonly from?: unknown; readonly to?: unknown; readonly calls?: unknown };
    add(rec.from);
    add(rec.to);
    if (Array.isArray(rec.calls)) {
      for (const child of rec.calls) walk(child);
    }
  };
  walk(callTrace);
  if (frameInput && frameInput.startsWith("0x") && frameInput.length >= 10 + 64) {
    for (let pos = 10; pos + 64 <= frameInput.length; pos += 64) {
      const word = frameInput.slice(pos, pos + 64);
      if (word.startsWith("000000000000000000000000")) {
        add(`0x${word.slice(24)}`);
      }
    }
  }
  return out;
}

export type HolderBalanceRow = { readonly holder: string; readonly bal: bigint };
export type HolderBalanceCache = Map<string, Promise<ReadonlyArray<HolderBalanceRow>>>;

export async function findWitnessTokenHolderAtBlock(input: {
  readonly blockHash: string;
  readonly tokIn: string;
  readonly requiredAmounts: readonly bigint[];
  readonly tx: WitnessTxRecord;
  readonly callTrace?: unknown;
  readonly frameInput?: string | null;
  readonly excludeAddresses?: readonly string[];
  readonly extraCandidates?: readonly string[];
  readonly rpcSend: (method: string, params: readonly unknown[]) => Promise<unknown>;
  readonly isTransientRpcError: (err: unknown) => boolean;
  readonly stateCacheKey?: string;
  readonly holderBalanceCache?: HolderBalanceCache;
  readonly readBalancesAtState?: (tokIn: string, holders: readonly string[]) => Promise<ReadonlyArray<HolderBalanceRow>>;
}): Promise<{ readonly holder: string; readonly amount: bigint } | null> {
  const tokInLower = input.tokIn.toLowerCase();
  if (tokInLower === ZERO_ADDRESS) return null;
  const normalizedAmounts = input.requiredAmounts.filter((amt) => amt > 0n);
  if (normalizedAmounts.length === 0) return null;
  const excludeSet = new Set<string>([ZERO_ADDRESS, tokInLower]);
  for (const addr of input.excludeAddresses ?? []) {
    excludeSet.add(addr.toLowerCase());
  }
  const baseCandidates = collectWitnessCandidateHolders(
    input.callTrace,
    input.tx,
    input.frameInput ?? "",
    excludeSet,
  );
  const seen = new Set<string>(baseCandidates);
  const candidates = [...baseCandidates];
  for (const extra of input.extraCandidates ?? []) {
    if (typeof extra !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(extra)) continue;
    const lower = extra.toLowerCase();
    if (excludeSet.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    candidates.push(lower);
  }
  const limited = candidates.slice(0, 24);
  if (limited.length === 0) return null;

  const fetchBalances = async (): Promise<ReadonlyArray<HolderBalanceRow>> => {
    if (input.readBalancesAtState) {
      return input.readBalancesAtState(input.tokIn, limited);
    }
    if (limited.length > 1) {
      try {
        const mcCalls = limited.map((holder) => ({
          target: input.tokIn,
          allowFailure: true,
          callData: ERC20_IFACE.encodeFunctionData("balanceOf", [holder]),
        }));
        const raw = await input.rpcSend("eth_call", [
          {
            to: MULTICALL3_ADDRESS,
            data: MULTICALL3_IFACE.encodeFunctionData("aggregate3", [mcCalls]),
            gas: "0x1e8480",
          },
          { blockHash: input.blockHash, requireCanonical: true },
        ]);
        if (typeof raw === "string" && raw.startsWith("0x") && raw.length >= 130) {
          const [decoded] = MULTICALL3_IFACE.decodeFunctionResult("aggregate3", raw) as unknown as [
            ReadonlyArray<{ readonly success: boolean; readonly returnData: string }>,
          ];
          if (Array.isArray(decoded) && decoded.length === limited.length) {
            return limited.map((holder, idx) => {
              const item = decoded[idx];
              const ret = item?.returnData;
              if (item?.success && typeof ret === "string" && /^0x[0-9a-fA-F]{64}$/.test(ret)) {
                return { holder, bal: BigInt(ret) };
              }
              return { holder, bal: 0n };
            });
          }
        }
      } catch (err) {
        if (input.isTransientRpcError(err)) throw err;
      }
    }
    return Promise.all(
      limited.map(async (holder) => {
        try {
          const res = await input.rpcSend("eth_call", [
            {
              to: input.tokIn,
              data: ERC20_IFACE.encodeFunctionData("balanceOf", [holder]),
              gas: "0x30d40",
            },
            { blockHash: input.blockHash, requireCanonical: true },
          ]);
          if (typeof res === "string" && /^0x[0-9a-fA-F]{64}$/.test(res)) {
            return { holder, bal: BigInt(res) };
          }
        } catch (err) {
          if (input.isTransientRpcError(err)) throw err;
        }
        return { holder, bal: 0n };
      }),
    );
  };

  const cacheKey = `${input.stateCacheKey ?? input.blockHash.toLowerCase()}:${tokInLower}:${limited.join(",")}`;
  let balancesPromise = input.holderBalanceCache?.get(cacheKey);
  if (!balancesPromise) {
    balancesPromise = fetchBalances();
    if (input.holderBalanceCache) {
      input.holderBalanceCache.set(cacheKey, balancesPromise);
      void balancesPromise.catch(() => {
        if (input.holderBalanceCache?.get(cacheKey) === balancesPromise) {
          input.holderBalanceCache?.delete(cacheKey);
        }
      });
    }
  }
  const balances = await balancesPromise;
  let bestHolder: string | undefined;
  let bestBal = 0n;
  for (const row of balances) {
    if (row.bal > bestBal) {
      bestBal = row.bal;
      bestHolder = row.holder;
    }
  }
  if (!bestHolder || bestBal <= 0n) return null;
  for (const reqAmt of normalizedAmounts) {
    if (bestBal >= reqAmt) {
      return { holder: bestHolder, amount: reqAmt };
    }
  }
  return null;
}

/**
 * Layer 2b pure execution probes for Stage F caller-identity and anchor-liveness checks.
 * Executes historical and anchor calls and returns pure boolean execution telemetry;
 * leaves all exclusion classification policy to Layer 3 (`quoted-edge-funnel-gate.ts`).
 */
export async function runStageFCallerDifferentialProbes(input: {
  readonly selector: string;
  readonly poolAddress: string;
  readonly callPath: string;
  readonly tx: WitnessTxRecord;
  readonly preHash: string;
  readonly anchorHash: string;
  readonly tokIn: string;
  readonly histAmtIn: bigint;
  readonly callTrace?: unknown;
  readonly rpcSend: (method: string, params: readonly unknown[]) => Promise<unknown>;
  readonly simAtPreBlock: (
    calls: readonly Record<string, unknown>[],
    stateOverrides?: Record<string, unknown>,
  ) => Promise<Array<{ status: string; returnData: string; logs?: any[] }>>;
  readonly simAtAnchor: (
    calls: readonly Record<string, unknown>[],
    stateOverrides?: Record<string, unknown>,
  ) => Promise<Array<{ status: string; returnData: string; logs?: any[] }>>;
  readonly histFundingCache: ReturnType<typeof createNodeFundingCache>;
  readonly anchorFundingCache: ReturnType<typeof createNodeFundingCache>;
  readonly isTransientRpcError: (err: unknown) => boolean;
  readonly checkAnchorIfForwarderOk: boolean;
  readonly histStateCacheKey?: string;
  readonly holderBalanceCache?: HolderBalanceCache;
  readonly readBalancesAtHistState?: (
    tokIn: string,
    holders: readonly string[],
  ) => Promise<ReadonlyArray<HolderBalanceRow>>;
  readonly coalesceSimBatch?: boolean;
}): Promise<CallerDifferentialTelemetry> {
  const isNatIn = input.tokIn.toLowerCase() === ZERO_ADDRESS;
  let frameSender: string | null = null;
  let frameTarget: string | null = null;
  let frameInput: string | null = null;
  let frameValue = 0n;

  if (input.callPath === "" && input.tx.to && input.tx.from) {
    frameSender = input.tx.from.toLowerCase();
    frameTarget = input.tx.to.toLowerCase();
    frameInput = input.tx.data;
    frameValue = BigInt(input.tx.value || "0x0");
  } else if (input.callTrace) {
    const resolved = resolveWitnessCallFrame(input.callTrace, input.poolAddress, input.selector, input.callPath);
    if (resolved) {
      frameSender = resolved.from;
      frameTarget = resolved.to;
      frameInput = resolved.input;
      frameValue = resolved.value;
    }
  }

  if (!frameSender || !frameTarget || !frameInput || frameInput.length < 10) {
    return {
      frameResolved: false,
      frameSender: null,
      eoaOkAtHist: false,
      forwarderOkAtHist: false,
    };
  }

  const freshEoa = "0x0000000000000000000000000000e0a000000001";
  const fwdContract = "0x0000000000000000000000000000c0de00000002";
  const fwdCode = `0x363d3d373d3d3d363d3473${frameTarget.slice(2)}5af13d82803e903d91602c57fd5bf3`;

  const participants = [frameSender, input.tx.from];
  const preserve = [input.tokIn, frameTarget, ZERO_ADDRESS];
  const eoaInput = rewriteCalldataParticipantWords(frameInput, participants, freshEoa, preserve);
  const fwdInput = rewriteCalldataParticipantWords(frameInput, participants, fwdContract, preserve);
  const effectiveFundAmt = extractMaxPlausibleCalldataAmount(frameInput, input.histAmtIn);

  const prepareFundingWithFallback = async (
    blockHash: string,
    fundingCache: ReturnType<typeof createNodeFundingCache>,
    accounts: readonly string[],
  ): Promise<Record<string, unknown>> => {
    if (isNatIn || (effectiveFundAmt <= 0n && input.histAmtIn <= 0n)) return {};
    const primaryAmt = effectiveFundAmt > 0n ? effectiveFundAmt : input.histAmtIn;
    try {
      const prepared = await new NodeInputFunding(
        input.rpcSend,
        { blockHash, requireCanonical: true },
        fundingCache,
      ).prepare(accounts.map((to) => ({ token: input.tokIn, to, amount: primaryAmt.toString() })));
      return prepared.overrides as Record<string, unknown>;
    } catch (err) {
      if (input.isTransientRpcError(err)) throw err;
      if (input.histAmtIn > 0n && input.histAmtIn !== primaryAmt) {
        try {
          const fallback = await new NodeInputFunding(
            input.rpcSend,
            { blockHash, requireCanonical: true },
            fundingCache,
          ).prepare(accounts.map((to) => ({ token: input.tokIn, to, amount: input.histAmtIn.toString() })));
          return fallback.overrides as Record<string, unknown>;
        } catch (fallbackErr) {
          if (input.isTransientRpcError(fallbackErr)) throw fallbackErr;
        }
      }
      return {};
    }
  };

  const findOnChainHolderAtBlock = async (
    blockHash: string,
    isHistState: boolean,
    multiplier = 1n,
  ): Promise<{ holder: string; amount: bigint } | null> => {
    const primaryAmt = (effectiveFundAmt > 0n ? effectiveFundAmt : input.histAmtIn) * multiplier;
    const fallbackAmt = input.histAmtIn * multiplier;
    const requiredAmounts =
      fallbackAmt > 0n && fallbackAmt !== primaryAmt ? [primaryAmt, fallbackAmt] : [primaryAmt];
    const baseFound = await findWitnessTokenHolderAtBlock({
      blockHash,
      tokIn: input.tokIn,
      requiredAmounts,
      tx: input.tx,
      callTrace: input.callTrace,
      frameInput,
      excludeAddresses: [frameTarget],
      rpcSend: input.rpcSend,
      isTransientRpcError: input.isTransientRpcError,
      stateCacheKey: blockHash.toLowerCase(),
      ...(input.holderBalanceCache ? { holderBalanceCache: input.holderBalanceCache } : {}),
    });
    if (baseFound || !isHistState || !input.readBalancesAtHistState) {
      return baseFound ? { holder: baseFound.holder, amount: baseFound.amount / multiplier } : null;
    }
    const postFound = await findWitnessTokenHolderAtBlock({
      blockHash,
      tokIn: input.tokIn,
      requiredAmounts,
      tx: input.tx,
      callTrace: input.callTrace,
      frameInput,
      excludeAddresses: [frameTarget],
      rpcSend: input.rpcSend,
      isTransientRpcError: input.isTransientRpcError,
      stateCacheKey: input.histStateCacheKey ?? `${blockHash.toLowerCase()}:hist`,
      ...(input.holderBalanceCache ? { holderBalanceCache: input.holderBalanceCache } : {}),
      readBalancesAtState: input.readBalancesAtHistState,
    });
    return postFound ? { holder: postFound.holder, amount: postFound.amount / multiplier } : null;
  };

  const canCoalesceSender = input.coalesceSimBatch === true && frameSender !== freshEoa && frameSender !== frameTarget;
  const fundingAccounts = canCoalesceSender ? [freshEoa, fwdContract, frameSender] : [freshEoa, fwdContract];
  const bothOverrides = await prepareFundingWithFallback(input.preHash, input.histFundingCache, fundingAccounts);
  let histHolderTransfer: { holder: string; amount: bigint } | null = null;
  let holderCanFundCoalesced = false;
  if (Object.keys(bothOverrides).length === 0 && !isNatIn && (effectiveFundAmt > 0n || input.histAmtIn > 0n)) {
    if (input.coalesceSimBatch === true) {
      const mult = BigInt(fundingAccounts.length);
      const multiFound = await findOnChainHolderAtBlock(input.preHash, true, mult);
      if (multiFound && multiFound.amount > 0n) {
        histHolderTransfer = multiFound;
        holderCanFundCoalesced = true;
      }
    }
    if (!histHolderTransfer) {
      histHolderTransfer = await findOnChainHolderAtBlock(input.preHash, true, 1n);
    }
  }
  const eoaOverrides = bothOverrides;
  const fwdOverrides = bothOverrides;

  const ethBalHex = toBeHex(frameValue + 10n * 10n ** 18n);
  const coalescedEthBalHex = toBeHex(frameValue * 3n + 10n * 10n ** 18n);
  const valHex = frameValue > 0n ? toBeHex(frameValue) : "0x0";

  const buildCallSeq = (
    caller: string,
    target: string,
    data: string,
    isForwarder: boolean,
    holderTransfer: { holder: string; amount: bigint } | null = null,
  ): Record<string, unknown>[] => {
    const seq: Record<string, unknown>[] = [];
    if (!isNatIn && holderTransfer && holderTransfer.holder !== caller.toLowerCase()) {
      seq.push({
        from: holderTransfer.holder,
        to: input.tokIn,
        data: ERC20_IFACE.encodeFunctionData("transfer", [caller, holderTransfer.amount]),
        gas: "0x7a120",
        gasPrice: "0x0",
      });
    }
    if (!isNatIn) {
      seq.push({
        from: caller,
        to: input.tokIn,
        data: ERC20_IFACE.encodeFunctionData("approve", [frameTarget!, 0n]),
        gas: "0x493e0",
        gasPrice: "0x0",
      });
      seq.push({
        from: caller,
        to: input.tokIn,
        data: ERC20_IFACE.encodeFunctionData("approve", [frameTarget!, MaxUint256]),
        gas: "0x493e0",
        gasPrice: "0x0",
      });
    }
    seq.push({
      from: isForwarder ? freshEoa : caller,
      to: target,
      data,
      value: valHex,
      gas: "0x4c4b40",
      gasPrice: "0x0",
    });
    return seq;
  };

  const eoaCalls = buildCallSeq(freshEoa, frameTarget, eoaInput, false, histHolderTransfer);
  const fwdCalls = buildCallSeq(fwdContract, fwdContract, fwdInput, true, histHolderTransfer);
  const fwdIsolatedStateOverrides: Record<string, unknown> = {
    ...fwdOverrides,
    [freshEoa]: { code: "0x", balance: ethBalHex },
    [fwdContract]: {
      ...((fwdOverrides[fwdContract] as Record<string, unknown> | undefined) ?? {}),
      code: fwdCode,
      balance: "0x0",
    },
  };

  let eoaOkAtHist = false;
  let forwarderOkAtHist = false;
  let witnessSenderOkAtHist: boolean | undefined;

  // Coalesce EOA + Forwarder (+ Sender) into 1 single historical simulation when funded via direct slot overrides, native ETH, or >=Nx holder balance.
  if (input.coalesceSimBatch === true && (isNatIn || Object.keys(bothOverrides).length > 0 || holderCanFundCoalesced)) {
    const sndCalls = canCoalesceSender
      ? buildCallSeq(frameSender, frameTarget, frameInput, false, Object.keys(bothOverrides).length > 0 ? null : histHolderTransfer)
      : [];
    const combinedCalls = [...eoaCalls, ...fwdCalls, ...sndCalls];
    const holderGasOverrides =
      holderCanFundCoalesced && histHolderTransfer
        ? { [histHolderTransfer.holder]: { balance: ethBalHex } }
        : {};
    const combinedOverrides: Record<string, unknown> = {
      ...bothOverrides,
      ...holderGasOverrides,
      [freshEoa]: {
        ...((bothOverrides[freshEoa] as Record<string, unknown> | undefined) ?? {}),
        code: "0x",
        balance: coalescedEthBalHex,
      },
      [fwdContract]: {
        ...((bothOverrides[fwdContract] as Record<string, unknown> | undefined) ?? {}),
        code: fwdCode,
        balance: "0x0",
      },
      ...(canCoalesceSender
        ? {
            [frameSender]: {
              ...((bothOverrides[frameSender] as Record<string, unknown> | undefined) ?? {}),
              balance: ethBalHex,
            },
          }
        : {}),
    };
    const combinedRes = await input.simAtPreBlock(combinedCalls, combinedOverrides);
    const eoaEnd = eoaCalls.length;
    const fwdEnd = eoaEnd + fwdCalls.length;
    const sndEnd = fwdEnd + sndCalls.length;
    eoaOkAtHist = combinedRes.length >= eoaEnd && combinedRes[eoaEnd - 1]?.status === "0x1";
    forwarderOkAtHist = combinedRes.length >= fwdEnd && combinedRes[fwdEnd - 1]?.status === "0x1";
    if (eoaOkAtHist && !forwarderOkAtHist) {
      // Confirm in isolation so a one-shot quote consumed by eoaCalls never triggers a false eoa-only-target.
      const isolatedFwdRes = await input.simAtPreBlock(fwdCalls, fwdIsolatedStateOverrides);
      forwarderOkAtHist = isolatedFwdRes.at(-1)?.status === "0x1";
    }
    if (!eoaOkAtHist && canCoalesceSender) {
      if (!forwarderOkAtHist && combinedRes.length >= sndEnd) {
        witnessSenderOkAtHist = combinedRes[sndEnd - 1]?.status === "0x1";
      } else {
        const isolatedSndRes = await input.simAtPreBlock(sndCalls, {
          ...bothOverrides,
          [frameSender]: {
            ...((bothOverrides[frameSender] as Record<string, unknown> | undefined) ?? {}),
            balance: ethBalHex,
          },
        });
        witnessSenderOkAtHist = isolatedSndRes.at(-1)?.status === "0x1";
      }
    }
  } else {
    const [eoaRes, fwdRes] = await Promise.all([
      input.simAtPreBlock(eoaCalls, {
        ...eoaOverrides,
        [freshEoa]: {
          ...((eoaOverrides[freshEoa] as Record<string, unknown> | undefined) ?? {}),
          code: "0x",
          balance: ethBalHex,
        },
      }),
      input.simAtPreBlock(fwdCalls, fwdIsolatedStateOverrides),
    ]);
    eoaOkAtHist = eoaRes.at(-1)?.status === "0x1";
    forwarderOkAtHist = fwdRes.at(-1)?.status === "0x1";
  }

  if (!eoaOkAtHist && witnessSenderOkAtHist === undefined && frameSender !== freshEoa) {
    const senderOverrides = await prepareFundingWithFallback(input.preHash, input.histFundingCache, [frameSender]);
    let senderHolderTransfer: { holder: string; amount: bigint } | null = histHolderTransfer;
    if (Object.keys(senderOverrides).length > 0) {
      senderHolderTransfer = null;
    } else if (!senderHolderTransfer && !isNatIn && (effectiveFundAmt > 0n || input.histAmtIn > 0n)) {
      senderHolderTransfer = await findOnChainHolderAtBlock(input.preHash, true);
    }
    const sndCalls = buildCallSeq(frameSender, frameTarget, frameInput, false, senderHolderTransfer);
    const sndRes = await input.simAtPreBlock(sndCalls, {
      ...senderOverrides,
      [frameSender]: {
        ...((senderOverrides[frameSender] as Record<string, unknown> | undefined) ?? {}),
        balance: ethBalHex,
      },
    });
    witnessSenderOkAtHist = sndRes.at(-1)?.status === "0x1";
  }

  let forwarderOkAtAnchor: boolean | undefined;
  if (input.checkAnchorIfForwarderOk && forwarderOkAtHist) {
    const anchorFwdOverrides = await prepareFundingWithFallback(input.anchorHash, input.anchorFundingCache, [fwdContract]);
    let anchorHolderTransfer: { holder: string; amount: bigint } | null = null;
    if (Object.keys(anchorFwdOverrides).length === 0 && !isNatIn && (effectiveFundAmt > 0n || input.histAmtIn > 0n)) {
      anchorHolderTransfer = await findOnChainHolderAtBlock(input.anchorHash, false);
    }
    const anchorFwdCalls = buildCallSeq(fwdContract, fwdContract, fwdInput, true, anchorHolderTransfer);
    const ancRes = await input.simAtAnchor(anchorFwdCalls, {
      ...anchorFwdOverrides,
      [freshEoa]: { code: "0x", balance: ethBalHex },
      [fwdContract]: {
        ...((anchorFwdOverrides[fwdContract] as Record<string, unknown> | undefined) ?? {}),
        code: fwdCode,
        balance: "0x0",
      },
    });
    forwarderOkAtAnchor = ancRes.at(-1)?.status === "0x1";
  }

  return {
    frameResolved: true,
    frameSender,
    eoaOkAtHist,
    forwarderOkAtHist,
    ...(witnessSenderOkAtHist !== undefined ? { witnessSenderOkAtHist } : {}),
    ...(forwarderOkAtAnchor !== undefined ? { forwarderOkAtAnchor } : {}),
  };
}

export interface AnvilWitnessSessionContext {
  readonly state: AnvilStateBackend;
  readonly headSource: CanonicalSource;
  readonly tx: WitnessTxRecord;
  readonly receipt: WitnessReceiptRecord;
  readonly fundingSend: (method: string, params: readonly unknown[]) => Promise<unknown>;
}

async function tryLoadAnvilDumpOnParentFork(
  state: AnvilStateBackend,
  parentBlockNumber: number,
  dumpHex: string | undefined,
): Promise<boolean> {
  if (!dumpHex || !dumpHex.startsWith("0x")) return false;
  try {
    await state.forkAt(parentBlockNumber);
    const ok = await state.provider.send("anvil_loadState", [dumpHex]);
    return ok !== false;
  } catch {
    return false;
  }
}

async function tryCaptureAnvilDump(state: AnvilStateBackend): Promise<string | null> {
  try {
    const dump = await state.provider.send("anvil_dumpState", []);
    return typeof dump === "string" && dump.startsWith("0x") ? dump : null;
  } catch {
    return null;
  }
}

/**
 * Layer 2b Anvil session orchestrator:
 * 1. Loads/persists objective `tx + receipt` via `WitnessSourceStore`.
 * 2. Prepares 5A pre-state once (or reloads cached `preTxAnvilStateHex` on `forkAt(B-1)`)
 *    and invokes `evaluate5A`. Short-circuits if caller signals `{ shortCircuit: true }`.
 * 3. Otherwise prepares 5B post-victim state once (or reloads cached `postTxAnvilStateHex`
 *    on `forkAt(B-1)`) and invokes `evaluate5B`.
 */
export async function prepareAndRunAnvilWitnessSession<T>(input: {
  readonly txHash: string;
  readonly sourceStore?: WitnessSourceStore;
  readonly state: AnvilStateBackend;
  readonly fetchTx: (txHash: string) => Promise<any>;
  readonly fetchReceipt: (txHash: string) => Promise<any>;
  readonly fetchBlockByNumber: (blockNumber: number) => Promise<any>;
  readonly isRateLimitError: (err: unknown) => boolean;
  readonly evaluate5A?: (ctx: AnvilWitnessSessionContext) => Promise<
    | { readonly shortCircuit: true; readonly result: T }
    | { readonly shortCircuit: false; readonly detail?: string }
  >;
  readonly evaluate5B: (ctx: AnvilWitnessSessionContext & { readonly prior5ADetail?: string }) => Promise<T>;
  readonly onMissingWitness: (reason: string) => T;
}): Promise<T> {
  const loaded = await loadOrFetchWitnessTxAndReceipt({
    txHash: input.txHash,
    sourceStore: input.sourceStore,
    fetchTx: input.fetchTx,
    fetchReceipt: input.fetchReceipt,
  });
  if (!loaded.ok) {
    return input.onMissingWitness(loaded.reason);
  }

  const { tx, receipt } = loaded;
  let cachedRecord = loaded.cachedRecord;
  const blockNumber = receipt.blockNumber;
  const txIndex = receipt.index;
  const fundingSend = (method: string, params: readonly unknown[]) => input.state.provider.send(method, [...params]);

  await input.state.start();

  let prior5ADetail: string | undefined;
  let forkedAtPreParentAndStateReady = false;

  if (input.evaluate5A) {
    try {
      let loadedFromDump = false;
      if (txIndex === 0) {
        await input.state.forkAt(blockNumber - 1);
        forkedAtPreParentAndStateReady = true;
      } else {
        loadedFromDump = await tryLoadAnvilDumpOnParentFork(
          input.state,
          blockNumber - 1,
          cachedRecord?.chainStateDumps?.preTxAnvilStateHex,
        );
        if (loadedFromDump) {
          forkedAtPreParentAndStateReady = true;
        }
        if (!loadedFromDump) {
          try {
            const priorHashes = await input.state.queueHistoricalBlockPrefix(blockNumber, txIndex - 1);
            await input.state.mineQueuedHistoricalBlock(priorHashes, "pre-tx-5a");
            forkedAtPreParentAndStateReady = true;
            const dumpPre = await tryCaptureAnvilDump(input.state);
            if (dumpPre && input.sourceStore) {
              cachedRecord = input.sourceStore.upsert(tx.hash, {
                chainStateDumps: { preTxAnvilStateHex: dumpPre },
              });
            }
          } catch (prefixErr) {
            if (input.isRateLimitError(prefixErr)) throw prefixErr;
            let prevTxHash = cachedRecord?.blockContext?.prevTxHashInBlock ?? undefined;
            if (!prevTxHash) {
              const blk = await input.fetchBlockByNumber(blockNumber);
              const prevEntry = Array.isArray(blk?.transactions) ? blk.transactions[txIndex - 1] : null;
              prevTxHash =
                typeof prevEntry === "string"
                  ? prevEntry
                  : typeof prevEntry?.hash === "string"
                    ? prevEntry.hash
                    : undefined;
              if (prevTxHash && blk?.hash && input.sourceStore) {
                const parentBlk = await input.fetchBlockByNumber(blockNumber - 1).catch(() => null);
                if (parentBlk?.hash) {
                  cachedRecord = input.sourceStore.upsert(tx.hash, {
                    blockContext: {
                      blockNumber,
                      blockHash: String(blk.hash).toLowerCase(),
                      parentBlockHash: String(parentBlk.hash).toLowerCase(),
                      prevTxHashInBlock: prevTxHash.toLowerCase(),
                    },
                  });
                }
              }
            }
            if (!prevTxHash) throw prefixErr;
            await input.state.forkAfterTx(prevTxHash);
          }
        }
      }

      const preHead = await input.state.provider.getBlock("latest");
      if (!preHead?.hash) {
        prior5ADetail = "missing 5A pre-state head";
      } else {
        const preSource: CanonicalSource = {
          number: preHead.number,
          hash: preHead.hash.toLowerCase(),
          generation: 1,
        };
        const res5A = await input.evaluate5A({
          state: input.state,
          headSource: preSource,
          tx,
          receipt,
          fundingSend,
        });
        if (res5A.shortCircuit) {
          return res5A.result;
        }
        prior5ADetail = res5A.detail;
      }
    } catch (err5A) {
      if (input.isRateLimitError(err5A)) throw err5A;
      prior5ADetail = err5A instanceof Error ? err5A.message : String(err5A);
    }
  }

  // Stage 5B: Post-Victim state preparation (reuse cached postTxAnvilStateHex, OR reuse already-ready 5A Anvil fork!)
  const postLoadedFromDump = await tryLoadAnvilDumpOnParentFork(
    input.state,
    blockNumber - 1,
    cachedRecord?.chainStateDumps?.postTxAnvilStateHex,
  );
  if (!postLoadedFromDump) {
    let appliedOnReadyFork = false;
    // Only reuse the 5A fork directly when txIndex === 0 (block B not yet mined!) so tx_k executes
    // inside exact block B context; for txIndex > 0, prepareVictimPostState mines 0..txIndex in one block B.
    if (forkedAtPreParentAndStateReady && txIndex === 0 && tx.serialized) {
      try {
        const blkB = await input.fetchBlockByNumber(blockNumber).catch(() => undefined);
        await input.state.applyVictimTxOnReadyPreFork(
          {
            txHash: tx.hash,
            rawTx: tx.serialized,
            blockNumber,
            transactionIndex: txIndex,
            from: tx.from,
            nonce: tx.nonce,
          },
          blkB,
        );
        appliedOnReadyFork = true;
        if (input.sourceStore) {
          const dumpPost = await tryCaptureAnvilDump(input.state);
          if (dumpPost) {
            input.sourceStore.upsert(tx.hash, {
              chainStateDumps: { postTxAnvilStateHex: dumpPost },
            });
          }
        }
      } catch (reuseErr) {
        if (input.isRateLimitError(reuseErr)) throw reuseErr;
        appliedOnReadyFork = false;
      }
    }
    if (!appliedOnReadyFork) {
      if (tx.serialized) {
        try {
          const postRes = await input.state.prepareVictimPostState({
            txHash: tx.hash,
            rawTx: tx.serialized,
            blockNumber,
            transactionIndex: txIndex,
            from: tx.from,
            nonce: tx.nonce,
            preferSequentialPrefix: true,
          });
          if (postRes.mode === "sequential-prefix" && input.sourceStore) {
            const dumpPost = await tryCaptureAnvilDump(input.state);
            if (dumpPost) {
              input.sourceStore.upsert(tx.hash, {
                chainStateDumps: { postTxAnvilStateHex: dumpPost },
              });
            }
          }
        } catch (postErr) {
          if (input.isRateLimitError(postErr)) throw postErr;
          await input.state.forkAfterTx(tx.hash);
        }
      } else {
        await input.state.forkAfterTx(tx.hash);
      }
    }
  }

  const postHead = await input.state.provider.getBlock("latest");
  if (!postHead?.hash) {
    throw new Error("missing 5B post-victim head");
  }
  const postSource: CanonicalSource = {
    number: postHead.number,
    hash: postHead.hash.toLowerCase(),
    generation: 2,
  };
  return input.evaluate5B({
    state: input.state,
    headSource: postSource,
    tx,
    receipt,
    fundingSend,
    ...(prior5ADetail !== undefined ? { prior5ADetail } : {}),
  });
}
