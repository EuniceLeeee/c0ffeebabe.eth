#!/usr/bin/env node
/**
 * Controlled read-only snapshot exporter for `/opt/mev-cloud/manual-live`.
 *
 * Security invariants:
 * - Zero disk writes, zero temp files, zero `chown`/`chmod` when run as root.
 * - When executed as root (uid === 0), source root is hardcoded to `/opt/mev-cloud/manual-live`
 *   and `--live-root` is rejected.
 * - Strict filename allowlist + hard secret/traversal blacklist + physical realpath containment.
 * - Streams JSON (`--probe`) or a POSIX ustar archive (`--export`) strictly to `stdout`;
 *   the unprivileged caller unpacks into its own 0700 run directory.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deserialize, serialize } from "node:v8";

export const DEFAULT_MANUAL_LIVE_ROOT = "/opt/mev-cloud/manual-live";

const POINTER_RE = /^(?:current|previous-[a-zA-Z0-9-]+)\.bin$/;
const CONTINUATION_BIN_RE = /^(?:baseline|seed|historical|delta)-[a-zA-Z0-9.-]+\.bin$/;
const ALLOWED_READY_FILES = new Set([
  "sql-live-input.json",
  "fixed-edge-manifest.json",
  "candidate-instances.ndjson.gz",
  "funding.json",
  "funding-A.ndjson.gz",
  "selected-authority.json",
  "edge-touch-bindings.ndjson.gz",
  "claim-instances.ndjson.gz",
  "claim-manifest.json",
  "claim-touch-bindings.ndjson.gz",
]);
const ALLOWED_ACCEPTANCE_TOP_FILES = new Set([
  "activation.json",
  "protocol-acceptance-receipt.json",
  "claim-bindings.json",
]);
const ALLOWED_CACHE_FILES = new Set([
  "program-bindings-cache.json",
  "sql-topology-cache.json",
]);
const ORDERFLOW_RECORD_VERSION = 1;
const ORDERFLOW_RECORD_BYTES = 48;
const ORDERFLOW_SEGMENT_BLOCKS = 64;
const ORDERFLOW_SEGMENT_RE = /^segment-([0-9]+)\.bin$/;
const FORBIDDEN_NAME_RE =
  /(?:^|\/)(?:\.\.|rpc-private\.json|permit\.json|config\.json|.*\.credential\.json|\.env(?:\..*)?|.*private.*key.*)$/i;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertSafePathSegment(value, label) {
  assert(
    typeof value === "string" &&
      value.length > 0 &&
      !value.includes("\0") &&
      !value.includes("..") &&
      !FORBIDDEN_NAME_RE.test(value),
    `forbidden ${label}: ${String(value)}`,
  );
}

function assertContainedRealFile(rootReal, targetPath) {
  assertSafePathSegment(targetPath, "path");
  const st = lstatSync(targetPath);
  assert(!st.isSymbolicLink() && st.isFile(), `expected physical regular file: ${targetPath}`);
  const real = realpathSync(targetPath);
  assert(
    real === rootReal || real.startsWith(rootReal + sep),
    `path escapes live root: ${targetPath}`,
  );
  const rel = relative(rootReal, real).replace(/\\/g, "/");
  assert(!FORBIDDEN_NAME_RE.test(rel), `forbidden file access blocked: ${rel}`);
  return { real, size: st.size };
}

function assertContainedRealDir(rootReal, targetDir) {
  assertSafePathSegment(targetDir, "dir");
  const real = realpathSync(targetDir);
  const st = lstatSync(real);
  assert(st.isDirectory(), `expected directory: ${targetDir}`);
  assert(
    real === rootReal || real.startsWith(rootReal + sep),
    `directory escapes live root: ${targetDir}`,
  );
  return real;
}

function decodeContinuationFile(rootReal, filePath, expectedDigest = undefined) {
  const { real } = assertContainedRealFile(rootReal, filePath);
  const bytes = readFileSync(real);
  assert(bytes.length > 65 && bytes[64] === 10, `invalid continuation header: ${basename(filePath)}`);
  const expected = bytes.subarray(0, 64).toString("utf8");
  const actual = sha256(bytes.subarray(65));
  assert.equal(actual, expected, `continuation checksum mismatch: ${basename(filePath)}`);
  if (expectedDigest !== undefined) {
    assert.equal(actual, expectedDigest, `continuation digest mismatch: ${basename(filePath)}`);
  }
  return deserialize(bytes.subarray(65));
}

function readReadyMetaFromDir(rootReal, readyDir) {
  try {
    const dirReal = assertContainedRealDir(rootReal, readyDir);
    const inputPath = join(dirReal, "sql-live-input.json");
    if (!existsSync(inputPath)) return null;
    const { real } = assertContainedRealFile(rootReal, inputPath);
    const doc = JSON.parse(readFileSync(real, "utf8"));
    const fromBlock = Number(doc?.swaps?.fromBlock);
    const toBlock = Number(doc?.swaps?.toBlock);
    if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock)) return null;
    return { readyDir: dirReal, readyFromBlock: fromBlock, readyToBlock: toBlock };
  } catch {
    return null;
  }
}

function resolveCurrentReleaseReadyDir(rootReal) {
  const currentLink = join(rootReal, "current");
  if (!existsSync(currentLink)) return null;
  try {
    const relReal = assertContainedRealDir(rootReal, currentLink);
    const inputDir = join(relReal, "runtime-input");
    if (!existsSync(inputDir)) return null;
    return assertContainedRealDir(rootReal, inputDir);
  } catch {
    return null;
  }
}

function resolveEpochReadyMeta(rootReal, envMeta) {
  if (typeof envMeta?.readyDir === "string" && envMeta.readyDir.length > 0) {
    const verified = readReadyMetaFromDir(rootReal, envMeta.readyDir);
    if (verified) return verified;
  }
  const activeReadyDir = resolveCurrentReleaseReadyDir(rootReal);
  if (activeReadyDir) {
    const verified = readReadyMetaFromDir(rootReal, activeReadyDir);
    if (verified) {
      return {
        readyDir: verified.readyDir,
        readyFromBlock: envMeta?.readyFromBlock ?? verified.readyFromBlock,
        readyToBlock: envMeta?.readyToBlock ?? verified.readyToBlock,
      };
    }
  }
  return {
    readyDir: null,
    readyFromBlock: Number.isSafeInteger(envMeta?.readyFromBlock) ? envMeta.readyFromBlock : null,
    readyToBlock: Number.isSafeInteger(envMeta?.readyToBlock) ? envMeta.readyToBlock : null,
  };
}

export function probeLiveContinuationEpochs(liveRoot = DEFAULT_MANUAL_LIVE_ROOT) {
  if (!existsSync(liveRoot)) {
    return { schema: "live-readonly-probe/v1", epochs: [] };
  }
  const rootReal = realpathSync(liveRoot);
  const contDir = join(rootReal, "price-continuation");
  if (!existsSync(contDir)) {
    return { schema: "live-readonly-probe/v1", epochs: [] };
  }
  const contReal = assertContainedRealDir(rootReal, contDir);
  const names = readdirSync(contReal).filter((name) => POINTER_RE.test(name));
  const epochs = [];
  for (const pointerFile of names) {
    const pointerPath = join(contReal, pointerFile);
    let env;
    try {
      env = decodeContinuationFile(rootReal, pointerPath);
    } catch {
      continue;
    }
    const ptr = env?.pointer;
    if (!env || env.version !== 2 || !ptr || ptr.version !== 2 || !ptr.baseline?.file) continue;
    if (!CONTINUATION_BIN_RE.test(ptr.baseline.file)) continue;
    const basePath = join(contReal, ptr.baseline.file);
    if (!existsSync(basePath)) continue;

    let baselineBlock = env.meta?.baselineBlock;
    let headBlock = env.meta?.headBlock;
    if (!Number.isSafeInteger(baselineBlock)) {
      try {
        let baseData = decodeContinuationFile(rootReal, basePath);
        if (ptr.baseline.historical?.file && CONTINUATION_BIN_RE.test(ptr.baseline.historical.file)) {
          const histPath = join(contReal, ptr.baseline.historical.file);
          const { real: histReal } = assertContainedRealFile(rootReal, histPath);
          const histBytes = readFileSync(histReal);
          assert.equal(sha256(histBytes), ptr.baseline.historical.digest, "historical baseline digest mismatch");
          const histObj = deserialize(histBytes);
          baseData = { ...baseData, pricing: histObj.pricing };
        }
        baselineBlock =
          baseData?.pricing?.pricing?.effectiveMids?.source?.number ??
          baseData?.pricing?.pricing?.sourceBlock ??
          baseData?.pricing?.raw?.sourceBlock;
      } catch {
        continue;
      }
    }
    if (!Number.isSafeInteger(headBlock)) {
      if (ptr.head?.file && CONTINUATION_BIN_RE.test(ptr.head.file)) {
        try {
          const headRec = decodeContinuationFile(rootReal, join(contReal, ptr.head.file));
          headBlock = headRec?.delta?.source?.number ?? baselineBlock;
        } catch {
          continue;
        }
      } else {
        headBlock = baselineBlock;
      }
    }
    if (!Number.isSafeInteger(baselineBlock) || !Number.isSafeInteger(headBlock)) continue;
    const readyMeta = resolveEpochReadyMeta(rootReal, env.meta);
    epochs.push({
      pointerFile,
      identity: ptr.identity,
      baselineBlock,
      headBlock,
      headSequence: ptr.head?.sequence ?? 0,
      hasReady: readyMeta.readyDir !== null,
      readyFromBlock: readyMeta.readyFromBlock,
      readyToBlock: readyMeta.readyToBlock,
      rotatedAtMs: Number.isSafeInteger(env.meta?.rotatedAtMs) ? env.meta.rotatedAtMs : null,
    });
  }
  epochs.sort((a, b) => {
    if (a.pointerFile === "current.bin" && b.pointerFile !== "current.bin") return -1;
    if (b.pointerFile === "current.bin" && a.pointerFile !== "current.bin") return 1;
    return b.headBlock - a.headBlock || b.baselineBlock - a.baselineBlock;
  });
  return { schema: "live-readonly-probe/v1", epochs };
}

function buildTarHeader(archivePath, size) {
  const clean = archivePath.replace(/^\/+/, "");
  assert(clean.length > 0 && clean.length <= 255 && !clean.includes(".."), `invalid tar path: ${clean}`);
  let name = clean;
  let prefix = "";
  if (Buffer.byteLength(name) > 100) {
    const slash = name.lastIndexOf("/", 155);
    assert(slash > 0, `tar path exceeds ustar limits: ${clean}`);
    prefix = name.slice(0, slash);
    name = name.slice(slash + 1);
    assert(Buffer.byteLength(name) <= 100 && Buffer.byteLength(prefix) <= 155, `tar path too long: ${clean}`);
  }
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write("0000600\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  const mtimeSec = Math.floor(Date.now() / 1000);
  header.write(mtimeSec.toString(8).padStart(11, "0") + "\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) header.write(prefix, 345, 155, "utf8");
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

async function writeChunk(stream, buf) {
  if (!stream.write(buf)) {
    await new Promise((resolveDrain) => stream.once("drain", resolveDrain));
  }
}

async function writeTarBufferEntry(stream, archivePath, buffer) {
  await writeChunk(stream, buildTarHeader(archivePath, buffer.length));
  await writeChunk(stream, buffer);
  const rem = buffer.length % 512;
  if (rem !== 0) {
    await writeChunk(stream, Buffer.alloc(512 - rem, 0));
  }
}

async function writeTarFileEntry(stream, archivePath, physicalPath, size) {
  await writeChunk(stream, buildTarHeader(archivePath, size));
  const fd = openSync(physicalPath, "r");
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  let totalRead = 0;
  try {
    while (totalRead < size) {
      const toRead = Math.min(chunk.length, size - totalRead);
      const n = readSync(fd, chunk, 0, toRead, null);
      if (n <= 0) break;
      await writeChunk(stream, Buffer.from(chunk.subarray(0, n)));
      totalRead += n;
    }
    assert.equal(totalRead, size, `file size changed while streaming: ${archivePath}`);
  } finally {
    closeSync(fd);
  }
  const rem = size % 512;
  if (rem !== 0) {
    await writeChunk(stream, Buffer.alloc(512 - rem, 0));
  }
}

function collectAllowlistedReleaseEntries(rootReal, readyDirReal) {
  const entries = [];
  const addedTarPaths = new Set();
  const pushFile = (tarPath, fullPath) => {
    if (addedTarPaths.has(tarPath)) return;
    const { real, size } = assertContainedRealFile(rootReal, fullPath);
    addedTarPaths.add(tarPath);
    entries.push({ tarPath, real, size });
  };

  for (const name of readdirSync(readyDirReal).sort()) {
    if (!ALLOWED_READY_FILES.has(name)) continue;
    pushFile(`ready/${name}`, join(readyDirReal, name));
  }

  const releaseRoot = dirname(readyDirReal);
  const acceptanceDir = join(releaseRoot, "acceptance");
  if (existsSync(acceptanceDir)) {
    const accReal = assertContainedRealDir(rootReal, acceptanceDir);
    for (const name of readdirSync(accReal).sort()) {
      if (!ALLOWED_ACCEPTANCE_TOP_FILES.has(name)) continue;
      pushFile(`acceptance/${name}`, join(accReal, name));
    }
    const touchFile = join(accReal, "tables", "touch-bindings", "edge-touch-bindings.ndjson.gz");
    if (existsSync(touchFile)) {
      pushFile("acceptance/tables/touch-bindings/edge-touch-bindings.ndjson.gz", touchFile);
      if (!addedTarPaths.has("ready/edge-touch-bindings.ndjson.gz")) {
        pushFile("ready/edge-touch-bindings.ndjson.gz", touchFile);
      }
    }
    const claimTouchFile = join(accReal, "tables", "touch-bindings", "claim-touch-bindings.ndjson.gz");
    if (existsSync(claimTouchFile)) {
      pushFile("acceptance/tables/touch-bindings/claim-touch-bindings.ndjson.gz", claimTouchFile);
      if (!addedTarPaths.has("ready/claim-touch-bindings.ndjson.gz")) {
        pushFile("ready/claim-touch-bindings.ndjson.gz", claimTouchFile);
      }
    }
    const progDir = join(accReal, "program-bindings");
    if (existsSync(progDir)) {
      const progReal = assertContainedRealDir(rootReal, progDir);
      const walkProg = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        )) {
          if (entry.name.includes("..")) continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            walkProg(full);
          } else if (entry.isFile() && /\.(?:json|ndjson\.gz)$/.test(entry.name)) {
            const rel = relative(progReal, full).replace(/\\/g, "/");
            pushFile(`acceptance/program-bindings/${rel}`, full);
          }
        }
      };
      walkProg(progReal);
    }
  }
  return entries;
}

function collectLatestRunCacheEntries(rootReal) {
  const runsDir = join(rootReal, "runs");
  if (!existsSync(runsDir)) return [];
  let runsReal;
  try {
    runsReal = assertContainedRealDir(rootReal, runsDir);
  } catch {
    return [];
  }
  const runDirs = readdirSync(runsReal, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^live-[a-zA-Z0-9._-]+$/.test(d.name))
    .map((d) => d.name)
    .sort()
    .reverse();
  const entries = [];
  const found = new Set();
  for (const name of runDirs.slice(0, 6)) {
    const dirPath = join(runsReal, name);
    for (const cacheFile of ALLOWED_CACHE_FILES) {
      if (found.has(cacheFile)) continue;
      const full = join(dirPath, cacheFile);
      if (!existsSync(full)) continue;
      try {
        const { real, size } = assertContainedRealFile(rootReal, full);
        found.add(cacheFile);
        entries.push({ tarPath: `caches/${cacheFile}`, real, size });
      } catch {
        // Skip unreadable or non-regular files.
      }
    }
    if (found.size === ALLOWED_CACHE_FILES.size) break;
  }
  return entries;
}

function buildOrderflowAllowedHeadBlocks(anchorBlock, orderflowTargetBlocks) {
  const allowed = new Set();
  if (Array.isArray(orderflowTargetBlocks) && orderflowTargetBlocks.length > 0) {
    for (const blk of orderflowTargetBlocks) {
      if (!Number.isSafeInteger(blk) || blk <= 0) continue;
      if (blk > 2) allowed.add(blk - 2);
      if (blk > 1) allowed.add(blk - 1);
      allowed.add(blk);
    }
    return allowed;
  }
  // Default 2-block lookback window covering both anchor=N-1 (backrun/prefix) and anchor=N-2 (blockscan).
  for (let b = Math.max(1, anchorBlock - 1); b <= anchorBlock + 2; b++) {
    allowed.add(b);
  }
  return allowed;
}

function collectFilteredOrderflowWindow(rootReal, anchorBlock, orderflowTargetBlocks) {
  const journalDir = join(rootReal, "orderflow-journal");
  if (!existsSync(journalDir)) return null;
  let journalReal;
  try {
    journalReal = assertContainedRealDir(rootReal, journalDir);
  } catch {
    return null;
  }

  const allowedHeadBlocks = buildOrderflowAllowedHeadBlocks(anchorBlock, orderflowTargetBlocks);
  if (allowedHeadBlocks.size === 0) {
    return { buffer: Buffer.alloc(0), recordCount: 0 };
  }

  const neededSegBases = new Set();
  for (const blk of allowedHeadBlocks) {
    neededSegBases.add(Math.floor(blk / ORDERFLOW_SEGMENT_BLOCKS) * ORDERFLOW_SEGMENT_BLOCKS);
  }

  const sortedSegBases = [...neededSegBases].sort((a, b) => a - b);
  const slices = [];
  for (const segBase of sortedSegBases) {
    const fileName = `segment-${segBase}.bin`;
    assert(ORDERFLOW_SEGMENT_RE.test(fileName), `invalid orderflow segment name: ${fileName}`);
    const segPath = join(journalReal, fileName);
    if (!existsSync(segPath)) continue;
    let info;
    try {
      info = assertContainedRealFile(rootReal, segPath);
    } catch {
      continue;
    }
    const fullLen = Math.floor(info.size / ORDERFLOW_RECORD_BYTES) * ORDERFLOW_RECORD_BYTES;
    if (fullLen <= 0) continue;
    const raw = readFileSync(info.real);
    const limit = Math.min(fullLen, Math.floor(raw.length / ORDERFLOW_RECORD_BYTES) * ORDERFLOW_RECORD_BYTES);
    for (let off = 0; off < limit; off += ORDERFLOW_RECORD_BYTES) {
      if (raw[off] !== ORDERFLOW_RECORD_VERSION) continue;
      const headBlk = raw.readUInt32BE(off + 4);
      if (allowedHeadBlocks.has(headBlk)) {
        slices.push(Buffer.from(raw.subarray(off, off + ORDERFLOW_RECORD_BYTES)));
      }
    }
  }

  return {
    buffer: slices.length > 0 ? Buffer.concat(slices) : Buffer.alloc(0),
    recordCount: slices.length,
  };
}

/**
 * Stream a rewound read-only snapshot tar archive to `outStream` (stdout).
 * Selects the last committed delta with `delta.source.number <= anchorBlock` (merged-delta safe).
 */
