import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, ZeroAddress, keccak256, toBeHex } from "ethers";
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
const i256 = (v: bigint) => toBeHex(BigInt.asUintN(256, v), 32).toLowerCase();
const ABI = AbiCoder.defaultAbiCoder();

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ETH_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const BANCOR_V2_NETWORK = "0x2f9ec37d6ccfff1cab21733bdadede11c823ccb0";
const BANCOR_V2_REGISTRY = "0x52ae12abe5d8bd778bd5397f99ca900624cfadd4";

const SOURCE = { number: 26632786, generation: 26632786, hash: toBeHex(26632786, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);
const CALLER = addr(0xca11);
const EXTERNAL_RECIPIENT = addr(0x2222);

const TOK_A = addr(0xa001);
const TOK_B = addr(0xb002);
const TOK_C = addr(0xc003);
const TOK_D = addr(0xd004);
const ANCHOR_1 = addr(0xaa01);
const ANCHOR_2 = addr(0xaa02);
const CONV_1 = addr(0xcc01);
const POOL = addr(0x9001);
const AAVE_POOL = addr(0x8787);
const AWETH = addr(0x4d5f);

const ERC20_IFACE = new Interface([
  "function transfer(address,uint256) returns (bool)",
  "function transferFrom(address,address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
]);

async function loadFamily(hex: string) {
  const dirUrl = new URL(`../venues/selector-native/selector-${hex}-family/`, import.meta.url);
  const raw = JSON.parse(readFileSync(new URL(`selector-${hex}.json`, dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  const mod = rule.type === "familyModule" ? await import(new URL("discover.mjs", dirUrl).href) : undefined;
  return { definition, rule, discover: mod?.discover };
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

function makeOfflineRuntime() {
  return createStrictCentralAdapterRuntime({
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    provider: {
      call: async () => { throw new Error("no rpc"); },
      getCode: async () => { throw new Error("no rpc"); },
      getStorage: async () => { throw new Error("no rpc"); },
    },
    generationFence: { assertCurrent() {} },
  });
}

function makeReadRequests(handler: (to: string, data: string) => string | null) {
  return async (reqs: readonly { readonly id: string; readonly to: string; readonly data: string }[]) =>
    reqs.map((r) => {
      const data = handler(r.to.toLowerCase(), r.data.toLowerCase());
      if (data === null) {
        return {
          id: r.id,
          ok: true as const,
          source: SOURCE,
          completion: "reverted-as-declared" as const,
          data: "0x",
          provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
        };
      }
      return {
        id: r.id,
        ok: true as const,
        source: SOURCE,
        completion: "returned" as const,
        data,
        provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
      };
    });
}

function makeRead(handler: (to: string, data: string) => string | null) {
  return async (to: string, data: string) => {
    const out = handler(to.toLowerCase(), data.toLowerCase());
    if (out === null) throw Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION", data: "0x" });
    return out;
  };
}

function toSqlFrames(frames: readonly any[], selector: string) {
  const allowed = new Set([selector, "0x23b872dd", "0xa9059cbb", "0x095ea7b3"]);
  return frames.map((fr) => ({
    ...fr,
    discoveryInput: allowed.has(fr.input.slice(0, 10)) ? fr.input : null,
    discoveryOutput: fr.input.slice(0, 10) === selector ? fr.output : null,
    input: fr.input.slice(0, 10),
  }));
}

test("0xa64833a0 Curve LLAMMA / TwoCrypto-NG exchange(uint256,uint256,uint256,uint256,address)", async () => {
  const sel = "0xa64833a0";
  const f = await loadFamily("a64833a0");
  const iface = new Interface([
    "function exchange(uint256,uint256,uint256,uint256,address) returns (uint256)",
    "function coins(uint256) view returns (address)",
  ]);
  const amtIn = 1_000n * 10n ** 18n;
  const amtOut = 450n * 10n ** 15n;
  const frames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: CALLER, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: CALLER, target: POOL, input: iface.encodeFunctionData("exchange", [0, 1, amtIn, 1, CALLER]).toLowerCase(), value: "0", output: u256(amtOut) },
    { path: "0,0", ok: true, kind: "call", sender: POOL, target: TOK_A, input: ERC20_IFACE.encodeFunctionData("transferFrom", [CALLER, POOL, amtIn]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "0,1", ok: true, kind: "call", sender: POOL, target: TOK_B, input: ERC20_IFACE.encodeFunctionData("transfer", [CALLER, amtOut]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  // LLAMMA emits TokenExchange BEFORE transfers
  const logs = [
    {
      idx: 0,
      emitter: POOL,
      topics: ["0xb2e76ae99761dc136e598d4a629bb347eccb9532a5f8bbd72e18467c3c34cc98", wordAddr(CALLER)],
      data: ABI.encode(["uint256", "uint256", "uint256", "uint256"], [0, amtIn, 1, amtOut]).toLowerCase(),
    },
    transferLog(1, TOK_A, CALLER, POOL, amtIn),
    transferLog(2, TOK_B, POOL, CALLER, amtOut),
  ];

  const disc = discoverFamilyEventEdges(frames, logs, { [sel]: f.rule }, {});
  assert.equal(disc.length, 1);
  assert.equal(disc[0]!.tokenIn, TOK_A);
  assert.equal(disc[0]!.tokenOut, TOK_B);
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);
  assert.equal(composeFamilyObservations([], toSqlFrames(frames, sel), logs, { [sel]: f.rule }, {}).length, 1);

  const coinsSel = iface.getFunction("coins")!.selector.toLowerCase();
  const readFn = (_to: string, data: string) => {
    if (!data.startsWith(coinsSel)) return null;
    const idx = BigInt("0x" + data.slice(10));
    return idx === 0n ? iface.encodeFunctionResult("coins", [TOK_A]) : idx === 1n ? iface.encodeFunctionResult("coins", [TOK_B]) : null;
  };
  const idOk = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: TOK_A, tokenOut: TOK_B },
    source: SOURCE,
    readRequests: makeReadRequests(readFn),
  });
  assert.equal(idOk.matches.length, 1);
  const idBad = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: TOK_C, tokenOut: TOK_B },
    source: SOURCE,
    readRequests: makeReadRequests(readFn),
  });
  assert.equal(idBad.matches.length, 0);

  const issued = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: TOK_A, tokenOut: TOK_B },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    read: makeRead(readFn),
    readCode: async () => "0x6001",
  });
  assert.equal(issued.alternatives.length, 1, issued.issues.join("; "));
  const alt = issued.alternatives[0]!;
  const handle = alt.instance.routeHandles.find((h) => h.routeKey === alt.routeKey)!;
  const leg = buildFamilyRuntimeAmountLeg({
    family: catalog.forFamily(alt.instance.familyId),
    route: handle,
    source: SOURCE,
    runtime: makeOfflineRuntime(),
    executor: EXECUTOR,
    runtimeEvidence: [],
    actionOwnership: catalog,
    settlement: { kind: "direct-output", recipient: EXTERNAL_RECIPIENT },
  });
  assert(leg?.program);

  let balIn = amtIn, allow = 0n, balOutExt = 0n;
  inspectRuntime(leg.program, amtIn, {
    nativeBalance: () => 0n,
    call(c: any): string {
      const tgt = c.target.toLowerCase();
      if (c.static && tgt === POOL && c.data.startsWith(coinsSel)) return readFn(tgt, c.data.toLowerCase())!;
      if (c.static && c.data.startsWith("0x70a08231")) {
        const who = ("0x" + c.data.slice(-40)).toLowerCase();
        if (tgt === TOK_A) return u256(who === EXECUTOR ? balIn : 0n);
        if (tgt === TOK_B) return u256(who === EXTERNAL_RECIPIENT ? balOutExt : 0n);
      }
      if (c.static && tgt === TOK_A && c.data.startsWith("0xdd62ed3e")) return u256(allow);
      if (!c.static && tgt === TOK_A && c.data.startsWith("0x095ea7b3")) { allow = BigInt("0x" + c.data.slice(-64)); return u256(1n); }
      assert(!c.static && tgt === POOL && c.data.startsWith(sel));
      const [i, j, dx, minDy, rec] = iface.decodeFunctionData("exchange", c.data);
      assert.equal(i, 0n);
      assert.equal(j, 1n);
      assert.equal(dx, amtIn);
      assert(minDy >= 1n);
      assert.equal(String(rec).toLowerCase(), EXTERNAL_RECIPIENT);
      balIn -= amtIn;
      allow -= amtIn;
      balOutExt += amtOut;
      return u256(amtOut);
    },
  });
  assert.equal(balIn, 0n);
  assert.equal(allow, 0n);
  assert.equal(balOutExt, amtOut);
});

