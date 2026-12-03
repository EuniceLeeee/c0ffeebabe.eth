import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, ZeroAddress, keccak256, toBeHex } from "ethers";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG } from "../venues/production-family-composition.js";
import { asPricedFamily } from "../venues/family-capability-catalog.js";
import { compileSelectorNativeCreditFamily } from "../venues/selector-native-credit.js";
import { CREDIT_FIXED_DEBT_BPS_CANDIDATES, CREDIT_FIXED_DEBT_BPS_VALUE } from "../venues/declarative-credit-domain.js";
import { normalizeSelectorNativeCreditDefinition, selectorNativeCreditExecutionDefinition } from "../venues/selector-native-credit-definition.js";
import { selectorNativeFamilyId, selectorNativeProgramKey, normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { selectorNativeStateCandidate } from "../venues/selector-native-discovery.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
import { executeAdapterFamilyLifecycleBatch } from "../venues/adapter-family-runtime.js";
import { prepareCreditFamilyRoutes, executeCreditRiskQuote, issueCreditExecutionHandle, buildCreditExecutionFragment, projectCreditRouteGraph } from "../adapter-credit-runtime.js";
import { compileSelectorExecutionSource, readSelectorProgramSourcesSync } from "../build-selector-execution-source.js";
import { readSelectorDiscoveryRuleHash } from "../venues/selector-discovery-rule-hash.js";
import { selectSingleExecution } from "../venues/selector-program-role.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import { issueDirectSelectorSourceIdentity, assertSelectorSourceIdentity, readSelectorSourceIdentity } from "../venues/selector-source-identity.js";

const a = (n: number) => toBeHex(n, 20);
const h = (n: number) => toBeHex(n, 32);
const pad32 = (addr: string) => ("0x000000000000000000000000" + addr.slice(2)).toLowerCase();
const H = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

const source = { number: 21500000, hash: h(21500000), generation: 1 };
const EXECUTOR = a(901);
const SENDER = a(902);
const TARGET = a(910);
const COL_VAULT = a(911);
const COL = a(920);
const OTHER_COL = a(921);
const DEBT = a(922);
const ORACLE = a(930);
const COL_FEED = a(931);
const BASE_FEED = a(932);
const AP = a(933);
const A_TOKEN = a(934);
const V_DEBT = a(935);
const IRM = a(936);
const EVC = a(937);
const UOA = a(938);
const REPO = a(939);
const PPR = a(940);
const LIQUIDITY = a(941);
const MARKET_ID = h(777);

const loadCreditRaw = (tag: string) =>
  JSON.parse(readFileSync(new URL(`../venues/selector-native/selector-${tag}-family/selector-${tag}.json`, import.meta.url), "utf8"));

interface CreditScenario {
  tag: string;
  programIndex?: number;
  target: string;
  poolId?: string;
  tokenIn: string;
  tokenOut: string;
  collateralAmount: bigint;
  expected99Out: bigint;
  onCall: (tx: { to?: string | null; data?: string }) => string;
  onSimulate: (request: any, tokenDeltas: { token: string; account: string; delta: bigint }[]) => { data: string; tokenDeltas: { token: string; account: string; delta: bigint }[] };
  expectBytecodeSelectors: string[];
  forbidBytecodeSelectors?: string[];
}

async function runCreditScenario(s: CreditScenario) {
  const raw = loadCreditRaw(s.tag);
  const norm = normalizeSelectorNativeCreditDefinition(raw);
  const execDef = selectorNativeCreditExecutionDefinition(norm);
  const program = execDef.programs[s.programIndex ?? 0]!;
  const programKey = selectorNativeProgramKey(program);
  const familyId = selectorNativeFamilyId(execDef);

  // Verify production catalog registration matches freshly compiled definition
  const family = PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG.forStrictFamily(familyId);
  const compiled = compileSelectorNativeCreditFamily(raw);
  assert.equal(family.plugin.manifest.familyId, compiled.manifest.familyId);
  assert.equal(family.plugin.manifest.domain, "credit");

  const candidate = selectorNativeStateCandidate(
    execDef,
    { chainId: 1, target: s.target, ...(s.poolId ? { poolId: s.poolId } : {}), tokenIn: s.tokenIn, tokenOut: s.tokenOut },
    programKey,
  );
  assert(candidate, `selectorNativeStateCandidate failed for 0x${s.tag}`);

  const [rev] = await (family.plugin.discovery.reverseBinding as any).reverseBinding({
    nominations: [{ address: s.target, opaque: candidate }],
    source,
    provider: { async getCode() { return "0x6001600055"; } },
  });
  assert.equal(rev.status, "verified", `reverseBinding failed for 0x${s.tag}: ${rev.reason}`);

  const matches = PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG
    .matches(rev.observation)
    .filter((row) => row.familyId === familyId)
    .map((row) => ({ matchedPatternId: row.patternId, observation: rev.observation }));
  assert.equal(matches.length, 1, `expected 1 pattern match for 0x${s.tag}`);

  const runtime = createStrictCentralAdapterRuntime({
    executor: EXECUTOR,
    transactionOrigin: SENDER,
    generationFence: {
      assertCurrent(g, src) {
        assert.equal(g, source.generation);
        assert.deepEqual(src, source);
      },
    },
    provider: {
      async getCode() { return "0x6001600055"; },
      async getStorage() { throw new Error("unexpected getStorage"); },
      async call(tx) { return s.onCall(tx); },
    },
    simulator: {
      executorProgramCodeHash: keccak256("0x6001600055"),
      async simulate({ request }: any) {
        const res = s.onSimulate(request, []);
        return { data: res.data, effects: { tokenDeltas: res.tokenDeltas } };
      },
    },
  });

  const batch = await executeAdapterFamilyLifecycleBatch({
    family: asPricedFamily(family),
    source,
    generation: source.generation,
    runtime,
    matches,
    publisher: { publish() {} },
  });
  assert(batch.publication, `lifecycle batch did not publish for 0x${s.tag}: ${JSON.stringify(batch.outcomes)}`);
  assert.equal(batch.publication.instances.length, 1);

  const instance = batch.publication.instances[0]!;
  const mid = [...instance.pricingInstances[0]!.mids.values()][0]!;
  assert.equal(mid.edges?.[0]!.edgeKind, "credit");
  assert.equal(mid.edges?.[0]!.leavesStandingPosition, true);

  const prepared = prepareCreditFamilyRoutes({ family, instance, source, generation: source.generation });
  const route = prepared.routes[0]!;
  const graph = projectCreditRouteGraph({ family, route });
  assert.equal(graph.edge.edgeKind, "credit");
  assert.equal(graph.edge.leavesStandingPosition, true);

  assert.deepEqual((family.plugin as any).credit.risk.debtBpsCandidates, [CREDIT_FIXED_DEBT_BPS_VALUE]);
  const risk99 = await executeCreditRiskQuote({
    family,
    route,
    collateralAmount: s.collateralAmount,
    debtBps: CREDIT_FIXED_DEBT_BPS_VALUE,
    executor: EXECUTOR,
    runtimeEvidence: [],
    source,
    generation: source.generation,
    runtime,
  });
  assert.equal(risk99.status, "resolved", `0x${s.tag} 9990 risk quote failed: ${"reasonCode" in risk99 ? risk99.reasonCode : ""}`);
  if (risk99.status !== "resolved") throw new Error("unreachable");
  assert.equal(risk99.amountOut, s.expected99Out);
  assert.equal(risk99.blocksPrefixInversion, true);

  const handle = issueCreditExecutionHandle({
    family,
    route,
    risk: risk99,
    minAmountOut: risk99.amountOut,
    executor: EXECUTOR,
    runtimeEvidence: [],
    source,
    generation: source.generation,
  });
  const frag = buildCreditExecutionFragment({
    family,
    actionOwnership: PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG,
    handle,
  });
  assert.equal(frag.status, "resolved", `0x${s.tag} fragment build failed`);
  if (frag.status !== "resolved") throw new Error("unreachable");
  const programHex = String(frag.fragment.nodes[0]!.params.runtimeAmountProgram).toLowerCase();
  for (const sel of s.expectBytecodeSelectors) {
    assert(programHex.includes(sel.toLowerCase().replace(/^0x/, "")), `0x${s.tag} bytecode missing selector ${sel}`);
  }
  for (const sel of s.forbidBytecodeSelectors ?? []) {
    assert(!programHex.includes(sel.toLowerCase().replace(/^0x/, "")), `0x${s.tag} bytecode must NOT contain selector ${sel}`);
  }

  return { family, route, runtime, risk99, programHex };
}

test("all 9 new & updated lending/conversion families are registered in production capability catalog", () => {
  const expected = ["032d2276", "10259f26", "a415bcad", "50d8cd4b", "f2b9fdb8", "c3b35a7e", "f3fef3a3", "4b3fd148", "4b8a3529"];
  for (const tag of expected) {
    const raw = JSON.parse(readFileSync(new URL(`../venues/selector-native/selector-${tag}-family/selector-${tag}.json`, import.meta.url), "utf8"));
    const norm = raw.domain === "credit"
      ? selectorNativeCreditExecutionDefinition(normalizeSelectorNativeCreditDefinition(raw))
      : normalizeSelectorNativeExecutionDefinition(raw);
    const entry = PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG.forStrictFamily(selectorNativeFamilyId(norm));
    assert(entry, `missing catalog entry for 0x${tag}`);
    assert.deepEqual(raw.activation?.enabled ?? true, true);
    if (tag === "032d2276" || ["10259f26", "a415bcad", "50d8cd4b", "f3fef3a3", "4b3fd148", "4b8a3529"].includes(tag)) {
      assert.deepEqual(raw.credit.risk.debtBpsCandidates, [...CREDIT_FIXED_DEBT_BPS_CANDIDATES]);
    }
  }
});

test("Row 1: Fluid Smart Vault T2 (0x10259f26) full lifecycle, 9990 bps quote & fragment", async () => {
  const resolver = new Interface(["function getVaultEntireData(address) view returns(bytes)"]);
  const vault = new Interface(["function operate(uint256,int256,int256,int256,int256,address) returns(uint256,int256,int256)"]);
  const erc20 = new Interface(["function decimals() view returns(uint8)", "function balanceOf(address) view returns(uint256)"]);
  const coder = AbiCoder.defaultAbiCoder();
  const words = Array.from({ length: 40 }, () => 0n);
  words[10] = BigInt(LIQUIDITY);
  words[11] = BigInt(COL);
  words[12] = BigInt(OTHER_COL);
  words[13] = BigInt(DEBT);
  words[16] = 20000n; // vaultType == T2
  words[23] = 8000n;  // cfBps = 80%
  words[28] = 20n;    // feeBps = 0.2%
  words[29] = BigInt(ORACLE);
  words[30] = 10n ** 27n; // 1:1 rate
  const payload = coder.encode(Array(40).fill("uint256"), words);

  await runCreditScenario({
    tag: "10259f26",
    target: TARGET,
    tokenIn: COL,
    tokenOut: DEBT,
    collateralAmount: 1_000_000n,
    expected99Out: 797_599n, // (1_000_000 * 8000 * 9980 * 9990 / 10^12) - 2
    onCall(tx) {
      if (tx.data?.startsWith(resolver.getFunction("getVaultEntireData")!.selector)) {
        return payload;
      }
      if (tx.data?.startsWith(erc20.getFunction("decimals")!.selector)) {
        return erc20.encodeFunctionResult("decimals", [6]);
      }
      if (tx.data?.startsWith(erc20.getFunction("balanceOf")!.selector)) {
        return erc20.encodeFunctionResult("balanceOf", [10_000_000_000n]);
      }
      throw new Error(`unexpected call ${tx.data}`);
    },
    onSimulate(request) {
      const args = vault.decodeFunctionData("operate", request.call.data);
      const col0 = args[1] as bigint;
      const debt = args[4] as bigint;
      return {
        data: vault.encodeFunctionResult("operate", [7n, col0, debt]),
        tokenDeltas: [
          { token: COL, account: EXECUTOR, delta: -col0 },
          { token: DEBT, account: EXECUTOR, delta: debt },
        ],
      };
    },
    expectBytecodeSelectors: ["0x10259f26"],
  });
});

test("Row 2: Aave V3 Family (0xa415bcad) base (eMode=0) vs ensure eMode (eMode=1) at 9990 bps", async () => {
  const pool = new Interface([
    "function ADDRESSES_PROVIDER() view returns(address)",
    "function getReserveData(address) view returns((uint256,uint128,uint128,uint128,uint128,uint128,uint40,uint16,address,address,address,address,uint128,uint128,uint128))",
    "function getConfiguration(address) view returns(uint256)",
    "function getEModeCategoryData(uint8) view returns((uint16 ltv,uint16 liquidationThreshold,uint16 liquidationBonus,address priceSource,string label))",
    "function setUserEMode(uint8)",
    "function supply(address,uint256,address,uint16)",
    "function borrow(address,uint256,uint256,uint16,address)",
  ]);
  const ap = new Interface(["function getPriceOracle() view returns(address)"]);
  const oracle = new Interface(["function getAssetPrice(address) view returns(uint256)"]);
  const erc20 = new Interface(["function balanceOf(address) view returns(uint256)", "function totalSupply() view returns(uint256)"]);

  const cfgIn = 8000n | (6n << 48n) | (1n << 56n);
  const cfgOut = (6n << 48n) | (1n << 56n) | (1n << 58n) | (10_000_000n << 80n);

  const mkCall = (tx: { to?: string | null; data?: string }) => {
    const d = tx.data ?? "";
    if (d.startsWith(pool.getFunction("ADDRESSES_PROVIDER")!.selector)) return pool.encodeFunctionResult("ADDRESSES_PROVIDER", [AP]);
    if (d.startsWith(pool.getFunction("getReserveData")!.selector)) {
      const [asset] = pool.decodeFunctionData("getReserveData", d);
      const isCol = asset.toLowerCase() === COL.toLowerCase();
      return pool.encodeFunctionResult("getReserveData", [[
        isCol ? cfgIn : cfgOut,
        0n, 0n, 0n, 0n, 0n, 0, 0,
        isCol ? a(980) : A_TOKEN,
        a(981),
        isCol ? a(982) : V_DEBT,
        a(983), 0n, 0n, 0n,
      ]]);
    }
    if (d.startsWith(pool.getFunction("getConfiguration")!.selector)) {
      const [asset] = pool.decodeFunctionData("getConfiguration", d);
      return pool.encodeFunctionResult("getConfiguration", [asset.toLowerCase() === COL.toLowerCase() ? cfgIn : cfgOut]);
    }
    if (d.startsWith(pool.getFunction("getEModeCategoryData")!.selector)) {
      return pool.encodeFunctionResult("getEModeCategoryData", [[9300, 9500, 10100, ZeroAddress, "ETH/Stable"]]);
    }
    if (d.startsWith(ap.getFunction("getPriceOracle")!.selector)) return ap.encodeFunctionResult("getPriceOracle", [ORACLE]);
    if (d.startsWith(oracle.getFunction("getAssetPrice")!.selector)) return oracle.encodeFunctionResult("getAssetPrice", [10n ** 8n]);
    if (d.startsWith(erc20.getFunction("balanceOf")!.selector)) return erc20.encodeFunctionResult("balanceOf", [10_000_000_000n]);
    if (d.startsWith(erc20.getFunction("totalSupply")!.selector)) return erc20.encodeFunctionResult("totalSupply", [1_000_000n]);
    throw new Error(`unexpected Aave call ${d}`);
  };

  const mkSim = (expectEMode: boolean) => (request: any) => {
    const preData = (request.preCalls ?? []).map((c: any) => String(c.data).toLowerCase());
    assert.equal(preData.some((d: string) => d.startsWith("0x28530a47")), expectEMode);
    const supCall = preData.find((d: string) => d.startsWith("0x617ba037"));
    assert(supCall, "missing supply preCall");
    const colAmt = pool.decodeFunctionData("supply", supCall)[1] as bigint;
    const debtAmt = pool.decodeFunctionData("borrow", request.call.data)[1] as bigint;
    return {
      data: "0x",
      tokenDeltas: [
        { token: COL, account: EXECUTOR, delta: -colAmt },
        { token: DEBT, account: EXECUTOR, delta: debtAmt },
      ],
    };
  };

  const base = await runCreditScenario({
    tag: "a415bcad",
    programIndex: 0,
    target: TARGET,
    tokenIn: COL,
    tokenOut: DEBT,
    collateralAmount: 1_000_000n,
    expected99Out: 799_199n, // floor(1_000_000 * 0.80 * 0.999) - 1
    onCall: mkCall,
    onSimulate: mkSim(false),
    expectBytecodeSelectors: ["0x617ba037", "0xa415bcad"],
    forbidBytecodeSelectors: ["0x28530a47"],
  });

  const emode = await runCreditScenario({
    tag: "a415bcad",
    programIndex: 1, // emode-1
    target: TARGET,
    tokenIn: COL,
    tokenOut: DEBT,
    collateralAmount: 1_000_000n,
    expected99Out: 929_069n, // floor(1_000_000 * 0.93 * 0.999) - 1
    onCall: mkCall,
    onSimulate: mkSim(true),
    expectBytecodeSelectors: ["0x28530a47", "0x617ba037", "0xa415bcad"],
  });
  assert(emode.risk99.amountOut > base.risk99.amountOut);
  assert.equal(emode.programHex.match(/28530a47/g)?.length, 1, "ensure eMode must never reset eMode after borrow");
});

test("Row 3: Morpho Blue (0x50d8cd4b) full lifecycle, 9990 bps quote & fragment", async () => {
  const mpSig = "(address,address,address,address,uint256)";
  const morpho = new Interface([
    "function idToMarketParams(bytes32) view returns(address,address,address,address,uint256)",
    "function market(bytes32) view returns(uint128,uint128,uint128,uint128,uint128,uint128)",
    `function supplyCollateral(${mpSig},uint256,address,bytes)`,
    `function borrow(${mpSig},uint256,uint256,address,address) returns(uint256,uint256)`,
  ]);
  const oracle = new Interface(["function price() view returns(uint256)"]);
  const erc20 = new Interface(["function decimals() view returns(uint8)"]);

  await runCreditScenario({
    tag: "50d8cd4b",
    target: TARGET,
    poolId: MARKET_ID,
    tokenIn: COL,
    tokenOut: DEBT,
    collateralAmount: 1_000_000n,
    expected99Out: 859_139n, // floor(1_000_000 * 0.86 * 0.999) - 1
    onCall(tx) {
      const d = tx.data ?? "";
      if (d.startsWith(morpho.getFunction("idToMarketParams")!.selector)) {
        return morpho.encodeFunctionResult("idToMarketParams", [DEBT, COL, ORACLE, IRM, 860_000_000_000_000_000n]);
      }
      if (d.startsWith(morpho.getFunction("market")!.selector)) {
        return morpho.encodeFunctionResult("market", [100_000_000_000n, 100n, 1_000_000n, 100n, 1n, 0n]);
      }
      if (d.startsWith(oracle.getFunction("price")!.selector)) {
        return oracle.encodeFunctionResult("price", [10n ** 36n]);
      }
      if (d.startsWith(erc20.getFunction("decimals")!.selector)) {
        return erc20.encodeFunctionResult("decimals", [6]);
      }
      throw new Error(`unexpected Morpho call ${d}`);
    },
    onSimulate(request) {
      const supCall = request.preCalls.find((c: any) => String(c.data).toLowerCase().startsWith("0x238d6579"));
      const colAmt = morpho.decodeFunctionData("supplyCollateral", supCall.data)[1] as bigint;
      const debtAmt = morpho.decodeFunctionData("borrow", request.call.data)[1] as bigint;
      return {
        data: morpho.encodeFunctionResult("borrow", [debtAmt, debtAmt]),
        tokenDeltas: [
          { token: COL, account: EXECUTOR, delta: -colAmt },
          { token: DEBT, account: EXECUTOR, delta: debtAmt },
        ],
      };
    },
    expectBytecodeSelectors: ["0x238d6579", "0x50d8cd4b"],
  });
});

test("Row 4: Compound V3 Comet (0xf3fef3a3 credit + baseBorrowMin guard) and conversions (0xf2b9fdb8, 0xc3b35a7e)", async () => {
  const assetInfoSig = "(uint8,address,address,uint64,uint64,uint64,uint64,uint128)";
  const comet = new Interface([
    "function baseToken() view returns(address)",
    "function baseTokenPriceFeed() view returns(address)",
    "function baseScale() view returns(uint256)",
    "function baseBorrowMin() view returns(uint256)",
    `function getAssetInfoByAddress(address) view returns(${assetInfoSig})`,
    "function getPrice(address) view returns(uint256)",
    "function totalsCollateral(address) view returns(uint128,uint128)",
    "function supply(address,uint256)",
    "function withdraw(address,uint256)",
  ]);
  const erc20 = new Interface(["function balanceOf(address) view returns(uint256)"]);

  const res = await runCreditScenario({
    tag: "f3fef3a3",
    target: TARGET,
    poolId: pad32(COL),
    tokenIn: COL,
    tokenOut: DEBT,
    collateralAmount: 1_000_000n,
    expected99Out: 849_149n, // floor(1_000_000 * 0.85 * 0.999) - 1
    onCall(tx) {
      const d = tx.data ?? "";
      if (d.startsWith(comet.getFunction("baseToken")!.selector)) return comet.encodeFunctionResult("baseToken", [DEBT]);
      if (d.startsWith(comet.getFunction("baseTokenPriceFeed")!.selector)) return comet.encodeFunctionResult("baseTokenPriceFeed", [BASE_FEED]);
      if (d.startsWith(comet.getFunction("baseScale")!.selector)) return comet.encodeFunctionResult("baseScale", [10n ** 6n]);
      if (d.startsWith(comet.getFunction("baseBorrowMin")!.selector)) return comet.encodeFunctionResult("baseBorrowMin", [100_000n]);
      if (d.startsWith(comet.getFunction("getAssetInfoByAddress")!.selector)) {
        return comet.encodeFunctionResult("getAssetInfoByAddress", [[0, COL, COL_FEED, 10n ** 6n, 850_000_000_000_000_000n, 900_000_000_000_000_000n, 950_000_000_000_000_000n, 100_000_000_000n]]);
      }
      if (d.startsWith(comet.getFunction("totalsCollateral")!.selector)) return comet.encodeFunctionResult("totalsCollateral", [1_000_000n, 0n]);
      if (d.startsWith(comet.getFunction("getPrice")!.selector)) return comet.encodeFunctionResult("getPrice", [10n ** 8n]);
      if (d.startsWith(erc20.getFunction("balanceOf")!.selector)) return erc20.encodeFunctionResult("balanceOf", [10_000_000_000n]);
      throw new Error(`unexpected Comet call ${d}`);
    },
    onSimulate(request) {
      const supCall = request.preCalls.find((c: any) => String(c.data).toLowerCase().startsWith("0xf2b9fdb8"));
      const colAmt = comet.decodeFunctionData("supply", supCall.data)[1] as bigint;
      const debtAmt = comet.decodeFunctionData("withdraw", request.call.data)[1] as bigint;
      return {
        data: "0x",
        tokenDeltas: [
          { token: COL, account: EXECUTOR, delta: -colAmt },
          { token: DEBT, account: EXECUTOR, delta: debtAmt },
        ],
      };
    },
    expectBytecodeSelectors: ["0xf2b9fdb8", "0xf3fef3a3"],
  });

  // Below baseBorrowMin (100_000) must fail closed
  const belowMin = await executeCreditRiskQuote({
    family: res.family,
    route: res.route,
    collateralAmount: 10_000n,
    debtBps: CREDIT_FIXED_DEBT_BPS_VALUE,
    executor: EXECUTOR,
    runtimeEvidence: [],
    source,
    generation: source.generation,
    runtime: res.runtime,
  });
  assert.notEqual(belowMin.status, "resolved");

  // Comet base conversion protocol sources (0xf2b9fdb8 supply & 0xc3b35a7e withdrawTo)
  for (const spec of [
    { tag: "f2b9fdb8", dirId: "comet-base-supply", tokenIn: DEBT, tokenOut: TARGET },
    { tag: "c3b35a7e", dirId: "comet-base-withdraw", tokenIn: TARGET, tokenOut: DEBT },
  ]) {
    const dirUrl = new URL(`../venues/selector-native/selector-${spec.tag}-family/`, import.meta.url);
    const execSrc = JSON.parse(readFileSync(new URL("execution.source.json", dirUrl), "utf8"));
    const idSrc = JSON.parse(readFileSync(new URL("identity.source.json", dirUrl), "utf8"));
    const programSources = readSelectorProgramSourcesSync(dirUrl);
    const generated = JSON.parse(readFileSync(new URL(`selector-${spec.tag}.json`, dirUrl), "utf8"));
    const ruleHash = await readSelectorDiscoveryRuleHash(dirUrl, new URL("../../../../scripts/", import.meta.url));
    const compiled = compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources);
    assert.deepEqual(generated, compiled);

    const def = normalizeSelectorNativeExecutionDefinition(compiled);
    const single = selectSingleExecution(def);
    assert.equal(single.program.type, "execution");
    const edge = { chainId: 1 as const, selector: `0x${spec.tag}`, poolAddress: TARGET, tokenIn: spec.tokenIn, tokenOut: spec.tokenOut };
    const direct = issueDirectSelectorSourceIdentity({ definition: def, edge, source });
    assert.equal(direct.matches.length, 1, direct.issues.join("; "));
    assertSelectorSourceIdentity(direct.matches[0]!, { definition: def, edge, source, programKey: single.programKey });

    const btIface = new Interface(["function baseToken() view returns(address)"]);
    const idRes = await readSelectorSourceIdentity({
      definition: def,
      edge,
      source,
      readRequests: async (requests) => requests.map((r) => ({
        id: r.id,
        ok: true as const,
        source,
        completion: "returned" as const,
        data: btIface.encodeFunctionResult("baseToken", [DEBT]),
        provenance: { kind: "local-fixture" as const, fingerprint: h(1) },
      })),
    });
    assert.equal(idRes.matches.length, 1, idRes.issues.join("; "));
    assert.equal(idRes.matches[0]!.direction, spec.dirId);

    const recipes = compileSqlExecutionParamPlan(def).recipes.map(({ index, requirements }) => ({
      index,
      observed: [],
      missing: requirements.filter((r) => !r.sources.some((s) => ["runtime", "edge", "fixed"].includes(s.kind))).map((r) => r.key),
    }));
    const trial = compileSqlTrialLegs({
      source,
      definition: def,
      executor: EXECUTOR,
      transactionOrigin: SENDER,
      edge: {
        ...edge,
        executionParamEvidence: {
          consensus: "uniform",
          definitionSha256: H(def),
          txHash: h(888),
          callPath: "",
          innerSwapPath: null,
          recipes,
        },
      },
    });
    assert.equal(trial.legs.length, 1, trial.issues.join("; "));
    assert(trial.legs[0]!.leg.program.toLowerCase().includes(spec.tag));
  }
});

