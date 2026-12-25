import {
  executionBoundaryViolations,
  liveNoOfflineAnalysisRepoViolations,
  pureRustCoreViolations,
  sharedCapabilityOwnerViolations,
  singleLineTeardownViolations,
  startupRevertFilterOwnerViolations,
  touchedDiskReadViolations,
  walkCentralTouchTransitiveViolations,
} from "./execution-boundary.js";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { VICTIM_FIXTURES, assertVictimFixturesAreNotArbs } from "../fixtures/victims.js";
import { FROZEN_LEGACY_SINGLE_FILE_FAMILY_DIRS } from "../build-declarative-production.js";
import { liveContinuationFiles } from "../blockscan-live-continuation.js";

const LISTENER_SRC_ROOT = resolve("src");
const SEARCHER_ROOT = resolve("src/searcher");
const VENUES_ROOT = resolve("src/searcher/venues/selector-native");
const SCRIPTS_ROOT = resolve("..", "scripts");

/**
 * PROJECT-WIDE BIGQUERY PROHIBITION GATE (总项目门槛):
 * BigQuery queries are strictly prohibited across the entire repository EXCEPT
 * the single authorized GCS Parquet source-data sync engine
 * (`src/searcher/parquet-trace-engine.ts`), which itself requires explicit
 * `MEV_ALLOW_BIGQUERY_PARQUET_SYNC=1` and a `gs://` destination bucket.
 */
const AUTHORIZED_BIGQUERY_PARQUET_SYNC_FILES = new Set([
  "src/searcher/parquet-trace-engine.ts",
]);

/**
 * Frozen legacy offline-tested helper modules in `scripts/` that contain
 * BigQuery URL/SQL builders only. Live HTTP execution is hard-blocked in
 * `scripts/selector-query-client.mjs` (`googleApi`) and `scripts/bigquery-table.mjs` (`makeApi`).
 * No new scripts may be added here.
 */
const FROZEN_LEGACY_OFFLINE_BQ_URL_SCRIPTS = new Set([
  "scripts/bigquery-table.mjs",
  "scripts/ready-bigquery-sql.mjs",
  "scripts/ready-bigquery-window.mjs",
  "scripts/selector-query-client.mjs",
  "scripts/selector-trace-store.mjs",
  "scripts/selector-window.mjs",
  "scripts/selector-live-funding-export.mjs",
]);

const FROZEN_LEGACY_OFFLINE_BQ_DATASET_SCRIPTS = new Set([
  "scripts/ready-bigquery-window.mjs",
  "scripts/selector-event-catalog-sql.mjs",
  "scripts/selector-sql-sources/canonical-swap-census.mjs",
  "scripts/selector-sql-sources/v2-receipt-component.mjs",
  "scripts/selector-sql-sources/v3-receipt-pair-proof.mjs",
  "scripts/selector-trace-source-sql.mjs",
  "scripts/selector-trace-store-maintain.mjs",
  "scripts/selector-window-calls-sql.mjs",
]);

const FORBIDDEN_BQ_SDK_OR_CLI = [
  /@google-cloud\/bigquery/,
  /\bbq\s+(?:query|extract|load|mk)\b/,
  /SEARCHER_BLOCKSCAN_STARTUP_CATCHUP_SOURCE\s*[:=]\s*["']bigquery["']/,
];

const FORBIDDEN_LIVE_BQ_ACTIVITY_SYMBOLS = [
  "queryBigQueryActivityRows",
  "getBigQueryActivityCutoff",
  "dryRunBigQueryActivity",
  "readBigQueryTouchedRange",
];

const DISALLOWED_IMPORTS = [
  "../research",
  "../../research",
  "../classifier",
  "../../classifier",
  "solve-from-trace",
  "solveFromTrace",
  "NormalizedCallNode",
  "CaptureArbSim",
  "BASE_FLASH",
  "BASE_DEBT",
  "BASE_V3",
  "BASE_V4",
  "buildResolvedWstUsrPlan",
  "buildResolvedXxxPlan",
  "wstUSR-to-DOLA",
  "DOLA-to-wstUSR",
  "SEARCHER_MIN_PROFIT_WSTUSR",
  "minProfitWstUsr",
];

const DISALLOWED_HOT_PATH_TOKENS = [
  "debug_traceTransaction",
  "debugTraceTransaction",
];

const BACKGROUND_TRACE_FILES = new Set([
  // Offline discovery, historical witness extraction, and acceptance funnel gates
  // may inspect historical transaction traces; they are never part of quote/plan/solve hot path.
  "src/searcher/protocol-instance-discovery.ts",
  "src/searcher/observed-call-evidence.ts",
  "src/searcher/quoted-edge-funnel-gate.ts",
  "src/searcher/ready-transaction-input.ts",
  "src/searcher/universe-rebuild-production.ts",
  "src/searcher/venues/selector-source-call-witness.ts",
  "src/searcher/witness-replay/witness-replay-runner.ts",
]);

const DISALLOWED_TX_HASH_BRANCH = /if\s*\([^)]*txHash[^)]*={2,3}\s*["']0x[0-9a-fA-F]{64}["']/;
const DISALLOWED_FIXED_SPLIT = /\botherHalf\s*=.*\/\s*2n/;
const DISALLOWED_IMPACT_DIRECTION = /\bimpact\.direction\s*===/;

const FORBIDDEN_CLAIM_IMPORTS = [
  "blockscan-effective-mid",
  "sql-edge-live-producer",
  "live-sql-pricing-admission",
  "quoted-edge-funnel-gate",
  "planner/planner",
  "solver/solver",
  "blockscan-rust-artifact",
  "selector-native/",
];

/**
 * Live-vs-Test Single-Source Parity Guard:
 * Rules shared with Live MUST live in isolated Live modules (`live-conversion-physics.mjs`
 * and `live-sql-pricing-admission.ts`) and be imported by Test — never re-implemented in Test.
 */
const TEST_ORCHESTRATION_FILES = new Set([
  "src/searcher/test/protocol-acceptance-cli.ts",
  "src/searcher/test/protocol-acceptance-test.ts",
  "src/searcher/quoted-edge-funnel-gate.ts",
  "src/searcher/selector-parity-physical-exclusion.ts",
  "src/searcher/competitor-triage.ts",
]);

const COMPETITOR_GAP_OUTER_SHELL_FILES = new Set([
  "src/searcher/competitor-triage.ts",
]);

const FORBIDDEN_INTERNAL_CORE_IMPORTS_IN_OUTER_SHELL = [
  "planner/",
  "solver/",
  "simulator/",
  "venues/declarative-",
  "blockscan-effective-mid",
  "sql-live-tables",
];

const FORBIDDEN_LOW_LEVEL_LIVE_PRICING_IMPORTS_IN_TEST = [
  "sql-startup-price-input",
  "sql-startup-price-sessions",
  "blockscan-startup-filter",
  "blockscan-startup-node-simulation",
  "selector-source-graph",
  "sql-live-selected-authority",
  "DEFAULT_EFFECTIVE_INPUT_PATH_HOPS",
  "physical-non-conversion-core",
];

const FORBIDDEN_LIVE_PRICING_REIMPL_CALLS_IN_ACCEPTANCE = [
  "buildEffectiveMids(",
  "createEffectiveQuoteSessions(",
  "createBlockScanStartupExecutionPreflight(",
  "createSqlSelectedAuthority(",
  "buildSqlEdgeLiveProducer(",
  "prepareSqlSourceStartupInputs(",
  "startupRevertFilterEnabled(",
  "buildLiveSqlEffectiveMidSnapshot(",
  "createLiveSqlMaterializationSession(",
];

const FORBIDDEN_PHYSICS_REIMPL_PATTERNS_IN_TEST = [
  /\bfunction\s+classifyAssetDeltaMap\b/,
  /\bfunction\s+classifyPhysicalNonConversion\b/,
  /\bfunction\s+verifyDiscoveredEdgePhysical1In1Out\b/,
  /\bNON_PROTOCOL_EVENT_TOPICS\b/,
];

const DISALLOWED_DISCOVER_SUBTREE_LOG_INDEX_TRAP =
  /(?:inSubtree|subtreeLogs)[\s\S]{0,120}\b\w+\.idx\s*[<>]=?\s*\w+Log\.idx/;

const FORBIDDEN_DISCOVER_NON_CONVERSION_SELF_EXEMPTION = [
  "live-conversion-physics",
  "physical-non-conversion-core",
  "classifyPhysicalNonConversion",
  "classifiedExcludedTxCount",
];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full));
    else if (full.endsWith(".ts")) out.push(full);
  }
  return out;
}

