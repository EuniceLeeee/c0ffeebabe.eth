import { setImmediate as yieldTurn } from "node:timers/promises";
import { ADDR } from "../../shared/constants/addresses.js";
import type { PublicOverlayQuote } from "../backrun/backrun-overlay-graph.js";
import { parseDsloOrder, signedDsloQuote, type DsloOrder } from "./kyberswap-dslo.js";

type Pair = readonly [string, string]; // maker, taker
type Row = Record<string, unknown>;
const API = "https://limit-order.kyberswap.com/read-partner/api/v1/orders";
const MAX_RESPONSE = 512 * 1024;
const key = ([a, b]: Pair) => a + ":" + b;

export function dsloPairs(config?: string): Pair[] {
  if (config?.trim()) return config.toLowerCase().split(",").map(item => {
    if (!/^0x[0-9a-f]{40}:0x[0-9a-f]{40}$/.test(item.trim())) throw Error("invalid DSLO maker:taker pair");
    const [a, b] = item.trim().split(":");
    if (a === b) throw Error("invalid DSLO self pair");
    return [a!, b!] as const;
  }).slice(0, 12);
  const weth = ADDR.WETH.toLowerCase();
  return [ADDR.USDC, ADDR.USDT, ADDR.WBTC].flatMap(token =>
    [[weth, token.toLowerCase()], [token.toLowerCase(), weth]] as Pair[]);
}

/** One pair and at most one co-signature batch per turn. No overlapping fetches,
 * bounded decompressed bodies, yield between small decode batches, no hot-path I/O. */
export class DsloSource {
  private readonly pairs: Pair[];
  private readonly learned = new Map<string, Pair>();
  private readonly book = new Map<string, PublicOverlayQuote[]>();
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private cursor = 0;
  private turns = 0;
  private failures = 0;
  private consecutiveErrors = 0;

  constructor(private readonly opts: {
    executor: string;
    clientId?: string;
    pairs?: string;
    targetTime: () => number | undefined;
    publish: (quotes: readonly PublicOverlayQuote[]) => void;
    fetch?: typeof fetch;
  }) {
    this.pairs = dsloPairs(opts.pairs);
  }

  prioritize(maker: string, taker: string): void {
    if (maker === taker || ![maker, taker].every(t => /^0x[0-9a-f]{40}$/.test(t))) return;
    const pair: Pair = [maker, taker];
    this.learned.set(key(pair), pair);
    if (this.learned.size > 16) this.learned.delete(this.learned.keys().next().value!);
  }

  private nextPair(): Pair {
    if (++this.turns % 2 === 0 && this.learned.size) {
      const pair = this.learned.values().next().value!;
      this.learned.delete(key(pair));
      return pair;
    }
    return this.pairs[this.cursor++ % this.pairs.length]!;
  }

  private async request(path: string, signal: AbortSignal): Promise<Row[]> {
    const res = await (this.opts.fetch ?? fetch)(API + path, {
      signal, redirect: "error", headers: { "x-client-id": this.opts.clientId || "mev-searcher" },
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw Error("order service unavailable");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE) throw Error("order response too large");
      chunks.push(Buffer.from(chunk));
    }
    const json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (json?.code !== 0 || !Array.isArray(json.data?.orders)) throw Error("invalid order response");
    return json.data.orders.slice(0, 64);
  }

  private async refresh(pair: Pair, target: number, signal: AbortSignal): Promise<PublicOverlayQuote[]> {
    const [maker, taker] = pair;
    const observed = Date.now();
    const rows = await this.request(`?chainId=1&makerAsset=${maker}&takerAsset=${taker}&page=1&pageSize=20`, signal);
    const orders: DsloOrder[] = [];
    for (let i = 0; i < rows.length; i++) {
      if (i % 4 === 0) await yieldTurn(undefined, { signal });
      const o = parseDsloOrder(rows[i]!, this.opts.executor, target);
      if (o && o.order.makerAsset === maker && o.order.takerAsset === taker) orders.push(o);
    }
    if (!orders.length) return [];
    orders.sort((a, b) => {
      const delta = a.amountOut * b.maxInput - b.amountOut * a.maxInput;
      return delta > 0n ? -1 : delta < 0n ? 1 : 0;
    });
    const best = [...new Map(orders.map(o => [o.orderHash, o])).values()].slice(0, 4);
    // The partner API returns 4003 for comma-separated IDs and accepts repeated keys.
    const ids = best.map(o => "&orderIds=" + o.id).join("");
    const ops = await this.request("/operator-signature?chainId=1" + ids, signal);
    const result: PublicOverlayQuote[] = [];
    for (const order of best) {
      await yieldTurn(undefined, { signal });
      const op = ops.find(row => String(row?.id) === order.id);
      const q = op && signedDsloQuote(order, op, target, observed);
      if (q) result.push(q);
    }
    return result;
  }

  snapshot(): PublicOverlayQuote[] {
    const deadline = Math.max(Date.now(), (this.opts.targetTime() ?? 0) * 1000);
    const out: PublicOverlayQuote[] = [];
    for (const [k, quotes] of this.book) {
      const fresh = quotes.filter(q => q.expiresAtMs > deadline);
      if (!fresh.length) this.book.delete(k);
      else out.push(...fresh);
    }
    return out;
  }

  async poll(signal: AbortSignal): Promise<void> {
    const target = this.opts.targetTime();
    if (!target || signal.aborted) return;
    const pair = this.nextPair();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 3500);
    try {
      const next = await this.refresh(pair, target, AbortSignal.any([signal, timeout.signal]));
      if (signal.aborted) return;
      this.book.delete(key(pair));
      if (next.length) this.book.set(key(pair), next);
      if (this.book.size > 16) this.book.delete(this.book.keys().next().value!);
      this.consecutiveErrors = 0;
    } catch {
      if (signal.aborted) return;
      this.failures++;
      this.consecutiveErrors++;
      this.book.delete(key(pair));
    } finally {
      clearTimeout(timer);
    }
    this.opts.publish(this.snapshot());
  }

  start(): void {
    if (this.controller) return;
    const controller = this.controller = new AbortController();
    const tick = () => {
      this.pending = this.poll(controller.signal).catch(() => { this.failures++; }).finally(() => {
        if (!controller.signal.aborted) {
          this.timer = setTimeout(tick, 1000 * 2 ** Math.min(4, this.consecutiveErrors));
          this.timer.unref();
        }
      });
    };
    tick();
  }

  metrics() {
    return { turns: this.turns, failures: this.failures, fresh: this.snapshot().length, learned: this.learned.size };
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    clearTimeout(this.timer);
    await this.pending;
    this.book.clear();
    this.learned.clear();
    this.controller = undefined;
  }
}
