import { concat, getBytes, hexlify, toBeHex } from "ethers";
import type { NodeObservation } from "./node-program-quote.js";

export const CREDIT_BATCH_MAGIC = 0xc5ed0001n;
export const CREDIT_BATCH_RUN_SELECTOR = 0xc5ed0000;
export const CREDIT_BATCH_PROBE_SELECTOR = 0xc5ed0001;
export const CREDIT_BATCH_ITEM_GAS_CAP = 4_000_000n;
export const CREDIT_BATCH_MAX_ITEMS = 12;
export const CREDIT_BATCH_TX_GAS = 0x1000000n; // 16.77M

interface AsmBuilder {
  op(...bytes: number[]): AsmBuilder;
  push1(v: number): AsmBuilder;
  push2(v: number): AsmBuilder;
  push3(v: number): AsmBuilder;
  push4(v: number): AsmBuilder;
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
  return hexlify(Uint8Array.from(ops));
}

let cachedExecutorCode: string | undefined;

/**
 * Stateless batch harness installed at `executor` ONLY inside `eth_simulateV1`
 * stateOverrides (`validation: false`). Preserves exact `msg.sender == executor`
 * and `tx.origin == origin` on every call, while wrapping each item in a
 * reverted self-call (`probeOne`) so approvals, deposits, borrows, NFTs, and
 * ERC20 balances roll back 100% between items.
 */
