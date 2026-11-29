import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Interface, ZeroAddress, ZeroHash, getAddress, hexlify, toBeHex } from "ethers";
import { compileExecutionSource, readSelectorProgramSourcesSync } from "../build-selector-execution-source.js";
import { readSelectorDiscoveryRuleHash } from "../venues/selector-discovery-rule-hash.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { selectSingleExecution } from "../venues/selector-program-role.js";
import { compileDeclarativeValues } from "../venues/declarative-values.js";
import { createDeclarativeRuntimeMathRegistry } from "../venues/declarative-runtime-math.js";
import { buildDeclarativeExecutionProgram, type DeclarativeConversionExecution } from "../venues/declarative-execution.js";
import { encodeDeclarativeCall } from "../venues/declarative-call-codec.js";
import {
  attachLiveCandidateExecutionOptimization,
  collectCandidateImmutableTopologyCalls,
  isImmutableTopologyStaticCall,
} from "../venues/declarative-immutable-topology.js";
import { createSelectorNativeRuntime } from "../venues/selector-native-runtime.js";
import { inspectRuntime } from "./runtime-program-testkit.js";

const EXECUTOR = "0x0000000000000000000000000000000000e1ec01";
const ORIGIN = "0x0000000000000000000000000000000000011901";
const POOL = "0x0000000000000000000000000000000000f101d1";
const ETH_SENTINEL = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const WSTETH = "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const SOURCE = { number: 26_500_000, hash: "0x" + "aa".repeat(32), generation: 26_500_000 };

const CONSTANTS_VIEW_SIG =
  "function constantsView() view returns ((uint256 dexId,address liquidity,address factory,(address shift,address admin,address colOperations,address debtOperations,address perfectOperationsAndSwapOut) implementations,address deployerContract,address token0,address token1,bytes32 supplyToken0Slot,bytes32 borrowToken0Slot,bytes32 supplyToken1Slot,bytes32 borrowToken1Slot,bytes32 exchangePriceToken0Slot,bytes32 exchangePriceToken1Slot,uint256 oracleMapping))";
const SWAP_IN_SIG = "function swapIn(bool, uint256, uint256, address) payable returns (uint256)";

const POOL_ABI = new Interface([
  CONSTANTS_VIEW_SIG,
  SWAP_IN_SIG,
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
]);

const CONSTANTS_VIEW_SELECTOR = POOL_ABI.getFunction("constantsView")!.selector.toLowerCase();
const SWAP_IN_SELECTOR = POOL_ABI.getFunction("swapIn")!.selector.toLowerCase();

function encodeConstantsViewPayload(token0: string, token1: string): string {
  return POOL_ABI.encodeFunctionResult("constantsView", [{
    dexId: 1n,
    liquidity: POOL,
    factory: POOL,
    implementations: {
      shift: POOL,
      admin: POOL,
      colOperations: POOL,
      debtOperations: POOL,
      perfectOperationsAndSwapOut: POOL,
    },
    deployerContract: POOL,
    token0,
    token1,
    supplyToken0Slot: ZeroHash,
    borrowToken0Slot: ZeroHash,
    supplyToken1Slot: ZeroHash,
    borrowToken1Slot: ZeroHash,
    exchangePriceToken0Slot: ZeroHash,
    exchangePriceToken1Slot: ZeroHash,
    oracleMapping: 0n,
  }]).toLowerCase();
}

async function loadInMemoryFluidDexDefinition() {
  const familyDir = new URL("../venues/selector-native/selector-2668dfaa-family/", import.meta.url);
  const execSrc = JSON.parse(readFileSync(new URL("execution.source.json", familyDir), "utf8"));
  const programSources = readSelectorProgramSourcesSync(familyDir);
  const ruleHash = await readSelectorDiscoveryRuleHash(familyDir, new URL("../../../../scripts/", import.meta.url));
  const compiled = compileExecutionSource(execSrc, ruleHash, programSources);
  return normalizeSelectorNativeExecutionDefinition(compiled);
}

function buildDirectInput(
  program: ReturnType<typeof selectSingleExecution>["program"],
  tokenIn: string,
  tokenOut: string,
  minAmountOut = 1n,
) {
  const resources = compileDeclarativeValues({ abi: {}, constants: {}, expressions: {}, programs: {}, inputs: ["sqlEdge"] });
  const sqlEdge = { tokenIn: getAddress(tokenIn).toLowerCase(), tokenOut: getAddress(tokenOut).toLowerCase(), hookData: "0x" };
  const descriptor = resources.evaluate(program.projection!.descriptor, { target: POOL, sqlEdge });
  const target = resources.evaluate(program.routes!.target, { descriptor });
  const dir = (program.routes!.directions as any[])[0];
  const fields = resources.evaluate(dir.fields, { descriptor, target });
  const route = {
    ...fields,
    target,
    tokenIn: resources.evaluate(dir.tokenIn, { descriptor }),
    tokenOut: resources.evaluate(dir.tokenOut, { descriptor }),
    direction: dir.id,
  };
  return {
    target,
    route,
    executor: EXECUTOR,
    recipient: EXECUTOR,
    minAmountOut,
    source: SOURCE,
    runtimeEvidence: [],
  };
}

