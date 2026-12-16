import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, toBeHex } from "ethers";
import { inspectRuntime } from "./runtime-program-testkit.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "../venues/production-family-composition.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { buildFamilyRuntimeAmountLeg } from "../venues/adapter-family-runtime.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
import { issueDirectSelectorSourceIdentity } from "../venues/selector-source-identity.js";
import { issueSqlFamilyAlternatives } from "../venues/selector-native-sql-live-materializer.js";
import { collectCandidateImmutableTopologyCalls, isImmutableTopologyStaticCall } from "../venues/declarative-immutable-topology.js";
import { createSelectorCurrentSourceRouteCache } from "../venues/selector-source-issued-route.js";
import { readSelectorProgramSourcesSync } from "../build-selector-execution-source.js";
import { selectExecutionPrograms } from "../venues/selector-program-role.js";

const EXECUTOR = "0x0000000000000000000000000000000000e1ec01";
const ORIGIN = "0x0000000000000000000000000000000000011901";
const METAREGISTRY = "0xf98b45fa17de75fb1ad0e7afd971b0ca00e379fc";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
const POOL = "0x00000000000000000000000000000000000c0001";
const SOURCE = { number: 26_500_000, hash: "0x" + "aa".repeat(32), generation: 26_500_000 };
const ABI = AbiCoder.defaultAbiCoder();

function loadDef(tag: string) {
  const familyDir = new URL(`../venues/selector-native/selector-${tag}-family/`, import.meta.url);
  const def = normalizeSelectorNativeExecutionDefinition(
    JSON.parse(readFileSync(new URL(`selector-${tag}.json`, familyDir), "utf8")),
  );
  const sources = readSelectorProgramSourcesSync(familyDir).filter(p => p.enabled !== false);
  const execEntries = selectExecutionPrograms(def);
  assert.equal(sources.length, execEntries.length);
  const byId = new Map(execEntries.map((e, i) => [String(sources[i]!.id), e]));
  const idByKey = new Map(execEntries.map((e, i) => [e.programKey, String(sources[i]!.id)]));
  return { def, byId, idByKey };
}

test("immutable topology allowlist excludes dynamic balance/reserve/preview/fee reads", () => {
  assert.equal(isImmutableTopologyStaticCall(POOL, POOL, "function coins(uint256) view returns (address)"), true);
  assert.equal(isImmutableTopologyStaticCall(POOL, POOL, "function coins(int128) view returns (address)"), true);
  assert.equal(isImmutableTopologyStaticCall(POOL, POOL, "function underlying_coins(uint256) view returns (address)"), true);
  assert.equal(isImmutableTopologyStaticCall(POOL, POOL, "function base_pool() view returns (address)"), true);
  assert.equal(isImmutableTopologyStaticCall(POOL, POOL, "function to18ConversionFactor() view returns (uint256)"), true);
  assert.equal(isImmutableTopologyStaticCall(METAREGISTRY, POOL, "function get_underlying_coins(address) view returns (address,address,address,address,address,address,address,address)"), true);
  assert.equal(isImmutableTopologyStaticCall(METAREGISTRY, POOL, "function get_registry_handlers_from_pool(address) view returns (address,address,address,address,address,address,address,address,address,address)"), true);

  // Dynamic / mutable / foreign calls MUST NEVER be folded
  assert.equal(isImmutableTopologyStaticCall(POOL, POOL, "function getReserves() view returns (uint112,uint112,uint32)"), false);
  assert.equal(isImmutableTopologyStaticCall(USDC, POOL, "function balanceOf(address) view returns (uint256)"), false);
  assert.equal(isImmutableTopologyStaticCall(POOL, POOL, "function tout() view returns (uint256)"), false);
  assert.equal(isImmutableTopologyStaticCall(POOL, POOL, "function previewDeposit(uint256) view returns (uint256)"), false);
  assert.equal(isImmutableTopologyStaticCall(POOL, POOL, "function previewRedeem(uint256) view returns (uint256)"), false);
  assert.equal(isImmutableTopologyStaticCall(USDC, POOL, "function allowance(address,address) view returns (uint256)"), false);
  assert.equal(isImmutableTopologyStaticCall("0x000000000000000000000000000000000000dead", POOL, "function coins(uint256) view returns (address)"), false);
});

