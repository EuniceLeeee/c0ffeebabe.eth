import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, MaxUint256, toBeHex } from "ethers";
import { assertRuntimeGuardRejects, inspectRuntime } from "./runtime-program-testkit.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "../venues/production-family-composition.js";
import { issueDirectSelectorSourceIdentity, readSelectorSourceIdentity } from "../venues/selector-source-identity.js";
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
const SWAPPED_TOPIC = "0x1eeaa4acf3c225a4033105c2647625dbb298dec93b14e16253c4231e26c02b1d";

const FERMI_POOL = "0xf6d5b2fefec7b420d9990b95790adfd3d4c4f977";
const FERMI_ORACLE = "0x10e1a2b624e14ac59426199e520320313a98b0be";
const FERMI_VAULT = "0x585d44727129b9c69791b10238ca605932938b4f";

const PARK_POOL = "0xc72f21e158b62658fdcb745d786a43a205030f3c";
const PARK_VAULT = "0x43f3c2464359f30025fa0374a0f080a7e24aafa8";
const PRIO_REGISTRY = "0xda7afeed021eafc1c1af9c362de477dad0396b81";

const GOLIATH_POOL = "0x4367985a63063fc970b009c6e599e9225181f551";
const GOLIATH_VAULT = "0x0251960c811980893bae0ae4a144cfd7c509c569";

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";

