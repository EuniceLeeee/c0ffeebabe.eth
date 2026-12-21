import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

export interface FastSignEip1559TxInput {
  readonly privateKeyHex: string;
  readonly chainId: string;
  readonly nonce: string;
  readonly maxPriorityFeePerGas: string;
  readonly maxFeePerGas: string;
  readonly gasLimit: string;
  readonly to: string;
  readonly value: string;
  readonly dataHex: string;
}

export interface FastSignEip1559TxOutput {
  readonly signedTxHex: string;
  readonly txHashHex: string;
}

export interface FastNativeSignerAddon {
  readonly fastSignEip1559Tx?: (input: FastSignEip1559TxInput) => FastSignEip1559TxOutput;
  readonly fastSignFlashbotsHeader?: (privateKeyHex: string, bodyUtf8: string) => string;
}

export interface FastSignedEip1559Result {
  readonly signedTx: string;
  readonly txHash: string;
  readonly usedNative: boolean;
}

export interface FastSignedFlashbotsHeaderResult {
  readonly headerValue: string;
  readonly usedNative: boolean;
}

export interface FastNativeSigner {
  isAvailable(): boolean;
  signEip1559Transaction(
    wallet: ethers.Wallet,
    tx: ethers.TransactionRequest,
  ): Promise<FastSignedEip1559Result>;
  signFlashbotsAuthHeader(
    wallet: ethers.Wallet,
    body: string,
  ): Promise<FastSignedFlashbotsHeaderResult>;
}

const PRIVATE_KEY_HEX_RE = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_HEX_RE = /^0x[0-9a-fA-F]{40}$/;
const EVEN_HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const SIGNED_EIP1559_HEX_RE = /^0x02(?:[0-9a-fA-F]{2})+$/;
const HASH_32_HEX_RE = /^0x[0-9a-fA-F]{64}$/;
const SIG_65_HEX_RE = /^0x[0-9a-fA-F]{130}$/;

const require = createRequire(import.meta.url);
const NATIVE_ADDON_PATH = fileURLToPath(
  new URL("../../rust-enumerator/blockscan_enumerator.node", import.meta.url),
);

let nativeLoadAttempted = false;
let cachedNativeAddon: FastNativeSignerAddon | null = null;

function loadDefaultNativeAddon(): FastNativeSignerAddon | null {
  if (process.env.SEARCHER_NATIVE_SIGNER === "0") {
    return null;
  }
  if (!nativeLoadAttempted) {
    nativeLoadAttempted = true;
    try {
      const loaded = require(NATIVE_ADDON_PATH) as FastNativeSignerAddon | null | undefined;
      cachedNativeAddon = loaded && typeof loaded === "object" ? loaded : null;
    } catch {
      cachedNativeAddon = null;
    }
  }
  return cachedNativeAddon;
}

/**
 * Scrubs any trace of a raw private key (with or without `0x` prefix, case-insensitively)
 * from an error message so secret material can never leak into logs or thrown exceptions.
 */
