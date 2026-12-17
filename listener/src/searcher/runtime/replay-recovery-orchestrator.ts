import assert from "node:assert/strict";

export type ReplayRecoverySource =
  | "live-snapshot"
  | "ready-7200-fallback"
  | "ready-7200-cold"
  | "explicit-pinned";

export interface ReplayRecoverySummary {
  readonly recoverySource: ReplayRecoverySource;
  readonly snapshotFallbackReason: string | null;
  readonly anchorBlock: number;
  readonly attemptedLiveSnapshot: boolean;
  readonly rebuiltIsolatedReady: boolean;
  readonly isExactPinned: boolean;
}

const NON_RECOVERABLE_BUSINESS_OR_FATAL_RE =
  /victim_reverted|victim_failed|no_profitable_amount|final_verification_failed|no_candidates|simulation_reverted|execution_reverted|insufficient_profit|below_ev_gate|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|HTTP 401|HTTP 403|HTTP 429|unauthorized|forbidden|rate limit/i;

const RECOVERABLE_SNAPSHOT_INCOMPATIBILITY_RE =
  /no matching continuation for these SQL tables|live continuation is incompatible|live continuation anchor reorged|Seed continuation baseline block|ContinuationMismatchError|continuation.*(?:mismatch|corrupt|invalid|checksum|envelope|magic|truncated|incompatible)|snapshot.*(?:export|unpack|corrupt|missing|incompatible|manifest|tar|pointer)|missing ready\/|Ready package.*(?:mismatch|registryDigest|companion|corrupt|missing|exceeds)|(?:edge-touch-bindings|claim-bindings|claim-touch-bindings)[^\n]*(?:missing|not found|mismatch|v1 tables are rejected|anchorBlockHash|sourceEdgesSha256|sourceClaimsSha256|engineFingerprint|without a verified matching)|required Ready tables[^\n]*(?:missing|mismatch|undeclared)|sourceEdgesSha256.*differs|SQL discovery window|SQL discovery hash differs|replay executor incompatible with deployed code/i;

/**
 * Classifies whether a replay startup / warm failure is a recoverable Live snapshot
 * incompatibility (corrupt tar/manifest, continuation mismatch, anchor reorg, table
 * registry/digest mismatch) vs a business/strategy simulation failure or RPC transport
 * error that MUST NOT trigger a Ready 7200 rebuild.
 */
export function isRecoverableSnapshotIncompatibilityError(err: unknown): boolean {
  if (!err) return false;
  const errName = err instanceof Error ? err.name : "";
  const message = err instanceof Error ? err.message : String(err);
  if (NON_RECOVERABLE_BUSINESS_OR_FATAL_RE.test(message)) {
    return false;
  }
  if (errName === "ContinuationMismatchError") {
    return true;
  }
  return RECOVERABLE_SNAPSHOT_INCOMPATIBILITY_RE.test(message);
}

export interface ReplayRecoveryPlanInput<T> {
  readonly anchorBlock: number;
  readonly isExactPinned: boolean;
  readonly hasAutoSelectedLiveSnapshot: boolean;
  /**
   * Attempts full snapshot recovery (`import -> verify -> restore -> warm(anchorBlock)`).
   * Only counts as a snapshot hit if every stage succeeds.
   */
  readonly tryLiveSnapshot?: () => Promise<T>;
  /**
   * Isolated Ready 7200 cold start / fallback at the exact same `anchorBlock`.
   * Invoked at most ONCE when an auto-selected snapshot fails with a recoverable incompatibility,
   * or directly when no auto-selected snapshot is available.
   */
  readonly tryReady7200Fallback: (fallbackReason: string | null) => Promise<T>;
  /**
   * Optional cleanup hook invoked before the single Ready 7200 fallback attempt
   * (e.g. wipe isolated ready/continuation/cache directories).
   */
  readonly onSnapshotFallback?: (reason: string) => void | Promise<void>;
}

export interface ReplayRecoveryPlanResult<T> {
  readonly result: T;
  readonly summary: ReplayRecoverySummary;
}

/**
 * Single shared recovery orchestrator for both single-block and batch historical replay:
 * 1. Exact reproduction (`--replay-mode=production`) or explicitly pinned inputs
 *    (`--ready-dir`, `--seed-state-dir`, `--window-file`) NEVER silently replace a broken
 *    snapshot with Ready 7200.
 * 2. Auto-selected Live snapshot hits ONLY when import + verify + restore + warm to
 *    `anchorBlock` ALL succeed.
 * 3. On a recoverable snapshot/warm incompatibility, preserves `snapshotFallbackReason`,
 *    runs `onSnapshotFallback` to clean isolated directories, and retries ONCE via
 *    Ready 7200 at the exact same `anchorBlock`.
 * 4. Business/strategy simulation errors or fatal RPC/auth errors NEVER trigger rebuild.
 */
export async function executeReplayRecoveryPlan<T>(
  input: ReplayRecoveryPlanInput<T>,
): Promise<ReplayRecoveryPlanResult<T>> {
  assert(
    Number.isSafeInteger(input.anchorBlock) && input.anchorBlock >= 0,
    `invalid replay recovery anchorBlock: ${String(input.anchorBlock)}`,
  );

  if (input.isExactPinned && input.hasAutoSelectedLiveSnapshot && input.tryLiveSnapshot) {
    try {
      const result = await input.tryLiveSnapshot();
      return Object.freeze({
        result,
        summary: Object.freeze({
          recoverySource: "explicit-pinned",
          snapshotFallbackReason: null,
          anchorBlock: input.anchorBlock,
          attemptedLiveSnapshot: true,
          rebuiltIsolatedReady: false,
          isExactPinned: true,
        }),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isRecoverableSnapshotIncompatibilityError(err)) {
        throw new Error(
          `Exact/pinned historical replay forbids silent Ready 7200 fallback at anchorBlock=${input.anchorBlock}: ${msg}`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  if (!input.isExactPinned && input.hasAutoSelectedLiveSnapshot && input.tryLiveSnapshot) {
    try {
      const result = await input.tryLiveSnapshot();
      return Object.freeze({
        result,
        summary: Object.freeze({
          recoverySource: "live-snapshot",
          snapshotFallbackReason: null,
          anchorBlock: input.anchorBlock,
          attemptedLiveSnapshot: true,
          rebuiltIsolatedReady: false,
          isExactPinned: false,
        }),
      });
    } catch (err) {
      if (!isRecoverableSnapshotIncompatibilityError(err)) {
        throw err;
      }
      const reason = err instanceof Error ? err.message : String(err);
      await input.onSnapshotFallback?.(reason);
      const result = await input.tryReady7200Fallback(reason);
      return Object.freeze({
        result,
        summary: Object.freeze({
          recoverySource: "ready-7200-fallback",
          snapshotFallbackReason: reason,
          anchorBlock: input.anchorBlock,
          attemptedLiveSnapshot: true,
          rebuiltIsolatedReady: true,
          isExactPinned: false,
        }),
      });
    }
  }

  const result = await input.tryReady7200Fallback(null);
  return Object.freeze({
    result,
    summary: Object.freeze({
      recoverySource: input.isExactPinned ? "explicit-pinned" : "ready-7200-cold",
      snapshotFallbackReason: null,
      anchorBlock: input.anchorBlock,
      attemptedLiveSnapshot: false,
      rebuiltIsolatedReady: false,
      isExactPinned: input.isExactPinned,
    }),
  });
}
