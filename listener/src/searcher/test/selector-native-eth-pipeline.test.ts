import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { AbiCoder, Interface, ZeroAddress, getBytes, hexlify, id, keccak256, toBeHex } from "ethers";
import { RuntimeAmountProgram, runtimeAmountFlowAdapter, runtimeDeferredPayment } from "../../adapters/runtime-amount-program.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import { buildRuntimeSettlementRoot } from "../simulator/runtime-settlement.js";
import { STARTUP_RECEIPT_TOPIC, compileStartupPrefix, startupPrefixReceipts } from "../simulator/startup-prefix-program.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import { selectorSourceGraphNomination } from "../venues/selector-source-graph.js";
import { issueDirectSelectorSourceIdentity } from "../venues/selector-source-identity.js";
import { inspectRuntime, type RuntimeCall } from "./runtime-program-testkit.js";
import { loadCompiledSelectorFamily, replayRealTxDiscovery } from "./selector-real-tx-replay-testkit.js";

const SOURCE = Object.freeze({
  number: 21500000,
  generation: 1,
  hash: "0x" + "ab".repeat(32),
});
const EXECUTOR = "0x1111111111111111111111111111111111111111";
const ORIGIN = "0x2222222222222222222222222222222222222222";
const WETH = ADDR.WETH.toLowerCase();
const TOKEN = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const POOL = "0x3333333333333333333333333333333333333333";
const V4_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";

function defOf(selector: string) {
  const hit = GENERATED_PRODUCTION_FAMILY_ENTRIES.find(
    e => e.module.selectorFamilyModule.definition.selector === selector,
  );
  assert(hit, `missing family ${selector}`);
  return hit.module.selectorFamilyModule.definition;
}

test("0x2e1a7d4d discovers and executes both WETH9.withdraw (WETH -> 0x0) and Sett.withdraw (share -> ERC20)", async () => {
  const { definition, rule, discoverFn } = await loadCompiledSelectorFamily("0x2e1a7d4d");
  const wethAbi = new Interface([
    "function withdraw(uint256 wad)",
    "event Withdrawal(address indexed src, uint256 wad)",
  ]);
  const wad = 5n * 10n ** 18n;
  const wethLog = wethAbi.encodeEventLog("Withdrawal", [EXECUTOR, wad]);
  const wethSample = {
    txHash: "0x" + "77".repeat(32),
    blockNumber: SOURCE.number,
    blockHash: SOURCE.hash,
    frames: [
      {
        path: "",
        ok: true,
        kind: "call",
        sender: EXECUTOR,
        target: WETH,
        input: wethAbi.encodeFunctionData("withdraw", [wad]),
        output: "0x",
        value: "0x0",
      },
      {
        path: "0",
        ok: true,
        kind: "call",
        sender: WETH,
        target: EXECUTOR,
        input: "0x",
        output: "0x",
        value: toBeHex(wad),
      },
    ],
    logs: [
      {
        idx: 0,
        emitter: WETH,
        topics: wethLog.topics as string[],
        data: wethLog.data,
      },
    ],
  };

  const { edges } = await replayRealTxDiscovery({
    selector: "0x2e1a7d4d",
    rule,
    discoverFn,
    sample: wethSample as any,
  });
  assert.equal(edges.length, 1);
  assert.equal(edges[0]!.tokenIn.toLowerCase(), WETH);
  assert.equal(edges[0]!.tokenOut, ZeroAddress);

  const edge = {
    chainId: 1 as const,
    selector: "0x2e1a7d4d",
    poolAddress: WETH,
    tokenIn: WETH,
    tokenOut: ZeroAddress,
  };
  const graph = selectorSourceGraphNomination(definition, edge as any);
  assert.equal(graph.tokenIn, WETH);
  assert.equal(graph.tokenOut, ZeroAddress);

  const direct = issueDirectSelectorSourceIdentity({ definition, edge: edge as any, source: SOURCE });
  assert.equal(direct.matches.length, 1);
  const trial = compileSqlTrialLegs({
    definition,
    edge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    sourceIdentity: direct.matches[0],
  });
  assert.equal(trial.legs.length, 1, trial.issues.join("; "));

  let wethBal = 10n * 10n ** 18n;
  let ethBal = 1n * 10n ** 18n;
  const erc20Abi = new Interface(["function balanceOf(address) view returns (uint256)", "function withdraw(uint256)"]);
  inspectRuntime(trial.legs[0]!.leg.program, wad, {
    nativeBalance: () => ethBal,
    call(c: RuntimeCall) {
      const parsed = erc20Abi.parseTransaction({ data: c.data })!;
      if (parsed.name === "balanceOf") return toBeHex(wethBal, 32);
      assert.equal(parsed.name, "withdraw");
      assert.equal(c.target.toLowerCase(), WETH);
      assert.equal(BigInt(parsed.args[0]), wad);
      wethBal -= wad;
      ethBal += wad;
      return "0x";
    },
  });
  assert.equal(wethBal, 5n * 10n ** 18n);
  assert.equal(ethBal, 6n * 10n ** 18n);
});

