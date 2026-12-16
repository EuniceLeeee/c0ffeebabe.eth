import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import { concatBytes, encodeCall, encodeCallCb, encodeReturn } from "../../encoder.js";
import {
  buildWethProfitGuardCalldata,
  canAppendWethProfitGuard,
  COINBASE_TIPPER_RUNTIME_HEX,
  hasTrailingWethProfitGuard,
  PRIORITY_FEE_GAS_VARIANCE_BUFFER,
  WETH_PROFIT_GUARD_GAS_OVERHEAD,
} from "../../shared/coinbase-bribe.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { buildExecuteCalldata, buildRawExecuteCalldata } from "../../shared/executor/botvm-executor.js";
import { backrunTargets, signBackrunTarget } from "../execution/backrun-targets.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { resolveBlockScanAtomicPolicy } from "../runtime/live-blockscan-runtime.js";
import { resolveBlockScanSolverSearchConfig } from "../blockscan-solver-search-config.js";
import { createExecutionCore } from "../execution/execution-core.js";
import { readPinnedWalletBalance, waitForWalletBalance } from "../../shared/pinned-wallet-balance.js";
import { PRODUCTION_STARTUP_PIPELINE_SETTINGS } from "../production-startup-package.mjs";
import { planExecutionPayment, encodeWethPayment, paymentSigningParams,
  readActivePermitMinimumBalanceWei, selectOptimalWethBribeMode } from "../../shared/submission-fees.js";
import { buildSignedBackrunTx } from "../../submitter.js";
import {
  estimateParabolicVertex,
  searchSimAmounts,
  selectParabolicGuidedProbes,
} from "../simulator/sim-amount-search.js";

const SAMPLE_CALL = encodeCall(ADDR.WETH, ethers.getBytes("0x70a08231" + "00".repeat(32)));
const SAMPLE_RAW_CALLDATA = buildRawExecuteCalldata(SAMPLE_CALL);

function compute99PctBribe(distributable: bigint, minNet = 1n): bigint {
  if (distributable <= minNet) return 0n;
  const maxAllowed = distributable - minNet;
  const target = (distributable * 9900n) / 10000n;
  return target < maxAllowed ? target : maxAllowed;
}

test("buildWethProfitGuardCalldata: appends 0x08 ASSERT_BALANCE_GTE safely and rejects unsafe envelopes", () => {
  const callCbScript = concatBytes(
    encodeCallCb(0x0044, ADDR.WETH, ethers.getBytes("0x12345678")),
    SAMPLE_CALL,
  );
  const rawCb = buildRawExecuteCalldata(callCbScript);
  assert.equal(canAppendWethProfitGuard(rawCb), true);
  assert.equal(hasTrailingWethProfitGuard(rawCb), false);

  const preWeth = 500_000_000_000_000_000n;
  const minProfit = 138_000_000_000_000n;
  const guarded = buildWethProfitGuardCalldata({
    executeCalldataHex: rawCb,
    preWethBalance: preWeth,
    minProfitWeth: minProfit,
  });
  assert.equal(guarded.mode, "priority-fee-0x08");
  assert.equal(guarded.minPostWeth, preWeth + minProfit);
  assert.equal(guarded.script.length, callCbScript.length + 53);
  assert.equal(guarded.script[callCbScript.length], 0x08);
  assert.equal(hasTrailingWethProfitGuard(guarded.calldataHex), true);
  // Preserves executeRaw() 4-byte selector
  assert.equal(guarded.calldataHex.slice(0, 10), rawCb.slice(0, 10));

  // Reject top-level 0x03 RETURN (would skip trailing 0x08)
  const earlyReturn = buildExecuteCalldata(concatBytes(SAMPLE_CALL, encodeReturn(new Uint8Array(0))));
  assert.equal(canAppendWethProfitGuard(earlyReturn), false);

  // Reject unbounded 0x0f envelope
  const env0f = buildExecuteCalldata(new Uint8Array([0x0f, 0x02, 0x00, 0x01]));
  assert.equal(canAppendWethProfitGuard(env0f), false);
});

