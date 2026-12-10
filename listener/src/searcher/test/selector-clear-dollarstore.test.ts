import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Interface, MaxUint256, ZeroAddress, toBeHex } from "ethers";
import {
  assertRuntimeGuardRejects,
  inspectRuntime,
} from "./runtime-program-testkit.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "../venues/production-family-composition.js";
import {
  issueDirectSelectorSourceIdentity,
  readSelectorSourceIdentity,
} from "../venues/selector-source-identity.js";
import { issueSelectorCurrentSourceRoutes } from "../venues/selector-source-issued-route.js";
import { buildFamilyRuntimeAmountLeg } from "../venues/adapter-family-runtime.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
import { resolveSqlOracleTouchDependencies } from "../sql-oracle-touch-dependencies.js";
import {
  createPhysicalTxContext,
  verifyDiscoveredEdgePhysical1In1Out,
} from "../live-conversion-physics.mjs";
import { discoverFamilyEventEdges } from "../../../../scripts/selector-family-event-discovery.mjs";
import { composeFamilyObservations } from "../../../../scripts/selector-family-discovery-compose.mjs";

const addr = (n: number) => toBeHex(n, 20).toLowerCase();
const wordAddr = (a: string) => "0x" + "00".repeat(12) + a.toLowerCase().replace(/^0x/, "");
const u256 = (v: bigint) => toBeHex(v, 32).toLowerCase();

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const DOLLAR_STORE = "0x825e1e13d804816b8ccda405f1a7b7915461ddc4";
const CLEAR_BASE = "0xd1b4d7f6f651c13b687a22fc97b718aad3a0e41d";
const CLEAR_META = "0x4ff500233d1898ae2ac5ad61296780ba35dcaed4";
const CLEAR_FACTORY = "0x2b2a51bb00000000000000000000000000000001";
const CLEAR_ORACLE = "0x323f973700000000000000000000000000000002";
const FEED_PROXY = "0x8fffffd4afb6115b954bd326cbe7b4ba576818f6";
const FEED_AGGREGATOR = "0x26ae9b951f84e6c28f58a92133c30e312d42e0fe";

const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDS = "0xdc035d45d973e3ec169d2276ddab16f1e407384f";
const PYUSD = "0x6c3ea9036406852006290770bedfcaba0e23a0e8";

