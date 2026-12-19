import { armPreOpenHandshakeTimeout } from "./ws-handshake-timeout.js";
import { createHash } from "node:crypto";
import {
  parseHexQuantity,
  scrubBackrunSecrets,
  toHexQuantity,
  type BackrunCollector,
  type BackrunPendingTxEvent,
} from "../backrun/types.js";
import type { ObservedTxJournalEvent } from "./observed-orderflow-journal.js";

export const DEFAULT_SERVO_WS_URL = "wss://ethereum-rpc.servo.auction/ws";
export const DEFAULT_SERVO_HTTP_URL = "https://ethereum-rpc.servo.auction/";
export const DEFAULT_SERVO_CHANNELS = ["newPendingBundles", "newPendingTransactions"] as const;
export type ServoSubscriptionChannel = "newPendingBundles" | "newPendingTransactions";

export const ALLOWED_SERVO_HOSTS: ReadonlySet<string> = new Set([
  "ethereum-rpc.servo.auction",
]);

const MIN_CONTRACT_TX_GAS = 45_000n;
const MAX_SEEN_KEYS = 16_384;
const MAX_SENDER_CACHE = 4_096;
const MAX_REVERT_CACHE_PER_BLOCK = 4_096;
const DEFAULT_RPC_TIMEOUT_MS = 5_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH32_RE = /^0x[0-9a-f]{64}$/i;
const ADDRESS20_RE = /^0x[0-9a-f]{40}$/i;

/**
 * Physical domain allowlist guard: per SERVO 2.0 confidentiality / NDA terms,
 * private SERVO order flow and bids must NEVER leave SERVO's designated endpoints.
 */
export function assertServoEndpointAllowed(
  endpointUrl: string,
  options?: { readonly allowLocalhostForTests?: boolean },
): URL {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new Error("Invalid SERVO endpoint URL");
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const protocolOk =
    parsed.protocol === "wss:" ||
    parsed.protocol === "https:" ||
    (options?.allowLocalhostForTests === true &&
      (parsed.protocol === "ws:" || parsed.protocol === "http:") &&
      isLocal);
  const hostOk =
    ALLOWED_SERVO_HOSTS.has(host) || (options?.allowLocalhostForTests === true && isLocal);
  if (!protocolOk || !hostOk) {
    throw new Error(
      `SERVO isolation violation: refused non-SERVO endpoint host=${host} protocol=${parsed.protocol}`,
    );
  }
  return parsed;
}

export interface ServoWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (evt: { readonly data: unknown }) => void): void;
  addEventListener(type: "error", listener: (evt?: unknown) => void): void;
  addEventListener(type: "close", listener: (evt: { readonly code?: number }) => void): void;
}

export interface ServoWsClientOptions {
  readonly wsUrl?: string;
  readonly httpUrl?: string;
  readonly apiKey: string;
  readonly channels?: readonly ServoSubscriptionChannel[];
  readonly allowLocalhostForTests?: boolean;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly minContractGas?: bigint;
  readonly onOrderflowObserved?: (ev: ObservedTxJournalEvent) => void;
  readonly onLog?: (level: "info" | "warn" | "error", msg: string) => void;
  /** Optional WebSocket factory for isolated unit testing. */
  readonly webSocketFactory?: (
    url: string,
    headers: Readonly<Record<string, string>>,
  ) => ServoWebSocketLike;
  /** Optional fetch implementation for isolated unit testing. */
  readonly fetchImpl?: typeof fetch;
}

export interface ServoSendBundleParams {
  /** Ordered user tx hashes followed by signed backrun raw tx(s). */
  readonly txs: readonly string[];
  readonly blockNumber: number;
  readonly replacementUuid?: string;
}

export interface ServoBidBuilderReceipt {
  readonly name: string;
  readonly bundleHash: string;
  readonly error: string;
}

export interface ServoBidReviewEntry {
  readonly bundleHash: string;
  readonly timestamp: number;
  readonly slotNumber: number;
  readonly blockNumber: number;
  readonly sentToBuilders: boolean;
  readonly builderReceipts: readonly ServoBidBuilderReceipt[];
}

