import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, ZeroAddress, hexlify, toBeHex } from "ethers";
import { RuntimeAmountProgram, runtimeAmountFlowAdapter } from "../../adapters/runtime-amount-program.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { compileSelectorExecutionSource, readSelectorProgramSourcesSync } from "../build-selector-execution-source.js";
import { buildDeclarativeExecutionProgram } from "../venues/declarative-execution.js";
import { collectCandidateImmutableTopologyCalls } from "../venues/declarative-immutable-topology.js";
import { createDeclarativeRuntimeMathRegistry } from "../venues/declarative-runtime-math.js";
import { runtimeNativeBoundary, RUNTIME_WRAP } from "../venues/runtime-execution.js";
import { readSelectorDiscoveryRuleHash } from "../venues/selector-discovery-rule-hash.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { createSelectorNativeRuntime } from "../venues/selector-native-runtime.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import {
  SelectorProgramBindingStore,
  resolveSelectorProgramByTrial,
  sqlEdgeBindingKey,
} from "../venues/selector-program-bindings.js";
import { selectExecutionPrograms } from "../venues/selector-program-role.js";
import {
  assertVerifiedSelectorSourceCall,
  createSelectorSourceCallWitnessReader,
} from "../venues/selector-source-call-witness.js";
import { selectorSourceGraphNomination } from "../venues/selector-source-graph.js";
import {
  assertSelectorSourceIdentity,
  createSelectorIdentityRequestReader,
  issueDirectSelectorSourceIdentity,
  readSelectorSourceIdentity,
} from "../venues/selector-source-identity.js";
import { assertRuntimeGuardRejects, inspectRuntime } from "./runtime-program-testkit.js";
import { loadCompiledSelectorFamily, verifySelectorRealTxFixture, type RealTxSelectorFixture } from "./selector-real-tx-replay-testkit.js";

const W2_FAMILIES = [
  "3df02124",
  "5b41b908",
  "44ee1986",
  "a6417ed6",
  "65b2489b",
  "e2ad025a",
] as const;

const EXECUTOR = "0x0000000000000000000000000000000000e1ec01";
const ORIGIN = "0x0000000000000000000000000000000000011901";
const ROUTER = "0x0000000000000000000000000000000000022902";
const SOURCE = Object.freeze({
  number: 26_600_000,
  generation: 26_600_000,
  hash: "0x" + "ab".repeat(32),
});

const ETH_SENTINEL = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const WETH = ADDR.WETH.toLowerCase();
const STETH = "0xae7ab96520de3a18e5e111b5eaab095312d7fe84";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
const THREE_CRV = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";

const ABI_CODER = AbiCoder.defaultAbiCoder();
const CURVE_ABI = new Interface([
  "function coins(uint256) view returns (address)",
  "function coins(int128) view returns (address)",
  "function underlying_coins(uint256) view returns (address)",
  "function underlying_coins(int128) view returns (address)",
  "function base_pool() view returns (address)",
  "function exchange(int128, int128, uint256, uint256) payable returns (uint256)",
  "function exchange(uint256, uint256, uint256, uint256) payable returns (uint256)",
  "function exchange_underlying(int128, int128, uint256, uint256) returns (uint256)",
  "function exchange_underlying(int128, int128, uint256, uint256, address) returns (uint256)",
  "function exchange_underlying(uint256, uint256, uint256, uint256) returns (uint256)",
  "function exchange_underlying(uint256, uint256, uint256, uint256, address) returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function transfer(address, uint256) returns (bool)",
  "function transferFrom(address, address, uint256) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event TokenExchange(address indexed buyer, int128 sold_id, uint256 tokens_sold, int128 bought_id, uint256 tokens_bought)",
  "event TokenExchange(address indexed buyer, uint256 sold_id, uint256 tokens_sold, uint256 bought_id, uint256 tokens_bought)",
  "event TokenExchange(address indexed buyer, uint256 sold_id, uint256 tokens_sold, uint256 bought_id, uint256 tokens_bought, uint256 fee, uint256 packed_price_scale)",
]);

function addr(n: number): string {
  return toBeHex(n, 20).toLowerCase();
}

function encodeAddr(value: string): string {
  return ABI_CODER.encode(["address"], [value]).toLowerCase();
}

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
    txHash: "0x" + "55".repeat(32),
    callPath: "0",
    innerSwapPath: null,
    recipes,
  };
}

