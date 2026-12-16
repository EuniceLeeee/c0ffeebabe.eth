import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { DEFAULT_BUILDER_ENDPOINTS } from "../../submitter.js";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import {
  brandCompiledExecutionLeg,
  brandExecutionLegSession,
} from "../execution/execution-leg-policy.js";
import { BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import { BackrunRouteCompilerImpl } from "../backrun/backrun-route-compiler.js";
import { VictimOverlayEvaluator, type BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import { BuilderBundleExecutor } from "../execution/builder-bundle-channel.js";
import { MevBlockerExecutor } from "../execution/mev-blocker-channel.js";
import { DSLO, encodeDsloFill, parseDsloOrder, signedDsloQuote } from "../orderflow/kyberswap-dslo.js";
import { DsloSource } from "../orderflow/kyberswap-dslo-source.js";
import { startPublicQuoteStream } from "../runtime/public-quote-stream.js";
import { routeBackrunWaveBySource } from "../runtime/public-mempool-backrun-trigger.js";

const W = ADDR.WETH.toLowerCase(), U = ADDR.USDC.toLowerCase();
const executor = "0xaa700e1ea7dadb5d426fab0b70f88013c2cd13bc";
const maker = "0x503e3ef8c7fad1bb7e1c60bcc5471655f349fc84";
const pool = "0x" + "33".repeat(20);
const unit = 10n ** 18n;
const now = () => Math.floor(Date.now() / 1000);
const word = (n: bigint) => ethers.toBeHex(n, 32).slice(2);
function row(m = unit, t = 3_000_000_000n) {
  return {
    id: 73, chainId: "1", contractAddress: DSLO, maker, receiver: maker, salt: "12",
    signature: "aa".repeat(65), makerAsset: W, takerAsset: U, expiredAt: now() + 900,
    allowedSenders: ethers.ZeroAddress, feeConfig: "0", makingAmount: String(m), takingAmount: String(t),
    filledMakingAmount: "0", filledTakingAmount: "0", getMakerAmount: "f4a215c3" + word(m) + word(t),
    getTakerAmount: "0x296637bf" + word(m) + word(t),
  };
}
function op() {
  return { chainId: 1, id: 73, operatorSignature: "ab".repeat(65), operatorSignatureExpiredAt: now() + 80 };
}
function signed(m = unit, t = 3_000_000_000n) {
  return signedDsloQuote(parseDsloOrder(row(m, t), executor, now() + 12)!, op(), now() + 12, Date.now())!;
}

test("26635948#265 public witness matches full fill calldata hash, fee and transfer", () => {
  const predicate = "961d5b1e" + ethers.AbiCoder.defaultAbiCoder().encode(["address[]", "bytes[]"],
    [[DSLO, DSLO], ["0xcf6fc6e3" + word(BigInt(maker)) + word(0n), "0x63592c2b" + word(0x6b21443cn)]]).slice(2);
  const o = parseDsloOrder({
    ...row(1850000000n, 55129912894737626314550n), predicate, makerAsset: ADDR.USDT,
    takerAsset: "0xa12cc123ba206d4031d1c7f6223d1c2ec249f4f3",
    salt: "314234302807184320124001369850786035405", feeConfig: "146247597174896307899086863753429003373660166400258",
    signature: "0x5d9feb786af23d426c70905d0a2796ededf28667d6e8fe4997fcaf836d783da101df0191e3722683552d98cc99625b011cf2c6de409431200878083ca38324011b",
  }, executor, 1797340600)!;
  const taking = 6432508969750272190519n;
  const call = encodeDsloFill(o,
    "0xa6904386e296d84e1252109432bc4663c9c13c06f02f152d127a7e92c51d738e28406f6de30d023d4a720f8868cf904b5ee55dd58a34534a3e8b556610731ec71c",
    1797340658, taking);
  assert.equal(call.slice(0, 10), "0xd2f1d956");
  assert.equal(ethers.keccak256(call), "0xba2c932c22f1f30bc494a07ff9870dff6fe9db43b3d4e4c5720ad84742c9bdb6");
  assert.deepEqual(o.quote(taking), { taking, net: 215640489n });
});

test("feeConfig selects ceiling fee asset, partial capacity, exact debit and VM guards", () => {
  const feeConfig = String((1n << 192n) | (100n << 160n) | BigInt(maker));
  const o = parseDsloOrder({
    ...row(4000n, 2000n), feeConfig, filledTakingAmount: "500",
    availableMakingAmount: "2200"
  }, executor, now() + 12)!;
  assert.equal(o.maxInput, 1102n);
  assert.deepEqual(o.quote(1102n), { taking: 1100n, net: 2200n });
  assert.equal(o.quote(1103n), null);
  assert.equal(o.quote(1002n), null);
  const q = signedDsloQuote(o, op(), now() + 12, Date.now())!;
  assert.equal(q.edge.tokenIn, U);
  assert.equal(q.edge.tokenOut, W);
  assert.ok(q.program.includes("04" + U.slice(2) + DSLO.slice(2)));
  assert.ok(q.program.includes("0100004405" + "000604d2f1d956"));
  assert.ok(q.program.endsWith("0606000020030600"));
  const plain = signed();
  assert.ok(plain.program.includes("0100004400000604d2f1d956"));
  assert.ok(plain.program.startsWith("0x010001" + word(plain.maxInput) + "0201020100"));
  const partial = parseDsloOrder({ ...row(999n, 333n), filledMakingAmount: "900" }, executor, now())!;
  assert.equal(partial.maxInput, 33n);
});

test("reject stale, private, unsupported, wrong-chain, dust and mismatched signatures", () => {
  const target = now() + 12;
  for (const invalid of [{ chainId: 2 }, { contractAddress: maker }, { allowedSenders: maker }, { expiredAt: target + 3 },
  { filledMakingAmount: String(unit) }, { filledTakingAmount: "2999999999" }, { makingAmount: "-1" },
  { signature: "xx" }, { orderHash: ethers.ZeroHash }, { getMakerAmount: "" }, { interaction: "aa" }, { permit: "ff" }]) {
    assert.equal(parseDsloOrder({ ...row(), ...invalid }, executor, target), null);
  }
  const valid = parseDsloOrder({ ...row(), allowedSenders: executor, signature: "ac".repeat(868) }, executor, target)!;
  assert.ok(signedDsloQuote(valid, op(), target, Date.now()));
  for (const invalid of [{ operatorSignatureExpiredAt: target + 3 }, { chainId: 2 }, { id: 74 }, { operatorSignature: "00" }]) {
    assert.equal(signedDsloQuote(valid, { ...op(), ...invalid }, target, Date.now()), null);
  }
});

const response = (orders: unknown[]) => Response.json({ code: 0, data: { orders } });
test("bounded directed polling, learned pairs, co-signature refresh, deletion and abort teardown", async () => {
  const requests: string[] = [];
  let target = now() + 12, empty = false;
  const source = new DsloSource({
    executor, clientId: "test", pairs: W + ":" + U, targetTime: () => target, publish: () => { },
    fetch: async (url, init) => {
      assert.equal(new Headers(init?.headers).get("x-client-id"), "test");
      requests.push(String(url));
      return response(empty ? [] : String(url).includes("operator-signature") ? [op()] : [row(), { ...row(), id: 74, salt: "13" }]);
    },
  });
  const signal = new AbortController().signal;
  await source.poll(signal);
  assert.equal(source.snapshot().length, 1);
  assert.match(requests[1]!, /orderIds=73&orderIds=74/);
  source.prioritize(U, W);
  await source.poll(signal);
  assert.ok(requests[2]!.includes("makerAsset=" + U + "&takerAsset=" + W));
  target += 40;
  assert.equal(source.snapshot().length, 0);
  target -= 40;
  await source.poll(signal);
  assert.equal(source.snapshot().length, 1);
  empty = true;
  await source.poll(signal);
  assert.equal(source.snapshot().length, 0);
  await source.stop();
  let calls = 0, aborted = 0;
  const pending = new DsloSource({
    executor, targetTime: now, publish: () => assert.fail(), fetch: async (_, init) => {
      calls++;
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => { aborted++; reject(Error()); }));
    }
  });
  pending.start();
  pending.start();
  await pending.stop();
  assert.deepEqual([calls, aborted], [1, 1]);
});

