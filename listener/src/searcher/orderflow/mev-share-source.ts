import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { AbiCoder, keccak256 } from "ethers";
import { scrubBackrunSecrets } from "../backrun/types.js";
import type { ObservedLogLike } from "../backrun/victim-touch.js";
import {
  computeMevShareSingleTxMatchingHash,
  extractMevShareEventEvidenceHashes,
  resolveMevShareEvidenceLookupHashes,
  type ObservedTxJournalEvent,
} from "./observed-orderflow-journal.js";

export {
  computeMevShareSingleTxMatchingHash,
  extractMevShareEventEvidenceHashes,
  resolveMevShareEvidenceLookupHashes,
};
import {
  sanitizeExternalStateOverrides,
  type SanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";

export const DEFAULT_MEV_SHARE_SSE_URL = "https://mev-share.flashbots.net";

export const ALLOWED_MEV_SHARE_SSE_HOSTS: ReadonlySet<string> = new Set([
  "mev-share.flashbots.net",
]);

export const LIVE_MEV_SHARE_FRAMES_SCHEMA = "mev-share-frames/v1" as const;

const HASH32_RE = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS20_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const MAX_SEEN_HASHES = 16_384;

/** Canonical Uniswap V3 `Swap(address,address,int256,int256,uint160,uint128,int24)` (5 non-indexed words). */
export const UNIV3_SWAP_TOPIC0 =
  "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

/** Canonical Uniswap V4 `Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)` (6 non-indexed words). */
export const UNIV4_SWAP_TOPIC0 =
  "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f";

/** Canonical Ethereum mainnet Uniswap V4 singleton `PoolManager` (`POOLS_SLOT = 6`). */
export const UNIV4_POOL_MANAGER_ADDRESS = "0x000000000004444c5dc75cb358380d2e3de08a90";
const UNIV4_POOLS_MAPPING_SLOT = 6n;

const MIN_UNIV3_SQRT_RATIO = 4295128739n;
const MAX_UNIV3_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;
const MIN_UNIV3_TICK = -887272n;
const MAX_UNIV3_TICK = 887272n;

const abiCoder = AbiCoder.defaultAbiCoder();

/** Physical domain allowlist guard for Flashbots MEV-Share SSE hint stream. */
export function assertMevShareSseEndpointAllowed(
  endpointUrl: string,
  options?: { readonly allowLocalhostForTests?: boolean },
): URL {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new Error("Invalid MEV-Share SSE endpoint URL");
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const protocolOk =
    parsed.protocol === "https:" ||
    (options?.allowLocalhostForTests === true &&
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      isLocal);
  const hostOk =
    ALLOWED_MEV_SHARE_SSE_HOSTS.has(host) || (options?.allowLocalhostForTests === true && isLocal);
  if (!protocolOk || !hostOk) {
    throw new Error(
      `MEV-Share SSE isolation violation: refused non-Flashbots endpoint host=${host} protocol=${parsed.protocol}`,
    );
  }
  return parsed;
}

export interface MevShareHintTx {
  readonly hash?: string | null;
  readonly to: string | null;
  readonly functionSelector: string | null;
  readonly callData: string | null;
}

export interface MevShareHintEvent {
  readonly hash: string;
  readonly receivedAtMs: number;
  readonly logs: readonly ObservedLogLike[];
  readonly txs: readonly MevShareHintTx[];
}

export function parseMevShareSsePayload(
  rawJson: string,
  receivedAtMs = Date.now(),
): MevShareHintEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.hash !== "string" || !HASH32_RE.test(obj.hash)) return null;
  const hash = obj.hash.toLowerCase();

  const logs: ObservedLogLike[] = [];
  if (Array.isArray(obj.logs)) {
    for (const item of obj.logs) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.address !== "string" || !ADDRESS20_RE.test(rec.address)) continue;
      const topics: string[] = [];
      if (Array.isArray(rec.topics)) {
        let validTopics = true;
        for (const t of rec.topics) {
          if (typeof t !== "string" || !HASH32_RE.test(t)) {
            validTopics = false;
            break;
          }
          topics.push(t.toLowerCase());
        }
        if (!validTopics) continue;
      }
      const data =
        typeof rec.data === "string" && HEX_BYTES_RE.test(rec.data)
          ? rec.data.toLowerCase()
          : "0x";
      logs.push({
        address: rec.address.toLowerCase(),
        topics,
        data,
        transactionHash: hash,
      });
    }
  }

  const txs: MevShareHintTx[] = [];
  if (Array.isArray(obj.txs)) {
    for (const item of obj.txs) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const txHash =
        typeof rec.hash === "string" && HASH32_RE.test(rec.hash) ? rec.hash.toLowerCase() : null;
      const to =
        typeof rec.to === "string" && ADDRESS20_RE.test(rec.to) ? rec.to.toLowerCase() : null;
      const functionSelector =
        typeof rec.functionSelector === "string" && /^0x[0-9a-fA-F]{8}$/.test(rec.functionSelector)
          ? rec.functionSelector.toLowerCase()
          : null;
      const callData =
        typeof rec.callData === "string" && HEX_BYTES_RE.test(rec.callData) && rec.callData.length > 2
          ? rec.callData.toLowerCase()
          : null;
      txs.push({ ...(txHash ? { hash: txHash } : {}), to, functionSelector, callData });
    }
  }

  return { hash, receivedAtMs, logs, txs };
}

