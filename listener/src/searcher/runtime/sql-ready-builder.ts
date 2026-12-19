import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, existsSync, statSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CLAIM_INSTANCES_FORMAT,
  buildClaimInstancesFromObservations,
  loadVerifiedClaimBindingStoreSync,
  loadVerifiedClaimTouchBindingsTableSync,
  writeClaimInstancesAndManifest,
  type ClaimBindingEntry,
  type ClaimInstanceRow,
  type ClaimTouchBindingRow,
} from "../sql-claim-tables.js";
import {
  DEFAULT_PARQUET_STORE_URI,
  getGcsBearerToken,
  parseGcsUri,
  readParquetStoreManifest,
  resolveTraceWindowFromParquetStore,
  runParquetClaimSources,
  runParquetCombinedEdgesAndCensus,
  runParquetFundingSources,
  verifyParquetStoreCoverage,
  withColabA100AutoSession,
  type ParquetStoreManifest,
  type TraceWindow,
} from "../parquet-trace-engine.js";
import {
  createJsonRpcClaimGate2Transport,
  evaluateClaimGate2,
  resolveSelectorNativeClaimProgramDescriptors,
  sealClaimAcceptanceTablesSync,
  type ClaimGate2Transport,
  type ClaimProgramDescriptor,
} from "../claim/claim-acceptance-gates.js";
import {
  evaluateClaimRule4,
  extractClaimTouchBindings,
  type ClaimExternalObservabilityProbeFn,
  type ClaimTraceCallFn,
} from "../claim/claim-touch-bindings.js";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import { resolveVerifiedOfflineOracleTouchFacts } from "../sql-oracle-touch-dependencies.js";
import type { ExternalContractLogFact, ZeroLogLeafWriteFact } from "../parquet-edge-touch-bindings.js";
import { compileSelectorNativeClaimFamily } from "../venues/selector-native-claim.js";
import {
  selectorNativeFamilyId,
  type SelectorNativeExecutionDefinition,
} from "../venues/selector-native-definition.js";
import {
  augmentSqlWithHookDataState,
  mergeSelectorTxCounts,
} from "../sql-incremental-window-cli.js";
import {
  extractParquetTouchBindingsAndFacts,
  loadVerifiedTouchBindingsTableSync,
  writeTouchBindingsTableAtomic,
} from "../parquet-edge-touch-bindings.js";
import {
  PRODUCTION_READY_ARTIFACTS_MANIFEST_FILE,
  PRODUCTION_RELEASE_ARTIFACT_SPECS,
  computeReadyTableRegistryDigest,
  resolveReadyCompanionArtifacts,
  resolveRequiredReadyTables,
  validateReadyCompanionArtifactsContract,
  type ReadyTableRegistrySpec,
} from "../production-startup-package.mjs";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import { sealSqlLiveInput } from "../sql-live-input-cli.js";
import { assertReadyInputContainedInRoot } from "../sql-live-intake.js";
import { loadLiveSqlTables } from "../sql-live-tables.js";
import type { SqlExtraPoolTouch } from "../strict-production-runtime-session.js";
import {
  computeTouchedEngineFingerprint,
  familyTouchedScopeForSelector,
  productionPoolLogScopes,
} from "../venues/production-pool-log-scopes.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const listenerRoot = resolve(__dirname, "../../..");
const repoRoot = resolve(listenerRoot, "..");

export const SHARED_READY_WINDOW_BLOCKS = 7_200;
export const DEFAULT_SHARED_READY_7200_ROOT = join(repoRoot, "replay", "shared-ready-7200");
export const DEFAULT_REPLAY_RUNS_ROOT = join(repoRoot, "replay", "runs");

export interface ReadyPoolEntry {
  readonly readyDir: string;
  readonly inputPath: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly seedStateDir?: string;
  readonly releaseDir?: string | null;
  readonly acceptanceDir?: string | null;
  readonly orderflowWindowPath?: string | null;
}

export type TxReadyResolutionStatus =
  | "COVERED"
  | "STALE_FALLBACK"
  | "OUT_OF_PARQUET_RANGE"
  | "NO_COVERING_READY";

export interface PlannedReadyWindow {
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly coveredTxCount: number;
}

/**
 * Unified causal forward Ready usability rule (shared across --tx, --tx-file, --address, and --target-block):
 * - A 7,200-block Ready package `[fromBlock, toBlock]` (typically `[N - 7199, N]`) initializes its
 *   0-base price table at `baseAnchor = toBlock - 2` (`N - 2`) and evolves forward across
 *   `[toBlock - 2, toBlock - 2 + windowBlocks]` (`[N - 2, N + 7198]`), covering live-aligned target
 *   tx blocks `txBlock ∈ [toBlock, toBlock + windowBlocks]` (`[N, N + 7200]`).
 * - Optional `--strict-cutoff` mode requires `toBlock <= anchorBlock` (`txBlock - 2`) and covers
 *   `anchorBlock ∈ [toBlock, toBlock + windowBlocks]` (`txBlock ∈ [toBlock + 2, toBlock + 2 + windowBlocks]`).
 */
export function isReadyUsableForTx(
  pkg: Pick<ReadyPoolEntry, "fromBlock" | "toBlock">,
  txBlock: number,
  options?: {
    readonly strictCutoff?: boolean;
    readonly anchorBlock?: number;
    readonly windowBlocks?: number;
  },
): boolean {
  const forwardHorizon = options?.windowBlocks ?? SHARED_READY_WINDOW_BLOCKS;
  if (options?.strictCutoff) {
    const anchor = options.anchorBlock ?? txBlock - 2;
    return pkg.toBlock <= anchor && anchor <= pkg.toBlock + forwardHorizon;
  }
  return pkg.toBlock <= txBlock && txBlock <= pkg.toBlock + forwardHorizon;
}

/**
 * Select the best usable Ready package from the shared pool for a single tx.
 * Prefers the freshest Ready cutoff (`toBlock` descending, minimizing forward log-catchup distance
 * from `baseAnchor = toBlock - 2` to `txBlock - 2`), breaking ties by narrowest span.
 */
export function selectReadyFromPool(
  pool: readonly ReadyPoolEntry[],
  txBlock: number,
  options?: {
    readonly strictCutoff?: boolean;
    readonly anchorBlock?: number;
    readonly windowBlocks?: number;
  },
): ReadyPoolEntry | null {
  const usable = pool.filter((pkg) => isReadyUsableForTx(pkg, txBlock, options));
  if (usable.length === 0) return null;
  usable.sort((a, b) => {
    if (b.toBlock !== a.toBlock) return b.toBlock - a.toBlock;
    const spanA = a.toBlock - a.fromBlock;
    const spanB = b.toBlock - b.fromBlock;
    return spanA - spanB;
  });
  return usable[0]!;
}

/**
 * Compute minimal causal forward 7,200-block Ready windows needed to cover all uncovered txs:
 * each window `[B - 7199, B]` looks back 7,200 blocks from launch cutoff `B` and serves forward
 * targets `T ∈ [B, B + 7200]` via a single forward price table `[B - 2, B + 7198]`.
 * When `maxToBlock` (Parquet upper bound) is supplied, `B` is clamped to `maxToBlock` so live txs
 * within `[maxToBlock, maxToBlock + 7200]` immediately reuse the causal Ready table anchored at
 * `maxToBlock` without waiting for Parquet to sync ahead.
 */
