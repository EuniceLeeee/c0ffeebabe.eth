import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress, Interface, keccak256, toUtf8Bytes, ZeroAddress } from "ethers";
import { postJsonRpc } from "../../shared/state/state-backend.js";
import {
  ACCEPTANCE_BATCH_HARNESS_ADDRESS,
  callTracerTreeToParityTraces,
  runRevertIsolatedBatchTrace,
} from "../simulator/acceptance-batch-rpc.js";
import {
  PoolLegRefreshIndex,
  observePoolLegRefresh,
  type PoolLegBinding,
  type PoolLogScopes,
} from "../pool-leg-refresh.js";
import {
  familyTouchedScopeForSelector,
  productionLogScopeRegistry,
  productionPoolLogScopes,
} from "../venues/production-pool-log-scopes.js";
import type { BlockTouchedObservation } from "../blockscan-touched-state.js";
import {
  classifyExternalDependencyTouchFact,
  formatRule43SkipCounts,
  queryParquetExternalDependencyFacts,
  reconcileRule43TargetOutcomes,
  type ExternalContractLogFact,
  type Rule43MergeReconciliationOptions,
  type Rule43OutcomeStatus,
  type Rule43SkipCategory,
  type Rule43SkipCounts,
  type Rule43TargetReconciliation,
  type ZeroLogLeafWriteFact,
} from "../parquet-edge-touch-bindings.js";
import type { SqlExtraPoolTouch } from "../strict-production-runtime-session.js";
import type {
  ClaimBindingEntry,
  ClaimBindingStoreDocument,
  ClaimInstanceRow,
  ClaimTouchBindingRow,
  LoadedClaimTouchBindingsTable,
} from "../sql-claim-tables.js";
import type { ClaimFamilyPlugin } from "../venues/adapter-family-plugin.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { CanonicalValue } from "../venues/canonical-value.js";
import type { SelectorOracleTouchDeclaration } from "../venues/selector-native-definition.js";

const ZERO_ADDR = ZeroAddress.toLowerCase();
const WETH_LOWER = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const PERMIT2_LOWER = "0x000000000022d473030f116ddee9f6b43ac78ba3";
const ERC20_TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ERC20_APPROVAL_TOPIC0 = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const WETH_DEPOSIT_TOPIC0 = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WETH_WITHDRAWAL_TOPIC0 = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
const ERC20_BAL_IFACE = new Interface(["function balanceOf(address) view returns (uint256)"]);
const ERC20_BALANCE_OF_SEL = ERC20_BAL_IFACE.getFunction("balanceOf")!.selector.toLowerCase();
const SYNTHETIC_CLAIM_TARGET_EVENT_TOPIC0 = keccak256(toUtf8Bytes("mev:claim-gate4:target-state-change")).toLowerCase();
const SYNTHETIC_CLAIM_DEP_EVENT_TOPIC0 = keccak256(toUtf8Bytes("mev:claim-gate4:dependency-state-change")).toLowerCase();
const SYNTHETIC_PROBE_SENDER = "0x0000000000000000000000000000000000000001";

export const ORDINARY_CLAIM_ERC20_TOPIC0S: ReadonlySet<string> = new Set([
  ERC20_TRANSFER_TOPIC0,
  ERC20_APPROVAL_TOPIC0,
  WETH_DEPOSIT_TOPIC0,
  WETH_WITHDRAWAL_TOPIC0,
]);

const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

function normAddr(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const low = getAddress(raw).toLowerCase();
    return low === ZERO_ADDR ? null : low;
  } catch {
    return null;
  }
}

/**
 * Compute an immutable-address-masked runtime bytecode template hash:
 * walks EVM opcodes skipping PUSH1..PUSH32 immediate operands, zeroing out 20-byte
 * PUSH20 (`0x73`) literals and stripping trailing Solidity CBOR metadata so distinct
 * contract implementations cluster accurately while per-pair immutable token addresses
 * do not shatter one factory template into thousands of singletons.
 */
export function computeTemplateCodeHash(runtimeBytecodeHex: string): string {
  const clean = runtimeBytecodeHex.startsWith("0x")
    ? runtimeBytecodeHex.slice(2).toLowerCase()
    : runtimeBytecodeHex.toLowerCase();
  if (clean.length === 0 || clean.length % 2 !== 0) {
    return sha256Hex(Buffer.from(clean, "utf8"));
  }
  const bytes = Buffer.from(clean, "hex");
  // Strip Solidity CBOR metadata trailer if present (last 2 bytes = metadata length, bounded).
  let end = bytes.length;
  if (end >= 4) {
    const metaLen = (bytes[end - 2]! << 8) | bytes[end - 1]!;
    if (metaLen >= 16 && metaLen <= 128 && metaLen + 2 < end) {
      const start = end - 2 - metaLen;
      if (bytes[start] === 0xa2 || bytes[start] === 0xa3 || bytes[start] === 0xa1) {
        end = start;
      }
    }
  }
  const masked = Buffer.from(bytes.subarray(0, end));
  for (let pc = 0; pc < masked.length; pc++) {
    const op = masked[pc]!;
    if (op >= 0x60 && op <= 0x7f) {
      const pushLen = op - 0x5f;
      if (op === 0x73 && pc + 1 + 20 <= masked.length) {
        // Mask PUSH20 address constant (e.g. immutable token0/token1/factory).
        masked.fill(0, pc + 1, pc + 1 + 20);
      }
      pc += pushLen;
    }
  }
  return sha256Hex(masked);
}

export interface ClaimCallSubtreeTrace {
  readonly externalTargets: readonly string[];
  readonly staticCallTargets: readonly string[];
  readonly writeCallTargets: readonly string[];
  readonly callInputsByTarget: ReadonlyMap<string, readonly string[]>;
}

interface ParityTraceEntry {
  readonly type?: string;
  readonly action?: {
    readonly callType?: string;
    readonly from?: string;
    readonly to?: string;
    readonly input?: string;
  };
  readonly error?: string;
}

function collectParityTraceTargets(
  traces: readonly ParityTraceEntry[],
  excluded: ReadonlySet<string>,
): ClaimCallSubtreeTrace {
  const staticSet = new Set<string>();
  const writeSet = new Set<string>();
  const callInputsByTarget = new Map<string, string[]>();
  for (const t of traces) {
    if (t.error) continue;
    const to = normAddr(t.action?.to);
    if (!to || excluded.has(to) || to === WETH_LOWER || to === PERMIT2_LOWER) continue;
    const ct = String(t.action?.callType ?? t.type ?? "").toLowerCase();
    // Skip delegatecall/callcode: proxy implementation contracts execute in the caller proxy's
    // storage context and never hold independent state or emit logs under the implementation address.
    if (ct === "staticcall") {
      staticSet.add(to);
    } else if (ct === "call") {
      writeSet.add(to);
    } else {
      continue;
    }
    if (typeof t.action?.input === "string" && t.action.input.startsWith("0x") && t.action.input.length >= 10) {
      let arr = callInputsByTarget.get(to);
      if (!arr) {
        arr = [];
        callInputsByTarget.set(to, arr);
      }
      arr.push(t.action.input.toLowerCase());
    }
  }
  const all = new Set<string>([...staticSet, ...writeSet]);
  return {
    externalTargets: [...all].sort(),
    staticCallTargets: [...staticSet].sort(),
    writeCallTargets: [...writeSet].sort(),
    callInputsByTarget,
  };
}

function extractScopedAssetWordsFromInputs(
  inputs: readonly string[],
  excluded: ReadonlySet<string>,
): string[] {
  const out = new Set<string>();
  for (const hex of inputs) {
    if (!hex.startsWith("0x") || hex.length < 10 + 64) continue;
    for (let pos = 10; pos + 64 <= hex.length; pos += 64) {
      const word = hex.slice(pos, pos + 64);
      if (/^0{24}[0-9a-f]{40}$/i.test(word)) {
        const addr = `0x${word.slice(24).toLowerCase()}`;
        if (addr !== ZERO_ADDR && !excluded.has(addr)) {
          out.add(addr);
        }
      }
    }
  }
  return [...out].sort();
}