function setup(rate: bigint) {
  const head = {
    number: 26636257, hash: "0x" + "ab".repeat(32), parentHash: "0x" + "cd".repeat(32),
    timestamp: now(), baseFeePerGas: 100_000_000n, gasLimit: 36_000_000n, gasUsed: 18_000_000n
  };
  const graph = new BackrunOverlayGraph();
  const edges = [[W, U], [U, W]].map(([tokenIn, tokenOut], i) => ({
    tokenIn, tokenOut, adapterId: "test", canonicalEdgeId: "base" + i, target: pool, instanceKey: pool,
    slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false,
  }));
  const rows = new Map(edges.map((e, i) => {
    const amountIn = i ? rate : unit, amountOut = i ? unit : rate;
    return [e.canonicalEdgeId, {
      ...e, edgeId: e.canonicalEdgeId, status: "quoted", amountIn, amountOut,
      effectiveMid: Number(amountOut) / Number(amountIn)
    }];
  }));
  graph.applyPricing({
    graph: { edges }, sourceBlock: head.number, sourceBlockHash: head.hash, generation: 1,
    effectiveMids: { source: { ...head, generation: 1 }, reference: "default", referenceWethInput: 1n, complete: true, wallMs: 0, rows }
  } as never);
  const seen: number[] = [];
  let failFinal = false;
  const sim = (ctx: { prefixCalls: unknown[]; extraStateDiffOverrides?: unknown }) => {
    assert.equal(ctx.extraStateDiffOverrides, undefined);
    seen.push(ctx.prefixCalls.length);
    return {
      success: true, profitToken: W, preProfitTokenBalance: unit, grossProfit: unit / 100n,
      netProfit: unit / 100n, gasUsed: 200_000n, calldata: "0x061cf194aa", scriptHex: "0x05"
    };
  };
  const compiler = new BackrunRouteCompilerImpl({
    graph, executorAddress: executor, ownerAddress: maker, tokenEdgeById: graph.tokenEdgeIndex(),
    getFundingSession: () => ({
      fundingLiquidityView: () => ({ borrowable: () => 10n * unit }),
      fundingChoices: (token: string) => token.toLowerCase() === W ? [{ actionAdapterId: "test", fundingId: "test" }] : [],
      buildFundingRoot: (req: { children: unknown[] }) => req.children[0],
    } as never),
    getLegSession: () =>
      brandExecutionLegSession({
        source: { number: 1, hash: "0x" + "11".repeat(32), generation: 1 },
        executor,
        executionVariantIds: () => [],
        confirmExecutionVariant: () => {},
        compileExecutionLeg: ({ edge }) =>
          brandCompiledExecutionLeg({
            tokenIn: edge.tokenIn,
            tokenOut: edge.tokenOut,
            program: ethers.hexlify(new RuntimeAmountProgram().constant(1, 1n).bytes()),
          }),
      }),
    simulator: {
      simulateStartupPrefixBatch: async () => [{ kind: "success", receipts: [{ amountIn: unit, amountOut: 3_200_000_000n }] }],
      simulateBatch: async (plans: unknown[], ctx: Parameters<typeof sim>[0]) => plans.map(() => sim(ctx)),
      simulate: async (_: unknown, ctx: Parameters<typeof sim>[0]) => ({ ...sim(ctx), success: !failFinal }),
      tryLowerProfitablePlan: async () => assert.fail("finite runtime guard must not be lowered"),
    } as never,
  });
  const evaluator = new VictimOverlayEvaluator({
    graph, routeCompiler: compiler, standingMarkerPath: "/nonexistent/dslo-test", getOwnerAvailableEthWei: () => 100n * unit,
    evalBudgetMs: 1000, enableWave2Refine: false, coarseGridWeth: [unit / 10n, unit],
    classifyVictimLogs: () => ({ triggeredEdgeIds: ["base0"], directPhysicalEdgeIds: ["base0"], dependencyEdgeIds: [] }),
    rpc: {
      postBatch: async () => [{ id: 1, result: [{ calls: [{ status: "0x1", logs: [{ address: pool, topics: [], data: "0x" }] }] }] },
      { id: 2, result: "0x0" }], postSingle: async () => ({ id: 1, result: [] })
    },
  });
  return { graph, head, compiler, evaluator, seen, rejectFinal: () => { failFinal = true; } };
}

