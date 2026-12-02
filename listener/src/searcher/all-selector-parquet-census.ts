import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  DEFAULT_PARQUET_STORE_URI,
  runParquetCustomScan,
  withColabA100AutoSession,
  type ColabRunnerConfig,
  type ColabSessionReceipt,
} from "./parquet-trace-engine.js";
import { discoverAdaptedSelectorFamilies } from "./protocol-acceptance-receipt.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const workerScriptPath = resolve(__dirname, "parquet-trace-worker.mjs");
export const DEFAULT_NON_STANDALONE_SELECTORS_PATH = resolve(__dirname, "venues/non-standalone-selectors.json");

export interface AllSelectorCensusCounts {
  readonly callCount: number;
  readonly txCount: number;
}

export interface AllSelectorCensusDocument {
  readonly format: "all-selector-census/v1";
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly totalDistinctSelectors: number;
  readonly totalCalls: number;
  readonly selectors: Readonly<Record<string, AllSelectorCensusCounts>>;
}

export interface NonStandaloneSelectorEntry {
  readonly selector: string;
  readonly signature: string;
  readonly category: string;
  readonly reason: string;
}

interface NonStandaloneSelectorsFile {
  readonly format: "non-standalone-selectors/v1";
  readonly entries: Readonly<
    Record<string, { readonly signature?: string; readonly category?: string; readonly reason?: string }>
  >;
}

export interface RankedSelectorCensusRow {
  readonly selector: string;
  readonly callCount: number;
  readonly txCount: number;
  readonly signature?: string;
  readonly category?: string;
  readonly reason?: string;
}

export interface Stage0SelectorAnalysisSummary {
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly totalDistinctSelectors: number;
  readonly totalCalls: number;
  readonly adaptedSelectorCount: number;
  readonly adaptedPresentCount: number;
  readonly adaptedCalls: number;
  readonly adaptedCallSharePct: number;
  readonly manualFilteredCount: number;
  readonly manualFilteredCalls: number;
  readonly manualFilteredCallSharePct: number;
  readonly unadaptedCandidateSelectorCount: number;
  readonly unadaptedCandidateCalls: number;
  readonly unadaptedCandidateCallSharePct: number;
  readonly manualFilteredRows: readonly RankedSelectorCensusRow[];
  readonly topUnadaptedCandidates: readonly RankedSelectorCensusRow[];
}

export function loadNonStandaloneSelectors(
  configPath = DEFAULT_NON_STANDALONE_SELECTORS_PATH,
): Map<string, NonStandaloneSelectorEntry> {
  const out = new Map<string, NonStandaloneSelectorEntry>();
  if (!existsSync(configPath)) return out;
  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as NonStandaloneSelectorsFile;
  assert.equal(parsed.format, "non-standalone-selectors/v1", `invalid format in ${configPath}`);
  for (const [rawSel, item] of Object.entries(parsed.entries ?? {})) {
    const sel = rawSel.toLowerCase();
    assert.match(sel, /^0x[0-9a-f]{8}$/, `invalid selector in ${configPath}: ${rawSel}`);
    out.set(sel, {
      selector: sel,
      signature: String(item.signature ?? sel),
      category: String(item.category ?? "helper"),
      reason: String(item.reason ?? ""),
    });
  }
  return out;
}

export function loadAllSelectorCensus(filePath: string): AllSelectorCensusDocument | null {
  if (!existsSync(filePath)) return null;
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as AllSelectorCensusDocument;
  assert.equal(parsed.format, "all-selector-census/v1", `invalid all-selector-census format at ${filePath}`);
  return parsed;
}

export function writeAllSelectorCensusAtomic(filePath: string, doc: AllSelectorCensusDocument): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o644 });
  renameSync(tmp, filePath);
}

function sortSelectorEntriesDesc(
  entries: Iterable<[string, AllSelectorCensusCounts]>,
): Array<[string, AllSelectorCensusCounts]> {
  return [...entries].sort(
    (a, b) => b[1].txCount - a[1].txCount || b[1].callCount - a[1].callCount || a[0].localeCompare(b[0]),
  );
}

