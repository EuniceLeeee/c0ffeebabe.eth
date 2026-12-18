import { getAddress } from "ethers";
import { runtimeClaimExitFlowAdapter } from "../../adapters/runtime-amount-program.js";
import * as adapterRegistry from "../../adapters/registry.js";
import { ADDR } from "../../shared/constants/addresses.js";
import type { BribePaymentMode } from "../../shared/coinbase-bribe.js";
import { canPayBribeViaCoinbase } from "../../shared/coinbase-bribe.js";
import type { ResolvedPlanNode } from "../../shared/types/plan.js";
import { compilePlan } from "../../shared/compiler/compiler.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  canUseRawExecuteCalldata,
} from "../../shared/executor/botvm-executor.js";
import type { ResolvedBlockScanQuote } from "../detector/blockscan-scanner-core.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { ProfitTokenValuation } from "../profit-token-valuation.js";
import { CLAIM_EXIT } from "../templates/path-template.js";
import { blockScanEdgeKey } from "../venues/blockscan-state-capability.js";
import type { ExecutionLegSession } from "../execution/execution-leg-policy.js";
import { edgeInstanceKey, explicitStateResourceKeys } from "../venues/route-instance-identity.js";
import type { ClaimQuote } from "./claim-surplus-reader.js";

const WETH_LOWER = ADDR.WETH.toLowerCase();

export interface ExitScreenEdge {
  readonly edgeId: string;
  readonly edge: TokenEdge;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly amountIn: bigint;
  readonly amountOut: bigint;
  readonly instanceKey: string;
  readonly resources: ReadonlySet<string>;
}

export interface ClaimExitCandidate {
  readonly settlementToken: string;
  readonly hops: 0 | 1 | 2;
  readonly exitEdges: readonly TokenEdge[];
  readonly exitEdgeIds: readonly string[];
  readonly expectedOut: bigint;
  readonly expectedEthValue: bigint | null;
  readonly effectiveBribeMode: BribePaymentMode;
}

export interface ClaimCompiledExitLeg {
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly program: string;
  readonly inputMode?: "maximum";
}

export interface ClaimResolvedPlan {
  readonly root: ResolvedPlanNode;
  readonly netProfit: bigint;
  readonly profitToken: string;
  readonly flashAmount: bigint;
  readonly templateName: string;
}

export interface ClaimBuiltPlan {
  readonly candidate: ClaimExitCandidate;
  readonly plan: ClaimResolvedPlan;
  readonly scriptBytes: Uint8Array;
  readonly calldata: string;
}

function resourceKeysOf(edge: TokenEdge): ReadonlySet<string> {
  const keys = explicitStateResourceKeys(edge);
  if (keys && keys.length > 0) {
    return new Set(keys.map((k) => k.toLowerCase()));
  }
  return new Set([edgeInstanceKey(edge).toLowerCase()]);
}

function resourcesDisjoint(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const k of a) {
    if (b.has(k)) return false;
  }
  return true;
}

/**
 * Extracts atomic exit-capable quotes (`swap` or non-standing `protocol`) from the
 * shared BlockScan quote screen (`publishedEffectiveEnumerationMids` / `createBlockScanHistoricalScreen`)
 * plus any post-victim overlay quote overrides.
 */
export function extractExitScreenEdges(
  screenQuotes: ReadonlyMap<string, ResolvedBlockScanQuote>,
  postVictimQuotes?: ReadonlyMap<
    string,
    { readonly edge: TokenEdge; readonly amountIn: bigint; readonly amountOut: bigint }
  >,
): readonly ExitScreenEdge[] {
  const merged = new Map<string, ExitScreenEdge>();

  const pushQuote = (edge: TokenEdge, edgeId: string, amountIn: bigint, amountOut: bigint) => {
    if (edge.leavesStandingPosition) return;
    if (edge.slotKind !== "swap" && edge.slotKind !== "protocol") return;
    if (amountIn <= 0n || amountOut <= 0n) return;
    const tokenIn = edge.tokenIn.toLowerCase();
    const tokenOut = edge.tokenOut.toLowerCase();
    if (tokenIn === tokenOut) return;
    merged.set(edgeId, {
      edgeId,
      edge,
      tokenIn,
      tokenOut,
      amountIn,
      amountOut,
      instanceKey: edgeInstanceKey(edge).toLowerCase(),
      resources: resourceKeysOf(edge),
    });
  };

  for (const [edgeId, q] of screenQuotes) {
    if (q.edges.length !== 1) continue;
    pushQuote(q.edges[0]!, edgeId, q.quoteAmountIn, q.quoteAmountOut);
  }
  if (postVictimQuotes) {
    for (const [edgeId, pv] of postVictimQuotes) {
      pushQuote(pv.edge, edgeId, pv.amountIn, pv.amountOut);
    }
  }
  return [...merged.values()];
}

