import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { deserialize } from "node:v8";
import { gunzipSync, gzipSync } from "node:zlib";
import { Interface, JsonRpcProvider, VoidSigner, getAddress, getBytes, keccak256, toBeHex, toUtf8Bytes } from "ethers";
import { recordAlchemyJsonRpcPayload } from "../../shared/state/alchemy-rpc-meter.js";
import {
  createGzipJsonRpcProvider,
  prepareGzipJsonRpcFetchInit,
} from "../../shared/rpc/gzip-json-rpc-provider.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  canUseRawExecuteCalldata,
  DEFAULT_SEARCHER_EXECUTOR,
  DEFAULT_SEARCHER_OWNER,
  loadBotVmRuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import { AnvilStateBackend } from "../../shared/state/state-backend.js";
import { RuntimeAmountProgram, runtimeProgramScript, withRuntimeHopContext, type RuntimeAmountLeg } from "../../adapters/runtime-amount-program.js";
import { compileStartupPrefix, startupPrefixReceipts, type StartupPrefixLeg } from "../simulator/startup-prefix-program.js";
import { compileSelectorFamilyDirectorySync } from "../build-selector-execution-source.js";
import {
  restoreEffectiveMidReplayState,
  type EffectiveMidReplayState,
  type EffectiveMidSnapshot,
} from "../blockscan-effective-mid.js";
import { initEvents } from "../events.js";
import { createBundleRouter } from "../execution/bundle-router.js";
import { SubmissionCoordinator } from "../execution/submission-coordinator.js";
import {
  createProductionRuntime,
  resolveRuntimeCodeRoot,
  type ProductionRuntime,
} from "../production-runtime.js";
import {
  LIVE_PRICE_PRODUCER_RESERVED,
  LIVE_PRICE_TRANSPORT_CAPACITY,
  LIVE_SQL_MAX_INPUT_PATH_HOPS,
  LIVE_STARTUP_REVERT_FILTER_DEFAULT,
  buildPriorTokenEdgesForSnapshotRestore,
  resolveHostSelectorScope,
  resolveLiveStartupRevertFilter,
} from "../live-sql-pricing-admission.js";
import {
  resolveRequiredReadyTables,
  resolveStartupRevertFilterDefault,
  validateReadyCompanionArtifactsContract,
} from "../production-startup-package.mjs";
import { materializeReadyCompanionTables } from "../runtime/sql-ready-builder.js";
import { TemplatePlanner } from "../planner/planner.js";
import { createProfitTokenValuation } from "../profit-token-valuation.js";
import {
  assertIsolatedRuntimeDirs,
  resolveBlockScanAtomicPolicy,
  type IsolatedRuntimeDirs,
  type StageBProbeSession,
} from "../runtime/live-blockscan-runtime.js";
import { ContinuationMismatchError } from "../blockscan-live-continuation.js";
import {
  classifyAllSelectorCensus,
  formatStage0SelectorAnalysisReport,
  loadAllSelectorCensus,
  type AllSelectorCensusDocument,
  type Stage0SelectorAnalysisSummary,
} from "../all-selector-parquet-census.js";
import { DEFAULT_PARQUET_STORE_URI, readParquetStoreManifest, resolveTraceWindowFromParquetStore } from "../parquet-trace-engine.js";
import {
  ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT,
  ACCEPTANCE_GATE2_MIN_QUOTED_PCT,
  ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
  CLAIM_ACCEPTANCE_SCHEMA_VERSION,
  PRICING_HASH_SCHEMA_VERSION,
  computeAcceptanceCapabilityFingerprints,
  computeIndependentProgramHash,
  DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  discoverAdaptedSelectorFamilies,
  mergeVerifiedCapabilityFingerprints,
  readAcceptanceReceipt,
  resolveAcceptanceLayout,
  writeAcceptanceReceiptAtomic,
  type AcceptanceCapabilityName,
  type AcceptanceLayout,
  type AdaptedSelectorFamilyInfo,
  type CapabilityVerificationRecord,
  type ClaimBindingsReceiptEntry,
  type ClaimTouchBindingsReceiptEntry,
  type FamilyAcceptanceRecord,
  type ProgramAcceptanceRecord,
  type ProtocolAcceptanceReceipt,
  type TouchBindingsReceiptEntry,
} from "../protocol-acceptance-receipt.js";
import {
  loadSqlClaimInstances,
  type ClaimBindingEntry,
  type ClaimInstanceRow,
  type ClaimManifestDocument,
  type ClaimTouchBindingRow,
} from "../sql-claim-tables.js";
import {
  createJsonRpcClaimGate2Transport,
  createJsonRpcClaimGate3Replayer,
  resolveSelectorNativeClaimProgramDescriptors,
  runClaimFourGateAcceptance,
  sealClaimAcceptanceTablesSync,
  type ClaimGate2Transport,
  type ClaimGate3ReplayFn,
  type ClaimProgramDescriptor,
} from "../claim/claim-acceptance-gates.js";
import type {
  ClaimExternalObservabilityProbeFn,
  ClaimTraceCallFn,
} from "../claim/claim-touch-bindings.js";
import {
  collectRule43CausalTargets,
  deriveKnownScopedVaultSets,
  evaluateRule4RefreshCompleteness,
  extractParquetTouchBindingsAndFacts,
  mergeRule43IntoAuditReport,
  resealTouchBindingsTableWithQuarantinedEdges,
  type ParquetTouchBindingExtractionOutput,
  type Rule4AuditReport,
} from "../parquet-edge-touch-bindings.js";
import {
  createRpcRule43CausalProbers,
  runRule43CausalPrecisionGate,
  type Rule43CandidateTxResolverFn,
  type Rule43ContractTxProbeFn,
  type Rule43SuppressedProbeFn,
} from "../rule4-causal-precision-replay.js";
import {
  computeTouchedEngineFingerprint,
  productionPoolLogScopes,
} from "../venues/production-pool-log-scopes.js";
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
import {
  loadOrFetchWitnessTxAndReceipt,
  prepareAndRunAnvilWitnessSession,
} from "../witness-replay/witness-replay-runner.js";
import { normalizePhysicalAsset } from "../live-conversion-physics.mjs";
import { runPhysicalParityParquetScan, type PhysicalSelectorCensusEntry } from "../selector-parity-physical-exclusion.js";
import {
  batchMulticall3Aggregate3,
  rawBlockTxToSimulateCall,
} from "../simulator/acceptance-batch-rpc.js";
import { buildPrefixReplayBlockOverrides, PREFIX_REPLAY_DEFAULT_CALL_GAS } from "../simulator/prefix-replay.js";
import {
  createNodeFundingCache,
  loadNodeFundingCacheFromFile,
  NodeInputFunding,
  saveNodeFundingCacheToFile,
} from "../simulator/node-input-funding.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import { runIncrementalExport, streamJsonArray } from "../sql-incremental-window-cli.js";
import { assertReadyInputContainedInRoot } from "../sql-live-intake.js";
import { sqlSourceTemplateVariantId } from "../sql-trial-variant.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import {
  defaultProgramBindingStore,
  SelectorProgramBindingStore,
  withProgramBindingStore,
} from "../venues/selector-program-bindings.js";
import {
  selectExecutionPrograms,
  type SelectedExecutionProgram,
} from "../venues/selector-program-role.js";
import {
  compileProductionCandidateLegs,
  compileProductionDirectCandidateLegsSync,
  ProductionCompilerWiringError,
} from "../execution/production-leg-compiler.js";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import {
  normalizeSelectorNativeExecutionDefinition,
  selectorNativeFamilyId,
  selectorNativeProgramKey,
  type SelectorNativeExecutionDefinition,
} from "../venues/selector-native-definition.js";
import { compileSelectorNativeClaimFamily } from "../venues/selector-native-claim.js";
import {
  normalizeSelectorNativeCreditDefinition,
  sqlExecutionDefinitionForModule,
} from "../venues/selector-native-credit-definition.js";
import { createNodeStrictSourceSimulation } from "../node-strict-source-simulation.js";
import type { AdapterRequest, AdapterRequestResult } from "../venues/adapter-request-program.js";
import { issueDirectSelectorSourceIdentity, readSelectorSourceIdentity, type SelectorSourceIdentity } from "../venues/selector-source-identity.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const listenerDir = resolve(__dirname, "../../..");
const defaultVenuesRoot = resolve(listenerDir, "src/searcher/venues/selector-native");
const ERC20_BAL_IFACE = new Interface(["function balanceOf(address) view returns (uint256)"]);
const ERC20_TRANSFER_IFACE = new Interface(["function transfer(address to, uint256 amount) returns (bool)"]);
const MULTICALL3_ADDRESS = "0xca11bde05977b3631167028862be2a173976ca11";
const MULTICALL3_IFACE = new Interface(["function getEthBalance(address) view returns (uint256)"]);
const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

