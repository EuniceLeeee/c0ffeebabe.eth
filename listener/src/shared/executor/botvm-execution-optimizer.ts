import { Interface, MaxUint256 } from "ethers";
import { bytesToHex } from "../compiler/encoder.js";
import type { ResolvedPlanNode } from "../types/plan.js";
import { supportsBotVmV3FastOpcodes } from "../coinbase-bribe.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  canUseRawExecuteCalldata,
} from "./botvm-executor.js";
import {
  collectNeededPlanStaticCalls,
  collectPlanAllowancePairs,
  compressDirectScriptForV3,
  lowerCallTreeToDirectScript,
  lowerResolvedPlanToDirectScript,
  tryBypassMorphoViaFirstHopFlashSwap,
  type BotVmCallTraceFrame,
  type PlanStaticCallSpec,
  type StaticLoweringSimLog,
} from "./botvm-static-lowering.js";

const ERC20_ALLOWANCE_IFACE = new Interface([
  "function allowance(address owner, address spender) view returns (uint256)",
]);

/** Treat >= MaxUint256 / 2 as permanently warm so `0x0a ENSURE_ALLOWANCE` can be safely omitted. */
export const WARM_ALLOWANCE_THRESHOLD = MaxUint256 >> 1n;

export interface LoweredBotVmCandidate {
  readonly script: Uint8Array;
  readonly scriptHex: string;
  readonly executeCalldataHex: string;
  readonly executionEntry: "raw" | "abi";
  readonly label: string;
  readonly bypassedMorpho: boolean;
  readonly usedV3Opcodes: boolean;
}

/**
 * Lazily verifies & caches warm MaxUint256 ERC-20 allowances for `(executor, spender)` pairs
 * referenced in `planRoot`. Shared by BlockScan, OFA-Backrun, and Historical Replay.
 *
 * Fail-closed: any failed/malformed RPC read leaves the pair uncached so static lowering emits
 * safe `0x0a ENSURE_ALLOWANCE`.
 */
export async function warmPlanAllowances(input: {
  readonly planRoot: ResolvedPlanNode;
  readonly executor: string;
  readonly warmAllowanceCache: Set<string>;
  readonly readAllowance: (token: string, callDataHex: string) => Promise<string | null | undefined>;
  readonly deadlineAtMs?: number;
  readonly signal?: AbortSignal;
}): Promise<number> {
  const { planRoot, executor, warmAllowanceCache, readAllowance, deadlineAtMs, signal } = input;
  const pairs = collectPlanAllowancePairs(planRoot);
  const unseen = pairs.filter((pair) => !warmAllowanceCache.has(`${pair.token}:${pair.spender}`));
  if (unseen.length === 0) return 0;
  if (signal?.aborted || (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs)) return 0;

  let added = 0;
  await Promise.all(
    unseen.map(async (pair) => {
      if (signal?.aborted || (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs)) return;
      try {
        const callData = ERC20_ALLOWANCE_IFACE.encodeFunctionData("allowance", [executor, pair.spender]);
        const rawHex = await readAllowance(pair.token, callData);
        if (typeof rawHex === "string" && /^0x[0-9a-fA-F]{64}$/.test(rawHex)) {
          if (BigInt(rawHex) >= WARM_ALLOWANCE_THRESHOLD) {
            warmAllowanceCache.add(`${pair.token}:${pair.spender}`);
            added++;
          }
        }
      } catch {
        // Fail closed: leave uncached so 0x0a ENSURE_ALLOWANCE is emitted safely.
      }
    }),
  );
  return added;
}

const MAX_IMMUTABLE_STATIC_CACHE = 4096;
const MAX_BLOCK_STATIC_CACHE = 512;

/**
 * Lazily resolves & caches zero-patch `STATICCALL`s needed by Tier-1 symbolic
 * lowering ONLY when at least one leg would otherwise fall back to `0x0e`
 * (e.g. unfolded Curve `coins(i)`, Sky/Maker PSM `tout()`, Metric `getImmutables()`).
 *
 * Fail-closed: any failed/malformed RPC read leaves that entry unresolved so the
 * leg cleanly falls back to `0x0e` (never guesses).
 */
