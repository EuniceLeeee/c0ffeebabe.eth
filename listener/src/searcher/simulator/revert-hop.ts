import {
  decodeSolidityRevertHex,
  revertedRuntimeHopNative,
} from "./rust-revm-state-bridge.js";
import type { ResolvedPlan } from "../solver/solver.js";
import type { TokenEdge } from "../planner/token-graph.js";

export interface RevertCallFrame {
  readonly type?: string;
  readonly from?: string;
  readonly to?: string;
  readonly input?: string;
  readonly output?: string;
  readonly error?: string;
  readonly gasUsed?: string;
  readonly calls?: readonly RevertCallFrame[];
}

export interface RevertTraceEvidence {
  readonly trace: RevertCallFrame;
  readonly executionInput: {
    readonly source: { readonly number: number; readonly hash: string; readonly generation: number };
    readonly executor: string;
    readonly owner: string;
    readonly calldata: string;
  };
}

/**
 * Pure-Rust Solidity `Error(string)` (`0x08c379a0`) revert decoder (`G10-2`, zero `ethers` `Interface`).
 */
export function decodeStandardErrorString(rawOutput: string | undefined): string | null {
  if (typeof rawOutput !== "string" || rawOutput.trim().length === 0) return null;
  const decoded = decodeSolidityRevertHex(rawOutput);
  return decoded && decoded.kind === "error" ? decoded.message : null;
}

/** Attribute a failed runtime-amount hop via pure Rust `deadline_grid_abi::reverted_runtime_hop`
 * (`G10-2`, zero `ethers` `Interface` dependency). */
export function revertedRuntimeHop(
  plan: ResolvedPlan,
  edges: readonly TokenEdge[],
  trace: RevertCallFrame,
  executor: string,
): number | null {
  try {
    if (!trace.error) return null;
    return revertedRuntimeHopNative({ plan, edges, trace, executor });
  } catch {
    return null;
  }
}
