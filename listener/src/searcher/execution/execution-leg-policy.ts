import type { StartupQuoteLegSession } from "../blockscan-startup-execution-preflight.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { LiveCandidateExecutionOptimization } from "../venues/declarative-immutable-topology.js";

/**
 * Compilation purpose separates standalone single-leg quote probes (which must
 * preserve bounded allowances and every per-leg balance boundary check) from
 * formal trade execution legs inside enclosing BotVM flows.
 */
export type ExecutionLegPurpose = "quote-probe" | "execution-flow";

/**
 * Single production source of truth for declarative leg Gas optimizations.
 *
 * No strategy or authority caller may hand-assemble `LiveCandidateExecutionOptimization`
 * object literals; every call site resolves its optimization set here by purpose.
 */
export function resolveExecutionLegOptimization(input: {
  readonly purpose: ExecutionLegPurpose;
  readonly isCredit: boolean;
  readonly foldedStaticCallResults?: ReadonlyMap<string, "reverted" | string>;
}): LiveCandidateExecutionOptimization | undefined {
  const folded =
    input.foldedStaticCallResults && input.foldedStaticCallResults.size > 0
      ? input.foldedStaticCallResults
      : undefined;

  if (input.purpose === "quote-probe") {
    if (input.isCredit) return undefined;
    return Object.freeze({
      streamlineExactClearApproval: true,
      ...(folded ? { foldedStaticCallResults: folded } : {}),
    });
  }

  return Object.freeze({
    streamlineExactClearApproval: true,
    persistentEnsureAllowance: true,
    ...(!input.isCredit ? { elideEnclosingFlowBoundaryChecks: true } : {}),
    ...(folded ? { foldedStaticCallResults: folded } : {}),
  });
}

declare const EXECUTION_LEG_BRAND: unique symbol;
declare const EXECUTION_LEG_SESSION_BRAND: unique symbol;
declare const QUOTE_PROBE_LEG_SESSION_BRAND: unique symbol;

/** Branded runtime leg issued exclusively by formal execution authority (`execution-flow`). */
export interface CompiledExecutionLeg {
  readonly [EXECUTION_LEG_BRAND]: "execution-flow";
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly program: string;
  readonly inputMode?: "maximum";
}

/** Narrow quote-probe capability strictly for startup pricing and Gate 2 verification. */
export type QuoteProbeLegSession = StartupQuoteLegSession & {
  readonly [QUOTE_PROBE_LEG_SESSION_BRAND]?: "quote-probe";
};

export interface CompileExecutionLegRequest {
  readonly edge: TokenEdge;
  readonly executor: string;
  readonly runtimeEvidence: readonly [];
  readonly variantId?: string;
  readonly creditRuntimeRate?: { readonly amountIn: bigint; readonly amountOut: bigint };
}

/**
 * Compile-time isolated formal execution leg session.
 *
 * Intentionally omits `buildRuntimeAmountLeg` and carries a `unique symbol` brand so
 * `StartupQuoteLegSession` / `QuoteProbeLegSession` can never be passed to production
 * trade compilers (`BackrunRouteCompilerImpl`, `compileClaimExitRuntimeLeg`, etc.).
 */
export interface ExecutionLegSession {
  readonly [EXECUTION_LEG_SESSION_BRAND]: "execution-flow";
  readonly source: CanonicalSource;
  readonly executor: string;
  executionVariantIds(edge: TokenEdge): readonly string[];
  ownsExecutionVariant?(edge: TokenEdge, variantId: string): boolean;
  hasUnresolvedVariants?(edge: TokenEdge): boolean;
  confirmExecutionVariant(edge: TokenEdge, variantId: string, unambiguousWinner?: boolean): void;
  compileExecutionLeg(input: CompileExecutionLegRequest): CompiledExecutionLeg | null;
}

/** Source-pinned formal execution leg session handle shared by Backrun, State-Stream, Claim, and Replay. */
export interface ExecutionLegSessionHandle {
  readonly source: CanonicalSource;
  readonly executor: string;
  prepareEdges(edgeIds: ReadonlySet<string>): Promise<void>;
  isPrepared(edgeId: string): boolean;
  preparedCount(): number;
  preparedEdgeIds(): readonly string[];
  sessionFor(edge: TokenEdge): ExecutionLegSession | undefined;
  close(): Promise<void>;
}

export function brandCompiledExecutionLeg(leg: {
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly program: string;
  readonly inputMode?: "maximum";
}): CompiledExecutionLeg {
  return Object.freeze({
    tokenIn: leg.tokenIn,
    tokenOut: leg.tokenOut,
    program: leg.program,
    ...(leg.inputMode !== undefined ? { inputMode: leg.inputMode } : {}),
  }) as CompiledExecutionLeg;
}

/**
 * Controlled branding entry point. Production code may invoke this ONLY from
 * `execution-leg-session.ts` after formal `exact-execution` authority issuance
 * (enforced by `execution-boundary.ts`).
 */
export function brandExecutionLegSession(
  session: Omit<ExecutionLegSession, typeof EXECUTION_LEG_SESSION_BRAND>,
): ExecutionLegSession {
  return Object.freeze({ ...session }) as ExecutionLegSession;
}