function padBytes32(value: bigint): string {
  return `0x${BigInt.asUintN(256, value).toString(16).padStart(64, "0")}`;
}

function readWordHex(dataHex: string, wordIndex: number): string {
  const start = 2 + wordIndex * 64;
  return dataHex.slice(start, start + 64);
}

export interface DecodedMevShareStateDiff {
  readonly stateDiff: SanitizedStateDiffOverrides;
  readonly slotCount: number;
  readonly decodedPoolCount: number;
  readonly univ3PoolAddresses: readonly string[];
  readonly univ4PoolIds: readonly string[];
}

/**
 * Pure 0-RPC decoder converting MEV-Share post-swap receipt logs into `eth_simulateV1`
 * `stateDiff` storage overrides.
 *
 * Supported physical AMMs (both check intra-call token balance deltas rather than absolute
 * `IERC20.balanceOf(pool) - reserve`, so storage overrides simulate accurately without
 * knowing arbitrary ERC-20 `balanceOf` mapping slots or overriding protected `WETH`):
 *   - Uniswap V3 (`Swap` topic `0xc42079f9...`, 5 words): `slot 0` (`slot0` unlocked) + `slot 4` (`liquidity`).
 *   - Uniswap V4 (`Swap` topic `0x40e9cecb...`, 6 words on canonical `PoolManager`, `sqrtPriceX96 > 0`):
 *     `keccak256(abi.encode(poolId, 6))` (`slot0`) + `stateSlot + 3` (`liquidity`).
 *     Custom-curve `BEFORE_SWAP_RETURNS_DELTA` hook pools with `sqrtPriceX96 == 0` are safely skipped.
 *
 * Note: Uniswap V2 `Sync(r0, r1)` (`slot 8`) is intentionally NOT overridden without paired
 * ERC-20 `balanceOf(pair)` slot overrides because `UniswapV2Pair.swap` measures input via
 * `IERC20(token).balanceOf(address(this)) - (_reserve - amountOut)`, which would otherwise
 * fail `K` or hallucinate phantom input on `WETH` / unknown-layout tokens.
 *
 * Logs are processed in receipt order so the final `Swap` event in a multi-hop transaction
 * deterministically wins for each pool / `poolId`.
 */
