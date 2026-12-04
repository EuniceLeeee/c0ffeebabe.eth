import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, ZeroAddress, keccak256, toBeHex } from "ethers";
import { inspectRuntime } from "./runtime-program-testkit.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import {
  issueDirectSelectorSourceIdentity,
  readSelectorSourceIdentity,
} from "../venues/selector-source-identity.js";
import { discoverFamilyEventEdges } from "../../../../scripts/selector-family-event-discovery.mjs";
import {
  buildSqlExecutionFrameIndex,
  resolveSqlExecutionTraceParams,
} from "../../../../scripts/selector-execution-param-trace.mjs";

const H = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const CODER = AbiCoder.defaultAbiCoder();
const addr = (n: number) => toBeHex(n, 20).toLowerCase();
const wordAddr = (a: string) => "0x" + "00".repeat(12) + a.toLowerCase().replace(/^0x/, "");
const u256 = (v: bigint) => toBeHex(v, 32);

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const SOURCE = { number: 26527843, generation: 26527843, hash: toBeHex(26527843, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);

async function loadFamily(tag: string) {
  const dirUrl = new URL(`../venues/selector-native/selector-${tag}-family/`, import.meta.url);
  const raw = JSON.parse(readFileSync(new URL(`selector-${tag}.json`, dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  const mod = rule.type === "familyModule" ? await import(new URL("discover.mjs", dirUrl).href) : undefined;
  return { definition, rule, discover: mod?.discover };
}

function uniformEvidence(
  definition: ReturnType<typeof normalizeSelectorNativeExecutionDefinition>,
  observedByIdx: Record<number, readonly unknown[]> = {},
  callPath = "",
  innerSwapPath: string | null = null,
) {
  const recipes = compileSqlExecutionParamPlan(definition).recipes.map(({ index, requirements }) => {
    const observed = (observedByIdx[index] ?? []) as { key: string }[];
    const obsKeys = new Set(observed.map(o => o.key));
    return {
      index,
      observed,
      missing: requirements
        .filter(r => !obsKeys.has(r.key) && !r.sources.some(s => ["runtime", "edge", "fixed"].includes(s.kind)))
        .map(r => r.key),
    };
  });
  return {
    consensus: "uniform" as const,
    definitionSha256: H(definition),
    txHash: toBeHex(1, 32),
    callPath,
    innerSwapPath,
    recipes,
  };
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

function tokenCall(path: string, sender: string, token: string, selector = "0xa9059cbb") {
  return { path, ok: true, kind: "call", sender: sender.toLowerCase(), target: token.toLowerCase(), input: selector, value: "0", output: "0x" };
}

test("0xf196187f Ekubo Router swap: ERC-20 & native ETH discovery, keccak96 poolId, poolKeys RPC identity, tuple trace, and BotVM execution", async () => {
  const f = await loadFamily("f196187f");
  const router = "0xd26f20001a72a18c002b00e6710000d68700ce00";
  const core = "0x00000000000014aa86c5d3c41765bb24e11bd701";
  const tokA = addr(0xaaa1), tokB = addr(0xbbb2), payer = addr(0x1111);
  const config = toBeHex(0x123456, 32);
  const ekuboIface = new Interface([
    "function swap((address token0,address token1,bytes32 config) poolKey,bool isToken1,int128 amount,uint96 sqrtRatioLimit,uint256 skipAhead,int256 calculatedAmountThreshold,address recipient) payable returns (bytes32 balanceUpdate)",
    "function poolKeys(bytes32) view returns (address token0, address token1, bytes32 config)",
  ]);

  const packDelta = (d0: bigint, d1: bigint) =>
    "0x" + BigInt.asUintN(128, d0).toString(16).padStart(32, "0") + BigInt.asUintN(128, d1).toString(16).padStart(32, "0");

  for (const [token0, token1] of [[tokA, tokB], [ZeroAddress, tokB]] as const) {
    const poolId = keccak256(CODER.encode(["address", "address", "bytes32"], [token0, token1, config]));
    const amtIn = 1000n, amtOut = 2500n;
    const input = ekuboIface.encodeFunctionData("swap", [[token0, token1, config], false, amtIn, 0n, 0n, 0n, ORIGIN]);
    const output = CODER.encode(["bytes32"], [packDelta(amtIn, -amtOut)]);
    const isNativeIn = token0 === ZeroAddress;

    const frames = isNativeIn
      ? [
          { path: "", ok: true, kind: "call", sender: payer, target: router, input, value: String(amtIn), output },
          { path: "0", ok: true, kind: "call", sender: router, target: core, input: "0x12345678", value: String(amtIn), output: "0x" },
          tokenCall("0,0", core, token1, "0xa9059cbb"),
        ]
      : [
          { path: "", ok: true, kind: "call", sender: payer, target: router, input, value: "0", output },
          { path: "0", ok: true, kind: "call", sender: router, target: core, input: "0x12345678", value: "0", output: "0x" },
          tokenCall("0,0", router, token0, "0x23b872dd"),
          tokenCall("0,1", core, token1, "0xa9059cbb"),
        ];
    const logs = isNativeIn
      ? [transferLog(0, token1, core, ORIGIN, amtOut)]
      : [transferLog(0, token0, payer, core, amtIn), transferLog(1, token1, core, ORIGIN, amtOut)];

    const discovered = discoverFamilyEventEdges(frames, logs, { "0xf196187f": f.rule }, { "0xf196187f": f.discover });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]!.poolId, poolId);
    assert.equal(discovered[0]!.tokenIn, token0);
    assert.equal(discovered[0]!.tokenOut, token1);

    const rpcId = await readSelectorSourceIdentity({
      definition: f.definition,
      edge: { chainId: 1, selector: "0xf196187f", poolAddress: router, poolId, poolNamespace: "contract-pool-id", tokenIn: token0, tokenOut: token1 },
      source: SOURCE,
      readRequests: async reqs => reqs.map(r => ({
        id: r.id,
        ok: true as const,
        source: SOURCE,
        completion: "returned" as const,
        data: ekuboIface.encodeFunctionResult("poolKeys", [token0, token1, config]),
        provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
      })),
    });
    assert.equal(rpcId.matches.length, 1, rpcId.issues.join("; "));
    assert.equal(rpcId.matches[0]!.direction, "token0-in-token1-out");

    const plan = compileSqlExecutionParamPlan(f.definition);
    const frameIndex = buildSqlExecutionFrameIndex(frames);
    const edgeBase = { selector: "0xf196187f", poolAddress: router, selectorTarget: router, poolId, callPath: "", innerSwapPath: null, tokenIn: token0, tokenOut: token1 };
    const traced = resolveSqlExecutionTraceParams({ edge: edgeBase, index: frameIndex, recipe: plan.recipes[0]! });
    const ev = uniformEvidence(f.definition, { 0: traced.values.filter(v => ["argument", "pool-id-tuple", "direction-asset"].includes(v.kind)) });
    const edge = { chainId: 1 as const, selector: "0xf196187f", poolAddress: router, poolId, poolNamespace: "contract-pool-id", tokenIn: token0, tokenOut: token1, executionParamEvidence: ev };
    const direct = issueDirectSelectorSourceIdentity({ definition: f.definition, edge, source: SOURCE });
    assert.equal(direct.matches.length, 1, direct.issues.join("; "));

    const trial = compileSqlTrialLegs({ source: SOURCE, definition: f.definition, executor: EXECUTOR, transactionOrigin: ORIGIN, edge, sourceIdentity: direct.matches[0] });
    assert.equal(trial.legs.length, 1, trial.issues.join("; "));

    let inBal = amtIn * 2n, outBal = 0n, ethBal = isNativeIn ? amtIn * 2n : 0n, allow = 0n, calls = 0;
    inspectRuntime(trial.legs[0]!.leg.program, amtIn, {
      nativeBalance: () => ethBal,
      allowance(g) { allow = g.grant; },
      call(c) {
        if (c.static && c.data.startsWith("0xdd62ed3e")) return u256(allow);
        if (!c.static && c.data.startsWith("0x095ea7b3")) {
          allow = BigInt("0x" + c.data.slice(74, 138));
          return u256(1n);
        }
        if (c.static && c.target.toLowerCase() === token0) return u256(inBal);
        if (c.static && c.target.toLowerCase() === token1) return u256(outBal);
        const fn = ekuboIface.parseTransaction({ data: c.data });
        assert(fn && fn.name === "swap");
        assert.equal(c.value, isNativeIn ? amtIn : 0n);
        if (isNativeIn) ethBal -= amtIn; else inBal -= amtIn;
        outBal += amtOut;
        calls++;
        return CODER.encode(["bytes32"], [packDelta(amtIn, -amtOut)]);
      },
    });
    assert.equal(calls, 1);
    assert.equal(outBal, amtOut);
  }
});

test("0x750283bc Balancer V3 Router: routerV1 -> routerV2 discovery, getSender() identity, and native ETH in/out BotVM", async () => {
  const f = await loadFamily("750283bc");
  const routerV1 = "0x5c6fb490bdfd3246eb0bb062c168decaf4bd9fdd";
  const routerV2 = "0xae563e3f8219521950555f5962419c8919758ea2";
  const vault = "0xba1333333333a1ba1108e8412f11850a5c319ba9";
  const permit2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
  const pool = addr(0x57c2), poolId = "0x" + "00".repeat(12) + pool.slice(2);
  const tok = addr(0x9001), payer = addr(0x8888);
  const balIface = new Interface([
    "function swapSingleTokenExactIn(address pool, address tokenIn, address tokenOut, uint256 exactAmountIn, uint256 minAmountOut, uint256 deadline, bool wethIsEth, bytes userData) payable returns (uint256 amountOut)",
    "function getSender() view returns (address)",
    "function getPermit2() view returns (address)",
    "event Swap(address indexed pool, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, uint256 swapFeePercentage, uint256 swapFeeAmount)",
  ]);

  const amtIn = 1_000_000n, amtOut = 2_000_000n;
  const inData = balIface.encodeFunctionData("swapSingleTokenExactIn", [pool, WETH, tok, amtIn, 1n, 9999n, true, "0x"]);
  const evSwap = balIface.encodeEventLog("Swap", [pool, WETH, tok, amtIn, amtOut, 1n, 1n]);
  const frames = [
    { path: "", ok: true, kind: "call", sender: payer, target: routerV1, input: inData, value: String(amtIn), output: u256(amtOut) },
    { path: "0", ok: true, kind: "call", sender: routerV1, target: vault, input: "0x48c89491", value: String(amtIn), output: "0x" },
    tokenCall("0,0", vault, tok, "0xa9059cbb"),
  ];
  const logs = [
    { idx: 0, emitter: vault, topics: [...evSwap.topics], data: evSwap.data },
    transferLog(1, tok, vault, payer, amtOut),
  ];
  const discovered = discoverFamilyEventEdges(frames, logs, { "0x750283bc": f.rule }, { "0x750283bc": f.discover });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0]!.poolAddress, routerV2);
  assert.equal(discovered[0]!.tokenIn, ZeroAddress);
  assert.equal(discovered[0]!.tokenOut, tok);

  const rpcId = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: "0x750283bc", poolAddress: routerV2, poolId, poolNamespace: "contract-pool-id", tokenIn: ZeroAddress, tokenOut: tok },
    source: SOURCE,
    readRequests: async reqs => reqs.map(r => {
      const fn = balIface.parseTransaction({ data: (r as any).data })!;
      return {
        id: r.id, ok: true as const, source: SOURCE, completion: "returned" as const,
        data: balIface.encodeFunctionResult(fn.name, [fn.name === "getPermit2" ? permit2 : ZeroAddress]),
        provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
      };
    }),
  });
  assert.equal(rpcId.matches.length, 1, rpcId.issues.join("; "));

  for (const [tokenIn, tokenOut] of [[ZeroAddress, tok], [tok, ZeroAddress]] as const) {
    const edge = {
      chainId: 1 as const, selector: "0x750283bc", poolAddress: routerV2, poolId, poolNamespace: "contract-pool-id",
      tokenIn, tokenOut, executionParamEvidence: uniformEvidence(f.definition),
    };
    const direct = issueDirectSelectorSourceIdentity({ definition: f.definition, edge, source: SOURCE });
    const trial = compileSqlTrialLegs({ source: SOURCE, definition: f.definition, executor: EXECUTOR, transactionOrigin: ORIGIN, edge, sourceIdentity: direct.matches[0] });
    assert.equal(trial.legs.length, 1, trial.issues.join("; "));

    let ethBal = tokenIn === ZeroAddress ? amtIn * 2n : 0n, tokBal = tokenIn === tok ? amtIn * 2n : 0n;
    let permitAllow = 0n, ercAllow = 0n;
    inspectRuntime(trial.legs[0]!.leg.program, amtIn, {
      nativeBalance: () => ethBal,
      allowance(g) {
        if (g.spender.toLowerCase() === permit2) ercAllow = g.grant;
      },
      call(c) {
        if (c.static && c.target.toLowerCase() === tok) {
          if (c.data.startsWith("0xdd62ed3e")) return u256(ercAllow);
          return u256(tokBal);
        }
        if (!c.static && c.target.toLowerCase() === tok && c.data.startsWith("0x095ea7b3")) {
          ercAllow = BigInt("0x" + c.data.slice(74, 138));
          return u256(1n);
        }
        if (c.static && c.target.toLowerCase() === permit2) return CODER.encode(["uint160", "uint48", "uint48"], [permitAllow, 9999999999n, 0n]);
        if (c.target.toLowerCase() === permit2) { permitAllow = amtIn; return "0x"; }
        const fn = balIface.parseTransaction({ data: c.data });
        assert(fn && fn.name === "swapSingleTokenExactIn");
        assert.equal(fn.args[6], true);
        if (tokenIn === ZeroAddress) {
          assert.equal(c.value, amtIn);
          ethBal -= amtIn;
          tokBal += amtOut;
        } else {
          assert.equal(c.value, 0n);
          tokBal -= amtIn;
          ethBal += amtOut;
        }
        return u256(amtOut);
      },
    });
    assert.equal(tokenOut === tok ? tokBal : ethBal, amtOut);
  }
});

