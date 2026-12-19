import { getAddress, Interface, ZeroAddress } from "ethers";
import type { AdapterWorkControl, CentralCallerAuthority } from "../adapter-work-intent.js";
import type { StrictSimulationTransport } from "../strict-central-adapter-runtime.js";
import type { EthSimulateV1PrefixCall } from "../simulator/eth-simulate-v1.js";
import { postJsonRpc } from "../../shared/state/state-backend.js";
import {
  assertExecutionRounding,
  executionOutputMatches,
} from "../../shared/executor/amount-rounding.js";
import type { ClaimFamilyPlugin } from "./adapter-family-plugin.js";
import type {
  AdapterRequest,
  AdapterRequestResult,
  CanonicalSource,
  TrustedTransportProvenance,
} from "./adapter-request-program.js";
import type { CanonicalValue } from "./canonical-value.js";
import { assertSource } from "./selector-execution-evidence.js";

const ERC20_BAL_IFACE = new Interface(["function balanceOf(address) view returns (uint256)"]);
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const ZERO_ADDRESS = ZeroAddress.toLowerCase();
const CLAIM_PROOF_GAS_LIMIT = "0x300000";
const MAX_SIM_NATIVE_BALANCE_HEX = "0x56bc75e2d63100000"; // 100 ETH for simulation caller gas only
const BALANCE_READ_SENDER = "0x0000000000000000000000000000000000000001";
const NATIVE_BALANCE_OBSERVER = "0x000000000000000000000000000000000000beef";

function nativeBalanceReaderCode(targetLower: string): string {
  // PUSH20 <target> BALANCE PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
  return `0x73${targetLower.replace(/^0x/, "")}315f5260205ff3`;
}

function fail(message: string): never {
  throw new Error(`claim proof gate: ${message}`);
}

function normAddr(address: string, label = "address"): string {
  try {
    return getAddress(address).toLowerCase();
  } catch {
    fail(`${label} is invalid`);
  }
}

function canonicalSourceCheck(source: CanonicalSource): void {
  if (
    !source ||
    !Number.isSafeInteger(source.number) ||
    source.number < 0 ||
    !Number.isSafeInteger(source.generation) ||
    source.generation < 0 ||
    typeof source.hash !== "string" ||
    !HASH_RE.test(source.hash)
  ) {
    fail("canonical source required");
  }
}

export interface BuildDeclarativeClaimProofRequestInput {
  readonly id: string;
  readonly target: string;
  readonly tokenOut: string;
  readonly otherTokens?: readonly string[];
  readonly calldata: string;
  readonly executionMode?: "top-level" | "impersonated-call-frame" | "executor-program";
  readonly executorTarget?: string;
}

export type ClaimSimulationRequest = Extract<
  AdapterRequest,
  { readonly kind: "state-override-simulation" | "effect-delta-simulation" }
>;

export interface EthSimulateV1CallOutcome {
  readonly status?: string;
  readonly returnData?: string;
  readonly gasUsed?: string;
  readonly error?: { readonly message?: string };
}

export async function postEthSimulateV1(input: {
  readonly rpcUrl: string;
  readonly blockStateCalls: readonly Record<string, unknown>[];
  readonly sourceHash: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<readonly EthSimulateV1CallOutcome[]> {
  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? 10_000;
  const timer = setTimeout(() => controller.abort(new Error("eth_simulateV1 claim timeout")), timeoutMs);
  const onParentAbort = () => controller.abort(input.signal?.reason);
  if (input.signal?.aborted) onParentAbort();
  else input.signal?.addEventListener("abort", onParentAbort, { once: true });
  try {
    const res = await postJsonRpc(
      input.rpcUrl,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_simulateV1",
        params: [
          {
            blockStateCalls: input.blockStateCalls,
            validation: false,
            traceTransfers: false,
          },
          { blockHash: input.sourceHash, requireCanonical: true },
        ],
      },
      controller.signal,
    );
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`eth_simulateV1 claim HTTP ${res.statusCode}`);
    }
    const body = (res.body ?? {}) as {
      readonly error?: { readonly message?: string };
      readonly result?: Array<{ readonly calls?: EthSimulateV1CallOutcome[] }>;
    };
    if (body.error) {
      throw new Error(`eth_simulateV1 claim error: ${body.error.message ?? JSON.stringify(body.error)}`);
    }
    const calls = body.result?.[0]?.calls;
    if (!Array.isArray(calls)) {
      throw new Error("eth_simulateV1 claim response missing block calls");
    }
    return calls;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onParentAbort);
  }
}

