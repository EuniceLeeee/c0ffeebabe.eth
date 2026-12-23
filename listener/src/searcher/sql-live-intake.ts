import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAddress, keccak256 } from "ethers";
import { loadBotVmRuntimeCode } from "../shared/executor/botvm-executor.js";
import { loadLiveSqlTables } from "./sql-live-tables.js";
import {
  loadVerifiedClaimBindingStoreSync,
  loadVerifiedClaimTouchBindingsTableSync,
  type ClaimBindingStoreDocument,
  type ClaimInstanceRow,
  type ClaimManifestDocument,
  type LoadedClaimTouchBindingsTable,
} from "./sql-claim-tables.js";
import {
  buildSqlEdgeLiveProducer,
  sqlSelectorModules,
  type SqlTrialGraphMetadata,
  type SqlTrialMarket,
} from "./sql-edge-live-producer.js";
import { isStateStreamStandbyEligibleEdge } from "./sql-pool-leg-resolver.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import { isCapableSqlSourceTemplateLeg, isEnabledSqlExecutionLeg } from "./sql-execution-selectors.js";
import type { SqlExtraPoolTouch } from "./strict-production-runtime-session.js";
import { loadVerifiedTouchBindingsTableSync, type LoadedTouchBindingsTable } from "./parquet-edge-touch-bindings.js";
import {
  validateReadyCompanionArtifactsContract,
  type ReadyCompanionContractValidationResult,
  type ReadyTableRegistrySpec,
} from "./production-startup-package.mjs";
import { resolveAcceptanceGateMode } from "./protocol-acceptance-guard-core.mjs";
import { computeTouchedEngineFingerprint } from "./venues/production-pool-log-scopes.js";
import { prepareSqlSourceStartupInputs } from "./sql-startup-price-input.js";
import { createSqlSelectedAuthority } from "./sql-live-selected-authority.js";
import { PinnedRethQuoteBackend } from "./pinned-reth-quote-backend.js";
import type { RethTransportScheduler } from "./reth-transport-scheduler.js";

type ExecutionIdentity = { executor: string; transactionOrigin: string };
type IntakeProvider = { send(method: string, params: unknown[]): Promise<unknown> };

export interface ContainedReadyPackagePaths {
  readonly readyRoot: string;
  readonly inputPath: string;
  readonly manifestPath: string;
  readonly edgeFilePath: string;
  readonly fundingPath: string;
  readonly claimManifestPath?: string;
  readonly claimFilePath?: string;
}

/**
 * Returns the active non-funding SQL edge keys allowed under the current process
 * activation (`isEnabledSqlExecutionLeg`, or `isCapableSqlSourceTemplateLeg` in
 * candidate acceptance mode). Used to isolate Live from un-admitted families'
 * verified touch bindings while sharing a single acceptance edge-touch-bindings table.
 */
export function collectActiveSqlTouchEdgeIds(
  edges: readonly SqlPriceEdge[],
  options?: { readonly admitCandidateSelectors?: boolean },
): Set<string> {
  const checkLeg = options?.admitCandidateSelectors
    ? isCapableSqlSourceTemplateLeg
    : isEnabledSqlExecutionLeg;
  const active = new Set<string>();
  for (const edge of edges) {
    const mod =
      sqlSelectorModules.get(edge.selector) ??
      sqlSelectorModules.get(edge.selector.toLowerCase());
    if (mod && mod.definition.domain !== "funding" && checkLeg(mod)) {
      active.add(edge.candidateInstanceKey);
    }
  }
  return active;
}

/**
 * Filters a loaded `edge-touch-bindings` table so only entries whose edge key
 * is in `allowedEdgeIds` remain visible to Live index builders and resolvers.
 */
export function scopeLoadedTouchBindingsToEdges(
  table: LoadedTouchBindingsTable,
  allowedEdgeIds: ReadonlySet<string>,
): LoadedTouchBindingsTable {
  const seenEdgeKeys = new Set<string>();
  for (const key of table.seenEdgeKeys) {
    if (allowedEdgeIds.has(key)) seenEdgeKeys.add(key);
  }
  const quarantinedEdgeKeys = new Set<string>();
  for (const key of table.quarantinedEdgeKeys) {
    if (allowedEdgeIds.has(key)) quarantinedEdgeKeys.add(key);
  }
  const sqlExtraPoolTouches = new Map<string, readonly SqlExtraPoolTouch[]>();
  for (const [key, touches] of table.sqlExtraPoolTouches) {
    if (allowedEdgeIds.has(key)) sqlExtraPoolTouches.set(key, touches);
  }
  const sqlExtraResourceKeys = new Map<string, readonly string[]>();
  for (const [key, keys] of table.sqlExtraResourceKeys) {
    if (allowedEdgeIds.has(key)) sqlExtraResourceKeys.set(key, keys);
  }
  const dynamicBindingChecks = new Map<
    string,
    readonly import("./parquet-edge-touch-bindings.js").DynamicTouchBindingCheck[]
  >();
  if (table.dynamicBindingChecks) {
    for (const [key, checks] of table.dynamicBindingChecks) {
      if (allowedEdgeIds.has(key)) dynamicBindingChecks.set(key, checks);
    }
  }
  return {
    header: table.header,
    sha256: table.sha256,
    seenEdgeKeys,
    quarantinedEdgeKeys,
    sqlExtraPoolTouches,
    sqlExtraResourceKeys,
    dynamicBindingChecks,
  };
}