export type ClaimTraceCallFn = (input: {
  readonly to: string;
  readonly data: string;
  readonly blockTag: string;
}) => Promise<readonly ParityTraceEntry[]>;

export function createJsonRpcTraceCallFn(rpcUrl: string): ClaimTraceCallFn {
  return async ({ to, data, blockTag }) => {
    const res = await postJsonRpc(
      rpcUrl,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "trace_call",
        params: [{ from: "0x0000000000000000000000000000000000000001", to, data }, ["trace"], blockTag],
      },
      AbortSignal.timeout(30_000),
    );
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`trace_call HTTP ${res.statusCode}`);
    }
    const body = (res.body ?? {}) as {
      readonly error?: { readonly message?: string };
      readonly result?: { readonly trace?: ParityTraceEntry[] };
    };
    if (body.error) {
      throw new Error(`trace_call error: ${body.error.message ?? JSON.stringify(body.error)}`);
    }
    return Array.isArray(body.result?.trace) ? body.result!.trace : [];
  };
}

export type ClaimExternalObservabilityProbeResult = {
  readonly observable: boolean;
  readonly nonErc20LogCount: number;
  readonly logCount?: number;
  readonly writeCount?: number;
  readonly zeroLogWriteCount?: number;
  readonly coverageComplete?: boolean;
};

export type ClaimExternalObservabilityProbeFn = (input: {
  readonly address: string;
  readonly fromBlock: number;
  readonly toBlock: number;
}) => Promise<ClaimExternalObservabilityProbeResult>;

export function createJsonRpcObservabilityProbe(rpcUrl: string): ClaimExternalObservabilityProbeFn {
  return async ({ address, fromBlock, toBlock }) => {
    // Check recent bounded window (last 2,000 blocks) for any non-ordinary-ERC20 log emitted by `address`.
    const lo = Math.max(fromBlock, toBlock - 2_000);
    const res = await postJsonRpc(
      rpcUrl,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getLogs",
        params: [
          {
            address,
            fromBlock: `0x${lo.toString(16)}`,
            toBlock: `0x${toBlock.toString(16)}`,
          },
        ],
      },
      AbortSignal.timeout(30_000),
    );
    if (res.statusCode < 200 || res.statusCode >= 300) {
      return { observable: false, nonErc20LogCount: 0 };
    }
    const body = (res.body ?? {}) as {
      readonly result?: readonly { readonly topics?: readonly string[] }[];
    };
    const logs = Array.isArray(body.result) ? body.result : [];
    let nonErc20 = 0;
    for (const l of logs) {
      const t0 = String(l.topics?.[0] ?? "").toLowerCase();
      if (t0 && !ORDINARY_CLAIM_ERC20_TOPIC0S.has(t0)) nonErc20 += 1;
    }
    return { observable: nonErc20 > 0, nonErc20LogCount: nonErc20 };
  };
}

export interface ExtractClaimTouchBindingsInput {
  readonly instances: readonly ClaimInstanceRow[];
  readonly bindings: Readonly<Record<string, ClaimBindingEntry>>;
  readonly anchorBlock: number;
  readonly anchorSource?: CanonicalSource;
  readonly claimPlugin?: ClaimFamilyPlugin;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly rpcUrl?: string;
  readonly cacheDir?: string;
  readonly traceCall?: ClaimTraceCallFn;
  readonly probeObservability?: ClaimExternalObservabilityProbeFn;
  readonly externalContractFacts?: ReadonlyMap<string, Pick<ExternalContractLogFact, "logCount" | "nonErc20LogCount">>;
  readonly leafWriteFacts?: ReadonlyMap<string, Pick<ZeroLogLeafWriteFact, "writeCount" | "zeroLogWriteCount">>;
  readonly parquetStoreUri?: string;
  readonly oracleBySelector?: ReadonlyMap<string, SelectorOracleTouchDeclaration>;
  /** Optional pre-supplied external dependency map per claimInstanceKey (used by unit tests / Parquet subtree cache). */
  readonly precomputedDependenciesByKey?: ReadonlyMap<
    string,
    {
      readonly touches: readonly SqlExtraPoolTouch[];
      readonly silentExternalTargets?: readonly string[];
    }
  >;
  readonly allowEachBlockFallback?: boolean;
}

/**
 * Independent Claim Gate 4 touch-binding extractor:
 * - Operates strictly on Claim's own instances and `surplusFlow` read calls (NEVER reads Swap `edge-touch-bindings`
 *   and NEVER traces write-path `transfer()` ACL/RoleRegistry/Incentives hooks!).
 * - No `tokenIn` assumptions; preserves `Transfer(target -> to)` logs; emits an explicit row
 *   for EVERY approved `claimInstanceKey` (including empty `touches: []` when self-contained).
 */
