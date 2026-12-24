import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseRecordedLiveStateStreamFramesJsonl } from "../backrun/state-stream-historical-replay.js";
import {
  loadVerifiedTouchBindingsTableSync,
  type LoadedTouchBindingsTable,
} from "../parquet-edge-touch-bindings.js";
import {
  resolveReadyCompanionArtifacts,
  validateReadyCompanionArtifactsContract,
  type ResolvedReadyCompanionArtifacts,
} from "../production-startup-package.mjs";
import { computeTouchedEngineFingerprint } from "../venues/production-pool-log-scopes.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import {
  classifyReplaySubmissionSummary,
  classifyVictimOrderflowVisibility,
  computeMevShareSingleTxMatchingHash,
  extractMevShareEventEvidenceHashes,
  persistOrderflowJournalCloseReceipt,
  resolveMevShareEvidenceLookupHashes,
  type IndexedOrderflowWindow,
  type OrderflowDropReason,
  type OrderflowEvidenceGapReason,
  type OrderflowStateStreamVisibilityStatus,
  type OrderflowTxSource,
  type OrderflowTxVisibilityStatus,
  type OrderflowVisibilityStatus,
  type PersistedCloseReceiptOutcome,
  type ReplaySubmissionEvidenceSummary,
  type ReplaySubmissionStage,
  type StateStreamRoleEvidence,
  type StateStreamVisibilityMatch,
} from "./observed-orderflow-journal.js";

import {
  discoverMevShareFramesFile,
  LIVE_MEV_SHARE_FRAMES_SCHEMA,
  MEV_SHARE_FRAMES_FILENAME,
  resolveRecordedMevShareHintForReplay,
  type MevShareFrameReplayMatch,
  type MevShareFrameReplayStatus,
  type RecordedMevShareFrame,
} from "./mev-share-source.js";

export {
  classifyReplaySubmissionSummary,
  computeMevShareSingleTxMatchingHash,
  discoverMevShareFramesFile,
  extractMevShareEventEvidenceHashes,
  LIVE_MEV_SHARE_FRAMES_SCHEMA,
  MEV_SHARE_FRAMES_FILENAME,
  persistOrderflowJournalCloseReceipt,
  resolveMevShareEvidenceLookupHashes,
  resolveRecordedMevShareHintForReplay,
  type MevShareFrameReplayMatch,
  type MevShareFrameReplayStatus,
  type PersistedCloseReceiptOutcome,
  type RecordedMevShareFrame,
  type ReplaySubmissionEvidenceSummary,
  type ReplaySubmissionStage,
};

export interface ReplayOrderflowTriageLegLike {
  readonly pool: string;
  readonly poolId?: string | null;
  readonly selector: string;
  readonly tokenIn?: string;
  readonly tokenOut?: string;
  readonly matchedEdgeIds?: readonly string[];
}

export interface ReplayOrderflowTriageInput {
  readonly strategyKind: "EXCLUDED" | "BLOCKSCAN" | "BACKRUN" | "UNKNOWN";
  readonly blockNumber: number;
  readonly replayTargetBlock: number | null;
  readonly victimTxHash: string | null;
  readonly victimTxTo?: string | null;
  readonly legs: readonly ReplayOrderflowTriageLegLike[];
  readonly coverage: { readonly legs: readonly ReplayOrderflowTriageLegLike[] } | null;
}

const ADDRESS20_RE = /^0x[0-9a-f]{40}$/i;
const SIGNED_INT_RE = /^-?\d+$/;

export type ReplayOrderflowVisibilityStatus =
  | OrderflowVisibilityStatus
  | "TOP_OF_BLOCK_CANONICAL"
  | "UNRESOLVED_CAUSAL_VICTIM";

export interface ReplayOrderflowVisibilitySummary {
  readonly status: ReplayOrderflowVisibilityStatus;
  readonly txVisibilityStatus?:
    | OrderflowTxVisibilityStatus
    | "TOP_OF_BLOCK_CANONICAL"
    | "UNRESOLVED_CAUSAL_VICTIM";
  readonly stateStreamStatus?: OrderflowStateStreamVisibilityStatus;
  readonly victimTxHash: string | null;
  readonly victimTxTo?: string | null;
  readonly firstSeenHeadBlock: number | null;
  readonly firstSeenAtMs: number | null;
  readonly headObservedAtMs: number | null;
  readonly source: OrderflowTxSource | null;
  readonly dropReason: OrderflowDropReason | null;
  readonly stateStreamMatch?: StateStreamVisibilityMatch | null;
  readonly stateStreamEvidence?: StateStreamRoleEvidence | null;
  readonly stateStreamWithdrawnOnly?: boolean;
  readonly evidenceIncomplete?: boolean;
  readonly evidenceGapReason?: OrderflowEvidenceGapReason | null;
  readonly touchBindingsUnavailableReason?: string | null;
  readonly stateStreamTelemetryAvailable?: boolean;
}

export interface ReadyTouchBindingsLoadOutcome {
  readonly table: LoadedTouchBindingsTable | null;
  readonly unavailableReason: string | null;
  readonly artifacts: ResolvedReadyCompanionArtifacts;
}