const SOURCE = { number: 26587640, generation: 26587640, hash: toBeHex(26587640, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);
const EXTERNAL_RECIPIENT = addr(0x2222);

const DOLLAR_IFACE = new Interface([
  "function swapExactInput(address,address,uint256,uint256,address,uint256) returns (uint256,uint256)",
  "function paused() view returns (bool)",
  "function isAssetListed(address) view returns (bool)",
  "function assetPriceFeed(address) view returns (address)",
  "event Swap(address indexed caller, address indexed offerAsset, address indexed wantAsset, address recipient, uint256 amountIn, uint256 amountOut, uint256 amountInQueued)",
]);
const CLEAR_IFACE = new Interface([
  "function depositSingleAsset(address,uint256,address,uint256) returns (uint256)",
  "function withdrawSingleAsset(address,uint256,address,uint256) returns (uint256)",
  "function paused() view returns (bool)",
  "function assets(address) view returns (bool,uint8,uint256,address)",
  "function baseReserve() view returns (address)",
  "function nativeToken() view returns (address)",
  "function factory() view returns (address)",
  "function oracle() view returns (address)",
  "event SingleAssetDeposit(address indexed caller, address indexed receiver, address indexed asset, uint256 amountIn, uint256 fee, uint256 lpMinted)",
  "event SingleAssetWithdraw(address indexed caller, address indexed receiver, address indexed asset, uint256 lpBurned, uint256 fee, uint256 amountOut)",
]);
const ORACLE_IFACE = new Interface([
  "function aggregator() view returns (address)",
]);
const ERC20_IFACE = new Interface([
  "function transfer(address,uint256) returns (bool)",
  "function transferFrom(address,address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);

function loadFamily(selector: string) {
  const hex = selector.slice(2).toLowerCase();
  const dirUrl = new URL(`../venues/selector-native/selector-${hex}-family/`, import.meta.url);
  const raw = JSON.parse(readFileSync(new URL(`selector-${hex}.json`, dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  return { dirUrl, definition, rule };
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

test("0xe20c448d DollarStore swapExactInput discovery + physical 1-in-1-out + identity + oracle + BotVM dust-truncation execution", async () => {
  const f = loadFamily("0xe20c448d");
  const bot = "0xe08d97e151473a848c3d9ca3f323cb720472d015";
  const reqIn = 23_380_641_455_194_221_579_418n;
  const actualIn = 23_380_641_455_000_000_000_000n;
  const outUsdc = 23_380_641_455n;

  for (const recipient of [bot, EXTERNAL_RECIPIENT]) {
    const callData = DOLLAR_IFACE.encodeFunctionData("swapExactInput", [
      USDS, USDC, reqIn, 1n, recipient, MaxUint256,
    ]).toLowerCase();
    const evt = DOLLAR_IFACE.encodeEventLog("Swap", [bot, USDS, USDC, recipient, actualIn, outUsdc, 0n]);
    const frames = [
      { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot, input: "0x12345678", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: bot, target: DOLLAR_STORE, input: callData, value: "0", output: DOLLAR_IFACE.encodeFunctionResult("swapExactInput", [actualIn, outUsdc]).toLowerCase() },
      { path: "0,0", ok: true, kind: "call", sender: DOLLAR_STORE, target: USDS, input: ERC20_IFACE.encodeFunctionData("transferFrom", [bot, DOLLAR_STORE, actualIn]).toLowerCase(), value: "0", output: u256(1n) },
      { path: "0,1", ok: true, kind: "call", sender: DOLLAR_STORE, target: USDC, input: ERC20_IFACE.encodeFunctionData("transfer", [recipient, outUsdc]).toLowerCase(), value: "0", output: u256(1n) },
    ];
    const logs = [
      transferLog(0, USDS, bot, DOLLAR_STORE, actualIn),
      transferLog(1, USDC, DOLLAR_STORE, recipient, outUsdc),
      { idx: 2, emitter: DOLLAR_STORE, topics: evt.topics.map((t) => t.toLowerCase()), data: evt.data.toLowerCase() },
    ];

    const discovered = discoverFamilyEventEdges(frames, logs, { "0xe20c448d": f.rule }, {});
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]!.tokenIn, USDS);
    assert.equal(discovered[0]!.tokenOut, USDC);
    assert.equal(discovered[0]!.amountVenueInRaw, String(actualIn));
    assert.equal(discovered[0]!.amountReceivedOutRaw, String(outUsdc));
    assert.equal(verifyDiscoveredEdgePhysical1In1Out(discovered[0]!, createPhysicalTxContext(frames, logs)), null);

    const sqlFrames = frames.map((fr) => ({
      ...fr,
      discoveryInput: ["0xe20c448d", "0x23b872dd", "0xa9059cbb"].includes(fr.input.slice(0, 10)) ? fr.input : null,
      input: fr.input.slice(0, 10),
    }));
    const composed = composeFamilyObservations([], sqlFrames, logs, { "0xe20c448d": f.rule }, {});
    assert.equal(composed.length, 1);
  }

  // Identity + fail-closed checks
  const edge = { chainId: 1 as const, selector: "0xe20c448d", poolAddress: DOLLAR_STORE, tokenIn: USDS, tokenOut: USDC };
  const makeReader = (opts: { paused?: boolean; listedIn?: boolean; listedOut?: boolean }) =>
    async (reqs: readonly { readonly id: string; readonly data: string }[]) =>
      reqs.map((r) => {
        const sel = r.data.slice(0, 10).toLowerCase();
        let data: string;
        if (sel === DOLLAR_IFACE.getFunction("paused")!.selector) {
          data = DOLLAR_IFACE.encodeFunctionResult("paused", [opts.paused ?? false]);
        } else if (sel === DOLLAR_IFACE.getFunction("isAssetListed")!.selector) {
          const arg = ("0x" + r.data.slice(-40)).toLowerCase();
          data = DOLLAR_IFACE.encodeFunctionResult("isAssetListed", [arg === USDS ? (opts.listedIn ?? true) : (opts.listedOut ?? true)]);
        } else {
          throw new Error(`unexpected selector ${sel}`);
        }
        return { id: r.id, ok: true as const, source: SOURCE, completion: "returned" as const, data, provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) } };
      });
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge, source: SOURCE, readRequests: makeReader({}) })).matches.length, 1);
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge, source: SOURCE, readRequests: makeReader({ paused: true }) })).matches.length, 0);
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge, source: SOURCE, readRequests: makeReader({ listedOut: false }) })).matches.length, 0);

  // Oracle touch dependencies
  assert(f.definition.oracleTouch, "missing oracleTouch");
  const touches = await resolveSqlOracleTouchDependencies({
    edges: [{ candidateInstanceKey: "dollarstore-usds-usdc", ...edge }],
    declarationsBySelector: new Map([["0xe20c448d", f.definition.oracleTouch]]),
    call: async (toRaw, dataRaw) => {
      const to = toRaw.toLowerCase();
      const data = dataRaw.toLowerCase();
      if (to === DOLLAR_STORE && data.startsWith(DOLLAR_IFACE.getFunction("assetPriceFeed")!.selector)) {
        return DOLLAR_IFACE.encodeFunctionResult("assetPriceFeed", [FEED_PROXY]);
      }
      if (to === FEED_PROXY && data === ORACLE_IFACE.encodeFunctionData("aggregator").toLowerCase()) {
        return ORACLE_IFACE.encodeFunctionResult("aggregator", [FEED_AGGREGATOR]);
      }
      throw new Error("reverted");
    },
  });
  assert.deepEqual(new Set((touches.get("dollarstore-usds-usdc") ?? []).map((t) => t.poolAddress)), new Set([FEED_PROXY, FEED_AGGREGATOR]));

  // BotVM execution with dust truncation (actualIn < reqIn)
  const direct = issueDirectSelectorSourceIdentity({ definition: f.definition, edge, source: SOURCE });
  assert.equal(direct.matches.length, 1, direct.issues.join("; "));
  const trial = compileSqlTrialLegs({ definition: f.definition, edge, source: SOURCE, executor: EXECUTOR, transactionOrigin: ORIGIN, sourceIdentity: direct.matches[0] });
  assert.equal(trial.legs.length, 1, trial.issues.join("; "));

  let execUsds = reqIn + 100n;
  let execUsdc = 0n;
  let execAllowance = 0n;
  let approveCount = 0;
  inspectRuntime(trial.legs[0]!.leg.program, reqIn, {
    nativeBalance: () => 0n,
    allowance(g) {
      execAllowance = g.amount;
    },
    call(c) {
      const tgt = c.target.toLowerCase();
      if (c.static && c.data.startsWith("0x70a08231")) return u256(tgt === USDS ? execUsds : execUsdc);
      if (c.static && c.data.startsWith("0xdd62ed3e")) return u256(execAllowance);
      if (!c.static && tgt === USDS && c.data.startsWith("0x095ea7b3")) {
        approveCount++;
        execAllowance = BigInt("0x" + c.data.slice(-64));
        return u256(1n);
      }
      assert(!c.static && tgt === DOLLAR_STORE && c.data.startsWith("0xe20c448d"), `unexpected call ${tgt} ${c.data.slice(0, 10)}`);
      execUsds -= actualIn; // dust left unpulled!
      execAllowance = execAllowance >= actualIn ? execAllowance - actualIn : 0n;
      execUsdc += outUsdc;
      return DOLLAR_IFACE.encodeFunctionResult("swapExactInput", [actualIn, outUsdc]);
    },
  });
  assert.equal(execUsdc, outUsdc);
  assert.equal(execAllowance, 0n);
  assert(approveCount >= 1);

  // Guard rejects if DollarStore pulls MORE than reqIn
  assertRuntimeGuardRejects(() => {
    let curUsds = reqIn + 100n;
    let curUsdc = 0n;
    let curAllow = 0n;
    inspectRuntime(trial.legs[0]!.leg.program, reqIn, {
      nativeBalance: () => 0n,
      allowance(g) {
        curAllow = g.amount;
      },
      call(c) {
        const tgt = c.target.toLowerCase();
        if (c.static && c.data.startsWith("0x70a08231")) return u256(tgt === USDS ? curUsds : curUsdc);
        if (c.static && c.data.startsWith("0xdd62ed3e")) return u256(curAllow);
        if (!c.static && tgt === USDS && c.data.startsWith("0x095ea7b3")) {
          curAllow = BigInt("0x" + c.data.slice(-64));
          return u256(1n);
        }
        curUsds -= reqIn + 1n;
        curAllow = 0n;
        curUsdc += outUsdc;
        return DOLLAR_IFACE.encodeFunctionResult("swapExactInput", [reqIn + 1n, outUsdc]);
      },
    });
  }, "uint256-range");
});

