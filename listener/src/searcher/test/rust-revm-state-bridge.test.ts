import assert from "node:assert/strict";
import test from "node:test";
import {
  RustRevmStateBridge,
  getConfiguredRustRevmStateBridge,
  isMdbxStateDbEnabled,
  parseHotEngineMode,
  resetConfiguredRustRevmStateBridgeForTests,
} from "../simulator/rust-revm-state-bridge.js";
import { StateStreamLocalR2Runner } from "../simulator/r2-local.js";

/** Tiny deterministic EVM pool contract:
 *  - selector 0x11111111 + word: SSTORE(0, word), LOG1(0..32, topic=0xaa), RETURN(word)
 *  - any other calldata: RETURN(SLOAD(0) + CALLDATALOAD(0))
 */
const SAMPLE_POOL_CODE =
  "0x60003560e01c631111111114601e576000546000350160005260206000f35b6004358060005560005260aa60206000a160206000f3";

test("env gating defaults MDBX OFF and respects SEARCHER_HOT_ENGINE_MODE and SEARCHER_MDBX_STATE_DB rollback", () => {
  assert.equal(parseHotEngineMode({}), "phase1-bin");
  assert.equal(parseHotEngineMode({ SEARCHER_HOT_ENGINE_MODE: "legacy" }), "legacy");
  assert.equal(parseHotEngineMode({ SEARCHER_HOT_ENGINE_MODE: "mdbx" }), "mdbx");
  assert.equal(isMdbxStateDbEnabled({}), false);
  assert.equal(isMdbxStateDbEnabled({ SEARCHER_HOT_ENGINE_MODE: "phase1-bin" }), false);
  assert.equal(isMdbxStateDbEnabled({ SEARCHER_HOT_ENGINE_MODE: "mdbx" }), true);
  assert.equal(isMdbxStateDbEnabled({ SEARCHER_HOT_ENGINE_MODE: "phase2-mdbx" }), true);
  assert.equal(isMdbxStateDbEnabled({ SEARCHER_MDBX_STATE_DB: "1" }), true);
  assert.equal(isMdbxStateDbEnabled({ SEARCHER_MDBX_STATE_DB: "/mnt/reth/mainnet/db" }), true);
  // Explicit rollback SEARCHER_MDBX_STATE_DB=0 MUST override mode=mdbx!
  assert.equal(
    isMdbxStateDbEnabled({ SEARCHER_HOT_ENGINE_MODE: "mdbx", SEARCHER_MDBX_STATE_DB: "0" }),
    false,
  );
  // Astra P0-5: Explicit SEARCHER_HOT_ENGINE_MODE=legacy|phase1-bin MUST override leftover path/flag in SEARCHER_MDBX_STATE_DB!
  assert.equal(
    isMdbxStateDbEnabled({ SEARCHER_HOT_ENGINE_MODE: "legacy", SEARCHER_MDBX_STATE_DB: "/mnt/reth/mainnet/db" }),
    false,
  );
  assert.equal(
    isMdbxStateDbEnabled({ SEARCHER_HOT_ENGINE_MODE: "phase1-bin", SEARCHER_MDBX_STATE_DB: "/mnt/reth/mainnet/db" }),
    false,
  );
  assert.equal(
    isMdbxStateDbEnabled({ SEARCHER_HOT_ENGINE_MODE: "phase1-bin", SEARCHER_MDBX_STATE_DB: "1" }),
    false,
  );
  resetConfiguredRustRevmStateBridgeForTests();
  assert.equal(getConfiguredRustRevmStateBridge({}), null);
});

test("RustRevmStateBridge fails closed when MDBX path is missing", async () => {
  const bridge = new RustRevmStateBridge({ mdbxPath: "/nonexistent/reth/mdbx/dir" });
  assert.equal(bridge.available, false);
  const r1 = await bridge.trySimulateVictimR1({
    parentHash: "0x" + "aa".repeat(32),
    targetEnv: {
      number: 26_691_000,
      timestamp: 1_798_000_000,
      gasLimit: 60_000_000,
      baseFeePerGas: 1_000_000_000,
      feeRecipient: "0x" + "00".repeat(20),
    },
    calls: [],
  });
  assert.equal(r1.kind, "fallback");
  assert.equal(bridge.getMetrics().r1Fallbacks, 1);
});

