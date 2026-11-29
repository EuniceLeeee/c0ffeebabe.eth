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

/** Native ETH (`address(0)`) is a 1:1 zero-slippage wrap/unwrap equivalent of `WETH`.
 * Whenever preparatory flash-entry seeding is enabled (`entryTokens` is non-empty),
 * `WETH -> ETH` acts as a Step-0 preparatory seed (`formalInputPathHops = 0`) so
 * `ETH -> Token` competes at `formalInputPathHops = 1` alongside `WETH -> Token` and `F -> Token`. */
export const NATIVE_ETH_ENTRY_TOKEN = "0x0000000000000000000000000000000000000000";

export function normalizeEffectiveEntryTokens(
  entryTokens: Iterable<string> | undefined,
  weth: string,
): string[] | undefined {
  if (!entryTokens) return undefined;
  const w = weth.toLowerCase();
  const base = [...new Set([...entryTokens].map(t => t.toLowerCase()).filter(t => t.length > 0 && t !== w))];
  if (base.length === 0) return undefined;
  if (w !== NATIVE_ETH_ENTRY_TOKEN && !base.includes(NATIVE_ETH_ENTRY_TOKEN)) {
    base.push(NATIVE_ETH_ENTRY_TOKEN);
  }
  return base.sort();
}

/** True when `path[0]` is a preparatory Step-0 conversion `WETH -> F` (`F ∈ entryTokens ∪ {ETH}`, `F != WETH`).
 * That preparatory seed converts the WETH reference notional into a flash-loanable entry token
 * (or 1:1 unwrapped native ETH) and does not consume one of the formal input-path hops. */
export function hasPreparatoryFlashSeed(
  path: readonly { readonly tokenIn: string; readonly tokenOut: string }[],
  weth: string,
  entryTokens?: ReadonlySet<string>,
): boolean {
  if (!entryTokens || entryTokens.size === 0 || path.length === 0) return false;
  const first = path[0]!;
  const w = weth.toLowerCase();
  const out = first.tokenOut.toLowerCase();
  return first.tokenIn.toLowerCase() === w && out !== w &&
    (out === NATIVE_ETH_ENTRY_TOKEN || entryTokens.has(out));
}

export function formalInputPathHops(
  path: readonly { readonly tokenIn: string; readonly tokenOut: string }[],
  weth: string,
  entryTokens?: ReadonlySet<string>,
): number {
  return hasPreparatoryFlashSeed(path, weth, entryTokens) ? path.length - 1 : path.length;
}