/**
 * Enforce that `sql-live-input.json` and every file referenced inside it
 * (`swaps.manifest`, `manifest.edgeFile`, `funding.path`) resolve strictly
 * inside the current environment's `ready/` root (both lexically and after
 * symlink resolution via `realpathSync`), never falling back to another environment.
 */
export function assertReadyInputContainedInRoot(
  inputPath: string,
  readyRoot?: string,
): ContainedReadyPackagePaths {
  assert(typeof inputPath === "string" && inputPath.trim().length > 0, "missing Ready input path");
  const lexicalInput = resolve(inputPath);
  const lexicalRoot = resolve(
    readyRoot && readyRoot.trim().length > 0 ? readyRoot : dirname(lexicalInput),
  );
  assert(existsSync(lexicalRoot), `Ready root directory does not exist: ${lexicalRoot}`);
  const canonicalRoot = realpathSync(lexicalRoot);
  assert(statSync(canonicalRoot).isDirectory(), `Ready root is not a directory: ${lexicalRoot}`);

  const assertInside = (candidatePath: string, label: string): string => {
    const normalized = resolve(candidatePath);
    assert(
      normalized.startsWith(lexicalRoot + "/"),
      `Ready package ${label} escapes environment ready directory (${lexicalRoot}): ${candidatePath}`,
    );
    assert(existsSync(normalized), `Ready package ${label} does not exist: ${normalized}`);
    const real = realpathSync(normalized);
    assert(
      real.startsWith(canonicalRoot + "/"),
      `Ready package ${label} symlink escapes environment ready directory (${canonicalRoot}): ${candidatePath}`,
    );
    assert(statSync(real).isFile(), `Ready package ${label} is not a regular file: ${real}`);
    return real;
  };

  const realInput = assertInside(lexicalInput, "entry (sql-live-input.json)");
  const rawInput = JSON.parse(readFileSync(realInput, "utf8")) as Record<string, any>;
  const manifestRef = rawInput?.swaps?.manifest;
  const fundingRef = rawInput?.funding?.path;
  assert(
    typeof manifestRef === "string" && manifestRef.length > 0,
    "missing swaps.manifest in sql-live-input.json",
  );
  assert(
    typeof fundingRef === "string" && fundingRef.length > 0,
    "missing funding.path in sql-live-input.json",
  );

  const lexicalManifest = resolve(dirname(lexicalInput), manifestRef);
  const realManifest = assertInside(lexicalManifest, "swaps.manifest");
  const lexicalFunding = resolve(dirname(lexicalInput), fundingRef);
  const realFunding = assertInside(lexicalFunding, "funding.path");

  const rawManifest = JSON.parse(readFileSync(realManifest, "utf8")) as Record<string, any>;
  const edgeRef = rawManifest?.edgeFile;
  assert(
    typeof edgeRef === "string" && edgeRef.length > 0,
    "missing edgeFile in swap manifest",
  );
  const lexicalEdge = resolve(dirname(lexicalManifest), edgeRef);
  const realEdge = assertInside(lexicalEdge, "manifest.edgeFile");

  let realClaimManifest: string | undefined;
  let realClaimFile: string | undefined;
  if (rawInput?.format === "sql-live-input/v3") {
    const claimManifestRef = rawInput?.claims?.manifest;
    assert(
      typeof claimManifestRef === "string" && claimManifestRef.length > 0,
      "missing claims.manifest in sql-live-input/v3",
    );
    const lexicalClaimManifest = resolve(dirname(lexicalInput), claimManifestRef);
    realClaimManifest = assertInside(lexicalClaimManifest, "claims.manifest");
    const rawClaimManifest = JSON.parse(readFileSync(realClaimManifest, "utf8")) as Record<string, any>;
    const claimFileRef = rawClaimManifest?.claimFile;
    assert(
      typeof claimFileRef === "string" && claimFileRef.length > 0,
      "missing claimFile in claim manifest",
    );
    const lexicalClaimFile = resolve(dirname(lexicalClaimManifest), claimFileRef);
    realClaimFile = assertInside(lexicalClaimFile, "claimManifest.claimFile");
  }

  return Object.freeze({
    readyRoot: canonicalRoot,
    inputPath: realInput,
    manifestPath: realManifest,
    edgeFilePath: realEdge,
    fundingPath: realFunding,
    ...(realClaimManifest !== undefined ? { claimManifestPath: realClaimManifest } : {}),
    ...(realClaimFile !== undefined ? { claimFilePath: realClaimFile } : {}),
  });
}

export function assertRequiredReadyTablesForStartup(input: {
  readonly sqlInputPath: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly receiptPath?: string;
  readonly readyFormat?: string;
  readonly hasClaimSelectors?: boolean;
  readonly enforce?: boolean;
  readonly sourceEdgesSha256?: string;
  readonly anchorBlockHash?: string;
  readonly extraTableSpecs?: readonly Partial<ReadyTableRegistrySpec>[];
}): ReadyCompanionContractValidationResult {
  const env = input.env ?? process.env;
  const readyDir = dirname(resolve(input.sqlInputPath));
  const releaseDirCandidate = dirname(readyDir);
  const receiptPath =
    input.receiptPath?.trim() ||
    env.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH?.trim() ||
    undefined;
  return validateReadyCompanionArtifactsContract({
    readyDir,
    releaseDir: releaseDirCandidate,
    receiptPath,
    env,
    readyFormat: input.readyFormat ?? "sql-live-input/v2",
    hasClaimSelectors: Boolean(input.hasClaimSelectors),
    hostKind: "live",
    strict: Boolean(input.enforce),
    allowReadyManifestDigest: false,
    sourceEdgesSha256: input.sourceEdgesSha256 ?? null,
    anchorBlockHash: input.anchorBlockHash ?? null,
    extraTableSpecs: input.extraTableSpecs,
  });
}

