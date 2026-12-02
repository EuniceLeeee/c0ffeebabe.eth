import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const DEFAULT_PROTOCOL_ACCEPTANCE_ROOT = "/opt/mev-cloud/protocol-acceptance";
export const ACCEPTANCE_REFRESH_INTERVAL_BLOCKS = 7200;
export const ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS = 8400;
export const ACCEPTANCE_RECEIPT_FILENAME = "protocol-acceptance-receipt.json";

const sha256Bytes = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sha256Json = (value) => sha256Bytes(Buffer.from(JSON.stringify(value), "utf8"));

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
    priceMetaFile: join(root, "tables", "prices", "meta.json"),
    effectiveSnapshotFile: join(root, "tables", "prices", "effective-snapshot.v8"),
    effectiveReplayFile: join(root, "tables", "prices", "effective-replay.v8"),
    familyDigestsFile: join(root, "tables", "prices", "family-digests.json"),
    backrunReplayCacheFile: join(root, "backrun-replay-cache.json"),
    receiptFile: join(root, ACCEPTANCE_RECEIPT_FILENAME),
  });
}

/**
 * Compute deterministic SHA-256 over all protocol-semantic source files in a family
 * directory, deliberately excluding activation.enabled so promoting a passing
 * candidate family does not invalidate its verified acceptance digest.
 */
export function computeFamilySemanticDigest(familyDir) {
  const dir = resolve(familyDir);
  const items = [];
  for (const rel of ["edge-discovery.json", "discover.mjs", "identity.source.json", "execution.source.json"]) {
    const full = join(dir, rel);
    if (existsSync(full)) {
      items.push([rel, sha256Bytes(readFileSync(full))]);
    }
  }
  const programsDir = join(dir, "programs");
  assert(existsSync(programsDir), `missing programs/ directory in ${dir}`);
  const programFiles = readdirSync(programsDir)
    .filter((name) => name.endsWith(".program.json"))
    .sort((a, b) => a.localeCompare(b));
  assert(programFiles.length > 0, `no *.program.json files in ${programsDir}`);
  for (const name of programFiles) {
    items.push([`programs/${name}`, sha256Bytes(readFileSync(join(programsDir, name)))]);
  }
  return sha256Json(items);
}

/**
 * Compute deterministic SHA-256 for a single independent *.program.json file
 * combined with its compiled canonical programKey, so witness tx binding only
 * re-tests when THIS specific program changes.
 */
export function computeIndependentProgramHash(familyDir, programFile, compiledProgramKey) {
  const full = join(resolve(familyDir), "programs", programFile);
  assert(existsSync(full), `missing program file ${full}`);
  const fileSha = sha256Bytes(readFileSync(full));
  return sha256Bytes(Buffer.from(`${fileSha}:${compiledProgramKey}`, "utf8"));
}

