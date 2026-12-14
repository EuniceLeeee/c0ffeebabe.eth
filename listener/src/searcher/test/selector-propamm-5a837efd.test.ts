import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, toBeHex } from "ethers";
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
const KIPSELI_SWAP_TOPIC = "0xa441699ef46589494a7167a03b4dc78a5adfb1dbf33323acd42fbdd30a27c5b0";

const KIPSELI_POOL = "0x5cdbe59400cc2efdcc2b54acca4a99fe00dd588c";
const KIPSELI_SWAP_IMPL = "0x054f0377e07d2f460151f935dffc4d880017e63a";
const KIPSELI_ORACLE = "0xc9a956b5196dfe110debe8781857bc8b97d32091";
const KIPSELI_WALLET = "0xbeeb9eee061925cc6d2122f05a4e6536f0feb000";

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";

const SOURCE = { number: 26627607, generation: 26627607, hash: toBeHex(26627607, 32) };
const EXECUTOR = addr(0xe1ec);
const ORIGIN = addr(0x0919);
const EXTERNAL_RECIPIENT = addr(0x2222);

const KIPSELI_IFACE = new Interface([
  "function swap(address tokenIn, uint256 amountIn, address tokenOut, address recipient) returns (uint256 amountOut)",
  "function QUOTE_TOKEN() view returns (address)",
  "function wallet() view returns (address)",
  "function swapImpl() view returns (address)",
]);
const ERC20_IFACE = new Interface([
  "function transfer(address,uint256) returns (bool)",
]);

function loadKipseliFamily() {
  const dirUrl = new URL("../venues/selector-native/selector-5a837efd-family/", import.meta.url);
  const raw = JSON.parse(readFileSync(new URL("selector-5a837efd.json", dirUrl), "utf8"));
  const definition = normalizeSelectorNativeExecutionDefinition(raw);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  return { dirUrl, definition, rule };
}

function transferLog(idx: number, token: string, from: string, to: string, amount: bigint) {
  return { idx, emitter: token.toLowerCase(), topics: [TRANSFER_TOPIC, wordAddr(from), wordAddr(to)], data: u256(amount) };
}

function kipseliSwapLog(
  idx: number,
  tokenIn: string,
  tokenOut: string,
  amountIn: bigint,
  amountOut: bigint,
  recipient: string,
) {
  return {
    idx,
    emitter: KIPSELI_SWAP_IMPL,
    topics: [KIPSELI_SWAP_TOPIC],
    data: ABI.encode(
      ["address", "address", "uint256", "uint256", "uint256", "address", "uint256", "bytes"],
      [tokenIn, tokenOut, amountIn, amountOut, 1_797_239_000n, recipient, 1_797_239_000n, "0x"],
    ).toLowerCase(),
  };
}