test("replacement recycles dormant slots without changing base prices or admitting stale orders", async () => {
  const { graph, head } = setup(3_200_000_000n);
  const first = signed(), second = signed(unit, 3_100_000_000n);
  graph.replacePublicQuotes([first]);
  const original = graph.getQuote("base0");
  const pending = graph.enumerateWithPostVictimOverlayAsync([first]);
  graph.replacePublicQuotes([second]);
  assert.equal((await pending).candidates.length, 0);
  assert.equal(graph.standbyEdgeCount, 1);
  assert.equal(graph.getEdge(first.edgeId), undefined);
  assert.equal(graph.tokenEdgeIndex().size, 2);
  assert.equal(graph.getQuote("base0"), original);
  assert.equal(graph.enumerateWithPostVictimOverlay([first]).candidates.length, 0);
  assert.ok(graph.enumerateWithPostVictimOverlay([second]).candidates.length);
  assert.equal(graph.freshPublicQuotes(head.timestamp + 50).length, 0);
  graph.replacePublicQuotes([]);
  assert.equal(graph.edgeCount, 2);
});

test("active intake → Rust cycle → capped BotVM plan → final simulation → one public atomic wave", async () => {
  const { graph, head, compiler, evaluator, seen, rejectFinal } = setup(3_200_000_000n);
  let last: BackrunEvaluatedWave | undefined;
  let unsubscribed = false;
  const runtime = {
    graph, currentHead: () => head, onHeadResolved: () => () => { unsubscribed = true; },
    evaluateStateOverride: async (input: Parameters<typeof evaluator.evaluateStateOverride>[0]) => {
      const report = await evaluator.evaluateStateOverride(input);
      last = report.winningWave;
      return report;
    }
  };
  const options = { dryRun: true, executorAddress: executor, builders: DEFAULT_BUILDER_ENDPOINTS };
  assert.equal(startPublicQuoteStream(runtime as never, options, {}), undefined);
  const stream = startPublicQuoteStream(runtime as never, options, { SEARCHER_KYBERSWAP_DSLO_ENABLED: "1" },
    async url => response(String(url).includes("operator-signature") ? [op()] : [row()]))!;
  try {
    stream.start();
    for (let i = 0; i < 100 && !last; i++) await delay(5);
    assert.ok(last, JSON.stringify(stream.metrics()));
    assert.equal(stream.metrics().dryRunLogged, 1);
    assert.equal(last.victimSource, "public-atomic");
    assert.ok(seen.length >= 2 && seen.every(n => n === 0));
    const q = graph.freshPublicQuotes(head.timestamp + 12)[0]!;
    assert.equal(graph.getQuote(q.edgeId), undefined);
    const overrides = new Map([[q.edgeId, q]]);
    const cap = unit * 30n / 32n;
    assert.equal(compiler.resolveCycleFlashRotations(last.edgeIds, 1, overrides)[0]!.maxFlashAmount, cap);
    const compile = (amountIn: bigint) => compiler.compileCycleExecution({
      edgeIds: last!.edgeIds, amountIn, amountInWeth: amountIn, alreadyRotated: true, sourceBlock: head.number,
      sourceBlockHash: head.hash, quoteOverrides: overrides,
    });
    assert.equal(compile(cap + 1n), null);
    assert.ok(compile(cap)?.executeCalldataHex.includes("d2f1d956"));
    const channel = new BuilderBundleExecutor({ ...options, bundleMode: "public-atomic" });
    const res = await channel.submitStateStreamWave(last);
    assert.equal(res.bundleOrder?.length, 1);
    assert.deepEqual(channel.dryRunBundles[0]!.builders, DEFAULT_BUILDER_ENDPOINTS.map(b => b.name));
    await assert.rejects(channel.submitStateStreamWave({ ...last, victimSource: "builder-state-stream" }));
    rejectFinal();
    const rejected = await evaluator.evaluateStateOverride({
      streamName: "public-atomic", snapshotSeq: 2, head,
      publicQuotes: [q], pricedEdgeIds: [], stateDiff: {}, onWaveReady: () => assert.fail()
    });
    assert.equal(rejected.winningWave, undefined);
    graph.replacePublicQuotes([signed()]);
    assert.equal(compile(cap), null);
    assert.equal(last.checkQuoteValidity?.(), "quote_withdrawn");
    assert.equal((await channel.submitStateStreamWave(last)).rejectedReason, "quote_withdrawn");
    channel.close();
    assert.equal((await evaluator.evaluateStateOverride({
      head, publicQuotes: [q], stateDiff: {}, pricedEdgeIds: [],
      snapshotSeq: 3, streamName: "public-atomic"
    })).outcome, "no_impacted_pools");
  } finally { await stream.stop(); }
  assert.ok(unsubscribed);
  assert.equal(graph.standbyEdgeCount, 0);
  assert.equal(graph.edgeCount, 2);
});