test("0x6ad7e8f3 and 0x5a88c36a ClearBaseReserve & ClearMetaReserve single-asset deposit/withdraw discovery, identity, oracle, and BotVM execution", async () => {
  const fDep = loadFamily("0x6ad7e8f3");
  const fWd = loadFamily("0x5a88c36a");
  const bot = "0xe08d97e151473a848c3d9ca3f323cb720472d015";

  // 1. Discovery + physical 1-in-1-out for 0x6ad7e8f3 (Base: USDC -> BaseLP, Meta: BaseLP -> MetaLP)
  const usdcIn = 7_467_791_328n;
  const baseLp = 7_334_336_727_977_899_711_707n;
  const metaLp = 7_377_786_864_435_103_428_797n;
  const pyusdOut = 7_467_791_327n;

  {
    const depBaseCall = CLEAR_IFACE.encodeFunctionData("depositSingleAsset", [USDC, usdcIn, bot, 0n]).toLowerCase();
    const depBaseEvt = CLEAR_IFACE.encodeEventLog("SingleAssetDeposit", [bot, bot, USDC, usdcIn, 0n, baseLp]);
    const depMetaCall = CLEAR_IFACE.encodeFunctionData("depositSingleAsset", [CLEAR_BASE, baseLp, bot, 0n]).toLowerCase();
    const depMetaEvt = CLEAR_IFACE.encodeEventLog("SingleAssetDeposit", [bot, bot, CLEAR_BASE, baseLp, 0n, metaLp]);
    const wdMetaCall = CLEAR_IFACE.encodeFunctionData("withdrawSingleAsset", [PYUSD, metaLp, bot, 0n]).toLowerCase();
    const wdMetaEvt = CLEAR_IFACE.encodeEventLog("SingleAssetWithdraw", [bot, bot, PYUSD, metaLp, 0n, pyusdOut]);

    const frames = [
      { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot, input: "0x12345678", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: bot, target: CLEAR_BASE, input: depBaseCall, value: "0", output: u256(baseLp) },
      { path: "0,0", ok: true, kind: "call", sender: CLEAR_BASE, target: USDC, input: ERC20_IFACE.encodeFunctionData("transferFrom", [bot, CLEAR_BASE, usdcIn]).toLowerCase(), value: "0", output: u256(1n) },
      { path: "1", ok: true, kind: "call", sender: bot, target: CLEAR_META, input: depMetaCall, value: "0", output: u256(metaLp) },
      { path: "1,0", ok: true, kind: "call", sender: CLEAR_META, target: CLEAR_BASE, input: ERC20_IFACE.encodeFunctionData("transferFrom", [bot, CLEAR_META, baseLp]).toLowerCase(), value: "0", output: u256(1n) },
      { path: "2", ok: true, kind: "call", sender: bot, target: CLEAR_META, input: wdMetaCall, value: "0", output: u256(pyusdOut) },
      { path: "2,0", ok: true, kind: "call", sender: CLEAR_META, target: PYUSD, input: ERC20_IFACE.encodeFunctionData("transfer", [bot, pyusdOut]).toLowerCase(), value: "0", output: u256(1n) },
    ];
    const logs = [
      transferLog(0, USDC, bot, CLEAR_BASE, usdcIn),
      transferLog(1, CLEAR_BASE, ZeroAddress, bot, baseLp),
      { idx: 2, emitter: CLEAR_BASE, topics: depBaseEvt.topics.map((t) => t.toLowerCase()), data: depBaseEvt.data.toLowerCase() },
      transferLog(3, CLEAR_BASE, bot, CLEAR_META, baseLp),
      transferLog(4, CLEAR_META, ZeroAddress, bot, metaLp),
      { idx: 5, emitter: CLEAR_META, topics: depMetaEvt.topics.map((t) => t.toLowerCase()), data: depMetaEvt.data.toLowerCase() },
      transferLog(6, CLEAR_META, bot, ZeroAddress, metaLp),
      transferLog(7, PYUSD, CLEAR_META, bot, pyusdOut),
      { idx: 8, emitter: CLEAR_META, topics: wdMetaEvt.topics.map((t) => t.toLowerCase()), data: wdMetaEvt.data.toLowerCase() },
    ];

    const rules = { "0x6ad7e8f3": fDep.rule, "0x5a88c36a": fWd.rule };
    const discovered = discoverFamilyEventEdges(frames, logs, rules, {});
    assert.equal(discovered.length, 3);
    assert.equal(discovered[0]!.selector, "0x6ad7e8f3");
    assert.equal(discovered[0]!.tokenIn, USDC);
    assert.equal(discovered[0]!.tokenOut, CLEAR_BASE);
    assert.equal(discovered[1]!.selector, "0x6ad7e8f3");
    assert.equal(discovered[1]!.tokenIn, CLEAR_BASE);
    assert.equal(discovered[1]!.tokenOut, CLEAR_META);
    assert.equal(discovered[2]!.selector, "0x5a88c36a");
    assert.equal(discovered[2]!.tokenIn, CLEAR_META);
    assert.equal(discovered[2]!.tokenOut, PYUSD);

    const physCtx = createPhysicalTxContext(frames, logs);
    for (const edge of discovered) {
      assert.equal(verifyDiscoveredEdgePhysical1In1Out(edge, physCtx), null);
    }
  }

  // 2. Identity on ClearBaseReserve & ClearMetaReserve
  const clearReader = async (reqs: readonly { readonly id: string; readonly to: string; readonly data: string }[]) =>
    reqs.map((r) => {
      const to = r.to.toLowerCase();
      const sel = r.data.slice(0, 10).toLowerCase();
      if (sel === CLEAR_IFACE.getFunction("paused")!.selector) {
        return { id: r.id, ok: true as const, source: SOURCE, completion: "returned" as const, data: CLEAR_IFACE.encodeFunctionResult("paused", [false]), provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) } };
      }
      if (to === CLEAR_BASE && sel === CLEAR_IFACE.getFunction("assets")!.selector) {
        const asset = ("0x" + r.data.slice(-40)).toLowerCase();
        return { id: r.id, ok: true as const, source: SOURCE, completion: "returned" as const, data: CLEAR_IFACE.encodeFunctionResult("assets", [asset === USDC, 6, 10n ** 12n, ZeroAddress]), provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) } };
      }
      if (to === CLEAR_META && sel === CLEAR_IFACE.getFunction("baseReserve")!.selector) {
        return { id: r.id, ok: true as const, source: SOURCE, completion: "returned" as const, data: CLEAR_IFACE.encodeFunctionResult("baseReserve", [CLEAR_BASE]), provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) } };
      }
      if (to === CLEAR_META && sel === CLEAR_IFACE.getFunction("nativeToken")!.selector) {
        return { id: r.id, ok: true as const, source: SOURCE, completion: "returned" as const, data: CLEAR_IFACE.encodeFunctionResult("nativeToken", [PYUSD]), provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) } };
      }
      return { id: r.id, ok: true as const, source: SOURCE, completion: "reverted" as const, data: "0x", provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) } };
    });

  const edgeBaseDep = { chainId: 1 as const, selector: "0x6ad7e8f3", poolAddress: CLEAR_BASE, tokenIn: USDC, tokenOut: CLEAR_BASE };
  const edgeMetaDep = { chainId: 1 as const, selector: "0x6ad7e8f3", poolAddress: CLEAR_META, tokenIn: CLEAR_BASE, tokenOut: CLEAR_META };
  const edgeMetaWd = { chainId: 1 as const, selector: "0x5a88c36a", poolAddress: CLEAR_META, tokenIn: CLEAR_META, tokenOut: PYUSD };

  assert.equal((await readSelectorSourceIdentity({ definition: fDep.definition, edge: edgeBaseDep, source: SOURCE, readRequests: clearReader })).matches.length, 1);
  assert.equal((await readSelectorSourceIdentity({ definition: fDep.definition, edge: edgeMetaDep, source: SOURCE, readRequests: clearReader })).matches.length, 1);
  assert.equal((await readSelectorSourceIdentity({ definition: fWd.definition, edge: edgeMetaWd, source: SOURCE, readRequests: clearReader })).matches.length, 1);
  assert.equal((await readSelectorSourceIdentity({ definition: fDep.definition, edge: { ...edgeBaseDep, tokenIn: PYUSD }, source: SOURCE, readRequests: clearReader })).matches.length, 0);

  // 3. Oracle touch dependencies
  const oracleTouches = await resolveSqlOracleTouchDependencies({
    edges: [{ candidateInstanceKey: "clear-meta-wd", ...edgeMetaWd }],
    declarationsBySelector: new Map([["0x5a88c36a", fWd.definition.oracleTouch!]]),
    call: async (toRaw, dataRaw) => {
      const to = toRaw.toLowerCase();
      const data = dataRaw.toLowerCase();
      if (to === CLEAR_META && data === CLEAR_IFACE.encodeFunctionData("factory").toLowerCase()) {
        return CLEAR_IFACE.encodeFunctionResult("factory", [CLEAR_FACTORY]);
      }
      if (to === CLEAR_META && data === CLEAR_IFACE.encodeFunctionData("baseReserve").toLowerCase()) {
        return CLEAR_IFACE.encodeFunctionResult("baseReserve", [CLEAR_BASE]);
      }
      if (to === CLEAR_FACTORY && data === CLEAR_IFACE.encodeFunctionData("oracle").toLowerCase()) {
        return CLEAR_IFACE.encodeFunctionResult("oracle", [CLEAR_ORACLE]);
      }
      throw new Error("reverted");
    },
  });
  assert.deepEqual(
    new Set((oracleTouches.get("clear-meta-wd") ?? []).map((t) => t.poolAddress)),
    new Set([CLEAR_FACTORY, CLEAR_BASE, CLEAR_ORACLE]),
  );

  // 4. BotVM execution for depositSingleAsset (needs ERC-20 approve) & withdrawSingleAsset (0 approve for self-token burn)
  const issuedDep = await issueSelectorCurrentSourceRoutes({
    catalog, definition: fDep.definition, edge: edgeBaseDep, source: SOURCE, executor: EXECUTOR, transactionOrigin: ORIGIN, directExecution: true,
    read: async () => { throw new Error("unexpected RPC"); }, readCode: async () => { throw new Error("unexpected getCode"); },
  });
  assert.equal(issuedDep.alternatives.length, 1, issuedDep.issues.join("; "));
  let dUsdc = usdcIn;
  let dBaseLp = 0n;
  let dAllow = 0n;
  let dApproveCount = 0;
  inspectRuntime(issuedDep.alternatives[0]!.program, usdcIn, {
    nativeBalance: () => 0n,
    allowance(g) {
      dAllow = g.amount;
    },
    call(c) {
      const tgt = c.target.toLowerCase();
      if (c.static && c.data.startsWith("0x70a08231")) return u256(tgt === USDC ? dUsdc : dBaseLp);
      if (c.static && c.data.startsWith("0xdd62ed3e")) return u256(dAllow);
      if (!c.static && tgt === USDC && c.data.startsWith("0x095ea7b3")) {
        dApproveCount++;
        dAllow = BigInt("0x" + c.data.slice(-64));
        return u256(1n);
      }
      assert(!c.static && tgt === CLEAR_BASE && c.data.startsWith("0x6ad7e8f3"), `unexpected call ${tgt} ${c.data.slice(0, 10)}`);
      dUsdc -= usdcIn;
      dAllow = 0n;
      dBaseLp += baseLp;
      return u256(baseLp);
    },
  });
  assert(dApproveCount >= 1);
  assert.equal(dAllow, 0n);
  assert.equal(dBaseLp, baseLp);

  const issuedWd = await issueSelectorCurrentSourceRoutes({
    catalog, definition: fWd.definition, edge: edgeMetaWd, source: SOURCE, executor: EXECUTOR, transactionOrigin: ORIGIN, directExecution: true,
    read: async () => { throw new Error("unexpected RPC"); }, readCode: async () => { throw new Error("unexpected getCode"); },
  });
  assert.equal(issuedWd.alternatives.length, 1, issuedWd.issues.join("; "));
  const altWd = issuedWd.alternatives[0]!;
  const wdHandle = altWd.instance.routeHandles.find((h) => h.routeKey === altWd.routeKey)!;
  const rt = createStrictCentralAdapterRuntime({
    executor: EXECUTOR, transactionOrigin: ORIGIN,
    provider: { call: async () => { throw new Error("no rpc"); }, getCode: async () => { throw new Error("no rpc"); }, getStorage: async () => { throw new Error("no rpc"); } },
    generationFence: { assertCurrent() {} },
  });
  const wdExtLeg = buildFamilyRuntimeAmountLeg({
    family: catalog.forFamily(altWd.instance.familyId), route: wdHandle, source: SOURCE, runtime: rt,
    executor: EXECUTOR, runtimeEvidence: [], actionOwnership: catalog,
    settlement: { kind: "direct-output", recipient: EXTERNAL_RECIPIENT },
  });
  assert(wdExtLeg?.program, "expected direct-output withdraw leg");
  let wMetaLp = metaLp;
  let wExecPyusd = 100n;
  let wRecPyusd = 0n;
  const wdExec = inspectRuntime(wdExtLeg.program, metaLp, {
    nativeBalance: () => 0n,
    allowance: () => assert.fail("unexpected approval when burning target's own share token"),
    call(c) {
      const tgt = c.target.toLowerCase();
      if (c.static && c.data.startsWith("0x70a08231")) {
        const who = ("0x" + c.data.slice(-40)).toLowerCase();
        if (tgt === CLEAR_META) return u256(who === EXECUTOR ? wMetaLp : 0n);
        if (tgt === PYUSD) return u256(who === EXECUTOR ? wExecPyusd : wRecPyusd);
      }
      assert(!c.static && tgt === CLEAR_META && c.data.startsWith("0x5a88c36a"));
      wMetaLp -= metaLp;
      wRecPyusd += pyusdOut;
      return u256(pyusdOut);
    },
  });
  assert.equal(wdExec.allowances.length, 0);
  assert.equal(wRecPyusd, pyusdOut);
});
