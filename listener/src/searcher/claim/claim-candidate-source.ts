import { getAddress } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  type BribePaymentMode,
} from "../../shared/coinbase-bribe.js";
import {
  resolveBlockScanExecutionRounding,
} from "../../shared/executor/amount-rounding.js";
import {
  buildSettledBundleSubmission,
  buildSettledEvaluatedWave,
  settleVerifiedExecution,
  type SettledExecutionDecision,
} from "../execution/execution-settlement.js";
import { runFinalSimWithLowering } from "../simulator/final-sim-lowering.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import { publishedEffectiveEnumerationMids } from "../blockscan-eth-view.js";
import { createBlockScanHistoricalScreen } from "../detector/blockscan-scanner-production.js";
import type { ResolvedBlockScanQuote } from "../detector/blockscan-scanner-core.js";
import {
  evaluateEv,
  type EvEvaluation,
  type EvPolicy,
} from "../ev-evaluator.js";
import {
  DryRunBundleRouter,
  type BundleRouter,
  type BundleSubmission,
} from "../execution/bundle-router.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { ProfitTokenValuation } from "../profit-token-valuation.js";
import { createScannedProfitTokenValuation } from "../scanned-profit-token-valuation.js";
import type {
  EthSimulateV1PrefixCall,
  EthSimulateV1Simulator,
} from "../simulator/eth-simulate-v1.js";
import type { SimulationResult } from "../simulator/botvm-simulator.js";
import type { BlockTouchedObservation } from "../blockscan-touched-state.js";
import type { ObservedLogLike } from "../backrun/victim-touch.js";
import {
  verifyEthSimulateV1ClaimProof,
} from "../venues/declarative-claim-proof.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import {
  buildClaimExitPlan,
  extractExitScreenEdges,
  selectClaimExitPaths,
  type ClaimBuiltPlan,
  type ClaimCompiledExitLeg,
  type ClaimExitCandidate,
} from "./claim-exit-planner.js";
import type {
  ClaimInstance,
  ClaimRegistry,
} from "./claim-registry.js";
import {
  readClaimSurplus,
  type ClaimQuote,
  type ClaimSurplusBatchTransport,
  type ClaimSurplusSnapshot,
} from "./claim-surplus-reader.js";

export interface ClaimEvCandidateResult {
  readonly claimQuote: ClaimQuote;
  readonly candidate: ClaimExitCandidate;
  readonly built: ClaimBuiltPlan;
  readonly simulation: SimulationResult;
  readonly lowered: boolean;
  readonly loweredMode?: string;
  readonly loweredSavedGas?: bigint;
  readonly ev: EvEvaluation;
  readonly settlement: SettledExecutionDecision;
  readonly effectiveBribeMode: BribePaymentMode;
  readonly executeCalldataHex: string;
}

export interface ClaimInstanceDiagnostic {
  readonly target: string;
  readonly tokenOut: string;
  readonly sideKey: string;
  readonly surplus: bigint;
  readonly status:
    | "proof_failed"
    | "no_exit_path"
    | "compile_failed"
    | "sim_failed"
    | "below_ev_gate"
    | "admitted";
  readonly reason?: string;
}

export interface ClaimEvaluationReport {
  readonly source: CanonicalSource;
  readonly dirtyInstancesCount: number;
  readonly positiveSurplusCount: number;
  readonly snapshot: ClaimSurplusSnapshot;
  readonly diagnostics: readonly ClaimInstanceDiagnostic[];
  readonly winner: ClaimEvCandidateResult | null;
  /** Single canonical settled+lowered wave shared identically by `onWaveReady` and callers (zero re-packing). */
  readonly settledWave: BackrunEvaluatedWave | null;
  readonly recordedSubmissions: readonly BundleSubmission[];
}