/**
 * Scan selector-native families and return every adapted family containing both
 * edge-discovery.json and >= 1 programs/*.program.json file.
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
    const programsDir = join(familyDir, "programs");
    if (!existsSync(programsDir)) continue;
    const programFiles = readdirSync(programsDir)
      .filter((name) => name.endsWith(".program.json"))
      .sort((a, b) => a.localeCompare(b));
    if (programFiles.length === 0) continue;

    const defPath = join(familyDir, `selector-${selector.slice(2)}.json`);
    assert(existsSync(defPath), `missing family definition JSON: ${defPath}`);
    const defRaw = JSON.parse(readFileSync(defPath, "utf8"));
    const activation = defRaw.activation ?? defRaw.production?.activation;
    const defaultEnabled = Boolean(activation?.enabled);
    const envKey = typeof activation?.envKey === "string" ? activation.envKey : null;
    let enabled = defaultEnabled;
    if (envKey && environment[envKey] !== undefined) {
      const envVal = environment[envKey];
      assert(envVal === "0" || envVal === "1", `${envKey} must be exactly 0 or 1`);
      enabled = envVal === "1";
    }
    const programIds = programFiles.map((file) => {
      const parsed = JSON.parse(readFileSync(join(programsDir, file), "utf8"));
      return typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : file.replace(/\.program\.json$/, "");
    });
    out.push(
      Object.freeze({
        selector,
        familyDir,
        enabled,
        defaultEnabled,
        envKey,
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
}) {
  assert(Number.isSafeInteger(currentHead) && currentHead > 0, "invalid currentHead");
  const families = discoverAdaptedSelectorFamilies(venuesRoot, environment);
  const selected = onlyActive ? families.filter((f) => f.enabled) : families;
  const tablesStale =
    !receipt ||
    currentHead < receipt.tableAnchorBlock ||
    currentHead - receipt.tableAnchorBlock > refreshIntervalBlocks;
  const staleOrChangedSelectors = [];
  for (const family of selected) {
    const rec = receipt?.families?.[family.selector];
    if (!rec || rec.semanticDigest !== family.semanticDigest) {
      staleOrChangedSelectors.push(family.selector);
    }
  }
  return Object.freeze({
    tablesStale,
    staleOrChangedSelectors: Object.freeze(staleOrChangedSelectors),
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
}) {
  assert(Number.isSafeInteger(currentHead) && currentHead > 0, `invalid currentHead for launch check: ${currentHead}`);
  const fullReceiptPath = resolve(receiptPath);
  const receipt = readAcceptanceReceipt(fullReceiptPath);
  const violations = [];
  if (!receipt) {
    throw new Error(`Protocol acceptance launch gate failed: missing receipt at ${fullReceiptPath}`);
  }
  if (currentHead < receipt.tableAnchorBlock) {
    violations.push(`currentHead (${currentHead}) < receipt.tableAnchorBlock (${receipt.tableAnchorBlock})`);
  } else if (currentHead - receipt.tableAnchorBlock > maxAgeBlocks) {
    violations.push(
      `acceptance receipt expired: age=${currentHead - receipt.tableAnchorBlock} blocks > max=${maxAgeBlocks} (anchor=${receipt.tableAnchorBlock}, head=${currentHead})`,
    );
  }
  const families = discoverAdaptedSelectorFamilies(venuesRoot, environment);
  const activeFamilies = families.filter((f) => f.enabled);
  if (activeFamilies.length === 0) {
    violations.push(`no active adapted selector families found under ${resolve(venuesRoot)}`);
  }
  for (const family of activeFamilies) {
    const rec = receipt.families[family.selector];
    if (!rec) {
      violations.push(`${family.selector}: missing acceptance record`);
      continue;
    }
    if (rec.semanticDigest !== family.semanticDigest) {
      violations.push(
        `${family.selector}: semanticDigest changed since acceptance (receipt=${rec.semanticDigest.slice(0, 12)}, disk=${family.semanticDigest.slice(0, 12)})`,
      );
    }
    if (rec.status !== "PASS") {
      const detail = Array.isArray(rec.failureReasons) && rec.failureReasons.length > 0 ? `: ${rec.failureReasons.join("; ")}` : "";
      violations.push(`${family.selector}: acceptance status=${rec.status}${detail}`);
      continue;
    }
    const m = rec.metrics;
    if (!hasPassingMetrics(m)) {
      violations.push(`${family.selector}: incomplete metrics in PASS receipt`);
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `Protocol acceptance launch gate BLOCKED launch (${violations.length} violation(s)):\n- ${violations.join("\n- ")}`,
    );
  }
  return Object.freeze({
    passed: true,
    activeCount: activeFamilies.length,
    tableAnchorBlock: receipt.tableAnchorBlock,
    ageBlocks: currentHead - receipt.tableAnchorBlock,
  });
}

function hasPassingMetrics(m) {
  return Boolean(
    m &&
      typeof m.quotedEdges === "number" &&
      m.quotedEdges > 0 &&
      typeof m.txDiscoveryPct === "number" &&
      m.txDiscoveryPct >= 95 &&
      typeof m.effectiveQuotedPct === "number" &&
      m.effectiveQuotedPct > 95 &&
      m.allProgramsVerified === true,
  );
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
}) {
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
  const disabledSelectors = [];
  const infraSelectors = [];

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

    if (domain === "funding" || domain === "credit") {
      familyEnv[envKey] = defaultEnabled ? "1" : "0";
      if (defaultEnabled) infraSelectors.push(selector);
    } else if (domain === "swap" || domain === "protocol") {
      const adaptedInfo = adaptedBySelector.get(selector);
      const rec = receipt.families[selector];
      const isPass = Boolean(
        adaptedInfo &&
          rec &&
          rec.status === "PASS" &&
          rec.semanticDigest === adaptedInfo.semanticDigest &&
          hasPassingMetrics(rec.metrics),
      );
      familyEnv[envKey] = isPass ? "1" : "0";
      if (isPass) activeSelectors.push(selector);
      else disabledSelectors.push(selector);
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
  });

  return Object.freeze({
    layout,
    receiptPath: layout.receiptFile,
    tableAnchorBlock: receipt.tableAnchorBlock,
    tableAnchorBlockHash: receipt.tableAnchorBlockHash,
    ageBlocks: readiness.ageBlocks,
    sqlInputPath,
    sqlInputSha256,
    programBindingsDir: layout.programBindingsDir,
    programBindingsCacheFile: layout.programBindingsCacheFile,
    familyEnv: Object.freeze(familyEnv),
    activeSelectors: Object.freeze(activeSelectors),
    disabledSelectors: Object.freeze(disabledSelectors),
    infraSelectors: Object.freeze(infraSelectors),
  });
}