export async function extractClaimTouchBindings(
  input: ExtractClaimTouchBindingsInput,
): Promise<readonly ClaimTouchBindingRow[]> {
  const customTraceCall = input.traceCall;
  const fallbackTraceCall = customTraceCall ?? (input.rpcUrl ? createJsonRpcTraceCallFn(input.rpcUrl) : undefined);
  // Only quarantine via probeObservability when explicitly supplied with zero-log-write proof;
  // idle/immutable proxy kernels emit 0 logs in short
  // windows and must be bound as normal call-target/log-emitter touches rather than quarantined.
  const probeObs = input.probeObservability;
  const blockTag = `0x${input.anchorBlock.toString(16)}`;
  const effectiveAnchorSource: CanonicalSource =
    input.anchorSource ??
    Object.freeze({
      number: input.anchorBlock,
      hash: "0x" + "0".repeat(64),
      generation: input.anchorBlock,
    });

  // Pre-batch & disk-cache all unique (to, data) Claim read traces via revert-isolated BatchTrace
  // (`debug_traceCall` 40 CU per 16 calls = 2.5 CU/call vs 75 CU/call Parity `trace_call` -> -96.7% CU!).
  const preBatchedTraces = new Map<string, readonly ParityTraceEntry[]>();
  const traceCachePath = input.cacheDir ? join(input.cacheDir, "verified-claim-trace-facts.json") : undefined;
  let diskTraceCache: Record<string, ParityTraceEntry[]> = {};
  let diskTraceCacheDirty = false;
  if (!customTraceCall && input.rpcUrl) {
    if (traceCachePath && existsSync(traceCachePath)) {
      try {
        const parsed = JSON.parse(readFileSync(traceCachePath, "utf8")) as {
          format?: string;
          anchorBlock?: number;
          entries?: Record<string, ParityTraceEntry[]>;
        };
        if (
          parsed.format === "verified-claim-trace-facts/v1" &&
          parsed.anchorBlock === input.anchorBlock &&
          parsed.entries &&
          typeof parsed.entries === "object"
        ) {
          diskTraceCache = { ...parsed.entries };
          for (const [k, v] of Object.entries(diskTraceCache)) {
            if (Array.isArray(v)) preBatchedTraces.set(k, v);
          }
        }
      } catch {
        // Recompute cleanly on corrupt cache.
      }
    }

    const neededCalls = new Map<string, { to: string; data: string }>();
    const seenTokenOuts = new Set<string>();
    for (const inst of input.instances) {
      const binding = input.bindings[inst.claimInstanceKey];
      if (!binding || input.precomputedDependenciesByKey?.get(inst.claimInstanceKey)) continue;
      const targetLow = inst.target.toLowerCase();
      const tokenOutLow = inst.tokenOut.toLowerCase();
      if (tokenOutLow !== ZERO_ADDR && !seenTokenOuts.has(tokenOutLow)) {
        seenTokenOuts.add(tokenOutLow);
        const balData = ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [getAddress(targetLow)]).toLowerCase();
        const k = `${tokenOutLow}:${balData}`;
        if (!preBatchedTraces.has(k)) neededCalls.set(k, { to: tokenOutLow, data: balData });
      }
      if (input.claimPlugin) {
        try {
          const surplusReqs = input.claimPlugin.claim.pricing.buildRequests({
            target: targetLow,
            tokenOut: tokenOutLow,
            sideKey: binding.sideKey,
            metadata: binding.metadata as CanonicalValue,
            source: effectiveAnchorSource,
          });
          for (const req of surplusReqs) {
            if (req.kind !== "eth-call") continue;
            const reqTo = req.to.toLowerCase();
            const reqData = req.data.toLowerCase();
            if (reqTo === tokenOutLow && reqData.startsWith(ERC20_BALANCE_OF_SEL)) continue;
            const k = `${reqTo}:${reqData}`;
            if (!preBatchedTraces.has(k)) neededCalls.set(k, { to: reqTo, data: reqData });
          }
        } catch {
          // Non-fatal
        }
      }
    }

    if (neededCalls.size > 0) {
      const rpcUrl = input.rpcUrl;
      const claimTraceRpc = async (method: string, params: readonly unknown[]): Promise<unknown> => {
        const res = await postJsonRpc(
          rpcUrl,
          { jsonrpc: "2.0", id: 1, method, params },
          AbortSignal.timeout(30_000),
        );
        if (res.statusCode < 200 || res.statusCode >= 300) {
          throw new Error(`claim batch trace ${method} HTTP ${res.statusCode}`);
        }
        const body = (res.body ?? {}) as { readonly error?: { readonly message?: string }; readonly result?: unknown };
        if (body.error) {
          throw new Error(`claim batch trace ${method} error: ${body.error.message ?? JSON.stringify(body.error)}`);
        }
        return body.result;
      };
      const entries = [...neededCalls.entries()];
      const BATCH_SIZE = 16;
      for (let start = 0; start < entries.length; start += BATCH_SIZE) {
        const slice = entries.slice(start, start + BATCH_SIZE);
        try {
          const batchTrees = await runRevertIsolatedBatchTrace({
            rpc: claimTraceRpc,
            blockTag,
            from: ACCEPTANCE_BATCH_HARNESS_ADDRESS,
            items: slice.map(([, req]) => ({ to: req.to, data: req.data, gasCap: 1_500_000n })),
          });
          for (let i = 0; i < slice.length; i++) {
            const tree = batchTrees[i];
            if (!tree) continue;
            const [k] = slice[i]!;
            const parity = callTracerTreeToParityTraces(tree);
            preBatchedTraces.set(k, parity);
            diskTraceCache[k] = parity;
            diskTraceCacheDirty = true;
          }
        } catch {
          // Individual items fall back cleanly to fallbackTraceCall below.
        }
      }
      if (diskTraceCacheDirty && traceCachePath) {
        try {
          mkdirSync(input.cacheDir!, { recursive: true });
          const tmp = `${traceCachePath}.tmp.${process.pid}.${randomUUID()}`;
          writeFileSync(
            tmp,
            JSON.stringify({
              format: "verified-claim-trace-facts/v1",
              anchorBlock: input.anchorBlock,
              entries: diskTraceCache,
            }) + "\n",
            "utf8",
          );
          renameSync(tmp, traceCachePath);
        } catch {
          // Non-fatal on read-only fixtures.
        }
      }
    }
  }

  const traceCall: ClaimTraceCallFn | undefined = fallbackTraceCall
    ? async (req) => {
        const k = `${req.to.toLowerCase()}:${req.data.toLowerCase()}`;
        const hit = preBatchedTraces.get(k);
        if (hit !== undefined) return hit;
        const fresh = await fallbackTraceCall(req);
        if (!customTraceCall && traceCachePath && fresh.length > 0) {
          preBatchedTraces.set(k, fresh);
        }
        return fresh;
      }
    : undefined;

  // Cache per-token balanceOf(holder) staticcall dependencies (deduped per tokenOut across all Claim instances)
  // and per-(to, data) surplusFlow read traces.
  const tokenDepsCache = new Map<
    string,
    { readonly targets: readonly string[]; readonly callInputsByTarget: ReadonlyMap<string, readonly string[]> }
  >();
  const readCallDepsCache = new Map<
    string,
    { readonly targets: readonly string[]; readonly callInputsByTarget: ReadonlyMap<string, readonly string[]> }
  >();
  const obsCache = new Map<string, ClaimExternalObservabilityProbeResult>();

  type PreparedClaimInstance =
    | {
        readonly kind: "pre";
        readonly inst: ClaimInstanceRow;
        readonly binding: ClaimBindingEntry;
        readonly pre: {
          readonly touches: readonly SqlExtraPoolTouch[];
          readonly silentExternalTargets?: readonly string[];
        };
      }
    | {
        readonly kind: "traced";
        readonly inst: ClaimInstanceRow;
        readonly binding: ClaimBindingEntry;
        readonly candidateExternalAddrs: ReadonlySet<string>;
        readonly candidateInputsByAddr: ReadonlyMap<string, readonly string[]>;
      };

  const prepared: PreparedClaimInstance[] = [];
  const allCandidateExternalAddrs = new Set<string>();

  for (const inst of input.instances) {
    const binding = input.bindings[inst.claimInstanceKey];
    if (!binding) continue;
    const targetLow = inst.target.toLowerCase();
    const tokenOutLow = inst.tokenOut.toLowerCase();

    const pre = input.precomputedDependenciesByKey?.get(inst.claimInstanceKey);
    if (pre) {
      prepared.push({ kind: "pre", inst, binding, pre });
      continue;
    }

    const candidateExternalAddrs = new Set<string>();
    const candidateInputsByAddr = new Map<string, string[]>();
    const recordDepInputs = (addr: string, inputs: readonly string[] | undefined) => {
      if (!inputs || inputs.length === 0) return;
      let arr = candidateInputsByAddr.get(addr);
      if (!arr) {
        arr = [];
        candidateInputsByAddr.set(addr, arr);
      }
      for (const h of inputs) arr.push(h);
    };
    const excludedSelf = new Set<string>([targetLow, tokenOutLow, ZERO_ADDR, WETH_LOWER, PERMIT2_LOWER]);

    // 1. Trace `tokenOut.balanceOf(target)` at anchorBlock to catch share-scaled / rebase external storage
    //    contracts (e.g. eETH -> EtherFi LiquidityPool, aWETH -> Aave Pool) with zero Swap noise.
    if (traceCall && tokenOutLow !== ZERO_ADDR) {
      let cachedTokenDeps = tokenDepsCache.get(tokenOutLow);
      if (!cachedTokenDeps) {
        try {
          const balData = ERC20_BAL_IFACE.encodeFunctionData("balanceOf", [getAddress(targetLow)]);
          const traces = await traceCall({ to: tokenOutLow, data: balData, blockTag });
          const collected = collectParityTraceTargets(traces, excludedSelf);
          cachedTokenDeps = {
            targets: Object.freeze(collected.externalTargets),
            callInputsByTarget: collected.callInputsByTarget,
          };
        } catch {
          cachedTokenDeps = { targets: Object.freeze([]), callInputsByTarget: new Map() };
        }
        tokenDepsCache.set(tokenOutLow, cachedTokenDeps);
      }
      for (const dep of cachedTokenDeps.targets) {
        if (!excludedSelf.has(dep)) {
          candidateExternalAddrs.add(dep);
          allCandidateExternalAddrs.add(dep);
          recordDepInputs(dep, cachedTokenDeps.callInputsByTarget.get(dep));
        }
      }
    }

    // 2. Trace all declarative `surplusFlow` read calls (excluding already-traced `tokenOut.balanceOf`)
    //    to catch any independent distributor / reward-controller / external vault read dependency
    //    without dragging in write-path `transfer()` ACL / RoleRegistry / Incentives hooks.
    if (traceCall && input.claimPlugin) {
      try {
        const surplusReqs = input.claimPlugin.claim.pricing.buildRequests({
          target: targetLow,
          tokenOut: tokenOutLow,
          sideKey: binding.sideKey,
          metadata: binding.metadata as CanonicalValue,
          source: effectiveAnchorSource,
        });
        for (const req of surplusReqs) {
          if (req.kind !== "eth-call") continue;
          const reqTo = req.to.toLowerCase();
          const reqData = req.data.toLowerCase();
          if (reqTo === tokenOutLow && reqData.startsWith(ERC20_BALANCE_OF_SEL)) continue;
          const cacheKey = `${reqTo}:${reqData}`;
          let cachedDeps = readCallDepsCache.get(cacheKey);
          if (!cachedDeps) {
            try {
              const traces = await traceCall({ to: reqTo, data: reqData, blockTag });
              const collected = collectParityTraceTargets(traces, excludedSelf);
              cachedDeps = {
                targets: Object.freeze(collected.externalTargets),
                callInputsByTarget: collected.callInputsByTarget,
              };
            } catch {
              cachedDeps = { targets: Object.freeze([]), callInputsByTarget: new Map() };
            }
            readCallDepsCache.set(cacheKey, cachedDeps);
          }
          for (const dep of cachedDeps.targets) {
            if (!excludedSelf.has(dep)) {
              candidateExternalAddrs.add(dep);
              allCandidateExternalAddrs.add(dep);
              recordDepInputs(dep, cachedDeps.callInputsByTarget.get(dep));
            }
          }
        }
      } catch {
        // Non-fatal: balanceOf trace & oracle still apply.
      }
    }

    prepared.push({
      kind: "traced",
      inst,
      binding,
      candidateExternalAddrs,
      candidateInputsByAddr,
    });
  }

  const resolvedExtFacts = new Map<string, Pick<ExternalContractLogFact, "logCount" | "nonErc20LogCount">>();
  if (input.externalContractFacts) {
    for (const [k, v] of input.externalContractFacts.entries()) {
      resolvedExtFacts.set(k.toLowerCase(), v);
    }
  }
  const resolvedLeafWrites = new Map<string, Pick<ZeroLogLeafWriteFact, "writeCount" | "zeroLogWriteCount">>();
  if (input.leafWriteFacts) {
    for (const [k, v] of input.leafWriteFacts.entries()) {
      resolvedLeafWrites.set(k.toLowerCase(), v);
    }
  }

  if (allCandidateExternalAddrs.size > 0) {
    if (probeObs) {
      for (const depAddr of [...allCandidateExternalAddrs].sort()) {
        if (!obsCache.has(depAddr)) {
          const res = await probeObs({ address: depAddr, fromBlock: input.fromBlock, toBlock: input.toBlock });
          obsCache.set(depAddr, res);
        }
      }
    } else if (input.parquetStoreUri) {
      const missingParquetAddrs = [...allCandidateExternalAddrs]
        .filter((addr) => {
          const ext = resolvedExtFacts.get(addr);
          if (!ext) return true;
          const logs = Math.max(ext.logCount ?? 0, ext.nonErc20LogCount ?? 0);
          return logs === 0 && !resolvedLeafWrites.has(addr);
        })
        .sort();
      if (missingParquetAddrs.length > 0) {
        const queried = await queryParquetExternalDependencyFacts({
          parquetStoreUri: input.parquetStoreUri,
          addresses: missingParquetAddrs,
          fromBlock: input.fromBlock,
          toBlock: input.toBlock,
        });
        for (const [k, v] of queried.externalContractFacts.entries()) resolvedExtFacts.set(k.toLowerCase(), v);
        for (const [k, v] of queried.leafWriteFacts.entries()) resolvedLeafWrites.set(k.toLowerCase(), v);
      }
    }
  }

  const rows: ClaimTouchBindingRow[] = [];
  for (const item of prepared) {
    const { inst, binding } = item;
    const targetLow = inst.target.toLowerCase();
    const tokenOutLow = inst.tokenOut.toLowerCase();

    if (item.kind === "pre") {
      const pre = item.pre;
      const silent = pre.silentExternalTargets ?? [];
      const quarantined = silent.length > 0 && !input.allowEachBlockFallback;
      const resourceKeys = Object.freeze(
        [
          ...new Set([
            binding.actionGroupKey,
            targetLow,
            ...pre.touches.map((t) => t.poolAddress.toLowerCase()),
          ]),
        ].sort(),
      );
      rows.push(
        Object.freeze({
          claimInstanceKey: inst.claimInstanceKey,
          selector: inst.selector.toLowerCase(),
          target: targetLow,
          tokenOut: tokenOutLow,
          actionGroupKey: binding.actionGroupKey,
          touches: Object.freeze([...pre.touches]),
          resourceKeys,
          quarantined,
          ...(silent.length > 0 ? { silentExternalTargets: Object.freeze([...silent].sort()) } : {}),
        }),
      );
      continue;
    }

    // 3. Classify each external address into observable, readonly-static, silent-mutable, or incomplete (fail-closed).
    const familyScope = familyTouchedScopeForSelector(inst.selector);
    const touches: SqlExtraPoolTouch[] = [];
    const silentExternalTargets: string[] = [];
    for (const depAddr of [...item.candidateExternalAddrs].sort()) {
      const depClass = classifyExternalDependencyTouchFact({
        extFact: resolvedExtFacts.get(depAddr),
        leafWriteFact: resolvedLeafWrites.get(depAddr),
        probeResult: obsCache.get(depAddr),
      });
      if (depClass === "unknown") {
        throw new Error(
          `Incomplete external dependency observability facts for ${depAddr} in ${input.fromBlock}..${input.toBlock}`,
        );
      }
      if (depClass === "readonly-static") {
        continue;
      }
      if (depClass === "silent-mutable") {
        silentExternalTargets.push(depAddr);
        continue;
      }
      if (
        (familyScope?.knownAssetScopedPools.has(depAddr) ?? false) ||
        productionLogScopeRegistry().knownAssetScopedPools.has(depAddr)
      ) {
        // Extract underlying reserve asset(s) from staticcall calldata (e.g. Aave V3 `getReserveNormalizedIncome(WETH)`)
        // so unrelated reserve events on Aave/Spark/Compound never false-wake this claim target.
        const extractedAssets = extractScopedAssetWordsFromInputs(
          item.candidateInputsByAddr.get(depAddr) ?? [],
          new Set([targetLow, depAddr, ZERO_ADDR]),
        );
        const scopedAssets =
          extractedAssets.length > 0
            ? extractedAssets
            : tokenOutLow !== ZERO_ADDR
              ? [tokenOutLow]
              : [];
        if (scopedAssets.length > 0) {
          touches.push(
            Object.freeze({
              poolAddress: depAddr,
              activity: {
                on: ["asset-scoped-pool"] as const,
                assets: Object.freeze(scopedAssets),
              },
            }),
          );
          continue;
        }
      }
      touches.push(
        Object.freeze({
          poolAddress: depAddr,
          activity: {
            on: ["call-target", "log-emitter"] as const,
            assets: [] as const,
          },
        }),
      );
    }

    const quarantined = silentExternalTargets.length > 0 && !input.allowEachBlockFallback;
    const resourceKeys = Object.freeze(
      [...new Set([binding.actionGroupKey, targetLow, ...touches.map((t) => t.poolAddress.toLowerCase())])].sort(),
    );
    rows.push(
      Object.freeze({
        claimInstanceKey: inst.claimInstanceKey,
        selector: inst.selector.toLowerCase(),
        target: targetLow,
        tokenOut: tokenOutLow,
        actionGroupKey: binding.actionGroupKey,
        touches: Object.freeze(touches),
        resourceKeys,
        quarantined,
        ...(silentExternalTargets.length > 0
          ? { silentExternalTargets: Object.freeze(silentExternalTargets) }
          : {}),
      }),
    );
  }

  rows.sort((a, b) => (a.claimInstanceKey < b.claimInstanceKey ? -1 : a.claimInstanceKey > b.claimInstanceKey ? 1 : 0));
  return Object.freeze(rows);
}

