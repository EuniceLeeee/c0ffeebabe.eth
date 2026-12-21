import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import { FunctionFragment, keccak256 } from "ethers";
import {
  DEFAULT_PARQUET_STORE_URI,
  buildStreamingParquetSelectSql,
  readParquetStoreManifest,
  runParquetSegmentSchedule,
  withColabA100AutoSession,
  type ColabRunnerConfig,
  type ColabSessionReceipt,
  type ParquetStoreManifest,
} from "./parquet-trace-engine.js";
import { EXT_ADDR_TABLE_PLACEHOLDER, WITNESS_TX_TABLE_PLACEHOLDER } from "./parquet-trace-worker.mjs";
import type { BlockTouchedObservation } from "./blockscan-touched-state.js";
import {
  POOL_LOG_SCOPE_INVALIDATE_BINDINGS,
  canonicalPhysicalPoolId,
  isNonPriceErc20EmitterLog,
  isNonRateChangeVaultEmitterLog,
  padAssetPoolId,
  touchedPoolKey,
  type ObservedPoolLegRefresh,
  type PoolActivityRule,
  type PoolLogScopes,
} from "./pool-leg-refresh.js";
import {
  isEvmPrecompileAddress,
  resolveVerifiedOfflineOracleTouchFacts,
  resolveVerifiedOfflineTraceProbeCalls,
} from "./sql-oracle-touch-dependencies.js";
import { batchMulticall3Aggregate3 } from "./simulator/acceptance-batch-rpc.js";
import {
  buildSqlPoolLegResolverFromActivity,
  resolveFamilyPoolLogScopesMap,
} from "./sql-pool-leg-resolver.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import { streamJsonArray } from "./sql-incremental-window-cli.js";
import type { SqlExtraPoolTouch } from "./strict-production-runtime-session.js";
import { selectorExecutionResourceKey } from "./venues/selector-execution-keys.js";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";
import {
  computeTouchedEngineFingerprint,
  familyTouchedScopeForSelector,
  productionFamilyTouchedScopesBySelector,
  productionLogScopeRegistry,
  productionPoolLogScopes,
  type CompiledFamilyTouchedScope,
} from "./venues/production-pool-log-scopes.js";

const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

const WETH_LOWER = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const PERMIT2_LOWER = "0x000000000022d473030f116ddee9f6b43ac78ba3";
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const ERC20_TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ERC20_APPROVAL_TOPIC0 = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const WETH_DEPOSIT_TOPIC0 = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WETH_WITHDRAWAL_TOPIC0 = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";

const BEACON_IMPLEMENTATION_SEL = FunctionFragment.from("function implementation() view returns (address)")
  .selector.toLowerCase();

function isSameBlockInvariantStaticCallGroup(
  calls: readonly ExtractedExternalCall[],
  familyScope: CompiledFamilyTouchedScope | null,
): boolean {
  if (!familyScope || calls.length === 0) return false;
  if (
    familyScope.sameBlockInvariantReadSelectors.size > 0 &&
    calls.every((c) => familyScope.sameBlockInvariantReadSelectors.has(c.sel.toLowerCase()))
  ) {
    return true;
  }
  for (const bundle of familyScope.anchoredInvariantReadBundles) {
    if (
      calls.some((c) => c.sel.toLowerCase() === bundle.anchorSelector) &&
      calls.every((c) => bundle.allowedSelectors.has(c.sel.toLowerCase()))
    ) {
      return true;
    }
  }
  return false;
}

function isShareRateConservingExtraTouch(
  calls: readonly ExtractedExternalCall[],
  familyScope: CompiledFamilyTouchedScope | null,
  witnessLog?: WitnessLogSample | null,
): boolean {
  if (!familyScope || calls.length === 0) return false;
  const hasVaultSels = familyScope.rateConservingVaultSelectors.size > 0;
  const hasWitnessGated = familyScope.witnessGatedRateConservingSelectors.size > 0;
  if (!hasVaultSels && !hasWitnessGated) return false;
  let sawExplicitVaultSel = false;
  for (const c of calls) {
    const sel = c.sel.toLowerCase();
    if (familyScope.rateConservingVaultSelectors.has(sel)) {
      sawExplicitVaultSel = true;
      continue;
    }
    if (c.kind === "staticcall" && familyScope.sameBlockInvariantReadSelectors.has(sel)) {
      continue;
    }
    if (familyScope.witnessGatedRateConservingSelectors.has(sel)) {
      if (
        witnessLog &&
        isNonRateChangeVaultEmitterLog(
          witnessLog,
          familyScope.rateConservingVaultTopics,
          familyScope.p2pShareTransferTopics,
        )
      ) {
        sawExplicitVaultSel = true;
      }
      continue;
    }
    return false;
  }
  return sawExplicitVaultSel;
}

export const TOUCH_BINDINGS_FORMAT = "parquet-edge-touch-bindings/v2" as const;
export const TOUCH_BINDINGS_SCHEMA_VERSION = 2 as const;
export const TOUCH_BINDINGS_SEMANTICS = "per-family-declarative-v2" as const;
const WITNESS_SUBTREE_CACHE_SCHEMA_VERSION = 1;

const isNonZeroAddress = (s: unknown): s is string =>
  typeof s === "string" && /^0x[0-9a-f]{40}$/i.test(s) && !/^0x0{40}$/i.test(s);

export interface WitnessLogSample {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
  readonly logIndex?: number;
}

export interface ExtractedExternalCall {
  readonly target: string;
  readonly kind: "call" | "staticcall";
  readonly sel: string;
  readonly inputHead: string;
  readonly sender: string;
  /** True when observed from an offline declarative `traceProbes` call rather than a Parquet tx witness. */
  readonly fromProbe?: boolean;
}

export interface ExtractedSubtreeRecord {
  readonly txHash: string;
  readonly blockNumber: number;
  readonly txFrom: string;
  readonly rootPath: string;
  readonly poolAddr: string;
  readonly poolId?: string;
  readonly rootTo: string;
  readonly rootSelector: string;
  readonly rootInputHead: string;
  readonly externalCalls: readonly ExtractedExternalCall[];
  readonly settledTokens: readonly string[];
  readonly subtreeLogs: readonly WitnessLogSample[];
}

export interface ExternalContractLogFact {
  readonly address: string;
  readonly logCount: number;
  readonly nonErc20LogCount: number;
  /** Count of logs excluding ordinary ERC-20 AND declared rate-conserving/p2p share-transfer topics. */
  readonly wakeLogCount?: number;
  readonly distinctTransferTokens: number;
  readonly sampleLog: WitnessLogSample | null;
  /** Up to 8 recent distinct txHashes where this contract emitted a log (preferring non-ERC20 business logs). */
  readonly sampleTxHashes?: readonly string[];
  /** Up to 12 recent distinct txHashes where this contract emitted a non-suppressed waking log. */
  readonly sampleWakeTxHashes?: readonly string[];
}

export interface ZeroLogLeafWriteFact {
  readonly target: string;
  readonly writeCount: number;
  readonly coEmittingLogAddrs: readonly string[];
  readonly coEmittingSampleLogs?: Readonly<Record<string, WitnessLogSample>>;
  /** Count of leaf-write transactions to `target` that emitted 0 business/non-WETH/non-Permit2 logs. */
  readonly zeroLogWriteCount?: number;
  /** Distinct top-level `tx.to` addresses across all 0-log leaf-write transactions to `target` (up to 32). */
  readonly zeroLogTopLevelTargets?: readonly string[];
  /** Count of 0-log leaf-write transactions to `target` with missing/null `tx.to` (e.g. contract creation). */
  readonly missingTopLevelZeroLogWrites?: number;
}

export interface SingletonTopicSampleFact {
  readonly address: string;
  readonly topic0: string;
  readonly count: number;
  readonly sampleLog: WitnessLogSample;
}

export interface GroundTruthExternalDependency {
  readonly touch: SqlExtraPoolTouch;
  readonly kind: "call" | "staticcall";
  readonly resourceKey?: string;
  readonly witnessLog: WitnessLogSample | null;
  /** Verified non-log top-level `call-target` write witness when `target` is a proven `oracleTouch` 0-log dependency. */
  readonly witnessCallTarget?: string | null;
  readonly sourceContract: string;
}

export interface EdgeGroundTruthRefreshFact {
  readonly edgeKey: string;
  readonly selector: string;
  readonly poolAddress: string;
  readonly poolId: string | null;
  readonly witnessTxHash: string | null;
  readonly witnessBlockNumber?: number;
  readonly witnessRootPath: string | null;
  readonly selfSwapLogs: readonly WitnessLogSample[];
  readonly dependencies: readonly GroundTruthExternalDependency[];
  readonly silentExternalTargets: readonly string[];
  readonly unresolvedSingletonTargets: readonly string[];
  /**
   * Known shared scoped singletons / asset vaults (declared by another family's touched.json)
   * that this edge depends on while its own family does NOT declare them. Strict per-family
   * Touch (V3 B1): never borrowed, always reported as Rule 4.2 and quarantined.
   */
  readonly undeclaredSharedScopeTargets?: readonly string[];
  /** A family-owned offline resolver could not verify this edge's dependencies (no evidence). */
  readonly familyResolverUnverified?: true;
}

/** Families whose own touched.json declares `addr` as a scoped singleton / asset vault (hint only). */
export function familiesDeclaringScopedContract(addr: string): string[] {
  const low = addr.toLowerCase();
  const out: string[] = [];
  for (const [sel, scope] of productionFamilyTouchedScopesBySelector()) {
    if (scope.knownScopedSingletons.has(low) || scope.knownAssetScopedPools.has(low)) out.push(sel);
  }
  return out.sort();
}

export interface TouchBindingsTableHeader {
  readonly format: typeof TOUCH_BINDINGS_FORMAT;
  readonly schemaVersion: typeof TOUCH_BINDINGS_SCHEMA_VERSION;
  readonly bindingSemantics: typeof TOUCH_BINDINGS_SEMANTICS;
  readonly engineFingerprint: string;
  readonly touchedDigestBySelector: Readonly<Record<string, string>>;
  readonly chainId?: number;
  readonly anchorBlockHash?: string;
  readonly sourceEdgesSha256: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly rowCount: number;
  readonly boundEdgeCount: number;
  readonly quarantinedEdgeCount?: number;
  readonly probeOutageEdgeCount?: number;
  readonly totalExtraTouches: number;
  readonly totalExtraResourceKeys: number;
}

export interface DynamicTouchBindingCheck {
  readonly contract: string;
  readonly calldata: string;
  readonly expectedWord: string;
}

export interface SerializedDynamicBindingCheck {
  readonly a: string; // contract
  readonly d: string; // lookup calldata
  readonly e: string; // expected 32-byte word
}

export interface SerializedTouchEntry {
  readonly a: string; // poolAddress
  readonly p?: string | null; // poolId
  readonly n?: string | null; // poolNamespace
  readonly o: readonly PoolActivityRule["on"][number][]; // activity.on
  readonly t?: readonly string[]; // activity.assets
}

export interface SerializedEdgeTouchBindingRow {
  readonly v: typeof TOUCH_BINDINGS_SCHEMA_VERSION;
  readonly k: string; // candidateInstanceKey
  readonly t?: readonly SerializedTouchEntry[]; // sqlExtraPoolTouches
  readonly r?: readonly string[]; // extra stateResourceKeys (CALL-only liquidity pools/vaults)
  readonly q?: boolean; // quarantined due to untrackable silent external state
  readonly bc?: readonly SerializedDynamicBindingCheck[]; // startup/resume binding consistency checks
}

export interface LoadedTouchBindingsTable {
  readonly header: TouchBindingsTableHeader;
  readonly sha256: string;
  readonly seenEdgeKeys: ReadonlySet<string>;
  readonly quarantinedEdgeKeys: ReadonlySet<string>;
  readonly sqlExtraPoolTouches: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  readonly sqlExtraResourceKeys: ReadonlyMap<string, readonly string[]>;
  readonly dynamicBindingChecks?: ReadonlyMap<string, readonly DynamicTouchBindingCheck[]>;
}

/**
 * Startup/resume-only dynamic binding consistency checker for immutable Live indices.
 * Executes at most 1 `eth_call` per unique `(contract, calldata)` pair; zero per-block RPC.
 * Any edge whose dynamic mapping no longer matches its accepted `expectedWord` (or fails)
 * is returned in `mismatchedEdgeKeys` so Live disables it until the next Unified Acceptance.
 */
export async function verifyDynamicTouchBindingChecks(input: {
  readonly bindingChecksByEdgeKey: ReadonlyMap<string, readonly DynamicTouchBindingCheck[]>;
  readonly call: (to: string, data: string) => Promise<string>;
  readonly rpcCall?: (method: string, params: unknown[]) => Promise<unknown>;
  readonly blockTag?: string | { readonly blockHash: string; readonly requireCanonical?: boolean };
  readonly concurrency?: number;
}): Promise<{
  readonly mismatchedEdgeKeys: ReadonlySet<string>;
  readonly checkedPairs: number;
  readonly mismatches: readonly {
    readonly edgeKey: string;
    readonly contract: string;
    readonly calldata: string;
    readonly expectedWord: string;
    readonly actualWord: string | null;
  }[];
}> {
  const uniquePairs = new Map<string, { readonly contract: string; readonly calldata: string }>();
  for (const checks of input.bindingChecksByEdgeKey.values()) {
    for (const c of checks) {
      const key = `${c.contract.toLowerCase()}|${c.calldata.toLowerCase()}`;
      if (!uniquePairs.has(key)) {
        uniquePairs.set(key, { contract: c.contract.toLowerCase(), calldata: c.calldata.toLowerCase() });
      }
    }
  }
  if (uniquePairs.size === 0) {
    return { mismatchedEdgeKeys: new Set(), checkedPairs: 0, mismatches: [] };
  }
  const pairList = [...uniquePairs.entries()];
  const actualByPair = new Map<string, string | null>();
  let batchedOk = false;
  if (input.rpcCall && pairList.length >= 2) {
    try {
      const batched = await batchMulticall3Aggregate3({
        rpc: (m, p) => input.rpcCall!(m, [...p]),
        blockTag: input.blockTag ?? "latest",
        calls: pairList.map(([, pair]) => ({ target: pair.contract, callData: pair.calldata })),
        chunkSize: 200,
      });
      if (batched.length === pairList.length) {
        for (let i = 0; i < pairList.length; i++) {
          const [pairKey] = pairList[i]!;
          const item = batched[i]!;
          if (item.success && typeof item.returnData === "string" && /^0x[0-9a-f]{64,}$/i.test(item.returnData)) {
            actualByPair.set(pairKey, item.returnData.slice(0, 66).toLowerCase());
          } else {
            actualByPair.set(pairKey, null);
          }
        }
        batchedOk = true;
      }
    } catch {
      actualByPair.clear();
    }
  }
  if (!batchedOk) {
    const workersCount = Math.max(1, Math.min(input.concurrency ?? 8, pairList.length));
    let cursor = 0;
    await Promise.all(
      Array.from({ length: workersCount }, async () => {
        for (;;) {
          const idx = cursor++;
          if (idx >= pairList.length) return;
          const [pairKey, pair] = pairList[idx]!;
          try {
            const raw = await input.call(pair.contract, pair.calldata);
            if (typeof raw === "string" && /^0x[0-9a-f]{64,}$/i.test(raw)) {
              actualByPair.set(pairKey, raw.slice(0, 66).toLowerCase());
            } else {
              actualByPair.set(pairKey, null);
            }
          } catch {
            actualByPair.set(pairKey, null);
          }
        }
      }),
    );
  }
  const mismatchedEdgeKeys = new Set<string>();
  const mismatches: Array<{
    readonly edgeKey: string;
    readonly contract: string;
    readonly calldata: string;
    readonly expectedWord: string;
    readonly actualWord: string | null;
  }> = [];
  for (const [edgeKey, checks] of input.bindingChecksByEdgeKey.entries()) {
    for (const c of checks) {
      const pairKey = `${c.contract.toLowerCase()}|${c.calldata.toLowerCase()}`;
      const actualWord = actualByPair.get(pairKey) ?? null;
      if (actualWord !== c.expectedWord.toLowerCase()) {
        mismatchedEdgeKeys.add(edgeKey);
        mismatches.push({
          edgeKey,
          contract: c.contract.toLowerCase(),
          calldata: c.calldata.toLowerCase(),
          expectedWord: c.expectedWord.toLowerCase(),
          actualWord,
        });
      }
    }
  }
  return {
    mismatchedEdgeKeys,
    checkedPairs: uniquePairs.size,
    mismatches,
  };
}

export interface ParquetTouchBindingExtractionOutput {
  readonly filePath: string;
  readonly sha256: string;
  readonly header: TouchBindingsTableHeader;
  readonly loaded: LoadedTouchBindingsTable;
  readonly edgeFacts: ReadonlyMap<string, EdgeGroundTruthRefreshFact>;
  readonly externalContractFacts: ReadonlyMap<string, ExternalContractLogFact>;
  readonly leafWriteFacts?: ReadonlyMap<string, ZeroLogLeafWriteFact>;
  readonly singletonTopicFacts: readonly SingletonTopicSampleFact[];
  readonly colabSessions: readonly ColabSessionReceipt[];
}

export type ExternalDependencyTouchClass =
  | "observable"
  | "readonly-static"
  | "silent-mutable"
  | "unknown";

/**
 * Shared Touch dependency classifier (Claim + Ready + Unified Acceptance):
 * - Emitted logs (`logCount > 0` or `nonErc20LogCount > 0`) => `"observable"`
 * - Proven 0-log AND proven 0-write (`writeCount === 0`) => `"readonly-static"` (skip binding, no quarantine)
 * - Proven 0-log AND nonzero writes (`writeCount > 0`) => `"silent-mutable"` (quarantine fail-closed)
 * - Missing / incomplete facts (`coverageComplete === false` or lacking facts) => `"unknown"` (fail closed)
 */
export function classifyExternalDependencyTouchFact(input: {
  readonly extFact?: Pick<ExternalContractLogFact, "logCount" | "nonErc20LogCount"> | null;
  readonly leafWriteFact?: Pick<ZeroLogLeafWriteFact, "writeCount" | "zeroLogWriteCount"> | null;
  readonly probeResult?: {
    readonly observable: boolean;
    readonly nonErc20LogCount: number;
    readonly logCount?: number;
    readonly writeCount?: number;
    readonly zeroLogWriteCount?: number;
    readonly coverageComplete?: boolean;
  } | null;
}): ExternalDependencyTouchClass {
  const { extFact, leafWriteFact, probeResult } = input;
  if (probeResult?.coverageComplete === false) {
    return "unknown";
  }
  const logs = Math.max(
    extFact?.logCount ?? 0,
    extFact?.nonErc20LogCount ?? 0,
    probeResult?.logCount ?? 0,
    probeResult?.nonErc20LogCount ?? 0,
  );
  if (probeResult?.observable === true || logs > 0) {
    return "observable";
  }
  const hasZeroLogProof =
    (probeResult !== undefined && probeResult !== null) ||
    (extFact !== undefined && extFact !== null);
  const writes = probeResult?.writeCount ?? leafWriteFact?.writeCount;
  if (writes !== undefined && writes >= 0 && hasZeroLogProof) {
    return writes === 0 ? "readonly-static" : "silent-mutable";
  }
  if (probeResult !== undefined && probeResult !== null && probeResult.logCount === undefined) {
    return probeResult.observable ? "observable" : "silent-mutable";
  }
  return "unknown";
}

export interface EdgeWitnessCoordinate {
  readonly txHash: string;
  readonly callPath: string;
  readonly innerSwapPath: string | null;
}

