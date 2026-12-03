import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { deserialize, serialize } from "node:v8";
import { gunzipSync } from "node:zlib";
import { Interface, JsonRpcProvider, getAddress, getBytes, keccak256, toBeHex, toUtf8Bytes } from "ethers";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  canUseRawExecuteCalldata,
  DEFAULT_SEARCHER_EXECUTOR,
  DEFAULT_SEARCHER_OWNER,
  loadBotVmRuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import { AnvilStateBackend } from "../../shared/state/state-backend.js";
import { RuntimeAmountProgram, runtimeProgramScript, withRuntimeHopContext } from "../../adapters/runtime-amount-program.js";
import { compileStartupPrefix, startupPrefixReceipts, type StartupPrefixLeg } from "../simulator/startup-prefix-program.js";
import { compileSelectorExecutionSource, readSelectorProgramSourcesSync } from "../build-selector-execution-source.js";
import {
  buildEffectiveMids,
  createEffectiveQuoteSessions,
  exportEffectiveMidReplayState,
  restoreEffectiveMidReplayState,
  type EffectiveMidReplayState,
  type EffectiveMidRow,
  type EffectiveMidSnapshot,
} from "../blockscan-effective-mid.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { startupRevertFilterEnabled } from "../blockscan-startup-filter.js";
import { createBlockScanStartupExecutionPreflight, type StartupContinuationState } from "../blockscan-startup-execution-preflight.js";
import { createStartupNodeSimulation } from "../blockscan-startup-node-simulation.js";
import {
  classifyAllSelectorCensus,
  formatStage0SelectorAnalysisReport,
  loadAllSelectorCensus,
  type AllSelectorCensusDocument,
  type Stage0SelectorAnalysisSummary,
} from "../all-selector-parquet-census.js";
import { DEFAULT_PARQUET_STORE_URI, readParquetStoreManifest, resolveTraceWindowFromParquetStore } from "../parquet-trace-engine.js";
import {
  ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
  PRICING_HASH_SCHEMA_VERSION,
  computeIndependentProgramHash,
  DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  discoverAdaptedSelectorFamilies,
  readAcceptanceReceipt,
  resolveAcceptanceLayout,
  writeAcceptanceReceiptAtomic,
  type AcceptanceLayout,
  type AdaptedSelectorFamilyInfo,
  type FamilyAcceptanceRecord,
  type ProgramAcceptanceRecord,
  type ProtocolAcceptanceReceipt,
} from "../protocol-acceptance-receipt.js";
import {
  analyzeQuotedEdgeFunnel,
  classifyGraphPhysics,
  createRpcOnChainClassifier,
  edgePoolKey,
  loadContinuationSnapshotOffline,
  WETH_ADDRESS,
  type FunnelEdgeInput,
  type HistoricalBackrunProbeFn,
  type OfflineContinuationSnapshot,
  type OnChainClassifier,
  type QuotedEdgeFunnelReport,
  type QuotedRowInfo,
  type SelectorFunnelGateRow,
} from "../quoted-edge-funnel-gate.js";
import { QuotedEdgeExclusionStore } from "../quoted-edge-exclusion-store.js";
import { WitnessSourceStore } from "../witness-replay/witness-source-store.js";
import { selectWitnessCandidates } from "../witness-replay/witness-selector.js";
import { prepareAndRunAnvilWitnessSession } from "../witness-replay/witness-replay-runner.js";
import { PinnedRethQuoteBackend } from "../pinned-reth-quote-backend.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import { runPhysicalParityParquetScan, type PhysicalSelectorCensusEntry } from "../selector-parity-physical-exclusion.js";
import { createNodeFundingCache, NodeInputFunding } from "../simulator/node-input-funding.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import type { SqlLiveMaterializedRoute, SqlTrialGraphMetadata, SqlTrialMarket } from "../sql-edge-live-producer.js";
import { runIncrementalExport, streamJsonArray } from "../sql-incremental-window-cli.js";
import { createSqlSelectedAuthority } from "../sql-live-selected-authority.js";
import { startupPriceSessions, type SqlStartupPriceTrials } from "../sql-startup-price-sessions.js";
import { sqlSourceTemplateVariantId, sqlTrialVariantId } from "../sql-trial-variant.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { CanonicalEdgeId } from "../venues/blockscan-state-capability.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { selectorExecutionResourceKey } from "../venues/selector-execution-keys.js";
import {
  defaultProgramBindingStore,
  SelectorProgramBindingStore,
  withProgramBindingStore,
} from "../venues/selector-program-bindings.js";
import {
  findExecutionProgram,
  selectExecutionPrograms,
  selectorExecutionPrograms,
  selectorProgramProjection,
  type SelectedExecutionProgram,
} from "../venues/selector-program-role.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import {
  normalizeSelectorNativeExecutionDefinition,
  selectorNativeFamilyId,
  selectorNativeProgramKey,
  type SelectorNativeExecutionDefinition,
} from "../venues/selector-native-definition.js";
import {
  normalizeSelectorNativeCreditDefinition,
  sqlExecutionDefinitionForModule,
} from "../venues/selector-native-credit-definition.js";
import { selectorNativeStateCandidate } from "../venues/selector-native-discovery.js";
import { CREDIT_FIXED_DEBT_BPS_VALUE } from "../venues/declarative-credit-domain.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG } from "../venues/production-family-composition.js";
import { asPricedFamily } from "../venues/family-capability-catalog.js";
import { executeAdapterFamilyLifecycleBatch } from "../venues/adapter-family-runtime.js";
import {
  buildCreditExecutionFragment,
  executeCreditRiskQuote,
  issueCreditExecutionHandle,
  prepareCreditFamilyRoutes,
} from "../adapter-credit-runtime.js";
import { createNodeStrictSourceSimulation } from "../node-strict-source-simulation.js";
import { selectorSourceGraphNomination } from "../venues/selector-source-graph.js";
import { issueDirectSelectorSourceIdentity, readSelectorSourceIdentity, type SelectorSourceIdentity } from "../venues/selector-source-identity.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const listenerDir = resolve(__dirname, "../../..");
const defaultVenuesRoot = resolve(listenerDir, "src/searcher/venues/selector-native");
const ERC20_BAL_IFACE = new Interface(["function balanceOf(address) view returns (uint256)"]);
const MULTICALL3_ADDRESS = "0xca11bde05977b3631167028862be2a173976ca11";
const MULTICALL3_IFACE = new Interface(["function getEthBalance(address) view returns (uint256)"]);
const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

type LiveSqlModules = {
  readonly loadLiveSqlTables: typeof import("../sql-live-tables.js").loadLiveSqlTables;
  readonly buildSqlEdgeLiveProducer: typeof import("../sql-edge-live-producer.js").buildSqlEdgeLiveProducer;
  readonly sqlSelectorModules: typeof import("../sql-edge-live-producer.js").sqlSelectorModules;
  readonly prepareSqlSourceStartupInputs: typeof import("../sql-startup-price-input.js").prepareSqlSourceStartupInputs;
};

async function withLiveSqlProducerModules<T>(
  families: readonly AdaptedSelectorFamilyInfo[],
  fn: (mods: LiveSqlModules) => Promise<T>,
): Promise<T> {
  const prevEnv = new Map<string, string | undefined>();
  for (const fam of families) {
    if (fam.envKey) {
      prevEnv.set(fam.envKey, process.env[fam.envKey]);
      if (process.env[fam.envKey] === undefined) {
        process.env[fam.envKey] = "1";
      }
    }
  }
  try {
    const [tablesMod, producerMod, startupMod] = await Promise.all([
      import("../sql-live-tables.js"),
      import("../sql-edge-live-producer.js"),
      import("../sql-startup-price-input.js"),
    ]);
    return await fn({
      loadLiveSqlTables: tablesMod.loadLiveSqlTables,
      buildSqlEdgeLiveProducer: producerMod.buildSqlEdgeLiveProducer,
      sqlSelectorModules: producerMod.sqlSelectorModules,
      prepareSqlSourceStartupInputs: startupMod.prepareSqlSourceStartupInputs,
    });
  } finally {
    for (const [k, v] of prevEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export interface AcceptanceTableMeta {
  readonly schemaVersion: 1;
  readonly anchorBlock: number;
  readonly anchorBlockHash: string;
  readonly updatedAtMs: number;
  readonly familyDigests: Readonly<Record<string, string>>;
  readonly familyDiscoveryHashes?: Readonly<Record<string, string>>;
  readonly familyPricingHashes?: Readonly<Record<string, string>>;
  readonly pricingHashVersion?: number;
}

export interface UpstreamWitnessExample {
  readonly txHash: string;
  readonly callPath: string;
  readonly amountPayerInRaw?: string;
  readonly amountReceivedOutRaw?: string;
  readonly amountPoolOutRaw?: string;
}

export interface AcceptanceTableBundle {
  readonly anchorBlock: number;
  readonly anchorBlockHash: string;
  readonly updatedAtMs: number;
  readonly refreshedTables: boolean;
  readonly reusedTables: boolean;
  readonly edges: readonly SqlPriceEdge[];
  readonly upstreamWitnesses?: ReadonlyMap<string, UpstreamWitnessExample>;
  readonly txCountsBySelector: ReadonlyMap<string, PhysicalSelectorCensusEntry>;
  readonly allSelectorCensus?: AllSelectorCensusDocument | null;
  readonly continuation: OfflineContinuationSnapshot;
  readonly selectorDefinitions: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  readonly programBindings: SelectorProgramBindingStore;
  readonly exclusionStore: QuotedEdgeExclusionStore;
  readonly witnessSourceStore?: WitnessSourceStore;
  readonly classifier?: OnChainClassifier;
  readonly destroy?: () => void;
}

export interface PrefixReplayWitnessInput {
  readonly family: AdaptedSelectorFamilyInfo;
  readonly programEntry: SelectedExecutionProgram;
  readonly programId: string;
  readonly edge: SqlPriceEdge;
  readonly witnessExample?: UpstreamWitnessExample;
  readonly reverseEdge?: SqlPriceEdge;
  readonly allEdges: readonly SqlPriceEdge[];
  readonly continuation: OfflineContinuationSnapshot;
  readonly definition: SelectorNativeExecutionDefinition;
  readonly rpcUrl?: string;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly sourceStore?: WitnessSourceStore;
}

export interface PrefixReplayWitnessResult {
  readonly passed: boolean;
  readonly witnessTxHash: string | null;
  readonly preStateExactMatch: boolean;
  readonly postVictimBackrunOk: boolean;
  readonly failureReason?: string;
}

export type PrefixReplayerFn = (input: PrefixReplayWitnessInput) => Promise<PrefixReplayWitnessResult>;

export interface AcceptanceTableProvider {
  buildTables(input: {
    readonly layout: AcceptanceLayout;
    readonly currentHead: number;
    readonly families: readonly AdaptedSelectorFamilyInfo[];
    readonly seedExportDir?: string;
    readonly seedContinuationDir?: string;
    readonly rpcUrl?: string;
    readonly parquetStoreUri: string;
    readonly executor: string;
    readonly transactionOrigin: string;
  }): Promise<AcceptanceTableBundle>;
  loadExistingTables?(input: {
    readonly layout: AcceptanceLayout;
    readonly meta: AcceptanceTableMeta;
    readonly currentHead: number;
    readonly families: readonly AdaptedSelectorFamilyInfo[];
    readonly changedSelectors: readonly string[];
    readonly discoveryChangedSelectors?: readonly string[];
    readonly pricingChangedSelectors?: readonly string[];
    readonly parquetStoreUri?: string;
    readonly rpcUrl?: string;
    readonly executor: string;
    readonly transactionOrigin: string;
  }): Promise<AcceptanceTableBundle>;
}

export interface CachedBackrunProof {
  readonly programHash: string;
  readonly semanticDigest?: string;
  readonly selector: string;
  readonly programKey: string;
  readonly programId: string;
  readonly verifiedAtMs: number;
  readonly passed: boolean;
  readonly witnessTxHash: string | null;
  readonly preStateExactMatch: boolean;
  readonly postVictimBackrunOk: boolean;
  readonly failureReason?: string;
}

interface BackrunReplayCacheFile {
  readonly format: "backrun-replay-cache/v1";
  readonly entries: Readonly<Record<string, CachedBackrunProof>>;
}

function readJsonSafe<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o644 });
  renameSync(tmp, filePath);
}

function readChecksummedV8<T>(filePath: string): T {
  const bytes = readFileSync(filePath);
  const digest = bytes.subarray(0, 64).toString();
  assert(
    bytes.length > 65 && bytes[64] === 10 && sha256Hex(bytes.subarray(65)) === digest,
    `acceptance price table checksum mismatch: ${filePath}`,
  );
  return deserialize(bytes.subarray(65)) as T;
}

function writeChecksummedV8(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const payload = serialize(value);
  const digest = sha256Hex(payload);
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, Buffer.concat([Buffer.from(digest + "\n", "utf8"), payload]), { mode: 0o644 });
  renameSync(tmp, filePath);
}

export function loadFamilyDefinitionFromDisk(family: AdaptedSelectorFamilyInfo): SelectorNativeExecutionDefinition {
  const defPath = join(family.familyDir, `selector-${family.selector.slice(2)}.json`);
  const parsed = JSON.parse(readFileSync(defPath, "utf8")) as Record<string, unknown>;
  if (parsed.domain === "credit") {
    return sqlExecutionDefinitionForModule(normalizeSelectorNativeCreditDefinition(parsed));
  }
  const execSrcPath = join(family.familyDir, "execution.source.json");
  if (existsSync(execSrcPath)) {
    const execSrc = JSON.parse(readFileSync(execSrcPath, "utf8"));
    const identitySrcPath = join(family.familyDir, "identity.source.json");
    const identitySrc = existsSync(identitySrcPath)
      ? JSON.parse(readFileSync(identitySrcPath, "utf8"))
      : undefined;
    const discoveryRulePath = join(family.familyDir, "edge-discovery.json");
    const directStateHash = (parsed.directState as { discoveryRuleHash?: unknown } | undefined)?.discoveryRuleHash;
    const discoveryRuleHash =
      typeof directStateHash === "string"
        ? directStateHash
        : existsSync(discoveryRulePath)
          ? sha256Hex(readFileSync(discoveryRulePath))
          : "a".repeat(64);
    const programSources = readSelectorProgramSourcesSync(family.familyDir);
    const compiled = compileSelectorExecutionSource(execSrc, discoveryRuleHash, identitySrc, programSources);
    const fallbackIdentities =
      !identitySrc && Array.isArray(parsed.programs)
        ? (parsed.programs as Array<Record<string, unknown>>).filter((p) => p?.type === "independentIdentity")
        : [];
    return normalizeSelectorNativeExecutionDefinition({
      ...parsed,
      ...compiled,
      programs: [...compiled.programs, ...fallbackIdentities],
    });
  }
  return normalizeSelectorNativeExecutionDefinition(parsed);
}

function loadAdaptedDefinitionsMap(
  families: readonly AdaptedSelectorFamilyInfo[],
  loadedSelectorModules?: LiveSqlModules["sqlSelectorModules"],
): Map<string, SelectorNativeExecutionDefinition> {
  const out = new Map<string, SelectorNativeExecutionDefinition>();
  for (const family of families) {
    const mod = loadedSelectorModules?.get(family.selector);
    if (mod?.definition && "directState" in mod.definition && mod.definition.directState) {
      try {
        // Prefer compiled on-disk execution sources so local edits take effect immediately even if generated entries are stale.
        out.set(family.selector, loadFamilyDefinitionFromDisk(family));
        continue;
      } catch {
        if ("programs" in mod.definition) {
          out.set(family.selector, mod.definition as unknown as SelectorNativeExecutionDefinition);
          continue;
        }
      }
    }
    out.set(family.selector, loadFamilyDefinitionFromDisk(family));
  }
  return out;
}

function upstreamWitnessKey(edge: {
  readonly selector: string;
  readonly poolAddress: string;
  readonly poolId?: string | null;
  readonly tokenIn: string;
  readonly tokenOut: string;
}): string {
  return [
    edge.selector.toLowerCase(),
    edge.poolAddress.toLowerCase(),
    (edge.poolId ?? "").toLowerCase(),
    edge.tokenIn.toLowerCase(),
    edge.tokenOut.toLowerCase(),
  ].join("|");
}

async function loadUpstreamWitnessMap(edgesDir: string): Promise<Map<string, UpstreamWitnessExample>> {
  const out = new Map<string, UpstreamWitnessExample>();
  const upstreamPath = join(edgesDir, "upstream/edges.json");
  if (!existsSync(upstreamPath)) return out;
  for await (const row of streamJsonArray<Record<string, any>>(upstreamPath)) {
    const ex = row?.example;
    if (
      typeof row?.selector === "string" &&
      typeof row?.poolAddress === "string" &&
      typeof row?.tokenIn === "string" &&
      typeof row?.tokenOut === "string" &&
      ex &&
      typeof ex.txHash === "string" &&
      /^0x[0-9a-fA-F]{64}$/.test(ex.txHash)
    ) {
      out.set(
        upstreamWitnessKey({
          selector: row.selector,
          poolAddress: row.poolAddress,
          poolId: row.poolId ?? null,
          tokenIn: row.tokenIn,
          tokenOut: row.tokenOut,
        }),
        {
          txHash: ex.txHash.toLowerCase(),
          callPath: typeof ex.callPath === "string" ? ex.callPath : "",
          ...(typeof ex.amountPayerInRaw === "string" ? { amountPayerInRaw: ex.amountPayerInRaw } : {}),
          ...(typeof ex.amountReceivedOutRaw === "string" ? { amountReceivedOutRaw: ex.amountReceivedOutRaw } : {}),
          ...(typeof ex.amountPoolOutRaw === "string" ? { amountPoolOutRaw: ex.amountPoolOutRaw } : {}),
        },
      );
    }
  }
  return out;
}

function loadTxCountsMap(txCountsPath: string): Map<string, PhysicalSelectorCensusEntry> {
  const raw = JSON.parse(readFileSync(txCountsPath, "utf8")) as Record<string, PhysicalSelectorCensusEntry>;
  const out = new Map<string, PhysicalSelectorCensusEntry>();
  for (const [sel, entry] of Object.entries(raw)) {
    out.set(sel.toLowerCase(), entry);
  }
  return out;
}

function loadEdgesOfflineFromDir(edgesDir: string): {
  readonly edges: readonly SqlPriceEdge[];
  readonly txCountsBySelector: ReadonlyMap<string, PhysicalSelectorCensusEntry>;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly cutoffHash: string;
} {
  const sqlInputPath = join(edgesDir, "sql-live-input.json");
  assert(existsSync(sqlInputPath), `missing acceptance edges table sql-live-input.json at ${edgesDir}`);
  const sqlInput = JSON.parse(readFileSync(sqlInputPath, "utf8")) as {
    swaps: { manifest: string; fromBlock: number; toBlock: number; cutoffHash: string };
  };
  const manifestPath = resolve(edgesDir, sqlInput.swaps.manifest);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    edgesFile?: string;
    fromBlock: number;
    toBlock: number;
    cutoffHash: string;
  };
  const candPath = resolve(dirname(manifestPath), manifest.edgesFile ?? "candidate-instances.ndjson.gz");
  const rawBytes = readFileSync(candPath);
  const data = candPath.endsWith(".gz") ? gunzipSync(rawBytes) : rawBytes;
  const edges: SqlPriceEdge[] = [];
  for (let start = 0; start < data.length; ) {
    const nl = data.indexOf(10, start);
    const end = nl < 0 ? data.length : nl;
    const line = data.toString("utf8", start, end).trim();
    start = end + 1;
    if (line) edges.push(JSON.parse(line) as SqlPriceEdge);
  }
  const countsPath = join(edgesDir, "selector-tx-counts.json");
  assert(existsSync(countsPath), `missing selector-tx-counts.json at ${edgesDir}`);
  return {
    edges,
    txCountsBySelector: loadTxCountsMap(countsPath),
    fromBlock: manifest.fromBlock ?? sqlInput.swaps.fromBlock,
    toBlock: manifest.toBlock ?? sqlInput.swaps.toBlock,
    cutoffHash: (manifest.cutoffHash ?? sqlInput.swaps.cutoffHash).toLowerCase(),
  };
}

function continuationToQuotedRows(
  snapshot: EffectiveMidSnapshot,
  edgesById: ReadonlyMap<string, SqlPriceEdge>,
): OfflineContinuationSnapshot {
  const quotedRows = new Map<string, QuotedRowInfo>();
  const rowStatusByEdgeId = new Map<string, string>();
  for (const [id, row] of snapshot.rows) {
    rowStatusByEdgeId.set(id, String(row.status));
    if (row.status === "quoted" && typeof row.amountIn === "bigint" && typeof row.amountOut === "bigint" && row.amountIn > 0n && row.amountOut > 0n) {
      const edge = edgesById.get(id);
      const poolKey = edge
        ? edgePoolKey({
            poolAddress: edge.poolAddress,
            poolNamespace: edge.poolNamespace,
            poolId: edge.poolId,
          })
        : String(row.instanceKey ?? id).toLowerCase();
      quotedRows.set(id, {
        edgeId: id,
        tokenIn: String(row.tokenIn).toLowerCase(),
        tokenOut: String(row.tokenOut).toLowerCase(),
        poolKey,
        amountIn: row.amountIn,
        amountOut: row.amountOut,
        ...(typeof row.amountSpent === "bigint" ? { amountSpent: row.amountSpent } : {}),
        ...(typeof row.executionVerification?.variantId === "string"
          ? { variantId: row.executionVerification.variantId }
          : {}),
      });
    }
  }
  return {
    source: snapshot.source,
    maxInputPathHops: snapshot.maxInputPathHops ?? 6,
    referenceWethInput: snapshot.referenceWethInput ?? 20_000_000_000_000_000n,
    entryTokens: new Set((snapshot.entryTokens ?? [WETH_ADDRESS]).map((t) => t.toLowerCase())),
    quotedRows,
    rowStatusByEdgeId,
    disabledEdgeIds: new Set<string>(),
    simRejectPools: new Set<string>(),
    startupObservations: new Map(),
  };
}

