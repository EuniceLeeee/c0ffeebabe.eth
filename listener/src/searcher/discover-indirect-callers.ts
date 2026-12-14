import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ADDR } from "../shared/constants/addresses.js";
import { ClaimRegistry } from "./claim/claim-registry.js";
import { DEFAULT_FORCE_INCLUDE_ROUTERS_PATH, loadForceIncludeRouters } from "./force-include.js";
import { defaultIndirectCallersPath } from "./orderflow/public-mempool-source.js";
import {
  buildStreamingParquetSelectSql,
  DEFAULT_PARQUET_STORE_URI,
  readParquetStoreManifest,
  runParquetSegmentSchedule,
} from "./parquet-trace-engine.js";
import { EXT_ADDR_TABLE_PLACEHOLDER } from "./parquet-trace-worker.mjs";
import { loadSqlPriceEdges } from "./sql-edge-price-index.js";
import {
  assertReadyInputContainedInRoot,
  resolveVerifiedClaimBindingsFromEnvOrReceipt,
  resolveVerifiedClaimTouchBindingsFromEnvOrReceipt,
  resolveVerifiedTouchBindingsFromEnvOrReceipt,
} from "./sql-live-intake.js";
import { loadLiveSqlTables } from "./sql-live-tables.js";
import { buildSqlPoolLegResolver } from "./sql-pool-leg-resolver.js";
import { PRODUCTION_STRICT_FAMILY_DECLARATIONS } from "./strict-production-family-declarations.js";

const WETH_LOWER = ADDR.WETH.toLowerCase();
const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

export interface DiscoveredIndirectCaller {
  readonly address: string;
  readonly txCount: number;
  readonly lastBlock: number;
}

export interface IndirectCallerDiscoveryDocument {
  readonly schemaVersion: 1;
  readonly storeUri: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly generatedAt: string;
  readonly elapsedMs: number;
  readonly shardCount: number;
  readonly touchAddressCount: number;
  readonly triggerAddressCount: number;
  readonly minTxCount: number;
  readonly totalObservedCallers: number;
  readonly callers: readonly DiscoveredIndirectCaller[];
}

export interface DiscoverIndirectCallersCliArgs {
  readonly readyDir: string;
  readonly touchBindingsPath?: string;
  readonly touchBindingsSha256?: string;
  readonly forceIncludePath: string;
  readonly storeUri: string;
  readonly fromBlock?: number;
  readonly toBlock?: number;
  readonly minTxs: number;
  readonly maxCallers: number;
  readonly shardsPerBatch: number;
  readonly outPath: string;
  readonly checkAddress?: string;
  readonly dryRun: boolean;
}

const USAGE =
  "usage: node --import tsx src/searcher/discover-indirect-callers.ts " +
  "[--ready-dir <dir>] [--touch-bindings <path>] [--touch-bindings-sha256 <hex>] " +
  "[--force-include <path>] [--store-uri <gs://...>] [--from-block <n>] [--to-block <n>] " +
  "[--min-txs <n>] [--max-callers <n>] [--shards-per-batch <n>] [--check-address <0x...>] [--out <path>] [--dry-run]";

function defaultReadyDir(): string {
  const acc = "/opt/mev-cloud/protocol-acceptance/tables/edges";
  if (existsSync(resolve(acc, "sql-live-input.json"))) return acc;
  return resolve("searcher", "edges");
}

function defaultTouchBindingsPath(readyDir: string): string | undefined {
  const sibling = resolve(dirname(readyDir), "touch-bindings", "edge-touch-bindings.ndjson.gz");
  if (existsSync(sibling)) return sibling;
  const local = resolve(readyDir, "edge-touch-bindings.ndjson.gz");
  if (existsSync(local)) return local;
  return undefined;
}

function takeArg(args: readonly string[], idx: number, flag: string): string {
  const val = args[idx];
  if (!val) throw new Error(`${flag} requires a value`);
  return val;
}

function parseIntArg(raw: string, flag: string, minValue: number): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < minValue) {
    throw new Error(`${flag} must be an integer >= ${minValue}, got ${raw}`);
  }
  return n;
}