/**
 * Shared Claim `PoolLegRefreshIndex` builder used identically by Gate 4 audit AND live `ClaimRegistry`.
 * Keys legs by `actionGroupKey` so touching any side or external dependency wakes the full atomic group.
 */
export function buildClaimRefreshIndicesFromTables(input: {
  readonly instances: readonly ClaimInstanceRow[];
  readonly bindings: Readonly<Record<string, ClaimBindingEntry>>;
  readonly touchBindingsByKey: ReadonlyMap<string, ClaimTouchBindingRow>;
  /** Optional filter: when set, builds ONLY the dependency bindings for this external contract address. */
  readonly onlyDependencyAddress?: string;
}): {
  readonly pairAndDependencyIndex: PoolLegRefreshIndex;
  readonly tokenContractIndex: PoolLegRefreshIndex;
  readonly knownTargets: ReadonlySet<string>;
} {
  const onlyDepLow = input.onlyDependencyAddress ? normAddr(input.onlyDependencyAddress) : null;
  const pairAndDepBindings: PoolLegBinding[] = [];
  const tokenBindings: PoolLegBinding[] = [];
  const knownTargets = new Set<string>();
  const tokensByGroup = new Map<string, Set<string>>();
  const targetByGroup = new Map<string, string>();
  const extraSeenByGroup = new Map<string, Set<string>>();

  for (const inst of input.instances) {
    const binding = input.bindings[inst.claimInstanceKey];
    if (!binding) continue;
    const touchRow = input.touchBindingsByKey.get(inst.claimInstanceKey);
    if (touchRow?.quarantined) continue;

    const groupKey = binding.actionGroupKey;
    const targetLow = inst.target.toLowerCase();
    const tokenOutLow = inst.tokenOut.toLowerCase();
    knownTargets.add(targetLow);
    targetByGroup.set(groupKey, targetLow);

    let tokSet = tokensByGroup.get(groupKey);
    if (!tokSet) {
      tokSet = new Set<string>();
      tokensByGroup.set(groupKey, tokSet);
    }
    if (tokenOutLow !== ZERO_ADDR) tokSet.add(tokenOutLow);
    for (const other of binding.otherTokens) {
      const oLow = other.toLowerCase();
      if (oLow !== ZERO_ADDR) tokSet.add(oLow);
    }

    let seenExtra = extraSeenByGroup.get(groupKey);
    if (!seenExtra) {
      seenExtra = new Set<string>();
      extraSeenByGroup.set(groupKey, seenExtra);
    }
    for (const extra of touchRow?.touches ?? []) {
      const depAddr = normAddr(extra.poolAddress);
      if (!depAddr || depAddr === targetLow) continue;
      if (onlyDepLow && depAddr !== onlyDepLow) continue;
      const depKey = `${depAddr}:${extra.poolId ?? ""}:${extra.poolNamespace ?? ""}`;
      if (seenExtra.has(depKey)) continue;
      seenExtra.add(depKey);
      pairAndDepBindings.push({
        legId: groupKey,
        stateKey: groupKey,
        poolAddress: depAddr,
        poolId: extra.poolId ?? null,
        poolNamespace: extra.poolNamespace ?? null,
        activity: extra.activity ?? {
          on: extra.poolId != null ? ["pool-id-event"] : ["call-target", "log-emitter"],
          assets: [],
        },
      });
    }
  }

  if (!onlyDepLow) {
    for (const [groupKey, targetLow] of targetByGroup.entries()) {
      const assets = [...(tokensByGroup.get(groupKey) ?? [])].sort();
      pairAndDepBindings.push({
        legId: groupKey,
        stateKey: groupKey,
        poolAddress: targetLow,
        activity: {
          on: ["call-target", "log-emitter", "asset-transfer-endpoint"],
          assets,
        },
      });
      for (const tok of assets) {
        tokenBindings.push({
          legId: groupKey,
          stateKey: groupKey,
          poolAddress: tok,
          activity: {
            on: ["call-target", "log-emitter"],
            assets: [],
          },
        });
      }
    }
  }

  return {
    pairAndDependencyIndex: new PoolLegRefreshIndex(pairAndDepBindings),
    tokenContractIndex: new PoolLegRefreshIndex(tokenBindings),
    knownTargets,
  };
}

