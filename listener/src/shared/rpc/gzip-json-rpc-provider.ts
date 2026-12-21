import { gzipSync } from "node:zlib";
import {
  FetchRequest,
  JsonRpcProvider,
  type JsonRpcApiProviderOptions,
  type Networkish,
} from "ethers";

export const DEFAULT_RPC_GZIP_MIN_BYTES = 1024;
export const DEFAULT_RPC_GZIP_LEVEL = 1;
/**
 * Alchemy's reverse proxy rejects gzipped JSON-RPC bodies whose uncompressed/compressed
 * ratio exceeds ~35x with HTTP 400 Parse error (zip-bomb guard). Skip gzip above 25x so
 * highly zero-padded ABI payloads are always sent safely uncompressed.
 */
export const DEFAULT_RPC_GZIP_MAX_RATIO = 25;

export interface GzipRpcOptions {
  /** Minimum UTF-8 payload byte size before compressing. Defaults to 1024. */
  readonly minBytes?: number;
  /** zlib compression level (1 = fastest, ~76% reduction on BotVM overrides). Defaults to 1. */
  readonly level?: number;
  /** Override environment lookup (defaults to process.env). */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function isGzipRpcRequestsEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env.SEARCHER_RPC_GZIP_REQUESTS;
  if (raw === undefined || raw === "") return true;
  if (raw === "0" || raw.toLowerCase() === "false") return false;
  if (raw === "1" || raw.toLowerCase() === "true") return true;
  throw new Error("SEARCHER_RPC_GZIP_REQUESTS must be 0, 1, false, or true");
}

/**
 * Local loopback endpoints (Anvil, local prefix muxes, mock test servers)
 * incur $0 egress and frequently do not decode gzipped request bodies.
 */
export function isLoopbackRpcUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host === "0.0.0.0" ||
      host.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

export function shouldGzipRpcUrl(
  url: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return isGzipRpcRequestsEnabled(env) && !isLoopbackRpcUrl(url);
}

/**
 * Build an ethers v6 `FetchRequest` that transparently gzip-compresses JSON-RPC
 * POST request bodies >= `minBytes` for non-loopback RPC endpoints.
 * Reduces large `eth_simulateV1` / `stateOverrides` egress by ~76-81% on Alchemy
 * while preserving full ethers retry/clone semantics and skipping local loopback URLs.
 */
export function createGzipRpcFetchRequest(
  url: string,
  opts?: GzipRpcOptions,
): FetchRequest {
  const req = new FetchRequest(url);
  if (!shouldGzipRpcUrl(url, opts?.env)) {
    return req;
  }
  const minBytes = opts?.minBytes ?? DEFAULT_RPC_GZIP_MIN_BYTES;
  const level = opts?.level ?? DEFAULT_RPC_GZIP_LEVEL;
  req.preflightFunc = async (outgoing) => {
    const body = outgoing.body;
    if (
      body !== null &&
      body.byteLength >= minBytes &&
      !outgoing.getHeader("content-encoding")
    ) {
      const compressed = gzipSync(body, { level });
      if (
        compressed.byteLength < body.byteLength &&
        body.byteLength / compressed.byteLength <= DEFAULT_RPC_GZIP_MAX_RATIO
      ) {
        outgoing.body = new Uint8Array(
          compressed.buffer,
          compressed.byteOffset,
          compressed.byteLength,
        );
        outgoing.setHeader("content-encoding", "gzip");
      }
    }
    return outgoing;
  };
  return req;
}

export function createGzipJsonRpcProvider(
  url: string,
  network?: Networkish,
  options?: JsonRpcApiProviderOptions,
  gzipOptions?: GzipRpcOptions,
): JsonRpcProvider {
  return new JsonRpcProvider(createGzipRpcFetchRequest(url, gzipOptions), network, options);
}

/**
 * Helper for raw `node:http` / `node:https` JSON-RPC POST callers (e.g. `postJsonRpc`).
 * Returns a `Buffer` (gzip-compressed when target is non-loopback, gzip is enabled,
 * payload >= `minBytes`, and compressed bytes are strictly smaller) plus `compressed`.
 */
export function prepareGzipJsonRpcBuffer(
  url: string,
  jsonBody: string,
  opts?: GzipRpcOptions,
): {
  readonly body: Buffer;
  readonly compressed: boolean;
  readonly rawBytes: number;
} {
  const raw = Buffer.from(jsonBody, "utf8");
  if (!shouldGzipRpcUrl(url, opts?.env)) {
    return { body: raw, compressed: false, rawBytes: raw.byteLength };
  }
  const minBytes = opts?.minBytes ?? DEFAULT_RPC_GZIP_MIN_BYTES;
  const level = opts?.level ?? DEFAULT_RPC_GZIP_LEVEL;
  if (raw.byteLength < minBytes) {
    return { body: raw, compressed: false, rawBytes: raw.byteLength };
  }
  const gz = gzipSync(raw, { level });
  if (
    gz.byteLength >= raw.byteLength ||
    raw.byteLength / gz.byteLength > DEFAULT_RPC_GZIP_MAX_RATIO
  ) {
    return { body: raw, compressed: false, rawBytes: raw.byteLength };
  }
  return { body: gz, compressed: true, rawBytes: raw.byteLength };
}

/**
 * Helper for raw `fetch(rpcUrl, ...)` JSON-RPC POST callers.
 * Returns `{ body, headers }` with `content-encoding: gzip` applied whenever
 * the target is non-loopback, gzip is enabled, and the compressed body is smaller.
 */
export function prepareGzipJsonRpcFetchInit(
  url: string,
  jsonBody: string,
  extraHeaders?: Readonly<Record<string, string>>,
  opts?: GzipRpcOptions,
): {
  readonly body: string | Uint8Array<ArrayBuffer>;
  readonly headers: Record<string, string>;
  readonly compressed: boolean;
} {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(extraHeaders ?? {}),
  };
  const prepared = prepareGzipJsonRpcBuffer(url, jsonBody, opts);
  if (!prepared.compressed) {
    return { body: jsonBody, headers, compressed: false };
  }
  headers["content-encoding"] = "gzip";
  const body = new Uint8Array(new ArrayBuffer(prepared.body.byteLength));
  body.set(prepared.body);
  return {
    body,
    headers,
    compressed: true,
  };
}