export function buildCreditBatchExecutorCode(): string {
  if (cachedExecutorCode !== undefined) return cachedExecutorCode;
  cachedExecutorCode = assembleEvm((c) => {
    // Dispatch: <4 bytes -> accept ETH receive (STOP); 0xc5ed0001 -> probeOne; 0xc5ed0000 -> runBatch; 0x150b7a02 -> onERC721Received
    c.push1(0x04).op(0x36, 0x10).jumpi("stop");
    c.op(0x5f, 0x35).push1(0xe0).op(0x1c);
    c.op(0x80).push4(CREDIT_BATCH_PROBE_SELECTOR).op(0x14).jumpi("probeOne");
    c.op(0x80).push4(CREDIT_BATCH_RUN_SELECTOR).op(0x14).jumpi("runBatch");
    c.push4(0x150b7a02).op(0x14).jumpi("erc721");
    c.op(0x5f, 0x5f, 0xfd);
    c.label("stop").op(0x00);
    c.label("erc721").push4(0x150b7a02).push1(0xe0).op(0x1b, 0x5f, 0x52).push1(0x20).op(0x5f, 0xf3);

    // ── probeOne(itemBytes): [sel:4][gasCap:32][numObs:32][obs:numObs*96][numCalls:32][calls...] ──
    c.label("probeOne");
    c.op(0x50); // pop selector
    c.op(0x33, 0x30, 0x14).jumpi("probeSelfOk");
    c.op(0x5f, 0x5f, 0xfd);
    c.label("probeSelfOk");
    // mem[0x00] = numObs
    c.push1(0x24).op(0x35, 0x5f, 0x52);
    // mem[0x40] = callsBase = 68 + numObs * 96
    c.op(0x5f, 0x51).push1(0x60).op(0x02).push1(0x44).op(0x01).push1(0x40).op(0x52);
    // mem[0x20] = numCalls = CALLDATALOAD(callsBase)
    c.push1(0x40).op(0x51, 0x35).push1(0x20).op(0x52);
    // mem[0x0180] = retLenPtr = 0x0200a0 + numObs * 64
    c.op(0x5f, 0x51).push1(0x40).op(0x02).push3(0x0200a0).op(0x01).push2(0x0180).op(0x52);
    // mem[0x80] = gasUsedTotal = 0
    c.op(0x5f).push1(0x80).op(0x52);
    // Pass 0: read `before` observations into 0x0200a0
    c.op(0x5f).push1(0xe0).op(0x52);
    c.push3(0x0200a0).push1(0xc0).op(0x52);
    c.jump("runObs");

    // ── runObs: reads numObs observations into mem[0xc0] + i*32, branches on mem[0xe0] ──
    c.label("runObs");
    c.op(0x5f).push1(0xa0).op(0x52);
    c.label("obsLoop");
    c.op(0x5f, 0x51).push1(0xa0).op(0x51, 0x10).jumpi("obsBody");
    c.jump("obsDone");
    c.label("obsBody");
    // entryOff = 68 + i * 96
    c.push1(0xa0).op(0x51).push1(0x60).op(0x02).push1(0x44).op(0x01);
    c.op(0x80, 0x35); // [kind, entryOff]
    c.op(0x80, 0x15).jumpi("obsNative");
    c.push1(0x01).op(0x14).jumpi("obsToken");
    // kind == 2: totalSupply() on addrA
    c.push4(0x18160ddd).push1(0xe0).op(0x1b).push2(0x0200).op(0x52);
    c.push1(0x20).push2(0x0240).push1(0x04).push2(0x0200);
    c.op(0x84).push1(0x20).op(0x01, 0x35); // target = CALLDATALOAD(entryOff + 32)
    c.op(0x5a, 0xfa); // STATICCALL -> [ok, entryOff]
    c.push1(0x20).op(0x3d, 0x14, 0x16).jumpi("obsStoreStatic");
    c.op(0x50, 0x5f, 0x5f, 0xfd);

    c.label("obsNative"); // [kind=0, entryOff]
    c.op(0x50).push1(0x20).op(0x01, 0x35, 0x31); // BALANCE(addrA)
    c.jump("obsStoreVal");

    c.label("obsToken"); // [entryOff]
    c.push4(0x70a08231).push1(0xe0).op(0x1b).push2(0x0200).op(0x52);
    c.op(0x80).push1(0x40).op(0x01, 0x35).push2(0x0204).op(0x52); // addrB
    c.push1(0x20).push2(0x0240).push1(0x24).push2(0x0200);
    c.op(0x84).push1(0x20).op(0x01, 0x35); // addrA = token
    c.op(0x5a, 0xfa); // STATICCALL -> [ok, entryOff]
    c.push1(0x20).op(0x3d, 0x14, 0x16).jumpi("obsStoreStatic");
    c.op(0x50, 0x5f, 0x5f, 0xfd);

    c.label("obsStoreStatic"); // [entryOff]
    c.op(0x50).push2(0x0240).op(0x51);
    c.label("obsStoreVal"); // [val]
    c.push1(0xa0).op(0x51).push1(0x20).op(0x02).push1(0xc0).op(0x51, 0x01, 0x52);
    c.push1(0xa0).op(0x51).push1(0x01).op(0x01).push1(0xa0).op(0x52);
    c.jump("obsLoop");

    c.label("obsDone");
    c.push1(0xe0).op(0x51).jumpi("probeFinishOk");

    // ── Execute calls[0..numCalls-1] sequentially with msg.sender == executor ──
    c.push1(0x40).op(0x51).push1(0x20).op(0x01).push1(0x60).op(0x52); // cursor = callsBase + 32
    c.op(0x5f).push1(0xa0).op(0x52); // c = 0
    c.label("callLoop");
    c.push1(0x20).op(0x51).push1(0xa0).op(0x51, 0x10).jumpi("callBody");
    c.jump("callsAllOk");

    c.label("callBody");
    // target = CALLDATALOAD(cursor), dataLen = CALLDATALOAD(cursor + 32)
    c.push1(0x60).op(0x51, 0x35).push2(0x0120).op(0x52);
    c.push1(0x60).op(0x51).push1(0x20).op(0x01, 0x35).push2(0x0140).op(0x52);
    // Reject oversized calldata > 0x1e000 cleanly
    c.push3(0x01e000).push2(0x0140).op(0x51, 0x11).jumpi("callAbort");
    // CALLDATACOPY(0x1000, cursor + 64, dataLen)
    c.push2(0x0140).op(0x51).push1(0x60).op(0x51).push1(0x40).op(0x01).push2(0x1000).op(0x37);
    // gasBefore = GAS
    c.op(0x5a).push2(0x0100).op(0x52);
    // ok = CALL(GAS, target, 0, 0x1000, dataLen, 0, 0)
    c.op(0x5f, 0x5f).push2(0x0140).op(0x51).push2(0x1000).op(0x5f).push2(0x0120).op(0x51, 0x5a, 0xf1);
    // gasUsedTotal += (gasBefore - GAS)
    c.op(0x5a).push2(0x0100).op(0x51, 0x03).push1(0x80).op(0x51, 0x01).push1(0x80).op(0x52);
    c.jumpi("callNext");

    // Call c reverted: emit [MAGIC, status=0, failedIdx=c, gasUsed, numObs, before[], (empty after[]), retLen, retData] and REVERT
    c.push4(CREDIT_BATCH_PROBE_SELECTOR).push3(0x020000).op(0x52);
    c.op(0x5f).push3(0x020020).op(0x52);
    c.push1(0xa0).op(0x51).push3(0x020040).op(0x52);
    c.push1(0x80).op(0x51).push3(0x020060).op(0x52);
    c.op(0x5f, 0x51).push3(0x020080).op(0x52);
    c.op(0x3d).push2(0x0180).op(0x51, 0x52);
    c.op(0x3d, 0x5f).push2(0x0180).op(0x51).push1(0x20).op(0x01, 0x3e);
    c.push3(0x020000).push2(0x0180).op(0x51).push1(0x20).op(0x01, 0x3d, 0x01, 0x03).push3(0x020000).op(0xfd);

    c.label("callAbort").op(0x5f, 0x5f, 0xfd);

    c.label("callNext");
    c.push1(0x60).op(0x51).push1(0x40).op(0x01).push2(0x0140).op(0x51, 0x01).push1(0x60).op(0x52);
    c.push1(0xa0).op(0x51).push1(0x01).op(0x01).push1(0xa0).op(0x52);
    c.jump("callLoop");

    c.label("callsAllOk");
    // Save mainCall's RETURNDATA BEFORE Pass 1 staticcalls overwrite RETURNDATA
    c.op(0x3d).push2(0x0160).op(0x52);
    c.op(0x3d).push2(0x0180).op(0x51, 0x52);
    c.op(0x3d, 0x5f).push2(0x0180).op(0x51).push1(0x20).op(0x01, 0x3e);
    // Pass 1: read `after` observations into 0x0200a0 + numObs*32
    c.push1(0x01).push1(0xe0).op(0x52);
    c.op(0x5f, 0x51).push1(0x20).op(0x02).push3(0x0200a0).op(0x01).push1(0xc0).op(0x52);
    c.jump("runObs");

    c.label("probeFinishOk");
    c.push4(CREDIT_BATCH_PROBE_SELECTOR).push3(0x020000).op(0x52);
    c.push1(0x01).push3(0x020020).op(0x52);
    c.op(0x5f).push3(0x020040).op(0x52);
    c.push1(0x80).op(0x51).push3(0x020060).op(0x52);
    c.op(0x5f, 0x51).push3(0x020080).op(0x52);
    c.push3(0x020000).push2(0x0180).op(0x51).push1(0x20).op(0x01).push2(0x0160).op(0x51, 0x01, 0x03).push3(0x020000).op(0xfd);

    // ── runBatch: stream of [itemLen:32][itemBytes:itemLen] ──
    c.label("runBatch");
    c.op(0x50); // pop selector
    c.push1(0x04).op(0x5f, 0x52); // mem[0x00] = cursor = 4
    c.op(0x5f).push1(0x20).op(0x52); // mem[0x20] = count = 0
    c.push3(0x040020).push1(0x40).op(0x52); // mem[0x40] = outPtr = 0x040020

    c.label("batchLoop");
    c.op(0x36).op(0x5f, 0x51).op(0x10).jumpi("batchBody");
    c.jump("batchFinish");

    c.label("batchBody");
    // Require cursor + 64 <= CALLDATASIZE
    c.op(0x36).op(0x5f, 0x51).push1(0x40).op(0x01, 0x11).jumpi("batchFinish");
    c.op(0x5f, 0x51, 0x35).push1(0x60).op(0x52); // itemLen
    c.op(0x5f, 0x51).push1(0x20).op(0x01, 0x35).push1(0x80).op(0x52); // itemGasCap
    // Bounds: itemLen <= 0x02e000 and cursor + 32 + itemLen <= CALLDATASIZE
    c.push3(0x02e000).push1(0x60).op(0x51, 0x11).jumpi("batchFinish");
    c.op(0x36).op(0x5f, 0x51).push1(0x20).op(0x01).push1(0x60).op(0x51, 0x01, 0x11).jumpi("batchFinish");
    // Remaining outer gas floor: 1,600,000 (0x186a00)
    c.push3(0x186a00).op(0x5a, 0x10).jumpi("batchFinish");

    // Copy [0xc5ed0001:4][itemBytes:itemLen] into 0x010000
    c.push4(CREDIT_BATCH_PROBE_SELECTOR).push1(0xe0).op(0x1b).push3(0x010000).op(0x52);
    c.push1(0x60).op(0x51).op(0x5f, 0x51).push1(0x20).op(0x01).push3(0x010004).op(0x37);

    // childGas = min(itemGasCap, GAS - 100,000) -> mem[0xa0]
    c.push3(0x0186a0).op(0x5a, 0x03); // [availGas]
    c.op(0x80).push1(0x80).op(0x51, 0x10).jumpi("useCap");
    c.push1(0xa0).op(0x52).jump("doChildCall");
    c.label("useCap").op(0x50).push1(0x80).op(0x51).push1(0xa0).op(0x52);

    c.label("doChildCall");
    c.op(0x5f, 0x5f).push1(0x60).op(0x51).push1(0x04).op(0x01).push3(0x010000).op(0x5f, 0x30).push1(0xa0).op(0x51, 0xf1);
    c.jumpi("itemInvalid");
    c.push1(0xa0).op(0x3d, 0x10).jumpi("itemInvalid");
    c.push1(0x20).op(0x5f).push1(0xa0).op(0x3e);
    c.push1(0xa0).op(0x51).push4(CREDIT_BATCH_PROBE_SELECTOR).op(0x14, 0x15).jumpi("itemInvalid");

    // Valid revert packet: append [len:32][bytes:len] at outPtr
    c.op(0x3d).push1(0x40).op(0x51, 0x52);
    c.op(0x3d, 0x5f).push1(0x40).op(0x51).push1(0x20).op(0x01, 0x3e);
    c.push1(0x40).op(0x51).push1(0x20).op(0x01, 0x3d, 0x01).push1(0x40).op(0x52);
    c.jump("itemAdvance");

    c.label("itemInvalid");
    // Sentinel len = 0: only this item falls back to standalone simulation
    c.op(0x5f).push1(0x40).op(0x51, 0x52);
    c.push1(0x40).op(0x51).push1(0x20).op(0x01).push1(0x40).op(0x52);

    c.label("itemAdvance");
    c.push1(0x20).op(0x51).push1(0x01).op(0x01).push1(0x20).op(0x52);
    c.op(0x5f, 0x51).push1(0x20).op(0x01).push1(0x60).op(0x51, 0x01, 0x5f, 0x52);
    c.jump("batchLoop");

    c.label("batchFinish");
    c.push1(0x20).op(0x51).push3(0x040000).op(0x52);
    c.push3(0x040000).push1(0x40).op(0x51, 0x03).push3(0x040000).op(0xf3);
  });
  return cachedExecutorCode;
}

