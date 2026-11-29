import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Interface, toBeHex } from "ethers";
import { compileSelectorExecutionSource, readSelectorProgramSourcesSync } from "../build-selector-execution-source.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { createBlockScanStartupExecutionPreflight, type StartupQuoteLegSession } from "../blockscan-startup-execution-preflight.js";
import type { StartupNodeInvocation, StartupNodeSimulation } from "../blockscan-startup-node-simulation.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { startupPriceSessions, type SqlStartupPriceTrials } from "../sql-startup-price-sessions.js";
import { sqlSourceTemplateVariantId } from "../sql-trial-variant.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { readSelectorDiscoveryRuleHash } from "../venues/selector-discovery-rule-hash.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import {
  SelectorProgramBindingStore,
  resolveSelectorProgramByTrial,
  sqlEdgeBindingKey,
} from "../venues/selector-program-bindings.js";
import { findExecutionProgram, selectExecutionPrograms } from "../venues/selector-program-role.js";
import { inspectRuntime } from "./runtime-program-testkit.js";
import {
  loadCompiledSelectorFamily,
  replayRealTxExecution,
  type DiscoveredRealEdge,
  type RealTxSample,
  type RecordedStaticCallResult,
} from "./selector-real-tx-replay-testkit.js";

const EXECUTOR = "0x0000000000000000000000000000000000e1ec01";
const ORIGIN = "0x0000000000000000000000000000000000011901";

const CURVE_UNDERLYING_ABI = new Interface([
  "function underlying_coins(uint256) view returns (address)",
  "function coins(uint256) view returns (address)",
  "function base_pool() view returns (address)",
  "function BASE_POOL() view returns (address)",
  "function base_coins(uint256) view returns (address)",
  "function exchange_underlying(int128, int128, uint256, uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
]);

function makeUniformEvidence(def: ReturnType<typeof normalizeSelectorNativeExecutionDefinition>) {
  const recipes = compileSqlExecutionParamPlan(def).recipes.map(({ index, requirements }) => ({
    index,
    observed: [],
    missing: requirements
      .filter(r => !r.sources.some(s => ["runtime", "edge", "fixed"].includes(s.kind)))
      .map(r => r.key),
  }));
  return {
    consensus: "uniform" as const,
    definitionSha256: createHash("sha256").update(JSON.stringify(def)).digest("hex"),
    txHash: "0x" + "12".repeat(32),
    callPath: "",
    innerSwapPath: null,
    recipes,
  };
}

function address(n: number): string {
  return toBeHex(n, 20).toLowerCase();
}

function recordedOkAddress(addr: string): RecordedStaticCallResult {
  return {
    completion: "returned",
    data: "0x000000000000000000000000" + addr.toLowerCase().replace(/^0x/, ""),
  };
}

function recordedRevert(): RecordedStaticCallResult {
  return { completion: "reverted-as-declared", data: "0x" };
}

test("all 51 active swap/protocol families use header-only execution.source.json + programs/*.program.json", async () => {
  const nativeRootUrl = new URL("../venues/selector-native/", import.meta.url);
  const scriptsUrl = new URL("../../../../scripts/", import.meta.url);
  const nativeRootDir = fileURLToPath(nativeRootUrl);
  const entries = readdirSync(nativeRootDir, { withFileTypes: true })
    .filter(e => e.isDirectory() && /^selector-[0-9a-f]{8}-family$/.test(e.name))
    .map(e => e.name)
    .sort();

  let activeCount = 0;
  const multiProgramFamilies: string[] = [];
  for (const dirName of entries) {
    const familyUrl = new URL(`${dirName}/`, nativeRootUrl);
    const execPath = join(nativeRootDir, dirName, "execution.source.json");
    if (!existsSync(execPath)) continue;
    const execSrc = JSON.parse(readFileSync(execPath, "utf8")) as Record<string, unknown>;
    const activation = execSrc.activation as { enabled?: boolean } | undefined;
    if (activation?.enabled !== true) continue;
    activeCount++;

    assert.equal(execSrc.format, "selector-execution-template/v1", `${dirName} format mismatch`);
    assert.equal(Object.hasOwn(execSrc, "template"), false, `${dirName} execution.source.json must not inline template`);
    assert.equal(Object.hasOwn(execSrc, "recipes"), false, `${dirName} execution.source.json must not inline recipes`);

    const programsDir = join(nativeRootDir, dirName, "programs");
    assert.equal(existsSync(programsDir), true, `${dirName} missing programs/ directory`);
    const programFiles = readdirSync(programsDir).filter(f => f.endsWith(".program.json")).sort();
    assert(programFiles.length >= 1, `${dirName} must have at least one .program.json`);

    const programSources = readSelectorProgramSourcesSync(familyUrl);
    assert.equal(programSources.length, programFiles.length);
    for (const ps of programSources) {
      assert.equal(ps.format, "selector-program/v1", `${dirName} program format mismatch`);
    }

    const idPath = join(nativeRootDir, dirName, "identity.source.json");
    const idSrc = existsSync(idPath) ? JSON.parse(readFileSync(idPath, "utf8")) : undefined;
    const tag = dirName.slice("selector-".length, "selector-".length + 8);
    const ruleHash = await readSelectorDiscoveryRuleHash(familyUrl, scriptsUrl);
    const compiled = compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources);
    const generated = JSON.parse(readFileSync(join(nativeRootDir, dirName, `selector-${tag}.json`), "utf8"));
    assert.deepEqual(generated, compiled, `${dirName} generated IR differs from split source compilation`);

    const def = normalizeSelectorNativeExecutionDefinition(compiled);
    const execPrograms = selectExecutionPrograms(def);
    assert(execPrograms.length >= 1 && execPrograms.length <= 16);
    if (execPrograms.length > 1) {
      multiProgramFamilies.push(`0x${tag}`);
    }
    if (tag === "a6417ed6") {
      assert.equal(execPrograms.length, 7, "0xa6417ed6 should expose uint256/int128 lending + FraxBP + 3Pool + MetaRegistry legs");
    }
  }

  assert.equal(activeCount, 51, `expected 51 active split execution families, found ${activeCount}`);
  assert.deepEqual(multiProgramFamilies.sort(), ["0x1a4d01d2", "0x3df02124", "0x44ee1986", "0xa6417ed6", "0xb72df5de"]);
});