export function isOrdinaryNonTargetTokenLog(
  obs: BlockTouchedObservation,
  knownTargets: ReadonlySet<string>,
): boolean {
  if (obs.kind !== "log") return false;
  const topic0 = obs.topics[0]?.toLowerCase();
  if (!topic0 || !ORDINARY_CLAIM_ERC20_TOPIC0S.has(topic0)) return false;
  if (topic0 === WETH_DEPOSIT_TOPIC0 || topic0 === WETH_WITHDRAWAL_TOPIC0) {
    const holderTopic = obs.topics[1];
    if (typeof holderTopic === "string" && holderTopic.length === 66) {
      const holder = `0x${holderTopic.slice(-40)}`.toLowerCase();
      return !knownTargets.has(holder);
    }
    return false;
  }
  return true;
}

export function evaluateClaimRefreshObservations(
  indices: ReturnType<typeof buildClaimRefreshIndicesFromTables>,
  observations: readonly BlockTouchedObservation[],
  poolLogScopes: PoolLogScopes = productionPoolLogScopes(),
): ReadonlySet<string> {
  const hits = new Set<string>();
  for (const obs of observations) {
    const direct = observePoolLegRefresh(indices.pairAndDependencyIndex, obs, poolLogScopes);
    for (const id of direct.legIds) hits.add(id);
    if (obs.kind === "call" || !isOrdinaryNonTargetTokenLog(obs, indices.knownTargets)) {
      const tokHits = observePoolLegRefresh(indices.tokenContractIndex, obs, poolLogScopes);
      for (const id of tokHits.legIds) hits.add(id);
    }
  }
  return hits;
}

export interface ClaimRule43CausalTarget {
  readonly contractAddress: string;
  readonly selector: string;
  readonly totalTargets: number;
  readonly boundInstances: readonly ClaimInstanceRow[];
  readonly bindingFingerprint: string;
  /** Optional seed txHashes harvested from Discovery witnesses and shared Parquet `externalContractFacts`. */
  readonly candidateTxHashes?: readonly string[];
  readonly wakingCandidateTxHashes?: readonly string[];
}

export type ClaimRule43ProbeOutcome =
  | { readonly kind: "read"; readonly signature: string }
  | { readonly kind: "unprobeable" };

export interface ClaimRule43CausalScore {
  readonly evaluated: number;
  readonly changed: number;
  readonly changeRatio: number | null;
  readonly passed: boolean | null;
}

export interface ClaimRule43ContractOutcome {
  readonly contractAddress: string;
  readonly selector: string;
  readonly totalTargets: number;
  readonly evaluatedTargets: number;
  readonly changedTargets: number;
  readonly changeRatio: number | null;
  readonly sampledTxCount: number;
  readonly bestTxHash: string | null;
  readonly status: Rule43OutcomeStatus;
  /** True strictly when `status === "PASS"` (NEVER true for `INCONCLUSIVE` or `FAIL`). */
  readonly passed: boolean;
  readonly cached?: boolean;
  readonly failureReason?: string;
  readonly candidateTxCount?: number;
  readonly skipCounts?: Rule43SkipCounts;
  readonly primarySkipReason?: Rule43SkipCategory;
}

export const CLAIM_RULE43_MIN_CHANGE_RATIO = 0.25;
export const CLAIM_RULE43_MAX_SAMPLED_TARGETS = 16;
export const CLAIM_RULE43_MAX_WITNESS_TXS_PER_CONTRACT = 2;

