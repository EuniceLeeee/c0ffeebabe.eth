import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { getAddress, keccak256 } from "ethers";
import { loadBotVmRuntimeCode } from "../shared/executor/botvm-executor.js";
import { loadLiveSqlTables } from "./sql-live-tables.js";
import { buildSqlEdgeLiveProducer, sqlSelectorModules } from "./sql-edge-live-producer.js";
import {
  resolveSqlOracleTouchDependencies,
  resolveUniswapV4CustomHookTouchDependencies,
} from "./sql-oracle-touch-dependencies.js";
import type { SqlExtraPoolTouch } from "./strict-production-runtime-session.js";
import { prepareSqlSourceStartupInputs } from "./sql-startup-price-input.js";
import type { SelectorOracleTouchDeclaration } from "./venues/selector-native-definition.js";
import { createSqlSelectedAuthority } from "./sql-live-selected-authority.js";
import { PinnedRethQuoteBackend } from "./pinned-reth-quote-backend.js";
import type { RethTransportScheduler } from "./reth-transport-scheduler.js";

type ExecutionIdentity = { executor: string; transactionOrigin: string };
type IntakeProvider = { send(method: string, params: unknown[]): Promise<unknown> };

export interface ContainedReadyPackagePaths {
  readonly readyRoot: string;
  readonly inputPath: string;
  readonly manifestPath: string;
  readonly edgeFilePath: string;
  readonly fundingPath: string;
}

/**
 * Enforce that `sql-live-input.json` and every file referenced inside it
 * (`swaps.manifest`, `manifest.edgeFile`, `funding.path`) resolve strictly
 * inside the current environment's `ready/` root (both lexically and after
 * symlink resolution via `realpathSync`), never falling back to another environment.
 */
export function assertReadyInputContainedInRoot(
  inputPath: string,
  readyRoot?: string,
): ContainedReadyPackagePaths {
  assert(typeof inputPath === "string" && inputPath.trim().length > 0, "missing Ready input path");
  const lexicalInput = resolve(inputPath);
  const lexicalRoot = resolve(
    readyRoot && readyRoot.trim().length > 0 ? readyRoot : dirname(lexicalInput),
  );
  assert(existsSync(lexicalRoot), `Ready root directory does not exist: ${lexicalRoot}`);
  const canonicalRoot = realpathSync(lexicalRoot);
  assert(statSync(canonicalRoot).isDirectory(), `Ready root is not a directory: ${lexicalRoot}`);

  const assertInside = (candidatePath: string, label: string): string => {
    const normalized = resolve(candidatePath);
    assert(
      normalized.startsWith(lexicalRoot + "/"),
      `Ready package ${label} escapes environment ready directory (${lexicalRoot}): ${candidatePath}`,
    );
    assert(existsSync(normalized), `Ready package ${label} does not exist: ${normalized}`);
    const real = realpathSync(normalized);
    assert(
      real.startsWith(canonicalRoot + "/"),
      `Ready package ${label} symlink escapes environment ready directory (${canonicalRoot}): ${candidatePath}`,
    );
    assert(statSync(real).isFile(), `Ready package ${label} is not a regular file: ${real}`);
    return real;
  };

  const realInput = assertInside(lexicalInput, "entry (sql-live-input.json)");
  const rawInput = JSON.parse(readFileSync(realInput, "utf8")) as Record<string, any>;
  const manifestRef = rawInput?.swaps?.manifest;
  const fundingRef = rawInput?.funding?.path;
  assert(
    typeof manifestRef === "string" && manifestRef.length > 0,
    "missing swaps.manifest in sql-live-input.json",
  );
  assert(
    typeof fundingRef === "string" && fundingRef.length > 0,
    "missing funding.path in sql-live-input.json",
  );

  const lexicalManifest = resolve(dirname(lexicalInput), manifestRef);
  const realManifest = assertInside(lexicalManifest, "swaps.manifest");
  const lexicalFunding = resolve(dirname(lexicalInput), fundingRef);
  const realFunding = assertInside(lexicalFunding, "funding.path");

  const rawManifest = JSON.parse(readFileSync(realManifest, "utf8")) as Record<string, any>;
  const edgeRef = rawManifest?.edgeFile;
  assert(
    typeof edgeRef === "string" && edgeRef.length > 0,
    "missing edgeFile in swap manifest",
  );
  const lexicalEdge = resolve(dirname(lexicalManifest), edgeRef);
  const realEdge = assertInside(lexicalEdge, "manifest.edgeFile");

  return Object.freeze({
    readyRoot: canonicalRoot,
    inputPath: realInput,
    manifestPath: realManifest,
    edgeFilePath: realEdge,
    fundingPath: realFunding,
  });
}

