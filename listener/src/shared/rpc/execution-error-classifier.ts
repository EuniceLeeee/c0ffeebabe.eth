/**
 * Single owner for RPC / EVM execution error *classification*.
 *
 * Callers keep their own handling semantics (exclude, fatal, retry, "reverted-as-declared");
 * they only delegate the "what kind of error is this" decision here so that a new node
 * error shape (e.g. Reth `EVM error: InvalidFEOpcode`) is recognised everywhere at once.
 * Pure functions, no I/O, no allocation beyond the returned value: safe on hot paths.
 */

/** Reth / Geth JSON-RPC codes that carry an execution failure in `message`. */
const RETH_EXECUTION_ERROR_CODES: ReadonlySet<unknown> = new Set([-32000, -32003, -32015]);

/** Reth reports raw EVM halts as `EVM error: <HaltReason>` (e.g. `InvalidFEOpcode`, `OutOfGas`). */
export const RETH_EVM_HALT_MESSAGE_RE = /^EVM error:\s+[A-Za-z][A-Za-z0-9_]*$/i;

/** Message prefixes that mean the call executed and failed inside the EVM. */
export const EVM_FAILURE_MESSAGE_PREFIX_RE =
  /^(?:execution reverted|invalid opcode|invalid jump destination|stack (?:underflow|overflow)|out of gas)\b/i;

type ErrorShape = {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly cause?: unknown;
  readonly status?: unknown;
  readonly statusCode?: unknown;
};

function hasTransportEnvelope(e: ErrorShape): boolean {
  return Boolean(e.cause) || Number(e.status) >= 400 || Number(e.statusCode) >= 400;
}

/**
 * True when `err` (already unwrapped by the caller, e.g. via getEthersCallRpcError) is a Reth
 * raw EVM halt: execution-error code + `EVM error: <HaltReason>` and no HTTP/transport envelope.
 */
export function isRethEvmHaltError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as ErrorShape;
  if (!RETH_EXECUTION_ERROR_CODES.has(e.code) || hasTransportEnvelope(e)) return false;
  return typeof e.message === "string" && RETH_EVM_HALT_MESSAGE_RE.test(e.message.trim());
}

/** Reth halt or a standard EVM failure prefix on an execution-error code. */
export function isRethExecutionFailure(err: unknown): boolean {
  if (isRethEvmHaltError(err)) return true;
  if (typeof err !== "object" || err === null) return false;
  const e = err as ErrorShape;
  if (!RETH_EXECUTION_ERROR_CODES.has(e.code) || hasTransportEnvelope(e)) return false;
  return typeof e.message === "string" && EVM_FAILURE_MESSAGE_PREFIX_RE.test(e.message.trim());
}

export type RpcErrorCategory = "evm-revert" | "quota" | "transient" | "deadline" | "malformed" | "fatal";

function messageOf(err: unknown): string {
  if (typeof err === "string") return err;
  if (typeof err !== "object" || err === null) return "";
  const e = err as Record<string, unknown>;
  const inner = e.error as Record<string, unknown> | undefined;
  return String(e.shortMessage ?? e.reason ?? inner?.message ?? e.message ?? "");
}

function codeOf(err: unknown): unknown {
  if (typeof err !== "object" || err === null) return undefined;
  const e = err as Record<string, unknown>;
  const inner = e.error as Record<string, unknown> | undefined;
  return inner?.code ?? e.code;
}

/**
 * Coarse, secret-free category for any RPC / simulator failure. Used to keep a
 * category code when an error message must be scrubbed (URLs, keys, payloads).
 */
export function classifyRpcError(err: unknown): RpcErrorCategory {
  const msg = messageOf(err).toLowerCase();
  const code = codeOf(err);
  if (/\b429\b|rate.?limit|too many requests|compute units per second|capacity limit|quota|exceeded .*limit/.test(msg)) return "quota";
  if (/deadline|timed out|timeout|etimedout/.test(msg)) return "deadline";
  // Simulator block-context limits are infrastructure, not protocol behaviour.
  if (/block gas limit exceeded|gas limit reached|exceeds block gas limit/.test(msg)) return "transient";
  if (
    /econnreset|econnrefused|enotfound|socket hang up|fetch failed|network error|bad gateway|service unavailable|http 5\d\d|header not found|missing trie node|internal error/.test(msg) ||
    code === -32603 || code === -32005 || code === -32002
  ) return "transient";
  if (isRethExecutionFailure(err) || code === 3 || code === "CALL_EXCEPTION" || /execution reverted|invalidfeopcode|out of gas|invalid opcode/.test(msg)) {
    return "evm-revert";
  }
  if (/invalid json|unexpected token|malformed|protocol-fault|invalid response/.test(msg)) return "malformed";
  return "fatal";
}
