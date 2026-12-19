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

test("V3-2 V4 hook verifier is actually invoked through the family resolver extension point", async () => {
  const { discoverFamilyTouchResolvers, listFamilyTouchResolverFiles, runFamilyTouchResolvers } = await import(
    "../venues/family-touch-resolvers.js"
  );
  const { mkdtempSync, rmSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  // Discovery is a directory scan: UniV4 is found without central code naming it.
  assert.ok(listFamilyTouchResolverFiles().some((r) => r.selector === "0x48c89491"));
  const resolvers = await discoverFamilyTouchResolvers();
  const v4 = resolvers.find((r) => r.selector === "0x48c89491");
  assert.ok(v4, "UniV4 family resolver must be discovered");

  const pm = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const hook = "0x35fa67540000000000000000000000000000e888"; // BEFORE_SWAP_RETURNS_DELTA
  const underlying = "0x0000000000000000000000000000000000000901";
  const edge = (id: string, fee: string, tickSpacing: string) => ({
    candidateInstanceKey: id,
    selector: "0x48c89491",
    poolAddress: pm,
    tokenIn: "0x0000000000000000000000000000000000000801",
    tokenOut: "0x0000000000000000000000000000000000000802",
    hookData: "0x",
    executionParamEvidence: {
      consensus: "uniform",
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
  let traces = 0;
  const traceCall = async () => {
    traces++;
    return { type: "CALL", calls: [{ type: "CALL", to: underlying, input: "0x128acb08" }] };
  };
  const dir = mkdtempSync(join(tmpdir(), "v3-family-resolver-"));
  try {
    // Dynamic-fee (0x800000) + tickSpacing 60 hook is covered (previously filtered out).
    const out = await runFamilyTouchResolvers({
      edges: [edge("dyn-fee", String(0x800000), "60")],
      anchorBlockHash: `0x${"aa".repeat(32)}`,
      traceCall,
      cacheDir: dir,
    });
    assert.ok(traces >= 1, "the verifier must actually trace (not merely be imported)");
    assert.deepEqual((out.get("dyn-fee") ?? []).map((t) => t.poolAddress).sort(), [hook, underlying].sort());
    // Cached rerun: zero additional RPC.
    const before = traces;
    await runFamilyTouchResolvers({ edges: [edge("dyn-fee", String(0x800000), "60")], anchorBlockHash: `0x${"aa".repeat(32)}`, traceCall, cacheDir: dir });
    assert.equal(traces, before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // The family resolver must call (not just import) the verifier.
  const src = readFileSync(v4!.file, "utf8");
  assert.match(src, /resolveUniswapV4CustomHookTouchDependencies\(/);
  // The formal Gate 4 entry runs the resolvers and feeds the Touch table (Live input).
  const acceptance = readFileSync(new URL("./protocol-acceptance-test.ts", import.meta.url), "utf8");
  assert.match(acceptance, /await runFamilyTouchResolvers\(/);
  assert.match(acceptance, /familyResolvedTouchesByEdge \? \{ familyResolvedTouchesByEdge \}/);
  const extractor = readFileSync(new URL("../parquet-edge-touch-bindings.ts", import.meta.url), "utf8");
  assert.match(extractor, /options\.familyResolvedTouchesByEdge\?\.get\(edge\.candidateInstanceKey\)/);
});
