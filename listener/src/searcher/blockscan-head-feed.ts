import { createConnection, type Socket } from "node:net";
import { request as requestHttp, type ClientRequest, type IncomingMessage } from "node:http";
import { request as requestHttps } from "node:https";
import { recordAlchemyWsEvent } from "../shared/state/alchemy-rpc-meter.js";
import { isLoopbackRpcUrl } from "../shared/rpc/gzip-json-rpc-provider.js";

/** Advisory heads only: source validation, hint retention and scheduling belong to the caller. */
export type BlockScanHeadFeedStatus = "connecting" | "subscribed" | "reconnecting" | "closed";

export interface BlockScanHeadFeedOptions {
  url: string;
  signal: AbortSignal;
  onHead: (number: number, hash: string) => void | Promise<void>;
  onStatus?: (status: BlockScanHeadFeedStatus) => void | Promise<void>;
}

export interface BeaconHeadSseEvent {
  readonly slot: number;
  readonly blockRoot: string;
  readonly executionOptimistic: boolean;
}

export interface BeaconHeadSseFeedOptions {
  /** Base Beacon Node REST URL, e.g. `http://127.0.0.1:5052` (Nimbus `--rest --rest-port=5052`). */
  beaconUrl: string;
  signal: AbortSignal;
  onBeaconHead: (event: BeaconHeadSseEvent) => void | Promise<void>;
  onStatus?: (status: BlockScanHeadFeedStatus) => void | Promise<void>;
}

const HANDSHAKE_TIMEOUT_MS = 10_000;
const INITIAL_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;
const LOOPBACK_INITIAL_RECONNECT_MS = 200;
const LOOPBACK_MAX_RECONNECT_MS = 5_000;

function resolveIpcSocketPath(url: string): string | null {
  if (url.startsWith("ipc://")) return url.slice("ipc://".length);
  if (url.startsWith("/")) return url;
  return null;
}

function isLocalHeadFeedUrl(url: string): boolean {
  if (resolveIpcSocketPath(url) !== null) return true;
  return isLoopbackRpcUrl(url);
}

