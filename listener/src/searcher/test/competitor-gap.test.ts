import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import {
  buildCausalPredecessorClosure,
  classifyCompetitorNonAtomic,
  computeEthWethGrossProfit,
  extractCompetitorProtocolLegs,
  extractUncapturedBotCalls,
  isClosedConversionCycle,
  type MinimalReceiptLike,
  type RawLogLike,
} from "../competitor-triage.js";
import { inspectStaticRouteCoverage } from "../runtime/live-blockscan-runtime.js";
import { isReadyUsableForTx, planMinimalReadyWindows, selectReadyFromPool, type ReadyPoolEntry } from "../competitor-gap-cli.js";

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
});

test("isReadyUsableForTx and selectReadyFromPool enforce unified per-tx [fromBlock, toBlock] containment", () => {
  const pkg50d: ReadyPoolEntry = {
    readyDir: "/ready/50d",
    inputPath: "/ready/50d/sql-live-input.json",
    fromBlock: 26_155_910,
    toBlock: 26_550_668,
  };
  const pkg7200: ReadyPoolEntry = {
    readyDir: "/ready/7200",
    inputPath: "/ready/7200/sql-live-input.json",
    fromBlock: 26_564_873,
    toBlock: 26_572_073,
  };

  // Default mode: txBlock must lie strictly inside [fromBlock, toBlock]
  assert.equal(isReadyUsableForTx(pkg7200, 26_572_073), true);
  assert.equal(isReadyUsableForTx(pkg7200, 26_569_550), true);
  assert.equal(isReadyUsableForTx(pkg7200, 26_564_873), true);
  assert.equal(isReadyUsableForTx(pkg7200, 26_572_074), false);
  assert.equal(isReadyUsableForTx(pkg7200, 26_564_872), false);

  // Pool reuse: rejects tx outside all packages, prefers narrowest covering window
  assert.equal(selectReadyFromPool([pkg50d, pkg7200], 26_575_724), null);
  assert.equal(selectReadyFromPool([pkg50d, pkg7200], 26_570_904)?.readyDir, "/ready/7200");
  assert.equal(selectReadyFromPool([pkg50d, pkg7200], 26_550_000)?.readyDir, "/ready/50d");

  const pkg7200Overlap: ReadyPoolEntry = {
    readyDir: "/ready/7200-overlap",
    inputPath: "/ready/7200-overlap/sql-live-input.json",
    fromBlock: 26_543_000,
    toBlock: 26_550_200,
  };
  assert.equal(
    selectReadyFromPool([pkg50d, pkg7200Overlap], 26_550_000)?.readyDir,
    "/ready/7200-overlap",
  );

  // Optional --strict-cutoff mode requires toBlock <= anchorBlock
  assert.equal(isReadyUsableForTx(pkg7200, 26_572_073, { strictCutoff: true }), false);
  assert.equal(isReadyUsableForTx(pkg7200, 26_572_075, { strictCutoff: true }), true);
});

test("planMinimalReadyWindows enforces exact contiguous [N-7199, N] 7,200-block tiling and shared pool reuse", () => {
  // 1. All 15 txs spanning 26570595..26575724 (5,129 blocks < 7,200) -> 1 exact 7,200-block Ready window!
  const span15 = [
    26_575_724, 26_575_310, 26_574_739, 26_574_722, 26_574_717,
    26_574_655, 26_574_651, 26_573_501, 26_571_779, 26_570_904,
    26_570_903, 26_570_736, 26_570_595, 26_570_904, 26_570_903,
  ];
  const singleWin = planMinimalReadyWindows(span15, [], {
    windowBlocks: 7_200,
    minFromBlock: 26_155_910,
  });
  assert.deepEqual(singleWin, [
    { fromBlock: 26_568_525, toBlock: 26_575_724, coveredTxCount: 15 },
  ]);
  assert.equal(singleWin[0]!.toBlock - singleWin[0]!.fromBlock + 1, 7_200);

  // 2. Partial reuse: when shared pool already covers 26564580..26571779, only the 8 higher blocks need 1 window
  const incrementalWin = planMinimalReadyWindows(
    span15,
    [{ fromBlock: 26_564_580, toBlock: 26_571_779 }],
    { windowBlocks: 7_200, minFromBlock: 26_155_910 },
  );
  assert.deepEqual(incrementalWin, [
    { fromBlock: 26_568_525, toBlock: 26_575_724, coveredTxCount: 8 },
  ]);

  // 3. Multi-window contiguous 10,000-block span -> 2 seamless 7,200-block packages (1..7200 and 7201..14400)
  const span10k = [26_575_724, 26_570_000, 26_565_724];
  const wins10k = planMinimalReadyWindows(span10k, [], {
    windowBlocks: 7_200,
    minFromBlock: 26_155_910,
  });
  assert.deepEqual(wins10k, [
    { fromBlock: 26_568_525, toBlock: 26_575_724, coveredTxCount: 2 },
    { fromBlock: 26_561_325, toBlock: 26_568_524, coveredTxCount: 1 },
  ]);
  assert.equal(wins10k[0]!.fromBlock - 1, wins10k[1]!.toBlock);
  assert.equal(wins10k[1]!.toBlock - wins10k[1]!.fromBlock + 1, 7_200);

  // 4. Wide 30,000-block sparse batch -> aligns to 7,200 grid while skipping 0-tx middle segments
  const sparse30k = [26_575_724, 26_550_000];
  const wins30k = planMinimalReadyWindows(sparse30k, [], {
    windowBlocks: 7_200,
    minFromBlock: 26_155_910,
  });
  assert.deepEqual(wins30k, [
    { fromBlock: 26_568_525, toBlock: 26_575_724, coveredTxCount: 1 },
    { fromBlock: 26_546_925, toBlock: 26_554_124, coveredTxCount: 1 },
  ]);
});
