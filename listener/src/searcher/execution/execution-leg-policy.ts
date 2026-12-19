import type { StartupQuoteLegSession } from "../blockscan-startup-execution-preflight.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { LiveCandidateExecutionOptimization } from "../venues/declarative-immutable-topology.js";

/**
 * Compilation purpose separates:
 * - `"quote-probe"`: standalone single-leg quote probes (startup pricing, Gate 2, Gate 4.3),
 *   which MUST preserve bounded allowances and every per-leg balance boundary check.
 * - `"execution-flow"`: formal trade execution legs inside enclosing BotVM flows
 *   (BlockScan, Backrun, State-Stream, Claim exit legs).
 * - `"acceptance-program-verify"`: formal Gate 3 witness replay verifying exact compiled
 *   production programs inside enclosing BotVM flows (shares enclosing-flow policy).
 */
export type ExecutionLegPurpose =
  | "quote-probe"
  | "execution-flow"
  | "acceptance-program-verify";

export const VALID_EXECUTION_LEG_PURPOSES: ReadonlySet<ExecutionLegPurpose> = new Set([
  "quote-probe",
  "execution-flow",
  "acceptance-program-verify",
]);

export interface ExecutionLegPurposeRule {
  readonly purpose: ExecutionLegPurpose;
  readonly streamlineExactClearApprovalNonCredit: boolean;
  readonly streamlineExactClearApprovalCredit: boolean;
  readonly persistentEnsureAllowanceNonCredit: boolean;
  readonly persistentEnsureAllowanceCredit: boolean;
  readonly elideEnclosingFlowBoundaryChecksNonCredit: boolean;
  readonly elideEnclosingFlowBoundaryChecksCredit: false;
}

export interface ExecutionLegPurposeExemptionEntry {
  readonly purpose: ExecutionLegPurpose;
  readonly omittedSteps: readonly string[];
  readonly requiredProtections: readonly string[];
  readonly rationale: string;
  readonly pairedTestIds: readonly string[];
}

/**
 * Single shared enclosing-flow rule inherited identically by formal execution
 * (`"execution-flow"`) and Gate 3 program verification (`"acceptance-program-verify"`).
 * Switching an optimization here propagates across all applicable execution & Gate 3 paths.
 */
const PROTECTED_ENCLOSING_FLOW_RULE = Object.freeze({
  streamlineExactClearApprovalNonCredit: true,
  streamlineExactClearApprovalCredit: true,
  persistentEnsureAllowanceNonCredit: true,
  persistentEnsureAllowanceCredit: true,
  elideEnclosingFlowBoundaryChecksNonCredit: true,
  elideEnclosingFlowBoundaryChecksCredit: false as const,
});

export const EXECUTION_LEG_PURPOSE_POLICY: Readonly<Record<ExecutionLegPurpose, ExecutionLegPurposeRule>> =
  Object.freeze({
    "quote-probe": Object.freeze({
      purpose: "quote-probe",
      streamlineExactClearApprovalNonCredit: true,
      streamlineExactClearApprovalCredit: false,
      persistentEnsureAllowanceNonCredit: false,
      persistentEnsureAllowanceCredit: false,
      elideEnclosingFlowBoundaryChecksNonCredit: false,
      elideEnclosingFlowBoundaryChecksCredit: false as const,
    }),
    "execution-flow": Object.freeze({
      purpose: "execution-flow",
      ...PROTECTED_ENCLOSING_FLOW_RULE,
    }),
    "acceptance-program-verify": Object.freeze({
      purpose: "acceptance-program-verify",
      ...PROTECTED_ENCLOSING_FLOW_RULE,
    }),
  });

const FORBIDDEN_CALLER_EXEMPTION_KEYS = [
  "skip",
  "skipOptimization",
  "skipChecks",
  "exempt",
  "exemption",
  "allowWildcard",
  "bypass",
] as const;

