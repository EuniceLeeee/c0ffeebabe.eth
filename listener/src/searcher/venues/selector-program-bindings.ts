import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import type { SqlLiveEdgeCoordinates } from "./selector-native-sql-live-binding.js";
import type { SelectorNativeExecutionDefinition } from "./selector-native-definition.js";
import { findExecutionProgram, selectExecutionPrograms } from "./selector-program-role.js";

export interface ProgramBindingEntry {
  readonly programKey: string;
  readonly programId?: string;
}

export interface SelectorProgramBindingsFile {
  readonly format: "selector-program-bindings/v1";
  readonly selector: string;
  readonly bindings: Readonly<Record<string, ProgramBindingEntry>>;
}

export interface ProgramTrialSuccess {
  readonly programKey: string;
  readonly amountOut: bigint;
}

export type ProgramTrialAdjudication<T extends ProgramTrialSuccess> =
  | { readonly kind: "none" }
  | { readonly kind: "unique"; readonly winner: T }
  | { readonly kind: "highest-output"; readonly winner: T }
  | { readonly kind: "tied-first"; readonly winner: T; readonly topAmountOut: bigint; readonly tiedProgramKeys: readonly string[] };

/** Pick the single valid winning leg, or the leg with highest amountOut.
 * Equal top outputs log `[searcher/selector-program-ambiguous]` and keep the first in order. */
export function adjudicateProgramTrials<T extends ProgramTrialSuccess>(
  candidates: readonly T[],
  context?: { readonly selector?: string; readonly edgeKey?: string },
): ProgramTrialAdjudication<T> {
  if (candidates.length === 0) return { kind: "none" };
  if (candidates.length === 1) return { kind: "unique", winner: candidates[0]! };
  const sorted = [...candidates].sort((a, b) => (a.amountOut > b.amountOut ? -1 : a.amountOut < b.amountOut ? 1 : 0));
  const best = sorted[0]!;
  const second = sorted[1]!;
  if (best.amountOut > second.amountOut) {
    return { kind: "highest-output", winner: best };
  }
  const tiedProgramKeys = sorted.filter(c => c.amountOut === best.amountOut).map(c => c.programKey);
  console.warn("[searcher/selector-program-ambiguous] " + JSON.stringify({
    selector: context?.selector ?? null,
    edgeKey: context?.edgeKey ?? null,
    topAmountOut: best.amountOut.toString(),
    selectedProgramKey: best.programKey,
    tiedProgramKeys,
  }));
  return { kind: "tied-first", winner: best, topAmountOut: best.amountOut, tiedProgramKeys };
}

function selectorNativeRootDir(): string {
  return fileURLToPath(new URL("./selector-native/", import.meta.url));
}

function validateBindingsMap(raw: unknown, expectedSelector?: string): Map<string, ProgramBindingEntry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw Error("invalid selector-program-bindings/v1 document");
  }
  const doc = raw as Record<string, unknown>;
  if (doc.format !== "selector-program-bindings/v1" || typeof doc.selector !== "string") {
    throw Error("invalid selector-program-bindings/v1 header");
  }
  if (expectedSelector !== undefined && doc.selector.toLowerCase() !== expectedSelector.toLowerCase()) {
    throw Error(`binding selector mismatch: expected ${expectedSelector}, got ${doc.selector}`);
  }
  if (!doc.bindings || typeof doc.bindings !== "object" || Array.isArray(doc.bindings)) {
    throw Error("selector-program-bindings/v1 requires bindings map");
  }
  const out = new Map<string, ProgramBindingEntry>();
  for (const [edgeKey, entry] of Object.entries(doc.bindings as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw Error("invalid program binding entry for " + edgeKey);
    }
    const e = entry as Record<string, unknown>;
    if (typeof e.programKey !== "string" || !/^parameters:[a-f0-9]{64}$/.test(e.programKey)) {
      throw Error("invalid programKey in binding entry for " + edgeKey);
    }
    out.set(edgeKey, {
      programKey: e.programKey,
      ...(typeof e.programId === "string" ? { programId: e.programId } : {}),
    });
  }
  return out;
}

export class SelectorProgramBindingStore {
  readonly #cacheFile?: string;
  readonly #loadStaticFiles: boolean;
  readonly #nativeRoot: string;
  readonly #initialBindings?: Readonly<Record<string, ProgramBindingEntry>>;
  readonly #loadedStatic = new Set<string>();
  readonly #bindings = new Map<string, ProgramBindingEntry>();
  readonly #selectorsByEdgeKey = new Map<string, string>();
  #deferFlushDepth = 0;
  #dirty = false;
  #bgFlushTimer: NodeJS.Timeout | undefined;
  #bgFlushInFlight = false;

