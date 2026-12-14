import type {
  ParityReceiptLog,
  ParityTraceFrame,
  ParityTxSample,
} from "./selector-discovery-parity-gate.js";

export type PhysicalNonConversionReason =
  | "zero-value-movement"
  | "one-sided-inflow-only"
  | "one-sided-outflow-only"
  | "same-asset-passthrough"
  | "multi-asset-non-1in1out";

export interface PhysicalExclusionOptions {
  readonly protectedChildSwapSelectors?: ReadonlySet<string>;
  readonly creditSelectors?: ReadonlySet<string>;
  readonly realReserveOnly?: boolean;
  readonly splitColAddr?: string | null;
}

export interface TraceNode {
  readonly path: string;
  readonly ok: boolean;
  readonly okSubtree: boolean;
  readonly kind: string;
  readonly sender: string;
  readonly target: string;
  readonly value: string;
  readonly selector: string;
  readonly order: number;
  readonly subEnd: number;
  readonly parent: TraceNode | undefined;
  readonly valid: boolean;
  own: TraceNode | undefined;
  childCount: number;
  readonly children: TraceNode[];
}

export interface NormalizedLog {
  readonly idx: number;
  readonly emitter: string;
  readonly topics: readonly string[];
  readonly data: string | null;
}

export interface ParsedAssetLog {
  readonly log: NormalizedLog;
  readonly asset: string;
  readonly from: string;
  readonly to: string;
  readonly amount: bigint;
  readonly isTransfer: boolean;
}

export interface PhysicalTxContext {
  readonly validTree: boolean;
  readonly hasAnyNativeOrAssetLogs: boolean;
  readonly txDistinctAssets: ReadonlySet<string>;
  readonly emittedTargets: ReadonlySet<string>;
  readonly nodes: readonly TraceNode[];
  readonly byPath: ReadonlyMap<string, TraceNode>;
  readonly validTargetCallsByTarget: ReadonlyMap<string, readonly TraceNode[]>;
  readonly nativeCalls: readonly {
    readonly node: TraceNode;
    readonly from: string;
    readonly to: string;
    readonly amount: bigint;
  }[];
  readonly sortedLogs: readonly NormalizedLog[];
  readonly parsedLogs: readonly ParsedAssetLog[];
  readonly logOwners: ReadonlyMap<NormalizedLog, ReadonlySet<TraceNode>> | undefined;
}

export interface DiscoveredEdgePhysicalCandidate {
  readonly selector: string;
  readonly callPath?: string | null;
  readonly innerSwapPath?: string | null;
  readonly poolAddress?: string | null;
  readonly poolId?: string | null;
  readonly selectorTarget?: string | null;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly tokenInId?: string | number | bigint | null;
  readonly tokenOutId?: string | number | bigint | null;
  readonly amountVenueInRaw?: string | null;
  readonly amountPayerInRaw?: string | null;
  readonly amountPoolOutRaw?: string | null;
  readonly amountReceivedOutRaw?: string | null;
}

export type DiscoveredEdgePhysicalRejectReason =
  | "invalid-edge-coordinates"
  | "degenerate-same-asset"
  | "invalid-raw-amount"
  | "zero-value-movement"
  | "invalid-call-frame"
  | "unobserved-token-in-flow"
  | "unobserved-token-out-flow"
  | "split-leg-missing-collateral-inflow"
  | "mismatched-conversion-flow";

export interface LightweightTxFlowIndex {
  readonly __isLightweightFlowIndex: true;
  readonly treeConsistent: boolean;
  readonly hasAnyProtocolActivity: boolean;
  readonly validCallSelByPath: ReadonlyMap<string, string>;
  readonly touchedOrEmitted: ReadonlySet<string>;
  readonly movedAssets: ReadonlySet<string>;
  readonly inflowByTarget: ReadonlyMap<string, ReadonlySet<string>>;
  getFullCtx(): PhysicalTxContext;
}