export type ClaimRule43AggregateStatus = "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_EXECUTED";

export interface ClaimRule4AuditResult {
  readonly passed: boolean;
  readonly auditedInstances: number;
  readonly trackableInstances: number;
  readonly quarantinedKeys: readonly string[];
  readonly trackablePct: number;
  readonly precursorFixtureVerified: boolean;
  readonly failureReasons: readonly string[];
  readonly rule43Status?: ClaimRule43AggregateStatus;
  readonly causalPrecisionOutcomes?: readonly ClaimRule43ContractOutcome[];
  readonly reconciliation?: Rule43TargetReconciliation;
}

/**
 * Independent Claim Gate 4 (Streamlined 3-Rule Architecture matching Swap/Protocol/Credit):
 *   - Rule 4.1 (Completeness / 必达, 0-RPC): direct inflow, outflow Transfer preservation, target event,
 *     every extracted external dependency event (including asset-scoped events), and every family-declared
 *     `touched.json` `precursorFixtures` entry must wake `actionGroupKey`.
 *   - Rule 4.2 (Zero Blind Spots & 0ms Structural Scope Invariants / 零盲区, 0-RPC):
 *     quarantine untrackable silent external state (`trackablePct >= 85%`) and reject any unscoped binding
 *     on a declared scoped singleton / asset-scoped pool.
 *   - Rule 4.3 (Causal Precision Replay / 因果变值回放, executed asynchronously via `collectClaimRule43CausalTargets` +
 *     same-block/same-timestamp pre-tx vs post-tx `surplusRead` replay with permanent disk cache).
 */
export function evaluateClaimRule4(input: {
  readonly selector: string;
  readonly instances: readonly ClaimInstanceRow[];
  readonly bindings: Readonly<Record<string, ClaimBindingEntry>>;
  readonly touchRows: readonly ClaimTouchBindingRow[];
  readonly minTrackablePct?: number;
  readonly poolLogScopes?: PoolLogScopes;
}): ClaimRule4AuditResult {
  const minTrackablePct = input.minTrackablePct ?? 85;
  const selLow = input.selector.toLowerCase();
  const familyScope = familyTouchedScopeForSelector(selLow);
  const aggRegistry = productionLogScopeRegistry();
  const prodScopes = productionPoolLogScopes();
  const poolLogScopes =
    input.poolLogScopes && input.poolLogScopes !== prodScopes
      ? input.poolLogScopes
      : familyScope?.poolLogScopes ?? prodScopes;
  const touchByKey = new Map(input.touchRows.map((r) => [r.claimInstanceKey, r]));
  const failureReasons: string[] = [];
  const quarantinedKeys: string[] = [];

  const activeInstances = input.instances.filter(
    (inst) => inst.selector.toLowerCase() === selLow && Object.hasOwn(input.bindings, inst.claimInstanceKey),
  );
  const indices = buildClaimRefreshIndicesFromTables({
    instances: activeInstances,
    bindings: input.bindings,
    touchBindingsByKey: touchByKey,
  });

  const padAddr = (addr: string) => `0x000000000000000000000000${addr.replace(/^0x/, "").toLowerCase()}`;
  const externalSender = SYNTHETIC_PROBE_SENDER;

  let auditedInstances = 0;
  let trackableInstances = 0;

  for (const inst of activeInstances) {
    auditedInstances += 1;
    const binding = input.bindings[inst.claimInstanceKey]!;
    const touchRow = touchByKey.get(inst.claimInstanceKey);
    if (!touchRow) {
      failureReasons.push(`Rule 4.1 FAIL: missing claim-touch-bindings row for ${inst.claimInstanceKey}`);
      continue;
    }
    if (touchRow.quarantined) {
      quarantinedKeys.push(inst.claimInstanceKey);
      continue;
    }
    trackableInstances += 1;
    const targetLow = inst.target.toLowerCase();
    const tokenOutLow = inst.tokenOut.toLowerCase();
    const groupKey = binding.actionGroupKey;

    // Rule 4.1a Direct token inflow to target must wake actionGroupKey.
    if (tokenOutLow !== ZERO_ADDR) {
      const inflowHits = evaluateClaimRefreshObservations(
        indices,
        [
          {
            kind: "log",
            address: tokenOutLow,
            topics: [ERC20_TRANSFER_TOPIC0, padAddr(externalSender), padAddr(targetLow)],
            data: "0x" + "0".repeat(63) + "1",
          },
        ],
        poolLogScopes,
      );
      if (!inflowHits.has(groupKey)) {
        failureReasons.push(
          `Rule 4.1 FAIL: direct Transfer(${tokenOutLow} -> ${targetLow}) did not wake ${groupKey}`,
        );
      }

      // Rule 4.1b Witness outflow Transfer(target -> recipient) must NOT be stripped (preserves skim logs).
      const outflowHits = evaluateClaimRefreshObservations(
        indices,
        [
          {
            kind: "log",
            address: tokenOutLow,
            topics: [ERC20_TRANSFER_TOPIC0, padAddr(targetLow), padAddr(externalSender)],
            data: "0x" + "0".repeat(63) + "1",
          },
        ],
        poolLogScopes,
      );
      if (!outflowHits.has(groupKey)) {
        failureReasons.push(
          `Rule 4.1 FAIL: outflow Transfer(${targetLow} -> recipient) did not wake ${groupKey}`,
        );
      }
    }

    // Rule 4.1c Target reserve/state event must wake actionGroupKey.
    const targetEventHits = evaluateClaimRefreshObservations(
      indices,
      [
        {
          kind: "log",
          address: targetLow,
          topics: [SYNTHETIC_CLAIM_TARGET_EVENT_TOPIC0],
          data: "0x",
        },
      ],
      poolLogScopes,
    );
    if (!targetEventHits.has(groupKey)) {
      failureReasons.push(`Rule 4.1 FAIL: target state event on ${targetLow} did not wake ${groupKey}`);
    }

    // Rule 4.1d External dependency completeness + Rule 4.2 0ms known-singleton/asset-vault scoping invariant.
    for (const dep of touchRow.touches) {
      const depAddr = dep.poolAddress.toLowerCase();
      const isAssetScoped = Boolean(dep.activity?.on.includes("asset-scoped-pool"));
      const isPoolIdScoped = dep.poolId != null;

      if (
        !isAssetScoped &&
        !isPoolIdScoped &&
        ((familyScope?.knownScopedSingletons.has(depAddr) ?? false) ||
          (familyScope?.knownAssetScopedPools.has(depAddr) ?? false) ||
          aggRegistry.knownScopedSingletons.has(depAddr) ||
          aggRegistry.knownAssetScopedPools.has(depAddr))
      ) {
        failureReasons.push(
          `Rule 4.2 FAIL: known scoped singleton/asset vault ${depAddr} was bound unscoped on ${inst.claimInstanceKey}`,
        );
        continue;
      }

      if (isAssetScoped && (dep.activity?.assets.length ?? 0) > 0) {
        const assetAddr = dep.activity!.assets[0]!;
        const synthLog =
          familyScope?.syntheticAssetWitnessLog(depAddr, assetAddr) ??
          aggRegistry.syntheticAssetWitnessLog(depAddr, assetAddr);
        const assetScopedCandidates: BlockTouchedObservation[] = synthLog
          ? [
              {
                kind: "log",
                address: synthLog.address,
                topics: synthLog.topics,
                data: synthLog.data,
              },
            ]
          : [];
        const depHits =
          assetScopedCandidates.length > 0
            ? evaluateClaimRefreshObservations(indices, assetScopedCandidates, poolLogScopes)
            : new Set<string>();
        if (!depHits.has(groupKey)) {
          failureReasons.push(
            `Rule 4.1 FAIL: asset-scoped external dependency ${depAddr} (${assetAddr}) did not wake ${groupKey}`,
          );
        }
        continue;
      }

      const depHits = evaluateClaimRefreshObservations(
        indices,
        [
          {
            kind: "log",
            address: depAddr,
            topics: [SYNTHETIC_CLAIM_DEP_EVENT_TOPIC0],
            data: "0x",
          },
        ],
        poolLogScopes,
      );
      if (!depHits.has(groupKey)) {
        failureReasons.push(`Rule 4.1 FAIL: external dependency ${depAddr} event did not wake ${groupKey}`);
      }
    }
  }

  // Rule 4.1e Declarative family precursor regression fixtures (from family `touched.json`).
  let precursorFixtureVerified = true;
  for (const fixture of familyScope?.precursorFixtures ?? []) {
    const precursorObs: BlockTouchedObservation[] = fixture.logs.map((l) => ({
      kind: "log" as const,
      address: l.address,
      topics: l.topics,
      data: l.data,
      ...(l.transactionHash ? { transactionHash: l.transactionHash } : {}),
    }));
    const matchingInstances = activeInstances.filter(
      (inst) =>
        inst.target.toLowerCase() === fixture.target.toLowerCase() &&
        inst.tokenOut.toLowerCase() === fixture.tokenOut.toLowerCase() &&
        !touchByKey.get(inst.claimInstanceKey)?.quarantined,
    );
    if (matchingInstances.length > 0) {
      const precursorHits = evaluateClaimRefreshObservations(indices, precursorObs, poolLogScopes);
      for (const inst of matchingInstances) {
        const groupKey = input.bindings[inst.claimInstanceKey]!.actionGroupKey;
        if (!precursorHits.has(groupKey)) {
          precursorFixtureVerified = false;
          failureReasons.push(
            `Rule 4.1 FAIL: precursor fixture ${fixture.id} logs failed to wake ${groupKey}`,
          );
        }
      }
    } else {
      const synthKey = `claim-fixture:${fixture.id}`;
      const synthGroup = `${fixture.syntheticActionGroupPrefix}:${fixture.target.toLowerCase()}`;
      const synthIndices = buildClaimRefreshIndicesFromTables({
        instances: [
          {
            claimInstanceKey: synthKey,
            familyId: `selector-native-${selLow}`,
            chainId: 1,
            selector: selLow,
            target: fixture.target.toLowerCase(),
            poolNamespace: null,
            poolId: null,
            tokenOut: fixture.tokenOut.toLowerCase(),
            observations: 1,
            witnesses: [],
          },
        ],
        bindings: {
          [synthKey]: {
            claimInstanceKey: synthKey,
            selector: selLow,
            target: fixture.target.toLowerCase(),
            tokenOut: fixture.tokenOut.toLowerCase(),
            programKey: "parameters:" + "0".repeat(64),
            programId: fixture.programId,
            programHash: "0".repeat(64),
            sideKey: fixture.sideKey,
            otherTokens: fixture.otherTokens ?? [WETH_LOWER],
            metadata: { programId: fixture.programId, reserveIndex: 0 },
            actionGroupKey: synthGroup,
            anchorBlockHash: "0x" + "0".repeat(64),
          },
        },
        touchBindingsByKey: new Map([
          [
            synthKey,
            {
              claimInstanceKey: synthKey,
              selector: selLow,
              target: fixture.target.toLowerCase(),
              tokenOut: fixture.tokenOut.toLowerCase(),
              actionGroupKey: synthGroup,
              touches: fixture.externalTouches.map((et) => ({
                poolAddress: et.poolAddress.toLowerCase(),
                ...(et.poolId !== undefined ? { poolId: et.poolId } : {}),
                activity: {
                  on: et.on,
                  assets: et.assets ?? [],
                },
              })),
              resourceKeys: [
                synthGroup,
                fixture.target.toLowerCase(),
                ...fixture.externalTouches.map((et) => et.poolAddress.toLowerCase()),
              ],
              quarantined: false,
            },
          ],
        ]),
      });
      const synthHits = evaluateClaimRefreshObservations(synthIndices, precursorObs, poolLogScopes);
      if (!synthHits.has(synthGroup)) {
        precursorFixtureVerified = false;
        failureReasons.push(
          `Rule 4.1 FAIL: standalone precursor regression fixture ${fixture.id} failed`,
        );
      }
    }
  }

  // Rule 4.2 Zero silent untrackable external state threshold.
  const trackablePct = auditedInstances > 0 ? (trackableInstances / auditedInstances) * 100 : 100;
  if (auditedInstances > 0 && trackablePct < minTrackablePct) {
    failureReasons.push(
      `Rule 4.2 FAIL: claim trackable rate ${trackablePct.toFixed(2)}% (${trackableInstances}/${auditedInstances}) < ${minTrackablePct}%`,
    );
  }

  assert(typeof precursorFixtureVerified === "boolean");
  return Object.freeze({
    passed: failureReasons.length === 0 && precursorFixtureVerified,
    auditedInstances,
    trackableInstances,
    quarantinedKeys: Object.freeze(quarantinedKeys.sort()),
    trackablePct,
    precursorFixtureVerified,
    failureReasons: Object.freeze(failureReasons),
  });
}

