import assert from "node:assert/strict";
import { createReadStream, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

/**
 * Offline / post-run analyzer for BlockScan Enumeration Noise Rate.
 *
 * Definition (zero live hot-path impact — reads output JSONL / log files only):
 * - Denominator (`solverEvaluated`): routes enumerated as positive-profit and
 *   evaluated by Solver (`eth_simulateV1`) on completed formal passes
 *   (`pass_outcome` in `["ran", "degraded"]`).
 * - Signal (`simPositiveCount`): evaluated routes that achieved positive
 *   simulated gross profit (`simulation_result.ok === true && simulated_profit > 0n`).
 * - Noise (`noiseCount = solverEvaluated - simPositiveCount`): routes enumerated
 *   as positive-profit whose `eth_simulateV1` result was NOT positive profit
 *   (revert or `<= 0` profit).
 * - `noiseRatePct = noiseCount / solverEvaluated * 100`.
 */

export interface RouteCatalogVenueHop {
  readonly adapterId: string;
  readonly selector: string;
  readonly poolAddress: string;
}

export interface RouteCatalogItem {
  readonly catalogEpoch: number;
  readonly routeRef: number;
  readonly routeId: string;
  readonly edgeIds: readonly string[];
  readonly tokenRing: readonly string[];
  readonly venuePath: readonly RouteCatalogVenueHop[];
  readonly flashToken: string;
}

export interface SelectorNoiseBreakdownRow {
  readonly selector: string;
  readonly evaluatedRoutes: number;
  readonly simPositiveRoutes: number;
  readonly noiseRoutes: number;
  readonly selectorNoiseRatePct: number;
  readonly shareOfTotalNoisePct: number;
}

export interface PoolNoiseBreakdownRow {
  readonly poolAddress: string;
  readonly selector: string;
  readonly evaluatedRoutes: number;
  readonly simPositiveRoutes: number;
  readonly noiseRoutes: number;
  readonly poolNoiseRatePct: number;
  readonly shareOfTotalNoisePct: number;
}

export interface SingleHopRevertCulpritRow {
  readonly poolAddress: string;
  readonly policy: string;
  readonly count: number;
}

export interface LiveEnumerationNoiseReport {
  readonly label: string;
  readonly runDir: string | null;
  readonly window: {
    readonly source: "explicit" | "terminal.json" | "health.json" | "events.jsonl" | "routes.jsonl";
    readonly fromBlock: number | null;
    readonly toBlock: number | null;
  };
  readonly blocks: {
    readonly completedPasses: number;
    readonly supersededPasses: number;
    readonly blocksWithCoarseCandidates: number;
    readonly blocksWithSolverCandidates: number;
    readonly blocksWithSimPositive: number;
    readonly blocksWithPositiveEv: number;
    readonly blocksPureNoise: number;
    readonly pureNoiseBlockRatePct: number;
  };
  readonly funnel: {
    readonly preFilteredKnownReverts: number;
    readonly coarseEnumerated: number;
    readonly plannerSelected: number;
    readonly solverEvaluated: number;
    readonly simPositiveCount: number;
    readonly noiseCount: number;
    readonly noiseRatePct: number;
    readonly signalRatePct: number;
    readonly simPositiveEvCount: number;
    readonly simBelowEvGateCount: number;
    readonly missingCatalogRefs: number;
  };
  readonly profit: {
    readonly maxSimulatedProfitWei: string;
    readonly maxSimulatedProfitEth: number;
    readonly sumSimulatedProfitWei: string;
    readonly sumSimulatedProfitEth: number;
  };
  readonly solverStatuses: Readonly<Record<string, number>>;
  readonly pRevertRecordedCount: number | null;
  readonly selectorNoise: readonly SelectorNoiseBreakdownRow[];
  readonly topPoolNoise: readonly PoolNoiseBreakdownRow[];
  readonly topAttributedRevertPools: readonly SingleHopRevertCulpritRow[];
}

export interface AnalyzeLiveNoiseInput {
  readonly label?: string;
  readonly runDir?: string;
  readonly routesPath?: string;
  readonly eventsPath?: string;
  readonly liveLogPath?: string | null;
  readonly fromBlock?: number;
  readonly toBlock?: number;
  readonly topLimit?: number;
}

function extractSelectorFromAdapterId(adapterId: string): string {
  const m = /^execution:(0x[0-9a-f]{8}):/i.exec(adapterId);
  if (m) return m[1]!.toLowerCase();
  const hex = /(0x[0-9a-f]{8})/i.exec(adapterId);
  return hex ? hex[1]!.toLowerCase() : adapterId;
}

function roundPct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 10000) / 100;
}