test("selectOptimalWethBribeMode: selects gas-priority-fee + 0x08 on block 26634620 thin arb with zero-loss guarantee", () => {
  const rawSwapGas = 182_066n;
  const baseFee = 168_254_340n;
  const grossWeth = 138_977_657_633_002n;
  const minNet = 1_000_000_000_000n; // 0.000001 ETH
  const walletBal = 50_000_000_000_000_000n; // 0.05 ETH

  const sel = selectOptimalWethBribeMode({
    rawSwapGasUsed: rawSwapGas,
    nextBaseFee: baseFee,
    grossProfitWeth: grossWeth,
    minNetProfitWei: minNet,
    walletBalance: walletBal,
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    computeBribeWei: (d) => compute99PctBribe(d, minNet),
  });
  assert.ok(sel !== null);
  assert.equal(sel.bribeMode, "gas-priority-fee");
  assert.equal(sel.totalGasUsed, rawSwapGas + WETH_PROFIT_GUARD_GAS_OVERHEAD);
  assert.ok(sel.maxPriorityFeePerGas > 0n);
  assert.ok(sel.coinbaseComparisonBidWei !== null);
  assert.ok(sel.coinbaseBidWei > sel.coinbaseComparisonBidWei!, "priority-fee bid must beat coinbase-transfer bid");

  // Mathematical zero-loss invariant even if actual gas rises by +PRIORITY_FEE_GAS_VARIANCE_BUFFER (+2,000 gas)
  const worstBilledGas = sel.totalGasUsed + PRIORITY_FEE_GAS_VARIANCE_BUFFER;
  const worstEthSpent = worstBilledGas * (baseFee + sel.maxPriorityFeePerGas);
  assert.ok(grossWeth - worstEthSpent >= minNet, "must stay >= minNet even at +2,000 gas drift");
  assert.ok(sel.minGuardProfitWeth !== undefined && sel.minGuardProfitWeth >= worstEthSpent + minNet);
  assert.ok(sel.minGuardProfitWeth <= grossWeth);
});

test("selectOptimalWethBribeMode: stays on coinbase-transfer for large profits or tight EOA wallet", () => {
  const rawSwapGas = 182_000n;
  const baseFee = 180_000_000n;
  const minNet = 1_000_000_000_000n;

  // 1) Large profit (0.05 ETH): 1% variance buffer > 11.5k base gas savings -> coinbase-transfer yields higher bid
  const large = selectOptimalWethBribeMode({
    rawSwapGasUsed: rawSwapGas,
    nextBaseFee: baseFee,
    grossProfitWeth: 50_000_000_000_000_000n,
    minNetProfitWei: minNet,
    walletBalance: 1_000_000_000_000_000_000n,
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    computeBribeWei: (d) => compute99PctBribe(d, minNet),
  });
  assert.ok(large !== null);
  assert.equal(large.bribeMode, "coinbase-transfer");
  assert.equal(large.maxPriorityFeePerGas, 0n);

  // 2) Thin profit (26634620) but tight EOA wallet that can only cover baseGas + reserve -> falls back to coinbase-transfer
  const tightWallet = selectOptimalWethBribeMode({
    rawSwapGasUsed: 182_066n,
    nextBaseFee: 168_254_340n,
    grossProfitWeth: 138_977_657_633_002n,
    minNetProfitWei: minNet,
    walletBalance: 580_000_000_000_000n, // 0.00058 ETH: covers 0.0005 reserve + baseGas (~0.000043), NOT bribe
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    computeBribeWei: (d) => compute99PctBribe(d, minNet),
  });
  assert.ok(tightWallet !== null);
  assert.equal(tightWallet.bribeMode, "coinbase-transfer");

  // 2b) Real 0.00414 ETH wallet with BoundedLiveSession 50% minimumBalanceWei (0.00207 ETH):
  //     a 0.0018 ETH bribe has worstGasCostWei ~ 0.00234 ETH -> 0.00414 - 0.00234 < 0.00207,
  //     so auto-select MUST fall back to coinbase-transfer instead of triggering bounded-live:balance-limit!
  const permitFloorHit = selectOptimalWethBribeMode({
    rawSwapGasUsed: 182_000n,
    nextBaseFee: 3_000_000_000n,
    grossProfitWeth: 2_400_000_000_000_000n, // ~0.0018 ETH bribe
    minNetProfitWei: minNet,
    walletBalance: 4_140_000_000_000_000n, // 0.00414 ETH
    walletFloorWei: 2_070_000_000_000_000n, // 50% permit floor
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    computeBribeWei: (d) => compute99PctBribe(d, minNet),
  });
  assert.ok(permitFloorHit !== null);
  assert.equal(permitFloorHit.bribeMode, "coinbase-transfer");

  // 3) Ultra-thin deal rescued ONLY by priority-fee gas savings (high baseFee = 3 gwei)
  const rescueBaseFee = 3_000_000_000n;
  // coinbase-transfer base = 197k * 3 gwei = 0.000591 ETH; priority-fee upper base = 187.5k * 3 gwei = 0.0005625 ETH
  const rescue = selectOptimalWethBribeMode({
    rawSwapGasUsed: 182_000n,
    nextBaseFee: rescueBaseFee,
    grossProfitWeth: 580_000_000_000_000n, // 0.00058 ETH: negative under 0x12, positive under 0x08!
    minNetProfitWei: minNet,
    walletBalance: 50_000_000_000_000_000n,
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    computeBribeWei: (d) => compute99PctBribe(d, minNet),
  });
  assert.ok(rescue !== null);
  assert.equal(rescue.bribeMode, "gas-priority-fee");
  assert.equal(rescue.coinbaseComparisonBidWei, null);
});

