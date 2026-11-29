import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, getBytes, hexlify, keccak256, toBeHex } from "ethers";
import { compileSelectorExecutionSource, readSelectorProgramSourcesSync } from "../build-selector-execution-source.js";
import { readSelectorDiscoveryRuleHash } from "../venues/selector-discovery-rule-hash.js";
import { normalizeSelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { selectExecutionPrograms, selectSingleExecution } from "../venues/selector-program-role.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import { assertRuntimeGuardRejects, inspectRuntime } from "./runtime-program-testkit.js";

const sha256Json = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const scriptsDir = new URL("../../../../scripts/", import.meta.url);

const APPROVAL_FAMILIES = [
  "26599850",
  "2b2dfd2c",
  "2ebe07c8",
  "40c10f19",
  "5e5144eb",
  "6e553f65",
  "8201aa3f",
  "8d7ef9bb",
  "94bf804d",
  "95991276",
  "a0712d68",
  "b72df5de",
  "d01d073a",
  "df791e50",
  "ea598cb0",
  "f5720c4a",
] as const;

const ALL_W1_FAMILIES = ["48c89491", ...APPROVAL_FAMILIES] as const;

const V4_POOL_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";
const USDT_MAINNET = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const WETH_MAINNET = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const TOKEN_HIGH = "0xf000000000000000000000000000000000000001";

async function loadAndVerifyFamily(hex: string) {
  const familyDir = new URL(`../venues/selector-native/selector-${hex}-family/`, import.meta.url);
  const execSrc = JSON.parse(readFileSync(new URL("execution.source.json", familyDir), "utf8"));
  const idUrl = new URL("identity.source.json", familyDir);
  const idSrc = existsSync(idUrl) ? JSON.parse(readFileSync(idUrl, "utf8")) : undefined;
  const programSources = readSelectorProgramSourcesSync(familyDir);
  const ruleHash = await readSelectorDiscoveryRuleHash(familyDir, scriptsDir);
  const compiled = compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources);
  const generated = JSON.parse(readFileSync(new URL(`selector-${hex}.json`, familyDir), "utf8"));
  assert.deepEqual(generated, compiled, `selector-${hex}.json does not match freshly compiled source`);
  const normalized = normalizeSelectorNativeExecutionDefinition(generated);
  return { execSrc, compiled, normalized };
}

for (const hex of ALL_W1_FAMILIES) {
  test(`W1 family 0x${hex} selector-${hex}.json matches freshly compiled execution source`, async () => {
    const { execSrc, normalized } = await loadAndVerifyFamily(hex);
    if (hex === "df791e50") {
      assert.equal(execSrc.activation.enabled, false, "0xdf791e50 must remain disabled in execution.source.json");
      assert.equal(normalized.activation?.enabled, false);
    }
    if (hex === "48c89491") {
      const single = selectSingleExecution(normalized).program;
      const unlockStep = (single.execution as any).steps.find((s: any) => s.id === "unlock");
      assert(unlockStep?.frame?.callback?.steps);
      const payStep = unlockStep.frame.callback.steps.find((s: any) => s.id === "pay");
      const settleTokenStep = unlockStep.frame.callback.steps.find((s: any) => s.id === "settleToken");
      assert(payStep?.call);
      assert.equal(payStep.call.save, undefined, "v4-unlock pay step must not decode a bool return word");
      assert.equal(payStep.call.checks, undefined, "v4-unlock pay step must not check a bool return word");
      assert.deepEqual(settleTokenStep?.call?.save, { settledToken: 0 });
      assert.deepEqual(settleTokenStep?.call?.checks, [
        { left: { runtime: "settledToken" }, operator: "eq", right: { runtime: "settleDebt" } },
      ]);
    } else {
      const execProgs = selectExecutionPrograms(normalized);
      assert(execProgs.length >= 1);
      for (const { program } of execProgs) {
        const approvalSteps = ((program.execution as any).steps as any[]).filter(s => s.approval !== undefined);
        assert(approvalSteps.length >= 1, `0x${hex} expected at least one approval step`);
        for (const step of approvalSteps) {
          assert.equal(step.approval.mode, "exact-clear");
          assert.equal(step.approval.verifyAllowance, true);
          assert.equal(step.approval.requireBool, undefined, `0x${hex} approval must omit requireBool`);
        }
      }
    }
  });
}