test("RustRevmStateBridge executes R1 -> R2 -> R3a -> 8-core pricing and fails closed on stale parentHash", async () => {
  const bridge = new RustRevmStateBridge({ mdbxPath: null, maxThreads: 4 });
  assert.equal(bridge.available, true);

  const parentNum = 26_691_000;
  const parentHash = "0x" + "42".repeat(32);
  const staleHash = "0x" + "99".repeat(32);
  const pool = "0x" + "77".repeat(20);
  const victim = "0x" + "55".repeat(20);
  const owner = "0x" + "88".repeat(20);

  const seeded = bridge.seedBlockState({
    parentNumber: parentNum,
    parentHash,
    accounts: [
      { address: pool, nonce: 1, balance: "0x0", code: SAMPLE_POOL_CODE },
      { address: victim, nonce: 12, balance: "0x8ac7230489e80000" },
      { address: owner, nonce: 1, balance: "0x8ac7230489e80000" },
    ],
    storages: [[pool, "0x0", "0x64"]], // 100
    blockHashes: [[parentNum, parentHash]],
  });
  assert.equal(seeded, true);

  const targetEnv = {
    number: parentNum + 1,
    timestamp: 1_798_000_000,
    gasLimit: 60_000_000,
    baseFeePerGas: 1_000_000_000,
    feeRecipient: "0x" + "00".repeat(20),
    excessBlobGas: 0,
  };

  // 1. Stale tip MUST fail closed across R1, R2, R3a, and DirtyEdge pricing!
  const staleR1 = await bridge.trySimulateVictimR1({
    parentHash: staleHash,
    targetEnv,
    calls: [],
  });
  assert.equal(staleR1.kind, "fallback");
  assert.equal(staleR1.staleTip, true);

  const stalePricing = await bridge.tryPriceDirtyEdgesParallel({
    parentHash: staleHash,
    targetEnv,
    edges: [],
  });
  assert.equal(stalePricing.kind, "fallback");
  assert.equal(stalePricing.staleTip, true);

  // 2. R1 victim simulation writes 750 to pool slot 0, returns pre-tx nonce 0xc, logs, and stateDiff!
  const writeData = "0x11111111" + (750n).toString(16).padStart(64, "0");
  const r1 = await bridge.trySimulateVictimR1({
    parentNumber: parentNum,
    parentHash,
    targetEnv,
    fetchSenderNonceFor: victim,
    emitStateDiff: true,
    calls: [
      {
        from: victim,
        to: pool,
        data: writeData,
        value: "0x0",
        gas: "0x100000",
        gasPrice: "0x3b9aca00",
      },
    ],
  });
  assert.equal(r1.kind, "executed");
  assert.equal(r1.onChainNonce, "0xc");
  assert.equal(r1.calls.length, 1);
  assert.equal(r1.calls[0]!.status, "0x1");
  assert.equal(r1.calls[0]!.logs.length, 1);
  assert.ok(r1.touchedAddresses.includes(pool));
  assert.ok(r1.stateDiff.length >= 1);

  // 3. Chain R1 stateDiff into L0 for R2 probe: SLOAD(0) + 5 = 755!
  const r2 = await bridge.tryExecuteR2Envelopes({
    parentNumber: parentNum,
    parentHash,
    targetEnv,
    sharedStateOverrides: r1.stateDiff,
    envelopes: [
      {
        id: "env-0",
        calls: [
          {
            from: owner,
            to: pool,
            data: "0x" + (5n).toString(16).padStart(64, "0"),
            gasLimit: 200_000,
          },
        ],
      },
    ],
  });
  assert.equal(r2.kind, "executed");
  assert.equal(BigInt(r2.outcomes[0]!.calls[0]!.returnData), 755n);

  // 4. 8-core dirty-edge pricing reads base slot0 (100) + index across 100 edges
  const edges = Array.from({ length: 100 }, (_, i) => ({
    id: `dirty-${i}`,
    from: owner,
    to: pool,
    data: "0x" + BigInt(i).toString(16).padStart(64, "0"),
    gasLimit: 200_000,
  }));
  const bp = await bridge.tryPriceDirtyEdgesParallel({
    parentNumber: parentNum,
    parentHash,
    targetEnv,
    edges,
    maxThreads: 4,
  });
  assert.equal(bp.kind, "executed");
  assert.equal(bp.results.length, 100);
  for (let i = 0; i < 100; i++) {
    assert.equal(bp.results[i]!.status, "0x1");
    assert.equal(BigInt(bp.results[i]!.returnData), 100n + BigInt(i));
  }

  // 5. Verify StateStreamLocalR2Runner cleanly uses injected mdbxBridge for miss-free R2!
  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: "on",
    enableBackgroundLearner: false,
    mdbxBridge: bridge,
  });
  const runnerRes = await runner.runEnvelopes({
    header: {
      number: parentNum,
      hash: parentHash,
      parentHash: "0x" + "11".repeat(32),
      stateRoot: "0x" + "22".repeat(32),
      timestamp: 1_797_999_988,
      gasLimit: 60_000_000n,
      baseFeePerGas: 1_000_000_000n,
    },
    targetEnv,
    requiredCodeBundleIds: [],
    sharedStateOverrides: r1.stateDiff.map((sd) => ({
      address: sd.address,
      ...(sd.balance ? { balance: sd.balance } : {}),
      ...(sd.nonce !== undefined ? { nonce: sd.nonce } : {}),
      ...(sd.stateDiff ? { stateDiff: sd.stateDiff } : {}),
    })),
    envelopes: [
      {
        id: "r2-bridge-hit",
        stateOverrides: [],
        calls: [
          {
            from: owner,
            to: pool,
            data: "0x" + (9n).toString(16).padStart(64, "0"),
            gasLimit: 200_000,
          },
        ],
      },
    ],
  });
  assert.equal(runnerRes.kind, "executed");
  assert.equal(BigInt(runnerRes.outcomes[0]!.calls[0]!.returnData), 759n);

  // 6. Astra P0-4: runR3aLocalBatch through mdbxBridge MUST return cycle.ok === true and valid pre/post balance!
  const r3aRes = await runner.runR3aLocalBatch({
    header: {
      number: parentNum,
      hash: parentHash,
      parentHash: "0x" + "11".repeat(32),
      stateRoot: "0x" + "22".repeat(32),
      timestamp: 1_797_999_988,
      gasLimit: 60_000_000n,
      baseFeePerGas: 1_000_000_000n,
    },
    targetEnv,
    requiredCodeBundleIds: [],
    stateOverrides: [],
    cycles: [
      {
        id: "r3a-cyc-0",
        profitToken: "0x0000000000000000000000000000000000000000",
        executor: pool,
        owner,
        gasLimit: 200_000,
        gasPrice: 1_000_000_000,
        calls: [
          {
            amountHex: "0xde0b6b3a7640000",
            data: "0x" + (11n).toString(16).padStart(64, "0"),
          },
        ],
      },
    ],
  });
  assert.equal(r3aRes.kind, "executed");
  assert.equal(r3aRes.ok, true);
  assert.equal(r3aRes.cycles.length, 1);
  assert.equal(r3aRes.cycles[0]!.ok, true);
  assert.equal(r3aRes.cycles[0]!.trials[0]!.ok, true);
  assert.equal(r3aRes.cycles[0]!.trials[0]!.status, "0x1");
  assert.equal(BigInt(r3aRes.cycles[0]!.trials[0]!.returnData!), 111n);

  // 7. Astra P0-3: stateClear=true preserves base account code/balance/nonce while clearing storage slots!
  const clearR2 = await bridge.tryExecuteR2Envelopes({
    parentNumber: parentNum,
    parentHash,
    targetEnv,
    sharedStateOverrides: [{ address: pool, stateClear: true }],
    envelopes: [
      {
        id: "env-state-clear",
        calls: [
          {
            from: owner,
            to: pool,
            data: "0x" + (42n).toString(16).padStart(64, "0"),
            gasLimit: 200_000,
          },
        ],
      },
    ],
  });
  assert.equal(clearR2.kind, "executed");
  assert.equal(clearR2.outcomes[0]!.ok, true);
  // Base slot0=100 was cleared to 0 while pool bytecode remained intact -> returns 0 + 42 = 42!
  assert.equal(BigInt(clearR2.outcomes[0]!.calls[0]!.returnData), 42n);

  // 8. Astra P0-2: backwards setBlockHead(parentNum - 1) MUST NOT wipe current seeded L1 head!
  assert.equal(bridge.setBlockHead(parentNum - 1, staleHash), false);
  const stillGood = await bridge.tryExecuteR2Envelopes({
    parentNumber: parentNum,
    parentHash,
    targetEnv,
    envelopes: [
      {
        id: "env-after-lagging-head",
        calls: [
          {
            from: owner,
            to: pool,
            data: "0x" + (3n).toString(16).padStart(64, "0"),
            gasLimit: 200_000,
          },
        ],
      },
    ],
  });
  assert.equal(stillGood.kind, "executed");
  assert.equal(BigInt(stillGood.outcomes[0]!.calls[0]!.returnData), 103n);

  await runner.close();
});
