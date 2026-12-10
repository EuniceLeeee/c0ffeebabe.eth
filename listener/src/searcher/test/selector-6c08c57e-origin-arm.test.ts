import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Interface, MaxUint256, toBeHex } from "ethers";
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

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const WETH_ARM = "0x68025a4615407993a680102b08a23a61d11c657c";
const LIDO_ARM = "0x85b78aca6deae198fbf201c82daf6ca21942acc6";
const WETH_ARM_MARKET = "0xe192824f42ae3d643ac867774b45e8d233d86c72";
const LIDO_ARM_MARKET = "0xb7cefe4cb483be80c2963d3d9edb991e69ff39cf";
const ETHERFI_LP = "0x308861a430be4cce5502d0a12724771fc6daf216";

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const EETH = "0x35fa164735182de50811e8e2e824cfb9b6118ac2";
const WEETH = "0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee";
const STETH = "0xae7ab96520de3a18e5e111b5eaab095312d7fe84";
const WSTETH = "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0";

const SOURCE = { number: 26591513, generation: 26591513, hash: toBeHex(26591513, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);
const EXTERNAL_RECIPIENT = addr(0x2222);

const ARM_IFACE = new Interface([
  "function swapExactTokensForTokens(address,address,uint256,uint256,address) returns (uint256[])",
  "function baseAsset() view returns (address)",
  "function liquidityAsset() view returns (address)",
  "function getReserves(address) view returns (uint256,uint256)",
  "function paused() view returns (bool)",
  "function claimDelay() view returns (uint256)",
  "function activeMarket() view returns (address)",
]);
const UNDERLYING_IFACE = new Interface([
  "function liquidityPool() view returns (address)",
  "function eETH() view returns (address)",
  "function stETH() view returns (address)",
]);
const ERC20_IFACE = new Interface([
  "function transfer(address,uint256) returns (bool)",
  "function transferFrom(address,address,uint256) returns (bool)",
]);

function loadFamily() {
  const dirUrl = new URL("../venues/selector-native/selector-6c08c57e-family/", import.meta.url);
  const raw = JSON.parse(readFileSync(new URL("selector-6c08c57e.json", dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  return { dirUrl, definition, rule };
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

test("0x6c08c57e Origin ARM discovery + compose + physical 1-in-1-out across multi-asset WETH ARM & single-asset Lido ARM", () => {
  const f = loadFamily();
  const bot1 = "0xaa700e1ea7dadb5d426fab0b70f88013c2cd13bc";
  const eethIn = 203_239_437_858_368n;
  const wethOut = 202_832_958_982_651n;

  for (const recipient of [bot1, EXTERNAL_RECIPIENT]) {
    const callData = ARM_IFACE.encodeFunctionData("swapExactTokensForTokens", [
      EETH, WETH, eethIn, 0n, recipient,
    ]).toLowerCase();
    const outData = ARM_IFACE.encodeFunctionResult("swapExactTokensForTokens", [[eethIn, wethOut]]).toLowerCase();
    const frames = [
      { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot1, input: "0x00000008", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: bot1, target: WETH_ARM, input: callData, value: "0", output: outData },
      { path: "0,0", ok: true, kind: "call", sender: WETH_ARM, target: EETH, input: ERC20_IFACE.encodeFunctionData("transferFrom", [bot1, WETH_ARM, eethIn]).toLowerCase(), value: "0", output: u256(1n) },
      { path: "0,1", ok: true, kind: "call", sender: WETH_ARM, target: WETH, input: ERC20_IFACE.encodeFunctionData("transfer", [recipient, wethOut]).toLowerCase(), value: "0", output: u256(1n) },
    ];
    const logs = [
      transferLog(0, EETH, bot1, WETH_ARM, eethIn),
      transferLog(1, WETH, WETH_ARM, recipient, wethOut),
    ];

    const discovered = discoverFamilyEventEdges(frames, logs, { "0x6c08c57e": f.rule }, {});
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]!.poolAddress, WETH_ARM);
    assert.equal(discovered[0]!.tokenIn, EETH);
    assert.equal(discovered[0]!.tokenOut, WETH);
    assert.equal(discovered[0]!.amountVenueInRaw, String(eethIn));
    assert.equal(discovered[0]!.amountReceivedOutRaw, String(wethOut));
    assert.equal(verifyDiscoveredEdgePhysical1In1Out(discovered[0]!, createPhysicalTxContext(frames, logs)), null);

    const sqlFrames = frames.map(fr => ({
      ...fr,
      discoveryInput: ["0x6c08c57e", "0x23b872dd", "0xa9059cbb"].includes(fr.input.slice(0, 10)) ? fr.input : null,
      input: fr.input.slice(0, 10),
    }));
    const composed = composeFamilyObservations([], sqlFrames, logs, { "0x6c08c57e": f.rule }, {});
    assert.equal(composed.length, 1);
  }

  // Single-asset Lido ARM stETH -> WETH (tx 0x1b6545dd...)
  const bot2 = "0xe08d97e151473a848c3d9ca3f323cb720472d015";
  const stethIn = 8_589_306_883_606n;
  const stethWethOut = 8_588_137_580_972n;
  const lidoCallData = ARM_IFACE.encodeFunctionData("swapExactTokensForTokens", [
    STETH, WETH, stethIn, 0n, bot2,
  ]).toLowerCase();
  const lidoFrames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot2, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: bot2, target: LIDO_ARM, input: lidoCallData, value: "0", output: "0x" },
    { path: "0,0", ok: true, kind: "call", sender: LIDO_ARM, target: STETH, input: ERC20_IFACE.encodeFunctionData("transferFrom", [bot2, LIDO_ARM, stethIn]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "0,1", ok: true, kind: "call", sender: LIDO_ARM, target: WETH, input: ERC20_IFACE.encodeFunctionData("transfer", [bot2, stethWethOut]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const lidoLogs = [
    transferLog(0, STETH, bot2, LIDO_ARM, stethIn),
    transferLog(1, WETH, LIDO_ARM, bot2, stethWethOut),
  ];
  const lidoDiscovered = discoverFamilyEventEdges(lidoFrames, lidoLogs, { "0x6c08c57e": f.rule }, {});
  assert.equal(lidoDiscovered.length, 1);
  assert.equal(lidoDiscovered[0]!.poolAddress, LIDO_ARM);
  assert.equal(lidoDiscovered[0]!.tokenIn, STETH);
  assert.equal(lidoDiscovered[0]!.tokenOut, WETH);
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(lidoDiscovered[0]!, createPhysicalTxContext(lidoFrames, lidoLogs)), null);

  // Fail-closed: output below minOut must be rejected
  const minFailData = ARM_IFACE.encodeFunctionData("swapExactTokensForTokens", [EETH, WETH, eethIn, wethOut + 1n, bot1]).toLowerCase();
  const minFailFrames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot1, input: "0x00000008", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: bot1, target: WETH_ARM, input: minFailData, value: "0", output: "0x" },
    { path: "0,0", ok: true, kind: "call", sender: WETH_ARM, target: EETH, input: ERC20_IFACE.encodeFunctionData("transferFrom", [bot1, WETH_ARM, eethIn]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "0,1", ok: true, kind: "call", sender: WETH_ARM, target: WETH, input: ERC20_IFACE.encodeFunctionData("transfer", [bot1, wethOut]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  assert.equal(
    discoverFamilyEventEdges(minFailFrames, [transferLog(0, EETH, bot1, WETH_ARM, eethIn), transferLog(1, WETH, WETH_ARM, bot1, wethOut)], { "0x6c08c57e": f.rule }, {}).length,
    0,
  );
});

test("0x6c08c57e Origin ARM identity checks, oracle touch dependencies, and BotVM execution with rebasing 1-wei debit tolerance", async () => {
  const f = loadFamily();
  const multiSupported = new Set([STETH, WSTETH, EETH, WEETH]);

  const makeArmReader = (opts: { kind: "multi" | "single" | "router"; paused?: boolean; claimDelay?: bigint }) =>
    async (reqs: readonly { readonly id: string; readonly to: string; readonly data: string }[]) =>
      reqs.map(r => {
        const sel = r.data.slice(0, 10).toLowerCase();
        const rev = { id: r.id, ok: true as const, source: SOURCE, completion: "reverted" as const, data: "0x", provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) } };
        if (opts.kind === "router") return rev;
        const ok = (data: string) => ({ id: r.id, ok: true as const, source: SOURCE, completion: "returned" as const, data, provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) } });
        if (sel === ARM_IFACE.getFunction("paused")!.selector) return ok(ARM_IFACE.encodeFunctionResult("paused", [opts.paused ?? false]));
        if (sel === ARM_IFACE.getFunction("claimDelay")!.selector) return ok(ARM_IFACE.encodeFunctionResult("claimDelay", [opts.claimDelay ?? 600n]));
        if (sel === ARM_IFACE.getFunction("liquidityAsset")!.selector) return ok(ARM_IFACE.encodeFunctionResult("liquidityAsset", [WETH]));
        if (opts.kind === "single" && sel === ARM_IFACE.getFunction("baseAsset")!.selector) return ok(ARM_IFACE.encodeFunctionResult("baseAsset", [STETH]));
        if (opts.kind === "multi" && sel === ARM_IFACE.getFunction("getReserves")!.selector) {
          const asset = ("0x" + r.data.slice(-40)).toLowerCase();
          if (!multiSupported.has(asset)) return rev;
          return ok(ARM_IFACE.encodeFunctionResult("getReserves", [100n * 10n ** 18n, 10n ** 18n]));
        }
        return rev;
      });

  // Multi-asset WETH ARM: both directions for supported base assets succeed; base->base & paused fail
  for (const base of [EETH, WEETH, STETH, WSTETH]) {
    assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0x6c08c57e", poolAddress: WETH_ARM, tokenIn: base, tokenOut: WETH }, source: SOURCE, readRequests: makeArmReader({ kind: "multi" }) })).matches.length, 1);
    assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0x6c08c57e", poolAddress: WETH_ARM, tokenIn: WETH, tokenOut: base }, source: SOURCE, readRequests: makeArmReader({ kind: "multi" }) })).matches.length, 1);
  }
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0x6c08c57e", poolAddress: WETH_ARM, tokenIn: STETH, tokenOut: EETH }, source: SOURCE, readRequests: makeArmReader({ kind: "multi" }) })).matches.length, 0);
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0x6c08c57e", poolAddress: WETH_ARM, tokenIn: EETH, tokenOut: WETH }, source: SOURCE, readRequests: makeArmReader({ kind: "multi", paused: true }) })).matches.length, 0);

  // Single-asset Lido ARM: both directions succeed; unsupported asset & router fail
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0x6c08c57e", poolAddress: LIDO_ARM, tokenIn: STETH, tokenOut: WETH }, source: SOURCE, readRequests: makeArmReader({ kind: "single" }) })).matches.length, 1);
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0x6c08c57e", poolAddress: LIDO_ARM, tokenIn: WETH, tokenOut: STETH }, source: SOURCE, readRequests: makeArmReader({ kind: "single" }) })).matches.length, 1);
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0x6c08c57e", poolAddress: LIDO_ARM, tokenIn: EETH, tokenOut: WETH }, source: SOURCE, readRequests: makeArmReader({ kind: "single" }) })).matches.length, 0);
  assert.equal((await readSelectorSourceIdentity({ definition: f.definition, edge: { chainId: 1, selector: "0x6c08c57e", poolAddress: addr(0x9999), tokenIn: EETH, tokenOut: WETH }, source: SOURCE, readRequests: makeArmReader({ kind: "router" }) })).matches.length, 0);

  // Oracle touch dependencies across eETH, weETH, wstETH, and activeMarket
  assert(f.definition.oracleTouch, "missing oracleTouch");
  const touches = await resolveSqlOracleTouchDependencies({
    edges: [
      { candidateInstanceKey: "weth-eeth", selector: "0x6c08c57e", poolAddress: WETH_ARM, tokenIn: EETH, tokenOut: WETH },
      { candidateInstanceKey: "weth-weeth", selector: "0x6c08c57e", poolAddress: WETH_ARM, tokenIn: WEETH, tokenOut: WETH },
      { candidateInstanceKey: "weth-wsteth", selector: "0x6c08c57e", poolAddress: WETH_ARM, tokenIn: WSTETH, tokenOut: WETH },
      { candidateInstanceKey: "lido-steth", selector: "0x6c08c57e", poolAddress: LIDO_ARM, tokenIn: STETH, tokenOut: WETH },
    ],
    declarationsBySelector: new Map([["0x6c08c57e", f.definition.oracleTouch]]),
    call: async (toRaw, dataRaw) => {
      const to = toRaw.toLowerCase();
      const data = dataRaw.toLowerCase();
      if (to === WETH_ARM && data === ARM_IFACE.encodeFunctionData("activeMarket").toLowerCase()) {
        return ARM_IFACE.encodeFunctionResult("activeMarket", [WETH_ARM_MARKET]);
      }
      if (to === LIDO_ARM && data === ARM_IFACE.encodeFunctionData("activeMarket").toLowerCase()) {
        return ARM_IFACE.encodeFunctionResult("activeMarket", [LIDO_ARM_MARKET]);
      }
      if ((to === EETH || to === WEETH) && data === UNDERLYING_IFACE.encodeFunctionData("liquidityPool").toLowerCase()) {
        return UNDERLYING_IFACE.encodeFunctionResult("liquidityPool", [ETHERFI_LP]);
      }
      if (to === WEETH && data === UNDERLYING_IFACE.encodeFunctionData("eETH").toLowerCase()) {
        return UNDERLYING_IFACE.encodeFunctionResult("eETH", [EETH]);
      }
      if (to === WSTETH && data === UNDERLYING_IFACE.encodeFunctionData("stETH").toLowerCase()) {
        return UNDERLYING_IFACE.encodeFunctionResult("stETH", [STETH]);
      }
      throw new Error("reverted");
    },
  });
  assert.deepEqual(new Set((touches.get("weth-eeth") ?? []).map(t => t.poolAddress)), new Set([WETH_ARM_MARKET, ETHERFI_LP]));
  assert.deepEqual(new Set((touches.get("weth-weeth") ?? []).map(t => t.poolAddress)), new Set([WETH_ARM_MARKET, ETHERFI_LP, EETH]));
  assert.deepEqual(new Set((touches.get("weth-wsteth") ?? []).map(t => t.poolAddress)), new Set([WETH_ARM_MARKET, STETH]));
  assert.deepEqual(new Set((touches.get("lido-steth") ?? []).map(t => t.poolAddress)), new Set([LIDO_ARM_MARKET]));

  // BotVM execution (self-executor & external recipient, 1-wei rebasing debit rounding)
  const edge = { chainId: 1 as const, selector: "0x6c08c57e", poolAddress: WETH_ARM, tokenIn: EETH, tokenOut: WETH };
  const direct = issueDirectSelectorSourceIdentity({ definition: f.definition, edge, source: SOURCE });
  assert.equal(direct.matches.length, 1, direct.issues.join("; "));
  const trial = compileSqlTrialLegs({ definition: f.definition, edge, source: SOURCE, executor: EXECUTOR, transactionOrigin: ORIGIN, sourceIdentity: direct.matches[0] });
  assert.equal(trial.legs.length, 1, trial.issues.join("; "));

  const reqIn = 203_239_437_858_368n;
  const outWeth = 202_832_958_982_651n;
  let execEeth = reqIn + 100n;
  let execWeth = 0n;
  let execAllowance = 0n;
  let approveCount = 0;
  inspectRuntime(trial.legs[0]!.leg.program, reqIn, {
    nativeBalance: () => 0n,
    allowance(g) { execAllowance = g.amount; },
    call(c) {
      const tgt = c.target.toLowerCase();
      if (c.static && c.data.startsWith("0x70a08231")) return u256(tgt === EETH ? execEeth : execWeth);
      if (c.static && c.data.startsWith("0xdd62ed3e")) return u256(execAllowance);
      if (!c.static && tgt === EETH && c.data.startsWith("0x095ea7b3")) {
        approveCount++;
        execAllowance = BigInt("0x" + c.data.slice(-64));
        return u256(1n);
      }
      assert(!c.static && tgt === WETH_ARM && c.data.startsWith("0x6c08c57e"), `unexpected call ${tgt} ${c.data.slice(0, 10)}`);
      const [, decodedOut, decodedIn, decodedMin, decodedRec] = ARM_IFACE.decodeFunctionData("swapExactTokensForTokens", c.data);
      assert.equal(decodedOut.toLowerCase(), WETH);
      assert.equal(decodedIn, reqIn);
      assert.equal(decodedMin, 1n);
      assert.equal(decodedRec.toLowerCase(), EXECUTOR);
      execEeth -= reqIn - 1n; // 1-wei share-rounding tolerance
      execAllowance = 0n;
      execWeth += outWeth;
      return ARM_IFACE.encodeFunctionResult("swapExactTokensForTokens", [[reqIn, outWeth]]);
    },
  });
  assert.equal(execWeth, outWeth);
  assert.equal(execAllowance, 0n);
  assert(approveCount >= 1);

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
  let extAllow = 0n;
  inspectRuntime(extLeg.program, reqIn, {
    nativeBalance: () => 0n,
    allowance(g) { extAllow = g.amount; },
    call(c) {
      const tgt = c.target.toLowerCase();
      if (c.static && c.data.startsWith("0x70a08231")) {
        const who = ("0x" + c.data.slice(-40)).toLowerCase();
        if (tgt === EETH) return u256(who === EXECUTOR ? extIn : 0n);
        if (tgt === WETH) return u256(who === EXECUTOR ? extExecOut : extRecOut);
      }
      if (c.static && c.data.startsWith("0xdd62ed3e")) return u256(extAllow);
      if (!c.static && tgt === EETH && c.data.startsWith("0x095ea7b3")) {
        extAllow = BigInt("0x" + c.data.slice(-64));
        return u256(1n);
      }
      const [, , , , decodedRec] = ARM_IFACE.decodeFunctionData("swapExactTokensForTokens", c.data);
      assert.equal(decodedRec.toLowerCase(), EXTERNAL_RECIPIENT);
      extIn -= reqIn;
      extAllow = 0n;
      extRecOut += outWeth;
      return ARM_IFACE.encodeFunctionResult("swapExactTokensForTokens", [[reqIn, outWeth]]);
    },
  });
  assert.equal(extRecOut, outWeth);
  assert.equal(extAllow, 0n);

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
        if (c.static && c.data.startsWith("0x70a08231")) return u256(tgt === EETH ? curIn : curOut);
        if (c.static && c.data.startsWith("0xdd62ed3e")) return u256(curAllow);
        if (!c.static && tgt === EETH && c.data.startsWith("0x095ea7b3")) {
          curAllow = BigInt("0x" + c.data.slice(-64));
          return u256(1n);
        }
        curIn -= reqIn + 1n;
        curAllow = 0n;
        curOut += outWeth;
        return ARM_IFACE.encodeFunctionResult("swapExactTokensForTokens", [[reqIn + 1n, outWeth]]);
      },
    });
  }, "uint256-range");
});
