/**
 * Frozen Phase 1.5 v1.5 TypeScript mirror of `listener/rust-enumerator/src/state_stream_contracts.rs`
 * plus the `P0-03` `BackrunRouteCompiler` template export contract.
 *
 * Single source of truth for Phase 2 parallel workers (`wc-3a-ts-stream`, `wc-3b-ts-runtime`,
 * `wc-4-gates-e2e`). Phase 2 workers MUST compile directly against these frozen signatures without
 * downgrading required fields to optional.
 */

export const REBASED_WALL_1X_MAX_GAP_MS = 12_000 as const;
export const SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP = 2_048 as const;
export const STATE_STREAM_REPLACEMENT_UUID_PREFIX = "state-stream" as const;

export function formatLogicalReplacementUuid(
  streamName: string,
  targetBlock: number,
  cancelGen = 0,
): string {
  return cancelGen === 0
    ? `${STATE_STREAM_REPLACEMENT_UUID_PREFIX}:${streamName}:${targetBlock}`
    : `${STATE_STREAM_REPLACEMENT_UUID_PREFIX}:${streamName}:${targetBlock}#c${cancelGen}`;
}

// ============================================================================
// 1. `FeeRecipientSpec` & `ProbeProtocol` Wire Unions
// ============================================================================

export type FeeRecipientSpecWire =
  | { readonly kind: "default_coinbase" }
  | { readonly kind: "disabled" }
  | { readonly kind: "address"; readonly address: string };

export type ProbeProtocolWire =
  | "startup_prefix_batch_probe"
  | "node_program_quote"
  | "standalone_startup_prefix";

// ============================================================================
// 2. Strict `FlightRecorder` Ownership Boundary (`ARCH-06`, `P0-D4`)
// ============================================================================

export type FlightRecorderWriteOwner = "ws_stream_out_of_frame" | "hot_pipeline_in_frame";

export type WsStreamFlightEventKind =
  | "stream_connected"
  | "stream_disconnected"
  | "frame_coalesced_drop"
  | "frame_preempted"
  | "frame_no_parent_head"
  | "state_stream_priced_addresses";

export type HotPipelineFlightStageKind =
  | "s0_frame_start"
  | "s1_overlay_apply"
  | "s2_r2_probe_batch"
  | "s3_enumerate_closure"
  | "s4_seat_selection"
  | "s5_r3a_sizing"
  | "s6_pack_and_settle"
  | "s7_terminal_lifecycle";

// ============================================================================
// 3. Strictly 1-Way `StateStreamEventSink` Payloads (`ARCH-03`, `ARCH-04`, `P0-02`)
// ============================================================================

export interface WarmProfitableCandidatePayload {
  readonly cycleIndex: number;
  readonly edgeIds: readonly string[];
  readonly conflictResources: readonly string[];
  readonly profitToken: string;
  readonly amountInWeth: string;
  readonly amountInRaw: string;
  readonly grossProfitWeth: string;
  readonly grossProfitRaw?: string;
  readonly estNetWei: string;
  readonly gasUsed: string;
  readonly preRefundInnerGasUsed?: string;
  readonly standaloneTxGasMeasured: boolean;
  readonly preProfitTokenBalance: string;
  readonly executeCalldataHex: string;
  readonly pinnedVenueVersions: ReadonlyArray<readonly [string, number]>;
  readonly sharedStateVersions: ReadonlyArray<readonly [string, number]>;
}

export interface RfqOrColdRouteHandoff {
  readonly cycleIndex: number;
  readonly edgeIds: readonly string[];
  readonly spreadBps: number;
  readonly reason: string;
  readonly isDynamicRfq: boolean;
  readonly pinnedVenueVersions: ReadonlyArray<readonly [string, number]>;
  readonly sharedStateVersions: ReadonlyArray<readonly [string, number]>;
}

export interface FrameR2QuoteEntry {
  readonly edgeId: string;
  readonly amountIn: string;
  readonly amountOut: string;
}

export interface FrameStageTimingsMs {
  readonly round2: number;
  readonly enumerate: number;
  readonly round3a: number;
  readonly total: number;
}