export interface EvaluateClaimOpportunitiesInput {
  readonly registry: ClaimRegistry;
  readonly source: CanonicalSource;
  readonly header: BlockScanObservedHeader;
  readonly pricingSnapshot: BlockScanStateSnapshot;
  readonly settlementTokens: ReadonlySet<string>;
  readonly executor: string;
  readonly owner: string;
  readonly rpcUrl: string;
  readonly provider: Parameters<typeof evaluateEv>[0];
  readonly simulator: Pick<EthSimulateV1Simulator, "simulate"> &
    Partial<Pick<EthSimulateV1Simulator, "tryLowerProfitablePlan">>;
  readonly dryRunOnly: boolean;
  readonly bundleRouter?: BundleRouter;
  readonly victimTxHash?: string;
  readonly victimSource?: BackrunEvaluatedWave["victimSource"];
  readonly bribeBps: number;
  readonly configuredBribeMode?: BribePaymentMode;
  readonly minNetEth?: bigint;
  readonly profitHaircutBps?: number;
  readonly evGate?: boolean;
  readonly bribeAllAboveGas?: boolean;
  readonly preferRawEntry?: boolean;
  readonly walletBalanceWei?: bigint;
  readonly walletFloorWei?: bigint;
  readonly nativeSweepSupported?: boolean;
  readonly fastV3SweepSupported?: boolean;
  readonly allowPriorityFeeAutoSelect?: boolean;
  readonly getOwnerAvailableEthWei?: () => Promise<bigint> | bigint;
  readonly executionRoundingRawUnits?: bigint;
  readonly valuation?: ProfitTokenValuation;
  readonly dirtyInput?: {
    readonly observations?: readonly BlockTouchedObservation[];
    readonly logs?: readonly ObservedLogLike[];
    readonly calledAddresses?: readonly string[];
    readonly touchedAddresses?: readonly string[];
    readonly targetKeys?: readonly string[];
  };
  readonly preverifiedInstances?: readonly ClaimInstance[];
  readonly surplusTransport?: ClaimSurplusBatchTransport;
  readonly readPrefixCalls?: readonly EthSimulateV1PrefixCall[];
  readonly simPrefixCalls?: readonly EthSimulateV1PrefixCall[];
  readonly postVictimQuotes?: ReadonlyMap<
    string,
    { readonly edge: TokenEdge; readonly amountIn: bigint; readonly amountOut: bigint }
  >;
  readonly compileExitLeg: (edge: TokenEdge) => ClaimCompiledExitLeg | null;
  readonly prepareExitEdges?: (edgeIds: readonly string[]) => Promise<void>;
  readonly verifyClaimProof?: (input: {
    readonly quote: ClaimQuote;
    readonly source: CanonicalSource;
    readonly executor: string;
    readonly prefixCalls?: readonly EthSimulateV1PrefixCall[];
  }) => Promise<void>;
  readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
  readonly signal?: AbortSignal;
  readonly deadlineAtMs?: number;
}

function emptyReport(source: CanonicalSource): ClaimEvaluationReport {
  return Object.freeze({
    source,
    dirtyInstancesCount: 0,
    positiveSurplusCount: 0,
    snapshot: Object.freeze({
      source,
      quotes: Object.freeze([]),
      claimByToken: new Map(),
      quotesByActionGroup: new Map(),
      skippedDeficitGroups: Object.freeze([]),
      instancesRead: 0,
      batchedCallsCount: 0,
    }),
    diagnostics: Object.freeze([]),
    winner: null,
    settledWave: null,
    recordedSubmissions: Object.freeze([]),
  });
}

function sharedQuoteScreen(
  pricingSnapshot: BlockScanStateSnapshot,
): ReadonlyMap<string, ResolvedBlockScanQuote> {
  const publishedMids =
    pricingSnapshot.effectiveMids !== undefined
      ? publishedEffectiveEnumerationMids(pricingSnapshot)
      : undefined;
  const currentMap = publishedMids ?? new Map<string, ResolvedBlockScanQuote>();
  const screen = createBlockScanHistoricalScreen(
    pricingSnapshot.effectiveMids,
    pricingSnapshot.graph.edges,
    currentMap,
  );
  return screen?.mids ?? currentMap;
}

/**
 * Evaluates dirty claim instances at `source` (top-of-block for BlockScan OR post-victim
 * for Backrun), verifies positive claims via the declarative claim proof gate, selects the
 * best <=2-hop `CLAIM_EXIT` plan against the flash-loanable settlement set, final-simulates
 * with `EthSimulateV1Simulator`, and evaluates net EV + bribe policy (coinbase-transfer only
 * when settling in WETH; otherwise gas-priority-fee). Dry-run only in P0.
 */
