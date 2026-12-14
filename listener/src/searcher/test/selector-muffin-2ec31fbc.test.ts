import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, MaxUint256, getBytes, hexlify, keccak256, toBeHex } from "ethers";
import { assertRuntimeGuardRejects, inspectRuntime } from "./runtime-program-testkit.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "../venues/production-family-composition.js";
import { readSelectorSourceIdentity } from "../venues/selector-source-identity.js";
import { issueSelectorCurrentSourceRoutes } from "../venues/selector-source-issued-route.js";
import { buildFamilyRuntimeAmountLeg } from "../venues/adapter-family-runtime.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
import { createPhysicalTxContext, verifyDiscoveredEdgePhysical1In1Out } from "../live-conversion-physics.mjs";
import { discoverFamilyEventEdges } from "../../../../scripts/selector-family-event-discovery.mjs";
import { composeFamilyObservations } from "../../../../scripts/selector-family-discovery-compose.mjs";

const addr = (n: number) => toBeHex(n, 20).toLowerCase();
const wordAddr = (a: string) => "0x" + "00".repeat(12) + a.toLowerCase().replace(/^0x/, "");
const u256 = (v: bigint) => toBeHex(v, 32).toLowerCase();
const ABI = AbiCoder.defaultAbiCoder();

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const MUFFIN_SWAP_TOPIC = "0x6d264ed3495dadcbb82f8e1bf8c4a8498812b3f0543f86b6513630e455dcfe17";

const MUFFIN_HUB = "0x6690384822aff0b65fe0c21a809f187f5c3fcdd8";
const MUFFIN_ROUTER = "0xded07e2da859714f69d93f9794344606ed67907e";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const USDC_WETH_POOL_ID = keccak256(ABI.encode(["address", "address"], [USDC, WETH])).toLowerCase();

