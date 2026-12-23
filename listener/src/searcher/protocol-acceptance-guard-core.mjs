import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PROTOCOL_ACCEPTANCE_ROOT = "/opt/mev-cloud/protocol-acceptance";
export const ACCEPTANCE_REFRESH_INTERVAL_BLOCKS = 14400;
export const ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS = 21600;
export const ACCEPTANCE_RECEIPT_FILENAME = "protocol-acceptance-receipt.json";
export const PRICING_HASH_SCHEMA_VERSION = 2;
export const ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT = 85;
export const CLAIM_ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT = 75;
export const ACCEPTANCE_GATE2_MIN_QUOTED_PCT = 85;
export const CLAIM_ACCEPTANCE_SCHEMA_VERSION = 2;
export const ACCEPTANCE_CAPABILITY_MANIFEST_VERSION = 1;

const sha256Bytes = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sha256Json = (value) => sha256Bytes(Buffer.from(JSON.stringify(value), "utf8"));

function canonicalJsonString(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJsonString).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJsonString(value[k])).join(",") + "}";
}

function extractSelectorHexTag(selectorOrAdapterId) {
  if (typeof selectorOrAdapterId !== "string") return null;
  const trimmed = selectorOrAdapterId.trim().toLowerCase();
  const exact = /^(?:0x)?([0-9a-f]{8})$/.exec(trimmed);
  if (exact) return exact[1];
  const fromAdapter = /^execution:0x([0-9a-f]{8}):/.exec(trimmed);
  if (fromAdapter) return fromAdapter[1];
  const fromDir = /^selector-([0-9a-f]{8})-family$/.exec(trimmed);
  return fromDir ? fromDir[1] : null;
}

function stripNonSemanticJsonFields(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
  const stripped = { ...parsed };
  delete stripped.activation;
  delete stripped.meta;
  if (stripped.production && typeof stripped.production === "object" && !Array.isArray(stripped.production)) {
    const prod = { ...stripped.production };
    delete prod.activation;
    stripped.production = prod;
  }
  return stripped;
}

/**
 * Single repository-wide canonical family fingerprint (`computeFamilyBundleSha256`).
 * Recursively hashes every non-test file inside `<venuesRoot>/selector-<hex>-family/`
 * (stripping ONLY top-level `activation` and `meta` from `selector-<hex>.json`,
 * `execution.source.json`, and `identity.source.json`, so `oracle.json`, single-file v2
 * families, `programs/*.program.json`, `edge-discovery.json`, `discover.mjs`, and any
 * future companion files are covered automatically) PLUS sibling
 * `../production-families/selector-<hex>.production.ts` when present.
 */
export function computeFamilyBundleSha256(selector, venuesRoot) {
  const hex = extractSelectorHexTag(selector);
  if (!hex) {
    return sha256Bytes(Buffer.from(canonicalJsonString(["non-selector-family", String(selector).toLowerCase()]), "utf8"));
  }
  const resolvedVenuesRoot = resolve(venuesRoot);
  const familyDir = join(resolvedVenuesRoot, `selector-${hex}-family`);
  const strippedJsonNames = new Set([
    `selector-${hex}.json`,
    "execution.source.json",
    "identity.source.json",
  ]);
  const items = [];
  const walk = (dirPath) => {
    if (!existsSync(dirPath)) return;
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (
        ["test", "tests", "fixtures", "__tests__", "node_modules"].includes(entry.name) ||
        /\.(?:test|spec)\./.test(entry.name) ||
        entry.name === ".DS_Store" ||
        entry.name.includes(".tmp.")
      ) {
        continue;
      }
      const child = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        walk(child);
      } else if (entry.isFile()) {
        const rel = relative(familyDir, child).replace(/\\/g, "/");
        if (strippedJsonNames.has(rel)) {
          try {
            const parsed = JSON.parse(readFileSync(child, "utf8"));
            items.push([`family/${rel}`, sha256Bytes(Buffer.from(canonicalJsonString(stripNonSemanticJsonFields(parsed)), "utf8"))]);
            continue;
          } catch {
            // Fall through to raw byte hash if file is not valid JSON.
          }
        }
        items.push([`family/${rel}`, sha256Bytes(readFileSync(child))]);
      }
    }
  };
  walk(familyDir);
  const prodWrapper = join(dirname(resolvedVenuesRoot), "production-families", `selector-${hex}.production.ts`);
  if (existsSync(prodWrapper)) {
    items.push([`production/selector-${hex}.production.ts`, sha256Bytes(readFileSync(prodWrapper))]);
  }
  items.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Bytes(Buffer.from(canonicalJsonString(["family-bundle-v1", hex, items]), "utf8"));
}

export function computeFamilyBundleSha256FromDir(familyDir) {
  const dir = resolve(familyDir);
  const hex = extractSelectorHexTag(basename(dir));
  assert(hex !== null, `expected selector-<hex>-family directory, got: ${dir}`);
  return computeFamilyBundleSha256(`0x${hex}`, dirname(dir));
}

let cachedPhysicalClassifierSha = null;
function getPhysicalClassifierSha() {
  if (cachedPhysicalClassifierSha !== null) return cachedPhysicalClassifierSha;
  const p = fileURLToPath(new URL("./live-conversion-physics.mjs", import.meta.url));
  const fallback = fileURLToPath(new URL("./physical-non-conversion-core.mjs", import.meta.url));
  cachedPhysicalClassifierSha = existsSync(p)
    ? sha256Bytes(readFileSync(p))
    : existsSync(fallback)
      ? sha256Bytes(readFileSync(fallback))
      : "v2";
  return cachedPhysicalClassifierSha;
}

let cachedEventDiscoveryRuntimeSha = null;
function getEventDiscoveryRuntimeSha() {
  if (cachedEventDiscoveryRuntimeSha !== null) return cachedEventDiscoveryRuntimeSha;
  const runtimeRelUrls = [
    "../../../scripts/selector-family-event-discovery.mjs",
    "../../../scripts/selector-discovery/hex.mjs",
    "../../../scripts/selector-discovery/settlement.mjs",
    "../../../scripts/selector-discovery/engines.mjs",
    "../../../scripts/selector-direct-f3/receipt-call-owners.mjs",
    "../../../scripts/selector-family-discovery-compose.mjs",
  ];
  const parts = [];
  for (const rel of runtimeRelUrls) {
    const p = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(p)) parts.push(sha256Bytes(readFileSync(p)));
  }
  cachedEventDiscoveryRuntimeSha = parts.length > 0 ? sha256Bytes(Buffer.from(parts.join(":"), "utf8")) : "";
  return cachedEventDiscoveryRuntimeSha;
}

export function resolveAcceptanceLayout(acceptanceRoot = DEFAULT_PROTOCOL_ACCEPTANCE_ROOT) {
  const root = resolve(acceptanceRoot);
  return Object.freeze({
    root,
    edgesDir: join(root, "tables", "edges"),
    allSelectorCensusFile: join(root, "tables", "edges", "all-selector-census.json"),
    pricesDir: join(root, "tables", "prices"),
    exclusionsCacheFile: join(root, "tables", "prices", "exclusions-cache.json"),
    programBindingsDir: join(root, "tables", "program-bindings"),
    programBindingsCacheFile: join(root, "tables", "prices", "program-bindings.json"),
    claimBindingsFile: join(root, "claim-bindings.json"),
    touchBindingsDir: join(root, "tables", "touch-bindings"),
    touchBindingsFile: join(root, "tables", "touch-bindings", "edge-touch-bindings.ndjson.gz"),
    claimTouchBindingsFile: join(root, "tables", "touch-bindings", "claim-touch-bindings.ndjson.gz"),
    priceMetaFile: join(root, "tables", "prices", "meta.json"),
    effectiveSnapshotFile: join(root, "tables", "prices", "effective-snapshot.v8"),
    effectiveReplayFile: join(root, "tables", "prices", "effective-replay.v8"),
    familyDigestsFile: join(root, "tables", "prices", "family-digests.json"),
    backrunReplayCacheFile: join(root, "backrun-replay-cache.json"),
    witnessSourcesDir: join(root, "witness-sources"),
    receiptFile: join(root, ACCEPTANCE_RECEIPT_FILENAME),
  });
}

/**
 * Gate 1 scoped hash (`discoveryHash`): covers `edge-discovery.json` (`discover.json`),
 * `discover.mjs` (`discovery.mjs`), any discovery-level rules in `selector-<hex>.json`,
 * historical calldata parameter-witness recipes if declared, and `censusSchemaVersion: 2`
 * physical non-conversion classifier. Pure execution edits in `.program.json` /
 * `execution.source.json` / `identity.source.json` do NOT alter `discoveryHash`.
 */
export function computeFamilyEdgeDiscoveryItems(familyDir) {
  const dir = resolve(familyDir);
  const items = [];
  for (const rel of ["edge-discovery.json", "discover.mjs"]) {
    const full = join(dir, rel);
    if (existsSync(full)) {
      items.push([rel, sha256Bytes(readFileSync(full))]);
    }
  }
  const dirName = basename(dir);
  const m = /^selector-([0-9a-f]{8})-family$/i.exec(dirName);
  if (m) {
    const defFile = join(dir, `selector-${m[1].toLowerCase()}.json`);
    if (existsSync(defFile)) {
      try {
        const defRaw = JSON.parse(readFileSync(defFile, "utf8"));
        const discFields = {};
        for (const k of ["discovery", "actionReceipt", "settlementProof"]) {
          if (defRaw[k] !== undefined) discFields[k] = defRaw[k];
        }
        if (Object.keys(discFields).length > 0) {
          items.push(["defDiscovery", discFields]);
        }
      } catch {
        // Ignore malformed optional def during standalone hash probe
      }
    }
  }
  const programsDir = join(dir, "programs");
  if (existsSync(programsDir)) {
    const programFiles = readdirSync(programsDir)
      .filter((name) => name.endsWith(".program.json"))
      .sort((a, b) => a.localeCompare(b));
    const paramWitnessSpecs = [];
    for (const name of programFiles) {
      try {
        const parsed = JSON.parse(readFileSync(join(programsDir, name), "utf8"));
        const reqs = parsed?.requirements ?? parsed?.execution?.requirements ?? parsed?.paramRequirements;
        if (reqs !== undefined) {
          paramWitnessSpecs.push([name, reqs]);
        }
      } catch {
        // Ignore non-JSON or partial files here; validated below in semantic/pricing hash
      }
    }
    if (paramWitnessSpecs.length > 0) {
      items.push(["paramWitnessSpecs", paramWitnessSpecs]);
    }
  }
  return items;
}

