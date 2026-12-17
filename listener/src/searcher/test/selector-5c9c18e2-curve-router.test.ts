import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, ZeroAddress, id, keccak256, toBeHex } from "ethers";
import { inspectRuntime } from "./runtime-program-testkit.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "../venues/production-family-composition.js";
import {
  issueDirectSelectorSourceIdentity,
  readSelectorSourceIdentity,
} from "../venues/selector-source-identity.js";
import { issueSelectorCurrentSourceRoutes } from "../venues/selector-source-issued-route.js";
import { selectExecutionPrograms } from "../venues/selector-program-role.js";
import { selectorExecutionResourceKey } from "../venues/selector-execution-keys.js";
import { explicitStateResourceOverlap } from "../venues/route-state-resources.js";
import { readBlockTouchedStateKeys } from "../blockscan-touched-state.js";
import {
  TOUCH_BINDINGS_FORMAT,
  TOUCH_BINDINGS_SCHEMA_VERSION,
  TOUCH_BINDINGS_SEMANTICS,
  type LoadedTouchBindingsTable,
} from "../parquet-edge-touch-bindings.js";
import { buildSqlEdgeLiveProducer, sqlSelectorModules } from "../sql-edge-live-producer.js";
import { createSqlSelectedAuthority } from "../sql-live-selected-authority.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
import { PRODUCTION_STRICT_VERIFIED_ACTORS } from "../venues/production-verified-actors.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { discoverFamilyEventEdges } from "../../../../scripts/selector-family-event-discovery.mjs";