export async function evaluateClaimOpportunities(
  input: EvaluateClaimOpportunitiesInput,
): Promise<ClaimEvaluationReport> {
  if (!input.dryRunOnly) {
    if (input.evGate === false) {
      throw new Error("live claim submission requires evGate=true");
    }
    if (input.bundleRouter === undefined && input.onWaveReady === undefined) {
      throw new Error("live claim submission requires an active bundleRouter or onWaveReady executor");
    }
  } else if (input.bundleRouter !== undefined && !(input.bundleRouter instanceof DryRunBundleRouter)) {
    throw new Error("dry-run claim evaluation requires DryRunBundleRouter");
  }

  const evalStartedAt = performance.now();
  const executor = getAddress(input.executor).toLowerCase();
  const dirtyInstances =
    input.preverifiedInstances ??
    (await input.registry.resolveDirtyInstances({
      ...(input.dirtyInput ?? {}),
      source: input.source,
    }));

  if (dirtyInstances.length === 0) {
    return emptyReport(input.source);
  }

  const readPrefixCalls = input.readPrefixCalls ?? [];
  const simPrefixCalls = input.simPrefixCalls ?? readPrefixCalls;

  const surplusSnapshot = await readClaimSurplus(dirtyInstances, {
    source: input.source,
    registry: input.registry,
    prefixCalls: readPrefixCalls,
    transport: input.surplusTransport,
    rpcUrl: input.rpcUrl,
    blockOverrides: {
      number: `0x${(input.source.number + 1).toString(16)}`,
      time: `0x${(input.header.timestamp + 12).toString(16)}`,
      baseFeePerGas: "0x0",
    },
    signal: input.signal,
  });

  if (surplusSnapshot.quotes.length === 0) {
    return Object.freeze({
      source: input.source,
      dirtyInstancesCount: dirtyInstances.length,
      positiveSurplusCount: 0,
      snapshot: surplusSnapshot,
      diagnostics: Object.freeze([]),
      winner: null,
      settledWave: null,
      recordedSubmissions: Object.freeze([]),
    });
  }

  const screenMap = sharedQuoteScreen(input.pricingSnapshot);
  const exitEdges = extractExitScreenEdges(screenMap, input.postVictimQuotes);
  const valuation =
    input.valuation ??
    createScannedProfitTokenValuation(input.pricingSnapshot, input.source);
  const configuredBribeMode = input.configuredBribeMode ?? "gas-priority-fee";
  const minNetEth = input.minNetEth ?? 0n;
  const deadlineAtMs = input.deadlineAtMs ?? Date.now() + 10_000;
  const signal = input.signal ?? new AbortController().signal;
  const executionRoundingRawUnits =
    input.executionRoundingRawUnits ?? resolveBlockScanExecutionRounding();

  const verifyProof =
    input.verifyClaimProof ??
    (async (proofInput: {
      readonly quote: ClaimQuote;
      readonly source: CanonicalSource;
      readonly executor: string;
      readonly prefixCalls?: readonly EthSimulateV1PrefixCall[];
    }) => {
      const groupQuotes = surplusSnapshot.quotesByActionGroup.get(proofInput.quote.instance.actionGroupKey) ?? [];
      await verifyEthSimulateV1ClaimProof({
        rpcUrl: input.rpcUrl,
        claimSemantics: proofInput.quote.instance.claim,
        source: proofInput.source,
        executor: proofInput.executor,
        target: proofInput.quote.instance.target,
        tokenOut: proofInput.quote.instance.tokenOut,
        otherTokens: proofInput.quote.instance.otherTokens,
        sideKey: proofInput.quote.instance.sideKey,
        metadata: proofInput.quote.instance.metadata,
        quotedSurplus: proofInput.quote.amount,
        executionRoundingRawUnits,
        allowSiblingPositiveInflow: groupQuotes.length > 1,
        prefixCalls: proofInput.prefixCalls,
        blockOverrides: {
          number: `0x${(input.source.number + 1).toString(16)}`,
          time: `0x${(input.header.timestamp + 12).toString(16)}`,
          baseFeePerGas: "0x0",
        },
        signal,
      });
    });

  const diagnostics: ClaimInstanceDiagnostic[] = [];
  let resolvedWalletBalanceWei: bigint | undefined = input.walletBalanceWei;
  const resolveWalletBalanceWei = async (): Promise<bigint> => {
    if (resolvedWalletBalanceWei !== undefined) return resolvedWalletBalanceWei;
    if (input.getOwnerAvailableEthWei) {
      try {
        resolvedWalletBalanceWei = BigInt(await input.getOwnerAvailableEthWei());
        return resolvedWalletBalanceWei;
      } catch {
        // Fall through to provider/dry-run handling.
      }
    }
    const maybeBalanceProvider = input.provider as { getBalance?: (addr: string) => Promise<bigint> };
    if (typeof maybeBalanceProvider.getBalance === "function") {
      try {
        resolvedWalletBalanceWei = BigInt(await maybeBalanceProvider.getBalance(input.owner));
        return resolvedWalletBalanceWei;
      } catch {
        // Fall through to fail-closed or dry-run synthetic balance.
      }
    }
    // Fail closed in live mode; in unit/dry-run tests with mock providers lacking getBalance, use synthetic balance.
    resolvedWalletBalanceWei = input.dryRunOnly ? 10n * 10n ** 18n : 0n;
    return resolvedWalletBalanceWei;
  };

  let bestResult: ClaimEvCandidateResult | null = null;
  let bestReasonForPositiveProof = "";

  // Evaluate grouped by atomic `actionGroupKey`: if both sides of one group have positive surplus,
  // pick the single highest-value side/exit plan and execute at most ONE `CLAIM_EXIT` per group.
  const evaluatedGroups = new Set<string>();
  const orderedQuotes: ClaimQuote[] = [];
  for (const [groupKey, groupQuotes] of surplusSnapshot.quotesByActionGroup.entries()) {
    if (evaluatedGroups.has(groupKey)) continue;
    evaluatedGroups.add(groupKey);
    // Rank sides in this atomic group by estimated ETH value so dual-surplus groups pick their best leg once.
    const rankedSides = [...groupQuotes].sort((a, b) => {
      const va = valuation.valueInEth(a.instance.tokenOut, a.amount, 0) ?? 0n;
      const vb = valuation.valueInEth(b.instance.tokenOut, b.amount, 0) ?? 0n;
      if (va !== vb) return va > vb ? -1 : 1;
      return b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0;
    });
    if (rankedSides[0]) orderedQuotes.push(rankedSides[0]);
  }

  for (const quote of orderedQuotes) {
    if (signal.aborted || Date.now() >= deadlineAtMs) break;

    try {
      await verifyProof({
        quote,
        source: input.source,
        executor,
        prefixCalls: readPrefixCalls,
      });
    } catch (err) {
      diagnostics.push(
        Object.freeze({
          target: quote.instance.target,
          tokenOut: quote.instance.tokenOut,
          sideKey: quote.instance.sideKey,
          surplus: quote.amount,
          status: "proof_failed",
          reason: err instanceof Error ? err.message : String(err),
        }),
      );
      continue;
    }

    const candidates = selectClaimExitPaths({
      claimToken: quote.instance.tokenOut,
      surplusAmount: quote.amount,
      settlementTokens: input.settlementTokens,
      exitEdges,
      valuation,
      configuredBribeMode,
      maxCandidates: 3,
    });

    if (candidates.length === 0) {
      diagnostics.push(
        Object.freeze({
          target: quote.instance.target,
          tokenOut: quote.instance.tokenOut,
          sideKey: quote.instance.sideKey,
          surplus: quote.amount,
          status: "no_exit_path",
          reason: `no <=2-hop exit path from ${quote.instance.tokenOut} to flash-loanable settlement asset`,
        }),
      );
      continue;
    }

    if (input.prepareExitEdges) {
      const neededIds = [...new Set(candidates.flatMap((c) => c.exitEdgeIds))];
      if (neededIds.length > 0) {
        await input.prepareExitEdges(neededIds);
      }
    }

    let instanceStatus: ClaimInstanceDiagnostic["status"] = "compile_failed";
    let instanceReason: string | undefined;
    let instanceBest: ClaimEvCandidateResult | null = null;

    for (const candidate of candidates) {
      if (signal.aborted || Date.now() >= deadlineAtMs) break;

      const built = buildClaimExitPlan({
        claimQuote: quote,
        candidate,
        executor,
        compileExitLeg: input.compileExitLeg,
        quoteToleranceRawUnits: executionRoundingRawUnits,
        preferRawEntry: input.preferRawEntry,
      });
      if (!built) {
        if (instanceBest === null && instanceStatus === "compile_failed") {
          instanceReason = "exit leg compilation returned null";
        }
        continue;
      }

      let sim: SimulationResult;
      try {
        sim = await input.simulator.simulate(built.plan, {
          source: input.source,
          header: input.header,
          captureAmountEvidence: false,
          ...(simPrefixCalls.length > 0 ? { prefixCalls: simPrefixCalls } : {}),
          signal,
          deadlineAtMs,
        });
      } catch (err) {
        if (instanceBest === null) {
          instanceStatus = "sim_failed";
          instanceReason = err instanceof Error ? err.message : String(err);
        }
        continue;
      }

      if (!sim.success || sim.netProfit <= 0n) {
        if (instanceBest === null) {
          instanceStatus = "sim_failed";
          instanceReason = sim.revertReason ?? `non-positive simulated profit ${sim.netProfit}`;
        }
        continue;
      }

      // Unified final-simulation + BotVM v3 static lowering (Tier-1 supports runtime-claim-exit-flow
      // with atomic 0x08 conservation & minimumReturn guard, and re-verifies via eth_simulateV1).
      const loweringOutcome = await runFinalSimWithLowering({
        mode: "single-lowered",
        plan: built.plan,
        unloweredSim: sim,
        lowerProfitableSimulation: input.simulator.tryLowerProfitablePlan?.bind(input.simulator),
        signal,
        loweringDeadlineAtMs: deadlineAtMs,
      });
      const finalSim = loweringOutcome.finalSim;
      const executeCalldataHex =
        loweringOutcome.lowered && finalSim.calldata && finalSim.calldata !== "0x"
          ? finalSim.calldata
          : built.calldata;

      const evPolicy: EvPolicy = {
        profitMode: "positive-ev",
        profitHaircutBps: input.profitHaircutBps ?? 0,
        evGate: input.evGate ?? true,
        bribeAllAboveGas: input.bribeAllAboveGas ?? false,
        bribeBps: input.bribeBps,
      };
      const ev = await evaluateEv(
        input.provider,
        built.plan.profitToken,
        finalSim.netProfit,
        finalSim.gasUsed,
        evPolicy,
        valuation,
        input.source.number,
        { mode: "source-block", sourceBlockHash: input.source.hash },
        {
          number: input.header.number,
          hash: input.header.hash,
          timestamp: input.header.timestamp,
          baseFeePerGas: input.header.baseFeePerGas ?? 0n,
          gasUsed: input.header.gasUsed,
          gasLimit: input.header.gasLimit,
        },
      );

      if (!ev.valuationAvailable || !ev.gasMeasurementAvailable || !ev.feeStateAvailable) {
        if (instanceBest === null) {
          instanceStatus = "below_ev_gate";
          instanceReason = !ev.valuationAvailable
            ? `unpriceable settlement token ${built.plan.profitToken}`
            : "missing fee or gas measurement";
        }
        continue;
      }

      const walletBalance = await resolveWalletBalanceWei();
      const settlement = settleVerifiedExecution({
        profitToken: built.plan.profitToken,
        rawSwapGasUsed: finalSim.gasUsed,
        nextBaseFee: ev.maxBaseFeePerGas,
        grossProfitWeth: ev.expectedProfitEth,
        ...(built.plan.profitToken.toLowerCase() === ADDR.WETH.toLowerCase()
          ? { simulatedProfitWeth: finalSim.netProfit }
          : {}),
        minNetProfitWei: evPolicy.evGate ? minNetEth : 0n,
        bribeBps: BigInt(input.bribeBps),
        walletBalance,
        walletFloorWei: input.walletFloorWei,
        preWethBalance: finalSim.preProfitTokenBalance,
        executeCalldataHex,
        nativeSweepSupported: input.nativeSweepSupported ?? true,
        fastV3SweepSupported: input.fastV3SweepSupported ?? true,
        allowPriorityFeeAutoSelect: input.allowPriorityFeeAutoSelect ?? true,
        useRawEntry: input.preferRawEntry ?? true,
      });

      const gateOk =
        settlement !== null &&
        (!evPolicy.evGate || settlement.expectedNetProfitWei > minNetEth);

      if (!gateOk || !settlement) {
        if (instanceBest === null) {
          instanceStatus = "below_ev_gate";
          instanceReason = `netEvWei ${settlement?.expectedNetProfitWei ?? ev.netEvWei} <= minNetEth ${minNetEth}`;
        }
        continue;
      }

      const effectiveBribeMode = settlement.bribeMode;
      const settledEv: EvEvaluation = {
        ...ev,
        gasUnits: settlement.totalGasUsed,
        gasCostEth: settlement.baseGasCostWei,
        bidEth: settlement.coinbaseBidWei,
        netEvWei: settlement.expectedNetProfitWei,
      };
      const candidateResult: ClaimEvCandidateResult = Object.freeze({
        claimQuote: quote,
        candidate,
        built,
        simulation: finalSim,
        lowered: loweringOutcome.lowered,
        ...(loweringOutcome.loweringReceipt?.mode ? { loweredMode: loweringOutcome.loweringReceipt.mode } : {}),
        ...(loweringOutcome.loweringReceipt?.savedGas !== undefined
          ? { loweredSavedGas: loweringOutcome.loweringReceipt.savedGas }
          : {}),
        ev: settledEv,
        settlement,
        effectiveBribeMode,
        executeCalldataHex,
      });

      instanceStatus = "admitted";
      if (instanceBest === null || candidateResult.settlement.expectedNetProfitWei > instanceBest.settlement.expectedNetProfitWei) {
        instanceBest = candidateResult;
        instanceReason = effectiveBribeMode;
      }

      if (
        bestResult === null ||
        candidateResult.settlement.expectedNetProfitWei > bestResult.settlement.expectedNetProfitWei
      ) {
        bestResult = candidateResult;
      }
    }

    bestReasonForPositiveProof = instanceReason ?? instanceStatus;
    diagnostics.push(
      Object.freeze({
        target: quote.instance.target,
        tokenOut: quote.instance.tokenOut,
        sideKey: quote.instance.sideKey,
        surplus: quote.amount,
        status: instanceStatus,
        ...(bestReasonForPositiveProof ? { reason: bestReasonForPositiveProof } : {}),
      }),
    );
  }

  const recordedSubmissions: BundleSubmission[] = [];
  let settledWave: BackrunEvaluatedWave | null = null;
  if (bestResult) {
    const submission = buildSettledBundleSubmission({
      decision: bestResult.settlement,
      victimTxHash: input.victimTxHash ?? "",
      mode: "standalone",
      profitToken: bestResult.built.plan.profitToken,
      backrunCalldata: bestResult.executeCalldataHex,
      targetBlock: input.source.number + 1,
      expectedProfit: bestResult.simulation.netProfit,
      expectedProfitEth: bestResult.ev.expectedProfitEth,
      bribeBps: input.bribeBps,
      maxBaseFeePerGas: bestResult.ev.maxBaseFeePerGas,
      preWethBalance: bestResult.simulation.preProfitTokenBalance,
      leavesStandingPosition: false,
    });
    if (input.bundleRouter) {
      await input.bundleRouter.submit(submission);
      recordedSubmissions.push(submission);
    }
    settledWave = buildSettledEvaluatedWave({
      decision: bestResult.settlement,
      wave: 1,
      victimTxHash: input.victimTxHash ?? "",
      ...(input.victimSource ? { victimSource: input.victimSource } : {}),
      targetBlock: input.source.number + 1,
      replacementUuid: `claim:${bestResult.claimQuote.instance.instanceId}`,
      parentBlockHash: input.header.hash.toLowerCase(),
      originHeadNumber: input.header.number,
      sourceGeneration: input.source.generation,
      edgeIds: bestResult.candidate.exitEdgeIds,
      amountInWeth: 0n,
      profitToken: bestResult.built.plan.profitToken,
      expectedGrossProfitRaw: bestResult.simulation.netProfit,
      expectedGrossProfitWeth: bestResult.ev.expectedProfitEth,
      executeCalldataHex: bestResult.executeCalldataHex,
      nextBaseFeePerGas: bestResult.ev.maxBaseFeePerGas,
      evalMs: Math.round(performance.now() - evalStartedAt),
      preWethBalance: bestResult.simulation.preProfitTokenBalance,
      ...(bestResult.loweredMode ? { loweredMode: bestResult.loweredMode } : {}),
      ...(bestResult.loweredSavedGas !== undefined ? { loweredSavedGas: bestResult.loweredSavedGas } : {}),
    });
    if (input.onWaveReady) {
      await input.onWaveReady(settledWave);
    }
  }

  return Object.freeze({
    source: input.source,
    dirtyInstancesCount: dirtyInstances.length,
    positiveSurplusCount: surplusSnapshot.quotes.length,
    snapshot: surplusSnapshot,
    diagnostics: Object.freeze(diagnostics),
    winner: bestResult,
    settledWave,
    recordedSubmissions: Object.freeze(recordedSubmissions),
  });
}
