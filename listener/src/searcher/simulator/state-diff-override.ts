import { fastKeccak256Utf8 } from "../fast-keccak.js";
import { ADDR } from "../../shared/constants/addresses.js";

/**
 * Strictly sanitized external storage-slot overrides (`address -> { bytes32Slot -> bytes32Value }`).
 *
 * Type-level guarantee: NEVER carries `state` (full storage wipe), `balance`, `nonce`, or `code`.
 * All addresses are canonical lowercase 40-hex; all slot keys/values are canonical lowercase 64-hex `bytes32`.
 */
export type SanitizedStateDiffOverrides = Readonly<Record<string, Readonly<Record<string, string>>>>;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_WORD_RE = /^0x[0-9a-fA-F]{1,64}$/;
const WETH_LOWER = ADDR.WETH.toLowerCase();

// Deeply frozen `SanitizedStateDiffOverrides` instances constructed by `sanitizeExternalStateOverrides`
// or `validateSanitizedStateDiffOverrides` are strictly immutable (both outer map and every inner slot map
// are `Object.freeze`d). Memoize their digest & pre-flattened `[slot, val]` pairs in WeakMaps so hot 100ms
// State-Stream R2 + R3a frames avoid re-validating, re-cloning, and re-hashing 170+ slots 3x per frame.
const trustedFrozenStateDiffs = new WeakSet<SanitizedStateDiffOverrides>();
const cachedTrustedDigest = new WeakMap<SanitizedStateDiffOverrides, string>();
const cachedTrustedPairs = new WeakMap<
  SanitizedStateDiffOverrides,
  ReadonlyArray<{ readonly address: string; readonly stateDiff: ReadonlyArray<readonly [string, string]> }>
>();

/** Normalizes 1..64 hex-digit quantities (including stripped leading zeros) into canonical 64-hex `bytes32`. */
export function normalizeStateDiffWord(raw: unknown): string | null {
  if (typeof raw !== "string" || !HEX_WORD_RE.test(raw)) return null;
  return `0x${raw.slice(2).toLowerCase().padStart(64, "0")}`;
}

/** Rejects zero address and EVM precompile range `0x0000...0000` through `0x0000...00ff`. */
export function isPrecompileOrZeroAddress(addrLower: string): boolean {
  if (!ADDRESS_RE.test(addrLower)) return true;
  return BigInt(addrLower) <= 0xffn;
}

export function isNonEmptyStateDiffOverrides(
  value: SanitizedStateDiffOverrides | undefined,
): value is SanitizedStateDiffOverrides {
  return value !== undefined && Object.keys(value).length > 0;
}

export interface SanitizeStateOverridesResult {
  readonly stateDiff: SanitizedStateDiffOverrides;
  readonly addressCount: number;
  readonly slotCount: number;
  readonly droppedAccounts: number;
  readonly droppedNonStateDiffFields: number;
  readonly droppedSlots: number;
}

function buildProtectedAddressSet(protectedAddresses?: Iterable<string>): Set<string> {
  const out = new Set<string>([WETH_LOWER]);
  if (protectedAddresses) {
    for (const addr of protectedAddresses) {
      if (typeof addr === "string" && ADDRESS_RE.test(addr)) {
        out.add(addr.toLowerCase());
      }
    }
  }
  return out;
}

/**
 * Sanitizes untrusted external `stateOverride` / `stateOverrides` objects (e.g. from builder WS feeds).
 *
 * Hard safety rules:
 *   1. Accepts ONLY `account.stateDiff` entries — strips/ignores `balance`, `nonce`, `code`, `state`, etc.
 *   2. Rejects zero address, precompile range `0x00..0xff`, canonical WETH, and caller `protectedAddresses`.
 *   3. Normalizes 1..64 hex slot keys/values (left-padding stripped leading zeros to 64 hex chars).
 *   4. Drops accounts with 0 surviving slots and freezes canonical address/slot key ordering.
 */
