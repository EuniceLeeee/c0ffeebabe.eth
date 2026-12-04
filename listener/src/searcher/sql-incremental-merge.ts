import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";
import { compileSqlExecutionParamPlan } from "./venues/selector-native-execution-param-plan.js";

const sha256 = (data: string | Buffer): string =>
  createHash("sha256").update(data).digest("hex");

export type HookDataState = "absent" | "uniform" | "nonuniform";
export type ParamConsensus = "not-declared" | "uniform" | "nonuniform";

export interface UpstreamEdgeExample {
  readonly txHash: string;
  readonly selectorTarget: string;
  readonly observedPoolAddress?: string | null;
  readonly callPath: string;
  readonly innerSwapPath: string | null;
  readonly hookData?: string | null;
  readonly receiptIndices: string;
  readonly evidence: string;
  readonly amountPoolOutRaw: string | null;
  readonly amountReceivedOutRaw: string | null;
  readonly amountVenueInRaw: string | null;
  readonly amountPayerInRaw: string | null;
  readonly conflictingFlow: {
    readonly tokenIn: string | null;
    readonly tokenOut: string | null;
    readonly evidence: string | null;
    readonly receiptIndices: string | null;
  } | null;
}

export interface UpstreamEdgeRow {
  readonly selector: string;
  readonly poolAddress: string;
  readonly poolId: string | null;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly callTarget?: string | null;
  readonly observedTargetSelector: boolean;
  readonly verified: boolean;
  readonly observations: string | number;
  readonly hookData?: string | null;
  readonly hookDataState?: HookDataState;
  readonly paramConsensus?: ParamConsensus;
  readonly executionParams?: string | null;
  readonly evidenceTypes: readonly string[];
  readonly example: UpstreamEdgeExample;
}

export interface SelectorIncrementalFingerprint {
  readonly selector: string;
  readonly definitionSha256: string;
  readonly discoverySha256: string;
  readonly paramPlanSha256?: string;
}

export interface IncrementalLedgerEntry {
  readonly key: string;
  readonly hookDataState: HookDataState;
}

/** Canonical sort key matching BigQuery `ORDER BY selector, poolAddress, poolId, tokenIn, tokenOut`
 * (`NULL` sorts before non-null strings) and `selector-independent-live-export.mjs` TSV order. */
export function upstreamEdgeSortKey(row: Pick<UpstreamEdgeRow, "selector" | "poolAddress" | "poolId" | "tokenIn" | "tokenOut">): string {
  return [
    row.selector.toLowerCase(),
    row.poolAddress.toLowerCase(),
    row.poolId == null ? "" : row.poolId.toLowerCase(),
    row.tokenIn.toLowerCase(),
    row.tokenOut.toLowerCase(),
  ].join("\t");
}

export function compareUpstreamEdgeKeys(a: UpstreamEdgeRow, b: UpstreamEdgeRow): number {
  const ka = upstreamEdgeSortKey(a);
  const kb = upstreamEdgeSortKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/** Infer `HookDataState` when bootstrapping from a pre-ledger `edges.json`. */
export function inferHookDataState(
  row: UpstreamEdgeRow,
  priorState?: HookDataState,
): HookDataState {
  if (row.hookDataState) return row.hookDataState;
  if (priorState) return priorState;
  if (typeof row.hookData === "string") return "uniform";
  if (typeof row.example?.hookData === "string") return "nonuniform";
  return "absent";
}

function mergeHookData(
  aVal: string | null | undefined,
  aState: HookDataState,
  bVal: string | null | undefined,
  bState: HookDataState,
): { hookData: string | null; hookDataState: HookDataState } {
  if (aState === "nonuniform" || bState === "nonuniform") {
    return { hookData: null, hookDataState: "nonuniform" };
  }
  if (aState === "absent" && bState === "absent") {
    return { hookData: null, hookDataState: "absent" };
  }
  if (aState === "absent") {
    assert.equal(typeof bVal, "string", "uniform hookData state requires string value");
    return { hookData: bVal!, hookDataState: "uniform" };
  }
  if (bState === "absent") {
    assert.equal(typeof aVal, "string", "uniform hookData state requires string value");
    return { hookData: aVal!, hookDataState: "uniform" };
  }
  assert(typeof aVal === "string" && typeof bVal === "string", "uniform hookData requires string values");
  if (aVal === bVal) {
    return { hookData: aVal, hookDataState: "uniform" };
  }
  return { hookData: null, hookDataState: "nonuniform" };
}

function rewriteUniformExecutionParamsDigest(
  rawParams: string | null | undefined,
  targetDigest: string | undefined,
): string | null | undefined {
  if (typeof rawParams !== "string" || !targetDigest) return rawParams;
  try {
    const parsed = JSON.parse(rawParams) as Record<string, unknown> | null;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.definitionSha256 === "string" &&
      parsed.definitionSha256 !== targetDigest
    ) {
      return JSON.stringify({ ...parsed, definitionSha256: targetDigest });
    }
  } catch {
    // Preserve unparseable raw strings so downstream assertions catch corruption
  }
  return rawParams;
}

