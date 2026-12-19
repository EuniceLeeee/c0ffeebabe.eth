process.env.SEARCHER_FAMILY_SELECTOR_DF791E50_ENABLED = "1";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, ZeroAddress, id } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import type { EffectivePricingInput } from "../blockscan-effective-mid.js";
import type { StartupNodeInvocation, StartupNodeSimulation } from "../blockscan-startup-node-simulation.js";

const [
  { compileSelectorExecutionSource, readSelectorTouchedSourceSync, readSelectorProgramSourcesSync },
  { readBlockTouchedStateKeys },
  { buildEffectiveMids, effectiveRowExecutionVerified },
  { createBlockScanStartupExecutionPreflight },
  { BlockScanSimRejectCache },
  { touchedPoolKey },
  { buildSqlEdgeLiveProducer, sqlSelectorModules },
  { sqlDirectionId },
  { resolveSqlOracleTouchDependencies, resolveDeclarativeTraceProbeCalls },
  { createStrictCentralAdapterRuntime },
  { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG: catalog },
  { readSelectorDiscoveryRuleHash },
  { normalizeSelectorNativeExecutionDefinition },
  { compileSqlExecutionParamPlan },
  { validateSqlExecutionParamHints },
  { selectExecutionPrograms },
  { issueSelectorCurrentSourceRoutes },
] = await Promise.all([
  import("../build-selector-execution-source.js"),
  import("../blockscan-touched-state.js"),
  import("../blockscan-effective-mid.js"),
  import("../blockscan-startup-execution-preflight.js"),
  import("../blockscan-sim-reject-cache.js"),
  import("../pool-leg-refresh.js"),
  import("../sql-edge-live-producer.js"),
  import("../sql-edge-price-index.js"),
  import("../sql-oracle-touch-dependencies.js"),
  import("../strict-central-adapter-runtime.js"),
  import("../venues/production-family-composition.js"),
  import("../venues/selector-discovery-rule-hash.js"),
  import("../venues/selector-native-definition.js"),
  import("../venues/selector-native-execution-param-plan.js"),
  import("../venues/selector-native-sql-param-hints.js"),
  import("../venues/selector-program-role.js"),
  import("../venues/selector-source-issued-route.js"),
]);

const abi = AbiCoder.defaultAbiCoder();
const addr = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const b32 = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const padAddr = (a: string) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();