function witnessLookupKey(edge: {
  readonly selector: string;
  readonly poolAddress: string;
  readonly poolId: string | null;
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

/**
 * Resolve `(txHash, callPath, innerSwapPath)` for 100% of discovered SQL edges
 * from `edge.executionParamEvidence` + `upstream/edges.json` (covering uniform & nonuniform rows).
 */
export async function resolveAllEdgeWitnessCoordinates(options: {
  readonly edges: readonly SqlPriceEdge[];
  readonly edgesDir?: string;
  readonly fallbackWitnesses?: ReadonlyMap<string, { readonly txHash: string; readonly callPath: string; readonly innerSwapPath?: string | null }>;
}): Promise<Map<string, EdgeWitnessCoordinate>> {
  const out = new Map<string, EdgeWitnessCoordinate>();
  const missingByTupleKey = new Map<string, string[]>();

  for (const e of options.edges) {
    const ev = e.executionParamEvidence;
    if (ev && ev.consensus === "uniform" && typeof ev.txHash === "string" && ev.txHash.length === 66) {
      out.set(e.candidateInstanceKey, {
        txHash: ev.txHash.toLowerCase(),
        callPath: ev.callPath,
        innerSwapPath: ev.innerSwapPath ?? null,
      });
      continue;
    }
    const tKey = witnessLookupKey(e);
    const fb = options.fallbackWitnesses?.get(tKey);
    if (fb && typeof fb.txHash === "string" && fb.txHash.length === 66) {
      out.set(e.candidateInstanceKey, {
        txHash: fb.txHash.toLowerCase(),
        callPath: fb.callPath,
        innerSwapPath: fb.innerSwapPath ?? null,
      });
      continue;
    }
    const list = missingByTupleKey.get(tKey) ?? [];
    list.push(e.candidateInstanceKey);
    missingByTupleKey.set(tKey, list);
  }

  if (missingByTupleKey.size > 0 && options.edgesDir) {
    const upstreamEdgesPath = path.join(options.edgesDir, "upstream", "edges.json");
    if (fs.existsSync(upstreamEdgesPath)) {
      for await (const row of streamJsonArray<Record<string, any>>(upstreamEdgesPath)) {
        const ex = row?.example;
        if (!ex || typeof ex.txHash !== "string" || ex.txHash.length !== 66) continue;
        const tKey = witnessLookupKey({
          selector: String(row.selector ?? ""),
          poolAddress: String(row.poolAddress ?? ""),
          poolId: row.poolId ?? null,
          tokenIn: String(row.tokenIn ?? ""),
          tokenOut: String(row.tokenOut ?? ""),
        });
        const waiting = missingByTupleKey.get(tKey);
        if (!waiting) continue;
        for (const edgeKey of waiting) {
          out.set(edgeKey, {
            txHash: ex.txHash.toLowerCase(),
            callPath: typeof ex.callPath === "string" ? ex.callPath : "",
            innerSwapPath: typeof ex.innerSwapPath === "string" ? ex.innerSwapPath : null,
          });
        }
        missingByTupleKey.delete(tKey);
        if (missingByTupleKey.size === 0) break;
      }
    }
  }

  return out;
}

function subtreeCacheRecordKey(txHash: string, rootPath: string, poolAddr: string, poolId?: string | null): string {
  return `${txHash.toLowerCase()}|${rootPath}|${poolAddr.toLowerCase()}|${(poolId ?? "").toLowerCase()}`;
}

async function loadWitnessSubtreeCache(cachePath: string): Promise<Map<string, ExtractedSubtreeRecord>> {
  const map = new Map<string, ExtractedSubtreeRecord>();
  if (!fs.existsSync(cachePath)) return map;
  try {
    const fileStream = fs.createReadStream(cachePath);
    const gunzip = zlib.createGunzip();
    fileStream.on("error", () => gunzip.destroy());
    const rl = readline.createInterface({
      input: fileStream.pipe(gunzip),
      crlfDelay: Infinity,
    });
    let isFirst = true;
    for await (const line of rl) {
      if (!line) continue;
      if (isFirst) {
        isFirst = false;
        const hdr = JSON.parse(line) as { schemaVersion?: number };
        if (hdr?.schemaVersion !== WITNESS_SUBTREE_CACHE_SCHEMA_VERSION) {
          rl.close();
          map.clear();
          return map;
        }
        continue;
      }
      const rec = JSON.parse(line) as ExtractedSubtreeRecord & { readonly cacheKey?: string };
      if (rec && typeof rec.txHash === "string") {
        const k = typeof rec.cacheKey === "string" ? rec.cacheKey : subtreeCacheRecordKey(rec.txHash, rec.rootPath, rec.poolAddr);
        map.set(k, rec);
      }
    }
  } catch {
    map.clear();
  }
  return map;
}

async function saveWitnessSubtreeCacheAtomic(
  cachePath: string,
  map: ReadonlyMap<string, ExtractedSubtreeRecord>,
): Promise<void> {
  await fsp.mkdir(path.dirname(cachePath), { recursive: true });
  const tmp = `${cachePath}.tmp.${process.pid}.${randomUUID()}`;
  const sortedKeys = [...map.keys()].sort();
  async function* generateChunks(): AsyncGenerator<string> {
    yield JSON.stringify({ schemaVersion: WITNESS_SUBTREE_CACHE_SCHEMA_VERSION, count: map.size }) + "\n";
    let batch: string[] = [];
    for (const k of sortedKeys) {
      batch.push(JSON.stringify({ ...map.get(k)!, cacheKey: k }));
      if (batch.length >= 2048) {
        yield batch.join("\n") + "\n";
        batch = [];
      }
    }
    if (batch.length > 0) {
      yield batch.join("\n") + "\n";
    }
  }
  await pipeline(
    Readable.from(generateChunks()),
    zlib.createGzip({ level: 1 }),
    fs.createWriteStream(tmp, { mode: 0o644 }),
  );
  await fsp.rename(tmp, cachePath);
}

function extractCandidatePoolIdsFromCalldata(
  edge: SqlPriceEdge,
  call: ExtractedExternalCall,
  familyScope: CompiledFamilyTouchedScope | null,
): Set<string> {
  const out = new Set<string>();
  const targetLower = call.target.toLowerCase();
  // Never project the primary edge's poolId onto a different external singleton contract.
  if (edge.poolId !== null && targetLower === edge.poolAddress.toLowerCase()) {
    const canon = canonicalPhysicalPoolId(edge.poolId);
    if (canon) out.add(canon.toLowerCase());
  }
  const hex = call.inputHead.startsWith("0x") ? call.inputHead.slice(10).toLowerCase() : "";
  const wordCount = Math.floor(hex.length / 64);

  for (let w = 0; w < wordCount; w++) {
    const word = hex.slice(w * 64, (w + 1) * 64);
    out.add(`0x${word}`);
  }
  // 3-word struct hash
  for (let w = 0; w + 3 <= wordCount; w++) {
    const slice3 = hex.slice(w * 64, (w + 3) * 64);
    out.add(keccak256(`0x${slice3}`).toLowerCase());
  }
  // 5-word struct hash
  for (let w = 0; w + 5 <= wordCount; w++) {
    const slice5 = hex.slice(w * 64, (w + 5) * 64);
    out.add(keccak256(`0x${slice5}`).toLowerCase());
  }
  const scopeReg = familyScope ?? productionLogScopeRegistry();
  // Pair-scoped liquidity singletons keyed by (sender, token)
  if (call.fromProbe !== true && scopeReg.pairScopedSingletons.has(targetLower)) {
    if (isNonZeroAddress(call.sender)) out.add(padAssetPoolId(call.sender));
    for (const tok of [edge.tokenIn, edge.tokenOut]) {
      const normalized = /^0x0{40}$/i.test(tok) ? "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" : tok.toLowerCase();
      if (isNonZeroAddress(normalized)) out.add(padAssetPoolId(normalized));
    }
  }
  // Per-pool / per-vault controllers keyed by `padAssetPoolId(poolOrVaultAddress)` (witness-only, never fabricated for probe-only calls)
  if (call.fromProbe !== true && scopeReg.addressWordSingletons.has(targetLower)) {
    const senderLower = call.sender.toLowerCase();
    const validSender =
      isNonZeroAddress(senderLower) &&
      senderLower !== targetLower &&
      !scopeReg.knownScopedSingletons.has(senderLower);
    if (validSender) {
      out.add(padAssetPoolId(senderLower));
    }
    if (edge.poolId === null && isNonZeroAddress(edge.poolAddress)) {
      const poolLower = edge.poolAddress.toLowerCase();
      if (!validSender || poolLower === senderLower) {
        out.add(padAssetPoolId(poolLower));
      }
    }
  }
  return out;
}

function extractCandidateAssetsFromCalldata(
  edge: SqlPriceEdge,
  calls: readonly ExtractedExternalCall[],
  settledTokens: readonly string[],
): Set<string> {
  const out = new Set<string>();
  for (const tok of [edge.tokenIn, edge.tokenOut, ...settledTokens]) {
    const low = tok.toLowerCase();
    if (isNonZeroAddress(low)) out.add(low);
  }
  for (const c of calls) {
    const hex = c.inputHead.startsWith("0x") ? c.inputHead.slice(10).toLowerCase() : "";
    const wordCount = Math.floor(hex.length / 64);
    for (let w = 0; w < wordCount; w++) {
      const word = hex.slice(w * 64, (w + 1) * 64);
      if (word.startsWith("000000000000000000000000")) {
        const addr = `0x${word.slice(24)}`;
        if (isNonZeroAddress(addr)) out.add(addr);
      }
    }
  }
  return out;
}

function computeInnerSubtreePoolId(
  rootInputHead: string,
  slice: { readonly byteOffset: number; readonly byteLength: number },
): string | null {
  const startHex = 2 + slice.byteOffset * 2;
  const endHex = startHex + slice.byteLength * 2;
  if (!rootInputHead.startsWith("0x") || rootInputHead.length < endHex) return null;
  return keccak256(`0x${rootInputHead.slice(startHex, endHex)}`).toLowerCase();
}

function subtreeMatchesMultiTxEdge(
  edge: SqlPriceEdge,
  rec: ExtractedSubtreeRecord,
  familyScope?: CompiledFamilyTouchedScope | null,
): boolean {
  const sel = edge.selector.toLowerCase();
  const innerMatch = (familyScope ?? familyTouchedScopeForSelector(sel))?.innerSubtreeMatch;
  if (innerMatch) {
    if (rec.rootSelector !== innerMatch.innerSelector) return false;
    if (innerMatch.poolIdKeccakInputSlice) {
      if (!edge.poolId) return false;
      const computedId = computeInnerSubtreePoolId(rec.rootInputHead, innerMatch.poolIdKeccakInputSlice);
      return computedId !== null && computedId === edge.poolId.toLowerCase();
    }
    return rec.poolAddr === edge.poolAddress.toLowerCase();
  }
  if (rec.poolAddr !== edge.poolAddress.toLowerCase()) return false;
  if (rec.rootSelector !== sel) return false;
  if (edge.poolId !== null) {
    const pid = edge.poolId.toLowerCase().replace(/^0x/, "");
    if (rec.rootInputHead.includes(pid)) return true;
    const addrTail = pid.startsWith("000000000000000000000000") ? pid.slice(24) : null;
    if (addrTail && rec.rootInputHead.includes(addrTail)) return true;
    return false;
  }
  const tIn = edge.tokenIn.toLowerCase();
  const tOut = edge.tokenOut.toLowerCase();
  const settled = new Set(rec.settledTokens.map((t) => t.toLowerCase()));
  const useSettled = settled.size <= 2;
  const inMatched =
    tIn === ZERO_ADDR ||
    (useSettled && settled.has(tIn)) ||
    rec.rootInputHead.includes(tIn.slice(2));
  const outMatched =
    tOut === ZERO_ADDR ||
    (useSettled && settled.has(tOut)) ||
    rec.rootInputHead.includes(tOut.slice(2));
  return inMatched && outMatched;
}

export function deriveKnownScopedVaultSets(options: {
  readonly definitions: ReadonlyMap<string, SelectorNativeExecutionDefinition> | Iterable<SelectorNativeExecutionDefinition>;
  readonly poolLogScopes: PoolLogScopes;
  readonly edges?: readonly SqlPriceEdge[];
  readonly extraScopedSingletonAddresses?: Iterable<string>;
  readonly extraAssetScopedAddresses?: Iterable<string>;
}): {
  readonly scopedSingletonAddresses: ReadonlySet<string>;
  readonly assetScopedAddresses: ReadonlySet<string>;
} {
  const registry = productionLogScopeRegistry();
  const scopedSingletons = new Set<string>();
  for (const addr of registry.knownScopedSingletons) {
    // Only admit a declared singleton if the active `poolLogScopes` actually decodes its events
    // (preserves fail-closed detection in pre-fix tests using bare `createSqlEdgePriceLogScopes`).
    if (registry.supportsContract(addr, options.poolLogScopes)) {
      scopedSingletons.add(addr);
    }
  }
  for (const addr of options.extraScopedSingletonAddresses ?? []) {
    if (isNonZeroAddress(addr)) scopedSingletons.add(addr.toLowerCase());
  }

  const defList: SelectorNativeExecutionDefinition[] =
    options.definitions instanceof Map
      ? [...options.definitions.values()]
      : [...(options.definitions as Iterable<SelectorNativeExecutionDefinition>)];
  const isMultiAssetDirectRule = (assets: readonly string[] | undefined): boolean =>
    assets === undefined || assets.length === 0 || assets.length >= 2;
  const assetScopedSelectors = new Set<string>();
  if (Boolean(options.poolLogScopes.readAssets)) {
    for (const def of defList) {
      const dsOn = def.directState?.on as readonly string[] | undefined;
      const dsAssets = (def.directState as { readonly assets?: readonly string[] } | undefined)?.assets;
      const tsAct = def.touchedScopes?.directActivity;
      if (
        (dsOn?.includes("asset-scoped-pool") && isMultiAssetDirectRule(dsAssets)) ||
        (tsAct?.on.includes("asset-scoped-pool") && isMultiAssetDirectRule(tsAct.assets))
      ) {
        assetScopedSelectors.add(def.selector.toLowerCase());
      }
    }
    if (options.edges) {
      for (const e of options.edges) {
        if (e.poolId !== null) continue;
        const sel = e.selector.toLowerCase();
        if (assetScopedSelectors.has(sel)) continue;
        const fam = familyTouchedScopeForSelector(sel);
        if (
          fam?.directActivity?.on.includes("asset-scoped-pool") &&
          isMultiAssetDirectRule(fam.directActivity.assets)
        ) {
          assetScopedSelectors.add(sel);
        }
      }
    }
  }

  const assetScoped = new Set<string>();
  if (Boolean(options.poolLogScopes.readAssets)) {
    for (const a of registry.knownAssetScopedPools) assetScoped.add(a);
  }
  for (const addr of options.extraAssetScopedAddresses ?? []) {
    if (isNonZeroAddress(addr)) assetScoped.add(addr.toLowerCase());
  }
  if (assetScopedSelectors.size > 0 && options.edges) {
    for (const e of options.edges) {
      if (
        e.poolId === null &&
        assetScopedSelectors.has(e.selector.toLowerCase()) &&
        isNonZeroAddress(e.poolAddress)
      ) {
        assetScoped.add(e.poolAddress.toLowerCase());
      }
    }
  }
  return {
    scopedSingletonAddresses: scopedSingletons,
    assetScopedAddresses: assetScoped,
  };
}

export function resolveEdgeGroundTruthFromSubtrees(input: {
  readonly edge: SqlPriceEdge;
  readonly subtrees: readonly ExtractedSubtreeRecord[];
  readonly probeExternalCalls?: readonly ExtractedExternalCall[];
  readonly siblingPoolLogs?: readonly WitnessLogSample[];
  readonly externalContractFacts: ReadonlyMap<string, ExternalContractLogFact>;
  readonly leafWriteFacts: ReadonlyMap<string, ZeroLogLeafWriteFact>;
  readonly poolLogScopes: PoolLogScopes;
  readonly scopedSingletonAddresses: ReadonlySet<string>;
  readonly assetScopedAddresses: ReadonlySet<string>;
  readonly verifiedOracleTouchTargets?: ReadonlySet<string>;
  readonly singletonTopicsByAddr?: ReadonlyMap<string, readonly SingletonTopicSampleFact[]>;
  readonly familyScope?: CompiledFamilyTouchedScope | null;
}): {
  readonly touches: readonly SqlExtraPoolTouch[];
  readonly resourceKeys: readonly string[];
  readonly bindingChecks: readonly DynamicTouchBindingCheck[];
  readonly fact: EdgeGroundTruthRefreshFact;
} {
  const { edge, subtrees } = input;
  const selfAddr = edge.poolAddress.toLowerCase();
  const familyScope =
    input.familyScope !== undefined
      ? input.familyScope
      : familyTouchedScopeForSelector(edge.selector);
  const scopeFallbackRegistry = familyScope ?? productionLogScopeRegistry();
  const prodScopes = productionPoolLogScopes();
  const activePoolLogScopes =
    familyScope && input.poolLogScopes === prodScopes
      ? familyScope.poolLogScopes
      : input.poolLogScopes;
  // V3 B1 strict per-family Touch: a contract counts as a scoped singleton / asset vault for this
  // edge only if this edge's own family declares it (or it is an edge-derived / extra scope that no
  // family's touched.json owns). A registry-declared shared scope the family does not declare is
  // never borrowed: it is reported as undeclared (Rule 4.2) instead of silently mis-decoded.
  const sharedRegistry = productionLogScopeRegistry();
  // Only when this edge decodes with its own family scopes (production run); callers that inject
  // custom PoolLogScopes keep the caller-derived sets.
  const useFamilySets = familyScope !== null && activePoolLogScopes === familyScope.poolLogScopes;
  const familyScopedSingleton = (t: string): boolean =>
    familyScope && useFamilySets
      ? familyScope.knownScopedSingletons.has(t) ||
        (input.scopedSingletonAddresses.has(t) && !sharedRegistry.knownScopedSingletons.has(t))
      : input.scopedSingletonAddresses.has(t);
  const familyAssetScoped = (t: string): boolean =>
    familyScope && useFamilySets
      ? familyScope.knownAssetScopedPools.has(t) ||
        (input.assetScopedAddresses.has(t) && !sharedRegistry.knownAssetScopedPools.has(t))
      : input.assetScopedAddresses.has(t);
  const undeclaredSharedScope = (t: string): boolean =>
    useFamilySets &&
    ((input.scopedSingletonAddresses.has(t) && !familyScopedSingleton(t)) ||
      (input.assetScopedAddresses.has(t) && !familyAssetScoped(t)));
  const undeclaredSharedScopeTargets = new Set<string>();
  const primary = subtrees[0] ?? null;

  const callsByTarget = new Map<
    string,
    { hasCall: boolean; hasWitnessCall: boolean; calls: ExtractedExternalCall[] }
  >();
  const allSettledTokens = new Set<string>();
  const allSubtreeLogs: WitnessLogSample[] = [];
  const rawExternalCalls: ExtractedExternalCall[] = [];

  for (const st of subtrees) {
    for (const tok of st.settledTokens) allSettledTokens.add(tok.toLowerCase());
    for (const l of st.subtreeLogs) allSubtreeLogs.push(l);
    for (const c of st.externalCalls) rawExternalCalls.push(c);
  }
  const probeCalls = input.probeExternalCalls ?? [];
  for (const pc of probeCalls) {
    rawExternalCalls.push(pc);
  }

  // Direct protocol call targets (e.g. CurveRouterNG calling `stETH.submit` or `scrvUSD.deposit`)
  // are active protocol pools even if `tokenOut` is the share token itself (standard ERC-20 transfer/balanceOf
  // selectors were already stripped by `parquet-trace-worker.mjs`).
  const directProtocolCallTargets = new Set<string>();
  for (const c of rawExternalCalls) {
    if (c.kind === "call" && c.sel !== "0x" && (c.sender.toLowerCase() === selfAddr || c.fromProbe === true)) {
      directProtocolCallTargets.add(c.target.toLowerCase());
    }
  }

  // Transitive internal sub-calls originating inside settled ERC-20 token contracts
  // (e.g. Wormhole bridged tokens calling Beacon.implementation(), aTokens calling RewardsController,
  // or reflection/tax tokens calling internal token registries during transfer/balanceOf).
  const tokenInternalActors = new Set<string>();
  for (const tok of [edge.tokenIn.toLowerCase(), edge.tokenOut.toLowerCase(), ...allSettledTokens]) {
    if (
      isNonZeroAddress(tok) &&
      tok !== selfAddr &&
      !directProtocolCallTargets.has(tok) &&
      !input.scopedSingletonAddresses.has(tok) &&
      !input.assetScopedAddresses.has(tok)
    ) {
      tokenInternalActors.add(tok);
    }
  }
  let expandedTokenActors = true;
  while (expandedTokenActors) {
    expandedTokenActors = false;
    for (const c of rawExternalCalls) {
      const s = c.sender.toLowerCase();
      const t = c.target.toLowerCase();
      if (
        tokenInternalActors.has(s) &&
        isNonZeroAddress(t) &&
        t !== selfAddr &&
        !directProtocolCallTargets.has(t) &&
        !tokenInternalActors.has(t) &&
        !input.scopedSingletonAddresses.has(t) &&
        !input.assetScopedAddresses.has(t)
      ) {
        tokenInternalActors.add(t);
        expandedTokenActors = true;
      }
    }
  }

  // Track transitive sub-calls originating inside family-declared non-causal health-check selectors
  // (declared in that family's `touched.json` `externalCallFilters.ignoreTransitiveStaticCallsFromSelectors`).
  const ignoredStaticCallActors = new Set<string>();
  const ignoreFromSels = familyScope?.ignoreTransitiveStaticCallsFromSelectors;
  if (ignoreFromSels && ignoreFromSels.size > 0) {
    for (const c of rawExternalCalls) {
      if (ignoreFromSels.has(c.sel.toLowerCase()) && isNonZeroAddress(c.target)) {
        ignoredStaticCallActors.add(c.target.toLowerCase());
      }
    }
    let expandedIgnored = ignoredStaticCallActors.size > 0;
    while (expandedIgnored) {
      expandedIgnored = false;
      for (const c of rawExternalCalls) {
        const s = c.sender.toLowerCase();
        const t = c.target.toLowerCase();
        if (
          ignoredStaticCallActors.has(s) &&
          isNonZeroAddress(t) &&
          t !== selfAddr &&
          !ignoredStaticCallActors.has(t) &&
          !input.scopedSingletonAddresses.has(t) &&
          !input.assetScopedAddresses.has(t)
        ) {
          ignoredStaticCallActors.add(t);
          expandedIgnored = true;
        }
      }
    }
  }

  const recordFilteredCall = (c: ExtractedExternalCall, isWitness: boolean) => {
    const s = c.sender.toLowerCase();
    const t = c.target.toLowerCase();
    if (!isNonZeroAddress(t) || isEvmPrecompileAddress(t) || t === selfAddr || t === WETH_LOWER || t === PERMIT2_LOWER) return;
    // Skip sub-calls originating FROM inside settled ERC-20 token implementations.
    if (isWitness && tokenInternalActors.has(s)) return;
    // Skip `STATICCALL` oracle lookups originating inside family-declared non-causal actors.
    if (isWitness && c.kind === "staticcall" && ignoredStaticCallActors.has(s)) return;
    // Skip EIP-1967 Beacon Proxy `implementation()` code-pointer lookups.
    if (c.kind === "staticcall" && c.sel.toLowerCase() === BEACON_IMPLEMENTATION_SEL) return;
    // Skip pure empty-calldata Native ETH transfer / fee payout (`receive()` fallback to any external address != selfAddr).
    if (c.kind === "call" && c.sel === "0x") {
      return;
    }
    let entry = callsByTarget.get(t);
    if (!entry) {
      entry = { hasCall: false, hasWitnessCall: false, calls: [] };
      callsByTarget.set(t, entry);
    }
    if (c.kind === "call") entry.hasCall = true;
    if (isWitness) entry.hasWitnessCall = true;
    entry.calls.push(c);
  };

  for (const st of subtrees) {
    for (const c of st.externalCalls) recordFilteredCall(c, true);
  }
  for (const pc of probeCalls) {
    recordFilteredCall(pc, false);
  }

  const touches: SqlExtraPoolTouch[] = [];
  const resourceKeys = new Set<string>();
  const bindingChecks: DynamicTouchBindingCheck[] = [];
  const seenBindingCheckKeys = new Set<string>();
  const dependencies: GroundTruthExternalDependency[] = [];
  const silentExternalTargets: string[] = [];
  const unresolvedSingletonTargets: string[] = [];
  const seenTouchKey = new Set<string>([touchedPoolKey(selfAddr, edge.poolId)]);

  for (const [target, info] of [...callsByTarget.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const kind: "call" | "staticcall" = info.hasCall ? "call" : "staticcall";

    // Shared scope declared only by other families: report, never borrow (V3 B1).
    if (undeclaredSharedScope(target)) {
      undeclaredSharedScopeTargets.add(target);
      continue;
    }

    // Branch 1: Registered poolId-scoped Singleton Vault
    if (familyScopedSingleton(target)) {
      const candidateIds = new Set<string>();
      for (const c of info.calls) {
        if (c.fromProbe === true) continue;
        for (const id of extractCandidatePoolIdsFromCalldata(edge, c, familyScope)) {
          candidateIds.add(id);
        }
      }
      const targetLogs = allSubtreeLogs.filter((l) => l.address === target);
      const decodedByPid = new Map<string, WitnessLogSample>();
      for (const l of targetLogs) {
        const ids = activePoolLogScopes(l);
        if (Array.isArray(ids)) {
          for (const id of ids) {
            if (id === POOL_LOG_SCOPE_INVALIDATE_BINDINGS) continue;
            const canon = canonicalPhysicalPoolId(id);
            if (canon && !decodedByPid.has(canon)) {
              decodedByPid.set(canon, l);
            }
          }
        }
      }

      let matchedPids: string[] = [...decodedByPid.keys()].filter((pid) => candidateIds.has(pid));
      if (matchedPids.length === 0 && decodedByPid.size > 0) {
        // All logs in `allSubtreeLogs` were emitted inside this edge's pruned swap subtree.
        matchedPids = [...decodedByPid.keys()];
      }
      const allowPerPoolAddrCallBinding =
        scopeFallbackRegistry.addressWordSingletons.has(target) &&
        targetLogs.length === 0 &&
        info.calls.some(
          (c) =>
            c.fromProbe !== true &&
            isNonZeroAddress(c.sender) &&
            c.sender.toLowerCase() !== target,
        );
      if (
        matchedPids.length === 0 &&
        info.hasWitnessCall &&
        (kind === "staticcall" || allowPerPoolAddrCallBinding) &&
        candidateIds.size > 0
      ) {
        // Exclude declared raw storage-slot selectors (e.g. `extsload`) where the bytes32 argument is a storage slot rather than a poolId.
        const ignoredCalldataSels =
          scopeFallbackRegistry.ignorePoolIdCalldataSelectorsByAddr.get(target);
        const isKeccakSingleton = scopeFallbackRegistry.keccakIdSingletons.has(target);
        const isPerPoolAddrSingleton = scopeFallbackRegistry.addressWordSingletons.has(target);
        const nonExtsloadIds = new Set<string>();
        for (const c of info.calls) {
          if (c.fromProbe === true) continue;
          if (ignoredCalldataSels?.has(c.sel.toLowerCase())) continue;
          // Log-less address-word CALL fallback: bind ONLY the actual witness sender pool (never ABI offsets/args).
          if (kind === "call" && allowPerPoolAddrCallBinding) {
            const senderAddr = c.sender.toLowerCase();
            if (
              c.kind === "call" &&
              isNonZeroAddress(senderAddr) &&
              senderAddr !== target &&
              !scopeFallbackRegistry.knownScopedSingletons.has(senderAddr)
            ) {
              nonExtsloadIds.add(padAssetPoolId(senderAddr));
            }
            continue;
          }
          for (const id of extractCandidatePoolIdsFromCalldata(edge, c, familyScope)) {
            if (!/^0x[0-9a-f]{64}$/i.test(id) || /^0x0{64}$/i.test(id)) continue;
            if (isKeccakSingleton && /^0x0{56}[0-9a-f]{8}$/i.test(id)) continue;
            if (isPerPoolAddrSingleton && !/^0x0{24}[0-9a-f]{40}$/i.test(id)) continue;
            nonExtsloadIds.add(id);
          }
        }
        if (nonExtsloadIds.size > 0) {
          matchedPids = [...nonExtsloadIds];
        }
      }

      if (matchedPids.length === 0) {
        // Probe-only hits on a known scoped singleton without Parquet witness scope proof MUST be
        // quarantined (never fabricate a key and never silently drop!).
        // For witness calls, only flag unresolved if `target` emitted non-ignored pool-state logs.
        const hasStateTargetLog = targetLogs.some((l) => {
          const ids = activePoolLogScopes(l);
          return ids === null || ids.length > 0;
        });
        if (!info.hasWitnessCall || hasStateTargetLog) {
          unresolvedSingletonTargets.push(target);
        }
        continue;
      }

      // Record optional startup/resume dynamic binding consistency checks (e.g. API3 dapiNameHash -> dataFeedId).
      const lookupSel = scopeFallbackRegistry.bindingCheckLookupSelectorByAddr.get(target);
      if (lookupSel) {
        const matchedSet = new Set(matchedPids.map((p) => p.toLowerCase()));
        for (const c of info.calls) {
          if (c.fromProbe === true || c.sel.toLowerCase() !== lookupSel || c.inputHead.length < 74) continue;
          const lookupCalldata = c.inputHead.slice(0, 74).toLowerCase();
          const senderLow = c.sender.toLowerCase();
          for (const sib of info.calls) {
            if (sib.fromProbe === true || sib.sel.toLowerCase() === lookupSel || sib.sender.toLowerCase() !== senderLow) continue;
            for (const cand of extractCandidatePoolIdsFromCalldata(edge, sib, familyScope)) {
              const candLow = cand.toLowerCase();
              if (!matchedSet.has(candLow)) continue;
              const ck = `${target}|${lookupCalldata}|${candLow}`;
              if (!seenBindingCheckKeys.has(ck)) {
                seenBindingCheckKeys.add(ck);
                bindingChecks.push(
                  Object.freeze({
                    contract: target,
                    calldata: lookupCalldata,
                    expectedWord: candLow,
                  }),
                );
              }
            }
          }
        }
      }

      for (const pid of matchedPids.sort()) {
        const tKey = touchedPoolKey(target, pid);
        if (seenTouchKey.has(tKey)) continue;
        seenTouchKey.add(tKey);
        const touch: SqlExtraPoolTouch = Object.freeze({
          poolAddress: target,
          poolId: pid,
          poolNamespace: "contract-pool-id",
          activity: Object.freeze({
            on: Object.freeze(["pool-id-event"] as const),
            assets: Object.freeze([] as const),
          }),
        });
        const rKey =
          kind === "call"
            ? selectorExecutionResourceKey({
                chainId: 1,
                target,
                poolId: pid,
                poolNamespace: "contract-pool-id",
              })
            : undefined;
        if (rKey) resourceKeys.add(rKey);
        touches.push(touch);
        let singletonWitnessLog = decodedByPid.get(pid) ?? null;
        if (!singletonWitnessLog) {
          const tryAdaptSample = (sample: WitnessLogSample): WitnessLogSample | null => {
            const origDec = activePoolLogScopes(sample);
            if (Array.isArray(origDec) && origDec.includes(POOL_LOG_SCOPE_INVALIDATE_BINDINGS)) {
              return null;
            }
            if (Array.isArray(origDec) && origDec.some((d) => canonicalPhysicalPoolId(d) === pid)) {
              return sample;
            }
            if (Array.isArray(origDec) && origDec.length > 0) {
              const origPid = canonicalPhysicalPoolId(origDec[0]);
              if (sample.topics.length >= 2) {
                const candidateLog: WitnessLogSample = {
                  address: target,
                  topics: [sample.topics[0]!, pid, ...sample.topics.slice(2)],
                  data: sample.data,
                };
                const dec = activePoolLogScopes(candidateLog);
                if (Array.isArray(dec) && dec.some((d) => canonicalPhysicalPoolId(d) === pid)) {
                  return candidateLog;
                }
              }
              if (origPid && typeof sample.data === "string" && sample.data.toLowerCase().includes(origPid.slice(2))) {
                const patchedData = sample.data.toLowerCase().replace(origPid.slice(2), pid.slice(2));
                const candidateLog: WitnessLogSample = {
                  address: target,
                  topics: sample.topics,
                  data: patchedData,
                };
                const dec = activePoolLogScopes(candidateLog);
                if (Array.isArray(dec) && dec.some((d) => canonicalPhysicalPoolId(d) === pid)) {
                  return candidateLog;
                }
              }
            }
            return null;
          };
          const extSample = input.externalContractFacts.get(target)?.sampleLog ?? null;
          if (extSample) singletonWitnessLog = tryAdaptSample(extSample);
          if (!singletonWitnessLog) {
            for (const tf of input.singletonTopicsByAddr?.get(target) ?? []) {
              const adapted = tryAdaptSample(tf.sampleLog);
              if (adapted) {
                singletonWitnessLog = adapted;
                break;
              }
            }
          }
          singletonWitnessLog ??= extSample;
        }
        dependencies.push({
          touch,
          kind,
          ...(rKey ? { resourceKey: rKey } : {}),
          witnessLog: singletonWitnessLog,
          sourceContract: target,
        });
      }
      continue;
    }

    // Branch 2: Registered asset-scoped Shared Pool
    if (familyAssetScoped(target) && activePoolLogScopes.readAssets) {
      const candidateAssets = extractCandidateAssetsFromCalldata(edge, info.calls, [...allSettledTokens]);
      const targetLogs = allSubtreeLogs.filter((l) => l.address === target);
      const matchedAssets = new Set<string>();
      let chosenLog: WitnessLogSample | null = null;
      for (const l of targetLogs) {
        const assets = activePoolLogScopes.readAssets(l);
        if (Array.isArray(assets) && assets.length > 0 && !assets.includes(POOL_LOG_SCOPE_INVALIDATE_BINDINGS)) {
          if (assets.includes("*all*")) {
            for (const ca of candidateAssets) matchedAssets.add(ca);
            chosenLog ??= l;
          } else {
            for (const a of assets) {
              const low = a.toLowerCase();
              if (candidateAssets.has(low)) {
                matchedAssets.add(low);
                chosenLog ??= l;
              }
            }
          }
        }
      }
      if (matchedAssets.size === 0 && !info.hasWitnessCall) {
        unresolvedSingletonTargets.push(target);
        continue;
      }
      if (matchedAssets.size === 0) {
        for (const rawTok of [edge.tokenIn.toLowerCase(), edge.tokenOut.toLowerCase()]) {
          const tok = /^0x0{40}$/i.test(rawTok)
            ? "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
            : rawTok;
          if (isNonZeroAddress(tok)) matchedAssets.add(tok);
        }
      }
      if (matchedAssets.size > 0) {
        const sortedAssets = Object.freeze([...matchedAssets].sort());
        const touch: SqlExtraPoolTouch = Object.freeze({
          poolAddress: target,
          poolId: null,
          activity: Object.freeze({
            on: Object.freeze(["asset-scoped-pool"] as const),
            assets: sortedAssets,
          }),
        });
        touches.push(touch);
        let assetWitnessLog = chosenLog;
        if (!assetWitnessLog && (input.externalContractFacts.get(target)?.nonErc20LogCount ?? 0) > 0) {
          const extSample = input.externalContractFacts.get(target)?.sampleLog ?? null;
          if (extSample) {
            const sAssets = activePoolLogScopes.readAssets(extSample);
            if (
              Array.isArray(sAssets) &&
              (sAssets.includes("*all*") || sAssets.some((a) => matchedAssets.has(a.toLowerCase())))
            ) {
              assetWitnessLog = extSample;
            } else if (Array.isArray(sAssets) && sAssets.length > 0 && extSample.topics.length >= 2) {
              const origPad = padAssetPoolId(sAssets[0]!);
              const nextPad = padAssetPoolId(sortedAssets[0]!);
              assetWitnessLog = {
                address: target,
                topics: extSample.topics.map((tw, idx) => (idx > 0 && tw.toLowerCase() === origPad ? nextPad : tw)),
                data: extSample.data,
              };
            }
          }
          if (!assetWitnessLog) {
            assetWitnessLog = scopeFallbackRegistry.syntheticAssetWitnessLog(target, sortedAssets[0]!);
          }
        }
        dependencies.push({
          touch,
          kind,
          witnessLog: assetWitnessLog,
          sourceContract: target,
        });
      }
      continue;
    }

    // Branch 3: Unregistered external contract — check 58-day Parquet log & leaf-write facts
    const extFact = input.externalContractFacts.get(target);
    const localTargetLogs = allSubtreeLogs.filter(
      (l) =>
        l.address === target &&
        l.topics[0] !== ERC20_TRANSFER_TOPIC0 &&
        l.topics[0] !== ERC20_APPROVAL_TOPIC0 &&
        l.topics[0] !== WETH_DEPOSIT_TOPIC0 &&
        l.topics[0] !== WETH_WITHDRAWAL_TOPIC0,
    );
    const totalLogCount = (extFact?.logCount ?? 0) + allSubtreeLogs.filter((l) => l.address === target).length;
    const nonErc20Count = (extFact?.nonErc20LogCount ?? 0) + localTargetLogs.length;

    if (totalLogCount === 0) {
      // Audited 0-log read-only price/fee adapters declared in family touched.json.
      if (kind === "staticcall" && scopeFallbackRegistry.auditedZeroLogAdapters.has(target)) {
        continue;
      }
      // 0-log contract: distinguish static config/stateless router from Eternal Storage (`RocketStorage`)
      const lw = input.leafWriteFacts.get(target);
      if (kind === "staticcall" && lw && lw.writeCount > 0) {
        // Co-emitters are a union over the window. A pool log on one write
        // cannot cover another transaction which emitted no business logs.
        const selfEmits = lw.coEmittingLogAddrs.includes(selfAddr);
        const hasSilentOracleWrites = (lw.zeroLogWriteCount ?? 0) > 0 &&
          input.verifiedOracleTouchTargets?.has(target);
        if (selfEmits && !hasSilentOracleWrites) continue;
        const resolveScopedCoEmitterPid = (w: string): string | null => {
          if (undeclaredSharedScope(w)) {
            undeclaredSharedScopeTargets.add(w);
            return null;
          }
          if (!familyScopedSingleton(w)) return null;
          if (scopeFallbackRegistry.keccakIdSingletons.has(w) && edge.poolId !== null) {
            const canon = canonicalPhysicalPoolId(edge.poolId);
            if (canon && /^0x[0-9a-f]{64}$/i.test(canon) && !/^0x0{64}$/i.test(canon) && !/^0x0{56}[0-9a-f]{8}$/i.test(canon)) {
              return canon;
            }
          }
          if (scopeFallbackRegistry.addressWordSingletons.has(w) && isNonZeroAddress(selfAddr)) {
            return padAssetPoolId(selfAddr);
          }
          return null;
        };
        const scopedWriters: Array<{ readonly w: string; readonly pid: string }> = [];
        for (const w of lw.coEmittingLogAddrs) {
          if (!isNonZeroAddress(w) || w === selfAddr) continue;
          const pid = resolveScopedCoEmitterPid(w);
          if (pid) scopedWriters.push({ w, pid });
        }
        const rawUnscopedWriters = lw.coEmittingLogAddrs.filter(
          (w) =>
            isNonZeroAddress(w) &&
            w !== selfAddr &&
            !input.scopedSingletonAddresses.has(w) &&
            !input.assetScopedAddresses.has(w) &&
            (input.externalContractFacts.get(w)?.distinctTransferTokens ?? 0) <= 12 &&
            (input.externalContractFacts.get(w)?.nonErc20LogCount ?? 1) > 0,
        );
        const priceUnscopedWriters = rawUnscopedWriters.filter((w) => {
          const sample = lw.coEmittingSampleLogs?.[w] ?? input.externalContractFacts.get(w)?.sampleLog ?? null;
          if (!sample) return true;
          const sc = activePoolLogScopes(sample);
          return !(Array.isArray(sc) && sc.length === 0);
        });
        const writers =
          priceUnscopedWriters.length > 0 || scopedWriters.length > 0
            ? priceUnscopedWriters
            : rawUnscopedWriters;
        if ((writers.length === 0 && scopedWriters.length === 0) || hasSilentOracleWrites) {
          const topTargets = lw.zeroLogTopLevelTargets ?? [];
          const isSettlementAsset = (addr: string) =>
            addr === edge.tokenIn.toLowerCase() || addr === edge.tokenOut.toLowerCase() || allSettledTokens.has(addr);
          const hasOracleIdentityProof = input.verifiedOracleTouchTargets?.has(target) &&
            !isSettlementAsset(target) && (extFact?.distinctTransferTokens ?? 0) <= 12;
          const hasCompleteBoundedTopLevelWriters =
            (lw.zeroLogWriteCount ?? 0) > 0 &&
            lw.missingTopLevelZeroLogWrites === 0 &&
            topTargets.length >= 1 &&
            topTargets.length <= 8 &&
            topTargets.every((tw) => {
              if (!isNonZeroAddress(tw)) return false;
              if (tw === WETH_LOWER || tw === PERMIT2_LOWER || isSettlementAsset(tw)) return false;
              if (input.scopedSingletonAddresses.has(tw) || input.assetScopedAddresses.has(tw)) return false;
              const twFact = input.externalContractFacts.get(tw);
              if ((twFact?.distinctTransferTokens ?? 0) > 12) return false;
              // Reject pure ERC-20 tokens (emitting Transfer/Approval logs with 0 business logs).
              if (twFact && twFact.logCount > 0 && twFact.nonErc20LogCount === 0) return false;
              return true;
            });
          if (hasOracleIdentityProof && hasCompleteBoundedTopLevelWriters) {
            // The stream observes storage, while top-level activity observes its writers.
            // Both require the same edge-specific reachability and complete writer evidence.
            for (const tw of [target, ...topTargets]) {
              if (tw === selfAddr) continue; // Primary pool already watches call-target on selfAddr.
              const tKey = touchedPoolKey(tw, null);
              if (seenTouchKey.has(tKey)) continue;
              seenTouchKey.add(tKey);
              const emits = writers.includes(tw);
              const touch: SqlExtraPoolTouch = Object.freeze({
                poolAddress: tw,
                poolId: null,
                activity: Object.freeze({
                  on: emits ? Object.freeze(["call-target", "oracle", "log-emitter"] as const)
                    : tw === target ? Object.freeze(["call-target", "oracle"] as const)
                    : Object.freeze(["call-target"] as const),
                  assets: Object.freeze([] as const),
                }),
              });
              touches.push(touch);
              dependencies.push({
                touch,
                kind: "staticcall",
                witnessLog: null,
                witnessCallTarget: tw,
                sourceContract: target,
              });
              if (emits) {
                dependencies.push({
                  touch, kind: "staticcall", sourceContract: target,
                  witnessLog: lw.coEmittingSampleLogs?.[tw] ?? input.externalContractFacts.get(tw)?.sampleLog ?? null,
                });
              }
            }
          } else {
            silentExternalTargets.push(target);
          }
        }
        if (!selfEmits) {
          for (const { w, pid } of scopedWriters) {
            const tKey = touchedPoolKey(w, pid);
            if (seenTouchKey.has(tKey)) continue;
            seenTouchKey.add(tKey);
            const touch: SqlExtraPoolTouch = Object.freeze({
              poolAddress: w,
              poolId: pid,
              poolNamespace: "contract-pool-id",
              activity: Object.freeze({
                on: Object.freeze(["pool-id-event"] as const),
                assets: Object.freeze([] as const),
              }),
            });
            touches.push(touch);
            const adaptCoSample = (sample: WitnessLogSample | null): WitnessLogSample | null => {
              if (!sample) return null;
              const origDec = activePoolLogScopes(sample);
              if (Array.isArray(origDec) && origDec.some((d) => canonicalPhysicalPoolId(d) === pid)) {
                return sample;
              }
              if (Array.isArray(origDec) && origDec.length > 0 && sample.topics.length >= 2) {
                const patched: WitnessLogSample = {
                  address: w,
                  topics: [sample.topics[0]!, pid, ...sample.topics.slice(2)],
                  data: sample.data,
                };
                const dec = activePoolLogScopes(patched);
                if (Array.isArray(dec) && dec.some((d) => canonicalPhysicalPoolId(d) === pid)) {
                  return patched;
                }
              }
              return null;
            };
            let scopedWitnessLog =
              adaptCoSample(lw.coEmittingSampleLogs?.[w] ?? null) ??
              adaptCoSample(input.externalContractFacts.get(w)?.sampleLog ?? null);
            if (!scopedWitnessLog) {
              for (const tf of input.singletonTopicsByAddr?.get(w) ?? []) {
                const adapted = adaptCoSample(tf.sampleLog);
                if (adapted) {
                  scopedWitnessLog = adapted;
                  break;
                }
              }
            }
            scopedWitnessLog ??= lw.coEmittingSampleLogs?.[w] ?? input.externalContractFacts.get(w)?.sampleLog ?? null;
            dependencies.push({
              touch,
              kind: "staticcall",
              witnessLog: scopedWitnessLog,
              sourceContract: target,
            });
          }
          for (const w of writers) {
            const tKey = touchedPoolKey(w, null);
            if (seenTouchKey.has(tKey)) continue;
            seenTouchKey.add(tKey);
            const wIsSettlementAsset =
              w === edge.tokenIn.toLowerCase() ||
              w === edge.tokenOut.toLowerCase() ||
              allSettledTokens.has(w);
            const wVerifiedOracle =
              Boolean(input.verifiedOracleTouchTargets?.has(w)) &&
              !wIsSettlementAsset &&
              (input.externalContractFacts.get(w)?.distinctTransferTokens ?? 0) <= 12;
            const touch: SqlExtraPoolTouch = Object.freeze({
              poolAddress: w,
              poolId: null,
              activity: Object.freeze({
                on: wVerifiedOracle
                  ? Object.freeze(["call-target", "oracle", "log-emitter"] as const)
                  : Object.freeze(["call-target", "log-emitter"] as const),
                assets: Object.freeze([] as const),
              }),
            });
            touches.push(touch);
            dependencies.push({
              touch,
              kind: "staticcall",
              witnessLog:
                lw.coEmittingSampleLogs?.[w] ??
                input.externalContractFacts.get(w)?.sampleLog ??
                null,
              sourceContract: target,
            });
          }
        }
      }
      continue;
    }

    // Never bind a pure ERC-20 token (emitting only Transfer/Approval) as an external log-emitter pool.
    if (nonErc20Count === 0) {
      continue;
    }

    // Never bind an unscoped `poolId: null` multi-token hub (>12 distinct settled tokens across the chain,
    // such as V4 Hook Fee Lockers, Treasuries, V4 PositionManager, Convex Booster, or BeefySwapper Router)
    // unless `selfAddr` itself is a stateless router with 0 other atomic pool dependencies (so an unregistered
    // primary Singleton Vault like Balancer V3 Vault before registration still fails Rule 4.1 / Rule 4.5!).
    if ((extFact?.distinctTransferTokens ?? 0) > 12) {
      continue;
    }

    // Constant 1:1 zero-fee settlement rails declared in family touched.json remain tracked when they are
    // the primary pool (`selfAddr === target`), but never alter downstream vault/pool exchange rates.
    if (scopeFallbackRegistry.constantRateRails.has(target)) {
      continue;
    }

    // Pure `STATICCALL`-only same-block-invariant rate oracles declared in family touched.json:
    // swaps on `target` do not change the read value within the block (`CALL`-based swap hops remain tracked).
    if (kind === "staticcall" && isSameBlockInvariantStaticCallGroup(info.calls, familyScope)) {
      continue;
    }

    const tKey = touchedPoolKey(target, null);
    if (seenTouchKey.has(tKey)) continue;
    seenTouchKey.add(tKey);

    const witnessLog =
      localTargetLogs.find((l) => {
        const sc = activePoolLogScopes(l);
        return !Array.isArray(sc) || sc.length > 0;
      }) ??
      localTargetLogs[0] ??
      extFact?.sampleLog ??
      null;
    // If `target` is a declared stateless Router whose business logs decode to `[]` (ledgerEvents),
    // skip binding the stateless router itself (its inner stateful pool/Vault calls were already traversed).
    if (witnessLog) {
      const routerScope = activePoolLogScopes(witnessLog);
      if (Array.isArray(routerScope) && routerScope.length === 0) {
        continue;
      }
    }

    // Share-rate-conserving vault extra-touch dependencies declared in family touched.json:
    // bind as `"rate-oracle-emitter"` so only genuine yield harvests / rebases / unknown rate events wake downstream pools.
    if (isShareRateConservingExtraTouch(info.calls, familyScope, witnessLog)) {
      const touch: SqlExtraPoolTouch = Object.freeze({
        poolAddress: target,
        poolId: null,
        activity: Object.freeze({
          on: Object.freeze(["rate-oracle-emitter"] as const),
          assets: Object.freeze([] as const),
        }),
      });
      const rKey = kind === "call" ? selectorExecutionResourceKey({ chainId: 1, target }) : undefined;
      if (rKey) resourceKeys.add(rKey);
      touches.push(touch);
      dependencies.push({
        touch,
        kind,
        ...(rKey ? { resourceKey: rKey } : {}),
        witnessLog,
        sourceContract: target,
      });
      continue;
    }
    const isSettlementAssetTarget =
      target === edge.tokenIn.toLowerCase() ||
      target === edge.tokenOut.toLowerCase() ||
      allSettledTokens.has(target);
    const isVerifiedOracleTarget =
      Boolean(input.verifiedOracleTouchTargets?.has(target)) &&
      !isSettlementAssetTarget &&
      (extFact?.distinctTransferTokens ?? 0) <= 12;
    if (kind === "call") {
      const relevantAssets = Object.freeze(
        [...new Set([edge.tokenIn.toLowerCase(), edge.tokenOut.toLowerCase(), ...allSettledTokens])]
          .filter(isNonZeroAddress)
          .sort(),
      );
      const touch: SqlExtraPoolTouch = Object.freeze({
        poolAddress: target,
        poolId: null,
        activity: Object.freeze({
          on: isVerifiedOracleTarget
            ? Object.freeze(["call-target", "oracle", "log-emitter", "asset-transfer-endpoint"] as const)
            : Object.freeze(["call-target", "log-emitter", "asset-transfer-endpoint"] as const),
          assets: relevantAssets,
        }),
      });
      const rKey = selectorExecutionResourceKey({ chainId: 1, target });
      resourceKeys.add(rKey);
      touches.push(touch);
      dependencies.push({
        touch,
        kind: "call",
        resourceKey: rKey,
        witnessLog,
        sourceContract: target,
      });
    } else {
      const touch: SqlExtraPoolTouch = Object.freeze({
        poolAddress: target,
        poolId: null,
        activity: Object.freeze({
          on: isVerifiedOracleTarget
            ? Object.freeze(["call-target", "oracle", "log-emitter"] as const)
            : Object.freeze(["call-target", "log-emitter"] as const),
          assets: Object.freeze([] as const),
        }),
      });
      touches.push(touch);
      dependencies.push({
        touch,
        kind: "staticcall",
        witnessLog,
        sourceContract: target,
      });
    }
  }

  let effectivePrimaryLogs: WitnessLogSample[] = [...(primary?.subtreeLogs ?? [])];
  if (effectivePrimaryLogs.length >= 512) {
    // Giant batch transaction hit the 512-log Transfer cap before reaching `selfAddr`'s own log;
    // supplement with multi-tx logs, dependency witness logs, sibling non-truncated pool logs, and `selfAddr`'s Parquet sample log.
    for (let i = 1; i < subtrees.length; i++) {
      for (const l of subtrees[i]!.subtreeLogs) effectivePrimaryLogs.push(l);
    }
    for (const d of dependencies) {
      if (d.witnessLog) effectivePrimaryLogs.push(d.witnessLog);
    }
    for (const l of input.siblingPoolLogs ?? []) {
      effectivePrimaryLogs.push(l);
    }
    const selfSample = input.externalContractFacts.get(selfAddr)?.sampleLog;
    if (selfSample) effectivePrimaryLogs.push(selfSample);
  }

  return {
    touches: Object.freeze(touches),
    resourceKeys: Object.freeze([...resourceKeys].sort()),
    bindingChecks: Object.freeze(bindingChecks),
    fact: Object.freeze({
      edgeKey: edge.candidateInstanceKey,
      selector: edge.selector.toLowerCase(),
      poolAddress: selfAddr,
      poolId: edge.poolId,
      witnessTxHash: primary?.txHash ?? null,
      ...(primary?.blockNumber !== undefined ? { witnessBlockNumber: primary.blockNumber } : {}),
      witnessRootPath: primary?.rootPath ?? null,
      selfSwapLogs: Object.freeze(effectivePrimaryLogs),
      dependencies: Object.freeze(dependencies),
      silentExternalTargets: Object.freeze(silentExternalTargets),
      unresolvedSingletonTargets: Object.freeze(unresolvedSingletonTargets),
      ...(undeclaredSharedScopeTargets.size > 0
        ? { undeclaredSharedScopeTargets: Object.freeze([...undeclaredSharedScopeTargets].sort()) }
        : {}),
    }),
  };
}

export function writeTouchBindingsTableAtomic(options: {
  readonly filePath: string;
  readonly sourceEdgesSha256: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly edges: readonly SqlPriceEdge[];
  readonly touchesByEdgeKey: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  readonly resourceKeysByEdgeKey: ReadonlyMap<string, readonly string[]>;
  readonly bindingChecksByEdgeKey?: ReadonlyMap<string, readonly DynamicTouchBindingCheck[]>;
  readonly quarantinedEdgeKeys?: ReadonlySet<string>;
  readonly probeOutageEdgeCount?: number;
  readonly engineFingerprint?: string;
  readonly touchedDigestBySelector?: Readonly<Record<string, string>>;
  readonly chainId?: number;
  readonly anchorBlockHash?: string;
}): { readonly sha256: string; readonly header: TouchBindingsTableHeader } {
  let boundEdgeCount = 0;
  let quarantinedEdgeCount = 0;
  let totalExtraTouches = 0;
  let totalExtraResourceKeys = 0;
  const bodyLines: string[] = [];
  const selectorsSeen = new Set<string>();

  for (const edge of options.edges) {
    const k = edge.candidateInstanceKey;
    selectorsSeen.add(edge.selector.toLowerCase());
    const rawTouches = options.touchesByEdgeKey.get(k) ?? [];
    const rawRes = options.resourceKeysByEdgeKey.get(k) ?? [];
    const rawChecks = options.bindingChecksByEdgeKey?.get(k) ?? [];
    const isQuarantined = options.quarantinedEdgeKeys?.has(k) === true;
    if (rawTouches.length > 0) boundEdgeCount += 1;
    if (isQuarantined) quarantinedEdgeCount += 1;
    totalExtraTouches += rawTouches.length;
    totalExtraResourceKeys += rawRes.length;

    const row: SerializedEdgeTouchBindingRow = {
      v: TOUCH_BINDINGS_SCHEMA_VERSION,
      k,
      ...(rawTouches.length > 0
        ? {
            t: rawTouches.map((t) => ({
              a: t.poolAddress.toLowerCase(),
              ...(t.poolId != null ? { p: t.poolId } : {}),
              ...(t.poolNamespace != null ? { n: t.poolNamespace } : {}),
              o: t.activity?.on ?? (t.poolId != null ? ["pool-id-event"] : ["call-target", "log-emitter"]),
              ...(t.activity?.assets?.length ? { t: t.activity.assets } : {}),
            })),
          }
        : {}),
      ...(rawRes.length > 0 ? { r: rawRes } : {}),
      ...(isQuarantined ? { q: true } : {}),
      ...(rawChecks.length > 0
        ? {
            bc: rawChecks.map((c) => ({
              a: c.contract.toLowerCase(),
              d: c.calldata.toLowerCase(),
              e: c.expectedWord.toLowerCase(),
            })),
          }
        : {}),
    };
    bodyLines.push(JSON.stringify(row));
  }

  const touchedDigestBySelector: Record<string, string> = {};
  if (options.touchedDigestBySelector) {
    for (const [sel, dig] of Object.entries(options.touchedDigestBySelector).sort(([a], [b]) => a.localeCompare(b))) {
      touchedDigestBySelector[sel.toLowerCase()] = dig.toLowerCase();
    }
  } else {
    for (const sel of [...selectorsSeen].sort()) {
      const fam = familyTouchedScopeForSelector(sel);
      if (fam) touchedDigestBySelector[sel] = fam.touchedDigest;
    }
  }

  const header: TouchBindingsTableHeader = Object.freeze({
    format: TOUCH_BINDINGS_FORMAT,
    schemaVersion: TOUCH_BINDINGS_SCHEMA_VERSION,
    bindingSemantics: TOUCH_BINDINGS_SEMANTICS,
    engineFingerprint: (options.engineFingerprint ?? computeTouchedEngineFingerprint()).toLowerCase(),
    touchedDigestBySelector: Object.freeze(touchedDigestBySelector),
    chainId: options.chainId ?? 1,
    ...(options.anchorBlockHash !== undefined ? { anchorBlockHash: options.anchorBlockHash.toLowerCase() } : {}),
    sourceEdgesSha256: options.sourceEdgesSha256,
    fromBlock: options.fromBlock,
    toBlock: options.toBlock,
    rowCount: options.edges.length,
    boundEdgeCount,
    quarantinedEdgeCount,
    ...(options.probeOutageEdgeCount ? { probeOutageEdgeCount: options.probeOutageEdgeCount } : {}),
    totalExtraTouches,
    totalExtraResourceKeys,
  });

  const payload = JSON.stringify(header) + "\n" + bodyLines.join("\n") + "\n";
  const gzBytes = zlib.gzipSync(Buffer.from(payload, "utf8"), { level: 6 });
  const digest = sha256Hex(gzBytes);

  fs.mkdirSync(path.dirname(options.filePath), { recursive: true });
  const tmp = `${options.filePath}.tmp.${process.pid}.${randomUUID()}`;
  fs.writeFileSync(tmp, gzBytes, { mode: 0o644 });
  fs.renameSync(tmp, options.filePath);
  return { sha256: digest, header };
}

/**
 * Atomically reseals an existing touch-bindings table on disk with an updated `quarantinedEdgeKeys`
 * set (e.g., dropping physical pools whose Rule 4.3 causal precision check failed/was inconclusive),
 * preserving every binding/resource/bindingCheck/header invariant and reloading the verified table.
 */
export function resealTouchBindingsTableWithQuarantinedEdges(options: {
  readonly filePath: string;
  readonly loaded: LoadedTouchBindingsTable;
  readonly edges: readonly SqlPriceEdge[];
  readonly quarantinedEdgeKeys: ReadonlySet<string>;
}): {
  readonly filePath: string;
  readonly sha256: string;
  readonly header: TouchBindingsTableHeader;
  readonly loaded: LoadedTouchBindingsTable;
} {
  const prevHeader = options.loaded.header;
  const written = writeTouchBindingsTableAtomic({
    filePath: options.filePath,
    sourceEdgesSha256: prevHeader.sourceEdgesSha256,
    fromBlock: prevHeader.fromBlock,
    toBlock: prevHeader.toBlock,
    edges: options.edges,
    touchesByEdgeKey: options.loaded.sqlExtraPoolTouches,
    resourceKeysByEdgeKey: options.loaded.sqlExtraResourceKeys,
    ...(options.loaded.dynamicBindingChecks ? { bindingChecksByEdgeKey: options.loaded.dynamicBindingChecks } : {}),
    quarantinedEdgeKeys: options.quarantinedEdgeKeys,
    ...(prevHeader.probeOutageEdgeCount ? { probeOutageEdgeCount: prevHeader.probeOutageEdgeCount } : {}),
    engineFingerprint: prevHeader.engineFingerprint,
    touchedDigestBySelector: prevHeader.touchedDigestBySelector,
    ...(prevHeader.chainId !== undefined ? { chainId: prevHeader.chainId } : {}),
    ...(prevHeader.anchorBlockHash !== undefined ? { anchorBlockHash: prevHeader.anchorBlockHash } : {}),
  });
  const reloaded = loadVerifiedTouchBindingsTableSync(options.filePath, written.sha256, {
    enforceSourceEdgesSha256: prevHeader.sourceEdgesSha256,
    enforceEngineFingerprint: prevHeader.engineFingerprint,
    enforceTouchedDigestBySelector: prevHeader.touchedDigestBySelector,
    ...(prevHeader.chainId !== undefined ? { enforceChainId: prevHeader.chainId } : {}),
    ...(prevHeader.anchorBlockHash !== undefined ? { enforceAnchorBlockHash: prevHeader.anchorBlockHash } : {}),
  });
  return {
    filePath: options.filePath,
    sha256: written.sha256,
    header: written.header,
    loaded: reloaded,
  };
}

export function loadVerifiedTouchBindingsTableSync(
  filePath: string,
  expectedSha256?: string,
  options?: {
    readonly enforceSourceEdgesSha256?: string;
    readonly enforceEngineFingerprint?: string;
    readonly enforceTouchedDigestBySelector?: Readonly<Record<string, string>>;
    readonly enforceChainId?: number;
    readonly enforceAnchorBlockHash?: string;
    readonly requireAnchorBlockHash?: boolean;
  },
): LoadedTouchBindingsTable {
  const resolved = path.resolve(filePath);
  assert(fs.existsSync(resolved), `missing touch bindings table at ${resolved}`);
  const rawBytes = fs.readFileSync(resolved);
  const actualSha256 = sha256Hex(rawBytes);
  if (expectedSha256 !== undefined) {
    assert(
      /^[a-f0-9]{64}$/i.test(expectedSha256) && actualSha256 === expectedSha256.toLowerCase(),
      `touch bindings SHA-256 mismatch for ${resolved}: expected=${expectedSha256}, actual=${actualSha256}`,
    );
  }
  const unzipped =
    rawBytes[0] === 0x1f && rawBytes[1] === 0x8b
      ? zlib.gunzipSync(rawBytes, { maxOutputLength: 512 * 1024 * 1024 })
      : rawBytes;
  const text = unzipped.toString("utf8");
  const firstNl = text.indexOf("\n");
  assert(firstNl > 0, `malformed touch bindings table header in ${resolved}`);
  const header = JSON.parse(text.slice(0, firstNl)) as TouchBindingsTableHeader;
  assert.equal(
    header.format,
    TOUCH_BINDINGS_FORMAT,
    `unexpected touch bindings format in ${resolved} (v1 tables are rejected; regenerate v2 table)`,
  );
  assert.equal(
    header.schemaVersion,
    TOUCH_BINDINGS_SCHEMA_VERSION,
    `unexpected touch bindings schemaVersion in ${resolved} (expected ${TOUCH_BINDINGS_SCHEMA_VERSION}, got ${String((header as unknown as Record<string, unknown>).schemaVersion)})`,
  );
  assert.equal(
    header.bindingSemantics,
    TOUCH_BINDINGS_SEMANTICS,
    `invalid or missing touch bindings v2 bindingSemantics in ${resolved}`,
  );
  assert(
    typeof header.engineFingerprint === "string" && /^[a-f0-9]{64}$/i.test(header.engineFingerprint),
    `invalid or missing touch bindings v2 engineFingerprint in ${resolved}`,
  );
  assert(
    header.touchedDigestBySelector !== null &&
      typeof header.touchedDigestBySelector === "object" &&
      !Array.isArray(header.touchedDigestBySelector),
    `invalid or missing touch bindings v2 touchedDigestBySelector in ${resolved}`,
  );
  for (const [sel, dig] of Object.entries(header.touchedDigestBySelector)) {
    assert(
      /^0x[a-f0-9]{8}$/i.test(sel) && typeof dig === "string" && /^[a-f0-9]{64}$/i.test(dig),
      `malformed touchedDigestBySelector entry (${sel}) in ${resolved}`,
    );
  }
  if (header.chainId !== undefined) {
    assert.equal(
      header.chainId,
      options?.enforceChainId ?? 1,
      `touch bindings chainId (${String(header.chainId)}) differs from expected (${options?.enforceChainId ?? 1}) in ${resolved}`,
    );
  } else if (options?.enforceChainId !== undefined) {
    assert.fail(`touch bindings missing required chainId (${options.enforceChainId}) in ${resolved}`);
  }
  if (header.anchorBlockHash !== undefined) {
    assert(
      /^0x[a-f0-9]{64}$/i.test(header.anchorBlockHash),
      `malformed touch bindings anchorBlockHash in ${resolved}`,
    );
  }
  if (options?.enforceAnchorBlockHash !== undefined) {
    if (header.anchorBlockHash !== undefined) {
      assert.equal(
        header.anchorBlockHash.toLowerCase(),
        options.enforceAnchorBlockHash.toLowerCase(),
        `touch bindings anchorBlockHash (${header.anchorBlockHash}) differs from expected (${options.enforceAnchorBlockHash}) in ${resolved}`,
      );
    } else if (options.requireAnchorBlockHash) {
      assert.fail(`touch bindings missing required anchorBlockHash (${options.enforceAnchorBlockHash}) in ${resolved}`);
    }
  }
  if (options?.enforceSourceEdgesSha256 !== undefined) {
    assert.equal(
      header.sourceEdgesSha256,
      options.enforceSourceEdgesSha256.toLowerCase(),
      `touch bindings sourceEdgesSha256 (${header.sourceEdgesSha256}) differs from active swap manifest edgeSha256 (${options.enforceSourceEdgesSha256})`,
    );
  }
  if (options?.enforceEngineFingerprint !== undefined) {
    assert.equal(
      header.engineFingerprint.toLowerCase(),
      options.enforceEngineFingerprint.toLowerCase(),
      `touch bindings engineFingerprint (${header.engineFingerprint}) differs from active engine (${options.enforceEngineFingerprint})`,
    );
  }
  if (options?.enforceTouchedDigestBySelector !== undefined) {
    for (const [sel, expectedDig] of Object.entries(options.enforceTouchedDigestBySelector)) {
      const actualDig = header.touchedDigestBySelector[sel.toLowerCase()];
      assert.equal(
        actualDig?.toLowerCase(),
        expectedDig.toLowerCase(),
        `touch bindings touchedDigest mismatch for ${sel} in ${resolved}`,
      );
    }
  }

  const seenEdgeKeys = new Set<string>();
  const quarantinedEdgeKeys = new Set<string>();
  const sqlExtraPoolTouches = new Map<string, readonly SqlExtraPoolTouch[]>();
  const sqlExtraResourceKeys = new Map<string, readonly string[]>();
  const dynamicBindingChecks = new Map<string, readonly DynamicTouchBindingCheck[]>();

  let pos = firstNl + 1;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl < 0 ? text.length : nl;
    const line = text.slice(pos, end).trim();
    pos = end + 1;
    if (!line) continue;
    const row = JSON.parse(line) as SerializedEdgeTouchBindingRow;
    assert.equal(
      row.v,
      TOUCH_BINDINGS_SCHEMA_VERSION,
      `legacy/unversioned touch binding row rejected in ${resolved} (expected row.v=${TOUCH_BINDINGS_SCHEMA_VERSION})`,
    );
    assert(typeof row.k === "string" && row.k.length > 0 && !seenEdgeKeys.has(row.k), "invalid or duplicate touch binding key");
    seenEdgeKeys.add(row.k);
    if (row.q === true) quarantinedEdgeKeys.add(row.k);
    if (Array.isArray(row.t) && row.t.length > 0) {
      const list: SqlExtraPoolTouch[] = row.t.map((entry) => {
        assert(isNonZeroAddress(entry.a), `invalid touch entry address in ${resolved}`);
        assert(Array.isArray(entry.o) && entry.o.length > 0, `invalid touch entry activity.on in ${resolved}`);
        return Object.freeze({
          poolAddress: entry.a.toLowerCase(),
          poolId: entry.p ?? null,
          ...(entry.n != null ? { poolNamespace: entry.n } : {}),
          activity: Object.freeze({
            on: Object.freeze([...entry.o]),
            assets: Object.freeze([...(entry.t ?? [])]),
          }),
        });
      });
      sqlExtraPoolTouches.set(row.k, Object.freeze(list));
    }
    if (Array.isArray(row.r) && row.r.length > 0) {
      sqlExtraResourceKeys.set(row.k, Object.freeze([...row.r]));
    }
    if (Array.isArray(row.bc) && row.bc.length > 0) {
      const checks: DynamicTouchBindingCheck[] = row.bc.map((c) => {
        assert(isNonZeroAddress(c.a), `invalid dynamic binding check address in ${resolved}`);
        assert(typeof c.d === "string" && /^0x[0-9a-f]{8,}$/i.test(c.d), `invalid dynamic binding check calldata in ${resolved}`);
        assert(typeof c.e === "string" && /^0x[0-9a-f]{64}$/i.test(c.e), `invalid dynamic binding check expectedWord in ${resolved}`);
        return Object.freeze({
          contract: c.a.toLowerCase(),
          calldata: c.d.toLowerCase(),
          expectedWord: c.e.toLowerCase(),
        });
      });
      dynamicBindingChecks.set(row.k, Object.freeze(checks));
    }
  }
  assert.equal(seenEdgeKeys.size, header.rowCount, `touch bindings row count mismatch (${seenEdgeKeys.size} !== ${header.rowCount})`);

  return Object.freeze({
    header: Object.freeze(header),
    sha256: actualSha256,
    seenEdgeKeys,
    quarantinedEdgeKeys,
    sqlExtraPoolTouches,
    sqlExtraResourceKeys,
    dynamicBindingChecks,
  });
}

/**
 * Unified offline Touch table production pipeline shared by BOTH Unified Acceptance
 * (`protocol-acceptance-test.ts`) and Ready 7200 companion table materialization
 * (`runtime/sql-ready-builder.ts`). Resolves declarative `oracleTouch` & `traceProbes`
 * offline facts, executes Parquet witness/log/leaf-write extraction, passes ALL evidence
 * through the single per-family scoped resolver, seals the v2 table, and verifies readback.
 */
export async function extractParquetTouchBindingsAndFacts(options: {
  readonly storeUri?: string;
  readonly manifest?: ParquetStoreManifest;
  readonly fromBlock?: number;
  readonly toBlock?: number;
  readonly edges: readonly SqlPriceEdge[];
  readonly sourceEdgesSha256: string;
  readonly anchorBlock?: number;
  readonly anchorBlockHash?: string;
  readonly edgesDir?: string;
  readonly touchBindingsDir: string;
  /** Optional directory for offline RPC probe caches (defaults to `touchBindingsDir`). */
  readonly cacheDir?: string;
  /** Optional RPC URL for declarative `oracleTouch` and `traceProbes` offline resolution. */
  readonly rpcUrl?: string;
  readonly fallbackWitnesses?: ReadonlyMap<string, { readonly txHash: string; readonly callPath: string; readonly innerSwapPath?: string | null }>;
  readonly definitions: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  readonly poolLogScopes: PoolLogScopes;
  /** Optional pre-resolved offline `oracleTouch` facts (reused directly when supplied). */
  readonly verifiedOracleTouchTargetsByEdge?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Optional custom `oracleTouch` resolver override for offline tests. */
  readonly resolveOracleTouchFacts?: typeof resolveVerifiedOfflineOracleTouchFacts;
  /** Optional pre-resolved declarative `traceProbes` external calls (reused directly when supplied). */
  readonly traceProbeCallsByEdge?: ReadonlyMap<string, readonly ExtractedExternalCall[]>;
  /** Optional custom `traceProbes` resolver override for offline tests. */
  readonly resolveTraceProbeCalls?: typeof resolveVerifiedOfflineTraceProbeCalls;
  /** Edges whose offline probe could not be verified (infrastructure failure): quarantined + Rule 4.2. */
  readonly familyUnverifiedEdgeKeys?: ReadonlySet<string>;
  readonly extraScopedSingletonAddresses?: Iterable<string>;
  readonly extraAssetScopedAddresses?: Iterable<string>;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
  readonly localCacheDir?: string | null;
  readonly log?: (msg: string) => void;
}): Promise<ParquetTouchBindingExtractionOutput> {
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  const manifest = options.manifest ?? (await readParquetStoreManifest(storeUri));
  const winFrom = options.fromBlock ?? manifest.window.fromBlock;
  const winTo = options.toBlock ?? manifest.window.toBlock;
  const colabSessions: ColabSessionReceipt[] = [];

  await fsp.mkdir(options.touchBindingsDir, { recursive: true });
  const subtreeCachePath = path.join(options.touchBindingsDir, "witness-subtrees-cache.ndjson.gz");
  const outBindingsPath = path.join(options.touchBindingsDir, "edge-touch-bindings.ndjson.gz");
  const effectiveCacheDir = options.cacheDir ?? options.touchBindingsDir;
  const effectiveAnchorBlock = options.anchorBlock ?? winTo;
  const effectiveAnchorHash =
    options.anchorBlockHash && /^0x[0-9a-f]{64}$/i.test(options.anchorBlockHash)
      ? options.anchorBlockHash.toLowerCase()
      : undefined;
  const effectiveRpcUrl = options.rpcUrl?.trim() ?? "";

  // 0a. Declarative `oracleTouch` offline resolution (single owner for Acceptance & Ready 7200).
  let resolvedOracleTouchTargetsByEdge = options.verifiedOracleTouchTargetsByEdge;
  if (resolvedOracleTouchTargetsByEdge === undefined) {
    let oracleEdgeCount = 0;
    for (const e of options.edges) {
      if (options.definitions.get(e.selector.toLowerCase())?.oracleTouch) oracleEdgeCount++;
    }
    if (oracleEdgeCount > 0) {
      if (!effectiveRpcUrl || !effectiveAnchorHash) {
        throw new Error(
          `Touch bindings production requires rpcUrl and anchorBlockHash (or verifiedOracleTouchTargetsByEdge) for ${oracleEdgeCount} oracle-touch edges`,
        );
      }
      const oracleFn = options.resolveOracleTouchFacts ?? resolveVerifiedOfflineOracleTouchFacts;
      resolvedOracleTouchTargetsByEdge = await oracleFn({
        rpcUrl: effectiveRpcUrl,
        anchorBlock: effectiveAnchorBlock,
        anchorBlockHash: effectiveAnchorHash,
        cacheDir: effectiveCacheDir,
        edges: options.edges,
        definitions: options.definitions,
      });
    }
  }

  // 0b. Declarative `touchedScopes.traceProbes` offline resolution (single owner for Acceptance & Ready 7200).
  let resolvedTraceProbeCallsByEdge: ReadonlyMap<string, readonly ExtractedExternalCall[]> =
    options.traceProbeCallsByEdge ?? new Map();
  const unverifiedProbeEdgeKeys = new Set<string>(options.familyUnverifiedEdgeKeys ?? []);
  if (options.traceProbeCallsByEdge === undefined) {
    let hasAnyTraceProbesDecl = false;
    for (const def of options.definitions.values()) {
      if ((def.touchedScopes?.traceProbes?.length ?? 0) > 0) {
        hasAnyTraceProbesDecl = true;
        break;
      }
    }
    if (hasAnyTraceProbesDecl) {
      const traceProbeFn = options.resolveTraceProbeCalls ?? resolveVerifiedOfflineTraceProbeCalls;
      const traceRes = await traceProbeFn({
        ...(effectiveRpcUrl ? { rpcUrl: effectiveRpcUrl } : {}),
        anchorBlock: effectiveAnchorBlock,
        anchorBlockHash: effectiveAnchorHash ?? "0x" + "0".repeat(64),
        cacheDir: effectiveCacheDir,
        edges: options.edges,
        definitions: options.definitions,
        log: options.log,
      });
      resolvedTraceProbeCallsByEdge = traceRes.tracedCallsByEdge;
      for (const ek of traceRes.unverifiedEdgeKeys) unverifiedProbeEdgeKeys.add(ek);
    }
  }

  const { scopedSingletonAddresses, assetScopedAddresses } = deriveKnownScopedVaultSets({
    definitions: options.definitions,
    poolLogScopes: options.poolLogScopes,
    edges: options.edges,
    extraScopedSingletonAddresses: options.extraScopedSingletonAddresses,
    extraAssetScopedAddresses: options.extraAssetScopedAddresses,
  });

  const { result: pipelineOut } = await withColabA100AutoSession(async () => {
  // 1. Resolve witness (txHash, rootPath) for all swap/protocol edges and fetch any uncached subtrees via shared scheduler.
  const coordsByEdgeKey = await resolveAllEdgeWitnessCoordinates({
    edges: options.edges,
    edgesDir: options.edgesDir,
    fallbackWitnesses: options.fallbackWitnesses,
  });

  const subtreeCache = await loadWitnessSubtreeCache(subtreeCachePath);
  const missingTargetLines = new Set<string>();

  for (const edge of options.edges) {
    const def = options.definitions.get(edge.selector.toLowerCase());
    if (def && (def.domain as string) === "credit") continue;
    const coord = coordsByEdgeKey.get(edge.candidateInstanceKey);
    if (!coord) continue;
    const rootPath = coord.innerSwapPath ?? coord.callPath;
    const cKey = subtreeCacheRecordKey(coord.txHash, rootPath, edge.poolAddress, edge.poolId);
    if (!subtreeCache.has(cKey)) {
      missingTargetLines.add(
        `${coord.txHash}\t${rootPath}\t${edge.poolAddress.toLowerCase()}\t${edge.tokenIn.toLowerCase()}\t${edge.tokenOut.toLowerCase()}\t${(edge.poolId ?? "").toLowerCase()}`,
      );
    }
  }

  if (missingTargetLines.size > 0) {
    const compact = [...missingTargetLines].sort().join("\n");
    const selectBodySql = `  tx_hash,
  block_number,
  from_address,
  traces,
  logs`;
    const sched = await runParquetSegmentSchedule<
      Record<string, unknown>,
      { batch: readonly string[]; localFrom: number; localTo: number; mode: string; duckdbSql?: string },
      { records: readonly ExtractedSubtreeRecord[] }
    >({
      storeUri,
      winFrom,
      winTo,
      manifest,
      workloadKey: "touch_bindings_witness",
      label: `parquet-touch-witness ${winFrom}..${winTo} (${missingTargetLines.size} targets)`,
      shardsPerBatch: 64,
      stageBatchLimit: 16,
      colabConfig: options.colabConfig,
      localCacheDir: options.localCacheDir,
      workerInit: { witnessTargetsCompact: compact },
      buildCloudTask: ({ localFrom, localTo, shardUris }) => ({
        mode: "touch_bindings_witness",
        duckdbSql:
          `${WITNESS_TX_TABLE_PLACEHOLDER}\n` +
          buildStreamingParquetSelectSql({
            shardUris,
            selectBodySql,
            whereSql: `block_number BETWEEN ${localFrom} AND ${localTo}\n  AND receipt_status = 1\n  AND tx_hash IN (SELECT tx_hash FROM _mev_witness_txs)`,
            threads: 4,
            filesPerStatement: 4,
            remoteSecretPlaceholder: true,
          }),
      }),
      buildLocalTask: ({ localFrom, localTo, shardUris }) => ({
        batch: shardUris,
        localFrom,
        localTo,
        mode: "touch_bindings_witness",
      }),
      prepareLocalTask: (t) => ({
        ...t,
        duckdbSql:
          `${WITNESS_TX_TABLE_PLACEHOLDER}\n` +
          buildStreamingParquetSelectSql({
            shardUris: t.batch,
            selectBodySql,
            whereSql: `block_number BETWEEN ${t.localFrom} AND ${t.localTo}\n  AND receipt_status = 1\n  AND tx_hash IN (SELECT tx_hash FROM _mev_witness_txs)`,
            filesPerStatement: 4,
          }),
      }),
      onBatchResult: (res) => {
        for (const rec of res.records ?? []) {
          subtreeCache.set(subtreeCacheRecordKey(rec.txHash, rec.rootPath, rec.poolAddr, rec.poolId), rec);
        }
      },
    });
    if (sched.colabSession) colabSessions.push(sched.colabSession);
    await saveWitnessSubtreeCacheAtomic(subtreeCachePath, subtreeCache);
  }

  // 2. Multi-tx recent-window scan for contracts exhibiting external calls + nonuniform V4 pools.
  const multiTxPools = new Set<string>();
  const multiTxSelectors = new Set<string>();

  for (const edge of options.edges) {
    const sel = edge.selector.toLowerCase();
    const def = options.definitions.get(sel);
    if (def && (def.domain as string) === "credit") continue;
    const coord = coordsByEdgeKey.get(edge.candidateInstanceKey);
    const rootPath = coord ? coord.innerSwapPath ?? coord.callPath : null;
    const rec = coord && rootPath !== null
      ? subtreeCache.get(subtreeCacheRecordKey(coord.txHash, rootPath, edge.poolAddress, edge.poolId))
      : undefined;
    if (rec && rec.externalCalls.length > 0) {
      const famScope = familyTouchedScopeForSelector(sel, options.definitions);
      multiTxPools.add(edge.poolAddress.toLowerCase());
      multiTxSelectors.add(famScope?.innerSubtreeMatch?.innerSelector ?? sel);
    }
  }

  const multiTxRecordsByPool = new Map<string, ExtractedSubtreeRecord[]>();
  if (multiTxPools.size > 0) {
    const latestFrom = Math.max(winFrom, winTo - 14_400);
    const sortedPools = [...multiTxPools].sort();
    const sortedSels = [...multiTxSelectors].sort();
    const extAddressesCompact = sortedPools.join("\n");
    const quotedSels = sortedSels.map((s) => `'${s}'`).join(",");
    const selectBodySql = `  tx_hash,
  block_number,
  from_address,
  traces,
  logs`;
    const buildMultiTxSql = (shardUris: readonly string[], localFrom: number, localTo: number, remote: boolean) =>
      `${EXT_ADDR_TABLE_PLACEHOLDER}\n` +
      buildStreamingParquetSelectSql({
        shardUris,
        selectBodySql,
        whereSql: `block_number BETWEEN ${localFrom} AND ${localTo}\n  AND receipt_status = 1\n  AND list_bool_or(list_transform(traces, lambda _sf: coalesce(_mev_ext_map.m[_sf.to_address] AND _sf.status = 1 AND _sf.trace_type = 'call' AND _sf.call_type = 'call' AND left(_sf.input, 10) IN (${quotedSels}), false)))`,
        threads: 4,
        filesPerStatement: 4,
        remoteSecretPlaceholder: remote,
      }).replaceAll("FROM read_parquet(", "FROM _mev_ext_map, read_parquet(");

    const sched = await runParquetSegmentSchedule<
      Record<string, unknown>,
      { batch: readonly string[]; localFrom: number; localTo: number; mode: string; duckdbSql?: string },
      { records: readonly ExtractedSubtreeRecord[] }
    >({
      storeUri,
      winFrom: latestFrom,
      winTo,
      manifest,
      workloadKey: "touch_bindings_multitx",
      label: `parquet-touch-multitx ${latestFrom}..${winTo} (${sortedPools.length} pools)`,
      shardsPerBatch: 64,
      stageBatchLimit: 16,
      colabConfig: options.colabConfig,
      localCacheDir: options.localCacheDir,
      workerInit: {
        extAddressesCompact,
        multiTxSelectors: sortedSels,
        maxSamplesPerKey: 4,
      },
      buildCloudTask: ({ localFrom, localTo, shardUris }) => ({
        mode: "touch_bindings_multitx",
        duckdbSql: buildMultiTxSql(shardUris, localFrom, localTo, true),
      }),
      buildLocalTask: ({ localFrom, localTo, shardUris }) => ({
        batch: shardUris,
        localFrom,
        localTo,
        mode: "touch_bindings_multitx",
      }),
      prepareLocalTask: (t) => ({
        ...t,
        duckdbSql: buildMultiTxSql(t.batch, t.localFrom, t.localTo, false),
      }),
      onBatchResult: (res) => {
        for (const rec of res.records ?? []) {
          const list = multiTxRecordsByPool.get(rec.poolAddr) ?? [];
          list.push(rec);
          multiTxRecordsByPool.set(rec.poolAddr, list);
        }
      },
    });
    if (sched.colabSession) colabSessions.push(sched.colabSession);
  }

  // 3. Collect distinct external target addresses + registered Singleton Vault addresses for logs-only Parquet census.
  const externalTargets = new Set<string>();
  const staticOnlyCandidates = new Set<string>();
  const callTargetsSeen = new Set<string>();
  const provenStaticSelectorsByTarget = new Map<string, Set<string>>();
  const recordExternalCalls = (rec: ExtractedSubtreeRecord | undefined) => {
    if (!rec) return;
    for (const c of rec.externalCalls) {
      if (!isNonZeroAddress(c.target) || c.target === WETH_LOWER || c.target === PERMIT2_LOWER) continue;
      externalTargets.add(c.target);
      if (c.kind === "call") {
        callTargetsSeen.add(c.target);
      } else {
        staticOnlyCandidates.add(c.target);
        if (typeof c.sel === "string" && c.sel.length === 10 && c.sel.startsWith("0x")) {
          let s = provenStaticSelectorsByTarget.get(c.target);
          if (!s) {
            s = new Set<string>();
            provenStaticSelectorsByTarget.set(c.target, s);
          }
          s.add(c.sel.toLowerCase());
        }
      }
    }
  };
  for (const rec of subtreeCache.values()) recordExternalCalls(rec);
  for (const list of multiTxRecordsByPool.values()) {
    for (const rec of list) recordExternalCalls(rec);
  }
  for (const calls of resolvedTraceProbeCallsByEdge.values()) {
    for (const c of calls) {
      if (!isNonZeroAddress(c.target) || isEvmPrecompileAddress(c.target) || c.target === WETH_LOWER || c.target === PERMIT2_LOWER) {
        continue;
      }
      externalTargets.add(c.target);
      if (c.kind === "call") {
        callTargetsSeen.add(c.target);
      } else {
        staticOnlyCandidates.add(c.target);
        if (typeof c.sel === "string" && c.sel.length === 10 && c.sel.startsWith("0x")) {
          let s = provenStaticSelectorsByTarget.get(c.target);
          if (!s) {
            s = new Set<string>();
            provenStaticSelectorsByTarget.set(c.target, s);
          }
          s.add(c.sel.toLowerCase());
        }
      }
    }
  }
  // Also include `poolId: null` primary `poolAddress`es that settle >12 tokens in SQL edges so Rule 4.5 has exact token counts.
  const tokensByPrimaryNoIdPool = new Map<string, Set<string>>();
  for (const e of options.edges) {
    if (e.poolId === null) {
      const pa = e.poolAddress.toLowerCase();
      let set = tokensByPrimaryNoIdPool.get(pa);
      if (!set) {
        set = new Set<string>();
        tokensByPrimaryNoIdPool.set(pa, set);
      }
      set.add(e.tokenIn.toLowerCase());
      set.add(e.tokenOut.toLowerCase());
    }
  }
  for (const [pa, set] of tokensByPrimaryNoIdPool.entries()) {
    if (set.size > 12) externalTargets.add(pa);
  }

  // 3a. 58-day All-Topic0 census across all declared Singleton Vaults (`logs` column ONLY, 100% segment-stage cached).
  const singletonScanSet = new Set<string>([
    ...scopedSingletonAddresses,
    ...productionLogScopeRegistry().knownScopedSingletons,
  ]);
  const singletonAddresses = [...singletonScanSet].sort();
  const singletonTopicMap = new Map<string, SingletonTopicSampleFact>();
  if (singletonAddresses.length > 0) {
    const quotedVaults = singletonAddresses.map((a) => `'${a}'`).join(",");
    const buildVaultTopicsSql = (shardUris: readonly string[], localFrom: number, localTo: number, remote: boolean) => {
      const base = buildStreamingParquetSelectSql({
        shardUris,
        selectBodySql: `  unnest(list_filter(logs, lambda _l: _l.log_address IN (${quotedVaults}))) AS l`,
        whereSql: `block_number BETWEEN ${localFrom} AND ${localTo}\n  AND receipt_status = 1\n  AND list_bool_or(list_transform(logs, lambda _x: coalesce(_x.log_address IN (${quotedVaults}), false)))`,
        threads: 4,
        filesPerStatement: 16,
        remoteSecretPlaceholder: remote,
      });
      const selIdx = base.indexOf("SELECT\n");
      const pre = base.slice(0, selIdx);
      const unionBody = base
        .slice(selIdx)
        .trim()
        .replace(/;+\s*$/, "")
        .split(/;\s*\n(?=SELECT\n)/)
        .join("\nUNION ALL\n");
      return `${pre}SELECT
  l.log_address AS address,
  coalesce(l.topics[1], 'anon:' || length(coalesce(l.data, ''))::VARCHAR) AS topic0,
  count(*)::BIGINT AS cnt,
  any_value(l.topics) AS sample_topics,
  left(coalesce(any_value(l.data), '0x'), 2050) AS sample_data
FROM (
${unionBody}
)
GROUP BY 1, 2;\n`;
    };

    const sched = await runParquetSegmentSchedule<
      Record<string, unknown>,
      { batch: readonly string[]; localFrom: number; localTo: number; mode: string; duckdbSql?: string },
      { rows: ReadonlyArray<Record<string, any>> }
    >({
      storeUri,
      winFrom,
      winTo,
      manifest,
      workloadKey: "singleton_topics",
      label: `parquet-singleton-topics ${winFrom}..${winTo}`,
      shardsPerBatch: 64,
      stageBatchLimit: 16,
      colabConfig: options.colabConfig,
      localCacheDir: options.localCacheDir,
      workerInit: { vaultCount: singletonAddresses.length },
      buildCloudTask: ({ localFrom, localTo, shardUris }) => ({
        mode: "sql_rows",
        duckdbSql: buildVaultTopicsSql(shardUris, localFrom, localTo, true),
      }),
      buildLocalTask: ({ localFrom, localTo, shardUris }) => ({
        batch: shardUris,
        localFrom,
        localTo,
        mode: "sql_rows",
      }),
      prepareLocalTask: (t) => ({
        ...t,
        duckdbSql: buildVaultTopicsSql(t.batch, t.localFrom, t.localTo, false),
      }),
      onBatchResult: (res) => {
        for (const r of res.rows ?? []) {
          const address = String(r.address ?? "").toLowerCase();
          const topic0 = String(r.topic0 ?? "").toLowerCase();
          const cnt = Number(r.cnt ?? 0);
          const key = `${address}|${topic0}`;
          const prev = singletonTopicMap.get(key);
          if (prev) {
            singletonTopicMap.set(key, { ...prev, count: prev.count + cnt });
          } else {
            const topics = Array.isArray(r.sample_topics)
              ? r.sample_topics.map((x: unknown) => String(x).toLowerCase())
              : [];
            singletonTopicMap.set(key, {
              address,
              topic0,
              count: cnt,
              sampleLog: {
                address,
                topics,
                data: String(r.sample_data ?? "0x").toLowerCase(),
              },
            });
          }
        }
      },
    });
    if (sched.colabSession) colabSessions.push(sched.colabSession);
  }

  const {
    externalContractFacts,
    leafWriteFacts,
  } = await runExternalDependencyLogsAndLeafWrites({
    storeUri,
    manifest,
    winFrom,
    winTo,
    externalTargets,
    callTargetsSeen,
    staticOnlyCandidates,
    provenStaticSelectorsByTarget,
    logsWorkloadKey: "external_contract_logs",
    leafWritesWorkloadKey: "touch_bindings_leaf_writes_v3",
    colabConfig: options.colabConfig,
    localCacheDir: options.localCacheDir,
    colabSessions,
  });

  return {
    coordsByEdgeKey,
    subtreeCache,
    multiTxRecordsByPool,
    externalContractFacts,
    leafWriteFacts,
    singletonTopicFacts: [...singletonTopicMap.values()],
  };
  });

  const {
    coordsByEdgeKey,
    subtreeCache,
    multiTxRecordsByPool,
    externalContractFacts,
    leafWriteFacts,
    singletonTopicFacts,
  } = pipelineOut;

  // 4. Resolve per-edge TouchBindings + CALL-only stateResourceKeys + Ground-Truth facts for Rule 4.
  const touchesByEdgeKey = new Map<string, readonly SqlExtraPoolTouch[]>();
  const resourceKeysByEdgeKey = new Map<string, readonly string[]>();
  const bindingChecksByEdgeKey = new Map<string, readonly DynamicTouchBindingCheck[]>();
  const quarantinedEdgeKeys = new Set<string>();
  const edgeFacts = new Map<string, EdgeGroundTruthRefreshFact>();

  // Pre-index inner-subtree multi-tx records declared via `touched.json` `innerSubtreeMatch` (O(N) keccak256).
  const innerSlicesByInnerSel = new Map<
    string,
    { readonly byteOffset: number; readonly byteLength: number }
  >();
  for (const edge of options.edges) {
    const fam = familyTouchedScopeForSelector(edge.selector, options.definitions);
    const im = fam?.innerSubtreeMatch;
    if (im?.poolIdKeccakInputSlice && !innerSlicesByInnerSel.has(im.innerSelector)) {
      innerSlicesByInnerSel.set(im.innerSelector, im.poolIdKeccakInputSlice);
    }
  }
  const multiTxInnerByPoolAndId = new Map<string, ExtractedSubtreeRecord[]>();
  const multiTxRegularByPool = new Map<string, ExtractedSubtreeRecord[]>();
  for (const [poolLower, list] of multiTxRecordsByPool.entries()) {
    const regular: ExtractedSubtreeRecord[] = [];
    for (const r of list) {
      const slice = innerSlicesByInnerSel.get(r.rootSelector);
      if (slice) {
        const computedPid = computeInnerSubtreePoolId(r.rootInputHead, slice);
        if (computedPid) {
          const k = `${r.rootSelector}|${poolLower}|${computedPid}`;
          const arr = multiTxInnerByPoolAndId.get(k) ?? [];
          arr.push(r);
          multiTxInnerByPoolAndId.set(k, arr);
        }
      } else {
        regular.push(r);
      }
    }
    if (regular.length > 0) multiTxRegularByPool.set(poolLower, regular);
  }

  const nonTruncatedLogsByPoolKey = new Map<string, readonly WitnessLogSample[]>();
  for (const r of subtreeCache.values()) {
    if (r.subtreeLogs.length > 0 && r.subtreeLogs.length < 512) {
      const pk = `${r.poolAddr.toLowerCase()}|${(r.poolId ?? "").toLowerCase()}`;
      if (!nonTruncatedLogsByPoolKey.has(pk) && r.subtreeLogs.some((l) => l.address === r.poolAddr.toLowerCase())) {
        nonTruncatedLogsByPoolKey.set(pk, r.subtreeLogs);
      }
    }
  }

  const singletonTopicsByAddr = new Map<string, SingletonTopicSampleFact[]>();
  for (const tf of singletonTopicFacts) {
    const arr = singletonTopicsByAddr.get(tf.address) ?? [];
    arr.push(tf);
    singletonTopicsByAddr.set(tf.address, arr);
  }

  for (const edge of options.edges) {
    const sel = edge.selector.toLowerCase();
    const def = options.definitions.get(sel);
    if (def && (def.domain as string) === "credit") {
      continue;
    }
    const familyScope = familyTouchedScopeForSelector(sel, options.definitions);
    const coord = coordsByEdgeKey.get(edge.candidateInstanceKey);
    const rootPath = coord ? coord.innerSwapPath ?? coord.callPath : null;
    const primaryRec =
      coord && rootPath !== null
        ? subtreeCache.get(subtreeCacheRecordKey(coord.txHash, rootPath, edge.poolAddress, edge.poolId))
        : undefined;
    const poolLower = edge.poolAddress.toLowerCase();
    const innerMatch = familyScope?.innerSubtreeMatch;
    const recentPoolRecs =
      innerMatch?.poolIdKeccakInputSlice
        ? edge.poolId
          ? (multiTxInnerByPoolAndId.get(`${innerMatch.innerSelector}|${poolLower}|${edge.poolId.toLowerCase()}`) ?? [])
          : []
        : (multiTxRegularByPool.get(poolLower) ?? []).filter((r) => subtreeMatchesMultiTxEdge(edge, r, familyScope));
    const activeSubtrees: ExtractedSubtreeRecord[] = [
      ...(primaryRec ? [primaryRec] : []),
      ...recentPoolRecs,
    ];

    const resolved = resolveEdgeGroundTruthFromSubtrees({
      edge,
      subtrees: activeSubtrees,
      probeExternalCalls: resolvedTraceProbeCallsByEdge.get(edge.candidateInstanceKey),
      siblingPoolLogs: nonTruncatedLogsByPoolKey.get(`${poolLower}|${(edge.poolId ?? "").toLowerCase()}`),
      externalContractFacts,
      leafWriteFacts,
      poolLogScopes: options.poolLogScopes,
      scopedSingletonAddresses,
      assetScopedAddresses,
      verifiedOracleTouchTargets: resolvedOracleTouchTargetsByEdge?.get(edge.candidateInstanceKey),
      singletonTopicsByAddr,
      familyScope,
    });
    if (resolved.touches.length > 0) {
      touchesByEdgeKey.set(edge.candidateInstanceKey, resolved.touches);
    }
    if (resolved.resourceKeys.length > 0) {
      resourceKeysByEdgeKey.set(edge.candidateInstanceKey, resolved.resourceKeys);
    }
    if (resolved.bindingChecks.length > 0) {
      bindingChecksByEdgeKey.set(edge.candidateInstanceKey, resolved.bindingChecks);
    }
    const familyUnverified = unverifiedProbeEdgeKeys.has(edge.candidateInstanceKey);
    const edgeFact: EdgeGroundTruthRefreshFact = familyUnverified
      ? Object.freeze({ ...resolved.fact, familyResolverUnverified: true as const })
      : resolved.fact;
    if (
      edgeFact.silentExternalTargets.length > 0 ||
      edgeFact.unresolvedSingletonTargets.length > 0 ||
      (edgeFact.undeclaredSharedScopeTargets?.length ?? 0) > 0 ||
      edgeFact.familyResolverUnverified === true
    ) {
      quarantinedEdgeKeys.add(edge.candidateInstanceKey);
    }
    edgeFacts.set(edge.candidateInstanceKey, edgeFact);
  }

  const { sha256, header } = writeTouchBindingsTableAtomic({
    filePath: outBindingsPath,
    sourceEdgesSha256: options.sourceEdgesSha256,
    fromBlock: winFrom,
    toBlock: winTo,
    chainId: 1,
    ...(options.anchorBlockHash ? { anchorBlockHash: options.anchorBlockHash.toLowerCase() } : {}),
    edges: options.edges,
    touchesByEdgeKey,
    resourceKeysByEdgeKey,
    ...(bindingChecksByEdgeKey.size > 0 ? { bindingChecksByEdgeKey } : {}),
    quarantinedEdgeKeys,
    ...(unverifiedProbeEdgeKeys.size > 0 ? { probeOutageEdgeCount: unverifiedProbeEdgeKeys.size } : {}),
  });

  const loaded = loadVerifiedTouchBindingsTableSync(outBindingsPath, sha256, {
    enforceSourceEdgesSha256: options.sourceEdgesSha256,
    enforceChainId: 1,
    ...(options.anchorBlockHash ? { enforceAnchorBlockHash: options.anchorBlockHash.toLowerCase(), requireAnchorBlockHash: true } : {}),
  });

  return {
    filePath: outBindingsPath,
    sha256,
    header,
    loaded,
    edgeFacts,
    externalContractFacts,
    leafWriteFacts,
    singletonTopicFacts,
    colabSessions,
  };
}

async function runExternalDependencyLogsAndLeafWrites(input: {
  readonly storeUri: string;
  readonly manifest: ParquetStoreManifest;
  readonly winFrom: number;
  readonly winTo: number;
  readonly externalTargets: ReadonlySet<string>;
  readonly callTargetsSeen: ReadonlySet<string>;
  readonly staticOnlyCandidates: ReadonlySet<string>;
  readonly provenStaticSelectorsByTarget: ReadonlyMap<string, ReadonlySet<string>>;
  readonly logsWorkloadKey: string;
  readonly leafWritesWorkloadKey: string;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
  readonly localCacheDir?: string | null;
  readonly colabSessions: ColabSessionReceipt[];
}): Promise<{
  readonly externalContractFacts: Map<string, ExternalContractLogFact>;
  readonly leafWriteFacts: Map<string, ZeroLogLeafWriteFact>;
}> {
  const { storeUri, manifest, winFrom, winTo } = input;
  const externalContractFacts = new Map<string, ExternalContractLogFact>();
  const sortedExt = [...input.externalTargets].sort();
  if (sortedExt.length > 0) {
    const extAddressesCompact = sortedExt.join("\n");
    const nonErc20Topics = `'${ERC20_TRANSFER_TOPIC0}','${ERC20_APPROVAL_TOPIC0}','${WETH_DEPOSIT_TOPIC0}','${WETH_WITHDRAWAL_TOPIC0}'`;
    const aggScopeReg = productionLogScopeRegistry();
    const wakeExcludedSet = new Set<string>([
      ERC20_TRANSFER_TOPIC0,
      ERC20_APPROVAL_TOPIC0,
      WETH_DEPOSIT_TOPIC0,
      WETH_WITHDRAWAL_TOPIC0,
    ]);
    for (const t of aggScopeReg.rateConservingVaultTopics) wakeExcludedSet.add(t.toLowerCase());
    for (const t of aggScopeReg.p2pShareTransferTopics) wakeExcludedSet.add(t.toLowerCase());
    const wakeExcludedTopics = [...wakeExcludedSet].sort().map((t) => `'${t}'`).join(",");

    const buildExtLogsSql = (shardUris: readonly string[], localFrom: number, localTo: number, remote: boolean) => {
      const base = buildStreamingParquetSelectSql({
        shardUris,
        selectBodySql: `  tx_hash,\n  block_number,\n  unnest(logs) AS l`,
        whereSql: `block_number BETWEEN ${localFrom} AND ${localTo}\n  AND receipt_status = 1\n  AND len(logs) > 0`,
        threads: 4,
        filesPerStatement: 16,
        remoteSecretPlaceholder: remote,
      });
      const selIdx = base.indexOf("SELECT\n");
      const pre = base.slice(0, selIdx);
      const unionBody = base
        .slice(selIdx)
        .trim()
        .replace(/;+\s*$/, "")
        .split(/;\s*\n(?=SELECT\n)/)
        .join("\nUNION ALL\n");
      return `${EXT_ADDR_TABLE_PLACEHOLDER}\n${pre}WITH u AS (
${unionBody}
),
raw_l AS (
  SELECT tx_hash, block_number, l FROM u
  WHERE l.log_address IN (SELECT addr FROM _mev_ext_addrs)
     OR (coalesce(l.topics[1], '') = '${ERC20_TRANSFER_TOPIC0}'
         AND (coalesce(l.topics[2], '') IN (SELECT padded FROM _mev_ext_addrs)
              OR coalesce(l.topics[3], '') IN (SELECT padded FROM _mev_ext_addrs)))
),
emit_agg AS (
  SELECT
    l.log_address AS address,
    count(*)::BIGINT AS log_cnt,
    count(*) FILTER (WHERE coalesce(l.topics[1], '') NOT IN (${nonErc20Topics}))::BIGINT AS non_erc20_cnt,
    count(*) FILTER (WHERE coalesce(l.topics[1], '') NOT IN (${wakeExcludedTopics}))::BIGINT AS wake_cnt,
    any_value(l.topics) FILTER (WHERE coalesce(l.topics[1], '') NOT IN (${nonErc20Topics})) AS biz_topics,
    left(coalesce(any_value(l.data) FILTER (WHERE coalesce(l.topics[1], '') NOT IN (${nonErc20Topics})), '0x'), 2050) AS biz_data,
    any_value(l.topics) AS any_topics,
    left(coalesce(any_value(l.data), '0x'), 2050) AS any_data
  FROM raw_l
  WHERE l.log_address IN (SELECT addr FROM _mev_ext_addrs)
  GROUP BY 1
),
tx_per_addr AS (
  SELECT
    l.log_address AS address,
    tx_hash,
    max(block_number) AS max_blk,
    max(CASE WHEN coalesce(l.topics[1], '') NOT IN (${nonErc20Topics}) THEN 1 ELSE 0 END) AS has_biz,
    max(CASE WHEN coalesce(l.topics[1], '') NOT IN (${wakeExcludedTopics}) THEN 1 ELSE 0 END) AS has_wake
  FROM raw_l
  WHERE l.log_address IN (SELECT addr FROM _mev_ext_addrs)
  GROUP BY 1, 2
),
tx_agg AS (
  SELECT
    address,
    list(tx_hash ORDER BY has_wake DESC, has_biz DESC, max_blk DESC)[1:8] AS sample_tx_hashes,
    list(tx_hash ORDER BY max_blk DESC) FILTER (WHERE has_wake = 1)[1:12] AS sample_wake_tx_hashes
  FROM tx_per_addr
  GROUP BY 1
),
tok_pairs AS (
  SELECT DISTINCT '0x' || right(l.topics[2], 40) AS address, l.log_address AS tok
  FROM raw_l
  WHERE coalesce(l.topics[1], '') = '${ERC20_TRANSFER_TOPIC0}' AND coalesce(l.topics[2], '') IN (SELECT padded FROM _mev_ext_addrs)
  UNION
  SELECT DISTINCT '0x' || right(l.topics[3], 40) AS address, l.log_address AS tok
  FROM raw_l
  WHERE coalesce(l.topics[1], '') = '${ERC20_TRANSFER_TOPIC0}' AND coalesce(l.topics[3], '') IN (SELECT padded FROM _mev_ext_addrs)
),
tok_agg AS (
  SELECT address, list(DISTINCT tok) AS tokens
  FROM tok_pairs
  GROUP BY 1
)
SELECT
  coalesce(e.address, t.address) AS address,
  coalesce(e.log_cnt, 0) AS log_cnt,
  coalesce(e.non_erc20_cnt, 0) AS non_erc20_cnt,
  coalesce(e.wake_cnt, 0) AS wake_cnt,
  coalesce(e.biz_topics, e.any_topics) AS sample_topics,
  IF(e.biz_topics IS NOT NULL, e.biz_data, e.any_data) AS sample_data,
  coalesce(t.tokens, []::VARCHAR[]) AS settled_tokens,
  coalesce(tx.sample_tx_hashes, []::VARCHAR[]) AS sample_tx_hashes,
  coalesce(tx.sample_wake_tx_hashes, []::VARCHAR[]) AS sample_wake_tx_hashes
FROM emit_agg e
FULL OUTER JOIN tok_agg t USING (address)
LEFT JOIN tx_agg tx ON tx.address = coalesce(e.address, t.address);\n`;
    };

    const extTokensAcc = new Map<string, Set<string>>();
    const extSampleTxsAcc = new Map<string, string[]>();
    const extWakeSampleTxsAcc = new Map<string, string[]>();
    const foldExtRow = (r: Record<string, any>) => {
      const address = String(r.address ?? "").toLowerCase();
      if (!isNonZeroAddress(address)) return;
      const logCnt = Number(r.log_cnt ?? 0);
      const nonErc20Cnt = Number(r.non_erc20_cnt ?? 0);
      const hasWakeCnt = r.wake_cnt !== undefined && r.wake_cnt !== null;
      const wakeCnt = hasWakeCnt ? Number(r.wake_cnt) : 0;
      let tokSet = extTokensAcc.get(address);
      if (!tokSet) {
        tokSet = new Set<string>();
        extTokensAcc.set(address, tokSet);
      }
      if (Array.isArray(r.settled_tokens)) {
        for (const t of r.settled_tokens) {
          if (typeof t === "string" && t.length === 42 && tokSet.size < 256) tokSet.add(t.toLowerCase());
        }
      }
      let txList = extSampleTxsAcc.get(address);
      if (!txList) {
        txList = [];
        extSampleTxsAcc.set(address, txList);
      }
      if (Array.isArray(r.sample_tx_hashes)) {
        for (const h of r.sample_tx_hashes) {
          if (typeof h === "string" && /^0x[0-9a-f]{64}$/i.test(h)) {
            const hl = h.toLowerCase();
            if (!txList.includes(hl) && txList.length < 16) txList.push(hl);
          }
        }
      }
      let wakeTxList = extWakeSampleTxsAcc.get(address);
      if (!wakeTxList) {
        wakeTxList = [];
        extWakeSampleTxsAcc.set(address, wakeTxList);
      }
      if (Array.isArray(r.sample_wake_tx_hashes)) {
        for (const h of r.sample_wake_tx_hashes) {
          if (typeof h === "string" && /^0x[0-9a-f]{64}$/i.test(h)) {
            const hl = h.toLowerCase();
            if (!wakeTxList.includes(hl) && wakeTxList.length < 24) wakeTxList.push(hl);
          }
        }
      }
      const prev = externalContractFacts.get(address);
      const sampleTopics = Array.isArray(r.sample_topics)
        ? r.sample_topics.map((x: unknown) => String(x).toLowerCase())
        : null;
      const newSample: WitnessLogSample | null =
        sampleTopics && logCnt > 0
          ? { address, topics: sampleTopics, data: String(r.sample_data ?? "0x").toLowerCase() }
          : null;
      const chosenSample =
        prev?.sampleLog && (prev.nonErc20LogCount > 0 || nonErc20Cnt === 0)
          ? prev.sampleLog
          : newSample ?? prev?.sampleLog ?? null;
      const mergedWakeCnt =
        hasWakeCnt || prev?.wakeLogCount !== undefined ? (prev?.wakeLogCount ?? 0) + wakeCnt : undefined;
      externalContractFacts.set(address, {
        address,
        logCount: (prev?.logCount ?? 0) + logCnt,
        nonErc20LogCount: (prev?.nonErc20LogCount ?? 0) + nonErc20Cnt,
        ...(mergedWakeCnt !== undefined ? { wakeLogCount: mergedWakeCnt } : {}),
        distinctTransferTokens: tokSet.size,
        sampleLog: chosenSample,
        ...(txList.length > 0 ? { sampleTxHashes: [...txList] } : {}),
        ...(wakeTxList.length > 0 ? { sampleWakeTxHashes: [...wakeTxList] } : {}),
      });
    };

    const sched = await runParquetSegmentSchedule<
      Record<string, unknown>,
      { batch: readonly string[]; localFrom: number; localTo: number; mode: string; duckdbSql?: string },
      { rows: ReadonlyArray<Record<string, any>> }
    >({
      storeUri,
      winFrom,
      winTo,
      manifest,
      workloadKey: input.logsWorkloadKey,
      label: `parquet-ext-contract-logs ${winFrom}..${winTo} (${sortedExt.length} addrs)`,
      shardsPerBatch: 64,
      stageBatchLimit: 16,
      colabConfig: input.colabConfig,
      localCacheDir: input.localCacheDir,
      workerInit: { extAddressesCompact },
      buildCloudTask: ({ localFrom, localTo, shardUris }) => ({
        mode: "sql_rows",
        duckdbSql: buildExtLogsSql(shardUris, localFrom, localTo, true),
      }),
      buildLocalTask: ({ localFrom, localTo, shardUris }) => ({
        batch: shardUris,
        localFrom,
        localTo,
        mode: "sql_rows",
      }),
      prepareLocalTask: (t) => ({
        ...t,
        duckdbSql: buildExtLogsSql(t.batch, t.localFrom, t.localTo, false),
      }),
      onBatchResult: (res) => {
        for (const r of res.rows ?? []) foldExtRow(r);
      },
    });
    if (sched.colabSession) input.colabSessions.push(sched.colabSession);
    for (const addr of sortedExt) {
      if (!externalContractFacts.has(addr)) {
        externalContractFacts.set(addr, {
          address: addr,
          logCount: 0,
          nonErc20LogCount: 0,
          wakeLogCount: 0,
          distinctTransferTokens: 0,
          sampleLog: null,
        });
      }
    }
  }

  const zeroLogStaticTargets = [...input.staticOnlyCandidates]
    .filter((addr) => !input.callTargetsSeen.has(addr) && (externalContractFacts.get(addr)?.logCount ?? 0) === 0)
    .sort();
  const leafWriteFacts = new Map<string, ZeroLogLeafWriteFact>();
  if (zeroLogStaticTargets.length > 0) {
    const extAddressesCompact = zeroLogStaticTargets.join("\n");
    const provenStaticLines: string[] = [];
    for (const addr of zeroLogStaticTargets) {
      const sels = input.provenStaticSelectorsByTarget.get(addr);
      if (sels && sels.size > 0) {
        provenStaticLines.push(`${addr}:${[...sels].sort().join(",")}`);
      }
    }
    const provenStaticSelectorsCompact = provenStaticLines.join("\n");
    const selectBodySql = `  to_address,
  traces,
  logs`;
    const buildLeafWriteSql = (shardUris: readonly string[], localFrom: number, localTo: number, remote: boolean) =>
      `${EXT_ADDR_TABLE_PLACEHOLDER}\n` +
      buildStreamingParquetSelectSql({
        shardUris,
        selectBodySql,
        whereSql: `block_number BETWEEN ${localFrom} AND ${localTo}\n  AND receipt_status = 1\n  AND list_bool_or(list_transform(traces, lambda _sf: coalesce(_mev_ext_map.m[_sf.to_address] AND _sf.status = 1 AND _sf.trace_type = 'call' AND _sf.call_type = 'call' AND _sf.subtraces = 0 AND length(_sf.input) >= 10, false)))`,
        threads: 4,
        filesPerStatement: 4,
        remoteSecretPlaceholder: remote,
      }).replaceAll("FROM read_parquet(", "FROM _mev_ext_map, read_parquet(");

    const sched = await runParquetSegmentSchedule<
      Record<string, unknown>,
      { batch: readonly string[]; localFrom: number; localTo: number; mode: string; duckdbSql?: string },
      { leafWrites: readonly ZeroLogLeafWriteFact[] }
    >({
      storeUri,
      winFrom,
      winTo,
      manifest,
      workloadKey: input.leafWritesWorkloadKey,
      label: `parquet-zero-log-leaf-writes ${winFrom}..${winTo} (${zeroLogStaticTargets.length} addrs)`,
      shardsPerBatch: 64,
      stageBatchLimit: 16,
      colabConfig: input.colabConfig,
      localCacheDir: input.localCacheDir,
      workerInit: { extAddressesCompact, provenStaticSelectorsCompact },
      buildCloudTask: ({ localFrom, localTo, shardUris }) => ({
        mode: "touch_bindings_leaf_writes",
        duckdbSql: buildLeafWriteSql(shardUris, localFrom, localTo, true),
      }),
      buildLocalTask: ({ localFrom, localTo, shardUris }) => ({
        batch: shardUris,
        localFrom,
        localTo,
        mode: "touch_bindings_leaf_writes",
      }),
      prepareLocalTask: (t) => ({
        ...t,
        duckdbSql: buildLeafWriteSql(t.batch, t.localFrom, t.localTo, false),
      }),
      onBatchResult: (res) => {
        for (const item of res.leafWrites ?? []) {
          const prev = leafWriteFacts.get(item.target);
          if (!prev) {
            leafWriteFacts.set(item.target, item);
          } else {
            leafWriteFacts.set(item.target, {
              target: item.target,
              writeCount: prev.writeCount + item.writeCount,
              coEmittingLogAddrs: [...new Set([...prev.coEmittingLogAddrs, ...item.coEmittingLogAddrs])].sort(),
              coEmittingSampleLogs: {
                ...(prev.coEmittingSampleLogs ?? {}),
                ...(item.coEmittingSampleLogs ?? {}),
              },
              zeroLogWriteCount: (prev.zeroLogWriteCount ?? 0) + (item.zeroLogWriteCount ?? 0),
              zeroLogTopLevelTargets: [
                ...new Set([...(prev.zeroLogTopLevelTargets ?? []), ...(item.zeroLogTopLevelTargets ?? [])]),
              ]
                .sort()
                .slice(0, 32),
              missingTopLevelZeroLogWrites:
                (prev.missingTopLevelZeroLogWrites ?? 0) + (item.missingTopLevelZeroLogWrites ?? 0),
            });
          }
        }
      },
    });
    if (sched.colabSession) input.colabSessions.push(sched.colabSession);
    for (const addr of zeroLogStaticTargets) {
      if (!leafWriteFacts.has(addr)) {
        leafWriteFacts.set(addr, {
          target: addr,
          writeCount: 0,
          coEmittingLogAddrs: [],
          zeroLogWriteCount: 0,
        });
      }
    }
  }

  return { externalContractFacts, leafWriteFacts };
}

/**
 * Shared Parquet dependency facts lookup for any target addresses not covered by the Swap/Protocol pass
 * (e.g. Claim `surplusFlow` external `STATICCALL` dependencies or cold Ready companion builds).
 */
export async function queryParquetExternalDependencyFacts(input: {
  readonly parquetStoreUri?: string;
  readonly manifest?: ParquetStoreManifest;
  readonly addresses: readonly string[];
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
  readonly localCacheDir?: string | null;
}): Promise<{
  readonly externalContractFacts: ReadonlyMap<string, ExternalContractLogFact>;
  readonly leafWriteFacts: ReadonlyMap<string, ZeroLogLeafWriteFact>;
}> {
  const uniqueAddrs = [...new Set(input.addresses.map((a) => a.toLowerCase()).filter(isNonZeroAddress))].sort();
  if (uniqueAddrs.length === 0) {
    return {
      externalContractFacts: new Map(),
      leafWriteFacts: new Map(),
    };
  }
  const storeUri = input.parquetStoreUri ?? DEFAULT_PARQUET_STORE_URI;
  const manifest = input.manifest ?? (await readParquetStoreManifest(storeUri));
  const rawFrom = input.fromBlock < input.toBlock ? input.fromBlock : manifest.window.fromBlock;
  const rawTo = input.fromBlock < input.toBlock ? input.toBlock : manifest.window.toBlock;
  const winFrom = Math.max(manifest.window.fromBlock, rawFrom);
  const winTo = Math.min(manifest.window.toBlock, rawTo);
  if (winTo < winFrom) {
    throw new Error(
      `Parquet external dependency query window ${rawFrom}..${rawTo} does not overlap manifest window ${manifest.window.fromBlock}..${manifest.window.toBlock}`,
    );
  }
  const addrHash = sha256Hex(uniqueAddrs.join(",")).slice(0, 16);
  const targetSet = new Set(uniqueAddrs);
  const colabSessions: ColabSessionReceipt[] = [];
  const { result } = await withColabA100AutoSession(async () => {
    const out = await runExternalDependencyLogsAndLeafWrites({
      storeUri,
      manifest,
      winFrom,
      winTo,
      externalTargets: targetSet,
      callTargetsSeen: new Set<string>(),
      staticOnlyCandidates: targetSet,
      provenStaticSelectorsByTarget: new Map(),
      logsWorkloadKey: `claim_ext_logs_${addrHash}`,
      leafWritesWorkloadKey: `claim_leaf_writes_${addrHash}`,
      colabConfig: input.colabConfig,
      localCacheDir: input.localCacheDir,
      colabSessions,
    });
    return out;
  });
  return result;
}

export type Rule43AggregateStatus = "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_EXECUTED";

export interface Rule4FamilyAuditResult {
  readonly selector: string;
  readonly passed: boolean;
  readonly auditedEdges: number;
  readonly failureReasons: readonly string[];
  readonly failedProgramKeys: ReadonlyMap<string, string>;
  readonly rule43Status?: Rule43AggregateStatus;
  /** Unscoped shared contracts whose affected physical pools were dropped (`q: true`) under Rule 4.3 >= 85% coverage policy. */
  readonly rule43QuarantinedContracts?: readonly string[];
  readonly rule43QuarantinedPoolCount?: number;
  readonly rule43QuarantinedEdgeCount?: number;
  readonly rule43QuarantinedEdgeKeys?: readonly string[];
  readonly rule43SurvivingRatio?: number;
}

export interface Rule43CausalTargetFamilySlice {
  readonly selector: string;
  readonly totalPhysicalPools: number;
  readonly boundEdges: readonly SqlPriceEdge[];
  readonly bindingFingerprint: string;
}

export interface Rule43CausalContractTarget {
  readonly contractAddress: string;
  readonly totalPhysicalPools: number;
  /** Expected indirect pool wakes per block across the Parquet window (Touch-aware wake log rate). */
  readonly expectedIndirectWakesPerBlock?: number;
  /** Recent candidate witness txHashes sorted waking-first, newest-first where `contractAddress` emitted a log. */
  readonly candidateTxHashes: readonly string[];
  /** Subset of `candidateTxHashes` already confirmed waking under Live Touch rules or Parquet wake filter. */
  readonly wakingCandidateTxHashes?: readonly string[];
  readonly families: readonly Rule43CausalTargetFamilySlice[];
}

export type Rule43ProbeOutcome =
  | { readonly kind: "quoted"; readonly amountOut: bigint; readonly capacity?: bigint }
  | { readonly kind: "revert" }
  | { readonly kind: "unprobeable" };

export interface Rule43CausalScore {
  readonly evaluated: number;
  readonly changed: number;
  readonly changeRatio: number | null;
  readonly passed: boolean | null;
}

export type Rule43OutcomeStatus = "PASS" | "FAIL" | "INCONCLUSIVE";

export type Rule43SkipCategory =
  | "no_candidates"
  | "fetch_failed"
  | "not_touched"
  | "suppressed"
  | "no_indirect_pools"
  | "compile_failed"
  | "funding_failed"
  | "sim_failed"
  /** Every pre/post pair had an unprobeable side (gas guard, decode failure, pool absent at B-1). */
  | "unprobeable"
  /** At least one pair reverted both before and after tx_k (size / liquidity mismatch at that block). */
  | "both_reverted"
  | "quota_exhausted";

export type Rule43SkipCounts = Readonly<Partial<Record<Rule43SkipCategory, number>>>;

/**
 * Diagnose why a probed tx produced zero scorable pairs (score.evaluated === 0). Diagnostics only:
 * scoring and thresholds are unchanged.
 */
export function classifyRule43UnscoredPairs(
  pre: readonly { readonly kind: string }[],
  post: readonly { readonly kind: string }[],
): "unprobeable" | "both_reverted" {
  const n = Math.min(pre.length, post.length);
  for (let i = 0; i < n; i++) {
    if (pre[i]!.kind === "revert" && post[i]!.kind === "revert") return "both_reverted";
  }
  return "unprobeable";
}

export function formatRule43SkipCounts(skipCounts?: Rule43SkipCounts): string {
  if (!skipCounts) return "";
  const order: readonly Rule43SkipCategory[] = [
    "no_candidates",
    "not_touched",
    "suppressed",
    "no_indirect_pools",
    "compile_failed",
    "funding_failed",
    "sim_failed",
    "unprobeable",
    "both_reverted",
    "fetch_failed",
    "quota_exhausted",
  ];
  const parts: string[] = [];
  for (const k of order) {
    const n = skipCounts[k];
    if (typeof n === "number" && n > 0) parts.push(`${k}:${n}`);
  }
  return parts.join(",");
}

export function primaryRule43SkipReason(skipCounts?: Rule43SkipCounts): Rule43SkipCategory | undefined {
  if (!skipCounts) return undefined;
  let bestKey: Rule43SkipCategory | undefined;
  let bestCount = 0;
  for (const [k, v] of Object.entries(skipCounts) as Array<[Rule43SkipCategory, number | undefined]>) {
    if (typeof v === "number" && v > bestCount) {
      bestCount = v;
      bestKey = k;
    }
  }
  return bestKey;
}

export interface Rule43SuppressedAuditSummary {
  readonly status: Rule43OutcomeStatus;
  readonly sampledTxCount: number;
  readonly evaluatedPools: number;
  readonly driftedPools: number;
  readonly bestTxHash: string | null;
  readonly reason?: string;
}

export function scoreSuppressedRule43Outcomes(
  pre: readonly Rule43ProbeOutcome[],
  post: readonly Rule43ProbeOutcome[],
): {
  readonly status: Rule43OutcomeStatus;
  readonly evaluated: number;
  readonly drifted: number;
  readonly reason?: string;
} {
  if (pre.length === 0 || post.length < pre.length) {
    return { status: "INCONCLUSIVE", evaluated: 0, drifted: 0, reason: "missing_post_state" };
  }
  let evaluated = 0;
  let drifted = 0;
  let reason: string | undefined;
  for (let i = 0; i < pre.length; i++) {
    const a = pre[i]!;
    const b = post[i]!;
    if (a.kind === "unprobeable") continue;
    if (b.kind === "unprobeable") continue;
    if (a.kind === "revert" && b.kind === "revert") continue;
    evaluated++;
    if (a.kind === "quoted") {
      if (b.kind === "revert") {
        drifted++;
        reason ??= "quoted_became_revert";
      } else if (b.amountOut !== a.amountOut) {
        drifted++;
        reason ??= "quote_changed_under_suppression";
      } else if (a.capacity !== undefined && b.capacity !== undefined && b.capacity < a.capacity) {
        drifted++;
        reason ??= "capacity_dropped_under_suppression";
      }
    } else if (a.kind === "revert" && b.kind === "quoted") {
      drifted++;
      reason ??= "revert_became_quoted_under_suppression";
    }
  }
  if (drifted > 0) {
    return { status: "FAIL", evaluated, drifted, ...(reason ? { reason } : {}) };
  }
  if (evaluated === 0) {
    return { status: "INCONCLUSIVE", evaluated: 0, drifted: 0, reason: "no_quotable_pairs" };
  }
  return { status: "PASS", evaluated, drifted: 0 };
}

export interface Rule43FamilyContractOutcome {
  readonly contractAddress: string;
  readonly selector: string;
  readonly totalPhysicalPools: number;
  readonly evaluatedPools: number;
  readonly changedPools: number;
  readonly changeRatio: number | null;
  readonly sampledTxCount: number;
  readonly bestTxHash: string | null;
  readonly status: Rule43OutcomeStatus;
  /** True strictly when `status === "PASS"` (NEVER true for `INCONCLUSIVE` or `FAIL`). */
  readonly passed: boolean;
  readonly cached?: boolean;
  readonly failureReason?: string;
  /** Total candidate txs attempted/considered for this contract. */
  readonly candidateTxCount?: number;
  /** Structured per-family skip/failure reason breakdown (eliminates opaque `txs=0`). */
  readonly skipCounts?: Rule43SkipCounts;
  readonly primarySkipReason?: Rule43SkipCategory;
  /** Independent offline audit of Live-suppressed events on this `(contract, selector)` (T03). */
  readonly suppressedAudit?: Rule43SuppressedAuditSummary;
  readonly suppressedAuditStatus?: Rule43OutcomeStatus;
}

/**
 * Single canonical Rule 4.3 classifier shared by Swap/Protocol/Credit and Claim domains:
 *   - No usable tx sample or 0 evaluated targets/pools -> `INCONCLUSIVE` (NOT PASS, never cached)
 *   - `changed / evaluated >= 0.25` (including 1/1) -> `PASS` (eligible for permanent cache)
 *   - `0/1` (`evaluated < 2` and `< 0.25`) -> `INCONCLUSIVE` (NOT PASS, never cached)
 *   - `evaluated >= 2` and `< 0.25` (e.g. 0/2, 0/10) -> `FAIL` (unconditional; NO cross-family borrow)
 */
export function classifyRule43SliceOutcome(input: {
  readonly evaluated: number;
  readonly changed: number;
  readonly sampledTxCount: number;
  readonly minChangeRatio?: number;
}): {
  readonly status: Rule43OutcomeStatus;
  readonly changeRatio: number | null;
  readonly passed: boolean;
} {
  const threshold = input.minChangeRatio ?? RULE43_MIN_CHANGE_RATIO;
  if (input.sampledTxCount <= 0 || input.evaluated <= 0) {
    return { status: "INCONCLUSIVE", changeRatio: null, passed: false };
  }
  const changeRatio = input.changed / input.evaluated;
  if (changeRatio >= threshold) {
    return { status: "PASS", changeRatio, passed: true };
  }
  if (input.evaluated < 2) {
    return { status: "INCONCLUSIVE", changeRatio, passed: false };
  }
  return { status: "FAIL", changeRatio, passed: false };
}

export const RULE43_MIN_CHANGE_RATIO = 0.25;
export const RULE43_MAX_SAMPLED_POOLS_PER_FAMILY = 16;
export const RULE43_MAX_WITNESS_TXS_PER_CONTRACT = 4;
export const RULE43_DEFAULT_MIN_PHYSICAL_POOLS = 4;
export const RULE43_DEFAULT_MIN_FAMILY_PHYSICAL_POOLS = 2;
export const RULE43_DEFAULT_MIN_EXPECTED_WAKES_PER_BLOCK = 0.05;

export interface Rule43ExpectedTargetKey {
  readonly contractAddress: string;
  readonly selector: string;
}

export const RULE43_MIN_SURVIVING_COVERAGE_RATIO = 0.85;

export interface Rule43PoolDropPolicy {
  /**
   * Only when true (actual executed Rule 4.3 causal replay with RPC/prober — NEVER for `NOT_EXECUTED`
   * or synthesized `missing_rpc_or_prober`) may failing/inconclusive `(contract, selector)` targets
   * drop their affected physical pools (`q: true`) when surviving clean coverage stays >= `minSurvivingRatio`.
   */
  readonly enabled: boolean;
  /** Minimum surviving clean coverage ratio (defaults to 0.85, aligned with Gate 1 / Gate 2 / Rule 4.1). */
  readonly minSurvivingRatio?: number;
  /** All audited active edges for the Gate 4 pass (`activeAllQuotedEdges`). */
  readonly auditedEdges: readonly SqlPriceEdge[];
  /** Optional subset of `auditedEdges` that are actively quoted (excluding dormant standby edges). */
  readonly quotedEdgeKeys?: ReadonlySet<string>;
  /** Optional Gate 2 `effectiveQuotableEdges` count per selector so surviving live quoted / effectiveQuotable >= 85% too. */
  readonly effectiveQuotableCountBySelector?: ReadonlyMap<string, number>;
  /** All edges in the touch-bindings table so every direction/edge of a dropped physical pool is marked `q: true`. */
  readonly allTableEdges?: readonly SqlPriceEdge[];
  /** Extra pool touches per edge key used to locate every physical pool bound unscoped to a failing Rule 4.3 contract. */
  readonly touchesByEdgeKey: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  /** Edge keys already quarantined by Rule 4.1 / Rule 4.2 before Rule 4.3 runs. */
  readonly alreadyQuarantinedEdgeKeys?: ReadonlySet<string>;
}

export interface Rule43MergeReconciliationOptions {
  /** Authoritative exact list of unique `(contractAddress, selector)` pairs required to be verified. */
  readonly expectedTargets?: readonly Rule43ExpectedTargetKey[];
  /** Legacy compatibility count of expected unique `(contractAddress, selector)` outcomes. */
  readonly expectedTargetCount?: number;
  /** Legacy compatibility list of expected selectors (duplicates indicate multiple contracts for the same selector). */
  readonly expectedSelectors?: readonly string[];
  /** Optional physical-pool quarantine & unified 85% surviving coverage policy for executed Rule 4.3 outcomes. */
  readonly poolDropPolicy?: Rule43PoolDropPolicy;
}

export interface Rule43TargetReconciliation {
  readonly passed: boolean;
  readonly expectedCount: number;
  readonly uniqueOutcomeCount: number;
  readonly matchedCount: number;
  readonly missingKeys: readonly string[];
  readonly duplicateKeys: readonly string[];
  readonly unexpectedKeys: readonly string[];
  readonly missingBySelector: ReadonlyMap<string, readonly string[]>;
  readonly duplicateBySelector: ReadonlyMap<string, readonly string[]>;
  readonly unexpectedBySelector: ReadonlyMap<string, readonly string[]>;
  readonly failureReasonsBySelector: ReadonlyMap<string, readonly string[]>;
  readonly globalFailureReasons: readonly string[];
}

export interface Rule4AuditReport {
  readonly passed: boolean;
  readonly familyResults: ReadonlyMap<string, Rule4FamilyAuditResult>;
  readonly globalSingletonViolations: readonly string[];
  readonly rule43Status?: Rule43AggregateStatus;
  readonly causalPrecisionOutcomes?: readonly Rule43FamilyContractOutcome[];
  readonly reconciliation?: Rule43TargetReconciliation;
  /** All edge keys (across both directions of every dropped physical pool) quarantined by Rule 4.3 pool drop. */
  readonly rule43QuarantinedEdgeKeys?: ReadonlySet<string>;
}

const DUMMY_EXTERNAL_EOA_TOPIC = "0x0000000000000000000000000000000000000000000000000000000000000001";

function stripTopLevelRouterTransfers(
  logs: readonly WitnessLogSample[],
  routerAddrLower: string,
): WitnessLogSample[] {
  const paddedRouter = `0x000000000000000000000000${routerAddrLower.slice(2)}`;
  const out: WitnessLogSample[] = [];
  for (const l of logs) {
    if (l.topics[0] !== ERC20_TRANSFER_TOPIC0 || l.topics.length !== 3) {
      out.push(l);
      continue;
    }
    const t1 = l.topics[1]?.toLowerCase() ?? "";
    const t2 = l.topics[2]?.toLowerCase() ?? "";
    if (t1 === paddedRouter && t2 === paddedRouter) continue;
    if (t1 === paddedRouter || t2 === paddedRouter) {
      // Mask the top-level router endpoint to an external EOA so the router's own
      // `asset-transfer-endpoint` cannot mask missing underlying bindings, while preserving
      // the underlying pool endpoint in `Transfer(router <-> underlyingPool)`.
      out.push({
        ...l,
        topics: [
          l.topics[0]!,
          t1 === paddedRouter ? DUMMY_EXTERNAL_EOA_TOPIC : l.topics[1]!,
          t2 === paddedRouter ? DUMMY_EXTERNAL_EOA_TOPIC : l.topics[2]!,
        ],
      });
    } else {
      out.push(l);
    }
  }
  return out;
}

function pairGroupKey(a: string, b: string): string {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? `${x}:${y}` : `${y}:${x}`;
}

/**
 * Gate 4 (Streamlined 3-Rule Architecture):
 *   - Rule 4.1 (Completeness / 必达, 0-RPC): Self-swap logs + isolated external dependency events/call-targets
 *     must wake the edge and its physical reverse/sibling edges.
 *   - Rule 4.2 (Zero Blind Spots & Structural Scope Invariants / 零盲区, 0-RPC):
 *     Zero silent 0-log external writable state & zero unresolved singleton poolIds (<85% trackable fails),
 *     zero `fallbackManagers` fan-out, zero unscoped (`poolId: null`) bindings on known scoped singletons /
 *     asset-scoped vaults, and zero unclassified (`null`) 58-day `topic0`s on registered singletons.
 *   - Rule 4.3 (Causal Precision Replay / 因果变价回放, executed asynchronously via `collectRule43CausalTargets` +
 *     same-block/same-timestamp pre-tx vs post-tx `BatchProbe`): replaces hardcoded infra blacklists and
 *     token-count heuristics by proving that indirect pools woken by an unscoped shared contract genuinely change quote.
 */
export function evaluateRule4RefreshCompleteness(input: {
  readonly activeEdges: readonly SqlPriceEdge[];
  readonly edgeProgramKeyByEdgeId: ReadonlyMap<string, string | undefined>;
  readonly primaryPoolActivity: ReadonlyMap<string, PoolActivityRule>;
  readonly runtimeExtraPoolTouches?: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  readonly poolLogScopes: PoolLogScopes;
  readonly scopedSingletonAddresses: ReadonlySet<string>;
  readonly assetScopedAddresses: ReadonlySet<string>;
  readonly edgeFacts: ReadonlyMap<string, EdgeGroundTruthRefreshFact>;
  readonly externalContractFacts: ReadonlyMap<string, ExternalContractLogFact>;
  readonly singletonTopicFacts: readonly SingletonTopicSampleFact[];
  readonly selectorDefinitions?: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
}): Rule4AuditReport {
  // Build production-identical `#poolLegs` (`publishedPoolLegIndex`) and `#extraSqlPoolLegs`.
  const edgesByPhysicalPool = new Map<string, string[]>();
  const selectorsByManagerAddr = new Map<string, Set<string>>();
  const selectorsByUnscopedContract = new Map<string, Set<string>>();

  const recordManagerOwner = (addr: string, sel: string) => {
    let s = selectorsByManagerAddr.get(addr);
    if (!s) {
      s = new Set<string>();
      selectorsByManagerAddr.set(addr, s);
    }
    s.add(sel);
  };
  const recordUnscopedContract = (addr: string, sel: string) => {
    let sSet = selectorsByUnscopedContract.get(addr);
    if (!sSet) {
      sSet = new Set<string>();
      selectorsByUnscopedContract.set(addr, sSet);
    }
    sSet.add(sel);
  };

  for (const e of input.activeEdges) {
    const id = e.candidateInstanceKey;
    const sel = e.selector.toLowerCase();
    const targetAddr = e.poolAddress.toLowerCase();
    const activity = input.primaryPoolActivity.get(id);
    const physKey = touchedPoolKey(targetAddr, e.poolId);
    const siblingGroupKey = activity?.on.includes("asset-scoped-pool")
      ? `${targetAddr}|asset-pair:${pairGroupKey(e.tokenIn, e.tokenOut)}`
      : physKey;
    const siblings = edgesByPhysicalPool.get(siblingGroupKey) ?? [];
    siblings.push(id);
    edgesByPhysicalPool.set(siblingGroupKey, siblings);

    if (e.poolId !== null) {
      recordManagerOwner(targetAddr, sel);
    } else if (!activity?.on.includes("asset-scoped-pool")) {
      const fact = input.edgeFacts.get(id);
      const hasSelfNonErc20Logs =
        (input.externalContractFacts.get(targetAddr)?.nonErc20LogCount ?? 0) > 0 ||
        (fact?.selfSwapLogs.some(
          (l) =>
            l.address === targetAddr &&
            l.topics[0] !== ERC20_TRANSFER_TOPIC0 &&
            l.topics[0] !== ERC20_APPROVAL_TOPIC0,
        ) ??
          false);
      if (hasSelfNonErc20Logs && (fact?.dependencies.length ?? 0) === 0) {
        recordUnscopedContract(targetAddr, sel);
      }
    }

    const seenExtra = new Set<string>([physKey]);
    for (const extra of input.runtimeExtraPoolTouches?.get(id) ?? []) {
      const addr = extra.poolAddress.toLowerCase();
      if (!isNonZeroAddress(addr)) continue;
      const eKey = touchedPoolKey(addr, extra.poolId ?? null);
      if (seenExtra.has(eKey)) continue;
      seenExtra.add(eKey);
      const effActivity =
        extra.poolId != null
          ? extra.activity ?? { on: ["pool-id-event"], assets: [] }
          : extra.activity;
      if (extra.poolId != null) {
        recordManagerOwner(addr, sel);
      } else if (!effActivity?.on.includes("asset-scoped-pool")) {
        recordUnscopedContract(addr, sel);
      }
    }

    const gtFact = input.edgeFacts.get(id);
    for (const dep of gtFact?.dependencies ?? []) {
      const depAddr = dep.touch.poolAddress.toLowerCase();
      if (dep.touch.poolId == null && !dep.touch.activity?.on.includes("asset-scoped-pool")) {
        recordUnscopedContract(depAddr, sel);
      }
    }
  }

  const prodScopes = productionPoolLogScopes();
  const usePerSelectorScopes = input.poolLogScopes === prodScopes;
  let familyPoolLogScopes: Map<string, PoolLogScopes> | undefined;
  if (usePerSelectorScopes) {
    familyPoolLogScopes = new Map();
    for (const e of input.activeEdges) {
      const sel = e.selector.toLowerCase();
      if (familyPoolLogScopes.has(sel)) continue;
      const fam = familyTouchedScopeForSelector(sel, input.selectorDefinitions);
      if (fam) familyPoolLogScopes.set(sel, fam.poolLogScopes);
    }
  }

  const { resolver } = buildSqlPoolLegResolverFromActivity({
    edges: input.activeEdges,
    primaryPoolActivity: input.primaryPoolActivity,
    extraPoolTouches: input.runtimeExtraPoolTouches,
    poolLogScopes: input.poolLogScopes,
    familyPoolLogScopes,
  });

  const evalBlock = { number: 0, hash: "0x" + "0".repeat(64) };
  const evalLogsOnRuntime = (logs: readonly WitnessLogSample[]) => {
    const hitLegs = new Set<string>();
    const fallbackManagers = new Set<string>();
    for (const l of logs) {
      const obs = { kind: "log" as const, address: l.address, topics: l.topics, data: l.data };
      resolver(
        obs,
        evalBlock,
        (hit) => {
          for (const fm of hit.fallbackManagers) fallbackManagers.add(fm);
        },
        (ids) => {
          for (const id of ids) hitLegs.add(id);
        },
      );
    }
    return { hitLegs, fallbackManagers };
  };
  const evalCallTargetOnRuntime = (targetAddress: string) => {
    const hitLegs = new Set<string>();
    const fallbackManagers = new Set<string>();
    resolver(
      { kind: "call" as const, target: targetAddress.toLowerCase(), sender: ZERO_ADDR, data: "0x" },
      evalBlock,
      (hit) => {
        for (const fm of hit.fallbackManagers) fallbackManagers.add(fm);
      },
      (ids) => {
        for (const id of ids) hitLegs.add(id);
      },
    );
    return { hitLegs, fallbackManagers };
  };

  const failuresBySelector = new Map<string, Set<string>>();
  const failedProgsBySelector = new Map<string, Map<string, string>>();
  const auditedCountBySelector = new Map<string, number>();
  const quarantinedReasonsBySelector = new Map<string, { count: number; samples: string[]; edgeIds: string[] }>();

  const addFailure = (sel: string, edgeId: string | null, reason: string) => {
    let set = failuresBySelector.get(sel);
    if (!set) {
      set = new Set<string>();
      failuresBySelector.set(sel, set);
    }
    if (set.size < 8) set.add(reason);
    if (edgeId) {
      const pKey = input.edgeProgramKeyByEdgeId.get(edgeId);
      if (pKey) {
        let pMap = failedProgsBySelector.get(sel);
        if (!pMap) {
          pMap = new Map<string, string>();
          failedProgsBySelector.set(sel, pMap);
        }
        if (!pMap.has(pKey)) pMap.set(pKey, reason);
      }
    }
  };

  // Rules 4.1 (Completeness) & 4.2 (Zero Blind Spots + fallbackManagers 0ms invariant)
  for (const e of input.activeEdges) {
    const id = e.candidateInstanceKey;
    const sel = e.selector.toLowerCase();
    auditedCountBySelector.set(sel, (auditedCountBySelector.get(sel) ?? 0) + 1);
    const fact = input.edgeFacts.get(id);
    if (!fact) {
      addFailure(sel, id, `Rule 4.1 FAIL: missing Parquet witness subtree fact for edge ${id}`);
      continue;
    }

    // Rule 4.2: Zero silent untrackable external state & zero unresolved singleton poolIds.
    // Individual edges with untrackable external state are quarantined (`q: true` in `edge-touch-bindings.ndjson.gz`
    // and excluded from live runtime); if <85% of a family's quoted edges are trackable, the entire family fails Rule 4.2.
    const undeclaredShared = fact.undeclaredSharedScopeTargets ?? [];
    if (
      fact.silentExternalTargets.length > 0 ||
      fact.unresolvedSingletonTargets.length > 0 ||
      undeclaredShared.length > 0 ||
      fact.familyResolverUnverified === true
    ) {
      let q = quarantinedReasonsBySelector.get(sel);
      if (!q) {
        q = { count: 0, samples: [], edgeIds: [] };
        quarantinedReasonsBySelector.set(sel, q);
      }
      q.count += 1;
      q.edgeIds.push(id);
      if (fact.silentExternalTargets.length > 0 && q.samples.length < 4) {
        q.samples.push(
          `Rule 4.2 FAIL: silent 0-log external writable state contract(s) ${fact.silentExternalTargets.join(", ")} on pool ${e.poolAddress}`,
        );
      }
      if (fact.unresolvedSingletonTargets.length > 0 && q.samples.length < 4) {
        q.samples.push(
          `Rule 4.2 FAIL: unable to attribute exact poolId on singleton vault(s) ${fact.unresolvedSingletonTargets.join(", ")} for pool ${e.poolAddress}`,
        );
      }
      if (undeclaredShared.length > 0 && q.samples.length < 4) {
        const hints = undeclaredShared
          .map((a) => {
            const declarers = familiesDeclaringScopedContract(a).filter((d) => d !== sel).slice(0, 3);
            return declarers.length > 0 ? `${a} (declared in ${declarers.map((d) => `selector-${d.slice(2)}-family`).join(", ")})` : a;
          })
          .join("; ");
        q.samples.push(
          `Rule 4.2 FAIL: shared scoped contract(s) ${hints} used by pool ${e.poolAddress} are not declared in selector-${sel.slice(2)}-family/touched.json`,
        );
      }
      if (fact.familyResolverUnverified === true && q.samples.length < 4) {
        q.samples.push(
          `Rule 4.2 INCONCLUSIVE: family Touch resolver could not verify dependencies of pool ${e.poolAddress} (infrastructure failure; retried next run)`,
        );
      }
      continue;
    }

    // Rule 4.1 (self-swap completeness) + Rule 4.2 (0ms fallbackManagers structural invariant).
    // Only mask `poolAddress` ERC-20 transfers when an external `CALL` pool actually emitted a log in
    // this witness swap tx (true router/aggregator delegating settlement, NOT a self-custody reserve-buffer
    // pool like Origin ARM or Frax Redeemer whose only observable signal in a direct swap is its own transfer).
    const selfLogEmitters = new Set<string>();
    for (const l of fact.selfSwapLogs) {
      if (l.topics[0] !== ERC20_TRANSFER_TOPIC0 && l.topics[0] !== ERC20_APPROVAL_TOPIC0) {
        selfLogEmitters.add(l.address.toLowerCase());
      }
    }
    const selfPoolLower = e.poolAddress.toLowerCase();
    const hasEmittingExternalCallPool = fact.dependencies.some(
      (d) =>
        d.kind === "call" &&
        d.touch.poolAddress.toLowerCase() !== selfPoolLower &&
        selfLogEmitters.has(d.touch.poolAddress.toLowerCase()),
    );
    const effectiveSelfLogs = hasEmittingExternalCallPool
      ? stripTopLevelRouterTransfers(fact.selfSwapLogs, selfPoolLower)
      : fact.selfSwapLogs;
    if (effectiveSelfLogs.length === 0) {
      addFailure(
        sel,
        id,
        `Rule 4.1 FAIL: 0 observable state logs in swap witness tx ${fact.witnessTxHash ?? "n/a"} for pool ${e.poolAddress}`,
      );
    } else {
      const selfEval = evalLogsOnRuntime(effectiveSelfLogs);
      if (!selfEval.hitLegs.has(id)) {
        addFailure(
          sel,
          id,
          `Rule 4.1 FAIL: swap witness logs (tx=${fact.witnessTxHash?.slice(0, 14)}...) did not trigger refresh for edge on ${e.poolAddress}${e.poolId ? ` poolId=${e.poolId.slice(0, 14)}...` : ""}`,
        );
      } else {
        const act = input.primaryPoolActivity.get(id);
        const siblingLookupKey = act?.on.includes("asset-scoped-pool")
          ? `${e.poolAddress.toLowerCase()}|asset-pair:${pairGroupKey(e.tokenIn, e.tokenOut)}`
          : touchedPoolKey(e.poolAddress.toLowerCase(), e.poolId);
        const physSiblings = edgesByPhysicalPool.get(siblingLookupKey) ?? [];
        // Once `id` itself proved its own underlying binding on `effectiveSelfLogs`, check sibling wake
        // parity on real live `fact.selfSwapLogs` so self-custody multi-pair pools (e.g. Origin ARM
        // holding its own token balances alongside optional Morpho/Aave yield buffers) still reflect
        // real live `Transfer(pool <-> user)` wakes across sibling pairs.
        const siblingHitLegs = hasEmittingExternalCallPool
          ? evalLogsOnRuntime(fact.selfSwapLogs).hitLegs
          : selfEval.hitLegs;
        for (const sibId of physSiblings) {
          if (!siblingHitLegs.has(sibId)) {
            addFailure(
              sel,
              id,
              `Rule 4.1 FAIL: swap witness logs hit forward edge but missed reverse/sibling edge on ${e.poolAddress}`,
            );
            break;
          }
        }
      }
      if (selfEval.fallbackManagers.size > 0) {
        addFailure(
          sel,
          id,
          `Rule 4.2 FAIL: unscoped singleton fallback fan-out triggered on [${[...selfEval.fallbackManagers].join(", ")}]`,
        );
      }
    }

    // Rule 4.1 (external dependency isolated witness completeness) + Rule 4.2 (0ms fallbackManagers invariant)
    for (const dep of fact.dependencies) {
      const depAddr = dep.touch.poolAddress.toLowerCase();
      if (!dep.witnessLog) {
        if (dep.witnessCallTarget && dep.touch.activity?.on.includes("call-target")) {
          const isoCallEval = evalCallTargetOnRuntime(dep.witnessCallTarget);
          if (!isoCallEval.hitLegs.has(id)) {
            addFailure(
              sel,
              id,
              `Rule 4.1 FAIL: isolated call-target write on external ${dep.kind.toUpperCase()} dependency ${depAddr} (source=${dep.sourceContract}) did NOT refresh edge on ${e.poolAddress}`,
            );
          }
          if (isoCallEval.fallbackManagers.size > 0) {
            addFailure(
              sel,
              id,
              `Rule 4.2 FAIL: isolated call-target write on ${depAddr} triggered unscoped fallback fan-out on [${[...isoCallEval.fallbackManagers].join(", ")}]`,
            );
          }
          continue;
        }
        addFailure(
          sel,
          id,
          `Rule 4.1 FAIL: external ${dep.kind.toUpperCase()} dependency ${depAddr} emitted 0 observable logs in Parquet`,
        );
        continue;
      }
      // Rule 4.1 live-parity witness selection: if `dep.witnessLog` is a non-price event intentionally
      // suppressed by Live (`isNonPriceErc20EmitterLog`, `isNonRateChangeVaultEmitterLog` for
      // `rate-oracle-emitter`, or a `poolLogScopes(log) === []` non-price topic), substitute a
      // non-suppressed price-changing event on `depAddr` so Rule 4.1 tests true refresh completeness.
      const isRateOracleTouch = dep.touch.activity?.on.includes("rate-oracle-emitter") === true;
      const edgeFamScope = usePerSelectorScopes
        ? familyTouchedScopeForSelector(sel, input.selectorDefinitions)
        : null;
      const edgeScopes = edgeFamScope?.poolLogScopes ?? input.poolLogScopes;
      const isSuppressedDepLog = (l: WitnessLogSample): boolean => {
        if (
          isRateOracleTouch &&
          isNonRateChangeVaultEmitterLog(
            l,
            edgeScopes.rateConservingVaultTopics,
            edgeScopes.p2pShareTransferTopics,
          )
        ) {
          return true;
        }
        if (
          !isRateOracleTouch &&
          !dep.touch.poolId &&
          !dep.touch.activity?.on.includes("asset-scoped-pool") &&
          isNonPriceErc20EmitterLog(l, edgeScopes.p2pShareTransferTopics)
        ) {
          return true;
        }
        const sc = edgeScopes(l);
        if (Array.isArray(sc) && (sc.length === 0 || sc.includes(POOL_LOG_SCOPE_INVALIDATE_BINDINGS))) return true;
        return false;
      };
      let probeLog: WitnessLogSample = dep.witnessLog;
      if (isSuppressedDepLog(probeLog)) {
        const extSample = input.externalContractFacts.get(depAddr)?.sampleLog ?? null;
        if (extSample && !isSuppressedDepLog(extSample)) {
          probeLog = extSample;
        } else if (dep.touch.poolId != null) {
          const wantPid = canonicalPhysicalPoolId(dep.touch.poolId);
          for (const tf of input.singletonTopicFacts) {
            if (tf.address !== depAddr) continue;
            const dec = edgeScopes(tf.sampleLog);
            if (!Array.isArray(dec) || dec.length === 0 || dec.includes(POOL_LOG_SCOPE_INVALIDATE_BINDINGS)) continue;
            if (wantPid && dec.some((d) => canonicalPhysicalPoolId(d) === wantPid)) {
              probeLog = tf.sampleLog;
              break;
            }
            if (wantPid && tf.sampleLog.topics.length >= 2) {
              const patched: WitnessLogSample = {
                address: depAddr,
                topics: [tf.sampleLog.topics[0]!, wantPid, ...tf.sampleLog.topics.slice(2)],
                data: tf.sampleLog.data,
              };
              const pDec = edgeScopes(patched);
              if (Array.isArray(pDec) && pDec.some((d) => canonicalPhysicalPoolId(d) === wantPid)) {
                probeLog = patched;
                break;
              }
            }
          }
        } else if (!input.scopedSingletonAddresses.has(depAddr) && !input.assetScopedAddresses.has(depAddr)) {
          // Synthetic non-suppressed price-changing business log (tests that the binding is genuinely wired in PoolLegRefreshIndex).
          probeLog = {
            address: depAddr,
            topics: ["0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"],
            data: "0x",
          };
        }
      }
      const isoEval = evalLogsOnRuntime([probeLog]);
      if (!isoEval.hitLegs.has(id)) {
        addFailure(
          sel,
          id,
          `Rule 4.1 FAIL: isolated event from external ${dep.kind.toUpperCase()} dependency ${depAddr}${dep.touch.poolId ? ` (poolId=${dep.touch.poolId.slice(0, 14)}...)` : ""} did NOT refresh edge on ${e.poolAddress}`,
        );
      }
      if (isoEval.fallbackManagers.size > 0) {
        addFailure(
          sel,
          id,
          `Rule 4.2 FAIL: isolated event on ${depAddr} triggered unscoped fallback fan-out on [${[...isoEval.fallbackManagers].join(", ")}]`,
        );
      }
    }
  }

  for (const [sel, q] of quarantinedReasonsBySelector.entries()) {
    const total = auditedCountBySelector.get(sel) ?? q.count;
    const trackableRatio = total > 0 ? (total - q.count) / total : 0;
    if (trackableRatio < 0.85) {
      for (const sample of q.samples) {
        addFailure(sel, q.edgeIds[0] ?? null, sample);
      }
    }
  }

  // Rule 4.2 (0ms Structural Invariant): known scoped singletons / asset-scoped vaults must NEVER be bound unscoped (`poolId: null`).
  for (const contractAddr of selectorsByUnscopedContract.keys()) {
    if (
      input.scopedSingletonAddresses.has(contractAddr) ||
      input.assetScopedAddresses.has(contractAddr)
    ) {
      for (const sel of selectorsByUnscopedContract.get(contractAddr) ?? []) {
        addFailure(
          sel,
          null,
          `Rule 4.2 FAIL: known scoped singleton/asset vault ${contractAddr} was bound unscoped (poolId: null)`,
        );
      }
    }
  }

  // Rule 4.2 (All-Topic0 0-null Gate): Every registered manager's real 58-day Parquet topic0 must
  // decode to non-null globally AND under every dependent family's own isolated touched.json scope!
  const globalSingletonViolations: string[] = [];
  for (const tf of input.singletonTopicFacts) {
    if (!input.scopedSingletonAddresses.has(tf.address)) continue;
    const decoded = input.poolLogScopes(tf.sampleLog);
    const usingSelectors = selectorsByManagerAddr.get(tf.address);
    if (decoded === null) {
      const msg = `Rule 4.2 FAIL: registered singleton ${tf.address} emitted unclassified topic0 ${tf.topic0} (${tf.count} logs in Parquet) returning null in productionPoolLogScopes()`;
      globalSingletonViolations.push(msg);
      for (const sel of usingSelectors ?? []) {
        addFailure(sel, null, msg);
      }
      continue;
    }
    if (usePerSelectorScopes && usingSelectors) {
      for (const sel of usingSelectors) {
        const famScope = familyTouchedScopeForSelector(sel, input.selectorDefinitions);
        if (!famScope) continue;
        if (famScope.poolLogScopes(tf.sampleLog) === null) {
          addFailure(
            sel,
            null,
            `Rule 4.2 FAIL: registered singleton ${tf.address} emitted unclassified topic0 ${tf.topic0} (${tf.count} logs in Parquet) returning null in family ${sel} touched.json`,
          );
        }
      }
    }
  }

  const allSelectors = new Set<string>([
    ...auditedCountBySelector.keys(),
    ...failuresBySelector.keys(),
  ]);
  const familyResults = new Map<string, Rule4FamilyAuditResult>();
  let allPassed = globalSingletonViolations.length === 0;
  for (const sel of [...allSelectors].sort()) {
    const reasons = [...(failuresBySelector.get(sel) ?? [])];
    const passed = reasons.length === 0;
    if (!passed) allPassed = false;
    familyResults.set(sel, {
      selector: sel,
      passed,
      auditedEdges: auditedCountBySelector.get(sel) ?? 0,
      failureReasons: Object.freeze(reasons),
      failedProgramKeys: failedProgsBySelector.get(sel) ?? new Map(),
    });
  }

  return {
    passed: allPassed,
    familyResults,
    globalSingletonViolations: Object.freeze(globalSingletonViolations),
  };
}

/**
 * Rule 4.3 Target Planner (0-RPC, deterministic):
 * Identifies every unscoped (`poolId: null`, non-`asset-scoped-pool`) shared contract `c`
 * waking `>= 2` distinct physical pools across active quoted edges, deduplicated by contract `c`
 * and partitioned into per-`(c, family)` slices with deterministic `bindingFingerprint`s for
 * permanent disk caching.
 */
export function collectRule43CausalTargets(input: {
  readonly activeEdges: readonly SqlPriceEdge[];
  readonly runtimeExtraPoolTouches?: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  readonly scopedSingletonAddresses: ReadonlySet<string>;
  readonly assetScopedAddresses: ReadonlySet<string>;
  readonly edgeFacts: ReadonlyMap<string, EdgeGroundTruthRefreshFact>;
  readonly externalContractFacts: ReadonlyMap<string, ExternalContractLogFact>;
  /** Optional Live Touch scopes (defaults to production per-family isolated `touched.json` scopes). */
  readonly poolLogScopes?: PoolLogScopes;
  readonly selectorDefinitions?: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  /** Total blocks covered by `externalContractFacts` (enables live wake-rate impact gating when > 0). */
  readonly windowBlocks?: number;
  /** Minimum distinct physical pools on contract `c` to trigger Rule 4.3 (defaults to 4 when `windowBlocks > 0`, else 2). */
  readonly minPhysicalPools?: number;
  /** Minimum distinct physical pools within a single family slice to attribute multi-pool fan-out (defaults to 2 when `windowBlocks > 0`, else 1). */
  readonly minFamilyPhysicalPools?: number;
  /** Minimum expected indirect pool wakes per block when `windowBlocks > 0` (defaults to 0.05). */
  readonly minExpectedIndirectWakesPerBlock?: number;
}): readonly Rule43CausalContractTarget[] {
  const hasWindow = typeof input.windowBlocks === "number" && input.windowBlocks > 0;
  const minPhysicalPools = Math.max(2, input.minPhysicalPools ?? (hasWindow ? RULE43_DEFAULT_MIN_PHYSICAL_POOLS : 2));
  const minFamilyPhysicalPools = Math.max(
    1,
    input.minFamilyPhysicalPools ?? (hasWindow ? RULE43_DEFAULT_MIN_FAMILY_PHYSICAL_POOLS : 1),
  );
  const minExpectedWakesPerBlock =
    input.minExpectedIndirectWakesPerBlock ?? (hasWindow ? RULE43_DEFAULT_MIN_EXPECTED_WAKES_PER_BLOCK : 0);

  // Build Live's exact per-family isolated extra-touch resolver once so Discovery witness logs
  // are classified for real waking priority using the exact same Touch module as Live.
  const { poolLogScopes: resolvedScopes, familyPoolLogScopes } = resolveFamilyPoolLogScopesMap({
    edges: input.activeEdges,
    poolLogScopes: input.poolLogScopes,
    selectorDefinitionsOverride: input.selectorDefinitions,
  });
  const liveExtraByAddr = new Map<string, Map<string, SqlExtraPoolTouch[]>>();
  const liveEdgesByAddr = new Map<string, SqlPriceEdge[]>();

  type FamilyAcc = {
    readonly edgesByKey: Map<string, SqlPriceEdge>;
    readonly poolKeys: Set<string>;
    readonly fpLines: Set<string>;
    sawNonRateOracleLogTrigger: boolean;
  };
  type ContractAcc = {
    readonly allPoolKeys: Set<string>;
    readonly families: Map<string, FamilyAcc>;
    readonly wakingTxBlockByHash: Map<string, number>;
    readonly fallbackTxBlockByHash: Map<string, number>;
    readonly rawWitnessLogsByHash: Map<string, { readonly blockNumber: number; readonly logs: WitnessLogSample[] }>;
    readonly hasCallTargetOnlyZeroLog: boolean;
    sawLogEmitter: boolean;
    sawNonRateOracleLogTrigger: boolean;
  };
  const byContract = new Map<string, ContractAcc>();

  for (const e of input.activeEdges) {
    const id = e.candidateInstanceKey;
    const sel = e.selector.toLowerCase();
    const physKey = touchedPoolKey(e.poolAddress.toLowerCase(), e.poolId);
    const fact = input.edgeFacts.get(id);
    const seenForEdge = new Set<string>();

    for (const extra of input.runtimeExtraPoolTouches?.get(id) ?? []) {
      if (extra.poolId != null) continue;
      if (extra.activity?.on.includes("asset-scoped-pool")) continue;
      const addr = extra.poolAddress.toLowerCase();
      if (!isNonZeroAddress(addr)) continue;
      if (input.scopedSingletonAddresses.has(addr) || input.assetScopedAddresses.has(addr)) continue;
      if (seenForEdge.has(addr)) continue;
      seenForEdge.add(addr);

      const extFact = input.externalContractFacts.get(addr);
      const isZeroLogContract = extFact !== undefined && extFact.logCount === 0;
      const onList = [...(extra.activity?.on ?? [])].sort();
      const emitsOrLogs =
        onList.includes("log-emitter") ||
        onList.includes("rate-oracle-emitter") ||
        onList.includes("asset-transfer-endpoint");
      const hasNonRateOracle =
        onList.length === 0 ||
        onList.includes("log-emitter") ||
        onList.includes("call-target") ||
        onList.includes("asset-transfer-endpoint");
      // 0-log static config contracts (e.g. DODO FeeRateModel) never fire in live; skip unless call-target triggered.
      if (isZeroLogContract && !onList.includes("call-target")) continue;

      let acc = byContract.get(addr);
      if (!acc) {
        acc = {
          allPoolKeys: new Set<string>(),
          families: new Map<string, FamilyAcc>(),
          wakingTxBlockByHash: new Map<string, number>(),
          fallbackTxBlockByHash: new Map<string, number>(),
          rawWitnessLogsByHash: new Map(),
          hasCallTargetOnlyZeroLog: isZeroLogContract,
          sawLogEmitter: false,
          sawNonRateOracleLogTrigger: false,
        };
        byContract.set(addr, acc);
      }
      if (emitsOrLogs && !isZeroLogContract) acc.sawLogEmitter = true;
      if (hasNonRateOracle) acc.sawNonRateOracleLogTrigger = true;
      acc.allPoolKeys.add(physKey);

      let extraMap = liveExtraByAddr.get(addr);
      if (!extraMap) {
        extraMap = new Map<string, SqlExtraPoolTouch[]>();
        liveExtraByAddr.set(addr, extraMap);
        liveEdgesByAddr.set(addr, []);
      }
      if (!extraMap.has(id)) {
        extraMap.set(id, []);
        liveEdgesByAddr.get(addr)!.push(e);
      }
      extraMap.get(id)!.push(extra);

      let fam = acc.families.get(sel);
      if (!fam) {
        fam = {
          edgesByKey: new Map<string, SqlPriceEdge>(),
          poolKeys: new Set<string>(),
          fpLines: new Set<string>(),
          sawNonRateOracleLogTrigger: false,
        };
        acc.families.set(sel, fam);
      }
      if (hasNonRateOracle) fam.sawNonRateOracleLogTrigger = true;
      fam.edgesByKey.set(id, e);
      fam.poolKeys.add(physKey);
      fam.fpLines.add(`${id}|${physKey}|${onList.join(",")}`);

      if (fact?.witnessTxHash && /^0x[0-9a-f]{64}$/i.test(fact.witnessTxHash)) {
        const matchingLogs = fact.selfSwapLogs.filter((l) => l.address.toLowerCase() === addr);
        if (matchingLogs.length > 0) {
          const h = fact.witnessTxHash.toLowerCase();
          const blk = fact.witnessBlockNumber ?? 0;
          const prev = acc.rawWitnessLogsByHash.get(h);
          if (!prev) {
            acc.rawWitnessLogsByHash.set(h, { blockNumber: blk, logs: [...matchingLogs] });
          } else if (blk > prev.blockNumber) {
            acc.rawWitnessLogsByHash.set(h, { blockNumber: blk, logs: [...matchingLogs] });
          }
        }
      }
    }
  }

  const targets: Rule43CausalContractTarget[] = [];
  for (const addr of [...byContract.keys()].sort()) {
    const acc = byContract.get(addr)!;
    if (acc.allPoolKeys.size < minPhysicalPools) continue;

    const extFact = input.externalContractFacts.get(addr);
    // If the contract emitted 0 logs across the entire 58-day Parquet window and has no log-based trigger,
    // skip causal log replay cleanly (never triggers in live via logs).
    if (extFact !== undefined && extFact.logCount === 0 && !acc.sawLogEmitter) {
      continue;
    }

    const eligibleFams: Array<{ readonly sel: string; readonly fam: FamilyAcc; readonly expectedWakes?: number }> = [];
    let expectedIndirectWakesPerBlock: number | undefined;
    for (const sel of [...acc.families.keys()].sort()) {
      const fam = acc.families.get(sel)!;
      if (fam.poolKeys.size < minFamilyPhysicalPools) continue;
      if (hasWindow && extFact !== undefined) {
        // Evaluate wake amplification per-(contract, family) so Family A's `call-target`/`log-emitter`
        // binding never drags Family B (pure `rate-oracle-emitter` with 0 waking logs) into Rule 4.3.
        const effectiveWakeLogs =
          !fam.sawNonRateOracleLogTrigger && extFact.wakeLogCount !== undefined
            ? extFact.wakeLogCount
            : extFact.nonErc20LogCount;
        const famExpectedWakes = ((acc.allPoolKeys.size - 1) * effectiveWakeLogs) / input.windowBlocks!;
        if (famExpectedWakes < minExpectedWakesPerBlock) {
          continue;
        }
        if (expectedIndirectWakesPerBlock === undefined || famExpectedWakes > expectedIndirectWakesPerBlock) {
          expectedIndirectWakesPerBlock = famExpectedWakes;
        }
        eligibleFams.push({ sel, fam, expectedWakes: famExpectedWakes });
      } else {
        eligibleFams.push({ sel, fam });
      }
    }
    if (eligibleFams.length === 0) continue;

    // Partition Discovery witnesses using Live's exact per-family isolated Touch evaluator so waking
    // Discovery txs rank ahead of suppressed Discovery txs without discarding either source.
    if (acc.rawWitnessLogsByHash.size > 0) {
      const addrEdges = liveEdgesByAddr.get(addr) ?? [];
      const addrExtras = liveExtraByAddr.get(addr) ?? new Map<string, readonly SqlExtraPoolTouch[]>();
      const { observeExtra } = buildSqlPoolLegResolverFromActivity({
        edges: addrEdges,
        primaryPoolActivity: new Map(),
        extraPoolTouches: addrExtras,
        poolLogScopes: resolvedScopes,
        familyPoolLogScopes,
      });
      for (const [h, rec] of acc.rawWitnessLogsByHash.entries()) {
        let wakesAny = false;
        for (const l of rec.logs) {
          const hit = observeExtra({
            kind: "log",
            address: addr,
            topics: l.topics.map((t) => t.toLowerCase()),
            data: l.data,
            transactionHash: h,
          });
          if (hit.legIds.length > 0) {
            wakesAny = true;
            break;
          }
        }
        const dst = wakesAny ? acc.wakingTxBlockByHash : acc.fallbackTxBlockByHash;
        const prevBlk = dst.get(h) ?? -1;
        if (rec.blockNumber > prevBlk) dst.set(h, rec.blockNumber);
      }
    }

    // Priority order (preserving BOTH Discovery and Parquet sources):
    //   1. Confirmed waking Discovery witnesses (newest-first)
    //   2. Parquet non-suppressed waking txHashes (`sampleWakeTxHashes`)
    //   3. Parquet general business txHashes (`sampleTxHashes`)
    //   4. Remaining Discovery witnesses (fallback)
    const wakingTxs: string[] = [];
    const txSet = new Set<string>();
    const pushTx = (raw: string, isWaking: boolean, out: string[]) => {
      const hl = raw.toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(hl) || txSet.has(hl)) return;
      txSet.add(hl);
      out.push(hl);
      if (isWaking) wakingTxs.push(hl);
    };
    const orderedTxs: string[] = [];
    for (const [h] of [...acc.wakingTxBlockByHash.entries()].sort((a, b) =>
      b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0]),
    )) {
      pushTx(h, true, orderedTxs);
    }
    for (const h of extFact?.sampleWakeTxHashes ?? []) {
      pushTx(h, true, orderedTxs);
    }
    for (const h of extFact?.sampleTxHashes ?? []) {
      pushTx(h, false, orderedTxs);
    }
    for (const [h] of [...acc.fallbackTxBlockByHash.entries()].sort((a, b) =>
      b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0]),
    )) {
      pushTx(h, false, orderedTxs);
    }

    const families: Rule43CausalTargetFamilySlice[] = [];
    for (const { sel, fam } of eligibleFams) {
      const boundEdges = [...fam.edgesByKey.values()].sort((a, b) =>
        a.candidateInstanceKey.localeCompare(b.candidateInstanceKey),
      );
      const bindingFingerprint = sha256Hex([...fam.fpLines].sort().join("\n"));
      families.push(
        Object.freeze({
          selector: sel,
          totalPhysicalPools: fam.poolKeys.size,
          boundEdges: Object.freeze(boundEdges),
          bindingFingerprint,
        }),
      );
    }
    if (families.length === 0) continue;

    targets.push(
      Object.freeze({
        contractAddress: addr,
        totalPhysicalPools: acc.allPoolKeys.size,
        ...(expectedIndirectWakesPerBlock !== undefined ? { expectedIndirectWakesPerBlock } : {}),
        candidateTxHashes: Object.freeze(orderedTxs),
        ...(wakingTxs.length > 0 ? { wakingCandidateTxHashes: Object.freeze(wakingTxs) } : {}),
        families: Object.freeze(families),
      }),
    );
  }
  // Evaluate highest-impact Live wake amplifiers first.
  targets.sort((a, b) => {
    const wa = a.expectedIndirectWakesPerBlock ?? -1;
    const wb = b.expectedIndirectWakesPerBlock ?? -1;
    if (wb !== wa) return wb - wa;
    if (b.totalPhysicalPools !== a.totalPhysicalPools) return b.totalPhysicalPools - a.totalPhysicalPools;
    return a.contractAddress.localeCompare(b.contractAddress);
  });
  return Object.freeze(targets);
}