/** SQL supplies candidate topology. Pool identity is independently checked only
 * when forward pricing actually reaches a leg; each selector owns one template. */
export async function initializeSqlLiveProducer(input: {
  env: NodeJS.ProcessEnv; provider: IntakeProvider; executionIdentity: ExecutionIdentity;
  currentHead: number; expectedHeadHash: string; rpcUrl: string; scheduler?: RethTransportScheduler;
  signal: AbortSignal; configuredRuntimeCode?: string;
  /** Optional environment `ready/` root directory; defaults to `env.SEARCHER_READY_ROOT` or `dirname(SEARCHER_SQL_LIVE_INPUT_PATH)`. */
  readyRoot?: string;
  /** Non-submitting historical dry-run only: allow Ready discovery window cutoff after historical anchor while still verifying canonical cutoff & source hashes. */
  allowDiscoveryWindowAfterAnchor?: boolean;
  /** Non-submitting dry-run acceptance only: admit adapted candidate selectors regardless of static production activation. */
  admitCandidateSelectors?: boolean;
}) {
  const { env, provider, executionIdentity, signal, scheduler } = input;
  const path = env.SEARCHER_SQL_LIVE_INPUT_PATH, digest = env.SEARCHER_SQL_LIVE_INPUT_SHA256;
  assert(path && digest, "live requires SEARCHER_SQL_LIVE_INPUT_PATH and SEARCHER_SQL_LIVE_INPUT_SHA256 (swap and funding tables)");
  signal.throwIfAborted();
  assertReadyInputContainedInRoot(path, input.readyRoot ?? env.SEARCHER_READY_ROOT);
  const { manifest, edges, fundingAssets, fundingTableSha256 } = await loadLiveSqlTables(path, digest);
  assert(Number.isSafeInteger(input.currentHead) && input.currentHead >= 0, "invalid startup source");
  if (input.allowDiscoveryWindowAfterAnchor) {
    assert(
      env.SEARCHER_DRY_RUN === "1" && env.SEARCHER_BLOCKSCAN_SUBMIT !== "1" && env.SEARCHER_SUBMIT !== "1",
      "SQL future-window override is non-submitting dry-run only",
    );
  } else {
    assert(input.currentHead >= manifest.toBlock, "SQL discovery window is ahead of the startup source");
  }
  if (input.admitCandidateSelectors) {
    assert(
      env.SEARCHER_DRY_RUN === "1" && env.SEARCHER_BLOCKSCAN_SUBMIT !== "1" && env.SEARCHER_SUBMIT !== "1",
      "SQL candidate selector admission is non-submitting dry-run only",
    );
  }
  assert(/^0x[a-f0-9]{64}$/.test(input.expectedHeadHash), "invalid startup source hash");
  assert(scheduler && input.rpcUrl, "SQL input requires the shared production RPC transport");
  const source = Object.freeze({ number: input.currentHead, hash: input.expectedHeadHash, generation: input.currentHead });
  async function checkHeight(n: number, expected: string) {
    signal.throwIfAborted();
    const tag = "0x" + n.toString(16);
    const b = await provider.send("eth_getBlockByNumber", [tag, false]) as { number?: string; hash?: string } | null;
    assert(b?.number === tag && b.hash?.toLowerCase() === expected, "SQL discovery or runtime binding source is not canonical at " + n);
  }
  async function checkSources() {
    if (source.number === manifest.toBlock) assert.equal(source.hash, manifest.cutoffHash, "SQL discovery hash differs at startup source");
    else await checkHeight(manifest.toBlock, manifest.cutoffHash);
    await checkHeight(source.number, source.hash);
    signal.throwIfAborted();
  }
  assert.equal(await provider.send("eth_chainId", []), "0x1", "SQL input is for Ethereum mainnet");
  await checkSources();
  assert.notEqual(getAddress(executionIdentity.executor), getAddress(executionIdentity.transactionOrigin), "SQL execution actors must be distinct");
  if (input.configuredRuntimeCode !== undefined) {
    assert(env.SEARCHER_DRY_RUN === "1" && env.SEARCHER_BLOCKSCAN_SUBMIT !== "1" && env.SEARCHER_SUBMIT !== "1", "SQL executor override is dry-run only");
  }
  const expectedCode = loadBotVmRuntimeCode(executionIdentity.transactionOrigin).keccak256;
  const batchSize = 32, capacity = scheduler.snapshot().capacity;
  const backend = new PinnedRethQuoteBackend(input.rpcUrl, source.hash, {
    transportScheduler: scheduler, transportLane: "producer-bulk",
    maxBatchSize: batchSize, maxConcurrentBatches: capacity, retryRpcThrottle: true, allowSingleCallFallback: false, signal, scopeLabel: "SQL live binding",
  });
  const readCode = (to: string) => { signal.throwIfAborted(); return backend.getCode(to); };
  try {
    const code = input.configuredRuntimeCode ?? await readCode(executionIdentity.executor);
    assert(typeof code === "string" && code !== "0x" && keccak256(code) === expectedCode, "SQL executor runtime differs from its owner-bound executable");
    const { trials, markets, materialized, unavailable } = await prepareSqlSourceStartupInputs({
      edges, source, ...executionIdentity, signal, concurrency: capacity * batchSize,
      ...(input.admitCandidateSelectors ? { admitCandidateSelectors: true } : {}),
      report: counts => console.log("[searcher/sql-source-index] " + JSON.stringify({
        sourceBlock: source.number, rows: edges.length,
        processed: counts.processed, candidateDirections: counts.locallyEncodable, unavailable: counts.unavailable, identityReads: 0,
      })),
    });
    await checkSources();
    const oracleDeclarations = new Map<string, SelectorOracleTouchDeclaration>();
    for (const [sel, mod] of sqlSelectorModules) {
      if (
        mod.definition.domain !== "funding" &&
        mod.definition.domain !== "credit" &&
        mod.definition.directState?.on.includes("oracle") &&
        mod.definition.oracleTouch
      ) {
        oracleDeclarations.set(sel.toLowerCase(), mod.definition.oracleTouch);
      }
    }
    const materializedKeys = new Set(materialized.map(m => m.sqlEdgeKey));
    const oracleTouchEdges = oracleDeclarations.size > 0
      ? edges.filter(
          e => oracleDeclarations.has(e.selector.toLowerCase()) &&
            (markets.has(e.candidateInstanceKey) || materializedKeys.has(e.candidateInstanceKey)),
        )
      : [];
    const oracleExtraPoolTouches = oracleTouchEdges.length > 0
      ? await resolveSqlOracleTouchDependencies({
          edges: oracleTouchEdges,
          declarationsBySelector: oracleDeclarations,
          call: (to, data) => { signal.throwIfAborted(); return backend.call({ to, data }); },
          traceCall: (to, data, from) => {
            signal.throwIfAborted();
            return provider.send("debug_traceCall", [
              { ...(from ? { from } : {}), to, data },
              source.hash,
              { tracer: "callTracer" },
            ]);
          },
          signal,
        })
      : undefined;
    const activeV4Edges = edges.filter(
      e => e.selector.toLowerCase() === "0x48c89491" &&
        (markets.has(e.candidateInstanceKey) || materializedKeys.has(e.candidateInstanceKey)),
    );
    const v4HookExtraPoolTouches = activeV4Edges.length > 0
      ? await resolveUniswapV4CustomHookTouchDependencies({
          edges: activeV4Edges,
          traceCall: (to, data, from, options) => {
            signal.throwIfAborted();
            return provider.send("debug_traceCall", [
              { from, to, data, ...(options?.gas ? { gas: options.gas } : {}) },
              source.hash,
              {
                tracer: "callTracer",
                ...(options?.stateOverrides ? { stateOverrides: options.stateOverrides } : {}),
              },
            ]);
          },
          signal,
        })
      : undefined;
    let sqlExtraPoolTouches: Map<string, readonly SqlExtraPoolTouch[]> | undefined;
    if (oracleExtraPoolTouches?.size || v4HookExtraPoolTouches?.size) {
      sqlExtraPoolTouches = new Map<string, readonly SqlExtraPoolTouch[]>();
      for (const [k, v] of oracleExtraPoolTouches ?? []) sqlExtraPoolTouches.set(k, v);
      for (const [k, v] of v4HookExtraPoolTouches ?? []) {
        const prior = sqlExtraPoolTouches.get(k);
        sqlExtraPoolTouches.set(k, prior ? Object.freeze([...prior, ...v]) : v);
      }
    }
    if (oracleTouchEdges.length > 0) {
      let totalExtraTouches = 0;
      for (const list of oracleExtraPoolTouches?.values() ?? []) totalExtraTouches += list.length;
      const activeSelectors = [...new Set(oracleTouchEdges.map(e => e.selector.toLowerCase()))].sort();
      console.log("[searcher/sql-oracle-touch-bindings] " + JSON.stringify({
        sourceBlock: source.number,
        selectors: activeSelectors,
        edges: oracleTouchEdges.length,
        boundEdges: oracleExtraPoolTouches?.size ?? 0,
        totalExtraTouches,
      }));
    }
    if (v4HookExtraPoolTouches?.size) {
      let totalHookTouches = 0;
      for (const list of v4HookExtraPoolTouches.values()) totalHookTouches += list.length;
      console.log("[searcher/sql-v4-hook-touch-bindings] " + JSON.stringify({
        sourceBlock: source.number,
        boundEdges: v4HookExtraPoolTouches.size,
        totalExtraTouches: totalHookTouches,
      }));
    }
    const producer = buildSqlEdgeLiveProducer({
      source, edges, swapTableSha256: manifest.edgeSha256, fundingAssets, fundingTableSha256,
      currentHead: source.number, materialized, unavailable, trialMarkets: markets,
      ...(sqlExtraPoolTouches?.size ? { sqlExtraPoolTouches } : {}),
      ...(input.admitCandidateSelectors ? { admitCandidateSelectors: true } : {}),
    });
    const selectedAuthority = createSqlSelectedAuthority({
      edges, swapTableSha256: manifest.edgeSha256, fundingAssets, fundingTableSha256,
      executionIdentity, rpcUrl: input.rpcUrl, scheduler, signal, candidateMarkets: markets,
      ...(input.admitCandidateSelectors ? { admitCandidateSelectors: true } : {}),
    });
    const keysByReason = new Map<string, string[]>();
    for (const { sqlEdgeKey, reason } of unavailable) {
      const keys = keysByReason.get(reason) ?? []; keys.push(sqlEdgeKey); keysByReason.set(reason, keys);
    }
    for (const [reason, keys] of keysByReason) for (let i = 0; i < keys.length; i += 32) {
      console.log("[searcher/sql-leg-disposition] " + JSON.stringify({ sourceBlock: source.number, reason, sqlEdgeKeys: keys.slice(i, i + 32) }));
    }
    console.log("[searcher/sql-startup-intake] " + JSON.stringify({
      sourceBlock: source.number, rows: edges.length,
      sourceBound: materialized.length, candidateDirections: markets.size, unavailable: unavailable.length,
      identityMode: "source-lazy-on-quote",
    }));
    const directStateFundingHolders = new Set<string>();
    for (const entry of fundingAssets) {
      const selector = entry.binding?.selector?.toLowerCase();
      if (!selector) continue;
      const mod = sqlSelectorModules.get(selector);
      const directState = mod && mod.definition.domain === "funding" ? mod.definition.funding.directState : undefined;
      if (directState?.watch === "pool-touch" && directState.pool === "$provider" && entry.binding?.provider) {
        directStateFundingHolders.add(getAddress(entry.binding.provider).toLowerCase());
      }
    }
    return {
      ...producer,
      unavailable,
      trials,
      selectedAuthority,
      directStateFundingHolders: directStateFundingHolders as ReadonlySet<string>,
      inputSummary: Object.freeze({
        rows: edges.length,
        boundDirections: materialized.length,
        trialDirections: markets.size,
        unavailableDirections: unavailable.length,
        identityReads: 0,
        privateRecipes: 0,
        fundingOffers: fundingAssets.length,
      }),
    };
  } finally { await backend.closeAndDrain(); }
}
