import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const __dirname = dirname(fileURLToPath(import.meta.url));
const listenerRoot = resolve(__dirname, "../../..");
const repoRoot = resolve(listenerRoot, "..");
const defaultVenuesRoot = resolve(listenerRoot, "src/searcher/venues/selector-native");

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: false,
    options: {
      "acceptance-root": { type: "string" },
      "venues-root": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (!values.help) {
    const venuesRoot =
      typeof values["venues-root"] === "string" && values["venues-root"].trim().length > 0
        ? resolve(values["venues-root"])
        : defaultVenuesRoot;
    const acceptanceRoot =
      typeof values["acceptance-root"] === "string" && values["acceptance-root"].trim().length > 0
        ? resolve(values["acceptance-root"])
        : "/opt/mev-cloud/protocol-acceptance";
    const acceptanceLiveStateDir = join(acceptanceRoot, "tables", "prices", "live-state");
    const acceptanceLogsDir = join(acceptanceRoot, "logs");

    // 1. Regenerate static family capability manifest BEFORE any static business module import.
    if (venuesRoot === defaultVenuesRoot) {
      const manifestScript = join(listenerRoot, "src/searcher/build-family-capability-manifest.ts");
      if (existsSync(manifestScript)) {
        const res = spawnSync(process.execPath, ["--import", "tsx", manifestScript, "--write"], {
          cwd: listenerRoot,
          stdio: "inherit",
        });
        if ((res.status ?? 1) !== 0) {
          process.exit(res.status ?? 1);
        }
      }
    }

    // 2. Lock dry-run, strip signing keys / production session variables BEFORE importing searcher modules.
    process.env.SEARCHER_TEST_DISABLE_DOTENV = "1";
    delete process.env.PRIVATE_KEY;
    delete process.env.OWNER_PRIVATE_KEY;
    delete process.env.SEARCHER_LIVE_SESSION_PATH;
    delete process.env.SEARCHER_LIVE_SESSION_ID;
    delete process.env.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH;
    delete process.env.SEARCHER_SQL_NATIVE_RESUME_REVIEW;
    delete process.env.SEARCHER_SQL_NATIVE_RESUME_REVIEW_SHA256;
    // Pin mutable topology/event/cache files strictly inside acceptanceRoot across ALL branches (warm + Stage B).
    process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = join(acceptanceLiveStateDir, "sql-topology-cache.json");
    process.env.SEARCHER_EVENTS_PATH = join(acceptanceLogsDir, "events.jsonl");
    process.env.SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH = join(acceptanceLogsDir, "routes.jsonl");
    process.env.SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH = join(acceptanceLogsDir, "sim-reverts.jsonl");

    process.env.SEARCHER_DRY_RUN = "1";
    process.env.SEARCHER_SUBMIT = "0";
    process.env.SEARCHER_BLOCKSCAN_SUBMIT = "0";
    process.env.SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE ??= "1";
    process.env.SEARCHER_ENABLE_BLOCK_SCAN = "1";
    process.env.SEARCHER_ENABLE_BACKRUN = "0";
    process.env.SEARCHER_ENABLE_MEMPOOL = "0";
    process.env.SEARCHER_ENABLE_MEV_SHARE = "0";
    process.env.SEARCHER_ENABLE_HASH_ONLY = "0";
    process.env.SEARCHER_LIVE_BACKEND ??= "rpc";
    process.env.SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND ??= "typescript";
    process.env.SEARCHER_BLOCKSCAN_ENUMERATION_METHOD ??= "joint-dfs";
    process.env.SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD ??= "eth_simulateV1";
    process.env.SEARCHER_EAGER_STATE_BACKEND ??= "0";
    process.env.SEARCHER_BLOCKSCAN_EAGER_STATE_BACKEND ??= "0";
    process.env.SEARCHER_STARTUP_BATCH_PROBE ??= "1";
    process.env.SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL ??= "10";
    process.env.SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY ??= "8";
    process.env.SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY ??= "36";
    process.env.SEARCHER_BLOCKSCAN_SINGLE_FUNDING_ENABLED ??= "1";
    process.env.SEARCHER_BLOCKSCAN_ACTIVITY_MODE ??= "logs";
    process.env.SEARCHER_RPC_THROTTLE_RETRIES_AT_ONE ??= "20";
    process.env.SEARCHER_RPC_THROTTLE_MAX_DELAY_MS ??= "8000";
    process.env.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER ??= "1";
    process.env.SEARCHER_BLOCKSCAN_STARTUP_PREWARM_BUDGET_MS ??= String(120 * 60 * 1000);
    process.env.SEARCHER_BLOCKSCAN_STARTUP_CATCHUP_SOURCE ??= "rpc";
    process.env.SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY ??=
      process.env.MEV_ACCEPTANCE_PRICE_TRANSPORT_CONCURRENCY ?? "44";
    process.env.SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT ??= "0.02";

    if (!/^[0-9a-f]{40}$/i.test(process.env.SEARCHER_RUNTIME_COMMIT ?? "")) {
      try {
        process.env.SEARCHER_RUNTIME_COMMIT = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
      } catch {
        process.env.SEARCHER_RUNTIME_COMMIT = "0".repeat(40);
      }
    }

    // 3. Inject SEARCHER_FAMILY_SELECTOR_<HEX>_ENABLED=1 for all adapted families BEFORE static activation freeze.
    if (existsSync(venuesRoot)) {
      const origActive: string[] = [];
      for (const entry of readdirSync(venuesRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^selector-[0-9a-f]{8}-family$/.test(entry.name)) continue;
        const hex = entry.name.slice(9, 17);
        const selector = `0x${hex.toLowerCase()}`;
        const familyDir = join(venuesRoot, entry.name);
        const defPath = join(familyDir, `selector-${hex}.json`);
        if (!existsSync(defPath)) continue;
        const def = JSON.parse(readFileSync(defPath, "utf8")) as Record<string, any>;
        const act = def.activation ?? def.production?.activation;
        if (act?.enabled === true) {
          origActive.push(selector);
        }
        const envKey =
          typeof act?.envKey === "string"
            ? act.envKey
            : `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED`;
        if (def.domain === "funding") {
          process.env[envKey] ??= act?.enabled ? "1" : "0";
        } else {
          const hasEdgeDiscovery = existsSync(join(familyDir, "edge-discovery.json"));
          const programsDir = join(familyDir, "programs");
          const hasProgramFiles =
            existsSync(programsDir) &&
            readdirSync(programsDir).some((name) => name.endsWith(".program.json"));
          if (hasEdgeDiscovery && (hasProgramFiles || def.domain === "credit")) {
            process.env[envKey] = "1";
          } else {
            process.env[envKey] = "0";
          }
        }
      }
      if (process.env.MEV_ACCEPTANCE_ORIG_ACTIVE === undefined) {
        process.env.MEV_ACCEPTANCE_ORIG_ACTIVE = origActive.join(",");
      }
    }
    process.env.MEV_ACCEPTANCE_BOOTSTRAPPED = "1";
  }

  const { runProtocolAcceptanceCli } = await import("./protocol-acceptance-test.js");
  await runProtocolAcceptanceCli();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(
      "[protocol-acceptance-cli] FATAL:",
      err instanceof Error ? err.stack ?? err.message : String(err),
    );
    process.exit(1);
  });
}