export function sanitizeExternalStateOverrides(
  raw: unknown,
  protectedAddresses?: Iterable<string>,
): SanitizeStateOverridesResult {
  const empty: SanitizedStateDiffOverrides = Object.freeze({});
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      stateDiff: empty,
      addressCount: 0,
      slotCount: 0,
      droppedAccounts: 0,
      droppedNonStateDiffFields: 0,
      droppedSlots: 0,
    };
  }

  const protectedSet = buildProtectedAddressSet(protectedAddresses);
  const collected = new Map<string, Map<string, string>>();
  let droppedAccounts = 0;
  let droppedNonStateDiffFields = 0;
  let droppedSlots = 0;

  for (const [rawAddr, acc] of Object.entries(raw as Record<string, unknown>)) {
    if (!ADDRESS_RE.test(rawAddr)) {
      droppedAccounts++;
      continue;
    }
    const addr = rawAddr.toLowerCase();
    if (isPrecompileOrZeroAddress(addr) || protectedSet.has(addr)) {
      droppedAccounts++;
      continue;
    }
    if (!acc || typeof acc !== "object" || Array.isArray(acc)) {
      droppedAccounts++;
      continue;
    }
    const accRec = acc as Record<string, unknown>;
    for (const field of Object.keys(accRec)) {
      if (field !== "stateDiff") {
        droppedNonStateDiffFields++;
      }
    }
    const rawDiff = accRec.stateDiff;
    if (!rawDiff || typeof rawDiff !== "object" || Array.isArray(rawDiff)) {
      droppedAccounts++;
      continue;
    }

    let slotMap = collected.get(addr);
    let keptForAccount = 0;
    for (const [rawSlot, rawValue] of Object.entries(rawDiff as Record<string, unknown>)) {
      const slot = normalizeStateDiffWord(rawSlot);
      const value = normalizeStateDiffWord(rawValue);
      if (!slot || !value) {
        droppedSlots++;
        continue;
      }
      if (!slotMap) {
        slotMap = new Map<string, string>();
        collected.set(addr, slotMap);
      }
      slotMap.set(slot, value);
      keptForAccount++;
    }
    if (keptForAccount === 0) {
      droppedAccounts++;
    }
  }

  const sortedAddrs = [...collected.keys()].sort();
  const out: Record<string, Readonly<Record<string, string>>> = {};
  let slotCount = 0;
  for (const addr of sortedAddrs) {
    const slotMap = collected.get(addr)!;
    if (slotMap.size === 0) continue;
    const sortedSlots = [...slotMap.keys()].sort();
    const frozenSlots: Record<string, string> = {};
    for (const s of sortedSlots) {
      frozenSlots[s] = slotMap.get(s)!;
      slotCount++;
    }
    out[addr] = Object.freeze(frozenSlots);
  }

  const frozenOut = Object.freeze(out);
  trustedFrozenStateDiffs.add(frozenOut);
  return {
    stateDiff: frozenOut,
    addressCount: Object.keys(out).length,
    slotCount,
    droppedAccounts,
    droppedNonStateDiffFields,
    droppedSlots,
  };
}

/**
 * Strict validator used by `EthSimulateV1ExecutionInput` preparation & replay authentication.
 * Throws on any malformed address/slot, non-canonical casing/padding, protected collision, or empty account.
 */
export function validateSanitizedStateDiffOverrides(
  raw: unknown,
  protectedAddresses?: Iterable<string>,
): SanitizedStateDiffOverrides | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid final simulation stateDiff overrides");
  }
  const protectedSet = buildProtectedAddressSet(protectedAddresses);
  if (trustedFrozenStateDiffs.has(raw as SanitizedStateDiffOverrides)) {
    const trusted = raw as SanitizedStateDiffOverrides;
    const keys = Object.keys(trusted);
    if (keys.length === 0) return undefined;
    for (let i = 0; i < keys.length; i++) {
      if (protectedSet.has(keys[i]!)) {
        throw new Error("invalid final simulation protected stateDiff collision");
      }
    }
    return trusted;
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) return undefined;

  const sortedAddrs = entries.map(([a]) => a.toLowerCase()).sort();
  const out: Record<string, Readonly<Record<string, string>>> = {};
  for (const [rawAddr, rawSlots] of entries) {
    if (!ADDRESS_RE.test(rawAddr)) {
      throw new Error("invalid final simulation stateDiff address");
    }
    const addr = rawAddr.toLowerCase();
    if (isPrecompileOrZeroAddress(addr) || protectedSet.has(addr)) {
      throw new Error("invalid final simulation protected stateDiff collision");
    }
    if (!rawSlots || typeof rawSlots !== "object" || Array.isArray(rawSlots)) {
      throw new Error("invalid final simulation stateDiff slot map");
    }
    const slotEntries = Object.entries(rawSlots as Record<string, unknown>);
    if (slotEntries.length === 0) {
      throw new Error("invalid final simulation empty stateDiff slot map");
    }
    const normalizedSlots = new Map<string, string>();
    for (const [rawSlot, rawVal] of slotEntries) {
      const slot = normalizeStateDiffWord(rawSlot);
      const val = normalizeStateDiffWord(rawVal);
      if (!slot || !val) {
        throw new Error("invalid final simulation stateDiff word");
      }
      if (normalizedSlots.has(slot)) {
        throw new Error("invalid final simulation duplicate stateDiff slot");
      }
      normalizedSlots.set(slot, val);
    }
    const frozenSlots: Record<string, string> = {};
    for (const s of [...normalizedSlots.keys()].sort()) {
      frozenSlots[s] = normalizedSlots.get(s)!;
    }
    if (addr in out) {
      throw new Error("invalid final simulation duplicate stateDiff address");
    }
    out[addr] = Object.freeze(frozenSlots);
  }

  const canonicalOut: Record<string, Readonly<Record<string, string>>> = {};
  for (const addr of sortedAddrs) {
    canonicalOut[addr] = out[addr]!;
  }
  const frozenCanonical = Object.freeze(canonicalOut);
  trustedFrozenStateDiffs.add(frozenCanonical);
  return frozenCanonical;
}

