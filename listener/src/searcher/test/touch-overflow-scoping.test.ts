import assert from "node:assert/strict";
import test from "node:test";
import { Interface } from "ethers";
import {
  PoolLegRefreshIndex,
  observePoolLegRefresh,
  padAssetPoolId,
} from "../pool-leg-refresh.js";
import { buildVerifiedCallTargetIndex } from "../runtime/backrun-victim-runtime.js";
import { buildSqlRuntimeRefreshBindings } from "../sql-edge-live-producer.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import {
  productionLogScopeRegistry,
  productionPoolLogScopes,
} from "../venues/production-pool-log-scopes.js";
import type { SqlExtraPoolTouch } from "../strict-production-runtime-session.js";

const ERC20_IFACE = new Interface([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
]);
const MORPHO_BLUE = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
const MORPHO_ADAPTIVE_CURVE_IRM = "0x870ac11d48b15db9a138cf899d20f13f79ba00bc";
const ETHEREX_V3_FEE_DISTRIBUTOR = "0x27d5eb73e7406675f6b0cbd037490ec3dba935a4";
const ETHEREX_V3_VOTER = "0x382409fad8503fbcdbb27a4211551fa03e884078";
const STAKEDAO_VAULT_MANAGER = "0x93b4b9bd266ffa8af68e39edfa8cfe2a62011ce0";
const BANCOR_V3_NETWORK = "0xe331821bc94187c2649e932810a60204699d45cb";
const AAVE_V3_POOL = "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2";
const UNIV4_PM = "0x000000000004444c5dc75cb358380d2e3de08a90";
const LITE_PSM = "0xf6e72db5454dd049d0788e411b06cfaf16853042";
const SKY_DAI_TO_USDS = "0x3c0f895007ca717aa01c8693e59df1e8c3777feb";
const MAKER_DAI_JOIN = "0x9759a6ac90977b93b58547b4a71c78317f391a28";
const MAKER_VAT = "0x35d1b3f3d7966a1dfe207aa4514c12a259a0492b";
const CLANKER_FEE_LOCKER = "0x0b943b855912214f0a73ca80b73deaccea1ab8da";
const CURVE_GAUGE_CONTROLLER = "0x2f50d538606fa9edd2b11e2446beb18c9d5846bb";
const CURVE_VE_BOOST = "0xd37a6aa3d8460bd2b6536d608103d880695a23cd";
const AAVE_REWARDS = "0x8164cc65827dcfe994ab23944cbc90e0aa80bfcb";
const V4_HOOK_15E5 = "0x15e5e7206c661a1e881f5cd33a94eaf2328fa8cc";
const V4_HOOK_6C24 = "0x6c24d0bcc264ef6a740754a11ca579b9d225e8cc";
const V4_HOOK_C298 = "0xc2988a37d611779ad34b561231ee33603d15a0cc";
const DODO_VRA_GHOST = "0xf411903cbc70a74d22900a5de66a2dda66507255";

const TOKEN_A = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TOKEN_B = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const NATIVE_ETH = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const ALICE = "0x1111111111111111111111111111111111111111";
const BOB = "0x2222222222222222222222222222222222222222";

function mkEdge(input: {
  selector: string;
  poolAddress: string;
  poolId?: string | null;
  tokenIn?: string;
  tokenOut?: string;
}): SqlPriceEdge {
  const base = {
    chainId: 1 as const,
    selector: input.selector,
    poolAddress: input.poolAddress.toLowerCase(),
    poolNamespace: input.poolId ? "contract-pool-id" : null,
    poolId: input.poolId ?? null,
    tokenIn: (input.tokenIn ?? TOKEN_A).toLowerCase(),
    tokenInId: null,
    tokenOut: (input.tokenOut ?? TOKEN_B).toLowerCase(),
    tokenOutId: null,
  };
  return { ...base, candidateInstanceKey: sqlDirectionId(base) };
}