for (const source of ["public-mempool", "mev-blocker"] as const) {
  test(source + " victim moves AMM, passive signed order closes through shared evaluator", async () => {
    const { graph, head, evaluator, seen } = setup(2_900_000_000n);
    const q = signed();
    graph.replacePublicQuotes([q]);
    assert.equal(graph.enumerateWithPostVictimOverlay([q]).candidates.length, 0);
    const victim = ethers.Wallet.createRandom();
    const rawSignedTx = await victim.signTransaction({
      chainId: 31337, type: 2, to: pool, gasLimit: 200000n,
      maxFeePerGas: 5_000_000_000n, maxPriorityFeePerGas: 100_000_000n, data: "0x128acb08"
    });
    const tx = {
      source, receivedAtMs: Date.now(), hash: ethers.keccak256(rawSignedTx), from: victim.address.toLowerCase(), to: pool, data: "0x128acb08",
      value: "0x0", gas: "0x30d40", nonce: "0x0", maxFeePerGas: "0x12a05f200", maxPriorityFeePerGas: "0x5f5e100",
      type: "0x2", rawSignedTx
    };
    const waves: BackrunEvaluatedWave[] = [];
    const result = await evaluator.evaluate({ tx, head, onWaveReady: w => { waves.push(w); } });
    assert.ok(waves.length, result.outcome);
    const wave = waves[0]!;
    assert.ok(wave.edgeIds.includes("base0") && wave.edgeIds.includes(q.edgeId));
    assert.ok(seen.length >= 2 && seen.every(n => n === 1));
    const builderExecutor = new BuilderBundleExecutor({ dryRun: true, targetBlockSpan: 2 });
    const mevBlockerExecutor = new MevBlockerExecutor({
      dryRun: true, targetBlockSpan: 2,
      transport: { endpointUrl: "wss://searchers.mevblocker.io", sendBundleOverWs: async () => assert.fail() } as never
    });
    await routeBackrunWaveBySource({ tx, wave, builderExecutor, mevBlockerExecutor });
    assert.equal(builderExecutor.dryRunLoggedCount, source === "public-mempool" ? 1 : 0);
    assert.equal(mevBlockerExecutor.dryRunLoggedCount, source === "mev-blocker" ? 1 : 0);
    graph.replacePublicQuotes([]);
    assert.equal(wave.checkQuoteValidity?.(), "quote_withdrawn");
    const without = await evaluator.evaluate({ tx, head });
    assert.ok(!without.winningWave?.edgeIds.includes(q.edgeId));
    builderExecutor.close();
  });
}
