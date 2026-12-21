import "../../adapters/index.js";
import { compilePlan } from "../../shared/compiler/compiler.js";
import {
  supportsBotVmNativeCoinbaseSweep,
  supportsBotVmV3FastOpcodes,
  supportsBotVmV4DynamicOpcodes,
} from "../../shared/coinbase-bribe.js";
import { isHop0ExactInFlashCapableProgram } from "../../shared/executor/botvm-v4-dynamic-compiler.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  canUseRawExecuteCalldata,
  loadBotVmRuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import { resolveBlockScanExecutionRounding } from "../../shared/executor/amount-rounding.js";
import {
  lowerResolvedPlanToDirectScript,
  type StaticLoweringSimLog,
} from "../../shared/executor/botvm-static-lowering.js";
import type { ResolvedPlanNode } from "../../shared/types/plan.js";
import type { ExecutionLegSession } from "../execution/execution-leg-policy.js";
import type { TokenEdge } from "../planner/token-graph.js";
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
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { BackrunOverlayGraph } from "./backrun-overlay-graph.js";
import type { BackrunRouteCompiler } from "./victim-evaluator.js";

const WETH_LOWER = ADDR.WETH.toLowerCase();
const DEFAULT_QUOTE_PROBE_WETH = 20_000_000_000_000_000n; // 0.02 WETH reference notional
const MIN_NON_DUST_FLASH_WETH = 10_000_000_000_000_000n; // 0.01 WETH minimum non-dust threshold

export interface CycleFlashRotationCandidate {
  readonly rotatedEdgeIds: readonly string[];
  readonly flashToken: string;
  readonly maxFlashAmount: bigint;
  readonly maxFlashAmountWeth: bigint;
  readonly hop0FlashSwapCapable?: boolean;
}

export interface BackrunRouteCompilerOptions {
  readonly graph: BackrunOverlayGraph;
  readonly getFundingSession: () => StrictProductionRuntimeSession | undefined;
  readonly getLegSession: (edge: TokenEdge) => ExecutionLegSession | undefined;
  readonly prepareLegIds?: (edgeIds: ReadonlySet<string>, signal?: AbortSignal) => Promise<void>;
  /** True when the edge is already materialized in the active formal ExecutionLegSession. */
  readonly isLegPrepared?: (edgeId: string) => boolean;
  /** True when the edge can be prepared/compiled with 0 RPC (used for fast-path ranking only). */
  readonly isFastLegReady?: (edgeId: string) => boolean;
  readonly onAdvanceHeadSource?: (source: CanonicalSource) => void;
  readonly simulator?: EthSimulateV1Simulator;
  readonly tokenEdgeById: ReadonlyMap<string, TokenEdge>;
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly executorRuntimeCode?: string;
  readonly preferRawEntry?: boolean;
  readonly quoteProbeWeth?: bigint;
  readonly quoteToleranceRawUnits?: bigint;
  readonly supportedFundingTokens?: readonly string[];
}

/**
 * Production BackrunRouteCompiler backed directly by StrictProductionRuntimeRoot +
 * formal ExecutionLegSession (exact-execution authority + isolated execution cache) +
 * shared EthSimulateV1Simulator + BotVM v3 compiler (compilePlan / compileStartupPrefix / static lowering).
 */
export class BackrunRouteCompilerImpl implements BackrunRouteCompiler {
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly executorRuntimeCode?: string;
  readonly preferRawEntry: boolean;
  readonly nativeCoinbaseSweepSupported: boolean;
  readonly fastV3SweepSupported: boolean;
  readonly v4DynamicSupported: boolean;
  readonly simulator?: EthSimulateV1Simulator;
  private readonly quoteProbeWeth: bigint;
  private readonly quoteToleranceRawUnits: bigint;
  // Never store permanent `null` entries in `legCache` so transient RPC/authority hiccups cannot poison legs.
  private readonly legCache = new Map<
    string,
    { tokenIn: string; tokenOut: string; program: string; inputMode?: "maximum" }
  >();
  private readonly wethPrefixCache = new Map<string, readonly string[] | null>();
  private wethPrefixIndex: {
    readonly wethToToken: Map<string, Array<{ edgeId: string; instanceKey: string; out: bigint; inp: bigint; fast: boolean }>>;
    readonly inToToken: Map<string, Array<{ edgeId: string; instanceKey: string; tokenIn: string; out: bigint; inp: bigint; fast: boolean }>>;
  } | null = null;
  private compileErrorWarnCount = 0;