function mergeParamEvidence(
  aConsensus: ParamConsensus | undefined,
  aParams: string | null | undefined,
  bConsensus: ParamConsensus | undefined,
  bParams: string | null | undefined,
  targetDigest?: string,
): { paramConsensus?: ParamConsensus; executionParams?: string | null } {
  if (aConsensus === undefined && bConsensus === undefined) return {};
  const ac: ParamConsensus = aConsensus ?? "not-declared";
  const bc: ParamConsensus = bConsensus ?? "not-declared";
  if (ac === "not-declared" && bc === "not-declared") {
    return { paramConsensus: "not-declared", executionParams: null };
  }
  if (ac === "uniform" && bc === "uniform") {
    assert(typeof aParams === "string" && typeof bParams === "string", "uniform paramConsensus requires executionParams JSON");
    const normA = rewriteUniformExecutionParamsDigest(aParams, targetDigest) ?? aParams;
    const normB = rewriteUniformExecutionParamsDigest(bParams, targetDigest) ?? bParams;
    if (sha256(normA) === sha256(normB)) {
      return { paramConsensus: "uniform", executionParams: normA };
    }
    return { paramConsensus: "nonuniform", executionParams: null };
  }
  return { paramConsensus: "nonuniform", executionParams: null };
}

/** Exact BigQuery `ORDER BY conflictingFlow.tokenIn IS NULL, txHash, callPath, receiptIndices`
 * tie-breaker (`FALSE` < `TRUE` in BigQuery Standard SQL, matching `0 < 1` in JS). */
export function compareExamples(a: UpstreamEdgeExample, b: UpstreamEdgeExample): number {
  const aNoConflict = a.conflictingFlow?.tokenIn == null ? 1 : 0;
  const bNoConflict = b.conflictingFlow?.tokenIn == null ? 1 : 0;
  if (aNoConflict !== bNoConflict) return aNoConflict - bNoConflict;
  if (a.txHash !== b.txHash) return a.txHash < b.txHash ? -1 : 1;
  if (a.callPath !== b.callPath) return a.callPath < b.callPath ? -1 : 1;
  if (a.receiptIndices !== b.receiptIndices) return a.receiptIndices < b.receiptIndices ? -1 : 1;
  return 0;
}

export function stripLedgerFields(row: UpstreamEdgeRow): Omit<UpstreamEdgeRow, "hookDataState"> {
  const { hookDataState: _ignored, ...clean } = row;
  return clean;
}

/** Merge two disjoint block-window edge sets `priorRows` and `deltaRows` into a
 * canonical sorted `edges.json` array plus updated `hookDataState` map.
 * Any selector in `replacedSelectors` drops its `priorRows` and uses `replacementRows` instead. */
