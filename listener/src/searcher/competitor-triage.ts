import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { prepareGzipJsonRpcFetchInit } from "../shared/rpc/gzip-json-rpc-provider.js";
import { getOrCreateLiveTxEdgeExtractor } from "./analyze-address-live-coverage.js";
import {
  classifyReceiptPhysicalPoolEdges,
  inspectStaticRouteCoverage,
  type StaticRouteCoverageReport,
  type StaticRouteLegQuery,
} from "./runtime/live-blockscan-runtime.js";
import {
  isDeclaredWrapperOrStatelessRouter,
  type FamilyCallFoldingPolicy,
} from "./venues/selector-family-call-folding.js";

const WETH_ADDRESS = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const NATIVE_ETH_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const APPROVAL_TOPIC = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const WETH_DEPOSIT_TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WETH_WITHDRAWAL_TOPIC = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
const UNIV4_POOL_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";
const BALANCER_V2_VAULT = "0xba12222222228d8ba445958a75a0704d566bf2c8";
const MORPHO_BLUE = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";

const SINGLETON_POOL_VAULTS = new Set<string>([
  UNIV4_POOL_MANAGER,
  BALANCER_V2_VAULT,
]);

const COMMON_TOKEN_NOISE_ADDRESSES = new Set<string>([
  WETH_ADDRESS,
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // USDC
  "0xdac17f958d2ee523a2206206994597c13d831ec7", // USDT
  "0x6b175474e89094c44da98b954eedeac495271d0f", // DAI
  "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", // WBTC
]);

/** Lending/liquidation & signed user-intent settlement event topic0s excluded from strict closed-loop atomic arbitrage classification. */
const LENDING_LIQUIDATION_TOPIC0S = new Set<string>([
  "0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286", // Aave V2/V3 / Spark LiquidationCall
  "0xa4946ede45d0c6f06a0f5ce92c9ad3b4751452d2fe0e25010783bcab57a67e41", // Morpho Blue Liquidate
  "0x298637f684da70674f26509b10f07ec2fbc77a335ab1e7d6215a4b2484d8bb52", // Compound V2 LiquidateBorrow
  "0x9850ab1af75177e4a9201c65a2cf7976d5d28e40ef63494b44366f86b2f9412e", // Compound V3 AbsorbCollateral
  "0xf891b2a411b0e66a5f0a6ff1368670fefa287a13f541eb633a386a1a9cc7046b", // Compound V3 BuyCollateral
  "0x5b6a0c66c3f6f769d9e7794e8777db813656c2a246874a98817673c2a60b0f1b", // Euler Liquidate
  "0xa07a543ab8a018198e99ca0184c93fe9050a79400a0a723441f84de1d972cc17", // CoW Protocol GPv2Settlement Trade (user intent)
]);

export interface CatalogPoolStatusEntry {
  readonly address?: string;
  readonly quarantined: boolean;
  readonly selectors?: readonly string[];
  readonly protocol?: string;
}

export interface WinnerPoolClassification {
  readonly address: string;
  readonly status: "active" | "quarantined" | "uncovered";
  readonly catalogSelectors: readonly string[];
  readonly callSelectors: readonly string[];
  readonly protocol?: string;
  readonly foldedChildren?: readonly string[];
  readonly foldedWrappers?: ReadonlyArray<{ readonly address: string; readonly tag: string }>;
}

export type BinaryCompetitionVerdict =
  | "WE_WON"
  | "NO_BACKRUNNER_OBSERVED"
  | "TARGET_BLOCK_MISSED"
  | "COMPETITION_LOST_ATOMIC"
  | "COMPETITION_LOST_NON_ATOMIC";

const SKIPPED_UTILITY_SELECTORS = new Set([
  "0xa9059cbb", // transfer(address,uint256)
  "0x23b872dd", // transferFrom(address,address,uint256)
  "0x095ea7b3", // approve(address,uint256)
  "0x70a08231", // balanceOf(address)
  "0xdd62ed3e", // allowance(address,address)
  "0x18160ddd", // totalSupply()
  "0x313ce567", // decimals()
  "0xd0e30db0", // deposit()
  "0x2e1a7d4d", // withdraw(uint256)
  "0xd505accf", // permit(...)
]);

/**
 * Internal ERC20 / LP share bookkeeping selectors emitted as nested subcalls
 * by a pool contract (e.g. Curve TriCrypto2 add_liquidity -> LP.mint,
 * remove_liquidity_one_coin -> LP.burnFrom). Direct bot-initiated calls to
 * these selectors are still preserved; only nested non-actor subcalls inside
 * an enclosing protocol leg are skipped.
 */
const INTERNAL_LP_BOOKKEEPING_SELECTORS = new Set([
  "0x40c10f19", // mint(address,uint256)
  "0x79cc6790", // burnFrom(address,uint256)
  "0x42966c68", // burn(uint256)
  "0x9dc29fac", // burn(address,uint256)
]);

const ECRECOVER_PRECOMPILE = "0x0000000000000000000000000000000000000001";

/**
 * Known off-chain / signed limit-order settlement selectors (non-destructive annotation
 * in competitor triage; never added to `non-standalone-selectors.json`).
 */
export const KNOWN_SIGNED_ORDER_SELECTORS = new Set<string>([
  "0xd2f1d956", // KyberSwap DSLO LimitOrderProtocol.fillOrderTo(...)
]);

export type OrderAuthRequirement = "SIGNED_ORDER_REQUIRED" | "SUSPECTED_SIGNED_ORDER";

export interface SignedOrderLegAnnotation {
  readonly pool: string;
  readonly selector: string;
  readonly requirement: OrderAuthRequirement;
}

function isEvmPrecompileAddress(addr: string): boolean {
  if (!/^0x[0-9a-f]{40}$/i.test(addr)) return false;
  try {
    const n = BigInt(addr);
    return n >= 1n && n <= 0x100n;
  } catch {
    return false;
  }
}

const DUST_WEI = 10n;
const TOPIC32_RE = /^0x[0-9a-fA-F]{64}$/;
const PADDED_ADDR_TOPIC_RE = /^0x0{24}[0-9a-fA-F]{40}$/;

export interface RawLogLike {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
}

export interface CallTraceFrame {
  readonly type?: string;
  readonly from?: string;
  readonly to?: string;
  readonly value?: string;
  readonly input?: string;
  readonly error?: string;
  readonly calls?: readonly CallTraceFrame[];
}

export interface ParityFrameLike {
  readonly ok: boolean;
  readonly kind: string;
  readonly sender: string;
  readonly target: string | null;
  readonly value: string;
  readonly selector?: string;
  readonly discoveryInput?: string;
  readonly path?: string | readonly number[];
}

export interface MinimalReceiptLike {
  readonly transactionHash?: string;
  readonly transactionIndex: number | string;
  readonly from: string;
  readonly to?: string | null;
  readonly status?: number | string;
  readonly logs: readonly RawLogLike[];
}

export interface CompetitorProfitMetrics {
  readonly ethWethGrossWei: bigint;
  readonly ethWethGrossIn: bigint;
  readonly coinbaseInternalBribeWei: bigint;
  readonly erc20Deltas: ReadonlyMap<string, bigint>;
  readonly erc20GrossIn: ReadonlyMap<string, bigint>;
  readonly profitMode: "ETH_WETH" | "TOKEN_RETAINED_OR_MIXED";
}

export function relativeErc20DustToleranceWei(grossInWei: bigint): bigint {
  const ppm = grossInWei > 0n ? grossInWei / 1_000_000n : 0n;
  return ppm > DUST_WEI ? ppm : DUST_WEI;
}

export type NonAtomicExclusionReason = "EXCLUDED_INVENTORY_SPEND" | "EXCLUDED_SANDWICH";

export interface NonAtomicCheckResult {
  readonly excluded: boolean;
  readonly reason?: NonAtomicExclusionReason;
  readonly detail?: string;
}

export type CompetitorStrategyKind = "EXCLUDED" | "BLOCKSCAN" | "BACKRUN" | "UNKNOWN";
export type BackrunSubkind = "BACKRUN_PRIMARY" | "BACKRUN_BUNDLE_SWEEP";
export type CausalPrefixMode = "none" | "sparse-edge-touch" | "sparse-transitive" | "full-prefix-fallback";

export interface CompetitorTriageRecord {
  readonly schema: "competitor-triage/v1";
  readonly txHash: string;
  readonly blockNumber: number;
  readonly txIndex: number;
  readonly txFrom: string;
  readonly txTo: string | null;
  readonly strategyKind: CompetitorStrategyKind;
  readonly backrunSubkind: BackrunSubkind | null;
  readonly exclusionReason: NonAtomicExclusionReason | null;
  readonly exclusionDetail: string | null;
  readonly victimTxHash: string | null;
  readonly victimTxIndex: number | null;
  readonly victimTxTo: string | null;
  readonly causalMethod:
    | "top-of-block"
    | "resource-overlap-critical"
    | "prestate-write-intersection"
    | "prefix-binary-search"
    | "excluded"
    | "unresolved";
  readonly replayTargetBlock: number | null;
  readonly prefixThroughIndex: number | null;
  readonly prefixTxIndices: readonly number[] | null;
  readonly prefixMode: CausalPrefixMode;
  readonly ethWethGrossWei: string;
  readonly topEthWethGrossWei?: string | null;
  readonly coinbaseInternalBribeWei: string;
  readonly gasUsed: string;
  readonly baseFeeCostWei: string;
  readonly priorityFeeCostWei: string;
  readonly profitMode: "ETH_WETH" | "TOKEN_RETAINED_OR_MIXED";
  readonly cycleClosed: boolean;
  readonly uncapturedCalls: readonly string[];
  readonly legs: readonly StaticRouteLegQuery[];
  readonly coverage: StaticRouteCoverageReport | null;
  readonly signedOrderLegs?: readonly SignedOrderLegAnnotation[];
  /** Declarative folded + active/quarantined/uncovered pool classification via `selector-*.json`. */
  readonly winnerPools?: readonly WinnerPoolClassification[];
}

export interface BlockRpcCacheEntry {
  readonly block: any;
  readonly receipts: any[];
}

export type BlockRpcCache = Map<number, BlockRpcCacheEntry>;

function topicAddress(topic: string | undefined): string | null {
  if (!topic || !TOPIC32_RE.test(topic)) return null;
  return `0x${topic.slice(-40)}`.toLowerCase();
}

function parseHexBigInt(val: string | number | bigint | undefined | null): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number") return BigInt(val);
  if (typeof val !== "string" || val === "" || val === "0x") return 0n;
  return BigInt(val);
}

function normalizeCycleAsset(token: string): string {
  const low = token.toLowerCase();
  if (low === ZERO_ADDRESS || low === NATIVE_ETH_SENTINEL) return WETH_ADDRESS;
  return low;
}

/**
 * Verify that the extracted swap/conversion legs form a self-contained closed
 * atomic arbitrage subgraph (normalizing Native ETH <-> WETH):
 *  1. At least 2 conversion legs;
 *  2. Every leg's normalized `tokenIn` is produced as some leg's normalized `tokenOut`
 *     (otherwise at least one input asset was sourced outside the extracted swap legs,
 *     e.g. a reward harvest, staking claim, liquidation, callback drain, or unadapted leg);
 *  3. The directed token graph contains at least one directed cycle.
 */
export function isClosedConversionCycle(legs: readonly StaticRouteLegQuery[]): boolean {
  if (legs.length < 2) return false;
  const adj = new Map<string, Set<string>>();
  const ins = new Set<string>();
  const outs = new Set<string>();
  for (const leg of legs) {
    const a = normalizeCycleAsset(leg.tokenIn);
    const b = normalizeCycleAsset(leg.tokenOut);
    ins.add(a);
    outs.add(b);
    let next = adj.get(a);
    if (!next) {
      next = new Set<string>();
      adj.set(a, next);
    }
    next.add(b);
  }
  for (const tokenIn of ins) {
    if (!outs.has(tokenIn)) return false;
  }
  // Standard 3-color DFS cycle detection (0=unvisited, 1=visiting, 2=done).
  const state = new Map<string, number>();
  const dfs = (u: string): boolean => {
    state.set(u, 1);
    const neighbors = adj.get(u);
    if (neighbors) {
      for (const v of neighbors) {
        const st = state.get(v) ?? 0;
        if (st === 1) return true;
        if (st === 0 && dfs(v)) return true;
      }
    }
    state.set(u, 2);
    return false;
  };
  for (const u of adj.keys()) {
    if ((state.get(u) ?? 0) === 0 && dfs(u)) return true;
  }
  return false;
}

function framePathSegments(path: string | readonly number[] | undefined): string[] {
  if (typeof path === "string") {
    return path.length === 0 ? [] : path.split(/[.,]/).filter((s) => s.length > 0);
  }
  if (Array.isArray(path)) return path.map((x) => String(x));
  return [];
}

/**
 * Identify direct non-static calls from the competitor's bot/EOA that were NOT
 * captured as swap legs or funding calls (e.g. reward harvests, MasterChef claims,
 * liquidations, unprotected callback drains, or ERC-314 transfer-for-ETH hooks).
 */
