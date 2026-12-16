import type { JsonRpcProvider } from "ethers";

type BalanceProvider = Pick<JsonRpcProvider, "send">;
const balances = new WeakMap<BalanceProvider, Map<string, Promise<bigint>>>();

/** One pinned balance for evaluation across all lanes sharing a provider.
 * Preserve the signer's independent final permit and affordability checks. */
export function readPinnedWalletBalance(
  provider: BalanceProvider, owner: string, headHash: string,
): Promise<bigint> {
  if (!/^0x[0-9a-f]{40}$/i.test(owner) || !/^0x[0-9a-f]{64}$/i.test(headHash)) {
    return Promise.reject(new Error("invalid pinned wallet or block hash"));
  }
  let cache = balances.get(provider);
  if (!cache) {
    cache = new Map();
    balances.set(provider, cache);
  }
  const address = owner.toLowerCase(), hash = headHash.toLowerCase();
  const key = address + ":" + hash;
  const hit = cache.get(key);
  if (hit) return hit;
  const task = provider.send("eth_getBalance", [address, hash]).then((value: unknown) => {
    if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) throw new Error("invalid pinned wallet balance");
    return BigInt(value);
  });
  if (cache.size >= 8) cache.delete(cache.keys().next().value!);
  cache.set(key, task);
  void task.catch(() => { if (cache.get(key) === task) cache.delete(key); });
  return task;
}

/** Cancelling a single lane must not cancel a coalesced read used by another lane. */
export function waitForWalletBalance(
  pending: Promise<bigint | null>, signal: AbortSignal,
): Promise<bigint | null> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}