test("0x1a4d01d2 Curve remove_liquidity_one_coin external LP (3Pool/3Crv): discovery + MetaRegistry BotVM execution", async () => {
  const f = await loadFamily("1a4d01d2");
  const pool3 = "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7";
  const lp3Crv = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
  const metaReg = "0xf98b45fa17de75fb1ad0e7afd971b0ca00e379fc";
  const c0 = addr(0x3000), c1 = addr(0x3001), c2 = addr(0x3002), caller = addr(0x3333);
  const amtIn = 5000n, amtOut = 4990n;
  const curveIface = new Interface([
    "function remove_liquidity_one_coin(uint256 _token_amount, int128 i, uint256 _min_amount)",
    "function coins(uint256) view returns (address)",
    "event RemoveLiquidityOne(address indexed provider, uint256 token_amount, uint256 coin_amount)",
  ]);
  const callData = curveIface.encodeFunctionData("remove_liquidity_one_coin", [amtIn, 2n, 1n]);
  const ev = curveIface.encodeEventLog("RemoveLiquidityOne", [caller, amtIn, amtOut]);
  const frames = [
    { path: "", ok: true, kind: "call", sender: caller, target: pool3, input: callData, value: "0", output: "0x" },
    tokenCall("0", pool3, lp3Crv, "0x9dc29fac"),
    tokenCall("1", pool3, c2, "0xa9059cbb"),
  ];
  const logs = [
    transferLog(0, lp3Crv, caller, ZeroAddress, amtIn),
    transferLog(1, c2, pool3, caller, amtOut),
    { idx: 2, emitter: pool3, topics: [...ev.topics], data: ev.data },
  ];
  const discovered = discoverFamilyEventEdges(frames, logs, { "0x1a4d01d2": f.rule }, { "0x1a4d01d2": f.discover });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0]!.tokenIn, lp3Crv);
  assert.equal(discovered[0]!.tokenOut, c2);

  const edge = {
    chainId: 1 as const, selector: "0x1a4d01d2", poolAddress: pool3, tokenIn: lp3Crv, tokenOut: c2,
    executionParamEvidence: uniformEvidence(f.definition),
  };
  const trial = compileSqlTrialLegs({ source: SOURCE, definition: f.definition, executor: EXECUTOR, transactionOrigin: ORIGIN, edge });
  assert.equal(trial.legs.length, 4, trial.issues.join("; "));
  let executed = 0;
  for (const item of trial.legs) {
    let lpBal = amtIn * 2n, outBal = 0n;
    try {
      inspectRuntime(item.leg.program, amtIn, {
        nativeBalance: () => 0n,
        call(c) {
          if (c.target.toLowerCase() === metaReg) return CODER.encode(["address"], [lp3Crv]);
          if (c.static && c.target.toLowerCase() === lp3Crv) return u256(lpBal);
          if (c.static && c.target.toLowerCase() === c2) return u256(outBal);
          if (c.static && c.target.toLowerCase() === pool3) {
            const fn = curveIface.parseTransaction({ data: c.data });
            if (!fn || fn.name !== "coins") throw Error("int128 mismatch");
            const idx = Number(fn.args[0]);
            return CODER.encode(["address"], [[c0, c1, c2][idx]!]);
          }
          const fn = curveIface.parseTransaction({ data: c.data });
          if (!fn || fn.name !== "remove_liquidity_one_coin") throw Error("wrong sig");
          assert.equal(fn.args[1], 2n);
          lpBal -= amtIn;
          outBal += amtOut;
          executed++;
          return "0x";
        },
      });
    } catch {
      // Expected for coins(int128) mismatch
    }
  }
  assert.equal(executed, 2);
});