export interface CreditBatchItemInput {
  readonly calls: readonly { readonly to: string; readonly data: string }[];
  readonly observations: readonly NodeObservation[];
  readonly gasCap?: bigint;
}

export type CreditBatchDecodedItem =
  | { readonly kind: "fallback" }
  | {
      readonly kind: "ok";
      readonly gasUsed: bigint;
      readonly before: bigint[];
      readonly after: bigint[];
      readonly output: string;
    }
  | {
      readonly kind: "revert";
      readonly failedIndex: number;
      readonly gasUsed: bigint;
      readonly before: bigint[];
      readonly output: string;
    };

function addrWord(address: string): Uint8Array {
  return getBytes(toBeHex(BigInt(address), 32));
}

function u256Word(value: bigint | number): Uint8Array {
  return getBytes(toBeHex(BigInt(value), 32));
}

export function encodeCreditBatchItem(item: CreditBatchItemInput): Uint8Array {
  const parts: Uint8Array[] = [
    u256Word(item.gasCap ?? CREDIT_BATCH_ITEM_GAS_CAP),
    u256Word(item.observations.length),
  ];
  for (const obs of item.observations) {
    if (obs.kind === "native") {
      parts.push(u256Word(0), addrWord(obs.account), u256Word(0));
    } else if (obs.kind === "token") {
      parts.push(u256Word(1), addrWord(obs.token), addrWord(obs.account));
    } else {
      parts.push(u256Word(2), addrWord(obs.token), u256Word(0));
    }
  }
  parts.push(u256Word(item.calls.length));
  for (const call of item.calls) {
    const data = getBytes(call.data);
    parts.push(addrWord(call.to), u256Word(data.length), data);
  }
  return getBytes(concat(parts));
}

