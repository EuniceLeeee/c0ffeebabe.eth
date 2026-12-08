export interface BlockScanSolverSearchConfig {
  readonly amountGrid: "multiples" | "geometric";
  readonly gridHalfWidth: number;
  readonly gssMaxTries: number;
  readonly quoteConcurrency: number;
  /** Per-hop output tolerance in token raw units: 0 disables, 1 allows +/-1. */
  readonly quoteToleranceRawUnits: bigint;
}

const DEFAULT_GRID_HALF_WIDTH = 2;
const DEFAULT_GSS_MAX_TRIES = 8;
const DEFAULT_QUOTE_CONCURRENCY = 40;

/**
 * Block-scan has a smaller search budget than the generic/offline solver.
 * Bounds current-source exact traversals and optional conservative amount
 * propagation. Pass scheduling and mandatory final simulation are unchanged.
 */
export function resolveBlockScanSolverSearchConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BlockScanSolverSearchConfig {
  return Object.freeze({
    amountGrid: readAmountGrid(env.SEARCHER_BLOCKSCAN_SOLVER_AMOUNT_GRID),
    gridHalfWidth: readInteger(
      env.SEARCHER_BLOCKSCAN_SOLVER_GRID_HALF_WIDTH,
      DEFAULT_GRID_HALF_WIDTH,
      "SEARCHER_BLOCKSCAN_SOLVER_GRID_HALF_WIDTH",
      0,
      16,
    ),
    gssMaxTries: readInteger(
      env.SEARCHER_BLOCKSCAN_SOLVER_GSS_MAX_TRIES,
      DEFAULT_GSS_MAX_TRIES,
      "SEARCHER_BLOCKSCAN_SOLVER_GSS_MAX_TRIES",
      2,
      64,
    ),
    quoteConcurrency: readInteger(
      env.SEARCHER_BLOCKSCAN_SOLVER_QUOTE_CONCURRENCY,
      DEFAULT_QUOTE_CONCURRENCY,
      "SEARCHER_BLOCKSCAN_SOLVER_QUOTE_CONCURRENCY",
      1,
      256,
    ),
    // Opt-in for blockscan; independent of legacy percentage settings.
    // Quotes stay unchanged; execution passes the measured +/-1 output onward.
    quoteToleranceRawUnits: readFlag(env.SEARCHER_BLOCKSCAN_QUOTE_TOLERANCE_ENABLED) ? 1n : 0n,
  });
}

function readFlag(raw: string | undefined): boolean {
  if (raw === undefined || raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  throw new Error("SEARCHER_BLOCKSCAN_QUOTE_TOLERANCE_ENABLED must be 0, 1, false or true");
}

function readAmountGrid(
  raw: string | undefined,
): BlockScanSolverSearchConfig["amountGrid"] {
  if (raw === undefined) return "multiples";
  if (raw === "multiples" || raw === "geometric") return raw;
  throw new Error(
    "SEARCHER_BLOCKSCAN_SOLVER_AMOUNT_GRID must be multiples or geometric",
  );
}

function readInteger(
  raw: string | undefined,
  fallback: number,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (raw === undefined) return fallback;
  if (!/^(?:0|[1-9]\d*)$/.test(raw)) {
    throw new Error(`${name} must be an integer in [${minimum}, ${maximum}]`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer in [${minimum}, ${maximum}]`);
  }
  return value;
}

export function resolveBlockScanSolverFinalSimTopN(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const defaultTopN = (env.SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD ?? "eth_simulateV1") === "eth_simulateV1" ? 1 : 3;
  return readInteger(
    env.SEARCHER_BLOCKSCAN_SOLVER_FINAL_SIM_TOP_N,
    defaultTopN,
    "SEARCHER_BLOCKSCAN_SOLVER_FINAL_SIM_TOP_N",
    1,
    16,
  );
}

export function resolveBlockScanSolverParallelCoarse(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env.SEARCHER_BLOCKSCAN_SOLVER_PARALLEL_COARSE;
  if (raw === undefined) return (env.SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD ?? "eth_simulateV1") === "eth_simulateV1";
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new Error("SEARCHER_BLOCKSCAN_SOLVER_PARALLEL_COARSE must be 0, 1, false or true");
}

export function resolveBlockScanSolverTopKAfterP(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  return readInteger(
    env.SEARCHER_BLOCKSCAN_SOLVER_TOP_K_AFTER_P,
    32,
    "SEARCHER_BLOCKSCAN_SOLVER_TOP_K_AFTER_P",
    0,
    256,
  );
}

export function resolveBlockScanEarlyCoarseSubmit(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env.SEARCHER_BLOCKSCAN_EARLY_SUBMIT;
  if (raw === undefined || raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new Error("SEARCHER_BLOCKSCAN_EARLY_SUBMIT must be 0, 1, false or true");
}