test("0x5a837efd Kipseli PropAMM discovery + compose + physical 1-in-1-out (matches real block 26627607 #148 0x29ed06bf...)", () => {
  const f = loadKipseliFamily();
  const bot = "0xaa700e1ea7dadb5d426fab0b70f88013c2cd13bc";
  const wethIn = 3_873_169_550_499_802_112n;
  const usdcOut = 5_679_158_907n;

  const swapCall = KIPSELI_IFACE.encodeFunctionData("swap", [WETH, wethIn, USDC, bot]).toLowerCase();
  const implCall = ("0xcce096f3" +
    ABI.encode(["address", "uint256", "address", "address", "uint256", "bytes"], [
      WETH,
      wethIn,
      USDC,
      bot,
      1_797_239_000n,
      "0x",
    ]).slice(2)).toLowerCase();

  const frames = [
    { path: "", ok: true, kind: "call", sender: ORIGIN, target: bot, input: "0x12345678", value: "0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: bot, target: WETH, input: ERC20_IFACE.encodeFunctionData("transfer", [KIPSELI_POOL, wethIn]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "1", ok: true, kind: "call", sender: bot, target: KIPSELI_POOL, input: swapCall, value: "0", output: u256(usdcOut) },
    { path: "1,0", ok: true, kind: "call", sender: KIPSELI_POOL, target: WETH, input: ERC20_IFACE.encodeFunctionData("transfer", [KIPSELI_SWAP_IMPL, wethIn]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "1,1", ok: true, kind: "call", sender: KIPSELI_POOL, target: KIPSELI_SWAP_IMPL, input: implCall, value: "0", output: u256(usdcOut) },
    { path: "1,1,0", ok: true, kind: "call", sender: KIPSELI_SWAP_IMPL, target: WETH, input: ERC20_IFACE.encodeFunctionData("transfer", [KIPSELI_WALLET, wethIn]).toLowerCase(), value: "0", output: u256(1n) },
    { path: "1,1,1", ok: true, kind: "call", sender: KIPSELI_SWAP_IMPL, target: KIPSELI_WALLET, input: "0x11111111", value: "0", output: "0x" },
    { path: "1,1,1,0", ok: true, kind: "call", sender: KIPSELI_WALLET, target: USDC, input: ERC20_IFACE.encodeFunctionData("transfer", [bot, usdcOut]).toLowerCase(), value: "0", output: u256(1n) },
  ];
  const logs = [
    transferLog(0, WETH, bot, KIPSELI_POOL, wethIn),
    transferLog(1, WETH, KIPSELI_POOL, KIPSELI_SWAP_IMPL, wethIn),
    transferLog(2, WETH, KIPSELI_SWAP_IMPL, KIPSELI_WALLET, wethIn),
    transferLog(3, USDC, KIPSELI_WALLET, bot, usdcOut),
    kipseliSwapLog(4, WETH, USDC, wethIn, usdcOut, bot),
  ];

  const disc = discoverFamilyEventEdges(frames, logs, { "0x5a837efd": f.rule }, {});
  assert.equal(disc.length, 1);
  assert.equal(disc[0]!.poolAddress, KIPSELI_POOL);
  assert.equal(disc[0]!.tokenIn, WETH);
  assert.equal(disc[0]!.tokenOut, USDC);
  assert.equal(disc[0]!.amountPayerInRaw, String(wethIn));
  assert.equal(disc[0]!.amountReceivedOutRaw, String(usdcOut));
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(disc[0]!, createPhysicalTxContext(frames, logs)), null);

  const sqlFrames = frames.map((fr) => ({
    ...fr,
    discoveryInput: ["0x5a837efd", "0x23b872dd", "0xa9059cbb"].includes(fr.input.slice(0, 10)) ? fr.input : null,
    discoveryOutput: fr.input.slice(0, 10) === "0x5a837efd" ? fr.output : null,
    input: fr.input.slice(0, 10),
  }));
  assert.equal(composeFamilyObservations([], sqlFrames, logs, { "0x5a837efd": f.rule }, {}).length, 1);
});

test("0x5a837efd Kipseli PropAMM QUOTE_TOKEN identity, oracle touch dependencies, and BotVM push-transfer execution", async () => {
  const f = loadKipseliFamily();
  const quoteTokHex = KIPSELI_IFACE.encodeFunctionResult("QUOTE_TOKEN", [USDC]);

  const makeReader = (okPool: boolean) =>
    async (reqs: readonly { readonly id: string; readonly to: string; readonly data: string }[]) =>
      reqs.map((r) => {
        const sel = r.data.slice(0, 10).toLowerCase();
        if (okPool && sel === "0x78892cea") {
          return {
            id: r.id,
            ok: true as const,
            source: SOURCE,
            completion: "returned" as const,
            data: quoteTokHex,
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

  const b2q = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: "0x5a837efd", poolAddress: KIPSELI_POOL, tokenIn: WETH, tokenOut: USDC },
    source: SOURCE,
    readRequests: makeReader(true),
  });
  assert.equal(b2q.matches.length, 1);
  assert.equal(b2q.matches[0]!.direction, "kipseli-base-to-quote");

  const q2b = await readSelectorSourceIdentity({
    definition: f.definition,
    edge: { chainId: 1, selector: "0x5a837efd", poolAddress: KIPSELI_POOL, tokenIn: USDC, tokenOut: WBTC },
    source: SOURCE,
    readRequests: makeReader(true),
  });
  assert.equal(q2b.matches.length, 1);
  assert.equal(q2b.matches[0]!.direction, "kipseli-quote-to-base");

  // Non-quote-pair (WETH -> WBTC without QUOTE_TOKEN) must reject
  assert.equal(
    (
      await readSelectorSourceIdentity({
        definition: f.definition,
        edge: { chainId: 1, selector: "0x5a837efd", poolAddress: KIPSELI_POOL, tokenIn: WETH, tokenOut: WBTC },
        source: SOURCE,
        readRequests: makeReader(true),
      })
    ).matches.length,
    0,
  );

  // Oracle touch dependencies bind 0xc9a956b5..., wallet 0xbeeb9eee..., and swapImpl 0x054f0377...
  assert(f.definition.oracleTouch, "missing 0x5a837efd oracleTouch");
  const touches = await resolveSqlOracleTouchDependencies({
    edges: [
      { candidateInstanceKey: "kipseli-weth-usdc", selector: "0x5a837efd", poolAddress: KIPSELI_POOL, tokenIn: WETH, tokenOut: USDC },
    ],
    declarationsBySelector: new Map([["0x5a837efd", f.definition.oracleTouch]]),
    call: async (_to, data) => {
      const sel = data.slice(0, 10).toLowerCase();
      if (sel === "0xcd46faa8") return wordAddr(KIPSELI_ORACLE);
      if (sel === "0x521eb273") return wordAddr(KIPSELI_WALLET);
      if (sel === "0xc405e442") return wordAddr(KIPSELI_SWAP_IMPL);
      return "0x" + "00".repeat(32);
    },
  });
  assert.deepEqual(
    new Set((touches.get("kipseli-weth-usdc") ?? []).map((t) => t.poolAddress)),
    new Set([KIPSELI_ORACLE, KIPSELI_WALLET, KIPSELI_SWAP_IMPL]),
  );

  // BotVM execution in both directions + direct-output + return mismatch guard
  for (const [tokenIn, tokenOut, amountIn, amountOut, recipient] of [
    [WETH, USDC, 100_000_000_000_000_000n, 146_629_336n, EXECUTOR],
    [USDC, WETH, 146_629_336n, 99_900_000_000_000_000n, EXECUTOR],
    [WETH, USDC, 100_000_000_000_000_000n, 146_629_336n, EXTERNAL_RECIPIENT],
  ] as const) {
    const edge = { chainId: 1 as const, selector: "0x5a837efd", poolAddress: KIPSELI_POOL, tokenIn, tokenOut };
    const issued = await issueSelectorCurrentSourceRoutes({
      catalog,
      definition: f.definition,
      edge,
      source: SOURCE,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      read: async (to, data) => {
        assert.equal(to.toLowerCase(), KIPSELI_POOL);
        assert.equal(data.slice(0, 10).toLowerCase(), "0x78892cea");
        return quoteTokHex;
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
    let poolIn = 0n;
    let execOut = 0n;
    let extOut = 0n;
    const host = {
      nativeBalance: () => 0n,
      call(c: any): string {
        const tgt = c.target.toLowerCase();
        if (c.static && c.data.startsWith("0x70a08231")) {
          const who = ("0x" + c.data.slice(-40)).toLowerCase();
          if (tgt === tokenIn) return u256(who === EXECUTOR ? execIn : who === KIPSELI_POOL ? poolIn : 0n);
          if (tgt === tokenOut) return u256(who === EXECUTOR ? execOut : who === EXTERNAL_RECIPIENT ? extOut : 0n);
        }
        if (!c.static && tgt === tokenIn && c.data.startsWith("0xa9059cbb")) {
          const [to, amt] = ERC20_IFACE.decodeFunctionData("transfer", c.data);
          assert.equal(String(to).toLowerCase(), KIPSELI_POOL);
          assert.equal(amt, amountIn);
          execIn -= amt;
          poolIn += amt;
          return u256(1n);
        }
        assert(!c.static && tgt === KIPSELI_POOL && c.data.startsWith("0x5a837efd"), `unexpected call ${tgt} ${c.data.slice(0, 10)}`);
        const [decIn, decAmt, decOut, decRec] = KIPSELI_IFACE.decodeFunctionData("swap", c.data);
        assert.equal(String(decIn).toLowerCase(), tokenIn);
        assert.equal(decAmt, amountIn);
        assert.equal(String(decOut).toLowerCase(), tokenOut);
        assert.equal(String(decRec).toLowerCase(), recipient);
        assert.equal(poolIn, amountIn, "input token must be pushed to Kipseli before swap()");
        if (recipient === EXECUTOR) execOut += amountOut;
        else extOut += amountOut;
        return KIPSELI_IFACE.encodeFunctionResult("swap", [amountOut]);
      },
    };
    inspectRuntime(leg.program, amountIn, host);
    assert.equal(execIn, 0n);
    assert.equal(recipient === EXECUTOR ? execOut : extOut, amountOut);

    // Guard rejects if delivered balance is 1 wei less than returned amountOut
    if (recipient === EXECUTOR) {
      assertRuntimeGuardRejects(() => {
        let bExecIn = amountIn;
        let bExecOut = 0n;
        inspectRuntime(leg.program, amountIn, {
          nativeBalance: () => 0n,
          call(c: any): string {
            const tgt = c.target.toLowerCase();
            if (c.static && c.data.startsWith("0x70a08231")) {
              const who = ("0x" + c.data.slice(-40)).toLowerCase();
              if (tgt === tokenIn) return u256(who === EXECUTOR ? bExecIn : 0n);
              if (tgt === tokenOut) return u256(who === EXECUTOR ? bExecOut : 0n);
            }
            if (!c.static && tgt === tokenIn && c.data.startsWith("0xa9059cbb")) {
              bExecIn -= amountIn;
              return u256(1n);
            }
            bExecOut += amountOut - 1n;
            return KIPSELI_IFACE.encodeFunctionResult("swap", [amountOut]);
          },
        });
      }, "equality");
    }
  }
});
