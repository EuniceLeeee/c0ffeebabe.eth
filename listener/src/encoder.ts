/**
 * TypeScript port of src/BotVMEncoder.sol.
 * 9 opcodes + byte helpers. Route-agnostic.
 *
 * Verification: for identical inputs, output must be byte-for-byte
 * identical to the Solidity BotVMEncoder.
 */

// ─── Byte Helpers ──────────────────────────────────────────────

export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

/** Convert hex string (with or without 0x) to Uint8Array */
export function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (h.length % 2 !== 0) throw new Error(`odd hex length: ${h.length}`);
  const bytes = new Uint8Array(h.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(h.substring(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Convert Uint8Array to 0x-prefixed hex string */
export function bytesToHex(bytes: Uint8Array): string {
  return "0x" + Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
}

/** Encode uint16 (2 bytes, big-endian) */
export function uint16ToBytes(n: number): Uint8Array {
  if (n < 0 || n > 0xffff) throw new Error(`uint16 overflow: ${n}`);
  return new Uint8Array([(n >> 8) & 0xff, n & 0xff]);
}

/** Encode uint24 (3 bytes, big-endian) */
export function uint24ToBytes(n: number): Uint8Array {
  if (n < 0 || n > 0xffffff) throw new Error(`uint24 overflow: ${n}`);
  return new Uint8Array([(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
}

/** Encode uint96 (12 bytes, big-endian) */
export function uint96ToBytes(n: bigint): Uint8Array {
  if (n < 0n || n > (1n << 96n) - 1n) throw new Error(`uint96 overflow`);
  const bytes = new Uint8Array(12);
  let val = n;
  for (let i = 11; i >= 0; i--) {
    bytes[i] = Number(val & 0xffn);
    val >>= 8n;
  }
  return bytes;
}

/** Encode uint256 (32 bytes, big-endian) */
export function uint256ToBytes(n: bigint): Uint8Array {
  if (n < 0n) throw new Error(`uint256 negative: ${n}`);
  const bytes = new Uint8Array(32);
  let val = n;
  for (let i = 31; i >= 0; i--) {
    bytes[i] = Number(val & 0xffn);
    val >>= 8n;
  }
  return bytes;
}

/** Encode address (20 bytes) from hex string */
export function addressToBytes(addr: string): Uint8Array {
  const bytes = hexToBytes(addr);
  if (bytes.length !== 20) throw new Error(`address must be 20 bytes, got ${bytes.length}`);
  return bytes;
}

// ─── Opcode Encoders ───────────────────────────────────────────

/** Opcode 0x0b: execute a sub-script, wrapping only its received ETH delta.
 * [0x0b][script_len:3][script:N]. No quoted amount or existing balance is swept.
 */
export function encodeWrapNativeDelta(script: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([0x0b]), uint24ToBytes(script.length), script);
}

/** Opcode 0x00: CALL (no value) — [0x00][addr:20][payload_len:3][payload:N] */
export function encodeCall(target: string, payload: Uint8Array): Uint8Array {
  return concatBytes(
    new Uint8Array([0x00]),
    addressToBytes(target),
    uint24ToBytes(payload.length),
    payload,
  );
}

/** Opcode 0x01: CALL with value — [0x01][addr:20][value:12][payload_len:3][payload:N] */
export function encodeCallValue(
  target: string,
  value: bigint,
  payload: Uint8Array,
): Uint8Array {
  return concatBytes(
    new Uint8Array([0x01]),
    addressToBytes(target),
    uint96ToBytes(value),
    uint24ToBytes(payload.length),
    payload,
  );
}

/** Opcode 0x02: SET_FIELD2 — [0x02][field2:3] */
export function encodeSetField2(offset: number): Uint8Array {
  return concatBytes(new Uint8Array([0x02]), uint24ToBytes(offset));
}

/** Opcode 0x03: RETURN — [0x03][data_len:3][data:N] */
export function encodeReturn(data: Uint8Array): Uint8Array {
  return concatBytes(
    new Uint8Array([0x03]),
    uint24ToBytes(data.length),
    data,
  );
}

/** Opcode 0x04: WETH_UNWRAP */
export function encodeWethUnwrap(): Uint8Array {
  return new Uint8Array([0x04]);
}

/** Opcode 0x05: CLEAR_STATE */
export function encodeClearState(): Uint8Array {
  return new Uint8Array([0x05]);
}

/** Opcode 0x06: SET_FIELD3 — [0x06][field3:3] */
export function encodeSetField3(offset: number): Uint8Array {
  return concatBytes(new Uint8Array([0x06]), uint24ToBytes(offset));
}

/** Opcode 0x07: CLEAR_FIELD1 */
export function encodeClearField1(): Uint8Array {
  return new Uint8Array([0x07]);
}

/** Opcode 0x08: ASSERT_BALANCE_GTE — [0x08][token:20][threshold:32] */
export function encodeAssertBalanceGte(
  token: string,
  threshold: bigint,
): Uint8Array {
  return concatBytes(
    new Uint8Array([0x08]),
    addressToBytes(token),
    uint256ToBytes(threshold),
  );
}

/**
 * BotVM v3 Opcode 0x11: CALL_CB — fused callback-bearing CALL with auto-clear.
 * Wire format: [0x11][field2:2][addr:20][payload_len:2][payload:N]
 */
export function encodeCallCb(
  field2: number,
  target: string,
  payload: Uint8Array,
): Uint8Array {
  if (field2 < 1 || field2 > 0xffff) throw new Error(`CALL_CB field2 out of uint16 range: ${field2}`);
  if (payload.length > 0xffff) throw new Error(`CALL_CB payload length out of uint16 range: ${payload.length}`);
  return concatBytes(
    new Uint8Array([0x11]),
    uint16ToBytes(field2),
    addressToBytes(target),
    uint16ToBytes(payload.length),
    payload,
  );
}

/** Encode uint128 (16 bytes, big-endian) */
export function uint128ToBytes(n: bigint): Uint8Array {
  if (n < 0n || n > (1n << 128n) - 1n) throw new Error(`uint128 overflow`);
  const bytes = new Uint8Array(16);
  let val = n;
  for (let i = 15; i >= 0; i--) {
    bytes[i] = Number(val & 0xffn);
    val >>= 8n;
  }
  return bytes;
}

export const V4_DYN_HAS_CB = 0x01;
export const V4_DYN_USE_VALUE = 0x02;
export const V4_DYN_PATCH_1 = 0x04;
export const V4_DYN_PATCH_2 = 0x08;
export const V4_DYN_CAP_RET_UINT = 0x10;
export const V4_DYN_CAP_RET_NEG_INT = 0x20;
export const V4_DYN_LOAD_CB_DEBT = 0x40;
export const V4_DYN_CAP_DEBT_BY_AMT = 0x80;

/**
 * BotVM v4 Opcode 0x13: DYN_CALL — zero-frame dynamic call with in-place patching,
 * optional authenticated callback, optional msg.value, and returndata capture.
 * Wire format: [0x13][flags:1][field2:2][target:20][patch1:2][patch2:2][retOff:2][len:2][payload:N]
 */
export function encodeDynCallV4(input: {
  readonly flags: number;
  readonly target: string;
  readonly payload: Uint8Array;
  readonly field2?: number;
  readonly patch1?: number;
  readonly patch2?: number;
  readonly retOff?: number;
}): Uint8Array {
  const { flags, target, payload, field2 = 0, patch1 = 0, patch2 = 0, retOff = 0 } = input;
  if (flags < 0 || flags > 0xff) throw new Error(`DYN_CALL flags out of range: ${flags}`);
  if ((flags & V4_DYN_HAS_CB) !== 0 && (field2 < 1 || field2 > 0xffff)) {
    throw new Error(`DYN_CALL field2 out of uint16 range: ${field2}`);
  }
  if (payload.length > 0xffff) throw new Error(`DYN_CALL payload length out of uint16 range: ${payload.length}`);
  return concatBytes(
    new Uint8Array([0x13, flags & 0xff]),
    uint16ToBytes(field2),
    addressToBytes(target),
    uint16ToBytes(patch1),
    uint16ToBytes(patch2),
    uint16ToBytes(retOff),
    uint16ToBytes(payload.length),
    payload,
  );
}

/** BotVM v4 Opcode 0x14 mode 0: snapshot baseline balance of `token` (ZeroAddress = native ETH). */
export function encodeDynSnapBalV4(token: string): Uint8Array {
  return concatBytes(new Uint8Array([0x14, 0x00]), addressToBytes(token));
}

/** BotVM v4 Opcode 0x14 mode 1: measure `bal(token) - baseline` into DYN_AMT_SLOT. */
export function encodeDynDeltaBalV4(token: string): Uint8Array {
  return concatBytes(new Uint8Array([0x14, 0x01]), addressToBytes(token));
}

/** BotVM v4 Opcode 0x14 mode 2: inside callback, capture `-int256(calldataload(cdOff))` into DYN_AMT_SLOT. */
export function encodeDynCbNegIntV4(cdOff: number): Uint8Array {
  return concatBytes(new Uint8Array([0x14, 0x02]), uint16ToBytes(cdOff));
}

/** BotVM v4 Opcode 0x14 mode 3: inside callback, capture `uint256(calldataload(cdOff))` into DYN_AMT_SLOT. */
export function encodeDynCbUintV4(cdOff: number): Uint8Array {
  return concatBytes(new Uint8Array([0x14, 0x03]), uint16ToBytes(cdOff));
}

/** BotVM v4 Opcode 0x14 mode 4: seed constant uint128 amount into DYN_AMT_SLOT. */
export function encodeDynConstV4(amount: bigint): Uint8Array {
  if (amount <= 0n) throw new Error(`DYN_CAPTURE constant must be positive`);
  return concatBytes(new Uint8Array([0x14, 0x04]), uint128ToBytes(amount));
}

/**
 * BotVM v4 Opcode 0x15: PROFIT_DELTA_GUARD — zero-frame closing delta profit guard for any ERC20/ETH.
 * Wire format: [0x15][token:20][minProfit:12][innerScript:remaining]
 */
export function encodeProfitDeltaGuardV4(
  token: string,
  minProfit: bigint,
  innerScript: Uint8Array,
): Uint8Array {
  if (minProfit <= 0n) throw new Error(`PROFIT_DELTA_GUARD minProfit must be positive`);
  if (innerScript.length === 0) throw new Error(`PROFIT_DELTA_GUARD innerScript empty`);
  return concatBytes(
    new Uint8Array([0x15]),
    addressToBytes(token),
    uint96ToBytes(minProfit),
    innerScript,
  );
}

/**
 * V4 0x16 TRY_SUBSCRIPT. Each gas-capped child is a complete, independently
 * repayable script (no execute selector). The enclosing guard is mandatory.
 * One failed group rolls back locally. The aggregate must still earn minProfit.
 */
export function encodeTrySubscriptsV4(
  token: string,
  minProfit: bigint,
  groups: readonly { readonly gasLimit: number; readonly script: Uint8Array }[],
): Uint8Array {
  if (groups.length === 0) throw new Error("TRY_SUBSCRIPT needs at least one group");
  const parts: Uint8Array[] = [Uint8Array.of(0x16)];
  for (const { gasLimit, script } of groups) {
    if (!Number.isInteger(gasLimit) || gasLimit <= 0 || script.length === 0) {
      throw new Error("TRY_SUBSCRIPT needs positive gas and a nonempty script");
    }
    parts.push(uint24ToBytes(gasLimit), uint24ToBytes(script.length), script);
  }
  return encodeProfitDeltaGuardV4(token, minProfit, concatBytes(...parts));
}