test("Morpho AdaptiveCurveIrm scopes BorrowRateUpdate by marketId, fails closed on unknown topic, and isolates refresh legs", () => {
  const scopes = productionPoolLogScopes();
  const reg = productionLogScopeRegistry();
  assert.equal(reg.knownScopedSingletons.has(MORPHO_ADAPTIVE_CURVE_IRM), true);
  assert.equal(reg.keccakIdSingletons.has(MORPHO_ADAPTIVE_CURVE_IRM), true);
  const marketA = "0x" + "aa".repeat(32);
  const marketB = "0x" + "bb".repeat(32);
  const irmTopic = new Interface([
    "event BorrowRateUpdate(bytes32 indexed id, uint256 avgBorrowRate, uint256 rateAtTarget)",
  ]).getEvent("BorrowRateUpdate")!.topicHash.toLowerCase();

  // BorrowRateUpdate(bytes32 indexed id, uint256 avgBorrowRate, uint256 rateAtTarget)
  assert.deepEqual(
    scopes({ address: MORPHO_ADAPTIVE_CURVE_IRM, topics: [irmTopic, marketA], data: "0x" + "00".repeat(64) }),
    [marketA],
  );
  // Fail closed on unknown topic or missing topics[1] or wrong contract address
  assert.equal(scopes({ address: MORPHO_ADAPTIVE_CURVE_IRM, topics: ["0x" + "ff".repeat(32), marketA], data: "0x" }), null);
  assert.equal(scopes({ address: MORPHO_ADAPTIVE_CURVE_IRM, topics: [irmTopic], data: "0x" }), null);
  assert.equal(scopes({ address: ALICE, topics: [irmTopic, marketA], data: "0x" }), null);

  // End-to-end index isolation: marketA BorrowRateUpdate hits ONLY marketA leg, not marketB
  const idx = new PoolLegRefreshIndex([
    { poolAddress: MORPHO_ADAPTIVE_CURVE_IRM, poolId: marketA, legId: "mA", stateKey: "mA", activity: { on: ["pool-id-event"], assets: [] } },
    { poolAddress: MORPHO_ADAPTIVE_CURVE_IRM, poolId: marketB, legId: "mB", stateKey: "mB", activity: { on: ["pool-id-event"], assets: [] } },
  ]);
  const hit = observePoolLegRefresh(
    idx,
    { kind: "log", address: MORPHO_ADAPTIVE_CURVE_IRM, topics: [irmTopic, marketA], data: "0x" + "00".repeat(64) },
    scopes,
  );
  assert.deepEqual(hit.legIds, ["mA"]);
  assert.deepEqual(hit.fallbackManagers, []);
});

test("Uniswap V4 poolId-scoped & asset-scoped hooks narrow refreshes and suppress fee accrual via family touched.json", () => {
  const scopes = productionPoolLogScopes();
  const reg = productionLogScopeRegistry();
  const poolA = "0x" + "1a".repeat(32);
  const memeTok = "0x4444444444444444444444444444444444444444";

  assert.equal(reg.knownScopedSingletons.has(V4_HOOK_15E5), true);
  assert.equal(reg.knownAssetScopedPools.has(V4_HOOK_C298), true);

  // 0x15e5e720: topics[1] = poolId
  assert.deepEqual(
    scopes({ address: V4_HOOK_15E5, topics: ["0x7edb776720525c439f21754273aa041d1d10d0df5bb888af96f08ce359b373cb", poolA], data: "0x" }),
    [poolA],
  );
  assert.equal(scopes({ address: V4_HOOK_15E5, topics: ["0x" + "99".repeat(32)], data: "0x" }), null);

  // 0x6c24d0bc: word0(data) = poolId on 0x05275af3, [] on 0x175b790d fee accrual, null on unknown
  assert.deepEqual(
    scopes({
      address: V4_HOOK_6C24,
      topics: ["0x05275af3b70c3443abf635099e048f0c9808e8553eb2c8d8ba5ba5e827df2095"],
      data: poolA + "00".repeat(32),
    }),
    [poolA],
  );
  assert.deepEqual(
    scopes({
      address: V4_HOOK_6C24,
      topics: ["0x175b790d44599ca70432cc8d1406504cb3a28fc13ff995c06dde6663412b211a"],
      data: "0x",
    }),
    [],
  );
  assert.equal(scopes({ address: V4_HOOK_6C24, topics: ["0x" + "ee".repeat(32)], data: "0x" }), null);
  assert.equal(scopes.settlementBalanceOnly?.(V4_HOOK_6C24), true);

  // 0xc2988a37: asset-scoped hook reading topics[1] = meme token; invalid zero address -> null
  assert.deepEqual(
    scopes.readAssets?.({
      address: V4_HOOK_C298,
      topics: ["0xe0e765ab26c1caf691c510426951246128b96830e49cc81d8c093fd551abac35", padAssetPoolId(memeTok)],
      data: "0x",
    }),
    [memeTok],
  );
  assert.equal(
    scopes.readAssets?.({
      address: V4_HOOK_C298,
      topics: ["0xe0e765ab26c1caf691c510426951246128b96830e49cc81d8c093fd551abac35", "0x" + "00".repeat(32)],
      data: "0x",
    }),
    null,
  );
  assert.equal(scopes.settlementBalanceOnly?.(V4_HOOK_C298), true);
});