const DEFAULT_PRIOR_EXPORT_DIR =
  process.env.MEV_ACCEPTANCE_PRIOR_EXPORT_DIR ?? "/var/lib/mev-jsonall-five-dry250-inputs/export-50d-20261129-r2";

function copyFileWritable(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  rmSync(to, { force: true });
  copyFileSync(from, to);
  chmodSync(to, 0o644);
}

function copyAcceptanceSeedDir(srcExportDir: string, layout: AcceptanceLayout): void {
  if (resolve(srcExportDir) === resolve(layout.edgesDir)) {
    return;
  }
  mkdirSync(layout.edgesDir, { recursive: true });
  const runtimeDir = existsSync(join(srcExportDir, "runtime-input"))
    ? join(srcExportDir, "runtime-input")
    : srcExportDir;
  for (const file of ["sql-live-input.json", "fixed-edge-manifest.json", "candidate-instances.ndjson.gz", "funding.json"]) {
    const from = join(runtimeDir, file);
    if (existsSync(from)) {
      copyFileWritable(from, join(layout.edgesDir, file));
      copyFileWritable(from, join(layout.edgesDir, "runtime-input", file));
    }
  }
  const srcUpstream = join(srcExportDir, "upstream");
  if (existsSync(srcUpstream) && resolve(srcUpstream) !== resolve(join(layout.edgesDir, "upstream"))) {
    rmSync(join(layout.edgesDir, "upstream"), { recursive: true, force: true });
    cpSync(srcUpstream, join(layout.edgesDir, "upstream"), { recursive: true });
  }
  const countsSrc = existsSync(join(srcExportDir, "selector-tx-counts.json"))
    ? join(srcExportDir, "selector-tx-counts.json")
    : join(runtimeDir, "selector-tx-counts.json");
  assert(existsSync(countsSrc), `seed export missing selector-tx-counts.json in ${srcExportDir}`);
  copyFileWritable(countsSrc, join(layout.edgesDir, "selector-tx-counts.json"));
  const allCensusSrc = join(srcExportDir, "all-selector-census.json");
  if (existsSync(allCensusSrc)) {
    copyFileWritable(allCensusSrc, layout.allSelectorCensusFile);
  }
}

function syncAcceptanceProgramBindingsConstantTable(
  layout: AcceptanceLayout,
  edges: readonly SqlPriceEdge[],
  continuation: OfflineContinuationSnapshot,
  families: readonly AdaptedSelectorFamilyInfo[],
  selectorDefinitions: ReadonlyMap<string, SelectorNativeExecutionDefinition>,
  programBindings: SelectorProgramBindingStore,
): void {
  const familyBySelector = new Map(families.map((f) => [f.selector.toLowerCase(), f]));
  const selectorByEdgeKey = new Map<string, string>();
  programBindings.withDeferredFlush(() => {
    for (const edge of edges) {
      const sel = edge.selector.toLowerCase();
      selectorByEdgeKey.set(edge.candidateInstanceKey, sel);
      const quotedRow = continuation.quotedRows.get(edge.candidateInstanceKey);
      if (!quotedRow) continue;
      const family = familyBySelector.get(sel);
      const def = selectorDefinitions.get(sel) ?? (family ? loadFamilyDefinitionFromDisk(family) : undefined);
      if (!def) continue;
      const execEntries = selectExecutionPrograms(def);
      if (execEntries.length <= 1) continue;
      const pKey = resolveProgramKeyForQuotedEdge(edge, quotedRow, def, execEntries, programBindings);
      if (!pKey) continue;
      const matchedIdx = execEntries.findIndex((e) => e.programKey === pKey);
      const matchedProgramId =
        matchedIdx >= 0
          ? String((execEntries[matchedIdx]!.program as { readonly id?: string }).id ?? family?.programIds[matchedIdx] ?? pKey)
          : undefined;
      programBindings.bind(edge.candidateInstanceKey, pKey, matchedProgramId, sel);
    }
  });
  programBindings.exportSelectorFiles(layout.programBindingsDir, selectorByEdgeKey);
}

export const ACCEPTANCE_MAX_INPUT_PATH_HOPS = 6;
export const ACCEPTANCE_STARTUP_REVERT_FILTER_DEFAULT = true;
export const ACCEPTANCE_PRICE_TRANSPORT_CAPACITY = 48;
export const ACCEPTANCE_PRICE_PRODUCER_RESERVED = 4;

export function resolveAcceptanceStartupRevertFilter(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return startupRevertFilterEnabled(
    env.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER ?? (ACCEPTANCE_STARTUP_REVERT_FILTER_DEFAULT ? "1" : "0"),
  );
}

function prepareWaveLazyAcceptanceStartupInputs(input: {
  readonly edges: readonly SqlPriceEdge[];
  readonly source: CanonicalSource;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly sqlSelectorModules: LiveSqlModules["sqlSelectorModules"];
}): {
  readonly trials: SqlStartupPriceTrials;
  readonly markets: Map<string, SqlTrialMarket>;
  readonly materialized: SqlLiveMaterializedRoute[];
  readonly unavailable: Array<{ readonly sqlEdgeKey: string; readonly reason: string }>;
  readonly prepareWaveTrials: (waveEdgeIds: ReadonlySet<string>) => {
    readonly newlyDirect: number;
    readonly newlyAuthority: readonly string[];
  };
} {
  const edgeById = new Map<string, SqlPriceEdge>();
  const directTrialIds = new Set<string>();
  const evaluatedIds = new Set<string>();
  const preparedAuthorityIds = new Set<string>();
  const compiledProgramsById = new Map<
    string,
    {
      readonly tokenIn: string;
      readonly tokenOut: string;
      readonly complete: boolean;
      readonly programs: ReadonlyMap<string, ReturnType<typeof compileSqlTrialLegs>["legs"][number]["leg"]>;
    }
  >();
  const markets = new Map<string, SqlTrialMarket>();
  const templateVariants = new Map<string, readonly string[]>();
  const unavailable: Array<{ readonly sqlEdgeKey: string; readonly reason: string }> = [];
  const policiesByDef = new Map<SelectorNativeExecutionDefinition, Map<string, "on-touch" | "each-block">>();
  const templateEntriesByDef = new Map<
    SelectorNativeExecutionDefinition,
    ReadonlyArray<{ readonly programKey: string; readonly variant: string; readonly policy: "on-touch" | "each-block" }>
  >();

  const compileDirect = (edge: SqlPriceEdge, source: CanonicalSource) => {
    const m = input.sqlSelectorModules.get(edge.selector);
    assert(m, `unregistered SQL price selector ${edge.selector}`);
    const d = m.definition as SelectorNativeExecutionDefinition;
    const execEntries = selectExecutionPrograms(d);
    const boundKey =
      execEntries.length > 1
        ? defaultProgramBindingStore.getValidProgramKey(d, edge.candidateInstanceKey)
        : undefined;
    const result = compileSqlTrialLegs({
      definition: d,
      edge,
      source,
      executor: input.executor,
      transactionOrigin: input.transactionOrigin,
      ...(boundKey ? { programKey: boundKey } : {}),
    });
    let policyMap = policiesByDef.get(d);
    if (!policyMap) {
      policyMap = new Map(
        selectorExecutionPrograms(d).map((a) => [
          selectorNativeProgramKey(a),
          a.refreshPolicy === "on-touch" ? "on-touch" : "each-block",
        ]),
      );
      policiesByDef.set(d, policyMap);
    }
    let graph: SqlTrialGraphMetadata | undefined;
    const programs = new Map<string, (typeof result.legs)[number]["leg"]>();
    for (const trial of result.legs) {
      const { tokenIn, tokenOut, poolNamespace, taxonomy } = trial;
      const g: SqlTrialGraphMetadata = {
        tokenIn,
        tokenOut,
        slotKind: taxonomy.slotKind,
        ...(taxonomy.protocolAction ? { protocolAction: taxonomy.protocolAction } : {}),
        stateResourceKey: selectorExecutionResourceKey({
          chainId: edge.chainId,
          target: edge.poolAddress,
          ...(edge.poolId ? { poolId: edge.poolId, poolNamespace: poolNamespace ?? undefined } : {}),
        }),
      };
      const vId = sqlTrialVariantId(trial.programKey, trial.leg.program);
      if (graph && JSON.stringify(graph) !== JSON.stringify(g)) {
        return {
          ...result,
          complete: false,
          graph: undefined,
          programs: new Map<string, (typeof trial)["leg"]>(),
        };
      }
      graph ??= g;
      programs.set(vId, trial.leg);
    }
    return { ...result, graph, programs };
  };

  // Fast 0.2s upfront graph nomination across all 136k edges (no upfront BotVM bytecode compilation).
  for (const edge of input.edges) {
    const id = edge.candidateInstanceKey;
    edgeById.set(id, edge);
    const m = input.sqlSelectorModules.get(edge.selector);
    if (!m) {
      unavailable.push({ sqlEdgeKey: id, reason: "selector is disabled or has no execution capability" });
      continue;
    }
    if (m.definition.domain === "credit") {
      const def = sqlExecutionDefinitionForModule(m.definition);
      let entries = templateEntriesByDef.get(def);
      if (!entries) {
        entries = selectExecutionPrograms(def).map((e) => ({
          programKey: e.programKey,
          variant: sqlSourceTemplateVariantId(e.programKey),
          policy: "each-block" as const,
        }));
        templateEntriesByDef.set(def, entries);
      }
      const boundKey =
        entries.length > 1 ? defaultProgramBindingStore.getValidProgramKey(def, id) : entries[0]?.programKey;
      const active = boundKey !== undefined ? entries.filter((e) => e.programKey === boundKey) : entries;
      if (edge.tokenInId != null || edge.tokenOutId != null) {
        unavailable.push({ sqlEdgeKey: id, reason: "credit SQL nomination does not support token-id settlement" });
        continue;
      }
      const validEntries = active.filter((e) => {
        const prog = findExecutionProgram(def, e.programKey)?.program;
        return (
          Boolean(prog) &&
          selectorNativeStateCandidate(
            def,
            {
              chainId: edge.chainId,
              target: edge.poolAddress,
              poolId: edge.poolId,
              poolNamespace: edge.poolNamespace,
              tokenIn: edge.tokenIn,
              tokenOut: edge.tokenOut,
            },
            e.programKey,
          ) !== null
        );
      });
      if (validEntries.length === 0) {
        unavailable.push({ sqlEdgeKey: id, reason: "credit SQL nomination failed physical scope checks" });
        continue;
      }
      const firstProg = findExecutionProgram(def, validEntries[0]!.programKey)!.program;
      const poolNamespace = selectorProgramProjection(firstProg)?.stateBinding?.poolNamespace;
      try {
        const graph: SqlTrialGraphMetadata = {
          tokenIn: getAddress(edge.tokenIn).toLowerCase(),
          tokenOut: getAddress(edge.tokenOut).toLowerCase(),
          slotKind: "lend",
          stateResourceKey: selectorExecutionResourceKey({
            chainId: edge.chainId,
            target: edge.poolAddress,
            ...(poolNamespace !== undefined ? { poolId: edge.poolId!, poolNamespace } : {}),
          }),
        };
        markets.set(id, { graph, variants: new Map(validEntries.map((e) => [e.variant, e.policy])) });
      } catch (err) {
        unavailable.push({ sqlEdgeKey: id, reason: "credit graph nomination unavailable: " + String(err) });
      }
      continue;
    }
    if (!("directState" in m.definition) || !m.definition.directState) {
      unavailable.push({ sqlEdgeKey: id, reason: "selector is disabled or has no execution capability" });
      continue;
    }
    const def = m.definition as SelectorNativeExecutionDefinition;
    let entries = templateEntriesByDef.get(def);
    if (!entries) {
      entries = selectExecutionPrograms(def).map((e) => ({
        programKey: e.programKey,
        variant: sqlSourceTemplateVariantId(e.programKey),
        policy: e.program.sourceRefreshPolicy ?? e.program.refreshPolicy ?? "each-block",
      }));
      templateEntriesByDef.set(def, entries);
    }
    const boundKey =
      entries.length > 1 ? defaultProgramBindingStore.getValidProgramKey(def, id) : entries[0]?.programKey;
    const active = boundKey !== undefined ? entries.filter((e) => e.programKey === boundKey) : entries;
    try {
      const graph = selectorSourceGraphNomination(def, edge);
      markets.set(id, { graph, variants: new Map(active.map((e) => [e.variant, e.policy])) });
      templateVariants.set(id, active.map((e) => e.variant));
    } catch (err) {
      unavailable.push({ sqlEdgeKey: id, reason: "source graph nomination unavailable: " + String(err) });
    }
  }

  const prepareWaveTrials = (waveEdgeIds: ReadonlySet<string>) => {
    let newlyDirect = 0;
    const newlyAuthority: string[] = [];
    for (const id of waveEdgeIds) {
      if (!evaluatedIds.has(id)) {
        evaluatedIds.add(id);
        const edge = edgeById.get(id);
        const market = markets.get(id);
        const mod = edge ? input.sqlSelectorModules.get(edge.selector) : undefined;
        if (edge && market && mod && mod.definition.domain !== "credit") {
          const c = compileDirect(edge, input.source);
          const same = Boolean(c.graph && JSON.stringify(market.graph) === JSON.stringify(c.graph));
          if (same && c.complete && c.programs.size > 0) {
            directTrialIds.add(id);
            compiledProgramsById.set(id, {
              tokenIn: market.graph.tokenIn,
              tokenOut: market.graph.tokenOut,
              complete: true,
              programs: c.programs,
            });
            newlyDirect += 1;
            continue;
          }
        }
      }
      if (!directTrialIds.has(id) && !preparedAuthorityIds.has(id) && markets.has(id)) {
        preparedAuthorityIds.add(id);
        newlyAuthority.push(id);
      }
    }
    return { newlyDirect, newlyAuthority };
  };

  const trials: SqlStartupPriceTrials = {
    ids: directTrialIds,
    templateVariants,
    prepareQuote(ids) {
      prepareWaveTrials(ids);
    },
    atSource(id, source) {
      if (
        source.number === input.source.number &&
        source.hash.toLowerCase() === input.source.hash.toLowerCase() &&
        source.generation === input.source.generation
      ) {
        const cached = compiledProgramsById.get(id);
        if (cached) return cached;
      }
      const e = edgeById.get(id);
      assert(e, `foreign SQL trial edge ${id}`);
      const m = markets.get(id);
      const c = m && compileDirect(e, source);
      const same = Boolean(m && c?.graph && JSON.stringify(m.graph) === JSON.stringify(c.graph));
      return {
        tokenIn: m?.graph.tokenIn ?? e.tokenIn,
        tokenOut: m?.graph.tokenOut ?? e.tokenOut,
        complete: Boolean(same && c!.complete),
        programs: same ? c!.programs : new Map(),
      };
    },
  };

  return {
    trials,
    markets,
    materialized: [],
    unavailable,
    prepareWaveTrials,
  };
}

