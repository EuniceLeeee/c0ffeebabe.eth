import assert from "node:assert/strict";
import test from "node:test";
import { Interface } from "ethers";
import {
  PoolLegRefreshIndex,
  observePoolLegRefresh,
  padAssetPoolId,
} from "../pool-leg-refresh.js";
import { buildSqlRuntimeRefreshBindings } from "../sql-edge-live-producer.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import {
  BANCOR_V3_NETWORK,
  ETHEREX_V3_FEE_DISTRIBUTOR,
  ETHEREX_V3_VOTER,
  MORPHO_ADAPTIVE_CURVE_IRM,
  STAKEDAO_VAULT_MANAGER,
  productionPoolLogScopes,
} from "../venues/production-pool-log-scopes.js";
import type { SqlExtraPoolTouch } from "../strict-production-runtime-session.js";

const ERC20_IFACE = new Interface([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
]);
const MORPHO_BLUE = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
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

test("Morpho AdaptiveCurveIrm scopes BorrowRateUpdate by marketId, fails closed on unknown topic, and upgrades legacy extraTouches", () => {
  const scopes = productionPoolLogScopes();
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
  // Fail closed on unknown topic or missing topics[1]
  assert.equal(scopes({ address: MORPHO_ADAPTIVE_CURVE_IRM, topics: ["0x" + "ff".repeat(32), marketA], data: "0x" }), null);
  assert.equal(scopes({ address: MORPHO_ADAPTIVE_CURVE_IRM, topics: [irmTopic], data: "0x" }), null);

  // Legacy unscoped Morpho IRM touch on a MetaMorpho ERC-4626 edge is upgraded from sibling Morpho Blue poolIds,
  // and trivial small-uint nonExtsloadIds on Morpho Blue are stripped.
  const vault = "0x3333333333333333333333333333333333333333";
  const vaultEdge = mkEdge({ selector: "0x6e553f65", poolAddress: vault });
  const rawExtras = new Map<string, readonly SqlExtraPoolTouch[]>([
    [
      vaultEdge.candidateInstanceKey,
      [
        { poolAddress: MORPHO_BLUE, poolId: marketA },
        { poolAddress: MORPHO_BLUE, poolId: "0x0000000000000000000000000000000000000000000000000000000000000001" },
        { poolAddress: MORPHO_ADAPTIVE_CURVE_IRM, poolId: null },
      ],
    ],
  ]);
  const { finalExtraPoolTouches } = buildSqlRuntimeRefreshBindings({
    edges: [vaultEdge],
    sqlExtraPoolTouches: rawExtras,
  });
  const norm = finalExtraPoolTouches!.get(vaultEdge.candidateInstanceKey)!;
  assert.deepEqual(
    norm.map((t) => [t.poolAddress, t.poolId]),
    [
      [MORPHO_BLUE, marketA],
      [MORPHO_ADAPTIVE_CURVE_IRM, marketA],
    ],
  );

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

test("Uniswap V4 poolId-scoped & asset-scoped hooks narrow refreshes, suppress fee accrual, and upgrade legacy bindings", () => {
  const scopes = productionPoolLogScopes();
  const poolA = "0x" + "1a".repeat(32);
  const poolB = "0x" + "2b".repeat(32);
  const memeTok = "0x4444444444444444444444444444444444444444";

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

  // 0xc2988a37: asset-scoped hook reading topics[1] = meme token
  assert.deepEqual(
    scopes.readAssets?.({
      address: V4_HOOK_C298,
      topics: ["0xe0e765ab26c1caf691c510426951246128b96830e49cc81d8c093fd551abac35", padAssetPoolId(memeTok)],
      data: "0x",
    }),
    [memeTok],
  );
  assert.equal(scopes.settlementBalanceOnly?.(V4_HOOK_C298), true);

  // Legacy upgrade via buildSqlRuntimeRefreshBindings
  const v4Edge1 = mkEdge({ selector: "0x48c89491", poolAddress: UNIV4_PM, poolId: poolA, tokenIn: ZERO_ADDR, tokenOut: memeTok });
  const v4Edge2 = mkEdge({ selector: "0x48c89491", poolAddress: UNIV4_PM, poolId: poolB, tokenIn: ZERO_ADDR, tokenOut: memeTok });
  const rawExtras = new Map<string, readonly SqlExtraPoolTouch[]>([
    [v4Edge1.candidateInstanceKey, [{ poolAddress: V4_HOOK_15E5, poolId: null }]],
    [v4Edge2.candidateInstanceKey, [{ poolAddress: V4_HOOK_C298, poolId: null }]],
  ]);
  const { finalExtraPoolTouches } = buildSqlRuntimeRefreshBindings({
    edges: [v4Edge1, v4Edge2],
    sqlExtraPoolTouches: rawExtras,
  });
  assert.equal(finalExtraPoolTouches!.get(v4Edge1.candidateInstanceKey)![0]!.poolId, poolA);
  const c298Touch = finalExtraPoolTouches!.get(v4Edge2.candidateInstanceKey)![0]!;
  assert.equal(c298Touch.poolId, null);
  assert.deepEqual(c298Touch.activity?.on, ["asset-scoped-pool"]);
  assert.deepEqual(c298Touch.activity?.assets, [memeTok]);
});

test("Etherex V3, StakeDAO VaultManager, and Bancor V3 scope singletons and upgrade legacy bindings", () => {
  const scopes = productionPoolLogScopes();
  const pool1 = "0x5555555555555555555555555555555555555555";
  const pool2 = "0x6666666666666666666666666666666666666666";

  // Etherex FeeDistributor & Voter: topics[1] = padded pool address; Voter veNFT vote = []
  assert.deepEqual(
    scopes({
      address: ETHEREX_V3_FEE_DISTRIBUTOR,
      topics: ["0x5c73ddc351c7ef1a1d2bbdfe988e7d72c92a8d41570c1803a0fe5ca2318de58d", padAssetPoolId(pool1)],
      data: "0x",
    }),
    [padAssetPoolId(pool1)],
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

  // Bancor V3 Network: TokensTraded topics[1]=sourceToken, topics[2]=targetToken; settlementBalanceOnly = true
  const bancorTrade = {
    address: BANCOR_V3_NETWORK,
    topics: [
      "0x77f29993cf2c084e726f7e802da0719d6a0ade3e204badc7a3ffd57ecb768c24",
      padAssetPoolId(NATIVE_ETH),
      padAssetPoolId(TOKEN_A),
    ],
    data: "0x" + "00".repeat(160),
  };
  assert.deepEqual(
    scopes.readAssets?.(bancorTrade),
    [NATIVE_ETH, TOKEN_A],
  );
  assert.equal(scopes.settlementBalanceOnly?.(BANCOR_V3_NETWORK), true);

  // Legacy upgrade: Etherex/StakeDAO -> padAssetPoolId(edge.poolAddress), Bancor V3 -> asset-scoped with 0x0 -> 0xeeee
  const etherexEdge = mkEdge({ selector: "0x128acb08", poolAddress: pool1 });
  const bancorEdge = mkEdge({ selector: "0xb77d239b", poolAddress: pool2, poolId: "0x" + "77".repeat(32), tokenIn: ZERO_ADDR, tokenOut: TOKEN_A });
  const { finalExtraPoolTouches } = buildSqlRuntimeRefreshBindings({
    edges: [etherexEdge, bancorEdge],
    sqlExtraPoolTouches: new Map([
      [etherexEdge.candidateInstanceKey, [{ poolAddress: ETHEREX_V3_VOTER, poolId: null }]],
      [bancorEdge.candidateInstanceKey, [{ poolAddress: BANCOR_V3_NETWORK, poolId: null }]],
    ]),
  });
  assert.equal(finalExtraPoolTouches!.get(etherexEdge.candidateInstanceKey)![0]!.poolId, padAssetPoolId(pool1));
  const bTouch = finalExtraPoolTouches!.get(bancorEdge.candidateInstanceKey)![0]!;
  assert.deepEqual(bTouch.activity?.on, ["asset-scoped-pool"]);
  assert.deepEqual(new Set(bTouch.activity?.assets), new Set([NATIVE_ETH, TOKEN_A]));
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

  // Maker LitePSM is dropped as extraTouch on non-primary edges, and DODO V2 drops legacy VRA leafWrite ghost
  const vaultEdge = mkEdge({ selector: "0x6e553f65", poolAddress: "0x7777777777777777777777777777777777777777" });
  const dodoEdge = mkEdge({ selector: "0xdd93f59a", poolAddress: "0x8888888888888888888888888888888888888888" });
  const { finalExtraPoolTouches } = buildSqlRuntimeRefreshBindings({
    edges: [vaultEdge, dodoEdge],
    sqlExtraPoolTouches: new Map([
      [vaultEdge.candidateInstanceKey, [{ poolAddress: LITE_PSM, poolId: null }]],
      [dodoEdge.candidateInstanceKey, [{ poolAddress: DODO_VRA_GHOST, poolId: null }]],
    ]),
  });
  assert.equal(finalExtraPoolTouches?.get(vaultEdge.candidateInstanceKey), undefined);
  assert.equal(finalExtraPoolTouches?.get(dodoEdge.candidateInstanceKey), undefined);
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
