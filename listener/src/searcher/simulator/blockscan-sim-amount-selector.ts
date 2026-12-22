import { isDeepStrictEqual } from "node:util";
import { ADDR } from "../../shared/constants/addresses.js";
import { assertExecutionRounding } from "../../shared/executor/amount-rounding.js";
import { blockScanRouteId } from "../blockscan-route-identity.js";
import { isStateCallAbortedError, withStateCallControl } from "../../shared/state/state-backend.js";
import { propagateAmountsWithRawOutputs } from "../solver/amount-propagation.js";
import { buildResolvedPlanFromPath } from "../solver/plan-builder.js";
import { AmountNotExecutableError } from "../solver/amount-rejection.js";
import { BlockScanFamilyAttributedError } from "../detector/blockscan-family-budget.js";
import type { ResolvedPlan } from "../solver/solver.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { SimulationResult } from "./botvm-simulator.js";
import type { BlockScanRuntimeLoopDependencies } from "../blockscan-runtime-loop.js";
import type { BlockScanPoolRevertAttributor } from "../blockscan-pool-revert.js";
import type { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { createSimAmountSelector, createTrialLimiter, SimAmountNoOpportunityError, type TrialControl } from "./sim-amount-selector.js";
import type { AmountSimulation } from "./sim-amount-search.js";
import { prepareRuntimeSettlement } from "./runtime-settlement.js";
import {effectiveRowExecutionVerified,effectiveHistoricalRankingHint,type EffectiveMidSnapshot} from "../blockscan-effective-mid.js";
import { edgeInstanceKey, explicitStateResourceKeys } from "../venues/route-instance-identity.js";
import type {TokenEdge} from "../planner/token-graph.js";

const WETH_LOWER = ADDR.WETH.toLowerCase();

/** No transport and no mutable last-winner lookup: use the receipt published
 * for this pass, including the authenticated original receipt on a carry.
 * A stale/forked/missing receipt is not authorization to try another encoding. */
export function publishedSolverVariant(snapshot:EffectiveMidSnapshot|undefined,source:CanonicalSource,edge:TokenEdge):string {
  const row=edge.canonicalEdgeId&&snapshot?.rows.get(edge.canonicalEdgeId);
  const id=row&&row.executionVerification?.variantId;
  if(!snapshot?.complete||snapshot.source.number!==source.number||snapshot.source.hash.toLowerCase()!==source.hash.toLowerCase()||
    snapshot.source.generation!==source.generation||!row||typeof id!=="string"||!id.length||
    !effectiveRowExecutionVerified(snapshot,row,edge))throw Error("SQL amount selection lacks its current published execution recipe");
  return id;
}

// A ranked plan is a new object (its profit was measured). Keep its original
// whole-transaction result by identity; a copied plan or JSON cannot claim it.
// This association is not execution authority: the issuing backend checks it at S5.
const selectedAmountResults = new WeakMap<ResolvedPlan, SimulationResult>();
export function selectedBlockScanAmountSimulation(plan: ResolvedPlan): SimulationResult | undefined {
  return selectedAmountResults.get(plan);
}

const historicalTrials=new WeakMap<ResolvedPlan,{source:CanonicalSource;scriptHex:string;amount:bigint;net:bigint;token:string}>();
/** Only the amount evaluator below writes this proof, after a real funded
 * positive trial. Historical receipt hashes and quote marks are not inputs. */
export function matchesHistoricalAmountTrial(plan:ResolvedPlan,source:CanonicalSource,scriptHex:string):boolean{
  const proof=historicalTrials.get(plan);
  return !!proof&&isDeepStrictEqual(proof.source,source)&&proof.scriptHex===scriptHex.toLowerCase()&&proof.net>0n&&
    proof.amount===plan.flashAmount&&proof.net===plan.netProfit&&proof.token===plan.profitToken.toLowerCase();
}

/** Strict runtime programs pass actual receipts between hops without Exact.
 * Unsupported routes retain strict quoted construction; actual execution
 * profit owns amount ranking in both cases.
 * The runtime owns backend/environment, trial slots, cancellation and final sim. */
export function createBlockScanSimAmountSelector(input: {
  source: CanonicalSource;
  effectiveMids?: EffectiveMidSnapshot;
  graphEdges?: readonly TokenEdge[];
  executor: string;
  simulate(plan: ResolvedPlan, control: TrialControl): Promise<SimulationResult>;
  /** Shared zero-timer-wait multi-plan SolverBatchProbe execution (same path as Backrun/State-Stream). */
  simulateBatch?(plans: readonly ResolvedPlan[], control: TrialControl): Promise<readonly SimulationResult[]>;
  runTrial?: ReturnType<typeof createTrialLimiter>;
  record?(event: Record<string, unknown>): void;
  /** False is the frozen quoted-construction control for paired benchmarks. */
  runtimeAmounts?: boolean;
  /** Source-pinned per-token maximum-borrow entry selected once by the caller. */
  fundingActionId?: string;
  fundingId?: string;
  /** Paired execution benchmark control, not an independent search policy. */
  callbackSettlement?: boolean;
  /** When true (BotVM v4/v5), appends a 1-hop deepest `flashToken -> WETH` tail conversion on non-WETH cycles. */
  convertNonWethProfitToWeth?: boolean;
}) {
  // createSimAmountSelector issues fresh options for each solve. Weak ownership
  // prevents reuse across sources, concurrent solves or changed runtime evidence.
  type PreparedProfitTail = {
    readonly legsJson: string;
    readonly amountIn: bigint;
    readonly amountOut: bigint;
    readonly resourceKeys: ReadonlySet<string>;
  };
  type PreparedRoute = {
    legs: Array<import("../../adapters/runtime-amount-program.js").RuntimeAmountLeg & { tokenIn: string; tokenOut: string }> | null;
    legsJson: string; unsupported: number | null;
    recipes: readonly (string | undefined)[];
    settlement: ReturnType<typeof prepareRuntimeSettlement>;
    profitTail: PreparedProfitTail | null;
    callbackRejectedAtSeed: boolean;
    hintTrial: boolean;
  };
  const routes = new WeakMap<object, PreparedRoute>();
  const seedTrials = new WeakMap<object, {
    needsSeed: Promise<boolean>;
    result: Promise<AmountSimulation<ResolvedPlan>>;
  }>();

  type SelectorInput = Parameters<typeof createSimAmountSelector>[0];
  type SelectorPlan = Parameters<SelectorInput["evaluate"]>[0];
  type SelectorState = Parameters<SelectorInput["evaluate"]>[2];
  type SelectorProbe = Parameters<SelectorInput["evaluate"]>[3];
  type SelectorOpts = Parameters<SelectorInput["evaluate"]>[4];

  const ensurePreparedRoute = (
    plan: SelectorPlan,
    opts: SelectorOpts,
    session: NonNullable<SelectorOpts["strictSession"]>,
  ): { prepared: PreparedRoute; preparedHit: boolean } => {
    let prepared = routes.get(opts);
    const preparedHit = prepared !== undefined;
    if (!prepared) {
      let hintTrial = false;
      const recipeFor = (edge: TokenEdge) => {
        if (!session.needsPublishedExecutionVariant?.(edge)) return;
        const snapshot = input.effectiveMids;
        if (snapshot?.complete && isDeepStrictEqual(snapshot.source, input.source)) {
          const hint = effectiveHistoricalRankingHint(snapshot, edge);
          if (hint) { hintTrial = true; return hint.variantId; }
        }
        return publishedSolverVariant(snapshot, input.source, edge);
      };
      const recipes = plan.tokenPath.edges.map(recipeFor);
      const legs = input.runtimeAmounts === false || !session.buildRuntimeAmountLeg ? null : plan.tokenPath.edges.map((edge, index) => {
        let creditRuntimeRate: { readonly amountIn: bigint; readonly amountOut: bigint } | undefined;
        if (edge.edgeKind === "credit" || edge.leavesStandingPosition) {
          const snap = input.effectiveMids;
          const row = edge.canonicalEdgeId && snap?.complete && isDeepStrictEqual(snap.source, input.source)
            ? snap.rows.get(edge.canonicalEdgeId)
            : undefined;
          if (row?.status === "quoted" && typeof row.amountIn === "bigint" && row.amountIn > 0n &&
              typeof row.amountOut === "bigint" && row.amountOut > 0n) {
            creditRuntimeRate = { amountIn: row.amountIn, amountOut: row.amountOut };
          }
        }
        const leg = session.buildRuntimeAmountLeg({ edge, executor: input.executor, runtimeEvidence: opts.runtimeEvidence ?? [],
          variantId: recipes[index],
          ...(creditRuntimeRate === undefined ? {} : { creditRuntimeRate }) });
        return leg === null ? null : { ...leg, tokenIn: edge.tokenIn, tokenOut: edge.tokenOut };
      });
      const runtimeLegs = legs !== null && legs.every(leg => leg !== null) ? legs : null;
      const creditOnlyRuntimeGap =
        legs !== null &&
        plan.tokenPath.edges.some((edge) => edge.edgeKind === "credit" || edge.leavesStandingPosition) &&
        plan.tokenPath.edges.every(
          (edge, index) => legs[index] !== null || edge.edgeKind === "credit" || edge.leavesStandingPosition,
        );
      if (hintTrial && !runtimeLegs && !creditOnlyRuntimeGap) {
        throw Error("historical screen requires current runtime amount legs");
      }
      let profitTail: PreparedProfitTail | null = null;
      const flashTokenLower =
        plan.opportunity.kind === "block-scan-arb"
          ? plan.opportunity.flashToken.toLowerCase()
          : "";
      if (
        input.convertNonWethProfitToWeth === true &&
        runtimeLegs !== null &&
        flashTokenLower.length > 0 &&
        flashTokenLower !== WETH_LOWER &&
        session.buildRuntimeAmountLeg &&
        input.effectiveMids?.complete &&
        isDeepStrictEqual(input.effectiveMids.source, input.source)
      ) {
        const snap = input.effectiveMids;
        const usedRes = new Set<string>();
        for (const ce of plan.tokenPath.edges) {
          usedRes.add(edgeInstanceKey(ce).toLowerCase());
          for (const rk of explicitStateResourceKeys(ce) ?? []) usedRes.add(rk.toLowerCase());
        }
        type TailCand = {
          readonly edge: TokenEdge;
          readonly variantId?: string;
          readonly amountIn: bigint;
          readonly amountOut: bigint;
          readonly resSet: ReadonlySet<string>;
          readonly backbone: boolean;
          readonly score: number;
        };
        const tailCands: TailCand[] = [];
        for (const edge of input.graphEdges ?? []) {
          if (
            edge.leavesStandingPosition ||
            edge.edgeKind === "credit" ||
            edge.tokenIn.toLowerCase() !== flashTokenLower ||
            edge.tokenOut.toLowerCase() !== WETH_LOWER ||
            !edge.canonicalEdgeId
          ) {
            continue;
          }
          const row = snap.rows.get(edge.canonicalEdgeId);
          if (
            !row ||
            row.status !== "quoted" ||
            typeof row.amountIn !== "bigint" ||
            row.amountIn <= 0n ||
            typeof row.amountOut !== "bigint" ||
            row.amountOut <= 0n ||
            !effectiveRowExecutionVerified(snap, row, edge)
          ) {
            continue;
          }
          const instLow = edgeInstanceKey(edge).toLowerCase();
          if (usedRes.has(instLow)) continue;
          const resSet = new Set<string>([instLow]);
          let conflict = false;
          for (const rk of explicitStateResourceKeys(edge) ?? []) {
            const rl = rk.toLowerCase();
            if (usedRes.has(rl)) {
              conflict = true;
              break;
            }
            resSet.add(rl);
          }
          if (conflict) continue;
          let variantId: string | undefined;
          if (session.needsPublishedExecutionVariant?.(edge)) {
            variantId = row.executionVerification?.variantId;
            if (!variantId) continue;
          }
          tailCands.push({
            edge,
            variantId,
            amountIn: row.amountIn,
            amountOut: row.amountOut,
            resSet,
            backbone: edge.score === undefined || edge.score >= 25,
            score: edge.score ?? 1_000_000,
          });
        }
        tailCands.sort((a, b) => {
          if (a.backbone !== b.backbone) {
            if (a.backbone && a.amountOut * b.amountIn * 100n >= b.amountOut * a.amountIn * 98n) return -1;
            if (b.backbone && b.amountOut * a.amountIn * 100n >= a.amountOut * b.amountIn * 98n) return 1;
          }
          const diff = a.amountOut * b.amountIn - b.amountOut * a.amountIn;
          if (diff !== 0n) return diff > 0n ? -1 : 1;
          return b.score - a.score;
        });
        for (const tc of tailCands.slice(0, 4)) {
          try {
            const builtTail = session.buildRuntimeAmountLeg({
              edge: tc.edge,
              executor: input.executor,
              runtimeEvidence: opts.runtimeEvidence ?? [],
              ...(tc.variantId !== undefined ? { variantId: tc.variantId } : {}),
            });
            if (builtTail) {
              profitTail = {
                legsJson: JSON.stringify([
                  {
                    tokenIn: tc.edge.tokenIn,
                    tokenOut: ADDR.WETH,
                    program: builtTail.program,
                    ...(builtTail.inputMode !== undefined ? { inputMode: builtTail.inputMode } : {}),
                  },
                ]),
                amountIn: tc.amountIn,
                amountOut: tc.amountOut,
                resourceKeys: tc.resSet,
              };
              break;
            }
          } catch {
            // Try next candidate tail pool cleanly.
          }
        }
      }
      prepared = {
        callbackRejectedAtSeed: false,
        hintTrial,
        legs: runtimeLegs,
        legsJson: JSON.stringify(runtimeLegs),
        unsupported: legs?.filter(leg => leg === null).length ?? null,
        recipes,
        profitTail,
        settlement: profitTail !== null || hintTrial || input.callbackSettlement === false || !runtimeLegs ||
          !runtimeLegs.at(-1)?.settlement?.deferredInput ||
          plan.tokenPath.edges.some(edge => session.blocksPrefixInversion(edge)) ? null : prepareRuntimeSettlement({
            legs: runtimeLegs, executor: input.executor,
            build: (index, request) => session.buildRuntimeAmountLeg({ edge: plan.tokenPath.edges[index]!, executor: input.executor,
              runtimeEvidence: opts.runtimeEvidence ?? [], settlement: request, variantId: recipes[index] }),
          }),
      };
      routes.set(opts, prepared);
    }
    return { prepared, preparedHit };
  };

  const evaluateSingle = (
    plan: SelectorPlan,
    amount: bigint,
    state: SelectorState,
    probe: SelectorProbe,
    opts: SelectorOpts,
    control: TrialControl,
  ): Promise<AmountSimulation<ResolvedPlan>> => {
      const run = input.runTrial ?? (async (_control: TrialControl, work: () => Promise<AmountSimulation<ResolvedPlan>>) => work());
      const isSeed = plan.opportunity.kind === "block-scan-arb" &&
        amount === plan.opportunity.searchSeed.searchCenter;
      let reportPreparation: ((needsSeed: boolean) => void) | undefined;
      const runTrial = (queuedAt = performance.now()) =>
        run(control, async (): Promise<AmountSimulation<ResolvedPlan>> => {
        const queueMs = performance.now() - queuedAt;
        const session = opts.strictSession!;
        if (plan.opportunity.kind !== "block-scan-arb" ||
            probe.executor.toLowerCase() !== input.executor.toLowerCase() ||
            !isDeepStrictEqual(session.source, input.source)) {
          throw new Error("sim amount selector execution/source mismatch");
        }
        const tolerance = opts.quoteToleranceRawUnits ?? 0n;
        assertExecutionRounding(tolerance);
        const controlledState = withStateCallControl(state, control);
        const identity = { routeId: blockScanRouteId(plan.tokenPath.edges), sourceBlockHash: input.source.hash,
          flashToken: plan.opportunity.flashToken.toLowerCase(), amount: amount.toString() };
        try {
          const quoteStart = performance.now();
          const { prepared, preparedHit } = ensurePreparedRoute(plan, opts, session);
          reportPreparation?.(prepared.settlement !== null);
          const runtimeLegs = prepared.legs;
          const settlement = prepared.callbackRejectedAtSeed ? null
            : prepared.settlement?.(amount, plan.opportunity.targetNetProfit ?? 1n) ?? null;
          input.record?.({ type: "sim_amount_construction", mode: runtimeLegs ? "runtime-actual" : "quoted",
            ...identity,
            hops: plan.tokenPath.edges.length, unsupportedLegs: prepared.unsupported, preparedHit, callbackRejectedAtSeed: prepared.callbackRejectedAtSeed, queueMs, preparationMs: performance.now() - quoteStart });
          const creditDebtBps = session.creditDebtBpsCandidates?.({ edges: plan.tokenPath.edges }).find((bps) => bps > 0n);
          const propagated = runtimeLegs ? null : await propagateAmountsWithRawOutputs(plan.tokenPath, amount, controlledState, {
            executor: input.executor, strictSession: session, runtimeEvidence: opts.runtimeEvidence ?? [],
            ...(creditDebtBps !== undefined ? { fluidDebtBps: creditDebtBps } : {}),
            executionVariantForEdge: (edge, index) =>
              session.needsPublishedExecutionVariant?.(edge)
                ? (prepared.recipes[index] ?? publishedSolverVariant(input.effectiveMids, input.source, edge))
                : undefined,
            adapterWorkControl: control, safetyBps: opts.quoteSafetyBps ?? 10000n,
            toleranceRawUnits: tolerance, shouldStop: () => control.signal.aborted,
            onExactCall: () => { if (opts.timing) opts.timing.hopExactCalls++; },
          });
          if (opts.timing) opts.timing.quoteMs += performance.now() - quoteStart;
          const actions = session.fundingChoices(plan.opportunity.flashToken, amount).filter(choice =>
            (input.fundingActionId === undefined || choice.actionAdapterId === input.fundingActionId) &&
            (input.fundingId === undefined || choice.fundingId === input.fundingId));
          if (input.fundingActionId !== undefined && input.fundingId === undefined && actions.length > 1)
            throw new Error("sim amount selector fixed funding action requires a provider fundingId");
          if (!actions.length) throw new Error("sim amount selector missing verified funding action");
          let best: AmountSimulation<ResolvedPlan> = { success: false, reason: "no positive executable funding action" };
          for (const action of [...(settlement ? [null] : []), ...actions]) {
            control.signal.throwIfAborted();
            const buildStart = performance.now();
            const activeTail =
              action !== null &&
              runtimeLegs !== null &&
              prepared.profitTail !== null &&
              (!action.liquidityResourceKey ||
                !prepared.profitTail.resourceKeys.has(action.liquidityResourceKey.toLowerCase()))
                ? prepared.profitTail
                : null;
            const root = action === null ? settlement! : runtimeLegs ? session.buildFundingRoot({ actionAdapterId: action.actionAdapterId, fundingId: action.fundingId,
              asset: plan.opportunity.flashToken, amount, minProfit: plan.opportunity.targetNetProfit ?? 1n,
              children: [{ adapterId: "runtime-amount-flow", target: input.executor,
                tokenIn: plan.opportunity.flashToken, tokenOut: plan.opportunity.flashToken, amount,
                params: {
                  legs: prepared.legsJson,
                  ...(activeTail ? { profitTailLegs: activeTail.legsJson } : {}),
                  quoteToleranceRawUnits: tolerance,
                  minimumReturn: amount + (plan.opportunity.targetNetProfit ?? 1n),
                }, children: [] }],
            }) : await buildResolvedPlanFromPath(plan.tokenPath, plan.opportunity.flashToken, amount,
              propagated!.amounts, input.executor, controlledState, plan.opportunity.targetNetProfit ?? 1n,
              action.actionAdapterId, propagated!.rawOutputs, session, propagated!.exactHandles, tolerance, action.fundingId);
            if (opts.timing) opts.timing.planBuildMs += performance.now() - buildStart;
            const tailFlashWeth =
              activeTail && activeTail.amountIn > 0n
                ? (amount * activeTail.amountOut) / activeTail.amountIn
                : undefined;
            const candidate: ResolvedPlan = {
              root,
              flashAmount: amount,
              ...(tailFlashWeth !== undefined && tailFlashWeth > 0n ? { flashAmountWeth: tailFlashWeth } : {}),
              profitToken: activeTail ? ADDR.WETH : plan.opportunity.profitToken,
              netProfit: 0n,
              templateName: plan.templateName,
            };
            const simStart = performance.now();
            let sim: SimulationResult;
            try { sim = await input.simulate(candidate, { ...control,
              onSimulationTiming: input.record ? timing => input.record!({ type: "sim_amount_phase", ...identity,
                settlementMode: action === null ? "deferred-input" : "funded", ...timing }) : undefined }); }
            finally { if (opts.timing) opts.timing.simMs += performance.now() - simStart; }
            // Draining a speculative sibling must not turn a real RPC/source
            // failure into this route's P rejection. A returned provider fault
            // has the same authority as the same fault thrown by simulate().
            if (sim.profitToken.toLowerCase() !== candidate.profitToken.toLowerCase()) {
              throw new Error("sim amount selector profit token mismatch");
            }
            if (sim.success && sim.failure) throw new Error("inconsistent amount simulation result");
            const executionRevert = sim.failure?.kind === "revert" && sim.failure.code === "TRANSACTION_REVERTED";
            if (!sim.success && !executionRevert && (sim.failure || sim.netProfit > 0n)) {
              throw sim.failure?.cause ?? new Error("non-economic amount simulation failure");
            }
            control.signal.throwIfAborted();
            input.record?.({ type: "sim_amount_execution", mode: runtimeLegs ? "runtime-actual" : "quoted",
              ...identity, fundingActionId: action?.actionAdapterId ?? null, fundingId: action?.fundingId ?? null, settlementMode: action === null ? "deferred-input" : "funded",
              amount: amount.toString(), success: sim.success, gasUsed: sim.gasUsed.toString(),
              grossProfit: sim.grossProfit.toString(), netProfit: sim.netProfit.toString(),
              failureKind: sim.failure?.kind ?? null, failureCode: sim.failure?.code ?? null });
            if (!sim.success) {
              // A callback funding choice at P belongs only to this solve.
              if (action === null && isSeed) {
                prepared.callbackRejectedAtSeed = true;
                input.record?.({ type: "sim_amount_funding_policy", ...identity,
                  mode: "funded", reason: executionRevert ? "seed-callback-reverted" : "seed-callback-nonpositive" });
              }
              continue;
            }
            if (sim.netProfit > 0n && (!best.success || sim.netProfit > best.profit)) {
              const value={ ...candidate, netProfit: sim.netProfit };
              if(prepared.hintTrial){
                if(!sim.scriptHex||!/^0x(?:[0-9a-f]{2})+$/i.test(sim.scriptHex))throw Error("positive historical-screen trial lacks simulated bytes");
                historicalTrials.set(value,{source:Object.freeze({...input.source}),scriptHex:sim.scriptHex.toLowerCase(),
                  amount:value.flashAmount,net:sim.netProfit,token:sim.profitToken.toLowerCase()});
              }
              selectedAmountResults.set(value, sim);
              best = { success: true, profit: sim.netProfit, value };
            }
            // The existing funded construction remains available when the
            // deferred composition cannot execute at this amount/state.
            if (action === null && best.success) break;
          }
          return best;
        } catch (error) {
          const failure = error instanceof BlockScanFamilyAttributedError ? error.failureCause : error;
          const exactReason = failure instanceof Error && failure.message.startsWith("strict exact unresolved for ")
            ? failure.message.slice(failure.message.lastIndexOf(": ") + 2) : null;
          // Record public route/amount identity and local categories, not raw
          // provider messages, URLs, request bodies or cancellation reasons.
          input.record?.({ type: "sim_amount_failure", ...identity,
            sourceBlock: input.source.number, generation: input.source.generation,
            familyId: error instanceof BlockScanFamilyAttributedError ? error.familyId : null,
            failureStage: error instanceof BlockScanFamilyAttributedError ? error.stage : null,
            quoteContext: error instanceof BlockScanFamilyAttributedError ? error.quoteContext : null,
            failureName: failure instanceof Error ? failure.name : "unknown",
            exactReasonCode: exactReason?.replace(/https?:\/\/[^\s"'`]+/gi, "[redacted]").slice(0,1024) ?? null,
            aborted: control.signal.aborted });
          if (control.signal.aborted && isStateCallAbortedError(error) && error.kind === "signal") {
            throw control.signal.reason;
          }
          // Attribution alone is not economic proof: that wrapper also holds
          // source/RPC failures. Only explicit amount evidence is skippable.
          const cause = error instanceof BlockScanFamilyAttributedError ? error.failureCause : error;
          if (cause instanceof AmountNotExecutableError) {
            return { success: false, reason: "amount-not-executable" };
          }
          throw error;
        }
      });
      if (isSeed) {
        const needsSeed = new Promise<boolean>(resolve => { reportPreparation = resolve; });
        const result = runTrial();
        seedTrials.set(opts, { needsSeed, result });
        void result.then(() => reportPreparation?.(true), () => reportPreparation?.(true));
        return result;
      }
      return (async () => {
        const seed = seedTrials.get(opts);
        if (!seed) throw new Error("sim amount selection lacks its seed trial");
        // Only a deferred-payment funding choice requires the seed result.
        // Wait outside the shared limiter so unrelated routes can progress.
        if (await seed.needsSeed) {
          const result = await seed.result;
          control.signal.throwIfAborted();
          if (!result.success || result.profit <= 0n) return { success: false, reason: "nonpositive-seed" };
        }
        return runTrial();
      })();
  };

  return createSimAmountSelector({
    record: input.record,
    evaluate: evaluateSingle,
    ...(input.simulateBatch
      ? {
          async evaluateBatch(plan, amounts, state, probe, opts, control) {
            if (amounts.length <= 1) {
              return Promise.all(amounts.map((a) => evaluateSingle(plan, a, state, probe, opts, control)));
            }
            const session = opts.strictSession!;
            if (
              plan.opportunity.kind !== "block-scan-arb" ||
              probe.executor.toLowerCase() !== input.executor.toLowerCase() ||
              !isDeepStrictEqual(session.source, input.source)
            ) {
              throw new Error("sim amount selector execution/source mismatch");
            }
            const p = plan.opportunity.searchSeed.searchCenter;
            const includesSeed = amounts.includes(p);
            if (!includesSeed) {
              const seed = seedTrials.get(opts);
              if (!seed) throw new Error("sim amount selection lacks its seed trial");
              if (await seed.needsSeed) {
                const seedResult = await seed.result;
                control.signal.throwIfAborted();
                if (!seedResult.success || seedResult.profit <= 0n) {
                  return amounts.map(() => ({ success: false as const, reason: "nonpositive-seed" }));
                }
              }
            }
            const tolerance = opts.quoteToleranceRawUnits ?? 0n;
            assertExecutionRounding(tolerance);
            const routeId = blockScanRouteId(plan.tokenPath.edges);
            const flashToken = plan.opportunity.flashToken;
            const flashTokenLower = flashToken.toLowerCase();
            const minProfit = plan.opportunity.targetNetProfit ?? 1n;

            const quoteStart = performance.now();
            const { prepared, preparedHit } = ensurePreparedRoute(plan, opts, session);
            if (opts.timing) opts.timing.quoteMs += performance.now() - quoteStart;
            if (!prepared.legs || (includesSeed && prepared.settlement !== null)) {
              return Promise.all(amounts.map((a) => evaluateSingle(plan, a, state, probe, opts, control)));
            }

            const run =
              input.runTrial ??
              (async <R>(_control: TrialControl, work: () => Promise<R>) => work());
            const queuedAt = performance.now();
            const batchPromise = run(control, async (): Promise<readonly AmountSimulation<ResolvedPlan>[]> => {
              const queueMs = performance.now() - queuedAt;
              const bestByIdx: AmountSimulation<ResolvedPlan>[] = amounts.map(() => ({
                success: false,
                reason: "no positive executable funding action",
              }));

              const buildStart = performance.now();
              const actionsByIdx = amounts.map((amount) => {
                const actions = session.fundingChoices(flashToken, amount).filter((choice) =>
                  (input.fundingActionId === undefined || choice.actionAdapterId === input.fundingActionId) &&
                  (input.fundingId === undefined || choice.fundingId === input.fundingId),
                );
                if (input.fundingActionId !== undefined && input.fundingId === undefined && actions.length > 1) {
                  throw new Error("sim amount selector fixed funding action requires a provider fundingId");
                }
                if (!actions.length) throw new Error("sim amount selector missing verified funding action");
                return actions;
              });

              interface BatchTrialSpec {
                readonly amountIdx: number;
                readonly amount: bigint;
                readonly action: (typeof actionsByIdx)[number][number] | null;
                readonly candidate: ResolvedPlan;
              }
              const makeFundedCandidate = (amount: bigint, action: (typeof actionsByIdx)[number][number]): ResolvedPlan => {
                const activeTail =
                  prepared.profitTail !== null &&
                  (!action.liquidityResourceKey ||
                    !prepared.profitTail.resourceKeys.has(action.liquidityResourceKey.toLowerCase()))
                    ? prepared.profitTail
                    : null;
                const tailFlashWeth =
                  activeTail && activeTail.amountIn > 0n
                    ? (amount * activeTail.amountOut) / activeTail.amountIn
                    : undefined;
                return {
                  root: session.buildFundingRoot({
                    actionAdapterId: action.actionAdapterId,
                    fundingId: action.fundingId,
                    asset: flashToken,
                    amount,
                    minProfit,
                    children: [{
                      adapterId: "runtime-amount-flow",
                      target: input.executor,
                      tokenIn: flashToken,
                      tokenOut: flashToken,
                      amount,
                      params: {
                        legs: prepared.legsJson,
                        ...(activeTail ? { profitTailLegs: activeTail.legsJson } : {}),
                        quoteToleranceRawUnits: tolerance,
                        minimumReturn: amount + minProfit,
                      },
                      children: [],
                    }],
                  }),
                  flashAmount: amount,
                  ...(tailFlashWeth !== undefined && tailFlashWeth > 0n ? { flashAmountWeth: tailFlashWeth } : {}),
                  profitToken: activeTail ? ADDR.WETH : plan.opportunity.profitToken,
                  netProfit: 0n,
                  templateName: plan.templateName,
                };
              };

              for (let i = 0; i < amounts.length; i++) {
                input.record?.({
                  type: "sim_amount_construction",
                  mode: "runtime-actual",
                  routeId,
                  sourceBlockHash: input.source.hash,
                  flashToken: flashTokenLower,
                  amount: amounts[i]!.toString(),
                  hops: plan.tokenPath.edges.length,
                  unsupportedLegs: prepared.unsupported,
                  preparedHit: preparedHit || i > 0,
                  callbackRejectedAtSeed: prepared.callbackRejectedAtSeed,
                  queueMs,
                  preparationMs: 0,
                });
              }

              const runWave = async (specs: readonly BatchTrialSpec[]): Promise<void> => {
                if (specs.length === 0) return;
                control.signal.throwIfAborted();
                const simStart = performance.now();
                let sims: readonly SimulationResult[];
                try {
                  sims = await input.simulateBatch!(
                    specs.map((s) => s.candidate),
                    {
                      ...control,
                      onSimulationTiming: input.record
                        ? (timing) =>
                            input.record!({
                              type: "sim_amount_phase",
                              routeId,
                              sourceBlockHash: input.source.hash,
                              flashToken: flashTokenLower,
                              amount: specs[0]!.amount.toString(),
                              settlementMode: specs[0]!.action === null ? "deferred-input" : "funded",
                              ...timing,
                            })
                        : undefined,
                    },
                  );
                } finally {
                  if (opts.timing) opts.timing.simMs += performance.now() - simStart;
                }
                if (sims.length !== specs.length) {
                  throw new Error("sim amount selector batch simulation returned mismatched result count");
                }
                control.signal.throwIfAborted();
                for (let k = 0; k < specs.length; k++) {
                  const spec = specs[k]!;
                  const sim = sims[k]!;
                  if (sim.profitToken.toLowerCase() !== spec.candidate.profitToken.toLowerCase()) {
                    throw new Error("sim amount selector profit token mismatch");
                  }
                  if (sim.success && sim.failure) throw new Error("inconsistent amount simulation result");
                  const executionRevert =
                    sim.failure?.kind === "revert" && sim.failure.code === "TRANSACTION_REVERTED";
                  if (!sim.success && !executionRevert && (sim.failure || sim.netProfit > 0n)) {
                    throw sim.failure?.cause ?? new Error("non-economic amount simulation failure");
                  }
                  input.record?.({
                    type: "sim_amount_execution",
                    mode: "runtime-actual",
                    routeId,
                    sourceBlockHash: input.source.hash,
                    flashToken: flashTokenLower,
                    fundingActionId: spec.action?.actionAdapterId ?? null,
                    fundingId: spec.action?.fundingId ?? null,
                    settlementMode: spec.action === null ? "deferred-input" : "funded",
                    amount: spec.amount.toString(),
                    success: sim.success,
                    gasUsed: sim.gasUsed.toString(),
                    grossProfit: sim.grossProfit.toString(),
                    netProfit: sim.netProfit.toString(),
                    failureKind: sim.failure?.kind ?? null,
                    failureCode: sim.failure?.code ?? null,
                  });
                  if (!sim.success || sim.netProfit <= 0n) continue;
                  const prev = bestByIdx[spec.amountIdx]!;
                  if (!prev.success || sim.netProfit > prev.profit) {
                    const value: ResolvedPlan = { ...spec.candidate, netProfit: sim.netProfit };
                    if (prepared.hintTrial) {
                      if (!sim.scriptHex || !/^0x(?:[0-9a-f]{2})+$/i.test(sim.scriptHex)) {
                        throw Error("positive historical-screen trial lacks simulated bytes");
                      }
                      historicalTrials.set(value, {
                        source: Object.freeze({ ...input.source }),
                        scriptHex: sim.scriptHex.toLowerCase(),
                        amount: value.flashAmount,
                        net: value.netProfit,
                        token: value.profitToken.toLowerCase(),
                      });
                    }
                    selectedAmountResults.set(value, sim);
                    bestByIdx[spec.amountIdx] = { success: true, profit: sim.netProfit, value };
                  }
                }
              };

              const tryDeferred = !prepared.callbackRejectedAtSeed && prepared.settlement !== null;
              if (tryDeferred) {
                const deferredSpecs: BatchTrialSpec[] = [];
                for (let i = 0; i < amounts.length; i++) {
                  const amount = amounts[i]!;
                  const root = prepared.settlement!(amount, minProfit);
                  if (!root) continue;
                  deferredSpecs.push({
                    amountIdx: i,
                    amount,
                    action: null,
                    candidate: {
                      root,
                      flashAmount: amount,
                      profitToken: plan.opportunity.profitToken,
                      netProfit: 0n,
                      templateName: plan.templateName,
                    },
                  });
                }
                if (opts.timing) opts.timing.planBuildMs += performance.now() - buildStart;
                await runWave(deferredSpecs);

                const fallbackBuildStart = performance.now();
                const fallbackSpecs: BatchTrialSpec[] = [];
                for (let i = 0; i < amounts.length; i++) {
                  if (bestByIdx[i]!.success) continue;
                  for (const action of actionsByIdx[i]!) {
                    fallbackSpecs.push({
                      amountIdx: i,
                      amount: amounts[i]!,
                      action,
                      candidate: makeFundedCandidate(amounts[i]!, action),
                    });
                  }
                }
                if (opts.timing) opts.timing.planBuildMs += performance.now() - fallbackBuildStart;
                await runWave(fallbackSpecs);
              } else {
                const fundedSpecs: BatchTrialSpec[] = [];
                for (let i = 0; i < amounts.length; i++) {
                  for (const action of actionsByIdx[i]!) {
                    fundedSpecs.push({
                      amountIdx: i,
                      amount: amounts[i]!,
                      action,
                      candidate: makeFundedCandidate(amounts[i]!, action),
                    });
                  }
                }
                if (opts.timing) opts.timing.planBuildMs += performance.now() - buildStart;
                await runWave(fundedSpecs);
              }

              return bestByIdx;
            });
            if (includesSeed) {
              const seedIdx = amounts.indexOf(p);
              const seedResult = batchPromise.then((res) => res[seedIdx]!);
              void seedResult.catch(() => {});
              seedTrials.set(opts, { needsSeed: Promise.resolve(false), result: seedResult });
            }
            return batchPromise;
          },
        }
      : {}),
  });
}

type BlockScanAmountSelectorFactory = NonNullable<BlockScanRuntimeLoopDependencies["amountSelectorFactory"]>;

export function createBlockScanLiveAmountSelectorFactory(input: {
  executor: string;
  quoteConcurrency: number;
  singleFunding?: boolean;
  convertNonWethProfitToWeth?: boolean;
  simRejects: BlockScanSimRejectCache;
  poolRevertAttributor?: BlockScanPoolRevertAttributor;
  record?(input: {
    source: Parameters<BlockScanAmountSelectorFactory>[0]["source"];
    workerIndex: number;
    event: Record<string, unknown>;
  }): void;
}): BlockScanAmountSelectorFactory {
  const runTrial = createTrialLimiter(input.quoteConcurrency);
  return ({ source, workerIndex, simulate, simulateBatch, effectiveMids, graphEdges }) => {
    let sequence = 0;
    return {
      async solve(plan, state, probe, opts) {
        const searchId = ++sequence;
        const p =
          plan.opportunity.kind === "block-scan-arb"
            ? plan.opportunity.searchSeed.searchCenter
            : 0n;
        const pTrials: { plan: ResolvedPlan; sim: SimulationResult }[] = [];
        const diagnosticDeadlineAtMs = Math.min(
          opts?.deadlineAtMs ?? Infinity,
          Date.now() + (opts?.deadlineMs ?? 3000),
        );
        const fundingToken =
          plan.opportunity.kind === "block-scan-arb" ? plan.opportunity.flashToken : undefined;
        const funding =
          input.singleFunding && fundingToken !== undefined
            ? opts?.strictSession?.fundingProjection().sources.get(fundingToken.toLowerCase())
            : undefined;
        if (input.singleFunding && funding === undefined) {
          throw new Error("single funding selection lacks a verified token source");
        }
        if (funding !== undefined) {
          input.record?.({
            source,
            workerIndex,
            event: {
              type: "funding_selected",
              searchId,
              token: fundingToken,
              fundingActionId: funding.adapterId,
              fundingId: funding.fundingId,
              maxBorrow: funding.amount,
              policy: "max-borrow-per-token",
            },
          });
        }
        const selector = createBlockScanSimAmountSelector({
          source,
          executor: input.executor,
          runTrial,
          effectiveMids,
          graphEdges,
          fundingActionId: funding?.adapterId,
          fundingId: funding?.fundingId,
          convertNonWethProfitToWeth: input.convertNonWethProfitToWeth,
          async simulate(candidate, control) {
            const sim = await simulate(candidate, control);
            if (p > 0n && candidate.flashAmount === p) pTrials.push({ plan: candidate, sim });
            return sim;
          },
          ...(simulateBatch
            ? {
                async simulateBatch(candidates: readonly ResolvedPlan[], control: TrialControl) {
                  const sims = await simulateBatch(candidates, control);
                  if (p > 0n) {
                    for (let i = 0; i < candidates.length; i++) {
                      if (candidates[i]!.flashAmount === p && sims[i]) {
                        pTrials.push({ plan: candidates[i]!, sim: sims[i]! });
                      }
                    }
                  }
                  return sims;
                },
              }
            : {}),
          record:
            input.record === undefined
              ? undefined
              : (event) =>
                  input.record!({
                    source,
                    workerIndex,
                    event: { ...event, searchId },
                  }),
        });
        try {
          return await selector.solve(plan, state, probe, opts);
        } catch (error) {
          if (
            error instanceof SimAmountNoOpportunityError &&
            error.status !== "deadline" &&
            pTrials.length > 0 &&
            pTrials.every(
              ({ sim }) =>
                !sim.success &&
                sim.failure?.kind === "revert" &&
                sim.failure.code === "TRANSACTION_REVERTED",
            ) &&
            plan.opportunity.kind === "block-scan-arb"
          ) {
            const seedEdges = plan.opportunity.seedEdges;
            const routeId = blockScanRouteId(seedEdges);
            input.simRejects.record(routeId, pTrials[0]!.sim, { amount: p, p });
            input.record?.({
              source,
              workerIndex,
              event: {
                type: "p_revert_recorded",
                searchId,
                routeId,
                p,
                pTrials: pTrials.length,
                edges: seedEdges,
              },
            });
            const trials = [...pTrials];
            const signal = opts?.signal ?? new AbortController().signal;
            try {
              void Promise.resolve(
                input.poolRevertAttributor?.record({
                  source,
                  edges: seedEdges,
                  p,
                  trials,
                  signal,
                  deadlineAtMs: diagnosticDeadlineAtMs,
                }),
              ).catch(() => {});
            } catch {
              /* Non-blocking attribution cannot alter solver outcome. */
            }
          }
          throw error;
        }
      },
    };
  };
}
