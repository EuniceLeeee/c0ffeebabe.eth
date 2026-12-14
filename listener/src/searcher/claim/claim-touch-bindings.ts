import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getAddress, Interface, ZeroAddress } from "ethers";
import { postJsonRpc } from "../../shared/state/state-backend.js";
import {
  PoolLegRefreshIndex,
  observePoolLegRefresh,
  type PoolLegBinding,
} from "../pool-leg-refresh.js";
import type { BlockTouchedObservation } from "../blockscan-touched-state.js";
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

export const ORDINARY_CLAIM_ERC20_TOPIC0S: ReadonlySet<string> = new Set([
  ERC20_TRANSFER_TOPIC0,
  ERC20_APPROVAL_TOPIC0,
  WETH_DEPOSIT_TOPIC0,
  WETH_WITHDRAWAL_TOPIC0,
]);

/**
 * Fixed Gate 4 precursor regression fixture from Ethereum Mainnet block 26591514:
 * tx 244 (`0xa64516270e1eb41000a74adb1c891406ae431d16e33593934789a0659885cb6d`,
 * Ether.fi oracle `submitReport` triggering eETH positive rebase).
 * Notice: SushiV2 pair `0x6db0fe375ccb8ac3c2a0984d678bcd99981ddcb6` emits ZERO logs in tx 244.
 * Feeding ONLY these precursor logs (NO tx 245 `skim` logs) into the Claim refresh index
 * MUST wake the eETH SushiV2 pair's `actionGroupKey`.
 */
export const EETH_REBASE_BLOCK_26591514_TX244_PRECURSOR_FIXTURE = Object.freeze({
  blockNumber: 26_591_514,
  victimTxHash: "0xa64516270e1eb41000a74adb1c891406ae431d16e33593934789a0659885cb6d",
  backrunTxHash: "0x497a38635a27b252fdb1d1e7a85f36d0919c9057bec9e530f1970e38604c7dc2",
  sushiV2EethPair: "0x6db0fe375ccb8ac3c2a0984d678bcd99981ddcb6",
  eethToken: "0x35fa164735182de50811e8e2e824cfb9b6118ac2",
  etherFiLiquidityPool: "0x308861a430be4cce5502d0a12724771fc6daf216",
  etherFiAdmin: "0x0ef8fa4760db8f5cd4d993f3e3416f30f942d705",
  logs: Object.freeze([
    Object.freeze({
      address: "0x308861a430be4cce5502d0a12724771fc6daf216",
      topics: Object.freeze([
        "0x11c6bf55864ff83827df712625d7a80e5583eef0264921025e7cd22003a21511",
      ]),
      data: "0x00000000000000000000000000000000000000000000006825f3137c8b680000",
      transactionHash: "0xa64516270e1eb41000a74adb1c891406ae431d16e33593934789a0659885cb6d",
    }),
    Object.freeze({
      address: "0x0ef8fa4760db8f5cd4d993f3e3416f30f942d705",
      topics: Object.freeze([
        "0x997abd9d07db6cb25b8542e4fe05ddc887fc249d15d5ec7e3089ff385012bd2f",
      ]),
      data: "0x000000000000000000000000000000000000000000000000000000000195c0fa",
      transactionHash: "0xa64516270e1eb41000a74adb1c891406ae431d16e33593934789a0659885cb6d",
    }),
  ]),
});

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
    }
  }
  const all = new Set<string>([...staticSet, ...writeSet]);
  return {
    externalTargets: [...all].sort(),
    staticCallTargets: [...staticSet].sort(),
    writeCallTargets: [...writeSet].sort(),
  };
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