test("selector directory header 'oracle' method in execution.source.json pairs 1-to-1 with touched.json probes and supports logScopes-only touched.json", async () => {
  const dirUrl = new URL("../venues/selector-native/selector-df791e50-family/", import.meta.url);
  const scriptsUrl = new URL("../../../../scripts/", import.meta.url);
  const execSrc = JSON.parse(readFileSync(new URL("execution.source.json", dirUrl), "utf8"));
  const idSrc = JSON.parse(readFileSync(new URL("identity.source.json", dirUrl), "utf8"));
  const touchedSrc = readSelectorTouchedSourceSync(dirUrl);
  const programSources = readSelectorProgramSourcesSync(dirUrl);
  const generated = JSON.parse(readFileSync(new URL("selector-df791e50.json", dirUrl), "utf8"));
  const ruleHash = await readSelectorDiscoveryRuleHash(dirUrl, scriptsUrl);

  assert(touchedSrc, "selector-df791e50-family must own touched.json");
  assert.deepEqual(execSrc.state.on, ["call-target", "log-emitter", "asset-transfer-endpoint", "oracle"]);

  // 4-arg compilation auto-loads touched.json
  const compiledAuto = compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources);
  assert.deepEqual(generated, compiledAuto);

  const normalized = normalizeSelectorNativeExecutionDefinition(compiledAuto);
  assert.deepEqual(normalized.directState?.on, ["call-target", "log-emitter", "asset-transfer-endpoint", "oracle"]);
  assert.equal(normalized.oracleTouch?.format, "selector-touched/v1");

  // Header declares 'oracle' without touched.json probes -> rejected
  assert.throws(
    () => compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources, null),
    /oracle/,
  );

  // touched.json probes supplied when header omits 'oracle' -> rejected
  const execWithoutOracle = {
    ...execSrc,
    state: { ...execSrc.state, on: ["call-target", "log-emitter", "asset-transfer-endpoint"] },
  };
  assert.throws(
    () => compileSelectorExecutionSource(execWithoutOracle, ruleHash, idSrc, programSources, touchedSrc),
    /oracle/,
  );

  // logScopes-only touched.json (WITHOUT probes and WITHOUT state.on 'oracle') MUST compile cleanly
  // into `touchedScopes` while leaving `oracleTouch === undefined`!
  const logScopesOnlyCompiled = compileSelectorExecutionSource(
    execWithoutOracle,
    ruleHash,
    idSrc,
    programSources,
    {
      format: "selector-touched/v1",
      selector: "0xdf791e50",
      logScopes: [
        {
          address: "0x00000000000000000000000000000000000000aa",
          scopeKind: "pool-id-address",
          idFormat: "address-word",
          settlementBalanceOnly: true,
          rules: [{ kind: "topic-address-word", topicIndex: 1, topics: ["0x" + "12".repeat(32)] }],
        },
      ],
    },
  );
  const logScopesOnlyNorm = normalizeSelectorNativeExecutionDefinition(logScopesOnlyCompiled);
  assert.equal(logScopesOnlyNorm.oracleTouch, undefined, "logScopes-only family must NOT be marked oracleTouch");
  assert.equal(logScopesOnlyNorm.touchedScopes?.logScopes?.length, 1);

  // Legacy format selector-oracle-touch/v1 is strictly rejected (no legacy compat)
  assert.throws(
    () =>
      compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources, {
        ...touchedSrc,
        format: "selector-oracle-touch/v1",
      }),
    /selector-touched\/v1/,
  );

  // Real logScopes-only family (e.g. UniV4 0x48c89491 without 'oracle' in state.on) auto-loads touched.json cleanly
  const v4DirUrl = new URL("../venues/selector-native/selector-48c89491-family/", import.meta.url);
  const v4Exec = JSON.parse(readFileSync(new URL("execution.source.json", v4DirUrl), "utf8"));
  const v4Id = JSON.parse(readFileSync(new URL("identity.source.json", v4DirUrl), "utf8"));
  const v4Progs = readSelectorProgramSourcesSync(v4DirUrl);
  const v4RuleHash = await readSelectorDiscoveryRuleHash(v4DirUrl, scriptsUrl);
  const v4Compiled = compileSelectorExecutionSource(v4Exec, v4RuleHash, v4Id, v4Progs);
  assert.equal(v4Compiled.oracleTouch, undefined);
  assert.ok(Array.isArray(v4Compiled.touchedScopes?.logScopes) && v4Compiled.touchedScopes.logScopes.length >= 10);

  // Direct IR normalization also enforces 1-to-1 pairing
  const { oracleTouch: _omit, ...withoutOracleIr } = generated;
  assert.throws(() => normalizeSelectorNativeExecutionDefinition(withoutOracleIr), /oracle/);
  assert.throws(
    () =>
      normalizeSelectorNativeExecutionDefinition({
        ...generated,
        directState: { ...generated.directState, on: ["call-target", "log-emitter", "asset-transfer-endpoint"] },
      }),
    /oracle/,
  );

  // Uniform SQL param hints accept both current digest and pre-oracle table digest
  const edge = {
    chainId: 1,
    selector: "0xdf791e50",
    poolAddress: addr(50),
    tokenIn: addr(51),
    tokenOut: addr(52),
    poolId: null,
    poolNamespace: null,
  };
  const { oracleTouch: _omitNorm, ...withoutOracleNorm } = normalized;
  const baseDef = normalizeSelectorNativeExecutionDefinition({
    ...withoutOracleNorm,
    directState: { ...normalized.directState!, on: normalized.directState!.on.filter(k => k !== "oracle") },
  });
  const preOracleSha = createHash("sha256").update(JSON.stringify(baseDef)).digest("hex");
  const currentSha = createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
  assert.notEqual(preOracleSha, currentSha);

  const plan = compileSqlExecutionParamPlan(normalized);
  assert.equal(plan.recipes.length, 1);
  const recipes = plan.recipes.map(({ index, requirements }) => ({
    index,
    observed: [],
    missing: requirements
      .filter(r => !r.sources.some(s => ["runtime", "edge", "fixed"].includes(s.kind)))
      .map(r => r.key),
  }));

  for (const definitionSha256 of [currentSha, preOracleSha]) {
    const validated = validateSqlExecutionParamHints({
      definition: normalized,
      edge,
      evidence: {
        consensus: "uniform",
        definitionSha256,
        recipes,
        txHash: b32(77),
        callPath: "0",
        innerSwapPath: null,
      },
    });
    assert.equal(validated?.recipes.length, 1);
  }
  assert.throws(
    () =>
      validateSqlExecutionParamHints({
        definition: normalized,
        edge,
        evidence: {
          consensus: "uniform",
          definitionSha256: "0".repeat(64),
          recipes,
          txHash: b32(77),
          callPath: "0",
          innerSwapPath: null,
        },
      }),
    /SQL parameter evidence/,
  );
});

