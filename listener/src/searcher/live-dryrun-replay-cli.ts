import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { appendFile, chmod, copyFile, cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type {
  ReplayDryRunBackrunChannelHandle,
  ReplayDryRunBackrunChannelKind,
} from "./runtime/backrun-victim-runtime.js";
import { deserialize, getHeapStatistics, serialize } from "node:v8";
import type {
  BlockRpcCache,
  CompetitorTriageRecord,
  ShadowLossAttribution,
  ShadowLossDimension,
  ShadowOutcome,
  ShadowStage0Result,
  ShadowSubmissionGroup,
  ShadowWinnerSelection,
} from "./competitor-triage.js";
import type {
  HistoricalStateStreamReplayBundle,
  LiveRunVictimMode,
  LoadedLiveRunStateStreamFrames,
  LoadedLiveRunVictims,
  StateStreamShadowClue,
} from "./live-run-victim-selector.js";
import {
  createGzipJsonRpcProvider,
  isLoopbackRpcUrl,
  prepareGzipJsonRpcFetchInit,
} from "../shared/rpc/gzip-json-rpc-provider.js";
import {
  startHistoricalRpcCachingProxy,
  type HistoricalRpcCachingProxyHandle,
} from "./simulator/acceptance-batch-rpc.js";
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_OWNER,
  PRODUCTION_LIVE_STRATEGIES,
  permitModeForLiveStrategy,
  applyReplayStartupEnvFromPackage,
  parseDisabledSelectors,
  resolveContinuationPinnedDiscoveryToBlock,
  resolveHostSelectorScope,
  resolveVictimShadowLogSpecs,
  type HostSelectorScopeDescriptor,
} from "./production-startup-package.mjs";
import { DEFAULT_PROTOCOL_ACCEPTANCE_ROOT } from "./protocol-acceptance-guard-core.mjs";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import {
  executeReplayRecoveryPlan,
  isRecoverableSnapshotIncompatibilityError,
  type ReplayRecoverySummary,
} from "./runtime/replay-recovery-orchestrator.js";
import type {
  ParquetStoreBounds,
  ReadyPackageRef,
  ReadyPoolEntry,
  TxReadyResolutionStatus,
} from "./runtime/sql-ready-builder.js";
import {
  classifyReplaySubmissionSummary,
  indexOrderflowWindowFile,
  indexOrderflowWindowRecords,
  selectUnconsumedObservedVictimsForBlock,
  type IndexedOrderflowWindow,
  type ReplaySubmissionStage,
} from "./orderflow/observed-orderflow-journal.js";
import type {
  ReadyTouchBindingsLoadOutcome,
  ReplayOrderflowVisibilityStatus,
  ReplayOrderflowVisibilitySummary,
  StateStreamShadowBlockSummary,
} from "./orderflow/orderflow-evidence.js";
export type {
  ReplayOrderflowVisibilityStatus,
  ReplayOrderflowVisibilitySummary,
  StateStreamShadowBlockSummary,
};
import type { ProductionRuntime } from "./production-runtime.js";
import { computeLossless2PoolCore, type TwoPoolCoreEdgeLike } from "./detector/lossless-2pool-core.js";
import {
  collectAndValidateReplayOverrides,
  negotiateReleaseCliArgs,
  parseReplayExecutionMode,
  parseRuntimeCodeSourceMode,
  resolveRuntimeCodeRoot,
  type ReplayExecutionMode,
  type RuntimeCodeSourceMode,
} from "./runtime/runtime-environment.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const listenerRoot = resolve(__dirname, "../..");
const repoRoot = resolve(listenerRoot, "..");

const DEFAULT_RPC_FILE = "/home/eunice/ds-rpc.json";
const DEFAULT_BOTVM_ADDRESS = PRODUCTION_BOTVM_ADDRESS;
const DEFAULT_BOTVM_OWNER = PRODUCTION_BOTVM_OWNER;
const DEFAULT_LOOKBACK_BLOCKS = 7_200;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * Shared replay selector activation + scope resolution used by both batch and single-block
 * replay modes. When `releaseDir` is supplied, pins execution env and reported scope from
 * `<releaseDir>/acceptance/activation.json` (and fails closed in exact reproduction mode if
 * the sealed activation manifest is absent).
 */
export function resolveReplaySelectorActivationAndScope(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly botvmAddress: string;
  readonly botvmOwner: string;
  readonly codeOverride: "0" | "1";
  readonly profitMode: string;
  readonly wethInput: string;
  readonly isPrefixReplay: boolean;
  readonly maxHops?: number;
  readonly venuesRoot: string;
  readonly acceptanceRoot: string;
  readonly releaseDir?: string | null;
  readonly exactReproduction: boolean;
  readonly disabledSelectors?: readonly string[];
  readonly startupRevertFilter?: string;
}): {
  readonly activation: ReturnType<typeof applyReplayStartupEnvFromPackage>;
  readonly effectiveSelectorScope: HostSelectorScopeDescriptor;
} {
  const activation = applyReplayStartupEnvFromPackage({
    env: input.env,
    botvmAddress: input.botvmAddress,
    botvmOwner: input.botvmOwner,
    codeOverride: input.codeOverride,
    profitMode: input.profitMode,
    wethInput: input.wethInput,
    isPrefixReplay: input.isPrefixReplay,
    maxHops: input.maxHops,
    venuesRoot: input.venuesRoot,
    acceptanceRoot: input.acceptanceRoot,
    releaseDir: input.releaseDir ?? undefined,
    exactReproduction: input.exactReproduction,
    disabledSelectors: input.disabledSelectors,
    ...(input.startupRevertFilter !== undefined ? { startupRevertFilter: input.startupRevertFilter } : {}),
  });
  const effectiveSelectorScope = resolveHostSelectorScope({
    hostKind: "replay",
    activeSelectors: activation.activeSelectors,
    ...(activation.pinnedFromReleaseActivation
      ? { pinnedReleaseSelectors: activation.activeSelectors }
      : {}),
    exactReproduction: input.exactReproduction,
  });
  return Object.freeze({ activation, effectiveSelectorScope });
}

function parseSafeBlock(raw: string | undefined, flagName: string, min = 1): number {
  assert(typeof raw === "string" && /^\d+$/.test(raw), `${flagName} must be a positive integer`);
  const value = Number(raw);
  assert(Number.isSafeInteger(value) && value >= min, `${flagName} must be >= ${min}`);
  return value;
}

function readRpcUrlFromFile(rpcFile: string): string {
  const resolved = resolve(rpcFile);
  assert(isAbsolute(resolved) && existsSync(resolved), `RPC file not found: ${resolved}`);
  const st = lstatSync(resolved);
  assert(st.isFile() && !st.isSymbolicLink(), `RPC file must be a regular file: ${resolved}`);
  const parsed = JSON.parse(readFileSync(resolved, "utf8")) as Record<string, unknown>;
  const url = parsed.MAINNET_RPC_URL ?? parsed.rpcUrl ?? parsed.url;
  assert(
    typeof url === "string" && /^https?:\/\/.+/.test(url),
    `RPC file ${resolved} does not contain a valid HTTP(S) RPC URL`,
  );
  return url;
}

function redactSecrets(text: string, rpcUrl?: string): string {
  let scrubbed = text;
  if (rpcUrl) scrubbed = scrubbed.replaceAll(rpcUrl, "[RPC_REDACTED]");
  return scrubbed
    .replace(/https?:\/\/[^\s"'<>]+/g, "[URL_REDACTED]")
    .replace(/wss?:\/\/[^\s"'<>]+/g, "[WS_REDACTED]");
}

function parsePrefixTxIndices(raw: string | undefined): readonly number[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  assert(parts.length > 0, "--prefix-tx-indices must contain at least one integer index");
  const out: number[] = [];
  let prev = -1;
  for (const part of parts) {
    assert(/^\d+$/.test(part), `Invalid tx index in --prefix-tx-indices: ${part}`);
    const val = Number(part);
    assert(Number.isSafeInteger(val) && val > prev, `--prefix-tx-indices must be strictly ascending: ${raw}`);
    prev = val;
    out.push(val);
  }
  return Object.freeze(out);
}

function parseSelectorCsv(raw: string | undefined): ReadonlySet<string> {
  if (!raw || !raw.trim()) return new Set();
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    assert(
      /^0x[0-9a-f]{8}$/.test(trimmed) || /^execution:0x[0-9a-f]{8}:/.test(trimmed),
      `Invalid selector in --refresh-selectors: ${part}`,
    );
    out.add(trimmed);
  }
  return out;
}

function decodeSignedContinuationFile(filePath: string): { readonly value: any; readonly digest: string } {
  const bytes = readFileSync(filePath);
  const digest = bytes.subarray(0, 64).toString("utf8");
  const actual = createHash("sha256").update(bytes.subarray(65)).digest("hex");
  assert(bytes.length > 65 && bytes[64] === 10 && actual === digest, `Continuation checksum mismatch: ${filePath}`);
  return { value: deserialize(bytes.subarray(65)), digest };
}

async function writeSignedContinuationFile(filePath: string, value: unknown): Promise<void> {
  const payload = serialize(value);
  const digest = createHash("sha256").update(payload).digest("hex");
  await writeFile(filePath, Buffer.concat([Buffer.from(digest + "\n"), payload]), { mode: 0o600 });
}

async function seedIsolatedStateDir(input: {
  readonly sourceStateDir: string;
  readonly targetStateDir: string;
  readonly targetContinuationDir: string;
  readonly anchorBlock: number;
  readonly hintedBaselineBlock?: number;
}): Promise<{ readonly seededContinuation: boolean; readonly effectiveBlock?: number; readonly rewoundToBlock?: number }> {
  const src = resolve(input.sourceStateDir);
  assert(existsSync(src) && lstatSync(src).isDirectory(), `Seed state directory not found: ${src}`);

  for (const cacheFile of ["program-bindings.json", "sql-topology-cache.json"]) {
    const srcFile = join(src, cacheFile);
    const dstFile = join(input.targetStateDir, cacheFile);
    if (existsSync(srcFile) && lstatSync(srcFile).isFile()) {
      if (cacheFile === "program-bindings.json" && existsSync(dstFile)) {
        try {
          const baseDoc = JSON.parse(readFileSync(dstFile, "utf8")) as Record<string, any>;
          const nextDoc = JSON.parse(readFileSync(srcFile, "utf8")) as Record<string, any>;
          if (
            baseDoc?.format === "selector-program-bindings-cache/v1" &&
            nextDoc?.format === "selector-program-bindings-cache/v1" &&
            baseDoc.bindings &&
            nextDoc.bindings
          ) {
            await writeFile(
              dstFile,
              JSON.stringify({
                format: "selector-program-bindings-cache/v1",
                bindings: { ...baseDoc.bindings, ...nextDoc.bindings },
              }),
              { mode: 0o600 },
            );
            continue;
          }
        } catch {
          // Fall back to direct copy below.
        }
      }
      await copyFile(srcFile, dstFile);
      await chmod(dstFile, 0o600);
    }
  }

  const srcOrderflowWin = join(src, "orderflow", "window.bin");
  if (existsSync(srcOrderflowWin) && lstatSync(srcOrderflowWin).isFile()) {
    const dstOrderflowDir = join(input.targetStateDir, "orderflow");
    await mkdir(dstOrderflowDir, { recursive: true, mode: 0o700 });
    const dstOrderflowWin = join(dstOrderflowDir, "window.bin");
    await copyFile(srcOrderflowWin, dstOrderflowWin);
    await chmod(dstOrderflowWin, 0o600);
  }

  const srcCont = existsSync(join(src, "continuation", "current.bin"))
    ? join(src, "continuation")
    : existsSync(join(src, "current.bin"))
      ? src
      : null;
  if (!srcCont) {
    return { seededContinuation: false };
  }
  const srcCurrent = join(srcCont, "current.bin");

  const current = decodeSignedContinuationFile(srcCurrent).value;
  if (current?.version !== 2 || !current.pointer?.baseline?.file) {
    return { seededContinuation: false };
  }
  const pointer = current.pointer;
  assert(
    existsSync(join(srcCont, pointer.baseline.file)),
    `Missing continuation baseline file in ${srcCont}: ${pointer.baseline.file}`,
  );

  // Walk pointer.head in srcCont BEFORE copying so post-anchorBlock deltas and archived rounds
  // are skipped and the 700+ MB baseline is not redundantly deserialized when a delta <= anchorBlock hits.
  let cursor = pointer.head;
  let rewound = false;
  let effectiveBlock: number | undefined;
  const skippedHeadFiles = new Set<string>();
  while (cursor) {
    const rec = decodeSignedContinuationFile(join(srcCont, cursor.file)).value;
    const recBlock: number | undefined =
      rec?.delta?.pricing?.effectiveMids?.source?.number ?? rec?.delta?.source?.number;
    if (typeof recBlock === "number" && recBlock <= input.anchorBlock) {
      effectiveBlock = recBlock;
      break;
    }
    skippedHeadFiles.add(cursor.file);
    cursor = rec?.previous ?? null;
    rewound = true;
  }

  if (effectiveBlock === undefined) {
    const metaBase = current?.meta?.baselineBlock;
    const canUseHint =
      input.hintedBaselineBlock !== undefined &&
      Number.isSafeInteger(input.hintedBaselineBlock) &&
      input.hintedBaselineBlock > 0 &&
      input.hintedBaselineBlock <= input.anchorBlock;
    let baselineBlock: number | undefined = canUseHint
      ? input.hintedBaselineBlock!
      : Number.isSafeInteger(metaBase) && metaBase > 0
        ? metaBase
        : undefined;
    if (baselineBlock === undefined) {
      if (typeof pointer.baseline.historical?.file === "string") {
        const histObj = deserialize(readFileSync(join(srcCont, pointer.baseline.historical.file)));
        baselineBlock =
          histObj?.pricing?.pricing?.effectiveMids?.source?.number ??
          histObj?.pricing?.pricing?.sourceBlock;
      } else {
        baselineBlock = decodeSignedContinuationFile(join(srcCont, pointer.baseline.file)).value
          ?.pricing?.pricing?.effectiveMids?.source?.number;
      }
    }
    assert(
      Number.isSafeInteger(baselineBlock) && baselineBlock! <= input.anchorBlock,
      `Seed continuation baseline block ${baselineBlock} is ahead of warm anchor ${input.anchorBlock}`,
    );
    effectiveBlock = baselineBlock;
  }

  const activeBaselineFiles = new Set<string>([pointer.baseline.file]);
  if (typeof pointer.baseline.historical?.file === "string") {
    activeBaselineFiles.add(pointer.baseline.historical.file);
  }

  // Copy only the active baseline + unskipped deltas (kernel copyFile preserves stat.nlink === 1).
  for (const entry of readdirSync(srcCont, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-zA-Z0-9.-]+$/.test(entry.name)) continue;
    if (entry.name === "current.bin") continue;
    if (entry.name.startsWith("previous-")) continue;
    if (entry.name.startsWith("baseline-") && !activeBaselineFiles.has(entry.name)) continue;
    if (skippedHeadFiles.has(entry.name)) continue;
    if (cursor === null && entry.name.startsWith("delta-")) continue;
    const dstPath = join(input.targetContinuationDir, entry.name);
    await copyFile(join(srcCont, entry.name), dstPath);
    await chmod(dstPath, 0o600);
  }

  const targetCurrent = join(input.targetContinuationDir, "current.bin");
  if (rewound) {
    const newIdentity = cursor
      ? decodeSignedContinuationFile(join(srcCont, cursor.file)).value.identity
      : pointer.baseline.identity;
    await writeSignedContinuationFile(targetCurrent, {
      version: 2,
      pointer: {
        ...pointer,
        identity: newIdentity,
        head: cursor,
      },
    });
    return { seededContinuation: true, effectiveBlock, rewoundToBlock: effectiveBlock };
  }
  await copyFile(srcCurrent, targetCurrent);
  await chmod(targetCurrent, 0o600);
  return { seededContinuation: true, effectiveBlock };
}

export interface ContinuationHeadMeta {
  readonly identity: string;
  readonly baselineDigest: string;
  readonly baselineBlock: number;
  readonly headBlock: number;
}

/**
 * Inspect a Live continuation directory (`current.bin` + baseline/head files) and return
 * its baseline anchor block, head block, baseline digest, and identity. Returns `null` when
 * missing or incomplete.
 */
export function resolveContinuationHeadBlock(continuationDir: string): ContinuationHeadMeta | null {
  const currentPath = join(continuationDir, "current.bin");
  if (!existsSync(currentPath)) return null;
  const current = decodeSignedContinuationFile(currentPath).value;
  if (current?.version !== 2 || !current.pointer?.baseline?.file) return null;
  const pointer = current.pointer;
  const baselinePath = join(continuationDir, pointer.baseline.file);
  if (!existsSync(baselinePath)) return null;
  let baselineBlock: number | undefined = Number.isSafeInteger(current?.meta?.baselineBlock)
    ? current.meta.baselineBlock
    : undefined;
  if (baselineBlock === undefined) {
    if (typeof pointer.baseline.historical?.file === "string") {
      const histPath = join(continuationDir, pointer.baseline.historical.file);
      if (!existsSync(histPath)) return null;
      const histObj = deserialize(readFileSync(histPath));
      baselineBlock =
        histObj?.pricing?.pricing?.effectiveMids?.source?.number ??
        histObj?.pricing?.pricing?.sourceBlock;
    } else {
      const baselineData = decodeSignedContinuationFile(baselinePath).value;
      baselineBlock = baselineData?.pricing?.pricing?.effectiveMids?.source?.number;
    }
  }
  if (!Number.isSafeInteger(baselineBlock)) return null;
  const resolvedBaselineBlock = baselineBlock!;

  let headBlock: number = resolvedBaselineBlock;
  if (pointer.head?.file) {
    const headPath = join(continuationDir, pointer.head.file);
    if (!existsSync(headPath)) return null;
    const rec = decodeSignedContinuationFile(headPath).value;
    const recBlock =
      rec?.delta?.pricing?.effectiveMids?.source?.number ?? rec?.delta?.source?.number;
    if (typeof recBlock === "number" && Number.isSafeInteger(recBlock)) {
      headBlock = recBlock;
    }
  }

  return {
    identity: String(pointer.identity ?? current.identity ?? ""),
    baselineDigest: String(pointer.baseline.digest ?? ""),
    baselineBlock: resolvedBaselineBlock,
    headBlock,
  };
}

async function copyFileAtomic(srcFile: string, dstFile: string): Promise<void> {
  const tmpFile = `${dstFile}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  await writeFile(tmpFile, readFileSync(srcFile), { mode: 0o600 });
  await rename(tmpFile, dstFile);
}

/**
 * Sync clean mainnet `warm(anchorBlock)` state (ONLY before any Anvil prefix reveal or stepBlock)
 * into a shared 7,200-block Ready package's companion `live-state/` directory.
 * Forward runs advance `current.bin` head monotonically; backward queries retain their delta files
 * without regressing `current.bin` head; a changed baseline digest replaces the continuation round.
 */
export async function syncCleanMainnetStateToSharedLiveState(
  sourceStateDir: string,
  sharedLiveStateDir: string,
): Promise<{
  readonly syncedContinuation: boolean;
  readonly headAdvanced: boolean;
  readonly headBlock: number | null;
}> {
  const src = resolve(sourceStateDir);
  const dst = resolve(sharedLiveStateDir);
  const dstCont = join(dst, "continuation");
  await mkdir(dstCont, { recursive: true, mode: 0o700 });

  for (const cacheFile of ["program-bindings.json", "sql-topology-cache.json"]) {
    const srcFile = join(src, cacheFile);
    if (existsSync(srcFile) && lstatSync(srcFile).isFile()) {
      await copyFileAtomic(srcFile, join(dst, cacheFile));
    }
  }

  const srcCont = join(src, "continuation");
  const srcCurrent = join(srcCont, "current.bin");
  if (!existsSync(srcCont) || !existsSync(srcCurrent)) {
    return { syncedContinuation: false, headAdvanced: false, headBlock: null };
  }

  const srcMeta = resolveContinuationHeadBlock(srcCont);
  if (srcMeta === null) {
    return { syncedContinuation: false, headAdvanced: false, headBlock: null };
  }

  let dstMeta: ContinuationHeadMeta | null = null;
  try {
    dstMeta = resolveContinuationHeadBlock(dstCont);
  } catch {
    dstMeta = null;
  }

  const replacingBaseline =
    dstMeta === null || srcMeta.baselineDigest !== dstMeta.baselineDigest;
  if (replacingBaseline) {
    for (const entry of readdirSync(dstCont, { withFileTypes: true })) {
      if (entry.isFile() && /^[a-zA-Z0-9.-]+$/.test(entry.name) && entry.name !== "current.bin") {
        await rm(join(dstCont, entry.name), { force: true });
      }
    }
  }

  for (const entry of readdirSync(srcCont, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === "current.bin" || !/^[a-zA-Z0-9.-]+$/.test(entry.name)) {
      continue;
    }
    const dstFile = join(dstCont, entry.name);
    if (replacingBaseline || !existsSync(dstFile)) {
      await copyFileAtomic(join(srcCont, entry.name), dstFile);
    }
  }

  const shouldUpdateCurrent = replacingBaseline || srcMeta.headBlock >= dstMeta!.headBlock;
  if (shouldUpdateCurrent) {
    await copyFileAtomic(srcCurrent, join(dstCont, "current.bin"));
  }
  const headAdvanced = replacingBaseline || srcMeta.headBlock > dstMeta!.headBlock;

  return {
    syncedContinuation: true,
    headAdvanced,
    headBlock: shouldUpdateCurrent ? srcMeta.headBlock : dstMeta!.headBlock,
  };
}

function isolateReplayProcessEnv(): void {
  process.env.SEARCHER_TEST_DISABLE_DOTENV = "1";
  delete process.env.PRIVATE_KEY;
  delete process.env.OWNER_PRIVATE_KEY;
  delete process.env.SEARCHER_LIVE_SESSION_PATH;
  delete process.env.SEARCHER_LIVE_SESSION_ID;
  delete process.env.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH;
  delete process.env.SEARCHER_SQL_NATIVE_RESUME_REVIEW;
  delete process.env.SEARCHER_SQL_NATIVE_RESUME_REVIEW_SHA256;
}

export type CompetitorCoreVerdict =
  | "EXCLUDED_INVENTORY_SPEND"
  | "EXCLUDED_SANDWICH"
  | "READY_OUT_OF_RANGE"
  | "GAP_UNADAPTED_SELECTOR"
  | "GAP_UNDISCOVERED_EDGE"
  | "GAP_UNQUOTED_EDGE"
  | "GAP_UNCAPTURED_NON_SWAP_LEG"
  | "GAP_NO_PROTOCOL_LEGS"
  | "POSITIVE_EV_CAPTURED"
  | "POSITIVE_EV_CANDIDATE_ONLY"
  | "SIM_POSITIVE_EV_GATED"
  | "GAP_ENUM_OR_SOLVER"
  | "ALL_COVERED_TRIAGE_ONLY"
  | "PREFIX_INCOMPLETE"
  | "PREFIX_DIVERGED"
  | "VICTIM_REVERTED"
  | "NO_IMPACTED_POOLS"
  | "REPLAY_FAILED";

export type LiveLaneStatus = "BLOCKSCAN_ENABLED" | "BACKRUN_ENABLED" | "BLOCKSCAN_DISABLED" | "BACKRUN_DISABLED" | "EXCLUDED" | "UNKNOWN";

export type DualColumnOrderflowVerdict =
  | "EXCLUDED"
  | "BLOCKSCAN_TOP_OF_BLOCK"
  | "ORDERFLOW_JOURNAL_UNAVAILABLE"
  | "ORDERFLOW_TRIGGER_DISABLED_IN_LIVE"
  | "ORDERFLOW_EVIDENCE_INCOMPLETE"
  | "ORDERFLOW_NOT_OBSERVED"
  | "ORDERFLOW_SEEN_TOO_LATE"
  | "ORDERFLOW_DROPPED_BY_ADMISSION"
  | "ORDERFLOW_BUNDLE_SPAN_EXPIRED"
  | "ORDERFLOW_UNRESOLVED_VICTIM"
  | "STATE_STREAM_WITHDRAWN_ONLY"
  | "STATE_STREAM_ADDRESS_NOT_SEEN"
  | "OBSERVED_VIA_STATE_STREAM"
  | "OBSERVED_BLOCKED_BY_ROUTE_GAP"
  | "OBSERVED_NOT_REPLAYED"
  | "OBSERVED_POSITIVE_EV"
  | "OBSERVED_CANDIDATE_ONLY"
  | "OBSERVED_SIM_POSITIVE_EV_GATED"
  | "OBSERVED_MISSING_IN_BLOCK_PREDECESSOR"
  | "OBSERVED_NO_PROFIT";

export interface DualColumnObservedReplaySummary {
  readonly executed: boolean;
  readonly mode: "top-of-block-shared" | "pure-observed-victim" | "mev-share-hint" | "not-triggered";
  readonly outcome: string | null;
  readonly bestSimGrossWei: string | null;
  readonly bestProductionNetEvWei?: string | null;
  readonly bestSubmittedNetEvWei: string | null;
  readonly submissionStage?: ReplaySubmissionStage | null;
  readonly simPositiveCount: number;
  readonly replayRunDir: string | null;
  readonly error: string | null;
}

export function resolveDualColumnOrderflowVerdict(input: {
  readonly strategyKind: CompetitorTriageRecord["strategyKind"] | null;
  readonly staticVerdict: CompetitorCoreVerdict | null;
  readonly visibilityStatus: ReplayOrderflowVisibilityStatus | null;
  readonly actualReplay: ReplayExecutionSummary | undefined;
  readonly observedReplay: DualColumnObservedReplaySummary | null;
}): DualColumnOrderflowVerdict {
  if (!input.strategyKind || input.strategyKind === "EXCLUDED") return "EXCLUDED";
  if (input.strategyKind === "UNKNOWN" && !input.visibilityStatus) {
    return "ORDERFLOW_EVIDENCE_INCOMPLETE";
  }
  if (input.strategyKind === "BLOCKSCAN") return "BLOCKSCAN_TOP_OF_BLOCK";
  switch (input.visibilityStatus) {
    case null:
    case "JOURNAL_UNAVAILABLE":
      return "ORDERFLOW_JOURNAL_UNAVAILABLE";
    case "TRIGGER_DISABLED_IN_LIVE":
      return "ORDERFLOW_TRIGGER_DISABLED_IN_LIVE";
    case "EVIDENCE_INCOMPLETE":
      return "ORDERFLOW_EVIDENCE_INCOMPLETE";
    case "STATE_STREAM_WITHDRAWN_ONLY":
      return "STATE_STREAM_WITHDRAWN_ONLY";
    case "STATE_STREAM_ADDRESS_NOT_SEEN":
      return "STATE_STREAM_ADDRESS_NOT_SEEN";
    case "SEEN_STATE_STREAM":
      if (input.staticVerdict && input.staticVerdict !== "ALL_COVERED_TRIAGE_ONLY") {
        return "OBSERVED_BLOCKED_BY_ROUTE_GAP";
      }
      return "OBSERVED_VIA_STATE_STREAM";
    case "NOT_SEEN_IN_WINDOW":
      return "ORDERFLOW_NOT_OBSERVED";
    case "SEEN_TOO_LATE":
      return "ORDERFLOW_SEEN_TOO_LATE";
    case "SEEN_DROPPED_BY_ADMISSION":
      return "ORDERFLOW_DROPPED_BY_ADMISSION";
    case "SEEN_ADMITTED_SPAN_EXPIRED":
      return "ORDERFLOW_BUNDLE_SPAN_EXPIRED";
    case "UNRESOLVED_CAUSAL_VICTIM":
      return "ORDERFLOW_UNRESOLVED_VICTIM";
    case "TOP_OF_BLOCK_CANONICAL":
      return "BLOCKSCAN_TOP_OF_BLOCK";
    case "SEEN_ADMITTED": {
      if (input.staticVerdict && input.staticVerdict !== "ALL_COVERED_TRIAGE_ONLY") {
        return "OBSERVED_BLOCKED_BY_ROUTE_GAP";
      }
      if (!input.observedReplay || !input.observedReplay.executed) {
        return "OBSERVED_NOT_REPLAYED";
      }
      if (BigInt(input.observedReplay.bestSubmittedNetEvWei ?? "0") > 0n) {
        return "OBSERVED_POSITIVE_EV";
      }
      if (
        input.observedReplay.submissionStage === "candidate_only" &&
        BigInt(input.observedReplay.bestProductionNetEvWei ?? "0") > 0n
      ) {
        return "OBSERVED_CANDIDATE_ONLY";
      }
      if (BigInt(input.observedReplay.bestSimGrossWei ?? "0") > 0n) {
        return "OBSERVED_SIM_POSITIVE_EV_GATED";
      }
      if (input.actualReplay && BigInt(input.actualReplay.bestSimGrossWei) > 0n) {
        return "OBSERVED_MISSING_IN_BLOCK_PREDECESSOR";
      }
      return "OBSERVED_NO_PROFIT";
    }
  }
}

export type ReplayEnumerationFunnelStage =
  | "NOT_IN_FULL_PRICE_TABLE"
  | "PRUNED_BY_LOSSLESS_2POOL_CORE"
  | "PRUNED_BY_ENUMERATION_FRONTIER"
  | "IN_ENUMERATION_FRONTIER";

export interface ReplayThreeLayerFunnelEdgeLike extends TwoPoolCoreEdgeLike {
  readonly quoted?: boolean;
}

export interface ReplayThreeLayerFunnelAttribution {
  readonly inFullPriceTable: boolean;
  readonly inLossless2PoolCore: boolean;
  readonly inEnumerationFrontier: boolean;
  readonly funnelStage: ReplayEnumerationFunnelStage;
  readonly totalLegs: number;
  readonly quotedLegs: number;
  readonly coreLegs: number;
  readonly frontierLegs: number;
}

const FUNNEL_WETH_ADDR = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const FUNNEL_ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const FUNNEL_ETH_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

function normalizeFunnelAsset(token: string | undefined): string {
  const low = (token ?? "").toLowerCase();
  if (low === FUNNEL_ZERO_ADDR || low === FUNNEL_ETH_SENTINEL) return FUNNEL_WETH_ADDR;
  return low;
}

/**
 * 3-Layer C3 Enumeration Funnel Attribution:
 *   1. `inFullPriceTable`: every target leg exists and is quoted in the full price/valuation table.
 *   2. `inLossless2PoolCore`: `inFullPriceTable` AND every target leg survives `computeLossless2PoolCore`.
 *   3. `inEnumerationFrontier`: `inLossless2PoolCore` AND every target leg enters the active enumeration frontier.
 */
export function attributeReplayThreeLayerFunnel(input: {
  readonly priceTableEdges: readonly ReplayThreeLayerFunnelEdgeLike[];
  readonly targetEdgeIds: readonly string[];
  readonly frontierEdgeIds?: Iterable<string>;
  readonly allowRepeatedPools?: boolean;
}): ReplayThreeLayerFunnelAttribution {
  const totalLegs = input.targetEdgeIds.length;
  if (totalLegs === 0) {
    return Object.freeze({
      inFullPriceTable: false,
      inLossless2PoolCore: false,
      inEnumerationFrontier: false,
      funnelStage: "NOT_IN_FULL_PRICE_TABLE" as const,
      totalLegs: 0,
      quotedLegs: 0,
      coreLegs: 0,
      frontierLegs: 0,
    });
  }
  const quotedEdges = input.priceTableEdges.filter((e) => e.quoted !== false);
  const quotedSet = new Set<string>(quotedEdges.map((e) => e.id));
  const core = computeLossless2PoolCore(quotedEdges, {
    allowRepeatedPools: input.allowRepeatedPools ?? false,
  });
  const explicitFrontier = input.frontierEdgeIds ? new Set<string>(input.frontierEdgeIds) : null;

  let quotedLegs = 0;
  let coreLegs = 0;
  let frontierLegs = 0;
  for (const id of input.targetEdgeIds) {
    if (quotedSet.has(id)) quotedLegs++;
    if (core.keptEdgeIds.has(id)) {
      coreLegs++;
      if (!explicitFrontier || explicitFrontier.has(id)) {
        frontierLegs++;
      }
    }
  }

  const inFullPriceTable = quotedLegs === totalLegs;
  const inLossless2PoolCore = inFullPriceTable && coreLegs === totalLegs;
  const inEnumerationFrontier = inLossless2PoolCore && frontierLegs === totalLegs;
  const funnelStage: ReplayEnumerationFunnelStage = !inFullPriceTable
    ? "NOT_IN_FULL_PRICE_TABLE"
    : !inLossless2PoolCore
      ? "PRUNED_BY_LOSSLESS_2POOL_CORE"
      : !inEnumerationFrontier
        ? "PRUNED_BY_ENUMERATION_FRONTIER"
        : "IN_ENUMERATION_FRONTIER";

  return Object.freeze({
    inFullPriceTable,
    inLossless2PoolCore,
    inEnumerationFrontier,
    funnelStage,
    totalLegs,
    quotedLegs,
    coreLegs,
    frontierLegs,
  });
}

export function attributeCompetitorRecordFunnel(input: {
  readonly rec: CompetitorTriageRecord;
  readonly coreVerdict: CompetitorCoreVerdict;
  readonly replayExecuted: boolean;
}): ReplayThreeLayerFunnelAttribution {
  const { rec, coreVerdict, replayExecuted } = input;
  const covLegs = rec.coverage?.legs.filter((l) => l.status !== "FUNDING_CALL") ?? [];
  const totalLegs = covLegs.length > 0 ? covLegs.length : rec.legs.length;
  if (totalLegs === 0 || !rec.coverage) {
    return Object.freeze({
      inFullPriceTable: false,
      inLossless2PoolCore: false,
      inEnumerationFrontier: false,
      funnelStage: "NOT_IN_FULL_PRICE_TABLE" as const,
      totalLegs,
      quotedLegs: 0,
      coreLegs: 0,
      frontierLegs: 0,
    });
  }

  const selectorsByPool = new Map<string, Set<string>>();
  for (const l of covLegs) {
    const pk = (l.poolId ? `${l.pool}:${l.poolId}` : l.pool).toLowerCase();
    let s = selectorsByPool.get(pk);
    if (!s) selectorsByPool.set(pk, (s = new Set()));
    s.add(l.selector.toLowerCase());
  }

  const legEdges: ReplayThreeLayerFunnelEdgeLike[] = [];
  const targetIds: string[] = [];
  for (let i = 0; i < covLegs.length; i++) {
    const l = covLegs[i]!;
    const id = `leg:${i}`;
    targetIds.push(id);
    const pk = (l.poolId ? `${l.pool}:${l.poolId}` : l.pool).toLowerCase();
    const distinctSelectorsOnPool = (selectorsByPool.get(pk)?.size ?? 0) >= 2;
    const resourceKey = distinctSelectorsOnPool ? `${pk}#${l.selector.toLowerCase()}` : pk;
    const quoted =
      l.status === "ADAPTED_QUOTED" &&
      coreVerdict !== "GAP_UNQUOTED_EDGE" &&
      coreVerdict !== "GAP_UNADAPTED_SELECTOR" &&
      coreVerdict !== "GAP_UNDISCOVERED_EDGE";
    const tokenIn = normalizeFunnelAsset(l.tokenIn);
    const tokenOut = normalizeFunnelAsset(l.tokenOut);
    legEdges.push({
      id,
      tokenIn: tokenIn || `unknown_in_${i}`,
      tokenOut: tokenOut || `unknown_out_${i}`,
      resources: [resourceKey],
      quoted,
    });
  }

  const frontierRejected =
    replayExecuted && (coreVerdict === "GAP_ENUM_OR_SOLVER" || coreVerdict === "NO_IMPACTED_POOLS");
  return attributeReplayThreeLayerFunnel({
    priceTableEdges: legEdges,
    targetEdgeIds: targetIds,
    ...(frontierRejected ? { frontierEdgeIds: [] } : {}),
  });
}

export interface CompetitorGapDetail extends CompetitorTriageRecord {
  readonly coreVerdict: CompetitorCoreVerdict;
  readonly funnelAttribution?: ReplayThreeLayerFunnelAttribution | null;
  readonly dualColumnVerdict: DualColumnOrderflowVerdict;
  readonly orderflowVisibility: ReplayOrderflowVisibilitySummary | null;
  readonly liveLaneStatus: LiveLaneStatus;
  readonly readyStatus: TxReadyResolutionStatus;
  readonly readyWindow: { readonly fromBlock: number; readonly toBlock: number } | null;
  readonly replayRunDir: string | null;
  readonly replayOutcome: string | null;
  readonly ourBestSimGrossWei: string | null;
  readonly ourBestSubmittedNetEvWei: string | null;
  readonly ourSimPositiveCount: number;
  readonly replayError: string | null;
  readonly actualPrefixReplay: ReplayExecutionSummary | null;
  readonly liveObservedReplay: DualColumnObservedReplaySummary | null;
  readonly stateStreamReplays?: readonly StateStreamBatchReplaySummary[];
}

export interface ShadowCompetitorGapDetail {
  readonly shadowVictimTxHash: string;
  readonly victimTxHash: string;
  readonly victimTxIndex: number | null;
  readonly blockNumber: number | null;
  readonly shadowOutcome: ShadowOutcome;
  readonly shadowOutcomeReason: string | null;
  readonly shadowWinnerTxHash: string | null;
  readonly shadowWinnerTxIndex: number | null;
  readonly shadowCompetitorBot: string | null;
  readonly shadowCompetitorEoa: string | null;
  readonly shadowCandidateCount: number;
  readonly shadowCandidateTxHashes: readonly string[];
  readonly shadowSubmissionCount: number;
  readonly shadowModes: readonly string[];
  readonly shadowWaves: readonly number[];
  readonly shadowMinTargetBlock: number;
  readonly shadowMaxTargetBlock: number;
  readonly shadowBestBidTargetBlock: number;
  readonly shadowBestBidWei: string;
  readonly shadowBestBidGrossWei: string;
  readonly shadowBestBidNetWei: string;
  readonly shadowBestBidGasUsed: string;
  readonly shadowBestBidBaseGasCostWei: string;
  readonly shadowBestBidAmountInWeth: string;
  readonly shadowMaxGrossWei: string;
  readonly shadowFastestEvalMs: number | null;
  readonly shadowEdgeIds: readonly string[];
  readonly victimOrigin: "bundled" | "seen-only";
  readonly shadowChannels: readonly string[];
  readonly shadowBestBidLoweredMode: string | null;
  readonly sandwichFrontrunTxHash: string | null;
  readonly sandwichBackrunTxHash: string | null;
  readonly compBidWei: string | null;
  readonly lossDimension: ShadowLossDimension | null;
  readonly lossAttribution: ShadowLossAttribution | null;
  readonly txHash: string | null;
  readonly txIndex: number | null;
  readonly txFrom: string | null;
  readonly txTo: string | null;
  readonly strategyKind: CompetitorTriageRecord["strategyKind"] | null;
  readonly backrunSubkind: CompetitorTriageRecord["backrunSubkind"] | null;
  readonly causalMethod: CompetitorTriageRecord["causalMethod"] | null;
  readonly prefixMode: CompetitorTriageRecord["prefixMode"] | null;
  readonly prefixThroughIndex: number | null;
  readonly prefixTxIndices: readonly number[] | null;
  readonly ethWethGrossWei: string | null;
  readonly topEthWethGrossWei?: string | null;
  readonly coinbaseInternalBribeWei: string | null;
  readonly priorityFeeCostWei: string | null;
  readonly gasUsed: string | null;
  readonly profitMode: CompetitorTriageRecord["profitMode"] | null;
  readonly cycleClosed: boolean | null;
  readonly uncapturedCalls: readonly string[];
  readonly legs: CompetitorTriageRecord["legs"];
  readonly coverage: CompetitorTriageRecord["coverage"];
  readonly signedOrderLegs?: CompetitorTriageRecord["signedOrderLegs"];
  readonly coreVerdict: CompetitorCoreVerdict | null;
  readonly funnelAttribution?: ReplayThreeLayerFunnelAttribution | null;
  readonly liveLaneStatus: LiveLaneStatus | null;
  readonly readyStatus: TxReadyResolutionStatus | null;
  readonly readyWindow: { readonly fromBlock: number; readonly toBlock: number } | null;
  readonly replayRunDir: string | null;
  readonly replayOutcome: string | null;
  readonly ourBestSimGrossWei: string | null;
  readonly ourBestSubmittedNetEvWei: string | null;
  readonly ourSimPositiveCount: number;
  readonly replayError: string | null;
  readonly dualColumnVerdict: DualColumnOrderflowVerdict | null;
  readonly orderflowVisibility: ReplayOrderflowVisibilitySummary | null;
  readonly actualPrefixReplay: ReplayExecutionSummary | null;
  readonly liveObservedReplay: DualColumnObservedReplaySummary | null;
  readonly stateStreamReplays?: readonly StateStreamBatchReplaySummary[];
}

const HELP_TEXT = [
  "Usage:",
  "  Single block/tx DryRun: npm --prefix listener run searcher:replay-live -- --target-block <N> [options]",
  "  Batch historical replay: npm --prefix listener run searcher:replay-live -- (--tx <0x...> | --tx-file <FILE> | --address <0x...> [--limit 100] | --shadow-log <FILE> | --live-run <latest|active|RUN_ID|DIR> [--victim-mode bundled|seen]) [options]",
  "",
  "Single-Target Replay Options:",
  "  --target-block <N>          Target block N (>= 3). Warms at N-2 and steps from N-1.",
  "  --through-block <M>         Optional inclusive end target block M >= N (steps N-1 .. M-1).",
  "  --prefix-through-index <K>  Historical Backrun prefix mode on block N: warm at N-1 on mainnet,",
  "                              materialize [tx_0 .. tx_K] on Anvil, then run stepBlock(N).",
  "  --prefix-tx-indices <CSV>   Sparse Backrun prefix mode on block N: materialize ONLY the listed",
  "                              ascending tx indices on Anvil (falls back to --prefix-through-index",
  "                              if provided and sparse materialization fails).",
  "  --backrun-victim-tx <HASH>  Backrun replay of one victim mined in --target-block N: warm at N-1,",
  "                              then run the victim trigger (eth_simulateV1 prefix = earlier successful",
  "                              txs of block N + victim) on the same BlockScan runtime. No Anvil.",
  "  --backrun-channel <CH>      Backrun dry-run channel for --backrun-victim-tx: mev-blocker (default) or builder.",
  "  --backrun-ignore-block-prefix Evaluate --backrun-victim-tx strictly on N-1 parent state with empty blockPrefixTxs.",
  "  --replay-observed-victims   Evaluate all unconsumed Live-admitted victims from [N-2, N-1] for --target-block N.",
  "  --warm-only                 Warm mainnet state at anchorBlock, sync companion live-state/, and exit.",
  "  --no-shared-live-state      Disable lazy companion live-state/ continuation on shared 7,200 Ready.",
  "  --shared-live-state-dir <D> Explicit companion live-state/ directory to seed from and sync to.",
  "  --run-dir <DIR>             Isolated run root (default <repoRoot>/replay/runs/<N>-<runId>).",
  "  --ready-dir <DIR>           Use/copy an existing verified Ready package into <runDir>/ready/.",
  "  --seed-state-dir <DIR>      Copy an existing isolated state/ (continuation + caches) into <runDir>/state/.",
  "  --refresh-selectors <CSV>   Reopen & refresh specific selectors (e.g. 0x032d2276) on warm when resuming.",
  "  --disable-selectors <CSV>   Delist/disable specific selectors or family env keys via CLI (sets =0).",
  "  --window-file <JSON>        Build a fresh Ready package in <runDir>/ready/ from pinned window JSON.",
  "  --from-block <A>            Build a fresh Ready package from [A, B] via SQL module.",
  "  --to-block <B>              End block B when using --from-block.",
  "",
  "Batch Tx / Address Analysis & Replay Options:",
  "  --tx <HASH>                 Evaluate and replay a single competitor transaction hash.",
  "  --tx-file <FILE>            Evaluate newline-separated transaction hashes from a file.",
  "  --address <ADDR>            Evaluate recent successful txs for competitor EOA or Bot contract.",
  "  --shadow-log <FILE>         Reconcile backrun shadow JSONL (logs/backrun-shadow.jsonl) against chain.",
  "  --live-run <SPEC>           Auto-discover winning competitor txs for victims from a live run:",
  "                              latest (most recent ended run), active (currently running), RUN_ID, or DIR.",
  "  --victim-mode <MODE>        Victim scope for --live-run: bundled (default for replay), seen (all victims seen in",
  "                              FlightRecorder/orderflow journal + bundled), or block-bribed-atomic (all builder-bribed",
  "                              strict closed-loop atomic txs in block window; default for --gap-report).",
  "  --live-runs-root <DIR>      Override live runs root directory.",
  "  --orderflow-journal-dir <D> Override live orderflow journal directory.",
  "  --include-filtered-drops    In --live-run --victim-mode seen, also include tx_filtered_drop victims.",
  "  --from-block <A>            Optional lower block bound in --live-run mode (also used by single-target).",
  "  --to-block <B>              Optional upper block bound in --live-run mode (also used by single-target).",
  "  --limit <N>                 Max txs in --address mode (default 100) or victims in --shadow-log / --live-run mode.",
  "  --address-to-block <M>      Upper block bound in --address mode: parquet (default: Parquet forward horizon), latest, or block N.",
  "  --no-replay                 Stage 1 (7,200 Ready) + Stage 2 (BLOCKSCAN/BACKRUN triage) only; skip Stage 3.",
  "  --analyze-only              Alias for --no-replay.",
  "  --triage-only               Alias for --no-replay.",
  "  --gap-report                Run unified single-pipeline Gap Report for --live-run (0 Alchemy CU, <20s under --analyze-only).",
  "  --strategy-kind <KINDS>     Optional view filter for --gap-report: BLOCKSCAN,BACKRUN,EXCLUDED (comma-separated).",
  "  --backrun-source <SOURCES>  Optional view filter for --gap-report: public-mempool,mev-blocker,servo,mev-share,state-stream,private-unseen.",
  "  --compare-run <PREV_SPEC>   Compare current --live-run against a prior run (emits Before-vs-After delta).",
  "  --export-regression-fixture <FILE> Export deterministic JSON regression fixture for --gap-report / --tx.",
  "  --max-blocks <N>            Max block window scanned by --gap-report (default 120).",
  "  --rpc-url <URL>             Direct HTTP JSON-RPC URL override (e.g. local Reth http://127.0.0.1:8545).",
  "  --json                      Emit machine-readable JSON output for --gap-report.",
  "  --ready-pool-dir <DIR>      Shared 7,200 Ready pool root (default <repoRoot>/replay/shared-ready-7200).",
  "  --ready-window-blocks <N>   Block width for shared Ready packages (default 7200).",
  "  --no-auto-build-ready       Do not auto-build missing 7,200-block Ready packages from GCS Parquet.",
  "  --allow-stale-ready         Fall back to closest pool Ready when txBlock is outside GCS Parquet bounds.",
  "  --max-replays <N>           Cap on number of unique replay groups executed in Stage 3.",
  "  --state-stream-frames-file <FILE> Explicit recorded state-stream-frames.jsonl for batch State-Stream replay.",
  "  --state-stream-timing <MODE> State-Stream replay timing: wall-1x | event-overlap | sequential.",
  "                              Defaults to wall-1x in --live-run batch mode (real-speed preemption),",
  "                              or event-overlap for standalone --state-stream-replay-file.",
  "  --mev-share-frames-file <FILE>    Explicit recorded mev-share-frames.jsonl for MEV-Share hint replay.",
  "  --no-state-stream-replay    Disable automatic default State-Stream frame replay in --live-run / batch modes.",
  "  --out-dir <DIR>             Batch output root (default <repoRoot>/replay/runs/batch-<runId>).",
  "",
  "Shared Live / Runtime Options:",
  "  --strict-cutoff             Require Ready toBlock <= N-2 (or anchorBlock).",
  "  --max-hops <N>              Override SEARCHER_BLOCKSCAN_MAX_HOPS (default inherits live config).",
  "  --rpc-file <FILE>           JSON file containing MAINNET_RPC_URL (default /home/eunice/ds-rpc.json).",
  "  --botvm-address <ADDR>      Public executor contract address.",
  "  --botvm-owner <ADDR>        Public executor owner address (used with VoidSigner only).",
  "  --botvm-code-override <0|1> Force local (1) or deployed (0) code. Defaults to deployed for live runs, otherwise matches epochs.",
  "  --profit-mode <MODE>        positive-ev (default) or positive-gross-profit.",
  "  --weth-input <ETH>          Fixed effective WETH sampling input (default 0.02).",
  "  --replay-mode <MODE>        production | adapter | diagnostic (default) | benchmark.",
  "                              production forbids diagnostic overrides and uses production budgets.",
  "  --runtime-source <SRC>      workspace (default) | release (executes sealed --release-dir runtime code).",
  "  --release-dir <DIR>         Sealed release root directory required when --runtime-source=release.",
  "  --state-stream-replay-file <FILE> Replay recorded historical State-Stream snapshots against --target-block N.",
  "  --state-stream-timing <MODE> Timing mode for State-Stream replay: wall-1x | event-overlap | sequential.",
].join("\n");

async function allocateFreeLocalPort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolvePort(port);
      });
    });
  });
}

function createSemaphore(limit: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((res) => waiters.push(res));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiters.shift()?.();
    }
  };
}

async function postJsonRpc(rpcUrl: string, body: unknown, timeoutMs = 120_000): Promise<any> {
  let lastErr: unknown;
  const prepared = prepareGzipJsonRpcFetchInit(rpcUrl, JSON.stringify(body));
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: prepared.headers,
        body: prepared.body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from RPC endpoint`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 200 * attempt));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

const ZERO_HASH = `0x${"0".repeat(64)}`;

async function startPrefixRpcMux(input: {
  readonly port: number;
  readonly upstreamRpcUrl: string;
  readonly anvilRpcUrl: string;
  readonly prefixBlock: number;
  readonly prefixBlockHash: string;
  readonly prefixTxHashes?: ReadonlySet<string>;
}): Promise<{ readonly server: HttpServer; revealPrefixBlock(): void }> {
  const anchorHex = `0x${(input.prefixBlock - 1).toString(16)}`;
  const prefixHexBare = `0x${input.prefixBlock.toString(16)}`;
  const nextHexBare = `0x${(input.prefixBlock + 1).toString(16)}`;
  const prefixHashLower = input.prefixBlockHash.toLowerCase();
  const prefixTxHashSet = new Set(
    input.prefixTxHashes ? [...input.prefixTxHashes].map((h) => h.toLowerCase()) : [],
  );
  const anvilSem = createSemaphore(4);
  const ANVIL_CHUNK = 6;
  let prefixRevealed = false;

  // Foundry Anvil 1.7.x has two RPC serialization quirks on forked post-Merge
  // mined blocks:
  // 1) eth_simulateV1 with "latest" returns parentHash = 0x00..00.
  // 2) anvil_setPrevRandao populates block.difficulty with prevrandao instead
  //    of post-Merge "0x0", causing ethereumBlockActivityCoverage() to fail
  //    closed and disable incremental sqlPoolPriceActivityScope.
  // Patch ONLY verified local Anvil responses for our materialized prefixBlock
  // so production eth-simulate-v1.ts and ethereum-block-activity.ts stay strict.
  const patchAnvilPrefixResponse = (reqItem: any, resItem: any): void => {
    if (!reqItem || !resItem) return;
    if (reqItem.method === "eth_simulateV1") {
      if (!Array.isArray(resItem.result) || resItem.result.length !== 1) return;
      const b0 = resItem.result[0];
      if (!b0 || typeof b0 !== "object" || b0.parentHash !== ZERO_HASH) return;
      const simNum = typeof b0.number === "string" ? Number(BigInt(b0.number)) : NaN;
      if (simNum === input.prefixBlock + 1) {
        b0.parentHash = prefixHashLower;
      }
      return;
    }
    if (
      (reqItem.method === "eth_getBlockByNumber" || reqItem.method === "eth_getBlockByHash") &&
      resItem.result &&
      typeof resItem.result === "object" &&
      typeof resItem.result.hash === "string" &&
      resItem.result.hash.toLowerCase() === prefixHashLower &&
      resItem.result.difficulty !== "0x0"
    ) {
      resItem.result.difficulty = "0x0";
    }
  };

  const isLatestTag = (tag: unknown): boolean =>
    typeof tag === "string" && (tag.toLowerCase() === "latest" || tag.toLowerCase() === "pending");

  const blockTagTargetsPrefix = (tag: unknown): boolean => {
    if (tag === undefined || tag === null) return true;
    if (typeof tag === "string") {
      const lower = tag.toLowerCase();
      return (
        lower === "latest" ||
        lower === "pending" ||
        lower === prefixHexBare ||
        lower === prefixHashLower ||
        lower === nextHexBare
      );
    }
    if (typeof tag === "object") {
      const obj = tag as Record<string, unknown>;
      if (typeof obj.blockHash === "string") {
        return obj.blockHash.toLowerCase() === prefixHashLower;
      }
      if (typeof obj.blockNumber === "string") {
        return blockTagTargetsPrefix(obj.blockNumber);
      }
    }
    return false;
  };

  const rewriteLatestToAnchor = (item: any): any => {
    if (!item || typeof item !== "object" || !Array.isArray(item.params)) return item;
    const method = typeof item.method === "string" ? item.method : "";
    const params = item.params;
    if (
      (method === "eth_getBlockByNumber" ||
        method === "eth_getBlockReceipts" ||
        method === "eth_getBlockTransactionCountByNumber") &&
      isLatestTag(params[0])
    ) {
      return { ...item, params: [anchorHex, ...params.slice(1)] };
    }
    if (
      (method === "eth_simulateV1" ||
        method === "eth_call" ||
        method === "eth_getBalance" ||
        method === "eth_getCode" ||
        method === "eth_getTransactionCount" ||
        method === "eth_feeHistory") &&
      isLatestTag(params[1])
    ) {
      return { ...item, params: [params[0], anchorHex, ...params.slice(2)] };
    }
    if (method === "eth_getStorageAt" && isLatestTag(params[2])) {
      return { ...item, params: [params[0], params[1], anchorHex, ...params.slice(3)] };
    }
    if (method === "eth_getLogs" && params[0] && typeof params[0] === "object") {
      const filter = params[0] as Record<string, unknown>;
      if (isLatestTag(filter.fromBlock) || isLatestTag(filter.toBlock)) {
        return {
          ...item,
          params: [
            {
              ...filter,
              ...(isLatestTag(filter.fromBlock) ? { fromBlock: anchorHex } : {}),
              ...(isLatestTag(filter.toBlock) ? { toBlock: anchorHex } : {}),
            },
            ...params.slice(1),
          ],
        };
      }
    }
    return item;
  };

  const targetsAnvil = (item: any): boolean => {
    if (!prefixRevealed) return false;
    const method = typeof item?.method === "string" ? item.method : "";
    const params = Array.isArray(item?.params) ? item.params : [];
    if (method === "eth_blockNumber") return true;
    // Inspect ONLY the base block-tag parameter so eth_simulateV1's
    // params[0].blockStateCalls[0].blockOverrides.number (= source + 1)
    // does not misroute historical anchorBlock calls to Anvil.
    if (
      method === "eth_simulateV1" ||
      method === "eth_call" ||
      method === "eth_getBalance" ||
      method === "eth_getCode" ||
      method === "eth_getTransactionCount" ||
      method === "eth_feeHistory"
    ) {
      return blockTagTargetsPrefix(params[1]);
    }
    if (method === "eth_getStorageAt") {
      return blockTagTargetsPrefix(params[2]);
    }
    if (
      method === "eth_getBlockByNumber" ||
      method === "eth_getBlockReceipts" ||
      method === "eth_getBlockTransactionCountByNumber" ||
      method === "eth_getTransactionByBlockNumberAndIndex"
    ) {
      return blockTagTargetsPrefix(params[0]);
    }
    if (
      method === "eth_getBlockByHash" ||
      method === "eth_getBlockTransactionCountByHash" ||
      method === "eth_getTransactionByBlockHashAndIndex"
    ) {
      return typeof params[0] === "string" && params[0].toLowerCase() === prefixHashLower;
    }
    if (method === "eth_getLogs") {
      const filter = params[0];
      if (!filter || typeof filter !== "object") return true;
      if (typeof filter.blockHash === "string") {
        return filter.blockHash.toLowerCase() === prefixHashLower;
      }
      return blockTagTargetsPrefix(filter.toBlock) || blockTagTargetsPrefix(filter.fromBlock);
    }
    if (typeof params[0] === "string" && prefixTxHashSet.has(params[0].toLowerCase())) {
      return true;
    }
    const paramsJson = JSON.stringify(params).toLowerCase();
    return (
      paramsJson.includes(prefixHashLower) ||
      paramsJson.includes('"latest"') ||
      paramsJson.includes('"pending"')
    );
  };

  const forwardAnvil = async (items: readonly any[]): Promise<any[]> => {
    const tasks: Promise<any[]>[] = [];
    for (let i = 0; i < items.length; i += ANVIL_CHUNK) {
      const chunk = items.slice(i, i + ANVIL_CHUNK);
      tasks.push(
        anvilSem(async () => {
          const out = await postJsonRpc(input.anvilRpcUrl, chunk, 180_000);
          const arr = Array.isArray(out) ? out : chunk.map(() => out);
          for (let k = 0; k < chunk.length; k++) {
            patchAnvilPrefixResponse(chunk[k], arr[k]);
          }
          return arr;
        }),
      );
    }
    const parts = await Promise.all(tasks);
    return parts.flat();
  };

  const server = createHttpServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let parsed: any;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }
    try {
      if (Array.isArray(parsed)) {
        const out = new Array(parsed.length);
        const anvilItems: any[] = [];
        const anvilIdx: number[] = [];
        const upItems: any[] = [];
        const upIdx: number[] = [];
        for (let i = 0; i < parsed.length; i++) {
          const item = parsed[i];
          if (!prefixRevealed && item?.method === "eth_blockNumber") {
            out[i] = { jsonrpc: "2.0", id: item.id ?? null, result: anchorHex };
          } else if (!prefixRevealed) {
            upItems.push(rewriteLatestToAnchor(item));
            upIdx.push(i);
          } else if (targetsAnvil(item)) {
            anvilItems.push(item);
            anvilIdx.push(i);
          } else {
            upItems.push(item);
            upIdx.push(i);
          }
        }
        const [anvilRes, upRes] = await Promise.all([
          anvilItems.length > 0 ? forwardAnvil(anvilItems) : Promise.resolve([]),
          upItems.length > 0 ? postJsonRpc(input.upstreamRpcUrl, upItems, 180_000) : Promise.resolve([]),
        ]);
        for (let j = 0; j < anvilIdx.length; j++) out[anvilIdx[j]!] = anvilRes[j];
        const upArr = Array.isArray(upRes) ? upRes : upIdx.map(() => upRes);
        for (let j = 0; j < upIdx.length; j++) out[upIdx[j]!] = upArr[j];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(out));
      } else if (!prefixRevealed && parsed?.method === "eth_blockNumber") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, result: anchorHex }));
      } else if (!prefixRevealed) {
        const reply = await postJsonRpc(input.upstreamRpcUrl, rewriteLatestToAnchor(parsed), 180_000);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply));
      } else {
        const toAnvil = targetsAnvil(parsed);
        const reply = toAnvil
          ? await anvilSem(() => postJsonRpc(input.anvilRpcUrl, parsed, 180_000))
          : await postJsonRpc(input.upstreamRpcUrl, parsed, 180_000);
        if (toAnvil) patchAnvilPrefixResponse(parsed, reply);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply));
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), input.upstreamRpcUrl);
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: Array.isArray(parsed) ? null : parsed?.id ?? null,
        error: { code: -32000, message: msg },
      }));
    }
  });
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  server.requestTimeout = 300_000;

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(input.port, "127.0.0.1", () => resolveListen());
  });
  return {
    server,
    revealPrefixBlock() {
      prefixRevealed = true;
    },
  };
}

function summarizeReplayEvents(
  eventsPath: string,
  allRecorded: readonly any[],
): {
  readonly bestSimGrossProfitWei: string;
  readonly bestSubmittedNetEvWei: string;
  readonly simPositiveCount: number;
} {
  let bestSim = 0n;
  let simPositiveCount = 0;
  let bestSubmittedNetEv = 0n;

  for (const sub of allRecorded) {
    try {
      const gross = BigInt(sub?.expectedProfitEth ?? sub?.netProfit ?? "0");
      if (gross > 0n) simPositiveCount++;
      if (gross > bestSim) bestSim = gross;
      let net = BigInt(sub?.netEvWei ?? sub?.netProfit ?? "0");
      if (net === 0n && gross > 0n && sub?.gasUsed !== undefined && sub?.maxBaseFeePerGas !== undefined) {
        const gasCost = BigInt(sub.gasUsed) * BigInt(sub.maxBaseFeePerGas);
        const bribe = BigInt(sub?.bribeWei ?? "0");
        const estNet = gross - gasCost - bribe;
        if (estNet > 0n) net = estNet;
      }
      if (net > bestSubmittedNetEv) bestSubmittedNetEv = net;
    } catch {
      // Ignore malformed BigInt fields.
    }
  }

  if (existsSync(eventsPath)) {
    const lines = readFileSync(eventsPath, "utf8").split("\n");
    for (const line of lines) {
      if (!line) continue;
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        (ev?.type === "pipeline_dropped" && ev?.stage === "submit_gate") ||
        (ev?.type === "simulation_result" && (ev?.success === true || ev?.ok === true))
      ) {
        try {
          const val = BigInt(ev.expected_profit_eth ?? ev.simulated_profit ?? ev.net_profit ?? "0");
          if (val > 0n) {
            simPositiveCount++;
            if (val > bestSim) bestSim = val;
          }
        } catch {
          // Ignore malformed event amounts.
        }
      }
    }
  }

  return {
    bestSimGrossProfitWei: bestSim.toString(),
    bestSubmittedNetEvWei: bestSubmittedNetEv.toString(),
    simPositiveCount,
  };
}

const CHILD_LOG_TAIL_MAX_CHARS = 65_536;

export function resolveChildNodeArgsWithHeapFloor(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  parentArgs: readonly string[] = process.execArgv,
  availableBytes = process.availableMemory(),
): readonly string[] {
  const limit = (tokens: readonly string[]) =>
    /(?:^|\s)--max[-_]old[-_]space[-_]size(?:[-_]percentage)?(?:=|\s+)\d+(?=\s|$)/.exec(tokens.join(" "))?.[0].trim();
  // Child CLI wins over NODE_OPTIONS. Inherit only the parent's explicit V8
  // heap policy, never its loader, inspector, evaluation or test flags.
  if (limit(args) || limit([(env.NODE_OPTIONS ?? "").replaceAll('"', "")])) return args;
  const inherited = limit(parentArgs);
  if (inherited) return [inherited.replace(/\s+/, "="), ...args];
  // availableMemory accounts for cgroups and other processes. Leave room for native data.
  const mb = Math.min(8192, Math.floor(availableBytes * 0.75 / (1024 * 1024)));
  return mb > 0 ? [`--max-old-space-size=${mb}`, ...args] : args;
}

async function runChildTsxProcess(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  rpcUrl: string,
  label: string,
): Promise<void> {
  const spawnArgs = resolveChildNodeArgsWithHeapFloor(args, env);
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    const child = spawn(process.execPath, [...spawnArgs], {
      cwd: listenerRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let logTail = "";
    const forward = (stream: NodeJS.ReadableStream, dest: NodeJS.WriteStream) => {
      let pending = "";
      let dropping = false;
      stream.setEncoding("utf8");
      // Redact whole lines so a credential split across chunks cannot leak.
      stream.on("data", (chunk: string) => {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          const safe = dropping || line.length > CHILD_LOG_TAIL_MAX_CHARS
            ? "[oversized output omitted]" : redactSecrets(line, rpcUrl);
          dropping = false;
          logTail = (logTail + safe + "\n").slice(-CHILD_LOG_TAIL_MAX_CHARS);
          dest.write(safe + "\n");
        }
        if (pending.length > CHILD_LOG_TAIL_MAX_CHARS) dropping = true;
        if (dropping) pending = "";
      });
      stream.on("end", () => {
        if (!pending) return;
        const safe = redactSecrets(pending, rpcUrl);
        logTail = (logTail + safe).slice(-CHILD_LOG_TAIL_MAX_CHARS);
        dest.write(safe);
      });
    };
    forward(child.stdout, process.stdout);
    forward(child.stderr, process.stderr);
    child.on("error", rejectSpawn);
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolveSpawn();
      } else {
        const tail = logTail.trim().slice(-600);
        rejectSpawn(
          new Error(`${label} exited with code ${code ?? "null"} signal=${signal ?? "none"}${tail ? `: ${tail}` : ""}`),
        );
      }
    });
  });
}

function formatEth(weiStr: string): string {
  const wei = BigInt(weiStr);
  const sign = wei < 0n ? "-" : "";
  const abs = wei < 0n ? -wei : wei;
  const whole = abs / 10n ** 18n;
  const frac = (abs % 10n ** 18n).toString().padStart(18, "0").slice(0, 6);
  return `${sign}${whole}.${frac}`;
}

function formatTopGrossGainPct(
  actualWeiStr: string,
  topWeiStr: string | null | undefined,
): string | null {
  if (topWeiStr === null || topWeiStr === undefined) return null;
  const top = BigInt(topWeiStr);
  if (top <= 0n) return null;
  const actual = BigInt(actualWeiStr);
  const diff = actual - top;
  const sign = diff < 0n ? "-" : "+";
  const absDiff = diff < 0n ? -diff : diff;
  const scaled = (absDiff * 1_000_000n + top / 2n) / top;
  const whole = scaled / 10_000n;
  const frac = (scaled % 10_000n).toString().padStart(4, "0");
  return `${sign}${whole}.${frac}%`;
}

function primaryVictim(rec: CompetitorTriageRecord): string | null {
  return rec.strategyKind === "BACKRUN" && rec.backrunSubkind === "BACKRUN_PRIMARY" && rec.victimTxHash
    ? rec.victimTxHash : null;
}

export function stage3ReplayTarget(rec: CompetitorTriageRecord) {
  const targetBlock = rec.replayTargetBlock;
  assert(targetBlock !== null, "missing replay target");
  const backrunVictimTx = primaryVictim(rec);
  const prefixThroughIndex = backrunVictimTx ? null : rec.prefixThroughIndex;
  const prefixTxIndices = backrunVictimTx ? null : rec.prefixTxIndices;
  const anchorBlock = targetBlock - (backrunVictimTx || prefixThroughIndex !== null || prefixTxIndices?.length ? 1 : 2);
  return { targetBlock, backrunVictimTx, prefixThroughIndex, prefixTxIndices, anchorBlock };
}

export function replayGroupKey(rec: CompetitorTriageRecord): string {
  if (rec.replayTargetBlock === null) return "";
  if (primaryVictim(rec)) return `${rec.replayTargetBlock}:backrun:${rec.victimTxHash}`;
  const sliceKey =
    rec.prefixTxIndices && rec.prefixTxIndices.length > 0
      ? `s_${rec.prefixTxIndices.join("_")}`
      : String(rec.prefixThroughIndex ?? "top");
  return `${rec.replayTargetBlock}:${sliceKey}`;
}

export function liveLaneForRecord(rec: CompetitorTriageRecord, strategy?: string | null): LiveLaneStatus {
  if (rec.strategyKind === "EXCLUDED") return "EXCLUDED";
  if (rec.strategyKind === "UNKNOWN") return "UNKNOWN";
  if (strategy === null) return "UNKNOWN";
  if (strategy && PRODUCTION_LIVE_STRATEGIES.some(name => name === strategy)) {
    const backrun = permitModeForLiveStrategy(strategy) === "backrun";
    if (rec.strategyKind === "BLOCKSCAN" && backrun) return "BLOCKSCAN_DISABLED";
    if (rec.strategyKind === "BACKRUN" && (!backrun || strategy === "state-stream")) return "BACKRUN_DISABLED";
  }
  if (rec.strategyKind === "BACKRUN") return "BACKRUN_ENABLED";
  return "BLOCKSCAN_ENABLED";
}

function parseSafeBigIntField(val: unknown): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isSafeInteger(val)) return BigInt(val);
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^-?\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  return 0n;
}

export interface ReplayExecutionSummary {
  readonly replayRunDir: string;
  readonly outcome: string | null;
  readonly bestSimGrossWei: string;
  readonly bestCoarseGrossWei?: string;
  readonly bestFinalSimGrossWei?: string;
  readonly finalSimSuccessCount?: number;
  readonly bestProductionNetEvWei?: string;
  readonly bestDryRunAcceptedNetEvWei?: string;
  readonly bestLiveSubmittedNetEvWei?: string;
  readonly bestIncludedOnChainNetEvWei?: string;
  readonly channelAcceptedCount?: number;
  readonly channelRejectedCount?: number;
  readonly submissionStage?: ReplaySubmissionStage;
  readonly terminalOutcome?: string | null;
  readonly prefixCompleteness?: string | null;
  readonly bestSubmittedNetEvWei: string;
  readonly simPositiveCount: number;
  readonly canonicalWarmStateDir: string | null;
  readonly stateStreamReplay?: StateStreamBatchReplaySummary | null;
  readonly mevShareReplay?: Record<string, unknown> | null;
  readonly error: string | null;
}

export type StateStreamCliTimingMode = "wall-1x" | "event-overlap" | "sequential";

/**
 * Parse and strictly validate `--state-stream-timing <wall-1x|event-overlap|sequential>`.
 * Defaults to `"wall-1x"` in `--live-run` batch mode (real-speed preemption) and
 * `"event-overlap"` for standalone synthetic single-block `--state-stream-replay-file` runs.
 */
export function parseStateStreamTimingFlag(
  raw: string | boolean | readonly string[] | undefined,
  opts?: { readonly isLiveRun?: boolean; readonly defaultMode?: StateStreamCliTimingMode },
): StateStreamCliTimingMode {
  const fallback: StateStreamCliTimingMode =
    opts?.defaultMode ?? (opts?.isLiveRun ? "wall-1x" : "event-overlap");
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw !== "string") {
    throw new Error(
      `Invalid --state-stream-timing: ${String(raw)} (expected wall-1x, event-overlap, or sequential)`,
    );
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "wall-1x" || normalized === "event-overlap" || normalized === "sequential") {
    return normalized;
  }
  throw new Error(
    `Invalid --state-stream-timing: ${raw} (expected wall-1x, event-overlap, or sequential)`,
  );
}

export interface StateStreamBatchReplaySummary {
  readonly targetBlock: number;
  readonly streamName: string;
  readonly replayRunDir: string;
  readonly timingMode?: StateStreamCliTimingMode;
  readonly replayable: boolean;
  readonly refusalReason: string | null;
  readonly framesInput: number;
  readonly framesEvaluated: number;
  readonly wavesDispatched: number;
  readonly loweredWaveCount: number;
  readonly loweredWaveRate: number | null;
  readonly withinBudgetWaveCount: number;
  readonly evalTimeoutMs: number;
  readonly maxWaveEvalMs: number;
  readonly bestGrossWei: string;
  readonly bestBidWei: string;
  readonly bestNetWei: string;
  readonly bestGasUsed: string;
  readonly bestLoweredMode: string | null;
  readonly wallElapsedMs: number;
  readonly error: string | null;
}

export interface StateStreamBatchReplayAggregate {
  readonly enabled: boolean;
  readonly framesAvailable: boolean;
  readonly sourceRunId: string | null;
  readonly sourcePath: string | null;
  readonly truncated: boolean;
  readonly hasIncompleteData: boolean;
  readonly completenessStatus: "complete" | "incomplete_unknown";
  readonly recordingGapCount: number;
  readonly missingLifecycleFrameCount: number;
  readonly bundlesRecorded: number;
  readonly bundlesSelected: number;
  readonly bundlesExecuted: number;
  readonly bundlesReplayable: number;
  readonly totalFramesInput: number;
  readonly totalFramesEvaluated: number;
  readonly totalWavesDispatched: number;
  readonly totalLoweredWaves: number;
  readonly loweredWaveRate: number | null;
  readonly totalWithinBudgetWaves: number;
  readonly withinBudgetWaveRate: number | null;
  readonly maxWaveEvalMs: number;
  readonly bestGrossWei: string;
  readonly bestGrossEth: string;
  readonly bestBidWei: string;
  readonly bestBidEth: string;
  readonly bestNetWei: string;
  readonly bestNetEth: string;
}

/**
 * Parse `logs/state-stream-replay-summary.json` emitted by single-block
 * `--state-stream-replay-file` execution into a compact batch metrics summary.
 */
export function parseStateStreamReplaySummary(
  summary: any,
  replayRunDir: string,
  fallback?: { readonly targetBlock?: number; readonly streamName?: string },
): StateStreamBatchReplaySummary {
  const targetBlock =
    typeof summary?.targetBlock === "number" && Number.isSafeInteger(summary.targetBlock)
      ? summary.targetBlock
      : (fallback?.targetBlock ?? 0);
  const streamName =
    typeof summary?.streamName === "string" && summary.streamName.trim()
      ? summary.streamName.trim()
      : (fallback?.streamName ?? "bombora");
  const evalTimeoutMs =
    typeof summary?.effectivePolicy?.evalTimeoutMs === "number" && Number.isFinite(summary.effectivePolicy.evalTimeoutMs)
      ? summary.effectivePolicy.evalTimeoutMs
      : 280;
  const rawWaves: readonly any[] = Array.isArray(summary?.waves) ? summary.waves : [];
  const wavesDispatched =
    typeof summary?.wavesDispatched === "number" && Number.isSafeInteger(summary.wavesDispatched)
      ? summary.wavesDispatched
      : rawWaves.length;

  let loweredFromWaves = 0;
  let withinBudgetWaveCount = 0;
  let maxEvalFromWaves = 0;
  let bestBidFromWaves = 0n;
  let bestGasFromWaves = 0n;
  let bestLoweredFromWaves: string | null = null;
  let hasWave = false;

  for (const w of rawWaves) {
    const lm = typeof w?.loweredMode === "string" && w.loweredMode.length > 0 ? w.loweredMode : null;
    if (lm !== null) loweredFromWaves++;
    const em = typeof w?.evalMs === "number" && Number.isFinite(w.evalMs) ? w.evalMs : null;
    if (em !== null) {
      if (em <= evalTimeoutMs) withinBudgetWaveCount++;
      if (em > maxEvalFromWaves) maxEvalFromWaves = em;
    }
    const bid = parseSafeBigIntField(w?.coinbaseBidWei);
    const gas = parseSafeBigIntField(w?.gasUsed);
    if (
      !hasWave ||
      bid > bestBidFromWaves ||
      (bid === bestBidFromWaves &&
        ((lm !== null && bestLoweredFromWaves === null) ||
          (gas > 0n && (bestGasFromWaves === 0n || gas < bestGasFromWaves))))
    ) {
      hasWave = true;
      bestBidFromWaves = bid;
      bestGasFromWaves = gas;
      bestLoweredFromWaves = lm;
    }
  }

  const loweredWaveCount =
    typeof summary?.loweredWaveCount === "number" && Number.isSafeInteger(summary.loweredWaveCount)
      ? summary.loweredWaveCount
      : loweredFromWaves;
  const maxWaveEvalMs =
    typeof summary?.maxWaveEvalMs === "number" && Number.isFinite(summary.maxWaveEvalMs)
      ? summary.maxWaveEvalMs
      : Math.round(maxEvalFromWaves * 10) / 10;
  const bestGrossWei = parseSafeBigIntField(summary?.bestGrossWei).toString();
  const bestNetWei = parseSafeBigIntField(summary?.bestNetWei).toString();
  const bestBidWei =
    summary?.bestBidWei !== undefined
      ? parseSafeBigIntField(summary.bestBidWei).toString()
      : bestBidFromWaves.toString();
  const bestGasUsed =
    summary?.bestGasUsed !== undefined
      ? parseSafeBigIntField(summary.bestGasUsed).toString()
      : bestGasFromWaves.toString();
  const bestLoweredMode =
    typeof summary?.bestLoweredMode === "string" && summary.bestLoweredMode.length > 0
      ? summary.bestLoweredMode
      : bestLoweredFromWaves;

  const parsedTimingMode =
    summary?.timingMode === "wall-1x" ||
    summary?.timingMode === "event-overlap" ||
    summary?.timingMode === "sequential"
      ? (summary.timingMode as StateStreamCliTimingMode)
      : undefined;

  return Object.freeze({
    targetBlock,
    streamName,
    replayRunDir,
    ...(parsedTimingMode !== undefined ? { timingMode: parsedTimingMode } : {}),
    replayable: Boolean(summary?.replayable),
    refusalReason: typeof summary?.refusalReason === "string" ? summary.refusalReason : null,
    framesInput: Number(summary?.framesInput ?? 0),
    framesEvaluated: Number(summary?.framesEvaluated ?? 0),
    wavesDispatched,
    loweredWaveCount,
    loweredWaveRate: wavesDispatched > 0 ? Math.round((loweredWaveCount / wavesDispatched) * 1000) / 1000 : null,
    withinBudgetWaveCount,
    evalTimeoutMs,
    maxWaveEvalMs,
    bestGrossWei,
    bestBidWei,
    bestNetWei,
    bestGasUsed,
    bestLoweredMode,
    wallElapsedMs: Number(summary?.wallElapsedMs ?? 0),
    error: null,
  });
}

/**
 * Selects which recorded live State-Stream bundles `--live-run` should replay automatically:
 *   1. Explicit `--from-block`/`--to-block` or explicit `--state-stream-frames-file`: all matching bundles.
 *   2. Otherwise, bundles on blocks that had live `state-stream-shadow.jsonl` waves OR `SEEN_STATE_STREAM` victims.
 *   3. If a live run recorded frames but dispatched 0 waves, falls back to the first `fallbackMaxBlocks`
 *      recorded blocks so post-run replay still evaluates recorded frames against workspace changes.
 */
export function selectLiveRunStateStreamReplayBundles(input: {
  readonly loaded: LoadedLiveRunStateStreamFrames;
  readonly shadowClues: readonly StateStreamShadowClue[];
  readonly seenStateStreamBlocks?: ReadonlySet<number>;
  readonly explicitBlockFilter?: boolean;
  readonly explicitFramesFile?: boolean;
  readonly fallbackMaxBlocks?: number;
}): readonly HistoricalStateStreamReplayBundle[] {
  if (!input.loaded.available || input.loaded.bundles.length === 0) {
    return Object.freeze([]);
  }
  if (input.explicitBlockFilter || input.explicitFramesFile) {
    return input.loaded.bundles;
  }
  const priorityBlocks = new Set<number>();
  for (const clue of input.shadowClues) {
    if (Number.isSafeInteger(clue.targetBlock) && clue.targetBlock >= 1) {
      priorityBlocks.add(clue.targetBlock);
    }
  }
  if (input.seenStateStreamBlocks) {
    for (const blk of input.seenStateStreamBlocks) {
      if (Number.isSafeInteger(blk) && blk >= 1) priorityBlocks.add(blk);
    }
  }
  if (priorityBlocks.size > 0) {
    const matched = input.loaded.bundles.filter((b) => priorityBlocks.has(b.parentBlock + 1));
    if (matched.length > 0) return Object.freeze(matched);
  }
  const maxBlocks = Math.max(1, Math.floor(input.fallbackMaxBlocks ?? 20));
  const keptBlocks = new Set<number>();
  const out: HistoricalStateStreamReplayBundle[] = [];
  for (const b of input.loaded.bundles) {
    const blk = b.parentBlock + 1;
    if (!keptBlocks.has(blk)) {
      if (keptBlocks.size >= maxBlocks) continue;
      keptBlocks.add(blk);
    }
    out.push(b);
  }
  return Object.freeze(out);
}

export function summarizeStateStreamBatchReplays(input: {
  readonly enabled: boolean;
  readonly loaded: LoadedLiveRunStateStreamFrames | null;
  readonly selectedCount: number;
  readonly results: readonly StateStreamBatchReplaySummary[];
}): StateStreamBatchReplayAggregate {
  let bundlesReplayable = 0;
  let totalFramesInput = 0;
  let totalFramesEvaluated = 0;
  let totalWavesDispatched = 0;
  let totalLoweredWaves = 0;
  let totalWithinBudgetWaves = 0;
  let maxWaveEvalMs = 0;
  let bestGrossWei = 0n;
  let bestBidWei = 0n;
  let bestNetWei = 0n;

  for (const r of input.results) {
    if (r.replayable) bundlesReplayable++;
    totalFramesInput += r.framesInput;
    totalFramesEvaluated += r.framesEvaluated;
    totalWavesDispatched += r.wavesDispatched;
    totalLoweredWaves += r.loweredWaveCount;
    totalWithinBudgetWaves += r.withinBudgetWaveCount;
    if (r.maxWaveEvalMs > maxWaveEvalMs) maxWaveEvalMs = r.maxWaveEvalMs;
    const g = parseSafeBigIntField(r.bestGrossWei);
    const b = parseSafeBigIntField(r.bestBidWei);
    const n = parseSafeBigIntField(r.bestNetWei);
    if (g > bestGrossWei) bestGrossWei = g;
    if (b > bestBidWei) bestBidWei = b;
    if (n > bestNetWei) bestNetWei = n;
  }

  const hasIncompleteData = Boolean(
    input.loaded?.truncated ||
      input.loaded?.hasIncompleteData ||
      input.loaded?.completenessStatus === "incomplete_unknown",
  );
  const completenessStatus: "complete" | "incomplete_unknown" = hasIncompleteData
    ? "incomplete_unknown"
    : "complete";
  const recordingGapCount = input.loaded?.recordingGaps?.length ?? 0;
  const missingLifecycleFrameCount = input.loaded?.missingLifecycleKeys?.length ?? 0;

  return Object.freeze({
    enabled: input.enabled,
    framesAvailable: Boolean(input.loaded?.available),
    sourceRunId: input.loaded?.sourceRunId ?? null,
    sourcePath: input.loaded?.sourcePath ?? null,
    truncated: Boolean(input.loaded?.truncated),
    hasIncompleteData,
    completenessStatus,
    recordingGapCount,
    missingLifecycleFrameCount,
    bundlesRecorded: input.loaded?.bundles.length ?? 0,
    bundlesSelected: input.selectedCount,
    bundlesExecuted: input.results.length,
    bundlesReplayable,
    totalFramesInput,
    totalFramesEvaluated,
    totalWavesDispatched,
    totalLoweredWaves,
    loweredWaveRate:
      totalWavesDispatched > 0
        ? Math.round((totalLoweredWaves / totalWavesDispatched) * 1000) / 1000
        : null,
    totalWithinBudgetWaves,
    withinBudgetWaveRate:
      totalWavesDispatched > 0
        ? Math.round((totalWithinBudgetWaves / totalWavesDispatched) * 1000) / 1000
        : null,
    maxWaveEvalMs,
    bestGrossWei: bestGrossWei.toString(),
    bestGrossEth: formatEth(bestGrossWei.toString()),
    bestBidWei: bestBidWei.toString(),
    bestBidEth: formatEth(bestBidWei.toString()),
    bestNetWei: bestNetWei.toString(),
    bestNetEth: formatEth(bestNetWei.toString()),
  });
}

/**
 * Parse `logs/backrun-replay-summary.json` emitted by `--backrun-victim-tx` replay.
 * Delegates to the single canonical `classifyReplaySubmissionSummary` in `orderflow/observed-orderflow-journal.ts`
 * (re-exported from `orderflow/orderflow-evidence.ts`) so coarse solver gross, final-sim candidate EV,
 * channel rejection, dry-run acceptance, live submission receipts, and on-chain inclusion are strictly separated (`R01`).
 */
export function parseBackrunReplaySummary(
  summary: any,
  replayRunDir: string,
): ReplayExecutionSummary {
  const classified = classifyReplaySubmissionSummary(summary);
  const defaultWarmState = join(replayRunDir, "state");
  const canonicalWarmStateDir =
    typeof summary?.canonicalWarmStateDir === "string"
      ? summary.canonicalWarmStateDir
      : existsSync(join(defaultWarmState, "continuation", "current.bin"))
        ? defaultWarmState
        : null;

  return {
    replayRunDir,
    outcome: classified.outcome,
    bestSimGrossWei: classified.bestSimGrossWei,
    bestCoarseGrossWei: classified.bestCoarseGrossWei,
    bestFinalSimGrossWei: classified.bestFinalSimGrossWei,
    finalSimSuccessCount: classified.finalSimSuccessCount,
    bestProductionNetEvWei: classified.bestProductionNetEvWei,
    bestDryRunAcceptedNetEvWei: classified.bestDryRunAcceptedNetEvWei,
    bestLiveSubmittedNetEvWei: classified.bestLiveSubmittedNetEvWei,
    bestIncludedOnChainNetEvWei: classified.bestIncludedOnChainNetEvWei,
    channelAcceptedCount: classified.channelAcceptedCount,
    channelRejectedCount: classified.channelRejectedCount,
    submissionStage: classified.submissionStage,
    terminalOutcome: classified.outcome,
    prefixCompleteness: summary?.prefixCompleteness ?? null,
    bestSubmittedNetEvWei: classified.bestSubmittedNetEvWei,
    simPositiveCount: classified.simPositiveCount,
    canonicalWarmStateDir,
    ...(summary?.mevShareReplay && typeof summary.mevShareReplay === "object"
      ? { mevShareReplay: summary.mevShareReplay as Record<string, unknown> }
      : {}),
    error: null,
  };
}

function classifyTriageStaticGap(
  rec: CompetitorTriageRecord,
  readyStatus: TxReadyResolutionStatus,
): CompetitorCoreVerdict {
  if (rec.strategyKind === "EXCLUDED") {
    return rec.exclusionReason ?? "EXCLUDED_INVENTORY_SPEND";
  }
  if (readyStatus === "OUT_OF_PARQUET_RANGE" || readyStatus === "NO_COVERING_READY") {
    return "READY_OUT_OF_RANGE";
  }
  if (!rec.coverage || rec.legs.length === 0) return "GAP_NO_PROTOCOL_LEGS";
  if (rec.coverage.routeVerdict !== "ALL_COVERED") return rec.coverage.routeVerdict;
  if (!rec.cycleClosed) return "GAP_UNCAPTURED_NON_SWAP_LEG";
  return "ALL_COVERED_TRIAGE_ONLY";
}

const EIP6780_CANCUN_BLOCK = 19_426_587;

export async function readReplayExecutorCode(
  rpcUrl: string,
  address: string,
  anchor: number,
  cache?: Map<string, string | undefined>,
): Promise<string | undefined> {
  const cacheKey = `${rpcUrl}|${address.toLowerCase()}|${anchor}`;
  if (cache?.has(cacheKey)) {
    return cache.get(cacheKey);
  }
  const resp = await postJsonRpc(rpcUrl, {
    jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [address, `0x${anchor.toString(16)}`],
  });
  assert(typeof resp?.result === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(resp.result), "eth_getCode failed at replay anchor");
  const code = resp.result === "0x" ? undefined : resp.result.toLowerCase();
  cache?.set(cacheKey, code);
  return code;
}

/**
 * EIP-6780 (Cancun, block >= 19,426,587) guarantees existing contract bytecode cannot be
 * destroyed or replaced across blocks. When minAnchor and maxAnchor have identical non-empty
 * deployed bytecode post-Cancun, all intermediate anchors share that exact bytecode in 2 RPCs.
 */
async function primePostCancunExecutorCodeRange(
  rpcUrl: string,
  address: string,
  anchors: readonly number[],
  cache: Map<string, string | undefined>,
): Promise<void> {
  const postCancun = anchors.filter((a) => Number.isSafeInteger(a) && a >= EIP6780_CANCUN_BLOCK);
  if (postCancun.length < 3) return;
  const minAnchor = Math.min(...postCancun);
  const maxAnchor = Math.max(...postCancun);
  if (minAnchor === maxAnchor) return;
  const [minCode, maxCode] = await Promise.all([
    readReplayExecutorCode(rpcUrl, address, minAnchor, cache),
    readReplayExecutorCode(rpcUrl, address, maxAnchor, cache),
  ]);
  if (minCode !== undefined && minCode === maxCode) {
    const addrLower = address.toLowerCase();
    for (const a of postCancun) {
      cache.set(`${rpcUrl}|${addrLower}|${a}`, minCode);
    }
  }
}

async function fetchTxBlockNumber(
  rpcUrl: string,
  txHash: string,
  blockCache?: BlockRpcCache,
): Promise<number> {
  if (blockCache && blockCache.size > 0) {
    const hashLower = txHash.toLowerCase();
    for (const [blkNum, entry] of blockCache.entries()) {
      const txs = Array.isArray(entry.block?.transactions) ? entry.block.transactions : [];
      if (txs.some((t: any) => String(typeof t === "string" ? t : t?.hash ?? "").toLowerCase() === hashLower)) {
        return blkNum;
      }
      if (entry.receipts.some((r: any) => String(r?.transactionHash ?? "").toLowerCase() === hashLower)) {
        return blkNum;
      }
    }
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_getTransactionReceipt",
          params: [txHash],
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { result?: { blockNumber?: string }; error?: { message?: string } };
      if (json.error) throw new Error(json.error.message ?? "RPC error");
      assert(json.result?.blockNumber, `Receipt missing blockNumber for ${txHash}`);
      return Number(BigInt(json.result.blockNumber));
    } catch (err) {
      if (attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
  }
  throw new Error(`Failed to resolve blockNumber for ${txHash}`);
}

const MANUAL_LIVE_RUNS_ROOT = "/opt/mev-cloud/manual-live/runs";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function selectReplayOrderflowWindowIndex(input: {
  readonly isLiveRunMode: boolean;
  readonly standaloneOrderflowIndex: IndexedOrderflowWindow | null;
  readonly liveRunOrderflowIndex: IndexedOrderflowWindow | null;
  readonly pkgOrderflowIndex: IndexedOrderflowWindow | null;
}): IndexedOrderflowWindow | null {
  if (input.standaloneOrderflowIndex !== null) {
    return input.standaloneOrderflowIndex;
  }
  if (input.isLiveRunMode) {
    // Under `--live-run`, the specified run's resolved orderflow-journal is authoritative;
    // never allow an unverified shared snapshot window to override or backfill it.
    return input.liveRunOrderflowIndex;
  }
  return input.pkgOrderflowIndex;
}

export function appendChildOrderflowEvidenceArgs(
  args: string[],
  input: {
    readonly orderflowWindowFile?: string;
    readonly explicitOrderflowJournalDir?: string;
    readonly resolvedLiveRunJournalDir?: string;
  },
): void {
  if (input.orderflowWindowFile !== undefined) {
    args.push("--orderflow-window", input.orderflowWindowFile);
    return;
  }
  const journalDir = input.explicitOrderflowJournalDir ?? input.resolvedLiveRunJournalDir;
  if (journalDir !== undefined) {
    args.push("--orderflow-journal-dir", journalDir);
  }
}

export function resolveChildSingleOrderflowIndex(input: {
  readonly explicitOrderflowWindowFile?: string;
  readonly explicitOrderflowJournalDir?: string;
  readonly loadExplicitIndex: () => IndexedOrderflowWindow | null;
  readonly loadSnapshotWindowIndex: () => IndexedOrderflowWindow | null;
}): IndexedOrderflowWindow | null {
  const hasExplicitSource =
    input.explicitOrderflowWindowFile !== undefined ||
    input.explicitOrderflowJournalDir !== undefined;
  if (hasExplicitSource) {
    return input.loadExplicitIndex();
  }
  return input.loadSnapshotWindowIndex();
}

export interface LiveRunReleaseLockSudoLookupResult {
  readonly runDir?: string | null;
  readonly candidates?: readonly string[];
  readonly expectedReleaseSha256s?: readonly string[];
  readonly hasDeclaredReleaseMetadata?: boolean;
  readonly profileErrors?: readonly string[];
}

export interface LiveRunReleaseLockResolution {
  readonly liveRunSpec: string;
  readonly resolvedRunDir?: string;
  readonly runtimeSourceMode: RuntimeCodeSourceMode;
  readonly releaseDir?: string;
  readonly expectedReleaseSha256?: string;
  readonly actualReleaseSha256?: string;
  readonly hasDeclaredReleaseMetadata: boolean;
  readonly requiresSealedRelease: boolean;
}

function isValidSealedReleaseDir(candidateDir: string | null | undefined): string | undefined {
  if (typeof candidateDir !== "string" || candidateDir.trim().length === 0) return undefined;
  const dir = resolve(candidateDir.trim());
  if (
    existsSync(join(dir, "acceptance", "activation.json")) &&
    existsSync(join(dir, "runtime", "listener", "src", "searcher", "live-dryrun-replay-cli.ts"))
  ) {
    return dir;
  }
  return undefined;
}

function isDirDirectlyReadable(dirPath: string): boolean {
  try {
    accessSync(dirPath, fsConstants.R_OK | fsConstants.X_OK);
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isManualLiveRunsPath(pathValue: string | undefined): boolean {
  if (!pathValue) return false;
  const normalized = resolve(pathValue);
  return normalized === MANUAL_LIVE_RUNS_ROOT || normalized.startsWith(`${MANUAL_LIVE_RUNS_ROOT}/`);
}

function isPermissionDeniedPath(pathValue: string): boolean {
  try {
    accessSync(pathValue, fsConstants.R_OK | fsConstants.X_OK);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EACCES" || code === "EPERM";
  }
}

/**
 * Verifies `<releaseDir>/release.json` against an expected SHA-256 hex digest (matching
 * `bounded-live-launcher.mjs` `request.releaseSha256` / `profile.releaseSha256`).
 * Fails closed when `expectedReleaseSha256` is supplied and `release.json` is missing or mismatches.
 */
export function verifySealedReleaseSha256(
  releaseDir: string,
  expectedReleaseSha256?: string,
): string | undefined {
  const manifestPath = join(resolve(releaseDir), "release.json");
  const manifestExists = existsSync(manifestPath);
  if (expectedReleaseSha256 !== undefined) {
    const expected = expectedReleaseSha256.trim().toLowerCase();
    assert(
      SHA256_HEX_RE.test(expected),
      `Invalid recorded releaseSha256 for sealed release ${releaseDir}: ${expectedReleaseSha256}`,
    );
    assert(
      manifestExists,
      `Sealed release ${releaseDir} is missing release.json required to verify releaseSha256 ${expected}`,
    );
    const actual = createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
    assert(
      actual === expected,
      `Sealed release ${releaseDir} release.json sha256 mismatch: expected ${expected}, got ${actual}`,
    );
    return actual;
  }
  if (!manifestExists) return undefined;
  return createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
}

/**
 * Rewrites `--live-run` in delegated child CLI arguments from relative/symbolic selectors
 * (`latest`, `active`, bare run IDs) to the single pre-resolved absolute `resolvedRunDir` so the
 * delegated release CLI can never re-resolve a different run than the one whose release was locked.
 */
export function rewriteDelegatedLiveRunArgs(
  rawArgs: readonly string[],
  resolvedRunDir: string,
  options?: {
    readonly releaseDir?: string;
    readonly runtimeSource?: RuntimeCodeSourceMode;
  },
): readonly string[] {
  const lockedRunDir = resolve(resolvedRunDir);
  const rewritten: string[] = [];
  let sawReleaseDir = false;
  let sawRuntimeSource = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const tok = rawArgs[i]!;
    if (tok === "--live-run") {
      rewritten.push("--live-run", lockedRunDir);
      if (i + 1 < rawArgs.length) i++;
      continue;
    }
    if (tok.startsWith("--live-run=")) {
      rewritten.push(`--live-run=${lockedRunDir}`);
      continue;
    }
    if (tok === "--release-dir" || tok.startsWith("--release-dir=")) {
      sawReleaseDir = true;
    }
    if (tok === "--runtime-source" || tok.startsWith("--runtime-source=")) {
      sawRuntimeSource = true;
    }
    rewritten.push(tok);
  }

  if (options?.runtimeSource && !sawRuntimeSource) {
    rewritten.push("--runtime-source", options.runtimeSource);
  }
  if (options?.releaseDir && !sawReleaseDir) {
    rewritten.push("--release-dir", resolve(options.releaseDir));
  }
  return Object.freeze(rewritten);
}

const SUDO_LIVE_RUN_RELEASE_LOCK_PY = `
import json, os, sys
spec, runs_root = sys.argv[1], sys.argv[2]
shadow_names = json.loads(sys.argv[3]) if len(sys.argv) > 3 else []

def read_json(fp):
    if not os.path.isfile(fp):
        return None
    try:
        obj = json.load(open(fp, "r", encoding="utf-8"))
        return obj if isinstance(obj, dict) else None
    except Exception:
        return None

run_dir = None
if spec in ("latest", "active"):
    if os.path.isdir(runs_root):
        names = sorted((n for n in os.listdir(runs_root) if n.startswith("live-")), reverse=True)
        ended = []
        active = []
        for n in names:
            d = os.path.join(runs_root, n)
            if not os.path.isdir(d):
                continue
            perm = read_json(os.path.join(d, "permit.json")) or {}
            st = str(perm.get("status", "")).lower()
            win = read_json(os.path.join(d, "window.json")) or {}
            win_act = bool(win.get("activated") is True)
            has_shadow = any(os.path.isfile(os.path.join(d, fn)) for fn in shadow_names)
            if st in ("stopped", "completed"):
                ended.append((d, win_act or has_shadow))
            elif st in ("active", "pending"):
                active.append(d)
        if spec == "latest" and ended:
            meaningful = next((d for d, ok in ended if ok), None)
            run_dir = meaningful if meaningful is not None else ended[0][0]
        elif spec == "active" and active:
            run_dir = active[0]
else:
    run_dir = os.path.abspath(spec) if ("/" in spec or spec.startswith(".")) else os.path.abspath(os.path.join(runs_root, spec))

out = {
    "runDir": run_dir,
    "candidates": [],
    "expectedReleaseSha256s": [],
    "hasDeclaredReleaseMetadata": False,
    "profileErrors": [],
}
if run_dir and os.path.isdir(run_dir):
    for fn in ("request.json", "run-contract.json"):
        obj = read_json(os.path.join(run_dir, fn))
        if not obj:
            continue
        for k in ("releaseDir", "release"):
            val = obj.get(k)
            if isinstance(val, str) and val.strip():
                out["hasDeclaredReleaseMetadata"] = True
                out["candidates"].append(val.strip())
        sha_val = obj.get("releaseSha256")
        if isinstance(sha_val, str) and sha_val.strip():
            out["hasDeclaredReleaseMetadata"] = True
            out["expectedReleaseSha256s"].append(sha_val.strip())
        pp = obj.get("profilePath")
        if isinstance(pp, str) and pp.strip():
            out["hasDeclaredReleaseMetadata"] = True
            prof = read_json(pp.strip())
            if prof:
                rel = prof.get("release")
                if isinstance(rel, str) and rel.strip():
                    out["candidates"].append(rel.strip())
                psha = prof.get("releaseSha256")
                if isinstance(psha, str) and psha.strip():
                    out["expectedReleaseSha256s"].append(psha.strip())
            else:
                out["profileErrors"].append(f"unreadable profilePath: {pp.strip()}")
print(json.dumps(out))
`;

/**
 * Resolves `--live-run` ONCE to its concrete absolute `runDir`, extracts its pinned sealed
 * release + `releaseSha256`, verifies the release manifest digest, and fails closed when a
 * sealed release cannot be locked (never falling back to mutable `/opt/mev-cloud/manual-live/current`
 * or silently reverting to `"workspace"`). Explicit `--runtime-source workspace` stays permitted
 * for diagnostic runs.
 */
export function resolveLiveRunReleaseLock(input: {
  readonly liveRunSpec: string;
  readonly liveRunsRoot?: string;
  readonly explicitRuntimeSource?: string;
  readonly explicitReleaseDir?: string;
  readonly replayMode?: ReplayExecutionMode;
  readonly shadowFileNames?: readonly string[];
  /** Optional test hook overriding scoped sudo lookup. */
  readonly sudoLookup?: (
    spec: string,
    runsRoot: string,
    shadowFileNames: readonly string[],
  ) => LiveRunReleaseLockSudoLookupResult;
}): LiveRunReleaseLockResolution {
  // MUST NOT import live-run-victim-selector / competitor-triage / production-family-composition
  // here because resolveReplaySelectorActivationAndScope has not sealed process.env yet.
  const spec = input.liveRunSpec.trim();
  assert(spec.length > 0, "--live-run value cannot be empty");

  const runsRoot = resolve(input.liveRunsRoot ?? MANUAL_LIVE_RUNS_ROOT);
  const explicitSourceMode =
    input.explicitRuntimeSource !== undefined
      ? parseRuntimeCodeSourceMode(input.explicitRuntimeSource)
      : undefined;
  const shadowFileNames =
    input.shadowFileNames ?? resolveVictimShadowLogSpecs().map((s) => s.file);

  const directCandidates: string[] = [];
  const expectedReleaseSha256s: string[] = [];
  const profileErrors: string[] = [];
  let hasDeclaredReleaseMetadata = false;
  let resolvedRunDir: string | undefined;
  let sudoError: string | undefined;

  const readJsonIfPresent = (p: string): Record<string, unknown> | null => {
    try {
      if (!existsSync(p)) return null;
      const parsed = JSON.parse(readFileSync(p, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  const collectFromObj = (obj: Record<string, unknown> | null): void => {
    if (!obj) return;
    for (const key of ["releaseDir", "release"] as const) {
      const val = obj[key];
      if (typeof val === "string" && val.trim().length > 0) {
        hasDeclaredReleaseMetadata = true;
        directCandidates.push(val.trim());
      }
    }
    if (typeof obj.releaseSha256 === "string" && obj.releaseSha256.trim().length > 0) {
      hasDeclaredReleaseMetadata = true;
      expectedReleaseSha256s.push(obj.releaseSha256.trim());
    }
    if (typeof obj.profilePath === "string" && obj.profilePath.trim().length > 0) {
      hasDeclaredReleaseMetadata = true;
      const profilePath = obj.profilePath.trim();
      const prof = readJsonIfPresent(profilePath);
      if (prof) {
        if (typeof prof.release === "string" && prof.release.trim().length > 0) {
          directCandidates.push(prof.release.trim());
        } else if (basename(profilePath) === "profile.json") {
          directCandidates.push(dirname(profilePath));
        }
        if (typeof prof.releaseSha256 === "string" && prof.releaseSha256.trim().length > 0) {
          expectedReleaseSha256s.push(prof.releaseSha256.trim());
        }
      } else {
        profileErrors.push(`unreadable profilePath: ${profilePath}`);
      }
    }
  };

  const runSudoLookup = (): void => {
    try {
      const parsed = input.sudoLookup
        ? input.sudoLookup(spec, runsRoot, shadowFileNames)
        : (JSON.parse(
            execFileSync(
              "sudo",
              [
                "-n",
                "python3",
                "-c",
                SUDO_LIVE_RUN_RELEASE_LOCK_PY,
                spec,
                runsRoot,
                JSON.stringify(shadowFileNames),
              ],
              {
                encoding: "utf8",
                timeout: 5_000,
                stdio: ["ignore", "pipe", "pipe"],
              },
            ).trim(),
          ) as LiveRunReleaseLockSudoLookupResult);
      if (typeof parsed.runDir === "string" && parsed.runDir.trim().length > 0) {
        resolvedRunDir = resolve(parsed.runDir.trim());
      }
      if (parsed.hasDeclaredReleaseMetadata === true) {
        hasDeclaredReleaseMetadata = true;
      }
      if (Array.isArray(parsed.candidates)) {
        for (const c of parsed.candidates) {
          if (typeof c === "string" && c.trim().length > 0) {
            hasDeclaredReleaseMetadata = true;
            directCandidates.push(c.trim());
          }
        }
      }
      if (Array.isArray(parsed.expectedReleaseSha256s)) {
        for (const s of parsed.expectedReleaseSha256s) {
          if (typeof s === "string" && s.trim().length > 0) {
            hasDeclaredReleaseMetadata = true;
            expectedReleaseSha256s.push(s.trim());
          }
        }
      }
      if (Array.isArray(parsed.profileErrors)) {
        for (const pe of parsed.profileErrors) {
          if (typeof pe === "string" && pe.trim().length > 0) profileErrors.push(pe.trim());
        }
      }
    } catch (err) {
      sudoError = err instanceof Error ? err.message : String(err);
    }
  };

  if (spec === "latest" || spec === "active") {
    if (isDirDirectlyReadable(runsRoot)) {
      const liveNames = readdirSync(runsRoot)
        .filter((name) => name.startsWith("live-"))
        .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
      const needsSudoForChild = liveNames.some((name) => {
        const d = join(runsRoot, name);
        return isPermissionDeniedPath(d);
      });
      if (needsSudoForChild) {
        runSudoLookup();
      } else {
        const ended: Array<{ readonly dir: string; readonly meaningful: boolean }> = [];
        const active: string[] = [];
        for (const name of liveNames) {
          const d = join(runsRoot, name);
          if (!isDirDirectlyReadable(d)) continue;
          const permit = readJsonIfPresent(join(d, "permit.json"));
          const st = typeof permit?.status === "string" ? permit.status.toLowerCase() : "";
          const win = readJsonIfPresent(join(d, "window.json"));
          const winActivated = win?.activated === true;
          const hasShadow = shadowFileNames.some((fn) => existsSync(join(d, fn)));
          if (st === "stopped" || st === "completed") {
            ended.push({ dir: d, meaningful: winActivated || hasShadow });
          } else if (st === "active" || st === "pending") {
            active.push(d);
          }
        }
        if (spec === "latest" && ended.length > 0) {
          const picked = ended.find((e) => e.meaningful) ?? ended[0]!;
          resolvedRunDir = resolve(picked.dir);
        } else if (spec === "active" && active.length > 0) {
          resolvedRunDir = resolve(active[0]!);
        }
        if (resolvedRunDir) {
          collectFromObj(readJsonIfPresent(join(resolvedRunDir, "request.json")));
          collectFromObj(readJsonIfPresent(join(resolvedRunDir, "run-contract.json")));
        }
      }
    } else if (
      input.sudoLookup !== undefined ||
      isManualLiveRunsPath(runsRoot) ||
      isPermissionDeniedPath(runsRoot)
    ) {
      runSudoLookup();
    }
  } else {
    resolvedRunDir =
      spec.includes("/") || spec.startsWith(".") ? resolve(spec) : resolve(runsRoot, spec);
    if (isDirDirectlyReadable(resolvedRunDir)) {
      collectFromObj(readJsonIfPresent(join(resolvedRunDir, "request.json")));
      collectFromObj(readJsonIfPresent(join(resolvedRunDir, "run-contract.json")));
    } else if (
      input.sudoLookup !== undefined ||
      isManualLiveRunsPath(runsRoot) ||
      isManualLiveRunsPath(resolvedRunDir) ||
      isPermissionDeniedPath(resolvedRunDir)
    ) {
      runSudoLookup();
    }
  }

  // Explicit `--runtime-source workspace` is always honored as an explicit diagnostic opt-out.
  if (explicitSourceMode === "workspace") {
    return Object.freeze({
      liveRunSpec: spec,
      ...(resolvedRunDir ? { resolvedRunDir } : {}),
      runtimeSourceMode: "workspace",
      hasDeclaredReleaseMetadata,
      requiresSealedRelease: false,
    });
  }

  const requiresSealedRelease =
    explicitSourceMode === "release" ||
    input.explicitReleaseDir !== undefined ||
    hasDeclaredReleaseMetadata ||
    isManualLiveRunsPath(runsRoot) ||
    isManualLiveRunsPath(resolvedRunDir) ||
    input.replayMode === "production";

  // Validate and deduplicate recorded releaseSha256 values (fail closed on malformed or conflicting digests).
  const normalizedShas = new Set<string>();
  for (const rawSha of expectedReleaseSha256s) {
    const norm = rawSha.trim().toLowerCase();
    assert(
      SHA256_HEX_RE.test(norm),
      `Invalid releaseSha256 recorded for live run ${resolvedRunDir ?? spec}: ${rawSha}`,
    );
    normalizedShas.add(norm);
  }
  assert(
    normalizedShas.size <= 1,
    `Conflicting releaseSha256 values recorded for live run ${resolvedRunDir ?? spec}: ${[...normalizedShas].join(", ")}`,
  );
  const expectedReleaseSha256 = normalizedShas.size === 1 ? [...normalizedShas][0] : undefined;

  if (input.explicitReleaseDir !== undefined) {
    const explicitResolved = isValidSealedReleaseDir(input.explicitReleaseDir);
    assert(
      explicitResolved !== undefined,
      `Invalid --release-dir ${input.explicitReleaseDir}: missing acceptance/activation.json or runtime/listener/src/searcher/live-dryrun-replay-cli.ts`,
    );
    const matchesDeclaredCandidate = directCandidates.some(
      (c) => resolve(c) === explicitResolved,
    );
    const actualReleaseSha256 = verifySealedReleaseSha256(
      explicitResolved,
      expectedReleaseSha256 !== undefined && (matchesDeclaredCandidate || input.replayMode === "production")
        ? expectedReleaseSha256
        : undefined,
    );
    return Object.freeze({
      liveRunSpec: spec,
      ...(resolvedRunDir ? { resolvedRunDir } : {}),
      runtimeSourceMode: "release",
      releaseDir: explicitResolved,
      ...(expectedReleaseSha256 ? { expectedReleaseSha256 } : {}),
      ...(actualReleaseSha256 ? { actualReleaseSha256 } : {}),
      hasDeclaredReleaseMetadata,
      requiresSealedRelease: true,
    });
  }

  if (!requiresSealedRelease) {
    return Object.freeze({
      liveRunSpec: spec,
      ...(resolvedRunDir ? { resolvedRunDir } : {}),
      runtimeSourceMode: "workspace",
      hasDeclaredReleaseMetadata: false,
      requiresSealedRelease: false,
    });
  }

  assert(
    resolvedRunDir !== undefined,
    `Failed to resolve concrete live run for --live-run ${spec} under ${runsRoot}` +
      (sudoError ? ` (sudo lookup failed: ${sudoError})` : "") +
      `; refusing fallback to workspace (pass --runtime-source workspace explicitly for diagnostic replay)`,
  );

  // NEVER fall back to mutable `/opt/mev-cloud/manual-live/current` or silently revert to workspace.
  let lockedReleaseDir: string | undefined;
  for (const candidate of directCandidates) {
    const valid = isValidSealedReleaseDir(candidate);
    if (valid) {
      lockedReleaseDir = valid;
      break;
    }
  }
  if (!lockedReleaseDir) {
    const detailParts: string[] = [];
    if (directCandidates.length > 0) {
      detailParts.push(`candidates=[${directCandidates.join(", ")}]`);
    } else {
      detailParts.push("no release path declared in request.json / run-contract.json / profile.json");
    }
    if (profileErrors.length > 0) detailParts.push(profileErrors.join("; "));
    if (sudoError) detailParts.push(`sudoLookup=${sudoError}`);
    throw new Error(
      `Failed to lock sealed release package for live run ${resolvedRunDir} (${detailParts.join("; ")}); ` +
        `refusing fallback to mutable current symlink or workspace (pass --runtime-source workspace explicitly for diagnostic replay)`,
    );
  }

  const actualReleaseSha256 = verifySealedReleaseSha256(lockedReleaseDir, expectedReleaseSha256);

  return Object.freeze({
    liveRunSpec: spec,
    resolvedRunDir,
    runtimeSourceMode: "release",
    releaseDir: lockedReleaseDir,
    ...(expectedReleaseSha256 ? { expectedReleaseSha256 } : {}),
    ...(actualReleaseSha256 ? { actualReleaseSha256 } : {}),
    hasDeclaredReleaseMetadata,
    requiresSealedRelease: true,
  });
}

async function runBatchTxReplayMode(
  values: Record<string, string | boolean | string[] | undefined>,
  inferredReleaseDir?: string,
  preResolvedLiveRunLock?: LiveRunReleaseLockResolution,
): Promise<void> {
  const rawTxValues = Array.isArray(values.tx)
    ? values.tx
    : typeof values.tx === "string"
      ? [values.tx]
      : [];
  const explicitTxHashes: string[] = [];
  const seenExplicitTx = new Set<string>();
  for (const rawItem of rawTxValues) {
    for (const part of rawItem.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const low = trimmed.toLowerCase();
      if (!seenExplicitTx.has(low)) {
        seenExplicitTx.add(low);
        explicitTxHashes.push(trimmed);
      }
    }
  }
  const singleTx = explicitTxHashes.length === 1 ? explicitTxHashes[0] : undefined;
  const hasExplicitTx = explicitTxHashes.length > 0;
  const txFile = typeof values["tx-file"] === "string" ? values["tx-file"] : undefined;
  const competitorAddr = typeof values.address === "string" ? values.address : undefined;
  const shadowLogFile = typeof values["shadow-log"] === "string" ? values["shadow-log"] : undefined;
  const liveRunSpec = typeof values["live-run"] === "string" ? values["live-run"] : undefined;

  assert(
    values["target-block"] === undefined &&
      values["through-block"] === undefined &&
      values["prefix-through-index"] === undefined &&
      values["prefix-tx-indices"] === undefined &&
      values["backrun-victim-tx"] === undefined &&
      values["backrun-ignore-block-prefix"] !== true &&
      values["replay-observed-victims"] !== true &&
      values["window-file"] === undefined &&
      (liveRunSpec !== undefined || (values["from-block"] === undefined && values["to-block"] === undefined)) &&
      values["warm-only"] !== true &&
      values["shared-live-state-dir"] === undefined &&
      values["run-dir"] === undefined,
    "Do not mix single-target block flags with batch --tx / --tx-file / --address / --shadow-log / --live-run flags",
  );

  const explicitTargetModes = [
    hasExplicitTx,
    Boolean(txFile),
    Boolean(competitorAddr),
    Boolean(shadowLogFile),
  ].filter(Boolean).length;
  const validInputCombo =
    (liveRunSpec === undefined && explicitTargetModes === 1) ||
    (liveRunSpec !== undefined && explicitTargetModes <= 1);
  assert(
    validInputCombo,
    "Specify --tx <0x...>, --tx-file <FILE>, --address <0x...>, --shadow-log <FILE>, or --live-run <latest|active|RUN_ID|DIR> (--live-run may optionally combine with one of --tx / --tx-file / --address / --shadow-log)",
  );

  const victimModeRaw = typeof values["victim-mode"] === "string" ? values["victim-mode"] : undefined;
  const liveRunsRoot = typeof values["live-runs-root"] === "string" ? values["live-runs-root"] : undefined;
  const orderflowJournalDir =
    typeof values["orderflow-journal-dir"] === "string" ? values["orderflow-journal-dir"] : undefined;
  const orderflowWindowFile =
    typeof values["orderflow-window"] === "string" ? resolve(values["orderflow-window"]) : undefined;
  const expectedRunId =
    typeof values["expected-run-id"] === "string" && values["expected-run-id"].trim().length > 0
      ? values["expected-run-id"].trim()
      : undefined;
  const includeFilteredDrops = values["include-filtered-drops"] === true;
  if (liveRunSpec === undefined) {
    assert(
      victimModeRaw === undefined &&
        liveRunsRoot === undefined &&
        !includeFilteredDrops,
      "--victim-mode, --live-runs-root, and --include-filtered-drops require --live-run",
    );
  }
  const gapReportRequestedEarly = Boolean(values["gap-report"] || typeof values["compare-run"] === "string");
  const victimMode: LiveRunVictimMode =
    victimModeRaw === undefined
      ? gapReportRequestedEarly
        ? "block-bribed-atomic"
        : "bundled"
      : (victimModeRaw as LiveRunVictimMode);
  assert(
    victimMode === "bundled" || victimMode === "seen" || victimMode === "block-bribed-atomic",
    `Invalid --victim-mode: ${String(victimModeRaw)} (expected bundled, seen, or block-bribed-atomic)`,
  );
  const liveFromBlock =
    values["from-block"] !== undefined ? parseSafeBlock(String(values["from-block"]), "--from-block", 1) : undefined;
  const liveToBlock =
    values["to-block"] !== undefined ? parseSafeBlock(String(values["to-block"]), "--to-block", 1) : undefined;
  if (liveFromBlock !== undefined && liveToBlock !== undefined) {
    assert(liveToBlock >= liveFromBlock, "--to-block must be >= --from-block");
  }

  const limitExplicit = values.limit !== undefined;
  const limit = limitExplicit ? Number(values.limit) : 100;
  assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000, "--limit must be in [1, 1000]");

  const addressToBlockRaw =
    typeof values["address-to-block"] === "string" ? values["address-to-block"] : "parquet";
  const addressToBlockMode: "parquet" | "latest" | number =
    addressToBlockRaw === "parquet" || addressToBlockRaw === "latest"
      ? addressToBlockRaw
      : parseSafeBlock(addressToBlockRaw, "--address-to-block", 1);

  const noReplay = Boolean(values["no-replay"] || values["analyze-only"] || values["triage-only"]);
  const noStateStreamReplay = values["no-state-stream-replay"] === true;
  const effectiveStateStreamTiming = parseStateStreamTimingFlag(values["state-stream-timing"], {
    isLiveRun: liveRunSpec !== undefined,
  });
  const stateStreamFramesFile =
    typeof values["state-stream-frames-file"] === "string" && values["state-stream-frames-file"].trim().length > 0
      ? resolve(values["state-stream-frames-file"])
      : undefined;
  const mevShareFramesFile =
    typeof values["mev-share-frames-file"] === "string" && values["mev-share-frames-file"].trim().length > 0
      ? resolve(values["mev-share-frames-file"])
      : undefined;
  const strictCutoff = values["strict-cutoff"] === true;
  const noAutoBuildReady = values["no-auto-build-ready"] === true;
  const allowStaleReady = values["allow-stale-ready"] === true;
  const noSharedLiveState = values["no-shared-live-state"] === true;

  const readyWindowBlocks =
    values["ready-window-blocks"] === undefined
      ? 7_200
      : parseSafeBlock(String(values["ready-window-blocks"]), "--ready-window-blocks", 100);
  assert(readyWindowBlocks <= 100_000, "--ready-window-blocks must be in [100, 100000]");

  const maxReplays =
    values["max-replays"] === undefined ? Infinity : Number(values["max-replays"]);
  assert(
    maxReplays === Infinity || (Number.isSafeInteger(maxReplays) && maxReplays >= 0),
    "--max-replays must be a non-negative integer",
  );

  const botvmAddress =
    (typeof values["botvm-address"] === "string" ? values["botvm-address"] : undefined) ??
    process.env.BOTVM_ADDRESS ??
    DEFAULT_BOTVM_ADDRESS;
  const botvmOwner =
    (typeof values["botvm-owner"] === "string" ? values["botvm-owner"] : undefined) ??
    process.env.BOTVM_OWNER ??
    DEFAULT_BOTVM_OWNER;
  assert(ADDR_RE.test(botvmAddress), `Invalid --botvm-address: ${botvmAddress}`);
  assert(ADDR_RE.test(botvmOwner), `Invalid --botvm-owner: ${botvmOwner}`);

  const batchReplayMode = parseReplayExecutionMode(
    typeof values["replay-mode"] === "string" ? values["replay-mode"] : undefined,
    "diagnostic",
  );
  const codeOverrideExplicit = typeof values["botvm-code-override"] === "string";
  const codeOverride: "0" | "1" =
    codeOverrideExplicit
      ? (values["botvm-code-override"] as "0" | "1")
      : liveRunSpec !== undefined || batchReplayMode === "production"
        ? "0"
        : "1";
  assert(codeOverride === "0" || codeOverride === "1", "--botvm-code-override must be 0 or 1");

  const profitMode =
    (typeof values["profit-mode"] === "string" ? values["profit-mode"] : undefined) ??
    process.env.SEARCHER_BLOCKSCAN_PROFIT_MODE ??
    "positive-ev";
  assert(
    profitMode === "positive-ev" || profitMode === "positive-gross-profit",
    "--profit-mode must be positive-ev or positive-gross-profit",
  );

  const wethInput =
    (typeof values["weth-input"] === "string" ? values["weth-input"] : undefined) ??
    process.env.SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT ??
    "0.02";
  assert(/^\d+(?:\.\d{1,18})?$/.test(wethInput), `Invalid --weth-input: ${wethInput}`);

  const maxHopsRaw = typeof values["max-hops"] === "string" ? values["max-hops"] : undefined;
  if (maxHopsRaw !== undefined) parseSafeBlock(maxHopsRaw, "--max-hops", 2);
  const explicitBatchRuntimeSource =
    typeof values["runtime-source"] === "string" ? values["runtime-source"] : undefined;
  const resolvedBatchLock =
    preResolvedLiveRunLock ??
    (liveRunSpec !== undefined && process.env.SEARCHER_RELEASE_RUNTIME_DELEGATED !== "1"
      ? resolveLiveRunReleaseLock({
          liveRunSpec,
          liveRunsRoot,
          explicitRuntimeSource: explicitBatchRuntimeSource,
          explicitReleaseDir: typeof values["release-dir"] === "string" ? values["release-dir"] : undefined,
          replayMode: batchReplayMode,
        })
      : undefined);
  const resolvedBatchReleaseDir =
    typeof values["release-dir"] === "string"
      ? values["release-dir"]
      : inferredReleaseDir ??
        resolvedBatchLock?.releaseDir ??
        (process.env.SEARCHER_RELEASE_RUNTIME_DELEGATED === "1"
          ? process.env.SEARCHER_DELEGATED_RELEASE_DIR
          : undefined);
  const batchRuntimeSourceMode = parseRuntimeCodeSourceMode(
    explicitBatchRuntimeSource,
    resolvedBatchLock ? resolvedBatchLock.runtimeSourceMode : resolvedBatchReleaseDir ? "release" : "workspace",
  );
  const batchCodeRoot = resolveRuntimeCodeRoot({
    mode: batchRuntimeSourceMode,
    workspaceListenerRoot: listenerRoot,
    releaseDir: resolvedBatchReleaseDir,
  });
  const batchDiagnosticOverrides = collectAndValidateReplayOverrides({
    replayMode: batchReplayMode,
    profitMode,
    maxHopsOverride: maxHopsRaw !== undefined ? Number(maxHopsRaw) : undefined,
    codeOverrideExplicit,
    codeOverride,
  });
  const batchReplayProvenance = Object.freeze({
    replayMode: batchReplayMode,
    sourceMode: batchCodeRoot.sourceMode,
    codeRoot: batchCodeRoot.codeRoot,
    ...(batchCodeRoot.releaseDir ? { releaseDir: batchCodeRoot.releaseDir } : {}),
    ...(batchCodeRoot.releaseCommit ? { releaseCommit: batchCodeRoot.releaseCommit } : {}),
    diagnosticOverrides: batchDiagnosticOverrides,
  });

  const extraReadyDir =
    typeof values["ready-dir"] === "string" ? resolve(values["ready-dir"]) : undefined;
  const extraSeedStateDir =
    typeof values["seed-state-dir"] === "string" ? resolve(values["seed-state-dir"]) : undefined;

  const rpcUrl =
    (typeof values["rpc-url"] === "string" && values["rpc-url"].trim().length > 0
      ? values["rpc-url"].trim()
      : undefined) ??
    process.env.SEARCHER_LIVE_RPC_URL ??
    process.env.MAINNET_RPC_URL ??
    readRpcUrlFromFile(
      (typeof values["rpc-file"] === "string" ? values["rpc-file"] : undefined) ?? DEFAULT_RPC_FILE,
    );

  // Fast offline `--gap-report` / `--compare-run` path:
  // When `--gap-report` (or `--compare-run`) is combined with `--analyze-only` / `--no-replay` / `--triage-only`
  // (or `--live-run` without Stage 3 replay), skip heavy Ready-7200 rebuild & Stage 3 replay so a 100-block
  // 4-table Gap Report completes in <20s with 0 Alchemy CU.
  const gapReportRequested = Boolean(values["gap-report"] || typeof values["compare-run"] === "string");
  const compareRunSpec =
    typeof values["compare-run"] === "string" && values["compare-run"].trim().length > 0
      ? values["compare-run"].trim()
      : undefined;
  const exportFixturePath =
    typeof values["export-regression-fixture"] === "string" && values["export-regression-fixture"].trim().length > 0
      ? resolve(values["export-regression-fixture"].trim())
      : undefined;
  const gapMaxBlocks =
    values["max-blocks"] !== undefined ? parseSafeBlock(String(values["max-blocks"]), "--max-blocks", 1) : 120;
  const emitJson = values.json === true;
  const rawStrategyKind =
    typeof values["strategy-kind"] === "string" ? values["strategy-kind"] : undefined;
  const rawBackrunSource =
    typeof values["backrun-source"] === "string" ? values["backrun-source"] : undefined;

  // Resolve and seal selector activation onto process.env BEFORE dynamically importing any
  // module (including `--gap-report` -> `selector-family-call-folding.ts`) that initializes
  // family activations (`production-family-entries.generated.ts`).
  const disabledSelectorsRaw =
    typeof values["disable-selectors"] === "string" ? values["disable-selectors"] : undefined;
  const disabledSelectors = parseDisabledSelectors(disabledSelectorsRaw);
  const batchExactReproduction =
    batchReplayMode === "production" && Boolean(batchCodeRoot.releaseDir);
  isolateReplayProcessEnv();
  const {
    effectiveSelectorScope: batchEffectiveSelectorScope,
  } = resolveReplaySelectorActivationAndScope({
    env: process.env,
    botvmAddress,
    botvmOwner,
    codeOverride,
    profitMode,
    wethInput,
    isPrefixReplay: false,
    maxHops: maxHopsRaw !== undefined ? Number(maxHopsRaw) : undefined,
    venuesRoot: join(listenerRoot, "src/searcher/venues/selector-native"),
    acceptanceRoot:
      process.env.SEARCHER_PROTOCOL_ACCEPTANCE_ROOT ?? DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
    releaseDir: batchCodeRoot.releaseDir,
    exactReproduction: batchExactReproduction,
    disabledSelectors,
  });

  const { loadProductionFamilyCallFoldingPolicy } = await import(
    "./venues/selector-family-call-folding.js"
  );
  const sharedFoldingPolicy = await loadProductionFamilyCallFoldingPolicy();
  const sharedBlockCache: BlockRpcCache = new Map();
  let unifiedGapReport: import("./live-run-gap-report.js").LiveRunGapReport | null = null;
  let resolvedLiveRunInfo: import("./live-run-victim-selector.js").ResolvedLiveRunInfo | null = null;
  let sharedLiveRunCatalogPoolStatus:
    | ReadonlyMap<string, import("./competitor-triage.js").CatalogPoolStatusEntry>
    | undefined;

  const shouldRunUnifiedGapSelector =
    gapReportRequested || (liveRunSpec !== undefined && victimMode === "block-bribed-atomic");

  if (shouldRunUnifiedGapSelector) {
    assert(
      liveRunSpec !== undefined,
      "--gap-report, --compare-run, and --victim-mode block-bribed-atomic require --live-run <latest|active|RUN_ID|DIR>",
    );
    const {
      buildLiveRunGapReport,
      diffLiveRunGapReports,
      exportLiveRunRegressionFixture,
      formatLiveRunGapReport,
      loadCatalogMetadataForRun,
      parseBackrunSourceFilter,
      parseStrategyKindFilter,
    } = await import("./live-run-gap-report.js");
    const { resolveLiveRunSelection } = await import("./live-run-victim-selector.js");
    const strategyKinds = parseStrategyKindFilter(rawStrategyKind);
    const backrunSources = parseBackrunSourceFilter(rawBackrunSource);
    const filterTxHashes: string[] = [...explicitTxHashes];
    if (txFile) {
      for (const line of readFileSync(resolve(txFile), "utf8").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) filterTxHashes.push(trimmed);
      }
    }
    const filterAddresses =
      typeof values.address === "string" && values.address.trim().length > 0
        ? [values.address.trim()]
        : undefined;
    const resolvedRun = resolveLiveRunSelection({ spec: liveRunSpec, runsRoot: liveRunsRoot });
    resolvedLiveRunInfo = resolvedRun;
    const loadedCatalogMeta = loadCatalogMetadataForRun({ runInfo: resolvedRun });
    sharedLiveRunCatalogPoolStatus = loadedCatalogMeta.catalogPoolStatus;
    const report = await buildLiveRunGapReport({
      spec: liveRunSpec,
      rpcUrl,
      runsRoot: liveRunsRoot,
      orderflowJournalDir,
      fromBlock: liveFromBlock,
      toBlock: liveToBlock,
      maxBlocks: gapMaxBlocks,
      top: limitExplicit ? limit : 20,
      ourWallet: botvmOwner,
      botvmAddress,
      victimMode,
      includeFilteredDrops,
      foldingPolicy: sharedFoldingPolicy,
      catalogPoolStatus: sharedLiveRunCatalogPoolStatus,
      edgeIdToPoolAddress: loadedCatalogMeta.edgeIdToPoolAddress,
      blockCache: sharedBlockCache,
      ...(filterTxHashes.length > 0 ? { filterTxHashes } : {}),
      ...(filterAddresses ? { filterAddresses } : {}),
      ...(shadowLogFile ? { shadowLogFile } : {}),
      ...(strategyKinds.length > 0 ? { strategyKinds } : {}),
      ...(backrunSources.length > 0 ? { backrunSources } : {}),
    });
    unifiedGapReport = report;
    let diff = null;
    if (compareRunSpec) {
      const prevReport = await buildLiveRunGapReport({
        spec: compareRunSpec,
        rpcUrl,
        runsRoot: liveRunsRoot,
        orderflowJournalDir,
        maxBlocks: gapMaxBlocks,
        top: limitExplicit ? limit : 20,
        ourWallet: botvmOwner,
        botvmAddress,
        victimMode,
        includeFilteredDrops,
        foldingPolicy: sharedFoldingPolicy,
        ...(strategyKinds.length > 0 ? { strategyKinds } : {}),
        ...(backrunSources.length > 0 ? { backrunSources } : {}),
      });
      diff = diffLiveRunGapReports(report, prevReport);
    }
    let exportedFixture: string | null = null;
    if (exportFixturePath) {
      exportedFixture = exportLiveRunRegressionFixture({
        outputPath: exportFixturePath,
        report,
        txHash: singleTx,
      });
    }
    if (gapReportRequested) {
      if (emitJson) {
        console.log(
          JSON.stringify(
            {
              gapReport: report,
              ...(diff ? { diff } : {}),
              ...(exportedFixture ? { exportedFixture } : {}),
            },
            null,
            2,
          ),
        );
      } else {
        console.log(formatLiveRunGapReport(report, diff));
        if (exportedFixture) {
          console.log(`exportedRegressionFixture: ${exportedFixture}`);
        }
      }
      if (noReplay) {
        return;
      }
    }
  }

  const [
    { PRODUCTION_FAMILY_ACTIVATIONS },
    { assertFamilyActivationEnvironment },
    { loadLiveSqlTables },
    {
      buildValidatedReplayAnalysisReport,
      evaluateReplayOrderflowEvidence,
      loadReadyTouchBindingsWithContract,
      summarizeStateStreamShadowClues,
    },
    {
      classifyShadowLossDimension,
      fetchCompetitorTxHashes,
      fetchOptionalTxReceipt,
      parseShadowSubmissionGroups,
      resolveShadowVictimWinner,
      selectShadowArbitrageWinner,
      triageCompetitorTx,
    },
    { computeLiveEngineIdentity, inspectStaticRouteCoverage },
    {
      DEFAULT_REPLAY_RUNS_ROOT,
      DEFAULT_SHARED_READY_7200_ROOT,
      ensureSharedReady7200Window,
      getPrimaryParquetStoreBounds,
      loadSharedReady7200Pool,
      planMinimalReadyWindows,
      selectReadyFromPool,
      verifyReadyPackage,
    },
    {
      applyLiveSnapshotAcceptanceEnv,
      exportAndUnpackLiveSnapshot,
      probeLiveSnapshotEpochs,
      resolveUnpackedSnapshotAcceptanceEnv,
      selectBestLiveEpoch,
      selectBestLiveReadyEpoch,
    },
    {
      findRecordedStateStreamBundlesForBlocks,
      loadLiveRunOrderflowIndex,
      loadLiveRunVictimGroups,
      readStateStreamReplayBundlesForRunAsync,
      readStateStreamReplayBundlesFromFile,
      readStateStreamShadowCluesForRun,
      resolveLiveRunSelection,
      resolveOrderflowJournalDirForRun,
      stageLiveRunReadyInput,
    },
  ] = await Promise.all([
    import("./venues/production-family-composition.js"),
    import("./venues/production-families/activation.js"),
    import("./sql-live-tables.js"),
    import("./orderflow/orderflow-evidence.js"),
    import("./competitor-triage.js"),
    import("./runtime/live-blockscan-runtime.js"),
    import("./runtime/sql-ready-builder.js"),
    import("./runtime/live-snapshot-client.js"),
    import("./live-run-victim-selector.js"),
  ]);
  assertFamilyActivationEnvironment(PRODUCTION_FAMILY_ACTIVATIONS, process.env);

  const readyPoolDir =
    typeof values["ready-pool-dir"] === "string"
      ? resolve(values["ready-pool-dir"])
      : process.env.MEV_SHARED_READY_7200_DIR
        ? resolve(process.env.MEV_SHARED_READY_7200_DIR)
        : DEFAULT_SHARED_READY_7200_ROOT;
  process.env.SEARCHER_NODE_FUNDING_CACHE_PATH ??= join(readyPoolDir, "node-funding-cache.json");

  const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const outDir =
    typeof values["out-dir"] === "string"
      ? resolve(values["out-dir"])
      : join(DEFAULT_REPLAY_RUNS_ROOT, `batch-${runId}`);
  assert(!existsSync(outDir), `Refusing existing output directory: ${outDir}`);
  await mkdir(join(outDir, "replays"), { recursive: true, mode: 0o700 });

  let cachedParquetBounds: ParquetStoreBounds | null | undefined;
  const getParquetBounds = async (): Promise<ParquetStoreBounds | null> => {
    if (cachedParquetBounds !== undefined) return cachedParquetBounds;
    try {
      cachedParquetBounds = await getPrimaryParquetStoreBounds();
    } catch {
      cachedParquetBounds = null;
    }
    return cachedParquetBounds;
  };

  try {
    // Stage 1A: Load global shared 7,200 Ready pool (keyed by active rules digest).
    const sharedPool = await loadSharedReady7200Pool({
      poolRoot: readyPoolDir,
      windowBlocks: readyWindowBlocks,
    });
    const readyPool: ReadyPoolEntry[] = sharedPool.entries.map((pkg) => ({
      readyDir: pkg.readyDir,
      inputPath: pkg.inputPath,
      fromBlock: pkg.fromBlock,
      toBlock: pkg.toBlock,
    }));
    const epochCodeByBlock = new Map<number, { override: "0" | "1"; anchor: number; deployedCode?: string }>();
    const batchExecutorCodeCache = new Map<string, string | undefined>();
    const liveReadyByBlock = new Map<number, ReadyPoolEntry>();
    let extraReadyMeta: { readonly inputPath: string; readonly fromBlock: number; readonly toBlock: number } | null = null;
    if (extraReadyDir) {
      const inputPath = join(extraReadyDir, "sql-live-input.json");
      if (existsSync(inputPath)) {
        const meta = await inspectStaticRouteCoverage({ readyInputPath: inputPath, legs: [] });
        if (meta.readyFromBlock !== null && meta.readyToBlock !== null) {
          extraReadyMeta = {
            inputPath,
            fromBlock: meta.readyFromBlock,
            toBlock: meta.readyToBlock,
          };
          if (!readyPool.some((p) => resolve(p.readyDir) === resolve(extraReadyDir))) {
            readyPool.push({
              readyDir: extraReadyDir,
              inputPath,
              fromBlock: meta.readyFromBlock,
              toBlock: meta.readyToBlock,
              ...(extraSeedStateDir ? { seedStateDir: extraSeedStateDir } : {}),
            });
          }
        }
      }
    }

    const resolveReadyForTx = async (
      txBlock: number,
    ): Promise<{ readonly status: TxReadyResolutionStatus; readonly pkg: ReadyPoolEntry | null }> => {
      const liveHit = liveReadyByBlock.get(txBlock);
      if (liveHit) return { status: "COVERED", pkg: liveHit };

      const hit = selectReadyFromPool(readyPool, txBlock, {
        strictCutoff,
        windowBlocks: readyWindowBlocks,
      });
      if (hit) return { status: "COVERED", pkg: hit };

      if (allowStaleReady && readyPool.length > 0) {
        const fallback = [...readyPool].sort(
          (a, b) => Math.abs(txBlock - a.toBlock) - Math.abs(txBlock - b.toBlock),
        )[0]!;
        return { status: "STALE_FALLBACK", pkg: fallback };
      }

      const bounds = await getParquetBounds();
      const maxReachable =
        bounds !== null
          ? bounds.toBlock + (strictCutoff ? 2 + readyWindowBlocks : readyWindowBlocks)
          : null;
      const minNeededTo = strictCutoff ? txBlock - 2 : txBlock;
      const outOfParquet =
        bounds !== null &&
        ((maxReachable !== null && txBlock > maxReachable) || minNeededTo < bounds.fromBlock);
      return {
        status: outOfParquet ? "OUT_OF_PARQUET_RANGE" : "NO_COVERING_READY",
        pkg: null,
      };
    };

    const parquetBounds = await getParquetBounds();
    const blockCache: BlockRpcCache = sharedBlockCache;
    const batchRecoveryEvents: ReplayRecoverySummary[] = [];

    const ensureReadyPoolWindowsForBlocks = async (
      targetBlocks: readonly number[],
      opts: {
        readonly isBackrunOnly?: boolean;
        readonly fallbackReadyPkg?: ReadyPoolEntry | null;
      } = {},
    ) => {
      let remainingBlocks: number[] = [...targetBlocks];
      let probedLiveEpochs: readonly import("./runtime/live-snapshot-client.js").LiveEpochProbeEntry[] = [];
      if (!noSharedLiveState && extraSeedStateDir === undefined && targetBlocks.length > 0) {
        const liveProbe = await probeLiveSnapshotEpochs();
        if (liveProbe.available && liveProbe.epochs.length > 0) {
          probedLiveEpochs = liveProbe.epochs;
          const uniqueBlocks = [...new Set(targetBlocks)].sort((a, b) => a - b);
          const computeIdentityForOverride = async (overrideCand: "0" | "1", deployedCode?: string) => {
            const probeEnv: NodeJS.ProcessEnv = { ...process.env };
            applyReplayStartupEnvFromPackage({
              env: probeEnv,
              botvmAddress,
              botvmOwner,
              codeOverride: overrideCand,
              profitMode,
              wethInput,
              isPrefixReplay: false,
              maxHops: maxHopsRaw !== undefined ? Number(maxHopsRaw) : undefined,
              venuesRoot: join(listenerRoot, "src/searcher/venues/selector-native"),
              acceptanceRoot:
                process.env.SEARCHER_PROTOCOL_ACCEPTANCE_ROOT ?? DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
              releaseDir: batchCodeRoot.releaseDir ?? undefined,
              exactReproduction: batchExactReproduction,
              disabledSelectors,
            });
            return computeLiveEngineIdentity({
              env: probeEnv,
              botvmAddress,
              walletAddress: botvmOwner,
              readExecutorCode: deployedCode ? async () => deployedCode : undefined,
            });
          };

          const matchedByPointer = new Map<string, { blocks: number[]; maxAnchorBlock: number }>();
          const fallbackReasons = new Map<string, number>();
          const matches = new Map<number, { override: "0" | "1"; anchor: number; deployedCode?: string }>();
          let localIdentity: string | undefined;
          if (!codeOverrideExplicit || codeOverride === "0") {
            await primePostCancunExecutorCodeRange(
              rpcUrl,
              botvmAddress,
              uniqueBlocks.map((blk) => (opts.isBackrunOnly ? blk - 1 : blk - 2)),
              batchExecutorCodeCache,
            );
          }
          for (const blk of uniqueBlocks) {
            const anchor = opts.isBackrunOnly ? blk - 1 : blk - 2;
            const select = (expectedEngineIdentity: string) => selectBestLiveEpoch(liveProbe.epochs, {
              expectedEngineIdentity, txBlock: blk, anchorBlock: anchor,
              hasExplicitReadyDir: Boolean(extraReadyDir && extraReadyMeta), strictCutoff,
            });
            // Automatic epoch reuse is anchored to deployed code, even when
            // the local image happens to have the same digest.
            const override = codeOverrideExplicit ? codeOverride : "0";
            const deployedCode = override === "0" ? await readReplayExecutorCode(rpcUrl, botvmAddress, anchor, batchExecutorCodeCache) : undefined;
            const sel = override === "1"
              ? select(localIdentity ??= await computeIdentityForOverride("1"))
              : deployedCode ? select(await computeIdentityForOverride("0", deployedCode)) : undefined;
            if (!sel?.matched) {
              const reason = sel?.reason ?? "missing-executor-code";
              fallbackReasons.set(reason, (fallbackReasons.get(reason) ?? 0) + 1);
              continue;
            }
            matches.set(blk, { override, anchor, deployedCode });
            const group = matchedByPointer.get(sel.matched.pointerFile) ?? { blocks: [], maxAnchorBlock: anchor };
            group.blocks.push(blk);
            group.maxAnchorBlock = Math.max(group.maxAnchorBlock, anchor);
            matchedByPointer.set(sel.matched.pointerFile, group);
          }

          if (matchedByPointer.size > 0) {
            const matchedBlockSet = new Set<number>();
            const isExactBatchPinned =
              batchReplayMode === "production" || Boolean(extraReadyDir && extraReadyMeta);
            for (const [pointerFile, group] of matchedByPointer.entries()) {
              const pointerSlug = pointerFile.replace(/[^a-zA-Z0-9._-]/g, "_");
              const exportTargetDir = join(outDir, "live-snapshots", pointerSlug);
              const plannedRecovery = await executeReplayRecoveryPlan<ReadyPoolEntry | null>({
                anchorBlock: group.maxAnchorBlock,
                isExactPinned: isExactBatchPinned,
                hasAutoSelectedLiveSnapshot: true,
                tryLiveSnapshot: async () => {
                  const unpacked = await exportAndUnpackLiveSnapshot({
                    pointerFile,
                    anchorBlock: group.maxAnchorBlock,
                    includeReady: !(extraReadyDir && extraReadyMeta),
                    targetDir: exportTargetDir,
                    orderflowTargetBlocks: group.blocks,
                  });
                  if (extraReadyDir && extraReadyMeta) {
                    return {
                      readyDir: extraReadyDir,
                      inputPath: extraReadyMeta.inputPath,
                      fromBlock: extraReadyMeta.fromBlock,
                      toBlock: extraReadyMeta.toBlock,
                      seedStateDir: unpacked.stateDir,
                      acceptanceDir: null,
                      orderflowWindowPath: liveRunSpec !== undefined ? null : unpacked.orderflowWindowPath,
                    };
                  }
                  assert(unpacked.readyDir !== null, `live snapshot ${pointerFile} missing ready/`);
                  const verified = await verifyReadyPackage(unpacked.readyDir);
                  return {
                    readyDir: unpacked.readyDir,
                    inputPath: verified.inputPath,
                    fromBlock: verified.fromBlock,
                    toBlock: verified.toBlock,
                    seedStateDir: unpacked.stateDir,
                    acceptanceDir: unpacked.acceptanceDir,
                    orderflowWindowPath: liveRunSpec !== undefined ? null : unpacked.orderflowWindowPath,
                  };
                },
                onSnapshotFallback: async (reason) => {
                  await rm(exportTargetDir, { recursive: true, force: true }).catch(() => {});
                  console.warn(
                    `[searcher/replay-live] ${JSON.stringify({
                      phase: "live-snapshot-export-fallback",
                      pointerFile,
                      anchorBlock: group.maxAnchorBlock,
                      reason: redactSecrets(reason, rpcUrl),
                    })}`,
                  );
                },
                tryReady7200Fallback: async () => null,
              });
              if (plannedRecovery.summary.recoverySource !== "live-snapshot") {
                batchRecoveryEvents.push(plannedRecovery.summary);
              }
              if (plannedRecovery.result !== null) {
                for (const blk of group.blocks) {
                  liveReadyByBlock.set(blk, plannedRecovery.result);
                  epochCodeByBlock.set(blk, matches.get(blk)!);
                  matchedBlockSet.add(blk);
                }
              }
            }
            remainingBlocks = targetBlocks.filter((b) => !matchedBlockSet.has(b));
          }

          console.log(
            `[searcher/replay-live] ${JSON.stringify({
              phase: "live-snapshot-batch-plan",
              epochsProbed: liveProbe.epochs.length,
              matchedBlocks: uniqueBlocks.length - new Set(remainingBlocks).size,
              fallbackBlocks: new Set(remainingBlocks).size,
              fallbackReasons: Object.fromEntries(fallbackReasons),
            })}`,
          );
        } else if (liveProbe.error) {
          console.log(
            `[searcher/replay-live] ${JSON.stringify({
              phase: "live-snapshot-unavailable",
              reason: redactSecrets(liveProbe.error, rpcUrl),
            })}`,
          );
        }
      }

      if (opts.fallbackReadyPkg && remainingBlocks.length > 0) {
        const fbPkg = opts.fallbackReadyPkg;
        const boundSet = new Set<number>();
        for (const blk of remainingBlocks) {
          if (strictCutoff && fbPkg.toBlock > blk - 2) continue;
          liveReadyByBlock.set(blk, fbPkg);
          boundSet.add(blk);
        }
        if (boundSet.size > 0) {
          if (!readyPool.some((p) => resolve(p.readyDir) === resolve(fbPkg.readyDir))) {
            readyPool.push(fbPkg);
          }
          remainingBlocks = remainingBlocks.filter((b) => !boundSet.has(b));
          console.log(
            `[searcher/replay-live] ${JSON.stringify({
              phase: "live-run-ready-fallback",
              boundBlocks: boundSet.size,
              readyDir: fbPkg.readyDir,
              fromBlock: fbPkg.fromBlock,
              toBlock: fbPkg.toBlock,
            })}`,
          );
        }
      }

      // When L0 identity mismatched (e.g., workspace ahead of live release) and no live-run
      // fallbackReadyPkg covered the block (e.g., --tx / --tx-file / --address), reuse the
      // live epoch's sealed Ready edge table + touch bindings WITHOUT current.bin continuation
      // so prices cold-warm cleanly on the exact live edge universe instead of falling back to 7,200.
      if (
        probedLiveEpochs.length > 0 &&
        !(extraReadyDir && extraReadyMeta) &&
        remainingBlocks.length > 0
      ) {
        const readyOnlyByPointer = new Map<
          string,
          { blocks: number[]; baselineBlock: number }
        >();
        for (const blk of new Set(remainingBlocks)) {
          const anchor = opts.isBackrunOnly ? blk - 1 : blk - 2;
          const readySel = selectBestLiveReadyEpoch(probedLiveEpochs, {
            txBlock: blk,
            anchorBlock: anchor,
            strictCutoff,
          });
          if (!readySel.matched) continue;
          const group = readyOnlyByPointer.get(readySel.matched.pointerFile) ?? {
            blocks: [],
            baselineBlock: readySel.matched.baselineBlock,
          };
          group.blocks.push(blk);
          readyOnlyByPointer.set(readySel.matched.pointerFile, group);
        }
        if (readyOnlyByPointer.size > 0) {
          const readyOnlyMatchedSet = new Set<number>();
          for (const [pointerFile, group] of readyOnlyByPointer.entries()) {
            const pointerSlug = pointerFile.replace(/[^a-zA-Z0-9._-]/g, "_");
            const exportTargetDir = join(outDir, "live-ready-only", pointerSlug);
            try {
              const unpacked = await exportAndUnpackLiveSnapshot({
                pointerFile,
                anchorBlock: group.baselineBlock,
                includeReady: true,
                targetDir: exportTargetDir,
                orderflowTargetBlocks: group.blocks,
              });
              await rm(unpacked.stateDir, { recursive: true, force: true }).catch(() => {});
              assert(unpacked.readyDir !== null, `live ready-only snapshot ${pointerFile} missing ready/`);
              const verified = await verifyReadyPackage(unpacked.readyDir);
              const readyOnlyPkg: ReadyPoolEntry = {
                readyDir: unpacked.readyDir,
                inputPath: verified.inputPath,
                fromBlock: verified.fromBlock,
                toBlock: verified.toBlock,
                acceptanceDir: unpacked.acceptanceDir,
                orderflowWindowPath: liveRunSpec !== undefined ? null : unpacked.orderflowWindowPath,
              };
              if (!readyPool.some((p) => resolve(p.readyDir) === resolve(readyOnlyPkg.readyDir))) {
                readyPool.push(readyOnlyPkg);
              }
              for (const blk of group.blocks) {
                liveReadyByBlock.set(blk, readyOnlyPkg);
                readyOnlyMatchedSet.add(blk);
              }
              console.log(
                `[searcher/replay-live] ${JSON.stringify({
                  phase: "live-ready-only-fallback",
                  pointerFile,
                  boundBlocks: group.blocks.length,
                  readyDir: readyOnlyPkg.readyDir,
                  fromBlock: readyOnlyPkg.fromBlock,
                  toBlock: readyOnlyPkg.toBlock,
                  continuationReused: false,
                })}`,
              );
            } catch (err) {
              await rm(exportTargetDir, { recursive: true, force: true }).catch(() => {});
              console.warn(
                `[searcher/replay-live] ${JSON.stringify({
                  phase: "live-ready-only-export-fallback",
                  pointerFile,
                  reason: redactSecrets(err instanceof Error ? err.message : String(err), rpcUrl),
                })}`,
              );
            }
          }
          if (readyOnlyMatchedSet.size > 0) {
            remainingBlocks = remainingBlocks.filter((b) => !readyOnlyMatchedSet.has(b));
          }
        }
      }

      const plannedWindows = planMinimalReadyWindows(remainingBlocks, readyPool, {
        windowBlocks: readyWindowBlocks,
        strictCutoff,
        minFromBlock: parquetBounds?.fromBlock,
        maxToBlock: parquetBounds?.toBlock,
      });
      console.log(
        `[searcher/replay-live] phase=ready-plan sharedPoolDir=${sharedPool.versionDir} existingPackages=${readyPool.length} ` +
          `plannedWindows=${plannedWindows.map((w) => `${w.fromBlock}..${w.toBlock}(${w.coveredTxCount}txs)`).join(",") || "none"}`,
      );
      if (!noAutoBuildReady && plannedWindows.length > 0) {
        const prevMainnet = process.env.MAINNET_RPC_URL;
        process.env.MAINNET_RPC_URL = rpcUrl;
        try {
          for (const win of plannedWindows) {
            if (parquetBounds !== null && win.fromBlock >= parquetBounds.fromBlock && win.toBlock <= parquetBounds.toBlock) {
              console.log(
                `[searcher/replay-live] phase=build-shared-7200 window=${win.fromBlock}..${win.toBlock} span=${win.toBlock - win.fromBlock + 1} coveredTxs=${win.coveredTxCount} parquetBounds=${parquetBounds.fromBlock}..${parquetBounds.toBlock}`,
              );
              const built = await ensureSharedReady7200Window({
                fromBlock: win.fromBlock,
                toBlock: win.toBlock,
                poolRoot: readyPoolDir,
                rpcUrl,
                ...(strictCutoff ? { strictMaxToBlock: win.toBlock } : {}),
              });
              if (!readyPool.some((p) => resolve(p.readyDir) === resolve(built.readyDir))) {
                readyPool.push({
                  readyDir: built.readyDir,
                  inputPath: built.inputPath,
                  fromBlock: built.fromBlock,
                  toBlock: built.toBlock,
                });
              }
            } else if (parquetBounds !== null && win.toBlock > parquetBounds.toBlock) {
              console.warn(
                `[searcher/replay-live] warn: window ${win.fromBlock}..${win.toBlock} exceeds GCS Parquet upper bound ${parquetBounds.toBlock} ` +
                  `(missing blocks ${parquetBounds.toBlock + 1}..${win.toBlock}); update Parquet store first via sync-parquet-source`,
              );
            }
          }
        } finally {
          if (prevMainnet === undefined) delete process.env.MAINNET_RPC_URL;
          else process.env.MAINNET_RPC_URL = prevMainnet;
        }
      }
      return plannedWindows;
    };

    const resolveContinuationDirForPkg = (pkg: ReadyPoolEntry | null | undefined): string | undefined => {
      if (!pkg?.seedStateDir) return undefined;
      if (existsSync(join(pkg.seedStateDir, "continuation", "current.bin"))) {
        return join(pkg.seedStateDir, "continuation");
      }
      if (existsSync(join(pkg.seedStateDir, "current.bin"))) {
        return pkg.seedStateDir;
      }
      return undefined;
    };

    const orderflowIndexCache = new Map<string, IndexedOrderflowWindow | null>();
    let liveRunOrderflowIndex: IndexedOrderflowWindow | null = null;
    let resolvedLiveRunJournalDir: string | undefined =
      resolvedLiveRunInfo !== null
        ? resolveOrderflowJournalDirForRun(resolvedLiveRunInfo.runDir, orderflowJournalDir, {
            usedSudoReader: resolvedLiveRunInfo.usedSudoReader,
            ...(resolvedLiveRunInfo.hasLocalOrderflowJournal !== undefined
              ? { hasLocalOrderflowJournal: resolvedLiveRunInfo.hasLocalOrderflowJournal }
              : {}),
          })
        : undefined;
    const resolveJournalDirForLiveRun = (
      runInfo: import("./live-run-victim-selector.js").ResolvedLiveRunInfo,
    ): string => {
      const dir = resolveOrderflowJournalDirForRun(runInfo.runDir, orderflowJournalDir, {
        usedSudoReader: runInfo.usedSudoReader,
        ...(runInfo.hasLocalOrderflowJournal !== undefined
          ? { hasLocalOrderflowJournal: runInfo.hasLocalOrderflowJournal }
          : {}),
      });
      resolvedLiveRunJournalDir = dir;
      return dir;
    };
    const buildLiveRunOrderflowIndex = (
      runInfo: import("./live-run-victim-selector.js").ResolvedLiveRunInfo,
      fromBlock: number,
      toBlock: number,
    ): IndexedOrderflowWindow | null => {
      const resolvedJournalDir = resolveJournalDirForLiveRun(runInfo);
      return loadLiveRunOrderflowIndex({
        runInfo,
        orderflowJournalDir: resolvedJournalDir,
        fromBlock,
        toBlock,
        ...(expectedRunId ? { expectedRunId } : {}),
      });
    };
    let standaloneOrderflowIndex: IndexedOrderflowWindow | null =
      orderflowWindowFile !== undefined
        ? indexOrderflowWindowFile(orderflowWindowFile, {
            ...(expectedRunId ? { expectedRunId } : {}),
          })
        : null;
    const loadOrderflowIndexForPkg = (pkg: ReadyPoolEntry | null | undefined): IndexedOrderflowWindow | null => {
      const winPath =
        pkg?.orderflowWindowPath ??
        (pkg?.seedStateDir && existsSync(join(pkg.seedStateDir, "orderflow", "window.bin"))
          ? join(pkg.seedStateDir, "orderflow", "window.bin")
          : null);
      if (!winPath || !existsSync(winPath)) return null;
      if (orderflowIndexCache.has(winPath)) return orderflowIndexCache.get(winPath) ?? null;
      const idx = indexOrderflowWindowFile(winPath, {
        ...(expectedRunId ? { expectedRunId } : {}),
      });
      orderflowIndexCache.set(winPath, idx);
      return idx;
    };

    const readyEdgesByIdCache = new Map<string, ReadonlyMap<string, SqlPriceEdge>>();
    const ensureReadyEdgesLoadedForPkgs = async (
      pkgs: Iterable<ReadyPoolEntry | null | undefined>,
    ): Promise<void> => {
      const seen = new Set<string>();
      for (const pkg of pkgs) {
        const inputPath = pkg?.inputPath ? resolve(pkg.inputPath) : null;
        if (!inputPath || seen.has(inputPath) || readyEdgesByIdCache.has(inputPath)) continue;
        seen.add(inputPath);
        if (!existsSync(inputPath)) continue;
        try {
          const sha = createHash("sha256").update(readFileSync(inputPath)).digest("hex");
          const loaded = await loadLiveSqlTables(inputPath, sha);
          const byId = new Map<string, SqlPriceEdge>();
          for (const edge of loaded.edges) {
            byId.set(edge.candidateInstanceKey, edge);
          }
          readyEdgesByIdCache.set(inputPath, byId);
        } catch {
          // Non-fatal: touch bindings contract still governs evidence completeness.
        }
      }
    };

    const touchBindingsCache = new Map<string, ReadyTouchBindingsLoadOutcome>();
    const loadTouchBindingsForPkg = (
      pkg: ReadyPoolEntry | null | undefined,
    ): ReadyTouchBindingsLoadOutcome | null => {
      const readyDir = pkg?.readyDir ? resolve(pkg.readyDir) : null;
      if (!readyDir) return null;
      const cacheKey = `${readyDir}|${pkg?.releaseDir ?? ""}|${pkg?.acceptanceDir ?? ""}`;
      const cached = touchBindingsCache.get(cacheKey);
      if (cached) return cached;
      const outcome = loadReadyTouchBindingsWithContract({
        readyDir,
        releaseDir: pkg?.releaseDir ?? null,
        acceptanceDir: pkg?.acceptanceDir ?? null,
        inputPath: pkg?.inputPath ?? null,
        strictProduction: batchReplayMode === "production",
      });
      if (outcome.unavailableReason) {
        console.warn(
          `[searcher/replay-live] warn: touch-bindings unavailable for readyDir=${readyDir} (${outcome.unavailableReason}); marking state-stream evidence incomplete instead of silent NOT_SEEN`,
        );
      }
      touchBindingsCache.set(cacheKey, outcome);
      return outcome;
    };

    const evaluateOrderflowVisibility = (
      rec: CompetitorTriageRecord | null,
      pkg: ReadyPoolEntry | null | undefined,
      victimHashOverride?: string | null,
      targetBlockOverride?: number | null,
    ): ReplayOrderflowVisibilitySummary | null => {
      const tbOutcome = loadTouchBindingsForPkg(pkg);
      const readyEdgesById = pkg?.inputPath
        ? (readyEdgesByIdCache.get(resolve(pkg.inputPath)) ?? null)
        : null;
      const targetBlk = targetBlockOverride ?? rec?.replayTargetBlock ?? rec?.blockNumber ?? null;
      const cachedParentHash =
        targetBlk !== null && typeof blockCache.get(targetBlk - 1)?.block?.hash === "string"
          ? String(blockCache.get(targetBlk - 1)!.block.hash)
          : null;
      const cachedTargetHash =
        targetBlk !== null && typeof blockCache.get(targetBlk)?.block?.hash === "string"
          ? String(blockCache.get(targetBlk)!.block.hash)
          : null;
      const selectedOrderflowWindowIndex = selectReplayOrderflowWindowIndex({
        isLiveRunMode: liveRunSpec !== undefined,
        standaloneOrderflowIndex,
        liveRunOrderflowIndex,
        pkgOrderflowIndex: liveRunSpec !== undefined ? null : loadOrderflowIndexForPkg(pkg),
      });
      return evaluateReplayOrderflowEvidence({
        triageRecord: rec,
        windowIndex: selectedOrderflowWindowIndex,
        touchBindings: tbOutcome?.table ?? null,
        touchBindingsUnavailableReason: tbOutcome?.unavailableReason ?? null,
        readyEdgesById,
        victimHashOverride,
        targetBlockOverride,
        ...(cachedParentHash ? { expectedParentBlockHash: cachedParentHash } : {}),
        ...(cachedTargetHash ? { expectedTargetBlockHash: cachedTargetHash } : {}),
        ...(expectedRunId ? { expectedRunId } : {}),
      });
    };

    const buildObservedReplayColumn = (input: {
      readonly strategyKind: CompetitorTriageRecord["strategyKind"] | null;
      readonly visibility: ReplayOrderflowVisibilitySummary | null;
      readonly actualReplay: ReplayExecutionSummary | undefined;
      readonly pureObservedReplay: ReplayExecutionSummary | undefined;
    }): DualColumnObservedReplaySummary | null => {
      if (!input.strategyKind || input.strategyKind === "EXCLUDED") return null;
      if (input.strategyKind === "UNKNOWN" && !input.visibility) return null;
      if (input.strategyKind === "BLOCKSCAN") {
        if (!input.actualReplay) {
          return Object.freeze({
            executed: false,
            mode: "top-of-block-shared",
            outcome: null,
            bestSimGrossWei: null,
            bestSubmittedNetEvWei: null,
            simPositiveCount: 0,
            replayRunDir: null,
            error: null,
          });
        }
        return Object.freeze({
          executed: true,
          mode: "top-of-block-shared",
          outcome: input.actualReplay.outcome,
          bestSimGrossWei: input.actualReplay.bestSimGrossWei,
          bestProductionNetEvWei: input.actualReplay.bestProductionNetEvWei ?? null,
          bestSubmittedNetEvWei: input.actualReplay.bestSubmittedNetEvWei,
          submissionStage: input.actualReplay.submissionStage ?? null,
          simPositiveCount: input.actualReplay.simPositiveCount,
          replayRunDir: input.actualReplay.replayRunDir,
          error: input.actualReplay.error,
        });
      }
      if (input.visibility?.status === "SEEN_ADMITTED" && input.pureObservedReplay) {
        return Object.freeze({
          executed: true,
          mode: "pure-observed-victim",
          outcome: input.pureObservedReplay.outcome,
          bestSimGrossWei: input.pureObservedReplay.bestSimGrossWei,
          bestProductionNetEvWei: input.pureObservedReplay.bestProductionNetEvWei ?? null,
          bestSubmittedNetEvWei: input.pureObservedReplay.bestSubmittedNetEvWei,
          submissionStage: input.pureObservedReplay.submissionStage ?? null,
          simPositiveCount: input.pureObservedReplay.simPositiveCount,
          replayRunDir: input.pureObservedReplay.replayRunDir,
          error: input.pureObservedReplay.error,
        });
      }
      if (
        input.visibility?.status === "SEEN_ADMITTED" &&
        input.visibility.source === "mev-share" &&
        input.actualReplay?.mevShareReplay?.status === "MATCHED"
      ) {
        return Object.freeze({
          executed: true,
          mode: "mev-share-hint",
          outcome: input.actualReplay.outcome,
          bestSimGrossWei: input.actualReplay.bestSimGrossWei,
          bestProductionNetEvWei: input.actualReplay.bestProductionNetEvWei ?? null,
          bestSubmittedNetEvWei: input.actualReplay.bestSubmittedNetEvWei,
          submissionStage: input.actualReplay.submissionStage ?? null,
          simPositiveCount: input.actualReplay.simPositiveCount,
          replayRunDir: input.actualReplay.replayRunDir,
          error: input.actualReplay.error,
        });
      }
      return Object.freeze({
        executed: false,
        mode: "not-triggered",
        outcome: input.visibility?.status ?? "JOURNAL_UNAVAILABLE",
        bestSimGrossWei: null,
        bestSubmittedNetEvWei: null,
        simPositiveCount: 0,
        replayRunDir: null,
        error: null,
      });
    };

    type InferredBatchChannel = "public-mempool" | "mev-blocker" | "servo" | "mev-share";
    interface BatchReplayGroup {
      readonly key: string;
      readonly groupKey: string;
      readonly targetBlock: number;
      readonly prefixThroughIndex: number | null;
      readonly prefixTxIndices: readonly number[] | null;
      readonly backrunVictimTx: string | null;
      inferredBackrunChannel?: InferredBatchChannel | null;
      readonly mevShareFramesFile?: string | null;
      readonly stateStreamReplayFile?: string | null;
      readonly stateStreamStreamName?: string | null;
      readonly ignoreBlockPrefix?: boolean;
      readonly anchorBlock: number;
      readonly readyPkg: ReadyPoolEntry;
    }
    const resolveUnambiguousOrderflowChannel = (
      vis: ReplayOrderflowVisibilitySummary | null | undefined,
    ): InferredBatchChannel | null => {
      if (!vis) return null;
      if (vis.txVisibilityStatus !== "SEEN_ADMITTED") return null;
      if (vis.stateStreamStatus === "SEEN_STATE_STREAM") return null;
      if (
        vis.source === "public-mempool" ||
        vis.source === "mev-blocker" ||
        vis.source === "servo" ||
        vis.source === "mev-share"
      ) {
        return vis.source;
      }
      return null;
    };

    const materializeStateStreamBundleFile = async (
      bundle: HistoricalStateStreamReplayBundle,
    ): Promise<string> => {
      const bundleDir = join(outDir, "state-stream-bundles");
      await mkdir(bundleDir, { recursive: true, mode: 0o700 });
      const safeStream = bundle.streamName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const filePath = join(bundleDir, `b${bundle.parentBlock + 1}-${safeStream}.json`);
      await writeFile(filePath, JSON.stringify(bundle, null, 2) + "\n", { mode: 0o600 });
      return filePath;
    };

    const executeBatchReplayGroups = async (
      sortedGroups: readonly BatchReplayGroup[],
    ): Promise<Map<string, ReplayExecutionSummary>> => {
      const replayResultsByGroup = new Map<string, ReplayExecutionSummary>();
      if (noReplay) return replayResultsByGroup;

      let replaysExecuted = 0;
      const replayCliPath = fileURLToPath(import.meta.url);

      // Step 1: A finite --max-replays spends its budget on primary groups first,
      // then State-Stream frame replays, then diagnostic pure-observed repeats.
      // Step 2: Sort the SELECTED groups monotonically by (readyDir, anchorBlock ASC) so
      // continuation checkpoints chain O(N) forward and same-block groups share exact warm state.
      const groupPriority = (g: BatchReplayGroup): number =>
        g.ignoreBlockPrefix ? 2 : g.stateStreamReplayFile ? 1 : 0;
      const budgetedGroups = [...sortedGroups]
        .sort((a, b) => groupPriority(a) - groupPriority(b))
        .slice(0, Number.isFinite(maxReplays) ? maxReplays : sortedGroups.length);
      const executionOrderedGroups = [...budgetedGroups].sort(
        (a, b) =>
          resolve(a.readyPkg.readyDir).localeCompare(resolve(b.readyPkg.readyDir)) ||
          a.anchorBlock - b.anchorBlock ||
          a.targetBlock - b.targetBlock ||
          groupPriority(a) - groupPriority(b) ||
          a.groupKey.localeCompare(b.groupKey),
      );
      if (executionOrderedGroups.length === 0) return replayResultsByGroup;

      const rawUpstreamIsLoopback = isLoopbackRpcUrl(rpcUrl);
      const readyPoolPrefix = readyPoolDir.endsWith("/") ? readyPoolDir : `${readyPoolDir}/`;
      const batchSharedStateDirByKey = new Map<string, string>();
      const batchRpcProxy: HistoricalRpcCachingProxyHandle = await startHistoricalRpcCachingProxy({
        upstreamRpcUrl: rpcUrl,
        initialBlockCache: blockCache,
      });
      const childRpcUrl = batchRpcProxy.url;
      try {
        for (const grp of executionOrderedGroups) {
          replaysExecuted++;

          const sliceTag = grp.stateStreamReplayFile
            ? `ss-${(grp.stateStreamStreamName ?? "stream").replace(/[^a-zA-Z0-9._-]/g, "_")}-g${replaysExecuted}`
            : grp.backrunVictimTx
              ? `${grp.ignoreBlockPrefix ? "bvpure" : "bv"}-${grp.backrunVictimTx.slice(2, 10)}-g${replaysExecuted}`
              : grp.prefixTxIndices && grp.prefixTxIndices.length > 0
                ? `s${grp.prefixTxIndices.length}-${grp.prefixTxIndices[grp.prefixTxIndices.length - 1]}-g${replaysExecuted}`
                : `p${grp.prefixThroughIndex ?? "top"}-g${replaysExecuted}`;
          const replayRunDir = join(outDir, "replays", `b${grp.targetBlock}-${sliceTag}`);

          const resolveBatchSharedStateDir = async (
            attemptReadyPkg: ReadyPoolEntry,
            effectiveCodeOverride: "0" | "1",
          ): Promise<{ readonly dir: string; readonly seededFromSnapshot: boolean } | null> => {
            if (noSharedLiveState) return null;
            const absReadyDir = resolve(attemptReadyPkg.readyDir);
            // Shared 7200 pool packages without snapshot seeds already share `<readyDir>/live-state` across runs.
            if (!attemptReadyPkg.seedStateDir && absReadyDir.startsWith(readyPoolPrefix)) {
              return null;
            }
            const stateKey = `${absReadyDir}|${attemptReadyPkg.seedStateDir ? resolve(attemptReadyPkg.seedStateDir) : ""}|${effectiveCodeOverride}`;
            let batchStateDir = batchSharedStateDirByKey.get(stateKey);
            if (!batchStateDir) {
              const slug = createHash("sha256").update(stateKey).digest("hex").slice(0, 12);
              batchStateDir = join(outDir, "batch-live-state", slug);
              await mkdir(batchStateDir, { recursive: true, mode: 0o700 });
              if (attemptReadyPkg.seedStateDir && !existsSync(join(batchStateDir, "continuation", "current.bin"))) {
                await cp(attemptReadyPkg.seedStateDir, batchStateDir, { recursive: true, force: true });
              }
              batchSharedStateDirByKey.set(stateKey, batchStateDir);
            }
            return { dir: batchStateDir, seededFromSnapshot: Boolean(attemptReadyPkg.seedStateDir) };
          };

          console.log(
            `[searcher/replay-live] replay group=${grp.groupKey} anchor=${grp.anchorBlock} ready=${grp.readyPkg.fromBlock}..${grp.readyPkg.toBlock} strictCutoff=${strictCutoff} sharedLiveState=${!noSharedLiveState}`,
          );

          const runChildReplayAttempt = async (
            attemptReadyPkg: ReadyPoolEntry,
            attemptRunDir: string,
          ): Promise<ReplayExecutionSummary> => {
            const effectiveCodeOverride = epochCodeByBlock.get(grp.targetBlock)?.override ?? codeOverride;
            const batchSharedState = await resolveBatchSharedStateDir(attemptReadyPkg, effectiveCodeOverride);
            const attemptArgs = [
              "--import",
              "tsx",
              replayCliPath,
              "--target-block",
              String(grp.targetBlock),
              "--run-dir",
              attemptRunDir,
              "--ready-dir",
              attemptReadyPkg.readyDir,
              "--ready-pool-dir",
              readyPoolDir,
              "--ready-window-blocks",
              String(readyWindowBlocks),
              "--profit-mode",
              profitMode,
              "--weth-input",
              wethInput,
              "--botvm-address",
              botvmAddress,
              "--botvm-owner",
              botvmOwner,
              "--botvm-code-override",
              effectiveCodeOverride,
              "--replay-mode",
              grp.ignoreBlockPrefix ? "diagnostic" : batchReplayMode,
              "--runtime-source",
              batchCodeRoot.sourceMode,
              ...(batchCodeRoot.releaseDir ? ["--release-dir", batchCodeRoot.releaseDir] : []),
            ];
            if (grp.stateStreamReplayFile) {
              attemptArgs.push(
                "--state-stream-replay-file",
                grp.stateStreamReplayFile,
                "--state-stream-timing",
                effectiveStateStreamTiming,
              );
            } else if (grp.backrunVictimTx !== null) {
              attemptArgs.push("--backrun-victim-tx", grp.backrunVictimTx);
              if (grp.ignoreBlockPrefix) {
                attemptArgs.push("--backrun-ignore-block-prefix");
              } else if (grp.inferredBackrunChannel) {
                attemptArgs.push("--backrun-channel", grp.inferredBackrunChannel);
                if (grp.inferredBackrunChannel === "mev-share") {
                  const { discoverMevShareFramesFile } = await import("./orderflow/mev-share-source.js");
                  const resolvedMevShareFramesFile =
                    grp.mevShareFramesFile ??
                    mevShareFramesFile ??
                    discoverMevShareFramesFile([
                      attemptReadyPkg.seedStateDir,
                      attemptReadyPkg.readyDir,
                      orderflowWindowFile ? dirname(orderflowWindowFile) : null,
                    ]);
                  if (resolvedMevShareFramesFile) {
                    attemptArgs.push("--mev-share-frames-file", resolvedMevShareFramesFile);
                  }
                }
              }
            }
            appendChildOrderflowEvidenceArgs(attemptArgs, {
              orderflowWindowFile,
              explicitOrderflowJournalDir: orderflowJournalDir,
              resolvedLiveRunJournalDir,
            });
            if (expectedRunId !== undefined) {
              attemptArgs.push("--expected-run-id", expectedRunId);
            } else {
              if (grp.prefixThroughIndex !== null) {
                attemptArgs.push("--prefix-through-index", String(grp.prefixThroughIndex));
              }
              if (grp.prefixTxIndices !== null && grp.prefixTxIndices.length > 0) {
                attemptArgs.push("--prefix-tx-indices", grp.prefixTxIndices.join(","));
              }
            }
            if (batchSharedState) {
              attemptArgs.push("--shared-live-state-dir", batchSharedState.dir);
            } else if (attemptReadyPkg.seedStateDir) {
              attemptArgs.push("--seed-state-dir", attemptReadyPkg.seedStateDir);
            }
            if (noSharedLiveState) {
              attemptArgs.push("--no-shared-live-state");
            }
            if (strictCutoff) {
              attemptArgs.push("--strict-cutoff");
            }
            if (maxHopsRaw !== undefined) {
              attemptArgs.push("--max-hops", maxHopsRaw);
            }
            if (disabledSelectors.length > 0) {
              attemptArgs.push("--disable-selectors", disabledSelectors.join(","));
            }
            const epoch = epochCodeByBlock.get(grp.targetBlock);
            if (epoch?.deployedCode && epoch.anchor !== grp.anchorBlock) {
              assert.equal(await readReplayExecutorCode(rpcUrl, botvmAddress, grp.anchorBlock, batchExecutorCodeCache), epoch.deployedCode,
                "executor changed between epoch probe and replay anchor");
            }
            const childEnv: NodeJS.ProcessEnv = {
              ...process.env,
              SEARCHER_LIVE_RPC_URL: childRpcUrl,
              MAINNET_RPC_URL: childRpcUrl,
              ...(batchSharedState ? { SEARCHER_REPLAY_BATCH_SHARED_STATE: "1" } : {}),
              ...(!rawUpstreamIsLoopback
                ? {
                    SEARCHER_PINNED_QUOTE_MULTICALL3: process.env.SEARCHER_PINNED_QUOTE_MULTICALL3 ?? "1",
                    SEARCHER_PINNED_QUOTE_MULTICALL3_CHUNK_SIZE:
                      process.env.SEARCHER_PINNED_QUOTE_MULTICALL3_CHUNK_SIZE ?? "200",
                  }
                : {}),
            };
            if (attemptReadyPkg.acceptanceDir) {
              applyLiveSnapshotAcceptanceEnv(
                childEnv,
                resolveUnpackedSnapshotAcceptanceEnv(attemptReadyPkg.acceptanceDir, attemptReadyPkg.readyDir),
              );
            }
            await runChildTsxProcess(
              attemptArgs,
              childEnv,
              rpcUrl,
              grp.stateStreamReplayFile
                ? `State-Stream replay ${grp.groupKey}`
                : grp.backrunVictimTx
                  ? `Backrun replay ${grp.groupKey}`
                  : `DryRun replay ${grp.groupKey}`,
            );
            if (grp.stateStreamReplayFile) {
              const summaryPath = join(attemptRunDir, "logs", "state-stream-replay-summary.json");
              assert(existsSync(summaryPath), `State-Stream replay finished without summary file: ${summaryPath}`);
              const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
              const ss = parseStateStreamReplaySummary(summary, attemptRunDir, {
                targetBlock: grp.targetBlock,
                streamName: grp.stateStreamStreamName ?? undefined,
              });
              const defaultWarmState = join(attemptRunDir, "state");
              return {
                replayRunDir: attemptRunDir,
                outcome: ss.replayable
                  ? ss.wavesDispatched > 0
                    ? "profitable_opportunity"
                    : "no_wave_dispatched"
                  : (ss.refusalReason ?? "not_replayable"),
                bestSimGrossWei: ss.bestGrossWei,
                bestSubmittedNetEvWei: ss.bestNetWei,
                simPositiveCount: ss.wavesDispatched,
                canonicalWarmStateDir: existsSync(join(defaultWarmState, "continuation", "current.bin"))
                  ? defaultWarmState
                  : null,
                stateStreamReplay: ss,
                error: ss.error,
              };
            }
            if (grp.backrunVictimTx !== null) {
              const summaryPath = join(attemptRunDir, "logs", "backrun-replay-summary.json");
              assert(existsSync(summaryPath), `Backrun replay finished without summary file: ${summaryPath}`);
              const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
              return parseBackrunReplaySummary(summary, attemptRunDir);
            }
            const summaryPath = join(attemptRunDir, "logs", "replay-summary.json");
            assert(existsSync(summaryPath), `Replay finished without summary file: ${summaryPath}`);
            const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
            return {
              replayRunDir: attemptRunDir,
              outcome: summary?.steps?.[0]?.outcome ?? null,
              bestSimGrossWei: String(summary?.bestSimGrossProfitWei ?? "0"),
              bestSubmittedNetEvWei: String(summary?.bestSubmittedNetEvWei ?? "0"),
              simPositiveCount: Number(summary?.simPositiveCount ?? 0),
              canonicalWarmStateDir:
                typeof summary?.canonicalWarmStateDir === "string"
                  ? summary.canonicalWarmStateDir
                  : null,
              error: null,
            };
          };

          try {
            const isGroupAutoLiveSnapshot =
              Boolean(grp.readyPkg.seedStateDir) &&
              extraReadyDir === undefined &&
              extraSeedStateDir === undefined;
            const isGroupExactPinned =
              batchReplayMode === "production" ||
              extraReadyDir !== undefined ||
              extraSeedStateDir !== undefined;
            const recovered = await executeReplayRecoveryPlan<ReplayExecutionSummary>({
              anchorBlock: grp.anchorBlock,
              isExactPinned: isGroupExactPinned,
              hasAutoSelectedLiveSnapshot: isGroupAutoLiveSnapshot,
              ...(isGroupAutoLiveSnapshot
                ? { tryLiveSnapshot: async () => runChildReplayAttempt(grp.readyPkg, replayRunDir) }
                : {}),
              onSnapshotFallback: async (reason) => {
                await rm(replayRunDir, { recursive: true, force: true }).catch(() => {});
                console.warn(
                  `[searcher/replay-live] ${JSON.stringify({
                    phase: "batch-replay-snapshot-fallback-ready7200",
                    groupKey: grp.groupKey,
                    anchorBlock: grp.anchorBlock,
                    reason: redactSecrets(reason, rpcUrl),
                  })}`,
                );
              },
              tryReady7200Fallback: async (fallbackReason) => {
                if (fallbackReason === null) {
                  return runChildReplayAttempt(grp.readyPkg, replayRunDir);
                }
                const bounds = await getParquetBounds();
                const idealTo = strictCutoff ? grp.anchorBlock : grp.targetBlock;
                const targetTo = bounds ? Math.min(idealTo, bounds.toBlock) : idealTo;
                const fromBlock = Math.max(bounds?.fromBlock ?? 1, targetTo - (readyWindowBlocks - 1));
                const fallbackRef = await ensureSharedReady7200Window({
                  fromBlock,
                  toBlock: targetTo,
                  poolRoot: readyPoolDir,
                  rpcUrl,
                  ...(strictCutoff ? { strictMaxToBlock: grp.anchorBlock } : {}),
                });
                const fallbackPkg: ReadyPoolEntry = {
                  readyDir: fallbackRef.readyDir,
                  inputPath: fallbackRef.inputPath,
                  fromBlock: fallbackRef.fromBlock,
                  toBlock: fallbackRef.toBlock,
                };
                const fallbackRunDir = `${replayRunDir}-ready7200-fallback`;
                return runChildReplayAttempt(fallbackPkg, fallbackRunDir);
              },
            });
            batchRecoveryEvents.push(recovered.summary);
            replayResultsByGroup.set(grp.key, recovered.result);
          } catch (err) {
            const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), rpcUrl);
            replayResultsByGroup.set(grp.key, {
              replayRunDir,
              outcome: "failed",
              bestSimGrossWei: "0",
              bestSubmittedNetEvWei: "0",
              simPositiveCount: 0,
              canonicalWarmStateDir: null,
              ...(grp.stateStreamReplayFile
                ? {
                    stateStreamReplay: Object.freeze({
                      targetBlock: grp.targetBlock,
                      streamName: grp.stateStreamStreamName ?? "bombora",
                      replayRunDir,
                      replayable: false,
                      refusalReason: "replay_failed",
                      framesInput: 0,
                      framesEvaluated: 0,
                      wavesDispatched: 0,
                      loweredWaveCount: 0,
                      loweredWaveRate: null,
                      withinBudgetWaveCount: 0,
                      evalTimeoutMs: 280,
                      maxWaveEvalMs: 0,
                      bestGrossWei: "0",
                      bestBidWei: "0",
                      bestNetWei: "0",
                      bestGasUsed: "0",
                      bestLoweredMode: null,
                      wallElapsedMs: 0,
                      error: safeMsg,
                    }),
                  }
                : {}),
              error: safeMsg,
            });
          }
        }
      } finally {
        const proxyStats = batchRpcProxy.stats();
        await batchRpcProxy.close();
        console.log(
          `[searcher/replay-live] ${JSON.stringify({
            phase: "batch-rpc-cache-stats",
            ...proxyStats,
          })}`,
        );
      }

      return replayResultsByGroup;
    };

    const resolvePostReplayCoreVerdict = async (
      rec: CompetitorTriageRecord,
      resolvedReady: { readonly status: TxReadyResolutionStatus; readonly pkg: ReadyPoolEntry | null },
      rep: ReplayExecutionSummary | undefined,
    ): Promise<CompetitorCoreVerdict> => {
      let coreVerdict = classifyTriageStaticGap(rec, resolvedReady.status);
      if (coreVerdict === "ALL_COVERED_TRIAGE_ONLY" && rep) {
        if (rep.error || rep.outcome === "rpc_error") {
          coreVerdict = "REPLAY_FAILED";
        } else if (rep.outcome === "prefix_diverged") {
          coreVerdict = "PREFIX_DIVERGED";
        } else if (rep.outcome === "prefix_incomplete") {
          coreVerdict = "PREFIX_INCOMPLETE";
        } else if (rep.outcome === "victim_reverted") {
          coreVerdict = "VICTIM_REVERTED";
        } else if (rep.outcome === "no_impacted_pools") {
          coreVerdict = "NO_IMPACTED_POOLS";
        } else if (BigInt(rep.bestSubmittedNetEvWei) > 0n) {
          coreVerdict = "POSITIVE_EV_CAPTURED";
        } else if (
          rep.submissionStage === "candidate_only" &&
          BigInt(rep.bestProductionNetEvWei ?? "0") > 0n
        ) {
          coreVerdict = "POSITIVE_EV_CANDIDATE_ONLY";
        } else if (BigInt(rep.bestSimGrossWei) > 0n) {
          coreVerdict = "SIM_POSITIVE_EV_GATED";
        } else {
          coreVerdict = "GAP_ENUM_OR_SOLVER";
          if (rep.canonicalWarmStateDir && resolvedReady.pkg) {
            const contDir = join(rep.canonicalWarmStateDir, "continuation");
            if (existsSync(join(contDir, "current.bin"))) {
              const postCov = await inspectStaticRouteCoverage({
                readyInputPath: resolvedReady.pkg.inputPath,
                continuationDir: contDir,
                legs: rec.legs,
              });
              if (postCov.routeVerdict === "GAP_UNQUOTED_EDGE") {
                coreVerdict = "GAP_UNQUOTED_EDGE";
              }
            }
          }
        }
      }
      return coreVerdict;
    };

    const summarizeReadyPoolEntries = () =>
      readyPool.map((p) => {
        const contPath = p.seedStateDir
          ? existsSync(join(p.seedStateDir, "continuation", "current.bin"))
            ? join(p.seedStateDir, "continuation")
            : p.seedStateDir
          : join(p.readyDir, "live-state", "continuation");
        return {
          readyDir: p.readyDir,
          fromBlock: p.fromBlock,
          toBlock: p.toBlock,
          liveStateHeadBlock: resolveContinuationHeadBlock(contPath)?.headBlock ?? null,
        };
      });

    const summarizeStaticGapBuckets = (
      records: ReadonlyArray<{ readonly rec: CompetitorTriageRecord; readonly coreVerdict: CompetitorCoreVerdict }>,
    ) => {
      const missingSelectorStats = new Map<string, { count: number; ethWei: bigint }>();
      const uncapturedCallStats = new Map<string, { count: number; ethWei: bigint }>();
      for (const { rec, coreVerdict } of records) {
        if (rec.coverage && rec.coverage.routeVerdict !== "ALL_COVERED") {
          const compGross = BigInt(rec.ethWethGrossWei);
          for (const leg of rec.coverage.legs) {
            if (leg.status !== "UNADAPTED_SELECTOR" && leg.status !== "UNDISCOVERED_EDGE" && !leg.status.startsWith("UNQUOTED_")) {
              continue;
            }
            const key = `${leg.status}:${leg.selector}:${leg.pool}`;
            const cur = missingSelectorStats.get(key) ?? { count: 0, ethWei: 0n };
            cur.count++;
            if (compGross > 0n) cur.ethWei += compGross;
            missingSelectorStats.set(key, cur);
          }
        } else if (coreVerdict === "GAP_UNCAPTURED_NON_SWAP_LEG") {
          const compGross = BigInt(rec.ethWethGrossWei);
          const keys = rec.uncapturedCalls.length > 0 ? rec.uncapturedCalls : ["(no-direct-bot-call)"];
          for (const key of keys) {
            const cur = uncapturedCallStats.get(key) ?? { count: 0, ethWei: 0n };
            cur.count++;
            if (compGross > 0n) cur.ethWei += compGross;
            uncapturedCallStats.set(key, cur);
          }
        }
      }
      const sortBuckets = (m: Map<string, { count: number; ethWei: bigint }>) =>
        [...m.entries()]
          .sort((a, b) => (b[1].ethWei > a[1].ethWei ? 1 : b[1].ethWei < a[1].ethWei ? -1 : b[1].count - a[1].count))
          .slice(0, 20)
          .map(([key, stat]) => ({ key, count: stat.count, compGrossEth: formatEth(stat.ethWei.toString()) }));
      return {
        topStaticGaps: sortBuckets(missingSelectorStats),
        topUncapturedNonSwapCalls: sortBuckets(uncapturedCallStats),
      };
    };

    const useDirectTargetTxPipeline =
      unifiedGapReport !== null ||
      hasExplicitTx ||
      txFile !== undefined ||
      competitorAddr !== undefined;

    if (!useDirectTargetTxPipeline && (shadowLogFile !== undefined || liveRunSpec !== undefined)) {
      let resolvedShadowPath: string | null = null;
      let liveRunLoaded: LoadedLiveRunVictims | null = null;
      let liveRunStateStreamShadowClues: readonly StateStreamShadowClue[] = [];
      let liveRunStateStreamFrames: LoadedLiveRunStateStreamFrames | null = null;
      let shadowGroups: ShadowSubmissionGroup[];

      if (liveRunSpec !== undefined) {
        liveRunLoaded = loadLiveRunVictimGroups({
          spec: liveRunSpec,
          victimMode,
          runsRoot: liveRunsRoot,
          orderflowJournalDir,
          limit: limitExplicit ? limit : undefined,
          fromBlock: liveFromBlock,
          toBlock: liveToBlock,
          includeFilteredDrops,
        });
        resolveJournalDirForLiveRun(liveRunLoaded.runInfo);
        liveRunStateStreamShadowClues = readStateStreamShadowCluesForRun(liveRunLoaded.runInfo);
        if (!noStateStreamReplay) {
          liveRunStateStreamFrames =
            stateStreamFramesFile !== undefined
              ? readStateStreamReplayBundlesFromFile(stateStreamFramesFile, {
                  fromBlock: liveFromBlock,
                  toBlock: liveToBlock,
                })
              : await readStateStreamReplayBundlesForRunAsync(liveRunLoaded.runInfo, {
                  fromBlock: liveFromBlock,
                  toBlock: liveToBlock,
                });
        }
        shadowGroups = [...liveRunLoaded.groups];
        console.log(
          `[searcher/replay-live] phase=live-run-loaded runId=${liveRunLoaded.runInfo.runId} ` +
            `selector=${liveRunLoaded.runInfo.selector} status=${liveRunLoaded.runInfo.permitStatus ?? "-"} ` +
            `victimMode=${liveRunLoaded.victimMode} ` +
            `blockWindow=${liveRunLoaded.effectiveFromBlock ?? "-"}..${liveRunLoaded.effectiveToBlock ?? "-"} ` +
            `shadowFiles=${liveRunLoaded.stats.shadowFilesRead.join(",") || "none"} ` +
            `bundled=${liveRunLoaded.stats.bundledVictims} seenOnly=${liveRunLoaded.stats.seenOnlyVictims} ` +
            `stateStreamShadowClues=${liveRunStateStreamShadowClues.length} ` +
            `stateStreamFrameBundles=${liveRunStateStreamFrames?.bundles.length ?? 0} total=${shadowGroups.length}`,
        );
      } else {
        resolvedShadowPath = resolve(shadowLogFile!);
        assert(existsSync(resolvedShadowPath), `Shadow log file not found: ${resolvedShadowPath}`);
        shadowGroups = parseShadowSubmissionGroups(
          resolvedShadowPath,
          limitExplicit ? limit : undefined,
        );
        if (!noStateStreamReplay && stateStreamFramesFile !== undefined) {
          liveRunStateStreamFrames = readStateStreamReplayBundlesFromFile(stateStreamFramesFile, {
            fromBlock: liveFromBlock,
            toBlock: liveToBlock,
          });
        }
      }

      const victimReceipts: Array<any | null> = new Array(shadowGroups.length);
      let receiptNext = 0;
      await Promise.all(
        Array.from({ length: Math.min(8, Math.max(1, shadowGroups.length)) }, async () => {
          while (receiptNext < shadowGroups.length) {
            const i = receiptNext++;
            victimReceipts[i] = await fetchOptionalTxReceipt(rpcUrl, shadowGroups[i]!.victimTxHash);
          }
        }),
      );

      const victimBlocks: Array<number | null> = victimReceipts.map((r) => {
        if (!r || !r.blockNumber) return null;
        const ok = r.status === undefined ? true : Number(BigInt(r.status)) === 1;
        return ok ? Number(BigInt(r.blockNumber)) : null;
      });
      const minedVictimBlocks = victimBlocks.filter((b): b is number => b !== null);
      const minVictimBlk = minedVictimBlocks.length > 0 ? Math.min(...minedVictimBlocks) : null;
      const maxVictimBlk = minedVictimBlocks.length > 0 ? Math.max(...minedVictimBlocks) : null;

      if (liveRunLoaded !== null) {
        const ofFrom =
          minVictimBlk !== null && liveRunLoaded.effectiveFromBlock !== null
            ? Math.min(minVictimBlk, liveRunLoaded.effectiveFromBlock)
            : (minVictimBlk ?? liveRunLoaded.effectiveFromBlock);
        const ofTo =
          maxVictimBlk !== null && liveRunLoaded.effectiveToBlock !== null
            ? Math.max(maxVictimBlk, liveRunLoaded.effectiveToBlock)
            : (maxVictimBlk ?? liveRunLoaded.effectiveToBlock);
        if (ofFrom !== null && ofTo !== null && ofTo >= ofFrom) {
          liveRunOrderflowIndex = buildLiveRunOrderflowIndex(liveRunLoaded.runInfo, ofFrom, ofTo);
        }
      }

      let liveRunStagedReady: {
        readonly pkg: ReadyPoolEntry;
        readonly releaseDir: string;
        readonly edgeRows: number;
        readonly reusedCache: boolean;
      } | null = null;
      if (liveRunLoaded !== null && extraReadyDir === undefined && liveRunLoaded.runInfo.runtimeInputDir) {
        try {
          const staged = stageLiveRunReadyInput({
            runInfo: liveRunLoaded.runInfo,
            stageRootDir: join(readyPoolDir, "live-releases"),
          });
          if (staged) {
            const verified = await verifyReadyPackage(staged.readyDir);
            liveRunStagedReady = {
              pkg: {
                readyDir: verified.readyDir,
                inputPath: verified.inputPath,
                fromBlock: verified.fromBlock,
                toBlock: verified.toBlock,
                releaseDir: staged.releaseDir,
                acceptanceDir: staged.acceptanceDir,
              },
              releaseDir: staged.releaseDir,
              edgeRows: verified.edgeRows,
              reusedCache: staged.reusedCache,
            };
            console.log(
              `[searcher/replay-live] phase=live-run-ready-staged releaseDir=${staged.releaseDir} ` +
                `readyDir=${verified.readyDir} fromBlock=${verified.fromBlock} toBlock=${verified.toBlock} ` +
                `rows=${verified.edgeRows} reusedCache=${staged.reusedCache} ` +
                `edgeTouchBindings=${staged.edgeTouchBindingsPath ? "present" : staged.touchBindingsExpectedButMissing ? "EXPECTED_MISSING" : "absent"}`,
            );
          }
        } catch (stageErr) {
          console.warn(
            `[searcher/replay-live] warn: failed to stage live-run release runtime-input: ${redactSecrets(
              stageErr instanceof Error ? stageErr.message : String(stageErr),
              rpcUrl,
            )}`,
          );
        }
      }

      const initialSelectedStateStreamBundles =
        !noReplay && !noStateStreamReplay && liveRunStateStreamFrames
          ? selectLiveRunStateStreamReplayBundles({
              loaded: liveRunStateStreamFrames,
              shadowClues: liveRunStateStreamShadowClues,
              explicitBlockFilter: liveFromBlock !== undefined || liveToBlock !== undefined,
              explicitFramesFile: stateStreamFramesFile !== undefined,
            })
          : [];
      const stateStreamInitialBlocks = [
        ...new Set(initialSelectedStateStreamBundles.map((b) => b.parentBlock + 1)),
      ];

      console.log(
        `[searcher/replay-live] phase=shadow-fetched victims=${shadowGroups.length} mined=${minedVictimBlocks.length} ` +
          `stateStreamBlocks=${stateStreamInitialBlocks.length} ` +
          `victimRange=${minVictimBlk ?? "-"}..${maxVictimBlk ?? "-"} ` +
          `initialPool=${readyPool.map((p) => `${p.fromBlock}..${p.toBlock}`).join(",") || "none"} ` +
          `parquetBounds=${parquetBounds ? `${parquetBounds.fromBlock}..${parquetBounds.toBlock}` : "unavailable"} ` +
          `mode=${strictCutoff ? "strict-cutoff" : "forward-causal"} noReplay=${noReplay}`,
      );

      const plannedWindows = await ensureReadyPoolWindowsForBlocks(
        [...minedVictimBlocks, ...stateStreamInitialBlocks],
        {
          isBackrunOnly: true,
          fallbackReadyPkg: liveRunStagedReady?.pkg ?? null,
        },
      );
      const victimReadyResolutions: Array<{
        readonly status: TxReadyResolutionStatus;
        readonly pkg: ReadyPoolEntry | null;
      } | null> = await Promise.all(
        victimBlocks.map((b) => (b !== null ? resolveReadyForTx(b) : Promise.resolve(null))),
      );
      await ensureReadyEdgesLoadedForPkgs(victimReadyResolutions.map((r) => r?.pkg));

      // Stage 0: scan victimIdx+1..+4 for our tx or shared-pool candidates.
      const stage0Results: ShadowStage0Result[] = new Array(shadowGroups.length);
      let s0Next = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, Math.max(1, shadowGroups.length)) }, async () => {
          while (s0Next < shadowGroups.length) {
            const i = s0Next++;
            const grp = shadowGroups[i]!;
            const resolvedReady = victimReadyResolutions[i];
            stage0Results[i] = await resolveShadowVictimWinner({
              rpcUrl,
              victimTxHash: grp.victimTxHash,
              victimReceipt: victimReceipts[i],
              shadowEdgeIds: grp.edgeIds,
              readyInputPath: resolvedReady?.pkg?.inputPath,
              botvmAddress,
              botvmOwner,
              blockCache,
            });
          }
        }),
      );

      // Stage 1/2 triage over candidate txs in block order per victim, stopping as soon as an
      // earlier candidate wins (`cycleClosed && strategyKind !== "EXCLUDED"`), skipping causal
      // simulations on non-sandwich `!cycleClosed` txs, and using block-cached `trace_block` when
      // >= 2 distinct candidates share a block.
      const candidateBlockCounts = new Map<number, Set<string>>();
      for (let i = 0; i < stage0Results.length; i++) {
        const s0 = stage0Results[i]!;
        if (s0.status !== "CANDIDATES" || s0.victimBlockNumber === null) continue;
        let seen = candidateBlockCounts.get(s0.victimBlockNumber);
        if (!seen) {
          seen = new Set();
          candidateBlockCounts.set(s0.victimBlockNumber, seen);
        }
        for (const cand of s0.candidates) seen.add(cand.txHash.toLowerCase());
      }
      const triagedByCacheKey = new Map<string, CompetitorTriageRecord>();
      const inFlightTriageByCacheKey = new Map<string, Promise<CompetitorTriageRecord>>();
      const getOrTriageCandidate = (args: {
        readonly cacheKey: string;
        readonly txHash: string;
        readonly readyInputPath: string | undefined;
        readonly continuationDir: string | undefined;
        readonly skipCausalIfNotClosedCycle: boolean;
        readonly preferBlockTrace: boolean;
      }): Promise<CompetitorTriageRecord> => {
        const existing = triagedByCacheKey.get(args.cacheKey);
        if (existing) return Promise.resolve(existing);
        const pending = inFlightTriageByCacheKey.get(args.cacheKey);
        if (pending) return pending;
        const promise = triageCompetitorTx({
          rpcUrl,
          txHash: args.txHash,
          readyInputPath: args.readyInputPath,
          continuationDir: args.continuationDir,
          blockCache,
          skipCausalIfNotClosedCycle: args.skipCausalIfNotClosedCycle,
          preferBlockTrace: args.preferBlockTrace,
          foldingPolicy: sharedFoldingPolicy,
          ...(sharedLiveRunCatalogPoolStatus ? { catalogPoolStatus: sharedLiveRunCatalogPoolStatus } : {}),
        }).then((rec) => {
          triagedByCacheKey.set(args.cacheKey, rec);
          inFlightTriageByCacheKey.delete(args.cacheKey);
          return rec;
        });
        inFlightTriageByCacheKey.set(args.cacheKey, promise);
        return promise;
      };
      const candidateVictimIndices: number[] = [];
      for (let i = 0; i < stage0Results.length; i++) {
        if (stage0Results[i]!.status === "CANDIDATES") candidateVictimIndices.push(i);
      }
      let vCursor = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, Math.max(1, candidateVictimIndices.length)) }, async () => {
          while (vCursor < candidateVictimIndices.length) {
            const idx = candidateVictimIndices[vCursor++]!;
            const s0 = stage0Results[idx]!;
            const pkg = victimReadyResolutions[idx]?.pkg;
            const readyInputPath = pkg?.inputPath;
            const continuationDir = resolveContinuationDirForPkg(pkg);
            const sandwichBackHash = s0.sandwichBackrunTxHash?.toLowerCase() ?? null;
            const preferBlockTrace =
              s0.victimBlockNumber !== null &&
              (candidateBlockCounts.get(s0.victimBlockNumber)?.size ?? 0) >= 2;
            for (const cand of s0.candidates) {
              const candHash = cand.txHash.toLowerCase();
              const isSandwichBack = sandwichBackHash !== null && candHash === sandwichBackHash;
              const cacheKey = `${candHash}::${readyInputPath ?? ""}::${continuationDir ?? ""}`;
              const rec = await getOrTriageCandidate({
                cacheKey,
                txHash: candHash,
                readyInputPath,
                continuationDir,
                skipCausalIfNotClosedCycle: !isSandwichBack,
                preferBlockTrace,
              });
              // `selectShadowArbitrageWinner` picks the first candidate in block order with
              // `cycleClosed && strategyKind !== "EXCLUDED"`, so trailing candidates are dead work.
              if (rec.cycleClosed && rec.strategyKind !== "EXCLUDED") {
                break;
              }
            }
          }
        }),
      );

      const winnerSelections: ShadowWinnerSelection[] = new Array(shadowGroups.length);
      const lossAttributions: Array<ShadowLossAttribution | null> = new Array(shadowGroups.length);
      const replayGroupsMap = new Map<string, BatchReplayGroup>();

      for (let i = 0; i < shadowGroups.length; i++) {
        const grp = shadowGroups[i]!;
        const s0 = stage0Results[i]!;
        const pkg = victimReadyResolutions[i]?.pkg;
        const readyInputPath = pkg?.inputPath;
        const continuationDir = resolveContinuationDirForPkg(pkg);
        const candRecords = new Map<string, CompetitorTriageRecord>();
        for (const cand of s0.candidates) {
          const cacheKey = `${cand.txHash.toLowerCase()}::${readyInputPath ?? ""}::${continuationDir ?? ""}`;
          const rec = triagedByCacheKey.get(cacheKey);
          if (rec) candRecords.set(cand.txHash.toLowerCase(), rec);
        }
        const selection = selectShadowArbitrageWinner({
          stage0: s0,
          triagedCandidates: candRecords,
        });
        winnerSelections[i] = selection;
        lossAttributions[i] =
          grp.submissionCount > 0 &&
          selection.outcome === "COMPETITOR_WON" &&
          selection.winnerRecord !== null &&
          s0.victimBlockNumber !== null &&
          s0.baseFeePerGas !== null
            ? classifyShadowLossDimension(
                grp,
                s0.victimBlockNumber,
                BigInt(s0.baseFeePerGas),
                selection.winnerRecord,
              )
            : null;

        const rec = selection.winnerRecord;
        const resolvedReady = victimReadyResolutions[i];
        if (
          selection.outcome === "COMPETITOR_WON" &&
          rec &&
          resolvedReady &&
          (resolvedReady.status === "COVERED" || resolvedReady.status === "STALE_FALLBACK") &&
          resolvedReady.pkg &&
          rec.coverage?.routeVerdict === "ALL_COVERED" &&
          rec.cycleClosed &&
          s0.victimBlockNumber !== null
        ) {
          if (rec.strategyKind === "BACKRUN") {
            const victimForReplay = grp.victimTxHash;
            const groupKey = `${s0.victimBlockNumber}:backrun:${victimForReplay}`;
            const mapKey = `${resolve(resolvedReady.pkg.readyDir)}::${groupKey}`;
            const vis = evaluateOrderflowVisibility(
              rec,
              resolvedReady.pkg,
              victimForReplay,
              s0.victimBlockNumber,
            );
            const inferredSource =
              batchReplayMode === "production" ? resolveUnambiguousOrderflowChannel(vis) : null;
            if (!replayGroupsMap.has(mapKey)) {
              replayGroupsMap.set(mapKey, {
                key: mapKey,
                groupKey,
                targetBlock: s0.victimBlockNumber,
                prefixThroughIndex: null,
                prefixTxIndices: null,
                backrunVictimTx: victimForReplay,
                inferredBackrunChannel: inferredSource,
                ...(inferredSource === "mev-share" && liveRunLoaded?.runInfo.runDir
                  ? {
                      mevShareFramesFile:
                        mevShareFramesFile ??
                        (await import("./orderflow/mev-share-source.js")).discoverMevShareFramesFile([
                          liveRunLoaded.runInfo.runDir,
                        ]),
                    }
                  : {}),
                anchorBlock: s0.victimBlockNumber - 1,
                readyPkg: resolvedReady.pkg,
              });
            } else {
              const existing = replayGroupsMap.get(mapKey)!;
              if (existing.inferredBackrunChannel !== inferredSource) {
                existing.inferredBackrunChannel = null;
              }
            }
            if (vis?.status === "SEEN_ADMITTED" && vis.source !== "mev-share") {
              const pureGroupKey = `${s0.victimBlockNumber}:backrun-pure:${victimForReplay}`;
              const pureMapKey = `${resolve(resolvedReady.pkg.readyDir)}::${pureGroupKey}`;
              if (!replayGroupsMap.has(pureMapKey)) {
                replayGroupsMap.set(pureMapKey, {
                  key: pureMapKey,
                  groupKey: pureGroupKey,
                  targetBlock: s0.victimBlockNumber,
                  prefixThroughIndex: null,
                  prefixTxIndices: null,
                  backrunVictimTx: victimForReplay,
                  ignoreBlockPrefix: true,
                  anchorBlock: s0.victimBlockNumber - 1,
                  readyPkg: resolvedReady.pkg,
                });
              }
            }
          } else if (rec.strategyKind === "BLOCKSCAN" && rec.replayTargetBlock !== null) {
            const groupKey = replayGroupKey(rec);
            const mapKey = `${resolve(resolvedReady.pkg.readyDir)}::${groupKey}`;
            if (!replayGroupsMap.has(mapKey)) {
              replayGroupsMap.set(mapKey, {
                key: mapKey,
                groupKey,
                ...stage3ReplayTarget(rec),
                readyPkg: resolvedReady.pkg,
              });
            }
          }
        }
      }

      const seenStateStreamVictimBlocks = new Set<number>();
      for (let i = 0; i < shadowGroups.length; i++) {
        const grp = shadowGroups[i]!;
        const s0 = stage0Results[i]!;
        const selection = winnerSelections[i]!;
        const resolvedReady = victimReadyResolutions[i];
        if (s0.victimBlockNumber !== null && liveRunStateStreamFrames?.bundlesByBlock.has(s0.victimBlockNumber)) {
          const vis = evaluateOrderflowVisibility(
            selection.winnerRecord,
            resolvedReady?.pkg,
            grp.victimTxHash,
            s0.victimBlockNumber,
          );
          if (vis?.status === "SEEN_STATE_STREAM") {
            seenStateStreamVictimBlocks.add(s0.victimBlockNumber);
          }
        }
      }

      const selectedStateStreamBundles =
        !noReplay && !noStateStreamReplay && liveRunStateStreamFrames
          ? selectLiveRunStateStreamReplayBundles({
              loaded: liveRunStateStreamFrames,
              shadowClues: liveRunStateStreamShadowClues,
              seenStateStreamBlocks: seenStateStreamVictimBlocks,
              explicitBlockFilter: liveFromBlock !== undefined || liveToBlock !== undefined,
              explicitFramesFile: stateStreamFramesFile !== undefined,
            })
          : [];
      if (selectedStateStreamBundles.length > 0) {
        const ssReadyByBlock = new Map<number, ReadyPoolEntry | null>();
        for (const bundle of selectedStateStreamBundles) {
          const targetBlock = bundle.parentBlock + 1;
          let pkg = ssReadyByBlock.get(targetBlock);
          if (pkg === undefined) {
            const resolved = await resolveReadyForTx(targetBlock);
            pkg =
              resolved.status === "COVERED" || resolved.status === "STALE_FALLBACK"
                ? resolved.pkg
                : null;
            ssReadyByBlock.set(targetBlock, pkg);
          }
          if (!pkg) continue;
          const groupKey = `${targetBlock}:state-stream:${bundle.streamName}`;
          const mapKey = `${resolve(pkg.readyDir)}::${groupKey}`;
          if (replayGroupsMap.has(mapKey)) continue;
          const bundleFilePath = await materializeStateStreamBundleFile(bundle);
          replayGroupsMap.set(mapKey, {
            key: mapKey,
            groupKey,
            targetBlock,
            prefixThroughIndex: null,
            prefixTxIndices: null,
            backrunVictimTx: null,
            stateStreamReplayFile: bundleFilePath,
            stateStreamStreamName: bundle.streamName,
            anchorBlock: targetBlock - 1,
            readyPkg: pkg,
          });
        }
      }

      const sortedShadowReplayGroups = [...replayGroupsMap.values()].sort(
        (a, b) =>
          a.readyPkg.readyDir.localeCompare(b.readyPkg.readyDir) ||
          a.anchorBlock - b.anchorBlock ||
          a.targetBlock - b.targetBlock ||
          a.groupKey.localeCompare(b.groupKey),
      );
      const replayResultsByGroup = await executeBatchReplayGroups(sortedShadowReplayGroups);

      const executedStateStreamReplays: StateStreamBatchReplaySummary[] = [];
      const stateStreamReplaysByBlock = new Map<number, StateStreamBatchReplaySummary[]>();
      for (const res of replayResultsByGroup.values()) {
        if (!res.stateStreamReplay) continue;
        executedStateStreamReplays.push(res.stateStreamReplay);
      }
      executedStateStreamReplays.sort(
        (a, b) => a.targetBlock - b.targetBlock || a.streamName.localeCompare(b.streamName),
      );
      for (const ss of executedStateStreamReplays) {
        let list = stateStreamReplaysByBlock.get(ss.targetBlock);
        if (!list) {
          list = [];
          stateStreamReplaysByBlock.set(ss.targetBlock, list);
        }
        list.push(ss);
      }
      const stateStreamReplaySummary = summarizeStateStreamBatchReplays({
        enabled: !noReplay && !noStateStreamReplay,
        loaded: liveRunStateStreamFrames,
        selectedCount: selectedStateStreamBundles.length,
        results: executedStateStreamReplays,
      });

      const detailsPath = join(outDir, "details.jsonl");
      await writeFile(detailsPath, "", { mode: 0o600 });

      const shadowDetails: ShadowCompetitorGapDetail[] = [];
      const verdictCounts = new Map<string, number>();
      const dualColumnVerdictCounts = new Map<string, number>();
      const orderflowVisibilityCounts = new Map<string, number>();
      const laneCounts = new Map<string, number>();
      const readyStatusCounts = new Map<string, number>();
      const shadowOutcomeCounts = new Map<string, number>();
      const shadowLossDimensionCounts = new Map<string, number>();
      const victimOriginCounts = new Map<string, number>();
      const competitorBotStats = new Map<
        string,
        { wins: number; eoas: Set<string>; grossWei: bigint; bidWei: bigint }
      >();
      const winnerVerdictRecords: Array<{ readonly rec: CompetitorTriageRecord; readonly coreVerdict: CompetitorCoreVerdict }> = [];

      for (let i = 0; i < shadowGroups.length; i++) {
        const grp = shadowGroups[i]!;
        const s0 = stage0Results[i]!;
        const selection = winnerSelections[i]!;
        const lossAttr = lossAttributions[i] ?? null;
        const resolvedReady = victimReadyResolutions[i];
        const rec = selection.winnerRecord;

        let coreVerdict: CompetitorCoreVerdict | null = null;
        let staticVerdict: CompetitorCoreVerdict | null = null;
        let liveLaneStatus: LiveLaneStatus | null = null;
        let rep: ReplayExecutionSummary | undefined;
        let pureObservedRep: ReplayExecutionSummary | undefined;

        if (resolvedReady) {
          readyStatusCounts.set(resolvedReady.status, (readyStatusCounts.get(resolvedReady.status) ?? 0) + 1);
        }

        const orderflowVisibility =
          s0.victimBlockNumber !== null
            ? evaluateOrderflowVisibility(
                rec,
                resolvedReady?.pkg,
                grp.victimTxHash,
                s0.victimBlockNumber,
              )
            : null;
        if (orderflowVisibility) {
          orderflowVisibilityCounts.set(
            orderflowVisibility.status,
            (orderflowVisibilityCounts.get(orderflowVisibility.status) ?? 0) + 1,
          );
        }

        if (rec && resolvedReady) {
          const groupKey =
            rec.strategyKind === "BACKRUN" && s0.victimBlockNumber !== null
              ? `${s0.victimBlockNumber}:backrun:${grp.victimTxHash}`
              : replayGroupKey(rec);
          const mapKey =
            resolvedReady.pkg && groupKey
              ? `${resolve(resolvedReady.pkg.readyDir)}::${groupKey}`
              : "";
          staticVerdict = classifyTriageStaticGap(rec, resolvedReady.status);
          rep =
            staticVerdict === "ALL_COVERED_TRIAGE_ONLY" && mapKey
              ? replayResultsByGroup.get(mapKey)
              : undefined;
          if (
            staticVerdict === "ALL_COVERED_TRIAGE_ONLY" &&
            rec.strategyKind === "BACKRUN" &&
            s0.victimBlockNumber !== null &&
            resolvedReady.pkg &&
            orderflowVisibility?.status === "SEEN_ADMITTED"
          ) {
            const pureKey = `${resolve(resolvedReady.pkg.readyDir)}::${s0.victimBlockNumber}:backrun-pure:${grp.victimTxHash}`;
            pureObservedRep = replayResultsByGroup.get(pureKey);
          }
          coreVerdict = await resolvePostReplayCoreVerdict(rec, resolvedReady, rep);
          liveLaneStatus = liveLaneForRecord(rec, liveRunLoaded?.runInfo.strategy ?? null);

          verdictCounts.set(coreVerdict, (verdictCounts.get(coreVerdict) ?? 0) + 1);
          laneCounts.set(liveLaneStatus, (laneCounts.get(liveLaneStatus) ?? 0) + 1);
          winnerVerdictRecords.push({ rec, coreVerdict });

          const botKey = rec.txTo ?? "(none)";
          const botStat = competitorBotStats.get(botKey) ?? {
            wins: 0,
            eoas: new Set<string>(),
            grossWei: 0n,
            bidWei: 0n,
          };
          botStat.wins += 1;
          if (rec.txFrom) botStat.eoas.add(rec.txFrom);
          botStat.grossWei += BigInt(rec.ethWethGrossWei);
          botStat.bidWei += BigInt(rec.priorityFeeCostWei) + BigInt(rec.coinbaseInternalBribeWei);
          competitorBotStats.set(botKey, botStat);
        }

        const liveObservedReplay = rec
          ? buildObservedReplayColumn({
              strategyKind: rec.strategyKind,
              visibility: orderflowVisibility,
              actualReplay: rep,
              pureObservedReplay: pureObservedRep,
            })
          : null;
        const dualColumnVerdict = rec
          ? resolveDualColumnOrderflowVerdict({
              strategyKind: rec.strategyKind,
              staticVerdict,
              visibilityStatus: orderflowVisibility?.status ?? null,
              actualReplay: rep,
              observedReplay: liveObservedReplay,
            })
          : null;
        if (dualColumnVerdict) {
          dualColumnVerdictCounts.set(
            dualColumnVerdict,
            (dualColumnVerdictCounts.get(dualColumnVerdict) ?? 0) + 1,
          );
        }

        const victimOrigin: "bundled" | "seen-only" =
          grp.victimOrigin ?? (grp.submissionCount > 0 ? "bundled" : "seen-only");
        victimOriginCounts.set(victimOrigin, (victimOriginCounts.get(victimOrigin) ?? 0) + 1);

        shadowOutcomeCounts.set(
          selection.outcome,
          (shadowOutcomeCounts.get(selection.outcome) ?? 0) + 1,
        );
        const effectiveLossDimension: ShadowLossDimension | null =
          lossAttr?.dimension ??
          (grp.submissionCount === 0 && selection.outcome === "COMPETITOR_WON"
            ? "NOT_BUNDLED"
            : null);
        if (effectiveLossDimension) {
          shadowLossDimensionCounts.set(
            effectiveLossDimension,
            (shadowLossDimensionCounts.get(effectiveLossDimension) ?? 0) + 1,
          );
        }
        const compBidWei =
          lossAttr?.compBidWei ??
          (rec
            ? (BigInt(rec.priorityFeeCostWei) + BigInt(rec.coinbaseInternalBribeWei)).toString()
            : null);

        const funnelAttribution =
          rec && coreVerdict
            ? attributeCompetitorRecordFunnel({
                rec,
                coreVerdict,
                replayExecuted: rep !== undefined,
              })
            : null;

        const detail: ShadowCompetitorGapDetail = Object.freeze({
          shadowVictimTxHash: grp.victimTxHash,
          victimTxHash: grp.victimTxHash,
          victimTxIndex: s0.victimTxIndex,
          blockNumber: s0.victimBlockNumber,
          shadowOutcome: selection.outcome,
          shadowOutcomeReason: selection.reason,
          shadowWinnerTxHash: selection.winnerTxHash,
          shadowWinnerTxIndex: selection.winnerTxIndex,
          shadowCompetitorBot: selection.competitorBot,
          shadowCompetitorEoa: selection.competitorEoa,
          shadowCandidateCount: s0.candidates.length,
          shadowCandidateTxHashes: s0.candidates.map((c) => c.txHash),
          shadowSubmissionCount: grp.submissionCount,
          shadowModes: grp.modes,
          shadowWaves: grp.waves,
          shadowMinTargetBlock: grp.minTargetBlock,
          shadowMaxTargetBlock: grp.maxTargetBlock,
          shadowBestBidTargetBlock: grp.bestBidTargetBlock,
          shadowBestBidWei: grp.bestBidWei,
          shadowBestBidGrossWei: grp.bestBidGrossWei,
          shadowBestBidNetWei: grp.bestBidNetWei,
          shadowBestBidGasUsed: grp.bestBidGasUsed,
          shadowBestBidBaseGasCostWei: grp.bestBidBaseGasCostWei,
          shadowBestBidAmountInWeth: grp.bestBidAmountInWeth,
          shadowMaxGrossWei: grp.maxGrossWei,
          shadowFastestEvalMs: grp.fastestEvalMs,
          shadowEdgeIds: grp.edgeIds,
          victimOrigin,
          shadowChannels: grp.channels ?? Object.freeze([]),
          shadowBestBidLoweredMode: grp.bestBidLoweredMode ?? null,
          sandwichFrontrunTxHash: s0.sandwichFrontrunTxHash ?? null,
          sandwichBackrunTxHash: s0.sandwichBackrunTxHash ?? null,
          compBidWei,
          lossDimension: effectiveLossDimension,
          lossAttribution: lossAttr,
          txHash: rec?.txHash ?? null,
          txIndex: rec?.txIndex ?? null,
          txFrom: rec?.txFrom ?? null,
          txTo: rec?.txTo ?? null,
          strategyKind: rec?.strategyKind ?? null,
          backrunSubkind: rec?.backrunSubkind ?? null,
          causalMethod: rec?.causalMethod ?? null,
          prefixMode: rec?.prefixMode ?? null,
          prefixThroughIndex: rec?.prefixThroughIndex ?? null,
          prefixTxIndices: rec?.prefixTxIndices ?? null,
          ethWethGrossWei: rec?.ethWethGrossWei ?? null,
          ...(rec && rec.topEthWethGrossWei !== undefined
            ? { topEthWethGrossWei: rec.topEthWethGrossWei }
            : {}),
          coinbaseInternalBribeWei: rec?.coinbaseInternalBribeWei ?? null,
          priorityFeeCostWei: rec?.priorityFeeCostWei ?? null,
          gasUsed: rec?.gasUsed ?? null,
          profitMode: rec?.profitMode ?? null,
          cycleClosed: rec?.cycleClosed ?? null,
          uncapturedCalls: rec?.uncapturedCalls ?? [],
          legs: rec?.legs ?? [],
          coverage: rec?.coverage ?? null,
          signedOrderLegs: rec?.signedOrderLegs ?? [],
          coreVerdict,
          funnelAttribution,
          liveLaneStatus,
          readyStatus: resolvedReady?.status ?? null,
          readyWindow: resolvedReady?.pkg
            ? { fromBlock: resolvedReady.pkg.fromBlock, toBlock: resolvedReady.pkg.toBlock }
            : null,
          replayRunDir: rep?.replayRunDir ?? null,
          replayOutcome: rep?.outcome ?? null,
          ourBestSimGrossWei: rep ? rep.bestSimGrossWei : null,
          ourBestSubmittedNetEvWei: rep ? rep.bestSubmittedNetEvWei : null,
          ourSimPositiveCount: rep?.simPositiveCount ?? 0,
          replayError: rep?.error ?? null,
          dualColumnVerdict,
          orderflowVisibility,
          actualPrefixReplay: rep ?? null,
          liveObservedReplay,
          stateStreamReplays:
            s0.victimBlockNumber !== null
              ? Object.freeze([...(stateStreamReplaysByBlock.get(s0.victimBlockNumber) ?? [])])
              : Object.freeze([]),
        });
        shadowDetails.push(detail);
        await appendFile(detailsPath, JSON.stringify(detail) + "\n", { mode: 0o600 });
      }

      const topCompetitorBots = [...competitorBotStats.entries()]
        .sort((a, b) =>
          b[1].wins - a[1].wins ||
          (b[1].grossWei > a[1].grossWei ? 1 : b[1].grossWei < a[1].grossWei ? -1 : a[0].localeCompare(b[0])),
        )
        .slice(0, 20)
        .map(([bot, stat]) => ({
          bot,
          wins: stat.wins,
          sampleEoas: [...stat.eoas].slice(0, 5),
          totalGrossWei: stat.grossWei.toString(),
          totalGrossEth: formatEth(stat.grossWei.toString()),
          totalBidWei: stat.bidWei.toString(),
          totalBidEth: formatEth(stat.bidWei.toString()),
        }));

      const { topStaticGaps, topUncapturedNonSwapCalls } = summarizeStaticGapBuckets(winnerVerdictRecords);
      const shadowFunnelStageCounts = new Map<string, number>();
      for (const d of shadowDetails) {
        if (d.funnelAttribution) {
          shadowFunnelStageCounts.set(
            d.funnelAttribution.funnelStage,
            (shadowFunnelStageCounts.get(d.funnelAttribution.funnelStage) ?? 0) + 1,
          );
        }
      }

      const summary = {
        schema: "competitor-gap-summary/v1",
        replayProvenance: batchReplayProvenance,
        effectiveSelectorScope: batchEffectiveSelectorScope,
        recoveryEvents: batchRecoveryEvents,
        outDir,
        shadowLogFile: resolvedShadowPath,
        ...(liveRunLoaded
          ? {
              liveRun: {
                runId: liveRunLoaded.runInfo.runId,
                runDir: liveRunLoaded.runInfo.runDir,
                selector: liveRunLoaded.runInfo.selector,
                permitStatus: liveRunLoaded.runInfo.permitStatus,
                strategy: liveRunLoaded.runInfo.strategy,
                effectiveFromBlock: liveRunLoaded.effectiveFromBlock,
                effectiveToBlock: liveRunLoaded.effectiveToBlock,
                releaseDir: liveRunLoaded.runInfo.releaseDir ?? null,
                liveRunReadyStaged: liveRunStagedReady
                  ? {
                      readyDir: liveRunStagedReady.pkg.readyDir,
                      fromBlock: liveRunStagedReady.pkg.fromBlock,
                      toBlock: liveRunStagedReady.pkg.toBlock,
                      edgeRows: liveRunStagedReady.edgeRows,
                      reusedCache: liveRunStagedReady.reusedCache,
                    }
                  : null,
                shadowFilesRead: liveRunLoaded.stats.shadowFilesRead,
                bundledVictims: liveRunLoaded.stats.bundledVictims,
                seenOnlyVictims: liveRunLoaded.stats.seenOnlyVictims,
                seenStateStreamAddressesInWindow: liveRunLoaded.stats.seenStateStreamAddressesInWindow ?? 0,
                stateStreamShadowClueCount: liveRunStateStreamShadowClues.length,
                stateStreamShadowSummary: summarizeStateStreamShadowClues(liveRunStateStreamShadowClues),
                stateStreamFramesAvailable: Boolean(liveRunStateStreamFrames?.available),
                stateStreamFramesRecordedBundles: liveRunStateStreamFrames?.bundles.length ?? 0,
                stateStreamFramesHasIncompleteData: Boolean(
                  liveRunStateStreamFrames?.hasIncompleteData || liveRunStateStreamFrames?.truncated,
                ),
                stateStreamFramesCompletenessStatus:
                  liveRunStateStreamFrames?.hasIncompleteData || liveRunStateStreamFrames?.truncated
                    ? "incomplete_unknown"
                    : (liveRunStateStreamFrames?.completenessStatus ?? "complete"),
                stateStreamFramesRecordingGapCount: liveRunStateStreamFrames?.recordingGaps?.length ?? 0,
                stateStreamFramesMissingLifecycleCount: liveRunStateStreamFrames?.missingLifecycleKeys?.length ?? 0,
              },
              victimMode: liveRunLoaded.victimMode,
            }
          : {}),
        stateStreamReplaySummary,
        stateStreamReplays: executedStateStreamReplays,
        totalTxs: shadowDetails.length,
        shadowVictimsEvaluated: shadowDetails.length,
        victimOriginCounts: Object.fromEntries([...victimOriginCounts.entries()].sort()),
        shadowOutcomeCounts: Object.fromEntries([...shadowOutcomeCounts.entries()].sort()),
        shadowLossDimensionCounts: Object.fromEntries([...shadowLossDimensionCounts.entries()].sort()),
        topCompetitorBots,
        noReplay,
        triageOnly: noReplay,
        strictCutoff,
        addressMaxBlock: null,
        parquetBounds,
        sharedPoolDir: sharedPool.versionDir,
        plannedWindows,
        readyPool: summarizeReadyPoolEntries(),
        readyStatusCounts: Object.fromEntries([...readyStatusCounts.entries()].sort()),
        verdictCounts: Object.fromEntries([...verdictCounts.entries()].sort()),
        funnelStageCounts: Object.fromEntries([...shadowFunnelStageCounts.entries()].sort()),
        dualColumnVerdictCounts: Object.fromEntries([...dualColumnVerdictCounts.entries()].sort()),
        orderflowVisibilityCounts: Object.fromEntries([...orderflowVisibilityCounts.entries()].sort()),
        liveLaneCounts: Object.fromEntries([...laneCounts.entries()].sort()),
        replayGroupsExecuted: replayResultsByGroup.size,
        topStaticGaps,
        topUncapturedNonSwapCalls,
      };
      await writeFile(join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });

      const report = buildValidatedReplayAnalysisReport({
        summary,
        transactions: shadowDetails.map((d) => ({
          shadowVictimTxHash: d.shadowVictimTxHash,
          victimOrigin: d.victimOrigin,
          shadowChannels: d.shadowChannels,
          shadowBestBidLoweredMode: d.shadowBestBidLoweredMode,
          sandwichFrontrunTxHash: d.sandwichFrontrunTxHash,
          sandwichBackrunTxHash: d.sandwichBackrunTxHash,
          shadowOutcome: d.shadowOutcome,
          shadowOutcomeReason: d.shadowOutcomeReason,
          shadowWinnerTxHash: d.shadowWinnerTxHash,
          shadowWinnerTxIndex: d.shadowWinnerTxIndex,
          shadowCompetitorBot: d.shadowCompetitorBot,
          shadowCompetitorEoa: d.shadowCompetitorEoa,
          lossDimension: d.lossDimension,
          lossAttribution: d.lossAttribution,
          shadowMinTargetBlock: d.shadowMinTargetBlock,
          shadowMaxTargetBlock: d.shadowMaxTargetBlock,
          shadowBestBidEth: formatEth(d.shadowBestBidWei),
          shadowBestBidGrossEth: formatEth(d.shadowBestBidGrossWei),
          shadowBestBidNetEth: formatEth(d.shadowBestBidNetWei),
          shadowBestBidGasUsed: d.shadowBestBidGasUsed,
          shadowMaxGrossEth: formatEth(d.shadowMaxGrossWei),
          shadowFastestEvalMs: d.shadowFastestEvalMs,
          shadowEdgeIds: d.shadowEdgeIds,
          txHash: d.txHash,
          blockNumber: d.blockNumber,
          txIndex: d.txIndex,
          strategyKind: d.strategyKind,
          signedOrderLegs: d.signedOrderLegs ?? [],
          backrunSubkind: d.backrunSubkind,
          victimTxHash: d.victimTxHash,
          victimTxIndex: d.victimTxIndex,
          victimTxTo: d.orderflowVisibility?.victimTxTo ?? null,
          readyStatus: d.readyStatus,
          readyWindow: d.readyWindow,
          coreVerdict: d.coreVerdict,
          liveLaneStatus: d.liveLaneStatus,
          compGrossEth: d.ethWethGrossWei !== null ? formatEth(d.ethWethGrossWei) : null,
          ...(d.topEthWethGrossWei !== undefined
            ? {
                topEthWethGrossWei: d.topEthWethGrossWei,
                compTopGrossEth: d.topEthWethGrossWei !== null ? formatEth(d.topEthWethGrossWei) : null,
                compTopGrossGainPct:
                  d.ethWethGrossWei !== null
                    ? formatTopGrossGainPct(d.ethWethGrossWei, d.topEthWethGrossWei)
                    : null,
              }
            : {}),
          compBidEth: d.compBidWei !== null ? formatEth(d.compBidWei) : null,
          compGasUsed: d.gasUsed,
          ourBestSimGrossEth: d.ourBestSimGrossWei !== null ? formatEth(d.ourBestSimGrossWei) : null,
          ourBestSubmittedNetEvEth:
            d.ourBestSubmittedNetEvWei !== null ? formatEth(d.ourBestSubmittedNetEvWei) : null,
          ourSimPositiveCount: d.ourSimPositiveCount,
          replayOutcome: d.replayOutcome,
          replayRunDir: d.replayRunDir,
          replayError: d.replayError,
          dualColumnVerdict: d.dualColumnVerdict,
          orderflowVisibility: d.orderflowVisibility,
          actualPrefixReplay: d.actualPrefixReplay,
          liveObservedReplay: d.liveObservedReplay,
          stateStreamReplays: d.stateStreamReplays ?? [],
        })),
      });
      await writeFile(join(outDir, "replay-analysis-report.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });

      const mdLines: string[] = [
        `# Victim Competitor Replay Report`,
        "",
        ...(liveRunLoaded
          ? [
              `- **Live Run**: \`${liveRunLoaded.runInfo.runId}\` (\`selector=${liveRunLoaded.runInfo.selector}\`, \`status=${liveRunLoaded.runInfo.permitStatus ?? "-"}\`)`,
              `- **Victim Mode**: \`${liveRunLoaded.victimMode}\` | **Block Window**: \`${liveRunLoaded.effectiveFromBlock ?? "-"}..${liveRunLoaded.effectiveToBlock ?? "-"}\` | **Shadow Files**: \`${liveRunLoaded.stats.shadowFilesRead.join(", ") || "none"}\``,
            ]
          : [`- **Shadow Log**: \`${resolvedShadowPath}\``]),
        `- **Victims Evaluated**: ${shadowDetails.length} | **Outcomes**: \`${JSON.stringify(summary.shadowOutcomeCounts)}\` | **Loss Dimensions**: \`${JSON.stringify(summary.shadowLossDimensionCounts)}\``,
        `- **Core Verdicts**: \`${JSON.stringify(summary.verdictCounts)}\` | **Dual-Column Verdicts**: \`${JSON.stringify(summary.dualColumnVerdictCounts)}\``,
        "",
        "| Block | Victim | Origin / Ch | Outcome | Winner Tx | Our Bid / Gas | Winner Bid / Gross / Gas | Loss Dim | Core Verdict | Replay Sim / Net |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ];
      for (const d of shadowDetails) {
        const vShort = `${d.shadowVictimTxHash.slice(0, 12)}#${d.victimTxIndex ?? "-"}`;
        const wShort = d.shadowWinnerTxHash ? `${d.shadowWinnerTxHash.slice(0, 12)}#${d.shadowWinnerTxIndex ?? "-"}` : "-";
        const originCol = `${d.victimOrigin}${d.shadowChannels.length > 0 ? ` (${d.shadowChannels.join(",")})` : ""}`;
        const outCol = `${d.shadowOutcome}${d.shadowOutcomeReason ? ` (${d.shadowOutcomeReason})` : ""}`;
        const ourCol =
          d.shadowSubmissionCount > 0
            ? `${formatEth(d.shadowBestBidWei)} / ${d.shadowBestBidGasUsed}${d.shadowBestBidLoweredMode ? ` (${d.shadowBestBidLoweredMode})` : ""}`
            : "-";
        const compCol =
          d.compBidWei !== null || d.ethWethGrossWei !== null
            ? `${d.compBidWei !== null ? formatEth(d.compBidWei) : "-"} / ${d.ethWethGrossWei !== null ? formatEth(d.ethWethGrossWei) : "-"} / ${d.gasUsed ?? "-"}`
            : "-";
        const repCol = d.replayOutcome
          ? `${d.replayOutcome} (${d.ourBestSimGrossWei !== null ? formatEth(d.ourBestSimGrossWei) : "-"} / ${d.ourBestSubmittedNetEvWei !== null ? formatEth(d.ourBestSubmittedNetEvWei) : "-"})`
          : "-";
        mdLines.push(
          `| ${d.blockNumber ?? "-"} | \`${vShort}\` | ${originCol} | ${outCol} | \`${wShort}\` | ${ourCol} | ${compCol} | ${d.lossDimension ?? "-"} | ${d.coreVerdict ?? "-"} | ${repCol} |`,
        );
      }
      if (executedStateStreamReplays.length > 0 || stateStreamReplaySummary.framesAvailable) {
        mdLines.push(
          "",
          "## State-Stream Frame Replay (280ms Live-Faithful)",
          "",
          `- **Frames Available**: \`${stateStreamReplaySummary.framesAvailable}\` | **Completeness**: \`${stateStreamReplaySummary.completenessStatus}\` (gaps=${stateStreamReplaySummary.recordingGapCount}, missingLifecycle=${stateStreamReplaySummary.missingLifecycleFrameCount}) | **Bundles**: recorded=${stateStreamReplaySummary.bundlesRecorded}, selected=${stateStreamReplaySummary.bundlesSelected}, executed=${stateStreamReplaySummary.bundlesExecuted}, replayable=${stateStreamReplaySummary.bundlesReplayable}`,
          ...(stateStreamReplaySummary.hasIncompleteData
            ? [
                `- **WARNING (Incomplete Recording)**: Recording integrity gaps or missing lifecycle/segment records were detected (\`completenessStatus=incomplete_unknown\`); affected frames MUST NOT be treated as zero opportunity.`,
              ]
            : []),
          `- **Waves**: dispatched=${stateStreamReplaySummary.totalWavesDispatched} | **Lowered**: ${stateStreamReplaySummary.totalLoweredWaves} (${stateStreamReplaySummary.loweredWaveRate !== null ? `${(stateStreamReplaySummary.loweredWaveRate * 100).toFixed(1)}%` : "-"}) | **Within Budget**: ${stateStreamReplaySummary.totalWithinBudgetWaves} | **Max EvalMs**: ${stateStreamReplaySummary.maxWaveEvalMs}ms`,
          `- **Best Gross / Bid / Net (ETH)**: \`${stateStreamReplaySummary.bestGrossEth}\` / \`${stateStreamReplaySummary.bestBidEth}\` / \`${stateStreamReplaySummary.bestNetEth}\``,
        );
        if (executedStateStreamReplays.length > 0) {
          mdLines.push(
            "",
            "| Block | Stream | Replayable | Frames (Eval/In) | Waves | Lowered (Mode) | Best Gas | Best Gross / Bid / Net (ETH) | Max EvalMs / Budget |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
          );
          for (const ss of executedStateStreamReplays) {
            const loweredCol =
              ss.wavesDispatched > 0
                ? `${ss.loweredWaveCount}/${ss.wavesDispatched}${ss.bestLoweredMode ? ` (${ss.bestLoweredMode})` : ""}`
                : "-";
            mdLines.push(
              `| ${ss.targetBlock} | \`${ss.streamName}\` | ${ss.replayable ? "yes" : `no (${ss.refusalReason ?? ss.error ?? "-"})`} | ${ss.framesEvaluated}/${ss.framesInput} | ${ss.wavesDispatched} | ${loweredCol} | ${ss.bestGasUsed} | ${formatEth(ss.bestGrossWei)} / ${formatEth(ss.bestBidWei)} / ${formatEth(ss.bestNetWei)} | ${ss.maxWaveEvalMs}ms / ${ss.evalTimeoutMs}ms |`,
            );
          }
        }
      }
      await writeFile(join(outDir, "summary.md"), mdLines.join("\n") + "\n", { mode: 0o600 });

      console.log(`[searcher/replay-live] summary=${JSON.stringify(summary)}`);
      for (const ss of executedStateStreamReplays.slice(0, 20)) {
        console.log(
          `  state-stream blk=${ss.targetBlock} stream=${ss.streamName} replayable=${ss.replayable}` +
            `${ss.refusalReason ? `(${ss.refusalReason})` : ""} frames=${ss.framesEvaluated}/${ss.framesInput} ` +
            `waves=${ss.wavesDispatched} lowered=${ss.loweredWaveCount}${ss.bestLoweredMode ? `(${ss.bestLoweredMode})` : ""} ` +
            `gas=${ss.bestGasUsed} gross=${formatEth(ss.bestGrossWei)}ETH bid=${formatEth(ss.bestBidWei)}ETH ` +
            `net=${formatEth(ss.bestNetWei)}ETH maxEval=${ss.maxWaveEvalMs}ms/${ss.evalTimeoutMs}ms`,
        );
      }
      for (const d of shadowDetails.slice(0, 20)) {
        const compGrossLabel = d.ethWethGrossWei !== null ? `${formatEth(d.ethWethGrossWei)}ETH` : "-";
        const compBidLabel = d.compBidWei !== null ? `${formatEth(d.compBidWei)}ETH` : "-";
        console.log(
          `  victim=${d.shadowVictimTxHash.slice(0, 12)} blk=${d.blockNumber ?? "-"}#${d.victimTxIndex ?? "-"} ` +
            `origin=${d.victimOrigin} ` +
            `outcome=${d.shadowOutcome}${d.shadowOutcomeReason ? `(${d.shadowOutcomeReason})` : ""} ` +
            `winner=${d.shadowWinnerTxHash ? `${d.shadowWinnerTxHash.slice(0, 12)}#${d.shadowWinnerTxIndex}` : "-"} ` +
            `loss=${d.lossDimension ?? "-"} ourBid=${formatEth(d.shadowBestBidWei)}ETH compBid=${compBidLabel} ` +
            `compGross=${compGrossLabel} verdict=${d.coreVerdict ?? "-"} replay=${d.replayOutcome ?? "-"}`,
        );
      }
      return;
    }

    const addressMaxBlock =
      competitorAddr === undefined
        ? undefined
        : addressToBlockMode === "latest"
          ? undefined
          : addressToBlockMode === "parquet"
            ? parquetBounds
              ? parquetBounds.toBlock + (strictCutoff ? 2 + readyWindowBlocks : readyWindowBlocks)
              : undefined
            : addressToBlockMode;

    const txEntries: Array<{ readonly txHash: string; readonly blockNumber: number }> = [];
    if (unifiedGapReport !== null) {
      // Consume unified TargetTxSelector + canonical strategy outputs directly into Stage 3 (zero re-selection!).
      const seenHashes = new Set<string>();
      for (const opp of unifiedGapReport.opportunities) {
        if (!opp.txHash) continue;
        if (opp.strategyKind !== "BLOCKSCAN" && opp.strategyKind !== "BACKRUN") continue;
        const h = opp.txHash.toLowerCase();
        if (seenHashes.has(h)) continue;
        seenHashes.add(h);
        txEntries.push({ txHash: h, blockNumber: opp.blockNumber });
      }
      if (limitExplicit && txEntries.length > limit) {
        txEntries.length = limit;
      }
    } else {
      const txHashes = hasExplicitTx
        ? explicitTxHashes.map((h) => {
            assert(/^0x[0-9a-fA-F]{64}$/.test(h), `Invalid --tx hash: ${h}`);
            return h.toLowerCase();
          })
        : txFile
          ? readFileSync(resolve(txFile), "utf8")
              .split(/\r?\n/)
              .map((line) => line.trim().toLowerCase())
              .filter((line) => /^0x[0-9a-f]{64}$/.test(line))
          : await fetchCompetitorTxHashes({
              rpcUrl,
              txHash: singleTx,
              address: competitorAddr,
              limit,
              maxBlock: addressMaxBlock,
              blockCache,
            });

      const resolvedEntries: Array<{ readonly txHash: string; readonly blockNumber: number }> = new Array(
        txHashes.length,
      );
      let blkNext = 0;
      await Promise.all(
        Array.from({ length: Math.min(8, Math.max(1, txHashes.length)) }, async () => {
          while (blkNext < txHashes.length) {
            const i = blkNext++;
            const txHash = txHashes[i]!;
            const blockNumber = await fetchTxBlockNumber(rpcUrl, txHash, blockCache);
            resolvedEntries[i] = { txHash, blockNumber };
          }
        }),
      );
      txEntries.push(...resolvedEntries);
    }
    txEntries.sort((a, b) => b.blockNumber - a.blockNumber);

    const minTxBlock = txEntries.length > 0 ? txEntries[txEntries.length - 1]!.blockNumber : null;
    const maxTxBlock = txEntries.length > 0 ? txEntries[0]!.blockNumber : null;
    if (standaloneOrderflowIndex === null && minTxBlock !== null && maxTxBlock !== null) {
      if (orderflowJournalDir !== undefined) {
        standaloneOrderflowIndex = loadLiveRunOrderflowIndex({
          orderflowJournalDir,
          fromBlock: minTxBlock,
          toBlock: maxTxBlock,
          ...(expectedRunId ? { expectedRunId } : {}),
        });
      } else if (liveRunSpec !== undefined) {
        const runInfoForIndex =
          resolvedLiveRunInfo ?? resolveLiveRunSelection({ spec: liveRunSpec, runsRoot: liveRunsRoot });
        liveRunOrderflowIndex = buildLiveRunOrderflowIndex(runInfoForIndex, minTxBlock, maxTxBlock);
      }
    }
    console.log(
      `[searcher/replay-live] phase=fetched txs=${txEntries.length} txRange=${minTxBlock ?? "-"}..${maxTxBlock ?? "-"} ` +
        `addressMaxBlock=${addressMaxBlock ?? "-"} initialPool=${readyPool.map((p) => `${p.fromBlock}..${p.toBlock}`).join(",") || "none"} ` +
        `parquetBounds=${parquetBounds ? `${parquetBounds.fromBlock}..${parquetBounds.toBlock}` : "unavailable"} ` +
        `mode=${strictCutoff ? "strict-cutoff" : "forward-causal"} noReplay=${noReplay}`,
    );
    const plannedWindows = await ensureReadyPoolWindowsForBlocks(txEntries.map((t) => t.blockNumber));

    const txReadyResolutions: Array<{
      readonly status: TxReadyResolutionStatus;
      readonly pkg: ReadyPoolEntry | null;
    }> = new Array(txEntries.length);
    for (let i = 0; i < txEntries.length; i++) {
      txReadyResolutions[i] = await resolveReadyForTx(txEntries[i]!.blockNumber);
    }
    await ensureReadyEdgesLoadedForPkgs(txReadyResolutions.map((r) => r.pkg));

    // Stage 2: Triage BLOCKSCAN vs BACKRUN vs EXCLUDED & inspect static 7,200 Ready coverage.
    // Note: Do NOT read shared companion live-state/ during Stage 2 so --no-replay stays pure
    // and newly created pools aren't mislabeled UNQUOTED before Stage 3 warms at exact anchorBlock.
    const txCountByBlock = new Map<number, number>();
    for (const entry of txEntries) {
      txCountByBlock.set(entry.blockNumber, (txCountByBlock.get(entry.blockNumber) ?? 0) + 1);
    }
    const triaged: CompetitorTriageRecord[] = new Array(txEntries.length);
    let nextIdx = 0;
    const triageConcurrency = Math.min(4, Math.max(1, txEntries.length));
    await Promise.all(
      Array.from({ length: triageConcurrency }, async () => {
        while (nextIdx < txEntries.length) {
          const i = nextIdx++;
          const resolvedReady = txReadyResolutions[i]!;
          triaged[i] = await triageCompetitorTx({
            rpcUrl,
            txHash: txEntries[i]!.txHash,
            readyInputPath: resolvedReady.pkg?.inputPath,
            continuationDir: resolveContinuationDirForPkg(resolvedReady.pkg),
            blockCache,
            preferBlockTrace: (txCountByBlock.get(txEntries[i]!.blockNumber) ?? 0) >= 2,
            foldingPolicy: sharedFoldingPolicy,
            ...(sharedLiveRunCatalogPoolStatus ? { catalogPoolStatus: sharedLiveRunCatalogPoolStatus } : {}),
          });
        }
      }),
    );

    const txOrderflowVisibilities = triaged.map((rec, i) =>
      evaluateOrderflowVisibility(rec, txReadyResolutions[i]?.pkg),
    );

    const groupsMap = new Map<string, BatchReplayGroup>();
    for (let i = 0; i < triaged.length; i++) {
      const rec = triaged[i]!;
      const resolvedReady = txReadyResolutions[i]!;
      if (rec.strategyKind === "EXCLUDED" || rec.strategyKind === "UNKNOWN") continue;
      if (resolvedReady.status !== "COVERED" && resolvedReady.status !== "STALE_FALLBACK") continue;
      if (!resolvedReady.pkg) continue;
      if (rec.coverage?.routeVerdict !== "ALL_COVERED") continue;
      if (!rec.cycleClosed) continue;
      if (rec.replayTargetBlock === null) continue;
      const baseKey = replayGroupKey(rec);
      const mapKey = `${resolve(resolvedReady.pkg.readyDir)}::${baseKey}`;
      const visForGroup = txOrderflowVisibilities[i] ?? null;
      const inferredSource =
        batchReplayMode === "production" && rec.strategyKind === "BACKRUN" && rec.victimTxHash
          ? resolveUnambiguousOrderflowChannel(visForGroup)
          : null;
      if (!groupsMap.has(mapKey)) {
        groupsMap.set(mapKey, {
          key: mapKey, groupKey: baseKey, readyPkg: resolvedReady.pkg,
          inferredBackrunChannel: inferredSource,
          ...stage3ReplayTarget(rec),
        });
      } else if (rec.strategyKind === "BACKRUN") {
        const existing = groupsMap.get(mapKey)!;
        if (existing.inferredBackrunChannel !== inferredSource) {
          existing.inferredBackrunChannel = null;
        }
      }
      if (rec.strategyKind === "BACKRUN" && rec.victimTxHash) {
        const vis = txOrderflowVisibilities[i] ?? null;
        if (vis?.status === "SEEN_ADMITTED" && vis.source !== "mev-share") {
          const pureGroupKey = `${rec.replayTargetBlock}:backrun-pure:${rec.victimTxHash}`;
          const pureMapKey = `${resolve(resolvedReady.pkg.readyDir)}::${pureGroupKey}`;
          if (!groupsMap.has(pureMapKey)) {
            groupsMap.set(pureMapKey, {
              key: pureMapKey,
              groupKey: pureGroupKey,
              targetBlock: rec.replayTargetBlock,
              prefixThroughIndex: null,
              prefixTxIndices: null,
              backrunVictimTx: rec.victimTxHash,
              ignoreBlockPrefix: true,
              anchorBlock: rec.replayTargetBlock - 1,
              readyPkg: resolvedReady.pkg,
            });
          }
        }
      }
    }

    let txStateStreamFrames: LoadedLiveRunStateStreamFrames | null = null;
    let txStateStreamSelectedCount = 0;
    if (!noReplay && !noStateStreamReplay) {
      const candidateStateStreamBlocks = new Set<number>();
      for (let i = 0; i < triaged.length; i++) {
        const rec = triaged[i]!;
        if (rec.strategyKind === "EXCLUDED" || rec.strategyKind === "UNKNOWN" || rec.replayTargetBlock === null) {
          continue;
        }
        const vis = txOrderflowVisibilities[i];
        const targetBlock = rec.replayTargetBlock ?? rec.blockNumber;
        if (stateStreamFramesFile !== undefined || vis?.status === "SEEN_STATE_STREAM") {
          candidateStateStreamBlocks.add(targetBlock);
        }
      }
      if (candidateStateStreamBlocks.size > 0) {
        txStateStreamFrames =
          stateStreamFramesFile !== undefined
            ? readStateStreamReplayBundlesFromFile(stateStreamFramesFile, {
                targetBlocks: candidateStateStreamBlocks,
              })
            : findRecordedStateStreamBundlesForBlocks({
                targetBlocks: [...candidateStateStreamBlocks],
                expectedRunId,
              });
        if (txStateStreamFrames.available && txStateStreamFrames.bundlesByBlock.size > 0) {
          for (let i = 0; i < triaged.length; i++) {
            const rec = triaged[i]!;
            const resolvedReady = txReadyResolutions[i]!;
            const vis = txOrderflowVisibilities[i];
            if (
              !resolvedReady.pkg ||
              (resolvedReady.status !== "COVERED" && resolvedReady.status !== "STALE_FALLBACK")
            ) {
              continue;
            }
            const targetBlock = rec.replayTargetBlock ?? rec.blockNumber;
            if (!candidateStateStreamBlocks.has(targetBlock)) continue;
            const blockBundles = txStateStreamFrames.bundlesByBlock.get(targetBlock);
            if (!blockBundles || blockBundles.length === 0) continue;
            const matchedStreams =
              stateStreamFramesFile === undefined &&
              Array.isArray(vis?.stateStreamMatchedStreams) &&
              vis.stateStreamMatchedStreams.length > 0
                ? new Set(vis.stateStreamMatchedStreams.map((s) => s.toLowerCase()))
                : null;
            const filteredBundles = matchedStreams
              ? blockBundles.filter((b) => matchedStreams.has(b.streamName.toLowerCase()))
              : blockBundles;
            const bundlesToRun = filteredBundles.length > 0 ? filteredBundles : blockBundles;
            for (const bundle of bundlesToRun) {
              const ssGroupKey = `${targetBlock}:state-stream:${bundle.streamName}`;
              const ssMapKey = `${resolve(resolvedReady.pkg.readyDir)}::${ssGroupKey}`;
              if (groupsMap.has(ssMapKey)) continue;
              const bundleFilePath = await materializeStateStreamBundleFile(bundle);
              groupsMap.set(ssMapKey, {
                key: ssMapKey,
                groupKey: ssGroupKey,
                targetBlock,
                prefixThroughIndex: null,
                prefixTxIndices: null,
                backrunVictimTx: null,
                stateStreamReplayFile: bundleFilePath,
                stateStreamStreamName: bundle.streamName,
                anchorBlock: targetBlock - 1,
                readyPkg: resolvedReady.pkg,
              });
              txStateStreamSelectedCount++;
            }
          }
        }
      }
    }

    const sortedGroups = [...groupsMap.values()].sort(
      (a, b) =>
        a.readyPkg.readyDir.localeCompare(b.readyPkg.readyDir) ||
        a.anchorBlock - b.anchorBlock ||
        a.targetBlock - b.targetBlock ||
        (a.prefixThroughIndex ?? -1) - (b.prefixThroughIndex ?? -1) ||
        a.groupKey.localeCompare(b.groupKey),
    );

    // Stage 3: Execute historical DryRun replays via single-target entrypoint with lazy live-state/.
    const replayResultsByGroup = await executeBatchReplayGroups(sortedGroups);

    const executedTxStateStreamReplays: StateStreamBatchReplaySummary[] = [];
    const txStateStreamReplaysByBlock = new Map<number, StateStreamBatchReplaySummary[]>();
    for (const res of replayResultsByGroup.values()) {
      if (!res.stateStreamReplay) continue;
      executedTxStateStreamReplays.push(res.stateStreamReplay);
    }
    executedTxStateStreamReplays.sort(
      (a, b) => a.targetBlock - b.targetBlock || a.streamName.localeCompare(b.streamName),
    );
    for (const ss of executedTxStateStreamReplays) {
      let list = txStateStreamReplaysByBlock.get(ss.targetBlock);
      if (!list) {
        list = [];
        txStateStreamReplaysByBlock.set(ss.targetBlock, list);
      }
      list.push(ss);
    }
    const txStateStreamReplaySummary = summarizeStateStreamBatchReplays({
      enabled: !noReplay && !noStateStreamReplay,
      loaded: txStateStreamFrames,
      selectedCount: txStateStreamSelectedCount,
      results: executedTxStateStreamReplays,
    });

    const detailsPath = join(outDir, "details.jsonl");
    await writeFile(detailsPath, "", { mode: 0o600 });

    const details: CompetitorGapDetail[] = [];
    const verdictCounts = new Map<string, number>();
    const dualColumnVerdictCounts = new Map<string, number>();
    const orderflowVisibilityCounts = new Map<string, number>();
    const laneCounts = new Map<string, number>();
    const readyStatusCounts = new Map<string, number>();
    const verdictRecords: Array<{ readonly rec: CompetitorTriageRecord; readonly coreVerdict: CompetitorCoreVerdict }> = [];

    for (let i = 0; i < triaged.length; i++) {
      const rec = triaged[i]!;
      const resolvedReady = txReadyResolutions[i]!;
      const baseKey = replayGroupKey(rec);
      const mapKey =
        resolvedReady.pkg && baseKey
          ? `${resolve(resolvedReady.pkg.readyDir)}::${baseKey}`
          : "";
      const staticVerdict = classifyTriageStaticGap(rec, resolvedReady.status);
      const rep =
        staticVerdict === "ALL_COVERED_TRIAGE_ONLY" && mapKey
          ? replayResultsByGroup.get(mapKey)
          : undefined;
      const orderflowVisibility = txOrderflowVisibilities[i] ?? null;
      if (orderflowVisibility) {
        orderflowVisibilityCounts.set(
          orderflowVisibility.status,
          (orderflowVisibilityCounts.get(orderflowVisibility.status) ?? 0) + 1,
        );
      }
      let pureObservedRep: ReplayExecutionSummary | undefined;
      if (
        staticVerdict === "ALL_COVERED_TRIAGE_ONLY" &&
        rec.strategyKind === "BACKRUN" &&
        rec.victimTxHash &&
        rec.replayTargetBlock !== null &&
        resolvedReady.pkg &&
        orderflowVisibility?.status === "SEEN_ADMITTED"
      ) {
        const pureMapKey = `${resolve(resolvedReady.pkg.readyDir)}::${rec.replayTargetBlock}:backrun-pure:${rec.victimTxHash}`;
        pureObservedRep = replayResultsByGroup.get(pureMapKey);
      }
      const coreVerdict = await resolvePostReplayCoreVerdict(rec, resolvedReady, rep);
      const liveObservedReplay = buildObservedReplayColumn({
        strategyKind: rec.strategyKind,
        visibility: orderflowVisibility,
        actualReplay: rep,
        pureObservedReplay: pureObservedRep,
      });
      const dualColumnVerdict = resolveDualColumnOrderflowVerdict({
        strategyKind: rec.strategyKind,
        staticVerdict,
        visibilityStatus: orderflowVisibility?.status ?? null,
        actualReplay: rep,
        observedReplay: liveObservedReplay,
      });
      dualColumnVerdictCounts.set(
        dualColumnVerdict,
        (dualColumnVerdictCounts.get(dualColumnVerdict) ?? 0) + 1,
      );

      const liveLaneStatus = liveLaneForRecord(rec, null);
      const funnelAttribution = attributeCompetitorRecordFunnel({
        rec,
        coreVerdict,
        replayExecuted: rep !== undefined,
      });
      const detail: CompetitorGapDetail = Object.freeze({
        ...rec,
        coreVerdict,
        funnelAttribution,
        dualColumnVerdict,
        orderflowVisibility,
        liveLaneStatus,
        readyStatus: resolvedReady.status,
        readyWindow: resolvedReady.pkg
          ? { fromBlock: resolvedReady.pkg.fromBlock, toBlock: resolvedReady.pkg.toBlock }
          : null,
        replayRunDir: rep?.replayRunDir ?? null,
        replayOutcome: rep?.outcome ?? null,
        ourBestSimGrossWei: rep ? rep.bestSimGrossWei : null,
        ourBestSubmittedNetEvWei: rep ? rep.bestSubmittedNetEvWei : null,
        ourSimPositiveCount: rep?.simPositiveCount ?? 0,
        replayError: rep?.error ?? null,
        actualPrefixReplay: rep ?? null,
        liveObservedReplay,
        stateStreamReplays: Object.freeze([
          ...(txStateStreamReplaysByBlock.get(rec.replayTargetBlock ?? rec.blockNumber) ?? []),
        ]),
      });
      details.push(detail);
      await appendFile(detailsPath, JSON.stringify(detail) + "\n", { mode: 0o600 });

      verdictCounts.set(coreVerdict, (verdictCounts.get(coreVerdict) ?? 0) + 1);
      laneCounts.set(liveLaneStatus, (laneCounts.get(liveLaneStatus) ?? 0) + 1);
      readyStatusCounts.set(resolvedReady.status, (readyStatusCounts.get(resolvedReady.status) ?? 0) + 1);
      verdictRecords.push({ rec, coreVerdict });
    }

    const { topStaticGaps, topUncapturedNonSwapCalls } = summarizeStaticGapBuckets(verdictRecords);
    const txFunnelStageCounts = new Map<string, number>();
    for (const d of details) {
      if (d.funnelAttribution) {
        txFunnelStageCounts.set(
          d.funnelAttribution.funnelStage,
          (txFunnelStageCounts.get(d.funnelAttribution.funnelStage) ?? 0) + 1,
        );
      }
    }

    const summary = {
      schema: "competitor-gap-summary/v1",
      replayProvenance: batchReplayProvenance,
      effectiveSelectorScope: batchEffectiveSelectorScope,
      recoveryEvents: batchRecoveryEvents,
      outDir,
      totalTxs: details.length,
      noReplay,
      triageOnly: noReplay,
      strictCutoff,
      addressMaxBlock: addressMaxBlock ?? null,
      parquetBounds,
      sharedPoolDir: sharedPool.versionDir,
      plannedWindows,
      readyPool: summarizeReadyPoolEntries(),
      readyStatusCounts: Object.fromEntries([...readyStatusCounts.entries()].sort()),
      verdictCounts: Object.fromEntries([...verdictCounts.entries()].sort()),
      funnelStageCounts: Object.fromEntries([...txFunnelStageCounts.entries()].sort()),
      dualColumnVerdictCounts: Object.fromEntries([...dualColumnVerdictCounts.entries()].sort()),
      orderflowVisibilityCounts: Object.fromEntries([...orderflowVisibilityCounts.entries()].sort()),
      liveLaneCounts: Object.fromEntries([...laneCounts.entries()].sort()),
      replayGroupsExecuted: replayResultsByGroup.size,
      stateStreamReplaySummary: txStateStreamReplaySummary,
      stateStreamReplays: executedTxStateStreamReplays,
      topStaticGaps,
      topUncapturedNonSwapCalls,
    };
    const summaryPath = join(outDir, "summary.json");
    await writeFile(summaryPath, JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });

    const report = buildValidatedReplayAnalysisReport({
      summary,
      transactions: details.map((d) => ({
        txHash: d.txHash,
        blockNumber: d.blockNumber,
        txIndex: d.txIndex,
        strategyKind: d.strategyKind,
        signedOrderLegs: d.signedOrderLegs ?? [],
        actualPrefixReplay: d.actualPrefixReplay,
        backrunSubkind: d.backrunSubkind,
        victimTxHash: d.victimTxHash,
        victimTxIndex: d.victimTxIndex,
        victimTxTo: d.victimTxTo,
        prefixMode: d.prefixMode,
        prefixThroughIndex: d.prefixThroughIndex,
        prefixTxIndices: d.prefixTxIndices,
        readyStatus: d.readyStatus,
        readyWindow: d.readyWindow,
        coreVerdict: d.coreVerdict,
        liveLaneStatus: d.liveLaneStatus,
        compGrossEth: formatEth(d.ethWethGrossWei),
        ...(d.topEthWethGrossWei !== undefined
          ? {
              topEthWethGrossWei: d.topEthWethGrossWei,
              compTopGrossEth: d.topEthWethGrossWei !== null ? formatEth(d.topEthWethGrossWei) : null,
              compTopGrossGainPct: formatTopGrossGainPct(d.ethWethGrossWei, d.topEthWethGrossWei),
            }
          : {}),
        ourBestSimGrossEth: d.ourBestSimGrossWei !== null ? formatEth(d.ourBestSimGrossWei) : null,
        ourBestSubmittedNetEvEth:
          d.ourBestSubmittedNetEvWei !== null ? formatEth(d.ourBestSubmittedNetEvWei) : null,
        ourSimPositiveCount: d.ourSimPositiveCount,
        replayOutcome: d.replayOutcome,
        replayRunDir: d.replayRunDir,
        replayError: d.replayError,
        dualColumnVerdict: d.dualColumnVerdict,
        orderflowVisibility: d.orderflowVisibility,
        liveObservedReplay: d.liveObservedReplay,
        stateStreamReplays: d.stateStreamReplays ?? [],
      })),
    });
    const reportPath = join(outDir, "replay-analysis-report.json");
    await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });

    console.log(`[searcher/replay-live] summary=${JSON.stringify(summary)}`);
    for (const ss of executedTxStateStreamReplays.slice(0, 20)) {
      console.log(
        `  state-stream blk=${ss.targetBlock} stream=${ss.streamName} replayable=${ss.replayable}` +
          `${ss.refusalReason ? `(${ss.refusalReason})` : ""} frames=${ss.framesEvaluated}/${ss.framesInput} ` +
          `waves=${ss.wavesDispatched} lowered=${ss.loweredWaveCount}${ss.bestLoweredMode ? `(${ss.bestLoweredMode})` : ""} ` +
          `gas=${ss.bestGasUsed} gross=${formatEth(ss.bestGrossWei)}ETH bid=${formatEth(ss.bestBidWei)}ETH ` +
          `net=${formatEth(ss.bestNetWei)}ETH maxEval=${ss.maxWaveEvalMs}ms/${ss.evalTimeoutMs}ms`,
      );
    }
    for (const d of details.slice(0, 20)) {
      const prefixLabel = d.prefixTxIndices
        ? `[${d.prefixTxIndices.join(",")}](${d.prefixMode})`
        : String(d.prefixThroughIndex ?? "top");
      console.log(
        `  tx=${d.txHash.slice(0, 12)} blk=${d.blockNumber}#${d.txIndex} kind=${d.strategyKind}` +
          `${d.backrunSubkind ? `(${d.backrunSubkind})` : ""} victim=${d.victimTxIndex ?? "-"} prefix=${prefixLabel} ` +
          `comp=${formatEth(d.ethWethGrossWei)}ETH${d.profitMode === "ETH_WETH" ? "" : "+tokens"} ` +
          `ourSim=${d.ourBestSimGrossWei !== null ? formatEth(d.ourBestSimGrossWei) : "-"}ETH ` +
          `ourNet=${d.ourBestSubmittedNetEvWei !== null ? formatEth(d.ourBestSubmittedNetEvWei) : "-"}ETH ` +
          `obsSim=${formatEth(d.liveObservedReplay?.bestSimGrossWei ?? "0")}ETH ` +
          `flow=${d.orderflowVisibility?.status ?? "-"} dual=${d.dualColumnVerdict} ` +
          `verdict=${d.coreVerdict} live=${d.liveLaneStatus}`,
      );
    }
  } catch (err) {
    const safeMsg = redactSecrets(err instanceof Error ? err.stack ?? err.message : String(err), rpcUrl);
    console.error(`[searcher/replay-live] fatal: ${safeMsg}`);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      "target-block": { type: "string" },
      "through-block": { type: "string" },
      "prefix-through-index": { type: "string" },
      "prefix-tx-indices": { type: "string" },
      "backrun-victim-tx": { type: "string" },
      "backrun-channel": { type: "string" },
      "backrun-eval-budget-ms": { type: "string" },
      "backrun-ignore-block-prefix": { type: "boolean" },
      "replay-observed-victims": { type: "boolean" },
      "warm-only": { type: "boolean" },
      "no-shared-live-state": { type: "boolean" },
      "shared-live-state-dir": { type: "string" },
      "run-dir": { type: "string" },
      "ready-dir": { type: "string" },
      "seed-state-dir": { type: "string" },
      "refresh-selectors": { type: "string" },
      "disable-selectors": { type: "string" },
      "max-hops": { type: "string" },
      "window-file": { type: "string" },
      "from-block": { type: "string" },
      "to-block": { type: "string" },
      "strict-cutoff": { type: "boolean" },
      "rpc-file": { type: "string" },
      "botvm-address": { type: "string" },
      "botvm-owner": { type: "string" },
      "botvm-code-override": { type: "string" },
      "profit-mode": { type: "string" },
      "weth-input": { type: "string" },
      "replay-mode": { type: "string" },
      "runtime-source": { type: "string" },
      "release-dir": { type: "string" },
      "state-stream-replay-file": { type: "string" },
      "state-stream-frames-file": { type: "string" },
      "state-stream-timing": { type: "string" },
      "mev-share-frames-file": { type: "string" },
      "no-state-stream-replay": { type: "boolean" },
      tx: { type: "string", multiple: true },
      "tx-file": { type: "string" },
      address: { type: "string" },
      "shadow-log": { type: "string" },
      "live-run": { type: "string" },
      "victim-mode": { type: "string" },
      "live-runs-root": { type: "string" },
      "orderflow-journal-dir": { type: "string" },
      "orderflow-window": { type: "string" },
      "expected-run-id": { type: "string" },
      "include-filtered-drops": { type: "boolean" },
      limit: { type: "string" },
      "address-to-block": { type: "string" },
      "no-replay": { type: "boolean" },
      "analyze-only": { type: "boolean" },
      "triage-only": { type: "boolean" },
      "gap-report": { type: "boolean" },
      "strategy-kind": { type: "string" },
      "backrun-source": { type: "string" },
      "compare-run": { type: "string" },
      "export-regression-fixture": { type: "string" },
      "max-blocks": { type: "string" },
      "rpc-url": { type: "string" },
      json: { type: "boolean" },
      "ready-pool-dir": { type: "string" },
      "ready-window-blocks": { type: "string" },
      "no-auto-build-ready": { type: "boolean" },
      "allow-stale-ready": { type: "boolean" },
      "max-replays": { type: "string" },
      "out-dir": { type: "string" },
    },
  });

  if (values.help) {
    console.log(HELP_TEXT);
    return;
  }

  // Strictly validate --state-stream-timing up front before release delegation or batch dispatch.
  if (values["state-stream-timing"] !== undefined) {
    parseStateStreamTimingFlag(values["state-stream-timing"]);
  }

  const replayMode: ReplayExecutionMode = parseReplayExecutionMode(values["replay-mode"], "diagnostic");
  const liveRunLock =
    typeof values["live-run"] === "string" &&
    process.env.SEARCHER_RELEASE_RUNTIME_DELEGATED !== "1"
      ? resolveLiveRunReleaseLock({
          liveRunSpec: values["live-run"],
          liveRunsRoot: typeof values["live-runs-root"] === "string" ? values["live-runs-root"] : undefined,
          explicitRuntimeSource:
            typeof values["runtime-source"] === "string" ? values["runtime-source"] : undefined,
          explicitReleaseDir:
            typeof values["release-dir"] === "string" ? values["release-dir"] : undefined,
          replayMode,
        })
      : undefined;
  const effectiveReleaseDir =
    values["release-dir"] ??
    liveRunLock?.releaseDir ??
    (process.env.SEARCHER_RELEASE_RUNTIME_DELEGATED === "1"
      ? process.env.SEARCHER_DELEGATED_RELEASE_DIR
      : undefined);
  const runtimeSourceMode: RuntimeCodeSourceMode = parseRuntimeCodeSourceMode(
    values["runtime-source"],
    liveRunLock ? liveRunLock.runtimeSourceMode : effectiveReleaseDir ? "release" : "workspace",
  );
  const resolvedCodeRoot = resolveRuntimeCodeRoot({
    mode: runtimeSourceMode,
    workspaceListenerRoot: listenerRoot,
    releaseDir: effectiveReleaseDir,
  });
  // When --runtime-source=release targets a sealed release outside the currently running
  // listener tree, hand off execution to the sealed release's own CLI so release replay
  // genuinely runs the release's code, native binary, and family specs.
  if (
    runtimeSourceMode === "release" &&
    resolve(resolvedCodeRoot.listenerRoot) !== resolve(listenerRoot) &&
    process.env.SEARCHER_RELEASE_RUNTIME_DELEGATED !== "1"
  ) {
    const rawDelegatedArgs =
      liveRunLock?.resolvedRunDir !== undefined
        ? rewriteDelegatedLiveRunArgs(process.argv.slice(2), liveRunLock.resolvedRunDir, {
            releaseDir: resolvedCodeRoot.releaseDir,
            runtimeSource: "release",
          })
        : process.argv.slice(2);
    const negotiated = negotiateReleaseCliArgs(resolvedCodeRoot.replayCliPath, rawDelegatedArgs, {
      failClosedOnUnprovenProduction: replayMode === "production",
    });
    const child = spawn(
      process.execPath,
      ["--import", "tsx", resolvedCodeRoot.replayCliPath, ...negotiated.args],
      {
        cwd: resolvedCodeRoot.listenerRoot,
        stdio: "inherit",
        env: {
          ...process.env,
          ...negotiated.delegatedEnv,
          ...(liveRunLock?.resolvedRunDir
            ? { SEARCHER_LOCKED_LIVE_RUN_DIR: liveRunLock.resolvedRunDir }
            : {}),
          SEARCHER_RELEASE_RUNTIME_DELEGATED: "1",
        },
      },
    );
    const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
      child.once("error", rejectExit);
      child.once("exit", (code, sig) => resolveExit(code ?? (sig ? 1 : 0)));
    });
    process.exitCode = exitCode;
    return;
  }

  if (
    (Array.isArray(values.tx) && values.tx.length > 0) ||
    values["tx-file"] !== undefined ||
    values.address !== undefined ||
    values["shadow-log"] !== undefined ||
    values["live-run"] !== undefined
  ) {
    const lockedValues =
      liveRunLock?.resolvedRunDir !== undefined
        ? { ...values, "live-run": liveRunLock.resolvedRunDir }
        : values;
    await runBatchTxReplayMode(lockedValues, effectiveReleaseDir, liveRunLock);
    return;
  }

  const warmOnly = values["warm-only"] === true;
  const targetBlock = parseSafeBlock(values["target-block"], "--target-block", 3);
  const prefixThroughIndex =
    values["prefix-through-index"] === undefined
      ? undefined
      : parseSafeBlock(values["prefix-through-index"], "--prefix-through-index", 0);
  const prefixTxIndices = parsePrefixTxIndices(values["prefix-tx-indices"]);
  const isPrefixReplay = prefixThroughIndex !== undefined || prefixTxIndices !== undefined;
  const backrunVictimTx = values["backrun-victim-tx"];
  const backrunIgnoreBlockPrefix = values["backrun-ignore-block-prefix"] === true;
  const replayObservedVictims = values["replay-observed-victims"] === true;
  const stateStreamReplayFile = values["state-stream-replay-file"]
    ? resolve(values["state-stream-replay-file"])
    : undefined;
  const stateStreamTimingMode = parseStateStreamTimingFlag(values["state-stream-timing"], {
    defaultMode: "event-overlap",
  });
  const mevShareFramesFile =
    typeof values["mev-share-frames-file"] === "string" && values["mev-share-frames-file"].trim().length > 0
      ? resolve(values["mev-share-frames-file"])
      : undefined;
  const backrunChannelRaw = values["backrun-channel"];
  if (stateStreamReplayFile !== undefined) {
    assert(
      backrunVictimTx === undefined && !isPrefixReplay && !warmOnly && !replayObservedVictims && values["through-block"] === undefined,
      "--state-stream-replay-file requires single-block --target-block without prefix, --backrun-victim-tx, --replay-observed-victims, or --warm-only",
    );
  }
  if (backrunIgnoreBlockPrefix) {
    assert(backrunVictimTx !== undefined, "--backrun-ignore-block-prefix requires --backrun-victim-tx");
  }
  if (replayObservedVictims) {
    assert(
      backrunVictimTx === undefined && !isPrefixReplay && !warmOnly && values["through-block"] === undefined,
      "--replay-observed-victims requires single-block --target-block without prefix, --backrun-victim-tx, or --warm-only",
    );
  }
  if (backrunVictimTx !== undefined) {
    assert(/^0x[0-9a-fA-F]{64}$/.test(backrunVictimTx), `Invalid --backrun-victim-tx: ${backrunVictimTx}`);
    assert(!isPrefixReplay && !warmOnly, "--backrun-victim-tx cannot be combined with prefix replay or --warm-only");
    assert(values["through-block"] === undefined, "--backrun-victim-tx is a single-block replay");
  }
  if (backrunChannelRaw !== undefined) {
    assert(backrunVictimTx !== undefined, "--backrun-channel requires --backrun-victim-tx");
    assert(
      backrunChannelRaw === "mev-blocker" ||
        backrunChannelRaw === "builder" ||
        backrunChannelRaw === "servo" ||
        backrunChannelRaw === "public-mempool" ||
        backrunChannelRaw === "mev-share",
      `Invalid --backrun-channel: ${backrunChannelRaw} (expected mev-blocker, builder, servo, public-mempool, or mev-share)`,
    );
  }
  const explicitBackrunChannel: ReplayDryRunBackrunChannelKind | undefined =
    backrunChannelRaw !== undefined ? (backrunChannelRaw as ReplayDryRunBackrunChannelKind) : undefined;
  const backrunChannel: ReplayDryRunBackrunChannelKind = explicitBackrunChannel ?? "mev-blocker";
  if (warmOnly) {
    assert(!isPrefixReplay, "--warm-only cannot be combined with prefix replay flags");
  }
  const throughBlock =
    values["through-block"] === undefined
      ? targetBlock
      : parseSafeBlock(values["through-block"], "--through-block", targetBlock);
  if (isPrefixReplay) {
    assert(
      throughBlock === targetBlock,
      "--prefix-through-index / --prefix-tx-indices require single-block replay (--through-block == --target-block)",
    );
  }
  if (prefixThroughIndex !== undefined && prefixTxIndices !== undefined) {
    assert(
      prefixTxIndices[prefixTxIndices.length - 1]! <= prefixThroughIndex,
      `--prefix-tx-indices max index ${prefixTxIndices[prefixTxIndices.length - 1]} exceeds --prefix-through-index ${prefixThroughIndex}`,
    );
  }
  const anchorBlock =
    isPrefixReplay || backrunVictimTx !== undefined || replayObservedVictims || stateStreamReplayFile !== undefined
      ? targetBlock - 1
      : targetBlock - 2;
  const strictCutoff = values["strict-cutoff"] === true;

  const readySourceModes = [
    values["ready-dir"] !== undefined,
    values["window-file"] !== undefined,
    values["from-block"] !== undefined || values["to-block"] !== undefined,
  ].filter(Boolean).length;
  assert(
    readySourceModes <= 1,
    "Choose at most one Ready source: --ready-dir, --window-file, or --from-block/--to-block",
  );
  if (values["from-block"] !== undefined || values["to-block"] !== undefined) {
    assert(
      values["from-block"] !== undefined && values["to-block"] !== undefined,
      "Supply both --from-block and --to-block together",
    );
  }

  const botvmAddress = values["botvm-address"] ?? process.env.BOTVM_ADDRESS ?? DEFAULT_BOTVM_ADDRESS;
  const botvmOwner = values["botvm-owner"] ?? process.env.BOTVM_OWNER ?? DEFAULT_BOTVM_OWNER;
  assert(ADDR_RE.test(botvmAddress), `Invalid --botvm-address: ${botvmAddress}`);
  assert(ADDR_RE.test(botvmOwner), `Invalid --botvm-owner: ${botvmOwner}`);

  console.log(`[searcher/replay-live] heapLimitBytes=${getHeapStatistics().heap_size_limit}`);
  const singleCodeOverrideExplicit = values["botvm-code-override"] !== undefined;
  let codeOverride: "0" | "1" =
    (values["botvm-code-override"] as "0" | "1" | undefined) ??
    (replayMode === "production" ? "0" : "1");
  assert(
    codeOverride === "0" || codeOverride === "1",
    "--botvm-code-override must be 0 or 1",
  );
  const profitMode = values["profit-mode"] ?? process.env.SEARCHER_BLOCKSCAN_PROFIT_MODE ?? "positive-ev";
  assert(
    profitMode === "positive-ev" || profitMode === "positive-gross-profit",
    "--profit-mode must be positive-ev or positive-gross-profit",
  );
  const wethInput = values["weth-input"] ?? process.env.SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT ?? "0.02";
  assert(/^\d+(?:\.\d{1,18})?$/.test(wethInput), `Invalid --weth-input: ${wethInput}`);

  const upstreamRpcUrl =
    process.env.SEARCHER_LIVE_RPC_URL ??
    process.env.MAINNET_RPC_URL ??
    readRpcUrlFromFile(values["rpc-file"] ?? DEFAULT_RPC_FILE);
  let rpcUrl = upstreamRpcUrl;

  const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const runDir = values["run-dir"]
    ? resolve(values["run-dir"])
    : join(repoRoot, "replay", "runs", `${targetBlock}-${runId}`);
  assert(!existsSync(runDir), `Refusing existing replay run directory: ${runDir}`);

  // Strictly isolate mutable data into 3 directories under runDir BEFORE importing searcher modules.
  const readyDir = join(runDir, "ready");
  const logsDir = join(runDir, "logs");
  const stateDir = join(runDir, "state");
  const staticBindingsDir = join(stateDir, "static-program-bindings");
  const continuationDir = join(stateDir, "continuation");
  const startupCacheDir = join(stateDir, "startup-cache");
  const programBindingsCacheFile = join(stateDir, "program-bindings.json");

  await mkdir(readyDir, { recursive: true, mode: 0o700 });
  await mkdir(logsDir, { recursive: true, mode: 0o700 });
  await mkdir(staticBindingsDir, { recursive: true, mode: 0o700 });
  await mkdir(continuationDir, { recursive: true, mode: 0o700 });
  await mkdir(startupCacheDir, { recursive: true, mode: 0o700 });

  // Import ONLY startup package config & protocol switches; NEVER read or copy Live/DryRun/Acceptance runtime data.
  const acceptanceRoot =
    process.env.SEARCHER_PROTOCOL_ACCEPTANCE_ROOT ?? DEFAULT_PROTOCOL_ACCEPTANCE_ROOT;
  const venuesRoot = join(listenerRoot, "src/searcher/venues/selector-native");
  const disabledSelectors = parseDisabledSelectors(values["disable-selectors"]);

  const refreshSelectors = parseSelectorCsv(values["refresh-selectors"]);
  const seedStateDir = values["seed-state-dir"] ? resolve(values["seed-state-dir"]) : undefined;
  let seededStateInfo: {
    readonly seededContinuation: boolean;
    readonly effectiveBlock?: number;
    readonly rewoundToBlock?: number;
  } = {
    seededContinuation: false,
  };
  const maxHopsOverride =
    values["max-hops"] !== undefined ? parseSafeBlock(values["max-hops"], "--max-hops", 2) : undefined;
  const explicitBackrunEvalBudgetMs =
    values["backrun-eval-budget-ms"] !== undefined
      ? parseSafeBlock(values["backrun-eval-budget-ms"], "--backrun-eval-budget-ms", 1)
      : undefined;
  const diagnosticOverrides = collectAndValidateReplayOverrides({
    replayMode,
    profitMode,
    explicitBackrunEvalBudgetMs,
    backrunIgnoreBlockPrefix,
    maxHopsOverride,
    disabledSelectors,
    refreshSelectors,
    codeOverrideExplicit: singleCodeOverrideExplicit,
    codeOverride,
  });
  const replayProvenance = Object.freeze({
    replayMode,
    sourceMode: resolvedCodeRoot.sourceMode,
    codeRoot: resolvedCodeRoot.codeRoot,
    ...(resolvedCodeRoot.releaseDir ? { releaseDir: resolvedCodeRoot.releaseDir } : {}),
    ...(resolvedCodeRoot.releaseCommit ? { releaseCommit: resolvedCodeRoot.releaseCommit } : {}),
    diagnosticOverrides,
  });

  // Prevent .env loading and strip all signing keys and production mutable paths.
  isolateReplayProcessEnv();

  process.env.SEARCHER_LIVE_RPC_URL = rpcUrl;
  process.env.MAINNET_RPC_URL = rpcUrl;

  // Import canonical startup package settings & policy family activation (+ thin CLI/replay overrides).
  const singleExactReproduction =
    replayMode === "production" && Boolean(resolvedCodeRoot.releaseDir);
  const {
    effectiveSelectorScope: singleEffectiveSelectorScope,
  } = resolveReplaySelectorActivationAndScope({
    env: process.env,
    botvmAddress,
    botvmOwner,
    codeOverride,
    profitMode,
    wethInput,
    isPrefixReplay,
    maxHops: maxHopsOverride,
    venuesRoot,
    acceptanceRoot,
    releaseDir: resolvedCodeRoot.releaseDir,
    exactReproduction: singleExactReproduction,
    disabledSelectors,
  });

  let runtimeCommit = process.env.SEARCHER_RUNTIME_COMMIT ?? "";
  if (!/^[0-9a-f]{40}$/i.test(runtimeCommit)) {
    try {
      runtimeCommit = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
    } catch {
      runtimeCommit = "0".repeat(40);
    }
  }
  process.env.SEARCHER_RUNTIME_COMMIT = runtimeCommit;

  // Point every mutable file/cache strictly inside <runDir>/{ready,logs,state}.
  process.env.SEARCHER_PROGRAM_BINDINGS_STATIC_DIR = staticBindingsDir;
  process.env.SEARCHER_PROGRAM_BINDINGS_CACHE_FILE = programBindingsCacheFile;
  process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = join(stateDir, "sql-topology-cache.json");
  process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR = continuationDir;
  process.env.SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR = startupCacheDir;
  process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH = join(stateDir, "credit-live-disabled.marker");
  process.env.SEARCHER_EVENTS_PATH = join(logsDir, "events.jsonl");
  process.env.SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH = join(logsDir, "routes.jsonl");
  process.env.SEARCHER_BLOCKSCAN_SOLVER_INPUTS_PATH = join(logsDir, "solver-inputs.jsonl");
  process.env.SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH = join(logsDir, "sim-reverts.jsonl");
  process.env.SEARCHER_LIVE_FIXTURE_DIR = join(logsDir, "live-fixtures");

  // Dynamic imports AFTER process.env isolation is sealed.
  const [
    { ethers },
    { recordAlchemyJsonRpcPayload },
    { supportsBotVmNativeCoinbaseSweep },
    { loadBotVmRuntimeCode },
    { PRODUCTION_FAMILY_ACTIVATIONS },
    { assertFamilyActivationEnvironment },
    { liveExecutionSigner },
    { createBundleRouter, DryRunBundleRouter },
    { SubmissionCoordinator },
    { createProfitTokenValuation },
    { TemplatePlanner },
    { initEvents },
    { isRpcQuotaExhaustedError, isRpcThrottleError },
    { SelectorProgramBindingStore, withProgramBindingStore },
    {
      buildSqlReadyPackage,
      DEFAULT_SHARED_READY_7200_ROOT,
      ensureSharedReady7200Window,
      getPrimaryParquetStoreBounds,
      importReadyPackageToIsolatedDir,
      isReadyUsableForTx,
      loadSharedReady7200Pool,
      selectReadyFromPool,
      SHARED_READY_WINDOW_BLOCKS,
    },
    {
      createProductionRuntime,
    },
    {
      assertIsolatedRuntimeDirs,
      computeLiveEngineIdentity,
      resolveBlockScanAtomicPolicy,
      serializeBigIntJson,
    },
    {
      applyLiveSnapshotAcceptanceEnv,
      exportAndUnpackLiveSnapshot,
      probeLiveSnapshotEpochs,
      resolveUnpackedSnapshotAcceptanceEnv,
      selectBestLiveEpoch,
      selectBestLiveReadyEpoch,
    },
    {
      loadLiveRunOrderflowIndex,
    },
    {
      evaluateReplayOrderflowEvidence,
      loadReadyTouchBindingsWithContract,
    },
  ] = await Promise.all([
    import("ethers"),
    import("../shared/state/alchemy-rpc-meter.js"),
    import("../shared/coinbase-bribe.js"),
    import("../shared/executor/botvm-executor.js"),
    import("./venues/production-family-composition.js"),
    import("./venues/production-families/activation.js"),
    import("./live-signer.js"),
    import("./execution/bundle-router.js"),
    import("./execution/submission-coordinator.js"),
    import("./profit-token-valuation.js"),
    import("./planner/planner.js"),
    import("./events.js"),
    import("./rpc-throttle-guard.js"),
    import("./venues/selector-program-bindings.js"),
    import("./runtime/sql-ready-builder.js"),
    import("./production-runtime.js"),
    import("./runtime/live-blockscan-runtime.js"),
    import("./runtime/live-snapshot-client.js"),
    import("./live-run-victim-selector.js"),
    import("./orderflow/orderflow-evidence.js"),
  ]);

  assertFamilyActivationEnvironment(PRODUCTION_FAMILY_ACTIVATIONS, process.env);
  const dirs = assertIsolatedRuntimeDirs({ readyDir, logsDir, stateDir });
  process.env.SEARCHER_READY_ROOT = dirs.readyDir;
  const strictMaxToBlock = strictCutoff ? anchorBlock : undefined;

  let anvilState: { stop(): void } | undefined;
  let prefixMuxServer: HttpServer | undefined;
  let revealPrefixBlock: (() => void) | undefined;
  let prefixBlockHash: string | undefined;
  let usedSparsePrefixIndices: readonly number[] | null = prefixTxIndices ?? null;

  const serializeRpcTx = async (txObj: any, expectedHash: string): Promise<string> => {
    try {
      const txType = txObj?.type != null ? Number(BigInt(txObj.type)) : undefined;
      if (txObj && txType !== 3 && txType !== 4 && txObj.r && txObj.s) {
        const rebuilt = ethers.Transaction.from({
          type: txType,
          chainId: txObj.chainId != null ? BigInt(txObj.chainId) : 1n,
          nonce: Number(BigInt(txObj.nonce ?? 0)),
          gasLimit: txObj.gas != null ? BigInt(txObj.gas) : 0n,
          gasPrice: txObj.gasPrice != null ? BigInt(txObj.gasPrice) : undefined,
          maxFeePerGas: txObj.maxFeePerGas != null ? BigInt(txObj.maxFeePerGas) : undefined,
          maxPriorityFeePerGas: txObj.maxPriorityFeePerGas != null ? BigInt(txObj.maxPriorityFeePerGas) : undefined,
          to: txObj.to ?? null,
          value: txObj.value != null ? BigInt(txObj.value) : 0n,
          data: txObj.input ?? txObj.data ?? "0x",
          accessList: txObj.accessList ?? undefined,
          signature: {
            r: txObj.r,
            s: txObj.s,
            ...(txObj.yParity != null
              ? { yParity: Number(BigInt(txObj.yParity)) as 0 | 1 }
              : txObj.v != null
                ? { v: Number(BigInt(txObj.v)) }
                : {}),
          },
        });
        if (rebuilt.hash?.toLowerCase() === expectedHash.toLowerCase()) {
          return rebuilt.serialized;
        }
      }
    } catch {
      // Fall back to archive eth_getRawTransactionByHash below.
    }
    const rawResp = await postJsonRpc(upstreamRpcUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getRawTransactionByHash",
      params: [expectedHash],
    });
    assert(
      typeof rawResp?.result === "string" && rawResp.result.startsWith("0x"),
      `Failed to resolve raw tx bytes for ${expectedHash}`,
    );
    return rawResp.result;
  };

  if (isPrefixReplay) {
    const prefixBlock = targetBlock;
    const prefixBlockTag = `0x${prefixBlock.toString(16)}`;
    const [blockResp, receiptsResp] = await Promise.all([
      postJsonRpc(upstreamRpcUrl, {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getBlockByNumber",
        params: [prefixBlockTag, true],
      }),
      postJsonRpc(upstreamRpcUrl, {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getBlockReceipts",
        params: [prefixBlockTag],
      }),
    ]);
    const blockTxs = blockResp?.result?.transactions;
    const receiptList = receiptsResp?.result;
    const maxNeededIdx = prefixTxIndices
      ? Math.max(prefixThroughIndex ?? -1, prefixTxIndices[prefixTxIndices.length - 1]!)
      : prefixThroughIndex!;
    assert(
      Array.isArray(blockTxs) &&
        Array.isArray(receiptList) &&
        maxNeededIdx < receiptList.length &&
        maxNeededIdx < blockTxs.length,
      `Block ${prefixBlock} does not contain tx index ${maxNeededIdx}`,
    );

    const anvilPort = await allocateFreeLocalPort();
    const muxPort = await allocateFreeLocalPort();
    const anvilRpcUrl = `http://127.0.0.1:${anvilPort}`;
    const { AnvilStateBackend } = await import("../shared/state/state-backend.js");
    const backend = new AnvilStateBackend(upstreamRpcUrl, anvilRpcUrl, anvilPort);
    anvilState = backend;
    try {
      let queued: string[] = [];
      let prefixModeUsed: "sparse" | "full" | "full-fallback" = prefixTxIndices ? "sparse" : "full";
      if (prefixTxIndices !== undefined) {
        try {
          const sparseTransactions: Array<{ rawTx: string; expectedHash: string }> = [];
          const expectedSparseStatuses: number[] = [];
          for (const idx of prefixTxIndices) {
            const txObj = blockTxs[idx];
            const expectedHash = String(txObj?.hash ?? "").toLowerCase();
            assert(/^0x[0-9a-f]{64}$/.test(expectedHash), `Missing tx hash at ${prefixBlock}#${idx}`);
            const rawTx = await serializeRpcTx(txObj, expectedHash);
            sparseTransactions.push({ rawTx, expectedHash });
            expectedSparseStatuses.push(Number(BigInt(receiptList[idx]?.status ?? "0x0")));
          }
          queued = await backend.queueHistoricalRawTransactions(prefixBlock, sparseTransactions, blockResp?.result);
          await backend.mineQueuedHistoricalBlock(
            queued,
            `sparse-prefix-${prefixBlock}-${prefixTxIndices.join("_")}`,
            expectedSparseStatuses,
          );
        } catch (sparseErr) {
          if (prefixThroughIndex === undefined) {
            throw sparseErr;
          }
          console.warn(
            `[searcher/replay-live] sparse prefix failed (${redactSecrets(sparseErr instanceof Error ? sparseErr.message : String(sparseErr), upstreamRpcUrl)}); falling back to full 0..${prefixThroughIndex}`,
          );
          const expectedStatusByHash = new Map<string, number>(
            receiptList
              .slice(0, prefixThroughIndex + 1)
              .map((r: any) => [String(r?.transactionHash ?? "").toLowerCase(), Number(BigInt(r?.status ?? "0x0"))]),
          );
          queued = await backend.queueHistoricalBlockPrefix(prefixBlock, prefixThroughIndex, undefined, blockResp?.result);
          await backend.mineQueuedHistoricalBlock(
            queued,
            `prefix-${prefixBlock}-${prefixThroughIndex}`,
            expectedStatusByHash,
          );
          prefixModeUsed = "full-fallback";
          usedSparsePrefixIndices = null;
        }
      } else {
        const expectedStatusByHash = new Map<string, number>(
          receiptList
            .slice(0, prefixThroughIndex! + 1)
            .map((r: any) => [String(r?.transactionHash ?? "").toLowerCase(), Number(BigInt(r?.status ?? "0x0"))]),
        );
        queued = await backend.queueHistoricalBlockPrefix(prefixBlock, prefixThroughIndex!, undefined, blockResp?.result);
        await backend.mineQueuedHistoricalBlock(
          queued,
          `prefix-${prefixBlock}-${prefixThroughIndex}`,
          expectedStatusByHash,
        );
      }

      const minedHeader = await backend.provider.send("eth_getBlockByNumber", [
        prefixBlockTag,
        false,
      ]);
      assert(typeof minedHeader?.hash === "string", `Mined prefix block ${prefixBlock} missing hash`);
      prefixBlockHash = minedHeader.hash.toLowerCase();
      const mux = await startPrefixRpcMux({
        port: muxPort,
        upstreamRpcUrl,
        anvilRpcUrl,
        prefixBlock,
        prefixBlockHash,
        prefixTxHashes: new Set(queued.map((h) => h.toLowerCase())),
      });
      prefixMuxServer = mux.server;
      revealPrefixBlock = mux.revealPrefixBlock;
      // The local prefix mux forwards pre-prefix `warm()` calls straight to upstreamRpcUrl.
      // Explicitly enable Multicall3 so PinnedRethQuoteBackend does not treat 127.0.0.1 mux as local Reth.
      if (!isLoopbackRpcUrl(upstreamRpcUrl)) {
        process.env.SEARCHER_PINNED_QUOTE_MULTICALL3 ??= "1";
        process.env.SEARCHER_PINNED_QUOTE_MULTICALL3_CHUNK_SIZE ??= "200";
      }
      rpcUrl = `http://127.0.0.1:${muxPort}`;
      process.env.SEARCHER_LIVE_RPC_URL = rpcUrl;
      process.env.MAINNET_RPC_URL = rpcUrl;
      console.log(
        `[searcher/replay-live] ${JSON.stringify({
          phase: "prefix-materialized",
          prefixBlock,
          prefixMode: prefixModeUsed,
          prefixThroughIndex: prefixThroughIndex ?? null,
          prefixTxIndices: usedSparsePrefixIndices,
          materializedTxCount: queued.length,
          prefixBlockHash,
          anchorBlock,
        })}`,
      );
    } catch (err) {
      prefixMuxServer?.close();
      prefixMuxServer?.closeAllConnections?.();
      anvilState.stop();
      throw new Error(redactSecrets(err instanceof Error ? err.stack ?? err.message : String(err), upstreamRpcUrl));
    }
  }

  try {
    const readyPoolDir =
      values["ready-pool-dir"] !== undefined
        ? resolve(values["ready-pool-dir"])
        : process.env.MEV_SHARED_READY_7200_DIR
          ? resolve(process.env.MEV_SHARED_READY_7200_DIR)
          : DEFAULT_SHARED_READY_7200_ROOT;
    process.env.SEARCHER_NODE_FUNDING_CACHE_PATH ??= join(readyPoolDir, "node-funding-cache.json");
    const readyWindowBlocks =
      values["ready-window-blocks"] !== undefined
        ? parseSafeBlock(values["ready-window-blocks"], "--ready-window-blocks", 100)
        : SHARED_READY_WINDOW_BLOCKS;
    let sharedReadySourceDir: string | undefined;
    let liveReadySourceDir: string | undefined;
    let liveSeedStateDir: string | undefined;

    const isExactSinglePinned =
      replayMode === "production" ||
      Boolean(values["ready-dir"]) ||
      seedStateDir !== undefined ||
      Boolean(values["window-file"]);

    const canAutoProbeLiveSnapshot =
      !warmOnly &&
      values["no-shared-live-state"] !== true &&
      seedStateDir === undefined &&
      values["shared-live-state-dir"] === undefined &&
      values["window-file"] === undefined &&
      values["from-block"] === undefined &&
      values["to-block"] === undefined;

    let autoMatchedLiveEpoch:
      | {
          readonly pointerFile: string;
          readonly baselineBlock: number;
          readonly epochOverride: "0" | "1";
          readonly reuseContinuationState: boolean;
        }
      | null = null;

    if (canAutoProbeLiveSnapshot) {
      const liveProbe = await probeLiveSnapshotEpochs();
      if (liveProbe.available && liveProbe.epochs.length > 0) {
        const epochOverride = singleCodeOverrideExplicit ? codeOverride : "0";
        const deployedCode = epochOverride === "0"
          ? await readReplayExecutorCode(upstreamRpcUrl, botvmAddress, anchorBlock) : undefined;
        const sel = epochOverride === "0" && !deployedCode ? undefined : selectBestLiveEpoch(liveProbe.epochs, {
          expectedEngineIdentity: await computeLiveEngineIdentity({
            env: { ...process.env, SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE: epochOverride },
            botvmAddress,
            walletAddress: botvmOwner,
            readExecutorCode: deployedCode ? async () => deployedCode : undefined,
          }),
          txBlock: targetBlock,
          anchorBlock,
          hasExplicitReadyDir: Boolean(values["ready-dir"]),
          strictCutoff,
        });
        if (sel?.matched) {
          autoMatchedLiveEpoch = {
            pointerFile: sel.matched.pointerFile,
            baselineBlock: sel.matched.baselineBlock,
            epochOverride,
            reuseContinuationState: true,
          };
        } else {
          const readyOnlySel = !values["ready-dir"]
            ? selectBestLiveReadyEpoch(liveProbe.epochs, {
                txBlock: targetBlock,
                anchorBlock,
                strictCutoff,
              })
            : null;
          if (readyOnlySel?.matched) {
            autoMatchedLiveEpoch = {
              pointerFile: readyOnlySel.matched.pointerFile,
              baselineBlock: readyOnlySel.matched.baselineBlock,
              epochOverride,
              reuseContinuationState: false,
            };
            console.log(
              `[searcher/replay-live] ${JSON.stringify({
                phase: "live-ready-only-fallback",
                reason: sel?.reason ?? "missing-executor-code",
                pointerFile: readyOnlySel.matched.pointerFile,
                targetBlock,
                anchorBlock,
                readyFromBlock: readyOnlySel.matched.readyFromBlock,
                readyToBlock: readyOnlySel.matched.readyToBlock,
                continuationReused: false,
              })}`,
            );
          } else {
            console.log(
              `[searcher/replay-live] ${JSON.stringify({
                phase: "live-snapshot-fallback",
                reason: sel?.reason ?? "missing-executor-code",
                targetBlock,
                anchorBlock,
                epochsProbed: liveProbe.epochs.length,
                l0MatchedCount: sel?.l0MatchedCount ?? 0,
                rangeMatchedCount: sel?.rangeMatchedCount ?? 0,
              })}`,
            );
          }
        }
      } else if (liveProbe.error) {
        console.log(
          `[searcher/replay-live] ${JSON.stringify({
            phase: "live-snapshot-unavailable",
            reason: redactSecrets(liveProbe.error, upstreamRpcUrl),
          })}`,
        );
      }
    }

    const resolveIsolatedReady7200Package = async () => {
      const sharedPool = await loadSharedReady7200Pool({
        poolRoot: readyPoolDir,
        windowBlocks: readyWindowBlocks,
      });
      const chosen = selectReadyFromPool(sharedPool.entries, targetBlock, {
        strictCutoff,
        anchorBlock,
        windowBlocks: readyWindowBlocks,
      });
      if (chosen !== null) {
        sharedReadySourceDir = resolve(chosen.readyDir);
        console.log(
          `[searcher/replay-live] ${JSON.stringify({
            phase: "shared-7200-pool-hit",
            targetBlock,
            fromBlock: chosen.fromBlock,
            toBlock: chosen.toBlock,
            readyDir: chosen.readyDir,
          })}`,
        );
        return importReadyPackageToIsolatedDir({
          sourceReadyDir: chosen.readyDir,
          targetReadyRoot: dirs.readyDir,
          subDirName: "package",
          strictMaxToBlock,
        });
      }
      const bounds = await getPrimaryParquetStoreBounds();
      const idealTo = strictCutoff ? anchorBlock : targetBlock;
      const targetTo = Math.min(idealTo, bounds.toBlock);
      const fromBlock = Math.max(bounds.fromBlock, targetTo - (readyWindowBlocks - 1));
      if (
        targetTo >= bounds.fromBlock &&
        isReadyUsableForTx({ fromBlock, toBlock: targetTo }, targetBlock, {
          strictCutoff,
          anchorBlock,
          windowBlocks: readyWindowBlocks,
        })
      ) {
        const sharedRef = await ensureSharedReady7200Window({
          fromBlock,
          toBlock: targetTo,
          poolRoot: readyPoolDir,
          strictMaxToBlock,
          rpcUrl: upstreamRpcUrl,
        });
        sharedReadySourceDir = resolve(sharedRef.readyDir);
        return importReadyPackageToIsolatedDir({
          sourceReadyDir: sharedRef.readyDir,
          targetReadyRoot: dirs.readyDir,
          subDirName: "package",
          strictMaxToBlock,
        });
      }
      const maxReachable =
        bounds.toBlock + (strictCutoff ? 2 + readyWindowBlocks : readyWindowBlocks);
      throw new Error(
        `Target block ${targetBlock} exceeds GCS Parquet forward horizon ${maxReachable} (parquetBounds=${bounds.fromBlock}..${bounds.toBlock}, forwardWindow=${readyWindowBlocks}); ` +
          `update Parquet store first via sync-parquet-source or pass explicit replay --ready-dir (historical replay never reads Live/DryRun/Acceptance runtime data)`,
      );
    };

    const resolveNonSnapshotReadyPackage = async (): Promise<ReadyPackageRef> => {
      if (values["ready-dir"]) {
        const absReadyDir = resolve(values["ready-dir"]!);
        const poolPrefix = readyPoolDir.endsWith("/") ? readyPoolDir : `${readyPoolDir}/`;
        if (absReadyDir.startsWith(poolPrefix)) {
          sharedReadySourceDir = absReadyDir;
        }
        return importReadyPackageToIsolatedDir({
          sourceReadyDir: absReadyDir,
          targetReadyRoot: dirs.readyDir,
          subDirName: "package",
          strictMaxToBlock,
        });
      }
      if (values["window-file"]) {
        return buildSqlReadyPackage({
          window: JSON.parse(readFileSync(resolve(values["window-file"]), "utf8")),
          outReadyRoot: dirs.readyDir,
          subDirName: "package",
          strictMaxToBlock,
          rpcUrl: upstreamRpcUrl,
        });
      }
      const explicitRange =
        values["from-block"] !== undefined || values["to-block"] !== undefined;
      if (!explicitRange) {
        return resolveIsolatedReady7200Package();
      }
      return buildSqlReadyPackage({
        window: {
          fromBlock:
            values["from-block"] !== undefined
              ? parseSafeBlock(values["from-block"], "--from-block", 1)
              : Math.max(1, targetBlock - (readyWindowBlocks - 1)),
          toBlock:
            values["to-block"] !== undefined
              ? parseSafeBlock(values["to-block"], "--to-block", 1)
              : strictCutoff || isPrefixReplay
                ? anchorBlock
                : throughBlock,
        },
        outReadyRoot: dirs.readyDir,
        subDirName: "package",
        strictMaxToBlock,
        rpcUrl: upstreamRpcUrl,
      });
    };

    let readyRef!: ReadyPackageRef;
    const explicitSharedLiveStateDir =
      values["shared-live-state-dir"] !== undefined
        ? resolve(values["shared-live-state-dir"])
        : undefined;
    let effectiveSeedStateDir: string | undefined = seedStateDir;
    let sharedLiveStateDir: string | undefined;
    let baseAnchor = Math.max(1, anchorBlock);
    let allowSharedSync = false;

    const refreshSharedSyncPlan = (activeReady: ReadyPackageRef): void => {
      effectiveSeedStateDir = seedStateDir ?? liveSeedStateDir;
      sharedLiveStateDir =
        values["no-shared-live-state"] === true || liveSeedStateDir !== undefined
          ? undefined
          : explicitSharedLiveStateDir !== undefined
            ? explicitSharedLiveStateDir
            : effectiveSeedStateDir === undefined && sharedReadySourceDir !== undefined
              ? join(sharedReadySourceDir, "live-state")
              : undefined;
      baseAnchor = strictCutoff
        ? Math.max(1, activeReady.toBlock)
        : Math.max(1, activeReady.toBlock - 2);
      allowSharedSync =
        sharedLiveStateDir !== undefined &&
        (anchorBlock >= baseAnchor || explicitSharedLiveStateDir !== undefined);
    };

    const resolveDiscoveryAnchorBlock = (): number => {
      if (seededStateInfo.seededContinuation && !strictCutoff) {
        const pinned = resolveContinuationPinnedDiscoveryToBlock(continuationDir);
        if (pinned !== null) return pinned;
      }
      return allowSharedSync && sharedLiveStateDir !== undefined ? baseAnchor : anchorBlock;
    };

  const bootstrapZeroBaseSharedLiveState = async (): Promise<void> => {
    assert(sharedLiveStateDir !== undefined, "sharedLiveStateDir required for 0-base bootstrap");
    const bootstrapRunDir = join(
      runDir,
      `bootstrap-0base-${Date.now()}-${randomUUID().slice(0, 6)}`,
    );
    const childArgs = [
      "--import",
      "tsx",
      fileURLToPath(import.meta.url),
      "--target-block",
      String(baseAnchor + 2),
      "--warm-only",
      "--ready-dir",
      join(dirs.readyDir, "package"),
      "--shared-live-state-dir",
      sharedLiveStateDir,
      "--run-dir",
      bootstrapRunDir,
      "--profit-mode",
      profitMode,
      "--weth-input",
      wethInput,
      "--botvm-address",
      botvmAddress,
      "--botvm-owner",
      botvmOwner,
      "--botvm-code-override",
      codeOverride,
      ...(strictCutoff ? ["--strict-cutoff"] : []),
      ...(maxHopsOverride !== undefined ? ["--max-hops", String(maxHopsOverride)] : []),
      ...(disabledSelectors.length > 0 ? ["--disable-selectors", disabledSelectors.join(",")] : []),
    ];
    console.log(
      `[searcher/replay-live] ${JSON.stringify({
        phase: "bootstrap-0base-start",
        baseAnchor,
        readyFromBlock: readyRef.fromBlock,
        readyToBlock: readyRef.toBlock,
        sharedLiveStateDir,
        targetAnchorBlock: anchorBlock,
      })}`,
    );
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SEARCHER_LIVE_RPC_URL: upstreamRpcUrl,
      MAINNET_RPC_URL: upstreamRpcUrl,
    };
    delete childEnv.SEARCHER_DISCOVERY_TO_BLOCK;
    delete childEnv.SEARCHER_SQL_LIVE_INPUT_PATH;
    delete childEnv.SEARCHER_SQL_LIVE_INPUT_SHA256;
    delete childEnv.SEARCHER_TOUCH_BINDINGS_PATH;
    delete childEnv.SEARCHER_TOUCH_BINDINGS_SHA256;
    delete childEnv.SEARCHER_CLAIM_BINDINGS_PATH;
    delete childEnv.SEARCHER_CLAIM_BINDINGS_SHA256;
    delete childEnv.SEARCHER_CLAIM_TOUCH_BINDINGS_PATH;
    delete childEnv.SEARCHER_CLAIM_TOUCH_BINDINGS_SHA256;
    delete childEnv.SEARCHER_READY_ROOT;
    delete childEnv.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR;
    delete childEnv.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED;
    delete childEnv.SEARCHER_EVENTS_PATH;
    delete childEnv.SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH;
    delete childEnv.SEARCHER_BLOCKSCAN_SOLVER_INPUTS_PATH;
    delete childEnv.SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH;
    delete childEnv.SEARCHER_LIVE_FIXTURE_DIR;
    await runChildTsxProcess(childArgs, childEnv, upstreamRpcUrl, "0-base warm bootstrap");
  };

  const prepareContinuationSeedState = async (): Promise<void> => {
    seededStateInfo = { seededContinuation: false };
    if (effectiveSeedStateDir !== undefined) {
      seededStateInfo = await seedIsolatedStateDir({
        sourceStateDir: effectiveSeedStateDir,
        targetStateDir: stateDir,
        targetContinuationDir: continuationDir,
        anchorBlock,
      });
      process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED = seededStateInfo.seededContinuation
        ? "1"
        : "0";
      return;
    }

    if (sharedLiveStateDir !== undefined) {
      const sharedCurrent = join(sharedLiveStateDir, "continuation", "current.bin");
      const skipZeroBaseBootstrap = process.env.SEARCHER_REPLAY_BATCH_SHARED_STATE === "1";
      if (!existsSync(sharedCurrent) && anchorBlock > baseAnchor && !skipZeroBaseBootstrap) {
        await bootstrapZeroBaseSharedLiveState();
      }
      if (existsSync(sharedCurrent)) {
        let existingBaselineBlock: number | null = null;
        let metadataCorrupt = false;
        try {
          existingBaselineBlock =
            resolveContinuationHeadBlock(join(sharedLiveStateDir, "continuation"))
              ?.baselineBlock ?? null;
        } catch {
          metadataCorrupt = true;
        }
        if (!metadataCorrupt && existingBaselineBlock !== null && existingBaselineBlock > anchorBlock) {
          console.warn(
            `[searcher/replay-live] ${JSON.stringify({
              phase: "shared-live-state-baseline-ahead",
              baselineBlock: existingBaselineBlock,
              anchorBlock,
              sharedLiveStateDir,
            })}`,
          );
          allowSharedSync = false;
          seededStateInfo = { seededContinuation: false };
        } else {
          try {
            seededStateInfo = await seedIsolatedStateDir({
              sourceStateDir: sharedLiveStateDir,
              targetStateDir: stateDir,
              targetContinuationDir: continuationDir,
              anchorBlock,
            });
          } catch {
            await rm(join(sharedLiveStateDir, "continuation"), { recursive: true, force: true });
            await rm(continuationDir, { recursive: true, force: true });
            await mkdir(continuationDir, { recursive: true, mode: 0o700 });
            if (anchorBlock > baseAnchor) {
              await bootstrapZeroBaseSharedLiveState();
              seededStateInfo = await seedIsolatedStateDir({
                sourceStateDir: sharedLiveStateDir,
                targetStateDir: stateDir,
                targetContinuationDir: continuationDir,
                anchorBlock,
              });
            } else {
              seededStateInfo = { seededContinuation: false };
            }
          }
        }
      } else if (existsSync(sharedLiveStateDir)) {
        seededStateInfo = await seedIsolatedStateDir({
          sourceStateDir: sharedLiveStateDir,
          targetStateDir: stateDir,
          targetContinuationDir: continuationDir,
          anchorBlock,
        });
      }
    }

    process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED = seededStateInfo.seededContinuation
      ? "1"
      : "0";
  };

  const sealReadyCompanionEnvForReplay = async (activeReadyRef: ReadyPackageRef): Promise<void> => {
    process.env.SEARCHER_SQL_LIVE_INPUT_PATH = activeReadyRef.inputPath;
    process.env.SEARCHER_SQL_LIVE_INPUT_SHA256 = activeReadyRef.inputSha256;
    const tbOutcome = loadReadyTouchBindingsWithContract({
      readyDir: activeReadyRef.readyDir,
      receiptPath: process.env.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH?.trim() || null,
      inputPath: activeReadyRef.inputPath,
      strictProduction: replayMode === "production",
    });
    const companionArtifacts = tbOutcome.artifacts;
    const expectedProofAnchorHash =
      companionArtifacts.tableAnchorBlockHash ??
      companionArtifacts.readyManifestAnchorBlockHash ??
      activeReadyRef.cutoffHash;
    const importedTouchBindingsPath = companionArtifacts.edgeTouchBindingsPath;
    if (tbOutcome.table && importedTouchBindingsPath) {
      const trustedTbSha =
        companionArtifacts.expectedTouchBindingsSha256 ??
        companionArtifacts.manifestTouchBindingsSha256 ??
        process.env.SEARCHER_TOUCH_BINDINGS_SHA256?.trim().toLowerCase() ??
        tbOutcome.table.sha256;
      process.env.SEARCHER_TOUCH_BINDINGS_PATH = importedTouchBindingsPath;
      process.env.SEARCHER_TOUCH_BINDINGS_SHA256 = trustedTbSha;
    } else {
      delete process.env.SEARCHER_TOUCH_BINDINGS_PATH;
      delete process.env.SEARCHER_TOUCH_BINDINGS_SHA256;
    }
    const importedClaimBindingsPath = companionArtifacts.claimBindingsPath;
    if (importedClaimBindingsPath) {
      const sealedCbSha =
        companionArtifacts.expectedClaimBindingsSha256 ??
        companionArtifacts.manifestClaimBindingsSha256 ??
        process.env.SEARCHER_CLAIM_BINDINGS_SHA256?.trim().toLowerCase() ??
        null;
      const { loadVerifiedClaimBindingStoreSync, loadVerifiedClaimTouchBindingsTableSync } = await import(
        "./sql-claim-tables.js"
      );
      const verifiedCb = loadVerifiedClaimBindingStoreSync(
        importedClaimBindingsPath,
        sealedCbSha ?? undefined,
        { enforceAnchorBlockHash: expectedProofAnchorHash },
      );
      process.env.SEARCHER_CLAIM_BINDINGS_PATH = importedClaimBindingsPath;
      process.env.SEARCHER_CLAIM_BINDINGS_SHA256 = sealedCbSha ?? verifiedCb.sha256;
      if (replayMode === "production" && companionArtifacts.claimTouchBindingsExpectedButMissing) {
        throw new Error(
          `--replay-mode=production: acceptance receipt (${companionArtifacts.receiptPath}) declares claim-touch-bindings.ndjson.gz but artifact is missing from ${activeReadyRef.readyDir}`,
        );
      }
      const importedClaimTouchPath = companionArtifacts.claimTouchBindingsPath;
      if (importedClaimTouchPath) {
        const sealedCtbSha =
          companionArtifacts.expectedClaimTouchBindingsSha256 ??
          companionArtifacts.manifestClaimTouchBindingsSha256 ??
          process.env.SEARCHER_CLAIM_TOUCH_BINDINGS_SHA256?.trim().toLowerCase() ??
          null;
        if (replayMode === "production") {
          assert(
            sealedCtbSha && /^[a-f0-9]{64}$/.test(sealedCtbSha),
            `--replay-mode=production forbids self-computed claim-touch-bindings SHA256 for ${importedClaimTouchPath}`,
          );
        }
        const verifiedCtb = loadVerifiedClaimTouchBindingsTableSync(
          importedClaimTouchPath,
          sealedCtbSha ?? undefined,
          {
            enforceSourceClaimBindingsSha256: verifiedCb.sha256,
            enforceChainId: 1,
            enforceAnchorBlockHash: verifiedCb.doc.anchorBlockHash ?? expectedProofAnchorHash,
          },
        );
        process.env.SEARCHER_CLAIM_TOUCH_BINDINGS_PATH = importedClaimTouchPath;
        process.env.SEARCHER_CLAIM_TOUCH_BINDINGS_SHA256 = sealedCtbSha ?? verifiedCtb.sha256;
      } else {
        delete process.env.SEARCHER_CLAIM_TOUCH_BINDINGS_PATH;
        delete process.env.SEARCHER_CLAIM_TOUCH_BINDINGS_SHA256;
      }
    } else {
      delete process.env.SEARCHER_CLAIM_BINDINGS_PATH;
      delete process.env.SEARCHER_CLAIM_BINDINGS_SHA256;
      delete process.env.SEARCHER_CLAIM_TOUCH_BINDINGS_PATH;
      delete process.env.SEARCHER_CLAIM_TOUCH_BINDINGS_SHA256;
    }
  };

  // Snapshot clean baseline env + codeOverride before full-startup recovery so any snapshot fallback
  // restores a pristine pre-snapshot process state before building/warming Ready 7200.
  const baselineEnvBeforeRecovery: NodeJS.ProcessEnv = { ...process.env };
  const initialCodeOverride: "0" | "1" = codeOverride;

  // Stage 2 (Live Module): Run export/import/verify/seed + warm(N-2) -> sequential stepBlock(N-1 .. M-1).
  const isolatedBindingStore = new SelectorProgramBindingStore({
    loadStaticFiles: true,
    cacheFile: programBindingsCacheFile,
    nativeRoot: staticBindingsDir,
  });

  await withProgramBindingStore(isolatedBindingStore, async () => {
    const provider = createGzipJsonRpcProvider(rpcUrl, 1, { staticNetwork: true });
    const origSend = provider._send.bind(provider);
    provider._send = async (payload) => {
      const maxAttempts = 8;
      for (let attempt = 1; ; attempt++) {
        recordAlchemyJsonRpcPayload(payload, rpcUrl);
        try {
          const results = await origSend(payload);
          const throttled = results.find(
            (entry) =>
              "error" in entry &&
              isRpcThrottleError(entry.error) &&
              !isRpcQuotaExhaustedError(entry.error),
          );
          if (!throttled || attempt >= maxAttempts) {
            return results;
          }
          const delayMs = Math.min(8_000, 500 * 2 ** (attempt - 1));
          console.warn(
            `[searcher/replay-live] provider-429-retry attempt=${attempt}/${maxAttempts} delay_ms=${delayMs}`,
          );
          await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
        } catch (err) {
          if (
            attempt >= maxAttempts ||
            !isRpcThrottleError(err) ||
            isRpcQuotaExhaustedError(err)
          ) {
            throw err;
          }
          const delayMs = Math.min(8_000, 500 * 2 ** (attempt - 1));
          console.warn(
            `[searcher/replay-live] provider-429-retry attempt=${attempt}/${maxAttempts} delay_ms=${delayMs}`,
          );
          await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
        }
      }
    };

    const wallet = liveExecutionSigner(process.env, provider);
    assert(wallet instanceof ethers.VoidSigner, "Dry-run replay must use an unsigned VoidSigner");

    const defaultGasUsed = Number(process.env.SEARCHER_BACKRUN_GAS_USED ?? "12000000");

    const submissionCoordinator = new SubmissionCoordinator({
      blockscanPreemptMarginBps: Number(process.env.SEARCHER_BLOCKSCAN_PREEMPT_MARGIN_BPS ?? 0),
    });
    const profitTokenValuation = createProfitTokenValuation();
    const sharedPlanner = new TemplatePlanner();
    sharedPlanner.setProfitTokenValuation(profitTokenValuation);

    const eventContext = initEvents(process.env.SEARCHER_EVENTS_PATH);
    let runtimeAbort = new AbortController();
    let shuttingDown = false;
    let fatalReason: unknown = null;

    const requestRuntimeStop = Object.freeze({
      fatal(reason: { readonly kind: string }): void {
        shuttingDown = true;
        fatalReason ??= new Error(`simulation fatal: ${reason.kind}`);
        if (!runtimeAbort.signal.aborted) runtimeAbort.abort(fatalReason);
      },
      installDrain(): void {},
      shutdown(): void {
        shuttingDown = true;
        if (!runtimeAbort.signal.aborted) runtimeAbort.abort(new Error("replay shutdown"));
      },
      fail(error: Error): void {
        shuttingDown = true;
        fatalReason ??= error;
        if (!runtimeAbort.signal.aborted) runtimeAbort.abort(error);
      },
    });

    let productionRuntime: ProductionRuntime | undefined;
    let runtime: ProductionRuntime["blockScanRuntime"] | undefined;
    let closeHistoricalRpc: (() => void) | undefined;
    try {
      const runWarmAttempt = async (): Promise<Awaited<ReturnType<NonNullable<typeof runtime>["warm"]>>> => {
        for (let contAttempt = 1; contAttempt <= 2; contAttempt++) {
          shuttingDown = false;
          fatalReason = null;
          runtimeAbort = new AbortController();
          const discoveryAnchor = resolveDiscoveryAnchorBlock();
          process.env.SEARCHER_DISCOVERY_TO_BLOCK = String(discoveryAnchor);
          const atomicPolicy = resolveBlockScanAtomicPolicy(process.env);
          assert(
            atomicPolicy.dryRun && !atomicPolicy.blockScanSubmit,
            "Dry-run replay policy must keep dryRun=true and blockScanSubmit=false",
          );
          const executorCodeForSweep =
            codeOverride === "1"
              ? loadBotVmRuntimeCode(wallet.address).code
              : atomicPolicy.bribePaymentMode === "coinbase-transfer"
                ? await provider.getCode(ethers.getAddress(botvmAddress), anchorBlock)
                : undefined;
          const nativeCoinbaseSweep = supportsBotVmNativeCoinbaseSweep(executorCodeForSweep);
          const bundleRouter = createBundleRouter({
            dryRun: true,
            enforceDryRunEconomics: true,
            wallet,
            provider,
            botvmAddress: ethers.getAddress(botvmAddress),
            defaultGasUsed,
            bribePaymentMode: atomicPolicy.bribePaymentMode,
            nativeCoinbaseSweep,
          });
          assert(
            bundleRouter instanceof DryRunBundleRouter,
            "Dry-run replay must use DryRunBundleRouter",
          );
          try {
            productionRuntime = await createProductionRuntime({
              provenance: Object.freeze({
                hostKind: "replay",
                sourceMode: replayProvenance.sourceMode,
                codeRoot: replayProvenance.codeRoot,
                ...(replayProvenance.releaseDir ? { releaseDir: replayProvenance.releaseDir } : {}),
                ...(runtimeCommit ? { commit: runtimeCommit } : {}),
                replayMode: replayProvenance.replayMode,
                diagnosticOverrides: replayProvenance.diagnosticOverrides,
              }),
              blockScan: {
                env: process.env,
                dirs,
                provider,
                rpcUrl,
                botvmAddress,
                walletAddress: wallet.address,
                defaultGasUsed,
                atomicPolicy,
                profitTokenValuation,
                sharedPlanner,
                bundleRouter,
                submissionCoordinator,
                eventContext,
                runtimeAbort,
                requestRuntimeStop,
                onSimulationFatal: (reason) => requestRuntimeStop.fatal(reason),
                isShuttingDown: () => shuttingDown,
                discoveryAnchorBlock: discoveryAnchor,
                allowDiscoveryWindowAfterAnchor: !strictCutoff,
                historicalReadOnly: true,
                dryRunRecordOnly: true,
                ...(refreshSelectors.size > 0
                  ? { forceRefreshSelectors: refreshSelectors }
                  : {}),
              },
            });
            runtime = productionRuntime.blockScanRuntime;

            if (replayMode === "production") {
              assert.equal(
                codeOverride,
                "0",
                "--replay-mode=production requires deployed chain bytecode (codeOverride=0) after final anchor resolution",
              );
            }
            if (codeOverride === "0") {
              const pinned = await readReplayExecutorCode(upstreamRpcUrl, botvmAddress, anchorBlock);
              assert(pinned && runtime.executionCore.code.toLowerCase() === pinned,
                "replay executor incompatible with deployed code at the historical anchor");
            }
            const summary = await runtime.warm(anchorBlock);
            if (fatalReason) throw fatalReason;
            return summary;
          } catch (warmErr) {
            const warmMsg = warmErr instanceof Error ? warmErr.message : String(warmErr);
            const canRebuildSharedContinuation =
              contAttempt === 1 &&
              replayMode !== "production" &&
              sharedLiveStateDir !== undefined &&
              effectiveSeedStateDir === undefined &&
              seededStateInfo.seededContinuation &&
              isRecoverableSnapshotIncompatibilityError(warmErr);
            if (!canRebuildSharedContinuation) throw warmErr;
            console.warn(
              `[searcher/replay-live] ${JSON.stringify({
                phase: "shared-live-state-invalidated-rebuilding",
                reason: redactSecrets(warmMsg, upstreamRpcUrl),
                sharedLiveStateDir,
                baseAnchor,
                anchorBlock,
              })}`,
            );
            if (!runtimeAbort.signal.aborted) {
              runtimeAbort.abort(warmErr instanceof Error ? warmErr : new Error(warmMsg));
            }
            await productionRuntime?.shutdown().catch(() => {});
            productionRuntime = undefined;
            runtime = undefined;
            await rm(join(sharedLiveStateDir!, "continuation"), { recursive: true, force: true });
            await rm(continuationDir, { recursive: true, force: true });
            await mkdir(continuationDir, { recursive: true, mode: 0o700 });
            await rm(programBindingsCacheFile, { force: true });
            await rm(join(stateDir, "sql-topology-cache.json"), { force: true });
            await rm(join(logsDir, "solver-inputs.jsonl"), { force: true });
            await rm(join(logsDir, "routes.jsonl"), { force: true });
            await rm(join(logsDir, "sim-reverts.jsonl"), { force: true });
            seededStateInfo = { seededContinuation: false };
            if (anchorBlock > baseAnchor) {
              await bootstrapZeroBaseSharedLiveState();
              seededStateInfo = await seedIsolatedStateDir({
                sourceStateDir: sharedLiveStateDir!,
                targetStateDir: stateDir,
                targetContinuationDir: continuationDir,
                anchorBlock,
              });
            } else if (existsSync(sharedLiveStateDir!)) {
              seededStateInfo = await seedIsolatedStateDir({
                sourceStateDir: sharedLiveStateDir!,
                targetStateDir: stateDir,
                targetContinuationDir: continuationDir,
                anchorBlock,
              });
            }
            isolatedBindingStore.reloadFromCacheFile();
            process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED = seededStateInfo.seededContinuation
              ? "1"
              : "0";
          }
        }
        throw new Error("unreachable warm retry exhaustion");
      };

      const singleRecovered = await executeReplayRecoveryPlan<{
        readonly warmSummary: Awaited<ReturnType<NonNullable<typeof runtime>["warm"]>>;
        readonly unpacked: Awaited<ReturnType<typeof exportAndUnpackLiveSnapshot>> | null;
      }>({
        anchorBlock,
        isExactPinned: isExactSinglePinned,
        hasAutoSelectedLiveSnapshot: autoMatchedLiveEpoch !== null,
        ...(autoMatchedLiveEpoch !== null
          ? {
              tryLiveSnapshot: async () => {
                const matchedEpoch = autoMatchedLiveEpoch!;
                const unpacked = await exportAndUnpackLiveSnapshot({
                  pointerFile: matchedEpoch.pointerFile,
                  anchorBlock: matchedEpoch.reuseContinuationState
                    ? anchorBlock
                    : matchedEpoch.baselineBlock,
                  includeReady: !values["ready-dir"],
                  targetDir: join(runDir, "live-snapshot"),
                  orderflowTargetBlocks: [targetBlock],
                });
                if (existsSync(unpacked.staticBindingsDir)) {
                  await cp(unpacked.staticBindingsDir, staticBindingsDir, { recursive: true, force: true });
                }
                if (!values["ready-dir"] && unpacked.acceptanceEnv) {
                  applyLiveSnapshotAcceptanceEnv(process.env, unpacked.acceptanceEnv);
                }
                codeOverride = matchedEpoch.epochOverride;
                process.env.SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE = matchedEpoch.epochOverride;
                if (matchedEpoch.reuseContinuationState) {
                  liveSeedStateDir = unpacked.stateDir;
                } else {
                  liveSeedStateDir = undefined;
                  await rm(unpacked.stateDir, { recursive: true, force: true }).catch(() => {});
                }
                if (!values["ready-dir"]) {
                  assert(unpacked.readyDir !== null, `live snapshot ${matchedEpoch.pointerFile} missing ready/`);
                  liveReadySourceDir = unpacked.readyDir;
                }
                readyRef = values["ready-dir"]
                  ? await resolveNonSnapshotReadyPackage()
                  : await importReadyPackageToIsolatedDir({
                      sourceReadyDir: liveReadySourceDir!,
                      targetReadyRoot: dirs.readyDir,
                      subDirName: "package",
                      strictMaxToBlock,
                    });
                await sealReadyCompanionEnvForReplay(readyRef);
                refreshSharedSyncPlan(readyRef);
                process.env.SEARCHER_DISCOVERY_TO_BLOCK = String(resolveDiscoveryAnchorBlock());
                await prepareContinuationSeedState();
                isolatedBindingStore.reloadFromCacheFile();
                const warmSummary = await runWarmAttempt();
                return { warmSummary, unpacked };
              },
            }
          : {}),
        onSnapshotFallback: async (reason) => {
          console.warn(
            `[searcher/replay-live] ${JSON.stringify({
              phase: "live-snapshot-fallback-ready7200",
              pointerFile: autoMatchedLiveEpoch?.pointerFile ?? null,
              anchorBlock,
              reason: redactSecrets(reason, upstreamRpcUrl),
            })}`,
          );
          if (!runtimeAbort.signal.aborted) {
            runtimeAbort.abort(new Error(reason));
          }
          await productionRuntime?.shutdown().catch(() => {});
          productionRuntime = undefined;
          runtime = undefined;
          await rm(join(runDir, "live-snapshot"), { recursive: true, force: true });
          await rm(join(dirs.readyDir, "package"), { recursive: true, force: true });
          await rm(staticBindingsDir, { recursive: true, force: true });
          await mkdir(staticBindingsDir, { recursive: true, mode: 0o700 });
          await rm(continuationDir, { recursive: true, force: true });
          await mkdir(continuationDir, { recursive: true, mode: 0o700 });
          await rm(programBindingsCacheFile, { force: true });
          await rm(join(stateDir, "sql-topology-cache.json"), { force: true });
          await rm(join(logsDir, "solver-inputs.jsonl"), { force: true });
          await rm(join(logsDir, "routes.jsonl"), { force: true });
          await rm(join(logsDir, "sim-reverts.jsonl"), { force: true });
          for (const key of Object.keys(process.env)) {
            if (!(key in baselineEnvBeforeRecovery)) {
              delete process.env[key];
            }
          }
          for (const [key, val] of Object.entries(baselineEnvBeforeRecovery)) {
            if (val === undefined) delete process.env[key];
            else process.env[key] = val;
          }
          codeOverride = initialCodeOverride;
          seededStateInfo = { seededContinuation: false };
          liveSeedStateDir = undefined;
          liveReadySourceDir = undefined;
          sharedReadySourceDir = undefined;
          effectiveSeedStateDir = seedStateDir;
          sharedLiveStateDir = undefined;
          allowSharedSync = false;
          process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED = "0";
        },
        tryReady7200Fallback: async (fallbackReason) => {
          readyRef =
            fallbackReason !== null
              ? await resolveIsolatedReady7200Package()
              : await resolveNonSnapshotReadyPackage();
          await sealReadyCompanionEnvForReplay(readyRef);
          refreshSharedSyncPlan(readyRef);
          process.env.SEARCHER_DISCOVERY_TO_BLOCK = String(resolveDiscoveryAnchorBlock());
          await prepareContinuationSeedState();
          isolatedBindingStore.reloadFromCacheFile();
          const warmSummary = await runWarmAttempt();
          return { warmSummary, unpacked: null };
        },
      });
      const warmSummary = singleRecovered.result.warmSummary;
      const singleRecoverySummary = singleRecovered.summary;
      assert(readyRef && productionRuntime && runtime, "replay requires a warmed production runtime");
      if (
        singleRecoverySummary.recoverySource === "live-snapshot" &&
        singleRecovered.result.unpacked &&
        autoMatchedLiveEpoch
      ) {
        console.log(
          `[searcher/replay-live] ${JSON.stringify({
            phase: "live-snapshot-hit",
            pointerFile: autoMatchedLiveEpoch.pointerFile,
            targetBlock,
            anchorBlock,
            baselineBlock: autoMatchedLiveEpoch.baselineBlock,
            selectedHeadBlock: singleRecovered.result.unpacked.manifest.selectedHeadBlock,
            catchupBlocks: Math.max(0, anchorBlock - singleRecovered.result.unpacked.manifest.selectedHeadBlock),
            counterfactualExplicitReady: Boolean(values["ready-dir"]),
          })}`,
        );
      }
      console.log(`[searcher/replay-live] botvmCodeOverride=${codeOverride} explicit=${singleCodeOverrideExplicit} anchor=${anchorBlock}`);
      console.log(
        `[searcher/replay-live] ${JSON.stringify({
          phase: "ready-sealed",
          runDir,
          dirs,
          targetBlock,
          throughBlock,
          anchorBlock,
          baseAnchor,
          discoveryAnchorBlock: resolveDiscoveryAnchorBlock(),
          warmOnly,
          strictCutoff,
          sharedLiveStateDir: sharedLiveStateDir ?? null,
          recoverySource: singleRecoverySummary.recoverySource,
          ready: {
            inputPath: readyRef.inputPath,
            inputSha256: readyRef.inputSha256,
            fromBlock: readyRef.fromBlock,
            toBlock: readyRef.toBlock,
            edgeRows: readyRef.edgeRows,
            fundingOffers: readyRef.fundingOffers,
          },
        })}`,
      );
      const standaloneSingleOrderflowWindowFile =
        typeof values["orderflow-window"] === "string" ? resolve(values["orderflow-window"]) : undefined;
      const standaloneSingleOrderflowJournalDir =
        typeof values["orderflow-journal-dir"] === "string"
          ? resolve(values["orderflow-journal-dir"])
          : undefined;
      const singleExpectedRunId =
        typeof values["expected-run-id"] === "string" && values["expected-run-id"].trim().length > 0
          ? values["expected-run-id"].trim()
          : undefined;
      const loadStandaloneSingleOrderflowIndex = (): IndexedOrderflowWindow | null => {
        if (standaloneSingleOrderflowWindowFile) {
          return indexOrderflowWindowFile(standaloneSingleOrderflowWindowFile, {
            ...(singleExpectedRunId ? { expectedRunId: singleExpectedRunId } : {}),
          });
        }
        if (standaloneSingleOrderflowJournalDir) {
          return loadLiveRunOrderflowIndex({
            orderflowJournalDir: standaloneSingleOrderflowJournalDir,
            fromBlock: targetBlock,
            toBlock: targetBlock,
            ...(singleExpectedRunId ? { expectedRunId: singleExpectedRunId } : {}),
          });
        }
        return null;
      };
      console.log(`[searcher/replay-live] ${serializeBigIntJson({ phase: "warm-complete", ...warmSummary })}`);

      // ANVIL REDLINE: Sync ONLY clean mainnet warm(anchorBlock) state strictly BEFORE
      // revealing any Anvil prefix block or stepping target blocks.
      if (allowSharedSync && sharedLiveStateDir !== undefined) {
        isolatedBindingStore.flush();
        const syncInfo = await syncCleanMainnetStateToSharedLiveState(stateDir, sharedLiveStateDir);
        console.log(
          `[searcher/replay-live] ${JSON.stringify({
            phase: "shared-live-state-synced",
            sharedLiveStateDir,
            anchorBlock,
            ...syncInfo,
          })}`,
        );
      }

      if (warmOnly) {
        const summary = {
          schema: "live-dryrun-replay-summary/v1",
          warmOnly: true,
          replayProvenance,
          effectiveSelectorScope: singleEffectiveSelectorScope,
          recoverySummary: singleRecoverySummary,
          runDir,
          dirs,
          canonicalWarmStateDir: stateDir,
          targetBlock,
          throughBlock,
          prefixThroughIndex: null,
          prefixTxIndices: null,
          prefixBlockHash: null,
          anchorBlock,
          strictCutoff,
          botvmAddress: ethers.getAddress(botvmAddress),
          botvmOwner: wallet.address,
          profitMode,
          wethInput,
          ready: {
            inputPath: readyRef.inputPath,
            inputSha256: readyRef.inputSha256,
            fromBlock: readyRef.fromBlock,
            toBlock: readyRef.toBlock,
            cutoffHash: readyRef.cutoffHash,
            edgeRows: readyRef.edgeRows,
            fundingOffers: readyRef.fundingOffers,
          },
          warm: warmSummary,
          steps: [],
          totalRecordedSubmissions: 0,
          bestSimGrossProfitWei: "0",
          bestSubmittedNetEvWei: "0",
          simPositiveCount: 0,
        };
        const summaryPath = join(logsDir, "replay-summary.json");
        await writeFile(summaryPath, serializeBigIntJson(summary, 2) + "\n", { mode: 0o600 });
        console.log(
          `[searcher/replay-live] ${serializeBigIntJson({
            phase: "finished",
            warmOnly: true,
            summaryPath,
            totalSteps: 0,
            totalRecordedSubmissions: 0,
            bestSimGrossProfitWei: "0",
            bestSubmittedNetEvWei: "0",
          })}`,
        );
        return;
      }

      if (stateStreamReplayFile !== undefined) {
        assert(productionRuntime && runtime, "state-stream replay requires a warmed runtime");
        const { parseHistoricalStateStreamReplayFile } = await import("./backrun/state-stream-historical-replay.js");
        const { parseBuilderStateStreamTriggerEnv } = await import("./runtime/builder-state-stream-trigger.js");
        const bundle = parseHistoricalStateStreamReplayFile(stateStreamReplayFile);
        const liveStreamEnvSettings = parseBuilderStateStreamTriggerEnv({ env: process.env });
        const evalBudgetMs =
          bundle.policy?.evalTimeoutMs ??
          (replayMode === "production"
            ? liveStreamEnvSettings.evalTimeoutMs
            : explicitBackrunEvalBudgetMs ?? liveStreamEnvSettings.evalTimeoutMs);
        await productionRuntime.ensureBackrunRuntime({
          provider,
          rpcUrl,
          executorAddress: botvmAddress,
          ownerAddress: wallet.address,
          dryRun: true,
          evalBudgetMs,
          log: (line) => console.log(`[searcher/replay-live] state-stream ${redactSecrets(line, rpcUrl)}`),
        });
        const stateStreamShadowLogPath = join(logsDir, "state-stream-replay-shadow.jsonl");
        const hasEnv = (k: string): boolean => {
          const v = process.env[k];
          return typeof v === "string" && v.trim().length > 0;
        };
        const explicitPolicy: import("./backrun/state-stream-historical-replay.js").StateStreamRecordedReplayPolicy = {
          ...(hasEnv("SEARCHER_STATE_STREAM_EVAL_TIMEOUT_MS") || (replayMode !== "production" && explicitBackrunEvalBudgetMs !== undefined)
            ? { evalTimeoutMs: evalBudgetMs }
            : {}),
          ...(hasEnv("SEARCHER_STATE_STREAM_MAX_PROBE_EDGES")
            ? { maxProbeEdges: liveStreamEnvSettings.maxProbeEdges }
            : {}),
          ...(hasEnv("SEARCHER_STATE_STREAM_SLOT_CUTOFF_GRACE_MS")
            ? { slotCutoffGraceMs: liveStreamEnvSettings.slotCutoffGraceMs }
            : {}),
          ...(hasEnv("SEARCHER_BACKRUN_MIN_NET_WEI")
            ? { minNetProfitWei: liveStreamEnvSettings.minNetProfitWei }
            : {}),
          ...(hasEnv("SEARCHER_STATE_STREAM_MIN_BID_STEP_BPS")
            ? { minBidStepBps: liveStreamEnvSettings.minBidStepBps }
            : {}),
          ...(hasEnv("SEARCHER_STATE_STREAM_MIN_BID_STEP_WEI")
            ? { minBidStepWei: liveStreamEnvSettings.minBidStepWei }
            : {}),
          ...(hasEnv("SEARCHER_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK")
            ? { maxReplacementsPerBlock: liveStreamEnvSettings.maxReplacementsPerBlock }
            : {}),
          requireTrustedMetadataForWave: replayMode === "production",
        };
        const result = await productionRuntime.replayStateStream({
          bundle,
          replayMode,
          timingMode: stateStreamTimingMode,
          policy: explicitPolicy,
          shadowLogPath: stateStreamShadowLogPath,
          onLog: (line) => console.log(`[searcher/replay-live] state-stream ${redactSecrets(line, rpcUrl)}`),
        });
        const summary = {
          ...result,
          timingMode: stateStreamTimingMode,
          replayProvenance,
          runDir,
          anchorBlock,
          stateStreamReplayFile,
          stateStreamShadowLogPath,
        };
        const summaryPath = join(logsDir, "state-stream-replay-summary.json");
        await writeFile(summaryPath, serializeBigIntJson(summary, 2) + "\n", { mode: 0o600 });
        console.log(
          `[searcher/replay-live] ${serializeBigIntJson({
            phase: "finished",
            mode: "state-stream",
            replayMode,
            timingMode: stateStreamTimingMode,
            summaryPath,
            replayable: result.replayable,
            refusalReason: result.refusalReason,
            framesEvaluated: result.framesEvaluated,
            wavesDispatched: result.wavesDispatched,
            bestGrossWei: result.bestGrossWei,
            bestNetWei: result.bestNetWei,
          })}`,
        );
        return;
      }

      if (backrunVictimTx !== undefined) {
        const waves: BackrunEvaluatedWave[] = [];
        const channelRejections: Array<Record<string, unknown>> = [];
        const evalBudgetMs =
          replayMode === "production"
            ? runtime!.executionCore.backrun.evalBudgetMs
            : explicitBackrunEvalBudgetMs ?? 20000;
        assert(Number.isSafeInteger(evalBudgetMs) && evalBudgetMs > 0, "--backrun-eval-budget-ms must be a positive integer");
        assert(productionRuntime && runtime, "backrun replay requires a warmed runtime");
        // Dynamic import: like every runtime module here, only after env isolation is sealed.
        const {
          createReplayDryRunBackrunChannel,
          loadHistoricalVictim,
        } = await import("./runtime/backrun-victim-runtime.js");
        const { serializeBackrunTxToRawHex } = await import("./orderflow/public-mempool-source.js");
        let victimRuntimeRef: Awaited<ReturnType<ProductionRuntime["ensureBackrunRuntime"]>> | undefined;
        let victimRawSignedTx: string | undefined;
        const builderShadowLogPath = join(logsDir, "backrun-builder-shadow.jsonl");
        const replayChannel: ReplayDryRunBackrunChannelHandle | undefined =
          explicitBackrunChannel !== undefined
            ? createReplayDryRunBackrunChannel({
                channel: explicitBackrunChannel,
                env: process.env,
                replayMode,
                claimEnabled: runtime.claimEnabled,
                shadowLogPath: builderShadowLogPath,
                executorAddress: botvmAddress,
                resolveEdgeForStandingGuard: (id) => {
                  const te = victimRuntimeRef?.graph.getEdge(id)?.tokenEdge;
                  return te
                    ? {
                        leavesStandingPosition: te.leavesStandingPosition,
                        slotKind: te.slotKind,
                        protocolAction: te.protocolAction,
                      }
                    : { leavesStandingPosition: true };
                },
                onLog: (_level, msg) => console.log(`[searcher/replay-live] ${explicitBackrunChannel}-channel ${redactSecrets(msg, rpcUrl)}`),
              })
            : undefined;
        const { createHttpBackrunRpcTransport } = await import("./backrun/victim-evaluator.js");
        const { startHistoricalVictimRpc } = await import("./backrun/historical-victim-rpc.js");
        const historyRpc = createHttpBackrunRpcTransport(rpcUrl);
        const triggerOnlyBackrun = explicitBackrunChannel === "mev-share" ? true : backrunIgnoreBlockPrefix;
        const victim = await loadHistoricalVictim(historyRpc, backrunVictimTx, {
          knownTargetBlock: targetBlock,
          skipReceipts: triggerOnlyBackrun,
        });
        assert(victim.minedBlock === targetBlock,
          `--backrun-victim-tx was mined in block ${victim.minedBlock}, not --target-block ${targetBlock}`);
        const historicalReplay = await startHistoricalVictimRpc(
          historyRpc,
          victim,
          triggerOnlyBackrun,
        );
        closeHistoricalRpc = historicalReplay.close;
        type SingleBackrunReport = Omit<
          import("./backrun/victim-evaluator.js").BackrunEvaluationReport,
          "outcome"
        > & {
          readonly outcome:
            | import("./backrun/victim-evaluator.js").BackrunEvaluationOutcome
            | "mev_share_frame_mismatch"
            | "mev_share_missing_frame";
        };
        let mevShareReplay: Record<string, unknown> | undefined;
        let evaluated: SingleBackrunReport | undefined;
        let preResolvedMevShareMatch:
          | ReturnType<typeof import("./orderflow/mev-share-source.js").resolveRecordedMevShareHintForReplay>
          | undefined;
        let earlyBailout = historicalReplay.failure() !== null;
        if (!earlyBailout && explicitBackrunChannel === "mev-share") {
          const { resolveRecordedMevShareHintForReplay } = await import("./orderflow/mev-share-source.js");
          preResolvedMevShareMatch = resolveRecordedMevShareHintForReplay({
            framesFilePath: mevShareFramesFile,
            candidatePaths: [
              seedStateDir,
              stateDir,
              standaloneSingleOrderflowWindowFile
                ? dirname(standaloneSingleOrderflowWindowFile)
                : null,
            ],
            targetBlock,
            expectedParentBlockHash: victim.parentHead.hash,
            hintHash: victim.tx.hash,
          });
          if (preResolvedMevShareMatch.status !== "MATCHED" || !preResolvedMevShareMatch.frame) {
            mevShareReplay = {
              status: preResolvedMevShareMatch.status,
              reason: preResolvedMevShareMatch.reason,
              framesFilePath: preResolvedMevShareMatch.framesFilePath,
              targetBlock,
              expectedParentBlockHash: victim.parentHead.hash,
              hintHash: victim.tx.hash,
              ...(preResolvedMevShareMatch.observedParentBlockHash
                ? { observedParentBlockHash: preResolvedMevShareMatch.observedParentBlockHash }
                : {}),
            };
            evaluated = {
              victimTxHash: victim.tx.hash,
              outcome:
                preResolvedMevShareMatch.status === "FRAME_MISMATCH"
                  ? "mev_share_frame_mismatch"
                  : "mev_share_missing_frame",
              targetBlock,
              timingsMs: { total: 0 },
            };
            earlyBailout = true;
          }
        }
        const victimRuntime = earlyBailout
          ? undefined
          : await productionRuntime.ensureBackrunRuntime({
              historicalReplay,
              provider,
              rpcUrl,
              executorAddress: botvmAddress,
              ownerAddress: wallet.address,
              dryRun: true,
              evalBudgetMs,
              ...(replayMode !== "production" && evalBudgetMs >= 5000 ? { lazyPropAmmPrewarm: true } : {}),
              onWaveReady: async (wave) => {
                waves.push(wave);
                if (
                  replayChannel &&
                  (explicitBackrunChannel === "mev-blocker" ||
                    explicitBackrunChannel === "servo" ||
                    explicitBackrunChannel === "mev-share" ||
                    victimRawSignedTx)
                ) {
                  const submitHashes =
                    explicitBackrunChannel === "mev-share" && wave.victimTxHash
                      ? [wave.victimTxHash]
                      : [victim.tx.hash];
                  const subRes = await replayChannel.submitWave(wave, victimRawSignedTx, submitHashes);
                  if (!subRes.accepted) {
                    channelRejections.push({
                      ...subRes,
                      status: "rejected",
                      expectedNetProfitWei: wave.expectedNetProfitWei.toString(),
                    });
                  }
                }
              },
              log: (line) => console.log(`[searcher/replay-live] backrun ${redactSecrets(line, rpcUrl)}`),
            });
        victimRuntimeRef = victimRuntime;
        try {
          if (victimRuntime) {
            const overlayHead = await victimRuntime.ready();
            // Live evaluates against a settled block (authority + endpoint prewarm done
            // between blocks); replay waits for the same state instead of racing it.
            await victimRuntime.settled();
            assert(victim.parentHead.hash === overlayHead.hash,
              `overlay head ${overlayHead.number}:${overlayHead.hash} differs from victim parent ${victim.parentHead.hash}`);
            if (explicitBackrunChannel === "builder" || explicitBackrunChannel === "public-mempool") {
              victimRawSignedTx = victim.rawSignedTx ?? serializeBackrunTxToRawHex(victim.tx) ?? undefined;
              if (!victimRawSignedTx || !/^0x[0-9a-fA-F]{10,}$/.test(victimRawSignedTx)) {
                const rawRes = await victimRuntime.rpc.postSingle({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "eth_getRawTransactionByHash",
                  params: [backrunVictimTx],
                });
                if (typeof rawRes.result === "string" && /^0x[0-9a-fA-F]{10,}$/.test(rawRes.result)) {
                  victimRawSignedTx = rawRes.result.toLowerCase();
                }
              }
              assert(
                victimRawSignedTx && /^0x[0-9a-fA-F]{10,}$/.test(victimRawSignedTx),
                `Failed to resolve raw signed tx for historical victim ${backrunVictimTx}`,
              );
            }
          }
          const effectivePrefixTxs = historicalReplay.prefix;
          if (!earlyBailout && victimRuntime) {
            if (explicitBackrunChannel === "mev-share") {
              const {
                decodeMevShareLogsToStateDiff,
                resolveRecordedMevShareHintForReplay,
              } = await import("./orderflow/mev-share-source.js");
              const frameMatch =
                preResolvedMevShareMatch ??
                resolveRecordedMevShareHintForReplay({
                  framesFilePath: mevShareFramesFile,
                  candidatePaths: [
                    seedStateDir,
                    stateDir,
                    standaloneSingleOrderflowWindowFile
                      ? dirname(standaloneSingleOrderflowWindowFile)
                      : null,
                  ],
                  targetBlock,
                  expectedParentBlockHash: victim.parentHead.hash,
                  hintHash: victim.tx.hash,
                });
              if (frameMatch.status !== "MATCHED" || !frameMatch.frame) {
                mevShareReplay = {
                  status: frameMatch.status,
                  reason: frameMatch.reason,
                  framesFilePath: frameMatch.framesFilePath,
                  targetBlock,
                  expectedParentBlockHash: victim.parentHead.hash,
                  hintHash: victim.tx.hash,
                  ...(frameMatch.observedParentBlockHash
                    ? { observedParentBlockHash: frameMatch.observedParentBlockHash }
                    : {}),
                };
                evaluated = {
                  victimTxHash: victim.tx.hash,
                  outcome:
                    frameMatch.status === "FRAME_MISMATCH"
                      ? "mev_share_frame_mismatch"
                      : "mev_share_missing_frame",
                  targetBlock,
                  timingsMs: { total: 0 },
                };
              } else {
                const decoded = decodeMevShareLogsToStateDiff(frameMatch.frame.logs, [
                  wallet.address,
                  botvmAddress,
                ]);
                const impact =
                  decoded.slotCount > 0
                    ? (victimRuntime.classifyHintLogs?.(frameMatch.frame.logs, victim.parentHead) ?? null)
                    : null;
                mevShareReplay = {
                  status: "MATCHED",
                  reason:
                    decoded.slotCount === 0
                      ? "no_decodable_state_diff"
                      : !impact || impact.triggeredEdgeIds.length === 0
                        ? "no_impacted_pools"
                        : "matched",
                  framesFilePath: frameMatch.framesFilePath,
                  targetBlock,
                  expectedParentBlockHash: victim.parentHead.hash,
                  hintHash: frameMatch.frame.hash,
                  decodedSlotCount: decoded.slotCount,
                  decodedPoolCount: decoded.decodedPoolCount,
                  triggeredEdgeCount: impact?.triggeredEdgeIds.length ?? 0,
                };
                if (decoded.slotCount > 0 && impact && impact.triggeredEdgeIds.length > 0) {
                  evaluated = await victimRuntime.evaluateStateOverride({
                    streamName: "mev-share",
                    snapshotSeq: 1,
                    head: victim.parentHead,
                    stateDiff: decoded.stateDiff,
                    pricedEdgeIds: impact.triggeredEdgeIds,
                    ...(impact.invalidatedEdgeIds && impact.invalidatedEdgeIds.length > 0
                      ? { disabledOverlayEdgeIds: impact.invalidatedEdgeIds }
                      : {}),
                    victimTxHashOverride: frameMatch.frame.hash,
                    replacementUuidOverride: `${frameMatch.frame.hash}:${targetBlock}`,
                    victimSourceOverride: "mev-share",
                    evalBudgetMs,
                  });
                } else {
                  evaluated = {
                    victimTxHash: victim.tx.hash,
                    outcome: "no_impacted_pools",
                    targetBlock,
                    timingsMs: { total: 0 },
                  };
                }
              }
            } else {
              evaluated = historicalReplay.failure() ? undefined : await victimRuntime.evaluate({
                tx: victim.tx,
                head: victim.parentHead,
                skipSenderNonceCheck: true,
                ...(victim.targetBlockOverrides ? { targetBlockOverrides: victim.targetBlockOverrides } : {}),
                evalBudgetMs,
              });
            }
          }
          const failed = historicalReplay.failure();
          const report: SingleBackrunReport = failed
            ? { victimTxHash: victim.tx.hash, outcome: failed, targetBlock, timingsMs: evaluated?.timingsMs ?? { total: 0 } }
            : evaluated!;
          if (failed) {
            waves.length = 0;
            channelRejections.length = 0;
          }
          const dryRunBundles = failed ? [] : replayChannel?.dryRunBundles ?? [];
          const standaloneSingleOrderflowIdx = resolveChildSingleOrderflowIndex({
            explicitOrderflowWindowFile: standaloneSingleOrderflowWindowFile,
            explicitOrderflowJournalDir: standaloneSingleOrderflowJournalDir,
            loadExplicitIndex: loadStandaloneSingleOrderflowIndex,
            loadSnapshotWindowIndex: () =>
              indexOrderflowWindowFile(join(stateDir, "orderflow", "window.bin"), {
                ...(singleExpectedRunId ? { expectedRunId: singleExpectedRunId } : {}),
              }),
          });
          const singleTbOutcome = loadReadyTouchBindingsWithContract({
            readyDir: readyRef.readyDir,
            inputPath: readyRef.inputPath,
            strictProduction: replayMode === "production",
          });
          const { loadLiveSqlTables: loadSingleLiveSqlTables } = await import("./sql-live-tables.js");
          const singleReadyEdgesById = new Map<
            string,
            Pick<
              SqlPriceEdge,
              "candidateInstanceKey" | "poolAddress" | "poolId" | "selector" | "tokenIn" | "tokenOut"
            >
          >();
          if (readyRef.inputPath && existsSync(readyRef.inputPath)) {
            try {
              const inputSha = createHash("sha256").update(readFileSync(readyRef.inputPath)).digest("hex");
              const singleLoaded = await loadSingleLiveSqlTables(readyRef.inputPath, inputSha);
              for (const edge of singleLoaded.edges ?? []) {
                if (edge && typeof edge.candidateInstanceKey === "string") {
                  singleReadyEdgesById.set(edge.candidateInstanceKey, edge);
                }
              }
            } catch {
              // Synthetic or partial Ready input falls back to runtime graph edges below.
            }
          }
          const singleMatchedEdgeIdSet = new Set<string>();
          for (const eid of report.winningWave?.edgeIds ?? []) {
            if (typeof eid === "string" && eid.length > 0) singleMatchedEdgeIdSet.add(eid);
          }
          for (const w of waves) {
            for (const eid of w.edgeIds ?? []) {
              if (typeof eid === "string" && eid.length > 0) singleMatchedEdgeIdSet.add(eid);
            }
          }
          for (const eid of (report as { impact?: { triggeredEdgeIds?: readonly string[] } }).impact?.triggeredEdgeIds ?? []) {
            if (typeof eid === "string" && eid.length > 0) singleMatchedEdgeIdSet.add(eid);
          }
          for (const eid of singleMatchedEdgeIdSet) {
            if (!singleReadyEdgesById.has(eid)) {
              const te = victimRuntime?.graph.getEdge(eid)?.tokenEdge as
                | {
                    readonly poolAddress?: string;
                    readonly poolId?: string | null;
                    readonly selector?: string;
                    readonly tokenIn?: string;
                    readonly tokenOut?: string;
                  }
                | undefined;
              if (te && typeof te.poolAddress === "string" && typeof te.selector === "string") {
                singleReadyEdgesById.set(eid, {
                  candidateInstanceKey: eid,
                  poolAddress: te.poolAddress,
                  poolId: te.poolId ?? null,
                  selector: te.selector,
                  tokenIn: te.tokenIn ?? "",
                  tokenOut: te.tokenOut ?? "",
                });
              }
            }
          }
          const backrunOrderflowVisibility = evaluateReplayOrderflowEvidence({
            triageRecord: null,
            windowIndex: standaloneSingleOrderflowIdx,
            touchBindings: singleTbOutcome.table,
            touchBindingsUnavailableReason: singleTbOutcome.unavailableReason,
            readyEdgesById: singleReadyEdgesById.size > 0 ? singleReadyEdgesById : null,
            matchedEdgeIdsOverride: [...singleMatchedEdgeIdSet],
            victimHashOverride: victim.tx.hash,
            victimTxToOverride: victim.tx.to ?? null,
            targetBlockOverride: targetBlock,
            expectedParentBlockHash: victim.parentHead.hash,
            ...(singleExpectedRunId ? { expectedRunId: singleExpectedRunId } : {}),
          });
          const submissionSummary = parseBackrunReplaySummary(
            {
              report,
              waves,
              ...(mevShareReplay ? { mevShareReplay } : {}),
              ...(replayChannel ? { builderBundles: dryRunBundles, dryRunBundles, channelRejections } : {}),
            },
            runDir,
          );
          const summary = {
            schema: "backrun-replay-summary/v1",
            replayProvenance,
            effectiveSelectorScope: singleEffectiveSelectorScope,
            recoverySummary: singleRecoverySummary,
            orderflowVisibility: backrunOrderflowVisibility,
            submissionSummary,
            ...(mevShareReplay ? { mevShareReplay } : {}),
            ...(replayChannel ? { channelPolicy: replayChannel.config, channelRejections } : {}),
            runDir,
            targetBlock,
            anchorBlock,
            backrunChannel,
            ignoreBlockPrefix: backrunIgnoreBlockPrefix,
            victimTx: victim.tx.hash,
            victimIndex: victim.txIndex,
            blockPrefixTxs: effectivePrefixTxs.length,
            onChainBlockPrefixTxs: victim.txIndex,
            codeOverride,
            prefixCompleteness: backrunIgnoreBlockPrefix ? "trigger_only" : victim.prefixComplete ? "complete" : "incomplete",
            targetBlockOverrides: victim.targetBlockOverrides,
            prefixEvidence: effectivePrefixTxs.map(({ transactionIndex, hash, from, nonce, type, receiptStatus, to }) =>
              ({ transactionIndex, hash, from, nonce, type, receiptStatus, to })),
            skippedRevertedPrefixTxs: victim.skippedRevertedPrefixTxs,
            truncatedPrefixTxs: victim.truncatedPrefixTxs,
            overlay: {
              sourceBlock: victimRuntime ? victimRuntime.graph.currentSourceBlock : warmSummary.anchorBlock,
              quotedEdges: victimRuntime ? victimRuntime.graph.quotedEdgeCount : warmSummary.pricedEdges,
            },
            warm: warmSummary,
            report,
            waves,
            ...(replayChannel
              ? {
                  builderShadowLogPath,
                  builderBundles: dryRunBundles,
                  dryRunBundles,
                }
              : {}),
          };
          const summaryPath = join(logsDir, "backrun-replay-summary.json");
          await writeFile(summaryPath, serializeBigIntJson(summary, 2) + "\n", { mode: 0o600 });
          console.log(`[searcher/replay-live] ${serializeBigIntJson({
            phase: "finished",
            mode: "backrun",
            backrunChannel,
            summaryPath,
            outcome: report.outcome,
            impactedEdges: report.impact?.triggeredEdgeIds.length ?? 0,
            probedEdges: report.probedEdgesCount ?? 0,
            overlayCandidates: report.overlayCandidatesCount ?? 0,
            waves: waves.length,
            ...(replayChannel ? { builderBundles: dryRunBundles } : {}),
            bestGrossWeth: report.diagnostics?.bestGrossWeth ?? 0n,
            timingsMs: report.timingsMs,
          })}`);
        } finally {
          await victimRuntime?.shutdown();
        }
        return;
      }

      if (replayObservedVictims) {
        assert(productionRuntime && runtime, "observed-victims replay requires a warmed runtime");
        const evalBudgetMs =
          replayMode === "production"
            ? runtime.executionCore.backrun.evalBudgetMs
            : explicitBackrunEvalBudgetMs ?? 20000;
        assert(Number.isSafeInteger(evalBudgetMs) && evalBudgetMs > 0, "--backrun-eval-budget-ms must be a positive integer");
        const orderflowWinFile = join(stateDir, "orderflow", "window.bin");
        const winIdx =
          resolveChildSingleOrderflowIndex({
            explicitOrderflowWindowFile: standaloneSingleOrderflowWindowFile,
            explicitOrderflowJournalDir: standaloneSingleOrderflowJournalDir,
            loadExplicitIndex: loadStandaloneSingleOrderflowIndex,
            loadSnapshotWindowIndex: () =>
              indexOrderflowWindowFile(orderflowWinFile, {
                ...(singleExpectedRunId ? { expectedRunId: singleExpectedRunId } : {}),
              }),
          }) ?? indexOrderflowWindowRecords([]);

        // Build O(1) consumed-tx filter from block N-1 (and N-2) so zero already-mined victims enter simulation.
        const consumedTxHashes = new Set<string>();
        for (const priorBlk of [targetBlock - 2, targetBlock - 1]) {
          if (priorBlk < 1) continue;
          const blkResp = await postJsonRpc(rpcUrl, {
            jsonrpc: "2.0",
            id: 1,
            method: "eth_getBlockByNumber",
            params: [`0x${priorBlk.toString(16)}`, false],
          });
          const txList = blkResp?.result?.transactions;
          if (Array.isArray(txList)) {
            for (const h of txList) {
              if (typeof h === "string") consumedTxHashes.add(h.toLowerCase());
              else if (h && typeof h.hash === "string") consumedTxHashes.add(h.hash.toLowerCase());
            }
          }
        }

        const unconsumedCandidates = selectUnconsumedObservedVictimsForBlock({
          windowIndex: winIdx,
          targetBlock,
          consumedTxHashes,
        });

        const { pendingTxFromRpc } = await import("./runtime/backrun-victim-runtime.js");
        const victimRuntime = await productionRuntime.ensureBackrunRuntime({
          provider,
          rpcUrl,
          executorAddress: botvmAddress,
          ownerAddress: wallet.address,
          dryRun: true,
          evalBudgetMs,
          log: (line) => console.log(`[searcher/replay-live] observed-backrun ${redactSecrets(line, rpcUrl)}`),
        });

        try {
          const overlayHead = await victimRuntime.ready();
          await victimRuntime.settled();
          const evaluated: Array<Record<string, unknown>> = [];
          let missingRpcTxCount = 0;
          let bestSimGrossWei = 0n;
          let bestNetWei = 0n;

          for (const cand of unconsumedCandidates) {
            const txRes = await victimRuntime.rpc.postSingle({
              jsonrpc: "2.0",
              id: 1,
              method: "eth_getTransactionByHash",
              params: [cand.txHash],
            });
            if (txRes.error || !txRes.result || typeof txRes.result !== "object") {
              missingRpcTxCount++;
              continue;
            }
            const txEv = pendingTxFromRpc(txRes.result as Record<string, unknown>, cand.source);
            if (!txEv.to) continue;
            const waves: BackrunEvaluatedWave[] = [];
            const report = await victimRuntime.evaluate({
              tx: txEv,
              head: overlayHead,
              skipSenderNonceCheck: true,
              blockPrefixTxs: [],
              evalBudgetMs,
              onWaveReady: async (w) => {
                waves.push(w);
              },
            });
            const metrics = parseBackrunReplaySummary({ report, waves }, runDir);
            const gross = BigInt(metrics.bestSimGrossWei);
            const net = BigInt(metrics.bestSubmittedNetEvWei);
            if (gross > bestSimGrossWei) bestSimGrossWei = gross;
            if (net > bestNetWei) bestNetWei = net;
            evaluated.push({
              victimTxHash: cand.txHash,
              source: cand.source,
              firstSeenHeadBlock: cand.firstSeenHeadBlock,
              outcome: report.outcome,
              impactedEdges: report.impact?.triggeredEdgeIds.length ?? 0,
              waves: waves.length,
              bestGrossWeth: gross.toString(),
              bestCoarseGrossWei: metrics.bestCoarseGrossWei,
              finalSimSuccessCount: metrics.finalSimSuccessCount,
              bestNetProfitWei: net.toString(),
            });
          }

          const summary = {
            schema: "observed-victims-replay-summary/v1",
            replayProvenance,
            effectiveSelectorScope: singleEffectiveSelectorScope,
            recoverySummary: singleRecoverySummary,
            runDir,
            targetBlock,
            anchorBlock,
            hasOrderflowJournal: winIdx.headByBlock.has(targetBlock - 1),
            totalWindowRecords: winIdx.allRecords.length,
            unconsumedAdmittedCandidates: unconsumedCandidates.length,
            missingRpcTxCount,
            evaluatedCount: evaluated.length,
            bestSimGrossProfitWei: bestSimGrossWei.toString(),
            bestSubmittedNetEvWei: bestNetWei.toString(),
            victims: evaluated,
          };
          const summaryPath = join(logsDir, "observed-victims-replay-summary.json");
          await writeFile(summaryPath, serializeBigIntJson(summary, 2) + "\n", { mode: 0o600 });
          console.log(
            `[searcher/replay-live] ${serializeBigIntJson({
              phase: "finished",
              mode: "observed-victims",
              summaryPath,
              unconsumedAdmittedCandidates: unconsumedCandidates.length,
              evaluatedCount: evaluated.length,
              bestSimGrossProfitWei: bestSimGrossWei.toString(),
              bestSubmittedNetEvWei: bestNetWei.toString(),
            })}`,
          );
        } finally {
          await victimRuntime?.shutdown();
        }
        return;
      }

      let canonicalWarmStateDir = stateDir;
      if (isPrefixReplay) {
        canonicalWarmStateDir = join(runDir, "canonical-warm-state");
        await cp(stateDir, canonicalWarmStateDir, { recursive: true });
        revealPrefixBlock?.();
      }

      const stepsLogPath = join(logsDir, "replay-steps.jsonl");
      const allSubmissionsJsonlPath = join(logsDir, "dry-run-submissions.jsonl");
      await writeFile(allSubmissionsJsonlPath, "", { mode: 0o600 });

      const steps = [];
      const stepStart = isPrefixReplay ? targetBlock : targetBlock - 1;
      const stepEnd = isPrefixReplay ? targetBlock : throughBlock - 1;
      for (let sourceBlock = stepStart; sourceBlock <= stepEnd; sourceBlock++) {
        if (fatalReason) throw fatalReason;
        const step = await runtime.stepBlock(sourceBlock);
        steps.push(step);

        await appendFile(stepsLogPath, serializeBigIntJson(step) + "\n", { mode: 0o600 });
        const perTargetFile = join(logsDir, `target-${step.targetBlock}-submissions.json`);
        await writeFile(
          perTargetFile,
          serializeBigIntJson(step.recordedSubmissions, 2) + "\n",
          { mode: 0o600 },
        );
        for (const sub of step.recordedSubmissions) {
          await appendFile(allSubmissionsJsonlPath, serializeBigIntJson(sub) + "\n", {
            mode: 0o600,
          });
        }
        console.log(
          `[searcher/replay-live] ${serializeBigIntJson({
            phase: "step-complete",
            sourceBlock: step.sourceBlock,
            targetBlock: step.targetBlock,
            outcome: step.outcome,
            reason: step.reason,
            wallMs: step.wallMs,
            enumeratedOpportunities: step.enumeratedOpportunities,
            planned: step.planned,
            quotePositive: step.quotePositive,
            recordedCount: step.recordedSubmissions.length,
          })}`,
        );
      }

      const allRecorded = runtime.getRecordedDryRunSubmissions();
      const simMetrics = summarizeReplayEvents(process.env.SEARCHER_EVENTS_PATH!, allRecorded);
      const summary = {
        schema: "live-dryrun-replay-summary/v1",
        replayProvenance,
        effectiveSelectorScope: singleEffectiveSelectorScope,
        recoverySummary: singleRecoverySummary,
        runDir,
        dirs,
        canonicalWarmStateDir,
        targetBlock,
        throughBlock,
        prefixThroughIndex: prefixThroughIndex ?? null,
        prefixTxIndices: usedSparsePrefixIndices,
        prefixBlockHash: prefixBlockHash ?? null,
        anchorBlock,
        strictCutoff,
        botvmAddress: ethers.getAddress(botvmAddress),
        botvmOwner: wallet.address,
        profitMode,
        wethInput,
        ready: {
          inputPath: readyRef.inputPath,
          inputSha256: readyRef.inputSha256,
          fromBlock: readyRef.fromBlock,
          toBlock: readyRef.toBlock,
          cutoffHash: readyRef.cutoffHash,
          edgeRows: readyRef.edgeRows,
          fundingOffers: readyRef.fundingOffers,
        },
        warm: warmSummary,
        steps,
        totalRecordedSubmissions: allRecorded.length,
        bestSimGrossProfitWei: simMetrics.bestSimGrossProfitWei,
        bestSubmittedNetEvWei: simMetrics.bestSubmittedNetEvWei,
        simPositiveCount: simMetrics.simPositiveCount,
      };
      const summaryPath = join(logsDir, "replay-summary.json");
      await writeFile(summaryPath, serializeBigIntJson(summary, 2) + "\n", { mode: 0o600 });
      console.log(
        `[searcher/replay-live] ${serializeBigIntJson({
          phase: "finished",
          summaryPath,
          totalSteps: steps.length,
          totalRecordedSubmissions: allRecorded.length,
          bestSimGrossProfitWei: simMetrics.bestSimGrossProfitWei,
          bestSubmittedNetEvWei: simMetrics.bestSubmittedNetEvWei,
        })}`,
      );
    } catch (err) {
      process.exitCode = 1;
      const msg = err instanceof Error ? err.stack ?? err.message : String(err);
      const safeErr = new Error(redactSecrets(redactSecrets(msg, rpcUrl), upstreamRpcUrl));
      console.error(`[searcher/replay-live] fatal: ${safeErr.message}`);
      throw safeErr;
    } finally {
      shuttingDown = true;
      if (!runtimeAbort.signal.aborted) runtimeAbort.abort(new Error("replay finished"));
      const keepAlive = setInterval(() => {}, 60_000);
      try {
        closeHistoricalRpc?.();
        await productionRuntime?.shutdown();
        provider.destroy();
      } finally {
        clearInterval(keepAlive);
      }
    }
  });
  } finally {
    prefixMuxServer?.close();
    prefixMuxServer?.closeAllConnections?.();
    anvilState?.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[searcher/replay-live] fatal: ${redactSecrets(err instanceof Error ? err.stack ?? err.message : String(err))}`);
    process.exit(1);
  });
}