export declare const ZERO_ADDRESS: string;
export declare const NATIVE_ETH_SENTINEL: string;
export declare const NATIVE_ETH_SENTINELS: ReadonlySet<string>;
export declare const DEFAULT_CREDIT_SELECTORS: ReadonlySet<string>;
export declare const ERC20_TRANSFER_TOPIC: string;
export declare const ERC20_APPROVAL_TOPIC: string;
export declare const WETH_DEPOSIT_TOPIC: string;
export declare const WETH_WITHDRAWAL_TOPIC: string;
export declare const V4_INNER_SWAP_SELECTOR: string;
export declare const RELEVANT_PHYSICAL_TOPICS: ReadonlySet<string>;
export declare const DEFAULT_PROTECTED_CHILD_SWAP_SELECTORS: ReadonlySet<string>;

export declare function normalizePhysicalAsset(addr: string): string;

export declare function createPhysicalTxContext(
  frames: readonly ParityTraceFrame[],
  logs: readonly ParityReceiptLog[],
): PhysicalTxContext;

export declare function createLightweightTxFlowIndex(
  frames: readonly ParityTraceFrame[],
  logs: readonly ParityReceiptLog[],
  existingFullCtx?: PhysicalTxContext | null,
): LightweightTxFlowIndex;

export declare function extractPhysicalFrameConversionPairs(
  frame: Pick<ParityTraceFrame, "path">,
  ctx: PhysicalTxContext,
  options?: PhysicalExclusionOptions,
): { readonly pairs: ReadonlySet<string>; readonly hasProtectedChildSwap: boolean };

export declare function classifyPhysicalNonConversionFrame(
  frame: Pick<ParityTraceFrame, "path">,
  ctx: PhysicalTxContext,
  options?: PhysicalExclusionOptions,
): PhysicalNonConversionReason | null;

export interface PhysicalClaimOutput {
  readonly tokenOut: string;
  readonly outflow: bigint;
  readonly prepaidIn: bigint;
  readonly netClaim: bigint;
}

export interface PhysicalClaimInspection {
  readonly status: "claim" | "excluded" | "ambiguous";
  readonly reason?: string;
  readonly claims: readonly PhysicalClaimOutput[];
  readonly totalPrepaidIn: bigint;
}

export declare function inspectPhysicalClaimFrame(
  frame: Pick<ParityTraceFrame, "path">,
  ctx: PhysicalTxContext,
): PhysicalClaimInspection;

export declare function verifyDiscoveredClaimPhysical0In1OutWithDetail(
  edge: Record<string, unknown>,
  ctxOrIndex?: PhysicalTxContext | LightweightTxFlowIndex | null,
): {
  readonly error: string | null;
  readonly outflow: bigint;
  readonly prepaidIn: bigint;
  readonly netClaim: bigint;
};

export declare function verifyDiscoveredClaimPhysical0In1Out(
  edge: Record<string, unknown>,
  ctxOrIndex?: PhysicalTxContext | LightweightTxFlowIndex | null,
): string | null;

export declare function classifyPhysicalNonConversionFrameWithFlow(
  frame: Pick<ParityTraceFrame, "path"> & { readonly selector?: string },
  ctx: PhysicalTxContext,
  options?: PhysicalExclusionOptions & { readonly claimSelectors?: ReadonlySet<string> },
): {
  readonly reason: PhysicalNonConversionReason | string | null;
  readonly flow: { readonly assetIn: string; readonly assetOut: string } | null;
};

export declare function classifyPhysicalNonConversion(
  frame: ParityTraceFrame,
  tx: ParityTxSample,
  options?: PhysicalExclusionOptions,
): PhysicalNonConversionReason | null;

export declare function verifyDiscoveredEdgePhysical1In1Out(
  edge: DiscoveredEdgePhysicalCandidate,
  ctx?: PhysicalTxContext | LightweightTxFlowIndex | null,
  options?: PhysicalExclusionOptions,
): DiscoveredEdgePhysicalRejectReason | null;

export declare function filterPhysicallyValidDiscoveredEdges<T extends DiscoveredEdgePhysicalCandidate>(
  edges: readonly T[],
  frames: readonly ParityTraceFrame[],
  logs: readonly ParityReceiptLog[],
  existingCtx?: PhysicalTxContext | LightweightTxFlowIndex | null,
  options?: PhysicalExclusionOptions,
): T[];