test("0x48c89491 UniV4 native ETH <-> WETH pool compiles distinct directions without asset collapse", () => {
  const v4Def = defOf("0x48c89491");
  assert(v4Def.domain === "swap");
  const tuple = [ZeroAddress, WETH, "500", "10", ZeroAddress];
  const poolId = keccak256(AbiCoder.defaultAbiCoder().encode(["address", "address", "uint24", "int24", "address"], tuple));
  const recipes = compileSqlExecutionParamPlan(v4Def).recipes.map(({ index, requirements }) => ({
    index,
    observed: requirements.flatMap(({ key, sources }) => {
      const t = sources.find(s => s.kind === "pool-id-tuple");
      return t ? [{ key, kind: "pool-id-tuple" as const, value: tuple[t.member]! }] : [];
    }),
    missing: [],
  }));
  const definitionSha256 = createHash("sha256").update(JSON.stringify(v4Def)).digest("hex");

  for (const [tokenIn, tokenOut] of [[ZeroAddress, WETH], [WETH, ZeroAddress]] as const) {
    const res = compileSqlTrialLegs({
      definition: v4Def,
      source: SOURCE,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      edge: {
        chainId: 1,
        selector: "0x48c89491",
        poolAddress: V4_MANAGER,
        poolId,
        poolNamespace: "contract-pool-id",
        tokenIn,
        tokenOut,
        executionParamEvidence: {
          consensus: "uniform",
          definitionSha256,
          txHash: "0x" + "12".repeat(32),
          callPath: "",
          innerSwapPath: "0,1",
          recipes,
        },
      },
    });
    assert.equal(res.legs.length, 1, res.issues.join("; "));
    assert.equal(res.legs[0]!.tokenIn, tokenIn);
    assert.equal(res.legs[0]!.tokenOut, tokenOut);
  }
});