function valueSettlementOut(
  token: string,
  amount: bigint,
  valuation?: ProfitTokenValuation,
  ethUsd?: number,
): bigint | null {
  if (amount <= 0n) return 0n;
  if (token.toLowerCase() === WETH_LOWER) return amount;
  return valuation?.valueInEth(token, amount, ethUsd ?? 0) ?? null;
}

/**
 * Chooses candidate `CLAIM_EXIT` exit paths (`T -> S` where `S` is in the flash-loanable set)
 * for fixed input `c = claimQuote.amount`:
 * - 0-hop when `T ∈ settlementTokens`
 * - best of <=2 hops (`T -> S` or `T -> M -> S`) from the shared BlockScan quote screen
 * - if `T ∈ settlementTokens` and `T !== WETH` (or `configuredBribeMode === "coinbase-transfer"`),
 *   also returns the best <=2-hop exit to WETH so EV evaluation can compare net ETH after bribe.
 */
export function selectClaimExitPaths(input: {
  readonly claimToken: string;
  readonly surplusAmount: bigint;
  readonly settlementTokens: ReadonlySet<string>;
  readonly exitEdges: readonly ExitScreenEdge[];
  readonly valuation?: ProfitTokenValuation;
  readonly ethUsd?: number;
  readonly configuredBribeMode?: BribePaymentMode;
  readonly maxCandidates?: number;
}): readonly ClaimExitCandidate[] {
  const claimToken = getAddress(input.claimToken).toLowerCase();
  const surplus = input.surplusAmount;
  if (surplus <= 0n) return [];

  const settlementSet = new Set<string>();
  const zeroAddr = "0x0000000000000000000000000000000000000000";
  for (const tok of input.settlementTokens) {
    const low = getAddress(tok).toLowerCase();
    if (low !== zeroAddr) settlementSet.add(low);
  }

  const configuredMode = input.configuredBribeMode ?? "gas-priority-fee";
  const byTokenOut = new Map<string, ExitScreenEdge[]>();
  for (const e of input.exitEdges) {
    let arr = byTokenOut.get(e.tokenIn);
    if (!arr) {
      arr = [];
      byTokenOut.set(e.tokenIn, arr);
    }
    arr.push(e);
  }

  const bestPerSettlement = new Map<string, ClaimExitCandidate>();
  const recordCandidate = (cand: ClaimExitCandidate): void => {
    const key = `${cand.settlementToken}:${cand.hops}`;
    const prev = bestPerSettlement.get(key);
    if (!prev || cand.expectedOut > prev.expectedOut) {
      bestPerSettlement.set(key, cand);
    }
  };

  const zeroHopValid = settlementSet.has(claimToken);
  if (zeroHopValid) {
    recordCandidate({
      settlementToken: claimToken,
      hops: 0,
      exitEdges: Object.freeze([]),
      exitEdgeIds: Object.freeze([]),
      expectedOut: surplus,
      expectedEthValue: valueSettlementOut(claimToken, surplus, input.valuation, input.ethUsd),
      effectiveBribeMode: canPayBribeViaCoinbase(configuredMode, claimToken)
        ? "coinbase-transfer"
        : "gas-priority-fee",
    });
  }

  // Evaluate 1-hop and 2-hop exits `T -> S` or `T -> M -> S`.
  // When `T` is already flash-loanable (`zeroHopValid`):
  //   - keep 0-hop directly, AND when `T !== WETH`, evaluate best <=2-hop exit to WETH
  //     for net-EV comparison (priority-fee on T vs coinbase-transfer on WETH).
  const firstHops = byTokenOut.get(claimToken) ?? [];
  const needNonWethExitSearch = !zeroHopValid;
  const needWethConversionCandidate = zeroHopValid && claimToken !== WETH_LOWER && settlementSet.has(WETH_LOWER);

  if (needNonWethExitSearch || needWethConversionCandidate) {
    // 1-hop: T -> S
    for (const h1 of firstHops) {
      const s = h1.tokenOut;
      if (!settlementSet.has(s)) continue;
      if (!needNonWethExitSearch && s !== WETH_LOWER) continue;
      const out1 = (surplus * h1.amountOut) / h1.amountIn;
      if (out1 <= 0n) continue;
      recordCandidate({
        settlementToken: s,
        hops: 1,
        exitEdges: Object.freeze([h1.edge]),
        exitEdgeIds: Object.freeze([h1.edgeId]),
        expectedOut: out1,
        expectedEthValue: valueSettlementOut(s, out1, input.valuation, input.ethUsd),
        effectiveBribeMode: canPayBribeViaCoinbase(configuredMode, s)
          ? "coinbase-transfer"
          : "gas-priority-fee",
      });
    }

    // 2-hop: T -> M -> S (bounded top-K per intermediate M to keep O(|E|) worst-case).
    const topByMid = new Map<string, { readonly h1: ExitScreenEdge; readonly out1: bigint }[]>();
    for (const h1 of firstHops) {
      const mid = h1.tokenOut;
      if (mid === claimToken || settlementSet.has(mid)) continue;
      const out1 = (surplus * h1.amountOut) / h1.amountIn;
      if (out1 <= 0n) continue;
      let list = topByMid.get(mid);
      if (!list) {
        list = [];
        topByMid.set(mid, list);
      }
      list.push({ h1, out1 });
    }
    for (const list of topByMid.values()) {
      list.sort((a, b) => (b.out1 === a.out1 ? 0 : b.out1 > a.out1 ? 1 : -1));
      if (list.length > 4) list.length = 4;
    }

    for (const [mid, firstList] of topByMid) {
      const secondHops = byTokenOut.get(mid);
      if (!secondHops) continue;
      for (const h2 of secondHops) {
        const s = h2.tokenOut;
        if (s === claimToken || s === mid || !settlementSet.has(s)) continue;
        if (!needNonWethExitSearch && s !== WETH_LOWER) continue;
        for (const { h1, out1 } of firstList) {
          if (h1.instanceKey === h2.instanceKey || !resourcesDisjoint(h1.resources, h2.resources)) {
            continue;
          }
          const out2 = (out1 * h2.amountOut) / h2.amountIn;
          if (out2 <= 0n) continue;
          recordCandidate({
            settlementToken: s,
            hops: 2,
            exitEdges: Object.freeze([h1.edge, h2.edge]),
            exitEdgeIds: Object.freeze([h1.edgeId, h2.edgeId]),
            expectedOut: out2,
            expectedEthValue: valueSettlementOut(s, out2, input.valuation, input.ethUsd),
            effectiveBribeMode: canPayBribeViaCoinbase(configuredMode, s)
              ? "coinbase-transfer"
              : "gas-priority-fee",
          });
        }
      }
    }
  }

  const all = [...bestPerSettlement.values()];
  all.sort((a, b) => {
    const av = a.expectedEthValue;
    const bv = b.expectedEthValue;
    if (av !== null && bv !== null && av !== bv) {
      return bv > av ? 1 : -1;
    }
    if ((av !== null) !== (bv !== null)) {
      return av !== null ? -1 : 1;
    }
    if (a.hops !== b.hops) return a.hops - b.hops;
    if (b.expectedOut !== a.expectedOut) return b.expectedOut > a.expectedOut ? 1 : -1;
    return a.settlementToken.localeCompare(b.settlementToken);
  });

  const limit = input.maxCandidates ?? 3;
  return Object.freeze(all.slice(0, Math.max(1, limit)));
}