test("0xa6417ed6 resolves lending vs 3Pool MetaPool vs FraxBP MetaPool via BotVM trial & programKey cache", async () => {
  const { definition } = await loadCompiledSelectorFamily("0xa6417ed6");
  const execPrograms = selectExecutionPrograms(definition);
  const lendingKey = execPrograms.find(e => Object.hasOwn(e.program.runtimeMath?.entries ?? {}, "pairIndices"))!.programKey;
  const fraxBpKey = execPrograms.find(e => Object.hasOwn(e.program.runtimeMath?.entries ?? {}, "fraxbpMetaIndices"))!.programKey;
  const threePoolKey = execPrograms.find(e => Object.hasOwn(e.program.runtimeMath?.entries ?? {}, "threePoolMetaIndices"))!.programKey;
  assert.notEqual(lendingKey, fraxBpKey);
  assert.notEqual(fraxBpKey, threePoolKey);

  const source = { number: 26370501, generation: 26370501, hash: "0x" + "11".repeat(32) };
  const store = new SelectorProgramBindingStore({ loadStaticFiles: false });

  const runTrialForPool = async (cfg: {
    pool: string;
    tokenIn: string;
    tokenOut: string;
    underlyingCoins?: [string, string];
    metaCoin0?: string;
    basePool?: string;
    ngBasePool?: string;
    ngBaseCoins?: readonly string[];
    expectedArgs: [bigint, bigint];
  }) => {
    let evaluatedCount = 0;
    const edge = {
      chainId: 1 as const,
      selector: "0xa6417ed6",
      poolAddress: cfg.pool,
      tokenIn: cfg.tokenIn,
      tokenOut: cfg.tokenOut,
      executionParamEvidence: makeUniformEvidence(definition),
    };
    const amountIn = 10_000n;
    const expectedOut = 9_950n;

    const resolveOnce = () =>
      resolveSelectorProgramByTrial({
        definition,
        edgeKey: sqlEdgeBindingKey(edge),
        store,
        compileCandidates(programKey) {
          const compiled = compileSqlTrialLegs({
            source,
            definition,
            executor: EXECUTOR,
            transactionOrigin: ORIGIN,
            edge,
            programKey,
            ignoreBindingCache: programKey === undefined,
          });
          return compiled.legs;
        },
        evaluateLeg(leg) {
          evaluatedCount++;
          try {
            let walletIn = amountIn * 2n;
            let walletOut = 0n;
            let allowance = 0n;
            let swaps = 0;
            inspectRuntime(leg.leg.program, amountIn, {
              nativeBalance: () => 0n,
              call(c) {
                const target = c.target.toLowerCase();
                const sel = c.data.slice(0, 10).toLowerCase();
                if (target === cfg.tokenIn || target === cfg.tokenOut) {
                  const tx = CURVE_UNDERLYING_ABI.parseTransaction({ data: c.data })!;
                  if (tx.name === "balanceOf") return toBeHex(target === cfg.tokenIn ? walletIn : walletOut, 32);
                  if (tx.name === "allowance") return toBeHex(allowance, 32);
                  if (tx.name === "approve") {
                    allowance = BigInt(tx.args[1]);
                    return toBeHex(1, 32);
                  }
                }
                if (target === cfg.pool) {
                  if (sel === CURVE_UNDERLYING_ABI.getFunction("underlying_coins")!.selector) {
                    if (!cfg.underlyingCoins) throw new Error("reverted: no underlying_coins");
                    const idx = Number(CURVE_UNDERLYING_ABI.decodeFunctionData("underlying_coins", c.data)[0]);
                    return recordedOkAddress(cfg.underlyingCoins[idx]!).data;
                  }
                  if (sel === CURVE_UNDERLYING_ABI.getFunction("coins")!.selector) {
                    if (!cfg.metaCoin0) throw new Error("reverted: no coins()");
                    const idx = Number(CURVE_UNDERLYING_ABI.decodeFunctionData("coins", c.data)[0]);
                    if (idx === 0) return recordedOkAddress(cfg.metaCoin0).data;
                    if (idx === 1 && cfg.basePool === "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7") {
                      return recordedOkAddress("0x6c3f90f043a72fa612cbac8115ee7e52bde6e490").data;
                    }
                    throw new Error("reverted: coins out of range");
                  }
                  if (sel === CURVE_UNDERLYING_ABI.getFunction("base_pool")!.selector) {
                    if (!cfg.basePool) throw new Error("reverted: no base_pool()");
                    return recordedOkAddress(cfg.basePool).data;
                  }
                  if (sel === CURVE_UNDERLYING_ABI.getFunction("BASE_POOL")!.selector) {
                    if (!cfg.ngBasePool) throw new Error("reverted: no BASE_POOL()");
                    return recordedOkAddress(cfg.ngBasePool).data;
                  }
                  if (sel === CURVE_UNDERLYING_ABI.getFunction("base_coins")!.selector) {
                    if (!cfg.ngBaseCoins) throw new Error("reverted: no base_coins()");
                    const idx = Number(CURVE_UNDERLYING_ABI.decodeFunctionData("base_coins", c.data)[0]);
                    if (idx >= cfg.ngBaseCoins.length) throw new Error("reverted: base_coins out of range");
                    return recordedOkAddress(cfg.ngBaseCoins[idx]!).data;
                  }
                  if (sel === "0xa6417ed6") {
                    const args = CURVE_UNDERLYING_ABI.decodeFunctionData("exchange_underlying", c.data);
                    assert.equal(BigInt(args[0]), cfg.expectedArgs[0], "indexIn mismatch");
                    assert.equal(BigInt(args[1]), cfg.expectedArgs[1], "indexOut mismatch");
                    assert.equal(BigInt(args[2]), amountIn);
                    walletIn -= amountIn;
                    allowance -= amountIn;
                    walletOut += expectedOut;
                    swaps++;
                    return toBeHex(expectedOut, 32);
                  }
                }
                throw new Error(`unexpected call ${target}:${sel}`);
              },
            });
            assert.equal(swaps, 1);
            return { ok: true, amountOut: expectedOut };
          } catch (err) {
            return { ok: false, reason: err instanceof Error ? err.message : String(err) };
          }
        },
      });

    const first = await resolveOnce();
    const firstEvaluated = evaluatedCount;
    const second = await resolveOnce();
    return { first, second, firstEvaluated, totalEvaluated: evaluatedCount };
  };

  // 1. Curve Lending pool (underlying_coins) -> curve-exchange-underlying
  const lendingRes = await runTrialForPool({
    pool: address(0x101),
    tokenIn: address(0x201),
    tokenOut: address(0x202),
    underlyingCoins: [address(0x201), address(0x202)],
    expectedArgs: [0n, 1n],
  });
  assert.equal(lendingRes.first.status, "bound");
  assert.equal(lendingRes.first.adjudication, "unique");
  assert.equal(lendingRes.first.leg.programKey, lendingKey);
  assert.equal(lendingRes.firstEvaluated, 7);
  assert.equal(lendingRes.second.status, "cache-hit");
  assert.equal(lendingRes.totalEvaluated, 7);

  // 2. Curve 3Pool MetaPool (MIM -> USDT -> i=0, j=3) -> curve-metapool-underlying
  const threePoolRes = await runTrialForPool({
    pool: "0x5a6a4d54456819380173272a5e8e9b9904bdf41b",
    tokenIn: "0x99d8a9c45b2eca8864373a26d1459e3dff1e17f3",
    tokenOut: "0xdac17f958d2ee523a2206206994597c13d831ec7",
    metaCoin0: "0x99d8a9c45b2eca8864373a26d1459e3dff1e17f3",
    basePool: "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7",
    expectedArgs: [0n, 3n],
  });
  assert.equal(threePoolRes.first.status, "bound");
  assert.equal(threePoolRes.first.leg.programKey, threePoolKey);
  assert.equal(threePoolRes.second.status, "cache-hit");

  // 3. Real mainnet Curve FraxBP MetaPool coordinates via replayRealTxExecution
  const eusdPool = "0xaeda92e6a3b1028edc139a4ae56ec881f3064d4f";
  const eusd = "0xa0d69e286b938e21cbf7e51d71f6a4c8918f482f";
  const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const fraxPool = "0x84c333e94aea4a51a21f6cf0c7f528c50dc7592c";
  const frax = "0x853d955acef822db058eb8505911ed77f175b99e";
  const fraxBp = "0xdcef968d416a41cdac0ed8702fac8128a64241a2";

  const underlyingCoin0Data = CURVE_UNDERLYING_ABI.encodeFunctionData("underlying_coins", [0]).toLowerCase();
  const underlyingCoin1Data = CURVE_UNDERLYING_ABI.encodeFunctionData("underlying_coins", [1]).toLowerCase();
  const coin0Data = CURVE_UNDERLYING_ABI.encodeFunctionData("coins", [0]).toLowerCase();
  const basePoolData = CURVE_UNDERLYING_ABI.encodeFunctionData("base_pool", []).toLowerCase();
  const ngBasePoolData = CURVE_UNDERLYING_ABI.encodeFunctionData("BASE_POOL", []).toLowerCase();

  const recordedStaticCalls: Record<string, RecordedStaticCallResult> = {
    [`${eusdPool}:${underlyingCoin0Data}`]: recordedRevert(),
    [`${eusdPool}:${underlyingCoin1Data}`]: recordedRevert(),
    [`${eusdPool}:${coin0Data}`]: recordedOkAddress(eusd),
    [`${eusdPool}:${basePoolData}`]: recordedOkAddress(fraxBp),
    [`${eusdPool}:${ngBasePoolData}`]: recordedRevert(),
    [`${fraxPool}:${underlyingCoin0Data}`]: recordedRevert(),
    [`${fraxPool}:${underlyingCoin1Data}`]: recordedRevert(),
    [`${fraxPool}:${coin0Data}`]: recordedOkAddress(address(0xd001)),
    [`${fraxPool}:${basePoolData}`]: recordedOkAddress(fraxBp),
    [`${fraxPool}:${ngBasePoolData}`]: recordedRevert(),
  };

  // Real tx 0x020236a5... (block 26370501): eUSD (0) -> USDC (2)
  const swapFn = CURVE_UNDERLYING_ABI.getFunction("exchange_underlying")!;
  const realCalldata1 = CURVE_UNDERLYING_ABI.encodeFunctionData(swapFn, [0n, 2n, 493261282680237327651n, 0n]);
  const sample1: RealTxSample = {
    txHash: "0x020236a541c24586e879a65720e0ab91f131423dc73ebe659c8a41e66ff9bd3a",
    blockNumber: 26370501,
    blockHash: "0x71fb766e16196bff169df40a2c685784cc9d65fdeb28e222913d1aa37b7f59e3",
    frames: [],
    logs: [],
  };
  const edge1: DiscoveredRealEdge = {
    selector: "0xa6417ed6",
    callPath: "1,0,6,3",
    selectorTarget: eusdPool,
    poolAddress: eusdPool,
    poolId: null,
    innerSwapPath: null,
    tokenIn: eusd,
    tokenOut: usdc,
    amountPayerInRaw: "493261282680237327651",
    amountReceivedOutRaw: "494084210",
    evidence: "curve-exchange-underlying",
  };
  const callFrame1 = {
    path: "1,0,6,3",
    ok: true,
    kind: "call",
    sender: "0x0000000000000000000000000000000000000001",
    target: eusdPool,
    input: realCalldata1,
    value: "0",
    output: toBeHex(494084210n, 32),
  };

  const replay1 = await replayRealTxExecution({
    definition,
    recordedStaticCalls,
    sample: sample1,
    edge: edge1,
    callFrame: callFrame1,
    bindingStore: store,
    skipIdentityCheck: true,
  });
  assert.equal(replay1.resolution, "bound");
  assert.equal(replay1.programKey, fraxBpKey);

  // Repeat on same edge -> hits programKey cache cleanly
  const replay1Cached = await replayRealTxExecution({
    definition,
    recordedStaticCalls,
    sample: sample1,
    edge: edge1,
    callFrame: callFrame1,
    bindingStore: store,
    skipIdentityCheck: true,
  });
  assert.equal(replay1Cached.resolution, "cache-hit");
  assert.equal(replay1Cached.programKey, fraxBpKey);

  // Real tx 0x0209944c... (block 26371696): FRAX (1) -> USDC (2)
  const realCalldata2 = CURVE_UNDERLYING_ABI.encodeFunctionData(swapFn, [1n, 2n, 106651071570987613227n, 0n]);
  const sample2: RealTxSample = {
    txHash: "0x0209944cffad387eb806e9244e86111f9f9488b71cac97fc2b7de4ea45666d1c",
    blockNumber: 26371696,
    blockHash: "0x" + "22".repeat(32),
    frames: [],
    logs: [],
  };
  const edge2: DiscoveredRealEdge = {
    selector: "0xa6417ed6",
    callPath: "10,0,1,0,6,2",
    selectorTarget: fraxPool,
    poolAddress: fraxPool,
    poolId: null,
    innerSwapPath: null,
    tokenIn: frax,
    tokenOut: usdc,
    amountPayerInRaw: "106651071570987613227",
    amountReceivedOutRaw: "105656362",
    evidence: "curve-exchange-underlying",
  };
  const callFrame2 = {
    path: "10,0,1,0,6,2",
    ok: true,
    kind: "call",
    sender: "0x0000000000000000000000000000000000000001",
    target: fraxPool,
    input: realCalldata2,
    value: "0",
    output: toBeHex(105656362n, 32),
  };
  const replay2 = await replayRealTxExecution({
    definition,
    recordedStaticCalls,
    sample: sample2,
    edge: edge2,
    callFrame: callFrame2,
    bindingStore: store,
    skipIdentityCheck: true,
  });
  assert.equal(replay2.resolution, "bound");
  assert.equal(replay2.programKey, fraxBpKey);
});