export interface ProfitOrRfqHandoffEvent {
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly snapshotSeq: number;
  readonly targetBlock: number;
  readonly targetSlot?: number | null;
  readonly parentBlock: number;
  readonly headHash: string;
  readonly graphGeneration: number;
  readonly logicalReplacementUuid: string;
  readonly feeRecipient: FeeRecipientSpecWire;
  readonly hasTrustedMetadata: boolean;
  readonly frameDeadlineMs: number;
  readonly quoteExpiryMs: number;
  readonly receivedAtMs: number;
  readonly evalStartedAtMs: number;
  readonly callbackEmittedAtMs: number;
  readonly evalMs: number;
  readonly isHotFrame: boolean;
  readonly timingsMs: FrameStageTimingsMs;
  readonly ownerEthBalanceWei: string;
  readonly nextBaseFeeWei: string;
  readonly stateDiffDigest: string;
  readonly activeVenueCount: number;
  readonly slotCount: number;
  readonly probedEdgesCount: number;
  readonly overlayCandidatesCount: number;
  readonly warmProfitableCandidates: readonly WarmProfitableCandidatePayload[];
  readonly rfqOrColdRoutes: readonly RfqOrColdRouteHandoff[];
  readonly frameR2Quotes: readonly FrameR2QuoteEntry[];
  readonly mergedStateDiff: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly recordingFacts: Readonly<Record<string, unknown>>;
}

export interface ColdCompileEvent {
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly snapshotSeq: number;
  readonly targetBlock: number;
  readonly headHash: string;
  readonly graphGeneration: number;
  readonly callbackEmittedAtMs: number;
  readonly routes: readonly RfqOrColdRouteHandoff[];
  readonly missingProbeEdgeIds?: readonly string[];
  /** Static edges lacking pre-registered single-leg self-heal probes (`P0-03C`). */
  readonly missingStaticSelfHealEdgeIds?: readonly string[];
}

export interface RevokeBundleEvent {
  readonly streamName: string;
  readonly targetBlock: number;
  readonly connectionEpoch: number;
  readonly snapshotSeq: number;
  readonly logicalReplacementUuid: string;
  readonly cancelGen: number;
  readonly reason: string;
  readonly revokedVenueKeys: readonly string[];
  readonly callbackEmittedAtMs: number;
}

export interface StateStreamEventSinkCallbacks {
  readonly onProfitOrRfqHandoff?: (event: ProfitOrRfqHandoffEvent) => void;
  readonly onCompileColdRoutes?: (event: ColdCompileEvent) => void;
  readonly onRevoke?: (event: RevokeBundleEvent) => void;
}

// ============================================================================
// 4. Required Non-Optional `StateStreamRuntimeConfig` (`P0-A4`, `P0-B2`, `P0-B3`)
// ============================================================================

export interface StateStreamEndpointConfig {
  readonly streamName: string;
  readonly wsUrl: string;
  readonly wsHeaders: Readonly<Record<string, string>>;
  readonly feeRecipientSpec: FeeRecipientSpecWire;
  readonly venueTtlMs: number;
  readonly strictWireProtocol: boolean;
}

export interface JournalRunIdentityWire {
  readonly releaseCommit: string;
  readonly l0PricingKernelId: string;
  readonly l1FamilyFingerprint: string;
  readonly runtimeInputEdgeSha256: string;
  readonly botvmAddress: string;
  readonly botvmCodeHash: string;
}

export interface StateStreamRuntimeConfigV15 {
  readonly runId: string;
  readonly chainId: number;
  readonly enableNetwork: boolean;
  readonly streams: readonly StateStreamEndpointConfig[];
  readonly multiCyclePackingEnabled: boolean;
  readonly coarseGridWeth: readonly string[];
  readonly requireTrustedMetadataForWave: boolean;
  readonly slotCutoffGraceMs: number;
  readonly evalTimeoutMs: number;
  readonly minNetProfitWei: string;
  readonly authorizedRunDir: string;
  readonly maxProbeEdges: number;
  readonly fineTopK: number;
  readonly watchdogTimeoutMs: number;
  readonly emitLiveCandidateLogs: boolean;
  readonly reconnectBaseMs: number;
  readonly reconnectMaxMs: number;
  readonly handshakeTimeoutMs: number;
  readonly ttlSweepIntervalMs: number;
  readonly protectedAddresses: readonly string[];
  readonly journalBasePath?: string;
  readonly flightRecorderDir?: string;
  readonly journalIdentity?: JournalRunIdentityWire;
}

// ============================================================================
// 5. Unified Cut-Block Lifecycle (`ARCH-05`, `P0-01`)
// ============================================================================

export type ObservedAddressRole = "priced" | "stateDiff" | "withdrawn";

export interface ObservedAddressRecord {
  readonly targetBlock: number;
  readonly stream: string;
  readonly role: ObservedAddressRole;
  readonly address: string;
  readonly firstSeenAtMs: number;
}