function checkLiveTestSingleSourceParity(failures: string[]): void {
  // 1. Dual-consumer lock: shared Live modules must exist and be imported by BOTH Live and Test.
  const requiredDualConsumers: ReadonlyArray<{
    readonly sharedModule: string;
    readonly consumers: ReadonlyArray<{ readonly role: "live" | "test"; readonly path: string; readonly needle: string }>;
  }> = [
    {
      sharedModule: "src/searcher/live-conversion-physics.mjs",
      consumers: [
        {
          role: "live",
          path: resolve(SCRIPTS_ROOT, "selector-family-discovery-compose.mjs"),
          needle: "live-conversion-physics.mjs",
        },
        {
          role: "live",
          path: resolve("src/searcher/parquet-trace-worker.mjs"),
          needle: "live-conversion-physics.mjs",
        },
        {
          role: "test",
          path: resolve("src/searcher/selector-parity-physical-exclusion.ts"),
          needle: "live-conversion-physics.mjs",
        },
      ],
    },
    {
      sharedModule: "src/searcher/live-sql-pricing-admission.ts",
      consumers: [
        {
          role: "live",
          path: resolve("src/searcher/main.ts"),
          needle: "live-sql-pricing-admission",
        },
        {
          role: "live",
          path: resolve("src/searcher/runtime/live-blockscan-runtime.ts"),
          needle: "live-sql-pricing-admission",
        },
        {
          role: "test",
          path: resolve("src/searcher/test/protocol-acceptance-test.ts"),
          needle: "live-sql-pricing-admission",
        },
        {
          role: "test",
          path: resolve("src/searcher/quoted-edge-funnel-gate.ts"),
          needle: "live-sql-pricing-admission",
        },
      ],
    },
    {
      sharedModule: "src/searcher/production-runtime.ts",
      consumers: [
        {
          role: "live",
          path: resolve("src/searcher/main.ts"),
          needle: "createProductionRuntime",
        },
        {
          role: "live",
          path: resolve("src/searcher/live-dryrun-replay-cli.ts"),
          needle: "createProductionRuntime",
        },
        {
          role: "test",
          path: resolve("src/searcher/test/protocol-acceptance-test.ts"),
          needle: "createProductionRuntime",
        },
      ],
    },
    {
      sharedModule: "src/searcher/runtime/live-blockscan-runtime.ts",
      consumers: [
        {
          role: "live",
          path: resolve("src/searcher/production-runtime.ts"),
          needle: "assembleLiveBlockScanRuntime",
        },
        {
          role: "test",
          path: resolve("src/searcher/quoted-edge-funnel-gate.ts"),
          needle: "live-blockscan-runtime",
        },
      ],
    },
    {
      sharedModule: "src/searcher/production-startup-package.mjs",
      consumers: [
        {
          role: "live",
          path: resolve(SCRIPTS_ROOT, "sql-live-policy.mjs"),
          needle: "production-startup-package.mjs",
        },
        {
          role: "live",
          path: resolve(SCRIPTS_ROOT, "unified-acceptance-dryrun.mjs"),
          needle: "production-startup-package.mjs",
        },
        {
          role: "live",
          path: resolve("src/searcher/live-dryrun-replay-cli.ts"),
          needle: "production-startup-package.mjs",
        },
      ],
    },
  ];

  for (const spec of requiredDualConsumers) {
    if (!existsSync(resolve(spec.sharedModule))) {
      failures.push(`[dual-consumer-lock] missing shared Live module ${spec.sharedModule}`);
      continue;
    }
    for (const consumer of spec.consumers) {
      if (!existsSync(consumer.path)) {
        failures.push(`[dual-consumer-lock] missing ${consumer.role} consumer ${consumer.path}`);
        continue;
      }
      const src = readFileSync(consumer.path, "utf8");
      if (!src.includes(consumer.needle)) {
        failures.push(
          `[dual-consumer-lock] ${relative(process.cwd(), consumer.path)} (${consumer.role}) must import shared Live module "${consumer.needle}" instead of maintaining a separate copy`,
        );
      }
    }
  }

  // 2. Scan discover.mjs across all adapted families so discovery cannot self-exempt non-conversions
  // or hardcode fragile Transfer < Event receipt-index ordering.
  if (existsSync(VENUES_ROOT)) {
    for (const entry of readdirSync(VENUES_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^selector-[0-9a-f]{8}-family$/.test(entry.name)) continue;
      const mjsPath = join(VENUES_ROOT, entry.name, "discover.mjs");
      if (!existsSync(mjsPath)) continue;
      const rel = relative(process.cwd(), mjsPath);
      const src = readFileSync(mjsPath, "utf8");
      if (DISALLOWED_DISCOVER_SUBTREE_LOG_INDEX_TRAP.test(src)) {
        failures.push(
          `[discovery-physics-parity] ${rel}: must not hardcode intra-subtree Transfer vs Event receipt index ordering; use ctx.subtreeLogs()`,
        );
      }
      for (const token of FORBIDDEN_DISCOVER_NON_CONVERSION_SELF_EXEMPTION) {
        if (src.includes(token)) {
          failures.push(
            `[discovery-physics-parity] ${rel}: discover.mjs must not self-classify non-conversions ("${token}"); 1-in-1-out truth belongs exclusively to src/searcher/live-conversion-physics.mjs`,
          );
        }
      }
    }
  }
}

function walkSourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === "dist" || entry === "target") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkSourceFiles(full));
    else if (/\.(?:ts|mts|js|mjs|cjs|py|sh)$/.test(entry)) out.push(full);
  }
  return out;
}