export interface AssembleClaimExecutionPlanInput {
  readonly claimActionAdapterId: string;
  readonly claimTarget: string;
  readonly claimProgram: string;
  readonly claimToken: string;
  readonly settlementToken: string;
  readonly exitLegs: readonly ClaimCompiledExitLeg[];
  readonly executor: string;
  readonly minimumReturn: bigint;
  readonly quoteToleranceRawUnits?: bigint;
  readonly preferRawEntry?: boolean;
}

export interface AssembledClaimExecutionPlan {
  readonly root: ResolvedPlanNode;
  readonly scriptBytes: Uint8Array;
  readonly calldata: string;
  readonly claimToken: string;
  readonly settlementToken: string;
}

/**
 * Single canonical Claim execution plan & BotVM calldata assembler shared by
 * production `buildClaimExitPlan` and acceptance Gate 3 `buildCompiledClaimBotVmCalldata`.
 *
 * Separately validates zero-exit-leg vs multi-exit-leg preconditions so neither
 * production nor acceptance can construct an inconsistent `runtime-claim-exit-flow` root.
 */
export function assembleClaimExecutionPlan(
  input: AssembleClaimExecutionPlanInput,
): AssembledClaimExecutionPlan | null {
  const executor = getAddress(input.executor);
  const claimToken = getAddress(input.claimToken);
  const settlementToken = getAddress(input.settlementToken);
  if (!input.claimActionAdapterId || !input.claimProgram || !/^0x[0-9a-f]+$/i.test(input.claimProgram)) {
    return null;
  }
  if (input.minimumReturn < 1n) return null;
  if ((input.quoteToleranceRawUnits ?? 0n) < 0n) return null;

  if (input.exitLegs.length === 0) {
    // Zero-exit-leg precondition: claimed token MUST equal settlement token.
    if (claimToken.toLowerCase() !== settlementToken.toLowerCase()) return null;
  } else {
    // Multi-exit-leg precondition: contiguous token chain from claimToken -> settlementToken.
    if (input.exitLegs[0]!.tokenIn.toLowerCase() !== claimToken.toLowerCase()) return null;
    if (input.exitLegs[input.exitLegs.length - 1]!.tokenOut.toLowerCase() !== settlementToken.toLowerCase()) {
      return null;
    }
    for (let i = 1; i < input.exitLegs.length; i++) {
      if (input.exitLegs[i]!.tokenIn.toLowerCase() !== input.exitLegs[i - 1]!.tokenOut.toLowerCase()) {
        return null;
      }
    }
  }

  const root: ResolvedPlanNode = {
    adapterId: "runtime-claim-exit-flow",
    target: executor,
    tokenIn: claimToken,
    tokenOut: settlementToken,
    amount: 0n,
    params: {
      claimActionAdapterId: input.claimActionAdapterId,
      claimTarget: input.claimTarget,
      claimProgram: input.claimProgram,
      exitLegs: JSON.stringify(input.exitLegs),
      minimumReturn: input.minimumReturn,
      quoteToleranceRawUnits: input.quoteToleranceRawUnits ?? 0n,
    },
    children: [],
  };

  const scriptBytes = adapterRegistry.listAll().some((a) => a.id === "runtime-claim-exit-flow")
    ? compilePlan(root, executor)
    : runtimeClaimExitFlowAdapter.encode(root, executor, new Uint8Array(0));
  const calldata =
    (input.preferRawEntry ?? true) && canUseRawExecuteCalldata(scriptBytes)
      ? buildRawExecuteCalldata(scriptBytes)
      : buildExecuteCalldata(scriptBytes);

  return Object.freeze({
    root,
    scriptBytes,
    calldata,
    claimToken,
    settlementToken,
  });
}