/**
 * Computes the set of physical pool keys directly hit by `tx_k`'s own receipt logs
 * (excluding `excludedContractAddress`'s own logs and unscoped `extraTouches` on `excludedContractAddress`),
 * plus `touchedPoolKey(excludedContractAddress, null)` itself so a primary pool never self-proves.
 */
export function extractTxDirectHitPoolKeys(input: {
  readonly receiptLogs: readonly WitnessLogSample[];
  readonly excludedContractAddress: string;
  readonly activeEdges: readonly SqlPriceEdge[];
  readonly primaryPoolActivity: ReadonlyMap<string, PoolActivityRule>;
  readonly poolLogScopes: PoolLogScopes;
  readonly familyPoolLogScopes?: ReadonlyMap<string, PoolLogScopes>;
  readonly observePrimary?: (observation: BlockTouchedObservation) => ObservedPoolLegRefresh;
}): ReadonlySet<string> {
  const excludedLower = input.excludedContractAddress.toLowerCase();
  const directHitPools = new Set<string>([touchedPoolKey(excludedLower, null)]);

  const nonExcludedLogs: WitnessLogSample[] = [];
  for (const l of input.receiptLogs) {
    const addr = l.address.toLowerCase();
    if (addr === excludedLower) continue;
    directHitPools.add(touchedPoolKey(addr, null));
    nonExcludedLogs.push({ ...l, address: addr });
  }

  const edgeById = new Map<string, SqlPriceEdge>();
  for (const e of input.activeEdges) edgeById.set(e.candidateInstanceKey, e);

  // Use Live's primary-only per-family isolated observer (omitting `extraPoolTouches` on
  // `excludedContractAddress`) so scoped singletons like UniV4 PoolManager / Morpho / BalV3
  // accurately mark ONLY the exact poolId(s) directly traded in `tx_k`.
  const observePrimary =
    input.observePrimary ??
    buildSqlPoolLegResolverFromActivity({
      edges: input.activeEdges,
      primaryPoolActivity: input.primaryPoolActivity,
      extraPoolTouches: undefined,
      poolLogScopes: input.poolLogScopes,
      familyPoolLogScopes: input.familyPoolLogScopes,
    }).observePrimary;
  for (const l of nonExcludedLogs) {
    const hit = observePrimary({ kind: "log", address: l.address, topics: l.topics, data: l.data });
    for (const id of hit.legIds) {
      const edge = edgeById.get(id);
      if (edge) {
        directHitPools.add(touchedPoolKey(edge.poolAddress.toLowerCase(), edge.poolId));
      }
    }
  }
  return directHitPools;
}