test("0xe331d039 Mooniswap swapFor: native ETH in & native ETH out discovery + BotVM execution", async () => {
  const f = await loadFamily("e331d039");
  const pool = addr(0x3310), tok = addr(0x3311), payer = addr(0x3312);
  const moonIface = new Interface([
    "function swapFor(address src, address dst, uint256 amount, uint256 minReturn, address referrer, address receiver) payable returns (uint256)",
  ]);
  const swappedTopic = "0xbd99c6719f088aa0abd9e7b7a4a635d1f931601e9f304b538dc42be25d8c65c6";
  const amtIn = 1000n, amtOut = 2000n;
  for (const [tokenIn, tokenOut] of [[ZeroAddress, tok], [tok, ZeroAddress]] as const) {
    const ev = {
      topics: [swappedTopic, wordAddr(payer), wordAddr(ZeroAddress), wordAddr(tokenIn)],
      data: CODER.encode(["address", "uint256", "uint256", "uint256", "uint256", "uint256"], [tokenOut, amtIn, amtOut, 1n, 1n, 1n]),
    };
    const inData = moonIface.encodeFunctionData("swapFor", [tokenIn, tokenOut, amtIn, 1n, ZeroAddress, payer]);
    const frames = tokenIn === ZeroAddress
      ? [
          { path: "", ok: true, kind: "call", sender: payer, target: pool, input: inData, value: String(amtIn), output: u256(amtOut) },
          tokenCall("0", pool, tok, "0xa9059cbb"),
        ]
      : [
          { path: "", ok: true, kind: "call", sender: payer, target: pool, input: inData, value: "0", output: u256(amtOut) },
          tokenCall("0", pool, tok, "0x23b872dd"),
          { path: "1", ok: true, kind: "call", sender: pool, target: payer, input: "0x", value: String(amtOut), output: "0x" },
        ];
    const logs = [
      ...(tokenIn === ZeroAddress ? [transferLog(0, tok, pool, payer, amtOut)] : [transferLog(0, tok, payer, pool, amtIn)]),
      { idx: 1, emitter: pool, topics: [...ev.topics], data: ev.data },
    ];
    const discovered = discoverFamilyEventEdges(frames, logs, { "0xe331d039": f.rule }, { "0xe331d039": f.discover });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]!.tokenIn, tokenIn);
    assert.equal(discovered[0]!.tokenOut, tokenOut);

    const edge = {
      chainId: 1 as const, selector: "0xe331d039", poolAddress: pool, tokenIn, tokenOut,
      executionParamEvidence: uniformEvidence(f.definition),
    };
    const trial = compileSqlTrialLegs({ source: SOURCE, definition: f.definition, executor: EXECUTOR, transactionOrigin: ORIGIN, edge });
    assert.equal(trial.legs.length, 1, trial.issues.join("; "));
    let ethBal = tokenIn === ZeroAddress ? amtIn * 2n : 0n, tokBal = tokenIn === tok ? amtIn * 2n : 0n, allow = 0n;
    inspectRuntime(trial.legs[0]!.leg.program, amtIn, {
      nativeBalance: () => ethBal,
      allowance(g) { allow = g.grant; },
      call(c) {
        if (c.static && c.data.startsWith("0xdd62ed3e")) return u256(allow);
        if (!c.static && c.data.startsWith("0x095ea7b3")) {
          allow = BigInt("0x" + c.data.slice(74, 138));
          return u256(1n);
        }
        if (c.static && c.target.toLowerCase() === tok) return u256(tokBal);
        const fn = moonIface.parseTransaction({ data: c.data })!;
        assert.equal(fn.name, "swapFor");
        if (tokenIn === ZeroAddress) {
          assert.equal(c.value, amtIn);
          ethBal -= amtIn;
          tokBal += amtOut;
        } else {
          assert.equal(c.value, 0n);
          tokBal -= amtIn;
          ethBal += amtOut;
        }
        return u256(amtOut);
      },
    });
    assert.equal(tokenOut === tok ? tokBal : ethBal, amtOut);
  }
});