test("0x3eece7db Maverick V2 Pool prepaid push swap", async () => {
  const sel = "0x3eece7db";
  const f = await loadFamily("3eece7db");
  const iface = new Interface([
    "function swap(address,(uint256,bool,bool,int32),bytes) returns (uint256,uint256)",
    "function tokenA() view returns (address)",
    "function tokenB() view returns (address)",
  ]);
  const amtIn = 500_000_000n;
  const amtOut = 499_500_000n;
  const swapTopic = "0x103ed084e94a44c8f5f6ba8e3011507c41063177e29949083c439777d8d63f60";
  const frames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: CALLER, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: CALLER, target: TOK_A, input: ERC20_IFACE.encodeFunctionData("transfer", [POOL, amtIn]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "1", ok: true, kind: "call", sender: CALLER, target: POOL, input: iface.encodeFunctionData("swap", [CALLER, [amtIn, true, false, 2147483647], "0x"]).toLowerCase(), value: "0", output: ABI.encode(["uint256", "uint256"], [amtIn, amtOut]).toLowerCase() },
    { path: "1,0", ok: true, kind: "call", sender: POOL, target: TOK_B, input: ERC20_IFACE.encodeFunctionData("transfer", [CALLER, amtOut]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const logs = [
    transferLog(0, TOK_A, CALLER, POOL, amtIn),
    transferLog(1, TOK_B, POOL, CALLER, amtOut),
    {
      idx: 2,
      emitter: POOL,
      topics: [swapTopic],
      data: ABI.encode(["address", "address", "uint256", "bool", "bool", "int32", "uint256", "uint256"], [CALLER, CALLER, amtIn, true, false, 2147483647, amtIn, amtOut]).toLowerCase(),
    },
  ];

  const disc = discoverFamilyEventEdges(frames, logs, { [sel]: f.rule }, {});
  assert.equal(disc.length, 1);
  assert.equal(disc[0]!.tokenIn, TOK_A);
  assert.equal(disc[0]!.tokenOut, TOK_B);
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);

  const tokASel = iface.getFunction("tokenA")!.selector.toLowerCase();
  const tokBSel = iface.getFunction("tokenB")!.selector.toLowerCase();
  const readFn = (_to: string, data: string) =>
    data.startsWith(tokASel) ? iface.encodeFunctionResult("tokenA", [TOK_A]) : data.startsWith(tokBSel) ? iface.encodeFunctionResult("tokenB", [TOK_B]) : null;
  const idOk = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: TOK_A, tokenOut: TOK_B },
    source: SOURCE,
    readRequests: makeReadRequests(readFn),
  });
  assert.equal(idOk.matches.length, 1);
  assert.equal(idOk.matches[0]!.direction, "token-a-to-b");

  const issued = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: TOK_A, tokenOut: TOK_B },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    read: makeRead(readFn),
    readCode: async () => "0x6001",
  });
  assert.equal(issued.alternatives.length, 2);
  const alt = issued.alternatives[0]!;
  const handle = alt.instance.routeHandles.find((h) => h.routeKey === alt.routeKey)!;
  const leg = buildFamilyRuntimeAmountLeg({
    family: catalog.forFamily(alt.instance.familyId),
    route: handle,
    source: SOURCE,
    runtime: makeOfflineRuntime(),
    executor: EXECUTOR,
    runtimeEvidence: [],
    actionOwnership: catalog,
  });
  assert(leg?.program);

  let balIn = amtIn, balOut = 0n, pushed = 0n;
  inspectRuntime(leg.program, amtIn, {
    nativeBalance: () => 0n,
    call(c: any): string {
      const tgt = c.target.toLowerCase();
      if (c.static && tgt === POOL) return readFn(tgt, c.data.toLowerCase())!;
      if (c.static && c.data.startsWith("0x70a08231")) {
        const who = ("0x" + c.data.slice(-40)).toLowerCase();
        if (tgt === TOK_A) return u256(who === EXECUTOR ? balIn : 0n);
        if (tgt === TOK_B) return u256(who === EXECUTOR ? balOut : 0n);
      }
      if (!c.static && tgt === TOK_A && c.data.startsWith("0xa9059cbb")) {
        const [to, amt] = ERC20_IFACE.decodeFunctionData("transfer", c.data);
        assert.equal(String(to).toLowerCase(), POOL);
        assert.equal(amt, amtIn);
        balIn -= amtIn;
        pushed += amtIn;
        return u256(1n);
      }
      assert(!c.static && tgt === POOL && c.data.startsWith(sel) && pushed === amtIn);
      balOut += amtOut;
      return ABI.encode(["uint256", "uint256"], [amtIn, amtOut]);
    },
  });
  assert.equal(balIn, 0n);
  assert.equal(balOut, amtOut);
});