const SOURCE = { number: 26605661, generation: 26605661, hash: toBeHex(26605661, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);
const EXTERNAL_RECIPIENT = addr(0x2222);

const FERMI_IFACE = new Interface([
  "function fermiSwapWithAllowances(address,address,int256,uint256,address) returns (uint256,uint256)",
  "function isEnabled(address,address) view returns (bool)",
  "function fermi() view returns (address)",
  "function traderVault() view returns (address)",
]);
const PROPAMM_IFACE = new Interface([
  "function swap(address,address,uint256,uint256,address,uint256) returns (uint256)",
  "function getPairs() view returns ((address,address)[])",
  "function oracle() view returns (address)",
  "function vault() view returns (address)",
  "function getVault(address,address) view returns (address)",
  "function quote(address,address,uint256) returns (uint256)",
]);
const ERC20_IFACE = new Interface([
  "function transfer(address,uint256) returns (bool)",
  "function transferFrom(address,address,uint256) returns (bool)",
]);

function loadFamily(hex: string) {
  const dirUrl = new URL(`../venues/selector-native/selector-${hex}-family/`, import.meta.url);
  const raw = JSON.parse(readFileSync(new URL(`selector-${hex}.json`, dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  return { dirUrl, definition, rule };
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

function swappedLog(idx: number, pool: string, sender: string, tokIn: string, tokOut: string, amtIn: bigint, amtOut: bigint, recipient: string) {
  return {
    idx,
    emitter: pool.toLowerCase(),
    topics: [SWAPPED_TOPIC, wordAddr(sender), wordAddr(tokIn), wordAddr(tokOut)],
    data: ABI.encode(["uint256", "uint256", "address"], [amtIn, amtOut, recipient]).toLowerCase(),
  };
}

test("0xca89d04b Fermi discovery + compose + physical 1-in-1-out (exact-in outBeforeIn & signed exact-out)", () => {
  const f = loadFamily("ca89d04b");
  const bot = "0xaa700e1ea7dadb5d426fab0b70f88013c2cd13bc";
  const wbtcIn = 46_472_344n;
  const usdcOut = 21_523_904_672n;

  for (const [signedAmount, recipient] of [
    [wbtcIn, bot],
    [wbtcIn, EXTERNAL_RECIPIENT],
    [-usdcOut, bot],
  ] as const) {
    const callData = FERMI_IFACE.encodeFunctionData("fermiSwapWithAllowances", [
      WBTC, USDC, signedAmount, 0n, recipient,
    ]).toLowerCase();
    const outData = FERMI_IFACE.encodeFunctionResult("fermiSwapWithAllowances", [wbtcIn, usdcOut]).toLowerCase();
    // Matches real tx 0xf4f581ba...: vault delivers tokenOut FIRST, then pulls tokenIn from sender -> vault, then Swapped
    const frames = [
      { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot, input: "0x00000008", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: bot, target: FERMI_POOL, input: callData, value: "0", output: outData },
      { path: "0,0", ok: true, kind: "call", sender: FERMI_POOL, target: USDC, input: ERC20_IFACE.encodeFunctionData("transferFrom", [FERMI_VAULT, recipient, usdcOut]).toLowerCase(), value: "0", output: u256(1n) },
      { path: "0,1", ok: true, kind: "call", sender: FERMI_POOL, target: WBTC, input: ERC20_IFACE.encodeFunctionData("transferFrom", [bot, FERMI_VAULT, wbtcIn]).toLowerCase(), value: "0", output: u256(1n) },
    ];
    const logs = [
      transferLog(0, USDC, FERMI_VAULT, recipient, usdcOut),
      transferLog(1, WBTC, bot, FERMI_VAULT, wbtcIn),
      swappedLog(2, FERMI_POOL, bot, WBTC, USDC, wbtcIn, usdcOut, recipient),
    ];

    const discovered = discoverFamilyEventEdges(frames, logs, { "0xca89d04b": f.rule }, {});
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]!.poolAddress, FERMI_POOL);
    assert.equal(discovered[0]!.tokenIn, WBTC);
    assert.equal(discovered[0]!.tokenOut, USDC);
    assert.equal(discovered[0]!.amountVenueInRaw, String(wbtcIn));
    assert.equal(discovered[0]!.amountReceivedOutRaw, String(usdcOut));
    assert.equal(verifyDiscoveredEdgePhysical1In1Out(discovered[0]!, createPhysicalTxContext(frames, logs)), null);

    const sqlFrames = frames.map(fr => ({
      ...fr,
      discoveryInput: ["0xca89d04b", "0x23b872dd", "0xa9059cbb"].includes(fr.input.slice(0, 10)) ? fr.input : null,
      input: fr.input.slice(0, 10),
    }));
    const composed = composeFamilyObservations([], sqlFrames, logs, { "0xca89d04b": f.rule }, {});
    assert.equal(composed.length, 1);
  }
});

test("0x9908fc8b IPropAMM discovery + compose + physical 1-in-1-out (pretransfer, self-call multi-swap, and subtree fallback)", () => {
  const f = loadFamily("9908fc8b");
  const bot = "0xaa700e1ea7dadb5d426fab0b70f88013c2cd13bc";
  const daiIn = 21_523_904_672_000_000_000_000n;
  const wbtcOut = 46_472_344n;

  // 1. Standard push-before-swap (Park in tx 0xf4f581ba...) with vault forwarding tokenOut first, tokenIn second
  for (const recipient of [bot, EXTERNAL_RECIPIENT]) {
    const swapData = PROPAMM_IFACE.encodeFunctionData("swap", [DAI, WBTC, daiIn, 0n, recipient, MaxUint256]).toLowerCase();
    const outData = PROPAMM_IFACE.encodeFunctionResult("swap", [wbtcOut]).toLowerCase();
    const frames = [
      { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot, input: "0x00000008", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: bot, target: DAI, input: ERC20_IFACE.encodeFunctionData("transfer", [PARK_POOL, daiIn]).toLowerCase(), value: "0", output: u256(1n) },
      { path: "1", ok: true, kind: "call", sender: bot, target: PARK_POOL, input: swapData, value: "0", output: outData },
      { path: "1,0", ok: true, kind: "call", sender: PARK_POOL, target: PARK_VAULT, input: "0xff87daea", value: "0", output: "0x" },
      { path: "1,0,0", ok: true, kind: "call", sender: PARK_VAULT, target: WBTC, input: ERC20_IFACE.encodeFunctionData("transfer", [recipient, wbtcOut]).toLowerCase(), value: "0", output: u256(1n) },
      { path: "1,0,1", ok: true, kind: "call", sender: PARK_VAULT, target: DAI, input: ERC20_IFACE.encodeFunctionData("transferFrom", [PARK_POOL, PARK_VAULT, daiIn]).toLowerCase(), value: "0", output: u256(1n) },
    ];
    const logs = [
      transferLog(0, DAI, bot, PARK_POOL, daiIn),
      transferLog(1, WBTC, PARK_VAULT, recipient, wbtcOut),
      transferLog(2, DAI, PARK_POOL, PARK_VAULT, daiIn),
      swappedLog(3, PARK_POOL, bot, DAI, WBTC, daiIn, wbtcOut, recipient),
    ];

    const discovered = discoverFamilyEventEdges(frames, logs, { "0x9908fc8b": f.rule }, {});
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]!.poolAddress, PARK_POOL);
    assert.equal(discovered[0]!.tokenIn, DAI);
    assert.equal(discovered[0]!.tokenOut, WBTC);
    assert.equal(discovered[0]!.amountVenueInRaw, String(daiIn));
    assert.equal(discovered[0]!.amountReceivedOutRaw, String(wbtcOut));
    assert.equal(verifyDiscoveredEdgePhysical1In1Out(discovered[0]!, createPhysicalTxContext(frames, logs)), null);

    const sqlFrames = frames.map(fr => ({
      ...fr,
      discoveryInput: ["0x9908fc8b", "0x23b872dd", "0xa9059cbb"].includes(fr.input.slice(0, 10)) ? fr.input : null,
      input: fr.input.slice(0, 10),
    }));
    const composed = composeFamilyObservations([], sqlFrames, logs, { "0x9908fc8b": f.rule }, {});
    assert.equal(composed.length, 1);
  }

  // 2. Aggregated single push covering 2 swaps on same pool (uses settlementFallback: subtree from $target -> vault)
  const a1 = 1_000_000_000_000_000_000n;
  const a2 = 2_000_000_000_000_000_000n;
  const o1 = 3_000_000_000n;
  const o2 = 5_990_000_000n;
  const aggFrames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot, input: "0x00000008", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: bot, target: WETH, input: ERC20_IFACE.encodeFunctionData("transfer", [GOLIATH_POOL, a1 + a2]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "1", ok: true, kind: "call", sender: bot, target: GOLIATH_POOL, input: PROPAMM_IFACE.encodeFunctionData("swap", [WETH, USDC, a1, 0n, bot, MaxUint256]).toLowerCase(), value: "0", output: u256(o1) },
    { path: "1,0", ok: true, kind: "call", sender: GOLIATH_POOL, target: WETH, input: ERC20_IFACE.encodeFunctionData("transfer", [GOLIATH_VAULT, a1]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "1,1", ok: true, kind: "call", sender: GOLIATH_POOL, target: USDC, input: ERC20_IFACE.encodeFunctionData("transferFrom", [GOLIATH_VAULT, bot, o1]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "2", ok: true, kind: "call", sender: bot, target: GOLIATH_POOL, input: PROPAMM_IFACE.encodeFunctionData("swap", [WETH, USDC, a2, 0n, bot, MaxUint256]).toLowerCase(), value: "0", output: u256(o2) },
    { path: "2,0", ok: true, kind: "call", sender: GOLIATH_POOL, target: WETH, input: ERC20_IFACE.encodeFunctionData("transfer", [GOLIATH_VAULT, a2]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "2,1", ok: true, kind: "call", sender: GOLIATH_POOL, target: USDC, input: ERC20_IFACE.encodeFunctionData("transferFrom", [GOLIATH_VAULT, bot, o2]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const aggLogs = [
    transferLog(0, WETH, bot, GOLIATH_POOL, a1 + a2),
    transferLog(1, WETH, GOLIATH_POOL, GOLIATH_VAULT, a1),
    transferLog(2, USDC, GOLIATH_VAULT, bot, o1),
    swappedLog(3, GOLIATH_POOL, bot, WETH, USDC, a1, o1, bot),
    transferLog(4, WETH, GOLIATH_POOL, GOLIATH_VAULT, a2),
    transferLog(5, USDC, GOLIATH_VAULT, bot, o2),
    swappedLog(6, GOLIATH_POOL, bot, WETH, USDC, a2, o2, bot),
  ];
  const aggDisc = discoverFamilyEventEdges(aggFrames, aggLogs, { "0x9908fc8b": f.rule }, {});
  assert.equal(aggDisc.length, 2);
  for (const row of aggDisc) {
    assert.equal(verifyDiscoveredEdgePhysical1In1Out(row, createPhysicalTxContext(aggFrames, aggLogs)), null);
  }
});

test("0xca89d04b Fermi identity checks, oracle touch dependencies, and BotVM approval execution", async () => {
  const f = loadFamily("ca89d04b");
  const enabledPairs = new Set([`${WBTC}:${USDC}`, `${WETH}:${USDT}`]);

  const makeFermiReader = () =>
    async (reqs: readonly { readonly id: string; readonly to: string; readonly data: string }[]) =>
      reqs.map(r => {
        const sel = r.data.slice(0, 10).toLowerCase();
        const rev = { id: r.id, ok: true as const, source: SOURCE, completion: "reverted" as const, data: "0x", provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) } };
        if (sel === FERMI_IFACE.getFunction("isEnabled")!.selector) {
          const [t0, t1] = FERMI_IFACE.decodeFunctionData("isEnabled", r.data);
          const ok = enabledPairs.has(`${String(t0).toLowerCase()}:${String(t1).toLowerCase()}`);
          return { id: r.id, ok: true as const, source: SOURCE, completion: "returned" as const, data: FERMI_IFACE.encodeFunctionResult("isEnabled", [ok]), provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) } };
        }
        return rev;
      });

  // Both directions succeed via fermi-enabled-forward / fermi-enabled-reverse; unsupported pair fails
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0xca89d04b", poolAddress: FERMI_POOL, tokenIn: WBTC, tokenOut: USDC }, source: SOURCE, readRequests: makeFermiReader() })).matches.length, 1);
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0xca89d04b", poolAddress: FERMI_POOL, tokenIn: USDC, tokenOut: WBTC }, source: SOURCE, readRequests: makeFermiReader() })).matches.length, 1);
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0xca89d04b", poolAddress: FERMI_POOL, tokenIn: DAI, tokenOut: USDC }, source: SOURCE, readRequests: makeFermiReader() })).matches.length, 0);

  // Oracle touch dependencies
  assert(f.definition.oracleTouch, "missing 0xca89d04b oracleTouch");
  const touches = await resolveSqlOracleTouchDependencies({
    edges: [{ candidateInstanceKey: "fermi-wbtc-usdc", selector: "0xca89d04b", poolAddress: FERMI_POOL, tokenIn: WBTC, tokenOut: USDC }],
    declarationsBySelector: new Map([["0xca89d04b", f.definition.oracleTouch]]),
    call: async (toRaw, dataRaw) => {
      if (toRaw.toLowerCase() === FERMI_POOL && dataRaw.toLowerCase() === FERMI_IFACE.encodeFunctionData("fermi").toLowerCase()) {
        return FERMI_IFACE.encodeFunctionResult("fermi", [FERMI_ORACLE]);
      }
      if (toRaw.toLowerCase() === FERMI_POOL && dataRaw.toLowerCase() === FERMI_IFACE.encodeFunctionData("traderVault").toLowerCase()) {
        return FERMI_IFACE.encodeFunctionResult("traderVault", [FERMI_VAULT]);
      }
      throw new Error("reverted");
    },
  });
  assert.deepEqual(new Set((touches.get("fermi-wbtc-usdc") ?? []).map(t => t.poolAddress)), new Set([FERMI_ORACLE, FERMI_VAULT]));

  // BotVM execution (self-executor & external recipient)
  const edge = { chainId: 1 as const, selector: "0xca89d04b", poolAddress: FERMI_POOL, tokenIn: WBTC, tokenOut: USDC };
  const direct = issueDirectSelectorSourceIdentity({ definition: f.definition, edge, source: SOURCE });
  assert.equal(direct.matches.length, 1, direct.issues.join("; "));
  const trial = compileSqlTrialLegs({ definition: f.definition, edge, source: SOURCE, executor: EXECUTOR, transactionOrigin: ORIGIN, sourceIdentity: direct.matches[0] });
  assert.equal(trial.legs.length, 1, trial.issues.join("; "));

  const reqIn = 1_000_000n;
  const outUsdc = 463_159_568n;
  let execIn = reqIn;
  let execOut = 0n;
  let execAllowance = 0n;
  let approveCount = 0;
  inspectRuntime(trial.legs[0]!.leg.program, reqIn, {
    nativeBalance: () => 0n,
    allowance(g) { execAllowance = g.amount; },
    call(c) {
      const tgt = c.target.toLowerCase();
      if (c.static && c.data.startsWith("0x70a08231")) return u256(tgt === WBTC ? execIn : execOut);
      if (c.static && c.data.startsWith("0xdd62ed3e")) return u256(execAllowance);
      if (!c.static && tgt === WBTC && c.data.startsWith("0x095ea7b3")) {
        approveCount++;
        execAllowance = BigInt("0x" + c.data.slice(-64));
        return u256(1n);
      }
      assert(!c.static && tgt === FERMI_POOL && c.data.startsWith("0xca89d04b"), `unexpected call ${tgt} ${c.data.slice(0, 10)}`);
      const [decInTok, decOutTok, decAmt, decMin, decRec] = FERMI_IFACE.decodeFunctionData("fermiSwapWithAllowances", c.data);
      assert.equal(decInTok.toLowerCase(), WBTC);
      assert.equal(decOutTok.toLowerCase(), USDC);
      assert.equal(decAmt, reqIn);
      assert.equal(decMin, 1n);
      assert.equal(decRec.toLowerCase(), EXECUTOR);
      execIn -= reqIn;
      execAllowance = 0n;
      execOut += outUsdc;
      return FERMI_IFACE.encodeFunctionResult("fermiSwapWithAllowances", [reqIn, outUsdc]);
    },
  });
  assert.equal(execOut, outUsdc);
  assert.equal(execAllowance, 0n);
  assert(approveCount >= 1);

  // Guard rejects if pool pulls more than amountIn
  assertRuntimeGuardRejects(() => {
    let curIn = reqIn + 10n;
    let curOut = 0n;
    let curAllow = 0n;
    inspectRuntime(trial.legs[0]!.leg.program, reqIn, {
      nativeBalance: () => 0n,
      allowance(g) { curAllow = g.amount; },
      call(c) {
        const tgt = c.target.toLowerCase();
        if (c.static && c.data.startsWith("0x70a08231")) return u256(tgt === WBTC ? curIn : curOut);
        if (c.static && c.data.startsWith("0xdd62ed3e")) return u256(curAllow);
        if (!c.static && tgt === WBTC && c.data.startsWith("0x095ea7b3")) {
          curAllow = BigInt("0x" + c.data.slice(-64));
          return u256(1n);
        }
        curIn -= reqIn + 1n;
        curAllow = 0n;
        curOut += outUsdc;
        return FERMI_IFACE.encodeFunctionResult("fermiSwapWithAllowances", [reqIn + 1n, outUsdc]);
      },
    });
  }, "uint256-range");
});

test("0x9908fc8b IPropAMM pairList identity, oracle touch dependencies, and BotVM pretransfer execution", async () => {
  const f = loadFamily("9908fc8b");
  const listedPairs: Array<[string, string]> = [[DAI, WBTC], [USDC, WETH]];

  const makePropAmmReader = (okPool: boolean) =>
    async (reqs: readonly { readonly id: string; readonly to: string; readonly data: string }[]) =>
      reqs.map(r => {
        const sel = r.data.slice(0, 10).toLowerCase();
        const rev = { id: r.id, ok: true as const, source: SOURCE, completion: "reverted" as const, data: "0x", provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) } };
        if (!okPool) return rev;
        if (sel === PROPAMM_IFACE.getFunction("getPairs")!.selector) {
          return {
            id: r.id,
            ok: true as const,
            source: SOURCE,
            completion: "returned" as const,
            data: PROPAMM_IFACE.encodeFunctionResult("getPairs", [listedPairs]),
            provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
          };
        }
        return rev;
      });

  // pairList confirms both forward and reverse directions; rejects unlisted pair & non-PropAMM contract
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0x9908fc8b", poolAddress: PARK_POOL, tokenIn: DAI, tokenOut: WBTC }, source: SOURCE, readRequests: makePropAmmReader(true) })).matches.length, 1);
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0x9908fc8b", poolAddress: PARK_POOL, tokenIn: WBTC, tokenOut: DAI }, source: SOURCE, readRequests: makePropAmmReader(true) })).matches.length, 1);
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0x9908fc8b", poolAddress: PARK_POOL, tokenIn: DAI, tokenOut: USDC }, source: SOURCE, readRequests: makePropAmmReader(true) })).matches.length, 0);
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0x9908fc8b", poolAddress: addr(0x9999), tokenIn: DAI, tokenOut: WBTC }, source: SOURCE, readRequests: makePropAmmReader(false) })).matches.length, 0);

  // Oracle touch dependencies (oracle + vault + getVault)
  assert(f.definition.oracleTouch, "missing 0x9908fc8b oracleTouch");
  const touches = await resolveSqlOracleTouchDependencies({
    edges: [
      { candidateInstanceKey: "park-dai-wbtc", selector: "0x9908fc8b", poolAddress: PARK_POOL, tokenIn: DAI, tokenOut: WBTC },
      { candidateInstanceKey: "goliath-weth-usdc", selector: "0x9908fc8b", poolAddress: GOLIATH_POOL, tokenIn: WETH, tokenOut: USDC },
    ],
    declarationsBySelector: new Map([["0x9908fc8b", f.definition.oracleTouch]]),
    call: async (toRaw, dataRaw) => {
      const to = toRaw.toLowerCase();
      const data = dataRaw.toLowerCase();
      if (to === PARK_POOL && data === PROPAMM_IFACE.encodeFunctionData("oracle").toLowerCase()) {
        return PROPAMM_IFACE.encodeFunctionResult("oracle", [PRIO_REGISTRY]);
      }
      if (to === PARK_POOL && data === PROPAMM_IFACE.encodeFunctionData("vault").toLowerCase()) {
        return PROPAMM_IFACE.encodeFunctionResult("vault", [PARK_VAULT]);
      }
      if (to === GOLIATH_POOL && data === PROPAMM_IFACE.encodeFunctionData("getVault", [USDC, WETH]).toLowerCase()) {
        return PROPAMM_IFACE.encodeFunctionResult("getVault", [GOLIATH_VAULT]);
      }
      throw new Error("reverted");
    },
  });
  assert.deepEqual(new Set((touches.get("park-dai-wbtc") ?? []).map(t => t.poolAddress)), new Set([PRIO_REGISTRY, PARK_VAULT]));
  assert.deepEqual(new Set((touches.get("goliath-weth-usdc") ?? []).map(t => t.poolAddress)), new Set([GOLIATH_VAULT]));

  // BotVM execution: pretransfer DAI -> PARK_POOL, then swap(DAI, WBTC, amountIn, minOut, recipient, MaxUint256)
  const edge = { chainId: 1 as const, selector: "0x9908fc8b", poolAddress: PARK_POOL, tokenIn: DAI, tokenOut: WBTC };
  const direct = issueDirectSelectorSourceIdentity({ definition: f.definition, edge, source: SOURCE });
  assert.equal(direct.matches.length, 1, direct.issues.join("; "));
  const trial = compileSqlTrialLegs({ definition: f.definition, edge, source: SOURCE, executor: EXECUTOR, transactionOrigin: ORIGIN, sourceIdentity: direct.matches[0] });
  assert.equal(trial.legs.length, 1, trial.issues.join("; "));

  const reqIn = 1_000_000_000_000_000_000_000n;
  const outWbtc = 2_159_107n;
  let execDai = reqIn;
  let poolDai = 0n;
  let execWbtc = 0n;
  const callOrder: string[] = [];
  inspectRuntime(trial.legs[0]!.leg.program, reqIn, {
    nativeBalance: () => 0n,
    call(c) {
      const tgt = c.target.toLowerCase();
      if (c.static && c.data.startsWith("0x70a08231")) return u256(tgt === DAI ? execDai : execWbtc);
      if (!c.static && tgt === DAI && c.data.startsWith("0xa9059cbb")) {
        const [to, amt] = ERC20_IFACE.decodeFunctionData("transfer", c.data);
        assert.equal(String(to).toLowerCase(), PARK_POOL);
        assert.equal(amt, reqIn);
        execDai -= reqIn;
        poolDai += reqIn;
        callOrder.push("transfer");
        return u256(1n);
      }
      assert(!c.static && tgt === PARK_POOL && c.data.startsWith("0x9908fc8b"), `unexpected call ${tgt} ${c.data.slice(0, 10)}`);
      assert.equal(poolDai, reqIn, "swap must execute after pretransfer");
      const [decIn, decOut, decAmt, decMin, decRec, decDl] = PROPAMM_IFACE.decodeFunctionData("swap", c.data);
      assert.equal(decIn.toLowerCase(), DAI);
      assert.equal(decOut.toLowerCase(), WBTC);
      assert.equal(decAmt, reqIn);
      assert.equal(decMin, 1n);
      assert.equal(decRec.toLowerCase(), EXECUTOR);
      assert.equal(decDl, 4294967295n);
      poolDai = 0n;
      execWbtc += outWbtc;
      callOrder.push("swap");
      return PROPAMM_IFACE.encodeFunctionResult("swap", [outWbtc]);
    },
  });
  assert.deepEqual(callOrder, ["transfer", "swap"]);
  assert.equal(execWbtc, outWbtc);

  // External recipient via direct-output runtime leg
  const issued = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f.definition,
    edge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    directExecution: true,
    read: async () => { throw new Error("unexpected RPC"); },
    readCode: async () => { throw new Error("unexpected getCode"); },
  });
  assert.equal(issued.alternatives.length, 1, issued.issues.join("; "));
  const alt = issued.alternatives[0]!;
  const handle = alt.instance.routeHandles.find(h => h.routeKey === alt.routeKey)!;
  const rt = createStrictCentralAdapterRuntime({
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    provider: { call: async () => { throw new Error("no rpc"); }, getCode: async () => { throw new Error("no rpc"); }, getStorage: async () => { throw new Error("no rpc"); } },
    generationFence: { assertCurrent() {} },
  });
  const extLeg = buildFamilyRuntimeAmountLeg({
    family: catalog.forFamily(alt.instance.familyId),
    route: handle,
    source: SOURCE,
    runtime: rt,
    executor: EXECUTOR,
    runtimeEvidence: [],
    actionOwnership: catalog,
    settlement: { kind: "direct-output", recipient: EXTERNAL_RECIPIENT },
  });
  assert(extLeg?.program, "expected direct-output leg");
  let extIn = reqIn;
  let extExecOut = 50n;
  let extRecOut = 0n;
  inspectRuntime(extLeg.program, reqIn, {
    nativeBalance: () => 0n,
    call(c) {
      const tgt = c.target.toLowerCase();
      if (c.static && c.data.startsWith("0x70a08231")) {
        const who = ("0x" + c.data.slice(-40)).toLowerCase();
        if (tgt === DAI) return u256(who === EXECUTOR ? extIn : 0n);
        if (tgt === WBTC) return u256(who === EXECUTOR ? extExecOut : extRecOut);
      }
      if (!c.static && tgt === DAI && c.data.startsWith("0xa9059cbb")) {
        extIn -= reqIn;
        return u256(1n);
      }
      const [, , , , decRec] = PROPAMM_IFACE.decodeFunctionData("swap", c.data);
      assert.equal(decRec.toLowerCase(), EXTERNAL_RECIPIENT);
      extRecOut += outWbtc;
      return PROPAMM_IFACE.encodeFunctionResult("swap", [outWbtc]);
    },
  });
  assert.equal(extRecOut, outWbtc);
});