function checkProjectWideBigQueryBanGate(failures: string[]): void {
  const repoRoot = resolve("..");

  // 1. Tamper-proof runtime guard presence across all BigQuery gateways & launchers.
  const requiredGuards: ReadonlyArray<{ readonly relFromRepo: string; readonly needles: readonly string[] }> = [
    {
      relFromRepo: "listener/src/searcher/parquet-trace-engine.ts",
      needles: ["assertAuthorizedBigQueryParquetSync", "MEV_ALLOW_BIGQUERY_PARQUET_SYNC", 'storeUri.startsWith("gs://")'],
    },
    {
      relFromRepo: "listener/src/searcher/blockscan-startup-catchup.ts",
      needles: ["BIGQUERY_PROHIBITED"],
    },
    {
      relFromRepo: "listener/src/searcher/blockscan-bigquery-activity.ts",
      needles: ["BIGQUERY_PROHIBITED"],
    },
    {
      relFromRepo: "listener/src/searcher/runtime/sql-ready-builder.ts",
      needles: ["BIGQUERY_PROHIBITED"],
    },
    {
      relFromRepo: "scripts/selector-query-client.mjs",
      needles: ["BIGQUERY_PROHIBITED"],
    },
    {
      relFromRepo: "scripts/bigquery-table.mjs",
      needles: ["BIGQUERY_PROHIBITED"],
    },
    {
      relFromRepo: "scripts/bounded-live-launcher.mjs",
      needles: ["BIGQUERY_PROHIBITED"],
    },
    {
      relFromRepo: "scripts/cloud-live.mjs",
      needles: ["BIGQUERY_PROHIBITED"],
    },
  ];
  for (const guard of requiredGuards) {
    const abs = resolve(repoRoot, guard.relFromRepo);
    if (!existsSync(abs)) {
      failures.push(`[bigquery-ban-gate] missing guarded file: ${guard.relFromRepo}`);
      continue;
    }
    const text = readFileSync(abs, "utf8");
    for (const needle of guard.needles) {
      if (!text.includes(needle)) {
        failures.push(
          `[bigquery-ban-gate] ${guard.relFromRepo}: missing mandatory runtime BigQuery guard "${needle}"`,
        );
      }
    }
  }

  // 2. Scan ALL non-test source files under listener/src/**
  for (const file of walkSourceFiles(LISTENER_SRC_ROOT)) {
    const rel = relative(process.cwd(), file);
    if (
      rel.startsWith("src/searcher/test/") ||
      rel.includes("/test/") ||
      /\.test\./.test(rel)
    ) {
      continue;
    }
    const text = readFileSync(file, "utf8");
    for (const re of FORBIDDEN_BQ_SDK_OR_CLI) {
      if (re.test(text)) {
        failures.push(
          `[bigquery-ban-gate] ${rel}: prohibited BigQuery SDK/CLI/catchup pattern (${re})`,
        );
      }
    }
    if (!AUTHORIZED_BIGQUERY_PARQUET_SYNC_FILES.has(rel)) {
      if (text.includes("bigquery.googleapis.com")) {
        failures.push(
          `[bigquery-ban-gate] ${rel}: BigQuery HTTP endpoint is prohibited outside GCS Parquet source sync (src/searcher/parquet-trace-engine.ts)`,
        );
      }
      if (text.includes("bigquery-public-data.crypto_ethereum")) {
        failures.push(
          `[bigquery-ban-gate] ${rel}: direct crypto_ethereum BigQuery query is prohibited outside GCS Parquet source sync (src/searcher/parquet-trace-engine.ts)`,
        );
      }
    }
    if (rel !== "src/searcher/blockscan-bigquery-activity.ts") {
      for (const sym of FORBIDDEN_LIVE_BQ_ACTIVITY_SYMBOLS) {
        if (text.includes(sym)) {
          failures.push(
            `[bigquery-ban-gate] ${rel}: must not import/call decommissioned BigQuery activity symbol "${sym}"`,
          );
        }
      }
    }
  }

  // 3. Scan ALL non-test scripts under scripts/**
  for (const file of walkSourceFiles(SCRIPTS_ROOT)) {
    const relFromRepo = relative(repoRoot, file);
    if (
      /\.test\./.test(relFromRepo) ||
      relFromRepo.startsWith("scripts/experimental/")
    ) {
      continue;
    }
    const text = readFileSync(file, "utf8");
    for (const re of FORBIDDEN_BQ_SDK_OR_CLI) {
      if (re.test(text)) {
        failures.push(
          `[bigquery-ban-gate] ${relFromRepo}: prohibited BigQuery SDK/CLI/catchup pattern (${re})`,
        );
      }
    }
    if (
      text.includes("bigquery.googleapis.com") &&
      !FROZEN_LEGACY_OFFLINE_BQ_URL_SCRIPTS.has(relFromRepo)
    ) {
      failures.push(
        `[bigquery-ban-gate] ${relFromRepo}: BigQuery HTTP endpoint is prohibited in scripts; read from GCS Parquet store instead`,
      );
    }
    if (
      text.includes("bigquery-public-data.crypto_ethereum") &&
      !FROZEN_LEGACY_OFFLINE_BQ_DATASET_SCRIPTS.has(relFromRepo)
    ) {
      failures.push(
        `[bigquery-ban-gate] ${relFromRepo}: direct crypto_ethereum BigQuery SQL is prohibited in scripts; read from GCS Parquet store instead`,
      );
    }
    if (
      FROZEN_LEGACY_OFFLINE_BQ_URL_SCRIPTS.has(relFromRepo) &&
      relFromRepo !== "scripts/selector-query-client.mjs" &&
      relFromRepo !== "scripts/bigquery-table.mjs" &&
      /\bfetch\s*\(/.test(text)
    ) {
      failures.push(
        `[bigquery-ban-gate] ${relFromRepo}: legacy offline BigQuery helper must not perform direct fetch()`,
      );
    }
  }
}

const FORBIDDEN_LEGACY_BACKRUN_ENV_VARS = [
  "SEARCHER_ENABLE_BACKRUN",
  "SEARCHER_ENABLE_MEMPOOL",
  "SEARCHER_ENABLE_MEV_SHARE",
];

const FORBIDDEN_DELETED_LEGACY_MODULES = [
  "mempool-intake",
  "mempool-intake-refresh-signal",
  "backrun-candidate-pipeline",
  "backrun-execution-source",
  "backrun-live-policy",
  "victim-source-quality",
  "hybrid-live-backend",
  "rpc-anvil-live-backend",
  "rpc-victim-replay",
  "pending-evidence-admission-queue",
  "pending-evidence-session",
  "mempool-router-filter",
  "victim-source-filter",
  "hashonly-submit-gate",
];

const BUILDER_ENDPOINT_TOKENS = [
  "relay.flashbots.net",
  "titanbuilder.xyz",
  "rpc.beaverbuild.org",
  "rpc.bombora.build",
  "rpc.bobthebuilder.xyz",
  "rpc.buildernet.org",
  "rpc.quasar.win",
  "rpc.eurekabuilder.xyz",
  "rpc.btcs.com",
  "rpc.zeusbuilder.xyz",
  "originator.orderflow.ethgas.com",
  "builder-rpc-us.ultrasound.money",
  "rpc.vbuilder.xyz",
];

function checkLegacyBackrunRemovalBoundary(failures: string[]): void {
  const repoRoot = resolve("..");
  for (const file of walkSourceFiles(LISTENER_SRC_ROOT)) {
    const rel = relative(process.cwd(), file);
    if (
      rel.startsWith("src/searcher/test/") ||
      rel.includes("/test/") ||
      /\.test\./.test(rel)
    ) {
      continue;
    }
    const text = readFileSync(file, "utf8");
    for (const envVar of FORBIDDEN_LEGACY_BACKRUN_ENV_VARS) {
      if (text.includes(envVar)) {
        failures.push(
          `[legacy-backrun-removal] ${rel}: forbidden legacy backrun env "${envVar}" must not be reintroduced outside tests`,
        );
      }
    }
  }
  for (const file of walkSourceFiles(SCRIPTS_ROOT)) {
    const relFromRepo = relative(repoRoot, file);
    if (
      /\.test\./.test(relFromRepo) ||
      relFromRepo.includes("/test/") ||
      relFromRepo.includes("/tests/")
    ) {
      continue;
    }
    const text = readFileSync(file, "utf8");
    for (const envVar of FORBIDDEN_LEGACY_BACKRUN_ENV_VARS) {
      if (text.includes(envVar)) {
        failures.push(
          `[legacy-backrun-removal] ${relFromRepo}: forbidden legacy backrun env "${envVar}" must not be reintroduced outside tests`,
        );
      }
    }
  }
}

function checkAuthoringAndClaimBypassBoundary(failures: string[]): void {
  // 1. Private claim schema fork must stay permanently deleted.
  const privateClaimSchema = resolve(SEARCHER_ROOT, "venues/selector-native-claim-definition.ts");
  if (existsSync(privateClaimSchema)) {
    failures.push(
      `[authoring-boundary] src/searcher/venues/selector-native-claim-definition.ts must not be reintroduced; domain='claim' shares selector-native-definition.ts`,
    );
  }
  const familyDefRouter = readFileSync(resolve(SEARCHER_ROOT, "venues/selector-family-definition.ts"), "utf8");
  if (familyDefRouter.includes("selector-native-claim-definition") || familyDefRouter.includes("normalizeSelectorNativeClaimDefinition")) {
    failures.push(
      `[authoring-boundary] src/searcher/venues/selector-family-definition.ts must route domain='claim' through shared normalizeSelectorNativeExecutionDefinition, not a private parser`,
    );
  }

  // 2. Claim families must NEVER bypass unified acceptance / launch gates.
  const gateFiles = [
    "src/searcher/production-startup-package.mjs",
    "src/searcher/protocol-acceptance-guard-core.mjs",
    "src/searcher/test/protocol-acceptance-cli.ts",
  ];
  for (const rel of gateFiles) {
    const text = readFileSync(resolve(rel), "utf8");
    if (/domain\s*===\s*["']funding["']\s*\|\|\s*(?:\w+\.)?domain\s*===\s*["']claim["']/.test(text)) {
      failures.push(
        `[claim-acceptance-gate] ${rel}: domain='claim' must not share funding's acceptance bypass; claim must pass unified receipt + semanticDigest gating`,
      );
    }
  }

  // 3. Shrink-only single-file ratchet: every non-funding family outside FROZEN_LEGACY_SINGLE_FILE_FAMILY_DIRS
  //    (and EVERY domain='claim' family without exception) must own the unified 4-file source bundle.
  const seenFamilyDirs = new Set<string>();
  for (const entry of readdirSync(VENUES_ROOT, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !/^selector-[0-9a-f]{8}-family$/.test(entry.name)) continue;
    seenFamilyDirs.add(entry.name);
    const famDir = join(VENUES_ROOT, entry.name);
    const hex = entry.name.slice(9, 17);
    const defPath = join(famDir, `selector-${hex}.json`);
    if (!existsSync(defPath)) {
      failures.push(`[authoring-boundary] ${entry.name}: missing generated selector-${hex}.json`);
      continue;
    }
    const def = JSON.parse(readFileSync(defPath, "utf8")) as { readonly domain?: string };
    const hasExecSrc = existsSync(join(famDir, "execution.source.json"));
    const hasIdSrc = existsSync(join(famDir, "identity.source.json"));
    const hasEdgeDisc = existsSync(join(famDir, "edge-discovery.json"));
    const progsDir = join(famDir, "programs");
    const hasProgFiles =
      existsSync(progsDir) &&
      readdirSync(progsDir).some((name) => name.endsWith(".program.json"));

    if (def.domain === "claim") {
      if (FROZEN_LEGACY_SINGLE_FILE_FAMILY_DIRS.has(entry.name)) {
        failures.push(`[authoring-boundary] ${entry.name}: domain='claim' is forbidden in FROZEN_LEGACY_SINGLE_FILE_FAMILY_DIRS`);
      }
      if (!hasExecSrc || !hasIdSrc || !hasEdgeDisc || !hasProgFiles) {
        failures.push(
          `[authoring-boundary] ${entry.name}: domain='claim' must own execution.source.json, identity.source.json, edge-discovery.json, and programs/*.program.json`,
        );
      } else {
        const edgeDisc = JSON.parse(readFileSync(join(famDir, "edge-discovery.json"), "utf8")) as { readonly type?: unknown };
        if (edgeDisc.type !== "zeroInOutClaim" && edgeDisc.type !== "familyModule") {
          failures.push(
            `[authoring-boundary] ${entry.name}: claim edge-discovery.json must declare type='zeroInOutClaim' or 'familyModule'`,
          );
        }
      }
      continue;
    }

    if (def.domain === "funding") continue;

    if (hasExecSrc) {
      if (FROZEN_LEGACY_SINGLE_FILE_FAMILY_DIRS.has(entry.name)) {
        failures.push(
          `[authoring-boundary] ${entry.name}: migrated to execution.source.json — remove it from FROZEN_LEGACY_SINGLE_FILE_FAMILY_DIRS (shrink-only ratchet)`,
        );
      }
      if (!hasEdgeDisc || !hasProgFiles) {
        failures.push(
          `[authoring-boundary] ${entry.name}: execution.source.json requires edge-discovery.json and programs/*.program.json`,
        );
      }
    } else if (!FROZEN_LEGACY_SINGLE_FILE_FAMILY_DIRS.has(entry.name)) {
      failures.push(
        `[authoring-boundary] ${entry.name} (domain=${String(def.domain)}): new single-file JSON family is forbidden; author execution.source.json + identity.source.json + programs/*.program.json + edge-discovery.json`,
      );
    }
  }
  for (const frozenDir of FROZEN_LEGACY_SINGLE_FILE_FAMILY_DIRS) {
    if (!seenFamilyDirs.has(frozenDir)) {
      failures.push(
        `[authoring-boundary] FROZEN_LEGACY_SINGLE_FILE_FAMILY_DIRS contains missing directory "${frozenDir}" — prune stale entries`,
      );
    }
  }
}

/**
 * Global On-Chain Historical Trace / Analysis RPC Allowlist (`#26`, same mechanism as
 * BigQuery allowlist). Strictly scoped to the unified offline replay stack + offline RPC proxy.
 *
 * Hard invariant: ZERO Live paths (`main.ts`, `production-runtime.ts`, `runtime/`, `backrun/`,
 * `execution/`, `orderflow/`, `detector/`) and ZERO parallel `scripts/` analysis tools!
 */
const AUTHORIZED_ONCHAIN_ANALYSIS_FILES = new Set([
  // Unified offline replay trace owners (`live-run-gap-report.ts` & `live-run-victim-selector.ts`
  // are pure reconciliation/data layers with ZERO direct trace RPC calls!)
  "listener/src/searcher/competitor-triage.ts",
  "listener/src/searcher/live-dryrun-replay-cli.ts",
  "listener/src/searcher/simulator/acceptance-batch-rpc.ts",
]);

/**
 * Frozen pre-existing non-analysis infrastructure / acceptance / rebuild / legacy diagnostic
 * files that already reference trace RPCs (same freeze mechanism as `FROZEN_LEGACY_OFFLINE_BQ_*`).
 * NO new files may ever be added to this set; new offline analysis belongs strictly in `searcher:replay-live`.
 */
const FROZEN_LEGACY_TRACE_INFRA_FILES = new Set([
  "listener/src/searcher/analyze-address-live-coverage.ts",
  "listener/src/searcher/blockscan-activity-prefetch.ts",
  "listener/src/searcher/blockscan-activity-transport.ts",
  "listener/src/searcher/blockscan-touched-state.ts",
  "listener/src/searcher/observed-call-evidence.ts",
  "listener/src/searcher/quoted-edge-funnel-gate.ts",
  "listener/src/searcher/ready-activity-archive.ts",
  "listener/src/searcher/ready-family-update-cli.ts",
  "listener/src/searcher/ready-transaction-input.ts",
  "listener/src/searcher/universe-rebuild-production.ts",
  "listener/src/searcher/venues/selector-source-call-witness.ts",
  "listener/src/searcher/witness-replay/witness-replay-runner.ts",
  "listener/src/shared/state/state-backend.ts",
  "listener/src/classifier.ts",
  "listener/src/replicate.ts",
  "listener/src/research/debug-revert.ts",
  "listener/src/test-regression.ts",
]);

const ONCHAIN_TRACE_RPC_METHODS = [
  "debug_traceBlockByNumber",
  "debug_traceTransaction",
  "trace_block",
  "trace_replayBlockTransactions",
  "trace_transaction",
  "trace_replayTransaction",
] as const;

function checkOnchainAnalysisAllowlistGate(failures: string[]): void {
  const repoRoot = resolve("..");
  const scriptFiles: Array<{ readonly relFromRepo: string }> = [];

  for (const file of walkSourceFiles(LISTENER_SRC_ROOT)) {
    const relFromRepo = relative(repoRoot, file).replaceAll("\\", "/");
    if (
      relFromRepo.startsWith("listener/src/searcher/test/") ||
      relFromRepo.includes("/test/") ||
      /\.test\./.test(relFromRepo)
    ) {
      continue;
    }
    if (AUTHORIZED_ONCHAIN_ANALYSIS_FILES.has(relFromRepo) || FROZEN_LEGACY_TRACE_INFRA_FILES.has(relFromRepo)) continue;
    const text = readFileSync(file, "utf8");
    for (const method of ONCHAIN_TRACE_RPC_METHODS) {
      if (text.includes(method)) {
        failures.push(
          `[onchain-analysis-allowlist] ${relFromRepo}: unallowlisted trace RPC "${method}" is forbidden; offline trace scanning belongs strictly in competitor-triage.ts`,
        );
      }
    }
  }

  for (const file of walkSourceFiles(SCRIPTS_ROOT)) {
    const relFromRepo = relative(repoRoot, file).replaceAll("\\", "/");
    if (/\.test\./.test(relFromRepo)) {
      continue;
    }
    scriptFiles.push({ relFromRepo });
    if (AUTHORIZED_ONCHAIN_ANALYSIS_FILES.has(relFromRepo) || FROZEN_LEGACY_TRACE_INFRA_FILES.has(relFromRepo)) continue;
    const text = readFileSync(file, "utf8");
    for (const method of ONCHAIN_TRACE_RPC_METHODS) {
      if (text.includes(method)) {
        failures.push(
          `[onchain-analysis-allowlist] ${relFromRepo}: trace RPC "${method}" is forbidden in scripts/; extend searcher:replay-live instead`,
        );
      }
    }
  }

  failures.push(...liveNoOfflineAnalysisRepoViolations(scriptFiles));
}

function astLeafName(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return "";
}

/**
 * Permanent Drift Gate A: Three-Entry Shared Production Runtime (`[three-entry-production-runtime]`)
 * Verifies `searcher:live` (`main.ts`), `searcher:replay-live` (`live-dryrun-replay-cli.ts`), and
 * `accept:protocols` (`test/protocol-acceptance-cli.ts` -> `test/protocol-acceptance-test.ts`)
 * all route through `createProductionRuntime` (with read-only / dry-run flags on non-live entries).
 */
function checkThreeEntryProductionRuntimeGate(failures: string[]): void {
  const pkgPath = resolve("package.json");
  if (!existsSync(pkgPath)) return;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
  const scripts = pkg.scripts ?? {};
  const expectedEntries: Record<string, string> = {
    "searcher:live": "src/searcher/main.ts",
    "searcher:replay-live": "src/searcher/live-dryrun-replay-cli.ts",
    "accept:protocols": "src/searcher/test/protocol-acceptance-cli.ts",
  };
  for (const [scriptName, relTarget] of Object.entries(expectedEntries)) {
    if (!scripts[scriptName]?.includes(relTarget)) {
      failures.push(`[three-entry-production-runtime] package.json script "${scriptName}" must point to ${relTarget}`);
    }
  }
  const hostFiles = [
    { rel: "main.ts", requireReadOnlyFlags: false },
    { rel: "live-dryrun-replay-cli.ts", requireReadOnlyFlags: true },
    { rel: "test/protocol-acceptance-test.ts", requireReadOnlyFlags: true },
  ];
  for (const host of hostFiles) {
    const abs = join(SEARCHER_ROOT, host.rel);
    if (!existsSync(abs)) {
      failures.push(`[three-entry-production-runtime] missing entry host ${host.rel}`);
      continue;
    }
    const ast = ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true);
    let importsRuntime = false;
    const runtimeCalls: ts.CallExpression[] = [];
    const walkAst = (n: ts.Node) => {
      if (ts.isImportDeclaration(n) && ts.isStringLiteralLike(n.moduleSpecifier)) {
        if (/\/production-runtime\.[jt]s$/.test(n.moduleSpecifier.text)) importsRuntime = true;
      }
      if (ts.isCallExpression(n)) {
        if (
          n.expression.kind === ts.SyntaxKind.ImportKeyword &&
          n.arguments[0] &&
          ts.isStringLiteralLike(n.arguments[0]) &&
          /\/production-runtime\.[jt]s$/.test(n.arguments[0].text)
        ) {
          importsRuntime = true;
        }
        if (astLeafName(n.expression) === "createProductionRuntime") runtimeCalls.push(n);
      }
      ts.forEachChild(n, walkAst);
    };
    walkAst(ast);
    if (!importsRuntime) {
      failures.push(`[three-entry-production-runtime] ${host.rel}: must import shared production-runtime`);
    }
    if (runtimeCalls.length === 0) {
      failures.push(`[three-entry-production-runtime] ${host.rel}: must invoke createProductionRuntime()`);
    }
    if (host.requireReadOnlyFlags) {
      for (const call of runtimeCalls) {
        for (const requiredKey of ["historicalReadOnly", "dryRunRecordOnly"]) {
          let foundTrue = false;
          const findProp = (sub: ts.Node) => {
            if (
              ts.isPropertyAssignment(sub) &&
              (ts.isIdentifier(sub.name) || ts.isStringLiteral(sub.name)) &&
              sub.name.text === requiredKey &&
              sub.initializer.kind === ts.SyntaxKind.TrueKeyword
            ) {
              foundTrue = true;
            }
            ts.forEachChild(sub, findProp);
          };
          findProp(call);
          if (!foundTrue) {
            failures.push(
              `[three-entry-production-runtime] ${host.rel}: createProductionRuntime() call must set ${requiredKey}: true`,
            );
          }
        }
      }
    }
  }
}

/**
 * Permanent Drift Gate B: Live Transitive Dependency Isolation (`[live-transitive-no-offline-analysis]`)
 * Recursively follows all local runtime (non-type-only) imports, re-exports, dynamic `import()`,
 * and `require()` starting at `src/searcher/main.ts` to guarantee offline analysis modules can NEVER
 * leak indirectly into Live via intermediate helper modules.
 */
function checkLiveTransitiveNoOfflineAnalysisGate(failures: string[]): void {
  const denied = new Set(
    [
      "live-dryrun-replay-cli.ts",
      "competitor-triage.ts",
      "live-run-gap-report.ts",
      "live-run-victim-selector.ts",
      "orderflow/orderflow-evidence.ts",
      "venues/call-tree-pool-folding.ts",
    ].map((f) => join(SEARCHER_ROOT, f)),
  );
  const visited = new Set<string>();
  const srcRootPrefix = LISTENER_SRC_ROOT + "/";

  const visit = (filePath: string, chain: readonly string[]): void => {
    if (visited.has(filePath)) return;
    visited.add(filePath);
    const nextChain = [...chain, relative(resolve("."), filePath).replaceAll("\\", "/")];
    if (denied.has(filePath)) {
      failures.push(
        `[live-transitive-no-offline-analysis] Live runtime graph reaches offline analysis module: ${nextChain.join(" -> ")}`,
      );
      return;
    }
    const ast = ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true);
    const follow = (spec: string): void => {
      if (!spec.startsWith(".")) return;
      const base = resolve(dirname(filePath), spec);
      if (!base.startsWith(srcRootPrefix)) return;
      const candidates = [
        base.replace(/\.js$/, ".ts"),
        base.replace(/\.mjs$/, ".mts"),
        base + ".ts",
        base,
        join(base, "index.ts"),
      ];
      const hit = candidates.find((p) => /\.[cm]?[jt]s$/.test(p) && existsSync(p) && statSync(p).isFile());
      if (hit) visit(hit, nextChain);
    };
    for (const stmt of ast.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
        const clause = stmt.importClause;
        const named = clause?.namedBindings;
        const allTypeOnly =
          Boolean(clause?.isTypeOnly) ||
          (!clause?.name &&
            named !== undefined &&
            ts.isNamedImports(named) &&
            named.elements.length > 0 &&
            named.elements.every((e) => e.isTypeOnly));
        if (!allTypeOnly) follow(stmt.moduleSpecifier.text);
      } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
        if (stmt.isTypeOnly) continue;
        const c = stmt.exportClause;
        if (c && ts.isNamedExports(c) && c.elements.length > 0 && c.elements.every((e) => e.isTypeOnly)) continue;
        follow(stmt.moduleSpecifier.text);
      }
    }
    const walkCalls = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        (n.expression.kind === ts.SyntaxKind.ImportKeyword || astLeafName(n.expression) === "require") &&
        n.arguments[0] &&
        ts.isStringLiteralLike(n.arguments[0])
      ) {
        follow(n.arguments[0].text);
      }
      ts.forEachChild(n, walkCalls);
    };
    walkCalls(ast);
  };

  visit(join(SEARCHER_ROOT, "main.ts"), []);
  if (!visited.has(join(SEARCHER_ROOT, "production-runtime.ts"))) {
    failures.push("[live-transitive-no-offline-analysis] failed to trace main.ts -> production-runtime.ts");
  }
}

