import { scannerConsumesEdge } from "./blockscan-pricing-delta.js";
import { applyStartupTargetFilters } from "./blockscan-startup-filter.js";
import { blockScanEdgeKey, exactSetHash, type VerifiedGraphView } from "./venues/blockscan-state-capability.js";
import { edgeInstanceKey } from "./venues/route-instance-identity.js";
import type { TokenEdge } from "./planner/token-graph.js";
import { restoreEffectiveMidReplayState, exportEffectiveMidReplayState,
  isReconciledFromAnchoredEffectiveTable } from "./blockscan-effective-mid.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, mkdir, rename, lstat, unlink, copyFile, readdir } from "node:fs/promises";
import { readFileSync, readdirSync, existsSync, createReadStream, lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serialize, deserialize } from "node:v8";
import { historicalBaselineData } from "./blockscan-historical-benchmark.js";
import type { HistoricalPricingBaseline, StrictCurrentRuntimeCoordinator } from "./strict-current-runtime-coordinator.js";
import type { BlockScanAmountReference } from "./blockscan-amount-reference.js";
import type { StartupContinuationState, StartupExecutionPreflight } from "./blockscan-startup-execution-preflight.js";
import { type SimRejectContinuation, BlockScanSimRejectCache } from "./blockscan-sim-reject-cache.js";
import { exportEffectiveMidReplayDelta, type EffectiveMidReplayDelta,
  type EffectiveAmountReference, type EffectiveMidSnapshot } from "./blockscan-effective-mid.js";
import type { BlockScanStateSnapshot } from "./blockscan-state-coordinator.js";
import {
  ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
  computeFamilyBundleSha256 as computeCanonicalFamilyBundleSha256,
} from "./protocol-acceptance-guard-core.mjs";

export const EXIT_CONTINUATION_MISMATCH = 78;
/** Live automatic catch-up cap (~24h) to remain safely below PRODUCTION_STARTUP_PREWARM_BUDGET_MS (90m). */
export const LIVE_AUTO_CONTINUATION_MAX_LAG_BLOCKS = 7_200;
/** Shared retention and offline/replay catch-up bound (~52h). */
export const CONTINUATION_RETAIN_WINDOW_BLOCKS = ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS;
/** Minimum grace period before GC deletes unreachable .bin files (protects concurrent tar exports). */
export const CONTINUATION_GC_GRACE_MS = 10 * 60_000;

export class ContinuationMismatchError extends Error {
  readonly exitCode = EXIT_CONTINUATION_MISMATCH;
  readonly reason: string;
  constructor(message: string, reason = "continuation-mismatch") {
    super(message);
    this.name = "ContinuationMismatchError";
    this.reason = reason;
  }
}

export interface ContinuationEpochMeta {
  readonly readyDir: string | null;
  readonly readyFromBlock: number | null;
  readonly readyToBlock: number | null;
  readonly baselineBlock: number;
  readonly headBlock: number;
  readonly rotatedAtMs?: number;
}

export interface ContinuationEpochSummary {
  readonly pointerFile: string;
  readonly identity: string;
  readonly baselineFile: string;
  readonly headFile: string | null;
  readonly headSequence: number;
  readonly baselineBlock: number;
  readonly headBlock: number;
  readonly readyDir: string | null;
  readonly readyFromBlock: number | null;
  readonly readyToBlock: number | null;
  readonly rotatedAtMs: number | null;
}

export interface LivePricingContinuation {
  readonly version: 1;
  readonly identity: string;
  readonly pricing: HistoricalPricingBaseline;
  readonly amounts: ReturnType<BlockScanAmountReference["exportHistoricalBaseline"]>;
  readonly startup: StartupContinuationState;
  readonly simRejects: SimRejectContinuation;
  /** L1 per-edge pricing digest (persisted ONLY in baseline-*.bin, never in delta-*.bin). */
  readonly edgePricingDigests?: ReadonlyMap<string, string>;
}
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
// Process-local, read-side provenance. A copy or a file's digest alone isn't a
// native price table that this store actually read and checked against both headers.
const checkedAnchors=new WeakMap<LivePricingContinuation,EffectiveMidSnapshot>();

export interface LiveContinuationDelta {
  readonly version: 2;
  readonly previous: EffectiveMidSnapshot["source"];
  readonly source: EffectiveMidSnapshot["source"];
  readonly effective: EffectiveMidReplayDelta | null;
  readonly disabled: readonly string[];
  readonly reopenedDisabled?: readonly string[];
  readonly amounts: ReturnType<BlockScanAmountReference["takeContinuationDelta"]>;
  readonly startup: ReturnType<StartupExecutionPreflight["takeContinuationDelta"]>;
  readonly simRejects: ReturnType<BlockScanSimRejectCache["takeContinuationDelta"]>;
}

interface JournalPointer {
  version: 2;
  identity: string;
  baseline: { file: string; digest: string; identity: string;
    historical?: { file: string; digest: string } };
  head: { file: string; digest: string; sequence: number } | null;
}
interface JournalEnvelope {
  version: 2;
  pointer: JournalPointer | null;
  meta?: ContinuationEpochMeta;
}
interface WriterSegment { readonly identity:string; readonly first:number; readonly last:number }
const sameSource = (a: EffectiveMidSnapshot["source"], b: EffectiveMidSnapshot["source"]) =>
  a.number === b.number && a.hash === b.hash && a.generation === b.generation;

export function liveContinuationEnabled(value?: string): boolean {
  assert(value === undefined || value === "0" || value === "1",
    "SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED must be 0 or 1");
  return value === "1";
}

/** A scoped Ready may cold-start only when the operator explicitly requests fresh prices. */
export function liveReadySubsetPriceMode(env: NodeJS.ProcessEnv): "resume" | "fresh" | undefined {
  if (env.SEARCHER_BLOCKSCAN_LIVE_READY_SUBSET !== "1") return undefined;
  const enabled = env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED;
  if (enabled === "1") return "resume";
  assert(enabled === "0", "live Ready subset requires explicit fresh or resumed prices");
  assert(!env.SEARCHER_BLOCKSCAN_LIVE_SUBSET_PARENT_DIR &&
    !env.SEARCHER_BLOCKSCAN_LIVE_SUBSET_PARENT_COMPATIBILITY &&
    !env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_COMPATIBILITY, "fresh subset cannot import old prices");
  const dest = env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR;
  assert(dest && isAbsolute(dest) && (!existsSync(dest) || !readdirSync(dest).length),
    "fresh subset requires a new or empty continuation directory");
  return "fresh";
}

/** Header observers also update the amount-reference module. Restore its
 * data first, then verify both anchors before installing any pricing state. */
export async function validateLiveContinuationAnchors(
  data: LivePricingContinuation, amounts: BlockScanAmountReference,
  observeHeader: (number: number) => Promise<{ readonly hash: string }>,
): Promise<void> {
  checkedAnchors.delete(data);
  amounts.restoreHistoricalBaseline(data.amounts);
  amounts.takeContinuationDelta(); // Start recording post-baseline anchor observations.
  const observedByBlock = new Map<number, { readonly hash: string }>();
  for (const at of [data.pricing.pricing, data.pricing.raw]) {
    let header = observedByBlock.get(at.sourceBlock);
    if (!header) {
      header = await observeHeader(at.sourceBlock);
      observedByBlock.set(at.sourceBlock, header);
    }
    assert(header.hash.toLowerCase() === at.sourceBlockHash.toLowerCase(),
      "live continuation anchor reorged; use fresh-prices explicitly");
  }
  const table=data.pricing.pricing.effectiveMids;
  if(table?.complete && sameSource(table.source,{number:data.pricing.pricing.sourceBlock,
    hash:data.pricing.pricing.sourceBlockHash,generation:data.pricing.pricing.generation}))checkedAnchors.set(data,table);
}

/**
 * Normalize the L0 pricing-kernel context:
 * - Strip Ready-specific fields (`topology`, `sqlInputFingerprint`), handled by L1 reconciliation.
 * - Strip `spreadBps` ONLY when `fixedWethInput` is a fixed positive integer wei amount
 *   (e.g., 0.02 ETH); retain `spreadBps` when input sizing is gas-derived (`fixedWethInput == null`).
 */
export function normalizePricingKernelContext(context: unknown): unknown {
  if (!context || typeof context !== "object" || Array.isArray(context)) return context;
  const raw = context as Record<string, unknown>;
  const hasFixedInput =
    typeof raw.fixedWethInput === "string" && /^[1-9][0-9]*$/.test(raw.fixedWethInput);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw).sort()) {
    if (key === "topology" || key === "sqlInputFingerprint") continue;
    if (key === "spreadBps" && hasFixedInput) continue;
    out[key] = raw[key];
  }
  return out;
}

const EXCLUDED_PRICING_KERNEL_FILES = new Set<string>([
  "searcher/venues/non-standalone-selectors.json",
  "searcher/venues/selector-native-claim.ts",
  "searcher/venues/selector-native-claim-discovery.ts",
  "searcher/venues/declarative-claim-proof.ts",
  "searcher/venues/selector-family-call-folding.ts",
  "searcher/venues/call-tree-pool-folding.ts",
  "searcher/simulator/acceptance-batch-rpc.ts",
  "searcher/main.ts",
  "shared/coinbase-bribe.ts",
  "shared/fast-native-signer.ts",
  "shared/submission-fees.ts",
  "shared/submission-followup.ts",
  "shared/bounded-live-session.ts",
  "shared/builder-observations.ts",
  "shared/profit-mode.ts",
  "shared/executor/botvm-execution-optimizer.ts",
]);