/**
 * Deterministically samples up to `maxPools` representative active edges on distinct indirect physical pools
 * (excluding any pool directly hit in `tx_k`), using evenly-spaced striding when > `maxPools` exist.
 */
export function sampleIndirectEdgesForRule43(
  boundEdges: readonly SqlPriceEdge[],
  directHitPoolKeys: ReadonlySet<string>,
  maxPools = RULE43_MAX_SAMPLED_POOLS_PER_FAMILY,
): readonly SqlPriceEdge[] {
  const repByPool = new Map<string, SqlPriceEdge>();
  for (const e of boundEdges) {
    const pKey = touchedPoolKey(e.poolAddress.toLowerCase(), e.poolId);
    if (directHitPoolKeys.has(pKey)) continue;
    if (!repByPool.has(pKey)) {
      repByPool.set(pKey, e);
    }
  }
  const sortedPools = [...repByPool.keys()].sort();
  if (sortedPools.length <= maxPools) {
    return sortedPools.map((k) => repByPool.get(k)!);
  }
  const picked: SqlPriceEdge[] = [];
  for (let i = 0; i < maxPools; i++) {
    const idx = Math.floor((i * sortedPools.length) / maxPools);
    picked.push(repByPool.get(sortedPools[idx]!)!);
  }
  return picked;
}