export function decodeMevShareLogsToStateDiff(
  logs: readonly ObservedLogLike[],
  protectedAddresses?: Iterable<string>,
): DecodedMevShareStateDiff {
  const rawAccounts: Record<string, { stateDiff: Record<string, string> }> = {};
  const univ3Set = new Set<string>();
  const univ4Set = new Set<string>();

  const setSlot = (addrLower: string, slotHex: string, valHex: string): void => {
    let entry = rawAccounts[addrLower];
    if (!entry) {
      entry = { stateDiff: {} };
      rawAccounts[addrLower] = entry;
    }
    entry.stateDiff[slotHex] = valHex;
  };

  for (const log of logs) {
    if (typeof log.address !== "string" || !ADDRESS20_RE.test(log.address)) continue;
    const emitter = log.address.toLowerCase();
    const topics = log.topics;
    if (!topics || topics.length === 0 || typeof topics[0] !== "string") continue;
    const topic0 = topics[0].toLowerCase();
    const data = typeof log.data === "string" ? log.data.toLowerCase() : "0x";

    // 1. Uniswap V3 Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)
    if (
      topic0 === UNIV3_SWAP_TOPIC0 &&
      topics.length === 3 &&
      data.length === 2 + 5 * 64 &&
      HEX_BYTES_RE.test(data)
    ) {
      const sqrtPriceX96 = BigInt(`0x${readWordHex(data, 2)}`);
      const liquidity = BigInt(`0x${readWordHex(data, 3)}`);
      const tick = BigInt.asIntN(256, BigInt(`0x${readWordHex(data, 4)}`));
      if (
        sqrtPriceX96 <= MIN_UNIV3_SQRT_RATIO ||
        sqrtPriceX96 >= MAX_UNIV3_SQRT_RATIO ||
        liquidity >= 1n << 128n ||
        tick < MIN_UNIV3_TICK ||
        tick > MAX_UNIV3_TICK
      ) {
        continue;
      }
      const packedSlot0 =
        (1n << 240n) | // unlocked = true
        (1n << 216n) | // observationCardinalityNext = 1
        (1n << 200n) | // observationCardinality = 1
        (BigInt.asUintN(24, tick) << 160n) |
        sqrtPriceX96;
      setSlot(emitter, padBytes32(0n), padBytes32(packedSlot0));
      setSlot(emitter, padBytes32(4n), padBytes32(liquidity));
      univ3Set.add(emitter);
      continue;
    }

    // 2. Uniswap V4 Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)
    if (
      topic0 === UNIV4_SWAP_TOPIC0 &&
      emitter === UNIV4_POOL_MANAGER_ADDRESS &&
      topics.length === 3 &&
      typeof topics[1] === "string" &&
      HASH32_RE.test(topics[1]) &&
      data.length === 2 + 6 * 64 &&
      HEX_BYTES_RE.test(data)
    ) {
      const poolId = topics[1].toLowerCase();
      const sqrtPriceX96 = BigInt(`0x${readWordHex(data, 2)}`);
      const liquidity = BigInt(`0x${readWordHex(data, 3)}`);
      const tick = BigInt.asIntN(256, BigInt(`0x${readWordHex(data, 4)}`));
      const lpFee = BigInt(`0x${readWordHex(data, 5)}`);
      // Skip uninitialized or custom-curve BEFORE_SWAP_RETURNS_DELTA hook pools (sqrtPriceX96 == 0).
      if (
        sqrtPriceX96 <= MIN_UNIV3_SQRT_RATIO ||
        sqrtPriceX96 >= MAX_UNIV3_SQRT_RATIO ||
        liquidity >= 1n << 128n ||
        tick < MIN_UNIV3_TICK ||
        tick > MAX_UNIV3_TICK ||
        lpFee > 0xffffffn
      ) {
        continue;
      }
      const baseSlotHex = keccak256(
        abiCoder.encode(["bytes32", "uint256"], [poolId, UNIV4_POOLS_MAPPING_SLOT]),
      );
      const baseSlot = BigInt(baseSlotHex);
      const packedV4Slot0 =
        ((lpFee & 0xffffffn) << 208n) |
        (BigInt.asUintN(24, tick) << 160n) |
        sqrtPriceX96;
      setSlot(emitter, padBytes32(baseSlot), padBytes32(packedV4Slot0));
      setSlot(emitter, padBytes32(baseSlot + 3n), padBytes32(liquidity));
      univ4Set.add(poolId);
    }
  }

  const sanitized = sanitizeExternalStateOverrides(rawAccounts, protectedAddresses);
  return {
    stateDiff: sanitized.stateDiff,
    slotCount: sanitized.slotCount,
    decodedPoolCount: univ3Set.size + univ4Set.size,
    univ3PoolAddresses: [...univ3Set],
    univ4PoolIds: [...univ4Set],
  };
}

