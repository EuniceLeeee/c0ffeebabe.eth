import type { CanonicalSource } from "./adapter-request-program.js";
import type { SqlLiveEdgeCoordinates as Edge } from "./selector-native-sql-live-binding.js";

export type VerifiedSelectorSourceCall = Readonly<{
  chainId: 1;
  txHash: string;
  callPath: string;
  blockNumber: number;
  blockHash: string;
  selector: string;
  poolAddress: string;
  poolId: string | null;
  tokenIn: string;
  tokenOut: string;
  actor: string;
  calldata: string;
  receiptIndices: readonly number[];
  amountIn: string;
  amountOut: string;
  discoveryRuleHash: string;
  poolNamespace: string | null;
  executionParamEvidence: unknown;
}>;

const issued = new WeakMap<VerifiedSelectorSourceCall, CanonicalSource>();

function need(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error("selector source witness: " + reason);
}

/** Checks whether a witnessed call matches the candidate route coordinates. */
export function coordinateMatch(x: VerifiedSelectorSourceCall, e: Edge): boolean {
  return (
    e.chainId === x.chainId &&
    e.selector === x.selector &&
    e.poolAddress === x.poolAddress &&
    (e.poolId ?? null) === x.poolId &&
    (e.poolNamespace == null || e.poolNamespace === x.poolNamespace) &&
    e.tokenIn === x.tokenIn &&
    e.tokenOut === x.tokenOut &&
    e.tokenInId == null &&
    e.tokenOutId == null
  );
}

/** Seals a verified source call proof against its canonical block pin. */
export function recordIssuedSelectorSourceCall(
  proof: VerifiedSelectorSourceCall,
  source: CanonicalSource,
): VerifiedSelectorSourceCall {
  issued.set(proof, Object.freeze({ ...source }));
  return proof;
}

/** Verifies that an issued selector source call proof matches edge, source, and rule hash. */
export function assertVerifiedSelectorSourceCall(
  proof: VerifiedSelectorSourceCall,
  ref: { edge: Edge; source: CanonicalSource; discoveryRuleHash?: string },
): void {
  const pin = issued.get(proof);
  need(
    pin &&
      pin.number === ref.source.number &&
      pin.hash === ref.source.hash &&
      pin.generation === ref.source.generation &&
      coordinateMatch(proof, ref.edge),
    "unissued, mismatched or stale source witness",
  );
  if (ref.discoveryRuleHash !== undefined) {
    need(
      /^[0-9a-f]{64}$/.test(ref.discoveryRuleHash) && proof.discoveryRuleHash === ref.discoveryRuleHash,
      "source witness uses another Family discovery rule",
    );
  }
}