  constructor(options: {
    readonly cacheFile?: string;
    readonly loadStaticFiles?: boolean;
    readonly nativeRoot?: string;
    readonly initialBindings?: Readonly<Record<string, ProgramBindingEntry>>;
  } = {}) {
    this.#cacheFile = options.cacheFile;
    this.#loadStaticFiles = options.loadStaticFiles ?? true;
    this.#nativeRoot = options.nativeRoot ?? selectorNativeRootDir();
    this.#initialBindings = options.initialBindings;
    this.reloadFromCacheFile();
  }

  /** Reload bindings from `initialBindings` and the on-disk cache file (if present). */
  reloadFromCacheFile(): void {
    if (this.#bgFlushTimer) {
      clearTimeout(this.#bgFlushTimer);
      this.#bgFlushTimer = undefined;
    }
    this.#loadedStatic.clear();
    this.#selectorsByEdgeKey.clear();
    this.#bindings.clear();
    this.#dirty = false;
    if (this.#initialBindings) {
      for (const [edgeKey, entry] of Object.entries(this.#initialBindings)) {
        this.#bindings.set(edgeKey, { ...entry });
      }
    }
    if (this.#cacheFile && existsSync(this.#cacheFile)) {
      const parsed = JSON.parse(readFileSync(this.#cacheFile, "utf8")) as {
        format?: unknown;
        bindings?: Record<string, ProgramBindingEntry>;
      };
      if (parsed?.format === "selector-program-bindings-cache/v1" && parsed.bindings && typeof parsed.bindings === "object") {
        for (const [edgeKey, entry] of Object.entries(parsed.bindings)) {
          if (entry && typeof entry.programKey === "string" && /^parameters:[a-f0-9]{64}$/.test(entry.programKey)) {
            this.#bindings.set(edgeKey, entry);
          }
        }
      }
    }
  }

  #ensureStaticLoaded(selector: string): void {
    const sel = selector.toLowerCase();
    if (!this.#loadStaticFiles || this.#loadedStatic.has(sel)) return;
    this.#loadedStatic.add(sel);
    if (!/^0x[0-9a-f]{8}$/.test(sel)) return;
    const file = join(this.#nativeRoot, `selector-${sel.slice(2)}-family`, "program-bindings.json");
    if (!existsSync(file)) return;
    const loaded = validateBindingsMap(JSON.parse(readFileSync(file, "utf8")), sel);
    for (const [edgeKey, entry] of loaded) {
      this.#selectorsByEdgeKey.set(edgeKey, sel);
      if (!this.#bindings.has(edgeKey)) this.#bindings.set(edgeKey, entry);
    }
  }

  /** Returns the cached programKey ONLY if it still matches an active execution program
   * in `definition`. Editing one .program.json self-heals only affected edges. */
  getValidProgramKey(definition: SelectorNativeExecutionDefinition, edgeKey: string): string | undefined {
    const sel = definition.selector.toLowerCase();
    this.#ensureStaticLoaded(sel);
    const entry = this.#bindings.get(edgeKey);
    if (!entry) return undefined;
    this.#selectorsByEdgeKey.set(edgeKey, sel);
    return findExecutionProgram(definition, entry.programKey)?.programKey;
  }

  getEntry(selector: string, edgeKey: string): ProgramBindingEntry | undefined {
    const sel = selector.toLowerCase();
    this.#ensureStaticLoaded(sel);
    const entry = this.#bindings.get(edgeKey);
    if (entry) this.#selectorsByEdgeKey.set(edgeKey, sel);
    return entry;
  }

  bind(edgeKey: string, programKey: string, programId?: string, selector?: string): void {
    if (!/^parameters:[a-f0-9]{64}$/.test(programKey)) {
      throw Error("invalid programKey for binding: " + programKey);
    }
    if (selector && /^0x[0-9a-fA-F]{8}$/.test(selector)) {
      this.#selectorsByEdgeKey.set(edgeKey, selector.toLowerCase());
    }
    const prev = this.#bindings.get(edgeKey);
    const effProgramId = programId !== undefined ? programId : prev?.programId;
    if (prev && prev.programKey === programKey && prev.programId === effProgramId) {
      return;
    }
    this.#bindings.set(edgeKey, { programKey, ...(effProgramId !== undefined ? { programId: effProgramId } : {}) });
    if (this.#deferFlushDepth > 0) {
      this.#dirty = true;
      return;
    }
    this.#flushCacheFile();
  }

  flush(): void {
    if (this.#bgFlushTimer) {
      clearTimeout(this.#bgFlushTimer);
      this.#bgFlushTimer = undefined;
    }
    if (!this.#dirty) return;
    this.#dirty = false;
    this.#flushCacheFile();
  }

  scheduleBackgroundFlush(): void {
    if (!this.#dirty || !this.#cacheFile || this.#bgFlushTimer || this.#bgFlushInFlight) return;
    this.#bgFlushTimer = setTimeout(() => {
      this.#bgFlushTimer = undefined;
      void this.#flushCacheFileAsync();
    }, 2500);
    this.#bgFlushTimer.unref();
  }

  async withBackgroundDeferredFlush<T>(fn: () => Promise<T>): Promise<T> {
    this.#deferFlushDepth++;
    try {
      return await fn();
    } finally {
      this.#deferFlushDepth--;
      if (this.#deferFlushDepth === 0 && this.#dirty) {
        this.scheduleBackgroundFlush();
      }
    }
  }

  withDeferredFlush<T>(fn: () => T): T {
    this.#deferFlushDepth++;
    let isAsync = false;
    try {
      const result = fn();
      if (result && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
        isAsync = true;
        return (result as unknown as PromiseLike<unknown>).then(
          (val) => {
            this.#deferFlushDepth--;
            if (this.#deferFlushDepth === 0) this.flush();
            return val;
          },
          (err) => {
            this.#deferFlushDepth--;
            if (this.#deferFlushDepth === 0) this.flush();
            throw err;
          },
        ) as unknown as T;
      }
      return result;
    } finally {
      if (!isAsync) {
        this.#deferFlushDepth--;
        if (this.#deferFlushDepth === 0) this.flush();
      }
    }
  }

  #serializeCachePayload(): string {
    const sorted = Object.fromEntries(
      [...this.#bindings.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    return JSON.stringify({
      format: "selector-program-bindings-cache/v1",
      bindings: sorted,
    }, null, 2) + "\n";
  }

  async #flushCacheFileAsync(): Promise<void> {
    if (!this.#dirty || !this.#cacheFile || this.#bgFlushInFlight) return;
    this.#bgFlushInFlight = true;
    this.#dirty = false;
    const tmp = `${this.#cacheFile}.tmp.${process.pid}.bg`;
    try {
      const payload = this.#serializeCachePayload();
      await mkdir(dirname(this.#cacheFile), { recursive: true });
      await writeFile(tmp, payload);
      await rename(tmp, this.#cacheFile);
    } catch {
      this.#dirty = true;
    } finally {
      this.#bgFlushInFlight = false;
      if (this.#dirty) this.scheduleBackgroundFlush();
    }
  }

  #flushCacheFile(): void {
    if (!this.#cacheFile) return;
    mkdirSync(dirname(this.#cacheFile), { recursive: true });
    const tmp = `${this.#cacheFile}.tmp.${process.pid}`;
    writeFileSync(tmp, this.#serializeCachePayload());
    renameSync(tmp, this.#cacheFile);
  }

  /** Write deterministic per-selector `selector-<hex>-family/program-bindings.json`
   * constant table files under `targetRootDir` (never mixing Live and Acceptance roots). */
  exportSelectorFiles(
    targetRootDir: string,
    selectorByEdgeKey?: ReadonlyMap<string, string>,
  ): { filesWritten: number; totalEntries: number } {
    const bySelector = new Map<string, [string, ProgramBindingEntry][]>();
    for (const [edgeKey, entry] of this.#bindings) {
      const rawSel = selectorByEdgeKey?.get(edgeKey) ?? this.#selectorsByEdgeKey.get(edgeKey);
      if (!rawSel || !/^0x[0-9a-fA-F]{8}$/.test(rawSel)) continue;
      const sel = rawSel.toLowerCase();
      let list = bySelector.get(sel);
      if (!list) {
        list = [];
        bySelector.set(sel, list);
      }
      list.push([edgeKey, entry]);
    }
    let filesWritten = 0;
    let totalEntries = 0;
    for (const [selector, list] of [...bySelector.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const dir = join(targetRootDir, `selector-${selector.slice(2)}-family`);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "program-bindings.json");
      const tmp = `${file}.tmp.${process.pid}`;
      const sorted = Object.fromEntries(list.sort(([a], [b]) => a.localeCompare(b)));
      const doc: SelectorProgramBindingsFile = {
        format: "selector-program-bindings/v1",
        selector,
        bindings: sorted,
      };
      writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
      try {
        chmodSync(tmp, 0o644);
      } catch {
        // Ignore chmod restrictions on virtual filesystems.
      }
      renameSync(tmp, file);
      filesWritten++;
      totalEntries += list.length;
    }
    return { filesWritten, totalEntries };
  }

  clearRuntimeBindings(): void {
    this.#bindings.clear();
    this.#loadedStatic.clear();
    this.#selectorsByEdgeKey.clear();
  }
}

const activeBindingStoreStorage = new AsyncLocalStorage<SelectorProgramBindingStore>();

const liveRootProgramBindingStore = new SelectorProgramBindingStore({
  cacheFile:
    process.env.SEARCHER_PROGRAM_BINDINGS_CACHE_FILE ??
    (process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR
      ? join(process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR, "program-bindings-cache.json")
      : undefined),
  nativeRoot: process.env.SEARCHER_PROGRAM_BINDINGS_STATIC_DIR ?? selectorNativeRootDir(),
});
process.once("exit", () => {
  try {
    liveRootProgramBindingStore.flush();
  } catch {
    /* Best-effort exit flush. */
  }
});

export function withProgramBindingStore<T>(store: SelectorProgramBindingStore, fn: () => T): T {
  return activeBindingStoreStorage.run(store, fn);
}

export const defaultProgramBindingStore: SelectorProgramBindingStore = new Proxy(liveRootProgramBindingStore, {
  get(_target, prop, _receiver) {
    const current = activeBindingStoreStorage.getStore() ?? liveRootProgramBindingStore;
    const val = Reflect.get(current, prop, current);
    return typeof val === "function" ? val.bind(current) : val;
  },
});

export function sqlEdgeBindingKey(edge: SqlLiveEdgeCoordinates): string {
  if (edge.chainId !== 1) throw new Error(`unsupported SQL edge chainId: ${edge.chainId}`);
  return sqlDirectionId({
    chainId: 1,
    selector: edge.selector,
    poolAddress: edge.poolAddress,
    poolId: edge.poolId ?? null,
    poolNamespace: edge.poolNamespace ?? null,
    tokenIn: edge.tokenIn,
    tokenOut: edge.tokenOut,
    tokenInId: edge.tokenInId ?? null,
    tokenOutId: edge.tokenOutId ?? null,
  });
}

export type TrialProgramRunResult =
  | { readonly ok: true; readonly amountOut: bigint }
  | { readonly ok: false; readonly reason: string };

export async function resolveSelectorProgramByTrial<TLeg extends { readonly programKey: string }>(input: {
  readonly definition: SelectorNativeExecutionDefinition;
  readonly edgeKey: string;
  readonly store?: SelectorProgramBindingStore;
  readonly compileCandidates: (programKey?: string) => readonly TLeg[] | Promise<readonly TLeg[]>;
  readonly evaluateLeg: (leg: TLeg) => Promise<TrialProgramRunResult> | TrialProgramRunResult;
}): Promise<
  | { readonly status: "fast-single"; readonly leg: TLeg }
  | { readonly status: "cache-hit"; readonly leg: TLeg }
  | {
      readonly status: "bound";
      readonly leg: TLeg;
      readonly adjudication: "unique" | "highest-output" | "tied-first";
      readonly tiedProgramKeys?: readonly string[];
    }
  | { readonly status: "reverted"; readonly issues: readonly string[] }
> {
  const store = input.store ?? defaultProgramBindingStore;
  const declaredPrograms = selectExecutionPrograms(input.definition);

  if (declaredPrograms.length === 1) {
    const [single] = await input.compileCandidates(declaredPrograms[0]!.programKey);
    if (!single) {
      return { status: "reverted", issues: ["single execution program could not compile for edge"] };
    }
    return { status: "fast-single", leg: single };
  }

  const cachedKey = store.getValidProgramKey(input.definition, input.edgeKey);
  if (cachedKey !== undefined) {
    const [cachedLeg] = await input.compileCandidates(cachedKey);
    if (cachedLeg) {
      return { status: "cache-hit", leg: cachedLeg };
    }
  }

  const candidates = await input.compileCandidates(undefined);
  const issues: string[] = [];
  const passed: Array<{ readonly leg: TLeg; readonly programKey: string; readonly amountOut: bigint }> = [];

  for (const leg of candidates) {
    const outcome = await input.evaluateLeg(leg);
    if (outcome.ok) {
      passed.push({ leg, programKey: leg.programKey, amountOut: outcome.amountOut });
    } else {
      issues.push(`${leg.programKey}: ${outcome.reason}`);
    }
  }

  const adjudication = adjudicateProgramTrials(passed, {
    selector: input.definition.selector,
    edgeKey: input.edgeKey,
  });

  if (adjudication.kind === "none") {
    return { status: "reverted", issues };
  }

  store.bind(input.edgeKey, adjudication.winner.programKey);
  return {
    status: "bound",
    leg: adjudication.winner.leg,
    adjudication: adjudication.kind,
    ...(adjudication.kind === "tied-first" ? { tiedProgramKeys: adjudication.tiedProgramKeys } : {}),
  };
}
