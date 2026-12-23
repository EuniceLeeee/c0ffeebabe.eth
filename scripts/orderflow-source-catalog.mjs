// Standalone, zero-server-dependency canonical orderflow source & live strategy catalog.
// Contains ONLY non-secret metadata, strategy preset definitions, explicit opt-in selection,
// credential format validation/redaction, and shadow-log allowlists.
// Readable directly on operator Mac clients (without `listener/`) as well as Cloud launchers,
// sealed releases, Live runtime, and Historical Replay.
import assert from "node:assert/strict";
import { join } from "node:path";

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
    backrunTrigger: "mev-blocker,public-mempool,builder-state-stream,servo,mev-share",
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
    backrunTrigger: "mev-blocker,public-mempool,servo,mev-share",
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
    backrunTrigger: "mev-blocker,public-mempool,builder-state-stream,servo,mev-share",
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
    requiredForStrategies: Object.freeze(["backrun", "backrun-all", "backrun-pamm"]),
    optionalForStrategies: Object.freeze([]),
  }),
  "mev-share": Object.freeze({
    id: "mev-share",
    triggerToken: "mev-share",
    credentialEnvKey: null,
    receivedProp: null,
    credentialLabel: null,
    allowOptionalHexPrefix: false,
    credentialPattern: null,
    redactionToken: null,
    enableEnvKey: null,
    shadowLogEnvKey: "SEARCHER_MEV_SHARE_SHADOW_LOG",
    shadowLogFile: "backrun-mev-share-shadow.jsonl",
    victimReplayChannel: "mev-share",
    companionShadowLogs: Object.freeze([]),
    requiredForStrategies: Object.freeze(["backrun", "backrun-all", "backrun-pamm"]),
    optionalForStrategies: Object.freeze([]),
  }),
});

/** Required backrun sources that may be explicitly opted out in emergencies (`--no-servo` / `--no-mev-share`). */
export const EMERGENCY_OPT_OUT_ORDERFLOW_SOURCES = Object.freeze(["servo", "mev-share"]);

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
    ...(raw.adapter && typeof raw.adapter === "object" ? { adapter: raw.adapter } : {}),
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

/**
 * Parse comma-separated `--orderflow-sources <csv>` CLI flag into normalized source IDs.
 * Rejects empty segments, invalid characters, or duplicate source IDs.
 */
export function parseExplicitOrderflowSources(raw) {
  assert(typeof raw === "string" && raw.trim().length > 0, "invalid --orderflow-sources");
  const seen = new Set();
  const out = [];
  for (const part of raw.split(",")) {
    const id = part.trim().toLowerCase();
    assert(/^[a-z0-9-]+$/.test(id), `invalid orderflow source id: ${part}`);
    assert(!seen.has(id), `duplicate orderflow source: ${id}`);
    seen.add(id);
    out.push(id);
  }
  return Object.freeze(out);
}

/**
 * Validate explicit optional source selection (`--orderflow-sources` / `--enable-servo`)
 * against the strategy preset and the canonical registry.
 *
 * Original presets NEVER implicitly enable optional sources (e.g. SERVO); optional sources
 * are activated ONLY when explicitly requested, and unsupported source/strategy combinations
 * or unknown source names fail closed with an explicit error.
 */
export function resolveSelectedOptionalOrderflowSources(
  strategy = "blockscan",
  { orderflowSources = undefined, enableServo = false, enableMevShare = false } = {},
) {
  assert(PRODUCTION_LIVE_STRATEGIES.includes(strategy), `invalid strategy: ${strategy}`);
  const registry = getEffectiveOrderflowSourceRegistry();
  const requested = new Set();
  if (Array.isArray(orderflowSources)) {
    for (const raw of orderflowSources) {
      const id = String(raw ?? "").trim().toLowerCase();
      assert(/^[a-z0-9-]+$/.test(id), `invalid orderflow source id: ${String(raw)}`);
      requested.add(id);
    }
  } else if (typeof orderflowSources === "string") {
    for (const id of parseExplicitOrderflowSources(orderflowSources)) {
      requested.add(id);
    }
  }
  if (enableServo) {
    requested.add("servo");
  }
  if (enableMevShare) {
    requested.add("mev-share");
  }
  const optionalSelected = [];
  for (const id of [...requested].sort()) {
    const spec = registry[id];
    assert(spec !== undefined, `unsupported orderflow source: ${id}`);
    const isRequired = spec.requiredForStrategies.includes(strategy);
    const isOptional = spec.optionalForStrategies.includes(strategy);
    assert(
      isRequired || isOptional,
      `orderflow source ${id} is not supported for strategy=${strategy}`,
    );
    if (isOptional && !isRequired) {
      optionalSelected.push(id);
    }
  }
  return Object.freeze(optionalSelected);
}