test("0xde0e9a3e & 0xea598cb0 wstETH Transfer-only variable-rate wrappers with 1-wei stETH rounding", async () => {
  const fUnwrap = await loadFamily("de0e9a3e");
  const fWrap = await loadFamily("ea598cb0");
  const wstEth = addr(0x7f39), stEth = addr(0xae7a), payer = addr(0x4444);
  const iface = new Interface([
    "function unwrap(uint256) returns (uint256)",
    "function wrap(uint256) returns (uint256)",
  ]);
  const amtIn = 1000n, convOut = 1200n, actualTransferred = 1199n;

  const unwrapDisc = discoverFamilyEventEdges(
    [
      { path: "", ok: true, kind: "call", sender: payer, target: wstEth, input: iface.encodeFunctionData("unwrap", [amtIn]), value: "0", output: u256(convOut) },
      tokenCall("0", wstEth, stEth, "0xa9059cbb"),
    ],
    [transferLog(0, wstEth, payer, ZeroAddress, amtIn), transferLog(1, stEth, wstEth, payer, actualTransferred)],
    { "0xde0e9a3e": fUnwrap.rule },
    { "0xde0e9a3e": fUnwrap.discover },
  );
  assert.equal(unwrapDisc.length, 1);
  assert.equal(unwrapDisc[0]!.evidence, "wrapper-unwrap-transfer");
  assert.equal(unwrapDisc[0]!.tokenOut, stEth);

  const unwrapEdge = { chainId: 1 as const, selector: "0xde0e9a3e", poolAddress: wstEth, tokenIn: wstEth, tokenOut: stEth, executionParamEvidence: uniformEvidence(fUnwrap.definition) };
  const unwrapTrial = compileSqlTrialLegs({ source: SOURCE, definition: fUnwrap.definition, executor: EXECUTOR, transactionOrigin: ORIGIN, edge: unwrapEdge });
  assert.equal(unwrapTrial.legs.length, 2);
  let varPassed = 0;
  for (const item of unwrapTrial.legs) {
    let wstBal = amtIn * 2n, stBal = 0n;
    try {
      inspectRuntime(item.leg.program, amtIn, {
        nativeBalance: () => 0n,
        call(c) {
          if (c.static) return u256(c.target.toLowerCase() === wstEth ? wstBal : stBal);
          wstBal -= amtIn;
          stBal += actualTransferred;
          return u256(convOut);
        },
      });
      varPassed++;
    } catch {
      // 1:1 unwrap program rejects variable rate
    }
  }
  assert.equal(varPassed, 1);

  const stIn = 1200n, stActualPull = 1199n, wstOut = 1000n;
  const wrapDisc = discoverFamilyEventEdges(
    [
      { path: "", ok: true, kind: "call", sender: payer, target: wstEth, input: iface.encodeFunctionData("wrap", [stIn]), value: "0", output: u256(wstOut) },
      tokenCall("0", wstEth, stEth, "0x23b872dd"),
    ],
    [transferLog(0, stEth, payer, wstEth, stActualPull), transferLog(1, wstEth, ZeroAddress, payer, wstOut)],
    { "0xea598cb0": fWrap.rule },
    { "0xea598cb0": fWrap.discover },
  );
  assert.equal(wrapDisc.length, 1);
  assert.equal(wrapDisc[0]!.evidence, "wrapper-wrap-transfer");
  assert.equal(wrapDisc[0]!.tokenIn, stEth);

  const wrapEdge = { chainId: 1 as const, selector: "0xea598cb0", poolAddress: wstEth, tokenIn: stEth, tokenOut: wstEth, executionParamEvidence: uniformEvidence(fWrap.definition) };
  const wrapTrial = compileSqlTrialLegs({ source: SOURCE, definition: fWrap.definition, executor: EXECUTOR, transactionOrigin: ORIGIN, edge: wrapEdge });
  assert.equal(wrapTrial.legs.length, 2);
  let wrapVarPassed = 0;
  for (const item of wrapTrial.legs) {
    let stBal = stIn * 2n, wstBal = 0n, allow = 0n;
    try {
      inspectRuntime(item.leg.program, stIn, {
        nativeBalance: () => 0n,
        allowance(g) { allow = g.grant; },
        call(c) {
          if (c.static && c.data.startsWith("0xdd62ed3e")) return u256(allow);
          if (!c.static && c.data.startsWith("0x095ea7b3")) {
            allow = BigInt("0x" + c.data.slice(74, 138));
            return u256(1n);
          }
          if (c.static) {
            return u256(c.target.toLowerCase() === stEth ? stBal : wstBal);
          }
          stBal -= stActualPull;
          wstBal += wstOut;
          return u256(wstOut);
        },
      });
      wrapVarPassed++;
    } catch {
      // 1:1 wrap rejects converted != amountIn & debit < amountIn
    }
  }
  assert.equal(wrapVarPassed, 1);
});