/**
 * Permanent Drift Gate C: Unified Strategy Single-Owner Call Graph (`[unified-strategy-single-owner]`)
 * Statically verifies that both `competitor-triage.ts#triageCompetitorTx` and
 * `live-run-gap-report.ts#buildLiveRunGapReport` converge on a shared strategy-producing function
 * inside `competitor-triage.ts` (preventing parallel/divergent BLOCKSCAN vs BACKRUN classifiers).
 */
function checkUnifiedStrategySingleOwnerGate(failures: string[]): void {
  const coreFile = "competitor-triage.ts";
  const gapFile = "live-run-gap-report.ts";
  const files = [coreFile, gapFile].filter((f) => existsSync(join(SEARCHER_ROOT, f)));
  if (!files.includes(coreFile) || !files.includes(gapFile)) return;
  const astByFile = new Map<string, ts.SourceFile>();
  const defs = new Map<string, ts.Node>();
  for (const f of files) {
    const abs = join(SEARCHER_ROOT, f);
    const ast = ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true);
    astByFile.set(f, ast);
    for (const stmt of ast.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        defs.set(`${f}#${stmt.name.text}`, stmt.body);
      } else if (ts.isVariableStatement(stmt)) {
        for (const d of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(d.name) &&
            d.initializer &&
            (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
          ) {
            defs.set(`${f}#${d.name.text}`, d.initializer.body);
          }
        }
      }
    }
  }
  const collectReachable = (entry: string): Set<string> => {
    const seen = new Set<string>();
    const pending = [entry];
    while (pending.length > 0) {
      const curr = pending.pop()!;
      if (seen.has(curr) || !defs.has(curr)) continue;
      seen.add(curr);
      const file = curr.split("#")[0]!;
      const ast = astByFile.get(file)!;
      const aliases = new Map<string, string>();
      for (const stmt of ast.statements) {
        if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteralLike(stmt.moduleSpecifier)) continue;
        const named = stmt.importClause?.namedBindings;
        const dest = stmt.moduleSpecifier.text.replace(/^\.\//, "").replace(/\.js$/, ".ts");
        if (!astByFile.has(dest) || !named || !ts.isNamedImports(named)) continue;
        for (const item of named.elements) {
          aliases.set(item.name.text, `${dest}#${(item.propertyName ?? item.name).text}`);
        }
      }
      const walkCalls = (n: ts.Node) => {
        if (ts.isCallExpression(n)) {
          const name = astLeafName(n.expression);
          if (aliases.has(name)) pending.push(aliases.get(name)!);
          else if (defs.has(`${file}#${name}`)) pending.push(`${file}#${name}`);
        }
        ts.forEachChild(n, walkCalls);
      };
      walkCalls(defs.get(curr)!);
    }
    return seen;
  };
  const ordinary = collectReachable(`${coreFile}#triageCompetitorTx`);
  const fromGap = collectReachable(`${gapFile}#buildLiveRunGapReport`);
  const sharedCore = [...ordinary].filter((id) => id.startsWith(`${coreFile}#`) && fromGap.has(id));
  const hasStrategyClassifier = sharedCore.some((id) => {
    const body = defs.get(id)!;
    let hasBlockscan = false;
    let hasBackrun = false;
    let hasStrategyProp = false;
    const scan = (n: ts.Node) => {
      if (ts.isStringLiteralLike(n)) {
        if (n.text === "BLOCKSCAN") hasBlockscan = true;
        if (n.text === "BACKRUN") hasBackrun = true;
      }
      if (
        (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) &&
        (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) &&
        n.name.text === "strategyKind"
      ) {
        hasStrategyProp = true;
      }
      ts.forEachChild(n, scan);
    };
    scan(body);
    return hasStrategyProp || (hasBlockscan && hasBackrun);
  });
  if (!hasStrategyClassifier) {
    failures.push(
      `[unified-strategy-single-owner] triageCompetitorTx and buildLiveRunGapReport must converge on a shared strategy-producing function in ${coreFile}`,
    );
  }
}