export interface InvalidateExecutionContextRequest {
  readonly newHeadNumber: number;
  readonly newHeadHash: string;
  readonly newHeadTimestampSec: number;
  readonly nowMs: number;
  /** Monotonic execution epoch incremented on every observed head/reorg (`P0-01`). */
  readonly executionEpoch?: number;
}

export interface InvalidateExecutionContextResult {
  readonly invalidatedHeadNumber: number;
  readonly invalidatedHeadHash: string;
  readonly observedAddresses: readonly ObservedAddressRecord[];
}

export interface ForceRefreshSnapshot {
  readonly edgeIds: readonly string[];
  readonly cap: number;
}

export interface PropAmmR2ProbeSpec {
  readonly edgeId: string;
  readonly protocol: ProbeProtocolWire;
  readonly from: string;
  readonly to: string;
  readonly dataHex: string;
  readonly gasLimit: number;
  readonly amountInRaw: string;
  readonly poolAddress: string;
  readonly instanceKey: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly recorderAddress?: string;
  readonly diagnosticKeyHex?: string;
  readonly diagnosticFlowHashes?: readonly string[];
  readonly isStandby?: boolean;
  readonly slotIndex?: number;
  readonly conflictResources?: readonly string[];
}

export interface R2ProbeRegistrationAudit {
  readonly targetEdges: number;
  readonly succeededEdges: number;
  readonly failedEdges: number;
  readonly failedReasons: ReadonlyArray<readonly [string, string]>;
}

export interface PriorBlockSelfHealSummary {
  readonly priorBlockNumber: number;
  readonly silentDriftEdgesChecked: number;
  readonly silentDriftEdgesFlagged: number;
  readonly bulkProbesScheduled: number;
  readonly bulkProbesConfirmedRevert: number;
  readonly bulkProbesInconclusive: number;
  readonly activeForceRefreshCount: number;
  readonly evictedOldestCount: number;
}

export interface RefreshedBaseQuoteEntry {
  readonly edgeId: string;
  readonly poolAddress: string;
  readonly amountInRaw: string;
  readonly amountOutRaw: string;
  readonly stateResourceKeys: readonly string[];
}

export interface HotInternalAccountOverrideWire {
  readonly address: string;
  readonly balance?: string;
  readonly nonce?: number;
  readonly codeHex?: string;
  readonly codeBundleId?: string;
  readonly stateClear?: boolean;
  readonly stateDiff?: ReadonlyArray<readonly [string, string]>;
  /** Marks this override as strictly R2/probe-only so it is NEVER injected into R3a (`P0-05`). */
  readonly isR2ProbeOnly?: boolean;
}

export interface CommitBlockStateRequest {
  readonly chainId: number;
  readonly headNumber: number;
  readonly headHash: string;
  readonly parentHash: string;
  readonly headTimestampSec: number;
  readonly baseFeePerGasWei: string;
  readonly nextBaseFeeWei: string;
  readonly gasLimit: number;
  readonly gasUsed: number;
  readonly targetBlock: number;
  readonly graphGeneration: number;
  /** Monotonic execution epoch captured when block `H` pricing started (`P0-01`). */
  readonly executionEpoch?: number;
  /** True when refreshing compiler authority on the SAME committed head hash (`P0-03B`). */
  readonly isAuthorityRefresh?: boolean;
  readonly wethAddress: string;
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly executionAdapterTag: string;
  readonly propAmmR2Probes: readonly PropAmmR2ProbeSpec[];
  readonly propAmmPricedEdgesByAddress: Readonly<Record<string, readonly string[]>>;
  readonly propAmmStateDiffEdgesByAddress: Readonly<Record<string, readonly string[]>>;
  readonly activeLegVersions: Readonly<Record<string, string>>;
  readonly tokenToWethRatios: Readonly<Record<string, readonly [string, string]>>;
  readonly refreshedQuotes: readonly RefreshedBaseQuoteEntry[];
  readonly blockTouchedStateKeys: readonly string[];
  readonly r2DefaultRecorderCodeBundleId?: string;
  readonly r2HarnessAddresses?: readonly string[];
  readonly baseProbeRequiredCodeBundleIds?: readonly string[];
  /** Dedicated R2-only probe overrides (BatchProbe owner code, diagnostic slots) never leaked into R3a (`P0-05`). */
  readonly r2OnlyProbeOverrides?: readonly HotInternalAccountOverrideWire[];
  readonly preCommitFailedProbes?: ReadonlyArray<readonly [string, string]>;
}

export interface CommitBlockStateResult {
  readonly activeHeadNumber: number;
  readonly activeHeadHash: string;
  readonly graphGeneration: number;
  readonly priorBlockSelfHealSummary: PriorBlockSelfHealSummary;
  readonly probeAudit: R2ProbeRegistrationAudit;
}