export function mergeUpstreamEdgeRows(input: {
  readonly priorRows: readonly UpstreamEdgeRow[];
  readonly deltaRows: readonly UpstreamEdgeRow[];
  readonly priorHookStates?: ReadonlyMap<string, HookDataState>;
  readonly replacedSelectors?: ReadonlySet<string>;
  readonly replacementRows?: readonly UpstreamEdgeRow[];
  readonly currentDefinitionDigests?: ReadonlyMap<string, string>;
}): {
  readonly edges: readonly Omit<UpstreamEdgeRow, "hookDataState">[];
  readonly hookStates: Map<string, HookDataState>;
  readonly stats: {
    readonly retainedPriorRows: number;
    readonly deltaInputRows: number;
    readonly mergedExistingKeys: number;
    readonly newlyDiscoveredKeys: number;
    readonly replacedSelectorRows: number;
    readonly totalRows: number;
    readonly totalObservations: number;
  };
} {
  const replaced = input.replacedSelectors ?? new Set<string>();
  const byKey = new Map<string, { row: UpstreamEdgeRow; hookState: HookDataState }>();

  let retainedPriorRows = 0;
  for (const r of input.priorRows) {
    if (replaced.has(r.selector.toLowerCase())) continue;
    const k = upstreamEdgeSortKey(r);
    assert(!byKey.has(k), `duplicate prior upstream key: ${k}`);
    const hookState = inferHookDataState(r, input.priorHookStates?.get(k));
    byKey.set(k, { row: r, hookState });
    retainedPriorRows++;
  }

  let mergedExistingKeys = 0;
  let newlyDiscoveredKeys = 0;
  for (const d of input.deltaRows) {
    if (replaced.has(d.selector.toLowerCase())) continue;
    const k = upstreamEdgeSortKey(d);
    const dHookState = inferHookDataState(d);
    const existing = byKey.get(k);
    if (!existing) {
      byKey.set(k, { row: d, hookState: dHookState });
      newlyDiscoveredKeys++;
      continue;
    }
    mergedExistingKeys++;
    const a = existing.row;
    const obsA = Number(a.observations);
    const obsB = Number(d.observations);
    assert(Number.isSafeInteger(obsA) && obsA > 0 && Number.isSafeInteger(obsB) && obsB > 0, "invalid observation count");
    const callTarget =
      a.callTarget != null && d.callTarget != null && a.callTarget.toLowerCase() === d.callTarget.toLowerCase()
        ? a.callTarget.toLowerCase()
        : null;
    const { hookData, hookDataState } = mergeHookData(a.hookData, existing.hookState, d.hookData, dHookState);
    const targetDefDigest = input.currentDefinitionDigests?.get(a.selector.toLowerCase());
    const paramMerged = mergeParamEvidence(a.paramConsensus, a.executionParams, d.paramConsensus, d.executionParams, targetDefDigest);
    const evidenceTypes = [...new Set([...a.evidenceTypes, ...d.evidenceTypes])].sort();
    const example = compareExamples(a.example, d.example) <= 0 ? a.example : d.example;

    const mergedRow: UpstreamEdgeRow = {
      selector: a.selector.toLowerCase(),
      poolAddress: a.poolAddress.toLowerCase(),
      poolId: a.poolId == null ? null : a.poolId.toLowerCase(),
      tokenIn: a.tokenIn.toLowerCase(),
      tokenOut: a.tokenOut.toLowerCase(),
      ...(a.callTarget !== undefined || d.callTarget !== undefined ? { callTarget } : {}),
      observedTargetSelector: true,
      verified: false,
      observations: String(obsA + obsB),
      ...(a.hookData !== undefined || d.hookData !== undefined ? { hookData } : {}),
      ...paramMerged,
      evidenceTypes,
      example,
    };
    byKey.set(k, { row: mergedRow, hookState: hookDataState });
  }

  let replacedSelectorRows = 0;
  for (const r of input.replacementRows ?? []) {
    assert(replaced.has(r.selector.toLowerCase()), `unexpected replacement row for unchanged selector ${r.selector}`);
    const k = upstreamEdgeSortKey(r);
    assert(!byKey.has(k), `duplicate replacement upstream key: ${k}`);
    byKey.set(k, { row: r, hookState: inferHookDataState(r) });
    replacedSelectorRows++;
  }

  const sortedEntries = [...byKey.entries()].sort(([ka], [kb]) => (ka < kb ? -1 : ka > kb ? 1 : 0));
  const hookStates = new Map<string, HookDataState>();
  const edges: Omit<UpstreamEdgeRow, "hookDataState">[] = [];
  let totalObservations = 0;
  for (const [k, { row, hookState }] of sortedEntries) {
    hookStates.set(k, hookState);
    const targetDefDigest = input.currentDefinitionDigests?.get(row.selector.toLowerCase());
    const syncedExecutionParams =
      row.paramConsensus === "uniform" && targetDefDigest
        ? rewriteUniformExecutionParamsDigest(row.executionParams, targetDefDigest)
        : row.executionParams;
    const clean = stripLedgerFields({
      ...row,
      ...(row.executionParams !== undefined ? { executionParams: syncedExecutionParams } : {}),
      observations: String(row.observations),
    });
    totalObservations += Number(clean.observations);
    edges.push(clean);
  }

  return {
    edges,
    hookStates,
    stats: {
      retainedPriorRows,
      deltaInputRows: input.deltaRows.length,
      mergedExistingKeys,
      newlyDiscoveredKeys,
      replacedSelectorRows,
      totalRows: edges.length,
      totalObservations,
    },
  };
}