const v4Abi = new Interface([
  "function balanceOf(address) view returns (uint256)",
  "function unlock(bytes data) returns (bytes)",
  "function unlockCallback(bytes data) returns (bytes)",
  "function swap((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key,(bool zeroForOne,int256 amountSpecified,uint160 sqrtPriceLimitX96) params,bytes hookData) returns (int256 swapDelta)",
  "function take(address currency,address recipient,uint256 amount)",
  "function sync(address currency)",
  "function transfer(address to,uint256 amount) returns (bool)",
  "function settle() payable returns (uint256)",
]);

function buildV4TrialProgram(
  def: ReturnType<typeof normalizeSelectorNativeExecutionDefinition>,
  currency0: string,
  currency1: string,
  zeroForOne: boolean,
) {
  const tuple = [currency0, currency1, "3000", "60", toBeHex(0, 20)] as const;
  const poolId = keccak256(
    AbiCoder.defaultAbiCoder().encode(["address", "address", "uint24", "int24", "address"], tuple),
  );
  const recipes = compileSqlExecutionParamPlan(def).recipes.map(({ index, requirements }) => ({
    index,
    observed: requirements.flatMap(({ key, sources }) => {
      const t = sources.find(s => s.kind === "pool-id-tuple");
      return t ? [{ key, kind: t.kind, value: tuple[t.member]! }] : [];
    }),
    missing: [],
  }));
  const executor = toBeHex(0x44, 20);
  const origin = toBeHex(0x55, 20);
  const source = { number: 21_500_000, generation: 1, hash: toBeHex(21_500_000, 32) };
  const tokenIn = zeroForOne ? currency0 : currency1;
  const tokenOut = zeroForOne ? currency1 : currency0;
  const compiled = compileSqlTrialLegs({
    source,
    definition: def,
    executor,
    transactionOrigin: origin,
    edge: {
      chainId: 1,
      selector: "0x48c89491",
      poolAddress: V4_POOL_MANAGER,
      poolId,
      poolNamespace: "contract-pool-id",
      tokenIn,
      tokenOut,
      hookData: "0x",
      executionParamEvidence: {
        consensus: "uniform",
        definitionSha256: sha256Json(def),
        txHash: toBeHex(0x999, 32),
        callPath: "",
        innerSwapPath: "0,1",
        recipes,
      },
    },
  });
  assert.equal(compiled.legs.length, 1, compiled.issues.join("; "));
  return { program: compiled.legs[0]!.leg.program, executor, tokenIn, tokenOut };
}