export interface LiveMevShareFrameRecorderOptions {
  readonly filePath: string;
  readonly maxFramesPerBlock?: number;
  readonly maxTotalBytes?: number;
}

/**
 * Bounded, secret-free JSONL recorder for admitted MEV-Share SSE frames (`mev-share-frames.jsonl`).
 * Persists only `{ schema, type, targetBlock, parentBlockHash, receivedAtMs, hash, logs, txs }`
 * so historical replay can reconstruct the exact hint `stateDiff` that is never stored on-chain.
 */
export class LiveMevShareFrameRecorder {
  private readonly maxFramesPerBlock: number;
  private readonly maxTotalBytes: number;
  private readonly perBlockCounts = new Map<number, number>();
  private readonly seenFrameKeys = new Set<string>();
  public recordedFrames = 0;
  public droppedDuplicate = 0;
  public droppedBlockCap = 0;
  public droppedByteCap = 0;
  public bytesWritten = 0;
  public writeErrors = 0;

  constructor(private readonly opts: LiveMevShareFrameRecorderOptions) {
    this.maxFramesPerBlock = Math.max(1, opts.maxFramesPerBlock ?? 64);
    this.maxTotalBytes = Math.max(4096, opts.maxTotalBytes ?? 64 * 1024 * 1024);
    mkdirSync(dirname(opts.filePath), { recursive: true });
  }

  recordFrame(input: {
    readonly targetBlock: number;
    readonly parentBlockHash: string;
    readonly event: MevShareHintEvent;
    readonly triggeredEdgeIds: readonly string[];
  }): boolean {
    const dedupKey = `${input.targetBlock}:${input.event.hash}`;
    if (this.seenFrameKeys.has(dedupKey)) {
      this.droppedDuplicate++;
      return false;
    }
    const blockCount = this.perBlockCounts.get(input.targetBlock) ?? 0;
    if (blockCount >= this.maxFramesPerBlock) {
      this.droppedBlockCap++;
      return false;
    }
    const line =
      JSON.stringify({
        schema: LIVE_MEV_SHARE_FRAMES_SCHEMA,
        type: "frame",
        targetBlock: input.targetBlock,
        parentBlockHash: input.parentBlockHash.toLowerCase(),
        receivedAtMs: input.event.receivedAtMs,
        hash: input.event.hash,
        triggeredEdgeCount: input.triggeredEdgeIds.length,
        logs: input.event.logs,
        txs: input.event.txs,
      }) + "\n";
    const byteLen = Buffer.byteLength(line, "utf8");
    if (this.bytesWritten + byteLen > this.maxTotalBytes) {
      this.droppedByteCap++;
      return false;
    }
    try {
      appendFileSync(this.opts.filePath, line, "utf8");
      this.bytesWritten += byteLen;
      this.recordedFrames++;
      this.seenFrameKeys.add(dedupKey);
      if (this.seenFrameKeys.size > MAX_SEEN_HASHES) {
        const oldest = this.seenFrameKeys.values().next().value;
        if (oldest !== undefined) this.seenFrameKeys.delete(oldest);
      }
      this.perBlockCounts.set(input.targetBlock, blockCount + 1);
      if (this.perBlockCounts.size > 32) {
        const oldestBlock = this.perBlockCounts.keys().next().value;
        if (oldestBlock !== undefined) this.perBlockCounts.delete(oldestBlock);
      }
      return true;
    } catch {
      this.writeErrors++;
      return false;
    }
  }

