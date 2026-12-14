import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { deserialize } from "node:v8";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "./generated/production-family-entries.generated.js";
import { sqlSourceTemplateVariantId } from "./sql-trial-variant.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import type { CanonicalSource } from "./venues/adapter-request-program.js";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";
import { selectExecutionPrograms } from "./venues/selector-program-role.js";
import { selectorSourceGraphNomination } from "./venues/selector-source-graph.js";
import { issueDirectSelectorSourceIdentity } from "./venues/selector-source-identity.js";

export interface RealTxTraceFrame {
  readonly path: string;
  readonly ok: boolean;
  readonly kind: string;
  readonly sender: string;
  readonly target: string | null;
  readonly input: string;
  readonly value: string;
  readonly output: string | null;
}

export interface RealTxReceiptLog {
  readonly idx: number;
  readonly emitter: string;
  readonly topics: readonly string[];
  readonly data: string;
}

export interface FunnelRealTxSample {
  readonly txHash: string;
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly frames: readonly RealTxTraceFrame[];
  readonly logs: readonly RealTxReceiptLog[];
}

export interface ExternalSelectorTxCounts {
  readonly selectorTxCount?: number;
  readonly coveredTxCount?: number;
  readonly fullyCoveredTxCount?: number;
  readonly classifiedExcludedTxCount?: number;
  readonly selectorCallCount?: number;
  readonly preDedupDiscoveredCallCount?: number;
  readonly classifiedExcludedCallCount?: number;
  readonly classifiedExcludedByReason?: Readonly<Record<string, number>>;
  readonly uncoveredTargets?: readonly { readonly target: string; readonly count: number }[];
}

export interface ContinuationRowState {
  readonly status: string;
  readonly variantId?: string;
}

export interface DecodedContinuationState {
  readonly source: CanonicalSource;
  readonly rows: ReadonlyMap<string, ContinuationRowState>;
  readonly poolOriginVariants: ReadonlyMap<string, string | undefined>;
  readonly disabledEdgeIds: ReadonlySet<string>;
}

export interface VariantBreakdownRow {
  readonly programKey: string;
  readonly programId: string;
  readonly quotedCount: number;
}

export interface LazyIdentitySelectorUnavailableStats {
  readonly total: number;
  readonly staticFold: number;
  readonly missingBinding: number;
}

export interface ParsedLazyIdentityLog {
  readonly v4PoolKeysResolved: number;
  readonly unavailableBySelector: ReadonlyMap<string, LazyIdentitySelectorUnavailableStats>;
}

export interface SelectorFunnelRow {
  readonly selector: string;
  readonly programCount: number;
  // Segment A: pre-dedup call & transaction-level discovery coverage
  readonly selectorTxCount: number | null;
  readonly coveredTxCount: number | null;
  readonly fullyCoveredTxCount: number | null;
  readonly classifiedExcludedTxCount: number | null;
  readonly txCoveragePct: number | null;
  readonly selectorCallCount: number | null;
  readonly preDedupDiscoveredCallCount: number | null;
  readonly classifiedExcludedCallCount: number | null;
  readonly classifiedExcludedByReason: Readonly<Record<string, number>> | null;
  readonly callCoveragePct: number | null;
  readonly upstreamObservations: number | null;
  readonly preDedupParityOk: boolean | null;
  readonly topUncoveredTargets: readonly string[];
  // Segment B: deduplicated directed edge conversion
  readonly upstreamEdges: number | null;
  readonly discoveredEdges: number;
  readonly fundedEdges: number;
  readonly boundEdges: number;
  readonly quotedEdges: number;
  readonly unfundedGap: number;
  readonly bindRejectGap: number;
  readonly revertOrDisabledGap: number;
  readonly statusBreakdown: Readonly<Record<string, number>>;
  readonly variantBreakdown: readonly VariantBreakdownRow[];
}

export interface SelectorFunnelReport {
  readonly exportDir: string;
  readonly continuationDir: string | null;
  readonly continuationSourceBlock: number | null;
  readonly rows: readonly SelectorFunnelRow[];
  readonly totals: {
    readonly selectorTxCount: number | null;
    readonly coveredTxCount: number | null;
    readonly classifiedExcludedTxCount: number | null;
    readonly txCoveragePct: number | null;
    readonly selectorCallCount: number | null;
    readonly preDedupDiscoveredCallCount: number | null;
    readonly classifiedExcludedCallCount: number | null;
    readonly callCoveragePct: number | null;
    readonly upstreamObservations: number | null;
    readonly upstreamEdges: number | null;
    readonly discoveredEdges: number;
    readonly fundedEdges: number;
    readonly boundEdges: number;
    readonly quotedEdges: number;
    readonly unfundedGap: number;
    readonly bindRejectGap: number;
    readonly revertOrDisabledGap: number;
  };
}

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function readChecksummedV8<T>(filePath: string): T {
  const bytes = readFileSync(filePath);
  const digest = bytes.subarray(0, 64).toString();
  assert(bytes.length > 65 && bytes[64] === 10 && sha(bytes.subarray(65)) === digest,
    `continuation checksum mismatch: ${filePath}`);
  return deserialize(bytes.subarray(65)) as T;
}