function isExcludedFromPricingKernel(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  if (EXCLUDED_PRICING_KERNEL_FILES.has(normalized)) return true;
  if (/^searcher\/venues\/selector-native\/selector-[0-9a-f]{8}-family\//i.test(normalized)) return true;
  if (/^searcher\/venues\/production-families\/selector-[0-9a-f]{8}\.production\.ts$/i.test(normalized)) return true;
  return false;
}

/** L0 global pricing-kernel identity. Changes only when shared pricing/simulation/dirty-tracking
 * kernel code or global probe parameters change; per-family and Ready updates are tracked by L1. */
export function liveContinuationIdentity(context: unknown,
  root = fileURLToPath(new URL("../", import.meta.url))): string {
  return sha(JSON.stringify([2, normalizePricingKernelContext(context), liveContinuationFiles(root)]));
}

/**
 * L0 kernel file inventory via directory-walk subtraction:
 * Keeps all shared compiler/simulator/venues/declarative/log-scope modules, including
 * `blockscan-runtime-loop.ts`, `shared/executor/botvm-static-lowering.ts`,
 * `venues/production-families/{activation,loader,tracked-sources}.ts`, and
 * `venues/selector-native/paid-ranking-registry.ts`.
 * Excludes only per-family modules (owned by L1), `non-standalone-selectors.json`,
 * `main.ts`, and outer submission/bribe/permit policy modules.
 */
export function liveContinuationFiles(root = fileURLToPath(new URL("../", import.meta.url))): [string, string][] {
  const files: string[] = [];
  const maybeAdd = (fullPath: string) => {
    if (!existsSync(fullPath)) return;
    const rel = relative(root, fullPath).replace(/\\/g, "/");
    if (isExcludedFromPricingKernel(rel)) return;
    files.push(fullPath);
  };
  const walk = (dirPath: string) => {
    if (!existsSync(dirPath)) return;
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (["test", "tests", "fixtures"].includes(entry.name) || /\.test\./.test(entry.name)) continue;
      const child = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        const relDir = relative(root, child).replace(/\\/g, "/");
        if (/^searcher\/venues\/selector-native\/selector-[0-9a-f]{8}-family$/i.test(relDir)) continue;
        walk(child);
      } else if (entry.isFile() && /\.(ts|js|json)$/.test(entry.name)) {
        maybeAdd(child);
      }
    }
  };
  for (const dir of ["adapters", "shared", "searcher/venues", "searcher/simulator"]) walk(join(root, dir));
  for (const name of ["compiler.ts", "encoder.ts", "types.ts"]) maybeAdd(join(root, name));
  for (const name of [
    "blockscan-runtime-loop",
    "pinned-reth-quote-backend",
    "blockscan-observed-header",
    "strict-ready-graph-view",
    "blockscan-effective-mid",
    "blockscan-amount-reference",
    "strict-current-runtime-coordinator",
    "strict-production-runtime-session",
    "strict-central-adapter-runtime",
    "adapter-family-exact-quote-cache",
    "blockscan-startup-execution-preflight",
    "blockscan-startup-node-simulation",
    "blockscan-live-continuation",
    "blockscan-touched-state",
    "blockscan-sim-reject-cache",
    "execution-asset-boundary",
    "exact-prefix-plan",
    "blockscan-activity-transport",
    "blockscan-startup-filter",
    "blockscan-startup-catchup",
    "blockscan-bigquery-activity",
    "blockscan-reorg-activity",
    "startup-prefix-failure",
    "pool-leg-refresh",
  ]) {
    maybeAdd(join(root, "searcher", name + ".ts"));
  }
  const unique = [...new Set(files)].sort((a, b) => {
    const ra = relative(root, a).replace(/\\/g, "/");
    const rb = relative(root, b).replace(/\\/g, "/");
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  });
  return unique.map(filePath => [relative(root, filePath).replace(/\\/g, "/"), sha(readFileSync(filePath))]);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return typeof value === "bigint" ? JSON.stringify(value.toString()) : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const key of keys) {
    if (obj[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(obj[key])}`);
  }
  return "{" + parts.join(",") + "}";
}

function extractSelectorHexTag(input: string | undefined | null): string | null {
  if (!input) return null;
  const direct = /^0x([0-9a-f]{8})$/i.exec(input.trim());
  if (direct) return direct[1]!.toLowerCase();
  const fromAdapter = /0x([0-9a-f]{8})/i.exec(input);
  return fromAdapter ? fromAdapter[1]!.toLowerCase() : null;
}

/**
 * L1 per-family bundle hash: delegates directly to the single repository-wide
 * `computeFamilyBundleSha256` in `protocol-acceptance-guard-core.mjs` covering
 * `venues/selector-native/selector-<hex>-family/**` (stripping ONLY `activation`/`meta`)
 * PLUS `venues/production-families/selector-<hex>.production.ts`.
 */
export function computeFamilyBundleSha256(
  selectorOrAdapterId: string,
  root = fileURLToPath(new URL("../", import.meta.url)),
): string {
  return computeCanonicalFamilyBundleSha256(
    selectorOrAdapterId,
    join(root, "searcher/venues/selector-native"),
  );
}

export interface EdgePricingDescriptorInput {
  readonly selector?: string | null;
  readonly poolAddress?: string | null;
  readonly poolId?: string | null;
  readonly callTarget?: string | null;
  readonly hookData?: string | null;
  readonly executionParams?: string | null;
  readonly fundingOffer?: unknown;
  readonly programBinding?: string | null;
}

export interface EdgePricingTouchInput {
  readonly extraPoolTouches?: readonly unknown[] | null;
  readonly extraResourceKeys?: readonly string[] | null;
  readonly quarantined?: boolean;
}

const VERIFIED_VARIANT_PROGRAM_RE =
  /^(?:sql-source-template:v1:|sql-trial:v1:|parameters:)([0-9a-f]{64})(?::|$)/i;

/**
 * Extracts the canonical `parameters:<64-hex>` program key from a verified effective-mid row's
 * `executionVerification.variantId`, or `null` if the row has no verified template/trial variant.
 */
export function extractVerifiedRowProgramBinding(variantId: string | undefined | null): string | null {
  if (!variantId) return null;
  const m = VERIFIED_VARIANT_PROGRAM_RE.exec(variantId);
  return m ? `parameters:${m[1]!.toLowerCase()}` : null;
}

/**
 * Resolves the coherent `programBinding` to persist in a baseline's L1 `edgePricingDigests`:
 *   - Converges when the exported verified row and binding store agree on the same `parameters:<hash>`.
 *   - Never stamps a newer mutable store binding onto an un-refreshed or differently-bound quote
 *     (preserving mismatch invalidation on restart instead of silently masking stale pricing).
 */
export function resolveCoherentBaselineProgramBinding(input: {
  readonly eligibleForBinding: boolean;
  readonly exportedRowVariantId?: string | null;
  readonly currentStoreBinding: string | null;
  readonly startupBinding: string | null;
}): string | null {
  if (!input.eligibleForBinding) return null;
  const rowBinding = extractVerifiedRowProgramBinding(input.exportedRowVariantId);
  if (rowBinding !== null) {
    if (input.currentStoreBinding === null) {
      return null;
    }
    return rowBinding;
  }
  return input.startupBinding;
}

export function computeEdgePricingDigests(input: {
  readonly edges: readonly TokenEdge[];
  readonly sqlRowByEdgeId?: ReadonlyMap<string, EdgePricingDescriptorInput>;
  readonly touchByEdgeId?: ReadonlyMap<string, EdgePricingTouchInput>;
  readonly programBindingByEdgeId?: ReadonlyMap<string, string | null>;
  readonly root?: string;
}): ReadonlyMap<string, string> {
  const root = input.root ?? fileURLToPath(new URL("../", import.meta.url));
  const familyCache = new Map<string, string>();
  const getFamilyHash = (selectorKey: string): string => {
    const cached = familyCache.get(selectorKey);
    if (cached !== undefined) return cached;
    const computed = computeFamilyBundleSha256(selectorKey, root);
    familyCache.set(selectorKey, computed);
    return computed;
  };
  const out = new Map<string, string>();
  for (const edge of input.edges) {
    const edgeId = blockScanEdgeKey(edge);
    const sqlRow = input.sqlRowByEdgeId?.get(edgeId);
    const selectorTag = sqlRow?.selector?.toLowerCase() ?? extractSelectorHexTag(edge.adapterId);
    const familyKey = selectorTag ? (selectorTag.startsWith("0x") ? selectorTag : `0x${selectorTag}`) : edge.adapterId.toLowerCase();
    const familyHash = getFamilyHash(familyKey);
    const descriptorHash = sha(
      canonicalJson({
        candidateInstanceKey: edgeId,
        adapterId: edge.adapterId.toLowerCase(),
        selector: familyKey,
        poolAddress: (sqlRow?.poolAddress ?? edge.target).toLowerCase(),
        poolId: (sqlRow?.poolId ?? edge.poolId ?? null)?.toLowerCase() ?? null,
        callTarget: sqlRow?.callTarget?.toLowerCase() ?? null,
        tokenIn: edge.tokenIn.toLowerCase(),
        tokenOut: edge.tokenOut.toLowerCase(),
        hookData: sqlRow?.hookData ?? null,
        executionParams: sqlRow?.executionParams ?? null,
        leavesStandingPosition: Boolean(edge.leavesStandingPosition),
        stateResourceKey: (edge.stateResourceKey ?? edge.target).toLowerCase(),
        fundingOffer: sqlRow?.fundingOffer ?? null,
        ...((): { readonly programBinding?: string } => {
          const pb = input.programBindingByEdgeId?.has(edgeId)
            ? (input.programBindingByEdgeId.get(edgeId) ?? null)
            : (sqlRow?.programBinding ?? null);
          return pb ? { programBinding: pb } : {};
        })(),
      }),
    );
    const touch = input.touchByEdgeId?.get(edgeId);
    const extraTouchesNorm = (touch?.extraPoolTouches ?? [])
      .map((entry) => canonicalJson(entry))
      .sort();
    const extraResNorm = [
      ...new Set([
        ...(edge.stateResourceKeys ?? []).map((k: string) => k.toLowerCase()),
        ...(touch?.extraResourceKeys ?? []).map((k: string) => k.toLowerCase()),
      ]),
    ].sort();
    const touchHash = sha(
      canonicalJson({
        extraPoolTouches: extraTouchesNorm,
        extraResourceKeys: extraResNorm,
        quarantined: Boolean(touch?.quarantined),
      }),
    );
    out.set(edgeId, sha(canonicalJson(["edge-pricing-v1", familyHash, descriptorHash, touchHash])));
  }
  return out;
}

/** Used only by explicit tooling or diagnostics, never on ordinary startup. */
export function sqlContinuationSourceFiles(root: string): [string, string][] {
  const out: [string, string][] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, {withFileTypes:true})) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        assert(entry.isFile(), "non-regular SQL source entry");
        out.push([relative(root, file), sha(readFileSync(file))]);
      }
    }
  };
  walk(root);
  return out.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
}


/** V8 restores repeated string values as separate allocations. Share those
 * immutable values once, after the journal has authenticated and replayed.
 * Object identity, collection order and every persisted value stay unchanged;
 * the temporary dictionary is released before the live pipeline starts. */