export function resolveVerifiedTouchBindingsFromEnvOrReceipt(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly receiptPath?: string;
  readonly sqlInputPath?: string;
  readonly enforceTouchBindings?: boolean;
  readonly enforceSourceEdgesSha256?: string;
  readonly enforceEngineFingerprint?: string;
  readonly enforceAnchorBlockHash?: string;
  readonly requireAnchorBlockHash?: boolean;
  readonly logLoaded?: boolean;
  readonly sourceBlock?: number;
}): LoadedTouchBindingsTable | undefined {
  const env = options.env ?? process.env;
  const enforceTouchBindings = Boolean(options.enforceTouchBindings);
  let touchBindingsPath = env.SEARCHER_TOUCH_BINDINGS_PATH?.trim() || "";
  let touchBindingsSha256 = env.SEARCHER_TOUCH_BINDINGS_SHA256?.trim().toLowerCase() || "";
  let receiptAnchorBlockHash: string | undefined;
  const candidateReceipt = options.receiptPath?.trim() || env.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH?.trim() || "";
  if (candidateReceipt) {
    const receiptPath = resolve(candidateReceipt);
    if (existsSync(receiptPath)) {
      const receiptDoc = JSON.parse(readFileSync(receiptPath, "utf8")) as {
        tableAnchorBlockHash?: string;
        touchBindings?: { path?: string; sha256?: string };
      };
      if (
        typeof receiptDoc.tableAnchorBlockHash === "string" &&
        /^0x[a-f0-9]{64}$/i.test(receiptDoc.tableAnchorBlockHash)
      ) {
        receiptAnchorBlockHash = receiptDoc.tableAnchorBlockHash.toLowerCase();
      }
      if (
        !touchBindingsPath &&
        !touchBindingsSha256 &&
        typeof receiptDoc.touchBindings?.path === "string" &&
        typeof receiptDoc.touchBindings?.sha256 === "string"
      ) {
        const candidatePath = resolve(dirname(receiptPath), receiptDoc.touchBindings.path);
        if (existsSync(candidatePath) || enforceTouchBindings) {
          touchBindingsPath = candidatePath;
          touchBindingsSha256 = receiptDoc.touchBindings.sha256.toLowerCase();
        }
      }
    }
  }
  const candidateSqlInput = options.sqlInputPath?.trim() || env.SEARCHER_SQL_LIVE_INPUT_PATH?.trim() || "";
  // Sibling auto-discovery (self-computed SHA) is strictly limited to non-enforcing dry-run/replay/analysis.
  // In live / enforce mode the SHA must come from env or the sealed acceptance receipt.
  if (!enforceTouchBindings && !touchBindingsPath && !touchBindingsSha256 && candidateSqlInput) {
    const sqlInputDir = dirname(resolve(candidateSqlInput));
    const readyRootReal = env.SEARCHER_READY_ROOT?.trim()
      ? realpathSync(resolve(env.SEARCHER_READY_ROOT))
      : undefined;
    const candidateBindingsPaths = [
      join(sqlInputDir, "edge-touch-bindings.ndjson.gz"),
      ...(env.SEARCHER_READY_ROOT
        ? []
        : [join(dirname(sqlInputDir), "touch-bindings", "edge-touch-bindings.ndjson.gz")]),
    ];
    for (const candidateBindings of candidateBindingsPaths) {
      if (existsSync(candidateBindings) && statSync(candidateBindings).isFile()) {
        if (readyRootReal && !realpathSync(candidateBindings).startsWith(readyRootReal + "/")) {
          continue;
        }
        touchBindingsPath = candidateBindings;
        touchBindingsSha256 = createHash("sha256").update(readFileSync(candidateBindings)).digest("hex");
        break;
      }
    }
  }
  if (!enforceTouchBindings && !touchBindingsPath && !touchBindingsSha256) return undefined;
  assert(
    touchBindingsPath && /^[a-f0-9]{64}$/.test(touchBindingsSha256),
    "live / enforce mode requires verified SEARCHER_TOUCH_BINDINGS_PATH and SEARCHER_TOUCH_BINDINGS_SHA256 (or receipt touchBindings)",
  );
  const effectiveAnchorBlockHash = options.enforceAnchorBlockHash ?? receiptAnchorBlockHash;
  const touchBindings = loadVerifiedTouchBindingsTableSync(
    touchBindingsPath,
    touchBindingsSha256,
    {
      ...(options.enforceSourceEdgesSha256 ? { enforceSourceEdgesSha256: options.enforceSourceEdgesSha256 } : {}),
      ...(options.enforceEngineFingerprint ? { enforceEngineFingerprint: options.enforceEngineFingerprint } : {}),
      ...(effectiveAnchorBlockHash ? { enforceAnchorBlockHash: effectiveAnchorBlockHash } : {}),
      ...(options.requireAnchorBlockHash ? { requireAnchorBlockHash: true } : {}),
      enforceChainId: 1,
    },
  );
  if (options.logLoaded) {
    console.log("[searcher/sql-touch-bindings] " + JSON.stringify({
      ...(options.sourceBlock === undefined ? {} : { sourceBlock: options.sourceBlock }),
      sha256: touchBindings.sha256,
      rowCount: touchBindings.header.rowCount,
      boundEdges: touchBindings.header.boundEdgeCount,
      totalExtraTouches: touchBindings.header.totalExtraTouches,
      totalExtraResourceKeys: touchBindings.header.totalExtraResourceKeys,
    }));
  }
  return touchBindings;
}