test("resolveSqlOracleTouchDependencies evaluates compiled oracle.json probes across Beefy V2, Beefy V1, and Metronome without binding stateless routers", async () => {
  const mod = sqlSelectorModules.get("0xdf791e50")!;
  assert(mod.definition.domain !== "funding" && mod.definition.directState?.on.includes("oracle") && mod.definition.oracleTouch);
  const decls = new Map([["0xdf791e50", mod.definition.oracleTouch]]);

  const beefyV1 = "0x8d6ce71ab8c98299c1956247ca9aaec080dd2df3";
  const beefyV2 = "0x0000830df56616d58976a12d19d283b40e25beef";
  const metronome = "0x3364f53cb866762aef66deef2a6b1a17c1f17f46";
  const swapRouter02 = "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45";
  const curveRouterNg = "0xf0d4c12a5768d806021f80a262b4d39d26c58b8d";
  const balancerVault = "0xba12222222228d8ba445958a75a0704d566bf2c8";

  const beefyOracle = addr(0x201);
  const feedProxyA = addr(0x202);
  const aggregatorA = addr(0x203);
  const twapPool = addr(0x204);
  const quoteToken = addr(0x205);
  const feedProxyQuote = addr(0x206);
  const aggregatorQuote = addr(0x207);
  const v3Factory = addr(0x208);
  const v3Pool = addr(0x209);
  const curvePool1 = addr(0x20a);
  const curvePool2 = addr(0x20b);
  const balPoolAddr = addr(0x20c);
  const balPoolId = (balPoolAddr + "000200000000000000000123").toLowerCase();
  const masterOracle = addr(0x20d);
  const synthOracle = addr(0x20e);
  const msEthSpotPool = addr(0x20f);
  const traceAggregator = addr(0x210);
  const subImpl = addr(0x211);

  const tokA = addr(0x301);
  const tokB = addr(0x302);
  const tokC = addr(0x303);
  const tokD = addr(0x304);

  const oracleIface = new Interface([
    "function oracle() view returns (address)",
    "function subOracle(address) view returns (address impl, bytes payload)",
    "function aggregator() view returns (address)",
    "function swapInfo(address, address) view returns (address router, bytes data)",
    "function factory() view returns (address)",
    "function getPool(address, address, uint24) view returns (address)",
    "function masterOracle() view returns (address)",
    "function defaultOracle() view returns (address)",
    "function oracles(address) view returns (address)",
    "function quoteSwapIn(address, address, uint256) view returns (uint256, uint256)",
    "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum))",
    "function swap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData), (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance), uint256 limit, uint256 deadline)",
  ]);

  const mkEdge = (poolAddress: string, tokenIn: string, tokenOut: string) => {
    const row = {
      candidateInstanceKey: "",
      chainId: 1 as const,
      selector: "0xdf791e50",
      poolAddress,
      poolId: null,
      poolNamespace: null,
      tokenIn,
      tokenOut,
      tokenInId: null,
      tokenOutId: null,
    };
    row.candidateInstanceKey = sqlDirectionId(row);
    return row;
  };

  const edgeV2V3 = mkEdge(beefyV2, tokA, tokB);
  const edgeV1Curve = mkEdge(beefyV1, tokB, tokC);
  const edgeV1BalDelegate = mkEdge(beefyV1, tokC, tokD);
  const edgeMetronome = mkEdge(metronome, ADDR.WETH.toLowerCase(), tokD);

  const v3Path = tokA + "0001f4" + tokB.slice(2);
  const exactInputData = oracleIface.encodeFunctionData("exactInput", [
    { path: v3Path, recipient: beefyV2, amountIn: 1n, amountOutMinimum: 0n },
  ]);

  const curveWords = Array.from({ length: 11 }, (_, idx) =>
    idx === 1 ? curvePool1 : idx === 3 ? curvePool2 : idx % 2 === 0 ? tokB : ZeroAddress,
  );
  const curveCalldata =
    "0x371dc447" +
    curveWords.map(w => w.slice(2).padStart(64, "0")).join("") +
    "0".repeat(64 * 6);

  const delegateData = "0xdf791e50" + abi.encode(["address", "address", "uint256"], [tokC, tokD, 0n]).slice(2);
  const balSwapData = oracleIface.encodeFunctionData("swap", [
    { poolId: balPoolId, kind: 0, assetIn: tokC, assetOut: tokD, amount: 1n, userData: "0x" },
    { sender: beefyV2, fromInternalBalance: false, recipient: beefyV2, toInternalBalance: false },
    0n,
    1n,
  ]);

  const call = async (toRaw: string, dataRaw: string): Promise<string> => {
    const to = toRaw.toLowerCase();
    const data = dataRaw.toLowerCase();
    const sel = data.slice(0, 10);

    if (to === beefyV2 && sel === oracleIface.getFunction("oracle")!.selector) return padAddr(beefyOracle);
    if (to === beefyOracle && sel === oracleIface.getFunction("subOracle")!.selector) {
      const [token] = oracleIface.decodeFunctionData("subOracle", data) as unknown as [string];
      const t = token.toLowerCase();
      if (t === tokA || t === tokC) {
        return oracleIface.encodeFunctionResult("subOracle", [subImpl, padAddr(feedProxyA)]);
      }
      if (t === tokB || t === tokD) {
        const twapPayload = abi.encode(["address[]", "address[]", "uint32[]"], [[quoteToken], [twapPool], [1800]]);
        return oracleIface.encodeFunctionResult("subOracle", [subImpl, twapPayload]);
      }
      if (t === quoteToken) {
        return oracleIface.encodeFunctionResult("subOracle", [subImpl, padAddr(feedProxyQuote)]);
      }
    }
    if (to === feedProxyA && sel === oracleIface.getFunction("aggregator")!.selector) return padAddr(aggregatorA);
    if (to === feedProxyQuote && sel === oracleIface.getFunction("aggregator")!.selector) return padAddr(aggregatorQuote);
    if (to === beefyV2 && sel === oracleIface.getFunction("swapInfo")!.selector) {
      const [inTok, outTok] = oracleIface.decodeFunctionData("swapInfo", data) as unknown as [string, string];
      if (inTok.toLowerCase() === tokA && outTok.toLowerCase() === tokB) {
        return oracleIface.encodeFunctionResult("swapInfo", [swapRouter02, exactInputData]);
      }
      if (inTok.toLowerCase() === tokC && outTok.toLowerCase() === tokD) {
        return oracleIface.encodeFunctionResult("swapInfo", [balancerVault, balSwapData]);
      }
    }
    if (to === swapRouter02 && sel === oracleIface.getFunction("factory")!.selector) return padAddr(v3Factory);
    if (to === v3Factory && sel === oracleIface.getFunction("getPool")!.selector) return padAddr(v3Pool);

    if (to === beefyV1 && sel === oracleIface.getFunction("swapInfo")!.selector) {
      const [inTok, outTok] = oracleIface.decodeFunctionData("swapInfo", data) as unknown as [string, string];
      if (inTok.toLowerCase() === tokB && outTok.toLowerCase() === tokC) {
        return oracleIface.encodeFunctionResult("swapInfo", [curveRouterNg, curveCalldata]);
      }
      if (inTok.toLowerCase() === tokC && outTok.toLowerCase() === tokD) {
        return oracleIface.encodeFunctionResult("swapInfo", [beefyV2, delegateData]);
      }
    }

    if (to === metronome && sel === oracleIface.getFunction("masterOracle")!.selector) return padAddr(masterOracle);
    if (to === masterOracle && sel === oracleIface.getFunction("defaultOracle")!.selector) return padAddr(synthOracle);
    if (to === synthOracle && sel === "0x2954018c") return padAddr(msEthSpotPool);

    throw Object.assign(new Error("execution reverted: unmocked call"), { code: "CALL_EXCEPTION" });
  };

  const traceCall = async (toRaw: string, dataRaw: string) => {
    if (toRaw.toLowerCase() === metronome && dataRaw.toLowerCase().startsWith(oracleIface.getFunction("quoteSwapIn")!.selector)) {
      return {
        type: "STATICCALL",
        to: metronome,
        input: dataRaw,
        calls: [
          { type: "STATICCALL", to: swapRouter02, input: "0x12345678" },
          { type: "STATICCALL", to: tokD, input: "0x313ce567" },
          { type: "STATICCALL", to: traceAggregator, input: "0xfeaf968c" },
        ],
      };
    }
    return null;
  };

  const resolved = await resolveSqlOracleTouchDependencies({
    edges: [edgeV2V3, edgeV1Curve, edgeV1BalDelegate, edgeMetronome],
    declarationsBySelector: decls,
    call,
    traceCall,
  });

  const addrsOf = (k: string) => new Set((resolved.get(k) ?? []).filter(x => !x.poolId).map(x => x.poolAddress));

  const v2Set = addrsOf(edgeV2V3.candidateInstanceKey);
  for (const expected of [beefyOracle, feedProxyA, aggregatorA, twapPool, feedProxyQuote, aggregatorQuote, v3Pool]) {
    assert(v2Set.has(expected), `Beefy V2 missing ${expected}`);
  }
  assert(!v2Set.has(swapRouter02), "stateless SwapRouter02 must not be bound");

  const v1CurveSet = addrsOf(edgeV1Curve.candidateInstanceKey);
  assert.deepEqual(v1CurveSet, new Set([curvePool1, curvePool2]));
  assert(!v1CurveSet.has(curveRouterNg), "stateless CurveRouterNG must not be bound");

  const v1DelTouches = resolved.get(edgeV1BalDelegate.candidateInstanceKey) ?? [];
  assert(
    v1DelTouches.some(t => t.poolAddress === balancerVault && t.poolId === balPoolId),
    "delegated Balancer route must bind (balancerVault, poolId)",
  );
  assert(!addrsOf(edgeV1BalDelegate.candidateInstanceKey).has(balancerVault), "BalancerVault must not be bound unscoped");
  assert(!addrsOf(edgeV1BalDelegate.candidateInstanceKey).has(beefyV2), "delegated BeefyV2 router must stay scoped to edge");
  assert(addrsOf(edgeV1BalDelegate.candidateInstanceKey).has(balPoolAddr));
  assert(addrsOf(edgeV1BalDelegate.candidateInstanceKey).has(aggregatorA));

  const metSet = addrsOf(edgeMetronome.candidateInstanceKey);
  assert.deepEqual(metSet, new Set([masterOracle, synthOracle, msEthSpotPool, traceAggregator]));
});