test("0xd3a4acd3 Bancor V3 tradeBySourceAmount ERC20 + native ETH", async () => {
  const sel = "0xd3a4acd3";
  const f = await loadFamily("d3a4acd3");
  const iface = new Interface([
    "function tradeBySourceAmount(address,address,uint256,uint256,uint256,address) payable returns (uint256)",
    "function version() view returns (uint16)",
  ]);
  const amtIn = 100n * 10n ** 18n;
  const amtOut = 200n * 10n ** 18n;
  const tradedTopic = "0x5c02c2bb2d1d082317eb23916ca27b3e7c294398b60061a2ad54f1c3c018c318";
  const frames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: CALLER, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: CALLER, target: POOL, input: iface.encodeFunctionData("tradeBySourceAmount", [TOK_A, TOK_B, amtIn, 1, 9999999999, CALLER]).toLowerCase(), value: "0", output: u256(amtOut) },
    { path: "0,0", ok: true, kind: "call", sender: POOL, target: TOK_A, input: ERC20_IFACE.encodeFunctionData("transferFrom", [CALLER, CONV_1, amtIn]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "0,1", ok: true, kind: "call", sender: CONV_1, target: TOK_B, input: ERC20_IFACE.encodeFunctionData("transfer", [CALLER, amtOut]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const logs = [
    {
      idx: 0,
      emitter: POOL,
      topics: [tradedTopic, wordAddr(CALLER), wordAddr(TOK_A), wordAddr(TOK_B)],
      data: ABI.encode(["uint256", "uint256", "uint256", "uint256", "uint256", "address"], [amtIn, amtOut, 0, 0, 0, CALLER]).toLowerCase(),
    },
    transferLog(1, TOK_A, CALLER, CONV_1, amtIn),
    transferLog(2, TOK_B, CONV_1, CALLER, amtOut),
  ];
  const disc = discoverFamilyEventEdges(frames, logs, { [sel]: f.rule }, {});
  assert.equal(disc.length, 1);
  assert.equal(disc[0]!.tokenIn, TOK_A);
  assert.equal(disc[0]!.tokenOut, TOK_B);
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);

  const colIface = new Interface(["function collectionByPool(address) view returns (address)"]);
  const colSel = colIface.getFunction("collectionByPool")!.selector.toLowerCase();
  const readFn = (_to: string, data: string) =>
    data.startsWith(colSel) ? colIface.encodeFunctionResult("collectionByPool", ["0xde1b3ccfc45e3f5bff7f43516f2cd43364d883e4"]) : null;
  const idOk = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: ZeroAddress, tokenOut: TOK_B },
    source: SOURCE,
    readRequests: makeReadRequests(readFn),
  });
  assert.equal(idOk.matches.length, 1);

  const issued = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: ZeroAddress, tokenOut: TOK_B },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    read: makeRead(readFn),
    readCode: async () => "0x6001",
  });
  assert.equal(issued.alternatives.length, 1);
  const alt = issued.alternatives[0]!;
  const leg = buildFamilyRuntimeAmountLeg({
    family: catalog.forFamily(alt.instance.familyId),
    route: alt.instance.routeHandles.find((h) => h.routeKey === alt.routeKey)!,
    source: SOURCE,
    runtime: makeOfflineRuntime(),
    executor: EXECUTOR,
    runtimeEvidence: [],
    actionOwnership: catalog,
  });
  assert(leg?.program);
  let ethBal = amtIn, balOut = 0n;
  inspectRuntime(leg.program, amtIn, {
    nativeBalance: () => ethBal,
    call(c: any): string {
      const tgt = c.target.toLowerCase();
      if (c.static && tgt === TOK_B && c.data.startsWith("0x70a08231")) return u256(balOut);
      assert(!c.static && tgt === POOL && c.data.startsWith(sel));
      assert.equal(c.value, amtIn);
      const [src, dst] = iface.decodeFunctionData("tradeBySourceAmount", c.data);
      assert.equal(String(src).toLowerCase(), ETH_SENTINEL);
      assert.equal(String(dst).toLowerCase(), TOK_B);
      ethBal -= amtIn;
      balOut += amtOut;
      return u256(amtOut);
    },
  });
  assert.equal(ethBal, 0n);
  assert.equal(balOut, amtOut);
});

