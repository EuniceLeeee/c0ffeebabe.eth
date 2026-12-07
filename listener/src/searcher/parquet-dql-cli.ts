import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  checkColabCliStatus,
  startColabA100Session,
  stopColabA100Session,
  withColabA100AutoSession,
  type ColabCliStatus,
} from "./colab-a100-runner.js";
import {
  DEFAULT_PARQUET_STORE_URI,
  readParquetStoreManifest,
  resolveTraceWindowFromParquetStore,
  runParquetSqlQuery,
  type ParquetStoreManifest,
  type TraceWindow,
} from "./parquet-trace-engine.js";
import { runPhysicalParityCli } from "./selector-parity-physical-exclusion.js";
import { runSqlIncrementalCliSubcommand } from "./sql-incremental-window-cli.js";

function usageText(): string {
  return [
    "Unified GCS Parquet -> Colab A100 Central CLI Usage:",
    "  parquet-dql-cli.ts query (--sql <sql> | --sql-file <file>) [window options] [--parquet-store <uri>] [--name <label>] [--out <file>]",
    "    For gs:// stores, automatically starts/verifies a Colab A100 runtime before querying",
    "    (start-colab-a100.sh) and shuts it down/verifies termination after completion (stop-colab-a100.sh).",
    "    Window options (defaults to full Parquet store window):",
    "      --window <file>                        JSON TraceWindow file or { window: TraceWindow }",
    "      --from-block <n> --to-block <m>        Explicit canonical block range",
    "      --from-day <YYYY-MM-DD> --through-day <YYYY-MM-DD>  Asia/Shanghai calendar day range",
    "",
    "  parquet-dql-cli.ts incremental-export --prior-export-dir <dir> --out-dir <dir> [--window <file> | --from-block <n> --to-block <m> | --from-day <YYYY-MM-DD> --through-day <YYYY-MM-DD> | --through-yesterday] [--parquet-store <uri>] [--all-enabled-selectors]",
    "    Run incremental edge+census+physical-exclusion+funding export on one auto-started/auto-stopped Colab A100 session (alias: incremental).",
    "",
    "  parquet-dql-cli.ts physical-parity --out <file> [--window <file> | --from-block <n> --to-block <m>] [--parquet-store <uri>] [--compare-baseline <file>]",
    "    Run full selector parity + physical non-conversion exclusion scan on Colab A100 (auto-start & auto-stop).",
    "",
    "  parquet-dql-cli.ts sync-parquet-source [--to-block <N> | --window <file> | --from-day <YYYY-MM-DD> --through-day <YYYY-MM-DD> | --through-yesterday] [--parquet-store <uri>] [--max-bytes <n>]",
    "    Ingest newly mined canonical raw blocks into gs:// Parquet store and index shards on Colab A100 (alias: sync-source).",
    "",
    "  parquet-dql-cli.ts start-colab [--session <name>] [--no-clean-stale] [--no-verify]",
    "    Start and verify a Colab A100 High-RAM runtime via start-colab-a100.sh.",
    "",
    "  parquet-dql-cli.ts stop-colab [--session <name> | --all] [--no-verify]",
    "    Immediately stop Colab A100 runtime(s) via stop-colab-a100.sh.",
    "",
    "  parquet-dql-cli.ts status [--parquet-store <uri>]",
    "    Inspect GCS Parquet manifest metadata and Colab A100 CLI auth/session readiness.",
  ].join("\n");
}

function parseWindowJson(filePath: string): TraceWindow {
  const raw = JSON.parse(fs.readFileSync(path.resolve(filePath), "utf8")) as Record<string, unknown>;
  const win = (raw.window && typeof raw.window === "object" ? raw.window : raw) as TraceWindow;
  assert(
    typeof win.fromBlock === "number" &&
      Number.isSafeInteger(win.fromBlock) &&
      typeof win.toBlock === "number" &&
      Number.isSafeInteger(win.toBlock) &&
      win.fromBlock <= win.toBlock,
    `invalid TraceWindow in ${filePath}`,
  );
  return win;
}

function parseIntegerFlag(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  assert(/^\d+$/.test(value), `invalid ${name}: ${value}`);
  const parsed = Number(value);
  assert(Number.isSafeInteger(parsed) && parsed >= 0, `invalid safe integer ${name}: ${value}`);
  return parsed;
}