function deriveQuoteProbeOmittedSteps(
  policy: Readonly<Record<ExecutionLegPurpose, ExecutionLegPurposeRule>>,
): readonly string[] {
  const flowStd = resolveExecutionLegOptimizationWithPolicy(policy, { purpose: "execution-flow", isCredit: false });
  const flowCred = resolveExecutionLegOptimizationWithPolicy(policy, { purpose: "execution-flow", isCredit: true });
  const probeStd = resolveExecutionLegOptimizationWithPolicy(policy, { purpose: "quote-probe", isCredit: false });
  const probeCred = resolveExecutionLegOptimizationWithPolicy(policy, { purpose: "quote-probe", isCredit: true });
  const omitted: string[] = [];
  const flags: ReadonlyArray<keyof NonNullable<typeof flowStd>> = [
    "streamlineExactClearApproval",
    "persistentEnsureAllowance",
    "elideEnclosingFlowBoundaryChecks",
  ];
  for (const flag of flags) {
    const offStd = Boolean(flowStd?.[flag]) && !Boolean(probeStd?.[flag]);
    const offCred = Boolean(flowCred?.[flag]) && !Boolean(probeCred?.[flag]);
    if (offStd) {
      omitted.push(flag);
    } else if (offCred) {
      omitted.push(`${flag}Credit`);
    }
  }
  return Object.freeze(omitted);
}

/**
 * Centralized module-owned purpose exemption registry (strictly by fixed purpose,
 * NEVER by file path, protocol name, caller name, or wildcard).
 */
export const EXECUTION_LEG_PURPOSE_EXEMPTIONS: readonly ExecutionLegPurposeExemptionEntry[] = Object.freeze([
  Object.freeze({
    purpose: "quote-probe",
    omittedSteps: deriveQuoteProbeOmittedSteps(EXECUTION_LEG_PURPOSE_POLICY),
    requiredProtections: Object.freeze(["boundedAllowance", "perLegBalanceBoundaryChecks", "creditFullBoundaryChecks"]),
    rationale: "Standalone quote probes have no enclosing flow balance guard and must retain per-leg balance and bounded allowance checks.",
    pairedTestIds: Object.freeze(["C01", "C03"]),
  }),
  Object.freeze({
    purpose: "acceptance-program-verify",
    omittedSteps: Object.freeze(["liveListener", "liveSigningAndBroadcast"]),
    requiredProtections: Object.freeze(["enclosingFlowParity", "creditFullBoundaryChecks", "pinnedProgramVerification"]),
    rationale: "Gate 3 verifies exact production enclosing-flow programs without opening live listeners or signing transactions.",
    pairedTestIds: Object.freeze(["C01", "C03"]),
  }),
]);

export function assertExecutionLegPurpose(purpose: unknown): ExecutionLegPurpose {
  if (typeof purpose !== "string" || !VALID_EXECUTION_LEG_PURPOSES.has(purpose as ExecutionLegPurpose)) {
    throw new Error(
      `unknown execution leg purpose: ${String(purpose)} (expected one of quote-probe | execution-flow | acceptance-program-verify)`,
    );
  }
  return purpose as ExecutionLegPurpose;
}

/**
 * Pure policy-parameterized evaluator used by `resolveExecutionLegOptimization` and
 * isolated `C03` single-policy-switch tests. Rejects unknown purposes, caller-side
 * skip/exemption flags, and any attempt to elide credit boundary checks.
 */