test("all 6 W2 Curve families compile cleanly, match selector-<hex>.json, and omit requireBool across all 29 programs", async () => {
  const scriptsUrl = new URL("../../../../scripts/", import.meta.url);
  let totalExecPrograms = 0;

  for (const tag of W2_FAMILIES) {
    const dirUrl = new URL(`../venues/selector-native/selector-${tag}-family/`, import.meta.url);
    const execSrc = JSON.parse(readFileSync(new URL("execution.source.json", dirUrl), "utf8"));
    const idSrc = JSON.parse(readFileSync(new URL("identity.source.json", dirUrl), "utf8"));
    const programSources = readSelectorProgramSourcesSync(dirUrl);
    const ruleHash = await readSelectorDiscoveryRuleHash(dirUrl, scriptsUrl);
    const compiled = compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources);
    const generated = JSON.parse(readFileSync(new URL(`selector-${tag}.json`, dirUrl), "utf8"));

    assert.deepEqual(generated, compiled, `selector-${tag}.json out of sync with authored sources`);
    const def = normalizeSelectorNativeExecutionDefinition(compiled);
    assert.equal(def.directState?.discoveryRuleHash, ruleHash);

    const execEntries = selectExecutionPrograms(def);
    totalExecPrograms += execEntries.length;

    for (const ps of programSources) {
      for (const step of ps.steps ?? []) {
        if (step.approval) {
          assert.equal(Object.hasOwn(step.approval, "requireBool"), false, `${tag}/${ps.id} still has requireBool`);
          assert.equal(step.approval.mode, "exact-clear");
          assert.equal(step.approval.verifyAllowance, true);
        }
      }
    }

    if (tag === "3df02124" || tag === "5b41b908") {
      assert.equal(idSrc.allowNativeToken, true);
      for (const entry of execEntries) {
        assert.equal((entry.program.projection?.descriptor as any)?.allowNativeToken, true);
        for (const minAmountOut of [1n, 1000n]) {
          for (const [tokenIn, tokenOut] of [
            [DAI, USDC],
            [USDT, USDC],
            [ZeroAddress, STETH],
            [STETH, ZeroAddress],
          ] as const) {
            const rt = createSelectorNativeRuntime(def, entry.program);
            const math = entry.program.runtimeMath
              ? createDeclarativeRuntimeMathRegistry(entry.program.runtimeMath.models ?? []).bind({
                  version: entry.program.runtimeMath.version,
                  entries: entry.program.runtimeMath.entries,
                })
              : undefined;
            const prog = buildDeclarativeExecutionProgram(
              entry.program.execution as any,
              {
                target: addr(0x7001),
                pool: addr(0x7001),
                executor: EXECUTOR,
                recipient: EXECUTOR,
                minAmountOut,
                route: { target: addr(0x7001), pool: addr(0x7001), tokenIn, tokenOut },
                source: SOURCE,
                runtimeEvidence: [],
              },
              rt.resources,
              math ? { math } : {},
            );
            assert(prog.bytes().length > 1);
          }
        }
      }
    }
  }

  assert.equal(totalExecPrograms, 31, "expected 31 total Curve execution programs across the 6 families");
});