export function mergeAllSelectorCensus(input: {
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly prior?: AllSelectorCensusDocument | null;
  readonly delta?: Readonly<Record<string, AllSelectorCensusCounts>> | AllSelectorCensusDocument | null;
}): AllSelectorCensusDocument {
  const acc = new Map<string, { callCount: number; txCount: number }>();
  const addMap = (src?: Readonly<Record<string, AllSelectorCensusCounts>>) => {
    if (!src) return;
    for (const [rawSel, counts] of Object.entries(src)) {
      const sel = rawSel.toLowerCase();
      if (!/^0x[0-9a-f]{8}$/.test(sel)) continue;
      const c = Number(counts.callCount ?? 0);
      const t = Number(counts.txCount ?? 0);
      if (c <= 0 && t <= 0) continue;
      const prev = acc.get(sel);
      if (prev) {
        prev.callCount += c;
        prev.txCount += t;
      } else {
        acc.set(sel, { callCount: c, txCount: t });
      }
    }
  };

  addMap(input.prior?.selectors);
  if (input.delta) {
    if ("format" in input.delta && input.delta.format === "all-selector-census/v1") {
      addMap((input.delta as AllSelectorCensusDocument).selectors);
    } else {
      addMap(input.delta as Readonly<Record<string, AllSelectorCensusCounts>>);
    }
  }

  const sorted = sortSelectorEntriesDesc(acc.entries());
  let totalCalls = 0;
  for (const [, v] of sorted) totalCalls += v.callCount;

  return {
    format: "all-selector-census/v1",
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    totalDistinctSelectors: sorted.length,
    totalCalls,
    selectors: Object.fromEntries(sorted),
  };
}

type CompactBatchTuple = [string, number, number];

const INIT_STATE_BODY = `
return { counts: new Map() };
`;

const MAP_ROW_BODY = `
const frames = row.frames;
if (!Array.isArray(frames) || frames.length === 0) return;
const badPrefixes = [];
for (let i = 0; i < frames.length; i++) {
  const a = frames[i];
  if (a.p !== "" && (!a.ok || a.k === "staticcall")) {
    badPrefixes.push(a.p + ",");
  }
}
let seenInTx = null;
for (let i = 0; i < frames.length; i++) {
  const f = frames[i];
  if (!f.ok || f.k !== "call") continue;
  const sel = f.s;
  if (typeof sel !== "string" || sel.length !== 10 || !/^0x[0-9a-f]{8}$/.test(sel)) continue;
  const to = f.to;
  if (typeof to !== "string" || !/^0x[0-9a-f]{40}$/.test(to)) continue;
  if (badPrefixes.length > 0 && f.p) {
    let underBad = false;
    for (let j = 0; j < badPrefixes.length; j++) {
      if (f.p.startsWith(badPrefixes[j])) {
        underBad = true;
        break;
      }
    }
    if (underBad) continue;
  }
  let entry = state.counts.get(sel);
  if (!entry) {
    entry = [0, 0];
    state.counts.set(sel, entry);
  }
  entry[0] += 1;
  if (seenInTx === null) seenInTx = new Set();
  if (!seenInTx.has(sel)) {
    seenInTx.add(sel);
    entry[1] += 1;
  }
}
`;

const FINALIZE_BATCH_BODY = `
const out = [];
for (const [sel, pair] of state.counts.entries()) {
  out.push([sel, pair[0], pair[1]]);
}
return out;
`;

/**
 * Lightweight traces-only Parquet scan (0 `logs` projection, 10-char truncated selector)
 * computing exact Rule-1-aligned `(callCount, txCount)` across EVERY 4-byte selector on chain.
 */
