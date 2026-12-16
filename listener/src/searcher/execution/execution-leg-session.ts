import assert from "node:assert/strict";
import { createEffectiveQuoteSessions } from "../blockscan-effective-mid.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import { blockScanEdgeKey } from "../venues/blockscan-state-capability.js";
import {
  brandCompiledExecutionLeg,
  brandExecutionLegSession,
  type CompiledExecutionLeg,
  type CompileExecutionLegRequest,
  type ExecutionLegSession,
  type ExecutionLegSessionHandle,
} from "./execution-leg-policy.js";

const MAX_COMPILED_EXECUTION_LEG_CACHE = 32_768;

export interface CreateExecutionLegSessionHandleInput {
  readonly source: CanonicalSource;
  readonly executor: string;
  /**
   * Formal `purpose: "exact-execution"` authority opener.
   * Must NEVER be backed by `startupPriceSessions` or `sql-trial` quote probes.
   */
  readonly openExactSession: (
    requiredEdgeIds: ReadonlySet<string>,
  ) => Promise<StrictProductionRuntimeSession>;
  readonly onClose?: () => Promise<void> | void;
}

/**
 * Creates a source-pinned formal `ExecutionLegSessionHandle` with isolated
 * execution session & compiled-leg caches.
 *
 * - Every leg is backed strictly by formal `exact-execution` authority (identical
 *   to BlockScan's final trade execution path, including `execution-flow` Gas
 *   optimizations and immutable static topology folding).
 * - Prepared edges resolve synchronously in O(1) with 0 RPC calls.
 * - Cache lifetime is strictly bound to `(source.number, source.hash, source.generation, executor)`
 *   and is completely isolated from startup / Gate 2 `QuoteProbeLegSession` caches.
 */
export function createExecutionLegSessionHandle(
  input: CreateExecutionLegSessionHandleInput,
): ExecutionLegSessionHandle {
  const source: CanonicalSource = Object.freeze({
    number: input.source.number,
    hash: input.source.hash.toLowerCase(),
    generation: input.source.generation,
  });
  const executorLower = input.executor.toLowerCase();
  assert(
    Number.isSafeInteger(source.number) &&
      source.number >= 0 &&
      Number.isSafeInteger(source.generation) &&
      source.generation >= 0 &&
      /^0x[0-9a-f]{64}$/.test(source.hash),
    "execution leg session requires a valid canonical source",
  );

  const preparedByEdgeId = new Map<string, StrictProductionRuntimeSession>();
  const wrappedByEdgeId = new Map<string, ExecutionLegSession>();
  const compiledLegCache = new Map<string, CompiledExecutionLeg>();
  const attemptedUnavailable = new Set<string>();
  let closed = false;

  const strictSessions = createEffectiveQuoteSessions(async (requiredEdgeIds) => {
    const session = await input.openExactSession(requiredEdgeIds);
    const issued = new Set<string>();
    for (const edge of session.edges) {
      const id = blockScanEdgeKey(edge);
      preparedByEdgeId.set(id, session);
      issued.add(id);
      attemptedUnavailable.delete(id);
    }
    for (const id of requiredEdgeIds) {
      if (!issued.has(id) && !preparedByEdgeId.has(id)) {
        attemptedUnavailable.add(id);
      }
    }
    return session;
  });

  const prepareEdges = async (edgeIds: ReadonlySet<string>): Promise<void> => {
    if (closed || edgeIds.size === 0) return;
    const missing = new Set<string>();
    for (const id of edgeIds) {
      if (!preparedByEdgeId.has(id) && !attemptedUnavailable.has(id)) {
        missing.add(id);
      }
    }
    if (missing.size === 0) return;
    await strictSessions.prepareQuote(missing);
  };

  const sessionFor = (edge: TokenEdge): ExecutionLegSession | undefined => {
    if (closed) return undefined;
    const edgeId = blockScanEdgeKey(edge);
    const underlying = preparedByEdgeId.get(edgeId);
    if (!underlying) return undefined;

    const existing = wrappedByEdgeId.get(edgeId);
    if (existing) return existing;

    const wrapped = brandExecutionLegSession({
      source,
      executor: executorLower,
      executionVariantIds: (e) => underlying.executionVariantIds(e),
      ownsExecutionVariant: (e, variantId) => underlying.ownsExecutionVariant(e, variantId),
      confirmExecutionVariant: (e, variantId) => {
        underlying.confirmExecutionVariant(e, variantId);
        // Clear any unkeyed default cache entry for this edge when a variant is confirmed.
        compiledLegCache.delete(`${blockScanEdgeKey(e)}\u001f`);
      },
      compileExecutionLeg: (req: CompileExecutionLegRequest): CompiledExecutionLeg | null => {
        if (closed) return null;
        assert(
          req.executor.toLowerCase() === executorLower && req.runtimeEvidence.length === 0,
          "execution leg session mismatch for executor or runtime evidence",
        );
        if (req.variantId !== undefined && !underlying.ownsExecutionVariant(req.edge, req.variantId)) {
          return null;
        }
        const reqEdgeId = blockScanEdgeKey(req.edge);
        const useCache = req.creditRuntimeRate === undefined;
        const cacheKey = `${reqEdgeId}\u001f${req.variantId ?? ""}`;
        if (useCache) {
          const hit = compiledLegCache.get(cacheKey);
          if (hit !== undefined) return hit;
        }
        const built = underlying.buildRuntimeAmountLeg({
          edge: req.edge,
          executor: req.executor,
          runtimeEvidence: req.runtimeEvidence,
          ...(req.variantId !== undefined ? { variantId: req.variantId } : {}),
          ...(req.creditRuntimeRate !== undefined ? { creditRuntimeRate: req.creditRuntimeRate } : {}),
        });
        if (!built) return null;
        const branded = brandCompiledExecutionLeg({
          tokenIn: req.edge.tokenIn,
          tokenOut: req.edge.tokenOut,
          program: built.program,
          ...(built.inputMode !== undefined ? { inputMode: built.inputMode } : {}),
        });
        if (useCache) {
          if (compiledLegCache.size >= MAX_COMPILED_EXECUTION_LEG_CACHE) {
            compiledLegCache.clear();
          }
          compiledLegCache.set(cacheKey, branded);
        }
        return branded;
      },
    });
    wrappedByEdgeId.set(edgeId, wrapped);
    return wrapped;
  };

  return Object.freeze({
    source,
    executor: executorLower,
    prepareEdges,
    isPrepared: (edgeId: string): boolean => !closed && preparedByEdgeId.has(edgeId),
    preparedCount: (): number => preparedByEdgeId.size,
    preparedEdgeIds: (): readonly string[] => [...preparedByEdgeId.keys()],
    sessionFor,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      preparedByEdgeId.clear();
      wrappedByEdgeId.clear();
      compiledLegCache.clear();
      attemptedUnavailable.clear();
      await input.onClose?.();
    },
  });
}
