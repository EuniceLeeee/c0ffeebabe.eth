import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deserialize } from "node:v8";
import { AbiCoder, getAddress, getBytes, hexlify, Interface, JsonRpcProvider, keccak256, MaxUint256, toBeHex, toUtf8Bytes } from "ethers";
import { RuntimeAmountProgram, runtimeProgramScript, withRuntimeHopContext } from "../adapters/runtime-amount-program.js";
import { ADDR } from "../shared/constants/addresses.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  canUseRawExecuteCalldata,
  loadBotVmRuntimeCode,
} from "../shared/executor/botvm-executor.js";
import { postJsonRpc } from "../shared/state/state-backend.js";
import { isPartialFillQuote } from "./blockscan-effective-mid.js";
import { HOP_DIAGNOSTIC_SLOT } from "./simulator/direct-revert-hop.js";
import { EthSimulateV1Simulator, type StartupPrefixExecutionResult } from "./simulator/eth-simulate-v1.js";
import { createNodeFundingCache, NodeInputFunding } from "./simulator/node-input-funding.js";
import { compileStartupPrefix, startupPrefixFailure, startupPrefixReceipts, type StartupPrefixInput, type StartupPrefixLeg } from "./simulator/startup-prefix-program.js";
import type { BlockScanObservedHeader } from "./blockscan-observed-header.js";
import { hasPreparatoryFlashSeed, NATIVE_ETH_ENTRY_TOKEN, normalizeEffectiveEntryTokens } from "./effective-input-path-policy.js";
import { LIVE_SQL_MAX_INPUT_PATH_HOPS } from "./live-sql-pricing-admission.js";
import { ACCEPTANCE_GATE2_MIN_QUOTED_PCT } from "./protocol-acceptance-receipt.js";
import {
  definitionExecutionDigest,
  QuotedEdgeExclusionStore,
  type OnChainObjectiveExclusionReason,
  type QuotedEdgeExclusionEntry,
} from "./quoted-edge-exclusion-store.js";
import { WitnessSourceStore } from "./witness-replay/witness-source-store.js";
import {
  findWitnessTokenHolderAtBlock,
  loadOrFetchStageFWitnessSource,
  runStageFCallerDifferentialProbes,
} from "./witness-replay/witness-replay-runner.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import { isRpcQuotaExhaustedError, isRpcThrottleError } from "./rpc-throttle-guard.js";
import type { CanonicalSource } from "./venues/adapter-request-program.js";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";

export type GraphObjectiveExclusionReason =
  | "topology-unreachable"
  | "upstream-all-unquoted"
  | "cut-pool-self-conflict"
  | "partial-fill-shallow-depth";

export type ObjectiveExclusionReason = GraphObjectiveExclusionReason | OnChainObjectiveExclusionReason;

export type GapCategory =
  | "rescuable-multihop-conflict"
  | "intake-unavailable"
  | "external-call-revert"
  | "transient-recovered"
  | "unverified-no-rpc";

export const ALL_EXCLUSION_REASONS: readonly ObjectiveExclusionReason[] = [
  "topology-unreachable",
  "upstream-all-unquoted",
  "cut-pool-self-conflict",
  "partial-fill-shallow-depth",
  "shallow-pool-depth",
  "above-reference-notional-floor",
  "zero-executable-output",
  "zero-pool-token-holding",
  "token-transfer-frozen-or-taxed",
  "pool-inactive-at-anchor",
  "eoa-only-target",
  "caller-allowlisted-or-privileged",
];

export const ALL_GAP_CATEGORIES: readonly GapCategory[] = [
  "rescuable-multihop-conflict",
  "intake-unavailable",
  "external-call-revert",
  "transient-recovered",
  "unverified-no-rpc",
];

export const WETH_ADDRESS = ADDR.WETH.toLowerCase();
export const DEFAULT_REFERENCE_WETH_INPUT = 20_000_000_000_000_000n;
const MICRO_DIRECT_WETH_INPUT = 1_000_000_000n;
const MICRO_MULTIHOP_MIN_WETH_INPUT = 10_000_000_000n;
const MICRO_DUST_WETH_INPUT = 200_000_000_000_000n;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const MULTICALL3_ADDRESS = "0xca11bde05977b3631167028862be2a173976ca11";
const MULTICALL3_IFACE = new Interface(["function getEthBalance(address) view returns (uint256)"]);
const ERC20_IFACE = new Interface([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
]);
const ABI = AbiCoder.defaultAbiCoder();
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

export interface FunnelEdgeInput {
  readonly candidateInstanceKey: string;
  readonly selector: string;
  readonly poolAddress: string;
  readonly poolNamespace: string | null;
  readonly poolId: string | null;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly tokenInId?: string | null;
  readonly tokenOutId?: string | null;
}

export interface QuotedRowInfo {
  readonly edgeId: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly poolKey: string;
  readonly amountIn: bigint;
  readonly amountOut: bigint;
  readonly amountSpent?: bigint;
  readonly variantId?: string;
}

export interface StartupObservationInfo {
  readonly status: string;
  readonly amountIn?: bigint;
  readonly amountOut?: bigint;
  readonly amountSpent?: bigint;
  readonly failureStage?: string;
}

export interface OfflineContinuationSnapshot {
  readonly source: CanonicalSource;
  readonly maxInputPathHops: number;
  readonly referenceWethInput: bigint;
  readonly entryTokens: ReadonlySet<string>;
  readonly quotedRows: ReadonlyMap<string, QuotedRowInfo>;
  readonly rowStatusByEdgeId: ReadonlyMap<string, string>;
  readonly disabledEdgeIds: ReadonlySet<string>;
  readonly simRejectPools: ReadonlySet<string>;
  readonly startupObservations: ReadonlyMap<string, StartupObservationInfo>;
  readonly effectiveSnapshot?: import("./blockscan-effective-mid.js").EffectiveMidSnapshot;
}

export interface GraphPhysicsClassification {
  readonly quoted: readonly FunnelEdgeInput[];
  readonly excluded: ReadonlyMap<string, { readonly reason: GraphObjectiveExclusionReason; readonly detail?: string }>;
  readonly rescuableMultihopConflict: ReadonlyMap<string, { readonly prefixPath: readonly QuotedRowInfo[] }>;
  readonly fundedTargets: ReadonlyMap<string, { readonly prefixPath: readonly QuotedRowInfo[] }>;
}

export type OnChainProbeOutcome =
  | { readonly kind: "exclude"; readonly reason: OnChainObjectiveExclusionReason | "partial-fill-shallow-depth"; readonly detail?: string }
  | { readonly kind: "gap"; readonly category: Extract<GapCategory, "intake-unavailable" | "external-call-revert" | "transient-recovered">; readonly detail?: string; readonly revertSummary?: string };

export interface OnChainTargetRequest {
  readonly edge: FunnelEdgeInput;
  readonly prefixPath: readonly QuotedRowInfo[];
  readonly selectorQuotedCount: number;
}

export interface OnChainClassifier {
  classifyTargets(
    targets: readonly OnChainTargetRequest[],
  ): Promise<ReadonlyMap<string, OnChainProbeOutcome>>;
}

export interface FunnelWitnessInfo {
  readonly txHash: string;
  readonly callPath: string;
  readonly amountPayerInRaw?: string;
  readonly amountReceivedOutRaw?: string;
  readonly amountPoolOutRaw?: string;
}

export type HistoricalBackrunProbeFn = (input: {
  readonly edge: SqlPriceEdge;
  readonly witness: FunnelWitnessInfo;
  readonly targetPrograms: readonly string[];
}) => Promise<boolean>;

export interface SelectorFunnelGateRow {
  readonly selector: string;
  readonly discovered: number;
  readonly quoted: number;
  readonly rawQuotedPct: number | null;
  readonly objectiveExcluded: number;
  readonly excludedByReason: Readonly<Record<ObjectiveExclusionReason, number>>;
  readonly cacheHits: number;
  readonly freshProbed: number;
  readonly effectiveDenominator: number;
  readonly effectiveQuotedPct: number | null;
  readonly effectiveUnquotedGap: number;
  readonly gapByCategory: Readonly<Record<GapCategory, number>>;
  readonly status: "PASS" | "FAIL" | "EMPTY" | "DEPLETED";
}

export interface RevertGroupSummary {
  readonly selector: string;
  readonly revertSummary: string;
  readonly count: number;
  readonly samplePools: readonly string[];
}

export interface IntakeUnavailableSummary {
  readonly selector: string;
  readonly reason: string;
  readonly count: number;
}

export interface QuotedEdgeFunnelReport {
  readonly source: CanonicalSource;
  readonly timingMs: { readonly graphMs: number; readonly cacheMs: number; readonly probeMs: number; readonly totalMs: number };
  readonly cacheStats: {
    readonly initialSize: number;
    readonly prunedQuoted: number;
    readonly hits: number;
    readonly newlyRecorded: number;
    readonly finalSize: number;
  };
  readonly rows: readonly SelectorFunnelGateRow[];
  readonly totals: {
    readonly enabledSelectors: number;
    readonly discovered: number;
    readonly quoted: number;
    readonly rawQuotedPct: number;
    readonly objectiveExcluded: number;
    readonly excludedByReason: Readonly<Record<ObjectiveExclusionReason, number>>;
    readonly cacheHits: number;
    readonly freshProbed: number;
    readonly effectiveDenominator: number;
    readonly effectiveQuotedPct: number;
    readonly effectiveUnquotedGap: number;
    readonly gapByCategory: Readonly<Record<GapCategory, number>>;
  };
  readonly topRevertGroups: readonly RevertGroupSummary[];
  readonly topIntakeUnavailable: readonly IntakeUnavailableSummary[];
  readonly objectiveExcludedEdgeIds: ReadonlySet<string>;
}

export function edgePoolKey(edge: Pick<FunnelEdgeInput, "poolAddress" | "poolNamespace" | "poolId">): string {
  return `${edge.poolAddress.toLowerCase()}|${(edge.poolNamespace ?? "").toLowerCase()}|${(edge.poolId ?? "").toLowerCase()}`;
}

function emptyExclusionCounts(): Record<ObjectiveExclusionReason, number> {
  return {
    "topology-unreachable": 0,
    "upstream-all-unquoted": 0,
    "cut-pool-self-conflict": 0,
    "partial-fill-shallow-depth": 0,
    "shallow-pool-depth": 0,
    "above-reference-notional-floor": 0,
    "zero-executable-output": 0,
    "zero-pool-token-holding": 0,
    "token-transfer-frozen-or-taxed": 0,
    "pool-inactive-at-anchor": 0,
    "eoa-only-target": 0,
    "caller-allowlisted-or-privileged": 0,
  };
}

export function bigintSqrt(value: bigint): bigint {
  if (value <= 0n) return 0n;
  if (value < 4n) return 1n;
  let x = 1n << BigInt((value.toString(2).length + 1) >> 1);
  while (true) {
    const next = (x + value / x) >> 1n;
    if (next >= x) return x;
    x = next;
  }
}

/**
 * Logarithmic binary-search step schedule on `[lo, hi)`:
 * - Round 1: geometric midpoint `m1 = sqrt(hi * lo)`
 * - Round 2: upper & lower bisection midpoints `[sqrt(hi * m1), sqrt(m1 * lo)]`
 * - Round 3: minimum floor `lo`
 */
export function computeLogBinarySearchSteps(
  hi: bigint,
  lo: bigint,
): { readonly round1: bigint; readonly round2: readonly bigint[]; readonly round3: bigint } {
  if (hi <= lo) {
    return { round1: lo, round2: [], round3: lo };
  }
  const m1Raw = bigintSqrt(hi * lo);
  const m1 = m1Raw <= lo ? lo : m1Raw >= hi ? hi - 1n : m1Raw;
  const mHi = bigintSqrt(hi * m1);
  const mLo = bigintSqrt(m1 * lo);
  const r2Set = new Set<bigint>();
  if (mHi > m1 && mHi < hi) r2Set.add(mHi);
  if (mLo > lo && mLo < m1) r2Set.add(mLo);
  return {
    round1: m1,
    round2: [...r2Set].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)),
    round3: lo,
  };
}

function emptyGapCounts(): Record<GapCategory, number> {
  return {
    "rescuable-multihop-conflict": 0,
    "intake-unavailable": 0,
    "external-call-revert": 0,
    "transient-recovered": 0,
    "unverified-no-rpc": 0,
  };
}

function toOptionalBigInt(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  return undefined;
}

function readChecksummedV8<T>(filePath: string): T {
  const bytes = readFileSync(filePath);
  const digest = bytes.subarray(0, 64).toString();
  assert(
    bytes.length > 65 && bytes[64] === 10 && sha(bytes.subarray(65)) === digest,
    `continuation checksum mismatch: ${filePath}`,
  );
  return deserialize(bytes.subarray(65)) as T;
}

/** Decode continuation offline (`current.bin` -> `baseline` -> `delta` chain)
 * without requiring operator/runtime locks or mutating any journal file. */
export function loadContinuationSnapshotOffline(
  continuationDir: string,
  edgesById: ReadonlyMap<string, FunnelEdgeInput>,
): OfflineContinuationSnapshot {
  assert(existsSync(join(continuationDir, "current.bin")), `missing current.bin in ${continuationDir}`);
  const current = readChecksummedV8<{ version: number; pointer: any }>(join(continuationDir, "current.bin"));
  const ptr = current.pointer;
  assert(current.version === 2 && ptr?.version === 2 && ptr.baseline, `invalid continuation pointer in ${continuationDir}`);

  let base = readChecksummedV8<any>(join(continuationDir, ptr.baseline.file));
  if (ptr.baseline.historical) {
    const histBytes = readFileSync(join(continuationDir, ptr.baseline.historical.file));
    assert(sha(histBytes) === ptr.baseline.historical.digest, "historical continuation checksum mismatch");
    const baseline = deserialize(histBytes) as any;
    base = { ...base, pricing: baseline.pricing };
  }

  let effective = base.pricing.pricing.effectiveMids;
  const rows: Map<string, any> = effective.rows;
  const poolOrigins = new Map<string, any>();
  const refs: any[] = base.pricing.lineage.references ?? [];
  for (const [key, row, refId] of base.pricing.lineage.poolOrigins ?? []) {
    if (refs[refId] !== undefined) poolOrigins.set(key, row);
  }
  for (const [key, row] of rows) {
    if (row.status === "quoted") poolOrigins.set(key, row);
  }
  const disabledInstances = new Set<string>(base.pricing.disabledInstances ?? []);
  const simPools = new Set<string>(base.simRejects?.pools ?? []);
  const startupMap = new Map<string, any>(base.startup?.rows ?? []);

  const chain: Array<{ file: string; digest: string }> = [];
  let head = ptr.head;
  while (head) {
    const rec = readChecksummedV8<any>(join(continuationDir, head.file));
    chain.push(head);
    head = rec.previous;
  }
  for (const link of chain.reverse()) {
    const delta = readChecksummedV8<any>(join(continuationDir, link.file)).delta;
    if (delta.effective) {
      const edit = delta.effective;
      for (const key of edit.removals ?? []) {
        rows.delete(key);
        poolOrigins.delete(key);
      }
      for (const key of edit.dirtyUnfunded ?? []) poolOrigins.delete(key);
      for (const [key, row] of edit.updates ?? []) {
        rows.set(key, row);
        if (row.status === "quoted") poolOrigins.set(key, row);
        else if (row.status !== "missing-valuation") poolOrigins.delete(key);
      }
      effective = {
        ...effective,
        source: edit.source,
        maxInputPathHops: edit.maxInputPathHops ?? effective.maxInputPathHops,
        referenceWethInput: edit.referenceWethInput ?? effective.referenceWethInput,
        entryTokens: edit.entryTokens ?? effective.entryTokens,
      };
    }
    for (const id of delta.reopenedDisabled ?? []) disabledInstances.delete(id);
    for (const id of delta.disabled ?? []) disabledInstances.add(id);
    if (delta.startup?.reset) startupMap.clear();
    for (const [id, entry] of delta.startup?.rows ?? []) startupMap.set(id, entry);
    if (delta.simRejects?.reset) simPools.clear();
    for (const id of delta.simRejects?.pools ?? []) simPools.add(id);
  }

  const entryNormalized = normalizeEffectiveEntryTokens(effective.entryTokens, WETH_ADDRESS);
  const entryTokens = new Set<string>(entryNormalized ?? []);

  const quotedRows = new Map<string, QuotedRowInfo>();
  const rowStatusByEdgeId = new Map<string, string>();
  const addQuoted = (id: string, row: any) => {
    const meta = edgesById.get(id);
    const amountIn = toOptionalBigInt(row.amountIn);
    const amountOut = toOptionalBigInt(row.amountOut);
    if (amountIn === undefined || amountOut === undefined || amountIn <= 0n || amountOut <= 0n) return;
    const tokenIn = String(row.tokenIn ?? meta?.tokenIn ?? "").toLowerCase();
    const tokenOut = String(row.tokenOut ?? meta?.tokenOut ?? "").toLowerCase();
    const poolKey = meta ? edgePoolKey(meta) : String(row.instanceKey ?? id).toLowerCase();
    const amountSpent = toOptionalBigInt(row.amountSpent);
    const variantId = typeof row.executionVerification?.variantId === "string"
      ? row.executionVerification.variantId
      : undefined;
    quotedRows.set(id, {
      edgeId: id,
      tokenIn,
      tokenOut,
      poolKey,
      amountIn,
      amountOut,
      ...(amountSpent !== undefined ? { amountSpent } : {}),
      ...(variantId !== undefined ? { variantId } : {}),
    });
  };

  for (const [id, row] of rows) {
    const status = String(row.status);
    rowStatusByEdgeId.set(id, status);
    if (status === "quoted") addQuoted(id, row);
    else if (status === "missing-valuation" && poolOrigins.has(id)) {
      const origin = poolOrigins.get(id);
      if (origin?.status === "quoted") addQuoted(id, origin);
    }
  }
  for (const [id, origin] of poolOrigins) {
    if (!rows.has(id) && origin?.status === "quoted") addQuoted(id, origin);
  }

  const disabledEdgeIds = new Set<string>();
  for (const entry of disabledInstances) {
    try {
      const parsed = JSON.parse(entry);
      if (Array.isArray(parsed) && typeof parsed[1] === "string") disabledEdgeIds.add(parsed[1]);
    } catch {
      disabledEdgeIds.add(entry);
    }
  }

  const startupObservations = new Map<string, StartupObservationInfo>();
  for (const [id, entry] of startupMap) {
    const obs = entry?.observation;
    if (!obs) continue;
    startupObservations.set(id, {
      status: String(obs.status ?? ""),
      amountIn: toOptionalBigInt(obs.actualAmountIn ?? obs.expectedAmountIn),
      amountOut: toOptionalBigInt(obs.actualAmountOut),
      amountSpent: toOptionalBigInt(obs.actualAmountSpent),
      ...(typeof obs.failureStage === "string" ? { failureStage: obs.failureStage } : {}),
    });
  }

  const src = effective.source;
  const referenceWethInput = toOptionalBigInt(effective.referenceWethInput) ?? DEFAULT_REFERENCE_WETH_INPUT;
  return {
    source: { number: src.number, hash: src.hash, generation: src.generation },
    maxInputPathHops: effective.maxInputPathHops ?? LIVE_SQL_MAX_INPUT_PATH_HOPS,
    referenceWethInput,
    entryTokens,
    quotedRows,
    rowStatusByEdgeId,
    disabledEdgeIds,
    simRejectPools: simPools,
    startupObservations,
    effectiveSnapshot: effective,
  };
}

function compareOutputDesc(a: bigint, b: bigint): number {
  return a > b ? -1 : a < b ? 1 : 0;
}

function extractVariantProgramHash(variantId: string | undefined): string | null {
  if (!variantId) return null;
  const m = /^(?:sql-trial:v1:|sql-source-template:v1:|parameters:)([0-9a-f]{64})(?::|$)/i.exec(variantId);
  return m ? m[1]!.toLowerCase() : null;
}

/** Order session variants with preferred first only if still owned by the current session. */
export function selectSessionVariantOrder(
  declaredVariantIds: readonly (string | undefined)[] | undefined,
  preferredVariantId?: string,
): readonly (string | undefined)[] {
  const available = declaredVariantIds ?? [undefined];
  if (available.length === 0) return [];
  if (preferredVariantId && available.includes(preferredVariantId)) {
    return [preferredVariantId, ...available.filter((v) => v !== preferredVariantId)];
  }
  const prefHash = extractVariantProgramHash(preferredVariantId);
  if (prefHash) {
    const matched = available.find((v) => extractVariantProgramHash(v) === prefHash);
    if (matched !== undefined) {
      return [matched, ...available.filter((v) => v !== matched)];
    }
  }
  return available;
}

