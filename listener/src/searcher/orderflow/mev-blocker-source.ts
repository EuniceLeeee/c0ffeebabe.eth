import { createHash } from "node:crypto";
import {
  parseHexQuantity,
  scrubBackrunSecrets,
  toHexQuantity,
  type BackrunCollector,
  type BackrunPendingTxEvent,
} from "../backrun/types.js";
import type { ObservedTxJournalEvent } from "./observed-orderflow-journal.js";

export const DEFAULT_MEV_BLOCKER_WS_URL = "wss://searchers.mevblocker.io";
export const ALLOWED_MEV_BLOCKER_HOSTS: ReadonlySet<string> = new Set([
  "searchers.mevblocker.io",
  "rpc.mevblocker.io",
]);

const MIN_CONTRACT_TX_GAS = 45_000n;
const MAX_SEEN_HASHES = 16_384;
const MAX_SENDER_CACHE = 4_096;
const MAX_REVERT_CACHE_PER_BLOCK = 4_096;
const DEFAULT_RPC_TIMEOUT_MS = 5_000;

/**
 * Physical domain allowlist guard: per MEV Blocker Searcher Terms §4,
 * confidential order flow and bundles must NEVER leave MEV Blocker's
 * designated endpoints.
 */
export function assertMevBlockerEndpointAllowed(
  endpointUrl: string,
  options?: { readonly allowLocalhostForTests?: boolean },
): URL {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new Error(`Invalid MEV Blocker endpoint URL`);
  }
  const host = parsed.hostname.toLowerCase();
  const protocolOk =
    parsed.protocol === "wss:" ||
    parsed.protocol === "https:" ||
    (options?.allowLocalhostForTests === true &&
      (parsed.protocol === "ws:" || parsed.protocol === "http:") &&
      (host === "127.0.0.1" || host === "localhost" || host === "::1"));
  const hostOk =
    ALLOWED_MEV_BLOCKER_HOSTS.has(host) ||
    (options?.allowLocalhostForTests === true &&
      (host === "127.0.0.1" || host === "localhost" || host === "::1"));
  if (!protocolOk || !hostOk) {
    throw new Error(
      `MEV Blocker isolation violation: refused non-MEV-Blocker endpoint host=${host} protocol=${parsed.protocol}`,
    );
  }
  return parsed;
}

export interface MevBlockerWsClientOptions {
  readonly wsUrl?: string;
  readonly apiKey: string;
  readonly allowLocalhostForTests?: boolean;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly minContractGas?: bigint;
  readonly onOrderflowObserved?: (ev: ObservedTxJournalEvent) => void;
  readonly onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

export interface MevBlockerSendBundleParams {
  readonly txs: readonly string[];
  readonly blockNumber: number;
  readonly replacementUuid?: string;
}

interface PendingRpcCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function revertCacheKey(to: string, data: string): string {
  const sel = data.length >= 10 ? data.slice(0, 10).toLowerCase() : data.toLowerCase();
  const digest = createHash("sha256").update(data.toLowerCase()).digest("hex").slice(0, 24);
  return `${to.toLowerCase()}:${sel}:${digest}`;
}

export class MevBlockerWsCollector implements BackrunCollector {
  readonly name = "mev-blocker-ws";
  readonly wsUrl: string;

  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private nextRpcId = 1;
  private subscriptionId: string | null = null;
  private readonly handlers = new Set<(tx: BackrunPendingTxEvent) => void>();
  private readonly pendingRpc = new Map<number, PendingRpcCall>();
  private readonly seenHashes = new Set<string>();
  private readonly senderPending = new Map<string, Map<bigint, BackrunPendingTxEvent>>();
  private revertCacheBlock = -1;
  private readonly revertCacheKeys = new Set<string>();

  // Telemetry counters
  public framesReceived = 0;
  public txEventsReceived = 0;
  public duplicateDropped = 0;
  public staticFilteredDropped = 0;
  public revertCacheHits = 0;
  public reconnectCount = 0;