export function resolveVerifiedClaimBindingsFromEnvOrReceipt(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly receiptPath?: string;
  readonly sqlInputPath?: string;
  readonly enforceClaimArtifacts?: boolean;
  readonly enforceSourceClaimsSha256?: string;
  readonly enforceAnchorBlockHash?: string;
}): { readonly doc: ClaimBindingStoreDocument; readonly sha256: string } | undefined {
  const env = options.env ?? process.env;
  const enforce = Boolean(options.enforceClaimArtifacts);
  let bindingsPath = env.SEARCHER_CLAIM_BINDINGS_PATH?.trim() || "";
  let bindingsSha256 = env.SEARCHER_CLAIM_BINDINGS_SHA256?.trim().toLowerCase() || "";
  let receiptAnchorBlockHash: string | undefined;
  const candidateReceipt = options.receiptPath?.trim() || env.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH?.trim() || "";
  if (candidateReceipt) {
    const receiptPath = resolve(candidateReceipt);
    if (existsSync(receiptPath)) {
      const receiptDoc = JSON.parse(readFileSync(receiptPath, "utf8")) as {
        tableAnchorBlockHash?: string;
        claimBindings?: { path?: string; sha256?: string };
      };
      if (
        typeof receiptDoc.tableAnchorBlockHash === "string" &&
        /^0x[a-f0-9]{64}$/i.test(receiptDoc.tableAnchorBlockHash)
      ) {
        receiptAnchorBlockHash = receiptDoc.tableAnchorBlockHash.toLowerCase();
      }
      if (
        !bindingsPath &&
        !bindingsSha256 &&
        typeof receiptDoc.claimBindings?.path === "string" &&
        typeof receiptDoc.claimBindings?.sha256 === "string"
      ) {
        const candidatePath = resolve(dirname(receiptPath), receiptDoc.claimBindings.path);
        if (existsSync(candidatePath) || enforce) {
          bindingsPath = candidatePath;
          bindingsSha256 = receiptDoc.claimBindings.sha256.toLowerCase();
        }
      }
    }
  }
  const candidateSqlInput = options.sqlInputPath?.trim() || env.SEARCHER_SQL_LIVE_INPUT_PATH?.trim() || "";
  if (!enforce && !bindingsPath && !bindingsSha256 && candidateSqlInput) {
    const sqlInputDir = dirname(resolve(candidateSqlInput));
    const readyRootReal = env.SEARCHER_READY_ROOT?.trim()
      ? realpathSync(resolve(env.SEARCHER_READY_ROOT))
      : undefined;
    const candidates = [
      join(sqlInputDir, "claim-bindings.json"),
      ...(env.SEARCHER_READY_ROOT
        ? []
        : [
            join(dirname(sqlInputDir), "acceptance", "claim-bindings.json"),
            join(dirname(sqlInputDir), "claim-bindings", "claim-bindings.json"),
          ]),
    ];
    for (const c of candidates) {
      if (existsSync(c) && statSync(c).isFile()) {
        if (readyRootReal && !realpathSync(c).startsWith(readyRootReal + "/")) {
          continue;
        }
        bindingsPath = c;
        bindingsSha256 = createHash("sha256").update(readFileSync(c)).digest("hex");
        break;
      }
    }
  }
  if (!enforce && !bindingsPath && !bindingsSha256) return undefined;
  assert(
    bindingsPath && /^[a-f0-9]{64}$/.test(bindingsSha256),
    "claim enforce mode requires verified claim-bindings.json path and SHA-256 (from env or acceptance receipt)",
  );
  const effectiveAnchorBlockHash = options.enforceAnchorBlockHash ?? receiptAnchorBlockHash;
  return loadVerifiedClaimBindingStoreSync(bindingsPath, bindingsSha256, {
    ...(options.enforceSourceClaimsSha256 ? { enforceSourceClaimsSha256: options.enforceSourceClaimsSha256 } : {}),
    ...(effectiveAnchorBlockHash ? { enforceAnchorBlockHash: effectiveAnchorBlockHash } : {}),
  });
}