  metrics(): Record<string, unknown> {
    return {
      recordedFrames: this.recordedFrames,
      droppedDuplicate: this.droppedDuplicate,
      droppedBlockCap: this.droppedBlockCap,
      droppedByteCap: this.droppedByteCap,
      bytesWritten: this.bytesWritten,
      writeErrors: this.writeErrors,
    };
  }
}

export const MEV_SHARE_FRAMES_FILENAME = "mev-share-frames.jsonl" as const;

export interface RecordedMevShareFrame {
  readonly schema: typeof LIVE_MEV_SHARE_FRAMES_SCHEMA;
  readonly type: "frame";
  readonly targetBlock: number;
  readonly parentBlockHash: string;
  readonly receivedAtMs: number;
  readonly hash: string;
  readonly triggeredEdgeCount?: number;
  readonly logs: readonly ObservedLogLike[];
  readonly txs: readonly MevShareHintTx[];
}

export type MevShareFrameReplayStatus = "MATCHED" | "MISSING_FRAME" | "FRAME_MISMATCH";

export interface MevShareFrameReplayMatch {
  readonly status: MevShareFrameReplayStatus;
  readonly reason: string;
  readonly framesFilePath: string | null;
  readonly targetBlock: number;
  readonly expectedParentBlockHash: string;
  readonly hintHash: string;
  readonly frame: RecordedMevShareFrame | null;
  readonly observedParentBlockHash?: string | null;
}

function normalizeRecordedLogs(rawLogs: unknown, fallbackTxHash: string): ObservedLogLike[] {
  const logs: ObservedLogLike[] = [];
  if (!Array.isArray(rawLogs)) return logs;
  for (const item of rawLogs) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.address !== "string" || !ADDRESS20_RE.test(rec.address)) continue;
    const topics: string[] = [];
    if (Array.isArray(rec.topics)) {
      let validTopics = true;
      for (const t of rec.topics) {
        if (typeof t !== "string" || !HASH32_RE.test(t)) {
          validTopics = false;
          break;
        }
        topics.push(t.toLowerCase());
      }
      if (!validTopics) continue;
    }
    const data =
      typeof rec.data === "string" && HEX_BYTES_RE.test(rec.data)
        ? rec.data.toLowerCase()
        : "0x";
    logs.push({
      address: rec.address.toLowerCase(),
      topics,
      data,
      transactionHash:
        typeof rec.transactionHash === "string" && HASH32_RE.test(rec.transactionHash)
          ? rec.transactionHash.toLowerCase()
          : fallbackTxHash,
    });
  }
  return logs;
}

function normalizeRecordedTxs(rawTxs: unknown): MevShareHintTx[] {
  const txs: MevShareHintTx[] = [];
  if (!Array.isArray(rawTxs)) return txs;
  for (const item of rawTxs) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const txHash =
      typeof rec.hash === "string" && HASH32_RE.test(rec.hash) ? rec.hash.toLowerCase() : null;
    const to =
      typeof rec.to === "string" && ADDRESS20_RE.test(rec.to) ? rec.to.toLowerCase() : null;
    const functionSelector =
      typeof rec.functionSelector === "string" && /^0x[0-9a-fA-F]{8}$/.test(rec.functionSelector)
        ? rec.functionSelector.toLowerCase()
        : null;
    const callData =
      typeof rec.callData === "string" && HEX_BYTES_RE.test(rec.callData) && rec.callData.length > 2
        ? rec.callData.toLowerCase()
        : null;
    txs.push({ ...(txHash ? { hash: txHash } : {}), to, functionSelector, callData });
  }
  return txs;
}

/**
 * Discover a canonical recorded `mev-share-frames.jsonl` artifact from explicit file paths or
 * live-run / state / logs directories. Never guesses unrelated `.jsonl` files.
 */