/** Starts without awaiting the connection. Supports both `ws://`/`wss://` and local Unix IPC (`ipc:///tmp/reth.ipc` or `/tmp/reth.ipc`). close/abort are terminal and idempotent. */
export function startBlockScanHeadFeed(input: BlockScanHeadFeedOptions): { close(): void } {
  const ipcPath = resolveIpcSocketPath(input.url);
  const localEndpoint = isLocalHeadFeedUrl(input.url);
  const initialReconnectMs = localEndpoint ? LOOPBACK_INITIAL_RECONNECT_MS : INITIAL_RECONNECT_MS;
  const maxReconnectMs = localEndpoint ? LOOPBACK_MAX_RECONNECT_MS : MAX_RECONNECT_MS;

  let closed = false;
  let socket: WebSocket | undefined;
  let ipcSocket: Socket | undefined;
  let detach: (() => void) | undefined;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectMs = initialReconnectMs;

  // Callback failures (including rejected promises) must not escape a socket/timer handler.
  function notify(callback: () => void | Promise<void>): void {
    try { void Promise.resolve(callback()).catch(() => {}); } catch { /* Advisory consumer failed. */ }
  }
  function status(value: BlockScanHeadFeedStatus): void {
    notify(() => input.onStatus?.(value));
  }
  function clearHandshake(): void {
    if (handshakeTimer !== undefined) clearTimeout(handshakeTimer);
    handshakeTimer = undefined;
  }
  function retireSocket(): void {
    const previousWs = socket;
    const previousIpc = ipcSocket;
    socket = undefined; // Invalidate queued events before close can dispatch more events.
    ipcSocket = undefined;
    clearHandshake();
    detach?.();
    detach = undefined;
    try { previousWs?.close(); } catch { /* Never forward transport errors or endpoint details. */ }
    try { previousIpc?.destroy(); } catch { /* Never forward transport errors or endpoint details. */ }
  }
  function close(): void {
    if (closed) return;
    closed = true;
    input.signal.removeEventListener("abort", close);
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    retireSocket();
    status("closed");
  }
  function reconnect(): void {
    if (closed || reconnectTimer !== undefined) return;
    retireSocket();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, reconnectMs);
    reconnectMs = Math.min(maxReconnectMs, reconnectMs * 2);
    status("reconnecting");
  }
  function handleJsonRpcLine(
    raw: string,
    state: { requested: boolean; subscription: string | undefined },
    onFailure: () => void,
  ): void {
    let message: unknown;
    try { message = JSON.parse(raw); } catch { return; }
    if (!isRecord(message) || message.jsonrpc !== "2.0") return;
    if (state.requested && state.subscription === undefined && message.id === 1) {
      if ("error" in message || typeof message.result !== "string" || message.result.length === 0) {
        onFailure();
        return;
      }
      state.subscription = message.result;
      clearHandshake(); // The timeout covers both connect and subscription acknowledgement.
      reconnectMs = initialReconnectMs;
      status("subscribed");
      return;
    }
    if (state.subscription === undefined || message.method !== "eth_subscription" || !isRecord(message.params)
      || message.params.subscription !== state.subscription || !isRecord(message.params.result)) return;
    const { number, hash } = message.params.result;
    if (typeof number !== "string" || !/^0x[1-9a-fA-F][0-9a-fA-F]{0,13}$/.test(number)
      || typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) return;
    const height = Number(number);
    if (!Number.isSafeInteger(height) || height <= 0) return;
    recordAlchemyWsEvent("newHeads_push", input.url);
    notify(() => input.onHead(height, hash.toLowerCase()));
  }
  function connectIpc(socketPath: string): void {
    let current: Socket;
    try { current = createConnection(socketPath); }
    catch { reconnect(); return; }
    ipcSocket = current;
    const state = { requested: false, subscription: undefined as string | undefined };
    let buffer = "";
    const isCurrent = (): boolean => !closed && ipcSocket === current;
    const onFailure = (): void => { if (isCurrent()) reconnect(); };
    const onConnect = (): void => {
      if (!isCurrent() || state.requested) return;
      state.requested = true;
      try {
        current.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_subscribe", params: ["newHeads"] }) + "\n");
        recordAlchemyWsEvent("eth_subscribe", input.url);
      } catch { onFailure(); }
    };
    const onData = (chunk: Buffer | string): void => {
      if (!isCurrent()) return;
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (buffer.length > 2 * 1024 * 1024) {
        onFailure();
        return;
      }
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.length > 0 && isCurrent()) {
          handleJsonRpcLine(line, state, onFailure);
        }
        nl = buffer.indexOf("\n");
      }
    };
    current.on("connect", onConnect);
    current.on("data", onData);
    current.on("error", onFailure);
    current.on("close", onFailure);
    detach = () => {
      current.removeListener("connect", onConnect);
      current.removeListener("data", onData);
      current.removeListener("error", onFailure);
      current.removeListener("close", onFailure);
    };
    handshakeTimer = setTimeout(onFailure, HANDSHAKE_TIMEOUT_MS);
  }
  function connectWs(): void {
    let current: WebSocket;
    try { current = new WebSocket(input.url); }
    catch { reconnect(); return; }
    socket = current;
    const state = { requested: false, subscription: undefined as string | undefined };
    const isCurrent = (): boolean => !closed && socket === current;
    const onFailure = (): void => { if (isCurrent()) reconnect(); };
    const onOpen = (): void => {
      if (!isCurrent() || state.requested) return;
      state.requested = true;
      try {
        current.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_subscribe", params: ["newHeads"] }));
        recordAlchemyWsEvent("eth_subscribe", input.url);
      } catch { onFailure(); }
    };
    const onMessage = (event: MessageEvent): void => {
      if (!isCurrent() || typeof event.data !== "string") return;
      handleJsonRpcLine(event.data, state, onFailure);
    };
    current.addEventListener("open", onOpen);
    current.addEventListener("message", onMessage);
    current.addEventListener("error", onFailure);
    current.addEventListener("close", onFailure);
    detach = () => {
      current.removeEventListener("open", onOpen);
      current.removeEventListener("message", onMessage);
      current.removeEventListener("error", onFailure);
      current.removeEventListener("close", onFailure);
    };
    handshakeTimer = setTimeout(onFailure, HANDSHAKE_TIMEOUT_MS);
  }
  function connect(): void {
    if (closed) return;
    status("connecting");
    if (closed) return; // The status callback may abort the feed.
    if (ipcPath !== null) connectIpc(ipcPath);
    else connectWs();
  }

  if (input.signal.aborted) close();
  else {
    input.signal.addEventListener("abort", close, { once: true });
    connect();
  }
  return { close };
}

/**
 * Optional Consensus-Layer Beacon Node SSE pre-signal feed (`GET /eth/v1/events?topics=head`).
 * Advisory only: wakes the caller to verify the canonical execution head on local Reth.
 * Strictly fail-open with bounded backoff when the Beacon REST API (e.g. Nimbus port 5052) is unreachable.
 */