export function resolveVerifiedClaimTouchBindingsFromEnvOrReceipt(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly receiptPath?: string;
  readonly sqlInputPath?: string;
  readonly enforceClaimArtifacts?: boolean;
  readonly enforceSourceClaimsSha256?: string;
  readonly enforceSourceClaimBindingsSha256?: string;
  readonly enforceEngineFingerprint?: string;
  readonly enforceAnchorBlockHash?: string;
  readonly requireAnchorBlockHash?: boolean;
}): LoadedClaimTouchBindingsTable | undefined {
  const env = options.env ?? process.env;
  const enforce = Boolean(options.enforceClaimArtifacts);
  let touchPath = env.SEARCHER_CLAIM_TOUCH_BINDINGS_PATH?.trim() || "";
  let touchSha256 = env.SEARCHER_CLAIM_TOUCH_BINDINGS_SHA256?.trim().toLowerCase() || "";
  let receiptAnchorBlockHash: string | undefined;
  const candidateReceipt = options.receiptPath?.trim() || env.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH?.trim() || "";
  if (candidateReceipt) {
    const receiptPath = resolve(candidateReceipt);
    if (existsSync(receiptPath)) {
      const receiptDoc = JSON.parse(readFileSync(receiptPath, "utf8")) as {
        tableAnchorBlockHash?: string;
        claimTouchBindings?: { path?: string; sha256?: string };
      };
      if (
        typeof receiptDoc.tableAnchorBlockHash === "string" &&
        /^0x[a-f0-9]{64}$/i.test(receiptDoc.tableAnchorBlockHash)
      ) {
        receiptAnchorBlockHash = receiptDoc.tableAnchorBlockHash.toLowerCase();
      }
      if (
        !touchPath &&
        !touchSha256 &&
        typeof receiptDoc.claimTouchBindings?.path === "string" &&
        typeof receiptDoc.claimTouchBindings?.sha256 === "string"
      ) {
        const candidatePath = resolve(dirname(receiptPath), receiptDoc.claimTouchBindings.path);
        if (existsSync(candidatePath) || enforce) {
          touchPath = candidatePath;
          touchSha256 = receiptDoc.claimTouchBindings.sha256.toLowerCase();
        }
      }
    }
  }
  const candidateSqlInput = options.sqlInputPath?.trim() || env.SEARCHER_SQL_LIVE_INPUT_PATH?.trim() || "";
  if (!enforce && !touchPath && !touchSha256 && candidateSqlInput) {
    const sqlInputDir = dirname(resolve(candidateSqlInput));
    const readyRootReal = env.SEARCHER_READY_ROOT?.trim()
      ? realpathSync(resolve(env.SEARCHER_READY_ROOT))
      : undefined;
    const candidates = [
      join(sqlInputDir, "claim-touch-bindings.ndjson.gz"),
      ...(env.SEARCHER_READY_ROOT
        ? []
        : [
            join(dirname(sqlInputDir), "touch-bindings", "claim-touch-bindings.ndjson.gz"),
            join(dirname(sqlInputDir), "acceptance", "tables", "touch-bindings", "claim-touch-bindings.ndjson.gz"),
          ]),
    ];
    for (const c of candidates) {
      if (existsSync(c) && statSync(c).isFile()) {
        if (readyRootReal && !realpathSync(c).startsWith(readyRootReal + "/")) {
          continue;
        }
        touchPath = c;
        touchSha256 = createHash("sha256").update(readFileSync(c)).digest("hex");
        break;
      }
    }
  }
  if (!enforce && !touchPath && !touchSha256) return undefined;
  assert(
    touchPath && /^[a-f0-9]{64}$/.test(touchSha256),
    "claim enforce mode requires verified claim-touch-bindings.ndjson.gz path and SHA-256 (from env or acceptance receipt)",
  );
  const effectiveAnchorBlockHash = options.enforceAnchorBlockHash ?? receiptAnchorBlockHash;
  return loadVerifiedClaimTouchBindingsTableSync(touchPath, touchSha256, {
    ...(options.enforceSourceClaimsSha256 ? { enforceSourceClaimsSha256: options.enforceSourceClaimsSha256 } : {}),
    ...(options.enforceSourceClaimBindingsSha256
      ? { enforceSourceClaimBindingsSha256: options.enforceSourceClaimBindingsSha256 }
      : {}),
    ...(options.enforceEngineFingerprint ? { enforceEngineFingerprint: options.enforceEngineFingerprint } : {}),
    ...(effectiveAnchorBlockHash ? { enforceAnchorBlockHash: effectiveAnchorBlockHash } : {}),
    ...(options.requireAnchorBlockHash ? { requireAnchorBlockHash: true } : {}),
    enforceChainId: 1,
  });
}

/** SQL supplies candidate topology. Pool identity is independently checked only
 * when forward pricing actually reaches a leg; each selector owns one template. */