function buildThreeProgramV2Def() {
  const dirUrl = new URL("../venues/selector-native/selector-022c0d9f-family/", import.meta.url);
  const v2Exec = JSON.parse(readFileSync(new URL("execution.source.json", dirUrl), "utf8"));
  const [baseProg] = readSelectorProgramSourcesSync(dirUrl);
  const hash = "a".repeat(64);
  const progRevert = { ...baseProg, id: "v2-revert", refreshPolicy: "on-touch", sourceRefreshPolicy: "on-touch" };
  const prog9970 = { ...baseProg, id: "v2-30bps", refreshPolicy: "each-block", sourceRefreshPolicy: "on-touch" };
  const prog9975 = { ...baseProg, id: "v2-25bps", refreshPolicy: "each-block", sourceRefreshPolicy: "each-block" };
  const rawDef = compileSelectorExecutionSource(v2Exec, hash, undefined, [progRevert, prog9970, prog9975]);
  return normalizeSelectorNativeExecutionDefinition(rawDef);
}

test("multi-pass highest-amountOut wins, persists to disk cache, and reloads as cache-hit", async t => {
  const tempDir = mkdtempSync(join(tmpdir(), "program-bindings-"));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const cacheFile = join(tempDir, "bindings-cache.json");

  const def = buildThreeProgramV2Def();
  const [progRevert, prog9970, prog9975] = selectExecutionPrograms(def);
  const edge = {
    chainId: 1 as const,
    selector: "0x022c0d9f",
    poolAddress: address(0x301),
    tokenIn: address(0x401),
    tokenOut: address(0x402),
  };
  const edgeKey = sqlEdgeBindingKey(edge);
  const store1 = new SelectorProgramBindingStore({ cacheFile, loadStaticFiles: false });

  let evalCalls = 0;
  const compileCandidates = (programKey?: string) => {
    const entries = programKey
      ? [findExecutionProgram(def, programKey)!].filter(Boolean)
      : selectExecutionPrograms(def);
    return entries.map(e => ({ programKey: e.programKey }));
  };

  const res = await resolveSelectorProgramByTrial({
    definition: def,
    edgeKey,
    store: store1,
    compileCandidates,
    evaluateLeg(leg) {
      evalCalls++;
      if (leg.programKey === progRevert!.programKey) return { ok: false, reason: "math revert" };
      if (leg.programKey === prog9970!.programKey) return { ok: true, amountOut: 9970n };
      if (leg.programKey === prog9975!.programKey) return { ok: true, amountOut: 9975n };
      return { ok: false, reason: "unexpected leg" };
    },
  });

  assert.equal(res.status, "bound");
  assert.equal(res.adjudication, "highest-output");
  assert.equal(res.leg.programKey, prog9975!.programKey);
  assert.equal(evalCalls, 3);
  assert.equal(existsSync(cacheFile), true);

  // Reload from disk into a fresh store instance -> 0 trial evaluations needed
  const store2 = new SelectorProgramBindingStore({ cacheFile, loadStaticFiles: false });
  let evalCalls2 = 0;
  const cachedRes = await resolveSelectorProgramByTrial({
    definition: def,
    edgeKey,
    store: store2,
    compileCandidates,
    evaluateLeg() {
      evalCalls2++;
      return { ok: false, reason: "must not run on cache hit" };
    },
  });
  assert.equal(cachedRes.status, "cache-hit");
  assert.equal(cachedRes.leg.programKey, prog9975!.programKey);
  assert.equal(evalCalls2, 0);
});