/**
 * Ruler 1 (Pure Graph-Physics & Exact Multi-Hop Cut-Pool Analysis, 0 RPC):
 * 1. `topology-unreachable`: `tokenIn` unreachable from WETH in `<= maxInputPathHops` formal hops.
 * 2. `upstream-all-unquoted`: statically reachable, but 0 quoted incoming paths reach `tokenIn`.
 * 3. `cut-pool-self-conflict`: every `<= maxInputPathHops` simple quoted path to `tokenIn` must
 *    traverse the target edge's own `poolKey` (single-pool reverse leg or cut-pool bottleneck).
 *    Hard Veto: if a disjoint `<= maxInputPathHops` quoted path DOES exist for a `missing-valuation`
 *    edge, it MUST NOT be excluded (`rescuable-multihop-conflict` in `effectiveUnquotedGap`).
 * 4. `partial-fill-shallow-depth`: unquoted edge observed with `status == "success"` spending `< 99%`.
 */
export function classifyGraphPhysics(input: {
  readonly edges: readonly FunnelEdgeInput[];
  readonly continuation: OfflineContinuationSnapshot;
  readonly wethAddress?: string;
}): GraphPhysicsClassification {
  const weth = (input.wethAddress ?? WETH_ADDRESS).toLowerCase();
  const maxHops = input.continuation.maxInputPathHops;
  const entryTokens = input.continuation.entryTokens;
  const isPrepSeed = (tokIn: string, tokOut: string): boolean =>
    entryTokens.size > 0 && tokIn === weth && tokOut !== weth && (tokOut === NATIVE_ETH_ENTRY_TOKEN || entryTokens.has(tokOut));

  // 1. Static 0-1 BFS over all edges.
  const staticAdj = new Map<string, Set<string>>();
  for (const edge of input.edges) {
    const u = edge.tokenIn.toLowerCase();
    const v = edge.tokenOut.toLowerCase();
    if (u === v) continue;
    let set = staticAdj.get(u);
    if (!set) {
      set = new Set();
      staticAdj.set(u, set);
    }
    set.add(v);
  }
  const staticDist = new Map<string, number>([[weth, 0]]);
  const staticWaves: string[][] = Array.from({ length: maxHops + 1 }, () => []);
  for (const v of staticAdj.get(weth) ?? []) {
    const cost = isPrepSeed(weth, v) ? 0 : 1;
    if (cost <= maxHops && (staticDist.get(v) ?? Infinity) > cost) {
      staticDist.set(v, cost);
      staticWaves[cost]!.push(v);
    }
  }
  for (let h = 0; h < maxHops; h++) {
    for (const u of staticWaves[h]!) {
      for (const v of staticAdj.get(u) ?? []) {
        if ((staticDist.get(v) ?? Infinity) > h + 1) {
          staticDist.set(v, h + 1);
          staticWaves[h + 1]!.push(v);
        }
      }
    }
  }

  // 2. Quoted 0-1 BFS + per-pair top-3 distinct-poolKey index for fast backward cut-pool proofs.
  interface ForwardPath {
    readonly hops: number;
    readonly amountOut: bigint;
    readonly path: readonly QuotedRowInfo[];
    readonly poolKeys: ReadonlySet<string>;
    readonly tokens: ReadonlySet<string>;
  }
  const quotedFwdByPair = new Map<string, QuotedRowInfo[]>();
  const backPairMap = new Map<string, Map<string, QuotedRowInfo[]>>();
  for (const q of input.continuation.quotedRows.values()) {
    if (isPartialFillQuote(q.amountIn, q.amountSpent) || q.tokenIn === q.tokenOut || q.tokenOut === weth) continue;
    const fk = `${q.tokenIn}|${q.tokenOut}`;
    let flist = quotedFwdByPair.get(fk);
    if (!flist) {
      flist = [];
      quotedFwdByPair.set(fk, flist);
    }
    flist.push(q);

    let inBySrc = backPairMap.get(q.tokenOut);
    if (!inBySrc) {
      inBySrc = new Map();
      backPairMap.set(q.tokenOut, inBySrc);
    }
    let blist = inBySrc.get(q.tokenIn);
    if (!blist) {
      blist = [];
      inBySrc.set(q.tokenIn, blist);
    }
    blist.push(q);
  }

  const quotedAdjBest = new Map<string, QuotedRowInfo[]>();
  for (const list of quotedFwdByPair.values()) {
    list.sort((a, b) => compareOutputDesc(a.amountOut, b.amountOut));
    const best = list[0]!;
    let outList = quotedAdjBest.get(best.tokenIn);
    if (!outList) {
      outList = [];
      quotedAdjBest.set(best.tokenIn, outList);
    }
    outList.push(best);
  }

  // Keep up to 3 distinct poolKeys per (tokenIn, tokenOut) ordered by highest amountOut.
  const quotedBackTop = new Map<string, QuotedRowInfo[]>();
  for (const [tokOut, bySrc] of backPairMap) {
    const kept: QuotedRowInfo[] = [];
    for (const list of bySrc.values()) {
      list.sort((a, b) => compareOutputDesc(a.amountOut, b.amountOut));
      const seenPools = new Set<string>();
      for (const item of list) {
        if (seenPools.has(item.poolKey)) continue;
        seenPools.add(item.poolKey);
        kept.push(item);
        if (seenPools.size >= 3) break;
      }
    }
    kept.sort((a, b) => compareOutputDesc(a.amountOut, b.amountOut));
    quotedBackTop.set(tokOut, kept);
  }

  const bestByToken = new Map<string, ForwardPath>([
    [weth, { hops: 0, amountOut: input.continuation.referenceWethInput, path: [], poolKeys: new Set(), tokens: new Set([weth]) }],
  ]);
  const quotedPending: Array<Map<string, ForwardPath>> = Array.from({ length: maxHops + 1 }, () => new Map());

  const offerQuoted = (token: string, cand: ForwardPath) => {
    const existing = bestByToken.get(token);
    if (existing && (existing.hops < cand.hops || (existing.hops === cand.hops && existing.amountOut >= cand.amountOut))) return;
    const prev = quotedPending[cand.hops]?.get(token);
    if (!prev || cand.amountOut > prev.amountOut) {
      quotedPending[cand.hops]!.set(token, cand);
    }
  };

  for (const edge of quotedAdjBest.get(weth) ?? []) {
    const hops = isPrepSeed(weth, edge.tokenOut) ? 0 : 1;
    if (hops <= maxHops) {
      offerQuoted(edge.tokenOut, {
        hops,
        amountOut: edge.amountOut,
        path: [edge],
        poolKeys: new Set([edge.poolKey]),
        tokens: new Set([weth, edge.tokenOut]),
      });
    }
  }

  const settleWave = (h: number) => {
    const newlySettled: Array<[string, ForwardPath]> = [];
    for (const [tok, fp] of quotedPending[h]!) {
      if (bestByToken.has(tok)) continue;
      bestByToken.set(tok, fp);
      newlySettled.push([tok, fp]);
    }
    return newlySettled;
  };

  const settledWave0 = settleWave(0);
  if (maxHops >= 1) {
    for (const [tok, fp] of settledWave0) {
      for (const edge of quotedAdjBest.get(tok) ?? []) {
        if (fp.tokens.has(edge.tokenOut)) continue;
        offerQuoted(edge.tokenOut, {
          hops: 1,
          amountOut: edge.amountOut,
          path: [...fp.path, edge],
          poolKeys: new Set([...fp.poolKeys, edge.poolKey]),
          tokens: new Set([...fp.tokens, edge.tokenOut]),
        });
      }
    }
  }
  for (let h = 1; h <= maxHops; h++) {
    const settled = settleWave(h);
    if (h === maxHops) break;
    for (const [tok, fp] of settled) {
      for (const edge of quotedAdjBest.get(tok) ?? []) {
        if (fp.tokens.has(edge.tokenOut)) continue;
        offerQuoted(edge.tokenOut, {
          hops: h + 1,
          amountOut: edge.amountOut,
          path: [...fp.path, edge],
          poolKeys: new Set([...fp.poolKeys, edge.poolKey]),
          tokens: new Set([...fp.tokens, edge.tokenOut]),
        });
      }
    }
  }

  // Reorder backward incoming lists by ascending shortest forward distance of tokenIn for fast termination.
  for (const list of quotedBackTop.values()) {
    list.sort((a, b) => {
      const da = bestByToken.get(a.tokenIn)?.hops ?? Infinity;
      const db = bestByToken.get(b.tokenIn)?.hops ?? Infinity;
      if (da !== db) return da - db;
      return compareOutputDesc(a.amountOut, b.amountOut);
    });
  }

  const conflictMemo = new Map<string, readonly QuotedRowInfo[] | null>();

  /** Exact meet-in-the-middle search from `tokenIn` backward to `weth`, avoiding `forbiddenPool`. */
  const findDisjointQuotedPrefix = (tokenIn: string, forbiddenPool: string): readonly QuotedRowInfo[] | null => {
    if (tokenIn === weth) return [];
    const primary = bestByToken.get(tokenIn);
    if (!primary) return null;
    if (!primary.poolKeys.has(forbiddenPool)) return primary.path;

    const memoKey = `${tokenIn}|${forbiddenPool}`;
    if (conflictMemo.has(memoKey)) return conflictMemo.get(memoKey)!;

    // Fast path for any edge whose primary path collides: check alternative same/bounded-hop simple backward paths.
    // BFS over states ordered by (totalHopsLowerBound) so shortest disjoint path wins.
    interface BackState {
      readonly node: string;
      readonly usedHops: number;
      readonly revSuffix: readonly QuotedRowInfo[];
      readonly visited: ReadonlySet<string>;
    }
    const queue: BackState[] = [{ node: tokenIn, usedHops: 0, revSuffix: [], visited: new Set([tokenIn]) }];
    const minHopsSeen = new Map<string, number>([[tokenIn, 0]]);
    let expansions = 0;
    let found: readonly QuotedRowInfo[] | null = null;

    for (let qi = 0; qi < queue.length && expansions < 512; qi++) {
      const cur = queue[qi]!;
      expansions++;
      if (cur.node !== tokenIn) {
        const fwd = bestByToken.get(cur.node);
        if (fwd && cur.usedHops + fwd.hops <= maxHops && !fwd.poolKeys.has(forbiddenPool)) {
          let vertexCollision = false;
          for (const t of fwd.tokens) {
            if (t !== cur.node && cur.visited.has(t)) {
              vertexCollision = true;
              break;
            }
          }
          if (!vertexCollision) {
            found = [...fwd.path, ...[...cur.revSuffix].reverse()];
            break;
          }
        }
      }

      const incoming = quotedBackTop.get(cur.node);
      if (!incoming) continue;
      for (const edge of incoming) {
        if (edge.poolKey === forbiddenPool) continue;
        if (edge.tokenIn === weth) {
          const hopCost = isPrepSeed(weth, edge.tokenOut) ? 0 : 1;
          if (cur.usedHops + hopCost <= maxHops) {
            found = [edge, ...[...cur.revSuffix].reverse()];
            break;
          }
          continue;
        }
        if (cur.visited.has(edge.tokenIn)) continue;
        const nextUsed = cur.usedHops + 1;
        if (nextUsed > maxHops) continue;
        const fwdHopBound = bestByToken.get(edge.tokenIn)?.hops;
        if (fwdHopBound === undefined || nextUsed + fwdHopBound > maxHops) continue;
        const priorUsed = minHopsSeen.get(edge.tokenIn);
        if (priorUsed !== undefined && priorUsed < nextUsed) continue;
        minHopsSeen.set(edge.tokenIn, nextUsed);
        queue.push({
          node: edge.tokenIn,
          usedHops: nextUsed,
          revSuffix: [...cur.revSuffix, edge],
          visited: new Set([...cur.visited, edge.tokenIn]),
        });
      }
      if (found) break;
    }

    conflictMemo.set(memoKey, found);
    return found;
  };

  const quoted: FunnelEdgeInput[] = [];
  const excluded = new Map<string, { readonly reason: GraphObjectiveExclusionReason; readonly detail?: string }>();
  const rescuableMultihopConflict = new Map<string, { readonly prefixPath: readonly QuotedRowInfo[] }>();
  const fundedTargets = new Map<string, { readonly prefixPath: readonly QuotedRowInfo[] }>();

  for (const edge of input.edges) {
    const id = edge.candidateInstanceKey;
    if (input.continuation.quotedRows.has(id)) {
      quoted.push(edge);
      continue;
    }

    const obs = input.continuation.startupObservations.get(id);
    if (obs && obs.status === "success" && isPartialFillQuote(obs.amountIn, obs.amountSpent)) {
      excluded.set(id, { reason: "partial-fill-shallow-depth", detail: "startup <99% fill guard" });
      continue;
    }

    const tokenIn = edge.tokenIn.toLowerCase();
    if (!staticDist.has(tokenIn)) {
      excluded.set(id, { reason: "topology-unreachable" });
      continue;
    }
    if (!bestByToken.has(tokenIn)) {
      excluded.set(id, { reason: "upstream-all-unquoted" });
      continue;
    }

    const poolKey = edgePoolKey(edge);
    const disjointPrefix = findDisjointQuotedPrefix(tokenIn, poolKey);
    if (!disjointPrefix) {
      excluded.set(id, { reason: "cut-pool-self-conflict" });
      continue;
    }

    const rowStatus = input.continuation.rowStatusByEdgeId.get(id);
    const isExplicitReject = input.continuation.disabledEdgeIds.has(id) || input.continuation.simRejectPools.has(id);
    if (rowStatus === "missing-valuation" && !isExplicitReject && disjointPrefix.length > 0) {
      rescuableMultihopConflict.set(id, { prefixPath: disjointPrefix });
      continue;
    }

    fundedTargets.set(id, { prefixPath: disjointPrefix });
  }

  return { quoted, excluded, rescuableMultihopConflict, fundedTargets };
}

function createSemaphore(limit: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolveWait) => waiters.push(resolveWait));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

interface AdaptiveSemaphore {
  <T>(fn: () => Promise<T>): Promise<T>;
  onThrottle(): void;
  onSuccess(): void;
  readonly currentLimit: number;
}

function createAdaptiveSemaphore(maxLimit: number, initialLimit: number, minLimit = 4): AdaptiveSemaphore {
  let limit = Math.max(minLimit, Math.min(maxLimit, initialLimit));
  let active = 0;
  let successStreak = 0;
  const waiters: Array<() => void> = [];
  const drain = () => {
    while (active < limit && waiters.length > 0) {
      const next = waiters.shift();
      if (next) next();
    }
  };
  const run = (async <T>(fn: () => Promise<T>): Promise<T> => {
    while (active >= limit) {
      await new Promise<void>((resolveWait) => waiters.push(resolveWait));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      drain();
    }
  }) as AdaptiveSemaphore;
  run.onThrottle = () => {
    successStreak = 0;
    limit = Math.max(minLimit, Math.floor(limit / 2));
  };
  run.onSuccess = () => {
    if (limit >= maxLimit) return;
    successStreak++;
    if (successStreak >= 12) {
      successStreak = 0;
      limit = Math.min(maxLimit, limit + 1);
      drain();
    }
  };
  Object.defineProperty(run, "currentLimit", {
    get: () => limit,
  });
  return run;
}

export function isTransientRpcFailure(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { statusCode?: unknown; status?: unknown; code?: unknown; message?: unknown };
  if (isRpcQuotaExhaustedError(err)) return false;
  if (isRpcThrottleError(err)) return true;
  const sc = Number(rec.statusCode ?? rec.status ?? 0);
  if (sc === 429 || sc >= 500) return true;
  const msg = String(rec.message ?? "").toLowerCase();
  return (
    msg.includes("429") ||
    msg.includes("compute units") ||
    msg.includes("rate limit") ||
    msg.includes("too many requests") ||
    msg.includes("etimedout") ||
    msg.includes("econnreset") ||
    msg.includes("socket hang up") ||
    msg.includes("timeout") ||
    msg.includes("final simulation transport failed") ||
    msg.includes("final simulation response contained invalid json") ||
    msg.includes("invalid final simulation json-rpc envelope") ||
    msg.includes("final simulation deadline aborted") ||
    msg.includes("fetch failed") ||
    msg.includes("econnrefused") ||
    msg.includes("epipe") ||
    msg.includes("enotfound") ||
    msg.includes("eai_again") ||
    msg.includes("bad gateway") ||
    msg.includes("service unavailable") ||
    msg.includes("gateway timeout") ||
    msg.includes("connection reset") ||
    msg.includes("socket closed")
  );
}

async function withGentleRetry<T>(
  fn: () => Promise<T>,
  hooks?: { readonly onThrottle?: () => void; readonly onSuccess?: () => void },
): Promise<T> {
  const delays = [500, 1200, 2500, 5000, 9000, 15000];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const res = await fn();
      hooks?.onSuccess?.();
      return res;
    } catch (err) {
      lastErr = err;
      if (isRpcThrottleError(err) || Number((err as { statusCode?: unknown; status?: unknown })?.statusCode ?? (err as { status?: unknown })?.status ?? 0) === 429) {
        hooks?.onThrottle?.();
      }
      if (attempt === delays.length || !isTransientRpcFailure(err)) throw err;
      const jitter = Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, delays[attempt]! + jitter));
    }
  }
  throw lastErr;
}

/** Decode 4-byte error / Error(string) / Panic(uint256) concisely for diagnostics. */
export function decodeRevertSummary(rawHex: string | undefined): { readonly label: string; readonly isZeroOutputGuard: boolean } {
  if (!rawHex || rawHex === "0x") {
    return { label: "empty-revert(0x)", isZeroOutputGuard: false };
  }
  const lower = rawHex.toLowerCase();
  if (lower.startsWith("0x4e487b71") && lower.length >= 74) {
    const code = BigInt("0x" + lower.slice(10, 74));
    const codeHex = `0x${code.toString(16)}`;
    return {
      label: `Panic(${codeHex})`,
      isZeroOutputGuard: code === 0x11n,
    };
  }
  if (lower.startsWith("0x08c379a0") && lower.length >= 138) {
    try {
      const [msg] = ABI.decode(["string"], "0x" + lower.slice(10)) as unknown as [string];
      const zeroGuard = msg === "runtime amount mismatch" || msg === "runtime return floor";
      return { label: `Error(${msg})`, isZeroOutputGuard: zeroGuard };
    } catch {
      return { label: "Error(undecoded)", isZeroOutputGuard: false };
    }
  }
  return { label: `selector(${lower.slice(0, 10)})`, isZeroOutputGuard: false };
}

/** Relax BotVM opcode 11 (`returnedFloor`) minimum > 0n to 0n inside a single program
 * for zero-output vs external-revert separation. Reuses the exact opcode sizing table
 * from `withRuntimeHopContext` (`runtime-amount-program.ts`). */
export function relaxReturnedFloorToZero(programHex: string): string | null {
  const bytes = getBytes(programHex);
  if (bytes.length < 2 || bytes.length > 65536 || bytes[0] !== 1) return null;
  const out = Uint8Array.from(bytes);
  const u24 = (at: number) => bytes[at]! * 65536 + bytes[at + 1]! * 256 + bytes[at + 2]!;
  const fixed: Record<number, number> = { 0: 34, 2: 5, 3: 3, 4: 74, 5: 2, 6: 5, 7: 5, 9: 34, 11: 37 };
  let cursor = 1;
  let modified = false;
  let count = 0;
  while (cursor < bytes.length) {
    if (++count > 128) return null;
    const op = bytes[cursor]!;
    let size = fixed[op];
    if (op === 11) {
      if (cursor + 37 > bytes.length) return null;
      let nonzero = false;
      for (let i = cursor + 5; i < cursor + 37; i++) {
        if (out[i] !== 0) nonzero = true;
        out[i] = 0;
      }
      if (nonzero) modified = true;
    } else if (op === 1) {
      if (cursor + 30 > bytes.length) return null;
      const mode = bytes[cursor + 21]!;
      if (mode > 2) return null;
      const sizeAt = cursor + 30 + (mode === 2 ? 3 : 0) + bytes[cursor + 29]! * 4;
      if (sizeAt + 3 > bytes.length) return null;
      size = sizeAt + 3 + u24(sizeAt) - cursor;
    } else if (op === 10) {
      if (cursor + 24 > bytes.length) return null;
      size = 24 + u24(cursor + 21);
    } else if (op === 8) {
      if (cursor + 7 > bytes.length) return null;
      size = 7 + u24(cursor + 4);
      const childStart = cursor + 7;
      const childRelaxed = relaxReturnedFloorToZero(hexlify(bytes.slice(childStart, childStart + u24(cursor + 4))));
      if (childRelaxed !== null) {
        out.set(getBytes(childRelaxed), childStart);
        modified = true;
      }
    }
    if (size === undefined || cursor + size > bytes.length) return null;
    cursor += size;
  }
  return modified ? hexlify(out) : null;
}