export function startBeaconHeadSseFeed(input: BeaconHeadSseFeedOptions): { close(): void } {
  const localEndpoint = isLoopbackRpcUrl(input.beaconUrl);
  const initialReconnectMs = localEndpoint ? 1_000 : 2_000;
  const maxReconnectMs = 30_000;

  let closed = false;
  let activeReq: ClientRequest | undefined;
  let activeRes: IncomingMessage | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectMs = initialReconnectMs;
  let targetUrl: URL | null = null;
  try {
    const base = input.beaconUrl.replace(/\/+$/, "");
    const parsed = new URL(`${base}/eth/v1/events?topics=head`);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      targetUrl = parsed;
    }
  } catch {
    targetUrl = null;
  }

  function notify(callback: () => void | Promise<void>): void {
    try { void Promise.resolve(callback()).catch(() => {}); } catch { /* Advisory consumer failed. */ }
  }
  function status(value: BlockScanHeadFeedStatus): void {
    notify(() => input.onStatus?.(value));
  }
  function retireStream(): void {
    const req = activeReq;
    const res = activeRes;
    activeReq = undefined;
    activeRes = undefined;
    try { res?.destroy(); } catch { /* ignore */ }
    try { req?.destroy(); } catch { /* ignore */ }
  }
  function close(): void {
    if (closed) return;
    closed = true;
    input.signal.removeEventListener("abort", close);
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    retireStream();
    status("closed");
  }
  function reconnect(): void {
    if (closed || reconnectTimer !== undefined) return;
    retireStream();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, reconnectMs);
    reconnectTimer.unref?.();
    reconnectMs = Math.min(maxReconnectMs, reconnectMs * 2);
    status("reconnecting");
  }
  function parseSseEvent(eventType: string, dataLines: string[]): void {
    if (dataLines.length === 0) return;
    if (eventType && eventType !== "head") return;
    let parsed: unknown;
    try { parsed = JSON.parse(dataLines.join("\n")); } catch { return; }
    if (!isRecord(parsed)) return;
    const rawSlot = parsed.slot;
    const slot = typeof rawSlot === "number" ? rawSlot : typeof rawSlot === "string" && /^\d+$/.test(rawSlot) ? Number(rawSlot) : NaN;
    const blockRoot = typeof parsed.block === "string" ? parsed.block.toLowerCase() : "";
    if (!Number.isSafeInteger(slot) || slot <= 0 || !/^0x[0-9a-f]{64}$/.test(blockRoot)) return;
    const executionOptimistic = parsed.execution_optimistic === true;
    notify(() => input.onBeaconHead({ slot, blockRoot, executionOptimistic }));
  }
  function connect(): void {
    if (closed || !targetUrl) return;
    status("connecting");
    if (closed) return;
    const requestFn = targetUrl.protocol === "https:" ? requestHttps : requestHttp;
    let req: ClientRequest;
    try {
      req = requestFn(targetUrl, {
        method: "GET",
        headers: { accept: "text/event-stream", "cache-control": "no-cache" },
      });
    } catch {
      reconnect();
      return;
    }
    activeReq = req;
    const isCurrent = (): boolean => !closed && activeReq === req;
    req.on("error", () => { if (isCurrent()) reconnect(); });
    req.on("response", (res) => {
      if (!isCurrent()) {
        res.destroy();
        return;
      }
      if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
        res.resume();
        reconnect();
        return;
      }
      activeRes = res;
      reconnectMs = initialReconnectMs;
      status("subscribed");
      let buf = "";
      let eventType = "";
      let dataLines: string[] = [];
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        if (!isCurrent()) return;
        buf += chunk;
        if (buf.length > 512 * 1024) {
          reconnect();
          return;
        }
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (line.length === 0) {
            if (dataLines.length > 0 && isCurrent()) {
              parseSseEvent(eventType, dataLines);
            }
            eventType = "";
            dataLines = [];
          } else if (line.startsWith("event:")) {
            eventType = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          }
          nl = buf.indexOf("\n");
        }
      });
      res.on("end", () => { if (isCurrent()) reconnect(); });
      res.on("error", () => { if (isCurrent()) reconnect(); });
      res.on("close", () => { if (isCurrent()) reconnect(); });
    });
    req.end();
  }

  if (input.signal.aborted || !targetUrl) close();
  else {
    input.signal.addEventListener("abort", close, { once: true });
    connect();
  }
  return { close };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