  constructor(private readonly opts: BackrunRouteCompilerOptions) {
    this.executorAddress = opts.executorAddress;
    this.ownerAddress = opts.ownerAddress;
    this.executorRuntimeCode = opts.executorRuntimeCode;
    this.preferRawEntry = opts.preferRawEntry ?? true;
    this.quoteProbeWeth = opts.quoteProbeWeth ?? DEFAULT_QUOTE_PROBE_WETH;
    this.quoteToleranceRawUnits = opts.quoteToleranceRawUnits ?? resolveBlockScanExecutionRounding();
    this.nativeCoinbaseSweepSupported = supportsBotVmNativeCoinbaseSweep(opts.executorRuntimeCode);
    this.fastV3SweepSupported = supportsBotVmV3FastOpcodes(opts.executorRuntimeCode);
    this.v4DynamicSupported = supportsBotVmV4DynamicOpcodes(opts.executorRuntimeCode);
    this.simulator = opts.simulator;
  }

  /** Read live: the runtime refreshes its Funding authority after construction. */
  get supportedFundingTokens(): readonly string[] {
    const tokens = this.opts.supportedFundingTokens;
    return tokens && tokens.length > 0 ? tokens : [WETH_LOWER];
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
    if (!shadow) return false;
    if (this.opts.graph.getPublicQuote(edgeId)) return true;
    const isSlowUnprepared = (id: string): boolean =>
      this.opts.isFastLegReady ? !this.opts.isFastLegReady(id) : false;
    if (isSlowUnprepared(edgeId)) return false;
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

  /**
   * Collects `edgeIds` plus their WETH prefix hops for background/authority prewarming.
   */
  collectEdgeIdsWithWethPrefixes(edgeIds: Iterable<string>): Set<string> {
    const out = new Set<string>();
    for (const eid of edgeIds) {
      if (!this.opts.tokenEdgeById.has(eid)) continue;
      out.add(eid);
      const shadow = this.opts.graph.getEdge(eid);
      if (shadow && shadow.tokenIn !== WETH_LOWER) {
        const prefix = this.findWethPrefix(shadow.tokenIn, shadow.instanceKey);
        if (prefix) {
          for (const pid of prefix) out.add(pid);
        }
      }
    }
    return out;
  }

  async prepareEdges(edgeIds: readonly string[], signal?: AbortSignal): Promise<void> {
    if (!this.opts.prepareLegIds || edgeIds.length === 0) return;
    if (signal?.aborted) return;
    const isPrepared = this.opts.isLegPrepared ?? this.opts.isFastLegReady;
    const needed = new Set<string>();
    for (const eid of edgeIds) {
      if (!this.opts.tokenEdgeById.has(eid)) continue;
      const shadow = this.opts.graph.getEdge(eid);
      if (!isPrepared?.(eid)) {
        needed.add(eid);
      }
      if (shadow && shadow.tokenIn !== WETH_LOWER) {
        const prefix = this.findWethPrefix(shadow.tokenIn, shadow.instanceKey);
        if (prefix) {
          for (const pid of prefix) {
            if (!isPrepared?.(pid)) {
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
    quoteOverride?: { readonly amountIn: bigint; readonly amountOut: bigint },
  ): { tokenIn: string; tokenOut: string; program: string; inputMode?: "maximum"; instanceKey: string } | null {
    const tokenEdge = this.opts.tokenEdgeById.get(edgeId);
    const shadow = this.opts.graph.getEdge(edgeId);
    const dynamic = this.opts.graph.getPublicQuote(edgeId);
    if (dynamic && shadow) {
      // The exact immutable snapshot used for enumeration owns this leg. Never cache its signatures.
      if (dynamic !== quoteOverride || dynamic.expiresAtMs <= Date.now() ||
          dynamic.executor !== this.executorAddress.toLowerCase()) return null;
      return { tokenIn: shadow.tokenIn, tokenOut: shadow.tokenOut, instanceKey: shadow.instanceKey,
        program: dynamic.program };
    }
    if (!tokenEdge || !shadow) return null;
    const isCredit = tokenEdge.edgeKind === "credit" || shadow.leavesStandingPosition;
    const baseQuote = this.opts.graph.getQuote(edgeId);
    const effectiveQuote = quoteOverride ?? baseQuote;
    const variantId = baseQuote?.variantId;
    const cacheKey = `${edgeId}\u001f${variantId ?? ""}`;
    const cached = this.legCache.get(cacheKey);
    if (cached !== undefined) {
      return { ...cached, instanceKey: shadow.instanceKey };
    }

    const legSession = this.opts.getLegSession(tokenEdge);
    if (!legSession) return null;

    const candidates: Array<string | undefined> = [];
    if (variantId) {
      candidates.push(variantId);
    } else {
      let availableVariants: readonly string[] | undefined;
      try {
        availableVariants = legSession.executionVariantIds?.(tokenEdge);
      } catch {
        availableVariants = undefined;
      }
      if (availableVariants && availableVariants.length > 0) {
        const ownedVariants = legSession.ownsExecutionVariant
          ? availableVariants.filter((v) => {
              try {
                return legSession.ownsExecutionVariant!(tokenEdge, v);
              } catch {
                return false;
              }
            })
          : availableVariants;
        // Multi-variant edge without a verified single variantId or offline direction binding:
        // fail closed rather than guessing direction #0 and poisoning legCache before EVM simulation.
        if (ownedVariants.length > 1) {
          return null;
        }
        for (const v of ownedVariants) {
          if (!candidates.includes(v)) candidates.push(v);
        }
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
        // Self-contained BatchProbe credit legs compile with 0 quote rate dependency and are cacheable;
        // legacy credit legs that still reference $creditQuote return null here and fall back to creditRuntimeRate.
        let built = legSession.compileExecutionLeg({
          edge: tokenEdge,
          executor: this.executorAddress,
          runtimeEvidence: [],
          ...(vId !== undefined ? { variantId: vId } : {}),
        });
        let usedRateFallback = false;
        if (!built && isCredit && effectiveQuote && effectiveQuote.amountIn > 0n && effectiveQuote.amountOut > 0n) {
          usedRateFallback = true;
          built = legSession.compileExecutionLeg({
            edge: tokenEdge,
            executor: this.executorAddress,
            runtimeEvidence: [],
            ...(vId !== undefined ? { variantId: vId } : {}),
            creditRuntimeRate: {
              amountIn: effectiveQuote.amountIn,
              amountOut: effectiveQuote.amountOut,
            },
          });
        }
        if (built) {
          const entry = {
            tokenIn: tokenEdge.tokenIn,
            tokenOut: tokenEdge.tokenOut,
            program: built.program,
            ...(built.inputMode !== undefined ? { inputMode: built.inputMode } : {}),
          };
          if (!usedRateFallback) {
            if (this.legCache.size >= 32_768) this.legCache.clear();
            this.legCache.set(cacheKey, entry);
          }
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
      const fast = this.opts.isFastLegReady ? this.opts.isFastLegReady(eid) : true;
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

  /** Project each finite leg capacity back through the measured prefix for this rotation.
   * Prefix rates guide sizing only. Actual on-chain amounts are guarded by the leg program. */
  private cappedBorrow(ids: readonly string[], limit: bigint,
    overrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>): bigint {
    let cap: bigint | undefined;
    for (let i = ids.length - 1; i >= 0; --i) {
      const id = ids[i]!;
      if (cap !== undefined) {
        const q = overrides?.get(id) ?? this.opts.graph.getQuote(id);
        if (!q || q.amountIn <= 0n || q.amountOut <= 0n) return 0n;
        cap = cap * q.amountIn / q.amountOut;
      }
      const dynamic = this.opts.graph.getPublicQuote(id);
      if (dynamic && (cap === undefined || dynamic.maxInput < cap)) cap = dynamic.maxInput;
    }
    return cap !== undefined && cap < limit ? cap : limit;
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
    overrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>,
  ): readonly CycleFlashRotationCandidate[] {
    if (edgeIds.length < 2) return [];
    const edges = edgeIds.map((eid) => this.opts.graph.getEdge(eid));
    if (edges.some((e) => !e)) return [];
    const usedInstances = new Set<string>();
    const usedPools = new Set<string>();
    for (const e of edges) {
      usedInstances.add(e!.instanceKey.toLowerCase());
      for (const r of e!.resources) usedPools.add(r.toLowerCase());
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
      const rotatedEdgeIds = i === 0 ? [...edgeIds] : [...edgeIds.slice(i), ...edgeIds.slice(0, i)];
      const maxFlashAmount = this.cappedBorrow(rotatedEdgeIds,
        this.resolveMaxNonConflictingBorrow(tok, usedInstances, usedPools), overrides);
      if (maxFlashAmount <= 0n) continue;
      const valuedWeth =
        tok === WETH_LOWER
          ? maxFlashAmount
          : this.opts.graph.valueTokenInWeth(tok, maxFlashAmount);
      if (valuedWeth === null || valuedWeth <= 0n) continue;

      let hop0FlashSwapCapable = false;
      if (this.v4DynamicSupported && tok !== "0x0000000000000000000000000000000000000000") {
        const hop0EdgeId = rotatedEdgeIds[0]!;
        const hop0Shadow = edges[i]!;
        const hop0Res = new Set(hop0Shadow.resources.map((r) => r.toLowerCase()));
        let restReusesHop0Pool = false;
        for (let k = 1; k < rotatedEdgeIds.length; k++) {
          const other = this.opts.graph.getEdge(rotatedEdgeIds[k]!);
          if (
            other &&
            (other.instanceKey.toLowerCase() === hop0Shadow.instanceKey.toLowerCase() ||
              other.resources.some((r) => hop0Res.has(r.toLowerCase())))
          ) {
            restReusesHop0Pool = true;
            break;
          }
        }
        if (!restReusesHop0Pool && this.isEdgeFastReady(hop0EdgeId)) {
          const hop0Leg = this.compileLeg(hop0EdgeId, overrides?.get(hop0EdgeId));
          if (
            hop0Leg &&
            (hop0Leg.inputMode === undefined || hop0Leg.inputMode === "maximum") &&
            isHop0ExactInFlashCapableProgram(hop0Leg.program, this.executorAddress, hop0Leg.inputMode)
          ) {
            hop0FlashSwapCapable = true;
          }
        }
      }

      candidates.push({
        rotatedEdgeIds,
        flashToken: tok === WETH_LOWER ? ADDR.WETH : tok,
        maxFlashAmount,
        maxFlashAmountWeth: valuedWeth,
        ...(hop0FlashSwapCapable ? { hop0FlashSwapCapable: true } : {}),
      });
    }

    if (candidates.length === 0) return [];
    const nonDust = candidates.filter((c) => c.maxFlashAmountWeth >= MIN_NON_DUST_FLASH_WETH);
    const pool = nonDust.length > 0 ? nonDust : candidates;

    const tierOf = (c: CycleFlashRotationCandidate): number => {
      const isWeth = c.flashToken.toLowerCase() === WETH_LOWER;
      if (this.v4DynamicSupported) {
        if (isWeth && c.hop0FlashSwapCapable) return 0; // Tier 1: WETH + Hop-0 Flash-Swap
        if (!isWeth && c.hop0FlashSwapCapable) return 1; // Tier 2: Allowed settlement asset + Hop-0 Flash-Swap
        if (isWeth) return 2; // Tier 3: WETH + Morpho
        return 3; // Tier 4: Allowed settlement asset + Morpho
      }
      return isWeth ? 0 : 1;
    };

    pool.sort((a, b) => {
      const ta = tierOf(a);
      const tb = tierOf(b);
      if (ta !== tb) return ta - tb;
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

  private compilePlanCalldata(plan: ResolvedPlan): string {
    if (
      this.simulator &&
      this.simulator.v4DynamicEnabled === this.v4DynamicSupported &&
      this.simulator.preferRawEntryEnabled === this.preferRawEntry &&
      this.simulator.executor.toLowerCase() === this.executorAddress.toLowerCase()
    ) {
      return this.simulator.compileResolvedPlan(plan).calldata;
    }
    const scriptBytes = compilePlan(plan.root, this.executorAddress, {
      executorRuntimeCode: this.executorRuntimeCode,
    });
    return this.preferRawEntry && canUseRawExecuteCalldata(scriptBytes)
      ? buildRawExecuteCalldata(scriptBytes)
      : buildExecuteCalldata(scriptBytes);
  }

  compileCycleExecution(input: {
    readonly edgeIds: readonly string[];
    readonly amountInWeth: bigint;
    readonly amountIn?: bigint;
    readonly sourceBlock: number;
    readonly sourceBlockHash: string;
    readonly alreadyRotated?: boolean;
    readonly knownMaxFlashAmount?: bigint;
    readonly knownMaxFlashAmountWeth?: bigint;
    readonly quoteOverrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>;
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
    let maxFlashAmount =
      input.alreadyRotated && input.knownMaxFlashAmount !== undefined && input.knownMaxFlashAmount > 0n
        ? input.knownMaxFlashAmount
        : 0n;
    let maxFlashAmountWeth: bigint | undefined =
      maxFlashAmount > 0n ? input.knownMaxFlashAmountWeth : undefined;

    if (!input.alreadyRotated) {
      const rotations = this.resolveCycleFlashRotations(input.edgeIds, 3, input.quoteOverrides);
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

    const runtimeLegs: Array<{
      tokenIn: string;
      tokenOut: string;
      program: string;
      inputMode?: "maximum";
    }> = [];
    const usedInstances = new Set<string>();
    const usedPools = new Set<string>();
    let leavesStandingPosition = false;

    for (const eid of targetEdgeIds) {
      const leg = this.compileLeg(eid, input.quoteOverrides?.get(eid));
      const shadow = this.opts.graph.getEdge(eid);
      if (!leg || !shadow) return null;
      if (shadow.leavesStandingPosition) leavesStandingPosition = true;
      runtimeLegs.push({
        tokenIn: leg.tokenIn,
        tokenOut: leg.tokenOut,
        program: leg.program,
        ...(leg.inputMode !== undefined ? { inputMode: leg.inputMode } : {}),
      });
      usedInstances.add(shadow.instanceKey.toLowerCase());
      for (const r of shadow.resources) usedPools.add(r.toLowerCase());
    }

    const flashToken = runtimeLegs[0]!.tokenIn;
    if (runtimeLegs[runtimeLegs.length - 1]!.tokenOut.toLowerCase() !== flashToken.toLowerCase()) {
      return null;
    }

    if (maxFlashAmount <= 0n) {
      maxFlashAmount = this.cappedBorrow(targetEdgeIds,
        this.resolveMaxNonConflictingBorrow(flashToken, usedInstances, usedPools), input.quoteOverrides);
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
              quoteToleranceRawUnits: this.quoteToleranceRawUnits,
              minimumReturn: amountIn + 1n,
            },
            children: [],
          },
        ],
      });

      const plan: ResolvedPlan = {
        root,
        netProfit: 0n,
        profitToken: flashToken,
        flashAmount: amountIn,
        templateName: `backrun:${chosen.actionAdapterId}`,
      };
      const executeCalldataHex = this.compilePlanCalldata(plan);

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
          `[backrun/compiler] compileCycleExecution failed (flash=${flashToken.slice(0, 10)}): ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return null;
    }
  }

  /**
   * Compiles multiple coarse-grid amounts for a single already-rotated cycle while
   * resolving legs, pool sets, serialized leg JSON, and `maxFlashAmount` once instead
   * of repeating identical leg/borrow work per amount. Produces byte-for-byte identical
   * `ResolvedPlan` and `executeCalldataHex` outputs to calling `compileCycleExecution`
   * for each amount individually.
   */
  compileCycleExecutionBatch(input: {
    readonly edgeIds: readonly string[];
    readonly amounts: ReadonlyArray<{ readonly amountInWeth: bigint; readonly amountIn: bigint }>;
    readonly sourceBlock: number;
    readonly sourceBlockHash: string;
    readonly knownMaxFlashAmount?: bigint;
    readonly knownMaxFlashAmountWeth?: bigint;
    readonly quoteOverrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>;
  }): ReadonlyArray<{
    readonly amountInWeth: bigint;
    readonly amountIn: bigint;
    readonly executeCalldataHex: string;
    readonly profitToken: string;
    readonly rotatedEdgeIds: readonly string[];
    readonly maxFlashAmount: bigint;
    readonly maxFlashAmountWeth?: bigint;
    readonly plan: ResolvedPlan;
    readonly leavesStandingPosition: boolean;
  }> {
    const fundingSession = this.opts.getFundingSession();
    if (!fundingSession || input.edgeIds.length < 2 || input.amounts.length === 0) return [];

    const targetEdgeIds = input.edgeIds;
    const runtimeLegs: Array<{
      tokenIn: string;
      tokenOut: string;
      program: string;
      inputMode?: "maximum";
    }> = [];
    const usedInstances = new Set<string>();
    const usedPools = new Set<string>();
    let leavesStandingPosition = false;

    for (const eid of targetEdgeIds) {
      const leg = this.compileLeg(eid, input.quoteOverrides?.get(eid));
      const shadow = this.opts.graph.getEdge(eid);
      if (!leg || !shadow) return [];
      if (shadow.leavesStandingPosition) leavesStandingPosition = true;
      runtimeLegs.push({
        tokenIn: leg.tokenIn,
        tokenOut: leg.tokenOut,
        program: leg.program,
        ...(leg.inputMode !== undefined ? { inputMode: leg.inputMode } : {}),
      });
      usedInstances.add(shadow.instanceKey.toLowerCase());
      for (const r of shadow.resources) usedPools.add(r.toLowerCase());
    }

    const flashToken = runtimeLegs[0]!.tokenIn;
    if (runtimeLegs[runtimeLegs.length - 1]!.tokenOut.toLowerCase() !== flashToken.toLowerCase()) {
      return [];
    }

    let maxFlashAmount =
      input.knownMaxFlashAmount !== undefined && input.knownMaxFlashAmount > 0n
        ? input.knownMaxFlashAmount
        : 0n;
    let maxFlashAmountWeth: bigint | undefined =
      maxFlashAmount > 0n ? input.knownMaxFlashAmountWeth : undefined;
    if (maxFlashAmount <= 0n) {
      maxFlashAmount = this.cappedBorrow(
        targetEdgeIds,
        this.resolveMaxNonConflictingBorrow(flashToken, usedInstances, usedPools),
        input.quoteOverrides,
      );
      maxFlashAmountWeth =
        flashToken.toLowerCase() === WETH_LOWER
          ? maxFlashAmount
          : (this.opts.graph.valueTokenInWeth(flashToken, maxFlashAmount) ?? undefined);
    }
    if (maxFlashAmount <= 0n) return [];

    const legsJson = JSON.stringify(runtimeLegs);
    const out: Array<{
      readonly amountInWeth: bigint;
      readonly amountIn: bigint;
      readonly executeCalldataHex: string;
      readonly profitToken: string;
      readonly rotatedEdgeIds: readonly string[];
      readonly maxFlashAmount: bigint;
      readonly maxFlashAmountWeth?: bigint;
      readonly plan: ResolvedPlan;
      readonly leavesStandingPosition: boolean;
    }> = [];

    for (const { amountInWeth, amountIn } of input.amounts) {
      if (amountIn <= 0n || amountIn > maxFlashAmount) continue;
      const chosen = this.nonConflictingFundingChoices(flashToken, amountIn, usedInstances, usedPools)[0];
      if (!chosen) continue;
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
                legs: legsJson,
                quoteToleranceRawUnits: this.quoteToleranceRawUnits,
                minimumReturn: amountIn + 1n,
              },
              children: [],
            },
          ],
        });
        const plan: ResolvedPlan = {
          root,
          netProfit: 0n,
          profitToken: flashToken,
          flashAmount: amountIn,
          templateName: `backrun:${chosen.actionAdapterId}`,
        };
        const executeCalldataHex = this.compilePlanCalldata(plan);
        out.push({
          amountInWeth,
          amountIn,
          executeCalldataHex,
          profitToken: flashToken,
          rotatedEdgeIds: targetEdgeIds,
          maxFlashAmount,
          ...(maxFlashAmountWeth !== undefined ? { maxFlashAmountWeth } : {}),
          plan,
          leavesStandingPosition,
        });
      } catch (err) {
        if (this.compileErrorWarnCount < 5) {
          this.compileErrorWarnCount++;
          console.warn(
            `[backrun/compiler] compileCycleExecutionBatch failed (flash=${flashToken.slice(0, 10)}): ` +
              `${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
    return out;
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