test("0x394747c5 Curve CryptoSwap 5-arg exchange with use_eth", async () => {
  const sel = "0x394747c5";
  const f = await loadFamily("394747c5");
  const iface = new Interface([
    "function exchange(uint256,uint256,uint256,uint256,bool) payable returns (uint256)",
    "function coins(uint256) view returns (address)",
  ]);
  const amtIn = 10n ** 18n;
  const amtOut = 3_000n * 10n ** 6n;
  const frames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: CALLER, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: CALLER, target: POOL, input: iface.encodeFunctionData("exchange", [0, 1, amtIn, 1, true]).toLowerCase(), value: String(amtIn), output: u256(amtOut) },
    { path: "0,0", ok: true, kind: "call", sender: POOL, target: TOK_B, input: ERC20_IFACE.encodeFunctionData("transfer", [CALLER, amtOut]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const logs = [
    transferLog(0, TOK_B, POOL, CALLER, amtOut),
    {
      idx: 1,
      emitter: POOL,
      topics: ["0xb2e76ae99761dc136e598d4a629bb347eccb9532a5f8bbd72e18467c3c34cc98", wordAddr(CALLER)],
      data: ABI.encode(["uint256", "uint256", "uint256", "uint256"], [0, amtIn, 1, amtOut]).toLowerCase(),
    },
  ];
  const disc = discoverFamilyEventEdges(frames, logs, { [sel]: f.rule }, {});
  assert.equal(disc.length, 1);
  assert.equal(disc[0]!.tokenIn, ZeroAddress);
  assert.equal(disc[0]!.tokenOut, TOK_B);
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);

  const coinsSel = iface.getFunction("coins")!.selector.toLowerCase();
  const readFn = (_to: string, data: string) => {
    if (!data.startsWith(coinsSel)) return null;
    const idx = BigInt("0x" + data.slice(10));
    return idx === 0n ? iface.encodeFunctionResult("coins", [WETH]) : idx === 1n ? iface.encodeFunctionResult("coins", [TOK_B]) : null;
  };
  const idOk = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: ZeroAddress, tokenOut: TOK_B },
    source: SOURCE,
    readRequests: makeReadRequests(readFn),
  });
  assert.equal(idOk.matches.length, 1);
});

test("0x474cf53d Aave V3 WrappedTokenGatewayV3 depositETH (rebasing aWETH mint + underlying guard)", async () => {
  const sel = "0x474cf53d";
  const f = await loadFamily("474cf53d");
  const iface = new Interface([
    "function depositETH(address,address,uint16) payable",
    "function getWETHAddress() view returns (address)",
    "function UNDERLYING_ASSET_ADDRESS() view returns (address)",
  ]);
  const amtIn = 55_000_000_000_000_000n;
  const accrued = 305_100_906_763_864n;
  const grossMint = amtIn + accrued;
  const frames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: CALLER, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: CALLER, target: POOL, input: iface.encodeFunctionData("depositETH", [AAVE_POOL, CALLER, 0]).toLowerCase(), value: String(amtIn), output: "0x" },
    { path: "0,0", ok: true, kind: "call", sender: POOL, target: WETH, input: "0xd0e30db0", value: String(amtIn), output: "0x" },
    { path: "0,1", ok: true, kind: "call", sender: POOL, target: AAVE_POOL, input: "0xe8eda9df", value: "0", output: "0x" },
    { path: "0,1,0", ok: true, kind: "call", sender: AAVE_POOL, target: AWETH, input: "0xb3f1c93d", value: "0", output: "0x" },
  ];
  const logs = [
    transferLog(0, AWETH, ZeroAddress, CALLER, grossMint),
    {
      idx: 1,
      emitter: AWETH,
      topics: ["0x458f5fa412d0f69b08dd84872b0215675cc67bc1d5b6fd93300a1c3878b86196", wordAddr(POOL), wordAddr(CALLER)],
      data: ABI.encode(["uint256", "uint256", "uint256"], [grossMint, accrued, 10n ** 27n]).toLowerCase(),
    },
    {
      idx: 2,
      emitter: AAVE_POOL,
      topics: ["0x2b627736bca15cd5381dcf80b0bf11fd197d01a037c52b927a881a10fb73ba61", wordAddr(WETH), wordAddr(CALLER), u256(0n)],
      data: ABI.encode(["address", "uint256"], [POOL, amtIn]).toLowerCase(),
    },
  ];
  const disc = discoverFamilyEventEdges(frames, logs, { [sel]: f.rule }, { [sel]: f.discover });
  assert.equal(disc.length, 1);
  assert.equal(disc[0]!.tokenIn, ZeroAddress);
  assert.equal(disc[0]!.tokenOut, AWETH);
  assert.equal(disc[0]!.amountReceivedOutRaw, String(amtIn));
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);

  const getWethSel = iface.getFunction("getWETHAddress")!.selector.toLowerCase();
  const underlyingSel = iface.getFunction("UNDERLYING_ASSET_ADDRESS")!.selector.toLowerCase();
  const readFn = (_to: string, data: string) => data.startsWith(getWethSel) ? iface.encodeFunctionResult("getWETHAddress", [WETH]) : null;
  const idOk = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: ZeroAddress, tokenOut: AWETH },
    source: SOURCE,
    readRequests: makeReadRequests(readFn),
  });
  assert.equal(idOk.matches.length, 1);

  const issued = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: ZeroAddress, tokenOut: AWETH },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    read: makeRead(readFn),
    readCode: async () => "0x6001",
  });
  assert.equal(issued.alternatives.length, 1);
  const alt = issued.alternatives[0]!;
  const leg = buildFamilyRuntimeAmountLeg({
    family: catalog.forFamily(alt.instance.familyId),
    route: alt.instance.routeHandles.find((h) => h.routeKey === alt.routeKey)!,
    source: SOURCE,
    runtime: makeOfflineRuntime(),
    executor: EXECUTOR,
    runtimeEvidence: [],
    actionOwnership: catalog,
  });
  assert(leg?.program);

  let ethBal = amtIn, aBal = 0n;
  inspectRuntime(leg.program, amtIn, {
    nativeBalance: () => ethBal,
    call(c: any): string {
      const tgt = c.target.toLowerCase();
      if (c.static && tgt === AWETH && c.data.startsWith(underlyingSel)) return iface.encodeFunctionResult("UNDERLYING_ASSET_ADDRESS", [WETH]);
      if (c.static && tgt === AWETH && c.data.startsWith("0x70a08231")) return u256(aBal);
      assert(!c.static && tgt === POOL && c.data.startsWith(sel) && c.value === amtIn);
      ethBal -= amtIn;
      aBal += amtIn;
      return "0x";
    },
  });
  assert.equal(ethBal, 0n);
  assert.equal(aBal, amtIn);

  // Guard rejects non-WETH aToken
  assertRuntimeGuardRejects(() => {
    inspectRuntime(leg.program, amtIn, {
      nativeBalance: () => amtIn,
      call(c: any): string {
        const tgt = c.target.toLowerCase();
        if (c.static && tgt === AWETH && c.data.startsWith(underlyingSel)) return iface.encodeFunctionResult("UNDERLYING_ASSET_ADDRESS", [TOK_A]);
        if (c.static && tgt === AWETH && c.data.startsWith("0x70a08231")) return u256(0n);
        return "0x";
      },
    });
  }, "equality");
});

