import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import { keccak256 } from "ethers";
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
import {
  canonicalPhysicalPoolId,
  padAssetPoolId,
  touchedPoolKey,
  type PoolActivityRule,
  type PoolLogScopes,
} from "./pool-leg-refresh.js";
import { buildSqlPoolLegResolverFromActivity } from "./sql-pool-leg-resolver.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import { streamJsonArray } from "./sql-incremental-window-cli.js";
import type { SqlExtraPoolTouch } from "./strict-production-runtime-session.js";
import { selectorExecutionResourceKey } from "./venues/selector-execution-keys.js";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";
import {
  BALANCER_V3_VAULT_ADDRESSES,
  BANCOR_V3_NETWORK,
  EXTRA_TOUCH_CONSTANT_RATE_RAIL_ADDRESSES,
  KNOWN_ASSET_SCOPED_POOL_ADDRESSES,
  KNOWN_SCOPED_SINGLETON_ADDRESSES,
  MORPHO_ADAPTIVE_CURVE_IRM,
  PER_POOL_ADDRESS_SCOPED_SINGLETON_ADDRESSES,
  UNISWAP_V4_POOL_ID_SCOPED_HOOK_ADDRESSES,
} from "./venues/production-pool-log-scopes.js";

const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

const WETH_LOWER = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const PERMIT2_LOWER = "0x000000000022d473030f116ddee9f6b43ac78ba3";
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const FLUID_LIQUIDITY_LOWER = "0x52aa899454998be5b000ad077a46bbe360f4e497";
const ERC20_TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ERC20_APPROVAL_TOPIC0 = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const WETH_DEPOSIT_TOPIC0 = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WETH_WITHDRAWAL_TOPIC0 = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";

export const TOUCH_BINDINGS_FORMAT = "parquet-edge-touch-bindings/v1" as const;
export const TOUCH_BINDINGS_SCHEMA_VERSION = 1 as const;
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
  readonly distinctTransferTokens: number;
  readonly sampleLog: WitnessLogSample | null;
  /** Up to 8 recent distinct txHashes where this contract emitted a log (preferring non-ERC20 business logs). */
  readonly sampleTxHashes?: readonly string[];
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
}

export interface TouchBindingsTableHeader {
  readonly format: typeof TOUCH_BINDINGS_FORMAT;
  readonly schemaVersion: typeof TOUCH_BINDINGS_SCHEMA_VERSION;
  readonly sourceEdgesSha256: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly rowCount: number;
  readonly boundEdgeCount: number;
  readonly quarantinedEdgeCount?: number;
  readonly totalExtraTouches: number;
  readonly totalExtraResourceKeys: number;
}

export interface SerializedTouchEntry {
  readonly a: string; // poolAddress
  readonly p?: string | null; // poolId
  readonly n?: string | null; // poolNamespace
  readonly o: readonly PoolActivityRule["on"][number][]; // activity.on
  readonly t?: readonly string[]; // activity.assets
}

export interface SerializedEdgeTouchBindingRow {
  readonly k: string; // candidateInstanceKey
  readonly t?: readonly SerializedTouchEntry[]; // sqlExtraPoolTouches
  readonly r?: readonly string[]; // extra stateResourceKeys (CALL-only liquidity pools/vaults)
  readonly q?: boolean; // quarantined due to untrackable silent external state
}

export interface LoadedTouchBindingsTable {
  readonly header: TouchBindingsTableHeader;
  readonly sha256: string;
  readonly seenEdgeKeys: ReadonlySet<string>;
  readonly quarantinedEdgeKeys: ReadonlySet<string>;
  readonly sqlExtraPoolTouches: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  readonly sqlExtraResourceKeys: ReadonlyMap<string, readonly string[]>;
}

