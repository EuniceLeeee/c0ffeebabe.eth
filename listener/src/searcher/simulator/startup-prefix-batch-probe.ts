import {
  buildExecuteCalldataBytes,
  buildRawExecuteCalldataBytes,
  canUseRawExecuteCalldata,
} from "../../shared/executor/botvm-executor.js";
import {
  compileStartupPrefix,
  startupPrefixFailure,
  type StartupPrefixReceipt,
} from "./startup-prefix-program.js";

const BATCH_MAGIC = 0xba7c0001n;
const BATCH_PREFIX = Buffer.from([0xba, 0x7c, 0x00, 0x00]);
const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;

function writeUint256BE(buf: Buffer, offset: number, value: bigint): void {
  let v = value;
  for (let i = 31; i >= 0; i--) {
    buf[offset + i] = Number(v & 0xffn);
    v >>= 8n;
    if (v === 0n) break;
  }
}

function readUint256BE(buf: Buffer, offset: number): bigint {
  const hi0 = buf.readBigUInt64BE(offset);
  const hi1 = buf.readBigUInt64BE(offset + 8);
  const lo0 = buf.readBigUInt64BE(offset + 16);
  const lo1 = buf.readBigUInt64BE(offset + 24);
  if (hi0 === 0n && hi1 === 0n && lo0 === 0n) return lo1;
  return (hi0 << 192n) | (hi1 << 128n) | (lo0 << 64n) | lo1;
}

/**
 * Per-item gas ceiling inside BatchProbe. Normal 1-4 hop startup prefix swaps
 * consume ~150k-600k gas; any item reverting near this cap automatically falls
 * back to standalone TX_GAS (16.77M) simulation so zero false OOGs can occur.
 */
export const STARTUP_BATCH_ITEM_GAS_CAP = 3_500_000n;
export const STARTUP_BATCH_MAX_ITEMS_PER_CALL = 30;
export const STARTUP_BATCH_MAX_CALLS_PER_SIM = 3;