export function buildDeclarativeClaimProofRequest(
  input: BuildDeclarativeClaimProofRequestInput,
): ClaimSimulationRequest {
  if (typeof input.id !== "string" || input.id.trim().length === 0) {
    fail("request id must be non-empty");
  }
  const target = normAddr(input.target, "target");
  if (target === ZERO_ADDRESS) fail("target cannot be zero address");
  const tokenOut = normAddr(input.tokenOut, "tokenOut");
  if (!HEX_BYTES_RE.test(input.calldata) || input.calldata.length < 10) {
    fail("calldata must be valid hex with selector");
  }
  const mode = input.executionMode ?? "impersonated-call-frame";
  const callTo =
    mode === "executor-program"
      ? normAddr(input.executorTarget ?? "", "executorTarget")
      : target;

  const uniqueTokens: string[] = [];
  const seen = new Set<string>();
  for (const tok of [tokenOut, ...(input.otherTokens ?? [])]) {
    const low = normAddr(tok, "observed token");
    if (low === ZERO_ADDRESS || seen.has(low)) continue;
    seen.add(low);
    uniqueTokens.push(low);
  }

  return Object.freeze({
    id: input.id,
    kind: "effect-delta-simulation" as const,
    call: Object.freeze({
      caller: Object.freeze({ kind: "executor" as const }),
      executionMode: mode,
      to: callTo,
      data: input.calldata.toLowerCase(),
    }),
    observeTokenBalances: Object.freeze(
      uniqueTokens.map((token) =>
        Object.freeze({
          token,
          account: Object.freeze({ kind: "executor" as const }),
        }),
      ),
    ),
    observeTotalSupplies: Object.freeze([]),
    overrideIntent: Object.freeze({
      caller: Object.freeze({ kind: "executor" as const }),
      tokenBalances: Object.freeze([]),
    }),
    observe: Object.freeze(["return-data", "revert-data", "token-delta", "native-delta"] as const),
  });
}

export interface VerifyDeclarativeClaimProofInput {
  readonly request: Extract<
    AdapterRequest,
    { readonly kind: "state-override-simulation" | "effect-delta-simulation" }
  >;
  readonly result: AdapterRequestResult;
  readonly source: CanonicalSource;
  readonly tokenOut: string;
  readonly otherTokens?: readonly string[];
  readonly executor: string;
  readonly quotedSurplus: bigint;
  /** Optional 0/1 raw-unit share-token rounding policy; defaults to 0n (exact). */
  readonly executionRoundingRawUnits?: bigint;
  /** When true (e.g. dual-surplus atomic `actionGroupKey`), allows `delta >= 0n` on verified `otherTokens` siblings while strictly forbidding `< 0n` or unverified tokens. */
  readonly allowSiblingPositiveInflow?: boolean;
}

/**
 * Verifies a zero-input claim simulation result:
 * - Source matches pinned canonical block
 * - Zero seeded token balances and zero native balance override on overrideIntent
 * - delta(tokenOut at executor) === quotedSurplus > 0
 * - Every other observed token delta at executor === 0
 * - Native ETH delta <= 0 (ETH spent only on gas, never gained)
 */