export async function runAllSelectorParquetCensus(options: {
  readonly storeUri?: string;
  readonly winFrom: number;
  readonly winTo: number;
  readonly outPath?: string;
  readonly shardsPerBatch?: number;
  readonly concurrency?: number;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
}): Promise<{
  readonly document: AllSelectorCensusDocument;
  readonly shardCount: number;
  readonly elapsedMs: number;
  readonly colabSession?: ColabSessionReceipt;
}> {
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  const acc: Record<string, { callCount: number; txCount: number }> = {};

  const scanRes = await runParquetCustomScan<{ readonly batchResult: readonly CompactBatchTuple[] } | readonly CompactBatchTuple[]>({
    storeUri,
    winFrom: options.winFrom,
    winTo: options.winTo,
    shardsPerBatch: options.shardsPerBatch ?? 32,
    concurrency: options.concurrency,
    filesPerStatement: 8,
    workerPath: workerScriptPath,
    workerInit: {
      mode: "custom_js_map",
      initStateBody: INIT_STATE_BODY,
      mapRowBody: MAP_ROW_BODY,
      finalizeBatchBody: FINALIZE_BATCH_BODY,
    },
    label: `all-selector-census ${options.winFrom}..${options.winTo}`,
    colabConfig: options.colabConfig,
    buildQuery: {
      selectBodySql: `  list_transform(
    traces,
    lambda _f: {
      'p': coalesce(_f.trace_address, ''),
      'ok': coalesce(_f.status = 1, false),
      'k': IF(_f.trace_type = 'call', coalesce(_f.call_type, 'call'), coalesce(_f.trace_type, '')),
      'to': lower(coalesce(_f.to_address, '')),
      's': lower(left(coalesce(_f.input, ''), 10))
    }
  ) AS frames`,
      whereSql: `block_number BETWEEN ${options.winFrom} AND ${options.winTo}
  AND receipt_status = 1`,
    },
    onBatchDone: (_batchId, raw) => {
      const tuples = "batchResult" in raw ? raw.batchResult : raw;
      for (const [sel, callCount, txCount] of tuples) {
        const cur = acc[sel];
        if (cur) {
          cur.callCount += callCount;
          cur.txCount += txCount;
        } else {
          acc[sel] = { callCount, txCount };
        }
      }
    },
  });

  const document = mergeAllSelectorCensus({
    fromBlock: options.winFrom,
    toBlock: options.winTo,
    delta: acc,
  });

  if (options.outPath) {
    writeAllSelectorCensusAtomic(options.outPath, document);
  }

  return {
    document,
    shardCount: scanRes.shardCount,
    elapsedMs: scanRes.elapsedMs,
    ...(scanRes.colabSession ? { colabSession: scanRes.colabSession } : {}),
  };
}

export function classifyAllSelectorCensus(input: {
  readonly census: AllSelectorCensusDocument;
  readonly adaptedSelectors: Iterable<string>;
  readonly nonStandalone?: ReadonlyMap<string, NonStandaloneSelectorEntry>;
  readonly topCandidatesLimit?: number;
}): Stage0SelectorAnalysisSummary {
  const adaptedSet = new Set([...input.adaptedSelectors].map((s) => s.toLowerCase()));
  const manualMap = input.nonStandalone ?? loadNonStandaloneSelectors();
  const topLimit = input.topCandidatesLimit ?? 25;

  let adaptedPresentCount = 0;
  let adaptedCalls = 0;
  let manualFilteredCount = 0;
  let manualFilteredCalls = 0;
  let unadaptedCandidateSelectorCount = 0;
  let unadaptedCandidateCalls = 0;

  const manualFilteredRows: RankedSelectorCensusRow[] = [];
  const topUnadaptedCandidates: RankedSelectorCensusRow[] = [];

  for (const [sel, counts] of sortSelectorEntriesDesc(Object.entries(input.census.selectors))) {
    if (adaptedSet.has(sel)) {
      adaptedPresentCount += 1;
      adaptedCalls += counts.callCount;
      continue;
    }
    const manual = manualMap.get(sel);
    if (manual) {
      manualFilteredCount += 1;
      manualFilteredCalls += counts.callCount;
      manualFilteredRows.push({
        selector: sel,
        callCount: counts.callCount,
        txCount: counts.txCount,
        signature: manual.signature,
        category: manual.category,
        reason: manual.reason,
      });
      continue;
    }
    unadaptedCandidateSelectorCount += 1;
    unadaptedCandidateCalls += counts.callCount;
    if (topUnadaptedCandidates.length < topLimit) {
      topUnadaptedCandidates.push({
        selector: sel,
        callCount: counts.callCount,
        txCount: counts.txCount,
      });
    }
  }

  const totalCalls = Math.max(1, input.census.totalCalls);
  const pct = (v: number) => Number(((v / totalCalls) * 100).toFixed(2));

  return {
    fromBlock: input.census.fromBlock,
    toBlock: input.census.toBlock,
    totalDistinctSelectors: input.census.totalDistinctSelectors,
    totalCalls: input.census.totalCalls,
    adaptedSelectorCount: adaptedSet.size,
    adaptedPresentCount,
    adaptedCalls,
    adaptedCallSharePct: input.census.totalCalls === 0 ? 0 : pct(adaptedCalls),
    manualFilteredCount,
    manualFilteredCalls,
    manualFilteredCallSharePct: input.census.totalCalls === 0 ? 0 : pct(manualFilteredCalls),
    unadaptedCandidateSelectorCount,
    unadaptedCandidateCalls,
    unadaptedCandidateCallSharePct: input.census.totalCalls === 0 ? 0 : pct(unadaptedCandidateCalls),
    manualFilteredRows,
    topUnadaptedCandidates,
  };
}