interface PendingRpcCall {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function revertCacheKey(to: string, data: string): string {
  const sel = data.length >= 10 ? data.slice(0, 10).toLowerCase() : data.toLowerCase();
  const digest = createHash("sha256").update(data.toLowerCase()).digest("hex").slice(0, 24);
  return `${to.toLowerCase()}:${sel}:${digest}`;
}

function parseServoBundleHashResult(res: unknown): string {
  if (typeof res === "string" && res.length > 0) return res;
  if (res && typeof res === "object") {
    const bh = (res as { bundleHash?: unknown }).bundleHash;
    if (typeof bh === "string" && bh.length > 0) return bh;
  }
  return JSON.stringify(res ?? "ok");
}

function validateServoSendBundleParams(params: ServoSendBundleParams): void {
  if (!Number.isSafeInteger(params.blockNumber) || params.blockNumber <= 0) {
    throw new Error(
      `SERVO eth_sendBundle requires explicit positive blockNumber, got ${params.blockNumber}`,
    );
  }
  if (!Array.isArray(params.txs) || params.txs.length < 2) {
    throw new Error("SERVO eth_sendBundle requires at least [userTxHash, rawBackrunTx]");
  }
  for (let i = 0; i < params.txs.length - 1; i++) {
    if (!HASH32_RE.test(params.txs[i] ?? "")) {
      throw new Error(`SERVO eth_sendBundle user tx[${i}] must be a 32-byte tx hash`);
    }
  }
  const last = params.txs[params.txs.length - 1] ?? "";
  if (!/^0x[0-9a-fA-F]{10,}$/.test(last)) {
    throw new Error("SERVO eth_sendBundle backrun tx must be signed raw hex");
  }
  if (params.replacementUuid !== undefined && !UUID_RE.test(params.replacementUuid)) {
    throw new Error(`SERVO eth_sendBundle requires valid RFC-4122 replacementUuid`);
  }
}

function parseServoRawTx(
  raw: Record<string, unknown>,
  receivedAtMs: number,
): BackrunPendingTxEvent | null {
  const hash = typeof raw.hash === "string" ? raw.hash.toLowerCase() : "";
  const from = typeof raw.from === "string" ? raw.from.toLowerCase() : "";
  if (!HASH32_RE.test(hash) || !ADDRESS20_RE.test(from)) return null;

  const to = typeof raw.to === "string" && ADDRESS20_RE.test(raw.to) ? raw.to.toLowerCase() : null;
  const data =
    typeof raw.data === "string"
      ? raw.data.toLowerCase()
      : typeof raw.input === "string"
        ? raw.input.toLowerCase()
        : "0x";
  const value = typeof raw.value === "string" ? raw.value : "0x0";
  const gas = typeof raw.gas === "string" ? raw.gas : "0x0";
  const nonce = typeof raw.nonce === "string" ? raw.nonce : "0x0";

  return {
    source: "servo",
    receivedAtMs,
    hash,
    from,
    to,
    data,
    value,
    gas,
    nonce,
    ...(typeof raw.maxFeePerGas === "string" ? { maxFeePerGas: raw.maxFeePerGas } : {}),
    ...(typeof raw.maxPriorityFeePerGas === "string"
      ? { maxPriorityFeePerGas: raw.maxPriorityFeePerGas }
      : {}),
    ...(typeof raw.gasPrice === "string" ? { gasPrice: raw.gasPrice } : {}),
    ...(typeof raw.type === "string" ? { type: raw.type } : {}),
    ...(typeof raw.chainId === "string" ? { chainId: raw.chainId } : {}),
    ...(Array.isArray(raw.accessList)
      ? { accessList: raw.accessList as BackrunPendingTxEvent["accessList"] }
      : {}),
    ...(Array.isArray(raw.authorizationList)
      ? { authorizationList: raw.authorizationList as BackrunPendingTxEvent["authorizationList"] }
      : {}),
  };
}

/**
 * SERVO 2.0 private orderflow WebSocket collector + bid transport.
 *
 * Implements the SMG SERVO 2.0 Searcher Integration Guide:
 * - Authenticates via `X-API-Key` HTTP/WS header (never logged).
 * - Subscribes to `newPendingBundles` and `newPendingTransactions`.
 * - Normalizes single txs and multi-tx user bundles into shared `BackrunPendingTxEvent`
 *   so all downstream simulation, solving, and settlement flow through the shared base.
 * - Submits `eth_sendBundle` directly over the authenticated WS (or HTTPS fallback)
 *   strictly locked to `ethereum-rpc.servo.auction`, and supports `/bids/<bundleHash>` review.
 */
export class ServoWsCollector implements BackrunCollector {
  readonly name = "servo-ws";
  readonly wsUrl: string;
  readonly httpUrl: string;
  readonly channels: readonly ServoSubscriptionChannel[];