test("equal max amountOut across multiple legs warns [searcher/selector-program-ambiguous] and skips binding", async t => {
  const def = buildThreeProgramV2Def();
  const [progRevert, progA, progB] = selectExecutionPrograms(def);
  const edgeKey = sqlEdgeBindingKey({
    chainId: 1,
    selector: "0x022c0d9f",
    poolAddress: address(0x302),
    tokenIn: address(0x401),
    tokenOut: address(0x402),
  });
  const store = new SelectorProgramBindingStore({ loadStaticFiles: false });

  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.warn = origWarn;
  });

  const res = await resolveSelectorProgramByTrial({
    definition: def,
    edgeKey,
    store,
    compileCandidates(programKey) {
      const entries = programKey
        ? [findExecutionProgram(def, programKey)!].filter(Boolean)
        : selectExecutionPrograms(def);
      return entries.map(e => ({ programKey: e.programKey }));
    },
    evaluateLeg(leg) {
      if (leg.programKey === progRevert!.programKey) return { ok: false, reason: "reverted" };
      return { ok: true, amountOut: 9970n };
    },
  });

  assert.equal(res.status, "ambiguous");
  assert.equal(res.topAmountOut, 9970n);
  assert.deepEqual(new Set(res.tiedProgramKeys), new Set([progA!.programKey, progB!.programKey]));
  assert.equal(store.getValidProgramKey(def, edgeKey), undefined, "ambiguous outcome must not persist a binding");
  assert.equal(warns.some(w => w.includes("[searcher/selector-program-ambiguous]")), true);
});

