import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { deserialize } from "node:v8";
import { gunzipSync } from "node:zlib";
import {
  ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
  assertProtocolAcceptanceLaunchReady,
  DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  discoverAdaptedSelectorFamilies,
  readAcceptanceReceipt,
  resolveAcceptanceLayout,
} from "./protocol-acceptance-guard-core.mjs";

export const PRODUCTION_CHAIN_ID = 1;
export const PRODUCTION_BOTVM_OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
export const PRODUCTION_BOTVM_ADDRESS = "0xfF09D458a414F624Ad2B9D6277e8b5f0AcB0d4aB";
export const PRODUCTION_BOTVM_CODE_HASH =
  "0xe7d9e70e7d8097494e1b691af47fa108b9cf8494ac8840552a4207a9fc075ce3";
export const PRODUCTION_BOTVM_DEPLOY_TX_HASH =
  "0xaf0e59078e8b7b16663008ca63aa4e9489acf35e99e8dbe30b5ad142854e0f7e";
export const PRODUCTION_BOTVM_DEPLOY_BLOCK = 26_591_250;
export const PRODUCTION_BOTVM_RUNTIME_BYTES = 24_553;
export const PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX = "424f54564d563210";
export const PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX = "424f54564d563312";

export const PRODUCTION_MAX_WALLET_ETH = "0.2";
export const PRODUCTION_MAX_BLOCKS = 3_000;
export const PRODUCTION_LIVE_CONTINUATION_DIR = "/opt/mev-cloud/manual-live/price-continuation";
export const PRODUCTION_DEFAULT_PROFIT_MODE = "positive-ev";
export const PRODUCTION_DEFAULT_WETH_INPUT = "0.02";
export const PRODUCTION_REFERENCE_WETH_INPUT_WEI = "20000000000000000";
export const PRODUCTION_STARTUP_PREWARM_BUDGET_MS = 90 * 60_000;
export const PRODUCTION_WALL_CLOCK_BUDGET_MS = 12 * 60 * 60_000;
export const PRODUCTION_FORMAL_RUNTIME_BUDGET_MS =
  PRODUCTION_WALL_CLOCK_BUDGET_MS - PRODUCTION_STARTUP_PREWARM_BUDGET_MS;
export const PRODUCTION_IDLE_PROGRESS_BUDGET_MS = 45 * 60_000;

export const PRODUCTION_SQL_RUNTIME_INPUT_FILES = Object.freeze([
  "candidate-instances.ndjson.gz",
  "fixed-edge-manifest.json",
  "funding.json",
  "sql-live-input.json",
]);

export const PRODUCTION_SQL_CLAIM_RUNTIME_INPUT_FILES = Object.freeze([
  "claim-instances.ndjson.gz",
  "claim-manifest.json",
]);

/**
 * Single canonical Release / Ready artifact layout contract shared by:
 *   1. Release packager (`scripts/package-manual-live-release.mjs`)
 *   2. Read-only snapshot exporter parity check (`scripts/export-live-readonly-snapshot.mjs`)
 *   3. `--live-run` Ready stager (`listener/src/searcher/live-run-victim-selector.ts`)
 *   4. Isolated Ready importer (`listener/src/searcher/runtime/sql-ready-builder.ts`)
 *   5. Historical replay loader (`listener/src/searcher/live-dryrun-replay-cli.ts`)
 */
export const PRODUCTION_RELEASE_ARTIFACT_SPECS = Object.freeze({
  runtimeInputDirRel: "runtime-input",
  acceptanceDirRel: "acceptance",
  touchBindingsFileName: "edge-touch-bindings.ndjson.gz",
  claimTouchBindingsFileName: "claim-touch-bindings.ndjson.gz",
  claimBindingsFileName: "claim-bindings.json",
  acceptanceReceiptFileName: "protocol-acceptance-receipt.json",
  companionArtifacts: Object.freeze([
    Object.freeze({
      id: "edgeTouchBindings",
      readyFileName: "edge-touch-bindings.ndjson.gz",
      releaseRelPath: "acceptance/tables/touch-bindings/edge-touch-bindings.ndjson.gz",
      acceptanceRelPath: "tables/touch-bindings/edge-touch-bindings.ndjson.gz",
      receiptField: "touchBindings",
      requiredWhenDeclaredInReceipt: true,
    }),
    Object.freeze({
      id: "claimTouchBindings",
      readyFileName: "claim-touch-bindings.ndjson.gz",
      releaseRelPath: "acceptance/tables/touch-bindings/claim-touch-bindings.ndjson.gz",
      acceptanceRelPath: "tables/touch-bindings/claim-touch-bindings.ndjson.gz",
      receiptField: "claimTouchBindings",
      requiredWhenDeclaredInReceipt: true,
    }),
    Object.freeze({
      id: "claimBindings",
      readyFileName: "claim-bindings.json",
      releaseRelPath: "acceptance/claim-bindings.json",
      acceptanceRelPath: "claim-bindings.json",
      receiptField: "claimBindings",
      requiredWhenDeclaredInReceipt: false,
    }),
    Object.freeze({
      id: "acceptanceReceipt",
      readyFileName: "protocol-acceptance-receipt.json",
      releaseRelPath: "acceptance/protocol-acceptance-receipt.json",
      acceptanceRelPath: "protocol-acceptance-receipt.json",
      receiptField: null,
      requiredWhenDeclaredInReceipt: false,
    }),
  ]),
});

export const PRODUCTION_READY_ARTIFACTS_MANIFEST_FILE = "ready-artifacts-manifest.json";

/**
 * Canonical registry of Ready companion tables determined by Ready format,
 * enabled domains/capabilities, and host kind across generation, import,
 * startup validation, and cache invalidation.
 */
export const PRODUCTION_READY_TABLE_REGISTRY = Object.freeze([
  Object.freeze({
    id: "edgeTouchBindings",
    readyFileName: "edge-touch-bindings.ndjson.gz",
    releaseRelPath: "acceptance/tables/touch-bindings/edge-touch-bindings.ndjson.gz",
    acceptanceRelPath: "tables/touch-bindings/edge-touch-bindings.ndjson.gz",
    receiptField: "touchBindings",
    envPathKey: "SEARCHER_TOUCH_BINDINGS_PATH",
    envSha256Key: "SEARCHER_TOUCH_BINDINGS_SHA256",
    schemaVersion: 2,
    appliesToReadyFormats: Object.freeze(["sql-live-input/v2", "sql-live-input/v3"]),
    requiresClaim: false,
    required: true,
  }),
  Object.freeze({
    id: "claimBindings",
    readyFileName: "claim-bindings.json",
    releaseRelPath: "acceptance/claim-bindings.json",
    acceptanceRelPath: "claim-bindings.json",
    receiptField: "claimBindings",
    envPathKey: "SEARCHER_CLAIM_BINDINGS_PATH",
    envSha256Key: "SEARCHER_CLAIM_BINDINGS_SHA256",
    schemaVersion: 1,
    appliesToReadyFormats: Object.freeze(["sql-live-input/v3"]),
    requiresClaim: true,
    required: true,
  }),
  Object.freeze({
    id: "claimTouchBindings",
    readyFileName: "claim-touch-bindings.ndjson.gz",
    releaseRelPath: "acceptance/tables/touch-bindings/claim-touch-bindings.ndjson.gz",
    acceptanceRelPath: "tables/touch-bindings/claim-touch-bindings.ndjson.gz",
    receiptField: "claimTouchBindings",
    envPathKey: "SEARCHER_CLAIM_TOUCH_BINDINGS_PATH",
    envSha256Key: "SEARCHER_CLAIM_TOUCH_BINDINGS_SHA256",
    schemaVersion: 2,
    appliesToReadyFormats: Object.freeze(["sql-live-input/v3"]),
    requiresClaim: true,
    required: true,
  }),
]);

let scopedReadyTableExtensions = Object.freeze([]);

function normalizeReadyTableSpec(raw) {
  assert(raw && typeof raw === "object", "ready table spec must be an object");
  assert(typeof raw.id === "string" && /^[a-zA-Z0-9_-]+$/.test(raw.id), `invalid ready table id: ${String(raw.id)}`);
  assert(
    typeof raw.readyFileName === "string" &&
      raw.readyFileName.length > 0 &&
      !raw.readyFileName.includes("/") &&
      !raw.readyFileName.includes(".."),
    `invalid readyFileName for ${raw.id}`,
  );
  const releaseRelPath =
    typeof raw.releaseRelPath === "string" && raw.releaseRelPath.length > 0
      ? raw.releaseRelPath
      : `acceptance/tables/${raw.readyFileName}`;
  const acceptanceRelPath =
    typeof raw.acceptanceRelPath === "string" && raw.acceptanceRelPath.length > 0
      ? raw.acceptanceRelPath
      : `tables/${raw.readyFileName}`;
  return Object.freeze({
    id: raw.id,
    readyFileName: raw.readyFileName,
    releaseRelPath,
    acceptanceRelPath,
    receiptField: typeof raw.receiptField === "string" && raw.receiptField.length > 0 ? raw.receiptField : raw.id,
    envPathKey: typeof raw.envPathKey === "string" && raw.envPathKey.length > 0 ? raw.envPathKey : null,
    envSha256Key: typeof raw.envSha256Key === "string" && raw.envSha256Key.length > 0 ? raw.envSha256Key : null,
    schemaVersion: Number.isSafeInteger(raw.schemaVersion) && raw.schemaVersion > 0 ? raw.schemaVersion : 1,
    appliesToReadyFormats: Object.freeze(
      Array.isArray(raw.appliesToReadyFormats) && raw.appliesToReadyFormats.length > 0
        ? [...raw.appliesToReadyFormats]
        : ["sql-live-input/v2", "sql-live-input/v3"],
    ),
    requiresClaim: Boolean(raw.requiresClaim),
    required: raw.required !== false,
    ...(typeof raw.generate === "function" ? { generate: raw.generate } : {}),
    ...(typeof raw.validate === "function" ? { validate: raw.validate } : {}),
  });
}

/**
 * Non-submitting test/gate hook: temporarily registers additional Ready table specs
 * in the shared production registry so inheritance across Live, Acceptance, Replay,
 * staging, and Ready 7200 cache invalidation can be verified without altering callers.
 */
export function withScopedReadyTableExtensions(extraSpecs, fn) {
  assert(
    process.env.SEARCHER_SUBMIT !== "1" && process.env.SEARCHER_BLOCKSCAN_SUBMIT !== "1",
    "withScopedReadyTableExtensions is forbidden in live submission mode",
  );
  assert(Array.isArray(extraSpecs), "extraSpecs must be an array");
  assert(typeof fn === "function", "fn must be a function");
  const prev = scopedReadyTableExtensions;
  const normalized = Object.freeze([...prev, ...extraSpecs.map(normalizeReadyTableSpec)]);
  scopedReadyTableExtensions = normalized;
  try {
    const out = fn();
    if (out && typeof out.then === "function") {
      return out.finally(() => {
        scopedReadyTableExtensions = prev;
      });
    }
    scopedReadyTableExtensions = prev;
    return out;
  } catch (err) {
    scopedReadyTableExtensions = prev;
    throw err;
  }
}

export function getEffectiveReadyTableRegistry(extraTableSpecs = []) {
  const seen = new Set();
  const out = [];
  for (const raw of [
    ...PRODUCTION_READY_TABLE_REGISTRY,
    ...scopedReadyTableExtensions,
    ...(Array.isArray(extraTableSpecs) ? extraTableSpecs.map(normalizeReadyTableSpec) : []),
  ]) {
    if (seen.has(raw.id)) continue;
    seen.add(raw.id);
    out.push(raw);
  }
  return Object.freeze(out);
}

/**
 * Resolve all Ready companion tables required for the given Ready format, enabled
 * selector/claim scope, capabilities, and host kind.
 */
export function resolveRequiredReadyTables(input = {}) {
  const readyFormat =
    typeof input?.readyFormat === "string" && input.readyFormat.length > 0
      ? input.readyFormat
      : "sql-live-input/v2";
  const hasClaimSelectors = Boolean(input?.hasClaimSelectors);
  const includeOptional = Boolean(input?.includeOptional);
  const registry = getEffectiveReadyTableRegistry(input?.extraTableSpecs);
  const out = [];
  for (const spec of registry) {
    if (!includeOptional && spec.required === false) continue;
    if (
      Array.isArray(spec.appliesToReadyFormats) &&
      spec.appliesToReadyFormats.length > 0 &&
      !spec.appliesToReadyFormats.includes(readyFormat)
    ) {
      continue;
    }
    if (spec.requiresClaim && !(readyFormat === "sql-live-input/v3" && hasClaimSelectors)) {
      continue;
    }
    out.push(spec);
  }
  return Object.freeze(out);
}

/**
 * Deterministic digest of the active Ready companion table registry. Any new required
 * table or schema bump changes this digest, invalidating stale Ready 7200 and staged caches.
 */