export function planMinimalReadyWindows(
  txBlocks: readonly number[],
  existingPool: readonly Pick<ReadyPoolEntry, "fromBlock" | "toBlock">[],
  options?: {
    readonly windowBlocks?: number;
    readonly strictCutoff?: boolean;
    readonly minFromBlock?: number;
    readonly maxToBlock?: number;
  },
): readonly PlannedReadyWindow[] {
  const windowBlocks = options?.windowBlocks ?? SHARED_READY_WINDOW_BLOCKS;
  const strictCutoff = options?.strictCutoff ?? false;
  const minFromBlock = options?.minFromBlock ?? 1;
  const maxToBlock = options?.maxToBlock;

  const poolStub: ReadyPoolEntry[] = existingPool.map((p, idx) => ({
    readyDir: `pool-${idx}`,
    inputPath: `pool-${idx}/sql-live-input.json`,
    fromBlock: p.fromBlock,
    toBlock: p.toBlock,
  }));

  const uncovered = txBlocks
    .filter((b) => selectReadyFromPool(poolStub, b, { strictCutoff, windowBlocks }) === null)
    .sort((a, b) => a - b);
  if (uncovered.length === 0) return [];

  const planned: PlannedReadyWindow[] = [];
  let idx = 0;
  while (idx < uncovered.length) {
    const t = uncovered[idx]!;
    const idealTo = strictCutoff ? t - 2 : t;
    const toBlock = maxToBlock !== undefined ? Math.min(idealTo, maxToBlock) : idealTo;
    if (toBlock < minFromBlock) {
      idx++;
      continue;
    }
    const fromBlock = Math.max(minFromBlock, toBlock - (windowBlocks - 1));
    const win = { fromBlock, toBlock };
    if (!isReadyUsableForTx(win, t, { strictCutoff, windowBlocks })) {
      idx++;
      continue;
    }
    let coveredTxCount = 0;
    while (
      idx < uncovered.length &&
      isReadyUsableForTx(win, uncovered[idx]!, { strictCutoff, windowBlocks })
    ) {
      coveredTxCount++;
      idx++;
    }
    if (coveredTxCount > 0) {
      planned.push({ fromBlock, toBlock, coveredTxCount });
    }
  }
  return planned;
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const joinUri = (base: string, rel: string): string =>
  `${base.replace(/\/+$/, "")}/${rel.replace(/^\/+/, "")}`;

async function importRepoScript(scriptName: string): Promise<Record<string, any>> {
  const fullPath = join(repoRoot, "scripts", scriptName);
  return import(pathToFileURL(fullPath).href) as Promise<Record<string, any>>;
}

function isFullPinnedWindow(window: PinnedOrBlockRangeWindow): window is TraceWindow {
  const candidate = window as Partial<TraceWindow>;
  return (
    candidate.chainId === 1 &&
    typeof candidate.firstTime === "string" &&
    typeof candidate.lastTime === "string" &&
    typeof candidate.transactions === "string" &&
    typeof candidate.headHash === "string"
  );
}

export type PinnedOrBlockRangeWindow =
  | TraceWindow
  | {
      readonly fromBlock: number;
      readonly toBlock: number;
    };

export interface ReadyPackageRef {
  readonly readyDir: string;
  readonly inputPath: string;
  readonly inputSha256: string;
  readonly manifestPath: string;
  readonly edgeFilePath: string;
  readonly fundingPath: string;
  readonly claimManifestPath?: string;
  readonly claimFilePath?: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly cutoffHash: string;
  readonly edgeRows: number;
  readonly fundingOffers: number;
  readonly claimRows?: number;
}

export interface VerifyReadyPackageOptions {
  readonly readyRoot?: string;
  readonly strictMaxToBlock?: number;
  readonly requireCompleteCompanionTables?: boolean;
  readonly hostKind?: string;
}

export interface ImportReadyPackageInput {
  readonly sourceReadyDir: string;
  readonly targetReadyRoot: string;
  readonly subDirName?: string;
  readonly strictMaxToBlock?: number;
  readonly touchBindingsSha256?: string;
  readonly claimBindingsSha256?: string;
  readonly claimTouchBindingsSha256?: string;
}

export interface BuildSqlReadyInput {
  readonly window: PinnedOrBlockRangeWindow;
  readonly outReadyRoot: string;
  readonly subDirName?: string;
  readonly strictMaxToBlock?: number;
  readonly parquetStoreUri?: string;
  readonly snapshotAt?: string;
  readonly maxBytes?: string;
  readonly previousManifestPath?: string;
  readonly previousManifestSha256?: string;
  readonly hostKind?: string;
  readonly skipCompanionTables?: boolean;
  readonly rpcUrl?: string;
  readonly verifiedOracleTouchTargetsByEdge?: ReadonlyMap<string, ReadonlySet<string>>;
}

function resolveReadyEntryFile(readyDirOrInputFile: string): string {
  const resolved = resolve(readyDirOrInputFile);
  assert(existsSync(resolved), `Ready package path does not exist: ${resolved}`);
  const st = statSync(resolved);
  if (st.isFile()) return resolved;
  assert(st.isDirectory(), `Ready package path must be a file or directory: ${resolved}`);
  return join(resolved, "sql-live-input.json");
}

async function gcsGetBytesOrNull(uri: string): Promise<Buffer | null> {
  const parsed = parseGcsUri(uri);
  assert(parsed && parsed.object.length > 0, `invalid GCS object URI: ${uri}`);
  const url = `https://storage.googleapis.com/storage/v1/b/${parsed.bucket}/o/${encodeURIComponent(parsed.object)}?alt=media`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const token = getGcsBearerToken(attempt > 0);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    const errBody = await res.text().catch(() => "");
    if (![401, 429, 500, 502, 503, 504].includes(res.status) || attempt === 3) {
      throw new Error(`GCS GET ${uri} failed (${res.status}): ${errBody.slice(0, 400)}`);
    }
    await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
  }
  throw new Error(`GCS GET ${uri} exhausted retries`);
}

/**
 * Internal source selection: reads exclusively from the primary GCS Parquet store
 * (`DEFAULT_PARQUET_STORE_URI`) or an already-materialized GCS replay-window Parquet
 * cache. Direct BigQuery export is prohibited project-wide; operators must update the
 * GCS Parquet store explicitly via `sync-parquet-source` first.
 */
async function ensureCertifiedParquetWindowStore(options: {
  readonly primaryStoreUri: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly maxBytes: bigint;
}): Promise<{ readonly storeUri: string; readonly manifest: ParquetStoreManifest }> {
  const { primaryStoreUri, fromBlock, toBlock } = options;
  let primaryWindowLabel = "";
  if (primaryStoreUri.startsWith("gs://")) {
    const primaryManifest = await readParquetStoreManifest(primaryStoreUri);
    primaryWindowLabel = `${primaryManifest.window.fromBlock}..${primaryManifest.window.toBlock}`;
    if (
      fromBlock >= primaryManifest.window.fromBlock &&
      toBlock <= primaryManifest.window.toBlock
    ) {
      return { storeUri: primaryStoreUri, manifest: primaryManifest };
    }
  } else {
    const localManifest = await readParquetStoreManifest(primaryStoreUri);
    return { storeUri: primaryStoreUri, manifest: localManifest };
  }

  const parsedPrimary = parseGcsUri(primaryStoreUri);
  assert(parsedPrimary, `expected gs:// primary Parquet store URI, got ${primaryStoreUri}`);
  const parentPrefix = parsedPrimary.object.includes("/")
    ? parsedPrimary.object.slice(0, parsedPrimary.object.lastIndexOf("/"))
    : parsedPrimary.object;
  const windowStoreUri = `gs://${parsedPrimary.bucket}/${parentPrefix}/replay-windows/win-${fromBlock}-${toBlock}`;
  const manifestUri = joinUri(windowStoreUri, "manifest.json");

  const existingManifestBytes = await gcsGetBytesOrNull(manifestUri);
  if (existingManifestBytes !== null) {
    const existing = await readParquetStoreManifest(windowStoreUri);
    if (existing.window.fromBlock === fromBlock && existing.window.toBlock === toBlock) {
      return { storeUri: windowStoreUri, manifest: existing };
    }
  }

  throw new Error(
    `BIGQUERY_PROHIBITED: Requested window ${fromBlock}..${toBlock} is outside GCS Parquet store ${primaryStoreUri} (${primaryWindowLabel || "unknown"}). Direct BigQuery queries from sql-ready-builder are disabled project-wide; update the GCS Parquet source store explicitly via sync-parquet-source (MEV_ALLOW_BIGQUERY_PARQUET_SYNC=1) first.`,
  );
}

export interface ParquetStoreBounds {
  readonly storeUri: string;
  readonly fromBlock: number;
  readonly toBlock: number;
}

/** Read-only helper returning the primary GCS Parquet store's canonical block range ($0 BigQuery). */
export async function getPrimaryParquetStoreBounds(
  parquetStoreUri = DEFAULT_PARQUET_STORE_URI,
): Promise<ParquetStoreBounds> {
  const manifest = await readParquetStoreManifest(parquetStoreUri);
  return Object.freeze({
    storeUri: parquetStoreUri,
    fromBlock: manifest.window.fromBlock,
    toBlock: manifest.window.toBlock,
  });
}

const cachedDiscoveryRulesDigestByRegistry = new Map<string, string>();
let cachedBaseDiscoverySqlAndPhysics: string | undefined;

/**
 * Compute a deterministic digest of the active live selector discovery SQL + rule set
 * + Ready companion table registry so shared 7,200-block Ready packages auto-namespace
 * and invalidate cleanly whenever discovery rules or required companion tables change.
 */
export async function computeCurrentDiscoveryRulesDigest(
  extraTableSpecs?: readonly Partial<ReadyTableRegistrySpec>[],
): Promise<string> {
  const registryDigest = computeReadyTableRegistryDigest(extraTableSpecs);
  const existing = cachedDiscoveryRulesDigestByRegistry.get(registryDigest);
  if (existing !== undefined) return existing;
  if (cachedBaseDiscoverySqlAndPhysics === undefined) {
    const { renderIndependentTraceEdges } = await importRepoScript("independent-trace-edges.mjs");
    const dummyWindow: TraceWindow = {
      chainId: 1,
      fromBlock: 1,
      toBlock: 1,
      firstTime: "2020-01-01T00:00:00.000000Z",
      lastTime: "2020-01-01T00:00:00.000000Z",
      headHash: `0x${"0".repeat(64)}`,
      transactions: "0",
    };
    const sql = (await renderIndependentTraceEdges(dummyWindow, {
      liveSelectorsOnly: true,
      fixedSource: { snapshotAt: "2020-01-01T00:00:00.000000Z" },
      familyDiscovery: 2,
    })) as string;
    const physicsSrc = await readFile(
      join(listenerRoot, "src/searcher/live-conversion-physics.mjs"),
      "utf8",
    );
    cachedBaseDiscoverySqlAndPhysics = sql + "\0" + physicsSrc;
  }
  const digest = sha256(cachedBaseDiscoverySqlAndPhysics + "\0" + registryDigest).slice(0, 12);
  cachedDiscoveryRulesDigestByRegistry.set(registryDigest, digest);
  return digest;
}

export interface MaterializedReadyCompanionTablesResult {
  readonly manifestPath: string;
  readonly registryDigest: string;
  readonly tables: Readonly<
    Record<
      string,
      {
        readonly fileName: string;
        readonly path: string;
        readonly sha256: string;
        readonly schemaVersion: number;
      }
    >
  >;
}

/**
 * Shared production companion table materializer used by both Unified Acceptance and
 * `buildSqlReadyPackage` (Ready 7200 replay) so all required tables registered in
 * `PRODUCTION_READY_TABLE_REGISTRY` (including Touch v2 and any newly registered
 * required tables) are generated, verified, and sealed into `ready-artifacts-manifest.json`.
 */
