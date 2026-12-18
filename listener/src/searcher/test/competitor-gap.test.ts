import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { serialize } from "node:v8";
import {
  liveLaneForRecord,
  readReplayExecutorCode,
  replayGroupKey,
  resolveChildNodeArgsWithHeapFloor,
  stage3ReplayTarget,
  parseBackrunReplaySummary,
  resolveContinuationHeadBlock,
  syncCleanMainnetStateToSharedLiveState,
} from "../live-dryrun-replay-cli.js";
import {
  buildCausalPredecessorClosure,
  classifyCompetitorNonAtomic,
  classifyShadowLossDimension,
  computeEthWethGrossProfit,
  extractCompetitorProtocolLegs,
  extractUncapturedBotCalls,
  filterSubsumedNestedConversionEdges,
  isClosedConversionCycle,
  parseShadowSubmissionGroups,
  resolveShadowVictimWinner,
  selectShadowArbitrageWinner,
  type CompetitorTriageRecord,
  type MinimalReceiptLike,
  type RawLogLike,
} from "../competitor-triage.js";
import { AbiCoder, Interface } from "ethers";
import { writeTouchBindingsTableAtomic } from "../parquet-edge-touch-bindings.js";
import {
  classifyReceiptPhysicalPoolEdges,
  inspectStaticRouteCoverage,
} from "../runtime/live-blockscan-runtime.js";
import { isReadyUsableForTx, planMinimalReadyWindows, selectReadyFromPool, type ReadyPoolEntry } from "../runtime/sql-ready-builder.js";
import { sqlDirectionId } from "../sql-edge-price-index.js";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import { fundingBindingsFromCall, selectorFundingInstanceKey, type SelectorNativeFundingDefinition } from "../venues/selector-native-funding-definition.js";
import { selectorAssetOfferKey } from "../venues/selector-execution-keys.js";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
const UNIV4_POOL_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";
const MORPHO_BLUE = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";

const ACCEPTANCE_READY_INPUT = "/opt/mev-cloud/protocol-acceptance/tables/edges/sql-live-input.json";
const ACCEPTANCE_CONT_DIR = "/opt/mev-cloud/protocol-acceptance/tables/prices/live-state/continuation";

function padTopicAddr(addr: string): string {
  return `0x000000000000000000000000${addr.toLowerCase().slice(2)}`;
}

function erc20TransferLog(token: string, from: string, to: string, amountWei: bigint): RawLogLike {
  return {
    address: token.toLowerCase(),
    topics: [TRANSFER_TOPIC, padTopicAddr(from), padTopicAddr(to)],
    data: `0x${amountWei.toString(16).padStart(64, "0")}`,
  };
}

function poolSwapLog(pool: string, topic1?: string): RawLogLike {
  return {
    address: pool.toLowerCase(),
    topics: topic1
      ? ["0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67", topic1.toLowerCase()]
      : ["0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67"],
    data: "0x",
  };
}

test("computeEthWethGrossProfit reconstructs WETH gain + coinbase internal ETH bribe and preserves WETH wrap neutrality", () => {
  const eoa = "0xc0ffeebabe5d496b2dde509f9fa189c25cf29671";
  const bot = "0xe08d97e151473a848c3d9ca3f323cb720472d015";
  const pool = "0x8ad599c36ffbe1bd926eaef846f8d8e827d1a9ef";
  const miner = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";

  const bribeWei = 6_409_890_000_000_000n;
  const retainedWethWei = 1_960_302_290_246_896n;
  const unwrappedWethWei = bribeWei;

  const receiptLogs: RawLogLike[] = [
    // Net positive WETH received by bot from pool
    erc20TransferLog(WETH, pool, bot, retainedWethWei + unwrappedWethWei),
    // Bot burns WETH to unwrap ETH for miner bribe (net WETH = +retainedWethWei)
    erc20TransferLog(WETH, bot, "0x0000000000000000000000000000000000000000", unwrappedWethWei),
  ];

  // Test parityFrames path: WETH unwrap ETH inflow is neutral, miner payout counted as internal bribe
  const parityRes = computeEthWethGrossProfit({
    txFrom: eoa,
    txTo: bot,
    blockMiner: miner,
    receiptLogs,
    parityFrames: [
      { ok: true, kind: "call", sender: eoa, target: bot, value: "0" },
      { ok: true, kind: "call", sender: WETH, target: bot, value: unwrappedWethWei.toString() },
      { ok: true, kind: "call", sender: bot, target: miner, value: bribeWei.toString() },
    ],
  });
  assert.equal(parityRes.profitMode, "ETH_WETH");
  assert.equal(parityRes.coinbaseInternalBribeWei, bribeWei);
  assert.equal(parityRes.ethWethGrossWei, retainedWethWei);

  // Test callTrace fallback produces identical accounting
  const traceRes = computeEthWethGrossProfit({
    txFrom: eoa,
    txTo: bot,
    blockMiner: miner,
    receiptLogs,
    callTrace: {
      type: "CALL",
      from: eoa,
      to: bot,
      value: "0x0",
      calls: [
        { type: "CALL", from: WETH, to: bot, value: `0x${unwrappedWethWei.toString(16)}` },
        { type: "CALL", from: bot, to: miner, value: `0x${bribeWei.toString(16)}` },
      ],
    },
  });
  assert.equal(traceRes.coinbaseInternalBribeWei, bribeWei);
  assert.equal(traceRes.ethWethGrossWei, retainedWethWei);
});

test("classifyCompetitorNonAtomic separates CoW/inventory fills and sandwiches from clean atomic arbitrage", () => {
  const eoa = "0x1111111111111111111111111111111111111111";
  const bot = "0x2222222222222222222222222222222222222222";
  const user = "0x3333333333333333333333333333333333333333";
  const miner = "0x4444444444444444444444444444444444444444";
  const pool = "0x5555555555555555555555555555555555555555";

  // 1. Cross-block inventory fill: bot spends own USDC and receives WETH
  const invCheck = classifyCompetitorNonAtomic({
    txFrom: eoa,
    txTo: bot,
    txIndex: 10,
    blockMiner: miner,
    receiptLogs: [
      poolSwapLog(pool),
      erc20TransferLog(USDC, bot, pool, 50_000_000n),
      erc20TransferLog(WETH, pool, bot, 20_000_000_000_000_000n),
    ],
    priorBlockReceipts: [],
  });
  assert.equal(invCheck.excluded, true);
  assert.equal(invCheck.reason, "EXCLUDED_INVENTORY_SPEND");

  // 2. Sandwich: same competitor at idx 5, third party at idx 6, competitor at idx 7 on same pool
  const sandwichCheck = classifyCompetitorNonAtomic({
    txFrom: eoa,
    txTo: bot,
    txIndex: 7,
    blockMiner: miner,
    receiptLogs: [poolSwapLog(pool), erc20TransferLog(WETH, pool, bot, 5_000_000_000_000_000n)],
    priorBlockReceipts: [
      { transactionIndex: 5, from: eoa, to: bot, status: 1, logs: [poolSwapLog(pool)] },
      { transactionIndex: 6, from: user, to: pool, status: 1, logs: [poolSwapLog(pool)] },
    ],
  });
  assert.equal(sandwichCheck.excluded, true);
  assert.equal(sandwichCheck.reason, "EXCLUDED_SANDWICH");

  // 3. Clean atomic backrun: third party at idx 6 only, positive WETH delta
  const cleanCheck = classifyCompetitorNonAtomic({
    txFrom: eoa,
    txTo: bot,
    txIndex: 7,
    blockMiner: miner,
    receiptLogs: [poolSwapLog(pool), erc20TransferLog(WETH, pool, bot, 5_000_000_000_000_000n)],
    priorBlockReceipts: [
      { transactionIndex: 6, from: user, to: pool, status: 1, logs: [poolSwapLog(pool)] },
    ],
  });
  assert.equal(cleanCheck.excluded, false);
});

test("buildCausalPredecessorClosure picks sparse edge-touching txs, disambiguates UniV4 poolId, and closes sender-nonce chain", () => {
  const victimPool = "0x8ad599c36ffbe1bd926eaef846f8d8e827d1a9ef";
  const secondaryPool = "0xd51a44d3fae010294c616388b506acda1bfaae46";
  const unrelatedPool = "0x9999999999999999999999999999999999999999";
  const targetPoolId = "0x" + "aa".repeat(32);
  const otherPoolId = "0x" + "bb".repeat(32);

  const alice = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const bob = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const dan = "0xdddddddddddddddddddddddddddddddddddddddd";

  const txs: Array<{ from: string }> = [];
  const receipts: MinimalReceiptLike[] = [];
  for (let i = 0; i < 125; i++) {
    const distinctBystander = `0x000000000000000000000000000000000000${(i + 0x1000).toString(16)}`;
    txs.push({ from: distinctBystander });
    receipts.push({
      transactionIndex: i,
      from: distinctBystander,
      to: unrelatedPool,
      status: 1,
      logs: [poolSwapLog(unrelatedPool)],
    });
  }

  // idx 12: earlier reverted tx by Alice -> MUST be pulled for nonce continuity when Alice's idx 120 enters
  txs[12] = { from: alice };
  receipts[12] = {
    transactionIndex: 12,
    from: alice,
    to: unrelatedPool,
    status: 0,
    logs: [],
  };

  // idx 40: Morpho FlashLoan singleton event (caller topic1 padded address) + UniV4 OTHER poolId -> MUST be ignored
  txs[40] = { from: bob };
  receipts[40] = {
    transactionIndex: 40,
    from: bob,
    to: MORPHO_BLUE,
    status: 1,
    logs: [
      { address: MORPHO_BLUE, topics: ["0x" + "11".repeat(32), padTopicAddr(bob)], data: "0x" },
      poolSwapLog(UNIV4_POOL_MANAGER, otherPoolId),
    ],
  };

  // idx 85: UniV4 matching targetPoolId -> MUST be selected
  txs[85] = { from: dan };
  receipts[85] = {
    transactionIndex: 85,
    from: dan,
    to: UNIV4_POOL_MANAGER,
    status: 1,
    logs: [poolSwapLog(UNIV4_POOL_MANAGER, targetPoolId)],
  };

  // idx 100: touches secondaryPool (not in Tier 1 targetPools, touched by idx 120) -> only picked if transitive enabled
  const eve = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  txs[100] = { from: eve };
  receipts[100] = {
    transactionIndex: 100,
    from: eve,
    to: secondaryPool,
    status: 1,
    logs: [poolSwapLog(secondaryPool)],
  };

  // idx 120: Alice swaps on victimPool (detected via ERC20 Transfer endpoint) and also touches secondaryPool
  txs[120] = { from: alice };
  receipts[120] = {
    transactionIndex: 120,
    from: alice,
    to: "0x111111125421ca6dc452d289314280a0f8842a65",
    status: 1,
    logs: [
      erc20TransferLog(USDC, victimPool, alice, 100_000_000n),
      poolSwapLog(secondaryPool),
    ],
  };

  // idx 121: competitor self-leg touching victimPool
  const compEoa = "0xc0ffeebabe5d496b2dde509f9fa189c25cf29671";
  txs[121] = { from: compEoa };
  receipts[121] = {
    transactionIndex: 121,
    from: compEoa,
    to: victimPool,
    status: 1,
    logs: [poolSwapLog(victimPool)],
  };

  const tier1 = buildCausalPredecessorClosure({
    transactions: txs,
    receipts,
    throughIdx: 121,
    targetPools: new Set([victimPool]),
    targetScopedPoolIds: new Set([`${UNIV4_POOL_MANAGER}:${targetPoolId}`]),
    expandTransitivePools: false,
  });
  assert.deepEqual(tier1, [12, 85, 120, 121]);

  const tier2 = buildCausalPredecessorClosure({
    transactions: txs,
    receipts,
    throughIdx: 121,
    targetPools: new Set([victimPool]),
    targetScopedPoolIds: new Set([`${UNIV4_POOL_MANAGER}:${targetPoolId}`]),
    expandTransitivePools: true,
  });
  assert.deepEqual(tier2, [12, 85, 100, 120, 121]);
});

