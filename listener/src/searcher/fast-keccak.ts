import { createRequire } from "node:module";
import { keccak256 as ethersKeccak256, toUtf8Bytes } from "ethers";
import {
  RUST_ENUMERATOR_API_VERSION,
  RUST_ENUMERATOR_BINARY,
  verifyRustEnumerationArtifact,
} from "./detector/blockscan-rust-artifact.js";

interface NativeKeccakBindings {
  apiVersion(): number;
  keccak256Utf8?: (input: string) => string;
  keccak256Hex?: (hex: string) => string;
  keccak256Bytes?: (bytes: Uint8Array) => string;
}

const require = createRequire(import.meta.url);
let attemptedLoad = false;
let nativeUtf8: ((input: string) => string) | undefined;
let nativeHex: ((hex: string) => string) | undefined;
let nativeBytes: ((bytes: Uint8Array) => string) | undefined;

function ensureLoaded(): void {
  if (attemptedLoad) return;
  attemptedLoad = true;
  if (process.env.SEARCHER_FAST_KECCAK === "0") return;
  try {
    verifyRustEnumerationArtifact();
    const loaded = require(RUST_ENUMERATOR_BINARY) as NativeKeccakBindings;
    if (loaded.apiVersion() !== RUST_ENUMERATOR_API_VERSION) return;
    if (typeof loaded.keccak256Utf8 === "function") nativeUtf8 = loaded.keccak256Utf8;
    if (typeof loaded.keccak256Hex === "function") nativeHex = loaded.keccak256Hex;
    if (typeof loaded.keccak256Bytes === "function") nativeBytes = loaded.keccak256Bytes;
  } catch {
    // Fall back transparently to ethers.keccak256 when the native artifact is absent or stale.
  }
}

export function isNativeKeccakActive(): boolean {
  ensureLoaded();
  return nativeUtf8 !== undefined && nativeHex !== undefined && nativeBytes !== undefined;
}

/** Compute Ethereum Keccak-256 of a UTF-8 string without allocating a JS Uint8Array. */
export function fastKeccak256Utf8(input: string): string {
  ensureLoaded();
  if (nativeUtf8 !== undefined) return nativeUtf8(input);
  return ethersKeccak256(toUtf8Bytes(input));
}

/** Compute Ethereum Keccak-256 of a 0x-prefixed hex byte string. */
export function fastKeccak256Hex(hex: string): string {
  ensureLoaded();
  if (nativeHex !== undefined) return nativeHex(hex);
  return ethersKeccak256(hex);
}

/** Compute Ethereum Keccak-256 of raw bytes. */
export function fastKeccak256Bytes(bytes: Uint8Array): string {
  ensureLoaded();
  if (nativeBytes !== undefined) return nativeBytes(bytes);
  return ethersKeccak256(bytes);
}