/** Pure outcome classifier for BatchProbe multi-scale results on one edge's variants. */
export function classifyBatchProbeResults(input: {
  readonly selectorQuotedCount: number;
  readonly targetHop: number;
  readonly variantOutcomes: readonly {
    readonly scale: "micro" | "dust" | "std";
    readonly result: StartupPrefixExecutionResult;
  }[];
}): {
  readonly resolved: OnChainProbeOutcome | null;
  readonly hitGasCap: boolean;
} {
  let anyMicroSuccessPositive = false;
  let anyMicroSuccessZeroOut = false;
  let anyZeroOutputGuard = false;
  let anyStdPositiveFull = false;
  let anyStdPartialFill = false;
  let anyStdFailed = false;
  let hitGasCap = false;
  let firstExternalRevert: string | undefined;

  for (const { scale, result } of input.variantOutcomes) {
    if (result.kind === "success") {
      const targetReceipt = result.receipts[input.targetHop + 1];
      if (!targetReceipt) continue;
      if (targetReceipt.amountOut > 0n) {
        if (scale === "std") {
          if (isPartialFillQuote(targetReceipt.amountIn, targetReceipt.amountSpent)) anyStdPartialFill = true;
          else anyStdPositiveFull = true;
        } else {
          anyMicroSuccessPositive = true;
        }
      } else if (targetReceipt.amountIn > 0n) {
        anyMicroSuccessZeroOut = true;
      }
    } else {
      if (scale === "std") {
        anyStdFailed = true;
        continue;
      }
      if (result.gasUsed >= 3_200_000n && result.failure === undefined) {
        hitGasCap = true;
      }
      if (result.failure !== undefined && result.failure.hop < input.targetHop) {
        firstExternalRevert ??= `prefix-hop-reverted(hop=${result.failure.hop})`;
        continue;
      }
      if (input.selectorQuotedCount > 0) {
        if (result.failure === undefined) {
          const summary = decodeRevertSummary(result.returnData);
          if (summary.isZeroOutputGuard) {
            anyZeroOutputGuard = true;
            continue;
          }
          firstExternalRevert ??= `unattributed(${summary.label})`;
          continue;
        }
        if (result.failure.hop === input.targetHop) {
          const summary = decodeRevertSummary(result.failure.reason);
          if (summary.isZeroOutputGuard) {
            anyZeroOutputGuard = true;
            continue;
          }
          firstExternalRevert ??= summary.label;
          continue;
        }
      } else {
        const raw = result.failure?.hop === input.targetHop ? result.failure.reason : result.returnData;
        firstExternalRevert ??= decodeRevertSummary(raw).label;
      }
    }
  }

  if (anyStdPositiveFull) {
    return {
      resolved: { kind: "gap", category: "transient-recovered", detail: "succeeded at standard notional" },
      hitGasCap: false,
    };
  }
  if (anyStdPartialFill) {
    return {
      resolved: { kind: "exclude", reason: "partial-fill-shallow-depth", detail: "standard notional <99% fill" },
      hitGasCap: false,
    };
  }
  if (anyMicroSuccessPositive && anyStdFailed) {
    return {
      resolved: { kind: "exclude", reason: "shallow-pool-depth", detail: "micro ok, standard revert" },
      hitGasCap: false,
    };
  }
  if (anyMicroSuccessPositive) {
    return {
      resolved: { kind: "exclude", reason: "shallow-pool-depth", detail: "micro notional positive output" },
      hitGasCap: false,
    };
  }
  if (anyMicroSuccessZeroOut || anyZeroOutputGuard) {
    return {
      resolved: {
        kind: "exclude",
        reason: "zero-executable-output",
        detail: anyMicroSuccessZeroOut ? "clean call with 0 amountOut" : "BotVM zero-output guard after external call",
      },
      hitGasCap: false,
    };
  }
  return {
    resolved: firstExternalRevert
      ? { kind: "gap", category: "external-call-revert", revertSummary: firstExternalRevert, detail: firstExternalRevert }
      : { kind: "gap", category: "external-call-revert", revertSummary: "unattributed-revert", detail: "unattributed-revert" },
    hitGasCap,
  };
}

export function normalizeIntakeReason(reason: string): string {
  if (reason.includes("full pool id commitment mismatch")) return "full pool id commitment mismatch";
  if (reason.includes("identity did not return")) return "identity did not return";
  if (reason.includes("selector is disabled")) return "selector disabled or no execution capability";
  const cleaned = reason.replace(/parameters:[0-9a-f]{64}:\s*(?:Error:\s*)?/gi, "").trim();
  const first = cleaned.split(";")[0]?.trim() || cleaned;
  return first.slice(0, 120);
}

/**
 * Protocol-neutral live RPC verifier for Rulers 2 & 3 across stages:
 * - Stage A: Bulk standalone ERC-20 `balanceOf(pool)` / native `getBalance` (`zero-pool-token-holding`)
 * - Stage B: Memoized route materialization (`prepareSqlSourceStartupInputs` + `startupPriceSessions`)
 * - Stage C: Multi-scale `BatchProbe` micro-notional & zero-output guard (`shallow-pool-depth` / `zero-executable-output` / `transient-recovered`)
 * - Stage D: 30M-gas `eth_call` confirmation for child-cap `BatchProbe` reverts (`gasUsed >= 3.2M`)
 * - Stage E: Universal `ERC-20.transfer` inbound/outbound test on remaining reverts (`token-transfer-frozen-or-taxed`)
 */
