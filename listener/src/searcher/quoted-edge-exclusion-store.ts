import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";
import { selectExecutionPrograms } from "./venues/selector-program-role.js";

export type OnChainObjectiveExclusionReason =
  | "shallow-pool-depth"
  | "above-reference-notional-floor"
  | "zero-executable-output"
  | "zero-pool-token-holding"
  | "token-transfer-frozen-or-taxed"
  | "pool-inactive-at-anchor"
  | "eoa-only-target"
  | "caller-allowlisted-or-privileged";

export const ON_CHAIN_OBJECTIVE_EXCLUSION_REASONS = new Set<OnChainObjectiveExclusionReason>([
  "shallow-pool-depth",
  "above-reference-notional-floor",
  "zero-executable-output",
  "zero-pool-token-holding",
  "token-transfer-frozen-or-taxed",
  "pool-inactive-at-anchor",
  "eoa-only-target",
  "caller-allowlisted-or-privileged",
]);

/**
 * Historical B_hist proofs (Stage F): proved against an immutable historical block
 * under the exact `definitionDigest` (execution `.program.json` hash).
 * - Still immediately bypassed & pruned if `isCurrentlyQuoted === true` (e.g. pool reactivates).
 * - Still immediately invalidated if `definitionDigest` changes (execution program edited).
 * - Exempt from `maxAgeBlocks` / `lastTouchBlock` expiry because immutable B_hist execution
 *   proofs do not depend on anchor block age or startup max-hop settings (6 -> 4).
 */
export const HISTORICAL_IMMUTABLE_EXCLUSION_REASONS = new Set<OnChainObjectiveExclusionReason>([
  "pool-inactive-at-anchor",
  "eoa-only-target",
  "caller-allowlisted-or-privileged",
]);

/**
 * Pure physical token/pool holding or transfer exclusions whose validity depends solely
 * on on-chain ERC-20 balance / transfer physics (`lastTouchBlock` / `maxAgeBlocks` / `isCurrentlyQuoted`)
 * and does NOT depend on the selector's execution `.program.json` encoding.
 */
export const PROGRAM_INDEPENDENT_PHYSICAL_EXCLUSION_REASONS = new Set<OnChainObjectiveExclusionReason>([
  "zero-pool-token-holding",
  "token-transfer-frozen-or-taxed",
]);

export interface QuotedEdgeExclusionEntry {
  readonly selector: string;
  readonly reason: OnChainObjectiveExclusionReason;
  readonly definitionDigest: string;
  readonly verifiedBlock: number;
  readonly verifiedBlockHash?: string;
  readonly detail?: string;
}

export interface SelectorQuotedEdgeExclusionsFile {
  readonly format: "selector-quoted-edge-exclusions/v1";
  readonly selector: string;
  readonly exclusions: Readonly<Record<string, QuotedEdgeExclusionEntry>>;
}

export interface QuotedEdgeExclusionsCacheFile {
  readonly format: "quoted-edge-exclusions-cache/v1";
  readonly updatedAtBlock?: number;
  readonly exclusions: Readonly<Record<string, QuotedEdgeExclusionEntry>>;
}

const definitionDigestCache = new WeakMap<SelectorNativeExecutionDefinition, string>();
const sha256Hex = (data: string): string => createHash("sha256").update(data).digest("hex");

/** Compute the execution-program digest for a selector definition so edits to any
 * execution `.program.json` automatically invalidate stale exclusion cache entries. */
export function definitionExecutionDigest(definition: SelectorNativeExecutionDefinition): string {
  const cached = definitionDigestCache.get(definition);
  if (cached !== undefined) return cached;
  const programKeys = selectExecutionPrograms(definition)
    .map((entry) => entry.programKey)
    .sort((a, b) => a.localeCompare(b));
  const digest = sha256Hex(JSON.stringify(programKeys));
  definitionDigestCache.set(definition, digest);
  return digest;
}