async function buildLivePricesUsingModules(input: {
  readonly layout: AcceptanceLayout;
  readonly edges: readonly SqlPriceEdge[];
  readonly fundingAssets: Awaited<ReturnType<LiveSqlModules["loadLiveSqlTables"]>>["fundingAssets"];
  readonly fundingTableSha256: string;
  readonly swapTableSha256: string;
  readonly source: CanonicalSource;
  readonly rpcUrl: string;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly previousSnapshot?: EffectiveMidSnapshot;
  readonly touchedStateKeys?: ReadonlySet<string>;
  readonly requireFreshEdgeIds?: ReadonlySet<string>;
  readonly changedSelectors?: ReadonlySet<string>;
  readonly selectorDefinitions: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  readonly programBindings: SelectorProgramBindingStore;
  readonly liveModules: LiveSqlModules;
}): Promise<{ readonly snapshot: EffectiveMidSnapshot; readonly replayState: EffectiveMidReplayState }> {
  return withProgramBindingStore(input.programBindings, () =>
    input.programBindings.withDeferredFlush(async () => {
    const provider = new JsonRpcProvider(input.rpcUrl);
    const transportCapEnv = Number(process.env.MEV_ACCEPTANCE_PRICE_TRANSPORT_CONCURRENCY ?? "");
    const transportCapacity =
      Number.isInteger(transportCapEnv) && transportCapEnv >= 8
        ? transportCapEnv
        : ACCEPTANCE_PRICE_TRANSPORT_CAPACITY;
    const scheduler = new RethTransportScheduler({
      capacity: transportCapacity,
      producerReserved: Math.min(ACCEPTANCE_PRICE_PRODUCER_RESERVED, transportCapacity - 1),
      maxRetriesAtOne: 20,
      maxRetryDelayMs: 8_000,
    });
    const simRejects = new BlockScanSimRejectCache();
    const filterTargetReverts = resolveAcceptanceStartupRevertFilter(process.env);
    const abort = new AbortController();
    const buildDeadlineAtMs = Date.now() + 2 * 60 * 60_000;
    const effectiveControl = { signal: abort.signal, deadlineAtMs: buildDeadlineAtMs };
    const quoteBackend = new PinnedRethQuoteBackend(input.rpcUrl, input.source.hash, {
      signal: abort.signal,
      deadlineAtMs: buildDeadlineAtMs,
      transportLane: "producer-bulk",
      scopeLabel: "acceptance-effective-mid",
      allowSingleCallFallback: false,
      maxBatchSize: 64,
      maxConcurrentBatches: 16,
      retryRpcThrottle: true,
      transportScheduler: scheduler,
    });
    const flashEntryTokens =
      input.fundingAssets.length > 0
        ? new Set<string>([
            WETH_ADDRESS,
            "0x0000000000000000000000000000000000000000",
            ...input.fundingAssets.map((f) => f.asset.toLowerCase()),
          ])
        : new Set<string>([WETH_ADDRESS]);
    try {
      const { trials, markets, materialized, unavailable, prepareWaveTrials } =
        prepareWaveLazyAcceptanceStartupInputs({
          edges: input.edges,
          source: input.source,
          executor: input.executor,
          transactionOrigin: input.transactionOrigin,
          sqlSelectorModules: input.liveModules.sqlSelectorModules,
        });
      console.error(
        `[accept/prices] Nominated ${markets.size} candidate directions (unavailable=${unavailable.length}, maxHops=${ACCEPTANCE_MAX_INPUT_PATH_HOPS}, filterTargetReverts=${filterTargetReverts}, ethSimulateConcurrency=${transportCapacity})`,
      );
      const producer = input.liveModules.buildSqlEdgeLiveProducer({
        source: input.source,
        edges: input.edges,
        swapTableSha256: input.swapTableSha256,
        fundingAssets: input.fundingAssets,
        fundingTableSha256: input.fundingTableSha256,
        currentHead: input.source.number,
        materialized,
        unavailable,
        trialMarkets: markets,
      });
      // Freeze graph array so preflight's WeakMap caches 1 shared Map instead of allocating 136k-entry Maps per edge!
      const frozenGraph = Object.freeze([...producer.graph]);
      const botVmRuntimeCode = loadBotVmRuntimeCode(input.transactionOrigin);
      const simulateStandalone = createStartupNodeSimulation({
        rpcUrl: input.rpcUrl,
        chainId: 1n,
        executor: input.executor,
        transactionOrigin: input.transactionOrigin,
        executorRuntimeCode: botVmRuntimeCode,
        scheduler,
        requestsPerSecond: 200,
      });
      const preflight = createBlockScanStartupExecutionPreflight({
        executor: input.executor,
        transactionOrigin: input.transactionOrigin,
        simRejects,
        concurrency: 64,
        filterTargetReverts,
        simulateStandalone,
      });
      const effectivePreflightFile = join(input.layout.pricesDir, "effective-preflight.v8");
      if (input.previousSnapshot !== undefined && existsSync(effectivePreflightFile)) {
        try {
          preflight.restoreContinuation(readChecksummedV8<StartupContinuationState>(effectivePreflightFile));
        } catch {
          // Ignore stale or corrupted preflight cache and fall back to fresh verification
        }
      }
      const edgeByIdForQuote = new Map(input.edges.map((e) => [e.candidateInstanceKey, e]));
      const creditFundingCache = createNodeFundingCache();
      const creditSimulator = createNodeStrictSourceSimulation({
        identity: { source: input.source, chainId: 1, rpcUrl: input.rpcUrl },
        control: effectiveControl,
        executionGasLimit: 0x1000000,
        timeoutMs: 30_000,
        scheduler,
        executor: input.executor,
        executorRuntimeCode: botVmRuntimeCode,
        allowExecutorCodeOverride: true,
        simulationMethod: "debug_traceCall",
        tracePolicy: "allow",
        fundingCache: creditFundingCache,
        onFatal() {},
      });
      try {
      const execId = { chainId: 1, executor: input.executor, transactionOrigin: input.transactionOrigin };
      const selectedAuthority = createSqlSelectedAuthority({
        edges: input.edges,
        fundingAssets: input.fundingAssets,
        swapTableSha256: input.swapTableSha256,
        fundingTableSha256: input.fundingTableSha256,
        executionIdentity: execId,
        rpcUrl: input.rpcUrl,
        scheduler,
        signal: abort.signal,
        candidateMarkets: markets,
        creditSimulator: creditSimulator.transport,
      });
      const strictQuotes = createEffectiveQuoteSessions(async (requiredEdgeIds) => {
        const root = await selectedAuthority({
          purpose: "startup-price",
          source: input.source,
          requiredEdgeIds,
          simulationTransport: creditSimulator.transport,
        });
        return (root ?? producer.runtimeRoot).createSession({
          source: input.source,
          kind: "exact",
          requiredEdgeIds,
          fundingAssets: [],
          runtime: createStrictCentralAdapterRuntime({
            ...execId,
            generationFence: { assertCurrent() {} },
            exactCallBackend: quoteBackend,
            transportScheduler: scheduler,
            simulator: creditSimulator.transport,
            provider: {
              getCode: (addr) => provider.getCode(addr, input.source.number),
              getStorage: (addr, slot) => provider.getStorage(addr, slot, input.source.number),
              call: (tx) => provider.call({ to: tx.to, data: tx.data, blockTag: input.source.number }),
            },
          }),
        });
      });
      const sessions = startupPriceSessions({
        source: input.source,
        executor: input.executor,
        trials,
        strict: strictQuotes,
      });
      const chunkedPrepareQuote = async (requiredEdgeIds: ReadonlySet<string>): Promise<void> => {
        const { newlyDirect, newlyAuthority } = prepareWaveTrials(requiredEdgeIds);
        if (newlyDirect > 0 || newlyAuthority.length > 0) {
          console.error(
            `[accept/prices-wave] waveSize=${requiredEdgeIds.size} newlyDirect=${newlyDirect} newlyAuthority=${newlyAuthority.length}`,
          );
        }
        for (let i = 0; i < newlyAuthority.length; i += 1500) {
          await sessions.prepareQuote(new Set(newlyAuthority.slice(i, i + 1500)));
        }
      };
      const buildSnapshotPass = (prev: EffectiveMidSnapshot | undefined, touched: ReadonlySet<string> | undefined) => {
        let poolDisabledEdgeIds: Set<string> | undefined;
        for (const edge of frozenGraph) {
          if (simRejects.hasPool(edge)) {
            poolDisabledEdgeIds ??= new Set();
            poolDisabledEdgeIds.add(String(edge.canonicalEdgeId));
          }
        }
        let effectiveTouched: ReadonlySet<string> | undefined = touched;
        const isFirstIncrementalPass = prev !== undefined && prev === input.previousSnapshot;
        if (
          touched !== undefined &&
          isFirstIncrementalPass &&
          ((input.requireFreshEdgeIds?.size ?? 0) > 0 || (input.changedSelectors?.size ?? 0) > 0)
        ) {
          const expanded = new Set<string>(touched);
          for (const edge of frozenGraph) {
            if (
              input.requireFreshEdgeIds?.has(String(edge.canonicalEdgeId)) ||
              input.changedSelectors?.has(edge.adapterId.toLowerCase())
            ) {
              expanded.add((edge.stateResourceKey ?? edge.target).toLowerCase());
            }
          }
          effectiveTouched = expanded;
        }
        return buildEffectiveMids({
          pricing: {
            sourceBlock: input.source.number,
            sourceBlockHash: input.source.hash,
            generation: input.source.generation,
            graph: { edges: frozenGraph },
            coverage: { resolvedEdgeKeys: frozenGraph.map((e) => String(e.canonicalEdgeId)) },
            mids: new Map(),
            pricingStateKeyByEdgeKey: new Map(
              frozenGraph.map((e) => [String(e.canonicalEdgeId), e.stateResourceKey ?? e.target]),
            ),
          },
          previous: prev,
          touchedStateKeys: effectiveTouched,
          ...(isFirstIncrementalPass && (input.requireFreshEdgeIds?.size ?? 0) > 0
            ? { requireFreshEdgeIds: input.requireFreshEdgeIds }
            : {}),
          disabledEdgeIds: poolDisabledEdgeIds,
          weth: WETH_ADDRESS,
          entryTokens: flashEntryTokens,
          fixedWethInput: 20_000_000_000_000_000n,
          maxInputPathHops: ACCEPTANCE_MAX_INPUT_PATH_HOPS,
          gasCostWei: null,
          enumerationSpreadBps: 0,
          control: effectiveControl,
          concurrency: 512,
          onProgress: prev !== undefined
            ? undefined
            : (progress) => {
                console.error(`[accept/prices-progress] ${JSON.stringify(progress)}`);
              },
          prepareQuote: chunkedPrepareQuote,
          quote: async (req) => {
            const callControl = {
              signal: req.control?.signal ?? abort.signal,
              deadlineAtMs: req.control?.deadlineAtMs ?? Math.min(buildDeadlineAtMs, Date.now() + 600_000),
            };
            const quoted = req.edge.leavesStandingPosition
              ? undefined
              : await preflight.quoteEffective({
                  ...req,
                  entryTokens: flashEntryTokens,
                  control: callControl,
                  edges: frozenGraph,
                  prepareQuote: chunkedPrepareQuote,
                  sessionFor: sessions.sessionFor,
                });
            if (quoted !== undefined) return quoted;
            if (req.edge.executionVerification === "startup-simulation") {
              throw Object.assign(new Error("effective execution simulation unavailable"), {
                code: "CHAIN_AMOUNT_QUOTE_UNAVAILABLE",
              });
            }
            const quoteSession = strictQuotes.sessionFor(req.edge);
            const creditDebtBps =
              req.edge.edgeKind === "credit"
                ? quoteSession.creditDebtBpsCandidates({ edges: [req.edge] }).find((bps) => bps > 0n)
                : undefined;
            let exactQuote: Awaited<ReturnType<typeof quoteSession.issueExact>> | undefined;
            if (req.edge.edgeKind === "credit" && creditDebtBps !== undefined) {
              const edgeIdStr = String(req.edge.canonicalEdgeId);
              const sqlEdge = edgeByIdForQuote.get(edgeIdStr);
              const sel = sqlEdge?.selector.toLowerCase();
              const def = sel ? input.selectorDefinitions.get(sel) : undefined;
              const execEntries = def ? selectExecutionPrograms(def) : [];
              const ownedEntries = execEntries.filter((entry) =>
                quoteSession.ownsExecutionVariant(req.edge, sqlSourceTemplateVariantId(entry.programKey)),
              );
              const variants = quoteSession.executionVariantIds(req.edge);
              if (ownedEntries.length > 0) {
                let bestEntry: (typeof ownedEntries)[number] | undefined;
                let bestVariant: string | undefined;
                let firstError: unknown;
                for (const entry of ownedEntries) {
                  const aliasVariantId = sqlSourceTemplateVariantId(entry.programKey);
                  try {
                    const cand = await quoteSession.issueExact({
                      ...req,
                      variantId: aliasVariantId,
                      creditDebtBps,
                      executor: input.executor,
                      runtimeEvidence: [],
                      control: callControl,
                    });
                    if (!exactQuote || cand.amountOut > exactQuote.amountOut) {
                      exactQuote = cand;
                      bestEntry = entry;
                      bestVariant = aliasVariantId;
                    }
                  } catch (err) {
                    firstError ??= err;
                  }
                }
                if (!exactQuote) throw firstError ?? new Error("credit effective quote failed across all variants");
                if (bestVariant !== undefined) quoteSession.confirmExecutionVariant(req.edge, bestVariant);
                if (bestEntry && sel && execEntries.length > 1) {
                  input.programBindings.bind(
                    edgeIdStr,
                    bestEntry.programKey,
                    String((bestEntry.program as { readonly id?: string }).id ?? bestEntry.programKey),
                    sel,
                  );
                }
              } else if (variants.length > 1) {
                let bestVariant: string | undefined;
                let firstError: unknown;
                for (const variantId of variants) {
                  try {
                    const cand = await quoteSession.issueExact({
                      ...req,
                      variantId,
                      creditDebtBps,
                      executor: input.executor,
                      runtimeEvidence: [],
                      control: callControl,
                    });
                    if (!exactQuote || cand.amountOut > exactQuote.amountOut) {
                      exactQuote = cand;
                      bestVariant = variantId;
                    }
                  } catch (err) {
                    firstError ??= err;
                  }
                }
                if (!exactQuote) throw firstError ?? new Error("credit effective quote failed across all variants");
                if (bestVariant !== undefined) quoteSession.confirmExecutionVariant(req.edge, bestVariant);
              }
            }
            exactQuote ??= await quoteSession.issueExact({
              ...req,
              ...(creditDebtBps === undefined ? {} : { creditDebtBps }),
              executor: input.executor,
              runtimeEvidence: [],
              control: callControl,
            });
            const resolvedAmountIn =
              "amountIn" in exactQuote && typeof exactQuote.amountIn === "bigint"
                ? exactQuote.amountIn
                : req.edge.edgeKind === "credit"
                  ? req.amountIn
                  : undefined;
            if (resolvedAmountIn === undefined) throw new Error("effective quote lacks an input amount");
            return { ...exactQuote, amountIn: resolvedAmountIn, pricingMethod: "exact" as const };
          },
        });
      };

      let snapshot = await buildSnapshotPass(input.previousSnapshot, input.touchedStateKeys);
      if (
        await preflight.run({
          effective: snapshot,
          edges: frozenGraph,
          control: effectiveControl,
          prepareQuote: chunkedPrepareQuote,
          sessionFor: sessions.sessionFor,
        })
      ) {
        snapshot = await buildSnapshotPass(snapshot, new Set());
      }
      const replayState = exportEffectiveMidReplayState(snapshot);
      writeChecksummedV8(input.layout.effectiveSnapshotFile, snapshot);
      writeChecksummedV8(input.layout.effectiveReplayFile, replayState);
      writeChecksummedV8(effectivePreflightFile, preflight.exportContinuation());
      return { snapshot, replayState };
      } finally {
        await creditSimulator.closeAndDrain().catch(() => {});
      }
    } finally {
      abort.abort();
      await quoteBackend.closeAndDrain().catch(() => {});
      provider.destroy();
    }
    }),
  );
}

function createHistoricalBackrunProbe(
  rpcUrl: string,
  executor: string,
  transactionOrigin: string,
  witnessSourceStore?: WitnessSourceStore,
): HistoricalBackrunProbeFn {
  return async ({ edge, witness, targetPrograms }) => {
    if (!witness.txHash || targetPrograms.length === 0) return false;
    const anvilPort = await allocateUniqueAnvilPort();
    const rpc = new JsonRpcProvider(rpcUrl);
    const state = new AnvilStateBackend(rpcUrl, `http://127.0.0.1:${anvilPort}`, anvilPort);
    try {
      const botCode = loadBotVmRuntimeCode(transactionOrigin);
      return await prepareAndRunAnvilWitnessSession<boolean>({
        txHash: witness.txHash,
        sourceStore: witnessSourceStore,
        state,
        fetchTx: (h) => rpc.getTransaction(h),
        fetchReceipt: (h) => rpc.getTransactionReceipt(h),
        fetchBlockByNumber: (n) => rpc.getBlock(n),
        isRateLimitError: isRpcRateLimitError,
        onMissingWitness: () => false,
        evaluate5B: async ({ headSource, fundingSend, tx }) => {
          const tokIn = edge.tokenIn.toLowerCase();
          const tokOut = edge.tokenOut.toLowerCase();
          const isNatIn = tokIn === "0x0000000000000000000000000000000000000000";
          const isNatOut = tokOut === "0x0000000000000000000000000000000000000000";
          const amtIn =
            witness.amountPayerInRaw && /^\d+$/.test(witness.amountPayerInRaw) && BigInt(witness.amountPayerInRaw) > 0n
              ? BigInt(witness.amountPayerInRaw)
              : 1_000_000n;
          const fundOverrides = isNatIn
            ? {}
            : (
                await new NodeInputFunding(
                  fundingSend,
                  { blockHash: headSource.hash, requireCanonical: true },
                  createNodeFundingCache(),
                ).prepare([{ token: tokIn, to: executor, amount: amtIn.toString() }])
              ).overrides;
          const balTarget = isNatOut ? MULTICALL3_ADDRESS : tokOut;
          const balData = isNatOut
            ? MULTICALL3_IFACE.encodeFunctionData("getEthBalance", [executor])
            : ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [executor]);
          for (const prog of targetPrograms) {
            const fh = keccak256(toUtf8Bytes(`funnel-5b:${tx.hash}:${edge.candidateInstanceKey}`));
            const rt = new RuntimeAmountProgram().run(withRuntimeHopContext(0, fh, prog), 0, 1);
            const callHex = buildExecuteCalldata(runtimeProgramScript(rt.bytes(), amtIn));
            const res = await state.provider.send("eth_simulateV1", [
              {
                blockStateCalls: [
                  {
                    stateOverrides: {
                      ...fundOverrides,
                      [transactionOrigin]: { balance: toBeHex(10_000n * 10n ** 18n) },
                      [executor]: {
                        ...((fundOverrides[executor] as Record<string, unknown> | undefined) ?? {}),
                        balance: isNatIn ? toBeHex(amtIn) : "0x0",
                        code: botCode.code,
                      },
                    },
                    calls: [
                      { from: transactionOrigin, to: balTarget, data: balData },
                      { from: transactionOrigin, to: executor, data: callHex },
                      { from: transactionOrigin, to: balTarget, data: balData },
                    ],
                  },
                ],
                validation: false,
              },
              "latest",
            ]) as Array<{ calls?: Array<{ status: string; returnData: string }> }>;
            const c = res[0]?.calls ?? [];
            if (c[0]?.status === "0x1" && c[1]?.status === "0x1" && c[2]?.status === "0x1") {
              if (BigInt(c[2]!.returnData) - BigInt(c[0]!.returnData) > 0n) return true;
            }
          }
          return false;
        },
      });
    } catch {
      return false;
    } finally {
      await state.stopAndWait().catch(() => {});
      rpc.destroy();
    }
  };
}

/**
 * Reconstruct the exact prior `TokenEdge[]` graph shape matching an on-disk
 * `EffectiveMidSnapshot` / `EffectiveMidReplayState` so `restoreEffectiveMidReplayState`
 * can verify serialized lineage even after incremental discovery adds, removes, or
 * re-classifies (swap -> credit) edges before `buildEffectiveMids` updates the table.
 */
export function buildPriorTokenEdgesForSnapshotRestore(
  snapshot: EffectiveMidSnapshot,
  replayState: EffectiveMidReplayState,
  edgeById: ReadonlyMap<string, SqlPriceEdge>,
  isCreditSelector: (selector: string) => boolean,
): TokenEdge[] {
  const allPathStepIds = new Set<string>();
  const simPathStepIds = new Set<string>();
  for (const ref of replayState.references) {
    for (const step of ref.path) {
      allPathStepIds.add(step.edgeId);
      if (step.executionVerification?.kind === "startup-simulation" || step.pricingMethod === "startup-simulation") {
        simPathStepIds.add(step.edgeId);
      }
    }
  }
  const originRows = new Map<string, EffectiveMidRow>();
  for (const [key, rawOrigin] of replayState.poolOrigins ?? []) {
    originRows.set(key, rawOrigin);
  }
  const priorTokenEdges: TokenEdge[] = [];
  for (const [edgeId, row] of snapshot.rows) {
    const e = edgeById.get(edgeId);
    const originRow = originRows.get(edgeId);
    const hasSimProof =
      (row.status === "quoted" &&
        (row.executionVerification?.kind === "startup-simulation" || row.pricingMethod === "startup-simulation")) ||
      (originRow?.status === "quoted" &&
        (originRow.executionVerification?.kind === "startup-simulation" || originRow.pricingMethod === "startup-simulation"));
    const currentCredit = e ? isCreditSelector(e.selector) : false;
    const wasCredit = currentCredit && !hasSimProof && !allPathStepIds.has(edgeId);
    const needsSimVerification = hasSimProof || simPathStepIds.has(edgeId);
    priorTokenEdges.push({
      canonicalEdgeId: edgeId as CanonicalEdgeId,
      instanceKey: row.instanceKey,
      adapterId: e?.selector ?? "0x00000000",
      target: e?.poolAddress ?? "0x0000000000000000000000000000000000000000",
      stateResourceKey: e ? (e.poolId ?? e.poolAddress) : row.instanceKey,
      tokenIn: row.tokenIn,
      tokenOut: row.tokenOut,
      slotKind: wasCredit ? ("lend" as const) : ("swap" as const),
      edgeKind: wasCredit ? ("credit" as const) : ("swap" as const),
      leavesStandingPosition: wasCredit,
      ...(needsSimVerification ? { executionVerification: "startup-simulation" as const } : {}),
    });
  }
  return priorTokenEdges;
}