for (const zeroForOne of [true, false]) {
  const currency0 = zeroForOne ? USDT_MAINNET : WETH_MAINNET;
  const currency1 = zeroForOne ? TOKEN_HIGH : USDT_MAINNET;
  const label = zeroForOne ? "zero-for-one (USDT currency0)" : "one-for-zero (USDT currency1)";

  test(`0x48c89491 (v4-unlock) ${label} succeeds with void-returning USDT transfer ("0x") and rejects short settle()`, async () => {
    const { normalized: def } = await loadAndVerifyFamily("48c89491");
    const { program, executor, tokenIn, tokenOut } = buildV4TrialProgram(def, currency0, currency1, zeroForOne);
    assert.equal(tokenIn, USDT_MAINNET);

    function runV4(options: { transferReturn: string; transferredRatio?: "full" | "zero" | "short" }) {
      const amountIn = 2_500_000n;
      const expectedOut = 1_234_567n;
      let walletIn = 10_000_000n;
      let walletOut = 500n;
      let managerBalIn = 80_000_000n;
      let syncedBalIn = 0n;
      let transferCalls = 0;
      let settleCalls = 0;

      const host = {
        nativeBalance: () => 0n,
        call(c: { target: string; data: string }): string {
          const tx = v4Abi.parseTransaction({ data: c.data })!;
          const target = c.target.toLowerCase();
          if (tx.name === "balanceOf") {
            const who = String(tx.args[0]).toLowerCase();
            if (target === tokenIn) return toBeHex(who === executor ? walletIn : managerBalIn, 32);
            assert.equal(target, tokenOut);
            return toBeHex(walletOut, 32);
          }
          if (tx.name === "unlock") {
            assert.equal(target, V4_POOL_MANAGER);
            const raw = getBytes(tx.args[0]);
            assert.equal(raw[0], 0x0e);
            const childAmount = BigInt(hexlify(raw.slice(1, 33)));
            const childLen = (raw[33]! << 16) | (raw[34]! << 8) | raw[35]!;
            const childProgram = hexlify(raw.slice(36, 36 + childLen));
            inspectRuntime(childProgram, childAmount, {
              ...host,
              calldata: v4Abi.encodeFunctionData("unlockCallback", [tx.args[0]]),
            });
            return v4Abi.encodeFunctionResult("unlock", ["0x"]);
          }
          if (tx.name === "swap") {
            assert.equal(target, V4_POOL_MANAGER);
            const negDebt = BigInt.asUintN(128, -amountIn);
            const posOut = BigInt.asUintN(128, expectedOut);
            const packed = zeroForOne ? (negDebt << 128n) | posOut : (posOut << 128n) | negDebt;
            return toBeHex(packed, 32);
          }
          if (tx.name === "take") {
            assert.equal(target, V4_POOL_MANAGER);
            assert.equal(String(tx.args[0]).toLowerCase(), tokenOut);
            assert.equal(String(tx.args[1]).toLowerCase(), executor);
            walletOut += BigInt(tx.args[2]);
            return "0x";
          }
          if (tx.name === "sync") {
            assert.equal(target, V4_POOL_MANAGER);
            assert.equal(String(tx.args[0]).toLowerCase(), tokenIn);
            syncedBalIn = managerBalIn;
            return "0x";
          }
          if (tx.name === "transfer") {
            assert.equal(target, tokenIn);
            assert.equal(String(tx.args[0]).toLowerCase(), V4_POOL_MANAGER);
            const debt = BigInt(tx.args[1]);
            assert.equal(debt, amountIn);
            transferCalls++;
            const actualMoved =
              options.transferredRatio === "zero"
                ? 0n
                : options.transferredRatio === "short"
                  ? debt - 1n
                  : debt;
            walletIn -= actualMoved;
            managerBalIn += actualMoved;
            return options.transferReturn;
          }
          if (tx.name === "settle") {
            assert.equal(target, V4_POOL_MANAGER);
            settleCalls++;
            return toBeHex(managerBalIn - syncedBalIn, 32);
          }
          assert.fail(`unexpected V4 call: ${tx.name}`);
        },
      };

      inspectRuntime(program, amountIn, host);
      assert.equal(transferCalls, 1);
      assert.equal(settleCalls, 1);
      assert.equal(walletIn, 10_000_000n - amountIn);
      assert.equal(walletOut, 500n + expectedOut);
    }

    // Void-returning USDT ("0x") succeeds when PoolManager.settle() confirms exact settleDebt
    runV4({ transferReturn: "0x", transferredRatio: "full" });

    // Standard ERC-20 returning true also succeeds
    runV4({ transferReturn: toBeHex(1, 32), transferredRatio: "full" });

    // Silent no-op transfer (settle() returns 0 < settleDebt) fails at settleToken equality check
    assertRuntimeGuardRejects(
      () => runV4({ transferReturn: "0x", transferredRatio: "zero" }),
      "equality",
    );

    // Fee-on-transfer / partial transfer (settle() returns settleDebt - 1) fails at settleToken equality check
    assertRuntimeGuardRejects(
      () => runV4({ transferReturn: "0x", transferredRatio: "short" }),
      "equality",
    );
  });
}

