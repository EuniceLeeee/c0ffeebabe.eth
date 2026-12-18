import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createWriteStream, existsSync, readFileSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { CONTINUATION_RETAIN_WINDOW_BLOCKS } from "../blockscan-live-continuation.js";
import { resolveReadyCompanionArtifacts } from "../production-startup-package.mjs";

const execFileAsync = promisify(execFile);

export const DEFAULT_LIVE_SNAPSHOT_EXPORTER_PATH = "/usr/local/libexec/mev-export-live-snapshot";

const POINTER_FILE_RE = /^(?:current|previous-[a-zA-Z0-9-]+)\.bin$/;
const FORBIDDEN_TAR_ENTRY_RE =
  /(?:^|\/)(?:\.\.|rpc-private\.json|permit\.json|config\.json|.*\.credential\.json|\.env(?:\..*)?|.*private.*key.*)$/i;

export interface LiveEpochProbeEntry {
  readonly pointerFile: string;
  readonly identity: string;
  readonly baselineBlock: number;
  readonly headBlock: number;
  readonly headSequence: number;
  readonly hasReady: boolean;
  readonly readyFromBlock: number | null;
  readonly readyToBlock: number | null;
  readonly rotatedAtMs: number | null;
}

export interface LiveEpochProbeResult {
  readonly available: boolean;
  readonly epochs: readonly LiveEpochProbeEntry[];
  readonly error: string | null;
}

export interface LiveEpochSelectionResult {
  readonly matched: LiveEpochProbeEntry | null;
  readonly reason:
    | "matched"
    | "no-live-epochs"
    | "l0-identity-mismatch"
    | "out-of-range"
    | "causal-ready-future"
    | "missing-ready";
  readonly catchupBlocks: number | null;
  readonly l0MatchedCount: number;
  readonly rangeMatchedCount: number;
}

export interface LiveSnapshotExportManifest {
  readonly schema: "live-readonly-export/v1";
  readonly pointerFile: string;
  readonly identity: string;
  readonly baselineBlock: number;
  readonly selectedHeadBlock: number;
  readonly anchorBlock: number;
  readonly deltaCount: number;
  readonly readyFromBlock: number | null;
  readonly readyToBlock: number | null;
  readonly hasOrderflow?: boolean;
  readonly orderflowRecordCount?: number;
}

export interface LiveSnapshotAcceptanceEnv {
  readonly acceptanceRoot: string;
  readonly receiptPath: string;
  readonly touchBindingsPath?: string;
  readonly touchBindingsSha256?: string;
}

export interface UnpackedLiveSnapshot {
  readonly manifest: LiveSnapshotExportManifest;
  readonly rootDir: string;
  readonly readyDir: string | null;
  readonly stateDir: string;
  readonly continuationDir: string;
  readonly staticBindingsDir: string;
  readonly acceptanceDir: string | null;
  readonly orderflowWindowPath: string | null;
  readonly acceptanceEnv: LiveSnapshotAcceptanceEnv | null;
  readonly extractedFiles: readonly string[];
}

export interface LiveSnapshotExporterOptions {
  readonly exporterPath?: string;
  /** Test-only override for non-root fixtures; never used when running as root. */
  readonly liveRoot?: string;
  readonly useSudo?: boolean;
}

function buildExporterCommand(
  args: readonly string[],
  options: LiveSnapshotExporterOptions = {},
): { readonly cmd: string; readonly argv: string[] } {
  const exporterPath =
    options.exporterPath ??
    process.env.MEV_LIVE_SNAPSHOT_EXPORTER_PATH ??
    DEFAULT_LIVE_SNAPSHOT_EXPORTER_PATH;
  const fullArgs = [...args];
  if (options.liveRoot) {
    fullArgs.push("--live-root", options.liveRoot);
  }
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const shouldUseSudo =
    options.useSudo !== undefined
      ? options.useSudo
      : !isRoot && !options.liveRoot && exporterPath === DEFAULT_LIVE_SNAPSHOT_EXPORTER_PATH;
  if (shouldUseSudo) {
    return { cmd: "sudo", argv: ["-n", exporterPath, ...fullArgs] };
  }
  if (exporterPath.endsWith(".mjs") || exporterPath.endsWith(".js")) {
    return { cmd: process.execPath, argv: [exporterPath, ...fullArgs] };
  }
  return { cmd: exporterPath, argv: fullArgs };
}