/** Read and replay a continuation directory offline (no operator/identity lock needed). */
export function loadContinuationStateOffline(continuationDir: string): DecodedContinuationState {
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
    if (refs[refId] !== undefined) poolOrigins.set(key, [row, refs[refId]]);
  }
  for (const [key, row] of rows) {
    if (row.status === "quoted") poolOrigins.set(key, [row, undefined]);
  }
  const disabledInstances = new Set<string>(base.pricing.disabledInstances ?? []);

  const chain: Array<{ file: string; digest: string; sequence: number }> = [];
  let head = ptr.head;
  while (head) {
    const rec = readChecksummedV8<any>(join(continuationDir, head.file));
    chain.push(head);
    head = rec.previous;
  }
  for (const link of chain.reverse()) {
    const rec = readChecksummedV8<any>(join(continuationDir, link.file));
    const delta = rec.delta;
    if (delta.effective) {
      const edit = delta.effective;
      for (const key of edit.removals ?? []) { rows.delete(key); poolOrigins.delete(key); }
      for (const key of edit.dirtyUnfunded ?? []) { poolOrigins.delete(key); }
      for (const [key, row, ref] of edit.updates ?? []) {
        rows.set(key, row);
        if (row.status === "quoted") poolOrigins.set(key, [row, ref]);
        else if (row.status !== "missing-valuation") poolOrigins.delete(key);
      }
      effective = { ...effective, source: edit.source };
    }
    for (const id of delta.reopenedDisabled ?? []) disabledInstances.delete(id);
    for (const id of delta.disabled ?? []) disabledInstances.add(id);
  }

  const outRows = new Map<string, ContinuationRowState>();
  for (const [id, row] of rows) {
    outRows.set(id, {
      status: String(row.status),
      ...(row.executionVerification?.variantId ? { variantId: String(row.executionVerification.variantId) } : {}),
    });
  }
  const poolOriginVariants = new Map<string, string | undefined>();
  for (const [id, pair] of poolOrigins) {
    const row = Array.isArray(pair) ? pair[0] : pair;
    poolOriginVariants.set(id, row?.executionVerification?.variantId);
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
  const src = effective.source;
  return {
    source: { number: src.number, hash: src.hash, generation: src.generation },
    rows: outRows,
    poolOriginVariants,
    disabledEdgeIds,
  };
}

/** Count succeeded logical CALL frames targeting `selector` (one vote per tx). */
export function countValidSelectorCallFrames(
  frames: readonly RealTxTraceFrame[],
  selector: string,
): readonly RealTxTraceFrame[] {
  const sel = selector.toLowerCase();
  const byPath = new Map(frames.map(f => [f.path, f]));
  const chainSucceeded = (frame: RealTxTraceFrame): boolean => {
    let cur: RealTxTraceFrame | undefined = frame;
    while (cur) {
      if (!cur.ok || cur.kind === "staticcall") return false;
      if (cur.path === "") return true;
      const pos = cur.path.lastIndexOf(",");
      cur = byPath.get(pos < 0 ? "" : cur.path.slice(0, pos));
    }
    return false;
  };
  return frames.filter(f =>
    f.kind === "call" &&
    typeof f.target === "string" &&
    f.input.slice(0, 10).toLowerCase() === sel &&
    chainSucceeded(f),
  );
}

const CONTINUATION_STARTUP_PHASES = new Set([
  "new-logical-round",
  "native-binding-verified",
  "restored",
  "no-checkpoint-cold-start",
  "disabled-cold-start",
]);
const SQL_STARTUP_MARKER = "[searcher/sql-startup-intake] ";
const LIVE_CONTINUATION_MARKER = "[searcher/live-continuation] ";
const LAZY_IDENTITY_MARKER = "[searcher/sql-source-lazy-identity] ";