export function encodeCreditBatchCalldata(items: readonly CreditBatchItemInput[]): string {
  const parts: Uint8Array[] = [getBytes(toBeHex(CREDIT_BATCH_RUN_SELECTOR, 4))];
  for (const item of items) {
    const encoded = encodeCreditBatchItem(item);
    parts.push(u256Word(encoded.length), encoded);
  }
  return hexlify(concat(parts));
}

function readWord(bytes: Uint8Array, offset: number): bigint {
  let v = 0n;
  for (let i = 0; i < 32; i++) v = (v << 8n) | BigInt(bytes[offset + i]!);
  return v;
}

export function decodeCreditBatchReturnData(
  returnData: string,
  expectedItems: readonly CreditBatchItemInput[],
): CreditBatchDecodedItem[] {
  const bytes = getBytes(returnData);
  if (bytes.length < 32) throw new Error("credit batch returnData too short");
  const count = Number(readWord(bytes, 0));
  if (!Number.isSafeInteger(count) || count < 0 || count > expectedItems.length) {
    throw new Error(`credit batch decoded invalid count ${count}`);
  }
  const results: CreditBatchDecodedItem[] = [];
  let cursor = 32;
  for (let i = 0; i < count; i++) {
    if (cursor + 32 > bytes.length) throw new Error("credit batch truncated packet length");
    const pktLen = Number(readWord(bytes, cursor));
    cursor += 32;
    if (pktLen === 0) {
      results.push({ kind: "fallback" });
      continue;
    }
    if (pktLen < 160 || cursor + pktLen > bytes.length) {
      throw new Error("credit batch truncated packet body");
    }
    const pkt = bytes.subarray(cursor, cursor + pktLen);
    cursor += pktLen;
    const magic = readWord(pkt, 0);
    if (magic !== CREDIT_BATCH_MAGIC) throw new Error("credit batch packet magic mismatch");
    const status = readWord(pkt, 32);
    const failedIndex = Number(readWord(pkt, 64));
    const gasUsed = readWord(pkt, 96);
    const numObs = Number(readWord(pkt, 128));
    if (numObs !== expectedItems[i]!.observations.length) {
      throw new Error("credit batch observation count mismatch");
    }
    const retLenOff = 160 + numObs * 64;
    if (retLenOff + 32 > pkt.length) throw new Error("credit batch packet header overflow");
    const before: bigint[] = [];
    const after: bigint[] = [];
    for (let j = 0; j < numObs; j++) {
      before.push(readWord(pkt, 160 + j * 32));
      after.push(readWord(pkt, 160 + numObs * 32 + j * 32));
    }
    const retLen = Number(readWord(pkt, retLenOff));
    if (retLenOff + 32 + retLen !== pkt.length) throw new Error("credit batch returnData length mismatch");
    const output = hexlify(pkt.subarray(retLenOff + 32, retLenOff + 32 + retLen));
    if (status === 1n) {
      results.push({ kind: "ok", gasUsed, before, after, output });
    } else if (status === 0n) {
      results.push({ kind: "revert", failedIndex, gasUsed, before, output });
    } else {
      throw new Error(`credit batch invalid item status ${status}`);
    }
  }
  while (results.length < expectedItems.length) {
    results.push({ kind: "fallback" });
  }
  return results;
}