export async function warmPlanStaticCalls(input: {
  readonly root: ResolvedPlanNode;
  readonly executor: string;
  readonly netProfit: bigint;
  readonly logs: readonly StaticLoweringSimLog[];
  readonly warmAllowances?: ReadonlySet<string>;
  readonly blockKey: string;
  readonly immutableCache: Map<string, string>;
  readonly blockCache: Map<string, string>;
  readonly readStaticCall: (target: string, data: string) => Promise<string | null | undefined>;
  readonly deadlineAtMs?: number;
  readonly signal?: AbortSignal;
}): Promise<ReadonlyMap<string, string> | undefined> {
  const {
    root,
    executor,
    netProfit,
    logs,
    warmAllowances,
    blockKey,
    immutableCache,
    blockCache,
    readStaticCall,
    deadlineAtMs,
    signal,
  } = input;

  const needed: readonly PlanStaticCallSpec[] = collectNeededPlanStaticCalls({
    root,
    executor,
    netProfit,
    logs,
    ...(warmAllowances ? { warmAllowances } : {}),
  });
  if (needed.length === 0) return undefined;

  const resolved = new Map<string, string>();
  const toFetch: PlanStaticCallSpec[] = [];
  for (const spec of needed) {
    const baseKey = `${spec.target}:${spec.data}`;
    if (spec.immutable) {
      const hit = immutableCache.get(baseKey);
      if (hit !== undefined) {
        resolved.set(baseKey, hit);
        continue;
      }
    } else {
      const hit = blockCache.get(`${blockKey}:${baseKey}`);
      if (hit !== undefined) {
        resolved.set(baseKey, hit);
        continue;
      }
    }
    toFetch.push(spec);
  }

  if (
    toFetch.length > 0 &&
    !signal?.aborted &&
    (deadlineAtMs === undefined || Date.now() < deadlineAtMs)
  ) {
    await Promise.all(
      toFetch.map(async (spec) => {
        if (signal?.aborted || (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs)) return;
        try {
          const rawHex = await readStaticCall(spec.target, spec.data);
          if (typeof rawHex === "string" && /^0x(?:[0-9a-fA-F]{2}){32,}$/.test(rawHex)) {
            const norm = rawHex.toLowerCase();
            const baseKey = `${spec.target}:${spec.data}`;
            resolved.set(baseKey, norm);
            if (spec.immutable) {
              if (immutableCache.size >= MAX_IMMUTABLE_STATIC_CACHE) immutableCache.clear();
              immutableCache.set(baseKey, norm);
            } else {
              if (blockCache.size >= MAX_BLOCK_STATIC_CACHE) blockCache.clear();
              blockCache.set(`${blockKey}:${baseKey}`, norm);
            }
          }
        } catch {
          // Fail closed: leave unresolved so Tier-1 falls back to 0x0e safely.
        }
      }),
    );
  }

  return resolved.size > 0 ? resolved : undefined;
}

/**
 * Builds ordered BotVM v3 gas-optimized direct-script candidates from a verified execution:
 *   1. Tier-1 zero-RPC symbolic lowering (`lowerResolvedPlanToDirectScript`, <1ms)
 *   2. Optional Tier-2 protocol-agnostic call-tree lowering (`lowerCallTreeToDirectScript`)
 *      — disabled automatically when `allowTier2CallTree === false` (e.g. `victim-overlay`
 *      mode where single-tx `debug_traceCall` lacks prefix victim calls)
 *   3. Optimization 1B: First-hop flash-swap Morpho bypass (`tryBypassMorphoViaFirstHopFlashSwap`)
 *   4. Optimization 2: BotVM v3 `0x11 CALL_CB` opcode compression (`compressDirectScriptForV3`)
 *   5. Raw entry (`executeRaw()`) selection when permitted and safe.
 *
 * Shared canonical optimizer for BlockScan, OFA-Backrun, and Historical Replay.
 */