export interface ParquetTouchBindingExtractionOutput {
  readonly filePath: string;
  readonly sha256: string;
  readonly header: TouchBindingsTableHeader;
  readonly loaded: LoadedTouchBindingsTable;
  readonly edgeFacts: ReadonlyMap<string, EdgeGroundTruthRefreshFact>;
  readonly externalContractFacts: ReadonlyMap<string, ExternalContractLogFact>;
  readonly singletonTopicFacts: readonly SingletonTopicSampleFact[];
  readonly colabSessions: readonly ColabSessionReceipt[];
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
): Set<string> {
  const out = new Set<string>();
  if (edge.poolId !== null) {
    const canon = canonicalPhysicalPoolId(edge.poolId);
    if (canon) out.add(canon.toLowerCase());
  }
  const hex = call.inputHead.startsWith("0x") ? call.inputHead.slice(10).toLowerCase() : "";
  const wordCount = Math.floor(hex.length / 64);

  for (let w = 0; w < wordCount; w++) {
    const word = hex.slice(w * 64, (w + 1) * 64);
    out.add(`0x${word}`);
  }
  // 3-word struct hash (Ekubo PoolKey: token0, token1, config)
  for (let w = 0; w + 3 <= wordCount; w++) {
    const slice3 = hex.slice(w * 64, (w + 3) * 64);
    out.add(keccak256(`0x${slice3}`).toLowerCase());
  }
  // 5-word struct hash (Uniswap V4 PoolKey & Morpho MarketParams)
  for (let w = 0; w + 5 <= wordCount; w++) {
    const slice5 = hex.slice(w * 64, (w + 5) * 64);
    out.add(keccak256(`0x${slice5}`).toLowerCase());
  }
  // Fluid Liquidity operate(user=sender, token)
  if (call.target === FLUID_LIQUIDITY_LOWER) {
    if (isNonZeroAddress(call.sender)) out.add(padAssetPoolId(call.sender));
    for (const tok of [edge.tokenIn, edge.tokenOut]) {
      const normalized = /^0x0{40}$/i.test(tok) ? "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" : tok.toLowerCase();
      if (isNonZeroAddress(normalized)) out.add(padAssetPoolId(normalized));
    }
  }
  // Per-pool / per-vault controllers keyed by `padAssetPoolId(poolOrVaultAddress)`
  if (PER_POOL_ADDRESS_SCOPED_SINGLETON_ADDRESSES.has(call.target.toLowerCase())) {
    if (isNonZeroAddress(edge.poolAddress)) out.add(padAssetPoolId(edge.poolAddress));
    if (isNonZeroAddress(call.sender)) out.add(padAssetPoolId(call.sender));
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

function subtreeMatchesMultiTxEdge(edge: SqlPriceEdge, rec: ExtractedSubtreeRecord): boolean {
  const sel = edge.selector.toLowerCase();
  if (sel === "0x48c89491") {
    if (rec.rootSelector !== "0xf3cd914c" || rec.rootInputHead.length < 330 || !edge.poolId) return false;
    const computedId = keccak256(`0x${rec.rootInputHead.slice(10, 330)}`).toLowerCase();
    return computedId === edge.poolId.toLowerCase();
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
  const scopedSingletons = new Set<string>();
  for (const addr of KNOWN_SCOPED_SINGLETON_ADDRESSES) {
    if (!BALANCER_V3_VAULT_ADDRESSES.has(addr)) scopedSingletons.add(addr.toLowerCase());
  }
  for (const addr of options.extraScopedSingletonAddresses ?? []) {
    if (isNonZeroAddress(addr)) scopedSingletons.add(addr.toLowerCase());
  }
  // Probe Balancer V3 Vaults dynamically against current `poolLogScopes`:
  // in Phase 1 (before BalV3 decoder is registered), `poolLogScopes` returns `null` so Rule 4
  // catches `0xba133333...` as an UNREGISTERED_SINGLETON_VAULT; in Phase 2 (after registration),
  // `poolLogScopes` returns `[paddedPool]` so they automatically enter `scopedSingletons`!
  const BAL_V3_SWAP_PROBE_TOPIC0 = "0x0874b2d545cb271cdbda4e093020c452328b24af12382ed62c4d00f5c26709db";
  const DUMMY_PADDED_POOL = "0x0000000000000000000000001111111111111111111111111111111111111111";
  for (const balV3Candidate of [
    "0xba1333333333a1ba1108e8412f11850a5c319ba9",
    "0xff00009c1a83ec25434522ef355b99e9a70000ff",
    "0x955244edc797a1c1b04134b600f819ac23c76081",
    "0x975435d633df71340d44df31563911d26592fad4",
  ]) {
    const probeDecoded = options.poolLogScopes({
      address: balV3Candidate,
      topics: [BAL_V3_SWAP_PROBE_TOPIC0, DUMMY_PADDED_POOL, DUMMY_PADDED_POOL, DUMMY_PADDED_POOL],
      data: "0x" + "0".repeat(256),
    });
    if (Array.isArray(probeDecoded) && probeDecoded.length === 1) {
      scopedSingletons.add(balV3Candidate);
    }
  }

  const defList: SelectorNativeExecutionDefinition[] =
    options.definitions instanceof Map
      ? [...options.definitions.values()]
      : [...(options.definitions as Iterable<SelectorNativeExecutionDefinition>)];
  const assetScopedSelectors = new Set<string>();
  if (Boolean(options.poolLogScopes.readAssets)) {
    for (const cs of ["0xa415bcad", "0xf3fef3a3", "0x4b8a3529"]) assetScopedSelectors.add(cs);
    for (const def of defList) {
      if ((def.directState?.on as readonly string[] | undefined)?.includes("asset-scoped-pool")) {
        assetScopedSelectors.add(def.selector.toLowerCase());
      }
    }
  }

  const assetScoped = new Set<string>();
  if (Boolean(options.poolLogScopes.readAssets)) {
    for (const a of KNOWN_ASSET_SCOPED_POOL_ADDRESSES) assetScoped.add(a.toLowerCase());
  }
  for (const addr of options.extraAssetScopedAddresses ?? []) {
    if (isNonZeroAddress(addr)) assetScoped.add(addr.toLowerCase());
  }
  if (assetScopedSelectors.size > 0 && options.edges) {
    for (const e of options.edges) {
      if (assetScopedSelectors.has(e.selector.toLowerCase()) && isNonZeroAddress(e.poolAddress)) {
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
  readonly siblingPoolLogs?: readonly WitnessLogSample[];
  readonly externalContractFacts: ReadonlyMap<string, ExternalContractLogFact>;
  readonly leafWriteFacts: ReadonlyMap<string, ZeroLogLeafWriteFact>;
  readonly poolLogScopes: PoolLogScopes;
  readonly scopedSingletonAddresses: ReadonlySet<string>;
  readonly assetScopedAddresses: ReadonlySet<string>;
  readonly verifiedOracleTouchTargets?: ReadonlySet<string>;
}): {
  readonly touches: readonly SqlExtraPoolTouch[];
  readonly resourceKeys: readonly string[];
  readonly fact: EdgeGroundTruthRefreshFact;
} {
  const { edge, subtrees } = input;
  const selfAddr = edge.poolAddress.toLowerCase();
  const primary = subtrees[0] ?? null;

  const callsByTarget = new Map<
    string,
    { hasCall: boolean; calls: ExtractedExternalCall[] }
  >();
  const allSettledTokens = new Set<string>();
  const allSubtreeLogs: WitnessLogSample[] = [];
  const rawExternalCalls: ExtractedExternalCall[] = [];

  for (const st of subtrees) {
    for (const tok of st.settledTokens) allSettledTokens.add(tok.toLowerCase());
    for (const l of st.subtreeLogs) allSubtreeLogs.push(l);
    for (const c of st.externalCalls) rawExternalCalls.push(c);
  }

  // Direct protocol call targets (e.g. CurveRouterNG calling `stETH.submit` or `scrvUSD.deposit`)
  // are active protocol pools even if `tokenOut` is the share token itself (standard ERC-20 transfer/balanceOf
  // selectors were already stripped by `parquet-trace-worker.mjs`).
  const directProtocolCallTargets = new Set<string>();
  for (const c of rawExternalCalls) {
    if (c.kind === "call" && c.sel !== "0x" && c.sender.toLowerCase() === selfAddr) {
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

  for (const st of subtrees) {
    for (const c of st.externalCalls) {
      const s = c.sender.toLowerCase();
      const t = c.target.toLowerCase();
      if (!isNonZeroAddress(t) || t === selfAddr || t === WETH_LOWER || t === PERMIT2_LOWER) continue;
      // Skip sub-calls originating FROM inside settled ERC-20 token implementations.
      if (tokenInternalActors.has(s)) continue;
      // Skip EIP-1967 Beacon Proxy `implementation()` code-pointer lookups.
      if (c.kind === "staticcall" && c.sel === "0x5c60da1b") continue;
      // Skip pure empty-calldata Native ETH settlement payout (`receive()` fallback to caller/recipient).
      if (
        c.kind === "call" &&
        c.sel === "0x" &&
        (edge.tokenOut.toLowerCase() === ZERO_ADDR || st.rootInputHead.includes(t.slice(2)))
      ) {
        continue;
      }
      let entry = callsByTarget.get(t);
      if (!entry) {
        entry = { hasCall: false, calls: [] };
        callsByTarget.set(t, entry);
      }
      if (c.kind === "call") entry.hasCall = true;
      entry.calls.push(c);
    }
  }

  const touches: SqlExtraPoolTouch[] = [];
  const resourceKeys = new Set<string>();
  const dependencies: GroundTruthExternalDependency[] = [];
  const silentExternalTargets: string[] = [];
  const unresolvedSingletonTargets: string[] = [];
  const seenTouchKey = new Set<string>([touchedPoolKey(selfAddr, edge.poolId)]);

  for (const [target, info] of [...callsByTarget.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const kind: "call" | "staticcall" = info.hasCall ? "call" : "staticcall";

    // Branch 1: Registered poolId-scoped Singleton Vault
    if (input.scopedSingletonAddresses.has(target)) {
      const candidateIds = new Set<string>();
      for (const c of info.calls) {
        for (const id of extractCandidatePoolIdsFromCalldata(edge, c)) {
          candidateIds.add(id);
        }
      }
      const targetLogs = allSubtreeLogs.filter((l) => l.address === target);
      const decodedByPid = new Map<string, WitnessLogSample>();
      for (const l of targetLogs) {
        const ids = input.poolLogScopes(l);
        if (Array.isArray(ids)) {
          for (const id of ids) {
            const canon = canonicalPhysicalPoolId(id);
            if (canon && !decodedByPid.has(canon)) {
              decodedByPid.set(canon, l);
            }
          }
        }
      }

      let matchedPids: string[] = [...decodedByPid.keys()].filter((pid) => candidateIds.has(pid));
      if (matchedPids.length === 0 && decodedByPid.size > 0) {
        // All logs in `allSubtreeLogs` were emitted inside this edge's pruned swap subtree (e.g. 2-pool Balancer V2 batchSwap).
        matchedPids = [...decodedByPid.keys()];
      }
      if (matchedPids.length === 0 && kind === "staticcall" && candidateIds.size > 0) {
        // Exclude raw storage-slot `extsload` selectors where the bytes32 argument is a keccak storage slot rather than a poolId.
        const EXTSLOAD_SELS = new Set(["0xf135baaa", "0x35fd631a", "0xdbd035ff"]);
        const KECCAK_ID_SINGLETONS = new Set([
          "0x000000000004444c5dc75cb358380d2e3de08a90",
          "0xba12222222228d8ba445958a75a0704d566bf2c8",
          "0x00000000000014aa86c5d3c41765bb24e11bd701",
          "0xe0e0e08a6a4b9dc7bd67bcb7aade5cf48157d444",
          "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb",
          MORPHO_ADAPTIVE_CURVE_IRM,
          ...UNISWAP_V4_POOL_ID_SCOPED_HOOK_ADDRESSES,
        ]);
        const isKeccakSingleton = KECCAK_ID_SINGLETONS.has(target);
        const nonExtsloadIds = new Set<string>();
        for (const c of info.calls) {
          if (EXTSLOAD_SELS.has(c.sel)) continue;
          for (const id of extractCandidatePoolIdsFromCalldata(edge, c)) {
            if (
              /^0x[0-9a-f]{64}$/i.test(id) &&
              !/^0x0{64}$/i.test(id) &&
              (!isKeccakSingleton || !/^0x0{56}[0-9a-f]{8}$/i.test(id))
            ) {
              nonExtsloadIds.add(id);
            }
          }
        }
        if (nonExtsloadIds.size > 0) {
          matchedPids = [...nonExtsloadIds];
        }
      }

      if (matchedPids.length === 0) {
        // Only flag unresolved if `target` actually emitted pool-state logs in this subtree (not pure `[]` custody/ERC6909 ledger logs).
        const hasStateTargetLog = targetLogs.some((l) => {
          const ids = input.poolLogScopes(l);
          return ids === null || ids.length > 0;
        });
        if (hasStateTargetLog) {
          unresolvedSingletonTargets.push(target);
        }
        continue;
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
          const extSample = input.externalContractFacts.get(target)?.sampleLog ?? null;
          if (extSample && extSample.topics.length >= 2) {
            const candidateLog: WitnessLogSample = {
              address: target,
              topics: [extSample.topics[0]!, pid, ...extSample.topics.slice(2)],
              data: extSample.data,
            };
            const dec = input.poolLogScopes(candidateLog);
            if (Array.isArray(dec) && dec.some((d) => canonicalPhysicalPoolId(d) === pid)) {
              singletonWitnessLog = candidateLog;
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

    // Branch 2: Registered asset-scoped Shared Pool (Aave, Spark, Silo, Comet)
    if (input.assetScopedAddresses.has(target) && input.poolLogScopes.readAssets) {
      const candidateAssets = extractCandidateAssetsFromCalldata(edge, info.calls, [...allSettledTokens]);
      const targetLogs = allSubtreeLogs.filter((l) => l.address === target);
      const matchedAssets = new Set<string>();
      let chosenLog: WitnessLogSample | null = null;
      for (const l of targetLogs) {
        const assets = input.poolLogScopes.readAssets(l);
        if (Array.isArray(assets) && assets.length > 0) {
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
      if (matchedAssets.size === 0) {
        for (const rawTok of [edge.tokenIn.toLowerCase(), edge.tokenOut.toLowerCase()]) {
          const tok = target === BANCOR_V3_NETWORK && /^0x0{40}$/i.test(rawTok)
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
            const sAssets = input.poolLogScopes.readAssets(extSample);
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
            // Canonical Aave/Spark ReserveDataUpdated(address indexed reserve, ...) event
            assetWitnessLog = {
              address: target,
              topics: [
                "0x804c9b842b2748a22bb64b345453a3de7ca54a6ca45ce00d415894979e22897a",
                padAssetPoolId(sortedAssets[0]!),
              ],
              data: "0x" + "0".repeat(320),
            };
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
      // 0-log contract: distinguish static config/stateless router from Eternal Storage (`RocketStorage`)
      const lw = input.leafWriteFacts.get(target);
      if (kind === "staticcall" && lw && lw.writeCount > 0) {
        // Co-emitters are a union over the window. A pool log on one write
        // cannot cover another transaction which emitted no business logs.
        const selfEmits = lw.coEmittingLogAddrs.includes(selfAddr);
        const hasSilentOracleWrites = (lw.zeroLogWriteCount ?? 0) > 0 &&
          input.verifiedOracleTouchTargets?.has(target);
        if (selfEmits && !hasSilentOracleWrites) continue;
        const writers = lw.coEmittingLogAddrs.filter(
          (w) =>
            isNonZeroAddress(w) &&
            w !== selfAddr &&
            !input.scopedSingletonAddresses.has(w) &&
            !input.assetScopedAddresses.has(w) &&
            (input.externalContractFacts.get(w)?.distinctTransferTokens ?? 0) <= 12 &&
            (input.externalContractFacts.get(w)?.nonErc20LogCount ?? 1) > 0,
        );
        if (writers.length === 0 || hasSilentOracleWrites) {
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
          for (const w of writers) {
            const tKey = touchedPoolKey(w, null);
            if (seenTouchKey.has(tKey)) continue;
            seenTouchKey.add(tKey);
            const touch: SqlExtraPoolTouch = Object.freeze({
              poolAddress: w,
              poolId: null,
              activity: Object.freeze({
                on: Object.freeze(["call-target", "log-emitter"] as const),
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

    // Constant 1:1 zero-fee settlement rails (e.g. LitePSM tin=0/tout=0) remain tracked when they are
    // the primary pool (`selfAddr === target`), but never alter downstream vault/pool exchange rates.
    if (EXTRA_TOUCH_CONSTANT_RATE_RAIL_ADDRESSES.has(target)) {
      continue;
    }

    const tKey = touchedPoolKey(target, null);
    if (seenTouchKey.has(tKey)) continue;
    seenTouchKey.add(tKey);

    const witnessLog = localTargetLogs[0] ?? extFact?.sampleLog ?? null;
    // If `target` is a declared stateless Router whose business logs decode to `[]` (ledgerEvents),
    // skip binding the stateless router itself (its inner stateful pool/Vault calls were already traversed).
    if (witnessLog) {
      const routerScope = input.poolLogScopes(witnessLog);
      if (Array.isArray(routerScope) && routerScope.length === 0) {
        continue;
      }
    }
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
          on: Object.freeze(["call-target", "log-emitter", "asset-transfer-endpoint"] as const),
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
          on: Object.freeze(["call-target", "log-emitter"] as const),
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
  readonly quarantinedEdgeKeys?: ReadonlySet<string>;
}): { readonly sha256: string; readonly header: TouchBindingsTableHeader } {
  let boundEdgeCount = 0;
  let quarantinedEdgeCount = 0;
  let totalExtraTouches = 0;
  let totalExtraResourceKeys = 0;
  const bodyLines: string[] = [];

  for (const edge of options.edges) {
    const k = edge.candidateInstanceKey;
    const rawTouches = options.touchesByEdgeKey.get(k) ?? [];
    const rawRes = options.resourceKeysByEdgeKey.get(k) ?? [];
    const isQuarantined = options.quarantinedEdgeKeys?.has(k) === true;
    if (rawTouches.length > 0) boundEdgeCount += 1;
    if (isQuarantined) quarantinedEdgeCount += 1;
    totalExtraTouches += rawTouches.length;
    totalExtraResourceKeys += rawRes.length;

    const row: SerializedEdgeTouchBindingRow = {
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
    };
    bodyLines.push(JSON.stringify(row));
  }

  const header: TouchBindingsTableHeader = Object.freeze({
    format: TOUCH_BINDINGS_FORMAT,
    schemaVersion: TOUCH_BINDINGS_SCHEMA_VERSION,
    sourceEdgesSha256: options.sourceEdgesSha256,
    fromBlock: options.fromBlock,
    toBlock: options.toBlock,
    rowCount: options.edges.length,
    boundEdgeCount,
    quarantinedEdgeCount,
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

export function loadVerifiedTouchBindingsTableSync(
  filePath: string,
  expectedSha256?: string,
  options?: { readonly enforceSourceEdgesSha256?: string },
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
  assert.equal(header.format, TOUCH_BINDINGS_FORMAT, `unexpected touch bindings format in ${resolved}`);
  assert.equal(header.schemaVersion, TOUCH_BINDINGS_SCHEMA_VERSION, `unexpected touch bindings schemaVersion`);
  if (options?.enforceSourceEdgesSha256 !== undefined) {
    assert.equal(
      header.sourceEdgesSha256,
      options.enforceSourceEdgesSha256.toLowerCase(),
      `touch bindings sourceEdgesSha256 (${header.sourceEdgesSha256}) differs from active swap manifest edgeSha256 (${options.enforceSourceEdgesSha256})`,
    );
  }

  const seenEdgeKeys = new Set<string>();
  const quarantinedEdgeKeys = new Set<string>();
  const sqlExtraPoolTouches = new Map<string, readonly SqlExtraPoolTouch[]>();
  const sqlExtraResourceKeys = new Map<string, readonly string[]>();

  let pos = firstNl + 1;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl < 0 ? text.length : nl;
    const line = text.slice(pos, end).trim();
    pos = end + 1;
    if (!line) continue;
    const row = JSON.parse(line) as SerializedEdgeTouchBindingRow;
    assert(typeof row.k === "string" && row.k.length > 0 && !seenEdgeKeys.has(row.k), "invalid or duplicate touch binding key");
    seenEdgeKeys.add(row.k);
    if (row.q === true) quarantinedEdgeKeys.add(row.k);
    if (Array.isArray(row.t) && row.t.length > 0) {
      const list: SqlExtraPoolTouch[] = row.t.map((entry) =>
        Object.freeze({
          poolAddress: entry.a.toLowerCase(),
          poolId: entry.p ?? null,
          ...(entry.n != null ? { poolNamespace: entry.n } : {}),
          activity: Object.freeze({
            on: Object.freeze([...entry.o]),
            assets: Object.freeze([...(entry.t ?? [])]),
          }),
        }),
      );
      sqlExtraPoolTouches.set(row.k, Object.freeze(list));
    }
    if (Array.isArray(row.r) && row.r.length > 0) {
      sqlExtraResourceKeys.set(row.k, Object.freeze([...row.r]));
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
  });
}

/**
 * Execute the 100% Zero-RPC GCS Parquet TouchBinding & Rule 4 Fact Extraction pipeline
 * on top of the shared `runParquetSegmentSchedule` scheduler.
 */
export async function extractParquetTouchBindingsAndFacts(options: {
  readonly storeUri?: string;
  readonly manifest?: ParquetStoreManifest;
  readonly fromBlock?: number;
  readonly toBlock?: number;
  readonly edges: readonly SqlPriceEdge[];
  readonly sourceEdgesSha256: string;
  readonly edgesDir?: string;
  readonly touchBindingsDir: string;
  readonly fallbackWitnesses?: ReadonlyMap<string, { readonly txHash: string; readonly callPath: string; readonly innerSwapPath?: string | null }>;
  readonly definitions: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  readonly poolLogScopes: PoolLogScopes;
  /** Sealed offline `oracleTouch` reachability facts (`edgeKey -> verified oracle target addresses`, 0 RPC in Gate 4). */
  readonly verifiedOracleTouchTargetsByEdge?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly extraScopedSingletonAddresses?: Iterable<string>;
  readonly extraAssetScopedAddresses?: Iterable<string>;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
  readonly localCacheDir?: string | null;
}): Promise<ParquetTouchBindingExtractionOutput> {
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  const manifest = options.manifest ?? (await readParquetStoreManifest(storeUri));
  const winFrom = options.fromBlock ?? manifest.window.fromBlock;
  const winTo = options.toBlock ?? manifest.window.toBlock;
  const colabSessions: ColabSessionReceipt[] = [];

  await fsp.mkdir(options.touchBindingsDir, { recursive: true });
  const subtreeCachePath = path.join(options.touchBindingsDir, "witness-subtrees-cache.ndjson.gz");
  const outBindingsPath = path.join(options.touchBindingsDir, "edge-touch-bindings.ndjson.gz");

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
      if (sel === "0x48c89491") {
        multiTxPools.add(edge.poolAddress.toLowerCase());
        multiTxSelectors.add("0xf3cd914c");
      } else {
        multiTxPools.add(edge.poolAddress.toLowerCase());
        multiTxSelectors.add(sel);
      }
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
  const recordExternalCalls = (rec: ExtractedSubtreeRecord | undefined) => {
    if (!rec) return;
    for (const c of rec.externalCalls) {
      if (!isNonZeroAddress(c.target) || c.target === WETH_LOWER || c.target === PERMIT2_LOWER) continue;
      externalTargets.add(c.target);
      if (c.kind === "call") callTargetsSeen.add(c.target);
      else staticOnlyCandidates.add(c.target);
    }
  };
  for (const rec of subtreeCache.values()) recordExternalCalls(rec);
  for (const list of multiTxRecordsByPool.values()) {
    for (const rec of list) recordExternalCalls(rec);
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

  // 3a. 58-day All-Topic0 census across all registered Singleton Vaults + BalV3 candidate Vaults (`logs` column ONLY, 100% segment-stage cached).
  const singletonScanSet = new Set<string>([
    ...scopedSingletonAddresses,
    "0xba1333333333a1ba1108e8412f11850a5c319ba9",
    "0xff00009c1a83ec25434522ef355b99e9a70000ff",
    "0x955244edc797a1c1b04134b600f819ac23c76081",
    "0x975435d633df71340d44df31563911d26592fad4",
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

  // 3b. External dependency contract log & distinct-settled-token facts (`logs` column ONLY, temp CSV semi-join).
  const externalContractFacts = new Map<string, ExternalContractLogFact>();
  if (externalTargets.size > 0) {
    const sortedExt = [...externalTargets].sort();
    const extAddressesCompact = sortedExt.join("\n");
    const nonErc20Topics = `'${ERC20_TRANSFER_TOPIC0}','${ERC20_APPROVAL_TOPIC0}','${WETH_DEPOSIT_TOPIC0}','${WETH_WITHDRAWAL_TOPIC0}'`;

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
    max(CASE WHEN coalesce(l.topics[1], '') NOT IN (${nonErc20Topics}) THEN 1 ELSE 0 END) AS has_biz
  FROM raw_l
  WHERE l.log_address IN (SELECT addr FROM _mev_ext_addrs)
  GROUP BY 1, 2
),
tx_agg AS (
  SELECT
    address,
    list(tx_hash ORDER BY has_biz DESC, max_blk DESC)[1:8] AS sample_tx_hashes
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
  coalesce(e.biz_topics, e.any_topics) AS sample_topics,
  IF(e.biz_topics IS NOT NULL, e.biz_data, e.any_data) AS sample_data,
  coalesce(t.tokens, []::VARCHAR[]) AS settled_tokens,
  coalesce(tx.sample_tx_hashes, []::VARCHAR[]) AS sample_tx_hashes
FROM emit_agg e
FULL OUTER JOIN tok_agg t USING (address)
LEFT JOIN tx_agg tx ON tx.address = coalesce(e.address, t.address);\n`;
    };

    // Scan recent 14,400 blocks first (or full window on small fixtures) — fast & covers active oracles/pools;
    // if any external target still shows 0 logs, fall back to full window for just those remaining targets.
    const extTokensAcc = new Map<string, Set<string>>();
    const extSampleTxsAcc = new Map<string, string[]>();
    const foldExtRow = (r: Record<string, any>) => {
      const address = String(r.address ?? "").toLowerCase();
      if (!isNonZeroAddress(address)) return;
      const logCnt = Number(r.log_cnt ?? 0);
      const nonErc20Cnt = Number(r.non_erc20_cnt ?? 0);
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
      externalContractFacts.set(address, {
        address,
        logCount: (prev?.logCount ?? 0) + logCnt,
        nonErc20LogCount: (prev?.nonErc20LogCount ?? 0) + nonErc20Cnt,
        distinctTransferTokens: tokSet.size,
        sampleLog: chosenSample,
        ...(txList.length > 0 ? { sampleTxHashes: [...txList] } : {}),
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
      workloadKey: "external_contract_logs",
      label: `parquet-ext-contract-logs ${winFrom}..${winTo} (${sortedExt.length} addrs)`,
      shardsPerBatch: 64,
      stageBatchLimit: 16,
      colabConfig: options.colabConfig,
      localCacheDir: options.localCacheDir,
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
    if (sched.colabSession) colabSessions.push(sched.colabSession);
  }

  // 3c. Targeted leaf-write check ONLY for 0-log `STATICCALL` targets (distinguishes static registries from RocketStorage).
  const zeroLogStaticTargets = [...staticOnlyCandidates]
    .filter((addr) => !callTargetsSeen.has(addr) && (externalContractFacts.get(addr)?.logCount ?? 0) === 0)
    .sort();
  const leafWriteFacts = new Map<string, ZeroLogLeafWriteFact>();
  if (zeroLogStaticTargets.length > 0) {
    const extAddressesCompact = zeroLogStaticTargets.join("\n");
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
      workloadKey: "touch_bindings_leaf_writes_v2",
      label: `parquet-zero-log-leaf-writes ${winFrom}..${winTo} (${zeroLogStaticTargets.length} addrs)`,
      shardsPerBatch: 64,
      stageBatchLimit: 16,
      colabConfig: options.colabConfig,
      localCacheDir: options.localCacheDir,
      workerInit: { extAddressesCompact },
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
    if (sched.colabSession) colabSessions.push(sched.colabSession);
  }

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
  const quarantinedEdgeKeys = new Set<string>();
  const edgeFacts = new Map<string, EdgeGroundTruthRefreshFact>();

  // Pre-index V4 `0xf3cd914c` multi-tx subtrees by `(poolAddr|poolId)` once (O(N) instead of O(47529 * N) keccak256).
  const multiTxV4ByPoolAndId = new Map<string, ExtractedSubtreeRecord[]>();
  const multiTxNonV4ByPool = new Map<string, ExtractedSubtreeRecord[]>();
  for (const [poolLower, list] of multiTxRecordsByPool.entries()) {
    const nonV4: ExtractedSubtreeRecord[] = [];
    for (const r of list) {
      if (r.rootSelector === "0xf3cd914c") {
        if (r.rootInputHead.length >= 330) {
          const v4Pid = keccak256(`0x${r.rootInputHead.slice(10, 330)}`).toLowerCase();
          const k = `${poolLower}|${v4Pid}`;
          const arr = multiTxV4ByPoolAndId.get(k) ?? [];
          arr.push(r);
          multiTxV4ByPoolAndId.set(k, arr);
        }
      } else {
        nonV4.push(r);
      }
    }
    if (nonV4.length > 0) multiTxNonV4ByPool.set(poolLower, nonV4);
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

  for (const edge of options.edges) {
    const sel = edge.selector.toLowerCase();
    const def = options.definitions.get(sel);
    if (def && (def.domain as string) === "credit") {
      continue;
    }
    const coord = coordsByEdgeKey.get(edge.candidateInstanceKey);
    const rootPath = coord ? coord.innerSwapPath ?? coord.callPath : null;
    const primaryRec =
      coord && rootPath !== null
        ? subtreeCache.get(subtreeCacheRecordKey(coord.txHash, rootPath, edge.poolAddress, edge.poolId))
        : undefined;
    const poolLower = edge.poolAddress.toLowerCase();
    const recentPoolRecs =
      sel === "0x48c89491"
        ? edge.poolId
          ? (multiTxV4ByPoolAndId.get(`${poolLower}|${edge.poolId.toLowerCase()}`) ?? [])
          : []
        : (multiTxNonV4ByPool.get(poolLower) ?? []).filter((r) => subtreeMatchesMultiTxEdge(edge, r));
    const activeSubtrees: ExtractedSubtreeRecord[] = [
      ...(primaryRec ? [primaryRec] : []),
      ...recentPoolRecs,
    ];

    const resolved = resolveEdgeGroundTruthFromSubtrees({
      edge,
      subtrees: activeSubtrees,
      siblingPoolLogs: nonTruncatedLogsByPoolKey.get(`${poolLower}|${(edge.poolId ?? "").toLowerCase()}`),
      externalContractFacts,
      leafWriteFacts,
      poolLogScopes: options.poolLogScopes,
      scopedSingletonAddresses,
      assetScopedAddresses,
      verifiedOracleTouchTargets: options.verifiedOracleTouchTargetsByEdge?.get(edge.candidateInstanceKey),
    });
    if (resolved.touches.length > 0) {
      touchesByEdgeKey.set(edge.candidateInstanceKey, resolved.touches);
    }
    if (resolved.resourceKeys.length > 0) {
      resourceKeysByEdgeKey.set(edge.candidateInstanceKey, resolved.resourceKeys);
    }
    if (
      resolved.fact.silentExternalTargets.length > 0 ||
      resolved.fact.unresolvedSingletonTargets.length > 0
    ) {
      quarantinedEdgeKeys.add(edge.candidateInstanceKey);
    }
    edgeFacts.set(edge.candidateInstanceKey, resolved.fact);
  }

  const { sha256, header } = writeTouchBindingsTableAtomic({
    filePath: outBindingsPath,
    sourceEdgesSha256: options.sourceEdgesSha256,
    fromBlock: winFrom,
    toBlock: winTo,
    edges: options.edges,
    touchesByEdgeKey,
    resourceKeysByEdgeKey,
    quarantinedEdgeKeys,
  });

  const loaded = loadVerifiedTouchBindingsTableSync(outBindingsPath, sha256, {
    enforceSourceEdgesSha256: options.sourceEdgesSha256,
  });

  return {
    filePath: outBindingsPath,
    sha256,
    header,
    loaded,
    edgeFacts,
    externalContractFacts,
    singletonTopicFacts,
    colabSessions,
  };
}

export interface Rule4FamilyAuditResult {
  readonly selector: string;
  readonly passed: boolean;
  readonly auditedEdges: number;
  readonly failureReasons: readonly string[];
  readonly failedProgramKeys: ReadonlyMap<string, string>;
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
  /** Recent candidate witness txHashes sorted newest-first where `contractAddress` emitted a log. */
  readonly candidateTxHashes: readonly string[];
  readonly families: readonly Rule43CausalTargetFamilySlice[];
}

export type Rule43ProbeOutcome =
  | { readonly kind: "quoted"; readonly amountOut: bigint }
  | { readonly kind: "revert" }
  | { readonly kind: "unprobeable" };

export interface Rule43CausalScore {
  readonly evaluated: number;
  readonly changed: number;
  readonly changeRatio: number | null;
  readonly passed: boolean | null;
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
  readonly passed: boolean;
  readonly cached?: boolean;
  readonly failureReason?: string;
}

export const RULE43_MIN_CHANGE_RATIO = 0.25;
export const RULE43_MAX_SAMPLED_POOLS_PER_FAMILY = 16;
export const RULE43_MAX_WITNESS_TXS_PER_CONTRACT = 2;

export interface Rule4AuditReport {
  readonly passed: boolean;
  readonly familyResults: ReadonlyMap<string, Rule4FamilyAuditResult>;
  readonly globalSingletonViolations: readonly string[];
  readonly causalPrecisionOutcomes?: readonly Rule43FamilyContractOutcome[];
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

  const { resolver } = buildSqlPoolLegResolverFromActivity({
    edges: input.activeEdges,
    primaryPoolActivity: input.primaryPoolActivity,
    extraPoolTouches: input.runtimeExtraPoolTouches,
    poolLogScopes: input.poolLogScopes,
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
    if (fact.silentExternalTargets.length > 0 || fact.unresolvedSingletonTargets.length > 0) {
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
      continue;
    }

    // Rule 4.1 (self-swap completeness) + Rule 4.2 (0ms fallbackManagers structural invariant)
    const effectiveSelfLogs =
      fact.dependencies.length > 0
        ? stripTopLevelRouterTransfers(fact.selfSwapLogs, e.poolAddress.toLowerCase())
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
        for (const sibId of physSiblings) {
          if (!selfEval.hitLegs.has(sibId)) {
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
      const isoEval = evalLogsOnRuntime([dep.witnessLog]);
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

  // Rule 4.2 (All-Topic0 0-null Gate): Every registered manager's real 58-day Parquet topic0 must decode to non-null!
  const globalSingletonViolations: string[] = [];
  for (const tf of input.singletonTopicFacts) {
    if (!input.scopedSingletonAddresses.has(tf.address)) continue;
    const decoded = input.poolLogScopes(tf.sampleLog);
    if (decoded === null) {
      const msg = `Rule 4.2 FAIL: registered singleton ${tf.address} emitted unclassified topic0 ${tf.topic0} (${tf.count} logs in Parquet) returning null in productionPoolLogScopes()`;
      globalSingletonViolations.push(msg);
      for (const sel of selectorsByManagerAddr.get(tf.address) ?? []) {
        addFailure(sel, null, msg);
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
}): readonly Rule43CausalContractTarget[] {
  type FamilyAcc = {
    readonly edgesByKey: Map<string, SqlPriceEdge>;
    readonly poolKeys: Set<string>;
    readonly fpLines: Set<string>;
  };
  type ContractAcc = {
    readonly allPoolKeys: Set<string>;
    readonly families: Map<string, FamilyAcc>;
    readonly txBlockByHash: Map<string, number>;
    readonly hasCallTargetOnlyZeroLog: boolean;
    sawLogEmitter: boolean;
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
      const emitsOrLogs = onList.includes("log-emitter") || onList.includes("asset-transfer-endpoint");
      // 0-log static config contracts (e.g. DODO FeeRateModel) never fire in live; skip unless call-target triggered.
      if (isZeroLogContract && !onList.includes("call-target")) continue;

      let acc = byContract.get(addr);
      if (!acc) {
        acc = {
          allPoolKeys: new Set<string>(),
          families: new Map<string, FamilyAcc>(),
          txBlockByHash: new Map<string, number>(),
          hasCallTargetOnlyZeroLog: isZeroLogContract,
          sawLogEmitter: false,
        };
        byContract.set(addr, acc);
      }
      if (emitsOrLogs && !isZeroLogContract) acc.sawLogEmitter = true;
      acc.allPoolKeys.add(physKey);

      let fam = acc.families.get(sel);
      if (!fam) {
        fam = {
          edgesByKey: new Map<string, SqlPriceEdge>(),
          poolKeys: new Set<string>(),
          fpLines: new Set<string>(),
        };
        acc.families.set(sel, fam);
      }
      fam.edgesByKey.set(id, e);
      fam.poolKeys.add(physKey);
      fam.fpLines.add(`${id}|${physKey}|${onList.join(",")}`);

      if (
        fact?.witnessTxHash &&
        /^0x[0-9a-f]{64}$/i.test(fact.witnessTxHash) &&
        fact.selfSwapLogs.some((l) => l.address.toLowerCase() === addr)
      ) {
        const h = fact.witnessTxHash.toLowerCase();
        const blk = fact.witnessBlockNumber ?? 0;
        const prevBlk = acc.txBlockByHash.get(h) ?? -1;
        if (blk > prevBlk) acc.txBlockByHash.set(h, blk);
      }
    }
  }

  const targets: Rule43CausalContractTarget[] = [];
  for (const addr of [...byContract.keys()].sort()) {
    const acc = byContract.get(addr)!;
    if (acc.allPoolKeys.size < 2) continue;

    const extFact = input.externalContractFacts.get(addr);
    // If the contract emitted 0 logs across the entire 58-day Parquet window and has no log-based trigger,
    // skip causal log replay cleanly (never triggers in live via logs).
    if (extFact !== undefined && extFact.logCount === 0 && !acc.sawLogEmitter) {
      continue;
    }

    // Prefer most-recent witness txHashes first (so newer pools already exist at block B-1),
    // then append externalContractFacts.sampleTxHashes (already ordered newest business log first).
    const orderedTxs = [...acc.txBlockByHash.entries()]
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
      .map(([h]) => h);
    const txSet = new Set<string>(orderedTxs);
    for (const h of extFact?.sampleTxHashes ?? []) {
      const hl = h.toLowerCase();
      if (/^0x[0-9a-f]{64}$/.test(hl) && !txSet.has(hl)) {
        txSet.add(hl);
        orderedTxs.push(hl);
      }
    }

    const families: Rule43CausalTargetFamilySlice[] = [];
    for (const sel of [...acc.families.keys()].sort()) {
      const fam = acc.families.get(sel)!;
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

    targets.push(
      Object.freeze({
        contractAddress: addr,
        totalPhysicalPools: acc.allPoolKeys.size,
        candidateTxHashes: Object.freeze(orderedTxs),
        families: Object.freeze(families),
      }),
    );
  }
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

  // Build primary-only resolver (deliberately omitting `extraPoolTouches` on `excludedContractAddress`)
  // so scoped singletons like UniV4 PoolManager / Morpho / BalV3 accurately mark ONLY the exact poolId(s)
  // directly traded in `tx_k` (including every hop of a multi-hop arbitrage `tx_k`).
  const { resolver } = buildSqlPoolLegResolverFromActivity({
    edges: input.activeEdges,
    primaryPoolActivity: input.primaryPoolActivity,
    extraPoolTouches: undefined,
    poolLogScopes: input.poolLogScopes,
  });
  const evalBlock = { number: 0, hash: "0x" + "0".repeat(64) };
  for (const l of nonExcludedLogs) {
    resolver(
      { kind: "log", address: l.address, topics: l.topics, data: l.data },
      evalBlock,
      () => {},
      (ids) => {
        for (const id of ids) {
          const edge = edgeById.get(id);
          if (edge) {
            directHitPools.add(touchedPoolKey(edge.poolAddress.toLowerCase(), edge.poolId));
          }
        }
      },
    );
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
 * Merges per-`(contract, family)` Rule 4.3 causal precision outcomes into the Gate 4 audit report
 * so each failing `(contract, family)` fails ONLY its own selector family with full causal evidence.
 */
export function mergeRule43IntoAuditReport(
  baseReport: Rule4AuditReport,
  outcomes: readonly Rule43FamilyContractOutcome[],
): Rule4AuditReport {
  if (outcomes.length === 0) {
    return { ...baseReport, causalPrecisionOutcomes: Object.freeze([]) };
  }
  const familyResults = new Map<string, Rule4FamilyAuditResult>(baseReport.familyResults);
  let allPassed = baseReport.passed;

  for (const o of outcomes) {
    if (o.passed) continue;
    allPassed = false;
    const sel = o.selector.toLowerCase();
    const reason =
      o.failureReason ??
      `Rule 4.3 FAIL (CAUSAL_TOUCH_NO_OP_FANOUT): unscoped shared contract ${o.contractAddress} woke ${o.totalPhysicalPools} physical pools in ${sel}, but only ${o.changedPools}/${o.evaluatedPools} (${((o.changeRatio ?? 0) * 100).toFixed(1)}%) sampled indirect pools changed quote across ${o.sampledTxCount} tx(s) (tx=${o.bestTxHash?.slice(0, 14) ?? "n/a"}...)`;
    const prev = familyResults.get(sel);
    if (prev) {
      const reasons = prev.failureReasons.includes(reason)
        ? prev.failureReasons
        : Object.freeze([...prev.failureReasons, reason]);
      familyResults.set(sel, {
        ...prev,
        passed: false,
        failureReasons: reasons,
      });
    } else {
      familyResults.set(sel, {
        selector: sel,
        passed: false,
        auditedEdges: 0,
        failureReasons: Object.freeze([reason]),
        failedProgramKeys: new Map(),
      });
    }
  }

  return {
    passed: allPassed,
    familyResults,
    globalSingletonViolations: baseReport.globalSingletonViolations,
    causalPrecisionOutcomes: Object.freeze([...outcomes]),
  };
}