async function runQueryCommand(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      sql: { type: "string" },
      "sql-file": { type: "string" },
      window: { type: "string" },
      "from-block": { type: "string" },
      "to-block": { type: "string" },
      "from-day": { type: "string" },
      "through-day": { type: "string" },
      "parquet-store": { type: "string" },
      name: { type: "string" },
      out: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    process.stdout.write(`${usageText()}\n`);
    return;
  }

  assert(!(values.sql && values["sql-file"]), "Specify either --sql or --sql-file, not both");
  const sql = values.sql
    ? values.sql
    : values["sql-file"]
      ? fs.readFileSync(path.resolve(values["sql-file"]), "utf8")
      : "";
  assert(sql.trim().length > 0, "Specify non-empty --sql <sql> or --sql-file <file>");

  const fromBlock = parseIntegerFlag(values["from-block"], "--from-block");
  const toBlock = parseIntegerFlag(values["to-block"], "--to-block");
  const fromDay = values["from-day"];
  const throughDay = values["through-day"];

  const windowModes = [
    values.window ? "window" : null,
    fromBlock !== undefined || toBlock !== undefined ? "blocks" : null,
    fromDay !== undefined || throughDay !== undefined ? "days" : null,
  ].filter(Boolean);
  assert(windowModes.length <= 1, "Specify at most one of --window, --from-block/--to-block, or --from-day/--through-day");

  const storeUri = values["parquet-store"] ?? DEFAULT_PARQUET_STORE_URI;
  const manifest = await readParquetStoreManifest(storeUri);

  const scoped = await withColabA100AutoSession(async () => {
    let window: TraceWindow;
    if (values.window) {
      window = parseWindowJson(values.window);
    } else if (fromBlock !== undefined || toBlock !== undefined) {
      assert(fromBlock !== undefined && toBlock !== undefined, "Specify both --from-block and --to-block");
      window = await resolveTraceWindowFromParquetStore({
        storeUri,
        fromBlock,
        toBlock,
        manifest,
      });
    } else if (fromDay !== undefined || throughDay !== undefined) {
      assert(fromDay !== undefined && throughDay !== undefined, "Specify both --from-day and --through-day");
      window = await resolveTraceWindowFromParquetStore({
        storeUri,
        fromDay,
        throughDay,
        manifest,
      });
    } else {
      window = manifest.window;
    }

    const res = await runParquetSqlQuery({
      name: values.name ?? `dql-cli ${window.fromBlock}..${window.toBlock}`,
      storeUri,
      fromBlock: window.fromBlock,
      toBlock: window.toBlock,
      sql,
      manifest,
    });
    return { window, res };
  });

  const { window, res } = scoped.result;
  const payload = {
    ok: true,
    storeUri,
    window,
    shardCount: res.shardCount,
    elapsedMs: res.elapsedMs,
    colabSession: scoped.colabSession ?? res.colabSession ?? null,
    rowCount: res.rows.length,
    rows: res.rows,
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  if (values.out) {
    const outPath = path.resolve(values.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, serialized);
  }
  process.stdout.write(serialized);
}

async function runStartColabCommand(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      session: { type: "string", short: "s" },
      "no-clean-stale": { type: "boolean", default: false },
      "no-verify": { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    process.stdout.write(`${usageText()}\n`);
    return;
  }

  const cleanStale = !values["no-clean-stale"];
  const verify = !values["no-verify"];
  const res = await startColabA100Session({
    ...(values.session ? { sessionName: values.session } : {}),
    cleanStale,
    verify,
  });

  const payload = {
    ok: true,
    sessionName: res.sessionName,
    cleanStale,
    verify,
    verified: res.verified,
    method: res.method,
    stdout: res.stdout,
    stderr: res.stderr,
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

async function runStopColabCommand(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      session: { type: "string", short: "s" },
      all: { type: "boolean", default: false },
      "no-verify": { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    process.stdout.write(`${usageText()}\n`);
    return;
  }

  const verify = !values["no-verify"];
  const all = values.session ? Boolean(values.all) : true;
  const res = await stopColabA100Session({
    ...(values.session ? { sessionName: values.session } : {}),
    all,
    verify,
  });

  const payload = {
    ok: verify ? res.verified : true,
    sessionName: values.session ?? null,
    all,
    verify,
    verified: res.verified,
    method: res.method,
    stdout: res.stdout,
    stderr: res.stderr,
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  if (verify && !res.verified) {
    process.exitCode = 1;
  }
}

async function inspectParquetStore(storeUri: string): Promise<Record<string, unknown>> {
  try {
    const manifest: ParquetStoreManifest = await readParquetStoreManifest(storeUri);
    const totalFiles = manifest.segments.reduce((sum, s) => sum + s.fileCount, 0);
    return {
      ok: true,
      uri: storeUri,
      format: manifest.format,
      updatedAt: manifest.updatedAt,
      segmentCount: manifest.segments.length,
      fileCount: totalFiles,
      window: manifest.window,
    };
  } catch (err) {
    return {
      ok: false,
      uri: storeUri,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runStatusCommand(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      "parquet-store": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    process.stdout.write(`${usageText()}\n`);
    return;
  }

  const storeUri = values["parquet-store"] ?? DEFAULT_PARQUET_STORE_URI;
  const [parquetStore, colab]: [Record<string, unknown>, ColabCliStatus] = await Promise.all([
    inspectParquetStore(storeUri),
    checkColabCliStatus(),
  ]);

  const payload = {
    ok: Boolean(parquetStore.ok) && colab.ok,
    parquetStore,
    colab,
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    process.stdout.write(`${usageText()}\n`);
    return;
  }
  if (subcommand === "query") {
    await runQueryCommand(rest);
    return;
  }
  if (subcommand === "incremental-export" || subcommand === "incremental") {
    await runSqlIncrementalCliSubcommand("incremental-export", rest);
    return;
  }
  if (subcommand === "physical-parity") {
    await runPhysicalParityCli(rest);
    return;
  }
  if (subcommand === "sync-parquet-source" || subcommand === "sync-source") {
    await runSqlIncrementalCliSubcommand("sync-parquet-source", rest);
    return;
  }
  if (subcommand === "start-colab") {
    await runStartColabCommand(rest);
    return;
  }
  if (subcommand === "stop-colab") {
    await runStopColabCommand(rest);
    return;
  }
  if (subcommand === "status") {
    await runStatusCommand(rest);
    return;
  }
  throw new Error(`Unknown subcommand "${subcommand}".\n\n${usageText()}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