test("Curve 0x3df02124 folds coins() + pairIndices + approval checks while keeping identical swap & balanceOf conservation", async () => {
  const { def, byId, idByKey } = loadDef("3df02124");
  const edge = { chainId: 1 as const, selector: "0x3df02124", poolAddress: POOL, tokenIn: DAI, tokenOut: WBTC };
  const identity = issueDirectSelectorSourceIdentity({ definition: def, edge, source: SOURCE });
  assert.equal(identity.matches.length, 1);

  const specs = collectCandidateImmutableTopologyCalls({ definition: def, edge, executor: EXECUTOR, transactionOrigin: ORIGIN });
  assert(specs.length >= 3);

  const iface = new Interface([
    "function coins(uint256) view returns (address)",
    "function coins(int128) view returns (address)",
    "function exchange(int128,int128,uint256,uint256)",
    "function balanceOf(address) view returns (uint256)",
    "function approve(address,uint256) returns (bool)",
  ]);
  const folded = new Map<string, "reverted" | string>();
  for (const s of specs) {
    const parsed = iface.parseTransaction({ data: s.calldata })!;
    const idx = Number(parsed.args[0]);
    const coin = idx === 0 ? DAI : idx === 1 ? USDC : WBTC;
    folded.set(`${s.target}:${s.calldata}`, ABI.encode(["address"], [coin]).toLowerCase());
  }

  const prog3 = byId.get("curve-exchange-3coin")!;
  const noRpc = async (): Promise<never> => { throw new Error("unexpected RPC"); };
  const res = await issueSqlFamilyAlternatives({
    catalog,
    definition: def,
    edge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    sourceIdentity: identity.matches[0],
    programKey: prog3.programKey,
    read: noRpc,
    readCode: noRpc,
    liveOptimization: { foldedStaticCallResults: folded, streamlineExactClearApproval: true },
  });
  assert.equal(res.alternatives.length, 1, res.issues.join("; "));
  const alt = res.alternatives[0]!;
  assert.equal(idByKey.get(alt.programKey), "curve-exchange-3coin");

  // Streamlined standard ERC-20 + folded topology: ZERO coins(), ZERO allowance(), ONE approve(amountIn) + balanceOf(before/after)
  let walletIn = 5000n, walletOut = 0n, approveCalls: bigint[] = [], swapArgs: unknown[] = [];
  inspectRuntime(alt.program, 1000n, {
    nativeBalance: () => 0n,
    call(c) {
      if (c.target.toLowerCase() === POOL && c.data.startsWith("0x3df02124")) {
        const parsed = iface.parseTransaction({ data: c.data })!;
        swapArgs = [...parsed.args];
        walletIn -= 1000n;
        walletOut += 990n;
        return "0x";
      }
      const parsed = iface.parseTransaction({ data: c.data })!;
      if (parsed.name === "balanceOf") return toBeHex(c.target.toLowerCase() === DAI ? walletIn : walletOut, 32);
      if (parsed.name === "approve") { approveCalls.push(BigInt(parsed.args[1])); return toBeHex(1, 32); }
      throw new Error(`unexpected external call during folded execution: ${parsed.name}`);
    },
  });
  assert.deepEqual(approveCalls, [1000n]);
  assert.deepEqual(swapArgs, [0n, 2n, 1000n, 1n]);

  // Verify outer balanceOf conservation STILL catches short delivery
  assert.throws(() => inspectRuntime(alt.program, 1000n, {
    nativeBalance: () => 0n,
    call(c) {
      if (c.target.toLowerCase() === POOL && c.data.startsWith("0x3df02124")) {
        walletIn -= 1000n;
        walletOut += 0n; // zero output -> must fail balanceOf conservation!
        return "0x";
      }
      const parsed = iface.parseTransaction({ data: c.data })!;
      if (parsed.name === "balanceOf") return toBeHex(c.target.toLowerCase() === DAI ? walletIn : walletOut, 32);
      if (parsed.name === "approve") return toBeHex(1, 32);
      throw new Error(`unexpected call: ${parsed.name}`);
    },
  }));
});