  private ws: ServoWebSocketLike | null = null;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private nextRpcId = 1;
  private subscriptionId: string | null = null;
  private readonly handlers = new Set<(tx: BackrunPendingTxEvent) => void>();
  private readonly pendingRpc = new Map<number, PendingRpcCall>();
  private readonly seenKeys = new Set<string>();
  private readonly senderPending = new Map<string, Map<bigint, BackrunPendingTxEvent>>();
  private revertCacheBlock = -1;
  private readonly revertCacheKeys = new Set<string>();

  // Telemetry counters
  public framesReceived = 0;
  public txEventsReceived = 0;
  public bundleEventsReceived = 0;
  public duplicateDropped = 0;
  public staticFilteredDropped = 0;
  public revertCacheHits = 0;
  public reconnectCount = 0;

  constructor(private readonly opts: ServoWsClientOptions) {
    const trimmedKey = opts.apiKey?.trim();
    if (!trimmedKey) {
      throw new Error("SERVO_API_KEY is required for ServoWsCollector");
    }
    this.wsUrl = opts.wsUrl?.trim() || DEFAULT_SERVO_WS_URL;
    this.httpUrl = opts.httpUrl?.trim() || DEFAULT_SERVO_HTTP_URL;
    this.channels =
      opts.channels && opts.channels.length > 0 ? [...opts.channels] : [...DEFAULT_SERVO_CHANNELS];
    assertServoEndpointAllowed(this.wsUrl, {
      allowLocalhostForTests: opts.allowLocalhostForTests,
    });
    assertServoEndpointAllowed(this.httpUrl, {
      allowLocalhostForTests: opts.allowLocalhostForTests,
    });
  }