/**
 * Resolves explicit emergency opt-outs (`--no-servo` / `--no-mev-share`) for required backrun
 * orderflow sources. By default (`[]`), ALL 5 backrun sources (`mev-blocker`, `public-mempool`,
 * `builder-state-stream`, `servo`, `mev-share`) are REQUIRED with zero silent drops.
 */
export function resolveDisabledOrderflowSources(
  strategy = "blockscan",
  { enableServo = undefined, enableMevShare = undefined, disabledSources = undefined } = {},
) {
  assert(PRODUCTION_LIVE_STRATEGIES.includes(strategy), `invalid strategy: ${strategy}`);
  const registry = getEffectiveOrderflowSourceRegistry();
  const requested = new Set();
  if (Array.isArray(disabledSources)) {
    for (const raw of disabledSources) {
      const id = String(raw ?? "").trim().toLowerCase();
      assert(/^[a-z0-9-]+$/.test(id), `invalid disabled orderflow source id: ${String(raw)}`);
      requested.add(id);
    }
  }
  if (enableServo === false) requested.add("servo");
  if (enableMevShare === false) requested.add("mev-share");
  const out = [];
  for (const id of [...requested].sort()) {
    assert(
      EMERGENCY_OPT_OUT_ORDERFLOW_SOURCES.includes(id),
      `orderflow source ${id} cannot be opted out`,
    );
    const spec = registry[id];
    const supported =
      spec &&
      (spec.requiredForStrategies.includes(strategy) || spec.optionalForStrategies.includes(strategy));
    assert(supported, `orderflow source ${id} is not supported for strategy=${strategy}`);
    out.push(id);
  }
  return Object.freeze(out);
}

/**
 * Single authoritative strategy-default optional source resolver shared by Mac `cloud-live.mjs`
 * and smoke `verify-manual-live-release.mjs` so both consume the exact same enabled source set
 * while preserving explicit user opt-outs (`enableServo: false`, `enableMevShare: false`, or
 * explicit `--orderflow-sources`).
 * Note: `servo` and `mev-share` are now REQUIRED for `backrun` / `backrun-all` / `backrun-pamm`
 * (see `resolveDisabledOrderflowSources` for explicit emergency opt-out).
 */
