import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import { ProductionBundleRouter } from "../execution/bundle-router.js";
import { searchSimAmounts } from "../simulator/sim-amount-search.js";

const WALLET = "0x" + "11".repeat(20);
const EXECUTOR = "0x" + "22".repeat(20);
const SIGNED = "0x" + "f0".repeat(120);

test("ProductionBundleRouter reuses nonce, wallet balance, and replacementUuid on strictly higher-bribe replacement", async () => {
  const counts = { nonce: 0, balance: 0, signTx: 0 };
  const noncesUsed: Array<number | bigint | null | undefined> = [];
  const payloads: Array<Record<string, unknown>> = [];

  const wallet = {
    address: WALLET,
    getNonce: async () => {
      counts.nonce += 1;
      return 42;
    },
    signTransaction: async (tx: ethers.TransactionLike) => {
      counts.signTx += 1;
      noncesUsed.push(tx.nonce);
      return SIGNED;
    },
    signMessage: async () => "mock-sig",
  } as unknown as ethers.Wallet;

  const provider = {
    getBalance: async () => {
      counts.balance += 1;
      return ethers.parseEther("1");
    },
  } as unknown as ethers.JsonRpcProvider;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (typeof init?.body === "string") {
      const parsed = JSON.parse(init.body) as { params?: Array<Record<string, unknown>> };
      if (parsed.params?.[0]) payloads.push(parsed.params[0]);
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: "0x" + "ab".repeat(32) } }),
    } as Response;
  }) as typeof fetch;

  try {
    const router = new ProductionBundleRouter(wallet, provider, EXECUTOR);

    // 1. Initial standalone submission at targetBlock 100
    await router.submit({
      victimTxHash: "",
      mode: "standalone",
      backrunCalldata: "0x12345678",
      targetBlock: 100,
      expectedProfit: 500_000_000_000_000n,
      expectedProfitEth: 500_000_000_000_000n,
      gasUsed: 100_000n,
      maxBaseFeePerGas: 1_000_000_000n,
      bribeWei: 100_000_000_000_000n,
    });
    assert.equal(counts.nonce, 1);
    assert.equal(counts.balance, 1);
    assert.equal(counts.signTx, 1);
    const firstPayloadCount = payloads.length;
    assert.ok(firstPayloadCount > 0);
    const firstUuid = payloads[0]!.replacementUuid;
    assert.equal(typeof firstUuid, "string");
    assert.ok(String(firstUuid).length > 0);

    // 2. Equal/lower bribe is rejected before signing/sending
    const blocked = await router.submit({
      victimTxHash: "",
      mode: "standalone",
      backrunCalldata: "0x12345678",
      targetBlock: 100,
      expectedProfit: 500_000_000_000_000n,
      expectedProfitEth: 500_000_000_000_000n,
      gasUsed: 100_000n,
      maxBaseFeePerGas: 1_000_000_000n,
      bribeWei: 100_000_000_000_000n,
    });
    assert.equal(blocked[0]?.error, "replacement_bribe_not_higher");
    assert.equal(counts.signTx, 1);
    assert.equal(payloads.length, firstPayloadCount);

    // 3. Strictly higher bribe replaces using SAME nonce, walletBalance, and replacementUuid
    await router.submit({
      victimTxHash: "",
      mode: "standalone",
      backrunCalldata: "0xdeadbeef",
      targetBlock: 100,
      expectedProfit: 900_000_000_000_000n,
      expectedProfitEth: 900_000_000_000_000n,
      gasUsed: 100_000n,
      maxBaseFeePerGas: 1_000_000_000n,
      bribeWei: 250_000_000_000_000n,
    });
    assert.equal(counts.nonce, 1);
    assert.equal(counts.balance, 1);
    assert.equal(counts.signTx, 2);
    assert.deepEqual(noncesUsed, [42, 42]);
    assert.ok(payloads.length > firstPayloadCount);
    assert.equal(payloads[firstPayloadCount]!.replacementUuid, firstUuid);

    // 4. Different targetBlock gets a fresh nonce read and fresh replacementUuid
    await router.submit({
      victimTxHash: "",
      mode: "standalone",
      backrunCalldata: "0x12345678",
      targetBlock: 101,
      expectedProfit: 500_000_000_000_000n,
      expectedProfitEth: 500_000_000_000_000n,
      gasUsed: 100_000n,
      maxBaseFeePerGas: 1_000_000_000n,
      bribeWei: 100_000_000_000_000n,
    });
    assert.equal(counts.nonce, 2);
    assert.equal(counts.balance, 2);
    assert.notEqual(payloads.at(-1)!.replacementUuid, firstUuid);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("searchSimAmounts honors afterSeed pruning and expansion without extra RPC calls", async () => {
  const prunedCalls: bigint[] = [];
  const pruned = await searchSimAmounts({
    p: 100n,
    maxInput: 100_000n,
    deadlineAtMs: Date.now() + 5_000,
    refineStrategy: "parallel-section",
    afterSeed: async () => ({ expandCoarse: false }),
    evaluate: async (amount) => {
      prunedCalls.push(amount);
      return { success: true, profit: amount, value: amount };
    },
  });
  assert.deepEqual(prunedCalls, [100n]);
  assert.equal(pruned.status, "seed-pruned");
  assert.equal(pruned.complete, true);
  assert.equal(pruned.candidates.length, 0);

  const expandedCalls: bigint[] = [];
  const expanded = await searchSimAmounts({
    p: 100n,
    maxInput: 100_000n,
    deadlineAtMs: Date.now() + 5_000,
    refineStrategy: "parallel-section",
    gssMaxTries: 4,
    afterSeed: async () => ({ expandCoarse: true, parallelUpperCoarse: true }),
    evaluate: async (amount) => {
      expandedCalls.push(amount);
      // Peak around 5_000n
      const profit = amount <= 5_000n ? amount * 2n : 10_000n - (amount - 5_000n) / 10n;
      return { success: true, profit, value: amount };
    },
  });
  assert.equal(expanded.status, "complete");
  assert.equal(expandedCalls[0], 100n);
  assert.ok(expandedCalls.includes(1_000n));
  assert.ok(expandedCalls.includes(10_000n));
  assert.ok(expandedCalls.includes(100_000n));
  assert.ok(expanded.best !== null && expanded.best.amount > 100n);
});