test("immutable topology allowlist includes constantsView() and bool codec accepts folded 0n/1n", () => {
  assert.equal(CONSTANTS_VIEW_SELECTOR, "0xb7791bf2");
  assert.equal(SWAP_IN_SELECTOR, "0x2668dfaa");
  assert.equal(isImmutableTopologyStaticCall(POOL, POOL, CONSTANTS_VIEW_SIG), true);
  assert.equal(isImmutableTopologyStaticCall(USDC, POOL, CONSTANTS_VIEW_SIG), false);

  const falseEncoded = encodeDeclarativeCall(
    SWAP_IN_SIG,
    [0n, { runtime: "amountIn" }, 1n, EXECUTOR],
    { checkedIntegers: true },
  );
  assert.deepEqual(falseEncoded.patches, [{ offset: 36, reference: "amountIn" }]);
  assert.equal(POOL_ABI.decodeFunctionData("swapIn", falseEncoded.data)[0], false);

  const trueEncoded = encodeDeclarativeCall(
    SWAP_IN_SIG,
    [1n, { runtime: "amountIn" }, 1n, EXECUTOR],
    { checkedIntegers: true },
  );
  assert.deepEqual(trueEncoded.patches, [{ offset: 36, reference: "amountIn" }]);
  assert.equal(POOL_ABI.decodeFunctionData("swapIn", trueEncoded.data)[0], true);

  assert.throws(() =>
    encodeDeclarativeCall(SWAP_IN_SIG, [2n, { runtime: "amountIn" }, 1n, EXECUTOR], { checkedIntegers: true }),
    /out of range/,
  );

  const tupleEncoded = encodeDeclarativeCall(
    "function nested((bool,uint256))",
    [[1n, { runtime: "amountIn" }]],
    { checkedIntegers: true },
  );
  assert.deepEqual(tupleEncoded.patches, [{ offset: 36, reference: "amountIn" }]);
  assert.equal(new Interface(["function nested((bool,uint256))"]).decodeFunctionData("nested", tupleEncoded.data)[0][0], true);
});

test("selector-2668dfaa compiles in memory and collectCandidateImmutableTopologyCalls returns constantsView()", async () => {
  const definition = await loadInMemoryFluidDexDefinition();
  const { program } = selectSingleExecution(definition);
  assert.equal(program.execution?.preflight, undefined);
  assert.equal(program.execution?.steps[0]?.id, "constants");
  assert.equal(program.execution?.steps[0]?.static, true);

  for (const [tokenIn, tokenOut] of [
    [ZeroAddress, WSTETH],
    [WSTETH, ZeroAddress],
    [USDT, USDC],
  ] as const) {
    const specs = collectCandidateImmutableTopologyCalls({
      definition,
      edge: {
        chainId: 1,
        selector: "0x2668dfaa",
        poolAddress: POOL,
        poolId: null,
        poolNamespace: null,
        tokenIn,
        tokenInId: null,
        tokenOut,
        tokenOutId: null,
      },
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
    });
    assert.deepEqual(specs, [{ target: POOL.toLowerCase(), calldata: "0xb7791bf2" }]);
  }
});