export function discoverMevShareFramesFile(
  candidatePaths: readonly (string | null | undefined)[],
): string | null {
  const seen = new Set<string>();
  const checkFile = (p: string): string | null => {
    if (!p || seen.has(p)) return null;
    seen.add(p);
    if (!existsSync(p)) return null;
    try {
      if (statSync(p).isFile()) return p;
    } catch {
      return null;
    }
    return null;
  };
  for (const raw of candidatePaths) {
    if (typeof raw !== "string") continue;
    const p = raw.trim();
    if (!p || !existsSync(p)) continue;
    let isDir = false;
    try {
      const st = statSync(p);
      if (st.isFile()) return p;
      isDir = st.isDirectory();
    } catch {
      continue;
    }
    if (isDir) {
      const candidates = [
        join(p, MEV_SHARE_FRAMES_FILENAME),
        join(p, "logs", MEV_SHARE_FRAMES_FILENAME),
        join(p, "state", "orderflow", MEV_SHARE_FRAMES_FILENAME),
        join(dirname(p), "logs", MEV_SHARE_FRAMES_FILENAME),
        join(dirname(p), MEV_SHARE_FRAMES_FILENAME),
      ];
      for (const c of candidates) {
        const found = checkFile(c);
        if (found) return found;
      }
    }
  }
  return null;
}

/**
 * Strictly resolve a recorded MEV-Share SSE hint frame for historical replay.
 * Requires exact `(targetBlock, parentBlockHash, hintHash)` alignment so a full mined
 * transaction or a frame recorded on a forked parent block can never substitute for the
 * exact hint `stateDiff` observed by Live.
 */
export function resolveRecordedMevShareHintForReplay(input: {
  readonly framesFilePath?: string | null;
  readonly candidatePaths?: readonly (string | null | undefined)[];
  readonly targetBlock: number;
  readonly expectedParentBlockHash: string;
  readonly hintHash: string;
}): MevShareFrameReplayMatch {
  const hintHash = input.hintHash.toLowerCase();
  const expectedParentBlockHash = input.expectedParentBlockHash.toLowerCase();
  const explicitPath =
    typeof input.framesFilePath === "string" && input.framesFilePath.trim().length > 0
      ? input.framesFilePath.trim()
      : null;

  let resolvedPath: string | null = null;
  if (explicitPath) {
    if (!existsSync(explicitPath)) {
      return Object.freeze({
        status: "MISSING_FRAME",
        reason: "mev_share_frames_file_not_found",
        framesFilePath: explicitPath,
        targetBlock: input.targetBlock,
        expectedParentBlockHash,
        hintHash,
        frame: null,
      });
    }
    resolvedPath = explicitPath;
  } else {
    resolvedPath = discoverMevShareFramesFile(input.candidatePaths ?? []);
  }

  if (!resolvedPath) {
    return Object.freeze({
      status: "MISSING_FRAME",
      reason: "mev_share_frames_file_unavailable",
      framesFilePath: null,
      targetBlock: input.targetBlock,
      expectedParentBlockHash,
      hintHash,
      frame: null,
    });
  }

  let content = "";
  try {
    content = readFileSync(resolvedPath, "utf8");
  } catch {
    return Object.freeze({
      status: "MISSING_FRAME",
      reason: "mev_share_frames_read_failed",
      framesFilePath: resolvedPath,
      targetBlock: input.targetBlock,
      expectedParentBlockHash,
      hintHash,
      frame: null,
    });
  }

  let mismatchReason: string | null = null;
  let observedParentBlockHash: string | null = null;
  const lookupHashes = new Set<string>(resolveMevShareEvidenceLookupHashes(hintHash));
  if (lookupHashes.size === 0) lookupHashes.add(hintHash);

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    if (obj.schema !== LIVE_MEV_SHARE_FRAMES_SCHEMA || obj.type !== "frame") continue;
    if (typeof obj.hash !== "string" || !HASH32_RE.test(obj.hash)) continue;
    if (typeof obj.parentBlockHash !== "string" || !HASH32_RE.test(obj.parentBlockHash)) continue;
    if (typeof obj.targetBlock !== "number" || !Number.isSafeInteger(obj.targetBlock)) continue;

    const frameHash = obj.hash.toLowerCase();
    const matchesHash =
      lookupHashes.has(frameHash) ||
      (Array.isArray(obj.txs) &&
        obj.txs.some(
          (t) =>
            t &&
            typeof t === "object" &&
            typeof (t as { hash?: unknown }).hash === "string" &&
            lookupHashes.has((t as { hash: string }).hash.toLowerCase()),
        ));
    if (!matchesHash) continue;

    const frameParent = obj.parentBlockHash.toLowerCase();
    if (obj.targetBlock !== input.targetBlock) {
      mismatchReason ??= "target_block_mismatch";
      observedParentBlockHash ??= frameParent;
      continue;
    }
    if (frameParent !== expectedParentBlockHash) {
      mismatchReason = "parent_block_hash_mismatch";
      observedParentBlockHash = frameParent;
      continue;
    }

    const frame: RecordedMevShareFrame = Object.freeze({
      schema: LIVE_MEV_SHARE_FRAMES_SCHEMA,
      type: "frame",
      targetBlock: obj.targetBlock,
      parentBlockHash: frameParent,
      receivedAtMs:
        typeof obj.receivedAtMs === "number" && Number.isFinite(obj.receivedAtMs)
          ? obj.receivedAtMs
          : 0,
      hash: frameHash,
      ...(typeof obj.triggeredEdgeCount === "number" && Number.isSafeInteger(obj.triggeredEdgeCount)
        ? { triggeredEdgeCount: obj.triggeredEdgeCount }
        : {}),
      logs: Object.freeze(normalizeRecordedLogs(obj.logs, frameHash)),
      txs: Object.freeze(normalizeRecordedTxs(obj.txs)),
    });
    return Object.freeze({
      status: "MATCHED",
      reason: "matched",
      framesFilePath: resolvedPath,
      targetBlock: input.targetBlock,
      expectedParentBlockHash,
      hintHash,
      frame,
      observedParentBlockHash: frameParent,
    });
  }

  if (mismatchReason !== null) {
    return Object.freeze({
      status: "FRAME_MISMATCH",
      reason: mismatchReason,
      framesFilePath: resolvedPath,
      targetBlock: input.targetBlock,
      expectedParentBlockHash,
      hintHash,
      frame: null,
      observedParentBlockHash,
    });
  }

  return Object.freeze({
    status: "MISSING_FRAME",
    reason: "hint_frame_not_found_in_log",
    framesFilePath: resolvedPath,
    targetBlock: input.targetBlock,
    expectedParentBlockHash,
    hintHash,
    frame: null,
  });
}