test("live SQL producer + refresh plan + buildEffectiveMids isolate oracle/underlying touches per legId on shared 0xdf791e50 contract", async () => {
  const selector = "0xdf791e50";
  const def = sqlSelectorModules.get(selector)!.definition;
  assert(def.domain === "protocol");
  const programKey = selectExecutionPrograms(def)[0]!.programKey;
  const funding = catalog.listAll().find(f => f.plugin.manifest.domain === "funding")!.plugin.manifest;

  const weth = ADDR.WETH.toLowerCase();
  const tokA = addr(0x401);
  const tokB = addr(0x402);
  const sharedSwapper = "0x8d6ce71ab8c98299c1956247ca9aaec080dd2df3";
  const aggLeg1 = addr(0x501);
  const curveLeg1 = addr(0x502);
  const balVault = "0xba12222222228d8ba445958a75a0704d566bf2c8";
  const balPoolIdLeg2 = ("0x" + addr(0x503).slice(2) + "000200000000000000000099").toLowerCase();
  const balPoolIdOther = ("0x" + addr(0x504).slice(2) + "0002000000000000000000aa").toLowerCase();
  const statelessRouter = "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45";
  const owner = addr(0x601);
  const executor = addr(0x602);
  const source100 = { number: 100, generation: 100, hash: b32(100) };

  const mkRow = (ti: string, to: string) => {
    const row = {
      candidateInstanceKey: "",
      chainId: 1 as const,
      selector,
      poolAddress: sharedSwapper,
      poolId: null,
      poolNamespace: null,
      tokenIn: ti,
      tokenOut: to,
      tokenInId: null,
      tokenOutId: null,
    };
    row.candidateInstanceKey = sqlDirectionId(row);
    return row;
  };
  const edge1 = mkRow(weth, tokA);
  const edge2 = mkRow(weth, tokB);
  const edges = [edge1, edge2];

  const synthIface = new Interface(["function doesSyntheticTokenExist(address) view returns (bool)"]);
  const materialized = (
    await Promise.all(
      edges.map(async edge => {
        const issued = await issueSelectorCurrentSourceRoutes({
          catalog,
          definition: def,
          edge,
          source: source100,
          executor,
          transactionOrigin: owner,
          programKey,
          readCode: async () => "0x6000",
          read: async (_to, data) => {
            const parsed = synthIface.parseTransaction({ data })!;
            return synthIface.encodeFunctionResult(parsed.fragment, [true]);
          },
        });
        assert.equal(issued.alternatives.length, 1, issued.issues.join("; "));
        return issued.alternatives.map(a => ({ ...a, sqlEdgeKey: edge.candidateInstanceKey }));
      }),
    )
  ).flat();

  const sqlExtraPoolTouches = new Map([
    [
      edge1.candidateInstanceKey,
      [{ poolAddress: aggLeg1 }, { poolAddress: curveLeg1 }],
    ],
    [
      edge2.candidateInstanceKey,
      [{ poolAddress: balVault, poolId: balPoolIdLeg2, activity: { on: ["pool-id-event"] as const, assets: [] } }],
    ],
  ]);

  const producer = buildSqlEdgeLiveProducer({
    source: source100,
    currentHead: 100,
    edges,
    swapTableSha256: "a".repeat(64),
    fundingAssets: [
      {
        familyId: funding.familyId,
        asset: weth,
        binding: { chainId: 1, provider: addr(0x701), asset: weth, selector: "0x01020304", signature: "synthetic()" },
      },
    ],
    fundingTableSha256: "0".repeat(64),
    unavailable: [],
    materialized,
    sqlExtraPoolTouches,
  });

  const root = producer.runtimeRoot;
  const gEdge1 = producer.graph.find(e => e.canonicalEdgeId === edge1.candidateInstanceKey)!;
  const gEdge2 = producer.graph.find(e => e.canonicalEdgeId === edge2.candidateInstanceKey)!;
  assert(gEdge1 && gEdge2);
  assert.equal(gEdge1.stateResourceKey, gEdge2.stateResourceKey);

  const balEventIface = new Interface([
    "event Swap(bytes32 indexed poolId, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut)",
  ]);
  const answerUpdatedTopic = id("AnswerUpdated(int256,uint256,uint256)");

  type LogEntry = { address: string; topics: readonly string[]; data: string };
  const readTouched = async (blockNum: number, prevSource: { number: number; hash: string; generation: number }, logs: readonly LogEntry[]) => {
    const blockHash = b32(blockNum);
    const parentHash = b32(blockNum - 1);
    const header = { hash: blockHash, parentHash, transactionHashes: [], passiveTouchedAddresses: [] as readonly string[] };
    const provider = {
      async getLogs(f: { blockHash: string } | { fromBlock: number; toBlock: number }) {
        assert("blockHash" in f);
        return f.blockHash === blockHash ? logs.map(l => ({ ...l, blockHash })) : [];
      },
      async send() {
        throw new Error("offline test");
      },
    };
    return readBlockTouchedStateKeys(
      provider,
      blockNum,
      sharedSwapper,
      header,
      { previousSource: prevSource, readHeader: async n => ({ hash: b32(n), parentHash: b32(n - 1), transactionHashes: [], passiveTouchedAddresses: [] }) },
      root.resolveBlockTouchedStateKeys,
      { mode: "logs" },
    );
  };

  const quotedEdges: string[] = [];
  const neverRead = async (): Promise<never> => {
    throw new Error("offline test");
  };
  const centralRuntime = createStrictCentralAdapterRuntime({
    executor,
    transactionOrigin: owner,
    generationFence: { assertCurrent() {} },
    provider: { call: neverRead, getCode: neverRead, getStorage: neverRead },
  });
  const sim = Object.assign(
    async (q: StartupNodeInvocation) => {
      const mult = BigInt(q.source.number);
      const out = q.amount * mult;
      return {
        kind: "success" as const,
        receipts: [
          { hop: -1, amountIn: q.amount, amountSpent: q.amount, amountOut: q.amount },
          { hop: 0, amountIn: q.amount, amountSpent: q.amount, amountOut: out },
        ],
        returnData: "0x",
        gasUsed: 1n,
        targetBlock: q.source.number + 1,
        scriptHash: b32(999),
        inputFundingMode: "native-prefix" as const,
        simulationMs: 1,
        nodeQueueMs: 0,
      };
    },
    { stats: () => ({ requests: 1, retries: 0, simulations: 1, headers: 1, maxCuIn1000Ms: 1 }) },
  ) as StartupNodeSimulation;
  const preflight = createBlockScanStartupExecutionPreflight({
    executor,
    transactionOrigin: owner,
    simRejects: new BlockScanSimRejectCache(),
    concurrency: 1,
    simulateStandalone: sim,
  });

  const pricingIndex = root.pricingIndex();
  const runBlock = async (
    blockNum: number,
    prevSnap?: Awaited<ReturnType<typeof buildEffectiveMids>>,
    touched?: ReadonlySet<string>,
    plan?: ReturnType<typeof root.sqlPoolPriceRefreshPlan>,
  ) => {
    const src = { number: blockNum, hash: b32(blockNum), generation: blockNum };
    const session = await root.createSession({
      kind: "exact",
      source: src,
      runtime: centralRuntime,
      fundingAssets: [],
      requiredEdgeIds: new Set([edge1.candidateInstanceKey, edge2.candidateInstanceKey]),
    });
    const pricing: EffectivePricingInput = {
      sourceBlock: blockNum,
      sourceBlockHash: src.hash,
      generation: blockNum,
      graph: { edges: producer.graph },
      mids: new Map(),
      coverage: { resolvedEdgeKeys: [] },
      pricingStateKeyByEdgeKey: pricingIndex.stateKeyByEdgeKey,
    };
    return buildEffectiveMids({
      pricing,
      previous: prevSnap,
      touchedStateKeys: touched,
      ...(plan ? { poolPriceRefreshPlan: plan } : {}),
      weth,
      fixedWethInput: 10n,
      maxInputPathHops: 4,
      gasCostWei: null,
      enumerationSpreadBps: 0,
      concurrency: 1,
      control: {},
      quote: async q => {
        quotedEdges.push(String(q.edge.canonicalEdgeId));
        return preflight.quoteEffective({
          ...q,
          edges: producer.graph,
          prepareQuote: async () => {},
          sessionFor: () => session,
        });
      },
    });
  };

  // Block 100: cold startup quotes both edges
  const snap100 = await runBlock(100);
  assert.equal(quotedEdges.length, 2);
  quotedEdges.length = 0;

  // Block 101: stateless router log + unrelated Balancer pool Swap -> 0 refreshes!
  const otherBalSwap = {
    address: balVault,
    ...balEventIface.encodeEventLog("Swap", [balPoolIdOther, weth, tokB, 10n, 10n]),
  };
  const routerLog = { address: statelessRouter, topics: [id("Routed(uint256)")], data: b32(1) };
  const touched101 = await readTouched(101, source100, [otherBalSwap, routerLog]);
  const plan101 = root.sqlPoolPriceRefreshPlan(touched101, source100, { number: 101, hash: b32(101) })!;
  assert(plan101);
  assert.equal(plan101.shouldRefresh(gEdge1), false);
  assert.equal(plan101.shouldRefresh(gEdge2), false);
  assert.equal(plan101.candidateRefreshEdgeIds!(producer.graph)?.size, 0);
  const snap101 = await runBlock(101, snap100, touched101, plan101);
  assert.deepEqual(quotedEdges, []);

  // Block 102: Chainlink AnswerUpdated on aggLeg1 -> refreshes ONLY edge1, NOT edge2!
  const src101 = { number: 101, hash: b32(101), generation: 101 };
  const oracleLog = { address: aggLeg1, topics: [answerUpdatedTopic, b32(2000), b32(55)], data: b32(102) };
  assert.deepEqual(root.sqlPoolTouches({ kind: "log", ...oracleLog }).touchedPoolKeys, [touchedPoolKey(aggLeg1)]);
  const touched102 = await readTouched(102, src101, [oracleLog]);
  const plan102 = root.sqlPoolPriceRefreshPlan(touched102, src101, { number: 102, hash: b32(102) })!;
  assert.equal(plan102.reasonFor(gEdge1), "pool");
  assert.equal(plan102.shouldRefresh(gEdge1), true);
  assert.equal(plan102.shouldRefresh(gEdge2), false);
  assert.deepEqual([...(plan102.candidateRefreshEdgeIds!(producer.graph) ?? [])], [edge1.candidateInstanceKey]);
  const snap102 = await runBlock(102, snap101, touched102, plan102);
  assert.deepEqual(quotedEdges, [edge1.candidateInstanceKey]);
  assert(effectiveRowExecutionVerified(snap102, snap102.rows.get(edge1.candidateInstanceKey)!, gEdge1));
  assert.equal(snap102.rows.get(edge1.candidateInstanceKey)!.amountOut, 1020n);
  quotedEdges.length = 0;

  // Block 103: Balancer Swap on balPoolIdLeg2 -> refreshes ONLY edge2, NOT edge1!
  const src102 = { number: 102, hash: b32(102), generation: 102 };
  const balSwapLeg2 = {
    address: balVault,
    ...balEventIface.encodeEventLog("Swap", [balPoolIdLeg2, weth, tokB, 10n, 10n]),
  };
  assert.deepEqual(root.sqlPoolTouches({ kind: "log", ...balSwapLeg2 }).touchedPoolKeys, [
    touchedPoolKey(balVault, balPoolIdLeg2),
  ]);
  const touched103 = await readTouched(103, src102, [balSwapLeg2]);
  const plan103 = root.sqlPoolPriceRefreshPlan(touched103, src102, { number: 103, hash: b32(103) })!;
  assert.equal(plan103.reasonFor(gEdge2), "pool");
  assert.equal(plan103.shouldRefresh(gEdge2), true);
  assert.equal(plan103.shouldRefresh(gEdge1), false);
  assert.deepEqual([...(plan103.candidateRefreshEdgeIds!(producer.graph) ?? [])], [edge2.candidateInstanceKey]);
  const snap103 = await runBlock(103, snap102, touched103, plan103);
  assert.deepEqual(quotedEdges, [edge2.candidateInstanceKey]);
  assert(effectiveRowExecutionVerified(snap103, snap103.rows.get(edge2.candidateInstanceKey)!, gEdge2));
  assert.equal(snap103.rows.get(edge2.candidateInstanceKey)!.amountOut, 1030n);
});

