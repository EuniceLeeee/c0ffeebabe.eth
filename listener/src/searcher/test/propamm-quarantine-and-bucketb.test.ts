import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ethers, FunctionFragment, Interface, JsonRpcProvider } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { buildExecuteCalldata, loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import {
  normalizeSelectorNativeExecutionDefinition,
  selectorNativeFamilyId,
} from "../venues/selector-native-definition.js";
import { resolveSqlOracleTouchDependencies } from "../sql-oracle-touch-dependencies.js";
import { writeTouchBindingsTableAtomic } from "../parquet-edge-touch-bindings.js";
import { sealSqlLiveInput } from "../sql-live-input-cli.js";
import { initializeSqlLiveProducer } from "../sql-live-intake.js";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import {
  buildSqlPoolLegResolver,
  buildStateStreamStandbyEdgesByPoolAddress,
  isStateStreamStandbyEligibleEdge,
} from "../sql-pool-leg-resolver.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import { selectorFundingInstanceKey } from "../venues/selector-native-funding-definition.js";
import { selectorAssetOfferKey } from "../venues/selector-execution-keys.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { isEnabledSqlExecutionLeg } from "../sql-execution-selectors.js";
import { assertSqlSourcePricePublication } from "../sql-selector-startup-check.js";
import { guardSqlSelectedAuthority } from "../sql-live-selected-authority.js";
import { createBlockScanPriceRuntime, resolveBlockScanCoreConfig } from "../main.js";
import { createBlockScanStartupExecutionPreflight } from "../blockscan-startup-execution-preflight.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import type { StartupNodeInvocation, StartupNodeSimulation } from "../blockscan-startup-node-simulation.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import { BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { BackrunBlockHeader, BackrunPendingTxEvent } from "../backrun/types.js";
import {
  filterBucketBOverlaysForVictimSource,
  isCompliantMultiBuilderPammStream,
  selectShortProtectedR3aCycles,
  VictimOverlayEvaluator,
  type BackrunEvaluatedWave,
  type PublicPammOverlaySnapshotView,
} from "../backrun/victim-evaluator.js";
import {
  DEFAULT_STATE_STREAM_BUILDER_NAMES,
  DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES,
  resolveStateStreamBuilderNames,
  shapeBuilderBundleWirePayload,
} from "../../submitter.js";
import {
  resolveConfiguredBuilderEndpoints,
  resolveStreamBuilderEndpoints,
} from "../execution/builder-bundle-channel.js";
import {
  loadSqlImmutableTopologyCache,
  prepareSqlSourceStartupInputs,
} from "../sql-startup-price-input.js";
import { collectCandidateImmutableTopologyCalls } from "../venues/declarative-immutable-topology.js";
import { BackrunRouteCompilerImpl } from "../backrun/backrun-route-compiler.js";
import { PRODUCTION_STARTUP_PIPELINE_SETTINGS } from "../production-startup-package.mjs";
import {
  buildClientCredentialPayload,
  buildStrategyLiveBackrunEnv,
  PRODUCTION_LIVE_STRATEGY_MATRIX,
  PRODUCTION_ORDERFLOW_SOURCE_REGISTRY,
  resolveDisabledOrderflowSources,
  resolveStrategyOrderflowSources,
} from "../../../../scripts/orderflow-source-catalog.mjs";
import type { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import { computeStateDiffDigest, type SanitizedStateDiffOverrides } from "../simulator/state-diff-override.js";
import {
  buildVerifiedCallTargetIndex,
  collectStateStreamStandbyPricedEdges,
  selectBoundedPropAmmPrewarmSeeds,
} from "../runtime/backrun-victim-runtime.js";
import {
  PendingVictimReevalQueue,
  resolvePublicMempoolWsUrl,
  routeBucketBWaveBySource,
} from "../runtime/public-mempool-backrun-trigger.js";
import { MevBlockerExecutor, type MevBlockerBundleTransport } from "../execution/mev-blocker-channel.js";
import { ServoExecutor, type ServoBundleTransport } from "../execution/servo-channel.js";
import { backrunPolicy, resolveBackrunChannelConfig } from "../execution/execution-core.js";
import { backrunTargets } from "../execution/backrun-targets.js";
import { DEFAULT_BOMBORA_FEE_RECIPIENT } from "../orderflow/builder-state-stream-source.js";

const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const ONDO = "0xfaba6f8e4a5e8ab82f62fe7c39859fa577269be3";
const E18 = 10n ** 18n;
const hash256 = (s: string) => createHash("sha256").update(s).digest("hex");
const wordAddr = (a: string) => "0x" + "00".repeat(12) + a.toLowerCase().replace(/^0x/, "");

// Real mainnet Metric OMM pools, hooks, and 2nd-hop Feeder contracts (verified on local Reth)
const METRIC_POOL_96C7 = "0x96c711603887913f45bc06de445cb1cbdee1bd73";
const METRIC_HOOK_358C = "0x358ce6773ed89baa16d01bc0b25d3d5e7764c756";
const METRIC_POOL_C7FB = "0xc7fbcfb1b9b930c5c867f08273827f716812c357";
const METRIC_HOOK_B2A3 = "0xb2a361c7c77f81fdafa0ebd0ed7a28079039d769";
const METRIC_POOL_542C = "0x542ca4f8a4d638fdd929101f0312e46cde455034";
const METRIC_HOOK_BC77 = "0xbc777fcdca63f79283b03b12b5f99d77396f32d2";
const METRIC_POOL_8D37 = "0x8d37caecae9c5aa116f29269728253a494cc2947";
const METRIC_HOOK_E545 = "0xe5450aadc8c71c417b28a4e3fc803d955ab46886";
const METRIC_FEEDER_E844 = "0xe844701934d9c6085b292e428f41b911cc0b3872";
const METRIC_FEEDER_30A8 = "0x30a88bf894d1b806125a23ebf23d715496fd7102";
const METRIC_FEEDER_AD75 = "0xad75dfdc62d65ad8416e510b6764bd165903bbad";

test("1. Metric 0xe24f0884 touched.json declares verified 2-hop Hook->Feeder childCalls and resolves Feeders via both traceCalls->childCalls and rootCalls->childCalls", async () => {
  const dirUrl = new URL("../venues/selector-native/selector-e24f0884-family/", import.meta.url);
  const touchedRaw = JSON.parse(readFileSync(new URL("touched.json", dirUrl), "utf8"));
  const compiledRaw = JSON.parse(readFileSync(new URL("selector-e24f0884.json", dirUrl), "utf8"));
  const def = normalizeSelectorNativeExecutionDefinition(compiledRaw);

  assert.equal(touchedRaw.format, "selector-touched/v1");
  assert.equal(touchedRaw.selector, "0xe24f0884");
  const probe = touchedRaw.probes[0];
  assert.equal(probe.kind, "oracle-getters");
  const childSelectors = (probe.childCalls as Array<{ selector?: string }>).map((c) => c.selector?.toLowerCase());
  for (const expectedSel of ["0x38013f02", "0x7dc0d1d0", "0xc679ce4b", "0x6d1f0a99", "0x67e828bf"]) {
    assert.ok(childSelectors.includes(expectedSel), `touched.json must include verified Hook->Feeder selector ${expectedSel}`);
  }
  assert.ok(def.oracleTouch, "compiled selector-e24f0884.json must carry normalized oracleTouch");

  // Path A: pool.0xd8306786() returns zero AND debug_traceCall(0xec069057) stops at the 1-hop Hook
  // (e.g. reverted before reaching the Feeder). childCalls MUST expand from the trace-discovered Hook
  // and resolve every 2nd-hop Metric Feeder storage contract!
  const hookGetters = new Map<string, string>([
    [`${METRIC_HOOK_358C}:0x38013f02`, wordAddr(METRIC_FEEDER_E844)],
    [`${METRIC_HOOK_B2A3}:0x38013f02`, wordAddr(METRIC_FEEDER_E844)],
    [`${METRIC_HOOK_BC77}:0x7dc0d1d0`, wordAddr(METRIC_FEEDER_E844)],
    [`${METRIC_HOOK_E545}:0xc679ce4b`, wordAddr(METRIC_FEEDER_30A8)],
    [`${METRIC_HOOK_E545}:0x67e828bf`, wordAddr(METRIC_FEEDER_AD75)],
  ]);
  const traceHooks = new Map<string, string>([
    [METRIC_POOL_96C7, METRIC_HOOK_358C],
    [METRIC_POOL_C7FB, METRIC_HOOK_B2A3],
    [METRIC_POOL_542C, METRIC_HOOK_BC77],
    [METRIC_POOL_8D37, METRIC_HOOK_E545],
  ]);

  const edges = [
    { candidateInstanceKey: "m-96c7", selector: "0xe24f0884", poolAddress: METRIC_POOL_96C7, tokenIn: WETH, tokenOut: USDC },
    { candidateInstanceKey: "m-c7fb", selector: "0xe24f0884", poolAddress: METRIC_POOL_C7FB, tokenIn: WETH, tokenOut: USDC },
    { candidateInstanceKey: "m-542c", selector: "0xe24f0884", poolAddress: METRIC_POOL_542C, tokenIn: ONDO, tokenOut: USDC },
    { candidateInstanceKey: "m-8d37", selector: "0xe24f0884", poolAddress: METRIC_POOL_8D37, tokenIn: ONDO, tokenOut: USDC },
  ];

  const resolvedViaTracePlusChild = await resolveSqlOracleTouchDependencies({
    edges,
    declarationsBySelector: new Map([["0xe24f0884", def.oracleTouch]]),
    call: async (toRaw, dataRaw) => {
      const k = `${toRaw.toLowerCase()}:${dataRaw.slice(0, 10).toLowerCase()}`;
      return hookGetters.get(k) ?? "0x" + "00".repeat(32);
    },
    traceCall: async (toRaw, dataRaw) => {
      assert.equal(dataRaw.toLowerCase(), "0xec069057");
      const hook = traceHooks.get(toRaw.toLowerCase())!;
      // Only 1-hop hook in trace (no 2nd-hop call in trace!): childCalls MUST discover the Feeder.
      return {
        type: "CALL",
        to: toRaw.toLowerCase(),
        input: "0xec069057",
        calls: [{ type: "CALL", to: hook, input: "0x171755b1" }],
      };
    },
  });

  assert.deepEqual(
    new Set((resolvedViaTracePlusChild.get("m-96c7") ?? []).map((t) => t.poolAddress)),
    new Set([METRIC_HOOK_358C, METRIC_FEEDER_E844]),
  );
  assert.deepEqual(
    new Set((resolvedViaTracePlusChild.get("m-c7fb") ?? []).map((t) => t.poolAddress)),
    new Set([METRIC_HOOK_B2A3, METRIC_FEEDER_E844]),
  );
  assert.deepEqual(
    new Set((resolvedViaTracePlusChild.get("m-542c") ?? []).map((t) => t.poolAddress)),
    new Set([METRIC_HOOK_BC77, METRIC_FEEDER_E844]),
  );
  assert.deepEqual(
    new Set((resolvedViaTracePlusChild.get("m-8d37") ?? []).map((t) => t.poolAddress)),
    new Set([METRIC_HOOK_E545, METRIC_FEEDER_30A8, METRIC_FEEDER_AD75]),
  );

  // Path B: rootCalls (0xd8306786) -> childCalls (0x38013f02) resolves 2nd-hop Feeder with ZERO traces!
  const resolvedViaRootPlusChild = await resolveSqlOracleTouchDependencies({
    edges: [edges[0]!],
    declarationsBySelector: new Map([["0xe24f0884", def.oracleTouch]]),
    call: async (toRaw, dataRaw) => {
      const sel = dataRaw.slice(0, 10).toLowerCase();
      if (toRaw.toLowerCase() === METRIC_POOL_96C7 && sel === "0xd8306786") {
        return wordAddr(METRIC_HOOK_358C);
      }
      return hookGetters.get(`${toRaw.toLowerCase()}:${sel}`) ?? "0x" + "00".repeat(32);
    },
  });
  assert.deepEqual(
    new Set((resolvedViaRootPlusChild.get("m-96c7") ?? []).map((t) => t.poolAddress)),
    new Set([METRIC_HOOK_358C, METRIC_FEEDER_E844]),
  );
});

test("2. Double-defense State-Stream standby revival: q=true edge stays 100% excluded from static BlockScan/logs, revives ONLY when State-Stream feeds its pool in pricedAddresses", async () => {
  const dir = await mkdtemp(join(tmpdir(), "propamm-standby-"));
  const prevTopoCacheEnv = process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE;
  const cutoff = "0x" + "ab".repeat(32);
  const headHash = "0x" + "bc".repeat(32);
  const identity = { executor: "0x" + "11".repeat(20), transactionOrigin: "0x" + "22".repeat(20) };
  const activePool = "0x" + "33".repeat(20);
  const otherPool = "0x" + "44".repeat(20);
  const blob = loadBotVmRuntimeCode(identity.transactionOrigin).code;

  try {
    const v3Mod = sqlSelectorModules.get("0x128acb08")!;
    const metricMod = sqlSelectorModules.get("0xe24f0884")!;
    assert.equal(isEnabledSqlExecutionLeg(v3Mod), true);
    assert.equal(isEnabledSqlExecutionLeg(metricMod), true);

    const mkEvidence = (mod: typeof v3Mod, token0: string, token1: string) => ({
      consensus: "uniform",
      definitionSha256: hash256(JSON.stringify(mod.definition)),
      txHash: headHash,
      callPath: "",
      innerSwapPath: null,
      recipes: compileSqlExecutionParamPlan(mod.definition).recipes.map(({ index, requirements }) => ({
        index,
        missing: [],
        observed: requirements.flatMap((r) =>
          r.sources.some((s) => s.kind === "direction-asset")
            ? [{ key: r.key, kind: "direction-asset", value: r.key === "descriptor.token0" ? token0 : token1 }]
            : [],
        ),
      })),
    });

    const mkRecord = (selector: string, poolAddress: string, tokenIn: string, tokenOut: string, ev: unknown) => {
      const coords = ["1", selector, poolAddress, null, null, tokenIn, null, tokenOut, null];
      return {
        candidateInstanceKey: "candidate-edge:v1:" + hash256(JSON.stringify(coords)),
        chainId: 1,
        selector,
        poolAddress,
        poolId: null,
        poolNamespace: null,
        tokenIn,
        tokenOut,
        tokenInId: null,
        tokenOutId: null,
        executionParamEvidence: ev,
      };
    };

    const activeV3 = mkRecord("0x128acb08", activePool, WETH, USDC, mkEvidence(v3Mod, USDC, WETH));
    const quarantinedMetric = mkRecord("0xe24f0884", METRIC_POOL_96C7, USDC, WETH, mkEvidence(metricMod, WETH, USDC));
    const records = [activeV3, quarantinedMetric];
    const body = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
    await writeFile(join(dir, "rows"), body);

    const manifest = join(dir, "m.json");
    const funding = join(dir, "f.json");
    const out = join(dir, "seal.json");
    const edgeSha256 = hash256(body);
    await writeFile(
      manifest,
      JSON.stringify({
        format: "ready-fixed-edges/v1",
        edgeSha256,
        cutoffHash: cutoff,
        fromBlock: 100,
        toBlock: 101,
        rows: records.length,
        edgeFile: "rows",
      }),
    );

    const sig = "function flashLoan(address,uint256,bytes)";
    const abi = new Interface([sig]);
    const sel = FunctionFragment.from(sig).selector;
    const providerAddr = "0x" + "88".repeat(20);
    await writeFile(
      funding,
      JSON.stringify({
        format: "sql-live-funding/v1",
        chainId: 1,
        window: { fromBlock: 100, toBlock: 101, headHash: cutoff },
        sourceCoverage: {
          firstBlock: "100",
          lastBlock: "101",
          head: cutoff,
          transactions: "2",
          distinctTx: "2",
          activeHashes: "2",
          missingTraces: "0",
        },
        rows: [
          {
            offerKey: selectorAssetOfferKey(
              selectorFundingInstanceKey({ chainId: 1, provider: providerAddr, asset: WETH, selector: sel, signature: sig }),
              { address: WETH },
            ),
            provider: providerAddr,
            selector: sel,
            asset: WETH,
            input: abi.encodeFunctionData(sel, [WETH, 1, "0x"]),
            callback: FunctionFragment.from("function onMorphoFlashLoan(uint256,bytes)").selector,
            block_number: 101,
            block_hash: cutoff,
            tx_hash: headHash,
            transaction_index: 0,
            trace_address: "",
            callback_path: "0",
            observations: 1,
          },
        ],
        failures: [],
      }),
    );
    const receipt = await sealSqlLiveInput({ manifest, funding, out });

    // Write verified Touch Bindings table marking Metric pool 0x96c71160 as quarantined ("q": true).
    const touchPath = join(dir, "edge-touch-bindings.ndjson.gz");
    const qId = quarantinedMetric.candidateInstanceKey;
    const aId = activeV3.candidateInstanceKey;
    const writtenTouch = writeTouchBindingsTableAtomic({
      filePath: touchPath,
      sourceEdgesSha256: edgeSha256,
      fromBlock: 100,
      toBlock: 101,
      edges: records as unknown as readonly SqlPriceEdge[],
      touchesByEdgeKey: new Map([
        [qId, [{ poolAddress: METRIC_HOOK_358C, poolId: null, activity: { on: ["call-target", "oracle"], assets: [] } }]],
      ]),
      resourceKeysByEdgeKey: new Map(),
      quarantinedEdgeKeys: new Set([qId]),
      chainId: 1,
      anchorBlockHash: cutoff,
      engineFingerprint: "f".repeat(64),
      touchedDigestBySelector: { "0x128acb08": "1".repeat(64), "0xe24f0884": "2".repeat(64) },
    });

    // Pre-populate immutable topology cache (`getImmutables()`) for Metric 0x96c71160 so
    // exact-execution authority revival can compile completely offline (0 RPC) in unit tests!
    const metricImmutIface = new Interface([
      "function getImmutables() view returns ((address,address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256))",
    ]);
    const encodedMetricImmutables = metricImmutIface
      .encodeFunctionResult("getImmutables", [
        [METRIC_HOOK_358C, USDC, WETH, ...Array(21).fill(0n)],
      ])
      .toLowerCase();
    const metricTopoCachePath = join(dir, "sql-topology-cache.json");
    writeFileSync(
      metricTopoCachePath,
      JSON.stringify({
        format: "sql-topology-fold-cache/v1",
        topo: { [`${METRIC_POOL_96C7}:0xbcdb4dad`]: encodedMetricImmutables },
        v4: {},
      }),
      "utf8",
    );
    process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = metricTopoCachePath;

    const producer = await initializeSqlLiveProducer({
      env: {
        SEARCHER_DRY_RUN: "1",
        SEARCHER_SQL_LIVE_INPUT_PATH: out,
        SEARCHER_SQL_LIVE_INPUT_SHA256: receipt.sha256,
        SEARCHER_PROTOCOL_ACCEPTANCE_ENFORCEMENT: "enforce",
        SEARCHER_PROTOCOL_ACCEPTANCE_STALENESS_MODE: "advisory",
        SEARCHER_TOUCH_BINDINGS_PATH: touchPath,
        SEARCHER_TOUCH_BINDINGS_SHA256: writtenTouch.sha256,
      },
      currentHead: 102,
      expectedHeadHash: headHash,
      rpcUrl: "http://127.0.0.1:1",
      executionIdentity: identity,
      signal: new AbortController().signal,
      scheduler: new RethTransportScheduler({ capacity: 4, producerReserved: 1 }),
      configuredRuntimeCode: blob,
      provider: {
        async send(method: string, params: unknown[]) {
          if (method === "eth_chainId") return "0x1";
          const [tag] = params;
          return { number: tag, hash: tag === "0x65" ? cutoff : headHash };
        },
      },
    });

    // Defense Layer 1: Intake preserves quarantine disposition & excludes qId from trials,
    // while retaining it strictly as State-Stream Overlay Standby.
    assert.equal(producer.inputSummary.trialDirections, 1, "only active non-quarantined edge enters trial directions");
    assert.equal(producer.trials.ids.has(qId), false, "q=true edge MUST stay out of static pricing trials");
    assert.equal(
      producer.unavailable.some((u) => u.sqlEdgeKey === qId && u.reason === "gate4-untrackable-silent-state"),
      true,
      "q=true edge MUST remain recorded in unavailable as gate4-untrackable-silent-state",
    );
    assert.equal(producer.stateStreamStandbyEdgeKeys.has(qId), true);
    assert.equal(
      producer.graph.some((e) => e.canonicalEdgeId === qId),
      true,
      "q=true standby edge must remain in dormant topology graph",
    );

    // Defense Layer 2: Canonical/victim log resolver, passiveStateKeys, and call-target/prewarm indexes
    // MUST stay 100% blind to the quarantined standby edge!
    const { resolver: logResolver } = buildSqlPoolLegResolver({
      edges: producer.sqlEdges,
      touchBindings: producer.touchBindings,
    });
    assert.deepEqual(
      logResolver({ kind: "log", address: METRIC_POOL_96C7, topics: ["0x" + "99".repeat(32)], data: "0x" }, {} as never),
      [],
      "buildSqlPoolLegResolver must never wake q=true standby edge on logs",
    );
    const rootPassive = producer.runtimeRoot.resolveBlockTouchedStateKeys.passiveStateKeys;
    assert.ok(rootPassive);
    assert.deepEqual(
      rootPassive([METRIC_POOL_96C7, METRIC_HOOK_358C], { number: 102, hash: headHash }),
      [],
      "runtimeRoot.passiveStateKeys must never wake q=true standby edge from stateDiffAddresses alone",
    );
    const callIdx = buildVerifiedCallTargetIndex(producer);
    assert.equal(callIdx.get(METRIC_HOOK_358C)?.includes(qId) ?? false, false);
    assert.equal(selectBoundedPropAmmPrewarmSeeds(producer, callIdx).has(qId), false);

    // Defense Layer 3: Static BlockScan pricing (`createBlockScanPriceRuntime` with `staticDisabledEdgeIds`)
    // MUST NEVER simulate, quote, or route qId — even on Block 0 with 0 prior sim rejects!
    const simInvocations: StartupNodeInvocation[] = [];
    const pWeth = 2_000_000_000_000_000n;
    const simulate = Object.assign(
      async (q: StartupNodeInvocation) => {
        simInvocations.push(q);
        const receipts = [{ hop: -1, amountIn: pWeth, amountOut: pWeth, amountSpent: pWeth }];
        let cur = pWeth;
        for (const [hop] of q.legs.entries()) {
          receipts.push({ hop, amountIn: cur, amountOut: 6_000_000n, amountSpent: cur });
          cur = 6_000_000n;
        }
        return {
          kind: "success" as const,
          receipts,
          returnData: "0x",
          gasUsed: 100_000n,
          targetBlock: q.source.number + 1,
          scriptHash: headHash,
          inputFundingMode: "native-prefix" as const,
          simulationMs: 1,
          nodeQueueMs: 0,
        };
      },
      { stats: () => ({ requests: simInvocations.length, retries: 0, simulations: simInvocations.length, headers: 1, maxCuIn1000Ms: 1 }) },
    ) as StartupNodeSimulation;

    let publishedFlag = false;
    const { currentRuntimeCoordinator, strictSessionFor } = createBlockScanPriceRuntime({
      provider: new JsonRpcProvider("http://127.0.0.1:1"),
      rpcUrl: "http://127.0.0.1:1",
      ...identity,
      strictRuntimeRoot: producer.runtimeRoot,
      blockScanRuntimeAbort: new AbortController(),
      blockScanCfg: resolveBlockScanCoreConfig({}),
      fixedEffectiveWethInput: pWeth,
      sqlStartupTrials: producer.trials,
      staticDisabledEdgeIds: producer.stateStreamStandbyEdgeKeys,
      isPoolSimRejected: (edge) => producer.stateStreamStandbyEdgeKeys.has(edge.canonicalEdgeId ?? ""),
      poolSimRejectVersion: () => 0,
      recordPricing: () => {
        publishedFlag = true;
      },
      selectedAuthority: guardSqlSelectedAuthority({ published: () => publishedFlag, issue: producer.selectedAuthority }),
      checkStartupPrices: (snap, es) => {
        if (!publishedFlag) assertSqlSourcePricePublication(snap, es);
      },
      startupExecutionPreflight: createBlockScanStartupExecutionPreflight({
        ...identity,
        simRejects: new BlockScanSimRejectCache(),
        simulateStandalone: simulate,
        concurrency: 2,
      }),
    });

    const graph103 = producer.graphViewCoordinator.build({
      id: "static-103",
      generation: 103,
      sourceBlock: 103,
      sourceBlockHash: cutoff,
      topologyKey: producer.topologyKey,
      edges: producer.graph,
    });
    const pub103 = await currentRuntimeCoordinator.prepareCoarsePricing({
      graph: graph103,
      deadlineAtMs: Date.now() + 30_000,
      pricingCallBackend: { call: async () => assert.fail("unexpected coarse getter") },
    });
    assert.equal(pub103.snapshot?.effectiveMids?.rows.get(aId)?.status, "quoted");
    assert.equal(producer.trials.ids.has(aId), true, "active edge must be compiled in trials after coarse pricing");
    assert.equal(producer.trials.ids.has(qId), false, "q=true edge must NEVER enter trials even after coarse pricing");
    assert.equal(
      pub103.snapshot?.effectiveMids?.rows.get(qId)?.status,
      "disabled-for-run",
      "q=true standby edge MUST stay disabled-for-run in static BlockScan effectiveMids",
    );
    assert.equal(pub103.snapshot?.effectiveMids?.rows.get(qId)?.quote, undefined);

    // Defense Layer 4: Selected authority blocks `startup-price` for qId,
    // while permitting on-demand `exact-execution` when State-Stream revives qId!
    const state102 = { number: 102, hash: headHash, generation: 102 };
    const qEdge = producer.graph.find((e) => e.canonicalEdgeId === qId)!;
    const startupProbeSession = await strictSessionFor({
      source: state102,
      purpose: "startup-price",
      requiredEdgeIds: new Set([qId]),
      fundingAssets: [],
    });
    assert.equal(
      startupProbeSession.executionVariantIds(qEdge).length,
      0,
      "selectedAuthority MUST refuse startup-price issuance for standby-only quarantined edge",
    );

    const exactExecSession = await strictSessionFor({
      source: state102,
      purpose: "exact-execution",
      requiredEdgeIds: new Set([qId]),
      fundingAssets: [],
    });
    const exactVariants = exactExecSession.executionVariantIds(qEdge);
    assert.ok(exactVariants.length >= 1, "selectedAuthority MUST issue exact-execution legs when State-Stream revives qId");
    const compiledLeg = exactExecSession.buildRuntimeAmountLeg({
      edge: qEdge,
      variantId: exactVariants[0]!,
      executor: identity.executor,
      runtimeEvidence: [],
    });
    assert.match(compiledLeg?.program ?? "", /^0x01/);

    // Defense Layer 5: State-Stream revival activates qId ONLY when `pricedAddresses` explicitly names 0x96c71160!
    assert.equal(isStateStreamStandbyEligibleEdge(producer.sqlEdges[1]!), true);
    const standbyByPool = buildStateStreamStandbyEdgesByPoolAddress({
      edges: producer.sqlEdges,
      touchBindings: producer.touchBindings,
      standbyEdgeKeys: producer.stateStreamStandbyEdgeKeys,
    });
    const isCand = (id: string) => producer.graph.some((e) => e.canonicalEdgeId === id);
    assert.deepEqual(
      collectStateStreamStandbyPricedEdges([otherPool, METRIC_HOOK_358C], standbyByPool, isCand),
      [],
      "unrelated pool or hook address must NOT revive quarantined pool",
    );
    assert.deepEqual(
      collectStateStreamStandbyPricedEdges([METRIC_POOL_96C7], standbyByPool, isCand),
      [qId],
      "explicit State-Stream pricedAddresses containing 0x96c71160 MUST revive qId",
    );

    // Defense Layer 6: BackrunOverlayGraph static routing has ZERO cycles through dormant qId;
    // ONLY when State-Stream supplies a live quote for qId does it form a cycle!
    const overlayGraph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
    overlayGraph.applyPricing(pub103.snapshot! as never);
    overlayGraph.ensureStandbySlots([qId], { registerClosureHubs: false });
    assert.equal(overlayGraph.getQuote(qId), undefined, "dormant standby edge must have NO base quote");

    const victimQuote = { edgeId: aId, amountIn: E18, amountOut: 3_100_000_000n };
    const staticEnum = overlayGraph.enumerateWithPostVictimOverlay([victimQuote], {
      fundingTokens: [WETH],
      maxHops: 2,
      minSpreadBps: 1,
      requireOverlayEdge: true,
    });
    assert.equal(staticEnum.candidates.length, 0, "static routing without State-Stream frame MUST NOT route through qId");

    const revivedEnum = overlayGraph.enumerateWithPostVictimOverlay([victimQuote], {
      fundingTokens: [WETH],
      maxHops: 2,
      minSpreadBps: 1,
      requireOverlayEdge: true,
      passiveOverlayQuotes: [{ edgeId: qId, amountIn: 3_100_000_000n, amountOut: 1_050_000_000_000_000_000n }],
      requirePassiveEdge: true,
    });
    assert.ok(
      revivedEnum.candidates.some((c) => c.edgeIds.includes(qId)),
      "State-Stream live quote MUST revive dormant standby edge qId into profitable cycle",
    );
  } finally {
    if (prevTopoCacheEnv === undefined) delete process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE;
    else process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = prevTopoCacheEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. Bucket B for mev-blocker & servo: compliant multi-builder stream filter (zero Titan-EU leak) + strict channel isolation ([victimHash, backrunTx] only to own executor)", async () => {
  // 3A. Stream allowlist unit proof
  assert.equal(isCompliantMultiBuilderPammStream("bombora"), true);
  assert.equal(isCompliantMultiBuilderPammStream("bombora-1"), true);
  assert.equal(isCompliantMultiBuilderPammStream("titan-eu"), false);
  assert.equal(isCompliantMultiBuilderPammStream("titan-eu-1"), false);
  assert.equal(isCompliantMultiBuilderPammStream("TITAN-EU"), false);
  assert.equal(isCompliantMultiBuilderPammStream("unknown-exclusive-builder"), false);
  assert.equal(isCompliantMultiBuilderPammStream(""), false);
  assert.equal(isCompliantMultiBuilderPammStream("titan-eu", new Set(["titan-eu"])), false, "titan-eu must NEVER pass even if allowlisted");

  const bothStreams = [{ streamName: "titan-eu" }, { streamName: "bombora" }, { streamName: "exclusive-x" }];
  assert.deepEqual(
    filterBucketBOverlaysForVictimSource("mev-blocker", bothStreams).map((o) => o.streamName),
    ["bombora"],
  );
  assert.deepEqual(
    filterBucketBOverlaysForVictimSource("servo", bothStreams).map((o) => o.streamName),
    ["bombora"],
  );
  assert.deepEqual(
    filterBucketBOverlaysForVictimSource("public-mempool", bothStreams).map((o) => o.streamName),
    ["titan-eu", "bombora", "exclusive-x"],
  );

  // 3B. End-to-end VictimOverlayEvaluator + live-signed channel isolation for mev-blocker & servo!
  const POOL_UNI = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
  const POOL_BASE_BACK = "0x1111111111111111111111111111111111111111";
  const EXECUTOR = "0x9999999999999999999999999999999999999999";
  const SAMPLE_HEAD: BackrunBlockHeader = {
    number: 26_685_417,
    hash: "0x" + "55".repeat(32),
    baseFeePerGas: 1_000_000_000n,
    timestamp: 1_766_000_000,
    gasLimit: 36_000_000n,
    gasUsed: 15_000_000n,
  };

  const makeEdge = (id: string, pool: string, tokenIn: string, tokenOut: string): TokenEdge => ({
    id,
    canonicalEdgeId: id,
    adapterId: `test:${id}`,
    familyId: "test",
    protocol: "test",
    instanceKey: pool,
    poolId: pool,
    target: pool,
    tokenIn,
    tokenOut,
    conversion: true,
    leavesStandingPosition: false,
    slotKind: "swap",
    stateResourceKey: `pool:${pool}`,
  } as unknown as TokenEdge);

  const eVictim = makeEdge("v-uni", POOL_UNI, WETH, USDC);
  const eBaseExit = makeEdge("base-exit", POOL_BASE_BACK, USDC, WETH);
  const ePropExit = makeEdge("prop-metric-exit", METRIC_POOL_96C7, USDC, WETH);
  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const src = { number: SAMPLE_HEAD.number, hash: SAMPLE_HEAD.hash, generation: SAMPLE_HEAD.number };
  graph.applyPricing({
    sourceBlock: src.number,
    sourceBlockHash: src.hash,
    generation: src.generation,
    graph: { edges: Object.freeze([eVictim, eBaseExit, ePropExit]) },
    effectiveMids: {
      source: src,
      reference: "default" as const,
      referenceWethInput: 1n,
      complete: true,
      wallMs: 0,
      rows: new Map([
        [eVictim.id, { edgeId: eVictim.id, status: "quoted", effectiveMid: 2_900_000_000 / Number(E18), amountIn: E18, amountOut: 2_900_000_000n, instanceKey: POOL_UNI, tokenIn: WETH, tokenOut: USDC }],
        [eBaseExit.id, { edgeId: eBaseExit.id, status: "quoted", effectiveMid: 990_000_000_000_000_000 / 3_000_000_000, amountIn: 3_000_000_000n, amountOut: 990_000_000_000_000_000n, instanceKey: POOL_BASE_BACK, tokenIn: USDC, tokenOut: WETH }],
      ]),
    },
  } as never);

  const propDiffBombora: SanitizedStateDiffOverrides = {
    [METRIC_FEEDER_E844]: { ["0x" + "22".repeat(32)]: "0x" + "bb".repeat(32) },
  };
  const propDiffTitan: SanitizedStateDiffOverrides = {
    [METRIC_FEEDER_30A8]: { ["0x" + "33".repeat(32)]: "0x" + "cc".repeat(32) },
  };
  const mkOverlay = (streamName: string, diff: SanitizedStateDiffOverrides): PublicPammOverlaySnapshotView => ({
    streamName,
    connectionEpoch: 1,
    snapshotSeq: 12,
    headNumber: SAMPLE_HEAD.number,
    headHash: SAMPLE_HEAD.hash.toLowerCase(),
    targetBlock: SAMPLE_HEAD.number + 1,
    targetSlot: 12_000_001,
    graphGeneration: SAMPLE_HEAD.number,
    feeRecipient: DEFAULT_BOMBORA_FEE_RECIPIENT,
    hasTrustedMetadata: true,
    stateDiffDigest: computeStateDiffDigest(diff),
    mergedStateDiff: diff,
    quotes: [{ edgeId: ePropExit.id, amountIn: 3_000_000_000n, amountOut: 1_080_000_000_000_000_000n }],
    disabledEdgeIds: [],
    publishedAtMs: Date.now(),
    earliestExpiresAtMs: Date.now() + 2_000,
  });

  const ourWallet = new ethers.Wallet("0x" + "62".repeat(32));
  const victimHash = "0x" + "de".repeat(32);
  const mkVictimTx = (source: "mev-blocker" | "servo"): BackrunPendingTxEvent => ({
    source,
    receivedAtMs: Date.now(),
    hash: victimHash,
    from: "0x" + "71".repeat(20),
    to: POOL_UNI,
    data: "0x128acb08",
    value: "0x0",
    gas: "0x30d40",
    nonce: "0x0",
    maxFeePerGas: "0x12a05f200",
    maxPriorityFeePerGas: "0x5f5e100",
    type: "0x2",
    ...(source === "servo" ? { bundleTxHashes: [victimHash] } : {}),
  });

  const validExecCalldata = buildExecuteCalldata(new Uint8Array([0x00]));
  const mockSim = {
    simulateStartupPrefixBatch: async (inputs: readonly unknown[]) =>
      inputs.map(() => ({
        kind: "success" as const,
        returnData: "0x",
        gasUsed: 100_000n,
        targetBlock: SAMPLE_HEAD.number + 1,
        scriptHash: "0x" + "11".repeat(32),
        inputFundingMode: "native-prefix" as const,
        receipts: [{ amountIn: E18, amountOut: 3_200_000_000n }],
      })),
    simulateBatch: async (
      plans: ReadonlyArray<unknown>,
      ctx: { extraStateDiffOverrides?: SanitizedStateDiffOverrides },
    ) => {
      const isB = Boolean(ctx.extraStateDiffOverrides);
      const gross = isB ? 1_200_000_000_000_000n : 400_000_000_000_000n;
      return plans.map(() => ({
        success: true,
        profitToken: WETH,
        preProfitTokenBalance: 2n * E18,
        grossProfit: gross,
        netProfit: gross,
        gasUsed: 200_000n,
        calldata: validExecCalldata,
        scriptHex: "0x05",
      }));
    },
    simulate: async (_plan: unknown, ctx: { extraStateDiffOverrides?: SanitizedStateDiffOverrides }) => {
      const isB = Boolean(ctx.extraStateDiffOverrides);
      const gross = isB ? 1_200_000_000_000_000n : 400_000_000_000_000n;
      return {
        success: true,
        profitToken: WETH,
        preProfitTokenBalance: 2n * E18,
        grossProfit: gross,
        netProfit: gross,
        gasUsed: 200_000n,
        calldata: validExecCalldata,
        scriptHex: "0x05",
      };
    },
    tryLowerProfitablePlan: async (_plan: unknown, original: unknown) => original,
  };

  const tmpDir = mkdtempSync(join(tmpdir(), "propamm-bucketb-iso-"));
  const permitPath = join(tmpDir, "permit.json");
  const prevPermitPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevPermitId = process.env.SEARCHER_LIVE_SESSION_ID;
  try {
    chmodSync(tmpDir, 0o700);
    const now = Date.now();
    writeFileSync(
      permitPath,
      JSON.stringify({
        schemaVersion: 1,
        runId: "propamm-bucketb-iso-run",
        mode: "backrun",
        profitMode: "positive-ev",
        wallet: ourWallet.address,
        executor: EXECUTOR,
        chainId: 1,
        status: "active",
        firstTargetBlock: SAMPLE_HEAD.number + 1,
        lastTargetBlock: SAMPLE_HEAD.number + 5,
        maxBlocks: 5,
        startedAtMs: now - 1_000,
        deadlineAtMs: now + 60_000,
        validUntilMs: now + 20_000,
        baselineBalanceWei: "100000000000000000",
        minimumBalanceWei: "80000000000000000",
        maxWalletWei: "200000000000000000",
      }),
      { mode: 0o600 },
    );
    chmodSync(permitPath, 0o600);
    process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
    process.env.SEARCHER_LIVE_SESSION_ID = "propamm-bucketb-iso-run";

    const mevSent: Array<{ txs: readonly string[]; blockNumber: number; replacementUuid?: string }> = [];
    const servoSent: Array<{ txs: readonly string[]; blockNumber: number; replacementUuid?: string }> = [];
    let forbiddenBuilderCalls = 0;

    const mevTransport: MevBlockerBundleTransport = {
      endpointUrl: "wss://searchers.mevblocker.io",
      isConnected: () => true,
      async sendBundleOverWs(params) {
        mevSent.push({ txs: params.txs, blockNumber: params.blockNumber, replacementUuid: params.replacementUuid });
        return "0x" + "aa".repeat(32);
      },
      async cancelBundleOverWs() {
        return true;
      },
    };
    const servoTransport: ServoBundleTransport = {
      endpointUrl: "wss://ethereum-rpc.servo.auction/ws",
      async sendBundle(params) {
        servoSent.push({ txs: params.txs, blockNumber: params.blockNumber, replacementUuid: params.replacementUuid });
        return "0x" + "bb".repeat(32);
      },
    };

    const mevExec = new MevBlockerExecutor({
      transport: mevTransport,
      dryRun: false,
      allowLiveSubmission: true,
      targetBlockSpan: 3, // Bucket A uses span=3; Bucket B MUST stay N+1 only!
      signerPrivateKey: ourWallet.privateKey,
      executorAddress: EXECUTOR,
      minNetProfitWei: 1_000_000_000_000n,
      creditLiveMarkerPath: join(tmpDir, "missing-credit-marker"),
      getCurrentHead: () => SAMPLE_HEAD,
      getOwnerNonce: async () => 55,
      getOwnerBalanceWei: async () => 100_000_000_000_000_000n,
    });
    const servoExec = new ServoExecutor({
      transport: servoTransport,
      dryRun: false,
      allowLiveSubmission: true,
      targetBlockSpan: 1,
      signerPrivateKey: ourWallet.privateKey,
      executorAddress: EXECUTOR,
      minNetProfitWei: 1_000_000_000_000n,
      creditLiveMarkerPath: join(tmpDir, "missing-credit-marker"),
      getCurrentHead: () => SAMPLE_HEAD,
      getOwnerNonce: async () => 55,
      getOwnerBalanceWei: async () => 100_000_000_000_000_000n,
    });
    const forbiddenBuilderExec = {
      enqueueEvaluatedWave: async () => {
        forbiddenBuilderCalls++;
        throw new Error("external public builder MUST NEVER receive mev-blocker or servo Bucket B waves");
      },
    };

    const evaluator = new VictimOverlayEvaluator({
      getOwnerAvailableEthWei: () => 100n * E18,
      rpc: {
        postBatch: async () => [
          { id: 1, result: [{ calls: [{ status: "0x1", logs: [{ address: POOL_UNI, topics: [], data: "0x" }] }] }] },
          { id: 2, result: "0x0" },
        ],
        postSingle: async () => ({ id: 1, result: [] }),
      },
      graph,
      classifyVictimLogs: () => ({
        triggeredEdgeIds: [eVictim.id],
        directPhysicalEdgeIds: [eVictim.id],
        dependencyEdgeIds: [],
        rawTouchedEdgeIds: [eVictim.id],
        rawTouchedPoolKeys: [POOL_UNI],
        rawTouchedAddresses: [POOL_UNI],
      }),
      standingMarkerPath: join(tmpDir, "missing-credit-marker"),
      evalBudgetMs: 450,
      enableWave2Refine: false,
      routeCompiler: {
        executorAddress: EXECUTOR,
        ownerAddress: ourWallet.address.toLowerCase(),
        preferRawEntry: true,
        supportedFundingTokens: [WETH],
        nativeCoinbaseSweepSupported: true,
        fastV3SweepSupported: true,
        simulator: mockSim as unknown as EthSimulateV1Simulator,
        compileStartupPrefixInput: () => ({ amount: 20_000_000_000_000_000n, legs: [] }),
        resolveCycleFlashRotations: (edgeIds) => [
          { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
        ],
        compileCycleExecution: ({ edgeIds, amountInWeth }) => ({
          executeCalldataHex: validExecCalldata,
          profitToken: WETH,
          rotatedEdgeIds: edgeIds,
          maxFlashAmount: 10n * E18,
          maxFlashAmountWeth: 10n * E18,
          plan: {
            root: { adapterId: "mock", target: EXECUTOR, tokenIn: WETH, tokenOut: WETH, amount: amountInWeth, params: {}, children: [] },
            netProfit: 0n,
            profitToken: WETH,
            flashAmount: amountInWeth,
            templateName: edgeIds.includes(ePropExit.id) ? "b-plan" : "a-plan",
          },
        }),
      },
    });

    // 3C. Titan-EU-only overlay MUST be completely blocked for BOTH mev-blocker and servo!
    for (const src of ["mev-blocker", "servo"] as const) {
      let bCallbackCount = 0;
      const repTitanOnly = await evaluator.evaluate({
        tx: mkVictimTx(src),
        head: SAMPLE_HEAD,
        publicBucketB: {
          getFreshOverlay: () => mkOverlay("titan-eu", propDiffTitan),
          getFreshOverlays: () => [mkOverlay("titan-eu", propDiffTitan)],
          onBucketBWaveReady: async () => {
            bCallbackCount++;
            return true;
          },
        },
      });
      assert.equal(bCallbackCount, 0, `${src} must NEVER trigger Bucket B on Titan-EU-exclusive state`);
      assert.equal(repTitanOnly.bucketB?.decision, "skipped_no_fresh_overlay");
    }

    // 3D. MEV Blocker Bucket B with mixed [titan-eu, bombora]: filters out titan-eu, uses bombora,
    // dispatches ONLY to mevExec (NEVER servoExec or external builders), strictly N+1, strictly [victimHash, backrunTx]!
    const mevTx = mkVictimTx("mev-blocker");
    const observedMevStreams: string[] = [];
    const repMev = await evaluator.evaluate({
      tx: mevTx,
      head: SAMPLE_HEAD,
      publicBucketB: {
        getFreshOverlay: () => mkOverlay("bombora", propDiffBombora),
        getFreshOverlays: () => [
          mkOverlay("titan-eu", propDiffTitan),
          mkOverlay("bombora", propDiffBombora),
        ],
        onBucketBWaveReady: async (wave, ctx) => {
          observedMevStreams.push(ctx.overlay.streamName);
          return routeBucketBWaveBySource({
            tx: mevTx,
            wave,
            overlay: ctx.overlay,
            checkOverlayStillValid: ctx.checkOverlayStillValid,
            pammOverlayDryRun: false,
            mevBlockerExecutor: mevExec,
            servoExecutor: servoExec,
            pammOverlayBuilderExecutor: forbiddenBuilderExec,
            titanEuPammOverlayBuilderExecutor: forbiddenBuilderExec,
          });
        },
      },
    });
    await mevExec.flushDeliveries();

    assert.ok(
      repMev.bucketB?.decision === "submitted_dual_dominant" ||
        repMev.bucketB?.decision === "submitted_a_no_solution",
      `expected mev-blocker Bucket B submission, got ${repMev.bucketB?.decision}`,
    );
    assert.equal(repMev.bucketB?.enqueueAccepted, true);
    assert.deepEqual(observedMevStreams, ["bombora"]);
    assert.equal(forbiddenBuilderCalls, 0, "external builders must NEVER be called for mev-blocker Bucket B");
    assert.equal(servoSent.length, 0, "servoExecutor must NEVER be called for mev-blocker Bucket B");
    assert.equal(mevSent.length, 1, "mev-blocker Bucket B must target strictly N+1 even when executor targetBlockSpan=3");
    assert.equal(mevSent[0]!.blockNumber, SAMPLE_HEAD.number + 1);
    assert.equal(
      mevSent[0]!.replacementUuid,
      `${victimHash}:${SAMPLE_HEAD.number + 1}:b-pamm`,
      "mev-blocker Bucket B MUST use disjoint :b-pamm replacementUuid so it never overwrites Bucket A",
    );
    assert.equal(mevSent[0]!.txs.length, 2, "bundle must contain ONLY [victimHash, backrunTx] — zero feeder tx");
    assert.equal(mevSent[0]!.txs[0], victimHash);
    const parsedMevBackrun = ethers.Transaction.from(mevSent[0]!.txs[1]!);
    assert.equal(parsedMevBackrun.to?.toLowerCase(), EXECUTOR);
    assert.equal(parsedMevBackrun.nonce, 55);

    // 3E. SERVO Bucket B with mixed [titan-eu, bombora]: filters out titan-eu, uses bombora,
    // dispatches ONLY to servoExec (NEVER mevExec or external builders), strictly [victimHash, backrunTx]!
    const mevSentBeforeServo = mevSent.length;
    const servoTx = mkVictimTx("servo");
    const observedServoStreams: string[] = [];
    const repServo = await evaluator.evaluate({
      tx: servoTx,
      head: SAMPLE_HEAD,
      publicBucketB: {
        getFreshOverlay: () => mkOverlay("bombora", propDiffBombora),
        getFreshOverlays: () => [
          mkOverlay("titan-eu-1", propDiffTitan),
          mkOverlay("bombora", propDiffBombora),
        ],
        onBucketBWaveReady: async (wave, ctx) => {
          observedServoStreams.push(ctx.overlay.streamName);
          return routeBucketBWaveBySource({
            tx: servoTx,
            wave,
            overlay: ctx.overlay,
            checkOverlayStillValid: ctx.checkOverlayStillValid,
            pammOverlayDryRun: false,
            mevBlockerExecutor: mevExec,
            servoExecutor: servoExec,
            pammOverlayBuilderExecutor: forbiddenBuilderExec,
            titanEuPammOverlayBuilderExecutor: forbiddenBuilderExec,
          });
        },
      },
    });

    assert.ok(
      repServo.bucketB?.decision === "submitted_dual_dominant" ||
        repServo.bucketB?.decision === "submitted_a_no_solution",
      `expected servo Bucket B submission, got ${repServo.bucketB?.decision}`,
    );
    assert.equal(repServo.bucketB?.enqueueAccepted, true);
    assert.deepEqual(observedServoStreams, ["bombora"]);
    assert.equal(forbiddenBuilderCalls, 0, "external builders must NEVER be called for servo Bucket B");
    assert.equal(mevSent.length, mevSentBeforeServo, "mevExecutor must NEVER be called for servo Bucket B");
    assert.equal(servoSent.length, 1);
    assert.equal(servoSent[0]!.blockNumber, SAMPLE_HEAD.number + 1);
    assert.notEqual(
      servoSent[0]!.replacementUuid,
      `${victimHash}:${SAMPLE_HEAD.number + 1}`,
      "servo Bucket B MUST use disjoint :b-pamm wire replacementUuid so it never overwrites Bucket A",
    );
    assert.equal(servoSent[0]!.txs.length, 2, "bundle must contain ONLY [victimHash, backrunTx] — zero feeder tx");
    assert.equal(servoSent[0]!.txs[0], victimHash);
    const parsedServoBackrun = ethers.Transaction.from(servoSent[0]!.txs[1]!);
    assert.equal(parsedServoBackrun.to?.toLowerCase(), EXECUTOR);

    // 3F. Direct defense-in-depth checks on routeBucketBWaveBySource & channel executors:
    // - Shadow mode does not live-submit on live mevExec/servoExec
    // - Direct titan-eu call is refused
    // - Cross-source wave mismatch throws hard error!
    const sampleBWave = repMev.bucketB!.bestBWave!;
    const shadowBlocked = await routeBucketBWaveBySource({
      tx: mevTx,
      wave: sampleBWave,
      overlay: { streamName: "bombora" },
      checkOverlayStillValid: () => null,
      pammOverlayDryRun: true,
      mevBlockerExecutor: mevExec,
    });
    assert.equal(shadowBlocked, false, "shadow mode must not live-submit Bucket B");
    const directTitanBlocked = await routeBucketBWaveBySource({
      tx: mevTx,
      wave: sampleBWave,
      overlay: { streamName: "titan-eu" },
      checkOverlayStillValid: () => null,
      pammOverlayDryRun: false,
      mevBlockerExecutor: mevExec,
    });
    assert.equal(directTitanBlocked, false, "routeBucketBWaveBySource must refuse titan-eu even if called directly");
    await assert.rejects(
      mevExec.submitEvaluatedWave({ ...sampleBWave, victimSource: "servo" }),
      /MEV Blocker channel isolation violation/,
    );
    await assert.rejects(
      servoExec.submitEvaluatedWave({ ...sampleBWave, victimSource: "mev-blocker" }),
      /SERVO channel isolation violation/,
    );
  } finally {
    if (prevPermitPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPermitPath;
    if (prevPermitId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevPermitId;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("4. mev-blocker-channel.ts & backrunPolicy support targetBlockSpan=3 (N+1..N+3, shared nonce, compounded +12.5%/block headroom)", async () => {
  // Policy default and explicit overrides
  assert.equal(backrunPolicy({}).mevBlockerTargetBlockSpan, 3);
  assert.equal(resolveBackrunChannelConfig({ channel: "mev-blocker", env: {} }).targetBlockSpan, 3);
  assert.equal(
    resolveBackrunChannelConfig({ channel: "mev-blocker", env: { SEARCHER_MEV_BLOCKER_TARGET_BLOCK_SPAN: "2" } })
      .targetBlockSpan,
    2,
  );
  assert.equal(
    resolveBackrunChannelConfig({ channel: "mev-blocker", env: { SEARCHER_BACKRUN_TARGET_BLOCK_SPAN: "1" } })
      .targetBlockSpan,
    1,
  );
  assert.throws(
    () => backrunPolicy({ SEARCHER_MEV_BLOCKER_TARGET_BLOCK_SPAN: "4" }),
    /invalid backrun mev-blocker target block span/,
  );

  // Live-signing MevBlockerExecutor with targetBlockSpan=3 covering lagged head 26685415 -> [26685416, 26685417, 26685418]
  const wallet = new ethers.Wallet("0x" + "77".repeat(32));
  const EXECUTOR = "0x9999999999999999999999999999999999999999";
  const sent: Array<{ txs: readonly string[]; blockNumber: number; replacementUuid?: string }> = [];
  const cancelled: string[] = [];
  const transport: MevBlockerBundleTransport = {
    endpointUrl: "wss://searchers.mevblocker.io",
    isConnected: () => true,
    async sendBundleOverWs(params) {
      sent.push({ txs: params.txs, blockNumber: params.blockNumber, replacementUuid: params.replacementUuid });
      return `0x${params.blockNumber.toString(16).padStart(64, "0")}`;
    },
    async cancelBundleOverWs(uuid) {
      cancelled.push(uuid);
      return true;
    },
  };

  let nonceReads = 0;
  const exec = new MevBlockerExecutor({
    transport,
    dryRun: false,
    allowLiveSubmission: true,
    targetBlockSpan: 3,
    signerPrivateKey: wallet.privateKey,
    executorAddress: EXECUTOR,
    minNetProfitWei: 1_000_000_000_000n,
    getOwnerNonce: async () => {
      nonceReads++;
      return 218;
    },
    getOwnerBalanceWei: async () => 50_000_000_000_000_000n,
  });
  assert.equal(exec.targetBlockSpan, 3);

  const baseFee0 = 1_000_000_000n; // 1.000 gwei -> +12.5% = 1.125 gwei -> +12.5% = 1.265625 gwei
  const gasUsed = 300_000n;
  const baseCost0 = gasUsed * baseFee0;
  const gross = 2_000_000_000_000_000n; // 0.002 ETH
  const bid0 = ((gross - baseCost0) * 9500n) / 10_000n;
  const net0 = gross - baseCost0 - bid0;
  const victimHash = "0x" + "ab".repeat(32);

  const wave: BackrunEvaluatedWave = {
    wave: 1,
    victimTxHash: victimHash,
    victimSource: "mev-blocker",
    targetBlock: 26_685_416,
    originHeadNumber: 26_685_415,
    replacementUuid: `${victimHash}:26685416`,
    edgeIds: ["e1", "e2"],
    amountInWeth: E18,
    profitToken: WETH,
    expectedGrossProfitRaw: gross,
    bribeMode: "coinbase-transfer",
    maxPriorityFeePerGas: 0n,
    fastV3SweepSupported: true,
    preWethBalance: 1n,
    executeCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
    sweepCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
    expectedGrossProfitWeth: gross,
    expectedBaseGasCostWei: baseCost0,
    coinbaseBidWei: bid0,
    expectedNetProfitWei: net0,
    gasUsed,
    nextBaseFeePerGas: baseFee0,
    evalMs: 25,
  };

  // Verify backrunTargets produces 3 targets cleanly (and 1 when checkQuoteValidity is set)
  assert.equal(backrunTargets(wave, 3, 1_000_000_000_000n).length, 3);
  assert.equal(
    backrunTargets({ ...wave, checkQuoteValidity: () => null }, 3, 1_000_000_000_000n).length,
    1,
    "finite overlay with checkQuoteValidity must stay strictly N+1",
  );

  const res = await exec.submitEvaluatedWave(wave);
  assert.equal(res.accepted, true);
  assert.equal(nonceReads, 1, "all 3 blocks must share a single frozen nonce read");
  assert.equal(sent.length, 3, "targetBlockSpan=3 must submit N+1, N+2, and N+3");
  assert.deepEqual(
    sent.map((s) => s.blockNumber).sort((a, b) => a - b),
    [26_685_416, 26_685_417, 26_685_418],
  );
  assert.deepEqual(
    sent.map((s) => s.replacementUuid).sort(),
    [`${victimHash}:26685416`, `${victimHash}:26685417`, `${victimHash}:26685418`],
  );

  for (const s of sent) {
    assert.equal(s.txs.length, 2, "each target bundle must be strictly [victimHash, backrunTx]");
    assert.equal(s.txs[0], victimHash);
  }
  const tx0 = ethers.Transaction.from(sent.find((s) => s.blockNumber === 26_685_416)!.txs[1]!);
  const tx1 = ethers.Transaction.from(sent.find((s) => s.blockNumber === 26_685_417)!.txs[1]!);
  const tx2 = ethers.Transaction.from(sent.find((s) => s.blockNumber === 26_685_418)!.txs[1]!);
  assert.equal(tx0.nonce, 218);
  assert.equal(tx1.nonce, 218);
  assert.equal(tx2.nonce, 218, "all 3 consecutive blocks MUST share identical nonce to prevent double execution");
  assert.equal(tx0.maxFeePerGas, 1_000_000_000n);
  assert.equal(tx1.maxFeePerGas, 1_125_000_000n);
  assert.equal(tx2.maxFeePerGas, 1_265_625_000n, "N+3 must compound worst-case EIP-1559 +12.5% baseFee twice");

  // Advancing canonical head to 26685416 cancels ONLY N+1, leaving N+2 and N+3 active!
  const evicted = await exec.cancelExpiredBundles(26_685_416);
  assert.equal(evicted, 1);
  assert.deepEqual(cancelled, [`${victimHash}:26685416`]);
});

test("5. All 5 backrun sources are REQUIRED (no silent drops of servo/mev-share) with explicit emergency --no-servo/--no-mev-share opt-out", () => {
  assert.equal(
    PRODUCTION_LIVE_STRATEGY_MATRIX.backrun.backrunTrigger,
    "mev-blocker,public-mempool,builder-state-stream,servo,mev-share",
  );
  assert.deepEqual(
    PRODUCTION_ORDERFLOW_SOURCE_REGISTRY.servo.requiredForStrategies,
    ["backrun", "backrun-all", "backrun-pamm"],
  );
  assert.deepEqual(
    PRODUCTION_ORDERFLOW_SOURCE_REGISTRY["mev-share"].requiredForStrategies,
    ["backrun", "backrun-all", "backrun-pamm"],
  );
  assert.deepEqual(resolveStrategyOrderflowSources("backrun"), [
    "mev-blocker",
    "public-mempool",
    "builder-state-stream",
    "servo",
    "mev-share",
  ]);
  assert.deepEqual(resolveStrategyOrderflowSources("backrun-pamm"), [
    "mev-blocker",
    "public-mempool",
    "builder-state-stream",
    "servo",
    "mev-share",
  ]);
  assert.deepEqual(resolveStrategyOrderflowSources("backrun-all"), [
    "mev-blocker",
    "public-mempool",
    "servo",
    "mev-share",
  ]);

  const defaultEnv = buildStrategyLiveBackrunEnv("backrun", "/tmp/run-5src");
  assert.equal(
    defaultEnv.SEARCHER_BACKRUN_TRIGGER,
    "mev-blocker,public-mempool,builder-state-stream,servo,mev-share",
  );
  assert.equal(defaultEnv.SEARCHER_SERVO_SHADOW_LOG, "/tmp/run-5src/backrun-servo-shadow.jsonl");
  assert.equal(defaultEnv.SEARCHER_MEV_SHARE_SHADOW_LOG, "/tmp/run-5src/backrun-mev-share-shadow.jsonl");

  // Fails closed if SERVO_API_KEY is missing unless explicitly opted out via --no-servo
  const ownerKey = "0x" + "11".repeat(32);
  const mevKey = "0x" + "22".repeat(24);
  const servoKey = "62305f56-be99-490d-abb2-6cbaf8dbef21";
  assert.throws(
    () => buildClientCredentialPayload("backrun", { OWNER_PRIVATE_KEY: ownerKey, MEV_BLOCKER_KEY: mevKey }),
    /SERVO_API_KEY/,
  );
  const fullCreds = buildClientCredentialPayload("backrun", {
    OWNER_PRIVATE_KEY: ownerKey,
    MEV_BLOCKER_KEY: mevKey,
    SERVO_API_KEY: servoKey,
  });
  assert.equal(fullCreds.SERVO_API_KEY, servoKey);

  // Emergency opt-out cleanly disables servo while keeping mev-share active
  const noServoDisabled = resolveDisabledOrderflowSources("backrun", { enableServo: false });
  assert.deepEqual(noServoDisabled, ["servo"]);
  const noServoEnv = buildStrategyLiveBackrunEnv("backrun", "/tmp/run-noservo", {
    disabledOrderflowSources: noServoDisabled,
  });
  assert.equal(
    noServoEnv.SEARCHER_BACKRUN_TRIGGER,
    "mev-blocker,public-mempool,builder-state-stream,mev-share",
  );
  assert.equal(noServoEnv.SEARCHER_SERVO_SHADOW_LOG, undefined);
  assert.equal(noServoEnv.SEARCHER_MEV_SHARE_SHADOW_LOG, "/tmp/run-noservo/backrun-mev-share-shadow.jsonl");
  const noServoCreds = buildClientCredentialPayload(
    "backrun",
    { OWNER_PRIVATE_KEY: ownerKey, MEV_BLOCKER_KEY: mevKey, SERVO_API_KEY: servoKey },
    { disabledOrderflowSources: noServoDisabled },
  );
  assert.equal(noServoCreds.SERVO_API_KEY, undefined);
});

test("6. victim-evaluator aligns per-channel maxCycles (Backrun=10 cap 12, State-Stream=5 cap 6) and balanced shortQuota=min(4,floor(maxCycles/2)) + deep 2-hop protection", () => {
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BACKRUN_MAX_CYCLES, "10");
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STATE_STREAM_MAX_CYCLES, "5");
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STATE_STREAM_ALLOW_ETHGAS, "0");

  const defaultPolicy = backrunPolicy({});
  assert.equal(defaultPolicy.maxCyclesToEvaluate, 10);
  assert.equal(defaultPolicy.stateStreamMaxCyclesToEvaluate, 5);
  const customPolicy = backrunPolicy({
    SEARCHER_BACKRUN_MAX_CYCLES: "12",
    SEARCHER_STATE_STREAM_MAX_CYCLES: "6",
  });
  assert.equal(customPolicy.maxCyclesToEvaluate, 12);
  assert.equal(customPolicy.stateStreamMaxCyclesToEvaluate, 6);
  assert.throws(() => backrunPolicy({ SEARCHER_BACKRUN_MAX_CYCLES: "13" }), /SEARCHER_BACKRUN_MAX_CYCLES/);
  assert.throws(() => backrunPolicy({ SEARCHER_STATE_STREAM_MAX_CYCLES: "7" }), /SEARCHER_STATE_STREAM_MAX_CYCLES/);

  const mkDummyEval = (maxCyclesToEvaluate?: number, stateStreamMaxCyclesToEvaluate?: number) =>
    new VictimOverlayEvaluator({
      rpc: { postBatch: async () => [], postSingle: async () => ({ id: 1, result: [] }) },
      graph: new BackrunOverlayGraph({ hopTokensPerStep: 0 }),
      classifyVictimLogs: () => ({
        triggeredEdgeIds: [],
        directPhysicalEdgeIds: [],
        dependencyEdgeIds: [],
        rawTouchedEdgeIds: [],
        rawTouchedPoolKeys: [],
        rawTouchedAddresses: [],
      }),
      getOwnerAvailableEthWei: () => E18,
      ...(maxCyclesToEvaluate !== undefined ? { maxCyclesToEvaluate } : {}),
      ...(stateStreamMaxCyclesToEvaluate !== undefined ? { stateStreamMaxCyclesToEvaluate } : {}),
    }) as unknown as { maxCyclesToEvaluate: number; stateStreamMaxCyclesToEvaluate: number };

  assert.equal(mkDummyEval().maxCyclesToEvaluate, 10, "default Backrun maxCyclesToEvaluate must be 10");
  assert.equal(mkDummyEval(12).maxCyclesToEvaluate, 12);
  assert.equal(mkDummyEval(99).maxCyclesToEvaluate, 12, "maxCyclesToEvaluate must clamp at 12");
  assert.equal(mkDummyEval().stateStreamMaxCyclesToEvaluate, 5, "default State-Stream maxCycles must be 5");
  assert.equal(mkDummyEval(10, 6).stateStreamMaxCyclesToEvaluate, 6);
  assert.equal(mkDummyEval(10, 99).stateStreamMaxCyclesToEvaluate, 6, "stateStreamMaxCyclesToEvaluate must clamp at 6");

  // 1) Thin-pool crowding counterexample: 10 thin dust pools (500..1400 bps, 0.001 ETH capacity)
  //    ranked ahead of 2 deep public 2-hop pools (150 bps & 120 bps, 100 ETH & 50 ETH capacity).
  const capByEdge = new Map<string, bigint>();
  const candidates: Array<{ startToken: string; edgeIds: readonly string[]; spreadBps: number }> = [];
  for (let i = 0; i < 10; i++) {
    const id = `thin-dust-${i}`;
    capByEdge.set(id, 1_000_000_000_000_000n); // 0.001 ETH dust
    candidates.push({ startToken: WETH, edgeIds: ["victim-edge", id], spreadBps: 1400 - i * 80 });
  }
  capByEdge.set("deep-pool-11b815ef", 100n * E18);
  capByEdge.set("deep-pool-ba9abfdf", 50n * E18);
  candidates.push({ startToken: WETH, edgeIds: ["victim-edge", "deep-pool-11b815ef"], spreadBps: 150 });
  candidates.push({ startToken: WETH, edgeIds: ["victim-edge", "deep-pool-ba9abfdf"], spreadBps: 120 });

  const selected = selectShortProtectedR3aCycles(
    candidates,
    10,
    { getCycleCapacityWeth: (c) => capByEdge.get(c.edgeIds[1]!) ?? 0n },
  );
  assert.equal(selected.length, 10);
  const selectedIds = selected.map((c) => c.edgeIds[1]);
  assert.ok(selectedIds.includes("deep-pool-11b815ef"), "top deep 2-hop cycle MUST be protected against thin-pool crowding");
  assert.ok(selectedIds.includes("deep-pool-ba9abfdf"), "second deep 2-hop cycle MUST be protected against thin-pool crowding");

  // 2) Balanced shortQuota = min(4, floor(maxCycles / 2)):
  //    6 high-spread 4-6 hop long cycles (including Curve 4-hop) + 6 lower-spread 2-3 hop short cycles.
  //    At maxCycles=10: shortQuota=4 (keeps top 4 short incl. deep 2-hop) AND keeps ALL 6 long cycles!
  //    At maxCycles=5 (State-Stream): shortQuota=2 (keeps 2 short) AND keeps top 3 long cycles!
  const balanced = [
    { startToken: WETH, edgeIds: ["l4-a", "c1", "c2", "c3"], spreadBps: 900 },
    { startToken: WETH, edgeIds: ["l4-curve", "c1", "c2", "c3"], spreadBps: 850 },
    { startToken: WETH, edgeIds: ["l5-a", "c1", "c2", "c3", "c4"], spreadBps: 800 },
    { startToken: WETH, edgeIds: ["l5-b", "c1", "c2", "c3", "c4"], spreadBps: 750 },
    { startToken: WETH, edgeIds: ["l6-a", "c1", "c2", "c3", "c4", "c5"], spreadBps: 700 },
    { startToken: WETH, edgeIds: ["l6-b", "c1", "c2", "c3", "c4", "c5"], spreadBps: 650 },
    { startToken: WETH, edgeIds: ["s3-a", "x", "y"], spreadBps: 400 },
    { startToken: WETH, edgeIds: ["s3-b", "x", "y"], spreadBps: 350 },
    { startToken: WETH, edgeIds: ["s2-a", "x"], spreadBps: 300 },
    { startToken: WETH, edgeIds: ["s2-b", "x"], spreadBps: 250 },
    { startToken: WETH, edgeIds: ["s2-c", "x"], spreadBps: 200 },
    { startToken: WETH, edgeIds: ["s2-deep", "x"], spreadBps: 150 },
  ];
  const seats10 = selectShortProtectedR3aCycles(balanced, 10, {
    getCycleCapacityWeth: (c) => (c.edgeIds[0] === "s2-deep" ? 100n * E18 : E18),
  });
  assert.equal(seats10.length, 10);
  const shortIn10 = seats10.filter((c) => c.edgeIds.length <= 3);
  const longIn10 = seats10.filter((c) => c.edgeIds.length >= 4);
  assert.equal(shortIn10.length, 4, "maxCycles=10 must allocate shortQuota=4 short cycles");
  assert.equal(longIn10.length, 6, "maxCycles=10 must leave 6 guaranteed slots for high-spread 4-6 hop cycles");
  assert.ok(seats10.some((c) => c.edgeIds[0] === "l4-curve"), "Curve 4-hop cycle MUST receive an R3a seat");
  assert.ok(seats10.some((c) => c.edgeIds[0] === "s2-deep"), "deep 2-hop cycle MUST receive a protected short seat");

  const seats5 = selectShortProtectedR3aCycles(balanced, 5);
  assert.equal(seats5.length, 5);
  assert.equal(seats5.filter((c) => c.edgeIds.length <= 3).length, 2, "State-Stream maxCycles=5 must reserve shortQuota=2");
  assert.equal(seats5.filter((c) => c.edgeIds.length >= 4).length, 3, "State-Stream maxCycles=5 must keep top 3 long cycles");
});

test("7. PendingVictimReevalQueue re-evaluates still-pending large-swap victims up to dH=2, prunes mined txs, and dedups per (txHash, headNumber)", () => {
  const queue = new PendingVictimReevalQueue({ maxPerBlock: 3, maxTotal: 6, maxDeltaBlocks: 2 });
  const mkPending = (suffix: string, source: "public-mempool" | "mev-blocker" | "servo" = "public-mempool"): BackrunPendingTxEvent => ({
    source,
    receivedAtMs: 1_766_000_000_000,
    hash: ("0x" + suffix.repeat(64)).slice(0, 66),
    from: "0x" + "11".repeat(20),
    to: "0x" + "22".repeat(20),
    data: "0x128acb08",
    value: "0x0",
    gas: "0x5208",
    nonce: "0x1",
  });

  const txLargeA = mkPending("a", "public-mempool");
  const txLargeB = mkPending("b", "mev-blocker");
  const txSmallC = mkPending("c", "servo");
  const txReverted = mkPending("d", "public-mempool");

  assert.equal(
    queue.recordEvaluatedVictim({ tx: txLargeA, originHeadNumber: 100, impactedEdgeCount: 4, bestGrossWeth: 15_000_000_000_000_000n, outcome: "evaluated" }),
    true,
  );
  assert.equal(
    queue.recordEvaluatedVictim({ tx: txLargeB, originHeadNumber: 100, impactedEdgeCount: 2, bestGrossWeth: 8_000_000_000_000_000n, outcome: "evaluated" }),
    true,
  );
  assert.equal(
    queue.recordEvaluatedVictim({ tx: txSmallC, originHeadNumber: 100, impactedEdgeCount: 1, bestGrossWeth: 0n, outcome: "no_profitable_cycle" }),
    true,
  );
  // Terminal reverted / nonce-too-low victims must NOT be queued
  assert.equal(
    queue.recordEvaluatedVictim({ tx: txReverted, originHeadNumber: 100, impactedEdgeCount: 3, bestGrossWeth: 0n, outcome: "victim_reverted" }),
    false,
  );

  // Head 101 (dH = 1): txLargeB was mined in block 101 -> pruned; txLargeA & txSmallC re-evaluated highest-EV first!
  const due101 = queue.collectDueForHead(101, new Set([txLargeB.hash]));
  assert.deepEqual(
    due101.map((t) => t.hash),
    [txLargeA.hash, txSmallC.hash],
  );
  // Calling again at same head 101 MUST dedup strictly to []
  assert.deepEqual(queue.collectDueForHead(101), []);

  // Head 102 (dH = 2): still pending -> re-evaluated one final time!
  const due102 = queue.collectDueForHead(102);
  assert.deepEqual(
    due102.map((t) => t.hash),
    [txLargeA.hash, txSmallC.hash],
  );

  // Head 103 (dH = 3 > maxDeltaBlocks=2): expired and evicted cleanly!
  const due103 = queue.collectDueForHead(103);
  assert.deepEqual(due103, []);
  assert.equal(queue.size, 0);
});

test("8. ethgas stays opt-in via SEARCHER_STATE_STREAM_ALLOW_ETHGAS=1 (Bombora ONLY, NEVER Titan EU) while DEFAULT_STATE_STREAM_BUILDER_NAMES remains 5 Bombora-confirmed builders", () => {
  assert.deepEqual(
    DEFAULT_STATE_STREAM_BUILDER_NAMES,
    ["bombora", "titan", "buildernet", "quasar", "eureka"],
    "default Bombora builder allowlist MUST stay strictly at the 5 Bombora-confirmed builders",
  );
  assert.deepEqual(DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES, ["titan-eu"]);
  assert.deepEqual(resolveStateStreamBuilderNames({}), DEFAULT_STATE_STREAM_BUILDER_NAMES);
  assert.deepEqual(resolveStateStreamBuilderNames({ SEARCHER_STATE_STREAM_ALLOW_ETHGAS: "0" }), DEFAULT_STATE_STREAM_BUILDER_NAMES);
  assert.deepEqual(
    resolveStateStreamBuilderNames({ SEARCHER_STATE_STREAM_ALLOW_ETHGAS: "1" }),
    ["bombora", "titan", "buildernet", "quasar", "eureka", "ethgas"],
    "explicit opt-in SEARCHER_STATE_STREAM_ALLOW_ETHGAS=1 adds ethgas on Bombora stream",
  );
  // Default Bombora endpoints MUST NOT include ethgas; opt-in env MUST include ethgas; Titan EU MUST NEVER include ethgas even with opt-in!
  assert.deepEqual(
    resolveStreamBuilderEndpoints(undefined, false, {}).map((b) => b.name),
    ["bombora", "titan", "buildernet", "quasar", "eureka"],
  );
  assert.deepEqual(
    resolveStreamBuilderEndpoints(undefined, false, { SEARCHER_STATE_STREAM_ALLOW_ETHGAS: "1" }).map((b) => b.name),
    ["bombora", "titan", "buildernet", "quasar", "eureka", "ethgas"],
  );
  assert.deepEqual(
    resolveStreamBuilderEndpoints(undefined, true, { SEARCHER_STATE_STREAM_ALLOW_ETHGAS: "1" }).map((b) => b.name),
    ["titan-eu"],
    "Titan EU stream MUST NEVER include ethgas even when SEARCHER_STATE_STREAM_ALLOW_ETHGAS=1",
  );
  for (const excluded of ["btcs", "zeus", "ultrasound", "vbuilder", "boba"]) {
    assert.ok(!resolveStateStreamBuilderNames({ SEARCHER_STATE_STREAM_ALLOW_ETHGAS: "1" }).includes(excluded));
    assert.ok(!DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES.includes(excluded));
  }
  const ethgasEp = resolveConfiguredBuilderEndpoints("ethgas")[0]!;
  assert.equal(ethgasEp.url, "https://originator.orderflow.ethgas.com/v1");
  assert.deepEqual(
    shapeBuilderBundleWirePayload(ethgasEp, {
      txs: ["0x02f800"],
      blockNumber: "0x1972fe8",
      replacementUuid: "00000000-0000-4000-8000-000000000001",
    }),
    { txs: ["0x02f800"], blockNumber: "0x1972fe8" },
  );
  assert.equal(
    shapeBuilderBundleWirePayload(ethgasEp, {
      txs: ["0x02f800"],
      blockNumber: "0x1972fe8",
      revertingTxHashes: ["0x" + "11".repeat(32)],
    }),
    null,
  );
});

test("9. P0-3: cached sql-topology-cache.json marks Curve coins edge fastReady (0-RPC compile) AND VictimOverlayEvaluator never drops slowWrapperCycles", async () => {
  // Part A: Curve 0x3df02124 with cached coins() in sql-topology-cache.json -> 0-RPC direct trial + isEdgeFastReady === true
  const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
  const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
  const CURVE_POOL = "0x000000000000000000000000000000000000c0de";
  const EXECUTOR = "0x1000000000000000000000000000000000000001";
  const ORIGIN = "0x2000000000000000000000000000000000000002";
  const mod = sqlSelectorModules.get("0x3df02124")!;
  assert.ok(mod, "Curve 0x3df02124 selector module must be registered");
  const curveEdge: SqlPriceEdge = {
    chainId: 1,
    selector: "0x3df02124",
    poolAddress: CURVE_POOL,
    tokenIn: DAI,
    tokenOut: WBTC,
    candidateInstanceKey: `sql:0x3df02124:${CURVE_POOL}:${DAI}:${WBTC}`,
    lastSeenBlock: 26685410,
    txCount: 5,
    poolId: null,
    poolNamespace: null,
    tokenInId: null,
    tokenOutId: null,
    familyIds: [selectorNativeFamilyId(mod.definition)],
  };
  const src = { number: 26685410, hash: "0x" + "55".repeat(32), generation: 1 };
  const specs = collectCandidateImmutableTopologyCalls({
    definition: mod.definition,
    edge: curveEdge,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
  });
  assert.ok(specs.length >= 3, "Curve 0x3df02124 must declare immutable coins() static calls");

  const curveIface = new Interface([
    "function coins(uint256) view returns (address)",
    "function coins(int128) view returns (address)",
  ]);
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  const topoObj: Record<string, string> = {};
  for (const s of specs) {
    const parsed = curveIface.parseTransaction({ data: s.calldata })!;
    const idx = Number(parsed.args[0]);
    const coin = idx === 0 ? DAI : idx === 1 ? USDC : WBTC;
    topoObj[`${s.target}:${s.calldata}`] = abiCoder.encode(["address"], [coin]).toLowerCase();
  }

  // Without topology cache: NOT cached static topology and NOT in trials.ids
  const uncachedPrep = await prepareSqlSourceStartupInputs({
    edges: [curveEdge],
    source: src,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    concurrency: 1,
    cachedTopologyValues: new Map(),
  });
  assert.equal(uncachedPrep.trials.isCachedStaticTopologyEdge?.(curveEdge.candidateInstanceKey), false);
  await uncachedPrep.trials.prepareQuote?.(new Set([curveEdge.candidateInstanceKey]), src);
  assert.equal(uncachedPrep.trials.ids.has(curveEdge.candidateInstanceKey), false);

  // With sql-topology-cache.json on disk: isCachedStaticTopologyEdge === true AND 0-RPC direct compile succeeds!
  const tmpDir = mkdtempSync(join(tmpdir(), "propamm-topo-cache-"));
  try {
    const cachePath = join(tmpDir, "sql-topology-cache.json");
    writeFileSync(cachePath, JSON.stringify({ format: "sql-topology-fold-cache/v1", topo: topoObj, v4: {} }), "utf8");
    const loaded = loadSqlImmutableTopologyCache(cachePath);
    assert.equal(loaded.size, Object.keys(topoObj).length);

    const cachedPrep = await prepareSqlSourceStartupInputs({
      edges: [curveEdge],
      source: src,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      concurrency: 1,
      topologyCacheFile: cachePath,
    });
    assert.equal(
      cachedPrep.trials.isCachedStaticTopologyEdge?.(curveEdge.candidateInstanceKey),
      true,
      "Curve edge with all coins() cached in sql-topology-cache.json MUST report isCachedStaticTopologyEdge=true",
    );
    await cachedPrep.trials.prepareQuote?.(new Set([curveEdge.candidateInstanceKey]), src);
    assert.equal(
      cachedPrep.trials.ids.has(curveEdge.candidateInstanceKey),
      true,
      "Curve edge with cached sql-topology-cache.json MUST compile via 0-RPC direct trial",
    );

    // Verify BackrunRouteCompilerImpl.isEdgeFastReady honours isCachedStaticTopologyReady
    const g = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
    const te: TokenEdge = {
      id: curveEdge.candidateInstanceKey,
      canonicalEdgeId: curveEdge.candidateInstanceKey,
      adapterId: "selector-3df02124",
      familyId: "selector-3df02124",
      protocol: "curve",
      instanceKey: CURVE_POOL,
      poolId: CURVE_POOL,
      poolKey: CURVE_POOL,
      target: CURVE_POOL,
      tokenIn: WETH,
      tokenOut: USDC,
      conversion: true,
      leavesStandingPosition: false,
      slotKind: "swap",
      stateResourceKey: `pool:${CURVE_POOL}`,
      direction: "0->1",
    } as unknown as TokenEdge;
    g.applyPricing({
      sourceBlock: src.number,
      sourceBlockHash: src.hash,
      generation: src.generation,
      graph: { edges: Object.freeze([te]) },
      effectiveMids: {
        source: src,
        reference: "default" as const,
        referenceWethInput: 1n,
        complete: true,
        wallMs: 0,
        rows: new Map([
          [
            te.id,
            {
              edgeId: te.id,
              status: "quoted" as const,
              effectiveMid: 3_000_000_000 / Number(E18),
              amountIn: E18,
              amountOut: 3_000_000_000n,
              instanceKey: CURVE_POOL,
              tokenIn: WETH,
              tokenOut: USDC,
            },
          ],
        ]),
      } as never,
    } as never);
    const slowCompiler = new BackrunRouteCompilerImpl({
      graph: g,
      getFundingSession: () => undefined,
      getLegSession: () => undefined,
      isFastLegReady: () => false,
      tokenEdgeById: new Map([[te.id, te]]),
      executorAddress: EXECUTOR,
      ownerAddress: ORIGIN,
    });
    assert.equal(slowCompiler.isEdgeFastReady(te.id), false);

    const cachedTopoCompiler = new BackrunRouteCompilerImpl({
      graph: g,
      getFundingSession: () => undefined,
      getLegSession: () => undefined,
      isFastLegReady: () => false,
      isCachedStaticTopologyReady: (id) => Boolean(cachedPrep.trials.isCachedStaticTopologyEdge?.(id)),
      tokenEdgeById: new Map([[te.id, te]]),
      executorAddress: EXECUTOR,
      ownerAddress: ORIGIN,
    });
    assert.equal(
      cachedTopoCompiler.isEdgeFastReady(te.id),
      true,
      "BackrunRouteCompilerImpl.isEdgeFastReady MUST return true when edge topology is cached",
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // Part B: VictimOverlayEvaluator MUST NOT drop slowWrapperCycles when fastDistinctCycles is non-empty!
  const TOK_A = "0x3000000000000000000000000000000000000001";
  const TOK_B = "0x3000000000000000000000000000000000000002";
  const P_VICTIM = "0x4000000000000000000000000000000000000001";
  const P_FAST = "0x4000000000000000000000000000000000000002";
  const P_CURVE_1 = "0x4000000000000000000000000000000000000003";
  const P_CURVE_2 = "0x4000000000000000000000000000000000000004";
  const P_CURVE_3 = "0x4000000000000000000000000000000000000005";
  const graphB = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const mkTokenEdge = (id: string, pool: string, tokenIn: string, tokenOut: string): TokenEdge => ({
    id,
    canonicalEdgeId: id,
    adapterId: `test:${id}`,
    familyId: "test",
    protocol: "test",
    instanceKey: pool,
    poolId: pool,
    poolKey: pool,
    target: pool,
    tokenIn,
    tokenOut,
    conversion: true,
    leavesStandingPosition: false,
    slotKind: "swap",
    stateResourceKey: `pool:${pool}`,
    direction: "0->1",
  } as unknown as TokenEdge);
  const eVictim = mkTokenEdge("victim:weth->usdc", P_VICTIM, WETH, USDC);
  const eFastBack = mkTokenEdge("fast:usdc->weth", P_FAST, USDC, WETH);
  const eCurve1 = mkTokenEdge("slow-curve-1:usdc->a", P_CURVE_1, USDC, TOK_A);
  const eCurve2 = mkTokenEdge("slow-curve-2:a->b", P_CURVE_2, TOK_A, TOK_B);
  const eCurve3 = mkTokenEdge("slow-curve-3:b->weth", P_CURVE_3, TOK_B, WETH);
  const baseRows = new Map<string, { edge: TokenEdge; amountIn: bigint; amountOut: bigint }>([
    [eVictim.id, { edge: eVictim, amountIn: E18, amountOut: 1000n * 10n ** 6n }],
    [eFastBack.id, { edge: eFastBack, amountIn: 1000n * 10n ** 6n, amountOut: (E18 * 10_050n) / 10_000n }], // +50 bps fast 2-hop
    [eCurve1.id, { edge: eCurve1, amountIn: 1000n * 10n ** 6n, amountOut: E18 }],
    [eCurve2.id, { edge: eCurve2, amountIn: E18, amountOut: E18 }],
    [eCurve3.id, { edge: eCurve3, amountIn: E18, amountOut: (E18 * 10_800n) / 10_000n }], // +800 bps slow Curve 4-hop!
  ]);
  graphB.applyPricing({
    sourceBlock: src.number,
    sourceBlockHash: src.hash,
    generation: src.generation,
    graph: { edges: Object.freeze([eVictim, eFastBack, eCurve1, eCurve2, eCurve3]) },
    effectiveMids: {
      source: src,
      reference: "default" as const,
      referenceWethInput: 1n,
      complete: true,
      wallMs: 0,
      rows: new Map(
        [...baseRows.entries()].map(([id, r]) => [
          id,
          {
            edgeId: id,
            status: "quoted" as const,
            effectiveMid: Number(r.amountOut) / Number(r.amountIn),
            amountIn: r.amountIn,
            amountOut: r.amountOut,
            instanceKey: r.edge.poolKey,
            tokenIn: r.edge.tokenIn,
            tokenOut: r.edge.tokenOut,
          },
        ]),
      ),
    } as never,
  } as never);

  const preparedIds = new Set<string>();
  const compiledCycles: string[][] = [];
  const evaluator = new VictimOverlayEvaluator({
    rpc: {
      postBatch: async () => [
        {
          id: 1,
          result: [{ calls: [{ status: "0x1", logs: [{ address: P_VICTIM, topics: [], data: "0x" }] }] }],
        },
      ],
      postSingle: async () => ({ id: 1, result: [] }),
    },
    graph: graphB,
    classifyVictimLogs: () => ({
      triggeredEdgeIds: [eVictim.id],
      directPhysicalEdgeIds: [eVictim.id],
      dependencyEdgeIds: [],
      rawTouchedEdgeIds: [eVictim.id],
      rawTouchedPoolKeys: [P_VICTIM],
      rawTouchedAddresses: [P_VICTIM],
    }),
    routeCompiler: {
      ownerAddress: ORIGIN,
      executorAddress: EXECUTOR,
      // Explicitly mark ALL Curve edges as NOT fast-ready while 2-hop fastBack IS fast-ready!
      isEdgeFastReady: (id) => id === eVictim.id || id === eFastBack.id,
      prepareEdges: async (ids) => {
        for (const id of ids) preparedIds.add(id);
      },
      compileQuoteProbeItem: () => null,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds }) => {
        compiledCycles.push([...edgeIds]);
        return null;
      },
    },
    getOwnerAvailableEthWei: () => E18,
    maxHops: 4,
    maxCyclesToEvaluate: 10,
  });

  const nonEmptyStateDiff: SanitizedStateDiffOverrides = {
    [P_VICTIM]: {
      stateDiff: {
        ["0x" + "00".repeat(32)]: "0x" + "01".repeat(32),
      },
    },
  };
  // Directly invoke evaluateStateOverride with preCachedQuotes to exercise executeOverlayBucket
  // with both fast 2-hop and slow Curve 4-hop cycles!
  await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head: {
      number: 26685410,
      hash: "0x" + "55".repeat(32),
      timestamp: 1_766_000_000,
      baseFeePerGas: 1_000_000_000n,
    },
    stateDiff: nonEmptyStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: eVictim.id, amountIn: E18, amountOut: 1050n * 10n ** 6n }],
  });

  assert.ok(
    preparedIds.has(eCurve1.id) && preparedIds.has(eCurve2.id) && preparedIds.has(eCurve3.id),
    `slowWrapperCycles (Curve 4-hop) MUST NOT be dropped when fastDistinctCycles is non-empty; prepared=${[...preparedIds].join(",")}`,
  );
  assert.ok(
    compiledCycles.some((c) => c.includes(eCurve1.id)),
    "Curve 4-hop slow-wrapper cycle MUST enter R3a compilation alongside the fast 2-hop cycle",
  );
  assert.ok(
    compiledCycles.some((c) => c.includes(eFastBack.id)),
    "Fast 2-hop cycle MUST also enter R3a compilation",
  );
});

test("Astra P0 #10: resolvePublicMempoolWsUrl ignores Unix IPC head-feed paths and derives ws:// from rpcUrl", () => {
  assert.equal(
    resolvePublicMempoolWsUrl(
      { SEARCHER_LIVE_WS_URL: "ipc:///tmp/reth.ipc" },
      "http://127.0.0.1:8545",
      "/tmp/reth.ipc",
    ),
    "ws://127.0.0.1:8545",
  );
  assert.equal(
    resolvePublicMempoolWsUrl(
      { MAINNET_WS_URL: "/mnt/reth/reth.ipc" },
      "https://rpc.example.invalid",
      "ipc:///mnt/reth/reth.ipc",
    ),
    "wss://rpc.example.invalid",
  );
  assert.equal(
    resolvePublicMempoolWsUrl(
      { SEARCHER_PUBLIC_MEMPOOL_WS_URL: "ws://127.0.0.1:8546", SEARCHER_LIVE_WS_URL: "ipc:///tmp/reth.ipc" },
      "http://127.0.0.1:8545",
      "ipc:///tmp/reth.ipc",
    ),
    "ws://127.0.0.1:8546",
  );
});
