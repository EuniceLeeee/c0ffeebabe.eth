import { isBotVmV4CompactDynamicScript } from "../../shared/executor/botvm-v4-dynamic-compiler.js";
import type { ResolvedPlan } from "../solver/solver.js";
import type { SimulationResult } from "./botvm-simulator.js";
import { getStaticLoweringReceipt, type StaticLoweringSimReceipt } from "./eth-simulate-v1.js";

export type FinalSimLoweringMode = "single-lowered" | "early-wave1-plus-lowered";

/**
 * Bare physical lower bound on Ethereum gas for any profitable arbitrage transaction
 * (21,000 intrinsic tx + BotVM dispatch + minimal 2-hop swap).
 *
 * Used ONLY to avoid spending an RPC round-trip lowering sub-intrinsic dust when the
 * caller supplies `(grossProfitWeth, nextBaseFee)`. Never guesses how much gas lowering
 * will save: every candidate above this physical floor runs `tryLowerProfitablePlan`
 * and is judged solely by its actual measured lowered `gasUsed`.
 */
export const MIN_PHYSICAL_ARB_GAS_FLOOR = 60_000n;

export interface RunFinalSimWithLoweringInput<EarlyWave = never> {
  readonly mode: FinalSimLoweringMode;
  readonly plan: ResolvedPlan;
  readonly unloweredSim: SimulationResult;
  readonly lowerProfitableSimulation?: (
    plan: ResolvedPlan,
    sim: SimulationResult,
    control: { signal: AbortSignal; deadlineAtMs: number },
  ) => Promise<SimulationResult>;
  readonly signal: AbortSignal;
  readonly loweringDeadlineAtMs: number;
  /** Optional physical dust guard `(grossProfitWeth, nextBaseFee)`.
   *  When omitted (BlockScan `single-lowered`), every `sim.success && sim.netProfit > 0n`
   *  unconditionally enters lowering. When provided, only impossible sub-60k-gas dust is skipped. */
  readonly grossProfitWeth?: bigint;
  readonly nextBaseFee?: bigint;
  /** Used in `mode: "early-wave1-plus-lowered"`: build an immediate Wave 1 from `unloweredSim`
   *  (return `null` if unlowered is not yet +EV — lowering will still run to measure actual lowered gas). */
  readonly buildEarlyWave?: (sim: SimulationResult) => EarlyWave | null;
  /** Used in `mode: "early-wave1-plus-lowered"`: dispatches Wave 1 asynchronously WITHOUT blocking
   *  static lowering on MEV Blocker's network ACK. */
  readonly dispatchEarlyWaveAsync?: (wave: EarlyWave) => Promise<unknown> | void;
  /** Optional error hook if asynchronous Wave 1 dispatch rejects. */
  readonly onEarlyWaveDispatchError?: (err: unknown) => void;
}

export interface RunFinalSimWithLoweringResult<EarlyWave = never> {
  readonly unloweredSim: SimulationResult;
  readonly finalSim: SimulationResult;
  readonly lowered: boolean;
  readonly loweringReceipt?: StaticLoweringSimReceipt;
  readonly earlyWave?: EarlyWave;
  readonly earlyWaveDispatchPromise?: Promise<void>;
}

/**
 * Single shared final-simulation + BotVM v3 static lowering engine switching between two modes:
 *
 *  - `"single-lowered"` (BlockScan / historical replay):
 *    Unconditionally lowers every positive-gross simulation via `tryLowerProfitablePlan`
 *    and returns the actual lowered simulation result for EV gating.
 *
 *  - `"early-wave1-plus-lowered"` (OFA-Backrun):
 *    1. If `unloweredSim` already passes EV (`buildEarlyWave` returns non-null), dispatches
 *       Wave 1 asynchronously (non-blocking — zero wait for external WS ACK).
 *    2. Immediately runs the EXACT SAME `tryLowerProfitablePlan` pass (no `rescueSlack`
 *       guesswork!) to obtain the actual measured lowered `gasUsed` — both upgrading Wave 1
 *       to a higher-bid Wave 2 and rescuing unlowered-marginal trades via real lowered gas.
 */