export interface MevShareSseClientOptions {
  readonly sseUrl?: string;
  readonly allowLocalhostForTests?: boolean;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly onOrderflowObserved?: (ev: ObservedTxJournalEvent) => void;
  readonly onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

/**
 * Streaming HTTP Server-Sent Events (SSE) collector for Flashbots MEV-Share (`https://mev-share.flashbots.net`).
 */
export class MevShareSseCollector {
  readonly name = "mev-share-sse";
  readonly sseUrl: string;

  private readonly fetchFn: typeof fetch;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly handlers = new Set<(event: MevShareHintEvent) => void>();
  private readonly seenHashes = new Set<string>();
  private abortController: AbortController | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private loopPromise: Promise<void> | null = null;
  private connected = false;
  private stopped = false;
  private attempt = 0;

  public framesReceived = 0;
  public hintsReceived = 0;
  public duplicateDropped = 0;
  public malformedDropped = 0;
  public reconnectCount = 0;

  constructor(private readonly opts: MevShareSseClientOptions = {}) {
    const url = (opts.sseUrl ?? DEFAULT_MEV_SHARE_SSE_URL).trim();
    assertMevShareSseEndpointAllowed(url, {
      allowLocalhostForTests: opts.allowLocalhostForTests,
    });
    this.sseUrl = url;
    this.fetchFn = opts.fetchImpl ?? fetch;
    this.reconnectBaseMs = Math.max(50, opts.reconnectBaseMs ?? 1_000);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, opts.reconnectMaxMs ?? 15_000);
  }