function checkStartupRevertFilterSingleOwner(failures: string[]): void {
  const repoRoot = resolve("..");
  const files = [...walkSourceFiles(SEARCHER_ROOT), ...walkSourceFiles(SCRIPTS_ROOT)]
    .filter((f) => /\.(?:ts|mts|mjs|js)$/.test(f))
    .map((f) => ({ relFromRepo: relative(repoRoot, f).split("\\").join("/"), text: readFileSync(f, "utf8") }));
  failures.push(...startupRevertFilterOwnerViolations(files));
  const listenerFiles = walkSourceFiles(LISTENER_SRC_ROOT)
    .filter((f) => /\.(?:ts|mts|mjs|js)$/.test(f))
    .map((f) => ({ relFromRepo: relative(repoRoot, f).split("\\").join("/"), text: readFileSync(f, "utf8") }));
  failures.push(...sharedCapabilityOwnerViolations(listenerFiles));
  failures.push(...singleLineTeardownViolations(listenerFiles));

  const rustSrcRoot = existsSync(resolve("rust-enumerator/src"))
    ? resolve("rust-enumerator/src")
    : resolve(dirname(fileURLToPath(import.meta.url)), "../../../rust-enumerator/src");
  failures.push(...pureRustCoreViolations(rustSrcRoot));
}