export async function initializeSqlLiveProducer(input: {
  env: NodeJS.ProcessEnv; provider: IntakeProvider; executionIdentity: ExecutionIdentity;
  currentHead: number; expectedHeadHash: string; rpcUrl: string; scheduler?: RethTransportScheduler;
  signal: AbortSignal; configuredRuntimeCode?: string;
  /** Optional environment `ready/` root directory; defaults to `env.SEARCHER_READY_ROOT` or `dirname(SEARCHER_SQL_LIVE_INPUT_PATH)`. */
  readyRoot?: string;
  /** Non-submitting historical dry-run only: allow Ready discovery window cutoff after historical anchor while still verifying canonical cutoff & source hashes. */
  allowDiscoveryWindowAfterAnchor?: boolean;
  /** Non-submitting dry-run acceptance only: admit adapted candidate selectors regardless of static production activation. */
  admitCandidateSelectors?: boolean;
}) {
  const { env, provider, executionIdentity, signal, scheduler } = input;
  const path = env.SEARCHER_SQL_LIVE_INPUT_PATH, digest = env.SEARCHER_SQL_LIVE_INPUT_SHA256;
  assert(path && digest, "live requires SEARCHER_SQL_LIVE_INPUT_PATH and SEARCHER_SQL_LIVE_INPUT_SHA256 (swap and funding tables)");
  signal.throwIfAborted();
  assertReadyInputContainedInRoot(path, input.readyRoot ?? env.SEARCHER_READY_ROOT);
  const {
    format: readyFormat,
    manifest,
    edges,
    fundingAssets,
    fundingTableSha256,
    claimManifest,
    claimInstances,
    claimTableSha256,
  } = await loadLiveSqlTables(path, digest);
  assert(Number.isSafeInteger(input.currentHead) && input.currentHead >= 0, "invalid startup source");
  if (input.allowDiscoveryWindowAfterAnchor) {
    assert(
      env.SEARCHER_DRY_RUN === "1" && env.SEARCHER_BLOCKSCAN_SUBMIT !== "1" && env.SEARCHER_SUBMIT !== "1",
      "SQL future-window override is non-submitting dry-run only",
    );
  } else {
    assert(input.currentHead >= manifest.toBlock, "SQL discovery window is ahead of the startup source");
  }
  if (input.admitCandidateSelectors) {
    assert(
      env.SEARCHER_DRY_RUN === "1" && env.SEARCHER_BLOCKSCAN_SUBMIT !== "1" && env.SEARCHER_SUBMIT !== "1",
      "SQL candidate selector admission is non-submitting dry-run only",
    );
  }
  assert(/^0x[a-f0-9]{64}$/.test(input.expectedHeadHash), "invalid startup source hash");
  assert(scheduler && input.rpcUrl, "SQL input requires the shared production RPC transport");
  const source = Object.freeze({ number: input.currentHead, hash: input.expectedHeadHash, generation: input.currentHead });
  async function checkHeight(n: number, expected: string) {
    signal.throwIfAborted();
    const tag = "0x" + n.toString(16);
    let b = await provider.send("eth_getBlockByNumber", [tag, false]) as { number?: string; hash?: string } | null;
    if (!b) {
      b = await provider.send("eth_getHeaderByNumber", [tag]).catch(() => null) as { number?: string; hash?: string } | null;
    }
    assert(b?.number === tag && b.hash?.toLowerCase() === expected, "SQL discovery or runtime binding source is not canonical at " + n);
  }
  async function checkSources() {
    if (source.number === manifest.toBlock) assert.equal(source.hash, manifest.cutoffHash, "SQL discovery hash differs at startup source");
    else await checkHeight(manifest.toBlock, manifest.cutoffHash);
    await checkHeight(source.number, source.hash);
    signal.throwIfAborted();
  }
  assert.equal(await provider.send("eth_chainId", []), "0x1", "SQL input is for Ethereum mainnet");
  await checkSources();
  assert.notEqual(getAddress(executionIdentity.executor), getAddress(executionIdentity.transactionOrigin), "SQL execution actors must be distinct");
  if (input.configuredRuntimeCode !== undefined) {
    assert(env.SEARCHER_DRY_RUN === "1" && env.SEARCHER_BLOCKSCAN_SUBMIT !== "1" && env.SEARCHER_SUBMIT !== "1", "SQL executor override is dry-run only");
  }
  const expectedCode = loadBotVmRuntimeCode(executionIdentity.transactionOrigin).keccak256;
  const batchSize = 32, capacity = scheduler.snapshot().capacity;
  const backend = new PinnedRethQuoteBackend(input.rpcUrl, source.hash, {
    transportScheduler: scheduler, transportLane: "producer-bulk",
    maxBatchSize: batchSize, maxConcurrentBatches: capacity, retryRpcThrottle: true, allowSingleCallFallback: false, signal, scopeLabel: "SQL live binding",
  });
  const readCode = (to: string) => { signal.throwIfAborted(); return backend.getCode(to); };
  try {
    const code = input.configuredRuntimeCode ?? await readCode(executionIdentity.executor);
    assert(typeof code === "string" && code !== "0x" && keccak256(code) === expectedCode, "SQL executor runtime differs from its owner-bound executable");
    const { trials, markets, materialized, unavailable } = await prepareSqlSourceStartupInputs({
      edges, source, ...executionIdentity, signal, concurrency: capacity * batchSize,
      ...(input.admitCandidateSelectors ? { admitCandidateSelectors: true } : {}),
      report: counts => console.log("[searcher/sql-source-index] " + JSON.stringify({
        sourceBlock: source.number, rows: edges.length,
        processed: counts.processed, candidateDirections: counts.locallyEncodable, unavailable: counts.unavailable, identityReads: 0,
      })),
    });
    if (env.SEARCHER_ACCEPTANCE_SKIP_CANONICAL_FENCE !== "1") {
      await checkSources();
    }
    const enforceTouchBindings =
      env.SEARCHER_PROTOCOL_ACCEPTANCE_ENFORCEMENT === "enforce" ||
      (env.SEARCHER_DRY_RUN !== "1" && (env.SEARCHER_SUBMIT === "1" || env.SEARCHER_BLOCKSCAN_SUBMIT === "1"));
    const advisoryStaleness =
      env.SEARCHER_PROTOCOL_ACCEPTANCE_STALENESS_MODE === "advisory" ||
      resolveAcceptanceGateMode(undefined, env) === "advisory";
    const activeTouchEngineFingerprint = computeTouchedEngineFingerprint();
    const hasActiveClaimTable = Boolean(claimTableSha256 && (claimInstances?.length ?? 0) > 0);
    if (enforceTouchBindings) {
      assertRequiredReadyTablesForStartup({
        sqlInputPath: path,
        env,
        readyFormat,
        hasClaimSelectors: hasActiveClaimTable,
        enforce: true,
        sourceEdgesSha256: manifest.edgeSha256,
      });
    }
    // Discovery window cutoff (`manifest.cutoffHash`) is already verified at `manifest.toBlock` by `checkSources()`.
    // Companion Touch / Claim proof tables are anchored at the acceptance pricing block (`receipt.tableAnchorBlockHash`),
    // which may legitimately be newer than `manifest.toBlock`.
    const rawTouchBindings = resolveVerifiedTouchBindingsFromEnvOrReceipt({
      env,
      sqlInputPath: path,
      enforceTouchBindings,
      enforceSourceEdgesSha256: manifest.edgeSha256,
      ...(enforceTouchBindings && !advisoryStaleness
        ? { enforceEngineFingerprint: activeTouchEngineFingerprint }
        : {}),
      logLoaded: true,
      sourceBlock: source.number,
    });
    if (
      advisoryStaleness &&
      rawTouchBindings &&
      rawTouchBindings.header.engineFingerprint.toLowerCase() !== activeTouchEngineFingerprint.toLowerCase()
    ) {
      console.warn(
        "[searcher/protocol-acceptance-reminder] " +
          JSON.stringify({
            stalenessMode: "advisory",
            artifact: "edge-touch-bindings",
            tableEngineFingerprint: rawTouchBindings.header.engineFingerprint,
            activeEngineFingerprint: activeTouchEngineFingerprint,
          }),
      );
    }
    const touchBindings = rawTouchBindings
      ? scopeLoadedTouchBindingsToEdges(
          rawTouchBindings,
          collectActiveSqlTouchEdgeIds(edges, {
            admitCandidateSelectors: input.admitCandidateSelectors,
          }),
        )
      : undefined;
    let effectiveMaterialized = materialized;
    let effectiveUnavailable = unavailable;
    const stateStreamStandbyMarkets = new Map<string, SqlTrialMarket>();
    const retainedUnavailableMarkets = new Map<string, SqlTrialGraphMetadata>();
    if (touchBindings && touchBindings.quarantinedEdgeKeys.size > 0) {
      const edgesByKey = new Map(edges.map((e) => [e.candidateInstanceKey, e]));
      const unavailableSet = new Set(unavailable.map((u) => u.sqlEdgeKey));
      const nextUnavailable = [...unavailable];
      let quarantinedActive = 0;
      for (const qId of touchBindings.quarantinedEdgeKeys) {
        const prevMarket = markets.get(qId);
        const hadMarket = markets.delete(qId);
        if (hadMarket) (trials.ids as Set<string>).delete(qId);
        const sqlEdge = edgesByKey.get(qId);
        if (!unavailableSet.has(qId) && sqlEdge) {
          unavailableSet.add(qId);
          nextUnavailable.push({ sqlEdgeKey: qId, reason: "gate4-untrackable-silent-state" });
          quarantinedActive += 1;
        }
        // Double-defense State-Stream Overlay Standby: retain quarantined conversion legs
        // strictly as dormant topology/execution standby (OUT of trials/static BlockScan,
        // still recorded in `unavailable` as `gate4-untrackable-silent-state`, revivable ONLY
        // when an active State-Stream frame explicitly feeds their pool in `pricedAddresses`).
        if (
          prevMarket &&
          sqlEdge &&
          isStateStreamStandbyEligibleEdge(sqlEdge, {
            admitCandidateSelectors: input.admitCandidateSelectors,
          })
        ) {
          stateStreamStandbyMarkets.set(qId, prevMarket);
          retainedUnavailableMarkets.set(qId, prevMarket.graph);
        }
      }
      if (quarantinedActive > 0) {
        effectiveMaterialized = materialized.filter((m) => !touchBindings!.quarantinedEdgeKeys.has(m.sqlEdgeKey));
        effectiveUnavailable = nextUnavailable;
      }
    }
    const stateStreamStandbyEdgeKeys: ReadonlySet<string> = new Set(stateStreamStandbyMarkets.keys());
    const authorityMarkets =
      stateStreamStandbyMarkets.size > 0
        ? new Map<string, SqlTrialMarket>([...markets, ...stateStreamStandbyMarkets])
        : markets;
    const producer = buildSqlEdgeLiveProducer({
      source, edges, swapTableSha256: manifest.edgeSha256, fundingAssets, fundingTableSha256,
      currentHead: source.number, materialized: effectiveMaterialized, unavailable: effectiveUnavailable, trialMarkets: markets,
      ...(retainedUnavailableMarkets.size > 0
        ? { retainedUnavailableMarkets, quarantinedStandbyEdgeKeys: stateStreamStandbyEdgeKeys }
        : {}),
      ...(touchBindings ? { touchBindings, enforceTouchBindingsContainment: enforceTouchBindings } : {}),
      ...(input.admitCandidateSelectors ? { admitCandidateSelectors: true } : {}),
    });
    const selectedAuthority = createSqlSelectedAuthority({
      edges, swapTableSha256: manifest.edgeSha256, fundingAssets, fundingTableSha256,
      executionIdentity, rpcUrl: input.rpcUrl, scheduler, signal, candidateMarkets: authorityMarkets,
      ...(stateStreamStandbyEdgeKeys.size > 0 ? { standbyOnlyEdgeKeys: stateStreamStandbyEdgeKeys } : {}),
      ...(touchBindings ? { touchBindings, enforceTouchBindingsContainment: enforceTouchBindings } : {}),
      ...(input.admitCandidateSelectors ? { admitCandidateSelectors: true } : {}),
    });
    const keysByReason = new Map<string, string[]>();
    for (const { sqlEdgeKey, reason } of effectiveUnavailable) {
      const keys = keysByReason.get(reason) ?? []; keys.push(sqlEdgeKey); keysByReason.set(reason, keys);
    }
    for (const [reason, keys] of keysByReason) for (let i = 0; i < keys.length; i += 32) {
      console.log("[searcher/sql-leg-disposition] " + JSON.stringify({ sourceBlock: source.number, reason, sqlEdgeKeys: keys.slice(i, i + 32) }));
    }
    console.log("[searcher/sql-startup-intake] " + JSON.stringify({
      sourceBlock: source.number, rows: edges.length,
      sourceBound: effectiveMaterialized.length, candidateDirections: markets.size, unavailable: effectiveUnavailable.length,
      stateStreamStandby: stateStreamStandbyEdgeKeys.size,
      identityMode: "source-lazy-on-quote",
    }));
    const directStateFundingHolders = new Set<string>();
    for (const entry of fundingAssets) {
      const selector = entry.binding?.selector?.toLowerCase();
      if (!selector) continue;
      const mod = sqlSelectorModules.get(selector);
      const directState = mod && mod.definition.domain === "funding" ? mod.definition.funding.directState : undefined;
      if (directState?.watch === "pool-touch" && directState.pool === "$provider" && entry.binding?.provider) {
        directStateFundingHolders.add(getAddress(entry.binding.provider).toLowerCase());
      }
    }
    const claimBindingsLoaded = claimTableSha256
      ? resolveVerifiedClaimBindingsFromEnvOrReceipt({
          env,
          sqlInputPath: path,
          enforceClaimArtifacts: enforceTouchBindings && hasActiveClaimTable,
          enforceSourceClaimsSha256: claimTableSha256,
        })
      : undefined;
    const claimTouchBindingsLoaded = claimTableSha256
      ? resolveVerifiedClaimTouchBindingsFromEnvOrReceipt({
          env,
          sqlInputPath: path,
          enforceClaimArtifacts: enforceTouchBindings && hasActiveClaimTable,
          enforceSourceClaimsSha256: claimTableSha256,
          ...(claimBindingsLoaded
            ? {
                enforceSourceClaimBindingsSha256: claimBindingsLoaded.sha256,
                enforceAnchorBlockHash: claimBindingsLoaded.doc.anchorBlockHash,
              }
            : {}),
          ...(enforceTouchBindings && !advisoryStaleness
            ? { enforceEngineFingerprint: activeTouchEngineFingerprint }
            : {}),
        })
      : undefined;
    if (
      advisoryStaleness &&
      claimTouchBindingsLoaded &&
      claimTouchBindingsLoaded.header.engineFingerprint.toLowerCase() !== activeTouchEngineFingerprint.toLowerCase()
    ) {
      console.warn(
        "[searcher/protocol-acceptance-reminder] " +
          JSON.stringify({
            stalenessMode: "advisory",
            artifact: "claim-touch-bindings",
            tableEngineFingerprint: claimTouchBindingsLoaded.header.engineFingerprint,
            activeEngineFingerprint: activeTouchEngineFingerprint,
          }),
      );
    }
    return {
      ...producer,
      ...(touchBindings ? { touchBindings } : {}),
      sqlEdges: edges,
      fundingAssets,
      claimInstances: claimInstances as readonly ClaimInstanceRow[],
      ...(claimManifest ? { claimManifest: claimManifest as ClaimManifestDocument } : {}),
      ...(claimTableSha256 ? { claimTableSha256 } : {}),
      ...(claimBindingsLoaded ? { claimBindings: claimBindingsLoaded.doc, claimBindingsSha256: claimBindingsLoaded.sha256 } : {}),
      ...(claimTouchBindingsLoaded ? { claimTouchBindings: claimTouchBindingsLoaded } : {}),
      readyMeta: Object.freeze({
        readyDir: dirname(realpathSync(resolve(path))),
        readyFromBlock: manifest.fromBlock,
        readyToBlock: manifest.toBlock,
      }),
      unavailable: effectiveUnavailable,
      stateStreamStandbyEdgeKeys,
      trials,
      selectedAuthority,
      directStateFundingHolders: directStateFundingHolders as ReadonlySet<string>,
      inputSummary: Object.freeze({
        rows: edges.length,
        boundDirections: effectiveMaterialized.length,
        trialDirections: markets.size,
        unavailableDirections: effectiveUnavailable.length,
        identityReads: 0,
        privateRecipes: 0,
        fundingOffers: fundingAssets.length,
      }),
    };
  } finally { await backend.closeAndDrain(); }
}