/**
 * Builds and compiles a zero-flash `CLAIM_EXIT` plan using `runtime-claim-exit-flow` (`0x0e` with `amount = 0n`).
 */
export function buildClaimExitPlan(input: {
  readonly claimQuote: ClaimQuote;
  readonly candidate: ClaimExitCandidate;
  readonly executor: string;
  readonly compileExitLeg?: (edge: TokenEdge) => ClaimCompiledExitLeg | null;
  readonly precompiledExitLegs?: readonly ClaimCompiledExitLeg[];
  readonly minimumReturn?: bigint;
  readonly quoteToleranceRawUnits?: bigint;
  readonly preferRawEntry?: boolean;
}): ClaimBuiltPlan | null {
  const executor = getAddress(input.executor);
  const claimToken = getAddress(input.claimQuote.instance.tokenOut);
  const settlementToken = getAddress(input.candidate.settlementToken);
  if (input.claimQuote.amount <= 0n || input.candidate.expectedOut <= 0n) return null;

  let exitLegs: ClaimCompiledExitLeg[];
  if (input.precompiledExitLegs !== undefined) {
    if (input.precompiledExitLegs.length !== input.candidate.exitEdges.length) return null;
    exitLegs = [...input.precompiledExitLegs];
  } else if (input.candidate.exitEdges.length === 0) {
    if (claimToken.toLowerCase() !== settlementToken.toLowerCase()) return null;
    exitLegs = [];
  } else {
    if (!input.compileExitLeg) return null;
    exitLegs = [];
    for (const edge of input.candidate.exitEdges) {
      const leg = input.compileExitLeg(edge);
      if (!leg) return null;
      exitLegs.push(leg);
    }
  }

  const claimProgramHex = input.claimQuote.instance.claim.execution.buildPseudoLegProgram({
    target: input.claimQuote.instance.target,
    tokenOut: claimToken,
    executor,
    recipient: executor,
    sideKey: input.claimQuote.instance.sideKey,
    metadata: input.claimQuote.instance.metadata,
  });

  const assembled = assembleClaimExecutionPlan({
    claimActionAdapterId: input.claimQuote.instance.actionAdapterId,
    claimTarget: input.claimQuote.instance.target,
    claimProgram: claimProgramHex,
    claimToken,
    settlementToken,
    exitLegs,
    executor,
    minimumReturn: input.minimumReturn ?? 1n,
    quoteToleranceRawUnits: input.quoteToleranceRawUnits ?? 0n,
    preferRawEntry: input.preferRawEntry ?? true,
  });
  if (!assembled) return null;

  const plan: ClaimResolvedPlan = {
    root: assembled.root,
    netProfit: input.candidate.expectedOut,
    profitToken: assembled.settlementToken,
    flashAmount: 0n,
    templateName: CLAIM_EXIT.name,
  };

  return Object.freeze({
    candidate: input.candidate,
    plan,
    scriptBytes: assembled.scriptBytes,
    calldata: assembled.calldata,
  });
}