  private log(level: "info" | "warn" | "error", msg: string): void {
    const clean = scrubBackrunSecrets(msg, { servoApiKey: this.opts.apiKey });
    if (this.opts.onLog) {
      this.opts.onLog(level, clean);
      return;
    }
    const line = `[ofa/servo-ws] ${clean}`;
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
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.subscriptionId !== null;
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

  private startInFlight: Promise<void> | null = null;

  async start(): Promise<void> {
    if (this.startInFlight) return this.startInFlight;
    if (!this.stopped && (this.ws !== null || this.reconnectTimer !== null)) return;
    this.stopped = false;
    const p = this.connectOnce(true).finally(() => {
      if (this.startInFlight === p) this.startInFlight = null;
    });
    this.startInFlight = p;
    await p;
  }

  private createSocket(): ServoWebSocketLike {
    const headers: Readonly<Record<string, string>> = {
      "X-API-Key": this.opts.apiKey.trim(),
    };
    if (this.opts.webSocketFactory) {
      return this.opts.webSocketFactory(this.wsUrl, headers);
    }
    return new (WebSocket as unknown as new (
      url: string,
      init?: { headers?: Readonly<Record<string, string>> },
    ) => ServoWebSocketLike)(this.wsUrl, { headers });
  }

  private async connectOnce(awaitInitialAck: boolean): Promise<void> {
    if (this.stopped) return;
    const ws = this.createSocket();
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

    const clearHandshakeTimeout = armPreOpenHandshakeTimeout({
      ws,
      isCurrent: () => this.ws === ws,
      timeoutMs: this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
      onTimeout: () => {
        this.log("warn", `WebSocket handshake timeout on ${this.wsUrl}`);
        if (rejectInitial) {
          const rej = rejectInitial;
          rejectInitial = undefined;
          rej(new Error("SERVO WS handshake timeout"));
        }
        try {
          ws.close();
        } catch {
          // Ignore: close/reconnect path handles teardown.
        }
      },
    });

    ws.addEventListener("open", () => {
      clearHandshakeTimeout();
      this.attempt = 0;
      const subId = this.nextRpcId++;
      this.registerPendingRpc(subId, "eth_subscribe", this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS)
        .then((res) => {
          if (typeof res === "string" && res.length > 0) {
            this.subscriptionId = res;
            this.log("info", `subscribed to ${this.wsUrl} channels=${this.channels.join(",")} subId=${res}`);
            resolveInitial?.();
          } else {
            const err = new Error("SERVO eth_subscribe returned invalid subscription id");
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
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: subId,
          method: "eth_subscribe",
          params: [...this.channels],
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
        this.resolvePendingRpc(parsed.id, parsed);
        return;
      }

      // Compatibility with SERVO doc examples that omit `id` on `eth_subscribe` / `eth_sendBundle` acks.
      if (
        (parsed.method === "eth_subscribe" || parsed.method === "eth_sendBundle") &&
        (parsed.result !== undefined || parsed.error !== undefined)
      ) {
        for (const [id, pending] of this.pendingRpc.entries()) {
          if (pending.method === parsed.method) {
            this.resolvePendingRpc(id, parsed);
            return;
          }
        }
      }

      if (parsed.method === "eth_subscription" && parsed.params && typeof parsed.params === "object") {
        const result = (parsed.params as Record<string, unknown>).result;
        if (Array.isArray(result)) {
          this.handleIncomingBundle(result);
        } else if (result && typeof result === "object") {
          this.handleIncomingTx(result as Record<string, unknown>);
        }
      }
    });

    ws.addEventListener("error", () => {
      this.log("warn", `WebSocket error on ${this.wsUrl}`);
    });

    ws.addEventListener("close", (evt) => {
      clearHandshakeTimeout();
      if (this.ws === ws) this.ws = null;
      this.subscriptionId = null;
      this.failAllPendingRpc(new Error(`SERVO WS closed code=${evt?.code ?? "?"}`));
      if (rejectInitial) {
        const rej = rejectInitial;
        rejectInitial = undefined;
        rej(new Error(`SERVO WS closed before subscribe ack code=${evt?.code ?? "?"}`));
      }
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });

    await initialPromise;
    resolveInitial = undefined;
    rejectInitial = undefined;
  }

  private resolvePendingRpc(id: number, parsed: Record<string, unknown>): void {
    const pending = this.pendingRpc.get(id);
    if (!pending) return;
    this.pendingRpc.delete(id);
    clearTimeout(pending.timer);
    if (parsed.error && typeof parsed.error === "object") {
      const e = parsed.error as { code?: unknown; message?: unknown };
      pending.reject(
        new Error(
          `SERVO RPC error code=${String(e.code ?? "?")} msg=${scrubBackrunSecrets(
            String(e.message ?? "unknown"),
            { servoApiKey: this.opts.apiKey },
          )}`,
        ),
      );
    } else {
      pending.resolve(parsed.result);
    }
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

  private registerPendingRpc(id: number, method: string, timeoutMs: number): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`SERVO WS RPC timeout after ${timeoutMs}ms (method=${method} id=${id})`));
      }, timeoutMs);
      this.pendingRpc.set(id, { method, resolve, reject, timer });
    });
  }

  private failAllPendingRpc(error: Error): void {
    for (const [id, pending] of this.pendingRpc) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingRpc.delete(id);
    }
  }

  private indexSenderPending(ev: BackrunPendingTxEvent): void {
    const nonceBig = parseHexQuantity(ev.nonce);
    if (nonceBig === null) return;
    if (this.senderPending.size >= MAX_SENDER_CACHE && !this.senderPending.has(ev.from)) {
      const oldestKey = this.senderPending.keys().next().value;
      if (oldestKey !== undefined) this.senderPending.delete(oldestKey);
    }
    let byNonce = this.senderPending.get(ev.from);
    if (!byNonce) {
      byNonce = new Map();
      this.senderPending.set(ev.from, byNonce);
    }
    byNonce.set(nonceBig, ev);
    if (byNonce.size > 16) {
      const oldestNonce = byNonce.keys().next().value;
      if (oldestNonce !== undefined) byNonce.delete(oldestNonce);
    }
  }

  private markSeen(key: string): boolean {
    if (this.seenKeys.has(key)) {
      this.duplicateDropped++;
      return false;
    }
    if (this.seenKeys.size >= MAX_SEEN_KEYS) {
      this.seenKeys.clear();
    }
    this.seenKeys.add(key);
    return true;
  }

  private passesStaticContractFilter(ev: BackrunPendingTxEvent): boolean {
    const gasBig = parseHexQuantity(ev.gas) ?? 0n;
    const minGas = this.opts.minContractGas ?? MIN_CONTRACT_TX_GAS;
    return Boolean(ev.to && ev.data.length >= 10 && gasBig >= minGas);
  }

  private dispatchEvent(ev: BackrunPendingTxEvent): void {
    for (const handler of this.handlers) {
      try {
        handler(ev);
      } catch (err) {
        this.log("error", `pendingTx handler threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private handleIncomingTx(raw: Record<string, unknown>): void {
    const receivedAtMs = Date.now();
    const ev = parseServoRawTx(raw, receivedAtMs);
    if (!ev) return;
    if (!this.markSeen(ev.hash)) return;
    this.txEventsReceived++;

    this.indexSenderPending(ev);

    if (!this.passesStaticContractFilter(ev)) {
      this.staticFilteredDropped++;
      this.opts.onOrderflowObserved?.({
        kind: "tx_filtered_drop",
        source: "servo",
        dropReason: "static_gas_filtered",
        txHash: ev.hash,
        seenAtMs: ev.receivedAtMs,
      });
      return;
    }

    this.opts.onOrderflowObserved?.({
      kind: "tx_admitted",
      source: "servo",
      txHash: ev.hash,
      seenAtMs: ev.receivedAtMs,
    });
    this.dispatchEvent(ev);
  }

  private handleIncomingBundle(rawList: readonly unknown[]): void {
    if (rawList.length === 0) return;
    const receivedAtMs = Date.now();
    const parsedTxs: BackrunPendingTxEvent[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") return;
      const parsed = parseServoRawTx(item as Record<string, unknown>, receivedAtMs);
      if (!parsed) return;
      parsedTxs.push(parsed);
    }

    if (parsedTxs.length === 1) {
      const single = parsedTxs[0]!;
      if (!this.markSeen(single.hash)) return;
      this.bundleEventsReceived++;
      this.txEventsReceived++;
      this.indexSenderPending(single);
      if (!this.passesStaticContractFilter(single)) {
        this.staticFilteredDropped++;
        this.opts.onOrderflowObserved?.({
          kind: "tx_filtered_drop",
          source: "servo",
          dropReason: "static_gas_filtered",
          txHash: single.hash,
          seenAtMs: receivedAtMs,
        });
        return;
      }
      this.opts.onOrderflowObserved?.({
        kind: "tx_admitted",
        source: "servo",
        txHash: single.hash,
        seenAtMs: receivedAtMs,
      });
      this.dispatchEvent({ ...single, bundleTxHashes: [single.hash] });
      return;
    }

    const bundleTxHashes = parsedTxs.map((t) => t.hash);
    const dedupKey = `bundle:${bundleTxHashes.join(",")}`;
    if (!this.markSeen(dedupKey)) return;
    this.bundleEventsReceived++;
    this.txEventsReceived += parsedTxs.length;

    for (const tx of parsedTxs) {
      this.indexSenderPending(tx);
    }

    const anyContractTx = parsedTxs.some((tx) => this.passesStaticContractFilter(tx));
    if (!anyContractTx) {
      this.staticFilteredDropped++;
      for (const txHash of bundleTxHashes) {
        this.opts.onOrderflowObserved?.({
          kind: "tx_filtered_drop",
          source: "servo",
          dropReason: "static_gas_filtered",
          txHash,
          seenAtMs: receivedAtMs,
        });
      }
      return;
    }

    for (const txHash of bundleTxHashes) {
      this.opts.onOrderflowObserved?.({
        kind: "tx_admitted",
        source: "servo",
        txHash,
        seenAtMs: receivedAtMs,
      });
    }

    const lastTx = parsedTxs[parsedTxs.length - 1]!;
    const bundleEvent: BackrunPendingTxEvent = {
      ...lastTx,
      bundleTxHashes,
      bundlePrefixTxs: parsedTxs.slice(0, -1),
    };
    this.dispatchEvent(bundleEvent);
  }

  /**
   * Sends `eth_sendBundle` directly over the authenticated SERVO 2.0 WebSocket.
   * Per SERVO 2.0 Guide Step 3:
   *   params: [{ txs: [...userTxHashes, rawBackrunTx], blockNumber: "0x...", replacementUuid }]
   */
  async sendBundleOverWs(params: ServoSendBundleParams): Promise<string> {
    assertServoEndpointAllowed(this.wsUrl, {
      allowLocalhostForTests: this.opts.allowLocalhostForTests,
    });
    validateServoSendBundleParams(params);
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("SERVO WS is not connected");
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
    const promise = this.registerPendingRpc(
      id,
      "eth_sendBundle",
      this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
    );
    ws.send(JSON.stringify(payload));
    const res = await promise;
    return parseServoBundleHashResult(res);
  }

  /** Optional HTTPS `eth_sendBundle` submission fallback against `https://ethereum-rpc.servo.auction/`. */
  async sendBundleOverHttp(params: ServoSendBundleParams): Promise<string> {
    assertServoEndpointAllowed(this.httpUrl, {
      allowLocalhostForTests: this.opts.allowLocalhostForTests,
    });
    validateServoSendBundleParams(params);
    const fetchFn = this.opts.fetchImpl ?? fetch;
    const id = this.nextRpcId++;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
    );
    try {
      const resp = await fetchFn(this.httpUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": this.opts.apiKey.trim(),
        },
        body: JSON.stringify({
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
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`SERVO HTTP eth_sendBundle failed status=${resp.status}`);
      }
      const parsed = (await resp.json()) as {
        result?: unknown;
        error?: { code?: unknown; message?: unknown };
      };
      if (parsed.error) {
        throw new Error(
          `SERVO HTTP RPC error code=${String(parsed.error.code ?? "?")} msg=${scrubBackrunSecrets(
            String(parsed.error.message ?? "unknown"),
            { servoApiKey: this.opts.apiKey },
          )}`,
        );
      }
      return parseServoBundleHashResult(parsed.result);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Queries SERVO Step 4 `/bids/<bundleHash>` review endpoint to inspect builder forwarding receipts. */
  async reviewBid(bundleHash: string): Promise<readonly ServoBidReviewEntry[]> {
    if (!HASH32_RE.test(bundleHash)) {
      throw new Error(`Invalid SERVO bundleHash: ${bundleHash}`);
    }
    const base = assertServoEndpointAllowed(this.httpUrl, {
      allowLocalhostForTests: this.opts.allowLocalhostForTests,
    });
    const url = new URL(`/bids/${bundleHash.toLowerCase()}`, base);
    assertServoEndpointAllowed(url.toString(), {
      allowLocalhostForTests: this.opts.allowLocalhostForTests,
    });
    const fetchFn = this.opts.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
    );
    try {
      const resp = await fetchFn(url.toString(), {
        method: "GET",
        headers: { "X-API-Key": this.opts.apiKey.trim() },
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`SERVO /bids review failed status=${resp.status}`);
      }
      const body = (await resp.json()) as unknown;
      return Array.isArray(body) ? (body as ServoBidReviewEntry[]) : [];
    } finally {
      clearTimeout(timer);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.failAllPendingRpc(new Error("ServoWsCollector stopped"));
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