export function computeFamilyDiscoveryHash(familyDir) {
  const dir = resolve(familyDir);
  const runtimeSha = existsSync(join(dir, "edge-discovery.json")) ? getEventDiscoveryRuntimeSha() : "";
  const items = [
    ["censusSchemaVersion", 2],
    ["physicalCore", getPhysicalClassifierSha()],
    ...(runtimeSha ? [["eventDiscoveryRuntime", runtimeSha]] : []),
    ...computeFamilyEdgeDiscoveryItems(dir),
  ];
  return sha256Json(items);
}

function readInlineCreditFamilySpec(dir) {
  const dirName = basename(dir);
  const m = /^selector-([0-9a-f]{8})-family$/i.exec(dirName);
  if (!m) return null;
  const tag = m[1].toLowerCase();
  const defFile = join(dir, `selector-${tag}.json`);
  if (!existsSync(defFile)) return null;
  const defRaw = JSON.parse(readFileSync(defFile, "utf8"));
  if (!defRaw || typeof defRaw !== "object" || Array.isArray(defRaw) || defRaw.domain !== "credit") {
    return null;
  }
  const semanticDef = { ...defRaw };
  delete semanticDef.activation;
  const rawProgs = Array.isArray(defRaw.programs) && defRaw.programs.length > 0 ? defRaw.programs : [semanticDef];
  const programIds = rawProgs.map((p, idx) =>
    typeof p?.id === "string" && p.id.length > 0 ? p.id : `${tag}-credit-${idx}`,
  );
  const programFiles = rawProgs.map((_, idx) => `inline-credit:${idx}`);
  return { tag, defFile, defRaw, semanticDef, programIds, programFiles };
}

/**
 * Gate 2 scoped hash (`pricingHash`): delegates to the unified `computeFamilyBundleSha256`
 * across all files in `selector-<hex>-family/` (including `oracle.json`, single-file v2
 * families, inline `credit`, `claim`, and `.production.ts`) chained with `edgeDiscovery` items.
 */
export function computeFamilyPricingHash(familyDir) {
  const dir = resolve(familyDir);
  const items = [
    ["pricingHashVersion", PRICING_HASH_SCHEMA_VERSION],
    ["edgeDiscovery", computeFamilyEdgeDiscoveryItems(dir)],
    ["familyBundle", computeFamilyBundleSha256FromDir(dir)],
  ];
  const creditSpec = readInlineCreditFamilySpec(dir);
  if (creditSpec !== null) {
    items.push(["creditTransportSchema", 3]);
  }
  return sha256Json(items);
}

/**
 * Compute deterministic SHA-256 over all protocol-semantic files in a family bundle
 * via the repository-wide `computeFamilyBundleSha256`, deliberately excluding
 * `activation` and `meta` so promoting a passing candidate family does not invalidate
 * its verified acceptance digest.
 */
export function computeFamilySemanticDigest(familyDir) {
  return computeFamilyBundleSha256FromDir(familyDir);
}

/**
 * Gate 3 scoped hash (`programHash`): deterministic SHA-256 for a single independent
 * `*.program.json` file (or inline `credit` program) combined with shared `identity.source.json` /
 * `execution.source.json` (if present) and its compiled canonical `programKey`, so witness tx
 * binding only re-tests when THIS specific program changes.
 */
export function computeIndependentProgramHash(familyDir, programFile, compiledProgramKey) {
  const dir = resolve(familyDir);
  if (typeof programFile === "string" && programFile.startsWith("inline-credit:")) {
    const creditSpec = readInlineCreditFamilySpec(dir);
    assert(creditSpec !== null, `missing inline credit definition in ${dir}`);
    const parts = [sha256Json(creditSpec.semanticDef), programFile, String(compiledProgramKey)];
    return sha256Bytes(Buffer.from(parts.join(":"), "utf8"));
  }
  const full = join(dir, "programs", programFile);
  assert(existsSync(full), `missing program file ${full}`);
  const parts = [sha256Bytes(readFileSync(full)), String(compiledProgramKey)];
  for (const rel of ["identity.source.json", "execution.source.json"]) {
    const srcPath = join(dir, rel);
    if (existsSync(srcPath)) {
      parts.push(`${rel}:${sha256Bytes(readFileSync(srcPath))}`);
    }
  }
  return sha256Bytes(Buffer.from(parts.join(":"), "utf8"));
}

/**
 * Scan selector-native families and return every adapted family containing
 * edge-discovery.json plus either >= 1 programs/*.program.json file (`swap`/`protocol`)
 * or an inline `domain: "credit"` definition (`credit`).
 */
export function discoverAdaptedSelectorFamilies(
  venuesRoot,
  environment = process.env,
) {
  const root = resolve(venuesRoot);
  if (!existsSync(root)) return [];
  const entries = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^selector-[0-9a-f]{8}-family$/.test(d.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const entry of entries) {
    const selector = `0x${entry.name.slice(9, 17).toLowerCase()}`;
    const familyDir = join(root, entry.name);
    if (!existsSync(join(familyDir, "edge-discovery.json"))) continue;
    const defPath = join(familyDir, `selector-${selector.slice(2)}.json`);
    assert(existsSync(defPath), `missing family definition JSON: ${defPath}`);
    const defRaw = JSON.parse(readFileSync(defPath, "utf8"));

    const programsDir = join(familyDir, "programs");
    let programFiles = [];
    let programIds = [];
    if (existsSync(programsDir)) {
      programFiles = readdirSync(programsDir)
        .filter((name) => name.endsWith(".program.json"))
        .sort((a, b) => a.localeCompare(b));
      if (programFiles.length === 0) continue;
      programIds = programFiles.map((file) => {
        const parsed = JSON.parse(readFileSync(join(programsDir, file), "utf8"));
        return typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : file.replace(/\.program\.json$/, "");
      });
    } else if (defRaw.domain === "credit") {
      const creditSpec = readInlineCreditFamilySpec(familyDir);
      if (!creditSpec) continue;
      programFiles = creditSpec.programFiles;
      programIds = creditSpec.programIds;
    } else {
      continue;
    }

    const activation = defRaw.activation ?? defRaw.production?.activation;
    const defaultEnabled = Boolean(activation?.enabled);
    const envKey = typeof activation?.envKey === "string" ? activation.envKey : null;
    let enabled = defaultEnabled;
    if (envKey && environment[envKey] !== undefined) {
      const envVal = environment[envKey];
      assert(envVal === "0" || envVal === "1", `${envKey} must be exactly 0 or 1`);
      enabled = envVal === "1";
    }
    out.push(
      Object.freeze({
        selector,
        domain: defRaw.domain,
        familyDir,
        enabled,
        defaultEnabled,
        envKey,
        discoveryHash: computeFamilyDiscoveryHash(familyDir),
        pricingHash: computeFamilyPricingHash(familyDir),
        semanticDigest: computeFamilySemanticDigest(familyDir),
        programIds: Object.freeze(programIds),
        programFiles: Object.freeze(programFiles),
      }),
    );
  }
  return Object.freeze(out);
}

export function readAcceptanceReceipt(receiptPath) {
  const full = resolve(receiptPath);
  if (!existsSync(full)) return null;
  const parsed = JSON.parse(readFileSync(full, "utf8"));
  assert(
    parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.schemaVersion === 1 &&
      Number.isSafeInteger(parsed.tableAnchorBlock) &&
      parsed.tableAnchorBlock > 0 &&
      typeof parsed.tableAnchorBlockHash === "string" &&
      /^0x[0-9a-f]{64}$/i.test(parsed.tableAnchorBlockHash) &&
      parsed.families &&
      typeof parsed.families === "object" &&
      !Array.isArray(parsed.families),
    `invalid protocol acceptance receipt format: ${full}`,
  );
  return parsed;
}

