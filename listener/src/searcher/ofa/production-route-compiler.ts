import "../../adapters/index.js";
import { ethers } from "ethers";
import { compilePlan } from "../../shared/compiler/compiler.js";
import {
  supportsBotVmNativeCoinbaseSweep,
  supportsBotVmV3FastOpcodes,
} from "../../shared/coinbase-bribe.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  canUseRawExecuteCalldata,
  loadBotVmRuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import {
  lowerResolvedPlanToDirectScript,
  type StaticLoweringSimLog,
} from "../../shared/executor/botvm-static-lowering.js";
import type { ResolvedPlanNode } from "../../shared/types/plan.js";
import { createAdapterFamilyExactQuoteCache } from "../adapter-family-exact-quote-cache.js";
import { createEffectiveQuoteSessions } from "../blockscan-effective-mid.js";
import type { StartupQuoteLegSession } from "../blockscan-startup-execution-preflight.js";
import { PinnedRethQuoteBackend } from "../pinned-reth-quote-backend.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import {
  buildStartupBatchItem,
  type CompiledStartupBatchItem,
} from "../simulator/startup-prefix-batch-probe.js";
import {
  compileStartupPrefix,
  type StartupPrefixInput,
  type StartupPrefixLeg,
} from "../simulator/startup-prefix-program.js";
import type { ResolvedPlan } from "../solver/solver.js";
import { buildSqlEdgeLiveProducer } from "../sql-edge-live-producer.js";
import { resolveVerifiedTouchBindingsFromEnvOrReceipt } from "../sql-live-intake.js";
import { createSqlSelectedAuthority } from "../sql-live-selected-authority.js";
import { loadLiveSqlTables } from "../sql-live-tables.js";
import { prepareSqlSourceStartupInputs } from "../sql-startup-price-input.js";
import { startupPriceSessions } from "../sql-startup-price-sessions.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import { blockScanEdgeKey } from "../venues/blockscan-state-capability.js";
import { PRODUCTION_STRICT_VERIFIED_ACTORS } from "../venues/production-verified-actors.js";
import type { ShadowPriceGraph } from "./shadow-price-graph.js";
import type { OfaRouteCompiler, OfaRpcTransport } from "./victim-overlay-evaluator.js";

const WETH_LOWER = ADDR.WETH.toLowerCase();
const DEFAULT_QUOTE_PROBE_WETH = 20_000_000_000_000_000n; // 0.02 WETH reference notional
const MIN_NON_DUST_FLASH_WETH = 10_000_000_000_000_000n; // 0.01 WETH minimum non-dust threshold
const FUNDING_REFRESH_INTERVAL_BLOCKS = 50;
/** Multi-RPC router-wrapper families that require ~200ms+ on-chain strict-exec preparation when cold. */
const SLOW_MULTI_RPC_WRAPPER_SELECTORS: ReadonlySet<string> = new Set(["0x5c38449e"]);

export interface CycleFlashRotationCandidate {
  readonly rotatedEdgeIds: readonly string[];
  readonly flashToken: string;
  readonly maxFlashAmount: bigint;
  readonly maxFlashAmountWeth: bigint;
}

export interface ProductionOfaRouteCompilerOptions {
  readonly graph: ShadowPriceGraph;
  readonly getFundingSession: () => StrictProductionRuntimeSession | undefined;
  readonly getLegSession: (edge: TokenEdge) => StartupQuoteLegSession | undefined;
  readonly prepareLegIds?: (edgeIds: ReadonlySet<string>, signal?: AbortSignal) => Promise<void>;
  readonly isFastLegReady?: (edgeId: string) => boolean;
  readonly onAdvanceHeadSource?: (source: CanonicalSource) => void;
  readonly simulator?: EthSimulateV1Simulator;
  readonly tokenEdgeById: ReadonlyMap<string, TokenEdge>;
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly executorRuntimeCode?: string;
  readonly preferRawEntry?: boolean;
  readonly quoteProbeWeth?: bigint;
  readonly supportedFundingTokens?: readonly string[];
}

/**
 * Production OfaRouteCompiler backed directly by StrictProductionRuntimeRoot +
 * startupPriceSessions (0-RPC static trials + lazy on-demand strict authority) +
 * shared EthSimulateV1Simulator + BotVM v3 compiler (compilePlan / compileStartupPrefix / static lowering).
 */
export class ProductionOfaRouteCompiler implements OfaRouteCompiler {
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly executorRuntimeCode?: string;
  readonly preferRawEntry: boolean;
  readonly supportedFundingTokens: readonly string[];
  readonly nativeCoinbaseSweepSupported: boolean;
  readonly fastV3SweepSupported: boolean;
  readonly simulator?: EthSimulateV1Simulator;
  private readonly quoteProbeWeth: bigint;
  // Never store permanent `null` entries in `legCache` so transient RPC/authority hiccups cannot poison legs.
  private readonly legCache = new Map<string, { tokenIn: string; tokenOut: string; program: string }>();
  private readonly wethPrefixCache = new Map<string, readonly string[] | null>();
  private wethPrefixIndex: {
    readonly wethToToken: Map<string, Array<{ edgeId: string; instanceKey: string; out: bigint; inp: bigint; fast: boolean }>>;
    readonly inToToken: Map<string, Array<{ edgeId: string; instanceKey: string; tokenIn: string; out: bigint; inp: bigint; fast: boolean }>>;
  } | null = null;
  private compileErrorWarnCount = 0;

