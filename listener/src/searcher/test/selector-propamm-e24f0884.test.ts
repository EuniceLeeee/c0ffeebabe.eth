import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, getBytes, hexlify, toBeHex } from "ethers";
import { assertRuntimeGuardRejects, inspectRuntime } from "./runtime-program-testkit.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "../venues/production-family-composition.js";
import { readSelectorSourceIdentity } from "../venues/selector-source-identity.js";
import { issueSelectorCurrentSourceRoutes } from "../venues/selector-source-issued-route.js";
import { buildFamilyRuntimeAmountLeg } from "../venues/adapter-family-runtime.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
import { resolveSqlOracleTouchDependencies } from "../sql-oracle-touch-dependencies.js";
import { createPhysicalTxContext, verifyDiscoveredEdgePhysical1In1Out } from "../live-conversion-physics.mjs";
import { discoverFamilyEventEdges } from "../../../../scripts/selector-family-event-discovery.mjs";
import { composeFamilyObservations } from "../../../../scripts/selector-family-discovery-compose.mjs";

const addr = (n: number) => toBeHex(n, 20).toLowerCase();
const wordAddr = (a: string) => "0x" + "00".repeat(12) + a.toLowerCase().replace(/^0x/, "");
const u256 = (v: bigint) => toBeHex(v, 32).toLowerCase();
const ABI = AbiCoder.defaultAbiCoder();

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const METRIC_SWAP_TOPIC = "0x9734819749a91fc3be03ea83205f924ee08479bd3f0da48efc91d94d050cac1e";

// Two real distinct Metric OMM pools for the SAME WETH/USDC pair
const METRIC_POOL_A = "0x2639728c2d03f382ef864ce8af77a70a41956c6c";
const METRIC_POOL_B = "0x15a7de913d61a6f4f3a805eb5ffab2763b5aa62e";
const METRIC_ROUTER = "0x3c6c4fc94f1493b9d76c5e4c4cdedb444d3cc0a2";
const METRIC_FACTORY = "0x2a53833cc95548cf52c7b159110e22d3a9018f32";
const METRIC_ORACLE_1 = "0x30a88bf894d1b806125a23ebf23d715496fd7102";
const METRIC_ORACLE_2 = "0xe844701934d9c6085b292e428f41b911cc0b3872";
const METRIC_HELPER_A = "0xc21055d01950c0e9d716d445538a43ba18e65204";
const METRIC_HELPER_B = "0x4d616123e9bcc43d3956ceb62d29f8dd2447c1ef";

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";

