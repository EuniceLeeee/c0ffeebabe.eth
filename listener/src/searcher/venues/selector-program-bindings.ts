import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
  | { readonly kind: "ambiguous"; readonly topAmountOut: bigint; readonly tiedProgramKeys: readonly string[] };

/** Pick the single valid winning leg, or the leg with strictly highest amountOut.
 * Equal top outputs refuse to guess and return `ambiguous`. */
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
    tiedProgramKeys,
  }));
  return { kind: "ambiguous", topAmountOut: best.amountOut, tiedProgramKeys };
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
  readonly #loadedStatic = new Set<string>();
  readonly #bindings = new Map<string, ProgramBindingEntry>();

  constructor(options: {
    readonly cacheFile?: string;
    readonly loadStaticFiles?: boolean;
    readonly nativeRoot?: string;
    readonly initialBindings?: Readonly<Record<string, ProgramBindingEntry>>;
  } = {}) {
    this.#cacheFile = options.cacheFile;
    this.#loadStaticFiles = options.loadStaticFiles ?? true;
    this.#nativeRoot = options.nativeRoot ?? selectorNativeRootDir();
    if (options.initialBindings) {
      for (const [edgeKey, entry] of Object.entries(options.initialBindings)) {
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
      if (!this.#bindings.has(edgeKey)) this.#bindings.set(edgeKey, entry);
    }
  }

  /** Returns the cached programKey ONLY if it still matches an active execution program
   * in `definition`. Editing one .program.json self-heals only affected edges. */
  getValidProgramKey(definition: SelectorNativeExecutionDefinition, edgeKey: string): string | undefined {
    this.#ensureStaticLoaded(definition.selector);
    const entry = this.#bindings.get(edgeKey);
    if (!entry) return undefined;
    return findExecutionProgram(definition, entry.programKey)?.programKey;
  }

  getEntry(selector: string, edgeKey: string): ProgramBindingEntry | undefined {
    this.#ensureStaticLoaded(selector);
    return this.#bindings.get(edgeKey);
  }

  bind(edgeKey: string, programKey: string, programId?: string): void {
    if (!/^parameters:[a-f0-9]{64}$/.test(programKey)) {
      throw Error("invalid programKey for binding: " + programKey);
    }
    this.#bindings.set(edgeKey, { programKey, ...(programId !== undefined ? { programId } : {}) });
    if (this.#cacheFile) {
      mkdirSync(dirname(this.#cacheFile), { recursive: true });
      const tmp = `${this.#cacheFile}.tmp.${process.pid}`;
      const sorted = Object.fromEntries([...this.#bindings.entries()].sort(([a], [b]) => a.localeCompare(b)));
      writeFileSync(tmp, JSON.stringify({
        format: "selector-program-bindings-cache/v1",
        bindings: sorted,
      }, null, 2) + "\n");
      renameSync(tmp, this.#cacheFile);
    }
  }

  clearRuntimeBindings(): void {
    this.#bindings.clear();
    this.#loadedStatic.clear();
  }
}

export const defaultProgramBindingStore = new SelectorProgramBindingStore({
  cacheFile: process.env.SEARCHER_PROGRAM_BINDINGS_CACHE_FILE,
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
  | { readonly status: "bound"; readonly leg: TLeg; readonly adjudication: "unique" | "highest-output" }
  | { readonly status: "ambiguous"; readonly topAmountOut: bigint; readonly tiedProgramKeys: readonly string[] }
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
  if (adjudication.kind === "ambiguous") {
    return {
      status: "ambiguous",
      topAmountOut: adjudication.topAmountOut,
      tiedProgramKeys: adjudication.tiedProgramKeys,
    };
  }

  store.bind(input.edgeKey, adjudication.winner.programKey);
  return {
    status: "bound",
    leg: adjudication.winner.leg,
    adjudication: adjudication.kind,
  };
}