test("0x65b2489b & 0xe2ad025a Curve Crypto exchange_underlying native ETH + 0x5e5144eb Bancor V1 Conversion", async () => {
  const c0 = addr(0x6500), c1 = addr(0x6501), payer = addr(0x6599);
  for (const [tag, sig] of [
    ["65b2489b", "function exchange_underlying(uint256, uint256, uint256, uint256)"],
    ["e2ad025a", "function exchange_underlying(uint256, uint256, uint256, uint256, address)"],
  ] as const) {
    const f = await loadFamily(tag);
    const pool = addr(0x65b0);
    const iface = new Interface([
      sig,
      "function coins(uint256) view returns (address)",
      "event TokenExchange(address indexed buyer, uint256 sold_id, uint256 tokens_sold, uint256 bought_id, uint256 tokens_bought)",
    ]);
    const amtIn = 1000n, amtOut = 2000n;
    const evIn = iface.encodeEventLog("TokenExchange", [payer, 2n, amtIn, 0n, amtOut]);
    const callIn = iface.encodeFunctionData("exchange_underlying", tag === "65b2489b" ? [2n, 0n, amtIn, 1n] : [2n, 0n, amtIn, 1n, ORIGIN]);
    const discIn = discoverFamilyEventEdges(
      [
        { path: "", ok: true, kind: "call", sender: payer, target: pool, input: callIn, value: String(amtIn), output: "0x" },
        tokenCall("0", pool, c0, "0xa9059cbb"),
      ],
      [transferLog(0, c0, pool, ORIGIN, amtOut), { idx: 1, emitter: pool, topics: [...evIn.topics], data: evIn.data }],
      { [`0x${tag}`]: f.rule },
      { [`0x${tag}`]: f.discover },
    );
    assert.equal(discIn.length, 1);
    assert.equal(discIn[0]!.tokenIn, ZeroAddress);
    assert.equal(discIn[0]!.tokenOut, c0);

    const edge = { chainId: 1 as const, selector: `0x${tag}`, poolAddress: pool, tokenIn: ZeroAddress, tokenOut: c0, executionParamEvidence: uniformEvidence(f.definition) };
    const rpcId = await readSelectorSourceIdentity({
      definition: f.definition,
      edge,
      source: SOURCE,
      readRequests: async reqs => reqs.map(r => {
        const tx = iface.parseTransaction({ data: (r as any).data })!;
        const idx = Number(tx.args[0]);
        return {
          id: r.id, ok: true as const, source: SOURCE, completion: "returned" as const,
          data: iface.encodeFunctionResult("coins", [[c0, c1, WETH][idx]!]),
          provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
        };
      }),
    });
    assert.equal(rpcId.matches[0]!.direction, "native-to-coin0");

    const trial = compileSqlTrialLegs({ source: SOURCE, definition: f.definition, executor: EXECUTOR, transactionOrigin: ORIGIN, edge });
    assert.equal(trial.legs.length, 1, trial.issues.join("; "));
    let ethBal = amtIn * 2n, outBal = 0n, swapped = 0;
    inspectRuntime(trial.legs[0]!.leg.program, amtIn, {
      nativeBalance: () => ethBal,
      call(c) {
        if (c.static && c.target.toLowerCase() === c0) return u256(outBal);
        if (c.static) {
          const tx = iface.parseTransaction({ data: c.data })!;
          return iface.encodeFunctionResult("coins", [[c0, c1][Number(tx.args[0])]!]);
        }
        assert.equal(c.value, amtIn);
        ethBal -= amtIn;
        outBal += amtOut;
        swapped++;
        return "0x";
      },
    });
    assert.equal(swapped, 1);
    assert.equal(outBal, amtOut);
  }

  // 0x5e5144eb Bancor V1
  const fBancor = await loadFamily("5e5144eb");
  const conv = addr(0x5e50), smartTok = addr(0x5e59);
  const bancorIface = new Interface([
    "function change(address _fromToken, address _toToken, uint256 _amount, uint256 _minReturn) returns (uint256)",
    "function connectorTokens(uint256) view returns (address)",
    "function conversionsEnabled() view returns (bool)",
    "event Conversion(address indexed _smartToken, address indexed _fromToken, address indexed _toToken, uint256 _amount, uint256 _return, int256 _conversionFee)",
  ]);
  const amtIn = 1000n, amtOut = 1500n;
  const evConv = bancorIface.encodeEventLog("Conversion", [smartTok, c0, c1, amtIn, amtOut, 0n]);
  const discBancor = discoverFamilyEventEdges(
    [
      { path: "", ok: true, kind: "call", sender: payer, target: conv, input: bancorIface.encodeFunctionData("change", [c0, c1, amtIn, 1n]), value: "0", output: u256(amtOut) },
      tokenCall("0", conv, c0, "0x23b872dd"),
      tokenCall("1", conv, c1, "0xa9059cbb"),
    ],
    [transferLog(0, c0, payer, conv, amtIn), transferLog(1, c1, conv, payer, amtOut), { idx: 2, emitter: conv, topics: [...evConv.topics], data: evConv.data }],
    { "0x5e5144eb": fBancor.rule },
    { "0x5e5144eb": fBancor.discover },
  );
  assert.equal(discBancor.length, 1);
  assert.equal(discBancor[0]!.evidence, "bancor-v1-conversion");

  const bEdge = { chainId: 1 as const, selector: "0x5e5144eb", poolAddress: conv, tokenIn: c0, tokenOut: c1, executionParamEvidence: uniformEvidence(fBancor.definition) };
  const bId = await readSelectorSourceIdentity({
    definition: fBancor.definition,
    edge: bEdge,
    source: SOURCE,
    readRequests: async reqs => reqs.map(r => {
      const data = (r as any).data as string;
      const fn = bancorIface.parseTransaction({ data });
      if (!fn) return { id: r.id, ok: true as const, source: SOURCE, completion: "reverted-as-declared" as const, data: "0x", provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) } };
      return {
        id: r.id, ok: true as const, source: SOURCE, completion: "returned" as const,
        data: fn.name === "conversionsEnabled" ? CODER.encode(["bool"], [true]) : CODER.encode(["address"], [Number(fn.args[0]) === 0 ? c0 : c1]),
        provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
      };
    }),
  });
  assert.equal(bId.matches.length, 1, bId.issues.join("; "));
  assert.equal(bId.matches[0]!.direction, "bancor-0-to-1");
});