export interface SwapJointSessionRequest {
  readonly headNumber: number;
  readonly headHash: string;
  readonly graphGeneration: number;
  readonly reason: string;
}

// ============================================================================
// 5b. Active Submission State (`P0-10`)
// ============================================================================

export interface RecordSubmittedSnapshotRequest {
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly seq: number;
  readonly targetBlock: number;
  readonly parentBlock: number;
  readonly parentBlockHash: string;
  readonly logicalReplacementUuid: string;
  readonly cancelGen: number;
  /** Monotonic builder replacement revision (`P0-10`). */
  readonly revision?: number;
  readonly quoteExpiryMs: number;
  readonly pinnedVenueKeys: readonly string[];
  readonly pinnedVenueVersions?: ReadonlyArray<readonly [string, number]>;
  readonly sharedStateVersions?: ReadonlyArray<readonly [string, number]>;
  readonly edgeIds: readonly string[];
  readonly submissionId?: string;
  readonly wave?: number;
}

export interface RestoreActiveSubmittedRequest {
  readonly streamName: string;
  readonly targetBlock: number;
  readonly active: RecordSubmittedSnapshotRequest | null;
}

// ============================================================================
// 6. Authoritative Quote Dependency Freshness Gate (`ARCH-04`, `P0-02`)
// ============================================================================

export interface QuoteDependencyCheckRequest {
  readonly streamName: string;
  readonly targetBlock: number;
  readonly headHash: string;
  readonly graphGeneration: number;
  readonly connectionEpoch: number;
  readonly pinnedVenueVersions: ReadonlyArray<readonly [string, number]>;
  readonly sharedStateVersions: ReadonlyArray<readonly [string, number]>;
  readonly quoteExpiryMs: number;
  readonly frameDeadlineMs: number;
  readonly nowMs?: number;
}

export interface QuoteDependencyCheckResult {
  readonly valid: boolean;
  readonly reason?: string | null;
  readonly staleVenues: readonly string[];
  readonly staleSharedAddresses: readonly string[];
}

// ============================================================================
// 7. Frozen `P0-03` `BackrunRouteCompiler` Template Export Contract
//    (Exact match to `archive/wave-bc-ref:20559cc1` L932/L972/L984/L1958)
// ============================================================================

export interface CompileCycleTemplateOnlyInput {
  readonly edgeIds: readonly string[];
  readonly amounts?: ReadonlyArray<{ readonly amountInWeth: bigint; readonly amountIn: bigint }>;
  readonly probeAmountIn?: bigint;
  readonly probeAmountInWeth?: bigint;
  readonly sourceBlock: number;
  readonly sourceBlockHash: string;
  readonly alreadyRotated?: boolean;
  readonly knownMaxFlashAmount?: bigint;
  readonly knownMaxFlashAmountWeth?: bigint;
  readonly quoteOverrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>;
}

export interface CompiledCycleTemplateOnly {
  readonly templateBytes: Uint8Array;
  readonly profitToken: string;
  readonly flashToken: string;
  readonly tailConversionEdgeId?: string;
  readonly rotatedEdgeIds: readonly string[];
  readonly amountOffsets16: readonly number[];
  readonly amountOffsets: readonly number[];
  readonly minReturnOffsets: readonly number[];
  readonly maxAmountIn: bigint;
  readonly maxFlashAmount: bigint;
  readonly maxFlashAmountWeth?: bigint;
  readonly profitToWethNum?: bigint;
  readonly profitToWethDen?: bigint;
  readonly fundingSource: string;
  readonly fundingId?: string;
  readonly actionAdapterId: string;
  readonly executionAdapter: string;
  readonly legVersions: readonly string[];
  readonly blockIdentity: string;
  readonly leavesStandingPosition: boolean;
  readonly dynamicSignedOrUnsupported: boolean;
  readonly fallbackReason?: string;
}

export interface BackrunRouteCompilerTemplateExports {
  prewarmActiveLegs(
    edgeIds: Iterable<string>,
    opts?: { readonly signal?: AbortSignal; readonly maxEdges?: number; readonly fastOnly?: boolean },
  ): Promise<number>;
  getExecutionAdapterTag(): string;
  getActiveLegVersions(): Readonly<Record<string, string>>;
  resolveTokenToWethRatio(token: string): { readonly num: bigint; readonly den: bigint } | null;
  compileCycleTemplateOnly(input: CompileCycleTemplateOnlyInput): CompiledCycleTemplateOnly | null;
}