function parseMarkerJson(line: string, marker: string): Record<string, unknown> | null {
  const idx = line.indexOf(marker);
  if (idx < 0) return null;
  try {
    const parsed = JSON.parse(line.slice(idx + marker.length));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export function resolveLiveLogPath(continuationDir: string | null, runDir?: string | null): string | null {
  const candidates: string[] = [];
  if (runDir) candidates.push(join(runDir, "live.log"));
  if (continuationDir) {
    candidates.push(join(dirname(continuationDir), "..", "live.log"));
    candidates.push(join(dirname(continuationDir), "live.log"));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Parse `[searcher/sql-source-lazy-identity]` diagnostics from the latest run in `live.log`. */
export function parseLazyIdentityLiveLog(liveLogPath: string): ParsedLazyIdentityLog {
  let v4PoolKeysResolved = 0;
  const unavailableBySelector = new Map<string, { total: number; staticFold: number; missingBinding: number }>();

  const reset = () => {
    v4PoolKeysResolved = 0;
    unavailableBySelector.clear();
  };

  const feedLine = (line: string) => {
    if (line.includes(SQL_STARTUP_MARKER)) {
      reset();
      return;
    }
    const cont = parseMarkerJson(line, LIVE_CONTINUATION_MARKER);
    if (cont && typeof cont.phase === "string" && CONTINUATION_STARTUP_PHASES.has(cont.phase)) {
      reset();
      return;
    }
    const lazy = parseMarkerJson(line, LAZY_IDENTITY_MARKER);
    if (!lazy) return;
    if (typeof lazy.v4PoolKeysResolved === "number" && Number.isFinite(lazy.v4PoolKeysResolved) && lazy.v4PoolKeysResolved > 0) {
      v4PoolKeysResolved += lazy.v4PoolKeysResolved;
    }
    const bySel = lazy.unavailableBySelector;
    if (bySel && typeof bySel === "object" && !Array.isArray(bySel)) {
      for (const [rawSel, rawStats] of Object.entries(bySel as Record<string, unknown>)) {
        if (!rawStats || typeof rawStats !== "object" || Array.isArray(rawStats)) continue;
        const s = rawStats as Record<string, unknown>;
        const sel = rawSel.toLowerCase();
        const total = typeof s.total === "number" && Number.isFinite(s.total) && s.total > 0 ? s.total : 0;
        const staticFold = typeof s.staticFold === "number" && Number.isFinite(s.staticFold) && s.staticFold > 0 ? s.staticFold : 0;
        const missingBinding = typeof s.missingBinding === "number" && Number.isFinite(s.missingBinding) && s.missingBinding > 0 ? s.missingBinding : 0;
        if (total === 0 && staticFold === 0 && missingBinding === 0) continue;
        const cur = unavailableBySelector.get(sel) ?? { total: 0, staticFold: 0, missingBinding: 0 };
        cur.total += total;
        cur.staticFold += staticFold;
        cur.missingBinding += missingBinding;
        unavailableBySelector.set(sel, cur);
      }
    }
  };

  const fd = openSync(liveLogPath, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const decoder = new StringDecoder("utf8");
  let carry = "";
  try {
    for (;;) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      const text = carry + decoder.write(buf.subarray(0, bytesRead));
      const lines = text.split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) {
        if (line) feedLine(line);
      }
    }
    const tail = carry + decoder.end();
    if (tail) feedLine(tail);
  } finally {
    closeSync(fd);
  }
  return { v4PoolKeysResolved, unavailableBySelector };
}

function normalizeUnavailableBySelector(
  raw: ReadonlyMap<string, LazyIdentitySelectorUnavailableStats> | Readonly<Record<string, LazyIdentitySelectorUnavailableStats>>,
): Map<string, LazyIdentitySelectorUnavailableStats> {
  const out = new Map<string, LazyIdentitySelectorUnavailableStats>();
  const entries = raw instanceof Map ? [...raw.entries()] : Object.entries(raw);
  for (const [sel, stats] of entries) {
    out.set(sel.toLowerCase(), stats);
  }
  return out;
}

/** Compute strict 2-segment monotonic funnel per selector. */
export function buildSelectorFunnelReport(input: {
  readonly exportDir: string;
  readonly continuationDir: string | null;
  readonly definitions: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  readonly candidateEdges: readonly SqlPriceEdge[];
  readonly upstreamCountsBySelector?: ReadonlyMap<string, number>;
  readonly upstreamObservationsBySelector?: ReadonlyMap<string, number>;
  readonly txCoverageBySelector?: ReadonlyMap<string, ExternalSelectorTxCounts>;
  readonly programIdsBySelector?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly continuation?: DecodedContinuationState | null;
  readonly dummySource?: CanonicalSource;
  readonly liveLogPath?: string | null;
  readonly lazyIdentity?: ParsedLazyIdentityLog | null;
  readonly lazyIdentityUnavailableBySelector?:
    | ReadonlyMap<string, LazyIdentitySelectorUnavailableStats>
    | Readonly<Record<string, LazyIdentitySelectorUnavailableStats>>;
  readonly v4PoolKeysResolved?: number;
}): SelectorFunnelReport {
  const cont = input.continuation ?? null;
  let lazyIdentity: ParsedLazyIdentityLog | null = null;
  if (input.lazyIdentity !== undefined) {
    lazyIdentity = input.lazyIdentity;
  } else if (input.lazyIdentityUnavailableBySelector !== undefined || input.v4PoolKeysResolved !== undefined) {
    lazyIdentity = {
      v4PoolKeysResolved: input.v4PoolKeysResolved ?? 0,
      unavailableBySelector: input.lazyIdentityUnavailableBySelector
        ? normalizeUnavailableBySelector(input.lazyIdentityUnavailableBySelector)
        : new Map(),
    };
  } else {
    const resolvedLogPath = input.liveLogPath === undefined
      ? resolveLiveLogPath(input.continuationDir)
      : input.liveLogPath;
    if (resolvedLogPath && existsSync(resolvedLogPath)) {
      lazyIdentity = parseLazyIdentityLiveLog(resolvedLogPath);
    }
  }
  const source: CanonicalSource = cont?.source ?? input.dummySource ?? {
    number: 26_000_000,
    hash: "0x" + "11".repeat(32),
    generation: 26_000_000,
  };

  const uniqueEdgesById = new Map<string, SqlPriceEdge>();
  for (const edge of input.candidateEdges) {
    if (!uniqueEdgesById.has(edge.candidateInstanceKey)) {
      uniqueEdgesById.set(edge.candidateInstanceKey, edge);
    }
  }

  const edgesBySelector = new Map<string, SqlPriceEdge[]>();
  for (const edge of uniqueEdgesById.values()) {
    const sel = edge.selector.toLowerCase();
    const list = edgesBySelector.get(sel) ?? [];
    list.push(edge);
    edgesBySelector.set(sel, list);
  }

  const allSelectors = new Set<string>([
    ...input.definitions.keys(),
    ...edgesBySelector.keys(),
    ...(input.txCoverageBySelector?.keys() ?? []),
  ]);

  const rows: SelectorFunnelRow[] = [];
  for (const sel of [...allSelectors].sort()) {
    const def = input.definitions.get(sel);
    const edges = edgesBySelector.get(sel) ?? [];
    const execEntries = def ? selectExecutionPrograms(def) : [];
    const idMap = input.programIdsBySelector?.get(sel);
    const variantMeta = new Map<string, { programKey: string; programId: string }>();
    for (const entry of execEntries) {
      const id = idMap?.get(entry.programKey) ?? (entry.program as { id?: string }).id ?? entry.programKey.slice(0, 18);
      variantMeta.set(sqlSourceTemplateVariantId(entry.programKey), {
        programKey: entry.programKey,
        programId: id,
      });
    }

    const txCov = input.txCoverageBySelector?.get(sel);
    const selectorTxCount = txCov?.selectorTxCount ?? null;
    const coveredTxCount = txCov?.coveredTxCount ?? null;
    const fullyCoveredTxCount = txCov?.fullyCoveredTxCount ?? coveredTxCount;
    const classifiedExcludedTxCount = txCov?.classifiedExcludedTxCount ?? null;
    if (selectorTxCount !== null && coveredTxCount !== null) {
      assert(selectorTxCount >= coveredTxCount + (classifiedExcludedTxCount ?? 0),
        `Segment A violated on ${sel}: coveredTxCount (${coveredTxCount}) + excluded (${classifiedExcludedTxCount ?? 0}) > selectorTxCount (${selectorTxCount})`);
    }
    const txDenom = selectorTxCount !== null ? Math.max(0, selectorTxCount - (classifiedExcludedTxCount ?? 0)) : null;
    const txCoveragePct = selectorTxCount !== null && coveredTxCount !== null
      ? (selectorTxCount === 0 || txDenom === 0 ? 100 : Number(((coveredTxCount / txDenom!) * 100).toFixed(2)))
      : null;

    const upstreamObservations = input.upstreamObservationsBySelector?.get(sel) ?? null;
    const selectorCallCount = txCov?.selectorCallCount ?? null;
    const preDedupDiscoveredCallCount = txCov?.preDedupDiscoveredCallCount ?? upstreamObservations ?? null;
    const classifiedExcludedCallCount = txCov?.classifiedExcludedCallCount ?? null;
    const classifiedExcludedByReason = txCov?.classifiedExcludedByReason ?? null;
    const callDenom = selectorCallCount !== null ? Math.max(0, selectorCallCount - (classifiedExcludedCallCount ?? 0)) : null;
    const callCoveragePct = selectorCallCount !== null && preDedupDiscoveredCallCount !== null
      ? (selectorCallCount === 0 || callDenom === 0 ? 100 : Number(((preDedupDiscoveredCallCount / callDenom!) * 100).toFixed(2)))
      : null;

    let preDedupParityOk: boolean | null = null;
    if (selectorCallCount !== null && preDedupDiscoveredCallCount !== null && selectorTxCount !== null && coveredTxCount !== null) {
      preDedupParityOk =
        preDedupDiscoveredCallCount + (classifiedExcludedCallCount ?? 0) >= selectorCallCount &&
        coveredTxCount + (classifiedExcludedTxCount ?? 0) === selectorTxCount &&
        (fullyCoveredTxCount ?? coveredTxCount) + (classifiedExcludedTxCount ?? 0) === selectorTxCount;
    } else if (selectorCallCount !== null && preDedupDiscoveredCallCount !== null) {
      preDedupParityOk = preDedupDiscoveredCallCount + (classifiedExcludedCallCount ?? 0) >= selectorCallCount;
    } else if (selectorTxCount !== null && coveredTxCount !== null) {
      preDedupParityOk = coveredTxCount + (classifiedExcludedTxCount ?? 0) === selectorTxCount;
    }

    const topUncoveredTargets = (txCov?.uncoveredTargets ?? [])
      .slice(0, 3)
      .map(t => `${t.target}(${t.count})`);

    const discoveredEdges = edges.length;
    let fundedEdges = 0;
    let rawDirectBoundEdges = 0;
    let offlineBoundEdges = 0;
    let quotedEdges = 0;
    const statusBreakdown: Record<string, number> = {};
    const variantCounts = new Map<string, number>();

    for (const edge of edges) {
      const id = edge.candidateInstanceKey;
      const contRow = cont?.rows.get(id);
      const originVariant = cont?.poolOriginVariants.get(id);
      const hasQuoted = contRow?.status === "quoted" || cont?.poolOriginVariants.has(id) === true;
      const statusLabel = cont ? (contRow?.status ?? "absent") : "no-continuation";
      statusBreakdown[statusLabel] = (statusBreakdown[statusLabel] ?? 0) + 1;

      const isDisabled = cont?.disabledEdgeIds.has(id) === true;
      const isUnfundedIsland = cont !== null &&
        (contRow === undefined || contRow.status === "missing-valuation") &&
        !hasQuoted &&
        !isDisabled;
      const isFunded = !isUnfundedIsland;

      let canBindDirect = false;
      if (def?.directState && execEntries.length > 0) {
        try {
          selectorSourceGraphNomination(def, edge);
          const direct = issueDirectSelectorSourceIdentity({ definition: def, edge, source });
          canBindDirect = direct.matches.length === 1;
        } catch {
          canBindDirect = false;
        }
      }

      // Strictly preserve subset ordering: discovered >= funded >= bound >= quoted.
      const funded = isFunded || hasQuoted;
      const directBound = funded && canBindDirect;
      const offlineBound = funded && (canBindDirect || hasQuoted);
      const quoted = offlineBound && hasQuoted;

      if (funded) fundedEdges++;
      if (directBound) rawDirectBoundEdges++;
      if (offlineBound) offlineBoundEdges++;
      if (quoted) {
        quotedEdges++;
        const vId = contRow?.variantId ?? originVariant ?? "unknown";
        variantCounts.set(vId, (variantCounts.get(vId) ?? 0) + 1);
      }
    }

    let boundEdges = offlineBoundEdges;
    if (lazyIdentity) {
      const lazyStats = lazyIdentity.unavailableBySelector.get(sel);
      const resolvedFallback = sel === "0x48c89491" ? lazyIdentity.v4PoolKeysResolved : 0;
      const staticFoldRejects = lazyStats?.staticFold ?? 0;
      const preStaticBound = Math.min(
        fundedEdges,
        Math.max(offlineBoundEdges, rawDirectBoundEdges + resolvedFallback),
      );
      boundEdges = Math.max(quotedEdges, preStaticBound - staticFoldRejects);
    }

    assert(discoveredEdges >= fundedEdges && fundedEdges >= boundEdges && boundEdges >= quotedEdges,
      `Segment B violated on ${sel}: ${discoveredEdges} -> ${fundedEdges} -> ${boundEdges} -> ${quotedEdges}`);

    const variantBreakdown: VariantBreakdownRow[] = [...variantCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([variantId, quotedCount]) => {
        const meta = variantMeta.get(variantId);
        return {
          programKey: meta?.programKey ?? variantId,
          programId: meta?.programId ?? variantId.slice(0, 28),
          quotedCount,
        };
      });

    rows.push({
      selector: sel,
      programCount: execEntries.length,
      selectorTxCount,
      coveredTxCount,
      fullyCoveredTxCount,
      classifiedExcludedTxCount,
      txCoveragePct,
      selectorCallCount,
      preDedupDiscoveredCallCount,
      classifiedExcludedCallCount,
      classifiedExcludedByReason,
      callCoveragePct,
      upstreamObservations,
      preDedupParityOk,
      topUncoveredTargets,
      upstreamEdges: input.upstreamCountsBySelector?.get(sel) ?? null,
      discoveredEdges,
      fundedEdges,
      boundEdges,
      quotedEdges,
      unfundedGap: discoveredEdges - fundedEdges,
      bindRejectGap: fundedEdges - boundEdges,
      revertOrDisabledGap: boundEdges - quotedEdges,
      statusBreakdown,
      variantBreakdown,
    });
  }

  const hasAllTx = rows.length > 0 && rows.every(r => r.selectorTxCount !== null && r.coveredTxCount !== null);
  const hasAllCalls = rows.length > 0 && rows.every(r => r.selectorCallCount !== null && r.preDedupDiscoveredCallCount !== null);
  const hasAllPreDedupObs = rows.length > 0 && rows.every(r => r.preDedupDiscoveredCallCount !== null);
  const hasAnyExcludedTx = rows.some(r => r.classifiedExcludedTxCount !== null);
  const hasAnyExcludedCalls = rows.some(r => r.classifiedExcludedCallCount !== null);
  const hasUpstreamObs = rows.length > 0 && rows.every(r => r.upstreamObservations !== null);
  const hasUpstream = rows.length > 0 && rows.every(r => r.upstreamEdges !== null);
  const sum = (fn: (r: SelectorFunnelRow) => number) => rows.reduce((acc, r) => acc + fn(r), 0);
  const totalTx = hasAllTx ? sum(r => r.selectorTxCount ?? 0) : null;
  const totalCov = hasAllTx ? sum(r => r.coveredTxCount ?? 0) : null;
  const totalExcludedTx = hasAllTx && hasAnyExcludedTx ? sum(r => r.classifiedExcludedTxCount ?? 0) : null;
  const totalCalls = hasAllCalls ? sum(r => r.selectorCallCount ?? 0) : null;
  const totalPreDedupDiscovered = hasAllPreDedupObs ? sum(r => r.preDedupDiscoveredCallCount ?? 0) : null;
  const totalExcludedCalls = hasAllCalls && hasAnyExcludedCalls ? sum(r => r.classifiedExcludedCallCount ?? 0) : null;
  const totalTxDenom = totalTx !== null ? Math.max(0, totalTx - (totalExcludedTx ?? 0)) : null;
  const totalCallDenom = totalCalls !== null ? Math.max(0, totalCalls - (totalExcludedCalls ?? 0)) : null;
  const discoveredEdges = sum(r => r.discoveredEdges);
  const fundedEdges = sum(r => r.fundedEdges);
  const boundEdges = sum(r => r.boundEdges);
  const quotedEdges = sum(r => r.quotedEdges);
  assert(discoveredEdges >= fundedEdges && fundedEdges >= boundEdges && boundEdges >= quotedEdges,
    "Aggregate funnel Segment B monotonicity violated");

  return {
    exportDir: input.exportDir,
    continuationDir: input.continuationDir,
    continuationSourceBlock: cont?.source.number ?? null,
    rows,
    totals: {
      selectorTxCount: totalTx,
      coveredTxCount: totalCov,
      classifiedExcludedTxCount: totalExcludedTx,
      txCoveragePct: totalTx !== null && totalCov !== null
        ? (totalTx === 0 || totalTxDenom === 0 ? 100 : Number(((totalCov / totalTxDenom!) * 100).toFixed(2))) : null,
      selectorCallCount: totalCalls,
      preDedupDiscoveredCallCount: totalPreDedupDiscovered,
      classifiedExcludedCallCount: totalExcludedCalls,
      callCoveragePct: totalCalls !== null && totalPreDedupDiscovered !== null
        ? (totalCalls === 0 || totalCallDenom === 0 ? 100 : Number(((totalPreDedupDiscovered / totalCallDenom!) * 100).toFixed(2))) : null,
      upstreamObservations: hasUpstreamObs ? sum(r => r.upstreamObservations ?? 0) : null,
      upstreamEdges: hasUpstream ? sum(r => r.upstreamEdges ?? 0) : null,
      discoveredEdges,
      fundedEdges,
      boundEdges,
      quotedEdges,
      unfundedGap: discoveredEdges - fundedEdges,
      bindRejectGap: fundedEdges - boundEdges,
      revertOrDisabledGap: boundEdges - quotedEdges,
    },
  };
}

async function computeCorpusTxCoverage(
  corpusPath: string,
  selectors: readonly string[],
): Promise<Map<string, ExternalSelectorTxCounts>> {
  const result = new Map<string, ExternalSelectorTxCounts>();
  const raw = JSON.parse(readFileSync(corpusPath, "utf8")) as {
    selectors?: Record<string, Array<{ tx: FunnelRealTxSample }>>;
  };
  const { discoverFamilyEventEdges } = await import(
    new URL("../../../scripts/selector-family-event-discovery.mjs", import.meta.url).href
  );
  const nativeRoot = new URL("./venues/selector-native/", import.meta.url);
  for (const sel of selectors) {
    const entries = raw.selectors?.[sel] ?? [];
    if (entries.length === 0) continue;
    const tag = sel.slice(2);
    const dirUrl = new URL(`selector-${tag}-family/`, nativeRoot);
    if (!existsSync(new URL("edge-discovery.json", dirUrl))) continue;
    const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
    if (rule.type === "zeroInOutClaim" || rule.type === "claimTargetSource") continue;
    const discoverUrl = new URL("discover.mjs", dirUrl);
    const discoverFn = rule.type === "familyModule" ? (await import(discoverUrl.href)).discover : undefined;

    let selectorTxCount = 0;
    let coveredTxCount = 0;
    let fullyCoveredTxCount = 0;
    let selectorCallCount = 0;
    let preDedupDiscoveredCallCount = 0;
    const targetCounts = new Map<string, number>();
    for (const item of entries) {
      const tx = item.tx;
      const validFrames = countValidSelectorCallFrames(tx.frames, sel);
      if (validFrames.length === 0) continue;
      selectorTxCount++;
      selectorCallCount += validFrames.length;
      const edges = discoverFamilyEventEdges(
        tx.frames,
        tx.logs,
        { [sel]: rule },
        discoverFn ? { [sel]: discoverFn } : {},
      ).filter((e: { selector: string }) => e.selector.toLowerCase() === sel);
      preDedupDiscoveredCallCount += edges.length;
      const coveredPaths = new Set(edges.map((e: { callPath: string }) => e.callPath));
      if (edges.length > 0) {
        coveredTxCount++;
        if (validFrames.every(f => coveredPaths.has(f.path))) {
          fullyCoveredTxCount++;
        }
      }
      for (const f of validFrames) {
        if (!coveredPaths.has(f.path)) {
          const t = (f.target ?? "").toLowerCase();
          if (t) targetCounts.set(t, (targetCounts.get(t) ?? 0) + 1);
        }
      }
    }
    const uncoveredTargets = [...targetCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([target, count]) => ({ target, count }));
    result.set(sel, {
      selectorTxCount,
      coveredTxCount,
      fullyCoveredTxCount,
      selectorCallCount,
      preDedupDiscoveredCallCount,
      uncoveredTargets,
    });
  }
  return result;
}

function loadOptionalSelectorTxCounts(exportDir: string, overridePath?: string): Map<string, ExternalSelectorTxCounts> {
  const p = overridePath ?? join(exportDir, "selector-tx-counts.json");
  const out = new Map<string, ExternalSelectorTxCounts>();
  if (overridePath) {
    assert(existsSync(p), `missing tx-counts file: ${p}`);
  } else if (!existsSync(p)) {
    return out;
  }
  const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, ExternalSelectorTxCounts>;
  for (const [k, v] of Object.entries(raw)) out.set(k.toLowerCase(), v);
  return out;
}

export function formatSelectorFunnelReport(report: SelectorFunnelReport): string {
  const lines: string[] = [];
  lines.push(
    `Selector Funnel Report (export=${report.exportDir}` +
      `${report.continuationSourceBlock !== null ? `, continuationHead=${report.continuationSourceBlock}` : ", no-continuation"})`,
  );
  lines.push(
    "selector   | prog | ①tx/①'cov(%)     | ①call/①'obs(%)     | ②disc  -> ②'fund -> ③bind -> ④quot | gaps (unfund / bind / revert)",
  );
  lines.push("-".repeat(127));
  for (const r of report.rows) {
    const exTx = r.classifiedExcludedTxCount ?? 0;
    const txFlag = r.selectorTxCount !== null && r.coveredTxCount !== null && r.coveredTxCount + exTx < r.selectorTxCount ? "!" : "";
    const txExSuffix = exTx > 0 ? `+${exTx}ex` : "";
    const txPart = r.selectorTxCount !== null && r.coveredTxCount !== null
      ? `${r.coveredTxCount}${txExSuffix}/${r.selectorTxCount} (${(r.txCoveragePct ?? 100).toFixed(0)}%)${txFlag}`.padEnd(16)
      : "n/a".padEnd(16);
    const exCalls = r.classifiedExcludedCallCount ?? 0;
    const callFlag = r.selectorCallCount !== null && r.preDedupDiscoveredCallCount !== null && r.preDedupDiscoveredCallCount + exCalls < r.selectorCallCount ? "!" : "";
    const callExSuffix = exCalls > 0 ? `+${exCalls}ex` : "";
    const callPart = r.selectorCallCount !== null && r.preDedupDiscoveredCallCount !== null
      ? `${r.preDedupDiscoveredCallCount}${callExSuffix}/${r.selectorCallCount} (${(r.callCoveragePct ?? 100).toFixed(0)}%)${callFlag}`.padEnd(18)
      : r.preDedupDiscoveredCallCount !== null
        ? `obs=${r.preDedupDiscoveredCallCount}`.padEnd(18)
        : "n/a".padEnd(18);
    const pipe = [
      String(r.discoveredEdges).padStart(6),
      String(r.fundedEdges).padStart(6),
      String(r.boundEdges).padStart(6),
      String(r.quotedEdges).padStart(6),
    ].join(" -> ");
    const gaps = `${r.unfundedGap}/${r.bindRejectGap}/${r.revertOrDisabledGap}`;
    lines.push(`${r.selector} | ${String(r.programCount).padStart(4)} | ${txPart} | ${callPart} | ${pipe} | ${gaps}`);
  }
  lines.push("-".repeat(127));
  const t = report.totals;
  const totTxEx = (t.classifiedExcludedTxCount ?? 0) > 0 ? `+${t.classifiedExcludedTxCount}ex` : "";
  const totTx = t.selectorTxCount !== null && t.coveredTxCount !== null
    ? `${t.coveredTxCount}${totTxEx}/${t.selectorTxCount} (${(t.txCoveragePct ?? 100).toFixed(1)}%)`.padEnd(16)
    : "n/a".padEnd(16);
  const totCallEx = (t.classifiedExcludedCallCount ?? 0) > 0 ? `+${t.classifiedExcludedCallCount}ex` : "";
  const totCall = t.selectorCallCount !== null && t.preDedupDiscoveredCallCount !== null
    ? `${t.preDedupDiscoveredCallCount}${totCallEx}/${t.selectorCallCount} (${(t.callCoveragePct ?? 100).toFixed(1)}%)`.padEnd(18)
    : t.preDedupDiscoveredCallCount !== null
      ? `obs=${t.preDedupDiscoveredCallCount}`.padEnd(18)
      : "n/a".padEnd(18);
  const totPipe = [
    String(t.discoveredEdges).padStart(6),
    String(t.fundedEdges).padStart(6),
    String(t.boundEdges).padStart(6),
    String(t.quotedEdges).padStart(6),
  ].join(" -> ");
  lines.push(`TOTAL      | ${String(report.rows.length).padStart(4)} | ${totTx} | ${totCall} | ${totPipe} | ${t.unfundedGap}/${t.bindRejectGap}/${t.revertOrDisabledGap}`);

  const parityWarnings = report.rows.filter(r => r.preDedupParityOk === false);
  if (parityWarnings.length > 0) {
    lines.push("");
    lines.push("Pre-Dedup Discovery Parity Warnings (<100%):");
    for (const r of parityWarnings) {
      const details: string[] = [];
      if (r.selectorTxCount !== null && r.coveredTxCount !== null) {
        const ex = (r.classifiedExcludedTxCount ?? 0) > 0 ? `+${r.classifiedExcludedTxCount}excl` : "";
        details.push(`tx=${r.coveredTxCount}${ex}/${r.selectorTxCount} (${(r.txCoveragePct ?? 0).toFixed(1)}%)`);
      }
      if (r.selectorCallCount !== null && r.preDedupDiscoveredCallCount !== null) {
        const ex = (r.classifiedExcludedCallCount ?? 0) > 0 ? `+${r.classifiedExcludedCallCount}excl` : "";
        details.push(`calls=${r.preDedupDiscoveredCallCount}${ex}/${r.selectorCallCount} (${(r.callCoveragePct ?? 0).toFixed(1)}%)`);
      } else if (r.upstreamObservations !== null) {
        details.push(`obs=${r.upstreamObservations}`);
      }
      const targets = r.topUncoveredTargets.length > 0
        ? ` | uncoveredTargets=${r.topUncoveredTargets.join(",")}`
        : "";
      lines.push(`  [!] ${r.selector}: ${details.join(", ")}${targets}`);
    }
  }

  const multi = report.rows.filter(r => r.programCount > 1);
  if (multi.length > 0) {
    lines.push("");
    lines.push("Multi-Program Quoted Variant Breakdown:");
    for (const r of multi) {
      const parts = r.variantBreakdown.map(v => `${v.programId}=${v.quotedCount}`).join(", ") || "none";
      lines.push(`  ${r.selector} (${r.quotedEdges}/${r.discoveredEdges} quoted): ${parts}`);
    }
  }
  return lines.join("\n");
}
