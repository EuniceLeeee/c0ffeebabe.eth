import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  DEFAULT_PARQUET_STORE_URI,
  resolveTraceWindowFromParquetStore,
  runParquetCombinedEdgesAndCensus,
  withColabA100AutoSession,
  type TraceWindow,
} from "./parquet-trace-engine.js";
import {
  WETH_DEPOSIT_TOPIC,
  WETH_WITHDRAWAL_TOPIC,
  classifyPhysicalNonConversion,
  classifyPhysicalNonConversionFrame,
  createPhysicalTxContext,
  type NormalizedLog,
  type ParsedAssetLog,
  type PhysicalExclusionOptions,
  type PhysicalNonConversionReason,
  type PhysicalTxContext,
  type TraceNode,
} from "./live-conversion-physics.mjs";
import {
  mergeSelectorTxCounts,
  type SelectorTxCensusEntry,
} from "./sql-incremental-window-cli.js";

export {
  WETH_DEPOSIT_TOPIC,
  WETH_WITHDRAWAL_TOPIC,
  classifyPhysicalNonConversion,
  classifyPhysicalNonConversionFrame,
  createPhysicalTxContext,
  type NormalizedLog,
  type ParsedAssetLog,
  type PhysicalExclusionOptions,
  type PhysicalNonConversionReason,
  type PhysicalTxContext,
  type TraceNode,
};

export interface PhysicalSelectorCensusEntry {
  readonly censusSchemaVersion?: number;
  readonly selectorTxCount: number;
  readonly coveredTxCount: number;
  readonly rawFullyCoveredTxCount: number;
  readonly fullyCoveredTxCount: number;
  readonly classifiedExcludedTxCount: number;
  readonly selectorCallCount: number;
  readonly preDedupDiscoveredCallCount: number;
  readonly classifiedExcludedCallCount: number;
  readonly classifiedExcludedByReason: Readonly<Record<string, number>>;
  readonly uncoveredTargets: ReadonlyArray<{ readonly target: string; readonly count: number }>;
  readonly rawUncoveredTargets: ReadonlyArray<{ readonly target: string; readonly count: number }>;
  readonly crossFamilyCollisionBuckets?: Readonly<Record<string, number>>;
}

const DEFAULT_EXPORT_WINDOW: TraceWindow = {
  chainId: 1,
  fromBlock: 26155910,
  toBlock: 26514787,
  firstTime: "2026-10-09T16:00:11.000000Z",
  lastTime: "2026-11-28T15:59:59.000000Z",
  headHash: "0xf43d2765597a668316befebb34b1a83f132053bffb229c41485aab5962a6c3d7",
  transactions: "93915068",
};
const DEFAULT_SNAPSHOT_AT = "2026-11-29T19:43:51.091578Z";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const listenerDir = path.resolve(__dirname, "../..");
const repoRoot = path.resolve(listenerDir, "..");

function extractDirectStateActivationInSubprocess(): {
  readonly tradingSelectors: readonly string[];
  readonly envMap: Record<string, string>;
} {
  const res = spawnSync(
    process.execPath,
    [
      "--import",
      path.join(listenerDir, "node_modules/tsx/dist/loader.mjs"),
      "--input-type=module",
      "-e",
      `import { GENERATED_PRODUCTION_FAMILY_ENTRIES as es } from './src/searcher/generated/production-family-entries.generated.ts';
       const tradingSelectors = [];
       const envMap = {};
       for (const e of es) {
         const m = e.module.selectorFamilyModule;
         const d = m.definition;
         const isDirectTrading =
           m.activation.defaultEnabled &&
           ((Boolean(d.directState) && (d.domain === 'swap' || d.domain === 'protocol')) || d.domain === 'credit');
         if (isDirectTrading) tradingSelectors.push(d.selector.toLowerCase());
         const v = d.domain === 'funding' ? m.activation.defaultEnabled : isDirectTrading;
         envMap[m.activation.envKey] = v ? '1' : '0';
       }
       tradingSelectors.sort();
       console.log(JSON.stringify({ tradingSelectors, envMap }));`,
    ],
    { cwd: listenerDir, encoding: "utf8" },
  );
  assert.equal(res.status, 0, `failed to extract directState activation: ${res.stderr}`);
  return JSON.parse(res.stdout.trim()) as {
    tradingSelectors: string[];
    envMap: Record<string, string>;
  };
}