test("inspectStaticRouteCoverage classifies adapted, unadapted, missing edge, and poolId mismatches via narrow facade", async () => {
  const noTableRes = await inspectStaticRouteCoverage({
    legs: [
      { pool: "0x8ad599c3a0ff1de082011efddc58f1908eb6e6d8", selector: "0x128acb08", tokenIn: WETH, tokenOut: USDC },
      { pool: "0x1111111111111111111111111111111111111111", selector: "0xdeadbeef", tokenIn: USDC, tokenOut: WETH },
    ],
  });
  assert.equal(noTableRes.routeVerdict, "GAP_UNADAPTED_SELECTOR");
  assert.equal(noTableRes.legs[0]?.status, "ADAPTED_DISCOVERED");
  assert.equal(noTableRes.legs[1]?.status, "UNADAPTED_SELECTOR");

  if (existsSync(ACCEPTANCE_READY_INPUT) && existsSync(`${ACCEPTANCE_CONT_DIR}/current.bin`)) {
    const univ3WethUsdc = "0x8ad599c3a0ff1de082011efddc58f1908eb6e6d8";
    const curveUsdcUsdt = "0x890f4e345b1daed0367a877a1612f86a1f86985f";
    const tricrypto = "0xd51a44d3fae010294c616388b506acda1bfaae46";
    const crv3crypto = "0xc4ad29ba4b3c580e6d59105fff484999997675ff";

    const covered = await inspectStaticRouteCoverage({
      readyInputPath: ACCEPTANCE_READY_INPUT,
      continuationDir: ACCEPTANCE_CONT_DIR,
      flashAsset: WETH,
      legs: [
        { pool: univ3WethUsdc, selector: "0x128acb08", tokenIn: WETH, tokenOut: USDC },
        { pool: curveUsdcUsdt, selector: "0xa6417ed6", tokenIn: USDC, tokenOut: USDT },
        { pool: tricrypto, selector: "0x4515cef3", tokenIn: USDT, tokenOut: crv3crypto },
        { pool: tricrypto, selector: "0xf1dc3cc9", tokenIn: crv3crypto, tokenOut: WETH },
      ],
    });
    assert.equal(covered.routeVerdict, "ALL_COVERED");
    assert.equal(covered.flashAssetSupported, true);
    for (const leg of covered.legs) {
      assert.equal(leg.status, "ADAPTED_QUOTED");
    }

    const wrongPoolId = await inspectStaticRouteCoverage({
      readyInputPath: ACCEPTANCE_READY_INPUT,
      continuationDir: ACCEPTANCE_CONT_DIR,
      legs: [
        {
          pool: univ3WethUsdc,
          poolId: "0x" + "ff".repeat(32),
          selector: "0x128acb08",
          tokenIn: WETH,
          tokenOut: USDC,
        },
      ],
    });
    assert.equal(wrongPoolId.routeVerdict, "GAP_UNDISCOVERED_EDGE");
    assert.equal(wrongPoolId.legs[0]?.status, "UNDISCOVERED_EDGE");
  }
});

test("extractCompetitorProtocolLegs ignores precompiles and nested LP mint/burn bookkeeping while keeping flashloan callbacks and direct bot mints", () => {
  const txFrom = "0xc0ffeebabe5d496b2dde509f9fa189c25cf29671";
  const txTo = "0xe08d97e151473a848c3d9ca3f323cb720472d015";
  const tricrypto = "0xd51a44d3fae010294c616388b506acda1bfaae46";
  const lpToken = "0xc4ad29ba4b3c580e6d59105fff484999997675ff";
  const directMintPool = "0x3333333333333333333333333333333333333333";
  const legs = extractCompetitorProtocolLegs(
    {
      type: "CALL",
      from: txFrom,
      to: txTo,
      input: "0xdeadbeef",
      calls: [
        {
          type: "CALL",
          from: txTo,
          to: MORPHO_BLUE,
          input: "0xe0232b4200000000",
          calls: [
            {
              type: "CALL",
              from: MORPHO_BLUE,
              to: txTo,
              input: "0x31f5707200000000",
              calls: [
                {
                  type: "CALL",
                  from: txTo,
                  to: tricrypto,
                  input: "0x4515cef300000000",
                  calls: [
                    { type: "CALL", from: tricrypto, to: "0x0000000000000000000000000000000000000004", input: "0x000000000000" },
                    { type: "CALL", from: tricrypto, to: lpToken, input: "0x40c10f1900000000" },
                  ],
                },
                {
                  type: "CALL",
                  from: txTo,
                  to: tricrypto,
                  input: "0xf1dc3cc900000000",
                  calls: [
                    { type: "CALL", from: tricrypto, to: lpToken, input: "0x79cc679000000000" },
                  ],
                },
                {
                  type: "CALL",
                  from: txTo,
                  to: directMintPool,
                  input: "0x40c10f1900000000",
                },
              ],
            },
          ],
        },
      ],
    },
    txFrom,
    txTo,
  );
  assert.deepEqual(
    legs.map((l) => `${l.pool}:${l.selector}`),
    [
      `${MORPHO_BLUE}:0xe0232b42`,
      `${tricrypto}:0x4515cef3`,
      `${tricrypto}:0xf1dc3cc9`,
      `${directMintPool}:0x40c10f19`,
    ],
  );
});

test("filterSubsumedNestedConversionEdges drops internal child hops under adapted router legs while preserving actor callbacks and unadapted outers", () => {
  const botActor = "0xe08d97e151473a848c3d9ca3f323cb720472d015";
  const router = "0x45312ea0eff7e09c83cbe249fa1d7598c4c8cd4e";
  const pool1 = "0x892d701d94a43bdbcb5ea28891daca2fa22a690b";
  const pool2 = "0x7d00230379b18ebdcaf0104da2bb59556dfe3ca4";
  const univ3Pool = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
  const unadaptedRouter = "0x1111111111111111111111111111111111111111";

  const actors = new Set([botActor]);
  const frames = [
    { ok: true, path: "", target: botActor },
    { ok: true, path: "0", target: univ3Pool },
    { ok: true, path: "0,0", target: botActor },
    { ok: true, path: "0,0,1", target: pool2 },
    { ok: true, path: "2", target: router },
    { ok: true, path: "2,1", target: pool1 },
    { ok: true, path: "2,3", target: pool2 },
    { ok: true, path: "4", target: unadaptedRouter },
    { ok: true, path: "4,0", target: univ3Pool },
    { ok: true, path: "5", target: unadaptedRouter },
    { ok: true, path: "5,0", target: pool1 },
  ];

  const rawEdges = [
    { id: "outer-flash", callPath: "0", source: "live-family-discovery", selectorLiveStatus: "LIVE_ACTIVE" },
    { id: "callback-swap", callPath: "0,0,1", source: "live-family-discovery", selectorLiveStatus: "LIVE_ACTIVE" },
    { id: "outer-curve-router", callPath: "2", source: "live-family-discovery", selectorLiveStatus: "LIVE_ACTIVE" },
    { id: "inner-stbt-pool1", callPath: "2,1", source: "live-family-discovery", selectorLiveStatus: "LIVE_ACTIVE" },
    { id: "inner-stbt-pool2", callPath: "2,3", source: "live-family-discovery", selectorLiveStatus: "LIVE_ACTIVE" },
    { id: "outer-generic-unadapted", callPath: "4", source: "generic-trace-flows", selectorLiveStatus: "NOT_IN_CODEBASE" },
    { id: "inner-under-generic", callPath: "4,0", source: "live-family-discovery", selectorLiveStatus: "LIVE_ACTIVE" },
    { id: "outer-unadapted-rule", callPath: "5", source: "live-family-discovery", selectorLiveStatus: "NOT_IN_CODEBASE" },
    { id: "inner-under-unadapted-rule", callPath: "5,0", source: "live-family-discovery", selectorLiveStatus: "LIVE_ACTIVE" },
  ];

  const filtered = filterSubsumedNestedConversionEdges(rawEdges, frames, actors);
  assert.deepEqual(
    filtered.map((e) => e.id),
    [
      "outer-flash",
      "callback-swap",
      "outer-curve-router",
      "outer-generic-unadapted",
      "inner-under-generic",
      "outer-unadapted-rule",
      "inner-under-unadapted-rule",
    ],
  );
});

test("isClosedConversionCycle distinguishes closed DEX cycles from harvest/liquidation open flows", () => {
  const ZERO = "0x0000000000000000000000000000000000000000";
  const p1 = "0x1111111111111111111111111111111111111111";
  const p2 = "0x2222222222222222222222222222222222222222";
  const p3 = "0x3333333333333333333333333333333333333333";

  // Closed Native ETH <-> WETH 2-leg cycle (e.g. UniV4 ETH->USDC + UniV3 USDC->WETH)
  assert.equal(
    isClosedConversionCycle([
      { pool: p1, selector: "0x48c89491", tokenIn: ZERO, tokenOut: USDC },
      { pool: p2, selector: "0x128acb08", tokenIn: USDC, tokenOut: WETH },
    ]),
    true,
  );

  // Closed 3-leg cycle with split/secondary profit token
  assert.equal(
    isClosedConversionCycle([
      { pool: p1, selector: "0x128acb08", tokenIn: WETH, tokenOut: USDC },
      { pool: p2, selector: "0x128acb08", tokenIn: USDC, tokenOut: WETH },
      { pool: p3, selector: "0x128acb08", tokenIn: USDC, tokenOut: USDT },
    ]),
    true,
  );

  // Open 1-leg bounty/harvest dump (USDC -> WETH with no swap producing USDC)
  assert.equal(
    isClosedConversionCycle([
      { pool: p1, selector: "0x128acb08", tokenIn: USDC, tokenOut: WETH },
    ]),
    false,
  );

  // Open 2-leg ERC-314 chain (WETH -> USDT -> TokenX; TokenX->ETH happened inside transfer() hook)
  assert.equal(
    isClosedConversionCycle([
      { pool: p1, selector: "0x128acb08", tokenIn: WETH, tokenOut: USDT },
      { pool: p2, selector: "0x128acb08", tokenIn: USDT, tokenOut: WBTC },
    ]),
    false,
  );
});

