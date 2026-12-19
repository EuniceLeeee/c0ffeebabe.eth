import type { BoundedLiveSession } from "../../shared/bounded-live-session.js";
import type { StandingGuardEdge } from "../standing-guard.js";

export interface Eip7702Authorization {
  readonly chainId: string;
  readonly address: string;
  readonly nonce: string;
  readonly yParity?: string;
  readonly v?: string;
  readonly r: string;
  readonly s: string;
}

export interface Eip2930AccessListEntry {
  readonly address: string;
  readonly storageKeys: readonly string[];
}

export interface TxSignatureFields {
  readonly r: string;
  readonly s: string;
  readonly v?: string;
  readonly yParity?: string;
}

export interface BackrunPendingTxEvent {
  readonly source: "mev-blocker" | "public-mempool" | "servo" | "mev-share" | "historical-replay";
  readonly receivedAtMs: number;
  readonly hash: string;
  readonly from: string;
  readonly to: string | null;
  readonly data: string;
  readonly value: string;
  readonly gas: string;
  readonly nonce: string;
  readonly maxFeePerGas?: string;
  readonly maxPriorityFeePerGas?: string;
  readonly gasPrice?: string;
  readonly type?: string;
  readonly chainId?: string;
  readonly accessList?: readonly Eip2930AccessListEntry[];
  readonly authorizationList?: readonly Eip7702Authorization[];
  readonly blobVersionedHashes?: readonly string[];
  readonly maxFeePerBlobGas?: string;
  readonly signature?: TxSignatureFields;
  readonly rawSignedTx?: string;
  /** Ordered user tx hashes when delivered as a multi-tx user bundle (e.g. SERVO `newPendingBundles`). */
  readonly bundleTxHashes?: readonly string[];
  /** Preceding transactions in the user bundle that must execute before this transaction. */
  readonly bundlePrefixTxs?: readonly BackrunPendingTxEvent[];
}

export interface BackrunBlockHeader {
  readonly number: number;
  readonly hash: string;
  readonly parentHash: string;
  readonly timestamp: number;
  readonly baseFeePerGas: bigint;
  readonly gasLimit: bigint;
  readonly gasUsed: bigint;
}

export interface BackrunPriceDeltaEntry {
  readonly edgeId: string;
  readonly amountIn: string | null;
  readonly amountOut: string | null;
  readonly status: "quoted" | "removed";
}

export interface BackrunPriceDeltaMessage {
  readonly kind: "price_delta";
  readonly sourceBlock: number;
  readonly sourceBlockHash: string;
  readonly generation: number;
  readonly timestampMs: number;
  readonly entries: readonly BackrunPriceDeltaEntry[];
}

export interface BackrunHeadUpdateMessage {
  readonly kind: "head_update";
  readonly header: {
    readonly number: number;
    readonly hash: string;
    readonly parentHash: string;
    readonly timestamp: number;
    readonly baseFeePerGas: string;
    readonly gasLimit: string;
    readonly gasUsed: string;
  };
  readonly minedTxHashes?: readonly string[];
}

export type BackrunIpcMessage = BackrunPriceDeltaMessage | BackrunHeadUpdateMessage;

export interface BackrunPostVictimEdgeQuote {
  readonly edgeId: string;
  readonly amountIn: bigint;
  readonly amountOut: bigint;
}

export interface BackrunOverlayCycleCandidate {
  readonly edgeIds: readonly string[];
  readonly spreadNum: bigint;
  readonly spreadDen: bigint;
  readonly spreadBps: number;
  readonly hops: number;
}

export interface BackrunBundleSubmissionRequest {
  readonly victimTxHash: string;
  /** Ordered user tx hashes when backrunning a multi-tx user bundle (defaults to `[victimTxHash]`). */
  readonly victimTxHashes?: readonly string[];
  readonly victimRawSignedTx?: string;
  readonly signedBackrunRawTx: string;
  readonly targetBlock: number;
  readonly replacementUuid: string;
  readonly parentBlockHash?: string;
  readonly originHeadNumber?: number;
  readonly victimSource?: BackrunPendingTxEvent["source"] | "builder-state-stream";
  readonly prefixTxCount?: number;
  readonly chainedPriorNonce?: bigint;
  readonly decisionId?: string;
  readonly bucket?: "public-a" | "public-b-pamm" | "mev-blocker" | "servo" | "mev-share" | "state-stream";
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
  readonly wave: 1 | 2;
  readonly evalMs: number;
  readonly loweredMode?: string;
  readonly loweredSavedGas?: bigint;
  readonly liveSession?: BoundedLiveSession | null;
}

export interface BackrunBundleSubmissionResult {
  readonly mode: "dry-run" | "live";
  readonly accepted: boolean;
  readonly dispatchStatus?: "ws_sent" | "submitted" | "dry_run" | "rejected";
  readonly bundleHash?: string;
  readonly replacementUuid: string;
  readonly targetBlock: number;
  readonly rejectedReason?: string;
  readonly rpcRttMs?: number;
}

export interface BackrunCollector {
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  onPendingTx(handler: (tx: BackrunPendingTxEvent) => void): () => void;
  recordBlockRevert?(blockNumber: number, tx: Pick<BackrunPendingTxEvent, "to" | "data">): void;
  isKnownBlockRevert?(blockNumber: number, tx: Pick<BackrunPendingTxEvent, "to" | "data">): boolean;
  getPendingSenderTx?(
    from: string,
    nonce: bigint,
    source?: BackrunPendingTxEvent["source"],
  ): BackrunPendingTxEvent | undefined;
}

export interface BackrunBundleExecutor {
  readonly name: string;
  submitBackrun(req: BackrunBundleSubmissionRequest): Promise<BackrunBundleSubmissionResult>;
  cancelBackrun(replacementUuid: string): Promise<boolean>;
}

export interface BackrunRedactionSecrets {
  readonly apiKey?: string;
  readonly servoApiKey?: string;
  readonly rpcUrl?: string;
  readonly privateKey?: string;
}

/** Redacts API keys, RPC URLs, and private keys before any log or report emission. */
export function scrubBackrunSecrets(text: string, secrets: BackrunRedactionSecrets): string {
  let out = text;
  const redactHexSecret = (raw: string | undefined, tag: string): void => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    out = out.split(trimmed).join(`<REDACTED_${tag}>`);
    const bare = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed;
    if (bare.length >= 12) {
      const escaped = bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(escaped, "gi"), `<REDACTED_${tag}>`);
    }
  };
  redactHexSecret(secrets.apiKey, "MEV_BLOCKER_KEY");
  redactHexSecret(secrets.servoApiKey, "SERVO_API_KEY");
  redactHexSecret(secrets.privateKey, "PRIVATE_KEY");
  const rpc = secrets.rpcUrl?.trim();
  if (rpc) {
    out = out.split(rpc).join("<REDACTED_RPC_URL>");
  }
  return out;
}

export function parseHexQuantity(value: string | undefined | null): bigint | null {
  if (typeof value !== "string") return null;
  if (!/^0x[0-9a-fA-F]+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

export function toHexQuantity(value: bigint | number): string {
  const n = typeof value === "bigint" ? value : BigInt(value);
  if (n < 0n) throw new Error(`negative hex quantity: ${n}`);
  return `0x${n.toString(16)}`;
}