const SOURCE = { number: 26629466, generation: 26629466, hash: toBeHex(26629466, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);
const EXTERNAL_RECIPIENT = addr(0x2222);

const MUFFIN_HUB_IFACE = new Interface([
  "function swap(address tokenIn,address tokenOut,uint256 tierChoices,int256 amountDesired,address recipient,uint256 senderAccRefId,uint256 recipientAccRefId,bytes data) returns (uint256 amountIn,uint256 amountOut)",
  "function getTiersCount(bytes32 poolId) view returns (uint256)",
]);
const MUFFIN_CB_IFACE = new Interface([
  "function muffinSwapCallback(address tokenIn,address tokenOut,uint256 amountIn,uint256 amountOut,bytes data)",
]);
const ERC20_IFACE = new Interface([
  "function transfer(address,uint256) returns (bool)",
  "function transferFrom(address,address,uint256) returns (bool)",
]);

async function loadMuffinFamily() {
  const dirUrl = new URL("../venues/selector-native/selector-2ec31fbc-family/", import.meta.url);
  const raw = JSON.parse(readFileSync(new URL("selector-2ec31fbc.json", dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  const mod = await import(new URL("discover.mjs", dirUrl).href);
  return { dirUrl, definition, rule, discover: mod.discover };
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

function muffinSwapLog(idx: number, poolId: string, sender: string, recipient: string, amount0: bigint, amount1: bigint) {
  return {
    idx,
    emitter: MUFFIN_HUB,
    topics: [MUFFIN_SWAP_TOPIC, poolId.toLowerCase(), wordAddr(sender), wordAddr(recipient)],
    data: ABI.encode(
      ["uint256", "uint256", "int256", "int256", "uint256", "uint256", "uint256[]"],
      [0n, 0n, amount0, amount1, 0n, 0n, [1n]],
    ).toLowerCase(),
  };
}

function runEmbeddedBotVmCallback(cbScriptBytes: Uint8Array, cbCalldata: string, host: Parameters<typeof inspectRuntime>[2]) {
  assert.equal(cbScriptBytes[0], 0x0e, "expected 0x0e runtime callback program envelope");
  const amt = BigInt(hexlify(cbScriptBytes.slice(1, 33)));
  const len = (cbScriptBytes[33]! << 16) | (cbScriptBytes[34]! << 8) | cbScriptBytes[35]!;
  assert.equal(36 + len, cbScriptBytes.length, "callback envelope length mismatch");
  const innerHex = hexlify(cbScriptBytes.slice(36));
  return inspectRuntime(innerHex, amt, { ...host, calldata: cbCalldata });
}

test("0x2ec31fbc MuffinHub.swap discovery + compose + physical 1-in-1-out (matches real block 26629466 #249 0xa92eb5f3...)", async () => {
  const f = await loadMuffinFamily();
  assert.equal(USDC_WETH_POOL_ID, "0x96e50e0e17d065e8070c5511096fbb18939595495b63c76f2e97af7a5bf13155");

  const bot = "0xaa700e1ea7dadb5d426fab0b70f88013c2cd13bc";
  const desiredWethIn = 0x020919eedc56efa0n;
  const settledWethIn = 0x020919eedc56ef9fn; // real 1-wei partial fill from 0xa92eb5f3...
  const usdcOut = 0x0cc99c54n;

  const swapCall = MUFFIN_HUB_IFACE.encodeFunctionData("swap", [
    WETH,
    USDC,
    MaxUint256,
    desiredWethIn,
    bot,
    0n,
    0n,
    ABI.encode(["address"], [bot]),
  ]).toLowerCase();
  const swapOut = MUFFIN_HUB_IFACE.encodeFunctionResult("swap", [settledWethIn, usdcOut]).toLowerCase();
  const cbCall = MUFFIN_CB_IFACE.encodeFunctionData("muffinSwapCallback", [
    WETH,
    USDC,
    settledWethIn,
    usdcOut,
    ABI.encode(["address"], [bot]),
  ]).toLowerCase();

  const frames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot, input: "0x00000009", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: bot, target: MUFFIN_ROUTER, input: "0x2e85d3ae" + "00".repeat(288), value: "0", output: u256(usdcOut) },
    { path: "0,0", ok: true, kind: "call", sender: MUFFIN_ROUTER, target: MUFFIN_HUB, input: swapCall, value: "0", output: swapOut },
    { path: "0,0,0", ok: true, kind: "call", sender: MUFFIN_HUB, target: USDC, input: ERC20_IFACE.encodeFunctionData("transfer", [bot, usdcOut]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "0,0,1", ok: true, kind: "call", sender: MUFFIN_HUB, target: MUFFIN_ROUTER, input: cbCall, value: "0", output: "0x" },
    { path: "0,0,1,0", ok: true, kind: "call", sender: MUFFIN_ROUTER, target: WETH, input: ERC20_IFACE.encodeFunctionData("transferFrom", [bot, MUFFIN_HUB, settledWethIn]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const logs = [
    transferLog(0, USDC, MUFFIN_HUB, bot, usdcOut),
    transferLog(1, WETH, bot, MUFFIN_HUB, settledWethIn),
    muffinSwapLog(2, USDC_WETH_POOL_ID, MUFFIN_ROUTER, bot, -usdcOut, settledWethIn),
  ];

  const disc = discoverFamilyEventEdges(frames, logs, { "0x2ec31fbc": f.rule }, { "0x2ec31fbc": f.discover });
  assert.equal(disc.length, 1);
  assert.equal(disc[0]!.poolAddress, MUFFIN_HUB);
  assert.equal(disc[0]!.poolId, USDC_WETH_POOL_ID);
  assert.equal(disc[0]!.tokenIn, WETH);
  assert.equal(disc[0]!.tokenOut, USDC);
  assert.equal(disc[0]!.amountVenueInRaw, String(settledWethIn));
  assert.equal(disc[0]!.amountReceivedOutRaw, String(usdcOut));
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);

  const sqlFrames = frames.map((fr) => ({
    ...fr,
    discoveryInput: ["0x2ec31fbc", "0x23b872dd", "0xa9059cbb", "0xf1371dd5"].includes(fr.input.slice(0, 10)) ? fr.input : null,
    discoveryOutput: fr.input.slice(0, 10) === "0x2ec31fbc" ? fr.output : null,
    input: fr.input.slice(0, 10),
  }));
  assert.equal(
    composeFamilyObservations([], sqlFrames, logs, { "0x2ec31fbc": f.rule }, { "0x2ec31fbc": f.discover }).length,
    1,
  );
});

test("0x2ec31fbc MuffinHub getTiersCount(bytes32) identity check and BotVM authenticated callback execution", async () => {
  const f = await loadMuffinFamily();
  const makeReader = () =>
    async (reqs: readonly { readonly id: string; readonly to: string; readonly data: string }[]) =>
      reqs.map((r) => {
        const [queriedPoolId] = MUFFIN_HUB_IFACE.decodeFunctionData("getTiersCount", r.data);
        const count = String(queriedPoolId).toLowerCase() === USDC_WETH_POOL_ID ? 4n : 0n;
        return {
          id: r.id,
          ok: true as const,
          source: SOURCE,
          completion: "returned" as const,
          data: MUFFIN_HUB_IFACE.encodeFunctionResult("getTiersCount", [count]),
          provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
        };
      });

  const valid = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: "0x2ec31fbc", poolAddress: MUFFIN_HUB, poolId: USDC_WETH_POOL_ID, tokenIn: WETH, tokenOut: USDC },
    source: SOURCE,
    readRequests: makeReader(),
  });
  assert.equal(valid.matches.length, 1);
  assert.equal(valid.matches[0]!.direction, "muffin-hub-swap");

  const emptyPool = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: {
      chainId: 1,
      selector: "0x2ec31fbc",
      poolAddress: MUFFIN_HUB,
      poolId: keccak256(ABI.encode(["address", "address"], [DAI, WETH])).toLowerCase(),
      tokenIn: WETH,
      tokenOut: DAI,
    },
    source: SOURCE,
    readRequests: makeReader(),
  });
  assert.equal(emptyPool.matches.length, 0);

  for (const [amountIn, settledDebt, amountOut, recipient] of [
    [0x020919eedc56efa0n, 0x020919eedc56ef9fn, 0x0cc99c54n, EXECUTOR],
    [100_000_000n, 100_000_000n, 68_200_000_000_000_000n, EXTERNAL_RECIPIENT],
  ] as const) {
    const tokenIn = recipient === EXECUTOR ? WETH : USDC;
    const tokenOut = recipient === EXECUTOR ? USDC : WETH;
    const edge = {
      chainId: 1 as const,
      selector: "0x2ec31fbc",
      poolAddress: MUFFIN_HUB,
      poolId: USDC_WETH_POOL_ID,
      tokenIn,
      tokenOut,
    };
    const issued = await issueSelectorCurrentSourceRoutes({
      catalog,
      definition: f.definition,
      edge,
      source: SOURCE,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      read: async (to, data) => {
        assert.equal(to.toLowerCase(), MUFFIN_HUB);
        const [pid] = MUFFIN_HUB_IFACE.decodeFunctionData("getTiersCount", data);
        return MUFFIN_HUB_IFACE.encodeFunctionResult("getTiersCount", [String(pid).toLowerCase() === USDC_WETH_POOL_ID ? 4n : 0n]);
      },
      readCode: async () => "0x6001",
    });
    assert.equal(issued.alternatives.length, 1, issued.issues.join("; "));
    const alt = issued.alternatives[0]!;
    const handle = alt.instance.routeHandles.find((h) => h.routeKey === alt.routeKey)!;
    const rt = createStrictCentralAdapterRuntime({
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      provider: {
        call: async () => { throw new Error("no rpc"); },
        getCode: async () => { throw new Error("no rpc"); },
        getStorage: async () => { throw new Error("no rpc"); },
      },
      generationFence: { assertCurrent() {} },
    });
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
    let hubIn = 0n;
    let execOut = 0n;
    let extOut = 0n;
    const host = {
      nativeBalance: () => 0n,
      call(c: any): string {
        const tgt = c.target.toLowerCase();
        if (c.static && c.data.startsWith("0x70a08231")) {
          const who = ("0x" + c.data.slice(-40)).toLowerCase();
          if (tgt === tokenIn) return u256(who === EXECUTOR ? execIn : who === MUFFIN_HUB ? hubIn : 0n);
          if (tgt === tokenOut) return u256(who === EXECUTOR ? execOut : who === EXTERNAL_RECIPIENT ? extOut : 0n);
        }
        if (!c.static && tgt === tokenIn && c.data.startsWith("0xa9059cbb")) {
          const [to, amt] = ERC20_IFACE.decodeFunctionData("transfer", c.data);
          assert.equal(String(to).toLowerCase(), MUFFIN_HUB);
          assert.equal(amt, settledDebt);
          execIn -= amt;
          hubIn += amt;
          return u256(1n);
        }
        assert(!c.static && tgt === MUFFIN_HUB && c.data.startsWith("0x2ec31fbc"), `unexpected call ${tgt} ${c.data.slice(0, 10)}`);
        const [decIn, decOut, decTiers, decDesired, decRec, decSAcc, decRAcc, decCb] =
          MUFFIN_HUB_IFACE.decodeFunctionData("swap", c.data);
        assert.equal(String(decIn).toLowerCase(), tokenIn);
        assert.equal(String(decOut).toLowerCase(), tokenOut);
        assert.equal(decTiers, MaxUint256);
        assert.equal(decDesired, amountIn);
        assert.equal(String(decRec).toLowerCase(), recipient);
        assert.equal(decSAcc, 0n);
        assert.equal(decRAcc, 0n);
        if (recipient === EXECUTOR) execOut += amountOut;
        else extOut += amountOut;
        const cbCalldata = MUFFIN_CB_IFACE.encodeFunctionData("muffinSwapCallback", [
          tokenIn,
          tokenOut,
          settledDebt,
          amountOut,
          decCb,
        ]);
        runEmbeddedBotVmCallback(getBytes(decCb), cbCalldata, host);
        assert.equal(hubIn, settledDebt);
        return MUFFIN_HUB_IFACE.encodeFunctionResult("swap", [settledDebt, amountOut]);
      },
    };
    inspectRuntime(leg.program, amountIn, host);
    assert.equal(execIn, amountIn - settledDebt);
    assert.equal(recipient === EXECUTOR ? execOut : extOut, amountOut);

    if (recipient === EXECUTOR) {
      assertRuntimeGuardRejects(() => {
        const badHost = {
          nativeBalance: () => 0n,
          call(c: any): string {
            const tgt = c.target.toLowerCase();
            if (c.static && c.data.startsWith("0x70a08231")) return u256(tgt === tokenIn ? amountIn + 10n : 0n);
            const [, , , , , , , decCb] = MUFFIN_HUB_IFACE.decodeFunctionData("swap", c.data);
            const cbCalldata = MUFFIN_CB_IFACE.encodeFunctionData("muffinSwapCallback", [
              tokenIn,
              tokenOut,
              amountIn + 1n,
              amountOut,
              decCb,
            ]);
            runEmbeddedBotVmCallback(getBytes(decCb), cbCalldata, badHost);
            return MUFFIN_HUB_IFACE.encodeFunctionResult("swap", [amountIn + 1n, amountOut]);
          },
        };
        inspectRuntime(leg.program, amountIn, badHost);
      }, "uint256-range");
    }
  }
});