test("void-return USDT.approve() succeeds across all 6 Curve families while silent non-approval still fails verifyAllowance", async () => {
  const cases: {
    selector: string;
    pool: string;
    tokenIn: string;
    tokenOut: string;
    coinsUint?: readonly string[];
    underlyingUint?: readonly string[];
    expectedIndices: [bigint, bigint];
    swapSig: string;
    hasReceiver: boolean;
  }[] = [
    // 0x3df02124: Curve 3pool (DAI, USDC, USDT) -> USDT (2) to DAI (0)
    {
      selector: "0x3df02124",
      pool: "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7",
      tokenIn: USDT,
      tokenOut: DAI,
      coinsUint: [DAI, USDC, USDT],
      expectedIndices: [2n, 0n],
      swapSig: "exchange(int128,int128,uint256,uint256)",
      hasReceiver: false,
    },
    // 0x5b41b908: TricryptoUSDT (USDT, WBTC, WETH) -> USDT (0) to WETH (2)
    {
      selector: "0x5b41b908",
      pool: "0xf5f5b97624542d72a9e06f04804bf81baa15e2b4",
      tokenIn: USDT,
      tokenOut: WETH,
      coinsUint: [USDT, WBTC, WETH],
      expectedIndices: [0n, 2n],
      swapSig: "exchange(uint256,uint256,uint256,uint256)",
      hasReceiver: false,
    },
    // 0x44ee1986: 3Pool MetaPool (MIM, 3Crv) -> USDT (3) to MIM (0)
    {
      selector: "0x44ee1986",
      pool: "0x5a6a4d54456819380173272a5e8e9b9904bdf41b",
      tokenIn: USDT,
      tokenOut: addr(0x9991),
      coinsUint: [addr(0x9991), THREE_CRV],
      expectedIndices: [3n, 0n],
      swapSig: "exchange_underlying(int128,int128,uint256,uint256,address)",
      hasReceiver: true,
    },
    // 0xa6417ed6: 3Pool MetaPool (MIM, 3Crv) -> USDT (3) to MIM (0)
    {
      selector: "0xa6417ed6",
      pool: "0x5a6a4d54456819380173272a5e8e9b9904bdf41b",
      tokenIn: USDT,
      tokenOut: addr(0x9992),
      coinsUint: [addr(0x9992), THREE_CRV],
      expectedIndices: [3n, 0n],
      swapSig: "exchange_underlying(int128,int128,uint256,uint256)",
      hasReceiver: false,
    },
    // 0x65b2489b: Curve Crypto exchange_underlying 4-arg -> USDT (0) to WBTC (1)
    {
      selector: "0x65b2489b",
      pool: addr(0x8801),
      tokenIn: USDT,
      tokenOut: WBTC,
      coinsUint: [USDT, WBTC, WETH],
      expectedIndices: [0n, 1n],
      swapSig: "exchange_underlying(uint256,uint256,uint256,uint256)",
      hasReceiver: false,
    },
    // 0xe2ad025a: Curve Crypto exchange_underlying 5-arg -> USDT (0) to WETH (2)
    {
      selector: "0xe2ad025a",
      pool: addr(0x8802),
      tokenIn: USDT,
      tokenOut: WETH,
      coinsUint: [USDT, WBTC, WETH],
      expectedIndices: [0n, 2n],
      swapSig: "exchange_underlying(uint256,uint256,uint256,uint256,address)",
      hasReceiver: true,
    },
  ];

  const coinsUintSel = CURVE_ABI.getFunction("coins(uint256)")!.selector.toLowerCase();
  const underUintSel = CURVE_ABI.getFunction("underlying_coins(uint256)")!.selector.toLowerCase();

  for (const tc of cases) {
    const { definition } = await loadCompiledSelectorFamily(tc.selector);
    const store = new SelectorProgramBindingStore({ loadStaticFiles: false });
    const edge = {
      chainId: 1 as const,
      selector: tc.selector,
      poolAddress: tc.pool,
      tokenIn: tc.tokenIn,
      tokenOut: tc.tokenOut,
      executionParamEvidence: makeUniformEvidence(definition),
    };
    const amountIn = 25_000_000n;
    const amountOut = 24_950_000n;

    const runLeg = (programHex: string, brokenAllowance = false) => {
      let balIn = amountIn * 2n;
      let balOut = 0n;
      let allowance = 0n;
      const approveCalls: bigint[] = [];
      let swaps = 0;

      inspectRuntime(programHex, amountIn, {
        nativeBalance: () => 0n,
        call(c) {
          const target = c.target.toLowerCase();
          const sel = c.data.slice(0, 10).toLowerCase();
          if (target === tc.tokenIn || target === tc.tokenOut) {
            const parsed = CURVE_ABI.parseTransaction({ data: c.data })!;
            if (parsed.name === "balanceOf") {
              return toBeHex(target === tc.tokenIn ? balIn : balOut, 32);
            }
            if (parsed.name === "allowance") {
              return toBeHex(allowance, 32);
            }
            if (parsed.name === "approve") {
              assert.equal(target, USDT, "approve must target USDT");
              const nextAmt = BigInt(parsed.args[1]);
              approveCalls.push(nextAmt);
              if (!brokenAllowance) allowance = nextAmt;
              // Void-return USDT.approve(spender, amount) returns 0 bytes ("0x")!
              return "0x";
            }
          }
          if (target === tc.pool) {
            if (sel === coinsUintSel) {
              if (!tc.coinsUint) throw new Error("reverted coins(uint256)");
              const idx = Number(CURVE_ABI.decodeFunctionData("coins(uint256)", c.data)[0]);
              if (idx >= tc.coinsUint.length) throw new Error("oob coins(uint256)");
              return encodeAddr(tc.coinsUint[idx]!);
            }
            if (sel === underUintSel) {
              if (!tc.underlyingUint) throw new Error("reverted underlying_coins(uint256)");
              const idx = Number(CURVE_ABI.decodeFunctionData("underlying_coins(uint256)", c.data)[0]);
              if (idx >= tc.underlyingUint.length) throw new Error("oob underlying_coins(uint256)");
              return encodeAddr(tc.underlyingUint[idx]!);
            }
            if (sel === tc.selector) {
              const args = CURVE_ABI.decodeFunctionData(tc.swapSig, c.data);
              assert.equal(BigInt(args[0]), tc.expectedIndices[0], `${tc.selector} indexIn`);
              assert.equal(BigInt(args[1]), tc.expectedIndices[1], `${tc.selector} indexOut`);
              assert.equal(BigInt(args[2]), amountIn);
              if (tc.hasReceiver) {
                assert.equal(String(args[4]).toLowerCase(), EXECUTOR);
              }
              assert(allowance >= amountIn, "insufficient USDT allowance");
              allowance -= amountIn;
              balIn -= amountIn;
              balOut += amountOut;
              swaps++;
              // Curve 3pool & legacy pools have void return on exchange(); verify "0x" works too!
              return "0x";
            }
          }
          throw new Error(`unexpected call ${target}:${sel}`);
        },
      });

      assert.equal(swaps, 1);
      assert.deepEqual(approveCalls, [0n, amountIn, 0n]);
      assert.equal(allowance, 0n);
    };

    const resolved = await resolveSelectorProgramByTrial({
      definition,
      edgeKey: sqlEdgeBindingKey(edge),
      store,
      compileCandidates: pk =>
        compileSqlTrialLegs({
          source: SOURCE,
          definition,
          executor: EXECUTOR,
          transactionOrigin: ORIGIN,
          edge,
          programKey: pk,
          ignoreBindingCache: pk === undefined,
        }).legs,
      evaluateLeg(leg) {
        try {
          runLeg(leg.leg.program, false);
          return { ok: true, amountOut };
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
      },
    });

    assert(
      resolved.status === "bound" || resolved.status === "fast-single",
      `${tc.selector} failed void-return USDT swap`,
    );
    if (resolved.status === "fast-single") {
      runLeg(resolved.leg.leg.program, false);
    }

    // Verify verifyAllowance still guards against silent non-approval
    assertRuntimeGuardRejects(() => runLeg(resolved.leg.leg.program, true), "equality");
  }
});

test("0x3df02124 and 0x5b41b908 execute central native ETH (0x0 <-> stETH) across 2/3/4/5/8-coin & Crypto pools and wrap native output via runtimeNativeBoundary", async () => {
  const stEthPool = "0xdc24316b9ae028f1497c275eb9192a3ea0f67022";
  const cryptoEthPool = addr(0x7702);
  const coinsUintSel = CURVE_ABI.getFunction("coins(uint256)")!.selector.toLowerCase();

  for (const spec of [
    {
      selector: "0x3df02124" as const,
      pool: stEthPool,
      coins: [ETH_SENTINEL, STETH],
      swapSig: "exchange(int128,int128,uint256,uint256)",
      ethIdx: 0n,
      tokIdx: 1n,
    },
    {
      selector: "0x5b41b908" as const,
      pool: cryptoEthPool,
      coins: [USDT, WBTC, ETH_SENTINEL],
      swapSig: "exchange(uint256,uint256,uint256,uint256)",
      ethIdx: 2n,
      tokIdx: 0n,
    },
  ]) {
    const { definition } = await loadCompiledSelectorFamily(spec.selector);
    const partnerToken = spec.selector === "0x3df02124" ? STETH : USDT;

    for (const [tokenIn, tokenOut, expectedInIdx, expectedOutIdx] of [
      [ZeroAddress, partnerToken, spec.ethIdx, spec.tokIdx],
      [partnerToken, ZeroAddress, spec.tokIdx, spec.ethIdx],
    ] as const) {
      const edge = {
        chainId: 1 as const,
        selector: spec.selector,
        poolAddress: spec.pool,
        tokenIn,
        tokenOut,
      };

      // 1. Graph nomination keeps canonical 0x0 native ETH coordinate
      const graph = selectorSourceGraphNomination(definition, edge);
      assert.equal(graph.tokenIn, tokenIn);
      assert.equal(graph.tokenOut, tokenOut);

      // 2. 0-RPC direct identity
      const direct = issueDirectSelectorSourceIdentity({ definition, edge, source: SOURCE });
      assert.equal(direct.matches.length, 1, direct.issues.join("; "));
      assert.equal(direct.matches[0]!.descriptor.allowNativeToken, true);
      assertSelectorSourceIdentity(direct.matches[0]!, { definition, edge, source: SOURCE });

      // 3. RPC identity maps Curve 0xEeee...EeeE sentinel -> canonical 0x0000...0000
      const rpcReader = createSelectorIdentityRequestReader({
        source: SOURCE,
        readCode: async () => "0x6001",
        read: async (_to, data) => {
          assert.equal(data.slice(0, 10).toLowerCase(), coinsUintSel);
          const idx = Number(CURVE_ABI.decodeFunctionData("coins(uint256)", data)[0]);
          return encodeAddr(spec.coins[idx]!);
        },
      });
      const rpcId = await readSelectorSourceIdentity({
        definition,
        edge,
        source: SOURCE,
        readRequests: rpcReader,
      });
      assert.equal(rpcId.matches.length, 1, rpcId.issues.join("; "));
      assert.equal(rpcId.matches[0]!.direction, `coin${expectedInIdx}-to-coin${expectedOutIdx}`);

      // 4. Trial leg compilation + BotVM execution
      const store = new SelectorProgramBindingStore({ loadStaticFiles: false });
      const evidence = makeUniformEvidence(definition);
      const amountIn = 2_000_000_000_000_000_000n;
      const amountOut = 1_995_000_000_000_000_000n;

      const executeProgram = (programHex: string, folded = false) => {
        const isNativeIn = tokenIn === ZeroAddress;
        let ethBal = isNativeIn ? amountIn * 3n : 500_000_000_000_000_000n;
        let tokBal = isNativeIn ? 0n : amountIn * 3n;
        let allowance = 0n;
        const approves: bigint[] = [];
        let swaps = 0;

        inspectRuntime(programHex, amountIn, {
          nativeBalance: () => ethBal,
          call(c) {
            const target = c.target.toLowerCase();
            const sel = c.data.slice(0, 10).toLowerCase();
            if (target === partnerToken) {
              const parsed = CURVE_ABI.parseTransaction({ data: c.data })!;
              if (parsed.name === "balanceOf") return toBeHex(tokBal, 32);
              if (parsed.name === "allowance") return toBeHex(allowance, 32);
              if (parsed.name === "approve") {
                assert.equal(isNativeIn, false, "native ETH input must not call ERC20 approve");
                const v = BigInt(parsed.args[1]);
                approves.push(v);
                allowance = v;
                return target === USDT ? "0x" : toBeHex(1, 32);
              }
            }
            if (target === spec.pool) {
              if (sel === coinsUintSel) {
                assert.equal(folded, false, "folded program must not call coins(uint256) at runtime");
                const idx = Number(CURVE_ABI.decodeFunctionData("coins(uint256)", c.data)[0]);
                if (idx >= spec.coins.length) throw new Error("reverted coins oob");
                return encodeAddr(spec.coins[idx]!);
              }
              if (sel === spec.selector) {
                const args = CURVE_ABI.decodeFunctionData(spec.swapSig, c.data);
                assert.equal(BigInt(args[0]), expectedInIdx);
                assert.equal(BigInt(args[1]), expectedOutIdx);
                assert.equal(BigInt(args[2]), amountIn);
                if (isNativeIn) {
                  assert.equal(c.value, amountIn, "native ETH input must forward msg.value = amountIn");
                  ethBal -= amountIn;
                  tokBal += amountOut;
                } else {
                  assert.equal(c.value, 0n, "ERC20 input must send msg.value = 0");
                  assert(allowance >= amountIn);
                  allowance -= amountIn;
                  tokBal -= amountIn;
                  ethBal += amountOut;
                }
                swaps++;
                return toBeHex(amountOut, 32);
              }
            }
            throw new Error(`unexpected call ${target}:${sel}`);
          },
        });

        assert.equal(swaps, 1);
        if (isNativeIn) {
          assert.deepEqual(approves, []);
        } else {
          assert.deepEqual(approves, [0n, amountIn, 0n]);
          assert.equal(allowance, 0n);
        }
      };

      const resolved = await resolveSelectorProgramByTrial({
        definition,
        edgeKey: sqlEdgeBindingKey(edge),
        store,
        compileCandidates: pk =>
          compileSqlTrialLegs({
            source: SOURCE,
            definition,
            executor: EXECUTOR,
            transactionOrigin: ORIGIN,
            edge: { ...edge, executionParamEvidence: evidence },
            programKey: pk,
            ignoreBindingCache: pk === undefined,
          }).legs,
        evaluateLeg(leg) {
          try {
            executeProgram(leg.leg.program, false);
            return { ok: true, amountOut };
          } catch (err) {
            return { ok: false, reason: err instanceof Error ? err.message : String(err) };
          }
        },
      });
      assert(resolved.status === "bound" || resolved.status === "fast-single");
      if (resolved.status === "fast-single") {
        executeProgram(resolved.leg.leg.program, false);
      }

      // 5. Verify static topology folding bakes exact indexIn/indexOut for native ETH routes too
      const winningEntry = selectExecutionPrograms(definition).find(e => e.programKey === resolved.leg.programKey)!;
      const topoSpecs = collectCandidateImmutableTopologyCalls({
        definition,
        edge,
        executor: EXECUTOR,
        transactionOrigin: ORIGIN,
        programKey: winningEntry.programKey,
      });
      assert(topoSpecs.length >= 2);
      const foldedMap = new Map<string, "reverted" | string>();
      for (const s of topoSpecs) {
        const idx = Number(CURVE_ABI.decodeFunctionData("coins(uint256)", s.calldata)[0]);
        foldedMap.set(`${s.target}:${s.calldata}`, idx < spec.coins.length ? encodeAddr(spec.coins[idx]!) : "reverted");
      }
      const rt = createSelectorNativeRuntime(definition, winningEntry.program);
      const math = createDeclarativeRuntimeMathRegistry(winningEntry.program.runtimeMath!.models).bind({
        version: winningEntry.program.runtimeMath!.version,
        entries: winningEntry.program.runtimeMath!.entries,
      });
      const foldedCompiled = buildDeclarativeExecutionProgram(
        winningEntry.program.execution as any,
        {
          target: spec.pool,
          pool: spec.pool,
          executor: EXECUTOR,
          recipient: EXECUTOR,
          minAmountOut: 1n,
          route: { target: spec.pool, pool: spec.pool, tokenIn, tokenOut },
          source: SOURCE,
          runtimeEvidence: [],
        },
        rt.resources,
        { math, foldedStaticCallResults: foldedMap },
      );
      executeProgram(hexlify(foldedCompiled.bytes()), true);

      // 6. For token -> 0x0 (e.g. stETH -> 0x0), verify wrapping native ETH output back via runtimeNativeBoundary
      if (tokenOut === ZeroAddress) {
        const outer = new RuntimeAmountProgram();
        const boundary = runtimeNativeBoundary(outer, WETH);
        outer.run(resolved.leg.leg.program, 0, 1);
        boundary.wrapOutput();
        boundary.assertRestored();

        const preExistingEth = 777_000_000_000_000_000n;
        let ethBal = preExistingEth;
        let wethBal = 100n;
        let tokBal = amountIn * 2n;
        let allowance = 0n;

        inspectRuntime(hexlify(outer.bytes()), amountIn, {
          nativeBalance: () => ethBal,
          call(c) {
            const target = c.target.toLowerCase();
            const sel = c.data.slice(0, 10).toLowerCase();
            if (target === WETH) {
              const wrapTx = RUNTIME_WRAP.parseTransaction({ data: c.data, value: c.value })!;
              assert.equal(wrapTx.name, "deposit");
              assert.equal(c.value, amountOut);
              ethBal -= c.value;
              wethBal += c.value;
              return "0x";
            }
            if (target === partnerToken) {
              const parsed = CURVE_ABI.parseTransaction({ data: c.data })!;
              if (parsed.name === "balanceOf") return toBeHex(tokBal, 32);
              if (parsed.name === "allowance") return toBeHex(allowance, 32);
              if (parsed.name === "approve") {
                allowance = BigInt(parsed.args[1]);
                return target === USDT ? "0x" : toBeHex(1, 32);
              }
            }
            if (target === spec.pool && sel === coinsUintSel) {
              const idx = Number(CURVE_ABI.decodeFunctionData("coins(uint256)", c.data)[0]);
              return encodeAddr(spec.coins[idx]!);
            }
            if (target === spec.pool && sel === spec.selector) {
              allowance -= amountIn;
              tokBal -= amountIn;
              ethBal += amountOut;
              return toBeHex(amountOut, 32);
            }
            throw new Error(`unexpected boundary call ${target}:${sel}`);
          },
        });

        assert.equal(ethBal, preExistingEth, "pre-existing native ETH inventory must be untouched");
        assert.equal(wethBal, 100n + amountOut, "exact Curve native ETH receipt must wrap into WETH");
        assert.equal(allowance, 0n);
      }
    }
  }

  // Also test 8-coin Curve pool in 0x3df02124 with ETH_SENTINEL at coin7 (8th coin) within <= 128 VM instructions!
  {
    const { definition } = await loadCompiledSelectorFamily("0x3df02124");
    const pool8 = addr(0x7708);
    const coins8 = [addr(0x101), addr(0x102), addr(0x103), addr(0x104), addr(0x105), addr(0x106), STETH, ETH_SENTINEL];
    const store = new SelectorProgramBindingStore({ loadStaticFiles: false });
    const edge8 = {
      chainId: 1 as const,
      selector: "0x3df02124",
      poolAddress: pool8,
      tokenIn: ZeroAddress,
      tokenOut: STETH,
      executionParamEvidence: makeUniformEvidence(definition),
    };
    const amountIn = 1_000_000n;
    const amountOut = 999_000n;
    const res8 = await resolveSelectorProgramByTrial({
      definition,
      edgeKey: sqlEdgeBindingKey(edge8),
      store,
      compileCandidates: pk =>
        compileSqlTrialLegs({
          source: SOURCE,
          definition,
          executor: EXECUTOR,
          transactionOrigin: ORIGIN,
          edge: edge8,
          programKey: pk,
          ignoreBindingCache: pk === undefined,
        }).legs,
      evaluateLeg(leg) {
        try {
          let ethBal = amountIn * 2n;
          let stBal = 0n;
          inspectRuntime(leg.leg.program, amountIn, {
            nativeBalance: () => ethBal,
            call(c) {
              const target = c.target.toLowerCase();
              const sel = c.data.slice(0, 10).toLowerCase();
              if (target === STETH) return toBeHex(stBal, 32);
              if (target === pool8 && sel === coinsUintSel) {
                const idx = Number(CURVE_ABI.decodeFunctionData("coins(uint256)", c.data)[0]);
                return encodeAddr(coins8[idx]!);
              }
              if (target === pool8 && sel === "0x3df02124") {
                const args = CURVE_ABI.decodeFunctionData("exchange(int128,int128,uint256,uint256)", c.data);
                assert.equal(BigInt(args[0]), 7n);
                assert.equal(BigInt(args[1]), 6n);
                assert.equal(c.value, amountIn);
                ethBal -= amountIn;
                stBal += amountOut;
                return toBeHex(amountOut, 32);
              }
              throw new Error(`unexpected ${target}:${sel}`);
            },
          });
          return { ok: true, amountOut };
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
      },
    });
    assert.equal(res8.status, "bound");
    assert.equal(res8.adjudication, "unique");
  }

  // Also test closed-loop 0x0 -> stETH -> 0x0 via runtimeAmountFlowAdapter
  {
    const { definition } = await loadCompiledSelectorFamily("0x3df02124");
    const pairKey = selectExecutionPrograms(definition).find(e =>
      Object.hasOwn(e.program.runtimeMath?.entries ?? {}, "pairIndices"),
    )!.programKey;
    const evidence = makeUniformEvidence(definition);
    const legIn = compileSqlTrialLegs({
      source: SOURCE,
      definition,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      programKey: pairKey,
      edge: { chainId: 1, selector: "0x3df02124", poolAddress: stEthPool, tokenIn: ZeroAddress, tokenOut: STETH, executionParamEvidence: evidence },
    }).legs[0]!;
    const legOut = compileSqlTrialLegs({
      source: SOURCE,
      definition,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      programKey: pairKey,
      edge: { chainId: 1, selector: "0x3df02124", poolAddress: stEthPool, tokenIn: STETH, tokenOut: ZeroAddress, executionParamEvidence: evidence },
    }).legs[0]!;

    let ethBal = 5_000n;
    let stBal = 0n;
    let stAllow = 0n;
    const encoded = runtimeAmountFlowAdapter.encode(
      {
        adapterId: "runtime-amount-flow",
        target: EXECUTOR,
        tokenIn: ZeroAddress,
        tokenOut: ZeroAddress,
        amount: 1_000n,
        params: {
          minimumReturn: 1_050n,
          quoteToleranceRawUnits: 0n,
          legs: JSON.stringify([
            { tokenIn: ZeroAddress, tokenOut: STETH, program: legIn.leg.program },
            { tokenIn: STETH, tokenOut: ZeroAddress, program: legOut.leg.program },
          ]),
        },
        children: [],
      } as any,
      EXECUTOR,
    );
    assert.equal(encoded[0], 0x0e);
    inspectRuntime(
      hexlify(encoded.slice(36)),
      1_000n,
      {
        nativeBalance: () => ethBal,
        call(c) {
          const target = c.target.toLowerCase();
          const sel = c.data.slice(0, 10).toLowerCase();
          if (target === STETH) {
            const tx = CURVE_ABI.parseTransaction({ data: c.data })!;
            if (tx.name === "balanceOf") return toBeHex(stBal, 32);
            if (tx.name === "allowance") return toBeHex(stAllow, 32);
            if (tx.name === "approve") {
              stAllow = BigInt(tx.args[1]);
              return toBeHex(1, 32);
            }
          }
          if (target === stEthPool && sel === coinsUintSel) {
            const idx = Number(CURVE_ABI.decodeFunctionData("coins(uint256)", c.data)[0]);
            return encodeAddr([ETH_SENTINEL, STETH][idx]!);
          }
          if (target === stEthPool && sel === "0x3df02124") {
            const args = CURVE_ABI.decodeFunctionData("exchange(int128,int128,uint256,uint256)", c.data);
            const amt = BigInt(args[2]);
            if (BigInt(args[0]) === 0n) {
              assert.equal(c.value, amt);
              ethBal -= amt;
              stBal += 1_100n;
              return toBeHex(1_100n, 32);
            }
            assert.equal(c.value, 0n);
            stAllow -= amt;
            stBal -= amt;
            ethBal += 1_080n;
            return toBeHex(1_080n, 32);
          }
          throw new Error(`unexpected ${target}:${sel}`);
        },
      },
      { output: true },
    );
    assert.equal(ethBal, 5_080n);
    assert.equal(stBal, 0n);
    assert.equal(stAllow, 0n);
  }
});

test("0x3df02124 and 0x5b41b908 discover() + createSelectorSourceCallWitnessReader + assertVerifiedSelectorSourceCall verify 0x0 -> stETH and stETH -> 0x0", async () => {
  const { discoverFamilyEventEdges } = await import(
    new URL("../../../../scripts/selector-family-event-discovery.mjs", import.meta.url).href
  );

  const stEthPool = "0xdc24316b9ae028f1497c275eb9192a3ea0f67022";
  const cryptoPool = addr(0x7709);
  const amountIn = 1_500_000_000_000_000_000n;
  const amountOut = 1_498_000_000_000_000_000n;

  for (const spec of [
    {
      selector: "0x3df02124" as const,
      pool: stEthPool,
      swapSig: "exchange(int128,int128,uint256,uint256)",
      eventSig: "TokenExchange(address,int128,uint256,int128,uint256)",
      isNg: false,
    },
    {
      selector: "0x5b41b908" as const,
      pool: cryptoPool,
      swapSig: "exchange(uint256,uint256,uint256,uint256)",
      eventSig: "TokenExchange(address,uint256,uint256,uint256,uint256)",
      isNg: false,
    },
    {
      selector: "0x5b41b908" as const,
      pool: cryptoPool,
      swapSig: "exchange(uint256,uint256,uint256,uint256)",
      eventSig: "TokenExchange(address,uint256,uint256,uint256,uint256,uint256,uint256)",
      isNg: true,
    },
  ]) {
    const { definition } = await loadCompiledSelectorFamily(spec.selector);

    for (const direction of ["eth-to-steth", "steth-to-eth"] as const) {
      const isEthIn = direction === "eth-to-steth";
      const soldId = isEthIn ? 0n : 1n;
      const boughtId = isEthIn ? 1n : 0n;
      const tokenIn = isEthIn ? ZeroAddress : STETH;
      const tokenOut = isEthIn ? STETH : ZeroAddress;
      const txHash = ("0x" + (isEthIn ? "aa" : "bb") + (spec.isNg ? "cc" : "dd") + spec.selector.slice(2).padEnd(60, "1")).toLowerCase();

      const calldata = CURVE_ABI.encodeFunctionData(spec.swapSig, [soldId, boughtId, amountIn, 1n]);
      const evFrag = CURVE_ABI.getEvent(spec.eventSig)!;
      const evLog = CURVE_ABI.encodeEventLog(
        evFrag,
        spec.isNg
          ? [ROUTER, soldId, amountIn, boughtId, amountOut, 100n, 200n]
          : [ROUTER, soldId, amountIn, boughtId, amountOut],
      );
      const trLog = CURVE_ABI.encodeEventLog(
        CURVE_ABI.getEvent("Transfer")!,
        isEthIn ? [spec.pool, ROUTER, amountOut] : [ROUTER, spec.pool, amountIn],
      );

      const rpcQty = (v: number | bigint) => "0x" + BigInt(v).toString(16);

      const traceChildLog = {
        address: STETH,
        topics: [...trLog.topics],
        data: trLog.data,
        index: rpcQty(0),
        position: rpcQty(0),
      };
      const tracePoolLog = {
        address: spec.pool,
        topics: [...evLog.topics],
        data: evLog.data,
        index: rpcQty(1),
        position: rpcQty(isEthIn ? 1 : 2),
      };

      const actionFrame = isEthIn
        ? {
            type: "CALL",
            from: ROUTER,
            to: spec.pool,
            input: calldata,
            output: toBeHex(amountOut, 32),
            value: rpcQty(amountIn),
            logs: [tracePoolLog],
            calls: [
              {
                type: "CALL",
                from: spec.pool,
                to: STETH,
                input: CURVE_ABI.encodeFunctionData("transfer", [ROUTER, amountOut]),
                output: toBeHex(1, 32),
                value: "0x0",
                logs: [traceChildLog],
              },
            ],
          }
        : {
            type: "CALL",
            from: ROUTER,
            to: spec.pool,
            input: calldata,
            output: toBeHex(amountOut, 32),
            value: "0x0",
            logs: [tracePoolLog],
            calls: [
              {
                type: "CALL",
                from: spec.pool,
                to: STETH,
                input: CURVE_ABI.encodeFunctionData("transferFrom", [ROUTER, spec.pool, amountIn]),
                output: toBeHex(1, 32),
                value: "0x0",
                logs: [traceChildLog],
              },
              {
                type: "CALL",
                from: spec.pool,
                to: ROUTER,
                input: "0x",
                output: "0x",
                value: rpcQty(amountOut),
                logs: [],
              },
            ],
          };

      const trace = {
        type: "CALL",
        from: ORIGIN,
        to: ROUTER,
        input: "0x12345678",
        value: isEthIn ? rpcQty(amountIn) : "0x0",
        calls: [actionFrame],
      };

      const tx = {
        hash: txHash,
        from: ORIGIN,
        to: ROUTER,
        blockNumber: rpcQty(SOURCE.number),
        blockHash: SOURCE.hash,
        transactionIndex: "0x0",
        chainId: "0x1",
        value: isEthIn ? rpcQty(amountIn) : "0x0",
        input: "0x12345678",
      };

      const rc = {
        transactionHash: txHash,
        from: ORIGIN,
        to: ROUTER,
        status: "0x1",
        blockNumber: rpcQty(SOURCE.number),
        blockHash: SOURCE.hash,
        transactionIndex: "0x0",
        logs: [traceChildLog, tracePoolLog].map((l, idx) => ({
          address: l.address,
          topics: l.topics,
          data: l.data,
          logIndex: rpcQty(300 + idx),
          blockHash: SOURCE.hash,
          blockNumber: rpcQty(SOURCE.number),
          transactionHash: txHash,
          transactionIndex: "0x0",
          removed: false,
        })),
      };

      const block = {
        number: rpcQty(SOURCE.number),
        hash: SOURCE.hash,
        transactions: [txHash],
      };

      const reader = createSelectorSourceCallWitnessReader({
        async send(method) {
          if (method === "debug_traceTransaction") return trace;
          if (method === "eth_getBlockByNumber") return block;
          if (method === "eth_getTransactionByHash") return tx;
          return rc;
        },
      });

      const edge = {
        chainId: 1 as const,
        selector: spec.selector,
        poolAddress: spec.pool,
        poolId: null,
        tokenIn,
        tokenOut,
      };

      const witness = await reader({ txHash, callPath: "0", edge, source: SOURCE });
      assert.equal(witness.tokenIn, tokenIn);
      assert.equal(witness.tokenOut, tokenOut);
      assert.equal(witness.amountIn, String(amountIn));
      assert.equal(witness.amountOut, String(amountOut));
      assert.deepEqual(witness.receiptIndices, [300, 301]);
      assert.equal(witness.discoveryRuleHash, definition.directState!.discoveryRuleHash);

      assertVerifiedSelectorSourceCall(witness, {
        edge,
        source: SOURCE,
        discoveryRuleHash: definition.directState!.discoveryRuleHash,
      });
    }
  }

  // Negative discovery check: fee-on-transfer ERC20 output without child native ETH CALL must NOT be misclassified as 0x0
  for (const selector of ["0x3df02124", "0x5b41b908"] as const) {
    const { rule, discoverFn } = await loadCompiledSelectorFamily(selector);
    const swapSig = selector === "0x3df02124" ? "exchange(int128,int128,uint256,uint256)" : "exchange(uint256,uint256,uint256,uint256)";
    const evSig = selector === "0x3df02124" ? "TokenExchange(address,int128,uint256,int128,uint256)" : "TokenExchange(address,uint256,uint256,uint256,uint256)";
    const pool = addr(0x7710);
    const calldata = CURVE_ABI.encodeFunctionData(swapSig, [0n, 1n, 1000n, 1n]);
    const trIn = CURVE_ABI.encodeEventLog(CURVE_ABI.getEvent("Transfer")!, [ROUTER, pool, 1000n]);
    const trOutFee = CURVE_ABI.encodeEventLog(CURVE_ABI.getEvent("Transfer")!, [pool, ROUTER, 990n]); // 1% transfer fee != 1000n
    const ev = CURVE_ABI.encodeEventLog(CURVE_ABI.getEvent(evSig)!, [ROUTER, 0n, 1000n, 1n, 1000n]);

    const frames = [
      { path: "", ok: true, kind: "call", sender: ORIGIN, target: ROUTER, input: "0x12345678", value: "0x0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: ROUTER, target: pool, input: calldata, value: "0x0", output: toBeHex(1000n, 32) },
      { path: "0,0", ok: true, kind: "call", sender: pool, target: DAI, input: CURVE_ABI.encodeFunctionData("transferFrom", [ROUTER, pool, 1000n]), value: "0x0", output: toBeHex(1, 32) },
      { path: "0,1", ok: true, kind: "call", sender: pool, target: USDC, input: CURVE_ABI.encodeFunctionData("transfer", [ROUTER, 1000n]), value: "0x0", output: toBeHex(1, 32) },
    ];
    const logs = [
      { idx: 0, emitter: DAI, topics: trIn.topics as string[], data: trIn.data },
      { idx: 1, emitter: USDC, topics: trOutFee.topics as string[], data: trOutFee.data },
      { idx: 2, emitter: pool, topics: ev.topics as string[], data: ev.data },
    ];
    const discovered = discoverFamilyEventEdges(frames, logs, { [selector]: rule }, { [selector]: discoverFn });
    assert.equal(discovered.length, 0, `${selector} must not misclassify fee-on-transfer ERC20 output as native ETH`);
  }
});

test("recorded mainnet real-tx fixtures for 0x5b41b908, 0x65b2489b, and 0xe2ad025a pass zero-mock replay", async () => {
  for (const tag of ["5b41b908", "65b2489b", "e2ad025a"] as const) {
    const fixture = JSON.parse(
      readFileSync(new URL(`./fixtures/real-tx/selector-${tag}.real-tx.json`, import.meta.url), "utf8"),
    ) as RealTxSelectorFixture;
    const analysis = await verifySelectorRealTxFixture(fixture, { log: () => {} });
    assert(analysis.edgesVerified >= 1, `expected verified real-tx edges for 0x${tag}`);
  }
});
