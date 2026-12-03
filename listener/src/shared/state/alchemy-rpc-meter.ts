export const ALCHEMY_DEFAULT_CU_RATE = 20;

export const ALCHEMY_PUBLISHED_CU_RATES: Readonly<Record<string, number>> = Object.freeze({
  eth_chainId: 0,
  eth_blockNumber: 10,
  eth_getBlockByNumber: 20,
  eth_getBlockByHash: 20,
  eth_getLogs: 60,
  eth_getBalance: 20,
  eth_getStorageAt: 20,
  eth_getCode: 20,
  eth_call: 26,
  eth_simulateV1: 40,
  debug_traceCall: 40,
  eth_getBlockReceipts: 20,
  debug_getRawHeader: 40,
  eth_estimateGas: 20,
  eth_gasPrice: 20,
  eth_maxPriorityFeePerGas: 10,
  eth_feeHistory: 20,
  eth_getTransactionReceipt: 20,
  eth_getTransactionByHash: 20,
  eth_sendRawTransaction: 40,
  eth_subscribe: 10,
});

export interface AlchemyMethodCounter {
  readonly calls: number;
  readonly cu: number;
}

export interface AlchemyRpcMeterSnapshot {
  readonly httpRequests: number;
  readonly rpcItems: number;
  readonly wsRequests: number;
  readonly wsPushEvents: number;
  readonly cu: number;
  readonly byMethod: Readonly<Record<string, AlchemyMethodCounter>>;
}

export interface AlchemyRpcMeterSummary {
  readonly http_requests: number;
  readonly rpc_items: number;
  readonly ws_requests: number;
  readonly ws_push_events: number;
  readonly cu: number;
  readonly by_method: Readonly<Record<string, AlchemyMethodCounter>>;
}

const LOOPBACK_ENDPOINT_RE = /^(?:https?|wss?):\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i;

let httpRequests = 0;
let rpcItems = 0;
let wsRequests = 0;
let wsPushEvents = 0;
let totalCu = 0;
const byMethod = new Map<string, { calls: number; cu: number }>();

/**
 * Returns true for loopback HTTP/WS endpoints (e.g. local Anvil/revm).
 * Avoids URL parsing so hot-path checks stay allocation-free.
 */
export function isLoopbackRpcEndpoint(endpoint?: string): boolean {
  if (endpoint === undefined) return false;
  return LOOPBACK_ENDPOINT_RE.test(endpoint);
}

function shouldSkipEndpoint(endpoint?: string): boolean {
  return (
    endpoint !== undefined &&
    isLoopbackRpcEndpoint(endpoint) &&
    process.env.SEARCHER_ALCHEMY_METER_LOOPBACK !== "1"
  );
}

function addMethodCharge(method: string, countItem: boolean): void {
  const rate = ALCHEMY_PUBLISHED_CU_RATES[method] ?? ALCHEMY_DEFAULT_CU_RATE;
  if (countItem) rpcItems += 1;
  totalCu += rate;
  const existing = byMethod.get(method);
  if (existing !== undefined) {
    existing.calls += 1;
    existing.cu += rate;
  } else {
    byMethod.set(method, { calls: 1, cu: rate });
  }
}

/**
 * Records one outbound JSON-RPC HTTP request payload (single or batch) using O(1)
 * in-memory counters. Never inspects or retains endpoint URLs beyond the loopback check.
 */
export function recordAlchemyJsonRpcPayload(payload: unknown, endpoint?: string): void {
  if (shouldSkipEndpoint(endpoint)) return;
  httpRequests += 1;
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i++) {
      const item = payload[i];
      if (item !== null && typeof item === "object") {
        const method = (item as { readonly method?: unknown }).method;
        if (typeof method === "string" && method.length > 0) {
          addMethodCharge(method, true);
        }
      }
    }
    return;
  }
  if (payload !== null && typeof payload === "object") {
    const method = (payload as { readonly method?: unknown }).method;
    if (typeof method === "string" && method.length > 0) {
      addMethodCharge(method, true);
    }
  }
}

/**
 * Records outbound WebSocket subscription requests and inbound newHeads push notifications.
 */
export function recordAlchemyWsEvent(
  kind: "eth_subscribe" | "newHeads_push",
  endpoint?: string,
): void {
  if (shouldSkipEndpoint(endpoint)) return;
  if (kind === "eth_subscribe") {
    wsRequests += 1;
    addMethodCharge("eth_subscribe", false);
    return;
  }
  wsPushEvents += 1;
}

/**
 * Captures a point-in-time frozen snapshot of cumulative Alchemy RPC/WS counters.
 */
export function snapshotAlchemyRpcMeter(): AlchemyRpcMeterSnapshot {
  const methodRecord: Record<string, AlchemyMethodCounter> = {};
  for (const [method, entry] of byMethod) {
    methodRecord[method] = Object.freeze({ calls: entry.calls, cu: entry.cu });
  }
  return Object.freeze({
    httpRequests,
    rpcItems,
    wsRequests,
    wsPushEvents,
    cu: totalCu,
    byMethod: Object.freeze(methodRecord),
  });
}

/**
 * Computes the delta summary between two Alchemy RPC meter snapshots, retaining only
 * methods with positive call counts in the interval.
 */
export function diffAlchemyRpcMeter(
  before: AlchemyRpcMeterSnapshot,
  after: AlchemyRpcMeterSnapshot,
): AlchemyRpcMeterSummary {
  const diffByMethod: Record<string, AlchemyMethodCounter> = {};
  for (const method of Object.keys(after.byMethod)) {
    const end = after.byMethod[method]!;
    const start = before.byMethod[method];
    const calls = end.calls - (start?.calls ?? 0);
    const cu = end.cu - (start?.cu ?? 0);
    if (calls > 0 || cu > 0) {
      diffByMethod[method] = Object.freeze({ calls, cu });
    }
  }
  return Object.freeze({
    http_requests: Math.max(0, after.httpRequests - before.httpRequests),
    rpc_items: Math.max(0, after.rpcItems - before.rpcItems),
    ws_requests: Math.max(0, after.wsRequests - before.wsRequests),
    ws_push_events: Math.max(0, after.wsPushEvents - before.wsPushEvents),
    cu: Math.max(0, after.cu - before.cu),
    by_method: Object.freeze(diffByMethod),
  });
}

/**
 * Formats a snapshot as cumulative telemetry matching the per-window summary schema.
 */
export function formatCumulativeAlchemyRpcMeter(
  snapshot: AlchemyRpcMeterSnapshot,
): AlchemyRpcMeterSummary {
  return Object.freeze({
    http_requests: snapshot.httpRequests,
    rpc_items: snapshot.rpcItems,
    ws_requests: snapshot.wsRequests,
    ws_push_events: snapshot.wsPushEvents,
    cu: snapshot.cu,
    by_method: snapshot.byMethod,
  });
}

/**
 * Resets process-local counters for deterministic unit tests.
 */
export function resetAlchemyRpcMeterForTest(): void {
  httpRequests = 0;
  rpcItems = 0;
  wsRequests = 0;
  wsPushEvents = 0;
  totalCu = 0;
  byMethod.clear();
}