export function scrubSecretFromMessage(message: string, privateKeyHex: string | undefined): string {
  if (!privateKeyHex || !message) return message;
  const normalized = privateKeyHex.startsWith("0x") || privateKeyHex.startsWith("0X")
    ? privateKeyHex.slice(2)
    : privateKeyHex;
  if (normalized.length < 16) return message;
  const escapedBare = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:0x)?${escapedBare}`, "gi");
  return message.replace(pattern, "[REDACTED_KEY]");
}

function sanitizeThrownError(err: unknown, privateKeyHex: string | undefined): Error {
  if (err instanceof Error) {
    const scrubbed = scrubSecretFromMessage(err.message, privateKeyHex);
    if (scrubbed === err.message) return err;
    const sanitized = new Error(scrubbed);
    sanitized.name = err.name;
    return sanitized;
  }
  return new Error(scrubSecretFromMessage(String(err), privateKeyHex));
}

function isUnmodifiedEthersWalletForTx(wallet: ethers.Wallet): boolean {
  if (!(wallet instanceof ethers.Wallet)) return false;
  const proto = Object.getPrototypeOf(wallet) as Record<string, unknown> | null;
  if (!proto) return false;
  if (
    proto.signTransaction !== ethers.Wallet.prototype.signTransaction ||
    Object.prototype.hasOwnProperty.call(wallet, "signTransaction")
  ) {
    return false;
  }
  return (
    typeof wallet.privateKey === "string" &&
    PRIVATE_KEY_HEX_RE.test(wallet.privateKey) &&
    typeof wallet.address === "string" &&
    ADDRESS_HEX_RE.test(wallet.address)
  );
}

function isUnmodifiedEthersWalletForMessage(wallet: ethers.Wallet): boolean {
  if (!(wallet instanceof ethers.Wallet)) return false;
  const proto = Object.getPrototypeOf(wallet) as Record<string, unknown> | null;
  if (!proto) return false;
  if (
    proto.signMessage !== ethers.Wallet.prototype.signMessage ||
    Object.prototype.hasOwnProperty.call(wallet, "signMessage")
  ) {
    return false;
  }
  return (
    typeof wallet.privateKey === "string" &&
    PRIVATE_KEY_HEX_RE.test(wallet.privateKey) &&
    typeof wallet.address === "string" &&
    ADDRESS_HEX_RE.test(wallet.address)
  );
}

function parseNonNegativeBigInt(value: ethers.BigNumberish | null | undefined): bigint | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "bigint") {
    return value >= 0n ? value : null;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    try {
      const parsed = BigInt(trimmed);
      return parsed >= 0n ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function buildNativeEip1559Input(
  wallet: ethers.Wallet,
  tx: ethers.TransactionRequest,
): FastSignEip1559TxInput | null {
  if (tx.type !== 2) return null;
  if (typeof tx.to !== "string" || !ADDRESS_HEX_RE.test(tx.to)) return null;
  let checksumTo: string;
  try {
    checksumTo = ethers.getAddress(tx.to);
  } catch {
    return null;
  }

  // Reject fields that require ethers.Wallet validation or non-standard EIP-1559 encoding.
  if (tx.gasPrice !== undefined && tx.gasPrice !== null) return null;
  if (
    tx.accessList !== undefined &&
    tx.accessList !== null &&
    (!Array.isArray(tx.accessList) || tx.accessList.length > 0)
  ) {
    return null;
  }
  const extraTx = tx as Record<string, unknown>;
  if (
    extraTx.authorizationList != null ||
    extraTx.blobs != null ||
    extraTx.blobVersionedHashes != null ||
    extraTx.maxFeePerBlobGas != null ||
    extraTx.kzg != null ||
    extraTx.customData != null
  ) {
    return null;
  }
  if (tx.from !== undefined && tx.from !== null) {
    if (typeof tx.from !== "string" || tx.from.toLowerCase() !== wallet.address.toLowerCase()) {
      return null;
    }
  }

  const chainId = parseNonNegativeBigInt(tx.chainId);
  const nonce = parseNonNegativeBigInt(tx.nonce);
  const maxPriorityFeePerGas = parseNonNegativeBigInt(tx.maxPriorityFeePerGas);
  const maxFeePerGas = parseNonNegativeBigInt(tx.maxFeePerGas);
  const gasLimit = parseNonNegativeBigInt(tx.gasLimit);
  const value = tx.value === undefined || tx.value === null ? 0n : parseNonNegativeBigInt(tx.value);

  if (
    chainId === null ||
    nonce === null ||
    maxPriorityFeePerGas === null ||
    maxFeePerGas === null ||
    gasLimit === null ||
    value === null
  ) {
    return null;
  }
  if (maxPriorityFeePerGas > maxFeePerGas) {
    return null;
  }

  let dataHex: string;
  if (tx.data === undefined || tx.data === null || tx.data === "") {
    dataHex = "0x";
  } else if (typeof tx.data === "string" && EVEN_HEX_RE.test(tx.data)) {
    dataHex = tx.data;
  } else {
    return null;
  }

  return {
    privateKeyHex: wallet.privateKey,
    chainId: chainId.toString(10),
    nonce: nonce.toString(10),
    maxPriorityFeePerGas: maxPriorityFeePerGas.toString(10),
    maxFeePerGas: maxFeePerGas.toString(10),
    gasLimit: gasLimit.toString(10),
    to: checksumTo,
    value: value.toString(10),
    dataHex,
  };
}

/**
 * Creates a fast native signer backed by the provided addon resolver.
 * Falls back transparently to `ethers.Wallet` whenever the native addon is unavailable,
 * disabled (`SEARCHER_NATIVE_SIGNER=0`), the wallet is a mock/subclass, the tx is not a
 * standard EIP-1559 call, or the native binding returns an error.
 */
export function createFastNativeSigner(
  resolveAddon: () => FastNativeSignerAddon | null,
): FastNativeSigner {
  return {
    isAvailable(): boolean {
      if (process.env.SEARCHER_NATIVE_SIGNER === "0") return false;
      const addon = resolveAddon();
      return (
        addon !== null &&
        typeof addon.fastSignEip1559Tx === "function" &&
        typeof addon.fastSignFlashbotsHeader === "function"
      );
    },

    async signEip1559Transaction(
      wallet: ethers.Wallet,
      tx: ethers.TransactionRequest,
    ): Promise<FastSignedEip1559Result> {
      const addon = process.env.SEARCHER_NATIVE_SIGNER === "0" ? null : resolveAddon();
      if (
        addon !== null &&
        typeof addon.fastSignEip1559Tx === "function" &&
        isUnmodifiedEthersWalletForTx(wallet)
      ) {
        const nativeInput = buildNativeEip1559Input(wallet, tx);
        if (nativeInput !== null) {
          try {
            const out = addon.fastSignEip1559Tx(nativeInput);
            if (
              out &&
              typeof out.signedTxHex === "string" &&
              typeof out.txHashHex === "string" &&
              SIGNED_EIP1559_HEX_RE.test(out.signedTxHex) &&
              HASH_32_HEX_RE.test(out.txHashHex)
            ) {
              return {
                signedTx: out.signedTxHex,
                txHash: out.txHashHex,
                usedNative: true,
              };
            }
          } catch {
            // Never log or surface raw native signer errors containing key material;
            // fall back cleanly to ethers.Wallet below.
          }
        }
      }

      try {
        const signedTx = await wallet.signTransaction(tx);
        return {
          signedTx,
          txHash: ethers.keccak256(signedTx),
          usedNative: false,
        };
      } catch (err) {
        const maybeKey =
          wallet && typeof (wallet as { privateKey?: unknown }).privateKey === "string"
            ? (wallet as { privateKey: string }).privateKey
            : undefined;
        throw sanitizeThrownError(err, maybeKey);
      }
    },

    async signFlashbotsAuthHeader(
      wallet: ethers.Wallet,
      body: string,
    ): Promise<FastSignedFlashbotsHeaderResult> {
      const addon = process.env.SEARCHER_NATIVE_SIGNER === "0" ? null : resolveAddon();
      if (
        addon !== null &&
        typeof addon.fastSignFlashbotsHeader === "function" &&
        isUnmodifiedEthersWalletForMessage(wallet) &&
        typeof body === "string"
      ) {
        try {
          const sig = addon.fastSignFlashbotsHeader(wallet.privateKey, body);
          if (typeof sig === "string" && SIG_65_HEX_RE.test(sig)) {
            return {
              headerValue: `${wallet.address}:${sig}`,
              usedNative: true,
            };
          }
        } catch {
          // Never log or surface raw native signer errors containing key material;
          // fall back cleanly to ethers.Wallet below.
        }
      }

      try {
        const sig = await wallet.signMessage(ethers.id(body));
        return {
          headerValue: `${wallet.address}:${sig}`,
          usedNative: false,
        };
      } catch (err) {
        const maybeKey =
          wallet && typeof (wallet as { privateKey?: unknown }).privateKey === "string"
            ? (wallet as { privateKey: string }).privateKey
            : undefined;
        throw sanitizeThrownError(err, maybeKey);
      }
    },
  };
}

const defaultFastNativeSigner = createFastNativeSigner(loadDefaultNativeAddon);

export function isNativeFastSignerAvailable(): boolean {
  return defaultFastNativeSigner.isAvailable();
}

export function signEip1559TransactionFast(
  wallet: ethers.Wallet,
  tx: ethers.TransactionRequest,
): Promise<FastSignedEip1559Result> {
  return defaultFastNativeSigner.signEip1559Transaction(wallet, tx);
}

export function signFlashbotsAuthHeaderFast(
  wallet: ethers.Wallet,
  body: string,
): Promise<FastSignedFlashbotsHeaderResult> {
  return defaultFastNativeSigner.signFlashbotsAuthHeader(wallet, body);
}