test("Row 5a: Euler V2 EVault (0x4b3fd148) full lifecycle, AmountCap decode, 9990 bps quote & EVC fragment", async () => {
  const vault = new Interface([
    "function EVC() view returns(address)",
    "function asset() view returns(address)",
    "function oracle() view returns(address)",
    "function unitOfAccount() view returns(address)",
    "function LTVBorrow(address) view returns(uint16)",
    "function convertToShares(uint256) view returns(uint256)",
    "function cash() view returns(uint256)",
    "function totalBorrows() view returns(uint256)",
    "function caps() view returns(uint16,uint16)",
    "function deposit(uint256,address) returns(uint256)",
    "function borrow(uint256,address) returns(uint256)",
  ]);
  const evc = new Interface(["function enableCollateral(address,address)", "function enableController(address,address)"]);
  const oracle = new Interface(["function getQuotes(uint256,address,address) view returns(uint256,uint256)"]);
  const erc20 = new Interface(["function decimals() view returns(uint8)"]);
  // AmountCap(100_000_000): (1000 << 6) | 7 => 1000 * 10^7 / 100 = 100_000_000
  const borrowCapRaw = (1000n << 6n) | 7n;

  await runCreditScenario({
    tag: "4b3fd148",
    target: TARGET,
    poolId: pad32(COL_VAULT),
    tokenIn: COL,
    tokenOut: DEBT,
    collateralAmount: 1_000_000n,
    expected99Out: 849_149n, // floor(1_000_000 * 0.85 * 0.999) - 1
    onCall(tx) {
      const to = (tx.to ?? "").toLowerCase();
      const d = tx.data ?? "";
      if (to === COL_VAULT.toLowerCase()) {
        if (d.startsWith(vault.getFunction("asset")!.selector)) return vault.encodeFunctionResult("asset", [COL]);
        if (d.startsWith(vault.getFunction("convertToShares")!.selector)) {
          const [assets] = vault.decodeFunctionData("convertToShares", d);
          return vault.encodeFunctionResult("convertToShares", [assets]);
        }
      }
      if (to === TARGET.toLowerCase()) {
        if (d.startsWith(vault.getFunction("EVC")!.selector)) return vault.encodeFunctionResult("EVC", [EVC]);
        if (d.startsWith(vault.getFunction("asset")!.selector)) return vault.encodeFunctionResult("asset", [DEBT]);
        if (d.startsWith(vault.getFunction("oracle")!.selector)) return vault.encodeFunctionResult("oracle", [ORACLE]);
        if (d.startsWith(vault.getFunction("unitOfAccount")!.selector)) return vault.encodeFunctionResult("unitOfAccount", [UOA]);
        if (d.startsWith(vault.getFunction("LTVBorrow")!.selector)) return vault.encodeFunctionResult("LTVBorrow", [8500]);
        if (d.startsWith(vault.getFunction("cash")!.selector)) return vault.encodeFunctionResult("cash", [10_000_000_000n]);
        if (d.startsWith(vault.getFunction("totalBorrows")!.selector)) return vault.encodeFunctionResult("totalBorrows", [1_000_000n]);
        if (d.startsWith(vault.getFunction("caps")!.selector)) return vault.encodeFunctionResult("caps", [0n, borrowCapRaw]);
      }
      if (d.startsWith(oracle.getFunction("getQuotes")!.selector)) {
        const [amount] = oracle.decodeFunctionData("getQuotes", d);
        return oracle.encodeFunctionResult("getQuotes", [amount, amount]);
      }
      if (d.startsWith(erc20.getFunction("decimals")!.selector)) return erc20.encodeFunctionResult("decimals", [6]);
      throw new Error(`unexpected Euler call to=${tx.to} data=${d}`);
    },
    onSimulate(request) {
      const depCall = request.preCalls.find((c: any) => String(c.data).toLowerCase().startsWith("0x6e553f65"));
      const colAmt = vault.decodeFunctionData("deposit", depCall.data)[0] as bigint;
      const debtAmt = vault.decodeFunctionData("borrow", request.call.data)[0] as bigint;
      return {
        data: vault.encodeFunctionResult("borrow", [debtAmt]),
        tokenDeltas: [
          { token: COL, account: EXECUTOR, delta: -colAmt },
          { token: DEBT, account: EXECUTOR, delta: debtAmt },
        ],
      };
    },
    expectBytecodeSelectors: [
      evc.getFunction("enableCollateral")!.selector,
      evc.getFunction("enableController")!.selector,
      "0x6e553f65",
      "0x4b3fd148",
    ],
  });
});