function isValidEntry(raw: unknown, expectedSelector?: string): raw is QuotedEdgeExclusionEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const e = raw as Record<string, unknown>;
  if (
    typeof e.selector !== "string" ||
    !/^0x[0-9a-fA-F]{8}$/.test(e.selector) ||
    typeof e.reason !== "string" ||
    !ON_CHAIN_OBJECTIVE_EXCLUSION_REASONS.has(e.reason as OnChainObjectiveExclusionReason) ||
    typeof e.definitionDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(e.definitionDigest) ||
    typeof e.verifiedBlock !== "number" ||
    !Number.isSafeInteger(e.verifiedBlock) ||
    e.verifiedBlock < 0
  ) {
    return false;
  }
  if (
    expectedSelector !== undefined &&
    e.selector.toLowerCase() !== expectedSelector.toLowerCase()
  ) {
    return false;
  }
  if (
    e.verifiedBlockHash !== undefined &&
    (typeof e.verifiedBlockHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(e.verifiedBlockHash))
  ) {
    return false;
  }
  if (e.detail !== undefined && typeof e.detail !== "string") {
    return false;
  }
  return true;
}

function normalizeEntry(entry: QuotedEdgeExclusionEntry): QuotedEdgeExclusionEntry {
  return {
    selector: entry.selector.toLowerCase(),
    reason: entry.reason,
    definitionDigest: entry.definitionDigest,
    verifiedBlock: entry.verifiedBlock,
    ...(entry.verifiedBlockHash !== undefined
      ? { verifiedBlockHash: entry.verifiedBlockHash.toLowerCase() }
      : {}),
    ...(entry.detail !== undefined && entry.detail.length > 0 ? { detail: entry.detail } : {}),
  };
}

function validateExclusionsMap(
  raw: unknown,
  expectedSelector?: string,
): Map<string, QuotedEdgeExclusionEntry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid selector-quoted-edge-exclusions/v1 document");
  }
  const doc = raw as Record<string, unknown>;
  if (doc.format !== "selector-quoted-edge-exclusions/v1" || typeof doc.selector !== "string") {
    throw new Error("invalid selector-quoted-edge-exclusions/v1 header");
  }
  if (
    expectedSelector !== undefined &&
    doc.selector.toLowerCase() !== expectedSelector.toLowerCase()
  ) {
    throw new Error(
      `exclusion selector mismatch: expected ${expectedSelector}, got ${doc.selector}`,
    );
  }
  if (!doc.exclusions || typeof doc.exclusions !== "object" || Array.isArray(doc.exclusions)) {
    throw new Error("selector-quoted-edge-exclusions/v1 requires exclusions map");
  }
  const out = new Map<string, QuotedEdgeExclusionEntry>();
  for (const [edgeKey, entry] of Object.entries(doc.exclusions as Record<string, unknown>)) {
    if (!isValidEntry(entry, doc.selector)) {
      throw new Error(`invalid exclusion entry for ${edgeKey}`);
    }
    out.set(edgeKey, normalizeEntry(entry));
  }
  return out;
}

/**
 * Standing persistent store (`常态表`) of on-chain physically verified
 * objective edge exclusions, modeled directly on `SelectorProgramBindingStore`.
 *
 * Self-healing guarantees:
 * - Any edge currently `quoted` immediately bypasses the exclusion (`isCurrentlyQuoted`).
 * - Any edit to a selector's execution `.program.json` changes `definitionDigest`,
 *   invalidating only that selector's cached exclusions.
 * - Any pool touched after `verifiedBlock` (`lastTouchBlock > verifiedBlock`) or exceeding
 *   `maxAgeBlocks` is automatically treated as uncached for re-verification.
 */
export class QuotedEdgeExclusionStore {
  readonly #cacheFile?: string;
  readonly #loadStaticFiles: boolean;
  readonly #staticRoot?: string;
  readonly #loadedStatic = new Set<string>();
  readonly #exclusions = new Map<string, QuotedEdgeExclusionEntry>();
  #updatedAtBlock?: number;