  constructor(private readonly opts: ProductionOfaRouteCompilerOptions) {
    this.executorAddress = opts.executorAddress;
    this.ownerAddress = opts.ownerAddress;
    this.executorRuntimeCode = opts.executorRuntimeCode;
    this.preferRawEntry = opts.preferRawEntry ?? true;
    this.quoteProbeWeth = opts.quoteProbeWeth ?? DEFAULT_QUOTE_PROBE_WETH;
    this.supportedFundingTokens = opts.supportedFundingTokens?.length
      ? [...opts.supportedFundingTokens]
      : [WETH_LOWER];
    this.nativeCoinbaseSweepSupported = supportsBotVmNativeCoinbaseSweep(opts.executorRuntimeCode);
    this.fastV3SweepSupported = supportsBotVmV3FastOpcodes(opts.executorRuntimeCode);
    this.simulator = opts.simulator;
  }

  clearCaches(): void {
    this.legCache.clear();
    this.wethPrefixCache.clear();
    this.wethPrefixIndex = null;
  }

  /** Fast (`0 ms`) per-block source rotation hook; triggers lazy backend rotation & periodic async funding refresh. */
  advanceHeadSource(source: CanonicalSource): void {
    this.opts.onAdvanceHeadSource?.(source);
  }

  /**
   * True if `edgeId` can be compiled without triggering slow multi-RPC wrapper preparation
   * (either already prepared in memory, or a standard `direct-0rpc` pool family).
   */
  isEdgeFastReady(edgeId: string): boolean {
    const shadow = this.opts.graph.getEdge(edgeId);
    if (!shadow || shadow.leavesStandingPosition) return false;
    const isSlowUnprepared = (id: string, selector?: string): boolean => {
      const sel = (selector ?? this.opts.graph.getEdge(id)?.selector ?? "").toLowerCase();
      if (!SLOW_MULTI_RPC_WRAPPER_SELECTORS.has(sel)) return false;
      return this.opts.isFastLegReady ? !this.opts.isFastLegReady(id) : false;
    };
    if (isSlowUnprepared(edgeId, shadow.selector)) return false;
    if (shadow.tokenIn !== WETH_LOWER) {
      const prefix = this.findWethPrefix(shadow.tokenIn, shadow.instanceKey);
      if (prefix) {
        for (const pid of prefix) {
          if (isSlowUnprepared(pid)) return false;
        }
      }
    }
    return true;
  }

  async prepareEdges(edgeIds: readonly string[], signal?: AbortSignal): Promise<void> {
    if (!this.opts.prepareLegIds || edgeIds.length === 0) return;
    if (signal?.aborted) return;
    const needed = new Set<string>();
    for (const eid of edgeIds) {
      if (!this.opts.tokenEdgeById.has(eid)) continue;
      const shadow = this.opts.graph.getEdge(eid);
      if (shadow?.leavesStandingPosition) continue;
      if (!this.opts.isFastLegReady?.(eid)) {
        needed.add(eid);
      }
      if (shadow && shadow.tokenIn !== WETH_LOWER) {
        const prefix = this.findWethPrefix(shadow.tokenIn, shadow.instanceKey);
        if (prefix) {
          for (const pid of prefix) {
            if (!this.opts.isFastLegReady?.(pid)) {
              needed.add(pid);
            }
          }
        }
      }
    }
    if (needed.size === 0) return;
    try {
      await this.opts.prepareLegIds(needed, signal);
    } catch {
      // Partial preparation failures degrade gracefully per-leg without poisoning legCache.
    }
  }

  private compileLeg(
    edgeId: string,
  ): { tokenIn: string; tokenOut: string; program: string; instanceKey: string } | null {
    const tokenEdge = this.opts.tokenEdgeById.get(edgeId);
    const shadow = this.opts.graph.getEdge(edgeId);
    if (!tokenEdge || !shadow) return null;
    const variantId = this.opts.graph.getQuote(edgeId)?.variantId ?? shadow.variantId;
    const cacheKey = `${edgeId}\u001f${variantId ?? ""}`;
    const cached = this.legCache.get(cacheKey);
    if (cached !== undefined) {
      return { ...cached, instanceKey: shadow.instanceKey };
    }

    const legSession = this.opts.getLegSession(tokenEdge);
    if (!legSession) return null;

    const candidates: Array<string | undefined> = [];
    if (variantId) candidates.push(variantId);
    let availableVariants: readonly string[] | undefined;
    try {
      availableVariants = legSession.executionVariantIds?.(tokenEdge);
    } catch {
      availableVariants = undefined;
    }
    if (availableVariants && availableVariants.length > 0) {
      for (const v of availableVariants) {
        if (!candidates.includes(v)) candidates.push(v);
      }
    }
    if (candidates.length === 0) candidates.push(undefined);

    for (const vId of candidates) {
      try {
        if (
          vId !== undefined &&
          legSession.ownsExecutionVariant &&
          !legSession.ownsExecutionVariant(tokenEdge, vId)
        ) {
          continue;
        }
        const built = legSession.buildRuntimeAmountLeg({
          edge: tokenEdge,
          executor: this.executorAddress,
          runtimeEvidence: [],
          ...(vId !== undefined ? { variantId: vId } : {}),
        });
        if (built) {
          const entry = {
            tokenIn: tokenEdge.tokenIn,
            tokenOut: tokenEdge.tokenOut,
            program: built.program,
          };
          if (this.legCache.size >= 32_768) this.legCache.clear();
          this.legCache.set(cacheKey, entry);
          return { ...entry, instanceKey: shadow.instanceKey };
        }
      } catch {
        // Try next available variant cleanly without negative-caching.
      }
    }

    return null;
  }