export const defaultAcceptanceTableProvider: AcceptanceTableProvider = {
  async loadExistingTables(input) {
    return withLiveSqlProducerModules(input.families, async (liveModules) => {
      const discoveryChanged = input.discoveryChangedSelectors ?? [];
      const pricingChanged = input.pricingChangedSelectors ?? input.changedSelectors;
      let updatedAtMs = input.meta.updatedAtMs;
      let metaDirty = false;

      if (
        discoveryChanged.length > 0 &&
        existsSync(join(input.layout.edgesDir, "upstream/manifest.json"))
      ) {
        const parquetStoreUri = input.parquetStoreUri ?? DEFAULT_PARQUET_STORE_URI;
        const priorUpstreamManifest = JSON.parse(
          readFileSync(join(input.layout.edgesDir, "upstream/manifest.json"), "utf8"),
        ) as { window: Parameters<typeof runIncrementalExport>[0]["targetWindow"] };
        const stageDir = join(input.layout.root, "tables", `edges.inc.${process.pid}`);
        rmSync(stageDir, { recursive: true, force: true });
        console.error(
          `[accept/gate1-inc] Gate 1 discoveryHash missing/changed for ${discoveryChanged.length} family(s) [${discoveryChanged.join(", ")}] -> scanning only changed selectors...`,
        );
        const prevAllCensusEnv = process.env.MEV_ENABLE_ALL_SELECTOR_CENSUS;
        const prevStageCacheEnv = process.env.MEV_COLAB_STAGE_CACHE_DIR;
        if (prevAllCensusEnv === undefined) {
          process.env.MEV_ENABLE_ALL_SELECTOR_CENSUS = "1";
        }
        if (prevStageCacheEnv === undefined) {
          process.env.MEV_COLAB_STAGE_CACHE_DIR = join(input.layout.root, "colab-stage-cache");
        }
        try {
          await runIncrementalExport({
            priorExportDir: input.layout.edgesDir,
            outDir: stageDir,
            targetWindow: priorUpstreamManifest.window,
            maxBytes: 1_500_000_000_000n,
            directStateOnly: false,
            parquetStoreUri,
          });
          copyAcceptanceSeedDir(stageDir, input.layout);
          updatedAtMs = Date.now();
          metaDirty = true;
        } finally {
          if (prevAllCensusEnv === undefined) delete process.env.MEV_ENABLE_ALL_SELECTOR_CENSUS;
          else process.env.MEV_ENABLE_ALL_SELECTOR_CENSUS = prevAllCensusEnv;
          if (prevStageCacheEnv === undefined) delete process.env.MEV_COLAB_STAGE_CACHE_DIR;
          else process.env.MEV_COLAB_STAGE_CACHE_DIR = prevStageCacheEnv;
          rmSync(stageDir, { recursive: true, force: true });
        }
      }

      const adaptedSelectorSet = new Set(input.families.map((f) => f.selector.toLowerCase()));
      const sqlInputPath = join(input.layout.edgesDir, "sql-live-input.json");
      const sqlPin = sha256Hex(readFileSync(sqlInputPath));
      const loadedOffline = loadEdgesOfflineFromDir(input.layout.edgesDir);
      const edges = loadedOffline.edges.filter((e) => adaptedSelectorSet.has(e.selector.toLowerCase()));
      const txCountsBySelector = loadedOffline.txCountsBySelector;
      const edgeById = new Map(edges.map((e) => [e.candidateInstanceKey, e]));
      const selectorDefinitions = loadAdaptedDefinitionsMap(input.families, liveModules.sqlSelectorModules);
      const programBindings = new SelectorProgramBindingStore({
        cacheFile: input.layout.programBindingsCacheFile,
        nativeRoot: input.layout.programBindingsDir,
        loadStaticFiles: true,
      });
      const exclusionStore = new QuotedEdgeExclusionStore({ cacheFile: input.layout.exclusionsCacheFile });
      const witnessSourceStore = new WitnessSourceStore(input.layout.witnessSourcesDir);

      let continuation: OfflineContinuationSnapshot;
      let fundingAssets: Awaited<ReturnType<LiveSqlModules["loadLiveSqlTables"]>>["fundingAssets"] = [];
      let fundingTableSha256 = "";

      if (existsSync(input.layout.effectiveSnapshotFile) && existsSync(input.layout.effectiveReplayFile)) {
        const snapshot = readChecksummedV8<EffectiveMidSnapshot>(input.layout.effectiveSnapshotFile);
        const replayState = readChecksummedV8<EffectiveMidReplayState>(input.layout.effectiveReplayFile);
        const liveLoaded = await liveModules.loadLiveSqlTables(sqlInputPath, sqlPin).catch(() => null);
        if (liveLoaded) {
          fundingAssets = liveLoaded.fundingAssets;
          fundingTableSha256 = liveLoaded.fundingTableSha256;
        }
        const priorTokenEdges = buildPriorTokenEdgesForSnapshotRestore(
          snapshot,
          replayState,
          edgeById,
          (sel) => liveModules.sqlSelectorModules.get(sel)?.definition.domain === "credit",
        );
        restoreEffectiveMidReplayState(snapshot, replayState, priorTokenEdges, WETH_ADDRESS);
        const changedSet = new Set(pricingChanged.map((s) => s.toLowerCase()));
        const quotedProducersByToken = new Map<string, Set<string>>();
        for (const e of edges) {
          const row = snapshot.rows.get(e.candidateInstanceKey);
          if (row?.status !== "quoted") continue;
          if (liveModules.sqlSelectorModules.get(e.selector.toLowerCase())?.definition.domain === "credit") continue;
          if (row.amountSpent !== undefined && row.amountIn !== null && row.amountSpent < row.amountIn) continue;
          const out = e.tokenOut.toLowerCase();
          let producers = quotedProducersByToken.get(out);
          if (!producers) {
            producers = new Set<string>();
            quotedProducersByToken.set(out, producers);
          }
          producers.add((e.poolId ?? e.poolAddress).toLowerCase());
        }
        const touchedStateKeys = new Set<string>();
        const requireFreshEdgeIds = new Set<string>();
        let newEdgeCount = 0;
        let recoveredPoisonedCount = 0;
        for (const e of edges) {
          const isNewEdge = !snapshot.rows.has(e.candidateInstanceKey);
          const row = snapshot.rows.get(e.candidateInstanceKey);
          const def = selectorDefinitions.get(e.selector.toLowerCase());
          const isExcluded = def
            ? Boolean(
                exclusionStore.getValidExclusion(def, e.candidateInstanceKey, {
                  maxAgeBlocks: ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
                  currentBlock: snapshot.source.number,
                }),
              )
            : false;
          const hasDisjointProducer = (() => {
            if (row?.status !== "missing-valuation") return false;
            const pk = (e.poolId ?? e.poolAddress).toLowerCase();
            const producers = quotedProducersByToken.get(e.tokenIn.toLowerCase());
            return Boolean(producers && [...producers].some((p) => p !== pk));
          })();
          const needsRecovery =
            !isExcluded &&
            ((row?.status === "quote-failed" && row.failureEvidence === undefined) ||
              hasDisjointProducer);
          if (changedSet.has(e.selector.toLowerCase()) || isNewEdge || needsRecovery) {
            if (isNewEdge) newEdgeCount += 1;
            else if (needsRecovery && !changedSet.has(e.selector.toLowerCase())) recoveredPoisonedCount += 1;
            requireFreshEdgeIds.add(e.candidateInstanceKey);
            if (changedSet.has(e.selector.toLowerCase()) || isNewEdge) {
              touchedStateKeys.add((e.poolId ?? e.poolAddress).toLowerCase());
            }
          }
        }
        let removedEdgeCount = 0;
        for (const id of snapshot.rows.keys()) {
          if (!edgeById.has(id)) removedEdgeCount += 1;
        }
        if (input.meta.pricingHashVersion !== PRICING_HASH_SCHEMA_VERSION) {
          metaDirty = true;
        }
        if ((requireFreshEdgeIds.size > 0 || removedEdgeCount > 0) && input.rpcUrl && fundingAssets.length > 0 && liveLoaded) {
          console.error(
            `[accept/gate2-inc] Gate 2 pricingHash missing/changed for ${pricingChanged.length} family(s) [${pricingChanged.join(", ")}] (freshEdges=${requireFreshEdgeIds.size}, newEdges=${newEdgeCount}, recoveredPoisoned=${recoveredPoisonedCount}, removedEdges=${removedEdgeCount}) -> re-quoting ${touchedStateKeys.size} touched pool key(s)...`,
          );
          const rebuilt = await buildLivePricesUsingModules({
            layout: input.layout,
            edges,
            fundingAssets,
            fundingTableSha256,
            swapTableSha256: liveLoaded.manifest.edgeSha256,
            source: snapshot.source,
            rpcUrl: input.rpcUrl,
            executor: input.executor,
            transactionOrigin: input.transactionOrigin,
            previousSnapshot: snapshot,
            touchedStateKeys,
            requireFreshEdgeIds,
            changedSelectors: changedSet,
            selectorDefinitions,
            programBindings,
            liveModules,
          });
          continuation = continuationToQuotedRows(rebuilt.snapshot, edgeById);
          syncAcceptanceProgramBindingsConstantTable(
            input.layout,
            edges,
            continuation,
            input.families,
            selectorDefinitions,
            programBindings,
          );
          updatedAtMs = Date.now();
          metaDirty = true;
        } else {
          continuation = continuationToQuotedRows(snapshot, edgeById);
        }
      } else if (existsSync(join(input.layout.pricesDir, "current.bin"))) {
        continuation = loadContinuationSnapshotOffline(input.layout.pricesDir, edgeById);
      } else {
        throw new Error(`incomplete acceptance price table in ${input.layout.pricesDir}`);
      }

      if (metaDirty) {
        writeJsonAtomic(input.layout.priceMetaFile, {
          ...input.meta,
          updatedAtMs,
          familyDigests: Object.fromEntries(input.families.map((f) => [f.selector, f.semanticDigest])),
          familyDiscoveryHashes: Object.fromEntries(input.families.map((f) => [f.selector, f.discoveryHash])),
          familyPricingHashes: Object.fromEntries(input.families.map((f) => [f.selector, f.pricingHash])),
          pricingHashVersion: PRICING_HASH_SCHEMA_VERSION,
        } satisfies AcceptanceTableMeta);
      }

      const upstreamWitnesses = await loadUpstreamWitnessMap(input.layout.edgesDir);
      let rpcCtx: Awaited<ReturnType<typeof createRpcOnChainClassifier>> | undefined;
      if (input.rpcUrl && fundingAssets.length > 0) {
        rpcCtx = await withProgramBindingStore(programBindings, () =>
          createRpcOnChainClassifier({
            rpcUrl: input.rpcUrl!,
            source: continuation.source,
            referenceWethInput: continuation.referenceWethInput,
            entryTokens: continuation.entryTokens,
            executor: input.executor,
            transactionOrigin: input.transactionOrigin,
            allEdges: edges,
            quotedEdgeIds: new Set(continuation.quotedRows.keys()),
            upstreamWitnesses,
            runHistoricalBackrun: createHistoricalBackrunProbe(input.rpcUrl!, input.executor, input.transactionOrigin, witnessSourceStore),
            fundingAssets,
            fundingTableSha256,
            witnessSourceStore,
            progress: (m) => console.error(`[accept/funnel-stage] ${m}`),
          }),
        );
      }

      const allSelectorCensus = loadAllSelectorCensus(input.layout.allSelectorCensusFile);
      return {
        anchorBlock: input.meta.anchorBlock,
        anchorBlockHash: input.meta.anchorBlockHash,
        updatedAtMs,
        refreshedTables: false,
        reusedTables: true,
        edges,
        upstreamWitnesses,
        txCountsBySelector,
        allSelectorCensus,
        continuation,
        selectorDefinitions,
        programBindings,
        exclusionStore,
        witnessSourceStore,
        ...(rpcCtx ? { classifier: rpcCtx.classifier, destroy: () => rpcCtx!.destroy() } : {}),
      };
    });
  },

  async buildTables(input) {
    return withLiveSqlProducerModules(input.families, async (liveModules) => {
      const adaptedSelectorSet = new Set(input.families.map((f) => f.selector.toLowerCase()));
      const selectorDefinitions = loadAdaptedDefinitionsMap(input.families, liveModules.sqlSelectorModules);
      const programBindings = new SelectorProgramBindingStore({
        cacheFile: input.layout.programBindingsCacheFile,
        nativeRoot: input.layout.programBindingsDir,
        loadStaticFiles: true,
      });
      const exclusionStore = new QuotedEdgeExclusionStore({ cacheFile: input.layout.exclusionsCacheFile });
      const witnessSourceStore = new WitnessSourceStore(input.layout.witnessSourcesDir);

      if (input.seedExportDir) {
        copyAcceptanceSeedDir(input.seedExportDir, input.layout);
      } else {
        assert(input.rpcUrl, "refreshing 7200-block acceptance tables without --seed-export-dir requires --rpc-url or --rpc-file");
        const rawPriorDir = existsSync(join(input.layout.edgesDir, "upstream/manifest.json"))
          ? input.layout.edgesDir
          : DEFAULT_PRIOR_EXPORT_DIR;
        assert(
          existsSync(join(rawPriorDir, "upstream/manifest.json")),
          `missing prior 50d export baseline at ${rawPriorDir} (set MEV_ACCEPTANCE_PRIOR_EXPORT_DIR or pass --seed-export-dir)`,
        );
        const priorUpstreamManifest = JSON.parse(readFileSync(join(rawPriorDir, "upstream/manifest.json"), "utf8")) as {
          window?: { fromBlock?: number };
        };
        const parquetManifest = await readParquetStoreManifest(input.parquetStoreUri);
        const fromBlock = priorUpstreamManifest.window?.fromBlock ?? parquetManifest.window.fromBlock;
        const effectiveToBlock = Math.min(input.currentHead, parquetManifest.window.toBlock);
        const targetWindow = await resolveTraceWindowFromParquetStore({
          storeUri: input.parquetStoreUri,
          fromBlock,
          toBlock: effectiveToBlock,
          manifest: parquetManifest,
        });
        const stageDir = join(input.layout.root, "tables", `edges.staging.${process.pid}`);
        const priorCleanDir = join(input.layout.root, "tables", `prior.staging.${process.pid}`);
        rmSync(stageDir, { recursive: true, force: true });
        rmSync(priorCleanDir, { recursive: true, force: true });

        // Ensure Filter #1 (physical non-conversion exclusion) has classifiedExcludedTxCount for all adapted selectors.
        let effectivePriorDir = rawPriorDir;
        const priorCountsPath = join(rawPriorDir, "selector-tx-counts.json");
        let priorHasPhysicalExclusion = false;
        if (existsSync(priorCountsPath)) {
          const sampleCounts = JSON.parse(readFileSync(priorCountsPath, "utf8")) as Record<string, Record<string, unknown>>;
          const vals = Object.values(sampleCounts);
          priorHasPhysicalExclusion =
            vals.length > 0 &&
            vals.every((v) => v?.censusSchemaVersion === 2 && typeof v?.classifiedExcludedTxCount === "number");
        }
        if (!priorHasPhysicalExclusion) {
          mkdirSync(priorCleanDir, { recursive: true });
          symlinkSync(resolve(rawPriorDir, "upstream"), join(priorCleanDir, "upstream"));
          symlinkSync(
            existsSync(join(rawPriorDir, "runtime-input")) ? resolve(rawPriorDir, "runtime-input") : resolve(rawPriorDir),
            join(priorCleanDir, "runtime-input"),
          );
          if (existsSync(join(rawPriorDir, "all-selector-census.json"))) {
            symlinkSync(resolve(rawPriorDir, "all-selector-census.json"), join(priorCleanDir, "all-selector-census.json"));
          }
          effectivePriorDir = priorCleanDir;
        }

        const prevAllCensusEnv = process.env.MEV_ENABLE_ALL_SELECTOR_CENSUS;
        const prevStageCacheEnv = process.env.MEV_COLAB_STAGE_CACHE_DIR;
        if (prevAllCensusEnv === undefined) {
          process.env.MEV_ENABLE_ALL_SELECTOR_CENSUS = "1";
        }
        if (prevStageCacheEnv === undefined) {
          process.env.MEV_COLAB_STAGE_CACHE_DIR = join(input.layout.root, "colab-stage-cache");
        }
        try {
          await runIncrementalExport({
            priorExportDir: effectivePriorDir,
            outDir: stageDir,
            targetWindow,
            maxBytes: 1_500_000_000_000n,
            directStateOnly: false,
            parquetStoreUri: input.parquetStoreUri,
          });
          if (!existsSync(join(stageDir, "selector-tx-counts.json"))) {
            await runPhysicalParityParquetScan({
              outPath: join(stageDir, "selector-tx-counts.json"),
              storeUri: input.parquetStoreUri,
              window: targetWindow,
            });
          }
          copyAcceptanceSeedDir(stageDir, input.layout);
        } finally {
          if (prevAllCensusEnv === undefined) delete process.env.MEV_ENABLE_ALL_SELECTOR_CENSUS;
          else process.env.MEV_ENABLE_ALL_SELECTOR_CENSUS = prevAllCensusEnv;
          if (prevStageCacheEnv === undefined) delete process.env.MEV_COLAB_STAGE_CACHE_DIR;
          else process.env.MEV_COLAB_STAGE_CACHE_DIR = prevStageCacheEnv;
          rmSync(stageDir, { recursive: true, force: true });
          rmSync(priorCleanDir, { recursive: true, force: true });
        }
      }

      const sqlInputPath = join(input.layout.edgesDir, "sql-live-input.json");
      const sqlPin = sha256Hex(readFileSync(sqlInputPath));
      const loadedLive = await liveModules.loadLiveSqlTables(sqlInputPath, sqlPin);
      const manifest = loadedLive.manifest;
      const edges = loadedLive.edges.filter((e) => adaptedSelectorSet.has(e.selector.toLowerCase()));
      const fundingAssets = loadedLive.fundingAssets;
      const fundingTableSha256 = loadedLive.fundingTableSha256;
      const txCountsBySelector = loadTxCountsMap(join(input.layout.edgesDir, "selector-tx-counts.json"));
      const upstreamWitnesses = await loadUpstreamWitnessMap(input.layout.edgesDir);
      const edgeById = new Map(edges.map((e) => [e.candidateInstanceKey, e]));

      let continuation: OfflineContinuationSnapshot;
      if (input.seedContinuationDir) {
        continuation = loadContinuationSnapshotOffline(input.seedContinuationDir, edgeById);
        const targetCont = input.layout.pricesDir;
        mkdirSync(targetCont, { recursive: true });
        for (const name of ["current.bin"]) {
          if (existsSync(join(input.seedContinuationDir, name))) {
            copyFileSync(join(input.seedContinuationDir, name), join(targetCont, name));
          }
        }
        const seededSnapshot: EffectiveMidSnapshot = {
          source: continuation.source,
          maxInputPathHops: continuation.maxInputPathHops,
          referenceWethInput: continuation.referenceWethInput,
          entryTokens: [...continuation.entryTokens],
          complete: true,
          rows: new Map(
            [...continuation.quotedRows.entries()].map(([id, q]) => [
              id,
              {
                edgeId: id,
                instanceKey: id,
                tokenIn: q.tokenIn,
                tokenOut: q.tokenOut,
                amountIn: q.amountIn,
                amountOut: q.amountOut,
                amountSpent: q.amountSpent ?? q.amountIn,
                effectiveMid: Number(q.amountOut) / Number(q.amountIn),
                status: "quoted" as const,
                pricingMethod: "startup-simulation" as const,
                quotedAt: continuation.source,
                ...(q.variantId
                  ? {
                      executionVerification: {
                        kind: "startup-simulation" as const,
                        variantId: q.variantId,
                        targetBlock: continuation.source.number,
                        scriptHash: "0x" + "00".repeat(32),
                        receiptHash: "0x" + "00".repeat(32),
                      },
                    }
                  : {}),
              },
            ]),
          ),
        } as unknown as EffectiveMidSnapshot;
        writeChecksummedV8(input.layout.effectiveSnapshotFile, seededSnapshot);
      } else {
        assert(input.rpcUrl, "cold price table build without --seed-continuation-dir requires --rpc-url or --rpc-file");
        const priceAnchorBlock = Math.max(manifest.toBlock, input.currentHead);
        const provider = new JsonRpcProvider(input.rpcUrl);
        const block = await provider.getBlock(priceAnchorBlock);
        provider.destroy();
        assert(block?.hash, `failed to fetch anchor block header ${priceAnchorBlock}`);
        const source: CanonicalSource = {
          number: priceAnchorBlock,
          hash: block.hash.toLowerCase(),
          generation: priceAnchorBlock,
        };
        console.error(
          `[accept/prices] Building cold isolated price table at live head ${priceAnchorBlock} (${edges.length} edges across ${input.families.length} families)...`,
        );
        const built = await buildLivePricesUsingModules({
          layout: input.layout,
          edges,
          fundingAssets,
          fundingTableSha256,
          swapTableSha256: manifest.edgeSha256,
          source,
          rpcUrl: input.rpcUrl,
          executor: input.executor,
          transactionOrigin: input.transactionOrigin,
          selectorDefinitions,
          programBindings,
          liveModules,
        });
        continuation = continuationToQuotedRows(built.snapshot, edgeById);
      }

      syncAcceptanceProgramBindingsConstantTable(
        input.layout,
        edges,
        continuation,
        input.families,
        selectorDefinitions,
        programBindings,
      );

      const updatedAtMs = Date.now();
      const familyDigests = Object.fromEntries(input.families.map((f) => [f.selector, f.semanticDigest]));
      const familyDiscoveryHashes = Object.fromEntries(input.families.map((f) => [f.selector, f.discoveryHash]));
      const familyPricingHashes = Object.fromEntries(input.families.map((f) => [f.selector, f.pricingHash]));
      writeJsonAtomic(input.layout.priceMetaFile, {
        schemaVersion: 1,
        anchorBlock: continuation.source.number,
        anchorBlockHash: continuation.source.hash,
        updatedAtMs,
        familyDigests,
        familyDiscoveryHashes,
        familyPricingHashes,
        pricingHashVersion: PRICING_HASH_SCHEMA_VERSION,
      } satisfies AcceptanceTableMeta);

      let rpcCtx: Awaited<ReturnType<typeof createRpcOnChainClassifier>> | undefined;
      if (input.rpcUrl && fundingAssets.length > 0) {
        rpcCtx = await withProgramBindingStore(programBindings, () =>
          createRpcOnChainClassifier({
            rpcUrl: input.rpcUrl!,
            source: continuation.source,
            referenceWethInput: continuation.referenceWethInput,
            entryTokens: continuation.entryTokens,
            executor: input.executor,
            transactionOrigin: input.transactionOrigin,
            allEdges: edges,
            quotedEdgeIds: new Set(continuation.quotedRows.keys()),
            upstreamWitnesses,
            runHistoricalBackrun: createHistoricalBackrunProbe(input.rpcUrl!, input.executor, input.transactionOrigin, witnessSourceStore),
            fundingAssets,
            fundingTableSha256,
            witnessSourceStore,
            progress: (m) => console.error(`[accept/funnel-stage] ${m}`),
          }),
        );
      }

      const allSelectorCensus = loadAllSelectorCensus(input.layout.allSelectorCensusFile);
      return {
        anchorBlock: continuation.source.number,
        anchorBlockHash: continuation.source.hash,
        updatedAtMs,
        refreshedTables: true,
        reusedTables: false,
        edges,
        upstreamWitnesses,
        txCountsBySelector,
        allSelectorCensus,
        continuation,
        selectorDefinitions,
        programBindings,
        exclusionStore,
        witnessSourceStore,
        ...(rpcCtx ? { classifier: rpcCtx.classifier, destroy: () => rpcCtx!.destroy() } : {}),
      };
    });
  },
};

export async function ensureIsolatedAcceptanceTables(input: {
  readonly layout: AcceptanceLayout;
  readonly families: readonly AdaptedSelectorFamilyInfo[];
  readonly currentHead: number;
  readonly forceRefreshTables?: boolean;
  readonly seedExportDir?: string;
  readonly seedContinuationDir?: string;
  readonly rpcUrl?: string;
  readonly parquetStoreUri?: string;
  readonly executor?: string;
  readonly transactionOrigin?: string;
  readonly tableProvider?: AcceptanceTableProvider;
}): Promise<AcceptanceTableBundle> {
  const provider = input.tableProvider ?? defaultAcceptanceTableProvider;
  const executor = input.executor ?? DEFAULT_SEARCHER_EXECUTOR;
  const transactionOrigin = input.transactionOrigin ?? DEFAULT_SEARCHER_OWNER;
  const parquetStoreUri = input.parquetStoreUri ?? DEFAULT_PARQUET_STORE_URI;
  const meta = readJsonSafe<AcceptanceTableMeta>(input.layout.priceMetaFile);

  const hasExisting =
    meta !== null &&
    meta.schemaVersion === 1 &&
    existsSync(join(input.layout.edgesDir, "sql-live-input.json")) &&
    existsSync(join(input.layout.edgesDir, "selector-tx-counts.json")) &&
    (existsSync(input.layout.effectiveSnapshotFile) || existsSync(join(input.layout.pricesDir, "current.bin")));

  const within7200 =
    meta !== null &&
    input.currentHead >= meta.anchorBlock &&
    input.currentHead - meta.anchorBlock <= ACCEPTANCE_REFRESH_INTERVAL_BLOCKS;

  if (!input.forceRefreshTables && !input.seedExportDir && hasExisting && within7200 && provider.loadExistingTables) {
    const discoveryChangedSelectors = input.families
      .filter((f) =>
        meta!.familyDiscoveryHashes
          ? meta!.familyDiscoveryHashes[f.selector] !== f.discoveryHash
          : meta!.familyDigests?.[f.selector] !== f.semanticDigest,
      )
      .map((f) => f.selector);
    const pricingChangedSelectors = input.families
      .filter((f) => {
        const priceSame =
          meta!.pricingHashVersion === PRICING_HASH_SCHEMA_VERSION && meta!.familyPricingHashes
            ? meta!.familyPricingHashes[f.selector] === f.pricingHash
            : meta!.familyPricingHashes?.[f.selector] === f.pricingHash ||
              meta!.familyDigests?.[f.selector] === f.semanticDigest;
        return !priceSame;
      })
      .map((f) => f.selector);
    return provider.loadExistingTables({
      layout: input.layout,
      meta: meta!,
      currentHead: input.currentHead,
      families: input.families,
      changedSelectors: pricingChangedSelectors,
      discoveryChangedSelectors,
      pricingChangedSelectors,
      parquetStoreUri,
      rpcUrl: input.rpcUrl,
      executor,
      transactionOrigin,
    });
  }

  return provider.buildTables({
    layout: input.layout,
    currentHead: input.currentHead,
    families: input.families,
    seedExportDir: input.seedExportDir,
    seedContinuationDir: input.seedContinuationDir,
    rpcUrl: input.rpcUrl,
    parquetStoreUri,
    executor,
    transactionOrigin,
  });
}