interface AsmBuilder {
  op(...bytes: number[]): AsmBuilder;
  push1(v: number): AsmBuilder;
  push2(v: number): AsmBuilder;
  push3(v: number): AsmBuilder;
  push4(v: number): AsmBuilder;
  pushAddr(addr: string): AsmBuilder;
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
    pushAddr(addr) {
      const hex = addr.startsWith("0x") || addr.startsWith("0X") ? addr.slice(2) : addr;
      if (hex.length !== 40) throw new Error(`invalid EVM address ${addr}`);
      const bytes = Buffer.from(hex, "hex");
      if (bytes.length !== 20) throw new Error(`invalid EVM address ${addr}`);
      ops.push(0x73, ...bytes);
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

const recorderCodeCache = new Map<string, string>();
const probeOwnerCodeCache = new Map<string, string>();

/**
 * Replaces the standalone LOG1 recorder inside BatchProbe: forwards the 4-word
 * receipt (hop, amountIn, amountOut, amountSpent) to owner.onReceipt(), which
 * stores it in EIP-1153 transient storage before probeOne packs and reverts.
 */
export function buildBatchRecorderCode(executor: string, owner: string): string {
  const cacheKey = `${executor.toLowerCase()}:${owner.toLowerCase()}`;
  const cached = recorderCodeCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const code = assembleEvm((c) => {
    c.op(0x33)
      .pushAddr(executor)
      .op(0x14)
      .push1(0x84)
      .op(0x36, 0x14, 0x16)
      .jumpi("ok")
      .op(0x5f, 0x5f, 0xfd)
      .label("ok")
      .push4(0xba7c0002)
      .push1(0xe0)
      .op(0x1b, 0x5f, 0x52)
      .push1(0x80)
      .push1(0x04)
      .push1(0x04)
      .op(0x37)
      .op(0x5f, 0x5f)
      .push1(0x84)
      .op(0x5f, 0x5f)
      .pushAddr(owner)
      .op(0x5a, 0xf1)
      .jumpi("done")
      .op(0x5f, 0x5f, 0xfd)
      .label("done")
      .op(0x00);
  });
  recorderCodeCache.set(cacheKey, code);
  return code;
}

/**
 * Installed on `owner` only inside `eth_simulateV1` stateOverrides (`validation: false`).
 * Preserves exact `tx.origin == owner` and `msg.sender == owner` at `BotVM`, while
 * isolating every probe in a reverted child call so pool reserves, ticks, balances,
 * and transient slots roll back 100% between items.
 */
export function buildBatchProbeOwnerCode(executor: string): string {
  const cacheKey = executor.toLowerCase();
  const cached = probeOwnerCodeCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const code = assembleEvm((c) => {
    c.push1(0x04).op(0x36, 0x10).jumpi("stop");
    c.op(0x5f, 0x35).push1(0xe0).op(0x1c);
    c.op(0x80).push4(0xba7c0002).op(0x14).jumpi("onReceipt");
    c.op(0x80).push4(0xba7c0001).op(0x14).jumpi("probeOne");
    c.push4(0xba7c0000).op(0x14).jumpi("runBatch");
    c.op(0x5f, 0x5f, 0xfd);
    c.label("stop").op(0x00);

    // 1. onReceipt(uint256 hop, uint256 amountIn, uint256 amountOut, uint256 amountSpent)
    c.label("onReceipt");
    c.op(0x50).push1(0x84).op(0x36, 0x14).jumpi("rcptOk").op(0x5f, 0x5f, 0xfd);
    c.label("rcptOk");
    c.push4(0xf0000000).op(0x5c);
    c.op(0x80).push1(0x01).op(0x01).push4(0xf0000000).op(0x5d);
    c.push1(0x02).op(0x1b).push4(0xf0000001).op(0x01);
    c.push1(0x04).op(0x35).op(0x81).op(0x5d);
    c.push1(0x24).op(0x35).op(0x81).push1(0x01).op(0x01).op(0x5d);
    c.push1(0x44).op(0x35).op(0x81).push1(0x02).op(0x01).op(0x5d);
    c.push1(0x64).op(0x35).op(0x90).push1(0x03).op(0x01).op(0x5d);
    c.op(0x00);

    // 2. probeOne: [0xba7c0001:4][amount:32][gasCap:32][botvmCalldata:len]
    c.label("probeOne");
    c.op(0x50).op(0x33, 0x30, 0x14).jumpi("selfOk").op(0x5f, 0x5f, 0xfd);
    c.label("selfOk");
    c.push1(0x04).op(0x35).op(0x5f, 0x52);
    c.op(0x5f, 0x51, 0x15).jumpi("afterFund");
    c.op(0x5f, 0x5f, 0x5f, 0x5f)
      .op(0x5f, 0x51)
      .pushAddr(executor)
      .op(0x5a, 0xf1)
      .jumpi("afterFund")
      .op(0x5f, 0x5f, 0xfd);
    c.label("afterFund");
    c.push1(0x44).op(0x36, 0x03).op(0x5f, 0x52);
    c.op(0x5f, 0x51).push1(0x44).push2(0x0100).op(0x37);
    c.op(0x5a).push1(0x20).op(0x52);
    c.op(0x5f, 0x5f)
      .op(0x5f, 0x51)
      .push2(0x0100)
      .op(0x5f)
      .pushAddr(executor)
      .push1(0x24)
      .op(0x35, 0xf1);
    c.push1(0x40).op(0x52);
    c.op(0x5a).push1(0x20).op(0x51).op(0x03).push1(0x60).op(0x52);

    c.push4(0xba7c0001).push3(0x010000).op(0x52);
    c.push1(0x40).op(0x51).push3(0x010020).op(0x52);
    c.push1(0x60).op(0x51).push3(0x010040).op(0x52);

    c.push1(0x40).op(0x51).jumpi("probeSuccess");
    c.op(0x3d).push3(0x010060).op(0x52);
    c.op(0x3d, 0x5f).push3(0x010080).op(0x3e);
    c.op(0x3d).push1(0x80).op(0x01).push3(0x010000).op(0xfd);

    c.label("probeSuccess");
    c.push4(0xf0000000).op(0x5c).op(0x80).push3(0x010060).op(0x52);
    c.push1(0x02).op(0x1b).push1(0x80).op(0x52);
    c.op(0x5f).push1(0xa0).op(0x52);
    c.label("copyLoop");
    c.push1(0x80).op(0x51).push1(0xa0).op(0x51).op(0x10).jumpi("copyBody");
    c.push1(0x80).op(0x51).push1(0x05).op(0x1b).push1(0x80).op(0x01).push3(0x010000).op(0xfd);
    c.label("copyBody");
    c.push1(0xa0).op(0x51).push4(0xf0000001).op(0x01, 0x5c);
    c.push1(0xa0).op(0x51).push1(0x05).op(0x1b).push3(0x010080).op(0x01).op(0x52);
    c.push1(0xa0).op(0x51).push1(0x01).op(0x01).push1(0xa0).op(0x52);
    c.jump("copyLoop");

    // 3. runBatch: stream of [amount:32][gasCap:32][len:32][calldata:len]
    // Note: loop guard checks remaining gas >= 1,600,000 (0x186a00) so up to ~35 normal
    // items fit into one 16.77M tx while probeOne still caps each item at gasCap.
    c.label("runBatch");
    c.push1(0x04).op(0x5f, 0x52);
    c.op(0x5f).push1(0x20).op(0x52);
    c.push3(0x010020).push1(0x40).op(0x52);
    c.label("batchLoop");
    c.op(0x36).op(0x5f, 0x51).op(0x10).jumpi("batchBody");
    c.jump("batchFinish");
    c.label("batchBody");
    c.op(0x36).op(0x5f, 0x51).push1(0x60).op(0x01).op(0x11).jumpi("batchFinish");
    c.op(0x5f, 0x51, 0x35).push1(0x60).op(0x52);
    c.op(0x5f, 0x51).push1(0x20).op(0x01, 0x35).push1(0x80).op(0x52);
    c.op(0x5f, 0x51).push1(0x40).op(0x01, 0x35).push1(0xa0).op(0x52);
    c.push2(0xfd00).push1(0xa0).op(0x51).push1(0x44).op(0x01).op(0x11).jumpi("batchFinish");
    c.push3(0x186a00).op(0x5a, 0x10).jumpi("batchFinish");

    c.push4(0xba7c0001).push1(0xe0).op(0x1b).push2(0x0100).op(0x52);
    c.push1(0x60).op(0x51).push2(0x0104).op(0x52);
    c.push1(0x80).op(0x51).push2(0x0124).op(0x52);
    c.push1(0xa0).op(0x51).op(0x5f, 0x51).push1(0x60).op(0x01).push2(0x0144).op(0x37);
    c.op(0x5f, 0x5f)
      .push1(0xa0)
      .op(0x51)
      .push1(0x44)
      .op(0x01)
      .push2(0x0100)
      .op(0x5f, 0x30)
      .push2(0xea60)
      .op(0x5a, 0x03)
      .op(0xf1);
    c.jumpi("batchFinish");
    c.push1(0x80).op(0x3d, 0x10).jumpi("batchFinish");
    c.push1(0x20).op(0x5f).push1(0xc0).op(0x3e);
    c.push1(0xc0).op(0x51).push4(0xba7c0001).op(0x14, 0x15).jumpi("batchFinish");
    c.push1(0x40)
      .op(0x51)
      .op(0x3d, 0x81, 0x52)
      .op(0x3d, 0x5f)
      .op(0x82)
      .push1(0x20)
      .op(0x01)
      .op(0x3e);
    c.op(0x3d).push1(0x20).op(0x01).op(0x01).push1(0x40).op(0x52);
    c.push1(0x20).op(0x51).push1(0x01).op(0x01).push1(0x20).op(0x52);
    c.op(0x5f, 0x51).push1(0x60).op(0x01).push1(0xa0).op(0x51).op(0x01).op(0x5f, 0x52);
    c.jump("batchLoop");
    c.label("batchFinish");
    c.push1(0x20).op(0x51).push3(0x010000).op(0x52);
    c.push3(0x010000).push1(0x40).op(0x51).op(0x03).push3(0x010000).op(0xf3);
  });
  probeOwnerCodeCache.set(cacheKey, code);
  return code;
}

export type CompiledStartupBatchItem = {
  readonly compiled: ReturnType<typeof compileStartupPrefix>;
  readonly executeCalldata: Uint8Array;
};

export function encodeStartupBatchCalldata(
  items: readonly CompiledStartupBatchItem[],
  gasCap = STARTUP_BATCH_ITEM_GAS_CAP,
): string {
  let totalLen = 4;
  for (const item of items) {
    totalLen += 96 + item.executeCalldata.length;
  }
  const out = Buffer.alloc(totalLen);
  BATCH_PREFIX.copy(out, 0);
  let pos = 4;
  for (const item of items) {
    writeUint256BE(out, pos, item.compiled.amount);
    writeUint256BE(out, pos + 32, gasCap);
    out.writeUInt32BE(item.executeCalldata.length >>> 0, pos + 92);
    pos += 96;
    const cd = item.executeCalldata;
    if (cd.length > 0) {
      Buffer.from(cd.buffer, cd.byteOffset, cd.byteLength).copy(out, pos);
      pos += cd.length;
    }
  }
  return `0x${out.toString("hex")}`;
}

export function buildStartupBatchItem(
  compiled: ReturnType<typeof compileStartupPrefix>,
  preferRawEntry: boolean,
): CompiledStartupBatchItem | null {
  const scriptBytes = compiled.scriptBytes;
  const executeCalldata =
    preferRawEntry && canUseRawExecuteCalldata(scriptBytes)
      ? buildRawExecuteCalldataBytes(scriptBytes)
      : buildExecuteCalldataBytes(scriptBytes);
  if (68 + executeCalldata.length > 0xfd00) return null;
  return { compiled, executeCalldata };
}

export interface DecodedStartupBatchOutcome {
  readonly ok: boolean;
  readonly gasUsed: bigint;
  readonly returnData: string;
  readonly receipts: readonly StartupPrefixReceipt[];
  readonly failure?: { hop: number; callTarget: string; reason: string };
  readonly nearGasCap: boolean;
}

export function decodeStartupBatchReturnData(
  returnDataHex: string,
  items: readonly CompiledStartupBatchItem[],
  diagnosticKey: string,
  gasCap = STARTUP_BATCH_ITEM_GAS_CAP,
): DecodedStartupBatchOutcome[] {
  if (typeof returnDataHex !== "string" || !HEX_BYTES_RE.test(returnDataHex)) {
    throw new Error("malformed BatchProbe returnData");
  }
  const ret = Buffer.from(returnDataHex.slice(2), "hex");
  if (ret.length < 32) throw new Error("malformed BatchProbe returnData");
  const processed = Number(readUint256BE(ret, 0));
  if (!Number.isSafeInteger(processed) || processed < 0 || processed > items.length) {
    throw new Error(`invalid BatchProbe processed count ${processed}`);
  }
  let pos = 32;
  const out: DecodedStartupBatchOutcome[] = [];
  for (let i = 0; i < processed; i++) {
    if (pos + 32 > ret.length) throw new Error("truncated BatchProbe item length");
    const rsize = Number(readUint256BE(ret, pos));
    pos += 32;
    if (rsize < 128 || pos + rsize > ret.length) throw new Error("truncated BatchProbe item body");
    const itemStart = pos;
    pos += rsize;
    const magic = readUint256BE(ret, itemStart);
    if (magic !== BATCH_MAGIC) throw new Error("invalid BatchProbe item magic");
    const ok = readUint256BE(ret, itemStart + 32) === 1n;
    const gasUsed = readUint256BE(ret, itemStart + 64);
    const countOrSize = Number(readUint256BE(ret, itemStart + 96));
    const compiled = items[i]!.compiled;
    if (ok) {
      if (128 + countOrSize * 128 > rsize) {
        throw new Error("truncated BatchProbe receipt words");
      }
      let validReceipts = countOrSize === compiled.legs.length + 1;
      const receipts: StartupPrefixReceipt[] = [];
      if (validReceipts) {
        for (let r = 0; r < countOrSize; r++) {
          const base = itemStart + 128 + r * 128;
          const hop = readUint256BE(ret, base);
          const amountIn = readUint256BE(ret, base + 32);
          const amountOut = readUint256BE(ret, base + 64);
          const amountSpent = readUint256BE(ret, base + 96);
          const expectedHop = r === 0 ? compiled.fundingContext : r - 1;
          const expectedIn = r === 0 ? compiled.amount : receipts[r - 1]!.amountOut;
          if (
            hop !== BigInt(expectedHop) ||
            amountIn !== expectedIn ||
            amountSpent > amountIn ||
            (r === 0 && (amountOut !== compiled.amount || amountSpent !== compiled.amount))
          ) {
            validReceipts = false;
            break;
          }
          receipts.push(Object.freeze({
            hop: r === 0 ? -1 : expectedHop,
            amountIn,
            amountSpent,
            amountOut,
          }));
        }
      }
      if (validReceipts) {
        out.push({
          ok: true,
          gasUsed,
          returnData: "0x",
          receipts: Object.freeze(receipts),
          nearGasCap: false,
        });
      } else {
        // Fallback to standalone simulation if an item returned ok=1 with incomplete receipts.
        out.push({
          ok: false,
          gasUsed,
          returnData: "0x",
          receipts: [],
          nearGasCap: true,
        });
      }
    } else {
      if (128 + countOrSize > rsize) {
        throw new Error("truncated BatchProbe revert payload");
      }
      const rawErr = countOrSize === 0
        ? "0x"
        : `0x${ret.subarray(itemStart + 128, itemStart + 128 + countOrSize).toString("hex")}`;
      const failure = startupPrefixFailure(rawErr, rawErr, diagnosticKey, compiled);
      out.push({
        ok: false,
        gasUsed,
        returnData: rawErr,
        receipts: [],
        ...(failure ? { failure } : {}),
        nearGasCap: failure === undefined && gasUsed >= gasCap - 150_000n,
      });
    }
  }
  return out;
}