test("Fluid DEX ETH <-> wstETH folds constantsView() and bakes exact swap0To1 into swapIn calldata", async () => {
  const definition = await loadInMemoryFluidDexDefinition();
  const { program } = selectSingleExecution(definition);
  const values = compileDeclarativeValues({ abi: {}, constants: {}, expressions: {}, programs: {} });
  const math = createDeclarativeRuntimeMathRegistry(program.runtimeMath!.models).bind({
    version: program.runtimeMath!.version,
    entries: program.runtimeMath!.entries,
  });

  for (const [poolToken0, poolToken1, cases] of [
    [
      ETH_SENTINEL,
      WSTETH,
      [
        { tokenIn: ZeroAddress, tokenOut: WSTETH, expectedSwap0To1: true },
        { tokenIn: WSTETH, tokenOut: ZeroAddress, expectedSwap0To1: false },
      ],
    ],
    [
      WSTETH,
      ETH_SENTINEL,
      [
        { tokenIn: ZeroAddress, tokenOut: WSTETH, expectedSwap0To1: false },
        { tokenIn: WSTETH, tokenOut: ZeroAddress, expectedSwap0To1: true },
      ],
    ],
  ] as const) {
    const foldedStaticCallResults = new Map<string, string>([
      [`${POOL.toLowerCase()}:0xb7791bf2`, encodeConstantsViewPayload(poolToken0, poolToken1)],
    ]);

    for (const { tokenIn, tokenOut, expectedSwap0To1 } of cases) {
      const compiled = buildDeclarativeExecutionProgram(
        program.execution as DeclarativeConversionExecution,
        buildDirectInput(program, tokenIn, tokenOut),
        values,
        { math, foldedStaticCallResults },
      );
      const programHex = hexlify(compiled.bytes());
      assert.equal(programHex.includes("b7791bf2"), false, "constantsView selector must not remain in folded bytecode");

      const amountIn = 2_000_000_000_000_000_000n;
      const amountOut = 1_750_000_000_000_000_000n;
      let ethBal = tokenIn === ZeroAddress ? 5_000_000_000_000_000_000n : 1_000_000_000_000_000_000n;
      let wstBal = tokenIn === WSTETH ? 5_000_000_000_000_000_000n : 0n;
      let allowance = 0n;
      let swapCalls = 0;

      const exec = inspectRuntime(programHex, amountIn, {
        nativeBalance: () => ethBal,
        call(c) {
          assert.notEqual(c.data.slice(0, 10).toLowerCase(), CONSTANTS_VIEW_SELECTOR);
          if (c.target.toLowerCase() === POOL.toLowerCase()) {
            assert.equal(c.static, false);
            assert.equal(c.data.slice(0, 10).toLowerCase(), SWAP_IN_SELECTOR);
            // Word 0 (swap0To1) is baked statically into the call template (not patched at runtime).
            assert.equal(c.patches.some(p => p.offset === 4), false);
            assert.equal(BigInt("0x" + c.template.slice(10, 74)), expectedSwap0To1 ? 1n : 0n);

            const decoded = POOL_ABI.decodeFunctionData("swapIn", c.data);
            assert.equal(decoded[0], expectedSwap0To1);
            assert.equal(decoded[1], amountIn);
            assert.equal(decoded[2], 1n);
            assert.equal(getAddress(decoded[3]), getAddress(EXECUTOR));

            if (tokenIn === ZeroAddress) {
              assert.equal(c.value, amountIn);
              ethBal -= amountIn;
              wstBal += amountOut;
            } else {
              assert.equal(c.value, 0n);
              wstBal -= amountIn;
              ethBal += amountOut;
            }
            swapCalls++;
            return toBeHex(amountOut, 32);
          }
          const parsed = POOL_ABI.parseTransaction({ data: c.data })!;
          if (parsed.name === "balanceOf") return toBeHex(wstBal, 32);
          if (parsed.name === "approve") {
            allowance = BigInt(parsed.args[1]);
            return toBeHex(1, 32);
          }
          if (parsed.name === "allowance") return toBeHex(allowance, 32);
          throw new Error(`unexpected call: ${parsed.name}`);
        },
      });
      assert.equal(swapCalls, 1);
      assert.equal(exec.calls.some(c => c.data.toLowerCase().startsWith(CONSTANTS_VIEW_SELECTOR)), false);
    }
  }
});