const CODER = AbiCoder.defaultAbiCoder();
const addr = (n: number) => toBeHex(n, 20).toLowerCase();
const wordAddr = (a: string) => "0x" + "00".repeat(12) + a.toLowerCase().replace(/^0x/, "");
const u256 = (v: bigint) => toBeHex(v, 32);

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ETH_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const ROUTER_V12 = "0x45312ea0eff7e09c83cbe249fa1d7598c4c8cd4e";
const ROUTER_V11 = "0x16c6521dff6bab339122a0fe25a9116693265353";
const SOURCE = { number: 26577016, generation: 26577016, hash: toBeHex(26577016, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);

const CURVE_ROUTER_IFACE = new Interface([
  "function version() view returns (string)",
  "function exchange(address[11] _route, uint256[5][5] _swap_params, uint256 _amount, uint256 _min_dy, address[5] _pools) payable returns (uint256)",
  "event Exchange(address indexed sender, address indexed receiver, address[11] route, uint256[5][5] swap_params, address[5] pools, uint256 in_amount, uint256 out_amount)",
]);

const EXCHANGE_TOPIC = CURVE_ROUTER_IFACE.getEvent("Exchange")!.topicHash.toLowerCase();

function loadFamily() {
  const dirUrl = new URL("../venues/selector-native/selector-5c9c18e2-family/", import.meta.url);
  const raw = JSON.parse(readFileSync(new URL("selector-5c9c18e2.json", dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  return { dirUrl, definition, rule };
}

function encodeRouteHookData(
  route: readonly string[],
  swapParams: readonly (readonly (number | bigint)[])[],
  pools: readonly string[],
): string {
  return CODER.encode(
    ["address[11]", "uint256[5][5]", "address[5]"],
    [route, swapParams, pools],
  ).toLowerCase();
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

function tokenCall(path: string, sender: string, token: string, selector = "0xa9059cbb") {
  return { path, ok: true, kind: "call", sender: sender.toLowerCase(), target: token.toLowerCase(), input: selector, value: "0", output: "0x" };
}

test("0x5c9c18e2 CurveRouterNG discovery admits 2-hop ERC20 & native ETH routes, rejects 1-hop routes", async () => {
  const f = loadFamily();
  const { discover } = await import(new URL("discover.mjs", f.dirUrl).href);

  const payer = addr(0x1111);
  const crv3 = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
  const pool1 = "0x892d701d94a43bdbcb5ea28891daca2fa22a690b";
  const stbt = "0x530824da86689c9c17cdc2871ff29b058345b44a";
  const pool2 = "0x7d00230379b18ebdcaf0104da2bb59556dfe3ca4";
  const weth = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

  const route2 = [
    crv3, pool1, stbt, pool2, weth,
    ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress,
  ];
  const params2 = [
    [1, 0, 1, 1, 0],
    [0, 1, 1, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
  ];
  const pools2 = [ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress];
  const amtIn = 34144957241949307940n;
  const amtOut = 23882362249891128n;

  const input2 = CURVE_ROUTER_IFACE.encodeFunctionData("exchange", [route2, params2, amtIn, 0n, pools2]);
  const ev2 = CURVE_ROUTER_IFACE.encodeEventLog("Exchange", [payer, payer, route2, params2, pools2, amtIn, amtOut]);
  const discovered2 = discoverFamilyEventEdges(
    [
      { path: "", ok: true, kind: "call", sender: payer, target: ROUTER_V12, input: input2, value: "0", output: u256(amtOut) },
      tokenCall("0", ROUTER_V12, crv3, "0x23b872dd"),
      tokenCall("1", ROUTER_V12, weth, "0xa9059cbb"),
    ],
    [
      transferLog(0, crv3, payer, ROUTER_V12, amtIn),
      transferLog(1, weth, ROUTER_V12, payer, amtOut),
      { idx: 2, emitter: ROUTER_V12, topics: ev2.topics.map(t => t.toLowerCase()), data: ev2.data.toLowerCase() },
    ],
    { "0x5c9c18e2": f.rule },
    { "0x5c9c18e2": discover },
  );
  assert.equal(discovered2.length, 1);
  const expectedHook = encodeRouteHookData(route2, params2, pools2);
  const expectedPoolId = keccak256(expectedHook).toLowerCase();
  assert.equal(discovered2[0]!.poolAddress, ROUTER_V12);
  assert.equal(discovered2[0]!.poolId, expectedPoolId);
  assert.equal(discovered2[0]!.tokenIn, crv3);
  assert.equal(discovered2[0]!.tokenOut, weth);
  assert.equal(discovered2[0]!.hookData, expectedHook);

  // Native ETH input (0xeeee... -> ZeroAddress) & native ETH output cases
  const tokMid = addr(0x3333);
  const routeEthIn = [
    ETH_SENTINEL, pool1, tokMid, pool2, weth,
    ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress,
  ];
  const inputEthIn = CURVE_ROUTER_IFACE.encodeFunctionData("exchange", [routeEthIn, params2, 1000n, 1n, pools2]);
  const evEthIn = CURVE_ROUTER_IFACE.encodeEventLog("Exchange", [payer, payer, routeEthIn, params2, pools2, 1000n, 2000n]);
  const discoveredEthIn = discoverFamilyEventEdges(
    [
      { path: "", ok: true, kind: "call", sender: payer, target: ROUTER_V11, input: inputEthIn, value: "1000", output: u256(2000n) },
      tokenCall("0", ROUTER_V11, weth, "0xa9059cbb"),
    ],
    [
      transferLog(0, weth, ROUTER_V11, payer, 2000n),
      { idx: 1, emitter: ROUTER_V11, topics: evEthIn.topics.map(t => t.toLowerCase()), data: evEthIn.data.toLowerCase() },
    ],
    { "0x5c9c18e2": f.rule },
    { "0x5c9c18e2": discover },
  );
  assert.equal(discoveredEthIn.length, 1);
  assert.equal(discoveredEthIn[0]!.poolAddress, ROUTER_V11);
  assert.equal(discoveredEthIn[0]!.tokenIn, ZeroAddress);
  assert.equal(discoveredEthIn[0]!.tokenOut, weth);

  const routeEthOut = [
    crv3, pool1, tokMid, pool2, ETH_SENTINEL,
    ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress,
  ];
  const inputEthOut = CURVE_ROUTER_IFACE.encodeFunctionData("exchange", [routeEthOut, params2, 1000n, 1n, pools2]);
  const evEthOut = CURVE_ROUTER_IFACE.encodeEventLog("Exchange", [payer, payer, routeEthOut, params2, pools2, 1000n, 2000n]);
  const discoveredEthOut = discoverFamilyEventEdges(
    [
      { path: "", ok: true, kind: "call", sender: payer, target: ROUTER_V12, input: inputEthOut, value: "0", output: u256(2000n) },
      tokenCall("0", ROUTER_V12, crv3, "0x23b872dd"),
      { path: "1", ok: true, kind: "call", sender: ROUTER_V12, target: payer, input: "0x", value: "2000", output: "0x" },
    ],
    [
      transferLog(0, crv3, payer, ROUTER_V12, 1000n),
      { idx: 1, emitter: ROUTER_V12, topics: evEthOut.topics.map(t => t.toLowerCase()), data: evEthOut.data.toLowerCase() },
    ],
    { "0x5c9c18e2": f.rule },
    { "0x5c9c18e2": discover },
  );
  assert.equal(discoveredEthOut.length, 1);
  assert.equal(discoveredEthOut[0]!.tokenIn, crv3);
  assert.equal(discoveredEthOut[0]!.tokenOut, ZeroAddress);

  // 1-hop route must be rejected to avoid duplicating single-pool adapters
  const route1Hop = [
    crv3, pool1, stbt, ZeroAddress, ZeroAddress,
    ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress,
  ];
  const params1Hop = [
    [1, 0, 1, 1, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
  ];
  const input1 = CURVE_ROUTER_IFACE.encodeFunctionData("exchange", [route1Hop, params1Hop, 1000n, 1n, pools2]);
  const ev1 = CURVE_ROUTER_IFACE.encodeEventLog("Exchange", [payer, payer, route1Hop, params1Hop, pools2, 1000n, 2000n]);
  const discovered1 = discoverFamilyEventEdges(
    [
      { path: "", ok: true, kind: "call", sender: payer, target: ROUTER_V12, input: input1, value: "0", output: u256(2000n) },
      tokenCall("0", ROUTER_V12, crv3, "0x23b872dd"),
      tokenCall("1", ROUTER_V12, stbt, "0xa9059cbb"),
    ],
    [
      transferLog(0, crv3, payer, ROUTER_V12, 1000n),
      transferLog(1, stbt, ROUTER_V12, payer, 2000n),
      { idx: 2, emitter: ROUTER_V12, topics: ev1.topics.map(t => t.toLowerCase()), data: ev1.data.toLowerCase() },
    ],
    { "0x5c9c18e2": f.rule },
    { "0x5c9c18e2": discover },
  );
  assert.equal(discovered1.length, 0);
});

test("0x5c9c18e2 CurveRouterNG identity, 0-RPC issuance, ABI encoding, and BotVM execution", async () => {
  const f = loadFamily();
  assert.equal(f.definition.activation?.enabled, true);
  const execPrograms = selectExecutionPrograms(f.definition);
  assert.equal(execPrograms.length, 1);
  assert.equal(execPrograms[0]!.program.refreshPolicy, "on-touch");
  assert.equal(execPrograms[0]!.program.sourceRefreshPolicy, "on-touch");
  const plan = compileSqlExecutionParamPlan(f.definition);
  assert.equal(plan.recipes.length, 1);
  assert(
    plan.recipes[0]!.requirements.every(req =>
      req.sources.every(src => src.kind === "fixed" || src.kind === "edge" || src.kind === "runtime"),
    ),
  );

  const crv3 = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
  const pool1 = "0x892d701d94a43bdbcb5ea28891daca2fa22a690b";
  const stbt = "0x530824da86689c9c17cdc2871ff29b058345b44a";
  const pool2 = "0x7d00230379b18ebdcaf0104da2bb59556dfe3ca4";
  const weth = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

  const route = [
    crv3, pool1, stbt, pool2, weth,
    ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress,
  ];
  const swapParams = [
    [1, 0, 1, 1, 0],
    [0, 1, 1, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
  ];
  const pools = [ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress];
  const hookData = encodeRouteHookData(route, swapParams, pools);
  const poolId = keccak256(hookData).toLowerCase();
  const edge = {
    chainId: 1 as const,
    selector: "0x5c9c18e2",
    poolAddress: ROUTER_V12,
    poolId,
    poolNamespace: "contract-pool-id",
    tokenIn: crv3,
    tokenOut: weth,
    hookData,
  };

  for (const [ver, ok] of [["1.2.0", true], ["1.1.0", true], ["1.0.0", false]] as const) {
    const res = await readSelectorSourceIdentity({
      definition: f.definition,
      edge,
      source: SOURCE,
      readRequests: async reqs => reqs.map(r => ({
        id: r.id,
        ok: true as const,
        source: SOURCE,
        completion: "returned" as const,
        data: CURVE_ROUTER_IFACE.encodeFunctionResult("version", [ver]),
        provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
      })),
    });
    assert.equal(res.matches.length, ok ? 1 : 0, `${ver}: ${res.issues.join("; ")}`);
  }

  // 0-RPC direct issuance + trial compilation
  const direct = issueDirectSelectorSourceIdentity({ definition: f.definition, edge, source: SOURCE });
  assert.equal(direct.matches.length, 1, direct.issues.join("; "));
  const issued = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f.definition,
    edge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    directExecution: true,
    read: async () => { throw Error("unexpected RPC read"); },
    readCode: async () => { throw Error("unexpected getCode"); },
  });
  assert.equal(issued.alternatives.length, 1, issued.issues.join("; "));

  const trial = compileSqlTrialLegs({
    definition: f.definition,
    edge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    sourceIdentity: direct.matches[0],
  });
  assert.equal(trial.legs.length, 1, trial.issues.join("; "));
  assert.equal(trial.legs[0]!.leg.program, issued.alternatives[0]!.program);

  const amtIn = 34144957241949307940n;
  const amtOut = 23882362249891128n;
  let inBal = amtIn * 2n, outBal = 0n, allow = 0n, calls = 0;
  inspectRuntime(trial.legs[0]!.leg.program, amtIn, {
    nativeBalance: () => 0n,
    call(c) {
      if (c.static && c.data.startsWith("0xdd62ed3e")) return u256(allow);
      if (!c.static && c.data.startsWith("0x095ea7b3")) {
        allow = BigInt("0x" + c.data.slice(74, 138));
        return u256(1n);
      }
      if (c.static && c.target.toLowerCase() === crv3) return u256(inBal);
      if (c.static && c.target.toLowerCase() === weth) return u256(outBal);
      assert.equal(c.target.toLowerCase(), ROUTER_V12);
      assert.equal(c.value, 0n);
      const parsed = CURVE_ROUTER_IFACE.parseTransaction({ data: c.data });
      assert(parsed && parsed.name === "exchange");
      assert.deepEqual([...parsed.args[0]].map((a: string) => a.toLowerCase()), route);
      assert.deepEqual(parsed.args[1].map((row: bigint[]) => row.map(Number)), swapParams);
      assert.equal(parsed.args[2], amtIn);
      assert.equal(parsed.args[3], 1n);
      assert.deepEqual([...parsed.args[4]].map((a: string) => a.toLowerCase()), pools);
      inBal -= amtIn;
      outBal += amtOut;
      calls++;
      return u256(amtOut);
    },
  });
  assert.equal(calls, 1);
  assert.equal(outBal, amtOut);
  assert.equal(allow, 0n);

  // Native ETH input trial + BotVM execution
  const routeEth = [
    ETH_SENTINEL, pool1, stbt, pool2, weth,
    ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress,
  ];
  const hookEth = encodeRouteHookData(routeEth, swapParams, pools);
  const edgeEth = {
    chainId: 1 as const,
    selector: "0x5c9c18e2",
    poolAddress: ROUTER_V12,
    poolId: keccak256(hookEth).toLowerCase(),
    poolNamespace: "contract-pool-id",
    tokenIn: ZeroAddress,
    tokenOut: weth,
    hookData: hookEth,
  };
  const directEth = issueDirectSelectorSourceIdentity({ definition: f.definition, edge: edgeEth, source: SOURCE });
  assert.equal(directEth.matches.length, 1, directEth.issues.join("; "));
  const trialEth = compileSqlTrialLegs({
    definition: f.definition,
    edge: edgeEth,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    sourceIdentity: directEth.matches[0],
  });
  assert.equal(trialEth.legs.length, 1, trialEth.issues.join("; "));
  let ethBal = 5000n, wethBal = 0n, ethCalls = 0;
  inspectRuntime(trialEth.legs[0]!.leg.program, 1000n, {
    nativeBalance: () => ethBal,
    call(c) {
      if (c.static && c.target.toLowerCase() === weth) return u256(wethBal);
      const parsed = CURVE_ROUTER_IFACE.parseTransaction({ data: c.data });
      assert(parsed && parsed.name === "exchange");
      assert.equal(parsed.args[0][0].toLowerCase(), ETH_SENTINEL);
      assert.equal(c.value, 1000n);
      ethBal -= 1000n;
      wethBal += 2000n;
      ethCalls++;
      return u256(2000n);
    },
  });
  assert.equal(ethCalls, 1);
  assert.equal(wethBal, 2000n);

  // Fail-closed negative checks: missing hookData or mismatched poolId
  const noHook = compileSqlTrialLegs({
    definition: f.definition,
    edge: { ...edge, hookData: undefined },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    sourceIdentity: direct.matches[0],
  });
  assert.equal(noHook.legs.length, 0);
  const badIdEdge = { ...edge, poolId: "0x" + "11".repeat(32) };
  const badDirect = issueDirectSelectorSourceIdentity({ definition: f.definition, edge: badIdEdge, source: SOURCE });
  assert.equal(badDirect.matches.length, 1);
  const badHook = compileSqlTrialLegs({
    definition: f.definition,
    edge: badIdEdge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    sourceIdentity: badDirect.matches[0],
  });
  assert.equal(badHook.legs.length, 0);
});

test("0x5c9c18e2 SQL live producer wires on-touch hop-pool sqlExtraPoolTouches, excludes WETH wrap hops, and enforces hop-pool stateResourceKeys overlap", async () => {
  const curveModule = sqlSelectorModules.get("0x5c9c18e2")!;
  const uniV3Module = sqlSelectorModules.get("0x128acb08")!;
  assert(curveModule?.activation.enabled && curveModule.definition.domain === "swap");
  assert(uniV3Module?.activation.enabled && uniV3Module.definition.domain === "swap");

  const curveProgramKey = selectExecutionPrograms(curveModule.definition)[0]!.programKey;
  const uniV3ProgramKey = selectExecutionPrograms(uniV3Module.definition)[0]!.programKey;
  const funding = catalog.listAll().find(f => f.plugin.manifest.domain === "funding")!.plugin.manifest;

  const crv3 = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
  const stbt = "0x530824da86689c9c17cdc2871ff29b058345b44a";
  const weth = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const tokOutB = addr(0x2001);
  const tokOther = addr(0x2002);
  const unrelatedTok = addr(0x2003);
  const pool1 = "0x892d701d94a43bdbcb5ea28891daca2fa22a690b";
  const pool2 = "0x7d00230379b18ebdcaf0104da2bb59556dfe3ca4";
  const pool3 = addr(0x3003);
  const pool4 = addr(0x3004);
  const pool5 = addr(0x3005);
  const unrelatedPool = addr(0x3099);

  const zeroPools = [ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress];
  const params = [
    [1, 0, 1, 1, 0],
    [0, 1, 1, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
  ];
  const paramsWrapFirst = [
    [0, 0, 8, 0, 0],
    [0, 1, 1, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
  ];

  const mkCurveEdge = (
    route: readonly string[],
    swapParams: readonly (readonly (number | bigint)[])[],
    tokenIn: string,
    tokenOut: string,
  ): SqlPriceEdge => {
    const hookData = encodeRouteHookData(route, swapParams, zeroPools);
    const poolId = keccak256(hookData).toLowerCase();
    const base = {
      chainId: 1 as const,
      selector: "0x5c9c18e2",
      poolAddress: ROUTER_V12,
      poolNamespace: "contract-pool-id",
      poolId,
      tokenIn,
      tokenInId: null,
      tokenOut,
      tokenOutId: null,
      hookData,
    };
    return { ...base, candidateInstanceKey: sqlDirectionId(base) };
  };

  // Edge A: 3Crv -> pool1 -> STBT -> pool2 -> WETH
  const routeA = [
    crv3, pool1, stbt, pool2, weth,
    ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress,
  ];
  const edgeA = mkCurveEdge(routeA, params, crv3, weth);

  // Edge B: ETH -> WETH (wrap hop, _route[1] === WETH) -> pool3 -> tokOutB
  const routeB = [
    ETH_SENTINEL, weth, weth, pool3, tokOutB,
    ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress,
  ];
  const edgeB = mkCurveEdge(routeB, paramsWrapFirst, ZeroAddress, tokOutB);

  // Edge C: single-pool 0x128acb08 on pool1 (crv3 -> tokOther) sharing physical pool1 with Edge A
  const edgeCBase = {
    chainId: 1 as const,
    selector: "0x128acb08",
    poolAddress: pool1,
    poolNamespace: null,
    poolId: null,
    tokenIn: crv3,
    tokenInId: null,
    tokenOut: tokOther,
    tokenOutId: null,
  };
  const edgeC: SqlPriceEdge = { ...edgeCBase, candidateInstanceKey: sqlDirectionId(edgeCBase) };

  // Edge D: disjoint 0x5c9c18e2 on pool4 -> pool5
  const routeD = [
    crv3, pool4, stbt, pool5, weth,
    ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress,
  ];
  const edgeD = mkCurveEdge(routeD, params, crv3, weth);

  const uniV3Getters = new Interface([
    "function token0() view returns(address)",
    "function token1() view returns(address)",
    "function fee() view returns(uint24)",
    "function tickSpacing() view returns(int24)",
  ]);
  const uniV3Answers: Record<string, string | number> = { token0: crv3, token1: tokOther, fee: 500, tickSpacing: 10 };

  const materializedCurve = await Promise.all(
    [edgeA, edgeB, edgeD].map(async (edge) => {
      const issued = await issueSelectorCurrentSourceRoutes({
        catalog,
        definition: curveModule.definition,
        edge,
        source: SOURCE,
        executor: EXECUTOR,
        transactionOrigin: ORIGIN,
        programKey: curveProgramKey,
        directExecution: true,
        read: async () => { throw Error("unexpected RPC read"); },
        readCode: async () => { throw Error("unexpected getCode"); },
      });
      assert.equal(issued.alternatives.length, 1, issued.issues.join("; "));
      return issued.alternatives.map(a => ({ ...a, sqlEdgeKey: edge.candidateInstanceKey }));
    }),
  );
  const issuedC = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: uniV3Module.definition,
    edge: edgeC,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    programKey: uniV3ProgramKey,
    readCode: async () => "0x6000",
    read: async (to, data) => {
      assert.equal(to.toLowerCase(), pool1);
      const parsed = uniV3Getters.parseTransaction({ data })!;
      return uniV3Getters.encodeFunctionResult(parsed.fragment, [uniV3Answers[parsed.name]]);
    },
  });
  assert.equal(issuedC.alternatives.length, 1, issuedC.issues.join("; "));

  const mkHopTouch = (poolAddr: string, assets: readonly string[]) => Object.freeze({
    poolAddress: poolAddr,
    poolId: null,
    activity: Object.freeze({
      on: Object.freeze(["call-target", "log-emitter", "asset-transfer-endpoint"] as const),
      assets: Object.freeze([...assets].sort()),
    }),
  });
  const syntheticTouchBindings: LoadedTouchBindingsTable = Object.freeze({
    header: Object.freeze({
      format: TOUCH_BINDINGS_FORMAT,
      schemaVersion: TOUCH_BINDINGS_SCHEMA_VERSION,
      bindingSemantics: TOUCH_BINDINGS_SEMANTICS,
      engineFingerprint: "c".repeat(64),
      touchedDigestBySelector: Object.freeze({}),
      sourceEdgesSha256: "a".repeat(64),
      fromBlock: 1,
      toBlock: SOURCE.number,
      rowCount: 4,
      boundEdgeCount: 3,
      totalExtraTouches: 5,
      totalExtraResourceKeys: 5,
    }),
    sha256: "b".repeat(64),
    seenEdgeKeys: new Set([
      edgeA.candidateInstanceKey,
      edgeB.candidateInstanceKey,
      edgeC.candidateInstanceKey,
      edgeD.candidateInstanceKey,
    ]),
    quarantinedEdgeKeys: new Set(),
    sqlExtraPoolTouches: new Map([
      [edgeA.candidateInstanceKey, Object.freeze([mkHopTouch(pool1, [crv3, stbt]), mkHopTouch(pool2, [stbt, weth])])],
      [edgeB.candidateInstanceKey, Object.freeze([mkHopTouch(pool3, [weth, tokOutB])])],
      [edgeD.candidateInstanceKey, Object.freeze([mkHopTouch(pool4, [crv3, stbt]), mkHopTouch(pool5, [stbt, weth])])],
    ]),
    sqlExtraResourceKeys: new Map([
      [edgeA.candidateInstanceKey, Object.freeze([
        selectorExecutionResourceKey({ chainId: 1, target: pool1 }),
        selectorExecutionResourceKey({ chainId: 1, target: pool2 }),
      ])],
      [edgeB.candidateInstanceKey, Object.freeze([
        selectorExecutionResourceKey({ chainId: 1, target: pool3 }),
      ])],
      [edgeD.candidateInstanceKey, Object.freeze([
        selectorExecutionResourceKey({ chainId: 1, target: pool4 }),
        selectorExecutionResourceKey({ chainId: 1, target: pool5 }),
      ])],
    ]),
  });

  const producer = buildSqlEdgeLiveProducer({
    source: SOURCE,
    currentHead: SOURCE.number,
    edges: [edgeA, edgeB, edgeC, edgeD],
    swapTableSha256: "a".repeat(64),
    fundingAssets: [{
      familyId: funding.familyId,
      asset: weth,
      binding: { chainId: 1, provider: addr(0x701), asset: weth, selector: "0x01020304", signature: "synthetic()" },
    }],
    fundingTableSha256: "0".repeat(64),
    unavailable: [],
    touchBindings: syntheticTouchBindings,
    enforceTouchBindingsContainment: true,
    materialized: [
      ...materializedCurve.flat(),
      ...issuedC.alternatives.map(a => ({ ...a, sqlEdgeKey: edgeC.candidateInstanceKey })),
    ],
  });

  const root = producer.runtimeRoot;
  assert.equal(root.pricingIndex().perBlockRefreshStateKeys.length, 0);

  const gEdgeA = producer.graph.find(e => e.canonicalEdgeId === edgeA.candidateInstanceKey)!;
  const gEdgeB = producer.graph.find(e => e.canonicalEdgeId === edgeB.candidateInstanceKey)!;
  const gEdgeC = producer.graph.find(e => e.canonicalEdgeId === edgeC.candidateInstanceKey)!;
  const gEdgeD = producer.graph.find(e => e.canonicalEdgeId === edgeD.candidateInstanceKey)!;
  assert(gEdgeA && gEdgeB && gEdgeC && gEdgeD);

  // Hop-pool stateResourceKeys: Edge A overlaps Edge C (pool1), is disjoint from Edge D (pool4/pool5),
  // and Edge B contains only pool3 (never WETH or CurveRouterNG).
  assert.equal(explicitStateResourceOverlap(gEdgeA, gEdgeC), true);
  assert.equal(explicitStateResourceOverlap(gEdgeA, gEdgeD), false);
  assert.deepEqual(gEdgeB.stateResourceKeys, [selectorExecutionResourceKey({ chainId: 1, target: pool3 })]);

  const b32 = (n: number) => toBeHex(n, 32).toLowerCase();
  const readTouched = async (blockNum: number, prevBlockNum: number, logs: readonly { address: string; topics: readonly string[]; data: string }[]) => {
    const blockHash = b32(blockNum);
    const prevSource = { number: prevBlockNum, hash: b32(prevBlockNum) };
    const header = { hash: blockHash, parentHash: b32(blockNum - 1), transactionHashes: [], passiveTouchedAddresses: [] as readonly string[] };
    const provider = {
      async getLogs(f: { blockHash: string } | { fromBlock: number; toBlock: number }) {
        assert("blockHash" in f);
        return f.blockHash === blockHash ? logs.map(l => ({ ...l, blockHash })) : [];
      },
      async send() { throw new Error("offline test"); },
    };
    const touched = await readBlockTouchedStateKeys(
      provider,
      blockNum,
      addr(0xdead),
      header,
      { previousSource: prevSource, readHeader: async n => ({ hash: b32(n), parentHash: b32(n - 1), transactionHashes: [], passiveTouchedAddresses: [] }) },
      root.resolveBlockTouchedStateKeys,
      { mode: "logs" },
    );
    return root.sqlPoolPriceRefreshPlan(touched, prevSource, { number: blockNum, hash: blockHash })!;
  };

  // Block +1: Unrelated CurveRouterNG Exchange + settlement Transfer on router + unrelated token Transfer on pool1 + WETH log -> 0 refreshes
  const routeOther = [
    crv3, unrelatedPool, stbt, pool5, weth,
    ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress, ZeroAddress,
  ];
  const otherEv = CURVE_ROUTER_IFACE.encodeEventLog("Exchange", [
    addr(0x9999), addr(0x9999), routeOther, params, zeroPools, 100n, 200n,
  ]);
  const planClean = await readTouched(SOURCE.number + 1, SOURCE.number, [
    { address: ROUTER_V12, topics: otherEv.topics.map(t => t.toLowerCase()), data: otherEv.data.toLowerCase() },
    { address: crv3, topics: transferLog(0, crv3, addr(0x9999), ROUTER_V12, 100n).topics, data: u256(100n) },
    { address: unrelatedTok, topics: transferLog(1, unrelatedTok, addr(0x9999), pool1, 50n).topics, data: u256(50n) },
    { address: weth, topics: [id("Deposit(address,uint256)"), wordAddr(addr(0x9999))], data: u256(10n) },
  ]);
  assert.equal(planClean.shouldRefresh(gEdgeA), false);
  assert.equal(planClean.shouldRefresh(gEdgeB), false);
  assert.equal(planClean.shouldRefresh(gEdgeC), false);
  assert.equal(planClean.shouldRefresh(gEdgeD), false);

  // Block +2: STBT Transfer involving pool1 -> sqlPoolTouches scopes legIds to Edge A only (via hopAssets),
  // marks physical pool1 dirty (so Edge A and pool1's Edge C see pool1 touched), and leaves Edge B/D untouched.
  const stbtPool1Log = { address: stbt, topics: transferLog(0, stbt, addr(0x8888), pool1, 500n).topics, data: u256(500n) };
  assert.deepEqual(root.sqlPoolTouches({ kind: "log", ...stbtPool1Log }).legIds, [edgeA.candidateInstanceKey]);
  const planStbtTouch = await readTouched(SOURCE.number + 2, SOURCE.number + 1, [stbtPool1Log]);
  assert.equal(planStbtTouch.shouldRefresh(gEdgeA), true);
  assert.equal(planStbtTouch.reasonFor(gEdgeA), "pool");
  assert.equal(planStbtTouch.shouldRefresh(gEdgeB), false);
  assert.equal(planStbtTouch.shouldRefresh(gEdgeC), true);
  assert.equal(planStbtTouch.shouldRefresh(gEdgeD), false);

  // Block +3: Log emitted by hop pool2 -> touches Edge A ONLY
  const planPool2Log = await readTouched(SOURCE.number + 3, SOURCE.number + 2, [
    { address: pool2, topics: [id("TokenExchange(address,uint256,uint256,uint256,uint256)")], data: u256(1n) },
  ]);
  assert.equal(planPool2Log.shouldRefresh(gEdgeA), true);
  assert.equal(planPool2Log.shouldRefresh(gEdgeB), false);
  assert.equal(planPool2Log.shouldRefresh(gEdgeC), false);
  assert.equal(planPool2Log.shouldRefresh(gEdgeD), false);

  // Block +4: Log emitted by pool3 -> touches Edge B ONLY
  const planPool3Log = await readTouched(SOURCE.number + 4, SOURCE.number + 3, [
    { address: pool3, topics: [id("TokenExchange(address,uint256,uint256,uint256,uint256)")], data: u256(1n) },
  ]);
  assert.equal(planPool3Log.shouldRefresh(gEdgeA), false);
  assert.equal(planPool3Log.shouldRefresh(gEdgeB), true);
  assert.equal(planPool3Log.shouldRefresh(gEdgeC), false);
  assert.equal(planPool3Log.shouldRefresh(gEdgeD), false);

  // Regression: selectedAuthority with touchBindings must produce identical TokenEdge shells
  // (including plural stateResourceKeys) so Solver never throws "logical route shell mismatch".
  const candidateMarkets = new Map(
    [edgeA, edgeB, edgeC, edgeD].map((e) => [
      e.candidateInstanceKey,
      {
        graph: {
          tokenIn: e.tokenIn,
          tokenOut: e.tokenOut,
          slotKind: "swap" as const,
          stateResourceKey: selectorExecutionResourceKey({ chainId: 1, target: e.poolAddress }),
        },
        variants: new Map([["v1", "on-touch" as const]]),
      },
    ]),
  );
  const selectedAuthority = createSqlSelectedAuthority({
    edges: [edgeA, edgeB, edgeC, edgeD],
    fundingAssets: [{
      familyId: funding.familyId,
      asset: weth,
      binding: { chainId: 1, provider: addr(0x701), asset: weth, selector: "0x01020304", signature: "synthetic()" },
    }],
    swapTableSha256: "a".repeat(64),
    fundingTableSha256: "0".repeat(64),
    executionIdentity: { executor: EXECUTOR, transactionOrigin: ORIGIN },
    rpcUrl: "http://127.0.0.1:1",
    scheduler: new RethTransportScheduler({ capacity: 2, producerReserved: 1 }),
    signal: new AbortController().signal,
    candidateMarkets,
    touchBindings: syntheticTouchBindings,
    enforceTouchBindingsContainment: true,
  });
  const selectedRoot = await selectedAuthority({
    purpose: "exact-execution",
    source: SOURCE,
    requiredEdgeIds: new Set([edgeA.candidateInstanceKey, edgeC.candidateInstanceKey]),
  });
  assert(selectedRoot);
  const selectedSession = await selectedRoot.createSession({
    source: SOURCE,
    runtime: createStrictCentralAdapterRuntime({
      chainId: 1,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      verifiedActors: PRODUCTION_STRICT_VERIFIED_ACTORS,
      generationFence: { assertCurrent() {} },
    }),
    fundingAssets: [],
    kind: "exact",
    requiredEdgeIds: new Set([edgeA.candidateInstanceKey, edgeC.candidateInstanceKey]),
  });
  assert.equal(selectedSession.needsPublishedExecutionVariant(gEdgeA), true);
  assert.equal(selectedSession.needsPublishedExecutionVariant(gEdgeC), true);
});