  private log(level: "info" | "warn" | "error", msg: string): void {
    const clean = scrubBackrunSecrets(msg, {});
    if (this.opts.onLog) {
      this.opts.onLog(level, clean);
      return;
    }
    const line = `[searcher/mev-share-source] ${clean}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  isConnected(): boolean {
    return this.connected && !this.stopped;
  }

  onHint(handler: (event: MevShareHintEvent) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  recordOrderflowDecision(
    hashOrEvent: string | Pick<MevShareHintEvent, "hash" | "txs">,
    admitted: boolean,
    dropReason: "none" | "unmatched_address" = "none",
  ): void {
    const hashes =
      typeof hashOrEvent === "string"
        ? [hashOrEvent.toLowerCase()]
        : extractMevShareEventEvidenceHashes(hashOrEvent);
    const seenAtMs = Date.now();
    for (const txHash of hashes) {
      this.opts.onOrderflowObserved?.({
        kind: admitted ? "tx_admitted" : "tx_filtered_drop",
        source: "mev-share",
        txHash,
        dropReason: admitted ? "none" : dropReason,
        seenAtMs,
      });
    }
  }

  async start(): Promise<void> {
    if (this.stopped || this.loopPromise) return;
    this.loopPromise = this.connectLoop();
  }

  private async connectLoop(): Promise<void> {
    while (!this.stopped) {
      const ctrl = new AbortController();
      this.abortController = ctrl;
      try {
        const res = await this.fetchFn(this.sseUrl, {
          method: "GET",
          headers: {
            Accept: "text/event-stream",
            "Cache-Control": "no-cache",
          },
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`MEV-Share SSE HTTP ${res.status}`);
        }
        this.connected = true;
        this.attempt = 0;
        this.log("info", "connected to Flashbots MEV-Share SSE stream");

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let dataLines: string[] = [];

        const flushEvent = (): void => {
          if (dataLines.length === 0) return;
          const payload = dataLines.join("\n").trim();
          dataLines = [];
          if (!payload || payload === "ping" || payload === "{}") return;
          this.framesReceived++;
          const ev = parseMevShareSsePayload(payload, Date.now());
          if (!ev) {
            this.malformedDropped++;
            return;
          }
          if (this.seenHashes.has(ev.hash)) {
            this.duplicateDropped++;
            return;
          }
          this.seenHashes.add(ev.hash);
          if (this.seenHashes.size > MAX_SEEN_HASHES) {
            const oldest = this.seenHashes.values().next().value;
            if (oldest !== undefined) this.seenHashes.delete(oldest);
          }
          this.hintsReceived++;
          for (const h of this.handlers) {
            try {
              h(ev);
            } catch (err) {
              this.log("warn", `hint handler error: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        };

        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            flushEvent();
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            const rawLine = buffer.slice(0, nl).replace(/\r$/, "");
            buffer = buffer.slice(nl + 1);
            if (rawLine === "") {
              flushEvent();
              continue;
            }
            if (rawLine.startsWith(":")) {
              continue;
            }
            if (rawLine.startsWith("data:")) {
              dataLines.push(rawLine.slice(5).trimStart());
            }
          }
        }
      } catch (err) {
        if (!this.stopped) {
          this.log("warn", `SSE disconnected: ${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        this.connected = false;
        this.abortController = null;
      }

      if (this.stopped) break;
      this.reconnectCount++;
      const delayMs = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.min(6, this.attempt++));
      await new Promise<void>((resolve) => {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          resolve();
        }, delayMs);
        this.reconnectTimer.unref?.();
      });
    }
  }

  metrics(): Record<string, unknown> {
    return {
      connected: this.isConnected(),
      framesReceived: this.framesReceived,
      hintsReceived: this.hintsReceived,
      duplicateDropped: this.duplicateDropped,
      malformedDropped: this.malformedDropped,
      reconnectCount: this.reconnectCount,
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.abortController?.abort(new Error("mev-share collector stopped"));
    this.abortController = null;
    await this.loopPromise?.catch(() => {});
    this.loopPromise = null;
  }
}