export async function exportLiveSnapshotTarToStream({
  liveRoot = DEFAULT_MANUAL_LIVE_ROOT,
  pointerFile,
  anchorBlock,
  includeReady = true,
  orderflowTargetBlocks = null,
  outStream = process.stdout,
}) {
  assert(
    typeof pointerFile === "string" && POINTER_RE.test(pointerFile),
    `invalid --pointer: ${String(pointerFile)}`,
  );
  assert(
    Number.isSafeInteger(anchorBlock) && anchorBlock > 0,
    `invalid --anchor-block: ${String(anchorBlock)}`,
  );

  const rootReal = realpathSync(liveRoot);
  const contReal = assertContainedRealDir(rootReal, join(rootReal, "price-continuation"));
  const pointerPath = join(contReal, pointerFile);
  const env = decodeContinuationFile(rootReal, pointerPath);
  assert(env?.version === 2 && env.pointer?.version === 2, `empty or invalid pointer: ${pointerFile}`);
  const ptr = env.pointer;
  assert(
    typeof ptr.baseline?.file === "string" && CONTINUATION_BIN_RE.test(ptr.baseline.file),
    "invalid baseline file in pointer",
  );

  const baselinePath = join(contReal, ptr.baseline.file);
  const baselineInfo = assertContainedRealFile(rootReal, baselinePath);
  let baseData = decodeContinuationFile(rootReal, baselinePath, ptr.baseline.digest);
  let historicalInfo = null;
  if (ptr.baseline.historical?.file) {
    assert(CONTINUATION_BIN_RE.test(ptr.baseline.historical.file), "invalid historical baseline filename");
    const histPath = join(contReal, ptr.baseline.historical.file);
    historicalInfo = {
      name: ptr.baseline.historical.file,
      ...assertContainedRealFile(rootReal, histPath),
    };
    const histBytes = readFileSync(historicalInfo.real);
    assert.equal(sha256(histBytes), ptr.baseline.historical.digest, "historical baseline digest mismatch");
    const histObj = deserialize(histBytes);
    baseData = { ...baseData, pricing: histObj.pricing };
  }
  const baselineBlock =
    baseData?.pricing?.pricing?.effectiveMids?.source?.number ??
    baseData?.pricing?.pricing?.sourceBlock ??
    baseData?.pricing?.raw?.sourceBlock;
  assert(
    Number.isSafeInteger(baselineBlock) && baselineBlock <= anchorBlock,
    `continuation baselineBlock (${baselineBlock}) is ahead of anchorBlock (${anchorBlock})`,
  );

  // Walk delta chain backwards to find the latest delta whose source.number <= anchorBlock.
  // Because merged/deferred deltas can span multiple blocks (e.g. 100 -> 105), we select the
  // last delta with source.number <= anchorBlock (e.g. 100) so the runtime cleanly catches up 100 -> 103.
  const fullChainDesc = [];
  let head = ptr.head;
  const seen = new Set();
  while (head) {
    assert(
      typeof head.file === "string" && CONTINUATION_BIN_RE.test(head.file) && !seen.has(head.file),
      `invalid delta reference: ${String(head.file)}`,
    );
    seen.add(head.file);
    const deltaPath = join(contReal, head.file);
    const info = assertContainedRealFile(rootReal, deltaPath);
    const rec = decodeContinuationFile(rootReal, deltaPath, head.digest);
    const recBlock = rec?.delta?.source?.number;
    assert(Number.isSafeInteger(recBlock), `delta missing source.number: ${head.file}`);
    fullChainDesc.push({ ref: head, info, recBlock });
    head = rec.previous ?? null;
  }

  const selectedChainDesc = [];
  let foundCut = false;
  for (const item of fullChainDesc) {
    if (!foundCut) {
      if (item.recBlock <= anchorBlock) {
        foundCut = true;
        selectedChainDesc.push(item);
      }
    } else {
      selectedChainDesc.push(item);
    }
  }
  const selectedHead = selectedChainDesc.length > 0 ? selectedChainDesc[0].ref : null;
  const selectedHeadBlock =
    selectedChainDesc.length > 0 ? selectedChainDesc[0].recBlock : baselineBlock;
  const readyMeta = resolveEpochReadyMeta(rootReal, env.meta);

  const rewoundPayload = serialize({
    version: 2,
    pointer: {
      version: 2,
      identity: ptr.identity,
      baseline: ptr.baseline,
      head: selectedHead,
    },
    meta: {
      readyDir: null,
      readyFromBlock: readyMeta.readyFromBlock,
      readyToBlock: readyMeta.readyToBlock,
      baselineBlock,
      headBlock: selectedHeadBlock,
    },
  });
  const rewoundCurrentBytes = Buffer.concat([
    Buffer.from(sha256(rewoundPayload) + "\n", "utf8"),
    rewoundPayload,
  ]);

  const orderflowWindow = collectFilteredOrderflowWindow(rootReal, anchorBlock, orderflowTargetBlocks);

  const manifest = {
    schema: "live-readonly-export/v1",
    pointerFile,
    identity: ptr.identity,
    baselineBlock,
    selectedHeadBlock,
    anchorBlock,
    deltaCount: selectedChainDesc.length,
    readyFromBlock: readyMeta.readyFromBlock,
    readyToBlock: readyMeta.readyToBlock,
    hasOrderflow: orderflowWindow !== null,
    orderflowRecordCount: orderflowWindow ? orderflowWindow.recordCount : 0,
  };
  await writeTarBufferEntry(
    outStream,
    "export-manifest.json",
    Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8"),
  );
  await writeTarBufferEntry(outStream, "continuation/current.bin", rewoundCurrentBytes);
  await writeTarFileEntry(
    outStream,
    `continuation/${ptr.baseline.file}`,
    baselineInfo.real,
    baselineInfo.size,
  );
  if (historicalInfo) {
    await writeTarFileEntry(
      outStream,
      `continuation/${historicalInfo.name}`,
      historicalInfo.real,
      historicalInfo.size,
    );
  }
  for (const item of [...selectedChainDesc].reverse()) {
    await writeTarFileEntry(
      outStream,
      `continuation/${item.ref.file}`,
      item.info.real,
      item.info.size,
    );
  }
  if (orderflowWindow !== null) {
    await writeTarBufferEntry(outStream, "orderflow/window.bin", orderflowWindow.buffer);
  }

  if (includeReady && readyMeta.readyDir) {
    for (const entry of collectAllowlistedReleaseEntries(rootReal, readyMeta.readyDir)) {
      await writeTarFileEntry(outStream, entry.tarPath, entry.real, entry.size);
    }
  }
  for (const entry of collectLatestRunCacheEntries(rootReal)) {
    await writeTarFileEntry(outStream, entry.tarPath, entry.real, entry.size);
  }

  // Standard 1024-byte zero EOF trailer for tar archives.
  await writeChunk(outStream, Buffer.alloc(1024, 0));
  return manifest;
}