test("extractUncapturedBotCalls surfaces non-swap harvest and ERC-314 transfer-ETH-hook calls", () => {
  const bot = "0xe08d97e151473a848c3d9ca3f323cb720472d015";
  const eoa = "0xc0ffeebabe5d496b2dde509f9fa189c25cf29671";
  const harvestContract = "0x03dee1d0eb993cec80a92c62e8b2f9b84bb6b40c";
  const erc314Token = "0x9b2c171abb9c732ffa3789724d0aa653c9e0c428";
  const pool = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
  const calls = extractUncapturedBotCalls({
    actors: new Set([eoa, bot]),
    legs: [{ pool, selector: "0x128acb08", tokenIn: USDC, tokenOut: WETH }],
    frames: [
      { ok: true, kind: "call", sender: bot, target: harvestContract, selector: "0xe5f454c8", value: "0x0", path: "0" },
      { ok: true, kind: "call", sender: bot, target: pool, selector: "0x128acb08", value: "0x0", path: "1" },
      { ok: true, kind: "call", sender: bot, target: erc314Token, selector: "0xa9059cbb", value: "0x0", path: "2" },
      { ok: true, kind: "call", sender: erc314Token, target: bot, selector: "0x", value: "0x338879fb3de4e4", path: "2.0.1" },
    ],
  });
  assert.deepEqual(calls, [
    `0xe5f454c8:${harvestContract}`,
    `0xa9059cbb[eth-hook]:${erc314Token}`,
  ]);

  // Verify comma-separated Parity trace paths ("0,1,2" / "0,1,2,0,1") also attribute ETH return hooks.
  const parityCalls = extractUncapturedBotCalls({
    actors: new Set([eoa, bot]),
    legs: [{ pool, selector: "0x128acb08", tokenIn: USDC, tokenOut: WETH }],
    frames: [
      { ok: true, kind: "call", sender: bot, target: pool, selector: "0x128acb08", value: "0x0", path: "0,1,1" },
      { ok: true, kind: "call", sender: bot, target: erc314Token, selector: "0xa9059cbb", value: "0x0", path: "0,1,2" },
      { ok: true, kind: "call", sender: erc314Token, target: bot, selector: "0x", value: "0x338879fb3de4e4", path: "0,1,2,0,1" },
    ],
  });
  assert.deepEqual(parityCalls, [
    `0xa9059cbb[eth-hook]:${erc314Token}`,
  ]);
});

test("isReadyUsableForTx and selectReadyFromPool enforce causal forward [toBlock, toBlock+7200] coverage matching Live", () => {
  const pkgOlder: ReadyPoolEntry = {
    readyDir: "/ready/older",
    inputPath: "/ready/older/sql-live-input.json",
    fromBlock: 26_558_001,
    toBlock: 26_565_200,
  };
  const pkg7200: ReadyPoolEntry = {
    readyDir: "/ready/7200",
    inputPath: "/ready/7200/sql-live-input.json",
    fromBlock: 26_564_874,
    toBlock: 26_572_073,
  };

  // Default causal forward mode: Ready [N-7199, N] with 0-base price at N-2 covers forward txBlock ∈ [N, N+7200]
  assert.equal(isReadyUsableForTx(pkg7200, 26_572_073), true);
  assert.equal(isReadyUsableForTx(pkg7200, 26_575_724), true);
  assert.equal(isReadyUsableForTx(pkg7200, 26_572_073 + 7_200), true);
  assert.equal(isReadyUsableForTx(pkg7200, 26_572_073 + 7_201), false);
  assert.equal(isReadyUsableForTx(pkg7200, 26_572_072), false);

  // Pool reuse: prefers freshest usable Ready (highest toBlock -> shortest forward log catchup)
  assert.equal(selectReadyFromPool([pkgOlder, pkg7200], 26_572_073 + 7_201), null);
  assert.equal(selectReadyFromPool([pkgOlder, pkg7200], 26_572_200)?.readyDir, "/ready/7200");
  assert.equal(selectReadyFromPool([pkgOlder, pkg7200], 26_570_000)?.readyDir, "/ready/older");
  assert.equal(selectReadyFromPool([pkgOlder, pkg7200], 26_565_199), null);

  // Optional --strict-cutoff mode requires toBlock <= anchorBlock (= txBlock - 2) and anchorBlock <= toBlock + 7200
  assert.equal(isReadyUsableForTx(pkg7200, 26_572_073, { strictCutoff: true }), false);
  assert.equal(isReadyUsableForTx(pkg7200, 26_572_075, { strictCutoff: true }), true);
  assert.equal(isReadyUsableForTx(pkg7200, 26_572_075 + 7_200, { strictCutoff: true }), true);
  assert.equal(isReadyUsableForTx(pkg7200, 26_572_075 + 7_201, { strictCutoff: true }), false);
});

test("planMinimalReadyWindows tiles causal backward Ready [N-7199, N] for forward [N, N+7200] batches and clamps to Parquet upper bound", () => {
  // 1. All 15 txs spanning 26570595..26575724 (5,129 blocks <= 7,200) -> 1 Ready window [26563396, 26570595] covering forward up to 26577795!
  const span15 = [
    26_575_724, 26_575_310, 26_574_739, 26_574_722, 26_574_717,
    26_574_655, 26_574_651, 26_573_501, 26_571_779, 26_570_904,
    26_570_903, 26_570_736, 26_570_595, 26_570_904, 26_570_903,
  ];
  const singleWin = planMinimalReadyWindows(span15, [], {
    windowBlocks: 7_200,
    minFromBlock: 26_155_910,
    maxToBlock: 26_575_724,
  });
  assert.deepEqual(singleWin, [
    { fromBlock: 26_563_396, toBlock: 26_570_595, coveredTxCount: 15 },
  ]);
  assert.equal(singleWin[0]!.toBlock - singleWin[0]!.fromBlock + 1, 7_200);

  // 2. Partial reuse: pool already covers forward from 26564580..26571779 -> covers txs ∈ [26571779, 26578979], leaving only 6 earlier txs (< 26571779)
  const incrementalWin = planMinimalReadyWindows(
    span15,
    [{ fromBlock: 26_564_580, toBlock: 26_571_779 }],
    { windowBlocks: 7_200, minFromBlock: 26_155_910, maxToBlock: 26_575_724 },
  );
  assert.deepEqual(incrementalWin, [
    { fromBlock: 26_563_396, toBlock: 26_570_595, coveredTxCount: 6 },
  ]);

  // 3. Multi-window 10,000-block forward span -> 2 causal Ready packages
  const span10k = [26_575_724, 26_570_000, 26_565_724];
  const wins10k = planMinimalReadyWindows(span10k, [], {
    windowBlocks: 7_200,
    minFromBlock: 26_155_910,
    maxToBlock: 26_575_724,
  });
  assert.deepEqual(wins10k, [
    { fromBlock: 26_558_525, toBlock: 26_565_724, coveredTxCount: 2 },
    { fromBlock: 26_568_525, toBlock: 26_575_724, coveredTxCount: 1 },
  ]);
  assert.equal(wins10k[0]!.toBlock - wins10k[0]!.fromBlock + 1, 7_200);
  assert.equal(wins10k[1]!.toBlock - wins10k[1]!.fromBlock + 1, 7_200);

  // 4. Live-sync forward clamping: tx at 26578500 (2,776 blocks past Parquet upper bound 26575724) clamps Ready to [26568525, 26575724],
  // while tx at 26583977 (> 26575724 + 7200) remains outside Parquet forward horizon!
  const liveSyncWins = planMinimalReadyWindows([26_578_500, 26_580_000, 26_583_977], [], {
    windowBlocks: 7_200,
    minFromBlock: 26_155_910,
    maxToBlock: 26_575_724,
  });
  assert.deepEqual(liveSyncWins, [
    { fromBlock: 26_568_525, toBlock: 26_575_724, coveredTxCount: 2 },
  ]);
});