test("Etherex V3, StakeDAO VaultManager, Bancor V3, and multi-asset Aave events decode cleanly and fail closed on bad addresses", () => {
  const scopes = productionPoolLogScopes();
  const reg = productionLogScopeRegistry();
  const pool1 = "0x5555555555555555555555555555555555555555";
  const pool2 = "0x6666666666666666666666666666666666666666";

  assert.equal(reg.addressWordSingletons.has(ETHEREX_V3_FEE_DISTRIBUTOR), true);
  assert.equal(reg.addressWordSingletons.has(STAKEDAO_VAULT_MANAGER), true);
  assert.equal(reg.knownAssetScopedPools.has(BANCOR_V3_NETWORK), true);
  assert.equal(reg.constantRateRails.has(LITE_PSM), true);

  // Etherex FeeDistributor & Voter: topics[1] = padded pool address; Voter veNFT vote = []; non-padded topic -> null
  assert.deepEqual(
    scopes({
      address: ETHEREX_V3_FEE_DISTRIBUTOR,
      topics: ["0x5c73ddc351c7ef1a1d2bbdfe988e7d72c92a8d41570c1803a0fe5ca2318de58d", padAssetPoolId(pool1)],
      data: "0x",
    }),
    [padAssetPoolId(pool1)],
  );
  assert.equal(
    scopes({
      address: ETHEREX_V3_FEE_DISTRIBUTOR,
      topics: ["0x5c73ddc351c7ef1a1d2bbdfe988e7d72c92a8d41570c1803a0fe5ca2318de58d", "0x" + "ff".repeat(32)],
      data: "0x",
    }),
    null,
  );
  assert.deepEqual(
    scopes({
      address: ETHEREX_V3_VOTER,
      topics: ["0x967eb0f3f796dd1b987421dfd51e07249e14d56147fbfd82c2642dda0441d6ec", padAssetPoolId(ALICE)],
      data: "0x",
    }),
    [],
  );
  assert.equal(scopes({ address: ETHEREX_V3_VOTER, topics: ["0x" + "ab".repeat(32)], data: "0x" }), null);

  // StakeDAO VaultManager: topics[1] = padded vault address
  assert.deepEqual(
    scopes({
      address: STAKEDAO_VAULT_MANAGER,
      topics: ["0x1b0be1ed1ab434e3149bf758ffce7336b52dee930bbbc92b27577f579d5e66af", padAssetPoolId(pool2)],
      data: "0x",
    }),
    [padAssetPoolId(pool2)],
  );

  // Bancor V3 Network: multi-asset pair event (topics[1], topics[2]); partial single valid asset still decodes, both zero -> null
  assert.deepEqual(
    scopes.readAssets?.({
      address: BANCOR_V3_NETWORK,
      topics: [
        "0x77f29993cf2c084e726f7e802da0719d6a0ade3e204badc7a3ffd57ecb768c24",
        padAssetPoolId(NATIVE_ETH),
        padAssetPoolId(TOKEN_A),
      ],
      data: "0x" + "00".repeat(160),
    }),
    [NATIVE_ETH, TOKEN_A],
  );
  assert.equal(
    scopes.readAssets?.({
      address: BANCOR_V3_NETWORK,
      topics: [
        "0x77f29993cf2c084e726f7e802da0719d6a0ade3e204badc7a3ffd57ecb768c24",
        "0x" + "00".repeat(32),
        "0x" + "00".repeat(32),
      ],
      data: "0x",
    }),
    null,
  );
  assert.equal(scopes.settlementBalanceOnly?.(BANCOR_V3_NETWORK), true);

  // Multi-asset Aave V3 LiquidationCall requires BOTH valid collateralAsset & debtAsset (allowPartial=false)
  const liqTopic = new Interface([
    "event LiquidationCall(address indexed collateralAsset, address indexed debtAsset, address indexed user, uint256 debtToCover, uint256 liquidatedCollateralAmount, address liquidator, bool receiveAToken)",
  ]).getEvent("LiquidationCall")!.topicHash;
  assert.deepEqual(
    scopes.readAssets?.({
      address: AAVE_V3_POOL,
      topics: [liqTopic, padAssetPoolId(TOKEN_A), padAssetPoolId(TOKEN_B), padAssetPoolId(ALICE)],
      data: "0x",
    }),
    [TOKEN_A, TOKEN_B],
  );
  assert.equal(
    scopes.readAssets?.({
      address: AAVE_V3_POOL,
      topics: [liqTopic, padAssetPoolId(TOKEN_A), "0x" + "00".repeat(32), padAssetPoolId(ALICE)],
      data: "0x",
    }),
    null,
  );
});