function parseCliArgs(argv) {
  let action = null;
  let pointerFile = null;
  let anchorBlock = null;
  let includeReady = true;
  let orderflowTargetBlocks = null;
  let liveRootOverride = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--probe") {
      assert(action === null, "specify exactly one of --probe or --export");
      action = "probe";
    } else if (arg === "--export") {
      assert(action === null, "specify exactly one of --probe or --export");
      action = "export";
    } else if (arg === "--pointer") {
      pointerFile = argv[++i] ?? "";
    } else if (arg === "--anchor-block") {
      const raw = argv[++i] ?? "";
      assert(/^[1-9][0-9]*$/.test(raw), `invalid --anchor-block: ${raw}`);
      anchorBlock = Number(raw);
    } else if (arg === "--include-ready") {
      const raw = argv[++i] ?? "";
      assert(raw === "0" || raw === "1", `invalid --include-ready: ${raw}`);
      includeReady = raw === "1";
    } else if (arg === "--orderflow-target-blocks") {
      const raw = argv[++i] ?? "";
      assert(raw.length > 0 && raw.length <= 16_384, "invalid --orderflow-target-blocks");
      const parts = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
      assert(parts.length > 0 && parts.length <= 1_000, "--orderflow-target-blocks count must be in [1, 1000]");
      orderflowTargetBlocks = parts.map((p) => {
        assert(/^[1-9][0-9]*$/.test(p), `invalid block in --orderflow-target-blocks: ${p}`);
        return Number(p);
      });
    } else if (arg === "--live-root") {
      assert(
        typeof process.getuid === "function" && process.getuid() !== 0,
        "--live-root is forbidden when running as root",
      );
      liveRootOverride = argv[++i] ?? "";
      assert(isAbsolute(liveRootOverride), "--live-root must be absolute");
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  assert(action !== null, "specify --probe or --export");
  return {
    action,
    pointerFile,
    anchorBlock,
    includeReady,
    orderflowTargetBlocks,
    liveRoot: liveRootOverride ?? DEFAULT_MANUAL_LIVE_ROOT,
  };
}

async function runCli(argv) {
  const opts = parseCliArgs(argv);
  if (opts.action === "probe") {
    const result = probeLiveContinuationEpochs(opts.liveRoot);
    process.stdout.write(JSON.stringify(result) + "\n");
    return;
  }
  await exportLiveSnapshotTarToStream({
    liveRoot: opts.liveRoot,
    pointerFile: opts.pointerFile,
    anchorBlock: opts.anchorBlock,
    includeReady: opts.includeReady,
    orderflowTargetBlocks: opts.orderflowTargetBlocks,
    outStream: process.stdout,
  });
}

if (
  process.argv[1] &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
) {
  runCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(
      `[export-live-readonly-snapshot] error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