test("discovery blind-spot fixes: PCS V3, Algebra 7-word Swap, UniV4 multi-hop, Balancer V2 ETH, DODO repeated, Curve external ETH receiver", async () => {
  const tokA = addr(0xa001), tokB = addr(0xb002), tokC = addr(0xc003), payer = addr(0xd004), extRecv = addr(0xe005);

  // 1. 0x128acb08 PCS V3 7-word Swap
  {
    const f = await loadFamily("128acb08");
    const pool = addr(0x1445);
    const pcsIface = new Interface([
      "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint128 protocolFeesToken0, uint128 protocolFeesToken1)",
    ]);
    const ev = pcsIface.encodeEventLog("Swap", [payer, payer, 1000n, -2000n, 1n, 1n, 0n, 0n, 0n]);
    const res = discoverFamilyEventEdges(
      [
        { path: "", ok: true, kind: "call", sender: payer, target: pool, input: "0x128acb08", value: "0", output: "0x" },
        tokenCall("0", pool, tokB, "0xa9059cbb"),
        { path: "1", ok: true, kind: "call", sender: pool, target: payer, input: "0xfa461e33", value: "0", output: "0x" },
        tokenCall("1,0", payer, tokA, "0x23b872dd"),
      ],
      [transferLog(0, tokB, pool, payer, 2000n), transferLog(1, tokA, payer, pool, 1000n), { idx: 2, emitter: pool, topics: [...ev.topics], data: ev.data }],
      { "0x128acb08": f.rule }, { "0x128acb08": f.discover },
    );
    assert.equal(res.length, 1);
    assert.equal(res[0]!.evidence, "pancakev3-swap-event-transfer-pair");
  }

  // 2. 0x24b31a0c Algebra 7-word Swap
  {
    const f = await loadFamily("24b31a0c");
    const pool = addr(0x7d69);
    const algIface = new Interface([
      "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 price, uint128 liquidity, int24 tick, uint24 overrideFee, uint24 pluginFee)",
    ]);
    const ev = algIface.encodeEventLog("Swap", [payer, payer, 500n, -900n, 1n, 1n, 0n, 0n, 0n]);
    const res = discoverFamilyEventEdges(
      [
        { path: "", ok: true, kind: "call", sender: payer, target: pool, input: "0x24b31a0c", value: "0", output: "0x" },
        tokenCall("0", pool, tokB, "0xa9059cbb"),
        { path: "1", ok: true, kind: "call", sender: pool, target: payer, input: "0xfa461e33", value: "0", output: "0x" },
        tokenCall("1,0", payer, tokA, "0x23b872dd"),
      ],
      [transferLog(0, tokB, pool, payer, 900n), transferLog(1, tokA, payer, pool, 500n), { idx: 2, emitter: pool, topics: [...ev.topics], data: ev.data }],
      { "0x24b31a0c": f.rule }, { "0x24b31a0c": f.discover },
    );
    assert.equal(res.length, 1);
    assert.equal(res[0]!.tokenIn, tokA);
  }

  // 3. 0x48c89491 UniV4 multi-hop unlock (2 hops -> 2 edges)
  {
    const f = await loadFamily("48c89491");
    const mgr = "0x000000000004444c5dc75cb358380d2e3de08a90";
    const v4Iface = new Interface([
      "function swap((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key,(bool zeroForOne,int256 amountSpecified,uint160 sqrtPriceLimitX96) params,bytes hookData) returns (int256 swapDelta)",
      "event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)",
    ]);
    const key1 = [tokA, tokB, 3000, 60, ZeroAddress] as const;
    const key2 = [tokB, tokC, 500, 10, ZeroAddress] as const;
    const pid1 = keccak256(CODER.encode(["address", "address", "uint24", "int24", "address"], [...key1]));
    const pid2 = keccak256(CODER.encode(["address", "address", "uint24", "int24", "address"], [...key2]));
    const ev1 = v4Iface.encodeEventLog("Swap", [pid1, payer, -100n, 200n, 1n, 1n, 0, 3000]);
    const ev2 = v4Iface.encodeEventLog("Swap", [pid2, payer, -200n, 400n, 1n, 1n, 0, 500]);
    const frames = [
      { path: "", ok: true, kind: "call", sender: payer, target: mgr, input: "0x48c89491", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: mgr, target: payer, input: "0x91dd7346", value: "0", output: "0x" },
      { path: "0,0", ok: true, kind: "call", sender: payer, target: mgr, input: v4Iface.encodeFunctionData("swap", [key1, [true, -100n, 0n], "0x"]), value: "0", output: "0x" },
      { path: "0,1", ok: true, kind: "call", sender: payer, target: mgr, input: v4Iface.encodeFunctionData("swap", [key2, [true, -200n, 0n], "0x"]), value: "0", output: "0x" },
    ];
    const logs = [
      { idx: 0, emitter: mgr, topics: [...ev1.topics], data: ev1.data },
      { idx: 1, emitter: mgr, topics: [...ev2.topics], data: ev2.data },
    ];
    const res = discoverFamilyEventEdges(frames, logs, { "0x48c89491": f.rule }, { "0x48c89491": f.discover });
    assert.equal(res.length, 2);
    assert.equal(res[0]!.innerSwapPath, "0,0");
    assert.equal(res[1]!.innerSwapPath, "0,1");
  }

  // 4. 0x52bbbe29 Balancer V2 native ETH input settled via WETH event
  {
    const f = await loadFamily("52bbbe29");
    const vault = "0xba12222222228d8ba445958a75a0704d566bf2c8";
    const poolId = "0x" + "52".repeat(20) + "0000" + "00".repeat(10);
    const balIface = new Interface([
      "function swap((bytes32 poolId, uint8 kind, address assetIn, address assetOut, uint256 amount, bytes userData) singleSwap, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds, uint256 limit, uint256 deadline) payable returns (uint256)",
      "event Swap(bytes32 indexed poolId, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut)",
    ]);
    const inData = balIface.encodeFunctionData("swap", [[poolId, 0, ZeroAddress, tokB, 1000n, "0x"], [payer, false, payer, false], 1n, 9999n]);
    const ev = balIface.encodeEventLog("Swap", [poolId, WETH, tokB, 1000n, 2000n]);
    const res = discoverFamilyEventEdges(
      [
        { path: "", ok: true, kind: "call", sender: payer, target: vault, input: inData, value: "1000", output: u256(2000n) },
        tokenCall("0", vault, tokB, "0xa9059cbb"),
      ],
      [{ idx: 0, emitter: vault, topics: [...ev.topics], data: ev.data }, transferLog(1, tokB, vault, payer, 2000n)],
      { "0x52bbbe29": f.rule }, { "0x52bbbe29": f.discover },
    );
    assert.equal(res.length, 1);
    assert.equal(res[0]!.tokenIn, WETH);
    assert.equal(res[0]!.tokenOut, tokB);
  }

  // 5. 0xdd93f59a & 0xbd6015b4 repeated DODO V2 swaps in same tx
  for (const tag of ["dd93f59a", "bd6015b4"] as const) {
    const f = await loadFamily(tag);
    const pool = addr(0x0457);
    const dodoIface = new Interface(["event DODOSwap(address fromToken, address toToken, uint256 fromAmount, uint256 toAmount, address trader, address receiver)"]);
    const ev1 = dodoIface.encodeEventLog("DODOSwap", [tokA, tokB, 100n, 200n, payer, payer]);
    const ev2 = dodoIface.encodeEventLog("DODOSwap", [tokA, tokB, 100n, 200n, payer, payer]);
    const sel = `0x${tag}`;
    const frames = [
      { path: "", ok: true, kind: "call", sender: payer, target: payer, input: "0x11111111", value: "0", output: "0x" },
      tokenCall("0", payer, tokA, "0xa9059cbb"),
      { path: "1", ok: true, kind: "call", sender: payer, target: pool, input: sel, value: "0", output: "0x" },
      tokenCall("1,0", pool, tokB, "0xa9059cbb"),
      tokenCall("2", payer, tokA, "0xa9059cbb"),
      { path: "3", ok: true, kind: "call", sender: payer, target: pool, input: sel, value: "0", output: "0x" },
      tokenCall("3,0", pool, tokB, "0xa9059cbb"),
    ];
    const logs = [
      transferLog(0, tokA, payer, pool, 100n),
      transferLog(1, tokB, pool, payer, 200n),
      { idx: 2, emitter: pool, topics: [...ev1.topics], data: ev1.data },
      transferLog(3, tokA, payer, pool, 100n),
      transferLog(4, tokB, pool, payer, 200n),
      { idx: 5, emitter: pool, topics: [...ev2.topics], data: ev2.data },
    ];
    const res = discoverFamilyEventEdges(frames, logs, { [sel]: f.rule }, { [sel]: f.discover });
    assert.equal(res.length, 2);
  }

  // 6. 0x3df02124 & 0x5b41b908 Curve native ETH payout to external receiver
  {
    const f3 = await loadFamily("3df02124");
    const pool3 = addr(0x3df0);
    const cIface = new Interface(["event TokenExchange(address indexed buyer, int128 sold_id, uint256 tokens_sold, int128 bought_id, uint256 tokens_bought)"]);
    const ev3 = cIface.encodeEventLog("TokenExchange", [payer, 0n, 100n, 1n, 200n]);
    const res3 = discoverFamilyEventEdges(
      [
        { path: "", ok: true, kind: "call", sender: payer, target: pool3, input: "0x3df02124", value: "0", output: "0x" },
        tokenCall("0", pool3, tokA, "0x23b872dd"),
        { path: "1", ok: true, kind: "call", sender: pool3, target: extRecv, input: "0x", value: "200", output: "0x" },
      ],
      [transferLog(0, tokA, payer, pool3, 100n), { idx: 1, emitter: pool3, topics: [...ev3.topics], data: ev3.data }],
      { "0x3df02124": f3.rule }, { "0x3df02124": f3.discover },
    );
    assert.equal(res3.length, 1);
    assert.equal(res3[0]!.tokenOut, ZeroAddress);

    const f5 = await loadFamily("5b41b908");
    const pool5 = addr(0x5b41);
    const c5Iface = new Interface(["event TokenExchange(address indexed buyer, uint256 sold_id, uint256 tokens_sold, uint256 bought_id, uint256 tokens_bought)"]);
    const ev5 = c5Iface.encodeEventLog("TokenExchange", [payer, 0n, 100n, 2n, 200n]);
    const res5 = discoverFamilyEventEdges(
      [
        { path: "", ok: true, kind: "call", sender: payer, target: pool5, input: "0x5b41b908", value: "0", output: "0x" },
        tokenCall("0", pool5, tokA, "0x23b872dd"),
        { path: "1", ok: true, kind: "call", sender: pool5, target: extRecv, input: "0x", value: "200", output: "0x" },
      ],
      [transferLog(0, tokA, payer, pool5, 100n), { idx: 1, emitter: pool5, topics: [...ev5.topics], data: ev5.data }],
      { "0x5b41b908": f5.rule }, { "0x5b41b908": f5.discover },
    );
    assert.equal(res5.length, 1);
    assert.equal(res5[0]!.tokenOut, ZeroAddress);
  }
});