export function formatStage0SelectorAnalysisReport(summary: Stage0SelectorAnalysisSummary): string {
  const lines: string[] = [];
  lines.push(
    `=== [0. 分析 · 全网选型看板] 50d All-Selector Census (${summary.fromBlock}..${summary.toBlock}, 纯分析不设卡) ===`,
  );
  lines.push(
    `全网出现 4-byte Selector 总种类: ${summary.totalDistinctSelectors} 种 | 有效合约调用总次数 (callCount): ${summary.totalCalls}`,
  );
  lines.push(
    `[第一栏 · 已适配协议 (${summary.adaptedSelectorCount} 个)] 窗口活跃=${summary.adaptedPresentCount}/${summary.adaptedSelectorCount} | callCount=${summary.adaptedCalls} (占全网 ${summary.adaptedCallSharePct.toFixed(2)}%)`,
  );
  lines.push(
    `[第二栏 · 人工归类非独立协议名单 (${summary.manualFilteredCount} 个)] callCount=${summary.manualFilteredCalls} (占全网 ${summary.manualFilteredCallSharePct.toFixed(2)}%)`,
  );
  for (const r of summary.manualFilteredRows) {
    lines.push(
      `  [人工过滤:${r.category ?? "helper"}] ${r.selector} txCount=${String(r.txCount).padStart(9)} callCount=${String(r.callCount).padStart(10)} | ${r.signature ?? ""} — ${r.reason ?? ""}`,
    );
  }
  lines.push(
    `[第三栏 · 排除后的《未适配候选 Selector 纯净排行榜》 (共 ${summary.unadaptedCandidateSelectorCount} 种)] callCount=${summary.unadaptedCandidateCalls} (占全网 ${summary.unadaptedCandidateCallSharePct.toFixed(2)}%)`,
  );
  for (const [idx, r] of summary.topUnadaptedCandidates.entries()) {
    lines.push(
      `  #${String(idx + 1).padStart(2, "0")} ${r.selector}  txCount=${String(r.txCount).padStart(9)}  callCount=${String(r.callCount).padStart(10)}`,
    );
  }
  return lines.join("\n");
}

async function runCensusCli(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "from-block": { type: "string" },
      "to-block": { type: "string" },
      out: { type: "string" },
      "parquet-store": { type: "string" },
      "venues-root": { type: "string" },
      top: { type: "string", default: "25" },
    },
  });
  const winFrom = Number(values["from-block"]);
  const winTo = Number(values["to-block"]);
  assert(Number.isSafeInteger(winFrom) && Number.isSafeInteger(winTo) && winFrom <= winTo, "specify --from-block N --to-block M");
  const storeUri = values["parquet-store"] ?? DEFAULT_PARQUET_STORE_URI;
  const outPath = values.out ? resolve(values.out) : undefined;
  const venuesRoot = resolve(values["venues-root"] ?? resolve(__dirname, "venues/selector-native"));

  const { result: res } = await withColabA100AutoSession(async () =>
    runAllSelectorParquetCensus({
      storeUri,
      winFrom,
      winTo,
      outPath,
    }),
  );

  const adapted = discoverAdaptedSelectorFamilies(venuesRoot).map((f) => f.selector);
  const summary = classifyAllSelectorCensus({
    census: res.document,
    adaptedSelectors: adapted,
    topCandidatesLimit: Number(values.top ?? 25),
  });
  process.stdout.write(formatStage0SelectorAnalysisReport(summary) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCensusCli().catch((err) => {
    console.error("[all-selector-parquet-census] FATAL:", err instanceof Error ? err.stack ?? err.message : String(err));
    process.exitCode = 1;
  });
}