function readOptionalInputMeta(inputPath?: string | null): {
  readonly edgeSha256?: string;
  readonly cutoffHash?: string;
  readonly readyFormat?: string;
} {
  if (!inputPath || !existsSync(inputPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(inputPath, "utf8")) as {
      format?: unknown;
      swaps?: { edgeSha256?: unknown; cutoffHash?: unknown };
    };
    const sha = parsed?.swaps?.edgeSha256;
    const cutoff = parsed?.swaps?.cutoffHash;
    const fmt = parsed?.format;
    return {
      ...(typeof sha === "string" && /^[a-f0-9]{64}$/i.test(sha) ? { edgeSha256: sha.toLowerCase() } : {}),
      ...(typeof cutoff === "string" && /^0x[a-f0-9]{64}$/i.test(cutoff) ? { cutoffHash: cutoff.toLowerCase() } : {}),
      ...(typeof fmt === "string" && fmt.length > 0 ? { readyFormat: fmt } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Single production touch-bindings loader for replay & evidence attribution.
 * Uses `resolveReadyCompanionArtifacts` + `validateReadyCompanionArtifactsContract`
 * (shared with packaging, Live intake, and `--live-run` staging), verifies strict v2
 * format, trusted receipt/manifest SHA-256 (never self-computed), `chainId === 1`,
 * `sourceEdgesSha256`, `anchorBlockHash`, and engine fingerprint, and NEVER silently
 * swallows missing/corrupt/v1 tables or the double-missing (file + receipt declaration
 * both absent) case:
 * - In `strictProduction` mode: throws fail-closed.
 * - In diagnostic/non-production mode: returns explicit `unavailableReason` so attribution
 *   marks `evidenceIncomplete: true` (`touch_bindings_unavailable`) instead of false `NOT_SEEN`.
 */
export function loadReadyTouchBindingsWithContract(input: {
  readonly readyDir?: string | null;
  readonly releaseDir?: string | null;
  readonly acceptanceDir?: string | null;
  readonly receiptPath?: string | null;
  readonly inputPath?: string | null;
  readonly strictProduction?: boolean;
  readonly enforceAnchorBlockHash?: string | null;
  readonly enforceEngineFingerprint?: boolean;
}): ReadyTouchBindingsLoadOutcome {
  const inputMeta = readOptionalInputMeta(input.inputPath);
  const contract = validateReadyCompanionArtifactsContract({
    readyDir: input.readyDir,
    releaseDir: input.releaseDir,
    acceptanceDir: input.acceptanceDir,
    receiptPath: input.receiptPath,
    readyFormat: inputMeta.readyFormat ?? "sql-live-input/v2",
    hasClaimSelectors: false,
    hostKind: "replay",
    strict: false,
    allowReadyManifestDigest: !input.strictProduction,
    sourceEdgesSha256: inputMeta.edgeSha256 ?? null,
    anchorBlockHash: input.enforceAnchorBlockHash ?? null,
  });
  const artifacts = contract.artifacts;

  if (artifacts.touchBindingsExpectedButMissing) {
    const reason =
      `acceptance receipt (${artifacts.receiptPath}) declares edge-touch-bindings.ndjson.gz ` +
      `but file was not found in readyDir (${input.readyDir ?? "none"}), acceptanceDir (${input.acceptanceDir ?? "none"}), or releaseDir (${input.releaseDir ?? "none"})`;
    if (input.strictProduction) {
      throw new Error(reason);
    }
    return Object.freeze({ table: null, unavailableReason: reason, artifacts });
  }

  if (!artifacts.edgeTouchBindingsPath) {
    const reason =
      contract.unavailableReason ??
      `required Ready table edge-touch-bindings.ndjson.gz and receipt declaration are both missing in readyDir (${input.readyDir ?? "none"}), acceptanceDir (${input.acceptanceDir ?? "none"}), or releaseDir (${input.releaseDir ?? "none"})`;
    if (input.strictProduction) {
      throw new Error(reason);
    }
    return Object.freeze({ table: null, unavailableReason: reason, artifacts });
  }

  const edgeSha256 = inputMeta.edgeSha256;
  // Proof tables are anchored at acceptance `tableAnchorBlockHash` or Ready 7200 `ready-artifacts-manifest.json.anchorBlockHash`,
  // NOT necessarily the earlier SQL discovery window cutoff hash (`inputMeta.cutoffHash`).
  const expectedProofAnchorHash =
    input.enforceAnchorBlockHash ??
    artifacts.tableAnchorBlockHash ??
    artifacts.readyManifestAnchorBlockHash ??
    inputMeta.cutoffHash ??
    undefined;
  const trustedExpectedSha =
    artifacts.expectedTouchBindingsSha256 ??
    (!input.strictProduction ? artifacts.manifestTouchBindingsSha256 : null);
  if (input.strictProduction && !artifacts.expectedTouchBindingsSha256) {
    throw new Error(
      `--replay-mode=production requires sealed protocol-acceptance-receipt.json with touchBindings.sha256 for ${artifacts.edgeTouchBindingsPath}`,
    );
  }
  try {
    const table = loadVerifiedTouchBindingsTableSync(
      artifacts.edgeTouchBindingsPath,
      trustedExpectedSha ?? undefined,
      {
        ...(edgeSha256 ? { enforceSourceEdgesSha256: edgeSha256 } : {}),
        ...(expectedProofAnchorHash ? { enforceAnchorBlockHash: expectedProofAnchorHash } : {}),
        enforceChainId: 1,
        ...(input.strictProduction || input.enforceEngineFingerprint
          ? { enforceEngineFingerprint: computeTouchedEngineFingerprint() }
          : {}),
      },
    );
    return Object.freeze({ table, unavailableReason: null, artifacts });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (input.strictProduction) {
      throw err instanceof Error ? err : new Error(reason);
    }
    return Object.freeze({ table: null, unavailableReason: reason, artifacts });
  }
}

export interface ReplayStateStreamEvidenceKeys {
  readonly pricedPoolAddresses: readonly string[];
  readonly verifiedStateDiffAddresses: readonly string[];
  readonly coincidentalStateDiffClueAddresses: readonly string[];
  readonly isPropAmmCandidate: boolean;
  readonly matchedEdgeCount: number;
}

let cachedDefaultOracleTouchSelectors: ReadonlySet<string> | undefined;

export function getProductionOracleTouchSelectors(): ReadonlySet<string> {
  if (cachedDefaultOracleTouchSelectors) return cachedDefaultOracleTouchSelectors;
  const set = new Set<string>();
  for (const [sel, mod] of sqlSelectorModules.entries()) {
    const def = mod.definition as unknown as {
      readonly oracleTouch?: unknown;
      readonly directState?: { readonly on?: readonly string[] };
    };
    if (def?.oracleTouch || (Array.isArray(def?.directState?.on) && def.directState.on.includes("oracle"))) {
      set.add(sel.toLowerCase());
    }
  }
  cachedDefaultOracleTouchSelectors = set;
  return set;
}

/**
 * Extracts strictly role-separated State-Stream lookup keys from a triaged competitor record
 * and its same-generation verified Touch bindings.
 *
 * - `pricedPoolAddresses`: pools of PropAMM legs (matched against journal `role="priced"`).
 * - `verifiedStateDiffAddresses`: ONLY `oracle`-tagged external storage/feeder dependencies bound
 *   to the exact `coverage.legs[].matchedEdgeIds` (matched against journal `role="stateDiff"`).
 *   Never expands all edges of a pool and never promotes pure `call-target` into storage proof.
 * - `coincidentalStateDiffClueAddresses`: top-level `victimTxTo` when not already verified on a
 *   matched edge; matches `stateDiff` strictly as `STATE_STREAM_COINCIDENTAL_MATCH`.
 */
export function extractReplayStateStreamEvidenceKeys(input: {
  readonly triageRecord: ReplayOrderflowTriageInput | null;
  readonly touchBindings?: LoadedTouchBindingsTable | null;
  readonly readyEdgesById?: ReadonlyMap<string, Pick<SqlPriceEdge, "candidateInstanceKey" | "poolAddress" | "poolId" | "selector" | "tokenIn" | "tokenOut">> | null;
  readonly oracleTouchSelectors?: ReadonlySet<string>;
  readonly victimTxToOverride?: string | null;
  readonly pricedPoolAddressesOverride?: readonly string[];
  readonly verifiedStateDiffAddressesOverride?: readonly string[];
  readonly matchedEdgeIdsOverride?: readonly string[];
}): ReplayStateStreamEvidenceKeys {
  const rec = input.triageRecord;
  const oracleSels = input.oracleTouchSelectors ?? getProductionOracleTouchSelectors();
  const pricedPools = new Set<string>();
  const verifiedStateDiffs = new Set<string>();
  let isPropAmmCandidate = false;
  let matchedEdgeCount = 0;

  for (const addr of input.pricedPoolAddressesOverride ?? []) {
    if (ADDRESS20_RE.test(addr)) {
      pricedPools.add(addr.toLowerCase());
      isPropAmmCandidate = true;
    }
  }
  for (const addr of input.verifiedStateDiffAddressesOverride ?? []) {
    if (ADDRESS20_RE.test(addr)) {
      verifiedStateDiffs.add(addr.toLowerCase());
      isPropAmmCandidate = true;
    }
  }

  for (const leg of rec?.legs ?? []) {
    if (leg.selector && oracleSels.has(leg.selector.toLowerCase())) {
      isPropAmmCandidate = true;
      if (leg.pool && ADDRESS20_RE.test(leg.pool) && !leg.poolId) {
        pricedPools.add(leg.pool.toLowerCase());
      }
    }
  }

  for (const leg of rec?.coverage?.legs ?? []) {
    const selLow = leg.selector?.toLowerCase() ?? "";
    const legIsOracle = selLow.length > 0 && oracleSels.has(selLow);
    if (legIsOracle) {
      isPropAmmCandidate = true;
      if (leg.pool && ADDRESS20_RE.test(leg.pool) && !leg.poolId) {
        pricedPools.add(leg.pool.toLowerCase());
      }
    }
    if (!input.touchBindings) continue;
    for (const edgeId of leg.matchedEdgeIds ?? []) {
      if (input.touchBindings.quarantinedEdgeKeys.has(edgeId)) continue;
      if (input.readyEdgesById) {
        const edge = input.readyEdgesById.get(edgeId);
        if (!edge) continue;
        if (leg.pool && edge.poolAddress.toLowerCase() !== leg.pool.toLowerCase()) continue;
        if (leg.selector && edge.selector.toLowerCase() !== selLow) continue;
        if (leg.poolId && (edge.poolId?.toLowerCase() ?? "") !== leg.poolId.toLowerCase()) continue;
        if (leg.tokenIn && edge.tokenIn.toLowerCase() !== leg.tokenIn.toLowerCase()) continue;
        if (leg.tokenOut && edge.tokenOut.toLowerCase() !== leg.tokenOut.toLowerCase()) continue;
      }
      matchedEdgeCount++;
      const extras = input.touchBindings.sqlExtraPoolTouches.get(edgeId);
      if (!extras) continue;
      for (const touch of extras) {
        if (!touch.activity?.on.includes("oracle")) continue;
        const addr = touch.poolAddress.toLowerCase();
        if (ADDRESS20_RE.test(addr)) {
          verifiedStateDiffs.add(addr);
        }
      }
    }
  }

  for (const edgeId of input.matchedEdgeIdsOverride ?? []) {
    if (input.touchBindings?.quarantinedEdgeKeys.has(edgeId)) continue;
    const edge = input.readyEdgesById?.get(edgeId);
    if (edge?.selector && oracleSels.has(edge.selector.toLowerCase())) {
      isPropAmmCandidate = true;
      if (edge.poolAddress && ADDRESS20_RE.test(edge.poolAddress) && !edge.poolId) {
        pricedPools.add(edge.poolAddress.toLowerCase());
      }
    }
    if (!input.touchBindings) continue;
    matchedEdgeCount++;
    const extras = input.touchBindings.sqlExtraPoolTouches.get(edgeId);
    if (!extras) continue;
    for (const touch of extras) {
      if (!touch.activity?.on.includes("oracle")) continue;
      const addr = touch.poolAddress.toLowerCase();
      if (ADDRESS20_RE.test(addr)) {
        verifiedStateDiffs.add(addr);
        isPropAmmCandidate = true;
      }
    }
  }

  const coincidentalClues = new Set<string>();
  const effectiveVictimTxTo = input.victimTxToOverride ?? rec?.victimTxTo ?? null;
  if (effectiveVictimTxTo && ADDRESS20_RE.test(effectiveVictimTxTo)) {
    const vTo = effectiveVictimTxTo.toLowerCase();
    if (!verifiedStateDiffs.has(vTo) && !pricedPools.has(vTo)) {
      coincidentalClues.add(vTo);
    }
  }

  return Object.freeze({
    pricedPoolAddresses: Object.freeze([...pricedPools].sort()),
    verifiedStateDiffAddresses: Object.freeze([...verifiedStateDiffs].sort()),
    coincidentalStateDiffClueAddresses: Object.freeze([...coincidentalClues].sort()),
    isPropAmmCandidate,
    matchedEdgeCount,
  });
}

function resolveStructuralGapReason(
  windowIndex: IndexedOrderflowWindow,
  targetBlock: number,
  opts?: {
    readonly expectedParentBlockHash?: string | null;
    readonly expectedTargetBlockHash?: string | null;
    readonly requireBlockSeal?: boolean;
  },
): OrderflowEvidenceGapReason | null {
  const parentBlock = targetBlock - 1;
  const reasons: OrderflowEvidenceGapReason[] = [];
  if (
    windowIndex.evidenceIncompleteBlocks.has(parentBlock) ||
    windowIndex.evidenceIncompleteBlocks.has(targetBlock)
  ) {
    reasons.push("journal_gap_marker");
  }
  if (
    windowIndex.reorgHeadBlocks.has(parentBlock) ||
    windowIndex.reorgHeadBlocks.has(targetBlock)
  ) {
    reasons.push("reorg_mixed_head");
  }
  const parentHead = windowIndex.headByBlock.get(parentBlock);
  const targetHead = windowIndex.headByBlock.get(targetBlock);
  if (
    parentHead &&
    !windowIndex.integrity.integrityMismatchBlocks.has(parentBlock) &&
    (!windowIndex.integrity.sealedHeadBlocks.has(parentBlock) ||
      !windowIndex.integrity.integrityVerifiedBlocks.has(parentBlock))
  ) {
    reasons.push("missing_block_seal");
  }
  if (
    windowIndex.integrity.blockHashMismatchBlocks.has(parentBlock) ||
    windowIndex.integrity.blockHashMismatchBlocks.has(targetBlock) ||
    Boolean(opts?.expectedParentBlockHash && parentHead && parentHead.blockHash.toLowerCase() !== opts.expectedParentBlockHash.toLowerCase()) ||
    Boolean(opts?.expectedTargetBlockHash && targetHead && targetHead.blockHash.toLowerCase() !== opts.expectedTargetBlockHash.toLowerCase())
  ) {
    reasons.push("block_hash_mismatch");
  }
  if (
    windowIndex.integrity.runIdMismatchBlocks.has(parentBlock) ||
    windowIndex.integrity.runIdMismatchBlocks.has(targetBlock)
  ) {
    reasons.push("run_id_mismatch");
  }
  if (
    windowIndex.integrity.integrityMismatchBlocks.has(parentBlock) ||
    windowIndex.integrity.integrityMismatchBlocks.has(targetBlock)
  ) {
    reasons.push("record_integrity_mismatch");
  }
  if (windowIndex.integrity.truncatedTailBytes > 0) reasons.push("truncated_tail");
  if (windowIndex.integrity.invalidRecordsSkipped > 0) reasons.push("corrupt_records");
  if (windowIndex.integrity.missingSegmentFiles.length > 0) reasons.push("missing_segment");
  if (windowIndex.integrity.ioErrorCount > 0) reasons.push("io_error");
  if (reasons.length === 0) return null;
  if (reasons.length > 1) return "multiple";
  return reasons[0]!;
}

/**
 * Single production entrypoint for replay orderflow visibility & state-stream attribution.
 * Replaces ad-hoc address assembly and selector lists in replay CLIs.
 */
export function evaluateReplayOrderflowEvidence(input: {
  readonly triageRecord: ReplayOrderflowTriageInput | null;
  readonly windowIndex: IndexedOrderflowWindow | null | undefined;
  readonly touchBindings?: LoadedTouchBindingsTable | null;
  readonly touchBindingsUnavailableReason?: string | null;
  readonly readyEdgesById?: ReadonlyMap<string, Pick<SqlPriceEdge, "candidateInstanceKey" | "poolAddress" | "poolId" | "selector" | "tokenIn" | "tokenOut">> | null;
  readonly oracleTouchSelectors?: ReadonlySet<string>;
  readonly victimHashOverride?: string | null;
  readonly victimTxToOverride?: string | null;
  readonly pricedPoolAddressesOverride?: readonly string[];
  readonly verifiedStateDiffAddressesOverride?: readonly string[];
  readonly matchedEdgeIdsOverride?: readonly string[];
  readonly targetBlockOverride?: number | null;
  readonly expectedParentBlockHash?: string | null;
  readonly expectedTargetBlockHash?: string | null;
  readonly expectedRunId?: string | null;
  readonly requireBlockSeal?: boolean;
}): ReplayOrderflowVisibilitySummary | null {
  const rec = input.triageRecord;
  if (
    !rec &&
    !input.victimHashOverride &&
    !input.victimTxToOverride &&
    !(input.pricedPoolAddressesOverride?.length) &&
    !(input.verifiedStateDiffAddressesOverride?.length) &&
    !(input.matchedEdgeIdsOverride?.length)
  ) {
    return null;
  }
  if (rec?.strategyKind === "EXCLUDED") return null;
  if (rec?.strategyKind === "UNKNOWN" && !input.victimHashOverride) return null;
  const targetBlk = input.targetBlockOverride ?? rec?.replayTargetBlock ?? rec?.blockNumber ?? null;
  if (targetBlk === null) return null;

  const winIdx = input.windowIndex ?? null;
  const effectiveVictimTxTo = input.victimTxToOverride ?? rec?.victimTxTo ?? null;
  const keys = extractReplayStateStreamEvidenceKeys({
    triageRecord: rec,
    touchBindings: input.touchBindings,
    readyEdgesById: input.readyEdgesById,
    oracleTouchSelectors: input.oracleTouchSelectors,
    victimTxToOverride: effectiveVictimTxTo,
    pricedPoolAddressesOverride: input.pricedPoolAddressesOverride,
    verifiedStateDiffAddressesOverride: input.verifiedStateDiffAddressesOverride,
    matchedEdgeIdsOverride: input.matchedEdgeIdsOverride,
  });

  if (rec?.strategyKind === "BLOCKSCAN" && !input.victimHashOverride) {
    const parentHead = winIdx?.headByBlock.get(targetBlk - 1);
    const gapReason = winIdx
      ? resolveStructuralGapReason(winIdx, targetBlk, {
          expectedParentBlockHash: input.expectedParentBlockHash,
          expectedTargetBlockHash: input.expectedTargetBlockHash,
          requireBlockSeal: input.requireBlockSeal,
        })
      : null;
    const incomplete = gapReason !== null;
    const status: ReplayOrderflowVisibilityStatus = parentHead
      ? "TOP_OF_BLOCK_CANONICAL"
      : incomplete
        ? "EVIDENCE_INCOMPLETE"
        : "JOURNAL_UNAVAILABLE";
    return Object.freeze({
      status,
      txVisibilityStatus: status,
      stateStreamStatus: "STATE_STREAM_NOT_APPLICABLE",
      victimTxHash: null,
      victimTxTo: null,
      firstSeenHeadBlock: parentHead ? targetBlk - 1 : null,
      firstSeenAtMs: parentHead?.seenAtMs ?? null,
      headObservedAtMs: winIdx?.headByBlock.get(targetBlk)?.seenAtMs ?? null,
      source: null,
      dropReason: null,
      stateStreamMatch: null,
      stateStreamEvidence: null,
      stateStreamWithdrawnOnly: false,
      evidenceIncomplete: incomplete,
      evidenceGapReason: gapReason,
      stateStreamTelemetryAvailable: winIdx?.hasStateStreamTelemetry ?? false,
    });
  }

  const classifyOpts = {
    pricedPoolAddresses: keys.pricedPoolAddresses,
    verifiedStateDiffAddresses: keys.verifiedStateDiffAddresses,
    coincidentalStateDiffClueAddresses: keys.coincidentalStateDiffClueAddresses,
    isPropAmmCandidate: keys.isPropAmmCandidate,
    ...(input.expectedParentBlockHash ? { expectedParentBlockHash: input.expectedParentBlockHash } : {}),
    ...(input.expectedTargetBlockHash ? { expectedTargetBlockHash: input.expectedTargetBlockHash } : {}),
    ...(input.expectedRunId ? { expectedRunId: input.expectedRunId } : {}),
    ...(input.requireBlockSeal ? { requireBlockSeal: true } : {}),
  } as const;

  const tbUnavailableReason =
    typeof input.touchBindingsUnavailableReason === "string" && input.touchBindingsUnavailableReason.trim().length > 0
      ? input.touchBindingsUnavailableReason.trim()
      : null;

  const applyTouchBindingsGapIfAffected = (
    summary: ReplayOrderflowVisibilitySummary,
  ): ReplayOrderflowVisibilitySummary => {
    if (!tbUnavailableReason) return summary;
    const stateDiffAffected =
      keys.isPropAmmCandidate ||
      Boolean(effectiveVictimTxTo && ADDRESS20_RE.test(effectiveVictimTxTo));
    if (!stateDiffAffected) return summary;
    if (summary.stateStreamStatus === "SEEN_STATE_STREAM") return summary;
    const prevGap = summary.evidenceGapReason ?? null;
    const nextGap: OrderflowEvidenceGapReason =
      prevGap === null
        ? "touch_bindings_unavailable"
        : prevGap === "touch_bindings_unavailable"
          ? "touch_bindings_unavailable"
          : "multiple";
    const nextStateStreamStatus: OrderflowStateStreamVisibilityStatus =
      summary.stateStreamStatus === "STATE_STREAM_ADDRESS_NOT_SEEN" ||
      summary.stateStreamStatus === "STATE_STREAM_COINCIDENTAL_MATCH" ||
      summary.stateStreamStatus === "STATE_STREAM_TELEMETRY_UNAVAILABLE" ||
      summary.stateStreamStatus === "STATE_STREAM_NOT_APPLICABLE" ||
      summary.stateStreamStatus === undefined
        ? "STATE_STREAM_EVIDENCE_INCOMPLETE"
        : summary.stateStreamStatus;
    const nextTopStatus: ReplayOrderflowVisibilityStatus =
      summary.status === "STATE_STREAM_ADDRESS_NOT_SEEN"
        ? "EVIDENCE_INCOMPLETE"
        : summary.status;
    return Object.freeze({
      ...summary,
      status: nextTopStatus,
      stateStreamStatus: nextStateStreamStatus,
      evidenceIncomplete: true,
      evidenceGapReason: nextGap,
      touchBindingsUnavailableReason: tbUnavailableReason,
    });
  };

  const victimHash = input.victimHashOverride ?? rec?.victimTxHash ?? null;
  if (!victimHash) {
    const hasAnyKey =
      keys.pricedPoolAddresses.length > 0 ||
      keys.verifiedStateDiffAddresses.length > 0 ||
      keys.coincidentalStateDiffClueAddresses.length > 0;
    if (hasAnyKey) {
      const ssVis = classifyVictimOrderflowVisibility(winIdx, targetBlk, "", classifyOpts);
      if (
        ssVis.status === "SEEN_STATE_STREAM" ||
        ssVis.status === "STATE_STREAM_WITHDRAWN_ONLY" ||
        ssVis.status === "STATE_STREAM_ADDRESS_NOT_SEEN" ||
        ssVis.status === "EVIDENCE_INCOMPLETE"
      ) {
        return applyTouchBindingsGapIfAffected(Object.freeze({
          status: ssVis.status,
          txVisibilityStatus: ssVis.txVisibilityStatus,
          stateStreamStatus: ssVis.stateStreamStatus,
          victimTxHash: null,
          victimTxTo: rec?.victimTxTo ?? null,
          firstSeenHeadBlock: ssVis.firstSeenHeadBlock,
          firstSeenAtMs: ssVis.firstSeenAtMs,
          headObservedAtMs: ssVis.headObservedAtMs,
          source: null,
          dropReason: null,
          stateStreamMatch: ssVis.stateStreamMatch ?? null,
          stateStreamEvidence: ssVis.stateStreamEvidence ?? null,
          stateStreamWithdrawnOnly: ssVis.stateStreamWithdrawnOnly ?? false,
          evidenceIncomplete: ssVis.evidenceIncomplete ?? false,
          evidenceGapReason: ssVis.evidenceGapReason ?? null,
          stateStreamTelemetryAvailable: ssVis.stateStreamTelemetryAvailable ?? false,
        }));
      }
    }
    const hasParentHead = Boolean(winIdx?.headByBlock.has(targetBlk - 1));
    const gapReason = winIdx ? resolveStructuralGapReason(winIdx, targetBlk) : null;
    const incomplete = gapReason !== null;
    const fallbackStatus: ReplayOrderflowVisibilityStatus = hasParentHead
      ? "UNRESOLVED_CAUSAL_VICTIM"
      : incomplete
        ? "EVIDENCE_INCOMPLETE"
        : "JOURNAL_UNAVAILABLE";
    return applyTouchBindingsGapIfAffected(Object.freeze({
      status: fallbackStatus,
      txVisibilityStatus: fallbackStatus,
      stateStreamStatus: keys.isPropAmmCandidate
        ? incomplete
          ? "STATE_STREAM_EVIDENCE_INCOMPLETE"
          : "STATE_STREAM_TELEMETRY_UNAVAILABLE"
        : "STATE_STREAM_NOT_APPLICABLE",
      victimTxHash: null,
      victimTxTo: rec?.victimTxTo ?? null,
      firstSeenHeadBlock: null,
      firstSeenAtMs: null,
      headObservedAtMs: winIdx?.headByBlock.get(targetBlk)?.seenAtMs ?? null,
      source: null,
      dropReason: null,
      stateStreamMatch: null,
      stateStreamEvidence: null,
      stateStreamWithdrawnOnly: false,
      evidenceIncomplete: incomplete,
      evidenceGapReason: gapReason,
      stateStreamTelemetryAvailable: winIdx?.hasStateStreamTelemetry ?? false,
    }));
  }

  const vis = classifyVictimOrderflowVisibility(winIdx, targetBlk, victimHash, classifyOpts);
  return applyTouchBindingsGapIfAffected(Object.freeze({
    status: vis.status,
    txVisibilityStatus: vis.txVisibilityStatus,
    stateStreamStatus: vis.stateStreamStatus,
    victimTxHash: vis.victimTxHash,
    victimTxTo: effectiveVictimTxTo,
    firstSeenHeadBlock: vis.firstSeenHeadBlock,
    firstSeenAtMs: vis.firstSeenAtMs,
    headObservedAtMs: vis.headObservedAtMs,
    source: vis.source,
    dropReason: vis.dropReason,
    stateStreamMatch: vis.stateStreamMatch ?? null,
    stateStreamEvidence: vis.stateStreamEvidence ?? null,
    stateStreamWithdrawnOnly: vis.stateStreamWithdrawnOnly ?? false,
    evidenceIncomplete: vis.evidenceIncomplete ?? false,
    evidenceGapReason: vis.evidenceGapReason ?? null,
    stateStreamTelemetryAvailable: vis.stateStreamTelemetryAvailable ?? false,
  }));
}

/**
 * Shared single-transaction orderflow Evidence evaluator so single-tx replay (`--backrun-victim-tx`)
 * and batch replay (`--tx` / `--live-run`) consume the exact same touch-bindings loader, query keys,
 * integrity checks, and classification logic (R04 / R06).
 */
export function evaluateSingleTxReplayOrderflowEvidence(input: {
  readonly victimTxHash: string | null;
  readonly victimTxTo?: string | null;
  readonly targetBlock: number;
  readonly expectedParentBlockHash?: string | null;
  readonly expectedTargetBlockHash?: string | null;
  readonly expectedRunId?: string | null;
  readonly windowIndex: IndexedOrderflowWindow | null | undefined;
  readonly readyDir?: string | null;
  readonly releaseDir?: string | null;
  readonly acceptanceDir?: string | null;
  readonly inputPath?: string | null;
  readonly strictProduction?: boolean;
  readonly triageRecord?: ReplayOrderflowTriageInput | null;
  readonly readyEdgesById?: ReadonlyMap<string, Pick<SqlPriceEdge, "candidateInstanceKey" | "poolAddress" | "poolId" | "selector" | "tokenIn" | "tokenOut">> | null;
  readonly pricedPoolAddressesOverride?: readonly string[];
  readonly verifiedStateDiffAddressesOverride?: readonly string[];
}): ReplayOrderflowVisibilitySummary | null {
  let touchBindings: LoadedTouchBindingsTable | null = null;
  let touchBindingsUnavailableReason: string | null = null;
  if (input.readyDir || input.releaseDir || input.acceptanceDir || input.inputPath) {
    const loaded = loadReadyTouchBindingsWithContract({
      readyDir: input.readyDir ?? null,
      releaseDir: input.releaseDir ?? null,
      acceptanceDir: input.acceptanceDir ?? null,
      inputPath: input.inputPath ?? null,
      strictProduction: Boolean(input.strictProduction),
    });
    touchBindings = loaded.table;
    touchBindingsUnavailableReason = loaded.unavailableReason;
  }
  return evaluateReplayOrderflowEvidence({
    triageRecord: input.triageRecord ?? null,
    windowIndex: input.windowIndex,
    touchBindings,
    touchBindingsUnavailableReason,
    readyEdgesById: input.readyEdgesById ?? null,
    victimHashOverride: input.victimTxHash,
    victimTxToOverride: input.victimTxTo ?? null,
    pricedPoolAddressesOverride: input.pricedPoolAddressesOverride,
    verifiedStateDiffAddressesOverride: input.verifiedStateDiffAddressesOverride,
    targetBlockOverride: input.targetBlock,
    ...(input.expectedParentBlockHash ? { expectedParentBlockHash: input.expectedParentBlockHash } : {}),
    ...(input.expectedTargetBlockHash ? { expectedTargetBlockHash: input.expectedTargetBlockHash } : {}),
    ...(input.expectedRunId ? { expectedRunId: input.expectedRunId } : {}),
  });
}

// ---------------------------------------------------------------------------
// Shared State-Stream Shadow Record Codec & Coherent Best-Wave Summarizer
// ---------------------------------------------------------------------------

export interface StateStreamShadowBuilderResult {
  readonly builder: string;
  readonly accepted: boolean;
  readonly receiptStatus?: string;
  readonly bundleHash?: string;
  readonly sendStartedAtMs?: number;
  readonly responseAtMs?: number;
  readonly error?: string;
}

export interface StateStreamShadowClue {
  readonly targetBlock: number;
  readonly signalId: string;
  readonly submissionId: string | null;
  readonly arbTxHash: string | null;
  readonly replacementUuid: string | null;
  readonly wireReplacementUuid: string | null;
  readonly builders?: readonly string[];
  readonly builderResults: readonly StateStreamShadowBuilderResult[];
  readonly streamName: string | null;
  readonly snapshotSeq: number | null;
  readonly wave: number | null;
  readonly revision: number | null;
  readonly mode: string | null;
  readonly disposition: string | null;
  readonly accepted: boolean | null;
  readonly profitToken: string | null;
  readonly grossProfitWeth: string | null;
  readonly baseGasCostWei: string | null;
  readonly netProfitWei: string | null;
  readonly coinbaseBidWei: string | null;
  readonly gasUsed: string | null;
  readonly bribeMode: string | null;
  readonly loweredMode: string | null;
  readonly edgeIds: readonly string[];
  readonly tsMs: number | null;
  readonly firstSendStartedAtMs: number | null;
  readonly summaryCompletedAtMs: number | null;
}

export interface ParsedStateStreamShadowResult {
  readonly clues: readonly StateStreamShadowClue[];
  readonly malformedLines: number;
}

function parseOptionalInt(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isSafeInteger(raw)) return raw;
  if (typeof raw === "string" && /^-?\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function parseOptionalTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.trunc(raw);
  if (typeof raw === "string" && raw.trim().length > 0) {
    if (/^\d+$/.test(raw.trim())) {
      const n = Number(raw.trim());
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseOptionalWeiString(raw: unknown): string | null {
  if (typeof raw === "string" && SIGNED_INT_RE.test(raw.trim())) return raw.trim();
  if (typeof raw === "number" && Number.isSafeInteger(raw)) return String(raw);
  if (typeof raw === "bigint") return raw.toString();
  return null;
}

/**
 * Shared decoder for `state-stream-shadow.jsonl` lines written by `BuilderBundleExecutor`.
 * Preserves all execution & accounting fields (`snapshotSeq`, `wave`, `revision`, `disposition`,
 * `accepted`, `gasUsed`, `baseGasCostWei`, `bribeMode`, `loweredMode`) without coercing missing
 * or negative values to `0`.
 */
export function parseStateStreamShadowJsonl(raw: string): ParsedStateStreamShadowResult {
  if (!raw.trim()) {
    return Object.freeze({ clues: Object.freeze([]), malformedLines: 0 });
  }
  const out: StateStreamShadowClue[] = [];
  let malformedLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t) as Record<string, unknown>;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        malformedLines++;
        continue;
      }
      const targetBlock = parseOptionalInt(obj.targetBlock);
      const signalId =
        typeof obj.signalId === "string"
          ? obj.signalId
          : typeof obj.victimTxHash === "string"
            ? obj.victimTxHash
            : "";
      if (targetBlock === null || targetBlock <= 0 || !signalId) {
        malformedLines++;
        continue;
      }
      const edgeIds = Array.isArray(obj.edgeIds)
        ? obj.edgeIds.filter((e): e is string => typeof e === "string")
        : [];
      const submissionId =
        typeof obj.submissionId === "string" && obj.submissionId.trim()
          ? obj.submissionId.trim()
          : typeof obj.submission_id === "string" && obj.submission_id.trim()
            ? obj.submission_id.trim()
            : null;
      const arbTxHash =
        typeof obj.arbTxHash === "string" && obj.arbTxHash.trim()
          ? obj.arbTxHash.trim()
          : typeof obj.backrunTxHash === "string" && obj.backrunTxHash.trim()
            ? obj.backrunTxHash.trim()
            : null;
      const replacementUuid =
        typeof obj.replacementUuid === "string" && obj.replacementUuid.trim()
          ? obj.replacementUuid.trim()
          : null;
      const wireReplacementUuid =
        typeof obj.wireReplacementUuid === "string" && obj.wireReplacementUuid.trim()
          ? obj.wireReplacementUuid.trim()
          : null;
      const builders = Array.isArray(obj.builders)
        ? obj.builders
            .filter((b): b is string => typeof b === "string" && b.trim().length > 0)
            .map((b) => b.trim())
        : [];
      const builderResults: StateStreamShadowBuilderResult[] = [];
      if (Array.isArray(obj.builderResults)) {
        for (const item of obj.builderResults) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          if (typeof rec.builder !== "string" || !rec.builder.trim() || typeof rec.accepted !== "boolean") {
            continue;
          }
          const sendStartedAtMs = parseOptionalTimestampMs(rec.sendStartedAtMs);
          const responseAtMs = parseOptionalTimestampMs(rec.responseAtMs);
          builderResults.push(
            Object.freeze({
              builder: rec.builder.trim(),
              accepted: rec.accepted,
              ...(typeof rec.receiptStatus === "string" && rec.receiptStatus
                ? { receiptStatus: rec.receiptStatus }
                : {}),
              ...(typeof rec.bundleHash === "string" && rec.bundleHash ? { bundleHash: rec.bundleHash } : {}),
              ...(sendStartedAtMs !== null ? { sendStartedAtMs } : {}),
              ...(responseAtMs !== null ? { responseAtMs } : {}),
              ...(typeof rec.error === "string" && rec.error ? { error: rec.error } : {}),
            }),
          );
        }
      }
      out.push(
        Object.freeze({
          targetBlock,
          signalId,
          submissionId,
          arbTxHash,
          replacementUuid,
          wireReplacementUuid,
          ...(builders.length > 0 ? { builders: Object.freeze(builders) } : {}),
          builderResults: Object.freeze(builderResults),
          streamName: typeof obj.streamName === "string" ? obj.streamName : null,
          snapshotSeq: parseOptionalInt(obj.snapshotSeq),
          wave: parseOptionalInt(obj.wave),
          revision: parseOptionalInt(obj.revision),
          mode: typeof obj.mode === "string" ? obj.mode : null,
          disposition: typeof obj.disposition === "string" ? obj.disposition : null,
          accepted: typeof obj.accepted === "boolean" ? obj.accepted : null,
          profitToken: typeof obj.profitToken === "string" ? obj.profitToken : null,
          grossProfitWeth: parseOptionalWeiString(obj.grossProfitWeth),
          baseGasCostWei: parseOptionalWeiString(obj.baseGasCostWei),
          netProfitWei: parseOptionalWeiString(obj.netProfitWei),
          coinbaseBidWei: parseOptionalWeiString(obj.coinbaseBidWei),
          gasUsed: parseOptionalWeiString(obj.gasUsed),
          bribeMode: typeof obj.bribeMode === "string" ? obj.bribeMode : null,
          loweredMode: typeof obj.loweredMode === "string" ? obj.loweredMode : null,
          edgeIds: Object.freeze(edgeIds),
          tsMs: parseOptionalTimestampMs(obj.tsMs ?? obj.ts),
          firstSendStartedAtMs: parseOptionalTimestampMs(obj.firstSendStartedAtMs),
          summaryCompletedAtMs: parseOptionalTimestampMs(obj.summaryCompletedAtMs),
        }),
      );
    } catch {
      malformedLines++;
    }
  }
  return Object.freeze({ clues: Object.freeze(out), malformedLines });
}

export interface StateStreamCoherentBestWave {
  readonly signalId: string;
  readonly streamName: string | null;
  readonly snapshotSeq: number | null;
  readonly wave: number | null;
  readonly revision: number | null;
  readonly mode: string | null;
  readonly disposition: string | null;
  readonly accepted: boolean | null;
  readonly profitToken: string | null;
  readonly expectedGrossProfitWei: string | null;
  readonly expectedBaseGasCostWei: string | null;
  readonly coinbaseBidWei: string | null;
  readonly expectedNetProfitWei: string | null;
  readonly gasUsed: string | null;
  readonly bribeMode: string | null;
  readonly loweredMode: string | null;
  readonly edgeIds: readonly string[];
  readonly tsMs: number | null;
}

export interface StateStreamShadowBlockSummary {
  readonly targetBlock: number;
  readonly streamNames: readonly string[];
  readonly clueCount: number;
  /** All three amounts come from the EXACT SAME winning `bestWave` record (never cross-wave max). */
  readonly bestGrossWei: string;
  readonly bestBidWei: string;
  readonly bestNetWei: string;
  readonly bestWave: StateStreamCoherentBestWave | null;
  /** Diagnostic-only independent cross-wave maxima, strictly separated from `bestWave`. */
  readonly independentMaxAcrossWaves: {
    readonly maxGrossWei: string | null;
    readonly maxBidWei: string | null;
    readonly maxNetWei: string | null;
  };
  readonly signalIds: readonly string[];
}

function parseSignedBigIntOrNull(raw: string | null): bigint | null {
  if (!raw || !SIGNED_INT_RE.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

function compareOptionalBigIntDesc(a: bigint | null, b: bigint | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a > b ? -1 : 1;
}

function compareCoherentShadowWave(a: StateStreamShadowClue, b: StateStreamShadowClue): number {
  // Primary ordering: netProfitWei -> coinbaseBidWei -> grossProfitWeth (descending).
  const netCmp = compareOptionalBigIntDesc(
    parseSignedBigIntOrNull(a.netProfitWei),
    parseSignedBigIntOrNull(b.netProfitWei),
  );
  if (netCmp !== 0) return netCmp;
  const bidCmp = compareOptionalBigIntDesc(
    parseSignedBigIntOrNull(a.coinbaseBidWei),
    parseSignedBigIntOrNull(b.coinbaseBidWei),
  );
  if (bidCmp !== 0) return bidCmp;
  const grossCmp = compareOptionalBigIntDesc(
    parseSignedBigIntOrNull(a.grossProfitWeth),
    parseSignedBigIntOrNull(b.grossProfitWeth),
  );
  if (grossCmp !== 0) return grossCmp;
  // Deterministic tie-breaker: snapshotSeq -> wave -> revision -> signalId.
  const seqA = a.snapshotSeq ?? Number.MAX_SAFE_INTEGER;
  const seqB = b.snapshotSeq ?? Number.MAX_SAFE_INTEGER;
  if (seqA !== seqB) return seqA - seqB;
  const waveA = a.wave ?? Number.MAX_SAFE_INTEGER;
  const waveB = b.wave ?? Number.MAX_SAFE_INTEGER;
  if (waveA !== waveB) return waveA - waveB;
  const revA = a.revision ?? Number.MAX_SAFE_INTEGER;
  const revB = b.revision ?? Number.MAX_SAFE_INTEGER;
  if (revA !== revB) return revA - revB;
  return a.signalId.localeCompare(b.signalId);
}

/**
 * Summarizes State-Stream shadow clues per block using a SINGLE coherent winning `bestWave`
 * record for `(bestGrossWei, bestBidWei, bestNetWei, bestWave)`, eliminating phantom cross-wave
 * stitched tuples. Independent per-metric maxima are kept explicitly in `independentMaxAcrossWaves`.
 */
export function summarizeStateStreamShadowClues(
  clues: readonly StateStreamShadowClue[],
): readonly StateStreamShadowBlockSummary[] {
  const byBlock = new Map<
    number,
    {
      streams: Set<string>;
      clueCount: number;
      bestClue: StateStreamShadowClue | null;
      maxGrossWei: bigint | null;
      maxBidWei: bigint | null;
      maxNetWei: bigint | null;
      signalIds: Set<string>;
    }
  >();

  for (const clue of clues) {
    let entry = byBlock.get(clue.targetBlock);
    if (!entry) {
      entry = {
        streams: new Set(),
        clueCount: 0,
        bestClue: null,
        maxGrossWei: null,
        maxBidWei: null,
        maxNetWei: null,
        signalIds: new Set(),
      };
      byBlock.set(clue.targetBlock, entry);
    }
    entry.clueCount++;
    if (clue.streamName) entry.streams.add(clue.streamName);
    if (clue.signalId) entry.signalIds.add(clue.signalId);
    if (!entry.bestClue || compareCoherentShadowWave(clue, entry.bestClue) < 0) {
      entry.bestClue = clue;
    }
    const g = parseSignedBigIntOrNull(clue.grossProfitWeth);
    const b = parseSignedBigIntOrNull(clue.coinbaseBidWei);
    const n = parseSignedBigIntOrNull(clue.netProfitWei);
    if (g !== null && (entry.maxGrossWei === null || g > entry.maxGrossWei)) entry.maxGrossWei = g;
    if (b !== null && (entry.maxBidWei === null || b > entry.maxBidWei)) entry.maxBidWei = b;
    if (n !== null && (entry.maxNetWei === null || n > entry.maxNetWei)) entry.maxNetWei = n;
  }

  return Object.freeze(
    [...byBlock.entries()]
      .sort(([a], [b]) => a - b)
      .map(([targetBlock, entry]) => {
        const best = entry.bestClue;
        const bestWave: StateStreamCoherentBestWave | null = best
          ? Object.freeze({
              signalId: best.signalId,
              streamName: best.streamName,
              snapshotSeq: best.snapshotSeq,
              wave: best.wave,
              revision: best.revision,
              mode: best.mode,
              disposition: best.disposition,
              accepted: best.accepted,
              profitToken: best.profitToken,
              expectedGrossProfitWei: best.grossProfitWeth,
              expectedBaseGasCostWei: best.baseGasCostWei,
              coinbaseBidWei: best.coinbaseBidWei,
              expectedNetProfitWei: best.netProfitWei,
              gasUsed: best.gasUsed,
              bribeMode: best.bribeMode,
              loweredMode: best.loweredMode,
              edgeIds: best.edgeIds,
              tsMs: best.tsMs,
            })
          : null;
        return Object.freeze({
          targetBlock,
          streamNames: Object.freeze([...entry.streams].sort()),
          clueCount: entry.clueCount,
          bestGrossWei: best?.grossProfitWeth ?? "0",
          bestBidWei: best?.coinbaseBidWei ?? "0",
          bestNetWei: best?.netProfitWei ?? "0",
          bestWave,
          independentMaxAcrossWaves: Object.freeze({
            maxGrossWei: entry.maxGrossWei !== null ? entry.maxGrossWei.toString() : null,
            maxBidWei: entry.maxBidWei !== null ? entry.maxBidWei.toString() : null,
            maxNetWei: entry.maxNetWei !== null ? entry.maxNetWei.toString() : null,
          }),
          signalIds: Object.freeze([...entry.signalIds].sort()),
        });
      }),
  );
}

// ---------------------------------------------------------------------------
// Validated Replay Analysis Report Builder (Unifies Regular + Shadow Reports)
// ---------------------------------------------------------------------------

export const HISTORICAL_REPLAY_ANALYSIS_REPORT_SCHEMA = "historical-replay-analysis-report/v3" as const;

export interface ValidatedReplayAnalysisSummaryInput extends Record<string, unknown> {
  readonly schema: string;
  readonly dualColumnVerdictCounts: Readonly<Record<string, number>>;
  readonly orderflowVisibilityCounts: Readonly<Record<string, number>>;
}

export interface ValidatedReplayAnalysisTransactionLike extends Record<string, unknown> {
  readonly dualColumnVerdict: unknown;
  readonly orderflowVisibility: unknown;
  readonly liveObservedReplay: unknown;
}

/**
 * Unified builder for `replay-analysis-report.json` shared across regular and shadow replay modes.
 * Explicitly separates top-level `schema` (`historical-replay-analysis-report/v3`) from
 * `summarySchema` (`competitor-gap-summary/v1`) so spreading `summary` can NEVER overwrite `schema`,
 * and asserts that orderflow visibility & dual-column fields are never dropped.
 */
export function buildValidatedReplayAnalysisReport<
  TSummary extends ValidatedReplayAnalysisSummaryInput,
  TTx extends ValidatedReplayAnalysisTransactionLike,
>(input: {
  readonly summary: TSummary;
  readonly transactions: readonly TTx[];
  readonly generatedAt?: string;
}): Omit<TSummary, "schema"> & {
  readonly schema: typeof HISTORICAL_REPLAY_ANALYSIS_REPORT_SCHEMA;
  readonly summarySchema: string;
  readonly generatedAt: string;
  readonly transactions: readonly TTx[];
} {
  const { schema: summarySchema, ...summaryRest } = input.summary;
  assert(
    typeof summarySchema === "string" && summarySchema.length > 0,
    "replay analysis summary requires a non-empty summary.schema",
  );
  assert(
    input.summary.dualColumnVerdictCounts &&
      typeof input.summary.dualColumnVerdictCounts === "object",
    "replay analysis summary missing dualColumnVerdictCounts",
  );
  assert(
    input.summary.orderflowVisibilityCounts &&
      typeof input.summary.orderflowVisibilityCounts === "object",
    "replay analysis summary missing orderflowVisibilityCounts",
  );
  for (let i = 0; i < input.transactions.length; i++) {
    const tx = input.transactions[i]!;
    assert(
      Object.hasOwn(tx, "orderflowVisibility") &&
        Object.hasOwn(tx, "dualColumnVerdict") &&
        Object.hasOwn(tx, "liveObservedReplay"),
      `replay analysis report transaction[${i}] missing required orderflow/dual-column fields`,
    );
  }
  return Object.freeze({
    ...summaryRest,
    schema: HISTORICAL_REPLAY_ANALYSIS_REPORT_SCHEMA,
    summarySchema,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    transactions: Object.freeze([...input.transactions]),
  }) as Omit<TSummary, "schema"> & {
    readonly schema: typeof HISTORICAL_REPLAY_ANALYSIS_REPORT_SCHEMA;
    readonly summarySchema: string;
    readonly generatedAt: string;
    readonly transactions: readonly TTx[];
  };
}

// ---------------------------------------------------------------------------
// Offline Submission & Frame Retention Accounting (Track A — C2)
// ---------------------------------------------------------------------------

export interface PerBuilderAccountingCounts {
  readonly sent: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly cancelled: number;
  readonly uniqueSubmissions: number;
}

export interface RunSubmissionAndFrameAccountingInput {
  readonly runDir?: string;
  readonly shadowJsonl?: string;
  readonly shadowLogPath?: string;
  readonly framesJsonl?: string;
  readonly framesLogPath?: string;
  readonly builderEvidenceJsonl?: string;
  readonly builderEvidenceLogPath?: string;
}

export interface RunSubmissionAndFrameAccountingSummary {
  readonly uniqueSubmissions: number;
  readonly dynamicReusedWaves: number;
  readonly perBuilderCounts: Readonly<Record<string, PerBuilderAccountingCounts>>;
  readonly cancelledSubmissions: number;
  readonly submittedStateStreamWaves: number;
  readonly matchedSubmittedFrames: number;
  readonly submittedFrameCoveragePct: number;
  readonly unmatchedSubmissionIds: readonly string[];
}

function readRegularUtf8IfExists(filePath: string): string {
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) return "";
  const st = lstatSync(resolved);
  if (!st.isFile()) return "";
  return readFileSync(resolved, "utf8");
}

function resolveRawOrPathJsonl(
  rawOrPath: string | undefined,
  explicitPath: string | undefined,
  fallbackPaths: readonly string[],
): string {
  if (explicitPath !== undefined && explicitPath.trim()) {
    return readRegularUtf8IfExists(explicitPath.trim());
  }
  if (rawOrPath !== undefined) {
    const trimmed = rawOrPath.trim();
    if (
      trimmed.length > 0 &&
      !trimmed.startsWith("{") &&
      !rawOrPath.includes("\n") &&
      existsSync(trimmed)
    ) {
      return readRegularUtf8IfExists(trimmed);
    }
    return rawOrPath;
  }
  for (const cand of fallbackPaths) {
    if (existsSync(cand)) {
      return readRegularUtf8IfExists(cand);
    }
  }
  return "";
}

function isLocalPreWireDropError(err: string | undefined, sendStartedAtMs: number | undefined): boolean {
  if (sendStartedAtMs !== undefined) return false;
  return (
    err === "superseded_by_newer_revision" ||
    err === "cancelled_before_dequeue" ||
    err === "executor_closed"
  );
}

/**
 * Computes offline submission ID tracing, dynamic-0x17 reuse deduplication, per-builder delivery &
 * cancellation counts, and submitted State-Stream frame retention coverage from raw JSONL texts or
 * run directory / file paths.
 */
export function summarizeRunSubmissionAndFrameAccounting(
  input: RunSubmissionAndFrameAccountingInput,
): RunSubmissionAndFrameAccountingSummary {
  const baseDir = input.runDir ? resolve(input.runDir) : null;
  const shadowText = resolveRawOrPathJsonl(
    input.shadowJsonl,
    input.shadowLogPath,
    baseDir ? [join(baseDir, "state-stream-shadow.jsonl")] : [],
  );
  const framesText = resolveRawOrPathJsonl(
    input.framesJsonl,
    input.framesLogPath,
    baseDir ? [join(baseDir, "state-stream-frames.jsonl")] : [],
  );
  const evidenceText = resolveRawOrPathJsonl(
    input.builderEvidenceJsonl,
    input.builderEvidenceLogPath,
    baseDir ? [join(baseDir, "events.jsonl"), join(baseDir, "builder-evidence.jsonl")] : [],
  );

  const parsedShadow = parseStateStreamShadowJsonl(shadowText);
  const parsedFrames = parseRecordedLiveStateStreamFramesJsonl(framesText);

  const uniqueSubmissionKeys = new Set<string>();
  const builderAttempts = new Map<
    string,
    Map<string, { accepted: boolean; submissionId: string | null }>
  >();
  const builderCancelRequests = new Map<string, Set<string>>();
  const cancelledSubmissionKeys = new Set<string>();

  const ensureBuilderAttempts = (builder: string) => {
    const key = builder.toLowerCase();
    let map = builderAttempts.get(key);
    if (!map) {
      map = new Map();
      builderAttempts.set(key, map);
    }
    return map;
  };
  const ensureBuilderCancels = (builder: string) => {
    const key = builder.toLowerCase();
    let set = builderCancelRequests.get(key);
    if (!set) {
      set = new Set();
      builderCancelRequests.set(key, set);
    }
    return set;
  };

  let dynamicReusedWaves = 0;
  const submittedWaves: StateStreamShadowClue[] = [];

  for (let idx = 0; idx < parsedShadow.clues.length; idx++) {
    const clue = parsedShadow.clues[idx]!;
    const isReused = clue.disposition === "reused_dynamic_in_flight";
    if (isReused) {
      dynamicReusedWaves++;
    }
    if (clue.submissionId) {
      uniqueSubmissionKeys.add(clue.submissionId);
    } else if (
      !isReused &&
      (clue.accepted === true ||
        clue.disposition === "submitted_ack" ||
        clue.disposition === "dry_run_logged")
    ) {
      uniqueSubmissionKeys.add(
        `legacy:${clue.targetBlock}:${clue.streamName ?? ""}:${clue.revision ?? idx}:${clue.signalId}`,
      );
    }

    const isSubmittedStateStreamWave =
      clue.accepted === true ||
      clue.disposition === "submitted_ack" ||
      clue.disposition === "dry_run_logged" ||
      isReused;
    if (isSubmittedStateStreamWave) {
      submittedWaves.push(clue);
    }

    for (const br of clue.builderResults) {
      if (!br.accepted && isLocalPreWireDropError(br.error, br.sendStartedAtMs)) {
        continue;
      }
      const attemptKey = clue.submissionId ?? `shadow:${idx}`;
      const byAttempt = ensureBuilderAttempts(br.builder);
      const prev = byAttempt.get(attemptKey);
      byAttempt.set(attemptKey, {
        accepted: Boolean(prev?.accepted || br.accepted),
        submissionId: clue.submissionId,
      });
    }
  }

  if (evidenceText.trim()) {
    interface TrackedBuilderRequest {
      readonly requestId: string;
      readonly builder: string;
      readonly method: string;
      readonly submissionId: string | null;
      readonly txHash: string | null;
      failed: boolean;
      httpOk: boolean;
      rpcError: boolean;
    }
    const requestsById = new Map<string, TrackedBuilderRequest>();
    let syntheticReqIdx = 0;

    for (const rawLine of evidenceText.split(/\r?\n/)) {
      const t = rawLine.trim();
      if (!t) continue;
      let obj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(t);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        obj = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const evType = typeof obj.type === "string" ? obj.type : "";
      const subId =
        typeof obj.submission_id === "string" && obj.submission_id.trim()
          ? obj.submission_id.trim()
          : typeof obj.submissionId === "string" && obj.submissionId.trim()
            ? obj.submissionId.trim()
            : null;
      if (evType === "submission_transaction" && subId) {
        uniqueSubmissionKeys.add(subId);
        continue;
      }
      if (evType !== "builder_request") continue;
      const builder = typeof obj.builder === "string" && obj.builder.trim() ? obj.builder.trim() : "";
      const method = typeof obj.method === "string" ? obj.method : "";
      if (!builder || !method) continue;
      const reqId =
        typeof obj.request_id === "string" && obj.request_id.trim()
          ? obj.request_id.trim()
          : `ev:${syntheticReqIdx++}`;
      const txHash =
        typeof obj.tx_hash === "string" && obj.tx_hash.trim() ? obj.tx_hash.trim() : null;
      let tracked = requestsById.get(reqId);
      if (!tracked) {
        tracked = {
          requestId: reqId,
          builder,
          method,
          submissionId: subId,
          txHash,
          failed: false,
          httpOk: true,
          rpcError: false,
        };
        requestsById.set(reqId, tracked);
      }
      const phase = typeof obj.phase === "string" ? obj.phase : "";
      if (phase === "failed") {
        tracked.failed = true;
        tracked.httpOk = false;
      } else if (phase === "completed") {
        if (obj.http_ok === false) tracked.httpOk = false;
        if (typeof obj.response_body === "string" && obj.response_body.trim().startsWith("{")) {
          try {
            const bodyJson = JSON.parse(obj.response_body) as { error?: unknown };
            if (bodyJson.error != null) tracked.rpcError = true;
          } catch {
            // Keep http_ok verdict.
          }
        }
      }
    }

    for (const req of requestsById.values()) {
      if (req.method === "eth_sendBundle" || req.method === "mev_sendBundle") {
        if (req.submissionId) uniqueSubmissionKeys.add(req.submissionId);
        const attemptKey = req.submissionId ?? `req:${req.requestId}`;
        const byAttempt = ensureBuilderAttempts(req.builder);
        if (!byAttempt.has(attemptKey)) {
          const accepted = !req.failed && req.httpOk && !req.rpcError;
          byAttempt.set(attemptKey, {
            accepted,
            submissionId: req.submissionId,
          });
        }
      } else if (req.method === "eth_cancelBundle") {
        if (!req.failed && req.httpOk && !req.rpcError) {
          ensureBuilderCancels(req.builder).add(req.requestId);
          cancelledSubmissionKeys.add(req.submissionId ?? req.txHash ?? req.requestId);
        }
      }
    }
  }

  let matchedSubmittedFrames = 0;
  const unmatchedIdsSet = new Set<string>();

  for (const clue of submittedWaves) {
    const blockBundles = parsedFrames.bundlesByBlock.get(clue.targetBlock) ?? [];
    const candidateBundles = clue.streamName
      ? blockBundles.filter((b) => b.streamName === clue.streamName)
      : blockBundles;
    let matched = false;
    for (const bundle of candidateBundles) {
      for (const frame of bundle.frames) {
        if (clue.snapshotSeq !== null && frame.seq !== clue.snapshotSeq) continue;
        const hasFrameIds = Array.isArray(frame.submissionIds) && frame.submissionIds.length > 0;
        const idMatched =
          clue.submissionId !== null &&
          hasFrameIds &&
          frame.submissionIds!.includes(clue.submissionId);
        const seqSubmittedMatched =
          clue.snapshotSeq !== null &&
          frame.submitted === true &&
          (clue.submissionId === null || !hasFrameIds);
        if (idMatched || seqSubmittedMatched) {
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
    if (matched) {
      matchedSubmittedFrames++;
    } else if (clue.submissionId) {
      unmatchedIdsSet.add(clue.submissionId);
    }
  }

  const submittedStateStreamWaves = submittedWaves.length;
  const submittedFrameCoveragePct =
    submittedStateStreamWaves === 0
      ? 100
      : Math.round((matchedSubmittedFrames / submittedStateStreamWaves) * 10_000) / 100;

  const allBuilders = new Set<string>([
    ...builderAttempts.keys(),
    ...builderCancelRequests.keys(),
  ]);
  const perBuilderEntries: [string, PerBuilderAccountingCounts][] = [...allBuilders]
    .sort()
    .map((builder) => {
      const attempts = builderAttempts.get(builder);
      const cancels = builderCancelRequests.get(builder);
      let sent = 0;
      let accepted = 0;
      let rejected = 0;
      const subIds = new Set<string>();
      if (attempts) {
        for (const [key, item] of attempts.entries()) {
          sent++;
          if (item.accepted) accepted++;
          else rejected++;
          subIds.add(item.submissionId ?? key);
        }
      }
      return [
        builder,
        Object.freeze({
          sent,
          accepted,
          rejected,
          cancelled: cancels?.size ?? 0,
          uniqueSubmissions: subIds.size,
        }),
      ];
    });

  return Object.freeze({
    uniqueSubmissions: uniqueSubmissionKeys.size,
    dynamicReusedWaves,
    perBuilderCounts: Object.freeze(Object.fromEntries(perBuilderEntries)),
    cancelledSubmissions: cancelledSubmissionKeys.size,
    submittedStateStreamWaves,
    matchedSubmittedFrames,
    submittedFrameCoveragePct,
    unmatchedSubmissionIds: Object.freeze([...unmatchedIdsSet]),
  });
}
