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
const WETH_DEPOSIT_TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WETH_WITHDRAWAL_TOPIC = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";

const TECTONIC_POOL = "0xa63702cc2bb045a00bb9b61de2de4b4023949297";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const WETH_ASSET_VAULT = "0x1b925f82fb47c99c2990d28ff26abd3c5e995fc0";
const USDC_ASSET_VAULT = "0x543529b62f3920b1b97385adff64dad03fb0397b";
const PRICE_ORACLE = "0x7f8f44149ca085346ece6ada240836d9a14fc92e";
const FEED_PROXY = "0x986b5e1e1755e3c2440e960477f25201b0a8bbd4";
const FEED_AGGREGATOR = "0x26ae9b951f84e6c28f58a92133c30e312d42e0fe";

const SOURCE = { number: 26583976, generation: 26583976, hash: toBeHex(26583976, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);
const EXTERNAL_RECIPIENT = addr(0x2222);

const TECTONIC_IFACE = new Interface([
  "function swapFromETH(address toToken, uint256 minimumToAmount, address to, uint256 deadline) payable",
  "function getWETH() view returns (address)",
  "function paused() view returns (bool)",
  "function assetOf(address) view returns (address)",
  "function getPriceOracle() view returns (address)",
  "event Swap(address indexed sender, address fromToken, address toToken, uint256 fromAmount, uint256 toAmount, address indexed to)",
]);
const ORACLE_IFACE = new Interface([
  "function getSourceOfAsset(address) view returns (address)",
  "function aggregator() view returns (address)",
]);
const WETH_IFACE = new Interface([
  "function deposit() payable",
  "function withdraw(uint256)",
]);
const ERC20_IFACE = new Interface([
  "function transfer(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);

function loadFamily() {
  const dirUrl = new URL("../venues/selector-native/selector-2d59d767-family/", import.meta.url);
  const raw = JSON.parse(readFileSync(new URL("selector-2d59d767.json", dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  return { dirUrl, definition, rule };
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

test("0x2d59d767 Tectonic swapFromETH discovery + compose + physical 1-in-1-out (self & external recipient, preceding WETH.withdraw, and fail-closed rejections)", () => {
  const f = loadFamily();
  const bot = "0xe08d97e151473a848c3d9ca3f323cb720472d015";
  const ethIn = 16_825_698_795_735_043n;
  const usdcOut = 24_252_319n;

  for (const recipient of [bot, EXTERNAL_RECIPIENT]) {
    const callData = TECTONIC_IFACE.encodeFunctionData("swapFromETH", [
      USDC,
      1n,
      recipient,
      1800000000n,
    ]).toLowerCase();
    const swapEvt = TECTONIC_IFACE.encodeEventLog("Swap", [
      bot,
      WETH,
      USDC,
      ethIn,
      usdcOut,
      recipient,
    ]);

    const frames = [
      { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot, input: "0x1d23a9c4", value: "0", output: "0x" },
      {
        path: "0",
        ok: true,
        kind: "call",
        sender: bot,
        target: WETH,
        input: WETH_IFACE.encodeFunctionData("withdraw", [ethIn]).toLowerCase(),
        value: "0",
        output: "0x",
      },
      { path: "0,0", ok: true, kind: "call", sender: WETH, target: bot, input: "0x", value: String(ethIn), output: "0x" },
      { path: "1", ok: true, kind: "call", sender: bot, target: TECTONIC_POOL, input: callData, value: String(ethIn), output: "0x" },
      { path: "1,0", ok: true, kind: "call", sender: TECTONIC_POOL, target: WETH, input: "0xd0e30db0", value: String(ethIn), output: "0x" },
      {
        path: "1,1",
        ok: true,
        kind: "call",
        sender: TECTONIC_POOL,
        target: WETH,
        input: ERC20_IFACE.encodeFunctionData("transfer", [WETH_ASSET_VAULT, ethIn]).toLowerCase(),
        value: "0",
        output: u256(1n),
      },
      { path: "1,2", ok: true, kind: "call", sender: TECTONIC_POOL, target: WETH_ASSET_VAULT, input: "0x16c9e7a0", value: "0", output: "0x" },
      { path: "1,3", ok: true, kind: "call", sender: TECTONIC_POOL, target: USDC_ASSET_VAULT, input: "0x1072cbea", value: "0", output: "0x" },
      {
        path: "1,3,0",
        ok: true,
        kind: "call",
        sender: USDC_ASSET_VAULT,
        target: USDC,
        input: ERC20_IFACE.encodeFunctionData("transfer", [recipient, usdcOut]).toLowerCase(),
        value: "0",
        output: u256(1n),
      },
    ];
    const logs = [
      { idx: 0, emitter: WETH, topics: [WETH_WITHDRAWAL_TOPIC, wordAddr(bot)], data: u256(ethIn) },
      { idx: 1, emitter: WETH, topics: [WETH_DEPOSIT_TOPIC, wordAddr(TECTONIC_POOL)], data: u256(ethIn) },
      transferLog(2, WETH, TECTONIC_POOL, WETH_ASSET_VAULT, ethIn),
      transferLog(3, USDC, USDC_ASSET_VAULT, recipient, usdcOut),
      { idx: 4, emitter: TECTONIC_POOL, topics: swapEvt.topics.map((t) => t.toLowerCase()), data: swapEvt.data.toLowerCase() },
    ];

    const discovered = discoverFamilyEventEdges(frames, logs, { "0x2d59d767": f.rule }, {});
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]!.poolAddress, TECTONIC_POOL);
    assert.equal(discovered[0]!.tokenIn, ZeroAddress);
    assert.equal(discovered[0]!.tokenOut, USDC);
    assert.equal(discovered[0]!.amountVenueInRaw, String(ethIn));
    assert.equal(discovered[0]!.amountPayerInRaw, String(ethIn));
    assert.equal(discovered[0]!.amountPoolOutRaw, String(usdcOut));
    assert.equal(discovered[0]!.amountReceivedOutRaw, String(usdcOut));
    assert.equal(discovered[0]!.receiptIndices, "3,4");

    const physCtx = createPhysicalTxContext(frames, logs);
    assert.equal(verifyDiscoveredEdgePhysical1In1Out(discovered[0]!, physCtx), null);

    // Verify SQL truncated-input + discoveryInput composition path
    const sqlFrames = frames.map((fr) => ({
      ...fr,
      discoveryInput: ["0x2d59d767", "0x23b872dd", "0xa9059cbb"].includes(fr.input.slice(0, 10)) ? fr.input : null,
      input: fr.input.slice(0, 10),
    }));
    const composed = composeFamilyObservations([], sqlFrames, logs, { "0x2d59d767": f.rule }, {});
    assert.equal(composed.length, 1);
    assert.equal(composed[0]!.tokenIn, ZeroAddress);
    assert.equal(composed[0]!.tokenOut, USDC);

    // Negative 1: msg.value != Swap.fromAmount -> rejected
    const badValFrames = frames.map((fr) => (fr.path === "1" ? { ...fr, value: String(ethIn - 1n) } : fr));
    assert.equal(discoverFamilyEventEdges(badValFrames, logs, { "0x2d59d767": f.rule }, {}).length, 0);

    // Negative 2: wrong transfer recipient -> rejected
    const badRecLogs = logs.map((lg) => (lg.idx === 3 ? transferLog(3, USDC, USDC_ASSET_VAULT, addr(0x9999), usdcOut) : lg));
    assert.equal(discoverFamilyEventEdges(frames, badRecLogs, { "0x2d59d767": f.rule }, {}).length, 0);

    // Negative 3: degenerate ETH -> WETH -> rejected
    const wethSwapEvt = TECTONIC_IFACE.encodeEventLog("Swap", [bot, WETH, WETH, ethIn, ethIn, recipient]);
    const wethOutLogs = [
      logs[0]!,
      logs[1]!,
      transferLog(2, WETH, TECTONIC_POOL, recipient, ethIn),
      { idx: 4, emitter: TECTONIC_POOL, topics: wethSwapEvt.topics.map((t) => t.toLowerCase()), data: wethSwapEvt.data.toLowerCase() },
    ];
    assert.equal(discoverFamilyEventEdges(frames, wethOutLogs, { "0x2d59d767": f.rule }, {}).length, 0);
  }
});

test("0x2d59d767 Tectonic reverse-verified identity, direct issuance, oracle touch dependencies, and BotVM execution (self & external recipient)", async () => {
  const f = loadFamily();
  const edge = {
    chainId: 1 as const,
    selector: "0x2d59d767",
    poolAddress: TECTONIC_POOL,
    tokenIn: ZeroAddress,
    tokenOut: USDC,
  };

  const makeIdentityReader = (opts: { weth?: string; paused?: boolean; assetVault?: string }) =>
    async (reqs: readonly { readonly id: string; readonly data: string }[]) =>
      reqs.map((r) => {
        const sel = r.data.slice(0, 10).toLowerCase();
        let data: string;
        if (sel === TECTONIC_IFACE.getFunction("getWETH")!.selector) {
          data = TECTONIC_IFACE.encodeFunctionResult("getWETH", [opts.weth ?? WETH]);
        } else if (sel === TECTONIC_IFACE.getFunction("paused")!.selector) {
          data = TECTONIC_IFACE.encodeFunctionResult("paused", [opts.paused ?? false]);
        } else if (sel === TECTONIC_IFACE.getFunction("assetOf")!.selector) {
          data = TECTONIC_IFACE.encodeFunctionResult("assetOf", [opts.assetVault ?? USDC_ASSET_VAULT]);
        } else {
          throw new Error(`unexpected identity request selector: ${sel}`);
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

  // Positive on-chain identity confirmation
  const idOk = await readSelectorSourceIdentity({
    definition: f.definition,
    edge,
    source: SOURCE,
    readRequests: makeIdentityReader({}),
  });
  assert.equal(idOk.matches.length, 1, idOk.issues.join("; "));

  // Fail-closed: pool paused
  const idPaused = await readSelectorSourceIdentity({
    definition: f.definition,
    edge,
    source: SOURCE,
    readRequests: makeIdentityReader({ paused: true }),
  });
  assert.equal(idPaused.matches.length, 0);

  // Fail-closed: unlisted tokenOut (assetOf == 0x0)
  const idUnlisted = await readSelectorSourceIdentity({
    definition: f.definition,
    edge,
    source: SOURCE,
    readRequests: makeIdentityReader({ assetVault: ZeroAddress }),
  });
  assert.equal(idUnlisted.matches.length, 0);

  // Fail-closed: non-native tokenIn on edge
  const idWrongTokenIn = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { ...edge, tokenIn: WETH },
    source: SOURCE,
    readRequests: makeIdentityReader({}),
  });
  assert.equal(idWrongTokenIn.matches.length, 0);

  // Direct identity issuance & 0-RPC route issuance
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
    read: async () => { throw new Error("unexpected RPC read"); },
    readCode: async () => { throw new Error("unexpected getCode"); },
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

  // Oracle touch dependencies
  assert(f.definition.oracleTouch, "missing oracleTouch");
  const oracleTouches = await resolveSqlOracleTouchDependencies({
    edges: [{ candidateInstanceKey: "tectonic-eth-usdc", ...edge }],
    declarationsBySelector: new Map([["0x2d59d767", f.definition.oracleTouch]]),
    call: async (toRaw, dataRaw) => {
      const to = toRaw.toLowerCase();
      const data = dataRaw.toLowerCase();
      if (to === TECTONIC_POOL && data === TECTONIC_IFACE.encodeFunctionData("getPriceOracle").toLowerCase()) {
        return TECTONIC_IFACE.encodeFunctionResult("getPriceOracle", [PRICE_ORACLE]);
      }
      if (to === TECTONIC_POOL && data === TECTONIC_IFACE.encodeFunctionData("assetOf", [USDC]).toLowerCase()) {
        return TECTONIC_IFACE.encodeFunctionResult("assetOf", [USDC_ASSET_VAULT]);
      }
      if (to === TECTONIC_POOL && data === TECTONIC_IFACE.encodeFunctionData("assetOf", [WETH]).toLowerCase()) {
        return TECTONIC_IFACE.encodeFunctionResult("assetOf", [WETH_ASSET_VAULT]);
      }
      if (to === PRICE_ORACLE && data === ORACLE_IFACE.encodeFunctionData("getSourceOfAsset", [USDC]).toLowerCase()) {
        return ORACLE_IFACE.encodeFunctionResult("getSourceOfAsset", [FEED_PROXY]);
      }
      if (to === FEED_PROXY && data === ORACLE_IFACE.encodeFunctionData("aggregator").toLowerCase()) {
        return ORACLE_IFACE.encodeFunctionResult("aggregator", [FEED_AGGREGATOR]);
      }
      throw new Error("reverted");
    },
  });
  assert.deepEqual(
    new Set((oracleTouches.get("tectonic-eth-usdc") ?? []).map((t) => t.poolAddress)),
    new Set([PRICE_ORACLE, USDC_ASSET_VAULT, WETH_ASSET_VAULT, FEED_PROXY, FEED_AGGREGATOR]),
  );

  // BotVM execution 1: self-recipient ($executor)
  const amountIn = 16_825_698_795_735_043n;
  const expectedUsdc = 24_252_319n;
  let execEthBal = 10n ** 18n;
  let execUsdcBal = 1_000_000n;
  let swapCalls = 0;

  const selfExec = inspectRuntime(trial.legs[0]!.leg.program, amountIn, {
    nativeBalance: () => execEthBal,
    allowance: () => assert.fail("unexpected ERC-20 allowance grant for native ETH input"),
    call(c) {
      const tgt = c.target.toLowerCase();
      if (c.static && tgt === USDC && c.data.startsWith("0x70a08231")) {
        return u256(execUsdcBal);
      }
      assert(!c.static && tgt === TECTONIC_POOL && c.data.startsWith("0x2d59d767"), `unexpected call: ${tgt} ${c.data}`);
      assert.equal(c.value, amountIn);
      const parsed = TECTONIC_IFACE.parseTransaction({ data: c.data, value: c.value })!;
      assert.equal(String(parsed.args[0]).toLowerCase(), USDC);
      assert.equal(BigInt(parsed.args[1]), 1n);
      assert.equal(String(parsed.args[2]).toLowerCase(), EXECUTOR);
      assert.equal(BigInt(parsed.args[3]), MaxUint256);
      execEthBal -= c.value;
      execUsdcBal += expectedUsdc;
      swapCalls++;
      return "0x";
    },
  });
  assert.equal(swapCalls, 1);
  assert.equal(selfExec.allowances.length, 0);
  assert.equal(execUsdcBal, 1_000_000n + expectedUsdc);

  // BotVM execution 2: direct-output to external recipient + unchanged-token guard on $executor
  const alt = issued.alternatives[0]!;
  const routeHandle = alt.instance.routeHandles.find((h) => h.routeKey === alt.routeKey)!;
  const runtime = createStrictCentralAdapterRuntime({
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    provider: {
      call: async () => { throw new Error("unexpected provider.call"); },
      getCode: async () => { throw new Error("unexpected provider.getCode"); },
      getStorage: async () => { throw new Error("unexpected provider.getStorage"); },
    },
    generationFence: { assertCurrent() {} },
  });
  const directOutLeg = buildFamilyRuntimeAmountLeg({
    family: catalog.forFamily(alt.instance.familyId),
    route: routeHandle,
    source: SOURCE,
    runtime,
    executor: EXECUTOR,
    runtimeEvidence: [],
    actionOwnership: catalog,
    settlement: { kind: "direct-output", recipient: EXTERNAL_RECIPIENT },
  });
  assert(directOutLeg?.program, "expected direct-output leg program");

  let extExecEth = 10n ** 18n;
  let extExecUsdc = 5_000_000n;
  let extRecUsdc = 100_000n;
  inspectRuntime(directOutLeg.program, amountIn, {
    nativeBalance: () => extExecEth,
    call(c) {
      const tgt = c.target.toLowerCase();
      if (c.static && tgt === USDC && c.data.startsWith("0x70a08231")) {
        const who = "0x" + c.data.slice(-40).toLowerCase();
        return u256(who === EXECUTOR ? extExecUsdc : extRecUsdc);
      }
      assert(!c.static && tgt === TECTONIC_POOL && c.data.startsWith("0x2d59d767"));
      const parsed = TECTONIC_IFACE.parseTransaction({ data: c.data, value: c.value })!;
      assert.equal(String(parsed.args[2]).toLowerCase(), EXTERNAL_RECIPIENT);
      extExecEth -= c.value;
      extRecUsdc += expectedUsdc;
      return "0x";
    },
  });
  assert.equal(extRecUsdc, 100_000n + expectedUsdc);

  // Guard rejection if $executor's USDC inventory is touched during external-recipient delivery
  assertRuntimeGuardRejects(() => {
    let curEth = 10n ** 18n;
    let curExecUsdc = 5_000_000n;
    let curRecUsdc = 100_000n;
    inspectRuntime(directOutLeg.program, amountIn, {
      nativeBalance: () => curEth,
      call(c) {
        const tgt = c.target.toLowerCase();
        if (c.static && tgt === USDC && c.data.startsWith("0x70a08231")) {
          const who = "0x" + c.data.slice(-40).toLowerCase();
          return u256(who === EXECUTOR ? curExecUsdc : curRecUsdc);
        }
        curEth -= c.value;
        curExecUsdc -= 1n; // illegal drain from executor inventory
        curRecUsdc += expectedUsdc;
        return "0x";
      },
    });
  }, "equality");
});