export async function runFinalSimWithLowering<EarlyWave = never>(
  input: RunFinalSimWithLoweringInput<EarlyWave>,
): Promise<RunFinalSimWithLoweringResult<EarlyWave>> {
  const { unloweredSim, plan, lowerProfitableSimulation, signal, loweringDeadlineAtMs } = input;

  if (!unloweredSim.success || unloweredSim.netProfit <= 0n) {
    return {
      unloweredSim,
      finalSim: unloweredSim,
      lowered: false,
    };
  }

  let earlyWave: EarlyWave | undefined;
  let earlyWaveDispatchPromise: Promise<void> | undefined;

  if (input.mode === "early-wave1-plus-lowered" && input.buildEarlyWave) {
    const built = input.buildEarlyWave(unloweredSim);
    if (built !== null) {
      earlyWave = built;
      if (input.dispatchEarlyWaveAsync) {
        earlyWaveDispatchPromise = Promise.resolve()
          .then(() => input.dispatchEarlyWaveAsync!(built))
          .then(
            () => undefined,
            (err) => {
              input.onEarlyWaveDispatchError?.(err);
            },
          );
      }
    }
  }

  // BotVM v4 native Wave-1 dynamic execution: Wave 1 is already compiled at final low-Gas parity,
  // retiring static lowering, last-hop flash-swap, and Wave-2 lowering simulations completely.
  if (isBotVmV4CompactDynamicScript(unloweredSim.scriptHex)) {
    return {
      unloweredSim,
      finalSim: unloweredSim,
      lowered: false,
      ...(earlyWave !== undefined ? { earlyWave } : {}),
      ...(earlyWaveDispatchPromise !== undefined ? { earlyWaveDispatchPromise } : {}),
    };
  }

  // Zero-guesswork lowering eligibility:
  //  - If Wave 1 already passed EV, always attempt lowering to maximize bid via Wave 2.
  //  - Otherwise, if a physical `(grossProfitWeth, nextBaseFee)` floor is provided, skip ONLY
  //    impossible dust below `MIN_PHYSICAL_ARB_GAS_FLOOR * nextBaseFee` (60k gas).
  const isImpossiblePhysicalDust =
    earlyWave === undefined &&
    input.grossProfitWeth !== undefined &&
    input.nextBaseFee !== undefined &&
    input.nextBaseFee > 0n &&
    input.grossProfitWeth <= MIN_PHYSICAL_ARB_GAS_FLOOR * input.nextBaseFee;

  if (
    !lowerProfitableSimulation ||
    isImpossiblePhysicalDust ||
    signal.aborted ||
    Date.now() >= loweringDeadlineAtMs
  ) {
    return {
      unloweredSim,
      finalSim: unloweredSim,
      lowered: false,
      ...(earlyWave !== undefined ? { earlyWave } : {}),
      ...(earlyWaveDispatchPromise !== undefined ? { earlyWaveDispatchPromise } : {}),
    };
  }

  let finalSim: SimulationResult;
  try {
    finalSim = await lowerProfitableSimulation(plan, unloweredSim, {
      signal,
      deadlineAtMs: loweringDeadlineAtMs,
    });
  } catch (err) {
    // Propagate parent abort; treat lowering-only timeout/error as fail-closed fallback to unloweredSim.
    if (signal.aborted) throw err;
    finalSim = unloweredSim;
  }
  const lowered = finalSim !== unloweredSim && finalSim.success;
  const loweringReceipt = lowered ? getStaticLoweringReceipt(finalSim) : undefined;

  return {
    unloweredSim,
    finalSim: lowered ? finalSim : unloweredSim,
    lowered,
    ...(loweringReceipt ? { loweringReceipt } : {}),
    ...(earlyWave !== undefined ? { earlyWave } : {}),
    ...(earlyWaveDispatchPromise !== undefined ? { earlyWaveDispatchPromise } : {}),
  };
}
