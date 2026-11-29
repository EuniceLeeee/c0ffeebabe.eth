/** Number of successful forward conversions used to prepare a priced leg's
 * input. The priced leg itself is additional; this is not the DFS route limit. */
export const DEFAULT_EFFECTIVE_INPUT_PATH_HOPS = 4;

export function effectiveInputPathHops(value: number | undefined): number {
  const hops = value ?? DEFAULT_EFFECTIVE_INPUT_PATH_HOPS;
  if (!Number.isSafeInteger(hops) || hops < 0)
    throw new Error("invalid effective input path hops");
  return hops;
}

export function resolveEffectiveInputPathHops(env: NodeJS.ProcessEnv = process.env): number {
  const value = env.SEARCHER_EFFECTIVE_MAX_INPUT_PATH_HOPS;
  if (value !== undefined && !/^(0|[1-9][0-9]*)$/.test(value))
    throw new Error("SEARCHER_EFFECTIVE_MAX_INPUT_PATH_HOPS must be a nonnegative integer");
  return effectiveInputPathHops(value === undefined ? undefined : Number(value));
}

/** True when `path[0]` is a preparatory Step-0 conversion `WETH -> F` (`F ∈ entryTokens`, `F != WETH`).
 * That preparatory seed converts the WETH reference notional into a flash-loanable entry token
 * and does not consume one of the formal input-path hops. */
export function hasPreparatoryFlashSeed(
  path: readonly { readonly tokenIn: string; readonly tokenOut: string }[],
  weth: string,
  entryTokens?: ReadonlySet<string>,
): boolean {
  if (!entryTokens || entryTokens.size === 0 || path.length === 0) return false;
  const first = path[0]!;
  const w = weth.toLowerCase();
  const out = first.tokenOut.toLowerCase();
  return first.tokenIn.toLowerCase() === w && out !== w && entryTokens.has(out);
}

export function formalInputPathHops(
  path: readonly { readonly tokenIn: string; readonly tokenOut: string }[],
  weth: string,
  entryTokens?: ReadonlySet<string>,
): number {
  return hasPreparatoryFlashSeed(path, weth, entryTokens) ? path.length - 1 : path.length;
}