test("editing one .program.json self-heals only edges bound to changed programKey", async () => {
  const dirUrl = new URL("../venues/selector-native/selector-022c0d9f-family/", import.meta.url);
  const v2Exec = JSON.parse(readFileSync(new URL("execution.source.json", dirUrl), "utf8"));
  const [baseProg] = readSelectorProgramSourcesSync(dirUrl);
  const hash = "a".repeat(64);
  const progA1 = { ...baseProg, id: "v2-a", refreshPolicy: "on-touch", sourceRefreshPolicy: "on-touch" };
  const progB = { ...baseProg, id: "v2-b", refreshPolicy: "each-block", sourceRefreshPolicy: "on-touch" };
  const defV1 = normalizeSelectorNativeExecutionDefinition(
    compileSelectorExecutionSource(v2Exec, hash, undefined, [progA1, progB]),
  );
  const [entryA1, entryB] = selectExecutionPrograms(defV1);

  const progA2 = { ...baseProg, id: "v2-a", refreshPolicy: "on-touch", sourceRefreshPolicy: "each-block" };
  const defV2 = normalizeSelectorNativeExecutionDefinition(
    compileSelectorExecutionSource(v2Exec, hash, undefined, [progA2, progB]),
  );
  const [entryA2, entryB2] = selectExecutionPrograms(defV2);
  assert.notEqual(entryA1!.programKey, entryA2!.programKey);
  assert.equal(entryB!.programKey, entryB2!.programKey);

  const edgeAKey = sqlEdgeBindingKey({
    chainId: 1,
    selector: "0x022c0d9f",
    poolAddress: address(0x501),
    tokenIn: address(0x601),
    tokenOut: address(0x602),
  });
  const edgeBKey = sqlEdgeBindingKey({
    chainId: 1,
    selector: "0x022c0d9f",
    poolAddress: address(0x502),
    tokenIn: address(0x601),
    tokenOut: address(0x602),
  });

  const store = new SelectorProgramBindingStore({ loadStaticFiles: false });
  store.bind(edgeAKey, entryA1!.programKey);
  store.bind(edgeBKey, entryB!.programKey);

  // Under defV2: edgeB still hits cache; edgeA self-heals to undefined then rebinds entryA2
  assert.equal(store.getValidProgramKey(defV2, edgeBKey), entryB2!.programKey);
  assert.equal(store.getValidProgramKey(defV2, edgeAKey), undefined);

  const rebound = await resolveSelectorProgramByTrial({
    definition: defV2,
    edgeKey: edgeAKey,
    store,
    compileCandidates(programKey) {
      const entries = programKey
        ? [findExecutionProgram(defV2, programKey)!].filter(Boolean)
        : selectExecutionPrograms(defV2);
      return entries.map(e => ({ programKey: e.programKey }));
    },
    evaluateLeg(leg) {
      return leg.programKey === entryA2!.programKey
        ? { ok: true, amountOut: 500n }
        : { ok: false, reason: "wrong leg for edgeA" };
    },
  });
  assert.equal(rebound.status, "bound");
  assert.equal(rebound.leg.programKey, entryA2!.programKey);
  assert.equal(store.getValidProgramKey(defV2, edgeAKey), entryA2!.programKey);
});

test("createBlockScanStartupExecutionPreflight simulates multi-variant edges, picks max amountOut, and refuses ties", async () => {
  const weth = ADDR.WETH.toLowerCase();
  const tokenA = address(0x701);
  const edge: TokenEdge = Object.freeze({
    tokenIn: weth,
    tokenOut: tokenA,
    target: address(0x702),
    instanceKey: "inst-multi-var",
    adapterId: "selector-022c0d9f",
    canonicalEdgeId: "edge-multi-var" as TokenEdge["canonicalEdgeId"],
    executionVariantKey: "multi",
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: false,
    executionVerification: "startup-simulation",
  });
  const source = { number: 200, generation: 1, hash: toBeHex(200, 32) };
  const amountIn = 1000n;
  const scriptHash = "0x" + "aa".repeat(32);

  const runPreflight = async (outputsByProgram: Record<string, bigint>) => {
    const confirmed: string[] = [];
    const simulateStandalone = Object.assign(async (req: StartupNodeInvocation) => {
      const targetProgram = req.legs[0]!.program;
      const out = outputsByProgram[targetProgram] ?? 0n;
      return {
        kind: "success" as const,
        receipts: [
          { hop: -1, amountIn: req.amount, amountSpent: req.amount, amountOut: req.amount },
          { hop: 0, amountIn: req.amount, amountSpent: req.amount, amountOut: out },
        ],
        returnData: "0x",
        gasUsed: 1n,
        targetBlock: req.source.number + 1,
        scriptHash,
        inputFundingMode: "native-prefix" as const,
        simulationMs: 1,
        nodeQueueMs: 0,
      };
    }, {
      stats: () => ({ requests: 1, retries: 0, simulations: 1, headers: 1, maxCuIn1000Ms: 1 }),
    }) as StartupNodeSimulation;

    const preflight = createBlockScanStartupExecutionPreflight({
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      simRejects: new BlockScanSimRejectCache(),
      concurrency: 1,
      simulateStandalone,
    });

    const session = {
      executionVariantIds: () => ["prog-low", "prog-high"],
      confirmExecutionVariant(_edge: TokenEdge, variantId: string) {
        confirmed.push(variantId);
      },
      buildRuntimeAmountLeg(req: { variantId?: string }) {
        return { program: req.variantId === "prog-high" ? "0x02" : "0x01" };
      },
    } as unknown as StartupQuoteLegSession;

    const quote = await preflight.quoteEffective({
      edge,
      amountIn,
      source,
      reference: { amountIn, path: [] },
      maxInputPathHops: 4,
      edges: [edge],
      control: {},
      prepareQuote: async () => {},
      sessionFor: () => session,
    });
    return { quote, confirmed };
  };

  // Higher output wins cleanly
  const win = await runPreflight({ "0x01": 1050n, "0x02": 1250n });
  assert(win.quote);
  assert.equal(win.quote.amountOut, 1250n);
  assert.equal(win.quote.executionVerification.variantId, "prog-high");
  assert.deepEqual(win.confirmed, ["prog-high"]);

  // Equal output triggers ambiguity, throws startup revert, and refuses confirmExecutionVariant
  const tieConfirmed: string[] = [];
  await assert.rejects(
    async () => {
      const simulateStandalone = Object.assign(async (req: StartupNodeInvocation) => ({
        kind: "success" as const,
        receipts: [
          { hop: -1, amountIn: req.amount, amountSpent: req.amount, amountOut: req.amount },
          { hop: 0, amountIn: req.amount, amountSpent: req.amount, amountOut: 1100n },
        ],
        returnData: "0x",
        gasUsed: 1n,
        targetBlock: req.source.number + 1,
        scriptHash,
        inputFundingMode: "native-prefix" as const,
        simulationMs: 1,
        nodeQueueMs: 0,
      }), {
        stats: () => ({ requests: 1, retries: 0, simulations: 1, headers: 1, maxCuIn1000Ms: 1 }),
      }) as StartupNodeSimulation;
      const preflight = createBlockScanStartupExecutionPreflight({
        executor: EXECUTOR,
        transactionOrigin: ORIGIN,
        simRejects: new BlockScanSimRejectCache(),
        concurrency: 1,
        simulateStandalone,
      });
      await preflight.quoteEffective({
        edge,
        amountIn,
        source,
        reference: { amountIn, path: [] },
        maxInputPathHops: 4,
        edges: [edge],
        control: {},
        prepareQuote: async () => {},
        sessionFor: () => ({
          executionVariantIds: () => ["prog-low", "prog-high"],
          confirmExecutionVariant(_edge: TokenEdge, variantId: string) {
            tieConfirmed.push(variantId);
          },
          buildRuntimeAmountLeg(req: { variantId?: string }) {
            return { program: req.variantId === "prog-high" ? "0x02" : "0x01" };
          },
        } as unknown as StartupQuoteLegSession),
      });
    },
    /startup execution price reverted/,
  );
  assert.deepEqual(tieConfirmed, []);
});