export function verifyDeclarativeClaimProof(input: VerifyDeclarativeClaimProofInput): void {
  const { request, result, source, quotedSurplus } = input;
  canonicalSourceCheck(source);
  canonicalSourceCheck(result.source);
  assertSource(result.source, source);

  if (typeof quotedSurplus !== "bigint" || quotedSurplus <= 0n) {
    fail("claim proof requires positive quoted surplus");
  }
  if (request.id !== result.id) {
    fail("claim proof request/result id mismatch");
  }
  if (!result.ok || result.completion !== "returned") {
    fail("claim proof requires returned simulation result");
  }
  if (!result.provenance?.kind || !result.provenance.fingerprint) {
    fail("claim proof lacks transport provenance");
  }
  if (
    request.kind !== "effect-delta-simulation" &&
    request.kind !== "state-override-simulation"
  ) {
    fail("claim proof requires effect simulation request");
  }
  if (request.preCalls !== undefined && request.preCalls.length > 0) {
    fail("claim proof forbids preCalls");
  }
  if (
    request.overrideIntent.caller.kind !== "executor" ||
    (request.overrideIntent.tokenBalances !== undefined &&
      request.overrideIntent.tokenBalances.length > 0) ||
    request.overrideIntent.nativeBalanceWei !== undefined
  ) {
    fail("claim proof requires zero seeded input overrides");
  }
  if (
    !request.observe.includes("token-delta") ||
    !request.observe.includes("native-delta")
  ) {
    fail("claim proof requires token-delta and native-delta observations");
  }

  const accountLower = normAddr(input.executor, "executor");
  const tokenOutLower = normAddr(input.tokenOut, "tokenOut");
  const tokenDeltas = result.effects?.tokenDeltas;
  if (!Array.isArray(tokenDeltas)) {
    fail("claim proof missing observed tokenDeltas");
  }

  const executorObservedTokens = request.observeTokenBalances ?? [];
  const hasObservedToken = (tokLower: string): boolean =>
    executorObservedTokens.some(
      (entry) =>
        normAddr(entry.token, "observed token") === tokLower &&
        (typeof entry.account === "string"
          ? normAddr(entry.account, "observed account") === accountLower
          : entry.account.kind === "executor"),
    );

  const otherSet = new Set<string>();
  for (const tok of input.otherTokens ?? []) {
    const low = normAddr(tok, "other token");
    if (low !== tokenOutLower && low !== ZERO_ADDRESS) {
      otherSet.add(low);
    }
  }

  const rounding = input.executionRoundingRawUnits ?? 0n;
  assertExecutionRounding(rounding);

  if (tokenOutLower !== ZERO_ADDRESS) {
    if (!hasObservedToken(tokenOutLower)) {
      fail("claim proof request did not observe tokenOut");
    }
    const outRows = tokenDeltas.filter(
      (row) =>
        normAddr(row.token, "delta token") === tokenOutLower &&
        normAddr(row.account, "delta account") === accountLower,
    );
    if (outRows.length !== 1 || typeof outRows[0]!.delta !== "bigint") {
      fail("claim proof requires unique executor tokenOut delta");
    }
    if (!executionOutputMatches(outRows[0]!.delta, quotedSurplus, rounding)) {
      fail(
        `claim proof output delta ${outRows[0]!.delta} differs from quoted surplus ${quotedSurplus} (tolerance=${rounding})`,
      );
    }
  }

  const allowSiblingInflow = Boolean(input.allowSiblingPositiveInflow);
  for (const other of otherSet) {
    if (!hasObservedToken(other)) {
      fail(`claim proof request did not observe sibling token ${other}`);
    }
    const rows = tokenDeltas.filter(
      (row) =>
        normAddr(row.token, "delta token") === other &&
        normAddr(row.account, "delta account") === accountLower,
    );
    if (rows.length !== 1) {
      fail(`claim proof observed non-zero side effect on token ${other}`);
    }
    const d = rows[0]!.delta;
    if (allowSiblingInflow ? d < 0n : d !== 0n) {
      fail(`claim proof observed non-zero side effect on token ${other}`);
    }
  }

  // Also reject ANY unexpected non-zero token delta on any ERC20 at executor or elsewhere.
  for (const row of tokenDeltas) {
    const rowTok = normAddr(row.token, "delta token");
    const rowAcct = normAddr(row.account, "delta account");
    if (rowTok === tokenOutLower && rowAcct === accountLower) continue;
    if (allowSiblingInflow && rowAcct === accountLower && otherSet.has(rowTok) && row.delta >= 0n) continue;
    if (row.delta !== 0n) {
      fail(`claim proof forbids side-effect delta on token ${rowTok} (${row.delta})`);
    }
  }

  const nativeDeltas = result.effects?.nativeDeltas ?? [];
  if (tokenOutLower === ZERO_ADDRESS) {
    const nativeRows = nativeDeltas.filter(
      (row) => normAddr(row.account, "native account") === accountLower,
    );
    if (nativeRows.length !== 1 || !executionOutputMatches(nativeRows[0]!.delta, quotedSurplus, rounding)) {
      fail("native claim proof output delta mismatch");
    }
  } else {
    for (const row of nativeDeltas) {
      const rowAcct = normAddr(row.account, "native account");
      if (rowAcct === accountLower) {
        if (row.delta > 0n) {
          fail("claim proof forbids positive native ETH side effect");
        }
      } else if (row.delta !== 0n) {
        fail("claim proof forbids unexpected native ETH side effect on non-executor");
      }
    }
  }
}