test("resolveSqlOracleTouchDependencies resolves oracle-getters probes when edge endpoint is native ETH (0x0)", async () => {
  const def = sqlSelectorModules.get("0x2d59d767")?.definition;
  assert(def?.oracleTouch, "expected 0x2d59d767 oracleTouch declaration");

  const pool = addr(0x701);
  const usdc = addr(0x702);
  const priceOracle = addr(0x703);
  const usdcVault = addr(0x704);
  const wethVault = addr(0x705);
  const feedProxy = addr(0x706);
  const feedAgg = addr(0x707);

  const probeIface = new Interface([
    "function getPriceOracle() view returns (address)",
    "function assetOf(address) view returns (address)",
    "function getSourceOfAsset(address) view returns (address)",
    "function aggregator() view returns (address)",
  ]);
  const weth = ADDR.WETH.toLowerCase();

  const resolved = await resolveSqlOracleTouchDependencies({
    edges: [
      {
        candidateInstanceKey: "native-eth-edge",
        selector: "0x2d59d767",
        poolAddress: pool,
        tokenIn: "0x0000000000000000000000000000000000000000",
        tokenOut: usdc,
      },
    ],
    declarationsBySelector: new Map([["0x2d59d767", def.oracleTouch]]),
    call: async (toRaw, dataRaw) => {
      const to = toRaw.toLowerCase();
      const data = dataRaw.toLowerCase();
      if (to === pool && data === probeIface.encodeFunctionData("getPriceOracle").toLowerCase()) {
        return probeIface.encodeFunctionResult("getPriceOracle", [priceOracle]);
      }
      if (to === pool && data === probeIface.encodeFunctionData("assetOf", [usdc]).toLowerCase()) {
        return probeIface.encodeFunctionResult("assetOf", [usdcVault]);
      }
      if (to === pool && data === probeIface.encodeFunctionData("assetOf", [weth]).toLowerCase()) {
        return probeIface.encodeFunctionResult("assetOf", [wethVault]);
      }
      if (to === priceOracle && data === probeIface.encodeFunctionData("getSourceOfAsset", [usdc]).toLowerCase()) {
        return probeIface.encodeFunctionResult("getSourceOfAsset", [feedProxy]);
      }
      if (to === feedProxy && data === probeIface.encodeFunctionData("aggregator").toLowerCase()) {
        return probeIface.encodeFunctionResult("aggregator", [feedAgg]);
      }
      throw new Error("reverted");
    },
  });

  const touches = new Set((resolved.get("native-eth-edge") ?? []).map(t => t.poolAddress));
  assert.deepEqual(touches, new Set([priceOracle, usdcVault, wethVault, feedProxy, feedAgg]));
});