export async function buildLoweredBotVmCandidates(input: {
  readonly root: ResolvedPlanNode;
  readonly compiledRootScript: Uint8Array;
  readonly executor: string;
  readonly netProfit: bigint;
  readonly logs: readonly StaticLoweringSimLog[];
  readonly warmAllowances?: ReadonlySet<string>;
  readonly resolvedStaticCalls?: ReadonlyMap<string, string>;
  readonly preProfitTokenBalance?: bigint;
  readonly effectiveExecutorCode?: string;
  readonly preferRawEntry?: boolean;
  readonly allowTier2CallTree?: boolean;
  readonly fetchCallTrace?: () => Promise<BotVmCallTraceFrame | null>;
}): Promise<readonly LoweredBotVmCandidate[]> {
  const {
    root,
    compiledRootScript,
    executor,
    netProfit,
    logs,
    warmAllowances,
    resolvedStaticCalls,
    preProfitTokenBalance,
    effectiveExecutorCode,
    preferRawEntry = true,
    allowTier2CallTree = true,
    fetchCallTrace,
  } = input;

  // Tier 1: Zero-RPC symbolic bytecode lowering (<1ms)
  const symbolic = lowerResolvedPlanToDirectScript({
    root,
    compiledRootScript,
    executor,
    netProfit,
    logs,
    ...(warmAllowances ? { warmAllowances } : {}),
    ...(resolvedStaticCalls ? { resolvedStaticCalls } : {}),
    ...(preProfitTokenBalance !== undefined ? { preProfitTokenBalance } : {}),
  });

  let chosenScript: Uint8Array | null = symbolic?.script ?? null;
  let modeLabel = symbolic
    ? `symbolic(${symbolic.loweredLegs}/${symbolic.loweredLegs + symbolic.fallbackLegs})`
    : "none";

  // Tier 2: Protocol-agnostic call-tree lowering for exotic callbacks/legs (only when state has no prefix tx;
  // zero-flash Claim flows stay on Tier-1 so their atomic 0x08 minimumReturn conservation guard is never dropped).
  if (
    allowTier2CallTree &&
    root.adapterId !== "runtime-claim-exit-flow" &&
    (!symbolic || symbolic.fallbackLegs > 0) &&
    fetchCallTrace
  ) {
    try {
      const trace = await fetchCallTrace();
      if (trace) {
        const traced = lowerCallTreeToDirectScript({
          trace,
          executor,
          ...(warmAllowances ? { warmAllowances } : {}),
        });
        if (traced && (!chosenScript || traced.script.length < chosenScript.length)) {
          chosenScript = traced.script;
          modeLabel = `call-tree(${traced.callCount}c/${traced.callbackCount}cb)`;
        }
      }
    } catch {
      // Fail closed: keep Tier-1 symbolic result if available.
    }
  }

  if (!chosenScript || chosenScript.length >= compiledRootScript.length) {
    return [];
  }

  const useV3Opcodes = supportsBotVmV3FastOpcodes(effectiveExecutorCode);
  const candidates: LoweredBotVmCandidate[] = [];
  const pushCandidate = (script: Uint8Array, label: string, bypassedMorpho: boolean): void => {
    if (script.length >= compiledRootScript.length) return;
    const useRaw = preferRawEntry && canUseRawExecuteCalldata(script);
    const executeCalldataHex = useRaw
      ? buildRawExecuteCalldata(script)
      : buildExecuteCalldata(script);
    candidates.push({
      script,
      scriptHex: bytesToHex(script),
      executeCalldataHex,
      executionEntry: useRaw ? "raw" : "abi",
      label,
      bypassedMorpho,
      usedV3Opcodes: useV3Opcodes,
    });
  };

  // Optimization 1B: try first-hop flash-swap Morpho bypass first (fail-closed)
  const bypassed = tryBypassMorphoViaFirstHopFlashSwap(chosenScript, executor);
  if (bypassed) {
    const s = useV3Opcodes ? compressDirectScriptForV3(bypassed.script) : bypassed.script;
    pushCandidate(s, `${modeLabel}+${bypassed.mode}${useV3Opcodes ? "+v3" : ""}`, true);
  }

  const baseScript = useV3Opcodes ? compressDirectScriptForV3(chosenScript) : chosenScript;
  pushCandidate(baseScript, `${modeLabel}${useV3Opcodes ? "+v3" : ""}`, false);

  return candidates;
}