export async function createRpcOnChainClassifier(config: {
  readonly rpcUrl: string;
  readonly source: CanonicalSource;
  readonly referenceWethInput: bigint;
  readonly entryTokens: ReadonlySet<string>;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly allEdges: readonly SqlPriceEdge[];
  readonly quotedEdgeIds?: ReadonlySet<string>;
  readonly upstreamWitnesses?: ReadonlyMap<string, FunnelWitnessInfo>;
  readonly getUpstreamWitnesses?: () => Promise<ReadonlyMap<string, FunnelWitnessInfo>>;
  readonly runHistoricalBackrun?: HistoricalBackrunProbeFn;
  readonly fundingAssets: any;
  readonly fundingTableSha256: string;
  readonly witnessSourceStore?: WitnessSourceStore;
  readonly openStageBProbeSession?: (
    source: CanonicalSource,
    control?: { readonly signal?: AbortSignal; readonly deadlineAtMs?: number },
  ) => Promise<import("./runtime/live-blockscan-runtime.js").StageBProbeSession>;
  readonly rpcConcurrency?: number;
  readonly simConcurrency?: number;
  readonly stageFConcurrency?: number;
  readonly progress?: (msg: string) => void;
}): Promise<{ classifier: OnChainClassifier; destroy: () => void }> {
  const envRpcConc = Number(process.env.MEV_ACCEPTANCE_FUNNEL_RPC_CONCURRENCY ?? "");
  const envSimConc = Number(process.env.MEV_ACCEPTANCE_FUNNEL_SIM_CONCURRENCY ?? "");
  const envStageFConc = Number(process.env.MEV_ACCEPTANCE_FUNNEL_STAGE_F_CONCURRENCY ?? "");
  const rpcLimit = Math.max(
    1,
    Math.min(36, config.rpcConcurrency ?? (Number.isInteger(envRpcConc) && envRpcConc >= 1 ? envRpcConc : 28)),
  );
  const simLimit = Math.max(
    1,
    Math.min(32, config.simConcurrency ?? (Number.isInteger(envSimConc) && envSimConc >= 1 ? envSimConc : 20)),
  );
  const stageFLimit = Math.max(
    1,
    Math.min(32, config.stageFConcurrency ?? (Number.isInteger(envStageFConc) && envStageFConc >= 1 ? envStageFConc : 24)),
  );
  const rpcSem = createAdaptiveSemaphore(rpcLimit, rpcLimit, Math.min(6, rpcLimit));
  const simSem = createAdaptiveSemaphore(simLimit, simLimit, Math.min(4, simLimit));
  const sharedFundingCache = createNodeFundingCache({ reuseBindingsAcrossBlocks: true });
  let memoizedWitnesses: ReadonlyMap<string, FunnelWitnessInfo> | undefined = config.upstreamWitnesses;
  let witnessLoadPromise: Promise<ReadonlyMap<string, FunnelWitnessInfo> | undefined> | undefined;
  const ensureUpstreamWitnesses = async (): Promise<ReadonlyMap<string, FunnelWitnessInfo> | undefined> => {
    if (memoizedWitnesses !== undefined) return memoizedWitnesses;
    if (!config.getUpstreamWitnesses) return undefined;
    if (!witnessLoadPromise) {
      witnessLoadPromise = config.getUpstreamWitnesses().then((m) => {
        memoizedWitnesses = m;
        return m;
      });
    }
    return witnessLoadPromise;
  };

  const provider = new JsonRpcProvider(config.rpcUrl, 1, { staticNetwork: true });
  const codeMemo = new Map<string, Promise<string>>();
  const callMemo = new Map<string, Promise<string>>();
  const storageMemo = new Map<string, Promise<string>>();

  const readCode = (addr: string): Promise<string> => {
    const k = addr.toLowerCase();
    let p = codeMemo.get(k);
    if (!p) {
      p = rpcSem(() => withGentleRetry(() => provider.getCode(k, config.source.number), rpcSem));
      codeMemo.set(k, p);
    }
    return p;
  };
  const readCall = (to: string, data: string): Promise<string> => {
    const k = `${to.toLowerCase()}:${data.toLowerCase()}`;
    let p = callMemo.get(k);
    if (!p) {
      p = rpcSem(() => withGentleRetry(() => provider.call({ to, data, blockTag: config.source.number }), rpcSem));
      callMemo.set(k, p);
    }
    return p;
  };
  const readStorage = (addr: string, slot: string): Promise<string> => {
    const k = `${addr.toLowerCase()}:${slot.toLowerCase()}`;
    let p = storageMemo.get(k);
    if (!p) {
      p = rpcSem(() => withGentleRetry(() => provider.getStorage(addr, slot, config.source.number), rpcSem));
      storageMemo.set(k, p);
    }
    return p;
  };

  const { readBlockScanObservedHeader } = await import("./blockscan-observed-header.js");
  const { openStandaloneStageBProbeSession } = await import("./runtime/live-blockscan-runtime.js");
  const { sqlSelectorModules } = await import("./sql-edge-live-producer.js");
  const { compileSqlTrialLegs } = await import("./venues/selector-native-sql-trial.js");
  const { selectExecutionPrograms } = await import("./venues/selector-program-role.js");
  const { defaultProgramBindingStore } = await import("./venues/selector-program-bindings.js");

  const header: BlockScanObservedHeader = await rpcSem(() =>
    withGentleRetry(() =>
      readBlockScanObservedHeader(config.rpcUrl, 1n, config.source.number, {
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 25_000,
      }),
    ),
  );
  const executorRuntimeCode = loadBotVmRuntimeCode(config.transactionOrigin);
  const sim = new EthSimulateV1Simulator(
    config.rpcUrl,
    config.executor,
    config.transactionOrigin,
    executorRuntimeCode,
    false,
  );
  const fullEdgeById = new Map(config.allEdges.map((e) => [e.candidateInstanceKey, e]));

  const nextBlockOverrides = () => ({
    number: `0x${(config.source.number + 1).toString(16)}`,
    time: `0x${(header.timestamp + 12).toString(16)}`,
    gasLimit: `0x${header.gasLimit.toString(16)}`,
    baseFeePerGas: `0x${(header.baseFeePerGas! > 0n ? header.baseFeePerGas! : 1_000_000_000n).toString(16)}`,
  });

  async function simRawCalls(
    calls: readonly Record<string, unknown>[],
    stateOverrides?: Record<string, unknown>,
  ): Promise<Array<{ status: string; returnData: string }>> {
    return simSem(() =>
      withGentleRetry(async () => {
        const resp = await postJsonRpc(
          config.rpcUrl,
          {
            jsonrpc: "2.0",
            id: 1,
            method: "eth_simulateV1",
            params: [
              {
                blockStateCalls: [
                  {
                    blockOverrides: nextBlockOverrides(),
                    ...(stateOverrides ? { stateOverrides } : {}),
                    calls,
                  },
                ],
                validation: false,
                traceTransfers: false,
                returnFullTransactions: false,
              },
              { blockHash: config.source.hash, requireCanonical: true },
            ],
          },
          AbortSignal.timeout(30_000),
        );
        const body = resp.body as any;
        if (resp.statusCode === 429 || resp.statusCode >= 500 || isRpcThrottleError(body?.error)) {
          throw Object.assign(new Error(`HTTP ${resp.statusCode}`), { statusCode: resp.statusCode });
        }
        if (resp.statusCode < 200 || resp.statusCode >= 300 || body?.error) {
          throw new Error(`eth_simulateV1 failed: ${resp.statusCode}`);
        }
        return (body.result?.[0]?.calls ?? []) as Array<{ status: string; returnData: string }>;
      }, simSem),
    );
  }

  /** Batch read standard `ERC-20.balanceOf(account)` / native balance for `(account, token)` pairs. */
  async function batchReadBalances(pairs: readonly { account: string; token: string }[]): Promise<Map<string, bigint | null>> {
    const out = new Map<string, bigint | null>();
    const unique: { key: string; account: string; token: string }[] = [];
    for (const p of pairs) {
      const a = p.account.toLowerCase();
      const t = p.token.toLowerCase();
      const k = `${t}:${a}`;
      if (!out.has(k)) {
        out.set(k, null);
        unique.push({ key: k, account: a, token: t });
      }
    }
    const nativePairs = unique.filter((u) => u.token === ZERO_ADDRESS);
    const ercPairs = unique.filter((u) => u.token !== ZERO_ADDRESS);

    await Promise.all(
      nativePairs.map(async (u) => {
        try {
          const bal = await rpcSem(() => withGentleRetry(() => provider.getBalance(u.account, config.source.number)));
          out.set(u.key, bal);
        } catch {
          out.set(u.key, null);
        }
      }),
    );

    const chunkSize = 75;
    const ercChunks: Array<typeof ercPairs> = [];
    for (let i = 0; i < ercPairs.length; i += chunkSize) {
      ercChunks.push(ercPairs.slice(i, i + chunkSize));
    }
    const chunkResults = await Promise.all(
      ercChunks.map(async (slice) => {
        const calls = slice.map((u) => ({
          from: ZERO_ADDRESS,
          to: u.token,
          data: ERC20_IFACE.encodeFunctionData("balanceOf", [u.account]),
          gas: "0x30d40",
          gasPrice: "0x0",
        }));
        const res = await simRawCalls(calls);
        return { slice, res };
      }),
    );
    for (const { slice, res } of chunkResults) {
      for (let j = 0; j < slice.length; j++) {
        const r = res[j];
        if (r?.status === "0x1" && typeof r.returnData === "string" && /^0x[0-9a-fA-F]{64}$/.test(r.returnData)) {
          out.set(slice[j]!.key, BigInt(r.returnData));
        }
      }
    }
    return out;
  }

  const classifier: OnChainClassifier = {
    async classifyTargets(targets) {
      const outcomes = new Map<string, OnChainProbeOutcome>();
      if (targets.length === 0) return outcomes;

      // Stage A: Pool `tokenOut` zero holding & empty-code pre-screen.
      const standaloneBalancePairs: { account: string; token: string }[] = [];
      const uniqueTargetPools = new Set<string>();
      for (const req of targets) {
        const e = req.edge;
        uniqueTargetPools.add(e.poolAddress.toLowerCase());
        if (e.tokenOut.toLowerCase() !== e.poolAddress.toLowerCase()) {
          standaloneBalancePairs.push({ account: e.poolAddress, token: e.tokenOut });
        }
      }
      config.progress?.(`Stage A: checking ${standaloneBalancePairs.length} pool tokenOut balances & ${uniqueTargetPools.size} pool codes...`);
      const [poolBalances, poolCodeEntries] = await Promise.all([
        batchReadBalances(standaloneBalancePairs),
        Promise.all(
          [...uniqueTargetPools].map(async (addr) => {
            try {
              const code = await readCode(addr);
              return [addr, code] as const;
            } catch {
              return [addr, null] as const;
            }
          }),
        ),
      ]);
      const poolCodeByAddr = new Map<string, string | null>(poolCodeEntries);
      const remainingTargets: OnChainTargetRequest[] = [];
      for (const req of targets) {
        const e = req.edge;
        const poolLower = e.poolAddress.toLowerCase();
        const code = poolCodeByAddr.get(poolLower);
        if (code === "0x") {
          outcomes.set(e.candidateInstanceKey, {
            kind: "exclude",
            reason: "pool-inactive-at-anchor",
            detail: "target contract has empty code at anchor",
          });
          continue;
        }
        if (e.tokenOut.toLowerCase() !== poolLower) {
          const bal = poolBalances.get(`${e.tokenOut.toLowerCase()}:${poolLower}`);
          if (bal === 0n) {
            outcomes.set(e.candidateInstanceKey, {
              kind: "exclude",
              reason: "zero-pool-token-holding",
              detail: e.poolId === null ? "standalone pool tokenOut balanceOf == 0" : "singleton custodian tokenOut balanceOf == 0",
            });
            continue;
          }
        }
        remainingTargets.push(req);
      }
      config.progress?.(`Stage A excluded ${targets.length - remainingTargets.length}; Stage B materializing ${remainingTargets.length} targets...`);
      if (remainingTargets.length === 0) return outcomes;

      // Stage B: Memoized materialization for targets + required quoted prefix edges.
      const neededIds = new Set<string>();
      for (const req of remainingTargets) {
        neededIds.add(req.edge.candidateInstanceKey);
        for (const p of req.prefixPath) neededIds.add(p.edgeId);
      }
      const edgesForMaterialization: SqlPriceEdge[] = [];
      for (const id of neededIds) {
        const e = fullEdgeById.get(id);
        if (e) edgesForMaterialization.push(e);
      }
      if (edgesForMaterialization.length === 0) return outcomes;

      const execId = {
        executor: getAddress(config.executor).toLowerCase(),
        transactionOrigin: getAddress(config.transactionOrigin).toLowerCase(),
      };
      const authSignal = new AbortController().signal;
      const matSession = config.openStageBProbeSession
        ? await config.openStageBProbeSession(config.source, {
            signal: authSignal,
            deadlineAtMs: Date.now() + 10 * 60_000,
          })
        : await openStandaloneStageBProbeSession({
            edges: edgesForMaterialization,
            fundingAssets: config.fundingAssets,
            fundingTableSha256: config.fundingTableSha256,
            source: config.source,
            rpcUrl: config.rpcUrl,
            executor: execId.executor,
            transactionOrigin: execId.transactionOrigin,
            rpcConcurrency: rpcLimit,
            signal: authSignal,
            admitCandidateSelectors: true,
            providerRead: {
              getCode: readCode,
              getStorage: readStorage,
              call: (tx) => readCall(tx.to, tx.data),
            },
          });
      const { strictQuotes, sessions } = matSession;
      const unavailReasons = new Map<string, string>();
      for (const u of matSession.unavailable) unavailReasons.set(u.sqlEdgeKey, normalizeIntakeReason(u.reason));

      const graphById = new Map<string, (typeof matSession.graph)[number]>();
      for (const g of matSession.graph) {
        if (g.canonicalEdgeId && neededIds.has(String(g.canonicalEdgeId))) {
          graphById.set(String(g.canonicalEdgeId), g);
        }
      }
      const allGraphIds = [...graphById.keys()];
      try {
        for (let i = 0; i < allGraphIds.length; i += 5000) {
          const end = Math.min(allGraphIds.length, i + 5000);
          config.progress?.(`Stage B: preparing lazy-direct authority batch ${i}..${end} of ${allGraphIds.length}...`);
          await sessions.prepareQuote(new Set(allGraphIds.slice(i, end)));
        }

        // Classify unquoted credit targets while creditSimulator & exactBackend are still open.
        const creditTargets = remainingTargets.filter(
          (req) => graphById.get(req.edge.candidateInstanceKey)?.edgeKind === "credit",
        );
        if (creditTargets.length > 0) {
          config.progress?.(`Stage B/C: probing ${creditTargets.length} unquoted credit target(s)...`);
          await Promise.all(
            creditTargets.map((req) =>
              rpcSem(async () => {
                const id = req.edge.candidateInstanceKey;
                const gEdge = graphById.get(id)!;
                const qs = strictQuotes.sessionFor(gEdge);
                const vars = qs.executionVariantIds(gEdge);
                if (vars.length === 0) {
                  if (req.selectorQuotedCount > 0) {
                    outcomes.set(id, {
                      kind: "exclude",
                      reason: "pool-inactive-at-anchor",
                      detail: unavailReasons.get(id) ?? "credit reserve/oracle/borrow-cap inactive at anchor",
                    });
                  }
                  return;
                }
                const lastPrefixOut = req.prefixPath.length > 0 ? req.prefixPath[req.prefixPath.length - 1]!.amountOut : 0n;
                const baseAmt = lastPrefixOut > 0n ? lastPrefixOut : config.referenceWethInput;
                const creditDebtBps = qs.creditDebtBpsCandidates({ edges: [gEdge] }).find((b) => b > 0n);
                if (creditDebtBps === undefined || creditDebtBps <= 0n) return;
                const probeAmts = [baseAmt / 100n, baseAmt / 10_000n, baseAmt * 100n].filter(
                  (a, idx, arr) => a > 0n && a !== baseAmt && arr.indexOf(a) === idx,
                );
                for (const probeAmt of probeAmts) {
                  let classified = false;
                  for (const variantId of vars) {
                    try {
                      const q = await qs.issueExact({
                        edge: gEdge,
                        amountIn: probeAmt,
                        source: config.source,
                        variantId,
                        creditDebtBps,
                        executor: execId.executor,
                        runtimeEvidence: [],
                        control: { signal: authSignal, deadlineAtMs: Date.now() + 30_000 },
                      });
                      if (q.amountOut > 0n) {
                        outcomes.set(id, {
                          kind: "exclude",
                          reason: probeAmt < baseAmt ? "shallow-pool-depth" : "above-reference-notional-floor",
                          detail:
                            probeAmt < baseAmt
                              ? `credit down-scale quote ok (amt=${probeAmt})`
                              : `credit up-scale quote ok (amt=${probeAmt})`,
                        });
                      } else {
                        outcomes.set(id, {
                          kind: "exclude",
                          reason: "zero-executable-output",
                          detail: "credit quote returned 0 output",
                        });
                      }
                      classified = true;
                      break;
                    } catch {
                      // Try next variant or scaled notional
                    }
                  }
                  if (classified) break;
                }
              }),
            ),
          );
        }
      } finally {
        await matSession.close();
      }

      /** Resolve valid session variant order, dropping stale preferred IDs after program edits. */
      const selectVariants = (
        declared: readonly (string | undefined)[] | undefined,
        preferred?: string,
      ) => selectSessionVariantOrder(declared, preferred);

      const { sqlExecutionDefinitionForModule } = await import("./venues/selector-native-credit-definition.js");
      const fallbackCompileTrialPrograms = (
        edgeId: string,
        preferredVariantId?: string,
      ): { readonly tokenIn: string; readonly tokenOut: string; readonly programs: readonly string[] } | null => {
        const fullEdge = fullEdgeById.get(edgeId);
        if (!fullEdge) return null;
        const m = sqlSelectorModules.get(fullEdge.selector);
        if (!m) return null;
        if (
          m.definition.domain === "funding" ||
          m.definition.domain === "claim" ||
          (m.definition.domain !== "credit" &&
            (!m.definition.directState || (m.definition.domain !== "swap" && m.definition.domain !== "protocol")))
        ) {
          return null;
        }
        const def = sqlExecutionDefinitionForModule(m.definition);
        const execEntries = selectExecutionPrograms(def);
        const prefHash = extractVariantProgramHash(preferredVariantId);
        const prefProgramKey = prefHash
          ? execEntries.find((e) => e.programKey === `parameters:${prefHash}` || e.programKey === prefHash)?.programKey
          : undefined;
        const boundKey =
          prefProgramKey ??
          (execEntries.length > 1 ? defaultProgramBindingStore.getValidProgramKey(def, edgeId) : execEntries[0]?.programKey);
        try {
          const res = compileSqlTrialLegs({
            definition: def,
            edge: fullEdge,
            source: config.source,
            executor: execId.executor,
            transactionOrigin: execId.transactionOrigin,
            ...(boundKey ? { programKey: boundKey } : {}),
          });
          if (!res.complete || res.legs.length === 0) return null;
          return {
            tokenIn: res.legs[0]!.tokenIn,
            tokenOut: res.legs[0]!.tokenOut,
            programs: res.legs.map((l) => l.leg.program),
          };
        } catch {
          return null;
        }
      };

      const compilePrefixLegs = (prefixPath: readonly QuotedRowInfo[]): StartupPrefixLeg[] | null => {
        const legs: StartupPrefixLeg[] = [];
        for (const step of prefixPath) {
          const gEdge = graphById.get(step.edgeId);
          let resolvedLeg: StartupPrefixLeg | null = null;
          if (gEdge) {
            const sess = sessions.sessionFor(gEdge);
            const vIds = selectVariants(sess.executionVariantIds?.(gEdge), step.variantId);
            for (const vId of vIds) {
              try {
                const leg = sess.buildRuntimeAmountLeg({ edge: gEdge, executor: execId.executor, runtimeEvidence: [], variantId: vId });
                if (leg) {
                  resolvedLeg = { tokenIn: gEdge.tokenIn, tokenOut: gEdge.tokenOut, program: leg.program };
                  break;
                }
              } catch {
                // try next or fallback below
              }
            }
          }
          if (!resolvedLeg) {
            const fb = fallbackCompileTrialPrograms(step.edgeId, step.variantId);
            if (fb && fb.programs.length > 0) {
              resolvedLeg = { tokenIn: fb.tokenIn, tokenOut: fb.tokenOut, program: fb.programs[0]! };
            }
          }
          if (!resolvedLeg) return null;
          legs.push(resolvedLeg);
        }
        return legs;
      };

      const prefixLegMemo = new Map<string, StartupPrefixLeg[] | null>();
      interface PreparedTargetWork {
        readonly req: OnChainTargetRequest;
        readonly gEdge: (typeof matSession.graph)[number];
        readonly prefixLegs: readonly StartupPrefixLeg[];
        readonly hasPrepSeed: boolean;
        readonly targetPrograms: readonly string[];
      }
      const preparedWork: PreparedTargetWork[] = [];
      const intakeStageFCandidates: OnChainTargetRequest[] = [];

      for (const req of remainingTargets) {
        const id = req.edge.candidateInstanceKey;
        if (outcomes.get(id)?.kind === "exclude") continue;
        let gEdge = graphById.get(id);
        let targetPrograms: string[] = [];
        if (gEdge) {
          const sess = sessions.sessionFor(gEdge);
          const vIds = selectVariants(sess.executionVariantIds?.(gEdge));
          for (const vId of vIds) {
            try {
              const leg = sess.buildRuntimeAmountLeg({ edge: gEdge, executor: execId.executor, runtimeEvidence: [], variantId: vId });
              if (leg) targetPrograms.push(leg.program);
            } catch {
              // Skip unowned or superseded variant cleanly.
            }
          }
        }
        if (targetPrograms.length === 0) {
          const fb = fallbackCompileTrialPrograms(id);
          if (fb && fb.programs.length > 0) {
            targetPrograms = [...fb.programs];
            gEdge ??= {
              canonicalEdgeId: id,
              tokenIn: fb.tokenIn,
              tokenOut: fb.tokenOut,
            } as unknown as (typeof matSession.graph)[number];
          }
        }
        if (!gEdge || targetPrograms.length === 0) {
          outcomes.set(id, {
            kind: "gap",
            category: "intake-unavailable",
            detail: unavailReasons.get(id) ?? (!gEdge ? "unmaterialized" : "no-target-runtime-leg"),
          });
          if (req.selectorQuotedCount > 0) {
            intakeStageFCandidates.push(req);
          }
          continue;
        }
        const prefixKey = req.prefixPath.map((p) => `${p.edgeId}:${p.variantId ?? ""}`).join("|");
        let pLegs = prefixLegMemo.get(prefixKey);
        if (pLegs === undefined) {
          pLegs = compilePrefixLegs(req.prefixPath);
          prefixLegMemo.set(prefixKey, pLegs);
        }
        if (!pLegs) {
          outcomes.set(id, {
            kind: "gap",
            category: "intake-unavailable",
            detail: "prefix-leg-unmaterialized",
          });
          if (req.selectorQuotedCount > 0) {
            intakeStageFCandidates.push(req);
          }
          continue;
        }
        const expectedFirstTokenIn = pLegs.length > 0 ? pLegs[0]!.tokenIn.toLowerCase() : gEdge.tokenIn.toLowerCase();
        if (expectedFirstTokenIn !== WETH_ADDRESS) {
          outcomes.set(id, {
            kind: "gap",
            category: "intake-unavailable",
            detail: "non-weth-root-prefix",
          });
          if (req.selectorQuotedCount > 0) {
            intakeStageFCandidates.push(req);
          }
          continue;
        }
        const hasPrepSeed = hasPreparatoryFlashSeed(req.prefixPath, WETH_ADDRESS, config.entryTokens);
        preparedWork.push({ req, gEdge, prefixLegs: pLegs, hasPrepSeed, targetPrograms });
      }

      const runBatchedInputs = async (
        items: readonly StartupPrefixInput[],
        label = "BatchProbe",
      ): Promise<StartupPrefixExecutionResult[]> => {
        const allResults: StartupPrefixExecutionResult[] = new Array(items.length);
        const chunkSize = 80;
        const tasks: Array<() => Promise<void>> = [];
        let settledCount = 0;
        const totalBatches = Math.ceil(items.length / chunkSize);
        for (let start = 0; start < items.length; start += chunkSize) {
          const end = Math.min(items.length, start + chunkSize);
          tasks.push(async () => {
            const slice = items.slice(start, end);
            const res = await simSem(() =>
              withGentleRetry(() =>
                sim.simulateStartupPrefixBatch(
                  slice,
                  { source: config.source, header },
                  { signal: new AbortController().signal, deadlineAtMs: Date.now() + 90_000 },
                ),
                simSem,
              ),
            );
            for (let j = 0; j < res.length; j++) allResults[start + j] = res[j]!;
            settledCount++;
            if (settledCount % 25 === 0 || settledCount === totalBatches) {
              config.progress?.(`${label}: ${settledCount}/${totalBatches} batches done`);
            }
          });
        }
        await Promise.all(tasks.map((t) => t()));
        return allResults;
      };

      const makeInput = (work: PreparedTargetWork, program: string, amount: bigint): StartupPrefixInput => ({
        amount,
        maxInputPathHops: Math.max(LIVE_SQL_MAX_INPUT_PATH_HOPS, work.prefixLegs.length),
        ...(work.hasPrepSeed ? { preparatorySeedLeg: true } : {}),
        legs: [
          ...work.prefixLegs,
          { tokenIn: work.gEdge.tokenIn, tokenOut: work.gEdge.tokenOut, program },
        ],
      });

      const tryValidInput = (work: PreparedTargetWork, program: string, amount: bigint): StartupPrefixInput | null => {
        const inp = makeInput(work, program, amount);
        try {
          compileStartupPrefix(inp, execId.executor);
          return inp;
        } catch {
          return null;
        }
      };

      // Layer 2 (Stage C): Logarithmic binary-search down-scaling [p_min, p_0) with immediate early exit.
      const stepSchedules = preparedWork.map((work) =>
        computeLogBinarySearchSteps(
          config.referenceWethInput,
          work.prefixLegs.length === 0 ? MICRO_DIRECT_WETH_INPUT : MICRO_MULTIHOP_MIN_WETH_INPUT,
        ),
      );
      config.progress?.(`Stage C Round 1 (log midpoint): BatchProbe on ${preparedWork.length} targets...`);
      const c1Inputs: StartupPrefixInput[] = [];
      const c1Owners: Array<{ workIdx: number }> = [];
      const prefixCompileRejected = new Set<number>();
      for (let wi = 0; wi < preparedWork.length; wi++) {
        const work = preparedWork[wi]!;
        const amt = stepSchedules[wi]!.round1;
        let pushedAny = false;
        for (const prog of work.targetPrograms) {
          const inp = tryValidInput(work, prog, amt);
          if (inp) {
            c1Inputs.push(inp);
            c1Owners.push({ workIdx: wi });
            pushedAny = true;
          }
        }
        if (!pushedAny) {
          prefixCompileRejected.add(wi);
          outcomes.set(work.req.edge.candidateInstanceKey, {
            kind: "gap",
            category: "intake-unavailable",
            detail: "prefix-continuity-mismatch",
          });
        }
      }
      const c1Res = await runBatchedInputs(c1Inputs, "StageC-R1");
      const variantsByWork = new Map<number, Array<{ scale: "micro" | "dust" | "std"; result: StartupPrefixExecutionResult }>>();
      const pushVariant = (wi: number, scale: "micro" | "dust" | "std", result: StartupPrefixExecutionResult) => {
        let arr = variantsByWork.get(wi);
        if (!arr) {
          arr = [];
          variantsByWork.set(wi, arr);
        }
        arr.push({ scale, result });
      };
      for (let i = 0; i < c1Res.length; i++) {
        const wi = c1Owners[i]!.workIdx;
        pushVariant(wi, preparedWork[wi]!.prefixLegs.length === 0 ? "micro" : "dust", c1Res[i]!);
      }

      const microPositiveSet = new Set<number>();
      const gasCapSet = new Set<number>();
      let unresolvedIndices: number[] = [];

      const partitionUnresolved = (candidates: readonly number[]) => {
        const nextUnresolved: number[] = [];
        for (const wi of candidates) {
          if (prefixCompileRejected.has(wi) || outcomes.has(preparedWork[wi]!.req.edge.candidateInstanceKey)) continue;
          const work = preparedWork[wi]!;
          const check = classifyBatchProbeResults({
            selectorQuotedCount: work.req.selectorQuotedCount,
            targetHop: work.prefixLegs.length,
            variantOutcomes: variantsByWork.get(wi) ?? [],
          });
          if (check.resolved?.kind === "exclude" && check.resolved.reason === "zero-executable-output") {
            outcomes.set(work.req.edge.candidateInstanceKey, check.resolved);
          } else if (check.resolved?.kind === "exclude" && check.resolved.reason === "shallow-pool-depth") {
            // Immediate early exit from downward search!
            microPositiveSet.add(wi);
          } else if (check.hitGasCap) {
            gasCapSet.add(wi);
          } else {
            nextUnresolved.push(wi);
          }
        }
        return nextUnresolved;
      };

      unresolvedIndices = partitionUnresolved(preparedWork.map((_, wi) => wi));

      // Stage C Round 2: upper & lower geometric bisection midpoints ONLY on items still reverting after Round 1.
      if (unresolvedIndices.length > 0) {
        const c2Inputs: StartupPrefixInput[] = [];
        const c2Meta: Array<{ workIdx: number; scale: "micro" | "dust" }> = [];
        for (const wi of unresolvedIndices) {
          const work = preparedWork[wi]!;
          for (const amt of stepSchedules[wi]!.round2) {
            for (const prog of work.targetPrograms) {
              const inp = tryValidInput(work, prog, amt);
              if (inp) {
                c2Inputs.push(inp);
                c2Meta.push({ workIdx: wi, scale: "dust" });
              }
            }
          }
        }
        if (c2Inputs.length > 0) {
          config.progress?.(`Stage C Round 2 (log bisection): ${c2Inputs.length} probes on ${unresolvedIndices.length} unresolved targets...`);
          const c2Res = await runBatchedInputs(c2Inputs, "StageC-R2");
          for (let i = 0; i < c2Res.length; i++) {
            pushVariant(c2Meta[i]!.workIdx, c2Meta[i]!.scale, c2Res[i]!);
          }
          unresolvedIndices = partitionUnresolved(unresolvedIndices);
        }
      }

      // Stage C Round 3: minimum floor `p_min` + relaxed zero-output floor + direct single-leg ERC20 funding probe ONLY on remaining reverts,
      // plus standard `p_0` transient-recovery check on micro-positives.
      const c3Inputs: StartupPrefixInput[] = [];
      const c3Meta: Array<{ workIdx: number; scale: "micro" | "dust" | "std" }> = [];
      for (const wi of unresolvedIndices) {
        const work = preparedWork[wi]!;
        const floorAmt = stepSchedules[wi]!.round3;
        for (const prog of work.targetPrograms) {
          const inp = tryValidInput(work, prog, floorAmt);
          if (inp) {
            c3Inputs.push(inp);
            c3Meta.push({ workIdx: wi, scale: "micro" });
          }
          if (work.req.selectorQuotedCount > 0) {
            const relaxed = relaxReturnedFloorToZero(prog);
            if (relaxed !== null) {
              const relaxedInp = tryValidInput(work, relaxed, stepSchedules[wi]!.round1);
              if (relaxedInp) {
                c3Inputs.push(relaxedInp);
                c3Meta.push({ workIdx: wi, scale: "dust" });
              }
            }
          }
        }
      }
      for (const wi of microPositiveSet) {
        const work = preparedWork[wi]!;
        for (const prog of work.targetPrograms) {
          const inp = tryValidInput(work, prog, config.referenceWethInput);
          if (inp) {
            c3Inputs.push(inp);
            c3Meta.push({ workIdx: wi, scale: "std" });
          }
        }
      }
      if (c3Inputs.length > 0) {
        config.progress?.(`Stage C Round 3 (floor + std check): running ${c3Inputs.length} probes...`);
        const c3Res = await runBatchedInputs(c3Inputs, "StageC-R3");
        for (let i = 0; i < c3Res.length; i++) {
          pushVariant(c3Meta[i]!.workIdx, c3Meta[i]!.scale, c3Res[i]!);
        }
      }

      // Direct single-leg `NodeInputFunding` / sub-nano probe for edges that still reverted in BatchProbe
      // (including direct WETH / native edges and sub-nano dust pools like Balancer V2 BAL#304 MAX_IN_RATIO).
      const directFundingCache = sharedFundingCache;
      const anchorRpcSend = async (method: string, params: readonly unknown[]): Promise<unknown> =>
        rpcSem(() =>
          withGentleRetry(async () => {
            const resp = await postJsonRpc(
              config.rpcUrl,
              { jsonrpc: "2.0", id: 1, method, params },
              AbortSignal.timeout(25_000),
            );
            const body = resp.body as any;
            if (resp.statusCode === 429 || resp.statusCode >= 500 || isRpcThrottleError(body?.error)) {
              throw Object.assign(new Error(String(body?.error?.message ?? `HTTP ${resp.statusCode}`)), {
                statusCode: resp.statusCode,
              });
            }
            if (resp.statusCode < 200 || resp.statusCode >= 300 || body?.error) {
              throw new Error(String(body?.error?.message ?? `${method} HTTP ${resp.statusCode}`));
            }
            return body?.result;
          }, rpcSem),
        );
      let activeWitnesses: ReadonlyMap<string, FunnelWitnessInfo> | undefined = config.upstreamWitnesses;
      const lookupWitnessEarly = (e: FunnelEdgeInput): FunnelWitnessInfo | undefined => {
        const direct = activeWitnesses?.get(e.candidateInstanceKey);
        if (direct) return direct;
        const parts = [
          e.selector.toLowerCase(),
          e.poolAddress.toLowerCase(),
          e.poolId == null ? "" : e.poolId.toLowerCase(),
          e.tokenIn.toLowerCase(),
          e.tokenOut.toLowerCase(),
        ];
        return activeWitnesses?.get(parts.join("|")) ?? activeWitnesses?.get(parts.join("\t"));
      };
      const stillRevertingDirect = unresolvedIndices.filter((wi) => {
        const work = preparedWork[wi]!;
        const check = classifyBatchProbeResults({
          selectorQuotedCount: work.req.selectorQuotedCount,
          targetHop: work.prefixLegs.length,
          variantOutcomes: variantsByWork.get(wi) ?? [],
        });
        return check.resolved?.kind !== "exclude" && !check.hitGasCap;
      });
      if (stillRevertingDirect.length > 0) {
        if (!activeWitnesses) activeWitnesses = await ensureUpstreamWitnesses();
        const directSem = createSemaphore(Math.max(12, Math.min(24, rpcLimit)));
        await Promise.all(
          stillRevertingDirect.map((wi) =>
            directSem(async () => {
              const work = preparedWork[wi]!;
              const id = work.req.edge.candidateInstanceKey;
              const tokIn = work.gEdge.tokenIn.toLowerCase();
              const tokOut = work.gEdge.tokenOut.toLowerCase();
              const isNatIn = tokIn === ZERO_ADDRESS;
              const isWethDirect = work.prefixLegs.length === 0 && (tokIn === WETH_ADDRESS || isNatIn);
              const upperBound = isWethDirect
                ? MICRO_DIRECT_WETH_INPUT
                : (work.req.prefixPath.at(-1)?.amountOut ?? 1_000_000n);
              const wInfo = lookupWitnessEarly(work.req.edge);
              const witnessAmt =
                wInfo?.amountPayerInRaw && /^\d+$/.test(wInfo.amountPayerInRaw) && BigInt(wInfo.amountPayerInRaw) > 0n
                  ? BigInt(wInfo.amountPayerInRaw)
                  : null;
              const candidates = [
                ...(isWethDirect
                  ? []
                  : [
                      bigintSqrt(upperBound > 100n ? upperBound * 100n : upperBound),
                      upperBound > 10_000n ? upperBound / 10_000n : 100n,
                    ]),
                10_000n,
                100n,
                10n,
                ...(witnessAmt && witnessAmt < upperBound ? [witnessAmt] : []),
              ];
              const probeAmts = [...new Set(candidates)].filter((x) => x > 0n && x < upperBound);
              for (const testAmt of probeAmts) {
                let overrides: Record<string, unknown> = {};
                if (!isNatIn) {
                  try {
                    const prepared = await new NodeInputFunding(
                      anchorRpcSend,
                      { blockHash: config.source.hash, requireCanonical: true },
                      directFundingCache,
                    ).prepare([{ token: tokIn, to: execId.executor, amount: testAmt.toString() }]);
                    overrides = prepared.overrides as Record<string, unknown>;
                  } catch (fundErr) {
                    if (isTransientRpcFailure(fundErr)) continue;
                    // e.g. scaled-balance aToken: already tested via real WETH -> supply -> aToken prefix route above.
                    return;
                  }
                }
                const isNatOut = tokOut === ZERO_ADDRESS;
                const balTarget = isNatOut ? MULTICALL3_ADDRESS : tokOut;
                const balData = isNatOut
                  ? MULTICALL3_IFACE.encodeFunctionData("getEthBalance", [execId.executor])
                  : ERC20_IFACE.encodeFunctionData("balanceOf", [execId.executor]);
                for (const prog of work.targetPrograms) {
                  try {
                    const fh = keccak256(toUtf8Bytes(`funnel-direct:${id}:${testAmt}`));
                    const rtProg = new RuntimeAmountProgram().run(withRuntimeHopContext(0, fh, prog), 0, 1);
                    const callHex = buildExecuteCalldata(runtimeProgramScript(rtProg.bytes(), testAmt));
                    const res = await simRawCalls(
                      [
                        { from: execId.transactionOrigin, to: balTarget, data: balData, gas: "0x30d40", gasPrice: "0x0" },
                        { from: execId.transactionOrigin, to: execId.executor, data: callHex, gas: "0x4c4b40", gasPrice: "0x0" },
                        { from: execId.transactionOrigin, to: balTarget, data: balData, gas: "0x30d40", gasPrice: "0x0" },
                      ],
                      {
                        ...overrides,
                        [execId.transactionOrigin]: { balance: "0x21e19e0c9bab2400000" },
                        [execId.executor]: {
                          ...((overrides[execId.executor] as Record<string, unknown> | undefined) ?? {}),
                          balance: isNatIn ? toBeHex(testAmt) : "0x0",
                          code: executorRuntimeCode.code,
                        },
                      },
                    );
                    if (res[0]?.status === "0x1" && res[1]?.status === "0x1" && res[2]?.status === "0x1") {
                      const outDelta = BigInt(res[2]!.returnData) - BigInt(res[0]!.returnData);
                      if (outDelta > 0n) {
                        outcomes.set(id, {
                          kind: "exclude",
                          reason: "shallow-pool-depth",
                          detail: `direct tokenIn down-scale ok (amt=${testAmt})`,
                        });
                        return;
                      }
                      if (work.req.selectorQuotedCount > 0 && outDelta === 0n) {
                        outcomes.set(id, {
                          kind: "exclude",
                          reason: "zero-executable-output",
                          detail: `direct tokenIn down-scale returned 0 (amt=${testAmt})`,
                        });
                        return;
                      }
                    } else if (
                      res[1]?.status !== "0x1" &&
                      work.req.selectorQuotedCount > 0 &&
                      typeof res[1]?.returnData === "string" &&
                      decodeRevertSummary(res[1].returnData).isZeroOutputGuard
                    ) {
                      outcomes.set(id, {
                        kind: "exclude",
                        reason: "zero-executable-output",
                        detail: `direct tokenIn down-scale hit zero-output floor (amt=${testAmt})`,
                      });
                      return;
                    }
                  } catch {
                    // continue
                  }
                }
              }
            }),
          ),
        );
      }

      const gasCapWorkIndices = [...gasCapSet];
      const residualIndices: number[] = [];
      for (let wi = 0; wi < preparedWork.length; wi++) {
        const id = preparedWork[wi]!.req.edge.candidateInstanceKey;
        if (outcomes.has(id) || gasCapSet.has(wi)) continue;
        const finalCheck = classifyBatchProbeResults({
          selectorQuotedCount: preparedWork[wi]!.req.selectorQuotedCount,
          targetHop: preparedWork[wi]!.prefixLegs.length,
          variantOutcomes: variantsByWork.get(wi) ?? [],
        });
        if (
          finalCheck.resolved?.kind === "exclude" ||
          (finalCheck.resolved?.kind === "gap" && finalCheck.resolved.category === "transient-recovered")
        ) {
          outcomes.set(id, finalCheck.resolved);
        } else if (finalCheck.hitGasCap) {
          gasCapSet.add(wi);
          gasCapWorkIndices.push(wi);
        } else {
          residualIndices.push(wi);
        }
      }

      // Stage D: 30M-gas eth_simulateV1 confirmation for items hitting BatchProbe 3.34M child cap.
      const stageDRevertReasonById = new Map<string, string>();
      if (gasCapWorkIndices.length > 0) {
        config.progress?.(`Stage D: confirming ${gasCapWorkIndices.length} 3.3M-gas-capped probes at 30M gas...`);
        const highGasSem = createSemaphore(3);
        const ownerGasHex = `0x${(10_000n * 10n ** 18n).toString(16)}`;
        const key = `0x${randomBytes(32).toString("hex")}`;
        await Promise.all(
          gasCapWorkIndices.map((wi) =>
            highGasSem(async () => {
              const work = preparedWork[wi]!;
              const id = work.req.edge.candidateInstanceKey;
              let resolvedZero = false;
              let lastReason = "high-gas-revert";
              for (const prog of work.targetPrograms) {
                const inp = makeInput(work, prog, MICRO_DUST_WETH_INPUT);
                const comp = compileStartupPrefix(inp, execId.executor);
                const scriptBytes = getBytes(comp.scriptHex);
                const calldata = canUseRawExecuteCalldata(scriptBytes)
                  ? buildRawExecuteCalldata(scriptBytes)
                  : buildExecuteCalldata(scriptBytes);
                try {
                  const res = await withGentleRetry(() =>
                    postJsonRpc(
                      config.rpcUrl,
                      {
                        jsonrpc: "2.0",
                        id: 1,
                        method: "eth_simulateV1",
                        params: [
                          {
                            blockStateCalls: [
                              {
                                blockOverrides: nextBlockOverrides(),
                                stateOverrides: {
                                  [execId.transactionOrigin]: { balance: ownerGasHex },
                                  [execId.executor]: {
                                    balance: ownerGasHex,
                                    code: executorRuntimeCode.code,
                                    stateDiff: { [HOP_DIAGNOSTIC_SLOT]: key },
                                  },
                                  [comp.recorder]: { code: comp.recorderCode },
                                },
                                calls: [
                                  {
                                    from: execId.transactionOrigin,
                                    to: execId.executor,
                                    data: calldata,
                                    gas: "0x1c9c380",
                                    gasPrice: nextBlockOverrides().baseFeePerGas,
                                  },
                                ],
                              },
                            ],
                            validation: false,
                            traceTransfers: false,
                            returnFullTransactions: false,
                          },
                          { blockHash: config.source.hash, requireCanonical: true },
                        ],
                      },
                      AbortSignal.timeout(45_000),
                    ),
                  );
                  const call = (res.body as any)?.result?.[0]?.calls?.[0];
                  if (call?.status === "0x1") {
                    try {
                      const receipts = startupPrefixReceipts(call.logs, comp);
                      const lastOut = receipts.at(-1)?.amountOut ?? 0n;
                      if (lastOut === 0n) {
                        resolvedZero = true;
                      } else {
                        outcomes.set(id, {
                          kind: "exclude",
                          reason: "shallow-pool-depth",
                          detail: "30M-gas micro notional positive output",
                        });
                        resolvedZero = false;
                        lastReason = "shallow-positive";
                      }
                    } catch {
                      resolvedZero = true;
                    }
                    break;
                  }
                  const errRaw = typeof call?.returnData === "string" ? call.returnData : "0x";
                  const errData = call?.error?.data;
                  const hopFail = startupPrefixFailure(errRaw, errData, key, comp);
                  if (hopFail && hopFail.hop === work.prefixLegs.length) {
                    const summary = decodeRevertSummary(hopFail.reason);
                    if (work.req.selectorQuotedCount > 0 && summary.isZeroOutputGuard) {
                      resolvedZero = true;
                      break;
                    }
                    lastReason = summary.label;
                  } else if (hopFail && hopFail.hop < work.prefixLegs.length) {
                    lastReason = `prefix-hop-reverted(hop=${hopFail.hop})`;
                  } else {
                    const fallbackHex = typeof errData === "string" && errData !== "0x" ? errData : errRaw;
                    const summary = decodeRevertSummary(fallbackHex);
                    if (work.req.selectorQuotedCount > 0 && summary.isZeroOutputGuard) {
                      resolvedZero = true;
                      break;
                    }
                    lastReason = summary.label;
                  }
                } catch {
                  lastReason = "high-gas-rpc-error";
                }
              }
              if (outcomes.has(id)) return;
              if (resolvedZero) {
                outcomes.set(id, {
                  kind: "exclude",
                  reason: "zero-executable-output",
                  detail: "30M-gas confirmation zero-output guard",
                });
              } else {
                stageDRevertReasonById.set(id, lastReason);
                residualIndices.push(wi);
              }
            }),
          ),
        );
      }

      // Stage E: Universal ERC-20.transfer probe on remaining reverted edges and intake-unmaterialized candidates.
      const stageFIndices: number[] = [];
      const stageEIndices = residualIndices.filter((wi) => !outcomes.has(preparedWork[wi]!.req.edge.candidateInstanceKey));
      const stageEEdges: FunnelEdgeInput[] = [
        ...stageEIndices.map((wi) => preparedWork[wi]!.req.edge),
        ...intakeStageFCandidates.map((req) => req.edge),
      ];
      let residualIntakeStageFCandidates = intakeStageFCandidates;
      if (stageEEdges.length > 0) {
        config.progress?.(`Stage E: testing standard ERC-20 transferability on ${stageEEdges.length} residual/unmaterialized edges...`);
        const tokenInHolderLookup = new Map<string, string>();
        const assignHolders = (onlyQuoted: boolean) => {
          for (const edge of config.allEdges) {
            if (edge.poolId !== null || edge.poolNamespace !== null) continue;
            if (onlyQuoted && config.quotedEdgeIds && !config.quotedEdgeIds.has(edge.candidateInstanceKey)) continue;
            const tIn = edge.tokenIn.toLowerCase();
            const tOut = edge.tokenOut.toLowerCase();
            if (tIn !== ZERO_ADDRESS && !tokenInHolderLookup.has(tIn) && tIn !== edge.poolAddress.toLowerCase()) {
              tokenInHolderLookup.set(tIn, edge.poolAddress.toLowerCase());
            }
            if (tOut !== ZERO_ADDRESS && !tokenInHolderLookup.has(tOut) && tOut !== edge.poolAddress.toLowerCase()) {
              tokenInHolderLookup.set(tOut, edge.poolAddress.toLowerCase());
            }
          }
        };
        assignHolders(true);
        assignHolders(false);

        const extraHolderPairs: { account: string; token: string }[] = [];
        for (const e of stageEEdges) {
          const tIn = e.tokenIn.toLowerCase();
          if (tIn !== ZERO_ADDRESS && tIn !== WETH_ADDRESS) {
            const h = tokenInHolderLookup.get(tIn);
            if (h) extraHolderPairs.push({ account: h, token: tIn });
          }
        }
        const holderBalances = await batchReadBalances(extraHolderPairs);

        interface TransferTestItem {
          readonly edgeIds: string[];
          readonly token: string;
          readonly fromHolder: string;
          readonly availableBalance: bigint;
          readonly toSink: string;
          readonly testAmount: bigint;
          readonly side: "tokenOut" | "tokenIn";
          readonly stateOverrides?: Record<string, unknown>;
        }
        const testsByPair = new Map<string, TransferTestItem>();
        const fundedHolderByToken = new Map<string, Promise<{ readonly holder: string; readonly overrides: Record<string, unknown> } | null>>();
        let sinkSeq = 1;
        let fundHolderSeq = 1;

        const getFundedTokenInHolder = (token: string): Promise<{ readonly holder: string; readonly overrides: Record<string, unknown> } | null> => {
          let pending = fundedHolderByToken.get(token);
          if (!pending) {
            const holder = `0x0000000000000000000000000000f00d${(fundHolderSeq++).toString(16).padStart(8, "0")}`;
            pending = (async () => {
              try {
                const prepFund = await new NodeInputFunding(
                  anchorRpcSend,
                  { blockHash: config.source.hash, requireCanonical: true },
                  directFundingCache,
                ).prepare([{ token, to: holder, amount: "100" }]);
                return { holder, overrides: prepFund.overrides as Record<string, unknown> };
              } catch (err) {
                if (isTransientRpcFailure(err)) throw err;
                return null;
              }
            })();
            fundedHolderByToken.set(token, pending);
          }
          return pending;
        };

        const syntheticTokenInEdges: Array<{ readonly id: string; readonly tIn: string }> = [];
        for (const e of stageEEdges) {
          const id = e.candidateInstanceKey;
          const tOut = e.tokenOut.toLowerCase();
          const tIn = e.tokenIn.toLowerCase();
          if (tOut !== ZERO_ADDRESS && tOut !== e.poolAddress.toLowerCase()) {
            const outBal = poolBalances.get(`${tOut}:${e.poolAddress.toLowerCase()}`) ?? 0n;
            if (outBal > 0n) {
              const pairKey = `out:${tOut}:${e.poolAddress.toLowerCase()}`;
              let item = testsByPair.get(pairKey);
              if (!item) {
                const sink = `0x000000000000000000000000000000feed${(sinkSeq++).toString(16).padStart(6, "0")}`;
                const amt = outBal >= 100n ? 100n : outBal;
                item = { edgeIds: [], token: tOut, fromHolder: e.poolAddress.toLowerCase(), availableBalance: outBal, toSink: sink, testAmount: amt, side: "tokenOut" };
                testsByPair.set(pairKey, item);
              }
              item.edgeIds.push(id);
            }
          }
          if (tIn !== ZERO_ADDRESS && tIn !== WETH_ADDRESS) {
            const h = tokenInHolderLookup.get(tIn);
            const hBal = h ? holderBalances.get(`${tIn}:${h}`) ?? 0n : 0n;
            if (h && hBal > 0n && h !== e.poolAddress.toLowerCase()) {
              const pairKey = `in:${tIn}:${h}:${e.poolAddress.toLowerCase()}`;
              let item = testsByPair.get(pairKey);
              if (!item) {
                const amt = hBal >= 100n ? 100n : hBal;
                item = { edgeIds: [], token: tIn, fromHolder: h, availableBalance: hBal, toSink: e.poolAddress.toLowerCase(), testAmount: amt, side: "tokenIn" };
                testsByPair.set(pairKey, item);
              }
              item.edgeIds.push(id);
            } else {
              syntheticTokenInEdges.push({ id, tIn });
            }
          }
        }

        if (syntheticTokenInEdges.length > 0) {
          const uniqueSynTokens = [...new Set(syntheticTokenInEdges.map((x) => x.tIn))];
          const fundSem = createSemaphore(8);
          await Promise.all(uniqueSynTokens.map((tok) => fundSem(() => getFundedTokenInHolder(tok))));
          for (const { id, tIn } of syntheticTokenInEdges) {
            const funded = await getFundedTokenInHolder(tIn);
            if (!funded) continue;
            const pairKey = `in-funded:${tIn}`;
            let item = testsByPair.get(pairKey);
            if (!item) {
              const sink = `0x000000000000000000000000000000feed${(sinkSeq++).toString(16).padStart(6, "0")}`;
              item = {
                edgeIds: [],
                token: tIn,
                fromHolder: funded.holder,
                availableBalance: 100n,
                toSink: sink,
                testAmount: 100n,
                side: "tokenIn",
                stateOverrides: funded.overrides,
              };
              testsByPair.set(pairKey, item);
            }
            item.edgeIds.push(id);
          }
        }

        const tests = [...testsByPair.values()];
        const tokenFrozenEdges = new Map<string, string>();
        // Pack non-depleting TransferTestItems per eth_simulateV1 block call (state resets between chunks).
        const testChunks: TransferTestItem[][] = [];
        let remainingTests = tests;
        while (remainingTests.length > 0) {
          const chunk: TransferTestItem[] = [];
          const deferred: TransferTestItem[] = [];
          const spentInChunk = new Map<string, bigint>();
          for (const item of remainingTests) {
            const hk = `${item.token}:${item.fromHolder}`;
            const already = spentInChunk.get(hk) ?? 0n;
            if (chunk.length < 30 && already + item.testAmount <= item.availableBalance) {
              chunk.push(item);
              spentInChunk.set(hk, already + item.testAmount);
            } else {
              deferred.push(item);
            }
          }
          if (chunk.length === 0) break;
          testChunks.push(chunk);
          remainingTests = deferred;
        }
        const stageEChunkResults = await Promise.all(
          testChunks.map(async (slice) => {
            const calls: Array<Record<string, unknown>> = [];
            const overrides: Record<string, any> = {};
            for (const t of slice) {
              if (t.stateOverrides) {
                for (const [addr, val] of Object.entries(t.stateOverrides)) {
                  const prev = overrides[addr];
                  if (prev && typeof prev === "object" && val && typeof val === "object") {
                    overrides[addr] = {
                      ...prev,
                      ...(val as Record<string, unknown>),
                      ...(prev.stateDiff || (val as any).stateDiff
                        ? { stateDiff: { ...(prev.stateDiff ?? {}), ...((val as any).stateDiff ?? {}) } }
                        : {}),
                    };
                  } else {
                    overrides[addr] = val;
                  }
                }
              }
              overrides[t.fromHolder] = { ...(overrides[t.fromHolder] ?? {}), balance: "0xde0b6b3a7640000" };
              calls.push({
                from: ZERO_ADDRESS,
                to: t.token,
                data: ERC20_IFACE.encodeFunctionData("balanceOf", [t.toSink]),
                gas: "0x30d40",
                gasPrice: "0x0",
              });
              calls.push({
                from: t.fromHolder,
                to: t.token,
                data: ERC20_IFACE.encodeFunctionData("transfer", [t.toSink, t.testAmount]),
                gas: "0x493e0",
                gasPrice: "0x0",
              });
              calls.push({
                from: ZERO_ADDRESS,
                to: t.token,
                data: ERC20_IFACE.encodeFunctionData("balanceOf", [t.toSink]),
                gas: "0x30d40",
                gasPrice: "0x0",
              });
            }
            const res = await simRawCalls(calls, overrides);
            return { slice, res };
          }),
        );
        for (const { slice, res } of stageEChunkResults) {
          for (let j = 0; j < slice.length; j++) {
            const t = slice[j]!;
            const pre = res[j * 3];
            const xfer = res[j * 3 + 1];
            const post = res[j * 3 + 2];
            let failDetail: string | undefined;
            if (xfer?.status !== "0x1") {
              failDetail = `${t.side} ERC20 transfer reverted`;
            } else if (typeof xfer.returnData === "string" && xfer.returnData.length === 66 && BigInt(xfer.returnData) === 0n) {
              failDetail = `${t.side} ERC20 transfer returned false`;
            } else if (
              pre?.status === "0x1" &&
              post?.status === "0x1" &&
              /^0x[0-9a-fA-F]{64}$/.test(pre.returnData) &&
              /^0x[0-9a-fA-F]{64}$/.test(post.returnData)
            ) {
              const delta = BigInt(post.returnData) - BigInt(pre.returnData);
              if (delta < t.testAmount) {
                failDetail = `${t.side} fee-on-transfer/tax (${delta}/${t.testAmount})`;
              }
            }
            if (failDetail) {
              for (const edgeId of t.edgeIds) tokenFrozenEdges.set(edgeId, failDetail);
            }
          }
        }

        for (const wi of stageEIndices) {
          const id = preparedWork[wi]!.req.edge.candidateInstanceKey;
          const frozenDetail = tokenFrozenEdges.get(id);
          if (frozenDetail) {
            outcomes.set(id, {
              kind: "exclude",
              reason: "token-transfer-frozen-or-taxed",
              detail: frozenDetail,
            });
          } else {
            stageFIndices.push(wi);
          }
        }
        residualIntakeStageFCandidates = intakeStageFCandidates.filter((req) => {
          const id = req.edge.candidateInstanceKey;
          const frozenDetail = tokenFrozenEdges.get(id);
          if (frozenDetail) {
            outcomes.set(id, {
              kind: "exclude",
              reason: "token-transfer-frozen-or-taxed",
              detail: frozenDetail,
            });
            return false;
          }
          return true;
        });
      }

      // Layer 3 (Stage F — heavy fallbacks ONLY on tiny residual edges failing Layer 1 + Layer 2 + Stage D + Stage E):
      //   1) Historical active block B_hist BotVM (5A pre-state + 5B Backrun) -> `pool-inactive-at-anchor`
      //   2) B_hist caller-identity differential probe (EOA vs contract -> `eoa-only-target`, witness.sender vs fresh -> `caller-allowlisted-or-privileged`)
      if (stageFIndices.length > 0 || residualIntakeStageFCandidates.length > 0) {
        if (!activeWitnesses) activeWitnesses = await ensureUpstreamWitnesses();
      }
      if ((stageFIndices.length > 0 || residualIntakeStageFCandidates.length > 0) && activeWitnesses && activeWitnesses.size > 0) {
        const STAGE_F_MAX_RESIDUAL_PER_SELECTOR = 10_000;
        const unresolvedBySel = new Map<string, number>();
        for (const wi of stageFIndices) {
          const s = preparedWork[wi]!.req.edge.selector.toLowerCase();
          unresolvedBySel.set(s, (unresolvedBySel.get(s) ?? 0) + 1);
        }
        for (const req of residualIntakeStageFCandidates) {
          const s = req.edge.selector.toLowerCase();
          unresolvedBySel.set(s, (unresolvedBySel.get(s) ?? 0) + 1);
        }
        const activeStageFIndices = stageFIndices.filter(
          (wi) => (unresolvedBySel.get(preparedWork[wi]!.req.edge.selector.toLowerCase()) ?? 0) <= STAGE_F_MAX_RESIDUAL_PER_SELECTOR,
        );
        const activeIntakeStageF = residualIntakeStageFCandidates.filter(
          (req) => (unresolvedBySel.get(req.edge.selector.toLowerCase()) ?? 0) <= STAGE_F_MAX_RESIDUAL_PER_SELECTOR,
        );
        const skippedBulkCount =
          stageFIndices.length - activeStageFIndices.length + (residualIntakeStageFCandidates.length - activeIntakeStageF.length);
        config.progress?.(
          `Stage F (Layer 3): historical B_hist BotVM & caller-identity check on ${activeStageFIndices.length} residual + ${activeIntakeStageF.length} intake-unmaterialized edges (${skippedBulkCount} bulk-revert edges skipped)...`,
        );
        const histSem = createAdaptiveSemaphore(stageFLimit, stageFLimit, Math.min(6, stageFLimit));
        const histRpcHooks = {
          onThrottle: () => {
            rpcSem.onThrottle();
            histSem.onThrottle();
          },
          onSuccess: () => {
            rpcSem.onSuccess();
            histSem.onSuccess();
          },
        };
        const histSimHooks = {
          onThrottle: () => {
            simSem.onThrottle();
            histSem.onThrottle();
          },
          onSuccess: () => {
            simSem.onSuccess();
            histSem.onSuccess();
          },
        };
        const traceMemo = new Map<string, Promise<any>>();
        const txMemo = new Map<string, Promise<Awaited<ReturnType<typeof provider.getTransaction>>>>();
        const blockMemo = new Map<number, Promise<Awaited<ReturnType<typeof provider.getBlock>>>>();
        const fullBlockMemo = new Map<number, Promise<Record<string, any> | null>>();
        const getTxCached = (txHash: string) => {
          const k = txHash.toLowerCase();
          let p = txMemo.get(k);
          if (!p) {
            p = rpcSem(() => withGentleRetry(() => provider.getTransaction(k), histRpcHooks));
            txMemo.set(k, p);
            void p.catch(() => {
              if (txMemo.get(k) === p) txMemo.delete(k);
            });
          }
          return p;
        };
        const getBlockCached = (blockNum: number) => {
          let p = blockMemo.get(blockNum);
          if (!p) {
            p = rpcSem(() => withGentleRetry(() => provider.getBlock(blockNum), histRpcHooks));
            blockMemo.set(blockNum, p);
            void p.catch(() => {
              if (blockMemo.get(blockNum) === p) blockMemo.delete(blockNum);
            });
          }
          return p;
        };
        const getFullBlockCached = (blockNum: number): Promise<Record<string, any> | null> => {
          let p = fullBlockMemo.get(blockNum);
          if (!p) {
            p = rpcSem(() =>
              withGentleRetry(async () => {
                const r = await postJsonRpc(
                  config.rpcUrl,
                  { jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: [`0x${blockNum.toString(16)}`, true] },
                  AbortSignal.timeout(35_000),
                );
                const body = r.body as any;
                if (r.statusCode === 429 || r.statusCode >= 500 || isRpcThrottleError(body?.error)) {
                  throw Object.assign(new Error(String(body?.error?.message ?? `HTTP ${r.statusCode}`)), {
                    statusCode: r.statusCode,
                  });
                }
                if (r.statusCode < 200 || r.statusCode >= 300 || body?.error) {
                  throw new Error(String(body?.error?.message ?? `eth_getBlockByNumber(${blockNum}, true) HTTP ${r.statusCode}`));
                }
                return (body?.result as Record<string, any> | null) ?? null;
              }, histRpcHooks),
            );
            fullBlockMemo.set(blockNum, p);
            void p.catch(() => {
              if (fullBlockMemo.get(blockNum) === p) fullBlockMemo.delete(blockNum);
            });
          }
          return p;
        };
        const rawBlockTxToSimCall = (rawTx: Record<string, any>): Record<string, unknown> => ({
          from: String(rawTx.from).toLowerCase(),
          ...(rawTx.to ? { to: String(rawTx.to).toLowerCase() } : {}),
          data: typeof rawTx.input === "string" ? rawTx.input : typeof rawTx.data === "string" ? rawTx.data : "0x",
          value: typeof rawTx.value === "string" ? rawTx.value : "0x0",
          gas: typeof rawTx.gas === "string" ? rawTx.gas : "0x1000000",
          ...(rawTx.maxFeePerGas !== undefined && rawTx.maxFeePerGas !== null
            ? {
                maxFeePerGas: String(rawTx.maxFeePerGas),
                ...(rawTx.maxPriorityFeePerGas !== undefined && rawTx.maxPriorityFeePerGas !== null
                  ? { maxPriorityFeePerGas: String(rawTx.maxPriorityFeePerGas) }
                  : {}),
              }
            : { gasPrice: typeof rawTx.gasPrice === "string" ? rawTx.gasPrice : "0x0" }),
          ...(rawTx.type !== undefined && rawTx.type !== null ? { type: String(rawTx.type) } : {}),
          ...(Array.isArray(rawTx.accessList) ? { accessList: rawTx.accessList } : {}),
          ...(Array.isArray(rawTx.authorizationList) ? { authorizationList: rawTx.authorizationList } : {}),
          ...(Array.isArray(rawTx.blobVersionedHashes) && rawTx.blobVersionedHashes.length > 0
            ? { blobVersionedHashes: rawTx.blobVersionedHashes }
            : {}),
        });
        const fetchCallTrace = (txHash: string): Promise<any> => {
          const k = txHash.toLowerCase();
          let p = traceMemo.get(k);
          if (!p) {
            p = rpcSem(() =>
              withGentleRetry(async () => {
                const r = await postJsonRpc(
                  config.rpcUrl,
                  { jsonrpc: "2.0", id: 1, method: "debug_traceTransaction", params: [k, { tracer: "callTracer" }] },
                  AbortSignal.timeout(35_000),
                );
                const body = r.body as any;
                if (r.statusCode === 429 || r.statusCode >= 500 || isRpcThrottleError(body?.error)) {
                  throw Object.assign(new Error(String(body?.error?.message ?? `HTTP ${r.statusCode}`)), {
                    statusCode: r.statusCode,
                  });
                }
                if (r.statusCode < 200 || r.statusCode >= 300 || body?.error) {
                  throw new Error(String(body?.error?.message ?? `debug_traceTransaction HTTP ${r.statusCode}`));
                }
                return body?.result ?? null;
              }, histRpcHooks),
            );
            traceMemo.set(k, p);
            void p.catch(() => {
              if (traceMemo.get(k) === p) traceMemo.delete(k);
            });
          }
          return p;
        };
        const lookupWitness = lookupWitnessEarly;
        const mapCallerDifferentialOutcome = (
          id: string,
          bHist: number,
          tel: Awaited<ReturnType<typeof runStageFCallerDifferentialProbes>>,
        ): boolean => {
          if (!tel.frameResolved) return false;
          if (tel.eoaOkAtHist && !tel.forwarderOkAtHist) {
            outcomes.set(id, {
              kind: "exclude",
              reason: "eoa-only-target",
              detail: `fresh EOA succeeded while contract forwarder reverted at block ${bHist}`,
            });
            return true;
          }
          if (tel.witnessSenderOkAtHist && tel.frameSender) {
            outcomes.set(id, {
              kind: "exclude",
              reason: "caller-allowlisted-or-privileged",
              detail: `witness sender ${tel.frameSender.slice(0, 10)} succeeded while fresh caller reverted at block ${bHist}`,
            });
            return true;
          }
          if (tel.forwarderOkAtHist && tel.forwarderOkAtAnchor === false) {
            outcomes.set(id, {
              kind: "exclude",
              reason: "pool-inactive-at-anchor",
              detail: `contract forwarder succeeded at block ${bHist} and reverted at anchor ${config.source.number}`,
            });
            return true;
          }
          return false;
        };

        const runCallerDifferentialAtHist = async (
          e: FunnelEdgeInput,
          witness: FunnelWitnessInfo,
          src: NonNullable<Awaited<ReturnType<typeof loadOrFetchStageFWitnessSource>>>,
          simAtPreBlock: (
            calls: readonly Record<string, unknown>[],
            stateOverrides?: Record<string, unknown>,
          ) => Promise<Array<{ status: string; returnData: string; logs?: any[] }>>,
          histFundingCache: ReturnType<typeof createNodeFundingCache>,
          tokIn: string,
          histAmtIn: bigint,
          checkInactiveVsAnchor: boolean,
        ): Promise<boolean> => {
          let callTrace = src.callTrace;
          if (witness.callPath !== "" && callTrace === undefined) {
            const withTrace = await loadOrFetchStageFWitnessSource({
              txHash: witness.txHash,
              needCallTrace: true,
              sourceStore: config.witnessSourceStore,
              fetchTx: getTxCached,
              fetchBlock: getBlockCached,
              fetchCallTrace,
            });
            callTrace = withTrace?.callTrace;
          }
          const tel = await runStageFCallerDifferentialProbes({
            selector: e.selector,
            poolAddress: e.poolAddress,
            callPath: witness.callPath,
            tx: src.tx,
            preHash: src.blockContext.parentBlockHash,
            anchorHash: config.source.hash,
            tokIn,
            histAmtIn,
            callTrace,
            rpcSend: anchorRpcSend,
            simAtPreBlock,
            simAtAnchor: simRawCalls,
            histFundingCache,
            anchorFundingCache: directFundingCache,
            isTransientRpcError: isTransientRpcFailure,
            checkAnchorIfForwarderOk: checkInactiveVsAnchor,
          });
          return mapCallerDifferentialOutcome(e.candidateInstanceKey, src.bHist, tel);
        };

        const buildIntraPreWitnessSim = async (params: {
          readonly bHist: number;
          readonly preHash: string;
          readonly preGasLim: bigint;
          readonly fallbackBaseFeeHex: string;
          readonly fallbackTs: number;
          readonly witnessTxHash: string;
          readonly fallbackTxIndex: number;
        }): Promise<
          | ((
              calls: readonly Record<string, unknown>[],
              stateOverrides?: Record<string, unknown>,
            ) => Promise<Array<{ status: string; returnData: string; logs?: any[] }>>)
          | undefined
        > => {
          const fullBlk = await getFullBlockCached(params.bHist).catch(() => null);
          const rawTxs = Array.isArray(fullBlk?.transactions)
            ? (fullBlk.transactions as Record<string, any>[])
            : [];
          const targetHash = params.witnessTxHash.toLowerCase();
          let witnessIdx = rawTxs.findIndex(
            (t) => typeof t?.hash === "string" && t.hash.toLowerCase() === targetHash,
          );
          if (
            witnessIdx < 0 &&
            Number.isInteger(params.fallbackTxIndex) &&
            params.fallbackTxIndex >= 0 &&
            params.fallbackTxIndex < rawTxs.length
          ) {
            witnessIdx = params.fallbackTxIndex;
          }
          if (witnessIdx <= 0 || rawTxs.length === 0) return undefined;
          const prefixCalls: Record<string, unknown>[] = [];
          for (let ti = 0; ti < witnessIdx; ti++) {
            const txObj = rawTxs[ti];
            if (txObj && typeof txObj === "object" && typeof txObj.from === "string") {
              prefixCalls.push(rawBlockTxToSimCall(txObj));
            }
          }
          if (prefixCalls.length !== witnessIdx) return undefined;
          const blkGasLim =
            typeof fullBlk?.gasLimit === "string"
              ? BigInt(fullBlk.gasLimit)
              : params.preGasLim > 0n
                ? params.preGasLim
                : 36_000_000n;
          const intraBlockOverrides: Record<string, unknown> = {
            number: typeof fullBlk?.number === "string" ? fullBlk.number : `0x${params.bHist.toString(16)}`,
            time: typeof fullBlk?.timestamp === "string" ? fullBlk.timestamp : `0x${params.fallbackTs.toString(16)}`,
            gasLimit: `0x${(blkGasLim + 20_000_000n).toString(16)}`,
            baseFeePerGas:
              typeof fullBlk?.baseFeePerGas === "string" ? fullBlk.baseFeePerGas : params.fallbackBaseFeeHex,
            ...(typeof fullBlk?.miner === "string" && /^0x[0-9a-fA-F]{40}$/.test(fullBlk.miner)
              ? { feeRecipient: fullBlk.miner.toLowerCase() }
              : {}),
            ...(typeof fullBlk?.mixHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(fullBlk.mixHash)
              ? { prevRandao: fullBlk.mixHash.toLowerCase() }
              : {}),
          };
          return async (calls, stateOverrides) => {
            const combined = [...prefixCalls, ...calls];
            const resp = await simSem(() =>
              withGentleRetry(async () => {
                const r = await postJsonRpc(
                  config.rpcUrl,
                  {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "eth_simulateV1",
                    params: [
                      {
                        blockStateCalls: [
                          {
                            blockOverrides: intraBlockOverrides,
                            ...(stateOverrides ? { stateOverrides } : {}),
                            calls: combined,
                          },
                        ],
                        validation: false,
                        traceTransfers: false,
                        returnFullTransactions: false,
                      },
                      { blockHash: params.preHash, requireCanonical: true },
                    ],
                  },
                  AbortSignal.timeout(35_000),
                );
                const body = r.body as any;
                if (r.statusCode === 429 || r.statusCode >= 500 || isRpcThrottleError(body?.error)) {
                  throw Object.assign(new Error(String(body?.error?.message ?? `HTTP ${r.statusCode}`)), {
                    statusCode: r.statusCode,
                  });
                }
                if (r.statusCode < 200 || r.statusCode >= 300 || body?.error) {
                  throw new Error(String(body?.error?.message ?? `eth_simulateV1 HTTP ${r.statusCode}`));
                }
                return r;
              }, histSimHooks),
            );
            const allRes = ((resp.body as any)?.result?.[0]?.calls ?? []) as Array<{
              status: string;
              returnData: string;
              logs?: any[];
            }>;
            return allRes.length >= prefixCalls.length ? allRes.slice(prefixCalls.length) : [];
          };
        };

        let stageFSettled = 0;
        const totalStageFJobs = activeStageFIndices.length + activeIntakeStageF.length;
        const markStageFDone = () => {
          stageFSettled++;
          if (stageFSettled % 50 === 0 || stageFSettled === totalStageFJobs) {
            config.progress?.(`Stage F: ${stageFSettled}/${totalStageFJobs} historical checks done`);
          }
        };

        const fallbackPoolHoldersByToken = new Map<string, Set<string>>();
        const recordFallbackPoolHolders = (onlyQuoted: boolean) => {
          for (const edge of config.allEdges) {
            if (edge.poolId !== null || edge.poolNamespace !== null) continue;
            if (onlyQuoted && config.quotedEdgeIds && !config.quotedEdgeIds.has(edge.candidateInstanceKey)) continue;
            const pool = edge.poolAddress.toLowerCase();
            for (const tok of [edge.tokenIn.toLowerCase(), edge.tokenOut.toLowerCase()]) {
              if (tok === ZERO_ADDRESS || tok === pool) continue;
              let holders = fallbackPoolHoldersByToken.get(tok);
              if (!holders) {
                holders = new Set<string>();
                fallbackPoolHoldersByToken.set(tok, holders);
              }
              holders.add(pool);
            }
          }
        };
        recordFallbackPoolHolders(true);
        recordFallbackPoolHolders(false);
        const findGraphPoolHolderCandidate = (tokInLower: string, excludePoolLower: string): string | undefined => {
          const holders = fallbackPoolHoldersByToken.get(tokInLower);
          if (!holders) return undefined;
          for (const h of holders) {
            if (h !== excludePoolLower) return h;
          }
          return undefined;
        };

        await Promise.all([
          ...activeStageFIndices.map((wi) =>
            histSem(async () => {
              try {
                const work = preparedWork[wi]!;
                const e = work.req.edge;
                const id = e.candidateInstanceKey;
                const witness = lookupWitness(e);
                if (!witness?.txHash) return;

                const src = await loadOrFetchStageFWitnessSource({
                  txHash: witness.txHash,
                  needCallTrace: false,
                  sourceStore: config.witnessSourceStore,
                  fetchTx: getTxCached,
                  fetchBlock: getBlockCached,
                  fetchCallTrace,
                });
                if (!src) return;
                const bHist = src.bHist;
                const preHash = src.blockContext.parentBlockHash;
                const preTs = src.blockContext.parentTimestamp ?? 0;
                const preGasLim = BigInt(src.blockContext.parentGasLimit ?? "30000000");
                const preBaseFee = BigInt(src.blockContext.parentBaseFeePerGas ?? "1000000000");
                const histBlockOverrides = {
                  number: `0x${bHist.toString(16)}`,
                  time: `0x${(preTs + 12).toString(16)}`,
                  gasLimit: `0x${(preGasLim > 0n ? preGasLim : 30_000_000n).toString(16)}`,
                  baseFeePerGas: `0x${(preBaseFee > 0n ? preBaseFee : 1_000_000_000n).toString(16)}`,
                };
                const simAtBlockHash = async (
                  blockHash: string,
                  blockNum: number,
                  blockTime: number,
                  calls: readonly Record<string, unknown>[],
                  stateOverrides?: Record<string, unknown>,
                ): Promise<Array<{ status: string; returnData: string; logs?: any[] }>> => {
                  const resp = await simSem(() =>
                    withGentleRetry(async () => {
                      const r = await postJsonRpc(
                        config.rpcUrl,
                        {
                          jsonrpc: "2.0",
                          id: 1,
                          method: "eth_simulateV1",
                          params: [
                            {
                              blockStateCalls: [
                                {
                                  blockOverrides: {
                                    ...histBlockOverrides,
                                    number: `0x${blockNum.toString(16)}`,
                                    time: `0x${blockTime.toString(16)}`,
                                  },
                                  ...(stateOverrides ? { stateOverrides } : {}),
                                  calls,
                                },
                              ],
                              validation: false,
                              traceTransfers: false,
                              returnFullTransactions: false,
                            },
                            { blockHash, requireCanonical: true },
                          ],
                        },
                        AbortSignal.timeout(30_000),
                      );
                      const body = r.body as any;
                      if (r.statusCode === 429 || r.statusCode >= 500 || isRpcThrottleError(body?.error)) {
                        throw Object.assign(new Error(String(body?.error?.message ?? `HTTP ${r.statusCode}`)), {
                          statusCode: r.statusCode,
                        });
                      }
                      if (r.statusCode < 200 || r.statusCode >= 300 || body?.error) {
                        throw new Error(String(body?.error?.message ?? `eth_simulateV1 HTTP ${r.statusCode}`));
                      }
                      return r;
                    }, histSimHooks),
                  );
                  return ((resp.body as any)?.result?.[0]?.calls ?? []) as Array<{ status: string; returnData: string; logs?: any[] }>;
                };
                const simAtPreBlock = (calls: readonly Record<string, unknown>[], stateOverrides?: Record<string, unknown>) =>
                  simAtBlockHash(preHash, bHist, preTs + 12, calls, stateOverrides);

                const tokIn = work.gEdge.tokenIn.toLowerCase();
                const tokOut = work.gEdge.tokenOut.toLowerCase();
                const isNatIn = tokIn === ZERO_ADDRESS;
                const isNatOut = tokOut === ZERO_ADDRESS;
                const histAmtIn =
                  witness.amountPayerInRaw && /^\d+$/.test(witness.amountPayerInRaw) && BigInt(witness.amountPayerInRaw) > 0n
                    ? BigInt(witness.amountPayerInRaw)
                    : 1_000_000n;
                const histFundingCache = sharedFundingCache;
                const balTarget = isNatOut ? MULTICALL3_ADDRESS : tokOut;
                const balData = isNatOut
                  ? MULTICALL3_IFACE.encodeFunctionData("getEthBalance", [execId.executor])
                  : ERC20_IFACE.encodeFunctionData("balanceOf", [execId.executor]);

                let cachedCallTrace: unknown = src.callTrace;
                let callTraceLoaded = src.callTrace !== undefined;
                const ensureWitnessCallTrace = async (): Promise<unknown> => {
                  if (callTraceLoaded) return cachedCallTrace;
                  callTraceLoaded = true;
                  if (witness.callPath !== "") {
                    const withTrace = await loadOrFetchStageFWitnessSource({
                      txHash: witness.txHash,
                      needCallTrace: true,
                      sourceStore: config.witnessSourceStore,
                      fetchTx: getTxCached,
                      fetchBlock: getBlockCached,
                      fetchCallTrace,
                    });
                    cachedCallTrace = withTrace?.callTrace;
                  }
                  return cachedCallTrace;
                };

                const poolCand = isNatIn ? undefined : findGraphPoolHolderCandidate(tokIn, e.poolAddress.toLowerCase());
                const prepareStageFBotVmFunding = async (
                  blockHash: string,
                  amt: bigint,
                  cache: ReturnType<typeof createNodeFundingCache>,
                ): Promise<{ overrides: Record<string, unknown>; prependCalls: Record<string, unknown>[] } | null> => {
                  if (isNatIn) return { overrides: {}, prependCalls: [] };
                  try {
                    const prepared = await new NodeInputFunding(
                      anchorRpcSend,
                      { blockHash, requireCanonical: true },
                      cache,
                    ).prepare([{ token: tokIn, to: execId.executor, amount: amt.toString() }]);
                    return { overrides: prepared.overrides as Record<string, unknown>, prependCalls: [] };
                  } catch (err) {
                    if (isTransientRpcFailure(err)) throw err;
                  }
                  const trace = await ensureWitnessCallTrace();
                  const found = await findWitnessTokenHolderAtBlock({
                    blockHash,
                    tokIn,
                    requiredAmounts: [amt],
                    tx: src.tx,
                    callTrace: trace,
                    excludeAddresses: [e.poolAddress, execId.executor, execId.transactionOrigin],
                    extraCandidates: poolCand ? [poolCand] : [],
                    rpcSend: anchorRpcSend,
                    isTransientRpcError: isTransientRpcFailure,
                  });
                  if (!found) return null;
                  return {
                    overrides: { [found.holder]: { balance: "0xde0b6b3a7640000" } },
                    prependCalls: [
                      {
                        from: found.holder,
                        to: tokIn,
                        data: ERC20_IFACE.encodeFunctionData("transfer", [execId.executor, found.amount]),
                        gas: "0x7a120",
                        gasPrice: "0x0",
                      },
                    ],
                  };
                };

                const verifyAnchorBotVmAtAmount = async (prog: string, amt: bigint): Promise<boolean> => {
                  const ancFund = await prepareStageFBotVmFunding(config.source.hash, amt, directFundingCache);
                  if (ancFund === null) return false;
                  const fhAnc = keccak256(toUtf8Bytes(`funnel-anc-check:${id}:${amt}`));
                  const rtAnc = new RuntimeAmountProgram().run(withRuntimeHopContext(0, fhAnc, prog), 0, 1);
                  const callAnc = buildExecuteCalldata(runtimeProgramScript(rtAnc.bytes(), amt));
                  const rAnc = await simRawCalls(
                    [
                      { from: execId.transactionOrigin, to: balTarget, data: balData, gas: "0x30d40", gasPrice: "0x0" },
                      ...ancFund.prependCalls,
                      { from: execId.transactionOrigin, to: execId.executor, data: callAnc, gas: "0x989680", gasPrice: "0x0" },
                      { from: execId.transactionOrigin, to: balTarget, data: balData, gas: "0x30d40", gasPrice: "0x0" },
                    ],
                    {
                      ...ancFund.overrides,
                      [execId.transactionOrigin]: { balance: "0x21e19e0c9bab2400000" },
                      [execId.executor]: {
                        ...((ancFund.overrides[execId.executor] as Record<string, unknown> | undefined) ?? {}),
                        balance: isNatIn ? toBeHex(amt) : "0x0",
                        code: executorRuntimeCode.code,
                      },
                    },
                  );
                  return (
                    rAnc.length >= 3 &&
                    rAnc.every((c) => c?.status === "0x1") &&
                    BigInt(rAnc.at(-1)!.returnData) - BigInt(rAnc[0]!.returnData) > 0n
                  );
                };

                // Step 3.1a & 3.1b: BotVM 5A at B_hist - 1 AND post-block B_hist via lightweight eth_simulateV1 (0 Anvil spawns!)
                const testHistAmounts = histAmtIn > 1000n ? [histAmtIn, histAmtIn / 100n] : [histAmtIn];
                for (const testInAmt of testHistAmounts) {
                  const histFund = await prepareStageFBotVmFunding(preHash, testInAmt, histFundingCache);
                  if (histFund === null) continue;
                  for (const prog of work.targetPrograms) {
                    const fh = keccak256(toUtf8Bytes(`funnel-hist5a:${id}:${witness.txHash}:${testInAmt}`));
                    const rtProg = new RuntimeAmountProgram().run(withRuntimeHopContext(0, fh, prog), 0, 1);
                    const callHex = buildExecuteCalldata(runtimeProgramScript(rtProg.bytes(), testInAmt));
                    const r5a = await simAtPreBlock(
                      [
                        { from: execId.transactionOrigin, to: balTarget, data: balData, gas: "0x30d40", gasPrice: "0x0" },
                        ...histFund.prependCalls,
                        { from: execId.transactionOrigin, to: execId.executor, data: callHex, gas: "0x989680", gasPrice: "0x0" },
                        { from: execId.transactionOrigin, to: balTarget, data: balData, gas: "0x30d40", gasPrice: "0x0" },
                      ],
                      {
                        ...histFund.overrides,
                        [execId.transactionOrigin]: { balance: "0x21e19e0c9bab2400000" },
                        [execId.executor]: {
                          ...((histFund.overrides[execId.executor] as Record<string, unknown> | undefined) ?? {}),
                          balance: isNatIn ? toBeHex(testInAmt) : "0x0",
                          code: executorRuntimeCode.code,
                        },
                      },
                    );
                    if (r5a.length >= 3 && r5a.every((c) => c?.status === "0x1")) {
                      const outDelta = BigInt(r5a.at(-1)!.returnData) - BigInt(r5a[0]!.returnData);
                      if (outDelta > 0n) {
                        const anchorAlsoOk = await verifyAnchorBotVmAtAmount(prog, testInAmt);
                        outcomes.set(
                          id,
                          anchorAlsoOk
                            ? {
                                kind: "exclude",
                                reason: "above-reference-notional-floor",
                                detail: `BotVM succeeded at anchor at higher notional ${testInAmt} (> 0.02 WETH reference)`,
                              }
                            : {
                                kind: "exclude",
                                reason: "pool-inactive-at-anchor",
                                detail: `BotVM 5A passed at historical block ${bHist} (${witness.txHash.slice(0, 10)})`,
                              },
                        );
                        return;
                      }
                    }
                  }
                }
                if (!outcomes.has(id) && work.prefixLegs.length > 0) {
                  for (const prog of work.targetPrograms) {
                    const inp = makeInput(work, prog, stepSchedules[wi]!.round1);
                    const comp = compileStartupPrefix(inp, execId.executor);
                    const scriptBytes = getBytes(comp.scriptHex);
                    const calldata = canUseRawExecuteCalldata(scriptBytes)
                      ? buildRawExecuteCalldata(scriptBytes)
                      : buildExecuteCalldata(scriptBytes);
                    const rPref = await simAtPreBlock(
                      [{ from: execId.transactionOrigin, to: execId.executor, data: calldata, gas: "0x989680", gasPrice: "0x0" }],
                      {
                        [execId.transactionOrigin]: { balance: "0x21e19e0c9bab2400000" },
                        [execId.executor]: { balance: "0x21e19e0c9bab2400000", code: executorRuntimeCode.code },
                        [comp.recorder]: { code: comp.recorderCode },
                      },
                    );
                    if (rPref[0]?.status === "0x1") {
                      try {
                        const recs = startupPrefixReceipts(rPref[0].logs ?? [], comp);
                        if ((recs.at(-1)?.amountOut ?? 0n) > 0n) {
                          outcomes.set(id, {
                            kind: "exclude",
                            reason: "pool-inactive-at-anchor",
                            detail: `BotVM prefix 5A passed at historical block ${bHist}`,
                          });
                          return;
                        }
                      } catch {}
                    }
                  }
                }

                // Post-block B_hist eth_simulateV1 fallback (handles intra-block liquidity addition without spawning Anvil!)
                const srcPost = await loadOrFetchStageFWitnessSource({
                  txHash: witness.txHash,
                  needCallTrace: false,
                  needPostBlock: true,
                  sourceStore: config.witnessSourceStore,
                  fetchTx: getTxCached,
                  fetchBlock: getBlockCached,
                  fetchCallTrace,
                });
                const postHash = srcPost?.blockContext.blockHash;
                const postTs = srcPost?.blockContext.timestamp ?? preTs + 12;
                if (postHash) {
                  const postAmt = histAmtIn > 1000n ? histAmtIn / 100n : histAmtIn;
                  const postFund = await prepareStageFBotVmFunding(postHash, postAmt, sharedFundingCache);
                  if (postFund !== null) {
                    for (const prog of work.targetPrograms) {
                      const fh = keccak256(toUtf8Bytes(`funnel-hist5b:${id}:${witness.txHash}`));
                      const rtProg = new RuntimeAmountProgram().run(withRuntimeHopContext(0, fh, prog), 0, 1);
                      const callHex = buildExecuteCalldata(runtimeProgramScript(rtProg.bytes(), postAmt));
                      const r5b = await simAtBlockHash(
                        postHash,
                        bHist + 1,
                        postTs + 12,
                        [
                          { from: execId.transactionOrigin, to: balTarget, data: balData, gas: "0x30d40", gasPrice: "0x0" },
                          ...postFund.prependCalls,
                          { from: execId.transactionOrigin, to: execId.executor, data: callHex, gas: "0x989680", gasPrice: "0x0" },
                          { from: execId.transactionOrigin, to: balTarget, data: balData, gas: "0x30d40", gasPrice: "0x0" },
                        ],
                        {
                          ...postFund.overrides,
                          [execId.transactionOrigin]: { balance: "0x21e19e0c9bab2400000" },
                          [execId.executor]: {
                            ...((postFund.overrides[execId.executor] as Record<string, unknown> | undefined) ?? {}),
                            balance: isNatIn ? toBeHex(postAmt) : "0x0",
                            code: executorRuntimeCode.code,
                          },
                        },
                      );
                      if (r5b.length >= 3 && r5b.every((c) => c?.status === "0x1")) {
                        if (BigInt(r5b.at(-1)!.returnData) - BigInt(r5b[0]!.returnData) > 0n) {
                          const anchorAlsoOk = await verifyAnchorBotVmAtAmount(prog, postAmt);
                          outcomes.set(
                            id,
                            anchorAlsoOk
                              ? {
                                  kind: "exclude",
                                  reason: "above-reference-notional-floor",
                                  detail: `BotVM succeeded at anchor at higher notional ${postAmt} (> 0.02 WETH reference)`,
                                }
                              : {
                                  kind: "exclude",
                                  reason: "pool-inactive-at-anchor",
                                  detail: `BotVM post-block passed at historical block ${bHist} (${witness.txHash.slice(0, 10)})`,
                                },
                          );
                          return;
                        }
                      }
                    }
                  }
                }

                // Step 3.1c: Intra-block prefix 5B at B_hist via lightweight eth_simulateV1 (0 Anvil spawns!).
                // Handles same-block-only pull-oracle / PropAMM quotes (e.g. 0-gwei maker feed tx_0 .. tx_{k-1}
                // strictly scoped to block.number == B_hist, which revert both at 0-prefix top-of-block B_hist
                // and at post-block B_hist + 1).
                let simIntraPreWitness:
                  | ((
                      calls: readonly Record<string, unknown>[],
                      stateOverrides?: Record<string, unknown>,
                    ) => Promise<Array<{ status: string; returnData: string; logs?: any[] }>>)
                  | undefined;
                if (!outcomes.has(id)) {
                  const fullBlk = await getFullBlockCached(bHist).catch(() => null);
                  const rawTxs = Array.isArray(fullBlk?.transactions)
                    ? (fullBlk.transactions as Record<string, any>[])
                    : [];
                  const targetHash = witness.txHash.toLowerCase();
                  let witnessIdx = rawTxs.findIndex(
                    (t) => typeof t?.hash === "string" && t.hash.toLowerCase() === targetHash,
                  );
                  if (
                    witnessIdx < 0 &&
                    Number.isInteger(src.tx.transactionIndex) &&
                    src.tx.transactionIndex >= 0 &&
                    src.tx.transactionIndex < rawTxs.length
                  ) {
                    witnessIdx = src.tx.transactionIndex;
                  }
                  if (witnessIdx >= 0 && rawTxs.length > 0) {
                    const maxPrefixNeeded = Math.min(rawTxs.length, witnessIdx + 1);
                    const serializedPrefixCalls: Record<string, unknown>[] = [];
                    for (let ti = 0; ti < maxPrefixNeeded; ti++) {
                      const txObj = rawTxs[ti];
                      if (txObj && typeof txObj === "object" && typeof txObj.from === "string") {
                        serializedPrefixCalls.push(rawBlockTxToSimCall(txObj));
                      }
                    }
                    const blkGasLim =
                      typeof fullBlk?.gasLimit === "string"
                        ? BigInt(fullBlk.gasLimit)
                        : preGasLim > 0n
                          ? preGasLim
                          : 36_000_000n;
                    const intraBlockOverrides: Record<string, unknown> = {
                      number: typeof fullBlk?.number === "string" ? fullBlk.number : `0x${bHist.toString(16)}`,
                      time: typeof fullBlk?.timestamp === "string" ? fullBlk.timestamp : `0x${postTs.toString(16)}`,
                      gasLimit: `0x${(blkGasLim + 20_000_000n).toString(16)}`,
                      baseFeePerGas:
                        typeof fullBlk?.baseFeePerGas === "string"
                          ? fullBlk.baseFeePerGas
                          : histBlockOverrides.baseFeePerGas,
                      ...(typeof fullBlk?.miner === "string" && /^0x[0-9a-fA-F]{40}$/.test(fullBlk.miner)
                        ? { feeRecipient: fullBlk.miner.toLowerCase() }
                        : {}),
                      ...(typeof fullBlk?.mixHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(fullBlk.mixHash)
                        ? { prevRandao: fullBlk.mixHash.toLowerCase() }
                        : {}),
                    };
                    const simWithIntraPrefix = async (
                      prefixLen: number,
                      trailingCalls: readonly Record<string, unknown>[],
                      stateOverrides?: Record<string, unknown>,
                    ): Promise<Array<{ status: string; returnData: string; logs?: any[] }>> => {
                      const prefixSlice = serializedPrefixCalls.slice(0, prefixLen);
                      const combinedCalls = [...prefixSlice, ...trailingCalls];
                      const resp = await simSem(() =>
                        withGentleRetry(async () => {
                          const r = await postJsonRpc(
                            config.rpcUrl,
                            {
                              jsonrpc: "2.0",
                              id: 1,
                              method: "eth_simulateV1",
                              params: [
                                {
                                  blockStateCalls: [
                                    {
                                      blockOverrides: intraBlockOverrides,
                                      ...(stateOverrides ? { stateOverrides } : {}),
                                      calls: combinedCalls,
                                    },
                                  ],
                                  validation: false,
                                  traceTransfers: false,
                                  returnFullTransactions: false,
                                },
                                { blockHash: preHash, requireCanonical: true },
                              ],
                            },
                            AbortSignal.timeout(35_000),
                          );
                          const body = r.body as any;
                          if (r.statusCode === 429 || r.statusCode >= 500 || isRpcThrottleError(body?.error)) {
                            throw Object.assign(new Error(String(body?.error?.message ?? `HTTP ${r.statusCode}`)), {
                              statusCode: r.statusCode,
                            });
                          }
                          if (r.statusCode < 200 || r.statusCode >= 300 || body?.error) {
                            throw new Error(String(body?.error?.message ?? `eth_simulateV1 HTTP ${r.statusCode}`));
                          }
                          return r;
                        }, histSimHooks),
                      );
                      const allRes = ((resp.body as any)?.result?.[0]?.calls ?? []) as Array<{
                        status: string;
                        returnData: string;
                        logs?: any[];
                      }>;
                      return allRes.length >= prefixSlice.length ? allRes.slice(prefixSlice.length) : [];
                    };

                    if (witnessIdx > 0 && serializedPrefixCalls.length >= witnessIdx) {
                      simIntraPreWitness = (trailingCalls, stateOverrides) =>
                        simWithIntraPrefix(witnessIdx, trailingCalls, stateOverrides);
                      for (const testInAmt of testHistAmounts) {
                        const histFund = await prepareStageFBotVmFunding(preHash, testInAmt, histFundingCache);
                        if (histFund === null) continue;
                        for (const prog of work.targetPrograms) {
                          const fh = keccak256(toUtf8Bytes(`funnel-intra5a:${id}:${witness.txHash}:${testInAmt}`));
                          const rtProg = new RuntimeAmountProgram().run(withRuntimeHopContext(0, fh, prog), 0, 1);
                          const callHex = buildExecuteCalldata(runtimeProgramScript(rtProg.bytes(), testInAmt));
                          const rIntraPre = await simIntraPreWitness(
                            [
                              { from: execId.transactionOrigin, to: balTarget, data: balData, gas: "0x30d40", gasPrice: "0x0" },
                              ...histFund.prependCalls,
                              { from: execId.transactionOrigin, to: execId.executor, data: callHex, gas: "0x989680", gasPrice: "0x0" },
                              { from: execId.transactionOrigin, to: balTarget, data: balData, gas: "0x30d40", gasPrice: "0x0" },
                            ],
                            {
                              ...histFund.overrides,
                              [execId.transactionOrigin]: { balance: "0x21e19e0c9bab2400000" },
                              [execId.executor]: {
                                ...((histFund.overrides[execId.executor] as Record<string, unknown> | undefined) ?? {}),
                                balance: isNatIn ? toBeHex(testInAmt) : "0x0",
                                code: executorRuntimeCode.code,
                              },
                            },
                          );
                          if (rIntraPre.length >= 3 && rIntraPre.every((c) => c?.status === "0x1")) {
                            const outDelta = BigInt(rIntraPre.at(-1)!.returnData) - BigInt(rIntraPre[0]!.returnData);
                            if (outDelta > 0n) {
                              const anchorAlsoOk = await verifyAnchorBotVmAtAmount(prog, testInAmt);
                              outcomes.set(
                                id,
                                anchorAlsoOk
                                  ? {
                                      kind: "exclude",
                                      reason: "above-reference-notional-floor",
                                      detail: `BotVM succeeded at anchor at higher notional ${testInAmt} (> 0.02 WETH reference)`,
                                    }
                                  : {
                                      kind: "exclude",
                                      reason: "pool-inactive-at-anchor",
                                      detail: `BotVM intra-block pre-witness passed at historical block ${bHist} (txIndex=${witnessIdx}, ${witness.txHash.slice(0, 10)})`,
                                    },
                              );
                              return;
                            }
                          }
                        }
                      }
                      if (!outcomes.has(id) && work.prefixLegs.length > 0) {
                        for (const prog of work.targetPrograms) {
                          const inp = makeInput(work, prog, stepSchedules[wi]!.round1);
                          const comp = compileStartupPrefix(inp, execId.executor);
                          const scriptBytes = getBytes(comp.scriptHex);
                          const calldata = canUseRawExecuteCalldata(scriptBytes)
                            ? buildRawExecuteCalldata(scriptBytes)
                            : buildExecuteCalldata(scriptBytes);
                          const rPref = await simIntraPreWitness(
                            [{ from: execId.transactionOrigin, to: execId.executor, data: calldata, gas: "0x989680", gasPrice: "0x0" }],
                            {
                              [execId.transactionOrigin]: { balance: "0x21e19e0c9bab2400000" },
                              [execId.executor]: { balance: "0x21e19e0c9bab2400000", code: executorRuntimeCode.code },
                              [comp.recorder]: { code: comp.recorderCode },
                            },
                          );
                          if (rPref[0]?.status === "0x1") {
                            try {
                              const recs = startupPrefixReceipts(rPref[0].logs ?? [], comp);
                              if ((recs.at(-1)?.amountOut ?? 0n) > 0n) {
                                outcomes.set(id, {
                                  kind: "exclude",
                                  reason: "pool-inactive-at-anchor",
                                  detail: `BotVM intra-block prefix passed at historical block ${bHist} (txIndex=${witnessIdx})`,
                                });
                                return;
                              }
                            } catch {}
                          }
                        }
                      }
                    }

                    // Intra-block post-witness fallback (prefix 0..witnessIdx inside block B_hist):
                    // handles witness tx_k that itself activated/seeded the pool within B_hist only.
                    if (!outcomes.has(id) && serializedPrefixCalls.length >= witnessIdx + 1) {
                      const intraPostAmt = histAmtIn > 1000n ? histAmtIn / 100n : histAmtIn;
                      const intraPostFund =
                        (postHash ? await prepareStageFBotVmFunding(postHash, intraPostAmt, sharedFundingCache) : null) ??
                        (await prepareStageFBotVmFunding(preHash, intraPostAmt, histFundingCache));
                      if (intraPostFund !== null) {
                        for (const prog of work.targetPrograms) {
                          const fh = keccak256(toUtf8Bytes(`funnel-intra5b:${id}:${witness.txHash}`));
                          const rtProg = new RuntimeAmountProgram().run(withRuntimeHopContext(0, fh, prog), 0, 1);
                          const callHex = buildExecuteCalldata(runtimeProgramScript(rtProg.bytes(), intraPostAmt));
                          const rIntraPost = await simWithIntraPrefix(
                            witnessIdx + 1,
                            [
                              { from: execId.transactionOrigin, to: balTarget, data: balData, gas: "0x30d40", gasPrice: "0x0" },
                              ...intraPostFund.prependCalls,
                              { from: execId.transactionOrigin, to: execId.executor, data: callHex, gas: "0x989680", gasPrice: "0x0" },
                              { from: execId.transactionOrigin, to: balTarget, data: balData, gas: "0x30d40", gasPrice: "0x0" },
                            ],
                            {
                              ...intraPostFund.overrides,
                              [execId.transactionOrigin]: { balance: "0x21e19e0c9bab2400000" },
                              [execId.executor]: {
                                ...((intraPostFund.overrides[execId.executor] as Record<string, unknown> | undefined) ?? {}),
                                balance: isNatIn ? toBeHex(intraPostAmt) : "0x0",
                                code: executorRuntimeCode.code,
                              },
                            },
                          );
                          if (rIntraPost.length >= 3 && rIntraPost.every((c) => c?.status === "0x1")) {
                            if (BigInt(rIntraPost.at(-1)!.returnData) - BigInt(rIntraPost[0]!.returnData) > 0n) {
                              const anchorAlsoOk = await verifyAnchorBotVmAtAmount(prog, intraPostAmt);
                              outcomes.set(
                                id,
                                anchorAlsoOk
                                  ? {
                                      kind: "exclude",
                                      reason: "above-reference-notional-floor",
                                      detail: `BotVM succeeded at anchor at higher notional ${intraPostAmt} (> 0.02 WETH reference)`,
                                    }
                                  : {
                                      kind: "exclude",
                                      reason: "pool-inactive-at-anchor",
                                      detail: `BotVM intra-block post-witness passed at historical block ${bHist} (txIndex=${witnessIdx}, ${witness.txHash.slice(0, 10)})`,
                                    },
                              );
                              return;
                            }
                          }
                        }
                      }
                    }
                  }
                }

                // Step 3.2: B_hist Caller-Identity Differential Probe (0-prefix top-of-block, then intra-block pre-witness fallback)
                const resolvedAtTop = await runCallerDifferentialAtHist(
                  e,
                  witness,
                  srcPost ?? src,
                  simAtPreBlock,
                  histFundingCache,
                  tokIn,
                  histAmtIn,
                  true,
                );
                if (!resolvedAtTop && !outcomes.has(id) && simIntraPreWitness) {
                  await runCallerDifferentialAtHist(
                    e,
                    witness,
                    srcPost ?? src,
                    simIntraPreWitness,
                    histFundingCache,
                    tokIn,
                    histAmtIn,
                    true,
                  );
                }
              } catch {
                // Leave unresolved -> strict FAIL gap below
              } finally {
                markStageFDone();
              }
            }),
          ),
          ...activeIntakeStageF.map((req) =>
            histSem(async () => {
              try {
                const e = req.edge;
                const witness = lookupWitness(e);
                if (!witness?.txHash) return;
                const src = await loadOrFetchStageFWitnessSource({
                  txHash: witness.txHash,
                  needCallTrace: witness.callPath !== "",
                  sourceStore: config.witnessSourceStore,
                  fetchTx: getTxCached,
                  fetchBlock: getBlockCached,
                  fetchCallTrace,
                });
                if (!src) return;
                const bHist = src.bHist;
                const preHash = src.blockContext.parentBlockHash;
                const preTs = src.blockContext.parentTimestamp ?? 0;
                const preGasLim = BigInt(src.blockContext.parentGasLimit ?? "30000000");
                const preBaseFee = BigInt(src.blockContext.parentBaseFeePerGas ?? "1000000000");
                const histBlockOverrides = {
                  number: `0x${bHist.toString(16)}`,
                  time: `0x${(preTs + 12).toString(16)}`,
                  gasLimit: `0x${(preGasLim > 0n ? preGasLim : 30_000_000n).toString(16)}`,
                  baseFeePerGas: `0x${(preBaseFee > 0n ? preBaseFee : 1_000_000_000n).toString(16)}`,
                };
                const simAtPreBlock = async (
                  calls: readonly Record<string, unknown>[],
                  stateOverrides?: Record<string, unknown>,
                ): Promise<Array<{ status: string; returnData: string; logs?: any[] }>> => {
                  const resp = await simSem(() =>
                    withGentleRetry(async () => {
                      const r = await postJsonRpc(
                        config.rpcUrl,
                        {
                          jsonrpc: "2.0",
                          id: 1,
                          method: "eth_simulateV1",
                          params: [
                            {
                              blockStateCalls: [
                                {
                                  blockOverrides: histBlockOverrides,
                                  ...(stateOverrides ? { stateOverrides } : {}),
                                  calls,
                                },
                              ],
                              validation: false,
                              traceTransfers: false,
                              returnFullTransactions: false,
                            },
                            { blockHash: preHash, requireCanonical: true },
                          ],
                        },
                        AbortSignal.timeout(30_000),
                      );
                      const body = r.body as any;
                      if (r.statusCode === 429 || r.statusCode >= 500 || isRpcThrottleError(body?.error)) {
                        throw Object.assign(new Error(String(body?.error?.message ?? `HTTP ${r.statusCode}`)), {
                          statusCode: r.statusCode,
                        });
                      }
                      if (r.statusCode < 200 || r.statusCode >= 300 || body?.error) {
                        throw new Error(String(body?.error?.message ?? `eth_simulateV1 HTTP ${r.statusCode}`));
                      }
                      return r;
                    }, histSimHooks),
                  );
                  return ((resp.body as any)?.result?.[0]?.calls ?? []) as Array<{ status: string; returnData: string; logs?: any[] }>;
                };
                const histAmtIn =
                  witness.amountPayerInRaw && /^\d+$/.test(witness.amountPayerInRaw) && BigInt(witness.amountPayerInRaw) > 0n
                    ? BigInt(witness.amountPayerInRaw)
                    : 1_000_000n;
                const resolvedIntakeTop = await runCallerDifferentialAtHist(
                  e,
                  witness,
                  src,
                  simAtPreBlock,
                  sharedFundingCache,
                  e.tokenIn.toLowerCase(),
                  histAmtIn,
                  true,
                );
                if (!resolvedIntakeTop && !outcomes.has(e.candidateInstanceKey)) {
                  const simIntraIntake = await buildIntraPreWitnessSim({
                    bHist,
                    preHash,
                    preGasLim,
                    fallbackBaseFeeHex: histBlockOverrides.baseFeePerGas,
                    fallbackTs: preTs + 12,
                    witnessTxHash: witness.txHash,
                    fallbackTxIndex: src.tx.transactionIndex,
                  });
                  if (simIntraIntake) {
                    await runCallerDifferentialAtHist(
                      e,
                      witness,
                      src,
                      simIntraIntake,
                      sharedFundingCache,
                      e.tokenIn.toLowerCase(),
                      histAmtIn,
                      true,
                    );
                  }
                }
              } catch {
                // Keep default intake-unavailable gap
              } finally {
                markStageFDone();
              }
            }),
          ),
        ]);
      }

      for (const wi of stageFIndices) {
        const id = preparedWork[wi]!.req.edge.candidateInstanceKey;
        if (outcomes.has(id)) continue;
        const stageDReason = stageDRevertReasonById.get(id);
        if (stageDReason) {
          outcomes.set(id, {
            kind: "gap",
            category: "external-call-revert",
            revertSummary: stageDReason,
            detail: stageDReason,
          });
        } else {
          const finalCheck = classifyBatchProbeResults({
            selectorQuotedCount: preparedWork[wi]!.req.selectorQuotedCount,
            targetHop: preparedWork[wi]!.prefixLegs.length,
            variantOutcomes: variantsByWork.get(wi) ?? [],
          });
          outcomes.set(
            id,
            finalCheck.resolved?.kind === "gap"
              ? finalCheck.resolved
              : { kind: "gap", category: "external-call-revert", revertSummary: "unattributed-revert", detail: "unattributed-revert" },
          );
        }
      }

      return outcomes;
    },
  };

  return { classifier, destroy: () => provider.destroy() };
}