export function parseDiscoverIndirectCallersArgs(
  args: readonly string[],
): DiscoverIndirectCallersCliArgs {
  let readyDir = process.env.SEARCHER_READY_DIR?.trim() || defaultReadyDir();
  let touchBindingsPath = process.env.SEARCHER_TOUCH_BINDINGS_PATH?.trim() || undefined;
  let touchBindingsSha256 = process.env.SEARCHER_TOUCH_BINDINGS_SHA256?.trim() || undefined;
  let forceIncludePath = existsSync(DEFAULT_FORCE_INCLUDE_ROUTERS_PATH)
    ? DEFAULT_FORCE_INCLUDE_ROUTERS_PATH
    : resolve("searcher", "pools", "force-include-routers.json");
  let storeUri = DEFAULT_PARQUET_STORE_URI;
  let fromBlock: number | undefined;
  let toBlock: number | undefined;
  let minTxs = 2;
  let maxCallers = 32_768;
  let shardsPerBatch = 256;
  let outPath = defaultIndirectCallersPath();
  let checkAddress: string | undefined;
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--ready-dir") readyDir = takeArg(args, ++i, a);
    else if (a === "--touch-bindings") touchBindingsPath = takeArg(args, ++i, a);
    else if (a === "--touch-bindings-sha256") touchBindingsSha256 = takeArg(args, ++i, a);
    else if (a === "--force-include") forceIncludePath = takeArg(args, ++i, a);
    else if (a === "--store-uri") storeUri = takeArg(args, ++i, a);
    else if (a === "--from-block") fromBlock = parseIntArg(takeArg(args, ++i, a), a, 0);
    else if (a === "--to-block") toBlock = parseIntArg(takeArg(args, ++i, a), a, 0);
    else if (a === "--min-txs") minTxs = parseIntArg(takeArg(args, ++i, a), a, 1);
    else if (a === "--max-callers") maxCallers = parseIntArg(takeArg(args, ++i, a), a, 1);
    else if (a === "--shards-per-batch") shardsPerBatch = parseIntArg(takeArg(args, ++i, a), a, 1);
    else if (a === "--check-address") checkAddress = takeArg(args, ++i, a).toLowerCase();
    else if (a === "--out") outPath = resolve(takeArg(args, ++i, a));
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--help" || a === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      throw new Error(`unknown option ${a}`);
    }
  }

  return {
    readyDir,
    ...(touchBindingsPath ? { touchBindingsPath } : {}),
    ...(touchBindingsSha256 ? { touchBindingsSha256 } : {}),
    forceIncludePath,
    storeUri,
    ...(fromBlock !== undefined ? { fromBlock } : {}),
    ...(toBlock !== undefined ? { toBlock } : {}),
    minTxs,
    maxCallers,
    shardsPerBatch,
    outPath,
    ...(checkAddress ? { checkAddress } : {}),
    dryRun,
  };
}

function normAddr(raw: string): string | null {
  if (!ADDRESS_RE.test(raw)) return null;
  const low = raw.toLowerCase();
  return low === ZERO_ADDR ? null : low;
}