function weiToEthNumber(wei: bigint): number {
  const whole = Number(wei / 10n ** 18n);
  const frac = Number(wei % 10n ** 18n) / 1e18;
  return Math.round((whole + frac) * 1e6) / 1e6;
}

async function readJsonLines(filePath: string, onRecord: (record: Record<string, any>) => void): Promise<void> {
  const rl = createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    onRecord(JSON.parse(trimmed) as Record<string, any>);
  }
}

function tryResolveWindowFromRunDir(runDir: string): {
  source: "terminal.json" | "health.json";
  fromBlock: number;
  toBlock: number;
} | null {
  for (const file of ["terminal.json", "health.json"] as const) {
    const p = join(runDir, file);
    if (!existsSync(p)) continue;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      if (typeof parsed.first === "number" && Number.isSafeInteger(parsed.first) &&
          typeof parsed.last === "number" && Number.isSafeInteger(parsed.last) &&
          parsed.first <= parsed.last) {
        return { source: file, fromBlock: parsed.first, toBlock: parsed.last };
      }
    } catch {
      // Ignore unreadable or partial status files and fall back cleanly.
    }
  }
  return null;
}

export async function analyzeLiveEnumerationNoise(input: AnalyzeLiveNoiseInput): Promise<LiveEnumerationNoiseReport> {
  const runDir = input.runDir ? resolve(input.runDir) : null;
  const routesPath = input.routesPath
    ? resolve(input.routesPath)
    : runDir
      ? join(runDir, "output", "routes.jsonl")
      : "";
  const eventsPath = input.eventsPath
    ? resolve(input.eventsPath)
    : runDir
      ? join(runDir, "output", "events.jsonl")
      : "";
  assert(routesPath && existsSync(routesPath), `routes.jsonl not found: ${routesPath}`);
  assert(eventsPath && existsSync(eventsPath), `events.jsonl not found: ${eventsPath}`);

  const defaultLiveLog = runDir ? join(runDir, "live.log") : null;
  const liveLogPath = input.liveLogPath === undefined
    ? (defaultLiveLog && existsSync(defaultLiveLog) ? defaultLiveLog : null)
    : (input.liveLogPath && existsSync(input.liveLogPath) ? resolve(input.liveLogPath) : null);

  const label = input.label ?? (runDir ? basename(runDir) : basename(routesPath));
  const topLimit = input.topLimit ?? 15;

  let windowSource: LiveEnumerationNoiseReport["window"]["source"] = "events.jsonl";
  let fromBlock: number | null = input.fromBlock ?? null;
  let toBlock: number | null = input.toBlock ?? null;
  if (fromBlock !== null || toBlock !== null) {
    windowSource = "explicit";
  } else if (runDir) {
    const detected = tryResolveWindowFromRunDir(runDir);
    if (detected) {
      windowSource = detected.source;
      fromBlock = detected.fromBlock;
      toBlock = detected.toBlock;
    }
  }

  // Pass 1: Read events.jsonl for simulation_result, pipeline_dropped, and fallback block bounds.
  const eventBlocks: number[] = [];
  const simPositiveByBlockRoute = new Map<string, bigint>();
  const evPositiveByBlockRoute = new Set<string>();
  const belowEvByBlockRoute = new Set<string>();
  const preFilteredByBlock = new Map<number, number>();

  await readJsonLines(eventsPath, (ev) => {
    const sb = typeof ev.source_block === "number" ? ev.source_block : null;
    if (ev.type === "block_scan_result" && ev.startup_warm === false &&
        (ev.outcome === "ran" || ev.outcome === "degraded") && sb !== null) {
      eventBlocks.push(sb);
      return;
    }
    if (sb === null) return;
    if (ev.type === "simulation_result" && ev.ok === true) {
      const profit = BigInt(String(ev.simulated_profit ?? "0"));
      if (profit > 0n && typeof ev.route_id === "string") {
        const key = `${sb}:${ev.route_id.toLowerCase()}`;
        const prev = simPositiveByBlockRoute.get(key) ?? 0n;
        if (profit > prev) simPositiveByBlockRoute.set(key, profit);
      }
      return;
    }
    if (ev.type === "pipeline_dropped") {
      if (ev.stage === "enumeration" && ev.reason === "sim_revert_seen_this_live") {
        preFilteredByBlock.set(sb, (preFilteredByBlock.get(sb) ?? 0) + 1);
      } else if (ev.stage === "submit_gate" && ev.reason === "blockscan_submit_disabled" && typeof ev.route_id === "string") {
        evPositiveByBlockRoute.add(`${sb}:${ev.route_id.toLowerCase()}`);
      } else if (ev.stage === "submit_gate" && ev.reason === "below_ev_gate" && typeof ev.route_id === "string") {
        belowEvByBlockRoute.add(`${sb}:${ev.route_id.toLowerCase()}`);
      }
      return;
    }
    if (ev.type === "bundle_submitted" && typeof ev.route_id === "string") {
      evPositiveByBlockRoute.add(`${sb}:${ev.route_id.toLowerCase()}`);
    }
  });

  if (fromBlock === null && toBlock === null && eventBlocks.length > 0) {
    fromBlock = Math.min(...eventBlocks);
    toBlock = Math.max(...eventBlocks);
  }

  const inWindow = (block: number): boolean =>
    (fromBlock === null || block >= fromBlock) && (toBlock === null || block <= toBlock);

  // Pass 2: Stream routes.jsonl for route catalog and per-block enumeration/solver batches.
  const catalog = new Map<string, RouteCatalogItem>();
  interface BlockPassRecord {
    readonly catalogEpoch: number;
    readonly sourceBlock: number;
    readonly passOutcome: string;
    readonly enumeration: readonly number[];
    readonly planner: readonly number[];
    readonly solver: readonly number[];
  }
  const rawPasses: BlockPassRecord[] = [];

  await readJsonLines(routesPath, (rec) => {
    if (rec.type === "block_scan_route_catalog") {
      const epoch = Number(rec.catalog_epoch ?? 1);
      const ref = Number(rec.route_ref);
      const venuePathRaw = Array.isArray(rec.venue_path) ? rec.venue_path : [];
      const venuePath: RouteCatalogVenueHop[] = venuePathRaw.map((hop: unknown) => {
        const pair = Array.isArray(hop) ? hop : [];
        const adapterId = String(pair[0] ?? "");
        const poolAddress = String(pair[1] ?? "").toLowerCase();
        return {
          adapterId,
          selector: extractSelectorFromAdapterId(adapterId),
          poolAddress,
        };
      });
      catalog.set(`${epoch}:${ref}`, {
        catalogEpoch: epoch,
        routeRef: ref,
        routeId: String(rec.route_id ?? "").toLowerCase(),
        edgeIds: Array.isArray(rec.edge_ids) ? rec.edge_ids.map(String) : [],
        tokenRing: Array.isArray(rec.token_ring) ? rec.token_ring.map((t: unknown) => String(t).toLowerCase()) : [],
        venuePath,
        flashToken: String(rec.flash_token ?? "").toLowerCase(),
      });
      return;
    }
    if (rec.type === "block_scan_enumeration_solver" && typeof rec.source_block === "number") {
      rawPasses.push({
        catalogEpoch: Number(rec.catalog_epoch ?? 1),
        sourceBlock: rec.source_block,
        passOutcome: String(rec.pass_outcome ?? ""),
        enumeration: Array.isArray(rec.enumeration) ? rec.enumeration.map(Number) : [],
        planner: Array.isArray(rec.planner) ? rec.planner.map(Number) : [],
        solver: Array.isArray(rec.solver) ? rec.solver.map(Number) : [],
      });
    }
  });

  if (fromBlock === null && toBlock === null && rawPasses.length > 0) {
    const completedBlocks = rawPasses
      .filter(p => p.passOutcome === "ran" || p.passOutcome === "degraded")
      .map(p => p.sourceBlock);
    if (completedBlocks.length > 0) {
      windowSource = "routes.jsonl";
      fromBlock = Math.min(...completedBlocks);
      toBlock = Math.max(...completedBlocks);
    }
  }

  let completedPasses = 0;
  let supersededPasses = 0;
  let blocksWithCoarseCandidates = 0;
  let blocksWithSolverCandidates = 0;
  let blocksWithSimPositive = 0;
  let blocksWithPositiveEv = 0;
  let blocksPureNoise = 0;

  let coarseEnumerated = 0;
  let plannerSelected = 0;
  let solverEvaluated = 0;
  let simPositiveCount = 0;
  let simPositiveEvCount = 0;
  let simBelowEvGateCount = 0;
  let missingCatalogRefs = 0;
  let maxSimulatedProfitWei = 0n;
  let sumSimulatedProfitWei = 0n;

  const selectorStats = new Map<string, { evaluated: number; simPos: number; noise: number }>();
  const poolStats = new Map<string, { poolAddress: string; selector: string; evaluated: number; simPos: number; noise: number }>();

  const seenCompletedBlocks = new Set<number>();
  for (const pass of rawPasses) {
    if (!inWindow(pass.sourceBlock)) continue;
    if (pass.passOutcome !== "ran" && pass.passOutcome !== "degraded") {
      if (pass.solver.length > 0 || pass.enumeration.length > 0) supersededPasses++;
      continue;
    }
    if (seenCompletedBlocks.has(pass.sourceBlock)) continue;
    seenCompletedBlocks.add(pass.sourceBlock);
    completedPasses++;

    coarseEnumerated += pass.enumeration.length;
    plannerSelected += pass.planner.length;
    if (pass.enumeration.length > 0) blocksWithCoarseCandidates++;
    if (pass.solver.length > 0) blocksWithSolverCandidates++;

    let blockSimPos = 0;
    let blockEvPos = 0;

    for (const ref of pass.solver) {
      solverEvaluated++;
      const item = catalog.get(`${pass.catalogEpoch}:${ref}`);
      if (!item) {
        missingCatalogRefs++;
        continue;
      }
      const routeKey = `${pass.sourceBlock}:${item.routeId}`;
      const simProfit = simPositiveByBlockRoute.get(routeKey);
      const isSimPos = simProfit !== undefined && simProfit > 0n;
      if (isSimPos) {
        simPositiveCount++;
        blockSimPos++;
        sumSimulatedProfitWei += simProfit;
        if (simProfit > maxSimulatedProfitWei) maxSimulatedProfitWei = simProfit;
        if (evPositiveByBlockRoute.has(routeKey)) {
          simPositiveEvCount++;
          blockEvPos++;
        } else if (belowEvByBlockRoute.has(routeKey)) {
          simBelowEvGateCount++;
        }
      }

      const uniqueSelectors = new Set<string>();
      const uniquePools = new Map<string, { poolAddress: string; selector: string }>();
      for (const hop of item.venuePath) {
        if (hop.selector) uniqueSelectors.add(hop.selector);
        if (hop.poolAddress) {
          uniquePools.set(`${hop.poolAddress}|${hop.selector}`, {
            poolAddress: hop.poolAddress,
            selector: hop.selector,
          });
        }
      }
      for (const sel of uniqueSelectors) {
        const cur = selectorStats.get(sel) ?? { evaluated: 0, simPos: 0, noise: 0 };
        cur.evaluated++;
        if (isSimPos) cur.simPos++;
        else cur.noise++;
        selectorStats.set(sel, cur);
      }
      for (const [pk, meta] of uniquePools) {
        const cur = poolStats.get(pk) ?? { ...meta, evaluated: 0, simPos: 0, noise: 0 };
        cur.evaluated++;
        if (isSimPos) cur.simPos++;
        else cur.noise++;
        poolStats.set(pk, cur);
      }
    }

    if (blockSimPos > 0) blocksWithSimPositive++;
    if (blockEvPos > 0) blocksWithPositiveEv++;
    if (pass.solver.length > 0 && blockSimPos === 0) blocksPureNoise++;
  }

  let preFilteredKnownReverts = 0;
  for (const [block, count] of preFilteredByBlock) {
    if (inWindow(block)) preFilteredKnownReverts += count;
  }

  const noiseCount = solverEvaluated - simPositiveCount;

  // Optional Pass 3: Read live.log for solver status breakdown & attributed single-hop reverts.
  const solverStatuses: Record<string, number> = {};
  let pRevertRecordedCount: number | null = null;
  const culpritMap = new Map<string, { poolAddress: string; policy: string; count: number }>();

  if (liveLogPath) {
    pRevertRecordedCount = 0;
    const rl = createInterface({
      input: createReadStream(liveLogPath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    const simMarker = "[searcher/sim-amount] ";
    const poolRevMarker = "[searcher/blockscan-pool-revert] ";
    for await (const line of rl) {
      if (line.startsWith(simMarker)) {
        try {
          const j = JSON.parse(line.slice(simMarker.length)) as Record<string, any>;
          const sb = typeof j.sourceBlock === "number" ? j.sourceBlock : null;
          if (sb !== null && !seenCompletedBlocks.has(sb)) continue;
          if (j.type === "amount_search" && typeof j.status === "string") {
            solverStatuses[j.status] = (solverStatuses[j.status] ?? 0) + 1;
          } else if (j.type === "p_revert_recorded") {
            pRevertRecordedCount++;
          }
        } catch {
          // Ignore malformed log lines.
        }
      } else if (line.startsWith(poolRevMarker)) {
        try {
          const j = JSON.parse(line.slice(poolRevMarker.length)) as Record<string, any>;
          const sb = typeof j.sourceBlock === "number" ? j.sourceBlock : null;
          if (sb !== null && !seenCompletedBlocks.has(sb)) continue;
          const poolAddress = String(j.target ?? "").toLowerCase();
          const policy = String(j.policy ?? "unknown");
          if (poolAddress) {
            const key = `${poolAddress}|${policy}`;
            const cur = culpritMap.get(key) ?? { poolAddress, policy, count: 0 };
            cur.count++;
            culpritMap.set(key, cur);
          }
        } catch {
          // Ignore malformed log lines.
        }
      }
    }
  }

  const selectorNoise: SelectorNoiseBreakdownRow[] = [...selectorStats.entries()]
    .map(([selector, s]) => ({
      selector,
      evaluatedRoutes: s.evaluated,
      simPositiveRoutes: s.simPos,
      noiseRoutes: s.noise,
      selectorNoiseRatePct: roundPct(s.noise, s.evaluated),
      shareOfTotalNoisePct: roundPct(s.noise, noiseCount),
    }))
    .sort((a, b) => b.noiseRoutes - a.noiseRoutes || b.evaluatedRoutes - a.evaluatedRoutes || a.selector.localeCompare(b.selector));

  const topPoolNoise: PoolNoiseBreakdownRow[] = [...poolStats.values()]
    .filter(p => p.noise > 0)
    .map(p => ({
      poolAddress: p.poolAddress,
      selector: p.selector,
      evaluatedRoutes: p.evaluated,
      simPositiveRoutes: p.simPos,
      noiseRoutes: p.noise,
      poolNoiseRatePct: roundPct(p.noise, p.evaluated),
      shareOfTotalNoisePct: roundPct(p.noise, noiseCount),
    }))
    .sort((a, b) => b.noiseRoutes - a.noiseRoutes || b.evaluatedRoutes - a.evaluatedRoutes || a.poolAddress.localeCompare(b.poolAddress))
    .slice(0, topLimit);

  const topAttributedRevertPools: SingleHopRevertCulpritRow[] = [...culpritMap.values()]
    .sort((a, b) => b.count - a.count || a.poolAddress.localeCompare(b.poolAddress))
    .slice(0, topLimit);

  return {
    label,
    runDir,
    window: {
      source: windowSource,
      fromBlock,
      toBlock,
    },
    blocks: {
      completedPasses,
      supersededPasses,
      blocksWithCoarseCandidates,
      blocksWithSolverCandidates,
      blocksWithSimPositive,
      blocksWithPositiveEv,
      blocksPureNoise,
      pureNoiseBlockRatePct: roundPct(blocksPureNoise, blocksWithSolverCandidates),
    },
    funnel: {
      preFilteredKnownReverts,
      coarseEnumerated,
      plannerSelected,
      solverEvaluated,
      simPositiveCount,
      noiseCount,
      noiseRatePct: roundPct(noiseCount, solverEvaluated),
      signalRatePct: roundPct(simPositiveCount, solverEvaluated),
      simPositiveEvCount,
      simBelowEvGateCount,
      missingCatalogRefs,
    },
    profit: {
      maxSimulatedProfitWei: maxSimulatedProfitWei.toString(),
      maxSimulatedProfitEth: weiToEthNumber(maxSimulatedProfitWei),
      sumSimulatedProfitWei: sumSimulatedProfitWei.toString(),
      sumSimulatedProfitEth: weiToEthNumber(sumSimulatedProfitWei),
    },
    solverStatuses,
    pRevertRecordedCount,
    selectorNoise,
    topPoolNoise,
    topAttributedRevertPools,
  };
}

export function formatLiveEnumerationNoiseMarkdown(reports: readonly LiveEnumerationNoiseReport[]): string {
  assert(reports.length > 0, "at least one report required");
  const lines: string[] = [];

  if (reports.length > 1) {
    lines.push("## Live Enumeration Noise Rate Comparison");
    lines.push("");
    lines.push("| Run | Blocks | Coarse Enum | Solver Eval | Sim > 0 (Signal) | Sim Non-Pos (Noise) | Noise Rate | Signal Rate | Pos-EV Plans | Max Sim Profit (ETH) |");
    lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |");
    for (const r of reports) {
      const range = r.window.fromBlock !== null && r.window.toBlock !== null
        ? `${r.blocks.completedPasses} (${r.window.fromBlock}..${r.window.toBlock})`
        : `${r.blocks.completedPasses}`;
      lines.push(
        `| \`${r.label}\` | ${range} | ${r.funnel.coarseEnumerated} | ${r.funnel.solverEvaluated} | ${r.funnel.simPositiveCount} | **${r.funnel.noiseCount}** | **${r.funnel.noiseRatePct.toFixed(2)}%** | ${r.funnel.signalRatePct.toFixed(2)}% | ${r.funnel.simPositiveEvCount} | ${r.profit.maxSimulatedProfitEth.toFixed(6)} |`,
      );
    }
    lines.push("");
  }

  const latest = reports[reports.length - 1]!;
  lines.push(`## Enumeration Noise Breakdown: \`${latest.label}\``);
  lines.push("");
  lines.push(`- **Window**: \`${latest.window.fromBlock ?? "?"}..${latest.window.toBlock ?? "?"}\` (${latest.blocks.completedPasses} completed formal passes, source: \`${latest.window.source}\`)`);
  lines.push(`- **Solver Evaluated (枚举正利润送审数)**: \`${latest.funnel.solverEvaluated}\` (coarse enumerated: \`${latest.funnel.coarseEnumerated}\`, pre-filtered known reverts: \`${latest.funnel.preFilteredKnownReverts}\`)`);
  lines.push(`- **Sim Positive Gross (真实模拟正毛利数)**: \`${latest.funnel.simPositiveCount}\` (**Signal Rate: \`${latest.funnel.signalRatePct.toFixed(2)}%\`**, strict \`positive-ev\`: \`${latest.funnel.simPositiveEvCount}\`, max gross: \`${latest.profit.maxSimulatedProfitEth.toFixed(6)} ETH\`)`);
  lines.push(`- **Enumeration Noise (枚举正利润但 Sim 非正数)**: **\`${latest.funnel.noiseCount}\`** (**Noise Rate: \`${latest.funnel.noiseRatePct.toFixed(2)}%\`**)`);
  lines.push(`- **Block Hit Quality**: \`${latest.blocks.blocksWithSolverCandidates}\` active blocks -> \`${latest.blocks.blocksWithSimPositive}\` sim-positive blocks (\`${latest.blocks.blocksWithPositiveEv}\` positive-EV blocks), \`${latest.blocks.blocksPureNoise}\` pure-noise blocks (\`${latest.blocks.pureNoiseBlockRatePct.toFixed(2)}%\`)`);
  if (Object.keys(latest.solverStatuses).length > 0) {
    const statusText = Object.entries(latest.solverStatuses)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    lines.push(`- **Solver Statuses**: \`${statusText}\` (\`p_revert_recorded=${latest.pRevertRecordedCount ?? "n/a"}\`)`);
  }
  lines.push("");

  if (latest.selectorNoise.length > 0) {
    lines.push("### Per-Selector Noise Participation");
    lines.push("");
    lines.push("| Selector | Evaluated Routes | Sim > 0 | Noise Routes | Selector Noise Rate | Share of All Noise |");
    lines.push("| :--- | :---: | :---: | :---: | :---: | :---: |");
    for (const row of latest.selectorNoise.slice(0, 15)) {
      lines.push(
        `| \`${row.selector}\` | ${row.evaluatedRoutes} | ${row.simPositiveRoutes} | ${row.noiseRoutes} | ${row.selectorNoiseRatePct.toFixed(2)}% | ${row.shareOfTotalNoisePct.toFixed(2)}% |`,
      );
    }
    lines.push("");
  }

  if (latest.topPoolNoise.length > 0) {
    lines.push("### Top Noisy Pools (Route Participation)");
    lines.push("");
    lines.push("| Pool Address | Selector | Evaluated | Sim > 0 | Noise | Pool Noise Rate | Share of All Noise |");
    lines.push("| :--- | :--- | :---: | :---: | :---: | :---: | :---: |");
    for (const row of latest.topPoolNoise) {
      lines.push(
        `| \`${row.poolAddress}\` | \`${row.selector}\` | ${row.evaluatedRoutes} | ${row.simPositiveRoutes} | ${row.noiseRoutes} | ${row.poolNoiseRatePct.toFixed(2)}% | ${row.shareOfTotalNoisePct.toFixed(2)}% |`,
      );
    }
    lines.push("");
  }

  if (latest.topAttributedRevertPools.length > 0) {
    lines.push("### Top Single-Hop Revert Culprit Pools (`blockscan-pool-revert`)");
    lines.push("");
    lines.push("| Culprit Pool Address | Policy | Attributed Reverts |");
    lines.push("| :--- | :--- | :---: |");
    for (const row of latest.topAttributedRevertPools) {
      lines.push(`| \`${row.poolAddress}\` | \`${row.policy}\` | ${row.count} |`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

interface CliArgs {
  readonly runDirs: string[];
  readonly routesPath?: string;
  readonly eventsPath?: string;
  readonly liveLogPath?: string;
  readonly label?: string;
  readonly fromBlock?: number;
  readonly toBlock?: number;
  readonly topLimit: number;
  readonly jsonOut?: string;
  readonly mdOut?: string;
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  const runDirs: string[] = [];
  let routesPath: string | undefined;
  let eventsPath: string | undefined;
  let liveLogPath: string | undefined;
  let label: string | undefined;
  let fromBlock: number | undefined;
  let toBlock: number | undefined;
  let topLimit = 15;
  let jsonOut: string | undefined;
  let mdOut: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--run-dir" || arg === "--compare") {
      const next = argv[++i];
      assert(next, `${arg} requires a directory path`);
      runDirs.push(next);
    } else if (arg === "--routes") {
      routesPath = argv[++i];
    } else if (arg === "--events") {
      eventsPath = argv[++i];
    } else if (arg === "--live-log") {
      liveLogPath = argv[++i];
    } else if (arg === "--label") {
      label = argv[++i];
    } else if (arg === "--from-block") {
      fromBlock = Number(argv[++i]);
    } else if (arg === "--to-block") {
      toBlock = Number(argv[++i]);
    } else if (arg === "--top") {
      topLimit = Number(argv[++i]);
    } else if (arg === "--json-out") {
      jsonOut = argv[++i];
    } else if (arg === "--md-out") {
      mdOut = argv[++i];
    } else if (!arg.startsWith("--")) {
      runDirs.push(arg);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  assert(
    runDirs.length > 0 || (routesPath !== undefined && eventsPath !== undefined),
    "Usage: analyze-live-enumeration-noise.ts <--run-dir <dir> [...more dirs] | --routes <routes.jsonl> --events <events.jsonl>> [--json-out <file>] [--md-out <file>]",
  );
  return { runDirs, routesPath, eventsPath, liveLogPath, label, fromBlock, toBlock, topLimit, jsonOut, mdOut };
}

async function runCli(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const reports: LiveEnumerationNoiseReport[] = [];

  if (args.runDirs.length > 0) {
    for (const dir of args.runDirs) {
      reports.push(await analyzeLiveEnumerationNoise({
        runDir: dir,
        fromBlock: args.fromBlock,
        toBlock: args.toBlock,
        topLimit: args.topLimit,
      }));
    }
  } else {
    reports.push(await analyzeLiveEnumerationNoise({
      label: args.label,
      routesPath: args.routesPath,
      eventsPath: args.eventsPath,
      liveLogPath: args.liveLogPath,
      fromBlock: args.fromBlock,
      toBlock: args.toBlock,
      topLimit: args.topLimit,
    }));
  }

  const markdown = formatLiveEnumerationNoiseMarkdown(reports);
  if (args.jsonOut) {
    const payload = reports.length === 1 ? reports[0] : reports;
    writeFileSync(args.jsonOut, JSON.stringify(payload, null, 2) + "\n");
  }
  if (args.mdOut) {
    writeFileSync(args.mdOut, markdown + "\n");
  }
  process.stdout.write(markdown + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch(err => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
}