export function writeAcceptanceReceiptAtomic(receiptPath, receipt) {
  const full = resolve(receiptPath);
  mkdirSync(dirname(full), { recursive: true });
  const tmp = `${full}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o644 });
  renameSync(tmp, full);
}

export function diffAcceptanceWork({
  venuesRoot,
  receipt,
  currentHead,
  refreshIntervalBlocks = ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
  onlyActive = false,
  environment = process.env,
  listenerSrcRoot = undefined,
}) {
  assert(Number.isSafeInteger(currentHead) && currentHead > 0, "invalid currentHead");
  const families = discoverAdaptedSelectorFamilies(venuesRoot, environment);
  const selected = onlyActive ? families.filter((f) => f.enabled) : families;
  const tablesStale =
    !receipt ||
    currentHead < receipt.tableAnchorBlock ||
    currentHead - receipt.tableAnchorBlock > refreshIntervalBlocks;
  const staleOrChangedSelectors = [];
  const discoveryChangedSelectors = [];
  const pricingChangedSelectors = [];
  for (const family of selected) {
    const rec = receipt?.families?.[family.selector];
    if (!rec || rec.semanticDigest !== family.semanticDigest) {
      staleOrChangedSelectors.push(family.selector);
    }
    const discSame = rec && (rec.discoveryHash ? rec.discoveryHash === family.discoveryHash : rec.semanticDigest === family.semanticDigest);
    if (!discSame) {
      discoveryChangedSelectors.push(family.selector);
    }
    const priceSame = rec && (
      rec.pricingHashVersion === PRICING_HASH_SCHEMA_VERSION && rec.pricingHash
        ? rec.pricingHash === family.pricingHash
        : rec.pricingHash === family.pricingHash || rec.semanticDigest === family.semanticDigest
    );
    if (!priceSame) {
      pricingChangedSelectors.push(family.selector);
    }
  }
  const currentCapabilityFingerprints =
    listenerSrcRoot !== undefined || receipt?.capabilityFingerprints !== undefined
      ? computeAcceptanceCapabilityFingerprints(listenerSrcRoot)
      : undefined;
  const capabilityInvalidation =
    currentCapabilityFingerprints !== undefined
      ? classifyAcceptanceInvalidationScope(
          receipt?.capabilityFingerprints ?? null,
          currentCapabilityFingerprints,
        )
      : undefined;
  return Object.freeze({
    tablesStale,
    staleOrChangedSelectors: Object.freeze(staleOrChangedSelectors),
    discoveryChangedSelectors: Object.freeze(discoveryChangedSelectors),
    pricingChangedSelectors: Object.freeze(pricingChangedSelectors),
    ...(currentCapabilityFingerprints ? { capabilityFingerprints: currentCapabilityFingerprints } : {}),
    ...(capabilityInvalidation ? { capabilityInvalidation } : {}),
  });
}

/**
 * Single authoritative release/launch admission evaluator shared by:
 *   1. Release preflight (`scripts/ensure-release-protocol-acceptance.mjs`)
 *   2. Release packaging (`resolveSealedPackageFamilyActivation` / `scripts/package-manual-live-release.mjs`)
 *   3. Sealed startup & runtime launch gate (`assertProtocolAcceptanceLaunchReady` / `verifySealedPackageAcceptedFamilies`)
 *
 * Strictly separates global shared-engine integrity (which blocks ALL releases) from
 * isolated per-family failures (which exclude only the affected family in `auto` mode
 * while blocking if explicitly requested or if no eligible families remain).
 */
export function resolveAcceptanceGateMode(explicitMode, environment = process.env) {
  if (explicitMode !== undefined && explicitMode !== null && explicitMode !== "") {
    const norm = String(explicitMode).trim().toLowerCase();
    assert(norm === "strict" || norm === "advisory", `invalid acceptance gate mode: ${String(explicitMode)}`);
    return norm;
  }
  const envMode = environment?.MEV_ACCEPTANCE_GATE_MODE;
  if (typeof envMode === "string" && envMode.trim().length > 0) {
    const norm = envMode.trim().toLowerCase();
    assert(norm === "strict" || norm === "advisory", `invalid MEV_ACCEPTANCE_GATE_MODE: ${envMode}`);
    return norm;
  }
  const strictFlag = environment?.MEV_ACCEPTANCE_STRICT_GATE;
  if (typeof strictFlag === "string" && strictFlag.trim().length > 0) {
    const norm = strictFlag.trim().toLowerCase();
    if (norm === "1" || norm === "true" || norm === "on" || norm === "strict") return "strict";
    if (norm === "0" || norm === "false" || norm === "off" || norm === "advisory") return "advisory";
    throw new Error(`invalid MEV_ACCEPTANCE_STRICT_GATE: ${strictFlag}`);
  }
  return "strict";
}

export function evaluateAcceptanceReleaseAdmission({
  venuesRoot,
  receiptPath,
  currentHead,
  maxAgeBlocks = ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
  environment = process.env,
  listenerSrcRoot = undefined,
  requireCapabilityFingerprints = false,
  selectionMode = "explicit",
  explicitSelectors = undefined,
  disabledSelectors = [],
  allowCredit = environment?.SEARCHER_ALLOW_CREDIT_FAMILIES !== "0",
  advisoryStaleness = false,
}) {
  assert(
    selectionMode === "explicit" || selectionMode === "auto",
    `invalid acceptance selectionMode: ${String(selectionMode)}`,
  );
  assert(Number.isSafeInteger(currentHead) && currentHead > 0, `invalid currentHead for launch check: ${currentHead}`);
  const fullReceiptPath = resolve(receiptPath);
  const receipt = readAcceptanceReceipt(fullReceiptPath);
  const globalViolations = [];
  const familyViolations = [];
  const warnings = [];
  const excludedBySelector = {};

  if (!receipt) {
    globalViolations.push(`missing receipt at ${fullReceiptPath}`);
    return Object.freeze({
      passed: false,
      selectionMode,
      receiptMissing: true,
      violations: Object.freeze([...globalViolations]),
      globalViolations: Object.freeze([...globalViolations]),
      familyViolations: Object.freeze([]),
      warnings: Object.freeze([]),
      allowedSelectors: Object.freeze([]),
      excludedBySelector: Object.freeze({}),
      activeCount: 0,
      tableAnchorBlock: null,
      ageBlocks: null,
      capabilityFingerprintsChecked: false,
      changedCapabilities: Object.freeze([]),
    });
  }

  if (currentHead < receipt.tableAnchorBlock) {
    globalViolations.push(`currentHead (${currentHead}) < receipt.tableAnchorBlock (${receipt.tableAnchorBlock})`);
  } else if (currentHead - receipt.tableAnchorBlock > maxAgeBlocks) {
    const msg = `acceptance receipt expired: age=${currentHead - receipt.tableAnchorBlock} blocks > max=${maxAgeBlocks} (anchor=${receipt.tableAnchorBlock}, head=${currentHead})`;
    if (advisoryStaleness) {
      warnings.push(msg);
    } else {
      globalViolations.push(msg);
    }
  }

  const gti = receipt.globalTouchIntegrity;
  if (gti && typeof gti === "object") {
    if (Array.isArray(gti.globalSingletonViolations) && gti.globalSingletonViolations.length > 0) {
      globalViolations.push(
        `global touch singleton violations: ${gti.globalSingletonViolations.join("; ")}`,
      );
    }
    if (gti.gate4Required === true && gti.reportPresent === false) {
      globalViolations.push("Gate 4 required but audit report missing in receipt");
    }
    const missingCount = Number(gti.rule43MissingCount ?? 0);
    const duplicateCount = Number(gti.rule43DuplicateCount ?? 0);
    const unexpectedCount = Number(gti.rule43UnexpectedCount ?? 0);
    if (missingCount > 0 || duplicateCount > 0 || unexpectedCount > 0) {
      globalViolations.push(
        `Rule 4.3 target reconciliation failed (missing=${missingCount}, duplicate=${duplicateCount}, unexpected=${unexpectedCount})`,
      );
    }
    if (gti.engineVerified === false) {
      globalViolations.push(
        `global touch engine proof not verified (rule43Status=${String(gti.rule43Status ?? "NOT_EXECUTED")})`,
      );
    }
  }

  let capabilityChanged = [];
  let capabilityFingerprintsChecked = false;
  if (listenerSrcRoot !== undefined || requireCapabilityFingerprints) {
    const currentFp = computeAcceptanceCapabilityFingerprints(listenerSrcRoot);
    capabilityFingerprintsChecked = true;
    if (!receipt.capabilityFingerprints) {
      if (requireCapabilityFingerprints) {
        const msg = `acceptance receipt missing capabilityFingerprints (required for strict capability verification; overall=${currentFp.overallSha256.slice(0, 12)})`;
        if (advisoryStaleness) {
          warnings.push(msg);
        } else {
          globalViolations.push(msg);
        }
      }
    } else {
      const capScope = classifyAcceptanceInvalidationScope(receipt.capabilityFingerprints, currentFp);
      capabilityChanged = [...capScope.changedCapabilities];
      if (capScope.changedCapabilities.length > 0) {
        const msg = `capability fingerprints stale since acceptance (changed: ${capScope.changedCapabilities.join(", ")}; invalidated gates: ${capScope.invalidatedGates.join(", ")})`;
        if (advisoryStaleness) {
          warnings.push(msg);
        } else {
          globalViolations.push(msg);
        }
      }
    }
  }

  const disabledSet = new Set();
  for (const raw of disabledSelectors ?? []) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) continue;
    disabledSet.add(trimmed.toLowerCase());
    disabledSet.add(trimmed);
  }

  const families = discoverAdaptedSelectorFamilies(venuesRoot, environment);
  const adaptedBySelector = new Map(families.map((f) => [f.selector, f]));
  const eligibleSelectors = [];

  for (const family of families) {
    const reasons = [];
    if (
      disabledSet.has(family.selector) ||
      (family.envKey && (disabledSet.has(family.envKey) || disabledSet.has(family.envKey.toLowerCase())))
    ) {
      reasons.push(`${family.selector}: disabled by operator override`);
    }
    if (family.domain === "credit" && !allowCredit) {
      reasons.push(`${family.selector}: credit domain disabled`);
    }
    const rec = receipt.families?.[family.selector];
    if (!rec) {
      reasons.push(`${family.selector}: missing acceptance record`);
    } else {
      if (rec.semanticDigest !== family.semanticDigest) {
        const msg = `${family.selector}: semanticDigest changed since acceptance (receipt=${rec.semanticDigest.slice(0, 12)}, disk=${family.semanticDigest.slice(0, 12)})`;
        if (advisoryStaleness && rec.status === "PASS") {
          warnings.push(msg);
        } else {
          reasons.push(msg);
        }
      }
      if (rec.status !== "PASS") {
        const detail =
          Array.isArray(rec.failureReasons) && rec.failureReasons.length > 0
            ? `: ${rec.failureReasons.join("; ")}`
            : "";
        reasons.push(`${family.selector}: acceptance status=${rec.status}${detail}`);
      } else {
        const m = rec.metrics;
        const isClaimFamily = family.domain === "claim";
        if (isClaimFamily ? !hasPassingClaimMetrics(m, receipt) : !hasPassingMetrics(m)) {
          reasons.push(
            isClaimFamily
              ? `${family.selector}: incomplete or legacy claim metrics in PASS receipt (requires claimAcceptanceSchemaVersion=${CLAIM_ACCEPTANCE_SCHEMA_VERSION} and 4-gate metrics + sealed claimBindings/claimTouchBindings)`
              : `${family.selector}: incomplete metrics in PASS receipt (requires refreshCompletenessOk=true for active families)`,
          );
        }
      }
    }
    if (reasons.length === 0) {
      eligibleSelectors.push(family.selector);
    } else {
      excludedBySelector[family.selector] = Object.freeze(reasons);
    }
  }
  eligibleSelectors.sort();

  let allowedSelectors = [];
  let requestedCount = 0;
  if (selectionMode === "auto") {
    allowedSelectors = [...eligibleSelectors];
    requestedCount = allowedSelectors.length;
    if (allowedSelectors.length === 0) {
      familyViolations.push(`no eligible accepted selector families found under ${resolve(venuesRoot)}`);
    }
  } else {
    const requestedSelectors =
      explicitSelectors !== undefined
        ? [...new Set([...explicitSelectors].map((s) => String(s).trim().toLowerCase()).filter(Boolean))].sort()
        : families
            .filter((f) => f.enabled)
            .map((f) => f.selector)
            .sort();
    requestedCount = requestedSelectors.length;
    if (requestedSelectors.length === 0) {
      familyViolations.push(
        explicitSelectors !== undefined
          ? `explicit selector set is empty under ${resolve(venuesRoot)}`
          : `no active adapted selector families found under ${resolve(venuesRoot)}`,
      );
    }
    for (const sel of requestedSelectors) {
      if (!adaptedBySelector.has(sel)) {
        const msg = `${sel}: unknown or unadapted selector family under ${resolve(venuesRoot)}`;
        familyViolations.push(msg);
        excludedBySelector[sel] = Object.freeze([msg]);
      } else if (excludedBySelector[sel]) {
        for (const r of excludedBySelector[sel]) familyViolations.push(r);
      }
    }
    allowedSelectors = globalViolations.length === 0 && familyViolations.length === 0 ? requestedSelectors : [];
  }

  if (globalViolations.length > 0) {
    allowedSelectors = [];
  }

  const violations = [...globalViolations, ...familyViolations];
  const passed = violations.length === 0 && allowedSelectors.length > 0;
  return Object.freeze({
    passed,
    selectionMode,
    receiptMissing: false,
    violations: Object.freeze(violations),
    globalViolations: Object.freeze(globalViolations),
    familyViolations: Object.freeze(familyViolations),
    warnings: Object.freeze(warnings),
    allowedSelectors: Object.freeze(allowedSelectors),
    excludedBySelector: Object.freeze(excludedBySelector),
    activeCount: selectionMode === "auto" ? allowedSelectors.length : requestedCount,
    tableAnchorBlock: receipt.tableAnchorBlock,
    ageBlocks: currentHead - receipt.tableAnchorBlock,
    capabilityFingerprintsChecked,
    changedCapabilities: Object.freeze(capabilityChanged),
  });
}

/**
 * Pure local 1ms read-only launch gate. Emits zero RPC calls and verifies every
 * active (enabled: true) adapted family has a valid, non-stale PASS receipt
 * matching its live on-disk semanticDigest.
 */
export function assertProtocolAcceptanceLaunchReady({
  venuesRoot,
  receiptPath,
  currentHead,
  maxAgeBlocks = ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
  environment = process.env,
  enforcement = "enforce",
  listenerSrcRoot = undefined,
  requireCapabilityFingerprints = false,
  selectionMode = "explicit",
  explicitSelectors = undefined,
  disabledSelectors = [],
  allowCredit = environment?.SEARCHER_ALLOW_CREDIT_FAMILIES !== "0",
  advisoryStaleness = false,
}) {
  assert(enforcement === "enforce" || enforcement === "advisory", `invalid acceptance enforcement: ${enforcement}`);
  const fullReceiptPath = resolve(receiptPath);
  const admission = evaluateAcceptanceReleaseAdmission({
    venuesRoot,
    receiptPath: fullReceiptPath,
    currentHead,
    maxAgeBlocks,
    environment,
    listenerSrcRoot,
    requireCapabilityFingerprints,
    selectionMode,
    explicitSelectors,
    disabledSelectors,
    allowCredit,
    advisoryStaleness,
  });
  if (admission.receiptMissing) {
    throw new Error(`Protocol acceptance launch gate failed: missing receipt at ${fullReceiptPath}`);
  }
  if (!admission.passed && enforcement === "enforce") {
    throw new Error(
      `Protocol acceptance launch gate BLOCKED launch (${admission.violations.length} violation(s)):\n- ${admission.violations.join("\n- ")}`,
    );
  }
  return Object.freeze({
    passed: admission.passed,
    enforcement,
    selectionMode: admission.selectionMode,
    violations: admission.violations,
    globalViolations: admission.globalViolations,
    familyViolations: admission.familyViolations,
    warnings: admission.warnings,
    allowedSelectors: admission.allowedSelectors,
    excludedBySelector: admission.excludedBySelector,
    activeCount: admission.activeCount,
    tableAnchorBlock: admission.tableAnchorBlock,
    ageBlocks: admission.ageBlocks,
    capabilityFingerprintsChecked: admission.capabilityFingerprintsChecked,
    changedCapabilities: admission.changedCapabilities,
  });
}

/**
 * Atomically stamps verified `capabilityFingerprints` (and verification audit metadata)
 * onto an existing acceptance receipt. MUST only be called AFTER the required targeted
 * capability tests or unified acceptance run have completed with exit code 0.
 */
export function stampReceiptCapabilityFingerprints(
  receiptPath,
  capabilityFingerprints,
  verificationMeta = {},
) {
  assert(
    capabilityFingerprints &&
      typeof capabilityFingerprints === "object" &&
      capabilityFingerprints.capabilities &&
      typeof capabilityFingerprints.overallSha256 === "string",
    "stampReceiptCapabilityFingerprints requires a valid AcceptanceCapabilityFingerprints object",
  );
  const existing = readAcceptanceReceipt(receiptPath);
  assert(existing !== null, `cannot stamp capability fingerprints on missing receipt: ${resolve(receiptPath)}`);
  const updated = {
    ...existing,
    capabilityFingerprints,
    capabilityVerification: {
      verifiedAt: verificationMeta.verifiedAt ?? new Date().toISOString(),
      overallSha256: capabilityFingerprints.overallSha256,
      changedCapabilities: [...(verificationMeta.changedCapabilities ?? [])],
      verifiedTargets: [...(verificationMeta.verifiedTargets ?? [])],
      fullAcceptanceReran: Boolean(verificationMeta.fullAcceptanceReran),
    },
  };
  writeAcceptanceReceiptAtomic(receiptPath, updated);
  return updated;
}

function hasSealedClaimTablesInReceipt(receipt) {
  return Boolean(
    receipt &&
      receipt.claimBindings &&
      typeof receipt.claimBindings.path === "string" &&
      receipt.claimBindings.path.length > 0 &&
      typeof receipt.claimBindings.sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(receipt.claimBindings.sha256) &&
      receipt.claimTouchBindings &&
      typeof receipt.claimTouchBindings.path === "string" &&
      receipt.claimTouchBindings.path.length > 0 &&
      typeof receipt.claimTouchBindings.sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(receipt.claimTouchBindings.sha256),
  );
}

function hasLiveActiveClaimMetrics(m, receipt) {
  return Boolean(
    m &&
      m.claimAcceptanceSchemaVersion === CLAIM_ACCEPTANCE_SCHEMA_VERSION &&
      typeof m.quotedEdges === "number" &&
      m.quotedEdges > 0 &&
      typeof m.txDiscoveryPct === "number" &&
      m.txDiscoveryPct >= CLAIM_ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT &&
      typeof m.fullTxDiscoveryPct === "number" &&
      m.fullTxDiscoveryPct >= CLAIM_ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT &&
      typeof m.effectiveQuotedPct === "number" &&
      m.effectiveQuotedPct >= ACCEPTANCE_GATE2_MIN_QUOTED_PCT &&
      m.allProgramsVerified === true &&
      m.refreshCompletenessOk === true &&
      hasSealedClaimTablesInReceipt(receipt),
  );
}

function hasPassingClaimMetrics(m, receipt) {
  if (hasLiveActiveClaimMetrics(m, receipt)) return true;
  if (
    m &&
    m.claimAcceptanceSchemaVersion === CLAIM_ACCEPTANCE_SCHEMA_VERSION &&
    m.dormantZeroTx === true &&
    m.validSelectorTxCount === 0 &&
    m.discoveredEdges === 0 &&
    m.quotedEdges === 0 &&
    m.allProgramsVerified === true &&
    m.refreshCompletenessOk === true
  ) {
    return true;
  }
  return false;
}

function hasLiveActiveMetrics(m) {
  return Boolean(
    m &&
      typeof m.quotedEdges === "number" &&
      m.quotedEdges > 0 &&
      typeof m.txDiscoveryPct === "number" &&
      m.txDiscoveryPct >= ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT &&
      typeof m.effectiveQuotedPct === "number" &&
      m.effectiveQuotedPct >= ACCEPTANCE_GATE2_MIN_QUOTED_PCT &&
      m.allProgramsVerified === true &&
      m.refreshCompletenessOk === true,
  );
}

function hasDepletedPassingMetrics(m) {
  return Boolean(
    m &&
      m.depletedNoViableDepth === true &&
      typeof m.txDiscoveryPct === "number" &&
      m.txDiscoveryPct >= ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT &&
      m.effectiveQuotableEdges === 0 &&
      m.quotedEdges === 0 &&
      m.allProgramsVerified === true &&
      m.refreshCompletenessOk !== false,
  );
}

function hasPassingMetrics(m) {
  if (hasLiveActiveMetrics(m)) return true;
  if (
    m &&
    m.dormantZeroTx === true &&
    m.validSelectorTxCount === 0 &&
    m.discoveredEdges === 0 &&
    m.quotedEdges === 0 &&
    m.allProgramsVerified === true &&
    m.refreshCompletenessOk !== false
  ) {
    return true;
  }
  return hasDepletedPassingMetrics(m);
}

/**
 * Derive runtime family switches, verified SQL Live input pin, and program-bindings
 * paths directly from unified protocol acceptance outputs, activating only conversion
 * families (`swap`/`protocol`) that PASS acceptance with matching `semanticDigest`.
 */
export function resolveUnifiedAcceptanceRuntimeInputs({
  venuesRoot,
  acceptanceRoot = DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  currentHead,
  maxAgeBlocks = ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
  enforcement = "enforce",
  environment = {},
}) {
  assert(enforcement === "enforce" || enforcement === "advisory", `invalid acceptance enforcement: ${enforcement}`);
  // Advisory (dry-run only): acceptance results never gate activation. Every
  // adapted conversion/credit family runs; receipt violations are reported only.
  const advisory = enforcement === "advisory";
  const advisoryStaleness =
    environment?.SEARCHER_PROTOCOL_ACCEPTANCE_STALENESS_MODE === "advisory" ||
    resolveAcceptanceGateMode(undefined, environment) === "advisory";
  const resolvedVenuesRoot = resolve(venuesRoot);
  const layout = resolveAcceptanceLayout(acceptanceRoot);
  const receipt = readAcceptanceReceipt(layout.receiptFile);
  assert(receipt !== null, `missing protocol acceptance receipt at ${layout.receiptFile}`);

  const headToCheck = currentHead ?? receipt.tableAnchorBlock;
  assert(
    Number.isSafeInteger(headToCheck) && headToCheck > 0,
    `invalid currentHead for acceptance runtime resolution: ${headToCheck}`,
  );

  const sqlInputPath = join(layout.edgesDir, "sql-live-input.json");
  assert(existsSync(sqlInputPath), `missing SQL live input manifest at ${sqlInputPath}`);
  const sqlInputSha256 = sha256Bytes(readFileSync(sqlInputPath));
  assert(existsSync(layout.programBindingsDir), `missing program bindings dir at ${layout.programBindingsDir}`);

  const adaptedBySelector = new Map(
    discoverAdaptedSelectorFamilies(resolvedVenuesRoot, {}).map((f) => [f.selector.toLowerCase(), f]),
  );
  const dirEntries = readdirSync(resolvedVenuesRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^selector-[0-9a-f]{8}-family$/.test(d.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  const familyEnv = {};
  const activeSelectors = [];
  const creditSelectors = [];
  const claimSelectors = [];
  const disabledSelectors = [];
  const infraSelectors = [];
  const activeProgramsBySelector = {};
  const standbyProgramsBySelector = {};

  for (const entry of dirEntries) {
    const selector = `0x${entry.name.slice(9, 17).toLowerCase()}`;
    const defPath = join(resolvedVenuesRoot, entry.name, `selector-${selector.slice(2)}.json`);
    assert(existsSync(defPath), `missing family definition JSON: ${defPath}`);
    const defRaw = JSON.parse(readFileSync(defPath, "utf8"));
    const domain = defRaw.domain;
    const activation = defRaw.activation ?? defRaw.production?.activation;
    const defaultEnabled = Boolean(activation?.enabled);
    const envKey =
      typeof activation?.envKey === "string"
        ? activation.envKey
        : `SEARCHER_FAMILY_SELECTOR_${selector.slice(2).toUpperCase()}_ENABLED`;
    const explicitEnv = envKey && environment?.[envKey] !== undefined ? environment[envKey] : undefined;
    if (explicitEnv !== undefined) {
      assert(explicitEnv === "0" || explicitEnv === "1", `${envKey} must be exactly 0 or 1`);
    }

    if (domain === "funding") {
      familyEnv[envKey] = defaultEnabled ? "1" : "0";
      if (defaultEnabled) infraSelectors.push(selector);
    } else if (domain === "claim") {
      // Claim families MUST pass orthogonal 4-gate acceptance (schema v2) with
      // matching semanticDigest, >= 85% Gate 1 tx/fullTx discovery, >= 85% Gate 2
      // native anchorBlock cold readiness, Gate 3 BotVM conservation, Gate 4 touch
      // completeness, and sealed claim-bindings + claim-touch-bindings tables.
      // Static legacy `claimVerified: true` receipts are strictly rejected in enforce mode.
      const adaptedInfo = adaptedBySelector.get(selector);
      const rec = receipt.families?.[selector];
      const advisoryEligible = Boolean(adaptedInfo) && (defaultEnabled || rec?.status === "PASS");
      let claimEnabled = adaptedInfo
        ? advisory
          ? advisoryEligible
          : Boolean(
              rec &&
                rec.status === "PASS" &&
                (advisoryStaleness || rec.semanticDigest === adaptedInfo.semanticDigest) &&
                hasLiveActiveClaimMetrics(rec.metrics, receipt),
            )
        : false;
      if (explicitEnv === "0") claimEnabled = false;
      familyEnv[envKey] = claimEnabled ? "1" : "0";
      if (claimEnabled) {
        claimSelectors.push(selector);
        activeSelectors.push(selector);
        const progs = rec && Array.isArray(rec.programs) ? rec.programs : [];
        activeProgramsBySelector[selector] = Object.freeze(
          rec
            ? progs.filter((p) => p.backrunReplayOk).map((p) => p.programId)
            : [...adaptedInfo.programIds],
        );
        standbyProgramsBySelector[selector] = Object.freeze([]);
      } else {
        disabledSelectors.push(selector);
      }
    } else if (domain === "credit") {
      // Credit participates in token-graph enumeration alongside swap & protocol.
      // Adapted credit families (`edge-discovery.json` present) are gated identically
      // by receipt PASS + semanticDigest + live active metrics; synthetic unadapted
      // test fixtures fall back to receipt status / defaultEnabled.
      const adaptedInfo = adaptedBySelector.get(selector);
      const rec = receipt.families?.[selector];
      const advisoryEligible = Boolean(adaptedInfo) && (defaultEnabled || rec?.status === "PASS");
      let creditEnabled = adaptedInfo
        ? advisory
          ? advisoryEligible
          : Boolean(
              rec &&
                rec.status === "PASS" &&
                (advisoryStaleness || rec.semanticDigest === adaptedInfo.semanticDigest) &&
                hasLiveActiveMetrics(rec.metrics),
            )
        : rec
          ? rec.status === "PASS"
          : defaultEnabled;
      if (explicitEnv === "0") creditEnabled = false;
      familyEnv[envKey] = creditEnabled ? "1" : "0";
      if (creditEnabled) {
        creditSelectors.push(selector);
        activeSelectors.push(selector);
        if (adaptedInfo && !rec) {
          activeProgramsBySelector[selector] = Object.freeze([...adaptedInfo.programIds]);
          standbyProgramsBySelector[selector] = Object.freeze([]);
        } else if (adaptedInfo && rec) {
          const progs = Array.isArray(rec.programs) ? rec.programs : [];
          activeProgramsBySelector[selector] = Object.freeze(
            progs.filter((p) => p.quotedEdges > 0 && p.backrunReplayOk).map((p) => p.programId),
          );
          standbyProgramsBySelector[selector] = Object.freeze(
            progs.filter((p) => p.quotedEdges === 0).map((p) => p.programId),
          );
        }
      } else {
        disabledSelectors.push(selector);
      }
    } else if (domain === "swap" || domain === "protocol") {
      const adaptedInfo = adaptedBySelector.get(selector);
      const rec = receipt.families[selector];
      const hasOracleTouch = Boolean(defRaw.oracleTouch);
      const advisoryEligible = Boolean(adaptedInfo) && (defaultEnabled || rec?.status === "PASS");
      let isLiveActive = advisory
        ? advisoryEligible
        : Boolean(
            adaptedInfo &&
              rec &&
              rec.status === "PASS" &&
              (advisoryStaleness || rec.semanticDigest === adaptedInfo.semanticDigest) &&
              (hasLiveActiveMetrics(rec.metrics) ||
                (hasOracleTouch && hasDepletedPassingMetrics(rec.metrics))),
          );
      if (explicitEnv === "0") isLiveActive = false;
      familyEnv[envKey] = isLiveActive ? "1" : "0";
      if (isLiveActive) {
        activeSelectors.push(selector);
        const progs = rec && Array.isArray(rec.programs) ? rec.programs : [];
        activeProgramsBySelector[selector] = Object.freeze(
          rec ? progs.filter((p) => p.quotedEdges > 0 && p.backrunReplayOk).map((p) => p.programId)
            : [...adaptedInfo.programIds],
        );
        standbyProgramsBySelector[selector] = Object.freeze(
          progs.filter((p) => p.quotedEdges === 0).map((p) => p.programId),
        );
      } else {
        disabledSelectors.push(selector);
      }
    } else {
      throw new Error(`unsupported selector domain ${String(domain)} for ${selector}`);
    }
  }

  const readiness = assertProtocolAcceptanceLaunchReady({
    venuesRoot: resolvedVenuesRoot,
    receiptPath: layout.receiptFile,
    currentHead: headToCheck,
    maxAgeBlocks,
    environment: familyEnv,
    enforcement,
    advisoryStaleness,
  });

  let touchBindingsPath;
  let touchBindingsSha256;
  if (
    receipt.touchBindings &&
    typeof receipt.touchBindings.path === "string" &&
    typeof receipt.touchBindings.sha256 === "string"
  ) {
    const candidatePath = resolve(layout.root, receipt.touchBindings.path);
    if (existsSync(candidatePath)) {
      touchBindingsPath = candidatePath;
      touchBindingsSha256 = sha256Bytes(readFileSync(candidatePath));
      if (!advisory) {
        assert.equal(
          touchBindingsSha256,
          receipt.touchBindings.sha256.toLowerCase(),
          `touch bindings SHA-256 mismatch at ${candidatePath}`,
        );
      }
    } else if (!advisory) {
      throw new Error(`missing sealed touch bindings table declared in receipt at ${candidatePath}`);
    }
  } else if (existsSync(layout.touchBindingsFile)) {
    touchBindingsPath = layout.touchBindingsFile;
    touchBindingsSha256 = sha256Bytes(readFileSync(layout.touchBindingsFile));
  }

  let claimBindingsPath;
  let claimBindingsSha256;
  if (
    receipt.claimBindings &&
    typeof receipt.claimBindings.path === "string" &&
    typeof receipt.claimBindings.sha256 === "string"
  ) {
    const candidatePath = resolve(layout.root, receipt.claimBindings.path);
    if (existsSync(candidatePath)) {
      claimBindingsPath = candidatePath;
      claimBindingsSha256 = sha256Bytes(readFileSync(candidatePath));
      if (!advisory) {
        assert.equal(
          claimBindingsSha256,
          receipt.claimBindings.sha256.toLowerCase(),
          `claim bindings SHA-256 mismatch at ${candidatePath}`,
        );
      }
    } else if (!advisory && claimSelectors.length > 0) {
      throw new Error(`missing sealed claim bindings table declared in receipt at ${candidatePath}`);
    }
  } else if (existsSync(layout.claimBindingsFile)) {
    claimBindingsPath = layout.claimBindingsFile;
    claimBindingsSha256 = sha256Bytes(readFileSync(layout.claimBindingsFile));
  }

  let claimTouchBindingsPath;
  let claimTouchBindingsSha256;
  if (
    receipt.claimTouchBindings &&
    typeof receipt.claimTouchBindings.path === "string" &&
    typeof receipt.claimTouchBindings.sha256 === "string"
  ) {
    const candidatePath = resolve(layout.root, receipt.claimTouchBindings.path);
    if (existsSync(candidatePath)) {
      claimTouchBindingsPath = candidatePath;
      claimTouchBindingsSha256 = sha256Bytes(readFileSync(candidatePath));
      if (!advisory) {
        assert.equal(
          claimTouchBindingsSha256,
          receipt.claimTouchBindings.sha256.toLowerCase(),
          `claim touch bindings SHA-256 mismatch at ${candidatePath}`,
        );
      }
    } else if (!advisory && claimSelectors.length > 0) {
      throw new Error(`missing sealed claim touch bindings table declared in receipt at ${candidatePath}`);
    }
  } else if (existsSync(layout.claimTouchBindingsFile)) {
    claimTouchBindingsPath = layout.claimTouchBindingsFile;
    claimTouchBindingsSha256 = sha256Bytes(readFileSync(layout.claimTouchBindingsFile));
  }

  return Object.freeze({
    layout,
    receiptPath: layout.receiptFile,
    tableAnchorBlock: receipt.tableAnchorBlock,
    tableAnchorBlockHash: receipt.tableAnchorBlockHash,
    ageBlocks: readiness.ageBlocks,
    enforcement,
    acceptanceViolations: readiness.violations,
    sqlInputPath,
    sqlInputSha256,
    programBindingsDir: layout.programBindingsDir,
    programBindingsCacheFile: layout.programBindingsCacheFile,
    ...(touchBindingsPath && touchBindingsSha256 ? { touchBindingsPath, touchBindingsSha256 } : {}),
    ...(claimBindingsPath && claimBindingsSha256 ? { claimBindingsPath, claimBindingsSha256 } : {}),
    ...(claimTouchBindingsPath && claimTouchBindingsSha256
      ? { claimTouchBindingsPath, claimTouchBindingsSha256 }
      : {}),
    familyEnv: Object.freeze(familyEnv),
    activeSelectors: Object.freeze(activeSelectors),
    creditSelectors: Object.freeze(creditSelectors),
    claimSelectors: Object.freeze(claimSelectors),
    disabledSelectors: Object.freeze(disabledSelectors),
    infraSelectors: Object.freeze(infraSelectors),
    activeProgramsBySelector: Object.freeze(activeProgramsBySelector),
    standbyProgramsBySelector: Object.freeze(standbyProgramsBySelector),
  });
}

const CAPABILITY_RELATIVE_IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g;

const CAPABILITY_SEED_FILES = Object.freeze({
  compiler: Object.freeze([
    "searcher/production-runtime.ts",
    "searcher/runtime/runtime-environment.ts",
    "searcher/execution/execution-core.ts",
    "searcher/execution/production-leg-compiler.ts",
    "searcher/adapter-credit-runtime.ts",
    "searcher/venues/declarative-execution.ts",
    "searcher/venues/declarative-immutable-topology.ts",
    "searcher/venues/selector-source-identity.ts",
    "searcher/venues/selector-source-issued-route.ts",
    "searcher/venues/selector-native-sql-trial.ts",
    "searcher/execution/execution-leg-session.ts",
    "searcher/backrun/backrun-route-compiler.ts",
    "searcher/claim/claim-exit-planner.ts",
    "searcher/claim/claim-acceptance-gates.ts",
    "searcher/test/protocol-acceptance-test.ts",
    "searcher/simulator/startup-prefix-program.ts",
    "searcher/simulator/credit-batch-probe.ts",
    "adapters/runtime-amount-program.ts",
    "shared/executor/botvm-v4-dynamic-compiler.ts",
  ]),
  optimizationPolicy: Object.freeze([
    "searcher/execution/execution-leg-policy.ts",
  ]),
  lowering: Object.freeze([
    "searcher/simulator/final-sim-lowering.ts",
    "shared/executor/botvm-static-lowering.ts",
    "shared/executor/botvm-execution-optimizer.ts",
  ]),
  settlement: Object.freeze([
    "searcher/execution/execution-core.ts",
    "searcher/execution/execution-settlement.ts",
    "searcher/execution/backrun-targets.ts",
    "searcher/execution/builder-bundle-channel.ts",
    "searcher/execution/mev-blocker-channel.ts",
    "searcher/execution/mev-share-channel.ts",
    "searcher/execution/servo-channel.ts",
    "searcher/execution/bundle-router.ts",
    "searcher/execution/submission-coordinator.ts",
    "searcher/simulator/runtime-settlement.ts",
    "searcher/claim/claim-candidate-source.ts",
    "submitter.ts",
    "shared/submission-fees.ts",
    "shared/coinbase-bribe.ts",
  ]),
  sizing: Object.freeze([
    "searcher/execution/solver-search-session.ts",
    "searcher/simulator/sim-amount-search.ts",
    "searcher/simulator/sim-amount-selector.ts",
    "searcher/simulator/blockscan-sim-amount-selector.ts",
    "searcher/simulator/solver-batch-probe.ts",
    "searcher/simulator/eth-simulate-v1.ts",
    "searcher/simulator/state-diff-override.ts",
    "searcher/solver/solver.ts",
    "searcher/backrun/victim-evaluator.ts",
    "searcher/runtime/backrun-victim-runtime.ts",
  ]),
  touch: Object.freeze([
    "searcher/blockscan-touched-state.ts",
    "searcher/backrun/victim-touch.ts",
    "searcher/build-declarative-production.ts",
    "searcher/build-selector-execution-source.ts",
    "searcher/parquet-edge-touch-bindings.ts",
    "searcher/pool-leg-refresh.ts",
    "searcher/sql-pool-leg-resolver.ts",
    "searcher/sql-edge-live-producer.ts",
    "searcher/sql-oracle-touch-dependencies.ts",
    "searcher/sql-claim-tables.ts",
    "searcher/claim/claim-touch-bindings.ts",
    "searcher/claim/claim-rule4-causal-replay.ts",
    "searcher/claim/claim-acceptance-gates.ts",
    "searcher/rule4-causal-precision-replay.ts",
    "searcher/witness-replay/rule43-candidate-sampler.ts",
    "searcher/witness-replay/witness-selector.ts",
    "searcher/test/protocol-acceptance-test.ts",
    "searcher/runtime/backrun-victim-runtime.ts",
    "searcher/venues/production-pool-log-scopes.ts",
    "searcher/venues/sql-edge-price-log-scopes.ts",
    "searcher/venues/selector-native-definition.ts",
    "searcher/venues/selector-native-credit-definition.ts",
    // V3 shared owners: prefix replay, RPC error classification.
    "searcher/simulator/prefix-replay.ts",
    "shared/rpc/execution-error-classifier.ts",
  ]),
  pricing: Object.freeze([
    "searcher/live-sql-pricing-admission.ts",
    "searcher/blockscan-effective-mid.ts",
    "searcher/quoted-edge-funnel-gate.ts",
    "searcher/sql-startup-price-input.ts",
    "searcher/sql-startup-price-sessions.ts",
    "searcher/sql-live-intake.ts",
    "searcher/simulator/startup-prefix-program.ts",
    "searcher/simulator/credit-batch-probe.ts",
    "searcher/runtime/sql-ready-builder.ts",
    "searcher/runtime/live-blockscan-runtime.ts",
  ]),
  evidence: Object.freeze([
    "searcher/production-runtime.ts",
    "searcher/production-startup-package.mjs",
    "searcher/orderflow/observed-orderflow-journal.ts",
    "searcher/orderflow/orderflow-evidence.ts",
    "searcher/orderflow/servo-source.ts",
    "searcher/orderflow/mev-blocker-source.ts",
    "searcher/orderflow/mev-share-source.ts",
    "searcher/orderflow/public-mempool-source.ts",
    "searcher/orderflow/builder-state-stream-source.ts",
    "searcher/orderflow/kyberswap-dslo-source.ts",
    "searcher/orderflow/ws-handshake-timeout.ts",
    "searcher/simulator/state-diff-override.ts",
    "searcher/competitor-triage.ts",
    "searcher/live-run-victim-selector.ts",
    "searcher/runtime/live-snapshot-client.ts",
    "searcher/runtime/orderflow-listener-lifecycle.ts",
    "searcher/runtime/replay-recovery-orchestrator.ts",
    "searcher/runtime/sql-ready-builder.ts",
    "searcher/backrun/state-stream-historical-replay.ts",
    "searcher/runtime/builder-state-stream-trigger.ts",
    "searcher/runtime/public-mempool-backrun-trigger.ts",
    "searcher/runtime/mev-blocker-backrun-trigger.ts",
    "searcher/live-dryrun-replay-cli.ts",
  ]),
});

const CAPABILITY_REPO_EXTRA_FILES = Object.freeze({
  evidence: Object.freeze([
    "scripts/export-live-readonly-snapshot.mjs",
    "scripts/orderflow-source-catalog.mjs",
  ]),
});

const CAPABILITY_ALLOWED_TRANSITIVE_PREFIXES = Object.freeze({
  compiler: Object.freeze([
    "searcher/execution/production-leg-",
    "searcher/adapter-credit-runtime",
    "searcher/venues/declarative-",
    "searcher/venues/selector-source-",
    "searcher/venues/selector-native-sql-trial",
    "searcher/execution/execution-leg-",
    "searcher/backrun/backrun-route-compiler",
    "searcher/simulator/startup-prefix-program",
    "searcher/simulator/credit-batch-probe",
    "adapters/runtime-amount-",
    "shared/executor/botvm-v4-dynamic-compiler",
  ]),
  optimizationPolicy: Object.freeze([
    "searcher/execution/execution-leg-policy",
  ]),
  lowering: Object.freeze([
    "searcher/simulator/final-sim-lowering",
    "shared/executor/botvm-static-lowering",
    "shared/executor/botvm-execution-optimizer",
  ]),
  settlement: Object.freeze([
    "searcher/execution/execution-settlement",
    "searcher/execution/mev-share-channel",
    "searcher/execution/bundle-router",
    "searcher/execution/submission-coordinator",
    "searcher/simulator/runtime-settlement",
    "submitter",
    "shared/submission-fees",
    "shared/coinbase-bribe",
  ]),
  sizing: Object.freeze([
    "searcher/execution/solver-search-session",
    "searcher/simulator/sim-amount-",
    "searcher/simulator/blockscan-sim-amount-selector",
    "searcher/simulator/solver-batch-probe",
    "searcher/simulator/eth-simulate-v1",
    "searcher/simulator/state-diff-override",
    "searcher/solver/",
    "searcher/backrun/victim-evaluator",
  ]),
  touch: Object.freeze([
    "searcher/blockscan-touched-state",
    "searcher/backrun/victim-touch",
    "searcher/parquet-edge-touch-bindings",
    "searcher/pool-leg-refresh",
    "searcher/rule4-causal-precision-replay",
    "searcher/witness-replay/",
    "searcher/claim/claim-",
    "searcher/runtime/backrun-victim-runtime",
    "searcher/venues/production-pool-log-scopes",
  ]),
  pricing: Object.freeze([
    "searcher/live-sql-pricing-admission",
    "searcher/blockscan-effective-mid",
    "searcher/sql-startup-price-",
    "searcher/simulator/startup-prefix-program",
    "searcher/simulator/credit-batch-probe",
  ]),
  evidence: Object.freeze([
    "searcher/orderflow/observed-orderflow-journal",
    "searcher/orderflow/mev-share-source",
    "searcher/orderflow/ws-handshake-timeout",
    "searcher/simulator/state-diff-override",
    "searcher/live-run-victim-selector",
    "searcher/runtime/live-snapshot-client",
    "searcher/runtime/orderflow-listener-lifecycle",
    "searcher/backrun/state-stream-historical-replay",
    "searcher/runtime/builder-state-stream-trigger",
    "searcher/runtime/public-mempool-backrun-trigger",
    "searcher/runtime/mev-blocker-backrun-trigger",
    "searcher/live-dryrun-replay-cli",
  ]),
});

function resolveRelativeSourceImport(fromFile, specifier, srcRoot) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [];
  if (/\.(?:js|mjs|cjs)$/i.test(base)) {
    const stem = base.replace(/\.(?:js|mjs|cjs)$/i, "");
    candidates.push(`${stem}.ts`, `${stem}.mts`, `${stem}.mjs`, `${stem}.js`);
  } else {
    candidates.push(`${base}.ts`, `${base}.mts`, `${base}.mjs`, `${base}.js`, base);
  }
  for (const cand of candidates) {
    if (!existsSync(cand)) continue;
    const rel = relative(srcRoot, cand).replace(/\\/g, "/");
    if (!rel.startsWith("..") && !rel.includes("/test/") && !/\.(?:test|spec)\./.test(rel)) {
      return { abs: cand, rel };
    }
  }
  return null;
}

function collectCapabilityClosure(srcRoot, capabilityName) {
  const seeds = CAPABILITY_SEED_FILES[capabilityName] ?? [];
  const allowedPrefixes = CAPABILITY_ALLOWED_TRANSITIVE_PREFIXES[capabilityName] ?? [];
  const visited = new Map();
  const queue = [];

  for (const rel of seeds) {
    const abs = resolve(srcRoot, rel);
    if (existsSync(abs)) {
      visited.set(rel, abs);
      queue.push({ abs, rel });
    }
  }

  while (queue.length > 0) {
    const { abs } = queue.shift();
    let content;
    try {
      content = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    CAPABILITY_RELATIVE_IMPORT_RE.lastIndex = 0;
    let m;
    while ((m = CAPABILITY_RELATIVE_IMPORT_RE.exec(content)) !== null) {
      const spec = m[1] || m[2];
      if (!spec) continue;
      const target = resolveRelativeSourceImport(abs, spec, srcRoot);
      if (!target || visited.has(target.rel)) continue;
      if (!allowedPrefixes.some((prefix) => target.rel.startsWith(prefix))) continue;
      visited.set(target.rel, target.abs);
      queue.push(target);
    }
  }

  const repoRootCandidate = resolve(srcRoot, "../..");
  for (const repoRel of CAPABILITY_REPO_EXTRA_FILES[capabilityName] ?? []) {
    const abs = resolve(repoRootCandidate, repoRel);
    if (existsSync(abs)) {
      visited.set(`repo:${repoRel}`, abs);
    }
  }

  const entries = [...visited.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([rel, abs]) => [rel, sha256Bytes(readFileSync(abs))]);
  return {
    files: Object.freeze(entries.map(([rel]) => rel)),
    sha256: sha256Json(["acceptance-capability-v1", capabilityName, entries]),
  };
}

/**
 * Computes deterministic SHA-256 dependency fingerprints for each shared production capability
 * (`compiler`, `optimizationPolicy`, `lowering`, `settlement`, `sizing`, `touch`, `pricing`)
 * via seed files + scoped relative import closure. Changes to unrelated CLI/logging files do
 * not alter any capability fingerprint.
 */
export function computeAcceptanceCapabilityFingerprints(
  listenerSrcRoot = fileURLToPath(new URL("../", import.meta.url)),
) {
  const srcRoot = resolve(listenerSrcRoot);
  const capabilities = {};
  const fileCounts = {};
  const trackedFiles = {};
  for (const capName of Object.keys(CAPABILITY_SEED_FILES)) {
    const closure = collectCapabilityClosure(srcRoot, capName);
    capabilities[capName] = closure.sha256;
    fileCounts[capName] = closure.files.length;
    trackedFiles[capName] = closure.files;
  }
  const overallSha256 = sha256Json([
    "acceptance-capability-manifest",
    ACCEPTANCE_CAPABILITY_MANIFEST_VERSION,
    capabilities,
  ]);
  return Object.freeze({
    schemaVersion: ACCEPTANCE_CAPABILITY_MANIFEST_VERSION,
    capabilities: Object.freeze(capabilities),
    fileCounts: Object.freeze(fileCounts),
    trackedFiles: Object.freeze(trackedFiles),
    overallSha256,
  });
}

/**
 * Merges newly verified capability digests into any prior receipt capability snapshot
 * without silently stamping capabilities that the current verification pass did NOT run.
 */
export function mergeVerifiedCapabilityFingerprints(
  previousFingerprints,
  currentFingerprints,
  verifiedCapabilities,
) {
  assert(
    currentFingerprints &&
      typeof currentFingerprints === "object" &&
      currentFingerprints.capabilities,
    "mergeVerifiedCapabilityFingerprints requires a valid current AcceptanceCapabilityFingerprints object",
  );
  const verifiedSet = new Set(verifiedCapabilities ?? []);
  const capabilities = {};
  const fileCounts = {};
  const trackedFiles = {};
  for (const capName of Object.keys(CAPABILITY_SEED_FILES)) {
    if (verifiedSet.has(capName)) {
      capabilities[capName] = currentFingerprints.capabilities[capName];
      fileCounts[capName] = currentFingerprints.fileCounts?.[capName] ?? 0;
      trackedFiles[capName] = Object.freeze([...(currentFingerprints.trackedFiles?.[capName] ?? [])]);
    } else if (previousFingerprints?.capabilities && previousFingerprints.capabilities[capName] !== undefined) {
      capabilities[capName] = previousFingerprints.capabilities[capName];
      fileCounts[capName] = previousFingerprints.fileCounts?.[capName] ?? 0;
      trackedFiles[capName] = Object.freeze([...(previousFingerprints.trackedFiles?.[capName] ?? [])]);
    }
  }
  const overallSha256 = sha256Json([
    "acceptance-capability-manifest",
    ACCEPTANCE_CAPABILITY_MANIFEST_VERSION,
    capabilities,
  ]);
  return Object.freeze({
    schemaVersion: ACCEPTANCE_CAPABILITY_MANIFEST_VERSION,
    capabilities: Object.freeze(capabilities),
    fileCounts: Object.freeze(fileCounts),
    trackedFiles: Object.freeze(trackedFiles),
    overallSha256,
  });
}

const CAPABILITY_INVALIDATION_RULES = Object.freeze({
  compiler: Object.freeze({
    gates: Object.freeze(["gate2-pricing", "gate3-execution", "execution-parity"]),
    tests: Object.freeze(["src/searcher/test/execution-lane-parity.test.ts", "src/searcher/test/protocol-acceptance-test.ts"]),
    fullFamilyReacceptance: true,
  }),
  optimizationPolicy: Object.freeze({
    gates: Object.freeze(["execution-parity", "gate3-execution"]),
    tests: Object.freeze(["src/searcher/test/execution-lane-parity.test.ts", "src/searcher/test/production-foundation-phase-d.test.ts"]),
    fullFamilyReacceptance: false,
  }),
  lowering: Object.freeze({
    gates: Object.freeze(["lowering-parity", "execution-parity"]),
    tests: Object.freeze(["src/searcher/test/botvm-static-lowering.test.ts", "src/searcher/test/execution-lane-parity.test.ts"]),
    fullFamilyReacceptance: false,
  }),
  settlement: Object.freeze({
    gates: Object.freeze(["settlement-parity", "execution-parity"]),
    tests: Object.freeze([
      "src/searcher/test/priority-fee-guard-and-parabolic-sizing.test.ts",
      "src/searcher/test/claim-proof-execution-ev.test.ts",
      "src/searcher/test/execution-lane-parity.test.ts",
      "src/searcher/test/mev-share-orderflow-and-channel.test.ts",
    ]),
    fullFamilyReacceptance: false,
  }),
  sizing: Object.freeze({
    gates: Object.freeze(["sizing-parity"]),
    tests: Object.freeze([
      "src/searcher/test/priority-fee-guard-and-parabolic-sizing.test.ts",
      "src/searcher/test/shared-batch-optimization.test.ts",
    ]),
    fullFamilyReacceptance: false,
  }),
  touch: Object.freeze({
    gates: Object.freeze(["gate4-touch"]),
    tests: Object.freeze([
      "src/searcher/test/evidence-and-oracle-wiring.test.ts",
      "src/searcher/test/touch-v2-zero-hardcode-batch2.test.ts",
      "src/searcher/test/astra-f01-f08-regressions.test.ts",
      "src/searcher/test/protocol-acceptance-test.ts",
    ]),
    fullFamilyReacceptance: true,
  }),
  pricing: Object.freeze({
    gates: Object.freeze(["gate2-pricing"]),
    tests: Object.freeze(["src/searcher/test/protocol-acceptance-test.ts"]),
    fullFamilyReacceptance: true,
  }),
  evidence: Object.freeze({
    gates: Object.freeze(["evidence-parity"]),
    tests: Object.freeze([
      "src/searcher/test/evidence-and-oracle-wiring.test.ts",
      "src/searcher/test/evidence-output-policy-batch1.test.ts",
      "src/searcher/test/production-runtime-phase-c.test.ts",
      "src/searcher/test/mev-share-orderflow-and-channel.test.ts",
      "src/searcher/test/orderflow-listener-lifecycle.test.ts",
    ]),
    fullFamilyReacceptance: false,
  }),
});

/**
 * Classifies the exact verification / re-acceptance scope invalidated between two
 * `AcceptanceCapabilityFingerprints` snapshots so shared compiler/lowering/settlement
 * changes trigger targeted verification automatically without stale bypasses or needless full re-runs.
 */
export function classifyAcceptanceInvalidationScope(prevFingerprints, nextFingerprints) {
  assert(
    nextFingerprints && typeof nextFingerprints === "object" && nextFingerprints.capabilities,
    "nextFingerprints must be a valid AcceptanceCapabilityFingerprints object",
  );
  const prevCaps = prevFingerprints?.capabilities ?? null;
  const nextCaps = nextFingerprints.capabilities;
  const changedCapabilities = [];
  const gates = new Set();
  const tests = new Set();
  let requiresFullFamilyReacceptance = false;

  for (const capName of Object.keys(CAPABILITY_SEED_FILES)) {
    if (!prevCaps || prevCaps[capName] !== nextCaps[capName]) {
      changedCapabilities.push(capName);
      const rule = CAPABILITY_INVALIDATION_RULES[capName];
      if (rule) {
        for (const g of rule.gates) gates.add(g);
        for (const t of rule.tests) tests.add(t);
        if (rule.fullFamilyReacceptance) requiresFullFamilyReacceptance = true;
      }
    }
  }

  return Object.freeze({
    coldStart: prevCaps === null,
    changedCapabilities: Object.freeze(changedCapabilities),
    invalidatedGates: Object.freeze([...gates].sort()),
    recommendedTestTargets: Object.freeze([...tests].sort()),
    requiresFullFamilyReacceptance,
  });
}

export const REQUIRED_FOUNDATION_GATE_TEST_FILES = Object.freeze([
  "src/searcher/test/execution-lane-parity.test.ts",
  "src/searcher/test/production-runtime-phase-c.test.ts",
  "src/searcher/test/production-foundation-phase-d.test.ts",
  "src/searcher/test/evidence-and-oracle-wiring.test.ts",
  "src/searcher/test/evidence-output-policy-batch1.test.ts",
  "src/searcher/test/touch-v2-zero-hardcode-batch2.test.ts",
  "src/searcher/test/global-gates-counterexamples-batch3.test.ts",
  "src/searcher/test/ready7200-unification-gates.test.ts",
  "src/searcher/test/shared-batch-optimization.test.ts",
  "src/searcher/test/botvm-static-lowering.test.ts",
  "src/searcher/test/claim-proof-execution-ev.test.ts",
  "src/searcher/test/priority-fee-guard-and-parabolic-sizing.test.ts",
  "src/searcher/test/servo-orderflow-and-channel.test.ts",
  "src/searcher/test/mev-share-orderflow-and-channel.test.ts",
  "src/searcher/test/orderflow-listener-lifecycle.test.ts",
  "src/searcher/test/parquet-edge-touch-bindings.test.ts",
  "src/searcher/test/claim-independent-pipeline-acceptance.test.ts",
  "src/searcher/test/v3-wiring-counterexamples.test.ts",
  "../scripts/cloud-live.test.mjs",
  "../scripts/cloud-live-rsi.test.mjs",
  "../scripts/bounded-live-launcher.test.mjs",
  "../scripts/production-startup-package.test.mjs",
  "../scripts/unified-acceptance-dryrun.test.mjs",
]);

export const REQUIRED_FOUNDATION_GATE_ANCHORS = Object.freeze([
  Object.freeze({ group: "B02", pattern: /\bB02\b/ }),
  Object.freeze({ group: "T01", pattern: /\bT01\b/ }),
  Object.freeze({ group: "T02", pattern: /\bT02\b/ }),
  Object.freeze({ group: "T03", pattern: /\bT03\b/ }),
  Object.freeze({ group: "T04", pattern: /\bT04\b/ }),
  Object.freeze({ group: "A01", pattern: /\bA01\b|anti-laundering/i }),
  Object.freeze({ group: "A02", pattern: /\bA02\b/ }),
  Object.freeze({ group: "A03", pattern: /\bA03\b/ }),
  Object.freeze({ group: "A04", pattern: /\bA04\b/ }),
  Object.freeze({ group: "A05", pattern: /\bA05\b/ }),
  Object.freeze({ group: "A06", pattern: /\bA06\b/ }),
  Object.freeze({ group: "S01", pattern: /\bS01\b/ }),
  Object.freeze({ group: "S02", pattern: /\bS02\b/ }),
  Object.freeze({ group: "S03", pattern: /\bS03\b/ }),
  Object.freeze({ group: "S04", pattern: /\bS04\b/ }),
  Object.freeze({ group: "R01", pattern: /\bR01\b/ }),
  Object.freeze({ group: "R02", pattern: /\bR02\b/ }),
  Object.freeze({ group: "R03", pattern: /\bR03\b/ }),
  Object.freeze({ group: "R04", pattern: /\bR04\b/ }),
  Object.freeze({ group: "R05", pattern: /Gate 3:|Ready7200|\bR05\b/i }),
  Object.freeze({ group: "R06", pattern: /\bR06\b/ }),
  Object.freeze({ group: "R07", pattern: /\bR07\b/ }),
  Object.freeze({ group: "C01", pattern: /\bC01\b/ }),
  Object.freeze({ group: "C02", pattern: /\bC02\b/ }),
  Object.freeze({ group: "C03", pattern: /\bC03\b/ }),
  Object.freeze({ group: "D01", pattern: /\bD01\b/ }),
  Object.freeze({ group: "D02", pattern: /\bD02\b/ }),
  Object.freeze({ group: "INHERIT_QUOTE", pattern: /\bINHERIT_QUOTE\b/ }),
  Object.freeze({ group: "INHERIT_CLAIM", pattern: /\bINHERIT_CLAIM\b/ }),
  Object.freeze({ group: "INHERIT_REPLAY", pattern: /\bINHERIT_REPLAY\b/ }),
  Object.freeze({ group: "INHERIT_CACHE", pattern: /\bINHERIT_CACHE\b/ }),
  Object.freeze({ group: "V3_1_STARTUP_FILTER", pattern: /\bV3-1\b/ }),
  Object.freeze({ group: "V3_2_SHARED_OWNERS", pattern: /\bV3-2\b/ }),
  Object.freeze({ group: "V3_3_STRICT_TOUCH", pattern: /\bV3-3\b/ }),
  Object.freeze({ group: "V3_4_LISTENER_BOOT", pattern: /\bV3-4\b/ }),
  Object.freeze({
    group: "MEV_SHARE_JOURNAL",
    pattern: /ObservedOrderflowJournal encodes\/decodes source=mev-share/,
  }),
  Object.freeze({
    group: "ORDERFLOW_LISTENER_LIFECYCLE",
    pattern: /blocks arriving during prewarm/,
  }),
]);

/**
 * Verifies that `npm run test:foundation-gates` genuinely configured, located, and executed
 * every required gate file and mandatory architecture group with zero skips, cancellations,
 * failures, or filtered-to-zero runs (D02).
 */
export function verifyRequiredFoundationGateRun(input) {
  const errors = [];
  const scriptCmd = typeof input.foundationScriptCommand === "string" ? input.foundationScriptCommand : "";
  const listenerDir = typeof input.listenerDir === "string" ? input.listenerDir : null;
  const requiredFiles = input.requiredFiles ?? REQUIRED_FOUNDATION_GATE_TEST_FILES;
  const requiredAnchors = input.requiredAnchors ?? REQUIRED_FOUNDATION_GATE_ANCHORS;

  for (const relFile of requiredFiles) {
    if (!scriptCmd.includes(relFile)) {
      errors.push(`test:foundation-gates script missing required test file: ${relFile}`);
    }
    if (listenerDir && !existsSync(resolve(listenerDir, relFile))) {
      errors.push(`required foundation gate test file missing on disk: ${relFile}`);
    }
  }

  if (input.exitStatus !== 0) {
    errors.push(`test:foundation-gates exited with non-zero status ${String(input.exitStatus)}`);
  }

  const combined = `${input.stdout ?? ""}\n${input.stderr ?? ""}`;
  const extractMetric = (label) => {
    const matches = [...combined.matchAll(new RegExp(`(?:^|\\n)\\s*(?:ℹ|#)\\s+${label}\\s+(\\d+)\\b`, "g"))];
    if (matches.length === 0) return null;
    return Number(matches[matches.length - 1][1]);
  };
  const totalTests = extractMetric("tests");
  const passedTests = extractMetric("pass");
  const failedTests = extractMetric("fail");
  const skippedTests = extractMetric("skipped");
  const cancelledTests = extractMetric("cancelled");

  if (totalTests === null || passedTests === null || failedTests === null) {
    errors.push("test:foundation-gates output missing node:test summary metrics (tests/pass/fail)");
  } else {
    if (totalTests <= 0) {
      errors.push("test:foundation-gates executed 0 tests (filtered-to-zero or empty run)");
    }
    if (failedTests > 0) {
      errors.push(`test:foundation-gates reported ${failedTests} failing tests`);
    }
    if ((skippedTests ?? 0) > 0) {
      errors.push(`test:foundation-gates reported ${skippedTests} skipped tests (skipping required gates is forbidden)`);
    }
    if ((cancelledTests ?? 0) > 0) {
      errors.push(`test:foundation-gates reported ${cancelledTests} cancelled tests`);
    }
    if (passedTests !== totalTests) {
      errors.push(`test:foundation-gates pass count (${passedTests}) !== total tests (${totalTests})`);
    }
  }

  // Extract genuinely passing test titles (exclude skipped/failing/todo lines).
  const passingTitles = [];
  for (const rawLine of combined.split(/\r?\n/)) {
    const specMatch = rawLine.match(/^\s*✔\s+(.+?)\s*\(\d+(?:\.\d+)?m?s\)\s*$/);
    if (specMatch) {
      passingTitles.push(specMatch[1]);
      continue;
    }
    const tapMatch = rawLine.match(/^ok\s+\d+\s+-\s+(.+)$/);
    if (tapMatch && !/#\s*(?:SKIP|TODO)\b/i.test(tapMatch[1])) {
      passingTitles.push(tapMatch[1]);
    }
  }

  for (const anchor of requiredAnchors) {
    if (!passingTitles.some((title) => anchor.pattern.test(title))) {
      errors.push(`test:foundation-gates missing passing anchor test for required group ${anchor.group}`);
    }
  }

  return Object.freeze({
    ok: errors.length === 0,
    totalTests: totalTests ?? 0,
    passedTests: passedTests ?? 0,
    failedTests: failedTests ?? 0,
    skippedTests: skippedTests ?? 0,
    cancelledTests: cancelledTests ?? 0,
    passingTitleCount: passingTitles.length,
    errors: Object.freeze(errors),
  });
}