/**
 * Partition items into conflict-free `stateOverrides` batches of at most `maxItems`.
 * Two items share a batch only when every overlapping (address, slot) or balance/code
 * override has the exact same value, and all items share the same (from, origin).
 */
export function partitionCreditBatchItems<T extends {
  readonly from: string;
  readonly origin: string;
  readonly overrides: Record<string, any>;
}>(items: readonly T[], maxItems = CREDIT_BATCH_MAX_ITEMS): Array<{
  readonly items: T[];
  readonly mergedOverrides: Record<string, any>;
}> {
  const batches: Array<{ items: T[]; mergedOverrides: Record<string, any> }> = [];
  const tryMerge = (
    base: Record<string, any>,
    extra: Record<string, any>,
  ): Record<string, any> | null => {
    const merged: Record<string, any> = {};
    for (const [addr, row] of Object.entries(base)) {
      merged[addr] = row?.stateDiff ? { ...row, stateDiff: { ...row.stateDiff } } : { ...row };
    }
    for (const [rawAddr, row] of Object.entries(extra)) {
      const addr = rawAddr.toLowerCase();
      if (!row || typeof row !== "object") continue;
      if (row.state !== undefined) return null; // full storage wipe cannot safely merge
      const cur = merged[addr];
      if (!cur) {
        merged[addr] = row.stateDiff ? { ...row, stateDiff: { ...row.stateDiff } } : { ...row };
        continue;
      }
      if (row.balance !== undefined) {
        if (cur.balance !== undefined && String(cur.balance).toLowerCase() !== String(row.balance).toLowerCase()) {
          return null;
        }
        cur.balance = row.balance;
      }
      if (row.code !== undefined) {
        if (cur.code !== undefined && String(cur.code).toLowerCase() !== String(row.code).toLowerCase()) {
          return null;
        }
        cur.code = row.code;
      }
      if (row.stateDiff) {
        cur.stateDiff ??= {};
        for (const [rawSlot, val] of Object.entries(row.stateDiff)) {
          const slot = rawSlot.toLowerCase();
          const prev = cur.stateDiff[slot];
          if (prev !== undefined && String(prev).toLowerCase() !== String(val).toLowerCase()) {
            return null;
          }
          cur.stateDiff[slot] = val;
        }
      }
    }
    return merged;
  };

  for (const item of items) {
    let placed = false;
    for (const batch of batches) {
      if (batch.items.length >= maxItems) continue;
      const head = batch.items[0]!;
      if (head.from !== item.from || head.origin !== item.origin) continue;
      const merged = tryMerge(batch.mergedOverrides, item.overrides);
      if (merged !== null) {
        batch.items.push(item);
        batch.mergedOverrides = merged;
        placed = true;
        break;
      }
    }
    if (!placed) {
      const init = tryMerge({}, item.overrides);
      if (init === null) {
        batches.push({ items: [item], mergedOverrides: { ...item.overrides } });
      } else {
        batches.push({ items: [item], mergedOverrides: init });
      }
    }
  }
  return batches;
}