/** Main orchestrator combining Ruler 1 (graph physics), standing exclusion store (`常态表`),
 * and optional Rulers 2/3 live RPC verification for cache misses. */
export async function analyzeQuotedEdgeFunnel(input: {
  readonly edges: readonly FunnelEdgeInput[];
  readonly continuation: OfflineContinuationSnapshot;
  readonly selectorDefinitions: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  readonly store: QuotedEdgeExclusionStore;
  readonly classifier?: OnChainClassifier;
  readonly maxCacheAgeBlocks?: number;
}): Promise<QuotedEdgeFunnelReport> {
  const startedTotal = performance.now();
  const prunedQuoted = input.store.pruneQuoted(new Set(input.continuation.quotedRows.keys()));
  const initialSize = input.store.size;

  const startedGraph = performance.now();
  const graph = classifyGraphPhysics({
    edges: input.edges,
    continuation: input.continuation,
  });
  const graphMs = Math.round(performance.now() - startedGraph);

  interface SelectorAccumulator {
    discovered: number;
    quoted: number;
    excluded: Record<ObjectiveExclusionReason, number>;
    cacheHits: number;
    freshProbed: number;
    gap: Record<GapCategory, number>;
  }
  const bySelector = new Map<string, SelectorAccumulator>();
  const ensureSel = (selector: string): SelectorAccumulator => {
    const sel = selector.toLowerCase();
    let acc = bySelector.get(sel);
    if (!acc) {
      acc = {
        discovered: 0,
        quoted: 0,
        excluded: emptyExclusionCounts(),
        cacheHits: 0,
        freshProbed: 0,
        gap: emptyGapCounts(),
      };
      bySelector.set(sel, acc);
    }
    return acc;
  };
  for (const selector of input.selectorDefinitions.keys()) ensureSel(selector);

  const edgeById = new Map(input.edges.map((e) => [e.candidateInstanceKey, e]));
  for (const edge of input.edges) {
    ensureSel(edge.selector).discovered++;
  }
  for (const edge of graph.quoted) {
    ensureSel(edge.selector).quoted++;
  }
  const objectiveExcludedEdgeIds = new Set<string>();
  for (const [id, ex] of graph.excluded) {
    const edge = edgeById.get(id);
    if (edge) {
      ensureSel(edge.selector).excluded[ex.reason]++;
      objectiveExcludedEdgeIds.add(id);
    }
  }
  const rescuableConflictIds = new Set<string>(graph.rescuableMultihopConflict.keys());
  if (!input.classifier) {
    for (const id of rescuableConflictIds) {
      const edge = edgeById.get(id);
      if (edge) ensureSel(edge.selector).gap["rescuable-multihop-conflict"]++;
    }
  }

  const startedCache = performance.now();
  const uncachedRequests: OnChainTargetRequest[] = [];
  const candidateProbeTargets: ReadonlyArray<readonly [string, { readonly prefixPath: readonly QuotedRowInfo[] }]> =
    input.classifier
      ? [...graph.fundedTargets.entries(), ...graph.rescuableMultihopConflict.entries()]
      : [...graph.fundedTargets.entries()];
  for (const [id, { prefixPath }] of candidateProbeTargets) {
    const edge = edgeById.get(id)!;
    const sel = edge.selector.toLowerCase();
    const acc = ensureSel(sel);
    const def = input.selectorDefinitions.get(sel);
    if (def) {
      const hit = input.store.getValidExclusion(def, id, {
        isCurrentlyQuoted: false,
        currentBlock: input.continuation.source.number,
        ...(input.maxCacheAgeBlocks !== undefined ? { maxAgeBlocks: input.maxCacheAgeBlocks } : {}),
      });
      if (hit) {
        acc.excluded[hit.reason]++;
        acc.cacheHits++;
        objectiveExcludedEdgeIds.add(id);
        continue;
      }
    }
    uncachedRequests.push({
      edge,
      prefixPath,
      selectorQuotedCount: acc.quoted,
    });
  }
  const cacheMs = Math.round(performance.now() - startedCache);

  const startedProbe = performance.now();
  const revertGroups = new Map<string, { selector: string; revertSummary: string; count: number; pools: Set<string> }>();
  const intakeGroups = new Map<string, { selector: string; reason: string; count: number }>();
  const toRecord = new Map<string, QuotedEdgeExclusionEntry>();

  if (uncachedRequests.length > 0 && input.classifier) {
    const probeResults = await input.classifier.classifyTargets(uncachedRequests);
    for (const req of uncachedRequests) {
      const id = req.edge.candidateInstanceKey;
      const sel = req.edge.selector.toLowerCase();
      const acc = ensureSel(sel);
      acc.freshProbed++;
      const res = probeResults.get(id);
      if (!res) {
        acc.gap[rescuableConflictIds.has(id) ? "rescuable-multihop-conflict" : "external-call-revert"]++;
        continue;
      }
      if (res.kind === "exclude") {
        acc.excluded[res.reason]++;
        objectiveExcludedEdgeIds.add(id);
        const def = input.selectorDefinitions.get(sel);
        if (def && res.reason !== "partial-fill-shallow-depth") {
          toRecord.set(id, {
            selector: sel,
            reason: res.reason,
            definitionDigest: definitionExecutionDigest(def),
            verifiedBlock: input.continuation.source.number,
            verifiedBlockHash: input.continuation.source.hash,
            ...(res.detail ? { detail: res.detail } : {}),
          });
        }
      } else {
        const mappedCat: GapCategory =
          rescuableConflictIds.has(id) && res.category === "transient-recovered"
            ? "rescuable-multihop-conflict"
            : res.category;
        acc.gap[mappedCat]++;
        if (res.category === "external-call-revert") {
          const rs = res.revertSummary ?? res.detail ?? "unattributed-revert";
          const gk = `${sel}|${rs}`;
          let g = revertGroups.get(gk);
          if (!g) {
            g = { selector: sel, revertSummary: rs, count: 0, pools: new Set() };
            revertGroups.set(gk, g);
          }
          g.count++;
          if (g.pools.size < 5) g.pools.add(req.edge.poolAddress.toLowerCase());
        } else if (res.category === "intake-unavailable") {
          const reason = res.detail ?? "unmaterialized";
          const gk = `${sel}|${reason}`;
          let g = intakeGroups.get(gk);
          if (!g) {
            g = { selector: sel, reason, count: 0 };
            intakeGroups.set(gk, g);
          }
          g.count++;
        }
      }
    }
  } else {
    for (const req of uncachedRequests) {
      ensureSel(req.edge.selector).gap["unverified-no-rpc"]++;
    }
  }
  const newlyRecorded = input.store.recordBatch(toRecord, { updatedAtBlock: input.continuation.source.number });
  const probeMs = Math.round(performance.now() - startedProbe);

  const rows: SelectorFunnelGateRow[] = [];
  let totalDisc = 0;
  let totalQuoted = 0;
  let totalExcl = 0;
  const totalExclByReason = emptyExclusionCounts();
  let totalCacheHits = 0;
  let totalFreshProbed = 0;
  let totalGap = 0;
  const totalGapByCat = emptyGapCounts();

  for (const [selector, acc] of [...bySelector.entries()].sort(([, a], [, b]) => b.discovered - a.discovered)) {
    const objectiveExcluded = ALL_EXCLUSION_REASONS.reduce((sum, r) => sum + acc.excluded[r], 0);
    const effectiveUnquotedGap = ALL_GAP_CATEGORIES.reduce((sum, c) => sum + acc.gap[c], 0);
    const effectiveDenominator = acc.discovered - objectiveExcluded;
    assert.equal(
      acc.quoted + objectiveExcluded + effectiveUnquotedGap,
      acc.discovered,
      `conservation invariant violated for selector ${selector}`,
    );
    const rawQuotedPct = acc.discovered === 0 ? null : Number(((acc.quoted / acc.discovered) * 100).toFixed(2));
    const effectiveQuotedPct = effectiveDenominator === 0 ? null : Number(((acc.quoted / effectiveDenominator) * 100).toFixed(2));
    const status: SelectorFunnelGateRow["status"] =
      acc.discovered === 0
        ? "EMPTY"
        : acc.quoted === 0 && effectiveDenominator === 0 && effectiveUnquotedGap === 0
          ? "DEPLETED"
          : acc.quoted > 0 && effectiveDenominator > 0 && (effectiveQuotedPct ?? 0) >= ACCEPTANCE_GATE2_MIN_QUOTED_PCT
            ? "PASS"
            : "FAIL";
    rows.push({
      selector,
      discovered: acc.discovered,
      quoted: acc.quoted,
      rawQuotedPct,
      objectiveExcluded,
      excludedByReason: { ...acc.excluded },
      cacheHits: acc.cacheHits,
      freshProbed: acc.freshProbed,
      effectiveDenominator,
      effectiveQuotedPct,
      effectiveUnquotedGap,
      gapByCategory: { ...acc.gap },
      status,
    });
    totalDisc += acc.discovered;
    totalQuoted += acc.quoted;
    totalExcl += objectiveExcluded;
    for (const r of ALL_EXCLUSION_REASONS) totalExclByReason[r] += acc.excluded[r];
    totalCacheHits += acc.cacheHits;
    totalFreshProbed += acc.freshProbed;
    totalGap += effectiveUnquotedGap;
    for (const c of ALL_GAP_CATEGORIES) totalGapByCat[c] += acc.gap[c];
  }

  const effectiveDenominator = totalDisc - totalExcl;
  assert.equal(totalQuoted + totalExcl + totalGap, totalDisc, "global conservation invariant violated");
  assert.equal(objectiveExcludedEdgeIds.size, totalExcl, "objectiveExcludedEdgeIds size must match totalExcl");

  const topRevertGroups: RevertGroupSummary[] = [...revertGroups.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 40)
    .map((g) => ({ selector: g.selector, revertSummary: g.revertSummary, count: g.count, samplePools: [...g.pools] }));

  const topIntakeUnavailable: IntakeUnavailableSummary[] = [...intakeGroups.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 30);

  return {
    source: input.continuation.source,
    timingMs: { graphMs, cacheMs, probeMs, totalMs: Math.round(performance.now() - startedTotal) },
    cacheStats: {
      initialSize,
      prunedQuoted,
      hits: totalCacheHits,
      newlyRecorded,
      finalSize: input.store.size,
    },
    rows,
    totals: {
      enabledSelectors: bySelector.size,
      discovered: totalDisc,
      quoted: totalQuoted,
      rawQuotedPct: totalDisc === 0 ? 100 : Number(((totalQuoted / totalDisc) * 100).toFixed(2)),
      objectiveExcluded: totalExcl,
      excludedByReason: totalExclByReason,
      cacheHits: totalCacheHits,
      freshProbed: totalFreshProbed,
      effectiveDenominator,
      effectiveQuotedPct: effectiveDenominator === 0 ? 100 : Number(((totalQuoted / effectiveDenominator) * 100).toFixed(2)),
      effectiveUnquotedGap: totalGap,
      gapByCategory: totalGapByCat,
    },
    topRevertGroups,
    topIntakeUnavailable,
    objectiveExcludedEdgeIds,
  };
}