export interface RawFundingWitnessRow {
  readonly offerKey?: string | null;
  readonly asset?: string | null;
  readonly failure?: string | null;
  readonly provider: string;
  readonly selector: string;
  readonly callback: string;
  readonly block_number: number | string;
  readonly block_hash: string;
  readonly tx_hash: string;
  readonly transaction_index: number | string;
  readonly trace_address: string;
  readonly callback_path: string | null;
  readonly input?: string;
  readonly observations: number | string;
}

function fundingPartitionKey(r: RawFundingWitnessRow): string {
  const failure = r.failure ?? null;
  return JSON.stringify([
    r.offerKey ?? null,
    failure,
    failure === null ? null : r.provider.toLowerCase(),
    failure === null ? null : r.selector.toLowerCase(),
  ]);
}

/** Matches BigQuery `ORDER BY block_number DESC, transaction_index DESC, trace_address ASC` (`ROW_NUMBER() = 1`). */
function isNewerFundingWitness(candidate: RawFundingWitnessRow, incumbent: RawFundingWitnessRow): boolean {
  const bnA = Number(candidate.block_number);
  const bnB = Number(incumbent.block_number);
  if (bnA !== bnB) return bnA > bnB;
  const tiA = Number(candidate.transaction_index);
  const tiB = Number(incumbent.transaction_index);
  if (tiA !== tiB) return tiA > tiB;
  const taA = String(candidate.trace_address ?? "");
  const taB = String(incumbent.trace_address ?? "");
  return taA < taB;
}

function normalizeFundingWitnessShape(item: RawFundingWitnessRow, observations: number): RawFundingWitnessRow {
  if (item.failure == null) {
    const { failure: _omitFailure, ...offer } = item;
    return {
      ...offer,
      block_number: Number(item.block_number),
      transaction_index: Number(item.transaction_index),
      observations,
    };
  }
  const { offerKey: _omitOffer, asset: _omitAsset, input: _omitInput, ...failureRow } = item;
  return {
    ...failureRow,
    failure: item.failure,
    block_number: Number(item.block_number),
    transaction_index: Number(item.transaction_index),
    observations,
  };
}

/** Merge prior `funding.json` (`rows` + `failures`) with delta SQL funding rows
 * over `[old.toBlock + 1, target.toBlock]`, producing exact SQL-equivalent output
 * sorted by `ORDER BY failure, offerKey, provider, selector`. */