test("USDT exact-clear retains pre/post approve(0) while omitting allowance() reads", async () => {
  const { def, byId } = loadDef("3df02124");
  const edge = { chainId: 1 as const, selector: "0x3df02124", poolAddress: POOL, tokenIn: USDT, tokenOut: USDC };
  const identity = issueDirectSelectorSourceIdentity({ definition: def, edge, source: SOURCE });
  const specs = collectCandidateImmutableTopologyCalls({ definition: def, edge, executor: EXECUTOR, transactionOrigin: ORIGIN });
  const iface = new Interface([
    "function coins(uint256) view returns (address)",
    "function exchange(int128,int128,uint256,uint256)",
    "function balanceOf(address) view returns (uint256)",
    "function approve(address,uint256) returns (bool)",
  ]);
  const folded = new Map<string, "reverted" | string>();
  for (const s of specs) {
    try {
      const parsed = iface.parseTransaction({ data: s.calldata });
      if (parsed) folded.set(`${s.target}:${s.calldata}`, ABI.encode(["address"], [Number(parsed.args[0]) === 0 ? USDC : USDT]).toLowerCase());
    } catch { folded.set(`${s.target}:${s.calldata}`, "reverted"); }
  }
  const prog2 = byId.get("curve-exchange")!;
  const res = await issueSqlFamilyAlternatives({
    catalog, definition: def, edge, source: SOURCE, executor: EXECUTOR, transactionOrigin: ORIGIN,
    sourceIdentity: identity.matches[0], programKey: prog2.programKey,
    read: async () => { throw new Error("unexpected RPC"); }, readCode: async () => { throw new Error("unexpected code"); },
    liveOptimization: { foldedStaticCallResults: folded, streamlineExactClearApproval: true },
  });
  const approveAmts: bigint[] = [];
  let walletIn = 2000n, walletOut = 0n;
  inspectRuntime(res.alternatives[0]!.program, 500n, {
    nativeBalance: () => 0n,
    call(c) {
      if (c.target.toLowerCase() === POOL && c.data.startsWith("0x3df02124")) {
        walletIn -= 500n; walletOut += 499n; return "0x";
      }
      const parsed = iface.parseTransaction({ data: c.data })!;
      if (parsed.name === "balanceOf") return toBeHex(c.target.toLowerCase() === USDT ? walletIn : walletOut, 32);
      if (parsed.name === "approve") { approveAmts.push(BigInt(parsed.args[1])); return toBeHex(1, 32); }
      throw new Error(`unexpected call: ${parsed.name}`);
    },
  });
  assert.deepEqual(approveAmts, [0n, 500n, 0n]);
});