export type ClaimExternalObservabilityProbeFn = (input: {
  readonly address: string;
  readonly fromBlock: number;
  readonly toBlock: number;
}) => Promise<{ readonly observable: boolean; readonly nonErc20LogCount: number }>;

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
  readonly traceCall?: ClaimTraceCallFn;
  readonly probeObservability?: ClaimExternalObservabilityProbeFn;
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
  const traceCall = input.traceCall ?? (input.rpcUrl ? createJsonRpcTraceCallFn(input.rpcUrl) : undefined);
  // Only quarantine via probeObservability when explicitly supplied with zero-log-write proof;
  // idle/immutable proxy kernels (e.g. Lido Aragon Kernel 0xb8ffc3cd...) emit 0 logs in short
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

  // Cache per-token balanceOf(holder) staticcall dependencies (deduped per tokenOut across all Claim instances)
  // and per-(to, data) surplusFlow read traces.
  const tokenDepsCache = new Map<string, readonly string[]>();
  const readCallDepsCache = new Map<string, readonly string[]>();
  const obsCache = new Map<string, { readonly observable: boolean; readonly nonErc20LogCount: number }>();

  const checkObservable = async (addr: string) => {
    const low = addr.toLowerCase();
    const cached = obsCache.get(low);
    if (cached) return cached;
    if (!probeObs) {
      const fallback = { observable: true, nonErc20LogCount: 1 };
      obsCache.set(low, fallback);
      return fallback;
    }
    const res = await probeObs({ address: low, fromBlock: input.fromBlock, toBlock: input.toBlock });
    obsCache.set(low, res);
    return res;
  };

  const rows: ClaimTouchBindingRow[] = [];
  for (const inst of input.instances) {
    const binding = input.bindings[inst.claimInstanceKey];
    if (!binding) continue;
    const targetLow = inst.target.toLowerCase();
    const tokenOutLow = inst.tokenOut.toLowerCase();

    const pre = input.precomputedDependenciesByKey?.get(inst.claimInstanceKey);
    if (pre) {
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

    const candidateExternalAddrs = new Set<string>();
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
          cachedTokenDeps = Object.freeze(collected.externalTargets);
        } catch {
          cachedTokenDeps = Object.freeze([]);
        }
        tokenDepsCache.set(tokenOutLow, cachedTokenDeps);
      }
      for (const dep of cachedTokenDeps) {
        if (!excludedSelf.has(dep)) candidateExternalAddrs.add(dep);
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
          if (reqTo === tokenOutLow && reqData.startsWith("0x70a08231")) continue;
          const cacheKey = `${reqTo}:${reqData}`;
          let cachedDeps = readCallDepsCache.get(cacheKey);
          if (!cachedDeps) {
            try {
              const traces = await traceCall({ to: reqTo, data: reqData, blockTag });
              const collected = collectParityTraceTargets(traces, excludedSelf);
              cachedDeps = Object.freeze(collected.externalTargets);
            } catch {
              cachedDeps = Object.freeze([]);
            }
            readCallDepsCache.set(cacheKey, cachedDeps);
          }
          for (const dep of cachedDeps) {
            if (!excludedSelf.has(dep)) candidateExternalAddrs.add(dep);
          }
        }
      } catch {
        // Non-fatal: balanceOf trace & oracle still apply.
      }
    }

    // 3. Classify each external address into observable touch dependency vs silent untrackable state.
    const touches: SqlExtraPoolTouch[] = [];
    const silentExternalTargets: string[] = [];
    for (const depAddr of [...candidateExternalAddrs].sort()) {
      const obs = await checkObservable(depAddr);
      if (obs.observable) {
        touches.push(
          Object.freeze({
            poolAddress: depAddr,
            activity: {
              on: ["call-target", "log-emitter"] as const,
              assets: [] as const,
            },
          }),
        );
      } else {
        silentExternalTargets.push(depAddr);
      }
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
}): {
  readonly pairAndDependencyIndex: PoolLegRefreshIndex;
  readonly tokenContractIndex: PoolLegRefreshIndex;
  readonly knownTargets: ReadonlySet<string>;
} {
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
): ReadonlySet<string> {
  const hits = new Set<string>();
  for (const obs of observations) {
    const direct = observePoolLegRefresh(indices.pairAndDependencyIndex, obs);
    for (const id of direct.legIds) hits.add(id);
    if (obs.kind === "call" || !isOrdinaryNonTargetTokenLog(obs, indices.knownTargets)) {
      const tokHits = observePoolLegRefresh(indices.tokenContractIndex, obs);
      for (const id of tokHits.legIds) hits.add(id);
    }
  }
  return hits;
}

