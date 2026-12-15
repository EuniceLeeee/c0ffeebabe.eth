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
const DAI_TO_USDS_TOPIC = "0x23889db6b244d239344deac88ec7781d810b3873fe323939d1ce0e8ac9564235";
const USDS_TO_DAI_TOPIC = "0x9c7bd3b60b7e46fc1d7a38d88b7dd4be0e028b80b706848fc3c065eabc8e6a9b";

const SKY_DAI_USDS = "0x3225737a9bbb6473cb4a45b7244aca2befdb276a";
const SPARK_MIGRATION_ACTIONS = "0xf86141a5657cf52aeb3e30ebcca5ad3a8f714b89";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const USDS = "0xdc035d45d973e3ec169d2276ddab16f1e407384f";
const DAI_JOIN = "0x9759a6ac90977b93b58547b4a71c78317f391a28";
const USDS_JOIN = "0x3c0f895007ca717aa01c8693e59df1e8c3777feb";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

const SOURCE = { number: 26632786, generation: 26632786, hash: toBeHex(26632786, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);
const EXTERNAL_RECIPIENT = addr(0x2222);

const DAI_USDS_IFACE = new Interface([
  "function daiToUsds(address usr, uint256 wad)",
  "function usdsToDai(address usr, uint256 wad)",
  "function migrateDAIToUSDS(address usr, uint256 wad)",
  "function dai() view returns (address)",
  "function usds() view returns (address)",
]);
const ERC20_IFACE = new Interface([
  "function transferFrom(address,address,uint256) returns (bool)",
  "function burn(address,uint256)",
  "function mint(address,uint256)",
]);

function loadFamily(hex: "f2c07aae" | "68f30150" | "b9f8aeb2") {
  const dirUrl = new URL(`../venues/selector-native/selector-${hex}-family/`, import.meta.url);
  const raw = JSON.parse(readFileSync(new URL(`selector-${hex}.json`, dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  return { dirUrl, definition, rule };
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

function convLog(idx: number, topic0: string, pool: string, caller: string, usr: string, wad: bigint) {
  return {
    idx,
    emitter: pool.toLowerCase(),
    topics: [topic0, wordAddr(caller), wordAddr(usr)],
    data: ABI.encode(["uint256"], [wad]).toLowerCase(),
  };
}

for (const spec of [
  {
    hex: "f2c07aae" as const,
    selector: "0xf2c07aae",
    fn: "daiToUsds",
    dirId: "dai-to-usds",
    pool: SKY_DAI_USDS,
    topic0: DAI_TO_USDS_TOPIC as string | null,
    tokenIn: DAI,
    tokenOut: USDS,
    joinIn: DAI_JOIN,
    joinOut: USDS_JOIN,
  },
  {
    hex: "68f30150" as const,
    selector: "0x68f30150",
    fn: "usdsToDai",
    dirId: "usds-to-dai",
    pool: SKY_DAI_USDS,
    topic0: USDS_TO_DAI_TOPIC as string | null,
    tokenIn: USDS,
    tokenOut: DAI,
    joinIn: USDS_JOIN,
    joinOut: DAI_JOIN,
  },
  {
    hex: "b9f8aeb2" as const,
    selector: "0xb9f8aeb2",
    fn: "migrateDAIToUSDS",
    dirId: "dai-to-usds",
    pool: SPARK_MIGRATION_ACTIONS,
    topic0: null,
    tokenIn: DAI,
    tokenOut: USDS,
    joinIn: DAI_JOIN,
    joinOut: USDS_JOIN,
  },
]) {
  test(`${spec.selector} ${spec.fn} discovery + compose + physical 1-in-1-out`, () => {
    const f = loadFamily(spec.hex);
    const caller = "0xaa700e1ea7dadb5d426fab0b70f88013c2cd13bc";
    const recipient = "0xaa700e1ea7dadb5d426fab0b70f88013c2cd13bc";
    const wad = 305_605_421_129_171_467_052n;
    const callData = DAI_USDS_IFACE.encodeFunctionData(spec.fn, [recipient, wad]).toLowerCase();

    const frames = [
      { path: "", ok: true, kind: "call", sender: ORIGIN, target: caller, input: "0x12345678", value: "0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: caller, target: spec.pool, input: callData, value: "0", output: "0x" },
      {
        path: "0,0",
        ok: true,
        kind: "call",
        sender: spec.pool,
        target: spec.tokenIn,
        input: ERC20_IFACE.encodeFunctionData("transferFrom", [caller, spec.pool, wad]).toLowerCase(),
        value: "0",
        output: u256(1n),
      },
      { path: "0,1", ok: true, kind: "call", sender: spec.pool, target: spec.joinIn, input: "0x3b4da69f", value: "0", output: "0x" },
      {
        path: "0,1,0",
        ok: true,
        kind: "call",
        sender: spec.joinIn,
        target: spec.tokenIn,
        input: ERC20_IFACE.encodeFunctionData("burn", [spec.pool, wad]).toLowerCase(),
        value: "0",
        output: "0x",
      },
      { path: "0,2", ok: true, kind: "call", sender: spec.pool, target: spec.joinOut, input: "0xef693bed", value: "0", output: "0x" },
      {
        path: "0,2,0",
        ok: true,
        kind: "call",
        sender: spec.joinOut,
        target: spec.tokenOut,
        input: ERC20_IFACE.encodeFunctionData("mint", [recipient, wad]).toLowerCase(),
        value: "0",
        output: "0x",
      },
    ];
    const logs = [
      transferLog(0, spec.tokenIn, caller, spec.pool, wad),
      transferLog(1, spec.tokenIn, spec.pool, ZeroAddress, wad),
      transferLog(2, spec.tokenOut, ZeroAddress, recipient, wad),
      ...(spec.topic0 ? [convLog(3, spec.topic0, spec.pool, caller, recipient, wad)] : []),
    ];

    const disc = discoverFamilyEventEdges(frames, logs, { [spec.selector]: f.rule }, {});
    assert.equal(disc.length, 1);
    assert.equal(disc[0]!.poolAddress, spec.pool);
    assert.equal(disc[0]!.tokenIn, spec.tokenIn);
    assert.equal(disc[0]!.tokenOut, spec.tokenOut);
    assert.equal(disc[0]!.amountPayerInRaw, String(wad));
    assert.equal(disc[0]!.amountReceivedOutRaw, String(wad));
    assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);

    const allowedInputs = new Set([spec.selector, "0x23b872dd", "0xa9059cbb", "0x095ea7b3", "0x40c10f19", "0x9dc29fac", "0x3b4da69f", "0xef693bed"]);
    const sqlFrames = frames.map((fr) => ({
      ...fr,
      discoveryInput: allowedInputs.has(fr.input.slice(0, 10)) ? fr.input : null,
      discoveryOutput: fr.input.slice(0, 10) === spec.selector ? fr.output : null,
      input: fr.input.slice(0, 10),
    }));
    assert.equal(composeFamilyObservations([], sqlFrames, logs, { [spec.selector]: f.rule }, {}).length, 1);
  });

  test(`${spec.selector} ${spec.fn} identity verification & BotVM exact-clear 1:1 execution`, async () => {
    const f = loadFamily(spec.hex);
    const daiSel = DAI_USDS_IFACE.getFunction("dai")!.selector.toLowerCase();
    const usdsSel = DAI_USDS_IFACE.getFunction("usds")!.selector.toLowerCase();

    const makeReader = () =>
      async (reqs: readonly { readonly id: string; readonly to: string; readonly data: string }[]) =>
        reqs.map((r) => ({
          id: r.id,
          ok: true as const,
          source: SOURCE,
          completion: "returned" as const,
          data: r.data.toLowerCase().startsWith(daiSel)
            ? DAI_USDS_IFACE.encodeFunctionResult("dai", [DAI])
            : r.data.toLowerCase().startsWith(usdsSel)
              ? DAI_USDS_IFACE.encodeFunctionResult("usds", [USDS])
              : "0x",
          provenance: { kind: "local-fixture" as const, fingerprint: toBeHex(1, 32) },
        }));

    const valid = await readSelectorSourceIdentity({
      definition: f.definition,
      edge: { chainId: 1, selector: spec.selector, poolAddress: spec.pool, tokenIn: spec.tokenIn, tokenOut: spec.tokenOut },
      source: SOURCE,
      readRequests: makeReader(),
    });
    assert.equal(valid.matches.length, 1);
    assert.equal(valid.matches[0]!.direction, spec.dirId);

    const invalid = await readSelectorSourceIdentity({
      definition: f.definition,
      edge: { chainId: 1, selector: spec.selector, poolAddress: spec.pool, tokenIn: USDC, tokenOut: spec.tokenOut },
      source: SOURCE,
      readRequests: makeReader(),
    });
    assert.equal(invalid.matches.length, 0);

    for (const recipient of [EXECUTOR, EXTERNAL_RECIPIENT] as const) {
      const amountIn = 500_000_000_000_000_000_000n;
      const edge = {
        chainId: 1 as const,
        selector: spec.selector,
        poolAddress: spec.pool,
        tokenIn: spec.tokenIn,
        tokenOut: spec.tokenOut,
      };
      const issued = await issueSelectorCurrentSourceRoutes({
        catalog,
        definition: f.definition,
        edge,
        source: SOURCE,
        executor: EXECUTOR,
        transactionOrigin: ORIGIN,
        read: async (_to, data) =>
          data.toLowerCase().startsWith(daiSel)
            ? DAI_USDS_IFACE.encodeFunctionResult("dai", [DAI])
            : DAI_USDS_IFACE.encodeFunctionResult("usds", [USDS]),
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
      inspectRuntime(leg.program, amountIn, {
        nativeBalance: () => 0n,
        call(c: any): string {
          const tgt = c.target.toLowerCase();
          if (c.static && c.data.startsWith("0x70a08231")) {
            const who = ("0x" + c.data.slice(-40)).toLowerCase();
            if (tgt === spec.tokenIn) return u256(who === EXECUTOR ? execIn : 0n);
            if (tgt === spec.tokenOut) return u256(who === EXECUTOR ? execOut : who === EXTERNAL_RECIPIENT ? extOut : 0n);
          }
          if (c.static && tgt === spec.tokenIn && c.data.startsWith("0xdd62ed3e")) return u256(allowance);
          if (!c.static && tgt === spec.tokenIn && c.data.startsWith("0x095ea7b3")) {
            allowance = BigInt("0x" + c.data.slice(-64));
            return u256(1n);
          }
          assert(!c.static && tgt === spec.pool && c.data.startsWith(spec.selector));
          const [decUsr, decWad] = DAI_USDS_IFACE.decodeFunctionData(spec.fn, c.data);
          assert.equal(String(decUsr).toLowerCase(), recipient);
          assert.equal(decWad, amountIn);
          assert(allowance >= amountIn);
          execIn -= amountIn;
          allowance -= amountIn;
          if (recipient === EXECUTOR) execOut += amountIn;
          else extOut += amountIn;
          return "0x";
        },
      });
      assert.equal(execIn, 0n);
      assert.equal(allowance, 0n);
      assert.equal(recipient === EXECUTOR ? execOut : extOut, amountIn);

      if (recipient === EXECUTOR) {
        assertRuntimeGuardRejects(() => {
          let bIn = amountIn;
          let bAllow = 0n;
          let bOut = 0n;
          inspectRuntime(leg.program, amountIn, {
            nativeBalance: () => 0n,
            call(c: any): string {
              const tgt = c.target.toLowerCase();
              if (c.static && c.data.startsWith("0x70a08231")) {
                const who = ("0x" + c.data.slice(-40)).toLowerCase();
                if (tgt === spec.tokenIn) return u256(who === EXECUTOR ? bIn : 0n);
                if (tgt === spec.tokenOut) return u256(who === EXECUTOR ? bOut : 0n);
              }
              if (c.static && tgt === spec.tokenIn && c.data.startsWith("0xdd62ed3e")) return u256(bAllow);
              if (!c.static && tgt === spec.tokenIn && c.data.startsWith("0x095ea7b3")) {
                bAllow = BigInt("0x" + c.data.slice(-64));
                return u256(1n);
              }
              bIn -= amountIn - 1n; // wrong debit!
              bAllow -= amountIn - 1n;
              bOut += amountIn;
              return "0x";
            },
          });
        }, "equality");
      }
    }
  });
}