  constructor(private readonly opts: MevBlockerWsClientOptions) {
    const trimmedKey = opts.apiKey?.trim();
    if (!trimmedKey) {
      throw new Error("MEV_BLOCKER_KEY is required for MevBlockerWsCollector");
    }
    this.wsUrl = opts.wsUrl?.trim() || DEFAULT_MEV_BLOCKER_WS_URL;
    assertMevBlockerEndpointAllowed(this.wsUrl, {
      allowLocalhostForTests: opts.allowLocalhostForTests,
    });
  }

  private log(level: "info" | "warn" | "error", msg: string): void {
    const clean = scrubBackrunSecrets(msg, { apiKey: this.opts.apiKey });
    if (this.opts.onLog) {
      this.opts.onLog(level, clean);
      return;
    }
    const line = `[ofa/mev-blocker-ws] ${clean}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  onPendingTx(handler: (tx: BackrunPendingTxEvent) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  getSubscriptionId(): string | null {
    return this.subscriptionId;
  }

  recordBlockRevert(blockNumber: number, tx: Pick<BackrunPendingTxEvent, "to" | "data">): void {
    if (!tx.to || !tx.data || tx.data === "0x") return;
    if (blockNumber !== this.revertCacheBlock) {
      this.revertCacheBlock = blockNumber;
      this.revertCacheKeys.clear();
    }
    if (this.revertCacheKeys.size >= MAX_REVERT_CACHE_PER_BLOCK) {
      this.revertCacheKeys.clear();
    }
    this.revertCacheKeys.add(revertCacheKey(tx.to, tx.data));
  }

  isKnownBlockRevert(blockNumber: number, tx: Pick<BackrunPendingTxEvent, "to" | "data">): boolean {
    if (!tx.to || !tx.data || tx.data === "0x") return false;
    if (blockNumber !== this.revertCacheBlock) return false;
    const hit = this.revertCacheKeys.has(revertCacheKey(tx.to, tx.data));
    if (hit) this.revertCacheHits++;
    return hit;
  }

  getPendingSenderTx(from: string, nonce: bigint): BackrunPendingTxEvent | undefined {
    return this.senderPending.get(from.toLowerCase())?.get(nonce);
  }

  pruneSenderNoncesBelow(from: string, onChainNonce: bigint): void {
    const map = this.senderPending.get(from.toLowerCase());
    if (!map) return;
    for (const nonce of [...map.keys()]) {
      if (nonce < onChainNonce) map.delete(nonce);
    }
    if (map.size === 0) this.senderPending.delete(from.toLowerCase());
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connectOnce(true);
  }

  private async connectOnce(awaitInitialAck: boolean): Promise<void> {
    if (this.stopped) return;
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    this.subscriptionId = null;

    let resolveInitial: (() => void) | undefined;
    let rejectInitial: ((err: Error) => void) | undefined;
    const initialPromise = awaitInitialAck
      ? new Promise<void>((res, rej) => {
          resolveInitial = res;
          rejectInitial = rej;
        })
      : Promise.resolve();

    ws.addEventListener("open", () => {
      this.attempt = 0;
      const subId = this.nextRpcId++;
      this.registerPendingRpc(subId, this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS)
        .then((res) => {
          if (typeof res === "string" && res.length > 0) {
            this.subscriptionId = res;
            this.log("info", `subscribed to ${this.wsUrl} subId=${res}`);
            resolveInitial?.();
          } else {
            const err = new Error("MEV Blocker eth_subscribe returned invalid subscription id");
            rejectInitial?.(err);
          }
        })
        .catch((err) => {
          const safe = err instanceof Error ? err : new Error(String(err));
          this.log("error", `eth_subscribe failed: ${safe.message}`);
          rejectInitial?.(safe);
          try {
            ws.close();
          } catch {
            // Ignore.
          }
        });
      // Send API key directly in eth_subscribe params (never log payload).
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: subId,
          method: "eth_subscribe",
          params: [this.opts.apiKey.trim()],
        }),
      );
    });

    ws.addEventListener("message", (evt) => {
      this.framesReceived++;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(String(evt.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof parsed.id === "number" && this.pendingRpc.has(parsed.id)) {
        const pending = this.pendingRpc.get(parsed.id)!;
        this.pendingRpc.delete(parsed.id);
        clearTimeout(pending.timer);
        if (parsed.error && typeof parsed.error === "object") {
          const e = parsed.error as { code?: unknown; message?: unknown };
          pending.reject(
            new Error(
              `MEV Blocker RPC error code=${String(e.code ?? "?")} msg=${scrubBackrunSecrets(String(e.message ?? "unknown"), { apiKey: this.opts.apiKey })}`,
            ),
          );
        } else {
          pending.resolve(parsed.result);
        }
        return;
      }
      if (parsed.method === "eth_subscription" && parsed.params && typeof parsed.params === "object") {
        const result = (parsed.params as Record<string, unknown>).result;
        if (result && typeof result === "object") {
          this.handleIncomingTx(result as Record<string, unknown>);
        }
      }
    });

    ws.addEventListener("error", () => {
      this.log("warn", `WebSocket error on ${this.wsUrl}`);
    });

    ws.addEventListener("close", (evt) => {
      if (this.ws === ws) this.ws = null;
      this.subscriptionId = null;
      this.failAllPendingRpc(new Error(`MEV Blocker WS closed code=${evt.code}`));
      if (rejectInitial) {
        const rej = rejectInitial;
        rejectInitial = undefined;
        rej(new Error(`MEV Blocker WS closed before subscribe ack code=${evt.code}`));
      }
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });

    await initialPromise;
    resolveInitial = undefined;
    rejectInitial = undefined;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const base = this.opts.reconnectBaseMs ?? 500;
    const max = this.opts.reconnectMaxMs ?? 15_000;
    const delay = Math.min(max, base * Math.pow(2, Math.min(this.attempt, 6)));
    this.attempt++;
    this.reconnectCount++;
    this.log("warn", `reconnecting in ${delay}ms (attempt=${this.attempt})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce(false).catch((err) => {
        this.log("error", `reconnect failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, delay);
  }

  private registerPendingRpc(id: number, timeoutMs: number): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`MEV Blocker WS RPC timeout after ${timeoutMs}ms (id=${id})`));
      }, timeoutMs);
      this.pendingRpc.set(id, { resolve, reject, timer });
    });
  }

  private failAllPendingRpc(error: Error): void {
    for (const [id, pending] of this.pendingRpc) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingRpc.delete(id);
    }
  }

  private handleIncomingTx(raw: Record<string, unknown>): void {
    const hash = typeof raw.hash === "string" ? raw.hash.toLowerCase() : "";
    const from = typeof raw.from === "string" ? raw.from.toLowerCase() : "";
    if (!/^0x[0-9a-f]{64}$/.test(hash) || !/^0x[0-9a-f]{40}$/.test(from)) return;

    if (this.seenHashes.has(hash)) {
      this.duplicateDropped++;
      return;
    }
    if (this.seenHashes.size >= MAX_SEEN_HASHES) {
      this.seenHashes.clear();
    }
    this.seenHashes.add(hash);
    this.txEventsReceived++;

    const to = typeof raw.to === "string" && /^0x[0-9a-f]{40}$/i.test(raw.to) ? raw.to.toLowerCase() : null;
    const data = typeof raw.data === "string" ? raw.data.toLowerCase() : typeof raw.input === "string" ? raw.input.toLowerCase() : "0x";
    const value = typeof raw.value === "string" ? raw.value : "0x0";
    const gas = typeof raw.gas === "string" ? raw.gas : "0x0";
    const nonce = typeof raw.nonce === "string" ? raw.nonce : "0x0";

    const ev: BackrunPendingTxEvent = {
      source: "mev-blocker",
      receivedAtMs: Date.now(),
      hash,
      from,
      to,
      data,
      value,
      gas,
      nonce,
      ...(typeof raw.maxFeePerGas === "string" ? { maxFeePerGas: raw.maxFeePerGas } : {}),
      ...(typeof raw.maxPriorityFeePerGas === "string" ? { maxPriorityFeePerGas: raw.maxPriorityFeePerGas } : {}),
      ...(typeof raw.gasPrice === "string" ? { gasPrice: raw.gasPrice } : {}),
      ...(typeof raw.type === "string" ? { type: raw.type } : {}),
      ...(typeof raw.chainId === "string" ? { chainId: raw.chainId } : {}),
      ...(Array.isArray(raw.accessList) ? { accessList: raw.accessList as BackrunPendingTxEvent["accessList"] } : {}),
      ...(Array.isArray(raw.authorizationList)
        ? { authorizationList: raw.authorizationList as BackrunPendingTxEvent["authorizationList"] }
        : {}),
    };

    // Always index into per-sender pending cache (including approve txs with small gas!)
    // so nonce+1 swaps can chain against their pending prerequisite tx.
    const nonceBig = parseHexQuantity(nonce);
    if (nonceBig !== null) {
      if (this.senderPending.size >= MAX_SENDER_CACHE && !this.senderPending.has(from)) {
        const oldestKey = this.senderPending.keys().next().value;
        if (oldestKey !== undefined) this.senderPending.delete(oldestKey);
      }
      let byNonce = this.senderPending.get(from);
      if (!byNonce) {
        byNonce = new Map();
        this.senderPending.set(from, byNonce);
      }
      byNonce.set(nonceBig, ev);
      if (byNonce.size > 16) {
        const oldestNonce = byNonce.keys().next().value;
        if (oldestNonce !== undefined) byNonce.delete(oldestNonce);
      }
    }

    // Fast static pre-filter before downstream simulation:
    // skip contract creation (to===null), pure ETH transfers (data==="0x"), and gas < minContractGas.
    const gasBig = parseHexQuantity(gas) ?? 0n;
    const minGas = this.opts.minContractGas ?? MIN_CONTRACT_TX_GAS;
    if (!to || data.length < 10 || gasBig < minGas) {
      this.staticFilteredDropped++;
      this.opts.onOrderflowObserved?.({
        kind: "tx_filtered_drop",
        source: "mev-blocker",
        dropReason: "static_gas_filtered",
        txHash: hash,
        seenAtMs: ev.receivedAtMs,
      });
      return;
    }

    this.opts.onOrderflowObserved?.({
      kind: "tx_admitted",
      source: "mev-blocker",
      txHash: hash,
      seenAtMs: ev.receivedAtMs,
    });
    for (const handler of this.handlers) {
      try {
        handler(ev);
      } catch (err) {
        this.log("error", `pendingTx handler threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * Sends `eth_sendBundle` directly over the authenticated MEV Blocker WebSocket.
   * Per official docs (Dec 2026):
   *   params: [{ txs: [victimTxHash, signedBackrunRawTx], blockNumber: "0x...", replacementUuid }]
   * Never requires API key in `eth_sendBundle`; strictly locked to MEV Blocker host.
   */
  async sendBundleOverWs(params: MevBlockerSendBundleParams): Promise<string> {
    assertMevBlockerEndpointAllowed(this.wsUrl, {
      allowLocalhostForTests: this.opts.allowLocalhostForTests,
    });
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("MEV Blocker WS is not connected");
    }
    if (!Number.isSafeInteger(params.blockNumber) || params.blockNumber <= 0) {
      throw new Error(`MEV Blocker eth_sendBundle requires explicit positive blockNumber, got ${params.blockNumber}`);
    }
    const id = this.nextRpcId++;
    const payload = {
      jsonrpc: "2.0",
      id,
      method: "eth_sendBundle",
      params: [
        {
          txs: [...params.txs],
          blockNumber: toHexQuantity(params.blockNumber),
          ...(params.replacementUuid ? { replacementUuid: params.replacementUuid } : {}),
        },
      ],
    };
    const promise = this.registerPendingRpc(id, this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
    ws.send(JSON.stringify(payload));
    const res = await promise;
    return typeof res === "string" ? res : JSON.stringify(res ?? "ok");
  }

  /** Cancels a previously submitted bundle via `eth_cancelBundle` over WS. */
  async cancelBundleOverWs(replacementUuid: string): Promise<boolean> {
    assertMevBlockerEndpointAllowed(this.wsUrl, {
      allowLocalhostForTests: this.opts.allowLocalhostForTests,
    });
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const id = this.nextRpcId++;
    const promise = this.registerPendingRpc(id, this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "eth_cancelBundle",
        params: [{ replacementUuid }],
      }),
    );
    const res = await promise;
    return res === 200 || res === true || typeof res === "string";
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.failAllPendingRpc(new Error("MevBlockerWsCollector stopped"));
    const ws = this.ws;
    this.ws = null;
    this.subscriptionId = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore.
      }
    }
  }
}