export function blockScanEdgeId(edge: TokenEdge): string {
  return blockScanEdgeKey(edge);
}

/**
 * Compiles one non-credit swap/protocol exit leg into a `ClaimCompiledExitLeg`
 * across its declared execution variants via formal `ExecutionLegSession`
 * without hardcoding protocol logic.
 */
export function compileClaimExitRuntimeLeg(
  session: ExecutionLegSession | undefined,
  edge: TokenEdge,
  executor: string,
): ClaimCompiledExitLeg | null {
  if (!session || edge.leavesStandingPosition) return null;
  const variants: Array<string | undefined> = [];
  try {
    for (const v of session.executionVariantIds(edge)) {
      variants.push(v);
    }
  } catch {
    // Ignore optional variant enumeration errors and fall back to default.
  }
  if (variants.length === 0) variants.push(undefined);

  for (const variantId of variants) {
    try {
      if (
        variantId !== undefined &&
        session.ownsExecutionVariant &&
        !session.ownsExecutionVariant(edge, variantId)
      ) {
        continue;
      }
      const built = session.compileExecutionLeg({
        edge,
        executor,
        runtimeEvidence: [],
        ...(variantId !== undefined ? { variantId } : {}),
      });
      if (built) {
        return {
          tokenIn: edge.tokenIn,
          tokenOut: edge.tokenOut,
          program: built.program,
          ...(built.inputMode !== undefined ? { inputMode: built.inputMode } : {}),
        };
      }
    } catch {
      // Try next execution variant.
    }
  }
  return null;
}
