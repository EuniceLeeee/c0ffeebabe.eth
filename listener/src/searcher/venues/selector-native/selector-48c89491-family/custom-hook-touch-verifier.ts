import { Interface } from "ethers";
import { ADDR } from "../../../../shared/constants/addresses.js";
import type { SqlPriceEdge } from "../../../sql-edge-price-index.js";
import type { SqlExtraPoolTouch } from "../../../strict-production-runtime-session.js";
import { collectTraceStatefulTargets } from "../../../sql-oracle-touch-dependencies.js";

const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const NATIVE_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const WETH_LOWER = ADDR.WETH.toLowerCase();

const UNISWAP_V4_POOL_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";
const UNISWAP_V4_BEFORE_SWAP_RETURNS_DELTA_BIT = 0x0008;
const UNISWAP_V4_STUB_CODE = "0x60406000f3";
const UNISWAP_V4_HOOK_TRACE_BALANCE = "0xde0b6b3a7640000";
const UNISWAP_V4_HOOK_TRACE_GAS = "0x100000";
const UNISWAP_V4_PROBE_SENDER = "0x1111111111111111111111111111111111111111";
const UNISWAP_V4_MIN_SQRT_PRICE_LIMIT = 4295128740n;
const UNISWAP_V4_MAX_SQRT_PRICE_LIMIT = 1461446703485210103287273052203988822378723970341n;
const UNISWAP_V4_BEFORE_SWAP_IFACE = new Interface([
  "function beforeSwap(address sender, (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, bytes hookData)",
]);

interface V4HookPoolKeyObserved {
  readonly currency0: string;
  readonly currency1: string;
  readonly fee: number;
  readonly tickSpacing: number;
  readonly hooks: string;
}

function readObservedV4PoolKey(
  edge: Pick<SqlPriceEdge, "selector" | "poolAddress" | "executionParamEvidence">,
): V4HookPoolKeyObserved | null {
  if (edge.selector.toLowerCase() !== "0x48c89491") return null;
  if (edge.poolAddress.toLowerCase() !== UNISWAP_V4_POOL_MANAGER) return null;
  const ev = edge.executionParamEvidence;
  if (!ev || ev.consensus !== "uniform" || !Array.isArray(ev.recipes)) return null;
  let currency0: string | undefined;
  let currency1: string | undefined;
  let feeStr: string | undefined;
  let tickSpacingStr: string | undefined;
  let hooks: string | undefined;
  for (const recipe of ev.recipes) {
    for (const obs of recipe.observed) {
      if (typeof obs.value !== "string") continue;
      if (obs.key === "descriptor.poolKey.currency0") currency0 = obs.value.toLowerCase();
      else if (obs.key === "descriptor.poolKey.currency1") currency1 = obs.value.toLowerCase();
      else if (obs.key === "descriptor.poolKey.fee") feeStr = obs.value;
      else if (obs.key === "descriptor.poolKey.tickSpacing") tickSpacingStr = obs.value;
      else if (obs.key === "descriptor.poolKey.hooks") hooks = obs.value.toLowerCase();
    }
  }
  if (!currency0 || !currency1 || !hooks || feeStr === undefined || tickSpacingStr === undefined) return null;
  if (!ADDRESS_RE.test(currency0) || !ADDRESS_RE.test(currency1) || !ADDRESS_RE.test(hooks)) return null;
  if (hooks === ZERO_ADDRESS) return null;
  const fee = Number(feeStr);
  const tickSpacing = Number(tickSpacingStr);
  if (!Number.isSafeInteger(fee) || !Number.isSafeInteger(tickSpacing)) return null;
  return { currency0, currency1, fee, tickSpacing, hooks };
}

/**
 * Family-owned (`0x48c89491` Uniswap V4) startup/verification dependency discovery for dedicated
 * custom-curve / aggregator hooks (`BEFORE_SWAP_RETURNS_DELTA`, any fee incl. dynamic-fee, any
 * tickSpacing, low fan-out `<= maxEdgesPerHook`). Lives inside `selector-48c89491-family/` so central
 * `sql-oracle-touch-dependencies.ts` remains 100% protocol-agnostic.
 */