test("0x3df02124 (int128 + 3coin), 0x44ee1986 (MetaPool), 0x1a4d01d2 (int128 + 3coin), and 0xb72df5de (3coin) bind cleanly via BotVM trial", async () => {
  const source = { number: 26500000, generation: 26500000, hash: toBeHex(26500000, 32) };
  const store = new SelectorProgramBindingStore({ loadStaticFiles: false });
  const c0 = address(0x801);
  const c1 = address(0x802);
  const c2 = address(0x803);

  // 1. 0x3df02124: legacy int128 pool & 3-coin uint256 pool
  {
    const { definition } = await loadCompiledSelectorFamily("0x3df02124");
    const execs = selectExecutionPrograms(definition);
    const key2 = execs.find(e => Object.hasOwn(e.program.runtimeMath?.entries ?? {}, "pairIndices"))!.programKey;
    const key3 = execs.find(e => Object.hasOwn(e.program.runtimeMath?.entries ?? {}, "threeCoinIndices"))!.programKey;
    const keyInt = execs.find(e => Object.hasOwn(e.program.runtimeMath?.entries ?? {}, "int128CoinIndices"))!.programKey;
    const keyInt3 = execs.find(e => Object.hasOwn(e.program.runtimeMath?.entries ?? {}, "int128ThreeCoinIndices"))!.programKey;
    const abi = new Interface([
      "function coins(uint256) view returns (address)",
      "function coins(int128) view returns (address)",
      "function exchange(int128, int128, uint256, uint256)",
      "function balanceOf(address) view returns (uint256)",
      "function allowance(address, address) view returns (uint256)",
      "function approve(address, uint256) returns (bool)",
    ]);
    const coinsUintSel = abi.getFunction("coins(uint256)")!.selector.toLowerCase();
    const coinsIntSel = abi.getFunction("coins(int128)")!.selector.toLowerCase();

    const solve = (pool: string, tIn: string, tOut: string, mode: "3coin" | "int128", expectedArgs: [bigint, bigint]) => {
      const edge = {
        chainId: 1 as const,
        selector: "0x3df02124",
        poolAddress: pool,
        tokenIn: tIn,
        tokenOut: tOut,
        executionParamEvidence: makeUniformEvidence(definition),
      };
      return resolveSelectorProgramByTrial({
        definition,
        edgeKey: sqlEdgeBindingKey(edge),
        store,
        compileCandidates: (pk) =>
          compileSqlTrialLegs({
            source,
            definition,
            executor: EXECUTOR,
            transactionOrigin: ORIGIN,
            edge,
            programKey: pk,
            ignoreBindingCache: pk === undefined,
          }).legs,
        evaluateLeg(leg) {
          try {
            let balIn = 20_000n, balOut = 0n, allow = 0n, swaps = 0;
            inspectRuntime(leg.leg.program, 5_000n, {
              nativeBalance: () => 0n,
              call(c) {
                const target = c.target.toLowerCase();
                const sel = c.data.slice(0, 10).toLowerCase();
                if (target === tIn || target === tOut) {
                  const tx = abi.parseTransaction({ data: c.data })!;
                  if (tx.name === "balanceOf") return toBeHex(target === tIn ? balIn : balOut, 32);
                  if (tx.name === "allowance") return toBeHex(allow, 32);
                  if (tx.name === "approve") { allow = BigInt(tx.args[1]); return toBeHex(1, 32); }
                }
                if (target === pool) {
                  if (sel === coinsUintSel) {
                    if (mode === "int128") throw new Error("reverted coins(uint256)");
                    const idx = Number(abi.decodeFunctionData("coins(uint256)", c.data)[0]);
                    return recordedOkAddress([c0, c1, c2][idx]!).data;
                  }
                  if (sel === coinsIntSel) {
                    if (mode !== "int128") throw new Error("reverted coins(int128)");
                    const idx = Number(abi.decodeFunctionData("coins(int128)", c.data)[0]);
                    return recordedOkAddress([c0, c1, c2][idx]!).data;
                  }
                  if (sel === "0x3df02124") {
                    const args = abi.decodeFunctionData("exchange", c.data);
                    assert.equal(BigInt(args[0]), expectedArgs[0]);
                    assert.equal(BigInt(args[1]), expectedArgs[1]);
                    balIn -= 5_000n; allow -= 5_000n; balOut += 4_990n; swaps++;
                    return toBeHex(4_990n, 32);
                  }
                }
                throw new Error(`unexpected ${target}:${sel}`);
              },
            });
            assert.equal(swaps, 1);
            return { ok: true, amountOut: 4_990n };
          } catch (err) {
            return { ok: false, reason: err instanceof Error ? err.message : String(err) };
          }
        },
      });
    };

    const res3 = await solve(address(0x901), c0, c2, "3coin", [0n, 2n]);
    assert.equal(res3.status, "bound");
    assert.equal(res3.leg.programKey, key3);
    assert.notEqual(res3.leg.programKey, key2);

    const resInt = await solve(address(0x902), c0, c1, "int128", [0n, 1n]);
    assert.equal(resInt.status, "bound");
    assert.equal(resInt.leg.programKey, keyInt);

    const resInt3 = await solve(address(0x902), c0, c2, "int128", [0n, 2n]);
    assert.equal(resInt3.status, "bound");
    assert.equal(resInt3.leg.programKey, keyInt3);
  }

  // 2. 0xb72df5de: 3-coin Curve NG add_liquidity
  {
    const { definition } = await loadCompiledSelectorFamily("0xb72df5de");
    const execs = selectExecutionPrograms(definition);
    const key3 = execs.find(e => Object.hasOwn(e.program.runtimeMath?.entries ?? {}, "deposit3Amounts"))!.programKey;
    const pool = address(0x903);
    const abi = new Interface([
      "function coins(uint256) view returns (address)",
      "function add_liquidity(uint256[], uint256)",
      "function balanceOf(address) view returns (uint256)",
      "function allowance(address, address) view returns (uint256)",
      "function approve(address, uint256) returns (bool)",
    ]);
    const edge = {
      chainId: 1 as const,
      selector: "0xb72df5de",
      poolAddress: pool,
      tokenIn: c2,
      tokenOut: pool,
      executionParamEvidence: makeUniformEvidence(definition),
    };
    const res = await resolveSelectorProgramByTrial({
      definition,
      edgeKey: sqlEdgeBindingKey(edge),
      store,
      compileCandidates: (pk) =>
        compileSqlTrialLegs({
          source,
          definition,
          executor: EXECUTOR,
          transactionOrigin: ORIGIN,
          edge,
          programKey: pk,
          ignoreBindingCache: pk === undefined,
        }).legs,
      evaluateLeg(leg) {
        try {
          let balIn = 10_000n, lpBal = 0n, allow = 0n;
          inspectRuntime(leg.leg.program, 2_000n, {
            nativeBalance: () => 0n,
            call(c) {
              const target = c.target.toLowerCase();
              const sel = c.data.slice(0, 10).toLowerCase();
              if (target === c2) {
                const tx = abi.parseTransaction({ data: c.data })!;
                if (tx.name === "balanceOf") return toBeHex(balIn, 32);
                if (tx.name === "allowance") return toBeHex(allow, 32);
                if (tx.name === "approve") { allow = BigInt(tx.args[1]); return toBeHex(1, 32); }
              }
              if (target === pool) {
                if (sel === abi.getFunction("coins")!.selector.toLowerCase()) {
                  const idx = Number(abi.decodeFunctionData("coins", c.data)[0]);
                  return recordedOkAddress([c0, c1, c2][idx]!).data;
                }
                if (sel === "0xb72df5de") {
                  const amounts = abi.decodeFunctionData("add_liquidity", c.data)[0].map((v: bigint) => BigInt(v));
                  if (amounts.length !== 3) throw new Error("wrong array length");
                  assert.deepEqual(amounts, [0n, 0n, 2_000n]);
                  balIn -= 2_000n; allow -= 2_000n; lpBal += 1_990n;
                  return toBeHex(1_990n, 32);
                }
                if (sel === "0x70a08231") return toBeHex(lpBal, 32);
              }
              throw new Error(`unexpected ${target}:${sel}`);
            },
          });
          return { ok: true, amountOut: 1_990n };
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
      },
    });
    assert.equal(res.status, "bound");
    assert.equal(res.leg.programKey, key3);
  }
});

test("startupPriceSessions narrows multi-program variantIds through ownsExecutionVariant after binding", () => {
  const source = { number: 200, generation: 200, hash: toBeHex(200, 32) };
  const tokenA = address(0x951), tokenB = address(0x952), pool = address(0x953);
  const edge: TokenEdge = Object.freeze({
    tokenIn: tokenA,
    tokenOut: tokenB,
    target: pool,
    instanceKey: "edge-narrow-test",
    adapterId: "selector-022c0d9f",
    canonicalEdgeId: "edge-narrow-test" as TokenEdge["canonicalEdgeId"],
    executionVariantKey: "multi",
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: false,
    executionVerification: "startup-simulation",
  });

  const k1 = "1".repeat(64);
  const k2 = "2".repeat(64);
  const v1 = sqlSourceTemplateVariantId(`parameters:${k1}`);
  const v2 = sqlSourceTemplateVariantId(`parameters:${k2}`);
  let ownedSet = new Set([v1, v2]);

  const trials: SqlStartupPriceTrials = {
    ids: new Set(),
    templateVariants: new Map([["edge-narrow-test", [v1, v2]]]),
    atSource() {
      throw new Error("unused");
    },
  };

  const sessionFor = startupPriceSessions({
    source,
    executor: EXECUTOR,
    trials,
    strict: {
      prepareQuote: async () => {},
      sessionFor: () => ({
        executionVariantIds: () => ["internal-1", "internal-2"],
        ownsExecutionVariant: (_e: TokenEdge, variantId: string) => ownedSet.has(variantId),
        confirmExecutionVariant() {},
        buildRuntimeAmountLeg(req: { variantId?: string }) {
          return req.variantId ? { program: req.variantId === v2 ? "0x02" : "0x01" } : null;
        },
      } as unknown as StartupQuoteLegSession),
    },
  });

  const legSession = sessionFor.sessionFor(edge);
  assert.deepEqual(legSession.executionVariantIds!(edge), [v1, v2]);

  // Simulate next block where selectedAuthority only issued winning variant v2
  ownedSet = new Set([v2]);
  assert.deepEqual(legSession.executionVariantIds!(edge), [v2]);
  assert.deepEqual(
    legSession.buildRuntimeAmountLeg({ edge, executor: EXECUTOR, runtimeEvidence: [] }),
    { program: "0x02" },
  );
});

test("0x44ee1986 and 0xa6417ed6 Curve MetaRegistry 3coin & 4coin bind disjointly and avoid legacy overlap via handler guard", async () => {
  const { AbiCoder, ZeroAddress } = await import("ethers");
  const coder = AbiCoder.defaultAbiCoder();
  const META_REGISTRY = "0xf98b45fa17de75fb1ad0e7afd971b0ca00e379fc";
  const LEGACY_HANDLER = "0x46a8a9cf4fc8e99ec3a14558acabc1d93a27de68";
  const NG_HANDLER = "0xe06eba9cea16cc71d4498cdba7240bb20d475890";
  const THREEPOOL_BASE = "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7";
  const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
  const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
  const source = { number: 26515800, generation: 26515800, hash: toBeHex(26515800, 32) };
  const store = new SelectorProgramBindingStore({ loadStaticFiles: false });
  const m0 = address(0xa01), b0 = address(0xa02), b1 = address(0xa03), b2 = address(0xa04);
  const mrAbi = new Interface([
    "function coins(uint256) view returns (address)",
    "function base_pool() view returns (address)",
    "function get_registry_handlers_from_pool(address) view returns (address[10])",
    "function get_underlying_coins(address) view returns (address[8])",
    "function exchange_underlying(int128, int128, uint256, uint256)",
    "function exchange_underlying(int128, int128, uint256, uint256, address)",
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address, address) view returns (uint256)",
    "function approve(address, uint256) returns (bool)",
  ]);

  const padAddrs = (items: readonly string[], n: number) => [
    ...items,
    ...Array.from({ length: n - items.length }, () => ZeroAddress),
  ];

  for (const selector of ["0x44ee1986", "0xa6417ed6"] as const) {
    const { definition } = await loadCompiledSelectorFamily(selector);
    const execs = selectExecutionPrograms(definition);
    assert.equal(execs.length, 7);
    const key3Coin = execs.find(e => Object.hasOwn(e.program.runtimeMath?.entries ?? {}, "mr3CoinIndices"))!.programKey;
    const key4Coin = execs.find(e => Object.hasOwn(e.program.runtimeMath?.entries ?? {}, "mr4CoinIndices"))!.programKey;
    const key3Pool = execs.find(e => Object.hasOwn(e.program.runtimeMath?.entries ?? {}, "threePoolMetaIndices"))!.programKey;
    assert.notEqual(key3Coin, key4Coin);

    const solve = (cfg: {
      pool: string;
      coins: readonly string[];
      handler?: string;
      legacyBasePool?: string;
      legacyCoin0?: string;
      tIn: string;
      tOut: string;
      expectedArgs: [bigint, bigint];
    }) => {
      const edge = {
        chainId: 1 as const,
        selector,
        poolAddress: cfg.pool,
        tokenIn: cfg.tIn,
        tokenOut: cfg.tOut,
        executionParamEvidence: makeUniformEvidence(definition),
      };
      return resolveSelectorProgramByTrial({
        definition,
        edgeKey: sqlEdgeBindingKey(edge),
        store,
        compileCandidates: (pk) =>
          compileSqlTrialLegs({
            source,
            definition,
            executor: EXECUTOR,
            transactionOrigin: ORIGIN,
            edge,
            programKey: pk,
            ignoreBindingCache: pk === undefined,
          }).legs,
        evaluateLeg(leg) {
          try {
            let balIn = 20_000n, balOut = 0n, allow = 0n, swaps = 0;
            inspectRuntime(leg.leg.program, 5_000n, {
              nativeBalance: () => 0n,
              call(c) {
                const target = c.target.toLowerCase();
                const sel = c.data.slice(0, 10).toLowerCase();
                if (target === cfg.tIn || target === cfg.tOut) {
                  const tx = mrAbi.parseTransaction({ data: c.data })!;
                  if (tx.name === "balanceOf") return toBeHex(target === cfg.tIn ? balIn : balOut, 32);
                  if (tx.name === "allowance") return toBeHex(allow, 32);
                  if (tx.name === "approve") { allow = BigInt(tx.args[1]); return toBeHex(1, 32); }
                }
                if (target === META_REGISTRY) {
                  if (sel === mrAbi.getFunction("get_registry_handlers_from_pool")!.selector.toLowerCase()) {
                    const h = padAddrs(cfg.handler ? [cfg.handler] : [NG_HANDLER], 10);
                    return coder.encode(Array(10).fill("address"), h);
                  }
                  if (sel === mrAbi.getFunction("get_underlying_coins")!.selector.toLowerCase()) {
                    return coder.encode(Array(8).fill("address"), padAddrs(cfg.coins, 8));
                  }
                  throw new Error(`unexpected MetaRegistry ${sel}`);
                }
                if (target === cfg.pool) {
                  if (sel === mrAbi.getFunction("coins")!.selector.toLowerCase() && cfg.legacyCoin0) {
                    const idx = Number(mrAbi.decodeFunctionData("coins", c.data)[0]);
                    if (idx === 0) return recordedOkAddress(cfg.legacyCoin0).data;
                    if (idx === 1 && cfg.legacyBasePool === THREEPOOL_BASE) {
                      return recordedOkAddress("0x6c3f90f043a72fa612cbac8115ee7e52bde6e490").data;
                    }
                    throw new Error("reverted coins out of range");
                  }
                  if (sel === mrAbi.getFunction("base_pool")!.selector.toLowerCase() && cfg.legacyBasePool) {
                    return recordedOkAddress(cfg.legacyBasePool).data;
                  }
                  if (sel === selector) {
                    const fnName = selector === "0x44ee1986"
                      ? "exchange_underlying(int128,int128,uint256,uint256,address)"
                      : "exchange_underlying(int128,int128,uint256,uint256)";
                    const args = mrAbi.decodeFunctionData(fnName, c.data);
                    assert.equal(BigInt(args[0]), cfg.expectedArgs[0]);
                    assert.equal(BigInt(args[1]), cfg.expectedArgs[1]);
                    balIn -= 5_000n; allow -= 5_000n; balOut += 4_990n; swaps++;
                    return toBeHex(4_990n, 32);
                  }
                  throw new Error(`reverted getter ${sel}`);
                }
                throw new Error(`unexpected ${target}:${sel}`);
              },
            });
            assert.equal(swaps, 1);
            return { ok: true, amountOut: 4_990n };
          } catch (err) {
            return { ok: false, reason: err instanceof Error ? err.message : String(err) };
          }
        },
      });
    };

    const res3 = await solve({
      pool: address(selector === "0x44ee1986" ? 0xc01 : 0xd01),
      coins: [m0, b0, b1],
      tIn: m0,
      tOut: b1,
      expectedArgs: [0n, 2n],
    });
    assert.equal(res3.status, "bound");
    assert.equal(res3.adjudication, "unique");
    assert.equal(res3.leg.programKey, key3Coin);

    const res4 = await solve({
      pool: address(selector === "0x44ee1986" ? 0xc02 : 0xd02),
      coins: [m0, b0, b1, b2],
      tIn: m0,
      tOut: b2,
      expectedArgs: [0n, 3n],
    });
    assert.equal(res4.status, "bound");
    assert.equal(res4.adjudication, "unique");
    assert.equal(res4.leg.programKey, key4Coin);

    if (selector === "0xa6417ed6") {
      // Legacy 3pool MetaPool exists in MetaRegistry with LEGACY_HANDLER: must NOT tie!
      const resLegacy = await solve({
        pool: address(0xd03),
        handler: LEGACY_HANDLER,
        legacyBasePool: THREEPOOL_BASE,
        legacyCoin0: m0,
        coins: [m0, DAI, USDC, USDT],
        tIn: m0,
        tOut: USDC,
        expectedArgs: [0n, 2n],
      });
      assert.equal(resLegacy.status, "bound");
      assert.equal(resLegacy.adjudication, "unique");
      assert.equal(resLegacy.leg.programKey, key3Pool);
    }
  }

  const rejects = new BlockScanSimRejectCache();
  const sampleEdge: TokenEdge = Object.freeze({
    tokenIn: m0,
    tokenOut: b1,
    target: address(0xc01),
    instanceKey: "ng-pool-1",
    adapterId: "execution:0x44ee1986:test",
    canonicalEdgeId: "edge-ng-1" as TokenEdge["canonicalEdgeId"],
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: false,
  });
  rejects.recordPool(sampleEdge, { success: false, failure: { kind: "revert", code: "TRANSACTION_REVERTED" } } as any, { amount: 1n, p: 1n });
  assert.equal(rejects.hasPool(sampleEdge), true);
  assert.equal(rejects.reopenPools([sampleEdge]), 1);
  assert.equal(rejects.hasPool(sampleEdge), false);
});