export function extractUncapturedBotCalls(input: {
  readonly frames: readonly ParityFrameLike[];
  readonly actors: ReadonlySet<string>;
  readonly legs: readonly StaticRouteLegQuery[];
  readonly fundingPools?: ReadonlySet<string>;
  readonly blockMiner?: string;
}): readonly string[] {
  const capturedLegKeys = new Set<string>();
  for (const leg of input.legs) {
    capturedLegKeys.add(`${leg.pool.toLowerCase()}:${leg.selector.toLowerCase()}`);
  }
  const fundingPools = input.fundingPools ?? new Set<string>();
  const minerLower = input.blockMiner?.toLowerCase() ?? "";

  // Detect ERC-314 style transfer() calls whose subtree sends native ETH back to an actor.
  const ethReturnParentPrefixes = new Set<string>();
  for (const f of input.frames) {
    if (!f.ok || f.kind !== "call" || !f.target) continue;
    const segs = framePathSegments(f.path);
    if (segs.length === 0) continue;
    const val = parseHexBigInt(f.value);
    if (val <= 0n) continue;
    if (!input.actors.has(f.target.toLowerCase())) continue;
    if (f.sender.toLowerCase() === WETH_ADDRESS || input.actors.has(f.sender.toLowerCase())) continue;
    for (let depth = 1; depth <= segs.length; depth++) {
      ethReturnParentPrefixes.add(segs.slice(0, depth).join("."));
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const f of input.frames) {
    if (!f.ok || f.kind !== "call" || !f.target) continue;
    const from = f.sender.toLowerCase();
    const to = f.target.toLowerCase();
    if (!input.actors.has(from) || input.actors.has(to)) continue;
    if (!to || to === WETH_ADDRESS || to === minerLower || isEvmPrecompileAddress(to)) continue;
    if (fundingPools.has(to) || to === MORPHO_BLUE) continue;
    const rawSel =
      f.selector ??
      (typeof f.discoveryInput === "string" && f.discoveryInput.length >= 10
        ? f.discoveryInput.slice(0, 10)
        : "0x");
    const sel = rawSel.toLowerCase();
    if (sel === "0x" || sel.length !== 10) continue;
    if (capturedLegKeys.has(`${to}:${sel}`)) continue;
    // Skip singleton vault internal unlock/settle/take helpers if a leg already captured the vault.
    if (SINGLETON_POOL_VAULTS.has(to) && input.legs.some((l) => l.pool.toLowerCase() === to)) continue;
    const pathKey = framePathSegments(f.path).join(".");
    const isTransferEthSwap =
      (sel === "0xa9059cbb" || sel === "0x23b872dd") && pathKey !== "" && ethReturnParentPrefixes.has(pathKey);
    if (SKIPPED_UTILITY_SELECTORS.has(sel) && !isTransferEthSwap) continue;
    const key = isTransferEthSwap ? `${sel}[eth-hook]:${to}` : `${sel}:${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return Object.freeze(out);
}

const ADAPTED_LIVE_SELECTOR_STATUSES = new Set<string>([
  "LIVE_ACTIVE",
  "LIVE_ACTIVE_ZERO_EDGES",
  "ENABLED_NOT_IN_ACCEPTANCE",
  "CREDIT_LIVE",
]);

function normalizeTraceCallPath(path: string | readonly number[] | undefined): string {
  if (Array.isArray(path)) return path.join(",");
  return typeof path === "string" ? path : "";
}

function isStrictDescendantCallPath(ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return false;
  return ancestor === "" ? descendant !== "" : descendant.startsWith(`${ancestor},`);
}

/**
 * Exclude inner protocol sub-legs already subsumed by an enclosing adapted composite edge
 * (e.g. CurveRouterNG or declarative `internalSubSelectors` declared in family `touched.json`),
 * while preserving descendant callbacks that re-enter a bot actor contract.
 */
export function filterSubsumedNestedConversionEdges<
  E extends {
    readonly callPath: string;
    readonly source: string;
    readonly selectorLiveStatus: string;
    readonly selector?: string;
  },
>(
  edges: readonly E[],
  frames: readonly { readonly ok?: boolean; readonly path?: string | readonly number[]; readonly target?: string | null }[],
  actors: ReadonlySet<string>,
  foldingPolicy?: FamilyCallFoldingPolicy,
): E[] {
  const actorFramePaths = new Set<string>();
  for (const f of frames) {
    if ((f.ok ?? true) && typeof f.target === "string" && actors.has(f.target.toLowerCase())) {
      actorFramePaths.add(normalizeTraceCallPath(f.path));
    }
  }
  return edges.filter((inner) => {
    const innerPath = normalizeTraceCallPath(inner.callPath);
    const innerSel = typeof inner.selector === "string" ? inner.selector.toLowerCase() : "";
    const segs = innerPath === "" ? [] : innerPath.split(",");
    for (const outer of edges) {
      if (outer === inner) continue;
      const outerAdapted =
        outer.source === "live-family-discovery" &&
        ADAPTED_LIVE_SELECTOR_STATUSES.has(outer.selectorLiveStatus);
      const outerSel = typeof outer.selector === "string" ? outer.selector.toLowerCase() : "";
      const declaredSub =
        Boolean(innerSel) &&
        Boolean(outerSel && foldingPolicy?.internalSubSelectorsByFamily.get(outerSel)?.has(innerSel));
      if (!outerAdapted && !declaredSub) continue;
      const outerPath = normalizeTraceCallPath(outer.callPath);
      if (!isStrictDescendantCallPath(outerPath, innerPath)) continue;
      const outerDepth = outerPath === "" ? 0 : outerPath.split(",").length;
      let reenteredActor = false;
      for (let d = outerDepth + 1; d <= segs.length; d++) {
        if (actorFramePaths.has(segs.slice(0, d).join(","))) {
          reenteredActor = true;
          break;
        }
      }
      if (!reenteredActor) return false;
    }
    return true;
  });
}

/**
 * Pure declarative call-tree folding powered exclusively by `FamilyCallFoldingPolicy`
 * (derived from compiled `selector-*.json`) and the catalog pool set.
 *
 * - Downstream folding: callees invoked inside an active/quarantined catalog pool subtree
 *   (including declared `internalSubSelectors`) fold into their parent catalog pool.
 * - Upstream folding: thin wrappers/feeders declared in `foldingPolicy.wrapperTargets` or
 *   `foldingPolicy.statelessRouters` (or single-pool pass-through intermediaries) fold into
 *   their underlying catalog pool as `wrapper_of:<underlyingPool>`, never `UNCOVERED`.
 */
export function foldCallTreeWrappersAndSubcalls(input: {
  readonly callTrace: CallTraceFrame | null | undefined;
  readonly isKnownPool: (addrLower: string) => boolean;
  readonly foldingPolicy?: FamilyCallFoldingPolicy;
  readonly actors?: ReadonlySet<string>;
  readonly fallbackPoolAddresses?: readonly string[];
}): Map<string, string> {
  const foldedToParent = new Map<string, string>();
  const { callTrace, isKnownPool, foldingPolicy, actors, fallbackPoolAddresses } = input;

  const findFirstDescendantKnownPool = (node: CallTraceFrame): string | null => {
    if (!Array.isArray(node.calls)) return null;
    for (const child of node.calls) {
      if (!child || child.error) continue;
      const toLow =
        typeof child.to === "string" && /^0x[0-9a-fA-F]{40}$/.test(child.to) ? child.to.toLowerCase() : null;
      if (toLow && !COMMON_TOKEN_NOISE_ADDRESSES.has(toLow) && isKnownPool(toLow)) return toLow;
      const nested = findFirstDescendantKnownPool(child);
      if (nested) return nested;
    }
    return null;
  };

  const walk = (
    node: CallTraceFrame | null | undefined,
    ancestorKnownPool: string | null,
    ancestorSelector: string | null,
  ): void => {
    if (!node || node.error) return;
    const toLow =
      typeof node.to === "string" && /^0x[0-9a-fA-F]{40}$/.test(node.to) ? node.to.toLowerCase() : null;
    const selLow =
      typeof node.input === "string" && /^0x[0-9a-fA-F]{8}/.test(node.input)
        ? node.input.slice(0, 10).toLowerCase()
        : null;
    const callType = (node.type ?? "CALL").toUpperCase();

    // Flash-loan / swap callbacks that re-enter the bot/EOA actor start a fresh top-level leg context;
    // never fold a distinct second-leg pool called by the bot back into the flash-loan / first-leg pool!
    if (toLow && actors?.has(toLow)) {
      if (Array.isArray(node.calls)) {
        for (const child of node.calls) walk(child, null, null);
      }
      return;
    }

    const validNonToken = toLow !== null && !COMMON_TOKEN_NOISE_ADDRESSES.has(toLow);
    const selfIsKnown = validNonToken && isKnownPool(toLow);

    if (validNonToken && !selfIsKnown) {
      if (ancestorKnownPool !== null) {
        // Structural subsumption: once inside a known catalog pool (without calling back into `actors`,
        // which resets `ancestorKnownPool = null` above), any non-known internal helper/hook/oracle/delegate
        // subcontract invoked inside that pool's execution belongs to the enclosing pool and must never
        // be reported as an independent uncovered DEX pool.
        if (!foldedToParent.has(toLow)) {
          foldedToParent.set(toLow, ancestorKnownPool);
        }
      } else if (isDeclaredWrapperOrStatelessRouter(toLow, foldingPolicy)) {
        // Upstream thin wrapper / feeder explicitly declared in compiled selector-*.json.
        const desc = findFirstDescendantKnownPool(node);
        if (desc) foldedToParent.set(toLow, desc);
      }
    }

    const nextAncestor = selfIsKnown ? toLow : ancestorKnownPool;
    const nextSelector = selfIsKnown ? selLow : ancestorSelector;
    if (Array.isArray(node.calls)) {
      for (const child of node.calls) {
        walk(child, nextAncestor, nextSelector);
      }
    }
  };

  walk(callTrace, null, null);

  if (fallbackPoolAddresses && fallbackPoolAddresses.length > 0) {
    const firstKnown = fallbackPoolAddresses.map((a) => a.toLowerCase()).find((a) => isKnownPool(a)) ?? null;
    if (firstKnown) {
      for (const addr of fallbackPoolAddresses) {
        const low = addr.toLowerCase();
        if (!isKnownPool(low) && isDeclaredWrapperOrStatelessRouter(low, foldingPolicy) && !foldedToParent.has(low)) {
          foldedToParent.set(low, firstKnown);
        }
      }
    }
  }

  return foldedToParent;
}

/**
 * Extracts non-reverted state-mutating 4-byte calldata selectors per non-token callee address
 * from a `callTracer` tree. Ignores read-only `STATICCALL` subtrees (e.g. `slot0()`, `balanceOf()`,
 * off-chain quote queries), `DELEGATECALL` implementation targets, EVM precompiles, and universal
 * ERC-20 bookkeeping selectors so read-only checks never create false `UNCOVERED` pool verdicts.
 */
export function extractCallSelectorsByAddressFromTrace(
  frame: CallTraceFrame | null | undefined,
  out = new Map<string, Set<string>>(),
): Map<string, Set<string>> {
  if (!frame || frame.error) return out;
  const frameType = typeof frame.type === "string" ? frame.type.toUpperCase() : "CALL";
  if (frameType === "STATICCALL") return out;
  if (
    frameType !== "DELEGATECALL" &&
    typeof frame.to === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(frame.to)
  ) {
    const toLow = frame.to.toLowerCase();
    if (
      !COMMON_TOKEN_NOISE_ADDRESSES.has(toLow) &&
      !isEvmPrecompileAddress(toLow) &&
      toLow !== "0x0000000000000000000000000000000000000000" &&
      typeof frame.input === "string" &&
      /^0x[0-9a-fA-F]{8}/.test(frame.input)
    ) {
      const sel = frame.input.slice(0, 10).toLowerCase();
      if (!SKIPPED_UTILITY_SELECTORS.has(sel)) {
        let set = out.get(toLow);
        if (!set) {
          set = new Set<string>();
          out.set(toLow, set);
        }
        set.add(sel);
      }
    }
  }
  if (Array.isArray(frame.calls)) {
    for (const ch of frame.calls) extractCallSelectorsByAddressFromTrace(ch, out);
  }
  return out;
}

/**
 * Classifies all pool targets in a winning tx into `"active" | "quarantined" | "uncovered"`,
 * folding declared thin wrappers/routers into `wrapper_of:<underlyingPool>` and internal subcalls
 * into their enclosing catalog pool using `FamilyCallFoldingPolicy`.
 */
export function classifyWinnerPools(input: {
  readonly poolAddresses: readonly string[];
  readonly callTrace?: CallTraceFrame | null;
  readonly callSelectorsByAddr?: ReadonlyMap<string, readonly string[]>;
  readonly knownCatalogAddresses?: ReadonlySet<string>;
  readonly catalogPoolStatus?: ReadonlyMap<string, CatalogPoolStatusEntry>;
  readonly foldingPolicy?: FamilyCallFoldingPolicy;
  readonly actors?: ReadonlySet<string>;
}): WinnerPoolClassification[] {
  const isKnownPool = (addr: string): boolean =>
    Boolean(input.catalogPoolStatus?.has(addr) || input.knownCatalogAddresses?.has(addr));
  const lowered = input.poolAddresses.map((a) => a.toLowerCase());
  const foldedToParent = foldCallTreeWrappersAndSubcalls({
    callTrace: input.callTrace,
    isKnownPool,
    foldingPolicy: input.foldingPolicy,
    actors: input.actors,
    fallbackPoolAddresses: lowered,
  });

  const derivedSelectors = input.callSelectorsByAddr
    ? null
    : input.callTrace
      ? extractCallSelectorsByAddressFromTrace(input.callTrace)
      : null;

  const foldedChildrenByParent = new Map<string, Set<string>>();
  const ordered = new Set<string>();
  const addOrFold = (addr: string): void => {
    const parent = foldedToParent.get(addr);
    if (parent && parent !== addr) {
      ordered.add(parent);
      let set = foldedChildrenByParent.get(parent);
      if (!set) {
        set = new Set<string>();
        foldedChildrenByParent.set(parent, set);
      }
      set.add(addr);
      return;
    }
    ordered.add(addr);
  };

  for (const a of lowered) addOrFold(a);
  if (input.callSelectorsByAddr) {
    for (const addr of input.callSelectorsByAddr.keys()) {
      if (input.catalogPoolStatus?.has(addr)) ordered.add(addr);
      else if (foldedToParent.has(addr)) addOrFold(addr);
    }
  } else if (derivedSelectors) {
    for (const addr of derivedSelectors.keys()) {
      if (input.catalogPoolStatus?.has(addr)) ordered.add(addr);
      else if (foldedToParent.has(addr)) addOrFold(addr);
    }
  }

  const out: WinnerPoolClassification[] = [];
  for (const addr of ordered) {
    const meta = input.catalogPoolStatus?.get(addr);
    const known = Boolean(meta || input.knownCatalogAddresses?.has(addr));
    const status: WinnerPoolClassification["status"] = meta
      ? meta.quarantined
        ? "quarantined"
        : "active"
      : known
        ? "active"
        : "uncovered";
    const folded = foldedChildrenByParent.get(addr);
    const sortedFolded = folded && folded.size > 0 ? [...folded].sort() : [];
    const callSelectors =
      input.callSelectorsByAddr?.get(addr) ??
      (derivedSelectors?.has(addr) ? [...derivedSelectors.get(addr)!].sort() : []);
    out.push(
      Object.freeze({
        address: addr,
        status,
        catalogSelectors: Object.freeze([...(meta?.selectors ?? [])]),
        callSelectors: Object.freeze([...callSelectors]),
        ...(meta?.protocol ? { protocol: meta.protocol } : {}),
        ...(sortedFolded.length > 0
          ? {
              foldedChildren: Object.freeze(sortedFolded),
              foldedWrappers: Object.freeze(
                sortedFolded.map((child) => Object.freeze({ address: child, tag: `wrapper_of:${addr}` })),
              ),
            }
          : {}),
      }),
    );
  }
  return out;
}

/**
 * Deterministic strict closed-loop atomic arbitrage classifier built directly on top of
 * `classifyCompetitorNonAtomic` (zero duplicated conservation logic!):
 *  1. Excludes reverted txs and lending liquidation events (Aave/Morpho/Compound/Euler);
 *  2. Requires >= 2 distinct non-token pool/venue targets (union of logs and non-reverted
 *     callTracer callees with >=4B calldata — captures 0-log PropAMM pools);
 *  3. Delegates ERC-20 inventory spend & sandwich exclusion to `classifyCompetitorNonAtomic`;
 *  4. Verifies net positive ETH/WETH+coinbase profit (or single-profit-token retention with >=0 ETH/WETH).
 */
export function sumCallTraceCoinbaseTransfers(
  frame: CallTraceFrame | null | undefined,
  coinbaseLower: string,
): bigint {
  if (!frame || frame.error || !coinbaseLower) return 0n;
  let total = 0n;
  if (
    typeof frame.to === "string" &&
    frame.to.toLowerCase() === coinbaseLower &&
    typeof frame.value === "string" &&
    frame.value !== "0x" &&
    frame.value !== "0x0"
  ) {
    const val = parseHexBigInt(frame.value);
    if (val > 0n) total += val;
  }
  if (Array.isArray(frame.calls)) {
    for (const ch of frame.calls) total += sumCallTraceCoinbaseTransfers(ch, coinbaseLower);
  }
  return total;
}

/**
 * Pure Replay-Gross-10% decision predicate — SINGLE source of truth shared by
 * `triageCompetitorTx` and fast block-window Gap triage so `BLOCKSCAN` vs `BACKRUN`
 * can NEVER diverge across replay modes (nor flip due to external State-Stream logs).
 */
export function isBlockscanAtTopByReplayGross10(input: {
  readonly profitMode: "ETH_WETH" | "TOKEN_RETAINED_OR_MIXED";
  readonly actualGrossWei: bigint;
  readonly topSim:
    | {
        readonly kind: "ok";
        readonly grossWei: bigint;
        readonly profitMode: "ETH_WETH" | "TOKEN_RETAINED_OR_MIXED";
        readonly touchedPools: boolean;
      }
    | { readonly kind: "reverted" }
    | { readonly kind: "invalid" };
}): boolean {
  if (input.topSim.kind !== "ok") return false;
  if (input.profitMode === "ETH_WETH") {
    return input.topSim.grossWei > 0n && 10n * input.actualGrossWei <= 11n * input.topSim.grossWei;
  }
  return input.topSim.touchedPools;
}

/**
 * Single canonical strategy-kind resolver shared by both `triageCompetitorTx` and
 * `classifyBlockTopStrategyForTx` so every replay / Gap entry produces identical
 * `BLOCKSCAN` / `BACKRUN` / `UNKNOWN` classification from the exact same function.
 */
export function resolveBlockTopStrategyKind(input: {
  readonly profitMode: "ETH_WETH" | "TOKEN_RETAINED_OR_MIXED";
  readonly actualGrossWei: bigint;
  readonly topSim:
    | {
        readonly kind: "ok";
        readonly grossWei: bigint;
        readonly profitMode: "ETH_WETH" | "TOKEN_RETAINED_OR_MIXED";
        readonly touchedPools: boolean;
      }
    | { readonly kind: "reverted" }
    | { readonly kind: "invalid" };
}): "BLOCKSCAN" | "BACKRUN" | "UNKNOWN" {
  if (input.topSim.kind === "invalid") return "UNKNOWN";
  return isBlockscanAtTopByReplayGross10(input) ? "BLOCKSCAN" : "BACKRUN";
}

export function isStrictClosedLoopAtomicFromReceiptAndTrace(input: {
  readonly txFrom: string;
  readonly txTo: string | null | undefined;
  readonly txIndex: number;
  readonly status?: number | string;
  readonly receiptLogs: readonly RawLogLike[];
  readonly callTrace?: CallTraceFrame | null;
  readonly blockMiner: string;
  readonly priorBlockReceipts: readonly MinimalReceiptLike[];
}): boolean {
  if (input.status !== undefined && Number(BigInt(input.status)) !== 1) return false;
  const netByAddr = new Map<string, Map<string, bigint>>();
  const addNet = (addr: string, token: string, delta: bigint): void => {
    if (delta === 0n) return;
    let m = netByAddr.get(addr);
    if (!m) {
      m = new Map<string, bigint>();
      netByAddr.set(addr, m);
    }
    m.set(token, (m.get(token) ?? 0n) + delta);
  };
  const actors = actorSet(input.txFrom, input.txTo);
  const minerLower = input.blockMiner.toLowerCase();
  let actorSentAnyAsset = false;
  for (const log of input.receiptLogs) {
    const t0 = log.topics[0]?.toLowerCase();
    if (t0 && LENDING_LIQUIDATION_TOPIC0S.has(t0)) return false;
    if (t0 === TRANSFER_TOPIC && log.topics.length === 3 && log.data && log.data.length >= 66) {
      const token = log.address.toLowerCase();
      const tFrom = topicAddress(log.topics[1]);
      const tTo = topicAddress(log.topics[2]);
      const amt = parseHexBigInt(log.data);
      if (tFrom && tTo && amt > 0n) {
        addNet(tFrom, token, -amt);
        addNet(tTo, token, amt);
        if (actors.has(tFrom) && !actors.has(tTo) && tTo !== minerLower) {
          actorSentAnyAsset = true;
        }
      }
    }
  }
  const pools = new Set<string>(extractPoolResourcesFromLogs(input.receiptLogs, actors));
  const calledNonStatic = new Set<string>();
  const walkTrace = (node: CallTraceFrame | null | undefined): void => {
    if (!node || node.error) return;
    const fType = (node.type ?? "CALL").toUpperCase();
    if (fType === "STATICCALL") return;
    const fromLow =
      typeof node.from === "string" && /^0x[0-9a-fA-F]{40}$/.test(node.from) ? node.from.toLowerCase() : null;
    const toLow =
      typeof node.to === "string" && /^0x[0-9a-fA-F]{40}$/.test(node.to) ? node.to.toLowerCase() : null;
    if (toLow) calledNonStatic.add(toLow);
    if (fType !== "DELEGATECALL" && fromLow && toLow && fromLow !== WETH_ADDRESS && toLow !== WETH_ADDRESS) {
      const val = parseHexBigInt(node.value);
      if (val > 0n) {
        addNet(fromLow, NATIVE_ETH_SENTINEL, -val);
        addNet(toLow, NATIVE_ETH_SENTINEL, val);
        if (actors.has(fromLow) && !actors.has(toLow) && toLow !== minerLower) {
          actorSentAnyAsset = true;
        }
      }
    }
    if (Array.isArray(node.calls)) {
      for (const ch of node.calls) walkTrace(ch);
    }
  };
  walkTrace(input.callTrace);

  // Add real net-inventory-exchanging pools (both 0-log PropAMMs/PMMs and standard DEX pools)
  // while counting bidirectional exchange venues so 1-way LP withdrawals (Burn/Collect) and
  // zero-input staking/bridge claims are never misclassified as closed-loop arbitrage.
  let hasOneSidedPassiveSender = false;
  const exchangeVenues = new Set<string>();
  for (const res of pools) {
    // Scoped singleton vault poolIds (UniV4 PoolManager:poolId, BalancerV2 Vault:poolId)
    // represent distinct swap pools inside a shared settlement vault.
    if (res.includes(":")) {
      exchangeVenues.add(res);
    }
  }
  for (const [addr, tokMap] of netByAddr) {
    if (addr === ZERO_ADDRESS || addr === WETH_ADDRESS || addr === minerLower || actors.has(addr)) continue;
    let hasNetOut = false;
    let hasNetIn = false;
    let negTok: string | null = null;
    let posTok: string | null = null;
    for (const [tok, delta] of tokMap) {
      if (delta < -DUST_WEI) {
        hasNetOut = true;
        negTok = tok;
      } else if (delta > DUST_WEI) {
        hasNetIn = true;
        posTok = tok;
      }
    }
    if (hasNetOut && hasNetIn && negTok !== posTok) {
      pools.add(addr);
      if (!SINGLETON_POOL_VAULTS.has(addr)) {
        exchangeVenues.add(addr);
      }
    } else if (hasNetOut && !hasNetIn && !calledNonStatic.has(addr)) {
      hasOneSidedPassiveSender = true;
    }
  }
  pools.delete(minerLower);
  if (pools.size < 2 || exchangeVenues.size < 2) return false;

  const nonAtomic = classifyCompetitorNonAtomic({
    txFrom: input.txFrom,
    txTo: input.txTo,
    txIndex: input.txIndex,
    receiptLogs: input.receiptLogs,
    callTrace: input.callTrace,
    blockMiner: input.blockMiner,
    priorBlockReceipts: input.priorBlockReceipts,
  });
  if (nonAtomic.excluded) return false;

  const profit = computeEthWethGrossProfit({
    txFrom: input.txFrom,
    txTo: input.txTo,
    blockMiner: input.blockMiner,
    receiptLogs: input.receiptLogs,
    callTrace: input.callTrace,
  });
  const totalCoinbaseTransferWei = sumCallTraceCoinbaseTransfers(input.callTrace, minerLower);
  // `computeEthWethGrossProfit` does NOT deduct `coinbaseInternalBribeWei` from `nativeDelta`,
  // so `profit.ethWethGrossWei` is already gross ETH+WETH before coinbase bribe.
  const ethEquivBeforeBribe = profit.ethWethGrossWei;
  if (ethEquivBeforeBribe > 0n) return true;
  if (hasOneSidedPassiveSender) return false;
  let positiveNonWethCount = 0;
  for (const d of profit.erc20Deltas.values()) {
    if (d > DUST_WEI) positiveNonWethCount++;
  }
  if (positiveNonWethCount >= 1 && ethEquivBeforeBribe >= 0n) {
    // Reject pure 1-way reward/vault claims where actors sent 0 assets into any pool and paid 0 coinbase bribe.
    return actorSentAnyAsset || totalCoinbaseTransferWei > 0n;
  }
  if (positiveNonWethCount === 0 && ethEquivBeforeBribe === 0n) {
    // Child/callback-contract coinbase bribe on a fully closed-loop multi-pool arb (e.g. 26685446#86).
    if (totalCoinbaseTransferWei > 0n) {
      return true;
    }
    // Handle profit-sweep to a separate treasury EOA (neither txFrom nor txTo) ONLY when
    // `actors` both sent `token` to a pool/counterparty AND received strictly MORE back from
    // pools than it swept (0 < swept < poolIn), ruling out 100% pass-through aggregator routers!
    const senders = new Set<string>();
    const actorOutByTok = new Map<string, bigint>();
    const actorInFromPoolByTok = new Map<string, bigint>();
    const sweptToTreasuryByTok = new Map<string, bigint>();
    for (const log of input.receiptLogs) {
      if (log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC || log.topics.length !== 3) continue;
      const tFrom = topicAddress(log.topics[1]);
      if (tFrom) senders.add(tFrom);
    }
    for (const log of input.receiptLogs) {
      if (log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC || log.topics.length !== 3 || !log.data || log.data.length < 66) continue;
      const token = log.address.toLowerCase();
      const tFrom = topicAddress(log.topics[1]);
      const tTo = topicAddress(log.topics[2]);
      const amt = parseHexBigInt(log.data);
      if (!tFrom || !tTo || amt <= 0n) continue;
      if (!actors.has(tFrom) && actors.has(tTo)) {
        actorInFromPoolByTok.set(token, (actorInFromPoolByTok.get(token) ?? 0n) + amt);
      } else if (actors.has(tFrom) && !actors.has(tTo)) {
        if (!pools.has(tTo) && !senders.has(tTo) && tTo !== minerLower) {
          sweptToTreasuryByTok.set(token, (sweptToTreasuryByTok.get(token) ?? 0n) + amt);
        } else {
          actorOutByTok.set(token, (actorOutByTok.get(token) ?? 0n) + amt);
        }
      }
    }
    for (const [tok, swept] of sweptToTreasuryByTok) {
      const poolIn = actorInFromPoolByTok.get(tok) ?? 0n;
      const poolOut = actorOutByTok.get(tok) ?? 0n;
      if (poolOut > 0n && poolIn > 0n && swept > 0n && swept < poolIn) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Binary deterministic competition verdict for every submitted opportunity.
 */
export function classifyBinaryCompetitionVerdict(input: {
  readonly weWon: boolean;
  readonly victimMinedBlock: number | null;
  readonly ourMinTargetBlock: number;
  readonly ourMaxTargetBlock: number;
  readonly competitorTxHash: string | null;
  readonly competitorIsStrictClosedLoopAtomic: boolean | null;
}): BinaryCompetitionVerdict {
  if (input.weWon) return "WE_WON";
  if (!input.competitorTxHash) {
    if (
      input.victimMinedBlock !== null &&
      input.ourMinTargetBlock > 0 &&
      input.ourMaxTargetBlock > 0 &&
      (input.victimMinedBlock < input.ourMinTargetBlock || input.victimMinedBlock > input.ourMaxTargetBlock)
    ) {
      return "TARGET_BLOCK_MISSED";
    }
    return "NO_BACKRUNNER_OBSERVED";
  }
  if (
    input.victimMinedBlock !== null &&
    input.ourMinTargetBlock > 0 &&
    input.ourMaxTargetBlock > 0 &&
    (input.victimMinedBlock < input.ourMinTargetBlock || input.victimMinedBlock > input.ourMaxTargetBlock)
  ) {
    return "TARGET_BLOCK_MISSED";
  }
  return input.competitorIsStrictClosedLoopAtomic === true
    ? "COMPETITION_LOST_ATOMIC"
    : "COMPETITION_LOST_NON_ATOMIC";
}

/**
 * Computes `AtomicWinRate = WE_WON / (SUBMITTED - NO_BACKRUNNER_OBSERVED - COMPETITION_LOST_NON_ATOMIC)`.
 */
export function computeAtomicWinRate(counts: Readonly<Partial<Record<BinaryCompetitionVerdict, number>>> & {
  readonly submitted: number;
}): { readonly denominator: number; readonly winRatePct: number } {
  const weWon = counts.WE_WON ?? 0;
  const noBackrunner = counts.NO_BACKRUNNER_OBSERVED ?? 0;
  const lostNonAtomic = counts.COMPETITION_LOST_NON_ATOMIC ?? 0;
  const denominator = Math.max(0, counts.submitted - noBackrunner - lostNonAtomic);
  const winRatePct = denominator > 0 ? Number(((weWon / denominator) * 100).toFixed(2)) : 0;
  return Object.freeze({ denominator, winRatePct });
}

function actorSet(txFrom: string, txTo: string | null | undefined): Set<string> {
  const out = new Set<string>([txFrom.toLowerCase()]);
  if (txTo) out.add(txTo.toLowerCase());
  return out;
}

/**
 * Extract mutated DEX/protocol resource keys from receipt logs while ignoring
 * token transfers/approvals and WETH wrap/unwrap events. Disambiguates
 * singleton pool vaults (Uniswap V4 PoolManager, Balancer V2 Vault) by 32-byte poolId (topic[1]).
 */
export function extractPoolResourcesFromLogs(
  logs: readonly RawLogLike[],
  excludeActors?: ReadonlySet<string>,
): Set<string> {
  const resources = new Set<string>();
  for (const log of logs) {
    const addr = log.address.toLowerCase();
    if (excludeActors?.has(addr)) continue;
    const topic0 = log.topics[0]?.toLowerCase() ?? "";
    if (
      topic0 === TRANSFER_TOPIC ||
      topic0 === APPROVAL_TOPIC ||
      (addr === WETH_ADDRESS && (topic0 === WETH_DEPOSIT_TOPIC || topic0 === WETH_WITHDRAWAL_TOPIC))
    ) {
      continue;
    }
    if (addr === WETH_ADDRESS || addr === NATIVE_ETH_SENTINEL) continue;
    const topic1 = log.topics[1]?.toLowerCase();
    if (SINGLETON_POOL_VAULTS.has(addr)) {
      if (topic1 && TOPIC32_RE.test(topic1)) {
        resources.add(`${addr}:${topic1}`);
      }
      continue;
    }
    if (addr === MORPHO_BLUE) {
      // Morpho Blue market operations use a non-address 32-byte market Id in topic[1];
      // ignore FlashLoan events whose topic[1] is a 20-byte caller address.
      if (topic1 && TOPIC32_RE.test(topic1) && !PADDED_ADDR_TOPIC_RE.test(topic1)) {
        resources.add(`${addr}:${topic1}`);
      }
      continue;
    }
    resources.add(addr);
  }
  return resources;
}

function receiptTouchesActivePools(
  logs: readonly RawLogLike[],
  activeNonSingletonPools: ReadonlySet<string>,
  activeScopedPoolIds: ReadonlySet<string>,
): boolean {
  for (const log of logs) {
    const addr = log.address.toLowerCase();
    const topic0 = log.topics[0]?.toLowerCase() ?? "";
    if (topic0 === TRANSFER_TOPIC && log.topics.length >= 3) {
      const from = topicAddress(log.topics[1]);
      const to = topicAddress(log.topics[2]);
      if ((from && activeNonSingletonPools.has(from)) || (to && activeNonSingletonPools.has(to))) {
        return true;
      }
      continue;
    }
    if (
      topic0 === APPROVAL_TOPIC ||
      (addr === WETH_ADDRESS && (topic0 === WETH_DEPOSIT_TOPIC || topic0 === WETH_WITHDRAWAL_TOPIC))
    ) {
      continue;
    }
    if (addr === WETH_ADDRESS || addr === NATIVE_ETH_SENTINEL) continue;
    if (SINGLETON_POOL_VAULTS.has(addr) || addr === MORPHO_BLUE) {
      const topic1 = log.topics[1]?.toLowerCase();
      if (topic1 && TOPIC32_RE.test(topic1) && activeScopedPoolIds.has(`${addr}:${topic1}`)) {
        return true;
      }
      continue;
    }
    if (activeNonSingletonPools.has(addr)) {
      return true;
    }
  }
  return false;
}

function serializeMatchingPoolLogs(
  logs: readonly any[],
  targetPools: ReadonlySet<string>,
  targetScopedPoolIds: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (const log of logs) {
    if (!log || typeof log.address !== "string") continue;
    const addr = log.address.toLowerCase();
    if (addr === NATIVE_ETH_SENTINEL) continue;
    const topics = Array.isArray(log.topics) ? log.topics.map((t: unknown) => String(t).toLowerCase()) : [];
    const topic0 = topics[0] ?? "";
    let matches = false;
    if (topic0 === TRANSFER_TOPIC && topics.length >= 3) {
      const from = topicAddress(topics[1]);
      const to = topicAddress(topics[2]);
      matches = Boolean((from && targetPools.has(from)) || (to && targetPools.has(to)));
    } else if (
      topic0 === APPROVAL_TOPIC ||
      (addr === WETH_ADDRESS && (topic0 === WETH_DEPOSIT_TOPIC || topic0 === WETH_WITHDRAWAL_TOPIC)) ||
      addr === WETH_ADDRESS
    ) {
      matches = false;
    } else if (SINGLETON_POOL_VAULTS.has(addr) || addr === MORPHO_BLUE) {
      const topic1 = topics[1];
      matches = Boolean(topic1 && TOPIC32_RE.test(topic1) && targetScopedPoolIds.has(`${addr}:${topic1}`));
    } else {
      matches = targetPools.has(addr);
    }
    if (!matches) continue;
    const data = String(log.data ?? "0x").toLowerCase();
    out.push(`${addr}|${topics.join(",")}|${data}`);
  }
  return out;
}

export interface BuildCausalPredecessorClosureInput {
  readonly transactions: readonly { readonly from?: string | null }[];
  readonly receipts: readonly MinimalReceiptLike[];
  readonly throughIdx: number;
  readonly targetPools: ReadonlySet<string>;
  readonly targetScopedPoolIds?: ReadonlySet<string>;
  readonly expandTransitivePools?: boolean;
}

/**
 * Select the minimal sorted predecessor tx indices `<= throughIdx` that either:
 *   1. Touch any target pool/scoped-poolId (protocol log or ERC20 Transfer endpoint), or
 *   2. Are earlier same-block transactions by a sender already included in the slice
 *      (guaranteeing complete sender-nonce continuity when replaying on Anvil from `B-1`).
 */
export function buildCausalPredecessorClosure(
  input: BuildCausalPredecessorClosureInput,
): number[] {
  const throughIdx = Math.min(
    input.throughIdx,
    input.transactions.length - 1,
    input.receipts.length - 1,
  );
  if (throughIdx < 0) return [];

  const activeNonSingletonPools = new Set<string>();
  for (const p of input.targetPools) {
    const low = p.toLowerCase();
    if (low && low !== MORPHO_BLUE && !SINGLETON_POOL_VAULTS.has(low)) {
      activeNonSingletonPools.add(low);
    }
  }
  const activeScopedPoolIds = new Set<string>(
    [...(input.targetScopedPoolIds ?? [])].map((s) => s.toLowerCase()).filter(Boolean),
  );
  if (activeNonSingletonPools.size === 0 && activeScopedPoolIds.size === 0) {
    return [];
  }

  const neededSenders = new Set<string>();
  const selectedReversed: number[] = [];

  for (let i = throughIdx; i >= 0; i--) {
    const r = input.receipts[i];
    const tx = input.transactions[i];
    const fromRaw = tx?.from ?? r?.from ?? "";
    const from = typeof fromRaw === "string" ? fromRaw.toLowerCase() : "";
    const statusOk = r?.status === undefined ? true : Number(BigInt(r.status)) === 1;
    const touches = Boolean(
      r && statusOk && receiptTouchesActivePools(r.logs ?? [], activeNonSingletonPools, activeScopedPoolIds),
    );
    const neededForNonce = from !== "" && neededSenders.has(from);
    if (!touches && !neededForNonce) continue;

    selectedReversed.push(i);
    if (from !== "") neededSenders.add(from);

    if (input.expandTransitivePools && touches && r) {
      for (const resKey of extractPoolResourcesFromLogs(r.logs ?? [])) {
        if (resKey.includes(":")) {
          activeScopedPoolIds.add(resKey);
        } else if (!SINGLETON_POOL_VAULTS.has(resKey) && resKey !== MORPHO_BLUE) {
          activeNonSingletonPools.add(resKey);
        }
      }
    }
  }

  selectedReversed.reverse();
  return selectedReversed;
}

/**
 * Reconstruct exact ETH+WETH gross profit (pre-bribe, pre-baseFee) and
 * per-ERC20 net deltas for the competitor actor pair (EOA + bot contract).
 */
export function computeEthWethGrossProfit(input: {
  readonly txFrom: string;
  readonly txTo: string | null | undefined;
  readonly blockMiner: string;
  readonly receiptLogs: readonly RawLogLike[];
  readonly parityFrames?: readonly ParityFrameLike[];
  readonly callTrace?: CallTraceFrame | null;
}): CompetitorProfitMetrics {
  const actors = actorSet(input.txFrom, input.txTo);
  const miner = input.blockMiner.toLowerCase();
  const erc20Deltas = new Map<string, bigint>();
  const erc20GrossIn = new Map<string, bigint>();
  let wethDelta = 0n;
  let wethGrossIn = 0n;
  let nativeDelta = 0n;
  let nativeGrossIn = 0n;
  let coinbaseInternalBribeWei = 0n;

  for (const log of input.receiptLogs) {
    if (log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC || log.topics.length < 3) continue;
    const token = log.address.toLowerCase();
    const from = topicAddress(log.topics[1]);
    const to = topicAddress(log.topics[2]);
    if (!from || !to) continue;
    const amount = parseHexBigInt(log.data);
    if (amount === 0n) continue;
    const fromIn = actors.has(from);
    const toIn = actors.has(to);
    if (fromIn === toIn) continue;
    const signed = toIn ? amount : -amount;
    if (token === WETH_ADDRESS) {
      wethDelta += signed;
      if (toIn) wethGrossIn += amount;
    } else {
      erc20Deltas.set(token, (erc20Deltas.get(token) ?? 0n) + signed);
      if (toIn) {
        erc20GrossIn.set(token, (erc20GrossIn.get(token) ?? 0n) + amount);
      }
    }
  }

  const recordNativeTransfer = (from: string, to: string, value: bigint): void => {
    if (value <= 0n) return;
    // WETH wrap/unwrap transfers conserve (ETH + WETH) across actors.
    if (from === WETH_ADDRESS || to === WETH_ADDRESS) return;
    const fromIn = actors.has(from);
    const toIn = actors.has(to);
    if (!fromIn && toIn) {
      nativeDelta += value;
      nativeGrossIn += value;
    } else if (fromIn && to === miner) {
      coinbaseInternalBribeWei += value;
    } else if (fromIn && !toIn) {
      nativeDelta -= value;
    }
  };

  if (input.parityFrames) {
    for (const f of input.parityFrames) {
      if (!f.ok || f.kind !== "call" || !f.target) continue;
      recordNativeTransfer(f.sender.toLowerCase(), f.target.toLowerCase(), parseHexBigInt(f.value));
    }
  } else {
    const walkTrace = (node: CallTraceFrame | null | undefined): void => {
      if (!node || node.error) return;
      if ((node.type ?? "CALL").toUpperCase() === "CALL") {
        recordNativeTransfer(
          node.from?.toLowerCase() ?? "",
          node.to?.toLowerCase() ?? "",
          parseHexBigInt(node.value),
        );
      }
      if (Array.isArray(node.calls)) {
        for (const child of node.calls) walkTrace(child);
      }
    };
    walkTrace(input.callTrace);
  }

  let hasPositiveNonWeth = false;
  for (const delta of erc20Deltas.values()) {
    if (delta > DUST_WEI) {
      hasPositiveNonWeth = true;
      break;
    }
  }

  return Object.freeze({
    ethWethGrossWei: wethDelta + nativeDelta,
    ethWethGrossIn: wethGrossIn + nativeGrossIn,
    coinbaseInternalBribeWei,
    erc20Deltas,
    erc20GrossIn,
    profitMode: hasPositiveNonWeth ? "TOKEN_RETAINED_OR_MIXED" : "ETH_WETH",
  });
}

/**
 * Filter non-atomic strategies (cross-block inventory market making such as
 * CoW/UniswapX fills, and multi-tx sandwiches in the same block) so they never
 * pollute atomic arbitrage gap denominators.
 */
export function classifyCompetitorNonAtomic(input: {
  readonly txFrom: string;
  readonly txTo: string | null | undefined;
  readonly txIndex: number;
  readonly receiptLogs: readonly RawLogLike[];
  readonly parityFrames?: readonly ParityFrameLike[];
  readonly callTrace?: CallTraceFrame | null;
  readonly blockMiner: string;
  readonly priorBlockReceipts: readonly MinimalReceiptLike[];
}): NonAtomicCheckResult {
  const profit = computeEthWethGrossProfit(input);
  for (const [token, delta] of profit.erc20Deltas) {
    const dustTol = relativeErc20DustToleranceWei(profit.erc20GrossIn.get(token) ?? 0n);
    if (delta < -dustTol) {
      return Object.freeze({
        excluded: true,
        reason: "EXCLUDED_INVENTORY_SPEND",
        detail: `net negative ERC20 inventory token=${token} delta=${delta.toString()}`,
      });
    }
  }
  const ethWethDustTol = relativeErc20DustToleranceWei(profit.ethWethGrossIn);
  if (profit.ethWethGrossWei < -ethWethDustTol) {
    return Object.freeze({
      excluded: true,
      reason: "EXCLUDED_INVENTORY_SPEND",
      detail: `net negative ETH+WETH flow wei=${profit.ethWethGrossWei.toString()}`,
    });
  }

  const actors = actorSet(input.txFrom, input.txTo);
  const compResources = extractPoolResourcesFromLogs(input.receiptLogs, actors);
  if (compResources.size > 0) {
    const compResourcesByPriorIdx = new Map<number, Set<string>>();
    const frontIndices: number[] = [];
    for (const r of input.priorBlockReceipts) {
      const idx = Number(r.transactionIndex);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= input.txIndex) continue;
      if (r.status !== undefined && Number(BigInt(r.status)) !== 1) continue;
      const rFrom = r.from?.toLowerCase() ?? "";
      const rTo = r.to?.toLowerCase() ?? "";
      const isSameCompetitor = actors.has(rFrom) || (rTo !== "" && actors.has(rTo));
      const res = extractPoolResourcesFromLogs(r.logs);
      const overlap = new Set<string>();
      for (const k of compResources) {
        if (res.has(k)) overlap.add(k);
      }
      if (overlap.size === 0) continue;
      compResourcesByPriorIdx.set(idx, overlap);
      if (isSameCompetitor) frontIndices.push(idx);
    }

    for (const iFront of frontIndices) {
      const frontOverlap = compResourcesByPriorIdx.get(iFront)!;
      for (const [iMid, midOverlap] of compResourcesByPriorIdx) {
        if (iMid <= iFront || iMid >= input.txIndex) continue;
        const midReceipt = input.priorBlockReceipts.find((r) => Number(r.transactionIndex) === iMid);
        if (!midReceipt) continue;
        const mFrom = midReceipt.from?.toLowerCase() ?? "";
        const mTo = midReceipt.to?.toLowerCase() ?? "";
        if (actors.has(mFrom) || (mTo !== "" && actors.has(mTo))) continue;
        for (const resKey of frontOverlap) {
          if (midOverlap.has(resKey)) {
            return Object.freeze({
              excluded: true,
              reason: "EXCLUDED_SANDWICH",
              detail: `frontIdx=${iFront} midIdx=${iMid} backIdx=${input.txIndex} resource=${resKey}`,
            });
          }
        }
      }
    }
  }

  return Object.freeze({ excluded: false });
}

/**
 * Fallback lightweight call-frame leg scraper for callers without a full parity extractor.
 */
export function extractCompetitorProtocolLegs(
  callTrace: CallTraceFrame | null | undefined,
  txFrom: string,
  txTo: string | null | undefined,
  blockMiner?: string,
): StaticRouteLegQuery[] {
  const actors = actorSet(txFrom, txTo);
  const skipTargets = new Set(actors);
  skipTargets.add(WETH_ADDRESS);
  if (blockMiner) skipTargets.add(blockMiner.toLowerCase());

  const legs: StaticRouteLegQuery[] = [];
  const seen = new Set<string>();

  const walk = (node: CallTraceFrame | null | undefined, insideProtocolCall: boolean): void => {
    if (!node || node.error) return;
    const callType = (node.type ?? "CALL").toUpperCase();
    const from = node.from?.toLowerCase() ?? "";
    const to = node.to?.toLowerCase() ?? "";
    const input = node.input?.toLowerCase() ?? "";
    let childInsideProtocol = insideProtocolCall;

    if (actors.has(to)) {
      // Flashloan / swap callback re-entered the bot actor contract.
      childInsideProtocol = false;
    } else if (callType === "CALL" && to && !skipTargets.has(to) && !isEvmPrecompileAddress(to)) {
      if (input.startsWith("0x") && input.length >= 10) {
        const selector = input.slice(0, 10);
        const isNestedLpBookkeeping =
          insideProtocolCall &&
          !actors.has(from) &&
          INTERNAL_LP_BOOKKEEPING_SELECTORS.has(selector);
        if (
          /^0x[0-9a-f]{8}$/.test(selector) &&
          !SKIPPED_UTILITY_SELECTORS.has(selector) &&
          !isNestedLpBookkeeping
        ) {
          const key = `${to}:${selector}`;
          if (!seen.has(key)) {
            seen.add(key);
            legs.push(Object.freeze({ pool: to, selector }));
          }
          childInsideProtocol = true;
        }
      }
    }
    if (Array.isArray(node.calls)) {
      for (const child of node.calls) walk(child, childInsideProtocol);
    }
  };
  walk(callTrace, false);
  return legs;
}

async function callJsonRpc(rpcUrl: string, method: string, params: unknown[]): Promise<any> {
  let lastErr: unknown;
  const prepared = prepareGzipJsonRpcFetchInit(
    rpcUrl,
    JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  );
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: prepared.headers,
        body: prepared.body,
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status === 429 || res.status >= 500) {
        throw new Error(`HTTP ${res.status} on ${method}`);
      }
      const parsed = (await res.json()) as { result?: unknown; error?: { code?: number; message?: string } };
      if (parsed.error) {
        const msg = parsed.error.message ?? JSON.stringify(parsed.error);
        if (parsed.error.code === 429 || /limit|rate|throughput/i.test(msg)) {
          throw new Error(`${method} throttled: ${msg}`);
        }
        throw new Error(`${method} error ${parsed.error.code ?? ""}: ${msg}`);
      }
      return parsed.result;
    } catch (err) {
      lastErr = err;
      if (attempt < 4) {
        await new Promise((r) => setTimeout(r, 300 * 2 ** (attempt - 1)));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function loadBlockAndReceipts(
  rpcUrl: string,
  blockNumber: number,
  cache: BlockRpcCache,
  rpcCall?: (method: string, params: unknown[]) => Promise<any>,
): Promise<BlockRpcCacheEntry> {
  const cached = cache.get(blockNumber);
  if (cached) return cached;
  const invoke = rpcCall ?? ((method: string, params: unknown[]) => callJsonRpc(rpcUrl, method, params));
  const tag = `0x${blockNumber.toString(16)}`;
  const [block, receipts] = await Promise.all([
    invoke("eth_getBlockByNumber", [tag, true]),
    invoke("eth_getBlockReceipts", [tag]),
  ]);
  assert(block && Array.isArray(block.transactions), `Missing block ${blockNumber}`);
  assert(Array.isArray(receipts), `Missing receipts for block ${blockNumber}`);
  const entry = Object.freeze({ block, receipts });
  cache.set(blockNumber, entry);
  return entry;
}

function findReceiptInBlockCache(cache: BlockRpcCache | undefined, txHashLower: string): any | null {
  if (!cache) return null;
  for (const entry of cache.values()) {
    const txs = Array.isArray(entry.block?.transactions) ? entry.block.transactions : [];
    for (let i = 0; i < entry.receipts.length; i++) {
      const r = entry.receipts[i];
      if (!r) continue;
      const rHash =
        typeof r.transactionHash === "string"
          ? r.transactionHash.toLowerCase()
          : typeof txs[i]?.hash === "string"
            ? String(txs[i].hash).toLowerCase()
            : "";
      if (rHash === txHashLower) {
        return r.blockNumber
          ? r
          : {
              ...r,
              blockNumber: entry.block?.number,
              transactionIndex: r.transactionIndex ?? `0x${i.toString(16)}`,
            };
      }
    }
  }
  return null;
}

const blockPrestateCacheByBlockCache = new WeakMap<BlockRpcCache, Map<number, Promise<readonly any[] | null>>>();
const blockParityTracesCacheByBlockCache = new WeakMap<
  BlockRpcCache,
  Map<number, Promise<ReadonlyMap<string, readonly any[]> | null>>
>();
const blockCallTracesCacheByBlockCache = new WeakMap<
  BlockRpcCache,
  Map<number, Promise<ReadonlyMap<string, CallTraceFrame> | null>>
>();

const KNOWN_BUILDER_BY_COINBASE_TRIAGE: Readonly<Record<string, string>> = Object.freeze({
  "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97": "titan",
  "0x95222290dd7278aa3ddd389cc1e1d165cc4bafe5": "beaverbuild",
  "0x1f9090aae28b8a3dceadf281b0f12828e676c326": "rsync",
  "0x690b9a9e9aa1c9db991c7721a92d351db4fac990": "flashbots",
  "0xdaea000000000000000000000000000000000000": "buildernet",
  "0x388c818ca8b9251b393131c08a736a67ccb19297": "lido-mev",
  "0xdafea492d9c6733ae3d56b7ed1adb60692c98bc5": "flashbots-legacy",
  "0x65d25e3f2696b73b850da63dce985132c30a3d6b": "quasar",
  "0x3bee5122e2a2fbe11287aafb0cb918e22abb5436": "ultrasound",
  "0x0af0a00000000000000000000000000000000000": "ethgas",
});

export function resolveBuilderLabelFromBlock(minerLower: string, extraDataHex?: string | null): string {
  if (minerLower && KNOWN_BUILDER_BY_COINBASE_TRIAGE[minerLower]) {
    return KNOWN_BUILDER_BY_COINBASE_TRIAGE[minerLower]!;
  }
  if (typeof extraDataHex === "string" && /^0x[0-9a-fA-F]{2,}$/.test(extraDataHex)) {
    try {
      const ascii = Buffer.from(extraDataHex.slice(2), "hex")
        .toString("utf8")
        .replace(/[^\x20-\x7e]/g, "")
        .trim();
      if (ascii.length >= 3) return ascii.slice(0, 32);
    } catch {
      // ignore malformed extraData
    }
  }
  return minerLower ? minerLower.slice(0, 10) : "unknown";
}

export async function loadBlockCallTracesMap(input: {
  readonly rpcUrl: string;
  readonly blockNumber: number;
  readonly blockCache: BlockRpcCache;
  readonly rpcCall?: (method: string, params: unknown[]) => Promise<any>;
  readonly blockTransactions?: readonly any[];
}): Promise<ReadonlyMap<string, CallTraceFrame> | null> {
  let perBlock = blockCallTracesCacheByBlockCache.get(input.blockCache);
  if (!perBlock) {
    perBlock = new Map();
    blockCallTracesCacheByBlockCache.set(input.blockCache, perBlock);
  }
  let pending = perBlock.get(input.blockNumber);
  if (!pending) {
    const tag = `0x${input.blockNumber.toString(16)}`;
    pending = (async () => {
      const raw = await tryOptionalTraceRpc(
        input.rpcUrl,
        input.rpcCall,
        "debug_traceBlockByNumber",
        [tag, { tracer: "callTracer", tracerConfig: { onlyTopCall: false } }],
        { maxAttempts: 3 },
      );
      if (!Array.isArray(raw)) {
        // Never pin a failed/null trace result in cache so callers can retry sequentially.
        perBlock.delete(input.blockNumber);
        return null;
      }
      const byTx = new Map<string, CallTraceFrame>();
      for (let i = 0; i < raw.length; i++) {
        const entry = raw[i];
        const result =
          entry && typeof entry === "object" && "result" in entry ? entry.result : (entry as CallTraceFrame);
        if (!result) continue;
        const h =
          typeof entry?.txHash === "string"
            ? entry.txHash.toLowerCase()
            : typeof input.blockTransactions?.[i]?.hash === "string"
              ? String(input.blockTransactions[i].hash).toLowerCase()
              : "";
        if (h) byTx.set(h, result);
      }
      return byTx;
    })();
    perBlock.set(input.blockNumber, pending);
  }
  return pending;
}

export interface OnChainDirectionalSwapLeg {
  readonly poolAddress: string;
  readonly selector?: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
}

export interface ScannedBlockTxEntry {
  readonly blockNumber: number;
  readonly txIndex: number;
  readonly txHash: string;
  readonly txObj: any;
  readonly from: string;
  readonly to: string | null;
  readonly statusOk: boolean;
  readonly gasUsed: bigint;
  readonly effectiveGasPrice: bigint;
  readonly priorityFeePaidWei: bigint;
  readonly coinbaseTransferWei: bigint;
  readonly totalBuilderPaymentWei: bigint;
  readonly logs: readonly RawLogLike[];
  readonly nonTokenPools: readonly string[];
  readonly directionalLegs?: readonly OnChainDirectionalSwapLeg[];
  readonly callTrace: CallTraceFrame | null;
  readonly callSelectorsByAddr: ReadonlyMap<string, readonly string[]>;
  readonly blockMiner: string;
  readonly blockBuilder: string;
  readonly baseFeePerGas: bigint;
}

export interface ScannedBlockData {
  readonly blockNumber: number;
  readonly block: any;
  readonly blockTimestampMs: number;
  readonly blockMiner: string;
  readonly blockBuilder: string;
  readonly baseFeePerGas: bigint;
  readonly txs: readonly ScannedBlockTxEntry[];
  readonly receipts: readonly MinimalReceiptLike[];
}

export interface ScanBlockWindowResult {
  readonly blocks: ReadonlyMap<number, ScannedBlockData>;
  readonly txByHash: ReadonlyMap<string, ScannedBlockTxEntry>;
  readonly rpcCallCounts: {
    readonly getBlockByNumber: number;
    readonly getBlockReceipts: number;
    readonly debugTraceBlockByNumber: number;
  };
  /** Block numbers whose `debug_traceBlockByNumber` callTracer still returned null after retries. */
  readonly traceFailedBlocks: readonly number[];
}

/**
 * Canonical single-pass block-window scanner owned by `competitor-triage.ts`.
 * Populates shared `blockCache` (`eth_getBlockByNumber` + `eth_getBlockReceipts`) and
 * `blockCallTracesCacheByBlockCache` (`debug_traceBlockByNumber` callTracer) so downstream
 * triage, Gap reconciliation, and Stage 3 replay reuse the exact same RPC responses with 0 waste.
 */
export async function scanBlockWindowTransactions(input: {
  readonly blockNumbers: readonly number[];
  readonly rpcUrl: string;
  readonly rpcCall?: (method: string, params: unknown[]) => Promise<any>;
  readonly blockCache: BlockRpcCache;
  readonly knownCatalogAddresses?: ReadonlySet<string>;
  readonly foldingPolicy?: FamilyCallFoldingPolicy;
  readonly concurrency?: number;
}): Promise<ScanBlockWindowResult> {
  const invoke = input.rpcCall ?? ((method: string, params: unknown[]) => callJsonRpc(input.rpcUrl, method, params));
  const knownCatalog = input.knownCatalogAddresses ?? new Set<string>();
  const rpcCallCounts = { getBlockByNumber: 0, getBlockReceipts: 0, debugTraceBlockByNumber: 0 };
  const blocks = new Map<number, ScannedBlockData>();
  const txByHash = new Map<string, ScannedBlockTxEntry>();
  const traceFailedSet = new Set<number>();

  // Bound parallel `debug_traceBlockByNumber` load (<= 4 in-flight) to prevent node timeouts.
  const maxTraceConcurrency = Math.max(1, Math.min(4, input.concurrency ?? 4));
  let activeTraceCalls = 0;
  const traceWaiters: Array<() => void> = [];
  const withTraceSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (activeTraceCalls >= maxTraceConcurrency) {
      await new Promise<void>((resolveWait) => traceWaiters.push(resolveWait));
    }
    activeTraceCalls++;
    try {
      return await fn();
    } finally {
      activeTraceCalls--;
      const next = traceWaiters.shift();
      if (next) next();
    }
  };

  const scanOne = async (blockNum: number): Promise<void> => {
    const tag = `0x${blockNum.toString(16)}`;
    let entry = input.blockCache.get(blockNum);
    if (!entry) {
      rpcCallCounts.getBlockByNumber++;
      rpcCallCounts.getBlockReceipts++;
      const [block, receipts] = await Promise.all([
        invoke("eth_getBlockByNumber", [tag, true]),
        invoke("eth_getBlockReceipts", [tag]),
      ]);
      if (!block || !Array.isArray(block.transactions) || !Array.isArray(receipts)) return;
      entry = Object.freeze({ block, receipts });
      input.blockCache.set(blockNum, entry);
    }
    const { block, receipts } = entry;
    if (!block || !Array.isArray(block.transactions) || !Array.isArray(receipts)) return;

    const alreadyHasTraces = blockCallTracesCacheByBlockCache.get(input.blockCache)?.has(blockNum) ?? false;
    if (!alreadyHasTraces) rpcCallCounts.debugTraceBlockByNumber++;
    const loadedTraces = await withTraceSlot(() =>
      loadBlockCallTracesMap({
        rpcUrl: input.rpcUrl,
        blockNumber: blockNum,
        blockCache: input.blockCache,
        rpcCall: input.rpcCall,
        blockTransactions: block.transactions,
      }),
    );
    if (loadedTraces === null && block.transactions.length > 0) {
      traceFailedSet.add(blockNum);
    } else {
      traceFailedSet.delete(blockNum);
    }
    const traceByHash = loadedTraces ?? new Map<string, CallTraceFrame>();

    const blockMiner = String(block.miner ?? "").toLowerCase();
    const blockTimestampMs = Number(parseHexBigInt(block.timestamp)) * 1000;
    const blockBuilder = resolveBuilderLabelFromBlock(blockMiner, block.extraData);
    const baseFeePerGas = parseHexBigInt(block.baseFeePerGas);

    const receiptByIdx = new Map<number, any>();
    for (let i = 0; i < receipts.length; i++) {
      const r = receipts[i];
      if (!r) continue;
      const idx = r.transactionIndex !== undefined ? Number(parseHexBigInt(r.transactionIndex)) : i;
      receiptByIdx.set(idx, r);
    }

    const txs: ScannedBlockTxEntry[] = [];
    const minimalReceipts: MinimalReceiptLike[] = [];

    for (let i = 0; i < block.transactions.length; i++) {
      const txObj = block.transactions[i];
      const txHash = String(txObj?.hash ?? "").toLowerCase();
      const r = receiptByIdx.get(i) ?? receipts[i];
      if (!r || !txHash) continue;
      const statusOk = r.status === undefined ? true : Number(parseHexBigInt(r.status)) === 1;
      const from = String(txObj?.from ?? r.from ?? "").toLowerCase();
      const rawTo = txObj?.to ?? r.to;
      const to = typeof rawTo === "string" && rawTo.length > 0 ? rawTo.toLowerCase() : null;
      const gasUsed = parseHexBigInt(r.gasUsed);
      const effectiveGasPrice = parseHexBigInt(r.effectiveGasPrice ?? block.baseFeePerGas);
      const priorityFeePaidWei =
        effectiveGasPrice > baseFeePerGas ? gasUsed * (effectiveGasPrice - baseFeePerGas) : 0n;
      const callTrace = traceByHash.get(txHash) ?? null;
      const coinbaseTransferWei = sumCallTraceCoinbaseTransfers(callTrace, blockMiner);
      const totalBuilderPaymentWei = priorityFeePaidWei + coinbaseTransferWei;
      const logs: RawLogLike[] = Array.isArray(r.logs) ? r.logs : [];
      const actors = new Set<string>([from]);
      if (to && !knownCatalog.has(to)) actors.add(to);
      const erc20TransferTokens = new Set<string>();
      const netAssetDeltaByAddr = new Map<string, Map<string, bigint>>();
      const addAssetDelta = (who: string, asset: string, delta: bigint): void => {
        if (delta === 0n) return;
        let m = netAssetDeltaByAddr.get(who);
        if (!m) {
          m = new Map<string, bigint>();
          netAssetDeltaByAddr.set(who, m);
        }
        m.set(asset, (m.get(asset) ?? 0n) + delta);
      };
      for (const lg of logs) {
        const t0 = lg.topics?.[0]?.toLowerCase() ?? "";
        const tokAddr = lg.address.toLowerCase();
        if (t0 === TRANSFER_TOPIC) {
          erc20TransferTokens.add(tokAddr);
          if (lg.topics && lg.topics.length === 3 && lg.topics[1] && lg.topics[2] && lg.data && lg.data.length >= 66) {
            const tf = `0x${lg.topics[1].slice(-40).toLowerCase()}`;
            const tt = `0x${lg.topics[2].slice(-40).toLowerCase()}`;
            const amt = parseHexBigInt(lg.data.slice(0, 66));
            addAssetDelta(tf, tokAddr, -amt);
            addAssetDelta(tt, tokAddr, amt);
          }
        } else if (t0 === APPROVAL_TOPIC) {
          erc20TransferTokens.add(tokAddr);
        }
      }
      const walkEthFlow = (node: CallTraceFrame | null | undefined): void => {
        if (!node || node.error) return;
        const tp = (node.type ?? "CALL").toUpperCase();
        if (tp === "STATICCALL") return;
        if (tp !== "DELEGATECALL" && node.from && node.to && node.value) {
          const val = parseHexBigInt(node.value);
          if (val > 0n) {
            const fLow = node.from.toLowerCase();
            const tLow = node.to.toLowerCase();
            if (fLow !== WETH_ADDRESS && tLow !== WETH_ADDRESS) {
              addAssetDelta(fLow, "eth", -val);
              addAssetDelta(tLow, "eth", val);
            }
          }
        }
        if (Array.isArray(node.calls)) {
          for (const ch of node.calls) walkEthFlow(ch);
        }
      };
      walkEthFlow(callTrace);
      const poolRes = extractPoolResourcesFromLogs(logs, actors);
      const callSelMapRaw = extractCallSelectorsByAddressFromTrace(callTrace);
      const callSelectorsByAddr = new Map<string, readonly string[]>();
      const logPoolAddrs = new Set<string>();
      const nonTokenPoolsSet = new Set<string>();
      for (const res of poolRes) {
        const addrOnly = res.includes(":") ? res.split(":")[0]! : res;
        if (!COMMON_TOKEN_NOISE_ADDRESSES.has(addrOnly) && !actors.has(addrOnly)) {
          logPoolAddrs.add(addrOnly);
          nonTokenPoolsSet.add(addrOnly);
        }
      }
      for (const [addr, selSet] of callSelMapRaw.entries()) {
        callSelectorsByAddr.set(addr, Object.freeze([...selSet].sort()));
        const isPureErc20Token =
          erc20TransferTokens.has(addr) && !knownCatalog.has(addr) && !logPoolAddrs.has(addr);
        const isKnownOrLogPoolOrWrapper =
          knownCatalog.has(addr) ||
          logPoolAddrs.has(addr) ||
          Boolean(input.foldingPolicy?.wrapperTargets.has(addr));
        let netNegAsset: string | null = null;
        let netPosAsset: string | null = null;
        const assetMap = netAssetDeltaByAddr.get(addr);
        if (assetMap) {
          for (const [asset, d] of assetMap) {
            if (d < -10n) netNegAsset = asset;
            else if (d > 10n) netPosAsset = asset;
          }
        }
        const netExchangedDistinctAssets =
          netNegAsset !== null && netPosAsset !== null && netNegAsset !== netPosAsset;
        if (
          !COMMON_TOKEN_NOISE_ADDRESSES.has(addr) &&
          !actors.has(addr) &&
          addr !== blockMiner &&
          !isPureErc20Token &&
          (isKnownOrLogPoolOrWrapper || netExchangedDistinctAssets)
        ) {
          nonTokenPoolsSet.add(addr);
        }
      }
      // Extract directional `(poolAddress, selector, tokenIn -> tokenOut)` legs from net ERC-20 + ETH
      // flows per pool (folding stateless router/entrypoint child-vault flows when a pool itself holds 0 net delta).
      const childHelpersByPool = new Map<string, Set<string>>();
      if (callTrace) {
        const collectSubtreeHelpers = (node: CallTraceFrame | null | undefined, activePools: readonly string[]): void => {
          if (!node || node.error) return;
          const tp = (node.type ?? "CALL").toUpperCase();
          if (tp === "STATICCALL") return;
          const toLow = typeof node.to === "string" && /^0x[0-9a-fA-F]{40}$/.test(node.to) ? node.to.toLowerCase() : null;
          let nextActive = activePools;
          if (toLow) {
            if (
              activePools.length > 0 &&
              !actors.has(toLow) &&
              !COMMON_TOKEN_NOISE_ADDRESSES.has(toLow) &&
              !knownCatalog.has(toLow) &&
              toLow !== blockMiner
            ) {
              const parentPool = activePools[activePools.length - 1]!;
              if (toLow !== parentPool) {
                let helpers = childHelpersByPool.get(parentPool);
                if (!helpers) {
                  helpers = new Set<string>();
                  childHelpersByPool.set(parentPool, helpers);
                }
                helpers.add(toLow);
              }
            }
            if (nonTokenPoolsSet.has(toLow)) {
              nextActive = activePools.includes(toLow) ? activePools : [...activePools, toLow];
            }
          }
          if (Array.isArray(node.calls)) {
            for (const ch of node.calls) collectSubtreeHelpers(ch, nextActive);
          }
        };
        collectSubtreeHelpers(callTrace, []);
      }
      const normalizeLegToken = (asset: string): string =>
        asset === "eth" || asset === ZERO_ADDRESS || asset === NATIVE_ETH_SENTINEL ? WETH_ADDRESS : asset;
      const directionalLegs: OnChainDirectionalSwapLeg[] = [];
      const seenLegKeys = new Set<string>();
      const absorbedHelperPools = new Set<string>();
      const orderedPoolsForLegs = [...nonTokenPoolsSet].sort((a, b) => {
        const aKnown = knownCatalog.has(a) ? 0 : 1;
        const bKnown = knownCatalog.has(b) ? 0 : 1;
        if (aKnown !== bKnown) return aKnown - bKnown;
        return a.localeCompare(b);
      });
      for (const pool of orderedPoolsForLegs) {
        if (absorbedHelperPools.has(pool)) continue;
        const effDeltas = new Map<string, bigint>();
        const direct = netAssetDeltaByAddr.get(pool);
        if (direct) {
          for (const [asset, d] of direct) {
            const norm = normalizeLegToken(asset);
            effDeltas.set(norm, (effDeltas.get(norm) ?? 0n) + d);
          }
        }
        let hasPos = false;
        let hasNeg = false;
        for (const d of effDeltas.values()) {
          if (d > 10n) hasPos = true;
          else if (d < -10n) hasNeg = true;
        }
        const usedHelpers: string[] = [];
        if (!hasPos || !hasNeg) {
          const helpers = childHelpersByPool.get(pool);
          if (helpers) {
            for (const h of helpers) {
              const hd = netAssetDeltaByAddr.get(h);
              if (!hd) continue;
              let touched = false;
              for (const [asset, d] of hd) {
                const norm = normalizeLegToken(asset);
                effDeltas.set(norm, (effDeltas.get(norm) ?? 0n) + d);
                touched = true;
              }
              if (touched) usedHelpers.push(h);
            }
          }
        }
        const tokensIn: string[] = [];
        const tokensOut: string[] = [];
        for (const [tok, d] of effDeltas.entries()) {
          if (d > 10n) tokensIn.push(tok);
          else if (d < -10n) tokensOut.push(tok);
        }
        if (tokensIn.length === 0 || tokensOut.length === 0) continue;
        for (const h of usedHelpers) absorbedHelperPools.add(h);
        const primarySel = callSelectorsByAddr.get(pool)?.[0];
        let emittedForPool = 0;
        for (const tIn of tokensIn) {
          for (const tOut of tokensOut) {
            if (tIn === tOut) continue;
            const k = `${pool}|${tIn}|${tOut}`;
            if (seenLegKeys.has(k)) continue;
            seenLegKeys.add(k);
            directionalLegs.push(
              Object.freeze({
                poolAddress: pool,
                ...(primarySel ? { selector: primarySel } : {}),
                tokenIn: tIn,
                tokenOut: tOut,
              }),
            );
            emittedForPool++;
            if (emittedForPool >= 16) break;
          }
          if (emittedForPool >= 16) break;
        }
      }
      const scannedTx: ScannedBlockTxEntry = Object.freeze({
        blockNumber: blockNum,
        txIndex: i,
        txHash,
        txObj,
        from,
        to,
        statusOk,
        gasUsed,
        effectiveGasPrice,
        priorityFeePaidWei,
        coinbaseTransferWei,
        totalBuilderPaymentWei,
        logs,
        nonTokenPools: Object.freeze([...nonTokenPoolsSet]),
        directionalLegs: Object.freeze(directionalLegs),
        callTrace,
        callSelectorsByAddr,
        blockMiner,
        blockBuilder,
        baseFeePerGas,
      });
      txs.push(scannedTx);
      txByHash.set(txHash, scannedTx);
      minimalReceipts.push({
        transactionHash: txHash,
        transactionIndex: i,
        from,
        to,
        status: statusOk ? "0x1" : "0x0",
        logs,
      });
    }

    blocks.set(
      blockNum,
      Object.freeze({
        blockNumber: blockNum,
        block,
        blockTimestampMs,
        blockMiner,
        blockBuilder,
        baseFeePerGas,
        txs: Object.freeze(txs),
        receipts: Object.freeze(minimalReceipts),
      }),
    );
  };

  const concurrency = Math.max(1, Math.min(input.concurrency ?? 8, Math.max(1, input.blockNumbers.length)));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < input.blockNumbers.length) {
        const bn = input.blockNumbers[cursor++]!;
        await scanOne(bn);
      }
    }),
  );

  // Sequential single-block fallback retry for any block whose parallel `debug_traceBlockByNumber` returned null.
  if (traceFailedSet.size > 0) {
    const retryBlocks = [...traceFailedSet].sort((a, b) => a - b);
    for (const bn of retryBlocks) {
      await scanOne(bn);
    }
  }

  return Object.freeze({
    blocks,
    txByHash,
    rpcCallCounts: Object.freeze(rpcCallCounts),
    traceFailedBlocks: Object.freeze([...traceFailedSet].sort((a, b) => a - b)),
  });
}

export interface CanonicalBlockTopStrategyResult {
  readonly strategyKind: CompetitorStrategyKind;
  readonly ethWethGrossWei: bigint;
  readonly topEthWethGrossWei: bigint | null;
  readonly profitMode: "ETH_WETH" | "TOKEN_RETAINED_OR_MIXED";
  readonly causalMethod: CompetitorTriageRecord["causalMethod"];
  readonly victimTxHash: string | null;
  readonly victimTxIndex: number | null;
}

/**
 * Canonical block-top `BLOCKSCAN` vs `BACKRUN` classifier (Replay-Gross-10% rule) shared
 * across ALL offline analysis paths. Executes `eth_simulateV1` with `[]` prefix at `parentBlock`
 * (using the exact `txIndex === 0 && status === 1` fast path from `triageCompetitorTx`) and
 * NEVER mutates `strategyKind` based on external State-Stream logs.
 */
export async function classifyBlockTopStrategyForTx(input: {
  readonly block: any;
  readonly receipts: readonly MinimalReceiptLike[];
  readonly tx: ScannedBlockTxEntry;
  readonly isStrictAtomic: boolean;
  readonly isOurs?: boolean;
  readonly rpcUrl?: string;
  readonly rpcCall?: (method: string, params: unknown[]) => Promise<any>;
  readonly lookbackWindow?: number;
}): Promise<CanonicalBlockTopStrategyResult> {
  const { block, receipts, tx } = input;
  const profit = computeEthWethGrossProfit({
    txFrom: tx.from,
    txTo: tx.to,
    blockMiner: tx.blockMiner,
    receiptLogs: tx.logs,
    callTrace: tx.callTrace,
  });

  if (!input.isOurs && !input.isStrictAtomic) {
    return Object.freeze({
      strategyKind: "EXCLUDED",
      ethWethGrossWei: profit.ethWethGrossWei,
      topEthWethGrossWei: null,
      profitMode: profit.profitMode,
      causalMethod: "excluded",
      victimTxHash: null,
      victimTxIndex: null,
    });
  }

  const actors = actorSet(tx.from, tx.to);
  const compResources = extractPoolResourcesFromLogs(tx.logs, actors);

  const parseSimCallStatus = (raw: unknown): 0 | 1 | null => {
    if (typeof raw === "number") return raw === 1 ? 1 : raw === 0 ? 0 : null;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed || trimmed === "0x" || trimmed === "0X") return null;
      try {
        const n = BigInt(trimmed);
        return n === 1n ? 1 : n === 0n ? 0 : null;
      } catch {
        return null;
      }
    }
    return null;
  };

  type FastSimOutcome =
    | {
        readonly kind: "ok";
        readonly grossWei: bigint;
        readonly profitMode: "ETH_WETH" | "TOKEN_RETAINED_OR_MIXED";
        readonly touchedPools: boolean;
      }
    | { readonly kind: "reverted" }
    | { readonly kind: "invalid" };

  let topSim: FastSimOutcome;
  if (tx.txIndex === 0 && tx.statusOk) {
    topSim = {
      kind: "ok",
      grossWei: profit.ethWethGrossWei,
      profitMode: profit.profitMode,
      touchedPools: true,
    };
  } else if (tx.blockNumber <= 1 || !tx.txObj) {
    topSim = { kind: "invalid" };
  } else {
    const parentTag = `0x${(tx.blockNumber - 1).toString(16)}`;
    const blockOverrides = {
      number: block.number,
      ...(block.timestamp !== undefined ? { time: block.timestamp } : {}),
      ...(block.baseFeePerGas !== undefined ? { baseFeePerGas: block.baseFeePerGas } : {}),
      ...(block.mixHash !== undefined ? { prevRandao: block.mixHash } : {}),
      ...(block.miner !== undefined ? { feeRecipient: block.miner } : {}),
    };
    const simRes = await tryOptionalTraceRpc(
      input.rpcUrl ?? "http://127.0.0.1:8545",
      input.rpcCall,
      "eth_simulateV1",
      [
        {
          blockStateCalls: [{ blockOverrides, calls: [toSimCallObject(tx.txObj)] }],
          validation: false,
          traceTransfers: true,
        },
        parentTag,
      ],
    );
    const lastCall = Array.isArray(simRes) && Array.isArray(simRes[0]?.calls) ? simRes[0].calls[0] : null;
    const lastStatus = parseSimCallStatus(lastCall?.status);
    if (!lastCall || lastStatus === null) {
      topSim = { kind: "invalid" };
    } else if (lastStatus === 0) {
      topSim = { kind: "reverted" };
    } else {
      const rawLogs: readonly any[] = Array.isArray(lastCall.logs) ? lastCall.logs : [];
      const erc20AndPoolLogs: RawLogLike[] = [];
      const simParityFrames: ParityFrameLike[] = [];
      for (const log of rawLogs) {
        if (!log || typeof log.address !== "string") continue;
        const addr = log.address.toLowerCase();
        const topics = Array.isArray(log.topics) ? log.topics.map((t: unknown) => String(t)) : [];
        const data = typeof log.data === "string" ? log.data : "0x";
        if (addr === NATIVE_ETH_SENTINEL) {
          if (topics[0]?.toLowerCase() === TRANSFER_TOPIC && topics.length >= 3) {
            const sender = topicAddress(topics[1]);
            const target = topicAddress(topics[2]);
            if (sender && target) {
              simParityFrames.push({ ok: true, kind: "call", sender, target, value: data });
            }
          }
        } else {
          erc20AndPoolLogs.push({ address: log.address, topics, data });
        }
      }
      const simProfit = computeEthWethGrossProfit({
        txFrom: tx.from,
        txTo: tx.to,
        blockMiner: tx.blockMiner,
        receiptLogs: erc20AndPoolLogs,
        parityFrames: simParityFrames,
      });
      const touchedPools =
        compResources.size === 0 || extractPoolResourcesFromLogs(erc20AndPoolLogs, actors).size > 0;
      topSim = {
        kind: "ok",
        grossWei: simProfit.ethWethGrossWei,
        profitMode: simProfit.profitMode,
        touchedPools,
      };
    }
  }

  const resolvedStrategyKind = resolveBlockTopStrategyKind({
    profitMode: profit.profitMode,
    actualGrossWei: profit.ethWethGrossWei,
    topSim,
  });

  if (resolvedStrategyKind === "UNKNOWN") {
    return Object.freeze({
      strategyKind: "UNKNOWN",
      ethWethGrossWei: profit.ethWethGrossWei,
      topEthWethGrossWei: null,
      profitMode: profit.profitMode,
      causalMethod: "unresolved",
      victimTxHash: null,
      victimTxIndex: null,
    });
  }

  const topEthWethGrossWei: bigint | null =
    topSim.kind === "ok" && (profit.profitMode === "ETH_WETH" || topSim.profitMode === "ETH_WETH")
      ? topSim.grossWei
      : null;

  if (resolvedStrategyKind === "BLOCKSCAN") {
    return Object.freeze({
      strategyKind: "BLOCKSCAN",
      ethWethGrossWei: profit.ethWethGrossWei,
      topEthWethGrossWei,
      profitMode: profit.profitMode,
      causalMethod: "top-of-block",
      victimTxHash: null,
      victimTxIndex: null,
    });
  }

  // Canonical BACKRUN: identify nearest causally-related predecessor tx via resource closure.
  const targetPools = new Set<string>();
  const targetScopedPoolIds = new Set<string>();
  for (const resKey of compResources) {
    if (resKey.includes(":")) targetScopedPoolIds.add(resKey);
    else if (!SINGLETON_POOL_VAULTS.has(resKey) && resKey !== MORPHO_BLUE) targetPools.add(resKey);
  }
  for (const p of tx.nonTokenPools) {
    if (!SINGLETON_POOL_VAULTS.has(p) && p !== MORPHO_BLUE) targetPools.add(p);
  }

  let victimTxIndex: number | null = null;
  let victimTxHash: string | null = null;
  if (tx.txIndex > 0 && (targetPools.size > 0 || targetScopedPoolIds.size > 0)) {
    const closure = buildCausalPredecessorClosure({
      transactions: Array.isArray(block.transactions) ? block.transactions : [],
      receipts,
      throughIdx: tx.txIndex - 1,
      targetPools,
      targetScopedPoolIds,
      expandTransitivePools: false,
    });
    const minIdx = input.lookbackWindow !== undefined ? Math.max(0, tx.txIndex - input.lookbackWindow) : 0;
    for (let k = closure.length - 1; k >= 0; k--) {
      const idx = closure[k]!;
      if (idx < minIdx) break;
      const r = receipts[idx];
      const rFrom = String(r?.from ?? "").toLowerCase();
      const rTo = String(r?.to ?? "").toLowerCase();
      if (actors.has(rFrom) || (rTo !== "" && actors.has(rTo))) continue;
      victimTxIndex = idx;
      const h = String(r?.transactionHash ?? block.transactions?.[idx]?.hash ?? "").toLowerCase();
      victimTxHash = h && h !== tx.txHash ? h : null;
      break;
    }
  }

  return Object.freeze({
    strategyKind: "BACKRUN",
    ethWethGrossWei: profit.ethWethGrossWei,
    topEthWethGrossWei,
    profitMode: profit.profitMode,
    causalMethod: victimTxHash ? "resource-overlap-critical" : "unresolved",
    victimTxHash,
    victimTxIndex,
  });
}

async function loadBlockParityTracesMap(input: {
  readonly rpcUrl: string;
  readonly blockNumber: number;
  readonly blockCache: BlockRpcCache;
  readonly rpcCall?: (method: string, params: unknown[]) => Promise<any>;
}): Promise<ReadonlyMap<string, readonly any[]> | null> {
  let perBlock = blockParityTracesCacheByBlockCache.get(input.blockCache);
  if (!perBlock) {
    perBlock = new Map();
    blockParityTracesCacheByBlockCache.set(input.blockCache, perBlock);
  }
  let pending = perBlock.get(input.blockNumber);
  if (!pending) {
    const tag = `0x${input.blockNumber.toString(16)}`;
    pending = (async () => {
      const raw = await tryOptionalTraceRpc(input.rpcUrl, input.rpcCall, "trace_block", [tag]);
      if (!Array.isArray(raw)) return null;
      const byTx = new Map<string, any[]>();
      for (const item of raw) {
        const h = typeof item?.transactionHash === "string" ? item.transactionHash.toLowerCase() : "";
        if (!h) continue;
        let list = byTx.get(h);
        if (!list) {
          list = [];
          byTx.set(h, list);
        }
        list.push(item);
      }
      return byTx;
    })();
    perBlock.set(input.blockNumber, pending);
  }
  return pending;
}

async function tryOptionalTraceRpc(
  rpcUrl: string,
  rpcCall: ((method: string, params: unknown[]) => Promise<any>) | undefined,
  method: string,
  params: unknown[],
  opts?: { readonly maxAttempts?: number },
): Promise<any | null> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 2);
  const isNonRetryableError = (err: unknown): boolean => {
    const msg = err instanceof Error ? err.message : String(err ?? "");
    return /method not found|not supported|does not exist|unsupported|-32601/i.test(msg);
  };
  if (rpcCall) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await rpcCall(method, params);
        if (res !== null && res !== undefined) return res;
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 50 * attempt));
        }
      } catch (err) {
        if (isNonRetryableError(err) || attempt >= maxAttempts) {
          return null;
        }
        await new Promise((r) => setTimeout(r, 50 * attempt));
      }
    }
    return null;
  }
  const prepared = prepareGzipJsonRpcFetchInit(
    rpcUrl,
    JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  );
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: prepared.headers,
        body: prepared.body,
        signal: AbortSignal.timeout(45_000),
      });
      if (res.status === 429 || res.status >= 500) {
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 250 * 2 ** (attempt - 1)));
          continue;
        }
        return null;
      }
      const parsed = (await res.json()) as { result?: unknown; error?: { code?: number; message?: string } };
      if (parsed.error) {
        const msg = parsed.error.message ?? "";
        const retryableRpcErr =
          parsed.error.code === 429 ||
          /limit|rate|throughput|timeout|busy|too many|eof|reset|temporar/i.test(msg);
        if (retryableRpcErr && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 250 * 2 ** (attempt - 1)));
          continue;
        }
        return null;
      }
      return parsed.result ?? null;
    } catch {
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 250 * 2 ** (attempt - 1)));
      }
    }
  }
  return null;
}

function normalizePaddedSlotHex(slot: string): string | null {
  if (typeof slot !== "string") return null;
  const clean = slot.startsWith("0x") || slot.startsWith("0X") ? slot.slice(2) : slot;
  if (clean.length === 0 || clean.length > 64 || !/^[0-9a-fA-F]+$/.test(clean)) return null;
  return `0x${clean.toLowerCase().padStart(64, "0")}`;
}

async function resolvePrestateCausalSlice(input: {
  readonly rpcUrl: string;
  readonly rpcCall?: (method: string, params: unknown[]) => Promise<any>;
  readonly blockCache: BlockRpcCache;
  readonly blockNumber: number;
  readonly block: any;
  readonly receipts: readonly any[];
  readonly txIndex: number;
  readonly txHashLower: string;
  readonly blockMiner: string;
  readonly actors: ReadonlySet<string>;
}): Promise<number[] | null> {
  const tag = `0x${input.blockNumber.toString(16)}`;
  let perBlockMap = blockPrestateCacheByBlockCache.get(input.blockCache);
  if (!perBlockMap) {
    perBlockMap = new Map();
    blockPrestateCacheByBlockCache.set(input.blockCache, perBlockMap);
  }
  let blockTracePromise = perBlockMap.get(input.blockNumber);
  if (!blockTracePromise) {
    blockTracePromise = (async () => {
      // `diffMode: false` in a single block RPC yields BOTH complete pure-SLOAD read sets
      // for every tx in the block AND exact net storage/code/balance writes via pre-value transitions!
      const preTrace = await tryOptionalTraceRpc(input.rpcUrl, input.rpcCall, "debug_traceBlockByNumber", [
        tag,
        { tracer: "prestateTracer", tracerConfig: { diffMode: false } },
      ]);
      if (Array.isArray(preTrace) && preTrace.length > 0) return preTrace;
      const defaultPreTrace = await tryOptionalTraceRpc(input.rpcUrl, input.rpcCall, "debug_traceBlockByNumber", [
        tag,
        { tracer: "prestateTracer" },
      ]);
      if (Array.isArray(defaultPreTrace) && defaultPreTrace.length > 0) return defaultPreTrace;
      const parityReplay = await tryOptionalTraceRpc(input.rpcUrl, input.rpcCall, "trace_replayBlockTransactions", [
        tag,
        ["stateDiff"],
      ]);
      return Array.isArray(parityReplay) && parityReplay.length > 0 ? parityReplay : null;
    })();
    perBlockMap.set(input.blockNumber, blockTracePromise);
  }

  const blockTraces = await blockTracePromise;
  if (!blockTraces || blockTraces.length <= input.txIndex) return null;

  const isIgnoredAddr = (addrLower: string): boolean =>
    !addrLower ||
    addrLower === ZERO_ADDRESS ||
    addrLower === input.blockMiner ||
    isEvmPrecompileAddress(addrLower);

  const collectAccountReadKeys = (acctMap: Record<string, any> | null | undefined, out: Set<string>) => {
    if (!acctMap || typeof acctMap !== "object") return;
    for (const [rawAddr, acct] of Object.entries(acctMap)) {
      const addr = rawAddr.toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(addr) || isIgnoredAddr(addr)) continue;
      if (acct && typeof acct === "object") {
        if (acct.storage && typeof acct.storage === "object") {
          for (const rawSlot of Object.keys(acct.storage as Record<string, unknown>)) {
            const slot = normalizePaddedSlotHex(rawSlot);
            if (slot) out.add(`${addr}|s|${slot}`);
          }
        }
        if (acct.code !== undefined) out.add(`${addr}|code`);
        if (acct.balance !== undefined && !input.actors.has(addr)) out.add(`${addr}|bal`);
      }
    }
  };

  const unwrapTraceItem = (item: any): any => (item && typeof item === "object" && "result" in item ? item.result : item);
  const compEntry = unwrapTraceItem(blockTraces[input.txIndex]);

  const wantedKeys = new Set<string>();
  if (compEntry && typeof compEntry === "object") {
    if ("pre" in compEntry || "post" in compEntry) {
      collectAccountReadKeys(compEntry.pre as Record<string, any>, wantedKeys);
      collectAccountReadKeys(compEntry.post as Record<string, any>, wantedKeys);
    } else if (!("stateDiff" in compEntry)) {
      collectAccountReadKeys(compEntry as Record<string, any>, wantedKeys);
    }
  }
  if (wantedKeys.size === 0) return null;

  // Build per-tx write sets and pre-read sets for 0 .. txIndex - 1
  const writeSets: Array<Set<string>> = Array.from({ length: input.txIndex }, () => new Set<string>());
  const readSets: Array<Set<string>> = Array.from({ length: input.txIndex }, () => new Set<string>());

  // Track next subsequent pre-value across the block so pure shared SLOAD reads (e.g. proxy impl slot) are NOT treated as writes!
  const nextPreVal = new Map<string, string>();
  const seedNextPreVals = (acctMap: Record<string, any> | null | undefined) => {
    if (!acctMap || typeof acctMap !== "object") return;
    for (const [rawAddr, acct] of Object.entries(acctMap)) {
      const addr = rawAddr.toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(addr) || isIgnoredAddr(addr) || !acct || typeof acct !== "object") continue;
      if (acct.storage && typeof acct.storage === "object") {
        for (const [rawSlot, rawVal] of Object.entries(acct.storage as Record<string, unknown>)) {
          const slot = normalizePaddedSlotHex(rawSlot);
          const val = typeof rawVal === "string" ? normalizePaddedSlotHex(rawVal) ?? rawVal.toLowerCase() : "";
          if (slot) nextPreVal.set(`${addr}|s|${slot}`, val);
        }
      }
      if (typeof acct.code === "string") {
        nextPreVal.set(`${addr}|code`, acct.code.toLowerCase());
      }
      if (typeof acct.balance === "string") {
        nextPreVal.set(`${addr}|bal`, BigInt(acct.balance).toString());
      }
    }
  };
  if (compEntry && typeof compEntry === "object" && !("pre" in compEntry) && !("stateDiff" in compEntry)) {
    seedNextPreVals(compEntry as Record<string, any>);
  }

  for (let j = input.txIndex - 1; j >= 0; j--) {
    const r = input.receipts[j];
    if (!r || Number(BigInt(r.status ?? "0x0")) !== 1) continue;
    const txSender = String(input.block.transactions[j]?.from ?? r.from ?? "").toLowerCase();
    const rawItem = unwrapTraceItem(blockTraces[j]);
    if (!rawItem || typeof rawItem !== "object") continue;

    if ("post" in rawItem || "pre" in rawItem) {
      // Geth/Reth prestateTracer diffMode: true ({ pre, post })
      const preMap = (rawItem.pre ?? {}) as Record<string, any>;
      const postMap = (rawItem.post ?? {}) as Record<string, any>;
      collectAccountReadKeys(preMap, readSets[j]!);
      for (const [rawAddr, postAcct] of Object.entries(postMap)) {
        const addr = rawAddr.toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(addr) || isIgnoredAddr(addr) || !postAcct || typeof postAcct !== "object") continue;
        const preAcct = preMap[rawAddr] ?? preMap[addr];
        if (postAcct.storage && typeof postAcct.storage === "object") {
          for (const [rawSlot, postVal] of Object.entries(postAcct.storage as Record<string, unknown>)) {
            const slot = normalizePaddedSlotHex(rawSlot);
            if (!slot) continue;
            const preVal = preAcct?.storage?.[rawSlot] ?? preAcct?.storage?.[slot];
            if (preVal === undefined || String(preVal).toLowerCase() !== String(postVal).toLowerCase()) {
              writeSets[j]!.add(`${addr}|s|${slot}`);
            }
          }
        }
        if (postAcct.code !== undefined && postAcct.code !== preAcct?.code) {
          writeSets[j]!.add(`${addr}|code`);
        }
        if (addr !== txSender && postAcct.balance !== undefined && postAcct.balance !== preAcct?.balance) {
          writeSets[j]!.add(`${addr}|bal`);
        }
      }
    } else if ("stateDiff" in rawItem && rawItem.stateDiff && typeof rawItem.stateDiff === "object") {
      // Parity trace_replayBlockTransactions stateDiff
      for (const [rawAddr, diffAcct] of Object.entries(rawItem.stateDiff as Record<string, any>)) {
        const addr = rawAddr.toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(addr) || isIgnoredAddr(addr) || !diffAcct || typeof diffAcct !== "object") continue;
        if (diffAcct.storage && typeof diffAcct.storage === "object") {
          for (const [rawSlot, slotDiff] of Object.entries(diffAcct.storage as Record<string, any>)) {
            const slot = normalizePaddedSlotHex(rawSlot);
            if (slot && slotDiff && slotDiff !== "=") writeSets[j]!.add(`${addr}|s|${slot}`);
          }
        }
        if (diffAcct.code && diffAcct.code !== "=") writeSets[j]!.add(`${addr}|code`);
        if (addr !== txSender && diffAcct.balance && diffAcct.balance !== "=") writeSets[j]!.add(`${addr}|bal`);
      }
    } else {
      // prestateTracer diffMode: false — exact read set + net-write detection via next subsequent pre-value!
      for (const [rawAddr, acct] of Object.entries(rawItem as Record<string, any>)) {
        const addr = rawAddr.toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(addr) || isIgnoredAddr(addr) || !acct || typeof acct !== "object") continue;
        if (acct.storage && typeof acct.storage === "object") {
          for (const [rawSlot, rawVal] of Object.entries(acct.storage as Record<string, unknown>)) {
            const slot = normalizePaddedSlotHex(rawSlot);
            if (!slot) continue;
            const key = `${addr}|s|${slot}`;
            readSets[j]!.add(key);
            const curPreVal = typeof rawVal === "string" ? normalizePaddedSlotHex(rawVal) ?? rawVal.toLowerCase() : "";
            const laterPreVal = nextPreVal.get(key);
            if (laterPreVal !== undefined && laterPreVal !== curPreVal) {
              writeSets[j]!.add(key);
            }
            nextPreVal.set(key, curPreVal);
          }
        }
        if (typeof acct.code === "string") {
          const codeKey = `${addr}|code`;
          readSets[j]!.add(codeKey);
          const curCode = acct.code.toLowerCase();
          const laterCode = nextPreVal.get(codeKey);
          if (laterCode !== undefined && laterCode !== curCode) {
            writeSets[j]!.add(codeKey);
          }
          nextPreVal.set(codeKey, curCode);
        }
        if (typeof acct.balance === "string") {
          const balKey = `${addr}|bal`;
          if (!input.actors.has(addr)) readSets[j]!.add(balKey);
          const curBal = BigInt(acct.balance).toString();
          const laterBal = nextPreVal.get(balKey);
          if (addr !== txSender && laterBal !== undefined && laterBal !== curBal) {
            writeSets[j]!.add(balKey);
          }
          nextPreVal.set(balKey, curBal);
        }
      }
    }
  }

  const selected = new Set<number>();
  const wantedSenders = new Set<string>();
  for (let j = input.txIndex - 1; j >= 0; j--) {
    const r = input.receipts[j];
    if (!r || Number(BigInt(r.status ?? "0x0")) !== 1) continue;
    const txSender = String(input.block.transactions[j]?.from ?? r.from ?? "").toLowerCase();
    let hit = wantedSenders.has(txSender);
    if (!hit) {
      for (const wKey of writeSets[j]!) {
        if (wantedKeys.has(wKey)) {
          hit = true;
          break;
        }
      }
    }
    if (hit) {
      selected.add(j);
      if (txSender) wantedSenders.add(txSender);
      for (const rKey of readSets[j]!) wantedKeys.add(rKey);
    }
  }

  if (selected.size === 0) return null;
  return [...selected].sort((a, b) => a - b);
}

export async function fetchOptionalTxReceipt(
  rpcUrl: string,
  txHash: string,
  blockCache?: BlockRpcCache,
): Promise<any | null> {
  assert(/^0x[0-9a-fA-F]{64}$/.test(txHash), `Invalid tx hash: ${txHash}`);
  const lower = txHash.toLowerCase();
  const cached = findReceiptInBlockCache(blockCache, lower);
  if (cached) return cached;
  const receipt = await callJsonRpc(rpcUrl, "eth_getTransactionReceipt", [lower]);
  return receipt && receipt.blockNumber ? receipt : null;
}

/**
 * Resolve target tx hashes for either single `--tx` or batch `--address --limit`.
 */
export async function fetchCompetitorTxHashes(input: {
  readonly rpcUrl: string;
  readonly txHash?: string;
  readonly address?: string;
  readonly limit?: number;
  readonly minBlock?: number;
  readonly maxBlock?: number;
  readonly blockCache?: BlockRpcCache;
}): Promise<string[]> {
  if (input.txHash) {
    assert(/^0x[0-9a-fA-F]{64}$/.test(input.txHash), `Invalid tx hash: ${input.txHash}`);
    return [input.txHash.toLowerCase()];
  }
  assert(input.address && /^0x[0-9a-fA-F]{40}$/.test(input.address), "Specify --tx or --address");
  const limit = input.limit ?? 100;
  assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000, "--limit must be in [1, 1000]");
  const addrLower = input.address.toLowerCase();
  const blockCache = input.blockCache ?? new Map<number, BlockRpcCacheEntry>();
  const fromBlockHex =
    input.minBlock !== undefined ? `0x${Math.max(0, input.minBlock).toString(16)}` : "0x0";
  let toBlockHex = "latest";
  if (input.maxBlock !== undefined) {
    const latestHex = await callJsonRpc(input.rpcUrl, "eth_blockNumber", []);
    const latestBlock = typeof latestHex === "string" ? Number(BigInt(latestHex)) : null;
    if (latestBlock === null || input.maxBlock < latestBlock) {
      toBlockHex = `0x${Math.max(0, input.maxBlock).toString(16)}`;
    }
  }

  const collectForSide = async (sideKey: "fromAddress" | "toAddress", maxScan: number): Promise<Map<string, number>> => {
    const hashes = new Map<string, number>();
    let pageKey: string | undefined;
    while (hashes.size < maxScan) {
      const paramsObj: Record<string, unknown> = {
        fromBlock: fromBlockHex,
        toBlock: toBlockHex,
        [sideKey]: addrLower,
        category: ["external"],
        excludeZeroValue: false,
        order: "desc",
        withMetadata: false,
        maxCount: "0x3e8",
        ...(pageKey ? { pageKey } : {}),
      };
      const res = await callJsonRpc(input.rpcUrl, "alchemy_getAssetTransfers", [paramsObj]);
      const list = Array.isArray(res?.transfers) ? res.transfers : [];
      for (const item of list) {
        if (typeof item?.hash !== "string" || typeof item?.blockNum !== "string") continue;
        const h = item.hash.toLowerCase();
        const b = Number(BigInt(item.blockNum));
        if (input.minBlock !== undefined && b < input.minBlock) continue;
        if (input.maxBlock !== undefined && b > input.maxBlock) continue;
        if (!hashes.has(h) || hashes.get(h)! < b) hashes.set(h, b);
      }
      if (!res?.pageKey || list.length === 0) break;
      pageKey = String(res.pageKey);
    }
    return hashes;
  };

  const scanCap = Math.max(limit * 4, 250);
  const [fromMap, toMap] = await Promise.all([
    collectForSide("fromAddress", scanCap),
    collectForSide("toAddress", scanCap),
  ]);
  const combined = new Map<string, number>(fromMap);
  for (const [h, b] of toMap) {
    if (!combined.has(h) || combined.get(h)! < b) combined.set(h, b);
  }

  const orderedByBlock = [...combined.entries()].sort((a, b) => b[1] - a[1]);
  const selected: Array<{ hash: string; blockNumber: number; txIndex: number }> = [];
  const blockGroups: number[] = [];
  const hashesByBlock = new Map<number, Set<string>>();
  for (const [h, b] of orderedByBlock) {
    if (!hashesByBlock.has(b)) {
      hashesByBlock.set(b, new Set());
      blockGroups.push(b);
    }
    hashesByBlock.get(b)!.add(h);
  }

  for (const blockNum of blockGroups) {
    if (selected.length >= limit) break;
    const { receipts } = await loadBlockAndReceipts(input.rpcUrl, blockNum, blockCache);
    const wanted = hashesByBlock.get(blockNum)!;
    const blockHits: Array<{ hash: string; blockNumber: number; txIndex: number }> = [];
    for (const r of receipts) {
      const h = String(r.transactionHash ?? "").toLowerCase();
      if (!wanted.has(h)) continue;
      if (Number(BigInt(r.status ?? "0x0")) !== 1) continue;
      if (!r.to || String(r.from ?? "").toLowerCase() === String(r.to).toLowerCase()) continue;
      if (!Array.isArray(r.logs) || r.logs.length < 2) continue;
      blockHits.push({ hash: h, blockNumber: blockNum, txIndex: Number(r.transactionIndex) });
    }
    blockHits.sort((a, b) => b.txIndex - a.txIndex);
    for (const hit of blockHits) {
      selected.push(hit);
      if (selected.length >= limit) break;
    }
  }

  return selected.map((x) => x.hash);
}

function toSimCallObject(tx: any): Record<string, unknown> {
  return {
    from: tx.from,
    ...(tx.to ? { to: tx.to } : {}),
    ...(tx.gas ? { gas: tx.gas } : {}),
    ...(tx.value && tx.value !== "0x0" ? { value: tx.value } : {}),
    ...(tx.input && tx.input !== "0x" ? { data: tx.input } : {}),
  };
}

/**
 * Shell ① entry: extracts exact tx conversion/funding edges via our encapsulated
 * live coverage analyzer, filters non-atomic flows, causally separates BlockScan vs
 * Backrun using sparse edge-touching predecessor subsets (with automatic full-prefix
 * fallback), and evaluates static table/pricing coverage through the frozen runtime facade.
 */
export async function triageCompetitorTx(input: {
  readonly rpcUrl: string;
  readonly txHash: string;
  readonly readyInputPath?: string;
  readonly continuationDir?: string;
  readonly blockCache?: BlockRpcCache;
  readonly rpcCall?: (method: string, params: unknown[]) => Promise<any>;
  /** When true, skip causal eth_simulateV1 / prestateTracer if `!cycleClosed` (shadow winner selection only admits closed cycles). */
  readonly skipCausalIfNotClosedCycle?: boolean;
  /** When true (e.g. >= 2 triaged txs in the same block), fetch block-cached `trace_block` once instead of N × `trace_transaction`. */
  readonly preferBlockTrace?: boolean;
  /** Optional declarative call-folding policy compiled from `selector-*.json`. */
  readonly foldingPolicy?: FamilyCallFoldingPolicy;
  /** Optional catalog/quarantine status map for classifying active vs quarantined pools. */
  readonly catalogPoolStatus?: ReadonlyMap<string, CatalogPoolStatusEntry>;
}): Promise<CompetitorTriageRecord> {
  const txHashLower = input.txHash.toLowerCase();
  const blockCache = input.blockCache ?? new Map<number, BlockRpcCacheEntry>();
  const invokeRpc =
    input.rpcCall ?? ((method: string, params: unknown[]) => callJsonRpc(input.rpcUrl, method, params));
  const receipt =
    findReceiptInBlockCache(blockCache, txHashLower) ??
    (await invokeRpc("eth_getTransactionReceipt", [txHashLower]));
  assert(receipt && receipt.blockNumber, `Receipt not found for ${txHashLower}`);
  const blockNumber = Number(BigInt(receipt.blockNumber));
  const txIndex = Number(receipt.transactionIndex);
  assert(Number.isSafeInteger(blockNumber) && blockNumber >= 3, `Unsupported block ${blockNumber}`);

  const loadTxTraces = async (): Promise<any> => {
    if (input.preferBlockTrace) {
      const byTx = await loadBlockParityTracesMap({
        rpcUrl: input.rpcUrl,
        blockNumber,
        blockCache,
        rpcCall: input.rpcCall,
      });
      if (byTx !== null) {
        return byTx.get(txHashLower) ?? [];
      }
    }
    return invokeRpc("trace_transaction", [txHashLower]);
  };

  const [{ block, receipts }, rawTraces, extractor] = await Promise.all([
    loadBlockAndReceipts(input.rpcUrl, blockNumber, blockCache, invokeRpc),
    loadTxTraces(),
    getOrCreateLiveTxEdgeExtractor({ sqlInputPath: input.readyInputPath }),
  ]);

  const txObj = block.transactions[txIndex];
  assert(
    txObj && String(txObj.hash).toLowerCase() === txHashLower,
    `Transaction ${txHashLower} index mismatch in block ${blockNumber}`,
  );
  const compReceipt = receipts[txIndex];
  assert(compReceipt, `Receipt index ${txIndex} missing in block ${blockNumber}`);

  const { report: txReport, frames } = extractor.extractFromParityTraceAndReceipt({
    txHash: txHashLower,
    rawTraces,
    receipt: compReceipt,
  });

  const txFrom = String(compReceipt.from).toLowerCase();
  const txTo = compReceipt.to ? String(compReceipt.to).toLowerCase() : null;
  const blockMiner = String(block.miner).toLowerCase();
  const gasUsed = parseHexBigInt(compReceipt.gasUsed);
  const baseFee = parseHexBigInt(block.baseFeePerGas);
  const effectiveGasPrice = parseHexBigInt(compReceipt.effectiveGasPrice ?? block.baseFeePerGas);
  const baseFeeCostWei = gasUsed * baseFee;
  const priorityFeeCostWei =
    effectiveGasPrice > baseFee ? gasUsed * (effectiveGasPrice - baseFee) : 0n;

  const profit = computeEthWethGrossProfit({
    txFrom,
    txTo,
    blockMiner,
    receiptLogs: compReceipt.logs ?? [],
    parityFrames: frames,
  });

  const actors = actorSet(txFrom, txTo);
  const legs: StaticRouteLegQuery[] = [];
  const seenLegKeys = new Set<string>();
  for (const e of filterSubsumedNestedConversionEdges(txReport.edges, frames, actors, input.foldingPolicy)) {
    const pool = e.poolAddress.toLowerCase();
    const poolId = e.poolId ? e.poolId.toLowerCase() : null;
    const selector = e.selector.toLowerCase();
    const tokenIn = e.tokenIn.toLowerCase();
    const tokenOut = e.tokenOut.toLowerCase();
    const key = `${pool}|${poolId ?? ""}|${selector}|${tokenIn}|${tokenOut}`;
    if (seenLegKeys.has(key)) continue;
    seenLegKeys.add(key);
    legs.push(
      Object.freeze({
        pool,
        ...(poolId ? { poolId } : {}),
        selector,
        tokenIn,
        tokenOut,
      }),
    );
  }
  const flashAsset = txReport.fundingEdges[0]?.tokenIn.toLowerCase();
  const fundingPools = new Set(txReport.fundingEdges.map((e) => e.poolAddress.toLowerCase()));
  const cycleClosed = isClosedConversionCycle(legs);
  const uncapturedCalls = cycleClosed
    ? Object.freeze([])
    : extractUncapturedBotCalls({
        frames,
        actors,
        legs,
        fundingPools,
        blockMiner,
      });
  const coverage = legs.length > 0
    ? await inspectStaticRouteCoverage({
        readyInputPath: input.readyInputPath,
        continuationDir: input.continuationDir,
        legs,
        ...(flashAsset ? { flashAsset } : {}),
      })
    : null;
  const signedOrderLegs = annotateSignedOrderLegs(coverage, frames);

  const winnerPools: readonly WinnerPoolClassification[] | undefined =
    input.foldingPolicy !== undefined || input.catalogPoolStatus !== undefined
      ? Object.freeze(
          classifyWinnerPools({
            poolAddresses: [...new Set([
              ...legs.map((l) => l.pool),
              ...[...extractPoolResourcesFromLogs(compReceipt.logs ?? [], actors)].map((k) =>
                k.includes(":") ? k.split(":")[0]! : k,
              ),
            ])],
            callTrace:
              blockCallTracesCacheByBlockCache.get(blockCache)?.get(blockNumber)
                ? (await blockCallTracesCacheByBlockCache.get(blockCache)!.get(blockNumber))?.get(txHashLower) ?? null
                : null,
            catalogPoolStatus: input.catalogPoolStatus,
            foldingPolicy: input.foldingPolicy,
            actors,
          }),
        )
      : undefined;

  const nonAtomic = classifyCompetitorNonAtomic({
    txFrom,
    txTo,
    txIndex,
    receiptLogs: compReceipt.logs ?? [],
    parityFrames: frames,
    blockMiner,
    priorBlockReceipts: receipts.slice(0, txIndex),
  });

  if (nonAtomic.excluded) {
    return Object.freeze({
      schema: "competitor-triage/v1",
      txHash: txHashLower,
      blockNumber,
      txIndex,
      txFrom,
      txTo,
      strategyKind: "EXCLUDED",
      backrunSubkind: null,
      exclusionReason: nonAtomic.reason ?? null,
      exclusionDetail: nonAtomic.detail ?? null,
      victimTxHash: null,
      victimTxIndex: null,
      victimTxTo: null,
      causalMethod: "excluded",
      replayTargetBlock: null,
      prefixThroughIndex: null,
      prefixTxIndices: null,
      prefixMode: "none",
      ethWethGrossWei: profit.ethWethGrossWei.toString(),
      topEthWethGrossWei: null,
      coinbaseInternalBribeWei: profit.coinbaseInternalBribeWei.toString(),
      gasUsed: gasUsed.toString(),
      baseFeeCostWei: baseFeeCostWei.toString(),
      priorityFeeCostWei: priorityFeeCostWei.toString(),
      profitMode: profit.profitMode,
      cycleClosed,
      uncapturedCalls,
      legs,
      coverage,
      ...(signedOrderLegs.length > 0 ? { signedOrderLegs } : {}),
      ...(winnerPools !== undefined ? { winnerPools } : {}),
    });
  }

  if (input.skipCausalIfNotClosedCycle && !cycleClosed) {
    return Object.freeze({
      schema: "competitor-triage/v1",
      txHash: txHashLower,
      blockNumber,
      txIndex,
      txFrom,
      txTo,
      strategyKind: "UNKNOWN",
      backrunSubkind: null,
      exclusionReason: null,
      exclusionDetail: null,
      victimTxHash: null,
      victimTxIndex: null,
      victimTxTo: null,
      causalMethod: "unresolved",
      replayTargetBlock: null,
      prefixThroughIndex: null,
      prefixTxIndices: null,
      prefixMode: "none",
      ethWethGrossWei: profit.ethWethGrossWei.toString(),
      topEthWethGrossWei: null,
      coinbaseInternalBribeWei: profit.coinbaseInternalBribeWei.toString(),
      gasUsed: gasUsed.toString(),
      baseFeeCostWei: baseFeeCostWei.toString(),
      priorityFeeCostWei: priorityFeeCostWei.toString(),
      profitMode: profit.profitMode,
      cycleClosed,
      uncapturedCalls,
      legs,
      coverage,
      ...(signedOrderLegs.length > 0 ? { signedOrderLegs } : {}),
      ...(winnerPools !== undefined ? { winnerPools } : {}),
    });
  }

  const compResources = extractPoolResourcesFromLogs(compReceipt.logs ?? [], actors);
  const targetPools = new Set<string>();
  const targetScopedPoolIds = new Set<string>();
  for (const e of txReport.edges) {
    const pool = e.poolAddress.toLowerCase();
    const pid = e.poolId ? e.poolId.toLowerCase() : null;
    if (pid && TOPIC32_RE.test(pid)) {
      targetScopedPoolIds.add(`${pool}:${pid}`);
    } else if (!SINGLETON_POOL_VAULTS.has(pool) && pool !== MORPHO_BLUE) {
      targetPools.add(pool);
    }
  }
  for (const resKey of compResources) {
    if (resKey.includes(":")) {
      targetScopedPoolIds.add(resKey);
    } else if (!SINGLETON_POOL_VAULTS.has(resKey) && resKey !== MORPHO_BLUE) {
      targetPools.add(resKey);
    }
  }

  const parentTag = `0x${(blockNumber - 1).toString(16)}`;
  const blockOverrides = {
    number: block.number,
    time: block.timestamp,
    baseFeePerGas: block.baseFeePerGas,
    prevRandao: block.mixHash,
    feeRecipient: block.miner,
  };

  type SimProbeOutcome =
    | {
        readonly kind: "ok";
        readonly grossWei: bigint;
        readonly profitMode: "ETH_WETH" | "TOKEN_RETAINED_OR_MIXED";
        readonly touchedPools: boolean;
      }
    | { readonly kind: "reverted" }
    | { readonly kind: "invalid" };

  const parseSimCallStatus = (raw: unknown): 0 | 1 | null => {
    if (typeof raw === "number") return raw === 1 ? 1 : raw === 0 ? 0 : null;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed || trimmed === "0x" || trimmed === "0X") return null;
      try {
        const n = BigInt(trimmed);
        return n === 1n ? 1 : n === 0n ? 0 : null;
      } catch {
        return null;
      }
    }
    return null;
  };

  const evaluateSimCompetitorCall = (lastCall: any): SimProbeOutcome => {
    const rawLogs: readonly any[] = Array.isArray(lastCall.logs) ? lastCall.logs : [];
    const erc20AndPoolLogs: RawLogLike[] = [];
    const simParityFrames: ParityFrameLike[] = [];
    for (const log of rawLogs) {
      if (!log || typeof log.address !== "string") continue;
      const addr = log.address.toLowerCase();
      const topics = Array.isArray(log.topics) ? log.topics.map((t: unknown) => String(t)) : [];
      const data = typeof log.data === "string" ? log.data : "0x";
      if (addr === NATIVE_ETH_SENTINEL) {
        if (topics[0]?.toLowerCase() === TRANSFER_TOPIC && topics.length >= 3) {
          const sender = topicAddress(topics[1]);
          const target = topicAddress(topics[2]);
          if (sender && target) {
            simParityFrames.push({
              ok: true,
              kind: "call",
              sender,
              target,
              value: data,
            });
          }
        }
      } else {
        erc20AndPoolLogs.push({ address: log.address, topics, data });
      }
    }
    const simProfit = computeEthWethGrossProfit({
      txFrom,
      txTo,
      blockMiner,
      receiptLogs: erc20AndPoolLogs,
      parityFrames: simParityFrames,
    });
    const touchedPools =
      compResources.size === 0 ||
      extractPoolResourcesFromLogs(erc20AndPoolLogs, actors).size > 0;
    return {
      kind: "ok",
      grossWei: simProfit.ethWethGrossWei,
      profitMode: simProfit.profitMode,
      touchedPools,
    };
  };

  const rawSimCallsCache = new Map<string, readonly any[] | null>();
  const simCache = new Map<string, SimProbeOutcome>();
  const runEthSimWithIndices = async (
    indices: readonly number[],
    verifyPredecessorPoolLogs: boolean,
  ): Promise<SimProbeOutcome> => {
    const indicesKey = indices.join(",");
    const cacheKey = `${verifyPredecessorPoolLogs ? "S" : "F"}:${indicesKey}`;
    const cached = simCache.get(cacheKey);
    if (cached !== undefined) return cached;

    let calls = rawSimCallsCache.get(indicesKey);
    if (calls === undefined) {
      const prefixCalls = indices.map((i) => toSimCallObject(block.transactions[i]));
      const simRes = await invokeRpc("eth_simulateV1", [
        {
          blockStateCalls: [{ blockOverrides, calls: [...prefixCalls, toSimCallObject(txObj)] }],
          validation: false,
          traceTransfers: true,
        },
        parentTag,
      ]);
      calls = Array.isArray(simRes) && Array.isArray(simRes[0]?.calls) ? simRes[0].calls : null;
      rawSimCallsCache.set(indicesKey, calls);
    }

    if (!calls || calls.length !== indices.length + 1) {
      const invalid: SimProbeOutcome = { kind: "invalid" };
      simCache.set(cacheKey, invalid);
      return invalid;
    }

    for (let m = 0; m < indices.length; m++) {
      const idx = indices[m]!;
      const simCall = calls[m];
      const simStatus = parseSimCallStatus(simCall?.status);
      if (!simCall || simStatus === null) {
        const invalid: SimProbeOutcome = { kind: "invalid" };
        simCache.set(cacheKey, invalid);
        return invalid;
      }
      if (verifyPredecessorPoolLogs) {
        const canonReceipt = receipts[idx];
        const canonStatus = parseSimCallStatus(canonReceipt?.status);
        if (!canonReceipt || canonStatus === null || simStatus !== canonStatus) {
          const invalid: SimProbeOutcome = { kind: "invalid" };
          simCache.set(cacheKey, invalid);
          return invalid;
        }
        const simFiltered = serializeMatchingPoolLogs(simCall.logs ?? [], targetPools, targetScopedPoolIds);
        const canonFiltered = serializeMatchingPoolLogs(canonReceipt.logs ?? [], targetPools, targetScopedPoolIds);
        if (
          simFiltered.length !== canonFiltered.length ||
          simFiltered.some((entry, idxLog) => entry !== canonFiltered[idxLog])
        ) {
          const invalid: SimProbeOutcome = { kind: "invalid" };
          simCache.set(cacheKey, invalid);
          return invalid;
        }
      }
    }

    const lastCall = calls[calls.length - 1];
    const lastStatus = parseSimCallStatus(lastCall?.status);
    if (!lastCall || lastStatus === null) {
      const invalid: SimProbeOutcome = { kind: "invalid" };
      simCache.set(cacheKey, invalid);
      return invalid;
    }
    if (lastStatus === 0) {
      const reverted: SimProbeOutcome = { kind: "reverted" };
      simCache.set(cacheKey, reverted);
      return reverted;
    }
    if (
      (lastCall.logs !== undefined && !Array.isArray(lastCall.logs)) ||
      (lastCall.logs === undefined && compResources.size > 0)
    ) {
      const invalid: SimProbeOutcome = { kind: "invalid" };
      simCache.set(cacheKey, invalid);
      return invalid;
    }

    const outcome = evaluateSimCompetitorCall(lastCall);
    simCache.set(cacheKey, outcome);
    return outcome;
  };

  const simWithFullPrefix = async (throughIdx: number): Promise<SimProbeOutcome> => {
    if (throughIdx < 0) return runEthSimWithIndices([], true);
    const fullIndices = Array.from({ length: throughIdx + 1 }, (_, idx) => idx);
    return runEthSimWithIndices(fullIndices, false);
  };

  const topSim: SimProbeOutcome =
    txIndex === 0 && parseSimCallStatus(compReceipt.status ?? "0x1") === 1
      ? {
          kind: "ok",
          grossWei: profit.ethWethGrossWei,
          profitMode: profit.profitMode,
          touchedPools: compResources.size === 0 || compResources.size > 0,
        }
      : await runEthSimWithIndices([], true);
  simCache.set("F:", topSim);
  if (topSim.kind === "invalid") {
    return Object.freeze({
      schema: "competitor-triage/v1",
      txHash: txHashLower,
      blockNumber,
      txIndex,
      txFrom,
      txTo,
      strategyKind: "UNKNOWN",
      backrunSubkind: null,
      exclusionReason: null,
      exclusionDetail: null,
      victimTxHash: null,
      victimTxIndex: null,
      victimTxTo: null,
      causalMethod: "unresolved",
      replayTargetBlock: null,
      prefixThroughIndex: null,
      prefixTxIndices: null,
      prefixMode: "none",
      ethWethGrossWei: profit.ethWethGrossWei.toString(),
      topEthWethGrossWei: null,
      coinbaseInternalBribeWei: profit.coinbaseInternalBribeWei.toString(),
      gasUsed: gasUsed.toString(),
      baseFeeCostWei: baseFeeCostWei.toString(),
      priorityFeeCostWei: priorityFeeCostWei.toString(),
      profitMode: profit.profitMode,
      cycleClosed,
      uncapturedCalls,
      legs,
      coverage,
      ...(signedOrderLegs.length > 0 ? { signedOrderLegs } : {}),
    });
  }

  const useEthWethGrossRule = profit.profitMode === "ETH_WETH";
  const actualGrossWei = profit.ethWethGrossWei;
  const topEthWethGrossWei: string | null =
    topSim.kind === "ok" && (useEthWethGrossRule || topSim.profitMode === "ETH_WETH")
      ? topSim.grossWei.toString()
      : null;

  const resolvedStrategyKind = resolveBlockTopStrategyKind({
    profitMode: profit.profitMode,
    actualGrossWei,
    topSim,
  });

  let strategyKind: CompetitorStrategyKind = resolvedStrategyKind;
  let backrunSubkind: BackrunSubkind | null = null;
  let victimTxIndex: number | null = null;
  let victimTxHash: string | null = null;
  let victimTxTo: string | null = null;
  let causalMethod: CompetitorTriageRecord["causalMethod"] = "top-of-block";
  let prefixThroughIndex: number | null = null;
  let prefixTxIndices: readonly number[] | null = null;
  let prefixMode: CausalPrefixMode = "none";

  if (resolvedStrategyKind === "BLOCKSCAN") {
    strategyKind = "BLOCKSCAN";
    causalMethod = "top-of-block";
    prefixMode = "none";
  } else {
    strategyKind = "BACKRUN";
    prefixThroughIndex = txIndex > 0 ? txIndex - 1 : null;

    const topPositiveBaseline =
      useEthWethGrossRule && topSim.kind === "ok" && topSim.grossWei > 0n ? topSim.grossWei : null;

    const isTargetMet = (sim: SimProbeOutcome): boolean => {
      if (sim.kind !== "ok") return false;
      if (!useEthWethGrossRule) return sim.touchedPools;
      if (topPositiveBaseline !== null) {
        return 10n * sim.grossWei > 11n * topPositiveBaseline;
      }
      if (actualGrossWei > 0n) {
        return sim.grossWei > 0n && sim.touchedPools;
      }
      return sim.touchedPools;
    };

    const isBeforeNotMet = (sim: SimProbeOutcome): boolean => {
      if (sim.kind === "invalid") return false;
      if (sim.kind === "reverted") return true;
      if (!useEthWethGrossRule) return !sim.touchedPools;
      if (topPositiveBaseline !== null) {
        return 10n * sim.grossWei <= 11n * topPositiveBaseline;
      }
      if (actualGrossWei > 0n || topSim.kind === "ok") {
        return sim.grossWei <= 0n;
      }
      return false;
    };

    const isThirdPartyIdx = (idx: number): boolean => {
      const r = receipts[idx];
      if (!r || parseSimCallStatus(r.status ?? "0x1") !== 1) return false;
      const rFrom = String(r.from ?? "").toLowerCase();
      const rTo = String(r.to ?? "").toLowerCase();
      return !actors.has(rFrom) && (rTo === "" || !actors.has(rTo));
    };

    let activeSelfBundleOnly = false;
    let resolvedInClosure = false;
    let fallbackVerifiedSlice: { readonly slice: readonly number[]; readonly mode: CausalPrefixMode } | null = null;

    const tryAttributeInClosureSlice = async (
      slice: readonly number[],
      expand: boolean,
      mode: "sparse-edge-touch" | "sparse-transitive",
    ): Promise<boolean> => {
      if (slice.length === 0) return false;
      const sliceSim = await runEthSimWithIndices(slice, true);
      if (!isTargetMet(sliceSim)) return false;
      const frozenSlice = Object.freeze([...slice]);
      if (!fallbackVerifiedSlice) {
        fallbackVerifiedSlice = { slice: frozenSlice, mode };
      }
      const thirdPartyInSlice = slice.filter(isThirdPartyIdx);
      if (thirdPartyInSlice.length === 0) {
        prefixTxIndices = frozenSlice;
        prefixMode = mode;
        causalMethod = "resource-overlap-critical";
        activeSelfBundleOnly = true;
        return true;
      }
      for (let k = 0; k < thirdPartyInSlice.length; k++) {
        const vCand = thirdPartyInSlice[k]!;
        const atIndices = buildCausalPredecessorClosure({
          transactions: block.transactions,
          receipts,
          throughIdx: vCand,
          targetPools,
          targetScopedPoolIds,
          expandTransitivePools: expand,
        });
        if (!atIndices.includes(vCand)) continue;
        const beforeIndices = atIndices.slice(0, -1);
        let beforeSim =
          beforeIndices.length === 0 ? topSim : await runEthSimWithIndices(beforeIndices, true);
        if (beforeSim.kind !== "invalid" && !isBeforeNotMet(beforeSim)) {
          continue;
        }
        let atSim = await runEthSimWithIndices(atIndices, true);
        if (beforeSim.kind === "invalid" || atSim.kind === "invalid") {
          beforeSim = vCand === 0 ? topSim : await simWithFullPrefix(vCand - 1);
          if (beforeSim.kind !== "invalid" && !isBeforeNotMet(beforeSim)) {
            continue;
          }
          atSim = await simWithFullPrefix(vCand);
        }
        if (isBeforeNotMet(beforeSim) && isTargetMet(atSim)) {
          victimTxIndex = vCand;
          causalMethod = "resource-overlap-critical";
          prefixTxIndices = frozenSlice;
          prefixMode = mode;
          return true;
        }
      }
      return false;
    };

    if (txIndex > 0 && (targetPools.size > 0 || targetScopedPoolIds.size > 0)) {
      const tier1 = buildCausalPredecessorClosure({
        transactions: block.transactions,
        receipts,
        throughIdx: txIndex - 1,
        targetPools,
        targetScopedPoolIds,
        expandTransitivePools: false,
      });
      resolvedInClosure = await tryAttributeInClosureSlice(tier1, false, "sparse-edge-touch");
      if (!resolvedInClosure) {
        const tier2 = buildCausalPredecessorClosure({
          transactions: block.transactions,
          receipts,
          throughIdx: txIndex - 1,
          targetPools,
          targetScopedPoolIds,
          expandTransitivePools: true,
        });
        if (tier2.length > tier1.length) {
          resolvedInClosure = await tryAttributeInClosureSlice(tier2, true, "sparse-transitive");
        }
      }
    }

    if (!resolvedInClosure && txIndex > 0) {
      // Tier 3a: O(1) prestateTracer / trace_block write-read intersection (catches silent 0-log PropAMM / oracle updates).
      let prestateResolved = false;
      const prestateSlice = await resolvePrestateCausalSlice({
        rpcUrl: input.rpcUrl,
        rpcCall: input.rpcCall,
        blockCache,
        blockNumber,
        block,
        receipts,
        txIndex,
        txHashLower,
        blockMiner,
        actors,
      });
      if (
        prestateSlice &&
        prestateSlice.length > 0 &&
        isTargetMet(await runEthSimWithIndices(prestateSlice, false))
      ) {
        const frozenPrestate = Object.freeze([...prestateSlice]);
        if (!fallbackVerifiedSlice) {
          fallbackVerifiedSlice = { slice: frozenPrestate, mode: "sparse-transitive" };
        }
        const thirdPartyInPrestate = prestateSlice.filter(isThirdPartyIdx);
        if (thirdPartyInPrestate.length === 0) {
          prefixMode = "sparse-transitive";
          prefixTxIndices = frozenPrestate;
          causalMethod = "prestate-write-intersection";
          activeSelfBundleOnly = true;
          prestateResolved = true;
        } else {
          for (let k = 0; k < thirdPartyInPrestate.length; k++) {
            const vCand = thirdPartyInPrestate[k]!;
            const withoutCand = prestateSlice.filter((idx) => idx < vCand);
            const withCand = prestateSlice.filter((idx) => idx <= vCand);
            let beforeSim =
              withoutCand.length === 0 ? topSim : await runEthSimWithIndices(withoutCand, false);
            if (beforeSim.kind !== "invalid" && !isBeforeNotMet(beforeSim)) {
              continue;
            }
            let atSim = await runEthSimWithIndices(withCand, false);
            if (beforeSim.kind === "invalid" || atSim.kind === "invalid") {
              beforeSim = vCand === 0 ? topSim : await simWithFullPrefix(vCand - 1);
              if (beforeSim.kind !== "invalid" && !isBeforeNotMet(beforeSim)) {
                continue;
              }
              atSim = await simWithFullPrefix(vCand);
            }
            if (isBeforeNotMet(beforeSim) && isTargetMet(atSim)) {
              victimTxIndex = vCand;
              causalMethod = "prestate-write-intersection";
              prefixMode = "sparse-transitive";
              prefixTxIndices = frozenPrestate;
              prestateResolved = true;
              break;
            }
          }
        }
      }

      if (!prestateResolved) {
        // Tier 3b fallback: full-prefix eth_simulateV1 search when sparse/trace RPC cannot prove attribution.
        const fullPrefixSim = await simWithFullPrefix(txIndex - 1);
        if (isTargetMet(fullPrefixSim)) {
          let lo = 0;
          let hi = txIndex - 1;
          let invalidMid = false;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            const midSim = await simWithFullPrefix(mid);
            if (midSim.kind === "invalid") {
              invalidMid = true;
              break;
            }
            if (isTargetMet(midSim)) hi = mid;
            else lo = mid + 1;
          }
          if (!invalidMid) {
            const beforeLo = lo === 0 ? topSim : await simWithFullPrefix(lo - 1);
            const atLo = await simWithFullPrefix(lo);
            if (isBeforeNotMet(beforeLo) && isTargetMet(atLo)) {
              prefixMode = "full-prefix-fallback";
              prefixTxIndices = null;
              causalMethod = "prefix-binary-search";
              if (isThirdPartyIdx(lo)) {
                victimTxIndex = lo;
              } else {
                activeSelfBundleOnly = true;
              }
            }
          }
        }
        if (victimTxIndex === null && !activeSelfBundleOnly) {
          causalMethod = "unresolved";
          if (fallbackVerifiedSlice) {
            prefixMode = fallbackVerifiedSlice.mode;
            prefixTxIndices = fallbackVerifiedSlice.slice;
          } else {
            prefixMode = "full-prefix-fallback";
            prefixTxIndices = null;
          }
        }
      }
    } else if (!resolvedInClosure) {
      causalMethod = "unresolved";
    }

    if (victimTxIndex !== null) {
      const victimTxObj = victimTxIndex !== txIndex ? block.transactions[victimTxIndex] : undefined;
      const rawVictimHash = String(victimTxObj?.hash ?? "").toLowerCase();
      victimTxHash = rawVictimHash && rawVictimHash !== txHashLower ? rawVictimHash : null;
      const rawVictimTo = typeof victimTxObj?.to === "string" ? victimTxObj.to.toLowerCase() : "";
      victimTxTo =
        victimTxHash && /^0x[0-9a-f]{40}$/.test(rawVictimTo) ? rawVictimTo : null;
      let hasPriorSelfBundleLeg = false;
      for (let i = victimTxIndex + 1; i < txIndex; i++) {
        const r = receipts[i];
        if (!r || Number(BigInt(r.status ?? "0x0")) !== 1) continue;
        const rFrom = String(r.from ?? "").toLowerCase();
        const rTo = String(r.to ?? "").toLowerCase();
        if (actors.has(rFrom) || (rTo !== "" && actors.has(rTo))) {
          const res = extractPoolResourcesFromLogs(r.logs ?? []);
          for (const k of compResources) {
            if (res.has(k)) {
              hasPriorSelfBundleLeg = true;
              break;
            }
          }
          if (hasPriorSelfBundleLeg) break;
        }
      }
      backrunSubkind = hasPriorSelfBundleLeg ? "BACKRUN_BUNDLE_SWEEP" : "BACKRUN_PRIMARY";
    } else {
      backrunSubkind = activeSelfBundleOnly ? "BACKRUN_BUNDLE_SWEEP" : "BACKRUN_PRIMARY";
    }
  }

  return Object.freeze({
    schema: "competitor-triage/v1",
    txHash: txHashLower,
    blockNumber,
    txIndex,
    txFrom,
    txTo,
    strategyKind,
    backrunSubkind,
    exclusionReason: null,
    exclusionDetail: null,
    victimTxHash,
    victimTxIndex,
    victimTxTo,
    causalMethod,
    replayTargetBlock: blockNumber,
    prefixThroughIndex,
    prefixTxIndices,
    prefixMode,
    ethWethGrossWei: profit.ethWethGrossWei.toString(),
    topEthWethGrossWei,
    coinbaseInternalBribeWei: profit.coinbaseInternalBribeWei.toString(),
    gasUsed: gasUsed.toString(),
    baseFeeCostWei: baseFeeCostWei.toString(),
    priorityFeeCostWei: priorityFeeCostWei.toString(),
    profitMode: profit.profitMode,
    cycleClosed,
    uncapturedCalls,
    legs,
    coverage,
    ...(signedOrderLegs.length > 0 ? { signedOrderLegs } : {}),
    ...(winnerPools !== undefined ? { winnerPools } : {}),
  });
}

function orderFramePath(path: ParityFrameLike["path"]): string | null {
  if (path === undefined) return null;
  const raw = typeof path === "string" ? path.trim() : path.join(",");
  return /^(?:\d+(?:[,./]\d+)*)?$/.test(raw) ? raw.replace(/[./]/g, ",") : null;
}

export function annotateSignedOrderLegs(
  coverage: StaticRouteCoverageReport | null,
  frames: readonly ParityFrameLike[],
): readonly SignedOrderLegAnnotation[] {
  if (!coverage || coverage.legs.length === 0) return Object.freeze([]);
  const out: SignedOrderLegAnnotation[] = [];
  const seen = new Set<string>();
  for (const leg of coverage.legs) {
    if (leg.status !== "UNADAPTED_SELECTOR") continue;
    const poolLower = leg.pool.toLowerCase();
    const selLower = leg.selector.toLowerCase();
    const dedupKey = `${poolLower}:${selLower}`;
    if (seen.has(dedupKey)) continue;
    // Selector collisions alone do not establish order authorization. This
    // attribution is diagnostic only and never participates in admission.
    if (KNOWN_SIGNED_ORDER_SELECTORS.has(selLower) && poolLower === "0xcab2fa2eeab7065b45cbcf6e3936dde2506b4f6c") {
      seen.add(dedupKey);
      out.push(
        Object.freeze({
          pool: poolLower,
          selector: selLower,
          requirement: "SIGNED_ORDER_REQUIRED",
        }),
      );
      continue;
    }
    let hasEcrecoverSubcall = false;
    const matchingRoots: string[] = [];
    for (const f of frames) {
      if (!f.ok) continue;
      if (f.target?.toLowerCase() !== poolLower) continue;
      const fSel = (f.selector ?? f.discoveryInput?.slice(0, 10) ?? "").toLowerCase();
      if (fSel !== selLower) continue;
      const p = orderFramePath(f.path);
      if (p !== null) matchingRoots.push(p);
    }
    if (matchingRoots.length > 0) {
      for (const f of frames) {
        if (!f.ok || f.target?.toLowerCase() !== ECRECOVER_PRECOMPILE) continue;
        const p = orderFramePath(f.path);
        if (p === null) continue;
        if (matchingRoots.some(root => isStrictDescendantCallPath(root, p))) {
          hasEcrecoverSubcall = true;
          break;
        }
      }
    }
    if (hasEcrecoverSubcall) {
      seen.add(dedupKey);
      out.push(
        Object.freeze({
          pool: poolLower,
          selector: selLower,
          requirement: "SUSPECTED_SIGNED_ORDER",
        }),
      );
    }
  }
  return Object.freeze(out);
}

export interface ShadowSubmissionGroup {
  readonly victimTxHash: string;
  readonly submissionCount: number;
  readonly modes: readonly string[];
  readonly waves: readonly number[];
  readonly minTargetBlock: number;
  readonly maxTargetBlock: number;
  readonly bestBidTargetBlock: number;
  readonly bestBidWei: string;
  readonly bestBidGrossWei: string;
  readonly bestBidNetWei: string;
  readonly bestBidGasUsed: string;
  readonly bestBidBaseGasCostWei: string;
  readonly bestBidAmountInWeth: string;
  readonly maxGrossWei: string;
  readonly fastestEvalMs: number | null;
  readonly edgeIds: readonly string[];
  /** Whether this victim was bundled by us or only seen in orderflow journal (`--victim-mode seen`). */
  readonly victimOrigin?: "bundled" | "seen-only";
  /** Originating channels (e.g. `public-mempool`, `mev-blocker`, `public-b-pamm`). */
  readonly channels?: readonly string[];
  readonly bestBidLoweredMode?: string | null;
  readonly bestBidSubmittedAtMs?: number | null;
}

export interface ShadowSubmissionSourceInput {
  readonly label?: string;
  readonly content: string;
}

export interface ParseShadowSubmissionGroupsOptions {
  readonly limit?: number;
  readonly fromBlock?: number;
  readonly toBlock?: number;
}

function parseDecimalBigInt(val: unknown): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isSafeInteger(val)) return BigInt(val);
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^-?\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  return 0n;
}

/**
 * Parse and aggregate one or more backrun shadow JSONL contents per `victimTxHash` across waves,
 * channels, and target blocks. Aggregates all sources first, filters optional target block range,
 * and sorts newest `maxTargetBlock` first before applying optional `limit`.
 */
export function parseShadowSubmissionGroupsFromContents(
  sources: readonly ShadowSubmissionSourceInput[],
  opts: ParseShadowSubmissionGroupsOptions = {},
): ShadowSubmissionGroup[] {
  const { limit, fromBlock, toBlock } = opts;
  if (limit !== undefined) {
    assert(Number.isSafeInteger(limit) && limit >= 1, `Invalid shadow log limit: ${limit}`);
  }
  interface MutableGroup {
    readonly victimTxHash: string;
    readonly firstSeenOrder: number;
    submissionCount: number;
    readonly modes: Set<string>;
    readonly channels: Set<string>;
    readonly waves: Set<number>;
    minTargetBlock: number;
    maxTargetBlock: number;
    bestBidTargetBlock: number;
    bestBidWei: bigint;
    bestBidGrossWei: bigint;
    bestBidNetWei: bigint;
    bestBidGasUsed: bigint;
    bestBidBaseGasCostWei: bigint;
    bestBidAmountInWeth: bigint;
    bestBidLoweredMode: string | null;
    bestBidSubmittedAtMs: number | null;
    maxGrossWei: bigint;
    fastestEvalMs: number | null;
    readonly edgeIds: Set<string>;
  }
  const groups = new Map<string, MutableGroup>();
  let orderCounter = 0;

  for (const src of sources) {
    const defaultChannel = typeof src.label === "string" && src.label.trim().length > 0 ? src.label.trim() : null;
    for (const line of src.content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        row = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const victimRaw = row.victimTxHash;
      if (typeof victimRaw !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(victimRaw)) continue;
      const victimTxHash = victimRaw.toLowerCase();
      const targetBlock = Number(row.targetBlock);
      if (!Number.isSafeInteger(targetBlock) || targetBlock <= 0) continue;

      const statusRaw = typeof row.status === "string" ? row.status.trim().toLowerCase() : "";
      const eventRaw = typeof row.event === "string" ? row.event.trim().toLowerCase() : "";
      const kindRaw = typeof row.kind === "string" ? row.kind.trim().toLowerCase() : "";
      if (
        statusRaw === "seen" ||
        statusRaw === "observed" ||
        statusRaw === "no_opportunity" ||
        statusRaw === "skipped" ||
        statusRaw === "filtered" ||
        statusRaw === "filtered_drop" ||
        statusRaw === "rejected" ||
        statusRaw === "cancelled" ||
        eventRaw === "seen" ||
        eventRaw === "observed" ||
        kindRaw === "seen" ||
        kindRaw === "observed"
      ) {
        continue;
      }
      const hasSubmissionPayload =
        row.coinbaseBidWei !== undefined ||
        row.coinbaseBribeWei !== undefined ||
        row.netProfitWei !== undefined ||
        row.expectedNetProfitWei !== undefined ||
        row.grossProfitWeth !== undefined ||
        row.expectedGrossProfitWeth !== undefined ||
        typeof row.bundleHash === "string" ||
        row.mode === "live" ||
        row.mode === "dry-run";
      if (!hasSubmissionPayload) continue;

      const gross = parseDecimalBigInt(row.grossProfitWeth ?? row.expectedGrossProfitWeth);
      const bid = parseDecimalBigInt(row.coinbaseBidWei ?? row.coinbaseBribeWei);
      const net = parseDecimalBigInt(row.netProfitWei ?? row.expectedNetProfitWei);
      const gasUsed = parseDecimalBigInt(row.gasUsed);
      const baseGasCost = parseDecimalBigInt(row.baseGasCostWei ?? row.expectedBaseGasCostWei);
      const amountInWeth = parseDecimalBigInt(row.amountInWeth);
      const evalMsRaw =
        typeof row.evalMs === "number" && Number.isFinite(row.evalMs) && row.evalMs >= 0 ? row.evalMs : null;
      const mode = typeof row.mode === "string" && row.mode.trim().length > 0 ? row.mode.trim() : null;
      const channel =
        defaultChannel ??
        (typeof row.bucket === "string" && row.bucket.trim().length > 0
          ? row.bucket.trim()
          : typeof row.channel === "string" && row.channel.trim().length > 0
            ? row.channel.trim()
            : null);
      const wave = typeof row.wave === "number" && Number.isSafeInteger(row.wave) ? row.wave : null;
      const loweredMode =
        typeof row.loweredMode === "string" && row.loweredMode.trim().length > 0 ? row.loweredMode.trim() : null;
      const tsMsRaw =
        typeof row.summaryCompletedAtMs === "number" && Number.isFinite(row.summaryCompletedAtMs)
          ? row.summaryCompletedAtMs
          : typeof row.tsMs === "number" && Number.isFinite(row.tsMs)
            ? row.tsMs
            : typeof row.ts === "string" && Number.isFinite(Date.parse(row.ts))
              ? Date.parse(row.ts)
              : null;
      const rowEdges = Array.isArray(row.edgeIds)
        ? row.edgeIds.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [];

      let grp = groups.get(victimTxHash);
      if (!grp) {
        grp = {
          victimTxHash,
          firstSeenOrder: orderCounter++,
          submissionCount: 0,
          modes: new Set<string>(),
          channels: new Set<string>(),
          waves: new Set<number>(),
          minTargetBlock: targetBlock,
          maxTargetBlock: targetBlock,
          bestBidTargetBlock: targetBlock,
          bestBidWei: bid,
          bestBidGrossWei: gross,
          bestBidNetWei: net,
          bestBidGasUsed: gasUsed,
          bestBidBaseGasCostWei: baseGasCost,
          bestBidAmountInWeth: amountInWeth,
          bestBidLoweredMode: loweredMode,
          bestBidSubmittedAtMs: tsMsRaw,
          maxGrossWei: gross,
          fastestEvalMs: evalMsRaw,
          edgeIds: new Set<string>(),
        };
        groups.set(victimTxHash, grp);
      } else {
        if (targetBlock < grp.minTargetBlock) grp.minTargetBlock = targetBlock;
        if (targetBlock > grp.maxTargetBlock) grp.maxTargetBlock = targetBlock;
        if (gross > grp.maxGrossWei) grp.maxGrossWei = gross;
        if (evalMsRaw !== null && (grp.fastestEvalMs === null || evalMsRaw < grp.fastestEvalMs)) {
          grp.fastestEvalMs = evalMsRaw;
        }
        const isBetterBid =
          bid > grp.bestBidWei ||
          (bid === grp.bestBidWei &&
            (gross > grp.bestBidGrossWei ||
              (gross === grp.bestBidGrossWei &&
                (net > grp.bestBidNetWei || (net === grp.bestBidNetWei && targetBlock < grp.bestBidTargetBlock)))));
        if (isBetterBid) {
          grp.bestBidTargetBlock = targetBlock;
          grp.bestBidWei = bid;
          grp.bestBidGrossWei = gross;
          grp.bestBidNetWei = net;
          grp.bestBidGasUsed = gasUsed;
          grp.bestBidBaseGasCostWei = baseGasCost;
          grp.bestBidAmountInWeth = amountInWeth;
          grp.bestBidLoweredMode = loweredMode;
          grp.bestBidSubmittedAtMs = tsMsRaw;
        }
      }

      grp.submissionCount += 1;
      if (mode !== null) grp.modes.add(mode);
      if (channel !== null) grp.channels.add(channel);
      if (wave !== null) grp.waves.add(wave);
      for (const eid of rowEdges) grp.edgeIds.add(eid);
    }
  }

  let list = [...groups.values()];
  if (fromBlock !== undefined) {
    list = list.filter((g) => g.maxTargetBlock >= fromBlock);
  }
  if (toBlock !== undefined) {
    list = list.filter((g) => g.minTargetBlock <= toBlock);
  }

  const out: ShadowSubmissionGroup[] = list
    .sort((a, b) => b.maxTargetBlock - a.maxTargetBlock || a.firstSeenOrder - b.firstSeenOrder)
    .map((g) =>
      Object.freeze({
        victimTxHash: g.victimTxHash,
        submissionCount: g.submissionCount,
        modes: Object.freeze([...g.modes].sort()),
        waves: Object.freeze([...g.waves].sort((x, y) => x - y)),
        minTargetBlock: g.minTargetBlock,
        maxTargetBlock: g.maxTargetBlock,
        bestBidTargetBlock: g.bestBidTargetBlock,
        bestBidWei: g.bestBidWei.toString(),
        bestBidGrossWei: g.bestBidGrossWei.toString(),
        bestBidNetWei: g.bestBidNetWei.toString(),
        bestBidGasUsed: g.bestBidGasUsed.toString(),
        bestBidBaseGasCostWei: g.bestBidBaseGasCostWei.toString(),
        bestBidAmountInWeth: g.bestBidAmountInWeth.toString(),
        maxGrossWei: g.maxGrossWei.toString(),
        fastestEvalMs: g.fastestEvalMs,
        edgeIds: Object.freeze([...g.edgeIds]),
        victimOrigin: "bundled" as const,
        ...(g.channels.size > 0 ? { channels: Object.freeze([...g.channels].sort()) } : {}),
        ...(g.bestBidLoweredMode !== null ? { bestBidLoweredMode: g.bestBidLoweredMode } : {}),
        ...(g.bestBidSubmittedAtMs !== null ? { bestBidSubmittedAtMs: g.bestBidSubmittedAtMs } : {}),
      }),
    );

  return limit !== undefined ? out.slice(0, limit) : out;
}

export function parseShadowSubmissionGroupsFromFiles(
  files: ReadonlyArray<{ readonly filePath: string; readonly label?: string }>,
  opts: ParseShadowSubmissionGroupsOptions = {},
): ShadowSubmissionGroup[] {
  const sources: ShadowSubmissionSourceInput[] = files.map((f) => ({
    label: f.label,
    content: readFileSync(f.filePath, "utf8"),
  }));
  return parseShadowSubmissionGroupsFromContents(sources, opts);
}

/**
 * Parse and aggregate `logs/backrun-shadow.jsonl` rows per `victimTxHash` across waves
 * and target blocks. Aggregates the entire file first, then sorts newest `maxTargetBlock`
 * first before applying optional `limit`.
 */
export function parseShadowSubmissionGroups(
  filePath: string,
  limit?: number,
): ShadowSubmissionGroup[] {
  return parseShadowSubmissionGroupsFromFiles([{ filePath }], { limit });
}

export interface ShadowCandidateTx {
  readonly txHash: string;
  readonly txIndex: number;
  readonly txFrom: string;
  readonly txTo: string | null;
  readonly matchedEdgeIds: readonly string[];
}

export type ShadowStage0Status =
  | "VICTIM_UNMINED_OR_REVERTED"
  | "WE_WON"
  | "CANDIDATES"
  | "NO_CANDIDATES";

export interface ShadowStage0Result {
  readonly status: ShadowStage0Status;
  readonly reason: string | null;
  readonly victimBlockNumber: number | null;
  readonly victimTxIndex: number | null;
  readonly baseFeePerGas: string | null;
  readonly winnerTxHash: string | null;
  readonly winnerTxIndex: number | null;
  readonly competitorBot: string | null;
  readonly competitorEoa: string | null;
  readonly victimPoolEdges: readonly string[];
  readonly candidates: readonly ShadowCandidateTx[];
  readonly sandwichFrontrunTxHash?: string | null;
  readonly sandwichBackrunTxHash?: string | null;
}

export type ShadowOutcome =
  | "VICTIM_UNMINED_OR_REVERTED"
  | "WE_WON"
  | "COMPETITOR_WON"
  | "NO_BACKRUNNER_OBSERVED";

export interface ShadowWinnerSelection {
  readonly outcome: ShadowOutcome;
  readonly reason: string | null;
  readonly winnerRecord: CompetitorTriageRecord | null;
  readonly winnerTxHash: string | null;
  readonly winnerTxIndex: number | null;
  readonly competitorBot: string | null;
  readonly competitorEoa: string | null;
}

export type ShadowLossDimension =
  | "TARGET_TOO_LATE"
  | "OUTBID_BUT_NOT_INCLUDED"
  | "BID_SHARE_TOO_LOW"
  | "ROUTE_OR_SIZING_GAP"
  | "GAS_EFFICIENCY_GAP"
  | "LOSS_QUARANTINED_POOL"
  | "NOT_BUNDLED";

export interface ShadowLossAttribution {
  readonly dimension: ShadowLossDimension;
  readonly competitionVerdict?: BinaryCompetitionVerdict;
  readonly competitorIsStrictClosedLoopAtomic?: boolean | null;
  readonly quarantinedPools?: readonly string[];
  readonly victimBlockNumber: number;
  readonly minTargetBlock: number;
  readonly maxTargetBlock: number;
  readonly baseFeePerGasWei: string;
  readonly ourGrossWei: string;
  readonly ourBidWei: string;
  readonly ourGasUsed: string;
  readonly ourBaseGasCostWei: string;
  readonly ourMaxAffordableBidWei: string;
  readonly compGrossWei: string;
  readonly compBidWei: string;
  readonly compPriorityFeeWei: string;
  readonly compCoinbaseBribeWei: string;
  readonly compGasUsed: string;
}

function findReceiptInBlock(receipts: readonly any[], txIndex: number, txHash?: string): any | undefined {
  const direct = receipts[txIndex];
  if (direct && Number(direct.transactionIndex) === txIndex) return direct;
  const hashLower = typeof txHash === "string" ? txHash.toLowerCase() : "";
  return receipts.find(
    (r) =>
      r &&
      (Number(r.transactionIndex) === txIndex ||
        (hashLower && typeof r.transactionHash === "string" && r.transactionHash.toLowerCase() === hashLower)),
  );
}

/**
 * Stage 0 of shadow reconciliation: resolve whether the victim mined cleanly, whether our
 * own executor/owner landed in `victimIdx + 1 .. + 4` (`WE_WON`), or collect ALL successful
 * non-empty candidates whose physical pool edges intersect `facade(victim logs) U shadowEdgeIds`
 * (falling back to non-ERC20 emitter intersection when no Ready package is available).
 */
export async function resolveShadowVictimWinner(input: {
  readonly rpcUrl: string;
  readonly victimTxHash: string;
  readonly shadowEdgeIds: readonly string[];
  readonly readyInputPath?: string;
  readonly botvmAddress: string;
  readonly botvmOwner: string;
  readonly blockCache?: BlockRpcCache;
  /** Optional candidate block numbers to pre-scan via `eth_getBlockReceipts` (pruned-Reth friendly, 0 Alchemy CU). */
  readonly candidateBlockNumbers?: readonly number[];
  /** When true, never issue `eth_getTransactionReceipt(hash)` on a blockCache miss. */
  readonly disableTxReceiptFallback?: boolean;
  readonly victimReceipt?: any;
  readonly rpcCall?: (method: string, params: unknown[]) => Promise<any>;
  readonly classifyPhysicalEdges?: (args: {
    readonly readyInputPath?: string;
    readonly source: { readonly number: number; readonly hash: string };
    readonly logs: readonly RawLogLike[];
  }) => Promise<readonly string[]>;
}): Promise<ShadowStage0Result> {
  const victimLower = input.victimTxHash.toLowerCase();
  assert(/^0x[0-9a-f]{64}$/.test(victimLower), `Invalid victim tx hash: ${input.victimTxHash}`);
  const rpcCall =
    input.rpcCall ?? ((method: string, params: unknown[]) => callJsonRpc(input.rpcUrl, method, params));
  const classifyEdges = input.classifyPhysicalEdges ?? classifyReceiptPhysicalPoolEdges;
  const blockCache = input.blockCache ?? new Map<number, BlockRpcCacheEntry>();

  let victimReceipt =
    input.victimReceipt !== undefined
      ? input.victimReceipt
      : findReceiptInBlockCache(blockCache, victimLower);
  if (!victimReceipt && input.candidateBlockNumbers && input.candidateBlockNumbers.length > 0) {
    for (const blk of input.candidateBlockNumbers) {
      if (!Number.isSafeInteger(blk) || blk <= 0) continue;
      try {
        await loadBlockAndReceipts(input.rpcUrl, blk, blockCache, rpcCall);
        victimReceipt = findReceiptInBlockCache(blockCache, victimLower);
        if (victimReceipt) break;
      } catch {
        // Ignore unavailable candidate block and keep scanning.
      }
    }
  }
  if (!victimReceipt && !input.disableTxReceiptFallback) {
    victimReceipt = await rpcCall("eth_getTransactionReceipt", [victimLower]);
  }
  if (!victimReceipt || !victimReceipt.blockNumber) {
    return Object.freeze({
      status: "VICTIM_UNMINED_OR_REVERTED",
      reason: "victim_unmined",
      victimBlockNumber: null,
      victimTxIndex: null,
      baseFeePerGas: null,
      winnerTxHash: null,
      winnerTxIndex: null,
      competitorBot: null,
      competitorEoa: null,
      victimPoolEdges: Object.freeze([]),
      candidates: Object.freeze([]),
    });
  }

  const victimBlockNumber = Number(BigInt(victimReceipt.blockNumber));
  const victimTxIndex = Number(BigInt(victimReceipt.transactionIndex ?? 0));
  const victimStatusOk = victimReceipt.status === undefined ? true : Number(BigInt(victimReceipt.status)) === 1;
  if (!victimStatusOk) {
    return Object.freeze({
      status: "VICTIM_UNMINED_OR_REVERTED",
      reason: "victim_reverted",
      victimBlockNumber,
      victimTxIndex,
      baseFeePerGas: null,
      winnerTxHash: null,
      winnerTxIndex: null,
      competitorBot: null,
      competitorEoa: null,
      victimPoolEdges: Object.freeze([]),
      candidates: Object.freeze([]),
    });
  }

  const { block, receipts } = await loadBlockAndReceipts(input.rpcUrl, victimBlockNumber, blockCache, rpcCall);
  const baseFeePerGas = parseHexBigInt(block.baseFeePerGas).toString();
  const source = {
    number: Math.max(0, victimBlockNumber - 1),
    hash: String(block.parentHash ?? `0x${"0".repeat(64)}`).toLowerCase(),
  };

  const canonVictimReceipt = findReceiptInBlock(receipts, victimTxIndex, victimLower) ?? victimReceipt;
  const victimLogs: readonly RawLogLike[] = Array.isArray(canonVictimReceipt.logs) ? canonVictimReceipt.logs : [];

  const useReadyFacade = Boolean(input.readyInputPath);
  const victimPoolEdgeSet = useReadyFacade
    ? new Set<string>([
        ...(await classifyEdges({ readyInputPath: input.readyInputPath, source, logs: victimLogs })),
        ...input.shadowEdgeIds,
      ])
    : extractPoolResourcesFromLogs(victimLogs);
  const victimPoolEdges = Object.freeze([...victimPoolEdgeSet]);

  const botvmLower = input.botvmAddress.toLowerCase();
  const ownerLower = input.botvmOwner.toLowerCase();
  const candidates: ShadowCandidateTx[] = [];
  const maxScanIdx = Math.min(block.transactions.length - 1, receipts.length - 1, victimTxIndex + 4);

  for (let idx = victimTxIndex + 1; idx <= maxScanIdx; idx++) {
    const txObj = block.transactions[idx];
    const txHash = String(txObj?.hash ?? "").toLowerCase();
    const r = findReceiptInBlock(receipts, idx, txHash);
    if (!r) continue;
    const statusOk = r.status === undefined ? true : Number(BigInt(r.status)) === 1;
    if (!statusOk) continue;

    const txFrom = String(txObj?.from ?? r.from ?? "").toLowerCase();
    const rawTo = txObj?.to ?? r.to;
    const txTo = rawTo ? String(rawTo).toLowerCase() : null;
    const resolvedHash = txHash || String(r.transactionHash ?? "").toLowerCase();

    if ((botvmLower && txTo === botvmLower) || (ownerLower && txFrom === ownerLower)) {
      return Object.freeze({
        status: "WE_WON",
        reason: null,
        victimBlockNumber,
        victimTxIndex,
        baseFeePerGas,
        winnerTxHash: resolvedHash,
        winnerTxIndex: idx,
        competitorBot: null,
        competitorEoa: null,
        victimPoolEdges,
        candidates: Object.freeze(candidates),
      });
    }

    const logs: readonly RawLogLike[] = Array.isArray(r.logs) ? r.logs : [];
    if (logs.length === 0) continue;
    if (victimPoolEdgeSet.size === 0) continue;

    const candEdges = useReadyFacade
      ? await classifyEdges({ readyInputPath: input.readyInputPath, source, logs })
      : [...extractPoolResourcesFromLogs(logs)];
    const matched = candEdges.filter((id) => victimPoolEdgeSet.has(id));
    if (matched.length > 0) {
      candidates.push(
        Object.freeze({
          txHash: resolvedHash,
          txIndex: idx,
          txFrom,
          txTo,
          matchedEdgeIds: Object.freeze(matched),
        }),
      );
    }
  }

  if (candidates.length === 0) {
    return Object.freeze({
      status: "NO_CANDIDATES",
      reason: victimPoolEdges.length === 0 ? "no_pool_edges_observed" : "no_candidate_intersected_victim_pools",
      victimBlockNumber,
      victimTxIndex,
      baseFeePerGas,
      winnerTxHash: null,
      winnerTxIndex: null,
      competitorBot: null,
      competitorEoa: null,
      victimPoolEdges,
      candidates: Object.freeze([]),
    });
  }

  let sandwichFrontrunTxHash: string | null = null;
  let sandwichBackrunTxHash: string | null = null;
  if (candidates.length > 0 && victimTxIndex >= 1 && victimPoolEdgeSet.size > 0) {
    const frontStart = Math.max(0, victimTxIndex - 2);
    for (let fIdx = victimTxIndex - 1; fIdx >= frontStart && !sandwichFrontrunTxHash; fIdx--) {
      const fTx = block.transactions[fIdx];
      const fHash = String(fTx?.hash ?? "").toLowerCase();
      const fRec = findReceiptInBlock(receipts, fIdx, fHash);
      if (!fRec) continue;
      const fOk = fRec.status === undefined ? true : Number(BigInt(fRec.status)) === 1;
      if (!fOk) continue;
      const fFrom = String(fTx?.from ?? fRec.from ?? "").toLowerCase();
      const fTo = fTx?.to ?? fRec.to ? String(fTx?.to ?? fRec.to).toLowerCase() : null;
      const matchedBack = candidates.find(
        (c) =>
          c.txIndex <= victimTxIndex + 2 &&
          ((fFrom && c.txFrom === fFrom) || (fTo !== null && c.txTo === fTo)),
      );
      if (!matchedBack) continue;
      const fLogs: readonly RawLogLike[] = Array.isArray(fRec.logs) ? fRec.logs : [];
      if (fLogs.length === 0) continue;
      const fEdges = useReadyFacade
        ? await classifyEdges({ readyInputPath: input.readyInputPath, source, logs: fLogs })
        : [...extractPoolResourcesFromLogs(fLogs)];
      if (fEdges.some((id) => victimPoolEdgeSet.has(id))) {
        sandwichFrontrunTxHash = fHash || String(fRec.transactionHash ?? "").toLowerCase();
        sandwichBackrunTxHash = matchedBack.txHash;
      }
    }
  }

  return Object.freeze({
    status: "CANDIDATES",
    reason: null,
    victimBlockNumber,
    victimTxIndex,
    baseFeePerGas,
    winnerTxHash: null,
    winnerTxIndex: null,
    competitorBot: null,
    competitorEoa: null,
    victimPoolEdges,
    candidates: Object.freeze(candidates),
    ...(sandwichFrontrunTxHash ? { sandwichFrontrunTxHash, sandwichBackrunTxHash } : {}),
  });
}

/**
 * Pure post-Stage-1/2 winner selection: picks the first Stage 0 candidate in block
 * order whose triage record is a closed-cycle arbitrage (`cycleClosed && strategyKind !== "EXCLUDED"`).
 */
export function selectShadowArbitrageWinner(input: {
  readonly stage0: ShadowStage0Result;
  readonly triagedCandidates:
    | ReadonlyMap<string, CompetitorTriageRecord>
    | readonly CompetitorTriageRecord[];
}): ShadowWinnerSelection {
  const { stage0 } = input;
  if (stage0.status === "VICTIM_UNMINED_OR_REVERTED") {
    return Object.freeze({
      outcome: "VICTIM_UNMINED_OR_REVERTED",
      reason: stage0.reason,
      winnerRecord: null,
      winnerTxHash: null,
      winnerTxIndex: null,
      competitorBot: null,
      competitorEoa: null,
    });
  }
  if (stage0.status === "WE_WON") {
    return Object.freeze({
      outcome: "WE_WON",
      reason: stage0.reason,
      winnerRecord: null,
      winnerTxHash: stage0.winnerTxHash,
      winnerTxIndex: stage0.winnerTxIndex,
      competitorBot: null,
      competitorEoa: null,
    });
  }
  if (stage0.status === "NO_CANDIDATES") {
    return Object.freeze({
      outcome: "NO_BACKRUNNER_OBSERVED",
      reason: stage0.reason ?? "no_candidate_intersected_victim_pools",
      winnerRecord: null,
      winnerTxHash: null,
      winnerTxIndex: null,
      competitorBot: null,
      competitorEoa: null,
    });
  }

  const byHash =
    input.triagedCandidates instanceof Map
      ? input.triagedCandidates
      : new Map((input.triagedCandidates as readonly CompetitorTriageRecord[]).map((r) => [r.txHash.toLowerCase(), r]));

  for (const cand of stage0.candidates) {
    const rec = byHash.get(cand.txHash.toLowerCase());
    if (rec && rec.cycleClosed && rec.strategyKind !== "EXCLUDED") {
      return Object.freeze({
        outcome: "COMPETITOR_WON",
        reason: stage0.sandwichBackrunTxHash === rec.txHash ? "sandwich_backrun_winner" : null,
        winnerRecord: rec,
        winnerTxHash: rec.txHash,
        winnerTxIndex: rec.txIndex,
        competitorBot: rec.txTo,
        competitorEoa: rec.txFrom,
      });
    }
  }

  if (stage0.sandwichBackrunTxHash) {
    const swRec = byHash.get(stage0.sandwichBackrunTxHash.toLowerCase());
    if (swRec) {
      return Object.freeze({
        outcome: "COMPETITOR_WON",
        reason: "sandwich_backrun_winner",
        winnerRecord: swRec,
        winnerTxHash: swRec.txHash,
        winnerTxIndex: swRec.txIndex,
        competitorBot: swRec.txTo,
        competitorEoa: swRec.txFrom,
      });
    }
  }

  return Object.freeze({
    outcome: "NO_BACKRUNNER_OBSERVED",
    reason: "pool_touched_by_non_arbitrage",
    winnerRecord: null,
    winnerTxHash: null,
    winnerTxIndex: null,
    competitorBot: null,
    competitorEoa: null,
  });
}

/**
 * Attribute why we lost a competitor-won shadow victim opportunity across 5 orthogonal dimensions.
 */
export function classifyShadowLossDimension(
  shadow: Pick<ShadowSubmissionGroup, "minTargetBlock" | "maxTargetBlock" | "bestBidWei" | "bestBidGrossWei" | "bestBidGasUsed">,
  victimBlockNumber: number,
  baseFeePerGas: bigint | string,
  competitorRecord: Pick<
    CompetitorTriageRecord,
    "ethWethGrossWei" | "coinbaseInternalBribeWei" | "priorityFeeCostWei" | "gasUsed"
  > & {
    readonly txHash?: string;
    readonly cycleClosed?: boolean;
    readonly strategyKind?: CompetitorStrategyKind;
    readonly legs?: readonly StaticRouteLegQuery[];
  },
  opts?: {
    readonly catalogPoolStatus?: ReadonlyMap<string, CatalogPoolStatusEntry>;
    readonly competitorIsStrictClosedLoopAtomic?: boolean | null;
  },
): ShadowLossAttribution {
  const baseFee = typeof baseFeePerGas === "bigint" ? baseFeePerGas : BigInt(baseFeePerGas);
  const ourGross = BigInt(shadow.bestBidGrossWei);
  const ourBid = BigInt(shadow.bestBidWei);
  const ourGasUsed = BigInt(shadow.bestBidGasUsed);
  const ourBaseGasCost = ourGasUsed * baseFee;
  const ourMaxAffordableBid = ourGross - ourBaseGasCost;

  const compGross = BigInt(competitorRecord.ethWethGrossWei);
  const compPriorityFee = BigInt(competitorRecord.priorityFeeCostWei);
  const compCoinbaseBribe = BigInt(competitorRecord.coinbaseInternalBribeWei);
  const compBid = compPriorityFee + compCoinbaseBribe;
  const compGasUsed = BigInt(competitorRecord.gasUsed);

  const quarantinedPools: string[] = [];
  if (opts?.catalogPoolStatus && competitorRecord.legs) {
    const seenQ = new Set<string>();
    for (const leg of competitorRecord.legs) {
      const p = leg.pool.toLowerCase();
      if (opts.catalogPoolStatus.get(p)?.quarantined === true && !seenQ.has(p)) {
        seenQ.add(p);
        quarantinedPools.push(p);
      }
    }
  }

  let dimension: ShadowLossDimension;
  if (quarantinedPools.length > 0 && shadow.minTargetBlock <= victimBlockNumber) {
    dimension = "LOSS_QUARANTINED_POOL";
  } else if (shadow.minTargetBlock > victimBlockNumber) {
    dimension = "TARGET_TOO_LATE";
  } else if (ourBid >= compBid) {
    dimension = "OUTBID_BUT_NOT_INCLUDED";
  } else if (ourMaxAffordableBid >= compBid) {
    dimension = "BID_SHARE_TOO_LOW";
  } else if (ourGross * 100n < compGross * 97n || compBid > ourGross) {
    dimension = "ROUTE_OR_SIZING_GAP";
  } else {
    dimension = "GAS_EFFICIENCY_GAP";
  }

  const isAtomic =
    opts?.competitorIsStrictClosedLoopAtomic !== undefined
      ? opts.competitorIsStrictClosedLoopAtomic
      : competitorRecord.cycleClosed !== undefined
        ? Boolean(competitorRecord.cycleClosed && competitorRecord.strategyKind !== "EXCLUDED")
        : null;
  const competitionVerdict = classifyBinaryCompetitionVerdict({
    weWon: false,
    victimMinedBlock: victimBlockNumber,
    ourMinTargetBlock: shadow.minTargetBlock,
    ourMaxTargetBlock: shadow.maxTargetBlock,
    competitorTxHash: competitorRecord.txHash ?? "0xcompetitor",
    competitorIsStrictClosedLoopAtomic: isAtomic,
  });

  return Object.freeze({
    dimension,
    competitionVerdict,
    competitorIsStrictClosedLoopAtomic: isAtomic,
    ...(quarantinedPools.length > 0 ? { quarantinedPools: Object.freeze(quarantinedPools) } : {}),
    victimBlockNumber,
    minTargetBlock: shadow.minTargetBlock,
    maxTargetBlock: shadow.maxTargetBlock,
    baseFeePerGasWei: baseFee.toString(),
    ourGrossWei: ourGross.toString(),
    ourBidWei: ourBid.toString(),
    ourGasUsed: ourGasUsed.toString(),
    ourBaseGasCostWei: ourBaseGasCost.toString(),
    ourMaxAffordableBidWei: ourMaxAffordableBid.toString(),
    compGrossWei: compGross.toString(),
    compBidWei: compBid.toString(),
    compPriorityFeeWei: compPriorityFee.toString(),
    compCoinbaseBribeWei: compCoinbaseBribe.toString(),
    compGasUsed: compGasUsed.toString(),
  });
}