function programDeclaresVariableRateDebit(program: Record<string, any>): boolean {
  const raw = JSON.stringify(program);
  return raw.includes("debitMaximum");
}

function extractAmountsFromReceiptLogs(
  logs: ReadonlyArray<{ readonly address: string; readonly topics: readonly string[]; readonly data: string }>,
  edge: Pick<SqlPriceEdge, "tokenIn" | "tokenOut" | "poolAddress">,
): { readonly amountIn: bigint; readonly amountOut: bigint } | null {
  const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const tIn = edge.tokenIn.toLowerCase();
  const tOut = edge.tokenOut.toLowerCase();
  const pool = edge.poolAddress.toLowerCase();
  let amountIn = 0n;
  let amountOut = 0n;
  for (const log of logs) {
    if (log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC || log.topics.length < 3 || !/^0x[0-9a-fA-F]{64}$/.test(log.data)) {
      continue;
    }
    const emitter = log.address.toLowerCase();
    const from = `0x${log.topics[1]!.slice(-40)}`.toLowerCase();
    const to = `0x${log.topics[2]!.slice(-40)}`.toLowerCase();
    const val = BigInt(log.data);
    if (emitter === tIn && to === pool && val > 0n) amountIn += val;
    if (emitter === tOut && from === pool && val > 0n) amountOut += val;
  }
  if (amountIn > 0n && amountOut > 0n) return { amountIn, amountOut };
  return null;
}

async function resolveAnvilEdgeSourceIdentity(
  definition: SelectorNativeExecutionDefinition,
  edge: SqlPriceEdge,
  source: CanonicalSource,
  provider: JsonRpcProvider,
): Promise<SelectorSourceIdentity | undefined> {
  const coords = {
    chainId: 1 as const,
    selector: edge.selector.toLowerCase(),
    poolAddress: edge.poolAddress.toLowerCase(),
    ...(edge.poolId === null ? {} : { poolId: edge.poolId }),
    ...(edge.poolNamespace === null ? {} : { poolNamespace: edge.poolNamespace }),
    tokenIn: edge.tokenIn.toLowerCase(),
    ...(edge.tokenInId === null ? {} : { tokenInId: edge.tokenInId }),
    tokenOut: edge.tokenOut.toLowerCase(),
    ...(edge.tokenOutId === null ? {} : { tokenOutId: edge.tokenOutId }),
    ...(edge.hookData ? { hookData: edge.hookData } : {}),
  };
  if (definition.programs.some((p) => p.type === "independentIdentity")) {
    const rpcId = await readSelectorSourceIdentity({
      definition,
      edge: coords,
      source,
      readRequests: async (requests) =>
        Promise.all(
          requests.map(async (r) => {
            assert(
              r.kind === "eth-call" || r.kind === "get-storage" || r.kind === "get-code",
              `unsupported identity request kind ${r.kind}`,
            );
            try {
              const raw =
                r.kind === "eth-call"
                  ? await provider.call({ to: r.to, data: r.data, blockTag: "latest" })
                  : r.kind === "get-storage"
                    ? await provider.getStorage(r.address, r.slot, "latest")
                    : await provider.getCode(r.address, "latest");
              return {
                id: r.id,
                ok: true as const,
                source,
                completion: "returned" as const,
                data: raw.toLowerCase(),
                provenance: { kind: "anvil-fork-rpc" as const, fingerprint: source.hash },
              };
            } catch {
              if (r.kind !== "eth-call") {
                throw new Error(`identity ${r.kind} read failed on Anvil`);
              }
              return {
                id: r.id,
                ok: true as const,
                source,
                completion: "reverted-as-declared" as const,
                data: "0x",
                provenance: { kind: "anvil-fork-rpc" as const, fingerprint: source.hash },
              };
            }
          }),
        ),
    });
    if (rpcId.matches[0]) return rpcId.matches[0];
  }
  const direct = issueDirectSelectorSourceIdentity({ definition, edge: coords, source });
  return direct.matches[0];
}

export function isRpcRateLimitError(errOrMsg: unknown): boolean {
  const text =
    errOrMsg instanceof Error
      ? `${errOrMsg.message}\n${String((errOrMsg as unknown as { info?: unknown }).info ? JSON.stringify((errOrMsg as unknown as { info?: unknown }).info) : "")}`
      : typeof errOrMsg === "string"
        ? errOrMsg
        : errOrMsg != null
          ? String(errOrMsg)
          : "";
  return /\b429\b|too many requests|rate[- ]?limit|compute units per second|exceeded.*capacity|throttl|final simulation transport failed|econnreset|etimedout|socket hang up|fetch failed|\b50[234]\b/i.test(text);
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface AdaptiveReplayLimiterOptions {
  readonly maxConcurrency?: number;
  readonly initialConcurrency?: number;
  readonly minConcurrency?: number;
  readonly baseBackoffMs?: number;
  readonly maxRateLimitRetries?: number;
  readonly cleanWindowForIncrease?: number;
  readonly onThrottle?: (info: {
    readonly prevConcurrency: number;
    readonly nextConcurrency: number;
    readonly backoffMs: number;
    readonly attempt: number;
  }) => void;
}

/**
 * AIMD (Additive-Increase / Multiplicative-Decrease) concurrency controller for Gate 3
 * Anvil + BotVM witness replays. Automatically halves concurrency and backs off on HTTP 429
 * / RPC rate-limit signals, then steps back up after consecutive clean completions.
 */
export class AdaptiveReplayLimiter {
  private readonly maxConcurrency: number;
  private readonly minConcurrency: number;
  private readonly baseBackoffMs: number;
  private readonly maxRetries: number;
  private readonly cleanWindowForIncrease: number;
  private readonly onThrottle?: AdaptiveReplayLimiterOptions["onThrottle"];

  private limit: number;
  private active = 0;
  private cleanStreak = 0;
  private cooldownUntilMs = 0;
  private throttleEvents = 0;
  private peakActive = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(options: AdaptiveReplayLimiterOptions = {}) {
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? 4);
    this.minConcurrency = Math.max(1, Math.min(this.maxConcurrency, options.minConcurrency ?? 1));
    this.limit = Math.max(
      this.minConcurrency,
      Math.min(this.maxConcurrency, options.initialConcurrency ?? Math.min(3, this.maxConcurrency)),
    );
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 1500);
    this.maxRetries = Math.max(0, options.maxRateLimitRetries ?? 4);
    this.cleanWindowForIncrease = Math.max(1, options.cleanWindowForIncrease ?? 6);
    this.onThrottle = options.onThrottle;
  }

  get currentLimit(): number {
    return this.limit;
  }

  get stats(): {
    readonly currentLimit: number;
    readonly throttleEvents: number;
    readonly peakActive: number;
  } {
    return {
      currentLimit: this.limit,
      throttleEvents: this.throttleEvents,
      peakActive: this.peakActive,
    };
  }

  private pumpQueue(): void {
    while (this.active < this.limit && this.waiters.length > 0) {
      const wake = this.waiters.shift()!;
      this.active += 1;
      if (this.active > this.peakActive) this.peakActive = this.active;
      wake();
    }
  }

  private async acquire(): Promise<void> {
    if (this.active < this.limit && this.waiters.length === 0) {
      this.active += 1;
      if (this.active > this.peakActive) this.peakActive = this.active;
    } else {
      await new Promise<void>((resolveSlot) => {
        this.waiters.push(resolveSlot);
      });
    }
    const waitCooldown = this.cooldownUntilMs - Date.now();
    if (waitCooldown > 0) {
      await sleepMs(waitCooldown);
    }
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    this.pumpQueue();
  }

  private recordRateLimit(attempt: number): number {
    const prev = this.limit;
    this.limit = Math.max(this.minConcurrency, Math.floor(this.limit / 2));
    this.cleanStreak = 0;
    this.throttleEvents += 1;
    const backoffMs = this.baseBackoffMs * 2 ** attempt;
    this.cooldownUntilMs = Math.max(this.cooldownUntilMs, Date.now() + backoffMs);
    this.onThrottle?.({
      prevConcurrency: prev,
      nextConcurrency: this.limit,
      backoffMs,
      attempt: attempt + 1,
    });
    return backoffMs;
  }

  private recordSuccess(): void {
    this.cleanStreak += 1;
    if (this.cleanStreak >= this.cleanWindowForIncrease && this.limit < this.maxConcurrency) {
      this.limit += 1;
      this.cleanStreak = 0;
      this.pumpQueue();
    }
  }

  async run<T>(
    task: () => Promise<T>,
    isResultRateLimited?: (result: T) => boolean,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      await this.acquire();
      let rateLimited = false;
      let backoffMs = 0;
      let result!: T;
      let thrownErr: unknown;
      let hasThrown = false;
      try {
        result = await task();
        if (isResultRateLimited?.(result) && attempt < this.maxRetries) {
          rateLimited = true;
          backoffMs = this.recordRateLimit(attempt);
        } else {
          this.recordSuccess();
        }
      } catch (err) {
        if (isRpcRateLimitError(err) && attempt < this.maxRetries) {
          rateLimited = true;
          backoffMs = this.recordRateLimit(attempt);
        } else {
          hasThrown = true;
          thrownErr = err;
        }
      } finally {
        this.release();
      }
      if (hasThrown) throw thrownErr;
      if (!rateLimited) return result;
      attempt += 1;
      await sleepMs(backoffMs);
    }
  }
}

/**
 * Default real Anvil Gate 3 replayer:
 *   1) Runs BlockScan pre-state reproduction (5A) FIRST; if 5A passes, immediately returns PASS!
 *   2) Only if 5A fails, falls back to same-block post-victim Backrun (5B); passes if either succeeds.
 */
let nextAnvilPortSeq = 0;
async function allocateUniqueAnvilPort(): Promise<number> {
  const base = 19000 + ((process.pid % 250) * 80);
  for (let attempt = 0; attempt < 64; attempt++) {
    const candidate = base + (nextAnvilPortSeq++ % 4000);
    const ok = await new Promise<boolean>((resolvePort) => {
      const srv = createNetServer();
      srv.once("error", () => resolvePort(false));
      srv.listen(candidate, "127.0.0.1", () => {
        srv.close(() => resolvePort(true));
      });
    });
    if (ok) return candidate;
  }
  throw new Error("failed to allocate free local TCP port for Anvil");
}