test("Fluid DEX USDT <-> USDC folds cleanly and matches runtime optimization path", async () => {
  const definition = await loadInMemoryFluidDexDefinition();
  const { program } = selectSingleExecution(definition);
  const values = compileDeclarativeValues({ abi: {}, constants: {}, expressions: {}, programs: {} });
  const math = createDeclarativeRuntimeMathRegistry(program.runtimeMath!.models).bind({
    version: program.runtimeMath!.version,
    entries: program.runtimeMath!.entries,
  });
  const foldedStaticCallResults = new Map<string, string>([
    [`${POOL.toLowerCase()}:0xb7791bf2`, encodeConstantsViewPayload(USDT, USDC)],
  ]);

  const runtime = createSelectorNativeRuntime(definition, program);

  for (const [tokenIn, tokenOut, expectedSwap0To1] of [
    [USDT, USDC, true],
    [USDC, USDT, false],
  ] as const) {
    const directInput = buildDirectInput(program, tokenIn, tokenOut);
    const compiled = buildDeclarativeExecutionProgram(
      program.execution as DeclarativeConversionExecution,
      directInput,
      values,
      { math, foldedStaticCallResults },
    );
    const programHex = hexlify(compiled.bytes());
    assert.equal(programHex.includes("b7791bf2"), false);

    // Verify SelectorNativeRuntime.buildRuntimeLeg produces identical folded bytecode via liveOptimization.
    const candidate = { target: POOL };
    attachLiveCandidateExecutionOptimization(candidate, { foldedStaticCallResults });
    const leg = runtime.buildRuntimeLeg({
      candidate,
      descriptor: { target: POOL, pool: POOL, tokenIn, tokenOut, executionPolicy: { executionRoundingRawUnits: 0n } },
      route: directInput.route,
      executor: EXECUTOR,
      recipient: EXECUTOR,
      source: SOURCE,
      runtimeEvidence: [],
    });
    assert(leg);
    assert.equal(hexlify(leg.program), programHex);

    const amountIn = 5_000_000n;
    const amountOut = 4_995_000n;
    let balIn = 10_000_000n;
    let balOut = 0n;
    let allowance = 0n;
    const approveAmounts: bigint[] = [];

    inspectRuntime(programHex, amountIn, {
      nativeBalance: () => 0n,
      call(c) {
        assert.notEqual(c.data.slice(0, 10).toLowerCase(), CONSTANTS_VIEW_SELECTOR);
        if (c.target.toLowerCase() === POOL.toLowerCase()) {
          assert.equal(c.patches.some(p => p.offset === 4), false);
          assert.equal(BigInt("0x" + c.template.slice(10, 74)), expectedSwap0To1 ? 1n : 0n);
          const decoded = POOL_ABI.decodeFunctionData("swapIn", c.data);
          assert.equal(decoded[0], expectedSwap0To1);
          assert.equal(decoded[1], amountIn);
          assert.equal(c.value, 0n);
          balIn -= amountIn;
          balOut += amountOut;
          return toBeHex(amountOut, 32);
        }
        const parsed = POOL_ABI.parseTransaction({ data: c.data })!;
        if (parsed.name === "balanceOf") {
          return toBeHex(c.target.toLowerCase() === tokenIn.toLowerCase() ? balIn : balOut, 32);
        }
        if (parsed.name === "approve") {
          approveAmounts.push(BigInt(parsed.args[1]));
          allowance = BigInt(parsed.args[1]);
          return toBeHex(1, 32);
        }
        if (parsed.name === "allowance") return toBeHex(allowance, 32);
        throw new Error(`unexpected call: ${parsed.name}`);
      },
    });
    assert.deepEqual(approveAmounts, [0n, amountIn, 0n]);
  }
});

test("Fluid DEX rejects mismatched pair and reverted constantsView during static folding, while keeping unfolded fallback", async () => {
  const definition = await loadInMemoryFluidDexDefinition();
  const { program } = selectSingleExecution(definition);
  const values = compileDeclarativeValues({ abi: {}, constants: {}, expressions: {}, programs: {} });
  const math = createDeclarativeRuntimeMathRegistry(program.runtimeMath!.models).bind({
    version: program.runtimeMath!.version,
    entries: program.runtimeMath!.entries,
  });

  const foldedStaticCallResults = new Map<string, string>([
    [`${POOL.toLowerCase()}:0xb7791bf2`, encodeConstantsViewPayload(USDT, USDC)],
  ]);

  assert.throws(
    () =>
      buildDeclarativeExecutionProgram(
        program.execution as DeclarativeConversionExecution,
        buildDirectInput(program, DAI, USDC),
        values,
        { math, foldedStaticCallResults },
      ),
    /folded static check failed/,
  );

  assert.throws(
    () =>
      buildDeclarativeExecutionProgram(
        program.execution as DeclarativeConversionExecution,
        buildDirectInput(program, ZeroAddress, USDC),
        values,
        { math, foldedStaticCallResults },
      ),
    /folded static check failed/,
  );

  assert.throws(
    () =>
      buildDeclarativeExecutionProgram(
        program.execution as DeclarativeConversionExecution,
        buildDirectInput(program, USDT, USDC),
        values,
        {
          math,
          foldedStaticCallResults: new Map([[`${POOL.toLowerCase()}:0xb7791bf2`, "reverted"]]),
        },
      ),
    /immutable static topology call reverted on pool/,
  );

  // Without foldedStaticCallResults (e.g. trial compilation), constantsView() remains an on-chain static step.
  const unfolded = buildDeclarativeExecutionProgram(
    program.execution as DeclarativeConversionExecution,
    buildDirectInput(program, USDT, USDC),
    values,
    { math },
  );
  assert.equal(hexlify(unfolded.bytes()).includes("b7791bf2"), true);
});