export interface RunDeclarativeClaimProofInput {
  readonly transport: Pick<StrictSimulationTransport, "simulate">;
  readonly claimSemantics: ClaimFamilyPlugin["claim"];
  readonly source: CanonicalSource;
  readonly callerAuthority: CentralCallerAuthority;
  readonly target: string;
  readonly tokenOut: string;
  readonly otherTokens?: readonly string[];
  readonly sideKey?: string;
  readonly metadata?: CanonicalValue;
  readonly quotedSurplus: bigint;
  readonly executionRoundingRawUnits?: bigint;
  readonly allowSiblingPositiveInflow?: boolean;
  readonly executionMode?: "top-level" | "impersonated-call-frame" | "executor-program";
  readonly provenance?: TrustedTransportProvenance;
  readonly control?: AdapterWorkControl;
}

export async function runDeclarativeClaimProof(
  input: RunDeclarativeClaimProofInput,
): Promise<{
  readonly request: ClaimSimulationRequest;
  readonly result: AdapterRequestResult;
}> {
  if (!input.callerAuthority.executor) {
    fail("callerAuthority.executor is required");
  }
  const executor = normAddr(input.callerAuthority.executor, "executor");
  const calldata = input.claimSemantics.execution.buildCalldata({
    target: input.target,
    tokenOut: input.tokenOut,
    executor,
    recipient: executor,
    sideKey: input.sideKey,
    metadata: input.metadata,
  });
  const requestId = `claim-proof:${normAddr(input.target)}:${normAddr(input.tokenOut)}`;
  const request = buildDeclarativeClaimProofRequest({
    id: requestId,
    target: input.target,
    tokenOut: input.tokenOut,
    otherTokens: input.otherTokens,
    calldata,
    executionMode: input.executionMode,
  });
  const sim = await input.transport.simulate({
    request,
    source: input.source,
    callerAuthority: input.callerAuthority,
    control: input.control,
  });
  const result: AdapterRequestResult = Object.freeze({
    id: requestId,
    ok: true as const,
    completion: "returned" as const,
    source: input.source,
    data: sim.data,
    effects: sim.effects,
    provenance: input.provenance ?? Object.freeze({
      kind: "revm-strict" as const,
      fingerprint: `claim-proof:${input.source.hash.toLowerCase()}`,
    }),
  });
  verifyDeclarativeClaimProof({
    request,
    result,
    source: input.source,
    tokenOut: input.tokenOut,
    otherTokens: input.otherTokens,
    executor,
    quotedSurplus: input.quotedSurplus,
    executionRoundingRawUnits: input.executionRoundingRawUnits,
    allowSiblingPositiveInflow: input.allowSiblingPositiveInflow,
  });
  return Object.freeze({ request, result });
}