test('0x6e553f65 (deposit) succeeds with void-returning USDT approve ("0x") and rejects when allowance stays 0 or uncleared', async () => {
  const { normalized: def } = await loadAndVerifyFamily("6e553f65");
  const vault = toBeHex(0x33, 20);
  const executor = toBeHex(0x44, 20);
  const origin = toBeHex(0x55, 20);
  const source = { number: 21_500_000, generation: 1, hash: toBeHex(21_500_000, 32) };
  const recipes = compileSqlExecutionParamPlan(def).recipes.map(({ index, requirements }) => ({
    index,
    observed: [],
    missing: requirements.filter(r => !r.sources.some(s => ["runtime", "edge", "fixed"].includes(s.kind))).map(r => r.key),
  }));

  const trial = compileSqlTrialLegs({
    source,
    definition: def,
    executor,
    transactionOrigin: origin,
    edge: {
      chainId: 1,
      selector: "0x6e553f65",
      poolAddress: vault,
      tokenIn: USDT_MAINNET,
      tokenOut: vault,
      executionParamEvidence: {
        consensus: "uniform",
        definitionSha256: sha256Json(def),
        txHash: toBeHex(0x777, 32),
        callPath: "",
        innerSwapPath: null,
        recipes,
      },
    },
  });
  assert.equal(trial.legs.length, 1, trial.issues.join("; "));
  const program = trial.legs[0]!.leg.program;

  const depositAbi = new Interface([
    "function balanceOf(address) view returns (uint256)",
    "function approve(address, uint256) returns (bool)",
    "function allowance(address, address) view returns (uint256)",
    "function deposit(uint256, address) returns (uint256)",
  ]);

  function runDeposit(mode: "void-ok" | "allowance-zero" | "allowance-uncleared") {
    const amountIn = 5_000_000n;
    const sharesOut = 4_950_000n;
    let usdtBal = 20_000_000n;
    let shareBal = 100n;
    let allowance = 77n; // non-zero standing allowance cleared by exact-clear approve(0)
    let deposits = 0;
    const approveAmounts: bigint[] = [];

    inspectRuntime(program, amountIn, {
      nativeBalance: () => 0n,
      call(c) {
        const tx = depositAbi.parseTransaction({ data: c.data })!;
        const target = c.target.toLowerCase();
        if (tx.name === "balanceOf") {
          assert.equal(String(tx.args[0]).toLowerCase(), executor);
          return toBeHex(target === USDT_MAINNET ? usdtBal : shareBal, 32);
        }
        if (tx.name === "approve") {
          assert.equal(target, USDT_MAINNET);
          assert.equal(String(tx.args[0]).toLowerCase(), vault);
          const requested = BigInt(tx.args[1]);
          approveAmounts.push(requested);
          if (mode === "allowance-zero") {
            allowance = 0n;
          } else if (mode === "allowance-uncleared" && deposits > 0 && requested === 0n) {
            allowance = 1n;
          } else {
            allowance = requested;
          }
          // Mainnet USDT approve(address,uint256) returns void ("0x")
          return "0x";
        }
        if (tx.name === "allowance") {
          assert.equal(target, USDT_MAINNET);
          assert.equal(String(tx.args[0]).toLowerCase(), executor);
          assert.equal(String(tx.args[1]).toLowerCase(), vault);
          return toBeHex(allowance, 32);
        }
        if (tx.name === "deposit") {
          assert.equal(target, vault);
          assert.equal(BigInt(tx.args[0]), amountIn);
          assert.equal(String(tx.args[1]).toLowerCase(), executor);
          assert.equal(allowance, amountIn);
          deposits++;
          allowance = 0n;
          usdtBal -= amountIn;
          shareBal += sharesOut;
          return toBeHex(sharesOut, 32);
        }
        assert.fail(`unexpected deposit call: ${tx.name}`);
      },
    });

    return { deposits, approveAmounts, allowance, usdtBal, shareBal, amountIn, sharesOut };
  }

  const ok = runDeposit("void-ok");
  assert.equal(ok.deposits, 1);
  assert.deepEqual(ok.approveAmounts, [0n, ok.amountIn, 0n]);
  assert.equal(ok.allowance, 0n);
  assert.equal(ok.usdtBal, 20_000_000n - ok.amountIn);
  assert.equal(ok.shareBal, 100n + ok.sharesOut);

  // Fails before deposit() when approve("0x") leaves allowance at 0
  assertRuntimeGuardRejects(() => runDeposit("allowance-zero"), "equality");

  // Fails if post-deposit approve(0) leaves residual non-zero allowance
  assertRuntimeGuardRejects(() => runDeposit("allowance-uncleared"), "equality");
});