export const defaultAnvilPrefixReplayer: PrefixReplayerFn = async (input) => {
  const rpcUrl = input.rpcUrl;
  const txHash =
    input.witnessExample?.txHash ??
    (input.edge.executionParamEvidence && "txHash" in input.edge.executionParamEvidence
      ? input.edge.executionParamEvidence.txHash
      : null);
  if (!rpcUrl || !txHash) {
    return {
      passed: false,
      witnessTxHash: txHash,
      preStateExactMatch: false,
      postVictimBackrunOk: false,
      failureReason: !rpcUrl ? "prefix replay requires --rpc-url" : "edge lacks witness txHash",
    };
  }

  const anvilPort = await allocateUniqueAnvilPort();
  const rpc = new JsonRpcProvider(rpcUrl);
  const state = new AnvilStateBackend(rpcUrl, `http://127.0.0.1:${anvilPort}`, anvilPort);
  try {
    const botCode = loadBotVmRuntimeCode(input.transactionOrigin);
    const anvilUrl = `http://127.0.0.1:${anvilPort}`;
    const isCreditFamily = input.family.domain === "credit";
    const fundingCache = createNodeFundingCache();
    let cachedAmounts: { readonly amountIn: bigint; readonly amountOut: bigint } | null = null;

    const compileCreditProgramAtAnvil = async (
      anvilSource: CanonicalSource,
      targetEdge: SqlPriceEdge,
      collateralAmount: bigint,
    ): Promise<{ readonly program: string; readonly expectedOut: bigint } | { readonly error: string }> => {
      try {
        const familyId = selectorNativeFamilyId(input.definition);
        const strictFamily = PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG.forStrictFamily(familyId);
        const candidate = selectorNativeStateCandidate(
          input.definition,
          {
            chainId: 1,
            target: targetEdge.poolAddress,
            ...(targetEdge.poolId
              ? {
                  poolId: targetEdge.poolId,
                  ...(targetEdge.poolNamespace ? { poolNamespace: targetEdge.poolNamespace } : {}),
                }
              : {}),
            tokenIn: targetEdge.tokenIn,
            tokenOut: targetEdge.tokenOut,
          },
          input.programEntry.programKey,
        );
        if (!candidate) return { error: "selectorNativeStateCandidate returned null" };
        const [rev] = await (strictFamily.plugin.discovery.reverseBinding as any).reverseBinding({
          nominations: [{ address: targetEdge.poolAddress, opaque: candidate }],
          source: anvilSource,
          provider: {
            getCode: (addr: string) => state.provider.getCode(addr, "latest"),
          },
        });
        if (rev?.status !== "verified") {
          return { error: `reverseBinding ${String(rev?.reason ?? "unverified")}` };
        }
        const matches = PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG
          .matches(rev.observation)
          .filter((row) => row.familyId === familyId)
          .map((row) => ({ matchedPatternId: row.patternId, observation: rev.observation }));
        if (matches.length !== 1) return { error: `expected 1 pattern match, got ${matches.length}` };
        const anvilCtrl = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 45_000 };
        const anvilSim = createNodeStrictSourceSimulation({
          identity: { source: anvilSource, chainId: 1, rpcUrl: anvilUrl },
          control: anvilCtrl,
          executionGasLimit: 0x1000000,
          timeoutMs: 30_000,
          executor: input.executor,
          executorRuntimeCode: botCode,
          allowExecutorCodeOverride: true,
          simulationMethod: "debug_traceCall",
          tracePolicy: "allow",
          fundingCache,
          onFatal() {},
        });
        try {
          const runtime = createStrictCentralAdapterRuntime({
            executor: input.executor,
            transactionOrigin: input.transactionOrigin,
            generationFence: { assertCurrent() {} },
            simulator: anvilSim.transport,
            provider: {
              getCode: (addr) => state.provider.getCode(addr, "latest"),
              getStorage: (addr, slot) => state.provider.getStorage(addr, slot, "latest"),
              call: (tx) => state.provider.call({ to: tx.to, data: tx.data, blockTag: "latest" }),
            },
          });
          const batch = await executeAdapterFamilyLifecycleBatch({
            family: asPricedFamily(strictFamily),
            source: anvilSource,
            generation: anvilSource.generation,
            runtime,
            matches,
            publisher: { publish() {} },
            control: anvilCtrl,
          });
          const instance = batch.publication?.instances?.[0];
          if (!instance) {
            return { error: `credit lifecycle unpublished: ${JSON.stringify(batch.outcomes)}` };
          }
          const prepared = prepareCreditFamilyRoutes({
            family: strictFamily,
            instance,
            source: anvilSource,
            generation: anvilSource.generation,
          });
          const route = prepared.routes[0];
          if (!route) return { error: "credit route missing" };
          const risk = await executeCreditRiskQuote({
            family: strictFamily,
            route,
            collateralAmount,
            debtBps: CREDIT_FIXED_DEBT_BPS_VALUE,
            executor: input.executor,
            runtimeEvidence: [],
            source: anvilSource,
            generation: anvilSource.generation,
            runtime,
            control: anvilCtrl,
          });
          if (risk.status !== "resolved") {
            return { error: `credit risk quote ${"reasonCode" in risk ? risk.reasonCode : risk.status}` };
          }
          const handle = issueCreditExecutionHandle({
            family: strictFamily,
            route,
            risk,
            minAmountOut: risk.amountOut,
            executor: input.executor,
            runtimeEvidence: [],
            source: anvilSource,
            generation: anvilSource.generation,
          });
          const frag = buildCreditExecutionFragment({
            family: strictFamily,
            actionOwnership: PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG,
            handle,
          });
          if (frag.status !== "resolved") return { error: "credit fragment build failed" };
          const programHex = String(frag.fragment.nodes[0]!.params.runtimeAmountProgram);
          return { program: programHex, expectedOut: risk.amountOut };
        } finally {
          await anvilSim.closeAndDrain().catch(() => {});
        }
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    };

    return await prepareAndRunAnvilWitnessSession<PrefixReplayWitnessResult>({
      txHash,
      sourceStore: input.sourceStore,
      state,
      fetchTx: (h) => rpc.getTransaction(h),
      fetchReceipt: (h) => rpc.getTransactionReceipt(h),
      fetchBlockByNumber: (n) => rpc.send("eth_getBlockByNumber", ["0x" + n.toString(16), false]),
      isRateLimitError: isRpcRateLimitError,
      onMissingWitness: (reason) => ({
        passed: false,
        witnessTxHash: txHash,
        preStateExactMatch: false,
        postVictimBackrunOk: false,
        failureReason: reason,
      }),
      evaluate5A: async ({ headSource: preSource, receipt, fundingSend }) => {
        const rawIn = input.witnessExample?.amountPayerInRaw;
        const rawOut = input.witnessExample?.amountReceivedOutRaw ?? input.witnessExample?.amountPoolOutRaw;
        cachedAmounts =
          rawIn && rawOut && BigInt(rawIn) > 0n && BigInt(rawOut) > 0n
            ? { amountIn: BigInt(rawIn), amountOut: BigInt(rawOut) }
            : extractAmountsFromReceiptLogs(receipt.logs, input.edge);
        if (!cachedAmounts) {
          return { shortCircuit: false, detail: `could not extract witness amountIn/amountOut for ${txHash}` };
        }

        let forwardProgramHex: string | null = null;
        let expectedOut5A = cachedAmounts.amountOut;
        if (isCreditFamily) {
          const credit5A = await compileCreditProgramAtAnvil(preSource, input.edge, cachedAmounts.amountIn);
          if ("error" in credit5A) {
            return { shortCircuit: false, detail: `credit 5A compilation failed: ${credit5A.error}` };
          }
          forwardProgramHex = credit5A.program;
          expectedOut5A = credit5A.expectedOut;
        } else {
          const preIdentity = await resolveAnvilEdgeSourceIdentity(input.definition, input.edge, preSource, state.provider);
          const trialForward = compileSqlTrialLegs({
            definition: input.definition,
            edge: input.edge,
            source: preSource,
            executor: input.executor,
            transactionOrigin: input.transactionOrigin,
            programKey: input.programEntry.programKey,
            sourceIdentity: preIdentity,
            ignoreBindingCache: true,
          });
          const forwardLeg = trialForward.legs[0]?.leg;
          if (!forwardLeg) {
            return {
              shortCircuit: false,
              detail: `compileSqlTrialLegs produced no leg for programKey ${input.programEntry.programKey}: ${trialForward.issues.join("; ")}`,
            };
          }
          forwardProgramHex = forwardLeg.program;
        }

        const tokenInLower = input.edge.tokenIn.toLowerCase();
        const tokenOutLower = input.edge.tokenOut.toLowerCase();
        const isNativeIn = tokenInLower === "0x0000000000000000000000000000000000000000";
        const isNativeOut = tokenOutLower === "0x0000000000000000000000000000000000000000";
        const flowHash5A = keccak256(toUtf8Bytes(`acceptance-5a:${txHash}:${input.programEntry.programKey}`));
        const prog5A = new RuntimeAmountProgram()
          .run(withRuntimeHopContext(0, flowHash5A, forwardProgramHex), 0, 1);
        const script5A = runtimeProgramScript(prog5A.bytes(), cachedAmounts.amountIn);
        const call5A = buildExecuteCalldata(script5A);
        const fundingOverrides5A = isNativeIn
          ? {}
          : (
              await new NodeInputFunding(
                fundingSend,
                { blockHash: preSource.hash, requireCanonical: true },
                fundingCache,
              ).prepare([{ token: tokenInLower, to: input.executor, amount: cachedAmounts.amountIn.toString() }])
            ).overrides;

        const outBalanceTarget = isNativeOut ? MULTICALL3_ADDRESS : tokenOutLower;
        const outBalanceData = isNativeOut
          ? MULTICALL3_IFACE.encodeFunctionData("getEthBalance", [input.executor])
          : ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [input.executor]);

        const sim5A = await state.provider.send("eth_simulateV1", [
          {
            blockStateCalls: [
              {
                stateOverrides: {
                  ...fundingOverrides5A,
                  [input.transactionOrigin]: { balance: toBeHex(10_000n * 10n ** 18n) },
                  [input.executor]: {
                    balance: isNativeIn ? toBeHex(cachedAmounts.amountIn) : "0x0",
                    code: botCode.code,
                  },
                },
                calls: [
                  { from: input.transactionOrigin, to: outBalanceTarget, data: outBalanceData },
                  { from: input.transactionOrigin, to: input.executor, data: call5A },
                  { from: input.transactionOrigin, to: outBalanceTarget, data: outBalanceData },
                ],
              },
            ],
            validation: false,
          },
          "latest",
        ]) as Array<{ calls?: Array<{ status: string; returnData: string }> }>;

        const sim5ACalls = sim5A[0]?.calls ?? [];
        if (sim5ACalls[1]?.status !== "0x1" || sim5ACalls[0]?.status !== "0x1" || sim5ACalls[2]?.status !== "0x1") {
          return { shortCircuit: false, detail: `5A pre-state BotVM execution reverted for witness ${txHash}` };
        }
        const simulatedOut5A = BigInt(sim5ACalls[2]!.returnData) - BigInt(sim5ACalls[0]!.returnData);
        const variableRateTolerance =
          isCreditFamily || programDeclaresVariableRateDebit(input.programEntry.program as unknown as Record<string, any>)
            ? 2n
            : 0n;
        const diff5A = simulatedOut5A > expectedOut5A
          ? simulatedOut5A - expectedOut5A
          : expectedOut5A - simulatedOut5A;
        if (simulatedOut5A > 0n && diff5A <= variableRateTolerance) {
          return {
            shortCircuit: true,
            result: {
              passed: true,
              witnessTxHash: txHash,
              preStateExactMatch: true,
              postVictimBackrunOk: false,
            },
          };
        }
        return {
          shortCircuit: false,
          detail: `5A exact amountOut mismatch: BotVM=${simulatedOut5A} vs expected=${expectedOut5A} (tolerance=${variableRateTolerance})`,
        };
      },
      evaluate5B: async ({ headSource: postSource, fundingSend, prior5ADetail }) => {
        const failure5A = prior5ADetail ?? "5A skipped";
        type BackrunCandidateAttempt = {
          readonly edge: SqlPriceEdge;
          readonly isReverse: boolean;
          readonly programKey: string;
          readonly leg: NonNullable<ReturnType<typeof compileSqlTrialLegs>["legs"][number]>["leg"];
        };
        const attempts5B: BackrunCandidateAttempt[] = [];
        const compileIssues5B: string[] = [];

        const creditIn5B =
          input.edge.tokenIn.toLowerCase() === WETH_ADDRESS
            ? input.continuation.referenceWethInput
            : cachedAmounts
              ? cachedAmounts.amountIn
              : (input.continuation.quotedRows.get(input.edge.candidateInstanceKey)?.amountIn ?? 10n ** 18n);
        if (isCreditFamily) {
          const credit5B = await compileCreditProgramAtAnvil(postSource, input.edge, creditIn5B);
          if ("error" in credit5B) {
            compileIssues5B.push(credit5B.error);
          } else {
            attempts5B.push({
              edge: input.edge,
              isReverse: false,
              programKey: input.programEntry.programKey,
              leg: {
                tokenIn: input.edge.tokenIn,
                tokenOut: input.edge.tokenOut,
                program: credit5B.program,
              } as any,
            });
          }
        } else {
          if (input.reverseEdge) {
            const revIdentity = await resolveAnvilEdgeSourceIdentity(input.definition, input.reverseEdge, postSource, state.provider);
            const trialRev = compileSqlTrialLegs({
              definition: input.definition,
              edge: input.reverseEdge,
              source: postSource,
              executor: input.executor,
              transactionOrigin: input.transactionOrigin,
              programKey: input.programEntry.programKey,
              sourceIdentity: revIdentity,
              ignoreBindingCache: true,
            });
            if (trialRev.issues.length > 0) compileIssues5B.push(...trialRev.issues);
            for (const entry of trialRev.legs) {
              if (entry.programKey !== input.programEntry.programKey) continue;
              attempts5B.push({
                edge: input.reverseEdge,
                isReverse: true,
                programKey: entry.programKey,
                leg: entry.leg,
              });
            }
          }

          const fwdIdentity5B = await resolveAnvilEdgeSourceIdentity(input.definition, input.edge, postSource, state.provider);
          const trialFwd5B = compileSqlTrialLegs({
            definition: input.definition,
            edge: input.edge,
            source: postSource,
            executor: input.executor,
            transactionOrigin: input.transactionOrigin,
            programKey: input.programEntry.programKey,
            sourceIdentity: fwdIdentity5B,
            ignoreBindingCache: true,
          });
          if (trialFwd5B.issues.length > 0) compileIssues5B.push(...trialFwd5B.issues);
          for (const entry of trialFwd5B.legs) {
            attempts5B.push({
              edge: input.edge,
              isReverse: false,
              programKey: entry.programKey,
              leg: entry.leg,
            });
          }
        }

        if (attempts5B.length === 0) {
          const refEdge = input.reverseEdge ?? input.edge;
          return {
            passed: false,
            witnessTxHash: txHash,
            preStateExactMatch: false,
            postVictimBackrunOk: false,
            failureReason: `BlockScan(5A): ${failure5A}; Backrun(5B): trial compilation failed for ${refEdge.candidateInstanceKey}: ${compileIssues5B.join("; ")}`,
          };
        }

        let lastBackrunError = "no candidate succeeded";
        for (const attempt of attempts5B) {
          const backrunEdge = attempt.edge;
          const backrunTokenIn = backrunEdge.tokenIn.toLowerCase();
          const backrunTokenOut = backrunEdge.tokenOut.toLowerCase();
          const isBackrunNativeIn = backrunTokenIn === "0x0000000000000000000000000000000000000000";
          const isBackrunNativeOut = backrunTokenOut === "0x0000000000000000000000000000000000000000";
          const fallbackQuotedIn = input.continuation.quotedRows.get(backrunEdge.candidateInstanceKey)?.amountIn ?? 10n ** 18n;
          const backrunAmountIn = isCreditFamily
            ? creditIn5B
            : backrunTokenIn === WETH_ADDRESS
              ? input.continuation.referenceWethInput
              : attempt.isReverse && cachedAmounts
                ? cachedAmounts.amountOut
                : cachedAmounts
                  ? cachedAmounts.amountIn
                  : fallbackQuotedIn;

          const flowHash5B = keccak256(toUtf8Bytes(`acceptance-5b:${txHash}:${attempt.programKey}:${backrunEdge.candidateInstanceKey}`));
          const prog5B = new RuntimeAmountProgram()
            .run(withRuntimeHopContext(0, flowHash5B, attempt.leg.program), 0, 1);
          const script5B = runtimeProgramScript(prog5B.bytes(), backrunAmountIn);
          const call5B = buildExecuteCalldata(script5B);
          let postFund: Record<string, unknown> | null = {};
          if (!isBackrunNativeIn) {
            try {
              postFund = (
                await new NodeInputFunding(
                  fundingSend,
                  { blockHash: postSource.hash, requireCanonical: true },
                  fundingCache,
                ).prepare([{ token: backrunTokenIn, to: input.executor, amount: backrunAmountIn.toString() }])
              ).overrides;
            } catch {
              postFund = null;
            }
          }

          if (postFund === null) {
            const venuesDir = dirname(input.family.familyDir);
            const upstreamCandidates = input.allEdges.filter(
              (e) =>
                e.tokenOut.toLowerCase() === backrunTokenIn &&
                e.selector.toLowerCase() !== backrunEdge.selector.toLowerCase() &&
                input.continuation.quotedRows.has(e.candidateInstanceKey),
            );
            for (const supEdge of upstreamCandidates) {
              const supSel = supEdge.selector.toLowerCase();
              const supFamDir = join(venuesDir, `selector-${supSel.slice(2)}-family`);
              if (!existsSync(join(supFamDir, `selector-${supSel.slice(2)}.json`))) continue;
              const supDef = loadFamilyDefinitionFromDisk({
                selector: supSel,
                familyDir: supFamDir,
                enabled: true,
                defaultEnabled: true,
                envKey: null,
                semanticDigest: "",
                discoveryHash: "",
                pricingHash: "",
                programIds: [],
                programFiles: [],
              });
              const supIdentity = await resolveAnvilEdgeSourceIdentity(supDef, supEdge, postSource, state.provider).catch(() => null);
              if (!supIdentity) continue;
              const supTrial = compileSqlTrialLegs({
                definition: supDef,
                edge: supEdge,
                source: postSource,
                executor: input.executor,
                transactionOrigin: input.transactionOrigin,
                sourceIdentity: supIdentity,
                ignoreBindingCache: true,
              });
              const supLeg = supTrial.legs[0]?.leg;
              if (!supLeg) continue;
              const supTokIn = supEdge.tokenIn.toLowerCase();
              const supIsNat = supTokIn === "0x0000000000000000000000000000000000000000";
              const supAmtIn = input.continuation.quotedRows.get(supEdge.candidateInstanceKey)?.amountIn ?? backrunAmountIn;
              let supFund: Record<string, unknown> = {};
              if (!supIsNat) {
                try {
                  supFund = (
                    await new NodeInputFunding(
                      fundingSend,
                      { blockHash: postSource.hash, requireCanonical: true },
                      fundingCache,
                    ).prepare([{ token: supTokIn, to: input.executor, amount: supAmtIn.toString() }])
                  ).overrides;
                } catch {
                  continue;
                }
              }
              try {
                const fhSup = keccak256(toUtf8Bytes(`acceptance-5b-sup:${txHash}:${supEdge.candidateInstanceKey}`));
                const progSup = new RuntimeAmountProgram().run(withRuntimeHopContext(0, fhSup, supLeg.program), 0, 1);
                const callSup = buildExecuteCalldata(runtimeProgramScript(progSup.bytes(), supAmtIn));
                const readMintedData = ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [input.executor]);
                const sharedOverrides = {
                  ...supFund,
                  [input.transactionOrigin]: { balance: toBeHex(10_000n * 10n ** 18n) },
                  [input.executor]: {
                    ...((supFund[input.executor] as Record<string, unknown> | undefined) ?? {}),
                    balance: supIsNat ? toBeHex(supAmtIn) : "0x0",
                    code: botCode.code,
                  },
                };
                const simMint = await state.provider.send("eth_simulateV1", [
                  {
                    blockStateCalls: [
                      {
                        stateOverrides: sharedOverrides,
                        calls: [
                          { from: input.transactionOrigin, to: backrunTokenIn, data: readMintedData },
                          { from: input.transactionOrigin, to: input.executor, data: callSup },
                          { from: input.transactionOrigin, to: backrunTokenIn, data: readMintedData },
                        ],
                      },
                    ],
                    validation: false,
                  },
                  "latest",
                ]) as Array<{ calls?: Array<{ status: string; returnData: string }> }>;
                const mCalls = simMint[0]?.calls ?? [];
                if (mCalls[0]?.status !== "0x1" || mCalls[1]?.status !== "0x1" || mCalls[2]?.status !== "0x1") {
                  continue;
                }
                const mintedIn = BigInt(mCalls[2]!.returnData) - BigInt(mCalls[0]!.returnData);
                if (mintedIn <= 0n) continue;

                const progTgt = new RuntimeAmountProgram().run(withRuntimeHopContext(0, flowHash5B, attempt.leg.program), 0, 1);
                const callTgt = buildExecuteCalldata(runtimeProgramScript(progTgt.bytes(), mintedIn));
                const outTarget = isBackrunNativeOut ? MULTICALL3_ADDRESS : backrunTokenOut;
                const outData = isBackrunNativeOut
                  ? MULTICALL3_IFACE.encodeFunctionData("getEthBalance", [input.executor])
                  : ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [input.executor]);
                const simTwoStep = await state.provider.send("eth_simulateV1", [
                  {
                    blockStateCalls: [
                      {
                        stateOverrides: sharedOverrides,
                        calls: [
                          { from: input.transactionOrigin, to: input.executor, data: callSup },
                          { from: input.transactionOrigin, to: outTarget, data: outData },
                          { from: input.transactionOrigin, to: input.executor, data: callTgt },
                          { from: input.transactionOrigin, to: outTarget, data: outData },
                        ],
                      },
                    ],
                    validation: false,
                  },
                  "latest",
                ]) as Array<{ calls?: Array<{ status: string; returnData: string }> }>;
                const tCalls = simTwoStep[0]?.calls ?? [];
                if (
                  tCalls[0]?.status === "0x1" &&
                  tCalls[1]?.status === "0x1" &&
                  tCalls[2]?.status === "0x1" &&
                  tCalls[3]?.status === "0x1"
                ) {
                  const outDelta = BigInt(tCalls[3]!.returnData) - BigInt(tCalls[1]!.returnData);
                  if (outDelta > 0n) {
                    return {
                      passed: true,
                      witnessTxHash: txHash,
                      preStateExactMatch: false,
                      postVictimBackrunOk: true,
                    };
                  }
                }
              } catch {
                continue;
              }
            }
            lastBackrunError = `unable to fund scaled-balance token ${backrunTokenIn} on ${backrunEdge.candidateInstanceKey}`;
            continue;
          }

          const outBalanceTarget5B = isBackrunNativeOut ? MULTICALL3_ADDRESS : backrunTokenOut;
          const outBalanceData5B = isBackrunNativeOut
            ? MULTICALL3_IFACE.encodeFunctionData("getEthBalance", [input.executor])
            : ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [input.executor]);

          const res5B = await state.provider.send("eth_simulateV1", [
            {
              blockStateCalls: [
                {
                  stateOverrides: {
                    ...postFund,
                    [input.transactionOrigin]: { balance: toBeHex(10_000n * 10n ** 18n) },
                    [input.executor]: {
                      balance: isBackrunNativeIn ? toBeHex(backrunAmountIn) : "0x0",
                      code: botCode.code,
                    },
                  },
                  calls: [
                    { from: input.transactionOrigin, to: outBalanceTarget5B, data: outBalanceData5B },
                    { from: input.transactionOrigin, to: input.executor, data: call5B },
                    { from: input.transactionOrigin, to: outBalanceTarget5B, data: outBalanceData5B },
                  ],
                },
              ],
              validation: false,
            },
            "latest",
          ]) as Array<{ calls?: Array<{ status: string; returnData: string }> }>;
          const calls5B = res5B[0]?.calls ?? [];
          if (calls5B[1]?.status === "0x1" && calls5B[0]?.status === "0x1" && calls5B[2]?.status === "0x1") {
            const outDelta5B = BigInt(calls5B[2]!.returnData) - BigInt(calls5B[0]!.returnData);
            if (outDelta5B > 0n) {
              return {
                passed: true,
                witnessTxHash: txHash,
                preStateExactMatch: false,
                postVictimBackrunOk: true,
              };
            }
            lastBackrunError = `zero output delta on ${backrunEdge.candidateInstanceKey} (${attempt.programKey})`;
          } else {
            lastBackrunError = `call reverted on ${backrunEdge.candidateInstanceKey} (${attempt.programKey})`;
          }
        }

        return {
          passed: false,
          witnessTxHash: txHash,
          preStateExactMatch: false,
          postVictimBackrunOk: false,
          failureReason: `BlockScan(5A): ${failure5A}; Backrun(5B): ${lastBackrunError}`,
        };
      },
    });
  } catch (err) {
    return {
      passed: false,
      witnessTxHash: txHash,
      preStateExactMatch: false,
      postVictimBackrunOk: false,
      failureReason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await state.stopAndWait().catch(() => {});
    rpc.destroy();
  }
};

function resolveProgramKeyForQuotedEdge(
  edge: SqlPriceEdge,
  row: QuotedRowInfo,
  definition: SelectorNativeExecutionDefinition,
  execEntries: readonly SelectedExecutionProgram[],
  programBindings: SelectorProgramBindingStore,
): string | null {
  if (row.variantId) {
    for (const entry of execEntries) {
      const rawHash = entry.programKey.startsWith("parameters:")
        ? entry.programKey.slice("parameters:".length)
        : entry.programKey;
      if (
        row.variantId === sqlSourceTemplateVariantId(entry.programKey) ||
        row.variantId.startsWith(`sql-trial:v1:${rawHash}:`)
      ) {
        return entry.programKey;
      }
    }
  }
  const boundKey =
    programBindings.getValidProgramKey(definition, edge.candidateInstanceKey) ??
    defaultProgramBindingStore.getValidProgramKey(definition, edge.candidateInstanceKey);
  if (boundKey) return boundKey;
  if (execEntries.length === 1) return execEntries[0]!.programKey;
  return null;
}

function resolveEdgeWitnessTxHash(
  edge: SqlPriceEdge,
  upstreamWitnesses?: ReadonlyMap<string, UpstreamWitnessExample>,
): string | null {
  const ex = upstreamWitnesses?.get(upstreamWitnessKey(edge));
  if (ex?.txHash) return ex.txHash.toLowerCase();
  if (edge.executionParamEvidence && "txHash" in edge.executionParamEvidence && edge.executionParamEvidence.txHash) {
    return edge.executionParamEvidence.txHash.toLowerCase();
  }
  return null;
}

/**
 * Lightweight batched JSON-RPC `eth_getTransactionByHash` lookup (0 SQL re-queries)
 * to discover `transactionIndex` for candidate witness txs so Gate 3 replays witnesses
 * near the start of their block (`txIndex = 0, 1, 2...` -> fewest prefix txs).
 */
export async function batchFetchTxIndicesByRpc(
  rpcUrl: string,
  txHashes: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  const out = new Map<string, number>();
  if (txHashes.length === 0) return out;
  const payload = txHashes.map((hash, i) => ({
    jsonrpc: "2.0",
    id: i + 1,
    method: "eth_getTransactionByHash",
    params: [hash],
  }));
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 429) {
    await res.body?.cancel();
    throw new Error("HTTP 429 Too Many Requests during eth_getTransactionByHash batch");
  }
  if (!res.ok) {
    await res.body?.cancel();
    return out;
  }
  const parsed = (await res.json()) as Array<{
    readonly id?: number;
    readonly result?: { readonly hash?: string; readonly transactionIndex?: string | number } | null;
    readonly error?: { readonly code?: number; readonly message?: string };
  }>;
  if (!Array.isArray(parsed)) return out;
  for (const item of parsed) {
    if (item?.error && isRpcRateLimitError(item.error.message)) {
      throw new Error(`RPC 429 rate limit: ${item.error.message}`);
    }
    const idxRaw = item?.result?.transactionIndex;
    const reqIdx = typeof item?.id === "number" ? item.id - 1 : -1;
    const hash = (item?.result?.hash ?? (reqIdx >= 0 ? txHashes[reqIdx] : undefined))?.toLowerCase();
    if (!hash || idxRaw === undefined || idxRaw === null) continue;
    const txIndex = typeof idxRaw === "number" ? idxRaw : Number(idxRaw);
    if (Number.isSafeInteger(txIndex) && txIndex >= 0) {
      out.set(hash, txIndex);
    }
  }
  return out;
}

export async function rankWitnessCandidatesByTxIndex(input: {
  readonly quotedProgramEdges: readonly SqlPriceEdge[];
  readonly upstreamWitnesses?: ReadonlyMap<string, UpstreamWitnessExample>;
  readonly txIndexCache: Map<string, number>;
  readonly sourceStore?: WitnessSourceStore;
  readonly lookupTxIndices?: (txHashes: readonly string[]) => Promise<ReadonlyMap<string, number>>;
  readonly poolSize?: number;
  readonly maxCandidates?: number;
}): Promise<SqlPriceEdge[]> {
  return selectWitnessCandidates({
    candidates: input.quotedProgramEdges,
    getTxHash: (edge) => resolveEdgeWitnessTxHash(edge, input.upstreamWitnesses),
    getCallDepth: (edge) => {
      const ex = input.upstreamWitnesses?.get(upstreamWitnessKey(edge));
      return ex?.callPath ? ex.callPath.split(",").filter(Boolean).length : 99;
    },
    getStableId: (edge) => edge.candidateInstanceKey,
    sourceStore: input.sourceStore,
    txIndexCache: input.txIndexCache,
    lookupTxIndices: input.lookupTxIndices,
    isRateLimitError: isRpcRateLimitError,
    poolSize: input.poolSize,
    maxCandidates: input.maxCandidates,
  });
}

function findReverseEdgeOnSamePool(
  forwardEdge: SqlPriceEdge,
  allEdges: readonly SqlPriceEdge[],
): SqlPriceEdge | undefined {
  const sel = forwardEdge.selector.toLowerCase();
  const pool = forwardEdge.poolAddress.toLowerCase();
  const poolId = forwardEdge.poolId ?? null;
  const tokIn = forwardEdge.tokenIn.toLowerCase();
  const tokOut = forwardEdge.tokenOut.toLowerCase();
  return allEdges.find(
    (e) =>
      e.selector.toLowerCase() === sel &&
      e.poolAddress.toLowerCase() === pool &&
      (e.poolId ?? null) === poolId &&
      e.tokenIn.toLowerCase() === tokOut &&
      e.tokenOut.toLowerCase() === tokIn,
  );
}

export interface UnifiedAcceptanceRunOptions {
  readonly venuesRoot?: string;
  readonly acceptanceRoot?: string;
  readonly currentHead?: number;
  readonly filterSelectors?: readonly string[];
  readonly forceRefreshTables?: boolean;
  readonly seedExportDir?: string;
  readonly seedContinuationDir?: string;
  readonly rpcUrl?: string;
  readonly parquetStoreUri?: string;
  readonly executor?: string;
  readonly transactionOrigin?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly tableProvider?: AcceptanceTableProvider;
  readonly prefixReplayer?: PrefixReplayerFn;
  readonly replayMaxConcurrency?: number;
  readonly replayBaseBackoffMs?: number;
  readonly replayMaxRateLimitRetries?: number;
  readonly witnessTxIndexLookup?: (txHashes: readonly string[]) => Promise<ReadonlyMap<string, number>>;
}