test("0x769f8e5d Pendle SY redeem (burnFromInternal=false accepted, burnFromInternal=true rejected)", async () => {
  const sel = "0x769f8e5d";
  const f = await loadFamily("769f8e5d");
  const iface = new Interface([
    "function redeem(address,uint256,address,uint256,bool) returns (uint256)",
    "function isValidTokenOut(address) view returns (bool)",
  ]);
  const amtIn = 500n * 10n ** 18n;
  const amtOut = 550n * 10n ** 18n;
  const redeemTopic = "0xaee47cdf925cf525fdae94f9777ee5a06cac37e1c41220d0a8a89ed154f62d1c";
  const buildTx = (burnFromInternal: boolean) => {
    const frames = [
      { path: "", ok: true, kind: "call", sender: ORIGIN, target: CALLER, input: "0x12345678", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: CALLER, target: POOL, input: iface.encodeFunctionData("redeem", [CALLER, amtIn, TOK_B, 1, burnFromInternal]).toLowerCase(), value: "0", output: u256(amtOut) },
      { path: "0,0", ok: true, kind: "call", sender: POOL, target: TOK_B, input: ERC20_IFACE.encodeFunctionData("transfer", [CALLER, amtOut]).toLowerCase(), value: "0", output: u256(1n) },
    ];
    const logs = [
      transferLog(0, POOL, burnFromInternal ? POOL : CALLER, ZeroAddress, amtIn),
      transferLog(1, TOK_B, POOL, CALLER, amtOut),
      { idx: 2, emitter: POOL, topics: [redeemTopic, wordAddr(CALLER), wordAddr(CALLER), wordAddr(TOK_B)], data: ABI.encode(["uint256", "uint256"], [amtIn, amtOut]).toLowerCase() },
    ];
    return { frames, logs };
  };

  const direct = buildTx(false);
  const discOk = discoverFamilyEventEdges(direct.frames, direct.logs, { [sel]: f.rule }, {});
  assert.equal(discOk.length, 1);
  assert.equal(discOk[0]!.tokenIn, POOL);
  assert.equal(discOk[0]!.tokenOut, TOK_B);
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(discOk[0]!, createPhysicalTxContext(direct.frames, direct.logs)), null);

  const internal = buildTx(true);
  assert.equal(discoverFamilyEventEdges(internal.frames, internal.logs, { [sel]: f.rule }, {}).length, 0);

  const validSel = iface.getFunction("isValidTokenOut")!.selector.toLowerCase();
  const readFn = (_to: string, data: string) =>
    data.startsWith(validSel) ? iface.encodeFunctionResult("isValidTokenOut", [data.endsWith(TOK_B.slice(2))]) : null;
  const idOk = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: POOL, tokenOut: TOK_B },
    source: SOURCE,
    readRequests: makeReadRequests(readFn),
  });
  assert.equal(idOk.matches.length, 1);
  const idBad = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: POOL, tokenOut: TOK_C },
    source: SOURCE,
    readRequests: makeReadRequests(readFn),
  });
  assert.equal(idBad.matches.length, 0);
});

