import { existsSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import type { OfaIpcMessage, OfaPriceDeltaMessage } from "./types.js";

const MAX_CLIENT_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;

/**
 * Non-blocking Unix Domain Socket NDJSON publisher mounted optionally in
 * Process 1 (BlockScan). Never awaits subscribers and drops stalled clients
 * whose kernel write queue exceeds MAX_CLIENT_BUFFER_BYTES so BlockScan hot
 * path overhead stays < 0.1 ms even if Process 2 stalls or crashes.
 */
export class OfaPriceFeedIpcServer {
  private server: Server | null = null;
  private readonly clients = new Set<Socket>();
  private closed = false;

  constructor(readonly socketPath: string) {
    if (!socketPath || typeof socketPath !== "string") {
      throw new Error("OfaPriceFeedIpcServer requires a non-empty Unix socket path");
    }
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.closed = false;
    try {
      if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
    } catch {
      // Best-effort cleanup of stale socket file.
    }
    const server = createServer((socket) => {
      socket.setNoDelay(true);
      this.clients.add(socket);
      const drop = () => {
        this.clients.delete(socket);
        try {
          socket.destroy();
        } catch {
          // Ignore close races.
        }
      };
      socket.on("close", drop);
      socket.on("error", drop);
      socket.resume();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** Fire-and-forget broadcast; strictly non-blocking. */
  broadcast(message: OfaIpcMessage): number {
    if (this.closed || this.clients.size === 0) return 0;
    const line = `${JSON.stringify(message)}\n`;
    let delivered = 0;
    for (const socket of this.clients) {
      if (socket.destroyed || !socket.writable) {
        this.clients.delete(socket);
        continue;
      }
      if (socket.writableLength > MAX_CLIENT_BUFFER_BYTES) {
        // Stalled consumer: drop socket rather than letting memory or backpressure affect BlockScan.
        this.clients.delete(socket);
        try {
          socket.destroy();
        } catch {
          // Ignore destroy errors.
        }
        continue;
      }
      try {
        socket.write(line);
        delivered++;
      } catch {
        this.clients.delete(socket);
        try {
          socket.destroy();
        } catch {
          // Ignore destroy errors.
        }
      }
    }
    return delivered;
  }

  async stop(): Promise<void> {
    this.closed = true;
    for (const socket of this.clients) {
      try {
        socket.destroy();
      } catch {
        // Ignore.
      }
    }
    this.clients.clear();
    const srv = this.server;
    this.server = null;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    try {
      if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

export interface OfaPriceFeedIpcClientOptions {
  readonly socketPath: string;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly onMessage: (message: OfaIpcMessage) => void;
  readonly onStatus?: (status: "connected" | "disconnected", detail?: string) => void;
}

/** Auto-reconnecting Unix Domain Socket NDJSON subscriber for Process 2 (OFA-Backrun). */
export class OfaPriceFeedIpcClient {
  private socket: Socket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private attempt = 0;
  private pending = "";

  constructor(private readonly opts: OfaPriceFeedIpcClientOptions) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  private connect(): void {
    if (this.stopped) return;
    const socket = createConnection(this.opts.socketPath);
    this.socket = socket;
    this.pending = "";
    socket.setEncoding("utf8");

    socket.on("connect", () => {
      this.attempt = 0;
      this.opts.onStatus?.("connected");
    });

    socket.on("data", (chunk: string) => {
      this.pending += chunk;
      if (this.pending.length > MAX_LINE_BYTES) {
        this.pending = "";
        socket.destroy();
        return;
      }
      let idx = this.pending.indexOf("\n");
      while (idx !== -1) {
        const line = this.pending.slice(0, idx).trim();
        this.pending = this.pending.slice(idx + 1);
        if (line.length > 0) {
          try {
            const parsed = JSON.parse(line) as OfaIpcMessage;
            if (parsed && (parsed.kind === "price_delta" || parsed.kind === "head_update")) {
              this.opts.onMessage(parsed);
            }
          } catch {
            // Malformed line ignored without crashing subscriber.
          }
        }
        idx = this.pending.indexOf("\n");
      }
    });

    const scheduleReconnect = (detail?: string) => {
      if (this.socket === socket) this.socket = null;
      this.opts.onStatus?.("disconnected", detail);
      if (this.stopped || this.reconnectTimer !== null) return;
      const base = this.opts.reconnectBaseMs ?? 500;
      const max = this.opts.reconnectMaxMs ?? 10_000;
      const delay = Math.min(max, base * Math.pow(2, Math.min(this.attempt, 6)));
      this.attempt++;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, delay);
    };

    socket.on("error", (err) => scheduleReconnect(err.message));
    socket.on("close", () => scheduleReconnect("closed"));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        // Ignore.
      }
      this.socket = null;
    }
  }
}

/** Helper to compute a compact delta message between two effective mid row maps. */
export function buildPriceDeltaMessage(input: {
  readonly sourceBlock: number;
  readonly sourceBlockHash: string;
  readonly generation: number;
  readonly prevQuoted: Map<string, { amountIn: bigint; amountOut: bigint }>;
  readonly currentRows: ReadonlyMap<
    string,
    { readonly status: string; readonly amountIn: bigint | null; readonly amountOut: bigint | null }
  >;
}): OfaPriceDeltaMessage | null {
  const entries: Array<{
    edgeId: string;
    amountIn: string | null;
    amountOut: string | null;
    status: "quoted" | "removed";
  }> = [];

  for (const [edgeId, row] of input.currentRows) {
    if (row.status === "quoted" && row.amountIn !== null && row.amountOut !== null && row.amountIn > 0n && row.amountOut > 0n) {
      const prev = input.prevQuoted.get(edgeId);
      if (!prev || prev.amountIn !== row.amountIn || prev.amountOut !== row.amountOut) {
        input.prevQuoted.set(edgeId, { amountIn: row.amountIn, amountOut: row.amountOut });
        entries.push({
          edgeId,
          amountIn: row.amountIn.toString(),
          amountOut: row.amountOut.toString(),
          status: "quoted",
        });
      }
    } else if (input.prevQuoted.has(edgeId)) {
      input.prevQuoted.delete(edgeId);
      entries.push({
        edgeId,
        amountIn: null,
        amountOut: null,
        status: "removed",
      });
    }
  }

  for (const edgeId of [...input.prevQuoted.keys()]) {
    if (!input.currentRows.has(edgeId)) {
      input.prevQuoted.delete(edgeId);
      entries.push({
        edgeId,
        amountIn: null,
        amountOut: null,
        status: "removed",
      });
    }
  }

  if (entries.length === 0) return null;
  return {
    kind: "price_delta",
    sourceBlock: input.sourceBlock,
    sourceBlockHash: input.sourceBlockHash,
    generation: input.generation,
    timestampMs: Date.now(),
    entries,
  };
}