/** Pre-flattened immutable `{ address, stateDiff: [slot, val][] }` list for hot in-process REVM calls. */
export function toLocalStateDiffAccountOverrides(
  stateDiff: SanitizedStateDiffOverrides | undefined,
): ReadonlyArray<{ readonly address: string; readonly stateDiff: ReadonlyArray<readonly [string, string]> }> {
  if (!stateDiff) return [];
  if (trustedFrozenStateDiffs.has(stateDiff)) {
    const hit = cachedTrustedPairs.get(stateDiff);
    if (hit !== undefined) return hit;
  }
  const built: Array<{ readonly address: string; readonly stateDiff: ReadonlyArray<readonly [string, string]> }> = [];
  for (const [addr, slotMap] of Object.entries(stateDiff)) {
    const pairs = Object.entries(slotMap) as Array<[string, string]>;
    if (pairs.length > 0) {
      built.push(Object.freeze({ address: addr, stateDiff: Object.freeze(pairs) }));
    }
  }
  const frozenBuilt = Object.freeze(built);
  if (trustedFrozenStateDiffs.has(stateDiff)) {
    cachedTrustedPairs.set(stateDiff, frozenBuilt);
  }
  return frozenBuilt;
}

/** Deterministic digest for batch coalescing keys (`groupKey`, `cachedStartupTemplate.key`). */
export function computeStateDiffDigest(stateDiff: SanitizedStateDiffOverrides | undefined): string {
  if (!isNonEmptyStateDiffOverrides(stateDiff)) return "none";
  if (trustedFrozenStateDiffs.has(stateDiff)) {
    const cached = cachedTrustedDigest.get(stateDiff);
    if (cached !== undefined) return cached;
  }
  const addrs = Object.keys(stateDiff).sort();
  const canonical: Record<string, Record<string, string>> = {};
  for (const addr of addrs) {
    const rawSlots = stateDiff[addr];
    if (!rawSlots) continue;
    const slotKeys = Object.keys(rawSlots).sort();
    if (slotKeys.length === 0) continue;
    const sortedSlots: Record<string, string> = {};
    for (const s of slotKeys) {
      sortedSlots[s] = rawSlots[s]!;
    }
    canonical[addr.toLowerCase()] = sortedSlots;
  }
  const digest = Object.keys(canonical).length === 0 ? "none" : fastKeccak256Utf8(JSON.stringify(canonical));
  if (trustedFrozenStateDiffs.has(stateDiff)) {
    cachedTrustedDigest.set(stateDiff, digest);
  }
  return digest;
}

/**
 * Merges external `stateDiff`-only overrides UNDER internal simulator overrides.
 *
 * Guarantees:
 *   1. External overrides emit ONLY `{ stateDiff }` (never `state` / `balance` / `nonce` / `code`).
 *   2. Any address present in `internalOverrides`, `protectedAddresses`, `WETH`, or `0x00..0xff` is skipped
 *      from external stateDiff so BotVM, owner, observers, recorders, and diagnostic slots always win.
 */
export function mergeExternalStateDiffWithInternal(
  externalStateDiff: SanitizedStateDiffOverrides | undefined,
  internalOverrides: Readonly<Record<string, unknown>>,
  protectedAddresses?: Iterable<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (isNonEmptyStateDiffOverrides(externalStateDiff)) {
    const protectedSet = buildProtectedAddressSet(protectedAddresses);
    for (const k of Object.keys(internalOverrides)) {
      if (ADDRESS_RE.test(k)) protectedSet.add(k.toLowerCase());
    }
    if (trustedFrozenStateDiffs.has(externalStateDiff)) {
      // Trusted frozen stateDiffs are already canonicalized, sorted, non-precompile, and deeply frozen.
      // Reuse their frozen inner slot maps directly (zero slot cloning, zero regex re-checks).
      for (const addr of Object.keys(externalStateDiff)) {
        if (protectedSet.has(addr)) continue;
        const rawSlots = externalStateDiff[addr];
        if (!rawSlots) continue;
        out[addr] = Object.freeze({ stateDiff: rawSlots });
      }
    } else {
      for (const addr of Object.keys(externalStateDiff).sort()) {
        const lower = addr.toLowerCase();
        if (!ADDRESS_RE.test(lower) || isPrecompileOrZeroAddress(lower) || protectedSet.has(lower)) {
          continue;
        }
        const rawSlots = externalStateDiff[addr];
        if (!rawSlots) continue;
        const cleanSlots: Record<string, string> = {};
        let count = 0;
        for (const s of Object.keys(rawSlots).sort()) {
          const slot = normalizeStateDiffWord(s);
          const val = normalizeStateDiffWord(rawSlots[s]);
          if (!slot || !val) continue;
          cleanSlots[slot] = val;
          count++;
        }
        if (count > 0) {
          out[lower] = { stateDiff: cleanSlots };
        }
      }
    }
  }
  for (const [k, v] of Object.entries(internalOverrides)) {
    out[k] = v;
  }
  return out;
}