function main(): void {
  assertVictimFixturesAreNotArbs();
  const failures: string[] = [];
  if (VICTIM_FIXTURES.length < 2) {
    failures.push(`fixtures: expected >= 2 victim fixtures, got ${VICTIM_FIXTURES.length}`);
  }

  checkLiveTestSingleSourceParity(failures);
  checkProjectWideBigQueryBanGate(failures);
  checkOnchainAnalysisAllowlistGate(failures);
  checkThreeEntryProductionRuntimeGate(failures);
  checkLiveTransitiveNoOfflineAnalysisGate(failures);
  checkUnifiedStrategySingleOwnerGate(failures);
  checkLegacyBackrunRemovalBoundary(failures);
  checkAuthoringAndClaimBypassBoundary(failures);
  checkStartupRevertFilterSingleOwner(failures);

  // Swap L0 pricing-kernel isolation: no file hashed into liveContinuationFiles()
  // may import Claim runtime, Claim venue, or Claim table modules.
  const srcRoot = resolve("src");
  const FORBIDDEN_CLAIM_IN_L0_RE =
    /from\s+["'][^"']*(?:\/claim\/|selector-native-claim|declarative-claim-proof|sql-claim-tables)(?:\.js|\.ts)?["']/;
  for (const [relFile] of liveContinuationFiles(srcRoot)) {
    const absFile = resolve(srcRoot, relFile);
    if (!existsSync(absFile)) continue;
    if (
      relFile === "searcher/venues/selector-native-claim.ts" ||
      relFile === "searcher/venues/declarative-claim-proof.ts" ||
      relFile.startsWith("searcher/claim/")
    ) {
      failures.push(`[claim-l0-isolation] ${relFile} must not be included in Swap L0 liveContinuationFiles()`);
      continue;
    }
    const content = readFileSync(absFile, "utf8");
    // selector-family-module.ts dispatches all selector domains by design; check all other L0 pricing kernel files.
    if (relFile !== "searcher/venues/selector-family-module.ts" && FORBIDDEN_CLAIM_IN_L0_RE.test(content)) {
      failures.push(
        `[claim-l0-isolation] L0 pricing kernel file ${relFile} must not import Claim modules`,
      );
    }
  }

  for (const file of walk(SEARCHER_ROOT)) {
    const rel = relative(process.cwd(), file);
    if (rel.endsWith("src/searcher/test/boundary.ts")) continue;
    const text = readFileSync(file, "utf8");

    for (const violation of executionBoundaryViolations(rel, text)) failures.push("[execution] " + violation);

    if (TEST_ORCHESTRATION_FILES.has(rel) || rel.startsWith("src/searcher/witness-replay/")) {
      for (const forbidden of FORBIDDEN_LOW_LEVEL_LIVE_PRICING_IMPORTS_IN_TEST) {
        if (text.includes(forbidden)) {
          failures.push(
            `[live-test-parity] ${rel}: must not import/use low-level Live primitive "${forbidden}" directly; import shared src/searcher/live-sql-pricing-admission.ts or src/searcher/live-conversion-physics.mjs instead`,
          );
        }
      }
      for (const reimplPattern of FORBIDDEN_PHYSICS_REIMPL_PATTERNS_IN_TEST) {
        if (reimplPattern.test(text)) {
          failures.push(
            `[live-test-parity] ${rel}: must not re-implement 1-in-1-out conversion physics (${reimplPattern}); import src/searcher/live-conversion-physics.mjs instead`,
          );
        }
      }
    }

    if (rel.startsWith("src/searcher/claim/") && !/\.test\./.test(rel)) {
      for (const forbidden of FORBIDDEN_CLAIM_IMPORTS) {
        if (text.includes(forbidden)) {
          failures.push(
            `[claim-boundary] ${rel}: claim module must not import swap-gate/DFS/effective-mid/family internals ("${forbidden}")`,
          );
        }
      }
    }

    if (COMPETITOR_GAP_OUTER_SHELL_FILES.has(rel)) {
      for (const forbiddenCore of FORBIDDEN_INTERNAL_CORE_IMPORTS_IN_OUTER_SHELL) {
        if (text.includes(forbiddenCore)) {
          failures.push(
            `[competitor-gap-encapsulation] ${rel}: outer shell must not import internal Live core "${forbiddenCore}"; use the narrow facade in src/searcher/runtime/live-blockscan-runtime.ts`,
          );
        }
      }
    }

    // Unified backrun: one runtime. No parallel OFA stack, private price
    // checkpoints/IPC, or MEV Blocker endpoints outside the IO modules.
    if (/(?:^|\/)ofa\//.test(rel) || /from\s+"[^"]*\/ofa\//.test(text) || text.includes("ofa-backrun-cli")) {
      failures.push(`[unified-backrun] ${rel}: the OFA side stack is retired; use src/searcher/backrun/ on the BlockScan runtime`);
    }
    if (text.includes("SEARCHER_OFA_PRICE_IPC_PATH") || text.includes("ofa-price-checkpoint")) {
      failures.push(`[unified-backrun] ${rel}: private backrun price IPC/checkpoint is retired; prices come from the BlockScan runtime`);
    }
    if (
      text.includes("searchers.mevblocker.io") &&
      !rel.startsWith("src/searcher/orderflow/") &&
      !rel.startsWith("src/searcher/execution/") &&
      !rel.startsWith("src/searcher/test/")
    ) {
      failures.push(`[unified-backrun] ${rel}: MEV Blocker endpoints belong to orderflow/ (source) and execution/ (channel) only`);
    }
    for (const builderToken of BUILDER_ENDPOINT_TOKENS) {
      if (
        text.includes(builderToken) &&
        !rel.startsWith("src/searcher/execution/") &&
        !rel.startsWith("src/searcher/test/") &&
        !(
          rel === "src/searcher/orderflow/builder-state-stream-source.ts" &&
          ((builderToken === "rpc.bombora.build" && !text.includes("https://rpc.bombora.build")) ||
            (builderToken === "titanbuilder.xyz" && !text.includes("rpc.titanbuilder.xyz")))
        )
      ) {
        failures.push(
          `[unified-backrun] ${rel}: builder endpoint URL "${builderToken}" belongs to execution/ and test/ only`,
        );
      }
    }
    if (
      text.includes("pamm_quote_stream") &&
      !rel.startsWith("src/searcher/orderflow/") &&
      !rel.startsWith("src/searcher/test/")
    ) {
      failures.push(
        `[unified-backrun] ${rel}: builder state-stream quote WS belongs strictly in src/searcher/orderflow/`,
      );
    }
    if (
      (text.includes("newPendingTransactions") ||
        (rel.includes("mempool-source") && !rel.startsWith("src/searcher/orderflow/"))) &&
      !rel.startsWith("src/searcher/orderflow/") &&
      !rel.startsWith("src/searcher/test/")
    ) {
      failures.push(
        `[unified-backrun] ${rel}: public mempool orderflow source belongs strictly in src/searcher/orderflow/`,
      );
    }
    for (const deletedMod of FORBIDDEN_DELETED_LEGACY_MODULES) {
      const importRe = new RegExp(`from\\s+["'][^"']*\\b${deletedMod}\\b`);
      if (importRe.test(text)) {
        failures.push(
          `[unified-backrun] ${rel}: must not import deleted legacy module "${deletedMod}"`,
        );
      }
    }

    if (rel === "src/searcher/test/protocol-acceptance-test.ts") {
      for (const callToken of FORBIDDEN_LIVE_PRICING_REIMPL_CALLS_IN_ACCEPTANCE) {
        if (text.includes(callToken)) {
          failures.push(
            `[live-test-parity] ${rel}: must not assemble Live pricing directly via "${callToken}"; call createProductionRuntime() from src/searcher/production-runtime.ts`,
          );
        }
      }
      if (/ACCEPTANCE_MAX_INPUT_PATH_HOPS\s*=\s*\d+/.test(text) || /ACCEPTANCE_STARTUP_REVERT_FILTER_DEFAULT\s*=\s*(?:true|false)/.test(text)) {
        failures.push(
          `[live-test-parity] ${rel}: must alias Live policy constants from src/searcher/live-sql-pricing-admission.ts rather than defining standalone literals`,
        );
      }
    }

    for (const needle of DISALLOWED_IMPORTS) {
      if (text.includes(needle)) {
        failures.push(`${rel}: contains disallowed hot-path token "${needle}"`);
      }
    }
    if (
      !rel.startsWith("src/searcher/test/") &&
      !BACKGROUND_TRACE_FILES.has(rel)
    ) {
      for (const needle of DISALLOWED_HOT_PATH_TOKENS) {
        if (text.includes(needle)) {
          failures.push(`${rel}: contains disallowed hot-path token "${needle}"`);
        }
      }
    }
    if (DISALLOWED_TX_HASH_BRANCH.test(text)) {
      failures.push(`${rel}: contains txHash equality hardcode branch`);
    }
    if (DISALLOWED_FIXED_SPLIT.test(text)) {
      failures.push(`${rel}: contains fixed half/otherHalf split`);
    }
    if (DISALLOWED_IMPACT_DIRECTION.test(text)) {
      failures.push(`${rel}: contains hardcoded impact direction filter`);
    }
    if (rel.endsWith("src/searcher/hot-path.ts") && text.includes(".forkAt(")) {
      failures.push(`${rel}: hot path must use prepareVictimPostState, not forkAt`);
    }

    // Forbid independent touched.json / retired oracle.json / retired shared-touched.json disk reads outside the unified compiler:
    failures.push(...touchedDiskReadViolations(rel, text));
  }

  // Transitive zero-allowlist central Touch / Oracle / Claim-Touch / Rule 4.3 gate (build/lint time only, zero Live overhead):
  failures.push(...walkCentralTouchTransitiveViolations(process.cwd()));

  // Forbid retired venues/shared-touched.json
  const retiredSharedTouched = join(VENUES_ROOT, "..", "shared-touched.json");
  if (existsSync(retiredSharedTouched)) {
    failures.push(
      `[touched-migration] retired venues/shared-touched.json is forbidden; every selector family must declare its own touched.json`,
    );
  }

  // Forbid any retired oracle.json files under selector-native/
  for (const entry of readdirSync(VENUES_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const retiredOracle = join(VENUES_ROOT, entry.name, "oracle.json");
    if (existsSync(retiredOracle)) {
      failures.push(
        `[touched-migration] retired oracle.json found at ${relative(process.cwd(), retiredOracle)}; migrate to touched.json`,
      );
    }
  }

  if (failures.length > 0) {
    console.error("[searcher/lint] FAIL");
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }

  console.log("[searcher/lint] PASS");
}

main();
