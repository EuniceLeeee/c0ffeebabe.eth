/**
 * V3 wiring counterexamples: each guard must stay green on the real wiring and turn red
 * when the protected wiring is deliberately broken.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  PRODUCTION_STARTUP_PIPELINE_SETTINGS,
  PRODUCTION_STARTUP_REVERT_FILTER,
  STARTUP_REVERT_FILTER_PURPOSE_EXEMPTIONS,
  buildSealedLiveSettings,
  resolveStartupRevertFilterDefault,
} from "../production-startup-package.mjs";
import { LIVE_STARTUP_REVERT_FILTER_DEFAULT, resolveLiveStartupRevertFilter } from "../live-sql-pricing-admission.js";
import { resolveAcceptanceStartupRevertFilter } from "./protocol-acceptance-test.js";
import { startupRevertFilterOwnerViolations } from "./execution-boundary.js";

test("V3-1 startup revert filter: Live, sealed release and acceptance share one default", () => {
  const live = PRODUCTION_STARTUP_REVERT_FILTER === "1";
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER, PRODUCTION_STARTUP_REVERT_FILTER);
  assert.equal(buildSealedLiveSettings().SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER, PRODUCTION_STARTUP_REVERT_FILTER);
  assert.equal(LIVE_STARTUP_REVERT_FILTER_DEFAULT, live);
  assert.equal(resolveLiveStartupRevertFilter({}), live);
  assert.equal(resolveAcceptanceStartupRevertFilter({}), live);
  assert.equal(resolveStartupRevertFilterDefault("live"), PRODUCTION_STARTUP_REVERT_FILTER);
  assert.equal(resolveStartupRevertFilterDefault("acceptance"), PRODUCTION_STARTUP_REVERT_FILTER);
  // Live and acceptance can never be declared as purpose exemptions.
  assert.equal(Object.hasOwn(STARTUP_REVERT_FILTER_PURPOSE_EXEMPTIONS, "live"), false);
  assert.equal(Object.hasOwn(STARTUP_REVERT_FILTER_PURPOSE_EXEMPTIONS, "acceptance"), false);
  for (const [purpose, exemption] of Object.entries(STARTUP_REVERT_FILTER_PURPOSE_EXEMPTIONS)) {
    assert.ok(exemption.rationale.length > 20, `exemption ${purpose} needs a rationale`);
  }
  assert.throws(() => resolveStartupRevertFilterDefault("bogus" as never), /unknown startup revert filter purpose/);
});

test("V3-1 counterexample: an entry that re-declares its own startup filter default is rejected", () => {
  const good = [
    { relFromRepo: "listener/src/searcher/production-startup-package.mjs", text: 'SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: "0",' },
    { relFromRepo: "scripts/ensure-release-protocol-acceptance.mjs", text: "env.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER ?? resolveStartupRevertFilterDefault('acceptance')" },
    { relFromRepo: "listener/src/searcher/test/some-unit.test.ts", text: 'SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: "0",' },
  ];
  assert.deepEqual(startupRevertFilterOwnerViolations(good), []);
  const broken = [
    { relFromRepo: "scripts/ensure-release-protocol-acceptance.mjs", text: "env.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER ?? '1'" },
    { relFromRepo: "scripts/bounded-live-launcher.mjs", text: "SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: '1'," },
    { relFromRepo: "listener/src/searcher/live-dryrun-replay-cli.ts", text: 'startupRevertFilter: "0",' },
    { relFromRepo: "listener/src/searcher/live-sql-pricing-admission.ts", text: "export const LIVE_STARTUP_REVERT_FILTER_DEFAULT = true;" },
    // The acceptance CLI lives under src/searcher/test/ but is a real entrypoint, not a unit test.
    { relFromRepo: "listener/src/searcher/test/protocol-acceptance-cli.ts", text: 'process.env.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER ??= "1";' },
  ];
  const violations = startupRevertFilterOwnerViolations(broken);
  assert.equal(violations.length, broken.length, violations.join("\n"));
});

test("V3-2 rpc error classifier: Reth halts, reverts and infra errors share one classification", async () => {
  const { classifyRpcError, isRethEvmHaltError, isRethExecutionFailure } = await import(
    "../../shared/rpc/execution-error-classifier.js"
  );
  assert.equal(isRethEvmHaltError({ code: -32003, message: "EVM error: InvalidFEOpcode" }), true);
  assert.equal(isRethEvmHaltError({ code: -32000, message: "EVM error: OutOfGas" }), true);
  assert.equal(isRethEvmHaltError({ code: -32003, message: "EVM error: InvalidFEOpcode", cause: new Error("x") }), false);
  assert.equal(isRethEvmHaltError({ code: -32003, message: "EVM error: InvalidFEOpcode", status: 502 }), false);
  assert.equal(isRethExecutionFailure({ code: -32000, message: "execution reverted: STF" }), true);
  assert.equal(classifyRpcError({ code: -32003, message: "EVM error: InvalidFEOpcode" }), "evm-revert");
  assert.equal(classifyRpcError({ code: "CALL_EXCEPTION", message: "call revert exception" }), "evm-revert");
  assert.equal(classifyRpcError({ error: { code: 3, message: "execution reverted" } }), "evm-revert");
  assert.equal(classifyRpcError(new Error("HTTP 429: Monthly capacity limit exceeded")), "quota");
  assert.equal(classifyRpcError(new Error("header not found")), "transient");
  assert.equal(classifyRpcError(new Error("socket hang up")), "transient");
  assert.equal(classifyRpcError(new Error("Block gas limit exceeded")), "transient");
  assert.equal(classifyRpcError(new Error("revm-sim request deadline timed out")), "deadline");
  // The category never echoes secrets from the raw message.
  const secret = "https://user:sk_live_123@rpc.example/abcdef";
  assert.ok(!classifyRpcError(new Error(`request to ${secret} failed: socket hang up`)).includes("sk_live"));
});

test("V3-2 prefix replay: block gas limit covers declared prefix gas limits", async () => {
  const { buildPrefixReplayBlockOverrides, isInfrastructureReplayError } = await import("../simulator/prefix-replay.js");
  // Real witness 0x3c9d205b...: declared prefix gas 107,672,592 > block gas limit 60,000,000.
  const prefixCalls = [{ gas: `0x${(107_672_592n).toString(16)}` }];
  const o = buildPrefixReplayBlockOverrides({
    blockNumber: 26654016,
    blockTimestamp: 1_800_000_000,
    baseFeePerGasHex: "0x1",
    blockGasLimitHex: `0x${(60_000_000n).toString(16)}`,
    feeRecipient: "0x0000000000000000000000000000000000000001",
    prefixCalls,
    extraCallGas: 300_000n,
  });
  assert.ok(BigInt(o.gasLimit) >= 107_672_592n + 300_000n, `gasLimit ${BigInt(o.gasLimit)} too small`);
  assert.equal(o.number, `0x${(26654016).toString(16)}`);
  assert.equal(o.feeRecipient, "0x0000000000000000000000000000000000000001");
  // Small prefixes keep the real block gas limit.
  const small = buildPrefixReplayBlockOverrides({
    blockNumber: 1, blockTimestamp: 1, blockGasLimitHex: `0x${(60_000_000n).toString(16)}`,
    prefixCalls: [{ gas: "0x5208" }], extraCallGas: 300_000n,
  });
  assert.equal(BigInt(small.gasLimit), 60_000_000n);
  assert.equal(isInfrastructureReplayError(new Error("Block gas limit exceeded")), true);
  assert.equal(isInfrastructureReplayError(new Error("HTTP 429 Too Many Requests")), true);
  assert.equal(isInfrastructureReplayError(new Error("claim conservation mismatch")), false);
});

test("V3-2 counterexample: hand-rolled EVM error parsing or prefix overrides outside the owner are rejected", async () => {
  const { sharedCapabilityOwnerViolations } = await import("./execution-boundary.js");
  const ok = [
    { relFromRepo: "listener/src/shared/rpc/execution-error-classifier.ts", text: "/^EVM error:\\s+[A-Za-z]+$/" },
    { relFromRepo: "listener/src/searcher/simulator/prefix-replay.ts", text: "prefixGasSum + extra + 20_000_000n" },
    { relFromRepo: "listener/src/searcher/claim/claim-rule4-causal-replay.ts", text: "claimBlockTxToSimCall(tx); buildPrefixReplayBlockOverrides({})" },
  ];
  assert.deepEqual(sharedCapabilityOwnerViolations(ok), []);
  const broken = [
    { relFromRepo: "listener/src/searcher/sql-oracle-touch-dependencies.ts", text: "if (/^evm error:\\s+[a-z]+$/.test(msg)) return true;" },
    { relFromRepo: "listener/src/searcher/claim/claim-acceptance-gates.ts", text: "const prefixCalls = txs.map(blockTxToPrefixCall); const blockOverrides = { number, time };" },
    { relFromRepo: "listener/src/searcher/rule4-causal-precision-replay.ts", text: "const needed = prefixGasSum + calls * 16_777_216n + 20_000_000n;" },
  ];
  assert.equal(sharedCapabilityOwnerViolations(broken).length, broken.length);
});

test("V3-3 strict per-family Touch: family B never borrows family A's shared scoped singleton", async () => {
  const { resolveEdgeGroundTruthFromSubtrees, familiesDeclaringScopedContract } = await import("../parquet-edge-touch-bindings.js");
  const { familyTouchedScopeForSelector, productionLogScopeRegistry } = await import(
    "../venues/production-pool-log-scopes.js"
  );
  const familyB = "0x48c89491";
  const scopeB = familyTouchedScopeForSelector(familyB)!;
  assert.ok(scopeB, "expected compiled UniV4 family scope");
  const shared = [...productionLogScopeRegistry().knownScopedSingletons].find(
    (a) => !scopeB.knownScopedSingletons.has(a) && familiesDeclaringScopedContract(a).length > 0,
  );
  assert.ok(shared, "expected a shared singleton declared by another family only");
  const familyA = familiesDeclaringScopedContract(shared!)[0]!;
  const scopeA = familyTouchedScopeForSelector(familyA)!;

  const poolMgr = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const run = (selector: string, poolAddress: string, familyScope: typeof scopeB) =>
    resolveEdgeGroundTruthFromSubtrees({
      edge: {
        candidateInstanceKey: `edge-${selector}`,
        chainId: 1,
        selector,
        poolAddress,
        poolId: `0x${"ab".repeat(32)}`,
        poolNamespace: "contract-pool-id",
        tokenIn: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
        tokenOut: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
      } as never,
      subtrees: [
        {
          txHash: `0x${"11".repeat(32)}`,
          blockNumber: 26600000,
          txFrom: "0x0000000000000000000000000000000000000099",
          rootPath: "0",
          poolAddr: poolAddress,
          rootTo: poolAddress,
          rootSelector: "0xf3cd914c",
          rootInputHead: "0xf3cd914c",
          settledTokens: [],
          subtreeLogs: [{ address: shared!, topics: [`0x${"77".repeat(32)}`, `0x${"ab".repeat(32)}`], data: "0x" }],
          externalCalls: [{ kind: "staticcall", sender: poolAddress, target: shared!, sel: "0x12345678", inputHead: "0x12345678" }],
        },
      ] as never,
      externalContractFacts: new Map(),
      leafWriteFacts: new Map(),
      poolLogScopes: familyScope.poolLogScopes,
      scopedSingletonAddresses: new Set([shared!]),
      assetScopedAddresses: new Set(),
      familyScope,
    });

  // Family B (does not declare S): reported as undeclared, never bound, never mis-decoded.
  const outB = run(familyB, poolMgr, scopeB);
  assert.deepEqual([...(outB.fact.undeclaredSharedScopeTargets ?? [])], [shared]);
  assert.equal(outB.touches.some((t) => t.poolAddress === shared), false);
  assert.equal(outB.fact.dependencies.some((d) => d.touch.poolAddress === shared), false);

  // Family A (declares S): handled by its own scope, never reported as undeclared.
  const outA = run(familyA, `0x${"5a".repeat(20)}`, scopeA);
  assert.equal(outA.fact.undeclaredSharedScopeTargets, undefined);
});

test("V3-4 catch-up heartbeat is a progress line, never readiness metrics", async () => {
  const { startCatchupProgressHeartbeat } = await import("../runtime/orderflow-listener-lifecycle.js");
  const lines: string[] = [];
  let t = 1_000;
  const stop = startCatchupProgressHeartbeat({ log: (m) => lines.push(m), mode: "mev-blocker,servo", intervalMs: 5, now: () => t });
  t = 16_000;
  await new Promise((r) => setTimeout(r, 20));
  stop();
  const n = lines.length;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(lines.length, n, "stop() must clear the heartbeat timer");
  assert.ok(n >= 2);
  for (const l of lines) {
    assert.ok(l.startsWith("progress {"), l);
    assert.ok(!l.startsWith("metrics"), l);
    const p = JSON.parse(l.slice("progress ".length));
    assert.equal(p.phase, "waiting-for-catchup");
    assert.equal(p.mode, "mev-blocker,servo");
  }
});

test("V3-4 SERVO collector: a remote that never completes the WS handshake cannot hang listener start", async () => {
  const { ServoWsCollector } = await import("../orderflow/servo-source.js");
  const listeners = new Map<string, Array<(evt?: unknown) => void>>();
  let closed = 0;
  const stuck = {
    readyState: 0, // CONNECTING forever
    send() {},
    close() {
      closed++;
      (this as { readyState: number }).readyState = 3;
      for (const l of listeners.get("close") ?? []) l({ code: 1006 });
    },
    addEventListener(type: string, l: (evt?: unknown) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), l]);
    },
  };
  const collector = new ServoWsCollector({
    apiKey: "00000000-0000-0000-0000-000000000002",
    rpcTimeoutMs: 30,
    reconnectBaseMs: 60_000,
    webSocketFactory: () => stuck as never,
    onLog: () => {},
  });
  const started = Date.now();
  await assert.rejects(collector.start(), /handshake timeout/);
  assert.ok(Date.now() - started < 2_000, "start() must fail fast instead of hanging");
  assert.ok(closed >= 1, "stuck socket must be closed");
  await collector.stop();
});

test("V3-2 V4 pure JSON traceProbes executes through unified Touch pipeline (Acceptance & Ready 7200)", async () => {
  const { resolveVerifiedOfflineTraceProbeCalls } = await import("../sql-oracle-touch-dependencies.js");
  const { sqlSelectorModules } = await import("../sql-edge-live-producer.js");
  const { mkdtempSync, rmSync, readFileSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  // Selector directory is pure JSON (no legacy custom-hook-touch-verifier.ts or touch-dependency-resolver.ts).
  const v4Dir = new URL("../venues/selector-native/selector-48c89491-family/", import.meta.url);
  assert.equal(existsSync(new URL("custom-hook-touch-verifier.ts", v4Dir)), false);
  assert.equal(existsSync(new URL("touch-dependency-resolver.ts", v4Dir)), false);
  const v4Def = sqlSelectorModules.get("0x48c89491")!.definition;
  assert.ok((v4Def.touchedScopes?.traceProbes?.length ?? 0) >= 1, "V4 must declare pure JSON traceProbes");

  const pm = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const hook = "0x35fa67540000000000000000000000000000e888"; // BEFORE_SWAP_RETURNS_DELTA
  const underlying = "0x0000000000000000000000000000000000000901";
  const edge = (id: string, fee: string, tickSpacing: string, hookData = "0x") => ({
    candidateInstanceKey: id,
    selector: "0x48c89491",
    poolAddress: pm,
    tokenIn: "0x0000000000000000000000000000000000000801",
    tokenOut: "0x0000000000000000000000000000000000000802",
    hookData,
    executionParamEvidence: {
      consensus: "uniform" as const,
      recipes: [{
        programKey: "v4",
        observed: [
          { key: "descriptor.poolKey.currency0", value: "0x0000000000000000000000000000000000000801" },
          { key: "descriptor.poolKey.currency1", value: "0x0000000000000000000000000000000000000802" },
          { key: "descriptor.poolKey.fee", value: fee },
          { key: "descriptor.poolKey.tickSpacing", value: tickSpacing },
          { key: "descriptor.poolKey.hooks", value: hook },
        ],
      }],
    },
  }) as never;

  const origFetch = globalThis.fetch;
  let traces = 0;
  const dir = mkdtempSync(join(tmpdir(), "v3-trace-probes-"));
  const defs = new Map([["0x48c89491", v4Def]]);
  try {
    globalThis.fetch = (async (_url: unknown, init: any) => {
      const q = JSON.parse(init.body);
      traces++;
      return Response.json({
        id: q.id,
        jsonrpc: "2.0",
        result: { type: "CALL", from: pm, to: hook, calls: [{ type: "CALL", from: hook, to: underlying, input: "0x128acb08" }] },
      });
    }) as typeof fetch;
    // Dynamic-fee (0x800000) + tickSpacing 60 hook is covered bidirectionally.
    const out = await resolveVerifiedOfflineTraceProbeCalls({
      rpcUrl: "http://127.0.0.1:9",
      anchorBlock: 26656516,
      anchorBlockHash: `0x${"aa".repeat(32)}`,
      cacheDir: dir,
      edges: [edge("dyn-fee", String(0x800000), "60")],
      definitions: defs,
    });
    assert.equal(traces, 2, "bidirectional probe must trace both directions");
    assert.deepEqual(
      [...new Set((out.tracedCallsByEdge.get("dyn-fee") ?? []).map((c) => c.target))].sort(),
      [hook, underlying].sort(),
    );
    assert.equal(out.unverifiedEdgeKeys.size, 0);
    assert.equal(out.fromCache, false);

    // Warm cache rerun: zero additional RPC.
    const before = traces;
    const warm = await resolveVerifiedOfflineTraceProbeCalls({
      rpcUrl: "http://127.0.0.1:9",
      anchorBlock: 26656516,
      anchorBlockHash: `0x${"aa".repeat(32)}`,
      cacheDir: dir,
      edges: [edge("dyn-fee", String(0x800000), "60")],
      definitions: defs,
    });
    assert.equal(traces, before);
    assert.equal(warm.fromCache, true);

    // Changing hookData MUST invalidate the cache and re-probe!
    const changed = await resolveVerifiedOfflineTraceProbeCalls({
      rpcUrl: "http://127.0.0.1:9",
      anchorBlock: 26656516,
      anchorBlockHash: `0x${"aa".repeat(32)}`,
      cacheDir: dir,
      edges: [edge("dyn-fee", String(0x800000), "60", "0xdeadbeef")],
      definitions: defs,
    });
    assert.ok(traces > before, "hookData change must invalidate traceProbes cache");
    assert.equal(changed.fromCache, false);
  } finally {
    globalThis.fetch = origFetch;
    rmSync(dir, { recursive: true, force: true });
  }

  // Both Unified Acceptance and Ready 7200 invoke the unified Touch table pipeline (no bypass).
  const extractor = readFileSync(new URL("../parquet-edge-touch-bindings.ts", import.meta.url), "utf8");
  assert.match(extractor, /resolveVerifiedOfflineTraceProbeCalls/);
  assert.match(extractor, /probeExternalCalls: resolvedTraceProbeCallsByEdge\.get\(edge\.candidateInstanceKey\)/);
  const ready = readFileSync(new URL("../runtime/sql-ready-builder.ts", import.meta.url), "utf8");
  assert.match(ready, /extractParquetTouchBindingsAndFacts/);
});

test("V3-1b acceptance run env and release-pinned replay inherit the single startup filter owner", async () => {
  const { acceptanceStartupRevertFilterEnv } = await import("./protocol-acceptance-test.js");
  const pkg = await import("../production-startup-package.mjs");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  // Acceptance run env == production owner unless explicitly overridden.
  assert.equal(acceptanceStartupRevertFilterEnv({}), pkg.PRODUCTION_STARTUP_REVERT_FILTER);
  assert.equal(acceptanceStartupRevertFilterEnv({ SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: "0" }), "0");
  // The formal runEnv must call the helper (a reversed inline default would bypass it).
  const src = readFileSync(new URL("./protocol-acceptance-test.ts", import.meta.url), "utf8");
  assert.match(src, /SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: acceptanceStartupRevertFilterEnv\(process\.env\),/);

  // Release-pinned exact reproduction inherits the release value (0 and 1 fixtures), not the replay exemption.
  for (const releaseValue of ["0", "1"] as const) {
    const rel = mkdtempSync(join(tmpdir(), "v3-release-"));
    try {
      mkdirSync(join(rel, "acceptance"), { recursive: true });
      writeFileSync(join(rel, "acceptance", "activation.json"), JSON.stringify({
        activeSelectors: ["0x128acb08"],
        familyEnv: { SEARCHER_FAMILY_SELECTOR_128ACB08_ENABLED: "1" },
        discoveryToBlock: 100,
        discoveryHash: `0x${"ab".repeat(32)}`,
      }));
      writeFileSync(join(rel, "release.json"), JSON.stringify({ effectiveStartupRevertFilter: releaseValue }));
      const env: Record<string, string | undefined> = {};
      const act = pkg.applyReplayStartupEnvFromPackage({ env, releaseDir: rel, exactReproduction: true, venuesRoot: join(rel, "none") });
      assert.equal(act.pinnedFromReleaseActivation, true);
      assert.equal(env.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER, releaseValue, `pinned release value ${releaseValue}`);
      // An explicit caller override still wins.
      const env2: Record<string, string | undefined> = { SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: releaseValue === "1" ? "0" : "1" };
      pkg.applyReplayStartupEnvFromPackage({ env: env2, releaseDir: rel, exactReproduction: true, venuesRoot: join(rel, "none") });
      assert.equal(env2.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER, releaseValue === "1" ? "0" : "1");
    } finally {
      rmSync(rel, { recursive: true, force: true });
    }
  }
  // Pre-V3 release (no field): launcher forced "1".
  const old = mkdtempSync(join(tmpdir(), "v3-release-old-"));
  try {
    writeFileSync(join(old, "release.json"), JSON.stringify({ config: { SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: "0" } }));
    assert.equal(pkg.readSealedReleaseStartupRevertFilter(old), "1");
  } finally {
    rmSync(old, { recursive: true, force: true });
  }
});

test("V3-2b traceProbes cache never persists 429 infrastructure failures, SetDapiName invalidates bindings, and inner revert diagnostics are bounded", async () => {
  const { resolveVerifiedOfflineTraceProbeCalls } = await import("../sql-oracle-touch-dependencies.js");
  const { sqlSelectorModules } = await import("../sql-edge-live-producer.js");
  const { computeFamilyTouchedDigest, familyTouchedScopeForSelector, POOL_LOG_SCOPE_INVALIDATE_BINDINGS } = await import("../venues/production-pool-log-scopes.js");
  const { PoolLegRefreshIndex, observePoolLegRefresh } = await import("../pool-leg-refresh.js");
  const { verifyDynamicTouchBindingChecks } = await import("../parquet-edge-touch-bindings.js");
  const { extractBoundedInnerRevertDiagnostics } = await import("../blockscan-startup-execution-preflight.js");
  const { EventFragment } = await import("ethers");
  const { mkdtempSync, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  // (1) Changing traceProbes declaration changes computeFamilyTouchedDigest.
  const v4Def = sqlSelectorModules.get("0x48c89491")!.definition;
  const d1 = computeFamilyTouchedDigest(v4Def);
  const mutatedV4 = {
    ...v4Def,
    touchedScopes: {
      ...v4Def.touchedScopes!,
      traceProbes: v4Def.touchedScopes!.traceProbes!.map((p) => ({ ...p, maxDiscoveredTargets: 8 })),
    },
  };
  assert.notEqual(computeFamilyTouchedDigest(mutatedV4), d1, "changing traceProbes must invalidate touchedDigest");

  // (2) 429 infrastructure failure -> unverified, cache NOT written; recovery re-probes and succeeds.
  const pm = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const hook = "0x35fa67540000000000000000000000000000e888";
  const underlying = "0x0000000000000000000000000000000000000901";
  const edge = {
    candidateInstanceKey: "rl-edge",
    selector: "0x48c89491",
    poolAddress: pm,
    tokenIn: "0x0000000000000000000000000000000000000801",
    tokenOut: "0x0000000000000000000000000000000000000802",
    hookData: "0x",
    executionParamEvidence: { consensus: "uniform" as const, recipes: [{ programKey: "v4", observed: [
      { key: "descriptor.poolKey.currency0", value: "0x0000000000000000000000000000000000000801" },
      { key: "descriptor.poolKey.currency1", value: "0x0000000000000000000000000000000000000802" },
      { key: "descriptor.poolKey.fee", value: "3000" },
      { key: "descriptor.poolKey.tickSpacing", value: "60" },
      { key: "descriptor.poolKey.hooks", value: hook },
    ] }] },
  } as never;
  const origFetch = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), "v3-trace-cache-"));
  const defs = new Map([["0x48c89491", v4Def]]);
  try {
    globalThis.fetch = (async () => new Response(null, { status: 429 })) as typeof fetch;
    const r1 = await resolveVerifiedOfflineTraceProbeCalls({
      rpcUrl: "http://127.0.0.1:9",
      anchorBlock: 26656516,
      anchorBlockHash: `0x${"bb".repeat(32)}`,
      cacheDir: dir,
      edges: [edge],
      definitions: defs,
      maxRpcAttempts: 2,
      retryBaseDelayMs: 5,
    });
    assert.ok(r1.unverifiedEdgeKeys.has("rl-edge"));
    assert.equal(r1.tracedCallsByEdge.has("rl-edge"), false, "no hook-only result may be emitted as verified");
    assert.equal(existsSync(join(dir, "verified-trace-probe-facts.json")), false, "429 failure must not be cached");

    let traces = 0;
    globalThis.fetch = (async (_u: unknown, init: any) => {
      const q = JSON.parse(init.body);
      traces++;
      return Response.json({
        id: q.id,
        jsonrpc: "2.0",
        result: { type: "CALL", from: pm, to: hook, calls: [{ type: "CALL", from: hook, to: underlying, input: "0x128acb08" }] },
      });
    }) as typeof fetch;
    const r2 = await resolveVerifiedOfflineTraceProbeCalls({
      rpcUrl: "http://127.0.0.1:9",
      anchorBlock: 26656516,
      anchorBlockHash: `0x${"bb".repeat(32)}`,
      cacheDir: dir,
      edges: [edge],
      definitions: defs,
      maxRpcAttempts: 2,
      retryBaseDelayMs: 5,
    });
    assert.ok(traces >= 1, "recovery must re-probe");
    assert.ok((r2.tracedCallsByEdge.get("rl-edge") ?? []).some((c) => c.target === underlying));
    assert.equal(r2.unverifiedEdgeKeys.size, 0);
  } finally {
    globalThis.fetch = origFetch;
    rmSync(dir, { recursive: true, force: true });
  }

  // (3) API3 SetDapiName: immutable index invalidates affected manager legs without waking other managers,
  // and startup dynamic binding consistency check disables edges whose mapping changed.
  const api3 = "0x709944a48caf83535e43471680fda4905fb3920a";
  const otherMgr = "0x870ac11d48b15db9a138cf899d20f13f79ba00bc";
  const feedA = `0x${"aa".repeat(32)}`;
  const feedB = `0x${"bb".repeat(32)}`;
  const fam50d8 = familyTouchedScopeForSelector("0x50d8cd4b")!;
  const setDapiTopic = EventFragment.from(
    "event SetDapiName(bytes32 indexed dataFeedId, bytes32 indexed dapiName, address sender)",
  ).topicHash.toLowerCase();
  const rebindLog = { address: api3, topics: [setDapiTopic, feedB, `0x${"cc".repeat(32)}`], data: `0x${"00".repeat(32)}` };
  assert.deepEqual(fam50d8.poolLogScopes(rebindLog), [POOL_LOG_SCOPE_INVALIDATE_BINDINGS]);
  const idx = new PoolLegRefreshIndex([
    { poolAddress: api3, poolId: feedA, legId: "edge-api3", stateKey: "s-api3", activity: { on: ["pool-id-event"], assets: [] } },
    { poolAddress: otherMgr, poolId: feedA, legId: "edge-other", stateKey: "s-other", activity: { on: ["pool-id-event"], assets: [] } },
  ]);
  const rebindObs = observePoolLegRefresh(idx, { kind: "log", ...rebindLog }, fam50d8.poolLogScopes);
  assert.deepEqual(rebindObs.invalidatedLegIds, ["edge-api3"]);
  assert.deepEqual(rebindObs.invalidatedManagers, [api3]);
  assert.deepEqual(rebindObs.fallbackManagers, [], "invalidate-bindings must not trigger unscoped fallback");
  assert.deepEqual(rebindObs.legIds, [], "other manager legs remain unaffected");

  const checkMatch = await verifyDynamicTouchBindingChecks({
    bindingChecksByEdgeKey: new Map([
      ["edge-api3", [{ contract: api3, calldata: `0x472c22f1${"11".repeat(32)}`, expectedWord: feedA }]],
    ]),
    call: async () => feedA,
  });
  assert.equal(checkMatch.mismatchedEdgeKeys.size, 0);
  const checkRebound = await verifyDynamicTouchBindingChecks({
    bindingChecksByEdgeKey: new Map([
      ["edge-api3", [{ contract: api3, calldata: `0x472c22f1${"11".repeat(32)}`, expectedWord: feedA }]],
    ]),
    call: async () => feedB,
  });
  assert.deepEqual([...checkRebound.mismatchedEdgeKeys], ["edge-api3"]);

  // (4) Bounded inner revert diagnostics: present, empty, and unattributed.
  const present = extractBoundedInnerRevertDiagnostics(`0x08c379a0${"ab".repeat(200)}`);
  assert.equal(present.innerRevertAttributed, true);
  assert.equal(present.innerRevertByteLength, 204);
  assert.equal(present.innerRevertSelector, "0x08c379a0");
  assert.equal(present.innerRevertPrefix?.length, 138);
  const empty = extractBoundedInnerRevertDiagnostics("0x");
  assert.equal(empty.innerRevertAttributed, true);
  assert.equal(empty.innerRevertByteLength, 0);
  assert.equal(empty.innerRevertSelector, null);
  assert.equal(empty.innerRevertPrefix, "0x");
  const unattr = extractBoundedInnerRevertDiagnostics(undefined);
  assert.equal(unattr.innerRevertAttributed, false);
  assert.equal(unattr.innerRevertByteLength, null);
  assert.equal(unattr.innerRevertSelector, null);
  assert.equal(unattr.innerRevertPrefix, null);
});

test("V3-3b P0-1 Touch mutation boundary: unmined Backrun rebind simulation never poisons Live global invalidation state; only canonical blocks commit", async () => {
  const { EventFragment } = await import("ethers");
  const { buildSqlPoolLegResolverFromActivity } = await import("../sql-pool-leg-resolver.js");
  const { familyTouchedScopeForSelector } = await import("../venues/production-pool-log-scopes.js");
  const { classifyVictimLogs } = await import("../backrun/victim-touch.js");
  const { readBlockTouchedStateKeys } = await import("../blockscan-touched-state.js");

  const api3 = "0x709944a48caf83535e43471680fda4905fb3920a";
  const poolNormal = "0x1111111111111111111111111111111111111111";
  const feedA = `0x${"aa".repeat(32)}`;
  const feedB = `0x${"bb".repeat(32)}`;
  const blockHash = `0x${"44".repeat(32)}`;
  const parentHash = `0x${"33".repeat(32)}`;
  const txHash = `0x${"55".repeat(32)}`;
  const setDapiTopic = EventFragment.from(
    "event SetDapiName(bytes32 indexed dataFeedId, bytes32 indexed dapiName, address sender)",
  ).topicHash.toLowerCase();
  const updateTopic = `0x${"99".repeat(32)}`;

  const fam50d8 = familyTouchedScopeForSelector("0x50d8cd4b")!;
  const globalInvalidated = new Set<string>();
  const { resolver } = buildSqlPoolLegResolverFromActivity({
    edges: [
      {
        candidateInstanceKey: "edge-morpho-api3",
        selector: "0x50d8cd4b",
        poolAddress: poolNormal,
        poolId: null,
        tokenIn: "0x0000000000000000000000000000000000000001",
        tokenOut: "0x0000000000000000000000000000000000000002",
      } as never,
    ],
    primaryPoolActivity: new Map([
      ["edge-morpho-api3", { on: ["log-emitter"], assets: [] }],
    ]),
    extraPoolTouches: new Map([
      ["edge-morpho-api3", [{ poolAddress: api3, poolId: feedA, activity: { on: ["pool-id-event"], assets: [] } }]],
    ]),
    poolLogScopes: fam50d8.poolLogScopes,
    familyPoolLogScopes: new Map([["0x50d8cd4b", fam50d8.poolLogScopes]]),
    onInvalidateLegs: (ids) => {
      for (const id of ids) globalInvalidated.add(id);
    },
  });

  // 1) Normal Backrun victim simulation: no global invalidation, edge remains routable.
  const normalImpact = classifyVictimLogs({
    resolver,
    source: { number: 100, hash: parentHash },
    logs: [{ address: poolNormal, topics: [updateTopic], data: "0x" }],
    isRoutable: () => true,
  });
  assert.deepEqual(normalImpact.triggeredEdgeIds, ["edge-morpho-api3"]);
  assert.equal(normalImpact.invalidatedEdgeIds, undefined);
  assert.equal(globalInvalidated.size, 0, "normal tx must not invalidate global state");

  // 2) Simulated unmined rebind tx in Backrun: affects ONLY this evaluation, NEVER commits global invalidation!
  const simRebindImpact = classifyVictimLogs({
    resolver,
    source: { number: 100, hash: parentHash },
    logs: [
      { address: api3, topics: [setDapiTopic, feedB, `0x${"cc".repeat(32)}`], data: `0x${"00".repeat(32)}` },
      { address: poolNormal, topics: [updateTopic], data: "0x" },
    ],
    isRoutable: () => true,
  });
  assert.deepEqual(simRebindImpact.invalidatedEdgeIds, ["edge-morpho-api3"], "this evaluation marks affected edge invalidated");
  assert.deepEqual(simRebindImpact.triggeredEdgeIds, [], "invalidated edge excluded from this evaluation's triggered set");
  assert.equal(globalInvalidated.size, 0, "unmined Backrun simulation MUST NOT mutate Live global invalidation state");

  // 2b) Next Backrun victim tx sees clean global state and routes normally.
  const nextNormalImpact = classifyVictimLogs({
    resolver,
    source: { number: 100, hash: parentHash },
    logs: [{ address: poolNormal, topics: [updateTopic], data: "0x" }],
    isRoutable: () => true,
  });
  assert.deepEqual(nextNormalImpact.triggeredEdgeIds, ["edge-morpho-api3"]);
  assert.equal(globalInvalidated.size, 0, "next tx after unmined simulation must still have clean global state");

  // 3) Real mined canonical block containing SetDapiName commits global invalidation via fetchBlockTouchedStateKeys.
  const fakeProvider = {
    async getLogs() {
      return [
        {
          address: api3,
          topics: [setDapiTopic, feedB, `0x${"cc".repeat(32)}`],
          data: `0x${"00".repeat(32)}`,
          blockHash,
          transactionHash: txHash,
          removed: false,
        },
      ];
    },
    async send(method: string) {
      throw new Error(`unexpected RPC ${method}`);
    },
  };
  await readBlockTouchedStateKeys(
    fakeProvider as never,
    101,
    "0x000000000004444c5dc75cb358380d2e3de08a90",
    {
      hash: blockHash,
      parentHash,
      transactionHashes: [txHash],
      passiveTouchedAddresses: [],
    },
    undefined,
    resolver,
    { mode: "logs" },
  );
  assert.equal(globalInvalidated.has("edge-morpho-api3"), true, "mined canonical block MUST commit global invalidation");
});