export async function runPhysicalParityParquetScan(options: {
  readonly outPath: string;
  readonly storeUri?: string;
  readonly window?: TraceWindow;
  readonly compareBaselinePath?: string;
}): Promise<Record<string, PhysicalSelectorCensusEntry>> {
  const t0 = Date.now();
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  const targetWindow = options.window ?? DEFAULT_EXPORT_WINDOW;

  const { tradingSelectors, envMap } = extractDirectStateActivationInSubprocess();
  Object.assign(process.env, envMap);

  const { renderIndependentTraceEdges } = (await import(
    pathToFileURL(path.join(repoRoot, "scripts/independent-trace-edges.mjs")).href
  )) as {
    renderIndependentTraceEdges: (w: unknown, opts: Record<string, unknown>) => Promise<string>;
  };

  const baseSql = await renderIndependentTraceEdges(targetWindow, {
    liveSelectorsOnly: true,
    executionParams: false,
    fixedSource: { snapshotAt: DEFAULT_SNAPSHOT_AT },
  });

  const { result: pqRes, colabSession } = await withColabA100AutoSession(() =>
    runParquetCombinedEdgesAndCensus({
      storeUri,
      augmentedEdgeSql: baseSql,
      selectors: tradingSelectors,
      winFrom: targetWindow.fromBlock,
      winTo: targetWindow.toBlock,
      censusOnly: true,
      includePhysicalExclusion: true,
      uncoveredLimit: 50,
      mergeCensus: (prior: Record<string, SelectorTxCensusEntry>, delta: Record<string, SelectorTxCensusEntry>, limit: number) =>
        mergeSelectorTxCounts({
          selectors: tradingSelectors,
          prior,
          delta,
          maxUncoveredTargets: limit,
        }),
    }),
  );
  const finalColabSession = colabSession ?? pqRes.colabSession;

  const outDoc: Record<string, PhysicalSelectorCensusEntry> = {};
  for (const sel of tradingSelectors) {
    const entry = pqRes.census[sel];
    outDoc[sel] = {
      selectorTxCount: entry?.selectorTxCount ?? 0,
      coveredTxCount: entry?.coveredTxCount ?? 0,
      rawFullyCoveredTxCount: entry?.rawFullyCoveredTxCount ?? 0,
      fullyCoveredTxCount: entry?.fullyCoveredTxCount ?? 0,
      classifiedExcludedTxCount: entry?.classifiedExcludedTxCount ?? 0,
      selectorCallCount: entry?.selectorCallCount ?? 0,
      preDedupDiscoveredCallCount: entry?.preDedupDiscoveredCallCount ?? 0,
      classifiedExcludedCallCount: entry?.classifiedExcludedCallCount ?? 0,
      classifiedExcludedByReason: entry?.classifiedExcludedByReason ?? {},
      uncoveredTargets: [...(entry?.uncoveredTargets ?? [])].slice(0, 50),
      rawUncoveredTargets: [...(entry?.rawUncoveredTargets ?? [])].slice(0, 25),
    };
  }

  await fsp.mkdir(path.dirname(options.outPath), { recursive: true });
  await fsp.writeFile(options.outPath, JSON.stringify(outDoc, null, 2) + "\n");
  console.error(
    `Wrote ${options.outPath} in ${((Date.now() - t0) / 1000).toFixed(1)}s` +
      (finalColabSession
        ? ` (colab=${finalColabSession.sessionName}, verifiedStarted=${Boolean(finalColabSession.verifiedStarted)}, verifiedStopped=${finalColabSession.verifiedStopped})`
        : ""),
  );

  if (options.compareBaselinePath && fs.existsSync(options.compareBaselinePath)) {
    const baseline = JSON.parse(await fsp.readFile(options.compareBaselinePath, "utf8")) as Record<
      string,
      { selectorTxCount: number; coveredTxCount: number; selectorCallCount: number; preDedupDiscoveredCallCount: number }
    >;
    let mismatches = 0;
    for (const sel of tradingSelectors) {
      const b = baseline[sel];
      const c = outDoc[sel]!;
      if (
        !b ||
        b.selectorTxCount !== c.selectorTxCount ||
        b.coveredTxCount !== c.coveredTxCount ||
        b.selectorCallCount !== c.selectorCallCount ||
        b.preDedupDiscoveredCallCount !== c.preDedupDiscoveredCallCount
      ) {
        mismatches++;
        console.error(
          `[PARITY MISMATCH] ${sel}: baseline=${JSON.stringify(b)} vs physical=${JSON.stringify({
            selectorTxCount: c.selectorTxCount,
            coveredTxCount: c.coveredTxCount,
            selectorCallCount: c.selectorCallCount,
            preDedupDiscoveredCallCount: c.preDedupDiscoveredCallCount,
          })}`,
        );
      }
    }
    assert.equal(mismatches, 0, `${mismatches} selectors diverged from baseline selector-tx-counts.json`);
    console.error(`[BASELINE PARITY OK] All ${tradingSelectors.length} selectors match baseline tx/call/covered counts bit-for-bit.`);
  }

  return outDoc;
}

export async function runPhysicalParityCli(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      out: { type: "string" },
      window: { type: "string" },
      "from-block": { type: "string" },
      "to-block": { type: "string" },
      "parquet-store": { type: "string" },
      "compare-baseline": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help || !values.out) {
    process.stdout.write(
      "Usage: parquet-dql-cli.ts physical-parity --out FILE [--window FILE | --from-block N --to-block M] [--parquet-store URI] [--compare-baseline FILE]\n",
    );
    process.exitCode = values.help ? 0 : 1;
    return;
  }

  const storeUri = values["parquet-store"] ?? DEFAULT_PARQUET_STORE_URI;
  const outPath = path.resolve(values.out);
  await withColabA100AutoSession(async () => {
    let win: TraceWindow | undefined;
    if (values.window) {
      win = JSON.parse(await fsp.readFile(path.resolve(values.window), "utf8")) as TraceWindow;
    } else if (values["from-block"] || values["to-block"]) {
      assert(values["from-block"] && values["to-block"], "specify both --from-block and --to-block");
      win = await resolveTraceWindowFromParquetStore({
        storeUri,
        fromBlock: Number(values["from-block"]),
        toBlock: Number(values["to-block"]),
      });
    }

    await runPhysicalParityParquetScan({
      outPath,
      storeUri,
      ...(win ? { window: win } : {}),
      compareBaselinePath: values["compare-baseline"] ? path.resolve(values["compare-baseline"]) : undefined,
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  import("./parquet-dql-cli.js")
    .then(({ main }) => main(["physical-parity", ...process.argv.slice(2)]))
    .catch((err) => {
      console.error(err instanceof Error ? err.stack ?? err.message : String(err));
      process.exitCode = 1;
    });
}