test("Non-price external dependencies suppress routine logs & settlement transfers while failing closed on unknown governance events", () => {
  const scopes = productionPoolLogScopes();
  const idx = new PoolLegRefreshIndex([
    { poolAddress: SKY_DAI_TO_USDS, poolId: null, legId: "sky", stateKey: "sky" },
    { poolAddress: MAKER_DAI_JOIN, poolId: null, legId: "daijoin", stateKey: "daijoin" },
    { poolAddress: MAKER_VAT, poolId: null, legId: "vat", stateKey: "vat" },
    { poolAddress: CLANKER_FEE_LOCKER, poolId: null, legId: "clanker", stateKey: "clanker" },
    { poolAddress: CURVE_GAUGE_CONTROLLER, poolId: null, legId: "gauge", stateKey: "gauge" },
    { poolAddress: CURVE_VE_BOOST, poolId: null, legId: "veboost", stateKey: "veboost" },
    { poolAddress: AAVE_REWARDS, poolId: null, legId: "aaverew", stateKey: "aaverew" },
  ]);

  const routineLogs = [
    { address: SKY_DAI_TO_USDS, topics: ["0x0e64978d073561c3dfd4d4e3e4dce066cde2ab246a44f990fabb0a21a4a3bd95"], data: "0x" },
    { address: MAKER_DAI_JOIN, topics: ["0x3b4da69f00000000000000000000000000000000000000000000000000000000"], data: "0x" },
    { address: MAKER_VAT, topics: ["0x7608870300000000000000000000000000000000000000000000000000000000"], data: "0x" },
    { address: CLANKER_FEE_LOCKER, topics: ["0x4e45da441832cf53bdaa69235704fc0575e68210f459ee1562911024b12967d5"], data: "0x" },
    { address: CURVE_GAUGE_CONTROLLER, topics: ["0x45ca9a4c8d0119eb329e580d28fe689e484e1be230da8037ade9547d2d25cc91"], data: "0x" },
    { address: CURVE_VE_BOOST, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", padAssetPoolId(ALICE), padAssetPoolId(BOB)], data: "0x" + "00".repeat(31) + "01" },
    { address: AAVE_REWARDS, topics: [new Interface(["event Accrued(address indexed asset, address indexed reward, address indexed user, uint256 assetIndex, uint256 userIndex, uint256 rewardsAccrued)"]).getEvent("Accrued")!.topicHash], data: "0x" },
  ];
  for (const log of routineLogs) {
    assert.deepEqual(observePoolLegRefresh(idx, { kind: "log", ...log }, scopes).legIds, [], `expected 0 hits for routine log on ${log.address}`);
  }

  // Settlement ERC-20 transfer to/from Sky DaiToUsds must NOT trigger sky leg
  const xferToSky = ERC20_IFACE.encodeEventLog("Transfer", [ALICE, SKY_DAI_TO_USDS, 100n]);
  assert.deepEqual(
    observePoolLegRefresh(idx, { kind: "log", address: TOKEN_A, topics: xferToSky.topics, data: xferToSky.data }, scopes).legIds,
    [],
  );

  // Unknown governance/admin topic on Maker Vat MUST fail closed and trigger refresh!
  assert.deepEqual(
    observePoolLegRefresh(idx, { kind: "log", address: MAKER_VAT, topics: ["0xdeadbeef00000000000000000000000000000000000000000000000000000000"], data: "0x" }, scopes).legIds,
    ["vat"],
  );

  // buildVerifiedCallTargetIndex must NOT broadly admit non-oracle multi-activity extraTouches via retired isOracleEdge
  const propEdge = mkEdge({ selector: "0x9908fc8b", poolAddress: "0x7777777777777777777777777777777777777777" });
  const regularVault = "0x8888888888888888888888888888888888888888";
  const zeroLogOracle = "0x9999999999999999999999999999999999999999";
  const callIdx = buildVerifiedCallTargetIndex({
    sqlEdges: [propEdge],
    touchBindings: {
      quarantinedEdgeKeys: new Set(),
      sqlExtraPoolTouches: new Map([
        [
          propEdge.candidateInstanceKey,
          [
            {
              poolAddress: regularVault,
              poolId: null,
              activity: { on: ["call-target", "log-emitter", "asset-transfer-endpoint"], assets: [] },
            },
            {
              poolAddress: zeroLogOracle,
              poolId: null,
              activity: { on: ["call-target"], assets: [] },
            },
          ],
        ],
      ]),
    } as any,
  });
  assert.equal(callIdx.has(regularVault), false, "multi-activity non-oracle extraTouch must NOT be broadly admitted via isOracleEdge");
  assert.deepEqual(callIdx.get(zeroLogOracle), [propEdge.candidateInstanceKey]);
});

test("Peer-to-peer ERC-20 Transfer, Approval, and TransferShares skip log-emitter while preserving mint/burn/self and asset-transfer-endpoint", () => {
  const scopes = productionPoolLogScopes();
  const shareToken = "0xae7ab96520de3a18e5e111b5eaab095312d7fe84"; // stETH-style rebasing share token
  const dexPool = "0x9999999999999999999999999999999999999999";
  const idx = new PoolLegRefreshIndex([
    { poolAddress: shareToken, poolId: null, legId: "share-rate", stateKey: "share-rate" },
    { poolAddress: dexPool, poolId: null, legId: "dex-pool", stateKey: "dex-pool" },
  ]);

  const p2pXfer = ERC20_IFACE.encodeEventLog("Transfer", [ALICE, BOB, 50n]);
  assert.deepEqual(
    observePoolLegRefresh(idx, { kind: "log", address: shareToken, topics: p2pXfer.topics, data: p2pXfer.data }, scopes).legIds,
    [],
    "peer-to-peer Transfer must not trigger share-token log-emitter",
  );

  const approval = ERC20_IFACE.encodeEventLog("Approval", [ALICE, BOB, 50n]);
  assert.deepEqual(
    observePoolLegRefresh(idx, { kind: "log", address: shareToken, topics: approval.topics, data: approval.data }, scopes).legIds,
    [],
    "Approval must not trigger share-token log-emitter",
  );

  const sharesTopic = "0x9d9c909296d9c674451c0c24f02cb64981eb3b727f99865939192f880a755dcb";
  assert.deepEqual(
    observePoolLegRefresh(idx, { kind: "log", address: shareToken, topics: [sharesTopic, padAssetPoolId(ALICE), padAssetPoolId(BOB)], data: "0x" + "00".repeat(31) + "01" }, scopes).legIds,
    [],
    "peer-to-peer TransferShares must not trigger log-emitter",
  );

  // Transfer into dexPool MUST still hit dex-pool via asset-transfer-endpoint (and NOT share-rate!)
  const xferToDex = ERC20_IFACE.encodeEventLog("Transfer", [ALICE, dexPool, 50n]);
  assert.deepEqual(
    observePoolLegRefresh(idx, { kind: "log", address: shareToken, topics: xferToDex.topics, data: xferToDex.data }, scopes).legIds,
    ["dex-pool"],
  );

  // Mint (from = 0), burn (to = 0), and self-transfer (to = shareToken) MUST still hit share-rate!
  for (const [from, to, label] of [
    [ZERO_ADDR, ALICE, "mint"],
    [ALICE, ZERO_ADDR, "burn"],
    [ALICE, shareToken, "self-transfer"],
  ] as const) {
    const ev = ERC20_IFACE.encodeEventLog("Transfer", [from, to, 50n]);
    assert.deepEqual(
      observePoolLegRefresh(idx, { kind: "log", address: shareToken, topics: ev.topics, data: ev.data }, scopes).legIds,
      ["share-rate"],
      `${label} must still trigger log-emitter`,
    );
  }
});

test("rate-oracle-emitter isolates downstream share-vault extraTouches from routine Deposit/Withdraw/Mint/Burn while waking primary vault legs and yield harvests", () => {
  const scopes = productionPoolLogScopes();
  const sUsds = "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd";
  const aEthUsdc = "0x98c23e9d8f34fefb1b7bd6a91b7ff122f4e16f5c";
  const idx = new PoolLegRefreshIndex([
    // Primary ERC-4626 leg on sUSDS uses normal log-emitter
    { poolAddress: sUsds, poolId: null, legId: "primary-susds", stateKey: "primary-susds", activity: { on: ["log-emitter"], assets: [TOKEN_A, sUsds] } },
    // Downstream MetaPool referencing sUSDS as a share-rate oracle uses rate-oracle-emitter
    { poolAddress: sUsds, poolId: null, legId: "downstream-metapool", stateKey: "downstream-metapool", activity: { on: ["rate-oracle-emitter"], assets: [] } },
    // Downstream vault referencing aEthUSDC as rate-oracle-emitter
    { poolAddress: aEthUsdc, poolId: null, legId: "downstream-aave", stateKey: "downstream-aave", activity: { on: ["rate-oracle-emitter"], assets: [] } },
  ]);

  const erc4626Iface = new Interface([
    "event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)",
    "event Withdraw(address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares)",
  ]);
  const depEv = erc4626Iface.encodeEventLog("Deposit", [ALICE, ALICE, 100n, 95n]);
  const depHit = observePoolLegRefresh(idx, { kind: "log", address: sUsds, topics: depEv.topics, data: depEv.data }, scopes);
  assert.deepEqual(depHit.legIds, ["primary-susds"], "Deposit wakes primary vault leg ONLY, not downstream rate-oracle-emitter");

  const wdEv = erc4626Iface.encodeEventLog("Withdraw", [ALICE, ALICE, ALICE, 100n, 95n]);
  const wdHit = observePoolLegRefresh(idx, { kind: "log", address: sUsds, topics: wdEv.topics, data: wdEv.data }, scopes);
  assert.deepEqual(wdHit.legIds, ["primary-susds"], "Withdraw wakes primary vault leg ONLY, not downstream rate-oracle-emitter");

  const mintTransfer = ERC20_IFACE.encodeEventLog("Transfer", [ZERO_ADDR, ALICE, 95n]);
  const mintHit = observePoolLegRefresh(idx, { kind: "log", address: sUsds, topics: mintTransfer.topics, data: mintTransfer.data }, scopes);
  assert.deepEqual(mintHit.legIds, ["primary-susds"], "Mint Transfer wakes primary vault leg ONLY");

  // Yield harvest / Drip / Rebase (unknown or non-rate-conserving topic) MUST wake BOTH primary AND downstream!
  const yieldHit = observePoolLegRefresh(
    idx,
    { kind: "log", address: sUsds, topics: ["0x" + "de".repeat(32)], data: "0x01" },
    scopes,
  );
  assert.deepEqual(new Set(yieldHit.legIds), new Set(["primary-susds", "downstream-metapool"]));

  // Aave V3 aToken Mint / Burn / BalanceTransfer suppressed for rate-oracle-emitter
  const aaveMint = "0x458f5fa412d0f69b08dd84872b0215675cc67bc1d5b6fd93300a1c3878b86196";
  assert.deepEqual(
    observePoolLegRefresh(idx, { kind: "log", address: aEthUsdc, topics: [aaveMint, padAssetPoolId(ALICE), padAssetPoolId(ALICE)], data: "0x" }, scopes).legIds,
    [],
  );
});

test("Credit domain takes precedence over protocol-converted selectorDefinitionsOverride (no Euler/Comet fallbackManagers) & new singletons decode cleanly", () => {
  const scopes = productionPoolLogScopes();
  // Simulate protocol-acceptance-test passing selectorNativeCreditExecutionDefinition (domain="protocol", directState.poolId=true)
  const eulerVault = "0x797dd80692c3b2dadabce8e30c07fde5307d48a9";
  const colVault = "0x1111111111111111111111111111111111111111";
  const eulerEdge = mkEdge({
    selector: "0x4b3fd148",
    poolAddress: eulerVault,
    poolId: padAssetPoolId(colVault),
    tokenIn: TOKEN_B,
    tokenOut: TOKEN_A,
  });
  const fakeProtocolOverride = new Map([
    [
      "0x4b3fd148",
      {
        domain: "protocol",
        directState: { poolId: true, poolNamespace: "euler-v2-col-vault", on: ["pool-id-event"] },
      } as any,
    ],
  ]);
  const { sqlPoolActivity } = buildSqlRuntimeRefreshBindings({
    edges: [eulerEdge],
    admitCandidateSelectors: true,
    selectorDefinitionsOverride: fakeProtocolOverride,
  });
  const act = sqlPoolActivity.get(eulerEdge.candidateInstanceKey);
  assert.deepEqual(act?.on, ["asset-scoped-pool"], "credit domain must win over protocol-converted override");
  assert.deepEqual(act?.assets, [TOKEN_A]);

  // Verify RedStone multi-feed & Ekubo-122 & UniV3/Metric-OMM per-pool singletons
  const ethFeed = "0x4554480000000000000000000000000000000000000000000000000000000000";
  assert.deepEqual(
    scopes({
      address: "0xd72a6ba4a87ddb33e801b3f1c7750b2d0911fc6c",
      topics: ["0xf36866d965ee70c8632ff558f5cf8d41ee9ca1d0d0bc7700786e57be60747390"],
      data: "0x" + "00".repeat(32) + ethFeed.slice(2) + "00".repeat(32),
    }),
    [ethFeed],
  );
  const anonPoolId = "0xe7fdc3120f80fa6b1c7c547864a993047f6a476dd47b325d8c0d05f3b40219ad";
  assert.deepEqual(
    scopes({
      address: "0xd47f1b1edcfeabb08f6ebd8fc337c27e636c75ba",
      topics: [],
      data: anonPoolId + "00".repeat(28),
    }),
    [anonPoolId],
  );
  // MakerDAO Pot: join/exit/drip (same-block chi checkpoint) -> [], governance file() -> null (wakes!)
  assert.deepEqual(
    scopes({
      address: "0x197e90f9fad81970ba7976f33cbd77088e5d7cf7",
      topics: ["0x049878f300000000000000000000000000000000000000000000000000000000"],
      data: "0x",
    }),
    [],
  );
  assert.deepEqual(
    scopes({
      address: "0x197e90f9fad81970ba7976f33cbd77088e5d7cf7",
      topics: ["0x9f678cca00000000000000000000000000000000000000000000000000000000"],
      data: "0x",
    }),
    [],
  );
  assert.equal(
    scopes({
      address: "0x197e90f9fad81970ba7976f33cbd77088e5d7cf7",
      topics: ["0x29ae811400000000000000000000000000000000000000000000000000000000"], // file(bytes32,uint256)
      data: "0x",
    }),
    null,
  );

  // sUSDS.Drip / MetaMorpho AccrueInterest / rETH.EtherDeposited suppressed on rate-oracle-emitter
  const sUsds = "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd";
  const roIdx = new PoolLegRefreshIndex([
    { poolAddress: sUsds, poolId: null, legId: "ro", stateKey: "ro", activity: { on: ["rate-oracle-emitter"], assets: [] } },
  ]);
  for (const t0 of [
    "0xad1e8a53178522eb68a9d94d862bf30c841f709d2115f743eb6b34528751c79f", // sUSDS Drip
    "0x4dec04e750ca11537cabcd8a9eab06494de08da3735bc8871cd41250e190bc04", // MetaMorpho V2 AccrueInterest
    "0xf66f28b40975dbb933913542c7e6a0f50a1d0f20aa74ea6e0efe65ab616323ec", // MetaMorpho V1.1 AccrueInterest
    "0x15c027cc4fd826d986cad358803439f7326d3aa4ed969ff90dbee4bc150f68e9", // MetaMorpho UpdateLastTotalAssets
    "0xd602b36fb24934aef1bc2a658de029b486fa4c664a6e45de1f48e3fd1be25dd9", // Morpho V2 Deallocate
    "0xef51b4c870b8b0100eae2072e91db01222a303072af3728e58c9d4d2da33127f", // rETH EtherDeposited
  ]) {
    assert.deepEqual(
      observePoolLegRefresh(roIdx, { kind: "log", address: sUsds, topics: [t0], data: "0x" }, scopes).legIds,
      [],
      `rate-conserving/checkpoint topic ${t0} must not wake downstream rate-oracle-emitter`,
    );
  }
});
