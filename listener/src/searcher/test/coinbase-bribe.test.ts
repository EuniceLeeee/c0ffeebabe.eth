import assert from "node:assert/strict";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { buildExecuteCalldata } from "../../shared/executor/botvm-executor.js";
import {
  buildCoinbaseSweepCalldata,
  canPayBribeViaCoinbase,
  COINBASE_SWEEP_GAS_OVERHEAD,
  COINBASE_TIPPER_ADDRESS,
  COINBASE_TIPPER_CREATE2_CALLDATA,
  COINBASE_TIPPER_INIT_HEX,
  COINBASE_TIPPER_RUNTIME_HEX,
  COINBASE_TIPPER_SALT,
  CREATE2_DEPLOYER_ADDRESS,
  decodeBotVmExecuteScript,
  resolveBribePaymentMode,
} from "../../shared/coinbase-bribe.js";
import { BRIBE_WALLET_RESERVE, computeSubmissionFees } from "../../shared/submission-fees.js";
import { computeBidEth } from "../ev-evaluator.js";
import { createBundleRouter } from "../execution/bundle-router.js";
import type { BuilderEvidence } from "../../shared/builder-observations.js";

// 1. Deterministic CREATE2 constants & mode parsing
assert.equal(COINBASE_TIPPER_ADDRESS, "0xEC1d7C1DF5EC71cA4EaA98a9404b6A24BF52DbCa");
assert.equal(
  COINBASE_TIPPER_ADDRESS,
  ethers.getCreate2Address(
    CREATE2_DEPLOYER_ADDRESS,
    COINBASE_TIPPER_SALT,
    ethers.keccak256(COINBASE_TIPPER_INIT_HEX),
  ),
);
assert.equal(COINBASE_TIPPER_CREATE2_CALLDATA, COINBASE_TIPPER_SALT + COINBASE_TIPPER_INIT_HEX.slice(2));
assert.equal(resolveBribePaymentMode(undefined), "gas-priority-fee");
assert.equal(resolveBribePaymentMode("gas-priority-fee"), "gas-priority-fee");
assert.equal(resolveBribePaymentMode("coinbase"), "coinbase-transfer");
assert.equal(resolveBribePaymentMode("coinbase-transfer"), "coinbase-transfer");
assert.throws(() => resolveBribePaymentMode("invalid-mode"));

assert.equal(canPayBribeViaCoinbase("coinbase-transfer", ADDR.WETH), true);
assert.equal(canPayBribeViaCoinbase("coinbase-transfer", ADDR.WETH.toLowerCase()), true);
assert.equal(canPayBribeViaCoinbase("coinbase-transfer", ADDR.USDC), false);
assert.equal(canPayBribeViaCoinbase("gas-priority-fee", ADDR.WETH), false);

// 2. Exact reproduction of Block 26527212 (+0.025436 ETH arb, wallet only 0.0012 ETH):
//    Under legacy gas-priority-fee, walletLimited=true (or fails); under coinbase-transfer,
//    priorityFee=0, maxFeePerGas=baseFee, walletLimited=false, full 99% bribe preserved!
const measuredGas = 380_000n + COINBASE_SWEEP_GAS_OVERHEAD;
const baseFee = 450_000_000n; // 0.45 gwei
const profitEth = ethers.parseEther("0.025436");
const gasCost = measuredGas * baseFee;
const bribe = computeBidEth(profitEth, gasCost, { bribeAllAboveGas: false, bribeBps: 9900 });
const smallWallet = ethers.parseEther("0.0012"); // Less than 1/20th of the 0.0249+ ETH bribe!

const legacyFees = computeSubmissionFees({
  measuredGasUsed: measuredGas,
  targetBaseFee: baseFee,
  bribeWei: bribe,
  walletBalance: smallWallet,
  basis: "measured-gas",
  paymentMode: "gas-priority-fee",
  expectedProfitEth: profitEth,
});
assert.equal(legacyFees.walletLimited, true, "legacy priority-fee mode is severely wallet-limited");
assert.ok(legacyFees.estimatedBribeWei < bribe / 10n);

const coinbaseFees = computeSubmissionFees({
  measuredGasUsed: measuredGas,
  targetBaseFee: baseFee,
  bribeWei: bribe,
  walletBalance: smallWallet,
  basis: "measured-gas",
  paymentMode: "coinbase-transfer",
  expectedProfitEth: profitEth,
});
assert.equal(coinbaseFees.walletLimited, false);
assert.equal(coinbaseFees.priorityFee, 0n);
assert.equal(coinbaseFees.maxFeePerGas, baseFee);
assert.equal(coinbaseFees.estimatedBribeWei, bribe);
assert.equal(coinbaseFees.maxBribeWei, bribe);
assert.equal(coinbaseFees.worstGasCostWei, baseFee * coinbaseFees.gasLimit);
assert.ok(coinbaseFees.worstGasCostWei + BRIBE_WALLET_RESERVE < smallWallet);
assert.equal(coinbaseFees.estimatedNetWei, profitEth - gasCost - bribe);
assert.ok(coinbaseFees.estimatedNetWei > ethers.parseEther("0.00025"));

