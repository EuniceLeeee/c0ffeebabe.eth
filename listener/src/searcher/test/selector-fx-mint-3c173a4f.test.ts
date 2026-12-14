import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, ZeroAddress, toBeHex } from "ethers";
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
const FX_MINT_TOPIC = "0xbfa61fc27bb37f6f94529a9d0f81f1cc1a422648a9febe15aa90d13c33ed9ad7";

const BTC_USD = "0x9d11ab23d33ad026c466ce3c124928fdb69ba20e";
const FX_TREASURY = "0x63fe55b3fe3f74b42840788cfbe6229869590f83";
const FX_MARKET = "0x56b85438f1e16a91eac5fe2daab2c3dd57690175";
const FX_FTOKEN = "0x576b4779727f5998577bb4e25bf726abe742b9f7";
const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

const SOURCE = { number: 26629237, generation: 26629237, hash: toBeHex(26629237, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);
const EXTERNAL_RECIPIENT = addr(0x2222);

const FX_MINT_IFACE = new Interface([
  "function mint(address baseToken, uint256 amountIn, address receiver, uint256 minOut) returns (uint256 amountOut)",
  "function markets(address) view returns (address fToken, address treasury, address market, uint256 mintCap, uint256 managed)",
]);
const ERC20_IFACE = new Interface([
  "function transferFrom(address,address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
]);

function loadFxMintFamily() {
  const dirUrl = new URL("../venues/selector-native/selector-3c173a4f-family/", import.meta.url);
  const raw = JSON.parse(readFileSync(new URL("selector-3c173a4f.json", dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  return { dirUrl, definition, rule };
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

function fxMintLog(idx: number, pool: string, baseToken: string, caller: string, receiver: string, mintedOut: bigint) {
  return {
    idx,
    emitter: pool.toLowerCase(),
    topics: [FX_MINT_TOPIC, wordAddr(baseToken), wordAddr(caller), wordAddr(receiver)],
    data: ABI.encode(["uint256"], [mintedOut]).toLowerCase(),
  };
}

test("0x3c173a4f f(x) v2 FxUSDRegeneracy.mint discovery + compose + physical 1-in-1-out (matches real block 26629237 #107 0xeef50e3f...)", () => {
  const f = loadFxMintFamily();
  const bot = "0xaa700e1ea7dadb5d426fab0b70f88013c2cd13bc";
  const wbtcIn = 6_659_634n;
  const btcUsdOut = 4_862_524_246_402_544_178_560n;

  const mintCall = FX_MINT_IFACE.encodeFunctionData("mint", [WBTC, wbtcIn, bot, 0n]).toLowerCase();

  const frames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: bot, target: BTC_USD, input: mintCall, value: "0", output: u256(btcUsdOut) },
    {
      path: "0,0",
      ok: true,
      kind: "call",
      sender: BTC_USD,
      target: WBTC,
      input: ERC20_IFACE.encodeFunctionData("transferFrom", [bot, BTC_USD, wbtcIn]).toLowerCase(),
      value: "0",
      output: u256(1n),
    },
    {
      path: "0,1",
      ok: true,
      kind: "call",
      sender: BTC_USD,
      target: WBTC,
      input: ERC20_IFACE.encodeFunctionData("transfer", [FX_TREASURY, wbtcIn]).toLowerCase(),
      value: "0",
      output: u256(1n),
    },
  ];
  const logs = [
    transferLog(0, WBTC, bot, BTC_USD, wbtcIn),
    transferLog(1, WBTC, BTC_USD, FX_TREASURY, wbtcIn),
    transferLog(2, BTC_USD, ZeroAddress, bot, btcUsdOut),
    fxMintLog(3, BTC_USD, WBTC, bot, bot, btcUsdOut),
  ];

  const disc = discoverFamilyEventEdges(frames, logs, { "0x3c173a4f": f.rule }, {});
  assert.equal(disc.length, 1);
  assert.equal(disc[0]!.poolAddress, BTC_USD);
  assert.equal(disc[0]!.tokenIn, WBTC);
  assert.equal(disc[0]!.tokenOut, BTC_USD);
  assert.equal(disc[0]!.amountPayerInRaw, String(wbtcIn));
  assert.equal(disc[0]!.amountReceivedOutRaw, String(btcUsdOut));
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);

  const sqlFrames = frames.map((fr) => ({
    ...fr,
    discoveryInput: ["0x3c173a4f", "0x23b872dd", "0xa9059cbb"].includes(fr.input.slice(0, 10)) ? fr.input : null,
    discoveryOutput: fr.input.slice(0, 10) === "0x3c173a4f" ? fr.output : null,
    input: fr.input.slice(0, 10),
  }));
  assert.equal(composeFamilyObservations([], sqlFrames, logs, { "0x3c173a4f": f.rule }, {}).length, 1);
});

test("0x3c173a4f f(x) v2 markets() identity check and BotVM exact-clear mint execution", async () => {
  const f = loadFxMintFamily();
  const activeMarketHex = FX_MINT_IFACE.encodeFunctionResult("markets", [
    FX_FTOKEN,
    FX_TREASURY,
    FX_MARKET,
    (1n << 256n) - 1n,
    4_874_481_832_299_444_679_919n,
  ]);
  const unsupportedMarketHex = FX_MINT_IFACE.encodeFunctionResult("markets", [
    ZeroAddress,
    ZeroAddress,
    ZeroAddress,
    0n,
    0n,
  ]);

  const makeReader = () =>
    async (reqs: readonly { readonly id: string; readonly to: string; readonly data: string }[]) =>
      reqs.map((r) => {
        const [queriedBase] = FX_MINT_IFACE.decodeFunctionData("markets", r.data);
        const isWbtc = String(queriedBase).toLowerCase() === WBTC;
        return {
          id: r.id,
          ok: true as const,
          source: SOURCE,
          completion: "returned" as const,
          data: isWbtc ? activeMarketHex : unsupportedMarketHex,
          provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
        };
      });

  const valid = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: "0x3c173a4f", poolAddress: BTC_USD, tokenIn: WBTC, tokenOut: BTC_USD },
    source: SOURCE,
    readRequests: makeReader(),
  });
  assert.equal(valid.matches.length, 1);
  assert.equal(valid.matches[0]!.direction, "fx-usd-mint");

  // Unsupported baseToken (mintCap == 0) must reject
  const invalidBase = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: "0x3c173a4f", poolAddress: BTC_USD, tokenIn: USDC, tokenOut: BTC_USD },
    source: SOURCE,
    readRequests: makeReader(),
  });
  assert.equal(invalidBase.matches.length, 0);

  // Wrong tokenOut (not $target) must reject
  const invalidOut = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: "0x3c173a4f", poolAddress: BTC_USD, tokenIn: WBTC, tokenOut: USDC },
    source: SOURCE,
    readRequests: makeReader(),
  });
  assert.equal(invalidOut.matches.length, 0);

  for (const recipient of [EXECUTOR, EXTERNAL_RECIPIENT] as const) {
    const amountIn = 1_000_000n;
    const mintedOut = 730_149_525_332_887_391_872n;
    const edge = { chainId: 1 as const, selector: "0x3c173a4f", poolAddress: BTC_USD, tokenIn: WBTC, tokenOut: BTC_USD };
    const issued = await issueSelectorCurrentSourceRoutes({
      catalog,
      definition: f.definition,
      edge,
      source: SOURCE,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      read: async (to, data) => {
        assert.equal(to.toLowerCase(), BTC_USD);
        const [queriedBase] = FX_MINT_IFACE.decodeFunctionData("markets", data);
        return String(queriedBase).toLowerCase() === WBTC ? activeMarketHex : unsupportedMarketHex;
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
    let allowance = 0n;
    let execOut = 0n;
    let extOut = 0n;
    const host = {
      nativeBalance: () => 0n,
      call(c: any): string {
        const tgt = c.target.toLowerCase();
        if (c.static && c.data.startsWith("0x70a08231")) {
          const who = ("0x" + c.data.slice(-40)).toLowerCase();
          if (tgt === WBTC) return u256(who === EXECUTOR ? execIn : 0n);
          if (tgt === BTC_USD) return u256(who === EXECUTOR ? execOut : who === EXTERNAL_RECIPIENT ? extOut : 0n);
        }
        if (c.static && tgt === WBTC && c.data.startsWith("0xdd62ed3e")) {
          return u256(allowance);
        }
        if (!c.static && tgt === WBTC && c.data.startsWith("0x095ea7b3")) {
          allowance = BigInt("0x" + c.data.slice(-64));
          return u256(1n);
        }
        assert(!c.static && tgt === BTC_USD && c.data.startsWith("0x3c173a4f"), `unexpected call ${tgt} ${c.data.slice(0, 10)}`);
        const [decBase, decAmt, decRec, decMin] = FX_MINT_IFACE.decodeFunctionData("mint", c.data);
        assert.equal(String(decBase).toLowerCase(), WBTC);
        assert.equal(decAmt, amountIn);
        assert.equal(String(decRec).toLowerCase(), recipient);
        assert.equal(decMin, 1n);
        assert(allowance >= amountIn, "allowance must cover amountIn before mint()");
        execIn -= amountIn;
        allowance -= amountIn;
        if (recipient === EXECUTOR) execOut += mintedOut;
        else extOut += mintedOut;
        return FX_MINT_IFACE.encodeFunctionResult("mint", [mintedOut]);
      },
    };
    inspectRuntime(leg.program, amountIn, host);
    assert.equal(execIn, 0n);
    assert.equal(allowance, 0n);
    assert.equal(recipient === EXECUTOR ? execOut : extOut, mintedOut);

    if (recipient === EXECUTOR) {
      assertRuntimeGuardRejects(() => {
        let bExecIn = amountIn;
        let bAllow = 0n;
        let bExecOut = 0n;
        inspectRuntime(leg.program, amountIn, {
          nativeBalance: () => 0n,
          call(c: any): string {
            const tgt = c.target.toLowerCase();
            if (c.static && c.data.startsWith("0x70a08231")) {
              const who = ("0x" + c.data.slice(-40)).toLowerCase();
              if (tgt === WBTC) return u256(who === EXECUTOR ? bExecIn : 0n);
              if (tgt === BTC_USD) return u256(who === EXECUTOR ? bExecOut : 0n);
            }
            if (c.static && tgt === WBTC && c.data.startsWith("0xdd62ed3e")) return u256(bAllow);
            if (!c.static && tgt === WBTC && c.data.startsWith("0x095ea7b3")) {
              bAllow = BigInt("0x" + c.data.slice(-64));
              return u256(1n);
            }
            bExecIn -= amountIn;
            bAllow -= amountIn;
            bExecOut += mintedOut - 1n;
            return FX_MINT_IFACE.encodeFunctionResult("mint", [mintedOut]);
          },
        });
      }, "equality");
    }
  }
});