export function resolveDefaultOptionalOrderflowSources(
  strategy = "blockscan",
  {
    orderflowSources = undefined,
    enableServo = undefined,
    enableMevShare = undefined,
    useStrategyDefaults = true,
  } = {},
) {
  assert(PRODUCTION_LIVE_STRATEGIES.includes(strategy), `invalid strategy: ${strategy}`);
  const registry = getEffectiveOrderflowSourceRegistry();
  const servoIsOptional = registry.servo?.optionalForStrategies.includes(strategy) ?? false;
  const mevShareIsOptional = registry["mev-share"]?.optionalForStrategies.includes(strategy) ?? false;
  const applyServoDefault =
    useStrategyDefaults &&
    servoIsOptional &&
    strategy === "backrun" &&
    orderflowSources === undefined;
  const applyMevShareDefault =
    useStrategyDefaults &&
    mevShareIsOptional &&
    ["backrun", "backrun-all", "backrun-pamm"].includes(strategy) &&
    orderflowSources === undefined;
  const effServo = enableServo !== undefined ? Boolean(enableServo) : applyServoDefault;
  const effMevShare = enableMevShare !== undefined ? Boolean(enableMevShare) : applyMevShareDefault;
  return resolveSelectedOptionalOrderflowSources(strategy, {
    orderflowSources,
    enableServo: effServo,
    enableMevShare: effMevShare,
  });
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

/**
 * Build the minimal one-shot JSON credential payload sent over SSH stdin from operator Mac.
 * - Required sources for `strategy` ALWAYS validate and require their credential key.
 * - Optional sources (e.g. `servo`) are NEVER read or forwarded unless explicitly selected
 *   via `selectedOptionalSources`; when explicitly selected, missing or malformed keys fail closed.
 */
export function buildClientCredentialPayload(
  strategy = "blockscan",
  secrets = {},
  { confirmation = "human-start", selectedOptionalSources = [], disabledOrderflowSources = [] } = {},
) {
  assert(PRODUCTION_LIVE_STRATEGIES.includes(strategy), `invalid strategy: ${strategy}`);
  const validatedOptional = resolveSelectedOptionalOrderflowSources(strategy, {
    orderflowSources: selectedOptionalSources,
  });
  const validatedDisabled = resolveDisabledOrderflowSources(strategy, {
    disabledSources: disabledOrderflowSources,
  });
  const selectedOptionalSet = new Set(validatedOptional);
  const disabledSet = new Set(validatedDisabled);
  const registry = getEffectiveOrderflowSourceRegistry();
  const payload = {
    OWNER_PRIVATE_KEY: normalizeOwnerPrivateKey(secrets?.OWNER_PRIVATE_KEY),
  };
  for (const spec of Object.values(registry)) {
    if (!spec.credentialEnvKey) continue;
    const isRequired = spec.requiredForStrategies.includes(strategy) && !disabledSet.has(spec.id);
    const isSelectedOptional =
      spec.optionalForStrategies.includes(strategy) &&
      selectedOptionalSet.has(spec.id) &&
      !disabledSet.has(spec.id);
    if (isRequired || isSelectedOptional) {
      payload[spec.credentialEnvKey] = normalizeOrderflowCredentialValue(
        spec,
        secrets?.[spec.credentialEnvKey],
      );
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

/**
 * Reconcile received credentials with the explicitly authorized optional orderflow sources.
 * - Rejects missing required credentials for `strategy` OR any explicitly requested optional source.
 * - Rejects unexpected credentials for optional sources that were NOT explicitly enabled.
 */
export function resolveEnabledOrderflowSourcesFromReceivedCredentials(
  strategy = "blockscan",
  received = {},
  { requestedOptionalSources = [], disabledOrderflowSources = [] } = {},
) {
  assert(PRODUCTION_LIVE_STRATEGIES.includes(strategy), `invalid strategy: ${strategy}`);
  const validatedOptional = resolveSelectedOptionalOrderflowSources(strategy, {
    orderflowSources: requestedOptionalSources,
  });
  const validatedDisabled = resolveDisabledOrderflowSources(strategy, {
    disabledSources: disabledOrderflowSources,
  });
  const requestedSet = new Set(validatedOptional);
  const disabledSet = new Set(validatedDisabled);
  const registry = getEffectiveOrderflowSourceRegistry();
  const credentialFileRecord = { OWNER_PRIVATE_KEY: received.owner };
  const enabledOptionalSources = [];
  for (const spec of Object.values(registry)) {
    if (!spec.credentialEnvKey) continue;
    const prop = spec.receivedProp ?? spec.id;
    const val = received?.[prop];
    const hasVal = typeof val === "string" && val.length > 0;
    if (spec.requiredForStrategies.includes(strategy) && !disabledSet.has(spec.id)) {
      assert(hasVal, `backrun strategy requires ${spec.credentialEnvKey}`);
      credentialFileRecord[spec.credentialEnvKey] = val;
    } else if (requestedSet.has(spec.id) && !disabledSet.has(spec.id)) {
      assert(hasVal, `enabled orderflow source ${spec.id} requires ${spec.credentialEnvKey}`);
      credentialFileRecord[spec.credentialEnvKey] = val;
      enabledOptionalSources.push(spec.id);
    } else if (hasVal) {
      throw new Error(
        `unexpected credential ${spec.credentialEnvKey} for unenabled orderflow source ${spec.id}`,
      );
    }
  }
  for (const id of validatedOptional) {
    const spec = registry[id];
    if (spec && !spec.credentialEnvKey && !disabledSet.has(id) && !enabledOptionalSources.includes(id)) {
      enabledOptionalSources.push(id);
    }
  }
  enabledOptionalSources.sort();
  return Object.freeze({
    credentialFileRecord: Object.freeze(credentialFileRecord),
    enabledOptionalSources: Object.freeze(enabledOptionalSources),
    disabledOrderflowSources: validatedDisabled,
  });
}

export function resolveSupervisorOrderflowCredentials(
  strategy = "blockscan",
  credentialValue = {},
  enabledOptionalSources = [],
  disabledOrderflowSources = [],
) {
  assert(PRODUCTION_LIVE_STRATEGIES.includes(strategy), `invalid strategy: ${strategy}`);
  const owner = credentialValue?.OWNER_PRIVATE_KEY;
  assert(typeof owner === "string" && /^0x[0-9a-f]{64}$/i.test(owner), "invalid key format");
  const registry = getEffectiveOrderflowSourceRegistry();
  const optionalSet = new Set(Array.isArray(enabledOptionalSources) ? enabledOptionalSources : []);
  const disabledSet = new Set(
    resolveDisabledOrderflowSources(strategy, { disabledSources: disabledOrderflowSources }),
  );
  const credentialEnv = {};
  let mevBlockerKey;
  for (const spec of Object.values(registry)) {
    if (!spec.credentialEnvKey) continue;
    const isRequired = spec.requiredForStrategies.includes(strategy) && !disabledSet.has(spec.id);
    const isOptionalEnabled =
      spec.optionalForStrategies.includes(strategy) &&
      optionalSet.has(spec.id) &&
      !disabledSet.has(spec.id);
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
  {
    secret,
    endpoint,
    wsEndpoint = undefined,
    publicMempoolWsEndpoint = undefined,
    mevBlockerKey = undefined,
    credentialEnv = undefined,
  } = {},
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
  if (typeof wsEndpoint === "string" && wsEndpoint.length > 0) {
    out = out.replaceAll(wsEndpoint, "[WS_REDACTED]");
  }
  if (typeof publicMempoolWsEndpoint === "string" && publicMempoolWsEndpoint.length > 0) {
    out = out.replaceAll(publicMempoolWsEndpoint, "[MEMPOOL_WS_REDACTED]");
  }
  return out.replace(/(?:https?|wss?):\/\/[^\s"<>]+/gi, "[URL_REDACTED]");
}

export function resolveStrategyOrderflowSources(
  strategy = "blockscan",
  { enabledOptionalSources = [], disabledOrderflowSources = [] } = {},
) {
  const entry = PRODUCTION_LIVE_STRATEGY_MATRIX[strategy];
  assert(entry !== undefined, `invalid strategy: ${strategy}`);
  if (strategy === "blockscan" || entry.backrunTrigger === "off") {
    assert(
      !Array.isArray(enabledOptionalSources) || enabledOptionalSources.length === 0,
      `optional orderflow sources are not supported for strategy=${strategy}`,
    );
    assert(
      !Array.isArray(disabledOrderflowSources) || disabledOrderflowSources.length === 0,
      `disabled orderflow sources are not supported for strategy=${strategy}`,
    );
    return Object.freeze([]);
  }
  const validatedDisabled = resolveDisabledOrderflowSources(strategy, {
    disabledSources: disabledOrderflowSources,
  });
  const disabledSet = new Set(validatedDisabled);
  const triggers = entry.backrunTrigger
    .split(",")
    .filter((tok) => Boolean(tok) && !disabledSet.has(tok));
  const validatedOptional = resolveSelectedOptionalOrderflowSources(strategy, {
    orderflowSources: enabledOptionalSources,
  });
  const optionalSet = new Set(validatedOptional);
  const registry = getEffectiveOrderflowSourceRegistry();
  for (const spec of Object.values(registry)) {
    if (
      !disabledSet.has(spec.id) &&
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
  "SEARCHER_MEV_SHARE_SHADOW_LOG",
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
  {
    pammOverlayMode = undefined,
    includeOffTrigger = false,
    enabledOptionalSources = [],
    disabledOrderflowSources = [],
  } = {},
) {
  const entry = PRODUCTION_LIVE_STRATEGY_MATRIX[strategy];
  assert(entry !== undefined, `invalid strategy: ${strategy}`);
  const effectivePammOverlay = resolveStrategyPammOverlayMode(strategy, pammOverlayMode);
  if (strategy === "blockscan") {
    resolveStrategyOrderflowSources(strategy, { enabledOptionalSources, disabledOrderflowSources });
    return includeOffTrigger ? { SEARCHER_BACKRUN_TRIGGER: "off" } : {};
  }
  const triggers = resolveStrategyOrderflowSources(strategy, {
    enabledOptionalSources,
    disabledOrderflowSources,
  });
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