type LiveSqlModules = {
  readonly loadLiveSqlTables: typeof import("../sql-live-tables.js").loadLiveSqlTables;
  readonly sqlSelectorModules: typeof import("../sql-edge-live-producer.js").sqlSelectorModules;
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
    const [tablesMod, producerMod] = await Promise.all([
      import("../sql-live-tables.js"),
      import("../sql-edge-live-producer.js"),
    ]);
    return await fn({
      loadLiveSqlTables: tablesMod.loadLiveSqlTables,
      sqlSelectorModules: producerMod.sqlSelectorModules,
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
  readonly blockNumber?: number;
  readonly transactionIndex?: number;
}

export interface AcceptanceTableBundle {
  readonly anchorBlock: number;
  readonly anchorBlockHash: string;
  readonly updatedAtMs: number;
  readonly refreshedTables: boolean;
  readonly reusedTables: boolean;
  readonly edges: readonly SqlPriceEdge[];
  readonly deltaNewEdgeIds?: ReadonlySet<string>;
  readonly upstreamWitnesses?: ReadonlyMap<string, UpstreamWitnessExample>;
  readonly getUpstreamWitnesses?: () => Promise<ReadonlyMap<string, UpstreamWitnessExample>>;
  readonly txCountsBySelector: ReadonlyMap<string, PhysicalSelectorCensusEntry>;
  readonly allSelectorCensus?: AllSelectorCensusDocument | null;
  readonly continuation: OfflineContinuationSnapshot;
  readonly selectorDefinitions: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  readonly programBindings: SelectorProgramBindingStore;
  readonly exclusionStore: QuotedEdgeExclusionStore;
  readonly witnessSourceStore?: WitnessSourceStore;
  readonly classifier?: OnChainClassifier;
  readonly swapTableSha256?: string;
  readonly swapWindowFromBlock?: number;
  readonly swapWindowToBlock?: number;
  readonly edgesDir?: string;
  readonly parquetStoreUri?: string;
  readonly destroy?: () => void | Promise<void>;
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
  readonly compilerFingerprint?: string;
  readonly selector: string;
  readonly programKey: string;
  readonly programId: string;
  readonly verifiedAtMs: number;
  readonly passed: boolean;
  readonly witnessTxHash: string | null;
  readonly preStateExactMatch: boolean;
  readonly postVictimBackrunOk: boolean;
  readonly verifiedBranchIds?: readonly string[];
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

export function loadFamilyDefinitionFromDisk(family: AdaptedSelectorFamilyInfo): SelectorNativeExecutionDefinition {
  const defPath = join(family.familyDir, `selector-${family.selector.slice(2)}.json`);
  const parsed = JSON.parse(readFileSync(defPath, "utf8")) as Record<string, unknown>;
  if (parsed.domain === "credit") {
    return sqlExecutionDefinitionForModule(normalizeSelectorNativeCreditDefinition(parsed));
  }
  const execSrcPath = join(family.familyDir, "execution.source.json");
  if (existsSync(execSrcPath)) {
    const discoveryRulePath = join(family.familyDir, "edge-discovery.json");
    const directStateHash = (parsed.directState as { discoveryRuleHash?: unknown } | undefined)?.discoveryRuleHash;
    const discoveryRuleHash =
      typeof directStateHash === "string"
        ? directStateHash
        : existsSync(discoveryRulePath)
          ? sha256Hex(readFileSync(discoveryRulePath))
          : "a".repeat(64);
    const compiled = compileSelectorFamilyDirectorySync(family.familyDir, discoveryRuleHash);
    const hasCompiledIdentity =
      Array.isArray(compiled.programs) &&
      (compiled.programs as Array<Record<string, unknown>>).some((p) => p?.type === "independentIdentity");
    const fallbackIdentities =
      !hasCompiledIdentity && Array.isArray(parsed.programs)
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
    if (mod?.definition) {
      if (mod.definition.domain === "credit") {
        out.set(family.selector, sqlExecutionDefinitionForModule(mod.definition));
        continue;
      }
      if ("programs" in mod.definition) {
        out.set(family.selector, mod.definition as unknown as SelectorNativeExecutionDefinition);
        continue;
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

interface UpstreamWitnessIndexHeader {
  readonly format: "upstream-witness-index/v1";
  readonly edgesSize: number;
  readonly edgesMtimeMs: number;
}

export async function loadUpstreamWitnessMap(edgesDir: string): Promise<Map<string, UpstreamWitnessExample>> {
  const out = new Map<string, UpstreamWitnessExample>();
  const upstreamPath = join(edgesDir, "upstream/edges.json");
  if (!existsSync(upstreamPath)) return out;
  const edgesStat = statSync(upstreamPath);
  const indexPath = join(edgesDir, "upstream/witness-index.ndjson.gz");
  if (existsSync(indexPath)) {
    try {
      const lines = gunzipSync(readFileSync(indexPath)).toString("utf8").split("\n");
      const header = lines[0] ? (JSON.parse(lines[0]) as Partial<UpstreamWitnessIndexHeader>) : null;
      if (
        header?.format === "upstream-witness-index/v1" &&
        header.edgesSize === edgesStat.size &&
        header.edgesMtimeMs === Math.trunc(edgesStat.mtimeMs)
      ) {
        for (let i = 1; i < lines.length; i++) {
          const line = lines[i];
          if (!line) continue;
          const tuple = JSON.parse(line) as [
            string,
            string,
            string,
            string?,
            string?,
            string?,
            (number | null)?,
            (number | null)?,
          ];
          out.set(tuple[0], {
            txHash: tuple[1],
            callPath: tuple[2],
            ...(tuple[3] ? { amountPayerInRaw: tuple[3] } : {}),
            ...(tuple[4] ? { amountReceivedOutRaw: tuple[4] } : {}),
            ...(tuple[5] ? { amountPoolOutRaw: tuple[5] } : {}),
            ...(typeof tuple[6] === "number" && Number.isSafeInteger(tuple[6]) && tuple[6] >= 0
              ? { blockNumber: tuple[6] }
              : {}),
            ...(typeof tuple[7] === "number" && Number.isSafeInteger(tuple[7]) && tuple[7] >= 0
              ? { transactionIndex: tuple[7] }
              : {}),
          });
        }
        return out;
      }
    } catch {
      out.clear();
    }
  }
  const indexLines: string[] = [
    JSON.stringify({
      format: "upstream-witness-index/v1",
      edgesSize: edgesStat.size,
      edgesMtimeMs: Math.trunc(edgesStat.mtimeMs),
    } satisfies UpstreamWitnessIndexHeader),
  ];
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
      const key = upstreamWitnessKey({
        selector: row.selector,
        poolAddress: row.poolAddress,
        poolId: row.poolId ?? null,
        tokenIn: row.tokenIn,
        tokenOut: row.tokenOut,
      });
      const entry: UpstreamWitnessExample = {
        txHash: ex.txHash.toLowerCase(),
        callPath: typeof ex.callPath === "string" ? ex.callPath : "",
        ...(typeof ex.amountPayerInRaw === "string" ? { amountPayerInRaw: ex.amountPayerInRaw } : {}),
        ...(typeof ex.amountReceivedOutRaw === "string" ? { amountReceivedOutRaw: ex.amountReceivedOutRaw } : {}),
        ...(typeof ex.amountPoolOutRaw === "string" ? { amountPoolOutRaw: ex.amountPoolOutRaw } : {}),
        ...(typeof ex.blockNumber === "number" && Number.isSafeInteger(ex.blockNumber) && ex.blockNumber >= 0
          ? { blockNumber: ex.blockNumber }
          : {}),
        ...(typeof ex.transactionIndex === "number" &&
        Number.isSafeInteger(ex.transactionIndex) &&
        ex.transactionIndex >= 0
          ? { transactionIndex: ex.transactionIndex }
          : {}),
      };
      out.set(key, entry);
      indexLines.push(
        JSON.stringify([
          key,
          entry.txHash,
          entry.callPath,
          entry.amountPayerInRaw ?? "",
          entry.amountReceivedOutRaw ?? "",
          entry.amountPoolOutRaw ?? "",
          ...(entry.blockNumber !== undefined || entry.transactionIndex !== undefined
            ? [entry.blockNumber ?? null, entry.transactionIndex ?? null]
            : []),
        ]),
      );
    }
  }
  try {
    const tmp = `${indexPath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, gzipSync(Buffer.from(indexLines.join("\n") + "\n", "utf8")));
    renameSync(tmp, indexPath);
  } catch {
    // Non-fatal on read-only fixtures
  }
  return out;
}

export interface FunnelBaselineStateFile {
  readonly format: "funnel-baseline-state/v1";
  readonly anchorBlock: number;
  readonly anchorBlockHash: string;
  readonly unquotedEdgeIdsBySelector: Readonly<Record<string, readonly string[]>>;
}

function readFunnelBaselineState(
  pricesDir: string,
  anchorBlock: number,
  anchorBlockHash: string,
): FunnelBaselineStateFile | null {
  const filePath = join(pricesDir, "funnel-baseline-state.json.gz");
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(gunzipSync(readFileSync(filePath)).toString("utf8")) as Partial<FunnelBaselineStateFile>;
    if (
      parsed?.format === "funnel-baseline-state/v1" &&
      parsed.anchorBlock === anchorBlock &&
      typeof parsed.anchorBlockHash === "string" &&
      parsed.anchorBlockHash.toLowerCase() === anchorBlockHash.toLowerCase() &&
      parsed.unquotedEdgeIdsBySelector &&
      typeof parsed.unquotedEdgeIdsBySelector === "object"
    ) {
      return parsed as FunnelBaselineStateFile;
    }
  } catch {
    return null;
  }
  return null;
}

function writeFunnelBaselineState(pricesDir: string, state: FunnelBaselineStateFile): void {
  mkdirSync(pricesDir, { recursive: true });
  const filePath = join(pricesDir, "funnel-baseline-state.json.gz");
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, gzipSync(Buffer.from(JSON.stringify(state), "utf8")));
  renameSync(tmp, filePath);
}

function loadTxCountsMap(txCountsPath: string): Map<string, PhysicalSelectorCensusEntry> {
  const raw = JSON.parse(readFileSync(txCountsPath, "utf8")) as Record<string, PhysicalSelectorCensusEntry>;
  const out = new Map<string, PhysicalSelectorCensusEntry>();
  for (const [sel, entry] of Object.entries(raw)) {
    out.set(sel.toLowerCase(), entry);
  }
  return out;
}

async function loadVerifiedAcceptanceSqlTables(
  edgesDir: string,
  liveModules: LiveSqlModules,
) {
  const sqlInputPath = join(edgesDir, "sql-live-input.json");
  assertReadyInputContainedInRoot(sqlInputPath, edgesDir);
  const sqlPin = sha256Hex(readFileSync(sqlInputPath));
  const loaded = await liveModules.loadLiveSqlTables(sqlInputPath, sqlPin);
  const countsPath = join(edgesDir, "selector-tx-counts.json");
  assert(existsSync(countsPath), `missing selector-tx-counts.json at ${edgesDir}`);
  return {
    ...loaded,
    sqlInputPath,
    sqlPin,
    txCountsBySelector: loadTxCountsMap(countsPath),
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
    maxInputPathHops: snapshot.maxInputPathHops ?? ACCEPTANCE_MAX_INPUT_PATH_HOPS,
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
  for (const file of [
    "sql-live-input.json",
    "fixed-edge-manifest.json",
    "candidate-instances.ndjson.gz",
    "funding.json",
    "claim-manifest.json",
    "claim-instances.ndjson.gz",
  ]) {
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

export const ACCEPTANCE_MAX_INPUT_PATH_HOPS = LIVE_SQL_MAX_INPUT_PATH_HOPS;
export const ACCEPTANCE_STARTUP_REVERT_FILTER_DEFAULT = LIVE_STARTUP_REVERT_FILTER_DEFAULT;
export const ACCEPTANCE_PRICE_TRANSPORT_CAPACITY = LIVE_PRICE_TRANSPORT_CAPACITY;
export const ACCEPTANCE_PRICE_PRODUCER_RESERVED = LIVE_PRICE_PRODUCER_RESERVED;
export const resolveAcceptanceStartupRevertFilter = resolveLiveStartupRevertFilter;
/** The single acceptance run-env value for the startup filter: caller override or the production owner. */
export function acceptanceStartupRevertFilterEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): "0" | "1" {
  const v = env.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER ?? resolveStartupRevertFilterDefault("acceptance");
  if (v !== "0" && v !== "1") throw new Error("SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER must be 0 or 1");
  return v;
}
export { buildPriorTokenEdgesForSnapshotRestore };

function resolveAcceptanceLiveDirs(layout: AcceptanceLayout): {
  readonly dirs: IsolatedRuntimeDirs;
  readonly continuationDir: string;
  readonly startupCacheDir: string;
  readonly emptyStaticBindingsDir: string;
} {
  const dirs = assertIsolatedRuntimeDirs({
    readyDir: resolve(layout.edgesDir),
    stateDir: resolve(join(layout.pricesDir, "live-state")),
    logsDir: resolve(join(layout.root, "logs")),
  });
  return {
    dirs,
    continuationDir: join(dirs.stateDir, "continuation"),
    startupCacheDir: join(dirs.stateDir, "startup-cache"),
    emptyStaticBindingsDir: join(dirs.stateDir, "empty-static-bindings"),
  };
}

function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  chmodSync(dirPath, 0o700);
}

interface WarmedAcceptanceLiveHandle {
  readonly snapshot: EffectiveMidSnapshot;
  readonly openStageBProbeSession: (
    source: CanonicalSource,
    control?: { readonly signal?: AbortSignal; readonly deadlineAtMs?: number },
  ) => Promise<StageBProbeSession>;
  close(): Promise<void>;
}

async function warmAcceptancePricesViaLiveRuntime(input: {
  readonly layout: AcceptanceLayout;
  readonly anchorBlock: number;
  readonly rpcUrl: string;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly programBindings: SelectorProgramBindingStore;
  readonly resumePrices?: boolean;
  readonly computeExtraRefresh?: (restored: EffectiveMidSnapshot) => {
    readonly touchedStateKeys: ReadonlySet<string>;
    readonly requireFreshEdgeIds: ReadonlySet<string>;
  };
}): Promise<WarmedAcceptanceLiveHandle> {
  const { dirs, continuationDir, startupCacheDir, emptyStaticBindingsDir } =
    resolveAcceptanceLiveDirs(input.layout);
  ensurePrivateDir(dirs.logsDir);
  ensurePrivateDir(dirs.stateDir);
  ensurePrivateDir(continuationDir);
  ensurePrivateDir(startupCacheDir);
  ensurePrivateDir(emptyStaticBindingsDir);

  const sqlInputPath = join(dirs.readyDir, "sql-live-input.json");
  const sqlPin = sha256Hex(readFileSync(sqlInputPath));
  const transportCapRaw = Number(process.env.MEV_ACCEPTANCE_PRICE_TRANSPORT_CONCURRENCY ?? "");
  const transportCap =
    Number.isInteger(transportCapRaw) && transportCapRaw >= 8
      ? String(transportCapRaw)
      : process.env.SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY ?? String(LIVE_PRICE_TRANSPORT_CAPACITY);

  const eventsPath = join(dirs.logsDir, "events.jsonl");
  const topologyCachePath = join(dirs.stateDir, "sql-topology-cache.json");
  const prevProcessEnv = new Map<string, string | undefined>();
  const scopedProcessOverrides: Record<string, string> = {
    SEARCHER_DRY_RUN: "1",
    SEARCHER_SUBMIT: "0",
    SEARCHER_BLOCKSCAN_SUBMIT: "0",
    SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD:
      process.env.SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD ?? "eth_simulateV1",
    SEARCHER_STARTUP_BATCH_PROBE: process.env.SEARCHER_STARTUP_BATCH_PROBE ?? "1",
    SEARCHER_STARTUP_BATCH_BULK_MODE:
      process.env.SEARCHER_STARTUP_BATCH_BULK_MODE ?? "1",
    SEARCHER_ACCEPTANCE_SKIP_CANONICAL_FENCE:
      process.env.SEARCHER_ACCEPTANCE_SKIP_CANONICAL_FENCE ?? "1",
    SEARCHER_NODE_FUNDING_PROCESS_SLOT_CACHE:
      process.env.SEARCHER_NODE_FUNDING_PROCESS_SLOT_CACHE ?? "1",
    SEARCHER_BLOCKSCAN_STARTUP_RPC_BATCH_SIZE:
      process.env.SEARCHER_BLOCKSCAN_STARTUP_RPC_BATCH_SIZE ?? "256",
    SEARCHER_BLOCKSCAN_STARTUP_RPC_BATCH_CONCURRENCY:
      process.env.SEARCHER_BLOCKSCAN_STARTUP_RPC_BATCH_CONCURRENCY ?? "16",
    SEARCHER_EVENTS_PATH: eventsPath,
    SEARCHER_SQL_TOPOLOGY_CACHE_FILE: topologyCachePath,
  };
  for (const [k, v] of Object.entries(scopedProcessOverrides)) {
    prevProcessEnv.set(k, process.env[k]);
    process.env[k] = v;
  }

  const stateBatchConc = Number(process.env.SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY ?? "8");
  const defaultExactBatchConc = Number(
    process.env.SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY ?? "36",
  );
  const exactBatchConc = String(
    Math.max(defaultExactBatchConc, Math.max(1, Number(transportCap) - stateBatchConc)),
  );

  const runEnv: NodeJS.ProcessEnv = {
    ...process.env,
    SEARCHER_DRY_RUN: "1",
    SEARCHER_SUBMIT: "0",
    SEARCHER_BLOCKSCAN_SUBMIT: "0",
    SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE: "1",
    SEARCHER_ENABLE_BLOCK_SCAN: "1",
    SEARCHER_LIVE_BACKEND: process.env.SEARCHER_LIVE_BACKEND ?? "rpc",
    SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND:
      process.env.SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND ?? "typescript",
    SEARCHER_BLOCKSCAN_ENUMERATION_METHOD:
      process.env.SEARCHER_BLOCKSCAN_ENUMERATION_METHOD ?? "joint-dfs",
    SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD:
      process.env.SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD ?? "eth_simulateV1",
    SEARCHER_EAGER_STATE_BACKEND: process.env.SEARCHER_EAGER_STATE_BACKEND ?? "0",
    SEARCHER_BLOCKSCAN_EAGER_STATE_BACKEND:
      process.env.SEARCHER_BLOCKSCAN_EAGER_STATE_BACKEND ?? "0",
    SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY: String(stateBatchConc),
    SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY: exactBatchConc,
    SEARCHER_BLOCKSCAN_SINGLE_FUNDING_ENABLED:
      process.env.SEARCHER_BLOCKSCAN_SINGLE_FUNDING_ENABLED ?? "1",
    SEARCHER_BLOCKSCAN_ACTIVITY_MODE: process.env.SEARCHER_BLOCKSCAN_ACTIVITY_MODE ?? "logs",
    SEARCHER_RPC_THROTTLE_RETRIES_AT_ONE:
      process.env.SEARCHER_RPC_THROTTLE_RETRIES_AT_ONE ?? "20",
    SEARCHER_RPC_THROTTLE_MAX_DELAY_MS:
      process.env.SEARCHER_RPC_THROTTLE_MAX_DELAY_MS ?? "8000",
    SEARCHER_READY_ROOT: dirs.readyDir,
    SEARCHER_SQL_LIVE_INPUT_PATH: sqlInputPath,
    SEARCHER_SQL_LIVE_INPUT_SHA256: sqlPin,
    SEARCHER_DISCOVERY_TO_BLOCK: String(input.anchorBlock),
    SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: acceptanceStartupRevertFilterEnv(process.env),
    SEARCHER_BLOCKSCAN_STARTUP_PREWARM_BUDGET_MS:
      process.env.SEARCHER_BLOCKSCAN_STARTUP_PREWARM_BUDGET_MS ?? String(120 * 60 * 1000),
    SEARCHER_BLOCKSCAN_STARTUP_CATCHUP_SOURCE: "rpc",
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR: continuationDir,
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: input.resumePrices ? "1" : "0",
    SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR: startupCacheDir,
    SEARCHER_STARTUP_BATCH_BULK_MODE: process.env.SEARCHER_STARTUP_BATCH_BULK_MODE ?? "1",
    SEARCHER_ACCEPTANCE_SKIP_CANONICAL_FENCE: process.env.SEARCHER_ACCEPTANCE_SKIP_CANONICAL_FENCE ?? "1",
    SEARCHER_NODE_FUNDING_PROCESS_SLOT_CACHE: process.env.SEARCHER_NODE_FUNDING_PROCESS_SLOT_CACHE ?? "1",
    SEARCHER_SQL_TOPOLOGY_CACHE_FILE: topologyCachePath,
    SEARCHER_EVENTS_PATH: eventsPath,
    SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH: join(dirs.logsDir, "routes.jsonl"),
    SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH: join(dirs.logsDir, "sim-reverts.jsonl"),
    SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY: transportCap,
    SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT:
      process.env.SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT ?? "0.02",
  };
  delete runEnv.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH;
  delete runEnv.SEARCHER_SQL_NATIVE_RESUME_REVIEW;
  delete runEnv.SEARCHER_SQL_NATIVE_RESUME_REVIEW_SHA256;

  const restoreScopedEnv = () => {
    for (const [k, v] of prevProcessEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  return withProgramBindingStore(input.programBindings, async () => {
    const provider = createGzipJsonRpcProvider(input.rpcUrl);
    const origSend = provider._send.bind(provider);
    provider._send = (payload) => {
      recordAlchemyJsonRpcPayload(payload, input.rpcUrl);
      return origSend(payload);
    };
    const wallet = new VoidSigner(getAddress(input.transactionOrigin), provider);
    const defaultGasUsed = 12_000_000;
    const atomicPolicy = resolveBlockScanAtomicPolicy(runEnv);
    const bundleRouter = createBundleRouter({
      dryRun: true,
      enforceDryRunEconomics: true,
      wallet,
      provider,
      botvmAddress: getAddress(input.executor),
      defaultGasUsed,
      bribePaymentMode: atomicPolicy.bribePaymentMode,
    });
    const submissionCoordinator = new SubmissionCoordinator({ blockscanPreemptMarginBps: 0 });
    const profitTokenValuation = createProfitTokenValuation();
    const sharedPlanner = new TemplatePlanner();
    sharedPlanner.setProfitTokenValuation(profitTokenValuation);
    const eventContext = initEvents(eventsPath);
    const runtimeAbort = new AbortController();
    let shuttingDown = false;
    let fatalReason: unknown = null;
    const requestRuntimeStop = Object.freeze({
      fatal(reason: { readonly kind: string }): void {
        shuttingDown = true;
        fatalReason ??= new Error(`simulation fatal: ${reason.kind}`);
        if (!runtimeAbort.signal.aborted) runtimeAbort.abort(fatalReason);
      },
      installDrain(): void {},
      shutdown(): void {
        shuttingDown = true;
        if (!runtimeAbort.signal.aborted) runtimeAbort.abort(new Error("acceptance warm shutdown"));
      },
      fail(error: Error): void {
        shuttingDown = true;
        fatalReason ??= error;
        if (!runtimeAbort.signal.aborted) runtimeAbort.abort(error);
      },
    });

    let productionRuntime: ProductionRuntime | undefined;
    try {
      const codeRootResolution = resolveRuntimeCodeRoot({
        mode: "workspace",
        workspaceListenerRoot: resolve(dirname(fileURLToPath(import.meta.url)), "../../.."),
      });
      productionRuntime = await createProductionRuntime({
        provenance: Object.freeze({
          hostKind: "acceptance",
          sourceMode: "workspace",
          codeRoot: codeRootResolution.codeRoot,
          diagnosticOverrides: Object.freeze([]),
        }),
        blockScan: {
          env: runEnv,
          dirs,
          provider,
          rpcUrl: input.rpcUrl,
          botvmAddress: input.executor,
          walletAddress: wallet.address,
          defaultGasUsed,
          atomicPolicy,
          profitTokenValuation,
          sharedPlanner,
          bundleRouter,
          submissionCoordinator,
          eventContext,
          runtimeAbort,
          requestRuntimeStop,
          onSimulationFatal: (reason) => requestRuntimeStop.fatal(reason),
          isShuttingDown: () => shuttingDown,
          discoveryAnchorBlock: input.anchorBlock,
          allowDiscoveryWindowAfterAnchor: true,
          historicalReadOnly: true,
          dryRunRecordOnly: true,
          priceWarmOnly: true,
          admitCandidateSelectors: true,
          ...(input.computeExtraRefresh ? { computeExtraRefresh: input.computeExtraRefresh } : {}),
        },
      });
      const warmSummary = await productionRuntime.warm(input.anchorBlock);
      if (fatalReason) throw fatalReason;
      for (const legacyFile of [
        input.layout.effectiveSnapshotFile,
        input.layout.effectiveReplayFile,
        join(input.layout.pricesDir, "effective-preflight.v8"),
      ]) {
        rmSync(legacyFile, { force: true });
      }
      const activeProductionRuntime = productionRuntime;
      const activeRuntime = productionRuntime.blockScanRuntime;
      let closed = false;
      return {
        snapshot: warmSummary.effectiveSnapshot,
        openStageBProbeSession: (source, control) =>
          withProgramBindingStore(input.programBindings, () =>
            activeRuntime.openStageBProbeSession(source, control),
          ),
        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          shuttingDown = true;
          if (!runtimeAbort.signal.aborted) runtimeAbort.abort(new Error("acceptance finished"));
          try {
            await activeProductionRuntime.shutdown().catch(() => {});
            provider.destroy();
          } finally {
            restoreScopedEnv();
          }
        },
      };
    } catch (err) {
      shuttingDown = true;
      if (!runtimeAbort.signal.aborted) runtimeAbort.abort(err);
      await productionRuntime?.shutdown().catch(() => {});
      provider.destroy();
      restoreScopedEnv();
      throw err;
    }
  });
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
    const rpc = createGzipJsonRpcProvider(rpcUrl);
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
                  sharedGate3FundingCache,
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

export const defaultAcceptanceTableProvider: AcceptanceTableProvider = {
  async loadExistingTables(input) {
    return withLiveSqlProducerModules(input.families, async (liveModules) => {
      const discoveryChanged = input.discoveryChangedSelectors ?? [];
      const pricingChanged = input.pricingChangedSelectors ?? input.changedSelectors;
      let updatedAtMs = input.meta.updatedAtMs;
      let metaDirty = false;

      const adaptedSelectorSet = new Set(input.families.map((f) => f.selector.toLowerCase()));
      let priorEdgeIdSet: Set<string> | null = null;
      if (existsSync(join(input.layout.edgesDir, "upstream/manifest.json"))) {
        const parquetStoreUri = input.parquetStoreUri ?? DEFAULT_PARQUET_STORE_URI;
        const priorUpstreamManifest = JSON.parse(
          readFileSync(join(input.layout.edgesDir, "upstream/manifest.json"), "utf8"),
        ) as { window: Parameters<typeof runIncrementalExport>[0]["targetWindow"] };
        let targetWindow = priorUpstreamManifest.window;
        let hasParquetDelta = false;
        const canCheckParquetStore =
          input.currentHead > priorUpstreamManifest.window.toBlock &&
          (parquetStoreUri.startsWith("gs://")
            ? input.rpcUrl !== undefined
            : existsSync(join(parquetStoreUri, "manifest.json")));
        if (canCheckParquetStore) {
          const parquetManifest = await readParquetStoreManifest(parquetStoreUri).catch(() => null);
          if (parquetManifest && parquetManifest.window.fromBlock <= priorUpstreamManifest.window.fromBlock) {
            const effectiveToBlock = Math.min(input.currentHead, parquetManifest.window.toBlock);
            if (effectiveToBlock > priorUpstreamManifest.window.toBlock) {
              targetWindow = await resolveTraceWindowFromParquetStore({
                storeUri: parquetStoreUri,
                fromBlock: priorUpstreamManifest.window.fromBlock,
                toBlock: effectiveToBlock,
                manifest: parquetManifest,
              });
              hasParquetDelta = true;
            }
          }
        }

        if (discoveryChanged.length > 0 || hasParquetDelta) {
          if (hasParquetDelta && discoveryChanged.length === 0) {
            const priorVerified = await loadVerifiedAcceptanceSqlTables(input.layout.edgesDir, liveModules);
            priorEdgeIdSet = new Set(
              priorVerified.edges
                .filter((e) => adaptedSelectorSet.has(e.selector.toLowerCase()))
                .map((e) => e.candidateInstanceKey),
            );
          }
          const stageDir = join(input.layout.root, "tables", `edges.inc.${process.pid}`);
          rmSync(stageDir, { recursive: true, force: true });
          if (hasParquetDelta && discoveryChanged.length > 0) {
            console.error(
              `[accept/gate1-inc] Parquet source advanced (${priorUpstreamManifest.window.toBlock} -> ${targetWindow.toBlock}) + discoveryHash changed for ${discoveryChanged.length} family(s) [${discoveryChanged.join(", ")}] -> running incremental delta + changed-selector export...`,
            );
          } else if (hasParquetDelta) {
            console.error(
              `[accept/gate1-inc] Parquet source advanced (${priorUpstreamManifest.window.toBlock} -> ${targetWindow.toBlock}) with 0 discoveryHash changes -> scanning delta blocks ONLY...`,
            );
          } else {
            console.error(
              `[accept/gate1-inc] Gate 1 discoveryHash missing/changed for ${discoveryChanged.length} family(s) [${discoveryChanged.join(", ")}] -> scanning only changed selectors...`,
            );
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
              priorExportDir: input.layout.edgesDir,
              outDir: stageDir,
              targetWindow,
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
      }

      const verifiedTables = await loadVerifiedAcceptanceSqlTables(input.layout.edgesDir, liveModules);
      const edges = verifiedTables.edges.filter((e) => adaptedSelectorSet.has(e.selector.toLowerCase()));
      const deltaNewEdgeIds =
        priorEdgeIdSet !== null
          ? new Set(edges.filter((e) => !priorEdgeIdSet!.has(e.candidateInstanceKey)).map((e) => e.candidateInstanceKey))
          : undefined;
      const txCountsBySelector = verifiedTables.txCountsBySelector;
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
      const fundingAssets = verifiedTables.fundingAssets;
      const fundingTableSha256 = verifiedTables.fundingTableSha256;
      const { continuationDir: liveContinuationDir, dirs: liveDirs } = resolveAcceptanceLiveDirs(input.layout);
      const prevTopologyCacheFile = process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE;
      process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = join(liveDirs.stateDir, "sql-topology-cache.json");
      let restoredTopologyEnv = false;
      const restoreTopologyEnv = () => {
        if (restoredTopologyEnv) return;
        restoredTopologyEnv = true;
        if (prevTopologyCacheFile === undefined) delete process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE;
        else process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = prevTopologyCacheFile;
      };
      let warmedLive: WarmedAcceptanceLiveHandle | undefined;
      let rpcCtx: Awaited<ReturnType<typeof createRpcOnChainClassifier>> | undefined;
      const changedSet = new Set(pricingChanged.map((s) => s.toLowerCase()));
      // Test-specific failed-Gate-2 self-healing hook only; new/changed/downstream/dead-edge
      // reconciliation is owned directly by the shared Live L1 substrate (`reconcileEffectiveMidSnapshotToReady`).
      const computeGate2HealRefreshForSnapshot = (snapshot: EffectiveMidSnapshot) => {
        const isExcludedFn = (e: SqlPriceEdge): boolean => {
          const def = selectorDefinitions.get(e.selector.toLowerCase());
          return def
            ? Boolean(
                exclusionStore.getValidExclusion(def, e.candidateInstanceKey, {
                  maxAgeBlocks: ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
                  currentBlock: snapshot.source.number,
                }),
              )
            : false;
        };
        const requireFreshEdgeIds = new Set<string>();
        const priorReceiptForPriceHeal = readAcceptanceReceipt(input.layout.receiptFile);
        if (priorReceiptForPriceHeal && priorReceiptForPriceHeal.tableAnchorBlock === snapshot.source.number) {
          const g2FailedSels = new Set<string>();
          for (const [sel, rec] of Object.entries(priorReceiptForPriceHeal.families)) {
            if (rec.metrics.effectiveQuotedPct !== null && rec.metrics.effectiveQuotedPct < ACCEPTANCE_GATE2_MIN_QUOTED_PCT) {
              g2FailedSels.add(sel.toLowerCase());
            }
          }
          if (g2FailedSels.size > 0) {
            const starvedTokens = new Set<string>();
            for (const e of edges) {
              if (!g2FailedSels.has(e.selector.toLowerCase()) || isExcludedFn(e)) continue;
              const r = snapshot.rows.get(e.candidateInstanceKey);
              if (
                r &&
                ((r.status === "unsupported" && r.amountIn !== null) || r.status === "missing-valuation")
              ) {
                requireFreshEdgeIds.add(e.candidateInstanceKey);
                if (r.status === "missing-valuation") {
                  starvedTokens.add(e.tokenIn.toLowerCase());
                }
              }
            }
            if (starvedTokens.size > 0) {
              for (const e of edges) {
                if (isExcludedFn(e) || !starvedTokens.has(e.tokenOut.toLowerCase())) continue;
                const r = snapshot.rows.get(e.candidateInstanceKey);
                if (r && r.status === "unsupported" && r.amountIn !== null) {
                  requireFreshEdgeIds.add(e.candidateInstanceKey);
                }
              }
            }
          }
        }
        return {
          touchedStateKeys: new Set<string>(),
          requireFreshEdgeIds,
        };
      };

      const countEdgeSetDiff = (snapshot: EffectiveMidSnapshot | undefined): { newEdgeCount: number; removedEdgeCount: number } => {
        if (!snapshot) return { newEdgeCount: edges.length, removedEdgeCount: 0 };
        let newEdgeCount = 0;
        for (const e of edges) {
          if (!snapshot.rows.has(e.candidateInstanceKey)) newEdgeCount++;
        }
        let removedEdgeCount = 0;
        for (const id of snapshot.rows.keys()) {
          if (!edgeById.has(id)) removedEdgeCount++;
        }
        return { newEdgeCount, removedEdgeCount };
      };

      try {
        if (input.meta.pricingHashVersion !== PRICING_HASH_SCHEMA_VERSION) {
          metaDirty = true;
        }

        if (existsSync(join(liveContinuationDir, "current.bin"))) {
          const offlineCont = loadContinuationSnapshotOffline(liveContinuationDir, edgeById);
          const effSnap = offlineCont.effectiveSnapshot;
          const edgeDiff = countEdgeSetDiff(effSnap);
          const healRefresh = effSnap ? computeGate2HealRefreshForSnapshot(effSnap) : null;
          const needsReprice =
            changedSet.size > 0 ||
            edgeDiff.newEdgeCount > 0 ||
            edgeDiff.removedEdgeCount > 0 ||
            (healRefresh !== null && healRefresh.requireFreshEdgeIds.size > 0);
          if (needsReprice && input.rpcUrl && fundingAssets.length > 0) {
            console.error(
              `[accept/gate2-inc] Gate 2 pricingHash missing/changed for ${pricingChanged.length} family(s) [${pricingChanged.join(", ")}] ` +
                `(newEdges=${edgeDiff.newEdgeCount}, removedEdges=${edgeDiff.removedEdgeCount}, ` +
                `healEdges=${healRefresh?.requireFreshEdgeIds.size ?? 0}) ` +
                `-> resuming Live runtime via L1 reconciliation at anchor ${offlineCont.source.number}...`,
            );
            try {
              warmedLive = await warmAcceptancePricesViaLiveRuntime({
                layout: input.layout,
                anchorBlock: offlineCont.source.number,
                rpcUrl: input.rpcUrl,
                executor: input.executor,
                transactionOrigin: input.transactionOrigin,
                programBindings,
                resumePrices: true,
                ...(healRefresh && healRefresh.requireFreshEdgeIds.size > 0
                  ? { computeExtraRefresh: (restored) => computeGate2HealRefreshForSnapshot(restored) }
                  : {}),
              });
            } catch (resumeErr) {
              if (!(resumeErr instanceof ContinuationMismatchError)) throw resumeErr;
              console.error(
                `[accept/gate2-inc] L0/lag continuation mismatch (${resumeErr.reason}); rebuilding acceptance price baseline cleanly at anchor ${offlineCont.source.number}...`,
              );
              warmedLive = await warmAcceptancePricesViaLiveRuntime({
                layout: input.layout,
                anchorBlock: offlineCont.source.number,
                rpcUrl: input.rpcUrl,
                executor: input.executor,
                transactionOrigin: input.transactionOrigin,
                programBindings,
                resumePrices: false,
              });
            }
            continuation = continuationToQuotedRows(warmedLive.snapshot, edgeById);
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
            continuation = offlineCont;
          }
        } else if (existsSync(input.layout.effectiveSnapshotFile) && existsSync(input.layout.effectiveReplayFile)) {
          const snapshot = readChecksummedV8<EffectiveMidSnapshot>(input.layout.effectiveSnapshotFile);
          const replayState = readChecksummedV8<EffectiveMidReplayState>(input.layout.effectiveReplayFile);
          const priorTokenEdges = buildPriorTokenEdgesForSnapshotRestore(
            snapshot,
            replayState,
            edgeById,
            (sel) => liveModules.sqlSelectorModules.get(sel)?.definition.domain === "credit",
          );
          restoreEffectiveMidReplayState(snapshot, replayState, priorTokenEdges, WETH_ADDRESS);
          const edgeDiff = countEdgeSetDiff(snapshot);
          const healRefresh = computeGate2HealRefreshForSnapshot(snapshot);
          if (
            (healRefresh.requireFreshEdgeIds.size > 0 || edgeDiff.newEdgeCount > 0 || edgeDiff.removedEdgeCount > 0 || changedSet.size > 0) &&
            input.rpcUrl &&
            fundingAssets.length > 0
          ) {
            console.error(
              `[accept/gate2-inc] Migrating legacy .v8 price snapshot to Live continuation store at anchor ${snapshot.source.number}...`,
            );
            warmedLive = await warmAcceptancePricesViaLiveRuntime({
              layout: input.layout,
              anchorBlock: snapshot.source.number,
              rpcUrl: input.rpcUrl,
              executor: input.executor,
              transactionOrigin: input.transactionOrigin,
              programBindings,
            });
            continuation = continuationToQuotedRows(warmedLive.snapshot, edgeById);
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
            familyDiscoveryHashes:
              process.env.MEV_ACCEPTANCE_REUSE_EDGES === "1" && input.meta.familyDiscoveryHashes
                ? input.meta.familyDiscoveryHashes
                : Object.fromEntries(input.families.map((f) => [f.selector, f.discoveryHash])),
            familyPricingHashes: Object.fromEntries(input.families.map((f) => [f.selector, f.pricingHash])),
            pricingHashVersion: PRICING_HASH_SCHEMA_VERSION,
          } satisfies AcceptanceTableMeta);
        }

        let witnessMapPromise: Promise<Map<string, UpstreamWitnessExample>> | undefined;
        const getUpstreamWitnesses = (): Promise<ReadonlyMap<string, UpstreamWitnessExample>> => {
          if (!witnessMapPromise) {
            witnessMapPromise = loadUpstreamWitnessMap(input.layout.edgesDir);
          }
          return witnessMapPromise;
        };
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
              getUpstreamWitnesses,
              runHistoricalBackrun: createHistoricalBackrunProbe(input.rpcUrl!, input.executor, input.transactionOrigin, witnessSourceStore),
              fundingAssets,
              fundingTableSha256,
              fundingCache: sharedGate3FundingCache,
              witnessSourceStore,
              ...(warmedLive ? { openStageBProbeSession: warmedLive.openStageBProbeSession } : {}),
              progress: (m) => console.error(`[accept/funnel-stage] ${m}`),
            }),
          );
        }

        return {
          anchorBlock: input.meta.anchorBlock,
          anchorBlockHash: input.meta.anchorBlockHash,
          updatedAtMs,
          refreshedTables: false,
          reusedTables: true,
          edges,
          ...(deltaNewEdgeIds ? { deltaNewEdgeIds } : {}),
          getUpstreamWitnesses,
          txCountsBySelector,
          continuation,
          selectorDefinitions,
          programBindings,
          exclusionStore,
          witnessSourceStore,
          swapTableSha256: verifiedTables.manifest.edgeSha256,
          swapWindowFromBlock: verifiedTables.manifest.fromBlock,
          swapWindowToBlock: verifiedTables.manifest.toBlock,
          edgesDir: input.layout.edgesDir,
          parquetStoreUri: input.parquetStoreUri ?? DEFAULT_PARQUET_STORE_URI,
          ...(rpcCtx ? { classifier: rpcCtx.classifier } : {}),
          destroy: async () => {
            try {
              rpcCtx?.destroy();
              await warmedLive?.close();
            } finally {
              restoreTopologyEnv();
            }
          },
        };
      } catch (err) {
        try {
          rpcCtx?.destroy();
          await warmedLive?.close().catch(() => {});
        } finally {
          restoreTopologyEnv();
        }
        throw err;
      }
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

      const verifiedTables = await loadVerifiedAcceptanceSqlTables(input.layout.edgesDir, liveModules);
      const manifest = verifiedTables.manifest;
      const edges = verifiedTables.edges.filter((e) => adaptedSelectorSet.has(e.selector.toLowerCase()));
      const fundingAssets = verifiedTables.fundingAssets;
      const fundingTableSha256 = verifiedTables.fundingTableSha256;
      const txCountsBySelector = verifiedTables.txCountsBySelector;
      let buildWitnessMapPromise: Promise<Map<string, UpstreamWitnessExample>> | undefined;
      const getUpstreamWitnesses = (): Promise<ReadonlyMap<string, UpstreamWitnessExample>> => {
        if (!buildWitnessMapPromise) {
          buildWitnessMapPromise = loadUpstreamWitnessMap(input.layout.edgesDir);
        }
        return buildWitnessMapPromise;
      };
      const edgeById = new Map(edges.map((e) => [e.candidateInstanceKey, e]));

      const { dirs: liveDirs } = resolveAcceptanceLiveDirs(input.layout);
      const prevTopologyCacheFile = process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE;
      process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = join(liveDirs.stateDir, "sql-topology-cache.json");
      let restoredTopologyEnv = false;
      const restoreTopologyEnv = () => {
        if (restoredTopologyEnv) return;
        restoredTopologyEnv = true;
        if (prevTopologyCacheFile === undefined) delete process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE;
        else process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = prevTopologyCacheFile;
      };

      let continuation: OfflineContinuationSnapshot;
      let warmedLive: WarmedAcceptanceLiveHandle | undefined;
      let rpcCtx: Awaited<ReturnType<typeof createRpcOnChainClassifier>> | undefined;
      try {
        if (input.seedContinuationDir) {
          continuation = loadContinuationSnapshotOffline(input.seedContinuationDir, edgeById);
          const { continuationDir: targetLiveCont } = resolveAcceptanceLiveDirs(input.layout);
          rmSync(targetLiveCont, { recursive: true, force: true });
          cpSync(input.seedContinuationDir, targetLiveCont, { recursive: true });
          chmodSync(targetLiveCont, 0o700);
          mkdirSync(input.layout.pricesDir, { recursive: true });
          if (existsSync(join(input.seedContinuationDir, "current.bin"))) {
            copyFileSync(join(input.seedContinuationDir, "current.bin"), join(input.layout.pricesDir, "current.bin"));
          }
        } else {
          assert(input.rpcUrl, "price table build without --seed-continuation-dir requires --rpc-url or --rpc-file");
          const priceAnchorBlock = Math.max(manifest.toBlock, input.currentHead);
          const liveContDir = resolveAcceptanceLiveDirs(input.layout).continuationDir;
          const hasExistingJournal = existsSync(join(liveContDir, "current.bin"));
          if (hasExistingJournal) {
            console.error(
              `[accept/prices] Advancing existing acceptance price table via Live runtime L0/L1 catch-up to anchor ${priceAnchorBlock} (${edges.length} edges across ${input.families.length} families)...`,
            );
            try {
              warmedLive = await warmAcceptancePricesViaLiveRuntime({
                layout: input.layout,
                anchorBlock: priceAnchorBlock,
                rpcUrl: input.rpcUrl,
                executor: input.executor,
                transactionOrigin: input.transactionOrigin,
                programBindings,
                resumePrices: true,
              });
            } catch (resumeErr) {
              if (!(resumeErr instanceof ContinuationMismatchError)) throw resumeErr;
              console.error(
                `[accept/prices] L0/lag continuation mismatch (${resumeErr.reason}); falling back to cold isolated price table build at anchor ${priceAnchorBlock}...`,
              );
              warmedLive = await warmAcceptancePricesViaLiveRuntime({
                layout: input.layout,
                anchorBlock: priceAnchorBlock,
                rpcUrl: input.rpcUrl,
                executor: input.executor,
                transactionOrigin: input.transactionOrigin,
                programBindings,
                resumePrices: false,
              });
            }
          } else {
            console.error(
              `[accept/prices] Building cold isolated price table via Live runtime warm(${priceAnchorBlock}) (${edges.length} edges across ${input.families.length} families)...`,
            );
            warmedLive = await warmAcceptancePricesViaLiveRuntime({
              layout: input.layout,
              anchorBlock: priceAnchorBlock,
              rpcUrl: input.rpcUrl,
              executor: input.executor,
              transactionOrigin: input.transactionOrigin,
              programBindings,
              resumePrices: false,
            });
          }
          continuation = continuationToQuotedRows(warmedLive.snapshot, edgeById);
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
              getUpstreamWitnesses,
              runHistoricalBackrun: createHistoricalBackrunProbe(input.rpcUrl!, input.executor, input.transactionOrigin, witnessSourceStore),
              fundingAssets,
              fundingTableSha256,
              fundingCache: sharedGate3FundingCache,
              witnessSourceStore,
              ...(warmedLive ? { openStageBProbeSession: warmedLive.openStageBProbeSession } : {}),
              progress: (m) => console.error(`[accept/funnel-stage] ${m}`),
            }),
          );
        }

        return {
          anchorBlock: continuation.source.number,
          anchorBlockHash: continuation.source.hash,
          updatedAtMs,
          refreshedTables: true,
          reusedTables: false,
          edges,
          getUpstreamWitnesses,
          txCountsBySelector,
          continuation,
          selectorDefinitions,
          programBindings,
          exclusionStore,
          witnessSourceStore,
          swapTableSha256: verifiedTables.manifest.edgeSha256,
          swapWindowFromBlock: verifiedTables.manifest.fromBlock,
          swapWindowToBlock: verifiedTables.manifest.toBlock,
          edgesDir: input.layout.edgesDir,
          parquetStoreUri: input.parquetStoreUri ?? DEFAULT_PARQUET_STORE_URI,
          ...(rpcCtx ? { classifier: rpcCtx.classifier } : {}),
          destroy: async () => {
            try {
              rpcCtx?.destroy();
              await warmedLive?.close();
            } finally {
              restoreTopologyEnv();
            }
          },
        };
      } catch (err) {
        try {
          rpcCtx?.destroy();
          await warmedLive?.close().catch(() => {});
        } finally {
          restoreTopologyEnv();
        }
        throw err;
      }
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
  const { continuationDir: liveContinuationDir } = resolveAcceptanceLiveDirs(input.layout);

  const hasExisting =
    meta !== null &&
    meta.schemaVersion === 1 &&
    existsSync(join(input.layout.edgesDir, "sql-live-input.json")) &&
    existsSync(join(input.layout.edgesDir, "selector-tx-counts.json")) &&
    (existsSync(join(liveContinuationDir, "current.bin")) ||
      existsSync(input.layout.effectiveSnapshotFile) ||
      existsSync(join(input.layout.pricesDir, "current.bin")));

  const within7200 =
    meta !== null &&
    input.currentHead >= meta.anchorBlock &&
    input.currentHead - meta.anchorBlock <= ACCEPTANCE_REFRESH_INTERVAL_BLOCKS;

  if (!input.forceRefreshTables && !input.seedExportDir && hasExisting && within7200 && provider.loadExistingTables) {
    const discoveryChangedSelectors =
      process.env.MEV_ACCEPTANCE_REUSE_EDGES === "1"
        ? []
        : input.families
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
  pinnedBlockHash?: string,
): Promise<SelectorSourceIdentity | undefined> {
  if (
    !definition.directState ||
    sqlSelectorModules.get(edge.selector.toLowerCase())?.definition.domain === "credit"
  ) {
    return undefined;
  }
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
    const rpcBlockRef = pinnedBlockHash ? { blockHash: pinnedBlockHash, requireCanonical: true } : "latest";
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
              const raw: string =
                r.kind === "eth-call"
                  ? pinnedBlockHash
                    ? await provider.send("eth_call", [{ to: r.to, data: r.data }, rpcBlockRef])
                    : await provider.call({ to: r.to, data: r.data, blockTag: "latest" })
                  : r.kind === "get-storage"
                    ? pinnedBlockHash
                      ? await provider.send("eth_getStorageAt", [r.address, r.slot, rpcBlockRef])
                      : await provider.getStorage(r.address, r.slot, "latest")
                    : pinnedBlockHash
                      ? await provider.send("eth_getCode", [r.address, rpcBlockRef])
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

const sharedGate3FundingCache = createNodeFundingCache({ reuseBindingsAcrossBlocks: true });
const gate3FullBlockCache = new Map<number, Record<string, any>>();
const gate3BlockReceiptsCache = new Map<number, readonly any[]>();
const ZERO_ANVIL_MAX_PREFIX_TXS = 220;

export function extractWatchedAddressesForFast5A(edge: SqlPriceEdge): Set<string> {
  const zero = "0x0000000000000000000000000000000000000000";
  const out = new Set<string>();
  for (const addr of [edge.poolAddress, edge.tokenIn, edge.tokenOut]) {
    if (typeof addr === "string" && /^0x[0-9a-fA-F]{40}$/.test(addr) && addr.toLowerCase() !== zero) {
      out.add(addr.toLowerCase());
    }
  }
  if (typeof edge.hookData === "string" && /^0x[0-9a-fA-F]{64,}$/.test(edge.hookData)) {
    const raw = edge.hookData.slice(2).toLowerCase();
    for (let i = 0; i + 64 <= raw.length; i += 64) {
      const word = raw.slice(i, i + 64);
      if (word.startsWith("000000000000000000000000")) {
        const candidate = `0x${word.slice(24)}`;
        if (candidate !== zero) out.add(candidate);
      }
    }
  }
  return out;
}

export function priorBlockReceiptsTouchWatchedAddresses(
  blockReceipts: readonly any[],
  targetTxIndex: number,
  watched: ReadonlySet<string>,
): boolean {
  if (targetTxIndex <= 0) return false;
  if (!Array.isArray(blockReceipts) || blockReceipts.length < targetTxIndex) return true;
  let seenPrior = 0;
  for (const rec of blockReceipts) {
    const idx = typeof rec?.transactionIndex === "string"
      ? Number(BigInt(rec.transactionIndex))
      : typeof rec?.index === "number"
        ? rec.index
        : -1;
    if (idx < 0 || idx >= targetTxIndex) continue;
    seenPrior++;
    if (typeof rec?.to === "string" && watched.has(rec.to.toLowerCase())) return true;
    if (typeof rec?.contractAddress === "string" && watched.has(rec.contractAddress.toLowerCase())) return true;
    if (Array.isArray(rec?.logs)) {
      for (const log of rec.logs) {
        if (typeof log?.address === "string" && watched.has(log.address.toLowerCase())) return true;
      }
    }
  }
  return seenPrior < targetTxIndex;
}

export interface ScaledDonorTransferResult {
  readonly donorTransferCall: { readonly from: string; readonly to: string; readonly data: string };
  readonly fundedAmountIn: bigint;
}

const SYNTHETIC_MINT_DONOR = "0x00000000000000000000000000000000005a5ed0";

/**
 * Pure conservation validator for Stage 5B post-victim replay:
 * - Credit families MUST match compiler-derived `expectedCreditOut` within 2 wei.
 * - Swap / protocol families MUST meet >= 25% of conservative reference rate
 *   (min of witness rate and anchor quote rate when reference >= 100 wei),
 *   rejecting 1-wei dust, 10^-6 decimal bugs, and 90%-loss misconfigurations.
 */
export function verify5BOutputConservation(input: {
  readonly outDelta: bigint;
  readonly effectiveAmountIn: bigint;
  readonly isReverse: boolean;
  readonly expectedCreditOut?: bigint;
  readonly expectedCreditLowerTolerance?: bigint;
  readonly cachedAmounts?: { readonly amountIn: bigint; readonly amountOut: bigint } | null;
  readonly quotedRow?: { readonly amountIn?: bigint | null; readonly amountOut: bigint } | undefined;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (input.outDelta <= 0n) {
    return { ok: false, reason: "zero output delta" };
  }
  if (input.expectedCreditOut !== undefined) {
    const lowerTol = input.expectedCreditLowerTolerance ?? 2n;
    const over = input.outDelta > input.expectedCreditOut ? input.outDelta - input.expectedCreditOut : 0n;
    const under = input.expectedCreditOut > input.outDelta ? input.expectedCreditOut - input.outDelta : 0n;
    if (over > 2n || under > lowerTol) {
      return {
        ok: false,
        reason: `credit 5B amountOut mismatch: BotVM=${input.outDelta} vs expected=${input.expectedCreditOut} (tolerance=+2/-${lowerTol})`,
      };
    }
    return { ok: true };
  }
  if (input.effectiveAmountIn > 0n) {
    const witnessRef =
      input.cachedAmounts && input.cachedAmounts.amountIn > 0n && input.cachedAmounts.amountOut > 0n
        ? input.isReverse
          ? (input.effectiveAmountIn * input.cachedAmounts.amountIn) / input.cachedAmounts.amountOut
          : (input.effectiveAmountIn * input.cachedAmounts.amountOut) / input.cachedAmounts.amountIn
        : null;
    const quoteRef =
      input.quotedRow && input.quotedRow.amountIn && input.quotedRow.amountIn > 0n && input.quotedRow.amountOut > 0n
        ? (input.effectiveAmountIn * input.quotedRow.amountOut) / input.quotedRow.amountIn
        : null;
    let refOut: bigint | null = null;
    if (witnessRef !== null && witnessRef > 0n && quoteRef !== null && quoteRef > 0n) {
      refOut = witnessRef < quoteRef ? witnessRef : quoteRef;
    } else if (witnessRef !== null && witnessRef > 0n) {
      refOut = witnessRef;
    } else if (quoteRef !== null && quoteRef > 0n) {
      refOut = quoteRef;
    }
    if (refOut !== null && refOut >= 100n && input.outDelta * 4n < refOut) {
      return {
        ok: false,
        reason: `5B output conservation failed: BotVM=${input.outDelta} < 25% of reference=${refOut} (in=${input.effectiveAmountIn})`,
      };
    }
  }
  return { ok: true };
}

/**
 * Fallback Stage 5A funding helper for rebasing / scaled-balance ERC20s whose
 * storage slots are rejected by `NodeInputFunding` (`unsupported balance layout`):
 * probes impersonated `ERC20.transfer(executor, targetAmountIn)` from `witnessTxFrom`
 * and up to 8 other known pools holding the same token in `allEdges`.
 */
export async function tryResolve5AScaledDonorTransfer(input: {
  readonly rpcSend: (method: string, params: readonly unknown[]) => Promise<unknown>;
  readonly blockSpec: unknown;
  readonly blockOverrides?: Record<string, unknown>;
  readonly observerFrom: string;
  readonly tokenIn: string;
  readonly executor: string;
  readonly poolAddress: string;
  readonly targetAmountIn: bigint;
  readonly witnessTxFrom?: string | null;
  readonly allEdges?: readonly SqlPriceEdge[];
}): Promise<ScaledDonorTransferResult | null> {
  if (input.targetAmountIn <= 0n) return null;
  const zero = "0x0000000000000000000000000000000000000000";
  const addrRe = /^0x[0-9a-f]{40}$/;
  const tokenInLower = input.tokenIn.toLowerCase();
  const executorLower = input.executor.toLowerCase();
  const poolLower = input.poolAddress.toLowerCase();
  const seen = new Set<string>([zero, executorLower, poolLower]);
  const donors: string[] = [];

  const pushCandidate = (raw: unknown): boolean => {
    if (typeof raw !== "string") return false;
    const low = raw.toLowerCase();
    if (!addrRe.test(low) || seen.has(low)) return false;
    seen.add(low);
    donors.push(low);
    return true;
  };

  pushCandidate(input.witnessTxFrom);
  let edgePoolCount = 0;
  for (const edge of input.allEdges ?? []) {
    if (edgePoolCount >= 8) break;
    if (edge.tokenIn.toLowerCase() === tokenInLower || edge.tokenOut.toLowerCase() === tokenInLower) {
      if (pushCandidate(edge.poolAddress)) {
        edgePoolCount++;
      }
    }
  }

  const balData = ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [input.executor]);
  const xferData = ERC20_TRANSFER_IFACE.encodeFunctionData("transfer", [input.executor, input.targetAmountIn]);
  for (const donor of donors) {
    const donorTransferCall = { from: donor, to: tokenInLower, data: xferData };
    try {
      const sim = (await input.rpcSend("eth_simulateV1", [
        {
          blockStateCalls: [
            {
              ...(input.blockOverrides ? { blockOverrides: input.blockOverrides } : {}),
              calls: [
                { from: input.observerFrom, to: tokenInLower, data: balData },
                donorTransferCall,
                { from: input.observerFrom, to: tokenInLower, data: balData },
              ],
            },
          ],
          validation: false,
        },
        input.blockSpec,
      ])) as Array<{ calls?: Array<{ status: string; returnData: string }> }>;
      const calls = sim?.[0]?.calls ?? [];
      if (calls[0]?.status !== "0x1" || calls[1]?.status !== "0x1" || calls[2]?.status !== "0x1") {
        continue;
      }
      const fundedIn = BigInt(calls[2].returnData) - BigInt(calls[0].returnData);
      const diff = fundedIn >= input.targetAmountIn ? fundedIn - input.targetAmountIn : input.targetAmountIn - fundedIn;
      if (fundedIn > 0n && diff <= 2n) {
        return { donorTransferCall, fundedAmountIn: fundedIn };
      }
    } catch (err) {
      if (isRpcRateLimitError(err)) throw err;
    }
  }
  return null;
}

/**
 * Partition edges bound to a single `.program.json` into distinct verification
 * branches (by native vs ERC20 asset pair shape, and token order `asc`/`desc` when
 * `independentIdentity` or `routes.directions` declares multiple directions).
 */
export function partitionProgramEdgesIntoVerificationBranches(
  definition: SelectorNativeExecutionDefinition,
  entry: SelectedExecutionProgram,
  boundEdges: readonly SqlPriceEdge[],
): readonly { readonly branchId: string; readonly edges: readonly SqlPriceEdge[] }[] {
  if (boundEdges.length === 0) return [];
  const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
  const identityCount = definition.programs.filter((p) => p.type === "independentIdentity").length;
  const routeDirCount = Array.isArray(entry.program.routes?.directions)
    ? entry.program.routes!.directions.length
    : 0;
  const hasMultiDirection = identityCount > 1 || routeDirCount > 1;
  const groups = new Map<string, SqlPriceEdge[]>();
  for (const edge of boundEdges) {
    const tIn = edge.tokenIn.toLowerCase();
    const tOut = edge.tokenOut.toLowerCase();
    const assetTag = `${tIn === ZERO_ADDR ? "nat" : "erc20"}->${tOut === ZERO_ADDR ? "nat" : "erc20"}`;
    const branchId = hasMultiDirection ? `${assetTag}:${tIn < tOut ? "asc" : "desc"}` : assetTag;
    const bucket = groups.get(branchId);
    if (bucket) bucket.push(edge);
    else groups.set(branchId, [edge]);
  }
  return [...groups.entries()].map(([branchId, edges]) => ({ branchId, edges }));
}

/**
 * Lossless zero-Anvil 5A fast path for non-credit witnesses:
 * - Strictly requires `txIndex === 0` (pre-tx state is mathematically identical to `parentBlockHash`),
 *   OR `txIndex > 0` where every prior tx receipt `0..txIndex-1` in the same block is confirmed
 *   disjoint from `poolAddress`, `tokenIn`, `tokenOut`, and any address embedded in `hookData`.
 * - Runs identical BotVM 5A `eth_simulateV1` pinned to `{ blockHash: parentBlockHash, requireCanonical: true }`
 *   with block `B` header overrides and exact `amountOut` tolerance (`0n` for `txIndex > 0`).
 * - Returns `null` on any non-eligibility, mismatch, or RPC error so caller falls back to full Anvil 5A+5B.
 */
export async function tryZeroAnvil5AReplay(input: {
  readonly witnessInput: PrefixReplayWitnessInput;
  readonly txHash: string;
  readonly rpc: JsonRpcProvider;
  readonly botCode: { readonly code: string };
  readonly fundingCache?: ReturnType<typeof createNodeFundingCache>;
  readonly rpcSend?: (method: string, params: readonly unknown[]) => Promise<unknown>;
  readonly fetchTx?: (txHash: string) => Promise<any>;
  readonly fetchReceipt?: (txHash: string) => Promise<any>;
  readonly fetchBlockByNumber?: (blockNumber: number) => Promise<any>;
  readonly resolveIdentity?: (
    def: SelectorNativeExecutionDefinition,
    edge: SqlPriceEdge,
    source: CanonicalSource,
    parentHash: string,
  ) => Promise<SelectorSourceIdentity | undefined>;
}): Promise<PrefixReplayWitnessResult | null> {
  const { witnessInput, txHash, rpc, botCode } = input;
  if (witnessInput.family.domain === "credit") return null;
  if (process.env.MEV_ACCEPTANCE_DISABLE_ZERO_ANVIL_5A === "1") return null;

  const rpcSend = input.rpcSend ?? ((method: string, params: readonly unknown[]) => rpc.send(method, [...params]));
  const fetchTx = input.fetchTx ?? ((h: string) => rpc.getTransaction(h));
  const fetchReceipt = input.fetchReceipt ?? ((h: string) => rpc.getTransactionReceipt(h));
  const fetchBlockByNumber =
    input.fetchBlockByNumber ?? ((n: number) => rpcSend("eth_getBlockByNumber", ["0x" + n.toString(16), false]));
  const fundingCache = input.fundingCache ?? sharedGate3FundingCache;
  const execLow = witnessInput.executor.toLowerCase();
  const originLow = witnessInput.transactionOrigin.toLowerCase();

  const loadFullBlock = async (blockNumber: number): Promise<Record<string, any> | null> => {
    const cached = gate3FullBlockCache.get(blockNumber);
    if (cached) return cached;
    const raw = (await rpcSend("eth_getBlockByNumber", ["0x" + blockNumber.toString(16), true]).catch(() => null)) as
      | Record<string, any>
      | null;
    if (raw && typeof raw === "object" && Array.isArray(raw.transactions)) {
      if (gate3FullBlockCache.size > 256) {
        const firstKey = gate3FullBlockCache.keys().next().value;
        if (firstKey !== undefined) gate3FullBlockCache.delete(firstKey);
      }
      gate3FullBlockCache.set(blockNumber, raw);
      return raw;
    }
    return null;
  };

  try {
    const loaded = await loadOrFetchWitnessTxAndReceipt({
      txHash,
      sourceStore: witnessInput.sourceStore,
      fetchTx,
      fetchReceipt,
    });
    if (!loaded.ok) return null;
    const { receipt, cachedRecord } = loaded;
    const blockNumber = receipt.blockNumber;
    const txIndex = receipt.index;
    if (!Number.isSafeInteger(blockNumber) || blockNumber <= 1 || !Number.isSafeInteger(txIndex) || txIndex < 0) {
      return null;
    }

    const rawIn = witnessInput.witnessExample?.amountPayerInRaw;
    const rawOut = witnessInput.witnessExample?.amountReceivedOutRaw ?? witnessInput.witnessExample?.amountPoolOutRaw;
    const amounts =
      rawIn && rawOut && BigInt(rawIn) > 0n && BigInt(rawOut) > 0n
        ? { amountIn: BigInt(rawIn), amountOut: BigInt(rawOut) }
        : extractAmountsFromReceiptLogs(receipt.logs, witnessInput.edge);
    if (!amounts) return null;

    let parentBlockHash = cachedRecord?.blockContext?.parentBlockHash?.toLowerCase();
    let blockTs: number | undefined = cachedRecord?.blockContext?.timestamp;
    let blockGasLimit: string | undefined = cachedRecord?.blockContext?.gasLimit;
    let blockBaseFee: string | undefined = cachedRecord?.blockContext?.baseFeePerGas;
    let blockMiner: string | undefined;
    let blockPrevRandao: string | undefined;

    let fullBlk: Record<string, any> | null = null;
    let usePrefixFor5A = false;
    let prefixTxs5A: Record<string, unknown>[] = [];
    let simTxK: Record<string, unknown> | null = null;

    const applyBlockMeta = (blk: any) => {
      if (!blk || typeof blk !== "object") return;
      if (typeof blk.parentHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(blk.parentHash)) {
        parentBlockHash = blk.parentHash.toLowerCase();
      }
      if (typeof blk.timestamp === "string") blockTs = Number(BigInt(blk.timestamp));
      else if (typeof blk.timestamp === "number") blockTs = blk.timestamp;
      if (typeof blk.gasLimit === "string") blockGasLimit = blk.gasLimit;
      if (typeof blk.baseFeePerGas === "string") blockBaseFee = blk.baseFeePerGas;
      if (typeof blk.miner === "string") blockMiner = blk.miner;
      if (typeof blk.mixHash === "string") blockPrevRandao = blk.mixHash;
    };

    const hasActorCollision = (calls: readonly Record<string, unknown>[]): boolean =>
      calls.some((c) => {
        const f = typeof c.from === "string" ? c.from.toLowerCase() : "";
        const t = typeof c.to === "string" ? c.to.toLowerCase() : "";
        return f === execLow || f === originLow || t === execLow || t === originLow;
      });

    // When custom fetchBlockByNumber is supplied (unit tests) or txIndex > ZERO_ANVIL_MAX_PREFIX_TXS,
    // use the original disjoint-receipts fast path; otherwise load fullBlock ONCE (20 CU, cached)
    // which supplies header metadata + exact prefix tx_0..tx_{k-1} + tx_k for BOTH 5A and 5B!
    const useCustomBlockFetcher = input.fetchBlockByNumber !== undefined;
    if (txIndex > 0) {
      if (!useCustomBlockFetcher && txIndex <= ZERO_ANVIL_MAX_PREFIX_TXS) {
        fullBlk = await loadFullBlock(blockNumber);
        if (fullBlk) {
          applyBlockMeta(fullBlk);
          const rawTxs = Array.isArray(fullBlk.transactions) ? (fullBlk.transactions as Record<string, any>[]) : [];
          if (rawTxs.length > txIndex) {
            const parsedPrefix: Record<string, unknown>[] = [];
            let incompletePrefix = false;
            for (let i = 0; i < txIndex; i++) {
              const rawTx = rawTxs[i]!;
              const txType = rawTx?.type != null ? Number(BigInt(rawTx.type)) : 0;
              const c = rawBlockTxToSimulateCall(rawTx, blockBaseFee);
              if (c) {
                parsedPrefix.push(c);
              } else if (txType !== 3) {
                incompletePrefix = true;
                break;
              }
            }
            simTxK = rawBlockTxToSimulateCall(rawTxs[txIndex]!, blockBaseFee);
            if (!incompletePrefix && !hasActorCollision(parsedPrefix)) {
              prefixTxs5A = parsedPrefix;
              usePrefixFor5A = true;
            }
          }
        }
      }
      if (!usePrefixFor5A) {
        const watched = extractWatchedAddressesForFast5A(witnessInput.edge);
        if (watched.size === 0) return null;
        let blockReceipts: readonly any[] | null = gate3BlockReceiptsCache.get(blockNumber) ?? null;
        if (!blockReceipts) {
          blockReceipts = (await rpcSend("eth_getBlockReceipts", ["0x" + blockNumber.toString(16)]).catch(() => null)) as
            | readonly any[]
            | null;
          if (blockReceipts) {
            if (gate3BlockReceiptsCache.size > 256) {
              const fk = gate3BlockReceiptsCache.keys().next().value;
              if (fk !== undefined) gate3BlockReceiptsCache.delete(fk);
            }
            gate3BlockReceiptsCache.set(blockNumber, blockReceipts);
          }
        }
        if (!blockReceipts || priorBlockReceiptsTouchWatchedAddresses(blockReceipts, txIndex, watched)) {
          return null;
        }
      }
    }

    if (!parentBlockHash || blockTs === undefined || !blockGasLimit || !blockBaseFee) {
      const blk = fullBlk ?? (await fetchBlockByNumber(blockNumber));
      applyBlockMeta(blk);
    }
    if (!parentBlockHash || !/^0x[0-9a-f]{64}$/.test(parentBlockHash) || blockTs === undefined) {
      return null;
    }

    const preSource: CanonicalSource = {
      number: blockNumber - 1,
      hash: parentBlockHash,
      generation: 1,
    };
    const preIdentity = input.resolveIdentity
      ? await input.resolveIdentity(witnessInput.definition, witnessInput.edge, preSource, parentBlockHash)
      : await resolveAnvilEdgeSourceIdentity(witnessInput.definition, witnessInput.edge, preSource, rpc, parentBlockHash);
    const compiledForward = await compileProductionCandidateLegs({
      purpose: "acceptance-program-verify",
      edge: witnessInput.edge,
      source: preSource,
      executor: witnessInput.executor,
      transactionOrigin: witnessInput.transactionOrigin,
      programKey: witnessInput.programEntry.programKey,
      ...(preIdentity ? { sourceIdentity: preIdentity } : {}),
      ignoreBindingCache: true,
      selectorDefinitions: new Map([[witnessInput.edge.selector.toLowerCase(), witnessInput.definition]]),
    });
    const forwardLeg = compiledForward.legs[0]?.leg;

    const tokenInLower = witnessInput.edge.tokenIn.toLowerCase();
    const tokenOutLower = witnessInput.edge.tokenOut.toLowerCase();
    const isNativeIn = tokenInLower === "0x0000000000000000000000000000000000000000";
    const isNativeOut = tokenOutLower === "0x0000000000000000000000000000000000000000";

    // --- Stage 5A via eth_simulateV1 (0 Anvil) ---
    if (forwardLeg) {
      const flowHash5A = keccak256(toUtf8Bytes(`acceptance-5a:${txHash}:${witnessInput.programEntry.programKey}`));
      const prog5A = new RuntimeAmountProgram()
        .run(withRuntimeHopContext(0, flowHash5A, forwardLeg.program), 0, 1);
      const baseOverrides5A: Record<string, string> = {
        number: `0x${blockNumber.toString(16)}`,
        time: `0x${blockTs.toString(16)}`,
        gasLimit: blockGasLimit ?? "0x1c9c380",
        baseFeePerGas: blockBaseFee ?? "0x3b9aca00",
        ...(blockMiner && /^0x[0-9a-fA-F]{40}$/.test(blockMiner) ? { feeRecipient: blockMiner.toLowerCase() } : {}),
        ...(blockPrevRandao && /^0x[0-9a-fA-F]{64}$/.test(blockPrevRandao) ? { prevRandao: blockPrevRandao.toLowerCase() } : {}),
      };

      let fundingOverrides5A: Record<string, unknown> = {};
      const donorCalls5A: Array<{ readonly from: string; readonly to: string; readonly data: string }> = [];
      let effectiveAmountIn5A = amounts.amountIn;
      let funded5A = true;

      if (!isNativeIn) {
        try {
          fundingOverrides5A = (
            await new NodeInputFunding(
              rpcSend,
              { blockHash: parentBlockHash, requireCanonical: true },
              fundingCache,
            ).prepare([{ token: tokenInLower, to: witnessInput.executor, amount: amounts.amountIn.toString() }])
          ).overrides;
        } catch (fundErr) {
          if (isRpcRateLimitError(fundErr)) throw fundErr;
          const donorRes = await tryResolve5AScaledDonorTransfer({
            rpcSend,
            blockSpec: { blockHash: parentBlockHash, requireCanonical: true },
            blockOverrides: baseOverrides5A,
            observerFrom: witnessInput.transactionOrigin,
            tokenIn: tokenInLower,
            executor: witnessInput.executor,
            poolAddress: witnessInput.edge.poolAddress,
            targetAmountIn: amounts.amountIn,
            witnessTxFrom: loaded.tx?.from,
            allEdges: (witnessInput as { readonly allEdges?: readonly SqlPriceEdge[] }).allEdges,
          });
          if (!donorRes) {
            funded5A = false;
          } else {
            donorCalls5A.push(donorRes.donorTransferCall);
            effectiveAmountIn5A = donorRes.fundedAmountIn;
          }
        }
      }

      if (funded5A) {
        const call5A = buildExecuteCalldata(runtimeProgramScript(prog5A.bytes(), effectiveAmountIn5A));
        const outBalanceTarget = isNativeOut ? MULTICALL3_ADDRESS : tokenOutLower;
        const outBalanceData = isNativeOut
          ? MULTICALL3_IFACE.encodeFunctionData("getEthBalance", [witnessInput.executor])
          : ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [witnessInput.executor]);
        const blockOverrides5A = usePrefixFor5A
          ? buildPrefixReplayBlockOverrides({
              blockNumber: `0x${blockNumber.toString(16)}`,
              blockTimestamp: `0x${blockTs.toString(16)}`,
              baseFeePerGasHex: blockBaseFee ?? "0x3b9aca00",
              blockGasLimitHex: blockGasLimit ?? "0x1c9c380",
              feeRecipient: blockMiner,
              prevRandao: blockPrevRandao,
              prefixCalls: [...prefixTxs5A, ...donorCalls5A],
              extraCallGas: 3n * PREFIX_REPLAY_DEFAULT_CALL_GAS,
            })
          : baseOverrides5A;
        const allCalls5A = [
          ...prefixTxs5A,
          ...donorCalls5A,
          { from: witnessInput.transactionOrigin, to: outBalanceTarget, data: outBalanceData },
          { from: witnessInput.transactionOrigin, to: witnessInput.executor, data: call5A },
          { from: witnessInput.transactionOrigin, to: outBalanceTarget, data: outBalanceData },
        ];
        const sim5A = (await rpcSend("eth_simulateV1", [
          {
            blockStateCalls: [
              {
                blockOverrides: blockOverrides5A,
                stateOverrides: {
                  ...fundingOverrides5A,
                  [witnessInput.transactionOrigin]: { balance: toBeHex(10_000n * 10n ** 18n) },
                  [witnessInput.executor]: {
                    ...((fundingOverrides5A[witnessInput.executor] as Record<string, unknown> | undefined) ?? {}),
                    balance: isNativeIn ? toBeHex(effectiveAmountIn5A) : "0x0",
                    code: botCode.code,
                  },
                },
                calls: allCalls5A,
              },
            ],
            validation: false,
          },
          { blockHash: parentBlockHash, requireCanonical: true },
        ]).catch((e) => {
          if (isRpcRateLimitError(e)) throw e;
          return null;
        })) as Array<{ calls?: Array<{ status: string; returnData: string }> }> | null;

        const callOffset5A = prefixTxs5A.length + donorCalls5A.length;
        const sim5ACalls = sim5A?.[0]?.calls ?? [];
        if (
          sim5ACalls[callOffset5A + 1]?.status === "0x1" &&
          sim5ACalls[callOffset5A]?.status === "0x1" &&
          sim5ACalls[callOffset5A + 2]?.status === "0x1"
        ) {
          const simulatedOut5A =
            BigInt(sim5ACalls[callOffset5A + 2]!.returnData) - BigInt(sim5ACalls[callOffset5A]!.returnData);
          const variableRateTolerance =
            (txIndex === 0 || usePrefixFor5A) &&
            programDeclaresVariableRateDebit(witnessInput.programEntry.program as unknown as Record<string, any>)
              ? 2n
              : 0n;
          const effectiveExpectedOut5A =
            effectiveAmountIn5A === amounts.amountIn
              ? amounts.amountOut
              : (amounts.amountOut * effectiveAmountIn5A) / amounts.amountIn;
          const effectiveTolerance5A =
            donorCalls5A.length > 0 && variableRateTolerance < 2n ? 2n : variableRateTolerance;
          const diff5A =
            simulatedOut5A > effectiveExpectedOut5A
              ? simulatedOut5A - effectiveExpectedOut5A
              : effectiveExpectedOut5A - simulatedOut5A;
          if (simulatedOut5A > 0n && diff5A <= effectiveTolerance5A) {
            return {
              passed: true,
              witnessTxHash: txHash,
              preStateExactMatch: true,
              postVictimBackrunOk: false,
            };
          }
        }
      }
    }

    // --- Stage 5B via eth_simulateV1 (0 Anvil! Eliminates 1M-2.4M CU of Anvil prefix fork replays!) ---
    if (
      useCustomBlockFetcher ||
      txIndex > ZERO_ANVIL_MAX_PREFIX_TXS ||
      process.env.MEV_ACCEPTANCE_DISABLE_ZERO_ANVIL_5B === "1"
    ) {
      return null;
    }
    if (!fullBlk) {
      fullBlk = await loadFullBlock(blockNumber);
      if (fullBlk) applyBlockMeta(fullBlk);
    }
    if (!fullBlk || !Array.isArray(fullBlk.transactions) || fullBlk.transactions.length <= txIndex) {
      return null;
    }
    const rawTxs5B = fullBlk.transactions as Record<string, any>[];
    if (!usePrefixFor5A && txIndex > 0) {
      const parsed: Record<string, unknown>[] = [];
      for (let i = 0; i < txIndex; i++) {
        const rawTx = rawTxs5B[i]!;
        const txType = rawTx?.type != null ? Number(BigInt(rawTx.type)) : 0;
        const c = rawBlockTxToSimulateCall(rawTx, blockBaseFee);
        if (c) {
          parsed.push(c);
        } else if (txType !== 3) {
          return null;
        }
      }
      prefixTxs5A = parsed;
    }
    if (!simTxK) {
      simTxK = rawBlockTxToSimulateCall(rawTxs5B[txIndex]!, blockBaseFee);
    }
    if (!simTxK) return null;
    const prefixCalls5B = [...prefixTxs5A, simTxK];
    if (hasActorCollision(prefixCalls5B)) return null;

    // Build candidate 5B attempts in exact parity order with defaultAnvilPrefixReplayer: reverseEdge -> forwardEdge.
    type Attempt5B = {
      readonly edge: SqlPriceEdge;
      readonly isReverse: boolean;
      readonly programKey: string;
      readonly leg: RuntimeAmountLeg;
    };
    const attempts5B: Attempt5B[] = [];
    if (witnessInput.reverseEdge) {
      const revId = input.resolveIdentity
        ? await input.resolveIdentity(witnessInput.definition, witnessInput.reverseEdge, preSource, parentBlockHash)
        : await resolveAnvilEdgeSourceIdentity(witnessInput.definition, witnessInput.reverseEdge, preSource, rpc, parentBlockHash);
      const trialRev = await compileProductionCandidateLegs({
        purpose: "acceptance-program-verify",
        edge: witnessInput.reverseEdge,
        source: preSource,
        executor: witnessInput.executor,
        transactionOrigin: witnessInput.transactionOrigin,
        programKey: witnessInput.programEntry.programKey,
        ...(revId ? { sourceIdentity: revId } : {}),
        ignoreBindingCache: true,
        selectorDefinitions: new Map([[witnessInput.definition.selector.toLowerCase(), witnessInput.definition]]),
      });
      for (const entry of trialRev.legs) {
        if (entry.programKey === witnessInput.programEntry.programKey) {
          attempts5B.push({ edge: witnessInput.reverseEdge, isReverse: true, programKey: entry.programKey, leg: entry.leg });
        }
      }
    }
    if (forwardLeg) {
      attempts5B.push({
        edge: witnessInput.edge,
        isReverse: false,
        programKey: witnessInput.programEntry.programKey,
        leg: forwardLeg,
      });
    }
    if (attempts5B.length === 0) return null;

    const blockOverrides5B = buildPrefixReplayBlockOverrides({
      blockNumber: `0x${blockNumber.toString(16)}`,
      blockTimestamp: `0x${blockTs.toString(16)}`,
      baseFeePerGasHex: blockBaseFee ?? "0x3b9aca00",
      blockGasLimitHex: blockGasLimit ?? "0x1c9c380",
      feeRecipient: blockMiner,
      prevRandao: blockPrevRandao,
      prefixCalls: prefixCalls5B,
      extraCallGas: 3n * PREFIX_REPLAY_DEFAULT_CALL_GAS,
    });
    const txKIdxInPrefix = prefixCalls5B.length - 1;

    for (const attempt of attempts5B) {
      const backrunEdge = attempt.edge;
      const backrunTokenIn = backrunEdge.tokenIn.toLowerCase();
      const backrunTokenOut = backrunEdge.tokenOut.toLowerCase();
      const isBackrunNativeIn = backrunTokenIn === "0x0000000000000000000000000000000000000000";
      const isBackrunNativeOut = backrunTokenOut === "0x0000000000000000000000000000000000000000";
      const fallbackQuotedIn = witnessInput.continuation.quotedRows.get(backrunEdge.candidateInstanceKey)?.amountIn ?? 10n ** 18n;
      const backrunAmountIn =
        backrunTokenIn === WETH_ADDRESS
          ? witnessInput.continuation.referenceWethInput
          : attempt.isReverse
            ? amounts.amountOut
            : amounts.amountIn || fallbackQuotedIn;

      let postFund: Record<string, unknown> = {};
      if (!isBackrunNativeIn) {
        try {
          postFund = (
            await new NodeInputFunding(
              rpcSend,
              { blockHash: parentBlockHash, requireCanonical: true },
              fundingCache,
            ).prepare([{ token: backrunTokenIn, to: witnessInput.executor, amount: backrunAmountIn.toString() }])
          ).overrides;
        } catch (fundErr) {
          if (isRpcRateLimitError(fundErr)) throw fundErr;
          // Scaled-balance token requiring two-step mint -> fall back to Anvil path cleanly.
          continue;
        }
      }

      const flowHash5B = keccak256(
        toUtf8Bytes(`acceptance-5b:${txHash}:${attempt.programKey}:${backrunEdge.candidateInstanceKey}`),
      );
      const prog5B = new RuntimeAmountProgram()
        .run(withRuntimeHopContext(0, flowHash5B, attempt.leg.program), 0, 1);
      const call5B = buildExecuteCalldata(runtimeProgramScript(prog5B.bytes(), backrunAmountIn));
      const outTarget5B = isBackrunNativeOut ? MULTICALL3_ADDRESS : backrunTokenOut;
      const outData5B = isBackrunNativeOut
        ? MULTICALL3_IFACE.encodeFunctionData("getEthBalance", [witnessInput.executor])
        : ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [witnessInput.executor]);

      const sim5B = (await rpcSend("eth_simulateV1", [
        {
          blockStateCalls: [
            {
              blockOverrides: blockOverrides5B,
              stateOverrides: {
                ...postFund,
                [witnessInput.transactionOrigin]: { balance: toBeHex(10_000n * 10n ** 18n) },
                [witnessInput.executor]: {
                  ...((postFund[witnessInput.executor] as Record<string, unknown> | undefined) ?? {}),
                  balance: isBackrunNativeIn ? toBeHex(backrunAmountIn) : "0x0",
                  code: botCode.code,
                },
              },
              calls: [
                ...prefixCalls5B,
                { from: witnessInput.transactionOrigin, to: outTarget5B, data: outData5B },
                { from: witnessInput.transactionOrigin, to: witnessInput.executor, data: call5B },
                { from: witnessInput.transactionOrigin, to: outTarget5B, data: outData5B },
              ],
            },
          ],
          validation: false,
        },
        { blockHash: parentBlockHash, requireCanonical: true },
      ]).catch((e) => {
        if (isRpcRateLimitError(e)) throw e;
        return null;
      })) as Array<{ calls?: Array<{ status: string; returnData: string }> }> | null;

      const calls5B = sim5B?.[0]?.calls ?? [];
      const offset5B = prefixCalls5B.length;
      // Soundness check: victim tx_k MUST succeed in eth_simulateV1 just like on mainnet!
      if (calls5B[txKIdxInPrefix]?.status !== "0x1") {
        return null;
      }
      if (
        calls5B[offset5B]?.status === "0x1" &&
        calls5B[offset5B + 1]?.status === "0x1" &&
        calls5B[offset5B + 2]?.status === "0x1"
      ) {
        const outDelta5B = BigInt(calls5B[offset5B + 2]!.returnData) - BigInt(calls5B[offset5B]!.returnData);
        const chk5B = verify5BOutputConservation({
          outDelta: outDelta5B,
          effectiveAmountIn: backrunAmountIn,
          isReverse: attempt.isReverse,
          cachedAmounts: amounts,
          quotedRow: witnessInput.continuation.quotedRows.get(backrunEdge.candidateInstanceKey),
        });
        if (chk5B.ok) {
          return {
            passed: true,
            witnessTxHash: txHash,
            preStateExactMatch: false,
            postVictimBackrunOk: true,
          };
        }
      }
    }

    return null;
  } catch (err) {
    if (isRpcRateLimitError(err)) throw err;
    return null;
  }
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

  const rpc = createGzipJsonRpcProvider(rpcUrl);
  const botCode = loadBotVmRuntimeCode(input.transactionOrigin);
  if (input.family.domain !== "credit") {
    try {
      const fast5A = await tryZeroAnvil5AReplay({
        witnessInput: input,
        txHash,
        rpc,
        botCode,
        fundingCache: sharedGate3FundingCache,
      });
      if (fast5A?.passed) {
        rpc.destroy();
        return fast5A;
      }
    } catch (fastErr) {
      if (isRpcRateLimitError(fastErr)) {
        rpc.destroy();
        return {
          passed: false,
          witnessTxHash: txHash,
          preStateExactMatch: false,
          postVictimBackrunOk: false,
          failureReason: fastErr instanceof Error ? fastErr.message : String(fastErr),
        };
      }
    }
  }

  const anvilPort = await allocateUniqueAnvilPort();
  const state = new AnvilStateBackend(rpcUrl, `http://127.0.0.1:${anvilPort}`, anvilPort);
  try {
    const anvilUrl = `http://127.0.0.1:${anvilPort}`;
    const isCreditFamily = input.family.domain === "credit";
    const fundingCache = sharedGate3FundingCache;
    let cachedAmounts: { readonly amountIn: bigint; readonly amountOut: bigint } | null = null;

    const compileCreditProgramAtAnvil = async (
      anvilSource: CanonicalSource,
      targetEdge: SqlPriceEdge,
      collateralAmount: bigint,
    ): Promise<
      | { readonly program: string; readonly expectedOut: bigint; readonly expectedLowerTolerance: bigint }
      | { readonly error: string }
    > => {
      try {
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
          const compiled = await compileProductionCandidateLegs({
            purpose: "acceptance-program-verify",
            edge: targetEdge,
            source: anvilSource,
            executor: input.executor,
            transactionOrigin: input.transactionOrigin,
            programKey: input.programEntry.programKey,
            amountIn: collateralAmount,
            includeCreditRiskQuote: true,
            workControl: anvilCtrl,
            simulationTransport: anvilSim.transport,
            readCall: (to, data) => state.provider.call({ to, data, blockTag: "latest" }),
            readCode: (addr) => state.provider.getCode(addr, "latest"),
            readStorage: (addr, slot) => state.provider.getStorage(addr, slot, "latest"),
          });
          const leg = compiled.legs[0];
          if (!leg || leg.expectedOut === undefined) {
            return { error: compiled.issues.join("; ") || "credit compilation failed" };
          }
          return {
            program: leg.leg.program,
            expectedOut: leg.expectedOut,
            expectedLowerTolerance: leg.expectedLowerTolerance ?? 2n,
          };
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
      evaluate5A: async ({ headSource: preSource, tx, receipt, fundingSend }) => {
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
        let creditLowerTol5A = 2n;
        if (isCreditFamily) {
          const credit5A = await compileCreditProgramAtAnvil(preSource, input.edge, cachedAmounts.amountIn);
          if ("error" in credit5A) {
            return { shortCircuit: false, detail: `credit 5A compilation failed: ${credit5A.error}` };
          }
          forwardProgramHex = credit5A.program;
          expectedOut5A = credit5A.expectedOut;
          creditLowerTol5A = credit5A.expectedLowerTolerance;
        } else {
          const preIdentity = await resolveAnvilEdgeSourceIdentity(input.definition, input.edge, preSource, state.provider);
          const trialForward = await compileProductionCandidateLegs({
            purpose: "acceptance-program-verify",
            edge: input.edge,
            source: preSource,
            executor: input.executor,
            transactionOrigin: input.transactionOrigin,
            programKey: input.programEntry.programKey,
            ...(preIdentity ? { sourceIdentity: preIdentity } : {}),
            ignoreBindingCache: true,
            selectorDefinitions: new Map([[input.edge.selector.toLowerCase(), input.definition]]),
          });
          const forwardLeg = trialForward.legs[0]?.leg;
          if (!forwardLeg) {
            return {
              shortCircuit: false,
              detail: `compileProductionCandidateLegs produced no leg for programKey ${input.programEntry.programKey}: ${trialForward.issues.join("; ")}`,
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

        let fundingOverrides5A: Record<string, unknown> = {};
        let extraStateOverrides5A: Record<string, unknown> = {};
        const prefixCalls5A: Array<{ readonly from: string; readonly to: string; readonly data: string }> = [];
        let effectiveAmountIn5A = cachedAmounts.amountIn;

        if (!isNativeIn) {
          try {
            fundingOverrides5A = (
              await new NodeInputFunding(
                fundingSend,
                { blockHash: preSource.hash, requireCanonical: true },
                fundingCache,
              ).prepare([{ token: tokenInLower, to: input.executor, amount: cachedAmounts.amountIn.toString() }])
            ).overrides;
          } catch (fundErr) {
            if (isRpcRateLimitError(fundErr)) throw fundErr;
            const donorRes = await tryResolve5AScaledDonorTransfer({
              rpcSend: fundingSend,
              blockSpec: "latest",
              observerFrom: input.transactionOrigin,
              tokenIn: tokenInLower,
              executor: input.executor,
              poolAddress: input.edge.poolAddress,
              targetAmountIn: cachedAmounts.amountIn,
              witnessTxFrom: tx.from,
              allEdges: input.allEdges,
            });
            if (donorRes) {
              prefixCalls5A.push(donorRes.donorTransferCall);
              effectiveAmountIn5A = donorRes.fundedAmountIn;
            } else {
              // Tier-B: upstream-edge mint fallback via dedicated synthetic donor executor
              const venuesDir = dirname(input.family.familyDir);
              const upstreamCandidates = (input.allEdges ?? []).filter(
                (e) =>
                  e.tokenOut.toLowerCase() === tokenInLower &&
                  e.tokenIn.toLowerCase() !== tokenInLower &&
                  e.selector.toLowerCase() !== input.edge.selector.toLowerCase() &&
                  input.continuation.quotedRows.has(e.candidateInstanceKey),
              );
              let upstreamFunded = false;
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
                const supIdentity = await resolveAnvilEdgeSourceIdentity(supDef, supEdge, preSource, state.provider).catch(() => null);
                if (!supIdentity) continue;
                const supTrial = await compileProductionCandidateLegs({
                  purpose: "acceptance-program-verify",
                  edge: supEdge,
                  source: preSource,
                  executor: SYNTHETIC_MINT_DONOR,
                  transactionOrigin: input.transactionOrigin,
                  sourceIdentity: supIdentity,
                  ignoreBindingCache: true,
                  selectorDefinitions: new Map([[supEdge.selector.toLowerCase(), supDef]]),
                });
                const supLeg = supTrial.legs[0]?.leg;
                if (!supLeg) continue;
                const supTokIn = supEdge.tokenIn.toLowerCase();
                const supIsNat = supTokIn === "0x0000000000000000000000000000000000000000";
                const supAmtIn = input.continuation.quotedRows.get(supEdge.candidateInstanceKey)?.amountIn ?? cachedAmounts.amountIn;
                let supFund: Record<string, unknown> = {};
                if (!supIsNat) {
                  try {
                    supFund = (
                      await new NodeInputFunding(
                        fundingSend,
                        { blockHash: preSource.hash, requireCanonical: true },
                        fundingCache,
                      ).prepare([{ token: supTokIn, to: SYNTHETIC_MINT_DONOR, amount: supAmtIn.toString() }])
                    ).overrides;
                  } catch {
                    continue;
                  }
                }
                try {
                  const fhSup = keccak256(toUtf8Bytes(`acceptance-5a-sup:${txHash}:${supEdge.candidateInstanceKey}`));
                  const progSup = new RuntimeAmountProgram().run(withRuntimeHopContext(0, fhSup, supLeg.program), 0, 1);
                  const callSup = buildExecuteCalldata(runtimeProgramScript(progSup.bytes(), supAmtIn));
                  const readDonorBal = ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [SYNTHETIC_MINT_DONOR]);
                  const readExecBal = ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [input.executor]);
                  const transferToExec = ERC20_TRANSFER_IFACE.encodeFunctionData("transfer", [input.executor, cachedAmounts.amountIn]);
                  const donorOverrides: Record<string, unknown> = {
                    ...supFund,
                    [input.transactionOrigin]: { balance: toBeHex(10_000n * 10n ** 18n) },
                    [SYNTHETIC_MINT_DONOR]: {
                      ...((supFund[SYNTHETIC_MINT_DONOR] as Record<string, unknown> | undefined) ?? {}),
                      balance: supIsNat ? toBeHex(supAmtIn) : "0x0",
                      code: botCode.code,
                    },
                  };
                  const simMint = await state.provider.send("eth_simulateV1", [
                    {
                      blockStateCalls: [
                        {
                          stateOverrides: donorOverrides,
                          calls: [
                            { from: input.transactionOrigin, to: tokenInLower, data: readDonorBal },
                            { from: input.transactionOrigin, to: SYNTHETIC_MINT_DONOR, data: callSup },
                            { from: input.transactionOrigin, to: tokenInLower, data: readDonorBal },
                            { from: input.transactionOrigin, to: tokenInLower, data: readExecBal },
                            { from: SYNTHETIC_MINT_DONOR, to: tokenInLower, data: transferToExec },
                            { from: input.transactionOrigin, to: tokenInLower, data: readExecBal },
                          ],
                        },
                      ],
                      validation: false,
                    },
                    "latest",
                  ]) as Array<{ calls?: Array<{ status: string; returnData: string }> }>;
                  const mCalls = simMint[0]?.calls ?? [];
                  if (
                    mCalls[0]?.status !== "0x1" ||
                    mCalls[1]?.status !== "0x1" ||
                    mCalls[2]?.status !== "0x1" ||
                    mCalls[3]?.status !== "0x1" ||
                    mCalls[4]?.status !== "0x1" ||
                    mCalls[5]?.status !== "0x1"
                  ) {
                    continue;
                  }
                  const mintedIn = BigInt(mCalls[2]!.returnData) - BigInt(mCalls[0]!.returnData);
                  const fundedIn = BigInt(mCalls[5]!.returnData) - BigInt(mCalls[3]!.returnData);
                  const fundDiff = fundedIn >= cachedAmounts.amountIn ? fundedIn - cachedAmounts.amountIn : cachedAmounts.amountIn - fundedIn;
                  if (mintedIn >= cachedAmounts.amountIn && fundedIn > 0n && fundDiff <= 2n) {
                    fundingOverrides5A = supFund;
                    extraStateOverrides5A = {
                      [SYNTHETIC_MINT_DONOR]: {
                        ...((supFund[SYNTHETIC_MINT_DONOR] as Record<string, unknown> | undefined) ?? {}),
                        balance: supIsNat ? toBeHex(supAmtIn) : "0x0",
                        code: botCode.code,
                      },
                    };
                    prefixCalls5A.push(
                      { from: input.transactionOrigin, to: SYNTHETIC_MINT_DONOR, data: callSup },
                      { from: SYNTHETIC_MINT_DONOR, to: tokenInLower, data: transferToExec },
                    );
                    effectiveAmountIn5A = fundedIn;
                    upstreamFunded = true;
                    break;
                  }
                } catch (mintErr) {
                  if (isRpcRateLimitError(mintErr)) throw mintErr;
                  continue;
                }
              }
              if (!upstreamFunded) {
                return {
                  shortCircuit: false,
                  detail: `5A unable to fund scaled-balance token ${tokenInLower} for witness ${txHash}`,
                };
              }
            }
          }
        }

        const script5A = runtimeProgramScript(prog5A.bytes(), effectiveAmountIn5A);
        const call5A = buildExecuteCalldata(script5A);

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
                  ...extraStateOverrides5A,
                  [input.transactionOrigin]: { balance: toBeHex(10_000n * 10n ** 18n) },
                  [input.executor]: {
                    ...((fundingOverrides5A[input.executor] as Record<string, unknown> | undefined) ?? {}),
                    balance: isNativeIn ? toBeHex(effectiveAmountIn5A) : "0x0",
                    code: botCode.code,
                  },
                },
                calls: [
                  ...prefixCalls5A,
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

        const callOffset5A = prefixCalls5A.length;
        const sim5ACalls = sim5A[0]?.calls ?? [];
        if (
          sim5ACalls[callOffset5A + 1]?.status !== "0x1" ||
          sim5ACalls[callOffset5A]?.status !== "0x1" ||
          sim5ACalls[callOffset5A + 2]?.status !== "0x1"
        ) {
          return { shortCircuit: false, detail: `5A pre-state BotVM execution reverted for witness ${txHash}` };
        }
        const simulatedOut5A = BigInt(sim5ACalls[callOffset5A + 2]!.returnData) - BigInt(sim5ACalls[callOffset5A]!.returnData);
        const variableRateTolerance =
          isCreditFamily || programDeclaresVariableRateDebit(input.programEntry.program as unknown as Record<string, any>)
            ? 2n
            : 0n;
        const effectiveExpectedOut5A =
          effectiveAmountIn5A === cachedAmounts.amountIn
            ? expectedOut5A
            : (expectedOut5A * effectiveAmountIn5A) / cachedAmounts.amountIn;
        const effectiveTolerance5A =
          prefixCalls5A.length > 0 && variableRateTolerance < 2n ? 2n : variableRateTolerance;
        const lowerTolerance5A = isCreditFamily && creditLowerTol5A > effectiveTolerance5A
          ? creditLowerTol5A
          : effectiveTolerance5A;
        const over5A = simulatedOut5A > effectiveExpectedOut5A ? simulatedOut5A - effectiveExpectedOut5A : 0n;
        const under5A = effectiveExpectedOut5A > simulatedOut5A ? effectiveExpectedOut5A - simulatedOut5A : 0n;
        if (simulatedOut5A > 0n && over5A <= effectiveTolerance5A && under5A <= lowerTolerance5A) {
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
          detail: `5A exact amountOut mismatch: BotVM=${simulatedOut5A} vs expected=${effectiveExpectedOut5A} (tolerance=${effectiveTolerance5A})`,
        };
      },
      evaluate5B: async ({ headSource: postSource, fundingSend, prior5ADetail }) => {
        const failure5A = prior5ADetail ?? "5A skipped";
        type BackrunCandidateAttempt = {
          readonly edge: SqlPriceEdge;
          readonly isReverse: boolean;
          readonly programKey: string;
          readonly leg: RuntimeAmountLeg;
          readonly expectedOut?: bigint;
          readonly expectedLowerTolerance?: bigint;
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
              expectedOut: credit5B.expectedOut,
              expectedLowerTolerance: credit5B.expectedLowerTolerance,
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
            const trialRev = await compileProductionCandidateLegs({
              purpose: "acceptance-program-verify",
              edge: input.reverseEdge,
              source: postSource,
              executor: input.executor,
              transactionOrigin: input.transactionOrigin,
              programKey: input.programEntry.programKey,
              ...(revIdentity ? { sourceIdentity: revIdentity } : {}),
              ignoreBindingCache: true,
              selectorDefinitions: new Map([[input.definition.selector.toLowerCase(), input.definition]]),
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
          const trialFwd5B = await compileProductionCandidateLegs({
            purpose: "acceptance-program-verify",
            edge: input.edge,
            source: postSource,
            executor: input.executor,
            transactionOrigin: input.transactionOrigin,
            programKey: input.programEntry.programKey,
            ...(fwdIdentity5B ? { sourceIdentity: fwdIdentity5B } : {}),
            ignoreBindingCache: true,
            selectorDefinitions: new Map([[input.definition.selector.toLowerCase(), input.definition]]),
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
            let twoStepFailure: string | null = null;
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
              const supTrial = await compileProductionCandidateLegs({
                purpose: "acceptance-program-verify",
                edge: supEdge,
                source: postSource,
                executor: input.executor,
                transactionOrigin: input.transactionOrigin,
                sourceIdentity: supIdentity,
                ignoreBindingCache: true,
                selectorDefinitions: new Map([[supEdge.selector.toLowerCase(), supDef]]),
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
                  const chk = verify5BOutputConservation({
                    outDelta,
                    effectiveAmountIn: mintedIn,
                    isReverse: attempt.isReverse,
                    expectedCreditOut: attempt.expectedOut,
                    expectedCreditLowerTolerance: attempt.expectedLowerTolerance,
                    cachedAmounts,
                    quotedRow: input.continuation.quotedRows.get(backrunEdge.candidateInstanceKey),
                  });
                  if (chk.ok) {
                    return {
                      passed: true,
                      witnessTxHash: txHash,
                      preStateExactMatch: false,
                      postVictimBackrunOk: true,
                    };
                  }
                  twoStepFailure = `${chk.reason} on ${backrunEdge.candidateInstanceKey} (${attempt.programKey})`;
                }
              } catch {
                continue;
              }
            }
            lastBackrunError =
              twoStepFailure ?? `unable to fund scaled-balance token ${backrunTokenIn} on ${backrunEdge.candidateInstanceKey}`;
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
            const chk5B = verify5BOutputConservation({
              outDelta: outDelta5B,
              effectiveAmountIn: backrunAmountIn,
              isReverse: attempt.isReverse,
              expectedCreditOut: attempt.expectedOut,
              expectedCreditLowerTolerance: attempt.expectedLowerTolerance,
              cachedAmounts,
              quotedRow: input.continuation.quotedRows.get(backrunEdge.candidateInstanceKey),
            });
            if (chk5B.ok) {
              return {
                passed: true,
                witnessTxHash: txHash,
                preStateExactMatch: false,
                postVictimBackrunOk: true,
              };
            }
            lastBackrunError = `${chk5B.reason} on ${backrunEdge.candidateInstanceKey} (${attempt.programKey})`;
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
  row: QuotedRowInfo | undefined,
  definition: SelectorNativeExecutionDefinition,
  execEntries: readonly SelectedExecutionProgram[],
  programBindings: SelectorProgramBindingStore,
): string | null {
  if (row?.variantId) {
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

export function familyHasUniqueDirectionProgram(
  execEntries: readonly SelectedExecutionProgram[],
  selector: string,
  invalidatedPrograms: ReadonlySet<string>,
): boolean {
  if (execEntries.length <= 1) return false;
  const dirCounts = new Map<string, number>();
  for (const entry of execEntries) {
    if (invalidatedPrograms.has(`${selector}:${entry.programKey}`)) continue;
    const dirs = (
      entry.program as {
        readonly routes?: {
          readonly directions?: ReadonlyArray<{ readonly id?: string; readonly enabled?: boolean }>;
        };
      }
    ).routes?.directions;
    if (!Array.isArray(dirs)) continue;
    for (const d of dirs) {
      if (d.enabled !== false && typeof d.id === "string" && d.id.length > 0) {
        dirCounts.set(d.id, (dirCounts.get(d.id) ?? 0) + 1);
      }
    }
  }
  for (const count of dirCounts.values()) {
    if (count === 1) return true;
  }
  return false;
}

function findUniqueProgramEntryByDirectionId(
  execEntries: readonly SelectedExecutionProgram[],
  directionId: string,
  selector: string,
  invalidatedPrograms: ReadonlySet<string>,
): SelectedExecutionProgram | null {
  if (!directionId) return null;
  const matches: SelectedExecutionProgram[] = [];
  for (const entry of execEntries) {
    if (invalidatedPrograms.has(`${selector}:${entry.programKey}`)) continue;
    const dirs = (
      entry.program as {
        readonly routes?: {
          readonly directions?: ReadonlyArray<{ readonly id?: string; readonly enabled?: boolean }>;
        };
      }
    ).routes?.directions;
    if (Array.isArray(dirs) && dirs.some((d) => d.enabled !== false && d.id === directionId)) {
      matches.push(entry);
    }
  }
  return matches.length === 1 ? matches[0]! : null;
}

function createBatchedJsonRpcIdentityReader(
  rpcUrl: string,
): (requests: readonly AdapterRequest[], source: CanonicalSource) => Promise<readonly AdapterRequestResult[]> {
  return async (requests, source) => {
    if (requests.length === 0) return [];
    const blockTag = source.hash;
    const provenance = Object.freeze({ kind: "acceptance-rpc", fingerprint: blockTag.toLowerCase() });

    const out: Array<AdapterRequestResult | undefined> = new Array(requests.length);
    const ethCallIndices: number[] = [];
    const remainingIndices: number[] = [];
    for (let i = 0; i < requests.length; i++) {
      if (requests[i]!.kind === "eth-call") ethCallIndices.push(i);
      else remainingIndices.push(i);
    }

    // Batch multiple eth_call requests through Multicall3.aggregate3 (1 eth_call = 26 CU vs 26*N CU).
    if (ethCallIndices.length >= 2) {
      try {
        const mcRpc = async (method: string, params: readonly unknown[]): Promise<unknown> => {
          const prepared = prepareGzipJsonRpcFetchInit(
            rpcUrl,
            JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          );
          const r = await fetch(rpcUrl, {
            method: "POST",
            headers: prepared.headers,
            body: prepared.body,
            signal: AbortSignal.timeout(15_000),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const parsed = (await r.json()) as { result?: unknown; error?: { message?: string } };
          if (parsed.error) throw new Error(parsed.error.message ?? "RPC error");
          return parsed.result;
        };
        const mcRes = await batchMulticall3Aggregate3({
          rpc: mcRpc,
          calls: ethCallIndices.map((idx) => {
            const req = requests[idx] as Extract<AdapterRequest, { kind: "eth-call" }>;
            return { target: req.to, callData: req.data, allowFailure: true };
          }),
          blockTag,
          chunkSize: 200,
          concurrency: 4,
        });
        for (let k = 0; k < ethCallIndices.length; k++) {
          const origIdx = ethCallIndices[k]!;
          const req = requests[origIdx] as Extract<AdapterRequest, { kind: "eth-call" }>;
          const r = mcRes[k]!;
          if (r.success) {
            out[origIdx] = {
              id: req.id,
              ok: true,
              source,
              provenance,
              completion: "returned",
              data: r.returnData,
            };
          } else if (req.completion === "return-or-revert-data") {
            out[origIdx] = {
              id: req.id,
              ok: true,
              source,
              provenance,
              completion: "reverted-as-declared",
              data: r.returnData || "0x",
            };
          } else {
            out[origIdx] = { id: req.id, ok: false, source, failure: "rpc" };
          }
        }
      } catch {
        for (const idx of ethCallIndices) remainingIndices.push(idx);
      }
    } else {
      for (const idx of ethCallIndices) remainingIndices.push(idx);
    }

    if (remainingIndices.length > 0) {
      const payload = remainingIndices.map((origIdx, idx) => {
        const req = requests[origIdx]!;
        if (req.kind === "eth-call") {
          return {
            jsonrpc: "2.0",
            id: idx + 1,
            method: "eth_call",
            params: [{ to: req.to, data: req.data }, blockTag],
          };
        }
        if (req.kind === "get-code") {
          return {
            jsonrpc: "2.0",
            id: idx + 1,
            method: "eth_getCode",
            params: [req.address, blockTag],
          };
        }
        return {
          jsonrpc: "2.0",
          id: idx + 1,
          method: "eth_getStorageAt",
          params: [req.address, req.slot, blockTag],
        };
      });
      const prepared = prepareGzipJsonRpcFetchInit(rpcUrl, JSON.stringify(payload));
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: prepared.headers,
        body: prepared.body,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        for (const origIdx of remainingIndices) {
          out[origIdx] = { id: requests[origIdx]!.id, ok: false, source, failure: "rpc" };
        }
      } else {
        const raw = (await res.json()) as unknown;
        const arr = Array.isArray(raw) ? raw : [raw];
        const byId = new Map<number, Record<string, unknown>>();
        for (const item of arr) {
          if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "number") {
            byId.set((item as { id: number }).id, item as Record<string, unknown>);
          }
        }
        for (let idx = 0; idx < remainingIndices.length; idx++) {
          const origIdx = remainingIndices[idx]!;
          const req = requests[origIdx]!;
          const item = byId.get(idx + 1);
          if (!item) {
            out[origIdx] = { id: req.id, ok: false, source, failure: "rpc" };
            continue;
          }
          if (item.error != null) {
            if (req.kind === "eth-call" && req.completion === "return-or-revert-data") {
              out[origIdx] = { id: req.id, ok: true, source, provenance, completion: "reverted-as-declared", data: "0x" };
            } else {
              out[origIdx] = { id: req.id, ok: false, source, failure: "rpc" };
            }
            continue;
          }
          const hex = typeof item.result === "string" ? item.result : "0x";
          out[origIdx] = {
            id: req.id,
            ok: true,
            source,
            provenance,
            completion: "returned",
            data: hex,
          };
        }
      }
    }
    return out.map((r, i) => r ?? { id: requests[i]!.id, ok: false, source, failure: "rpc" });
  };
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
  sourceStore?: WitnessSourceStore,
): Promise<ReadonlyMap<string, number>> {
  const out = new Map<string, number>();
  if (txHashes.length === 0) return out;
  const CHUNK_SIZE = 12;
  const MAX_ATTEMPTS = 6;
  const sleepBackoff = async (attempt: number): Promise<void> => {
    const delayMs = Math.min(6000, 350 * 2 ** attempt) + Math.floor(Math.random() * 150);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  };

  const runChunks = async () => {
    for (let start = 0; start < txHashes.length; start += CHUNK_SIZE) {
      let pending = txHashes.slice(start, start + CHUNK_SIZE);
      let lastRateLimitError: Error | undefined;

      for (let attempt = 0; attempt < MAX_ATTEMPTS && pending.length > 0; attempt++) {
        const payload = pending.map((hash, i) => ({
          jsonrpc: "2.0",
          id: i + 1,
          method: "eth_getTransactionByHash",
          params: [hash],
        }));
        const prepared = prepareGzipJsonRpcFetchInit(rpcUrl, JSON.stringify(payload));
        const res = await fetch(rpcUrl, {
          method: "POST",
          headers: prepared.headers,
          body: prepared.body,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status === 429 || res.status >= 500) {
          const status = res.status;
          await res.body?.cancel();
          if (status === 429) {
            lastRateLimitError = new Error("HTTP 429 Too Many Requests during eth_getTransactionByHash batch");
          }
          if (attempt + 1 < MAX_ATTEMPTS) {
            await sleepBackoff(attempt);
            continue;
          }
          if (lastRateLimitError) throw lastRateLimitError;
          break;
        }
        if (!res.ok) {
          await res.body?.cancel();
          break;
        }
        const parsed = (await res.json()) as
          | Array<{
              readonly id?: number;
              readonly result?: {
                readonly hash?: string;
                readonly from?: string;
                readonly to?: string | null;
                readonly input?: string;
                readonly data?: string;
                readonly value?: string;
                readonly nonce?: string | number;
                readonly blockNumber?: string | number;
                readonly blockHash?: string;
                readonly transactionIndex?: string | number;
              } | null;
              readonly error?: { readonly code?: number; readonly message?: string };
            }>
          | { readonly error?: { readonly code?: number; readonly message?: string } };
        if (!Array.isArray(parsed)) {
          const topMsg = parsed?.error?.message;
          if (topMsg && isRpcRateLimitError(topMsg)) {
            lastRateLimitError = new Error(`RPC 429 rate limit: ${topMsg}`);
            if (attempt + 1 < MAX_ATTEMPTS) {
              await sleepBackoff(attempt);
              continue;
            }
            throw lastRateLimitError;
          }
          break;
        }

        const retryHashes: string[] = [];
        for (let i = 0; i < parsed.length; i++) {
          const item = parsed[i];
          const reqIdx = typeof item?.id === "number" ? item.id - 1 : i;
          const reqHash = reqIdx >= 0 ? pending[reqIdx] : undefined;
          if (item?.error && isRpcRateLimitError(item.error.message)) {
            lastRateLimitError = new Error(`RPC 429 rate limit: ${item.error.message}`);
            if (reqHash) retryHashes.push(reqHash);
            continue;
          }
          const txRes = item?.result;
          const idxRaw = txRes?.transactionIndex;
          const hash = (txRes?.hash ?? reqHash)?.toLowerCase();
          if (!hash || idxRaw === undefined || idxRaw === null) continue;
          const txIndex = typeof idxRaw === "number" ? idxRaw : Number(idxRaw);
          if (Number.isSafeInteger(txIndex) && txIndex >= 0) {
            out.set(hash, txIndex);
            // Persist the full tx body into WitnessSourceStore so downstream Funnel Step 2,
            // Gate 3, and Rule 4.3 never pay a second 20-CU eth_getTransactionByHash!
            if (sourceStore && txRes && typeof txRes.from === "string" && txRes.blockNumber != null) {
              const blkNum = typeof txRes.blockNumber === "number" ? txRes.blockNumber : Number(txRes.blockNumber);
              const nonceNum = txRes.nonce !== undefined ? Number(txRes.nonce) : 0;
              if (Number.isSafeInteger(blkNum) && blkNum >= 0 && Number.isSafeInteger(nonceNum) && nonceNum >= 0) {
                const rawData = typeof txRes.input === "string" ? txRes.input : typeof txRes.data === "string" ? txRes.data : "0x";
                const rawVal = typeof txRes.value === "string" ? BigInt(txRes.value).toString() : "0";
                const blkHash = typeof txRes.blockHash === "string" ? txRes.blockHash.toLowerCase() : undefined;
                sourceStore.upsert(hash, {
                  blockNumber: blkNum,
                  ...(blkHash ? { blockHash: blkHash } : {}),
                  transactionIndex: txIndex,
                  tx: {
                    hash,
                    from: txRes.from.toLowerCase(),
                    to: typeof txRes.to === "string" ? txRes.to.toLowerCase() : null,
                    data: rawData,
                    value: rawVal,
                    nonce: nonceNum,
                    blockNumber: blkNum,
                    ...(blkHash ? { blockHash: blkHash } : {}),
                    transactionIndex: txIndex,
                  },
                });
              }
            }
          }
        }

        if (retryHashes.length === 0) {
          pending = [];
          break;
        }
        pending = retryHashes;
        if (attempt + 1 < MAX_ATTEMPTS) {
          await sleepBackoff(attempt);
        } else if (lastRateLimitError) {
          throw lastRateLimitError;
        }
      }
    }
  };

  if (sourceStore) {
    await sourceStore.withDeferredFlush(runChunks);
  } else {
    await runChunks();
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
  // Pre-seed txIndexCache from Gate 1 Parquet witness metadata (0 RPCs / 0 CU!).
  if (input.upstreamWitnesses) {
    for (const edge of input.quotedProgramEdges) {
      const ex = input.upstreamWitnesses.get(upstreamWitnessKey(edge));
      if (
        ex &&
        typeof ex.transactionIndex === "number" &&
        Number.isSafeInteger(ex.transactionIndex) &&
        ex.transactionIndex >= 0
      ) {
        const h = ex.txHash.toLowerCase();
        if (!input.txIndexCache.has(h)) {
          input.txIndexCache.set(h, ex.transactionIndex);
        }
      }
    }
  }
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
  readonly skipParquetGate4?: boolean;
  readonly rule43CausalProbers?: {
    readonly resolveCandidateTxs: Rule43CandidateTxResolverFn;
    readonly probeTx: Rule43ContractTxProbeFn;
    readonly probeSuppressed?: Rule43SuppressedProbeFn;
  };
  readonly claimGate2Transport?: ClaimGate2Transport;
  readonly claimGate3Replay?: ClaimGate3ReplayFn;
  readonly claimTraceCall?: ClaimTraceCallFn;
  readonly claimProbeObservability?: ClaimExternalObservabilityProbeFn;
  readonly claimInstancesOverride?: readonly ClaimInstanceRow[];
  readonly claimCensusOverride?: Readonly<Record<string, SelectorTxCensusEntry>>;
  readonly claimSourceSha256Override?: string;
}

export interface UnifiedAcceptanceRunResult {
  readonly receipt: ProtocolAcceptanceReceipt;
  readonly funnelReport: QuotedEdgeFunnelReport;
  readonly rule4Report?: Rule4AuditReport;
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

export interface VerifiedCreditPoolFlows {
  readonly inAssets: ReadonlySet<string>;
  readonly outAssets: ReadonlySet<string>;
  readonly forwardPairs: ReadonlySet<string>;
}

export interface VerifiedCreditEdgeFactInput {
  readonly selector: string;
  readonly poolAddress: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly verifiedForward?: boolean;
}

export interface AcceptanceFactStore {
  readonly quotedPoolsRevision: number;
  readonly quotedPoolSelectors: ReadonlyMap<string, ReadonlySet<string>>;
  readonly verifiedCreditPools: ReadonlyMap<string, ReadonlyMap<string, VerifiedCreditPoolFlows>>;
  readonly invalidatedProgramsRevision: number;
  readonly invalidatedPrograms: ReadonlyMap<string, string>;
  publishQuotedEdges(edges: Iterable<QuotedEdgeFactInput>): void;
  publishVerifiedCreditEdges(edges: Iterable<VerifiedCreditEdgeFactInput>): void;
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
  let verifiedCreditPools = new Map<string, Map<string, VerifiedCreditPoolFlows>>();
  let creditFingerprint = "";
  let invalidatedProgramsRevision = 0;
  const invalidatedPrograms = new Map<string, string>();

  return {
    get quotedPoolsRevision() {
      return quotedPoolsRevision;
    },
    get quotedPoolSelectors() {
      return quotedPoolSelectors;
    },
    get verifiedCreditPools() {
      return verifiedCreditPools;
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
    publishVerifiedCreditEdges(edges) {
      const mut = new Map<
        string,
        Map<string, { inAssets: Set<string>; outAssets: Set<string>; forwardPairs: Set<string> }>
      >();
      for (const e of edges) {
        const sel = e.selector.toLowerCase();
        const addr = e.poolAddress.toLowerCase();
        const tIn = normalizePhysicalAsset(e.tokenIn);
        const tOut = normalizePhysicalAsset(e.tokenOut);
        if (!tIn || !tOut || tIn === tOut) continue;
        let byPool = mut.get(sel);
        if (!byPool) {
          byPool = new Map();
          mut.set(sel, byPool);
        }
        let info = byPool.get(addr);
        if (!info) {
          info = { inAssets: new Set(), outAssets: new Set(), forwardPairs: new Set() };
          byPool.set(addr, info);
        }
        info.inAssets.add(tIn);
        info.outAssets.add(tOut);
        if (e.verifiedForward !== false) {
          info.forwardPairs.add(`${tIn}>${tOut}`);
        }
      }
      const fp = [...mut.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([sel, byPool]) => {
          const pStr = [...byPool.entries()]
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(
              ([addr, info]) =>
                `${addr}(${[...info.inAssets].sort().join(",")}|${[...info.outAssets].sort().join(",")}|${[...info.forwardPairs].sort().join(",")})`,
            )
            .join(",");
          return `${sel}:[${pStr}]`;
        })
        .join(";");
      if (fp !== creditFingerprint) {
        creditFingerprint = fp;
        verifiedCreditPools = mut;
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
export function computeGate1BucketExclusions(
  selector: string,
  domain: string | undefined,
  buckets: Readonly<Record<string, number>> | undefined,
  quotedPoolSelectors: ReadonlyMap<string, ReadonlySet<string>>,
  verifiedCreditPoolsForSelector?: ReadonlyMap<string, VerifiedCreditPoolFlows>,
): { readonly crossFamilyExcludedTxCount: number; readonly creditUnwindExcludedTxCount: number } {
  if (!buckets) return { crossFamilyExcludedTxCount: 0, creditUnwindExcludedTxCount: 0 };
  const selfSel = selector.toLowerCase();

  const isCrossFamilyAltSatisfied = (alt: string): boolean => {
    const parts = alt.split("|");
    if (parts.length !== 3) return false;
    const addr = parts[0]!.toLowerCase();
    const pid = parts[1]!.toLowerCase();
    if (pid === "~flow") return false;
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

  const isCreditUnwindAltSatisfied = (alt: string): boolean => {
    if (domain !== "credit" || !verifiedCreditPoolsForSelector) return false;
    const parts = alt.split("|");
    if (parts.length !== 3 || parts[1] !== "~flow") return false;
    const addr = parts[0]!.toLowerCase();
    const flowParts = parts[2]!.split(">");
    if (flowParts.length !== 2) return false;
    const inAsset = normalizePhysicalAsset(flowParts[0]!);
    const outAsset = normalizePhysicalAsset(flowParts[1]!);
    const poolInfo = verifiedCreditPoolsForSelector.get(addr);
    if (!poolInfo) return false;
    // Unidirectional vault constraint: single fixed debt asset and disjoint collateral/debt sets
    if (poolInfo.outAssets.size !== 1) return false;
    for (const d of poolInfo.outAssets) {
      if (poolInfo.inAssets.has(d)) return false;
    }
    // Exact reverse flow: uncovered call moved inAsset(repay) -> outAsset(withdraw); forward must verify outAsset -> inAsset
    return poolInfo.forwardPairs.has(`${outAsset}>${inAsset}`);
  };

  let crossFamilyExcludedTxCount = 0;
  let creditUnwindExcludedTxCount = 0;
  for (const [comboKey, count] of Object.entries(buckets)) {
    if (!(count > 0)) continue;
    const clauses = comboKey.split("&").filter(Boolean);
    if (clauses.length === 0) continue;
    const crossSatisfied = clauses.every((clause) =>
      clause.split(";").filter(Boolean).some(isCrossFamilyAltSatisfied),
    );
    if (crossSatisfied) {
      crossFamilyExcludedTxCount += count;
      continue;
    }
    if (domain === "credit") {
      const combinedSatisfied = clauses.every((clause) =>
        clause
          .split(";")
          .filter(Boolean)
          .some((alt) => isCrossFamilyAltSatisfied(alt) || isCreditUnwindAltSatisfied(alt)),
      );
      if (combinedSatisfied) {
        creditUnwindExcludedTxCount += count;
      }
    }
  }
  return { crossFamilyExcludedTxCount, creditUnwindExcludedTxCount };
}

export function computeCrossFamilyBucketExclusion(
  selector: string,
  buckets: Readonly<Record<string, number>> | undefined,
  quotedPoolSelectors: ReadonlyMap<string, ReadonlySet<string>>,
): number {
  return computeGate1BucketExclusions(selector, undefined, buckets, quotedPoolSelectors).crossFamilyExcludedTxCount;
}

export async function runUnifiedProtocolAcceptance(
  options: UnifiedAcceptanceRunOptions = {},
): Promise<UnifiedAcceptanceRunResult> {
  const venuesRoot = resolve(options.venuesRoot ?? defaultVenuesRoot);
  const layout = resolveAcceptanceLayout(options.acceptanceRoot ?? DEFAULT_PROTOCOL_ACCEPTANCE_ROOT);
  const environment = options.environment ?? process.env;
  const executor = options.executor ?? DEFAULT_SEARCHER_EXECUTOR;
  const transactionOrigin = options.transactionOrigin ?? DEFAULT_SEARCHER_OWNER;

  const allFamilies = discoverAdaptedSelectorFamilies(venuesRoot, environment);
  assert(allFamilies.length > 0, `no adapted selector families found under ${venuesRoot}`);
  const claimFamilies = allFamilies.filter((f) => f.domain === "claim");
  const families = allFamilies.filter((f) => f.domain !== "claim");

  let currentHead = options.currentHead;
  if (currentHead === undefined && options.rpcUrl) {
    const rpc = createGzipJsonRpcProvider(options.rpcUrl);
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

  // Pin SQL topology fold cache strictly inside layout for the entire acceptance run
  // (covering both Live warm and cache-reuse Stage B probes).
  const prevTopologyCacheFile = process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE;
  process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = join(
    resolveAcceptanceLiveDirs(layout).dirs.stateDir,
    "sql-topology-cache.json",
  );
  const nodeFundingCachePath = join(layout.pricesDir, "node-funding-cache.json");
  loadNodeFundingCacheFromFile(nodeFundingCachePath, sharedGate3FundingCache);
  try {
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
      (options.rpcUrl
        ? (hashes: readonly string[]) => batchFetchTxIndicesByRpc(options.rpcUrl!, hashes, bundle.witnessSourceStore)
        : undefined);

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
      creditUnwindExcludedTxCount: number;
      validSelectorTxCount: number;
      coveredTxCount: number;
      fullyCoveredTxCount: number;
      txDiscoveryPct: number | null;
      fullTxDiscoveryPct: number | null;
      dormantZeroTx: boolean;
      discoveredEdges: number;
      objectiveExcludedEdges: number;
      effectiveQuotableEdges: number;
      quotedEdges: number;
      effectiveQuotedPct: number | null;
      depletedNoViableDepth: boolean;
      edgesByProgramKey: Map<string, SqlPriceEdge[]>;
      standbyEdgesByProgramKey: Map<string, SqlPriceEdge[]>;
      bindingConflictErrors: string[];
      readonly programRecords: Array<ProgramAcceptanceRecord | undefined>;
      programCountMismatch: boolean;
      allProgramsVerified: boolean;
      refreshCompletenessOk: boolean;
      rule4FailureReasons: string[];
    }

    const acceptanceSelectorScope = resolveHostSelectorScope({
      hostKind: "acceptance",
      admitCandidateSelectors: true,
      activeSelectors: families.map((f) => f.selector),
    });
    assert.equal(acceptanceSelectorScope.mode, "acceptance-all-adapted");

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
        creditUnwindExcludedTxCount: 0,
        validSelectorTxCount: 0,
        coveredTxCount: 0,
        fullyCoveredTxCount: 0,
        txDiscoveryPct: null,
        fullTxDiscoveryPct: null,
        dormantZeroTx: false,
        discoveredEdges: 0,
        objectiveExcludedEdges: 0,
        effectiveQuotableEdges: 0,
        quotedEdges: 0,
        effectiveQuotedPct: null,
        depletedNoViableDepth: false,
        edgesByProgramKey: new Map(),
        standbyEdgesByProgramKey: new Map(),
        bindingConflictErrors: [],
        programRecords: new Array<ProgramAcceptanceRecord | undefined>(execEntries.length),
        programCountMismatch: execEntries.length !== family.programIds.length,
        allProgramsVerified: execEntries.length > 0 && execEntries.length === family.programIds.length,
        refreshCompletenessOk: true,
        rule4FailureReasons: [],
      };
    });

    let funnelReport!: QuotedEdgeFunnelReport;
    const rawFunnelRowBySelector = new Map<string, SelectorFunnelGateRow>();

    // Gate 1: Minimum deduplicated tx coverage; self-updates from facts.quotedPoolSelectors.
    let gate1SeenPoolRev = -1;
    const recomputeGate1Metrics = (facts: AcceptanceFactStore): boolean => {
      if (facts.quotedPoolsRevision === gate1SeenPoolRev) return false;
      gate1SeenPoolRev = facts.quotedPoolsRevision;
      for (const ctx of familyContexts) {
        const selectorTxCount = ctx.census?.selectorTxCount ?? 0;
        const physicalExcludedTxCount = ctx.census?.classifiedExcludedTxCount ?? 0;
        const coveredTxCount = ctx.census?.coveredTxCount ?? 0;
        const { crossFamilyExcludedTxCount, creditUnwindExcludedTxCount } = computeGate1BucketExclusions(
          ctx.sel,
          ctx.family.domain ?? ctx.def.domain,
          ctx.census?.crossFamilyCollisionBuckets,
          facts.quotedPoolSelectors,
          facts.verifiedCreditPools.get(ctx.sel),
        );
        const validSelectorTxCount = Math.max(
          coveredTxCount,
          selectorTxCount - physicalExcludedTxCount - crossFamilyExcludedTxCount - creditUnwindExcludedTxCount,
        );
        ctx.selectorTxCount = selectorTxCount;
        ctx.physicalExcludedTxCount = physicalExcludedTxCount;
        ctx.crossFamilyExcludedTxCount = crossFamilyExcludedTxCount;
        ctx.creditUnwindExcludedTxCount = creditUnwindExcludedTxCount;
        ctx.coveredTxCount = coveredTxCount;
        ctx.validSelectorTxCount = validSelectorTxCount;
        const rawFullyCovered = ctx.census?.fullyCoveredTxCount ?? coveredTxCount;
        const effectiveFullyCoveredTxCount = Math.min(coveredTxCount, rawFullyCovered + crossFamilyExcludedTxCount);
        ctx.fullyCoveredTxCount = effectiveFullyCoveredTxCount;
        ctx.dormantZeroTx = validSelectorTxCount === 0 && coveredTxCount === 0 && ctx.selEdges.length === 0;
        ctx.txDiscoveryPct =
          validSelectorTxCount === 0
            ? null
            : Number(((coveredTxCount / validSelectorTxCount) * 100).toFixed(2));
        ctx.fullTxDiscoveryPct =
          validSelectorTxCount === 0
            ? null
            : Number(((effectiveFullyCoveredTxCount / validSelectorTxCount) * 100).toFixed(2));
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

    // Gate 2: Minimum effective quoted coverage from shared Live cold pricing and the unquoted funnel.
    let gate2SeenInvalidProgRev = -1;
    const recomputeGate2BindingsAndFacts = (facts: AcceptanceFactStore): boolean => {
      const verifiedQuotedFacts: QuotedEdgeFactInput[] = [];
      const verifiedCreditFacts: VerifiedCreditEdgeFactInput[] = [];
      for (const ctx of familyContexts) {
        const fRow = rawFunnelRowBySelector.get(ctx.sel);
        const discoveredEdges = fRow?.discovered ?? 0;
        const objectiveExcludedEdges = fRow?.objectiveExcluded ?? 0;
        const effectiveQuotableEdges = fRow?.effectiveDenominator ?? 0;
        const isCreditFamily = (ctx.family.domain ?? ctx.def.domain) === "credit";
        const isOracleStandbyCapable = Boolean(ctx.def.oracleTouch);

        const byProg = new Map<string, SqlPriceEdge[]>();
        const standbyByProg = new Map<string, SqlPriceEdge[]>();
        const pendingOracleStandbyFacts: QuotedEdgeFactInput[] = [];
        let validQuotedCount = 0;
        let invalidatedEdgeCount = ctx.bindingConflictErrors.length;
        for (const edge of ctx.selEdges) {
          const quotedRow = bundle.continuation.quotedRows.get(edge.candidateInstanceKey);
          if (!quotedRow) {
            if (isCreditFamily || isOracleStandbyCapable) {
              const pKeyExcl = resolveProgramKeyForQuotedEdge(
                edge,
                undefined,
                ctx.def,
                ctx.execEntries,
                bundle.programBindings,
              );
              const progInvalid = Boolean(pKeyExcl && facts.invalidatedPrograms.has(`${ctx.sel}:${pKeyExcl}`));
              const validExcl =
                !progInvalid &&
                (funnelReport.objectiveExcludedEdgeIds.has(edge.candidateInstanceKey) ||
                  bundle.exclusionStore.getValidExclusion(ctx.def, edge.candidateInstanceKey, {
                    currentBlock: bundle.anchorBlock,
                    maxAgeBlocks: ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
                  }) !== undefined);
              if (isCreditFamily) {
                verifiedCreditFacts.push({
                  selector: ctx.sel,
                  poolAddress: edge.poolAddress,
                  tokenIn: edge.tokenIn,
                  tokenOut: edge.tokenOut,
                  verifiedForward: validExcl,
                });
              }
              if (isOracleStandbyCapable && (validExcl || (!progInvalid && Boolean(pKeyExcl)))) {
                if (pKeyExcl) {
                  const sList = standbyByProg.get(pKeyExcl) ?? [];
                  sList.push(edge);
                  standbyByProg.set(pKeyExcl, sList);
                }
                pendingOracleStandbyFacts.push({
                  edgeId: edge.candidateInstanceKey,
                  selector: ctx.sel,
                  poolAddress: edge.poolAddress,
                  poolId: edge.poolId,
                  programKey: pKeyExcl,
                });
              }
            }
            continue;
          }
          const pKey = resolveProgramKeyForQuotedEdge(edge, quotedRow, ctx.def, ctx.execEntries, bundle.programBindings);
          if (pKey && facts.invalidatedPrograms.has(`${ctx.sel}:${pKey}`)) {
            invalidatedEdgeCount++;
            if (isCreditFamily) {
              verifiedCreditFacts.push({
                selector: ctx.sel,
                poolAddress: edge.poolAddress,
                tokenIn: edge.tokenIn,
                tokenOut: edge.tokenOut,
                verifiedForward: false,
              });
            }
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
          if (isCreditFamily) {
            verifiedCreditFacts.push({
              selector: ctx.sel,
              poolAddress: edge.poolAddress,
              tokenIn: edge.tokenIn,
              tokenOut: edge.tokenOut,
              verifiedForward: true,
            });
          }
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
        const oracleFamilyGate2Passing =
          invalidatedEdgeCount === 0 &&
          (ctx.depletedNoViableDepth ||
            (validQuotedCount > 0 &&
              effectiveQuotableEdges > 0 &&
              ctx.effectiveQuotedPct !== null &&
              ctx.effectiveQuotedPct >= ACCEPTANCE_GATE2_MIN_QUOTED_PCT));
        if (isOracleStandbyCapable && oracleFamilyGate2Passing && pendingOracleStandbyFacts.length > 0) {
          verifiedQuotedFacts.push(...pendingOracleStandbyFacts);
          ctx.standbyEdgesByProgramKey = standbyByProg;
        } else {
          ctx.standbyEdgesByProgramKey = new Map();
        }
      }
      facts.publishQuotedEdges(verifiedQuotedFacts);
      facts.publishVerifiedCreditEdges(verifiedCreditFacts);
      gate2SeenInvalidProgRev = facts.invalidatedProgramsRevision;
      return true;
    };

    const priorReceiptForFunnel = readAcceptanceReceipt(layout.receiptFile);
    const priorFunnelBaseline = readFunnelBaselineState(
      layout.pricesDir,
      bundle.anchorBlock,
      bundle.anchorBlockHash,
    );
    const unchangedFunnelSelectors = new Set<string>();
    const deltaOnlyFunnelSelectors = new Set<string>();
    const deltaProbeEdgeIdsBySelector = new Map<string, ReadonlySet<string>>();
    if (
      bundle.reusedTables &&
      priorReceiptForFunnel &&
      priorReceiptForFunnel.tableAnchorBlock === bundle.anchorBlock
    ) {
      for (const ctx of familyContexts) {
        const prevRec = priorReceiptForFunnel.families[ctx.sel];
        if (!prevRec || prevRec.anchorBlock !== bundle.anchorBlock) continue;
        const prevGate2Passed =
          prevRec.metrics.depletedNoViableDepth === true ||
          (prevRec.metrics.quotedEdges > 0 &&
            prevRec.metrics.effectiveQuotableEdges > 0 &&
            prevRec.metrics.effectiveQuotedPct !== null &&
            prevRec.metrics.effectiveQuotedPct >= ACCEPTANCE_GATE2_MIN_QUOTED_PCT);
        if (!prevGate2Passed) continue;
        const pricingSame =
          prevRec.pricingHashVersion === PRICING_HASH_SCHEMA_VERSION && prevRec.pricingHash
            ? prevRec.pricingHash === ctx.family.pricingHash
            : prevRec.pricingHash === ctx.family.pricingHash ||
              prevRec.semanticDigest === ctx.family.semanticDigest;
        if (!pricingSame) continue;
        let currentRawQuoted = 0;
        const currentUnquotedIds: string[] = [];
        for (const e of ctx.selEdges) {
          if (bundle.continuation.quotedRows.has(e.candidateInstanceKey)) {
            currentRawQuoted += 1;
          } else {
            currentUnquotedIds.push(e.candidateInstanceKey);
          }
        }
        if (
          ctx.selEdges.length === prevRec.metrics.discoveredEdges &&
          currentRawQuoted === prevRec.metrics.quotedEdges
        ) {
          unchangedFunnelSelectors.add(ctx.sel);
        } else if (
          priorFunnelBaseline &&
          Array.isArray(priorFunnelBaseline.unquotedEdgeIdsBySelector[ctx.sel]) &&
          (ctx.selEdges.length === prevRec.metrics.discoveredEdges ||
            (bundle.deltaNewEdgeIds !== undefined &&
              prevRec.discoveryHash !== undefined &&
              prevRec.discoveryHash === ctx.family.discoveryHash))
        ) {
          const prevUnquotedSet = new Set(priorFunnelBaseline.unquotedEdgeIdsBySelector[ctx.sel]!);
          const newlyUnquoted = currentUnquotedIds.filter((id) => !prevUnquotedSet.has(id));
          if (newlyUnquoted.length === 0) {
            unchangedFunnelSelectors.add(ctx.sel);
          } else {
            deltaOnlyFunnelSelectors.add(ctx.sel);
            deltaProbeEdgeIdsBySelector.set(ctx.sel, new Set(newlyUnquoted));
          }
        } else if (
          bundle.deltaNewEdgeIds !== undefined &&
          prevRec.discoveryHash !== undefined &&
          prevRec.discoveryHash === ctx.family.discoveryHash
        ) {
          deltaOnlyFunnelSelectors.add(ctx.sel);
          deltaProbeEdgeIdsBySelector.set(ctx.sel, bundle.deltaNewEdgeIds);
        }
      }
    }

    const effectiveFunnelClassifier: OnChainClassifier | undefined =
      bundle.classifier && (unchangedFunnelSelectors.size > 0 || deltaOnlyFunnelSelectors.size > 0)
        ? {
            async classifyTargets(targets) {
              const filtered = targets.filter((t) => {
                const sel = t.edge.selector.toLowerCase();
                if (unchangedFunnelSelectors.has(sel)) return false;
                if (deltaOnlyFunnelSelectors.has(sel)) {
                  const allowed = deltaProbeEdgeIdsBySelector.get(sel) ?? bundle.deltaNewEdgeIds;
                  if (!allowed || !allowed.has(t.edge.candidateInstanceKey)) return false;
                }
                return true;
              });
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
          const deltaInfo = deltaOnlyFunnelSelectors.size > 0 ? `, ${deltaOnlyFunnelSelectors.size} delta-only` : "";
          console.error(
            `[accept/funnel] Running Gate 2 (shared Live cold pricing + 3-layer objective exclusion funnel) on ${funnelEdges.length} edges (${activeFunnelFamilies}/${familyContexts.length} family(s) active for RPC probe${deltaInfo}, ${unchangedFunnelSelectors.size} pricingHash-cached)...`,
          );
        }
        const runFunnel = (edgesToRun: readonly SqlPriceEdge[], cls: OnChainClassifier | undefined) =>
          analyzeQuotedEdgeFunnel({
            edges: edgesToRun,
            continuation: bundle.continuation,
            selectorDefinitions: bundle.selectorDefinitions,
            store: bundle.exclusionStore,
            classifier: cls,
            maxCacheAgeBlocks: ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
          });
        funnelReport = await withProgramBindingStore(bundle.programBindings, () =>
          bundle.programBindings.withDeferredFlush(() =>
            bundle.witnessSourceStore
              ? bundle.witnessSourceStore.withDeferredFlush(() => runFunnel(funnelEdges, effectiveFunnelClassifier))
              : runFunnel(funnelEdges, effectiveFunnelClassifier),
          ),
        );
        rawFunnelRowBySelector.clear();
        for (const r of funnelReport.rows) {
          rawFunnelRowBySelector.set(r.selector.toLowerCase(), r);
        }

        // Lossless zero-false-FAIL safety fallback: if any conservatively skipped or delta-probed
        // family dipped below ACCEPTANCE_GATE2_MIN_QUOTED_PCT, re-probe that entire family with
        // the full classifier so no old gap or transient timeout can ever cause a false FAIL.
        if (bundle.classifier && (unchangedFunnelSelectors.size > 0 || deltaOnlyFunnelSelectors.size > 0)) {
          const fallbackSelectors = new Set<string>();
          for (const sel of [...unchangedFunnelSelectors, ...deltaOnlyFunnelSelectors]) {
            const row = rawFunnelRowBySelector.get(sel);
            if (!row) continue;
            if (row.status === "FAIL") {
              fallbackSelectors.add(sel);
            }
          }
          if (fallbackSelectors.size > 0) {
            if (options.rpcUrl) {
              console.error(
                `[accept/funnel] Conservative delta dip below ${ACCEPTANCE_GATE2_MIN_QUOTED_PCT}% on ${fallbackSelectors.size} family(s) [${[...fallbackSelectors].join(", ")}] -> running full family re-probe fallback...`,
              );
            }
            const fallbackClassifier: OnChainClassifier = {
              async classifyTargets(targets) {
                const scoped = targets.filter((t) => fallbackSelectors.has(t.edge.selector.toLowerCase()));
                if (scoped.length === 0) return new Map();
                return bundle.classifier!.classifyTargets(scoped);
              },
            };
            const fallbackReport = await withProgramBindingStore(bundle.programBindings, () =>
              bundle.programBindings.withDeferredFlush(() =>
                bundle.witnessSourceStore
                  ? bundle.witnessSourceStore.withDeferredFlush(() => runFunnel(funnelEdges, fallbackClassifier))
                  : runFunnel(funnelEdges, fallbackClassifier),
              ),
            );
            const mergedExcluded = new Set(funnelReport.objectiveExcludedEdgeIds);
            for (const id of fallbackReport.objectiveExcludedEdgeIds) mergedExcluded.add(id);
            const mergedRows = funnelReport.rows.map((r) => {
              const sel = r.selector.toLowerCase();
              if (!fallbackSelectors.has(sel)) return r;
              const updated = fallbackReport.rows.find((fr) => fr.selector.toLowerCase() === sel);
              return updated ?? r;
            });
            funnelReport = {
              ...funnelReport,
              rows: mergedRows,
              objectiveExcludedEdgeIds: mergedExcluded,
            };
            for (const r of mergedRows) {
              rawFunnelRowBySelector.set(r.selector.toLowerCase(), r);
            }
          }
        }

        // Offline unique direction -> programKey identity binding for ALL unquoted edges of direction-partitioned multi-program families.
        // Never pairs by array index, never counts identity binding as quotedEdges, and rejects conflicting bindings.
        if (options.rpcUrl && /^0x[0-9a-f]{64}$/i.test(bundle.anchorBlockHash)) {
          const identityReadRequests = createBatchedJsonRpcIdentityReader(options.rpcUrl);
          const source: CanonicalSource = {
            number: bundle.anchorBlock,
            hash: bundle.anchorBlockHash.toLowerCase(),
            generation: 1,
          };
          const candidatesToBind: Array<{ readonly ctx: FamilyEvaluationContext; readonly edge: SqlPriceEdge }> = [];
          const selectorByEdgeKey = new Map<string, string>();
          for (const ctx of familyContexts) {
            const isCreditFamily = (ctx.family.domain ?? ctx.def.domain) === "credit";
            const hasUniqueDirProgram =
              !isCreditFamily && familyHasUniqueDirectionProgram(ctx.execEntries, ctx.sel, facts.invalidatedPrograms);
            for (const edge of ctx.selEdges) {
              selectorByEdgeKey.set(edge.candidateInstanceKey, ctx.sel);
              if (!hasUniqueDirProgram) continue;
              if (bundle.continuation.quotedRows.has(edge.candidateInstanceKey)) continue;
              candidatesToBind.push({ ctx, edge });
            }
          }
          if (candidatesToBind.length > 0) {
            let newlyBoundCount = 0;
            const BATCH = 24;
            const resolvedBindings: Array<{
              readonly ctx: FamilyEvaluationContext;
              readonly edgeKey: string;
              readonly programKey: string;
              readonly programId: string;
            }> = [];
            for (let i = 0; i < candidatesToBind.length; i += BATCH) {
              const slice = candidatesToBind.slice(i, i + BATCH);
              await Promise.all(
                slice.map(async ({ ctx, edge }) => {
                  try {
                    const idRes = await readSelectorSourceIdentity({
                      definition: ctx.def,
                      edge,
                      source,
                      readRequests: identityReadRequests,
                    });
                    if (idRes.matches.length !== 1) return;
                    const directionId = idRes.matches[0]!.direction;
                    if (typeof directionId !== "string" || directionId.length === 0) return;
                    const matchedEntry = findUniqueProgramEntryByDirectionId(
                      ctx.execEntries,
                      directionId,
                      ctx.sel,
                      facts.invalidatedPrograms,
                    );
                    if (!matchedEntry) return;
                    const existingBound =
                      bundle.programBindings.getValidProgramKey(ctx.def, edge.candidateInstanceKey) ??
                      defaultProgramBindingStore.getValidProgramKey(ctx.def, edge.candidateInstanceKey);
                    if (existingBound && existingBound !== matchedEntry.programKey) {
                      ctx.bindingConflictErrors.push(
                        `program binding conflict on ${edge.candidateInstanceKey}: existing=${existingBound} vs verifiedIdentity(${directionId})=${matchedEntry.programKey}`,
                      );
                      return;
                    }
                    if (existingBound === matchedEntry.programKey) return;
                    const matchedIdx = ctx.execEntries.indexOf(matchedEntry);
                    const programId = String(
                      (matchedEntry.program as { readonly id?: string }).id ??
                        (matchedIdx >= 0 ? ctx.family.programIds[matchedIdx] : undefined) ??
                        matchedEntry.programKey,
                    );
                    resolvedBindings.push({
                      ctx,
                      edgeKey: edge.candidateInstanceKey,
                      programKey: matchedEntry.programKey,
                      programId,
                    });
                  } catch {
                    // Unverified / failed identity reads never produce a binding.
                  }
                }),
              );
            }
            if (resolvedBindings.length > 0) {
              bundle.programBindings.withDeferredFlush(() => {
                for (const b of resolvedBindings) {
                  bundle.programBindings.bind(b.edgeKey, b.programKey, b.programId, b.ctx.sel);
                  newlyBoundCount++;
                }
              });
              bundle.programBindings.exportSelectorFiles(layout.programBindingsDir, selectorByEdgeKey);
              console.error(
                `[accept/gate2] Verified unique offline direction bindings for ${newlyBoundCount} dormant multi-program edges.`,
              );
            }
          }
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
      const g1Ok = ctx.txDiscoveryPct !== null && ctx.txDiscoveryPct >= ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT;
      const g2Ok =
        ctx.depletedNoViableDepth ||
        (ctx.quotedEdges > 0 &&
          ctx.effectiveQuotableEdges > 0 &&
          ctx.effectiveQuotedPct !== null &&
          ctx.effectiveQuotedPct >= ACCEPTANCE_GATE2_MIN_QUOTED_PCT);
      return g1Ok && g2Ok;
    };

    const collectZeroHitChallengeEdges = (
      ctx: FamilyEvaluationContext,
      entry: SelectedExecutionProgram,
    ): SqlPriceEdge[] => {
      if (!isFamilyGate1And2Passing(ctx) || ctx.dormantZeroTx || ctx.depletedNoViableDepth) {
        return [];
      }
      const unquotedGapEdges = ctx.selEdges.filter(
        (e) =>
          !bundle.continuation.quotedRows.has(e.candidateInstanceKey) &&
          !funnelReport.objectiveExcludedEdgeIds.has(e.candidateInstanceKey) &&
          bundle.exclusionStore.getValidExclusion(ctx.def, e.candidateInstanceKey, {
            currentBlock: bundle.anchorBlock,
            maxAgeBlocks: ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
          }) === undefined,
      );
      if (unquotedGapEdges.length === 0) return [];
      return unquotedGapEdges.filter((e) => {
        const boundKey =
          bundle.programBindings.getValidProgramKey(ctx.def, e.candidateInstanceKey) ??
          defaultProgramBindingStore.getValidProgramKey(ctx.def, e.candidateInstanceKey);
        return boundKey === undefined || boundKey === entry.programKey;
      });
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
            if (rec.failureReason) {
              ctx.programRecords[i] = {
                ...rec,
                quotedEdges: 0,
                backrunReplayOk: false,
                standbyZeroHit: false,
              };
              allOk = false;
            } else if (rec.backrunReplayOk) {
              ctx.programRecords[i] = {
                ...rec,
                quotedEdges: 0,
                backrunReplayOk: true,
                standbyZeroHit: true,
              };
            } else if (g12Ok) {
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
          readonly quotedEdgesCount: number;
          readonly isZeroQuoteChallenge: boolean;
          readonly branches: readonly { readonly branchId: string; readonly edges: readonly SqlPriceEdge[] }[];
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
            const isZeroQuoteChallenge = pQuotedCount === 0;
            const evalEdges = isZeroQuoteChallenge ? collectZeroHitChallengeEdges(ctx, entry) : boundEdges;

            if (evalEdges.length === 0) {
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

            const branches = partitionProgramEdgesIntoVerificationBranches(ctx.def, entry, evalEdges);
            const cacheKey = `${ctx.sel}:${programHash}`;
            const cached = replayCache[cacheKey];
            const currentCompilerFingerprint = computeAcceptanceCapabilityFingerprints().capabilities.compiler ?? "";
            const branchesCached =
              cached !== undefined &&
              cached.passed &&
              cached.programHash === programHash &&
              currentCompilerFingerprint.length > 0 &&
              cached.compilerFingerprint === currentCompilerFingerprint &&
              (branches.length <= 1 ||
                (Array.isArray(cached.verifiedBranchIds) &&
                  branches.every((b) => cached.verifiedBranchIds!.includes(b.branchId))));
            if (branchesCached) {
              ctx.programRecords[i] = {
                programId,
                programKey: entry.programKey,
                programHash,
                quotedEdges: pQuotedCount,
                backrunReplayOk: true,
                ...(isZeroQuoteChallenge ? { standbyZeroHit: true } : {}),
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
              quotedEdgesCount: pQuotedCount,
              isZeroQuoteChallenge,
              branches,
            });
          }
        }

        if (pendingReplayJobs.length > 0) {
          const resolvedGate3Witnesses =
            bundle.upstreamWitnesses ??
            (bundle.getUpstreamWitnesses ? await bundle.getUpstreamWitnesses() : undefined);
          const runBatch = () =>
            Promise.all(
            pendingReplayJobs.map(async (job) => {
              const {
                familyCtx,
                slotIndex,
                entry,
                programId,
                programHash,
                cacheKey,
                quotedEdgesCount,
                isZeroQuoteChallenge,
                branches,
              } = job;
              const { family, sel, selEdges, def } = familyCtx;

              const branchResults: PrefixReplayWitnessResult[] = [];
              let failedBranchId: string | null = null;
              let lastBranchResult: PrefixReplayWitnessResult | null = null;

              for (const branch of branches) {
                const candidates = await replayLimiter.run(() =>
                  rankWitnessCandidatesByTxIndex({
                    quotedProgramEdges: branch.edges,
                    upstreamWitnesses: resolvedGate3Witnesses,
                    txIndexCache,
                    sourceStore: bundle.witnessSourceStore,
                    lookupTxIndices,
                    poolSize: 8,
                    maxCandidates: 3,
                  }),
                );

                let branchRes: PrefixReplayWitnessResult | null = null;
                for (const witnessEdge of candidates) {
                  const witnessExample = resolvedGate3Witnesses?.get(upstreamWitnessKey(witnessEdge));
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
                  branchRes = attempt;
                  if (attempt.passed) break;
                }
                assert(branchRes, `no witness candidate evaluated for ${programId} (${branch.branchId})`);
                lastBranchResult = branchRes;
                if (!branchRes.passed) {
                  failedBranchId = branch.branchId;
                  break;
                }
                branchResults.push(branchRes);
              }

              const allBranchesPassed = failedBranchId === null && branchResults.length === branches.length;
              const replayRes: PrefixReplayWitnessResult = allBranchesPassed
                ? {
                    passed: true,
                    witnessTxHash: branchResults[0]!.witnessTxHash,
                    preStateExactMatch: branchResults.every((r) => r.preStateExactMatch),
                    postVictimBackrunOk: branchResults.some((r) => r.postVictimBackrunOk),
                  }
                : {
                    passed: false,
                    witnessTxHash: lastBranchResult?.witnessTxHash ?? null,
                    preStateExactMatch: false,
                    postVictimBackrunOk: false,
                    failureReason:
                      branches.length > 1 && failedBranchId !== null
                        ? `branch [${failedBranchId}] ${lastBranchResult?.failureReason ?? `program ${programId} prefix/backrun replay failed`}`
                        : lastBranchResult?.failureReason,
                  };

              if (options.rpcUrl) {
                const txLower = replayRes.witnessTxHash?.toLowerCase();
                const txIdxInfo = txLower && txIndexCache.has(txLower) ? ` txIdx=${txIndexCache.get(txLower)}` : "";
                const modeInfo = replayRes.passed
                  ? replayRes.preStateExactMatch
                    ? " mode=BlockScan(5A)"
                    : " mode=Backrun(5B)"
                  : "";
                console.error(
                  `[accept/replay] ${sel} ${programId} quoted=${quotedEdgesCount}${isZeroQuoteChallenge ? "(0-hit-challenge)" : ""} branches=${branches.length} status=${replayRes.passed ? "PASS" : "FAIL"}${modeInfo}${txIdxInfo} conc=${replayLimiter.currentLimit} tx=${replayRes.witnessTxHash ?? "n/a"}${replayRes.failureReason ? " reason=" + replayRes.failureReason : ""}`,
                );
              }

              if (replayRes.passed) {
                replayCache[cacheKey] = {
                  programHash,
                  semanticDigest: family.semanticDigest,
                  compilerFingerprint: computeAcceptanceCapabilityFingerprints().capabilities.compiler ?? "",
                  selector: sel,
                  programKey: entry.programKey,
                  programId,
                  verifiedAtMs: nowMs,
                  passed: true,
                  witnessTxHash: replayRes.witnessTxHash,
                  preStateExactMatch: replayRes.preStateExactMatch,
                  postVictimBackrunOk: replayRes.postVictimBackrunOk,
                  verifiedBranchIds: branches.map((b) => b.branchId),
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
                  quotedEdges: quotedEdgesCount,
                  backrunReplayOk: true,
                  ...(isZeroQuoteChallenge ? { standbyZeroHit: true } : {}),
                  witnessTxHash: replayRes.witnessTxHash,
                  preStateExactMatch: replayRes.preStateExactMatch,
                  postVictimBackrunOk: replayRes.postVictimBackrunOk,
                };
              } else if (isZeroQuoteChallenge) {
                const baseReason = replayRes.failureReason ?? `program ${programId} prefix/backrun replay failed`;
                const reason = `zero-hit program ${programId} failed witness verification on unquoted gap edge: ${baseReason}`;
                familyCtx.programRecords[slotIndex] = {
                  programId,
                  programKey: entry.programKey,
                  programHash,
                  quotedEdges: 0,
                  backrunReplayOk: false,
                  standbyZeroHit: false,
                  witnessTxHash: replayRes.witnessTxHash,
                  preStateExactMatch: false,
                  postVictimBackrunOk: false,
                  failureReason: reason,
                };
              } else {
                const reason = replayRes.failureReason ?? `program ${programId} prefix/backrun replay failed`;
                facts.invalidateProgram(sel, entry.programKey, reason);
                familyCtx.programRecords[slotIndex] = {
                  programId,
                  programKey: entry.programKey,
                  programHash,
                  quotedEdges: quotedEdgesCount,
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

    const effectiveParquetStoreUri = options.parquetStoreUri ?? bundle.parquetStoreUri;
    const shouldRunGate4 = !options.skipParquetGate4 && Boolean(effectiveParquetStoreUri);
    let gate4Extracted: ParquetTouchBindingExtractionOutput | undefined;
    let baseGate4QuarantinedEdgeKeys: ReadonlySet<string> = new Set();
    let rule4Report: Rule4AuditReport | undefined;
    let touchBindingsReceipt: TouchBindingsReceiptEntry | undefined;

    const runRule4Evaluation = async () => {
      if (!shouldRunGate4 || !effectiveParquetStoreUri) return;
      if (!gate4Extracted) {
        const prevStageCacheEnv = process.env.MEV_COLAB_STAGE_CACHE_DIR;
        process.env.MEV_COLAB_STAGE_CACHE_DIR =
          prevStageCacheEnv && prevStageCacheEnv.trim().length > 0
            ? prevStageCacheEnv
            : join(layout.root, "colab-stage-cache");
        try {
          const resolvedWitnesses =
            bundle.upstreamWitnesses ??
            (bundle.getUpstreamWitnesses ? await bundle.getUpstreamWitnesses() : undefined);
          console.error(
            `[accept/gate4] Extracting unified Parquet TouchBindings & Rule 4 ground-truth facts for ${bundle.edges.length} edges from ${effectiveParquetStoreUri}...`,
          );
          gate4Extracted = await extractParquetTouchBindingsAndFacts({
            storeUri: effectiveParquetStoreUri,
            ...(bundle.swapWindowFromBlock !== undefined ? { fromBlock: bundle.swapWindowFromBlock } : {}),
            ...(bundle.swapWindowToBlock !== undefined ? { toBlock: bundle.swapWindowToBlock } : {}),
            edges: bundle.edges,
            sourceEdgesSha256:
              bundle.swapTableSha256 ??
              sha256Hex(JSON.stringify(bundle.edges.map((e) => e.candidateInstanceKey))),
            anchorBlock: bundle.anchorBlock,
            ...(bundle.anchorBlockHash && /^0x[0-9a-f]{64}$/i.test(bundle.anchorBlockHash)
              ? { anchorBlockHash: bundle.anchorBlockHash.toLowerCase() }
              : {}),
            edgesDir: bundle.edgesDir ?? layout.edgesDir,
            touchBindingsDir: layout.touchBindingsDir,
            cacheDir: layout.pricesDir,
            ...(options.rpcUrl ? { rpcUrl: options.rpcUrl } : {}),
            fallbackWitnesses: resolvedWitnesses,
            definitions: bundle.selectorDefinitions,
            poolLogScopes: productionPoolLogScopes(),
            log: (m) => console.error(m),
          });
          touchBindingsReceipt = {
            path: "tables/touch-bindings/edge-touch-bindings.ndjson.gz",
            sha256: gate4Extracted.sha256,
            sourceEdgesSha256: gate4Extracted.header.sourceEdgesSha256,
            rowCount: gate4Extracted.header.rowCount,
            boundEdgeCount: gate4Extracted.header.boundEdgeCount,
          };
          baseGate4QuarantinedEdgeKeys = new Set(gate4Extracted.loaded.quarantinedEdgeKeys);
        } finally {
          if (prevStageCacheEnv === undefined) delete process.env.MEV_COLAB_STAGE_CACHE_DIR;
          else process.env.MEV_COLAB_STAGE_CACHE_DIR = prevStageCacheEnv;
        }
      }

      const activeAllQuotedEdges: SqlPriceEdge[] = [];
      const seenGate4EdgeIds = new Set<string>();
      const edgeProgramKeyByEdgeId = new Map<string, string | undefined>();
      const familySemanticDigestBySelector = new Map<string, string>();
      for (const ctx of familyContexts) {
        familySemanticDigestBySelector.set(ctx.sel, ctx.family.semanticDigest);
        const addAuditedEdge = (pKey: string, e: SqlPriceEdge) => {
          if (seenGate4EdgeIds.has(e.candidateInstanceKey)) return;
          seenGate4EdgeIds.add(e.candidateInstanceKey);
          edgeProgramKeyByEdgeId.set(e.candidateInstanceKey, pKey);
          activeAllQuotedEdges.push(e);
        };
        for (const [pKey, pEdges] of ctx.edgesByProgramKey.entries()) {
          for (const e of pEdges) addAuditedEdge(pKey, e);
        }
        // Include identity-verified dormant standby edges in Gate 4 refresh completeness audit.
        for (const [pKey, sEdges] of ctx.standbyEdgesByProgramKey.entries()) {
          if (facts.invalidatedPrograms.has(`${ctx.sel}:${pKey}`)) continue;
          for (const e of sEdges) addAuditedEdge(pKey, e);
        }
      }

      const producerMod = await import("../sql-edge-live-producer.js");
      const runtimeRefresh = producerMod.buildSqlRuntimeRefreshBindings({
        edges: activeAllQuotedEdges,
        admitCandidateSelectors: true,
        selectorDefinitionsOverride: bundle.selectorDefinitions,
        touchBindings: gate4Extracted.loaded,
      });
      const poolLogScopes = productionPoolLogScopes();
      const { scopedSingletonAddresses, assetScopedAddresses } = deriveKnownScopedVaultSets({
        definitions: bundle.selectorDefinitions,
        poolLogScopes,
        edges: bundle.edges,
      });

      const baseRule4Report = evaluateRule4RefreshCompleteness({
        activeEdges: activeAllQuotedEdges,
        edgeProgramKeyByEdgeId,
        primaryPoolActivity: runtimeRefresh.sqlPoolActivity,
        runtimeExtraPoolTouches: runtimeRefresh.finalExtraPoolTouches,
        poolLogScopes,
        scopedSingletonAddresses,
        assetScopedAddresses,
        edgeFacts: gate4Extracted.edgeFacts,
        externalContractFacts: gate4Extracted.externalContractFacts,
        singletonTopicFacts: gate4Extracted.singletonTopicFacts,
        selectorDefinitions: bundle.selectorDefinitions,
      });

      const gate4WindowBlocks = Math.max(1, gate4Extracted.header.toBlock - gate4Extracted.header.fromBlock + 1);
      const rule43Targets = collectRule43CausalTargets({
        activeEdges: activeAllQuotedEdges,
        runtimeExtraPoolTouches: runtimeRefresh.finalExtraPoolTouches,
        scopedSingletonAddresses,
        assetScopedAddresses,
        edgeFacts: gate4Extracted.edgeFacts,
        externalContractFacts: gate4Extracted.externalContractFacts,
        poolLogScopes,
        selectorDefinitions: bundle.selectorDefinitions,
        windowBlocks: gate4WindowBlocks,
      });

      if (rule43Targets.length > 0) {
        if (options.rule43CausalProbers || options.rpcUrl) {
          const rule43CacheFile = join(layout.root, "rule4-causal-replay-cache.json");
          const rpcFor43 = options.rule43CausalProbers ? undefined : createGzipJsonRpcProvider(options.rpcUrl!);
          try {
            const probers =
              options.rule43CausalProbers ??
              createRpcRule43CausalProbers({
                rpcSend: (method, params) => rpcFor43!.send(method, [...params]),
                fetchTx: (h) => rpcFor43!.getTransaction(h),
                fetchReceipt: (h) => rpcFor43!.getTransactionReceipt(h),
                fetchFullBlockByNumber: (n) => rpcFor43!.send("eth_getBlockByNumber", [`0x${n.toString(16)}`, true]),
                anchorBlock: bundle.anchorBlock,
                windowFromBlock: gate4Extracted.header.fromBlock,
                activeEdges: activeAllQuotedEdges,
                edgeProgramKeyByEdgeId,
                primaryPoolActivity: runtimeRefresh.sqlPoolActivity,
                runtimeExtraPoolTouches: runtimeRefresh.finalExtraPoolTouches,
                poolLogScopes,
                selectorDefinitions: bundle.selectorDefinitions,
                continuation: bundle.continuation,
                externalContractFacts: gate4Extracted.externalContractFacts,
                executor,
                transactionOrigin,
                sourceStore: bundle.witnessSourceStore,
                txIndexCache,
                lookupTxIndices,
                fundingCache: sharedGate3FundingCache,
                isRateLimitError: isRpcRateLimitError,
                resolveIdentity: (def, edge, source, pinnedBlockHash) =>
                  resolveAnvilEdgeSourceIdentity(def, edge, source, rpcFor43!, pinnedBlockHash),
                runWithLimiter: (fn) => replayLimiter.run(fn),
              });
            const run43 = () =>
              withProgramBindingStore(bundle.programBindings, () =>
                runRule43CausalPrecisionGate({
                  targets: rule43Targets,
                  familySemanticDigestBySelector,
                  cacheFilePath: rule43CacheFile,
                  resolveCandidateTxs: probers.resolveCandidateTxs,
                  probeTx: probers.probeTx,
                  ...(probers.probeSuppressed ? { probeSuppressed: probers.probeSuppressed } : {}),
                  maxConcurrency: Math.min(4, Math.max(3, maxReplayConcurrency)),
                  log: (line) => console.error(line),
                }),
              );
            const causalOutcomes = bundle.witnessSourceStore
              ? await bundle.witnessSourceStore.withDeferredFlush(run43)
              : await run43();
            const expectedRule43Targets = rule43Targets.flatMap((t) =>
              t.families.map((f) => ({
                contractAddress: t.contractAddress,
                selector: f.selector,
              })),
            );
            const quotedEdgeKeys = new Set<string>();
            const effectiveQuotableCountBySelector = new Map<string, number>();
            for (const ctx of familyContexts) {
              effectiveQuotableCountBySelector.set(ctx.sel, ctx.effectiveQuotableEdges);
              for (const pEdges of ctx.edgesByProgramKey.values()) {
                for (const e of pEdges) quotedEdgeKeys.add(e.candidateInstanceKey);
              }
            }
            const combinedTouchesByEdgeKey = new Map<string, readonly SqlExtraPoolTouch[]>(
              gate4Extracted.loaded.sqlExtraPoolTouches,
            );
            for (const [k, runtimeTouches] of runtimeRefresh.finalExtraPoolTouches.entries()) {
              const tableTouches = combinedTouchesByEdgeKey.get(k);
              if (!tableTouches || tableTouches.length === 0) {
                combinedTouchesByEdgeKey.set(k, runtimeTouches);
              } else if (runtimeTouches.length > 0) {
                combinedTouchesByEdgeKey.set(k, [...tableTouches, ...runtimeTouches]);
              }
            }
            rule4Report = mergeRule43IntoAuditReport(baseRule4Report, causalOutcomes, {
              expectedTargets: expectedRule43Targets,
              poolDropPolicy: {
                enabled: true,
                auditedEdges: activeAllQuotedEdges,
                quotedEdgeKeys,
                effectiveQuotableCountBySelector,
                allTableEdges: bundle.edges,
                touchesByEdgeKey: combinedTouchesByEdgeKey,
                alreadyQuarantinedEdgeKeys: baseGate4QuarantinedEdgeKeys,
              },
            });
          } finally {
            rpcFor43?.destroy();
          }
        } else {
          const expectedRule43Targets = rule43Targets.flatMap((t) =>
            t.families.map((f) => ({
              contractAddress: t.contractAddress,
              selector: f.selector,
            })),
          );
          const synthesizedInconclusive = rule43Targets.flatMap((t) =>
            t.families.map((fam) =>
              Object.freeze({
                contractAddress: t.contractAddress,
                selector: fam.selector,
                totalPhysicalPools: fam.totalPhysicalPools,
                evaluatedPools: 0,
                changedPools: 0,
                changeRatio: null,
                sampledTxCount: 0,
                bestTxHash: null,
                status: "INCONCLUSIVE" as const,
                passed: false,
                failureReason: `Rule 4.3 INCONCLUSIVE (missing_rpc_or_prober): unscoped shared contract ${t.contractAddress} (${fam.totalPhysicalPools} physical pools in ${fam.selector}) cannot skip causal replay`,
              }),
            ),
          );
          rule4Report = mergeRule43IntoAuditReport(baseRule4Report, synthesizedInconclusive, {
            expectedTargets: expectedRule43Targets,
          });
        }
      } else {
        rule4Report = mergeRule43IntoAuditReport(baseRule4Report, [], { expectedTargets: [] });
      }

      const nextQuarantinedEdgeKeys = new Set<string>(baseGate4QuarantinedEdgeKeys);
      for (const k of rule4Report.rule43QuarantinedEdgeKeys ?? []) {
        nextQuarantinedEdgeKeys.add(k);
      }
      const quarantinedSetChanged =
        nextQuarantinedEdgeKeys.size !== gate4Extracted.loaded.quarantinedEdgeKeys.size ||
        [...nextQuarantinedEdgeKeys].some((k) => !gate4Extracted!.loaded.quarantinedEdgeKeys.has(k));
      if (quarantinedSetChanged) {
        const resealed = resealTouchBindingsTableWithQuarantinedEdges({
          filePath: gate4Extracted.filePath,
          loaded: gate4Extracted.loaded,
          edges: bundle.edges,
          quarantinedEdgeKeys: nextQuarantinedEdgeKeys,
        });
        gate4Extracted = {
          ...gate4Extracted,
          sha256: resealed.sha256,
          header: resealed.header,
          loaded: resealed.loaded,
        };
        touchBindingsReceipt = {
          path: "tables/touch-bindings/edge-touch-bindings.ndjson.gz",
          sha256: resealed.sha256,
          sourceEdgesSha256: resealed.header.sourceEdgesSha256,
          rowCount: resealed.header.rowCount,
          boundEdgeCount: resealed.header.boundEdgeCount,
        };
      }

      let failedRule4Count = 0;
      let rule43DroppedFamiliesCount = 0;
      let rule43DroppedPoolsTotal = 0;
      let rule43DroppedEdgesTotal = 0;
      for (const ctx of familyContexts) {
        const famRes = rule4Report.familyResults.get(ctx.sel);
        if (famRes?.rule43QuarantinedEdgeCount && famRes.rule43QuarantinedEdgeCount > 0) {
          rule43DroppedFamiliesCount += 1;
          rule43DroppedPoolsTotal += famRes.rule43QuarantinedPoolCount ?? 0;
          rule43DroppedEdgesTotal += famRes.rule43QuarantinedEdgeCount;
          console.error(
            `[accept/gate4.3] ${ctx.sel} dropped ${famRes.rule43QuarantinedPoolCount ?? 0} failing physical pool(s) (${famRes.rule43QuarantinedEdgeCount} edge(s) marked q=true across ${famRes.rule43QuarantinedContracts?.length ?? 0} contract(s)); surviving clean ratio=${((famRes.rule43SurvivingRatio ?? 1) * 100).toFixed(2)}% >= 85.00%`,
          );
        }
        if (famRes && !famRes.passed) {
          ctx.refreshCompletenessOk = false;
          ctx.rule4FailureReasons = [...famRes.failureReasons];
          failedRule4Count += 1;
        } else if (!famRes && ctx.quotedEdges > 0) {
          ctx.refreshCompletenessOk = false;
          ctx.rule4FailureReasons = [
            `Rule 4 FAIL: active family ${ctx.sel} (${ctx.quotedEdges} quoted edges) missing from Gate 4 audit report`,
          ];
          failedRule4Count += 1;
        } else {
          ctx.refreshCompletenessOk = true;
          ctx.rule4FailureReasons = [];
        }
      }
      const causalOutcomesCount = rule4Report.causalPrecisionOutcomes?.length ?? 0;
      const causalCachedCount = rule4Report.causalPrecisionOutcomes?.filter((o) => o.cached).length ?? 0;
      const causalPassedCount = rule4Report.causalPrecisionOutcomes?.filter((o) => o.status === "PASS").length ?? 0;
      const causalInconclusiveCount =
        rule4Report.causalPrecisionOutcomes?.filter((o) => o.status === "INCONCLUSIVE").length ?? 0;
      const causalFailedCount = rule4Report.causalPrecisionOutcomes?.filter((o) => o.status === "FAIL").length ?? 0;
      console.error(
        `[accept/gate4] Rule 4 refresh audit complete: auditedQuotedEdges=${activeAllQuotedEdges.length}, boundEdges=${gate4Extracted.header.boundEdgeCount}/${gate4Extracted.header.rowCount}, quarantinedEdges=${gate4Extracted.loaded.quarantinedEdgeKeys.size}, extraTouches=${gate4Extracted.header.totalExtraTouches}, rule43Targets=${rule43Targets.length}(checked=${causalOutcomesCount},passed=${causalPassedCount},inconclusive=${causalInconclusiveCount},failed=${causalFailedCount},cached=${causalCachedCount},droppedFamilies=${rule43DroppedFamiliesCount},droppedPools=${rule43DroppedPoolsTotal},droppedEdges=${rule43DroppedEdgesTotal}), passed=${rule4Report.passed}, failedFamilies=${failedRule4Count}, globalSingletonViolations=${rule4Report.globalSingletonViolations.length}`,
      );
      for (const v of rule4Report.globalSingletonViolations) {
        console.error(`[accept/gate4] ! ${v}`);
      }
    };

    let gate4SeenPoolRev = -1;
    const gate4RefreshCompleteness: AcceptanceGate = {
      id: "refresh-completeness",
      async run(facts) {
        await runRule4Evaluation();
        gate4SeenPoolRev = facts.quotedPoolsRevision;
      },
      async onUpdate(facts) {
        if (facts.quotedPoolsRevision === gate4SeenPoolRev) return false;
        gate4SeenPoolRev = facts.quotedPoolsRevision;
        await runRule4Evaluation();
        return true;
      },
    };

    const facts = createAcceptanceFactStore();
    const gates: readonly AcceptanceGate[] = shouldRunGate4
      ? [
          gate1EdgeDiscovery,
          gate2ColdPricingAndFunnel,
          gate3ActiveProgramVerification,
          gate4RefreshCompleteness,
        ]
      : [
          gate1EdgeDiscovery,
          gate2ColdPricingAndFunnel,
          gate3ActiveProgramVerification,
        ];
    await runAcceptanceGatePipeline(gates, facts);
    refreshZeroHitProgramStatuses();
    if (shouldRunGate4 && !rule4Report) {
      for (const ctx of familyContexts) {
        if (ctx.quotedEdges > 0) {
          ctx.refreshCompletenessOk = false;
          ctx.rule4FailureReasons = ["Rule 4 FAIL: Gate 4 required but audit report missing"];
        }
      }
    }

    for (const ctx of familyContexts) {
      const failureReasons: string[] = [];
      if (!ctx.dormantZeroTx) {
        if (ctx.txDiscoveryPct === null || ctx.txDiscoveryPct < ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT) {
          failureReasons.push(
            `Rule 1 FAIL: valid Tx discovery coverage ${ctx.txDiscoveryPct === null ? "n/a" : ctx.txDiscoveryPct.toFixed(2) + "%"} < ${ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT.toFixed(2)}% (${ctx.coveredTxCount}/${ctx.validSelectorTxCount})`,
          );
        } else if (
          (ctx.family.domain ?? ctx.def.domain) !== "credit" &&
          ctx.fullTxDiscoveryPct !== null &&
          ctx.fullTxDiscoveryPct < ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT
        ) {
          failureReasons.push(
            `Rule 1 FAIL: full-call Tx discovery coverage ${ctx.fullTxDiscoveryPct.toFixed(2)}% < ${ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT.toFixed(2)}% (${ctx.fullyCoveredTxCount}/${ctx.validSelectorTxCount}; uncovered nested/multi-call frames masked by partial tx match)`,
          );
        }
        if (
          !ctx.depletedNoViableDepth &&
          (ctx.quotedEdges <= 0 ||
            ctx.effectiveQuotableEdges <= 0 ||
            ctx.effectiveQuotedPct === null ||
            ctx.effectiveQuotedPct < ACCEPTANCE_GATE2_MIN_QUOTED_PCT)
        ) {
          failureReasons.push(
            `Rule 2 FAIL: effective quotable coverage ${ctx.effectiveQuotedPct === null ? "n/a" : ctx.effectiveQuotedPct.toFixed(2) + "%"} < ${ACCEPTANCE_GATE2_MIN_QUOTED_PCT.toFixed(2)}% (${ctx.quotedEdges}/${ctx.effectiveQuotableEdges})`,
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
      for (const bc of ctx.bindingConflictErrors) {
        failureReasons.push(`Rule 2 FAIL: ${bc}`);
      }
      for (const r4 of ctx.rule4FailureReasons) {
        failureReasons.push(r4);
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
          ...(ctx.creditUnwindExcludedTxCount > 0 ? { creditUnwindExcludedTxCount: ctx.creditUnwindExcludedTxCount } : {}),
          validSelectorTxCount: ctx.validSelectorTxCount,
          coveredTxCount: ctx.coveredTxCount,
          txDiscoveryPct: ctx.txDiscoveryPct,
          discoveredEdges: ctx.discoveredEdges,
          objectiveExcludedEdges: ctx.objectiveExcludedEdges,
          effectiveQuotableEdges: ctx.effectiveQuotableEdges,
          quotedEdges: ctx.quotedEdges,
          effectiveQuotedPct: ctx.effectiveQuotedPct,
          allProgramsVerified: ctx.allProgramsVerified,
          ...(shouldRunGate4 ? { refreshCompletenessOk: ctx.refreshCompletenessOk } : {}),
          ...(ctx.depletedNoViableDepth ? { depletedNoViableDepth: true } : {}),
          ...(ctx.dormantZeroTx ? { dormantZeroTx: true } : {}),
        },
        programs: finalizedPrograms,
        ...(ctx.census?.uncoveredTargets?.length ? { uncoveredTargets: ctx.census.uncoveredTargets.slice(0, 10) } : {}),
        failureReasons,
      };
    }

    // Claim families run the strictly orthogonal 4-gate pipeline:
    // Gate 1 (Parquet discovery >= 85% tx & fullTx) -> Gate 2 (anchorBlock native cold readiness >= 85%) ->
    // Gate 3 (natural Witness 5A||5B real compiled BotVM conservation + cluster revocation) ->
    // Gate 4 (independent touch-bindings + Block 26591514 tx 244 eETH precursor regression fixture).
    let claimBindingsReceipt: ClaimBindingsReceiptEntry | undefined;
    let claimTouchBindingsReceipt: ClaimTouchBindingsReceiptEntry | undefined;

    if (claimFamilies.length > 0) {
      let loadedClaimInstances: readonly ClaimInstanceRow[] = options.claimInstancesOverride ?? [];
      let loadedClaimManifest: ClaimManifestDocument | undefined;
      let sourceClaimsSha256 = options.claimSourceSha256Override;
      let claimLoadError: string | null = null;

      if (options.claimInstancesOverride === undefined) {
        const claimManifestPath = join(layout.edgesDir, "claim-manifest.json");
        if (existsSync(claimManifestPath)) {
          try {
            const loaded = await loadSqlClaimInstances(claimManifestPath);
            loadedClaimManifest = loaded.manifest;
            loadedClaimInstances = loaded.instances;
            sourceClaimsSha256 = loaded.manifest.claimSha256;
          } catch (err) {
            claimLoadError = err instanceof Error ? err.message : String(err);
          }
        } else {
          claimLoadError = `missing independent Claim SQL table manifest at ${claimManifestPath}`;
        }
      }

      const rpcUrlForClaim = options.rpcUrl ?? process.env.ETH_RPC_URL ?? process.env.RPC_URL;
      const claimGate2Transport =
        options.claimGate2Transport ?? (rpcUrlForClaim ? createJsonRpcClaimGate2Transport(rpcUrlForClaim) : undefined);
      const claimGate3Replay =
        options.claimGate3Replay ??
        (rpcUrlForClaim
          ? createJsonRpcClaimGate3Replayer({
              rpcUrl: rpcUrlForClaim,
              owner: options.transactionOrigin ?? DEFAULT_SEARCHER_OWNER,
              executor: options.executor ?? DEFAULT_SEARCHER_EXECUTOR,
            })
          : undefined);

      const allApprovedBindings: Record<string, ClaimBindingEntry> = {};
      const allClaimTouchRows: ClaimTouchBindingRow[] = [];
      const anchorSource = Object.freeze({
        number: bundle.anchorBlock,
        hash: bundle.anchorBlockHash.toLowerCase(),
        generation: bundle.anchorBlock,
      });

      for (const claimFamily of claimFamilies) {
        const sel = claimFamily.selector.toLowerCase();
        const failureReasons: string[] = [];
        const programRecords: ProgramAcceptanceRecord[] = [];
        let allProgramsVerified = false;
        let metrics: FamilyAcceptanceRecord["metrics"] = {
          selectorTxCount: 0,
          physicalExcludedTxCount: 0,
          validSelectorTxCount: 0,
          coveredTxCount: 0,
          fullyCoveredTxCount: 0,
          txDiscoveryPct: null,
          fullTxDiscoveryPct: null,
          discoveredEdges: 0,
          objectiveExcludedEdges: 0,
          effectiveQuotableEdges: 0,
          quotedEdges: 0,
          effectiveQuotedPct: null,
          allProgramsVerified: false,
          claimAcceptanceSchemaVersion: CLAIM_ACCEPTANCE_SCHEMA_VERSION,
          refreshCompletenessOk: false,
        };

        try {
          const def = loadFamilyDefinitionFromDisk(claimFamily);
          if (def.domain !== "claim") {
            failureReasons.push(`Claim gate FAIL: expected domain='claim', got '${def.domain}'`);
          }
          const compiledClaim = compileSelectorNativeClaimFamily(def);
          const edgeDiscPath = join(claimFamily.familyDir, "edge-discovery.json");
          const edgeDisc = JSON.parse(readFileSync(edgeDiscPath, "utf8")) as {
            readonly type?: unknown;
          };
          if (edgeDisc.type !== "zeroInOutClaim" && edgeDisc.type !== "familyModule") {
            failureReasons.push(
              `Claim gate FAIL: edge-discovery.json must declare type='zeroInOutClaim' or 'familyModule'`,
            );
          }
          if (compiledClaim.claim.targetSource.kind !== "claim-instances") {
            failureReasons.push(
              `Claim gate FAIL: targetSource.kind must be 'claim-instances', got '${compiledClaim.claim.targetSource.kind}'`,
            );
          }

          const resolvedClaimPrograms = resolveSelectorNativeClaimProgramDescriptors(def, {
            familyDir: claimFamily.familyDir,
            programFiles: claimFamily.programFiles,
          });
          if (
            resolvedClaimPrograms.length === 0 ||
            resolvedClaimPrograms.length !== claimFamily.programIds.length
          ) {
            failureReasons.push(
              `Claim gate FAIL: program count mismatch (files=${claimFamily.programIds.length}, executionTemplates=${resolvedClaimPrograms.length})`,
            );
          }

          const programDescriptors: ClaimProgramDescriptor[] = [];
          for (let i = 0; i < resolvedClaimPrograms.length; i++) {
            const desc = resolvedClaimPrograms[i]!;
            const expectedFileId = claimFamily.programIds[i];
            if (expectedFileId && desc.programId !== expectedFileId) {
              failureReasons.push(
                `Claim gate FAIL: program id mismatch (file=${expectedFileId}, compiled=${desc.programId})`,
              );
            }
            if (!desc.hasSurplusFlow || !desc.debitZero) {
              failureReasons.push(
                `Claim gate FAIL: program ${desc.programId} violates zero-input claim contract (surplusFlow=${desc.hasSurplusFlow}, debitZero=${desc.debitZero})`,
              );
            }
            programDescriptors.push({
              programId: desc.programId,
              programKey: desc.programKey,
              programHash: desc.programHash,
            });
          }

          if (claimLoadError) {
            failureReasons.push(`Claim gate FAIL: ${claimLoadError}`);
          } else if (!claimGate2Transport || !claimGate3Replay) {
            failureReasons.push(
              `Claim gate FAIL: RPC URL or test transports required to run orthogonal Claim Gates 2-4`,
            );
          } else if (failureReasons.length === 0) {
            const censusEntry =
              options.claimCensusOverride?.[sel] ??
              loadedClaimManifest?.claimCensus?.[sel] ??
              bundle.censusBySelector.get(sel);
            const prevStageCacheEnv = process.env.MEV_COLAB_STAGE_CACHE_DIR;
            if (!prevStageCacheEnv || prevStageCacheEnv.trim().length === 0) {
              process.env.MEV_COLAB_STAGE_CACHE_DIR = join(layout.root, "colab-stage-cache");
            }
            let report;
            try {
              report = await runClaimFourGateAcceptance({
                selector: sel,
                instances: loadedClaimInstances,
                census: censusEntry,
                claimPlugin: compiledClaim,
                programs: programDescriptors,
                anchorSource,
                fromBlock: loadedClaimManifest?.fromBlock ?? bundle.anchorBlock,
                toBlock: loadedClaimManifest?.toBlock ?? bundle.anchorBlock,
                gate2Transport: claimGate2Transport,
                gate3Replay: claimGate3Replay,
                rpcUrl: rpcUrlForClaim,
                cacheDir: layout.pricesDir,
                traceCall: options.claimTraceCall,
                probeObservability: options.claimProbeObservability,
                familySemanticDigest: claimFamily.semanticDigest,
                gate3CacheFilePath: join(layout.root, "claim-gate3-replay-cache.json"),
                rule43CacheFilePath: join(layout.root, "claim-rule4-causal-replay-cache.json"),
                externalContractFacts: gate4Extracted?.externalContractFacts,
                leafWriteFacts: gate4Extracted?.leafWriteFacts,
                ...(effectiveParquetStoreUri ? { parquetStoreUri: effectiveParquetStoreUri } : {}),
                sourceStore: bundle.witnessSourceStore,
                txIndexCache,
                lookupTxIndices,
              });
            } finally {
              if (prevStageCacheEnv === undefined) delete process.env.MEV_COLAB_STAGE_CACHE_DIR;
              else process.env.MEV_COLAB_STAGE_CACHE_DIR = prevStageCacheEnv;
            }

            failureReasons.push(...report.failureReasons);
            allProgramsVerified = report.gate3.allProgramsVerified;
            for (const p of report.gate3.programResults) {
              programRecords.push({
                programId: p.programId,
                programKey: p.programKey,
                programHash: p.programHash,
                quotedEdges: p.quotedEdges,
                backrunReplayOk: p.verified,
                witnessTxHash: p.witnessTxHash,
                preStateExactMatch: p.preStateExactMatch,
                postVictimBackrunOk: p.postVictimBackrunOk,
                ...(p.failureReason ? { failureReason: p.failureReason } : {}),
              });
            }
            const finalBoundEdges = Object.keys(report.approvedBindings).length;
            const finalEffectivePct =
              report.gate2.effectiveQuotableEdges > 0
                ? (finalBoundEdges / report.gate2.effectiveQuotableEdges) * 100
                : report.dormantZeroTx
                  ? null
                  : 0;
            metrics = {
              selectorTxCount: report.gate1.selectorTxCount,
              physicalExcludedTxCount: report.gate1.physicalExcludedTxCount,
              validSelectorTxCount: report.gate1.validSelectorTxCount,
              coveredTxCount: report.gate1.coveredTxCount,
              fullyCoveredTxCount: report.gate1.fullyCoveredTxCount,
              txDiscoveryPct: report.gate1.txDiscoveryPct,
              fullTxDiscoveryPct: report.gate1.fullTxDiscoveryPct,
              discoveredEdges: report.gate2.discoveredEdges,
              objectiveExcludedEdges: report.gate2.objectiveExcludedEdges,
              effectiveQuotableEdges: report.gate2.effectiveQuotableEdges,
              quotedEdges: finalBoundEdges,
              effectiveQuotedPct: finalEffectivePct,
              allProgramsVerified,
              claimAcceptanceSchemaVersion: CLAIM_ACCEPTANCE_SCHEMA_VERSION,
              refreshCompletenessOk: report.gate4.passed,
              ...(report.dormantZeroTx ? { dormantZeroTx: true } : {}),
            };
            if (report.passed) {
              for (const [k, v] of Object.entries(report.approvedBindings)) {
                allApprovedBindings[k] = v;
              }
              for (const tr of report.touchRows) {
                allClaimTouchRows.push(tr);
              }
            }
          }
        } catch (err) {
          failureReasons.push(`Claim gate FAIL: ${err instanceof Error ? err.message : String(err)}`);
        }

        const claimPassed =
          failureReasons.length === 0 &&
          allProgramsVerified &&
          metrics.refreshCompletenessOk === true;
        records[sel] = {
          selector: sel,
          status: claimPassed ? "PASS" : "FAIL",
          semanticDigest: claimFamily.semanticDigest,
          discoveryHash: claimFamily.discoveryHash,
          pricingHash: claimFamily.pricingHash,
          pricingHashVersion: PRICING_HASH_SCHEMA_VERSION,
          verifiedAtMs: nowMs,
          anchorBlock: bundle.anchorBlock,
          metrics,
          programs: programRecords,
          failureReasons,
        };
      }

      if (sourceClaimsSha256 && /^[a-f0-9]{64}$/.test(sourceClaimsSha256)) {
        const sealedClaimTables = sealClaimAcceptanceTablesSync({
          claimBindingsPath: layout.claimBindingsFile,
          claimTouchBindingsPath: layout.claimTouchBindingsFile,
          anchorBlock: bundle.anchorBlock,
          anchorBlockHash: bundle.anchorBlockHash,
          fromBlock: loadedClaimManifest?.fromBlock ?? bundle.anchorBlock,
          toBlock: loadedClaimManifest?.toBlock ?? bundle.anchorBlock,
          sourceClaimsSha256,
          approvedBindings: allApprovedBindings,
          touchRows: allClaimTouchRows,
        });
        claimBindingsReceipt = {
          path: relative(layout.root, layout.claimBindingsFile).replace(/\\/g, "/"),
          sha256: sealedClaimTables.claimBindingsSha256,
          sourceClaimsSha256,
          boundClaimCount: sealedClaimTables.boundClaimCount,
        };
        claimTouchBindingsReceipt = {
          path: relative(layout.root, layout.claimTouchBindingsFile).replace(/\\/g, "/"),
          sha256: sealedClaimTables.claimTouchBindingsSha256,
          sourceClaimsSha256,
          sourceClaimBindingsSha256: sealedClaimTables.claimBindingsSha256,
          boundClaimCount: sealedClaimTables.boundClaimCount,
          quarantinedClaimCount: sealedClaimTables.quarantinedClaimCount,
        };
      }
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

    const priorReceipt = readAcceptanceReceipt(layout.receiptFile);
    const passNonFundingRecords = Object.values(records).filter((f) => f.status === "PASS");
    const causalOutcomes = rule4Report?.causalPrecisionOutcomes ?? [];
    const rule43Reconciliation = rule4Report?.reconciliation;
    const rule43ReconciliationClean = Boolean(
      rule43Reconciliation
        ? rule43Reconciliation.passed &&
            rule43Reconciliation.missingKeys.length === 0 &&
            rule43Reconciliation.duplicateKeys.length === 0 &&
            rule43Reconciliation.unexpectedKeys.length === 0
        : rule4Report?.rule43Status !== "NOT_EXECUTED",
    );
    const gate4EngineTouchVerified = Boolean(
      shouldRunGate4 &&
        gate4Extracted &&
        rule4Report &&
        (options.filterSelectors ?? []).length === 0 &&
        rule4Report.globalSingletonViolations.length === 0 &&
        rule4Report.rule43Status !== "NOT_EXECUTED" &&
        rule43ReconciliationClean &&
        passNonFundingRecords.length > 0 &&
        passNonFundingRecords.every((rec) => {
          const famRes = rule4Report!.familyResults.get(rec.selector);
          const famPassed = famRes ? famRes.passed : true;
          const famRule43Status = famRes?.rule43Status ?? "PASS";
          const quarantinedByRule43Contracts = new Set(
            (famRes?.rule43QuarantinedContracts ?? []).map((c) => c.toLowerCase()),
          );
          const droppedKeysVerifiedInTable = (famRes?.rule43QuarantinedEdgeKeys ?? []).every((k) =>
            gate4Extracted!.loaded.quarantinedEdgeKeys.has(k),
          );
          const hasNonPassCausal = causalOutcomes.some(
            (o) =>
              o.selector.toLowerCase() === rec.selector &&
              o.status !== "PASS" &&
              !(quarantinedByRule43Contracts.has(o.contractAddress.toLowerCase()) && droppedKeysVerifiedInTable),
          );
          const hasMissingOrDupForFam = Boolean(
            rule43Reconciliation?.missingBySelector.has(rec.selector) ||
              rule43Reconciliation?.duplicateBySelector.has(rec.selector) ||
              rule43Reconciliation?.unexpectedBySelector.has(rec.selector),
          );
          return (
            rec.metrics.refreshCompletenessOk === true &&
            famPassed &&
            famRule43Status === "PASS" &&
            droppedKeysVerifiedInTable &&
            !hasNonPassCausal &&
            !hasMissingOrDupForFam
          );
        }),
    );
    const verifiedCapabilities: AcceptanceCapabilityName[] = [
      "compiler",
      "pricing",
      ...(gate4EngineTouchVerified ? (["touch"] as const) : []),
    ];
    const currentCapabilityFingerprints = computeAcceptanceCapabilityFingerprints();
    const mergedCapabilityFingerprints = mergeVerifiedCapabilityFingerprints(
      priorReceipt?.capabilityFingerprints ?? null,
      currentCapabilityFingerprints,
      verifiedCapabilities,
    );
    const acceptanceRunId =
      typeof process.env.MEV_ACCEPTANCE_RUN_ID === "string" && process.env.MEV_ACCEPTANCE_RUN_ID.trim().length > 0
        ? process.env.MEV_ACCEPTANCE_RUN_ID.trim()
        : undefined;
    const capabilityVerification: CapabilityVerificationRecord = {
      verifiedAt: new Date(nowMs).toISOString(),
      overallSha256: mergedCapabilityFingerprints.overallSha256,
      changedCapabilities: verifiedCapabilities,
      verifiedTargets: ["src/searcher/test/protocol-acceptance-test.ts"],
      fullAcceptanceReran: true,
      ...(acceptanceRunId ? { runId: acceptanceRunId } : {}),
    };

    const hasAcceptedClaims = Boolean(claimBindingsReceipt);
    const acceptanceReadyFormat = hasAcceptedClaims ? "sql-live-input/v3" : "sql-live-input/v2";
    const acceptanceTablesDir = join(layout.root, "tables");
    const extraRequiredSpecs = resolveRequiredReadyTables({
      readyFormat: acceptanceReadyFormat,
      hasClaimSelectors: hasAcceptedClaims,
      hostKind: "acceptance",
    }).filter((s) => s.id !== "edgeTouchBindings" && s.id !== "claimBindings" && s.id !== "claimTouchBindings");
    let extraTablesReceipt: Record<string, { readonly path: string; readonly sha256: string; readonly schemaVersion?: number }> | undefined;
    if (extraRequiredSpecs.length > 0 && bundle.edgesDir) {
      const materialized = await materializeReadyCompanionTables({
        readyDir: acceptanceTablesDir,
        readyFormat: acceptanceReadyFormat,
        hasClaimSelectors: hasAcceptedClaims,
        hostKind: "acceptance",
        edges: bundle.edges,
        sourceEdgesSha256:
          bundle.swapTableSha256 ??
          sha256Hex(JSON.stringify(bundle.edges.map((e) => e.candidateInstanceKey))),
        fromBlock: bundle.swapWindowFromBlock ?? bundle.anchorBlock,
        toBlock: bundle.swapWindowToBlock ?? bundle.anchorBlock,
        anchorBlockHash: bundle.anchorBlockHash,
      });
      extraTablesReceipt = {};
      for (const spec of extraRequiredSpecs) {
        const entry = materialized.tables[spec.id];
        if (entry) {
          extraTablesReceipt[spec.id] = {
            path: `tables/${entry.fileName}`,
            sha256: entry.sha256,
            schemaVersion: entry.schemaVersion,
          };
        }
      }
      const checked = validateReadyCompanionArtifactsContract({
        readyDir: acceptanceTablesDir,
        acceptanceDir: layout.root,
        readyFormat: acceptanceReadyFormat,
        hasClaimSelectors: hasAcceptedClaims,
        hostKind: "acceptance",
        strict: false,
        allowReadyManifestDigest: true,
        sourceEdgesSha256:
          bundle.swapTableSha256 ??
          sha256Hex(JSON.stringify(bundle.edges.map((e) => e.candidateInstanceKey))),
        anchorBlockHash: bundle.anchorBlockHash,
      });
      assert(checked.ok, `[accept] extra required Ready tables failed verification: ${checked.unavailableReason ?? "unknown"}`);
    }

    const globalTouchIntegrity = {
      gate4Required: shouldRunGate4,
      reportPresent: Boolean(rule4Report),
      engineVerified: gate4EngineTouchVerified,
      globalSingletonViolations: rule4Report
        ? [...rule4Report.globalSingletonViolations]
        : shouldRunGate4
          ? ["gate4_report_missing"]
          : [],
      rule43Status: rule4Report?.rule43Status ?? ("NOT_EXECUTED" as const),
      rule43MissingCount: rule43Reconciliation?.missingKeys.length ?? 0,
      rule43DuplicateCount: rule43Reconciliation?.duplicateKeys.length ?? 0,
      rule43UnexpectedCount: rule43Reconciliation?.unexpectedKeys.length ?? 0,
    };

    const receipt: ProtocolAcceptanceReceipt = {
      schemaVersion: 1,
      tableAnchorBlock: bundle.anchorBlock,
      tableAnchorBlockHash: bundle.anchorBlockHash,
      tableUpdatedAtMs: bundle.updatedAtMs,
      refreshIntervalBlocks: ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
      capabilityFingerprints: mergedCapabilityFingerprints,
      capabilityVerification,
      globalTouchIntegrity,
      ...(touchBindingsReceipt ? { touchBindings: touchBindingsReceipt } : {}),
      ...(claimBindingsReceipt ? { claimBindings: claimBindingsReceipt } : {}),
      ...(claimTouchBindingsReceipt ? { claimTouchBindings: claimTouchBindingsReceipt } : {}),
      ...(extraTablesReceipt && Object.keys(extraTablesReceipt).length > 0
        ? { extraTables: extraTablesReceipt }
        : {}),
      families: records,
    };
    writeAcceptanceReceiptAtomic(layout.receiptFile, receipt);

    if (bundle.classifier !== undefined || priorFunnelBaseline !== null) {
      const unquotedEdgeIdsBySelector: Record<string, string[]> = {};
      for (const ctx of familyContexts) {
        const unquoted: string[] = [];
        for (const e of ctx.selEdges) {
          if (!bundle.continuation.quotedRows.has(e.candidateInstanceKey)) {
            unquoted.push(e.candidateInstanceKey);
          }
        }
        unquotedEdgeIdsBySelector[ctx.sel] = unquoted;
      }
      try {
        writeFunnelBaselineState(layout.pricesDir, {
          format: "funnel-baseline-state/v1",
          anchorBlock: bundle.anchorBlock,
          anchorBlockHash: bundle.anchorBlockHash,
          unquotedEdgeIdsBySelector,
        });
      } catch {
        // Non-fatal on read-only fixtures
      }
    }

    const filterSet = new Set(
      (options.filterSelectors ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean),
    );
    const allSelectorCensus =
      filterSet.size === 0 ? (bundle.allSelectorCensus ?? loadAllSelectorCensus(layout.allSelectorCensusFile)) : null;
    const stage0SelectorAnalysis = allSelectorCensus
      ? classifyAllSelectorCensus({
          census: allSelectorCensus,
          adaptedSelectors: allFamilies.map((f) => f.selector),
        })
      : undefined;

    const formattedReport = formatUnifiedAcceptanceReport(receipt, allFamilies, filterSet, stage0SelectorAnalysis);
    saveNodeFundingCacheToFile(nodeFundingCachePath, sharedGate3FundingCache);
    return {
      receipt,
      funnelReport,
      ...(rule4Report ? { rule4Report } : {}),
      ...(stage0SelectorAnalysis ? { stage0SelectorAnalysis } : {}),
      refreshedTables: bundle.refreshedTables,
      reusedTables: bundle.reusedTables,
      formattedReport,
    };
    } finally {
      bundle.witnessSourceStore?.flushIndex();
      await bundle.destroy?.();
    }
  } finally {
    if (prevTopologyCacheFile === undefined) delete process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE;
    else process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = prevTopologyCacheFile;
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
    "selector   | act | validTxCov | discEdge | objExcl | effQuot% | progs(ok/tot) | rule4 | status",
  );
  lines.push(
    "-----------+-----+------------+----------+---------+----------+---------------+-------+-------",
  );
  for (const r of rows) {
    const act = familyBySel.get(r.selector)?.enabled ? "ON " : "OFF";
    const txPct = r.metrics.txDiscoveryPct === null ? "   n/a" : `${r.metrics.txDiscoveryPct.toFixed(2)}%`;
    const eqPct = r.metrics.effectiveQuotedPct === null ? "   n/a" : `${r.metrics.effectiveQuotedPct.toFixed(2)}%`;
    const okProgs = r.programs.filter((p) => p.quotedEdges > 0 && p.backrunReplayOk).length;
    const r4Cell =
      r.metrics.refreshCompletenessOk === undefined
        ? "  n/a"
        : r.metrics.refreshCompletenessOk
          ? "  OK "
          : " FAIL";
    lines.push(
      `${r.selector} | ${act} | ${txPct.padStart(10)} | ${String(r.metrics.discoveredEdges).padStart(8)} | ${String(r.metrics.objectiveExcludedEdges).padStart(7)} | ${eqPct.padStart(8)} | ${`${okProgs}/${r.programs.length}`.padStart(13)} | ${r4Cell} | ${r.status}`,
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

export async function runProtocolAcceptanceCli(): Promise<void> {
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
        "Usage: protocol-acceptance-cli.ts [options]",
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
    const cliBootstrapperPath = resolve(__dirname, "./protocol-acceptance-cli.ts");
    const child = spawnSync(
      process.execPath,
      [...process.execArgv, cliBootstrapperPath, ...process.argv.slice(2)],
      {
        env: { ...process.env },
        stdio: "inherit",
      },
    );
    process.exitCode = child.status ?? 1;
    return;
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
  runProtocolAcceptanceCli().catch((err) => {
    console.error("[protocol-acceptance-test] FATAL:", err instanceof Error ? err.stack ?? err.message : String(err));
    process.exitCode = 1;
  });
}