  /**
   * Builds an O(E) one-time top-K index of WETH->token and mid->token quoted edges so every
   * subsequent `findWethPrefix(targetToken, excludedInstanceKey)` runs in O(1) (~0.001 ms)
   * instead of re-scanning all 155k edges per lookup.
   */
  private ensureWethPrefixIndex() {
    if (this.wethPrefixIndex) return this.wethPrefixIndex;
    type WethHop = { edgeId: string; instanceKey: string; out: bigint; inp: bigint; fast: boolean };
    type SecondHop = { edgeId: string; instanceKey: string; tokenIn: string; out: bigint; inp: bigint; fast: boolean };

    const wethToToken = new Map<string, WethHop[]>();
    const inToToken = new Map<string, SecondHop[]>();
    const isBetter = (a: { out: bigint; inp: bigint }, b: { out: bigint; inp: bigint }) => a.out * b.inp > b.out * a.inp;

    const insertTop = <T extends { instanceKey: string; out: bigint; inp: bigint; fast: boolean }>(
      list: T[],
      cand: T,
      maxPerGroup: number,
    ) => {
      const sameInst = list.findIndex((x) => x.instanceKey === cand.instanceKey);
      if (sameInst !== -1) {
        if ((cand.fast && !list[sameInst]!.fast) || (cand.fast === list[sameInst]!.fast && isBetter(cand, list[sameInst]!))) {
          list[sameInst] = cand;
        }
        return;
      }
      list.push(cand);
      if (list.length > maxPerGroup) {
        list.sort((a, b) => {
          if (a.fast !== b.fast) return a.fast ? -1 : 1;
          return isBetter(a, b) ? -1 : isBetter(b, a) ? 1 : 0;
        });
        list.length = maxPerGroup;
      }
    };

    for (const [eid, te] of this.opts.tokenEdgeById) {
      const sh = this.opts.graph.getEdge(eid);
      const q = this.opts.graph.getQuote(eid);
      if (!sh || !q || sh.leavesStandingPosition) continue;
      const tIn = te.tokenIn.toLowerCase();
      const tOut = te.tokenOut.toLowerCase();
      if (tIn === tOut) continue;
      const fast =
        !SLOW_MULTI_RPC_WRAPPER_SELECTORS.has(sh.selector.toLowerCase()) ||
        (this.opts.isFastLegReady ? this.opts.isFastLegReady(eid) : true);
      if (tIn === WETH_LOWER) {
        let bucket = wethToToken.get(tOut);
        if (!bucket) {
          bucket = [];
          wethToToken.set(tOut, bucket);
        }
        insertTop(bucket, { edgeId: eid, instanceKey: sh.instanceKey, out: q.amountOut, inp: q.amountIn, fast }, 4);
      } else if (tOut !== WETH_LOWER) {
        let bucket = inToToken.get(tOut);
        if (!bucket) {
          bucket = [];
          inToToken.set(tOut, bucket);
        }
        insertTop(
          bucket,
          { edgeId: eid, instanceKey: sh.instanceKey, tokenIn: tIn, out: q.amountOut, inp: q.amountIn, fast },
          6,
        );
      }
    }

    for (const list of wethToToken.values()) {
      list.sort((a, b) => {
        if (a.fast !== b.fast) return a.fast ? -1 : 1;
        return isBetter(a, b) ? -1 : isBetter(b, a) ? 1 : 0;
      });
    }
    this.wethPrefixIndex = { wethToToken, inToToken };
    return this.wethPrefixIndex;
  }

  /**
   * Finds a short quoted 1-hop or 2-hop prefix path from WETH to `targetToken`
   * avoiding `excludedInstanceKey` in O(1) time, preferring 0-RPC fast-ready legs.
   */
  private findWethPrefix(targetToken: string, excludedInstanceKey: string): readonly string[] | null {
    const tok = targetToken.toLowerCase();
    if (tok === WETH_LOWER) return [];
    const cacheKey = `${tok}:${excludedInstanceKey}`;
    const cached = this.wethPrefixCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const { wethToToken, inToToken } = this.ensureWethPrefixIndex();
    let result: readonly string[] | null = null;

    const hop1List = wethToToken.get(tok);
    if (hop1List) {
      for (const h1 of hop1List) {
        if (h1.instanceKey !== excludedInstanceKey) {
          result = [h1.edgeId];
          break;
        }
      }
    }

    if (!result) {
      const hop2List = inToToken.get(tok);
      if (hop2List) {
        let best2Hop: { ids: [string, string]; num: bigint; den: bigint; bothFast: boolean } | null = null;
        for (const hop2 of hop2List) {
          if (hop2.instanceKey === excludedInstanceKey) continue;
          const midHop1List = wethToToken.get(hop2.tokenIn);
          if (!midHop1List) continue;
          for (const hop1 of midHop1List) {
            if (hop1.instanceKey === excludedInstanceKey || hop1.instanceKey === hop2.instanceKey) continue;
            const num = hop1.out * hop2.out;
            const den = hop1.inp * hop2.inp;
            const bothFast = hop1.fast && hop2.fast;
            if (
              !best2Hop ||
              (bothFast && !best2Hop.bothFast) ||
              (bothFast === best2Hop.bothFast && num * best2Hop.den > best2Hop.num * den)
            ) {
              best2Hop = { ids: [hop1.edgeId, hop2.edgeId], num, den, bothFast };
            }
            break;
          }
        }
        if (best2Hop) result = best2Hop.ids;
      }
    }

    if (this.wethPrefixCache.size >= 8192) this.wethPrefixCache.clear();
    this.wethPrefixCache.set(cacheKey, result);
    return result;
  }