export async function resolveUniswapV4CustomHookTouchDependencies(input: {
  readonly edges: readonly Pick<
    SqlPriceEdge,
    "candidateInstanceKey" | "selector" | "poolAddress" | "tokenIn" | "tokenOut" | "hookData" | "executionParamEvidence"
  >[];
  readonly traceCall: (
    to: string,
    data: string,
    from: string,
    options?: { readonly gas?: string; readonly stateOverrides?: Record<string, unknown> },
  ) => Promise<unknown>;
  readonly signal?: AbortSignal;
  readonly concurrency?: number;
  readonly maxEdgesPerHook?: number;
  readonly maxUnderlyingTargetsPerHook?: number;
}): Promise<ReadonlyMap<string, readonly SqlExtraPoolTouch[]>> {
  const maxEdgesPerHook = input.maxEdgesPerHook ?? 16;
  const maxTargets = input.maxUnderlyingTargetsPerHook ?? 16;

  const hookEdgeCounts = new Map<string, number>();
  const parsedByEdge = new Map<
    string,
    {
      readonly edge: (typeof input.edges)[number];
      readonly key: V4HookPoolKeyObserved;
    }
  >();
  for (const edge of input.edges) {
    const key = readObservedV4PoolKey(edge);
    if (!key) continue;
    hookEdgeCounts.set(key.hooks, (hookEdgeCounts.get(key.hooks) ?? 0) + 1);
    parsedByEdge.set(edge.candidateInstanceKey, { edge, key });
  }
  if (parsedByEdge.size === 0) return new Map();

  type ProbeGroup = {
    readonly probeKey: string;
    readonly poolKey: V4HookPoolKeyObserved;
    readonly hookData: string;
    readonly edgeIds: string[];
  };
  const groups = new Map<string, ProbeGroup>();
  for (const [edgeId, { edge, key }] of parsedByEdge) {
    const count = hookEdgeCounts.get(key.hooks) ?? 0;
    if (count > maxEdgesPerHook) continue;
    const low14 = Number.parseInt(key.hooks.slice(-4), 16) & 0x3fff;
    if ((low14 & UNISWAP_V4_BEFORE_SWAP_RETURNS_DELTA_BIT) === 0) continue;
    // V3 B2: every BEFORE_SWAP_RETURNS_DELTA hook is probed, including dynamic-fee (0x800000) and
    // non-unit tickSpacing pools; only the per-hook fan-out guard limits coverage.
    const hookData =
      typeof edge.hookData === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(edge.hookData)
        ? edge.hookData.toLowerCase()
        : "0x";
    const probeKey = `${key.hooks}:${key.currency0}:${key.currency1}:${key.fee}:${key.tickSpacing}:${hookData}`;
    let group = groups.get(probeKey);
    if (!group) {
      group = { probeKey, poolKey: key, hookData, edgeIds: [] };
      groups.set(probeKey, group);
    }
    group.edgeIds.push(edgeId);
  }
  if (groups.size === 0) return new Map();

  const groupList = [...groups.values()];
  const results = new Map<string, readonly SqlExtraPoolTouch[]>();
  const workerCount = Math.max(1, Math.min(input.concurrency ?? 16, groupList.length));
  let cursor = 0;

  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      input.signal?.throwIfAborted();
      const idx = cursor++;
      if (idx >= groupList.length) return;
      const group = groupList[idx]!;
      const { poolKey, hookData } = group;
      const excluded = new Set<string>([
        UNISWAP_V4_POOL_MANAGER,
        poolKey.hooks,
        poolKey.currency0,
        poolKey.currency1,
        WETH_LOWER,
        ZERO_ADDRESS,
        NATIVE_SENTINEL,
      ]);
      const stateless = new Set<string>();
      const discoveredTargets = new Set<string>();

      const stateOverrides: Record<string, unknown> = {
        [UNISWAP_V4_POOL_MANAGER]: { code: UNISWAP_V4_STUB_CODE },
        [poolKey.hooks]: { balance: UNISWAP_V4_HOOK_TRACE_BALANCE },
      };

      const runDirection = async (zeroForOne: boolean): Promise<void> => {
        input.signal?.throwIfAborted();
        const data = UNISWAP_V4_BEFORE_SWAP_IFACE.encodeFunctionData("beforeSwap", [
          UNISWAP_V4_PROBE_SENDER,
          [poolKey.currency0, poolKey.currency1, poolKey.fee, poolKey.tickSpacing, poolKey.hooks],
          [
            zeroForOne,
            -10_000_000_000_000_000n,
            zeroForOne ? UNISWAP_V4_MIN_SQRT_PRICE_LIMIT : UNISWAP_V4_MAX_SQRT_PRICE_LIMIT,
          ],
          hookData,
        ]);
        let trace: unknown;
        try {
          trace = await input.traceCall(poolKey.hooks, data, UNISWAP_V4_POOL_MANAGER, {
            gas: UNISWAP_V4_HOOK_TRACE_GAS,
            stateOverrides,
          });
        } catch (err) {
          if (input.signal?.aborted) throw err;
          return;
        }
        if (!trace) return;
        collectTraceStatefulTargets(trace, excluded, stateless, (touch) => {
          if (discoveredTargets.size < maxTargets) {
            discoveredTargets.add(touch.poolAddress.toLowerCase());
          }
        });
      };

      await runDirection(true);
      if (discoveredTargets.size === 0) {
        await runDirection(false);
      }

      const touchActivity = Object.freeze({
        on: Object.freeze(["call-target", "log-emitter"] as const),
        assets: Object.freeze([] as const),
      });
      const touches: SqlExtraPoolTouch[] = [
        Object.freeze({ poolAddress: poolKey.hooks, poolId: null, activity: touchActivity }),
      ];
      for (const addr of [...discoveredTargets].sort()) {
        touches.push(Object.freeze({ poolAddress: addr, poolId: null, activity: touchActivity }));
      }
      const frozenTouches = Object.freeze(touches);
      for (const edgeId of group.edgeIds) {
        results.set(edgeId, frozenTouches);
      }
    }
  });

  await Promise.all(workers);
  return results;
}
