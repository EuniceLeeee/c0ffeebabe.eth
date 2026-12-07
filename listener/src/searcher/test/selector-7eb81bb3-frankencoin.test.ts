import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Interface, ZeroAddress, toBeHex } from "ethers";
import { inspectRuntime } from "./runtime-program-testkit.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "../venues/production-family-composition.js";
import {
  issueDirectSelectorSourceIdentity,
  readSelectorSourceIdentity,
} from "../venues/selector-source-identity.js";
import { issueSelectorCurrentSourceRoutes } from "../venues/selector-source-issued-route.js";
import {
  createPhysicalTxContext,
  verifyDiscoveredEdgePhysical1In1Out,
} from "../live-conversion-physics.mjs";
import { discoverFamilyEventEdges } from "../../../../scripts/selector-family-event-discovery.mjs";

const addr = (n: number) => toBeHex(n, 20).toLowerCase();
const wordAddr = (a: string) => "0x" + "00".repeat(12) + a.toLowerCase().replace(/^0x/, "");
const u256 = (v: bigint) => toBeHex(v, 32);

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const HUB = "0xde12b620a8a714476a97efd14e6f7180ca653557";
const POSITION = "0x8f13b60bdbbb24c2cf2f738a141d7cbbe8f304cf";
const ZCHF = "0xb58e61c3098d85632df34eecfb899a1ed80921cb";
const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
const CHALLENGE_ID = 21n;
const POOL_ID = `0x${POSITION.slice(2)}0000000000000000${CHALLENGE_ID.toString(16).padStart(8, "0")}`;
const SOURCE = { number: 26575089, generation: 26575089, hash: toBeHex(26575089, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);

const HUB_IFACE = new Interface([
  "function bid(uint32 _challengeNumber, uint256 _size, bool _postponeCollateralReturn)",
  "function zchf() view returns (address)",
  "function challenges(uint256) view returns (address challenger, uint40 start, address position, uint256 size)",
  "function price(uint32) view returns (uint256)",
  "event ChallengeSucceeded(address indexed position, uint256 number, uint256 bid, uint256 acquiredCollateral, uint256 challengeSize)",
]);
const POS_IFACE = new Interface([
  "function collateral() view returns (address)",
]);
const ERC20_IFACE = new Interface([
  "function transferFrom(address,address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
]);

function loadFamily() {
  const dirUrl = new URL("../venues/selector-native/selector-7eb81bb3-family/", import.meta.url);
  const raw = JSON.parse(readFileSync(new URL("selector-7eb81bb3.json", dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  return { dirUrl, definition, rule };
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

test("0x7eb81bb3 Frankencoin discovery admits direct bid + physical 1-in-1-out and rejects postpone=true", async () => {
  const f = loadFamily();
  const { discover } = await import(new URL("discover.mjs", f.dirUrl).href);

  const payer = addr(0x1111);
  const bidSize = 3_127_875n;
  const liqPrice = 394995138888888888888888888858060n;
  const offer = (liqPrice * bidSize) / 10n ** 18n;
  assert.equal(offer, 1235495420052083333333n);

  const inputValid = HUB_IFACE.encodeFunctionData("bid", [CHALLENGE_ID, bidSize, false]).toLowerCase();
  const evValid = HUB_IFACE.encodeEventLog("ChallengeSucceeded", [POSITION, CHALLENGE_ID, offer, bidSize, bidSize]);
  const frames = [
    { path: "", ok: true, kind: "call", sender: payer, target: HUB, input: inputValid, value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: HUB, target: ZCHF, input: ERC20_IFACE.encodeFunctionData("transferFrom", [payer, HUB, offer]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "1", ok: true, kind: "call", sender: HUB, target: POSITION, input: "0x12345678", value: "0", output: "0x" },
    { path: "1,0", ok: true, kind: "call", sender: POSITION, target: WBTC, input: ERC20_IFACE.encodeFunctionData("transfer", [payer, bidSize]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const logs = [
    transferLog(0, ZCHF, payer, HUB, offer),
    transferLog(1, WBTC, POSITION, payer, bidSize),
    { idx: 2, emitter: HUB, topics: evValid.topics.map((t) => t.toLowerCase()), data: evValid.data.toLowerCase() },
  ];

  const discovered = discoverFamilyEventEdges(frames, logs, { "0x7eb81bb3": f.rule }, { "0x7eb81bb3": discover });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0]!.poolAddress, HUB);
  assert.equal(discovered[0]!.poolId, POOL_ID);
  assert.equal(discovered[0]!.tokenIn, ZCHF);
  assert.equal(discovered[0]!.tokenOut, WBTC);
  assert.equal(discovered[0]!.amountPayerInRaw, String(offer));
  assert.equal(discovered[0]!.amountReceivedOutRaw, String(bidSize));

  const physCtx = createPhysicalTxContext(frames, logs);
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(discovered[0]!, physCtx), null);

  // _postponeCollateralReturn = true must be rejected.
  const inputPostpone = HUB_IFACE.encodeFunctionData("bid", [CHALLENGE_ID, bidSize, true]).toLowerCase();
  const rejected = discoverFamilyEventEdges(
    [{ ...frames[0]!, input: inputPostpone }, ...frames.slice(1)],
    logs,
    { "0x7eb81bb3": f.rule },
    { "0x7eb81bb3": discover },
  );
  assert.equal(rejected.length, 0);
});

test("0x7eb81bb3 Frankencoin identity, direct issuance, trial compilation, and BotVM execution (uncapped & capped)", async () => {
  const f = loadFamily();
  const edge = {
    chainId: 1 as const,
    selector: "0x7eb81bb3",
    poolAddress: HUB,
    poolId: POOL_ID,
    poolNamespace: "contract-pool-id",
    tokenIn: ZCHF,
    tokenOut: WBTC,
  };

  const idOk = await readSelectorSourceIdentity({
    definition: f.definition,
    edge,
    source: SOURCE,
    readRequests: async () => [
      {
        id: "identity:ep0",
        ok: true as const,
        source: SOURCE,
        completion: "returned" as const,
        data: HUB_IFACE.encodeFunctionResult("zchf", [ZCHF]),
        provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
      },
    ],
  });
  assert.equal(idOk.matches.length, 1, idOk.issues.join("; "));

  const idMismatch = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { ...edge, tokenIn: WBTC },
    source: SOURCE,
    readRequests: async () => [
      {
        id: "identity:ep0",
        ok: true as const,
        source: SOURCE,
        completion: "returned" as const,
        data: HUB_IFACE.encodeFunctionResult("zchf", [ZCHF]),
        provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
      },
    ],
  });
  assert.equal(idMismatch.matches.length, 0);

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

  const liqPrice = 394995138888888888888888888858060n;
  for (const scenario of [
    { name: "uncapped", challengeSize: 15_363_103n, budget: 1_500n * 10n ** 18n },
    { name: "capped", challengeSize: 2_852_100n, budget: 1_500n * 10n ** 18n },
  ]) {
    const rawSize = (scenario.budget * 10n ** 18n) / liqPrice;
    const expectedBidSize = rawSize < scenario.challengeSize ? rawSize : scenario.challengeSize;
    const expectedOffer = (liqPrice * expectedBidSize) / 10n ** 18n;
    let inBal = scenario.budget * 2n;
    let outBal = 0n;
    const minterImplicitAllowance = 1n << 255n;
    let approveCalls = 0;
    let bidCalls = 0;

    const inspected = inspectRuntime(trial.legs[0]!.leg.program, scenario.budget, {
      nativeBalance: () => 0n,
      call(c) {
        const tgt = c.target.toLowerCase();
        if (c.static && tgt === HUB && c.data.startsWith("0x8f1d3776")) {
          return HUB_IFACE.encodeFunctionResult("challenges", [addr(0x2222), 1000n, POSITION, scenario.challengeSize]);
        }
        if (c.static && tgt === POSITION && c.data.startsWith("0xd8dfeb45")) {
          return POS_IFACE.encodeFunctionResult("collateral", [WBTC]);
        }
        if (c.static && tgt === HUB && c.data.startsWith("0xe6ca1df2")) {
          return HUB_IFACE.encodeFunctionResult("price", [liqPrice]);
        }
        if (c.static && tgt === ZCHF && c.data.startsWith("0x70a08231")) return u256(inBal);
        if (c.static && tgt === ZCHF && c.data.startsWith("0xdd62ed3e")) return u256(minterImplicitAllowance);
        if (c.static && tgt === WBTC && c.data.startsWith("0x70a08231")) return u256(outBal);
        if (!c.static && tgt === ZCHF && c.data.startsWith("0x095ea7b3")) {
          approveCalls++;
          assert.fail(`unexpected ZCHF.approve call for MintingHubV2 minter allowance: ${c.data}`);
        }
        assert(!c.static && tgt === HUB && c.data.startsWith("0x7eb81bb3"), `unexpected call ${tgt} ${c.data.slice(0, 10)}`);
        const parsed = HUB_IFACE.parseTransaction({ data: c.data })!;
        assert.equal(BigInt(parsed.args[0]), CHALLENGE_ID);
        assert.equal(BigInt(parsed.args[1]), expectedBidSize);
        assert.equal(parsed.args[2], false);
        inBal -= expectedOffer;
        outBal += expectedBidSize;
        bidCalls++;
        return "0x";
      },
    });
    assert.equal(approveCalls, 0, scenario.name);
    assert.equal(bidCalls, 1, scenario.name);
    assert(inspected.calls.length >= 5, scenario.name);
    assert.equal(outBal, expectedBidSize, scenario.name);
    assert.equal(inBal, scenario.budget * 2n - expectedOffer, scenario.name);
  }
});