test("syncCleanMainnetStateToSharedLiveState enforces monotonic forward head, preserves backward deltas, and replaces changed baselines", async () => {
  const root = await mkdtemp(join(tmpdir(), "shared-live-state-sync-"));
  const writeSigned = async (dir: string, name: string, value: unknown) => {
    const payload = serialize(value);
    const digest = createHash("sha256").update(payload).digest("hex");
    await writeFile(join(dir, name), Buffer.concat([Buffer.from(digest + "\n"), payload]), { mode: 0o600 });
  };
  const makeState = async (
    name: string,
    opts: {
      baselineFile: string;
      baselineDigest: string;
      baselineBlock: number;
      deltas: Array<{ file: string; block: number }>;
      headFile: string | null;
      identity: string;
    },
  ) => {
    const stateDir = join(root, name);
    const contDir = join(stateDir, "continuation");
    await rm(stateDir, { recursive: true, force: true });
    await mkdir(contDir, { recursive: true });
    await writeFile(join(stateDir, "program-bindings.json"), JSON.stringify({ tag: name }));
    await writeSigned(contDir, opts.baselineFile, {
      pricing: { pricing: { effectiveMids: { source: { number: opts.baselineBlock } } } },
    });
    for (const d of opts.deltas) {
      await writeSigned(contDir, d.file, {
        identity: opts.identity,
        previous: null,
        delta: { pricing: { effectiveMids: { source: { number: d.block } } } },
      });
    }
    await writeSigned(contDir, "current.bin", {
      version: 2,
      pointer: {
        identity: opts.identity,
        baseline: { file: opts.baselineFile, digest: opts.baselineDigest, identity: opts.identity },
        head: opts.headFile ? { file: opts.headFile, digest: `d-${opts.headFile}`, sequence: 1 } : null,
      },
    });
    return stateDir;
  };

  try {
    const sharedDir = join(root, "shared-live-state");
    const state0 = await makeState("s0", {
      baselineFile: "baseline-100.bin",
      baselineDigest: "base-v1",
      baselineBlock: 100,
      deltas: [],
      headFile: null,
      identity: "id-v1",
    });
    const res0 = await syncCleanMainnetStateToSharedLiveState(state0, sharedDir);
    assert.deepEqual(res0, { syncedContinuation: true, headAdvanced: true, headBlock: 100 });
    assert.equal(resolveContinuationHeadBlock(join(sharedDir, "continuation"))?.headBlock, 100);
    assert.equal(existsSync(join(sharedDir, "program-bindings.json")), true);

    const stateFwd = await makeState("s1", {
      baselineFile: "baseline-100.bin",
      baselineDigest: "base-v1",
      baselineBlock: 100,
      deltas: [{ file: "delta-110.bin", block: 110 }],
      headFile: "delta-110.bin",
      identity: "id-v1",
    });
    const res1 = await syncCleanMainnetStateToSharedLiveState(stateFwd, sharedDir);
    assert.deepEqual(res1, { syncedContinuation: true, headAdvanced: true, headBlock: 110 });
    assert.equal(resolveContinuationHeadBlock(join(sharedDir, "continuation"))?.headBlock, 110);
    assert.equal(existsSync(join(sharedDir, "continuation", "delta-110.bin")), true);

    // Backward run must NOT regress shared headBlock (110 stays 110) while still storing missing delta-105.bin.
    const stateBack = await makeState("s2", {
      baselineFile: "baseline-100.bin",
      baselineDigest: "base-v1",
      baselineBlock: 100,
      deltas: [{ file: "delta-105.bin", block: 105 }],
      headFile: "delta-105.bin",
      identity: "id-v1",
    });
    const res2 = await syncCleanMainnetStateToSharedLiveState(stateBack, sharedDir);
    assert.deepEqual(res2, { syncedContinuation: true, headAdvanced: false, headBlock: 110 });
    assert.equal(resolveContinuationHeadBlock(join(sharedDir, "continuation"))?.headBlock, 110);
    assert.equal(existsSync(join(sharedDir, "continuation", "delta-105.bin")), true);

    // Replaced baseline digest switches continuation round and prunes obsolete delta files.
    const stateReplaced = await makeState("s3", {
      baselineFile: "baseline-v2-100.bin",
      baselineDigest: "base-v2",
      baselineBlock: 100,
      deltas: [{ file: "delta-v2-102.bin", block: 102 }],
      headFile: "delta-v2-102.bin",
      identity: "id-v2",
    });
    const res3 = await syncCleanMainnetStateToSharedLiveState(stateReplaced, sharedDir);
    assert.deepEqual(res3, { syncedContinuation: true, headAdvanced: true, headBlock: 102 });
    const headMeta = resolveContinuationHeadBlock(join(sharedDir, "continuation"));
    assert.equal(headMeta?.baselineDigest, "base-v2");
    assert.equal(headMeta?.headBlock, 102);
    assert.equal(existsSync(join(sharedDir, "continuation", "delta-110.bin")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("inspectStaticRouteCoverage admits same-pool different-selector and 2-step self-LP while preserving singleton poolId isolation", async () => {
  const root = await mkdtemp(join(tmpdir(), "same-pool-selector-cov-"));
  const writeSigned = async (dir: string, name: string, value: unknown) => {
    const payload = serialize(value);
    const digest = createHash("sha256").update(payload).digest("hex");
    await writeFile(join(dir, name), Buffer.concat([Buffer.from(digest + "\n"), payload]), { mode: 0o600 });
  };

  try {
    const poolDirect = "0x890f4e345b1daed0367a877a1612f86a1f86985f";
    const metaPool = "0x06cb22615ba53e60d67bf6c341a0fd5e718e1655";
    const fei = "0x956f47f50a910163d8bf957cf5846d573e7f87ca";
    const threeCrv = "0x6c3f90f043a72fa612cbac8115ee7e52bde6e490";
    const vault = "0xba12222222228d8ba445958a75a0704d566bf2c8";
    const poolIdVault = "0x" + "11".repeat(32);

    const makeEdge = (selector: string, poolAddress: string, tokenIn: string, tokenOut: string, poolId: string | null = null) => {
      const poolNamespace = poolId ? "contract-pool-id" : null;
      const base = { chainId: 1 as const, selector, poolAddress, poolNamespace, poolId, tokenIn, tokenInId: null, tokenOut, tokenOutId: null };
      return { candidateInstanceKey: sqlDirectionId(base), ...base };
    };

    const eSwapDirect = makeEdge("0x3df02124", poolDirect, USDC, USDT);
    const eMetaIn = makeEdge("0x0c3e4b54", metaPool, fei, metaPool);
    const eMetaOut = makeEdge("0x1a4d01d2", metaPool, metaPool, threeCrv);
    const eVault = makeEdge("0x52bbbe29", vault, WETH, USDC, poolIdVault);

    const edgesJsonl = [eSwapDirect, eMetaIn, eMetaOut, eVault].map((e) => JSON.stringify(e)).join("\n") + "\n";
    const edgeBuf = Buffer.from(edgesJsonl, "utf8");
    const edgeSha = createHash("sha256").update(edgeBuf).digest("hex");
    const cutoffHash = "0x" + "ab".repeat(32);
    await writeFile(join(root, "edges.jsonl"), edgeBuf);

    const manifestDoc = {
      format: "ready-fixed-edges/v1",
      edgeFile: "edges.jsonl",
      edgeSha256: edgeSha,
      cutoffHash,
      fromBlock: 100,
      toBlock: 105,
      rows: 4,
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifestDoc), "utf8");
    const manifestSha = createHash("sha256").update(manifestBuf).digest("hex");
    await writeFile(join(root, "fixed-edge-manifest.json"), manifestBuf);

    const flashMod = GENERATED_PRODUCTION_FAMILY_ENTRIES.find(
      (e) => e.module.selectorFamilyModule.definition.selector === "0xe0232b42",
    )!.module.selectorFamilyModule.definition as unknown as SelectorNativeFundingDefinition;
    const flashInput = new Interface(["function flashLoan(address,uint256,bytes)"])
      .encodeFunctionData("flashLoan", [WETH, 1_000_000n, "0x"])
      .toLowerCase();
    const binding = fundingBindingsFromCall(flashMod, 1, { target: MORPHO_BLUE, calldata: flashInput })[0]!;
    const offerKey = selectorAssetOfferKey(selectorFundingInstanceKey(binding), { address: binding.asset });

    const fundingDoc = {
      format: "sql-live-funding/v1",
      chainId: 1,
      window: { fromBlock: 100, toBlock: 105, headHash: cutoffHash },
      sourceCoverage: {
        transactions: "1",
        distinctTx: "1",
        firstBlock: 100,
        lastBlock: 105,
        head: cutoffHash,
        activeHashes: 6,
        missingTraces: "0",
      },
      rows: [
        {
          offerKey,
          asset: WETH,
          provider: MORPHO_BLUE,
          selector: "0xe0232b42",
          callback: "0x31f57072",
          block_number: 102,
          block_hash: "0x" + "cc".repeat(32),
          tx_hash: "0x" + "dd".repeat(32),
          transaction_index: 0,
          trace_address: "0",
          callback_path: "0,0",
          input: flashInput,
          observations: 1,
        },
      ],
      failures: [],
    };
    const fundingBuf = Buffer.from(JSON.stringify(fundingDoc), "utf8");
    const fundingSha = createHash("sha256").update(fundingBuf).digest("hex");
    await writeFile(join(root, "funding.json"), fundingBuf);

    const readyPath = join(root, "sql-live-input.json");
    await writeFile(
      readyPath,
      JSON.stringify({
        format: "sql-live-input/v2",
        chainId: 1,
        swaps: {
          manifest: "fixed-edge-manifest.json",
          manifestSha256: manifestSha,
          edgeSha256: edgeSha,
          fromBlock: 100,
          toBlock: 105,
          cutoffHash,
          rows: 4,
        },
        funding: {
          path: "funding.json",
          sha256: fundingSha,
        },
      }),
    );

    const contDir = join(root, "continuation");
    await mkdir(contDir, { recursive: true });
    await writeSigned(contDir, "baseline-100.bin", {
      pricing: {
        pricing: {
          effectiveMids: {
            source: { number: 100 },
            rows: new Map([
              [eSwapDirect.candidateInstanceKey, { status: "quoted" }],
              [eMetaIn.candidateInstanceKey, { status: "quoted" }],
              [eMetaOut.candidateInstanceKey, { status: "quoted" }],
              [eVault.candidateInstanceKey, { status: "quoted" }],
            ]),
          },
        },
      },
    });
    await writeSigned(contDir, "current.bin", {
      version: 2,
      pointer: {
        identity: "id-same-pool",
        baseline: { file: "baseline-100.bin", digest: "d-base", identity: "id-same-pool" },
        head: null,
      },
    });

    // 1. Different selector (both adapted 0xa6417ed6 and unadapted 0xdeadbeef) on poolDirect, plus 2-step self-LP on metaPool
    const resCovered = await inspectStaticRouteCoverage({
      readyInputPath: readyPath,
      continuationDir: contDir,
      flashAsset: WETH,
      legs: [
        { pool: poolDirect, selector: "0xa6417ed6", tokenIn: USDC, tokenOut: USDT },
        { pool: poolDirect, selector: "0xdeadbeef", tokenIn: USDC, tokenOut: USDT },
        { pool: metaPool, selector: "0x3df02124", tokenIn: fei, tokenOut: threeCrv },
      ],
    });
    assert.equal(resCovered.routeVerdict, "ALL_COVERED");
    assert.equal(resCovered.legs[0]?.status, "ADAPTED_QUOTED");
    assert.deepEqual(resCovered.legs[0]?.matchedEdgeIds, [eSwapDirect.candidateInstanceKey]);
    assert.equal(resCovered.legs[1]?.status, "ADAPTED_QUOTED");
    assert.equal(resCovered.legs[2]?.status, "ADAPTED_QUOTED");
    assert.deepEqual(resCovered.legs[2]?.matchedEdgeIds, [eMetaIn.candidateInstanceKey, eMetaOut.candidateInstanceKey]);

    // 2. Singleton pool without matching poolId must NOT conflate across poolId bounds
    const resWrongSingleton = await inspectStaticRouteCoverage({
      readyInputPath: readyPath,
      continuationDir: contDir,
      legs: [
        { pool: vault, selector: "0xdeadbeef", tokenIn: WETH, tokenOut: USDC },
        { pool: vault, poolId: "0x" + "ff".repeat(32), selector: "0xdeadbeef", tokenIn: WETH, tokenOut: USDC },
      ],
    });
    assert.equal(resWrongSingleton.routeVerdict, "GAP_UNADAPTED_SELECTOR");
    assert.equal(resWrongSingleton.legs[0]?.status, "UNADAPTED_SELECTOR");
    assert.equal(resWrongSingleton.legs[1]?.status, "UNADAPTED_SELECTOR");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("inspectStaticRouteCoverage treats clean untouched missing-valuation rows with poolOrigins as ADAPTED_QUOTED while marking dirtyUnfunded as UNQUOTED_MISSING_VALUATION", async () => {
  const root = await mkdtemp(join(tmpdir(), "pool-origins-cov-"));
  const writeSigned = async (dir: string, name: string, value: unknown) => {
    const payload = serialize(value);
    const digest = createHash("sha256").update(payload).digest("hex");
    await writeFile(join(dir, name), Buffer.concat([Buffer.from(digest + "\n"), payload]), { mode: 0o600 });
  };

  try {
    const poolClean = "0x06cb22615ba53e60d67bf6c341a0fd5e718e1655";
    const poolDirty = "0x890f4e345b1daed0367a877a1612f86a1f86985f";
    const fei = "0x956f47f50a910163d8bf957cf5846d573e7f87ca";

    const makeEdge = (selector: string, poolAddress: string, tokenIn: string, tokenOut: string) => {
      const base = { chainId: 1 as const, selector, poolAddress, poolNamespace: null, poolId: null, tokenIn, tokenInId: null, tokenOut, tokenOutId: null };
      return { candidateInstanceKey: sqlDirectionId(base), ...base };
    };

    const eClean = makeEdge("0x0c3e4b54", poolClean, fei, poolClean);
    const eDirty = makeEdge("0x3df02124", poolDirty, USDC, USDT);
    const edgesJsonl = [eClean, eDirty].map((e) => JSON.stringify(e)).join("\n") + "\n";
    const edgeBuf = Buffer.from(edgesJsonl, "utf8");
    const edgeSha = createHash("sha256").update(edgeBuf).digest("hex");
    const cutoffHash = "0x" + "ab".repeat(32);
    await writeFile(join(root, "edges.jsonl"), edgeBuf);

    const manifestBuf = Buffer.from(
      JSON.stringify({
        format: "ready-fixed-edges/v1",
        edgeFile: "edges.jsonl",
        edgeSha256: edgeSha,
        cutoffHash,
        fromBlock: 100,
        toBlock: 105,
        rows: 2,
      }),
      "utf8",
    );
    const manifestSha = createHash("sha256").update(manifestBuf).digest("hex");
    await writeFile(join(root, "fixed-edge-manifest.json"), manifestBuf);

    const flashMod = GENERATED_PRODUCTION_FAMILY_ENTRIES.find(
      (e) => e.module.selectorFamilyModule.definition.selector === "0xe0232b42",
    )!.module.selectorFamilyModule.definition as unknown as SelectorNativeFundingDefinition;
    const flashInput = new Interface(["function flashLoan(address,uint256,bytes)"])
      .encodeFunctionData("flashLoan", [WETH, 1_000_000n, "0x"])
      .toLowerCase();
    const binding = fundingBindingsFromCall(flashMod, 1, { target: MORPHO_BLUE, calldata: flashInput })[0]!;
    const offerKey = selectorAssetOfferKey(selectorFundingInstanceKey(binding), { address: binding.asset });

    const fundingBuf = Buffer.from(
      JSON.stringify({
        format: "sql-live-funding/v1",
        chainId: 1,
        window: { fromBlock: 100, toBlock: 105, headHash: cutoffHash },
        sourceCoverage: {
          transactions: "1",
          distinctTx: "1",
          firstBlock: 100,
          lastBlock: 105,
          head: cutoffHash,
          activeHashes: 6,
          missingTraces: "0",
        },
        rows: [
          {
            offerKey,
            asset: WETH,
            provider: MORPHO_BLUE,
            selector: "0xe0232b42",
            callback: "0x31f57072",
            block_number: 102,
            block_hash: "0x" + "cc".repeat(32),
            tx_hash: "0x" + "dd".repeat(32),
            transaction_index: 0,
            trace_address: "0",
            callback_path: "0,0",
            input: flashInput,
            observations: 1,
          },
        ],
        failures: [],
      }),
      "utf8",
    );
    const fundingSha = createHash("sha256").update(fundingBuf).digest("hex");
    await writeFile(join(root, "funding.json"), fundingBuf);

    const readyPath = join(root, "sql-live-input.json");
    await writeFile(
      readyPath,
      JSON.stringify({
        format: "sql-live-input/v2",
        chainId: 1,
        swaps: {
          manifest: "fixed-edge-manifest.json",
          manifestSha256: manifestSha,
          edgeSha256: edgeSha,
          fromBlock: 100,
          toBlock: 105,
          cutoffHash,
          rows: 2,
        },
        funding: {
          path: "funding.json",
          sha256: fundingSha,
        },
      }),
    );

    const contDir = join(root, "continuation");
    await mkdir(contDir, { recursive: true });
    await writeSigned(contDir, "baseline-100.bin", {
      pricing: {
        lineage: {
          poolOrigins: [[eClean.candidateInstanceKey, { status: "quoted" }, 0]],
        },
        pricing: {
          effectiveMids: {
            source: { number: 100 },
            rows: new Map([
              [eClean.candidateInstanceKey, { status: "missing-valuation" }],
              [eDirty.candidateInstanceKey, { status: "quoted" }],
            ]),
          },
        },
      },
    });
    await writeSigned(contDir, "delta-101.bin", {
      previous: null,
      delta: {
        source: { number: 101 },
        effective: {
          source: { number: 101 },
          removals: [],
          dirtyUnfunded: [eDirty.candidateInstanceKey],
          updates: [
            [eClean.candidateInstanceKey, { status: "missing-valuation" }, undefined],
            [eDirty.candidateInstanceKey, { status: "missing-valuation" }, undefined],
          ],
        },
      },
    });
    await writeSigned(contDir, "current.bin", {
      version: 2,
      pointer: {
        identity: "id-pool-origins",
        baseline: { file: "baseline-100.bin", digest: "d-base", identity: "id-pool-origins" },
        head: { file: "delta-101.bin", digest: "d-101" },
      },
    });

    const cleanRes = await inspectStaticRouteCoverage({
      readyInputPath: readyPath,
      continuationDir: contDir,
      flashAsset: WETH,
      legs: [{ pool: poolClean, selector: "0x0c3e4b54", tokenIn: fei, tokenOut: poolClean }],
    });
    assert.equal(cleanRes.routeVerdict, "ALL_COVERED");
    assert.equal(cleanRes.legs[0]?.status, "ADAPTED_QUOTED");

    const dirtyRes = await inspectStaticRouteCoverage({
      readyInputPath: readyPath,
      continuationDir: contDir,
      flashAsset: WETH,
      legs: [{ pool: poolDirty, selector: "0x3df02124", tokenIn: USDC, tokenOut: USDT }],
    });
    assert.equal(dirtyRes.routeVerdict, "GAP_UNQUOTED_EDGE");
    assert.equal(dirtyRes.legs[0]?.status, "UNQUOTED_MISSING_VALUATION");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parseShadowSubmissionGroups aggregates per-victim waves/targetBlocks, computes max/best/fastest, and honors limit", async () => {
  const root = await mkdtemp(join(tmpdir(), "shadow-parse-test-"));
  try {
    const shadowPath = join(root, "backrun-shadow.jsonl");
    const victimA = "0x" + "aa".repeat(32);
    const victimB = "0x" + "bb".repeat(32);
    const victimC = "0x" + "cc".repeat(32);
    const lines = [
      JSON.stringify({
        mode: "dry-run",
        victimTxHash: "0x" + "AA".repeat(32),
        targetBlock: 200,
        wave: 1,
        amountInWeth: "500000000000000000",
        grossProfitWeth: "1500",
        baseGasCostWei: "100",
        coinbaseBidWei: "800",
        netProfitWei: "600",
        gasUsed: "200000",
        edgeIds: ["e1", "e2"],
        evalMs: 25.4,
      }),
      // Malformed line and blank line should be skipped cleanly
      "",
      "{not-json",
      // Higher bid wave 2 on block 200
      JSON.stringify({
        mode: "live",
        victimTxHash: victimA,
        targetBlock: 200,
        wave: 2,
        amountInWeth: "1000000000000000000",
        grossProfitWeth: "1400",
        baseGasCostWei: "100",
        coinbaseBidWei: "1200",
        netProfitWei: "100",
        gasUsed: "210000",
        edgeIds: ["e1", "e3"],
        evalMs: 12.1,
      }),
      // Dual-block targetBlock+1 for victimA
      JSON.stringify({
        mode: "live",
        victimTxHash: victimA,
        targetBlock: 201,
        wave: 2,
        grossProfitWeth: "1400",
        coinbaseBidWei: "1150",
        netProfitWei: "80",
        gasUsed: "210000",
        edgeIds: ["e1", "e4"],
        evalMs: 14.5,
      }),
      // Victim B at newer block 205 (legacy live row without edgeIds/baseGasCostWei/amountInWeth)
      JSON.stringify({
        mode: "live",
        victimTxHash: victimB,
        targetBlock: 205,
        wave: 1,
        grossProfitWeth: "3000",
        coinbaseBidWei: "2700",
        netProfitWei: "200",
        gasUsed: "180000",
        evalMs: 9.5,
      }),
      // Victim C at older block 190
      JSON.stringify({
        mode: "dry-run",
        victimTxHash: victimC,
        targetBlock: 190,
        wave: 1,
        grossProfitWeth: "500",
        coinbaseBidWei: "400",
        netProfitWei: "50",
        gasUsed: "150000",
        edgeIds: ["e9"],
        evalMs: 30,
      }),
    ];
    await writeFile(shadowPath, lines.join("\n") + "\n", "utf8");

    const all = parseShadowSubmissionGroups(shadowPath);
    assert.equal(all.length, 3);
    assert.equal(all[0]!.victimTxHash, victimB);
    assert.equal(all[1]!.victimTxHash, victimA);
    assert.equal(all[2]!.victimTxHash, victimC);

    const grpA = all[1]!;
    assert.equal(grpA.submissionCount, 3);
    assert.equal(grpA.minTargetBlock, 200);
    assert.equal(grpA.maxTargetBlock, 201);
    assert.equal(grpA.bestBidTargetBlock, 200);
    assert.equal(grpA.bestBidWei, "1200");
    assert.equal(grpA.bestBidGrossWei, "1400");
    assert.equal(grpA.bestBidNetWei, "100");
    assert.equal(grpA.bestBidGasUsed, "210000");
    assert.equal(grpA.bestBidBaseGasCostWei, "100");
    assert.equal(grpA.bestBidAmountInWeth, "1000000000000000000");
    assert.equal(grpA.maxGrossWei, "1500");
    assert.equal(grpA.fastestEvalMs, 12.1);
    assert.deepEqual(grpA.modes, ["dry-run", "live"]);
    assert.deepEqual(grpA.waves, [1, 2]);
    assert.deepEqual(grpA.edgeIds, ["e1", "e2", "e3", "e4"]);

    const grpB = all[0]!;
    assert.deepEqual(grpB.edgeIds, []);
    assert.equal(grpB.bestBidBaseGasCostWei, "0");
    assert.equal(grpB.bestBidAmountInWeth, "0");

    const limited = parseShadowSubmissionGroups(shadowPath, 2);
    assert.equal(limited.length, 2);
    assert.deepEqual(
      limited.map((g) => g.victimTxHash),
      [victimB, victimA],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("classifyShadowLossDimension covers every loss branch in strict priority order", () => {
  const baseShadow = {
    minTargetBlock: 100,
    maxTargetBlock: 100,
    bestBidWei: "3000",
    bestBidGrossWei: "5000",
    bestBidGasUsed: "100",
  };
  const compBase = {
    ethWethGrossWei: "5000",
    priorityFeeCostWei: "1000",
    coinbaseInternalBribeWei: "3000", // compBid = 4000
    gasUsed: "80",
  };

  // a. TARGET_TOO_LATE (even if ourBid >= compBid)
  const late = classifyShadowLossDimension(
    { ...baseShadow, minTargetBlock: 101, maxTargetBlock: 101, bestBidWei: "4500" },
    100,
    5n,
    compBase,
  );
  assert.equal(late.dimension, "TARGET_TOO_LATE");
  assert.equal(late.compBidWei, "4000");

  // b. OUTBID_BUT_NOT_INCLUDED (ourBid >= compBid when minTargetBlock <= victimBlockNumber)
  const outbid = classifyShadowLossDimension(
    { ...baseShadow, bestBidWei: "4000" },
    100,
    5n,
    compBase,
  );
  assert.equal(outbid.dimension, "OUTBID_BUT_NOT_INCLUDED");
  assert.equal(outbid.ourBidWei, "4000");

  // c. BID_SHARE_TOO_LOW (ourMaxAffordableBid = 5000 - 100*5 = 4500 >= compBid = 4000)
  const lowShare = classifyShadowLossDimension(baseShadow, 100, 5n, compBase);
  assert.equal(lowShare.dimension, "BID_SHARE_TOO_LOW");
  assert.equal(lowShare.ourMaxAffordableBidWei, "4500");
  assert.equal(lowShare.ourBaseGasCostWei, "500");

  // d1. ROUTE_OR_SIZING_GAP via ourGross * 100 < compGross * 97
  const routeGapGross = classifyShadowLossDimension(
    { ...baseShadow, bestBidGrossWei: "9600", bestBidWei: "8000" },
    100,
    10n,
    { ethWethGrossWei: "10000", priorityFeeCostWei: "1000", coinbaseInternalBribeWei: "8000", gasUsed: "50" },
  );
  assert.equal(routeGapGross.dimension, "ROUTE_OR_SIZING_GAP");

  // d2. ROUTE_OR_SIZING_GAP via compBid > ourGross (even when ourGross >= 97% compGross)
  const routeGapBid = classifyShadowLossDimension(
    { ...baseShadow, bestBidGrossWei: "9800", bestBidWei: "9000" },
    100,
    1n,
    { ethWethGrossWei: "10000", priorityFeeCostWei: "500", coinbaseInternalBribeWei: "9400", gasUsed: "50" },
  );
  assert.equal(routeGapBid.dimension, "ROUTE_OR_SIZING_GAP");

  // e. GAS_EFFICIENCY_GAP (ourGross >= 97% compGross, compBid <= ourGross, but ourGasCost eats affordable bid)
  const gasGap = classifyShadowLossDimension(
    { ...baseShadow, bestBidGrossWei: "9800", bestBidWei: "8500", bestBidGasUsed: "200" },
    100,
    5n, // ourBaseGasCost = 1000 -> ourMaxAffordableBid = 8800 < compBid 9500 <= ourGross 9800
    { ethWethGrossWei: "10000", priorityFeeCostWei: "500", coinbaseInternalBribeWei: "9000", gasUsed: "50" },
  );
  assert.equal(gasGap.dimension, "GAS_EFFICIENCY_GAP");
  assert.equal(gasGap.ourMaxAffordableBidWei, "8800");
});

test("resolveShadowVictimWinner + selectShadowArbitrageWinner handle unmined/reverted, WE_WON, non-arb skip, and COMPETITOR_WON", async () => {
  const botvm = "0xff09d458a414f624ad2b9d6277e8b5f0acb0d4ab";
  const owner = "0xb8578b6de173c8554ff0390db5a7effa567dda3c";
  const victimHash = "0x" + "10".repeat(32);
  const poolA = "0x1111111111111111111111111111111111111111";
  const poolOther = "0x9999999999999999999999999999999999999999";
  const eoa1 = "0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
  const eoa2 = "0xa2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2";
  const bot2 = "0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";

  // 1. Missing receipt -> VICTIM_UNMINED_OR_REVERTED
  const missingRes = await resolveShadowVictimWinner({
    rpcUrl: "http://unused",
    victimTxHash: victimHash,
    shadowEdgeIds: [],
    botvmAddress: botvm,
    botvmOwner: owner,
    rpcCall: async () => null,
  });
  assert.equal(missingRes.status, "VICTIM_UNMINED_OR_REVERTED");
  assert.equal(selectShadowArbitrageWinner({ stage0: missingRes, triagedCandidates: [] }).outcome, "VICTIM_UNMINED_OR_REVERTED");

  // 2. Reverted victim -> VICTIM_UNMINED_OR_REVERTED
  const revRes = await resolveShadowVictimWinner({
    rpcUrl: "http://unused",
    victimTxHash: victimHash,
    shadowEdgeIds: [],
    botvmAddress: botvm,
    botvmOwner: owner,
    victimReceipt: { blockNumber: "0x64", transactionIndex: "0x0", status: "0x0", logs: [] },
  });
  assert.equal(revRes.status, "VICTIM_UNMINED_OR_REVERTED");
  assert.equal(revRes.reason, "victim_reverted");

  // 3. WE_WON in victimIdx+1..+4 (reverted our tx at +1 ignored, successful our tx at +2 wins)
  const ourTxHash = "0x" + "22".repeat(32);
  const weWonStage0 = await resolveShadowVictimWinner({
    rpcUrl: "http://unused",
    victimTxHash: victimHash,
    shadowEdgeIds: [],
    botvmAddress: botvm,
    botvmOwner: owner,
    rpcCall: async (method) => {
      if (method === "eth_getTransactionReceipt") {
        return { blockNumber: "0x64", transactionIndex: "0x2", status: "0x1", logs: [poolSwapLog(poolA)] };
      }
      if (method === "eth_getBlockByNumber") {
        return {
          number: "0x64",
          parentHash: "0x" + "ef".repeat(32),
          baseFeePerGas: "0x3b9aca00",
          transactions: [
            { hash: "0x" + "01".repeat(32), from: eoa1, to: poolOther },
            { hash: "0x" + "02".repeat(32), from: eoa1, to: poolOther },
            { hash: victimHash, from: eoa1, to: poolA },
            { hash: "0x" + "03".repeat(32), from: owner, to: botvm }, // reverted at idx 3
            { hash: ourTxHash, from: owner, to: botvm }, // succeeded at idx 4
          ],
        };
      }
      if (method === "eth_getBlockReceipts") {
        return [
          { transactionIndex: "0x0", status: "0x1", logs: [] },
          { transactionIndex: "0x1", status: "0x1", logs: [] },
          { transactionIndex: "0x2", status: "0x1", logs: [poolSwapLog(poolA)] },
          { transactionIndex: "0x3", status: "0x0", logs: [] },
          { transactionIndex: "0x4", status: "0x1", logs: [poolSwapLog(poolA)] },
        ];
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  });
  assert.equal(weWonStage0.status, "WE_WON");
  assert.equal(weWonStage0.winnerTxHash, ourTxHash);
  assert.equal(weWonStage0.winnerTxIndex, 4);
  const weWonSel = selectShadowArbitrageWinner({ stage0: weWonStage0, triagedCandidates: [] });
  assert.equal(weWonSel.outcome, "WE_WON");
  assert.equal(weWonSel.winnerTxHash, ourTxHash);

  // 4. Shared-pool candidates: failed tx skipped, 0-log tx skipped, non-arb skipped, EXCLUDED skipped, closed-cycle arb chosen
  const txRetail = "0x" + "31".repeat(32);
  const txSandwich = "0x" + "32".repeat(32);
  const txArbWin = "0x" + "33".repeat(32);
  const candStage0 = await resolveShadowVictimWinner({
    rpcUrl: "http://unused",
    victimTxHash: victimHash,
    shadowEdgeIds: [],
    botvmAddress: botvm,
    botvmOwner: owner,
    rpcCall: async (method) => {
      if (method === "eth_getTransactionReceipt") {
        return {
          blockNumber: "0x65",
          transactionIndex: "0x1",
          status: "0x1",
          logs: [erc20TransferLog(WETH, eoa1, poolA, 1000n), poolSwapLog(poolA)],
        };
      }
      if (method === "eth_getBlockByNumber") {
        return {
          number: "0x65",
          parentHash: "0x" + "de".repeat(32),
          baseFeePerGas: "0x77359400",
          transactions: [
            { hash: "0x" + "00".repeat(32), from: eoa1, to: poolOther },
            { hash: victimHash, from: eoa1, to: poolA },
            { hash: "0x" + "29".repeat(32), from: eoa1, to: poolA }, // idx 2: reverted -> skip
            { hash: "0x" + "30".repeat(32), from: eoa1, to: poolA }, // idx 3: 0 logs -> skip
            { hash: txRetail, from: eoa1, to: poolA }, // idx 4: non-arb touching poolA
            { hash: txArbWin, from: eoa2, to: bot2 }, // idx 5: real arb touching poolA
          ],
        };
      }
      if (method === "eth_getBlockReceipts") {
        return [
          { transactionIndex: "0x0", status: "0x1", logs: [] },
          { transactionIndex: "0x1", status: "0x1", logs: [erc20TransferLog(WETH, eoa1, poolA, 1000n), poolSwapLog(poolA)] },
          { transactionIndex: "0x2", status: "0x0", logs: [poolSwapLog(poolA)] },
          { transactionIndex: "0x3", status: "0x1", logs: [] },
          { transactionIndex: "0x4", status: "0x1", logs: [poolSwapLog(poolA)] },
          { transactionIndex: "0x5", status: "0x1", logs: [poolSwapLog(poolA)] },
        ];
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  });
  assert.equal(candStage0.status, "CANDIDATES");
  assert.equal(candStage0.baseFeePerGas, "2000000000");
  assert.deepEqual(
    candStage0.candidates.map((c) => c.txHash),
    [txRetail, txArbWin],
  );

  const mkTriageRec = (overrides: Partial<CompetitorTriageRecord>): CompetitorTriageRecord => ({
    schema: "competitor-triage/v1",
    txHash: txRetail,
    blockNumber: 101,
    txIndex: 4,
    txFrom: eoa1,
    txTo: poolA,
    strategyKind: "BACKRUN",
    backrunSubkind: "BACKRUN_PRIMARY",
    exclusionReason: null,
    exclusionDetail: null,
    victimTxHash: victimHash,
    victimTxIndex: 1,
    causalMethod: "resource-overlap-critical",
    replayTargetBlock: 101,
    prefixThroughIndex: 3,
    prefixTxIndices: [1],
    prefixMode: "sparse-edge-touch",
    ethWethGrossWei: "10000",
    coinbaseInternalBribeWei: "5000",
    gasUsed: "150000",
    baseFeeCostWei: "300000000000000",
    priorityFeeCostWei: "1000",
    profitMode: "ETH_WETH",
    cycleClosed: true,
    uncapturedCalls: [],
    legs: [],
    coverage: null,
    ...overrides,
  });

  // Only non-arb candidate -> NO_BACKRUNNER_OBSERVED with pool_touched_by_non_arbitrage
  const nonArbOnly = selectShadowArbitrageWinner({
    stage0: candStage0,
    triagedCandidates: [
      mkTriageRec({ txHash: txRetail, cycleClosed: false }),
      mkTriageRec({ txHash: txArbWin, txIndex: 5, txFrom: eoa2, txTo: bot2, strategyKind: "EXCLUDED", cycleClosed: true }),
    ],
  });
  assert.equal(nonArbOnly.outcome, "NO_BACKRUNNER_OBSERVED");
  assert.equal(nonArbOnly.reason, "pool_touched_by_non_arbitrage");

  // Retail skipped, closed-cycle arb chosen
  const compWon = selectShadowArbitrageWinner({
    stage0: candStage0,
    triagedCandidates: [
      mkTriageRec({ txHash: txRetail, cycleClosed: false }),
      mkTriageRec({ txHash: txArbWin, txIndex: 5, txFrom: eoa2, txTo: bot2, strategyKind: "BACKRUN", cycleClosed: true }),
    ],
  });
  assert.equal(compWon.outcome, "COMPETITOR_WON");
  assert.equal(compWon.winnerTxHash, txArbWin);
  assert.equal(compWon.winnerTxIndex, 5);
  assert.equal(compWon.competitorBot, bot2);
  assert.equal(compWon.competitorEoa, eoa2);

  // Also ensure candidate selection tolerates txSandwich when excluded
  const exclStage0 = {
    ...candStage0,
    candidates: [
      { txHash: txSandwich, txIndex: 4, txFrom: eoa1, txTo: bot2, matchedEdgeIds: [poolA] },
      { txHash: txArbWin, txIndex: 5, txFrom: eoa2, txTo: bot2, matchedEdgeIds: [poolA] },
    ],
  };
  const exclSkipped = selectShadowArbitrageWinner({
    stage0: exclStage0,
    triagedCandidates: [
      mkTriageRec({ txHash: txSandwich, strategyKind: "EXCLUDED", cycleClosed: true }),
      mkTriageRec({ txHash: txArbWin, txIndex: 5, txFrom: eoa2, txTo: bot2, strategyKind: "BACKRUN", cycleClosed: true }),
    ],
  });
  assert.equal(exclSkipped.outcome, "COMPETITOR_WON");
  assert.equal(exclSkipped.winnerTxHash, txArbWin);
});

test("classifyReceiptPhysicalPoolEdges classifies direct & extra touch edges, respects UniV4 poolId scoping, blocks unscoped fan-out, and skips WETH", async () => {
  const root = await mkdtemp(join(tmpdir(), "facade-touch-classify-"));
  try {
    const poolDirect = "0x890f4e345b1daed0367a877a1612f86a1f86985f";
    const poolExtra = "0x7777777777777777777777777777777777777777";
    const v4Pid1 = "0x" + "11".repeat(32);
    const v4Pid2 = "0x" + "22".repeat(32);
    const V4_SWAP_TOPIC = "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f";
    const UNKNOWN_TOPIC = "0x" + "de".repeat(32);

    const makeEdge = (selector: string, poolAddress: string, tokenIn: string, tokenOut: string, poolId: string | null = null) => {
      const poolNamespace = poolId ? "contract-pool-id" : null;
      const base = { chainId: 1 as const, selector, poolAddress, poolNamespace, poolId, tokenIn, tokenInId: null, tokenOut, tokenOutId: null };
      return { candidateInstanceKey: sqlDirectionId(base), ...base };
    };

    const eDirect = makeEdge("0x3df02124", poolDirect, USDC, USDT);
    const eV4_1 = makeEdge("0x48c89491", UNIV4_POOL_MANAGER, WETH, USDC, v4Pid1);
    const eV4_2 = makeEdge("0x48c89491", UNIV4_POOL_MANAGER, WETH, USDT, v4Pid2);
    const eWeth = makeEdge("0x2e1a7d4d", WETH, WETH, "0x0000000000000000000000000000000000000000");

    const edgesJsonl = [eDirect, eV4_1, eV4_2, eWeth].map((e) => JSON.stringify(e)).join("\n") + "\n";
    const edgeBuf = Buffer.from(edgesJsonl, "utf8");
    const edgeSha = createHash("sha256").update(edgeBuf).digest("hex");
    const cutoffHash = "0x" + "ab".repeat(32);
    await writeFile(join(root, "edges.jsonl"), edgeBuf);

    const manifestBuf = Buffer.from(
      JSON.stringify({
        format: "ready-fixed-edges/v1",
        edgeFile: "edges.jsonl",
        edgeSha256: edgeSha,
        cutoffHash,
        fromBlock: 100,
        toBlock: 105,
        rows: 4,
      }),
      "utf8",
    );
    const manifestSha = createHash("sha256").update(manifestBuf).digest("hex");
    await writeFile(join(root, "fixed-edge-manifest.json"), manifestBuf);

    const flashMod = GENERATED_PRODUCTION_FAMILY_ENTRIES.find(
      (e) => e.module.selectorFamilyModule.definition.selector === "0xe0232b42",
    )!.module.selectorFamilyModule.definition as unknown as SelectorNativeFundingDefinition;
    const flashInput = new Interface(["function flashLoan(address,uint256,bytes)"])
      .encodeFunctionData("flashLoan", [WETH, 1_000_000n, "0x"])
      .toLowerCase();
    const binding = fundingBindingsFromCall(flashMod, 1, { target: MORPHO_BLUE, calldata: flashInput })[0]!;
    const offerKey = selectorAssetOfferKey(selectorFundingInstanceKey(binding), { address: binding.asset });
    const fundingBuf = Buffer.from(
      JSON.stringify({
        format: "sql-live-funding/v1",
        chainId: 1,
        window: { fromBlock: 100, toBlock: 105, headHash: cutoffHash },
        sourceCoverage: {
          transactions: "1",
          distinctTx: "1",
          firstBlock: 100,
          lastBlock: 105,
          head: cutoffHash,
          activeHashes: 6,
          missingTraces: "0",
        },
        rows: [
          {
            offerKey,
            asset: WETH,
            provider: MORPHO_BLUE,
            selector: "0xe0232b42",
            callback: "0x31f57072",
            block_number: 102,
            block_hash: "0x" + "cc".repeat(32),
            tx_hash: "0x" + "dd".repeat(32),
            transaction_index: 0,
            trace_address: "0",
            callback_path: "0,0",
            input: flashInput,
            observations: 1,
          },
        ],
        failures: [],
      }),
      "utf8",
    );
    const fundingSha = createHash("sha256").update(fundingBuf).digest("hex");
    await writeFile(join(root, "funding.json"), fundingBuf);

    const readyPath = join(root, "sql-live-input.json");
    await writeFile(
      readyPath,
      JSON.stringify({
        format: "sql-live-input/v2",
        chainId: 1,
        swaps: {
          manifest: "fixed-edge-manifest.json",
          manifestSha256: manifestSha,
          edgeSha256: edgeSha,
          fromBlock: 100,
          toBlock: 105,
          cutoffHash,
          rows: 4,
        },
        funding: { path: "funding.json", sha256: fundingSha },
      }),
    );

    // Extra touch binding: log on poolExtra triggers eDirect
    writeTouchBindingsTableAtomic({
      filePath: join(root, "edge-touch-bindings.ndjson.gz"),
      sourceEdgesSha256: edgeSha,
      fromBlock: 100,
      toBlock: 105,
      edges: [eDirect, eV4_1, eV4_2, eWeth],
      touchesByEdgeKey: new Map([
        [
          eDirect.candidateInstanceKey,
          [{ poolAddress: poolExtra, poolId: null, activity: { on: ["log-emitter"], assets: [] } }],
        ],
      ]),
      resourceKeysByEdgeKey: new Map(),
    });

    const source = { number: 105, hash: cutoffHash };

    // 1. Direct pool log hits only eDirect
    const directHits = await classifyReceiptPhysicalPoolEdges({
      readyInputPath: readyPath,
      source,
      logs: [poolSwapLog(poolDirect)],
    });
    assert.deepEqual(directHits, [eDirect.candidateInstanceKey]);

    // 2. Scoped UniV4 Swap log hits ONLY v4Pid1, not v4Pid2
    const v4SwapData = AbiCoder.defaultAbiCoder().encode(
      ["int128", "int128", "uint160", "uint128", "int24", "uint24"],
      [-1000n, 2000n, 1n << 96n, 1_000_000n, 0, 3000],
    );
    const v4Hits = await classifyReceiptPhysicalPoolEdges({
      readyInputPath: readyPath,
      source,
      logs: [{ address: UNIV4_POOL_MANAGER, topics: [V4_SWAP_TOPIC, v4Pid1, padTopicAddr(poolDirect)], data: v4SwapData }],
    });
    assert.deepEqual(v4Hits, [eV4_1.candidateInstanceKey]);

    // 3. Unscoped UniV4 log (unknown topic0) respects fallbackLegIds -> MUST NOT fan out!
    const unscopedV4Hits = await classifyReceiptPhysicalPoolEdges({
      readyInputPath: readyPath,
      source,
      logs: [{ address: UNIV4_POOL_MANAGER, topics: [UNKNOWN_TOPIC], data: "0x" }],
    });
    assert.deepEqual(unscopedV4Hits, []);

    // 4. Extra touch binding hits eDirect when poolExtra emits a log
    const extraHits = await classifyReceiptPhysicalPoolEdges({
      readyInputPath: readyPath,
      source,
      logs: [poolSwapLog(poolExtra)],
    });
    assert.deepEqual(extraHits, [eDirect.candidateInstanceKey]);

    // 5. Canonical WETH wrap/unwrap log is excluded by isNonPriceImpactEdge
    const wethHits = await classifyReceiptPhysicalPoolEdges({
      readyInputPath: readyPath,
      source,
      logs: [{ address: WETH, topics: ["0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65"], data: "0x01" }],
    });
    assert.deepEqual(wethHits, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("replay children retain explicit caps, inherit heap policy only, and fit the available budget", () => {
  const args = ["--import", "tsx", "replay.ts"];
  const budget = 16 * 1024 ** 3;
  const policy = resolveChildNodeArgsWithHeapFloor;
  assert.deepEqual(policy(args, {}, [], budget), ["--max-old-space-size=8192", ...args]);
  assert.deepEqual(policy(args, {}, [], budget / 4), ["--max-old-space-size=3072", ...args]);
  assert.deepEqual(policy(args, {}, ["--inspect", "--max-old-space-size", "12288"], budget),
    ["--max-old-space-size=12288", ...args]);
  assert.deepEqual(policy(args, { NODE_OPTIONS: "--max_old_space_size=2048" }, [], budget), args);
  const smaller = ["--max-old-space-size=1024", ...args];
  assert.deepEqual(policy(smaller, {}, [], budget), smaller);
});

test("replay identity reads code at its anchor and rejects malformed or missing code", async t => {
  const addr = "0x" + "12".repeat(20);
  let result = "0x60AB";
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.method, "eth_getCode");
    assert.deepEqual(body.params, [addr, "0x63"]);
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  });
  const read = () => readReplayExecutorCode("http://127.0.0.1", addr, 99);
  assert.equal(await read(), "0x60ab");
  result = "0x";
  assert.equal(await read(), undefined);
  result = "0xab1";
  await assert.rejects(read, /eth_getCode/);
});

test("liveLaneForRecord uses BACKRUN_ENABLED and parseBackrunReplaySummary tolerates missing/empty waves & diagnostics", () => {
  const baseRec = {
    schema: "competitor-triage/v1",
    txHash: "0x" + "11".repeat(32),
    blockNumber: 100,
    txIndex: 1,
    txFrom: "0x" + "22".repeat(20),
    txTo: "0x" + "33".repeat(20),
    backrunSubkind: "BACKRUN_PRIMARY",
    exclusionReason: null,
    exclusionDetail: null,
    victimTxHash: null,
    victimTxIndex: null,
    causalMethod: "top-of-block",
    replayTargetBlock: 100,
    prefixThroughIndex: null,
    prefixTxIndices: null,
    prefixMode: "none",
    ethWethGrossWei: "0",
    coinbaseInternalBribeWei: "0",
    gasUsed: "0",
    baseFeeCostWei: "0",
    priorityFeeCostWei: "0",
    profitMode: "ETH_WETH",
    cycleClosed: true,
    uncapturedCalls: [],
    legs: [],
    coverage: null,
  } as const;

  assert.equal(liveLaneForRecord({ ...baseRec, strategyKind: "BACKRUN" }), "BACKRUN_ENABLED");
  assert.equal(liveLaneForRecord({ ...baseRec, strategyKind: "BLOCKSCAN" }), "BLOCKSCAN_ENABLED");
  assert.equal(liveLaneForRecord({ ...baseRec, strategyKind: "EXCLUDED" }), "EXCLUDED");

  const victimTxHash = "0x" + "42".repeat(32);
  const primary = { ...baseRec, strategyKind: "BACKRUN", victimTxHash, prefixThroughIndex: 8, prefixTxIndices: [1, 8] } as const;
  assert.equal(liveLaneForRecord(primary, "blockscan"), "BACKRUN_DISABLED");
  assert.equal(liveLaneForRecord(primary, "state-stream"), "BACKRUN_DISABLED");
  assert.equal(liveLaneForRecord(primary, "public-mempool"), "BACKRUN_ENABLED");
  assert.equal(replayGroupKey(primary), "100:backrun:" + victimTxHash);
  assert.deepEqual(stage3ReplayTarget(primary), { targetBlock: 100, anchorBlock: 99,
    backrunVictimTx: victimTxHash, prefixThroughIndex: null, prefixTxIndices: null });
  const sweep = { ...primary, backrunSubkind: "BACKRUN_BUNDLE_SWEEP" } as const;
  assert.equal(replayGroupKey(sweep), "100:s_1_8");
  assert.deepEqual(stage3ReplayTarget(sweep), { targetBlock: 100, anchorBlock: 99,
    backrunVictimTx: null, prefixThroughIndex: 8, prefixTxIndices: [1, 8] });
  assert.equal(stage3ReplayTarget({ ...baseRec, strategyKind: "BLOCKSCAN" }).anchorBlock, 98);

  const noWavesNoDiag = parseBackrunReplaySummary(
    { report: { outcome: "no_impacted_pools" } },
    "/tmp/run-1",
  );
  assert.equal(noWavesNoDiag.outcome, "no_impacted_pools");
  assert.equal(noWavesNoDiag.bestSimGrossWei, "0");
  assert.equal(noWavesNoDiag.bestSubmittedNetEvWei, "0");
  assert.equal(noWavesNoDiag.simPositiveCount, 0);

  const diagOnly = parseBackrunReplaySummary(
    { report: { outcome: "net_profit_below_threshold", diagnostics: { bestGrossWeth: "12345" } }, waves: [] },
    "/tmp/run-2",
  );
  assert.equal(diagOnly.outcome, "net_profit_below_threshold");
  assert.equal(diagOnly.bestCoarseGrossWei, "12345");
  assert.equal(diagOnly.bestSimGrossWei, "0");
  assert.equal(diagOnly.simPositiveCount, 0);
  const finalOnly = parseBackrunReplaySummary({
    report: { outcome: "net_profit_below_threshold", diagnostics: {
      bestCoarseGrossWei: "12345", bestFinalSimGrossWei: "9000", finalSimSuccessCount: 1,
    } },
  }, "/tmp/run-2");
  assert.equal(finalOnly.bestSimGrossWei, "9000");
  assert.equal(finalOnly.simPositiveCount, 1);
  assert.equal(finalOnly.bestSubmittedNetEvWei, "0");

  const withWavesNoChannel = parseBackrunReplaySummary(
    {
      report: { outcome: "profitable_opportunity" },
      waves: [
        { wave: 1, expectedGrossProfitWeth: "5000", expectedNetProfitWei: "300" },
        { wave: 2, expectedGrossProfitWeth: "9000", expectedNetProfitWei: "700" },
      ],
    },
    "/tmp/run-3",
  );
  assert.equal(withWavesNoChannel.outcome, "profitable_opportunity");
  assert.equal(withWavesNoChannel.bestSimGrossWei, "9000");
  assert.equal(withWavesNoChannel.bestProductionNetEvWei, "700");
  assert.equal(withWavesNoChannel.bestSubmittedNetEvWei, "0");
  assert.equal(withWavesNoChannel.submissionStage, "candidate_only");
  assert.equal(withWavesNoChannel.simPositiveCount, 2);

  const withAcceptedBundle = parseBackrunReplaySummary(
    {
      report: { outcome: "profitable_opportunity" },
      waves: [
        { wave: 1, expectedGrossProfitWeth: "5000", expectedNetProfitWei: "300" },
        { wave: 2, expectedGrossProfitWeth: "9000", expectedNetProfitWei: "700" },
      ],
      builderBundles: [{ mode: "dry-run", targetBlock: 100, expectedNetProfitWei: "700" }],
    },
    "/tmp/run-3",
  );
  assert.equal(withAcceptedBundle.bestProductionNetEvWei, "700");
  assert.equal(withAcceptedBundle.bestDryRunAcceptedNetEvWei, "700");
  assert.equal(withAcceptedBundle.bestSubmittedNetEvWei, "700");
  assert.equal(withAcceptedBundle.submissionStage, "dry_run_accepted");
});

test("inspectStaticRouteCoverage promotes unquoted leg via same-pool quoted alternative selector and exempts oracleTouch standby legs from GAP_UNQUOTED_EDGE", async () => {
  const root = await mkdtemp(join(tmpdir(), "oracle-standby-cov-"));
  const writeSigned = async (dir: string, name: string, value: unknown) => {
    const payload = serialize(value);
    const digest = createHash("sha256").update(payload).digest("hex");
    await writeFile(join(dir, name), Buffer.concat([Buffer.from(digest + "\n"), payload]), { mode: 0o600 });
  };
  try {
    const sUsde = "0x9d39a5de30e57443bff2a8307a4256c8797a3497";
    const usde = "0x4c9edd5852cd905f086c759e8383e09bff1e68b3";
    const elZorro = "0x79d282a96a0e965fc50ab25fcda0a569a28ad0aa";
    const makeEdge = (selector: string, poolAddress: string, tokenIn: string, tokenOut: string) => {
      const base = { chainId: 1 as const, selector, poolAddress, poolNamespace: null, poolId: null, tokenIn, tokenInId: null, tokenOut, tokenOutId: null };
      return { candidateInstanceKey: sqlDirectionId(base), ...base };
    };
    const eRedeemDisabled = makeEdge("0xba087652", sUsde, sUsde, usde);
    const eWithdrawQuoted = makeEdge("0xb460af94", sUsde, sUsde, usde);
    const ePropAmmStandby = makeEdge("0x9908fc8b", elZorro, USDC, WETH);
    const edgeBuf = Buffer.from([eRedeemDisabled, eWithdrawQuoted, ePropAmmStandby].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const edgeSha = createHash("sha256").update(edgeBuf).digest("hex");
    const cutoffHash = "0x" + "ee".repeat(32);
    await writeFile(join(root, "edges.jsonl"), edgeBuf);
    const manifestBuf = Buffer.from(
      JSON.stringify({
        format: "ready-fixed-edges/v1",
        edgeFile: "edges.jsonl",
        edgeSha256: edgeSha,
        cutoffHash,
        fromBlock: 100,
        toBlock: 105,
        rows: 3,
      }),
      "utf8",
    );
    const manifestSha = createHash("sha256").update(manifestBuf).digest("hex");
    await writeFile(join(root, "fixed-edge-manifest.json"), manifestBuf);

    const flashMod = GENERATED_PRODUCTION_FAMILY_ENTRIES.find(
      (e) => e.module.selectorFamilyModule.definition.selector === "0xe0232b42",
    )!.module.selectorFamilyModule.definition as unknown as SelectorNativeFundingDefinition;
    const flashInput = new Interface(["function flashLoan(address,uint256,bytes)"])
      .encodeFunctionData("flashLoan", [WETH, 1_000_000n, "0x"])
      .toLowerCase();
    const binding = fundingBindingsFromCall(flashMod, 1, { target: MORPHO_BLUE, calldata: flashInput })[0]!;
    const offerKey = selectorAssetOfferKey(selectorFundingInstanceKey(binding), { address: binding.asset });
    const fundingBuf = Buffer.from(
      JSON.stringify({
        format: "sql-live-funding/v1",
        chainId: 1,
        window: { fromBlock: 100, toBlock: 105, headHash: cutoffHash },
        sourceCoverage: {
          transactions: "1",
          distinctTx: "1",
          firstBlock: 100,
          lastBlock: 105,
          head: cutoffHash,
          activeHashes: 6,
          missingTraces: "0",
        },
        rows: [
          {
            offerKey,
            asset: WETH,
            provider: MORPHO_BLUE,
            selector: "0xe0232b42",
            callback: "0x31f57072",
            block_number: 102,
            block_hash: "0x" + "cc".repeat(32),
            tx_hash: "0x" + "dd".repeat(32),
            transaction_index: 0,
            trace_address: "0",
            callback_path: "0,0",
            input: flashInput,
            observations: 1,
          },
        ],
        failures: [],
      }),
      "utf8",
    );
    const fundingSha = createHash("sha256").update(fundingBuf).digest("hex");
    await writeFile(join(root, "funding.json"), fundingBuf);

    const readyPath = join(root, "sql-live-input.json");
    await writeFile(
      readyPath,
      JSON.stringify({
        format: "sql-live-input/v2",
        chainId: 1,
        swaps: {
          manifest: "fixed-edge-manifest.json",
          manifestSha256: manifestSha,
          edgeSha256: edgeSha,
          fromBlock: 100,
          toBlock: 105,
          cutoffHash,
          rows: 3,
        },
        funding: { path: "funding.json", sha256: fundingSha },
      }),
    );

    const contDir = join(root, "continuation");
    await mkdir(contDir, { recursive: true });
    await writeSigned(contDir, "baseline-100.bin", {
      pricing: {
        lineage: { poolOrigins: [] },
        pricing: {
          effectiveMids: {
            source: { number: 100 },
            rows: new Map([
              [eRedeemDisabled.candidateInstanceKey, { status: "disabled-for-run" }],
              [eWithdrawQuoted.candidateInstanceKey, { status: "quoted" }],
              [ePropAmmStandby.candidateInstanceKey, { status: "missing-valuation" }],
            ]),
          },
        },
      },
    });
    await writeSigned(contDir, "current.bin", {
      version: 2,
      pointer: {
        identity: "id-oracle-standby",
        baseline: { file: "baseline-100.bin", digest: "d-base", identity: "id-oracle-standby" },
        head: null,
      },
    });

    const cov = await inspectStaticRouteCoverage({
      readyInputPath: readyPath,
      continuationDir: contDir,
      flashAsset: WETH,
      legs: [
        { pool: sUsde, selector: "0xba087652", tokenIn: sUsde, tokenOut: usde },
        { pool: elZorro, selector: "0x9908fc8b", tokenIn: USDC, tokenOut: WETH },
      ],
    });
    assert.equal(cov.legs[0]?.status, "ADAPTED_QUOTED");
    assert(cov.legs[0]?.matchedEdgeIds.includes(eWithdrawQuoted.candidateInstanceKey));
    assert.equal(cov.legs[1]?.status, "UNQUOTED_MISSING_VALUATION");
    assert.equal(cov.routeVerdict, "ALL_COVERED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