test("resolveSqlOracleTouchDependencies resolves $tokenIn and $tokenOut getter targets and skips native ETH (0x0) endpoints", async () => {
  const pool = addr(0x711);
  const wrappedToken = addr(0x712);
  const underlyingPool = addr(0x713);
  const activeMarket = addr(0x714);
  const weth = ADDR.WETH.toLowerCase();

  const probeIface = new Interface([
    "function activeMarket() view returns (address)",
    "function liquidityPool() view returns (address)",
  ]);

  const resolved = await resolveSqlOracleTouchDependencies({
    edges: [
      {
        candidateInstanceKey: "wrapped-to-weth",
        selector: "0x6c08c57e",
        poolAddress: pool,
        tokenIn: wrappedToken,
        tokenOut: weth,
      },
      {
        candidateInstanceKey: "native-to-wrapped",
        selector: "0x6c08c57e",
        poolAddress: pool,
        tokenIn: "0x0000000000000000000000000000000000000000",
        tokenOut: wrappedToken,
      },
    ],
    declarationsBySelector: new Map([
      [
        "0x6c08c57e",
        {
          format: "selector-oracle-touch/v1",
          probes: [
            {
              id: "token-endpoint-getters",
              kind: "oracle-getters",
              rootCalls: [
                { to: "$pool", call: "function activeMarket() view returns (address)" },
                { to: "$tokenIn", call: "function liquidityPool() view returns (address)" },
                { to: "$tokenOut", call: "function liquidityPool() view returns (address)" },
              ],
            },
          ],
        },
      ],
    ]),
    call: async (toRaw, dataRaw) => {
      const to = toRaw.toLowerCase();
      const data = dataRaw.toLowerCase();
      assert.notEqual(to, "0x0000000000000000000000000000000000000000", "must skip native ETH 0x0 getter target");
      if (to === pool && data === probeIface.encodeFunctionData("activeMarket").toLowerCase()) {
        return probeIface.encodeFunctionResult("activeMarket", [activeMarket]);
      }
      if (to === wrappedToken && data === probeIface.encodeFunctionData("liquidityPool").toLowerCase()) {
        return probeIface.encodeFunctionResult("liquidityPool", [underlyingPool]);
      }
      throw new Error("reverted");
    },
  });

  assert.deepEqual(
    new Set((resolved.get("wrapped-to-weth") ?? []).map(t => t.poolAddress)),
    new Set([activeMarket, underlyingPool]),
  );
  assert.deepEqual(
    new Set((resolved.get("native-to-wrapped") ?? []).map(t => t.poolAddress)),
    new Set([activeMarket, underlyingPool]),
  );
});