test("0x20e8c565 Pendle SY deposit (ERC20 + native ETH)", async () => {
  const sel = "0x20e8c565";
  const f = await loadFamily("20e8c565");
  const iface = new Interface([
    "function deposit(address,address,uint256,uint256) payable returns (uint256)",
    "function isValidTokenIn(address) view returns (bool)",
  ]);
  const amtIn = 300n * 10n ** 18n;
  const amtOut = 270n * 10n ** 18n;
  const depTopic = "0x5fe47ed6d4225326d3303476197d782ded5a4e9c14f479dc9ec4992af4e85d59";
  const frames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: CALLER, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: CALLER, target: POOL, input: iface.encodeFunctionData("deposit", [CALLER, TOK_A, amtIn, 1]).toLowerCase(), value: "0", output: u256(amtOut) },
    { path: "0,0", ok: true, kind: "call", sender: POOL, target: TOK_A, input: ERC20_IFACE.encodeFunctionData("transferFrom", [CALLER, POOL, amtIn]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const logs = [
    transferLog(0, TOK_A, CALLER, POOL, amtIn),
    transferLog(1, POOL, ZeroAddress, CALLER, amtOut),
    { idx: 2, emitter: POOL, topics: [depTopic, wordAddr(CALLER), wordAddr(CALLER), wordAddr(TOK_A)], data: ABI.encode(["uint256", "uint256"], [amtIn, amtOut]).toLowerCase() },
  ];
  const disc = discoverFamilyEventEdges(frames, logs, { [sel]: f.rule }, {});
  assert.equal(disc.length, 1);
  assert.equal(disc[0]!.tokenIn, TOK_A);
  assert.equal(disc[0]!.tokenOut, POOL);
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);

  const validSel = iface.getFunction("isValidTokenIn")!.selector.toLowerCase();
  const readFn = (_to: string, data: string) =>
    data.startsWith(validSel) ? iface.encodeFunctionResult("isValidTokenIn", [true]) : null;
  const issued = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: TOK_A, tokenOut: POOL },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    read: makeRead(readFn),
    readCode: async () => "0x6001",
  });
  assert.equal(issued.alternatives.length, 1, issued.issues.join("; "));
  const alt = issued.alternatives[0]!;
  const leg = buildFamilyRuntimeAmountLeg({
    family: catalog.forFamily(alt.instance.familyId),
    route: alt.instance.routeHandles.find((h) => h.routeKey === alt.routeKey)!,
    source: SOURCE,
    runtime: makeOfflineRuntime(),
    executor: EXECUTOR,
    runtimeEvidence: [],
    actionOwnership: catalog,
  });
  assert(leg?.program);
  let balIn = amtIn, allow = 0n, balOut = 0n;
  inspectRuntime(leg.program, amtIn, {
    nativeBalance: () => 0n,
    call(c: any): string {
      const tgt = c.target.toLowerCase();
      if (c.static && c.data.startsWith("0x70a08231")) {
        if (tgt === TOK_A) return u256(balIn);
        if (tgt === POOL) return u256(balOut);
      }
      if (c.static && tgt === TOK_A && c.data.startsWith("0xdd62ed3e")) return u256(allow);
      if (!c.static && tgt === TOK_A && c.data.startsWith("0x095ea7b3")) { allow = BigInt("0x" + c.data.slice(-64)); return u256(1n); }
      assert(!c.static && tgt === POOL && c.data.startsWith(sel));
      balIn -= amtIn;
      allow -= amtIn;
      balOut += amtOut;
      return u256(amtOut);
    },
  });
  assert.equal(balIn, 0n);
  assert.equal(balOut, amtOut);
});

test("0x29910b11 Pendle Market V3 swapExactPtForSy (prepaid push + expiry identity gate)", async () => {
  const sel = "0x29910b11";
  const f = await loadFamily("29910b11");
  const iface = new Interface([
    "function swapExactPtForSy(address,uint256,bytes) returns (uint256,uint256)",
    "function readTokens() view returns (address,address,address)",
    "function isExpired() view returns (bool)",
  ]);
  const amtIn = 1_618_800n;
  const amtOut = 1_351_981n;
  const swapTopic = "0x829000a5bc6a12d46e30cdcecd7c56b1efd88f6d7d059da6734a04f3764557c4";
  const frames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: CALLER, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: CALLER, target: TOK_A, input: ERC20_IFACE.encodeFunctionData("transfer", [POOL, amtIn]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "1", ok: true, kind: "call", sender: CALLER, target: POOL, input: iface.encodeFunctionData("swapExactPtForSy", [CALLER, amtIn, "0x"]).toLowerCase(), value: "0", output: ABI.encode(["uint256", "uint256"], [amtOut, 40n]).toLowerCase() },
    { path: "1,0", ok: true, kind: "call", sender: POOL, target: TOK_B, input: ERC20_IFACE.encodeFunctionData("transfer", [CALLER, amtOut]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const logs = [
    transferLog(0, TOK_A, CALLER, POOL, amtIn),
    transferLog(1, TOK_B, POOL, CALLER, amtOut),
    {
      idx: 2,
      emitter: POOL,
      topics: [swapTopic, wordAddr(CALLER), wordAddr(CALLER)],
      data: ("0x" + i256(-amtIn).slice(2) + u256(amtOut).slice(2) + u256(40n).slice(2) + u256(31n).slice(2)).toLowerCase(),
    },
  ];
  const disc = discoverFamilyEventEdges(frames, logs, { [sel]: f.rule }, {});
  assert.equal(disc.length, 1);
  assert.equal(disc[0]!.tokenIn, TOK_A);
  assert.equal(disc[0]!.tokenOut, TOK_B);
  assert.equal(disc[0]!.amountPayerInRaw, String(amtIn));
  assert.equal(disc[0]!.amountReceivedOutRaw, String(amtOut));
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);

  // Callback flash-swap path (SY sent out first, then PT minted directly to Market with tiny rounding surplus >= exactPtIn)
  const cbInMinted = amtIn + 1793n;
  const cbFrames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: CALLER, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: CALLER, target: POOL, input: iface.encodeFunctionData("swapExactPtForSy", [EXTERNAL_RECIPIENT, amtIn, "0x1234"]).toLowerCase(), value: "0", output: ABI.encode(["uint256", "uint256"], [amtOut, 40n]).toLowerCase() },
    { path: "0,0", ok: true, kind: "call", sender: POOL, target: TOK_B, input: ERC20_IFACE.encodeFunctionData("transfer", [EXTERNAL_RECIPIENT, amtOut]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "0,1", ok: true, kind: "call", sender: POOL, target: CALLER, input: "0xdeadbeef", value: "0", output: "0x" },
    { path: "0,1,0", ok: true, kind: "call", sender: CALLER, target: TOK_A, input: "0x40c10f19", value: "0", output: "0x" },
  ];
  const cbLogs = [
    transferLog(0, TOK_B, POOL, EXTERNAL_RECIPIENT, amtOut),
    transferLog(1, TOK_A, ZeroAddress, POOL, cbInMinted),
    {
      idx: 2,
      emitter: POOL,
      topics: [swapTopic, wordAddr(CALLER), wordAddr(EXTERNAL_RECIPIENT)],
      data: ("0x" + i256(-amtIn).slice(2) + u256(amtOut).slice(2) + u256(40n).slice(2) + u256(31n).slice(2)).toLowerCase(),
    },
  ];
  const cbDisc = discoverFamilyEventEdges(cbFrames, cbLogs, { [sel]: f.rule }, {});
  assert.equal(cbDisc.length, 1);
  assert.equal(cbDisc[0]!.tokenIn, TOK_A);
  assert.equal(cbDisc[0]!.tokenOut, TOK_B);
  assert.equal(cbDisc[0]!.amountVenueInRaw, String(cbInMinted));
  assert.equal(cbDisc[0]!.amountReceivedOutRaw, String(amtOut));
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(cbDisc[0]!, createPhysicalTxContext(cbFrames, cbLogs)), null);

  const readTokSel = iface.getFunction("readTokens")!.selector.toLowerCase();
  const expSel = iface.getFunction("isExpired")!.selector.toLowerCase();
  const makeReader = (expired: boolean) => (_to: string, data: string) =>
    data.startsWith(readTokSel)
      ? iface.encodeFunctionResult("readTokens", [TOK_B, TOK_A, TOK_C])
      : data.startsWith(expSel)
        ? iface.encodeFunctionResult("isExpired", [expired])
        : null;
  const idActive = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: TOK_A, tokenOut: TOK_B },
    source: SOURCE,
    readRequests: makeReadRequests(makeReader(false)),
  });
  assert.equal(idActive.matches.length, 1);
  const idExpired = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: sel, poolAddress: POOL, tokenIn: TOK_A, tokenOut: TOK_B },
    source: SOURCE,
    readRequests: makeReadRequests(makeReader(true)),
  });
  assert.equal(idExpired.matches.length, 0);
});