  constructor(
    options: {
      readonly cacheFile?: string;
      readonly loadStaticFiles?: boolean;
      readonly staticRoot?: string;
      readonly initialExclusions?: Readonly<Record<string, QuotedEdgeExclusionEntry>>;
    } = {},
  ) {
    this.#cacheFile = options.cacheFile;
    this.#staticRoot = options.staticRoot;
    this.#loadStaticFiles = options.loadStaticFiles ?? options.staticRoot !== undefined;
    if (options.initialExclusions) {
      for (const [edgeKey, entry] of Object.entries(options.initialExclusions)) {
        if (isValidEntry(entry)) {
          this.#exclusions.set(edgeKey, normalizeEntry(entry));
        }
      }
    }
    if (this.#cacheFile && existsSync(this.#cacheFile)) {
      const parsed = JSON.parse(readFileSync(this.#cacheFile, "utf8")) as {
        format?: unknown;
        updatedAtBlock?: unknown;
        exclusions?: Record<string, unknown>;
      };
      if (
        parsed?.format === "quoted-edge-exclusions-cache/v1" &&
        parsed.exclusions &&
        typeof parsed.exclusions === "object" &&
        !Array.isArray(parsed.exclusions)
      ) {
        if (
          typeof parsed.updatedAtBlock === "number" &&
          Number.isSafeInteger(parsed.updatedAtBlock) &&
          parsed.updatedAtBlock >= 0
        ) {
          this.#updatedAtBlock = parsed.updatedAtBlock;
        }
        for (const [edgeKey, entry] of Object.entries(parsed.exclusions)) {
          if (isValidEntry(entry)) {
            this.#exclusions.set(edgeKey, normalizeEntry(entry));
          }
        }
      }
    }
  }

  get cacheFile(): string | undefined {
    return this.#cacheFile;
  }

  get updatedAtBlock(): number | undefined {
    return this.#updatedAtBlock;
  }

  get size(): number {
    return this.#exclusions.size;
  }

  #ensureStaticLoaded(selector: string): void {
    const sel = selector.toLowerCase();
    if (!this.#loadStaticFiles || !this.#staticRoot || this.#loadedStatic.has(sel)) return;
    this.#loadedStatic.add(sel);
    if (!/^0x[0-9a-f]{8}$/.test(sel)) return;
    const file = join(this.#staticRoot, `selector-${sel.slice(2)}-family`, "quoted-edge-exclusions.json");
    if (!existsSync(file)) return;
    const loaded = validateExclusionsMap(JSON.parse(readFileSync(file, "utf8")), sel);
    for (const [edgeKey, entry] of loaded) {
      if (!this.#exclusions.has(edgeKey)) {
        this.#exclusions.set(edgeKey, entry);
      }
    }
  }

  /** Return a standing objective exclusion ONLY when still valid under current
   * definition, quote status, pool touch state, and optional block TTL. */
  getValidExclusion(
    definition: SelectorNativeExecutionDefinition,
    edgeKey: string,
    context?: {
      readonly isCurrentlyQuoted?: boolean;
      readonly lastTouchBlock?: number;
      readonly maxAgeBlocks?: number;
      readonly currentBlock?: number;
    },
  ): QuotedEdgeExclusionEntry | undefined {
    if (context?.isCurrentlyQuoted === true) return undefined;
    this.#ensureStaticLoaded(definition.selector);
    const entry = this.#exclusions.get(edgeKey);
    if (!entry) return undefined;
    if (entry.selector !== definition.selector.toLowerCase()) return undefined;
    if (
      !PROGRAM_INDEPENDENT_PHYSICAL_EXCLUSION_REASONS.has(entry.reason) &&
      entry.definitionDigest !== definitionExecutionDigest(definition)
    ) {
      return undefined;
    }
    if (HISTORICAL_IMMUTABLE_EXCLUSION_REASONS.has(entry.reason)) {
      return entry;
    }
    if (context?.lastTouchBlock !== undefined && context.lastTouchBlock > entry.verifiedBlock) {
      return undefined;
    }
    if (
      context?.maxAgeBlocks !== undefined &&
      context?.currentBlock !== undefined &&
      context.currentBlock - entry.verifiedBlock > context.maxAgeBlocks
    ) {
      return undefined;
    }
    return entry;
  }

  getRawEntry(selector: string, edgeKey: string): QuotedEdgeExclusionEntry | undefined {
    this.#ensureStaticLoaded(selector);
    return this.#exclusions.get(edgeKey);
  }

  recordBatch(
    entries:
      | ReadonlyMap<string, QuotedEdgeExclusionEntry>
      | readonly (readonly [string, QuotedEdgeExclusionEntry])[],
    options?: { readonly updatedAtBlock?: number },
  ): number {
    let addedOrUpdated = 0;
    const iter = entries instanceof Map ? entries.entries() : entries;
    for (const [edgeKey, raw] of iter) {
      if (!isValidEntry(raw)) {
        throw new Error(`invalid exclusion entry for ${edgeKey}`);
      }
      this.#exclusions.set(edgeKey, normalizeEntry(raw));
      addedOrUpdated++;
    }
    if (
      options?.updatedAtBlock !== undefined &&
      Number.isSafeInteger(options.updatedAtBlock) &&
      options.updatedAtBlock >= 0
    ) {
      this.#updatedAtBlock = options.updatedAtBlock;
    }
    if (addedOrUpdated > 0 || options?.updatedAtBlock !== undefined) {
      this.#flushCacheFile();
    }
    return addedOrUpdated;
  }

  pruneQuoted(quotedEdgeKeys: ReadonlySet<string>): number {
    let removed = 0;
    for (const key of [...this.#exclusions.keys()]) {
      if (quotedEdgeKeys.has(key)) {
        this.#exclusions.delete(key);
        removed++;
      }
    }
    if (removed > 0) {
      this.#flushCacheFile();
    }
    return removed;
  }

  /** Write deterministic per-selector `selector-<hex>-family/quoted-edge-exclusions.json`
   * files under `targetRootDir`, matching `program-bindings.json` layout. */
  exportSelectorFiles(targetRootDir: string): { filesWritten: number; totalEntries: number } {
    const bySelector = new Map<string, [string, QuotedEdgeExclusionEntry][]>();
    for (const [edgeKey, entry] of this.#exclusions) {
      let list = bySelector.get(entry.selector);
      if (!list) {
        list = [];
        bySelector.set(entry.selector, list);
      }
      list.push([edgeKey, entry]);
    }
    let filesWritten = 0;
    let totalEntries = 0;
    for (const [selector, list] of [...bySelector.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (!/^0x[0-9a-f]{8}$/.test(selector)) continue;
      const dir = join(targetRootDir, `selector-${selector.slice(2)}-family`);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "quoted-edge-exclusions.json");
      const tmp = `${file}.tmp.${process.pid}`;
      const sorted = Object.fromEntries(list.sort(([a], [b]) => a.localeCompare(b)));
      const doc: SelectorQuotedEdgeExclusionsFile = {
        format: "selector-quoted-edge-exclusions/v1",
        selector,
        exclusions: sorted,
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

  clearRuntimeExclusions(): void {
    this.#exclusions.clear();
    this.#loadedStatic.clear();
    this.#updatedAtBlock = undefined;
  }

  #flushCacheFile(): void {
    if (!this.#cacheFile) return;
    mkdirSync(dirname(this.#cacheFile), { recursive: true });
    const tmp = `${this.#cacheFile}.tmp.${process.pid}`;
    const sorted = Object.fromEntries(
      [...this.#exclusions.entries()].sort(([a], [b]) => a.localeCompare(b)),
    );
    const payload: QuotedEdgeExclusionsCacheFile = {
      format: "quoted-edge-exclusions-cache/v1",
      ...(this.#updatedAtBlock !== undefined ? { updatedAtBlock: this.#updatedAtBlock } : {}),
      exclusions: sorted,
    };
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n");
    try {
      chmodSync(tmp, 0o644);
    } catch {
      // Ignore chmod restrictions on virtual filesystems.
    }
    renameSync(tmp, this.#cacheFile);
  }
}

export const defaultQuotedEdgeExclusionStore = new QuotedEdgeExclusionStore({
  cacheFile: process.env.SEARCHER_QUOTED_EDGE_EXCLUSIONS_CACHE_FILE,
});
