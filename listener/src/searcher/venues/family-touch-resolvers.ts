/**
 * Generic family-owned offline Touch dependency resolvers (ProductionModules.touch extension point).
 *
 * A family may ship `selector-<8hex>-family/touch-dependency-resolver.ts` exporting
 * `resolveFamilyTouchDependencies(input)`. Central code never names a family: resolvers are found by
 * an offline directory scan, run once per acceptance anchor (cached), and their touches are merged
 * into the Touch table that Live consumes. Live hot paths never scan, import or trace anything here.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { classifyRpcError } from "../../shared/rpc/execution-error-classifier.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import type { SqlExtraPoolTouch } from "../strict-production-runtime-session.js";

export const FAMILY_TOUCH_RESOLVER_FILE = "touch-dependency-resolver.ts";
export const DEFAULT_SELECTOR_NATIVE_ROOT = fileURLToPath(new URL("./selector-native/", import.meta.url));

export type FamilyTouchTraceCall = (
  to: string,
  data: string,
  from: string,
  options?: { readonly gas?: string; readonly stateOverrides?: Record<string, unknown> },
) => Promise<unknown>;

export type FamilyTouchResolverEdge = Pick<
  SqlPriceEdge,
  "candidateInstanceKey" | "selector" | "poolAddress" | "tokenIn" | "tokenOut" | "hookData" | "executionParamEvidence"
>;

export interface FamilyTouchResolverInput {
  readonly edges: readonly FamilyTouchResolverEdge[];
  readonly traceCall: FamilyTouchTraceCall;
  readonly signal?: AbortSignal;
  readonly concurrency?: number;
}

export type FamilyTouchResolver = (
  input: FamilyTouchResolverInput,
) => Promise<ReadonlyMap<string, readonly SqlExtraPoolTouch[]>>;

export interface DiscoveredFamilyTouchResolver {
  readonly selector: string;
  readonly file: string;
  readonly sourceSha256: string;
  readonly resolve: FamilyTouchResolver;
}

/** Offline scan: every `selector-<8hex>-family/touch-dependency-resolver.ts` is a resolver. */
export function listFamilyTouchResolverFiles(venuesRoot = DEFAULT_SELECTOR_NATIVE_ROOT): Array<{ selector: string; file: string }> {
  if (!existsSync(venuesRoot)) return [];
  const out: Array<{ selector: string; file: string }> = [];
  for (const entry of readdirSync(venuesRoot, { withFileTypes: true })) {
    const m = /^selector-([0-9a-f]{8})-family$/.exec(entry.name);
    if (!entry.isDirectory() || !m) continue;
    const file = join(venuesRoot, entry.name, FAMILY_TOUCH_RESOLVER_FILE);
    if (existsSync(file)) out.push({ selector: `0x${m[1]}`, file });
  }
  return out.sort((a, b) => a.selector.localeCompare(b.selector));
}

export async function discoverFamilyTouchResolvers(venuesRoot = DEFAULT_SELECTOR_NATIVE_ROOT): Promise<DiscoveredFamilyTouchResolver[]> {
  const out: DiscoveredFamilyTouchResolver[] = [];
  for (const { selector, file } of listFamilyTouchResolverFiles(venuesRoot)) {
    const mod = (await import(pathToFileURL(file).href)) as { resolveFamilyTouchDependencies?: unknown };
    if (typeof mod.resolveFamilyTouchDependencies !== "function") {
      throw new Error(`${file} must export resolveFamilyTouchDependencies(input)`);
    }
    out.push({
      selector,
      file,
      sourceSha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
      resolve: mod.resolveFamilyTouchDependencies as FamilyTouchResolver,
    });
  }
  return out;
}

/** JSON-RPC `debug_traceCall` (callTracer) pinned to one block hash, retrying infrastructure errors only. */
export function createPinnedRpcTraceCall(rpcUrl: string, blockHash: string, maxAttempts = 4): FamilyTouchTraceCall {
  let id = 1;
  return async (to, data, from, options) => {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(rpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: id++,
            method: "debug_traceCall",
            params: [
              { from, to, data, ...(options?.gas ? { gas: options.gas } : {}) },
              blockHash,
              { tracer: "callTracer", ...(options?.stateOverrides ? { stateOverrides: options.stateOverrides } : {}) },
            ],
          }),
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) throw new Error(`family touch trace HTTP ${res.status}`);
        const body = (await res.json()) as { result?: unknown; error?: { code?: number; message?: string } };
        if (body.error) throw Object.assign(new Error(String(body.error.message ?? "rpc error")), { code: body.error.code });
        return body.result;
      } catch (err) {
        lastErr = err;
        const cat = classifyRpcError(err);
        if (cat !== "quota" && cat !== "transient" && cat !== "deadline") throw err;
        await new Promise((r) => setTimeout(r, 300 * 2 ** (attempt - 1)));
      }
    }
    throw lastErr;
  };
}

const CACHE_FORMAT = "family-touch-resolutions/v1";

/**
 * Runs every discovered family resolver over its own family's edges and returns merged touches.
 * Cached per (anchor block hash, resolver sources, edge keys) so reruns cost zero RPC.
 */
export async function runFamilyTouchResolvers(input: {
  readonly edges: readonly FamilyTouchResolverEdge[];
  readonly anchorBlockHash: string;
  readonly traceCall: FamilyTouchTraceCall;
  readonly cacheDir: string;
  readonly venuesRoot?: string;
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
  readonly log?: (msg: string) => void;
}): Promise<ReadonlyMap<string, readonly SqlExtraPoolTouch[]>> {
  const resolvers = await discoverFamilyTouchResolvers(input.venuesRoot);
  const merged = new Map<string, readonly SqlExtraPoolTouch[]>();
  if (resolvers.length === 0) return merged;
  mkdirSync(input.cacheDir, { recursive: true });
  for (const r of resolvers) {
    const famEdges = input.edges.filter((e) => e.selector.toLowerCase() === r.selector);
    if (famEdges.length === 0) continue;
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({
        v: 1,
        anchorBlockHash: input.anchorBlockHash.toLowerCase(),
        resolver: r.sourceSha256,
        edges: famEdges.map((e) => e.candidateInstanceKey).sort(),
      }))
      .digest("hex");
    const cachePath = join(input.cacheDir, `family-touch-resolutions-${r.selector.slice(2)}.json`);
    let byEdge: Record<string, SqlExtraPoolTouch[]> | undefined;
    if (existsSync(cachePath)) {
      try {
        const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as { format?: string; fingerprint?: string; byEdge?: Record<string, SqlExtraPoolTouch[]> };
        if (parsed.format === CACHE_FORMAT && parsed.fingerprint === fingerprint && parsed.byEdge) byEdge = parsed.byEdge;
      } catch {
        // Recompute on corrupt cache.
      }
    }
    if (!byEdge) {
      const t0 = Date.now();
      const resolved = await r.resolve({
        edges: famEdges,
        traceCall: input.traceCall,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.concurrency ? { concurrency: input.concurrency } : {}),
      });
      byEdge = Object.fromEntries([...resolved.entries()].map(([k, v]) => [k, [...v]]));
      const tmp = `${cachePath}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify({ format: CACHE_FORMAT, fingerprint, byEdge }));
      renameSync(tmp, cachePath);
      input.log?.(`[accept/gate4] family touch resolver ${r.selector}: ${Object.keys(byEdge).length}/${famEdges.length} edge(s) resolved in ${Date.now() - t0}ms`);
    }
    for (const [k, v] of Object.entries(byEdge)) merged.set(k, Object.freeze(v.map((t) => Object.freeze(t))));
  }
  return merged;
}