test("0xb77d239b Bancor V2 convertByPath (1-hop & 2-hop poolId/hookData + tampered preimage rejection)", async () => {
  const sel = "0xb77d239b";
  const f = await loadFamily("b77d239b");
  const iface = new Interface([
    "function convertByPath(address[],uint256,uint256,address,address,uint256) payable returns (uint256)",
    "function registry() view returns (address)",
  ]);
  const convTopic = "0x7154b38b5dd31bb3122436a96d4e09aba5b323ae1fd580025fab55074334c095";
  const amtIn = 55_890_699n;
  const midAmt = 302_705_358_488_621_462_298n;
  const amtOut = 13_931_000_098_858_289_925n;

  // Test 2-hop (5-address path)
  const path5 = [TOK_A, ANCHOR_1, TOK_B, ANCHOR_2, TOK_C];
  const frames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: CALLER, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: CALLER, target: BANCOR_V2_NETWORK, input: iface.encodeFunctionData("convertByPath", [path5, amtIn, 1, CALLER, ZeroAddress, 0]).toLowerCase(), value: "0", output: u256(amtOut) },
    { path: "0,0", ok: true, kind: "call", sender: BANCOR_V2_NETWORK, target: TOK_A, input: ERC20_IFACE.encodeFunctionData("transferFrom", [CALLER, CONV_1, amtIn]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "0,1", ok: true, kind: "call", sender: CONV_1, target: TOK_C, input: ERC20_IFACE.encodeFunctionData("transfer", [CALLER, amtOut]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const logs = [
    transferLog(0, TOK_A, CALLER, CONV_1, amtIn),
    { idx: 1, emitter: BANCOR_V2_NETWORK, topics: [convTopic, wordAddr(ANCHOR_1), wordAddr(TOK_A), wordAddr(TOK_B)], data: ABI.encode(["uint256", "uint256", "address"], [amtIn, midAmt, CALLER]).toLowerCase() },
    transferLog(2, TOK_C, CONV_1, CALLER, amtOut),
    { idx: 3, emitter: BANCOR_V2_NETWORK, topics: [convTopic, wordAddr(ANCHOR_2), wordAddr(TOK_B), wordAddr(TOK_C)], data: ABI.encode(["uint256", "uint256", "address"], [midAmt, amtOut, CALLER]).toLowerCase() },
  ];
  const disc = discoverFamilyEventEdges(frames, logs, { [sel]: f.rule }, { [sel]: f.discover });
  assert.equal(disc.length, 1);
  assert.equal(disc[0]!.evidence, "bancor-v2-convert-2hop");
  assert.equal(disc[0]!.hookData.length, 322);
  assert.equal(disc[0]!.poolId, keccak256(disc[0]!.hookData).toLowerCase());
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);

  const regSel = iface.getFunction("registry")!.selector.toLowerCase();
  const readFn = (_to: string, data: string) => data.startsWith(regSel) ? iface.encodeFunctionResult("registry", [BANCOR_V2_REGISTRY]) : null;
  const issued = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f.definition,
    edge: {
      chainId: 1,
      selector: sel,
      poolAddress: BANCOR_V2_NETWORK,
      poolId: disc[0]!.poolId,
      tokenIn: TOK_A,
      tokenOut: TOK_C,
      hookData: disc[0]!.hookData,
    },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    read: async (to, data) => readFn(to.toLowerCase(), data.toLowerCase())!,
    readCode: async () => "0x6001",
  });
  // Exactly 1 of the 2 programs (2hop) matches 322-char hookData!
  assert.equal(issued.alternatives.length, 1, issued.issues.join("; "));
  const alt = issued.alternatives[0]!;
  const leg = buildFamilyRuntimeAmountLeg({
    family: catalog.forFamily(alt.instance.familyId),
    route: alt.instance.routeHandles.find((h) => h.routeKey === alt.routeKey)!,
    source: SOURCE,
    runtime: makeOfflineRuntime(),
    executor: EXECUTOR,
    runtimeEvidence: [],
    actionOwnership: catalog,
  });
  assert(leg?.program);
  let balIn = amtIn, allow = 0n, balOut = 0n;
  inspectRuntime(leg.program, amtIn, {
    nativeBalance: () => 0n,
    call(c: any): string {
      const tgt = c.target.toLowerCase();
      if (c.static && c.data.startsWith("0x70a08231")) return u256(tgt === TOK_A ? balIn : balOut);
      if (c.static && tgt === TOK_A && c.data.startsWith("0xdd62ed3e")) return u256(allow);
      if (!c.static && tgt === TOK_A && c.data.startsWith("0x095ea7b3")) { allow = BigInt("0x" + c.data.slice(-64)); return u256(1n); }
      assert(!c.static && tgt === BANCOR_V2_NETWORK && c.data.startsWith(sel));
      const [decPath, decAmt, , decBenef] = iface.decodeFunctionData("convertByPath", c.data);
      assert.deepEqual(Array.from(decPath).map((x) => String(x).toLowerCase()), path5);
      assert.equal(decAmt, amtIn);
      assert.equal(String(decBenef).toLowerCase(), EXECUTOR);
      balIn -= amtIn;
      allow -= amtIn;
      balOut += amtOut;
      return u256(amtOut);
    },
  });
  assert.equal(balIn, 0n);
  assert.equal(balOut, amtOut);

  // Tampered hookData fails poolId hash verification
  const tampered = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f.definition,
    edge: {
      chainId: 1,
      selector: sel,
      poolAddress: BANCOR_V2_NETWORK,
      poolId: toBeHex(12345, 32),
      tokenIn: TOK_A,
      tokenOut: TOK_C,
      hookData: disc[0]!.hookData,
    },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    read: async (to, data) => readFn(to.toLowerCase(), data.toLowerCase())!,
    readCode: async () => "0x6001",
  });
  assert.equal(tampered.alternatives.length, 0);
});