/**
 * Scores paired same-block, same-timestamp `Pre-tx_k` vs `Post-tx_k` probe outcomes:
 *   - Skips pairs where either side is `unprobeable` or BOTH sides reverted;
 *   - Counts `revert <-> quoted` state flips OR `postAmountOut !== preAmountOut` as causal changes;
 *   - Passes iff `changed / evaluated >= minChangeRatio` (default 25%).
 */
export function scoreRule43CausalOutcomes(
  preOutcomes: readonly Rule43ProbeOutcome[],
  postOutcomes: readonly Rule43ProbeOutcome[],
  minChangeRatio = RULE43_MIN_CHANGE_RATIO,
): Rule43CausalScore {
  const n = Math.min(preOutcomes.length, postOutcomes.length);
  let evaluated = 0;
  let changed = 0;
  for (let i = 0; i < n; i++) {
    const pre = preOutcomes[i]!;
    const post = postOutcomes[i]!;
    if (pre.kind === "unprobeable" || post.kind === "unprobeable") continue;
    if (pre.kind === "revert" && post.kind === "revert") continue;
    evaluated += 1;
    if (pre.kind !== post.kind) {
      changed += 1;
    } else if (pre.kind === "quoted" && post.kind === "quoted" && pre.amountOut !== post.amountOut) {
      changed += 1;
    }
  }
  if (evaluated === 0) {
    return { evaluated: 0, changed: 0, changeRatio: null, passed: null };
  }
  const changeRatio = changed / evaluated;
  return {
    evaluated,
    changed,
    changeRatio,
    passed: changeRatio >= minChangeRatio,
  };
}