  compileStartupPrefixInput(edgeId: string): StartupPrefixInput | null {
    const shadow = this.opts.graph.getEdge(edgeId);
    if (!shadow) return null;

    const targetLeg = this.compileLeg(edgeId);
    if (!targetLeg) return null;

    const prefixEdgeIds = this.findWethPrefix(shadow.tokenIn, shadow.instanceKey);
    if (prefixEdgeIds === null) return null;

    const legs: StartupPrefixLeg[] = [];
    for (const pid of prefixEdgeIds) {
      const pLeg = this.compileLeg(pid);
      if (!pLeg) return null;
      legs.push({ tokenIn: pLeg.tokenIn, tokenOut: pLeg.tokenOut, program: pLeg.program });
    }
    legs.push({ tokenIn: targetLeg.tokenIn, tokenOut: targetLeg.tokenOut, program: targetLeg.program });

    return {
      amount: this.quoteProbeWeth,
      legs,
    };
  }

  compileQuoteProbeItem(edgeId: string): CompiledStartupBatchItem | null {
    const input = this.compileStartupPrefixInput(edgeId);
    if (!input) return null;
    try {
      const compiled = compileStartupPrefix(input, this.executorAddress);
      return buildStartupBatchItem(compiled, this.preferRawEntry);
    } catch {
      return null;
    }
  }

  private nonConflictingFundingChoices(
    asset: string,
    amount: bigint | undefined,
    usedInstances: ReadonlySet<string>,
    usedPools: ReadonlySet<string>,
  ) {
    const fundingSession = this.opts.getFundingSession();
    if (!fundingSession) return [];
    return fundingSession.fundingChoices(asset, amount).filter((choice) => {
      if (!choice.liquidityResourceKey) return true;
      const rk = choice.liquidityResourceKey.toLowerCase();
      if (usedInstances.has(rk) || usedPools.has(rk)) return false;
      for (const p of usedPools) {
        if (rk.includes(p)) return false;
      }
      return true;
    });
  }

  private resolveMaxNonConflictingBorrow(
    asset: string,
    usedInstances: ReadonlySet<string>,
    usedPools: ReadonlySet<string>,
  ): bigint {
    const fundingSession = this.opts.getFundingSession();
    if (!fundingSession) return 0n;
    const anyChoices = this.nonConflictingFundingChoices(asset, undefined, usedInstances, usedPools);
    if (anyChoices.length === 0) return 0n;
    const topMax = fundingSession.fundingLiquidityView().borrowable(asset);
    if (topMax <= 0n) return 0n;
    if (this.nonConflictingFundingChoices(asset, topMax, usedInstances, usedPools).length > 0) {
      return topMax;
    }
    let lo = 1n;
    let hi = topMax;
    if (this.nonConflictingFundingChoices(asset, 1n, usedInstances, usedPools).length === 0) {
      return 0n;
    }
    while (lo < hi) {
      const mid = (lo + hi + 1n) >> 1n;
      if (this.nonConflictingFundingChoices(asset, mid, usedInstances, usedPools).length > 0) {
        lo = mid;
      } else {
        hi = mid - 1n;
      }
    }
    return lo;
  }

