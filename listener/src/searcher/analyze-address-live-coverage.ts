#!/usr/bin/env tsx
/**
 * Reusable on-chain competitor/address selector & edge coverage analyzer.
 *
 * Directly imports our live production modules:
 *  - loadLiveSqlTables / sqlDirectionId (sealed SQL edge & funding tables)
 *  - GENERATED_PRODUCTION_FAMILY_ENTRIES / isEnabledSqlExecutionLeg / isCapableSqlExecutionLeg
 *  - fundingBindingsFromCall / selectorFundingInstanceKey / selectorAssetOfferKey
 *  - live-conversion-physics.mjs (physical 1-in-1-out & multi-asset flow extraction)
 *  - traceCallFlows + composeFamilyObservations + familyDiscoveryCatalog (live trace edge discovery)
 *
 * Usage:
 *   cd /opt/mev-cloud/work/json-all-contlive-r3/listener
 *   ./node_modules/.bin/tsx src/searcher/analyze-address-live-coverage.ts <address> [options]
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Interface } from "ethers";

import { loadLiveSqlTables } from "./sql-live-tables.js";
import { sqlDirectionId, type SqlPriceEdge } from "./sql-edge-price-index.js";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "./generated/production-family-entries.generated.js";
import { isCapableSqlExecutionLeg, isEnabledSqlExecutionLeg } from "./sql-execution-selectors.js";
import {
  fundingBindingsFromCall,
  selectorFundingInstanceKey,
} from "./venues/selector-native-funding-definition.js";
import { selectorAssetOfferKey } from "./venues/selector-execution-keys.js";
import type { StrictReadyFundingAsset } from "./strict-production-runtime-session.js";
import {
  DEFAULT_CREDIT_SELECTORS,
  NATIVE_ETH_SENTINEL,
  ZERO_ADDRESS,
  classifyPhysicalNonConversionFrameWithFlow,
  createPhysicalTxContext,
  extractPhysicalFrameConversionPairs,
  normalizePhysicalAsset,
} from "./live-conversion-physics.mjs";
import type { ParityReceiptLog, ParityTraceFrame } from "./selector-discovery-parity-gate.js";

// @ts-expect-error JS script modules in repo scripts/
import { traceCallFlows } from "../../../scripts/selector-sql-sources/trace-call-flows.mjs";
// @ts-expect-error JS script modules in repo scripts/
import { compileActionReceipts } from "../../../scripts/selector-sql-sources/compile-action-receipts.mjs";
// @ts-expect-error JS script modules in repo scripts/
import { compileSettlementEvidence } from "../../../scripts/selector-sql-sources/compile-settlement-evidence.mjs";
// @ts-expect-error JS script modules in repo scripts/
import { canonicalSwapTopics } from "../../../scripts/selector-sql-sources/canonical-swap-decode.mjs";
// @ts-expect-error JS script modules in repo scripts/
import { composeFamilyObservations } from "../../../scripts/selector-family-discovery-compose.mjs";
// @ts-expect-error JS script modules in repo scripts/
import { familyDiscoveryCatalogFromEntries } from "../../../scripts/selector-family-discovery-sql.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "../../..");
const SELECTOR_NATIVE_DIR = resolve(__dirname, "venues/selector-native");
const NON_STANDALONE_PATH = resolve(__dirname, "venues/non-standalone-selectors.json");

const DEFAULT_SQL_INPUT = "/opt/mev-cloud/protocol-acceptance/tables/edges/sql-live-input.json";
const DEFAULT_RECEIPT_PATH = "/opt/mev-cloud/protocol-acceptance/protocol-acceptance-receipt.json";
const DEFAULT_RPC_FILE = "/home/eunice/ds-rpc.json";

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

const WELL_KNOWN_TOKENS: Record<string, { symbol: string; decimals: number }> = {
  [ZERO_ADDRESS]: { symbol: "ETH", decimals: 18 },
  [NATIVE_ETH_SENTINEL]: { symbol: "ETH", decimals: 18 },
  [WETH]: { symbol: "WETH", decimals: 18 },
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": { symbol: "USDC", decimals: 6 },
  "0xdac17f958d2ee523a2206206994597c13d831ec7": { symbol: "USDT", decimals: 6 },
  "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599": { symbol: "WBTC", decimals: 8 },
  "0x6b175474e89094c44da98b954eedeac495271d0f": { symbol: "DAI", decimals: 18 },
  "0xae7ab96520de3a18e5e111b5eaab095312d7fe84": { symbol: "stETH", decimals: 18 },
  "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0": { symbol: "wstETH", decimals: 18 },
  "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf": { symbol: "cbBTC", decimals: 8 },
  "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e": { symbol: "crvUSD", decimals: 18 },
  "0x111111111117dc0aa78b770fa6a738034120c302": { symbol: "1INCH", decimals: 18 },
  "0x4c9edd5852cd905f086c759e8383e09bff1e68b3": { symbol: "USDe", decimals: 18 },
  "0x9d39a5de30e57443bff2a8307a4256c8797a3497": { symbol: "sUSDe", decimals: 18 },
  "0xdc035d45d973e3ec169d2276ddab16f1e407384f": { symbol: "USDS", decimals: 18 },
  "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd": { symbol: "sUSDS", decimals: 18 },
  "0x514910771af9ca656af840dff83e8264ecf986ca": { symbol: "LINK", decimals: 18 },
  "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984": { symbol: "UNI", decimals: 18 },
  "0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9": { symbol: "AAVE", decimals: 18 },
  "0x9f8f72aa9304c8b593d555f12ef6589cc3a579a2": { symbol: "MKR", decimals: 18 },
  "0x5a98fcbea516cf06857215779fd812ca3bef1b32": { symbol: "LDO", decimals: 18 },
  "0x40d16fc0246ad3160ccc09b8d0d3a2cd28ae6c2f": { symbol: "GHO", decimals: 18 },
  "0x853d955acef822db058eb8505911ed77f175b99e": { symbol: "FRAX", decimals: 18 },
  "0xae78736cd615f374d3085123a210448e74fc6393": { symbol: "rETH", decimals: 18 },
  "0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee": { symbol: "weETH", decimals: 18 },
  "0xbf5495efe5db9ce00f80364c8b423567e58d2110": { symbol: "ezETH", decimals: 18 },
  "0xa1290d69c65a6fe4df752f95823fae25cb99e5a7": { symbol: "rsETH", decimals: 18 },
  "0x5e8422345238f34275888049021821e8e08caa1f": { symbol: "frxETH", decimals: 18 },
  "0xac3e018457b222d93114458476f3e3416abbe38f": { symbol: "sfrxETH", decimals: 18 },
  "0xd533a949740bb3306d119cc777fa900ba034cd52": { symbol: "CRV", decimals: 18 },
  "0x865377367054516e17014ccded1e7d814edc9ce4": { symbol: "DOLA", decimals: 18 },
  "0x085780639cc2cacd35e474e71f4d000e2405d8f6": { symbol: "fxUSD", decimals: 18 },
  "0x6982508145454ce325ddbe47a25d4ec3d2311933": { symbol: "PEPE", decimals: 18 },
  "0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce": { symbol: "SHIB", decimals: 18 },
  "0x35d8949372d46b7a3d5a56006ae77b215fc69bc0": { symbol: "USD0", decimals: 18 },
  "0xaf5191b0de278c7286d6c7cc6ab6bb8a73ba2cd6": { symbol: "STG", decimals: 18 },
  "0x6985884c4392d348587b19cb9eaaf157f13271cd": { symbol: "ZRO", decimals: 18 },
};

const KNOWN_EXTRA_SELECTORS: Record<string, { label: string; signature?: string; category?: string }> = {
  "0x5b36389c": { label: "Curve Twocrypto/Stable remove_liquidity(uint256,uint256[2])", signature: "remove_liquidity(uint256,uint256[2])" },
  "0xecb586a5": { label: "Curve remove_liquidity(uint256,uint256[3])", signature: "remove_liquidity(uint256,uint256[3])" },
  "0xbd0625ab": { label: "LayerZero Stargate STG->ZRO swap", signature: "swap(uint256)" },
  "0x3eece7db": { label: "KyberSwap Classic (DMM) swap", signature: "swap(uint256,uint256,address,bytes)" },
  "0xfe029156": { label: "DefiPlaza XDP2 swap", signature: "swap(address,address,uint256,uint256)" },
  "0x2ec31fbc": { label: "MuffinHub swap", signature: "swap(address,address,uint256,int256,address,bytes)" },
  "0x2e85d3ae": { label: "MuffinHub / CL swap variant" },
  "0x2eea44e4": { label: "1inch FeeCollector / Mooniswap fee trigger" },
  "0xf3aafa80": { label: "1inch FeeCollector / Mooniswap fee trigger" },
  "0x5db34277": { label: "Balancer V1 CRP joinswapExternAmountIn" },
  "0xb02f0b73": { label: "Balancer V1 CRP exitPool" },
  "0x8fd3ab80": { label: "Telcoin migrate()" },
  "0xb6b55f25": { label: "Vault/Mooniswap deposit(uint256)" },
  "0x00f714ce": { label: "Mooniswap withdraw(uint256,uint256[])" },
  "0x38ed1739": { label: "UniV2 Router swapExactTokensForTokens", category: "router" },
  "0x7ff36ab5": { label: "UniV2 Router swapExactETHForTokens", category: "router" },
  "0x18cbafe5": { label: "UniV2 Router swapExactTokensForETH", category: "router" },
  "0x414bf389": { label: "UniV3 Router exactInputSingle", category: "router" },
  "0xc04b8d59": { label: "UniV3 Router exactInput", category: "router" },
  "0x04e45aaf": { label: "UniV3 SwapRouter02 exactInputSingle", category: "router" },
  "0x3593564c": { label: "Uniswap UniversalRouter execute", category: "router" },
  "0xac9650d8": { label: "Multicall", category: "router" },
  "0x82ad56cb": { label: "Multicall3 aggregate3", category: "router" },
  "0xd0e30db0": { label: "WETH deposit()", category: "weth-wrap" },
  "0x2e1a7d4d": { label: "WETH withdraw(uint256)", category: "weth-wrap" },
  "0x20b76e81": { label: "Morpho Blue repay", category: "credit-repay" },
  "0x8720316d": { label: "Morpho Blue withdrawCollateral", category: "credit-withdraw" },
  "0xd8eabcb8": { label: "Morpho Blue liquidate", category: "liquidation" },
  "0x36fe59d2": { label: "StakeWise V3 Vault deposit/mint (ETH->osETH)" },
  "0x987e7d8e": { label: "Paraswap Augustus swap/permit router", category: "router" },
  "0x84800812": { label: "pancakeCall / UniV2-fork flash callback", category: "amm-callback" },
};

const NON_CONVERSION_NON_STANDALONE_CATEGORIES = new Set([
  "amm-callback",
  "v4-nested-callback",
  "ekubo-nested-callback",
  "flashloan-callback",
  "flashloan-envelope",
  "erc20-transfer",
  "erc20-helper",
  "allowance-approval",
  "fallback-selector",
  "weth-wrap",
]);

const INDIRECT_EVIDENCE = new Set([
  "caller-receipt-net-flow",
  "subtree-net-flow",
  "prepaid-and-subtree-net-flow",
]);

const IGNORED_AUX_SELECTORS = new Set([
  "0xa9059cbb", // transfer
  "0x23b872dd", // transferFrom
  "0x095ea7b3", // approve
  "0x70a08231", // balanceOf
  "0xdd62ed3e", // allowance
  "0x39509351", // increaseAllowance
  "0xa457c2d7", // decreaseAllowance
  "0xd505accf", // permit
  "0x18160ddd", // totalSupply
  "0x313ce567", // decimals
  "0x06fdde03", // name
  "0x95d89b41", // symbol
  "0xd0e30db0", // WETH.deposit
  "0x2e1a7d4d", // WETH.withdraw
]);

const CALLBACK_SELECTORS = new Set([
  "0xfa461e33", // uniswapV3SwapCallback
  "0x2c8958f6", // algebraSwapCallback
  "0x10d1e85c", // uniswapV2Call
  "0x84800812", // pancakeCall
  "0x23a69e75", // pancakeV3SwapCallback
  "0x91dd7346", // unlockCallback (UniV4)
  "0x575e24b4", // beforeSwap (UniV4 hook)
  "0xb47b2fb1", // afterSwap (UniV4 hook)
  "0xf04f2707", // receiveFlashLoan (Balancer V2)
  "0x31f57072", // onMorphoFlashLoan
  "0x920f5c84", // executeOperation (Aave V2/V3)
  "0x1b11d0ff", // executeOperation (Aave V3 simple)
  "0x23e30c8b", // onFlashLoan (ERC-3156)
  "0xf1371dd5", // muffinSwapCallback
  "0x1626ba7e", // isValidSignature (EIP-1271)
]);

const ERC20_SYMBOL_IFACE = new Interface([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

interface SelectorCatalogEntry {
  readonly selector: string;
  readonly inGenerated: boolean;
  readonly enabledInCode: boolean;
  readonly capableInCode: boolean;
  readonly domain: string;
  readonly familyId: string | null;
  readonly label: string;
  readonly signature: string | null;
  readonly unsupportedReason: string | null;
  readonly nonStandaloneCategory: string | null;
  readonly nonStandaloneReason: string | null;
  readonly acceptanceStatus: string | null;
  readonly acceptanceMetrics: {
    readonly txDiscoveryPct?: number;
    readonly effectiveQuotedPct?: number;
    readonly discoveredEdges?: number;
    readonly quotedEdges?: number;
  } | null;
  readonly liveSqlEdgeCount: number;
  readonly liveFundingOfferCount: number;
  readonly liveStatus:
    | "LIVE_ACTIVE"
    | "LIVE_ACTIVE_ZERO_EDGES"
    | "ENABLED_NOT_IN_ACCEPTANCE"
    | "FUNDING_LIVE"
    | "CREDIT_LIVE"
    | "DISABLED_IN_CODE"
    | "NON_STANDALONE"
    | "NOT_IN_CODEBASE";
}

export type EdgeMatchStatus =
  | "EXACT_LIVE"
  | "EXACT_LIVE_INFERRED_POOLID"
  | "EXACT_LIVE_SELECTOR_INACTIVE"
  | "REVERSE_DIR_ONLY"
  | "POOL_IN_SQL_OTHER_PAIR"
  | "POOL_IN_SQL_OTHER_SELECTOR"
  | "MISSING_POOL_IN_SQL"
  | "MISSING_SELECTOR"
  | "FUNDING_LIVE"
  | "FUNDING_MISSING";

export interface ExtractedEdge {
  readonly txHash: string;
  readonly blockNumber: number;
  readonly txIndex: number;
  readonly callPath: string;
  readonly source: "live-family-discovery" | "generic-trace-flows" | "funding-call" | "physical-1in1out" | "physical-multi-asset";
  readonly selector: string;
  readonly poolAddress: string;
  readonly poolId: string | null;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly extraTokensIn?: readonly string[];
  readonly extraTokensOut?: readonly string[];
  readonly evidence: string;
  readonly callbackNote?: string;
  readonly matchStatus: EdgeMatchStatus;
  readonly matchedCandidateKey?: string;
  readonly matchedPoolSelectors?: readonly string[];
  readonly selectorLiveStatus: SelectorCatalogEntry["liveStatus"];
}

export interface TxReport {
  readonly txHash: string;
  readonly blockNumber: number;
  readonly txIndex: number;
  readonly from: string;
  readonly to: string;
  readonly statusOk: boolean;
  readonly gasUsed: bigint;
  readonly effectiveGasPrice: bigint;
  readonly gasCostWei: bigint;
  readonly edges: readonly ExtractedEdge[];
  readonly fundingEdges: readonly ExtractedEdge[];
  readonly wrapperSelectors: readonly string[];
  readonly txTags: readonly string[];
  readonly txCoverage:
    | "FULL_COVERED"
    | "PARTIAL_MISSING_POOL"
    | "PARTIAL_MISSING_SELECTOR"
    | "NO_CONVERSION_EDGES";
}

export interface ParityTraceFrameWithDiscovery extends ParityTraceFrame {
  readonly discoveryInput: string;
  readonly discoveryOutput: string;
}

export interface LiveTxEdgeExtractor {
  extractFromParityTraceAndReceipt(input: {
    readonly txHash: string;
    readonly rawTraces: readonly any[];
    readonly receipt: any;
    readonly targetAddress?: string;
  }): {
    readonly report: TxReport;
    readonly frames: readonly ParityTraceFrameWithDiscovery[];
  };
}

function normAddr(a: string | null | undefined): string {
  if (!a || typeof a !== "string") return "";
  return a.toLowerCase();
}

function normSqlAsset(a: string | null | undefined): string {
  const n = normalizePhysicalAsset(a ?? "");
  if (n === NATIVE_ETH_SENTINEL) return ZERO_ADDRESS;
  return n;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function loadRpcUrl(rpcFile: string): string {
  if (process.env.MAINNET_RPC_URL?.trim()) return process.env.MAINNET_RPC_URL.trim();
  if (existsSync(rpcFile)) {
    const doc = JSON.parse(readFileSync(rpcFile, "utf8")) as Record<string, unknown>;
    if (typeof doc.MAINNET_RPC_URL === "string" && doc.MAINNET_RPC_URL.trim()) {
      return doc.MAINNET_RPC_URL.trim();
    }
  }
  throw new Error("Unable to resolve MAINNET_RPC_URL from environment or --rpc-file");
}

class RpcClient {
  private nextId = 1;
  private active = 0;
  private readonly queue: (() => void)[] = [];

  constructor(
    private readonly url: string,
    private readonly maxConcurrency: number,
  ) {}

  private async acquire(): Promise<void> {
    if (this.active < this.maxConcurrency) {
      this.active++;
      return;
    }
    await new Promise<void>((resolveWait) => this.queue.push(resolveWait));
    this.active++;
  }

  private release(): void {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }

  async call<T = unknown>(method: string, params: readonly unknown[], retries = 4): Promise<T> {
    await this.acquire();
    try {
      let lastErr: unknown;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const res = await fetch(this.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
            signal: AbortSignal.timeout(25_000),
          });
          if (res.status === 429 || res.status >= 500) {
            throw new Error(`HTTP ${res.status} on ${method}`);
          }
          const body = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
          if (body.error) {
            const msg = String(body.error.message ?? "RPC error");
            if (body.error.code === 429 || /rate limit|too many|throttle|timeout/i.test(msg)) {
              throw new Error(`RPC throttled (${method}): ${msg}`);
            }
            throw new Error(`RPC error (${method}, code=${body.error.code}): ${msg}`);
          }
          return body.result as T;
        } catch (err) {
          lastErr = err;
          if (attempt < retries && /HTTP (429|5\d\d)|throttled|timeout|fetch failed|ECONNRESET|ETIMEDOUT/i.test(String(err))) {
            await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
            continue;
          }
          throw err;
        }
      }
      throw lastErr;
    } finally {
      this.release();
    }
  }
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
  return out;
}

function buildSelectorCatalog(
  acceptancePath: string,
  liveSqlEdges: readonly SqlPriceEdge[],
  liveFundingAssets: readonly StrictReadyFundingAsset[],
): {
  readonly bySelector: ReadonlyMap<string, SelectorCatalogEntry>;
  readonly fundingDefsBySelector: ReadonlyMap<string, any>;
  readonly allDefinitionsForDiscovery: readonly { selector: string }[];
} {
  const generatedBySelector = new Map(
    GENERATED_PRODUCTION_FAMILY_ENTRIES.map((e) => [
      e.module.selectorFamilyModule.definition.selector.toLowerCase(),
      e.module.selectorFamilyModule,
    ]),
  );

  const sqlCountBySel = new Map<string, number>();
  for (const e of liveSqlEdges) {
    const s = e.selector.toLowerCase();
    sqlCountBySel.set(s, (sqlCountBySel.get(s) ?? 0) + 1);
  }

  const fundingDefsBySelector = new Map<string, any>();
  const fundingCountBySel = new Map<string, number>();
  for (const mod of generatedBySelector.values()) {
    if (mod.definition.domain === "funding") {
      fundingDefsBySelector.set(mod.definition.selector.toLowerCase(), mod.definition);
    }
  }
  for (const f of liveFundingAssets) {
    const m = /^execution:(0x[0-9a-f]{8}):/i.exec(f.familyId);
    const sel = m ? m[1]!.toLowerCase() : "";
    if (sel) fundingCountBySel.set(sel, (fundingCountBySel.get(sel) ?? 0) + 1);
  }

  const acceptanceBySel = new Map<string, any>();
  if (existsSync(acceptancePath)) {
    const doc = JSON.parse(readFileSync(acceptancePath, "utf8")) as { families?: Record<string, any> };
    for (const [k, v] of Object.entries(doc.families ?? {})) {
      acceptanceBySel.set(k.toLowerCase(), v);
    }
  }

  const nonStandaloneBySel = new Map<string, { signature?: string; category?: string; reason?: string }>();
  if (existsSync(NON_STANDALONE_PATH)) {
    const doc = JSON.parse(readFileSync(NON_STANDALONE_PATH, "utf8")) as { entries?: Record<string, any> };
    for (const [k, v] of Object.entries(doc.entries ?? {})) {
      nonStandaloneBySel.set(k.toLowerCase(), v);
    }
  }

  // Scan ALL selector-*-family JSON files (including disabled/placeholder families)
  const rawDefsBySel = new Map<string, any>();
  if (existsSync(SELECTOR_NATIVE_DIR)) {
    for (const dir of readdirSync(SELECTOR_NATIVE_DIR)) {
      const m = /^selector-([0-9a-f]{8})-family$/i.exec(dir);
      if (!m) continue;
      const sel = ("0x" + m[1]!).toLowerCase();
      const jsonPath = resolve(SELECTOR_NATIVE_DIR, dir, `selector-${m[1]!.toLowerCase()}.json`);
      if (!existsSync(jsonPath)) continue;
      try {
        rawDefsBySel.set(sel, JSON.parse(readFileSync(jsonPath, "utf8")));
      } catch {
        // ignore malformed json
      }
    }
  }

  const allSelectors = new Set<string>([
    ...generatedBySelector.keys(),
    ...rawDefsBySel.keys(),
    ...acceptanceBySel.keys(),
    ...nonStandaloneBySel.keys(),
    ...sqlCountBySel.keys(),
  ]);

  const bySelector = new Map<string, SelectorCatalogEntry>();
  const allDefinitionsForDiscovery: { selector: string }[] = [];

  for (const sel of allSelectors) {
    const gen = generatedBySelector.get(sel);
    const raw = rawDefsBySel.get(sel);
    const acc = acceptanceBySel.get(sel);
    const ns = nonStandaloneBySel.get(sel);
    const extra = KNOWN_EXTRA_SELECTORS[sel];

    const inGenerated = gen !== undefined;
    const enabledInCode = gen ? gen.activation.enabled : Boolean(raw?.activation?.enabled);
    const capableInCode = gen ? isCapableSqlExecutionLeg(gen) : false;
    const domain = String(gen?.definition?.domain ?? raw?.domain ?? (ns ? "non-standalone" : "unknown"));
    const familyId = gen?.plugin?.manifest?.familyId ?? null;
    const signature =
      (typeof gen?.definition?.signature === "string" ? gen.definition.signature : null) ??
      (typeof raw?.signature === "string" ? raw.signature : null) ??
      ns?.signature ??
      extra?.signature ??
      null;
    const label =
      (typeof raw?.meta?.label === "string" ? raw.meta.label : null) ??
      extra?.label ??
      signature ??
      ns?.category ??
      sel;
    const unsupportedReason =
      typeof raw?.activation?.unsupportedReason === "string"
        ? raw.activation.unsupportedReason
        : typeof raw?.unsupportedReason === "string"
          ? raw.unsupportedReason
          : null;

    const liveSqlEdgeCount = sqlCountBySel.get(sel) ?? 0;
    const liveFundingOfferCount = fundingCountBySel.get(sel) ?? 0;
    const acceptanceStatus = typeof acc?.status === "string" ? acc.status : null;

    let liveStatus: SelectorCatalogEntry["liveStatus"];
    if (domain === "funding" && enabledInCode) {
      liveStatus = "FUNDING_LIVE";
    } else if (domain === "credit" && enabledInCode && (acceptanceStatus === "PASS" || liveSqlEdgeCount > 0)) {
      liveStatus = "CREDIT_LIVE";
    } else if (gen && isEnabledSqlExecutionLeg(gen)) {
      if (acceptanceStatus === "PASS") {
        liveStatus = liveSqlEdgeCount > 0 ? "LIVE_ACTIVE" : "LIVE_ACTIVE_ZERO_EDGES";
      } else {
        liveStatus = "ENABLED_NOT_IN_ACCEPTANCE";
      }
    } else if (inGenerated || raw) {
      liveStatus = "DISABLED_IN_CODE";
    } else if (ns) {
      liveStatus = "NON_STANDALONE";
    } else {
      liveStatus = "NOT_IN_CODEBASE";
    }

    bySelector.set(sel, {
      selector: sel,
      inGenerated,
      enabledInCode,
      capableInCode,
      domain,
      familyId,
      label,
      signature,
      unsupportedReason,
      nonStandaloneCategory: ns?.category ?? extra?.category ?? null,
      nonStandaloneReason: ns?.reason ?? null,
      acceptanceStatus,
      acceptanceMetrics: acc?.metrics
        ? {
            txDiscoveryPct: acc.metrics.txDiscoveryPct,
            effectiveQuotedPct: acc.metrics.effectiveQuotedPct,
            discoveredEdges: acc.metrics.discoveredEdges,
            quotedEdges: acc.metrics.quotedEdges,
          }
        : null,
      liveSqlEdgeCount,
      liveFundingOfferCount,
      liveStatus,
    });

    if (raw || gen) {
      allDefinitionsForDiscovery.push({ selector: sel });
    }
  }

  return { bySelector, fundingDefsBySelector, allDefinitionsForDiscovery };
}

async function loadDiscoveryEngine(allDefinitions: readonly { selector: string }[]) {
  const catalog = familyDiscoveryCatalogFromEntries(
    allDefinitions,
    (id: string) => pathToFileURL(resolve(SELECTOR_NATIVE_DIR, `selector-${id.slice(2)}-family`) + "/"),
  );
  const loadedModules: Record<string, any> = {};
  for (const [sel, relPath] of Object.entries(catalog.modules as Record<string, string>)) {
    const absPath = resolve(REPO_ROOT, relPath);
    const mod = await import(pathToFileURL(absPath).href);
    if (typeof mod.discover === "function") {
      loadedModules[sel] = mod.discover;
    }
  }
  const actionReceipts = compileActionReceipts(REPO_ROOT);
  const { balanceActions, settlementProofs } = compileSettlementEvidence(REPO_ROOT);
  const flowCfg = {
    native: ZERO_ADDRESS,
    amountSwapSelector: "0x022c0d9f",
    amountSwapTopic: canonicalSwapTopics.v2,
    transferTopic: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
    actionReceipts,
    balanceActions,
    settlementProofs,
  };
  return {
    rules: catalog.rules as Record<string, any>,
    creditSelectors: catalog.creditSelectors as string[],
    modules: loadedModules,
    flowCfg,
  };
}

interface SqlLookupIndices {
  readonly byExactKey: Map<string, SqlPriceEdge>;
  readonly bySelPoolPairNoId: Map<string, SqlPriceEdge[]>;
  readonly bySelPool: Map<string, SqlPriceEdge[]>;
  readonly byPool: Map<string, SqlPriceEdge[]>;
  readonly byCandidateKey: Map<string, SqlPriceEdge>;
  readonly fundingByOfferKey: Map<string, StrictReadyFundingAsset>;
}

function buildSqlLookupIndices(
  edges: readonly SqlPriceEdge[],
  fundingAssets: readonly StrictReadyFundingAsset[],
): SqlLookupIndices {
  const byExactKey = new Map<string, SqlPriceEdge>();
  const bySelPoolPairNoId = new Map<string, SqlPriceEdge[]>();
  const bySelPool = new Map<string, SqlPriceEdge[]>();
  const byPool = new Map<string, SqlPriceEdge[]>();
  const byCandidateKey = new Map<string, SqlPriceEdge>();

  const pushMap = <K, V>(m: Map<K, V[]>, k: K, v: V) => {
    let arr = m.get(k);
    if (!arr) {
      arr = [];
      m.set(k, arr);
    }
    arr.push(v);
  };

  for (const e of edges) {
    const sel = e.selector.toLowerCase();
    const pool = e.poolAddress.toLowerCase();
    const pid = (e.poolId ?? "").toLowerCase();
    const tin = e.tokenIn.toLowerCase();
    const tout = e.tokenOut.toLowerCase();
    byExactKey.set(`${sel}|${pool}|${pid}|${tin}|${tout}`, e);
    pushMap(bySelPoolPairNoId, `${sel}|${pool}|${tin}|${tout}`, e);
    pushMap(bySelPool, `${sel}|${pool}`, e);
    pushMap(byPool, pool, e);
    byCandidateKey.set(e.candidateInstanceKey, e);
  }

  const fundingByOfferKey = new Map<string, StrictReadyFundingAsset>();
  for (const f of fundingAssets) {
    const offerKey = selectorAssetOfferKey(selectorFundingInstanceKey(f.binding), {
      address: f.asset,
    });
    fundingByOfferKey.set(offerKey, f);
  }

  return { byExactKey, bySelPoolPairNoId, bySelPool, byPool, byCandidateKey, fundingByOfferKey };
}

function matchEdgeAgainstLive(
  edge: { selector: string; poolAddress: string; poolId: string | null; tokenIn: string; tokenOut: string },
  sqlIdx: SqlLookupIndices,
  selectorEntry: SelectorCatalogEntry | undefined,
): {
  status: EdgeMatchStatus;
  matchedCandidateKey?: string;
  matchedPoolSelectors?: string[];
} {
  const sel = edge.selector.toLowerCase();
  const pool = edge.poolAddress.toLowerCase();
  const pid = (edge.poolId ?? "").toLowerCase();
  const tin = normSqlAsset(edge.tokenIn);
  const tout = normSqlAsset(edge.tokenOut);

  const poolRows = sqlIdx.byPool.get(pool) ?? [];
  const poolSelectors = [...new Set(poolRows.map((r) => r.selector.toLowerCase()))].sort();

  const isSelectorLive =
    selectorEntry?.liveStatus === "LIVE_ACTIVE" ||
    selectorEntry?.liveStatus === "LIVE_ACTIVE_ZERO_EDGES" ||
    selectorEntry?.liveStatus === "CREDIT_LIVE" ||
    selectorEntry?.liveStatus === "ENABLED_NOT_IN_ACCEPTANCE";

  const exact = sqlIdx.byExactKey.get(`${sel}|${pool}|${pid}|${tin}|${tout}`);
  if (exact) {
    return {
      status: isSelectorLive ? "EXACT_LIVE" : "EXACT_LIVE_SELECTOR_INACTIVE",
      matchedCandidateKey: exact.candidateInstanceKey,
      matchedPoolSelectors: poolSelectors,
    };
  }

  // Also check if extracted poolId was null/empty while SQL has matching (sel, pool, tin, tout)
  const noIdMatches = sqlIdx.bySelPoolPairNoId.get(`${sel}|${pool}|${tin}|${tout}`);
  if (noIdMatches && noIdMatches.length > 0 && !pid) {
    return {
      status: isSelectorLive ? "EXACT_LIVE_INFERRED_POOLID" : "EXACT_LIVE_SELECTOR_INACTIVE",
      matchedCandidateKey: noIdMatches[0]!.candidateInstanceKey,
      matchedPoolSelectors: poolSelectors,
    };
  }

  if (!isSelectorLive) {
    return {
      status: "MISSING_SELECTOR",
      matchedPoolSelectors: poolSelectors,
    };
  }

  // Check reverse direction
  const revExact = sqlIdx.byExactKey.get(`${sel}|${pool}|${pid}|${tout}|${tin}`);
  const revNoId = !pid ? sqlIdx.bySelPoolPairNoId.get(`${sel}|${pool}|${tout}|${tin}`) : undefined;
  if (revExact || (revNoId && revNoId.length > 0)) {
    return {
      status: "REVERSE_DIR_ONLY",
      matchedCandidateKey: (revExact ?? revNoId![0]!).candidateInstanceKey,
      matchedPoolSelectors: poolSelectors,
    };
  }

  const sameSelPool = sqlIdx.bySelPool.get(`${sel}|${pool}`);
  if (sameSelPool && sameSelPool.length > 0) {
    return {
      status: "POOL_IN_SQL_OTHER_PAIR",
      matchedPoolSelectors: poolSelectors,
    };
  }

  if (poolRows.length > 0) {
    return {
      status: "POOL_IN_SQL_OTHER_SELECTOR",
      matchedPoolSelectors: poolSelectors,
    };
  }

  return { status: "MISSING_POOL_IN_SQL" };
}

async function fetchRecentTxHashes(
  rpc: RpcClient,
  address: string,
  limit: number,
  direction: "auto" | "to" | "from" | "both",
  lookbackBlocks: number,
): Promise<{ txHashes: string[]; detectedKind: "contract" | "eoa"; directionUsed: string }> {
  const code = await rpc.call<string>("eth_getCode", [address, "latest"]);
  const detectedKind: "contract" | "eoa" = code && code !== "0x" ? "contract" : "eoa";
  const effectiveDir = direction === "auto" ? (detectedKind === "contract" ? "to" : "from") : direction;

  const seen = new Map<string, number>(); // hash -> blockNumber

  const fetchTransfers = async (field: "toAddress" | "fromAddress", category: "external" | "internal") => {
    let pageKey: string | undefined;
    let pages = 0;
    while (seen.size < limit && pages < 5) {
      pages++;
      const params: Record<string, unknown> = {
        [field]: address,
        category: [category],
        order: "desc",
        maxCount: "0x" + Math.min(100, Math.max(limit * 2, 50)).toString(16),
      };
      if (pageKey) params.pageKey = pageKey;
      try {
        const res = await rpc.call<{
          transfers?: { hash?: string; blockNum?: string }[];
          pageKey?: string;
        }>("alchemy_getAssetTransfers", [params]);
        const list = res?.transfers ?? [];
        for (const t of list) {
          if (!t.hash) continue;
          const h = t.hash.toLowerCase();
          const bn = t.blockNum ? Number(BigInt(t.blockNum)) : 0;
          if (!seen.has(h)) seen.set(h, bn);
          if (seen.size >= limit * 2) break;
        }
        pageKey = res?.pageKey;
        if (!pageKey || list.length === 0) break;
      } catch {
        break;
      }
    }
  };

  if (effectiveDir === "to" || effectiveDir === "both") {
    await fetchTransfers("toAddress", "external");
    if (seen.size < limit) await fetchTransfers("toAddress", "internal");
  }
  if (effectiveDir === "from" || effectiveDir === "both") {
    await fetchTransfers("fromAddress", "external");
  }

  // Fallback to trace_filter if Alchemy returned fewer than limit
  if (seen.size < limit) {
    try {
      const headHex = await rpc.call<string>("eth_blockNumber", []);
      const head = Number(BigInt(headHex));
      const chunkSize = 5000;
      for (let toBlk = head; toBlk > Math.max(0, head - lookbackBlocks) && seen.size < limit; toBlk -= chunkSize) {
        const fromBlk = Math.max(0, toBlk - chunkSize + 1);
        const filter: Record<string, unknown> = {
          fromBlock: "0x" + fromBlk.toString(16),
          toBlock: "0x" + toBlk.toString(16),
        };
        if (effectiveDir === "to") filter.toAddress = [address];
        else if (effectiveDir === "from") filter.fromAddress = [address];
        else filter.toAddress = [address];
        const traces = await rpc.call<{ transactionHash?: string; blockNumber?: number }[]>("trace_filter", [filter]);
        for (const t of [...(traces ?? [])].reverse()) {
          if (!t.transactionHash) continue;
          const h = t.transactionHash.toLowerCase();
          if (!seen.has(h)) seen.set(h, Number(t.blockNumber ?? 0));
          if (seen.size >= limit * 2) break;
        }
      }
    } catch {
      // ignore trace_filter fallback errors
    }
  }

  const sorted = [...seen.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([h]) => h);
  return { txHashes: sorted, detectedKind, directionUsed: effectiveDir };
}

export function normalizeParityFrames(rawTraces: readonly any[]): ParityTraceFrameWithDiscovery[] {
  return rawTraces.map((t) => {
    const path = Array.isArray(t.traceAddress) ? t.traceAddress.join(",") : "";
    const ok = t.error === undefined || t.error === null;
    const rawType = String(t.type ?? "").toLowerCase();
    const kind = rawType === "call" ? String(t.action?.callType ?? "call").toLowerCase() : rawType;
    const sender = normAddr(t.action?.from);
    const target = normAddr(t.action?.to ?? t.result?.address);
    const input = String(t.action?.input ?? t.action?.init ?? "0x").toLowerCase();
    const value = t.action?.value ? BigInt(t.action.value).toString() : "0";
    const output = String(t.result?.output ?? "0x").toLowerCase();
    return {
      path,
      ok,
      kind,
      sender,
      target,
      input,
      value,
      output,
      discoveryInput: input,
      discoveryOutput: output,
    };
  });
}

export function normalizeReceiptLogs(receipt: any): ParityReceiptLog[] {
  const rawLogs = Array.isArray(receipt?.logs) ? receipt.logs : [];
  return rawLogs
    .map((l: any, arrayIdx: number) => ({
      idx: Number(BigInt(l.logIndex ?? l.index ?? arrayIdx)),
      emitter: normAddr(l.address),
      topics: Array.isArray(l.topics) ? l.topics.map((x: string) => String(x).toLowerCase()) : [],
      data: String(l.data ?? "0x").toLowerCase(),
    }))
    .sort((a: ParityReceiptLog, b: ParityReceiptLog) => a.idx - b.idx);
}

async function resolveTokenSymbols(
  rpc: RpcClient,
  addresses: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const canonicalSymbols = new Set(Object.values(WELL_KNOWN_TOKENS).map((t) => t.symbol.toUpperCase()));
  const toQuery: string[] = [];
  for (const raw of addresses) {
    const a = normSqlAsset(raw);
    if (WELL_KNOWN_TOKENS[a]) {
      out.set(a, WELL_KNOWN_TOKENS[a]!.symbol);
    } else if (/^0x[0-9a-f]{40}$/.test(a)) {
      toQuery.push(a);
    }
  }
  const calldata = ERC20_SYMBOL_IFACE.encodeFunctionData("symbol", []);
  await mapConcurrent(toQuery, 8, async (addr) => {
    const formatSym = (rawSym: string) => {
      const clean = rawSym.replace(/[^\x20-\x7e]/g, "").trim().slice(0, 18);
      if (!clean) return shortAddr(addr);
      // Disambiguate spoofed or colliding symbols against canonical well-known tokens
      if (canonicalSymbols.has(clean.toUpperCase())) {
        return `${clean}(${addr.slice(0, 6)}..${addr.slice(-4)})`;
      }
      return clean;
    };
    try {
      const raw = await rpc.call<string>("eth_call", [{ to: addr, data: calldata }, "latest"], 1);
      if (typeof raw === "string" && raw.length > 2) {
        try {
          const [sym] = ERC20_SYMBOL_IFACE.decodeFunctionResult("symbol", raw);
          out.set(addr, formatSym(String(sym)));
          return;
        } catch {
          // bytes32 fallback (e.g. MKR-style)
          if (raw.length === 66) {
            const buf = Buffer.from(raw.slice(2), "hex");
            out.set(addr, formatSym(buf.toString("utf8").replace(/\0/g, "")));
            return;
          }
        }
      }
    } catch {
      // ignore failed symbol()
    }
    out.set(addr, shortAddr(addr));
  });
  return out;
}

function shortAddr(a: string): string {
  return a.length === 42 ? `${a.slice(0, 8)}..${a.slice(-4)}` : a;
}

function formatEth(wei: bigint): string {
  const neg = wei < 0n;
  const abs = neg ? -wei : wei;
  const whole = abs / 10n ** 18n;
  const frac = (abs % 10n ** 18n).toString().padStart(18, "0").slice(0, 6);
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

function liveStatusBadge(s: SelectorCatalogEntry["liveStatus"]): string {
  switch (s) {
    case "LIVE_ACTIVE":
      return "✅ LIVE_ACTIVE";
    case "LIVE_ACTIVE_ZERO_EDGES":
      return "🟡 LIVE_ACTIVE(0_EDGES)";
    case "ENABLED_NOT_IN_ACCEPTANCE":
      return "🟡 ENABLED_UNACCEPTED";
    case "FUNDING_LIVE":
      return "🔵 FUNDING_LIVE";
    case "CREDIT_LIVE":
      return "🟣 CREDIT_LIVE";
    case "DISABLED_IN_CODE":
      return "🟠 DISABLED_IN_CODE";
    case "NON_STANDALONE":
      return "⚪ NON_STANDALONE";
    case "NOT_IN_CODEBASE":
      return "❌ NOT_IN_CODEBASE";
  }
}

function edgeStatusBadge(s: EdgeMatchStatus): string {
  switch (s) {
    case "EXACT_LIVE":
      return "✅ EXACT";
    case "EXACT_LIVE_INFERRED_POOLID":
      return "✅ EXACT(inferred_pid)";
    case "EXACT_LIVE_SELECTOR_INACTIVE":
      return "🟠 IN_SQL_SEL_OFF";
    case "REVERSE_DIR_ONLY":
      return "🔁 REVERSE_ONLY";
    case "POOL_IN_SQL_OTHER_PAIR":
      return "🟡 POOL_OTHER_PAIR";
    case "POOL_IN_SQL_OTHER_SELECTOR":
      return "🟡 POOL_OTHER_SEL";
    case "MISSING_POOL_IN_SQL":
      return "🔴 MISSING_POOL";
    case "MISSING_SELECTOR":
      return "❌ MISSING_SEL";
    case "FUNDING_LIVE":
      return "🔵 FUNDING_OK";
    case "FUNDING_MISSING":
      return "🔴 FUNDING_MISS";
  }
}

function getOrCreateSelectorInfo(
  bySelector: ReadonlyMap<string, SelectorCatalogEntry>,
  sel: string,
): SelectorCatalogEntry {
  const existing = bySelector.get(sel);
  if (existing) return existing;
  const extra = KNOWN_EXTRA_SELECTORS[sel];
  return {
    selector: sel,
    inGenerated: false,
    enabledInCode: false,
    capableInCode: false,
    domain: "unknown",
    familyId: null,
    label: extra?.label ?? sel,
    signature: extra?.signature ?? null,
    unsupportedReason: null,
    nonStandaloneCategory: extra?.category ?? null,
    nonStandaloneReason: null,
    acceptanceStatus: null,
    acceptanceMetrics: null,
    liveSqlEdgeCount: 0,
    liveFundingOfferCount: 0,
    liveStatus: "NOT_IN_CODEBASE",
  };
}

function inspectMultiAssetFlowForFrame(
  frame: ParityTraceFrame,
  physCtx: ReturnType<typeof createPhysicalTxContext>,
): { tokensIn: string[]; tokensOut: string[] } | null {
  const node = physCtx.byPath.get(frame.path);
  if (!node || !node.valid) return null;
  const target = normAddr(frame.target);
  if (!target) return null;
  const inSet = new Set<string>();
  const outSet = new Set<string>();
  const subStart = node.order;
  const subEnd = node.subEnd;
  const isInside = (other: { order: number } | undefined) =>
    other !== undefined && other.order >= subStart && other.order <= subEnd;

  for (const nc of physCtx.nativeCalls) {
    if (!isInside(nc.node) || nc.amount <= 0n) continue;
    if (nc.to === target && nc.from !== target) inSet.add(ZERO_ADDRESS);
    if (nc.from === target && nc.to !== target) outSet.add(ZERO_ADDRESS);
  }
  const caller = normAddr(frame.sender);
  for (const pl of physCtx.parsedLogs) {
    const owners = physCtx.logOwners?.get(pl.log);
    if (!owners) continue;
    let owned = false;
    for (const o of owners) {
      if (isInside(o)) {
        owned = true;
        break;
      }
    }
    if (!owned) continue;
    const asset = normSqlAsset(pl.asset);
    if (pl.to === target && pl.from !== target) inSet.add(asset);
    else if (pl.from === target && pl.to !== target) outSet.add(asset);
    else if (pl.to === ZERO_ADDRESS && (pl.asset === target || pl.from === caller)) inSet.add(asset); // LP burn
    else if (pl.from === ZERO_ADDRESS && (pl.asset === target || pl.to === caller)) outSet.add(asset); // LP mint
  }
  if (inSet.size === 0 && outSet.size === 0) return null;
  return { tokensIn: [...inSet].sort(), tokensOut: [...outSet].sort() };
}

interface BuiltLiveTxEdgeContext {
  readonly sqlManifest: { readonly fromBlock: number; readonly toBlock: number } | null;
  readonly edgeCount: number;
  readonly fundingOfferCount: number;
  readonly selectorCatalogBySelector: ReadonlyMap<string, SelectorCatalogEntry>;
  readonly discoveryRuleCount: number;
  readonly extractor: LiveTxEdgeExtractor;
}

async function createLiveTxEdgeContext(options?: {
  readonly sqlInputPath?: string;
  readonly receiptPath?: string;
  readonly requireSqlInput?: boolean;
}): Promise<BuiltLiveTxEdgeContext> {
  const sqlInputPath = options?.sqlInputPath ? resolve(options.sqlInputPath) : undefined;
  const receiptPath = options?.receiptPath ? resolve(options.receiptPath) : DEFAULT_RECEIPT_PATH;

  let liveEdges: SqlPriceEdge[] = [];
  let liveFundingAssets: StrictReadyFundingAsset[] = [];
  let sqlManifest: { readonly fromBlock: number; readonly toBlock: number } | null = null;
  if (sqlInputPath && (options?.requireSqlInput || existsSync(sqlInputPath))) {
    const sqlInputSha = sha256File(sqlInputPath);
    const liveSql = await loadLiveSqlTables(sqlInputPath, sqlInputSha);
    liveEdges = liveSql.edges;
    liveFundingAssets = liveSql.fundingAssets;
    sqlManifest = liveSql.manifest;
  }

  const sqlIdx = buildSqlLookupIndices(liveEdges, liveFundingAssets);
  const { bySelector, fundingDefsBySelector, allDefinitionsForDiscovery } = buildSelectorCatalog(
    receiptPath,
    liveEdges,
    liveFundingAssets,
  );
  const discovery = await loadDiscoveryEngine(allDefinitionsForDiscovery);

  const protectedChildSwapSelectors = new Set<string>([
    ...Object.keys(discovery.rules),
    "0x022c0d9f",
    "0x128acb08",
    "0x48c89491",
    "0x52bbbe29",
    "0x3df02124",
  ]);
  for (const [sel, info] of bySelector) {
    if (
      (info.domain === "swap" || info.domain === "protocol" || info.domain === "credit") &&
      info.enabledInCode &&
      !CALLBACK_SELECTORS.has(sel) &&
      !(info.nonStandaloneCategory && NON_CONVERSION_NON_STANDALONE_CATEGORIES.has(info.nonStandaloneCategory)) &&
      !(info.unsupportedReason && /Callback endpoint/i.test(info.unsupportedReason))
    ) {
      protectedChildSwapSelectors.add(sel);
    }
  }

  const extractFromParityTraceAndReceipt: LiveTxEdgeExtractor["extractFromParityTraceAndReceipt"] = (input) => {
    const txHash = input.txHash.toLowerCase();
    const rawTraces = input.rawTraces;
    const receipt = input.receipt;
    const targetAddress = input.targetAddress ? normAddr(input.targetAddress) : "";
    if (!Array.isArray(rawTraces) || rawTraces.length === 0 || !receipt) {
      return {
        frames: [],
        report: {
          txHash,
          blockNumber: receipt?.blockNumber ? Number(BigInt(receipt.blockNumber)) : 0,
          txIndex: receipt?.transactionIndex != null ? Number(BigInt(receipt.transactionIndex)) : 0,
          from: normAddr(receipt?.from),
          to: normAddr(receipt?.to),
          statusOk: receipt?.status === "0x1" || receipt?.status === 1 || receipt?.status === true,
          gasUsed: receipt?.gasUsed != null ? BigInt(receipt.gasUsed) : 0n,
          effectiveGasPrice: receipt?.effectiveGasPrice != null ? BigInt(receipt.effectiveGasPrice) : 0n,
          gasCostWei: 0n,
          edges: [],
          fundingEdges: [],
          wrapperSelectors: [],
          txTags: [],
          txCoverage: "NO_CONVERSION_EDGES",
        },
      };
    }

    const frames = normalizeParityFrames(rawTraces);
    const logs = normalizeReceiptLogs(receipt);
    const root = frames.find((f) => f.path === "") ?? frames[0]!;
    const blockNumber = Number(BigInt(receipt.blockNumber ?? rawTraces[0]?.blockNumber ?? 0));
    const txIndex = Number(BigInt(receipt.transactionIndex ?? receipt.index ?? rawTraces[0]?.transactionPosition ?? 0));
    const statusOk = receipt.status === "0x1" || receipt.status === 1 || receipt.status === true;
    const gasUsed = receipt.gasUsed != null ? BigInt(receipt.gasUsed) : 0n;
    const effectiveGasPrice = receipt.effectiveGasPrice != null ? BigInt(receipt.effectiveGasPrice) : 0n;
    const gasCostWei = gasUsed * effectiveGasPrice;

    // Track callback notes on child frames (e.g. Algebra callback on 0x128acb08)
    const frameByPath = new Map(frames.map((f) => [f.path, f]));
    const childCallbacksByParentPath = new Map<string, Set<string>>();
    for (const f of frames) {
      if (!f.ok || f.kind !== "call" || f.input.length < 10) continue;
      const sel = f.input.slice(0, 10);
      if (!CALLBACK_SELECTORS.has(sel)) continue;
      const parentPath = f.path.includes(",") ? f.path.slice(0, f.path.lastIndexOf(",")) : "";
      let set = childCallbacksByParentPath.get(parentPath);
      if (!set) {
        set = new Set();
        childCallbacksByParentPath.set(parentPath, set);
      }
      set.add(sel);
    }

    const botAddresses = new Set<string>([root.target, root.sender].filter(Boolean));
    if (targetAddress) botAddresses.add(targetAddress);

    const conversionEdges: ExtractedEdge[] = [];
    const fundingEdges: ExtractedEdge[] = [];
    const wrapperSelectors = new Set<string>();
    const txTags = new Set<string>();
    const claimedPaths = new Set<string>();

    // Tag notable non-AMM strategy markers (e.g. Morpho liquidation/repay, permit sweeper)
    for (const f of frames) {
      if (!f.ok || f.kind !== "call" || f.input.length < 10) continue;
      const sel = f.input.slice(0, 10);
      if (sel === "0x20b76e81" || sel === "0x8720316d") txTags.add("morpho-repay/withdrawCol");
      else if (sel === "0xd8eabcb8") txTags.add("morpho-liquidate");
      else if (sel === "0xd505accf") txTags.add("permit-call");
      else if (sel === "0x2eea44e4" || sel === "0xf3aafa80") txTags.add("1inch-fee-collector");
    }

    // Layer A: Exact Live Discovery Engine (traceCallFlows + composeFamilyObservations)
    let legacy: any[] = [];
    let composed: any[] = [];
    try {
      legacy = traceCallFlows(frames, logs, discovery.flowCfg) ?? [];
    } catch {
      legacy = [];
    }
    try {
      composed =
        composeFamilyObservations(
          legacy,
          frames,
          logs,
          discovery.rules,
          discovery.modules,
          discovery.creditSelectors,
        ) ?? legacy;
    } catch {
      composed = legacy;
    }

    // Collect paths of authoritative / direct conversion edges first so outer generic
    // wrapper rollups (routers, bundlers, callbacks) don't masquerade as missing venues.
    const isExcludedHelperOrCallback = (sel: string, poolAddr: string, selInfo: SelectorCatalogEntry) => {
      if (IGNORED_AUX_SELECTORS.has(sel) || CALLBACK_SELECTORS.has(sel)) return true;
      if (botAddresses.has(poolAddr)) return true;
      if (selInfo.nonStandaloneCategory && NON_CONVERSION_NON_STANDALONE_CATEGORIES.has(selInfo.nonStandaloneCategory)) {
        return true;
      }
      if (selInfo.unsupportedReason && /Callback endpoint/i.test(selInfo.unsupportedReason)) return true;
      return false;
    };

    const rawLayerA: {
      sel: string;
      poolAddress: string;
      poolId: string | null;
      tokenIn: string;
      tokenOut: string;
      callPath: string;
      evidence: string;
      fromFamilyRule: boolean;
      selInfo: SelectorCatalogEntry;
    }[] = [];

    for (const e of composed) {
      const sel = String(e.selector ?? "").toLowerCase();
      const poolAddress = normAddr(e.poolAddress ?? e.selectorTarget);
      const poolId = e.poolId ? String(e.poolId).toLowerCase() : null;
      const tokenIn = normSqlAsset(e.tokenIn);
      const tokenOut = normSqlAsset(e.tokenOut);
      const callPath = String(e.callPath ?? "");
      if (!sel || !poolAddress || !tokenIn || !tokenOut || tokenIn === tokenOut) continue;
      const selInfo = getOrCreateSelectorInfo(bySelector, sel);
      if (isExcludedHelperOrCallback(sel, poolAddress, selInfo)) continue;
      rawLayerA.push({
        sel,
        poolAddress,
        poolId,
        tokenIn,
        tokenOut,
        callPath,
        evidence: String(e.evidence ?? "discovered"),
        fromFamilyRule: Object.hasOwn(discovery.rules, sel),
        selInfo,
      });
    }

    // Filter out indirect generic-trace-flows frames that strictly wrap an inner conversion call
    const realLayerAPaths = new Set(rawLayerA.filter((r) => r.fromFamilyRule || !INDIRECT_EVIDENCE.has(r.evidence)).map((r) => r.callPath));
    // Also add all rawLayerA leaf paths (no descendant in rawLayerA)
    for (const r of rawLayerA) {
      const hasInner = rawLayerA.some((o) => o.callPath !== r.callPath && (r.callPath === "" ? o.callPath !== "" : o.callPath.startsWith(r.callPath + ",")));
      if (!hasInner) realLayerAPaths.add(r.callPath);
    }

    const dedupEdgeKeys = new Set<string>();
    for (const r of rawLayerA) {
      if (!r.fromFamilyRule && INDIRECT_EVIDENCE.has(r.evidence)) {
        let wrapsRealInner = false;
        for (const innerPath of realLayerAPaths) {
          if (innerPath !== r.callPath && (r.callPath === "" ? innerPath !== "" : innerPath.startsWith(r.callPath + ","))) {
            wrapsRealInner = true;
            break;
          }
        }
        if (wrapsRealInner) {
          wrapperSelectors.add(r.sel);
          continue;
        }
      }

      const dedupKey = `${r.callPath}|${r.sel}|${r.poolAddress}|${r.poolId ?? ""}|${r.tokenIn}|${r.tokenOut}`;
      if (dedupEdgeKeys.has(dedupKey)) continue;
      dedupEdgeKeys.add(dedupKey);
      claimedPaths.add(r.callPath);

      const match = matchEdgeAgainstLive(
        { selector: r.sel, poolAddress: r.poolAddress, poolId: r.poolId, tokenIn: r.tokenIn, tokenOut: r.tokenOut },
        sqlIdx,
        r.selInfo,
      );
      const cbs = childCallbacksByParentPath.get(r.callPath);
      let callbackNote: string | undefined;
      if (r.sel === "0x128acb08" && cbs?.has("0x2c8958f6")) {
        callbackNote = "algebraSwapCallback (0x2c8958f6)";
      }

      conversionEdges.push({
        txHash,
        blockNumber,
        txIndex,
        callPath: r.callPath,
        source: r.fromFamilyRule ? "live-family-discovery" : "generic-trace-flows",
        selector: r.sel,
        poolAddress: r.poolAddress,
        poolId: r.poolId,
        tokenIn: r.tokenIn,
        tokenOut: r.tokenOut,
        evidence: r.evidence,
        ...(callbackNote ? { callbackNote } : {}),
        matchStatus: match.status,
        ...(match.matchedCandidateKey ? { matchedCandidateKey: match.matchedCandidateKey } : {}),
        ...(match.matchedPoolSelectors?.length ? { matchedPoolSelectors: match.matchedPoolSelectors } : {}),
        selectorLiveStatus: r.selInfo.liveStatus,
      });
    }

    // Layer B: Live Funding Call Detection
    for (const f of frames) {
      if (!f.ok || f.kind !== "call" || f.input.length < 10 || !f.target) continue;
      const sel = f.input.slice(0, 10);
      const fundingDef = fundingDefsBySelector.get(sel);
      if (!fundingDef) continue;
      claimedPaths.add(f.path);
      try {
        const bindings = fundingBindingsFromCall(fundingDef, 1, {
          target: f.target,
          calldata: f.input,
        });
        const selInfo = getOrCreateSelectorInfo(bySelector, sel);
        for (const b of bindings) {
          const offerKey = selectorAssetOfferKey(selectorFundingInstanceKey(b), { address: b.asset });
          const inLive = sqlIdx.fundingByOfferKey.has(offerKey);
          fundingEdges.push({
            txHash,
            blockNumber,
            txIndex,
            callPath: f.path,
            source: "funding-call",
            selector: sel,
            poolAddress: b.provider.toLowerCase(),
            poolId: null,
            tokenIn: b.asset.toLowerCase(),
            tokenOut: b.asset.toLowerCase(),
            evidence: "funding-flashloan",
            matchStatus: inLive ? "FUNDING_LIVE" : "FUNDING_MISSING",
            matchedCandidateKey: offerKey,
            selectorLiveStatus: selInfo.liveStatus,
          });
        }
      } catch {
        // ignore unparseable funding calls
      }
    }

    // Layer C: Physical Conversion Audit for Unrecognized / Flash-Callback / Multi-Asset Calls
    const physCtx = createPhysicalTxContext(frames, logs);

    for (const f of frames) {
      if (!f.ok || f.kind !== "call" || f.path === "" || !f.target || f.input.length < 10) continue;
      if (claimedPaths.has(f.path)) continue;
      const sel = f.input.slice(0, 10);
      const selInfo = getOrCreateSelectorInfo(bySelector, sel);
      if (isExcludedHelperOrCallback(sel, f.target, selInfo)) continue;

      const node = physCtx.byPath.get(f.path);
      if (!node || !node.valid) continue;

      // Skip if an inner child frame was already claimed as a real conversion edge (outer wrapper/router)
      let wrapsClaimedChild = false;
      for (const cp of claimedPaths) {
        if (cp && cp.startsWith(f.path + ",")) {
          wrapsClaimedChild = true;
          break;
        }
      }
      if (wrapsClaimedChild) {
        wrapperSelectors.add(sel);
        continue;
      }

      const { pairs, hasProtectedChildSwap } = extractPhysicalFrameConversionPairs(f, physCtx, {
        protectedChildSwapSelectors,
      });
      if (hasProtectedChildSwap) {
        wrapperSelectors.add(sel);
        continue;
      }

      const classified = classifyPhysicalNonConversionFrameWithFlow(f, physCtx, {
        protectedChildSwapSelectors,
        creditSelectors: new Set([...DEFAULT_CREDIT_SELECTORS, ...discovery.creditSelectors]),
      });

      // First check direct frame flow (including LP mint/burn) against our latest live SQL table
      // for (sel, f.target) — avoids misclassifying same-tx add_liquidity + remove_liquidity_one_coin!
      const frameFlow = inspectMultiAssetFlowForFrame(f, physCtx);
      const pairList: [string, string][] = [];
      let matchedViaDirectSql = false;
      const sqlRowsForSelPool = sqlIdx.bySelPool.get(`${sel}|${f.target}`);
      if (frameFlow && sqlRowsForSelPool && sqlRowsForSelPool.length > 0) {
        const inSet = new Set(frameFlow.tokensIn);
        const outSet = new Set(frameFlow.tokensOut);
        const directMatches: [string, string][] = [];
        for (const r of sqlRowsForSelPool) {
          const tin = r.tokenIn.toLowerCase();
          const tout = r.tokenOut.toLowerCase();
          if (inSet.has(tin) && outSet.has(tout) && tin !== tout) {
            if (!directMatches.some(([a, b]) => a === tin && b === tout)) {
              directMatches.push([tin, tout]);
            }
          }
        }
        if (directMatches.length === 1) {
          pairList.push(directMatches[0]!);
          matchedViaDirectSql = true;
        }
      }

      // Otherwise fall back to extractPhysicalFrameConversionPairs ("assetIn|assetOut")
      if (pairList.length === 0) {
        for (const pairKey of pairs) {
          const parts = pairKey.includes("|") ? pairKey.split("|") : pairKey.split("->");
          if (parts.length === 2 && parts[0] && parts[1]) {
            pairList.push([parts[0], parts[1]]);
          }
        }
      }
      if (pairList.length === 0 && classified.flow?.assetIn && classified.flow?.assetOut) {
        pairList.push([classified.flow.assetIn, classified.flow.assetOut]);
      }
      if (pairList.length === 0 && frameFlow && frameFlow.tokensIn.length === 1 && frameFlow.tokensOut.length === 1 && frameFlow.tokensIn[0] !== frameFlow.tokensOut[0]) {
        pairList.push([frameFlow.tokensIn[0]!, frameFlow.tokensOut[0]!]);
      }

      if (pairList.length > 0) {
        for (const [rawIn, rawOut] of pairList) {
          const tokenIn = normSqlAsset(rawIn);
          const tokenOut = normSqlAsset(rawOut);
          if (tokenIn === tokenOut) continue;
          const dedupKey = `${f.path}|${sel}|${f.target}||${tokenIn}|${tokenOut}`;
          if (dedupEdgeKeys.has(dedupKey)) continue;
          dedupEdgeKeys.add(dedupKey);
          claimedPaths.add(f.path);

          const match = matchEdgeAgainstLive(
            { selector: sel, poolAddress: f.target, poolId: null, tokenIn, tokenOut },
            sqlIdx,
            selInfo,
          );
          const cbs = childCallbacksByParentPath.get(f.path);
          let callbackNote: string | undefined;
          if (sel === "0x128acb08" && cbs?.has("0x2c8958f6")) {
            callbackNote = "algebraSwapCallback (0x2c8958f6)";
          } else if (sel === "0x022c0d9f" && cbs?.has("0x84800812")) {
            callbackNote = "flash-callback (0x84800812)";
          }
          conversionEdges.push({
            txHash,
            blockNumber,
            txIndex,
            callPath: f.path,
            source: "physical-1in1out",
            selector: sel,
            poolAddress: f.target,
            poolId: null,
            tokenIn,
            tokenOut,
            evidence: matchedViaDirectSql
              ? "frame-flow-sql-match"
              : classified.reason
                ? `physical(${classified.reason})`
                : "physical-1in1out",
            ...(callbackNote ? { callbackNote } : {}),
            matchStatus: match.status,
            ...(match.matchedCandidateKey ? { matchedCandidateKey: match.matchedCandidateKey } : {}),
            ...(match.matchedPoolSelectors?.length ? { matchedPoolSelectors: match.matchedPoolSelectors } : {}),
            selectorLiveStatus: selInfo.liveStatus,
          });
        }
      } else if (classified.reason === "multi-asset-non-1in1out") {
        // E.g. Curve remove_liquidity (1 LP -> 2 tokens) or Mooniswap deposit/withdraw!
        const multi = inspectMultiAssetFlowForFrame(f, physCtx);
        if (multi && (multi.tokensIn.length > 0 || multi.tokensOut.length > 0)) {
          const tokenIn = multi.tokensIn[0] ?? ZERO_ADDRESS;
          const tokenOut = multi.tokensOut[0] ?? ZERO_ADDRESS;
          claimedPaths.add(f.path);
          const match = matchEdgeAgainstLive(
            { selector: sel, poolAddress: f.target, poolId: null, tokenIn, tokenOut },
            sqlIdx,
            selInfo,
          );
          conversionEdges.push({
            txHash,
            blockNumber,
            txIndex,
            callPath: f.path,
            source: "physical-multi-asset",
            selector: sel,
            poolAddress: f.target,
            poolId: null,
            tokenIn,
            tokenOut,
            extraTokensIn: multi.tokensIn,
            extraTokensOut: multi.tokensOut,
            evidence: `multi-asset(${multi.tokensIn.length}in->${multi.tokensOut.length}out)`,
            matchStatus: match.status,
            ...(match.matchedCandidateKey ? { matchedCandidateKey: match.matchedCandidateKey } : {}),
            ...(match.matchedPoolSelectors?.length ? { matchedPoolSelectors: match.matchedPoolSelectors } : {}),
            selectorLiveStatus: selInfo.liveStatus,
          });
        }
      }
    }

    // Sort edges in call execution order
    const orderOf = (p: string) => frameByPath.get(p)?.path.split(",").map((x) => Number(x || -1)) ?? [];
    const cmpPath = (a: string, b: string) => {
      const pa = orderOf(a);
      const pb = orderOf(b);
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] ?? -1) - (pb[i] ?? -1);
        if (d !== 0) return d;
      }
      return 0;
    };
    conversionEdges.sort((a, b) => cmpPath(a.callPath, b.callPath));

    let txCoverage: TxReport["txCoverage"];
    if (conversionEdges.length === 0) {
      txCoverage = "NO_CONVERSION_EDGES";
    } else if (
      conversionEdges.every(
        (e) => e.matchStatus === "EXACT_LIVE" || e.matchStatus === "EXACT_LIVE_INFERRED_POOLID",
      ) &&
      fundingEdges.every((e) => e.matchStatus === "FUNDING_LIVE")
    ) {
      txCoverage = "FULL_COVERED";
    } else if (
      conversionEdges.some(
        (e) => e.matchStatus === "MISSING_SELECTOR" || e.matchStatus === "EXACT_LIVE_SELECTOR_INACTIVE",
      )
    ) {
      txCoverage = "PARTIAL_MISSING_SELECTOR";
    } else {
      txCoverage = "PARTIAL_MISSING_POOL";
    }

    return {
      frames,
      report: {
        txHash,
        blockNumber,
        txIndex,
        from: root.sender,
        to: root.target,
        statusOk,
        gasUsed,
        effectiveGasPrice,
        gasCostWei,
        edges: conversionEdges,
        fundingEdges,
        wrapperSelectors: [...wrapperSelectors].sort(),
        txTags: [...txTags].sort(),
        txCoverage,
      } satisfies TxReport,
    };
  };

  return {
    sqlManifest,
    edgeCount: liveEdges.length,
    fundingOfferCount: liveFundingAssets.length,
    selectorCatalogBySelector: bySelector,
    discoveryRuleCount: Object.keys(discovery.rules).length,
    extractor: { extractFromParityTraceAndReceipt },
  };
}

const liveTxEdgeExtractorCache = new Map<string, Promise<LiveTxEdgeExtractor>>();

/**
 * Memoized factory returning our encapsulated tx-to-edge extractor
 * (`traceCallFlows` + `composeFamilyObservations` + `fundingBindingsFromCall` + `live-conversion-physics`).
 * Gracefully degrades SQL matching if `sqlInputPath` is omitted or not present on disk,
 * while always extracting protocol `(selector, poolAddress, poolId, tokenIn, tokenOut)` edges.
 */