test("0xa6417ed6 MetaRegistry 3coin/4coin folds checks so mismatched pool cleanly rejects during issue", async () => {
  const { def, idByKey } = loadDef("a6417ed6");
  const edge = { chainId: 1 as const, selector: "0xa6417ed6", poolAddress: POOL, tokenIn: DAI, tokenOut: WBTC };
  const identity = issueDirectSelectorSourceIdentity({ definition: def, edge, source: SOURCE });
  const specs = collectCandidateImmutableTopologyCalls({ definition: def, edge, executor: EXECUTOR, transactionOrigin: ORIGIN });
  const mrIface = new Interface([
    "function get_registry_handlers_from_pool(address) view returns (address,address,address,address,address,address,address,address,address,address)",
    "function get_underlying_coins(address) view returns (address,address,address,address,address,address,address,address)",
  ]);
  const folded = new Map<string, "reverted" | string>();
  const ZERO = "0x0000000000000000000000000000000000000000";
  for (const s of specs) {
    if (s.target === METAREGISTRY) {
      if (s.calldata.startsWith("0x26925fd1")) {
        folded.set(`${s.target}:${s.calldata}`, ABI.encode(Array(10).fill("address"), [DAI, ZERO, ZERO, ZERO, ZERO, ZERO, ZERO, ZERO, ZERO, ZERO]).toLowerCase());
      } else if (s.calldata.startsWith("0xa77576ef")) {
        // 4-coin pool (c3 != 0)
        folded.set(`${s.target}:${s.calldata}`, ABI.encode(Array(8).fill("address"), [DAI, USDC, USDT, WBTC, ZERO, ZERO, ZERO, ZERO]).toLowerCase());
      }
    } else {
      folded.set(`${s.target}:${s.calldata}`, "reverted");
    }
  }
  const res = await issueSqlFamilyAlternatives({
    catalog, definition: def, edge, source: SOURCE, executor: EXECUTOR, transactionOrigin: ORIGIN,
    sourceIdentity: identity.matches[0],
    read: async () => { throw new Error("unexpected RPC"); }, readCode: async () => { throw new Error("unexpected code"); },
    liveOptimization: { foldedStaticCallResults: folded, streamlineExactClearApproval: true },
  });
  // Only curve-metaregistry-4coin should survive static folding checks!
  assert.equal(res.alternatives.length, 1, res.issues.join("; "));
  assert.equal(idByKey.get(res.alternatives[0]!.programKey), "curve-metaregistry-4coin");
});

test("createSelectorCurrentSourceRouteCache reuses immutable independentIdentity across blocks without repeating RPC", async () => {
  const { def } = loadDef("022c0d9f");
  const edge = { chainId: 1 as const, selector: "0x022c0d9f", poolAddress: POOL, tokenIn: DAI, tokenOut: USDC };
  const iface = new Interface(["function token0() view returns (address)", "function token1() view returns (address)"]);
  let rpcCount = 0;
  const cache = createSelectorCurrentSourceRouteCache();
  const read = async (_to: string, data: string) => {
    rpcCount++;
    if (data.startsWith("0x0dfe1681")) return ABI.encode(["address"], [DAI]).toLowerCase();
    if (data.startsWith("0xd21220a7")) return ABI.encode(["address"], [USDC]).toLowerCase();
    throw new Error("unexpected call");
  };
  const readCode = async () => "0x6000";
  const r1 = await cache({
    catalog, definition: def, edge,
    source: SOURCE,
    executor: EXECUTOR, transactionOrigin: ORIGIN, read, readCode,
  });
  assert.equal(r1.alternatives.length, 1);
  const firstCount = rpcCount;
  assert(firstCount >= 2);

  // Next block (block number incremented): independentIdentity re-stamped with 0 new RPC calls!
  const r2 = await cache({
    catalog, definition: def, edge,
    source: { number: SOURCE.number + 1, hash: "0x" + "bb".repeat(32), generation: SOURCE.generation + 1 },
    executor: EXECUTOR, transactionOrigin: ORIGIN, read, readCode,
  });
  assert.equal(r2.alternatives.length, 1);
  assert.equal(rpcCount, firstCount);
});