test("Row 5b: Silo V1 (0x4b8a3529) full lifecycle, 9990 bps quote & fragment", async () => {
  const assetStorageSig = "(address,address,address,uint256,uint256,uint256)";
  const silo = new Interface([
    "function siloRepository() view returns(address)",
    "function getAssets() view returns(address[])",
    `function getAssetsWithState() view returns(address[],${assetStorageSig}[])`,
    "function deposit(address,uint256,bool) returns(uint256,uint256)",
    "function borrow(address,uint256) returns(uint256,uint256)",
  ]);
  const repo = new Interface([
    "function priceProvidersRepository() view returns(address)",
    "function getMaximumLTV(address,address) view returns(uint256)",
  ]);
  const ppr = new Interface(["function getPrice(address) view returns(uint256)"]);
  const erc20 = new Interface(["function decimals() view returns(uint8)"]);

  await runCreditScenario({
    tag: "4b8a3529",
    target: TARGET,
    poolId: pad32(COL),
    tokenIn: COL,
    tokenOut: DEBT,
    collateralAmount: 1_000_000n,
    expected99Out: 799_199n, // floor(1_000_000 * 0.80 * 0.999) - 1
    onCall(tx) {
      const d = tx.data ?? "";
      if (d.startsWith(silo.getFunction("siloRepository")!.selector)) return silo.encodeFunctionResult("siloRepository", [REPO]);
      if (d.startsWith(silo.getFunction("getAssetsWithState")!.selector)) {
        return silo.encodeFunctionResult("getAssetsWithState", [
          [COL, DEBT],
          [
            [a(500), a(501), a(502), 1_000_000n, 0n, 0n],
            [a(510), a(511), a(512), 10_000_000_000n, 0n, 1_000_000n],
          ],
        ]);
      }
      if (d.startsWith(silo.getFunction("getAssets")!.selector)) return silo.encodeFunctionResult("getAssets", [[COL, DEBT]]);
      if (d.startsWith(repo.getFunction("priceProvidersRepository")!.selector)) return repo.encodeFunctionResult("priceProvidersRepository", [PPR]);
      if (d.startsWith(repo.getFunction("getMaximumLTV")!.selector)) return repo.encodeFunctionResult("getMaximumLTV", [800_000_000_000_000_000n]);
      if (d.startsWith(ppr.getFunction("getPrice")!.selector)) return ppr.encodeFunctionResult("getPrice", [10n ** 18n]);
      if (d.startsWith(erc20.getFunction("decimals")!.selector)) return erc20.encodeFunctionResult("decimals", [6]);
      throw new Error(`unexpected Silo call ${d}`);
    },
    onSimulate(request) {
      const depCall = request.preCalls.find((c: any) => String(c.data).toLowerCase().startsWith("0x3edd1128"));
      const colAmt = silo.decodeFunctionData("deposit", depCall.data)[1] as bigint;
      const debtAmt = silo.decodeFunctionData("borrow", request.call.data)[1] as bigint;
      return {
        data: silo.encodeFunctionResult("borrow", [debtAmt, debtAmt]),
        tokenDeltas: [
          { token: COL, account: EXECUTOR, delta: -colAmt },
          { token: DEBT, account: EXECUTOR, delta: debtAmt },
        ],
      };
    },
    expectBytecodeSelectors: ["0x3edd1128", "0x4b8a3529"],
  });
});