export interface VerifyEthSimulateV1ClaimProofInput {
  readonly rpcUrl: string;
  readonly claimSemantics: ClaimFamilyPlugin["claim"];
  readonly source: CanonicalSource;
  readonly executor: string;
  readonly target: string;
  readonly tokenOut: string;
  readonly otherTokens?: readonly string[];
  readonly sideKey?: string;
  readonly metadata?: CanonicalValue;
  readonly quotedSurplus: bigint;
  readonly executionRoundingRawUnits?: bigint;
  readonly allowSiblingPositiveInflow?: boolean;
  readonly prefixCalls?: readonly EthSimulateV1PrefixCall[];
  readonly blockOverrides?: {
    readonly number: string;
    readonly time: string;
    readonly baseFeePerGas?: string;
    readonly gasLimit?: string;
    readonly feeRecipient?: string;
  };
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/**
 * Verifies a claim proof via `eth_simulateV1` at canonical `source` (optionally after
 * `prefixCalls`, e.g. a backrun victim transaction), checking zero seeded input and
 * strict balance deltas through `verifyDeclarativeClaimProof`.
 */
export async function verifyEthSimulateV1ClaimProof(
  input: VerifyEthSimulateV1ClaimProofInput,
): Promise<{
  readonly request: ClaimSimulationRequest;
  readonly result: AdapterRequestResult;
}> {
  const executor = normAddr(input.executor, "executor");
  const target = normAddr(input.target, "target");
  const tokenOut = normAddr(input.tokenOut, "tokenOut");
  const calldata = input.claimSemantics.execution.buildCalldata({
    target,
    tokenOut,
    executor,
    recipient: executor,
    sideKey: input.sideKey,
    metadata: input.metadata,
  });
  const requestId = `claim-proof:${target}:${tokenOut}`;
  const request = buildDeclarativeClaimProofRequest({
    id: requestId,
    target,
    tokenOut,
    otherTokens: input.otherTokens,
    calldata,
    executionMode: "top-level",
  });

  const observedTokens = (request.observeTokenBalances ?? []).map((row) =>
    normAddr(row.token, "observed token"),
  );
  const balData = ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [executor]);
  const balanceCalls = observedTokens.map((tok) => ({
    from: BALANCE_READ_SENDER,
    to: tok,
    data: balData,
    value: "0x0",
    gas: "0x30d40",
    gasPrice: "0x0",
  }));
  const nativeBalCall = {
    from: BALANCE_READ_SENDER,
    to: NATIVE_BALANCE_OBSERVER,
    data: "0x",
    value: "0x0",
    gas: "0x10000",
    gasPrice: "0x0",
  };
  const normalizedPrefix = (input.prefixCalls ?? []).map((c) => ({
    from: c.from,
    to: c.to,
    data: c.data,
    value: c.value ?? "0x0",
    gas: c.gas ?? "0x1000000",
    ...(c.maxFeePerGas !== undefined
      ? {
          maxFeePerGas: c.maxFeePerGas,
          ...(c.maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas: c.maxPriorityFeePerGas } : {}),
        }
      : { gasPrice: c.gasPrice ?? "0x0" }),
    ...(c.type !== undefined ? { type: c.type } : {}),
    ...(c.accessList !== undefined ? { accessList: c.accessList } : {}),
    ...(c.authorizationList !== undefined ? { authorizationList: c.authorizationList } : {}),
    ...(c.blobVersionedHashes && c.blobVersionedHashes.length > 0
      ? { blobVersionedHashes: c.blobVersionedHashes }
      : {}),
  }));
  const claimCall = {
    from: executor,
    to: target,
    data: calldata,
    value: "0x0",
    gas: CLAIM_PROOF_GAS_LIMIT,
    gasPrice: "0x0",
  };
  const calls = [...normalizedPrefix, ...balanceCalls, nativeBalCall, claimCall, ...balanceCalls, nativeBalCall];
  const simCalls = await postEthSimulateV1({
    rpcUrl: input.rpcUrl,
    blockStateCalls: [
      {
        ...(input.blockOverrides ? { blockOverrides: input.blockOverrides } : {}),
        stateOverrides: {
          [executor]: { balance: MAX_SIM_NATIVE_BALANCE_HEX },
          [NATIVE_BALANCE_OBSERVER]: { code: nativeBalanceReaderCode(executor) },
        },
        calls,
      },
    ],
    sourceHash: input.source.hash,
    signal: input.signal,
    timeoutMs: input.timeoutMs ?? 8_000,
  });
  if (simCalls.length !== calls.length) {
    fail("eth_simulateV1 claim proof call count mismatch");
  }
  const pLen = normalizedPrefix.length;
  for (let i = 0; i < pLen; i++) {
    if (simCalls[i]?.status !== "0x1") {
      fail(`prefix call ${i} reverted during claim proof`);
    }
  }
  const preStart = pLen;
  const preNativeIdx = preStart + balanceCalls.length;
  const claimIdx = preNativeIdx + 1;
  const postStart = claimIdx + 1;
  const postNativeIdx = postStart + balanceCalls.length;
  const claimOut = simCalls[claimIdx];
  if (!claimOut || claimOut.status !== "0x1") {
    fail(`claim call reverted during proof: ${claimOut?.error?.message ?? "revert"}`);
  }
  const preNativeCall = simCalls[preNativeIdx];
  const postNativeCall = simCalls[postNativeIdx];
  if (preNativeCall?.status !== "0x1" || postNativeCall?.status !== "0x1") {
    fail("native ETH balance probe failed during claim proof");
  }
  const preNative = BigInt(preNativeCall.returnData && /^0x[0-9a-fA-F]{64}$/.test(preNativeCall.returnData) ? preNativeCall.returnData : "0x0");
  const postNative = BigInt(postNativeCall.returnData && /^0x[0-9a-fA-F]{64}$/.test(postNativeCall.returnData) ? postNativeCall.returnData : "0x0");

  const tokenDeltas: { readonly token: string; readonly account: string; readonly delta: bigint }[] = [];
  for (let i = 0; i < observedTokens.length; i++) {
    const preCall = simCalls[preStart + i];
    const postCall = simCalls[postStart + i];
    if (preCall?.status !== "0x1" || postCall?.status !== "0x1") {
      fail(`balance probe failed for ${observedTokens[i]}`);
    }
    const preBal = ERC20_BAL_IFACE.decodeFunctionResult("balanceOf", preCall.returnData ?? "0x")[0] as bigint;
    const postBal = ERC20_BAL_IFACE.decodeFunctionResult("balanceOf", postCall.returnData ?? "0x")[0] as bigint;
    tokenDeltas.push(
      Object.freeze({
        token: observedTokens[i]!,
        account: executor,
        delta: postBal - preBal,
      }),
    );
  }

  const result: AdapterRequestResult = Object.freeze({
    id: requestId,
    ok: true as const,
    completion: "returned" as const,
    source: input.source,
    data: claimOut.returnData ?? "0x",
    effects: Object.freeze({
      tokenDeltas: Object.freeze(tokenDeltas),
      nativeDeltas: Object.freeze([
        Object.freeze({
          account: executor,
          delta: postNative - preNative,
        }),
      ]),
    }),
    provenance: Object.freeze({
      kind: "revm-strict" as const,
      fingerprint: `eth-simulate-v1:${input.source.hash.toLowerCase()}`,
    }),
  });
  verifyDeclarativeClaimProof({
    request,
    result,
    source: input.source,
    tokenOut,
    otherTokens: input.otherTokens,
    executor,
    quotedSurplus: input.quotedSurplus,
    executionRoundingRawUnits: input.executionRoundingRawUnits,
    allowSiblingPositiveInflow: input.allowSiblingPositiveInflow,
  });
  return Object.freeze({ request, result });
}