test("0xf45346dc Upshift Multi-Asset Vault deposit (Deposit event before transfers + lpTokenAddress identity + BotVM)", async () => {
  const sel = "0xf45346dc";
  const f = await loadFamily("f45346dc");
  const iface = new Interface([
    "function deposit(address,uint256,address) returns (uint256)",
    "function lpTokenAddress() view returns (address)",
  ]);
  const depTopic = "0xc436f473cd90c9b4dd731856a14b80f713d384a1688a506d4230140c5b36d5cd";
  const amtIn = 1_000_308_095n;
  const amtOut = 944_150_966n;
  const frames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: CALLER, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: CALLER, target: POOL, input: iface.encodeFunctionData("deposit", [TOK_A, amtIn, EXTERNAL_RECIPIENT]).toLowerCase(), value: "0", output: u256(amtOut) },
    { path: "0,0", ok: true, kind: "call", sender: POOL, target: TOK_A, input: ERC20_IFACE.encodeFunctionData("transferFrom", [CALLER, POOL, amtIn]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "0,1", ok: true, kind: "call", sender: POOL, target: TOK_B, input: "0x40c10f19", value: "0", output: "0x" },
  ];
  const logs = [
    {
      idx: 0,
      emitter: POOL,
      topics: [depTopic, wordAddr(CALLER), wordAddr(EXTERNAL_RECIPIENT)],
      data: ABI.encode(["address", "uint256", "uint256"], [TOK_A, amtIn, amtOut]).toLowerCase(),
    },
    transferLog(1, TOK_A, CALLER, POOL, amtIn),
    transferLog(2, TOK_B, ZeroAddress, EXTERNAL_RECIPIENT, amtOut),
  ];
  const disc = discoverFamilyEventEdges(frames, logs, { [sel]: f.rule }, {});
  assert.equal(disc.length, 1);
  assert.equal(disc[0]!.tokenIn, TOK_A);
  assert.equal(disc[0]!.tokenOut, TOK_B);
  assert.equal(disc[0]!.amountPayerInRaw, String(amtIn));
  assert.equal(disc[0]!.amountReceivedOutRaw, String(amtOut));
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);

  const lpSel = iface.getFunction("lpTokenAddress")!.selector.toLowerCase();
  const readFn = (_to: string, data: string) => data.startsWith(lpSel) ? iface.encodeFunctionResult("lpTokenAddress", [TOK_B]) : null;
  const issued = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f.definition,
    edge: {
      chainId: 1,
      selector: sel,
      poolAddress: POOL,
      tokenIn: TOK_A,
      tokenOut: TOK_B,
    },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    read: makeRead(readFn),
    readCode: async () => "0x6001",
  });
  assert.equal(issued.alternatives.length, 1, issued.issues.join("; "));
  const alt = issued.alternatives[0]!;
  const leg = buildFamilyRuntimeAmountLeg({
    family: catalog.forFamily(alt.instance.familyId),
    route: alt.instance.routeHandles.find((h) => h.routeKey === alt.routeKey)!,
    source: SOURCE,
    runtime: makeOfflineRuntime(),
    executor: EXECUTOR,
    runtimeEvidence: [],
    actionOwnership: catalog,
  });
  assert(leg?.program);
  let balIn = amtIn, allow = 0n, balOut = 0n;
  inspectRuntime(leg.program, amtIn, {
    nativeBalance: () => 0n,
    call(c: any): string {
      const tgt = c.target.toLowerCase();
      if (c.static && c.data.startsWith("0x70a08231")) return u256(tgt === TOK_A ? balIn : balOut);
      if (c.static && tgt === TOK_A && c.data.startsWith("0xdd62ed3e")) return u256(allow);
      if (!c.static && tgt === TOK_A && c.data.startsWith("0x095ea7b3")) { allow = BigInt("0x" + c.data.slice(-64)); return u256(1n); }
      assert(!c.static && tgt === POOL && c.data.startsWith(sel));
      const [decAsset, decAmt, decRec] = iface.decodeFunctionData("deposit", c.data);
      assert.equal(String(decAsset).toLowerCase(), TOK_A);
      assert.equal(decAmt, amtIn);
      assert.equal(String(decRec).toLowerCase(), EXECUTOR);
      balIn -= amtIn;
      allow -= amtIn;
      balOut += amtOut;
      return u256(amtOut);
    },
  });
  assert.equal(balIn, 0n);
  assert.equal(balOut, amtOut);

  // Wrong tokenOut must be rejected by lpTokenAddress() identity check
  const wrongOut = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f.definition,
    edge: {
      chainId: 1,
      selector: sel,
      poolAddress: POOL,
      tokenIn: TOK_A,
      tokenOut: TOK_C,
    },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    read: makeRead(readFn),
    readCode: async () => "0x6001",
  });
  assert.equal(wrongOut.alternatives.length, 0);
});