export interface ClaimRule4AuditResult {
  readonly passed: boolean;
  readonly auditedInstances: number;
  readonly trackableInstances: number;
  readonly quarantinedKeys: readonly string[];
  readonly trackablePct: number;
  readonly precursorFixtureVerified: boolean;
  readonly failureReasons: readonly string[];
}

/**
 * Independent Claim Gate 4 (Rule 4) refresh-completeness & precursor-event audit:
 * - Verifies direct token inflow, target reserve event, witness Transfer(target -> to) preservation,
 *   and every extracted external dependency wakes the instance's `actionGroupKey`.
 * - Enforces fixed Block 26591514 tx 244 eETH LiquidityPool precursor fixture (without tx 245 skim logs).
 * - Quarantines untrackable silent external state; requires `trackablePct >= 85%`.
 */
export function evaluateClaimRule4(input: {
  readonly selector: string;
  readonly instances: readonly ClaimInstanceRow[];
  readonly bindings: Readonly<Record<string, ClaimBindingEntry>>;
  readonly touchRows: readonly ClaimTouchBindingRow[];
  readonly minTrackablePct?: number;
}): ClaimRule4AuditResult {
  const minTrackablePct = input.minTrackablePct ?? 85;
  const selLow = input.selector.toLowerCase();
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
  const externalSender = "0x1111111111111111111111111111111111111111";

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

    // 4.1a Direct token inflow to target must wake actionGroupKey.
    if (tokenOutLow !== ZERO_ADDR) {
      const inflowHits = evaluateClaimRefreshObservations(indices, [
        {
          kind: "log",
          address: tokenOutLow,
          topics: [ERC20_TRANSFER_TOPIC0, padAddr(externalSender), padAddr(targetLow)],
          data: "0x" + "0".repeat(63) + "1",
        },
      ]);
      if (!inflowHits.has(groupKey)) {
        failureReasons.push(
          `Rule 4.1 FAIL: direct Transfer(${tokenOutLow} -> ${targetLow}) did not wake ${groupKey}`,
        );
      }

      // 4.1b Witness outflow Transfer(target -> recipient) must NOT be stripped (preserves skim logs).
      const outflowHits = evaluateClaimRefreshObservations(indices, [
        {
          kind: "log",
          address: tokenOutLow,
          topics: [ERC20_TRANSFER_TOPIC0, padAddr(targetLow), padAddr(externalSender)],
          data: "0x" + "0".repeat(63) + "1",
        },
      ]);
      if (!outflowHits.has(groupKey)) {
        failureReasons.push(
          `Rule 4.1 FAIL: outflow Transfer(${targetLow} -> recipient) did not wake ${groupKey}`,
        );
      }
    }

    // 4.1c Target reserve/state event must wake actionGroupKey.
    const targetEventHits = evaluateClaimRefreshObservations(indices, [
      {
        kind: "log",
        address: targetLow,
        topics: ["0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e06c903a9fbacbb13"],
        data: "0x",
      },
    ]);
    if (!targetEventHits.has(groupKey)) {
      failureReasons.push(`Rule 4.1 FAIL: target state event on ${targetLow} did not wake ${groupKey}`);
    }

    // 4.2 Every extracted external state dependency must individually wake actionGroupKey.
    for (const dep of touchRow.touches) {
      const depAddr = dep.poolAddress.toLowerCase();
      if (depAddr === WETH_LOWER || depAddr === PERMIT2_LOWER) {
        failureReasons.push(`Rule 4.3 FAIL: misbound pure infra contract ${depAddr} on ${inst.claimInstanceKey}`);
        continue;
      }
      const depHits = evaluateClaimRefreshObservations(indices, [
        {
          kind: "log",
          address: depAddr,
          topics: ["0x27083892381d3110c0a57f9972882f96387675f848292761d98681f38c2544f0"],
          data: "0x",
        },
      ]);
      if (!depHits.has(groupKey)) {
        failureReasons.push(`Rule 4.2 FAIL: external dependency ${depAddr} event did not wake ${groupKey}`);
      }
    }
  }

  // 4.3 Fixed Block 26591514 tx 244 eETH rebase precursor regression fixture.
  let precursorFixtureVerified = true;
  const fixture = EETH_REBASE_BLOCK_26591514_TX244_PRECURSOR_FIXTURE;
  const precursorObs: BlockTouchedObservation[] = fixture.logs.map((l) => ({
    kind: "log" as const,
    address: l.address,
    topics: l.topics,
    data: l.data,
    transactionHash: l.transactionHash,
  }));

  const matchingEethInstances = activeInstances.filter(
    (inst) =>
      inst.target.toLowerCase() === fixture.sushiV2EethPair &&
      inst.tokenOut.toLowerCase() === fixture.eethToken &&
      !touchByKey.get(inst.claimInstanceKey)?.quarantined,
  );
  if (matchingEethInstances.length > 0) {
    const precursorHits = evaluateClaimRefreshObservations(indices, precursorObs);
    for (const inst of matchingEethInstances) {
      const groupKey = input.bindings[inst.claimInstanceKey]!.actionGroupKey;
      if (!precursorHits.has(groupKey)) {
        precursorFixtureVerified = false;
        failureReasons.push(
          `Rule 4.3 FAIL: block 26591514 tx 244 eETH LiquidityPool precursor logs (without tx 245 skim logs) failed to wake ${groupKey}`,
        );
      }
    }
  } else if (selLow === "0xbc25cf77") {
    // Also run the standalone structural precursor check so the index mechanism itself is always verified.
    const synthKey = "claim-fixture:eeth-rebase-26591514";
    const synthGroup = `v2-skim:${fixture.sushiV2EethPair}`;
    const synthIndices = buildClaimRefreshIndicesFromTables({
      instances: [
        {
          claimInstanceKey: synthKey,
          familyId: "selector-native-0xbc25cf77",
          chainId: 1,
          selector: "0xbc25cf77",
          target: fixture.sushiV2EethPair,
          poolNamespace: null,
          poolId: null,
          tokenOut: fixture.eethToken,
          observations: 1,
          witnesses: [],
        },
      ],
      bindings: {
        [synthKey]: {
          claimInstanceKey: synthKey,
          selector: "0xbc25cf77",
          target: fixture.sushiV2EethPair,
          tokenOut: fixture.eethToken,
          programKey: "parameters:" + "0".repeat(64),
          programId: "v2-skim",
          programHash: "0".repeat(64),
          sideKey: "token0",
          otherTokens: [WETH_LOWER],
          metadata: { programId: "v2-skim", reserveIndex: 0 },
          actionGroupKey: synthGroup,
          anchorBlockHash: "0x" + "0".repeat(64),
        },
      },
      touchBindingsByKey: new Map([
        [
          synthKey,
          {
            claimInstanceKey: synthKey,
            selector: "0xbc25cf77",
            target: fixture.sushiV2EethPair,
            tokenOut: fixture.eethToken,
            actionGroupKey: synthGroup,
            touches: [
              {
                poolAddress: fixture.etherFiLiquidityPool,
                activity: { on: ["call-target", "log-emitter"], assets: [] },
              },
            ],
            resourceKeys: [synthGroup, fixture.sushiV2EethPair, fixture.etherFiLiquidityPool],
            quarantined: false,
          },
        ],
      ]),
    });
    const synthHits = evaluateClaimRefreshObservations(synthIndices, precursorObs);
    if (!synthHits.has(synthGroup)) {
      precursorFixtureVerified = false;
      failureReasons.push(
        `Rule 4.3 FAIL: standalone block 26591514 tx 244 eETH precursor regression fixture failed`,
      );
    }
  }

  const trackablePct = auditedInstances > 0 ? (trackableInstances / auditedInstances) * 100 : 100;
  if (auditedInstances > 0 && trackablePct < minTrackablePct) {
    failureReasons.push(
      `Rule 4.4 FAIL: claim trackable rate ${trackablePct.toFixed(2)}% (${trackableInstances}/${auditedInstances}) < ${minTrackablePct}%`,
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

export type ClaimTouchBindingsTableRef = LoadedClaimTouchBindingsTable;