// 3. Calldata wrapping & router -> submitter end-to-end wiring
const innerScript = Uint8Array.of(0x05); // CLEAR_STATE no-op
const origCalldata = buildExecuteCalldata(innerScript);
assert.deepEqual(decodeBotVmExecuteScript(origCalldata), innerScript);

const botvmAddress = "0x3A1A0D1F6293D5DEB82CAF420eDe157A538D38c2";
const wallet = new ethers.Wallet("0x" + "11".repeat(32));
const wrapped = buildCoinbaseSweepCalldata({
  executeCalldataHex: origCalldata,
  botvmAddress,
  ownerAddress: wallet.address,
  grossProfitWeth: profitEth,
  bribeWei: bribe,
});
assert.equal(wrapped.ownerPayoutWei, profitEth - bribe);
assert.equal(wrapped.script[0], 0x0e);

const oldFetch = globalThis.fetch;
const oldSession = process.env.SEARCHER_LIVE_SESSION_PATH;
delete process.env.SEARCHER_LIVE_SESSION_PATH;
try {
  let codeReads = 0;
  const rows: BuilderEvidence[] = [];
  const sentBodies: Array<Record<string, unknown>> = [];
  const mockProvider = {
    getBalance: async () => smallWallet,
    getCode: async (addr: string) => {
      codeReads++;
      assert.equal(addr, COINBASE_TIPPER_ADDRESS);
      return COINBASE_TIPPER_RUNTIME_HEX;
    },
  } as unknown as ethers.JsonRpcProvider;
  const mockWallet = {
    address: wallet.address,
    getNonce: async () => 42,
    signTransaction: async (tx: ethers.TransactionLike) => wallet.signTransaction(tx),
    signMessage: async (msg: string) => wallet.signMessage(msg),
  } as unknown as ethers.Wallet;

  globalThis.fetch = async (_url, init) => {
    sentBodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: "0x" + "aa".repeat(32) } }));
  };

  const router = createBundleRouter({
    dryRun: false,
    wallet: mockWallet,
    provider: mockProvider,
    botvmAddress,
    defaultGasUsed: 400_000,
    bribeGasBasis: "measured-gas",
    bribePaymentMode: "coinbase-transfer",
    evidence: (row) => rows.push(row),
  });

  // Submit twice to verify getCode is cached per provider on subsequent submissions
  for (let i = 0; i < 2; i++) {
    const res = await router.submit({
      mode: "standalone",
      profitMode: "positive-ev",
      profitToken: ADDR.WETH,
      victimTxHash: "",
      backrunCalldata: origCalldata,
      targetBlock: 26_527_213 + i,
      expectedProfit: profitEth,
      expectedProfitEth: profitEth,
      bribeBps: 9900,
      bribeWei: bribe,
      maxBaseFeePerGas: baseFee,
      gasUsed: measuredGas,
    });
    assert.equal(res.filter((r) => r.accepted).length, 5);
  }
  assert.equal(codeReads, 1, "CoinbaseTipper code check must be cached after first verification");

  const rawSignedTx = ((sentBodies[0]!.params as Array<{ txs: string[] }>)[0]!.txs)[0]!;
  const parsedTx = ethers.Transaction.from(rawSignedTx);
  assert.equal(parsedTx.to, botvmAddress);
  assert.equal(parsedTx.maxPriorityFeePerGas, 0n);
  assert.equal(parsedTx.maxFeePerGas, baseFee);
  assert.equal(parsedTx.data.toLowerCase(), wrapped.calldataHex.toLowerCase());

  const feeRow = rows.find((r) => r.type === "submission_fee_parameters")!;
  assert.equal(feeRow.bribe_payment_mode, "coinbase-transfer");
  assert.equal(feeRow.wallet_limited, false);
  assert.equal(feeRow.max_priority_fee_per_gas, "0");
  assert.equal(feeRow.max_fee_per_gas, baseFee.toString());
  assert.equal(feeRow.calldata_hash, ethers.keccak256(wrapped.calldataHex));

  // Non-WETH profit token falls back cleanly to gas-priority-fee without touching calldata
  rows.length = 0;
  sentBodies.length = 0;
  await router.submit({
    mode: "standalone",
    profitMode: "positive-ev",
    profitToken: ADDR.USDC,
    victimTxHash: "",
    backrunCalldata: origCalldata,
    targetBlock: 26_527_220,
    expectedProfit: 50_000_000n,
    expectedProfitEth: profitEth,
    bribeBps: 9900,
    bribeWei: bribe,
    maxBaseFeePerGas: baseFee,
    gasUsed: measuredGas,
  });
  const usdcSignedTx = ethers.Transaction.from(
    ((sentBodies[0]!.params as Array<{ txs: string[] }>)[0]!.txs)[0]!,
  );
  assert.equal(usdcSignedTx.data.toLowerCase(), origCalldata.toLowerCase());
  assert.ok((usdcSignedTx.maxPriorityFeePerGas ?? 0n) > 0n);
} finally {
  globalThis.fetch = oldFetch;
  if (oldSession === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
  else process.env.SEARCHER_LIVE_SESSION_PATH = oldSession;
}

console.log("coinbase-bribe PASS (CREATE2 determinism, 26527212 small-wallet +EV fee math, wrapped calldata, router caching & non-WETH fallback)");