test("startup prefix and closed-loop settlement execute WETH -> 0x0 -> Token -> WETH via nativeBalance", () => {
  const withdrawDef = defOf("0x2e1a7d4d");
  const buyTokenDef = defOf("0xad65d76d");
  const sellTokenDef = defOf("0x95e3c50b");

  const mkLeg = (def: any, poolAddress: string, tokenIn: string, tokenOut: string) => {
    const edge = { chainId: 1 as const, selector: def.selector, poolAddress, tokenIn, tokenOut };
    const direct = issueDirectSelectorSourceIdentity({ definition: def, edge: edge as any, source: SOURCE });
    const trial = compileSqlTrialLegs({
      definition: def,
      edge,
      source: SOURCE,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      sourceIdentity: direct.matches[0],
    });
    assert.equal(trial.legs.length, 1, `${def.selector}: ${trial.issues.join("; ")}`);
    return trial.legs[0]!;
  };

  const legUnwrap = mkLeg(withdrawDef, WETH, WETH, ZeroAddress);
  const legEthToToken = mkLeg(buyTokenDef, POOL, ZeroAddress, TOKEN);
  const legTokenToEth = mkLeg(sellTokenDef, POOL, TOKEN, ZeroAddress);

  // 1. Startup prefix: seed WETH -> unwrap to 0x0 -> swap 0x0 to TOKEN
  const amountSeed = 1000n;
  const compiledPrefix = compileStartupPrefix({
    amount: amountSeed,
    legs: [
      { tokenIn: WETH, tokenOut: ZeroAddress, program: legUnwrap.leg.program },
      { tokenIn: ZeroAddress, tokenOut: TOKEN, program: legEthToToken.leg.program },
    ],
  }, EXECUTOR);

  const prefixBytes = getBytes(compiledPrefix.scriptHex);
  assert.equal(prefixBytes[0], 0x0e);
  const prefixProgram = hexlify(prefixBytes.slice(36));

  const abi = new Interface([
    "function deposit() payable",
    "function withdraw(uint256)",
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address,address) view returns (uint256)",
    "function approve(address,uint256) returns (bool)",
    "function ethToTokenTransferInput(uint256,uint256,address) payable returns (uint256)",
    "function tokenToEthSwapInput(uint256,uint256,uint256) returns (uint256)",
    "function record(uint256,uint256,uint256,uint256)",
  ]);

  let ethBal = 5000n;
  let wethBal = 200n;
  let tokBal = 50n;
  let tokAllow = 0n;
  const prefixLogs: any[] = [];

  const hostCall = (c: RuntimeCall): string => {
    const target = c.target.toLowerCase();
    if (target === compiledPrefix.recorder.toLowerCase()) {
      prefixLogs.push({
        address: c.target,
        topics: [STARTUP_RECEIPT_TOPIC],
        data: "0x" + c.data.slice(10),
      });
      return "0x";
    }
    const tx = abi.parseTransaction({ data: c.data, value: c.value })!;
    if (tx.name === "balanceOf") {
      return toBeHex(target === WETH ? wethBal : tokBal, 32);
    }
    if (tx.name === "allowance") return toBeHex(tokAllow, 32);
    if (tx.name === "approve") {
      tokAllow = BigInt(tx.args[1]);
      return toBeHex(1, 32);
    }
    if (tx.name === "deposit") {
      ethBal -= c.value;
      wethBal += c.value;
      return "0x";
    }
    if (tx.name === "withdraw") {
      const amt = BigInt(tx.args[0]);
      wethBal -= amt;
      ethBal += amt;
      return "0x";
    }
    if (tx.name === "ethToTokenTransferInput") {
      ethBal -= c.value;
      const out = c.value * 2n;
      tokBal += out;
      return toBeHex(out, 32);
    }
    if (tx.name === "tokenToEthSwapInput") {
      const amt = BigInt(tx.args[0]);
      assert(tokAllow >= amt);
      tokAllow -= amt;
      tokBal -= amt;
      const out = amt * 6n / 10n; // 2000 token -> 1200 ETH (+200 profit!)
      ethBal += out;
      return toBeHex(out, 32);
    }
    throw new Error(`unexpected call ${tx.name}`);
  };

  inspectRuntime(prefixProgram, amountSeed, { nativeBalance: () => ethBal, call: hostCall }, { output: true });
  const receipts = startupPrefixReceipts(prefixLogs, compiledPrefix);
  assert.equal(receipts.length, 3);
  assert.deepEqual(
    receipts.map(r => [r.hop, r.amountIn, r.amountSpent, r.amountOut]),
    [
      [-1, 1000n, 1000n, 1000n],
      [0, 1000n, 1000n, 1000n],
      [1, 1000n, 1000n, 2000n],
    ],
  );

  // 2. Closed-loop 0x0 native ETH cycle via runtimeAmountFlowAdapter (0x0 -> TOKEN -> 0x0)
  ethBal = 5000n;
  tokBal = 50n;
  tokAllow = 0n;
  const flowEncoded = runtimeAmountFlowAdapter.encode({
    adapterId: "runtime-amount-flow",
    target: EXECUTOR,
    tokenIn: ZeroAddress,
    tokenOut: ZeroAddress,
    amount: 1000n,
    params: {
      minimumReturn: 1150n,
      quoteToleranceRawUnits: 0n,
      legs: JSON.stringify([
        { tokenIn: ZeroAddress, tokenOut: TOKEN, program: legEthToToken.leg.program },
        { tokenIn: TOKEN, tokenOut: ZeroAddress, program: legTokenToEth.leg.program },
      ]),
    },
    children: [],
  } as any, EXECUTOR, new Uint8Array());
  assert.equal(flowEncoded[0], 0x0e, "native ETH flow must encode to 0x0e RuntimeAmountKernel");
  inspectRuntime(hexlify(flowEncoded.slice(36)), 1000n, { nativeBalance: () => ethBal, call: hostCall }, { output: true });
  assert.equal(ethBal, 5200n);
  assert.equal(tokBal, 50n);

  // 3. 3-hop WETH -> 0x0 -> TOKEN -> WETH closed-loop via runtimeAmountFlowAdapter
  const legWrapDeposit = hexlify(
    new RuntimeAmountProgram()
      .call(WETH, abi.encodeFunctionData("deposit"), { valueReg: 0 })
      .bytes(),
  );
  ethBal = 5000n;
  wethBal = 1200n;
  tokBal = 50n;
  tokAllow = 0n;
  const threeHopEncoded = runtimeAmountFlowAdapter.encode({
    adapterId: "runtime-amount-flow",
    target: EXECUTOR,
    tokenIn: WETH,
    tokenOut: WETH,
    amount: 1000n,
    params: {
      minimumReturn: 1150n,
      quoteToleranceRawUnits: 0n,
      legs: JSON.stringify([
        { tokenIn: WETH, tokenOut: ZeroAddress, program: legUnwrap.leg.program },
        { tokenIn: ZeroAddress, tokenOut: TOKEN, program: legEthToToken.leg.program },
        { tokenIn: TOKEN, tokenOut: ZeroAddress, program: legTokenToEth.leg.program },
        { tokenIn: ZeroAddress, tokenOut: WETH, program: legWrapDeposit },
      ]),
    },
    children: [],
  } as any, EXECUTOR, new Uint8Array());
  assert.equal(threeHopEncoded[0], 0x0e);
  inspectRuntime(hexlify(threeHopEncoded.slice(36)), 1000n, { nativeBalance: () => ethBal, call: hostCall }, { output: true });
  assert.equal(wethBal, 1400n);
  assert.equal(ethBal, 5000n);
  assert.equal(tokBal, 50n);

  // 4. buildRuntimeSettlementRoot with intermediate 0x0 ETH (WETH -> 0x0 -> WETH)
  const quoteDouble = hexlify(
    new RuntimeAmountProgram().constant(1, 2n).math("mul", 0, 0, 1).bytes(),
  );
  const settledNode = buildRuntimeSettlementRoot({
    executor: EXECUTOR,
    amount: 500n,
    minimumProfit: 0n + 1n,
    legs: [
      {
        actionAdapterId: legUnwrap.leg.actionAdapterId,
        program: legUnwrap.leg.program,
        tokenIn: WETH,
        tokenOut: ZeroAddress,
        settlement: { quoteOutput: true, directOutput: true },
      },
      {
        actionAdapterId: "synthetic-wrap-callback",
        program: legWrapDeposit,
        tokenIn: ZeroAddress,
        tokenOut: WETH,
        settlement: { deferredInput: EXECUTOR },
      },
    ],
    build(index, req) {
      if (index === 0 && req.kind === "quote-output") return { actionAdapterId: "q", program: quoteDouble };
      if (index === 0 && req.kind === "direct-output") return legUnwrap.leg;
      if (index === 1 && req.kind === "deferred-input") {
        // Run paymentProgram (unwraps 500 WETH -> 500 ETH), then deposit 500 ETH + bonus 10 ETH -> 510 WETH
        const p = new RuntimeAmountProgram()
          .constant(3, req.paymentAmount)
          .run(req.paymentProgram, 3, 4)
          .constant(5, 10n)
          .math("add", 4, 4, 5)
          .call(WETH, abi.encodeFunctionData("deposit"), { valueReg: 4 });
        return { actionAdapterId: "deferred-wrap", program: hexlify(p.bytes()) };
      }
      return null;
    },
  });
  assert(settledNode, "expected buildRuntimeSettlementRoot to accept intermediate 0x0 ETH");
  assert(typeof settledNode.params.settlementProgram === "string");
});
