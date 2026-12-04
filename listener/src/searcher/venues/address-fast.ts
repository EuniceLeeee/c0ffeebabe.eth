import { ZeroAddress, getAddress } from "ethers";

const LOWER_ADDR_RE = /^0x[0-9a-f]{40}$/;
const UPPER_ADDR_RE = /^0x[0-9A-F]{40}$/;
const MAX_ADDRESS_CACHE = 65_536;
const checksumCache = new Map<string, string>();

/** True iff `value` is the canonical 20-byte zero address string. Zero has no
 * alphabetic hex digits, so EIP-55 checksumming cannot reject or alter it. */
export function isZeroAddressString(value: unknown): boolean {
  return value === ZeroAddress;
}

/** Cached equivalent of `ethers.getAddress(value)`. Only valid addresses are
 * cached; invalid strings and mixed-case checksum failures still delegate to
 * `ethers.getAddress` and throw the exact same ethers error. */
export function fastGetAddress(value: string): string {
  if (typeof value === "string") {
    const hit = checksumCache.get(value);
    if (hit !== undefined) return hit;
  }
  const normalized = getAddress(value);
  if (checksumCache.size >= MAX_ADDRESS_CACHE) checksumCache.clear();
  checksumCache.set(value, normalized);
  if (normalized !== value) checksumCache.set(normalized, normalized);
  return normalized;
}

/** Cached equivalent of `ethers.getAddress(value).toLowerCase()`. Pure
 * all-lowercase and all-uppercase 40-hex addresses are unconditionally valid
 * under EIP-55 and skip Keccak-256 checksum computation; mixed-case inputs
 * still validate through `fastGetAddress`. */
export function fastLowerAddress(value: string): string {
  if (typeof value === "string") {
    if (LOWER_ADDR_RE.test(value)) return value;
    if (UPPER_ADDR_RE.test(value)) return value.toLowerCase();
  }
  return fastGetAddress(value).toLowerCase();
}

/** Cached equivalent of `ethers.getAddress(a) === ethers.getAddress(b)`. */
export function fastSameAddress(a: string, b: string): boolean {
  return fastLowerAddress(a) === fastLowerAddress(b);
}

/** Byte-exact equivalent of `IERC20.encodeFunctionData("balanceOf", [account])`. */
export function fastBalanceOfCalldata(account: string): string {
  return `0x70a08231000000000000000000000000${fastLowerAddress(account).slice(2)}`;
}

/** Byte-exact equivalent of `IERC20.encodeFunctionData("totalSupply", [])`. */
export const FAST_TOTAL_SUPPLY_CALLDATA = "0x18160ddd";