export function computeReadyTableRegistryDigest(extraTableSpecs = []) {
  const canonical = getEffectiveReadyTableRegistry(extraTableSpecs).map((spec) => ({
    id: spec.id,
    readyFileName: spec.readyFileName,
    releaseRelPath: spec.releaseRelPath,
    acceptanceRelPath: spec.acceptanceRelPath,
    receiptField: spec.receiptField,
    schemaVersion: spec.schemaVersion,
    appliesToReadyFormats: [...spec.appliesToReadyFormats],
    requiresClaim: spec.requiresClaim,
    required: spec.required,
  }));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Canonical ordered list of non-secret Release artifacts staged into a flat Ready directory
 * (runtime-input tables + acceptance companion tables & receipt + any registered table extensions).
 */
export function listReleaseStagingSpecs(extraTableSpecs = []) {
  const out = [];
  const seen = new Set();
  for (const name of PRODUCTION_SQL_RUNTIME_INPUT_FILES) {
    seen.add(name);
    out.push(
      Object.freeze({
        stagedName: name,
        releaseRelPath: `${PRODUCTION_RELEASE_ARTIFACT_SPECS.runtimeInputDirRel}/${name}`,
        required: true,
      }),
    );
  }
  for (const name of PRODUCTION_SQL_CLAIM_RUNTIME_INPUT_FILES) {
    seen.add(name);
    out.push(
      Object.freeze({
        stagedName: name,
        releaseRelPath: `${PRODUCTION_RELEASE_ARTIFACT_SPECS.runtimeInputDirRel}/${name}`,
        required: false,
      }),
    );
  }
  for (const comp of PRODUCTION_RELEASE_ARTIFACT_SPECS.companionArtifacts) {
    seen.add(comp.readyFileName);
    out.push(
      Object.freeze({
        stagedName: comp.readyFileName,
        releaseRelPath: comp.releaseRelPath,
        required: false,
      }),
    );
  }
  for (const spec of getEffectiveReadyTableRegistry(extraTableSpecs)) {
    if (seen.has(spec.readyFileName)) continue;
    seen.add(spec.readyFileName);
    out.push(
      Object.freeze({
        stagedName: spec.readyFileName,
        releaseRelPath: spec.releaseRelPath,
        required: false,
      }),
    );
  }
  if (!seen.has(PRODUCTION_READY_ARTIFACTS_MANIFEST_FILE)) {
    out.push(
      Object.freeze({
        stagedName: PRODUCTION_READY_ARTIFACTS_MANIFEST_FILE,
        releaseRelPath: `${PRODUCTION_RELEASE_ARTIFACT_SPECS.runtimeInputDirRel}/${PRODUCTION_READY_ARTIFACTS_MANIFEST_FILE}`,
        required: false,
      }),
    );
  }
  return Object.freeze(out);
}

function readOptionalReceiptSummary(receiptPath, extraSpecs = []) {
  if (!receiptPath || !existsSync(receiptPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(receiptPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const normSha = (entry) =>
      entry &&
      typeof entry === "object" &&
      typeof entry.sha256 === "string" &&
      /^[a-f0-9]{64}$/i.test(entry.sha256)
        ? entry.sha256.toLowerCase()
        : null;
    const extraById = {};
    for (const spec of extraSpecs) {
      const entry =
        (spec.receiptField && parsed[spec.receiptField]) ??
        (parsed.extraTables && typeof parsed.extraTables === "object" ? parsed.extraTables[spec.id] : null);
      extraById[spec.id] = Object.freeze({
        declared: Boolean(entry && typeof entry === "object"),
        sha256: normSha(entry),
      });
    }
    const tableAnchorBlock =
      Number.isSafeInteger(parsed.tableAnchorBlock) && parsed.tableAnchorBlock >= 0
        ? parsed.tableAnchorBlock
        : null;
    const tableAnchorBlockHash =
      typeof parsed.tableAnchorBlockHash === "string" && /^0x[a-f0-9]{64}$/i.test(parsed.tableAnchorBlockHash)
        ? parsed.tableAnchorBlockHash.toLowerCase()
        : null;
    return {
      tableAnchorBlock,
      tableAnchorBlockHash,
      touchBindingsSha256: normSha(parsed.touchBindings),
      touchBindingsDeclared: Boolean(parsed.touchBindings && typeof parsed.touchBindings === "object"),
      claimTouchBindingsSha256: normSha(parsed.claimTouchBindings),
      claimTouchBindingsDeclared: Boolean(
        parsed.claimTouchBindings && typeof parsed.claimTouchBindings === "object",
      ),
      claimBindingsSha256: normSha(parsed.claimBindings),
      claimBindingsDeclared: Boolean(parsed.claimBindings && typeof parsed.claimBindings === "object"),
      extraById,
    };
  } catch {
    return null;
  }
}

function readOptionalReadyArtifactsManifest(manifestPath) {
  if (!manifestPath || !existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.format !== "ready-artifacts-manifest/v1") return null;
    const tables = {};
    if (parsed.tables && typeof parsed.tables === "object" && !Array.isArray(parsed.tables)) {
      for (const [id, entry] of Object.entries(parsed.tables)) {
        if (
          entry &&
          typeof entry === "object" &&
          typeof entry.sha256 === "string" &&
          /^[a-f0-9]{64}$/i.test(entry.sha256)
        ) {
          tables[id] = Object.freeze({
            fileName: typeof entry.fileName === "string" ? entry.fileName : null,
            sha256: entry.sha256.toLowerCase(),
            schemaVersion: Number.isSafeInteger(entry.schemaVersion) ? entry.schemaVersion : null,
          });
        }
      }
    }
    return Object.freeze({
      format: parsed.format,
      chainId: parsed.chainId === 1 ? 1 : null,
      registryDigest:
        typeof parsed.registryDigest === "string" && /^[a-f0-9]{64}$/i.test(parsed.registryDigest)
          ? parsed.registryDigest.toLowerCase()
          : null,
      sourceEdgesSha256:
        typeof parsed.sourceEdgesSha256 === "string" && /^[a-f0-9]{64}$/i.test(parsed.sourceEdgesSha256)
          ? parsed.sourceEdgesSha256.toLowerCase()
          : null,
      anchorBlockHash:
        typeof parsed.anchorBlockHash === "string" && /^0x[a-f0-9]{64}$/i.test(parsed.anchorBlockHash)
          ? parsed.anchorBlockHash.toLowerCase()
          : null,
      tables: Object.freeze(tables),
    });
  } catch {
    return null;
  }
}

/**
 * Single canonical locator for companion acceptance artifacts (`edge-touch-bindings.ndjson.gz`,
 * `claim-touch-bindings.ndjson.gz`, `claim-bindings.json`, `protocol-acceptance-receipt.json`)
 * across staged Ready dirs, unpacked snapshots, sealed releases, and acceptance table trees.
 * Explicitly flags `touchBindingsExpectedButMissing` when the receipt declares a touch table
 * that cannot be located on disk so replay never degrades silently.
 */
export function resolveReadyCompanionArtifacts(input) {
  const readyDir = input?.readyDir ? resolve(input.readyDir) : null;
  const releaseDir = input?.releaseDir ? resolve(input.releaseDir) : null;
  const acceptanceDir = input?.acceptanceDir ? resolve(input.acceptanceDir) : null;
  const explicitReceiptPath = input?.receiptPath ? resolve(input.receiptPath) : null;

  const firstExistingFile = (candidates) => {
    const seen = new Set();
    for (const raw of candidates) {
      if (!raw) continue;
      const abs = resolve(raw);
      if (seen.has(abs)) continue;
      seen.add(abs);
      try {
        if (existsSync(abs) && lstatSync(abs).isFile()) return abs;
      } catch {
        // Unreadable/root-owned sibling path; continue to next canonical candidate.
      }
    }
    return null;
  };

  const parentOfReady = readyDir ? dirname(readyDir) : null;
  const grandParentOfReady = parentOfReady ? dirname(parentOfReady) : null;

  const locateCompanion = (spec, extraCandidates = []) =>
    firstExistingFile([
      ...extraCandidates,
      readyDir ? join(readyDir, spec.readyFileName) : null,
      acceptanceDir ? join(acceptanceDir, spec.acceptanceRelPath) : null,
      acceptanceDir ? join(acceptanceDir, spec.readyFileName) : null,
      releaseDir ? join(releaseDir, spec.releaseRelPath) : null,
      parentOfReady ? join(parentOfReady, spec.releaseRelPath) : null,
      parentOfReady ? join(parentOfReady, spec.acceptanceRelPath) : null,
      parentOfReady && spec.id === "edgeTouchBindings"
        ? join(parentOfReady, "touch-bindings", spec.readyFileName)
        : null,
      parentOfReady && spec.id === "claimTouchBindings"
        ? join(parentOfReady, "touch-bindings", spec.readyFileName)
        : null,
      parentOfReady && spec.id === "claimBindings"
        ? join(parentOfReady, "claim-bindings", spec.readyFileName)
        : null,
      parentOfReady && spec.id === "acceptanceReceipt"
        ? join(parentOfReady, spec.readyFileName)
        : null,
      grandParentOfReady && (spec.id === "edgeTouchBindings" || spec.id === "claimTouchBindings")
        ? join(grandParentOfReady, "touch-bindings", spec.readyFileName)
        : null,
      grandParentOfReady && spec.id === "acceptanceReceipt"
        ? join(grandParentOfReady, spec.readyFileName)
        : null,
    ]);

  const byId = Object.fromEntries(
    PRODUCTION_RELEASE_ARTIFACT_SPECS.companionArtifacts.map((spec) => [spec.id, spec]),
  );
  const allRegistrySpecs = getEffectiveReadyTableRegistry(input?.extraTableSpecs);
  const extraSpecs = allRegistrySpecs.filter(
    (s) => s.id !== "edgeTouchBindings" && s.id !== "claimTouchBindings" && s.id !== "claimBindings",
  );

  const receiptPath = locateCompanion(byId.acceptanceReceipt, [explicitReceiptPath]);
  const receiptMeta = readOptionalReceiptSummary(receiptPath, extraSpecs);
  const readyManifestPath = firstExistingFile([
    readyDir ? join(readyDir, PRODUCTION_READY_ARTIFACTS_MANIFEST_FILE) : null,
    releaseDir
      ? join(releaseDir, PRODUCTION_RELEASE_ARTIFACT_SPECS.runtimeInputDirRel, PRODUCTION_READY_ARTIFACTS_MANIFEST_FILE)
      : null,
  ]);
  const readyManifest = readOptionalReadyArtifactsManifest(readyManifestPath);
  const edgeTouchBindingsPath = locateCompanion(byId.edgeTouchBindings);
  const claimTouchBindingsPath = locateCompanion(byId.claimTouchBindings);
  const claimBindingsPath = locateCompanion(byId.claimBindings);

  const receiptDeclaresTouchBindings = Boolean(receiptMeta?.touchBindingsDeclared);
  const receiptDeclaresClaimTouchBindings = Boolean(receiptMeta?.claimTouchBindingsDeclared);

  const extraTables = {};
  for (const spec of extraSpecs) {
    const foundPath = locateCompanion(spec);
    const recInfo = receiptMeta?.extraById?.[spec.id] ?? { declared: false, sha256: null };
    const manInfo = readyManifest?.tables?.[spec.id] ?? null;
    extraTables[spec.id] = Object.freeze({
      id: spec.id,
      readyFileName: spec.readyFileName,
      path: foundPath,
      expectedSha256: recInfo.sha256 ?? null,
      manifestSha256: manInfo?.sha256 ?? null,
      declaredInReceipt: recInfo.declared,
      declaredInManifest: Boolean(manInfo),
      expectedButMissing: (recInfo.declared || Boolean(manInfo)) && foundPath === null,
    });
  }

  return Object.freeze({
    receiptPath,
    readyManifestPath,
    readyManifestRegistryDigest: readyManifest?.registryDigest ?? null,
    readyManifestAnchorBlockHash: readyManifest?.anchorBlockHash ?? null,
    tableAnchorBlock: receiptMeta?.tableAnchorBlock ?? null,
    tableAnchorBlockHash: receiptMeta?.tableAnchorBlockHash ?? null,
    edgeTouchBindingsPath,
    claimTouchBindingsPath,
    claimBindingsPath,
    expectedTouchBindingsSha256: receiptMeta?.touchBindingsSha256 ?? null,
    expectedClaimTouchBindingsSha256: receiptMeta?.claimTouchBindingsSha256 ?? null,
    expectedClaimBindingsSha256: receiptMeta?.claimBindingsSha256 ?? null,
    manifestTouchBindingsSha256: readyManifest?.tables?.edgeTouchBindings?.sha256 ?? null,
    manifestClaimTouchBindingsSha256: readyManifest?.tables?.claimTouchBindings?.sha256 ?? null,
    manifestClaimBindingsSha256: readyManifest?.tables?.claimBindings?.sha256 ?? null,
    receiptDeclaresTouchBindings,
    receiptDeclaresClaimTouchBindings,
    touchBindingsExpectedButMissing:
      receiptDeclaresTouchBindings && edgeTouchBindingsPath === null,
    claimTouchBindingsExpectedButMissing:
      receiptDeclaresClaimTouchBindings && claimTouchBindingsPath === null,
    extraTables: Object.freeze(extraTables),
  });
}

/**
 * Unified contract validator for all required Ready companion tables determined by
 * `resolveRequiredReadyTables(...)`.
 *
 * - Never self-computes expected SHA-256 from the unverified file on disk.
 * - Explicitly detects BOTH-missing (required table absent AND receipt/manifest declaration absent).
 * - In `strict: true` mode (Live or exact production replay), throws fail-closed on any violation.
 * - In non-strict diagnostic mode, returns structured missing/mismatch lists and an explicit
 *   `unavailableReason` so callers mark evidence incomplete rather than degrading silently.
 */
export function validateReadyCompanionArtifactsContract(input = {}) {
  const strict = Boolean(input?.strict);
  const allowReadyManifestDigest = Boolean(input?.allowReadyManifestDigest) && !strict;
  const env = input?.env ?? {};
  const requiredSpecs = resolveRequiredReadyTables({
    readyFormat: input?.readyFormat,
    hasClaimSelectors: input?.hasClaimSelectors,
    hostKind: input?.hostKind,
    extraTableSpecs: input?.extraTableSpecs,
  });
  const registryDigest = computeReadyTableRegistryDigest(input?.extraTableSpecs);
  const artifacts = resolveReadyCompanionArtifacts({
    readyDir: input?.readyDir,
    releaseDir: input?.releaseDir,
    acceptanceDir: input?.acceptanceDir,
    receiptPath: input?.receiptPath,
    extraTableSpecs: input?.extraTableSpecs,
  });

  const missingTables = [];
  const missingDigestDeclarations = [];
  const digestMismatches = [];
  const validationErrors = [];
  const resolvedTables = {};

  for (const spec of requiredSpecs) {
    const envPath = spec.envPathKey && typeof env[spec.envPathKey] === "string" ? env[spec.envPathKey].trim() : "";
    const envShaRaw =
      spec.envSha256Key && typeof env[spec.envSha256Key] === "string" ? env[spec.envSha256Key].trim().toLowerCase() : "";
    const envSha = /^[a-f0-9]{64}$/.test(envShaRaw) ? envShaRaw : null;

    let filePath = envPath && existsSync(envPath) ? resolve(envPath) : null;
    let receiptSha = null;
    let manifestSha = null;
    let declaredInReceipt = false;
    let declaredInManifest = false;

    if (spec.id === "edgeTouchBindings") {
      filePath = filePath ?? artifacts.edgeTouchBindingsPath;
      receiptSha = artifacts.expectedTouchBindingsSha256;
      manifestSha = artifacts.manifestTouchBindingsSha256;
      declaredInReceipt = artifacts.receiptDeclaresTouchBindings;
      declaredInManifest = Boolean(manifestSha);
    } else if (spec.id === "claimTouchBindings") {
      filePath = filePath ?? artifacts.claimTouchBindingsPath;
      receiptSha = artifacts.expectedClaimTouchBindingsSha256;
      manifestSha = artifacts.manifestClaimTouchBindingsSha256;
      declaredInReceipt = artifacts.receiptDeclaresClaimTouchBindings;
      declaredInManifest = Boolean(manifestSha);
    } else if (spec.id === "claimBindings") {
      filePath = filePath ?? artifacts.claimBindingsPath;
      receiptSha = artifacts.expectedClaimBindingsSha256;
      manifestSha = artifacts.manifestClaimBindingsSha256;
      declaredInReceipt = Boolean(receiptSha);
      declaredInManifest = Boolean(manifestSha);
    } else {
      const extra = artifacts.extraTables?.[spec.id];
      filePath = filePath ?? extra?.path ?? null;
      receiptSha = extra?.expectedSha256 ?? null;
      manifestSha = extra?.manifestSha256 ?? null;
      declaredInReceipt = Boolean(extra?.declaredInReceipt);
      declaredInManifest = Boolean(extra?.declaredInManifest);
    }

    const trustedExpectedSha = envSha ?? receiptSha ?? (allowReadyManifestDigest ? manifestSha : null);
    let actualSha = null;

    if (!filePath) {
      missingTables.push(spec.id);
    }
    if (!trustedExpectedSha) {
      missingDigestDeclarations.push(spec.id);
    }
    if (filePath && existsSync(filePath)) {
      const bytes = readFileSync(filePath);
      actualSha = createHash("sha256").update(bytes).digest("hex");
      if (trustedExpectedSha && actualSha !== trustedExpectedSha) {
        digestMismatches.push(`${spec.id}: expected=${trustedExpectedSha} actual=${actualSha}`);
      }
      if (typeof spec.validate === "function") {
        try {
          spec.validate(bytes, {
            spec,
            filePath,
            actualSha256: actualSha,
            expectedSha256: trustedExpectedSha,
            sourceEdgesSha256: input?.sourceEdgesSha256 ?? null,
            anchorBlockHash:
              input?.anchorBlockHash ??
              artifacts.tableAnchorBlockHash ??
              artifacts.readyManifestAnchorBlockHash ??
              null,
          });
        } catch (err) {
          validationErrors.push(`${spec.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    resolvedTables[spec.id] = Object.freeze({
      id: spec.id,
      readyFileName: spec.readyFileName,
      path: filePath,
      expectedSha256: trustedExpectedSha,
      actualSha256: actualSha,
      declaredInReceipt,
      declaredInManifest,
    });
  }

  const reasons = [];
  if (missingTables.length > 0 && missingDigestDeclarations.length > 0) {
    const bothMissing = missingTables.filter((id) => missingDigestDeclarations.includes(id));
    if (bothMissing.length > 0) {
      reasons.push(`required Ready tables and trusted digest declarations are both missing: ${bothMissing.join(", ")}`);
    }
  }
  const missingOnly = missingTables.filter((id) => !missingDigestDeclarations.includes(id));
  if (missingOnly.length > 0) {
    reasons.push(`required Ready tables missing on disk: ${missingOnly.join(", ")}`);
  }
  const undeclaredOnly = missingDigestDeclarations.filter((id) => !missingTables.includes(id));
  if (undeclaredOnly.length > 0) {
    reasons.push(`required Ready tables missing trusted digest declaration (env/receipt): ${undeclaredOnly.join(", ")}`);
  }
  if (digestMismatches.length > 0) {
    reasons.push(`required Ready table SHA-256 mismatch: ${digestMismatches.join("; ")}`);
  }
  if (validationErrors.length > 0) {
    reasons.push(`required Ready table validation failed: ${validationErrors.join("; ")}`);
  }

  const ok = reasons.length === 0;
  const unavailableReason = ok ? null : reasons.join(" | ");
  if (!ok && strict) {
    throw new Error(`[ready-contract] ${unavailableReason}`);
  }

  return Object.freeze({
    ok,
    registryDigest,
    requiredTableIds: Object.freeze(requiredSpecs.map((s) => s.id)),
    missingTables: Object.freeze(missingTables),
    missingDigestDeclarations: Object.freeze(missingDigestDeclarations),
    digestMismatches: Object.freeze(digestMismatches),
    validationErrors: Object.freeze(validationErrors),
    unavailableReason,
    resolvedTables: Object.freeze(resolvedTables),
    artifacts,
  });
}

function assertStrictV2TouchTableBytes(filePath, expectedFormat, label) {
  const gz = readFileSync(filePath);
  const plain = gunzipSync(gz).toString("utf8");
  const nl = plain.indexOf("\n");
  const hdr = JSON.parse(nl >= 0 ? plain.slice(0, nl) : plain);
  if (
    hdr.format !== expectedFormat ||
    hdr.schemaVersion !== 2 ||
    hdr.bindingSemantics !== "per-family-declarative-v2" ||
    typeof hdr.engineFingerprint !== "string" ||
    !/^[a-f0-9]{64}$/i.test(hdr.engineFingerprint) ||
    !hdr.touchedDigestBySelector ||
    typeof hdr.touchedDigestBySelector !== "object"
  ) {
    throw new Error(
      `[package] ${label} at ${filePath} is not a strict v2 Touch table (format=${hdr.format}, schemaVersion=${hdr.schemaVersion}); regenerate v2 tables before packaging`,
    );
  }
}

/**
 * Shared release-packaging copy step consuming `resolveRequiredReadyTables(...)` so
 * ANY newly registered required Ready table is automatically copied into the sealed
 * release tree alongside Touch v2 / Claim Bindings / Claim Touch.
 */
export function copyRequiredAcceptanceTablesForRelease({
  acceptanceRoot,
  stagingRelease,
  readyFormat = "sql-live-input/v2",
  hasClaimSelectors = false,
  extraTableSpecs = [],
}) {
  const accRoot = resolve(acceptanceRoot);
  const stageRoot = resolve(stagingRelease);
  const specs = resolveRequiredReadyTables({
    readyFormat,
    hasClaimSelectors,
    hostKind: "live",
    includeOptional: true,
    extraTableSpecs,
  });
  const copied = [];
  for (const spec of specs) {
    const candidates = [
      join(accRoot, spec.acceptanceRelPath),
      join(accRoot, spec.readyFileName),
      ...(spec.id === "claimBindings" ? [join(accRoot, "tables/claim-bindings", spec.readyFileName)] : []),
      ...(spec.id === "edgeTouchBindings" || spec.id === "claimTouchBindings"
        ? [join(accRoot, "tables/touch-bindings", spec.readyFileName)]
        : []),
    ];
    const srcPath = candidates.find((p) => existsSync(p) && lstatSync(p).isFile()) ?? null;
    if (!srcPath) {
      if (spec.required !== false && spec.id !== "edgeTouchBindings" && spec.id !== "claimBindings" && spec.id !== "claimTouchBindings") {
        throw new Error(
          `[package] missing required acceptance table '${spec.id}' (${spec.acceptanceRelPath}) under ${accRoot}`,
        );
      }
      continue;
    }
    if (spec.id === "edgeTouchBindings") {
      assertStrictV2TouchTableBytes(srcPath, "parquet-edge-touch-bindings/v2", "edge-touch-bindings");
    } else if (spec.id === "claimTouchBindings") {
      assertStrictV2TouchTableBytes(srcPath, "claim-touch-bindings/v2", "claim-touch-bindings");
    }
    const destPath = join(stageRoot, spec.releaseRelPath);
    mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
    copyFileSync(srcPath, destPath);
    copied.push(Object.freeze({ id: spec.id, srcPath, destPath, releaseRelPath: spec.releaseRelPath }));
  }
  return Object.freeze(copied);
}

/**
 * Read the sealed selector activation manifest (`acceptance/activation.json`) written
 * by `scripts/package-manual-live-release.mjs` for exact historical release replay.
 */
export function readSealedReleaseActivation(releaseDir) {
  if (!releaseDir) return null;
  const activationPath = join(
    resolve(releaseDir),
    PRODUCTION_RELEASE_ARTIFACT_SPECS.acceptanceDirRel,
    "activation.json",
  );
  if (!existsSync(activationPath)) return null;
  const parsed = JSON.parse(readFileSync(activationPath, "utf8"));
  assert(
    parsed && typeof parsed === "object" && !Array.isArray(parsed),
    `invalid sealed release activation at ${activationPath}`,
  );
  assert(
    Array.isArray(parsed.activeSelectors),
    `sealed release activation missing activeSelectors at ${activationPath}`,
  );
  assert(
    parsed.familyEnv && typeof parsed.familyEnv === "object" && !Array.isArray(parsed.familyEnv),
    `sealed release activation missing familyEnv at ${activationPath}`,
  );
  const activeSelectors = Object.freeze(
    [
      ...new Set(
        parsed.activeSelectors
          .map((s) => String(s).trim().toLowerCase())
          .filter((s) => /^0x[0-9a-f]{8}$/.test(s)),
      ),
    ].sort(),
  );
  const familyEnv = {};
  for (const [k, v] of Object.entries(parsed.familyEnv)) {
    if (v === "0" || v === "1") {
      familyEnv[k] = v;
    }
  }
  return Object.freeze({
    activationPath,
    activeSelectors,
    familyEnv: Object.freeze(familyEnv),
    discoveryToBlock: Number.isSafeInteger(parsed.discoveryToBlock) ? parsed.discoveryToBlock : null,
    discoveryHash:
      typeof parsed.discoveryHash === "string" && /^0x[a-f0-9]{64}$/i.test(parsed.discoveryHash)
        ? parsed.discoveryHash.toLowerCase()
        : null,
  });
}

/**
 * Pure per-host selector admission scope resolver (zero Family-catalog imports so CLIs can
 * resolve & apply selector activation BEFORE loading `production-family-entries.generated.ts`).
 */
export function resolveHostSelectorScope(input) {
  const admitCandidateSelectors = input?.admitCandidateSelectors === true;
  if (input?.hostKind === "live" && admitCandidateSelectors) {
    throw new Error("Live host forbids admitCandidateSelectors=true; Live may run ONLY sealed PASS selectors");
  }
  const normalizeSet = (items) =>
    [...new Set([...items].map((s) => String(s).trim().toLowerCase()).filter((s) => /^0x[0-9a-f]{8}$/.test(s)))].sort();

  let mode;
  let selectors;
  if (input?.hostKind === "acceptance") {
    mode = "acceptance-all-adapted";
    selectors = normalizeSet(input.activeSelectors);
  } else if (input?.hostKind === "live") {
    mode = "sealed-live-pass";
    selectors = normalizeSet(input.activeSelectors);
    assert(selectors.length > 0, "Live host requires >= 1 sealed PASS selector");
  } else if (input?.hostKind === "replay") {
    if (input.pinnedReleaseSelectors != null) {
      mode = "replay-pinned-release";
      selectors = normalizeSet(input.pinnedReleaseSelectors);
      assert(
        selectors.length > 0,
        "Exact pinned release replay requires non-empty sealed selector set",
      );
    } else {
      if (input.exactReproduction) {
        throw new Error(
          "Exact historical reproduction requires pinned release selector scope; original release scope is missing",
        );
      }
      mode = "replay-explicit";
      selectors = normalizeSet(input.activeSelectors);
    }
  } else {
    mode = admitCandidateSelectors ? "acceptance-all-adapted" : "sealed-live-pass";
    selectors = normalizeSet(input?.activeSelectors ?? []);
  }

  const scopeDigest = createHash("sha256")
    .update(JSON.stringify([mode, admitCandidateSelectors, selectors]))
    .digest("hex");

  return Object.freeze({
    hostKind: input.hostKind,
    mode,
    admitCandidateSelectors,
    selectors: Object.freeze(selectors),
    scopeDigest,
  });
}

export const PRODUCTION_LIVE_STRATEGIES = Object.freeze([
  "blockscan",
  "backrun",
  "public-mempool",
  "backrun-all",
  "state-stream",
  "backrun-pamm",
]);

export const PRODUCTION_PAMM_OVERLAY_MODES = Object.freeze(["off", "shadow", "live"]);

export const PRODUCTION_LIVE_STRATEGY_MATRIX = Object.freeze({
  blockscan: Object.freeze({
    permitMode: "standalone",
    backrunTrigger: "off",
    requiresMevBlockerKey: false,
    independentStateStream: false,
    allowsPublicPammOverlay: false,
  }),
  backrun: Object.freeze({
    permitMode: "backrun",
    backrunTrigger: "mev-blocker,public-mempool,builder-state-stream",
    requiresMevBlockerKey: true,
    independentStateStream: true,
    allowsPublicPammOverlay: true,
    defaultPammOverlayMode: "live",
  }),
  "public-mempool": Object.freeze({
    permitMode: "backrun",
    backrunTrigger: "public-mempool",
    requiresMevBlockerKey: false,
    independentStateStream: false,
    allowsPublicPammOverlay: false,
  }),
  "backrun-all": Object.freeze({
    permitMode: "backrun",
    backrunTrigger: "mev-blocker,public-mempool",
    requiresMevBlockerKey: true,
    independentStateStream: false,
    allowsPublicPammOverlay: false,
  }),
  "state-stream": Object.freeze({
    permitMode: "backrun",
    backrunTrigger: "builder-state-stream",
    requiresMevBlockerKey: false,
    independentStateStream: true,
    allowsPublicPammOverlay: false,
  }),
  "backrun-pamm": Object.freeze({
    permitMode: "backrun",
    backrunTrigger: "mev-blocker,public-mempool,builder-state-stream",
    requiresMevBlockerKey: true,
    independentStateStream: true,
    allowsPublicPammOverlay: true,
    defaultPammOverlayMode: "shadow",
  }),
});

export function permitModeForLiveStrategy(strategy = "blockscan") {
  const entry = PRODUCTION_LIVE_STRATEGY_MATRIX[strategy];
  assert(entry !== undefined, `invalid strategy: ${strategy}`);
  return entry.permitMode;
}

export function strategyRequiresMevBlockerKey(strategy = "blockscan") {
  const entry = PRODUCTION_LIVE_STRATEGY_MATRIX[strategy];
  assert(entry !== undefined, `invalid strategy: ${strategy}`);
  return entry.requiresMevBlockerKey;
}

export function resolveStrategyPammOverlayMode(strategy = "blockscan", requestedMode = undefined) {
  const entry = PRODUCTION_LIVE_STRATEGY_MATRIX[strategy];
  assert(entry !== undefined, `invalid strategy: ${strategy}`);
  let normalized;
  if (requestedMode !== undefined) {
    if (requestedMode === "0") normalized = "off";
    else if (requestedMode === "1") normalized = "live";
    else if (PRODUCTION_PAMM_OVERLAY_MODES.includes(requestedMode)) normalized = requestedMode;
    else assert.fail(`invalid pammOverlayMode: ${requestedMode}`);
  }
  if (!entry.allowsPublicPammOverlay) {
    assert(
      normalized === undefined || normalized === "off",
      `pammOverlayMode=${requestedMode} requires strategy=backrun or backrun-pamm (got ${strategy})`,
    );
    return "off";
  }
  return normalized ?? entry.defaultPammOverlayMode ?? "shadow";
}

export const PRODUCTION_ORDERFLOW_SOURCE_REGISTRY = Object.freeze({
  "mev-blocker": Object.freeze({
    id: "mev-blocker",
    triggerToken: "mev-blocker",
    credentialEnvKey: "MEV_BLOCKER_KEY",
    receivedProp: "mevBlocker",
    credentialLabel: "MEV Blocker key",
    allowOptionalHexPrefix: true,
    credentialPattern: /^0x[0-9a-f]{32,128}$/i,
    redactionToken: "[MEV_BLOCKER_KEY_REDACTED]",
    enableEnvKey: null,
    shadowLogEnvKey: "SEARCHER_BACKRUN_SHADOW_LOG",
    shadowLogFile: "backrun-shadow.jsonl",
    victimReplayChannel: "mev-blocker",
    companionShadowLogs: Object.freeze([]),
    requiredForStrategies: Object.freeze(["backrun", "backrun-all", "backrun-pamm"]),
    optionalForStrategies: Object.freeze([]),
  }),
  "public-mempool": Object.freeze({
    id: "public-mempool",
    triggerToken: "public-mempool",
    credentialEnvKey: null,
    receivedProp: null,
    credentialLabel: null,
    allowOptionalHexPrefix: false,
    credentialPattern: null,
    redactionToken: null,
    enableEnvKey: null,
    shadowLogEnvKey: "SEARCHER_PUBLIC_MEMPOOL_SHADOW_LOG",
    shadowLogFile: "backrun-builder-shadow.jsonl",
    victimReplayChannel: "public-mempool",
    companionShadowLogs: Object.freeze([
      Object.freeze({
        envKey: "SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_SHADOW_LOG",
        file: "backrun-pamm-overlay-shadow.jsonl",
        victimReplayChannel: "public-b-pamm",
      }),
    ]),
    requiredForStrategies: Object.freeze([
      "backrun",
      "public-mempool",
      "backrun-all",
      "backrun-pamm",
    ]),
    optionalForStrategies: Object.freeze([]),
  }),
  "builder-state-stream": Object.freeze({
    id: "builder-state-stream",
    triggerToken: "builder-state-stream",
    credentialEnvKey: null,
    receivedProp: null,
    credentialLabel: null,
    allowOptionalHexPrefix: false,
    credentialPattern: null,
    redactionToken: null,
    enableEnvKey: "SEARCHER_BUILDER_STATE_STREAM_LIVE",
    shadowLogEnvKey: "SEARCHER_STATE_STREAM_SHADOW_LOG",
    shadowLogFile: "state-stream-shadow.jsonl",
    victimReplayChannel: null,
    companionShadowLogs: Object.freeze([]),
    requiredForStrategies: Object.freeze(["backrun", "state-stream", "backrun-pamm"]),
    optionalForStrategies: Object.freeze([]),
  }),
  servo: Object.freeze({
    id: "servo",
    triggerToken: "servo",
    credentialEnvKey: "SERVO_API_KEY",
    receivedProp: "servo",
    credentialLabel: "SERVO_API_KEY",
    allowOptionalHexPrefix: false,
    credentialPattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    redactionToken: "[SERVO_API_KEY_REDACTED]",
    enableEnvKey: null,
    shadowLogEnvKey: "SEARCHER_SERVO_SHADOW_LOG",
    shadowLogFile: "backrun-servo-shadow.jsonl",
    victimReplayChannel: "servo",
    companionShadowLogs: Object.freeze([]),
    requiredForStrategies: Object.freeze([]),
    optionalForStrategies: Object.freeze(["backrun", "backrun-all", "backrun-pamm"]),
  }),
});

let scopedOrderflowSourceExtensions = Object.freeze([]);

function normalizeOrderflowSourceSpec(raw) {
  assert(raw && typeof raw === "object" && !Array.isArray(raw), "invalid orderflow source spec");
  const id = String(raw.id ?? "").trim();
  assert(/^[a-z0-9-]+$/.test(id), `invalid orderflow source id: ${id}`);
  const triggerToken = String(raw.triggerToken ?? id).trim();
  assert(triggerToken.length > 0, `orderflow source ${id} missing triggerToken`);
  return Object.freeze({
    id,
    triggerToken,
    credentialEnvKey:
      typeof raw.credentialEnvKey === "string" && raw.credentialEnvKey.trim().length > 0
        ? raw.credentialEnvKey.trim()
        : null,
    receivedProp:
      typeof raw.receivedProp === "string" && raw.receivedProp.trim().length > 0
        ? raw.receivedProp.trim()
        : null,
    credentialLabel:
      typeof raw.credentialLabel === "string" && raw.credentialLabel.trim().length > 0
        ? raw.credentialLabel.trim()
        : null,
    allowOptionalHexPrefix: Boolean(raw.allowOptionalHexPrefix),
    credentialPattern: raw.credentialPattern instanceof RegExp ? raw.credentialPattern : null,
    redactionToken:
      typeof raw.redactionToken === "string" && raw.redactionToken.length > 0
        ? raw.redactionToken
        : null,
    enableEnvKey:
      typeof raw.enableEnvKey === "string" && raw.enableEnvKey.trim().length > 0
        ? raw.enableEnvKey.trim()
        : null,
    shadowLogEnvKey:
      typeof raw.shadowLogEnvKey === "string" && raw.shadowLogEnvKey.trim().length > 0
        ? raw.shadowLogEnvKey.trim()
        : null,
    shadowLogFile:
      typeof raw.shadowLogFile === "string" && raw.shadowLogFile.trim().length > 0
        ? raw.shadowLogFile.trim()
        : null,
    victimReplayChannel:
      typeof raw.victimReplayChannel === "string" && raw.victimReplayChannel.trim().length > 0
        ? raw.victimReplayChannel.trim()
        : null,
    companionShadowLogs: Object.freeze(
      Array.isArray(raw.companionShadowLogs)
        ? raw.companionShadowLogs.map((c) => Object.freeze({ ...c }))
        : [],
    ),
    requiredForStrategies: Object.freeze(
      Array.isArray(raw.requiredForStrategies) ? [...raw.requiredForStrategies] : [],
    ),
    optionalForStrategies: Object.freeze(
      Array.isArray(raw.optionalForStrategies) ? [...raw.optionalForStrategies] : [],
    ),
  });
}

export function getEffectiveOrderflowSourceRegistry() {
  if (scopedOrderflowSourceExtensions.length === 0) {
    return PRODUCTION_ORDERFLOW_SOURCE_REGISTRY;
  }
  const merged = { ...PRODUCTION_ORDERFLOW_SOURCE_REGISTRY };
  for (const spec of scopedOrderflowSourceExtensions) {
    assert(merged[spec.id] === undefined, `duplicate scoped orderflow source id: ${spec.id}`);
    merged[spec.id] = spec;
  }
  return Object.freeze(merged);
}

/**
 * Non-submitting test/gate hook: temporarily registers additional orderflow source specs
 * in the shared production registry so Mac client, Cloud launcher, Live env, Redaction,
 * and Replay shadow discovery inheritance can be verified in one pass.
 */
export function withScopedOrderflowSourceExtensions(extraSpecs, fn) {
  assert(
    process.env.SEARCHER_SUBMIT !== "1" && process.env.SEARCHER_BLOCKSCAN_SUBMIT !== "1",
    "withScopedOrderflowSourceExtensions is forbidden in live submission mode",
  );
  assert(Array.isArray(extraSpecs), "extraSpecs must be an array");
  assert(typeof fn === "function", "fn must be a function");
  const prev = scopedOrderflowSourceExtensions;
  scopedOrderflowSourceExtensions = Object.freeze([
    ...prev,
    ...extraSpecs.map(normalizeOrderflowSourceSpec),
  ]);
  try {
    const out = fn();
    if (out && typeof out.then === "function") {
      return out.finally(() => {
        scopedOrderflowSourceExtensions = prev;
      });
    }
    scopedOrderflowSourceExtensions = prev;
    return out;
  } catch (err) {
    scopedOrderflowSourceExtensions = prev;
    throw err;
  }
}

export function normalizeOwnerPrivateKey(value) {
  assert(
    typeof value === "string" && /^(?:0x)?[0-9a-f]{64}$/i.test(value),
    "primary OWNER_PRIVATE_KEY must be 64 hexadecimal digits, optionally prefixed by 0x",
  );
  return "0x" + value.replace(/^0x/i, "");
}

export function normalizeOrderflowCredentialValue(spec, value) {
  assert(spec && typeof spec === "object", "missing orderflow source spec");
  const label = spec.credentialLabel ?? spec.credentialEnvKey ?? spec.id;
  assert(typeof value === "string", `missing or invalid ${label}`);
  const trimmed = value.trim();
  assert(trimmed.length > 0, `missing or invalid ${label}`);
  const normalized = spec.allowOptionalHexPrefix ? "0x" + trimmed.replace(/^0x/i, "") : trimmed;
  if (spec.credentialPattern) {
    assert(spec.credentialPattern.test(normalized), `invalid ${label} format`);
  }
  return normalized;
}

export function normalizeMevBlockerKey(value) {
  return normalizeOrderflowCredentialValue(PRODUCTION_ORDERFLOW_SOURCE_REGISTRY["mev-blocker"], value);
}

export function buildClientCredentialPayload(
  strategy = "blockscan",
  secrets = {},
  { confirmation = "human-start" } = {},
) {
  assert(PRODUCTION_LIVE_STRATEGIES.includes(strategy), `invalid strategy: ${strategy}`);
  const registry = getEffectiveOrderflowSourceRegistry();
  const payload = {
    OWNER_PRIVATE_KEY: normalizeOwnerPrivateKey(secrets?.OWNER_PRIVATE_KEY),
  };
  for (const spec of Object.values(registry)) {
    if (!spec.credentialEnvKey) continue;
    const isRequired = spec.requiredForStrategies.includes(strategy);
    const isOptional = spec.optionalForStrategies.includes(strategy);
    if (isRequired) {
      payload[spec.credentialEnvKey] = normalizeOrderflowCredentialValue(
        spec,
        secrets?.[spec.credentialEnvKey],
      );
    } else if (isOptional) {
      const raw = secrets?.[spec.credentialEnvKey];
      if (typeof raw === "string" && raw.trim().length > 0) {
        payload[spec.credentialEnvKey] = normalizeOrderflowCredentialValue(spec, raw);
      }
    }
  }
  payload.confirmation = confirmation;
  return payload;
}

export function validateReceivedLiveCredentials(value) {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), "unexpected credential fields");
  const registry = getEffectiveOrderflowSourceRegistry();
  const specByEnvKey = new Map();
  for (const spec of Object.values(registry)) {
    if (spec.credentialEnvKey) specByEnvKey.set(spec.credentialEnvKey, spec);
  }
  for (const key of Object.keys(value)) {
    assert(
      key === "OWNER_PRIVATE_KEY" || key === "confirmation" || specByEnvKey.has(key),
      "unexpected credential fields",
    );
  }
  assert.equal(value.confirmation, "human-start");
  assert(
    typeof value.OWNER_PRIVATE_KEY === "string" && /^0x[0-9a-f]{64}$/i.test(value.OWNER_PRIVATE_KEY),
    "invalid key format",
  );
  const out = { owner: value.OWNER_PRIVATE_KEY };
  for (const [envKey, spec] of specByEnvKey) {
    const raw = value[envKey];
    if (raw === undefined) continue;
    const label = spec.credentialLabel ?? envKey;
    assert(
      typeof raw === "string" && (!spec.credentialPattern || spec.credentialPattern.test(raw)),
      `invalid ${label} format`,
    );
    out[spec.receivedProp ?? spec.id] = raw;
  }
  return out;
}

export function resolveEnabledOrderflowSourcesFromReceivedCredentials(strategy = "blockscan", received = {}) {
  assert(PRODUCTION_LIVE_STRATEGIES.includes(strategy), `invalid strategy: ${strategy}`);
  const registry = getEffectiveOrderflowSourceRegistry();
  const credentialFileRecord = { OWNER_PRIVATE_KEY: received.owner };
  const enabledOptionalSources = [];
  for (const spec of Object.values(registry)) {
    if (!spec.credentialEnvKey) continue;
    const prop = spec.receivedProp ?? spec.id;
    const val = received?.[prop];
    if (spec.requiredForStrategies.includes(strategy)) {
      assert(typeof val === "string" && val.length > 0, `backrun strategy requires ${spec.credentialEnvKey}`);
      credentialFileRecord[spec.credentialEnvKey] = val;
    } else if (spec.optionalForStrategies.includes(strategy) && typeof val === "string" && val.length > 0) {
      credentialFileRecord[spec.credentialEnvKey] = val;
      enabledOptionalSources.push(spec.id);
    }
  }
  return Object.freeze({
    credentialFileRecord: Object.freeze(credentialFileRecord),
    enabledOptionalSources: Object.freeze(enabledOptionalSources),
  });
}

export function resolveSupervisorOrderflowCredentials(
  strategy = "blockscan",
  credentialValue = {},
  enabledOptionalSources = [],
) {
  assert(PRODUCTION_LIVE_STRATEGIES.includes(strategy), `invalid strategy: ${strategy}`);
  const owner = credentialValue?.OWNER_PRIVATE_KEY;
  assert(typeof owner === "string" && /^0x[0-9a-f]{64}$/i.test(owner), "invalid key format");
  const registry = getEffectiveOrderflowSourceRegistry();
  const optionalSet = new Set(Array.isArray(enabledOptionalSources) ? enabledOptionalSources : []);
  const credentialEnv = {};
  let mevBlockerKey;
  for (const spec of Object.values(registry)) {
    if (!spec.credentialEnvKey) continue;
    const isRequired = spec.requiredForStrategies.includes(strategy);
    const isOptionalEnabled = spec.optionalForStrategies.includes(strategy) && optionalSet.has(spec.id);
    if (!isRequired && !isOptionalEnabled) continue;
    const val = credentialValue?.[spec.credentialEnvKey];
    assert(
      typeof val === "string" && (!spec.credentialPattern || spec.credentialPattern.test(val)),
      `backrun strategy requires ${spec.credentialEnvKey}`,
    );
    credentialEnv[spec.credentialEnvKey] = val;
    if (spec.credentialEnvKey === "MEV_BLOCKER_KEY") {
      mevBlockerKey = val;
    }
  }
  return Object.freeze({
    owner,
    ...(mevBlockerKey === undefined ? {} : { mevBlockerKey }),
    credentialEnv: Object.freeze(credentialEnv),
  });
}

export function redactOrderflowCredentials(
  line,
  { secret, endpoint, mevBlockerKey = undefined, credentialEnv = undefined } = {},
) {
  let out = String(line);
  const registry = getEffectiveOrderflowSourceRegistry();
  const tokenByEnvKey = new Map();
  for (const spec of Object.values(registry)) {
    if (spec.credentialEnvKey) {
      tokenByEnvKey.set(spec.credentialEnvKey, spec.redactionToken ?? `[${spec.credentialEnvKey}_REDACTED]`);
    }
  }
  if (typeof mevBlockerKey === "string" && mevBlockerKey.length > 0) {
    out = out.replaceAll(
      mevBlockerKey,
      tokenByEnvKey.get("MEV_BLOCKER_KEY") ?? "[MEV_BLOCKER_KEY_REDACTED]",
    );
  }
  if (credentialEnv && typeof credentialEnv === "object") {
    for (const [envKey, val] of Object.entries(credentialEnv)) {
      if (typeof val !== "string" || val.length === 0) continue;
      out = out.replaceAll(val, tokenByEnvKey.get(envKey) ?? `[${envKey}_REDACTED]`);
    }
  }
  if (typeof secret === "string" && secret.length > 0) {
    out = out.replaceAll(secret, "[KEY_REDACTED]");
  }
  if (typeof endpoint === "string" && endpoint.length > 0) {
    out = out.replaceAll(endpoint, "[RPC_REDACTED]");
  }
  return out.replace(/https?:\/\/[^\s"<>]+/g, "[URL_REDACTED]");
}

export function resolveStrategyOrderflowSources(
  strategy = "blockscan",
  { enabledOptionalSources = [] } = {},
) {
  const entry = PRODUCTION_LIVE_STRATEGY_MATRIX[strategy];
  assert(entry !== undefined, `invalid strategy: ${strategy}`);
  if (strategy === "blockscan" || entry.backrunTrigger === "off") {
    return Object.freeze([]);
  }
  const triggers = entry.backrunTrigger.split(",").filter(Boolean);
  const optionalSet = new Set(Array.isArray(enabledOptionalSources) ? enabledOptionalSources : []);
  const registry = getEffectiveOrderflowSourceRegistry();
  for (const spec of Object.values(registry)) {
    if (
      (optionalSet.has(spec.id) || optionalSet.has(spec.triggerToken)) &&
      spec.optionalForStrategies.includes(strategy) &&
      !triggers.includes(spec.triggerToken)
    ) {
      triggers.push(spec.triggerToken);
    }
  }
  return Object.freeze(triggers);
}

export function resolveVictimShadowLogSpecs() {
  const registry = getEffectiveOrderflowSourceRegistry();
  const preferredOrder = ["public-mempool", "mev-blocker"];
  const specs = [];
  const seenFiles = new Set();
  const pushSpec = (file, channel) => {
    if (!file || !channel || seenFiles.has(file)) return;
    seenFiles.add(file);
    specs.push(Object.freeze({ file, channel }));
  };
  const orderedSourceSpecs = [
    ...preferredOrder.map((id) => registry[id]).filter(Boolean),
    ...Object.values(registry).filter((s) => !preferredOrder.includes(s.id)),
  ];
  for (const spec of orderedSourceSpecs) {
    pushSpec(spec.shadowLogFile, spec.victimReplayChannel);
    for (const companion of spec.companionShadowLogs ?? []) {
      pushSpec(companion.file, companion.victimReplayChannel);
    }
  }
  return Object.freeze(specs);
}

export function resolveAllowedRunShadowLogFiles() {
  const registry = getEffectiveOrderflowSourceRegistry();
  const files = new Set();
  for (const spec of Object.values(registry)) {
    if (spec.shadowLogFile) files.add(spec.shadowLogFile);
    for (const companion of spec.companionShadowLogs ?? []) {
      if (companion.file) files.add(companion.file);
    }
  }
  return Object.freeze([...files]);
}

const BACKRUN_AUTH_ENV_KEYS = Object.freeze([
  "SEARCHER_BACKRUN_TRIGGER",
  "SEARCHER_BACKRUN_ALLOW_LIVE",
  "SEARCHER_BUILDER_STATE_STREAM_LIVE",
  "SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM",
  "SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE",
  "SEARCHER_BACKRUN_SHADOW_LOG",
  "SEARCHER_PUBLIC_MEMPOOL_SHADOW_LOG",
  "SEARCHER_STATE_STREAM_SHADOW_LOG",
  "SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_SHADOW_LOG",
  "SEARCHER_SERVO_SHADOW_LOG",
]);

export function stripInheritedBackrunLiveAuthEnv(record) {
  const out = { ...record };
  for (const key of BACKRUN_AUTH_ENV_KEYS) {
    delete out[key];
  }
  for (const spec of Object.values(getEffectiveOrderflowSourceRegistry())) {
    if (spec.credentialEnvKey) delete out[spec.credentialEnvKey];
    if (spec.enableEnvKey) delete out[spec.enableEnvKey];
    if (spec.shadowLogEnvKey) delete out[spec.shadowLogEnvKey];
    for (const companion of spec.companionShadowLogs ?? []) {
      if (companion.envKey) delete out[companion.envKey];
    }
  }
  return out;
}

export function buildStrategyLiveBackrunEnv(
  strategy,
  runDir,
  { pammOverlayMode = undefined, includeOffTrigger = false, enabledOptionalSources = [] } = {},
) {
  const entry = PRODUCTION_LIVE_STRATEGY_MATRIX[strategy];
  assert(entry !== undefined, `invalid strategy: ${strategy}`);
  const effectivePammOverlay = resolveStrategyPammOverlayMode(strategy, pammOverlayMode);
  if (strategy === "blockscan") {
    return includeOffTrigger ? { SEARCHER_BACKRUN_TRIGGER: "off" } : {};
  }
  const triggers = resolveStrategyOrderflowSources(strategy, { enabledOptionalSources });
  const triggerSet = new Set(triggers);
  const registry = getEffectiveOrderflowSourceRegistry();
  const out = {
    SEARCHER_BACKRUN_TRIGGER: triggers.join(","),
    SEARCHER_BACKRUN_ALLOW_LIVE: "1",
    SEARCHER_IDLE_GC: "0",
    SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL: "10",
    SEARCHER_STARTUP_BATCH_HOT_MAX_ITEMS_PER_CALL: "16",
    SEARCHER_STARTUP_BATCH_HOT_CALLS_PER_SIM: "2",
    SEARCHER_EACH_BLOCK_BATCH_ITEMS_PER_CALL: "10",
    SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY: "32",
    SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY: "80",
  };
  for (const spec of Object.values(registry)) {
    if (!triggerSet.has(spec.triggerToken)) continue;
    if (spec.enableEnvKey === "SEARCHER_BUILDER_STATE_STREAM_LIVE" && !entry.independentStateStream) {
      continue;
    }
    if (spec.enableEnvKey) {
      out[spec.enableEnvKey] = "1";
    }
    if (spec.shadowLogEnvKey && spec.shadowLogFile) {
      out[spec.shadowLogEnvKey] = join(runDir, spec.shadowLogFile);
    }
  }
  if (entry.allowsPublicPammOverlay) {
    out.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE = effectivePammOverlay;
    out.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM = effectivePammOverlay === "live" ? "1" : "0";
    for (const companion of registry["public-mempool"]?.companionShadowLogs ?? []) {
      out[companion.envKey] = join(runDir, companion.file);
    }
  }
  return out;
}

/** Post-enumeration defaults shared with diagnostic replay. No trigger, RPC,
 * authority, submission or historical source selection belongs here. */
export const PRODUCTION_EXECUTION_SETTINGS = Object.freeze({
  SEARCHER_BOTVM_RAW_ENTRY: "1",
  SEARCHER_BOTVM_STATIC_LOWERING: "1",
  SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD: "eth_simulateV1",
  SEARCHER_BLOCKSCAN_SOLVE_CONCURRENCY: "8",
  SEARCHER_BLOCKSCAN_SOLVER_QUOTE_CONCURRENCY: "256",
  SEARCHER_BLOCKSCAN_FINAL_SIM_CONCURRENCY: "8",
  SEARCHER_SOLVER_BATCH_PROBE: "1",
  SEARCHER_SOLVER_BATCH_ITEMS_PER_CALL: "4",
  SEARCHER_SOLVER_BATCH_CALLS_PER_SIM: "1",
  SEARCHER_BLOCKSCAN_SOLVER_PARALLEL_COARSE: "1",
  SEARCHER_BLOCKSCAN_SOLVER_TOP_K_AFTER_P: "32",
  SEARCHER_BLOCKSCAN_EARLY_SUBMIT: "1",
  SEARCHER_BLOCKSCAN_SINGLE_FUNDING_ENABLED: "1",
  SEARCHER_EV_GATE: "1",
  SEARCHER_BLOCKSCAN_PROFIT_MODE: PRODUCTION_DEFAULT_PROFIT_MODE,
  SEARCHER_BRIBE_BPS: "9900",
  SEARCHER_BRIBE_ALL_ABOVE_GAS: "0",
  SEARCHER_BRIBE_MODE: "coinbase-transfer",
  SEARCHER_BRIBE_GAS_BASIS: "measured-gas",
});

/**
 * Single canonical BlockScan & StartupBatchProbe pipeline configuration shared across:
 *   1. Sealed live startup releases (/opt/mev-cloud/manual-live/current/sql-live-policy.mjs)
 *   2. Unified acceptance dry-run supervisor (scripts/unified-acceptance-dryrun.mjs)
 *   3. Historical live / competitor-gap dry-run replay CLI (listener/src/searcher/live-dryrun-replay-cli.ts)
 */
export const PRODUCTION_STARTUP_PIPELINE_SETTINGS = Object.freeze({
  ...PRODUCTION_EXECUTION_SETTINGS,
  SEARCHER_TEST_DISABLE_DOTENV: "1",
  SEARCHER_CHAIN_ID: String(PRODUCTION_CHAIN_ID),
  SEARCHER_ENABLE_BLOCK_SCAN: "1",
  SEARCHER_LIVE_BACKEND: "rpc",
  SEARCHER_BLOCKSCAN_RUST_ENABLED: "1",
  SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND: "rust",
  SEARCHER_BLOCKSCAN_ENUMERATION_METHOD: "joint-dfs",
  SEARCHER_BLOCKSCAN_RUST_THREADS: "4",
  SEARCHER_BLOCKSCAN_MAX_HOPS: "6",
  SEARCHER_BLOCKSCAN_HOP_TOKENS_PER_STEP: "8",
  SEARCHER_EAGER_STATE_BACKEND: "0",
  SEARCHER_BLOCKSCAN_EAGER_STATE_BACKEND: "0",
  SEARCHER_STARTUP_BATCH_PROBE: "1",
  SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL: "4",
  SEARCHER_STARTUP_BATCH_HOT_CALLS_PER_SIM: "1",
  SEARCHER_STARTUP_BATCH_HOT_MAX_ITEMS: "2048",
  SEARCHER_STARTUP_BATCH_COLD_ITEMS_PER_CALL: "8",
  SEARCHER_STARTUP_BATCH_COLD_CALLS_PER_SIM: "2",
  SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY: "48",
  SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY: "48",
  SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY: "96",
  SEARCHER_BLOCKSCAN_ACTIVITY_MODE: "logs",
  SEARCHER_STATE_LATENCY_DIAGNOSTICS: "1",
  SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT: PRODUCTION_DEFAULT_WETH_INPUT,
  SEARCHER_BLOCKSCAN_EFFECTIVE_AMOUNT_CASCADE_ENABLED: "0",
  SEARCHER_BLOCKSCAN_N_MINUS_ONE_FALLBACK: "0",
  SEARCHER_BLOCKSCAN_MAX_CANDIDATES: "256",
  SEARCHER_BLOCKSCAN_REFINE_CANDIDATES: "512",
  SEARCHER_BLOCKSCAN_MAX_PREFIX_DRAWDOWN_BPS: "100",
  SEARCHER_BLOCKSCAN_MIN_SPREAD_BPS: "10",
  SEARCHER_BLOCKSCAN_ALLOW_REPEATED_POOLS_ENABLED: "0",
  SEARCHER_BLOCKSCAN_ALLOW_REPEATED_TOKENS_ENABLED: "0",
  SEARCHER_BLOCKSCAN_ALLOW_PROTOCOL_REPEATS_ENABLED: "1",
  SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: "1",
  SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER: "1",
  SEARCHER_EFFECTIVE_FAILURE_DISABLE_MODE: "startup-only",
  SEARCHER_RPC_THROTTLE_RETRIES_AT_ONE: "20",
  SEARCHER_RPC_THROTTLE_MAX_DELAY_MS: "8000",
  SEARCHER_BLOCKSCAN_STARTUP_PREWARM_BUDGET_MS: String(PRODUCTION_STARTUP_PREWARM_BUDGET_MS),
  SEARCHER_BLOCKSCAN_STARTUP_CATCHUP_SOURCE: "rpc",
  SEARCHER_PROTOCOL_ACCEPTANCE_ENFORCEMENT: "enforce",
});

function assertValidPublicEnvRecord(record) {
  const credentialKeys = new Set();
  for (const spec of Object.values(getEffectiveOrderflowSourceRegistry())) {
    if (spec.credentialEnvKey) credentialKeys.add(spec.credentialEnvKey);
  }
  for (const [key, value] of Object.entries(record)) {
    assert(typeof value === "string", `env value must be string for ${key}`);
    assert(
      !credentialKeys.has(key) &&
        !/PRIVATE_KEY|API_KEY|MEV_BLOCKER_KEY|RPC_URL|SECRET|PASSWORD/.test(key),
      `public config cannot include ${key}`,
    );
  }
}

export function buildSealedLiveSettings(overrides = {}) {
  const settings = {
    ...PRODUCTION_STARTUP_PIPELINE_SETTINGS,
    SEARCHER_DRY_RUN: "0",
    SEARCHER_SUBMIT: "1",
    SEARCHER_BLOCKSCAN_SUBMIT: "1",
    SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE: "0",
    SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: "0",
    MEV_LIVE_MAX_WALLET_ETH: PRODUCTION_MAX_WALLET_ETH,
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: "1",
    ...overrides,
  };
  assertValidPublicEnvRecord(settings);
  return Object.freeze(settings);
}

export function buildSealedLiveRunConfig({
  releaseDir,
  runDir,
  wallet,
  executor,
  discoveryToBlock,
  sqlInputPath,
  sqlInputSha256,
  familyEnv,
  baseSettings = buildSealedLiveSettings(),
  resumePrices = baseSettings.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED ?? "1",
  continuationDir = PRODUCTION_LIVE_CONTINUATION_DIR,
  solverInputsPath = "",
  strategy = "blockscan",
  pammOverlayMode = undefined,
  enabledOptionalSources = [],
}) {
  assert(
    resumePrices === "0" || resumePrices === "1",
    `invalid resumePrices: ${resumePrices}`,
  );
  assert(
    PRODUCTION_LIVE_STRATEGIES.includes(strategy),
    `invalid strategy: ${strategy}`,
  );
  const sanitizedBase = stripInheritedBackrunLiveAuthEnv(baseSettings);
  const strategyEnv = buildStrategyLiveBackrunEnv(strategy, runDir, {
    pammOverlayMode,
    includeOffTrigger: false,
    enabledOptionalSources,
  });
  const config = {
    ...sanitizedBase,
    ...familyEnv,
    BOTVM_OWNER: wallet,
    BOTVM_ADDRESS: executor,
    SEARCHER_DISCOVERY_TO_BLOCK: String(discoveryToBlock),
    SEARCHER_READY_ROOT: join(releaseDir, "runtime-input"),
    SEARCHER_SQL_LIVE_INPUT_PATH: sqlInputPath,
    SEARCHER_SQL_LIVE_INPUT_SHA256: sqlInputSha256,
    SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH: join(
      releaseDir,
      "acceptance/protocol-acceptance-receipt.json",
    ),
    SEARCHER_PROGRAM_BINDINGS_STATIC_DIR: join(releaseDir, "acceptance/program-bindings"),
    SEARCHER_PROGRAM_BINDINGS_CACHE_FILE: join(runDir, "program-bindings-cache.json"),
    SEARCHER_SQL_TOPOLOGY_CACHE_FILE: join(runDir, "sql-topology-cache.json"),
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: resumePrices,
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR: continuationDir,
    SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR: join(runDir, "startup-cache"),
    SEARCHER_REVM_SIM_BIN: join(releaseDir, "runtime/listener/revm-sim/target/release/revm-sim"),
    SEARCHER_EVENTS_PATH: join(runDir, "events.jsonl"),
    SEARCHER_BLOCKSCAN_MID_HISTORY_PATH: "",
    SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH: join(runDir, "routes.jsonl"),
    SEARCHER_BLOCKSCAN_SOLVER_INPUTS_PATH: solverInputsPath,
    SEARCHER_BLOCKSCAN_SOLVER_INPUTS_MAX_BYTES: String(10 * 1024 ** 3),
    SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH: join(runDir, "reverts.jsonl"),
    SEARCHER_CREDIT_LIVE_MARKER_PATH:
      sanitizedBase.SEARCHER_ALLOW_CREDIT_FAMILIES === "0"
        ? join(runDir, "standing-credit-not-authorized")
        : join(runDir, "permit.json"),
    SEARCHER_LIVE_SESSION_PATH: join(runDir, "permit.json"),
    SEARCHER_LIVE_SESSION_ID: runDir.split("/").pop(),
    ...strategyEnv,
  };
  assertValidPublicEnvRecord(config);
  return config;
}

export function buildKeylessDryRunBaseSettings({
  botvmAddress = PRODUCTION_BOTVM_ADDRESS,
  botvmOwner = PRODUCTION_BOTVM_OWNER,
  codeOverride = "1",
  profitMode = PRODUCTION_DEFAULT_PROFIT_MODE,
  wethInput = PRODUCTION_DEFAULT_WETH_INPUT,
  resumePrices = "0",
  overrides = {},
} = {}) {
  assert(
    codeOverride === "0" || codeOverride === "1",
    "codeOverride must be '0' or '1'",
  );
  assert(
    profitMode === "positive-ev" || profitMode === "positive-gross-profit",
    `invalid profitMode: ${profitMode}`,
  );
  assert(/^\d+(?:\.\d{1,18})?$/.test(wethInput), `invalid wethInput: ${wethInput}`);
  assert(resumePrices === "0" || resumePrices === "1", `invalid resumePrices: ${resumePrices}`);

  const settings = {
    ...PRODUCTION_STARTUP_PIPELINE_SETTINGS,
    SEARCHER_DRY_RUN: "1",
    SEARCHER_SUBMIT: "0",
    SEARCHER_BLOCKSCAN_SUBMIT: "0",
    SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE: codeOverride,
    BOTVM_ADDRESS: botvmAddress,
    BOTVM_OWNER: botvmOwner,
    SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT: wethInput,
    SEARCHER_BLOCKSCAN_PROFIT_MODE: profitMode,
    ...(profitMode === "positive-gross-profit" ? { SEARCHER_PROFIT_HAIRCUT_BPS: "0" } : {}),
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: resumePrices,
    ...overrides,
  };
  assertValidPublicEnvRecord(settings);
  return Object.freeze(settings);
}

/**
 * Parse a comma-separated string or string iterable of selector/family tokens to delist via CLI
 * (accepts `0x12345678`, `12345678`, `execution:0x12345678:...`, or `SEARCHER_FAMILY_*_ENABLED`).
 */
export function parseDisabledSelectors(raw) {
  if (raw === undefined || raw === null || raw === "") return Object.freeze([]);
  const items =
    typeof raw === "string"
      ? raw.split(",")
      : Array.isArray(raw) || typeof raw[Symbol.iterator] === "function"
        ? [...raw]
        : [];
  const out = new Set();
  for (const part of items) {
    const trimmed = String(part).trim();
    if (!trimmed) continue;
    if (/^SEARCHER_FAMILY_[A-Z0-9_]+_ENABLED$/.test(trimmed)) {
      out.add(trimmed);
      continue;
    }
    const lower = trimmed.toLowerCase();
    const execMatch = /^execution:(0x[0-9a-f]{8})(?::|$)/.exec(lower);
    if (execMatch) {
      out.add(execMatch[1]);
      continue;
    }
    if (/^0x[0-9a-f]{8}$/.test(lower)) {
      out.add(lower);
      continue;
    }
    if (/^[0-9a-f]{8}$/.test(lower)) {
      out.add(`0x${lower}`);
      continue;
    }
    throw new Error(`Invalid selector in --disable-selectors: ${part}`);
  }
  return Object.freeze([...out].sort());
}

export function resolveDisabledSelectorEnvOverrides(venuesRoot, disabledSelectors) {
  const tokens = parseDisabledSelectors(disabledSelectors);
  if (tokens.length === 0) return Object.freeze({});
  const tokenSet = new Set(tokens);
  const resolvedVenuesRoot = resolve(venuesRoot);
  const envOverrides = {};
  for (const token of tokenSet) {
    if (token.startsWith("SEARCHER_FAMILY_")) {
      envOverrides[token] = "0";
    }
  }
  if (existsSync(resolvedVenuesRoot)) {
    for (const entry of readdirSync(resolvedVenuesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^selector-[0-9a-f]{8}-family$/.test(entry.name)) continue;
      const hex = entry.name.slice(9, 17);
      const selector = `0x${hex.toLowerCase()}`;
      const defPath = join(resolvedVenuesRoot, entry.name, `selector-${hex}.json`);
      const def = existsSync(defPath) ? JSON.parse(readFileSync(defPath, "utf8")) : null;
      const act = def?.activation ?? def?.production?.activation;
      const envKey =
        typeof act?.envKey === "string"
          ? act.envKey
          : `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED`;
      if (tokenSet.has(selector) || tokenSet.has(envKey)) {
        envOverrides[envKey] = "0";
      }
    }
  }
  for (const token of tokenSet) {
    if (/^0x[0-9a-f]{8}$/.test(token)) {
      const fallbackKey = `SEARCHER_FAMILY_SELECTOR_${token.slice(2).toUpperCase()}_ENABLED`;
      if (!Object.values(envOverrides).length || !(fallbackKey in envOverrides)) {
        // Ensure bare 0x######## without custom envKey is also explicitly zeroed if no custom envKey matched.
        const alreadyMapped = existsSync(
          join(resolvedVenuesRoot, `selector-${token.slice(2)}-family`),
        );
        if (!alreadyMapped) envOverrides[fallbackKey] = "0";
      }
    }
  }
  return Object.freeze(envOverrides);
}

/**
 * Derive family activation flags aligned 1:1 with the sealed startup package:
 * - swap/protocol/credit: enabled iff PASS in protocol-acceptance-receipt.json with matching semanticDigest (credit can be disabled via allowCredit=false or SEARCHER_ALLOW_CREDIT_FAMILIES=0)
 * - funding: retains manifest activation default
 * - disabledSelectors: explicit CLI delisting overrides (`--disable-selectors`) always force `"0"`
 * Falls back to adapted manifest activation only when enforceLaunchReady=false and no receipt exists on disk.
 */
export function resolveSealedPackageFamilyActivation({
  venuesRoot,
  acceptanceRoot = DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  receiptPath,
  currentHead,
  enforceLaunchReady = false,
  environment = {},
  disabledSelectors = [],
  allowCredit = environment.SEARCHER_ALLOW_CREDIT_FAMILIES !== "0",
  listenerSrcRoot = undefined,
  requireCapabilityFingerprints = false,
}) {
  const resolvedVenuesRoot = resolve(venuesRoot);
  const disabledTokens = new Set(parseDisabledSelectors(disabledSelectors));
  const effectiveReceiptPath = receiptPath
    ? resolve(receiptPath)
    : resolveAcceptanceLayout(acceptanceRoot).receiptFile;
  const receipt = existsSync(effectiveReceiptPath)
    ? readAcceptanceReceipt(effectiveReceiptPath)
    : null;
  if (enforceLaunchReady) {
    assert(receipt, `missing protocol acceptance receipt at ${effectiveReceiptPath}`);
  }

  const adaptedFamilies = discoverAdaptedSelectorFamilies(resolvedVenuesRoot, {});
  const adaptedBySelector = new Map(
    adaptedFamilies.map((family) => [family.selector.toLowerCase(), family]),
  );

  const familyEnv = {};
  const activeSelectors = [];

  for (const entry of readdirSync(resolvedVenuesRoot, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory() || !/^selector-[0-9a-f]{8}-family$/.test(entry.name)) continue;
    const hex = entry.name.slice(9, 17);
    const selector = `0x${hex.toLowerCase()}`;
    const familyDir = join(resolvedVenuesRoot, entry.name);
    const defPath = join(familyDir, `selector-${hex}.json`);
    if (!existsSync(defPath)) continue;
    const def = JSON.parse(readFileSync(defPath, "utf8"));
    const act = def.activation ?? def.production?.activation;
    const envKey =
      typeof act?.envKey === "string"
        ? act.envKey
        : `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED`;

    if (disabledTokens.has(selector) || disabledTokens.has(envKey)) {
      familyEnv[envKey] = "0";
      continue;
    }

    if (!enforceLaunchReady && (environment[envKey] === "0" || environment[envKey] === "1")) {
      familyEnv[envKey] = environment[envKey];
      if (
        environment[envKey] === "1" &&
        (def.domain === "swap" ||
          def.domain === "protocol" ||
          def.domain === "claim" ||
          def.domain === "credit")
      ) {
        activeSelectors.push(selector);
      }
      continue;
    }

    if (def.domain === "funding") {
      familyEnv[envKey] = act?.enabled ? "1" : "0";
    } else if (def.domain === "credit" && !allowCredit) {
      familyEnv[envKey] = "0";
    } else if (receipt) {
      const adapted = adaptedBySelector.get(selector);
      const rec = receipt.families?.[selector];
      const pass = Boolean(
        adapted &&
          rec &&
          rec.status === "PASS" &&
          rec.semanticDigest === adapted.semanticDigest,
      );
      familyEnv[envKey] = pass ? "1" : "0";
      if (pass) activeSelectors.push(selector);
    } else {
      const enabled = Boolean(act?.enabled) && adaptedBySelector.has(selector);
      familyEnv[envKey] = enabled ? "1" : "0";
      if (enabled) activeSelectors.push(selector);
    }
  }

  activeSelectors.sort();
  let readiness = null;
  if (enforceLaunchReady) {
    const verifyHead = currentHead ?? receipt.tableAnchorBlock;
    readiness = assertProtocolAcceptanceLaunchReady({
      venuesRoot: resolvedVenuesRoot,
      receiptPath: effectiveReceiptPath,
      currentHead: verifyHead,
      environment: familyEnv,
      enforcement: "enforce",
      ...(listenerSrcRoot !== undefined ? { listenerSrcRoot } : {}),
      ...(requireCapabilityFingerprints ? { requireCapabilityFingerprints: true } : {}),
    });
    assert(
      readiness.passed &&
        readiness.violations.length === 0 &&
        readiness.activeCount === activeSelectors.length &&
        activeSelectors.length > 0,
      `protocol acceptance launch readiness failed (${readiness.violations.join("; ")})`,
    );
  }

  return Object.freeze({
    activeSelectors: Object.freeze(activeSelectors),
    familyEnv: Object.freeze(familyEnv),
    discoveryToBlock: receipt?.tableAnchorBlock ?? null,
    discoveryHash: receipt?.tableAnchorBlockHash ?? null,
    receipt,
    readiness,
  });
}

export function verifySealedPackageAcceptedFamilies({
  releaseDir,
  activationDoc,
  currentHead,
  listenerSrcRoot = undefined,
  requireCapabilityFingerprints = false,
}) {
  const venuesRoot = join(releaseDir, "runtime/listener/src/searcher/venues/selector-native");
  const receiptPath = join(releaseDir, "acceptance/protocol-acceptance-receipt.json");
  const candidateSrcRoot = listenerSrcRoot ?? join(releaseDir, "runtime/listener/src");
  const effectiveListenerSrcRoot = existsSync(candidateSrcRoot) ? candidateSrcRoot : undefined;
  const readiness = assertProtocolAcceptanceLaunchReady({
    venuesRoot,
    receiptPath,
    currentHead,
    environment: activationDoc.familyEnv,
    enforcement: "enforce",
    ...(effectiveListenerSrcRoot !== undefined ? { listenerSrcRoot: effectiveListenerSrcRoot } : {}),
    ...(requireCapabilityFingerprints ? { requireCapabilityFingerprints: true } : {}),
  });
  const active = discoverAdaptedSelectorFamilies(venuesRoot, activationDoc.familyEnv).filter(
    (f) => f.enabled,
  );
  assert(
    active.every(
      (f) =>
        f.domain === "swap" ||
        f.domain === "protocol" ||
        f.domain === "claim" ||
        f.domain === "credit",
    ),
  );
  assert.deepEqual(
    active.map((f) => f.selector).sort(),
    [...activationDoc.activeSelectors].sort(),
  );
  assert(
    readiness.passed &&
      readiness.activeCount === activationDoc.activeSelectors.length &&
      readiness.activeCount > 0,
  );
  return readiness;
}

/**
 * Apply sealed startup package settings + acceptance PASS family activation onto a replay process environment,
 * preserving caller env overrides for tunable flags while hard-locking dry-run safety invariants and explicit CLI flags.
 */
export function applyReplayStartupEnvFromPackage({
  env = process.env,
  botvmAddress = PRODUCTION_BOTVM_ADDRESS,
  botvmOwner = PRODUCTION_BOTVM_OWNER,
  codeOverride = "1",
  profitMode = PRODUCTION_DEFAULT_PROFIT_MODE,
  wethInput = PRODUCTION_DEFAULT_WETH_INPUT,
  isPrefixReplay = false,
  maxHops,
  venuesRoot,
  acceptanceRoot = env.SEARCHER_PROTOCOL_ACCEPTANCE_ROOT ?? DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  releaseDir = undefined,
  exactReproduction = false,
  disabledSelectors = [],
  packageFamilyEnv,
  startupRevertFilter,
}) {
  const prefixConcurrencyOverrides = isPrefixReplay
    ? {
        SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY: "4",
        SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY: "6",
        SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY: "10",
        SEARCHER_BLOCKSCAN_SOLVER_QUOTE_CONCURRENCY: "16",
        SEARCHER_BLOCKSCAN_FINAL_SIM_CONCURRENCY: "4",
      }
    : {};
  const replayOfflineBudgetDefaults = {
    SEARCHER_BLOCKSCAN_PASS_BUDGET_MS: "120000",
    SEARCHER_BLOCKSCAN_LARGE_GRAPH_PASS_BUDGET_MS: "120000",
    SEARCHER_BLOCKSCAN_STATE_HOT_FAMILY_BUDGET_MS: "30000",
    SEARCHER_REVM_TIMEOUT_MS: "180000",
  };

  const baseSettings = buildKeylessDryRunBaseSettings({
    botvmAddress,
    botvmOwner,
    codeOverride,
    profitMode,
    wethInput,
    overrides: {
      SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: startupRevertFilter ?? "0",
      ...prefixConcurrencyOverrides,
      ...replayOfflineBudgetDefaults,
    },
  });

  const hardLockedKeys = new Set([
    "SEARCHER_TEST_DISABLE_DOTENV",
    "SEARCHER_DRY_RUN",
    "SEARCHER_SUBMIT",
    "SEARCHER_BLOCKSCAN_SUBMIT",
    "SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE",
    "SEARCHER_CHAIN_ID",
    "BOTVM_ADDRESS",
    "BOTVM_OWNER",
    "SEARCHER_ENABLE_BLOCK_SCAN",
    "SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT",
    "SEARCHER_BLOCKSCAN_PROFIT_MODE",
  ]);

  for (const [key, value] of Object.entries(baseSettings)) {
    if (key === "SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED") continue;
    if (hardLockedKeys.has(key)) {
      env[key] = value;
    } else {
      env[key] ??= value;
    }
  }

  if (maxHops !== undefined) {
    env.SEARCHER_BLOCKSCAN_MAX_HOPS = String(maxHops);
  }

  const disabledOverrides = resolveDisabledSelectorEnvOverrides(venuesRoot, disabledSelectors);
  const disabledSet = new Set(parseDisabledSelectors(disabledSelectors));
  const sealedReleaseActivation = releaseDir ? readSealedReleaseActivation(releaseDir) : null;
  if (releaseDir && exactReproduction && !sealedReleaseActivation) {
    throw new Error(
      `Exact historical reproduction requires sealed release activation at ${join(resolve(releaseDir), "acceptance/activation.json")}; cannot fall back to current workspace acceptance`,
    );
  }
  if (sealedReleaseActivation) {
    const pinnedEnv = {};
    if (venuesRoot && existsSync(resolve(venuesRoot))) {
      const resolvedVenuesRoot = resolve(venuesRoot);
      for (const entry of readdirSync(resolvedVenuesRoot, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (!entry.isDirectory() || !/^selector-[0-9a-f]{8}-family$/.test(entry.name)) continue;
        const hex = entry.name.slice(9, 17);
        const defPath = join(resolvedVenuesRoot, entry.name, `selector-${hex}.json`);
        if (!existsSync(defPath)) continue;
        const def = JSON.parse(readFileSync(defPath, "utf8"));
        if (def?.domain === "funding") continue;
        const act = def?.activation ?? def?.production?.activation;
        const envKey =
          typeof act?.envKey === "string"
            ? act.envKey
            : `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED`;
        if (!(envKey in sealedReleaseActivation.familyEnv)) {
          env[envKey] = "0";
          pinnedEnv[envKey] = "0";
        }
      }
    }
    for (const [key, value] of Object.entries(sealedReleaseActivation.familyEnv)) {
      env[key] = value;
      pinnedEnv[key] = value;
    }
    for (const [key, value] of Object.entries(disabledOverrides)) {
      env[key] = value;
      pinnedEnv[key] = value;
    }
    const effectiveActiveSelectors = sealedReleaseActivation.activeSelectors.filter(
      (sel) => !disabledSet.has(sel),
    );
    const releaseReceiptPath = join(
      resolve(releaseDir),
      PRODUCTION_RELEASE_ARTIFACT_SPECS.acceptanceDirRel,
      PRODUCTION_RELEASE_ARTIFACT_SPECS.acceptanceReceiptFileName,
    );
    const releaseReceipt = existsSync(releaseReceiptPath)
      ? readAcceptanceReceipt(releaseReceiptPath)
      : null;
    return Object.freeze({
      activeSelectors: Object.freeze(effectiveActiveSelectors),
      familyEnv: Object.freeze(pinnedEnv),
      discoveryToBlock: sealedReleaseActivation.discoveryToBlock,
      discoveryHash: sealedReleaseActivation.discoveryHash,
      receipt: releaseReceipt,
      readiness: null,
      pinnedFromReleaseActivation: true,
    });
  }

  if (packageFamilyEnv && typeof packageFamilyEnv === "object") {
    for (const [key, value] of Object.entries(packageFamilyEnv)) {
      if (value === "0" || value === "1") {
        env[key] ??= value;
      }
    }
  }

  const activation = resolveSealedPackageFamilyActivation({
    venuesRoot,
    acceptanceRoot,
    enforceLaunchReady: false,
    environment: env,
    disabledSelectors,
  });
  for (const [key, value] of Object.entries(activation.familyEnv)) {
    env[key] ??= value;
  }
  for (const [key, value] of Object.entries(disabledOverrides)) {
    env[key] = value;
  }
  return activation;
}

export function decodeContinuationEnvelope(filePath, verifyChecksum = false) {
  const bytes = readFileSync(filePath);
  assert(bytes.length > 65 && bytes[64] === 10, `invalid continuation envelope: ${filePath}`);
  if (verifyChecksum) {
    const expected = bytes.subarray(0, 64).toString("utf8");
    const actual = createHash("sha256").update(bytes.subarray(65)).digest("hex");
    assert.equal(actual, expected, `continuation checksum mismatch: ${filePath}`);
  }
  return deserialize(bytes.subarray(65));
}

/**
 * Inspect a live-continuation journal directory, either against an optional sealed handoff receipt
 * or dynamically (for `shared-live-journal` cross-Ready continuation).
 * Validates current.bin, baseline-*.bin, and the full hash-chained delta-*.bin tip.
 */
export function inspectLiveContinuationJournal(continuationDir, handoffTable = null) {
  const hasHandoff = handoffTable !== null && handoffTable !== undefined;
  if (hasHandoff) {
    assert(
      typeof handoffTable.price?.identity === "string" &&
        /^[a-f0-9]{64}$/.test(handoffTable.price.identity) &&
        Number.isSafeInteger(handoffTable.raw?.number) &&
        typeof handoffTable.raw?.hash === "string" &&
        /^0x[a-f0-9]{64}$/i.test(handoffTable.raw.hash),
      "valid handoffTable required to inspect continuation journal",
    );
  }
  const currentPath = join(continuationDir, "current.bin");
  if (!existsSync(continuationDir) || !existsSync(currentPath)) {
    return hasHandoff
      ? { status: "needs-seed", tip: handoffTable.price, headSequence: 0 }
      : { status: "empty", tip: null, identity: null, baselineBlock: null, headSequence: 0 };
  }
  const cur = decodeContinuationEnvelope(currentPath, true);
  assert.equal(cur?.version, 2, "invalid current.bin envelope version");
  if (cur.pointer === null) {
    return hasHandoff
      ? { status: "needs-seed", tip: handoffTable.price, headSequence: 0 }
      : { status: "empty", tip: null, identity: null, baselineBlock: null, headSequence: 0 };
  }
  const ptr = cur.pointer;
  assert(
    ptr.version === 2 && typeof ptr.identity === "string" && /^[a-f0-9]{64}$/.test(ptr.identity),
    "invalid continuation journal pointer",
  );
  if (hasHandoff) {
    assert(ptr.identity === handoffTable.price.identity, "continuation journal identity mismatch");
  }
  const expectedIdentity = hasHandoff ? handoffTable.price.identity : ptr.identity;
  const baselineFile = ptr.baseline?.file;
  assert(
    typeof baselineFile === "string" && /^[a-zA-Z0-9.-]+$/.test(baselineFile),
    "invalid continuation baseline filename",
  );
  const baselinePath = join(continuationDir, baselineFile);
  assert(existsSync(baselinePath), `missing continuation baseline: ${baselineFile}`);
  let baselineBlock;
  let baselineSourceHash;
  let baselineGeneration;
  let rawNumber;
  let rawHash;
  {
    const baselineBytes = readFileSync(baselinePath);
    assert(
      baselineBytes.length > 65 &&
        baselineBytes[64] === 10 &&
        baselineBytes.subarray(0, 64).toString("utf8") === ptr.baseline.digest,
      `continuation baseline digest mismatch: ${baselineFile}`,
    );
    let baseline = decodeContinuationEnvelope(baselinePath, true);
    if (ptr.baseline.historical) {
      const histFile = ptr.baseline.historical.file;
      assert(
        typeof histFile === "string" && /^[a-zA-Z0-9.-]+$/.test(histFile),
        "invalid historical continuation baseline filename",
      );
      const histPath = join(continuationDir, histFile);
      assert(existsSync(histPath), `missing historical continuation baseline: ${histFile}`);
      const histBytes = readFileSync(histPath);
      assert.equal(
        createHash("sha256").update(histBytes).digest("hex"),
        ptr.baseline.historical.digest,
        "historical continuation baseline checksum mismatch",
      );
      const histObj = deserialize(histBytes);
      assert(histObj?.version === 1 && baseline?.version === 1, "historical baseline version mismatch");
      baseline = { ...baseline, pricing: histObj.pricing };
    }
    assert(
      baseline?.version === 1 && baseline.identity === expectedIdentity,
      "continuation baseline identity mismatch",
    );
    rawNumber = baseline.pricing?.raw?.sourceBlock;
    rawHash = baseline.pricing?.raw?.sourceBlockHash?.toLowerCase();
    baselineBlock = baseline.pricing?.pricing?.sourceBlock;
    baselineSourceHash = baseline.pricing?.pricing?.sourceBlockHash?.toLowerCase();
    baselineGeneration = baseline.pricing?.pricing?.generation;
  }
  assert(
    Number.isSafeInteger(rawNumber) && rawNumber > 0 && typeof rawHash === "string" && /^0x[a-f0-9]{64}$/.test(rawHash),
    "invalid continuation baseline raw source",
  );
  if (hasHandoff) {
    assert.equal(rawNumber, handoffTable.raw.number, "continuation baseline raw sourceBlock mismatch");
    assert.equal(rawHash, handoffTable.raw.hash.toLowerCase(), "continuation baseline raw sourceBlockHash mismatch");
  }

  const expectedBaselineDigest = createHash("sha256")
    .update(JSON.stringify(ptr.baseline))
    .digest("hex");
  let tipDeltaSource = null;
  let head = ptr.head;
  let expectedSequence = head?.sequence ?? null;
  while (head) {
    assert(
      Number.isSafeInteger(head.sequence) &&
        head.sequence > 0 &&
        head.sequence === expectedSequence,
      "invalid continuation delta sequence",
    );
    assert(
      typeof head.file === "string" && /^[a-zA-Z0-9.-]+$/.test(head.file),
      "invalid continuation delta filename",
    );
    const deltaPath = join(continuationDir, head.file);
    assert(existsSync(deltaPath), `missing continuation delta: ${head.file}`);
    {
      const deltaBytes = readFileSync(deltaPath);
      assert(
        deltaBytes.length > 65 &&
          deltaBytes[64] === 10 &&
          deltaBytes.subarray(0, 64).toString("utf8") === head.digest,
        `continuation delta digest mismatch: ${head.file}`,
      );
    }
    const rec = decodeContinuationEnvelope(deltaPath, true);
    assert(
      rec?.version === 2 &&
        rec.identity === expectedIdentity &&
        rec.sequence === head.sequence &&
        rec.baseline === expectedBaselineDigest,
      `corrupt continuation delta record: ${head.file}`,
    );
    if (tipDeltaSource === null) {
      tipDeltaSource = rec.delta?.source ?? null;
    }
    if (head.sequence === 1) {
      assert.equal(rec.previous, null, `sequence 1 delta must have null previous: ${head.file}`);
      break;
    }
    assert(
      rec.previous && rec.previous.sequence === head.sequence - 1,
      `broken delta previous chain at sequence ${head.sequence}`,
    );
    expectedSequence = head.sequence - 1;
    head = rec.previous;
  }

  const tip =
    ptr.head === null
      ? {
          number: baselineBlock,
          hash: baselineSourceHash,
          generation: baselineGeneration,
        }
      : {
          number: tipDeltaSource?.number,
          hash: tipDeltaSource?.hash?.toLowerCase(),
          generation: tipDeltaSource?.generation,
        };
  assert(
    Number.isSafeInteger(tip.number) &&
      tip.number >= rawNumber &&
      typeof tip.hash === "string" &&
      /^0x[a-f0-9]{64}$/.test(tip.hash) &&
      Number.isSafeInteger(tip.generation) &&
      tip.generation >= 1,
    "invalid continuation journal tip",
  );
  return {
    status: "ready",
    identity: expectedIdentity,
    baselineBlock,
    raw: { number: rawNumber, hash: rawHash },
    tip,
    headSequence: ptr.head?.sequence ?? 0,
  };
}

export function resolveContinuationPinnedDiscoveryToBlock(continuationDir) {
  const currentPath = join(continuationDir, "current.bin");
  if (!existsSync(currentPath)) return null;
  const current = decodeContinuationEnvelope(currentPath);
  const baselineFile = current?.pointer?.baseline?.file;
  if (
    typeof baselineFile !== "string" ||
    !/^baseline-[A-Za-z0-9._-]+\.bin$/.test(baselineFile)
  ) {
    return null;
  }
  const baselinePath = join(continuationDir, baselineFile);
  if (!existsSync(baselinePath)) return null;
  const baseline = decodeContinuationEnvelope(baselinePath);
  const graphId = baseline?.pricing?.raw?.graph?.id;
  const match =
    typeof graphId === "string" ? graphId.match(/^blockscan:sql-edges:(\d+):/) : null;
  if (match) {
    const block = Number(match[1]);
    if (Number.isSafeInteger(block) && block > 0) return block;
  }
  const rawSourceBlock = baseline?.pricing?.raw?.sourceBlock;
  return Number.isSafeInteger(rawSourceBlock) && rawSourceBlock > 0 ? rawSourceBlock : null;
}

function readContinuationBoundsFast(
  continuationDir,
  hintedBaselineBlock = null,
  anchorBlock = null,
) {
  try {
    const currentPath = join(continuationDir, "current.bin");
    if (!existsSync(currentPath)) return null;
    const current = decodeContinuationEnvelope(currentPath);
    const ptr = current?.pointer;
    if (current?.version !== 2 || !ptr?.baseline?.file) return null;
    const baselinePath = join(continuationDir, ptr.baseline.file);
    if (!existsSync(baselinePath)) return null;

    let headBlock = null;
    if (ptr.head?.file) {
      const headPath = join(continuationDir, ptr.head.file);
      if (!existsSync(headPath)) return null;
      const headRec = decodeContinuationEnvelope(headPath);
      const recBlock =
        headRec?.delta?.pricing?.effectiveMids?.source?.number ?? headRec?.delta?.source?.number;
      if (Number.isSafeInteger(recBlock) && recBlock > 0) {
        headBlock = recBlock;
      }
    }

    const canTrustHint =
      Number.isSafeInteger(hintedBaselineBlock) &&
      hintedBaselineBlock > 0 &&
      (anchorBlock === null || hintedBaselineBlock <= anchorBlock);
    let baselineBlock = canTrustHint ? hintedBaselineBlock : null;
    let pinnedDiscoveryToBlock = null;
    if (baselineBlock === null) {
      const baseData = decodeContinuationEnvelope(baselinePath);
      baselineBlock =
        baseData?.pricing?.pricing?.effectiveMids?.source?.number ??
        baseData?.pricing?.pricing?.sourceBlock ??
        baseData?.pricing?.raw?.sourceBlock ??
        null;
      const graphId = baseData?.pricing?.raw?.graph?.id;
      const m = typeof graphId === "string" ? graphId.match(/^blockscan:sql-edges:(\d+):/) : null;
      pinnedDiscoveryToBlock = m
        ? Number(m[1])
        : (baseData?.pricing?.raw?.sourceBlock ?? null);
    }
    if (!Number.isSafeInteger(baselineBlock) || baselineBlock <= 0) return null;
    return {
      baselineBlock,
      headBlock: headBlock ?? baselineBlock,
      pinnedDiscoveryToBlock:
        Number.isSafeInteger(pinnedDiscoveryToBlock) && pinnedDiscoveryToBlock > 0
          ? pinnedDiscoveryToBlock
          : null,
    };
  } catch {
    return null;
  }
}

function readVenueFamilyMetaList(venuesRoot) {
  if (!venuesRoot) return null;
  const resolvedRoot = resolve(venuesRoot);
  if (!existsSync(resolvedRoot)) return null;
  const list = [];
  for (const entry of readdirSync(resolvedRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^selector-[0-9a-f]{8}-family$/.test(entry.name)) continue;
    const hex = entry.name.slice(9, 17);
    const defPath = join(resolvedRoot, entry.name, `selector-${hex}.json`);
    if (!existsSync(defPath)) continue;
    try {
      const def = JSON.parse(readFileSync(defPath, "utf8"));
      const act = def?.activation ?? def?.production?.activation;
      const envKey =
        typeof act?.envKey === "string"
          ? act.envKey
          : `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED`;
      list.push({ selector: `0x${hex.toLowerCase()}`, domain: def?.domain, envKey });
    } catch {
      // Ignore malformed manifest in partial fixture.
    }
  }
  return list.length > 0 ? list : null;
}

function extractFamilyEnvAndActiveCount(configObj, venueMetaList = null) {
  const familyEnv = {};
  let activeEnvCount = 0;
  for (const [key, value] of Object.entries(configObj ?? {})) {
    if (/^SEARCHER_FAMILY_[A-Z0-9_]+_ENABLED$/.test(key) && (value === "0" || value === "1")) {
      familyEnv[key] = value;
      if (value === "1" && !/_FLASH_ENABLED$/.test(key)) {
        activeEnvCount++;
      }
    }
  }
  if (venueMetaList) {
    let activeSelectorCount = 0;
    for (const item of venueMetaList) {
      if (item.domain === "funding") continue;
      if (familyEnv[item.envKey] === "1") activeSelectorCount++;
    }
    return { familyEnv, activeFamilyCount: activeSelectorCount };
  }
  return { familyEnv, activeFamilyCount: activeEnvCount };
}

/**
 * Resolve the best matching startup package + its corresponding warm price table covering `anchorBlock`.
 * Priority:
 *   1. Recent Live & DryRun runs whose price continuation covers `anchorBlock` (`baselineBlock <= anchorBlock`),
 *      preferring the package with MORE active/listed protocols (`activeFamilyCount` descending), then recency;
 *   2. Canonical acceptance startup package (`/opt/mev-cloud/protocol-acceptance/tables/edges` +
 *      `/opt/mev-cloud/protocol-acceptance/tables/prices/live-state`) when its price table covers `anchorBlock`.
 */
export function resolvePreferredStartupPackageBinding({
  repoRoot,
  venuesRoot,
  acceptanceRoot = DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  anchorBlock,
  strictCutoff = false,
  maxAgeBlocks = ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
  dryRunRunsRoot = repoRoot ? join(repoRoot, "logs/unified-dryrun-runs") : null,
  liveRunsRoot = "/opt/mev-cloud/manual-live/runs",
  liveContinuationDir = PRODUCTION_LIVE_CONTINUATION_DIR,
}) {
  const candidates = [];
  const venueMetaList = readVenueFamilyMetaList(venuesRoot);

  const checkEdgesDirUsable = (edgesDir) => {
    try {
      const sqlFile = join(edgesDir, "sql-live-input.json");
      if (!existsSync(sqlFile)) return null;
      const doc = JSON.parse(readFileSync(sqlFile, "utf8"));
      const toBlock = doc?.swaps?.toBlock;
      if (!Number.isSafeInteger(toBlock) || toBlock <= 0) return null;
      if (strictCutoff && toBlock > anchorBlock) return null;
      return { sqlFile, toBlock };
    } catch {
      return null;
    }
  };

  // 1. Inspect recent unified-acceptance-dryrun package + its price-continuation table
  if (dryRunRunsRoot && existsSync(dryRunRunsRoot)) {
    try {
      const contDir = join(dryRunRunsRoot, "price-continuation");
      const runNames = readdirSync(dryRunRunsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith("dryrun-"))
        .map((d) => d.name)
        .sort();
      const latestRunName = runNames.at(-1);
      if (latestRunName && existsSync(join(contDir, "current.bin"))) {
        const latestRunDir = join(dryRunRunsRoot, latestRunName);
        const manifest = readJsonSafe(join(latestRunDir, "run-manifest.json"));
        const progress = readJsonSafe(join(latestRunDir, "progress.json"));
        const sqlInputPath = manifest?.config?.SEARCHER_SQL_LIVE_INPUT_PATH;
        const edgesDir = typeof sqlInputPath === "string" ? dirname(sqlInputPath) : null;
        const edgesMeta = edgesDir ? checkEdgesDirUsable(edgesDir) : null;
        if (manifest?.config && edgesMeta) {
          const hintedBaseline = progress?.pricePublication?.sourceBlock ?? null;
          const bounds = readContinuationBoundsFast(contDir, hintedBaseline, anchorBlock);
          if (
            bounds &&
            bounds.baselineBlock <= anchorBlock &&
            anchorBlock - bounds.baselineBlock <= maxAgeBlocks
          ) {
            const { familyEnv, activeFamilyCount } = extractFamilyEnvAndActiveCount(
              manifest.config,
              venueMetaList,
            );
            const disc = Number(manifest.config.SEARCHER_DISCOVERY_TO_BLOCK ?? 0);
            candidates.push({
              tier: 1,
              kind: "recent-dryrun",
              label: latestRunName,
              edgesDir,
              continuationDir: contDir,
              bindingsCacheFile: existsSync(join(latestRunDir, "program-bindings-cache.json"))
                ? join(latestRunDir, "program-bindings-cache.json")
                : null,
              topologyCacheFile: existsSync(join(contDir, "topology-fold-cache.json"))
                ? join(contDir, "topology-fold-cache.json")
                : null,
              familyEnv,
              activeFamilyCount,
              startupRevertFilter:
                manifest.config.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER ?? "1",
              discoveryToBlock:
                Number.isSafeInteger(disc) && disc > 0
                  ? disc
                  : bounds.pinnedDiscoveryToBlock,
              baselineBlock: bounds.baselineBlock,
              headBlock: bounds.headBlock,
            });
          }
        }
      }
    } catch {
      // Ignore unreadable dryrun directory.
    }
  }

  // 2. Inspect recent manual-live run package + its continuation price table (when accessible)
  if (liveRunsRoot && existsSync(liveRunsRoot)) {
    try {
      const liveNames = readdirSync(liveRunsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith("live-"))
        .map((d) => d.name)
        .sort();
      for (const liveName of liveNames.slice(-3).reverse()) {
        const liveRunDir = join(liveRunsRoot, liveName);
        const liveCfg = readJsonSafe(join(liveRunDir, "config.json"));
        if (!liveCfg) continue;
        const sqlInputPath = liveCfg.SEARCHER_SQL_LIVE_INPUT_PATH;
        const edgesDir = typeof sqlInputPath === "string" ? dirname(sqlInputPath) : null;
        const edgesMeta = edgesDir ? checkEdgesDirUsable(edgesDir) : null;
        if (!edgesMeta) continue;
        const candidateContDirs = [
          liveCfg.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR,
          join(liveRunDir, "continuation"),
          liveContinuationDir,
        ].filter((p) => typeof p === "string" && p.length > 0);
        let chosenCont = null;
        let chosenBounds = null;
        for (const cDir of candidateContDirs) {
          const b = readContinuationBoundsFast(cDir, null, anchorBlock);
          if (
            b &&
            b.baselineBlock <= anchorBlock &&
            anchorBlock - b.baselineBlock <= maxAgeBlocks
          ) {
            chosenCont = cDir;
            chosenBounds = b;
            break;
          }
        }
        if (!chosenCont || !chosenBounds) continue;
        const { familyEnv, activeFamilyCount } = extractFamilyEnvAndActiveCount(
          liveCfg,
          venueMetaList,
        );
        const disc = Number(liveCfg.SEARCHER_DISCOVERY_TO_BLOCK ?? 0);
        candidates.push({
          tier: 1,
          kind: "recent-live",
          label: liveName,
          edgesDir,
          continuationDir: chosenCont,
          bindingsCacheFile: existsSync(join(liveRunDir, "program-bindings-cache.json"))
            ? join(liveRunDir, "program-bindings-cache.json")
            : null,
          topologyCacheFile: existsSync(join(liveRunDir, "sql-topology-cache.json"))
            ? join(liveRunDir, "sql-topology-cache.json")
            : null,
          familyEnv,
          activeFamilyCount,
          startupRevertFilter: "0",
          discoveryToBlock:
            Number.isSafeInteger(disc) && disc > 0
              ? disc
              : chosenBounds.pinnedDiscoveryToBlock,
          baselineBlock: chosenBounds.baselineBlock,
          headBlock: chosenBounds.headBlock,
        });
        break;
      }
    } catch {
      // Ignore permission-restricted /opt/mev-cloud/manual-live/runs when run as non-root.
    }
  }

  // 3. Inspect canonical acceptance startup package + its tables/prices/live-state price table
  try {
    const layout = resolveAcceptanceLayout(acceptanceRoot);
    const edgesMeta = checkEdgesDirUsable(layout.edgesDir);
    const accContDir = join(layout.pricesDir, "live-state", "continuation");
    const accMeta = readJsonSafe(layout.priceMetaFile);
    const hintedAnchor = Number.isSafeInteger(accMeta?.anchorBlock) ? accMeta.anchorBlock : null;
    const bounds = edgesMeta
      ? readContinuationBoundsFast(accContDir, hintedAnchor, anchorBlock)
      : null;
    if (
      edgesMeta &&
      bounds &&
      bounds.baselineBlock <= anchorBlock &&
      anchorBlock - bounds.baselineBlock <= maxAgeBlocks
    ) {
      const act = resolveSealedPackageFamilyActivation({
        venuesRoot,
        acceptanceRoot,
        enforceLaunchReady: false,
      });
      candidates.push({
        tier: 2,
        kind: "acceptance-package",
        label: layout.root,
        edgesDir: layout.edgesDir,
        continuationDir: accContDir,
        bindingsCacheFile: existsSync(layout.programBindingsCacheFile)
          ? layout.programBindingsCacheFile
          : null,
        topologyCacheFile: existsSync(
          join(layout.pricesDir, "live-state", "sql-topology-cache.json"),
        )
          ? join(layout.pricesDir, "live-state", "sql-topology-cache.json")
          : null,
        familyEnv: act.familyEnv,
        activeFamilyCount: act.activeSelectors.length,
        startupRevertFilter: "0",
        discoveryToBlock: bounds.pinnedDiscoveryToBlock ?? bounds.baselineBlock,
        baselineBlock: bounds.baselineBlock,
        headBlock: bounds.headBlock,
      });
    }
  } catch {
    // Ignore missing acceptance package in offline unit fixtures.
  }

  if (candidates.length === 0) return null;

  // Prefer recent live/dryrun (tier 1) over raw acceptance baseline (tier 2);
  // within the same tier, prefer MORE active/listed protocols (activeFamilyCount desc),
  // then closer/more recent continuation headBlock desc.
  candidates.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (b.activeFamilyCount !== a.activeFamilyCount) {
      return b.activeFamilyCount - a.activeFamilyCount;
    }
    return b.headBlock - a.headBlock;
  });

  return Object.freeze(candidates[0]);
}

function readJsonSafe(file) {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeJsonAtomic(file, value, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode });
  renameSync(tmp, file);
}

export function seedBindingsCacheFromContinuation(continuationDir, destBindingsCache) {
  const currentPath = join(continuationDir, "current.bin");
  if (!existsSync(currentPath)) return;
  const current = decodeContinuationEnvelope(currentPath);
  const pointer = current?.pointer;
  if (!pointer?.baseline?.file) return;
  const baselinePath = join(continuationDir, pointer.baseline.file);
  if (!existsSync(baselinePath)) return;

  const merged = new Map();
  if (existsSync(destBindingsCache)) {
    const prior = readJsonSafe(destBindingsCache);
    if (
      prior?.format === "selector-program-bindings-cache/v1" &&
      prior.bindings &&
      typeof prior.bindings === "object"
    ) {
      for (const [k, v] of Object.entries(prior.bindings)) {
        if (v && typeof v.programKey === "string") merged.set(k, v);
      }
    }
  }

  const recordRow = (edgeId, row) => {
    const v = row?.executionVerification?.variantId;
    if (
      typeof edgeId === "string" &&
      typeof v === "string" &&
      v.startsWith("sql-source-template:v1:")
    ) {
      const programKey = `parameters:${v.slice("sql-source-template:v1:".length)}`;
      const prev = merged.get(edgeId);
      if (!prev || prev.programKey !== programKey) {
        merged.set(
          edgeId,
          prev?.programId !== undefined
            ? { programKey, programId: prev.programId }
            : { programKey },
        );
      }
    }
  };

  // Walk delta chain newest-to-oldest WITHOUT retaining full delta envelopes in an array
  // (retaining hundreds of full decoded delta envelopes alongside baseline exceeds default 2 GiB V8 heap).
  const latestDeltaProgramKeyByEdge = new Map();
  let head = pointer.head;
  while (head && typeof head.file === "string") {
    const deltaPath = join(continuationDir, head.file);
    if (!existsSync(deltaPath)) break;
    const rec = decodeContinuationEnvelope(deltaPath);
    const updates = rec?.delta?.effective?.updates;
    if (Array.isArray(updates)) {
      for (let i = updates.length - 1; i >= 0; i--) {
        const item = updates[i];
        if (!Array.isArray(item) || item.length < 2) continue;
        const edgeId = item[0];
        if (typeof edgeId !== "string" || latestDeltaProgramKeyByEdge.has(edgeId)) continue;
        const v = item[1]?.executionVerification?.variantId;
        if (typeof v === "string" && v.startsWith("sql-source-template:v1:")) {
          latestDeltaProgramKeyByEdge.set(
            edgeId,
            `parameters:${v.slice("sql-source-template:v1:".length)}`,
          );
        }
      }
    }
    head = rec?.previous ?? null;
  }

  {
    const baseline = decodeContinuationEnvelope(baselinePath);
    const baseRows = baseline?.pricing?.pricing?.effectiveMids?.rows;
    if (baseRows && typeof baseRows[Symbol.iterator] === "function") {
      for (const [edgeId, row] of baseRows) {
        if (!latestDeltaProgramKeyByEdge.has(edgeId)) {
          recordRow(edgeId, row);
        }
      }
    }
  }

  for (const [edgeId, programKey] of latestDeltaProgramKeyByEdge) {
    const prev = merged.get(edgeId);
    if (!prev || prev.programKey !== programKey) {
      merged.set(
        edgeId,
        prev?.programId !== undefined ? { programKey, programId: prev.programId } : { programKey },
      );
    }
  }

  if (merged.size > 0) {
    const sorted = Object.fromEntries(
      [...merged.entries()].sort(([a], [b]) => a.localeCompare(b)),
    );
    writeJsonAtomic(destBindingsCache, {
      format: "selector-program-bindings-cache/v1",
      bindings: sorted,
    });
  }
}

export function seedBindingsCacheFromPriorRunCaches(
  runsDir,
  destBindingsCache,
  runDirPrefix = "dryrun-",
) {
  let entries;
  try {
    entries = readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const priorRunDirs = entries
    .filter((e) => e.isDirectory() && e.name.startsWith(runDirPrefix))
    .map((e) => e.name)
    .sort();
  if (priorRunDirs.length === 0) return;

  const merged = new Map();
  if (existsSync(destBindingsCache)) {
    const base = readJsonSafe(destBindingsCache);
    if (
      base?.format === "selector-program-bindings-cache/v1" &&
      base.bindings &&
      typeof base.bindings === "object"
    ) {
      for (const [k, v] of Object.entries(base.bindings)) {
        if (v && typeof v.programKey === "string") merged.set(k, v);
      }
    }
  }

  let added = false;
  for (const name of priorRunDirs.slice(-6)) {
    const candidatePath = join(runsDir, name, "program-bindings-cache.json");
    if (candidatePath === destBindingsCache || !existsSync(candidatePath)) continue;
    const doc = readJsonSafe(candidatePath);
    if (
      doc?.format === "selector-program-bindings-cache/v1" &&
      doc.bindings &&
      typeof doc.bindings === "object"
    ) {
      for (const [k, v] of Object.entries(doc.bindings)) {
        if (v && typeof v.programKey === "string") {
          merged.set(k, v);
          added = true;
        }
      }
    }
  }

  if (added && merged.size > 0) {
    const sorted = Object.fromEntries(
      [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    writeJsonAtomic(destBindingsCache, {
      format: "selector-program-bindings-cache/v1",
      bindings: sorted,
    });
  }
}

/**
 * Seed static program-bindings directory, program-bindings cache, and SQL topology cache
 * from the canonical acceptance layout (plus optional prior runs & continuation journal).
 */
export function seedStartupPackageBindingsAndCaches({
  acceptanceRoot = DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  acceptanceInputs,
  targetStaticBindingsDir,
  destBindingsCache,
  destTopologyCache,
  continuationDir,
  priorRunsDir,
  extraBindingsCacheFile,
  extraTopologyCacheFile,
}) {
  const layout = acceptanceInputs?.layout ?? resolveAcceptanceLayout(acceptanceRoot);
  const srcStaticDir = acceptanceInputs?.programBindingsDir ?? layout.programBindingsDir;
  const srcBindingsCache =
    acceptanceInputs?.programBindingsCacheFile ?? layout.programBindingsCacheFile;
  const srcTopologyCache = join(layout.pricesDir, "live-state", "sql-topology-cache.json");

  if (targetStaticBindingsDir && existsSync(srcStaticDir) && lstatSync(srcStaticDir).isDirectory()) {
    mkdirSync(targetStaticBindingsDir, { recursive: true, mode: 0o700 });
    cpSync(srcStaticDir, targetStaticBindingsDir, { recursive: true });
  }
  if (destBindingsCache && srcBindingsCache && existsSync(srcBindingsCache) && lstatSync(srcBindingsCache).isFile()) {
    mkdirSync(dirname(destBindingsCache), { recursive: true, mode: 0o700 });
    copyFileSync(srcBindingsCache, destBindingsCache);
  }
  if (destTopologyCache && existsSync(srcTopologyCache) && lstatSync(srcTopologyCache).isFile()) {
    mkdirSync(dirname(destTopologyCache), { recursive: true, mode: 0o700 });
    writeFileSync(destTopologyCache, readFileSync(srcTopologyCache), { mode: 0o600 });
  }
  if (
    destBindingsCache &&
    extraBindingsCacheFile &&
    existsSync(extraBindingsCacheFile) &&
    lstatSync(extraBindingsCacheFile).isFile()
  ) {
    mkdirSync(dirname(destBindingsCache), { recursive: true, mode: 0o700 });
    const baseDoc = readJsonSafe(destBindingsCache);
    const nextDoc = readJsonSafe(extraBindingsCacheFile);
    if (
      baseDoc?.format === "selector-program-bindings-cache/v1" &&
      nextDoc?.format === "selector-program-bindings-cache/v1" &&
      baseDoc.bindings &&
      nextDoc.bindings
    ) {
      writeJsonAtomic(destBindingsCache, {
        format: "selector-program-bindings-cache/v1",
        bindings: { ...baseDoc.bindings, ...nextDoc.bindings },
      });
    } else if (!existsSync(destBindingsCache)) {
      copyFileSync(extraBindingsCacheFile, destBindingsCache);
    }
  }
  if (
    destTopologyCache &&
    extraTopologyCacheFile &&
    existsSync(extraTopologyCacheFile) &&
    lstatSync(extraTopologyCacheFile).isFile()
  ) {
    mkdirSync(dirname(destTopologyCache), { recursive: true, mode: 0o700 });
    writeFileSync(destTopologyCache, readFileSync(extraTopologyCacheFile), { mode: 0o600 });
  }
  if (priorRunsDir && destBindingsCache) {
    seedBindingsCacheFromPriorRunCaches(priorRunsDir, destBindingsCache);
  }
  if (continuationDir && destBindingsCache) {
    seedBindingsCacheFromContinuation(continuationDir, destBindingsCache);
  }
  return Object.freeze({ destBindingsCache: destBindingsCache ?? null });
}