export async function materializeReadyCompanionTables(input: {
  readonly readyDir: string;
  readonly readyFormat?: string;
  readonly hasClaimSelectors?: boolean;
  readonly hostKind?: string;
  readonly edges: readonly SqlPriceEdge[];
  readonly sourceEdgesSha256: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly anchorBlockHash: string;
  readonly parquetStoreUri?: string;
  readonly edgesDir?: string;
  readonly rpcUrl?: string;
  readonly verifiedOracleTouchTargetsByEdge?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly resolveOracleTouchFacts?: typeof resolveVerifiedOfflineOracleTouchFacts;
  readonly extractParquetTouchBindings?: typeof extractParquetTouchBindingsAndFacts;
  readonly claimInstances?: readonly ClaimInstanceRow[];
  readonly sourceClaimsSha256?: string;
  readonly approvedClaimBindings?: Readonly<Record<string, ClaimBindingEntry>>;
  readonly claimTouchRows?: readonly ClaimTouchBindingRow[];
  readonly claimGate2Transport?: ClaimGate2Transport;
  readonly claimTraceCall?: ClaimTraceCallFn;
  readonly claimProbeObservability?: ClaimExternalObservabilityProbeFn;
  readonly externalContractFacts?: ReadonlyMap<string, ExternalContractLogFact>;
  readonly leafWriteFacts?: ReadonlyMap<string, ZeroLogLeafWriteFact>;
  readonly offlineTouchesByEdgeKey?: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  readonly offlineResourceKeysByEdgeKey?: ReadonlyMap<string, readonly string[]>;
  readonly offlineQuarantinedEdgeKeys?: ReadonlySet<string>;
  readonly customGenerators?: Readonly<
    Record<
      string,
      (ctx: {
        readonly readyDir: string;
        readonly fromBlock: number;
        readonly toBlock: number;
        readonly anchorBlockHash: string;
        readonly sourceEdgesSha256: string;
        readonly readyFormat: string;
      }) => Buffer | Uint8Array | string | Promise<Buffer | Uint8Array | string>
    >
  >;
  readonly extraTableSpecs?: readonly Partial<ReadyTableRegistrySpec>[];
}): Promise<MaterializedReadyCompanionTablesResult> {
  const readyDir = resolve(input.readyDir);
  const readyFormat = input.readyFormat ?? "sql-live-input/v2";
  const anchorBlockHash = input.anchorBlockHash.toLowerCase();
  const sourceEdgesSha256 = input.sourceEdgesSha256.toLowerCase();
  const requiredSpecs = resolveRequiredReadyTables({
    readyFormat,
    hasClaimSelectors: Boolean(input.hasClaimSelectors),
    hostKind: input.hostKind ?? "replay",
    extraTableSpecs: input.extraTableSpecs,
  });
  const registryDigest = computeReadyTableRegistryDigest(input.extraTableSpecs);
  const tables: Record<
    string,
    {
      readonly fileName: string;
      readonly path: string;
      readonly sha256: string;
      readonly schemaVersion: number;
    }
  > = {};

  for (const spec of requiredSpecs) {
    const destPath = join(readyDir, spec.readyFileName);
    if (spec.id === "edgeTouchBindings") {
      const expectedDigests: Record<string, string> = {};
      for (const edge of input.edges) {
        const sel = edge.selector.toLowerCase();
        if (Object.hasOwn(expectedDigests, sel)) continue;
        const fam = familyTouchedScopeForSelector(sel);
        if (fam) expectedDigests[sel] = fam.touchedDigest;
      }
      let existingVerified: ReturnType<typeof loadVerifiedTouchBindingsTableSync> | undefined;
      if (existsSync(destPath)) {
        try {
          const candidate = loadVerifiedTouchBindingsTableSync(destPath, undefined, {
            enforceSourceEdgesSha256: sourceEdgesSha256,
            enforceChainId: 1,
            enforceAnchorBlockHash: anchorBlockHash,
            enforceEngineFingerprint: computeTouchedEngineFingerprint(),
            enforceTouchedDigestBySelector: expectedDigests,
          });
          if ((candidate.header.probeOutageEdgeCount ?? 0) === 0) {
            existingVerified = candidate;
          }
        } catch (err) {
          if (!input.parquetStoreUri || input.offlineTouchesByEdgeKey) {
            throw err;
          }
        }
      }
      if (existingVerified) {
        tables[spec.id] = Object.freeze({
          fileName: spec.readyFileName,
          path: destPath,
          sha256: existingVerified.sha256,
          schemaVersion: spec.schemaVersion,
        });
      } else if (input.parquetStoreUri && !input.offlineTouchesByEdgeKey) {
        const { sqlSelectorModules } = await import("../sql-edge-live-producer.js");
        const definitions = new Map<string, SelectorNativeExecutionDefinition>();
        for (const [sel, mod] of sqlSelectorModules.entries()) {
          if (mod.definition.domain !== "funding" && "programs" in mod.definition) {
            definitions.set(sel, mod.definition as SelectorNativeExecutionDefinition);
          }
        }
        const effectiveRpcUrl =
          input.rpcUrl?.trim() ||
          process.env.SEARCHER_LIVE_RPC_URL?.trim() ||
          process.env.MAINNET_RPC_URL?.trim() ||
          "";
        const extractFn = input.extractParquetTouchBindings ?? extractParquetTouchBindingsAndFacts;
        let verifiedOracleTouchTargetsByEdge = input.verifiedOracleTouchTargetsByEdge;
        if (
          !verifiedOracleTouchTargetsByEdge &&
          input.extractParquetTouchBindings &&
          input.resolveOracleTouchFacts &&
          effectiveRpcUrl
        ) {
          verifiedOracleTouchTargetsByEdge = await input.resolveOracleTouchFacts({
            rpcUrl: effectiveRpcUrl,
            anchorBlock: input.toBlock,
            anchorBlockHash,
            edges: input.edges,
            definitions,
            cacheDir: readyDir,
          });
        }
        const extracted = await extractFn({
          storeUri: input.parquetStoreUri,
          fromBlock: input.fromBlock,
          toBlock: input.toBlock,
          edges: input.edges,
          sourceEdgesSha256,
          anchorBlock: input.toBlock,
          anchorBlockHash,
          ...(input.edgesDir ? { edgesDir: input.edgesDir } : {}),
          touchBindingsDir: readyDir,
          cacheDir: readyDir,
          ...(effectiveRpcUrl ? { rpcUrl: effectiveRpcUrl } : {}),
          definitions,
          poolLogScopes: productionPoolLogScopes(),
          ...(verifiedOracleTouchTargetsByEdge
            ? { verifiedOracleTouchTargetsByEdge }
            : {}),
          ...(input.resolveOracleTouchFacts
            ? { resolveOracleTouchFacts: input.resolveOracleTouchFacts }
            : {}),
        });
        await chmod(extracted.filePath, 0o444);
        tables[spec.id] = Object.freeze({
          fileName: spec.readyFileName,
          path: extracted.filePath,
          sha256: extracted.sha256,
          schemaVersion: spec.schemaVersion,
        });
      } else {
        const written = writeTouchBindingsTableAtomic({
          filePath: destPath,
          sourceEdgesSha256,
          fromBlock: input.fromBlock,
          toBlock: input.toBlock,
          chainId: 1,
          anchorBlockHash,
          edges: input.edges,
          touchesByEdgeKey: input.offlineTouchesByEdgeKey ?? new Map(),
          resourceKeysByEdgeKey: input.offlineResourceKeysByEdgeKey ?? new Map(),
          ...(input.offlineQuarantinedEdgeKeys ? { quarantinedEdgeKeys: input.offlineQuarantinedEdgeKeys } : {}),
        });
        await chmod(destPath, 0o444);
        tables[spec.id] = Object.freeze({
          fileName: spec.readyFileName,
          path: destPath,
          sha256: written.sha256,
          schemaVersion: spec.schemaVersion,
        });
      }
      continue;
    }

    if (spec.id === "claimBindings" || spec.id === "claimTouchBindings") {
      if (tables[spec.id]) continue;
      const claimBindingsDest = join(readyDir, PRODUCTION_RELEASE_ARTIFACT_SPECS.claimBindingsFileName);
      const claimTouchDest = join(readyDir, PRODUCTION_RELEASE_ARTIFACT_SPECS.claimTouchBindingsFileName);
      if (existsSync(claimBindingsDest) && existsSync(claimTouchDest)) {
        const verifiedCb = loadVerifiedClaimBindingStoreSync(claimBindingsDest, undefined, {
          ...(input.sourceClaimsSha256 ? { enforceSourceClaimsSha256: input.sourceClaimsSha256 } : {}),
          enforceAnchorBlockHash: anchorBlockHash,
        });
        const verifiedCtb = loadVerifiedClaimTouchBindingsTableSync(claimTouchDest, undefined, {
          ...(input.sourceClaimsSha256 ? { enforceSourceClaimsSha256: input.sourceClaimsSha256 } : {}),
          enforceSourceClaimBindingsSha256: verifiedCb.sha256,
          enforceChainId: 1,
          enforceAnchorBlockHash: anchorBlockHash,
        });
        tables.claimBindings = Object.freeze({
          fileName: PRODUCTION_RELEASE_ARTIFACT_SPECS.claimBindingsFileName,
          path: claimBindingsDest,
          sha256: verifiedCb.sha256,
          schemaVersion: 1,
        });
        tables.claimTouchBindings = Object.freeze({
          fileName: PRODUCTION_RELEASE_ARTIFACT_SPECS.claimTouchBindingsFileName,
          path: claimTouchDest,
          sha256: verifiedCtb.sha256,
          schemaVersion: 2,
        });
        continue;
      }
      if (input.sourceClaimsSha256) {
        let approvedBindings: Record<string, ClaimBindingEntry> = {};
        let touchRows: ClaimTouchBindingRow[] = [];
        if (input.approvedClaimBindings && input.claimTouchRows) {
          approvedBindings = { ...input.approvedClaimBindings };
          touchRows = [...input.claimTouchRows];
        } else if ((input.claimInstances ?? []).length > 0) {
          const effectiveRpcUrl =
            input.rpcUrl?.trim() ||
            process.env.SEARCHER_LIVE_RPC_URL?.trim() ||
            process.env.MAINNET_RPC_URL?.trim() ||
            "";
          assert(
            effectiveRpcUrl || input.claimGate2Transport,
            "Ready companion Claim materialization requires rpcUrl or claimGate2Transport for non-empty claimInstances",
          );
          const transport =
            input.claimGate2Transport ?? createJsonRpcClaimGate2Transport(effectiveRpcUrl);
          const anchorSource = {
            number: input.toBlock,
            hash: anchorBlockHash,
            generation: input.toBlock,
          };
          const instances = input.claimInstances!;
          const selectorsPresent = new Set(instances.map((i) => i.selector.toLowerCase()));
          for (const entry of GENERATED_PRODUCTION_FAMILY_ENTRIES) {
            const mod = entry.module.selectorFamilyModule;
            if (mod.definition.domain !== "claim") continue;
            const sel = mod.definition.selector.toLowerCase();
            if (!selectorsPresent.has(sel)) continue;
            const def = mod.definition as SelectorNativeExecutionDefinition;
            const compiledClaim = compileSelectorNativeClaimFamily(def);
            const programDescriptors: ClaimProgramDescriptor[] =
              resolveSelectorNativeClaimProgramDescriptors(def).map((d) => ({
                programId: d.programId,
                programKey: d.programKey,
                programHash: d.programHash,
              }));
            const gate2 = await evaluateClaimGate2({
              selector: sel,
              instances,
              claimPlugin: compiledClaim,
              programs: programDescriptors,
              anchorSource,
              transport,
            });
            const extractedRows = await extractClaimTouchBindings({
              instances,
              bindings: gate2.candidateBindings,
              anchorBlock: input.toBlock,
              anchorSource,
              claimPlugin: compiledClaim,
              fromBlock: input.fromBlock,
              toBlock: input.toBlock,
              ...(effectiveRpcUrl ? { rpcUrl: effectiveRpcUrl } : {}),
              ...(input.claimTraceCall ? { traceCall: input.claimTraceCall } : {}),
              ...(input.claimProbeObservability ? { probeObservability: input.claimProbeObservability } : {}),
              ...(input.externalContractFacts ? { externalContractFacts: input.externalContractFacts } : {}),
              ...(input.leafWriteFacts ? { leafWriteFacts: input.leafWriteFacts } : {}),
              ...(input.parquetStoreUri ? { parquetStoreUri: input.parquetStoreUri } : {}),
            });
            const rule4 = evaluateClaimRule4({
              selector: sel,
              instances,
              bindings: gate2.candidateBindings,
              touchRows: extractedRows,
            });
            const quarantinedSet = new Set(rule4.quarantinedKeys);
            for (const [k, v] of Object.entries(gate2.candidateBindings)) {
              if (!quarantinedSet.has(k)) approvedBindings[k] = v;
            }
            for (const row of extractedRows) {
              touchRows.push(
                quarantinedSet.has(row.claimInstanceKey) && !row.quarantined
                  ? Object.freeze({ ...row, quarantined: true })
                  : row,
              );
            }
          }
        }
        const sealedClaim = sealClaimAcceptanceTablesSync({
          claimBindingsPath: claimBindingsDest,
          claimTouchBindingsPath: claimTouchDest,
          anchorBlock: input.toBlock,
          anchorBlockHash,
          fromBlock: input.fromBlock,
          toBlock: input.toBlock,
          sourceClaimsSha256: input.sourceClaimsSha256,
          approvedBindings,
          touchRows,
        });
        await chmod(claimBindingsDest, 0o444);
        await chmod(claimTouchDest, 0o444);
        tables.claimBindings = Object.freeze({
          fileName: PRODUCTION_RELEASE_ARTIFACT_SPECS.claimBindingsFileName,
          path: claimBindingsDest,
          sha256: sealedClaim.claimBindingsSha256,
          schemaVersion: 1,
        });
        tables.claimTouchBindings = Object.freeze({
          fileName: PRODUCTION_RELEASE_ARTIFACT_SPECS.claimTouchBindingsFileName,
          path: claimTouchDest,
          sha256: sealedClaim.claimTouchBindingsSha256,
          schemaVersion: 2,
        });
      } else if (existsSync(destPath)) {
        const bytes = await readFile(destPath);
        tables[spec.id] = Object.freeze({
          fileName: spec.readyFileName,
          path: destPath,
          sha256: sha256(bytes),
          schemaVersion: spec.schemaVersion,
        });
      }
      continue;
    }

    const gen = input.customGenerators?.[spec.id] ?? spec.generate;
    assert(
      typeof gen === "function",
      `required Ready table '${spec.id}' (${spec.readyFileName}) has no generator registered`,
    );
    const rawOut = await gen({
      readyDir,
      fromBlock: input.fromBlock,
      toBlock: input.toBlock,
      anchorBlockHash,
      sourceEdgesSha256,
      readyFormat,
    });
    const payload = Buffer.isBuffer(rawOut)
      ? rawOut
      : typeof rawOut === "string"
        ? Buffer.from(rawOut, "utf8")
        : Buffer.from(rawOut);
    await writeFile(destPath, payload, { mode: 0o600 });
    await chmod(destPath, 0o444);
    tables[spec.id] = Object.freeze({
      fileName: spec.readyFileName,
      path: destPath,
      sha256: sha256(payload),
      schemaVersion: spec.schemaVersion,
    });
  }

  const manifestDoc = {
    format: "ready-artifacts-manifest/v1",
    chainId: 1,
    registryDigest,
    readyFormat,
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    anchorBlockHash,
    sourceEdgesSha256,
    tables: Object.fromEntries(
      Object.entries(tables).map(([id, t]) => [
        id,
        { fileName: t.fileName, sha256: t.sha256, schemaVersion: t.schemaVersion },
      ]),
    ),
  };
  const manifestPath = join(readyDir, PRODUCTION_READY_ARTIFACTS_MANIFEST_FILE);
  await rm(manifestPath, { force: true });
  await writeFile(manifestPath, JSON.stringify(manifestDoc, null, 2) + "\n", { mode: 0o600 });
  await chmod(manifestPath, 0o444);

  const contract = validateReadyCompanionArtifactsContract({
    readyDir,
    readyFormat,
    hasClaimSelectors: Boolean(input.hasClaimSelectors),
    hostKind: input.hostKind ?? "replay",
    strict: false,
    allowReadyManifestDigest: true,
    sourceEdgesSha256,
    anchorBlockHash,
    extraTableSpecs: input.extraTableSpecs,
  });
  assert(
    contract.ok,
    `materialized Ready companion tables failed contract verification: ${contract.unavailableReason ?? "unknown"}`,
  );

  return Object.freeze({
    manifestPath,
    registryDigest,
    tables: Object.freeze(tables),
  });
}