export function resolveExecutionLegOptimizationWithPolicy(
  policy: Readonly<Record<ExecutionLegPurpose, ExecutionLegPurposeRule>>,
  input: {
    readonly purpose: ExecutionLegPurpose;
    readonly isCredit: boolean;
    readonly foldedStaticCallResults?: ReadonlyMap<string, "reverted" | string>;
  },
): LiveCandidateExecutionOptimization | undefined {
  for (const key of FORBIDDEN_CALLER_EXEMPTION_KEYS) {
    if (Object.hasOwn(input, key)) {
      throw new Error(`caller-supplied optimization bypass key "${key}" is forbidden; policy is fixed by purpose`);
    }
  }
  const purpose = assertExecutionLegPurpose(input.purpose);
  const rule = policy[purpose];
  if (!rule) {
    throw new Error(`missing execution leg policy rule for purpose: ${purpose}`);
  }
  if ((rule as { elideEnclosingFlowBoundaryChecksCredit: boolean }).elideEnclosingFlowBoundaryChecksCredit === true) {
    throw new Error("credit execution legs may never elide enclosing flow boundary checks");
  }
  if (
    purpose === "quote-probe" &&
    (rule.persistentEnsureAllowanceNonCredit ||
      rule.persistentEnsureAllowanceCredit ||
      rule.elideEnclosingFlowBoundaryChecksNonCredit)
  ) {
    throw new Error("quote-probe purpose may never enable persistentEnsureAllowance or elideEnclosingFlowBoundaryChecks");
  }

  const folded =
    input.foldedStaticCallResults && input.foldedStaticCallResults.size > 0
      ? input.foldedStaticCallResults
      : undefined;

  const streamline = input.isCredit
    ? rule.streamlineExactClearApprovalCredit
    : rule.streamlineExactClearApprovalNonCredit;
  const persistent = input.isCredit
    ? rule.persistentEnsureAllowanceCredit
    : rule.persistentEnsureAllowanceNonCredit;
  const elideBoundary = input.isCredit
    ? false
    : rule.elideEnclosingFlowBoundaryChecksNonCredit;

  if (!streamline && !persistent && !elideBoundary && !folded) {
    return undefined;
  }

  return Object.freeze({
    ...(streamline ? { streamlineExactClearApproval: true } : {}),
    ...(persistent ? { persistentEnsureAllowance: true } : {}),
    ...(elideBoundary ? { elideEnclosingFlowBoundaryChecks: true } : {}),
    ...(folded ? { foldedStaticCallResults: folded } : {}),
  });
}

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
  return resolveExecutionLegOptimizationWithPolicy(EXECUTION_LEG_PURPOSE_POLICY, input);
}

const PRECOMPUTED_BASE_OPTIMIZATIONS: Readonly<
  Record<
    ExecutionLegPurpose,
    Readonly<{
      readonly credit: LiveCandidateExecutionOptimization | undefined;
      readonly nonCredit: LiveCandidateExecutionOptimization | undefined;
    }>
  >
> = Object.freeze({
  "quote-probe": Object.freeze({
    credit: resolveExecutionLegOptimizationWithPolicy(EXECUTION_LEG_PURPOSE_POLICY, {
      purpose: "quote-probe",
      isCredit: true,
    }),
    nonCredit: resolveExecutionLegOptimizationWithPolicy(EXECUTION_LEG_PURPOSE_POLICY, {
      purpose: "quote-probe",
      isCredit: false,
    }),
  }),
  "execution-flow": Object.freeze({
    credit: resolveExecutionLegOptimizationWithPolicy(EXECUTION_LEG_PURPOSE_POLICY, {
      purpose: "execution-flow",
      isCredit: true,
    }),
    nonCredit: resolveExecutionLegOptimizationWithPolicy(EXECUTION_LEG_PURPOSE_POLICY, {
      purpose: "execution-flow",
      isCredit: false,
    }),
  }),
  "acceptance-program-verify": Object.freeze({
    credit: resolveExecutionLegOptimizationWithPolicy(EXECUTION_LEG_PURPOSE_POLICY, {
      purpose: "acceptance-program-verify",
      isCredit: true,
    }),
    nonCredit: resolveExecutionLegOptimizationWithPolicy(EXECUTION_LEG_PURPOSE_POLICY, {
      purpose: "acceptance-program-verify",
      isCredit: false,
    }),
  }),
});

/**
 * Internal pre-resolved policy lookup for trusted hot-path compilers and authority issuers (`P01`).
 * Enforces `assertExecutionLegPurpose` fail-closed while reusing the module-load precomputed
 * policy table without repeating caller-exemption key enumeration on every leg.
 */
export function resolvePrevalidatedExecutionLegOptimization(
  purpose: ExecutionLegPurpose,
  isCredit: boolean,
  foldedStaticCallResults?: ReadonlyMap<string, "reverted" | string>,
): LiveCandidateExecutionOptimization | undefined {
  const validPurpose = assertExecutionLegPurpose(purpose);
  const bucket = PRECOMPUTED_BASE_OPTIMIZATIONS[validPurpose];
  const base = isCredit ? bucket.credit : bucket.nonCredit;
  const folded =
    foldedStaticCallResults && foldedStaticCallResults.size > 0
      ? foldedStaticCallResults
      : undefined;
  if (!folded) return base;
  return Object.freeze({
    ...(base ?? {}),
    foldedStaticCallResults: folded,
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