/**
 * Shared per-`(contractAddress, selector)` completeness reconciler used identically by BOTH
 * ordinary (`mergeRule43IntoAuditReport`) and Claim (`mergeClaimRule43IntoAuditResult`) Rule 4.3
 * mergers. Missing targets, duplicate same-key outcomes, wrong/orphan keys, or cross-family
 * gaps on a shared contract can NEVER pad or satisfy another required target.
 */
export function reconcileRule43TargetOutcomes(
  outcomes: readonly { readonly contractAddress: string; readonly selector: string }[],
  options?: Rule43MergeReconciliationOptions,
): Rule43TargetReconciliation {
  const normKey = (contractAddress: string, selector: string) =>
    `${contractAddress.toLowerCase()}|${selector.toLowerCase()}`;

  const uniqueKeys = new Set<string>();
  const uniqueCountBySelector = new Map<string, number>();
  const duplicateKeys: string[] = [];
  const duplicateBySelector = new Map<string, string[]>();
  const pushMap = (map: Map<string, string[]>, sel: string, val: string) => {
    let arr = map.get(sel);
    if (!arr) {
      arr = [];
      map.set(sel, arr);
    }
    arr.push(val);
  };

  for (const o of outcomes) {
    const cLow = o.contractAddress.toLowerCase();
    const sLow = o.selector.toLowerCase();
    const k = normKey(cLow, sLow);
    if (uniqueKeys.has(k)) {
      duplicateKeys.push(k);
      pushMap(duplicateBySelector, sLow, k);
    } else {
      uniqueKeys.add(k);
      uniqueCountBySelector.set(sLow, (uniqueCountBySelector.get(sLow) ?? 0) + 1);
    }
  }

  const missingKeys: string[] = [];
  const unexpectedKeys: string[] = [];
  const missingBySelector = new Map<string, string[]>();
  const unexpectedBySelector = new Map<string, string[]>();
  const failureReasonsBySelector = new Map<string, string[]>();
  const globalFailureReasons: string[] = [];
  const addSelReason = (sel: string, msg: string) => {
    let arr = failureReasonsBySelector.get(sel);
    if (!arr) {
      arr = [];
      failureReasonsBySelector.set(sel, arr);
    }
    if (!arr.includes(msg)) arr.push(msg);
  };
  const addGlobalReason = (msg: string) => {
    if (!globalFailureReasons.includes(msg)) globalFailureReasons.push(msg);
  };

  let expectedCount = 0;
  let matchedCount = 0;

  if (options?.expectedTargets !== undefined) {
    const expectedKeySet = new Map<string, { readonly contractAddress: string; readonly selector: string }>();
    for (const t of options.expectedTargets) {
      const cLow = t.contractAddress.toLowerCase();
      const sLow = t.selector.toLowerCase();
      const k = normKey(cLow, sLow);
      if (!expectedKeySet.has(k)) expectedKeySet.set(k, { contractAddress: cLow, selector: sLow });
    }
    expectedCount = expectedKeySet.size;
    for (const [k, t] of expectedKeySet.entries()) {
      if (uniqueKeys.has(k)) {
        matchedCount += 1;
      } else {
        missingKeys.push(k);
        pushMap(missingBySelector, t.selector, k);
        const msg = `Rule 4.3 NOT_EXECUTED: required shared dependency target (${t.contractAddress}, ${t.selector}) is missing from causal precision outcomes`;
        addSelReason(t.selector, msg);
        addGlobalReason(msg);
      }
    }
    for (const k of uniqueKeys) {
      if (!expectedKeySet.has(k)) {
        const [cLow, sLow] = k.split("|") as [string, string];
        unexpectedKeys.push(k);
        pushMap(unexpectedBySelector, sLow, k);
        const msg = `Rule 4.3 INVALID_TARGET: unexpected/orphan outcome (${cLow}, ${sLow}) does not match any expected target`;
        addSelReason(sLow, msg);
        addGlobalReason(msg);
      }
    }
  } else {
    const expectedSelectors = (options?.expectedSelectors ?? []).map((s) => s.toLowerCase());
    const expectedBySelector = new Map<string, number>();
    for (const s of expectedSelectors) {
      expectedBySelector.set(s, (expectedBySelector.get(s) ?? 0) + 1);
    }
    const rawCount = options?.expectedTargetCount ?? 0;
    expectedCount = Math.max(rawCount, expectedSelectors.length);

    if (expectedBySelector.size > 0) {
      for (const [sel, needed] of expectedBySelector.entries()) {
        const have = uniqueCountBySelector.get(sel) ?? 0;
        matchedCount += Math.min(have, needed);
        if (have < needed) {
          const deficit = needed - have;
          for (let i = 0; i < deficit; i++) {
            const k = `missing#${i + 1}|${sel}`;
            missingKeys.push(k);
            pushMap(missingBySelector, sel, k);
          }
          const msg = `Rule 4.3 NOT_EXECUTED: ${sel} required ${needed} unique causal precision target outcome(s), but received only ${have}`;
          addSelReason(sel, msg);
          addGlobalReason(msg);
        }
      }
      for (const k of uniqueKeys) {
        const [cLow, sLow] = k.split("|") as [string, string];
        if (!expectedBySelector.has(sLow)) {
          unexpectedKeys.push(k);
          pushMap(unexpectedBySelector, sLow, k);
          const msg = `Rule 4.3 INVALID_TARGET: unexpected/orphan outcome (${cLow}, ${sLow}) does not match any expected selector`;
          addSelReason(sLow, msg);
          addGlobalReason(msg);
        }
      }
    } else if (expectedCount > 0) {
      matchedCount = Math.min(uniqueKeys.size, expectedCount);
      if (uniqueKeys.size < expectedCount) {
        const deficit = expectedCount - uniqueKeys.size;
        for (let i = 0; i < deficit; i++) {
          missingKeys.push(`missing#${i + 1}|*`);
        }
        addGlobalReason(
          `Rule 4.3 NOT_EXECUTED: ${expectedCount} unique shared contract target(s) required causal replay verification, but only ${uniqueKeys.size} unique outcome(s) were produced`,
        );
      }
    }
    if (expectedCount > 0 && uniqueKeys.size < expectedCount && missingKeys.length === 0) {
      const deficit = expectedCount - uniqueKeys.size;
      for (let i = 0; i < deficit; i++) {
        missingKeys.push(`missing#${i + 1}|*`);
      }
      addGlobalReason(
        `Rule 4.3 NOT_EXECUTED: ${expectedCount} unique target(s) required causal replay verification, but only ${uniqueKeys.size} unique outcome(s) were produced`,
      );
    }
  }

  for (const [sel, dups] of duplicateBySelector.entries()) {
    const msg = `Rule 4.3 DUPLICATE_TARGET: ${sel} received ${dups.length} duplicate outcome(s) (${dups.join(", ")}); duplicate proofs cannot satisfy required targets`;
    addSelReason(sel, msg);
    addGlobalReason(msg);
  }

  const passed =
    missingKeys.length === 0 &&
    duplicateKeys.length === 0 &&
    unexpectedKeys.length === 0;

  return Object.freeze({
    passed,
    expectedCount,
    uniqueOutcomeCount: uniqueKeys.size,
    matchedCount,
    missingKeys: Object.freeze(missingKeys),
    duplicateKeys: Object.freeze(duplicateKeys),
    unexpectedKeys: Object.freeze(unexpectedKeys),
    missingBySelector,
    duplicateBySelector,
    unexpectedBySelector,
    failureReasonsBySelector,
    globalFailureReasons: Object.freeze(globalFailureReasons),
  });
}