/**
 * Claim Rule 4.3 Target Planner (0-RPC, deterministic):
 * Identifies every unscoped (`poolId: null`, non-`asset-scoped-pool`) external dependency contract `c`
 * waking `>= 2` distinct Claim targets within a selector family, producing a deterministic `bindingFingerprint`
 * for permanent disk caching.
 */
export function collectClaimRule43CausalTargets(input: {
  readonly selector: string;
  readonly instances: readonly ClaimInstanceRow[];
  readonly bindings: Readonly<Record<string, ClaimBindingEntry>>;
  readonly touchRows: readonly ClaimTouchBindingRow[];
  readonly externalContractFacts?: ReadonlyMap<string, ExternalContractLogFact>;
}): readonly ClaimRule43CausalTarget[] {
  const selLow = input.selector.toLowerCase();
  const touchByKey = new Map(input.touchRows.map((r) => [r.claimInstanceKey, r]));
  type Acc = {
    readonly targets: Set<string>;
    readonly instancesByKey: Map<string, ClaimInstanceRow>;
    readonly fpLines: Set<string>;
    readonly witnessBlockByHash: Map<string, number>;
  };
  const byContract = new Map<string, Acc>();

  for (const inst of input.instances) {
    if (inst.selector.toLowerCase() !== selLow) continue;
    if (!Object.hasOwn(input.bindings, inst.claimInstanceKey)) continue;
    const row = touchByKey.get(inst.claimInstanceKey);
    if (!row || row.quarantined) continue;
    const targetLow = inst.target.toLowerCase();
    const seenForInst = new Set<string>();

    for (const dep of row.touches) {
      if (dep.poolId != null) continue;
      if (dep.activity?.on.includes("asset-scoped-pool")) continue;
      const depAddr = normAddr(dep.poolAddress);
      if (!depAddr || depAddr === targetLow) continue;
      if (
        productionLogScopeRegistry().knownScopedSingletons.has(depAddr) ||
        productionLogScopeRegistry().knownAssetScopedPools.has(depAddr)
      ) {
        continue;
      }
      if (seenForInst.has(depAddr)) continue;
      seenForInst.add(depAddr);

      let acc = byContract.get(depAddr);
      if (!acc) {
        acc = {
          targets: new Set<string>(),
          instancesByKey: new Map(),
          fpLines: new Set<string>(),
          witnessBlockByHash: new Map(),
        };
        byContract.set(depAddr, acc);
      }
      acc.targets.add(targetLow);
      acc.instancesByKey.set(inst.claimInstanceKey, inst);
      const onList = [...(dep.activity?.on ?? ["call-target", "log-emitter"])].sort().join(",");
      acc.fpLines.add(`${inst.claimInstanceKey}|${targetLow}|${inst.tokenOut.toLowerCase()}|${onList}`);
      for (const w of inst.witnesses ?? []) {
        const h = typeof w.txHash === "string" ? w.txHash.toLowerCase() : "";
        if (!/^0x[0-9a-f]{64}$/.test(h)) continue;
        const blk = typeof w.blockNumber === "number" ? w.blockNumber : 0;
        const prevBlk = acc.witnessBlockByHash.get(h) ?? -1;
        if (blk > prevBlk) acc.witnessBlockByHash.set(h, blk);
      }
    }
  }

  const out: ClaimRule43CausalTarget[] = [];
  for (const contractAddress of [...byContract.keys()].sort()) {
    const acc = byContract.get(contractAddress)!;
    if (acc.targets.size < 2) continue;
    const boundInstances = [...acc.instancesByKey.values()].sort((a, b) =>
      a.claimInstanceKey.localeCompare(b.claimInstanceKey),
    );
    const bindingFingerprint = sha256Hex([...acc.fpLines].sort().join("\n"));
    const extFact = input.externalContractFacts?.get(contractAddress);
    const orderedTxs: string[] = [];
    const wakingTxs: string[] = [];
    const seenTx = new Set<string>();
    const pushTx = (raw: string, isWaking: boolean) => {
      const h = raw.toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(h) || seenTx.has(h)) return;
      seenTx.add(h);
      orderedTxs.push(h);
      if (isWaking) wakingTxs.push(h);
    };
    for (const h of extFact?.sampleWakeTxHashes ?? []) pushTx(h, true);
    for (const h of extFact?.sampleTxHashes ?? []) pushTx(h, false);
    for (const [h] of [...acc.witnessBlockByHash.entries()].sort((a, b) =>
      b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0]),
    )) {
      pushTx(h, false);
    }
    out.push(
      Object.freeze({
        contractAddress,
        selector: selLow,
        totalTargets: acc.targets.size,
        boundInstances: Object.freeze(boundInstances),
        bindingFingerprint,
        ...(orderedTxs.length > 0 ? { candidateTxHashes: Object.freeze(orderedTxs) } : {}),
        ...(wakingTxs.length > 0 ? { wakingCandidateTxHashes: Object.freeze(wakingTxs) } : {}),
      }),
    );
  }
  return Object.freeze(out);
}

