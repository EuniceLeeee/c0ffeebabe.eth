/**
 * Shared prefix-replay helpers (ProductionModules.prefixReplay owner).
 *
 * Every offline replay that re-executes `block[0..k)` before a probe (Rule 4.3, Claim Rule 4.3,
 * Claim Gate 3 5B) must build its `blockOverrides` here so the gas budget, timestamp,
 * base fee and coinbase are identical across entries.
 *
 * Gas basis: the prefix budget sums each prefix transaction's declared gas *limit*
 * (not gasUsed, which is unknown before execution), so it can exceed the real block gas
 * limit. Raising `gasLimit` only changes what the GASLIMIT opcode reads; this is the
 * accepted trade-off already used by Rule 4.3.
 */
import { classifyRpcError } from "../../shared/rpc/execution-error-classifier.js";

export const PREFIX_REPLAY_DEFAULT_CALL_GAS = 16_777_216n;
export const PREFIX_REPLAY_FIXED_BUFFER_GAS = 20_000_000n;
const FALLBACK_BLOCK_GAS_LIMIT = 36_000_000n;

export interface PrefixReplayBlockOverrides {
  readonly number: string;
  readonly time: string;
  readonly baseFeePerGas?: string;
  readonly gasLimit: string;
  readonly feeRecipient?: string;
  readonly prevRandao?: string;
}

function toHexQuantity(value: number | bigint | string): string {
  if (typeof value === "string") {
    if (/^0x[0-9a-f]+$/i.test(value)) return value.toLowerCase();
    return `0x${BigInt(value).toString(16)}`;
  }
  return `0x${BigInt(value).toString(16)}`;
}

export function buildPrefixReplayBlockOverrides(input: {
  readonly blockNumber: number | bigint | string;
  readonly blockTimestamp: number | bigint | string;
  readonly baseFeePerGasHex?: string;
  readonly blockGasLimitHex?: string;
  readonly feeRecipient?: string;
  readonly prevRandao?: string;
  /** Prefix transactions replayed before the probe; `gas` is each tx's declared limit. */
  readonly prefixCalls: readonly { readonly gas?: unknown }[];
  /** Total extra gas the caller will append after the prefix (probe / read calls). */
  readonly extraCallGas: bigint;
}): PrefixReplayBlockOverrides {
  const baseLimit = input.blockGasLimitHex ? BigInt(input.blockGasLimitHex) : FALLBACK_BLOCK_GAS_LIMIT;
  let prefixGasSum = 0n;
  for (const c of input.prefixCalls) {
    prefixGasSum += typeof c.gas === "string" && c.gas.length > 0 ? BigInt(c.gas) : PREFIX_REPLAY_DEFAULT_CALL_GAS;
  }
  const needed = prefixGasSum + (input.extraCallGas > 0n ? input.extraCallGas : PREFIX_REPLAY_DEFAULT_CALL_GAS) +
    PREFIX_REPLAY_FIXED_BUFFER_GAS;
  const gasLimit = needed > baseLimit ? needed : baseLimit;
  const feeRecipient =
    typeof input.feeRecipient === "string" &&
    /^0x[0-9a-f]{40}$/i.test(input.feeRecipient) &&
    !/^0x0{40}$/i.test(input.feeRecipient)
      ? input.feeRecipient.toLowerCase()
      : undefined;
  return Object.freeze({
    number: toHexQuantity(input.blockNumber),
    time: toHexQuantity(input.blockTimestamp),
    ...(typeof input.baseFeePerGasHex === "string" ? { baseFeePerGas: input.baseFeePerGasHex } : {}),
    gasLimit: `0x${gasLimit.toString(16)}`,
    ...(feeRecipient ? { feeRecipient } : {}),
    ...(typeof input.prevRandao === "string" && /^0x[0-9a-f]{64}$/i.test(input.prevRandao)
      ? { prevRandao: input.prevRandao.toLowerCase() }
      : {}),
  });
}

/**
 * Infrastructure failures (quota, transport, deadline, malformed response, simulator
 * block-context limits) say nothing about the protocol: replay loops must move on to the
 * next witness and, if every witness fails this way, report INCONCLUSIVE instead of a verdict.
 */
export function isInfrastructureReplayError(err: unknown): boolean {
  const category = classifyRpcError(err);
  return category === "quota" || category === "transient" || category === "deadline" || category === "malformed";
}