function selectEpochFromCandidates(
  candidates: readonly LiveEpochProbeEntry[],
  criteria: {
    readonly txBlock: number;
    readonly anchorBlock: number;
    readonly hasExplicitReadyDir: boolean;
    readonly strictCutoff: boolean;
    readonly maxCatchupBlocks?: number;
  },
  l0MatchedCount: number,
): LiveEpochSelectionResult {
  const maxCatchup = criteria.maxCatchupBlocks ?? CONTINUATION_RETAIN_WINDOW_BLOCKS;
  const rangeMatched = candidates.filter(
    (e) =>
      e.baselineBlock <= criteria.anchorBlock &&
      criteria.anchorBlock <= e.headBlock + maxCatchup,
  );
  if (rangeMatched.length === 0) {
    return {
      matched: null,
      reason: "out-of-range",
      catchupBlocks: null,
      l0MatchedCount,
      rangeMatchedCount: 0,
    };
  }

  let eligible = rangeMatched;
  if (!criteria.hasExplicitReadyDir) {
    const withReady = rangeMatched.filter((e) => e.hasReady && e.readyToBlock !== null);
    if (withReady.length === 0) {
      return {
        matched: null,
        reason: "missing-ready",
        catchupBlocks: null,
        l0MatchedCount,
        rangeMatchedCount: rangeMatched.length,
      };
    }
    const maxCausalReadyToBlock = criteria.strictCutoff
      ? criteria.anchorBlock
      : criteria.txBlock;
    const causal = withReady.filter((e) => e.readyToBlock! <= maxCausalReadyToBlock);
    if (causal.length === 0) {
      return {
        matched: null,
        reason: "causal-ready-future",
        catchupBlocks: null,
        l0MatchedCount,
        rangeMatchedCount: rangeMatched.length,
      };
    }
    eligible = causal;
  }

  const sorted = [...eligible].sort((a, b) => {
    const aCatchup = Math.max(0, criteria.anchorBlock - a.headBlock);
    const bCatchup = Math.max(0, criteria.anchorBlock - b.headBlock);
    if (aCatchup !== bCatchup) return aCatchup - bCatchup;
    // Prefer epochs with smaller replay distance from baseline, then newer readyToBlock, then current.bin.
    const aReplaySpan = criteria.anchorBlock - a.baselineBlock;
    const bReplaySpan = criteria.anchorBlock - b.baselineBlock;
    if (aReplaySpan !== bReplaySpan) return aReplaySpan - bReplaySpan;
    const aReady = a.readyToBlock ?? -1;
    const bReady = b.readyToBlock ?? -1;
    if (aReady !== bReady) return bReady - aReady;
    if (a.pointerFile === "current.bin" && b.pointerFile !== "current.bin") return -1;
    if (b.pointerFile === "current.bin" && a.pointerFile !== "current.bin") return 1;
    return b.headBlock - a.headBlock;
  });
  const best = sorted[0]!;
  return {
    matched: best,
    reason: "matched",
    catchupBlocks: Math.max(0, criteria.anchorBlock - best.headBlock),
    l0MatchedCount,
    rangeMatchedCount: rangeMatched.length,
  };
}

export function selectBestLiveEpoch(
  epochs: readonly LiveEpochProbeEntry[],
  criteria: {
    readonly expectedEngineIdentity: string;
    readonly txBlock: number;
    readonly anchorBlock: number;
    readonly hasExplicitReadyDir: boolean;
    readonly strictCutoff: boolean;
    readonly maxCatchupBlocks?: number;
  },
): LiveEpochSelectionResult {
  if (epochs.length === 0) {
    return {
      matched: null,
      reason: "no-live-epochs",
      catchupBlocks: null,
      l0MatchedCount: 0,
      rangeMatchedCount: 0,
    };
  }
  const l0Matched = epochs.filter((e) => e.identity === criteria.expectedEngineIdentity);
  if (l0Matched.length === 0) {
    return {
      matched: null,
      reason: "l0-identity-mismatch",
      catchupBlocks: null,
      l0MatchedCount: 0,
      rangeMatchedCount: 0,
    };
  }
  return selectEpochFromCandidates(l0Matched, criteria, l0Matched.length);
}