test("resolveDeclarativeTraceProbeCalls executes pure JSON V4 touched.json traceProbes bidirectionally with precompile filtering and fan-out guard", async () => {
  const pm = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const cur0 = addr(0x801);
  const cur1 = addr(0x802);
  // Low 14 bits: 0x0008 = BEFORE_SWAP_RETURNS_DELTA (custom-curve hook)
  const customHook = "0x35fa67540000000000000000000000000000e888";
  const singletonHook = "0x999999990000000000000000000000000000a888";
  const standardHook = "0x1111111100000000000000000000000000000040"; // bit 0x0008 unset
  const underlyingV3A = addr(0x901);
  const underlyingV3B = addr(0x902);
  const underlyingDir2 = addr(0x903);
  const precompile04 = addr(4);

  const mkV4Edge = (id: string, hook: string, fee: number, tickSpacing: number, tokenIn = cur0, tokenOut = cur1) => ({
    candidateInstanceKey: id,
    selector: "0x48c89491",
    poolAddress: pm,
    tokenIn,
    tokenOut,
    hookData: "0x",
    executionParamEvidence: {
      consensus: "uniform" as const,
      definitionSha256: "0".repeat(64),
      txHash: b32(99),
      callPath: "0",
      innerSwapPath: null,
      recipes: [
        {
          programKey: "v4-test",
          observed: [
            { key: "descriptor.poolKey.currency0", value: cur0 },
            { key: "descriptor.poolKey.currency1", value: cur1 },
            { key: "descriptor.poolKey.fee", value: String(fee) },
            { key: "descriptor.poolKey.tickSpacing", value: String(tickSpacing) },
            { key: "descriptor.poolKey.hooks", value: hook },
          ],
        },
      ],
    },
  });

  // 2 edges for dedicated customHook (<=16), 18 edges for giant singletonHook (>16), 1 standardHook, 1 nonzero-fee hook, 1 undeclared family control
  const nonzeroFeeHook = customHook.replace("e888", "c888");
  const edges = [
    mkV4Edge("custom-dir0", customHook, 0, 1, cur0, cur1),
    mkV4Edge("custom-dir1", customHook, 0, 1, cur1, cur0),
    mkV4Edge("standard-hook", standardHook, 0, 1),
    mkV4Edge("nonzero-fee", nonzeroFeeHook, 3000, 60),
    ...Array.from({ length: 18 }, (_, i) => mkV4Edge(`singleton-${i}`, singletonHook, 0, 1)),
    {
      candidateInstanceKey: "control-univ3",
      selector: "0x128acb08",
      poolAddress: addr(0x777),
      tokenIn: cur0,
      tokenOut: cur1,
      hookData: null,
      executionParamEvidence: undefined,
    },
  ];

  const v4Def = sqlSelectorModules.get("0x48c89491")!.definition;
  const v3Def = sqlSelectorModules.get("0x128acb08")!.definition;
  const defs = new Map([
    ["0x48c89491", v4Def],
    ["0x128acb08", v3Def],
  ]);

  const callCountByHook = new Map<string, number>();
  const seenOverrides: Record<string, unknown>[] = [];
  const seenGas: string[] = [];

  const resolved = await resolveDeclarativeTraceProbeCalls({
    edges,
    definitions: defs,
    traceCall: async (to, _data, from, opts) => {
      const low = to.toLowerCase();
      const idx = callCountByHook.get(low) ?? 0;
      callCountByHook.set(low, idx + 1);
      assert.equal(from?.toLowerCase(), pm);
      if (opts?.gas) seenGas.push(opts.gas);
      if (opts?.stateOverrides) seenOverrides.push(opts.stateOverrides);
      if (idx === 0) {
        return {
          type: "CALL",
          to,
          input: "0x",
          calls: [
            { type: "STATICCALL", to: precompile04, input: "0x12345678" }, // precompile stripped!
            { type: "STATICCALL", to: underlyingV3A, input: "0x3850c7bd" }, // slot0()
            { type: "CALL", to: underlyingV3B, input: "0x128acb08" },       // swap()
            { type: "CALL", to: pm, input: "0x00000000" },                  // PoolManager excluded
            { type: "STATICCALL", to: cur0, input: "0x313ce567" },          // currency0 excluded
          ],
        };
      }
      // Second direction discovers an additional underlying pool!
      return {
        type: "CALL",
        to,
        input: "0x",
        calls: [{ type: "CALL", to: underlyingDir2, input: "0x128acb08" }],
      };
    },
  });

  // Bidirectional probing: each matching hook is traced twice (both zeroForOne=true & false), undeclared control family gets 0 traces!
  assert.deepEqual([...callCountByHook.keys()].sort(), [customHook, nonzeroFeeHook].sort());
  assert.equal(callCountByHook.get(customHook), 2);
  assert.equal(callCountByHook.get(nonzeroFeeHook), 2);
  assert.equal((seenOverrides[0]?.[pm] as { code?: string } | undefined)?.code, "0x60406000f3");
  assert.ok(seenGas.every((g) => g === "0x100000"));
  assert.equal(resolved.unverifiedEdgeKeys.size, 0);

  // Both directions of customHook receive hook + BOTH directions' underlying pools, with precompile 0x04 stripped!
  for (const key of ["custom-dir0", "custom-dir1"]) {
    const calls = resolved.tracedCallsByEdge.get(key) ?? [];
    assert.deepEqual(
      [...new Set(calls.map((c) => c.target))].sort(),
      [customHook, underlyingV3A, underlyingV3B, underlyingDir2].sort(),
    );
    assert.equal(calls.some((c) => c.target === precompile04), false, "precompile 0x04 must be stripped");
    assert.equal(calls.find((c) => c.target === underlyingV3A)?.kind, "staticcall");
    assert.equal(calls.find((c) => c.target === underlyingV3B)?.kind, "call");
  }
  assert.equal(resolved.tracedCallsByEdge.has("standard-hook"), false);
  assert.ok(resolved.tracedCallsByEdge.has("nonzero-fee"));
  assert.equal(resolved.tracedCallsByEdge.has("singleton-0"), false);
  assert.equal(resolved.tracedCallsByEdge.has("control-univ3"), false);

  // When stopOnFirstHit=true and direction 1 ONLY hits precompile 0x04, direction 2 MUST still execute!
  const stopOnFirstDef = {
    ...v4Def,
    touchedScopes: {
      ...v4Def.touchedScopes!,
      traceProbes: v4Def.touchedScopes!.traceProbes!.map((p) => ({ ...p, stopOnFirstHit: true })),
    },
  };
  let dirCalls = 0;
  const precompileFirstRes = await resolveDeclarativeTraceProbeCalls({
    edges: [mkV4Edge("precompile-first", customHook, 0, 1)],
    definitions: new Map([["0x48c89491", stopOnFirstDef]]),
    traceCall: async (to) => {
      dirCalls++;
      if (dirCalls === 1) {
        return { type: "CALL", to, calls: [{ type: "STATICCALL", to: precompile04, input: "0x12345678" }] };
      }
      return { type: "CALL", to, calls: [{ type: "CALL", to: underlyingDir2, input: "0x128acb08" }] };
    },
  });
  assert.equal(dirCalls, 2, "precompile-only first direction must not stop probing before second direction");
  assert.ok(
    (precompileFirstRes.tracedCallsByEdge.get("precompile-first") ?? []).some((c) => c.target === underlyingDir2),
    "second direction dependency must be captured when first direction only hit precompile",
  );
});
