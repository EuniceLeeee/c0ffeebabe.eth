import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ethers } from "ethers";
import { captureBoundedLiveSession, type BoundedLiveSession } from "../../shared/bounded-live-session.js";
import { queryTitanBundleStats, type BuilderEvidenceSink } from "../../shared/builder-observations.js";
import { resolveProfitMode, type ProfitMode } from "../../shared/profit-mode.js";
import {
  cancelBundleAtBuilder,
  DEFAULT_BUILDER_ENDPOINTS,
  DEFAULT_STATE_STREAM_BUILDER_NAMES,
  DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES,
  getDefaultBuilderEndpoints,
  parseBuilderRegion,
  resolveStateStreamBuilderNames,
  sendBundleToBuilder,
  TITAN_EU_BUILDER_ENDPOINT,
  type BuilderBundlePayload,
  type BuilderEndpoint,
} from "../../submitter.js";
import type { SubmitResult } from "../../types.js";
import {
  scrubBackrunSecrets,
  type BackrunBundleExecutor,
  type BackrunBundleSubmissionRequest,
  type BackrunBundleSubmissionResult,
  type BackrunRedactionSecrets,
} from "../backrun/types.js";
import { backrunTargets, signBackrunTarget, type BackrunTarget } from "./backrun-targets.js";
import { normalizeBackrunTargetBlockSpan, type BackrunTargetBlockSpan } from "./execution-core.js";
import { canonicalCycleRouteKey, type BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import {
  DEFAULT_CREDIT_LIVE_MARKER_PATH,
  evaluateStandingGuard,
  type StandingGuardEdge,
} from "../standing-guard.js";

export const DEFAULT_PROPAMM_BUILDER_HTTP_TIMEOUT_MS = 350;

export interface BuilderBundleTransport {
  sendToBuilder(
    builder: BuilderEndpoint,
    bundle: BuilderBundlePayload,
    wallet: ethers.Wallet,
    liveSession: BoundedLiveSession | null,
    observation: {
      evidence?: BuilderEvidenceSink;
      txHash: string;
      submissionId: string;
      targetBlock: number;
      beforeSend?: () => void;
      onDispatch?: () => void;
    },
  ): Promise<SubmitResult>;
  cancelAtBuilder?(
    builder: BuilderEndpoint,
    replacementUuid: string,
    wallet: ethers.Wallet,
    observation: {
      evidence?: BuilderEvidenceSink;
      txHash: string;
      submissionId?: string;
      cancelReason?: string;
      targetBlock?: number;
    },
  ): Promise<boolean>;
}

export type BuilderBundleMode = "victim-backrun" | "state-stream-atomic" | "public-atomic";

export type BuilderReplacementDomain = "public-a" | "public-b-pamm" | "state-stream" | (string & {});

/**
 * Deterministically maps an internal logical replacement key + isolated replacement domain
 * (`public-a`, `public-b-pamm`, `state-stream`) to a 36-char RFC-4122 UUIDv5-shaped wire UUID.
 * Guarantees disjoint wire namespaces across A, B, and state-stream while using the identical
 * wire UUID for both `eth_sendBundle` and `eth_cancelBundle` on the same logical replacement slot.
 */
export function encodeBuilderWireReplacementUuid(
  logicalKey: string,
  domain: BuilderReplacementDomain = "default",
): string {
  const digest = createHash("sha256")
    .update(`mev-builder-replacement-v1|${domain}|${logicalKey}`)
    .digest();
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface BuilderDequeueOptions {
  /** Re-evaluated before signing, after signing, on lane dequeue, and immediately before HTTP wire send. */
  readonly dequeueGuard?: () => string | null;
  readonly streamName?: string;
  readonly connectionEpoch?: number;
  readonly snapshotSeq?: number;
  readonly earliestExpiresAtMs?: number;
  /** Authoritative `venueKey -> inputDigest` subset for the PropAMM venues pinned by this wave's measured route. */
  readonly pinnedVenueDigests?: Readonly<Record<string, string>>;
  /** Full `venueKey -> inputDigest` map of the snapshot that produced this wave. */
  readonly currentVenueDigests?: Readonly<Record<string, string>>;
}

export type StateStreamWaveTerminalDisposition =
  | "submitted_ack"
  | "dry_run_logged"
  | "reused_dynamic_in_flight"
  | "rejected_unconfirmed"
  | "superseded_in_queue"
  | "dropped_standing_guard"
  | "dropped_bid_step"
  | "dropped_economic_gate"
  | "dropped_wallet_reserve"
  | "dropped_quote_expired"
  | "dropped_slot_deadline"
  | "dropped_quote_withdrawn"
  | "dropped_stale_head"
  | "dropped_permit_inactive"
  | "dropped_pre_wire_guard";

export interface StateStreamWaveDispositionEvent {
  readonly streamName?: string;
  readonly connectionEpoch?: number;
  readonly snapshotSeq?: number;
  readonly targetBlock: number;
  readonly signalId: string;
  readonly submissionId?: string;
  readonly replacementUuid: string;
  readonly wave: 1 | 2;
  readonly revision?: number;
  readonly disposition: StateStreamWaveTerminalDisposition;
  readonly reason?: string;
  readonly acceptedBuilders?: number;
  readonly totalBuilders?: number;
  /** True when at least one builder lane timed out after dispatch so remote state is unknown (`P0-10`). */
  readonly remoteOrderUnknown?: boolean;
}

export interface StateStreamBundleSubmissionRequest {
  readonly signalId: string;
  readonly submissionId?: string;
  readonly signedArbRawTx: string;
  readonly targetBlock: number;
  readonly replacementUuid: string;
  readonly parentBlockHash?: string;
  readonly originHeadNumber?: number;
  readonly expectedGrossProfitWeth: bigint;
  readonly expectedBaseGasCostWei: bigint;
  readonly coinbaseBidWei: bigint;
  readonly expectedNetProfitWei: bigint;
  readonly gasUsed: bigint;
  readonly edgeIds: readonly string[];
  readonly amountInWeth: bigint;
  readonly profitToken?: string;
  readonly expectedGrossProfitRaw?: bigint;
  readonly bribeMode?: "coinbase-transfer" | "gas-priority-fee";
  readonly tokenEdges?: readonly StandingGuardEdge[];
  readonly leavesStandingPosition?: boolean;
  readonly liveSession?: BoundedLiveSession;
  readonly dequeueGuard?: () => string | null;
  readonly streamName?: string;
  readonly connectionEpoch?: number;
  readonly snapshotSeq?: number;
  readonly earliestExpiresAtMs?: number;
  readonly pinnedVenueDigests?: Readonly<Record<string, string>>;
  readonly currentVenueDigests?: Readonly<Record<string, string>>;
  readonly wave: 1 | 2;
  readonly evalMs: number;
  readonly loweredMode?: string;
  readonly loweredSavedGas?: bigint;
  readonly sweepMode?: string;
  readonly innerExecuteCalldataHex?: string;
  readonly gasLimit?: bigint;
  readonly maxFeePerGas?: bigint;
  /** True when the block's prior active incumbent route was explicitly re-evaluated in R3a (or invalidated) in this frame. */
  readonly priorIncumbentReevaluated?: boolean;
}

export interface BuilderBundleSubmissionResult extends BackrunBundleSubmissionResult {
  readonly channel: "builder";
  readonly bundleMode?: BuilderBundleMode;
  readonly submissionId?: string;
  readonly queued?: boolean;
  readonly revision?: number;
  readonly wireReplacementUuid?: string;
  readonly remoteOrderUnknownEndpoints?: readonly string[];
  readonly supersededEndpoints?: readonly string[];
  readonly bundleOrder?: readonly [string] | readonly [string, string];
  readonly revertingTxHashes?: readonly string[];
  readonly builderResults?: readonly SubmitResult[];
}

export interface BuilderDryRunBundleRecord {
  readonly channel: "builder";
  readonly mode: "dry-run";
  readonly bundleMode?: BuilderBundleMode;
  readonly submissionId?: string;
  readonly victimTxHash: string;
  readonly targetBlock: number;
  readonly replacementUuid: string;
  readonly bundleOrder: readonly [string] | readonly [string, string];
  readonly revertingTxHashes: readonly string[];
  readonly builders: readonly string[];
  readonly bribeMode: "coinbase-transfer" | "gas-priority-fee";
  readonly grossProfitWeth: bigint;
  readonly baseGasCostWei: bigint;
  readonly coinbaseBidWei: bigint;
  readonly netProfitWei: bigint;
  readonly gasUsed: bigint;
  readonly edgeIds: readonly string[];
}

export interface BuilderBundleExecutorOptions {
  readonly bundleMode?: BuilderBundleMode;
  /** Isolated wire replacement UUID namespace (`state-stream`, `public-a`, `public-b-pamm`). */
  readonly replacementDomain?: BuilderReplacementDomain;
  readonly builders?: readonly BuilderEndpoint[];
  readonly builderNames?: string | readonly string[];
  readonly transport?: BuilderBundleTransport;
  readonly fetch?: typeof fetch;
  /** Per-request HTTP timeout (ms) for builder send/cancel calls. Defaults to 350ms on PropAMM domains (`state-stream`, `public-b-pamm`) and 5,000ms on `public-a`. */
  readonly httpTimeoutMs?: number;
  readonly evidence?: BuilderEvidenceSink;
  readonly dryRun?: boolean;
  readonly allowLiveSubmission?: boolean;
  readonly allowOurTxRevert?: boolean;
  readonly minNetProfitWei?: bigint;
  /** Minimum relative bid improvement (bps) for same-block state-stream replacement (default 500 = +5%). */
  readonly stateStreamMinBidStepBps?: number;
  /** Minimum absolute bid improvement (wei) for same-block state-stream replacement (default 5e12 wei). */
  readonly stateStreamMinBidStepWei?: bigint;
  /** Maximum cross-snapshot state-stream replacements per target block to bound builder churn (default 24). */
  readonly stateStreamMaxReplacementsPerBlock?: number;
  /** Maximum same-snapshot optimization upgrades after Wave 1 (default 2). */
  readonly stateStreamMaxSameSnapshotUpgrades?: number;
  readonly shadowLogPath?: string;
  readonly signerPrivateKey?: string;
  readonly executorAddress?: string;
  readonly chainId?: number;
  /** Number of consecutive target blocks to cover per wave: `1` (targetBlock only),
   *  `2` (targetBlock..targetBlock+1), or `3` (targetBlock..targetBlock+2 in parallel with
   *  the same nonce and compounded +12.5%/block baseFee headroom). Defaults to `1`. */
  readonly targetBlockSpan?: BackrunTargetBlockSpan;
  readonly creditLiveMarkerPath?: string;
  readonly resolveEdgeForStandingGuard?: (edgeId: string) => StandingGuardEdge | undefined;
  readonly resolveVictimRawTx?: (victimTxHash: string) => string | undefined;
  readonly provider?: Pick<ethers.JsonRpcProvider, "getBalance" | "getCode">;
  readonly getOwnerNonce?: (ownerAddress: string, pinnedHeadHash?: string) => Promise<number>;
  readonly getOwnerBalanceWei?: (ownerAddress: string, pinnedHeadHash?: string) => Promise<bigint> | bigint;
  readonly getCurrentHead?: () => { readonly number: number; readonly hash: string } | undefined;
  readonly boundedSession?: BoundedLiveSession | null;
  readonly profitMode?: ProfitMode;
  readonly redactionSecrets?: BackrunRedactionSecrets;
  readonly enableTitanBundleStatsObservation?: boolean;
  readonly titanBundleStatsDelayMs?: number;
  readonly onWaveDisposition?: (event: StateStreamWaveDispositionEvent) => void;
  readonly onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

interface ActiveBundleRecord {
  readonly replacementUuid: string;
  readonly wireReplacementUuid: string;
  readonly submissionId: string;
  readonly arbTxHash?: string;
  readonly revision: number;
  readonly targetBlock: number;
  readonly parentBlockHash?: string;
  readonly originHeadNumber?: number;
  readonly coinbaseBidWei: bigint;
  readonly wave: 1 | 2;
}

interface ActiveStateStreamRecord {
  readonly signalId: string;
  readonly submissionId: string;
  readonly arbTxHash?: string;
  readonly streamName?: string;
  readonly connectionEpoch?: number;
  readonly snapshotSeq?: number;
  readonly wave: 1 | 2;
  readonly revision: number;
  readonly targetBlock: number;
  readonly parentBlockHash?: string;
  readonly originHeadNumber?: number;
  readonly replacementUuid: string;
  readonly wireReplacementUuid: string;
  readonly sweepMode?: string;
  readonly innerExecuteCalldataHex?: string;
  readonly gasLimit?: bigint;
  readonly maxFeePerGas?: bigint;
  readonly expectedGrossProfitWeth: bigint;
  readonly expectedBaseGasCostWei: bigint;
  readonly coinbaseBidWei: bigint;
  readonly gasUsed: bigint;
  readonly earliestExpiresAtMs?: number;
  readonly edgeIds: readonly string[];
  readonly pinnedVenueDigests?: Readonly<Record<string, string>>;
  readonly sameSnapshotUpgrades: number;
  readonly blockReplacementCount: number;
  readonly invalidated: boolean;
  readonly invalidatedReason?: string;
  readonly deliveryState: "dry-run" | "in-flight" | "accepted" | "invalidated" | "failed";
}

interface EndpointDeliveryOutcome {
  readonly result: SubmitResult;
  readonly superseded: boolean;
  readonly timedOut: boolean;
}

interface QueuedEndpointTask {
  readonly laneKey: string;
  readonly builder: BuilderEndpoint;
  readonly logicalKey: string;
  readonly submissionId: string;
  readonly wireUuid: string;
  readonly revision: number;
  readonly targetBlock: number;
  readonly parentBlockHash?: string;
  readonly originHeadNumber?: number;
  readonly coinbaseBidWei: bigint;
  /** True only when `state-stream-atomic` economic gate explicitly authorized a non-monotonic replacement (equal-bid gas cut or invalidated-prior downward reprice). */
  readonly allowNonMonotonicBid?: boolean;
  readonly txHash: string;
  readonly payload: BuilderBundlePayload;
  readonly activeSession: BoundedLiveSession | null;
  readonly edgeIds: readonly string[];
  readonly tokenEdges?: readonly StandingGuardEdge[];
  readonly leavesStandingPosition?: boolean;
  readonly dequeueGuard?: () => string | null;
  readonly enqueuedAtMs: number;
  readonly resolve: (outcome: EndpointDeliveryOutcome) => void;
}

interface EndpointDeliveryLane {
  inFlight: boolean;
  everDispatchedOnWire: boolean;
  lastDispatched?: {
    readonly revision: number;
    readonly submissionId: string;
    readonly txHash: string;
    readonly targetBlock: number;
  };
  pending: QueuedEndpointTask | null;
}

function isTimeoutErrorText(text: string | undefined): boolean {
  if (!text) return false;
  return /\b(?:timeout|timed\s*out|aborted|abort_err|etimedout|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout)\b/i.test(
    text,
  );
}

function isTimeoutErrorLike(err: unknown, message: string): boolean {
  if (err && typeof err === "object") {
    const name = (err as { name?: unknown }).name;
    const code = (err as { code?: unknown }).code;
    if (name === "TimeoutError" || name === "AbortError") return true;
    if (typeof code === "string" && /TIMEOUT|ABORT/i.test(code)) return true;
  }
  return isTimeoutErrorText(message);
}

function isBundleStaleForCanonicalHead(
  rec: {
    readonly targetBlock: number;
    readonly parentBlockHash?: string;
    readonly originHeadNumber?: number;
  },
  newHeadBlock: number,
  canonicalHeadHash?: string,
): boolean {
  if (rec.targetBlock <= newHeadBlock) return true;
  if (canonicalHeadHash && rec.parentBlockHash) {
    const originBlock = rec.originHeadNumber ?? rec.targetBlock - 1;
    if (originBlock > newHeadBlock) return true;
    if (
      originBlock === newHeadBlock &&
      rec.parentBlockHash.toLowerCase() !== canonicalHeadHash.toLowerCase()
    ) {
      return true;
    }
  }
  return false;
}

const RAW_TX_RE = /^0x[0-9a-fA-F]{10,}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * Resolves builder endpoints by name (comma-separated string or array).
 * Fails closed on unknown builder names; defaults to `DEFAULT_BUILDER_ENDPOINTS` (13 public builders)
 * when `names` is omitted/empty, while allowing explicit regional endpoints (e.g. `titan-eu`) from
 * `ALL_KNOWN_BUILDER_ENDPOINTS` when `names` is specified without a custom `catalog`.
 */
export function resolveConfiguredBuilderEndpoints(
  names?: string | readonly string[],
  catalog?: readonly BuilderEndpoint[],
  env?: Readonly<Record<string, string | undefined>>,
): readonly BuilderEndpoint[] {
  const defaultEndpoints = getDefaultBuilderEndpoints(
    parseBuilderRegion(env !== undefined ? env.SEARCHER_BUILDER_REGION : process.env.SEARCHER_BUILDER_REGION),
  );
  const tokens =
    typeof names === "string"
      ? names
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      : Array.isArray(names)
        ? names.map((s) => s.trim().toLowerCase()).filter(Boolean)
        : [];
  if (tokens.length === 0) return catalog ?? defaultEndpoints;
  const lookupCatalog = catalog ?? [...defaultEndpoints, TITAN_EU_BUILDER_ENDPOINT];
  const byName = new Map(lookupCatalog.map((b) => [b.name.toLowerCase(), b]));
  const out: BuilderEndpoint[] = [];
  const seen = new Set<string>();
  for (const name of tokens) {
    const endpoint = byName.get(name);
    if (!endpoint) {
      throw new Error(`unknown builder endpoint "${name}" (known: ${[...byName.keys()].join(",")})`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(endpoint);
    }
  }
  return Object.freeze(out);
}

/** Regional configuration may narrow the sharing set, never expand it. */
export function resolveStreamBuilderEndpoints(
  names: string | undefined,
  titanEu = false,
  env?: Readonly<Record<string, string | undefined>>,
): readonly BuilderEndpoint[] {
  const allowed = titanEu ? DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES : resolveStateStreamBuilderNames(env);
  return resolveConfiguredBuilderEndpoints(names, resolveConfiguredBuilderEndpoints(allowed, undefined, env), env);
}

/**
 * Validates and constructs a revert-protected `[victimRawSignedTx, ourSignedBackrunTx]` payload.
 * Never allows our tx without the victim in front, and never allows the victim in `revertingTxHashes`.
 */
export function buildSafeBuilderBundlePayload(input: {
  readonly victimTxHash: string;
  readonly victimRawSignedTx: string;
  readonly signedBackrunRawTx: string;
  readonly targetBlock: number;
  readonly replacementUuid?: string;
  readonly allowOurTxRevert?: boolean;
}): { readonly payload: BuilderBundlePayload; readonly backrunTxHash: string } {
  if (!HASH_RE.test(input.victimTxHash)) {
    throw new Error("invalid victimTxHash");
  }
  if (!RAW_TX_RE.test(input.victimRawSignedTx)) {
    throw new Error("builder bundle refuses submission without victimRawSignedTx");
  }
  if (!RAW_TX_RE.test(input.signedBackrunRawTx)) {
    throw new Error("builder bundle requires signedBackrunRawTx");
  }
  if (!Number.isSafeInteger(input.targetBlock) || input.targetBlock <= 0) {
    throw new Error(`builder bundle requires positive targetBlock, got ${input.targetBlock}`);
  }

  let victimParsedHash: string | null = null;
  try {
    victimParsedHash = ethers.Transaction.from(input.victimRawSignedTx).hash;
  } catch {
    throw new Error("invalid victimRawSignedTx encoding");
  }
  const victimHashLower = input.victimTxHash.toLowerCase();
  if (!victimParsedHash || victimParsedHash.toLowerCase() !== victimHashLower) {
    throw new Error("victimRawSignedTx hash does not match victimTxHash");
  }

  const backrunTxHash = ethers.keccak256(input.signedBackrunRawTx).toLowerCase();
  if (backrunTxHash === victimHashLower) {
    throw new Error("backrun tx cannot equal victim tx");
  }

  const revertingTxHashes = input.allowOurTxRevert === true ? [backrunTxHash] : undefined;
  const payload: BuilderBundlePayload = {
    txs: [input.victimRawSignedTx, input.signedBackrunRawTx],
    blockNumber: `0x${input.targetBlock.toString(16)}`,
    ...(input.replacementUuid ? { replacementUuid: input.replacementUuid } : {}),
    ...(revertingTxHashes ? { revertingTxHashes } : {}),
  };

  assertBuilderBundleRevertSafe(payload, victimHashLower, backrunTxHash);
  return { payload, backrunTxHash };
}

export function assertBuilderBundleRevertSafe(
  payload: BuilderBundlePayload,
  victimTxHash: string,
  backrunTxHash: string,
): void {
  const victimLower = victimTxHash.toLowerCase();
  const backrunLower = backrunTxHash.toLowerCase();
  if (payload.txs.length !== 2) {
    throw new Error(`builder bundle must contain exactly [victim, backrun], got ${payload.txs.length} txs`);
  }
  if (ethers.keccak256(payload.txs[0]!).toLowerCase() !== victimLower) {
    throw new Error("builder bundle txs[0] must be victimRawSignedTx");
  }
  if (ethers.keccak256(payload.txs[1]!).toLowerCase() !== backrunLower) {
    throw new Error("builder bundle txs[1] must be ourSignedBackrunTx");
  }
  if (payload.revertingTxHashes) {
    for (const h of payload.revertingTxHashes) {
      const hl = h.toLowerCase();
      if (hl === victimLower) {
        throw new Error("builder bundle safety violation: victim tx must NEVER be in revertingTxHashes");
      }
      if (hl !== backrunLower) {
        throw new Error(`builder bundle safety violation: unexpected revertingTxHash ${hl}`);
      }
    }
  }
}

/**
 * Validates and constructs a strictly atomic 1-tx `[ourSignedArbTx]` payload for `builder-state-stream`.
 *
 * Hard safety invariant: `revertingTxHashes` is ALWAYS forbidden (`undefined`). If a builder does not
 * hold the maker's quote update, the bundle MUST revert-drop at 0 gas cost rather than land on chain.
 */
export function buildSafeStateStreamBundlePayload(input: {
  readonly signedArbRawTx: string;
  readonly targetBlock: number;
  readonly replacementUuid?: string;
  readonly allowOurTxRevert?: false;
  readonly revertingTxHashes?: undefined;
}): { readonly payload: BuilderBundlePayload; readonly arbTxHash: string } {
  if ((input as { allowOurTxRevert?: unknown }).allowOurTxRevert === true) {
    throw new Error("state-stream bundle safety violation: allowOurTxRevert=true is strictly forbidden");
  }
  if ((input as { revertingTxHashes?: unknown }).revertingTxHashes !== undefined) {
    throw new Error("state-stream bundle safety violation: revertingTxHashes MUST be undefined");
  }
  if (!RAW_TX_RE.test(input.signedArbRawTx)) {
    throw new Error("state-stream bundle requires signedArbRawTx");
  }
  if (!Number.isSafeInteger(input.targetBlock) || input.targetBlock <= 0) {
    throw new Error(`state-stream bundle requires positive targetBlock, got ${input.targetBlock}`);
  }
  const arbTxHash = ethers.keccak256(input.signedArbRawTx).toLowerCase();
  const payload: BuilderBundlePayload = {
    txs: [input.signedArbRawTx],
    blockNumber: `0x${input.targetBlock.toString(16)}`,
    ...(input.replacementUuid ? { replacementUuid: input.replacementUuid } : {}),
  };
  assertStateStreamBundleRevertSafe(payload, arbTxHash);
  return { payload, arbTxHash };
}

export function assertStateStreamBundleRevertSafe(
  payload: BuilderBundlePayload,
  arbTxHash: string,
): void {
  const arbLower = arbTxHash.toLowerCase();
  if (payload.txs.length !== 1) {
    throw new Error(`state-stream bundle must contain exactly 1 tx [ourArbTx], got ${payload.txs.length} txs`);
  }
  if (ethers.keccak256(payload.txs[0]!).toLowerCase() !== arbLower) {
    throw new Error("state-stream bundle txs[0] must be ourSignedArbTx");
  }
  if (payload.revertingTxHashes !== undefined) {
    throw new Error("state-stream bundle safety violation: revertingTxHashes MUST be undefined");
  }
}

function dryRunStateStreamArbId(req: StateStreamBundleSubmissionRequest): string {
  return ethers.id(
    JSON.stringify({
      schema: "state-stream-dry-run-v1",
      signalId: req.signalId.toLowerCase(),
      targetBlock: req.targetBlock,
      replacementUuid: req.replacementUuid,
      coinbaseBidWei: req.coinbaseBidWei.toString(),
      gasUsed: req.gasUsed.toString(),
      edgeIds: req.edgeIds,
      wave: req.wave,
    }),
  );
}

function dryRunBackrunId(req: BackrunBundleSubmissionRequest): string {
  return ethers.id(
    JSON.stringify({
      schema: "builder-dry-run-backrun-v1",
      victimTxHash: req.victimTxHash.toLowerCase(),
      targetBlock: req.targetBlock,
      replacementUuid: req.replacementUuid,
      coinbaseBidWei: req.coinbaseBidWei.toString(),
      gasUsed: req.gasUsed.toString(),
      edgeIds: req.edgeIds,
      wave: req.wave,
    }),
  );
}

/**
 * Public-mempool block-builder bundle channel implementing `BackrunBundleExecutor`.
 *
 * Hard safety invariants:
 *   1. Always enforces `[victimRawSignedTx, ourSignedBackrunTx]` order and refuses submission
 *      without a valid hash-matching `victimRawSignedTx` in position 0.
 *   2. Revert protection: omits `revertingTxHashes` by default, and when `allowOurTxRevert=true`
 *      allows ONLY our own backrun tx hash — NEVER the victim tx hash.
 *   3. Reuses shared `StandingGuard` + `BoundedLiveSession` + strict EV gate + `buildSignedBackrunTx`
 *      + `submitter.ts` per-builder fan-out (`flashbots` X-Flashbots-Signature, `titan`, etc.).
 *   4. Defaults to `dryRun = true`; live submission requires both `dryRun === false` AND
 *      `allowLiveSubmission === true`.
 */
export class BuilderBundleExecutor implements BackrunBundleExecutor {
  readonly name = "builder-bundle-executor";
  readonly bundleMode: BuilderBundleMode;
  readonly replacementDomain: BuilderReplacementDomain;
  readonly dryRun: boolean;
  readonly allowOurTxRevert: boolean;
  readonly targetBlockSpan: BackrunTargetBlockSpan;
  readonly httpTimeoutMs: number | undefined;
  readonly builders: readonly BuilderEndpoint[];
  private readonly minNetProfitWei: bigint;
  private readonly stateStreamMinBidStepBps: bigint;
  private readonly stateStreamMinBidStepWei: bigint;
  private readonly stateStreamMaxReplacementsPerBlock: number;
  private readonly stateStreamMaxSameSnapshotUpgrades: number;
  private readonly creditMarkerPath: string;
  private readonly wallet?: ethers.Wallet;
  private readonly activeBundles = new Map<string, ActiveBundleRecord>();
  private activeStateStreamBundle: ActiveStateStreamRecord | null = null;
  private nextRevision = 0;
  private closed = false;
  private readonly deliveryLanes = new Map<string, EndpointDeliveryLane>();
  private readonly endpointAcceptedByLane = new Map<
    string,
    { readonly revision: number; readonly targetBlock: number; readonly coinbaseBidWei: bigint; readonly bundleHash?: string }
  >();
  private readonly remoteOrderUnknownByLane = new Map<
    string,
    { readonly revision: number; readonly targetBlock: number }
  >();
  private readonly cancelledFloorByLogicalKey = new Map<string, number>();
  private readonly cancelGenerationByLogicalKey = new Map<string, number>();
  private readonly activeLaneRuns = new Set<Promise<void>>();
  private readonly backgroundDeliveries = new Set<Promise<unknown>>();
  private readonly transport: BuilderBundleTransport;

  public submittedCount = 0;
  public enqueueAcceptedCount = 0;
  public wireSentCount = 0;
  public dryRunLoggedCount = 0;
  public dynamicReusedCount = 0;
  public rejectedCount = 0;
  public cancelledCount = 0;
  public expiredEvictedCount = 0;
  public cancelRequestedCount = 0;
  public cancelConfirmedCount = 0;
  public coalescedPendingCount = 0;
  public pendingCancelledCount = 0;
  public dequeueDroppedCount = 0;
  public remoteOrderUnknownCount = 0;
  public readonly waveDispositionCounts = new Map<StateStreamWaveTerminalDisposition, number>();
  public readonly dryRunBundles: BuilderDryRunBundleRecord[] = [];

  constructor(private readonly opts: BuilderBundleExecutorOptions) {
    this.bundleMode = opts.bundleMode ?? "victim-backrun";
    this.replacementDomain = this.bundleMode === "public-atomic" ? "public-atomic" :
      opts.replacementDomain ?? (this.bundleMode === "state-stream-atomic" ? "state-stream" : "public-a");
    if (this.bundleMode !== "victim-backrun" && opts.allowOurTxRevert === true) {
      throw new Error("BuilderBundleExecutor state-stream-atomic mode forbids allowOurTxRevert=true");
    }
    const stream = this.bundleMode === "state-stream-atomic" || this.replacementDomain.startsWith("public-b-pamm");
    const euOverlay = this.replacementDomain === "public-b-pamm:titan-eu";
    this.builders = opts.builders ?? resolveConfiguredBuilderEndpoints(
      opts.builderNames ?? (euOverlay ? DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES : stream ? resolveStateStreamBuilderNames() : undefined),
    );
    if (this.bundleMode === "public-atomic") {
      const allowedPublic = [...DEFAULT_BUILDER_ENDPOINTS, ...getDefaultBuilderEndpoints("eu")];
      if (this.builders.some(b => !allowedPublic.some(a => a.name === b.name && a.url === b.url))) {
        throw new Error("invalid public atomic builder set");
      }
    }
    if (stream) {
      const eu = euOverlay || (this.bundleMode === "state-stream-atomic" && this.builders.some(b => b.name === "titan-eu"));
      const ethgasFlag = process.env.SEARCHER_STATE_STREAM_ALLOW_ETHGAS === "1"
        ? { SEARCHER_STATE_STREAM_ALLOW_ETHGAS: "1" }
        : {};
      const allowed = eu
        ? resolveStreamBuilderEndpoints(undefined, true)
        : [
            ...resolveStreamBuilderEndpoints(undefined, false, { ...ethgasFlag, SEARCHER_BUILDER_REGION: "us" }),
            ...resolveStreamBuilderEndpoints(undefined, false, { ...ethgasFlag, SEARCHER_BUILDER_REGION: "eu" }),
          ];
      if (this.builders.some(b => !allowed.some(a => a.name === b.name && a.url === b.url))) {
        throw new Error("invalid stream builder set");
      }
    }
    if (this.builders.length === 0) {
      throw new Error("BuilderBundleExecutor requires at least one builder endpoint");
    }
    this.dryRun = opts.dryRun ?? true;
    this.allowOurTxRevert = this.bundleMode !== "victim-backrun" ? false : (opts.allowOurTxRevert ?? false);
    this.targetBlockSpan =
      this.bundleMode !== "victim-backrun"
        ? 1
        : normalizeBackrunTargetBlockSpan(opts.targetBlockSpan, 1);
    if (opts.httpTimeoutMs !== undefined) {
      if (!Number.isFinite(opts.httpTimeoutMs) || opts.httpTimeoutMs <= 0) {
        throw new Error(`BuilderBundleExecutor httpTimeoutMs must be a positive number, got ${opts.httpTimeoutMs}`);
      }
      this.httpTimeoutMs = Math.floor(opts.httpTimeoutMs);
    } else if (stream || this.replacementDomain === "state-stream") {
      this.httpTimeoutMs = DEFAULT_PROPAMM_BUILDER_HTTP_TIMEOUT_MS;
    } else {
      this.httpTimeoutMs = undefined;
    }
    this.minNetProfitWei = opts.minNetProfitWei ?? 1_000_000_000_000n;
    this.stateStreamMinBidStepBps = BigInt(Math.max(0, Math.floor(opts.stateStreamMinBidStepBps ?? 500)));
    this.stateStreamMinBidStepWei = opts.stateStreamMinBidStepWei ?? 5_000_000_000_000n;
    this.stateStreamMaxReplacementsPerBlock = Math.max(
      1,
      Math.floor(opts.stateStreamMaxReplacementsPerBlock ?? 24),
    );
    this.stateStreamMaxSameSnapshotUpgrades = Math.max(
      0,
      Math.floor(opts.stateStreamMaxSameSnapshotUpgrades ?? 2),
    );
    this.creditMarkerPath =
      opts.creditLiveMarkerPath ??
      process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH?.trim() ??
      DEFAULT_CREDIT_LIVE_MARKER_PATH;

    this.transport = opts.transport ?? {
      sendToBuilder: (builder, bundle, wallet, liveSession, observation) =>
        sendBundleToBuilder(builder, bundle, wallet, liveSession, {
          ...(this.httpTimeoutMs !== undefined ? { timeoutMs: this.httpTimeoutMs } : {}),
          ...observation,
          // Authentication and evidence writes can still fail after a guard.
          fetch: (url, init) => {
            observation.onDispatch?.();
            return (opts.fetch ?? globalThis.fetch)(url, init);
          },
        }),
      cancelAtBuilder: (builder, replacementUuid, wallet, observation) =>
        cancelBundleAtBuilder(builder, replacementUuid, wallet, {
          ...(this.httpTimeoutMs !== undefined ? { timeoutMs: this.httpTimeoutMs } : {}),
          ...observation,
          ...(opts.fetch ? { fetch: opts.fetch } : {}),
        }),
    };

    if (!this.dryRun) {
      if (opts.allowLiveSubmission !== true) {
        throw new Error(
          "BuilderBundleExecutor live submission requires explicit allowLiveSubmission=true alongside dryRun=false",
        );
      }
      if (!opts.signerPrivateKey?.trim()) {
        throw new Error("BuilderBundleExecutor live mode requires signerPrivateKey (OWNER_PRIVATE_KEY)");
      }
      if (!opts.executorAddress || !/^0x[0-9a-fA-F]{40}$/.test(opts.executorAddress)) {
        throw new Error("BuilderBundleExecutor live mode requires valid executorAddress");
      }
      this.wallet = new ethers.Wallet(opts.signerPrivateKey.trim());
    }
    if (opts.shadowLogPath) {
      mkdirSync(dirname(opts.shadowLogPath), { recursive: true });
    }
  }

  private log(level: "info" | "warn" | "error", msg: string): void {
    const clean = scrubBackrunSecrets(msg, {
      ...this.opts.redactionSecrets,
      privateKey: this.opts.signerPrivateKey,
    });
    if (this.opts.onLog) {
      this.opts.onLog(level, clean);
      return;
    }
    const line = `[searcher/builder-channel] ${clean}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  private checkLiveStandingGuard(
    edgeIds: readonly string[],
    tokenEdges?: readonly StandingGuardEdge[],
    leavesStandingPosition?: boolean,
  ): string | null {
    if (this.dryRun) return null;
    const guardEdges: readonly StandingGuardEdge[] =
      tokenEdges && tokenEdges.length > 0
        ? tokenEdges
        : this.opts.resolveEdgeForStandingGuard
          ? edgeIds.map((id) => this.opts.resolveEdgeForStandingGuard!(id) ?? { leavesStandingPosition: true })
          : leavesStandingPosition === true
            ? [{ leavesStandingPosition: true }]
            : [];
    if (guardEdges.length === 0) return null;
    const guard = evaluateStandingGuard(guardEdges, this.creditMarkerPath);
    return guard.allowed ? null : guard.reason;
  }

  private validateVictimRawTx(victimTxHash: string, victimRawSignedTx?: string): string | null {
    if (!victimRawSignedTx || !RAW_TX_RE.test(victimRawSignedTx)) {
      return "missing_victim_raw_tx";
    }
    try {
      const parsed = ethers.Transaction.from(victimRawSignedTx);
      if (!parsed.hash || parsed.hash.toLowerCase() !== victimTxHash.toLowerCase()) {
        return "victim_raw_tx_hash_mismatch";
      }
    } catch {
      return "invalid_victim_raw_tx";
    }
    return null;
  }

  private checkHeadFreshness(
    targetBlock: number,
    parentBlockHash?: string,
    originHeadNumber?: number,
  ): string | null {
    if (!this.opts.getCurrentHead) return null;
    const liveHead = this.opts.getCurrentHead();
    if (!liveHead) {
      return "missing_canonical_head";
    }
    if (targetBlock <= liveHead.number) {
      return "stale_target_block";
    }
    if (parentBlockHash) {
      const expectedOrigin = originHeadNumber ?? targetBlock - 1;
      if (liveHead.number > expectedOrigin) {
        return "stale_target_block";
      }
      if (
        liveHead.number !== expectedOrigin ||
        liveHead.hash.toLowerCase() !== parentBlockHash.toLowerCase()
      ) {
        return "stale_parent_block_hash";
      }
    }
    return null;
  }

  private validatePrefixIsolation(input: {
    readonly chainedPriorNonce?: bigint;
    readonly prefixTxCount?: number;
    readonly victimSource?: string;
  }): string | null {
    if (input.chainedPriorNonce !== undefined) {
      return "unsupported_multi_tx_prefix";
    }
    if (!this.dryRun) {
      if (input.prefixTxCount !== undefined && input.prefixTxCount !== 1) {
        return "unsupported_multi_tx_prefix";
      }
      if (input.victimSource !== undefined && input.victimSource !== "public-mempool") {
        return "invalid_public_victim_source";
      }
    }
    return null;
  }

  private validateEconomicGate(req: BackrunBundleSubmissionRequest): string | null {
    if (!HASH_RE.test(req.victimTxHash)) {
      return "invalid_victim_tx_hash";
    }
    const prefixErr = this.validatePrefixIsolation(req);
    if (prefixErr) {
      return prefixErr;
    }
    const headErr = this.checkHeadFreshness(
      req.targetBlock,
      req.parentBlockHash,
      req.originHeadNumber,
    );
    if (headErr) {
      return headErr;
    }
    const victimRawErr = this.validateVictimRawTx(req.victimTxHash, req.victimRawSignedTx);
    if (victimRawErr) {
      return victimRawErr;
    }
    if (!Number.isSafeInteger(req.targetBlock) || req.targetBlock <= 0) {
      return "invalid_target_block";
    }
    const standingReject = this.checkLiveStandingGuard(
      req.edgeIds,
      req.tokenEdges,
      req.leavesStandingPosition,
    );
    if (standingReject) {
      return standingReject;
    }
    if (req.expectedGrossProfitWeth <= 0n) {
      return "non_positive_gross_profit";
    }
    if (req.coinbaseBidWei < 0n || req.coinbaseBidWei >= req.expectedGrossProfitWeth) {
      return "invalid_coinbase_bid";
    }
    const computedNet =
      req.expectedGrossProfitWeth - req.expectedBaseGasCostWei - req.coinbaseBidWei;
    if (computedNet !== req.expectedNetProfitWei || computedNet < this.minNetProfitWei) {
      return "net_profit_below_min_threshold";
    }
    const prior = this.activeBundles.get(req.replacementUuid);
    if (prior && prior.targetBlock === req.targetBlock && req.coinbaseBidWei <= prior.coinbaseBidWei) {
      return "non_improving_replacement_bid";
    }
    return null;
  }

  private appendShadowRecord(record: Record<string, unknown>): void {
    if (!this.opts.shadowLogPath) return;
    const raw = JSON.stringify(record);
    const scrubbed = scrubBackrunSecrets(raw, {
      ...this.opts.redactionSecrets,
      privateKey: this.opts.signerPrivateKey,
    });
    appendFileSync(this.opts.shadowLogPath, `${scrubbed}\n`, "utf8");
  }

  private toWireReplacementUuid(logicalKey: string): string {
    const gen = this.cancelGenerationByLogicalKey.get(logicalKey) ?? 0;
    const effectiveKey = gen > 0 ? `${logicalKey}#c${gen}` : logicalKey;
    return encodeBuilderWireReplacementUuid(effectiveKey, this.replacementDomain);
  }

  getActiveStateStreamIncumbent(
    targetBlock: number,
  ): { readonly edgeIds: readonly string[]; readonly coinbaseBidWei: bigint } | undefined {
    const active = this.activeStateStreamBundle;
    if (
      !active ||
      active.targetBlock !== targetBlock ||
      active.invalidated ||
      active.deliveryState === "failed" ||
      active.edgeIds.length < 2
    ) {
      return undefined;
    }
    return { edgeIds: active.edgeIds, coinbaseBidWei: active.coinbaseBidWei };
  }

  get pendingDeliveryCount(): number {
    let n = 0;
    for (const lane of this.deliveryLanes.values()) {
      if (lane.inFlight) n++;
      if (lane.pending !== null) n++;
    }
    return n;
  }

  stats() {
    return {
      submittedCount: this.submittedCount,
      enqueueAcceptedCount: this.enqueueAcceptedCount,
      wireSentCount: this.wireSentCount,
      dryRunLoggedCount: this.dryRunLoggedCount,
      dynamicReusedCount: this.dynamicReusedCount,
      rejectedCount: this.rejectedCount,
      cancelledCount: this.cancelledCount,
      expiredEvictedCount: this.expiredEvictedCount,
      cancelRequestedCount: this.cancelRequestedCount,
      cancelConfirmedCount: this.cancelConfirmedCount,
      coalescedPendingCount: this.coalescedPendingCount,
      pendingCancelledCount: this.pendingCancelledCount,
      dequeueDroppedCount: this.dequeueDroppedCount,
      remoteOrderUnknownCount: this.remoteOrderUnknownCount,
      pendingDeliveryCount: this.pendingDeliveryCount,
      waveDispositionCounts: Object.fromEntries(this.waveDispositionCounts),
    };
  }

  async flushDeliveries(): Promise<void> {
    while (this.backgroundDeliveries.size > 0 || this.activeLaneRuns.size > 0) {
      const pending = [...this.backgroundDeliveries, ...this.activeLaneRuns];
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  }

  close(): void {
    this.closed = true;
    for (const lane of this.deliveryLanes.values()) {
      if (lane.pending !== null) {
        const dropped = lane.pending;
        lane.pending = null;
        this.pendingCancelledCount++;
        dropped.resolve({
          result: {
            builder: dropped.builder.name,
            accepted: false,
            backrunTxHash: dropped.txHash,
            error: "executor_closed",
          },
          superseded: false,
          timedOut: false,
        });
      }
    }
  }

  private checkTaskBeforeDequeue(task: QueuedEndpointTask): string | null {
    if (this.closed) return "executor_closed";
    const cancelFloor = this.cancelledFloorByLogicalKey.get(task.logicalKey) ?? 0;
    if (task.revision <= cancelFloor) {
      return "cancelled_before_dequeue";
    }
    if (task.dequeueGuard) {
      const guardErr = task.dequeueGuard();
      if (guardErr) return guardErr;
    }
    const headErr = this.checkHeadFreshness(
      task.targetBlock,
      task.parentBlockHash,
      task.originHeadNumber,
    );
    if (headErr) return headErr;
    const standingErr = this.checkLiveStandingGuard(
      task.edgeIds,
      task.tokenEdges,
      task.leavesStandingPosition,
    );
    if (standingErr) return standingErr;
    try {
      task.activeSession?.assertActive();
    } catch (err) {
      return `permit_inactive:${err instanceof Error ? err.message : String(err)}`;
    }
    const prevEndpoint = this.endpointAcceptedByLane.get(task.laneKey);
    if (
      prevEndpoint &&
      prevEndpoint.revision > cancelFloor &&
      prevEndpoint.targetBlock === task.targetBlock
    ) {
      if (task.revision <= prevEndpoint.revision) {
        return "superseded_by_endpoint_revision";
      }
      if (!task.allowNonMonotonicBid && task.coinbaseBidWei <= prevEndpoint.coinbaseBidWei) {
        return "non_improving_endpoint_bid";
      }
    }
    return null;
  }

  private recordWaveDisposition(event: StateStreamWaveDispositionEvent): void {
    this.waveDispositionCounts.set(
      event.disposition,
      (this.waveDispositionCounts.get(event.disposition) ?? 0) + 1,
    );
    try {
      this.opts.onWaveDisposition?.(event);
    } catch {
      // Never let telemetry throw into bundle execution.
    }
  }

  private classifyGuardDisposition(reason: string): StateStreamWaveTerminalDisposition {
    if (reason === "slot_deadline_exceeded" || reason === "frame_deadline_exceeded") return "dropped_slot_deadline";
    if (reason === "quote_expired") return "dropped_quote_expired";
    if (reason === "quote_withdrawn" || reason === "quote_superseded") return "dropped_quote_withdrawn";
    if (
      reason === "stale_canonical_head" ||
      reason === "stale_graph_generation" ||
      reason === "stale_target_block" ||
      reason === "stale_target_slot" ||
      reason.startsWith("stale_")
    ) {
      return "dropped_stale_head";
    }
    if (reason.startsWith("permit_inactive") || reason.startsWith("bounded-live:")) {
      return "dropped_permit_inactive";
    }
    if (
      reason === "non_improving_replacement_bid" ||
      reason === "state_stream_bid_below_step_threshold" ||
      reason === "state_stream_same_snapshot_upgrade_limit" ||
      reason === "state_stream_replacement_cap_reached" ||
      reason === "state_stream_cross_route_reprice_unverified"
    ) {
      return "dropped_bid_step";
    }
    return "dropped_pre_wire_guard";
  }

  private classifyStateStreamGateDisposition(reason: string): StateStreamWaveTerminalDisposition {
    if (
      reason === "non_improving_replacement_bid" ||
      reason === "state_stream_bid_below_step_threshold" ||
      reason === "state_stream_same_snapshot_upgrade_limit" ||
      reason === "state_stream_replacement_cap_reached" ||
      reason === "state_stream_cross_route_reprice_unverified"
    ) {
      return "dropped_bid_step";
    }
    if (reason.startsWith("stale_")) {
      return "dropped_stale_head";
    }
    return "dropped_economic_gate";
  }

  private scheduleEndpointDelivery(input: Omit<QueuedEndpointTask, "resolve" | "enqueuedAtMs">): Promise<EndpointDeliveryOutcome> {
    let lane = this.deliveryLanes.get(input.laneKey);
    if (!lane) {
      lane = { inFlight: false, everDispatchedOnWire: false, pending: null };
      this.deliveryLanes.set(input.laneKey, lane);
    }
    const enqueuedAtMs = Date.now();
    return new Promise<EndpointDeliveryOutcome>((resolve) => {
      const task: QueuedEndpointTask = { ...input, enqueuedAtMs, resolve };
      if (lane.pending !== null) {
        if (task.revision > lane.pending.revision) {
          const supersededTask = lane.pending;
          lane.pending = task;
          this.coalescedPendingCount++;
          supersededTask.resolve({
            result: {
              builder: supersededTask.builder.name,
              accepted: false,
              backrunTxHash: supersededTask.txHash,
              error: "superseded_by_newer_revision",
            },
            superseded: true,
            timedOut: false,
          });
        } else {
          this.coalescedPendingCount++;
          resolve({
            result: {
              builder: task.builder.name,
              accepted: false,
              backrunTxHash: task.txHash,
              error: "superseded_by_newer_revision",
            },
            superseded: true,
            timedOut: false,
          });
        }
        return;
      }
      lane.pending = task;
      if (!lane.inFlight) {
        lane.inFlight = true;
        const runPromise = this.runDeliveryLane(lane).finally(() => {
          this.activeLaneRuns.delete(runPromise);
        });
        this.activeLaneRuns.add(runPromise);
      }
    });
  }

  private async runDeliveryLane(lane: EndpointDeliveryLane): Promise<void> {
    try {
      while (lane.pending !== null) {
        const task = lane.pending;
        lane.pending = null;
        const dequeueReject = this.checkTaskBeforeDequeue(task);
        if (dequeueReject !== null) {
          if (dequeueReject === "cancelled_before_dequeue" || dequeueReject === "executor_closed") {
            this.pendingCancelledCount++;
          } else {
            this.dequeueDroppedCount++;
          }
          task.resolve({
            result: {
              builder: task.builder.name,
              accepted: false,
              backrunTxHash: task.txHash,
              error: dequeueReject,
            },
            superseded: dequeueReject === "superseded_by_endpoint_revision",
            timedOut: false,
          });
          continue;
        }
        let sentOnWire = false;
        const dispatched = () => {
          lane.everDispatchedOnWire = true;
          sentOnWire = true;
          if (!lane.lastDispatched || task.revision >= lane.lastDispatched.revision) {
            lane.lastDispatched = {
              revision: task.revision,
              submissionId: task.submissionId,
              txHash: task.txHash,
              targetBlock: task.targetBlock,
            };
          }
        };
        const wireAttemptStartedAtMs = Date.now();
        try {
          const res = await this.transport.sendToBuilder(
            task.builder,
            task.payload,
            this.wallet!,
            task.activeSession,
            {
              evidence: this.opts.evidence,
              txHash: task.txHash,
              submissionId: task.submissionId,
              targetBlock: task.targetBlock,
              beforeSend: () => {
                const preWireErr = this.checkTaskBeforeDequeue(task);
                if (preWireErr !== null) {
                  throw new Error(`pre_wire_aborted:${preWireErr}`);
                }
                // Legacy injected transports use this hook at their dispatch boundary.
                if (this.opts.transport) dispatched();
              },
              onDispatch: dispatched,
            },
          );
          // Custom transports in unit tests may not invoke observation.beforeSend; if sendToBuilder resolved, it reached transport.
          if (this.opts.transport) dispatched();
          const wireCompletedAtMs = Date.now();
          const timedOut = !res.accepted && isTimeoutErrorText(res.error);
          if (timedOut) {
            this.remoteOrderUnknownCount++;
            this.remoteOrderUnknownByLane.set(task.laneKey, {
              revision: task.revision,
              targetBlock: task.targetBlock,
            });
          }
          if (res.accepted) {
            const prev = this.endpointAcceptedByLane.get(task.laneKey);
            const floor = this.cancelledFloorByLogicalKey.get(task.logicalKey) ?? 0;
            if (task.revision > floor && (!prev || prev.revision <= floor || task.revision > prev.revision)) {
              const activeStream = this.activeStateStreamBundle;
              const effectiveCoinbaseBidWei =
                this.bundleMode === "state-stream-atomic" &&
                activeStream &&
                activeStream.revision === task.revision &&
                activeStream.wireReplacementUuid === task.wireUuid &&
                activeStream.targetBlock === task.targetBlock
                  ? activeStream.coinbaseBidWei
                  : task.coinbaseBidWei;
              this.endpointAcceptedByLane.set(task.laneKey, {
                revision: task.revision,
                targetBlock: task.targetBlock,
                coinbaseBidWei: effectiveCoinbaseBidWei,
                ...(res.bundleHash ? { bundleHash: res.bundleHash } : {}),
              });
            }
            if (
              this.opts.enableTitanBundleStatsObservation &&
              this.opts.evidence &&
              res.bundleHash &&
              (task.builder.name === "titan" || task.builder.name === "titan-eu")
            ) {
              const delayMs = Math.max(0, this.opts.titanBundleStatsDelayMs ?? 15_000);
              const statsTimer = setTimeout(() => {
                if (this.closed || !this.opts.evidence) return;
                void queryTitanBundleStats({
                  txHash: task.txHash,
                  bundleHash: res.bundleHash!,
                  evidence: this.opts.evidence,
                  fetch: this.opts.fetch,
                  targetBlock: task.targetBlock,
                  submissionId: task.submissionId,
                }).catch(() => {});
              }, delayMs);
              statsTimer.unref?.();
            }
          }
          task.resolve({
            result: {
              ...res,
              backrunTxHash: task.txHash,
              ...(sentOnWire ? { sendStartedAtMs: res.sendStartedAtMs ?? wireAttemptStartedAtMs } : {}),
              responseAtMs: res.responseAtMs ?? wireCompletedAtMs,
            },
            superseded: false,
            timedOut,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const preWirePrefix = "pre_wire_aborted:";
          if (!sentOnWire && msg.startsWith(preWirePrefix)) {
            const preWireReason = msg.slice(preWirePrefix.length);
            if (preWireReason === "cancelled_before_dequeue" || preWireReason === "executor_closed") {
              this.pendingCancelledCount++;
            } else {
              this.dequeueDroppedCount++;
            }
            task.resolve({
              result: {
                builder: task.builder.name,
                accepted: false,
                backrunTxHash: task.txHash,
                error: preWireReason,
              },
              superseded: preWireReason === "superseded_by_endpoint_revision",
              timedOut: false,
            });
            continue;
          }
          if (this.opts.transport) dispatched();
          const failedAtMs = Date.now();
          const timedOut = isTimeoutErrorLike(err, msg);
          if (timedOut) {
            this.remoteOrderUnknownCount++;
            this.remoteOrderUnknownByLane.set(task.laneKey, {
              revision: task.revision,
              targetBlock: task.targetBlock,
            });
          }
          task.resolve({
            result: {
              builder: task.builder.name,
              accepted: false,
              receiptStatus: "unconfirmed" as const,
              backrunTxHash: task.txHash,
              ...(sentOnWire ? { sendStartedAtMs: wireAttemptStartedAtMs } : {}),
              responseAtMs: failedAtMs,
              error: msg,
            },
            superseded: false,
            timedOut,
          });
        }
      }
    } finally {
      lane.inFlight = false;
    }
  }

  private purgePendingForWireUuid(wireUuid: string): boolean {
    let anyDispatchedOnWire = false;
    for (const b of this.builders) {
      const laneKey = `${b.name.toLowerCase()}|${wireUuid}`;
      const lane = this.deliveryLanes.get(laneKey);
      if (!lane) continue;
      if (lane.everDispatchedOnWire) anyDispatchedOnWire = true;
      if (lane.pending !== null) {
        const dropped = lane.pending;
        lane.pending = null;
        this.pendingCancelledCount++;
        dropped.resolve({
          result: {
            builder: dropped.builder.name,
            accepted: false,
            backrunTxHash: dropped.txHash,
            error: "cancelled_before_dequeue",
          },
          superseded: false,
          timedOut: false,
        });
      }
    }
    return anyDispatchedOnWire;
  }

  private trackBackgroundDelivery(promise: Promise<BuilderBundleSubmissionResult>): void {
    const guarded = promise.catch(() => {}).finally(() => {
      this.backgroundDeliveries.delete(guarded);
    });
    this.backgroundDeliveries.add(guarded);
  }

  async submitEvaluatedWave(
    wave: BackrunEvaluatedWave,
    victimRawSignedTx?: string,
    dequeueOpts?: BuilderDequeueOptions,
  ): Promise<BuilderBundleSubmissionResult> {
    return this.dispatchEvaluatedWaveInternal(wave, victimRawSignedTx, true, dequeueOpts);
  }

  /**
   * Synchronously validates and locally signs the wave, then enqueues HTTP delivery onto per-endpoint
   * single-flight replacement lanes without blocking the evaluation hot path on builder HTTP RTT.
   */
  async enqueueEvaluatedWave(
    wave: BackrunEvaluatedWave,
    victimRawSignedTx?: string,
    dequeueOpts?: BuilderDequeueOptions,
  ): Promise<BuilderBundleSubmissionResult> {
    return this.dispatchEvaluatedWaveInternal(wave, victimRawSignedTx, false, dequeueOpts);
  }

  private async dispatchEvaluatedWaveInternal(
    wave: BackrunEvaluatedWave,
    victimRawSignedTx: string | undefined,
    waitForHttp: boolean,
    dequeueOpts?: BuilderDequeueOptions,
  ): Promise<BuilderBundleSubmissionResult> {
    if (this.bundleMode !== "victim-backrun") {
      throw new Error("submitEvaluatedWave requires bundleMode=victim-backrun");
    }
    if (!this.dryRun) {
      const standingReject = this.checkLiveStandingGuard(wave.edgeIds);
      if (standingReject) {
        this.rejectedCount++;
        return {
          channel: "builder",
          mode: "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: standingReject,
        };
      }
    }

    if (wave.victimSource === "public-atomic") throw new Error("atomic wave cannot carry a victim");
    const victimSource = wave.victimSource;
    const prefixErr = this.validatePrefixIsolation(wave) ?? wave.checkQuoteValidity?.();
    if (prefixErr) {
      this.rejectedCount++;
      return {
        channel: "builder",
        mode: this.dryRun ? "dry-run" : "live",
        accepted: false,
        replacementUuid: wave.replacementUuid,
        targetBlock: wave.targetBlock,
        rejectedReason: prefixErr,
      };
    }

    const preSignHeadErr = this.checkHeadFreshness(
      wave.targetBlock,
      wave.parentBlockHash,
      wave.originHeadNumber,
    );
    if (preSignHeadErr) {
      this.rejectedCount++;
      return {
        channel: "builder",
        mode: this.dryRun ? "dry-run" : "live",
        accepted: false,
        replacementUuid: wave.replacementUuid,
        targetBlock: wave.targetBlock,
        rejectedReason: preSignHeadErr,
      };
    }

    const resolvedVictimRawTx =
      victimRawSignedTx ?? this.opts.resolveVictimRawTx?.(wave.victimTxHash);
    const victimRawErr = this.validateVictimRawTx(wave.victimTxHash, resolvedVictimRawTx);
    if (victimRawErr) {
      this.rejectedCount++;
      return {
        channel: "builder",
        mode: this.dryRun ? "dry-run" : "live",
        accepted: false,
        replacementUuid: wave.replacementUuid,
        targetBlock: wave.targetBlock,
        rejectedReason: victimRawErr,
      };
    }

    const beforeSigning = this.nextRevision;
    let sharedNonce: number | undefined;
    let sharedWalletBalance: bigint | undefined;

    if (!this.dryRun) {
      if (!this.wallet || !this.opts.executorAddress || !this.opts.getOwnerNonce) {
        throw new Error("live wave signing requires wallet, executorAddress, and getOwnerNonce");
      }
      this.opts.boundedSession?.assertActive();
      const primarySession = captureBoundedLiveSession({
        wallet: this.wallet.address,
        executor: this.opts.executorAddress,
        chainId: this.opts.chainId ?? 1,
        targetBlock: wave.targetBlock,
        mode: "backrun",
        profitMode: resolveProfitMode(this.opts.profitMode),
      });
      primarySession?.assertActive();
      sharedNonce = await this.opts.getOwnerNonce(this.wallet.address, wave.parentBlockHash);
      if (!this.opts.getOwnerBalanceWei) throw new Error("live wave signing requires a pinned wallet balance");
      sharedWalletBalance = await this.opts.getOwnerBalanceWei(this.wallet.address, wave.parentBlockHash);
      const postNonceHeadErr = wave.checkQuoteValidity?.() ?? this.checkHeadFreshness(
        wave.targetBlock,
        wave.parentBlockHash,
        wave.originHeadNumber,
      );
      if (postNonceHeadErr) {
        this.rejectedCount++;
        return {
          channel: "builder",
          mode: "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: postNonceHeadErr,
        };
      }
    }

    const submitSingleTarget = async (target: BackrunTarget): Promise<BuilderBundleSubmissionResult> => {
      let signedRawTx = "0x";
      let signedSubmissionId: string | undefined;
      let appliedCoinbaseBidWei = target.coinbaseBidWei;
      let appliedNetProfitWei = target.expectedNetProfitWei;
      let targetSession: BoundedLiveSession | null = this.opts.boundedSession ?? null;

      if (!this.dryRun) {
        try {
          this.opts.boundedSession?.assertActive();
          const signed = await signBackrunTarget(wave, target, {
            provider: this.opts.provider,
            wallet: this.wallet!,
            botvmAddress: this.opts.executorAddress!,
            chainId: this.opts.chainId ?? 1,
            profitMode: resolveProfitMode(this.opts.profitMode),
            nonceOverride: sharedNonce!,
            walletBalanceOverride: sharedWalletBalance!,
            evidence: this.opts.evidence,
          });
          signedRawTx = signed.signedBackrunTx;
          signedSubmissionId = signed.submissionId;
          targetSession = signed.liveSession ?? this.opts.boundedSession ?? null;
          appliedCoinbaseBidWei = signed.bidWei;
          appliedNetProfitWei = signed.netWei;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (target.targetBlock > wave.targetBlock && /^bounded-live:target-outside-window$/.test(msg)) {
            this.rejectedCount++;
            this.log(
              "warn",
              `rejected wave=${wave.wave} target=${target.targetBlock}: target_outside_permit_window (${msg})`,
            );
            return {
              channel: "builder",
              mode: "live",
              accepted: false,
              replacementUuid: target.replacementUuid,
              targetBlock: target.targetBlock,
              rejectedReason: "target_outside_permit_window",
            };
          }
          if (/wallet cannot cover/i.test(msg)) {
            this.rejectedCount++;
            this.log(
              "warn",
              `rejected wave=${wave.wave} target=${target.targetBlock}: wallet_gas_reserve_insufficient (${msg})`,
            );
            return {
              channel: "builder",
              mode: "live",
              accepted: false,
              replacementUuid: target.replacementUuid,
              targetBlock: target.targetBlock,
              rejectedReason: "wallet_gas_reserve_insufficient",
            };
          }
          throw err;
        }
      }

      if ((this.cancelledFloorByLogicalKey.get(target.replacementUuid) ?? 0) > beforeSigning) {
        this.rejectedCount++;
        return {
          channel: "builder", mode: this.dryRun ? "dry-run" : "live", accepted: false,
          ...(signedSubmissionId ? { submissionId: signedSubmissionId } : {}),
          replacementUuid: target.replacementUuid, targetBlock: target.targetBlock,
          rejectedReason: "cancelled_before_dequeue",
        };
      }
      const resolvedOriginHeadNumber =
        wave.originHeadNumber ?? (wave.parentBlockHash ? wave.targetBlock - 1 : undefined);
      return this.dispatchBackrunInternal(
        {
          ...(signedSubmissionId ? { submissionId: signedSubmissionId } : {}),
          victimTxHash: wave.victimTxHash,
          victimRawSignedTx: resolvedVictimRawTx,
          signedBackrunRawTx: signedRawTx,
          targetBlock: target.targetBlock,
          replacementUuid: target.replacementUuid,
          ...(wave.parentBlockHash ? { parentBlockHash: wave.parentBlockHash } : {}),
          ...(resolvedOriginHeadNumber !== undefined ? { originHeadNumber: resolvedOriginHeadNumber } : {}),
          ...(victimSource ? { victimSource } : {}),
          ...(wave.prefixTxCount !== undefined ? { prefixTxCount: wave.prefixTxCount } : {}),
          ...(wave.chainedPriorNonce !== undefined ? { chainedPriorNonce: wave.chainedPriorNonce } : {}),
          ...(wave.decisionId ? { decisionId: wave.decisionId } : {}),
          ...(wave.bucket ? { bucket: wave.bucket } : {}),
          expectedGrossProfitWeth: wave.expectedGrossProfitWeth,
          expectedBaseGasCostWei: target.expectedBaseGasCostWei,
          coinbaseBidWei: appliedCoinbaseBidWei,
          expectedNetProfitWei: appliedNetProfitWei,
          gasUsed: target.gasUsed,
          edgeIds: wave.edgeIds,
          amountInWeth: wave.amountInWeth,
          profitToken: wave.profitToken,
          expectedGrossProfitRaw: wave.expectedGrossProfitRaw,
          bribeMode: target.bribeMode,
          wave: wave.wave,
          evalMs: wave.evalMs,
          ...(wave.loweredMode ? { loweredMode: wave.loweredMode } : {}),
          ...(wave.loweredSavedGas !== undefined ? { loweredSavedGas: wave.loweredSavedGas } : {}),
          ...(targetSession ? { liveSession: targetSession } : {}),
        },
        waitForHttp,
        () => wave.checkQuoteValidity?.() ?? dequeueOpts?.dequeueGuard?.() ?? null,
      );
    };

    const targets = backrunTargets(wave, this.targetBlockSpan, this.minNetProfitWei);
    if (targets.length === 1) return submitSingleTarget(wave);
    const results = await Promise.all(targets.map((t) => submitSingleTarget(t)));
    return results[0]!;
  }

  async submitBackrun(req: BackrunBundleSubmissionRequest): Promise<BuilderBundleSubmissionResult> {
    return this.dispatchBackrunInternal(req, true);
  }

  async enqueueBackrun(
    req: BackrunBundleSubmissionRequest,
    dequeueOpts?: BuilderDequeueOptions,
  ): Promise<BuilderBundleSubmissionResult> {
    return this.dispatchBackrunInternal(req, false, dequeueOpts?.dequeueGuard);
  }

  private async dispatchBackrunInternal(
    req: BackrunBundleSubmissionRequest & { readonly submissionId?: string },
    waitForHttp: boolean,
    dequeueGuard?: () => string | null,
  ): Promise<BuilderBundleSubmissionResult> {
    if (this.bundleMode !== "victim-backrun") {
      throw new Error("submitBackrun requires bundleMode=victim-backrun");
    }
    const rejectReason = this.validateEconomicGate(req);
    if (rejectReason) {
      this.rejectedCount++;
      return {
        channel: "builder",
        mode: this.dryRun ? "dry-run" : "live",
        accepted: false,
        ...(req.submissionId ? { submissionId: req.submissionId } : {}),
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
        rejectedReason: rejectReason,
      };
    }

    const submissionId = req.submissionId ?? randomUUID();
    const wireUuid = this.toWireReplacementUuid(req.replacementUuid);
    const revision = ++this.nextRevision;
    const builderNames = this.builders.map((b) => b.name);
    if (this.dryRun) {
      this.dryRunLoggedCount++;
      const backrunDiagId = dryRunBackrunId(req);
      this.activeBundles.set(req.replacementUuid, {
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        submissionId,
        arbTxHash: backrunDiagId,
        revision,
        targetBlock: req.targetBlock,
        ...(req.parentBlockHash ? { parentBlockHash: req.parentBlockHash.toLowerCase() } : {}),
        ...(req.originHeadNumber !== undefined ? { originHeadNumber: req.originHeadNumber } : {}),
        coinbaseBidWei: req.coinbaseBidWei,
        wave: req.wave,
      });
      const bundleOrder: readonly [string, string] = [req.victimTxHash.toLowerCase(), backrunDiagId];
      const revertingTxHashes: readonly string[] = this.allowOurTxRevert ? [backrunDiagId] : [];
      this.dryRunBundles.push(
        Object.freeze({
          channel: "builder",
          mode: "dry-run",
          submissionId,
          victimTxHash: req.victimTxHash.toLowerCase(),
          targetBlock: req.targetBlock,
          replacementUuid: req.replacementUuid,
          bundleOrder,
          revertingTxHashes,
          builders: builderNames,
          bribeMode: req.bribeMode ?? "coinbase-transfer",
          grossProfitWeth: req.expectedGrossProfitWeth,
          baseGasCostWei: req.expectedBaseGasCostWei,
          coinbaseBidWei: req.coinbaseBidWei,
          netProfitWei: req.expectedNetProfitWei,
          gasUsed: req.gasUsed,
          edgeIds: req.edgeIds,
        }),
      );
      this.appendShadowRecord({
        ts: new Date().toISOString(),
        channel: "builder",
        mode: "dry-run",
        submissionId,
        revision,
        ...(req.decisionId ? { decisionId: req.decisionId } : {}),
        ...(req.bucket ? { bucket: req.bucket } : {}),
        victimTxHash: req.victimTxHash,
        targetBlock: req.targetBlock,
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        wave: req.wave,
        bundleOrder,
        txCount: 2,
        revertingTxHashes,
        builders: builderNames,
        profitToken: req.profitToken ?? "WETH",
        bribeMode: req.bribeMode ?? "coinbase-transfer",
        amountInWeth: req.amountInWeth.toString(),
        grossProfitRaw: req.expectedGrossProfitRaw?.toString(),
        grossProfitWeth: req.expectedGrossProfitWeth.toString(),
        baseGasCostWei: req.expectedBaseGasCostWei.toString(),
        coinbaseBidWei: req.coinbaseBidWei.toString(),
        netProfitWei: req.expectedNetProfitWei.toString(),
        gasUsed: req.gasUsed.toString(),
        ...(req.loweredMode ? { loweredMode: req.loweredMode } : {}),
        ...(req.loweredSavedGas !== undefined ? { loweredSavedGas: req.loweredSavedGas.toString() } : {}),
        hops: req.edgeIds.length,
        edgeIds: req.edgeIds,
        evalMs: Math.round(req.evalMs * 100) / 100,
      });
      this.log(
        "info",
        `[DRY-RUN] wave=${req.wave} rev=${revision} target=${req.targetBlock} victim=${req.victimTxHash.slice(0, 14)} ` +
          `builders=${builderNames.join(",")} gross=${ethers.formatEther(req.expectedGrossProfitWeth)} ` +
          `bid=${ethers.formatEther(req.coinbaseBidWei)} net=${ethers.formatEther(req.expectedNetProfitWei)} ETH evalMs=${req.evalMs.toFixed(1)}`,
      );
      return {
        channel: "builder",
        mode: "dry-run",
        accepted: true,
        submissionId,
        queued: false,
        revision,
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        targetBlock: req.targetBlock,
        bundleOrder,
        revertingTxHashes,
      };
    }

    if (!RAW_TX_RE.test(req.signedBackrunRawTx)) {
      this.rejectedCount++;
      return {
        channel: "builder",
        mode: "live",
        accepted: false,
        submissionId,
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        targetBlock: req.targetBlock,
        rejectedReason: "missing_signed_raw_tx",
      };
    }

    const { payload, backrunTxHash } = buildSafeBuilderBundlePayload({
      victimTxHash: req.victimTxHash,
      victimRawSignedTx: req.victimRawSignedTx!,
      signedBackrunRawTx: req.signedBackrunRawTx,
      targetBlock: req.targetBlock,
      replacementUuid: wireUuid,
      allowOurTxRevert: this.allowOurTxRevert,
    });

    const activeSession =
      req.liveSession ??
      this.opts.boundedSession ??
      captureBoundedLiveSession({
        wallet: this.wallet!.address,
        executor: this.opts.executorAddress!,
        chainId: this.opts.chainId ?? 1,
        targetBlock: req.targetBlock,
        mode: "backrun",
        profitMode: resolveProfitMode(this.opts.profitMode),
      });
    activeSession?.assertActive();

    const priorRec = this.activeBundles.get(req.replacementUuid);
    const nextRec: ActiveBundleRecord = {
      replacementUuid: req.replacementUuid,
      wireReplacementUuid: wireUuid,
      submissionId,
      arbTxHash: backrunTxHash,
      revision,
      targetBlock: req.targetBlock,
      ...(req.parentBlockHash ? { parentBlockHash: req.parentBlockHash.toLowerCase() } : {}),
      ...(req.originHeadNumber !== undefined ? { originHeadNumber: req.originHeadNumber } : {}),
      coinbaseBidWei: req.coinbaseBidWei,
      wave: req.wave,
    };
    if (!priorRec || priorRec.targetBlock !== req.targetBlock || req.coinbaseBidWei > priorRec.coinbaseBidWei) {
      this.activeBundles.set(req.replacementUuid, nextRec);
    }

    const t0 = performance.now();
    this.enqueueAcceptedCount++;
    const bundleOrder: readonly [string, string] = [req.victimTxHash.toLowerCase(), backrunTxHash];
    const revertingTxHashes = payload.revertingTxHashes ?? [];
    const endpointPromises = this.builders.map((b) =>
      this.scheduleEndpointDelivery({
        laneKey: `${b.name.toLowerCase()}|${wireUuid}`,
        builder: b,
        logicalKey: req.replacementUuid,
        submissionId,
        wireUuid,
        revision,
        targetBlock: req.targetBlock,
        ...(req.parentBlockHash ? { parentBlockHash: req.parentBlockHash } : {}),
        ...(req.originHeadNumber !== undefined ? { originHeadNumber: req.originHeadNumber } : {}),
        coinbaseBidWei: req.coinbaseBidWei,
        txHash: backrunTxHash,
        payload,
        activeSession,
        edgeIds: req.edgeIds,
        tokenEdges: req.tokenEdges,
        leavesStandingPosition: req.leavesStandingPosition,
        dequeueGuard,
      }),
    );

    const finalizePromise = Promise.all(endpointPromises).then((outcomes): BuilderBundleSubmissionResult => {
      const rttMs = performance.now() - t0;
      const builderResults = outcomes.map((o) => o.result);
      const anyAccepted = builderResults.some((r) => r.accepted);
      const allSuperseded = outcomes.length > 0 && outcomes.every((o) => o.superseded);
      const bundleHash = builderResults.find((r) => r.accepted && r.bundleHash)?.bundleHash;
      const remoteOrderUnknownEndpoints = outcomes
        .filter((o) => o.timedOut)
        .map((o) => o.result.builder);
      const supersededEndpoints = outcomes
        .filter((o) => o.superseded)
        .map((o) => o.result.builder);

      if (builderResults.some((r) => r.sendStartedAtMs !== undefined)) {
        this.wireSentCount++;
      }
      if (!anyAccepted) {
        const cur = this.activeBundles.get(req.replacementUuid);
        if (cur && cur.revision === revision) {
          const floor = this.cancelledFloorByLogicalKey.get(req.replacementUuid) ?? 0;
          if (priorRec && priorRec.wireReplacementUuid === wireUuid && priorRec.revision > floor && priorRec.targetBlock === req.targetBlock) {
            this.activeBundles.set(req.replacementUuid, priorRec);
          } else {
            this.activeBundles.delete(req.replacementUuid);
          }
        }
        if (!allSuperseded) {
          this.rejectedCount++;
        }
      } else {
        this.submittedCount++;
      }

      this.appendShadowRecord({
        ts: new Date().toISOString(),
        channel: "builder",
        mode: "live",
        submissionId,
        revision,
        ...(req.decisionId ? { decisionId: req.decisionId } : {}),
        ...(req.bucket ? { bucket: req.bucket } : {}),
        accepted: anyAccepted,
        ...(bundleHash ? { bundleHash } : {}),
        victimTxHash: req.victimTxHash,
        backrunTxHash,
        targetBlock: req.targetBlock,
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        wave: req.wave,
        bundleOrder,
        txCount: 2,
        revertingTxHashes,
        builders: builderNames,
        ...(remoteOrderUnknownEndpoints.length > 0 ? { remoteOrderUnknownEndpoints } : {}),
        ...(supersededEndpoints.length > 0 ? { supersededEndpoints } : {}),
        builderResults: builderResults.map((r) => ({
          builder: r.builder,
          accepted: r.accepted,
          ...(r.receiptStatus ? { receiptStatus: r.receiptStatus } : {}),
          ...(r.bundleHash ? { bundleHash: r.bundleHash } : {}),
          ...(r.error ? { error: r.error } : {}),
        })),
        profitToken: req.profitToken ?? "WETH",
        bribeMode: req.bribeMode ?? "coinbase-transfer",
        amountInWeth: req.amountInWeth.toString(),
        grossProfitRaw: req.expectedGrossProfitRaw?.toString(),
        grossProfitWeth: req.expectedGrossProfitWeth.toString(),
        baseGasCostWei: req.expectedBaseGasCostWei.toString(),
        coinbaseBidWei: req.coinbaseBidWei.toString(),
        netProfitWei: req.expectedNetProfitWei.toString(),
        gasUsed: req.gasUsed.toString(),
        ...(req.loweredMode ? { loweredMode: req.loweredMode } : {}),
        ...(req.loweredSavedGas !== undefined ? { loweredSavedGas: req.loweredSavedGas.toString() } : {}),
        hops: req.edgeIds.length,
        edgeIds: req.edgeIds,
        rpcRttMs: Math.round(rttMs * 100) / 100,
        evalMs: Math.round(req.evalMs * 100) / 100,
      });
      this.log(
        anyAccepted ? "info" : "warn",
        `[LIVE] ${anyAccepted ? "submitted" : allSuperseded ? "superseded" : "rejected"} wave=${req.wave} rev=${revision} target=${req.targetBlock} ` +
          `accepted=${builderResults.filter((r) => r.accepted).length}/${builderResults.length} ` +
          `profitTok=${(req.profitToken ?? "WETH").slice(0, 10)} mode=${req.bribeMode ?? "coinbase-transfer"} ` +
          `bid=${ethers.formatEther(req.coinbaseBidWei)} net=${ethers.formatEther(req.expectedNetProfitWei)} ETH rtt=${rttMs.toFixed(1)}ms`,
      );

      return {
        channel: "builder",
        mode: "live",
        accepted: anyAccepted,
        submissionId,
        revision,
        ...(bundleHash ? { bundleHash } : {}),
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        targetBlock: req.targetBlock,
        rpcRttMs: rttMs,
        bundleOrder,
        revertingTxHashes,
        builderResults,
        ...(remoteOrderUnknownEndpoints.length > 0 ? { remoteOrderUnknownEndpoints } : {}),
        ...(supersededEndpoints.length > 0 ? { supersededEndpoints } : {}),
        ...(!anyAccepted ? { rejectedReason: allSuperseded ? "superseded_by_newer_revision" : "all_builders_rejected" } : {}),
      };
    });

    if (!waitForHttp) {
      this.trackBackgroundDelivery(finalizePromise);
      return {
        channel: "builder",
        mode: "live",
        accepted: true,
        submissionId,
        queued: true,
        revision,
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        targetBlock: req.targetBlock,
        bundleOrder,
        revertingTxHashes,
      };
    }

    return finalizePromise;
  }

  private assertStateStreamRegionMatches(
    req: Pick<StateStreamBundleSubmissionRequest, "streamName" | "replacementUuid">,
  ): void {
    const sourceStream = req.streamName ?? /^state-stream:([^:]+):/.exec(req.replacementUuid)?.[1];
    if (
      sourceStream &&
      /^titan-eu(?:-\d+)?$/i.test(sourceStream) !== this.builders.some((b) => b.name === "titan-eu")
    ) {
      throw new Error("state-stream source and builder region disagree");
    }
  }

  /**
   * P0-3: Safe same-`innerScript` dynamic `0x17` confirmed-bundle reuse without high-water-mark poisoning.
   * When a confirmed (`accepted` or `dry-run`) `v5-dynamic-0x17` bundle with the identical
   * `innerExecuteCalldataHex` and sufficient `gasLimit` / `maxFeePerGas` is already active for
   * `req.targetBlock`, skip signing / nonce read / HTTP replacement AND synchronously refresh the
   * active record's current dynamic valuation so subsequent better routes compare against live value
   * rather than stale peaks. Unconfirmed `in-flight` / queued `lane.pending` revisions are NEVER
   * reused so expiring `dequeueGuard`s, transient HTTP rejections, and `endpointAcceptedByLane`
   * bid floors cannot silently drop refreshed snapshots.
   */
  private tryReuseDynamicInFlight(
    req: StateStreamBundleSubmissionRequest,
  ): BuilderBundleSubmissionResult | null {
    if (this.bundleMode !== "state-stream-atomic") return null;
    const prior = this.activeStateStreamBundle;
    if (!prior || prior.targetBlock !== req.targetBlock) return null;
    if (
      prior.invalidated ||
      (prior.deliveryState !== "accepted" && prior.deliveryState !== "dry-run")
    ) {
      return null;
    }
    const cancelFloor = this.cancelledFloorByLogicalKey.get(prior.replacementUuid) ?? 0;
    if (prior.revision <= cancelFloor) return null;
    if (prior.sweepMode !== "v5-dynamic-0x17" || req.sweepMode !== "v5-dynamic-0x17") {
      return null;
    }
    if (
      prior.innerExecuteCalldataHex === undefined ||
      req.innerExecuteCalldataHex === undefined ||
      prior.innerExecuteCalldataHex.length <= 2 ||
      prior.innerExecuteCalldataHex.toLowerCase() !== req.innerExecuteCalldataHex.toLowerCase()
    ) {
      return null;
    }
    if (
      req.connectionEpoch !== undefined &&
      prior.connectionEpoch !== undefined &&
      req.connectionEpoch !== prior.connectionEpoch
    ) {
      return null;
    }
    if (
      req.snapshotSeq !== undefined &&
      prior.snapshotSeq !== undefined &&
      req.snapshotSeq < prior.snapshotSeq
    ) {
      return null;
    }
    const reqSignalLower = req.signalId.toLowerCase();
    if (
      req.snapshotSeq !== undefined &&
      prior.snapshotSeq !== undefined &&
      req.snapshotSeq === prior.snapshotSeq &&
      reqSignalLower === prior.signalId &&
      req.wave < prior.wave
    ) {
      return null;
    }
    if (
      req.gasLimit === undefined ||
      prior.gasLimit === undefined ||
      req.gasLimit > prior.gasLimit
    ) {
      return null;
    }
    if (
      req.maxFeePerGas === undefined ||
      prior.maxFeePerGas === undefined ||
      req.maxFeePerGas > prior.maxFeePerGas
    ) {
      return null;
    }
    if (!HASH_RE.test(req.signalId)) return null;
    if (!Number.isSafeInteger(req.targetBlock) || req.targetBlock <= 0) return null;
    if (
      this.checkHeadFreshness(req.targetBlock, req.parentBlockHash, req.originHeadNumber) !== null
    ) {
      return null;
    }
    if (
      this.checkLiveStandingGuard(req.edgeIds, req.tokenEdges, req.leavesStandingPosition) !== null
    ) {
      return null;
    }
    if (req.dequeueGuard && req.dequeueGuard() !== null) {
      return null;
    }
    if (req.expectedGrossProfitWeth <= 0n) return null;
    if (req.coinbaseBidWei <= 0n || req.coinbaseBidWei >= req.expectedGrossProfitWeth) {
      return null;
    }
    const computedNet =
      req.expectedGrossProfitWeth - req.expectedBaseGasCostWei - req.coinbaseBidWei;
    if (computedNet !== req.expectedNetProfitWei || computedNet < this.minNetProfitWei) {
      return null;
    }

    this.activeStateStreamBundle = {
      ...prior,
      signalId: reqSignalLower,
      wave: req.wave,
      ...(req.snapshotSeq !== undefined ? { snapshotSeq: req.snapshotSeq } : {}),
      expectedGrossProfitWeth: req.expectedGrossProfitWeth,
      expectedBaseGasCostWei: req.expectedBaseGasCostWei,
      coinbaseBidWei: req.coinbaseBidWei,
      gasUsed: req.gasUsed,
      ...(req.pinnedVenueDigests !== undefined ? { pinnedVenueDigests: req.pinnedVenueDigests } : {}),
      ...(req.earliestExpiresAtMs !== undefined ? { earliestExpiresAtMs: req.earliestExpiresAtMs } : {}),
    };
    for (const b of this.builders) {
      const laneKey = `${b.name.toLowerCase()}|${prior.wireReplacementUuid}`;
      const prevEp = this.endpointAcceptedByLane.get(laneKey);
      if (prevEp && prevEp.revision === prior.revision && prevEp.targetBlock === prior.targetBlock) {
        this.endpointAcceptedByLane.set(laneKey, {
          ...prevEp,
          coinbaseBidWei: req.coinbaseBidWei,
        });
      }
    }

    this.dynamicReusedCount++;
    this.appendShadowRecord({
      ts: new Date().toISOString(),
      ...((req.streamName ?? prior.streamName) ? { streamName: req.streamName ?? prior.streamName } : {}),
      ...(req.snapshotSeq !== undefined
        ? { snapshotSeq: req.snapshotSeq }
        : prior.snapshotSeq !== undefined
          ? { snapshotSeq: prior.snapshotSeq }
          : {}),
      disposition: "reused_dynamic_in_flight",
      channel: "builder",
      bundleMode: this.bundleMode,
      mode: this.dryRun ? "dry-run" : "live",
      submissionId: prior.submissionId,
      ...(prior.arbTxHash ? { arbTxHash: prior.arbTxHash } : {}),
      revision: prior.revision,
      accepted: true,
      signalId: req.signalId,
      targetBlock: req.targetBlock,
      replacementUuid: prior.replacementUuid,
      wireReplacementUuid: prior.wireReplacementUuid,
      wave: req.wave,
      ...(prior.arbTxHash ? { bundleOrder: [prior.arbTxHash] } : {}),
      txCount: 1,
      revertingTxHashes: [],
      builders: this.builders.map((b) => b.name),
      builderResults: [],
      profitToken: req.profitToken ?? "WETH",
      bribeMode: req.bribeMode ?? "coinbase-transfer",
      amountInWeth: req.amountInWeth.toString(),
      grossProfitRaw: req.expectedGrossProfitRaw?.toString(),
      grossProfitWeth: req.expectedGrossProfitWeth.toString(),
      baseGasCostWei: req.expectedBaseGasCostWei.toString(),
      coinbaseBidWei: req.coinbaseBidWei.toString(),
      netProfitWei: req.expectedNetProfitWei.toString(),
      gasUsed: req.gasUsed.toString(),
      ...(req.loweredMode ? { loweredMode: req.loweredMode } : {}),
      ...(req.loweredSavedGas !== undefined ? { loweredSavedGas: req.loweredSavedGas.toString() } : {}),
      hops: req.edgeIds.length,
      edgeIds: req.edgeIds,
      evalMs: Math.round(req.evalMs * 100) / 100,
    });
    this.recordWaveDisposition({
      streamName: req.streamName ?? prior.streamName,
      ...(req.connectionEpoch !== undefined
        ? { connectionEpoch: req.connectionEpoch }
        : prior.connectionEpoch !== undefined
          ? { connectionEpoch: prior.connectionEpoch }
          : {}),
      snapshotSeq: req.snapshotSeq ?? prior.snapshotSeq,
      targetBlock: req.targetBlock,
      signalId: req.signalId,
      submissionId: prior.submissionId,
      replacementUuid: prior.replacementUuid,
      wave: req.wave,
      revision: prior.revision,
      disposition: "reused_dynamic_in_flight",
    });
    this.log(
      "info",
      `[STATE-STREAM ${this.dryRun ? "DRY-RUN" : "LIVE"}] reused_dynamic_in_flight wave=${req.wave} rev=${prior.revision} ` +
        `target=${req.targetBlock} uuid=${prior.replacementUuid} bid=${ethers.formatEther(req.coinbaseBidWei)} ` +
        `net=${ethers.formatEther(req.expectedNetProfitWei)} ETH`,
    );
    return {
      channel: "builder",
      bundleMode: this.bundleMode,
      mode: this.dryRun ? "dry-run" : "live",
      accepted: true,
      submissionId: prior.submissionId,
      queued: false,
      revision: prior.revision,
      replacementUuid: prior.replacementUuid,
      wireReplacementUuid: prior.wireReplacementUuid,
      targetBlock: req.targetBlock,
    };
  }

  private evaluateStateStreamEconomicGate(req: StateStreamBundleSubmissionRequest): {
    readonly reject: string | null;
    readonly allowNonMonotonicBid: boolean;
    readonly isSameSnapshotUpgrade: boolean;
    readonly isCrossSnapshotReplacement: boolean;
  } {
    const reject = (reason: string) => ({
      reject: reason,
      allowNonMonotonicBid: false,
      isSameSnapshotUpgrade: false,
      isCrossSnapshotReplacement: false,
    });
    if (!HASH_RE.test(req.signalId)) {
      return reject("invalid_signal_id");
    }
    if (!Number.isSafeInteger(req.targetBlock) || req.targetBlock <= 0) {
      return reject("invalid_target_block");
    }
    const headErr = this.checkHeadFreshness(
      req.targetBlock,
      req.parentBlockHash,
      req.originHeadNumber,
    );
    if (headErr) {
      return reject(headErr);
    }
    const standingReject = this.checkLiveStandingGuard(
      req.edgeIds,
      req.tokenEdges,
      req.leavesStandingPosition,
    );
    if (standingReject) {
      return reject(standingReject);
    }
    if (req.expectedGrossProfitWeth <= 0n) {
      return reject("non_positive_gross_profit");
    }
    if (req.coinbaseBidWei < 0n || req.coinbaseBidWei >= req.expectedGrossProfitWeth) {
      return reject("invalid_coinbase_bid");
    }
    const computedNet =
      req.expectedGrossProfitWeth - req.expectedBaseGasCostWei - req.coinbaseBidWei;
    if (computedNet !== req.expectedNetProfitWei || computedNet < this.minNetProfitWei) {
      return reject("net_profit_below_min_threshold");
    }
    const prior = this.activeStateStreamBundle;
    if (prior && prior.targetBlock === req.targetBlock) {
      if (prior.deliveryState === "failed") {
        if (this.bundleMode === "state-stream-atomic") {
          if (
            req.connectionEpoch !== undefined &&
            prior.connectionEpoch !== undefined &&
            req.connectionEpoch < prior.connectionEpoch
          ) {
            return reject("stale_state_stream_snapshot");
          }
          const sameEpoch =
            req.connectionEpoch === undefined ||
            prior.connectionEpoch === undefined ||
            req.connectionEpoch === prior.connectionEpoch;
          if (
            sameEpoch &&
            req.snapshotSeq !== undefined &&
            prior.snapshotSeq !== undefined &&
            req.snapshotSeq < prior.snapshotSeq
          ) {
            return reject("stale_state_stream_snapshot");
          }
        }
        return {
          reject: null,
          allowNonMonotonicBid: true,
          isSameSnapshotUpgrade: false,
          isCrossSnapshotReplacement: false,
        };
      }
      const reqSignalLower = req.signalId.toLowerCase();
      if (this.bundleMode === "public-atomic") {
        if (prior.signalId === reqSignalLower) {
          if (req.coinbaseBidWei <= prior.coinbaseBidWei) {
            return reject("non_improving_replacement_bid");
          }
          return {
            reject: null,
            allowNonMonotonicBid: false,
            isSameSnapshotUpgrade: true,
            isCrossSnapshotReplacement: false,
          };
        }
        const bpsStep = (prior.coinbaseBidWei * this.stateStreamMinBidStepBps + 9_999n) / 10_000n;
        const step = bpsStep > this.stateStreamMinBidStepWei ? bpsStep : this.stateStreamMinBidStepWei;
        const minRequiredBid = prior.coinbaseBidWei + (step > 0n ? step : 1n);
        if (req.coinbaseBidWei < minRequiredBid) {
          return reject("state_stream_bid_below_step_threshold");
        }
        return {
          reject: null,
          allowNonMonotonicBid: false,
          isSameSnapshotUpgrade: false,
          isCrossSnapshotReplacement: true,
        };
      }

      // 1. Strict (connectionEpoch, snapshotSeq, wave) ordering so older waves never overwrite newer frames.
      let epochAdvanced = false;
      if (req.connectionEpoch !== undefined && prior.connectionEpoch !== undefined) {
        if (req.connectionEpoch < prior.connectionEpoch) {
          return reject("stale_state_stream_snapshot");
        }
        if (req.connectionEpoch > prior.connectionEpoch) {
          epochAdvanced = true;
        }
      }
      if (!epochAdvanced && req.snapshotSeq !== undefined && prior.snapshotSeq !== undefined) {
        if (req.snapshotSeq < prior.snapshotSeq) {
          return reject("stale_state_stream_snapshot");
        }
        if (req.snapshotSeq === prior.snapshotSeq) {
          if (prior.invalidated) {
            return reject("stale_state_stream_snapshot");
          }
          if (reqSignalLower === prior.signalId && req.wave < prior.wave) {
            return reject("stale_state_stream_snapshot");
          }
        }
      }

      const dynamicGasOrFeeInsufficient =
        prior.sweepMode === "v5-dynamic-0x17" &&
        req.sweepMode === "v5-dynamic-0x17" &&
        prior.innerExecuteCalldataHex !== undefined &&
        req.innerExecuteCalldataHex !== undefined &&
        prior.innerExecuteCalldataHex.length > 2 &&
        prior.innerExecuteCalldataHex.toLowerCase() === req.innerExecuteCalldataHex.toLowerCase() &&
        ((req.gasLimit !== undefined && prior.gasLimit !== undefined && req.gasLimit > prior.gasLimit) ||
          (req.maxFeePerGas !== undefined && prior.maxFeePerGas !== undefined && req.maxFeePerGas > prior.maxFeePerGas));

      // 2. Same-snapshot optimization upgrade (strictly higher bid, or equal bid + materially lower gas).
      if (!epochAdvanced && prior.signalId === reqSignalLower) {
        if (prior.invalidated) {
          return reject("stale_state_stream_snapshot");
        }
        const bidImproved = req.coinbaseBidWei > prior.coinbaseBidWei;
        const baseGasSaved =
          prior.expectedBaseGasCostWei > req.expectedBaseGasCostWei
            ? prior.expectedBaseGasCostWei - req.expectedBaseGasCostWei
            : 0n;
        const gasReducedMaterially =
          req.coinbaseBidWei === prior.coinbaseBidWei &&
          req.gasUsed < prior.gasUsed &&
          req.expectedBaseGasCostWei <= prior.expectedBaseGasCostWei &&
          (baseGasSaved >= this.stateStreamMinBidStepWei ||
            (prior.gasUsed - req.gasUsed) * 100n >= prior.gasUsed * 5n);
        if (!bidImproved && !gasReducedMaterially && !dynamicGasOrFeeInsufficient) {
          return reject("non_improving_replacement_bid");
        }
        if (prior.sameSnapshotUpgrades >= this.stateStreamMaxSameSnapshotUpgrades) {
          return reject("state_stream_same_snapshot_upgrade_limit");
        }
        return {
          reject: null,
          allowNonMonotonicBid: !bidImproved,
          isSameSnapshotUpgrade: true,
          isCrossSnapshotReplacement: false,
        };
      }

      // 3. Different snapshot on the same targetBlock: separate authoritative invalidation from candidate ranking.
      if (prior.invalidated || epochAdvanced) {
        // Explicit withdrawal, expiry, disconnect, or epoch reset invalidated the prior bundle;
        // permit the next fresh valid candidate without inheriting the stale high-water bid.
        return {
          reject: null,
          allowNonMonotonicBid: true,
          isSameSnapshotUpgrade: false,
          isCrossSnapshotReplacement: true,
        };
      }

      if (prior.blockReplacementCount >= this.stateStreamMaxReplacementsPerBlock) {
        return reject("state_stream_replacement_cap_reached");
      }

      if (dynamicGasOrFeeInsufficient) {
        return {
          reject: null,
          allowNonMonotonicBid: true,
          isSameSnapshotUpgrade: false,
          isCrossSnapshotReplacement: true,
        };
      }

      const bpsStep = (prior.coinbaseBidWei * this.stateStreamMinBidStepBps + 9_999n) / 10_000n;
      const rawStep = bpsStep > this.stateStreamMinBidStepWei ? bpsStep : this.stateStreamMinBidStepWei;
      const step = rawStep > 0n ? rawStep : 1n;

      const pinnedKeys = prior.pinnedVenueDigests ? Object.keys(prior.pinnedVenueDigests) : [];
      const priorPinnedVenueMutated =
        pinnedKeys.length > 0 &&
        req.currentVenueDigests !== undefined &&
        pinnedKeys.some((vk) => req.currentVenueDigests![vk] !== prior.pinnedVenueDigests![vk]);

      if (!priorPinnedVenueMutated) {
        // Prior pinned venue(s) did not change (or validity is unknown -> fail-safe):
        // protect the still-valid prior bundle with competitive upward +step policy.
        if (req.coinbaseBidWei < prior.coinbaseBidWei + step) {
          return reject("state_stream_bid_below_step_threshold");
        }
        return {
          reject: null,
          allowNonMonotonicBid: false,
          isSameSnapshotUpgrade: false,
          isCrossSnapshotReplacement: true,
        };
      }

      // Prior pinned venue(s) affirmatively mutated in this stream's stateDiff:
      // protect against unverified cross-route downward reprices (where the prior winning route
      // was crowded out by `seat_cap` and a lower-bid unrelated route attempts to overwrite it).
      if (
        req.coinbaseBidWei < prior.coinbaseBidWei &&
        req.priorIncumbentReevaluated === false &&
        prior.edgeIds.length >= 2 &&
        req.edgeIds.length >= 2 &&
        canonicalCycleRouteKey(req.edgeIds) !== canonicalCycleRouteKey(prior.edgeIds)
      ) {
        return reject("state_stream_cross_route_reprice_unverified");
      }
      // Allow upward +step, verified downward reprice (or unaffordable prior bid), or material gas cut.
      const maxAffordableNewBid =
        req.expectedGrossProfitWeth - req.expectedBaseGasCostWei - this.minNetProfitWei;
      const upwardStep = req.coinbaseBidWei >= prior.coinbaseBidWei + step;
      const downwardReprice =
        req.coinbaseBidWei + step <= prior.coinbaseBidWei ||
        maxAffordableNewBid < prior.coinbaseBidWei;
      const baseGasSaved =
        prior.expectedBaseGasCostWei > req.expectedBaseGasCostWei
          ? prior.expectedBaseGasCostWei - req.expectedBaseGasCostWei
          : 0n;
      const gasUpgrade =
        req.coinbaseBidWei >= prior.coinbaseBidWei &&
        req.gasUsed < prior.gasUsed &&
        req.expectedBaseGasCostWei <= prior.expectedBaseGasCostWei &&
        (baseGasSaved >= step || (prior.gasUsed - req.gasUsed) * 100n >= prior.gasUsed * 5n);
      if (!upwardStep && !downwardReprice && !gasUpgrade) {
        return reject("state_stream_bid_below_step_threshold");
      }
      return {
        reject: null,
        allowNonMonotonicBid: req.coinbaseBidWei <= prior.coinbaseBidWei,
        isSameSnapshotUpgrade: false,
        isCrossSnapshotReplacement: true,
      };
    }
    return {
      reject: null,
      allowNonMonotonicBid: false,
      isSameSnapshotUpgrade: false,
      isCrossSnapshotReplacement: false,
    };
  }

  private validateStateStreamEconomicGate(req: StateStreamBundleSubmissionRequest): string | null {
    return this.evaluateStateStreamEconomicGate(req).reject;
  }

  /**
   * Signs and submits a strictly atomic 1-tx `[ourSignedArbTx]` bundle for `builder-state-stream`.
   * Reuses deterministic `replacementUuid` per block with same-signal strict upgrade / cross-signal bid-step.
   */
  async submitStateStreamWave(
    wave: BackrunEvaluatedWave,
    dequeueOpts?: BuilderDequeueOptions,
  ): Promise<BuilderBundleSubmissionResult> {
    return this.dispatchStateStreamWaveInternal(wave, true, dequeueOpts);
  }

  /**
   * Synchronously validates and locally signs the 1-tx state-stream wave, then enqueues HTTP delivery
   * onto per-endpoint single-flight replacement lanes without blocking the next WS frame on HTTP RTT.
   */
  async enqueueStateStreamWave(
    wave: BackrunEvaluatedWave,
    dequeueOpts?: BuilderDequeueOptions,
  ): Promise<BuilderBundleSubmissionResult> {
    return this.dispatchStateStreamWaveInternal(wave, false, dequeueOpts);
  }

  private async dispatchStateStreamWaveInternal(
    wave: BackrunEvaluatedWave,
    waitForHttp: boolean,
    dequeueOpts?: BuilderDequeueOptions,
  ): Promise<BuilderBundleSubmissionResult> {
    if (this.bundleMode === "victim-backrun") {
      throw new Error("submitStateStreamWave requires bundleMode=state-stream-atomic");
    }
    if (this.bundleMode === "public-atomic") {
      if (wave.victimSource !== "public-atomic" || wave.prefixTxCount !== 0 || !wave.checkQuoteValidity ||
          wave.replacementUuid !== `public-atomic:${wave.targetBlock}` || dequeueOpts?.streamName) {
        throw new Error("invalid public atomic wave");
      }
      const guard = dequeueOpts?.dequeueGuard;
      const check = () => wave.checkQuoteValidity!() ?? guard?.() ?? null;
      dequeueOpts = { ...dequeueOpts, dequeueGuard: check };
    } else if (wave.victimSource === "public-atomic") {
      throw new Error("public atomic wave requires isolated executor");
    }
    const beforeSigning = this.nextRevision;
    if (!this.dryRun || this.bundleMode === "public-atomic") {
      const standingReject = this.checkLiveStandingGuard(wave.edgeIds);
      if (standingReject) {
        this.rejectedCount++;
        this.recordWaveDisposition({
          streamName: dequeueOpts?.streamName,
          ...(dequeueOpts?.connectionEpoch !== undefined ? { connectionEpoch: dequeueOpts.connectionEpoch } : {}),
          snapshotSeq: dequeueOpts?.snapshotSeq,
          targetBlock: wave.targetBlock,
          signalId: wave.victimTxHash,
          replacementUuid: wave.replacementUuid,
          wave: wave.wave,
          disposition: "dropped_standing_guard",
          reason: standingReject,
        });
        return {
          channel: "builder",
          bundleMode: this.bundleMode,
          mode: this.dryRun ? "dry-run" : "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: standingReject,
        };
      }
      const preSignGuard = dequeueOpts?.dequeueGuard?.() ?? null;
      if (preSignGuard !== null) {
        this.rejectedCount++;
        this.recordWaveDisposition({
          streamName: dequeueOpts?.streamName,
          ...(dequeueOpts?.connectionEpoch !== undefined ? { connectionEpoch: dequeueOpts.connectionEpoch } : {}),
          snapshotSeq: dequeueOpts?.snapshotSeq,
          targetBlock: wave.targetBlock,
          signalId: wave.victimTxHash,
          replacementUuid: wave.replacementUuid,
          wave: wave.wave,
          disposition: this.classifyGuardDisposition(preSignGuard),
          reason: preSignGuard,
        });
        return {
          channel: "builder",
          bundleMode: this.bundleMode,
          mode: this.dryRun ? "dry-run" : "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: preSignGuard,
        };
      }
    }

    const innerExecuteCalldataHex = wave.executeCalldataHex
      ? wave.executeCalldataHex.toLowerCase()
      : undefined;
    const sweepMode = (wave as { sweepMode?: string }).sweepMode;
    const gasLimit =
      wave.wethPayment?.gasLimit ??
      (typeof wave.gasUsed === "bigint" ? (wave.gasUsed * 13n + 9n) / 10n : undefined);
    const maxFeePerGas =
      typeof wave.nextBaseFeePerGas === "bigint"
        ? wave.nextBaseFeePerGas + (wave.maxPriorityFeePerGas ?? 0n)
        : undefined;

    let signedRawTx = "0x";
    let signedSubmissionId: string | undefined;
    let appliedCoinbaseBidWei = wave.coinbaseBidWei;
    let appliedNetProfitWei = wave.expectedNetProfitWei;
    let activeSession: BoundedLiveSession | null = this.opts.boundedSession ?? null;

    if (!this.dryRun) {
      if (!this.wallet || !this.opts.executorAddress || !this.opts.getOwnerNonce) {
        throw new Error("live state-stream signing requires wallet, executorAddress, and getOwnerNonce");
      }
      const preGateReq: StateStreamBundleSubmissionRequest = {
        signalId: wave.victimTxHash,
        signedArbRawTx: "0x",
        targetBlock: wave.targetBlock,
        replacementUuid: wave.replacementUuid,
        ...(wave.parentBlockHash ? { parentBlockHash: wave.parentBlockHash } : {}),
        ...(wave.originHeadNumber !== undefined ? { originHeadNumber: wave.originHeadNumber } : {}),
        expectedGrossProfitWeth: wave.expectedGrossProfitWeth,
        expectedBaseGasCostWei: wave.expectedBaseGasCostWei,
        coinbaseBidWei: wave.coinbaseBidWei,
        expectedNetProfitWei: wave.expectedNetProfitWei,
        gasUsed: wave.gasUsed,
        edgeIds: wave.edgeIds,
        amountInWeth: wave.amountInWeth,
        profitToken: wave.profitToken,
        expectedGrossProfitRaw: wave.expectedGrossProfitRaw,
        bribeMode: wave.bribeMode,
        ...(sweepMode !== undefined ? { sweepMode } : {}),
        ...(innerExecuteCalldataHex !== undefined ? { innerExecuteCalldataHex } : {}),
        ...(gasLimit !== undefined ? { gasLimit } : {}),
        ...(maxFeePerGas !== undefined ? { maxFeePerGas } : {}),
        ...(dequeueOpts?.dequeueGuard ? { dequeueGuard: dequeueOpts.dequeueGuard } : {}),
        ...(dequeueOpts?.streamName ? { streamName: dequeueOpts.streamName } : {}),
        ...(dequeueOpts?.connectionEpoch !== undefined ? { connectionEpoch: dequeueOpts.connectionEpoch } : {}),
        ...(dequeueOpts?.snapshotSeq !== undefined ? { snapshotSeq: dequeueOpts.snapshotSeq } : {}),
        ...(dequeueOpts?.earliestExpiresAtMs !== undefined ? { earliestExpiresAtMs: dequeueOpts.earliestExpiresAtMs } : {}),
        ...(dequeueOpts?.pinnedVenueDigests ? { pinnedVenueDigests: dequeueOpts.pinnedVenueDigests } : {}),
        ...(dequeueOpts?.currentVenueDigests ? { currentVenueDigests: dequeueOpts.currentVenueDigests } : {}),
        ...(wave.priorIncumbentReevaluated !== undefined
          ? { priorIncumbentReevaluated: wave.priorIncumbentReevaluated }
          : {}),
        wave: wave.wave,
        evalMs: wave.evalMs,
      };
      if (this.bundleMode === "state-stream-atomic") {
        this.assertStateStreamRegionMatches(preGateReq);
      }
      // P0-3: Check dynamic 0x17 in-flight reuse BEFORE signing / RPC nonce read.
      const reused = this.tryReuseDynamicInFlight(preGateReq);
      if (reused) {
        return reused;
      }
      // Check bid-step BEFORE signing / hitting RPC nonce.
      const preGateReject = this.validateStateStreamEconomicGate(preGateReq);
      if (preGateReject) {
        this.rejectedCount++;
        this.recordWaveDisposition({
          streamName: dequeueOpts?.streamName,
          ...(dequeueOpts?.connectionEpoch !== undefined ? { connectionEpoch: dequeueOpts.connectionEpoch } : {}),
          snapshotSeq: dequeueOpts?.snapshotSeq,
          targetBlock: wave.targetBlock,
          signalId: wave.victimTxHash,
          replacementUuid: wave.replacementUuid,
          wave: wave.wave,
          disposition: this.classifyStateStreamGateDisposition(preGateReject),
          reason: preGateReject,
        });
        return {
          channel: "builder",
          bundleMode: this.bundleMode,
          mode: "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: preGateReject,
        };
      }

      this.opts.boundedSession?.assertActive();
      const primarySession = captureBoundedLiveSession({
        wallet: this.wallet.address,
        executor: this.opts.executorAddress,
        chainId: this.opts.chainId ?? 1,
        targetBlock: wave.targetBlock,
        mode: "backrun",
        profitMode: resolveProfitMode(this.opts.profitMode),
      });
      primarySession?.assertActive();
      const nonce = await this.opts.getOwnerNonce(this.wallet.address, wave.parentBlockHash);
      if (!this.opts.getOwnerBalanceWei) throw new Error("live wave signing requires a pinned wallet balance");
      const walletBalance = await this.opts.getOwnerBalanceWei(this.wallet.address, wave.parentBlockHash);
      const postNonceHeadErr =
        this.checkHeadFreshness(wave.targetBlock, wave.parentBlockHash, wave.originHeadNumber) ??
        dequeueOpts?.dequeueGuard?.() ??
        null;
      if (postNonceHeadErr) {
        this.rejectedCount++;
        this.recordWaveDisposition({
          streamName: dequeueOpts?.streamName,
          ...(dequeueOpts?.connectionEpoch !== undefined ? { connectionEpoch: dequeueOpts.connectionEpoch } : {}),
          snapshotSeq: dequeueOpts?.snapshotSeq,
          targetBlock: wave.targetBlock,
          signalId: wave.victimTxHash,
          replacementUuid: wave.replacementUuid,
          wave: wave.wave,
          disposition: this.classifyGuardDisposition(postNonceHeadErr),
          reason: postNonceHeadErr,
        });
        return {
          channel: "builder",
          bundleMode: this.bundleMode,
          mode: "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: postNonceHeadErr,
        };
      }

      try {
        this.opts.boundedSession?.assertActive();
        const signed = await signBackrunTarget(wave, wave, {
          provider: this.opts.provider,
          wallet: this.wallet,
          botvmAddress: this.opts.executorAddress,
          chainId: this.opts.chainId ?? 1,
          profitMode: resolveProfitMode(this.opts.profitMode),
          nonceOverride: nonce,
          walletBalanceOverride: walletBalance,
          evidence: this.opts.evidence,
        });
        signedRawTx = signed.signedBackrunTx;
        signedSubmissionId = signed.submissionId;
        activeSession = signed.liveSession ?? primarySession ?? this.opts.boundedSession ?? null;
        appliedCoinbaseBidWei = signed.bidWei;
        appliedNetProfitWei = signed.netWei;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/wallet cannot cover/i.test(msg)) {
          this.rejectedCount++;
          this.recordWaveDisposition({
            streamName: dequeueOpts?.streamName,
            ...(dequeueOpts?.connectionEpoch !== undefined ? { connectionEpoch: dequeueOpts.connectionEpoch } : {}),
            snapshotSeq: dequeueOpts?.snapshotSeq,
            targetBlock: wave.targetBlock,
            signalId: wave.victimTxHash,
            replacementUuid: wave.replacementUuid,
            wave: wave.wave,
            disposition: "dropped_wallet_reserve",
            reason: "wallet_gas_reserve_insufficient",
          });
          this.log(
            "warn",
            `rejected state-stream target=${wave.targetBlock}: wallet_gas_reserve_insufficient (${msg})`,
          );
          return {
            channel: "builder",
            bundleMode: this.bundleMode,
            mode: "live",
            accepted: false,
            replacementUuid: wave.replacementUuid,
            targetBlock: wave.targetBlock,
            rejectedReason: "wallet_gas_reserve_insufficient",
          };
        }
        if (/^bounded-live:/i.test(msg)) {
          this.rejectedCount++;
          this.recordWaveDisposition({
            streamName: dequeueOpts?.streamName,
            ...(dequeueOpts?.connectionEpoch !== undefined ? { connectionEpoch: dequeueOpts.connectionEpoch } : {}),
            snapshotSeq: dequeueOpts?.snapshotSeq,
            targetBlock: wave.targetBlock,
            signalId: wave.victimTxHash,
            replacementUuid: wave.replacementUuid,
            wave: wave.wave,
            disposition: "dropped_permit_inactive",
            reason: msg,
          });
        }
        throw err;
      }

      const postSignGuard = (this.cancelledFloorByLogicalKey.get(wave.replacementUuid) ?? 0) > beforeSigning
        ? "cancelled_before_dequeue" : dequeueOpts?.dequeueGuard?.() ?? null;
      if (postSignGuard !== null) {
        this.rejectedCount++;
        this.recordWaveDisposition({
          streamName: dequeueOpts?.streamName,
          ...(dequeueOpts?.connectionEpoch !== undefined ? { connectionEpoch: dequeueOpts.connectionEpoch } : {}),
          snapshotSeq: dequeueOpts?.snapshotSeq,
          targetBlock: wave.targetBlock,
          signalId: wave.victimTxHash,
          ...(signedSubmissionId ? { submissionId: signedSubmissionId } : {}),
          replacementUuid: wave.replacementUuid,
          wave: wave.wave,
          disposition: this.classifyGuardDisposition(postSignGuard),
          reason: postSignGuard,
        });
        return {
          channel: "builder",
          bundleMode: this.bundleMode,
          mode: "live",
          accepted: false,
          ...(signedSubmissionId ? { submissionId: signedSubmissionId } : {}),
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: postSignGuard,
        };
      }
    }

    return this.dispatchStateStreamBundleInternal(
      {
        signalId: wave.victimTxHash,
        ...(signedSubmissionId ? { submissionId: signedSubmissionId } : {}),
        signedArbRawTx: signedRawTx,
        targetBlock: wave.targetBlock,
        replacementUuid: wave.replacementUuid,
        ...(wave.parentBlockHash ? { parentBlockHash: wave.parentBlockHash } : {}),
        ...(wave.originHeadNumber !== undefined ? { originHeadNumber: wave.originHeadNumber } : {}),
        expectedGrossProfitWeth: wave.expectedGrossProfitWeth,
        expectedBaseGasCostWei: wave.expectedBaseGasCostWei,
        coinbaseBidWei: appliedCoinbaseBidWei,
        expectedNetProfitWei: appliedNetProfitWei,
        gasUsed: wave.gasUsed,
        edgeIds: wave.edgeIds,
        amountInWeth: wave.amountInWeth,
        profitToken: wave.profitToken,
        expectedGrossProfitRaw: wave.expectedGrossProfitRaw,
        bribeMode: wave.bribeMode,
        wave: wave.wave,
        evalMs: wave.evalMs,
        ...(wave.loweredMode ? { loweredMode: wave.loweredMode } : {}),
        ...(wave.loweredSavedGas !== undefined ? { loweredSavedGas: wave.loweredSavedGas } : {}),
        ...(sweepMode !== undefined ? { sweepMode } : {}),
        ...(innerExecuteCalldataHex !== undefined ? { innerExecuteCalldataHex } : {}),
        ...(gasLimit !== undefined ? { gasLimit } : {}),
        ...(maxFeePerGas !== undefined ? { maxFeePerGas } : {}),
        ...(activeSession ? { liveSession: activeSession } : {}),
        ...(dequeueOpts?.dequeueGuard ? { dequeueGuard: dequeueOpts.dequeueGuard } : {}),
        ...(dequeueOpts?.streamName ? { streamName: dequeueOpts.streamName } : {}),
        ...(dequeueOpts?.connectionEpoch !== undefined ? { connectionEpoch: dequeueOpts.connectionEpoch } : {}),
        ...(dequeueOpts?.snapshotSeq !== undefined ? { snapshotSeq: dequeueOpts.snapshotSeq } : {}),
        ...(dequeueOpts?.earliestExpiresAtMs !== undefined ? { earliestExpiresAtMs: dequeueOpts.earliestExpiresAtMs } : {}),
        ...(dequeueOpts?.pinnedVenueDigests ? { pinnedVenueDigests: dequeueOpts.pinnedVenueDigests } : {}),
        ...(dequeueOpts?.currentVenueDigests ? { currentVenueDigests: dequeueOpts.currentVenueDigests } : {}),
        ...(wave.priorIncumbentReevaluated !== undefined
          ? { priorIncumbentReevaluated: wave.priorIncumbentReevaluated }
          : {}),
      },
      waitForHttp,
      this.bundleMode === "public-atomic",
    );
  }

  async submitStateStreamBundle(
    req: StateStreamBundleSubmissionRequest,
  ): Promise<BuilderBundleSubmissionResult> {
    return this.dispatchStateStreamBundleInternal(req, true);
  }

  async enqueueStateStreamBundle(
    req: StateStreamBundleSubmissionRequest,
  ): Promise<BuilderBundleSubmissionResult> {
    return this.dispatchStateStreamBundleInternal(req, false);
  }

  private async dispatchStateStreamBundleInternal(
    req: StateStreamBundleSubmissionRequest,
    waitForHttp: boolean,
    evaluatedPublic = false,
  ): Promise<BuilderBundleSubmissionResult> {
    if (this.bundleMode !== "state-stream-atomic" && !evaluatedPublic) {
      throw new Error("submitStateStreamBundle requires bundleMode=state-stream-atomic");
    }
    this.assertStateStreamRegionMatches(req);
    const reused = this.tryReuseDynamicInFlight(req);
    if (reused) {
      return reused;
    }
    const gate = this.evaluateStateStreamEconomicGate(req);
    const rejectReason = gate.reject;
    if (rejectReason) {
      this.rejectedCount++;
      this.recordWaveDisposition({
        streamName: req.streamName,
        ...(req.connectionEpoch !== undefined ? { connectionEpoch: req.connectionEpoch } : {}),
        snapshotSeq: req.snapshotSeq,
        targetBlock: req.targetBlock,
        signalId: req.signalId,
        ...(req.submissionId ? { submissionId: req.submissionId } : {}),
        replacementUuid: req.replacementUuid,
        wave: req.wave,
        disposition: this.classifyStateStreamGateDisposition(rejectReason),
        reason: rejectReason,
      });
      return {
        channel: "builder",
        bundleMode: this.bundleMode,
        mode: this.dryRun ? "dry-run" : "live",
        accepted: false,
        ...(req.submissionId ? { submissionId: req.submissionId } : {}),
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
        rejectedReason: rejectReason,
      };
    }

    const submissionId = req.submissionId ?? randomUUID();
    const priorRec = this.activeStateStreamBundle;
    const sameBlockPrior = priorRec && priorRec.targetBlock === req.targetBlock ? priorRec : null;
    const nextSameSnapshotUpgrades =
      gate.isSameSnapshotUpgrade && sameBlockPrior ? sameBlockPrior.sameSnapshotUpgrades + 1 : 0;
    const nextBlockReplacementCount = sameBlockPrior
      ? sameBlockPrior.blockReplacementCount + (gate.isCrossSnapshotReplacement ? 1 : 0)
      : 0;
    const wireUuid = this.toWireReplacementUuid(req.replacementUuid);
    const revision = ++this.nextRevision;
    const builderNames = this.builders.map((b) => b.name);
    const buildActiveRecord = (
      deliveryState: ActiveStateStreamRecord["deliveryState"],
      arbTxHash?: string,
    ): ActiveStateStreamRecord => ({
      signalId: req.signalId.toLowerCase(),
      submissionId,
      ...(arbTxHash ? { arbTxHash } : {}),
      ...(req.streamName ? { streamName: req.streamName } : {}),
      ...(req.connectionEpoch !== undefined ? { connectionEpoch: req.connectionEpoch } : {}),
      ...(req.snapshotSeq !== undefined ? { snapshotSeq: req.snapshotSeq } : {}),
      wave: req.wave,
      revision,
      targetBlock: req.targetBlock,
      ...(req.parentBlockHash ? { parentBlockHash: req.parentBlockHash.toLowerCase() } : {}),
      ...(req.originHeadNumber !== undefined ? { originHeadNumber: req.originHeadNumber } : {}),
      replacementUuid: req.replacementUuid,
      wireReplacementUuid: wireUuid,
      ...(req.sweepMode !== undefined ? { sweepMode: req.sweepMode } : {}),
      ...(req.innerExecuteCalldataHex !== undefined
        ? { innerExecuteCalldataHex: req.innerExecuteCalldataHex.toLowerCase() }
        : {}),
      ...(req.gasLimit !== undefined ? { gasLimit: req.gasLimit } : {}),
      ...(req.maxFeePerGas !== undefined ? { maxFeePerGas: req.maxFeePerGas } : {}),
      expectedGrossProfitWeth: req.expectedGrossProfitWeth,
      expectedBaseGasCostWei: req.expectedBaseGasCostWei,
      coinbaseBidWei: req.coinbaseBidWei,
      gasUsed: req.gasUsed,
      ...(req.earliestExpiresAtMs !== undefined ? { earliestExpiresAtMs: req.earliestExpiresAtMs } : {}),
      edgeIds: req.edgeIds,
      ...(req.pinnedVenueDigests ? { pinnedVenueDigests: req.pinnedVenueDigests } : {}),
      sameSnapshotUpgrades: nextSameSnapshotUpgrades,
      blockReplacementCount: nextBlockReplacementCount,
      invalidated: false,
      deliveryState,
    });
    if (this.dryRun) {
      this.dryRunLoggedCount++;
      const arbDiagId = dryRunStateStreamArbId(req);
      this.activeStateStreamBundle = buildActiveRecord("dry-run", arbDiagId);
      const bundleOrder: readonly [string] = [arbDiagId];
      const revertingTxHashes: readonly string[] = [];
      this.dryRunBundles.push(
        Object.freeze({
          channel: "builder",
          bundleMode: this.bundleMode,
          mode: "dry-run",
          submissionId,
          victimTxHash: req.signalId.toLowerCase(),
          targetBlock: req.targetBlock,
          replacementUuid: req.replacementUuid,
          bundleOrder,
          revertingTxHashes,
          builders: builderNames,
          bribeMode: req.bribeMode ?? "coinbase-transfer",
          grossProfitWeth: req.expectedGrossProfitWeth,
          baseGasCostWei: req.expectedBaseGasCostWei,
          coinbaseBidWei: req.coinbaseBidWei,
          netProfitWei: req.expectedNetProfitWei,
          gasUsed: req.gasUsed,
          edgeIds: req.edgeIds,
        }),
      );
      this.appendShadowRecord({
        ts: new Date().toISOString(),
        ...(req.streamName ? { streamName: req.streamName } : {}),
        ...(req.snapshotSeq !== undefined ? { snapshotSeq: req.snapshotSeq } : {}),
        disposition: "dry_run_logged",
        accepted: true,
        channel: "builder",
        bundleMode: this.bundleMode,
        mode: "dry-run",
        submissionId,
        arbTxHash: arbDiagId,
        revision,
        signalId: req.signalId,
        targetBlock: req.targetBlock,
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        wave: req.wave,
        bundleOrder,
        txCount: 1,
        revertingTxHashes,
        builders: builderNames,
        profitToken: req.profitToken ?? "WETH",
        bribeMode: req.bribeMode ?? "coinbase-transfer",
        amountInWeth: req.amountInWeth.toString(),
        grossProfitRaw: req.expectedGrossProfitRaw?.toString(),
        grossProfitWeth: req.expectedGrossProfitWeth.toString(),
        baseGasCostWei: req.expectedBaseGasCostWei.toString(),
        coinbaseBidWei: req.coinbaseBidWei.toString(),
        netProfitWei: req.expectedNetProfitWei.toString(),
        gasUsed: req.gasUsed.toString(),
        ...(req.loweredMode ? { loweredMode: req.loweredMode } : {}),
        ...(req.loweredSavedGas !== undefined ? { loweredSavedGas: req.loweredSavedGas.toString() } : {}),
        hops: req.edgeIds.length,
        edgeIds: req.edgeIds,
        evalMs: Math.round(req.evalMs * 100) / 100,
      });
      this.recordWaveDisposition({
        streamName: req.streamName,
        ...(req.connectionEpoch !== undefined ? { connectionEpoch: req.connectionEpoch } : {}),
        snapshotSeq: req.snapshotSeq,
        targetBlock: req.targetBlock,
        signalId: req.signalId,
        submissionId,
        replacementUuid: req.replacementUuid,
        wave: req.wave,
        revision,
        disposition: "dry_run_logged",
        acceptedBuilders: 0,
        totalBuilders: builderNames.length,
      });
      this.log(
        "info",
        `[STATE-STREAM DRY-RUN] wave=${req.wave} rev=${revision} target=${req.targetBlock} uuid=${req.replacementUuid} ` +
          `builders=${builderNames.join(",")} gross=${ethers.formatEther(req.expectedGrossProfitWeth)} ` +
          `bid=${ethers.formatEther(req.coinbaseBidWei)} net=${ethers.formatEther(req.expectedNetProfitWei)} ETH evalMs=${req.evalMs.toFixed(1)}`,
      );
      return {
        channel: "builder",
        bundleMode: this.bundleMode,
        mode: "dry-run",
        accepted: true,
        submissionId,
        queued: false,
        revision,
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        targetBlock: req.targetBlock,
        bundleOrder,
        revertingTxHashes,
      };
    }

    if (!RAW_TX_RE.test(req.signedArbRawTx)) {
      this.rejectedCount++;
      return {
        channel: "builder",
        bundleMode: this.bundleMode,
        mode: "live",
        accepted: false,
        submissionId,
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        targetBlock: req.targetBlock,
        rejectedReason: "missing_signed_raw_tx",
      };
    }

    const { payload, arbTxHash } = buildSafeStateStreamBundlePayload({
      signedArbRawTx: req.signedArbRawTx,
      targetBlock: req.targetBlock,
      replacementUuid: wireUuid,
    });

    const activeSession =
      req.liveSession ??
      this.opts.boundedSession ??
      captureBoundedLiveSession({
        wallet: this.wallet!.address,
        executor: this.opts.executorAddress!,
        chainId: this.opts.chainId ?? 1,
        targetBlock: req.targetBlock,
        mode: "backrun",
        profitMode: resolveProfitMode(this.opts.profitMode),
      });
    activeSession?.assertActive();

    const nextRec = buildActiveRecord("in-flight", arbTxHash);
    this.activeStateStreamBundle = nextRec;

    const enqueuedAtMs = Date.now();
    const t0 = performance.now();
    this.enqueueAcceptedCount++;
    const bundleOrder: readonly [string] = [arbTxHash];
    const revertingTxHashes: readonly string[] = [];
    const endpointPromises = this.builders.map((b) =>
      this.scheduleEndpointDelivery({
        laneKey: `${b.name.toLowerCase()}|${wireUuid}`,
        builder: b,
        logicalKey: req.replacementUuid,
        submissionId,
        wireUuid,
        revision,
        targetBlock: req.targetBlock,
        ...(req.parentBlockHash ? { parentBlockHash: req.parentBlockHash } : {}),
        ...(req.originHeadNumber !== undefined ? { originHeadNumber: req.originHeadNumber } : {}),
        coinbaseBidWei: req.coinbaseBidWei,
        ...(gate.allowNonMonotonicBid ? { allowNonMonotonicBid: true } : {}),
        txHash: arbTxHash,
        payload,
        activeSession,
        edgeIds: req.edgeIds,
        tokenEdges: req.tokenEdges,
        leavesStandingPosition: req.leavesStandingPosition,
        dequeueGuard: req.dequeueGuard,
      }),
    );

    const finalizePromise = Promise.all(endpointPromises).then((outcomes): BuilderBundleSubmissionResult => {
      const rttMs = performance.now() - t0;
      const builderResults = outcomes.map((o) => o.result);
      const anyAccepted = builderResults.some((r) => r.accepted);
      const allSuperseded = outcomes.length > 0 && outcomes.every((o) => o.superseded);
      const bundleHash = builderResults.find((r) => r.accepted && r.bundleHash)?.bundleHash;
      const remoteOrderUnknownEndpoints = outcomes
        .filter((o) => o.timedOut)
        .map((o) => o.result.builder);
      const hasLaneRemoteOrderUnknown =
        remoteOrderUnknownEndpoints.length > 0 ||
        this.builders.some((b) => {
          const unknown = this.remoteOrderUnknownByLane.get(`${b.name.toLowerCase()}|${wireUuid}`);
          return (
            unknown !== undefined &&
            unknown.targetBlock === req.targetBlock &&
            unknown.revision >= revision
          );
        });
      const supersededEndpoints = outcomes
        .filter((o) => o.superseded)
        .map((o) => o.result.builder);

      if (builderResults.some((r) => r.sendStartedAtMs !== undefined)) {
        this.wireSentCount++;
      }
      const cur = this.activeStateStreamBundle;
      const floor = this.cancelledFloorByLogicalKey.get(req.replacementUuid) ?? 0;
      if (!anyAccepted) {
        if (cur && cur.revision === revision && !cur.invalidated) {
          if (
            priorRec &&
            !priorRec.invalidated &&
            priorRec.deliveryState !== "failed" &&
            priorRec.wireReplacementUuid === wireUuid &&
            priorRec.revision > floor &&
            priorRec.targetBlock === req.targetBlock
          ) {
            this.activeStateStreamBundle = priorRec;
          } else if (priorRec && priorRec.invalidated && priorRec.targetBlock === req.targetBlock) {
            // Retain invalidated ordering record rather than clearing to null.
            this.activeStateStreamBundle = priorRec;
          } else if (!allSuperseded) {
            this.activeStateStreamBundle = { ...cur, deliveryState: "failed" };
          } else {
            this.activeStateStreamBundle = null;
          }
        }
        if (!allSuperseded) {
          this.rejectedCount++;
        }
      } else {
        this.submittedCount++;
        // Never allow a delayed ACK to resurrect an explicitly invalidated or superseded record.
        if (cur && cur.revision === revision && !cur.invalidated && revision > floor) {
          this.activeStateStreamBundle = { ...cur, deliveryState: "accepted" };
        }
      }

      const acceptedCount = builderResults.filter((r) => r.accepted).length;
      const terminalDisposition: StateStreamWaveTerminalDisposition = anyAccepted
        ? "submitted_ack"
        : allSuperseded
          ? "superseded_in_queue"
          : "rejected_unconfirmed";
      this.recordWaveDisposition({
        streamName: req.streamName,
        ...(req.connectionEpoch !== undefined ? { connectionEpoch: req.connectionEpoch } : {}),
        snapshotSeq: req.snapshotSeq,
        targetBlock: req.targetBlock,
        signalId: req.signalId,
        submissionId,
        replacementUuid: req.replacementUuid,
        wave: req.wave,
        revision,
        disposition: terminalDisposition,
        ...(!anyAccepted ? { reason: allSuperseded ? "superseded_by_newer_revision" : "all_builders_rejected" } : {}),
        acceptedBuilders: acceptedCount,
        totalBuilders: builderResults.length,
        ...(hasLaneRemoteOrderUnknown ? { remoteOrderUnknown: true } : {}),
      });

      const earliestWireStartMs = builderResults.reduce<number | null>(
        (acc, r) =>
          typeof r.sendStartedAtMs === "number" && (acc === null || r.sendStartedAtMs < acc)
            ? r.sendStartedAtMs
            : acc,
        null,
      );

      this.appendShadowRecord({
        ts: new Date().toISOString(),
        enqueuedAtMs,
        ...(earliestWireStartMs !== null ? { firstSendStartedAtMs: earliestWireStartMs } : {}),
        summaryCompletedAtMs: Date.now(),
        ...(req.streamName ? { streamName: req.streamName } : {}),
        ...(req.snapshotSeq !== undefined ? { snapshotSeq: req.snapshotSeq } : {}),
        disposition: terminalDisposition,
        channel: "builder",
        bundleMode: this.bundleMode,
        mode: "live",
        submissionId,
        revision,
        accepted: anyAccepted,
        ...(bundleHash ? { bundleHash } : {}),
        signalId: req.signalId,
        arbTxHash,
        targetBlock: req.targetBlock,
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        wave: req.wave,
        bundleOrder,
        txCount: 1,
        revertingTxHashes,
        builders: builderNames,
        ...(remoteOrderUnknownEndpoints.length > 0 ? { remoteOrderUnknownEndpoints } : {}),
        ...(supersededEndpoints.length > 0 ? { supersededEndpoints } : {}),
        builderResults: builderResults.map((r) => ({
          builder: r.builder,
          accepted: r.accepted,
          ...(r.receiptStatus ? { receiptStatus: r.receiptStatus } : {}),
          ...(r.bundleHash ? { bundleHash: r.bundleHash } : {}),
          ...(r.sendStartedAtMs !== undefined ? { sendStartedAtMs: r.sendStartedAtMs } : {}),
          ...(r.responseAtMs !== undefined ? { responseAtMs: r.responseAtMs } : {}),
          ...(r.error ? { error: r.error } : {}),
        })),
        profitToken: req.profitToken ?? "WETH",
        bribeMode: req.bribeMode ?? "coinbase-transfer",
        amountInWeth: req.amountInWeth.toString(),
        grossProfitRaw: req.expectedGrossProfitRaw?.toString(),
        grossProfitWeth: req.expectedGrossProfitWeth.toString(),
        baseGasCostWei: req.expectedBaseGasCostWei.toString(),
        coinbaseBidWei: req.coinbaseBidWei.toString(),
        netProfitWei: req.expectedNetProfitWei.toString(),
        gasUsed: req.gasUsed.toString(),
        ...(req.loweredMode ? { loweredMode: req.loweredMode } : {}),
        ...(req.loweredSavedGas !== undefined ? { loweredSavedGas: req.loweredSavedGas.toString() } : {}),
        hops: req.edgeIds.length,
        edgeIds: req.edgeIds,
        rpcRttMs: Math.round(rttMs * 100) / 100,
        evalMs: Math.round(req.evalMs * 100) / 100,
      });
      this.log(
        anyAccepted ? "info" : "warn",
        `[STATE-STREAM LIVE] ${anyAccepted ? "submitted" : allSuperseded ? "superseded" : "rejected"} wave=${req.wave} rev=${revision} target=${req.targetBlock} ` +
          `accepted=${builderResults.filter((r) => r.accepted).length}/${builderResults.length} ` +
          `profitTok=${(req.profitToken ?? "WETH").slice(0, 10)} mode=${req.bribeMode ?? "coinbase-transfer"} ` +
          `bid=${ethers.formatEther(req.coinbaseBidWei)} net=${ethers.formatEther(req.expectedNetProfitWei)} ETH rtt=${rttMs.toFixed(1)}ms`,
      );

      return {
        channel: "builder",
        bundleMode: this.bundleMode,
        mode: "live",
        accepted: anyAccepted,
        submissionId,
        revision,
        ...(bundleHash ? { bundleHash } : {}),
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        targetBlock: req.targetBlock,
        rpcRttMs: rttMs,
        bundleOrder,
        revertingTxHashes,
        builderResults,
        ...(remoteOrderUnknownEndpoints.length > 0 ? { remoteOrderUnknownEndpoints } : {}),
        ...(supersededEndpoints.length > 0 ? { supersededEndpoints } : {}),
        ...(!anyAccepted ? { rejectedReason: allSuperseded ? "superseded_by_newer_revision" : "all_builders_rejected" } : {}),
      };
    });

    if (!waitForHttp) {
      this.trackBackgroundDelivery(finalizePromise);
      return {
        channel: "builder",
        bundleMode: this.bundleMode,
        mode: "live",
        accepted: true,
        submissionId,
        queued: true,
        revision,
        replacementUuid: req.replacementUuid,
        wireReplacementUuid: wireUuid,
        targetBlock: req.targetBlock,
        bundleOrder,
        revertingTxHashes,
      };
    }

    return finalizePromise;
  }

  private resolveCancelTargetBuilders(): readonly BuilderEndpoint[] {
    return this.builders.filter(
      (b) =>
        b.supportsCancel === true ||
        b.authSigner ||
        b.name === "titan" ||
        b.name === "beaverbuild" ||
        b.name === "bombora",
    );
  }

  private async dispatchRemoteCancel(
    wireUuid: string,
    rec?: ActiveBundleRecord | ActiveStateStreamRecord,
    cancelReason?: string,
  ): Promise<boolean> {
    if (this.dryRun) {
      this.cancelledCount++;
      return true;
    }
    if (!this.wallet || !this.transport.cancelAtBuilder) return false;
    const cancelTargets = this.resolveCancelTargetBuilders().filter(b =>
      this.deliveryLanes.get(`${b.name.toLowerCase()}|${wireUuid}`)?.everDispatchedOnWire,
    );
    if (cancelTargets.length === 0) return false;
    this.cancelRequestedCount += cancelTargets.length;
    const settled = await Promise.allSettled(
      cancelTargets.map((b) => {
        const lane = this.deliveryLanes.get(`${b.name.toLowerCase()}|${wireUuid}`);
        const lastDispatched = lane?.lastDispatched;
        const txHash = lastDispatched?.txHash ?? rec?.arbTxHash ?? wireUuid;
        const submissionId = lastDispatched?.submissionId ?? rec?.submissionId;
        const targetBlock = lastDispatched?.targetBlock ?? rec?.targetBlock;
        return this.transport.cancelAtBuilder!(b, wireUuid, this.wallet!, {
          evidence: this.opts.evidence,
          txHash,
          ...(submissionId !== undefined ? { submissionId } : {}),
          ...(cancelReason !== undefined ? { cancelReason } : {}),
          ...(targetBlock !== undefined ? { targetBlock } : {}),
        });
      }),
    );
    const confirmedOnBuilders = settled.filter(
      (r) => r.status === "fulfilled" && r.value === true,
    ).length;
    this.cancelConfirmedCount += confirmedOnBuilders;
    const anyOk = confirmedOnBuilders > 0;
    if (anyOk) this.cancelledCount++;
    return anyOk;
  }

  private async cancelSlot(
    logicalKey: string,
    rec?: ActiveBundleRecord | ActiveStateStreamRecord,
    cancelReason?: string,
  ): Promise<boolean> {
    const wireUuid = rec?.wireReplacementUuid ?? this.toWireReplacementUuid(logicalKey);
    this.cancelledFloorByLogicalKey.set(logicalKey, ++this.nextRevision);
    const dispatched = this.purgePendingForWireUuid(wireUuid);
    if (!rec && !dispatched) return false;
    // Retire the generation synchronously, even if the cancellation response times out.
    this.cancelGenerationByLogicalKey.set(logicalKey, (this.cancelGenerationByLogicalKey.get(logicalKey) ?? 0) + 1);
    if (!this.dryRun && !dispatched) {
      this.cancelledCount++;
      return true;
    }
    return this.dispatchRemoteCancel(wireUuid, rec, cancelReason);
  }

  async cancelBackrun(replacementUuid: string, cancelReason = "explicit_cancel"): Promise<boolean> {
    if (this.bundleMode !== "victim-backrun") return false;
    const rec = this.activeBundles.get(replacementUuid);
    this.activeBundles.delete(replacementUuid);
    return this.cancelSlot(replacementUuid, rec, cancelReason);
  }

  /** Cancels the active 1-tx state-stream bundle (if matching or any) and clears local bid floor. */
  async cancelStateStreamBundle(replacementUuid?: string, cancelReason = "explicit_cancel"): Promise<boolean> {
    if (this.bundleMode === "victim-backrun") return false;
    const rec = this.activeStateStreamBundle;
    const key = replacementUuid ?? rec?.replacementUuid;
    if (key === undefined) return false;
    if (rec?.replacementUuid === key) this.activeStateStreamBundle = null;
    return this.cancelSlot(key, rec?.replacementUuid === key ? rec : undefined, cancelReason);
  }

  /**
   * Authoritatively invalidates the active `state-stream-atomic` bundle when `checkInvalidation`
   * returns a non-null reason (e.g. `quote_withdrawn`, `quote_expired`, `stale_connection_epoch`,
   * `stream_disconnected`). Marks the record locally invalidated while retaining ordering/UUID
   * history so delayed ACKs or older waves can never resurrect it, and dispatches remote cancel.
   */
  async invalidateActiveStateStreamBundleIfNeeded(
    checkInvalidation: (active: {
      readonly signalId: string;
      readonly streamName?: string;
      readonly connectionEpoch?: number;
      readonly snapshotSeq?: number;
      readonly targetBlock: number;
      readonly earliestExpiresAtMs?: number;
      readonly pinnedVenueDigests?: Readonly<Record<string, string>>;
      readonly edgeIds: readonly string[];
    }) => string | null,
  ): Promise<boolean> {
    if (this.bundleMode !== "state-stream-atomic") return false;
    const rec = this.activeStateStreamBundle;
    if (!rec || rec.invalidated) return false;
    const reason = checkInvalidation({
      signalId: rec.signalId,
      ...(rec.streamName ? { streamName: rec.streamName } : {}),
      ...(rec.connectionEpoch !== undefined ? { connectionEpoch: rec.connectionEpoch } : {}),
      ...(rec.snapshotSeq !== undefined ? { snapshotSeq: rec.snapshotSeq } : {}),
      targetBlock: rec.targetBlock,
      ...(rec.earliestExpiresAtMs !== undefined ? { earliestExpiresAtMs: rec.earliestExpiresAtMs } : {}),
      ...(rec.pinnedVenueDigests ? { pinnedVenueDigests: rec.pinnedVenueDigests } : {}),
      edgeIds: rec.edgeIds,
    });
    if (!reason) return false;
    this.activeStateStreamBundle = {
      ...rec,
      invalidated: true,
      invalidatedReason: reason,
      deliveryState: "invalidated",
    };
    this.log(
      "info",
      `[STATE-STREAM] invalidating active rev=${rec.revision} target=${rec.targetBlock} uuid=${rec.replacementUuid} reason=${reason}`,
    );
    return this.cancelSlot(rec.replacementUuid, rec, reason);
  }

  /**
   * Cancels and evicts any active bundles whose targetBlock is <= newHeadBlock OR whose
   * parentBlockHash was invalidated by a same-height reorg at `newHeadBlock`.
   */
  async cancelExpiredBundles(newHeadBlock: number, canonicalHeadHash?: string): Promise<number> {
    // Retire every stale generation before yielding to HTTP. A later head can reopen
    // the same logical N+2 slot while cancellation of N+1 is still in flight.
    const pending: Promise<unknown>[] = [];
    for (const [uuid, rec] of this.activeBundles) {
      if (isBundleStaleForCanonicalHead(rec, newHeadBlock, canonicalHeadHash)) {
        this.expiredEvictedCount++;
        pending.push(this.cancelBackrun(uuid, "expired_canonical_head"));
      }
    }
    if (
      this.activeStateStreamBundle &&
      isBundleStaleForCanonicalHead(this.activeStateStreamBundle, newHeadBlock, canonicalHeadHash)
    ) {
      if (
        this.activeStateStreamBundle.invalidated ||
        (this.activeStateStreamBundle.deliveryState === "failed" &&
          !this.builders.some((b) => {
            const uk = this.remoteOrderUnknownByLane.get(
              `${b.name.toLowerCase()}|${this.activeStateStreamBundle!.wireReplacementUuid}`,
            );
            return uk !== undefined && uk.revision === this.activeStateStreamBundle!.revision;
          }))
      ) {
        this.activeStateStreamBundle = null;
      } else {
        const uuid = this.activeStateStreamBundle.replacementUuid;
        this.expiredEvictedCount++;
        pending.push(this.cancelStateStreamBundle(uuid, "expired_canonical_head"));
      }
    }
    await Promise.allSettled(pending);
    return pending.length;
  }
}