  /**
   * Evaluates all vertices of a closed cycle and returns up to Top-3 non-conflicting
   * flashloan start rotations:
   *   1. Prefers canonical WETH when WETH is on the cycle with non-dust depth (>= 0.01 WETH),
   *      unlocking self-funded BotVM v3 `0x12` Fast WETH Sweep (`priorityFee = 0`).
   *   2. Ranks all remaining borrowable vertices across the 212 `funding.json` assets
   *      descending by live `maxFlashAmountWeth`, filtering out `< 0.01 WETH` dust pools
   *      whenever a deeper vertex exists.
   */
  resolveCycleFlashRotations(
    edgeIds: readonly string[],
    maxRotations = 3,
  ): readonly CycleFlashRotationCandidate[] {
    if (edgeIds.length < 2) return [];
    const edges = edgeIds.map((eid) => this.opts.graph.getEdge(eid));
    if (edges.some((e) => !e || e.leavesStandingPosition)) return [];
    const usedInstances = new Set<string>();
    const usedPools = new Set<string>();
    for (const e of edges) {
      usedInstances.add(e!.instanceKey.toLowerCase());
      usedPools.add(e!.poolAddress.toLowerCase());
    }

    for (let i = 0; i < edges.length; i++) {
      const cur = edges[i]!;
      const next = edges[(i + 1) % edges.length]!;
      if (cur.tokenOut.toLowerCase() !== next.tokenIn.toLowerCase()) return [];
    }

    const candidates: CycleFlashRotationCandidate[] = [];
    const seenStartTokens = new Set<string>();
    for (let i = 0; i < edges.length; i++) {
      const tok = edges[i]!.tokenIn.toLowerCase();
      if (seenStartTokens.has(tok)) continue;
      seenStartTokens.add(tok);
      const maxFlashAmount = this.resolveMaxNonConflictingBorrow(tok, usedInstances, usedPools);
      if (maxFlashAmount <= 0n) continue;
      const valuedWeth =
        tok === WETH_LOWER
          ? maxFlashAmount
          : this.opts.graph.valueTokenInWeth(tok, maxFlashAmount);
      if (valuedWeth === null || valuedWeth <= 0n) continue;
      candidates.push({
        rotatedEdgeIds: i === 0 ? [...edgeIds] : [...edgeIds.slice(i), ...edgeIds.slice(0, i)],
        flashToken: tok === WETH_LOWER ? ADDR.WETH : tok,
        maxFlashAmount,
        maxFlashAmountWeth: valuedWeth,
      });
    }

    if (candidates.length === 0) return [];
    const nonDust = candidates.filter((c) => c.maxFlashAmountWeth >= MIN_NON_DUST_FLASH_WETH);
    const pool = nonDust.length > 0 ? nonDust : candidates;

    pool.sort((a, b) => {
      const aIsWeth = a.flashToken.toLowerCase() === WETH_LOWER;
      const bIsWeth = b.flashToken.toLowerCase() === WETH_LOWER;
      if (aIsWeth !== bIsWeth) return aIsWeth ? -1 : 1;
      if (b.maxFlashAmountWeth !== a.maxFlashAmountWeth) {
        return b.maxFlashAmountWeth > a.maxFlashAmountWeth ? 1 : -1;
      }
      return 0;
    });

    return pool.slice(0, Math.max(1, maxRotations));
  }

  resolveCycleFlashRotation(
    edgeIds: readonly string[],
  ): {
    readonly rotatedEdgeIds: readonly string[];
    readonly flashToken: string;
    readonly maxFlashAmount?: bigint;
    readonly maxFlashAmountWeth?: bigint;
  } | null {
    return this.resolveCycleFlashRotations(edgeIds, 1)[0] ?? null;
  }

