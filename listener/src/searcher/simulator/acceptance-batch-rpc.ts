import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { Interface } from "ethers";
import { prepareGzipJsonRpcFetchInit } from "../../shared/rpc/gzip-json-rpc-provider.js";

export const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11";
export const MULTICALL3_ADDRESS_LOWER = MULTICALL3_ADDRESS.toLowerCase();

/** Synthetic non-precompile address used for stateless eth_call / debug_traceCall harnesses. */
export const ACCEPTANCE_BATCH_HARNESS_ADDRESS = "0x000000000000000000000000000000000000ba7e";

const MULTICALL3_IFACE = new Interface([
  "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)",
  "function getEthBalance(address addr) view returns (uint256 balance)",
]);

const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const HEX_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

/** Standard 5-byte stub used by Uniswap V4 hook probes (`PUSH1 0x40; PUSH1 0x00; RETURN`). */
const V4_POOL_MANAGER_ZERO64_STUB = "0x60406000f3";

interface AsmBuilder {
  op(...bytes: number[]): AsmBuilder;
  push1(v: number): AsmBuilder;
  push2(v: number): AsmBuilder;
  push3(v: number): AsmBuilder;
  push4(v: number): AsmBuilder;
  raw(bytes: Uint8Array): AsmBuilder;
  label(name: string): AsmBuilder;
  jump(name: string): AsmBuilder;
  jumpi(name: string): AsmBuilder;
}

function assembleEvm(build: (c: AsmBuilder) => void): string {
  const ops: number[] = [];
  const labels = new Map<string, number>();
  const refs: Array<[number, string]> = [];
  const ctx: AsmBuilder = {
    op(...bytes) {
      for (const b of bytes) ops.push(b);
      return ctx;
    },
    push1(v) {
      ops.push(0x60, v & 0xff);
      return ctx;
    },
    push2(v) {
      ops.push(0x61, (v >> 8) & 0xff, v & 0xff);
      return ctx;
    },
    push3(v) {
      ops.push(0x62, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff);
      return ctx;
    },
    push4(v) {
      ops.push(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
      return ctx;
    },
    raw(bytes) {
      for (const b of bytes) ops.push(b);
      return ctx;
    },
    label(name) {
      labels.set(name, ops.length);
      ops.push(0x5b);
      return ctx;
    },
    jump(name) {
      ops.push(0x61, 0, 0);
      refs.push([ops.length - 2, name]);
      ops.push(0x56);
      return ctx;
    },
    jumpi(name) {
      ops.push(0x61, 0, 0);
      refs.push([ops.length - 2, name]);
      ops.push(0x57);
      return ctx;
    },
  };
  build(ctx);
  for (const [pos, name] of refs) {
    const dest = labels.get(name);
    if (dest === undefined) throw new Error(`missing EVM label ${name}`);
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return `0x${Buffer.from(ops).toString("hex")}`;
}

let cachedExtCodeSizeCode: string | undefined;
let cachedExtCodeHashCode: string | undefined;
const batchTraceDispatcherCache = new Map<string, string>();

/**
 * Stateless `eth_call` bytecode: takes packed `N * 20` byte addresses in calldata and returns `N` bytes
 * where byte `i` is `1` iff `EXTCODESIZE(addr_i) > 0` (`eth_getCode !== "0x"`), else `0`.
 */
export function buildBatchExtCodeSizeCode(): string {
  if (cachedExtCodeSizeCode) return cachedExtCodeSizeCode;
  cachedExtCodeSizeCode = assembleEvm((c) => {
    c.push1(0x00) // [i=0]
      .label("loop")
      .op(0x80) // [i, i]
      .push1(0x14) // [i, i, 20]
      .op(0x02) // [i, off = i*20]
      .op(0x80) // [i, off, off]
      .push1(0x13) // [i, off, off, 19]
      .op(0x01) // [i, off, off+19]
      .op(0x36) // [i, off, off+19, cds]
      .op(0x90) // [i, off, cds, off+19]
      .op(0x10) // [i, off, off+19 < cds]
      .op(0x15) // [i, off, !(off+19 < cds)]
      .jumpi("done") // [i, off]
      .op(0x35) // [i, word32]
      .push1(0x60) // [i, word32, 96]
      .op(0x1c) // [i, addr]
      .op(0x3b) // [i, extcodesize(addr)]
      .op(0x15, 0x15) // [i, size > 0 ? 1 : 0]
      .op(0x81) // [i, bit, i]
      .op(0x53) // MSTORE8(i, bit) -> [i]
      .push1(0x01) // [i, 1]
      .op(0x01) // [i+1]
      .jump("loop")
      .label("done")
      .op(0x50) // [i]
      .push1(0x00) // [i, 0]
      .op(0xf3); // RETURN(0, i)
  });
  return cachedExtCodeSizeCode;
}

/**
 * Stateless `eth_call` bytecode: takes packed `N * 20` byte addresses in calldata and returns `N * 32` bytes
 * where word `i` is `EXTCODEHASH(addr_i)`.
 */
export function buildBatchExtCodeHashCode(): string {
  if (cachedExtCodeHashCode) return cachedExtCodeHashCode;
  cachedExtCodeHashCode = assembleEvm((c) => {
    c.push1(0x00) // [i=0]
      .label("loop")
      .op(0x80) // [i, i]
      .push1(0x14) // [i, i, 20]
      .op(0x02) // [i, off = i*20]
      .op(0x80) // [i, off, off]
      .push1(0x13) // [i, off, off, 19]
      .op(0x01) // [i, off, off+19]
      .op(0x36) // [i, off, off+19, cds]
      .op(0x90) // [i, off, cds, off+19]
      .op(0x10) // [i, off, off+19 < cds]
      .op(0x15) // [i, off, !(off+19 < cds)]
      .jumpi("done") // [i, off]
      .op(0x35) // [i, word32]
      .push1(0x60) // [i, word32, 96]
      .op(0x1c) // [i, addr]
      .op(0x3f) // [i, extcodehash(addr)]
      .op(0x81) // [i, hash, i]
      .push1(0x05) // [i, hash, i, 5]
      .op(0x1b) // [i, hash, i*32]
      .op(0x52) // MSTORE(i*32, hash) -> [i]
      .push1(0x01) // [i, 1]
      .op(0x01) // [i+1]
      .jump("loop")
      .label("done")
      .op(0x50) // [i]
      .push1(0x05) // [i, 5]
      .op(0x1b) // [i*32]
      .push1(0x00) // [i*32, 0]
      .op(0xf3); // RETURN(0, i*32)
  });
  return cachedExtCodeHashCode;
}

export function encodePackedAddresses(addresses: readonly string[]): string {
  const parts: string[] = ["0x"];
  for (const a of addresses) {
    if (!HEX_ADDR_RE.test(a)) throw new Error(`invalid address for packed batch read: ${a}`);
    parts.push(a.slice(2).toLowerCase());
  }
  return parts.join("");
}

export type AcceptanceJsonRpcFn = (method: string, params: readonly unknown[]) => Promise<unknown>;

/**
 * Checks whether each address has non-empty bytecode (`code !== "0x"`) at `blockTag`
 * using 1 `eth_call` (26 CU) per `chunkSize` (default 500) addresses instead of `N` `eth_getCode` (20*N CU).
 */
export async function batchCheckCodePresence(input: {
  readonly rpc: AcceptanceJsonRpcFn;
  readonly addresses: readonly string[];
  readonly blockTag: unknown;
  readonly chunkSize?: number;
  readonly concurrency?: number;
}): Promise<Map<string, boolean>> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.addresses) {
    const k = raw.toLowerCase();
    if (HEX_ADDR_RE.test(k) && !seen.has(k)) {
      seen.add(k);
      unique.push(k);
    }
  }
  const out = new Map<string, boolean>();
  if (unique.length === 0) return out;

  const chunkSize = Math.max(1, Math.min(1000, input.chunkSize ?? 500));
  const code = buildBatchExtCodeSizeCode();
  const stateOverrides = { [ACCEPTANCE_BATCH_HARNESS_ADDRESS]: { code } };
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += chunkSize) {
    chunks.push(unique.slice(i, i + chunkSize));
  }

  const conc = Math.max(1, Math.min(16, input.concurrency ?? 6));
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= chunks.length) return;
      const chunk = chunks[idx]!;
      const data = encodePackedAddresses(chunk);
      const raw = await input.rpc("eth_call", [
        { to: ACCEPTANCE_BATCH_HARNESS_ADDRESS, data, gas: "0x1000000" },
        input.blockTag,
        stateOverrides,
      ]);
      if (typeof raw !== "string" || !HEX_BYTES_RE.test(raw)) {
        throw new Error("invalid BatchExtCodeSize eth_call returnData");
      }
      const bytes = Buffer.from(raw.slice(2), "hex");
      if (bytes.length !== chunk.length) {
        throw new Error(`BatchExtCodeSize length mismatch: got ${bytes.length}, expected ${chunk.length}`);
      }
      for (let i = 0; i < chunk.length; i++) {
        out.set(chunk[i]!, bytes[i]! !== 0);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(conc, chunks.length) }, () => worker()));
  return out;
}