/**
 * Merges per-`(contract, family)` Rule 4.3 causal precision outcomes into the Gate 4 audit report
 * so each failing `(contract, family)` fails ONLY its own selector family with full causal evidence,
 * while strictly reconciling every expected `(contract, selector)` target (rejecting missing,
 * duplicate, or wrong/orphan targets).
 */
export function mergeRule43IntoAuditReport(
  baseReport: Rule4AuditReport,
  outcomes: readonly Rule43FamilyContractOutcome[],
  options?: Rule43MergeReconciliationOptions,
): Rule4AuditReport {
  const reconciliation = reconcileRule43TargetOutcomes(outcomes, options);

  if (outcomes.length === 0 && reconciliation.expectedCount === 0 && reconciliation.passed) {
    return {
      ...baseReport,
      rule43Status: "PASS",
      causalPrecisionOutcomes: Object.freeze([]),
      reconciliation,
    };
  }

  const familyResults = new Map<string, Rule4FamilyAuditResult>(baseReport.familyResults);
  const familyRule43Status = new Map<string, Rule43AggregateStatus>();
  let allPassed = baseReport.passed;
  let globalHasFail = false;
  let globalHasNotExecuted = false;
  let globalHasInconclusive = false;
  const allRule43QuarantinedEdgeKeys = new Set<string>();

  const promoteStatus = (
    cur: Rule43AggregateStatus | undefined,
    incoming: Rule43AggregateStatus,
  ): Rule43AggregateStatus => {
    if (cur === "FAIL" || incoming === "FAIL") return "FAIL";
    if (cur === "NOT_EXECUTED" || incoming === "NOT_EXECUTED") return "NOT_EXECUTED";
    if (cur === "INCONCLUSIVE" || incoming === "INCONCLUSIVE") return "INCONCLUSIVE";
    return "PASS";
  };

  const appendFamilyFailure = (sel: string, status: Rule43AggregateStatus, reason: string) => {
    const nextFamStatus = promoteStatus(familyRule43Status.get(sel), status);
    familyRule43Status.set(sel, nextFamStatus);
    const prev = familyResults.get(sel);
    if (prev) {
      const reasons = prev.failureReasons.includes(reason)
        ? prev.failureReasons
        : Object.freeze([...prev.failureReasons, reason]);
      familyResults.set(sel, {
        ...prev,
        passed: false,
        rule43Status: nextFamStatus,
        failureReasons: reasons,
      });
    } else {
      familyResults.set(sel, {
        selector: sel,
        passed: false,
        auditedEdges: 0,
        rule43Status: nextFamStatus,
        failureReasons: Object.freeze([reason]),
        failedProgramKeys: new Map(),
      });
    }
  };

  const formatOutcomeReason = (o: Rule43FamilyContractOutcome, status: Rule43OutcomeStatus, sel: string): string => {
    if (status === "FAIL") {
      return (
        o.failureReason ??
        `Rule 4.3 FAIL (CAUSAL_TOUCH_NO_OP_FANOUT): unscoped shared contract ${o.contractAddress} woke ${o.totalPhysicalPools} physical pools in ${sel}, but only ${o.changedPools}/${o.evaluatedPools} (${((o.changeRatio ?? 0) * 100).toFixed(1)}%) sampled indirect pools changed quote across ${o.sampledTxCount} tx(s) (tx=${o.bestTxHash?.slice(0, 14) ?? "n/a"}...)`
      );
    }
    const diagStr = formatRule43SkipCounts(o.skipCounts);
    const diagSuffix = diagStr.length > 0 ? `, diag=${diagStr}` : "";
    return (
      o.failureReason ??
      `Rule 4.3 INCONCLUSIVE: unscoped shared contract ${o.contractAddress} (${o.totalPhysicalPools} physical pools in ${sel}) could not complete causal replay verification (evaluated=${o.evaluatedPools}, sampledTxs=${o.sampledTxCount}${diagSuffix}); fail-closed until causal proof passes`
    );
  };

  // Group outcomes by selector so pool-drop coverage can be evaluated coherently across ALL
  // failing/inconclusive Rule 4.3 contracts affecting the same selector.
  const nonPassOutcomesBySelector = new Map<
    string,
    Array<{ readonly outcome: Rule43FamilyContractOutcome; readonly status: Rule43OutcomeStatus }>
  >();

  for (const o of outcomes) {
    const status: Rule43OutcomeStatus = o.status ?? (o.passed ? "PASS" : "FAIL");
    const sel = o.selector.toLowerCase();
    if (status === "PASS") {
      const nextFamStatus = promoteStatus(familyRule43Status.get(sel), "PASS");
      familyRule43Status.set(sel, nextFamStatus);
      const prev = familyResults.get(sel);
      if (prev && prev.rule43Status === undefined) {
        familyResults.set(sel, { ...prev, rule43Status: nextFamStatus });
      }
      continue;
    }
    let arr = nonPassOutcomesBySelector.get(sel);
    if (!arr) {
      arr = [];
      nonPassOutcomesBySelector.set(sel, arr);
    }
    arr.push({ outcome: o, status });
  }

  const dropPolicy = options?.poolDropPolicy?.enabled ? options.poolDropPolicy : undefined;
  const minSurvivingRatio = dropPolicy?.minSurvivingRatio ?? RULE43_MIN_SURVIVING_COVERAGE_RATIO;
  const auditedEdgesBySel = new Map<string, SqlPriceEdge[]>();
  const allTableEdgesBySel = new Map<string, SqlPriceEdge[]>();
  if (dropPolicy) {
    for (const e of dropPolicy.auditedEdges) {
      const sel = e.selector.toLowerCase();
      let arr = auditedEdgesBySel.get(sel);
      if (!arr) {
        arr = [];
        auditedEdgesBySel.set(sel, arr);
      }
      arr.push(e);
    }
    const tableSource = dropPolicy.allTableEdges ?? dropPolicy.auditedEdges;
    for (const e of tableSource) {
      const sel = e.selector.toLowerCase();
      let arr = allTableEdgesBySel.get(sel);
      if (!arr) {
        arr = [];
        allTableEdgesBySel.set(sel, arr);
      }
      arr.push(e);
    }
  }

  const globalReconciliationUnattributedFail =
    !reconciliation.passed && reconciliation.failureReasonsBySelector.size === 0;

  for (const [sel, nonPassItems] of nonPassOutcomesBySelector.entries()) {
    const hasMissingRpcSynthesized = nonPassItems.some(({ outcome }) =>
      Boolean(outcome.failureReason?.includes("missing_rpc_or_prober")),
    );
    const hasReconciliationDefectForSel =
      globalReconciliationUnattributedFail ||
      reconciliation.missingBySelector.has(sel) ||
      reconciliation.duplicateBySelector.has(sel) ||
      reconciliation.unexpectedBySelector.has(sel);

    let resolvedByPoolDrop = false;
    if (dropPolicy && !hasMissingRpcSynthesized && !hasReconciliationDefectForSel) {
      const badContracts = new Set(nonPassItems.map(({ outcome }) => outcome.contractAddress.toLowerCase()));
      const selTableEdges = allTableEdgesBySel.get(sel) ?? [];
      const selAuditedEdges = auditedEdgesBySel.get(sel) ?? [];
      const badPhysicalPools = new Set<string>();
      for (const e of selTableEdges) {
        const touches = dropPolicy.touchesByEdgeKey.get(e.candidateInstanceKey) ?? [];
        const hitsBad = touches.some(
          (t) =>
            t.poolId == null &&
            !t.activity?.on.includes("asset-scoped-pool") &&
            badContracts.has(t.poolAddress.toLowerCase()),
        );
        if (hitsBad) {
          badPhysicalPools.add(touchedPoolKey(e.poolAddress.toLowerCase(), e.poolId));
        }
      }
      // Drop EVERY edge (both directions & dormant) of every affected physical pool in this selector.
      const droppedEdgeKeysForSel = new Set<string>();
      for (const e of selTableEdges) {
        const pk = touchedPoolKey(e.poolAddress.toLowerCase(), e.poolId);
        if (badPhysicalPools.has(pk)) {
          droppedEdgeKeysForSel.add(e.candidateInstanceKey);
        }
      }

      if (selAuditedEdges.length > 0 && droppedEdgeKeysForSel.size > 0) {
        const alreadyQ = dropPolicy.alreadyQuarantinedEdgeKeys;
        let droppedOrAlreadyQAudited = 0;
        let totalQuoted = 0;
        let droppedOrAlreadyQQuoted = 0;
        for (const e of selAuditedEdges) {
          const k = e.candidateInstanceKey;
          const isDropped = Boolean(alreadyQ?.has(k) || droppedEdgeKeysForSel.has(k));
          if (isDropped) droppedOrAlreadyQAudited += 1;
          if (dropPolicy.quotedEdgeKeys?.has(k)) {
            totalQuoted += 1;
            if (isDropped) droppedOrAlreadyQQuoted += 1;
          }
        }
        const auditedSurvivingRatio = (selAuditedEdges.length - droppedOrAlreadyQAudited) / selAuditedEdges.length;
        const quotedSurvivingCount = totalQuoted - droppedOrAlreadyQQuoted;
        const quotedSurvivingRatio = totalQuoted > 0 ? quotedSurvivingCount / totalQuoted : 1;
        const effQuotable = dropPolicy.effectiveQuotableCountBySelector?.get(sel) ?? 0;
        const effectiveQuotableRatio =
          effQuotable > 0 && totalQuoted > 0 ? quotedSurvivingCount / effQuotable : 1;
        const worstRatio = Math.min(auditedSurvivingRatio, quotedSurvivingRatio, effectiveQuotableRatio);

        if (worstRatio >= minSurvivingRatio) {
          resolvedByPoolDrop = true;
          for (const k of droppedEdgeKeysForSel) allRule43QuarantinedEdgeKeys.add(k);
          const nextFamStatus = promoteStatus(familyRule43Status.get(sel), "PASS");
          familyRule43Status.set(sel, nextFamStatus);
          const prev = familyResults.get(sel);
          const sortedContracts = Object.freeze([...badContracts].sort());
          const sortedDroppedKeys = Object.freeze([...droppedEdgeKeysForSel].sort());
          if (prev) {
            familyResults.set(sel, {
              ...prev,
              rule43Status: nextFamStatus,
              rule43QuarantinedContracts: sortedContracts,
              rule43QuarantinedPoolCount: badPhysicalPools.size,
              rule43QuarantinedEdgeCount: droppedEdgeKeysForSel.size,
              rule43QuarantinedEdgeKeys: sortedDroppedKeys,
              rule43SurvivingRatio: worstRatio,
            });
          } else {
            familyResults.set(sel, {
              selector: sel,
              passed: true,
              auditedEdges: selAuditedEdges.length,
              failureReasons: Object.freeze([]),
              failedProgramKeys: new Map(),
              rule43Status: nextFamStatus,
              rule43QuarantinedContracts: sortedContracts,
              rule43QuarantinedPoolCount: badPhysicalPools.size,
              rule43QuarantinedEdgeCount: droppedEdgeKeysForSel.size,
              rule43QuarantinedEdgeKeys: sortedDroppedKeys,
              rule43SurvivingRatio: worstRatio,
            });
          }
        }
      }
    }

    if (resolvedByPoolDrop) continue;

    allPassed = false;
    for (const { outcome, status } of nonPassItems) {
      if (status === "FAIL") globalHasFail = true;
      else globalHasInconclusive = true;
      appendFamilyFailure(sel, status, formatOutcomeReason(outcome, status, sel));
    }
  }

  if (!reconciliation.passed) {
    allPassed = false;
    globalHasNotExecuted = true;
    if (reconciliation.failureReasonsBySelector.size > 0) {
      for (const [sel, reasons] of reconciliation.failureReasonsBySelector.entries()) {
        for (const r of reasons) {
          appendFamilyFailure(sel, "NOT_EXECUTED", r);
        }
      }
    } else {
      const fallbackSelectors = [...familyResults.keys()];
      for (const sel of fallbackSelectors) {
        for (const r of reconciliation.globalFailureReasons) {
          appendFamilyFailure(sel, "NOT_EXECUTED", r);
        }
      }
    }
  }

  const rule43Status: Rule43AggregateStatus = globalHasFail
    ? "FAIL"
    : globalHasNotExecuted
      ? "NOT_EXECUTED"
      : globalHasInconclusive
        ? "INCONCLUSIVE"
        : "PASS";

  return {
    passed: allPassed && rule43Status === "PASS" && reconciliation.passed,
    familyResults,
    globalSingletonViolations: baseReport.globalSingletonViolations,
    rule43Status,
    causalPrecisionOutcomes: Object.freeze([...outcomes]),
    reconciliation,
    ...(allRule43QuarantinedEdgeKeys.size > 0
      ? { rule43QuarantinedEdgeKeys: allRule43QuarantinedEdgeKeys }
      : {}),
  };
}