const SOURCE = { number: 26627452, generation: 26627452, hash: toBeHex(26627452, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);
const EXTERNAL_RECIPIENT = addr(0x2222);

const METRIC_POOL_IFACE = new Interface([
  "function swap(address recipient,bool zeroForOne,int128 amountSpecified,uint128 sqrtPriceLimit,bytes callbackData,bytes hookData) returns (int256 amount0,int256 amount1)",
  "function getImmutables() view returns ((address,address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256))",
]);
const METRIC_CB_IFACE = new Interface([
  "function metricOmmSwapCallback(int256 amount0Delta,int256 amount1Delta,bytes data)",
]);
const ERC20_IFACE = new Interface([
  "function transfer(address,uint256) returns (bool)",
  "function transferFrom(address,address,uint256) returns (bool)",
]);

function loadMetricFamily() {
  const dirUrl = new URL("../venues/selector-native/selector-e24f0884-family/", import.meta.url);
  const raw = JSON.parse(readFileSync(new URL("selector-e24f0884.json", dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  return { dirUrl, definition, rule };
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

// Matches real Metric Pool 3-word packed Swap log (0x97348197...)
function metricSwapLog(idx: number, pool: string, sender: string, recipient: string) {
  return {
    idx,
    emitter: pool.toLowerCase(),
    topics: [METRIC_SWAP_TOPIC, wordAddr(sender), wordAddr(recipient)],
    data: ABI.encode(["uint256", "uint256", "uint256"], [1n << 128n, 1n, 0n]).toLowerCase(),
  };
}

function encodeImmutables(token0: string, token1: string): string {
  const tupleVal: unknown[] = [
    METRIC_FACTORY,
    token0,
    token1,
    1n,
    ...Array.from({ length: 20 }, (_, i) => BigInt(i)),
  ];
  return METRIC_POOL_IFACE.encodeFunctionResult("getImmutables", [tupleVal]);
}

function runEmbeddedBotVmCallback(cbScriptBytes: Uint8Array, cbCalldata: string, host: Parameters<typeof inspectRuntime>[2]) {
  assert.equal(cbScriptBytes[0], 0x0e, "expected 0x0e runtime callback program envelope");
  const amt = BigInt(hexlify(cbScriptBytes.slice(1, 33)));
  const len = (cbScriptBytes[33]! << 16) | (cbScriptBytes[34]! << 8) | cbScriptBytes[35]!;
  assert.equal(36 + len, cbScriptBytes.length, "callback envelope length mismatch");
  const innerHex = hexlify(cbScriptBytes.slice(36));
  return inspectRuntime(innerHex, amt, { ...host, calldata: cbCalldata });
}

test("0xe24f0884 Metric PropAMM discovery + compose + physical 1-in-1-out (direct bot, router-wrapped 0x865f5093, and multi-pool same-pair)", () => {
  const f = loadMetricFamily();
  const bot = "0xae3950cdef0b1c2b8ced045e6d78dba495b198ff";
  const user = "0x7de855704b59630d1b610cd27f88ebd46754b43b";
  const usdcIn = 310_846_133n;
  const wethOut = 211_074_735_565_018_312n;

  // 1. Direct MEV bot swap on Metric Pool B (matches real block 26627452 tx 0x62b2fcb5...)
  const directCall = METRIC_POOL_IFACE.encodeFunctionData("swap", [
    bot, false, usdcIn, (1n << 128n) - 1n, "0x1234", "0x",
  ]).toLowerCase();
  const directOut = METRIC_POOL_IFACE.encodeFunctionResult("swap", [-wethOut, usdcIn]).toLowerCase();
  const directFrames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot, input: "0x061cf194", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: bot, target: METRIC_POOL_B, input: directCall, value: "0", output: directOut },
    { path: "0,0", ok: true, kind: "call", sender: METRIC_POOL_B, target: WETH, input: ERC20_IFACE.encodeFunctionData("transfer", [bot, wethOut]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "0,1", ok: true, kind: "call", sender: METRIC_POOL_B, target: bot, input: "0xc3251075" + "00".repeat(128), value: "0", output: "0x" },
    { path: "0,1,0", ok: true, kind: "call", sender: bot, target: USDC, input: ERC20_IFACE.encodeFunctionData("transfer", [METRIC_POOL_B, usdcIn]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const directLogs = [
    transferLog(0, WETH, METRIC_POOL_B, bot, wethOut),
    transferLog(1, USDC, bot, METRIC_POOL_B, usdcIn),
    metricSwapLog(2, METRIC_POOL_B, bot, bot),
  ];
  const disc1 = discoverFamilyEventEdges(directFrames, directLogs, { "0xe24f0884": f.rule }, {});
  assert.equal(disc1.length, 1);
  assert.equal(disc1[0]!.poolAddress, METRIC_POOL_B);
  assert.equal(disc1[0]!.tokenIn, USDC);
  assert.equal(disc1[0]!.tokenOut, WETH);
  assert.equal(disc1[0]!.amountVenueInRaw, String(usdcIn));
  assert.equal(disc1[0]!.amountReceivedOutRaw, String(wethOut));
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc1[0]!, createPhysicalTxContext(directFrames, directLogs)), null);

  const sqlFrames1 = directFrames.map((fr) => ({
    ...fr,
    discoveryInput: ["0xe24f0884", "0x23b872dd", "0xa9059cbb"].includes(fr.input.slice(0, 10)) ? fr.input : null,
    input: fr.input.slice(0, 10),
  }));
  assert.equal(composeFamilyObservations([], sqlFrames1, directLogs, { "0xe24f0884": f.rule }, {}).length, 1);

  // 2. Metric Router 0x865f5093 -> Pool A 0xe24f0884 AND Pool B 0xe24f0884 in same tx: preserves distinct poolAddress!
  const wethIn = 10_000_000_000_000_000n;
  const usdcOutA = 14_681_430n;
  const usdcOutB = 14_690_000n;
  const routerSwapA = METRIC_POOL_IFACE.encodeFunctionData("swap", [user, true, wethIn, 0n, "0x", "0x"]).toLowerCase();
  const routerSwapB = METRIC_POOL_IFACE.encodeFunctionData("swap", [user, true, wethIn, 0n, "0x", "0x"]).toLowerCase();
  const multiFrames = [
    { path: "", ok: true, kind: "call", sender: user, target: METRIC_ROUTER, input: "0x865f5093" + "00".repeat(384), value: "0", output: u256(usdcOutA) },
    { path: "0", ok: true, kind: "call", sender: METRIC_ROUTER, target: METRIC_POOL_A, input: routerSwapA, value: "0", output: METRIC_POOL_IFACE.encodeFunctionResult("swap", [wethIn, -usdcOutA]).toLowerCase() },
    { path: "0,0", ok: true, kind: "call", sender: METRIC_POOL_A, target: USDC, input: ERC20_IFACE.encodeFunctionData("transfer", [user, usdcOutA]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "0,1", ok: true, kind: "call", sender: METRIC_POOL_A, target: METRIC_ROUTER, input: "0xc3251075" + "00".repeat(128), value: "0", output: "0x" },
    { path: "0,1,0", ok: true, kind: "call", sender: METRIC_ROUTER, target: WETH, input: ERC20_IFACE.encodeFunctionData("transferFrom", [user, METRIC_POOL_A, wethIn]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "1", ok: true, kind: "call", sender: METRIC_ROUTER, target: METRIC_POOL_B, input: routerSwapB, value: "0", output: METRIC_POOL_IFACE.encodeFunctionResult("swap", [wethIn, -usdcOutB]).toLowerCase() },
    { path: "1,0", ok: true, kind: "call", sender: METRIC_POOL_B, target: USDC, input: ERC20_IFACE.encodeFunctionData("transfer", [user, usdcOutB]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "1,1", ok: true, kind: "call", sender: METRIC_POOL_B, target: METRIC_ROUTER, input: "0xc3251075" + "00".repeat(128), value: "0", output: "0x" },
    { path: "1,1,0", ok: true, kind: "call", sender: METRIC_ROUTER, target: WETH, input: ERC20_IFACE.encodeFunctionData("transferFrom", [user, METRIC_POOL_B, wethIn]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const multiLogs = [
    transferLog(0, USDC, METRIC_POOL_A, user, usdcOutA),
    transferLog(1, WETH, user, METRIC_POOL_A, wethIn),
    metricSwapLog(2, METRIC_POOL_A, METRIC_ROUTER, user),
    transferLog(3, USDC, METRIC_POOL_B, user, usdcOutB),
    transferLog(4, WETH, user, METRIC_POOL_B, wethIn),
    metricSwapLog(5, METRIC_POOL_B, METRIC_ROUTER, user),
  ];
  const disc2 = discoverFamilyEventEdges(multiFrames, multiLogs, { "0xe24f0884": f.rule }, {});
  assert.equal(disc2.length, 2);
  assert.deepEqual(disc2.map((e: any) => e.poolAddress), [METRIC_POOL_A, METRIC_POOL_B]);
  for (const row of disc2) {
    assert.equal(verifyDiscoveredEdgePhysical1In1Out(row, createPhysicalTxContext(multiFrames, multiLogs)), null);
  }
});

test("0xe24f0884 Metric PropAMM getImmutables identity, oracle touch dependencies, and BotVM callback execution", async () => {
  const f = loadMetricFamily();
  const immHex = encodeImmutables(WETH, USDC);

  const makeMetricReader = (okPool: boolean) =>
    async (reqs: readonly { readonly id: string; readonly to: string; readonly data: string }[]) =>
      reqs.map((r) => {
        const sel = r.data.slice(0, 10).toLowerCase();
        if (okPool && sel === "0xbcdb4dad") {
          return {
            id: r.id,
            ok: true as const,
            source: SOURCE,
            completion: "returned" as const,
            data: immHex,
            provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
          };
        }
        return {
          id: r.id,
          ok: true as const,
          source: SOURCE,
          completion: "reverted" as const,
          data: "0x",
          provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
        };
      });

  const zfoId = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: "0xe24f0884", poolAddress: METRIC_POOL_A, tokenIn: WETH, tokenOut: USDC },
    source: SOURCE,
    readRequests: makeMetricReader(true),
  });
  assert.equal(zfoId.matches.length, 1);
  assert.equal(zfoId.matches[0]!.direction, "zero-for-one");

  const ofzId = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: "0xe24f0884", poolAddress: METRIC_POOL_A, tokenIn: USDC, tokenOut: WETH },
    source: SOURCE,
    readRequests: makeMetricReader(true),
  });
  assert.equal(ofzId.matches.length, 1);
  assert.equal(ofzId.matches[0]!.direction, "one-for-zero");

  assert.equal(
    (await readSelectorSourceIdentity({
      definition: f.definition,
      edge: { chainId: 1, selector: "0xe24f0884", poolAddress: METRIC_POOL_A, tokenIn: DAI, tokenOut: USDC },
      source: SOURCE,
      readRequests: makeMetricReader(true),
    })).matches.length,
    0,
  );
  assert.equal(
    (await readSelectorSourceIdentity({
      definition: f.definition,
      edge: { chainId: 1, selector: "0xe24f0884", poolAddress: addr(0x9999), tokenIn: WETH, tokenOut: USDC },
      source: SOURCE,
      readRequests: makeMetricReader(false),
    })).matches.length,
    0,
  );

  // Oracle touch dependencies via 0xec069057 traceCalls -> 0x30a88bf8... and 0xe8447019...
  assert(f.definition.oracleTouch, "missing 0xe24f0884 oracleTouch");
  const touches = await resolveSqlOracleTouchDependencies({
    edges: [
      { candidateInstanceKey: "metric-a-weth-usdc", selector: "0xe24f0884", poolAddress: METRIC_POOL_A, tokenIn: WETH, tokenOut: USDC },
      { candidateInstanceKey: "metric-b-weth-usdc", selector: "0xe24f0884", poolAddress: METRIC_POOL_B, tokenIn: WETH, tokenOut: USDC },
    ],
    declarationsBySelector: new Map([["0xe24f0884", f.definition.oracleTouch]]),
    call: async () => "0x" + "00".repeat(32),
    traceCall: async (toRaw, dataRaw) => {
      assert.equal(dataRaw.toLowerCase(), "0xec069057");
      const to = toRaw.toLowerCase();
      if (to === METRIC_POOL_A) {
        return {
          type: "CALL",
          to: METRIC_POOL_A,
          input: "0xec069057",
          calls: [{ type: "CALL", to: METRIC_HELPER_A, input: "0x171755b1", calls: [{ type: "CALL", to: METRIC_ORACLE_1, input: "0xe3079c1b" }] }],
        };
      }
      return {
        type: "CALL",
        to: METRIC_POOL_B,
        input: "0xec069057",
        calls: [{ type: "CALL", to: METRIC_HELPER_B, input: "0x171755b1", calls: [{ type: "STATICCALL", to: METRIC_ORACLE_2, input: "0xb5e4b813" }] }],
      };
    },
  });
  assert.deepEqual(
    new Set((touches.get("metric-a-weth-usdc") ?? []).map((t) => t.poolAddress)),
    new Set([METRIC_HELPER_A, METRIC_ORACLE_1]),
  );
  assert.deepEqual(
    new Set((touches.get("metric-b-weth-usdc") ?? []).map((t) => t.poolAddress)),
    new Set([METRIC_HELPER_B, METRIC_ORACLE_2]),
  );

  // BotVM callback execution in both zero-for-one (WETH -> USDC on non-canonical token0=WETH > token1=USDC!)
  // and one-for-zero (USDC -> WETH) + direct-output, exercising Live/Acceptance 0-RPC directExecution=true
  for (const [tokenIn, tokenOut, isZfo, amountIn, amountOut, recipient] of [
    [WETH, USDC, true, 10_000_000_000_000_000n, 14_632_139n, EXECUTOR],
    [USDC, WETH, false, 14_632_139n, 9_990_000_000_000_000n, EXECUTOR],
    [WETH, USDC, true, 10_000_000_000_000_000n, 14_632_139n, EXTERNAL_RECIPIENT],
  ] as const) {
    const edge = { chainId: 1 as const, selector: "0xe24f0884", poolAddress: METRIC_POOL_A, tokenIn, tokenOut };
    const noRpc = async () => {
      throw new Error("0-RPC directExecution must not issue eth_call/getCode");
    };
    const issued = await issueSelectorCurrentSourceRoutes({
      catalog,
      definition: f.definition,
      edge,
      source: SOURCE,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      directExecution: true,
      read: noRpc,
      readCode: noRpc,
    });
    assert.equal(issued.alternatives.length, 2, issued.issues.join("; "));
    const rt = createStrictCentralAdapterRuntime({
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      provider: {
        call: noRpc,
        getCode: noRpc,
        getStorage: noRpc,
      },
      generationFence: { assertCurrent() {} },
    });

    let matchedCount = 0;
    let mismatchedRejectedCount = 0;
    for (const alt of issued.alternatives) {
      const handle = alt.instance.routeHandles.find((h) => h.routeKey === alt.routeKey)!;
      const routeObj = alt.instance.routes.find((r) => r.routeKey === alt.routeKey) ?? alt.instance.routes[0]!;
      const altIsZfo = routeObj.direction === "zero-for-one";
      const leg = buildFamilyRuntimeAmountLeg({
        family: catalog.forFamily(alt.instance.familyId),
        route: handle,
        source: SOURCE,
        runtime: rt,
        executor: EXECUTOR,
        runtimeEvidence: [],
        actionOwnership: catalog,
        ...(recipient !== EXECUTOR ? { settlement: { kind: "direct-output" as const, recipient } } : {}),
      });
      assert(leg?.program, "expected compiled runtime amount leg");

      let execIn = amountIn;
      let poolIn = 0n;
      let execOut = 0n;
      let extOut = 0n;
      let swapInvoked = false;
      const host = {
        nativeBalance: () => 0n,
        call(c: any): string {
          const tgt = c.target.toLowerCase();
          if (c.static && tgt === METRIC_POOL_A && c.data.startsWith("0xbcdb4dad")) {
            return immHex;
          }
          if (c.static && c.data.startsWith("0x70a08231")) {
            const who = ("0x" + c.data.slice(-40)).toLowerCase();
            if (tgt === tokenIn) return u256(who === EXECUTOR ? execIn : who === METRIC_POOL_A ? poolIn : 0n);
            if (tgt === tokenOut) return u256(who === EXECUTOR ? execOut : who === EXTERNAL_RECIPIENT ? extOut : 0n);
          }
          if (!c.static && tgt === tokenIn && c.data.startsWith("0xa9059cbb")) {
            const [to, amt] = ERC20_IFACE.decodeFunctionData("transfer", c.data);
            assert.equal(String(to).toLowerCase(), METRIC_POOL_A);
            assert.equal(amt, amountIn);
            execIn -= amt;
            poolIn += amt;
            return u256(1n);
          }
          assert(!c.static && tgt === METRIC_POOL_A && c.data.startsWith("0xe24f0884"), `unexpected call ${tgt} ${c.data.slice(0, 10)}`);
          swapInvoked = true;
          assert.equal(c.incoming, 132);
          const [decRec, decZfo, decAmt, decLim, decCb, decHook] = METRIC_POOL_IFACE.decodeFunctionData("swap", c.data);
          assert.equal(String(decRec).toLowerCase(), recipient);
          assert.equal(decZfo, isZfo);
          assert.equal(decAmt, amountIn);
          assert.equal(decLim, isZfo ? 0n : (1n << 128n) - 1n);
          assert.equal(decHook, "0x");
          if (recipient === EXECUTOR) execOut += amountOut;
          else extOut += amountOut;
          const d0 = isZfo ? amountIn : -amountOut;
          const d1 = isZfo ? -amountOut : amountIn;
          const cbCalldata = METRIC_CB_IFACE.encodeFunctionData("metricOmmSwapCallback", [d0, d1, decCb]);
          runEmbeddedBotVmCallback(getBytes(decCb), cbCalldata, host);
          assert.equal(poolIn, amountIn, "callback must pay exact debt to Metric pool");
          return METRIC_POOL_IFACE.encodeFunctionResult("swap", [d0, d1]);
        },
      };

      if (altIsZfo === isZfo) {
        inspectRuntime(leg.program, amountIn, host);
        assert.equal(swapInvoked, true);
        assert.equal(execIn, 0n);
        assert.equal(recipient === EXECUTOR ? execOut : extOut, amountOut);
        matchedCount++;

        // Guard rejects if callback requests 1 wei more than amountIn
        if (recipient === EXECUTOR && isZfo) {
          assertRuntimeGuardRejects(() => {
            let badIn = amountIn + 10n;
            const badHost = {
              nativeBalance: () => 0n,
              call(c: any): string {
                const tgt = c.target.toLowerCase();
                if (c.static && tgt === METRIC_POOL_A && c.data.startsWith("0xbcdb4dad")) return immHex;
                if (c.static && c.data.startsWith("0x70a08231")) return u256(tgt === tokenIn ? badIn : 0n);
                const [, , , , decCb] = METRIC_POOL_IFACE.decodeFunctionData("swap", c.data);
                const cbCalldata = METRIC_CB_IFACE.encodeFunctionData("metricOmmSwapCallback", [amountIn + 1n, -amountOut, decCb]);
                runEmbeddedBotVmCallback(getBytes(decCb), cbCalldata, badHost);
                return METRIC_POOL_IFACE.encodeFunctionResult("swap", [amountIn + 1n, -amountOut]);
              },
            };
            inspectRuntime(leg.program, amountIn, badHost);
          }, "uint256-range");
        }
      } else {
        assertRuntimeGuardRejects(() => inspectRuntime(leg.program, amountIn, host), "equality");
        assert.equal(swapInvoked, false, "wrong-direction program must abort at getImmutables check before calling swap");
        mismatchedRejectedCount++;
      }
    }
    assert.equal(matchedCount, 1);
    assert.equal(mismatchedRejectedCount, 1);
  }
});