export interface UnifiedAcceptanceRunResult {
  readonly receipt: ProtocolAcceptanceReceipt;
  readonly funnelReport: QuotedEdgeFunnelReport;
  readonly stage0SelectorAnalysis?: Stage0SelectorAnalysisSummary;
  readonly refreshedTables: boolean;
  readonly reusedTables: boolean;
  readonly formattedReport: string;
}

export interface QuotedEdgeFactInput {
  readonly edgeId: string;
  readonly selector: string;
  readonly poolAddress: string;
  readonly poolId: string | null;
  readonly programKey?: string | null;
}

export interface AcceptanceFactStore {
  readonly quotedPoolsRevision: number;
  readonly quotedPoolSelectors: ReadonlyMap<string, ReadonlySet<string>>;
  readonly invalidatedProgramsRevision: number;
  readonly invalidatedPrograms: ReadonlyMap<string, string>;
  publishQuotedEdges(edges: Iterable<QuotedEdgeFactInput>): void;
  invalidateProgram(selector: string, programKey: string, reason: string): void;
}

export interface AcceptanceGate {
  readonly id: string;
  run(facts: AcceptanceFactStore): Promise<void>;
  onUpdate(facts: AcceptanceFactStore): Promise<boolean>;
}

export function createAcceptanceFactStore(): AcceptanceFactStore {
  let quotedPoolsRevision = 0;
  let quotedPoolSelectors = new Map<string, Set<string>>();
  let quotedFingerprint = "";
  let invalidatedProgramsRevision = 0;
  const invalidatedPrograms = new Map<string, string>();

  return {
    get quotedPoolsRevision() {
      return quotedPoolsRevision;
    },
    get quotedPoolSelectors() {
      return quotedPoolSelectors;
    },
    get invalidatedProgramsRevision() {
      return invalidatedProgramsRevision;
    },
    get invalidatedPrograms() {
      return invalidatedPrograms;
    },
    publishQuotedEdges(edges) {
      const next = new Map<string, Set<string>>();
      for (const e of edges) {
        const sel = e.selector.toLowerCase();
        const addr = e.poolAddress.toLowerCase();
        const pid = e.poolId == null ? "" : e.poolId.toLowerCase();
        const key = `${addr}|${pid}`;
        let set = next.get(key);
        if (!set) {
          set = new Set();
          next.set(key, set);
        }
        set.add(sel);
      }
      const fp = [...next.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, s]) => `${k}:${[...s].sort().join(",")}`)
        .join(";");
      if (fp !== quotedFingerprint) {
        quotedFingerprint = fp;
        quotedPoolSelectors = next;
        quotedPoolsRevision++;
      }
    },
    invalidateProgram(selector, programKey, reason) {
      const k = `${selector.toLowerCase()}:${programKey}`;
      if (!invalidatedPrograms.has(k)) {
        invalidatedPrograms.set(k, reason);
        invalidatedProgramsRevision++;
      }
    },
  };
}

/**
 * Generic extensible multi-gate pipeline scheduler (zero hardcoded gate indices):
 * whenever `gates[i].run(facts)` completes, automatically triggers `gates[0 .. i-1].onUpdate(facts)`,
 * propagating any secondary fact updates across prior gates until quiescent.
 */
export async function runAcceptanceGatePipeline(
  gates: readonly AcceptanceGate[],
  facts: AcceptanceFactStore,
): Promise<void> {
  for (let i = 0; i < gates.length; i++) {
    await gates[i]!.run(facts);
    for (let pass = 0; pass <= i; pass++) {
      let mutated = false;
      for (let j = 0; j < i; j++) {
        const pRev = facts.quotedPoolsRevision;
        const iRev = facts.invalidatedProgramsRevision;
        await gates[j]!.onUpdate(facts);
        if (facts.quotedPoolsRevision !== pRev || facts.invalidatedProgramsRevision !== iRev) {
          mutated = true;
        }
      }
      if (!mutated) break;
    }
  }
}

/**
 * Gate 1's own cross-family `(address, poolId, selector)` bucket evaluator:
 * counts uncovered txs on `selector` whose every required uncovered call was covered
 * by a pool `(address, poolId)` proven quotable under another family `S2 != selector` in `facts`.
 */
export function computeCrossFamilyBucketExclusion(
  selector: string,
  buckets: Readonly<Record<string, number>> | undefined,
  quotedPoolSelectors: ReadonlyMap<string, ReadonlySet<string>>,
): number {
  if (!buckets) return 0;
  const selfSel = selector.toLowerCase();
  const isAltSatisfied = (alt: string): boolean => {
    const parts = alt.split("|");
    if (parts.length !== 3) return false;
    const addr = parts[0]!.toLowerCase();
    const pid = parts[1]!.toLowerCase();
    const wantSel = parts[2]!.toLowerCase();
    const quotedSels = quotedPoolSelectors.get(`${addr}|${pid}`);
    if (!quotedSels || quotedSels.size === 0) return false;
    if (wantSel === "*") {
      for (const s of quotedSels) {
        if (s !== selfSel) return true;
      }
      return false;
    }
    return wantSel !== selfSel && quotedSels.has(wantSel);
  };

  let excluded = 0;
  for (const [comboKey, count] of Object.entries(buckets)) {
    if (!(count > 0)) continue;
    const clauses = comboKey.split("&").filter(Boolean);
    if (clauses.length === 0) continue;
    const allSatisfied = clauses.every((clause) =>
      clause.split(";").filter(Boolean).some(isAltSatisfied),
    );
    if (allSatisfied) excluded += count;
  }
  return excluded;
}

export async function runUnifiedProtocolAcceptance(
  options: UnifiedAcceptanceRunOptions = {},
): Promise<UnifiedAcceptanceRunResult> {
  const venuesRoot = resolve(options.venuesRoot ?? defaultVenuesRoot);
  const layout = resolveAcceptanceLayout(options.acceptanceRoot ?? DEFAULT_PROTOCOL_ACCEPTANCE_ROOT);
  const environment = options.environment ?? process.env;
  const executor = options.executor ?? DEFAULT_SEARCHER_EXECUTOR;
  const transactionOrigin = options.transactionOrigin ?? DEFAULT_SEARCHER_OWNER;

  const families = discoverAdaptedSelectorFamilies(venuesRoot, environment);
  assert(families.length > 0, `no adapted selector families found under ${venuesRoot}`);

  let currentHead = options.currentHead;
  if (currentHead === undefined && options.rpcUrl) {
    const rpc = new JsonRpcProvider(options.rpcUrl);
    try {
      currentHead = await rpc.getBlockNumber();
    } finally {
      rpc.destroy();
    }
  }
  if (currentHead === undefined) {
    const existingMeta = readJsonSafe<AcceptanceTableMeta>(layout.priceMetaFile);
    const existingReceipt = readAcceptanceReceipt(layout.receiptFile);
    currentHead = existingMeta?.anchorBlock ?? existingReceipt?.tableAnchorBlock;
  }
  assert(
    typeof currentHead === "number" && Number.isSafeInteger(currentHead) && currentHead > 0,
    "currentHead is required when no existing acceptance tables/receipt exist (pass --head or --rpc-url)",
  );

  // Single unified full-run pipeline across ALL adapted families (zero special-case branching).
  const bundle = await ensureIsolatedAcceptanceTables({
    layout,
    families,
    currentHead,
    forceRefreshTables: options.forceRefreshTables,
    seedExportDir: options.seedExportDir,
    seedContinuationDir: options.seedContinuationDir,
    rpcUrl: options.rpcUrl,
    parquetStoreUri: options.parquetStoreUri,
    executor,
    transactionOrigin,
    tableProvider: options.tableProvider,
  });

  try {
    const funnelEdges: FunnelEdgeInput[] = bundle.edges.map((e) => ({
      candidateInstanceKey: e.candidateInstanceKey,
      selector: e.selector.toLowerCase(),
      poolAddress: e.poolAddress.toLowerCase(),
      poolNamespace: e.poolNamespace,
      poolId: e.poolId,
      tokenIn: e.tokenIn.toLowerCase(),
      tokenOut: e.tokenOut.toLowerCase(),
      tokenInId: e.tokenInId,
      tokenOutId: e.tokenOutId,
    }));

    const edgesBySelector = new Map<string, SqlPriceEdge[]>();
    for (const edge of bundle.edges) {
      const sel = edge.selector.toLowerCase();
      const arr = edgesBySelector.get(sel) ?? [];
      arr.push(edge);
      edgesBySelector.set(sel, arr);
    }

    const replayCacheRaw = readJsonSafe<BackrunReplayCacheFile>(layout.backrunReplayCacheFile);
    const replayCache: Record<string, CachedBackrunProof> =
      replayCacheRaw?.format === "backrun-replay-cache/v1" && replayCacheRaw.entries
        ? { ...replayCacheRaw.entries }
        : {};
    let replayCacheDirty = false;
    const prefixReplayer = options.prefixReplayer ?? defaultAnvilPrefixReplayer;
    const nowMs = Date.now();
    const records: Record<string, FamilyAcceptanceRecord> = {};

    const envMaxConcurrency = Number(environment.MEV_ACCEPTANCE_REPLAY_CONCURRENCY ?? "");
    const maxReplayConcurrency =
      options.replayMaxConcurrency ??
      (Number.isInteger(envMaxConcurrency) && envMaxConcurrency >= 1 ? envMaxConcurrency : 4);
    const replayLimiter = new AdaptiveReplayLimiter({
      maxConcurrency: maxReplayConcurrency,
      initialConcurrency: Math.min(3, maxReplayConcurrency),
      minConcurrency: 1,
      baseBackoffMs: options.replayBaseBackoffMs ?? 1500,
      maxRateLimitRetries: options.replayMaxRateLimitRetries ?? 4,
      onThrottle: options.rpcUrl
        ? ({ prevConcurrency, nextConcurrency, backoffMs, attempt }) => {
            console.error(
              `[accept/replay] RPC 429 rate-limit detected (attempt #${attempt}) -> throttling concurrency ${prevConcurrency} -> ${nextConcurrency} (backoff ${backoffMs}ms)`,
            );
          }
        : undefined,
    });
    const txIndexCache = new Map<string, number>();
    const lookupTxIndices =
      options.witnessTxIndexLookup ??
      (options.rpcUrl ? (hashes: readonly string[]) => batchFetchTxIndicesByRpc(options.rpcUrl!, hashes) : undefined);

    interface FamilyEvaluationContext {
      readonly family: AdaptedSelectorFamilyInfo;
      readonly sel: string;
      readonly def: SelectorNativeExecutionDefinition;
      readonly execEntries: readonly SelectedExecutionProgram[];
      readonly selEdges: readonly SqlPriceEdge[];
      readonly census: PhysicalSelectorCensusEntry | undefined;
      selectorTxCount: number;
      physicalExcludedTxCount: number;
      crossFamilyExcludedTxCount: number;
      validSelectorTxCount: number;
      coveredTxCount: number;
      txDiscoveryPct: number | null;
      dormantZeroTx: boolean;
      discoveredEdges: number;
      objectiveExcludedEdges: number;
      effectiveQuotableEdges: number;
      quotedEdges: number;
      effectiveQuotedPct: number | null;
      depletedNoViableDepth: boolean;
      edgesByProgramKey: Map<string, SqlPriceEdge[]>;
      readonly programRecords: Array<ProgramAcceptanceRecord | undefined>;
      programCountMismatch: boolean;
      allProgramsVerified: boolean;
    }

    const familyContexts: FamilyEvaluationContext[] = families.map((family) => {
      const sel = family.selector.toLowerCase();
      const def = bundle.selectorDefinitions.get(sel) ?? loadFamilyDefinitionFromDisk(family);
      const execEntries = selectExecutionPrograms(def);
      const selEdges = edgesBySelector.get(sel) ?? [];
      return {
        family,
        sel,
        def,
        execEntries,
        selEdges,
        census: bundle.txCountsBySelector.get(sel),
        selectorTxCount: 0,
        physicalExcludedTxCount: 0,
        crossFamilyExcludedTxCount: 0,
        validSelectorTxCount: 0,
        coveredTxCount: 0,
        txDiscoveryPct: null,
        dormantZeroTx: false,
        discoveredEdges: 0,
        objectiveExcludedEdges: 0,
        effectiveQuotableEdges: 0,
        quotedEdges: 0,
        effectiveQuotedPct: null,
        depletedNoViableDepth: false,
        edgesByProgramKey: new Map(),
        programRecords: new Array<ProgramAcceptanceRecord | undefined>(execEntries.length),
        programCountMismatch: execEntries.length !== family.programIds.length,
        allProgramsVerified: execEntries.length > 0 && execEntries.length === family.programIds.length,
      };
    });

    let funnelReport!: QuotedEdgeFunnelReport;
    const rawFunnelRowBySelector = new Map<string, SelectorFunnelGateRow>();

    // Gate 1: Edge discovery completeness (>= 95% deduplicated tx coverage; self-updates from facts.quotedPoolSelectors)
    let gate1SeenPoolRev = -1;
    const recomputeGate1Metrics = (facts: AcceptanceFactStore): boolean => {
      if (facts.quotedPoolsRevision === gate1SeenPoolRev) return false;
      gate1SeenPoolRev = facts.quotedPoolsRevision;
      for (const ctx of familyContexts) {
        const selectorTxCount = ctx.census?.selectorTxCount ?? 0;
        const physicalExcludedTxCount = ctx.census?.classifiedExcludedTxCount ?? 0;
        const coveredTxCount = ctx.census?.coveredTxCount ?? 0;
        const crossFamilyExcludedTxCount = computeCrossFamilyBucketExclusion(
          ctx.sel,
          ctx.census?.crossFamilyCollisionBuckets,
          facts.quotedPoolSelectors,
        );
        const validSelectorTxCount = Math.max(
          coveredTxCount,
          selectorTxCount - physicalExcludedTxCount - crossFamilyExcludedTxCount,
        );
        ctx.selectorTxCount = selectorTxCount;
        ctx.physicalExcludedTxCount = physicalExcludedTxCount;
        ctx.crossFamilyExcludedTxCount = crossFamilyExcludedTxCount;
        ctx.coveredTxCount = coveredTxCount;
        ctx.validSelectorTxCount = validSelectorTxCount;
        ctx.dormantZeroTx = validSelectorTxCount === 0 && coveredTxCount === 0 && ctx.selEdges.length === 0;
        ctx.txDiscoveryPct =
          validSelectorTxCount === 0
            ? null
            : Number(((coveredTxCount / validSelectorTxCount) * 100).toFixed(2));
      }
      return true;
    };

    const gate1EdgeDiscovery: AcceptanceGate = {
      id: "edge-discovery",
      async run(facts) {
        recomputeGate1Metrics(facts);
      },
      async onUpdate(facts) {
        return recomputeGate1Metrics(facts);
      },
    };

    // Gate 2: Shared Live cold pricing + 3-layer unquoted funnel (> 95%; self-updates from facts.invalidatedPrograms)
    let gate2SeenInvalidProgRev = -1;
    const recomputeGate2BindingsAndFacts = (facts: AcceptanceFactStore): boolean => {
      const verifiedQuotedFacts: QuotedEdgeFactInput[] = [];
      for (const ctx of familyContexts) {
        const fRow = rawFunnelRowBySelector.get(ctx.sel);
        const discoveredEdges = fRow?.discovered ?? 0;
        const objectiveExcludedEdges = fRow?.objectiveExcluded ?? 0;
        const effectiveQuotableEdges = fRow?.effectiveDenominator ?? 0;

        const byProg = new Map<string, SqlPriceEdge[]>();
        let validQuotedCount = 0;
        let invalidatedEdgeCount = 0;
        for (const edge of ctx.selEdges) {
          const quotedRow = bundle.continuation.quotedRows.get(edge.candidateInstanceKey);
          if (!quotedRow) continue;
          const pKey = resolveProgramKeyForQuotedEdge(edge, quotedRow, ctx.def, ctx.execEntries, bundle.programBindings);
          if (pKey && facts.invalidatedPrograms.has(`${ctx.sel}:${pKey}`)) {
            invalidatedEdgeCount++;
            continue;
          }
          validQuotedCount++;
          if (pKey) {
            const list = byProg.get(pKey) ?? [];
            list.push(edge);
            byProg.set(pKey, list);
          }
          verifiedQuotedFacts.push({
            edgeId: edge.candidateInstanceKey,
            selector: ctx.sel,
            poolAddress: edge.poolAddress,
            poolId: edge.poolId,
            programKey: pKey,
          });
        }

        ctx.discoveredEdges = discoveredEdges;
        ctx.objectiveExcludedEdges = objectiveExcludedEdges;
        ctx.effectiveQuotableEdges = effectiveQuotableEdges;
        ctx.quotedEdges = validQuotedCount;
        ctx.edgesByProgramKey = byProg;
        ctx.effectiveQuotedPct =
          effectiveQuotableEdges === 0
            ? null
            : Number(((validQuotedCount / effectiveQuotableEdges) * 100).toFixed(2));
        ctx.depletedNoViableDepth =
          discoveredEdges > 0 &&
          validQuotedCount === 0 &&
          invalidatedEdgeCount === 0 &&
          effectiveQuotableEdges === 0 &&
          (fRow?.effectiveUnquotedGap ?? 0) === 0;
      }
      facts.publishQuotedEdges(verifiedQuotedFacts);
      gate2SeenInvalidProgRev = facts.invalidatedProgramsRevision;
      return true;
    };

    const priorReceiptForFunnel = readAcceptanceReceipt(layout.receiptFile);
    const unchangedFunnelSelectors = new Set<string>();
    if (
      bundle.reusedTables &&
      priorReceiptForFunnel &&
      priorReceiptForFunnel.tableAnchorBlock === bundle.anchorBlock
    ) {
      for (const ctx of familyContexts) {
        const prevRec = priorReceiptForFunnel.families[ctx.sel];
        if (!prevRec || prevRec.status !== "PASS" || prevRec.anchorBlock !== bundle.anchorBlock) continue;
        const pricingSame =
          prevRec.pricingHashVersion === PRICING_HASH_SCHEMA_VERSION && prevRec.pricingHash
            ? prevRec.pricingHash === ctx.family.pricingHash
            : prevRec.pricingHash === ctx.family.pricingHash ||
              prevRec.semanticDigest === ctx.family.semanticDigest;
        if (!pricingSame) continue;
        let currentRawQuoted = 0;
        for (const e of ctx.selEdges) {
          if (bundle.continuation.quotedRows.has(e.candidateInstanceKey)) currentRawQuoted += 1;
        }
        if (currentRawQuoted === prevRec.metrics.quotedEdges) {
          unchangedFunnelSelectors.add(ctx.sel);
        }
      }
    }

    const effectiveFunnelClassifier: OnChainClassifier | undefined =
      bundle.classifier && unchangedFunnelSelectors.size > 0
        ? {
            async classifyTargets(targets) {
              const filtered = targets.filter((t) => !unchangedFunnelSelectors.has(t.edge.selector.toLowerCase()));
              if (filtered.length === 0) return new Map();
              return bundle.classifier!.classifyTargets(filtered);
            },
          }
        : bundle.classifier;

    const gate2ColdPricingAndFunnel: AcceptanceGate = {
      id: "cold-pricing-and-funnel",
      async run(facts) {
        if (options.rpcUrl) {
          const activeFunnelFamilies = familyContexts.length - unchangedFunnelSelectors.size;
          console.error(
            `[accept/funnel] Running Gate 2 (shared Live cold pricing + 3-layer objective exclusion funnel) on ${funnelEdges.length} edges (${activeFunnelFamilies}/${familyContexts.length} family(s) active for RPC probe, ${unchangedFunnelSelectors.size} pricingHash-cached)...`,
          );
        }
        const runFunnel = () =>
          analyzeQuotedEdgeFunnel({
            edges: funnelEdges,
            continuation: bundle.continuation,
            selectorDefinitions: bundle.selectorDefinitions,
            store: bundle.exclusionStore,
            classifier: effectiveFunnelClassifier,
            maxCacheAgeBlocks: ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
          });
        funnelReport = await withProgramBindingStore(bundle.programBindings, () =>
          bundle.programBindings.withDeferredFlush(() =>
            bundle.witnessSourceStore ? bundle.witnessSourceStore.withDeferredFlush(runFunnel) : runFunnel(),
          ),
        );
        rawFunnelRowBySelector.clear();
        for (const r of funnelReport.rows) {
          rawFunnelRowBySelector.set(r.selector.toLowerCase(), r);
        }
        recomputeGate2BindingsAndFacts(facts);
      },
      async onUpdate(facts) {
        if (facts.invalidatedProgramsRevision === gate2SeenInvalidProgRev) return false;
        return recomputeGate2BindingsAndFacts(facts);
      },
    };

    // Gate 3: Independent active .program.json verification (5A || 5B with strict single-programKey lock)
    const isFamilyGate1And2Passing = (ctx: FamilyEvaluationContext): boolean => {
      if (ctx.dormantZeroTx) return true;
      const g1Ok = ctx.txDiscoveryPct !== null && ctx.txDiscoveryPct >= 95.0;
      const g2Ok =
        ctx.depletedNoViableDepth ||
        (ctx.quotedEdges > 0 &&
          ctx.effectiveQuotableEdges > 0 &&
          ctx.effectiveQuotedPct !== null &&
          ctx.effectiveQuotedPct > 95.0);
      return g1Ok && g2Ok;
    };

    const refreshZeroHitProgramStatuses = () => {
      for (const ctx of familyContexts) {
        const g12Ok = isFamilyGate1And2Passing(ctx);
        let allOk = !ctx.programCountMismatch && ctx.execEntries.length > 0;
        for (let i = 0; i < ctx.execEntries.length; i++) {
          const rec = ctx.programRecords[i];
          if (!rec) {
            allOk = false;
            continue;
          }
          if (rec.quotedEdges === 0) {
            if (g12Ok) {
              ctx.programRecords[i] = {
                programId: rec.programId,
                programKey: rec.programKey,
                programHash: rec.programHash,
                quotedEdges: 0,
                backrunReplayOk: false,
                standbyZeroHit: true,
                witnessTxHash: null,
                preStateExactMatch: false,
                postVictimBackrunOk: false,
              };
            } else {
              const reason = `program ${rec.programId} has 0 quoted edges`;
              ctx.programRecords[i] = {
                programId: rec.programId,
                programKey: rec.programKey,
                programHash: rec.programHash,
                quotedEdges: 0,
                backrunReplayOk: false,
                standbyZeroHit: false,
                witnessTxHash: null,
                preStateExactMatch: false,
                postVictimBackrunOk: false,
                failureReason: reason,
              };
              allOk = false;
            }
          } else if (!rec.backrunReplayOk) {
            allOk = false;
          }
        }
        ctx.allProgramsVerified = allOk;
      }
    };

    let gate3SeenPoolRev = -1;
    const gate3ActiveProgramVerification: AcceptanceGate = {
      id: "active-program-verification",
      async run(facts) {
        interface PendingProgramReplayJob {
          readonly familyCtx: FamilyEvaluationContext;
          readonly slotIndex: number;
          readonly entry: SelectedExecutionProgram;
          readonly programId: string;
          readonly programHash: string;
          readonly cacheKey: string;
          readonly boundEdges: readonly SqlPriceEdge[];
        }
        const pendingReplayJobs: PendingProgramReplayJob[] = [];

        for (const ctx of familyContexts) {
          for (let i = 0; i < ctx.execEntries.length; i++) {
            const entry = ctx.execEntries[i]!;
            const programId = String((entry.program as { readonly id?: string }).id ?? ctx.family.programIds[i] ?? entry.programKey);
            const programFile = ctx.family.programFiles[i] ?? `${programId}.program.json`;
            const programHash = computeIndependentProgramHash(ctx.family.familyDir, programFile, entry.programKey);
            const boundEdges = ctx.edgesByProgramKey.get(entry.programKey) ?? [];
            const pQuotedCount = boundEdges.length;
            if (pQuotedCount === 0) {
              ctx.programRecords[i] = {
                programId,
                programKey: entry.programKey,
                programHash,
                quotedEdges: 0,
                backrunReplayOk: false,
                witnessTxHash: null,
                preStateExactMatch: false,
                postVictimBackrunOk: false,
              };
              continue;
            }

            const cacheKey = `${ctx.sel}:${programHash}`;
            const cached = replayCache[cacheKey];
            if (cached && cached.passed && cached.programHash === programHash) {
              ctx.programRecords[i] = {
                programId,
                programKey: entry.programKey,
                programHash,
                quotedEdges: pQuotedCount,
                backrunReplayOk: true,
                witnessTxHash: cached.witnessTxHash,
                preStateExactMatch: cached.preStateExactMatch,
                postVictimBackrunOk: cached.postVictimBackrunOk,
              };
              continue;
            }

            pendingReplayJobs.push({
              familyCtx: ctx,
              slotIndex: i,
              entry,
              programId,
              programHash,
              cacheKey,
              boundEdges,
            });
          }
        }

        if (pendingReplayJobs.length > 0) {
          const runBatch = () =>
            Promise.all(
            pendingReplayJobs.map(async (job) => {
              const { familyCtx, slotIndex, entry, programId, programHash, cacheKey, boundEdges } = job;
              const { family, sel, selEdges, def } = familyCtx;
              const pQuotedCount = boundEdges.length;

              const candidates = await replayLimiter.run(() =>
                rankWitnessCandidatesByTxIndex({
                  quotedProgramEdges: boundEdges,
                  upstreamWitnesses: bundle.upstreamWitnesses,
                  txIndexCache,
                  sourceStore: bundle.witnessSourceStore,
                  lookupTxIndices,
                  poolSize: 8,
                  maxCandidates: 3,
                }),
              );

              let replayRes: PrefixReplayWitnessResult | null = null;
              for (const witnessEdge of candidates) {
                const witnessExample = bundle.upstreamWitnesses?.get(upstreamWitnessKey(witnessEdge));
                const revCandidate = findReverseEdgeOnSamePool(witnessEdge, selEdges);
                const revRow = revCandidate ? bundle.continuation.quotedRows.get(revCandidate.candidateInstanceKey) : undefined;
                const revProgKey =
                  revCandidate && revRow
                    ? resolveProgramKeyForQuotedEdge(revCandidate, revRow, def, familyCtx.execEntries, bundle.programBindings)
                    : null;
                const sameProgramReverseEdge =
                  revCandidate && (revProgKey === entry.programKey || familyCtx.execEntries.length === 1)
                    ? revCandidate
                    : undefined;

                const attempt = await replayLimiter.run(
                  () =>
                    withProgramBindingStore(bundle.programBindings, () =>
                      prefixReplayer({
                        family,
                        programEntry: entry,
                        programId,
                        edge: witnessEdge,
                        witnessExample,
                        reverseEdge: sameProgramReverseEdge,
                        allEdges: bundle.edges,
                        continuation: bundle.continuation,
                        definition: def,
                        rpcUrl: options.rpcUrl,
                        executor,
                        transactionOrigin,
                        sourceStore: bundle.witnessSourceStore,
                      }),
                    ),
                  (res) => !res.passed && isRpcRateLimitError(res.failureReason),
                );
                replayRes = attempt;
                if (attempt.passed) break;
              }
              assert(replayRes, `no witness candidate evaluated for ${programId}`);
              if (options.rpcUrl) {
                const txLower = replayRes.witnessTxHash?.toLowerCase();
                const txIdxInfo = txLower && txIndexCache.has(txLower) ? ` txIdx=${txIndexCache.get(txLower)}` : "";
                const modeInfo = replayRes.passed
                  ? replayRes.preStateExactMatch
                    ? " mode=BlockScan(5A)"
                    : " mode=Backrun(5B)"
                  : "";
                console.error(
                  `[accept/replay] ${sel} ${programId} quoted=${pQuotedCount} status=${replayRes.passed ? "PASS" : "FAIL"}${modeInfo}${txIdxInfo} conc=${replayLimiter.currentLimit} tx=${replayRes.witnessTxHash ?? "n/a"}${replayRes.failureReason ? " reason=" + replayRes.failureReason : ""}`,
                );
              }

              if (replayRes.passed) {
                replayCache[cacheKey] = {
                  programHash,
                  semanticDigest: family.semanticDigest,
                  selector: sel,
                  programKey: entry.programKey,
                  programId,
                  verifiedAtMs: nowMs,
                  passed: true,
                  witnessTxHash: replayRes.witnessTxHash,
                  preStateExactMatch: replayRes.preStateExactMatch,
                  postVictimBackrunOk: replayRes.postVictimBackrunOk,
                };
                replayCacheDirty = true;
                writeJsonAtomic(layout.backrunReplayCacheFile, {
                  format: "backrun-replay-cache/v1",
                  entries: replayCache,
                } satisfies BackrunReplayCacheFile);
                familyCtx.programRecords[slotIndex] = {
                  programId,
                  programKey: entry.programKey,
                  programHash,
                  quotedEdges: pQuotedCount,
                  backrunReplayOk: true,
                  witnessTxHash: replayRes.witnessTxHash,
                  preStateExactMatch: replayRes.preStateExactMatch,
                  postVictimBackrunOk: replayRes.postVictimBackrunOk,
                };
              } else {
                const reason = replayRes.failureReason ?? `program ${programId} prefix/backrun replay failed`;
                facts.invalidateProgram(sel, entry.programKey, reason);
                familyCtx.programRecords[slotIndex] = {
                  programId,
                  programKey: entry.programKey,
                  programHash,
                  quotedEdges: pQuotedCount,
                  backrunReplayOk: false,
                  witnessTxHash: replayRes.witnessTxHash,
                  preStateExactMatch: replayRes.preStateExactMatch,
                  postVictimBackrunOk: replayRes.postVictimBackrunOk,
                  failureReason: reason,
                };
              }
            }),
          );
          if (bundle.witnessSourceStore) {
            await bundle.witnessSourceStore.withDeferredFlush(runBatch);
          } else {
            await runBatch();
          }
        }

        refreshZeroHitProgramStatuses();
        gate3SeenPoolRev = facts.quotedPoolsRevision;
      },
      async onUpdate(facts) {
        if (facts.quotedPoolsRevision === gate3SeenPoolRev) return false;
        gate3SeenPoolRev = facts.quotedPoolsRevision;
        refreshZeroHitProgramStatuses();
        return true;
      },
    };

    const facts = createAcceptanceFactStore();
    const gates: readonly AcceptanceGate[] = [
      gate1EdgeDiscovery,
      gate2ColdPricingAndFunnel,
      gate3ActiveProgramVerification,
    ];
    await runAcceptanceGatePipeline(gates, facts);
    refreshZeroHitProgramStatuses();

    for (const ctx of familyContexts) {
      const failureReasons: string[] = [];
      if (!ctx.dormantZeroTx) {
        if (ctx.txDiscoveryPct === null || ctx.txDiscoveryPct < 95.0) {
          failureReasons.push(
            `Rule 1 FAIL: valid Tx discovery coverage ${ctx.txDiscoveryPct === null ? "n/a" : ctx.txDiscoveryPct.toFixed(2) + "%"} < 95.00% (${ctx.coveredTxCount}/${ctx.validSelectorTxCount})`,
          );
        }
        if (
          !ctx.depletedNoViableDepth &&
          (ctx.quotedEdges <= 0 ||
            ctx.effectiveQuotableEdges <= 0 ||
            ctx.effectiveQuotedPct === null ||
            ctx.effectiveQuotedPct <= 95.0)
        ) {
          failureReasons.push(
            `Rule 2 FAIL: effective quotable coverage ${ctx.effectiveQuotedPct === null ? "n/a" : ctx.effectiveQuotedPct.toFixed(2) + "%"} <= 95.00% (${ctx.quotedEdges}/${ctx.effectiveQuotableEdges})`,
          );
        }
      }
      if (ctx.programCountMismatch) {
        failureReasons.push(
          `Rule 3 FAIL: program count mismatch (files=${ctx.family.programIds.length}, executionTemplates=${ctx.execEntries.length})`,
        );
      }
      for (const p of ctx.programRecords) {
        if (p?.failureReason) {
          failureReasons.push(`Rule 3 FAIL: ${p.failureReason}`);
        }
      }

      const finalizedPrograms = ctx.programRecords.map((p) => {
        assert(p !== undefined, `missing program acceptance record in ${ctx.sel}`);
        return p;
      });
      records[ctx.sel] = {
        selector: ctx.sel,
        status: failureReasons.length === 0 ? "PASS" : "FAIL",
        semanticDigest: ctx.family.semanticDigest,
        discoveryHash: ctx.family.discoveryHash,
        pricingHash: ctx.family.pricingHash,
        pricingHashVersion: PRICING_HASH_SCHEMA_VERSION,
        verifiedAtMs: nowMs,
        anchorBlock: bundle.anchorBlock,
        metrics: {
          selectorTxCount: ctx.selectorTxCount,
          physicalExcludedTxCount: ctx.physicalExcludedTxCount,
          ...(ctx.crossFamilyExcludedTxCount > 0 ? { crossFamilyExcludedTxCount: ctx.crossFamilyExcludedTxCount } : {}),
          validSelectorTxCount: ctx.validSelectorTxCount,
          coveredTxCount: ctx.coveredTxCount,
          txDiscoveryPct: ctx.txDiscoveryPct,
          discoveredEdges: ctx.discoveredEdges,
          objectiveExcludedEdges: ctx.objectiveExcludedEdges,
          effectiveQuotableEdges: ctx.effectiveQuotableEdges,
          quotedEdges: ctx.quotedEdges,
          effectiveQuotedPct: ctx.effectiveQuotedPct,
          allProgramsVerified: ctx.allProgramsVerified,
          ...(ctx.depletedNoViableDepth ? { depletedNoViableDepth: true } : {}),
          ...(ctx.dormantZeroTx ? { dormantZeroTx: true } : {}),
        },
        programs: finalizedPrograms,
        ...(ctx.census?.uncoveredTargets?.length ? { uncoveredTargets: ctx.census.uncoveredTargets.slice(0, 10) } : {}),
        failureReasons,
      };
    }

    syncAcceptanceProgramBindingsConstantTable(
      layout,
      bundle.edges,
      bundle.continuation,
      families,
      bundle.selectorDefinitions,
      bundle.programBindings,
    );

    if (replayCacheDirty) {
      writeJsonAtomic(layout.backrunReplayCacheFile, {
        format: "backrun-replay-cache/v1",
        entries: replayCache,
      } satisfies BackrunReplayCacheFile);
    }

    const receipt: ProtocolAcceptanceReceipt = {
      schemaVersion: 1,
      tableAnchorBlock: bundle.anchorBlock,
      tableAnchorBlockHash: bundle.anchorBlockHash,
      tableUpdatedAtMs: bundle.updatedAtMs,
      refreshIntervalBlocks: ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
      families: records,
    };
    writeAcceptanceReceiptAtomic(layout.receiptFile, receipt);

    const allSelectorCensus = bundle.allSelectorCensus ?? loadAllSelectorCensus(layout.allSelectorCensusFile);
    const stage0SelectorAnalysis = allSelectorCensus
      ? classifyAllSelectorCensus({
          census: allSelectorCensus,
          adaptedSelectors: families.map((f) => f.selector),
        })
      : undefined;

    const filterSet = new Set(
      (options.filterSelectors ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean),
    );
    const formattedReport = formatUnifiedAcceptanceReport(receipt, families, filterSet, stage0SelectorAnalysis);
    return {
      receipt,
      funnelReport,
      ...(stage0SelectorAnalysis ? { stage0SelectorAnalysis } : {}),
      refreshedTables: bundle.refreshedTables,
      reusedTables: bundle.reusedTables,
      formattedReport,
    };
  } finally {
    bundle.witnessSourceStore?.flushIndex();
    bundle.destroy?.();
  }
}

