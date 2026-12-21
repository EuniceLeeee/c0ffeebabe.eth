import { BLOCKSCAN_ENUMERATION_DEFAULTS } from "../blockscan-enumeration-config.js";
import { enumeratePairedDfs, enumeratePairedLayered, quoteResourceKeys, DEFAULT_ALLOW_REPEATED_POOLS, type PairedEnumerationInput, type PairedEnumerationMethod } from "./blockscan-paired-dfs.js";
import { enumerateRustPaired } from "./blockscan-paired-rust.js";
import { enumerateJointDfs } from "./blockscan-joint-dfs.js";
import { selectTopHopQuotesWithKept } from "./blockscan-hop-quotes.js";
import { computeLossless2PoolCore } from "./lossless-2pool-core.js";

export type PairedEnumerationBackend = "rust" | "typescript";
export function isRustEnumerationEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (BLOCKSCAN_ENUMERATION_DEFAULTS.rustEnabled) return true;
  const raw = env.SEARCHER_BLOCKSCAN_RUST_ENABLED;
  if (raw === undefined || raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  throw new Error("SEARCHER_BLOCKSCAN_RUST_ENABLED must be 0, 1, false or true");
}
export function resolvePairedEnumerationBackend(
  raw?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): PairedEnumerationBackend {
  const backend = raw ?? BLOCKSCAN_ENUMERATION_DEFAULTS.backend;
  if (backend !== "rust" && backend !== "typescript")
    throw new Error("SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND must be rust or typescript");
  if (backend === "rust" && !isRustEnumerationEnabled(env))
    throw new Error("Rust enumeration is disabled in the production pipeline; use typescript");
  return backend;
}

function resourceOption(raw: string | undefined, fallback: number, maximum: number, name: string): number {
  const value = raw === undefined ? fallback : Number(raw);
  if ((raw !== undefined && !/^\d+$/.test(raw)) || !Number.isSafeInteger(value) || value < 1 || value > maximum)
    throw new Error(`${name} must be an integer from 1 to ${maximum}`);
  return value;
}
export const resolveRustEnumerationThreads = (raw?: string) =>
  resourceOption(raw, BLOCKSCAN_ENUMERATION_DEFAULTS.rustThreads, 8, "SEARCHER_BLOCKSCAN_RUST_THREADS");
export const resolveRustEnumerationScratchMb = (raw?: string) =>
  resourceOption(raw, BLOCKSCAN_ENUMERATION_DEFAULTS.rustScratchMb, 2048, "SEARCHER_BLOCKSCAN_RUST_SCRATCH_MB");

export function enumeratePaired(input: PairedEnumerationInput, method: PairedEnumerationMethod,
  backend: PairedEnumerationBackend) {
  const started = performance.now();
  // Validate at dispatch too: a deserialized/explicit config cannot bypass the switch.
  resolvePairedEnumerationBackend(backend);
  // Lossless 2-pool-core fixed-point reduction before top-M per-pair pool capping.
  // Never mutate `input.quotes`.
  const allowRepeatedPools = input.allowRepeatedPools ?? DEFAULT_ALLOW_REPEATED_POOLS;
  const core = computeLossless2PoolCore(
    input.quotes.map((q) => ({
      id: q.id,
      tokenIn: q.tokenIn,
      tokenOut: q.tokenOut,
      resources: quoteResourceKeys(q),
    })),
    { allowRepeatedPools },
  );
  const coreQuotes =
    core.edgesAfter === input.quotes.length
      ? input.quotes
      : input.quotes.filter((q) => core.keptEdgeIds.has(q.id));
  // Pool and token limits have separate scopes. Every retained pair keeps its
  // best rate, so its best reference-value score for token ranking is unchanged.
  const hopPoolsPerPair = input.hopPoolsPerPair ?? BLOCKSCAN_ENUMERATION_DEFAULTS.hopPoolsPerPair;
  const { quotes, keptIds: kept } = selectTopHopQuotesWithKept(coreQuotes, hopPoolsPerPair);
  // Anchor buy/sell legs obey the same per-hop pool cap as both frontiers.
  // Other signal policy (including its own top-K) remains unchanged.
  const signals = input.signals.filter(signal => kept.has(signal.buy) && kept.has(signal.sell));
  const selected: PairedEnumerationInput = { ...input, quotes, signals, onCycle(path, spread) {
    // All backends retain the original quote rows. A composite path can share
    // only part of its physical state with another entry, which a scalar pool
    // index cannot represent. Reject the overlap before ranking/candidate caps.
    if (!(input.allowRepeatedPools ?? DEFAULT_ALLOW_REPEATED_POOLS)) {
      const used = new Set<string>();
      for (const quote of path) {
        const resources = quoteResourceKeys(quote);
        if (resources.some(resource => used.has(resource))) return;
        resources.forEach(resource => used.add(resource));
      }
    }
    input.onCycle(path, spread);
  } };
  const selectedAt = performance.now();
  const stats = backend === "rust" ? enumerateRustPaired(selected, method)
    : method === "joint-dfs" ? enumerateJointDfs(selected)
    : method === "dfs" ? enumeratePairedDfs(selected)
    : method === "layered" ? enumeratePairedLayered(selected)
    : (() => { throw new Error("unsupported enumeration method"); })();
  if (process.env.SEARCHER_STATE_LATENCY_DIAGNOSTICS === "1") {
    try { console.log(`[searcher/blockscan-dispatch-timing] ${JSON.stringify({
      poolSelectionMs: selectedAt - started, enumerationMs: performance.now() - selectedAt,
    })}`); } catch { /* Diagnostic observers cannot alter enumeration. */ }
  }
  return {
    ...stats,
    coreQuotesBefore: core.edgesBefore,
    coreQuotesAfter: core.edgesAfter,
    coreTokensBefore: core.tokensBefore,
    coreTokensAfter: core.tokensAfter,
    corePruneMs: core.elapsedMs,
    hopPoolsPerPair,
    hopQuotesBefore: input.quotes.length,
    hopQuotesSelected: quotes.length,
    hopQuotesPruned: input.quotes.length - quotes.length,
    hopSignalPairsAfterBestPool: signals.length,
  };
}