/**
 * Selects a live snapshot epoch solely for its sealed Ready edge table + touch bindings
 * (ignoring L0 identity so newer workspace code can cold-warm prices on the exact same
 * live edge universe instead of falling back to a narrower 7,200-block Parquet Ready).
 * Callers MUST NOT reuse `unpacked.stateDir` / `current.bin` from an L0-mismatched epoch.
 */
export function selectBestLiveReadyEpoch(
  epochs: readonly LiveEpochProbeEntry[],
  criteria: {
    readonly txBlock: number;
    readonly anchorBlock: number;
    readonly strictCutoff: boolean;
    readonly maxCatchupBlocks?: number;
  },
): LiveEpochSelectionResult {
  if (epochs.length === 0) {
    return {
      matched: null,
      reason: "no-live-epochs",
      catchupBlocks: null,
      l0MatchedCount: 0,
      rangeMatchedCount: 0,
    };
  }
  return selectEpochFromCandidates(
    epochs,
    { ...criteria, hasExplicitReadyDir: false },
    0,
  );
}

export async function probeLiveSnapshotEpochs(
  options: LiveSnapshotExporterOptions = {},
): Promise<LiveEpochProbeResult> {
  const exporterPath =
    options.exporterPath ??
    process.env.MEV_LIVE_SNAPSHOT_EXPORTER_PATH ??
    DEFAULT_LIVE_SNAPSHOT_EXPORTER_PATH;
  if (!existsSync(exporterPath)) {
    return {
      available: false,
      epochs: [],
      error: `exporter not installed at ${exporterPath}`,
    };
  }
  const { cmd, argv } = buildExporterCommand(["--probe"], options);
  try {
    const { stdout } = await execFileAsync(cmd, argv, {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as {
      readonly schema?: string;
      readonly epochs?: readonly LiveEpochProbeEntry[];
    };
    assert.equal(parsed?.schema, "live-readonly-probe/v1", "unexpected probe schema");
    assert(Array.isArray(parsed.epochs), "probe epochs must be an array");
    return {
      available: true,
      epochs: parsed.epochs,
      error: null,
    };
  } catch (err) {
    return {
      available: false,
      epochs: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function parseOctalField(header: Buffer, offset: number, length: number): number {
  const raw = header
    .subarray(offset, offset + length)
    .toString("ascii")
    .replace(/\0.*$/, "")
    .trim();
  if (!raw) return 0;
  assert(/^[0-7]+$/.test(raw), `invalid tar octal field: ${raw}`);
  return parseInt(raw, 8);
}

function mapExportedTarPathToDestination(
  tarPath: string,
  targetDir: string,
): {
  readonly destPath: string;
  readonly bucket:
    | "manifest"
    | "continuation"
    | "orderflow"
    | "cache"
    | "ready"
    | "static-bindings"
    | "acceptance";
} {
  assert(
    typeof tarPath === "string" &&
      tarPath.length > 0 &&
      !tarPath.includes("\0") &&
      !isAbsolute(tarPath) &&
      !tarPath.startsWith("/") &&
      !FORBIDDEN_TAR_ENTRY_RE.test(tarPath),
    `forbidden tar archive entry: ${tarPath}`,
  );
  const norm = normalize(tarPath).replace(/\\/g, "/");
  assert(!norm.startsWith("../") && norm !== "..", `tar entry escapes destination: ${tarPath}`);

  let destPath: string;
  let bucket:
    | "manifest"
    | "continuation"
    | "orderflow"
    | "cache"
    | "ready"
    | "static-bindings"
    | "acceptance";
  if (norm === "export-manifest.json") {
    destPath = join(targetDir, "export-manifest.json");
    bucket = "manifest";
  } else if (norm.startsWith("continuation/")) {
    const file = norm.slice("continuation/".length);
    assert(!file.includes("/") && /^[a-zA-Z0-9.-]+\.bin$/.test(file), `invalid continuation entry: ${norm}`);
    destPath = join(targetDir, "state", "continuation", file);
    bucket = "continuation";
  } else if (norm === "orderflow/window.bin") {
    destPath = join(targetDir, "state", "orderflow", "window.bin");
    bucket = "orderflow";
  } else if (norm === "caches/program-bindings-cache.json") {
    destPath = join(targetDir, "state", "program-bindings.json");
    bucket = "cache";
  } else if (norm === "caches/sql-topology-cache.json") {
    destPath = join(targetDir, "state", "sql-topology-cache.json");
    bucket = "cache";
  } else if (norm.startsWith("ready/")) {
    const rel = norm.slice("ready/".length);
    assert(!rel.includes("/"), `nested ready entry not allowed: ${norm}`);
    destPath = join(targetDir, "ready", rel);
    bucket = "ready";
  } else if (norm.startsWith("acceptance/program-bindings/")) {
    const rel = norm.slice("acceptance/program-bindings/".length);
    destPath = join(targetDir, "state", "static-program-bindings", rel);
    bucket = "static-bindings";
  } else if (norm.startsWith("acceptance/")) {
    const rel = norm.slice("acceptance/".length);
    destPath = join(targetDir, "acceptance", rel);
    bucket = "acceptance";
  } else {
    throw new Error(`unexpected tar archive entry outside allowlist: ${norm}`);
  }

  const rootAbs = resolve(targetDir);
  const destAbs = resolve(destPath);
  assert(
    destAbs.startsWith(rootAbs + "/"),
    `resolved tar path escapes targetDir: ${destAbs}`,
  );
  return { destPath: destAbs, bucket };
}

/**
 * Stream-extract a POSIX ustar archive produced by `export-live-readonly-snapshot.mjs`
 * straight to disk under `targetDir` with strict 0700/0600 permissions and zero full-archive RAM buffering.
 */
export async function extractLiveSnapshotTarStream(
  readable: Readable,
  targetDir: string,
): Promise<{
  readonly extractedFiles: string[];
  readonly hasReady: boolean;
  readonly hasAcceptance: boolean;
  readonly hasOrderflow: boolean;
}> {
  await mkdir(join(targetDir, "state", "continuation"), { recursive: true, mode: 0o700 });
  await mkdir(join(targetDir, "state", "static-program-bindings"), { recursive: true, mode: 0o700 });

  const extractedFiles: string[] = [];
  let hasReady = false;
  let hasAcceptance = false;
  let hasOrderflow = false;
  const createdDirs = new Set<string>([
    resolve(targetDir),
    resolve(join(targetDir, "state")),
    resolve(join(targetDir, "state", "continuation")),
    resolve(join(targetDir, "state", "static-program-bindings")),
  ]);

  let mode: "header" | "file" | "pad" | "eof" = "header";
  let headerBuf = Buffer.alloc(0);
  let remainingFileBytes = 0;
  let remainingPadBytes = 0;
  let activeStream: ReturnType<typeof createWriteStream> | null = null;
  let activeFilePath: string | null = null;

  const writeStreamChunk = async (ws: ReturnType<typeof createWriteStream>, slice: Buffer) => {
    if (!ws.write(slice)) {
      await new Promise<void>((res, rej) => {
        const onDrain = () => {
          ws.off("error", onErr);
          res();
        };
        const onErr = (err: Error) => {
          ws.off("drain", onDrain);
          rej(err);
        };
        ws.once("drain", onDrain);
        ws.once("error", onErr);
      });
    }
  };

  const closeActiveStream = async () => {
    if (!activeStream) return;
    const ws = activeStream;
    const fp = activeFilePath!;
    activeStream = null;
    activeFilePath = null;
    await new Promise<void>((res, rej) => {
      ws.once("finish", res);
      ws.once("error", rej);
      ws.end();
    });
    await chmod(fp, 0o600);
  };

  try {
    for await (const rawChunk of readable) {
      let chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      let offset = 0;
      while (offset < chunk.length) {
        if (mode === "eof") {
          offset = chunk.length;
          break;
        }
        if (mode === "header") {
          const need = 512 - headerBuf.length;
          const take = Math.min(need, chunk.length - offset);
          headerBuf =
            headerBuf.length === 0
              ? Buffer.from(chunk.subarray(offset, offset + take))
              : Buffer.concat([headerBuf, chunk.subarray(offset, offset + take)]);
          offset += take;
          if (headerBuf.length < 512) continue;

          // Check all-zero EOF block.
          let allZero = true;
          for (let i = 0; i < 512; i++) {
            if (headerBuf[i] !== 0) {
              allZero = false;
              break;
            }
          }
          if (allZero) {
            mode = "eof";
            headerBuf = Buffer.alloc(0);
            continue;
          }

          // Verify header checksum.
          const storedChecksum = parseOctalField(headerBuf, 148, 8);
          let computed = 0;
          for (let i = 0; i < 512; i++) {
            computed += i >= 148 && i < 156 ? 0x20 : headerBuf[i]!;
          }
          assert.equal(computed, storedChecksum, "tar header checksum mismatch");

          const typeFlag = headerBuf.subarray(156, 157).toString("ascii");
          assert(
            typeFlag === "0" || typeFlag === "\0",
            `unsupported tar entry type (symlinks/devices forbidden): ${JSON.stringify(typeFlag)}`,
          );

          const namePart = headerBuf.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
          const prefixPart = headerBuf.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
          const tarPath = prefixPart ? `${prefixPart}/${namePart}` : namePart;
          const fileSize = parseOctalField(headerBuf, 124, 12);
          headerBuf = Buffer.alloc(0);

          const mapped = mapExportedTarPathToDestination(tarPath, targetDir);
          if (mapped.bucket === "ready") hasReady = true;
          if (mapped.bucket === "acceptance") hasAcceptance = true;
          if (mapped.bucket === "orderflow") hasOrderflow = true;
          const parent = dirname(mapped.destPath);
          if (!createdDirs.has(parent)) {
            await mkdir(parent, { recursive: true, mode: 0o700 });
            createdDirs.add(parent);
          }

          activeFilePath = mapped.destPath;
          activeStream = createWriteStream(mapped.destPath, { mode: 0o600 });
          extractedFiles.push(tarPath);
          remainingFileBytes = fileSize;
          remainingPadBytes = (512 - (fileSize % 512)) % 512;

          if (remainingFileBytes === 0) {
            await closeActiveStream();
            mode = "header";
          } else {
            mode = "file";
          }
        } else if (mode === "file") {
          const take = Math.min(remainingFileBytes, chunk.length - offset);
          await writeStreamChunk(activeStream!, chunk.subarray(offset, offset + take));
          offset += take;
          remainingFileBytes -= take;
          if (remainingFileBytes === 0) {
            await closeActiveStream();
            mode = remainingPadBytes > 0 ? "pad" : "header";
          }
        } else if (mode === "pad") {
          const take = Math.min(remainingPadBytes, chunk.length - offset);
          offset += take;
          remainingPadBytes -= take;
          if (remainingPadBytes === 0) {
            mode = "header";
          }
        }
      }
    }
    assert(mode === "eof" || (mode === "header" && headerBuf.length === 0), "truncated tar stream");
  } finally {
    if (activeStream) {
      activeStream.destroy();
    }
  }

  return { extractedFiles, hasReady, hasAcceptance, hasOrderflow };
}

export function resolveUnpackedSnapshotAcceptanceEnv(
  acceptanceDir: string | null | undefined,
  readyDir?: string | null,
): LiveSnapshotAcceptanceEnv | null {
  if (!acceptanceDir) return null;
  const absAcc = resolve(acceptanceDir);
  const artifacts = resolveReadyCompanionArtifacts({
    readyDir: readyDir ?? null,
    acceptanceDir: absAcc,
  });
  const receiptPath = artifacts.receiptPath ?? join(absAcc, "protocol-acceptance-receipt.json");
  if (!existsSync(receiptPath)) return null;

  const touchBindingsPath = artifacts.edgeTouchBindingsPath ?? undefined;
  const touchBindingsSha256 = artifacts.expectedTouchBindingsSha256 ?? undefined;

  return Object.freeze({
    acceptanceRoot: absAcc,
    receiptPath,
    ...(touchBindingsPath && touchBindingsSha256
      ? { touchBindingsPath, touchBindingsSha256 }
      : {}),
  });
}

export function applyLiveSnapshotAcceptanceEnv(
  env: NodeJS.ProcessEnv,
  acceptanceEnv: LiveSnapshotAcceptanceEnv | null | undefined,
): void {
  if (!acceptanceEnv) return;
  // Bind receipt-verified touch-bindings SHA & path for sql-live-intake enforce mode,
  // while intentionally leaving SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH unset in dry-run
  // replay so newly authored working-tree families are not rejected by launch-readiness gate.
  if (acceptanceEnv.touchBindingsPath && acceptanceEnv.touchBindingsSha256) {
    env.SEARCHER_TOUCH_BINDINGS_PATH = acceptanceEnv.touchBindingsPath;
    env.SEARCHER_TOUCH_BINDINGS_SHA256 = acceptanceEnv.touchBindingsSha256;
  }
}

export async function exportAndUnpackLiveSnapshot(input: {
  readonly pointerFile: string;
  readonly anchorBlock: number;
  readonly includeReady: boolean;
  readonly targetDir: string;
  readonly orderflowTargetBlocks?: readonly number[];
  readonly exporterOptions?: LiveSnapshotExporterOptions;
}): Promise<UnpackedLiveSnapshot> {
  assert(POINTER_FILE_RE.test(input.pointerFile), `invalid pointerFile: ${input.pointerFile}`);
  assert(
    Number.isSafeInteger(input.anchorBlock) && input.anchorBlock > 0,
    `invalid anchorBlock: ${input.anchorBlock}`,
  );
  await mkdir(input.targetDir, { recursive: true, mode: 0o700 });

  const exporterArgs = [
    "--export",
    "--pointer",
    input.pointerFile,
    "--anchor-block",
    String(input.anchorBlock),
    "--include-ready",
    input.includeReady ? "1" : "0",
  ];
  if (input.orderflowTargetBlocks && input.orderflowTargetBlocks.length > 0) {
    const cleanBlocks = [...new Set(input.orderflowTargetBlocks)]
      .filter((b) => Number.isSafeInteger(b) && b > 0)
      .sort((a, b) => a - b);
    if (cleanBlocks.length > 0) {
      exporterArgs.push("--orderflow-target-blocks", cleanBlocks.join(","));
    }
  }

  const { cmd, argv } = buildExporterCommand(exporterArgs, input.exporterOptions);

  const child = spawn(cmd, argv, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderrText = "";
  child.stderr.on("data", (chunk) => {
    stderrText += chunk.toString("utf8");
  });

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (res, rej) => {
      child.once("error", rej);
      child.once("close", (code, signal) => res({ code, signal }));
    },
  );

  const [extracted, exitRes] = await Promise.all([
    extractLiveSnapshotTarStream(child.stdout, input.targetDir).catch((err) => {
      child.kill("SIGKILL");
      throw err;
    }),
    exitPromise,
  ]);
  if (exitRes.code !== 0) {
    throw new Error(
      `live snapshot exporter exited with code ${exitRes.code} (signal=${exitRes.signal}): ${stderrText.trim()}`,
    );
  }

  const manifestPath = join(input.targetDir, "export-manifest.json");
  assert(existsSync(manifestPath), "live snapshot export missing export-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as LiveSnapshotExportManifest;
  assert.equal(manifest.schema, "live-readonly-export/v1", "unexpected export manifest schema");

  const readyDir = extracted.hasReady ? resolve(join(input.targetDir, "ready")) : null;
  const acceptanceDir = extracted.hasAcceptance ? resolve(join(input.targetDir, "acceptance")) : null;
  const orderflowWindowPath = extracted.hasOrderflow
    ? resolve(join(input.targetDir, "state", "orderflow", "window.bin"))
    : null;
  const acceptanceEnv = resolveUnpackedSnapshotAcceptanceEnv(acceptanceDir, readyDir);

  return {
    manifest,
    rootDir: resolve(input.targetDir),
    readyDir,
    stateDir: resolve(join(input.targetDir, "state")),
    continuationDir: resolve(join(input.targetDir, "state", "continuation")),
    staticBindingsDir: resolve(join(input.targetDir, "state", "static-program-bindings")),
    acceptanceDir,
    orderflowWindowPath,
    acceptanceEnv,
    extractedFiles: extracted.extractedFiles,
  };
}