export function mergeRawFundingRows(
  priorRows: readonly RawFundingWitnessRow[],
  deltaRows: readonly RawFundingWitnessRow[],
): RawFundingWitnessRow[] {
  const byKey = new Map<string, RawFundingWitnessRow>();
  for (const item of [...priorRows, ...deltaRows]) {
    const k = fundingPartitionKey(item);
    const cur = byKey.get(k);
    if (!cur) {
      byKey.set(k, normalizeFundingWitnessShape(item, Number(item.observations)));
      continue;
    }
    const totalObs = Number(cur.observations) + Number(item.observations);
    const winner = isNewerFundingWitness(item, cur) ? item : cur;
    byKey.set(k, normalizeFundingWitnessShape(winner, totalObs));
  }

  return [...byKey.values()].sort((a, b) => {
    const fa = a.failure ?? "";
    const fb = b.failure ?? "";
    if ((a.failure == null) !== (b.failure == null)) return a.failure == null ? -1 : 1;
    if (fa !== fb) return fa < fb ? -1 : 1;
    const oa = a.offerKey ?? "";
    const ob = b.offerKey ?? "";
    if (oa !== ob) return oa < ob ? -1 : 1;
    if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
    return a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0;
  });
}

/** Compute per-selector fingerprints (`definitionSha256` + `discoverySha256`) so
 * incremental updates detect any changed `discover.mjs` / `edge-discovery.json` / `.program.json`
 * and refresh only those changed selectors while scanning only delta blocks for all others. */
export function computeSelectorIncrementalFingerprints(
  definitions: readonly SelectorNativeExecutionDefinition[],
  repoRoot: string,
): Map<string, SelectorIncrementalFingerprint> {
  const out = new Map<string, SelectorIncrementalFingerprint>();
  const livePhysicsPath = path.join(repoRoot, "listener/src/searcher/live-conversion-physics.mjs");
  const fallbackPhysicsPath = path.join(repoRoot, "listener/src/searcher/physical-non-conversion-core.mjs");
  const physicalCoreSha = fs.existsSync(livePhysicsPath)
    ? sha256(fs.readFileSync(livePhysicsPath))
    : fs.existsSync(fallbackPhysicsPath)
      ? sha256(fs.readFileSync(fallbackPhysicsPath))
      : null;
  const discRuntimeRelPaths = [
    "scripts/selector-family-event-discovery.mjs",
    "scripts/selector-discovery/hex.mjs",
    "scripts/selector-discovery/settlement.mjs",
    "scripts/selector-discovery/engines.mjs",
    "scripts/selector-direct-f3/receipt-call-owners.mjs",
    "scripts/selector-family-discovery-compose.mjs",
  ];
  const discRuntimeParts: string[] = [];
  for (const rel of discRuntimeRelPaths) {
    const p = path.join(repoRoot, rel);
    if (fs.existsSync(p)) discRuntimeParts.push(sha256(fs.readFileSync(p)));
  }
  const eventDiscRuntimeSha = discRuntimeParts.length > 0 ? sha256(discRuntimeParts.join(":")) : null;
  for (const def of [...definitions].sort((a, b) => a.selector.localeCompare(b.selector))) {
    const selector = def.selector.toLowerCase();
    const definitionSha256 = sha256(JSON.stringify(def));
    const {
      programs: _omitPrograms,
      activation: _omitActivation,
      ...discoveryDefMeta
    } = def as unknown as Record<string, unknown>;
    const paramPlan = compileSqlExecutionParamPlan(def);
    const paramPlanSha256 = sha256(JSON.stringify({ meta: discoveryDefMeta, recipes: paramPlan.recipes }));
    const famDir = path.join(
      repoRoot,
      "listener/src/searcher/venues/selector-native",
      `selector-${selector.slice(2)}-family`,
    );
    const edgeDiscPath = path.join(famDir, "edge-discovery.json");
    const discMjsPath = path.join(famDir, "discover.mjs");
    const parts: string[] = [];
    if (fs.existsSync(edgeDiscPath)) {
      if (physicalCoreSha !== null) parts.push("physical-core:" + physicalCoreSha);
      parts.push("edge-discovery:" + sha256(fs.readFileSync(edgeDiscPath)));
      if (eventDiscRuntimeSha !== null) parts.push("event-discovery-runtime:" + eventDiscRuntimeSha);
    }
    if (fs.existsSync(discMjsPath)) parts.push("discover.mjs:" + sha256(fs.readFileSync(discMjsPath)));
    const discoverySha256 = sha256(parts.join("|"));
    out.set(selector, { selector, definitionSha256, discoverySha256, paramPlanSha256 });
  }
  return out;
}
