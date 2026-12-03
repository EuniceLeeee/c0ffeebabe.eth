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
  readonly poolAddress?: string | null;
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

export declare const ZERO_ADDRESS: string;
export declare const ERC20_TRANSFER_TOPIC: string;
export declare const ERC20_APPROVAL_TOPIC: string;
export declare const WETH_DEPOSIT_TOPIC: string;
export declare const WETH_WITHDRAWAL_TOPIC: string;
export declare const V4_INNER_SWAP_SELECTOR: string;
export declare const RELEVANT_PHYSICAL_TOPICS: ReadonlySet<string>;
export declare const DEFAULT_PROTECTED_CHILD_SWAP_SELECTORS: ReadonlySet<string>;

export declare function createPhysicalTxContext(
  frames: readonly ParityTraceFrame[],
  logs: readonly ParityReceiptLog[],
): PhysicalTxContext;

export declare function classifyPhysicalNonConversionFrame(
  frame: Pick<ParityTraceFrame, "path">,
  ctx: PhysicalTxContext,
  options?: PhysicalExclusionOptions,
): PhysicalNonConversionReason | null;

export declare function classifyPhysicalNonConversion(
  frame: ParityTraceFrame,
  tx: ParityTxSample,
  options?: PhysicalExclusionOptions,
): PhysicalNonConversionReason | null;

export declare function verifyDiscoveredEdgePhysical1In1Out(
  edge: DiscoveredEdgePhysicalCandidate,
  ctx?: PhysicalTxContext | null,
): boolean;

export declare function filterPhysicallyValidDiscoveredEdges<T extends DiscoveredEdgePhysicalCandidate>(
  edges: readonly T[],
  frames: readonly ParityTraceFrame[],
  logs: readonly ParityReceiptLog[],
  existingCtx?: PhysicalTxContext | null,
): T[];