/**
 * Reads `EXTCODEHASH(addr)` for every address at `blockTag` using 1 `eth_call` (26 CU)
 * per `chunkSize` (default 300) addresses. Empty/non-existent accounts return
 * `0x0000...0000` or `keccak256("")` (`0xc5d24601...`).
 */
export const EMPTY_CODE_KECCAK256 = "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470";
export const ZERO_BYTES32 = "0x" + "00".repeat(32);

export function isEmptyExtCodeHash(codeHash: string): boolean {
  const low = codeHash.toLowerCase();
  return low === ZERO_BYTES32 || low === EMPTY_CODE_KECCAK256;
}

export async function batchReadExtCodeHashes(input: {
  readonly rpc: AcceptanceJsonRpcFn;
  readonly addresses: readonly string[];
  readonly blockTag: unknown;
  readonly chunkSize?: number;
  readonly concurrency?: number;
}): Promise<Map<string, string>> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.addresses) {
    const k = raw.toLowerCase();
    if (HEX_ADDR_RE.test(k) && !seen.has(k)) {
      seen.add(k);
      unique.push(k);
    }
  }
  const out = new Map<string, string>();
  if (unique.length === 0) return out;

  const chunkSize = Math.max(1, Math.min(500, input.chunkSize ?? 300));
  const code = buildBatchExtCodeHashCode();
  const stateOverrides = { [ACCEPTANCE_BATCH_HARNESS_ADDRESS]: { code } };
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += chunkSize) {
    chunks.push(unique.slice(i, i + chunkSize));
  }

  const conc = Math.max(1, Math.min(16, input.concurrency ?? 6));
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= chunks.length) return;
      const chunk = chunks[idx]!;
      const data = encodePackedAddresses(chunk);
      const raw = await input.rpc("eth_call", [
        { to: ACCEPTANCE_BATCH_HARNESS_ADDRESS, data, gas: "0x1000000" },
        input.blockTag,
        stateOverrides,
      ]);
      if (typeof raw !== "string" || !HEX_BYTES_RE.test(raw)) {
        throw new Error("invalid BatchExtCodeHash eth_call returnData");
      }
      const hex = raw.slice(2).toLowerCase();
      if (hex.length !== chunk.length * 64) {
        throw new Error(`BatchExtCodeHash length mismatch: got ${hex.length / 64}, expected ${chunk.length}`);
      }
      for (let i = 0; i < chunk.length; i++) {
        out.set(chunk[i]!, `0x${hex.slice(i * 64, (i + 1) * 64)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(conc, chunks.length) }, () => worker()));
  return out;
}

export interface Multicall3CallInput {
  readonly target: string;
  readonly callData: string;
  readonly allowFailure?: boolean;
}

export interface Multicall3CallResult {
  readonly success: boolean;
  readonly returnData: string;
}

/**
 * Executes arbitrary read-only EVM calls via Multicall3 `aggregate3` in 1 `eth_call` (26 CU)
 * per `chunkSize` (default 200) calls.
 */
export async function batchMulticall3Aggregate3(input: {
  readonly rpc: AcceptanceJsonRpcFn;
  readonly calls: readonly Multicall3CallInput[];
  readonly blockTag: unknown;
  readonly chunkSize?: number;
  readonly concurrency?: number;
  readonly gasHex?: string;
}): Promise<Multicall3CallResult[]> {
  if (input.calls.length === 0) return [];
  const chunkSize = Math.max(1, Math.min(400, input.chunkSize ?? 200));
  const out: Multicall3CallResult[] = new Array(input.calls.length);
  const chunks: Array<{ start: number; items: readonly Multicall3CallInput[] }> = [];
  for (let start = 0; start < input.calls.length; start += chunkSize) {
    chunks.push({ start, items: input.calls.slice(start, start + chunkSize) });
  }
  const conc = Math.max(1, Math.min(16, input.concurrency ?? 6));
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= chunks.length) return;
      const { start, items } = chunks[idx]!;
      const encoded = MULTICALL3_IFACE.encodeFunctionData("aggregate3", [
        items.map((c) => ({
          target: c.target,
          allowFailure: c.allowFailure ?? true,
          callData: c.callData,
        })),
      ]);
      const txObj: Record<string, unknown> = { to: MULTICALL3_ADDRESS, data: encoded };
      if (input.gasHex) txObj.gas = input.gasHex;
      const raw = await input.rpc("eth_call", [txObj, input.blockTag]);
      if (typeof raw !== "string" || !HEX_BYTES_RE.test(raw) || raw === "0x") {
        throw new Error("Multicall3.aggregate3 returned empty or malformed data");
      }
      const [decoded] = MULTICALL3_IFACE.decodeFunctionResult("aggregate3", raw) as unknown as [
        readonly { readonly success: boolean; readonly returnData: string }[],
      ];
      if (!Array.isArray(decoded) || decoded.length !== items.length) {
        throw new Error(`Multicall3.aggregate3 length mismatch: got ${decoded?.length}, expected ${items.length}`);
      }
      for (let j = 0; j < items.length; j++) {
        const r = decoded[j]!;
        out[start + j] = {
          success: Boolean(r.success),
          returnData: typeof r.returnData === "string" ? r.returnData.toLowerCase() : "0x",
        };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(conc, chunks.length) }, () => worker()));
  return out;
}

export function encodeMulticall3GetEthBalance(account: string): string {
  return MULTICALL3_IFACE.encodeFunctionData("getEthBalance", [account]);
}

// ---------------------------------------------------------------------------
// Revert-isolated BatchTrace harness for `debug_traceCall({ tracer: "callTracer" })`
// ---------------------------------------------------------------------------

/**
 * Checks whether a callback stub bytecode (installed on `from` for hook callbacks like V4 PoolManager)
 * is safe to embed verbatim into the `CALLER != ADDRESS` branch of `BatchTraceDispatcher`.
 * Currently accepts `""` / `"0x"` (STOP) or `"0x60406000f3"` (return 64 zero bytes) — zero internal jumps.
 */
export function isEmbeddableBatchTraceCallbackStub(stubCodeHex: string | undefined): boolean {
  if (!stubCodeHex || stubCodeHex.toLowerCase() === "0x") return true;
  return stubCodeHex.toLowerCase() === V4_POOL_MANAGER_ZERO64_STUB;
}

/**
 * Dual-entry EVM bytecode for `debug_traceCall({ tracer: "callTracer", stateOverrides })`:
 * - When `CALLER != ADDRESS` (a traced contract calls back into `from`, e.g., V4 hook -> PoolManager):
 *   executes the exact original `callbackStubCode` (e.g., `0x60406000f3` -> returns 64 zero bytes).
 * - When `CALLER == ADDRESS` and selector `0xba7c0001` (`runBatch`):
 *   iterates over packed `[to:32][gasCap:32][value:32][dataLen:32][data:dataLen]` items and self-calls
 *   selector `0xba7c0002` (`traceOne`) for each item.
 * - `traceOne` (`0xba7c0002 || to:32 || gasCap:32 || value:32 || data`):
 *   invokes `to.call{gas: gasCap, value}(data)` (preserving exact `msg.sender == from` and `tx.origin == from`)
 *   and unconditionally `REVERT(0, 0)` so 100% of storage, balances, EIP-1153 transient storage, and EIP-2929
 *   warm access sets roll back before item `i + 1`.
 *
 * In `callTracer` output, `rootTrace.calls[i].calls[0]` IS the exact call tree of item `i`.
 */
export function buildBatchTraceDispatcherCode(callbackStubCodeHex?: string): string {
  const normStub = (callbackStubCodeHex ?? "0x").toLowerCase();
  if (!isEmbeddableBatchTraceCallbackStub(normStub)) {
    throw new Error(`unsupported callback stub for BatchTraceDispatcher: ${normStub}`);
  }
  const cached = batchTraceDispatcherCache.get(normStub);
  if (cached) return cached;

  const stubBytes =
    normStub === V4_POOL_MANAGER_ZERO64_STUB
      ? Uint8Array.from([0x60, 0x40, 0x60, 0x00, 0xf3])
      : Uint8Array.from([0x00]);

  const code = assembleEvm((c) => {
    // 1. Callback vs self-entry check
    c.op(0x33, 0x30, 0x14) // CALLER == ADDRESS
      .jumpi("selfEntry")
      .raw(stubBytes);

    // 2. Self-entry selector dispatch
    c.label("selfEntry")
      .push1(0x04)
      .op(0x36) // [4, cds]
      .op(0x10) // cds < 4 ? (Wait: LT(top=cds, second=4) -> cds < 4!)
      .jumpi("stop")
      .push1(0x00)
      .op(0x35)
      .push1(0xe0)
      .op(0x1c) // [sel4]
      .op(0x80)
      .push4(0xba7c0002)
      .op(0x14)
      .jumpi("traceOne")
      .push4(0xba7c0001)
      .op(0x14)
      .jumpi("runBatch")
      .label("stop")
      .op(0x00);

    // 3. traceOne: [0xba7c0002:4][to:32][gasCap:32][value:32][targetCalldata:rest]
    // Stack on entry: [sel4]
    c.label("traceOne")
      .op(0x50) // pop sel4
      .push1(0x64)
      .op(0x36)
      .op(0x10) // cds < 0x64
      .jumpi("revertEmpty")
      // dataLen = cds - 0x64 -> store in mem[0x00] temporarily, wait: we copy calldata to mem[0x00] so keep on stack!
      .push1(0x64)
      .op(0x36)
      .op(0x03) // [dataLen = cds - 0x64]
      .op(0x80) // [dataLen, dataLen]
      .push1(0x64) // [dataLen, dataLen, 0x64]
      .push1(0x00) // [dataLen, dataLen, 0x64, 0]
      .op(0x37) // CALLDATACOPY(dest=0, off=0x64, size=dataLen) -> [dataLen]
      // Prepare CALL(gas, addr, value, argsOff=0, argsSize=dataLen, retOff=0, retSize=0)
      .push1(0x00) // [dataLen, retSize=0]
      .push1(0x00) // [dataLen, 0, retOff=0]
      .op(0x82) // [dataLen, 0, 0, argsSize=dataLen]
      .push1(0x00) // [dataLen, 0, 0, dataLen, argsOff=0]
      .push1(0x44)
      .op(0x35) // [..., value]
      .push1(0x04)
      .op(0x35) // [..., value, to]
      .push1(0x24)
      .op(0x35) // [..., value, to, gasCap]
      .op(0xf1) // CALL -> [dataLen, success]
      .op(0x50, 0x50) // pop success, dataLen
      .label("revertEmpty")
      .push1(0x00)
      .push1(0x00)
      .op(0xfd); // REVERT(0, 0) -> rolls back 100% of state, transient storage & warm sets!

    // 4. runBatch: [0xba7c0001:4] followed by stream of [to:32][gasCap:32][value:32][dataLen:32][data:dataLen]
    // Memory layout:
    //   mem[0x00] = pos (starts at 4)
    //   mem[0x20] = dataLen
    //   mem[0x40..0x44] = 0xba7c0002 (selector for traceOne)
    //   mem[0x44..0x64] = to
    //   mem[0x64..0x84] = gasCap
    //   mem[0x84..0xa4] = value
    //   mem[0xa4..]     = data
    c.label("runBatch")
      .push1(0x04)
      .push1(0x00)
      .op(0x52) // mem[0x00] = 4
      .push4(0xba7c0002)
      .push1(0xe0)
      .op(0x1b)
      .push1(0x40)
      .op(0x52) // mem[0x40..0x44] = 0xba7c0002

      .label("batchLoop")
      // Check pos + 0x80 <= cds (i.e. cds < pos + 0x80 -> done)
      .push1(0x00)
      .op(0x51) // [pos]
      .push1(0x80)
      .op(0x01) // [pos+0x80]
      .op(0x36) // [pos+0x80, cds]
      .op(0x10) // cds < pos+0x80
      .jumpi("batchDone")

      // Load dataLen = calldataload(pos + 0x60)
      .push1(0x00)
      .op(0x51)
      .push1(0x60)
      .op(0x01)
      .op(0x35) // [dataLen]
      .op(0x80)
      .push1(0x20)
      .op(0x52) // mem[0x20] = dataLen

      // Check pos + 0x80 + dataLen <= cds
      .push1(0x00)
      .op(0x51)
      .push1(0x80)
      .op(0x01)
      .op(0x01) // [pos + 0x80 + dataLen]
      .op(0x36) // [end, cds]
      .op(0x10) // cds < end
      .jumpi("batchDone")

      // Load gasCap = calldataload(pos + 0x20) and ensure gasleft() >= gasCap + 0x20000 (131,072)
      .push1(0x00)
      .op(0x51)
      .push1(0x20)
      .op(0x01)
      .op(0x35) // [gasCap]
      .op(0x80)
      .push1(0x64)
      .op(0x52) // mem[0x64] = gasCap
      .push3(0x020000)
      .op(0x01) // [gasCap + 131072]
      .op(0x5a) // [needed, gasleft]
      .op(0x10) // gasleft < needed
      .jumpi("batchDone")

      // Copy to -> mem[0x44], value -> mem[0x84], data -> mem[0xa4..]
      .push1(0x00)
      .op(0x51)
      .op(0x35)
      .push1(0x44)
      .op(0x52) // mem[0x44] = to
      .push1(0x00)
      .op(0x51)
      .push1(0x40)
      .op(0x01)
      .op(0x35)
      .push1(0x84)
      .op(0x52) // mem[0x84] = value

      // CALLDATACOPY(dest=0xa4, off=pos+0x80, size=dataLen)
      .push1(0x20)
      .op(0x51) // [dataLen]
      .push1(0x00)
      .op(0x51)
      .push1(0x80)
      .op(0x01) // [dataLen, pos+0x80]
      .push1(0xa4) // [dataLen, pos+0x80, 0xa4]
      .op(0x37) // CALLDATACOPY

      // Self-call ADDRESS.call{gas: gasCap + 0x18000}(mem[0x40 .. 0x40 + 0x64 + dataLen])
      .push1(0x00) // retSize=0
      .push1(0x00) // retOff=0
      .push1(0x20)
      .op(0x51)
      .push1(0x64)
      .op(0x01) // argsSize = 0x64 + dataLen
      .push1(0x40) // argsOff = 0x40
      .push1(0x00) // value = 0
      .op(0x30) // address = ADDRESS
      .push1(0x64)
      .op(0x51) // gasCap
      .push3(0x018000)
      .op(0x01) // gas = gasCap + 98304
      .op(0xf1) // CALL
      .op(0x50) // pop success (always 0 due to REVERT)

      // Advance pos = pos + 0x80 + dataLen
      .push1(0x00)
      .op(0x51)
      .push1(0x80)
      .op(0x01)
      .push1(0x20)
      .op(0x51)
      .op(0x01)
      .push1(0x00)
      .op(0x52)
      .jump("batchLoop")

      .label("batchDone")
      .op(0x00);
  });

  batchTraceDispatcherCache.set(normStub, code);
  return code;
}

export interface BatchTraceItem {
  readonly to: string;
  readonly data: string;
  readonly gasCap: bigint;
  readonly value?: bigint;
  /** Optional per-item stateOverrides (for addresses other than `from`). */
  readonly stateOverrides?: Readonly<Record<string, Record<string, unknown>>>;
}

function writeWord32(buf: Buffer, offset: number, value: bigint): void {
  let v = value;
  for (let i = 31; i >= 0; i--) {
    buf[offset + i] = Number(v & 0xffn);
    v >>= 8n;
    if (v === 0n) break;
  }
}

export function encodeBatchTraceCalldata(items: readonly BatchTraceItem[]): string {
  const dataBufs = items.map((it) => {
    const clean = it.data.startsWith("0x") || it.data.startsWith("0X") ? it.data.slice(2) : it.data;
    return Buffer.from(clean, "hex");
  });
  let totalLen = 4;
  for (const b of dataBufs) totalLen += 128 + b.length;
  const out = Buffer.alloc(totalLen);
  out[0] = 0xba;
  out[1] = 0x7c;
  out[2] = 0x00;
  out[3] = 0x01;
  let pos = 4;
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const db = dataBufs[i]!;
    if (!HEX_ADDR_RE.test(it.to)) throw new Error(`invalid BatchTrace target address: ${it.to}`);
    Buffer.from(it.to.slice(2), "hex").copy(out, pos + 12);
    writeWord32(out, pos + 32, it.gasCap);
    writeWord32(out, pos + 64, it.value ?? 0n);
    writeWord32(out, pos + 96, BigInt(db.length));
    pos += 128;
    if (db.length > 0) {
      db.copy(out, pos);
      pos += db.length;
    }
  }
  return `0x${out.toString("hex")}`;
}

function collectTraceTouchedAddresses(node: any, out: Set<string>): void {
  if (!node || typeof node !== "object") return;
  if (typeof node.to === "string" && HEX_ADDR_RE.test(node.to)) {
    out.add(node.to.toLowerCase());
  }
  if (Array.isArray(node.calls)) {
    for (const child of node.calls) collectTraceTouchedAddresses(child, out);
  }
}

function parseHexBigInt(raw: unknown): bigint | null {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return BigInt(raw);
  if (typeof raw === "string" && /^0x[0-9a-fA-F]+$/.test(raw)) return BigInt(raw);
  return null;
}

/**
 * Executes a homogeneous group of `debug_traceCall` items (sharing the same `from` address and
 * optional `callbackStubCode` on `from`) in 1 revert-isolated `debug_traceCall({ tracer: "callTracer" })`.
 *
 * Returns an array aligned 1-to-1 with `items`:
 * - A non-null trace object is strictly verified to have executed `item.to` cleanly without colliding
 *   with any other batch item's overridden state or exhausting gas prematurely.
 * - `null` means that specific item must be re-run standalone (e.g., batch gas cutoff, cross-item
 *   stateOverride address collision, or near-gas-cap).
 */
export async function runRevertIsolatedBatchTrace(input: {
  readonly rpc: AcceptanceJsonRpcFn;
  readonly blockTag: unknown;
  readonly from: string;
  readonly callbackStubCode?: string;
  readonly items: readonly BatchTraceItem[];
  readonly outerGas?: bigint;
}): Promise<Array<any | null>> {
  const { items } = input;
  if (items.length === 0) return [];
  const fromLow = input.from.toLowerCase();
  const dispatcherCode = buildBatchTraceDispatcherCode(input.callbackStubCode);

  const mergedOverrides: Record<string, Record<string, unknown>> = {
    [fromLow]: { code: dispatcherCode },
  };
  const overrideOwners = new Map<string, Set<number>>();
  for (let i = 0; i < items.length; i++) {
    const ov = items[i]!.stateOverrides;
    if (!ov) continue;
    for (const [rawAddr, patch] of Object.entries(ov)) {
      const addr = rawAddr.toLowerCase();
      if (addr === fromLow) continue;
      const existing = mergedOverrides[addr];
      if (existing) {
        if (JSON.stringify(existing) !== JSON.stringify(patch)) {
          throw new Error(`conflicting stateOverrides for ${addr} inside BatchTrace`);
        }
      } else {
        mergedOverrides[addr] = { ...patch };
      }
      let set = overrideOwners.get(addr);
      if (!set) {
        set = new Set<number>();
        overrideOwners.set(addr, set);
      }
      set.add(i);
    }
  }

  let requiredGas = 500_000n;
  let needsSenderBalance = false;
  for (const it of items) {
    requiredGas += it.gasCap + 150_000n;
    if ((it.value ?? 0n) > 0n) needsSenderBalance = true;
  }
  if (needsSenderBalance) {
    mergedOverrides[fromLow] = {
      ...mergedOverrides[fromLow],
      balance: "0x52b7d2dcc80cd2e4000000",
    };
  }
  const outerGas = input.outerGas ?? (requiredGas < 35_000_000n ? requiredGas : 35_000_000n);
  const data = encodeBatchTraceCalldata(items);

  const rootTrace = (await input.rpc("debug_traceCall", [
    { from: fromLow, to: fromLow, data, gas: `0x${outerGas.toString(16)}`, gasPrice: "0x0" },
    input.blockTag,
    { tracer: "callTracer", stateOverrides: mergedOverrides },
  ])) as { readonly calls?: readonly any[] } | null;

  const out: Array<any | null> = new Array(items.length).fill(null);
  const wrapperCalls = Array.isArray(rootTrace?.calls) ? rootTrace!.calls : [];
  for (let i = 0; i < items.length && i < wrapperCalls.length; i++) {
    const wrap = wrapperCalls[i];
    if (!wrap || typeof wrap !== "object") continue;
    if (String(wrap.to ?? "").toLowerCase() !== fromLow) continue;
    const inner = Array.isArray(wrap.calls) ? wrap.calls[0] : null;
    if (!inner || typeof inner !== "object") continue;
    const item = items[i]!;
    if (String(inner.to ?? "").toLowerCase() !== item.to.toLowerCase()) continue;

    // Guard 1: Check for near-gas-cap OOG inside the wrapper.
    const used = parseHexBigInt(inner.gasUsed);
    if (used !== null && used * 10n >= item.gasCap * 9n && inner.error) {
      continue;
    }

    // Guard 2: Verify the item's trace did NOT touch any other batch item's private stateOverride.
    if (overrideOwners.size > 0) {
      const touched = new Set<string>();
      collectTraceTouchedAddresses(inner, touched);
      let collided = false;
      for (const addr of touched) {
        const owners = overrideOwners.get(addr);
        if (owners && !owners.has(i)) {
          collided = true;
          break;
        }
      }
      if (collided) continue;
    }

    out[i] = inner;
  }
  return out;
}

export interface ParityCompatibleTraceEntry {
  readonly type: string;
  readonly action: {
    readonly callType: string;
    readonly from: string;
    readonly to: string;
    readonly input: string;
  };
  readonly error?: string;
}

/**
 * Converts a Geth/Reth `debug_traceCall({ tracer: "callTracer" })` tree into Parity `trace_call`
 * flat trace entries (preserving exact `callType`, `from`, `to`, `input`, and `error` semantics).
 */
export function callTracerTreeToParityTraces(rootNode: any): ParityCompatibleTraceEntry[] {
  const out: ParityCompatibleTraceEntry[] = [];
  const walk = (node: any): void => {
    if (!node || typeof node !== "object") return;
    const rawType = typeof node.type === "string" ? node.type.toLowerCase() : "call";
    const from = typeof node.from === "string" ? node.from.toLowerCase() : "";
    const to = typeof node.to === "string" ? node.to.toLowerCase() : "";
    const input = typeof node.input === "string" ? node.input.toLowerCase() : "0x";
    const error = typeof node.error === "string" && node.error.length > 0 ? node.error : undefined;
    if (to) {
      out.push({
        type: rawType === "create" || rawType === "create2" ? "create" : "call",
        action: {
          callType: rawType,
          from,
          to,
          input,
        },
        ...(error ? { error } : {}),
      });
    }
    if (Array.isArray(node.calls)) {
      for (const child of node.calls) walk(child);
    }
  };
  walk(rootNode);
  return out;
}

/**
 * Converts a raw Ethereum block transaction (`eth_getBlockByNumber(..., true)`) into a normalized
 * `eth_simulateV1` call object, skipping blob sidecar fields while preserving `from`, `to`, `data`,
 * `value`, `gas`, `gasPrice`/`maxFeePerGas`, and `accessList`.
 */
export function rawBlockTxToSimulateCall(
  rawTx: Record<string, any>,
  fallbackBaseFeeHex?: string,
): Record<string, unknown> | null {
  if (!rawTx || typeof rawTx !== "object" || typeof rawTx.from !== "string" || !HEX_ADDR_RE.test(rawTx.from)) {
    return null;
  }
  const txType = rawTx.type != null ? Number(BigInt(rawTx.type)) : 0;
  // Type-3 blob txs lack KZG sidecars on archive RPCs; skip in prefix unless explicitly targeted.
  if (txType === 3) return null;
  const call: Record<string, unknown> = {
    from: rawTx.from.toLowerCase(),
    data: typeof rawTx.input === "string" ? rawTx.input : typeof rawTx.data === "string" ? rawTx.data : "0x",
    value: typeof rawTx.value === "string" ? rawTx.value : "0x0",
    gas: typeof rawTx.gas === "string" ? rawTx.gas : "0x1000000",
  };
  if (typeof rawTx.to === "string" && HEX_ADDR_RE.test(rawTx.to)) {
    call.to = rawTx.to.toLowerCase();
  }
  if (typeof rawTx.gasPrice === "string") {
    call.gasPrice = rawTx.gasPrice;
  } else if (typeof rawTx.maxFeePerGas === "string") {
    call.maxFeePerGas = rawTx.maxFeePerGas;
    if (typeof rawTx.maxPriorityFeePerGas === "string") {
      call.maxPriorityFeePerGas = rawTx.maxPriorityFeePerGas;
    }
  } else if (fallbackBaseFeeHex) {
    call.gasPrice = fallbackBaseFeeHex;
  }
  if (Array.isArray(rawTx.accessList) && rawTx.accessList.length > 0) {
    call.accessList = rawTx.accessList;
  }
  return call;
}

export interface HistoricalRpcCachingProxyStats {
  readonly hits: number;
  readonly misses: number;
  readonly coalesced: number;
  readonly uncacheable: number;
  readonly cachedEntries: number;
  readonly preseededEntries: number;
  readonly upstreamRequests: number;
}

export interface HistoricalRpcCachingProxyHandle {
  readonly url: string;
  readonly port: number;
  stats(): HistoricalRpcCachingProxyStats;
  close(): Promise<void>;
}

const STRICT_HASH32_RE = /^0x[0-9a-fA-F]{64}$/i;
const FLEX_ADDR_RE = /^0x[0-9a-fA-F]{40}$/i;
const MAX_CACHED_JSON_CHARS = 4 * 1024 * 1024;

function normalizeHexQty(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (!/^0x[0-9a-fA-F]+$/i.test(raw)) return null;
  try {
    return `0x${BigInt(raw).toString(16)}`;
  } catch {
    return null;
  }
}

function normalizePinnedBlockTag(raw: unknown): string | null {
  if (typeof raw === "string") {
    return normalizeHexQty(raw);
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.blockHash === "string" && STRICT_HASH32_RE.test(obj.blockHash)) {
      return `bh:${obj.blockHash.toLowerCase()}:${obj.requireCanonical === false ? "0" : "1"}`;
    }
    if (typeof obj.blockNumber === "string") {
      const q = normalizeHexQty(obj.blockNumber);
      if (q) return `bn:${q}`;
    }
  }
  return null;
}

function stableJsonNormalize(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return /^0x[0-9a-fA-F]+$/.test(val) ? val.toLowerCase() : val;
  if (typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(stableJsonNormalize);
  const rec = val as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(rec).sort()) {
    const v = rec[k];
    if (v !== undefined) out[k] = stableJsonNormalize(v);
  }
  return out;
}

/**
 * Computes a deterministic cache key ONLY for strictly immutable historical JSON-RPC reads
 * (pinned hex block numbers, EIP-1898 block hashes, or mined transaction/block hashes).
 * Returns `null` for any mutable tag (`latest`/`pending`/`safe`/`finalized`) or mutating method.
 */
export function buildImmutableHistoricalRpcCacheKey(method: unknown, params: unknown): string | null {
  if (typeof method !== "string") return null;
  const p = Array.isArray(params) ? params : [];
  switch (method) {
    case "eth_chainId":
      return p.length === 0 ? "eth_chainId" : null;
    case "eth_getBlockByNumber": {
      const q = normalizeHexQty(p[0]);
      if (!q) return null;
      return `eth_getBlockByNumber|${q}|${Boolean(p[1]) ? "1" : "0"}`;
    }
    case "eth_getBlockByHash": {
      if (typeof p[0] !== "string" || !STRICT_HASH32_RE.test(p[0])) return null;
      return `eth_getBlockByHash|${p[0].toLowerCase()}|${Boolean(p[1]) ? "1" : "0"}`;
    }
    case "eth_getBlockReceipts": {
      const tag = normalizePinnedBlockTag(p[0]);
      if (!tag) return null;
      return `eth_getBlockReceipts|${tag}`;
    }
    case "eth_getTransactionByHash":
    case "eth_getTransactionReceipt":
    case "eth_getRawTransactionByHash":
    case "trace_transaction": {
      if (typeof p[0] !== "string" || !STRICT_HASH32_RE.test(p[0])) return null;
      return `${method}|${p[0].toLowerCase()}`;
    }
    case "trace_block": {
      const q = normalizeHexQty(p[0]);
      if (!q) return null;
      return `trace_block|${q}`;
    }
    case "eth_getCode":
    case "eth_getBalance":
    case "eth_getTransactionCount": {
      if (typeof p[0] !== "string" || !FLEX_ADDR_RE.test(p[0])) return null;
      const tag = normalizePinnedBlockTag(p[1]);
      if (!tag) return null;
      return `${method}|${p[0].toLowerCase()}|${tag}`;
    }
    case "eth_getStorageAt": {
      if (typeof p[0] !== "string" || !FLEX_ADDR_RE.test(p[0])) return null;
      const slot = normalizeHexQty(p[1]);
      const tag = normalizePinnedBlockTag(p[2]);
      if (!slot || !tag) return null;
      return `eth_getStorageAt|${p[0].toLowerCase()}|${slot}|${tag}`;
    }
    case "eth_call": {
      if (!p[0] || typeof p[0] !== "object" || Array.isArray(p[0])) return null;
      const tag = normalizePinnedBlockTag(p[1]);
      if (!tag) return null;
      const overrides = p[2] !== undefined ? `|${JSON.stringify(stableJsonNormalize(p[2]))}` : "";
      return `eth_call|${tag}|${JSON.stringify(stableJsonNormalize(p[0]))}${overrides}`;
    }
    case "eth_getLogs": {
      if (!p[0] || typeof p[0] !== "object" || Array.isArray(p[0])) return null;
      const f = p[0] as Record<string, unknown>;
      const hasPinnedHash = typeof f.blockHash === "string" && STRICT_HASH32_RE.test(f.blockHash);
      const fromQ = normalizeHexQty(f.fromBlock);
      const toQ = normalizeHexQty(f.toBlock);
      if (!hasPinnedHash && !(fromQ && toQ)) return null;
      return `eth_getLogs|${JSON.stringify(stableJsonNormalize(f))}`;
    }
    case "debug_traceBlockByNumber":
    case "trace_replayBlockTransactions": {
      const q = normalizeHexQty(p[0]);
      if (!q) return null;
      return `${method}|${q}|${JSON.stringify(stableJsonNormalize(p.slice(1)))}`;
    }
    case "eth_simulateV1": {
      if (!p[0] || typeof p[0] !== "object" || Array.isArray(p[0])) return null;
      const tag = normalizePinnedBlockTag(p[1]);
      if (!tag) return null;
      return `eth_simulateV1|${tag}|${JSON.stringify(stableJsonNormalize(p[0]))}`;
    }
    default:
      return null;
  }
}

function isCacheableHistoricalResult(method: string, result: unknown): boolean {
  if (result === null || result === undefined) return false;
  if (method === "eth_getTransactionByHash" || method === "eth_getTransactionReceipt") {
    return typeof result === "object" && typeof (result as Record<string, unknown>).blockHash === "string";
  }
  if (method === "eth_getBlockReceipts" || method === "eth_simulateV1" || method === "trace_block" || method === "debug_traceBlockByNumber" || method === "trace_replayBlockTransactions") {
    return Array.isArray(result);
  }
  return true;
}

/**
 * Localhost immutable historical JSON-RPC caching proxy shared across batch replay child
 * processes and Anvil forks. Caches ONLY finalized immutable historical reads with LRU eviction
 * and concurrent in-flight deduplication; never caches errors or mutable tags (`latest`/`pending`).
 */
export async function startHistoricalRpcCachingProxy(options: {
  readonly upstreamRpcUrl: string;
  readonly initialBlockCache?: ReadonlyMap<number, { readonly block: any; readonly receipts: readonly any[] }>;
  readonly maxEntries?: number;
  readonly requestTimeoutMs?: number;
}): Promise<HistoricalRpcCachingProxyHandle> {
  const maxEntries = Math.max(256, options.maxEntries ?? 16_000);
  const requestTimeoutMs = Math.max(10_000, options.requestTimeoutMs ?? 120_000);
  const cache = new Map<string, string>();
  const inFlight = new Map<string, Promise<{ readonly result?: unknown; readonly error?: unknown }>>();
  let hits = 0;
  let misses = 0;
  let coalesced = 0;
  let uncacheable = 0;
  let preseededEntries = 0;
  let upstreamRequests = 0;

  const setCachedJson = (key: string, serializedResult: string): void => {
    if (serializedResult.length > MAX_CACHED_JSON_CHARS) return;
    if (cache.has(key)) cache.delete(key);
    cache.set(key, serializedResult);
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const getCachedResult = (key: string): { readonly hit: true; readonly result: unknown } | { readonly hit: false } => {
    const raw = cache.get(key);
    if (raw === undefined) return { hit: false };
    cache.delete(key);
    cache.set(key, raw);
    return { hit: true, result: JSON.parse(raw) };
  };

  const seedEntry = (key: string | null, value: unknown): void => {
    if (!key || value === null || value === undefined) return;
    try {
      const json = JSON.stringify(value);
      if (json.length <= MAX_CACHED_JSON_CHARS) {
        setCachedJson(key, json);
        preseededEntries++;
      }
    } catch {
      /* ignore non-serializable seed */
    }
  };

  if (options.initialBlockCache) {
    for (const [blockNumber, entry] of options.initialBlockCache.entries()) {
      const q = `0x${blockNumber.toString(16)}`;
      if (entry.block && typeof entry.block === "object") {
        seedEntry(`eth_getBlockByNumber|${q}|1`, entry.block);
        const txs = Array.isArray(entry.block.transactions) ? entry.block.transactions : [];
        const headerOnly = {
          ...entry.block,
          transactions: txs.map((t: any) => (typeof t === "string" ? t : String(t?.hash ?? ""))),
        };
        seedEntry(`eth_getBlockByNumber|${q}|0`, headerOnly);
        if (typeof entry.block.hash === "string" && STRICT_HASH32_RE.test(entry.block.hash)) {
          const bh = entry.block.hash.toLowerCase();
          seedEntry(`eth_getBlockByHash|${bh}|1`, entry.block);
          seedEntry(`eth_getBlockByHash|${bh}|0`, headerOnly);
        }
        for (const tx of txs) {
          if (tx && typeof tx === "object" && typeof tx.hash === "string" && STRICT_HASH32_RE.test(tx.hash)) {
            seedEntry(`eth_getTransactionByHash|${tx.hash.toLowerCase()}`, tx);
          }
        }
      }
      if (Array.isArray(entry.receipts)) {
        seedEntry(`eth_getBlockReceipts|${q}`, entry.receipts);
        for (const r of entry.receipts) {
          if (r && typeof r === "object" && typeof r.transactionHash === "string" && STRICT_HASH32_RE.test(r.transactionHash)) {
            seedEntry(`eth_getTransactionReceipt|${r.transactionHash.toLowerCase()}`, r);
          }
        }
      }
    }
  }

  const forwardUpstream = async (bodyObj: unknown): Promise<any> => {
    upstreamRequests++;
    const prepared = prepareGzipJsonRpcFetchInit(options.upstreamRpcUrl, JSON.stringify(bodyObj));
    const resp = await fetch(options.upstreamRpcUrl, {
      method: "POST",
      headers: prepared.headers,
      body: prepared.body,
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${text.slice(0, 200)}`);
    }
    return JSON.parse(text);
  };

  const cacheSuccessResult = (method: string, params: unknown, key: string, result: unknown): void => {
    if (!isCacheableHistoricalResult(method, result)) return;
    try {
      const serialized = JSON.stringify(result);
      setCachedJson(key, serialized);
      // Opportunistically populate header-only block cache when full block was fetched.
      if (
        method === "eth_getBlockByNumber" &&
        Array.isArray(params) &&
        Boolean(params[1]) &&
        result &&
        typeof result === "object" &&
        Array.isArray((result as Record<string, unknown>).transactions)
      ) {
        const q = normalizeHexQty(params[0]);
        if (q) {
          const blk = result as Record<string, unknown>;
          const headerOnly = {
            ...blk,
            transactions: (blk.transactions as any[]).map((t) =>
              typeof t === "string" ? t : String(t?.hash ?? ""),
            ),
          };
          setCachedJson(`eth_getBlockByNumber|${q}|0`, JSON.stringify(headerOnly));
        }
      }
    } catch {
      /* ignore */
    }
  };

  const handleRequests = async (
    reqs: readonly any[],
    wasBatch: boolean,
  ): Promise<any> => {
    const results: any[] = new Array(reqs.length);
    const missSlots: Array<{
      readonly index: number;
      readonly req: any;
      readonly cacheKey: string | null;
      readonly resolveInFlight?: (v: { readonly result?: unknown; readonly error?: unknown }) => void;
    }> = [];
    const waitPromises: Array<Promise<void>> = [];

    for (let i = 0; i < reqs.length; i++) {
      const req = reqs[i];
      if (!req || typeof req !== "object") {
        uncacheable++;
        missSlots.push({ index: i, req, cacheKey: null });
        continue;
      }
      const key = buildImmutableHistoricalRpcCacheKey(req.method, req.params);
      if (key === null) {
        uncacheable++;
        missSlots.push({ index: i, req, cacheKey: null });
        continue;
      }
      const cached = getCachedResult(key);
      if (cached.hit) {
        hits++;
        results[i] = { jsonrpc: "2.0", id: req.id ?? null, result: cached.result };
        continue;
      }
      const pending = inFlight.get(key);
      if (pending) {
        coalesced++;
        const slotIdx = i;
        const reqId = req.id ?? null;
        waitPromises.push(
          pending.then((res) => {
            results[slotIdx] =
              res.error !== undefined
                ? { jsonrpc: "2.0", id: reqId, error: res.error }
                : { jsonrpc: "2.0", id: reqId, result: res.result };
          }),
        );
        continue;
      }
      misses++;
      let resolveFn!: (v: { readonly result?: unknown; readonly error?: unknown }) => void;
      const p = new Promise<{ readonly result?: unknown; readonly error?: unknown }>((res) => {
        resolveFn = res;
      });
      inFlight.set(key, p);
      missSlots.push({ index: i, req, cacheKey: key, resolveInFlight: resolveFn });
    }

    if (missSlots.length > 0) {
      const upstreamPayload =
        missSlots.length === 1 && !wasBatch
          ? missSlots[0]!.req
          : missSlots.map((slot, idx) => ({
              jsonrpc: "2.0",
              id: idx + 1,
              method: slot.req?.method,
              params: slot.req?.params ?? [],
            }));
      try {
        const rawUpstream = await forwardUpstream(upstreamPayload);
        const byUpstreamId = new Map<number, any>();
        if (missSlots.length === 1 && !wasBatch) {
          byUpstreamId.set(0, rawUpstream);
        } else if (Array.isArray(rawUpstream)) {
          for (const item of rawUpstream) {
            if (item && typeof item === "object" && typeof item.id === "number") {
              byUpstreamId.set(item.id - 1, item);
            }
          }
        }
        for (let idx = 0; idx < missSlots.length; idx++) {
          const slot = missSlots[idx]!;
          const item = byUpstreamId.get(idx);
          const reqId = slot.req?.id ?? null;
          if (!item || typeof item !== "object") {
            const errObj = { code: -32603, message: "missing upstream batch item" };
            results[slot.index] = { jsonrpc: "2.0", id: reqId, error: errObj };
            slot.resolveInFlight?.({ error: errObj });
            if (slot.cacheKey) inFlight.delete(slot.cacheKey);
            continue;
          }
          if ("error" in item && item.error !== undefined) {
            results[slot.index] = { jsonrpc: "2.0", id: reqId, error: item.error };
            slot.resolveInFlight?.({ error: item.error });
            if (slot.cacheKey) inFlight.delete(slot.cacheKey);
            continue;
          }
          results[slot.index] = { jsonrpc: "2.0", id: reqId, result: item.result };
          if (slot.cacheKey) {
            cacheSuccessResult(String(slot.req.method), slot.req.params, slot.cacheKey, item.result);
            inFlight.delete(slot.cacheKey);
          }
          slot.resolveInFlight?.({ result: item.result });
        }
      } catch (err) {
        const errObj = {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        };
        for (const slot of missSlots) {
          results[slot.index] = { jsonrpc: "2.0", id: slot.req?.id ?? null, error: errObj };
          if (slot.cacheKey) inFlight.delete(slot.cacheKey);
          slot.resolveInFlight?.({ error: errObj });
        }
      }
    }

    if (waitPromises.length > 0) {
      await Promise.all(waitPromises);
    }
    return wasBatch ? results : results[0];
  };

  const server: HttpServer = createHttpServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const wasBatch = Array.isArray(parsed);
          const reqs = wasBatch ? parsed : [parsed];
          const reply = await handleRequests(reqs, wasBatch);
          const body = JSON.stringify(reply);
          res.writeHead(200, { "content-type": "application/json" }).end(body);
        } catch (err) {
          res
            .writeHead(502, { "content-type": "application/json" })
            .end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: null,
                error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
              }),
            );
        }
      })();
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address();
  if (!addr || typeof addr !== "object") {
    server.close();
    throw new Error("Historical RPC caching proxy failed to bind local port");
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    stats: () => ({
      hits,
      misses,
      coalesced,
      uncacheable,
      cachedEntries: cache.size,
      preseededEntries,
      upstreamRequests,
    }),
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