export async function loadSharedReady7200Pool(options?: {
  readonly poolRoot?: string;
  readonly windowBlocks?: number;
}): Promise<{
  readonly versionDir: string;
  readonly rulesDigest: string;
  readonly entries: ReadyPackageRef[];
}> {
  const poolRoot = resolve(
    options?.poolRoot ?? process.env.MEV_SHARED_READY_7200_DIR ?? DEFAULT_SHARED_READY_7200_ROOT,
  );
  const windowBlocks = options?.windowBlocks ?? SHARED_READY_WINDOW_BLOCKS;
  const rulesDigest = await computeCurrentDiscoveryRulesDigest();
  const versionDir = join(poolRoot, `v-${rulesDigest}`);
  await mkdir(versionDir, { recursive: true, mode: 0o700 });

  const entries: ReadyPackageRef[] = [];
  const dirents = await readdir(versionDir, { withFileTypes: true });
  for (const dirent of dirents) {
    if (!dirent.isDirectory() || dirent.name.startsWith(".")) continue;
    const subdirPath = join(versionDir, dirent.name);
    if (!existsSync(join(subdirPath, "sql-live-input.json"))) continue;
    try {
      const ref = await verifyReadyPackage(subdirPath, {
        readyRoot: versionDir,
        requireCompleteCompanionTables: true,
      });
      if (ref.toBlock - ref.fromBlock + 1 <= windowBlocks) {
        entries.push(ref);
      }
    } catch {
      // Skip incomplete or corrupt cached directory
    }
  }
  entries.sort((a, b) => b.toBlock - a.toBlock);
  return { versionDir, rulesDigest, entries };
}