test("buildSignedBackrunTx: automatically appends 0x08 WETH profit guard in gas-priority-fee mode", async () => {
  const wallet = new ethers.Wallet("0x" + "11".repeat(32));
  const evidenceEvents: any[] = [];
  const signed = await buildSignedBackrunTx({
    calldataHex: SAMPLE_RAW_CALLDATA,
    gasUsed: 185_566,
    wallet,
    botvmAddress: "0x00000000000000000000000000000000b07c0de5",
    bribeWei: 105_210_731_347_848n,
    maxBaseFeePerGas: 168_254_340n,
    targetBlock: 26634620,
    bribeGasBasis: "measured-gas",
    bribePaymentMode: "gas-priority-fee",
    preWethBalance: 1_000_000_000_000_000n,
    profitToken: ADDR.WETH,
    expectedProfit: 138_977_657_633_002n,
    expectedProfitEth: 138_977_657_633_002n,
    nonceOverride: 7,
    walletBalanceOverride: 50_000_000_000_000_000n,
    evidence: (ev) => evidenceEvents.push(ev),
  });

  assert.equal(signed.sweepMode, "priority-fee-0x08");
  const parsedTx = ethers.Transaction.from(signed.signedBackrunTx);
  assert.ok(parsedTx.maxPriorityFeePerGas && parsedTx.maxPriorityFeePerGas > 0n);
  assert.equal(hasTrailingWethProfitGuard(parsedTx.data), true);
  const feeEv = evidenceEvents.find((e) => e.type === "submission_fee_parameters");
  assert.ok(feeEv, "expected submission_fee_parameters evidence event");
  assert.equal(feeEv.weth_sweep_mode, "priority-fee-0x08");
  assert.equal(feeEv.bribe_payment_mode, "gas-priority-fee");
});