export function formatUnifiedAcceptanceReport(
  receipt: ProtocolAcceptanceReceipt,
  families: readonly AdaptedSelectorFamilyInfo[],
  filterSelectors: ReadonlySet<string> = new Set(),
  stage0SelectorAnalysis?: Stage0SelectorAnalysisSummary,
): string {
  const familyBySel = new Map(families.map((f) => [f.selector, f]));
  const rows = Object.values(receipt.families)
    .filter((r) => filterSelectors.size === 0 || filterSelectors.has(r.selector))
    .sort((a, b) => a.selector.localeCompare(b.selector));

  const lines: string[] = [];
  if (stage0SelectorAnalysis && filterSelectors.size === 0) {
    lines.push(formatStage0SelectorAnalysisReport(stage0SelectorAnalysis));
    lines.push("");
  }
  lines.push(
    `=== UNIFIED PROTOCOL ACCEPTANCE (anchorBlock=${receipt.tableAnchorBlock} totalFamilies=${Object.keys(receipt.families).length} displayed=${rows.length}) ===`,
  );
  lines.push(
    "selector   | act | validTxCov | discEdge | objExcl | effQuot% | progs(ok/tot) | status",
  );
  lines.push(
    "-----------+-----+------------+----------+---------+----------+---------------+-------",
  );
  for (const r of rows) {
    const act = familyBySel.get(r.selector)?.enabled ? "ON " : "OFF";
    const txPct = r.metrics.txDiscoveryPct === null ? "   n/a" : `${r.metrics.txDiscoveryPct.toFixed(2)}%`;
    const eqPct = r.metrics.effectiveQuotedPct === null ? "   n/a" : `${r.metrics.effectiveQuotedPct.toFixed(2)}%`;
    const okProgs = r.programs.filter((p) => p.quotedEdges > 0 && p.backrunReplayOk).length;
    lines.push(
      `${r.selector} | ${act} | ${txPct.padStart(10)} | ${String(r.metrics.discoveredEdges).padStart(8)} | ${String(r.metrics.objectiveExcludedEdges).padStart(7)} | ${eqPct.padStart(8)} | ${`${okProgs}/${r.programs.length}`.padStart(13)} | ${r.status}`,
    );
    if (r.status === "FAIL") {
      for (const reason of r.failureReasons) lines.push(`  ! ${reason}`);
      if (r.uncoveredTargets?.length) {
        const top = r.uncoveredTargets.map((u) => `${u.target}(${u.count})`).join(", ");
        lines.push(`  ! top uncoveredTargets: ${top}`);
      }
    }
  }
  return lines.join("\n");
}

function readRpcUrlSafe(rpcFile?: string, rpcUrlArg?: string): string | undefined {
  if (typeof rpcUrlArg === "string" && rpcUrlArg.startsWith("http")) return rpcUrlArg;
  if (typeof rpcFile === "string" && existsSync(rpcFile)) {
    const obj = JSON.parse(readFileSync(rpcFile, "utf8")) as Record<string, unknown>;
    const url = obj.MAINNET_RPC_URL ?? obj.rpcUrl ?? obj.url;
    if (typeof url === "string" && url.startsWith("http")) return url;
  }
  return undefined;
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "acceptance-root": { type: "string" },
      "venues-root": { type: "string" },
      selector: { type: "string", multiple: true },
      head: { type: "string" },
      "refresh-tables": { type: "boolean", default: false },
      "seed-export-dir": { type: "string" },
      "seed-continuation-dir": { type: "string" },
      "rpc-url": { type: "string" },
      "rpc-file": { type: "string" },
      "parquet-store": { type: "string" },
      executor: { type: "string" },
      wallet: { type: "string" },
      "enforce-active": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    process.stdout.write(
      [
        "Usage: protocol-acceptance-test.ts [options]",
        "  --acceptance-root DIR        Isolated tables & receipt root (default /opt/mev-cloud/protocol-acceptance)",
        "  --selector 0x...             Filter displayed terminal rows (underlying run always executes full suite)",
        "  --head N                     Current head block height",
        "  --refresh-tables             Force rebuild of 7200-block isolated dual tables",
        "  --seed-export-dir DIR        Seed isolated tables/edges from existing export directory",
        "  --seed-continuation-dir DIR  Seed isolated tables/prices from existing continuation directory",
        "  --rpc-url URL | --rpc-file F Mainnet archive RPC URL or JSON file",
        "  --enforce-active             Exit code 1 if any enabled:true family fails",
      ].join("\n") + "\n",
    );
    return;
  }

  const venuesRootResolved = values["venues-root"] ?? defaultVenuesRoot;
  if (process.env.MEV_ACCEPTANCE_BOOTSTRAPPED !== "1") {
    if (resolve(venuesRootResolved) === resolve(defaultVenuesRoot)) {
      const manifestScript = join(listenerDir, "src/searcher/build-family-capability-manifest.ts");
      if (existsSync(manifestScript)) {
        spawnSync(process.execPath, ["--import", "tsx", manifestScript, "--write"], {
          cwd: listenerDir,
          stdio: "inherit",
        });
      }
    }
    const rawFamilies = discoverAdaptedSelectorFamilies(venuesRootResolved);
    const missingEnvKeys = rawFamilies.filter((f) => f.envKey && process.env[f.envKey] === undefined);
    if (missingEnvKeys.length > 0) {
      const origActive = rawFamilies.filter((f) => f.enabled).map((f) => f.selector);
      const childEnv: Record<string, string | undefined> = {
        ...process.env,
        MEV_ACCEPTANCE_BOOTSTRAPPED: "1",
        MEV_ACCEPTANCE_ORIG_ACTIVE: origActive.join(","),
      };
      for (const fam of missingEnvKeys) {
        childEnv[fam.envKey!] = "1";
      }
      const child = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
        env: childEnv,
        stdio: "inherit",
      });
      process.exitCode = child.status ?? 1;
      return;
    }
  }

  const filterSelectors = (values.selector ?? []).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);
  const result = await runUnifiedProtocolAcceptance({
    venuesRoot: values["venues-root"],
    acceptanceRoot: values["acceptance-root"],
    currentHead: values.head !== undefined ? Number(values.head) : undefined,
    filterSelectors,
    forceRefreshTables: Boolean(values["refresh-tables"]),
    seedExportDir: values["seed-export-dir"],
    seedContinuationDir: values["seed-continuation-dir"],
    rpcUrl: readRpcUrlSafe(values["rpc-file"], values["rpc-url"]),
    parquetStoreUri: values["parquet-store"],
    executor: values.executor,
    transactionOrigin: values.wallet,
  });

  process.stdout.write(result.formattedReport + "\n");

  const activeSet = process.env.MEV_ACCEPTANCE_ORIG_ACTIVE !== undefined
    ? new Set(process.env.MEV_ACCEPTANCE_ORIG_ACTIVE.split(",").filter(Boolean))
    : new Set(
        discoverAdaptedSelectorFamilies(venuesRootResolved)
          .filter((f) => f.enabled)
          .map((f) => f.selector),
      );
  const relevantFailures = Object.values(result.receipt.families).filter((r) => {
    if (filterSelectors.length > 0 && !filterSelectors.map((s) => s.toLowerCase()).includes(r.selector)) return false;
    if (values["enforce-active"] && !activeSet.has(r.selector)) return false;
    return r.status !== "PASS";
  });
  if (relevantFailures.length > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    console.error("[protocol-acceptance-test] FATAL:", err instanceof Error ? err.stack ?? err.message : String(err));
    process.exitCode = 1;
  });
}
