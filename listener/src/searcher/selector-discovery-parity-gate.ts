import assert from "node:assert/strict";
import { createReadStream, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export interface ParityTraceFrame {
  readonly path: string;
  readonly ok: boolean;
  readonly kind: string;
  readonly sender: string;
  readonly target: string | null;
  readonly input: string;
  readonly value: string;
  readonly output: string | null;
}

export interface ParityReceiptLog {
  readonly idx: number;
  readonly emitter: string;
  readonly topics: readonly string[];
  readonly data: string;
}

export interface ParityTxSample {
  readonly txHash: string;
  readonly blockNumber?: number;
  readonly blockHash?: string;
  readonly frames: readonly ParityTraceFrame[];
  readonly logs: readonly ParityReceiptLog[];
}

export interface ParityDiscoveredEdge {
  readonly selector: string;
  readonly callPath: string;
  readonly selectorTarget: string;
  readonly poolAddress: string;
  readonly poolId: string | null;
  readonly innerSwapPath: string | null;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly amountPayerInRaw?: string;
  readonly amountReceivedOutRaw?: string;
  readonly evidence: string;
}

export interface UncoveredSelectorCallSample {
  readonly txHash: string;
  readonly blockNumber: number | null;
  readonly callPath: string;
  readonly target: string;
  readonly value: string;
}

export interface UncoveredTargetCount {
  readonly target: string;
  readonly count: number;
}

export interface UncoveredSelectorTxSummary {
  readonly txHash: string;
  readonly callFrameCount: number;
  readonly uncoveredCallCount: number;
  readonly targets: readonly string[];
}

export type ClassifiedNonSwapExcludeFn = (
  frame: ParityTraceFrame,
  tx: ParityTxSample,
) => string | null;

export interface DiscoveredTxReplayEntry {
  readonly sample: ParityTxSample;
  readonly callFrames: readonly ParityTraceFrame[];
  readonly edges: readonly ParityDiscoveredEdge[];
  readonly excludedFramePaths: ReadonlyMap<string, string>;
  readonly uncoveredFrames: readonly ParityTraceFrame[];
}

export interface SelectorPreDedupReplayInput {
  readonly selector: string;
  readonly transactions: readonly ParityTxSample[];
  readonly rule?: unknown;
  readonly discoverFn?: (...args: unknown[]) => unknown;
  readonly familyDirUrl?: URL;
  readonly classifiedNonSwapExclude?: ClassifiedNonSwapExcludeFn;
  readonly allowMultipleEdgesPerCall?: boolean;
}

export interface SelectorPreAggregatedParityInput {
  readonly selector: string;
  readonly selectorCallCount: number;
  readonly preDedupDiscoveredCallCount: number;
  readonly selectorTxCount: number;
  readonly coveredTxCount: number;
  readonly fullyCoveredTxCount?: number;
  readonly classifiedExcludedCallCount?: number;
  readonly classifiedExcludedTxCount?: number;
  readonly classifiedExcludedByReason?: Readonly<Record<string, number>>;
  readonly postDedupUniqueEdgeCount?: number | null;
  readonly uncoveredTargets?: readonly UncoveredTargetCount[];
  readonly uncoveredSamples?: readonly UncoveredSelectorCallSample[];
  readonly uncoveredCalls?: readonly UncoveredSelectorCallSample[];
  readonly uncoveredTxs?: readonly UncoveredSelectorTxSummary[];
  readonly allowMultipleEdgesPerCall?: boolean;
}

export type SelectorPreDedupParityInput =
  | SelectorPreDedupReplayInput
  | SelectorPreAggregatedParityInput;

export interface SelectorPreDedupParityResult {
  readonly kind: "selector-pre-dedup-parity/v1";
  readonly selector: string;
  readonly totalTransactions: number | null;
  readonly selectorCallCount: number;
  readonly coveredCallCount: number;
  readonly preDedupDiscoveredCallCount: number;
  readonly postDedupUniqueEdgeCount: number | null;
  readonly classifiedExcludedCallCount: number;
  readonly classifiedExcludedByReason: Readonly<Record<string, number>>;
  readonly selectorTxCount: number;
  readonly coveredTxCount: number;
  readonly fullyCoveredTxCount: number;
  readonly classifiedExcludedTxCount: number;
  readonly uncoveredCalls: readonly UncoveredSelectorCallSample[];
  readonly uncoveredTargets: readonly UncoveredTargetCount[];
  readonly uncoveredTxs: readonly UncoveredSelectorTxSummary[];
  readonly callCoveragePct: number;
  readonly txCoveragePct: number;
  readonly callParityOk: boolean;
  readonly txParityOk: boolean;
  readonly parityOk: boolean;
  readonly replayEntries?: readonly DiscoveredTxReplayEntry[];
}

export class SelectorDiscoveryParityError extends Error {
  readonly result: SelectorPreDedupParityResult;

  constructor(message: string, result: SelectorPreDedupParityResult) {
    super(message);
    this.name = "SelectorDiscoveryParityError";
    this.result = result;
  }
}

/** Identify all succeeded non-static logical CALL frames targeting `selector` in a tx
 * (excluding staticcall, reverted branches, and delegatecall proxy duplicates). */
export function findValidSelectorCallFrames(
  frames: readonly ParityTraceFrame[],
  selector: string,
  ignoredCallPaths: ReadonlySet<string> = new Set(),
): readonly ParityTraceFrame[] {
  const sel = selector.toLowerCase();
  const byPath = new Map<string, ParityTraceFrame>();
  for (const f of frames) byPath.set(f.path, f);

  function chainSucceeded(frame: ParityTraceFrame): boolean {
    let cur: ParityTraceFrame | undefined = frame;
    while (cur) {
      if (!cur.ok || cur.kind === "staticcall") return false;
      if (cur.path === "") return true;
      const pos = cur.path.lastIndexOf(",");
      const parentPath = pos < 0 ? "" : cur.path.slice(0, pos);
      cur = byPath.get(parentPath);
      if (!cur) return false;
    }
    return false;
  }

  return frames.filter(
    f =>
      f.kind === "call" &&
      typeof f.target === "string" &&
      f.target.length > 0 &&
      f.input.slice(0, 10).toLowerCase() === sel &&
      !ignoredCallPaths.has(f.path) &&
      chainSucceeded(f),
  );
}

/** Load `edge-discovery.json` and optional `discover.mjs` from a selector family directory. */
export async function loadSelectorDiscoveryArtifact(
  selector: string,
  familyDirUrl?: URL,
): Promise<{
  readonly rule: unknown;
  readonly discoverFn: ((...args: unknown[]) => unknown) | undefined;
}> {
  const tag = selector.toLowerCase().replace(/^0x/, "");
  const dirUrl = familyDirUrl ?? new URL(`./venues/selector-native/selector-${tag}-family/`, import.meta.url);
  const edgeDiscoveryUrl = new URL("edge-discovery.json", dirUrl);
  assert(existsSync(edgeDiscoveryUrl), `missing edge-discovery.json for selector ${selector} at ${edgeDiscoveryUrl.pathname}`);
  const rule = JSON.parse(readFileSync(edgeDiscoveryUrl, "utf8")) as { type?: unknown };
  const discoverUrl = new URL("discover.mjs", dirUrl);
  const discoverMod = rule.type === "familyModule" ? await import(discoverUrl.href) : undefined;
  return {
    rule,
    discoverFn: discoverMod?.discover as ((...args: unknown[]) => unknown) | undefined,
  };
}

function aggregateUncoveredTargets(calls: readonly UncoveredSelectorCallSample[]): UncoveredTargetCount[] {
  const counts = new Map<string, number>();
  for (const c of calls) {
    if (!c.target) continue;
    const t = c.target.toLowerCase();
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([target, count]) => ({ target, count }));
}

function uniqueDirectionKey(edge: ParityDiscoveredEdge): string {
  return [
    edge.selector.toLowerCase(),
    edge.poolAddress.toLowerCase(),
    edge.poolId == null ? "" : edge.poolId.toLowerCase(),
    edge.tokenIn.toLowerCase(),
    edge.tokenOut.toLowerCase(),
  ].join("\t");
}

/** Evaluate pre-dedup parity from pre-aggregated counts (e.g. `selector-tx-counts.json`). */
export function evaluatePreAggregatedSelectorParity(
  input: SelectorPreAggregatedParityInput,
): SelectorPreDedupParityResult {
  const selector = input.selector.toLowerCase();
  assert.match(selector, /^0x[0-9a-f]{8}$/, `invalid 4-byte selector: ${input.selector}`);
  const selectorCallCount = input.selectorCallCount;
  const preDedupDiscoveredCallCount = input.preDedupDiscoveredCallCount;
  const classifiedExcludedCallCount = input.classifiedExcludedCallCount ?? 0;
  const selectorTxCount = input.selectorTxCount;
  const coveredTxCount = input.coveredTxCount;
  const fullyCoveredTxCount = input.fullyCoveredTxCount ?? coveredTxCount;
  const classifiedExcludedTxCount = input.classifiedExcludedTxCount ?? 0;

  assert(
    Number.isSafeInteger(selectorCallCount) && selectorCallCount >= 0 &&
    Number.isSafeInteger(preDedupDiscoveredCallCount) && preDedupDiscoveredCallCount >= 0 &&
    Number.isSafeInteger(classifiedExcludedCallCount) && classifiedExcludedCallCount >= 0 &&
    Number.isSafeInteger(selectorTxCount) && selectorTxCount >= 0 &&
    Number.isSafeInteger(coveredTxCount) && coveredTxCount >= 0 &&
    Number.isSafeInteger(fullyCoveredTxCount) && fullyCoveredTxCount >= 0 &&
    Number.isSafeInteger(classifiedExcludedTxCount) && classifiedExcludedTxCount >= 0,
    `non-negative integer counts required for selector ${selector}`,
  );

  const uncoveredCalls = [...(input.uncoveredCalls ?? input.uncoveredSamples ?? [])];
  const uncoveredTargets = input.uncoveredTargets
    ? [...input.uncoveredTargets]
        .map(t => ({ target: t.target.toLowerCase(), count: t.count }))
        .sort((a, b) => b.count - a.count || a.target.localeCompare(b.target))
    : aggregateUncoveredTargets(uncoveredCalls);

  const allowMulti = input.allowMultipleEdgesPerCall === true;
  const accountedCalls = preDedupDiscoveredCallCount + classifiedExcludedCallCount;
  const callParityOk =
    uncoveredCalls.length === 0 &&
    (allowMulti ? accountedCalls >= selectorCallCount : accountedCalls === selectorCallCount);
  const txParityOk =
    coveredTxCount + classifiedExcludedTxCount === selectorTxCount &&
    fullyCoveredTxCount + classifiedExcludedTxCount === selectorTxCount;

  const coveredCallCount = Math.min(
    Math.max(0, selectorCallCount - classifiedExcludedCallCount - uncoveredCalls.length),
    preDedupDiscoveredCallCount,
  );
  const callDenom = Math.max(0, selectorCallCount - classifiedExcludedCallCount);
  const txDenom = Math.max(0, selectorTxCount - classifiedExcludedTxCount);
  const callCoveragePct =
    selectorCallCount === 0
      ? 100
      : callDenom === 0
        ? 100
        : Number(((preDedupDiscoveredCallCount / callDenom) * 100).toFixed(2));
  const txCoveragePct =
    selectorTxCount === 0
      ? 100
      : txDenom === 0
        ? 100
        : Number(((coveredTxCount / txDenom) * 100).toFixed(2));

  return {
    kind: "selector-pre-dedup-parity/v1",
    selector,
    totalTransactions: null,
    selectorCallCount,
    coveredCallCount,
    preDedupDiscoveredCallCount,
    postDedupUniqueEdgeCount: input.postDedupUniqueEdgeCount ?? null,
    classifiedExcludedCallCount,
    classifiedExcludedByReason: { ...(input.classifiedExcludedByReason ?? {}) },
    selectorTxCount,
    coveredTxCount,
    fullyCoveredTxCount,
    classifiedExcludedTxCount,
    uncoveredCalls,
    uncoveredTargets,
    uncoveredTxs: [...(input.uncoveredTxs ?? [])],
    callCoveragePct,
    txCoveragePct,
    callParityOk,
    txParityOk,
    parityOk: callParityOk && txParityOk,
  };
}

function isReplayInput(input: SelectorPreDedupParityInput): input is SelectorPreDedupReplayInput {
  return "transactions" in input && Array.isArray(input.transactions);
}

/** Run pre-dedup discovery parity evaluation on real transaction traces+logs or pre-aggregated counts. */
export async function evaluateSelectorPreDedupParity(
  input: SelectorPreDedupParityInput,
): Promise<SelectorPreDedupParityResult> {
  if (!isReplayInput(input)) {
    return evaluatePreAggregatedSelectorParity(input);
  }

  const selector = input.selector.toLowerCase();
  assert.match(selector, /^0x[0-9a-f]{8}$/, `invalid 4-byte selector: ${input.selector}`);

  let rule = input.rule;
  let discoverFn = input.discoverFn;
  if (rule === undefined) {
    const loaded = await loadSelectorDiscoveryArtifact(selector, input.familyDirUrl);
    rule = loaded.rule;
    discoverFn ??= loaded.discoverFn;
  }

  const { discoverFamilyEventEdges } = (await import(
    new URL("../../../scripts/selector-family-event-discovery.mjs", import.meta.url).href
  )) as {
    discoverFamilyEventEdges: (
      frames: readonly ParityTraceFrame[],
      logs: readonly ParityReceiptLog[],
      rules: Record<string, unknown>,
      modules: Record<string, (...args: unknown[]) => unknown>,
    ) => ParityDiscoveredEdge[];
  };

  let selectorCallCount = 0;
  let coveredCallCount = 0;
  let preDedupDiscoveredCallCount = 0;
  let classifiedExcludedCallCount = 0;
  const classifiedExcludedByReason: Record<string, number> = {};

  let selectorTxCount = 0;
  let coveredTxCount = 0;
  let fullyCoveredTxCount = 0;
  let classifiedExcludedTxCount = 0;

  const uncoveredCalls: UncoveredSelectorCallSample[] = [];
  const uncoveredTxs: UncoveredSelectorTxSummary[] = [];
  const uniqueDirections = new Set<string>();
  const replayEntries: DiscoveredTxReplayEntry[] = [];

  for (const sample of input.transactions) {
    const callFrames = findValidSelectorCallFrames(sample.frames, selector);
    if (callFrames.length === 0) continue;

    selectorTxCount++;
    selectorCallCount += callFrames.length;

    const rawEdges = discoverFamilyEventEdges(
      sample.frames,
      sample.logs,
      { [selector]: rule },
      discoverFn ? { [selector]: discoverFn } : {},
    );
    const edges = rawEdges.filter(e => e.selector.toLowerCase() === selector);

    for (const edge of edges) {
      if (edge.amountPayerInRaw !== undefined) {
        assert(BigInt(edge.amountPayerInRaw) > 0n, `tx ${sample.txHash}: non-positive amountPayerInRaw on ${edge.callPath}`);
      }
      if (edge.amountReceivedOutRaw !== undefined) {
        assert(BigInt(edge.amountReceivedOutRaw) > 0n, `tx ${sample.txHash}: non-positive amountReceivedOutRaw on ${edge.callPath}`);
      }
      assert.notEqual(
        edge.tokenIn.toLowerCase(),
        edge.tokenOut.toLowerCase(),
        `tx ${sample.txHash}: identical tokenIn/tokenOut on ${edge.callPath}`,
      );
      uniqueDirections.add(uniqueDirectionKey(edge));
    }

    const frameByPath = new Map(callFrames.map(f => [f.path, f]));
    const edgesByCallPath = new Map<string, ParityDiscoveredEdge[]>();
    for (const edge of edges) {
      assert(
        frameByPath.has(edge.callPath),
        `tx ${sample.txHash}: discovered edge callPath=${edge.callPath} did not map to a valid ${selector} call frame`,
      );
      const list = edgesByCallPath.get(edge.callPath) ?? [];
      list.push(edge);
      edgesByCallPath.set(edge.callPath, list);
    }

    preDedupDiscoveredCallCount += edges.length;

    let txCoveredFrames = 0;
    let txExcludedFrames = 0;
    const excludedFramePaths = new Map<string, string>();
    const txUncoveredFrames: ParityTraceFrame[] = [];

    for (const frame of callFrames) {
      const frameEdges = edgesByCallPath.get(frame.path) ?? [];
      if (frameEdges.length > 0) {
        coveredCallCount++;
        txCoveredFrames++;
        continue;
      }
      const excludeReason = input.classifiedNonSwapExclude
        ? input.classifiedNonSwapExclude(frame, sample)
        : null;
      if (excludeReason !== null) {
        assert(excludeReason.trim().length > 0, "classifiedNonSwapExclude reason must be non-empty when non-null");
        classifiedExcludedCallCount++;
        classifiedExcludedByReason[excludeReason] = (classifiedExcludedByReason[excludeReason] ?? 0) + 1;
        txExcludedFrames++;
        excludedFramePaths.set(frame.path, excludeReason);
        continue;
      }
      txUncoveredFrames.push(frame);
      uncoveredCalls.push({
        txHash: sample.txHash.toLowerCase(),
        blockNumber: sample.blockNumber ?? null,
        callPath: frame.path,
        target: (frame.target ?? "").toLowerCase(),
        value: frame.value,
      });
    }

    if (txCoveredFrames > 0) {
      coveredTxCount++;
      if (txUncoveredFrames.length === 0) {
        fullyCoveredTxCount++;
      }
    } else if (txUncoveredFrames.length === 0 && txExcludedFrames === callFrames.length) {
      classifiedExcludedTxCount++;
    }

    if (txUncoveredFrames.length > 0) {
      const targets = [...new Set(txUncoveredFrames.map(f => (f.target ?? "").toLowerCase()).filter(Boolean))];
      uncoveredTxs.push({
        txHash: sample.txHash.toLowerCase(),
        callFrameCount: callFrames.length,
        uncoveredCallCount: txUncoveredFrames.length,
        targets,
      });
    }

    replayEntries.push({
      sample,
      callFrames,
      edges,
      excludedFramePaths,
      uncoveredFrames: txUncoveredFrames,
    });
  }

  const uncoveredTargets = aggregateUncoveredTargets(uncoveredCalls);
  const allowMulti = input.allowMultipleEdgesPerCall === true;
  const accountedCalls = preDedupDiscoveredCallCount + classifiedExcludedCallCount;
  const callParityOk =
    uncoveredCalls.length === 0 &&
    coveredCallCount + classifiedExcludedCallCount === selectorCallCount &&
    (allowMulti ? accountedCalls >= selectorCallCount : accountedCalls === selectorCallCount);
  const txParityOk =
    uncoveredCalls.length === 0 &&
    coveredTxCount + classifiedExcludedTxCount === selectorTxCount &&
    fullyCoveredTxCount + classifiedExcludedTxCount === selectorTxCount;

  const callDenom = Math.max(0, selectorCallCount - classifiedExcludedCallCount);
  const txDenom = Math.max(0, selectorTxCount - classifiedExcludedTxCount);
  const callCoveragePct =
    selectorCallCount === 0
      ? 100
      : callDenom === 0
        ? 100
        : Number(((preDedupDiscoveredCallCount / callDenom) * 100).toFixed(2));
  const txCoveragePct =
    selectorTxCount === 0
      ? 100
      : txDenom === 0
        ? 100
        : Number(((coveredTxCount / txDenom) * 100).toFixed(2));

  return {
    kind: "selector-pre-dedup-parity/v1",
    selector,
    totalTransactions: input.transactions.length,
    selectorCallCount,
    coveredCallCount,
    preDedupDiscoveredCallCount,
    postDedupUniqueEdgeCount: uniqueDirections.size,
    classifiedExcludedCallCount,
    classifiedExcludedByReason,
    selectorTxCount,
    coveredTxCount,
    fullyCoveredTxCount,
    classifiedExcludedTxCount,
    uncoveredCalls,
    uncoveredTargets,
    uncoveredTxs,
    callCoveragePct,
    txCoveragePct,
    callParityOk,
    txParityOk,
    parityOk: callParityOk && txParityOk,
    replayEntries,
  };
}

/** Format a concise human-readable diagnostic line for pre-dedup parity evaluation. */
export function formatSelectorPreDedupParityReport(result: SelectorPreDedupParityResult): string {
  const topTargets = result.uncoveredTargets
    .slice(0, 5)
    .map(t => `${t.target}(${t.count})`)
    .join(",");
  const topCalls = result.uncoveredCalls
    .slice(0, 5)
    .map(
      c =>
        `${c.txHash}@${c.callPath || "root"}(target=${c.target},value=${c.value}` +
        `${c.blockNumber !== null ? `,block=${c.blockNumber}` : ""})`,
    )
    .join(", ");
  const exclReasons = Object.entries(result.classifiedExcludedByReason)
    .map(([reason, n]) => `${reason}:${n}`)
    .join(",");

  let line =
    `[pre-dedup-parity] selector=${result.selector} status=${result.parityOk ? "PASS" : "FAIL"}` +
    ` | calls=${result.preDedupDiscoveredCallCount}` +
    `${result.classifiedExcludedCallCount > 0 ? `+${result.classifiedExcludedCallCount}excl` : ""}` +
    `/${result.selectorCallCount} (${result.callCoveragePct.toFixed(1)}%)` +
    ` | txs=${result.coveredTxCount}` +
    `${result.classifiedExcludedTxCount > 0 ? `+${result.classifiedExcludedTxCount}excl` : ""}` +
    `/${result.selectorTxCount} (full=${result.fullyCoveredTxCount}, ${result.txCoveragePct.toFixed(1)}%)`;
  if (result.postDedupUniqueEdgeCount !== null) {
    line += ` | uniqueEdgesPostDedup=${result.postDedupUniqueEdgeCount}`;
  }
  if (exclReasons) {
    line += ` | excludedReasons=${exclReasons}`;
  }
  if (topTargets) {
    line += ` | uncoveredTargets=${topTargets}`;
  }
  if (topCalls) {
    line += ` | uncoveredCalls=[${topCalls}]`;
  }
  return line;
}

/** Synchronously assert that an evaluated `SelectorPreDedupParityResult` satisfies pre-dedup parity. */
export function assertPreDedupParityResult(result: SelectorPreDedupParityResult): SelectorPreDedupParityResult {
  if (result.parityOk) return result;

  const topTargets = result.uncoveredTargets
    .slice(0, 8)
    .map(t => `${t.target}(${t.count})`)
    .join(",") || "none";
  const topCalls = result.uncoveredCalls
    .slice(0, 8)
    .map(
      c =>
        `${c.txHash}@${c.callPath || "root"} target=${c.target} value=${c.value}` +
        `${c.blockNumber !== null ? ` block=${c.blockNumber}` : ""}`,
    )
    .join("; ") || "none";

  const message =
    `Selector pre-dedup discovery parity gate failed for ${result.selector}: ` +
    `selectorCallCount=${result.selectorCallCount} preDedupDiscoveredCallCount=${result.preDedupDiscoveredCallCount} ` +
    `classifiedExcludedCallCount=${result.classifiedExcludedCallCount} | ` +
    `selectorTxCount=${result.selectorTxCount} coveredTxCount=${result.coveredTxCount} ` +
    `fullyCoveredTxCount=${result.fullyCoveredTxCount} classifiedExcludedTxCount=${result.classifiedExcludedTxCount} | ` +
    `uncoveredTargets=${topTargets} | uncoveredCalls=[${topCalls}]`;
  throw new SelectorDiscoveryParityError(message, result);
}

function isEvaluatedResult(
  value: SelectorPreDedupParityInput | SelectorPreDedupParityResult,
): value is SelectorPreDedupParityResult {
  return "kind" in value && value.kind === "selector-pre-dedup-parity/v1";
}

/** Evaluate (if needed) and assert strict pre-dedup discovery parity for a selector. */
export async function assertSelectorPreDedupParity(
  input: SelectorPreDedupParityInput | SelectorPreDedupParityResult,
): Promise<SelectorPreDedupParityResult> {
  const result = isEvaluatedResult(input) ? input : await evaluateSelectorPreDedupParity(input);
  return assertPreDedupParityResult(result);
}

/** Stream `upstream/edges.json` without buffering large strings and sum pre-dedup `observations` per selector. */
export async function streamUpstreamObservationsBySelector(edgesJsonPath: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!existsSync(edgesJsonPath)) return out;

  const stream = createReadStream(edgesJsonPath, { encoding: "utf8" });
  let state: "start" | "first" | "next" | "comma" | "end" = "start";
  let depth = 0;
  let quoted = false;
  let escape = false;
  let buf = "";

  for await (const chunk of stream as AsyncIterable<string>) {
    let start = depth ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i]!;
      if (!depth) {
        if (/\s/.test(c)) continue;
        if (state === "start" && c === "[") {
          state = "first";
          continue;
        }
        if ((state === "first" || state === "comma") && c === "]") {
          state = "end";
          continue;
        }
        if (state === "comma" && c === ",") {
          state = "next";
          continue;
        }
        assert((state === "first" || state === "next") && c === "{", `malformed JSON array in ${edgesJsonPath}`);
        start = i;
        depth = 1;
        quoted = false;
        escape = false;
        continue;
      }
      if (quoted) {
        if (escape) escape = false;
        else if (c === "\\") escape = true;
        else if (c === '"') quoted = false;
        continue;
      }
      if (c === '"') quoted = true;
      else if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        if (--depth === 0) {
          assert.equal(c, "}");
          buf += chunk.slice(start, i + 1);
          const row = JSON.parse(buf) as { selector?: string; observations?: string | number };
          if (typeof row.selector === "string") {
            const sel = row.selector.toLowerCase();
            const obs = Number(row.observations ?? 0);
            if (Number.isFinite(obs) && obs > 0) {
              out.set(sel, (out.get(sel) ?? 0) + obs);
            }
          }
          buf = "";
          start = -1;
          state = "comma";
        }
      }
    }
    if (start >= 0) buf += chunk.slice(start);
    assert(buf.length <= 16 * 1024 * 1024, `oversize JSON element in ${edgesJsonPath}`);
  }
  assert(state === "end" && depth === 0, `incomplete JSON array in ${edgesJsonPath}`);
  return out;
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      fixture: { type: "string", multiple: true },
      corpus: { type: "string" },
      "export-dir": { type: "string" },
      selector: { type: "string", multiple: true },
      "family-dir": { type: "string" },
      "json-out": { type: "string" },
      "report-only": { type: "boolean", default: false },
      "allow-multi-edges-per-call": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help || (!values.fixture?.length && !values.corpus && !values["export-dir"])) {
    process.stdout.write(
      [
        "Usage:",
        "  selector-discovery-parity-gate.ts --fixture <real-tx.json> [--fixture ...] [--family-dir DIR] [--report-only] [--json-out FILE]",
        "  selector-discovery-parity-gate.ts --corpus <corpus.json> [--selector 0x...] [--report-only] [--json-out FILE]",
        "  selector-discovery-parity-gate.ts --export-dir <exportDir> [--selector 0x...] [--allow-multi-edges-per-call] [--report-only] [--json-out FILE]",
      ].join("\n") + "\n",
    );
    if (!values.help) process.exitCode = 1;
    return;
  }

  const wantedSelectors = new Set(
    (values.selector ?? [])
      .flatMap(s => s.split(","))
      .map(s => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const familyDirUrl = values["family-dir"]
    ? new URL(pathToFileURL(resolve(values["family-dir"])).href.replace(/\/?$/, "/"))
    : undefined;

  const results: SelectorPreDedupParityResult[] = [];

  for (const fixturePath of values.fixture ?? []) {
    const raw = JSON.parse(readFileSync(resolve(fixturePath), "utf8")) as {
      selector: string;
      transactions: readonly ParityTxSample[];
    };
    const sel = raw.selector.toLowerCase();
    if (wantedSelectors.size > 0 && !wantedSelectors.has(sel)) continue;
    const res = await evaluateSelectorPreDedupParity({
      selector: sel,
      transactions: raw.transactions,
      familyDirUrl,
      allowMultipleEdgesPerCall: Boolean(values["allow-multi-edges-per-call"]),
    });
    results.push(res);
  }

  if (values.corpus) {
    const raw = JSON.parse(readFileSync(resolve(values.corpus), "utf8")) as {
      selectors?: Record<string, ReadonlyArray<{ tx?: ParityTxSample } | ParityTxSample>>;
    };
    const nativeRoot = new URL("./venues/selector-native/", import.meta.url);
    const entries = Object.entries(raw.selectors ?? {}).sort(([a], [b]) => a.localeCompare(b));
    for (const [rawSel, items] of entries) {
      const sel = rawSel.toLowerCase();
      if (wantedSelectors.size > 0 && !wantedSelectors.has(sel)) continue;
      const dirUrl = familyDirUrl ?? new URL(`selector-${sel.slice(2)}-family/`, nativeRoot);
      if (!existsSync(new URL("edge-discovery.json", dirUrl))) continue;
      const transactions: ParityTxSample[] = items.map(item =>
        "tx" in item && item.tx ? item.tx : (item as ParityTxSample),
      );
      const res = await evaluateSelectorPreDedupParity({
        selector: sel,
        transactions,
        familyDirUrl: dirUrl,
        allowMultipleEdgesPerCall: Boolean(values["allow-multi-edges-per-call"]),
      });
      results.push(res);
    }
  }

  if (values["export-dir"]) {
    const exportDir = resolve(values["export-dir"]);
    const countsPath = join(exportDir, "selector-tx-counts.json");
    assert(existsSync(countsPath), `missing selector-tx-counts.json in export directory: ${countsPath}`);
    const upstreamObs = await streamUpstreamObservationsBySelector(join(exportDir, "upstream/edges.json"));
    const rawCounts = JSON.parse(readFileSync(countsPath, "utf8")) as Record<
      string,
      {
        selectorTxCount?: number;
        coveredTxCount?: number;
        fullyCoveredTxCount?: number;
        selectorCallCount?: number;
        preDedupDiscoveredCallCount?: number;
        uncoveredTargets?: readonly UncoveredTargetCount[];
        uncoveredSamples?: readonly UncoveredSelectorCallSample[];
      }
    >;
    for (const [rawSel, entry] of Object.entries(rawCounts).sort(([a], [b]) => a.localeCompare(b))) {
      const sel = rawSel.toLowerCase();
      if (wantedSelectors.size > 0 && !wantedSelectors.has(sel)) continue;
      const preDedupDiscoveredCallCount =
        entry.preDedupDiscoveredCallCount ?? upstreamObs.get(sel) ?? 0;
      assert(
        typeof entry.selectorCallCount === "number" &&
        typeof entry.selectorTxCount === "number" &&
        typeof entry.coveredTxCount === "number",
        `selector-tx-counts.json entry for ${sel} lacks full pre-dedup call/tx counts`,
      );
      results.push(
        evaluatePreAggregatedSelectorParity({
          selector: sel,
          selectorCallCount: entry.selectorCallCount,
          preDedupDiscoveredCallCount,
          selectorTxCount: entry.selectorTxCount,
          coveredTxCount: entry.coveredTxCount,
          fullyCoveredTxCount: entry.fullyCoveredTxCount,
          uncoveredTargets: entry.uncoveredTargets,
          uncoveredSamples: entry.uncoveredSamples,
          allowMultipleEdgesPerCall: Boolean(values["allow-multi-edges-per-call"]),
        }),
      );
    }
  }

  for (const res of results) {
    process.stdout.write(formatSelectorPreDedupParityReport(res) + "\n");
  }

  if (values["json-out"]) {
    const serializable = results.map(({ replayEntries: _omit, ...rest }) => rest);
    writeFileSync(resolve(values["json-out"]), JSON.stringify(serializable, null, 2) + "\n");
  }

  if (!values["report-only"]) {
    const failures: SelectorDiscoveryParityError[] = [];
    for (const res of results) {
      try {
        assertPreDedupParityResult(res);
      } catch (err) {
        if (err instanceof SelectorDiscoveryParityError) failures.push(err);
        else throw err;
      }
    }
    if (failures.length > 0) {
      throw new SelectorDiscoveryParityError(
        failures.map(f => f.message).join("\n"),
        failures[0]!.result,
      );
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch(err => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
}