export async function getOrCreateLiveTxEdgeExtractor(options?: {
  readonly sqlInputPath?: string;
  readonly receiptPath?: string;
}): Promise<LiveTxEdgeExtractor> {
  const resolvedSqlInputPath = options?.sqlInputPath
    ? resolve(options.sqlInputPath)
    : existsSync(DEFAULT_SQL_INPUT)
      ? DEFAULT_SQL_INPUT
      : "";
  const resolvedReceiptPath = options?.receiptPath ? resolve(options.receiptPath) : DEFAULT_RECEIPT_PATH;
  const cacheKey = `${resolvedSqlInputPath}|${resolvedReceiptPath}`;
  let pending = liveTxEdgeExtractorCache.get(cacheKey);
  if (!pending) {
    pending = createLiveTxEdgeContext({
      sqlInputPath: resolvedSqlInputPath || undefined,
      receiptPath: resolvedReceiptPath,
      requireSqlInput: false,
    }).then((ctx) => ctx.extractor);
    pending.catch(() => liveTxEdgeExtractorCache.delete(cacheKey));
    liveTxEdgeExtractorCache.set(cacheKey, pending);
  }
  return pending;
}

async function main() {
  const parsed = parseArgs({
    allowPositionals: true,
    options: {
      address: { type: "string" },
      limit: { type: "string", default: "30" },
      direction: { type: "string", default: "auto" },
      "lookback-blocks": { type: "string", default: "25000" },
      tx: { type: "string" },
      "sql-input": { type: "string", default: DEFAULT_SQL_INPUT },
      receipt: { type: "string", default: DEFAULT_RECEIPT_PATH },
      "rpc-file": { type: "string", default: DEFAULT_RPC_FILE },
      concurrency: { type: "string", default: "6" },
      "out-md": { type: "string" },
      "out-json": { type: "string" },
      "show-txs": { type: "string", default: "25" },
    },
  });

  const targetAddrRaw = parsed.values.address ?? parsed.positionals[0];
  const explicitTxs = parsed.values.tx
    ? parsed.values.tx
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s) => /^0x[0-9a-f]{64}$/.test(s))
    : [];

  if (!targetAddrRaw && explicitTxs.length === 0) {
    console.error(
      "Usage: tsx src/searcher/analyze-address-live-coverage.ts <0xAddress> [--limit 30] [--direction auto|to|from|both] [--tx 0x...] [--out-md report.md] [--out-json report.json]",
    );
    process.exit(1);
  }
  const targetAddress = targetAddrRaw ? normAddr(targetAddrRaw) : "";
  if (targetAddress && !/^0x[0-9a-f]{40}$/.test(targetAddress)) {
    throw new Error(`Invalid Ethereum address: ${targetAddrRaw}`);
  }

  const limit = Math.max(1, Number(parsed.values.limit ?? "30"));
  const direction = (parsed.values.direction ?? "auto") as "auto" | "to" | "from" | "both";
  const lookbackBlocks = Math.max(100, Number(parsed.values["lookback-blocks"] ?? "25000"));
  const concurrency = Math.max(1, Math.min(16, Number(parsed.values.concurrency ?? "6")));
  const showTxs = Math.max(0, Number(parsed.values["show-txs"] ?? "25"));
  const sqlInputPath = resolve(parsed.values["sql-input"]!);
  const receiptPath = resolve(parsed.values.receipt!);
  const rpcUrl = loadRpcUrl(resolve(parsed.values["rpc-file"]!));

  const t0 = Date.now();
  console.error(`[1/4] Loading live SQL tables & production selector registry...`);
  const ctx = await createLiveTxEdgeContext({
    sqlInputPath,
    receiptPath,
    requireSqlInput: true,
  });
  const bySelector = ctx.selectorCatalogBySelector;
  const liveSqlManifest = ctx.sqlManifest!;

  console.error(
    `      Loaded ${ctx.edgeCount.toLocaleString()} live SQL edges (blocks ${liveSqlManifest.fromBlock}..${liveSqlManifest.toBlock}), ` +
      `${ctx.fundingOfferCount} funding offers, ${ctx.discoveryRuleCount} family discovery rules.`,
  );

  const rpc = new RpcClient(rpcUrl, concurrency);
  let txHashes: string[];
  let detectedKind: "contract" | "eoa" | "explicit-txs" = "explicit-txs";
  let directionUsed = "explicit";
  if (explicitTxs.length > 0) {
    txHashes = explicitTxs;
  } else {
    console.error(`[2/4] Fetching up to ${limit} recent transactions for ${targetAddress}...`);
    const found = await fetchRecentTxHashes(rpc, targetAddress, limit, direction, lookbackBlocks);
    txHashes = found.txHashes;
    detectedKind = found.detectedKind;
    directionUsed = found.directionUsed;
  }
  console.error(`      Found ${txHashes.length} transactions (${detectedKind}, dir=${directionUsed}).`);
  if (txHashes.length === 0) {
    console.log(`No transactions found for ${targetAddress} within lookback window.`);
    return;
  }

  console.error(`[3/4] Fetching traces + receipts & running live discovery + physical conversion audit...`);
  const txReportsRaw = await mapConcurrent(txHashes, concurrency, async (txHash) => {
    const [rawTraces, receipt] = await Promise.all([
      rpc.call<any[]>("trace_transaction", [txHash]),
      rpc.call<any>("eth_getTransactionReceipt", [txHash]),
    ]);
    if (!Array.isArray(rawTraces) || rawTraces.length === 0 || !receipt) return null;
    return ctx.extractor.extractFromParityTraceAndReceipt({
      txHash,
      rawTraces,
      receipt,
      targetAddress: targetAddress || undefined,
    }).report;
  });

  const txReports = txReportsRaw.filter((x): x is TxReport => x !== null);
  txReports.sort((a, b) => b.blockNumber - a.blockNumber || b.txIndex - a.txIndex);

  // Collect all unique token addresses for symbol resolution
  const allTokens = new Set<string>();
  for (const tx of txReports) {
    for (const e of [...tx.edges, ...tx.fundingEdges]) {
      allTokens.add(e.tokenIn);
      allTokens.add(e.tokenOut);
      for (const t of e.extraTokensIn ?? []) allTokens.add(t);
      for (const t of e.extraTokensOut ?? []) allTokens.add(t);
    }
  }
  console.error(`[4/4] Resolving ${allTokens.size} token symbols & aggregating coverage report...`);
  const symbols = await resolveTokenSymbols(rpc, allTokens);
  const sym = (a: string) => symbols.get(normSqlAsset(a)) ?? shortAddr(normSqlAsset(a));

  // Aggregate by Selector
  interface SelectorAgg {
    readonly info: SelectorCatalogEntry;
    txSet: Set<string>;
    calls: number;
    uniquePools: Set<string>;
    exactLive: number;
    reverseOnly: number;
    poolOnly: number;
    missingPool: number;
    missingSel: number;
    fundingLive: number;
    fundingMiss: number;
    sources: Set<string>;
    callbackNotes: Set<string>;
  }
  const selAgg = new Map<string, SelectorAgg>();
  const getSelAgg = (sel: string) => {
    let a = selAgg.get(sel);
    if (!a) {
      a = {
        info: getOrCreateSelectorInfo(bySelector, sel),
        txSet: new Set(),
        calls: 0,
        uniquePools: new Set(),
        exactLive: 0,
        reverseOnly: 0,
        poolOnly: 0,
        missingPool: 0,
        missingSel: 0,
        fundingLive: 0,
        fundingMiss: 0,
        sources: new Set(),
        callbackNotes: new Set(),
      };
      selAgg.set(sel, a);
    }
    return a;
  };

  // Aggregate by Unique Edge
  interface EdgeAgg {
    readonly key: string;
    readonly selector: string;
    readonly poolAddress: string;
    readonly poolId: string | null;
    readonly tokenIn: string;
    readonly tokenOut: string;
    readonly extraTokensIn?: readonly string[];
    readonly extraTokensOut?: readonly string[];
    readonly matchStatus: EdgeMatchStatus;
    readonly selectorLiveStatus: SelectorCatalogEntry["liveStatus"];
    readonly matchedCandidateKey?: string;
    readonly matchedPoolSelectors?: readonly string[];
    readonly callbackNote?: string;
    readonly source: ExtractedEdge["source"];
    txSet: Set<string>;
    calls: number;
    sampleTx: string;
  }
  const edgeAgg = new Map<string, EdgeAgg>();

  for (const tx of txReports) {
    for (const e of [...tx.edges, ...tx.fundingEdges]) {
      const sa = getSelAgg(e.selector);
      sa.txSet.add(tx.txHash);
      sa.calls++;
      sa.uniquePools.add(e.poolAddress);
      sa.sources.add(e.source);
      if (e.callbackNote) sa.callbackNotes.add(e.callbackNote);
      switch (e.matchStatus) {
        case "EXACT_LIVE":
        case "EXACT_LIVE_INFERRED_POOLID":
          sa.exactLive++;
          break;
        case "REVERSE_DIR_ONLY":
          sa.reverseOnly++;
          break;
        case "POOL_IN_SQL_OTHER_PAIR":
        case "POOL_IN_SQL_OTHER_SELECTOR":
          sa.poolOnly++;
          break;
        case "MISSING_POOL_IN_SQL":
          sa.missingPool++;
          break;
        case "MISSING_SELECTOR":
        case "EXACT_LIVE_SELECTOR_INACTIVE":
          sa.missingSel++;
          break;
        case "FUNDING_LIVE":
          sa.fundingLive++;
          break;
        case "FUNDING_MISSING":
          sa.fundingMiss++;
          break;
      }

      if (e.source === "funding-call") continue;
      const eKey = `${e.selector}|${e.poolAddress}|${e.poolId ?? ""}|${e.tokenIn}|${e.tokenOut}|${(e.extraTokensOut ?? []).join(",")}`;
      let ea = edgeAgg.get(eKey);
      if (!ea) {
        ea = {
          key: eKey,
          selector: e.selector,
          poolAddress: e.poolAddress,
          poolId: e.poolId,
          tokenIn: e.tokenIn,
          tokenOut: e.tokenOut,
          ...(e.extraTokensIn ? { extraTokensIn: e.extraTokensIn } : {}),
          ...(e.extraTokensOut ? { extraTokensOut: e.extraTokensOut } : {}),
          matchStatus: e.matchStatus,
          selectorLiveStatus: e.selectorLiveStatus,
          ...(e.matchedCandidateKey ? { matchedCandidateKey: e.matchedCandidateKey } : {}),
          ...(e.matchedPoolSelectors ? { matchedPoolSelectors: e.matchedPoolSelectors } : {}),
          ...(e.callbackNote ? { callbackNote: e.callbackNote } : {}),
          source: e.source,
          txSet: new Set(),
          calls: 0,
          sampleTx: tx.txHash,
        };
        edgeAgg.set(eKey, ea);
      }
      ea.txSet.add(tx.txHash);
      ea.calls++;
    }
  }

  const minBlock = txReports.reduce((m, t) => Math.min(m, t.blockNumber), Infinity);
  const maxBlock = txReports.reduce((m, t) => Math.max(m, t.blockNumber), 0);
  const okTxs = txReports.filter((t) => t.statusOk).length;
  const fullCov = txReports.filter((t) => t.txCoverage === "FULL_COVERED").length;
  const partPool = txReports.filter((t) => t.txCoverage === "PARTIAL_MISSING_POOL").length;
  const partSel = txReports.filter((t) => t.txCoverage === "PARTIAL_MISSING_SELECTOR").length;
  const noConv = txReports.filter((t) => t.txCoverage === "NO_CONVERSION_EDGES").length;
  const totalConvEdges = txReports.reduce((n, t) => n + t.edges.length, 0);
  const exactConvEdges = txReports.reduce(
    (n, t) =>
      n +
      t.edges.filter(
        (e) => e.matchStatus === "EXACT_LIVE" || e.matchStatus === "EXACT_LIVE_INFERRED_POOLID",
      ).length,
    0,
  );

  const uniqueEdgesList = [...edgeAgg.values()].sort(
    (a, b) => b.txSet.size - a.txSet.size || b.calls - a.calls || a.selector.localeCompare(b.selector),
  );
  const uniqueExactEdges = uniqueEdgesList.filter(
    (e) => e.matchStatus === "EXACT_LIVE" || e.matchStatus === "EXACT_LIVE_INFERRED_POOLID",
  );
  const uniqueMissingPoolEdges = uniqueEdgesList.filter(
    (e) =>
      e.matchStatus === "MISSING_POOL_IN_SQL" ||
      e.matchStatus === "REVERSE_DIR_ONLY" ||
      e.matchStatus === "POOL_IN_SQL_OTHER_PAIR" ||
      e.matchStatus === "POOL_IN_SQL_OTHER_SELECTOR",
  );
  const uniqueMissingSelEdges = uniqueEdgesList.filter(
    (e) => e.matchStatus === "MISSING_SELECTOR" || e.matchStatus === "EXACT_LIVE_SELECTOR_INACTIVE",
  );

  const sortedSelectors = [...selAgg.values()].sort(
    (a, b) => b.txSet.size - a.txSet.size || b.calls - a.calls,
  );

  // Build Markdown report
  const md: string[] = [];
  md.push(`# Address Live Coverage Report: \`${targetAddress || "explicit-txs"}\``);
  md.push("");
  md.push(`- **Target:** \`${targetAddress || "(explicit tx list)"}\` (${detectedKind}, direction=\`${directionUsed}\`)`);
  md.push(`- **Sample:** \`${txReports.length}\` txs (\`${okTxs}\` ok / \`${txReports.length - okTxs}\` revert), blocks \`${minBlock}\` .. \`${maxBlock}\``);
  md.push(`- **Live SQL Table:** \`${ctx.edgeCount.toLocaleString()}\` edges (window \`${liveSqlManifest.fromBlock}..${liveSqlManifest.toBlock}\`), \`${ctx.fundingOfferCount}\` funding offers`);
  md.push(`- **Elapsed:** \`${((Date.now() - t0) / 1000).toFixed(1)}s\``);
  md.push("");
  md.push(`## 1. Overall Live Coverage Summary`);
  md.push("");
  md.push(`| Metric | Count | Share |`);
  md.push(`|---|---:|---:|`);
  const pct = (a: number, b: number) => (b > 0 ? `${((a * 100) / b).toFixed(1)}%` : "0.0%");
  md.push(`| **✅ Full Tx Covered** (all hops & funding in live SQL) | ${fullCov} / ${txReports.length} | ${pct(fullCov, txReports.length)} |`);
  md.push(`| **🟡 Selectors Live, Missing Pool/Dir in SQL** | ${partPool} / ${txReports.length} | ${pct(partPool, txReports.length)} |`);
  md.push(`| **❌ Missing/Disabled Selector in Tx** | ${partSel} / ${txReports.length} | ${pct(partSel, txReports.length)} |`);
  md.push(`| **⚪ No Conversion Edges Detected** (pure transfer/sweeper) | ${noConv} / ${txReports.length} | ${pct(noConv, txReports.length)} |`);
  md.push(`| **Total Conversion Leg Calls Matched Exactly** | ${exactConvEdges} / ${totalConvEdges} | ${pct(exactConvEdges, totalConvEdges)} |`);
  md.push(`| **Unique Directed Edges Matched Exactly** | ${uniqueExactEdges.length} / ${uniqueEdgesList.length} | ${pct(uniqueExactEdges.length, uniqueEdgesList.length)} |`);
  md.push("");

  md.push(`## 2. Selector Breakdown (All Selectors Observed)`);
  md.push("");
  md.push(`| Selector | Label / Domain | Txs | Calls | Pools | Our Live Status | Live SQL Edges | Edge Coverage (Exact / Gap) | Notes |`);
  md.push(`|---|---|---:|---:|---:|---|---:|---|---|`);
  for (const s of sortedSelectors) {
    const covStr =
      s.info.domain === "funding"
        ? `funding ${s.fundingLive} ok / ${s.fundingMiss} miss`
        : `${s.exactLive} exact` +
          (s.reverseOnly ? `, ${s.reverseOnly} rev` : "") +
          (s.poolOnly ? `, ${s.poolOnly} poolOnly` : "") +
          (s.missingPool ? `, ${s.missingPool} noPool` : "") +
          (s.missingSel ? `, ${s.missingSel} noSel` : "");
    const notes: string[] = [];
    if (s.info.unsupportedReason) notes.push(`disabled: ${s.info.unsupportedReason.slice(0, 60)}`);
    if (s.info.nonStandaloneCategory) notes.push(`cat: ${s.info.nonStandaloneCategory}`);
    if (s.callbackNotes.size > 0) notes.push([...s.callbackNotes].join("; "));
    const sqlCount = s.info.domain === "funding" ? `${s.info.liveFundingOfferCount} offers` : `${s.info.liveSqlEdgeCount.toLocaleString()}`;
    md.push(
      `| \`${s.info.selector}\` | ${s.info.label} (\`${s.info.domain}\`) | ${s.txSet.size} | ${s.calls} | ${s.uniquePools.size} | ${liveStatusBadge(s.info.liveStatus)} | ${sqlCount} | ${covStr} | ${notes.join("; ") || "—"} |`,
    );
  }
  md.push("");

  const fmtPair = (e: EdgeAgg) => {
    const ins = e.extraTokensIn?.length ? e.extraTokensIn.map(sym).join("+") : sym(e.tokenIn);
    const outs = e.extraTokensOut?.length ? e.extraTokensOut.map(sym).join("+") : sym(e.tokenOut);
    return `${ins} -> ${outs}`;
  };

  md.push(`## 3. Missing / Uncovered Gaps (Actionable Edge & Selector Gaps)`);
  md.push("");
  if (uniqueMissingPoolEdges.length > 0) {
    md.push(`### 3A. Selector Live, but Pool / Direction Missing in Live SQL (${uniqueMissingPoolEdges.length} unique edges)`);
    md.push("");
    md.push(`| Status | Selector | Pool Address | PoolId | Direction | Txs | Calls | Pool Selectors in Live SQL | Sample Tx |`);
    md.push(`|---|---|---|---|---|---:|---:|---|---|`);
    for (const e of uniqueMissingPoolEdges.slice(0, 50)) {
      const pid = e.poolId ? `\`${e.poolId.slice(0, 10)}..\`` : "—";
      const poolSels = e.matchedPoolSelectors?.length ? e.matchedPoolSelectors.map((x) => `\`${x}\``).join(", ") : "none";
      md.push(
        `| ${edgeStatusBadge(e.matchStatus)} | \`${e.selector}\` | \`${e.poolAddress}\` | ${pid} | ${fmtPair(e)} | ${e.txSet.size} | ${e.calls} | ${poolSels} | \`${e.sampleTx.slice(0, 12)}..\` |`,
      );
    }
    md.push("");
  }

  if (uniqueMissingSelEdges.length > 0) {
    md.push(`### 3B. Selector Disabled or Not Adapted in Live (${uniqueMissingSelEdges.length} unique edges)`);
    md.push("");
    md.push(`| Status | Selector | Label | Pool Address | Direction | Txs | Calls | Pool in Live SQL? | Sample Tx |`);
    md.push(`|---|---|---|---|---|---:|---:|---|---|`);
    for (const e of uniqueMissingSelEdges.slice(0, 50)) {
      const info = getOrCreateSelectorInfo(bySelector, e.selector);
      const poolSels = e.matchedPoolSelectors?.length ? e.matchedPoolSelectors.map((x) => `\`${x}\``).join(", ") : "no";
      md.push(
        `| ${liveStatusBadge(e.selectorLiveStatus)} | \`${e.selector}\` | ${info.label} | \`${e.poolAddress}\` | ${fmtPair(e)} | ${e.txSet.size} | ${e.calls} | ${poolSels} | \`${e.sampleTx.slice(0, 12)}..\` |`,
      );
    }
    md.push("");
  }

  md.push(`## 4. Exact Live-Matched Edges (Top 40 of ${uniqueExactEdges.length})`);
  md.push("");
  md.push(`| Status | Selector | Pool Address | PoolId | Direction | Txs | Calls | Live Candidate Key |`);
  md.push(`|---|---|---|---|---|---:|---:|---|`);
  for (const e of uniqueExactEdges.slice(0, 40)) {
    const pid = e.poolId ? `\`${e.poolId.slice(0, 10)}..\`` : "—";
    const ckey = e.matchedCandidateKey ? `\`${e.matchedCandidateKey.slice(0, 28)}..\`` : "—";
    const cb = e.callbackNote ? ` ⚠️ ${e.callbackNote}` : "";
    md.push(
      `| ${edgeStatusBadge(e.matchStatus)}${cb} | \`${e.selector}\` | \`${e.poolAddress}\` | ${pid} | ${fmtPair(e)} | ${e.txSet.size} | ${e.calls} | ${ckey} |`,
    );
  }
  md.push("");

  if (showTxs > 0) {
    md.push(`## 5. Per-Transaction Route Breakdown (Latest ${Math.min(showTxs, txReports.length)} of ${txReports.length})`);
    md.push("");
    for (const tx of txReports.slice(0, showTxs)) {
      const covIcon =
        tx.txCoverage === "FULL_COVERED"
          ? "✅"
          : tx.txCoverage === "PARTIAL_MISSING_POOL"
            ? "🟡"
            : tx.txCoverage === "PARTIAL_MISSING_SELECTOR"
              ? "❌"
              : "⚪";
      const fundStr = tx.fundingEdges.length
        ? ` | funding: ${tx.fundingEdges.map((f) => `${edgeStatusBadge(f.matchStatus)} \`${f.selector}\` ${sym(f.tokenIn)}`).join(", ")}`
        : "";
      const tagStr = tx.txTags.length ? ` | tags: \`${tx.txTags.join(", ")}\`` : "";
      const wrapStr = tx.wrapperSelectors.length ? ` | wrappers: ${tx.wrapperSelectors.map((w) => `\`${w}\``).join(",")}` : "";
      md.push(
        `- ${covIcon} **blk \`${tx.blockNumber}\` idx=\`${tx.txIndex}\`** \`${tx.txHash}\` (gas=${formatEth(tx.gasCostWei)} ETH, ${tx.txCoverage})${fundStr}${tagStr}${wrapStr}`,
      );
      for (const e of tx.edges) {
        const ins = e.extraTokensIn?.length ? e.extraTokensIn.map(sym).join("+") : sym(e.tokenIn);
        const outs = e.extraTokensOut?.length ? e.extraTokensOut.map(sym).join("+") : sym(e.tokenOut);
        const pid = e.poolId ? ` pid=${e.poolId.slice(0, 10)}..` : "";
        const cb = e.callbackNote ? ` [${e.callbackNote}]` : "";
        md.push(
          `  - ${edgeStatusBadge(e.matchStatus)} \`${e.selector}\` @ \`${shortAddr(e.poolAddress)}\`${pid} **${ins} -> ${outs}** *(${e.source}: ${e.evidence})*${cb}`,
        );
      }
    }
    md.push("");
  }

  const reportMd = md.join("\n");
  console.log(reportMd);

  if (parsed.values["out-md"]) {
    const outPath = resolve(parsed.values["out-md"]);
    writeFileSync(outPath, reportMd, "utf8");
    console.error(`Wrote Markdown report to ${outPath}`);
  }
  if (parsed.values["out-json"]) {
    const outPath = resolve(parsed.values["out-json"]);
    const jsonOut = {
      targetAddress,
      detectedKind,
      directionUsed,
      sqlTableWindow: liveSqlManifest,
      liveSqlEdgeCount: ctx.edgeCount,
      liveFundingOfferCount: ctx.fundingOfferCount,
      summary: {
        txCount: txReports.length,
        okTxs,
        minBlock,
        maxBlock,
        fullCoveredTxs: fullCov,
        partialMissingPoolTxs: partPool,
        partialMissingSelectorTxs: partSel,
        noConversionTxs: noConv,
        totalConversionCalls: totalConvEdges,
        exactMatchedConversionCalls: exactConvEdges,
        uniqueEdges: uniqueEdgesList.length,
        uniqueExactEdges: uniqueExactEdges.length,
        uniqueMissingPoolEdges: uniqueMissingPoolEdges.length,
        uniqueMissingSelectorEdges: uniqueMissingSelEdges.length,
      },
      selectors: sortedSelectors.map((s) => ({
        ...s.info,
        txCount: s.txSet.size,
        calls: s.calls,
        uniquePoolCount: s.uniquePools.size,
        exactLive: s.exactLive,
        reverseOnly: s.reverseOnly,
        poolOnly: s.poolOnly,
        missingPool: s.missingPool,
        missingSel: s.missingSel,
        fundingLive: s.fundingLive,
        fundingMiss: s.fundingMiss,
        sources: [...s.sources],
        callbackNotes: [...s.callbackNotes],
      })),
      edges: uniqueEdgesList.map((e) => ({
        selector: e.selector,
        poolAddress: e.poolAddress,
        poolId: e.poolId,
        tokenIn: e.tokenIn,
        tokenInSymbol: sym(e.tokenIn),
        tokenOut: e.tokenOut,
        tokenOutSymbol: sym(e.tokenOut),
        extraTokensIn: e.extraTokensIn,
        extraTokensOut: e.extraTokensOut,
        matchStatus: e.matchStatus,
        selectorLiveStatus: e.selectorLiveStatus,
        matchedCandidateKey: e.matchedCandidateKey,
        matchedPoolSelectors: e.matchedPoolSelectors,
        callbackNote: e.callbackNote,
        source: e.source,
        txCount: e.txSet.size,
        calls: e.calls,
        sampleTx: e.sampleTx,
      })),
      transactions: txReports.map((tx) => ({
        ...tx,
        gasUsed: tx.gasUsed.toString(),
        effectiveGasPrice: tx.effectiveGasPrice.toString(),
        gasCostWei: tx.gasCostWei.toString(),
      })),
    };
    writeFileSync(outPath, JSON.stringify(jsonOut, null, 2), "utf8");
    console.error(`Wrote JSON report to ${outPath}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