export async function ensureSharedReady7200Window(input: {
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly poolRoot?: string;
  readonly strictMaxToBlock?: number;
  readonly parquetStoreUri?: string;
  readonly rpcUrl?: string;
}): Promise<ReadyPackageRef> {
  const poolRoot = resolve(
    input.poolRoot ?? process.env.MEV_SHARED_READY_7200_DIR ?? DEFAULT_SHARED_READY_7200_ROOT,
  );
  const rulesDigest = await computeCurrentDiscoveryRulesDigest();
  const versionDir = join(poolRoot, `v-${rulesDigest}`);
  await mkdir(versionDir, { recursive: true, mode: 0o700 });

  const subDirName = `r-${input.fromBlock}-${input.toBlock}`;
  const targetDir = join(versionDir, subDirName);
  if (existsSync(join(targetDir, "sql-live-input.json"))) {
    try {
      return await verifyReadyPackage(targetDir, {
        readyRoot: versionDir,
        strictMaxToBlock: input.strictMaxToBlock,
        requireCompleteCompanionTables: true,
      });
    } catch {
      // Incomplete or corrupt cached directory: wipe and rebuild cleanly below.
    }
  }

  // Clean up any leftover failed/incomplete attempt before building atomically.
  await rm(targetDir, { recursive: true, force: true });
  await rm(join(versionDir, `.stage-${subDirName}`), { recursive: true, force: true });

  return buildSqlReadyPackage({
    window: { fromBlock: input.fromBlock, toBlock: input.toBlock },
    outReadyRoot: versionDir,
    subDirName,
    strictMaxToBlock: input.strictMaxToBlock,
    parquetStoreUri: input.parquetStoreUri,
    ...(input.rpcUrl ? { rpcUrl: input.rpcUrl } : {}),
  });
}

/**
 * Validate a Ready startup package through both environment `ready/` containment
 * (`assertReadyInputContainedInRoot`) and the production `loadLiveSqlTables` reader.
 */
export async function verifyReadyPackage(
  readyDirOrInputFile: string,
  options: VerifyReadyPackageOptions = {},
): Promise<ReadyPackageRef> {
  const inputCandidate = resolveReadyEntryFile(readyDirOrInputFile);
  const effectiveReadyRoot = options.readyRoot ? resolve(options.readyRoot) : dirname(inputCandidate);
  const contained = assertReadyInputContainedInRoot(inputCandidate, effectiveReadyRoot);
  const inputBytes = await readFile(contained.inputPath);
  const inputSha256 = sha256(inputBytes);
  const loaded = await loadLiveSqlTables(contained.inputPath, inputSha256);
  if (options.strictMaxToBlock !== undefined) {
    assert(
      Number.isSafeInteger(options.strictMaxToBlock) && loaded.manifest.toBlock <= options.strictMaxToBlock,
      `Ready package toBlock=${loaded.manifest.toBlock} exceeds strict cutoff ${options.strictMaxToBlock}`,
    );
  }
  const resolvedDir = dirname(contained.inputPath);
  const currentRegistryDigest = computeReadyTableRegistryDigest();
  const companions = resolveReadyCompanionArtifacts({ readyDir: resolvedDir });
  if (companions.readyManifestPath) {
    assert.equal(
      companions.readyManifestRegistryDigest,
      currentRegistryDigest,
      `Ready package ${resolvedDir} companion table registryDigest (${companions.readyManifestRegistryDigest ?? "none"}) differs from active registry (${currentRegistryDigest})`,
    );
  }
  if (options.requireCompleteCompanionTables) {
    const expectedProofAnchorHash =
      companions.tableAnchorBlockHash ??
      companions.readyManifestAnchorBlockHash ??
      loaded.manifest.cutoffHash;
    const contract = validateReadyCompanionArtifactsContract({
      readyDir: resolvedDir,
      readyFormat: loaded.format,
      hasClaimSelectors: loaded.format === "sql-live-input/v3" && loaded.claimInstances.length > 0,
      hostKind: options.hostKind ?? "replay",
      strict: false,
      allowReadyManifestDigest: true,
      sourceEdgesSha256: loaded.manifest.edgeSha256,
      anchorBlockHash: expectedProofAnchorHash,
    });
    assert(
      contract.ok,
      `Ready package ${resolvedDir} failed companion table completeness contract: ${contract.unavailableReason ?? "unknown"}`,
    );
  }
  return Object.freeze({
    readyDir: dirname(contained.inputPath),
    inputPath: contained.inputPath,
    inputSha256,
    manifestPath: contained.manifestPath,
    edgeFilePath: contained.edgeFilePath,
    fundingPath: contained.fundingPath,
    ...(contained.claimManifestPath !== undefined ? { claimManifestPath: contained.claimManifestPath } : {}),
    ...(contained.claimFilePath !== undefined ? { claimFilePath: contained.claimFilePath } : {}),
    fromBlock: loaded.manifest.fromBlock,
    toBlock: loaded.manifest.toBlock,
    cutoffHash: loaded.manifest.cutoffHash,
    edgeRows: loaded.edges.length,
    fundingOffers: loaded.fundingAssets.length,
    ...(loaded.format === "sql-live-input/v3" ? { claimRows: loaded.claimInstances.length } : {}),
  });
}

/**
 * Materialize a 100% self-contained copy of an existing Ready package inside a
 * fresh, exclusive child directory of the target environment's `ready/` root.
 * Even if the source package used external/absolute/`..` descriptor references,
 * the imported copy rewrites and re-seals all references locally inside `destDir`
 * so it never reads back from the source environment.
 */