export async function runDiscoverIndirectCallers(
  cli: DiscoverIndirectCallersCliArgs,
): Promise<IndirectCallerDiscoveryDocument> {
  const readyPaths = assertReadyInputContainedInRoot(resolve(cli.readyDir, "sql-live-input.json"), cli.readyDir);
  const { edges } = await loadSqlPriceEdges(readyPaths.manifestPath);
  const tbPath = cli.touchBindingsPath ?? defaultTouchBindingsPath(cli.readyDir);
  const tbSha =
    cli.touchBindingsSha256 ??
    (tbPath && existsSync(tbPath) ? createHash("sha256").update(readFileSync(tbPath)).digest("hex") : undefined);
  const tb = resolveVerifiedTouchBindingsFromEnvOrReceipt({
    sqlInputPath: readyPaths.inputPath,
    env: {
      ...process.env,
      ...(tbPath ? { SEARCHER_TOUCH_BINDINGS_PATH: tbPath } : {}),
      ...(tbSha ? { SEARCHER_TOUCH_BINDINGS_SHA256: tbSha } : {}),
    },
  });

  const legResolver = buildSqlPoolLegResolver({ edges, touchBindings: tb });
  const sqlInputSha = createHash("sha256").update(readFileSync(readyPaths.inputPath)).digest("hex");
  const loadedTables = await loadLiveSqlTables(readyPaths.inputPath, sqlInputSha);
  const claimBindingsLoaded = loadedTables.claimTableSha256
    ? resolveVerifiedClaimBindingsFromEnvOrReceipt({
        sqlInputPath: readyPaths.inputPath,
        enforceSourceClaimsSha256: loadedTables.claimTableSha256,
      })
    : undefined;
  const claimTouchLoaded = loadedTables.claimTableSha256
    ? resolveVerifiedClaimTouchBindingsFromEnvOrReceipt({
        sqlInputPath: readyPaths.inputPath,
        enforceSourceClaimsSha256: loadedTables.claimTableSha256,
        ...(claimBindingsLoaded ? { enforceSourceClaimBindingsSha256: claimBindingsLoaded.sha256 } : {}),
      })
    : undefined;
  const claimRegistry = await ClaimRegistry.build({
    claimInstances: loadedTables.claimInstances,
    claimBindings: claimBindingsLoaded?.doc,
    claimTouchBindings: claimTouchLoaded,
  });

  const triggerSet = new Set<string>();
  for (const addr of [
    ...legResolver.primaryIndex.addresses,
    ...(legResolver.extraIndex?.addresses ?? []),
    ...claimRegistry.targets.map((t) => t.target),
    ...claimRegistry.dependencyAddresses(),
  ]) {
    const low = normAddr(addr);
    if (low && low !== WETH_LOWER) triggerSet.add(low);
  }

  const nonPoolDirect = new Set<string>([WETH_LOWER]);
  for (const addr of PRODUCTION_STRICT_FAMILY_DECLARATIONS.canonicalIntakeTargets) {
    const low = normAddr(addr);
    if (low) nonPoolDirect.add(low);
  }
  for (const addr of loadForceIncludeRouters(cli.forceIncludePath)) {
    const low = normAddr(addr);
    if (low) nonPoolDirect.add(low);
  }
  const directAll = new Set<string>([...triggerSet, ...nonPoolDirect]);

  const manifest = await readParquetStoreManifest(cli.storeUri);
  const winFrom = cli.fromBlock ?? manifest.window.fromBlock;
  const winTo = cli.toBlock ?? manifest.window.toBlock;
  assert(
    winFrom >= manifest.window.fromBlock && winTo <= manifest.window.toBlock && winFrom <= winTo,
    `requested block window ${winFrom}..${winTo} is outside Parquet window ${manifest.window.fromBlock}..${manifest.window.toBlock}`,
  );

  const nonPoolSqlList = [...nonPoolDirect].sort().map((a) => `'${a}'`).join(",");
  const extAddressesCompact = [...triggerSet].sort().join("\n");

  const buildSql = (
    shardUris: readonly string[],
    localFrom: number,
    localTo: number,
    remote: boolean,
  ): string => {
    const base = buildStreamingParquetSelectSql({
      shardUris,
      selectBodySql: "  block_number, tx_hash, lower(to_address) AS caller, logs",
      whereSql:
        `block_number BETWEEN ${localFrom} AND ${localTo}\n` +
        `  AND receipt_status = 1\n` +
        `  AND to_address IS NOT NULL\n` +
        `  AND length(to_address) = 42\n` +
        `  AND len(logs) > 0\n` +
        `  AND lower(to_address) NOT IN (${nonPoolSqlList})`,
      threads: 4,
      filesPerStatement: 64,
      remoteSecretPlaceholder: remote,
    });
    const selIdx = base.indexOf("SELECT\n");
    const pre = base.slice(0, selIdx);
    const unionBody = base
      .slice(selIdx)
      .trim()
      .replace(/;+\s*$/, "")
      .split(/;\s*\n(?=SELECT\n)/)
      .join("\nUNION ALL\n");

    return (
      `${EXT_ADDR_TABLE_PLACEHOLDER}\n${pre}` +
      `WITH u AS (\n${unionBody}\n),\n` +
      `non_direct AS (\n` +
      `  SELECT u.block_number, u.tx_hash, u.caller, u.logs\n` +
      `  FROM u\n` +
      `  ANTI JOIN _mev_ext_addrs d ON d.addr = u.caller\n` +
      `),\n` +
      `exploded AS (\n` +
      `  SELECT n.block_number, n.tx_hash, n.caller, unnest(n.logs).log_address AS log_addr\n` +
      `  FROM non_direct n\n` +
      `),\n` +
      `matched AS (\n` +
      `  SELECT e.caller, e.block_number, e.tx_hash\n` +
      `  FROM exploded e\n` +
      `  SEMI JOIN _mev_ext_addrs t ON t.addr = e.log_addr\n` +
      `)\n` +
      `SELECT\n` +
      `  caller AS address,\n` +
      `  COUNT(DISTINCT tx_hash)::BIGINT AS tx_count,\n` +
      `  MAX(block_number)::BIGINT AS last_block\n` +
      `FROM matched\n` +
      `GROUP BY 1;\n`
    );
  };

  const acc = new Map<string, { txCount: number; lastBlock: number }>();
  const sched = await runParquetSegmentSchedule<
    Record<string, unknown>,
    { batch: readonly string[]; localFrom: number; localTo: number; mode: string; duckdbSql?: string },
    { rows: ReadonlyArray<Record<string, unknown>> }
  >({
    storeUri: cli.storeUri,
    winFrom,
    winTo,
    manifest,
    workloadKey: "indirect_caller_seed_v1",
    label: `parquet-indirect-callers ${winFrom}..${winTo}`,
    shardsPerBatch: cli.shardsPerBatch,
    stageBatchLimit: 16,
    workerInit: { extAddressesCompact },
    buildCloudTask: ({ localFrom, localTo, shardUris }) => ({
      mode: "sql_rows",
      duckdbSql: buildSql(shardUris, localFrom, localTo, true),
    }),
    buildLocalTask: ({ localFrom, localTo, shardUris }) => ({
      batch: shardUris,
      localFrom,
      localTo,
      mode: "sql_rows",
    }),
    prepareLocalTask: (t) => ({
      ...t,
      duckdbSql: buildSql(t.batch, t.localFrom, t.localTo, false),
    }),
    onBatchResult: (res) => {
      for (const r of res.rows ?? []) {
        const addr = normAddr(String(r.address ?? ""));
        if (!addr || directAll.has(addr)) continue;
        const cnt = Number(r.tx_count ?? 0);
        const blk = Number(r.last_block ?? 0);
        if (!Number.isFinite(cnt) || cnt <= 0) continue;
        const prev = acc.get(addr);
        if (prev) {
          prev.txCount += cnt;
          if (blk > prev.lastBlock) prev.lastBlock = blk;
        } else {
          acc.set(addr, { txCount: cnt, lastBlock: blk });
        }
      }
    },
  });

  const sortedAll = [...acc.entries()]
    .map(([address, stats]) => ({
      address,
      txCount: stats.txCount,
      lastBlock: stats.lastBlock,
    }))
    .sort((a, b) => b.txCount - a.txCount || b.lastBlock - a.lastBlock || a.address.localeCompare(b.address));

  const filtered = sortedAll
    .filter((c) => c.txCount >= cli.minTxs)
    .slice(0, cli.maxCallers);

  const doc: IndirectCallerDiscoveryDocument = {
    schemaVersion: 1,
    storeUri: cli.storeUri,
    fromBlock: winFrom,
    toBlock: winTo,
    generatedAt: new Date().toISOString(),
    elapsedMs: sched.elapsedMs,
    shardCount: sched.shardCount,
    touchAddressCount: directAll.size,
    triggerAddressCount: triggerSet.size,
    minTxCount: cli.minTxs,
    totalObservedCallers: sortedAll.length,
    callers: filtered,
  };

  if (!cli.dryRun) {
    mkdirSync(dirname(cli.outPath), { recursive: true });
    writeFileSync(cli.outPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
  }

  return doc;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseDiscoverIndirectCallersArgs(process.argv.slice(2));
  runDiscoverIndirectCallers(args)
    .then((doc) => {
      const rankIdx = args.checkAddress
        ? doc.callers.findIndex((c) => c.address === args.checkAddress)
        : -1;
      console.log(
        `[discover-indirect-callers] window=${doc.fromBlock}..${doc.toBlock} shards=${doc.shardCount} ` +
          `elapsedMs=${doc.elapsedMs} touchAddresses=${doc.touchAddressCount} ` +
          `totalObserved=${doc.totalObservedCallers} emitted=${doc.callers.length} ` +
          `minTxCount=${doc.minTxCount} dryRun=${args.dryRun}` +
          (args.dryRun ? "" : ` out=${args.outPath}`),
      );
      if (args.checkAddress) {
        const found = rankIdx >= 0 ? doc.callers[rankIdx] : null;
        console.log(
          `[discover-indirect-callers] check(${args.checkAddress}) rank=${rankIdx >= 0 ? rankIdx + 1 : -1} ` +
            `${JSON.stringify(found ?? null)}`,
        );
      }
      console.log(
        `[discover-indirect-callers] top15=${JSON.stringify(doc.callers.slice(0, 15))}`,
      );
    })
    .catch((err) => {
      console.error(`[discover-indirect-callers] FAIL: ${err instanceof Error ? err.message : String(err)}`);
      console.error(USAGE);
      process.exit(1);
    });
}
