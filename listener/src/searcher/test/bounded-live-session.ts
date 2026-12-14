import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ethers } from "ethers";
import { assertPendingBoundedLiveSession, captureBoundedLiveSession } from "../../shared/bounded-live-session.js";
import { createBundleRouter } from "../execution/bundle-router.js";
import { buildSignedBackrunTx, submitBundle, submitMevShareBundle, submitStandaloneBundle } from "../../submitter.js";

// No private key, Wallet instance, provider connection, or real fetch is used.
const WALLET = "0x1111111111111111111111111111111111111111";
const EXECUTOR = "0x2222222222222222222222222222222222222222";
const NOW = 1_800_000_000_000;
const BASELINE = 2_000_000_000_000_000n;
const BUNDLE_HASH = "0x" + "ab".repeat(32);
const TITAN_URL = "https://us.rpc.titanbuilder.xyz";

async function main(): Promise<void> {
  const savedPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const savedId = process.env.SEARCHER_LIVE_SESSION_ID;
  const savedNow = Date.now;
  const savedFetch = globalThis.fetch;
  const savedLog = console.log;
  const dir = mkdtempSync(join(process.cwd(), ".bounded-live-session-test."));
  const path = join(dir, "permit.json");
  let checks = 0;
  let signs = 0;
  let auths = 0;
  let sends = 0;
  let failingBuilderUrl: string | undefined;
  let titanReceipt: string | undefined;
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  let balance = BASELINE;
  let onNonce: (() => void) | undefined;
  let onBalance: (() => void) | undefined;
  let onSign: (() => void) | undefined;
  let onAuth: (() => void) | undefined;
  let onFetch: (() => void) | undefined;
  const permit = {
    schemaVersion: 1,
    runId: "mock-run-1",
    mode: "standalone",
    wallet: WALLET,
    executor: EXECUTOR,
    chainId: 1,
    status: "active",
    firstTargetBlock: 101,
    lastTargetBlock: 350,
    maxBlocks: 250,
    startedAtMs: NOW - 1_000,
    deadlineAtMs: NOW + 60_000,
    validUntilMs: NOW + 30_000,
    baselineBalanceWei: BASELINE.toString(),
    minimumBalanceWei: (BASELINE / 2n).toString(),
    maxWalletWei: "200000000000000000",
  };
  function write(patch: Record<string, unknown> = {}): void {
    writeFileSync(path, JSON.stringify({ ...permit, ...patch }), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  function reset(): void {
    Date.now = () => NOW;
    process.env.SEARCHER_LIVE_SESSION_PATH = path;
    process.env.SEARCHER_LIVE_SESSION_ID = permit.runId;
    signs = auths = sends = 0;
    requests.length = 0;
    failingBuilderUrl = undefined;
    titanReceipt = undefined;
    balance = BASELINE;
    onNonce = onBalance = onSign = onAuth = onFetch = undefined;
    write();
  }
  const wallet = {
    address: WALLET,
    getNonce: async () => { onNonce?.(); return 7; },
    signTransaction: async () => { signs++; onSign?.(); return "0x01"; },
    signMessage: async () => { auths++; onAuth?.(); return "mock-auth"; },
  } as unknown as ethers.Wallet;
  const provider = {
    getBalance: async () => { onBalance?.(); return balance; },
  } as unknown as ethers.JsonRpcProvider;
  const params = {
    calldataHex: "0x",
    gasUsed: 100_000,
    wallet,
    botvmAddress: EXECUTOR,
    provider,
    bribeWei: 0n,
    maxBaseFeePerGas: 1_000_000_000n,
    targetBlock: 101,
    submissionMode: "standalone" as const,
  };
  const capture = () => captureBoundedLiveSession({
    wallet: WALLET, executor: EXECUTOR, chainId: 1, targetBlock: 101, mode: "standalone",
  });
  async function blocked(code: string, overrides: Partial<typeof params> = {}): Promise<void> {
    await assert.rejects(buildSignedBackrunTx({ ...params, ...overrides }), { message: `bounded-live:${code}` });
    assert.equal(signs, 0);
    assert.equal(auths, 0);
    assert.equal(sends, 0);
    checks++;
  }
  try {
    console.log = () => {};
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      sends++;
      requests.push({ url, init });
      onFetch?.();
      if (url === failingBuilderUrl) throw new TypeError("fetch failed");
      return { ok: true, status: 200, text: async () => url === TITAN_URL && titanReceipt !== undefined
        ? titanReceipt : JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: BUNDLE_HASH } }) } as Response;
    }) as typeof fetch;

    reset();
    delete process.env.SEARCHER_LIVE_SESSION_PATH;
    assert.equal(capture(), null);
    const legacy = await buildSignedBackrunTx({ ...params, targetBlock: undefined, submissionMode: undefined });
    assert.equal(legacy.liveSession, null);
    assert.equal(signs, 1);
    assert.equal(sends, 0);
    checks++;

    // A matching pending session may restore Ready but still cannot sign.
    reset();
    const marker = join(dir, "deploy-live");
    writeFileSync(marker, JSON.stringify({ runId: permit.runId, permitPath: path }), { mode: 0o600 });
    const startup = () => assertPendingBoundedLiveSession({
      wallet: WALLET, executor: EXECUTOR, profitMode: "positive-gross-profit",
    }, marker);
    assert.throws(startup, /bounded-live:inactive/);
    write({ status: "pending", firstTargetBlock: 1, lastTargetBlock: 250,
      profitMode: "positive-gross-profit" });
    startup();
    assert.throws(capture, /bounded-live:inactive/);
    write({ status: "pending", firstTargetBlock: 1, lastTargetBlock: 250,
      profitMode: "positive-gross-profit", validUntilMs: NOW });
    assert.throws(startup, /bounded-live:expired/);
    writeFileSync(marker, JSON.stringify({ runId: "different", permitPath: path }));
    assert.throws(startup, /bounded-live:startup-marker-mismatch/);

    // Real production router → signer → relay plumbing, with mock I/O only.
    // A positive simulation now bids 99% of gross even when net EV is negative.
    const positiveGrossProfit = 27_191_084_219_357n;
    const grossParams = { ...params, profitMode: "positive-gross-profit" as const,
      bribeGasBasis: "measured-gas" as const, expectedProfitEth: positiveGrossProfit,
      bribeWei: positiveGrossProfit * 9900n / 10000n };
    reset();
    await assert.rejects(buildSignedBackrunTx(grossParams), /profit-mode-mismatch/);
    assert.equal(signs + sends, 0);
    delete process.env.SEARCHER_LIVE_SESSION_PATH;
    await assert.rejects(buildSignedBackrunTx(grossParams), /gross-profit-requires-permit/);
    assert.equal(signs + sends, 0);
    reset(); write({ profitMode: "positive-gross-profit" });
    const router = createBundleRouter({ dryRun: false, wallet, provider, botvmAddress: EXECUTOR,
      defaultGasUsed: params.gasUsed, bribeGasBasis: "measured-gas" });
    const grossResult = await router.submit({ mode: "standalone", profitMode: "positive-gross-profit",
      victimTxHash: "", backrunCalldata: params.calldataHex, targetBlock: params.targetBlock,
      expectedProfit: 64_001n, expectedProfitEth: positiveGrossProfit, bribeWei: grossParams.bribeWei,
      maxBaseFeePerGas: params.maxBaseFeePerGas, gasUsed: params.gasUsed });
    assert.equal(grossResult.filter(r => r.accepted).length, 8);
    assert.equal(signs, 1); assert.equal(sends, 8);
    reset(); write({ profitMode: "positive-gross-profit" });
    const evFirst = await router.submit({ mode: "standalone", profitMode: "positive-ev",
      victimTxHash: "", backrunCalldata: params.calldataHex, targetBlock: params.targetBlock + 1,
      expectedProfit: 64_001n, expectedProfitEth: 1_000_000_000_000_000n, bribeWei: 1n,
      maxBaseFeePerGas: params.maxBaseFeePerGas, gasUsed: params.gasUsed });
    assert.equal(evFirst.filter(r => r.accepted).length, 8);
    assert.equal(signs, 1); assert.equal(sends, 8);
    reset(); write({ profitMode: "positive-gross-profit" });
    const unsafeEv = await router.submit({ mode: "standalone", profitMode: "positive-ev",
      victimTxHash: "", backrunCalldata: params.calldataHex, targetBlock: params.targetBlock,
      expectedProfit: 1n, expectedProfitEth: 1n, bribeWei: 1n,
      maxBaseFeePerGas: params.maxBaseFeePerGas, gasUsed: params.gasUsed });
    assert.equal(unsafeEv[0]?.error, "non_positive_ev_budget");
    assert.equal(signs + sends, 0);
    for (const [patch, message] of [
      [{ status: "stopped" }, "inactive"], [{ validUntilMs: NOW }, "expired"],
      [{ firstTargetBlock: 102, lastTargetBlock: 351 }, "target-outside-window"],
    ] as const) {
      reset(); write({ profitMode: "positive-gross-profit", ...patch });
      await assert.rejects(buildSignedBackrunTx(grossParams), new RegExp(message));
      assert.equal(signs + sends, 0);
    }
    reset(); write({ profitMode: "positive-gross-profit" });
    balance = BASELINE / 2n;
    await assert.rejects(buildSignedBackrunTx(grossParams), /balance-limit/);
    assert.equal(signs + sends, 0);
    reset(); write({ profitMode: "positive-gross-profit" });
    onNonce = () => write({ profitMode: "positive-ev" });
    await assert.rejects(buildSignedBackrunTx(grossParams), /permit-changed/);
    assert.equal(signs + sends, 0);
    reset(); write({ profitMode: "positive-gross-profit" });
    await assert.rejects(buildSignedBackrunTx({ ...grossParams, submissionMode: "victim" }), /standalone-only/);
    assert.equal(signs + sends, 0);
    checks++;

    reset();
    const result = await submitStandaloneBundle(params);
    assert.equal(signs, 1);
    assert.equal(auths, 2);
    assert.equal(sends, 8);
    assert.equal(result.filter((entry) => entry.accepted).length, 8);
    assert.deepEqual(result.map((entry) => entry.builder), [
      "flashbots", "titan", "beaverbuild", "bombora", "bobthebuilder", "buildernet", "quasar", "eureka",
    ]);
    const expectedUrls = [
      "https://relay.flashbots.net",
      TITAN_URL,
      "https://rpc.beaverbuild.org",
      "https://rpc.bombora.build",
      "https://rpc.bobthebuilder.xyz",
      "https://rpc.buildernet.org",
      "https://rpc.quasar.win",
      "https://rpc.eurekabuilder.xyz",
    ].sort();
    function assertRequests(txs: string[]): void {
      assert.deepEqual(requests.map((request) => request.url).sort(), expectedUrls);
      for (const request of requests) {
        const body = JSON.parse(String(request.init?.body));
        assert.equal(body.method, "eth_sendBundle");
        assert.deepEqual(body.params, [{ txs, blockNumber: "0x65" }]);
        const headers = request.init?.headers as Record<string, string>;
        assert.equal(headers["X-Flashbots-Signature"],
          request.url === "https://relay.flashbots.net" || request.url === "https://rpc.buildernet.org"
            ? WALLET + ":mock-auth"
            : undefined);
      }
    }
    assertRequests(["0x01"]);
    checks++;

    reset();
    failingBuilderUrl = TITAN_URL;
    const transportFailure = await submitStandaloneBundle(params);
    assert.equal(transportFailure.filter((entry) => entry.accepted).length, 7);
    assert.equal(transportFailure.find((entry) => entry.builder === "titan")?.error, "fetch failed");
    assertRequests(["0x01"]);
    checks++;

    for (const [receipt, error] of [
      [{ result: { bundleHash: BUNDLE_HASH } }, "response_id_mismatch"],
      [{ id: 2, result: { bundleHash: BUNDLE_HASH } }, "response_id_mismatch"],
      [{ id: 1, result: { bundleHash: "mock" } }, "missing_or_invalid_bundle_hash"],
    ] as const) {
      reset();
      titanReceipt = JSON.stringify(receipt);
      const invalid = await submitStandaloneBundle(params);
      assert.equal(invalid.filter((entry) => entry.accepted).length, 7);
      const titan = invalid.find((entry) => entry.builder === "titan");
      assert.equal(titan?.accepted, false);
      assert.equal(titan?.receiptStatus, "unconfirmed");
      assert.equal(titan?.error, error);
      assertRequests(["0x01"]);
      checks++;
    }

    reset();
    delete process.env.SEARCHER_LIVE_SESSION_PATH;
    delete process.env.SEARCHER_LIVE_SESSION_ID;
    const backrun = await submitBundle({ ...params, victimRawTx: "0x02" });
    assert.equal(backrun.filter((entry) => entry.accepted).length, 8);
    assertRequests(["0x02", "0x01"]);
    checks++;

    for (const [patch, code] of [
      [{ schemaVersion: 2 }, "invalid-permit"],
      [{ status: "pending" }, "inactive"],
      [{ status: "stopped" }, "inactive"],
      [{ chainId: 10 }, "invalid-permit"],
      [{ mode: "dual" }, "invalid-permit"],
      [{ profitMode: "unknown" }, "invalid-permit"],
      [{ runId: "other-run" }, "identity-mismatch"],
      [{ wallet: EXECUTOR }, "identity-mismatch"],
      [{ executor: WALLET }, "identity-mismatch"],
      [{ firstTargetBlock: 102, lastTargetBlock: 351 }, "target-outside-window"],
      [{ lastTargetBlock: 351 }, "invalid-permit"],
      [{ maxBlocks: 3001, lastTargetBlock: 3101 }, "invalid-permit"],
      [{ startedAtMs: NOW + 1 }, "expired"],
      [{ deadlineAtMs: NOW }, "expired"],
      [{ deadlineAtMs: NOW + 12 * 60 * 60 * 1000 }, "invalid-permit"],
      [{ validUntilMs: NOW }, "expired"],
      [{ validUntilMs: NOW + 30001 }, "expired"],
      [{ validUntilMs: NOW + 10001, deadlineAtMs: NOW + 10000 }, "expired"],
      [{ baselineBalanceWei: "1e15" }, "invalid-permit"],
      [{ minimumBalanceWei: "999999999999999" }, "invalid-balance-limits"],
      [{ minimumBalanceWei: "2000000000000001" }, "invalid-balance-limits"],
      [{ maxWalletWei: "200000000000000001" }, "invalid-balance-limits"],
      [{ maxWalletWei: "0" }, "invalid-balance-limits"],
      [{ baselineBalanceWei: "101", minimumBalanceWei: "50" }, "invalid-balance-limits"],
    ] as const) {
      reset();
      write(patch);
      await blocked(code);
    }

    reset();
    await blocked("target-outside-window", { targetBlock: undefined });
    reset();
    await blocked("target-outside-window", { targetBlock: 351 });
    reset();
    await blocked("standalone-only", { submissionMode: undefined });
    reset();
    delete process.env.SEARCHER_LIVE_SESSION_ID;
    await blocked("identity-mismatch");
    reset();
    process.env.SEARCHER_LIVE_SESSION_PATH = "relative.json";
    await blocked("invalid-permit-path");
    reset();
    chmodSync(path, 0o640);
    await blocked("unreadable-permit");
    reset();
    writeFileSync(path, "{broken");
    await blocked("unreadable-permit");
    reset();
    process.env.SEARCHER_LIVE_SESSION_PATH = dir;
    await blocked("unreadable-permit");
    reset();
    const link = join(dir, "symlink.json");
    symlinkSync(path, link);
    process.env.SEARCHER_LIVE_SESSION_PATH = link;
    await blocked("unreadable-permit");
    unlinkSync(link);

    reset();
    balance = 200_000_000_000_000_001n;
    await blocked("balance-limit");
    reset();
    balance = BASELINE / 2n + 130_000_000_000_000n - 1n;
    await blocked("balance-limit");
    reset();
    await blocked("balance-limit", { bribeWei: 1_000_000_000_000_000n });
    reset();
    const measuredBid = { ...params, bribeWei: 740_000_000_000_000n,
      expectedProfitEth: 1_000_000_000_000_000n };
    await buildSignedBackrunTx(measuredBid); // Legacy diluted fee fits the half-balance floor.
    assert.equal(signs, 1);
    reset();
    await assert.rejects(buildSignedBackrunTx({ ...measuredBid, bribeGasBasis: "measured-gas" }),
      { message: "bounded-live:balance-limit" });
    assert.equal(signs + auths + sends, 0); // Higher fee must still cover the whole 30% buffer.
    checks++;
    reset();
    balance = BASELINE / 2n + 130_000_000_000_000n;
    await buildSignedBackrunTx(params);
    assert.equal(signs, 1); // Exact remaining-balance boundary is permitted.
    checks++;

    reset();
    onNonce = () => { write({ status: "stopped" }); };
    await blocked("inactive");
    reset();
    onBalance = () => {
      delete process.env.SEARCHER_LIVE_SESSION_PATH;
      delete process.env.SEARCHER_LIVE_SESSION_ID;
      write({ status: "stopped" });
    };
    await blocked("inactive");
    reset();
    onSign = () => { write({ status: "stopped" }); };
    await assert.rejects(submitStandaloneBundle(params), { message: "bounded-live:inactive" });
    assert.equal(signs, 1);
    assert.equal(auths, 0);
    assert.equal(sends, 0);
    checks++;

    reset();
    onAuth = () => {
      delete process.env.SEARCHER_LIVE_SESSION_PATH;
      write({ status: "stopped" });
    };
    const stopped = await submitStandaloneBundle(params);
    assert.equal(signs, 1);
    assert.equal(auths, 1);
    assert.equal(sends, 0);
    assert.ok(stopped.every((entry) => !entry.accepted && entry.error === "bounded-live:inactive"));
    checks++;

    reset();
    onFetch = () => { write({ status: "stopped" }); };
    const partial = await submitStandaloneBundle(params);
    assert.equal(sends, 1); // First permitted relay cannot authorize later sends.
    assert.equal(partial.filter((entry) => entry.accepted).length, 1);
    checks++;

    reset();
    const pinned = capture();
    assert.ok(pinned);
    write({ deadlineAtMs: NOW + 120_000 });
    assert.throws(() => pinned.assertActive(), { message: "bounded-live:permit-changed" });
    checks++;
    reset();
    const heartbeat = capture();
    Date.now = () => NOW + 5_000;
    write({ validUntilMs: NOW + 20_000 });
    heartbeat!.assertActive();
    Date.now = () => NOW + 20_000;
    assert.throws(() => heartbeat!.assertActive(), { message: "bounded-live:expired" });
    checks++;

    reset();
    await assert.rejects(submitBundle({ ...params, victimRawTx: "0x02" }), { message: "bounded-live:standalone-only" });
    assert.equal(signs + auths + sends, 0);
    checks++;
    reset();
    await assert.rejects(submitMevShareBundle({ ...params, victimHash: "0x03" }), { message: "bounded-live:standalone-only" });
    assert.equal(signs + auths + sends, 0);
    checks++;

    savedLog(`bounded-live-session: ${checks} mock-only checks passed`);
  } finally {
    if (savedPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = savedPath;
    if (savedId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = savedId;
    Date.now = savedNow;
    globalThis.fetch = savedFetch;
    console.log = savedLog;
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