export async function importReadyPackageToIsolatedDir(
  input: ImportReadyPackageInput,
): Promise<ReadyPackageRef> {
  assert(isAbsolute(input.targetReadyRoot), "targetReadyRoot must be an absolute path");
  const sourceInputPath = resolveReadyEntryFile(input.sourceReadyDir);
  const sourceInputBytes = await readFile(sourceInputPath);
  const sourceInputSha256 = sha256(sourceInputBytes);
  const loadedSource = await loadLiveSqlTables(sourceInputPath, sourceInputSha256);
  if (input.strictMaxToBlock !== undefined) {
    assert(
      Number.isSafeInteger(input.strictMaxToBlock) &&
        loadedSource.manifest.toBlock <= input.strictMaxToBlock,
      `Ready package toBlock=${loadedSource.manifest.toBlock} exceeds strict cutoff ${input.strictMaxToBlock}`,
    );
  }

  const rawInput = JSON.parse(sourceInputBytes.toString("utf8")) as Record<string, any>;
  const isV3 = loadedSource.format === "sql-live-input/v3";
  const srcManifestPath = resolve(dirname(sourceInputPath), String(rawInput.swaps.manifest));
  const srcFundingPath = resolve(dirname(sourceInputPath), String(rawInput.funding.path));
  const rawManifestBytes = await readFile(srcManifestPath);
  const rawManifest = JSON.parse(rawManifestBytes.toString("utf8")) as Record<string, any>;
  const srcEdgePath = resolve(dirname(srcManifestPath), String(rawManifest.edgeFile));

  let srcClaimManifestPath: string | undefined;
  let rawClaimManifest: Record<string, any> | undefined;
  let srcClaimFilePath: string | undefined;
  if (isV3) {
    assert(
      typeof rawInput.claims?.manifest === "string" && rawInput.claims.manifest.length > 0,
      "missing claims.manifest in sql-live-input/v3",
    );
    srcClaimManifestPath = resolve(dirname(sourceInputPath), String(rawInput.claims.manifest));
    const rawClaimManifestBytes = await readFile(srcClaimManifestPath);
    rawClaimManifest = JSON.parse(rawClaimManifestBytes.toString("utf8")) as Record<string, any>;
    assert(
      typeof rawClaimManifest?.claimFile === "string" && rawClaimManifest.claimFile.length > 0,
      "missing claimFile in claim manifest",
    );
    srcClaimFilePath = resolve(dirname(srcClaimManifestPath), String(rawClaimManifest.claimFile));
  }

  const targetRoot = resolve(input.targetReadyRoot);
  const sourceDirsToCheck = [
    dirname(sourceInputPath),
    dirname(srcManifestPath),
    dirname(srcFundingPath),
    dirname(srcEdgePath),
    ...(srcClaimManifestPath ? [dirname(srcClaimManifestPath)] : []),
    ...(srcClaimFilePath ? [dirname(srcClaimFilePath)] : []),
  ];
  for (const srcDir of sourceDirsToCheck) {
    assert(
      srcDir !== targetRoot &&
        !targetRoot.startsWith(srcDir + "/") &&
        !srcDir.startsWith(targetRoot + "/"),
      `targetReadyRoot (${targetRoot}) must be disjoint from source Ready directory (${srcDir})`,
    );
  }

  await mkdir(targetRoot, { recursive: true, mode: 0o700 });
  const subDirName =
    input.subDirName ??
    `imported-${loadedSource.manifest.fromBlock}-${loadedSource.manifest.toBlock}-${Date.now()}`;
  assert(
    subDirName === basename(subDirName) && subDirName.length > 0 && subDirName !== "." && subDirName !== "..",
    `invalid Ready child directory name: ${subDirName}`,
  );
  const destDir = join(targetRoot, subDirName);
  await mkdir(destDir, { mode: 0o700 });

  const localEdgeName = srcEdgePath.endsWith(".gz")
    ? "candidate-instances.ndjson.gz"
    : "candidate-instances.ndjson";
  const destEdgePath = join(destDir, localEdgeName);
  const destFundingPath = join(destDir, "funding.json");
  const destManifestPath = join(destDir, "fixed-edge-manifest.json");
  const destInputPath = join(destDir, "sql-live-input.json");

  await copyFile(srcEdgePath, destEdgePath, constants.COPYFILE_EXCL);
  await chmod(destEdgePath, 0o444);
  await copyFile(srcFundingPath, destFundingPath, constants.COPYFILE_EXCL);
  await chmod(destFundingPath, 0o444);

  let localClaimFileName: string | undefined;
  let destClaimManifestPath: string | undefined;
  if (isV3 && srcClaimFilePath) {
    localClaimFileName = srcClaimFilePath.endsWith(".gz")
      ? "claim-instances.ndjson.gz"
      : "claim-instances.ndjson";
    const destClaimFilePath = join(destDir, localClaimFileName);
    destClaimManifestPath = join(destDir, "claim-manifest.json");
    await copyFile(srcClaimFilePath, destClaimFilePath, constants.COPYFILE_EXCL);
    await chmod(destClaimFilePath, 0o444);
  }

  // Copy verified companion acceptance artifacts using the shared Release/Ready artifact contract.
  // Live/enforce mode never trusts an unpinned sibling file without env or receipt SHA.
  const companionArtifacts = resolveReadyCompanionArtifacts({
    readyDir: dirname(sourceInputPath),
    releaseDir: dirname(dirname(sourceInputPath)),
  });
  if (companionArtifacts.receiptPath) {
    const destReceiptPath = join(destDir, PRODUCTION_RELEASE_ARTIFACT_SPECS.acceptanceReceiptFileName);
    await copyFile(companionArtifacts.receiptPath, destReceiptPath, constants.COPYFILE_EXCL);
    await chmod(destReceiptPath, 0o444);
  }
  if (companionArtifacts.readyManifestPath) {
    const destReadyManifestPath = join(destDir, PRODUCTION_READY_ARTIFACTS_MANIFEST_FILE);
    await copyFile(companionArtifacts.readyManifestPath, destReadyManifestPath, constants.COPYFILE_EXCL);
    await chmod(destReadyManifestPath, 0o444);
  }
  for (const extra of Object.values(companionArtifacts.extraTables ?? {})) {
    if (!extra.path || !existsSync(extra.path)) continue;
    const expectedExtraSha = extra.expectedSha256 ?? extra.manifestSha256;
    if (expectedExtraSha) {
      const actualSha = sha256(await readFile(extra.path));
      assert.equal(
        actualSha,
        expectedExtraSha,
        `imported extra Ready table ${extra.readyFileName} SHA-256 mismatch (${actualSha} !== ${expectedExtraSha})`,
      );
    }
    const destExtraPath = join(destDir, extra.readyFileName);
    await copyFile(extra.path, destExtraPath, constants.COPYFILE_EXCL);
    await chmod(destExtraPath, 0o444);
  }
  const expectedProofAnchorHash =
    companionArtifacts.tableAnchorBlockHash ??
    companionArtifacts.readyManifestAnchorBlockHash ??
    loadedSource.manifest.cutoffHash;
  const effectiveExpectedTouchSha =
    input.touchBindingsSha256 ??
    companionArtifacts.expectedTouchBindingsSha256 ??
    companionArtifacts.manifestTouchBindingsSha256 ??
    undefined;
  const mustHaveTouchBindings =
    effectiveExpectedTouchSha !== undefined || companionArtifacts.receiptDeclaresTouchBindings;
  const candidateTouchPaths = [
    companionArtifacts.edgeTouchBindingsPath,
    join(dirname(srcEdgePath), PRODUCTION_RELEASE_ARTIFACT_SPECS.touchBindingsFileName),
  ].filter((p): p is string => Boolean(p));
  const seenCandidateTouchPaths = new Set<string>();
  let copiedTouchBindings = false;
  for (const rawTouchPath of candidateTouchPaths) {
    const srcTouchBindingsPath = resolve(rawTouchPath);
    if (seenCandidateTouchPaths.has(srcTouchBindingsPath)) continue;
    seenCandidateTouchPaths.add(srcTouchBindingsPath);
    if (existsSync(srcTouchBindingsPath) && statSync(srcTouchBindingsPath).isFile()) {
      try {
        loadVerifiedTouchBindingsTableSync(srcTouchBindingsPath, effectiveExpectedTouchSha, {
          enforceSourceEdgesSha256: loadedSource.manifest.edgeSha256,
          enforceChainId: 1,
          enforceAnchorBlockHash: expectedProofAnchorHash,
        });
      } catch (err) {
        if (mustHaveTouchBindings) throw err;
        continue;
      }
      const destTouchBindingsPath = join(destDir, PRODUCTION_RELEASE_ARTIFACT_SPECS.touchBindingsFileName);
      await copyFile(
        srcTouchBindingsPath,
        destTouchBindingsPath,
        constants.COPYFILE_EXCL,
      );
      await chmod(destTouchBindingsPath, 0o444);
      copiedTouchBindings = true;
      break;
    }
  }
  if (mustHaveTouchBindings && !copiedTouchBindings) {
    throw new Error(
      `Required ${PRODUCTION_RELEASE_ARTIFACT_SPECS.touchBindingsFileName} (${effectiveExpectedTouchSha ?? "receipt-declared"}) not found`,
    );
  }

  // Copy verified optional sibling Claim bindings + Claim touch-bindings when v3 claims are present.
  // Never copy orphaned claim-touch-bindings without a verified matching claim-bindings store.
  if (isV3 && loadedSource.claimTableSha256 && srcClaimFilePath) {
    const effectiveExpectedClaimBindingsSha =
      input.claimBindingsSha256 ??
      companionArtifacts.expectedClaimBindingsSha256 ??
      companionArtifacts.manifestClaimBindingsSha256 ??
      undefined;
    const effectiveExpectedClaimTouchSha =
      input.claimTouchBindingsSha256 ??
      companionArtifacts.expectedClaimTouchBindingsSha256 ??
      companionArtifacts.manifestClaimTouchBindingsSha256 ??
      undefined;
    const mustHaveClaimTouch =
      effectiveExpectedClaimTouchSha !== undefined || companionArtifacts.receiptDeclaresClaimTouchBindings;
    const candidateClaimBindingsPaths = [
      companionArtifacts.claimBindingsPath,
      join(dirname(srcClaimFilePath), PRODUCTION_RELEASE_ARTIFACT_SPECS.claimBindingsFileName),
    ].filter((p): p is string => Boolean(p));
    const seenClaimBindingsPaths = new Set<string>();
    let copiedClaimBindingsSha256: string | undefined;
    let copiedClaimAnchorBlockHash: string | undefined;
    for (const rawClaimPath of candidateClaimBindingsPaths) {
      const srcClaimBindingsPath = resolve(rawClaimPath);
      if (seenClaimBindingsPaths.has(srcClaimBindingsPath)) continue;
      seenClaimBindingsPaths.add(srcClaimBindingsPath);
      if (existsSync(srcClaimBindingsPath) && statSync(srcClaimBindingsPath).isFile()) {
        let verifiedStore: ReturnType<typeof loadVerifiedClaimBindingStoreSync>;
        try {
          verifiedStore = loadVerifiedClaimBindingStoreSync(
            srcClaimBindingsPath,
            effectiveExpectedClaimBindingsSha,
            {
              enforceSourceClaimsSha256: loadedSource.claimTableSha256,
              enforceAnchorBlockHash: expectedProofAnchorHash,
            },
          );
        } catch (err) {
          if (effectiveExpectedClaimBindingsSha !== undefined) throw err;
          continue;
        }
        const destClaimBindingsPath = join(destDir, PRODUCTION_RELEASE_ARTIFACT_SPECS.claimBindingsFileName);
        await copyFile(srcClaimBindingsPath, destClaimBindingsPath, constants.COPYFILE_EXCL);
        await chmod(destClaimBindingsPath, 0o444);
        copiedClaimBindingsSha256 = verifiedStore.sha256;
        copiedClaimAnchorBlockHash = verifiedStore.doc.anchorBlockHash;
        break;
      }
    }
    if (effectiveExpectedClaimBindingsSha !== undefined && copiedClaimBindingsSha256 === undefined) {
      throw new Error(`Required ${PRODUCTION_RELEASE_ARTIFACT_SPECS.claimBindingsFileName} (${effectiveExpectedClaimBindingsSha}) not found`);
    }

    if (copiedClaimBindingsSha256 !== undefined) {
      const candidateClaimTouchPaths = [
        companionArtifacts.claimTouchBindingsPath,
        join(dirname(srcClaimFilePath), PRODUCTION_RELEASE_ARTIFACT_SPECS.claimTouchBindingsFileName),
      ].filter((p): p is string => Boolean(p));
      const seenClaimTouchPaths = new Set<string>();
      let copiedClaimTouch = false;
      for (const rawClaimTouchPath of candidateClaimTouchPaths) {
        const srcClaimTouchPath = resolve(rawClaimTouchPath);
        if (seenClaimTouchPaths.has(srcClaimTouchPath)) continue;
        seenClaimTouchPaths.add(srcClaimTouchPath);
        if (existsSync(srcClaimTouchPath) && statSync(srcClaimTouchPath).isFile()) {
          try {
            loadVerifiedClaimTouchBindingsTableSync(
              srcClaimTouchPath,
              effectiveExpectedClaimTouchSha,
              {
                enforceSourceClaimsSha256: loadedSource.claimTableSha256,
                enforceSourceClaimBindingsSha256: copiedClaimBindingsSha256,
                enforceChainId: 1,
                enforceAnchorBlockHash: copiedClaimAnchorBlockHash ?? expectedProofAnchorHash,
              },
            );
          } catch (err) {
            if (mustHaveClaimTouch) throw err;
            continue;
          }
          const destClaimTouchPath = join(destDir, PRODUCTION_RELEASE_ARTIFACT_SPECS.claimTouchBindingsFileName);
          await copyFile(srcClaimTouchPath, destClaimTouchPath, constants.COPYFILE_EXCL);
          await chmod(destClaimTouchPath, 0o444);
          copiedClaimTouch = true;
          break;
        }
      }
      if (mustHaveClaimTouch && !copiedClaimTouch) {
        throw new Error(`Required ${PRODUCTION_RELEASE_ARTIFACT_SPECS.claimTouchBindingsFileName} (${effectiveExpectedClaimTouchSha ?? "receipt-declared"}) not found`);
      }
    } else if (mustHaveClaimTouch) {
      throw new Error(
        `Cannot import ${PRODUCTION_RELEASE_ARTIFACT_SPECS.claimTouchBindingsFileName} without a verified matching ${PRODUCTION_RELEASE_ARTIFACT_SPECS.claimBindingsFileName}`,
      );
    }
  }

  const alreadyCanonicalLocal =
    rawInput.swaps.manifest === "fixed-edge-manifest.json" &&
    rawInput.funding.path === "funding.json" &&
    rawManifest.edgeFile === localEdgeName &&
    basename(sourceInputPath) === "sql-live-input.json" &&
    (!isV3 ||
      (rawInput.claims?.manifest === "claim-manifest.json" &&
        rawClaimManifest?.claimFile === localClaimFileName));

  if (alreadyCanonicalLocal) {
    await copyFile(srcManifestPath, destManifestPath, constants.COPYFILE_EXCL);
    await chmod(destManifestPath, 0o444);
    if (isV3 && srcClaimManifestPath && destClaimManifestPath) {
      await copyFile(srcClaimManifestPath, destClaimManifestPath, constants.COPYFILE_EXCL);
      await chmod(destClaimManifestPath, 0o444);
    }
    await copyFile(sourceInputPath, destInputPath, constants.COPYFILE_EXCL);
    await chmod(destInputPath, 0o444);
  } else {
    const localizedManifest = {
      ...rawManifest,
      format: "ready-fixed-edges/v1",
      edgeFile: localEdgeName,
      edgeSha256: loadedSource.manifest.edgeSha256,
      rows: loadedSource.manifest.rows,
      fromBlock: loadedSource.manifest.fromBlock,
      toBlock: loadedSource.manifest.toBlock,
      cutoffHash: loadedSource.manifest.cutoffHash,
    };
    await writeFile(destManifestPath, JSON.stringify(localizedManifest) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    await chmod(destManifestPath, 0o444);

    if (isV3 && loadedSource.claimManifest && destClaimManifestPath && localClaimFileName) {
      const localizedClaimManifest = {
        ...(rawClaimManifest ?? {}),
        format: CLAIM_INSTANCES_FORMAT,
        chainId: 1,
        claimFile: localClaimFileName,
        claimSha256: loadedSource.claimManifest.claimSha256,
        fromBlock: loadedSource.claimManifest.fromBlock,
        toBlock: loadedSource.claimManifest.toBlock,
        cutoffHash: loadedSource.claimManifest.cutoffHash,
        rows: loadedSource.claimManifest.rows,
        selectors: [...loadedSource.claimManifest.selectors],
        ...(loadedSource.claimManifest.claimCensus !== undefined
          ? { claimCensus: loadedSource.claimManifest.claimCensus }
          : {}),
      };
      await writeFile(destClaimManifestPath, JSON.stringify(localizedClaimManifest, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
      await chmod(destClaimManifestPath, 0o444);
      await sealSqlLiveInput({
        manifest: destManifestPath,
        funding: destFundingPath,
        claims: destClaimManifestPath,
        out: destInputPath,
      });
    } else {
      await sealSqlLiveInput({
        manifest: destManifestPath,
        funding: destFundingPath,
        out: destInputPath,
      });
    }
    await chmod(destInputPath, 0o444);
  }

  return verifyReadyPackage(destDir, {
    readyRoot: targetRoot,
    strictMaxToBlock: input.strictMaxToBlock,
  });
}

/**
 * Build a complete Ready package (`sql-live-input.json`, `fixed-edge-manifest.json`,
 * `candidate-instances.ndjson.gz`, `funding.json`) inside a fresh child directory of
 * `outReadyRoot` by running the funding, discovery, and live-export pipeline over any
 * mainnet block window `[fromBlock, toBlock]` (selecting Parquet or BigQuery internally).
 */
export async function buildSqlReadyPackage(
  input: BuildSqlReadyInput,
): Promise<ReadyPackageRef> {
  assert(isAbsolute(input.outReadyRoot), "outReadyRoot must be an absolute path");
  const { fromBlock, toBlock } = input.window;
  assert(
    Number.isSafeInteger(fromBlock) &&
      Number.isSafeInteger(toBlock) &&
      fromBlock > 0 &&
      toBlock >= fromBlock,
    `invalid SQL window [${fromBlock}, ${toBlock}]`,
  );
  if (input.strictMaxToBlock !== undefined) {
    assert(
      Number.isSafeInteger(input.strictMaxToBlock) && toBlock <= input.strictMaxToBlock,
      `requested SQL window toBlock=${toBlock} exceeds strict cutoff ${input.strictMaxToBlock}`,
    );
  }
  const noPrior = input.previousManifestPath === undefined;
  assert(
    noPrior
      ? input.previousManifestSha256 === undefined
      : typeof input.previousManifestSha256 === "string" && /^[0-9a-f]{64}$/.test(input.previousManifestSha256),
    "previousManifestPath and previousManifestSha256 must be supplied together",
  );

  const outRoot = resolve(input.outReadyRoot);
  await mkdir(outRoot, { recursive: true, mode: 0o700 });
  const subDirName =
    input.subDirName ?? `ready-${fromBlock}-${toBlock}-${Date.now()}`;
  assert(
    subDirName === basename(subDirName) && subDirName.length > 0 && subDirName !== "." && subDirName !== "..",
    `invalid Ready child directory name: ${subDirName}`,
  );
  // `exportIndependentLive` calls `mkdir(out, { mode: 0o700 })` itself and fails on EEXIST.
  const exportDir = join(outRoot, subDirName);
  assert(!existsSync(exportDir), `Refusing existing Ready export directory: ${exportDir}`);

  const stageDir = join(outRoot, `.stage-${subDirName}`);
  const fundingDir = join(stageDir, "funding");
  const discoveryDir = join(stageDir, "discovery");
  await mkdir(fundingDir, { recursive: true, mode: 0o700 });
  await mkdir(discoveryDir, { recursive: true, mode: 0o700 });

  const primaryStoreUri = input.parquetStoreUri ?? DEFAULT_PARQUET_STORE_URI;
  const maximumBytesBilled = input.maxBytes ?? String(64 * 2 ** 30);
  assert(
    /^[1-9][0-9]{0,18}$/.test(maximumBytesBilled) &&
      BigInt(maximumBytesBilled) <= 9223372036854775807n,
    "invalid positive maxBytes ceiling",
  );

  const [
    { checkTraceWindow },
    { renderSelectorTraceSourceSql },
    { renderSqlFundingSources },
    { assertTraceFundingCoverage, splitSqlFundingRows },
    { renderIndependentTraceEdges },
    { enabledClaimDefinitions, enabledEdgeDiscoveryDefinitions },
    { buildClaimDiscoveryUdfPlan },
    { exportIndependentLive },
  ] = await Promise.all([
    importRepoScript("selector-trace-store.mjs"),
    importRepoScript("selector-trace-source-sql.mjs"),
    importRepoScript("selector-funding-sql.mjs"),
    importRepoScript("selector-live-funding-export.mjs"),
    importRepoScript("independent-trace-edges.mjs"),
    importRepoScript("selector-live-conversions.mjs"),
    importRepoScript("selector-claim-sql.mjs"),
    importRepoScript("selector-independent-live-export.mjs"),
  ]);

  const activeClaimDefs = enabledClaimDefinitions() as readonly SelectorNativeExecutionDefinition[];
  const familyIdByClaimSelector = new Map<string, string>();
  for (const d of activeClaimDefs) {
    familyIdByClaimSelector.set(d.selector.toLowerCase(), selectorNativeFamilyId(d));
  }
  const claimSelectors = [...familyIdByClaimSelector.keys()].sort();

  const t0 = Date.now();
  const scoped = await withColabA100AutoSession(async () => {
    const { storeUri, manifest: storeManifest } = await ensureCertifiedParquetWindowStore({
      primaryStoreUri,
      fromBlock,
      toBlock,
      maxBytes: BigInt(maximumBytesBilled),
    });
    const verifiedStore = await verifyParquetStoreCoverage({
      storeUri,
      targetWindow: storeManifest.window,
    });
    const pinnedWindow: TraceWindow = isFullPinnedWindow(input.window)
      ? input.window
      : await resolveTraceWindowFromParquetStore({
          storeUri,
          fromBlock,
          toBlock,
          manifest: storeManifest,
        });
    const canonicalWindow = checkTraceWindow(pinnedWindow) as TraceWindow;
    renderSelectorTraceSourceSql({ window: canonicalWindow });

    const snapshotAt = input.snapshotAt ?? verifiedStore.snapshotAt;
    const emptyInWindow = storeManifest.empty.filter(
      (b) => b.block >= canonicalWindow.fromBlock && b.block <= canonicalWindow.toBlock,
    );
    const coverage = {
      snapshotAt,
      activeHashes: String(canonicalWindow.toBlock - canonicalWindow.fromBlock + 1),
      firstBlock: String(canonicalWindow.fromBlock),
      lastBlock: String(canonicalWindow.toBlock),
      head: canonicalWindow.headHash,
      transactions: String(canonicalWindow.transactions),
      distinctTx: String(canonicalWindow.transactions),
      missingTraces: "0",
      emptyBlocks: String(emptyInWindow.length),
      invalid: "0",
    };
    const coverageJobId = `parquet_store_coverage_${sha256(JSON.stringify(coverage)).slice(0, 22)}`;
    assertTraceFundingCoverage(
      canonicalWindow,
      coverage,
      canonicalWindow.toBlock - canonicalWindow.fromBlock + 1,
    );

    const fundingSql = (await renderSqlFundingSources(storeUri, listenerRoot, {
      traceRead: `SELECT tx_hash, block_hash, block_number, transaction_index, receipt_status, from_address, to_address, input, value, trace_rows_present, traces, logs FROM eth_mainnet_raw WHERE block_number BETWEEN ${canonicalWindow.fromBlock} AND ${canonicalWindow.toBlock}`,
    })) as string;
    const fundingSqlSha256 = sha256(fundingSql);
    const fundRes = await runParquetFundingSources({
      storeUri,
      fundingSql,
      winFrom: canonicalWindow.fromBlock,
      winTo: canonicalWindow.toBlock,
    });

    const selectors = (enabledEdgeDiscoveryDefinitions() as Array<{ selector: string }>).map(
      (d) => d.selector,
    );
    const edgeSql = (await renderIndependentTraceEdges(canonicalWindow, {
      liveSelectorsOnly: true,
      fixedSource: { snapshotAt },
      familyDiscovery: 2,
    })) as string;
    const edgeSqlSha256 = sha256(edgeSql);
    const augmentedEdgeSql = augmentSqlWithHookDataState(edgeSql, selectors);
    const pqRes = await runParquetCombinedEdgesAndCensus({
      storeUri,
      augmentedEdgeSql,
      selectors,
      allSelectors: false,
      includePhysicalExclusion: false,
      winFrom: canonicalWindow.fromBlock,
      winTo: canonicalWindow.toBlock,
      mergeCensus: (prior, delta, limit) =>
        mergeSelectorTxCounts({ selectors, prior, delta, maxUncoveredTargets: limit }),
    });

    let pqClaims: Awaited<ReturnType<typeof runParquetClaimSources>> | undefined;
    if (claimSelectors.length > 0) {
      const claimUdf = await buildClaimDiscoveryUdfPlan({ selectors: claimSelectors });
      pqClaims = await runParquetClaimSources({
        storeUri,
        selectors: claimSelectors,
        udfBody: claimUdf.udfBody,
        allowedDiscoveryTopics: claimUdf.allowedDiscoveryTopics,
        winFrom: canonicalWindow.fromBlock,
        winTo: canonicalWindow.toBlock,
        mergeCensus: (prior, delta, limit) =>
          mergeSelectorTxCounts({ selectors: claimSelectors, prior, delta, maxUncoveredTargets: limit }),
      });
    }

    return {
      storeUri,
      canonicalWindow,
      snapshotAt,
      coverage,
      coverageJobId,
      fundingSql,
      fundingSqlSha256,
      fundRes,
      edgeSql,
      edgeSqlSha256,
      pqRes,
      pqClaims,
    };
  });

  const {
    storeUri,
    canonicalWindow,
    snapshotAt,
    coverage,
    coverageJobId,
    fundingSql,
    fundingSqlSha256,
    fundRes,
    edgeSql,
    edgeSqlSha256,
    pqRes,
    pqClaims,
  } = scoped.result;

  await writeFile(join(stageDir, "window.json"), JSON.stringify(canonicalWindow, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  await writeFile(join(fundingDir, "funding.sql"), fundingSql, { mode: 0o600, flag: "wx" });
  const { rows: fundingRows, failures } = splitSqlFundingRows(fundRes.rows, canonicalWindow) as {
    rows: unknown[];
    failures: unknown[];
  };
  const fundingJobId = `parquet_ready_funding_${sha256(subDirName + fundingSqlSha256).slice(0, 24)}`;
  const fundingDoc = {
    format: "sql-live-funding/v1",
    chainId: 1,
    window: canonicalWindow,
    rows: fundingRows,
    failures,
    sourceSnapshotAt: snapshotAt,
    coverageJob: coverageJobId,
    sourceStore: storeUri,
    sourceCoverage: coverage,
    queryJob: fundingJobId,
    querySha256: fundingSqlSha256,
  };
  const fundingBytes = Buffer.from(JSON.stringify(fundingDoc, null, 2) + "\n", "utf8");
  const fundingPath = join(fundingDir, "funding.json");
  await writeFile(fundingPath, fundingBytes, { mode: 0o600, flag: "wx" });
  const fundingSha256 = sha256(fundingBytes);

  await writeFile(join(discoveryDir, "query.sql"), edgeSql, { mode: 0o600, flag: "wx" });
  const edges = pqRes.edges.map(({ hookDataState: _h, ...rest }) => rest);
  const edgesBytes = Buffer.from(JSON.stringify(edges, null, 2) + "\n", "utf8");
  await writeFile(join(discoveryDir, "edges.json"), edgesBytes, { mode: 0o600, flag: "wx" });
  const edgesSha256 = sha256(edgesBytes);
  const discoveryJobId = `parquet_edges_${canonicalWindow.fromBlock}_${canonicalWindow.toBlock}_${edgeSqlSha256.slice(0, 16)}`;
  const colabSession = scoped.colabSession ?? pqRes.colabSession ?? fundRes.colabSession;
  const discoverySummary = {
    window: canonicalWindow,
    familyDiscoveryVersion: 2,
    sourceSnapshotAt: snapshotAt,
    sourceCoverage: coverage,
    sourceCoverageJobId: coverageJobId,
    jobId: discoveryJobId,
    storeUri,
    maximumBytesBilled,
    sqlSha256: edgeSqlSha256,
    edgesSha256,
    total: edges.length,
    liveSelectorsOnly: true,
    observations: edges.reduce((count, e) => count + Number(e.observations), 0),
    bytesBilled: "0",
    elapsedMs: Date.now() - t0,
    ...(colabSession ? { colabSession } : {}),
  };
  const upstreamManifestPath = join(discoveryDir, "manifest.json");
  const upstreamBytes = Buffer.from(JSON.stringify(discoverySummary, null, 2) + "\n", "utf8");
  await writeFile(upstreamManifestPath, upstreamBytes, { mode: 0o600, flag: "wx" });

  let writtenClaims:
    | Awaited<ReturnType<typeof writeClaimInstancesAndManifest>>
    | undefined;
  if (claimSelectors.length > 0 && pqClaims) {
    const claimInstances = buildClaimInstancesFromObservations({
      observations: pqClaims.observations,
      familyIdBySelector: familyIdByClaimSelector,
    });
    writtenClaims = await writeClaimInstancesAndManifest({
      outDir: discoveryDir,
      instances: claimInstances,
      fromBlock: canonicalWindow.fromBlock,
      toBlock: canonicalWindow.toBlock,
      cutoffHash: canonicalWindow.headHash,
      selectors: claimSelectors,
      claimCensus: pqClaims.census,
    });
  }

  // Export base SQL + companion tables into staging first, then atomically rename into `exportDir`
  // so interrupted or failed builds can never leave a partial directory in the shared Ready pool.
  const stagedExportDir = join(stageDir, "export");
  await rm(stagedExportDir, { recursive: true, force: true });

  await exportIndependentLive({
    upstream: upstreamManifestPath,
    upstreamSha256: sha256(upstreamBytes),
    previous: input.previousManifestPath ? resolve(input.previousManifestPath) : undefined,
    previousSha256: input.previousManifestSha256,
    funding: fundingPath,
    fundingSha256,
    ...(writtenClaims
      ? { claims: writtenClaims.manifestPath, claimsSha256: writtenClaims.manifestSha256 }
      : {}),
    out: stagedExportDir,
    swapsOnly: false,
    noPrior,
  });

  if (!input.skipCompanionTables) {
    const exportedInputPath = join(stagedExportDir, "sql-live-input.json");
    const exportedInputSha = sha256(await readFile(exportedInputPath));
    const loadedExported = await loadLiveSqlTables(exportedInputPath, exportedInputSha);
    await materializeReadyCompanionTables({
      readyDir: stagedExportDir,
      readyFormat: loadedExported.format,
      hasClaimSelectors: loadedExported.format === "sql-live-input/v3" && loadedExported.claimInstances.length > 0,
      hostKind: input.hostKind ?? "replay",
      edges: loadedExported.edges,
      sourceEdgesSha256: loadedExported.manifest.edgeSha256,
      fromBlock: loadedExported.manifest.fromBlock,
      toBlock: loadedExported.manifest.toBlock,
      anchorBlockHash: loadedExported.manifest.cutoffHash,
      parquetStoreUri: storeUri,
      edgesDir: discoveryDir,
      ...(input.rpcUrl ? { rpcUrl: input.rpcUrl } : {}),
      ...(input.verifiedOracleTouchTargetsByEdge
        ? { verifiedOracleTouchTargetsByEdge: input.verifiedOracleTouchTargetsByEdge }
        : {}),
      ...(loadedExported.format === "sql-live-input/v3"
        ? {
            claimInstances: loadedExported.claimInstances,
            sourceClaimsSha256: loadedExported.claimTableSha256,
          }
        : {}),
    });
  }

  await verifyReadyPackage(stagedExportDir, {
    readyRoot: stageDir,
    strictMaxToBlock: input.strictMaxToBlock,
    requireCompleteCompanionTables: !input.skipCompanionTables,
    hostKind: input.hostKind ?? "replay",
  });
  await rename(stagedExportDir, exportDir);

  return verifyReadyPackage(exportDir, {
    readyRoot: outRoot,
    strictMaxToBlock: input.strictMaxToBlock,
    requireCompleteCompanionTables: !input.skipCompanionTables,
    hostKind: input.hostKind ?? "replay",
  });
}