test("Astra Selective Fix #2: compileSqlTrialLegs with streamlineExactClearApproval removes redundant approve(0)+allowance() on WETH 0xdf791e50 while preserving USDT 0->amt->0 and boundary checks, and route cache isolates liveOptimization flags", async () => {
  const { compileSqlTrialLegs } = await import("../venues/selector-native-sql-trial.js");
  const { def } = loadDef("df791e50");
  const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const SYN_ETH = "0x0000000000000000000000000000000000005e71";
  const SYNTH_POOL = "0x8d6ce71a20420000000000000000000000000001";
  const wethEdge = {
    chainId: 1 as const,
    selector: "0xdf791e50",
    poolAddress: SYNTH_POOL,
    tokenIn: WETH,
    tokenOut: SYN_ETH,
  };
  const usdtEdge = {
    chainId: 1 as const,
    selector: "0xdf791e50",
    poolAddress: SYNTH_POOL,
    tokenIn: USDT,
    tokenOut: SYN_ETH,
  };
  const wethId = issueDirectSelectorSourceIdentity({ definition: def, edge: wethEdge, source: SOURCE });
  const usdtId = issueDirectSelectorSourceIdentity({ definition: def, edge: usdtEdge, source: SOURCE });
  assert.equal(wethId.matches.length, 1);
  assert.equal(usdtId.matches.length, 1);

  const baselineWeth = compileSqlTrialLegs({
    definition: def,
    edge: wethEdge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    sourceIdentity: wethId.matches[0]!,
  });
  const streamlinedWeth = compileSqlTrialLegs({
    definition: def,
    edge: wethEdge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    sourceIdentity: wethId.matches[0]!,
    liveOptimization: { streamlineExactClearApproval: true },
  });
  const streamlinedUsdt = compileSqlTrialLegs({
    definition: def,
    edge: usdtEdge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    sourceIdentity: usdtId.matches[0]!,
    liveOptimization: { streamlineExactClearApproval: true },
  });
  assert.equal(baselineWeth.legs.length, 1);
  assert.equal(streamlinedWeth.legs.length, 1);
  assert.equal(streamlinedUsdt.legs.length, 1);

  const countProgramCalls = (programHex: string, tokenAddr: string, isFullSpend: boolean) => {
    const erc20 = new Interface([
      "function approve(address,uint256) returns (bool)",
      "function allowance(address,address) view returns (uint256)",
      "function balanceOf(address) view returns (uint256)",
    ]);
    let approves: bigint[] = [];
    let allowanceReads = 0;
    let balanceReads = 0;
    let walletIn = 5000n;
    let walletOut = 0n;
    let currentAllowance = 0n;
    inspectRuntime(programHex, 1000n, {
      nativeBalance: () => 0n,
      call(c) {
        if (c.target.toLowerCase() === SYNTH_POOL && c.data.startsWith("0xdf791e50")) {
          if (isFullSpend) {
            walletIn -= 1000n;
            currentAllowance = currentAllowance >= 1000n ? currentAllowance - 1000n : 0n;
          }
          walletOut += 990n;
          return ABI.encode(["uint256"], [990n]);
        }
        const parsed = erc20.parseTransaction({ data: c.data })!;
        if (parsed.name === "approve") {
          const amt = BigInt(parsed.args[1]);
          approves.push(amt);
          currentAllowance = amt;
          return toBeHex(1, 32);
        }
        if (parsed.name === "allowance") {
          allowanceReads++;
          return toBeHex(currentAllowance, 32);
        }
        if (parsed.name === "balanceOf") {
          balanceReads++;
          return toBeHex(c.target.toLowerCase() === tokenAddr.toLowerCase() ? walletIn : walletOut, 32);
        }
        throw new Error(`unexpected call: ${parsed.name}`);
      },
    });
    return { approves, allowanceReads, balanceReads, endingAllowance: currentAllowance };
  };

  const baseObs = countProgramCalls(baselineWeth.legs[0]!.leg.program, WETH, true);
  const optWethObs = countProgramCalls(streamlinedWeth.legs[0]!.leg.program, WETH, true);
  const optUsdtObs = countProgramCalls(streamlinedUsdt.legs[0]!.leg.program, USDT, true);

  // Baseline WETH exact-clear emits 3x approve(0, amt, 0) + 3x allowance() static checks
  assert.deepEqual(baseObs.approves, [0n, 1000n, 0n]);
  assert.equal(baseObs.allowanceReads, 3);

  // Streamlined WETH exact-clear emits ONLY 1x approve(amt) + 0x allowance(), ends with 0 allowance,
  // and keeps all per-leg debit/credit balanceOf boundary checks intact (NO persistentEnsureAllowance, NO boundary elision!)
  assert.deepEqual(optWethObs.approves, [1000n]);
  assert.equal(optWethObs.allowanceReads, 0);
  assert.equal(optWethObs.endingAllowance, 0n);
  assert.equal(
    optWethObs.balanceReads,
    baseObs.balanceReads,
    "per-leg debit/credit balanceOf boundary checks must stay 100% intact",
  );

  // Streamlined USDT MUST preserve all 3 approve(0 -> amt -> 0) calls (skipping only redundant allowance() checks)
  assert.deepEqual(optUsdtObs.approves, [0n, 1000n, 0n]);
  assert.equal(optUsdtObs.allowanceReads, 0);
  assert.equal(optUsdtObs.endingAllowance, 0n);

  // Verify createSelectorCurrentSourceRouteCache isolates distinct liveOptimization flag sets
  // (using catalog-enabled Curve 0x3df02124 so full issueSqlFamilyAlternatives executes end-to-end)
  const curve = loadDef("3df02124");
  const prog3 = curve.byId.get("curve-exchange-3coin")!;
  const curveEdge = { chainId: 1 as const, selector: "0x3df02124", poolAddress: POOL, tokenIn: DAI, tokenOut: WBTC };
  const iface3 = new Interface(["function coins(uint256) view returns (address)"]);
  const folded3 = new Map<string, string>([
    [`${POOL}:${iface3.encodeFunctionData("coins", [0]).toLowerCase()}`, ABI.encode(["address"], [DAI]).toLowerCase()],
    [`${POOL}:${iface3.encodeFunctionData("coins", [1]).toLowerCase()}`, ABI.encode(["address"], [USDC]).toLowerCase()],
    [`${POOL}:${iface3.encodeFunctionData("coins", [2]).toLowerCase()}`, ABI.encode(["address"], [WBTC]).toLowerCase()],
  ]);
  const cache = createSelectorCurrentSourceRouteCache();
  const noRpc = async (): Promise<never> => { throw new Error("unexpected RPC"); };
  const onlyStreamline = await cache({
    catalog,
    definition: curve.def,
    edge: curveEdge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    directExecution: true,
    programKey: prog3.programKey,
    read: noRpc,
    readCode: noRpc,
    liveOptimization: { foldedStaticCallResults: folded3, streamlineExactClearApproval: true },
  });
  const fullLiveOpt = await cache({
    catalog,
    definition: curve.def,
    edge: curveEdge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    directExecution: true,
    programKey: prog3.programKey,
    read: noRpc,
    readCode: noRpc,
    liveOptimization: {
      foldedStaticCallResults: folded3,
      streamlineExactClearApproval: true,
      persistentEnsureAllowance: true,
      elideEnclosingFlowBoundaryChecks: true,
    },
  });
  assert.equal(onlyStreamline.alternatives.length, 1, onlyStreamline.issues.join("; "));
  assert.equal(fullLiveOpt.alternatives.length, 1, fullLiveOpt.issues.join("; "));
  const progStreamline = onlyStreamline.alternatives[0]!.program;
  const progFull = fullLiveOpt.alternatives[0]!.program;
  // Streamline-only keeps per-leg balanceOf boundary checks and approve(amountIn);
  // full liveOpt elides per-leg balanceOf checks and uses persistentEnsureAllowance (op4).
  assert.notEqual(
    progStreamline,
    progFull,
    "route cache must isolate distinct liveOptimization flag sets instead of colliding on :opt:",
  );
  assert.ok(
    progFull.length < progStreamline.length,
    "full liveOpt program must differ from and be smaller than streamline-only program",
  );
});