test("selectParabolicGuidedProbes: nails 26634617 (0.05 WETH) via zero-anchored parabola and 26634620 (0.0226 WETH) in 4 probes", () => {
  const E15 = 10n ** 15n;

  // 1) Block 26634617 exact AMM quadratic y(x) = k * x * (2 * 0.05 - x), coarse grid [0.01, 0.06, 0.35]
  const evalQuad = (x: bigint, xStar: bigint): bigint => {
    const val = (x * (2n * xStar - x)) / E15;
    return val > 0n ? val : 0n;
  };
  const xStar617 = 50n * E15; // 0.050 WETH
  const samples617 = [
    { amount: 10n * E15, profit: evalQuad(10n * E15, xStar617) },
    { amount: 60n * E15, profit: evalQuad(60n * E15, xStar617) },
    { amount: 350n * E15, profit: 0n },
  ];
  const vertex617 = estimateParabolicVertex({
    samples: samples617,
    curLo: 10n * E15,
    curHi: 350n * E15,
    curBest: 60n * E15,
  });
  assert.ok(vertex617 !== null);
  const diff617 = vertex617 > xStar617 ? vertex617 - xStar617 : xStar617 - vertex617;
  assert.ok(diff617 < 10n ** 12n, `expected vertex ~0.050 WETH, got ${ethers.formatEther(vertex617)}`);

  const probes617 = selectParabolicGuidedProbes({
    curLo: 10n * E15,
    curHi: 350n * E15,
    curBest: 60n * E15,
    count: 4,
    evaluated: new Set([10n * E15, 60n * E15, 350n * E15]),
    samples: samples617,
  });
  assert.equal(probes617.length, 4);
  assert.equal(probes617[0], vertex617);

  // 2) Block 26634620 single-positive coarse grid (0.01 positive, 0.06 <= 0), true peak ~0.0226 WETH
  const probes620 = selectParabolicGuidedProbes({
    curLo: (10n * E15) / 3n,
    curHi: 60n * E15,
    curBest: 10n * E15,
    count: 4,
    evaluated: new Set([10n * E15, 60n * E15]),
    samples: [
      { amount: 10n * E15, profit: 99_407_289_520_742n },
      { amount: 60n * E15, profit: 0n },
    ],
  });
  assert.equal(probes620.length, 4);
  const target620 = 22_610_000_000_000_000n;
  const closest620 = probes620.reduce((best, p) => {
    const dBest = best > target620 ? best - target620 : target620 - best;
    const dP = p > target620 ? p - target620 : target620 - p;
    return dP < dBest ? p : best;
  });
  const err620 = closest620 > target620 ? closest620 - target620 : target620 - closest620;
  assert.ok(
    err620 < 500_000_000_000_000n,
    `expected a probe within 0.0005 ETH of 0.02261, got closest=${ethers.formatEther(closest620)}`,
  );

  // 3) 3-positive interior peak (0.01, 0.06, 0.35 all positive, true peak = 0.19 WETH)
  const xStar3 = 190n * E15;
  const samples3 = [
    { amount: 10n * E15, profit: evalQuad(10n * E15, xStar3) },
    { amount: 60n * E15, profit: evalQuad(60n * E15, xStar3) },
    { amount: 350n * E15, profit: evalQuad(350n * E15, xStar3) },
  ];
  const v3 = estimateParabolicVertex({
    samples: samples3,
    curLo: 10n * E15,
    curHi: 350n * E15,
    curBest: 60n * E15,
  });
  assert.ok(v3 !== null);
  const err3 = v3 > xStar3 ? v3 - xStar3 : xStar3 - v3;
  assert.ok(err3 < 10n ** 12n, `expected 3-point vertex ~0.190 WETH, got ${ethers.formatEther(v3)}`);
});