/**
 * Samples up to `maxTargets` indirect Claim instances on distinct targets (excluding targets that
 * directly emitted a log in `tx_k.receipt.logs` or match `excludedContractAddress`).
 */
export function sampleIndirectClaimInstancesForRule43(
  boundInstances: readonly ClaimInstanceRow[],
  directLogAddresses: ReadonlySet<string>,
  excludedContractAddress: string,
  maxTargets = CLAIM_RULE43_MAX_SAMPLED_TARGETS,
): readonly ClaimInstanceRow[] {
  const excludedLow = excludedContractAddress.toLowerCase();
  const repByTarget = new Map<string, ClaimInstanceRow>();
  for (const inst of boundInstances) {
    const tLow = inst.target.toLowerCase();
    if (tLow === excludedLow || directLogAddresses.has(tLow)) continue;
    if (!repByTarget.has(tLow)) repByTarget.set(tLow, inst);
  }
  const sortedTargets = [...repByTarget.keys()].sort();
  if (sortedTargets.length <= maxTargets) {
    return sortedTargets.map((t) => repByTarget.get(t)!);
  }
  const picked: ClaimInstanceRow[] = [];
  for (let i = 0; i < maxTargets; i++) {
    const idx = Math.floor((i * sortedTargets.length) / maxTargets);
    picked.push(repByTarget.get(sortedTargets[idx]!)!);
  }
  return picked;
}

/**
 * Scores paired same-block, same-timestamp `Pre-tx_k` vs `Post-tx_k` Claim `surplusRead` outcomes.
 */
export function scoreClaimRule43CausalOutcomes(
  preOutcomes: readonly ClaimRule43ProbeOutcome[],
  postOutcomes: readonly ClaimRule43ProbeOutcome[],
  minChangeRatio = CLAIM_RULE43_MIN_CHANGE_RATIO,
): ClaimRule43CausalScore {
  const n = Math.min(preOutcomes.length, postOutcomes.length);
  let evaluated = 0;
  let changed = 0;
  for (let i = 0; i < n; i++) {
    const pre = preOutcomes[i]!;
    const post = postOutcomes[i]!;
    if (pre.kind === "unprobeable" || post.kind === "unprobeable") continue;
    evaluated += 1;
    if (pre.signature !== post.signature) changed += 1;
  }
  if (evaluated === 0) {
    return { evaluated: 0, changed: 0, changeRatio: null, passed: null };
  }
  const changeRatio = changed / evaluated;
  return {
    evaluated,
    changed,
    changeRatio,
    passed: changeRatio >= minChangeRatio,
  };
}

export function mergeClaimRule43IntoAuditResult(
  base: ClaimRule4AuditResult,
  outcomes: readonly ClaimRule43ContractOutcome[],
  options?: Rule43MergeReconciliationOptions,
): ClaimRule4AuditResult {
  const reconciliation = reconcileRule43TargetOutcomes(outcomes, options);
  if (outcomes.length === 0 && reconciliation.expectedCount === 0 && reconciliation.passed) {
    return Object.freeze({
      ...base,
      rule43Status: "PASS" as const,
      causalPrecisionOutcomes: Object.freeze([]),
      reconciliation,
    });
  }
  const reasons = [...base.failureReasons];
  let passed = base.passed;
  let hasFail = false;
  let hasNotExecuted = false;
  let hasInconclusive = false;
  for (const o of outcomes) {
    const status: Rule43OutcomeStatus = o.status ?? (o.passed ? "PASS" : "FAIL");
    if (status === "PASS") continue;
    passed = false;
    if (status === "FAIL") {
      hasFail = true;
      const reason =
        o.failureReason ??
        `Rule 4.3 FAIL (CAUSAL_TOUCH_NO_OP_FANOUT): unscoped shared contract ${o.contractAddress} woke ${o.totalTargets} claim targets in ${o.selector}, but only ${o.changedTargets}/${o.evaluatedTargets} (${((o.changeRatio ?? 0) * 100).toFixed(1)}%) sampled indirect targets changed surplus/read state across ${o.sampledTxCount} tx(s) (tx=${o.bestTxHash?.slice(0, 14) ?? "n/a"}...)`;
      if (!reasons.includes(reason)) reasons.push(reason);
    } else {
      hasInconclusive = true;
      const diagStr = formatRule43SkipCounts(o.skipCounts);
      const diagSuffix = diagStr.length > 0 ? `, diag=${diagStr}` : "";
      const reason =
        o.failureReason ??
        `Rule 4.3 INCONCLUSIVE: unscoped shared contract ${o.contractAddress} (${o.totalTargets} claim targets in ${o.selector}) could not complete causal replay verification (evaluated=${o.evaluatedTargets}, sampledTxs=${o.sampledTxCount}${diagSuffix}); fail-closed until causal proof passes`;
      if (!reasons.includes(reason)) reasons.push(reason);
    }
  }
  if (!reconciliation.passed) {
    passed = false;
    hasNotExecuted = true;
    for (const r of reconciliation.globalFailureReasons) {
      if (!reasons.includes(r)) reasons.push(r);
    }
  }
  const rule43Status: ClaimRule43AggregateStatus = hasFail
    ? "FAIL"
    : hasNotExecuted
      ? "NOT_EXECUTED"
      : hasInconclusive
        ? "INCONCLUSIVE"
        : "PASS";
  return Object.freeze({
    ...base,
    passed: passed && rule43Status === "PASS" && reconciliation.passed,
    rule43Status,
    failureReasons: Object.freeze(reasons),
    causalPrecisionOutcomes: Object.freeze([...outcomes]),
    reconciliation,
  });
}

export type ClaimTouchBindingsTableRef = LoadedClaimTouchBindingsTable;