  compileCycleExecution(input: {
    readonly edgeIds: readonly string[];
    readonly amountInWeth: bigint;
    readonly amountIn?: bigint;
    readonly sourceBlock: number;
    readonly sourceBlockHash: string;
    readonly alreadyRotated?: boolean;
  }): {
    readonly executeCalldataHex: string;
    readonly profitToken: string;
    readonly rotatedEdgeIds: readonly string[];
    readonly maxFlashAmount: bigint;
    readonly maxFlashAmountWeth?: bigint;
    readonly plan: ResolvedPlan;
    readonly leavesStandingPosition: boolean;
  } | null {
    const fundingSession = this.opts.getFundingSession();
    if (!fundingSession || input.edgeIds.length < 2) return null;

    let targetEdgeIds: readonly string[] = input.edgeIds;
    let maxFlashAmount = 0n;
    let maxFlashAmountWeth: bigint | undefined;

    if (!input.alreadyRotated) {
      const rotations = this.resolveCycleFlashRotations(input.edgeIds, 3);
      if (rotations.length === 0) return null;
      // Pick the first rotation whose maxFlashAmount covers the requested notional (or the deepest rotation).
      let selected = rotations[0]!;
      for (const rot of rotations) {
        const reqAmt =
          input.amountIn !== undefined && rot === rotations[0]
            ? input.amountIn
            : rot.flashToken.toLowerCase() === WETH_LOWER
              ? input.amountInWeth
              : (this.opts.graph.wethToTokenAmount(rot.flashToken, input.amountInWeth) ?? 0n);
        if (reqAmt > 0n && rot.maxFlashAmount >= reqAmt) {
          selected = rot;
          break;
        }
      }
      targetEdgeIds = selected.rotatedEdgeIds;
      maxFlashAmount = selected.maxFlashAmount;
      maxFlashAmountWeth = selected.maxFlashAmountWeth;
    }

    const runtimeLegs: Array<{ tokenIn: string; tokenOut: string; program: string }> = [];
    const usedInstances = new Set<string>();
    const usedPools = new Set<string>();
    let leavesStandingPosition = false;

    for (const eid of targetEdgeIds) {
      const leg = this.compileLeg(eid);
      const shadow = this.opts.graph.getEdge(eid);
      if (!leg || !shadow) return null;
      if (shadow.leavesStandingPosition) leavesStandingPosition = true;
      runtimeLegs.push({ tokenIn: leg.tokenIn, tokenOut: leg.tokenOut, program: leg.program });
      usedInstances.add(shadow.instanceKey.toLowerCase());
      usedPools.add(shadow.poolAddress.toLowerCase());
    }

    const flashToken = runtimeLegs[0]!.tokenIn;
    if (runtimeLegs[runtimeLegs.length - 1]!.tokenOut.toLowerCase() !== flashToken.toLowerCase()) {
      return null;
    }

    if (maxFlashAmount <= 0n) {
      maxFlashAmount = this.resolveMaxNonConflictingBorrow(flashToken, usedInstances, usedPools);
      maxFlashAmountWeth =
        flashToken.toLowerCase() === WETH_LOWER
          ? maxFlashAmount
          : (this.opts.graph.valueTokenInWeth(flashToken, maxFlashAmount) ?? undefined);
    }

    const amountIn =
      input.amountIn ??
      (flashToken.toLowerCase() === WETH_LOWER
        ? input.amountInWeth
        : (this.opts.graph.wethToTokenAmount(flashToken, input.amountInWeth) ?? 0n));
    if (amountIn <= 0n || amountIn > maxFlashAmount) return null;

    const fundingChoices = this.nonConflictingFundingChoices(
      flashToken,
      amountIn,
      usedInstances,
      usedPools,
    );
    const chosen = fundingChoices[0];
    if (!chosen) return null;

    try {
      const root = fundingSession.buildFundingRoot({
        actionAdapterId: chosen.actionAdapterId,
        fundingId: chosen.fundingId,
        asset: flashToken,
        amount: amountIn,
        minProfit: 1n,
        children: [
          {
            adapterId: "runtime-amount-flow",
            target: this.executorAddress,
            tokenIn: flashToken,
            tokenOut: flashToken,
            amount: amountIn,
            params: {
              legs: JSON.stringify(runtimeLegs),
              quoteToleranceRawUnits: 0n,
              minimumReturn: amountIn + 1n,
            },
            children: [],
          },
        ],
      });

      const scriptBytes = compilePlan(root, this.executorAddress);
      const executeCalldataHex =
        this.preferRawEntry && canUseRawExecuteCalldata(scriptBytes)
          ? buildRawExecuteCalldata(scriptBytes)
          : buildExecuteCalldata(scriptBytes);

      const plan: ResolvedPlan = {
        root,
        netProfit: 0n,
        profitToken: flashToken,
        flashAmount: amountIn,
        templateName: `ofa:${chosen.actionAdapterId}`,
      };

      return {
        executeCalldataHex,
        profitToken: flashToken,
        rotatedEdgeIds: targetEdgeIds,
        maxFlashAmount,
        ...(maxFlashAmountWeth !== undefined ? { maxFlashAmountWeth } : {}),
        plan,
        leavesStandingPosition,
      };
    } catch (err) {
      if (this.compileErrorWarnCount < 5) {
        this.compileErrorWarnCount++;
        console.warn(
          `[ofa/compiler] compileCycleExecution failed (flash=${flashToken.slice(0, 10)}): ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return null;
    }
  }

  /** Optional post-simulation static lowering using verified execution logs. */
  tryLowerWithLogs(input: {
    readonly root: ResolvedPlanNode;
    readonly compiledRootScript: Uint8Array;
    readonly netProfit: bigint;
    readonly logs: readonly StaticLoweringSimLog[];
    readonly warmAllowances?: ReadonlySet<string>;
  }): string | null {
    const lowered = lowerResolvedPlanToDirectScript({
      root: input.root,
      compiledRootScript: input.compiledRootScript,
      executor: this.executorAddress,
      netProfit: input.netProfit,
      logs: input.logs,
      ...(input.warmAllowances ? { warmAllowances: input.warmAllowances } : {}),
    });
    if (!lowered || lowered.script.length >= input.compiledRootScript.length) return null;
    return this.preferRawEntry && canUseRawExecuteCalldata(lowered.script)
      ? buildRawExecuteCalldata(lowered.script)
      : buildExecuteCalldata(lowered.script);
  }
}

export interface OpenedProductionOfaCompiler {
  readonly compiler: ProductionOfaRouteCompiler;
  readonly simulator: EthSimulateV1Simulator;
  readonly nativeCoinbaseSweepSupported: boolean;
  readonly fastV3SweepSupported: boolean;
  readonly extraTouchBindingsCount: number;
  readonly wethFundingChoicesCount: number;
  readonly supportedFundingTokensCount: number;
  readonly graphEdgeCount: number;
  readonly trialLegCount: number;
  readonly initMs: number;
}

/**
 * Fast production bootstrap (~2-4s, 0 full-graph identity RPCs):
 * Loads the acceptance `sql-live-input.json` + `funding.json` + verified `touchBindings`,
 * initializes `StrictProductionRuntimeRoot` + 0-RPC `startupPriceSessions` + dynamic-source
 * lazy strict authority + 212-asset flashloan session + shared `EthSimulateV1Simulator` (BotVM v3).
 */
export async function openProductionOfaRouteCompiler(input: {
  readonly graph: ShadowPriceGraph;
  readonly sqlInputPath: string;
  readonly sqlInputSha256: string;
  readonly receiptPath?: string;
  readonly rpcUrl: string;
  readonly rpc: OfaRpcTransport;
  readonly source: CanonicalSource;
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly dryRun?: boolean;
  readonly rpcConcurrency?: number;
  readonly preferRawEntry?: boolean;
  readonly signal?: AbortSignal;
}): Promise<OpenedProductionOfaCompiler> {
  const t0 = performance.now();
  const signal = input.signal ?? new AbortController().signal;
  const bootSource: CanonicalSource = {
    number: input.source.number,
    hash: input.source.hash,
    generation: input.source.generation,
  };
  let currentSource: CanonicalSource = bootSource;

  const execId = {
    chainId: 1,
    executor: input.executorAddress.toLowerCase(),
    transactionOrigin: input.ownerAddress.toLowerCase(),
  };

  const { manifest, edges, fundingAssets, fundingTableSha256 } = await loadLiveSqlTables(
    input.sqlInputPath,
    input.sqlInputSha256,
  );

  let touchBindings: ReturnType<typeof resolveVerifiedTouchBindingsFromEnvOrReceipt>;
  try {
    touchBindings = resolveVerifiedTouchBindingsFromEnvOrReceipt({
      receiptPath: input.receiptPath,
      enforceSourceEdgesSha256: manifest.edgeSha256,
    });
  } catch {
    touchBindings = undefined;
  }

  if (touchBindings?.sqlExtraPoolTouches.size) {
    input.graph.registerExtraPoolTouches(touchBindings.sqlExtraPoolTouches);
  }
  const extraTouchBindingsCount = input.graph.extraTouchBindingsCount;

  const prep = await prepareSqlSourceStartupInputs({
    edges,
    source: bootSource,
    executor: execId.executor,
    transactionOrigin: execId.transactionOrigin,
    signal,
    concurrency: 64,
  });

  const prod = buildSqlEdgeLiveProducer({
    source: bootSource,
    edges,
    swapTableSha256: manifest.edgeSha256,
    fundingAssets,
    fundingTableSha256,
    currentHead: bootSource.number,
    materialized: prep.materialized,
    unavailable: prep.unavailable,
    trialMarkets: prep.markets,
    ...(touchBindings ? { touchBindings } : {}),
  });

  const scheduler = new RethTransportScheduler({
    capacity: Math.max(4, input.rpcConcurrency ?? 12),
    producerReserved: 1,
  });

  const createPinnedBackend = (blockHash: string) =>
    new PinnedRethQuoteBackend(input.rpcUrl, blockHash, {
      transportScheduler: scheduler,
      transportLane: "producer-bulk",
      allowSingleCallFallback: false,
      maxBatchSize: 64,
      maxConcurrentBatches: 12,
      retryRpcThrottle: true,
    });

  let activeBackendHash = currentSource.hash;
  let exactBackend = createPinnedBackend(activeBackendHash);
  const ensureCurrentBackend = (): PinnedRethQuoteBackend => {
    if (activeBackendHash.toLowerCase() !== currentSource.hash.toLowerCase()) {
      const old = exactBackend;
      activeBackendHash = currentSource.hash;
      exactBackend = createPinnedBackend(activeBackendHash);
      void old.closeAndDrain().catch(() => {});
    }
    return exactBackend;
  };

  const providerRead = {
    async getCode(addr: string): Promise<string> {
      const r = await input.rpc.postSingle({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getCode",
        params: [addr, currentSource.hash],
      });
      return typeof r.result === "string" ? r.result : "0x";
    },
    async getStorage(addr: string, slot: string): Promise<string> {
      const r = await input.rpc.postSingle({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getStorageAt",
        params: [addr, slot, currentSource.hash],
      });
      return typeof r.result === "string" ? r.result : "0x" + "00".repeat(32);
    },
    async call(tx: { to: string; data: string }): Promise<string> {
      return ensureCurrentBackend().call({ to: tx.to, data: tx.data });
    },
  };

  const selectedAuthority = createSqlSelectedAuthority({
    edges,
    fundingAssets,
    swapTableSha256: manifest.edgeSha256,
    fundingTableSha256,
    executionIdentity: execId,
    rpcUrl: input.rpcUrl,
    scheduler,
    signal,
    candidateMarkets: prep.markets,
    ...(touchBindings ? { touchBindings } : {}),
  });

  const exactQuoteCache = createAdapterFamilyExactQuoteCache();
  const makeRuntime = () =>
    createStrictCentralAdapterRuntime({
      ...execId,
      verifiedActors: PRODUCTION_STRICT_VERIFIED_ACTORS,
      exactQuoteCache,
      generationFence: { assertCurrent() {} },
      exactCallBackend: ensureCurrentBackend(),
      transportScheduler: scheduler,
      provider: providerRead,
    });

  const allFundingTokenSet = new Set<string>([WETH_LOWER]);
  for (const fa of fundingAssets) {
    if (typeof fa.asset === "string" && /^0x[0-9a-f]{40}$/i.test(fa.asset)) {
      allFundingTokenSet.add(fa.asset.toLowerCase());
    }
  }
  const allFundingAssets = [...allFundingTokenSet];

  let fundingSession = await prod.runtimeRoot.createSession({
    source: currentSource,
    kind: "exact",
    requiredEdgeIds: new Set<string>(),
    fundingAssets: allFundingAssets,
    runtime: makeRuntime(),
  });
  let lastFundingRefreshBlock = currentSource.number;
  let fundingRefreshInFlight = false;

  const maybeRefreshFundingInBackground = (nextSource: CanonicalSource): void => {
    if (fundingRefreshInFlight) return;
    if (nextSource.number < bootSource.number) return;
    if (nextSource.number - lastFundingRefreshBlock < FUNDING_REFRESH_INTERVAL_BLOCKS) return;
    fundingRefreshInFlight = true;
    const refreshSource: CanonicalSource = {
      number: nextSource.number,
      hash: nextSource.hash,
      generation: Math.max(bootSource.generation, nextSource.generation),
    };
    void prod.runtimeRoot
      .createSession({
        source: refreshSource,
        kind: "exact",
        requiredEdgeIds: new Set<string>(),
        fundingAssets: allFundingAssets,
        runtime: makeRuntime(),
      })
      .then((fresh) => {
        fundingSession = fresh;
        lastFundingRefreshBlock = refreshSource.number;
      })
      .catch(() => {
        // Retain last verified fundingSession on transient RPC timeout.
      })
      .finally(() => {
        fundingRefreshInFlight = false;
      });
  };

  const supportedFundingTokens: string[] = [];
  for (const tok of allFundingAssets) {
    if (fundingSession.fundingChoices(tok).length > 0) {
      supportedFundingTokens.push(tok);
    }
  }
  if (supportedFundingTokens.length === 0) supportedFundingTokens.push(WETH_LOWER);
  input.graph.setDefaultFundingTokens(supportedFundingTokens);

  const strictQuotes = createEffectiveQuoteSessions(async (requiredEdgeIds) => {
    const authSource: CanonicalSource =
      currentSource.number >= bootSource.number
        ? {
            number: currentSource.number,
            hash: currentSource.hash,
            generation: Math.max(bootSource.generation, currentSource.generation),
          }
        : bootSource;
    const root = await selectedAuthority({
      purpose: "startup-price",
      source: authSource,
      requiredEdgeIds,
    });
    return (root ?? prod.runtimeRoot).createSession({
      source: authSource,
      kind: "exact",
      requiredEdgeIds,
      fundingAssets: [],
      runtime: makeRuntime(),
    });
  });

  const sessions = startupPriceSessions({
    source: bootSource,
    executor: execId.executor,
    trials: prep.trials,
    strict: strictQuotes,
  });

  const tokenEdgeById = new Map<string, TokenEdge>();
  for (const edge of prod.graph) {
    tokenEdgeById.set(blockScanEdgeKey(edge), edge);
  }

  // Prefer the exact deployed on-chain BotVM bytecode (e.g. BotVM v3 0xfF09D458...) so dry-run,
  // live, and parity audits never depend on a local `out/BotVM.sol/BotVM.json` build artifact
  // and always match the exact deployed contract opcodes (0x10 / 0x11 / 0x12).
  let runtimeCodeImage: { readonly code: string; readonly keccak256: string };
  const onChainBotCode = await providerRead.getCode(input.executorAddress).catch(() => "0x");
  if (typeof onChainBotCode === "string" && onChainBotCode.startsWith("0x") && onChainBotCode.length > 200) {
    const code = onChainBotCode.toLowerCase();
    runtimeCodeImage = Object.freeze({ code, keccak256: ethers.keccak256(code) });
  } else {
    runtimeCodeImage = loadBotVmRuntimeCode(input.ownerAddress);
  }
  const executorRuntimeCode = runtimeCodeImage.code;
  const preferRawEntry = input.preferRawEntry ?? true;
  const isDryRun = input.dryRun ?? true;
  const simulator = new EthSimulateV1Simulator(
    input.rpcUrl,
    input.executorAddress,
    input.ownerAddress,
    isDryRun ? runtimeCodeImage : undefined,
    preferRawEntry,
    isDryRun ? undefined : runtimeCodeImage,
    {
      solverBatchProbe: true,
      staticLowering: true,
    },
  );

  const preparedStrictIds = new Set<string>();
  const compiler = new ProductionOfaRouteCompiler({
    graph: input.graph,
    getFundingSession: () => fundingSession,
    getLegSession: (edge) => sessions.sessionFor(edge),
    prepareLegIds: async (ids) => {
      await sessions.prepareQuote(ids);
      for (const id of ids) preparedStrictIds.add(id);
    },
    isFastLegReady: (id) => prep.trials.ids.has(id) || preparedStrictIds.has(id),
    onAdvanceHeadSource: (nextSource) => {
      currentSource = nextSource;
      maybeRefreshFundingInBackground(nextSource);
    },
    simulator,
    tokenEdgeById,
    executorAddress: input.executorAddress,
    ownerAddress: input.ownerAddress,
    executorRuntimeCode,
    preferRawEntry,
    supportedFundingTokens,
  });

  return {
    compiler,
    simulator,
    nativeCoinbaseSweepSupported: compiler.nativeCoinbaseSweepSupported,
    fastV3SweepSupported: compiler.fastV3SweepSupported,
    extraTouchBindingsCount,
    wethFundingChoicesCount: fundingSession.fundingChoices(ADDR.WETH).length,
    supportedFundingTokensCount: supportedFundingTokens.length,
    graphEdgeCount: tokenEdgeById.size,
    trialLegCount: prep.trials.ids.size,
    initMs: performance.now() - t0,
  };
}