function shareContinuationStrings<T>(root: T): T {
  const strings = new Map<string, string>();
  const seen = new WeakSet<object>();
  const visit = (value: any): any => {
    if (typeof value === "string") {
      if (value.length < 16) return value;
      const shared = strings.get(value);
      if (shared !== undefined) return shared;
      strings.set(value, value);
      return value;
    }
    if (value === null || typeof value !== "object" ||
        seen.has(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
    seen.add(value);
    if (value instanceof Map) {
      const entries = [...value];
      value.clear();
      for (const [key, entry] of entries) value.set(visit(key), visit(entry));
    } else if (value instanceof Set) {
      const entries = [...value];
      value.clear();
      for (const entry of entries) value.add(visit(entry));
    } else {
      for (const key of Object.keys(value)) value[key] = visit(value[key]);
    }
    return value;
  };
  return visit(root);
}

/** One immutable baseline, then hash-chained, atomic delta commits. There is
 * deliberately no periodic full-table write or full-table fallback. */
export class LivePricingContinuationStore {
  private writerHistory:readonly WriterSegment[]=[];
  private lastNativeRead?:WeakRef<LivePricingContinuation>;
  private readPointerSha256:string|null=null;
  private pointer: JournalPointer | null = null;
  private meta: ContinuationEpochMeta | null = null;
  private source: EffectiveMidSnapshot["source"] | null = null;
  private readonly acceptedIdentities: ReadonlySet<string>;
  private readonly allowCrossIdentityRead: boolean;
  constructor(private readonly directory: string, readonly identity: string,
    compatibleIdentity?: string | readonly string[] | { readonly allowCrossIdentityRead?: boolean },
    options?: { readonly allowCrossIdentityRead?: boolean }) {
    assert(isAbsolute(directory) && /^[a-f0-9]{64}$/.test(identity), "invalid live continuation location");
    const isCompatOptions =
      compatibleIdentity !== undefined &&
      typeof compatibleIdentity !== "string" &&
      !Array.isArray(compatibleIdentity);
    const compatList = isCompatOptions ? undefined : (compatibleIdentity as string | readonly string[] | undefined);
    const resolvedOptions = isCompatOptions
      ? (compatibleIdentity as { readonly allowCrossIdentityRead?: boolean })
      : options;
    const previous = typeof compatList === "string" ? [compatList] : compatList ?? [];
    assert(previous.every(value => /^[a-f0-9]{64}$/.test(value)), "invalid compatible continuation identity");
    this.acceptedIdentities = new Set([identity, ...previous]);
    this.allowCrossIdentityRead = resolvedOptions?.allowCrossIdentityRead === true;
  }
  private acceptsIdentity(candidate: unknown): candidate is string {
    return typeof candidate === "string" && /^[a-f0-9]{64}$/.test(candidate) &&
      (this.allowCrossIdentityRead || this.acceptedIdentities.has(candidate));
  }
  private async privatePath(path: string, directory: boolean) {
    const stat = await lstat(path);
    assert(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
      (stat.mode & 0o077) === 0 && (!process.getuid || stat.uid === process.getuid()),
    "live continuation must be private, owned and not a symlink");
  }
  private file(name: string): string {
    assert(/^[a-zA-Z0-9.-]+$/.test(name), "invalid continuation file name");
    return join(this.directory, name);
  }
  private async exists(name: string): Promise<boolean> {
    try { await this.privatePath(this.file(name), false); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }
  private async withWriterLock<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.privatePath(this.directory, true);
    const lockPath = join(this.directory, ".writer.lock");
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        handle = await open(lockPath, "wx", 0o600);
        await handle.writeFile(Buffer.from(JSON.stringify({ pid: process.pid, atMs: Date.now() }) + "\n"));
        await handle.sync();
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        try {
          const content = JSON.parse(await readFile(lockPath, "utf8")) as { pid?: number };
          if (typeof content.pid === "number" && content.pid > 0 && content.pid !== process.pid) {
            let alive = true;
            try { process.kill(content.pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") alive = false; }
            if (!alive) {
              await unlink(lockPath).catch(() => {});
              continue;
            }
          }
        } catch {
          // Lock file mid-write or corrupted; wait briefly and retry.
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    assert(handle !== null, `failed to acquire continuation writer lock at ${lockPath}`);
    try {
      return await fn();
    } finally {
      await handle.close().catch(() => {});
      await unlink(lockPath).catch((err) => { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; });
    }
  }
  private async atomic(name: string, payload: Buffer): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.privatePath(this.directory, true);
    const temporary = this.file("pending-" + randomUUID() + ".tmp");
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        // No Buffer.concat of a baseline-sized buffer.
        await handle.writeFile(Buffer.from(sha(payload) + "\n"));
        await handle.writeFile(payload); await handle.sync();
      } finally { await handle.close(); }
      await rename(temporary, this.file(name));
      const dir = await open(this.directory, "r");
      try { await dir.sync(); } finally { await dir.close(); }
    } finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
  }
  private async decode(name: string, expected?: string, checkedBytes?:(bytes:Buffer)=>void): Promise<{ value: any; digest: string }> {
    await this.privatePath(this.file(name), false);
    const bytes = await readFile(this.file(name));
    const digest = bytes.subarray(0, 64).toString();
    assert(bytes.length > 65 && bytes[64] === 10 && sha(bytes.subarray(65)) === digest &&
      (expected === undefined || digest === expected), "live continuation checksum mismatch");
    checkedBytes?.(bytes);
    return { value: deserialize(bytes.subarray(65)), digest };
  }
  private async commit(pointer: JournalPointer | null, meta?: ContinuationEpochMeta | null): Promise<void> {
    const resolvedMeta = meta === undefined ? this.meta : meta;
    const envelope: JournalEnvelope = {
      version: 2,
      pointer,
      ...(pointer !== null && resolvedMeta ? { meta: resolvedMeta } : {}),
    };
    await this.atomic("current.bin", serialize(envelope));
    this.readPointerSha256=null;
    this.lastNativeRead=undefined;
    this.pointer = pointer;
    this.meta = pointer !== null ? (resolvedMeta ?? null) : null;
  }
  currentMeta(): ContinuationEpochMeta | null {
    return this.meta;
  }
  async read(): Promise<LivePricingContinuation | null> {
    this.lastNativeRead=undefined;
    this.writerHistory=[];
    this.readPointerSha256=null; let consumedPointerSha256:string|null=null;
    try { await this.privatePath(this.directory, true); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    let pointer: JournalPointer | null;
    let envelopeMeta: ContinuationEpochMeta | null = null;
    let legacy: LivePricingContinuation | undefined;
    if (await this.exists("current.bin")) {
      const current = (await this.decode("current.bin",undefined,bytes=>{consumedPointerSha256=sha(bytes);})).value as JournalEnvelope;
      assert(current.version === 2, "invalid continuation pointer version");
      pointer = current.pointer;
      envelopeMeta = current.meta ?? null;
      if (!pointer) return null; // Explicit fresh round, even if an old v1 file remains.
      if (pointer.version !== 2 || !this.acceptsIdentity(pointer.identity)) {
        throw new ContinuationMismatchError(
          `live continuation is incompatible (L0 identity mismatch: stored=${String(pointer.identity ?? "unknown")}, current=${this.identity}); use --fresh-prices explicitly`,
          "l0-identity-mismatch",
        );
      }
    } else {
      if (!await this.exists("latest.bin")) return null;
      const old = await this.decode("latest.bin");
      legacy = old.value;
      pointer = { version: 2, identity: this.identity,
        baseline: { file: "latest.bin", digest: old.digest, identity: old.value.identity }, head: null };
    }
    let data: LivePricingContinuation;
    if (pointer.baseline.historical) {
      const seed = (await this.decode(pointer.baseline.file, pointer.baseline.digest)).value;
      const historical = pointer.baseline.historical;
      await this.privatePath(this.file(historical.file), false);
      const bytes = await readFile(this.file(historical.file));
      assert(sha(bytes) === historical.digest, "historical continuation baseline checksum mismatch");
      const baseline = deserialize(bytes);
      assert(baseline.version === 1 && seed.version === 1, "historical continuation baseline version mismatch");
      data = { ...seed, pricing: baseline.pricing };
    } else data = legacy ?? (await this.decode(pointer.baseline.file, pointer.baseline.digest)).value;
    if (data.version !== 1 || data.identity !== pointer.baseline.identity || !this.acceptsIdentity(data.identity)) {
      throw new ContinuationMismatchError(
        "live continuation is incompatible; use fresh-prices explicitly",
        "l0-identity-mismatch",
      );
    }
    assert(data.pricing.pricing.effectiveMids?.complete && data.startup.version === 1 && data.simRejects?.version === 1,
      "live continuation is incomplete");
    // Walk only committed records. Uncommitted/partial side files are ignored;
    // any missing/corrupt committed record is an error, never a skipped block.
    const chain: NonNullable<JournalPointer["head"]>[] = [];
    const history:WriterSegment[]=[];
    let head = pointer.head;
    while (head) {
      assert(Number.isSafeInteger(head.sequence) && head.sequence > 0, "invalid continuation sequence");
      const record = (await this.decode(head.file, head.digest)).value;
      if (record.version !== 2 || !this.acceptsIdentity(record.identity)) {
        throw new ContinuationMismatchError(
          "live continuation delta is incompatible (L0 identity mismatch); use --fresh-prices explicitly",
          "l0-identity-mismatch",
        );
      }
      assert(record.sequence === head.sequence &&
        (chain.length !== 0 || record.identity === pointer.identity) &&
        record.baseline === sha(JSON.stringify(pointer.baseline)) &&
        (record.previous === null ? head.sequence === 1 : record.previous.sequence === head.sequence - 1),
      "broken continuation chain");
      const last=history.at(-1);
      if(last && last.identity===record.identity)history[history.length-1]={...last,first:head.sequence};
      else history.push({identity:record.identity,first:head.sequence,last:head.sequence});
      chain.push(head); head = record.previous;
    }
    const baseBlock = data.pricing.pricing.sourceBlock;
    const replay = new ContinuationReplay(data);
    for (const record of chain.reverse()) replay.apply((await this.decode(record.file, record.digest)).value.delta);
    const restored = replay.finish();
    this.pointer = pointer; this.source = restored.pricing.pricing.effectiveMids!.source;
    this.meta = envelopeMeta ?? {
      readyDir: null,
      readyFromBlock: null,
      readyToBlock: null,
      baselineBlock: baseBlock,
      headBlock: this.source.number,
    };
    const shared=shareContinuationStrings(restored);
    if(consumedPointerSha256)this.lastNativeRead=new WeakRef(shared);
    this.writerHistory=Object.freeze(history.reverse().map(s=>Object.freeze(s)));
    this.readPointerSha256=consumedPointerSha256;return shared;
  }
  /** For historical enumeration only. Generic restores, clones and unanchored
   * tables may not initialize the SQL pool-ranking cache. */
  ownsAnchoredEffectiveTable(data:LivePricingContinuation,table:EffectiveMidSnapshot):boolean {
    const anchored=checkedAnchors.get(data);
    return this.readPointerSha256!==null && this.lastNativeRead?.deref()===data &&
      ((table===data.pricing.pricing.effectiveMids && anchored===table) ||
        isReconciledFromAnchoredEffectiveTable(anchored,table)) &&
      !!this.source && sameSource(this.source,table.source);
  }
  /** Digest of the pointer this store already consumed (not a second read by filename). */
  restoredNativePointerSha256():string|null {
    return this.readPointerSha256;
  }
  restoredWriterSegments():readonly WriterSegment[]{return this.readPointerSha256?this.writerHistory:[];}
  /** Explicit new logical round (fresh-prices cold start ONLY): retire the old pointer before any warmup.
   * NEVER call this on L1 reconciled recovery; use rotateReconciledBaseline() after catch-up succeeds. */
  async beginFreshRound(archiveMeta?: Partial<ContinuationEpochMeta>): Promise<string | null> {
    return await this.withWriterLock(async () => {
      const previous = await this.exists("current.bin") ? "current.bin" : await this.exists("latest.bin") ? "latest.bin" : null;
      let archived: string | null = null;
      if (previous === "current.bin") {
        const prevEnv = (await this.decode("current.bin")).value as JournalEnvelope;
        if (prevEnv?.version === 2 && prevEnv.pointer) {
          const archivedName = "previous-" + randomUUID() + ".bin";
          const mergedMeta = await this.resolveArchiveMeta(prevEnv.pointer, prevEnv.meta, archiveMeta, Date.now());
          await this.atomic(archivedName, serialize({ version: 2, pointer: prevEnv.pointer, meta: mergedMeta }));
          archived = this.file(archivedName);
        }
      } else if (previous) {
        archived = this.file("previous-" + randomUUID() + ".bin");
        await copyFile(this.file(previous), archived);
      }
      // Atomic tombstone prevents resuming any older round after a failed fresh startup.
      await this.commit(null, null); this.source = null;
      return archived;
    });
  }
  private async resolveArchiveMeta(
    oldPointer: JournalPointer,
    existingMeta: ContinuationEpochMeta | undefined,
    overrideMeta: Partial<ContinuationEpochMeta> | undefined,
    nowMs: number,
  ): Promise<ContinuationEpochMeta> {
    let baselineBlock = overrideMeta?.baselineBlock ?? existingMeta?.baselineBlock;
    let headBlock = overrideMeta?.headBlock ?? existingMeta?.headBlock;
    if (baselineBlock === undefined) {
      try {
        const base = (await this.decode(oldPointer.baseline.file, oldPointer.baseline.digest)).value as LivePricingContinuation;
        baselineBlock = base?.pricing?.pricing?.sourceBlock ?? 0;
      } catch {
        baselineBlock = 0;
      }
    }
    const resolvedBaselineBlock = baselineBlock ?? 0;
    if (headBlock === undefined) {
      if (oldPointer.head) {
        try {
          const headRec = (await this.decode(oldPointer.head.file, oldPointer.head.digest)).value;
          headBlock = headRec?.delta?.source?.number ?? resolvedBaselineBlock;
        } catch {
          headBlock = resolvedBaselineBlock;
        }
      } else {
        headBlock = resolvedBaselineBlock;
      }
    }
    return {
      readyDir: overrideMeta?.readyDir ?? existingMeta?.readyDir ?? null,
      readyFromBlock: overrideMeta?.readyFromBlock ?? existingMeta?.readyFromBlock ?? null,
      readyToBlock: overrideMeta?.readyToBlock ?? existingMeta?.readyToBlock ?? null,
      baselineBlock: resolvedBaselineBlock,
      headBlock: headBlock ?? resolvedBaselineBlock,
      rotatedAtMs: overrideMeta?.rotatedAtMs ?? nowMs,
    };
  }
  private gcInFlight: Promise<void> | null = null;
  /** Runs reference-counted GC in single-flight mode so overlapping background triggers never contend. */
  runGc(
    currentHead: number,
    options?: { readonly retainBlocks?: number; readonly graceMs?: number; readonly nowMs?: number },
  ): Promise<{
    readonly deletedPrevious: readonly string[];
    readonly deletedOrphans: readonly string[];
    readonly reachableCount: number;
    readonly abortedReason?: string;
    readonly skippedConcurrent?: boolean;
  }> {
    if (this.gcInFlight) {
      return Promise.resolve({
        deletedPrevious: [],
        deletedOrphans: [],
        reachableCount: 0,
        skippedConcurrent: true,
      });
    }
    const run = gcContinuationDirectory({
      directory: this.directory,
      currentHead,
      retainBlocks: options?.retainBlocks ?? CONTINUATION_RETAIN_WINDOW_BLOCKS,
      graceMs: options?.graceMs ?? CONTINUATION_GC_GRACE_MS,
      ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    });
    this.gcInFlight = run.then(() => undefined, () => undefined).finally(() => {
      this.gcInFlight = null;
    });
    return run;
  }
  /** Initial baseline ONLY. Repeated calls fail instead of copying the table. */
  async write(
    data: LivePricingContinuation,
    meta?: Partial<Omit<ContinuationEpochMeta, "baselineBlock" | "headBlock" | "rotatedAtMs">>,
    options?: { readonly deferGc?: boolean },
  ): Promise<void> {
    assert(this.pointer === null && data.version === 1 && data.identity === this.identity && data.pricing.pricing.effectiveMids?.complete,
      "only complete compatible pricing can be checkpointed");
    let sourceBlock = 0;
    await this.withWriterLock(async () => {
      if (await this.exists("current.bin")) assert((await this.decode("current.bin")).value.pointer === null,
        "full baseline already exists; append native deltas instead");
      else assert(!await this.exists("latest.bin"), "existing baseline must be restored, not overwritten");
      const payload = serialize(historicalBaselineData(data));
      const file = "baseline-" + randomUUID() + ".bin";
      await this.atomic(file, payload);
      sourceBlock = data.pricing.pricing.effectiveMids!.source.number;
      await this.commit(
        { version: 2, identity: this.identity,
          baseline: { file, digest: sha(payload), identity: data.identity }, head: null },
        {
          readyDir: meta?.readyDir ?? null,
          readyFromBlock: meta?.readyFromBlock ?? null,
          readyToBlock: meta?.readyToBlock ?? null,
          baselineBlock: sourceBlock,
          headBlock: sourceBlock,
        },
      );
      this.source = data.pricing.pricing.effectiveMids!.source;
    });
    if (!options?.deferGc) {
      // Run reference-counted GC outside `.writer.lock` after cold baseline commit.
      await this.runGc(sourceBlock).catch(() => {});
    }
  }
  /**
   * Crash-safe tombstone-free baseline rotation after L1 reconciliation + catch-up finishes 100%:
   * 1. Write & fsync new baseline-*.bin.
   * 2. Archive outgoing current.bin to previous-<uuid>.bin with ContinuationEpochMeta.
   * 3. Atomically rename current.bin -> new baseline (head: null) + fsync dir.
   * 4. After releasing `.writer.lock`, run fail-closed reference-counted GC with 10-minute grace period
   *    (or defer to caller when `deferGc: true` so the live journal queue is never stalled by GC).
   */
  async rotateReconciledBaseline(
    data: LivePricingContinuation,
    options?: {
      readonly prevMeta?: Partial<ContinuationEpochMeta>;
      readonly nextMeta?: Partial<Omit<ContinuationEpochMeta, "baselineBlock" | "headBlock" | "rotatedAtMs">>;
      readonly retainBlocks?: number;
      readonly graceMs?: number;
      readonly nowMs?: number;
      readonly deferGc?: boolean;
    },
  ): Promise<{
    readonly baselineFile: string;
    readonly archivedPointer: string | null;
    readonly deletedPrevious: readonly string[];
    readonly deletedOrphans: readonly string[];
  }> {
    assert(data.version === 1 && data.identity === this.identity && data.pricing.pricing.effectiveMids?.complete,
      "only complete compatible pricing can be rotated");
    const nowMs = options?.nowMs ?? Date.now();
    const { baselineFile, archivedPointer, nextBlock } = await this.withWriterLock(async () => {
      const payload = serialize(historicalBaselineData(data));
      const newBaselineFile = "baseline-" + randomUUID() + ".bin";
      await this.atomic(newBaselineFile, payload);
      let prevPointer: string | null = null;
      if (await this.exists("current.bin")) {
        const oldEnv = (await this.decode("current.bin")).value as JournalEnvelope;
        if (oldEnv?.version === 2 && oldEnv.pointer) {
          const archivedName = "previous-" + randomUUID() + ".bin";
          const resolvedPrevMeta = await this.resolveArchiveMeta(
            oldEnv.pointer,
            oldEnv.meta ?? this.meta ?? undefined,
            options?.prevMeta,
            nowMs,
          );
          await this.atomic(
            archivedName,
            serialize({ version: 2, pointer: oldEnv.pointer, meta: resolvedPrevMeta }),
          );
          prevPointer = archivedName;
        }
      }
      const committedBlock = data.pricing.pricing.effectiveMids!.source.number;
      await this.commit(
        {
          version: 2,
          identity: this.identity,
          baseline: { file: newBaselineFile, digest: sha(payload), identity: data.identity },
          head: null,
        },
        {
          readyDir: options?.nextMeta?.readyDir ?? null,
          readyFromBlock: options?.nextMeta?.readyFromBlock ?? null,
          readyToBlock: options?.nextMeta?.readyToBlock ?? null,
          baselineBlock: committedBlock,
          headBlock: committedBlock,
        },
      );
      this.source = data.pricing.pricing.effectiveMids!.source;
      return { baselineFile: newBaselineFile, archivedPointer: prevPointer, nextBlock: committedBlock };
    });
    if (options?.deferGc) {
      return {
        baselineFile,
        archivedPointer,
        deletedPrevious: [],
        deletedOrphans: [],
      };
    }
    const gc = await this.runGc(nextBlock, {
      retainBlocks: options?.retainBlocks ?? CONTINUATION_RETAIN_WINDOW_BLOCKS,
      graceMs: options?.graceMs ?? CONTINUATION_GC_GRACE_MS,
      nowMs,
    });
    return {
      baselineFile,
      archivedPointer,
      deletedPrevious: gc.deletedPrevious,
      deletedOrphans: gc.deletedOrphans,
    };
  }
  /** Existing historical CLI baseline: copy already serialized bytes using the
   * filesystem, without exporting/duplicating the live price table. The small
   * envelope carries current auxiliary state and the exact original checksum. */
  async seedHistorical(file: string, digest: string, state: Omit<LivePricingContinuation, "pricing">,
    source: EffectiveMidSnapshot["source"],
    meta?: Partial<Omit<ContinuationEpochMeta, "baselineBlock" | "headBlock" | "rotatedAtMs">>): Promise<void> {
    assert(this.pointer === null && state.identity === this.identity && /^[a-f0-9]{64}$/.test(digest), "invalid historical seed");
    await this.withWriterLock(async () => {
      if (await this.exists("current.bin")) assert((await this.decode("current.bin")).value.pointer === null, "baseline already exists");
      const name = "historical-" + randomUUID() + ".bin";
      await copyFile(file, this.file(name));
      await this.privatePath(this.file(name), false);
      const hasher = createHash("sha256");
      for await (const bytes of createReadStream(this.file(name))) hasher.update(bytes);
      assert(hasher.digest("hex") === digest, "historical seed changed while copying");
      const handle = await open(this.file(name), "r");
      try { await handle.sync(); } finally { await handle.close(); }
      const envelope = serialize(state), seed = "seed-" + randomUUID() + ".bin";
      await this.atomic(seed, envelope);
      await this.commit(
        { version: 2, identity: this.identity, head: null,
          baseline: { file: seed, digest: sha(envelope), identity: this.identity, historical: { file: name, digest } } },
        {
          readyDir: meta?.readyDir ?? null,
          readyFromBlock: meta?.readyFromBlock ?? null,
          readyToBlock: meta?.readyToBlock ?? null,
          baselineBlock: source.number,
          headBlock: source.number,
        },
      );
      this.source = source;
    });
  }
  async append(delta: LiveContinuationDelta): Promise<number> {
    assert(this.pointer && this.source && delta.version === 2 && sameSource(delta.previous, this.source),
      "continuation delta does not follow committed source");
    assert(delta.source.number >= this.source.number && delta.source.generation >= this.source.generation &&
      (delta.source.number !== this.source.number || delta.source.hash === this.source.hash) &&
      (delta.effective ? sameSource(delta.effective.source, delta.source) : sameSource(delta.source, this.source)),
    "continuation source changed without a valid pricing delta");
    assert(!("edgePricingDigests" in (delta as unknown as Record<string, unknown>)),
      "edgePricingDigests must only be persisted in baseline-*.bin, never in delta-*.bin");
    const pointer = this.pointer;
    const sequence = (pointer.head?.sequence ?? 0) + 1;
    const payload = serialize(historicalBaselineData({ version: 2, identity: this.identity, sequence,
      baseline: sha(JSON.stringify(pointer.baseline)), previous: pointer.head, delta }));
    const digest = sha(payload), file = `delta-${sequence}-${digest}.bin`;
    await this.atomic(file, payload);
    const nextMeta: ContinuationEpochMeta | null = this.meta
      ? { ...this.meta, headBlock: delta.source.number }
      : null;
    await this.commit({ ...pointer, identity: this.identity, head: { file, digest, sequence } }, nextMeta);
    this.source = delta.source;
    return payload.length;
  }
}

function decodeContinuationFileSync(filePath: string): any | null {
  try {
    const bytes = readFileSync(filePath);
    if (bytes.length <= 65 || bytes[64] !== 10) return null;
    const expected = bytes.subarray(0, 64).toString("utf8");
    if (sha(bytes.subarray(65)) !== expected) return null;
    return deserialize(bytes.subarray(65));
  } catch {
    return null;
  }
}

async function decodeContinuationFileAsync(filePath: string): Promise<any | null> {
  try {
    const bytes = await readFile(filePath);
    if (bytes.length <= 65 || bytes[64] !== 10) return null;
    const expected = bytes.subarray(0, 64).toString("utf8");
    if (sha(bytes.subarray(65)) !== expected) return null;
    return deserialize(bytes.subarray(65));
  } catch {
    return null;
  }
}

const V8_KEY_PREVIOUS = Buffer.from("\x22\x08previous", "latin1");
const V8_KEY_DELTA = Buffer.from("\x22\x05delta", "latin1");
const DELTA_FILE_RE = /delta-\d+-[a-f0-9]{64}\.bin/g;

function extractDeltaPreviousFromPrefix(prefix: Buffer): { readonly matched: true; readonly previous: { readonly file: string } | null } | { readonly matched: false } {
  const prevPos = prefix.indexOf(V8_KEY_PREVIOUS);
  if (prevPos < 0) return { matched: false };
  const valStart = prevPos + V8_KEY_PREVIOUS.length;
  const deltaPos = prefix.indexOf(V8_KEY_DELTA, valStart);
  if (deltaPos < 0) return { matched: false };
  if (deltaPos === valStart + 1 && prefix[valStart] === 0x30) {
    return { matched: true, previous: null };
  }
  if (prefix[valStart] === 0x6f) {
    const slice = prefix.subarray(valStart, deltaPos).toString("latin1");
    const matches = slice.match(DELTA_FILE_RE);
    if (matches && matches.length === 1) {
      return { matched: true, previous: { file: matches[0]! } };
    }
  }
  return { matched: false };
}

/**
 * Streaming SHA-256 verification + zero-deserialization `previous` pointer extraction
 * for `delta-*.bin` files during GC. Avoids V8-deserializing multi-GB `EffectiveMidReplayDelta`
 * payloads while keeping 100% identical fail-closed SHA-256 integrity checks.
 */
async function decodeDeltaPreviousAsync(
  filePath: string,
): Promise<{ readonly valid: true; readonly previous: { readonly file: string } | null } | { readonly valid: false }> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const chunk = Buffer.allocUnsafe(256 * 1024);
    const first = await handle.read(chunk, 0, chunk.length, 0);
    if (first.bytesRead <= 65 || chunk[64] !== 10) return { valid: false };
    const expected = chunk.subarray(0, 64).toString("utf8");
    if (!/^[a-f0-9]{64}$/.test(expected)) return { valid: false };

    const hasher = createHash("sha256");
    const firstPayload = chunk.subarray(65, first.bytesRead);
    hasher.update(firstPayload);
    const prefix = Buffer.from(firstPayload.subarray(0, Math.min(firstPayload.length, 2048)));
    let position = first.bytesRead;

    while (true) {
      await new Promise<void>((r) => setImmediate(r));
      const res = await handle.read(chunk, 0, chunk.length, position);
      if (res.bytesRead === 0) break;
      hasher.update(chunk.subarray(0, res.bytesRead));
      position += res.bytesRead;
    }

    if (hasher.digest("hex") !== expected) return { valid: false };
    const fast = extractDeltaPreviousFromPrefix(prefix);
    if (fast.matched) {
      return { valid: true, previous: fast.previous };
    }
    const full = await decodeContinuationFileAsync(filePath);
    if (!full) return { valid: false };
    return {
      valid: true,
      previous: full.previous?.file ? { file: String(full.previous.file) } : null,
    };
  } catch {
    return { valid: false };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Fail-closed reference-counted continuation GC:
 * 1. Inspect `current.bin`, every `previous-*.bin`, and every surviving delta chain BEFORE unlinking anything.
 *    If ANY pointer or delta record on a live/surviving chain is missing, unreadable, or fails checksum
 *    verification (`decodeContinuationFileAsync` returns `null`), abort immediately and delete 0 files.
 * 2. Delete expired `previous-*.bin` where `headBlock < currentHead - retainBlocks` AND older than `graceMs`.
 * 3. Delete only unreachable `.bin` files whose `mtimeMs < nowMs - graceMs` (protects concurrent tar exports).
 */
export async function gcContinuationDirectory(input: {
  readonly directory: string;
  readonly currentHead: number;
  readonly retainBlocks?: number;
  readonly graceMs?: number;
  readonly nowMs?: number;
}): Promise<{
  readonly deletedPrevious: readonly string[];
  readonly deletedOrphans: readonly string[];
  readonly reachableCount: number;
  readonly abortedReason?: string;
}> {
  const retainBlocks = input.retainBlocks ?? CONTINUATION_RETAIN_WINDOW_BLOCKS;
  const graceMs = input.graceMs ?? CONTINUATION_GC_GRACE_MS;
  const nowMs = input.nowMs ?? Date.now();
  const minRetainedBlock = Math.max(0, input.currentHead - retainBlocks);
  const cutoffMs = nowMs - graceMs;
  const entries = await readdir(input.directory);
  const previousFiles = entries.filter((name) => /^previous-[a-zA-Z0-9-]+\.bin$/.test(name)).sort();
  const expiredPrevious: string[] = [];
  const survivingPrevious: string[] = [];

  for (const name of previousFiles) {
    const full = join(input.directory, name);
    let st;
    try {
      st = await lstat(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
    } catch {
      return { deletedPrevious: [], deletedOrphans: [], reachableCount: 0, abortedReason: `unreadable-previous:${name}` };
    }
    const env = await decodeContinuationFileAsync(full) as JournalEnvelope | null;
    if (!env || env.version !== 2) {
      return { deletedPrevious: [], deletedOrphans: [], reachableCount: 0, abortedReason: `corrupt-previous:${name}` };
    }
    const headBlock = env.meta?.headBlock;
    const rotatedAtMs = env.meta?.rotatedAtMs ?? st.mtimeMs;
    const expired =
      Number.isSafeInteger(headBlock) &&
      (headBlock as number) < minRetainedBlock &&
      rotatedAtMs < cutoffMs &&
      st.mtimeMs < cutoffMs;
    if (expired) {
      expiredPrevious.push(name);
    } else {
      survivingPrevious.push(name);
    }
  }

  // Fast-path: if no `previous-*.bin` has expired AND no `.bin` artifact has aged past `cutoffMs`,
  // nothing is eligible for deletion — skip the multi-GB delta-chain integrity walk.
  if (expiredPrevious.length === 0) {
    let anyAgedCandidate = false;
    for (const name of entries) {
      if (!/^(?:baseline|seed|historical|delta)-[a-zA-Z0-9.-]+\.bin$/.test(name)) continue;
      try {
        const st = await lstat(join(input.directory, name));
        if (st.isFile() && !st.isSymbolicLink() && st.mtimeMs < cutoffMs) {
          anyAgedCandidate = true;
          break;
        }
      } catch {
        // Ignore vanished file.
      }
    }
    if (!anyAgedCandidate) {
      return { deletedPrevious: [], deletedOrphans: [], reachableCount: 0 };
    }
  }

  const reachable = new Set<string>();
  const yieldEventLoop = () => new Promise<void>((r) => setImmediate(r));
  const markPointerFile = async (pointerName: string): Promise<string | null> => {
    const full = join(input.directory, pointerName);
    if (!existsSync(full)) {
      return pointerName === "current.bin" ? null : `missing-pointer:${pointerName}`;
    }
    reachable.add(pointerName);
    const env = await decodeContinuationFileAsync(full) as JournalEnvelope | null;
    if (!env || env.version !== 2) {
      return `corrupt-pointer:${pointerName}`;
    }
    const ptr = env.pointer;
    if (ptr === null) return null;
    if (!ptr || ptr.version !== 2 || !ptr.baseline?.file) {
      return `invalid-pointer:${pointerName}`;
    }
    if (!existsSync(join(input.directory, ptr.baseline.file))) {
      return `missing-baseline:${ptr.baseline.file}`;
    }
    reachable.add(ptr.baseline.file);
    if (ptr.baseline.historical?.file) {
      if (!existsSync(join(input.directory, ptr.baseline.historical.file))) {
        return `missing-historical:${ptr.baseline.historical.file}`;
      }
      reachable.add(ptr.baseline.historical.file);
    }
    let head: { readonly file: string } | null = ptr.head;
    const seen = new Set<string>();
    while (head?.file) {
      if (seen.has(head.file)) {
        return `delta-cycle:${head.file}`;
      }
      seen.add(head.file);
      reachable.add(head.file);
      const deltaFull = join(input.directory, head.file);
      if (!existsSync(deltaFull)) {
        return `missing-delta:${head.file}`;
      }
      const rec = await decodeDeltaPreviousAsync(deltaFull);
      if (!rec.valid) {
        return `corrupt-delta:${head.file}`;
      }
      head = rec.previous;
      await yieldEventLoop();
    }
    return null;
  };

  const curErr = await markPointerFile("current.bin");
  if (curErr !== null) {
    return { deletedPrevious: [], deletedOrphans: [], reachableCount: 0, abortedReason: curErr };
  }
  for (const prev of survivingPrevious) {
    const prevErr = await markPointerFile(prev);
    if (prevErr !== null) {
      return { deletedPrevious: [], deletedOrphans: [], reachableCount: 0, abortedReason: prevErr };
    }
  }

  const deletedPrevious: string[] = [];
  for (const name of expiredPrevious) {
    const full = join(input.directory, name);
    await unlink(full).catch((err) => { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; });
    deletedPrevious.push(name);
  }

  const deletedOrphans: string[] = [];
  for (const name of entries) {
    if (!/^(?:baseline|seed|historical|delta)-[a-zA-Z0-9.-]+\.bin$/.test(name)) continue;
    if (reachable.has(name)) continue;
    const full = join(input.directory, name);
    try {
      const st = await lstat(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (st.mtimeMs < cutoffMs) {
        await unlink(full).catch((err) => { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; });
        deletedOrphans.push(name);
      }
    } catch {
      // Ignore vanished file.
    }
  }
  return { deletedPrevious, deletedOrphans, reachableCount: reachable.size };
}

/** Enumerate `current.bin` and all valid `previous-*.bin` epochs in a continuation directory. */
export function listContinuationEpochs(directory: string): ContinuationEpochSummary[] {
  if (!existsSync(directory)) return [];
  const names = readdirSync(directory).filter(
    (name) => name === "current.bin" || /^previous-[a-zA-Z0-9-]+\.bin$/.test(name),
  );
  const out: ContinuationEpochSummary[] = [];
  for (const pointerFile of names) {
    const full = join(directory, pointerFile);
    try {
      const st = lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const env = decodeContinuationFileSync(full) as JournalEnvelope | null;
    const ptr = env?.pointer;
    if (!env || env.version !== 2 || !ptr || ptr.version !== 2 || !ptr.baseline?.file) continue;
    let baselineBlock = env.meta?.baselineBlock;
    let headBlock = env.meta?.headBlock;
    if (!Number.isSafeInteger(baselineBlock)) {
      const base = decodeContinuationFileSync(join(directory, ptr.baseline.file));
      baselineBlock =
        base?.pricing?.pricing?.effectiveMids?.source?.number ??
        base?.pricing?.pricing?.sourceBlock ??
        base?.pricing?.raw?.sourceBlock;
    }
    if (!Number.isSafeInteger(headBlock)) {
      if (ptr.head?.file) {
        const headRec = decodeContinuationFileSync(join(directory, ptr.head.file));
        headBlock = headRec?.delta?.source?.number ?? baselineBlock;
      } else {
        headBlock = baselineBlock;
      }
    }
    if (!Number.isSafeInteger(baselineBlock) || !Number.isSafeInteger(headBlock)) continue;
    out.push({
      pointerFile,
      identity: ptr.identity,
      baselineFile: ptr.baseline.file,
      headFile: ptr.head?.file ?? null,
      headSequence: ptr.head?.sequence ?? 0,
      baselineBlock: baselineBlock as number,
      headBlock: headBlock as number,
      readyDir: env.meta?.readyDir ?? null,
      readyFromBlock: env.meta?.readyFromBlock ?? null,
      readyToBlock: env.meta?.readyToBlock ?? null,
      rotatedAtMs: env.meta?.rotatedAtMs ?? null,
    });
  }
  out.sort((a, b) => {
    if (a.pointerFile === "current.bin" && b.pointerFile !== "current.bin") return -1;
    if (b.pointerFile === "current.bin" && a.pointerFile !== "current.bin") return 1;
    return b.headBlock - a.headBlock || b.baselineBlock - a.baselineBlock;
  });
  return out;
}

/** Startup-only reconstruction. Mutates exclusively decoded data; never clones
 * a full row map per delta and never supplies persisted execution authority. */
class ContinuationReplay {
  private effective: EffectiveMidSnapshot;
  private readonly rows;
  private readonly byToken: Map<string, EffectiveAmountReference>;
  private readonly byRow: Map<string, EffectiveAmountReference>;
  private readonly poolOrigins: Map<string, [import("./blockscan-effective-mid.js").EffectiveMidRow, EffectiveAmountReference]>;
  private readonly disabled;
  private readonly startup;
  private readonly routes;
  private readonly pools;
  private readonly headers;
  private readonly samples;
  constructor(private readonly base: LivePricingContinuation) {
    this.effective = base.pricing.pricing.effectiveMids!;
    this.rows = this.effective.rows as Map<string, import("./blockscan-effective-mid.js").EffectiveMidRow>;
    const lineage = base.pricing.lineage;
    this.byToken = new Map(lineage.byToken.map(([key, id]) => [key, lineage.references[id]!]));
    this.byRow = new Map(lineage.byRow.map(([key, id]) => [key, lineage.references[id]!]));
    this.poolOrigins = new Map();
    for (const [key, row, id] of lineage.poolOrigins ?? []) {
      const ref = lineage.references[id];
      if (ref) this.poolOrigins.set(key, [row, ref]);
    }
    for (const [key, row] of this.rows) {
      const ref = this.byRow.get(key);
      if (row.status === "quoted" && ref) this.poolOrigins.set(key, [row, ref]);
    }
    this.disabled = new Set(base.pricing.disabledInstances);
    this.startup = new Map(base.startup.rows);
    this.routes = new Set(base.simRejects.routes); this.pools = new Set(base.simRejects.pools);
    this.headers = new Map(base.amounts.headers.map(h => [h.number, h]));
    this.samples = new Map(base.amounts.samples.map(s => [s.source.number, s]));
  }
  apply(delta: LiveContinuationDelta): void {
    assert(delta.version === 2 && sameSource(delta.previous, this.effective.source) &&
      delta.source.number >= delta.previous.number && delta.source.generation >= delta.previous.generation &&
      (delta.source.number !== delta.previous.number || delta.source.hash === delta.previous.hash), "invalid continuation source chain");
    if (delta.effective) {
      const edit = delta.effective;
      assert(sameSource(edit.source, delta.source), "effective delta source mismatch");
      for (const key of edit.removals) { this.rows.delete(key); this.byRow.delete(key); this.poolOrigins.delete(key); }
      for (const key of edit.dirtyUnfunded ?? []) this.poolOrigins.delete(key);
      for (const [key, row, reference] of edit.updates) {
        assert(key === row.edgeId, "invalid continuation row identity");
        this.rows.set(key, row);
        if (reference) this.byRow.set(key, reference); else this.byRow.delete(key);
        if (row.status === "quoted" && reference) this.poolOrigins.set(key, [row, reference]);
        else if (row.status !== "missing-valuation") this.poolOrigins.delete(key);
      }
      for (const key of edit.tokenRemovals) this.byToken.delete(key);
      for (const [key, ref] of edit.tokenUpdates) this.byToken.set(key, ref);
      const nextEntryTokens = edit.entryTokens ?? this.effective.entryTokens;
      this.effective = { source: edit.source, maxInputPathHops: edit.maxInputPathHops,
        ...(nextEntryTokens?.length ? { entryTokens: nextEntryTokens } : {}),
        reference: edit.reference, referenceWethInput: edit.referenceWethInput,
        wallMs: edit.wallMs, complete: true, rows: this.rows };
    } else assert(sameSource(delta.source, delta.previous), "missing effective delta");
    for (const id of delta.reopenedDisabled ?? []) this.disabled.delete(id);
    for (const id of delta.disabled) this.disabled.add(id);
    if (delta.startup.reset) this.startup.clear();
    for (const [id, row] of delta.startup.rows) this.startup.set(id, row);
    if (delta.simRejects.reset) { this.routes.clear(); this.pools.clear(); }
    for (const id of delta.simRejects.routes) this.routes.add(id);
    for (const id of delta.simRejects.pools) this.pools.add(id);
    if (delta.amounts.reset) { this.headers.clear(); this.samples.clear(); }
    for (const id of delta.amounts.removedHeaders) this.headers.delete(id);
    for (const id of delta.amounts.removedSamples) this.samples.delete(id);
    for (const row of delta.amounts.headers) { this.headers.delete(row.number); this.headers.set(row.number, row); }
    for (const row of delta.amounts.samples) { this.samples.delete(row.source.number); this.samples.set(row.source.number, row); }
  }
  finish(): LivePricingContinuation {
    const references: EffectiveAmountReference[] = [], ids = new Map<EffectiveAmountReference, number>();
    const id = (ref: EffectiveAmountReference) => {
      let found = ids.get(ref);
      if (found === undefined) { found = references.length; ids.set(ref, found); references.push(ref); }
      return found;
    };
    const poolOrigins = [...this.poolOrigins]
      .filter(([key]) => this.rows.get(key)?.status === "missing-valuation")
      .map(([key, [row, ref]]) => [key, row, id(ref)] as const);
    const at = this.effective.source, previous = this.base.pricing.pricing;
    return { ...this.base, pricing: { ...this.base.pricing,
      pricing: { ...previous, sourceBlock: at.number, sourceBlockHash: at.hash, generation: at.generation,
        graph: { ...previous.graph, sourceBlock: at.number, sourceBlockHash: at.hash, generation: at.generation },
        effectiveMids: this.effective },
      lineage: { version: 1, source: at, weth: this.base.pricing.lineage.weth, maxInputPathHops: this.effective.maxInputPathHops,
        ...(this.effective.entryTokens?.length ? { entryTokens: this.effective.entryTokens } : {}),
        references,
        byToken: [...this.byToken].map(([key, ref]) => [key, id(ref)]),
        byRow: [...this.byRow].map(([key, ref]) => [key, id(ref)]),
        ...(poolOrigins.length ? { poolOrigins } : {}) }, disabledInstances: [...this.disabled] },
      startup: { version: 1, rows: [...this.startup] },
      simRejects: { version: 1, routes: [...this.routes], pools: [...this.pools] },
      amounts: { version: 1, headers: [...this.headers.values()], samples: [...this.samples.values()] } };
  }
}

/** Shared live/CLI lifecycle adapter. Native publication edits and auxiliary
 * writes are captured synchronously; bounded serial I/O retains no full-table
 * snapshots after the one-time baseline. Failure is visible and stops saving,
 * never falls back to a full export or skips a record. */
export class LivePricingContinuationWriter {
  private previous: BlockScanStateSnapshot | null = null;
  private raw: BlockScanStateSnapshot | null = null;
  private pending = Promise.resolve();
  private queued = 0;
  private failure: unknown;
  constructor(private readonly input: {
    store: LivePricingContinuationStore; coordinator: StrictCurrentRuntimeCoordinator;
    amounts: BlockScanAmountReference; startup: Pick<StartupExecutionPreflight, "exportContinuation" | "takeContinuationDelta">;
    simRejects: BlockScanSimRejectCache; restored?: boolean;
    edgePricingDigests?: ReadonlyMap<string, string>;
    /** Optional coherent digest resolver invoked synchronously against the exact exported baseline being persisted. */
    resolveBaselineEdgePricingDigests?: (pricing: HistoricalPricingBaseline) => ReadonlyMap<string, string>;
    baselineMeta?: Partial<Omit<ContinuationEpochMeta, "baselineBlock" | "headBlock" | "rotatedAtMs">>;
    rotateOnFirstBaseline?: {
      readonly prevMeta?: Partial<ContinuationEpochMeta>;
      readonly nextMeta?: Partial<Omit<ContinuationEpochMeta, "baselineBlock" | "headBlock" | "rotatedAtMs">>;
      readonly retainBlocks?: number;
      readonly graceMs?: number;
    };
    onEvent: (event: Record<string, unknown>) => void;
  }) {
    if (input.restored) {
      const current = input.coordinator.continuationPricing();
      this.previous = current.pricing; this.raw = current.raw;
      assert(this.previous?.effectiveMids?.complete && this.raw, "restored journal requires installed pricing");
      input.amounts.startContinuationTracking();
    } else if (input.rotateOnFirstBaseline) {
      input.amounts.startContinuationTracking();
    }
  }
  private hotPassActive = false;
  private deferredPricing: BlockScanStateSnapshot | null = null;
  setHotPassActive(active: boolean): void {
    this.hotPassActive = active;
  }
  capture(options?: { readonly fromHotRecordPricing?: boolean }): void {
    if (this.failure) return;
    try {
      const start = performance.now();
      const { raw, pricing } = this.input.coordinator.continuationPricing();
      if (!raw || !pricing?.effectiveMids?.complete) return;
      if (options?.fromHotRecordPricing && this.hotPassActive && this.previous !== null) {
        if (this.deferredPricing === null || this.deferredPricing === pricing) {
          this.deferredPricing = pricing;
          return;
        }
      }
      this.deferredPricing = null;
      assert(this.raw === null || this.raw === raw, "continuation raw basis changed; journal stopped");
      // Keep at most a few small edits in flight. A slow/broken disk cannot
      // retain an unbounded chain of full pricing publications in memory.
      assert(this.queued < 8, "continuation storage backlog; journal stopped");
      const amounts = this.input.amounts.takeContinuationDelta();
      const startup = this.input.startup.takeContinuationDelta();
      const simRejects = this.input.simRejects.takeContinuationDelta();
      const disabled = this.input.coordinator.takeContinuationDisabled();
      const reopenedDisabled = this.input.coordinator.takeContinuationReopenedDisabled?.() ?? [];
      let write: () => Promise<unknown>, kind: string;
      let extraEvent: Record<string, unknown> | undefined;
      if (!this.previous) {
        const exportedPricing = this.input.coordinator.exportHistoricalBaseline();
        const baselineDigests = this.input.resolveBaselineEdgePricingDigests
          ? this.input.resolveBaselineEdgePricingDigests(exportedPricing)
          : this.input.edgePricingDigests;
        const baseline: LivePricingContinuation = {
          version: 1,
          identity: this.input.store.identity,
          pricing: exportedPricing,
          amounts: this.input.amounts.exportHistoricalBaseline(),
          startup: this.input.startup.exportContinuation(),
          simRejects: this.input.simRejects.exportContinuation(),
          ...(baselineDigests ? { edgePricingDigests: new Map(baselineDigests) } : {}),
        };
        let scheduleGcOpts: { readonly retainBlocks?: number; readonly graceMs?: number } | null = null;
        if (this.input.rotateOnFirstBaseline) {
          const rot = this.input.rotateOnFirstBaseline;
          scheduleGcOpts = {
            ...(rot.retainBlocks !== undefined ? { retainBlocks: rot.retainBlocks } : {}),
            ...(rot.graceMs !== undefined ? { graceMs: rot.graceMs } : {}),
          };
          write = async () => {
            const res = await this.input.store.rotateReconciledBaseline(baseline, { ...rot, deferGc: true });
            extraEvent = {
              archivedPointer: res.archivedPointer,
              gcDeferred: true,
            };
          };
          kind = "baseline-rotated";
        } else {
          scheduleGcOpts = {};
          write = () => this.input.store.write(baseline, this.input.baselineMeta, { deferGc: true });
          kind = "baseline";
        }
        const gcHeadBlock = pricing.sourceBlock;
        const gcOpts = scheduleGcOpts;
        const rawWrite = write;
        write = async () => {
          const out = await rawWrite();
          // Detach GC completely out of `this.pending` so large historical continuation directories
          // can never build up `this.queued >= 8` backlog during fast steady-state block arrivals.
          const gcStart = performance.now();
          void this.input.store.runGc(gcHeadBlock, gcOpts).then(
            (gc) => {
              if (!gc.skippedConcurrent) {
                this.input.onEvent({
                  phase: "gc-done",
                  sourceBlock: gcHeadBlock,
                  wallMs: performance.now() - gcStart,
                  deletedPrevious: gc.deletedPrevious.length,
                  deletedOrphans: gc.deletedOrphans.length,
                  reachableCount: gc.reachableCount,
                  ...(gc.abortedReason ? { abortedReason: gc.abortedReason } : {}),
                });
              }
            },
            () => {},
          );
          return out;
        };
      } else {
        const effective = pricing === this.previous ? null : exportEffectiveMidReplayDelta(pricing.effectiveMids, this.previous.effectiveMids!);
        if (!effective && !disabled.length && !reopenedDisabled.length && !startup.reset && !startup.rows.length && !simRejects.reset &&
          !simRejects.routes.length && !simRejects.pools.length && !amounts.reset && !amounts.headers.length &&
          !amounts.samples.length && !amounts.removedHeaders.length && !amounts.removedSamples.length) return;
        const delta: LiveContinuationDelta = { version: 2, previous: this.previous.effectiveMids!.source,
          source: pricing.effectiveMids.source, effective, disabled,
          ...(reopenedDisabled.length ? { reopenedDisabled } : {}),
          amounts, startup, simRejects };
        write = () => this.input.store.append(delta); kind = "delta";
      }
      this.raw = raw; this.previous = pricing;
      const sourceBlock = pricing.sourceBlock, captureMs = performance.now() - start;
      this.queued++;
      this.pending = this.pending.then(async () => {
        if (this.failure) return;
        const start = performance.now();
        const bytes = await write();
        this.input.onEvent({ phase: "saved", kind, sourceBlock, captureMs, wallMs: performance.now() - start,
          ...(extraEvent ?? {}),
          ...(typeof bytes === "number" ? { bytes } : {}) });
      }).catch(error => this.fail(error)).finally(() => { this.queued--; });
    } catch (error) { this.fail(error); }
  }
  private fail(error: unknown) {
    if (this.failure) return;
    this.failure = error;
    this.input.amounts.stopContinuationTracking();
    this.input.onEvent({ phase: "save-failed", previousCompleteCommitRetained: true,
      reason: String(error).replace(/https?:\/\/[^\s"'`]+/g, "[REDACTED_RPC]") });
  }
  async flush(): Promise<void> {
    if (this.deferredPricing !== null) {
      this.hotPassActive = false;
      this.capture();
    }
    await this.pending;
    if (this.failure) throw this.failure;
  }
}

/** A sealed pointer is compared before and after both reads of the immutable source journal. */
export function liveContinuationPointer(directory: string): {identity:string;digest:string} {
  const bytes=readFileSync(join(directory,"current.bin"));
  const digest=sha(bytes.subarray(65));
  assert(bytes[64]===10 && bytes.subarray(0,64).toString()===digest,"invalid parent pointer checksum");
  const p=deserialize(bytes.subarray(65));
  assert(p.version===2 && p.pointer?.version===2 && /^[a-f0-9]{64}$/.test(p.pointer.identity),"invalid subset parent pointer");
  return {identity:p.pointer.identity,digest:sha(bytes)};
}

/** Reconcile one live Family selection within one sealed Ready, in either direction. */
export async function reconcileLiveContinuationFamilies(input: {
  parent: LivePricingContinuation;
  identity: string;
  liveFamilies: readonly string[];
  priorFamilies: readonly string[];
  owner: (edge:TokenEdge)=>string | undefined;
  rawGraph: VerifiedGraphView;
  graph: VerifiedGraphView;
  weth: string;
  prepareRaw: (previous: BlockScanStateSnapshot, graph: VerifiedGraphView) => Promise<BlockScanStateSnapshot>;
  rebuild: (raw: BlockScanStateSnapshot, previous: EffectiveMidSnapshot,
    touched: ReadonlySet<string>, disabled: ReadonlySet<string>) => Promise<EffectiveMidSnapshot>;
}): Promise<LivePricingContinuation> {
  const { parent, graph, rawGraph } = input;
  const allowed = new Set(input.liveFamilies), priorFamilies = new Set(input.priorFamilies);
  assert(allowed.size > 0 && allowed.size === input.liveFamilies.length &&
    priorFamilies.size > 0 && priorFamilies.size === input.priorFamilies.length, "invalid live Family selection");
  const prior = parent.pricing.pricing, raw = parent.pricing.raw, effective = prior.effectiveMids;
  assert(effective?.complete && graph.sourceBlock === prior.sourceBlock && graph.sourceBlockHash === prior.sourceBlockHash &&
    graph.generation === prior.generation && rawGraph.generation === raw.generation &&
    rawGraph.sourceBlock === raw.sourceBlock && rawGraph.sourceBlockHash === raw.sourceBlockHash, "selection anchors differ");
  const keys = new Set(graph.edges.map(blockScanEdgeKey));
  assert.equal(keys.size, graph.edges.length, "duplicate selected edge");
  for (const [before, after] of [[prior.graph, graph], [raw.graph, rawGraph]] as const) {
    const oldEdges = new Map(before.edges.map(edge => [blockScanEdgeKey(edge), edge]));
    const nextEdges = new Map(after.edges.map(edge => [blockScanEdgeKey(edge), edge]));
    assert.equal(nextEdges.size, after.edges.length, "duplicate selected edge");
    for (const edge of before.edges) {
      const family = input.owner(edge);
      assert(family && priorFamilies.has(family), "unbound parent edge owner");
      if (allowed.has(family)) assert.deepEqual(nextEdges.get(blockScanEdgeKey(edge)), edge, "retained edge metadata changed");
    }
    for (const edge of after.edges) {
      const family = input.owner(edge), old = oldEdges.get(blockScanEdgeKey(edge));
      assert(family && allowed.has(family), "unbound selected edge owner");
      if (old) assert.deepEqual(edge, old, "retained edge metadata changed");
      else assert(!priorFamilies.has(family), "retained Family changed its Ready edge set");
    }
  }
  restoreEffectiveMidReplayState(effective, parent.pricing.lineage, prior.graph.edges, input.weth);
  // The same raw reconciliation runs for add/remove/mixed/no-op selections.
  // Its production session reads only new Ready instances at the old raw anchor.
  const rawPricing = await input.prepareRaw(raw, rawGraph);
  assert(rawPricing.graph === rawGraph && rawPricing.sourceBlock === raw.sourceBlock &&
    rawPricing.sourceBlockHash === raw.sourceBlockHash && rawPricing.generation === raw.generation,
    "reconciled raw pricing source or graph differs");
  const owners = rawPricing.pricingFamilyIdByEdgeKey!, states = rawPricing.pricingStateKeyByEdgeKey!;
  const pricedKeys = new Set(graph.edges.filter(edge => scannerConsumesEdge(edge) || states.has(blockScanEdgeKey(edge))).map(blockScanEdgeKey));
  for (const key of pricedKeys) {
    assert(states.has(key) && owners.has(key), "selected Ready pricing metadata is missing");
    if (effective.rows.has(key)) {
      assert.equal(states.get(key), prior.pricingStateKeyByEdgeKey?.get(key), "retained state key changed");
      assert.equal(owners.get(key), prior.pricingFamilyIdByEdgeKey?.get(key), "retained pricing owner changed");
    }
  }
  const affected = new Set<string>();
  const affectedRows = new Set<string>();
  for (const [key, ref] of parent.pricing.lineage.byRow) {
    if (keys.has(key) && parent.pricing.lineage.references[ref]!.path.some(step => !keys.has(step.edgeId))) {
      const state = states.get(key); assert(state, "retained effective row lost its state key"); affected.add(state.toLowerCase()); affectedRows.add(key);
    }
  }
  const groups = new Map(graph.edges.map(edge => [JSON.stringify([owners.get(blockScanEdgeKey(edge)),edgeInstanceKey(edge)]),true]));
  const disabledInstances = parent.pricing.disabledInstances.filter(key => groups.has(key));
  const disabledGroups = new Set(disabledInstances);
  const pool = (edge: TokenEdge) => edge.instanceKey ?? JSON.stringify([edge.adapterId,edge.target.toLowerCase(),edge.poolId?.toLowerCase() ?? null]);
  const selectedPools = new Set(graph.edges.map(pool));
  const pools = parent.simRejects.pools.filter(id => selectedPools.has(id)), rejected = new Set(pools);
  const rows = parent.startup.rows.filter(([id,entry]) => keys.has(id) &&
    Array.isArray(entry.observation.prefixEdges) && entry.observation.prefixEdges.every(edge => keys.has(edge)));
  // A bare previous final-sim pool key cannot prove which prefix established it.
  // Carry a retained denial only if the normal target-revert policy independently
  // derives it from a surviving observation. Otherwise refuse the migration.
  const provedDenials = new BlockScanSimRejectCache();
  applyStartupTargetFilters({enabled:true,edges:graph.edges,rows:rows.map(([,entry])=>entry.observation),
    cache:provedDenials,record:()=>{}});
  const provedPools = new Set(provedDenials.exportContinuation().pools);
  assert(pools.every(key=>provedPools.has(key)), "retained pool denial lacks surviving prefix evidence");
  const group = (edge: TokenEdge) => JSON.stringify([owners.get(blockScanEdgeKey(edge)),edgeInstanceKey(edge)]);
  // An automatic all-directions failure is amount-dependent. Recheck the entire retained
  // instance if a prefix disappeared, or its tombstone no longer carries the original prefix.
  // An explicit attributed pool revert stays binding independently of this auto policy.
  const recheck = new Set<string>();
  for (const edge of graph.edges) {
    const id = blockScanEdgeKey(edge), key = group(edge);
    if (disabledGroups.has(key) && !rejected.has(pool(edge)) &&
        (affectedRows.has(id) || effective.rows.get(id)?.status === "disabled-for-run")) recheck.add(key);
  }
  const disabled = new Set<string>();
  for (const edge of graph.edges) {
    const id = blockScanEdgeKey(edge), key = group(edge);
    if (rejected.has(pool(edge)) || (disabledGroups.has(key) && !recheck.has(key))) disabled.add(id);
    else if (recheck.has(key)) {
      const state = states.get(id); assert(state, "automatic exclusion lost its state key");
      affected.add(state.toLowerCase());
    }
  }
  const next = await input.rebuild(rawPricing, effective, affected, disabled);
  assert(sameSource(next.source, effective.source), "selected effective source changed");
  assert(next.complete && next.rows.size === pricedKeys.size && [...next.rows.keys()].every(key => pricedKeys.has(key)), "incomplete selected price table");
  // Apply the producer's positive-input, all-directions failure rule to the new evidence.
  // In particular, missing valuation cannot keep an old automatic exclusion alive.
  const perBlock = new Set(rawPricing.perBlockRefreshStateKeys);
  for (const edge of graph.edges) {
    const key = group(edge);
    if (!recheck.has(key)) continue;
    const id = blockScanEdgeKey(edge), row = next.rows.get(id), state = states.get(id);
    const failed = row && row.amountIn !== null && row.amountIn > 0n &&
      (row.status === "quote-failed" || row.status === "unsupported" || row.status === "no-output") &&
      (state === undefined || !perBlock.has(state));
    if (!failed) disabledGroups.delete(key);
  }
  const lineage = exportEffectiveMidReplayState(next);
  restoreEffectiveMidReplayState(next,lineage,graph.edges,input.weth);
  const pricing = { ...rawPricing, generation: prior.generation, sourceBlock: prior.sourceBlock, sourceBlockHash: prior.sourceBlockHash,
    graph, effectiveMids: next };
  console.log("[searcher/live-family-reconcile] " + JSON.stringify({ source: next.source, parentRows: effective.rows.size,
    liveRows: next.rows.size, addedFamilies: input.liveFamilies.filter(id => !priorFamilies.has(id)),
    removedFamilies: input.priorFamilies.filter(id => !allowed.has(id)), invalidatedStateKeys: affected.size, recheckedAutoExclusions: recheck.size, families: input.liveFamilies, startupObservations: rows.length }));
  return { version: 1, identity: input.identity, amounts: parent.amounts,
    pricing: { version: 1, raw: rawPricing, pricing, lineage, disabledInstances: [...disabledGroups] }, startup: {version:1,rows},
    simRejects: { version:1, pools, routes: parent.simRejects.routes } };
}

/** Existing callers keep the same entry point; there is only one reconciliation flow. */
export const projectLiveContinuationSubset = reconcileLiveContinuationFamilies;

/** Reconcile startup observations and simulation-reject caches across a Ready update:
 * retain startup observations only when target + all prefix steps remain bound,
 * drop stale pools removed from Ready and reopen any pool touched by unbound edges. */
export function reconcileContinuationAuxiliaryToReady(input: {
  readonly startup: StartupContinuationState;
  readonly simRejects: SimRejectContinuation;
  readonly nextEdges: readonly TokenEdge[];
  readonly retainedBoundEdgeIds: ReadonlySet<string>;
  readonly unboundEdgeIds: ReadonlySet<string>;
}): {
  readonly startup: StartupContinuationState;
  readonly simRejects: SimRejectContinuation;
  readonly removedSimRejectPools: number;
} {
  const poolKey = (edge: TokenEdge) =>
    edge.instanceKey ?? JSON.stringify([edge.adapterId, edge.target.toLowerCase(), edge.poolId?.toLowerCase() ?? null]);
  const survivingPools = new Set(input.nextEdges.map(poolKey));
  const unboundPools = new Set(
    input.nextEdges.filter(edge => input.unboundEdgeIds.has(blockScanEdgeKey(edge))).map(poolKey),
  );
  const rows = input.startup.rows.filter(([id, entry]) =>
    input.retainedBoundEdgeIds.has(id) &&
    Array.isArray(entry.observation.prefixEdges) &&
    entry.observation.prefixEdges.every(step => typeof step === "string" && input.retainedBoundEdgeIds.has(step)),
  );
  const pools = input.simRejects.pools.filter(id => survivingPools.has(id) && !unboundPools.has(id));
  return {
    startup: { version: 1, rows },
    simRejects: { version: 1, routes: [], pools },
    removedSimRejectPools: input.simRejects.pools.length - pools.length,
  };
}