test("BlockScan parity: searchSimAmounts uses shared parabolic probes and readActivePermitMinimumBalanceWei parses permit floor", async () => {
  const E15 = 10n ** 15n;
  const xStar = 50n * E15;
  const res = await searchSimAmounts({
    p: 10n * E15,
    maxInput: 1000n * E15,
    gssMaxTries: 4,
    concurrency: 4,
    refineStrategy: "parallel-section",
    parallelCoarseGrid: true,
    deadlineAtMs: Date.now() + 5_000,
    evaluate: async (amount) => {
      const val = (amount * (2n * xStar - amount)) / E15;
      return val > 0n
        ? { success: true, profit: val, value: amount }
        : { success: false, reason: "non-positive" };
    },
  });
  assert.ok(res.best !== null);
  const err = res.best.amount > xStar ? res.best.amount - xStar : xStar - res.best.amount;
  assert.ok(
    err < 5n * E15,
    `expected BlockScan searchSimAmounts to converge near 0.050 WETH, got ${ethers.formatEther(res.best.amount)}`,
  );

  const dir = mkdtempSync(join(tmpdir(), "permit-floor-"));
  try {
    const permitFile = join(dir, "permit.json");
    writeFileSync(permitFile, JSON.stringify({ minimumBalanceWei: "2070000000000000" }));
    assert.equal(readActivePermitMinimumBalanceWei(permitFile), 2_070_000_000_000_000n);
    assert.equal(readActivePermitMinimumBalanceWei(undefined), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const thin = {
  profitToken: ADDR.WETH, rawSwapGasUsed: 182_066n, nextBaseFee: 168_254_340n,
  grossProfitWeth: 138_977_657_633_002n, minNetProfitWei: 1_000_000_000_000n,
  walletBalance: 4_140_000_000_000_000n, walletFloorWei: 2_070_000_000_000_000n,
  preWethBalance: 5_970_000_000_000n, executeCalldataHex: SAMPLE_RAW_CALLDATA,
  nativeSweepSupported: true, fastV3SweepSupported: true, bribeBps: 9900n,
};
const executor = "0x00000000000000000000000000000000b07c0de5";

test("one execution profile serves live and replay without sharing mutable batches", () => {
  const env = { ...PRODUCTION_STARTUP_PIPELINE_SETTINGS, SEARCHER_SOLVER_BATCH_ITEMS_PER_CALL: "2",
    SEARCHER_BLOCKSCAN_SOLVER_TOP_K_AFTER_P: "17", SEARCHER_BLOCKSCAN_SOLVER_PARALLEL_COARSE: "0",
    SEARCHER_BOTVM_STATIC_LOWERING: "0", SEARCHER_BACKRUN_MIN_NET_WEI: "91" };
  const core = createExecutionCore({
    dryRun: true, env,
    executor, owner: ADDR.WETH, executorCode: "0x01", rpcUrl: "http://localhost:1",
  });
  assert.equal(core.options.solverBatchItemsPerCall, 2);
  assert.equal(core.options.staticLowering, false);
  assert.equal(core.backrun.minNetProfitWei, 91n);
  assert.equal(core.backrun.bribeBps, Number(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BRIBE_BPS));
  assert.notEqual(core.createSimulator(), core.createSimulator());
  const params = {
    policy: resolveBlockScanAtomicPolicy(env), simulator: core.createSimulator(), simRejects: new BlockScanSimRejectCache(),
    settings: { solverSearch: resolveBlockScanSolverSearchConfig(env), singleFunding: true },
  };
  const { loop, atomic } = core.blockScan(params);
  assert.equal(typeof loop.amountSelectorFactory, "function");
  assert.equal(atomic.simRejects, params.simRejects);
  assert.equal(loop.isRouteSimRejected, params.simRejects.rejectsOpportunity);
  const diagnostic = core.blockScan({ ...params, trialConcurrencyCap: 2, diagnosticSelector: "solver" });
  assert.equal(diagnostic.simTrialConcurrency, 2);
  assert.equal(diagnostic.loop.amountSelectorFactory, undefined);
  assert.equal(loop.solverTopKAfterP, 17);
  assert.equal(loop.solverParallelCoarseGrid, false);
  assert.equal(atomic.walletAddress, core.owner);
  assert.equal(typeof atomic.lowerProfitableSimulation, "function");
});

test("one balance per provider/owner/head, independent cancellation and retry after RPC failure", async () => {
  const hash = "0x" + "aa".repeat(32);
  let calls = 0;
  const provider = { async send() {
    calls++;
    if (calls === 1) throw new Error("temporary error");
    return "0x1b";
  } };
  await assert.rejects(readPinnedWalletBalance(provider, executor, hash), /temporary/);
  const task = readPinnedWalletBalance(provider, executor, hash);
  const cancelled = new AbortController();
  const wait = waitForWalletBalance(task, cancelled.signal);
  cancelled.abort(new Error("superseded"));
  await assert.rejects(wait, /superseded/);
  assert.equal(await readPinnedWalletBalance(provider, executor, hash), 27n);
  assert.equal(calls, 2);
  await readPinnedWalletBalance(provider, executor, hash.replace("aa", "bb"));
  assert.equal(calls, 3);
});

test("the same approved plan produces byte-identical standalone and backrun transactions at each target", async () => {
  const wallet = new ethers.Wallet("0x" + "11".repeat(32));
  const ctx = { wallet, botvmAddress: executor, nonceOverride: 7, walletBalanceOverride: thin.walletBalance };
  const plan = planExecutionPayment(thin)?.wethPayment;
  assert.ok(plan);
  assert.equal(plan.bribeMode, "gas-priority-fee");
  const wave: BackrunEvaluatedWave = {
    wave: 1, victimTxHash: "0x" + "aa".repeat(32), targetBlock: 26634620, replacementUuid: "fixture",
    executeCalldataHex: thin.executeCalldataHex, sweepCalldataHex: encodeWethPayment(plan, executor, wallet.address).calldataHex,
    edgeIds: [], amountInWeth: 22_500_000_000_000_000n, evalMs: 1,
    profitToken: thin.profitToken, expectedGrossProfitWeth: thin.grossProfitWeth,
    nextBaseFeePerGas: thin.nextBaseFee, expectedBaseGasCostWei: plan.baseGasCostWei,
    expectedNetProfitWei: plan.expectedNetProfitWei, coinbaseBidWei: plan.coinbaseBidWei,
    gasUsed: plan.totalGasUsed, bribeMode: plan.bribeMode, wethPayment: plan,
  };
  const targets = backrunTargets(wave, 2, thin.minNetProfitWei);
  assert.equal(targets.length, 2);
  for (const target of targets) {
    const approved = target.wethPayment!;
    const backrun = await signBackrunTarget(wave, target, ctx);
    const standalone = await buildSignedBackrunTx({
      ...ctx,
      ...paymentSigningParams(approved, {
        bribeGasBasis: "gas-limit", bribePaymentMode: "coinbase-transfer",
        nativeCoinbaseSweep: false, fastV3SweepSupported: false, preWethBalance: undefined,
      }),
      gasUsed: Number(target.gasUsed), targetBlock: target.targetBlock, submissionMode: "standalone",
      bribeWei: target.coinbaseBidWei, maxBaseFeePerGas: target.nextBaseFeePerGas,
      profitToken: ADDR.WETH, calldataHex: thin.executeCalldataHex,
      expectedProfit: thin.grossProfitWeth, expectedProfitEth: thin.grossProfitWeth,
    });
    assert.equal(standalone.signedBackrunTx, backrun.signedBackrunTx);
    const tx = ethers.Transaction.from(backrun.signedBackrunTx);
    assert.equal(tx.data, encodeWethPayment(approved, executor, wallet.address).calldataHex);
    assert.equal(tx.maxPriorityFeePerGas! * target.gasUsed, target.coinbaseBidWei);
    assert.equal(BigInt("0x" + tx.data.slice(-64)), thin.preWethBalance +
      (target.gasUsed + PRIORITY_FEE_GAS_VARIANCE_BUFFER) * tx.maxFeePerGas! + thin.minNetProfitWei);
  }
  await assert.rejects(signBackrunTarget(wave, { ...wave, coinbaseBidWei: wave.coinbaseBidWei - 1n }, ctx),
    /disagree/);
  await assert.rejects(signBackrunTarget(wave, { ...wave, wethPayment: { ...plan, minGuardProfitWeth: 1n } }, ctx),
    /invalid approved/);

  const legacy = planExecutionPayment({ ...thin, nativeSweepSupported: false,
    fastV3SweepSupported: false, preWethBalance: undefined })?.wethPayment;
  assert.ok(legacy && legacy.bribeMode === "coinbase-transfer");
  const legacyTarget = { ...wave, bribeMode: legacy.bribeMode, wethPayment: legacy,
    coinbaseBidWei: legacy.coinbaseBidWei, gasUsed: legacy.totalGasUsed, expectedBaseGasCostWei: legacy.baseGasCostWei };
  const legacyContext = (code: string) => ({
    ...ctx, provider: { getBalance: async () => thin.walletBalance, getCode: async () => code },
  });
  await assert.rejects(signBackrunTarget(wave, legacyTarget, legacyContext("0x")), /CoinbaseTipper not deployed/);
  const signed = await signBackrunTarget(wave, legacyTarget, legacyContext(COINBASE_TIPPER_RUNTIME_HEX));
  assert.equal(ethers.Transaction.from(signed.signedBackrunTx).data,
    encodeWethPayment(legacy, executor, wallet.address).calldataHex);

  const tokenPaymentInput = { ...thin, profitToken: executor };
  const primary = planExecutionPayment(tokenPaymentInput)!;
  const tokenWave = { ...wave, profitToken: executor, wethPayment: undefined, tokenPaymentInput,
    gasUsed: primary.totalGasUsed, coinbaseBidWei: primary.coinbaseBidWei, expectedBaseGasCostWei: primary.baseGasCostWei };
  const [, next] = backrunTargets(tokenWave, 2, thin.minNetProfitWei);
  assert.ok(next);
  assert.equal(next.coinbaseBidWei, planExecutionPayment({
    ...tokenPaymentInput, nextBaseFee: next.nextBaseFeePerGas,
  })?.coinbaseBidWei);
  assert.equal(backrunTargets({ ...tokenWave, tokenPaymentInput: { ...tokenPaymentInput,
    walletFloorWei: thin.walletBalance } }, 2, thin.minNetProfitWei).length, 1);
});

test("floor and uint256 bounds apply to both WETH modes", () => {
  assert.equal(planExecutionPayment({ ...thin, walletFloorWei: thin.walletBalance }), null);
  assert.equal(planExecutionPayment({ ...thin, preWethBalance: (1n << 256n) - 1n }), null);
  assert.throws(() => buildWethProfitGuardCalldata({ executeCalldataHex: thin.executeCalldataHex,
    preWethBalance: (1n << 256n) - 1n, minProfitWeth: 1n }), /uint256/);
  const fallback = planExecutionPayment({ ...thin, walletBalance: 650_000_000_000_000n,
    walletFloorWei: 0n, rawSwapGasUsed: 100_000n, nextBaseFee: 1_000_000_000n, grossProfitWeth: 10n ** 15n });
  assert.equal(fallback?.bribeMode, "coinbase-transfer");
  assert.equal(fallback.totalGasUsed, 115_000n);
});
