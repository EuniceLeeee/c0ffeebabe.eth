import { EventFragment, getAddress } from "ethers";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import type { PoolLogScopes } from "../pool-leg-refresh.js";
import { createSqlEdgePriceLogScopes } from "./sql-edge-price-log-scopes.js";
import type { SelectorNativeExecutionDefinition } from "./selector-native-definition.js";

const MORPHO_BLUE_SINGLETON = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
export const MORPHO_ADAPTIVE_CURVE_IRM = "0x870ac11d48b15db9a138cf899d20f13f79ba00bc";
const FLUID_LIQUIDITY = "0x52aa899454998be5b000ad077a46bbe360f4e497";
const UNISWAP_V4_POOL_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";
const BALANCER_V2_VAULT = "0xba12222222228d8ba445958a75a0704d566bf2c8";
export const EKUBO_CORE_V3 = "0x00000000000014aa86c5d3c41765bb24e11bd701";
export const EKUBO_CORE_V2 = "0xe0e0e08a6a4b9dc7bd67bcb7aade5cf48157d444";
const EKUBO_CORE_ADDRESSES = new Set([EKUBO_CORE_V3, EKUBO_CORE_V2]);

export const BALANCER_V3_VAULT_ADDRESSES: ReadonlySet<string> = new Set([
  "0xba1333333333a1ba1108e8412f11850a5c319ba9",
  "0xff00009c1a83ec25434522ef355b99e9a70000ff",
  "0x955244edc797a1c1b04134b600f819ac23c76081",
  "0x975435d633df71340d44df31563911d26592fad4",
]);

/** Shared Uniswap V4 Hook contracts whose events carry a per-pool `bytes32 poolId`. */
export const UNISWAP_V4_POOL_ID_SCOPED_HOOK_ADDRESSES: ReadonlySet<string> = new Set([
  "0x15e5e7206c661a1e881f5cd33a94eaf2328fa8cc", // Shared V4 Hook (topics[1]=poolId)
  "0x6c24d0bcc264ef6a740754a11ca579b9d225e8cc", // Shared V4 Hook (data word[0]=poolId)
  "0xf6ce7756e6813f259a2b2bcb746f8cf0042fe0cc", // Shared V4 Hook (topics[1]=poolId)
  "0xafed2c6e0d906520ca17143a8918ce6d54b128cc", // Shared V4 Hook (topics[1]=poolId)
  "0x35fe236ea82f7cf525c9719d7df8f49f94d720cc", // Shared V4 Hook (topics[1]=poolId)
  "0x27b1c29cbc86398b9f2bdb7401bbd0798b1a68cc", // Shared V4 Hook (topics[1]=poolId)
  "0x000022ec4ebd6b12294396e852e4c3876b253cc0", // Shared V4 Hook/Oracle (topics[1]=poolId)
]);

/** Shared Uniswap V4 Hook contracts whose events carry a per-token `address indexed token` in `topics[1]`. */
export const UNISWAP_V4_ASSET_SCOPED_HOOK_ADDRESSES: ReadonlySet<string> = new Set([
  "0xc2988a37d611779ad34b561231ee33603d15a0cc",
  "0x0d62529346ac2c61f5c0582210d01214687bc0cc",
  "0xb8d9477eb6ef5f0df5219cf0c8130dd7e520e0cc",
]);

export const ETHEREX_V3_FEE_DISTRIBUTOR = "0x27d5eb73e7406675f6b0cbd037490ec3dba935a4";
export const ETHEREX_V3_VOTER = "0x382409fad8503fbcdbb27a4211551fa03e884078";
export const ETHEREX_V3_POOL_SCOPED_CONTRACTS: ReadonlySet<string> = new Set([
  ETHEREX_V3_FEE_DISTRIBUTOR,
  ETHEREX_V3_VOTER,
]);

export const STAKEDAO_VAULT_MANAGER = "0x93b4b9bd266ffa8af68e39edfa8cfe2a62011ce0";

/** Shared controllers keyed by `padAssetPoolId(poolOrVaultAddress)` in `topics[1]`. */
export const PER_POOL_ADDRESS_SCOPED_SINGLETON_ADDRESSES: ReadonlySet<string> = new Set([
  ...ETHEREX_V3_POOL_SCOPED_CONTRACTS,
  STAKEDAO_VAULT_MANAGER,
]);

export const BANCOR_V3_NETWORK = "0xe331821bc94187c2649e932810a60204699d45cb";

/**
 * Constant 1:1 zero-fee settlement rails (`tin == 0 && tout == 0`) that remain tracked
 * when they ARE the primary pool (`selfAddr === addr`), but never alter the exchange rate
 * of downstream vaults/pools that reference them as an `extraTouch`.
 */
export const EXTRA_TOUCH_CONSTANT_RATE_RAIL_ADDRESSES: ReadonlySet<string> = new Set([
  "0xf6e72db5454dd049d0788e411b06cfaf16853042", // MakerDAO LitePSM-USDC-A (tin=0, tout=0)
]);

/**
 * External reward/boost/checkpoint/1:1-ledger singletons whose verified routine events
 * never alter swap or ERC-4626 conversion prices. Unknown governance/admin topics remain
 * fail-closed (`null`).
 */
export const NON_PRICE_EXTERNAL_DEPENDENCY_ADDRESSES: ReadonlySet<string> = new Set([
  "0x0b943b855912214f0a73ca80b73deaccea1ab8da", // ClankerFeeLocker
  "0x3c0f895007ca717aa01c8693e59df1e8c3777feb", // Sky DaiToUsds internal 1:1 converter
  "0x9759a6ac90977b93b58547b4a71c78317f391a28", // MakerDAO DaiJoin (1:1 DAI <-> Vat)
  "0x35d1b3f3d7966a1dfe207aa4514c12a259a0492b", // MakerDAO Vat (internal DAI ledger / CDP)
  "0xd061d61a4d941c39e5453435b6345dc261c2fce0", // Curve Minter (CRV emission)
  "0x2f50d538606fa9edd2b11e2446beb18c9d5846bb", // Curve GaugeController
  "0xd37a6aa3d8460bd2b6536d608103d880695a23cd", // Curve veBoost
  "0xe5d6d047df95c6627326465cb27b64a8b77a8b91", // StakeDAO/Curve Boost Checkpoint
  "0x8164cc65827dcfe994ab23944cbc90e0aa80bfcb", // Aave V3 RewardsController
]);

export const KNOWN_SCOPED_SINGLETON_ADDRESSES: ReadonlySet<string> = new Set([
  UNISWAP_V4_POOL_MANAGER,
  BALANCER_V2_VAULT,
  EKUBO_CORE_V3,
  EKUBO_CORE_V2,
  MORPHO_BLUE_SINGLETON,
  MORPHO_ADAPTIVE_CURVE_IRM,
  FLUID_LIQUIDITY,
  ...BALANCER_V3_VAULT_ADDRESSES,
  ...UNISWAP_V4_POOL_ID_SCOPED_HOOK_ADDRESSES,
  ...PER_POOL_ADDRESS_SCOPED_SINGLETON_ADDRESSES,
]);

export const KNOWN_ASSET_SCOPED_POOL_ADDRESSES: ReadonlySet<string> = new Set([
  "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2", // Aave V3 Core Pool
  "0xc13e21b648a5ee794902342038ff3adab66be987", // SparkLend Pool
  "0x4e033931ad43597d96d6bcc25c280717730b58b1", // Aave V3 Lido Pool
  "0x23878914efe38d27c4d67ab83ed1b93a74d4086a", // Aave V3 EtherFi Pool
  "0x398ec7346dcd622edc5ae82352f02be94c62d119", // Aave V1 LendingPool
  "0x3dfd23a6c5e8bbcfc9581d2e864a68feb6a076d3", // Aave V1 LendingPoolCore
  "0xc3d688b66703497daa19211eedff47f25384cdc3", // Compound V3 cUSDCv3
  "0xa17581a9e3356d9a858b789d68b4d866e593ae94", // Compound V3 cWETHv3
  "0x3d0bb1ccab520a66e607822fc55bc921738fafe3", // Compound V3 cUSDTv3
  "0x207158a267cbd2598bb3d611d8cbdee2709f2f8c", // Compound V3 cUSDSv3
  BANCOR_V3_NETWORK,
  ...UNISWAP_V4_ASSET_SCOPED_HOOK_ADDRESSES,
]);

const STATELESS_FORWARDING_ROUTER_ADDRESSES: ReadonlySet<string> = new Set([
  "0x45312ea0eff7e09c83cbe249fa1d7598c4c8cd4e", // Curve Router v1.1
]);

const topicOf = (sig: string) => EventFragment.from(sig).topicHash.toLowerCase();
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const HEX_232_RE = /^0x[0-9a-f]{232}$/i;

const EKUBO_WORD0_POOL_ID_TOPICS = new Set([
  topicOf("event PoolInitialized(bytes32 poolId,(address token0,address token1,bytes32 config) poolKey,int32 tick,uint96 sqrtRatio)"),
  topicOf("event FeesAccumulated(bytes32 poolId,uint128 amount0,uint128 amount1)"),
  topicOf("event PositionFeesCollected(bytes32 poolId,(bytes32 salt,address owner,(int32 lower,int32 upper) bounds) positionKey,uint128 amount0,uint128 amount1)"),
  topicOf("event PositionFeesCollected(bytes32 poolId,bytes32 positionId,uint128 amount0,uint128 amount1)"),
  topicOf("event ProtocolFeesPaid(bytes32 poolId,uint128 amount0,uint128 amount1)"),
]);
const EKUBO_WORD1_POOL_ID_TOPICS = new Set([
  topicOf("event PositionUpdated(address locker,bytes32 poolId,bytes32 positionId,int128 liquidityDelta,bytes32 balanceUpdate,bytes32 stateAfter)"),
  topicOf("event PositionUpdated(address locker,bytes32 poolId,(bytes32 salt,address owner,(int32 lower,int32 upper) bounds) params,int128 liquidityDelta,bytes32 balanceUpdate)"),
  topicOf("event PositionUpdated(address locker,bytes32 poolId,(bytes32 salt,(int32 lower,int32 upper) bounds) params,int128 liquidityDelta,bytes32 balanceUpdate)"),
  // Ekubo Core v2 PositionUpdated observed live on 0xe0e0e08a6a4b9dc7bd67bcb7aade5cf48157d444 (word[0]=locker, word[1]=poolId).
  "0xa2d4008be4187c63684f323788e131e1370dbc2205499befe2834005a00c792c",
  // Ekubo Core v3 PositionUpdated observed live on 0x00000000000014aa86c5d3c41765bb24e11bd701 (word[0]=locker, word[1]=poolId).
  "0xd76ec32fbc3f07c70828b4f94343ee73279d0e8d4d2f28b018a4e67f37497753",
]);
const EKUBO_TOPIC1_POOL_ID_TOPICS = new Set([
  topicOf("event PoolInitialized(bytes32 indexed poolId,address token0,address token1,bytes32 config)"),
]);
const EKUBO_NON_PRICE_TOPICS = new Set([
  topicOf("event SavedBalance(address owner,address token,bytes32 salt,int128 delta)"),
  topicOf("event FeesWithdrawn(address recipient,address token,uint128 amount)"),
  topicOf("event ProtocolFeesWithdrawn(address recipient,address token,uint128 amount)"),
  topicOf("event ExtensionRegistered(address extension)"),
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
]);

/**
 * Decode Ekubo Core v2/v3 pool-scoped events into `[bytes32 poolId]`, returning
 * `[]` for positively identified non-price Core events and `null` otherwise.
 * Handles Ekubo's anonymous 116-byte packed `Swapped` log (`topics.length === 0`,
 * `data[2..42]=locker`, `data[42..106]=poolId`).
 */
export function decodeEkuboCorePoolIds(log: {
  address: string;
  topics: readonly string[];
  data: string;
}): readonly string[] | null {
  const addr = typeof log?.address === "string" ? log.address.toLowerCase() : "";
  if (!EKUBO_CORE_ADDRESSES.has(addr)) return null;
  if (!Array.isArray(log.topics) || typeof log.data !== "string") return null;
  if (log.topics.length === 0) {
    if (log.data.length === 234 && HEX_232_RE.test(log.data)) {
      return [`0x${log.data.slice(42, 106).toLowerCase()}`];
    }
    return null;
  }
  const t0 = log.topics[0]?.toLowerCase();
  if (!t0) return null;
  if (EKUBO_NON_PRICE_TOPICS.has(t0)) return [];
  if (EKUBO_TOPIC1_POOL_ID_TOPICS.has(t0)) {
    const id = log.topics[1];
    return typeof id === "string" && /^0x[0-9a-f]{64}$/i.test(id) ? [id.toLowerCase()] : null;
  }
  if (EKUBO_WORD0_POOL_ID_TOPICS.has(t0)) {
    if (log.data.length >= 66 && log.data.startsWith("0x")) {
      const w0 = log.data.slice(2, 66);
      if (HEX_64_RE.test(w0)) return [`0x${w0.toLowerCase()}`];
    }
    return null;
  }
  if (EKUBO_WORD1_POOL_ID_TOPICS.has(t0)) {
    if (log.data.length >= 130 && log.data.startsWith("0x")) {
      const w1 = log.data.slice(66, 130);
      if (HEX_64_RE.test(w1)) return [`0x${w1.toLowerCase()}`];
    }
    return null;
  }
  return null;
}

export function withEkuboCorePoolLogScopes(base: PoolLogScopes): PoolLogScopes {
  const read = (log: { address: string; topics: readonly string[]; data: string }): readonly string[] | null => {
    const addr = typeof log?.address === "string" ? log.address.toLowerCase() : "";
    if (EKUBO_CORE_ADDRESSES.has(addr)) {
      return decodeEkuboCorePoolIds(log);
    }
    return base(log);
  };
  return Object.assign(read, {
    settlementBalanceOnly: (owner: string) => {
      if (EKUBO_CORE_ADDRESSES.has(owner.toLowerCase())) return true;
      return base.settlementBalanceOnly?.(owner) === true;
    },
    ...(base.readAssets ? { readAssets: base.readAssets } : {}),
  });
}

const BALANCER_V3_TOPIC1_POOL_TOPICS = new Set([
  topicOf("event Swap(address indexed pool, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, uint256 swapFeePercentage, uint256 swapFeeAmount)"),
  topicOf("event LiquidityAdded(address indexed pool, address indexed liquidityProvider, uint8 indexed kind, uint256 totalSupply, uint256[] amountsAddedRaw, uint256[] swapFeeAmountsRaw)"),
  topicOf("event LiquidityRemoved(address indexed pool, address indexed liquidityProvider, uint8 indexed kind, uint256 totalSupply, uint256[] amountsRemovedRaw, uint256[] swapFeeAmountsRaw)"),
  topicOf("event PoolInitialized(address indexed pool)"),
  topicOf("event PoolPausedStateChanged(address indexed pool, bool paused)"),
  topicOf("event PoolRecoveryModeStateChanged(address indexed pool, bool recoveryMode)"),
  topicOf("event SwapFeePercentageChanged(address indexed pool, uint256 swapFeePercentage)"),
  topicOf("event AggregateSwapFeePercentageChanged(address indexed pool, uint256 aggregateSwapFeePercentage)"),
  topicOf("event AggregateYieldFeePercentageChanged(address indexed pool, uint256 aggregateYieldFeePercentage)"),
  topicOf("event VaultAuxiliary(address indexed pool, bytes32 indexed label, bytes auxData)"),
  // Live Balancer V3 PoolRegistered topic0 observed across Balancer V3 Vaults (`topics[1] = padded pool address`).
  "0xbc1561eeab9f40962e2fb827a7ff9c7cdb47a9d7c84caeefa4ed90e043842dad",
]);

const BALANCER_V3_NON_PRICE_TOPICS = new Set([
  // VaultExtension BPT ledger Transfer(pool, from, to, value) & Approval(pool, owner, spender, value)
  "0xd1398bee19313d6bf672ccb116e51f4a1a947e91c757907f51fbb5b5e56c698f",
  "0xa0175360a15bca328baf7ea85c7b784d58b222a50d0ce760b10dba336d226a61",
  topicOf("event VaultBuffersInvested(address indexed wrappedToken, uint256 amountUnderlying, uint256 amountWrapped)"),
  topicOf("event LiquidityAddedToBuffer(address indexed wrappedToken, uint256 amountUnderlying, uint256 amountWrapped, bytes32 bufferBalances)"),
  topicOf("event LiquidityRemovedFromBuffer(address indexed wrappedToken, uint256 amountUnderlying, uint256 amountWrapped, bytes32 bufferBalances)"),
  topicOf("event Wrap(address indexed wrappedToken, uint256 depositedUnderlying, uint256 mintedShares, bytes32 bufferBalances)"),
  topicOf("event Unwrap(address indexed wrappedToken, uint256 burnedShares, uint256 withdrawnUnderlying, bytes32 bufferBalances)"),
  topicOf("event BufferSharesMinted(address indexed wrappedToken, address indexed to, uint256 issuedShares)"),
  topicOf("event BufferSharesBurned(address indexed wrappedToken, address indexed from, uint256 burnedShares)"),
]);

const BALANCER_V2_TOPIC1_POOL_TOPICS = new Set([
  topicOf("event PoolRegistered(bytes32 indexed poolId, address indexed poolAddress, uint8 specialization)"),
  topicOf("event TokensRegistered(bytes32 indexed poolId, address[] tokens, address[] assetManagers)"),
]);

const BALANCER_V2_NON_PRICE_TOPICS = new Set([
  topicOf("event FlashLoan(address indexed recipient, address indexed token, uint256 amount, uint256 feeAmount)"),
  topicOf("event RelayerApprovalChanged(address indexed relayer, address indexed sender, bool approved)"),
  topicOf("event ExternalBalanceTransfer(address indexed token, address indexed sender, address recipient, uint256 amount)"),
]);

const UNISWAP_V4_NON_PRICE_TOPICS = new Set([
  topicOf("event OperatorSet(address indexed owner, address indexed operator, bool approved)"),
  topicOf("event Approval(address indexed owner, address indexed spender, uint256 indexed id, uint256 amount)"),
]);

const V4_HOOK_TOPIC1_POOL_ID_TOPICS_BY_ADDR: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "0x15e5e7206c661a1e881f5cd33a94eaf2328fa8cc",
    new Set([
      "0x7edb776720525c439f21754273aa041d1d10d0df5bb888af96f08ce359b373cb",
      "0xfe5434a08a0415902e845f2c03b3e3d013b05dcc19086ff62edf3acc89c5989a",
    ]),
  ],
  [
    "0xf6ce7756e6813f259a2b2bcb746f8cf0042fe0cc",
    new Set([
      "0x56feb2e28dd161b471686628bbbdeb100a2c997b8d09b4a392af8c487f8ca815",
      "0xc594e37f31b7c4d03133d308d0485ce474a75ea86bcdbc9c93cbc93424ac70a5",
    ]),
  ],
  [
    "0xafed2c6e0d906520ca17143a8918ce6d54b128cc",
    new Set(["0xa63851895866e73313fe3ef2a75ab8033662af2a14c01fbdbd58f1aed74147c5"]),
  ],
  [
    "0x35fe236ea82f7cf525c9719d7df8f49f94d720cc",
    new Set([
      "0x444083dce778da1269b63671912c00569a2a58fa85827911902301f91793ffd7",
      "0xcad2240a6a0fe98d7dc71ceeae7ade75e73f32b8f370c1ac40a861bc081381bc",
      "0xd026dbe4b9f7e715beacf43331fdf66a046da6b1107bb9d374b92d95d095e55f",
    ]),
  ],
  [
    "0x27b1c29cbc86398b9f2bdb7401bbd0798b1a68cc",
    new Set(["0xdb9dc65833abac013ea20eb27e2e35e6d25c42d39c5bbdbf29f40c6c3d75ab49"]),
  ],
  [
    "0x000022ec4ebd6b12294396e852e4c3876b253cc0",
    new Set(["0xe9825ae829fa2250c5855c902f911d05a43df7de12d349e2ac9d52b7fe74176d"]),
  ],
]);
const V4_HOOK_6C24 = "0x6c24d0bcc264ef6a740754a11ca579b9d225e8cc";
const V4_HOOK_6C24_WORD0_POOL_ID_TOPIC = "0x05275af3b70c3443abf635099e048f0c9808e8553eb2c8d8ba5ba5e827df2095";
const V4_HOOK_6C24_FEE_ACCRUAL_TOPIC = "0x175b790d44599ca70432cc8d1406504cb3a28fc13ff995c06dde6663412b211a";

const PER_POOL_ADDR_TOPIC1_TOPICS_BY_ADDR: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    ETHEREX_V3_FEE_DISTRIBUTOR,
    new Set(["0x5c73ddc351c7ef1a1d2bbdfe988e7d72c92a8d41570c1803a0fe5ca2318de58d"]),
  ],
  [
    ETHEREX_V3_VOTER,
    new Set([
      "0x2fc4875070bf2f61f7192e9e3710c8c8e3738c1a7ec632e3cbc591fc1242051a",
      "0x9acaadd0523552411c0e34a0160b98573211a163d69962b54a3786be27542f7a",
    ]),
  ],
  [
    STAKEDAO_VAULT_MANAGER,
    new Set([
      "0x1b0be1ed1ab434e3149bf758ffce7336b52dee930bbbc92b27577f579d5e66af",
      "0x339a4cbd642293d5eff4d6861612c8ec7e4b266309b85297707a1402d718a430",
      "0xeaedd1267621f4a8ee97011faf0e67800ad3063714bd179f078c980bb9a3fa3d",
      "0x5637d7f962248a7f05a7ab69eec6446e31f3d0a299d997f135a65c62806e7891",
      "0x89f9f0365414a9cdee54b1ac6ad8f46c1f9679ad366e151559a01811b6f3888a",
    ]),
  ],
]);
const ETHEREX_V3_VOTER_NON_PRICE_TOPICS = new Set([
  "0x967eb0f3f796dd1b987421dfd51e07249e14d56147fbfd82c2642dda0441d6ec",
  "0x9712a51ea526989599b0bcba7b8c63cf1344563bbb680b8dc5f7b8df23e032e9",
  "0x27d4634c833b7622a0acddbf7f746183625f105945e95c723ad1d5a9f2a0b6fc",
  "0xb13b0fcaf992c63a38992e4eeb65a542452c8366b7d9d8d7ca306ee1293dc2ba",
  "0x18e2dd8d16e554867bd95c7360ff8bf0621600fd675cdce260e331d6cc0c3714",
  "0x7f0f724aaa703a548d200d972bf68c87be6aed220b3908c5be06319e701d1676",
]);

const NON_PRICE_EXTERNAL_TOPICS_BY_ADDR: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "0x0b943b855912214f0a73ca80b73deaccea1ab8da", // ClankerFeeLocker
    new Set([
      "0x4e45da441832cf53bdaa69235704fc0575e68210f459ee1562911024b12967d5",
      "0x913c992353dc81b7a8ba31496c484e9b6306bd2f6c509a649a38fdf5e1c953b2",
    ]),
  ],
  [
    "0x3c0f895007ca717aa01c8693e59df1e8c3777feb", // Sky DaiToUsds 1:1 internal converter
    new Set([
      "0x0e64978d073561c3dfd4d4e3e4dce066cde2ab246a44f990fabb0a21a4a3bd95",
      "0xbc2a67d422c268da6fe45f3e7d194e1d98906d221f1cfad62a5c80f2cd209f4c",
    ]),
  ],
  [
    "0x9759a6ac90977b93b58547b4a71c78317f391a28", // MakerDAO DaiJoin 1:1 converter
    new Set([
      "0x3b4da69f00000000000000000000000000000000000000000000000000000000", // join(address,uint256)
      "0xef693bed00000000000000000000000000000000000000000000000000000000", // exit(address,uint256)
    ]),
  ],
  [
    "0x35d1b3f3d7966a1dfe207aa4514c12a259a0492b", // MakerDAO Vat routine ledger / CDP LogNotes
    new Set([
      "0xbb35783b00000000000000000000000000000000000000000000000000000000", // move
      "0xf24e23eb00000000000000000000000000000000000000000000000000000000", // suck
      "0x1a0b287e00000000000000000000000000000000000000000000000000000000", // file(bytes32,bytes32,uint256)
      "0x7608870300000000000000000000000000000000000000000000000000000000", // frob
      "0xb65337df00000000000000000000000000000000000000000000000000000000", // fold
      "0x7cdd3fde00000000000000000000000000000000000000000000000000000000", // fork
      "0xa3b22fc400000000000000000000000000000000000000000000000000000000", // hope
      "0xc959c42b00000000000000000000000000000000000000000000000000000000", // nope
      "0x6111be2e00000000000000000000000000000000000000000000000000000000", // flux
    ]),
  ],
  [
    "0xd061d61a4d941c39e5453435b6345dc261c2fce0", // Curve Minter
    new Set([topicOf("event Minted(address indexed recipient, address gauge, uint256 minted)")]),
  ],
  [
    "0x2f50d538606fa9edd2b11e2446beb18c9d5846bb", // Curve GaugeController
    new Set([
      "0x45ca9a4c8d0119eb329e580d28fe689e484e1be230da8037ade9547d2d25cc91", // VoteForGauge
      topicOf("event NewGaugeWeight(address gauge_address, uint256 time, uint256 weight, uint256 total_weight)"),
      topicOf("event NewTypeWeight(int128 type_id, uint256 time, uint256 weight, uint256 total_weight)"),
      topicOf("event AddType(string name, int128 type_id)"),
    ]),
  ],
  [
    "0xd37a6aa3d8460bd2b6536d608103d880695a23cd", // Curve veBoost
    new Set([
      "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
      "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925",
      topicOf("event Boost(address indexed _from, address indexed _to, uint256 _bias, uint256 _slope, uint256 _start)"),
    ]),
  ],
  [
    "0xe5d6d047df95c6627326465cb27b64a8b77a8b91", // StakeDAO/Curve Boost Checkpoint
    new Set(["0x6895c13664aa4f67288b25d7a21d7aaa34916e355fb9b6fae0a139a9085becb8"]),
  ],
  [
    "0x8164cc65827dcfe994ab23944cbc90e0aa80bfcb", // Aave V3 RewardsController
    new Set([
      topicOf("event Accrued(address indexed asset, address indexed reward, address indexed user, uint256 assetIndex, uint256 userIndex, uint256 rewardsAccrued)"),
      topicOf("event RewardsClaimed(address indexed user, address indexed reward, address indexed to, address claimer, uint256 amount)"),
      topicOf("event AssetIndexUpdated(address indexed asset, address indexed reward, uint256 oldIndex, uint256 newIndex)"),
    ]),
  ],
]);

export function withBalancerV3AndSingletonVaultScopes(base: PoolLogScopes): PoolLogScopes {
  const read = (log: { address: string; topics: readonly string[]; data: string }): readonly string[] | null => {
    const addr = typeof log?.address === "string" ? log.address.toLowerCase() : "";
    const t0 = log?.topics?.[0]?.toLowerCase();
    if (BALANCER_V3_VAULT_ADDRESSES.has(addr)) {
      if (!t0) return null;
      if (BALANCER_V3_TOPIC1_POOL_TOPICS.has(t0)) {
        const p = log.topics[1];
        return typeof p === "string" && /^0x0{24}[0-9a-f]{40}$/i.test(p) ? [p.toLowerCase()] : null;
      }
      if (BALANCER_V3_NON_PRICE_TOPICS.has(t0)) return [];
      return null;
    }
    if (addr === BALANCER_V2_VAULT && t0) {
      if (BALANCER_V2_TOPIC1_POOL_TOPICS.has(t0)) {
        const id = log.topics[1];
        return typeof id === "string" && /^0x[0-9a-f]{64}$/i.test(id) ? [id.toLowerCase()] : null;
      }
      if (BALANCER_V2_NON_PRICE_TOPICS.has(t0)) return [];
    }
    if (addr === UNISWAP_V4_POOL_MANAGER && t0 && UNISWAP_V4_NON_PRICE_TOPICS.has(t0)) {
      return [];
    }
    if (addr === V4_HOOK_6C24) {
      if (!t0) return null;
      if (t0 === V4_HOOK_6C24_WORD0_POOL_ID_TOPIC) {
        if (typeof log.data === "string" && log.data.length >= 66 && log.data.startsWith("0x")) {
          const w0 = log.data.slice(2, 66);
          if (HEX_64_RE.test(w0)) return [`0x${w0.toLowerCase()}`];
        }
        return null;
      }
      if (t0 === V4_HOOK_6C24_FEE_ACCRUAL_TOPIC) return [];
      return null;
    }
    const v4HookTopics = V4_HOOK_TOPIC1_POOL_ID_TOPICS_BY_ADDR.get(addr);
    if (v4HookTopics) {
      if (!t0) return null;
      if (v4HookTopics.has(t0)) {
        const id = log.topics[1];
        return typeof id === "string" && /^0x[0-9a-f]{64}$/i.test(id) ? [id.toLowerCase()] : null;
      }
      return null;
    }
    const perPoolTopics = PER_POOL_ADDR_TOPIC1_TOPICS_BY_ADDR.get(addr);
    if (perPoolTopics) {
      if (!t0) return null;
      if (perPoolTopics.has(t0)) {
        const p = log.topics[1];
        return typeof p === "string" && /^0x0{24}[0-9a-f]{40}$/i.test(p) ? [p.toLowerCase()] : null;
      }
      if (addr === ETHEREX_V3_VOTER && ETHEREX_V3_VOTER_NON_PRICE_TOPICS.has(t0)) return [];
      return null;
    }
    const nonPriceTopics = NON_PRICE_EXTERNAL_TOPICS_BY_ADDR.get(addr);
    if (nonPriceTopics && t0 && nonPriceTopics.has(t0)) {
      return [];
    }
    if (STATELESS_FORWARDING_ROUTER_ADDRESSES.has(addr)) {
      return [];
    }
    return base(log);
  };
  return Object.assign(read, {
    settlementBalanceOnly: (owner: string) => {
      const low = owner.toLowerCase();
      if (
        BALANCER_V3_VAULT_ADDRESSES.has(low) ||
        STATELESS_FORWARDING_ROUTER_ADDRESSES.has(low) ||
        UNISWAP_V4_POOL_ID_SCOPED_HOOK_ADDRESSES.has(low) ||
        UNISWAP_V4_ASSET_SCOPED_HOOK_ADDRESSES.has(low) ||
        PER_POOL_ADDRESS_SCOPED_SINGLETON_ADDRESSES.has(low) ||
        NON_PRICE_EXTERNAL_DEPENDENCY_ADDRESSES.has(low) ||
        low === BANCOR_V3_NETWORK
      ) {
        return true;
      }
      return base.settlementBalanceOnly?.(owner) === true;
    },
    ...(base.readAssets ? { readAssets: base.readAssets } : {}),
  });
}
const topicAddress = (word: string | undefined): string | null => {
  if (typeof word !== "string" || !/^0x0{24}[0-9a-f]{40}$/i.test(word)) return null;
  const raw = "0x" + word.slice(26).toLowerCase();
  return /^0x0{40}$/.test(raw) ? null : getAddress(raw).toLowerCase();
};

const MORPHO_MARKET_ID_TOPICS = new Set([
  "event CreateMarket(bytes32 indexed id, (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams)",
  "event Supply(bytes32 indexed id, address indexed caller, address indexed onBehalf, uint256 assets, uint256 shares)",
  "event Withdraw(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets, uint256 shares)",
  "event Borrow(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets, uint256 shares)",
  "event Repay(bytes32 indexed id, address indexed caller, address indexed onBehalf, uint256 assets, uint256 shares)",
  "event SupplyCollateral(bytes32 indexed id, address indexed caller, address indexed onBehalf, uint256 assets)",
  "event WithdrawCollateral(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets)",
  "event Liquidate(bytes32 indexed id, address indexed caller, address indexed borrower, uint256 repaidAssets, uint256 repaidShares, uint256 seizedAssets, uint256 badDebtAssets, uint256 badDebtShares)",
  "event AccrueInterest(bytes32 indexed id, uint256 prevBorrowRate, uint256 interest, uint256 feeShares)",
  "event SetFee(bytes32 indexed id, uint256 newFee)",
].map(topicOf));

const MORPHO_NON_PRICE_TOPICS = new Set([
  "event FlashLoan(address indexed caller, address indexed token, uint256 assets)",
  "event IncrementNonce(address indexed caller, address indexed authorizer, uint256 usedNonce)",
  "event SetAuthorization(address indexed caller, address indexed authorizer, address indexed authorized, bool newIsAuthorized)",
  "event SetOwner(address indexed newOwner)",
  "event SetFeeRecipient(address indexed newFeeRecipient)",
  "event EnableIrm(address indexed irm)",
  "event EnableLltv(uint256 lltv)",
].map(topicOf));

const FLUID_LOG_OPERATE_TOPIC = topicOf(
  "event LogOperate(address indexed user, address indexed token, int256 supplyAmount, int256 borrowAmount, address withdrawTo, address borrowTo, uint256 totalAmounts, uint256 exchangePricesAndConfig)",
);

const AAVE_TOPIC1_ASSET = new Set([
  "event Supply(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint16 indexed referralCode)",
  "event Withdraw(address indexed reserve, address indexed user, address indexed to, uint256 amount)",
  "event Borrow(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint8 interestRateMode, uint256 borrowRate, uint16 indexed referralCode)",
  "event Repay(address indexed reserve, address indexed user, address indexed repayer, uint256 amount, bool useATokens)",
  "event ReserveDataUpdated(address indexed reserve, uint256 liquidityRate, uint256 stableBorrowRate, uint256 variableBorrowRate, uint256 liquidityIndex, uint256 variableBorrowIndex)",
  "event IsolationModeTotalDebtUpdated(address indexed asset, uint256 totalDebt)",
  "event ReserveUsedAsCollateralEnabled(address indexed reserve, address indexed user)",
  "event ReserveUsedAsCollateralDisabled(address indexed reserve, address indexed user)",
  "event BackUnbacked(address indexed reserve, address indexed backer, uint256 amount, uint256 fee)",
  "event MintedToTreasury(address indexed reserve, uint256 amountMinted)",
  "event DeficitCovered(address indexed reserve, address caller, uint256 amountCovered)",
  "event Deposit(address indexed _reserve, address indexed _user, uint256 _amount, uint16 _referral, uint256 _timestamp)",
  "event RedeemUnderlying(address indexed _reserve, address indexed _user, address _to, uint256 _amount, uint256 _timestamp)",
].map(topicOf));
const AAVE_LIQUIDATION_TOPIC = topicOf(
  "event LiquidationCall(address indexed collateralAsset, address indexed debtAsset, address indexed user, uint256 debtToCover, uint256 liquidatedCollateralAmount, address liquidator, bool receiveAToken)",
);
const AAVE_FLASHLOAN_TOPIC = topicOf(
  "event FlashLoan(address indexed target, address initiator, address indexed asset, uint256 amount, uint8 interestRateMode, uint256 premium, uint16 indexed referralCode)",
);
const AAVE_NON_PRICE_TOPICS = new Set([
  "event UserEModeSet(address indexed user, uint8 categoryId)",
].map(topicOf));

const SILO_TOPIC1_ASSET = new Set([
  "event Deposit(address indexed asset, address indexed depositor, uint256 amount, bool collateralOnly)",
  "event Withdraw(address indexed asset, address indexed depositor, address indexed receiver, uint256 amount, bool collateralOnly)",
  "event Borrow(address indexed asset, address indexed user, uint256 amount)",
  "event Repay(address indexed asset, address indexed user, uint256 amount)",
  "event Liquidate(address indexed asset, address indexed user, uint256 shareAmountRepaid, uint256 seizedCollateral)",
].map(topicOf));

const COMET_TOPIC3_ASSET = new Set([
  "event SupplyCollateral(address indexed from, address indexed dst, address indexed asset, uint256 amount)",
  "event WithdrawCollateral(address indexed src, address indexed to, address indexed asset, uint256 amount)",
  "event AbsorbCollateral(address indexed absorber, address indexed borrower, address indexed asset, uint256 collateralAbsorbed, uint256 usdValue)",
  "event TransferCollateral(address indexed from, address indexed to, address indexed asset, uint256 amount)",
].map(topicOf));
const COMET_BUY_COLLATERAL_TOPIC = topicOf(
  "event BuyCollateral(address indexed buyer, address indexed asset, uint256 baseAmount, uint256 collateralAmount)",
);
const COMET_BASE_ASSET_TOPICS = new Set([
  "event Supply(address indexed from, address indexed dst, uint256 amount)",
  "event Withdraw(address indexed src, address indexed to, uint256 amount)",
  "event AbsorbDebt(address indexed absorber, address indexed borrower, uint256 basePaidOut, uint256 usdValue)",
].map(topicOf));
const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const MORPHO_IRM_BORROW_RATE_UPDATE_TOPIC = topicOf(
  "event BorrowRateUpdate(bytes32 indexed id, uint256 avgBorrowRate, uint256 rateAtTarget)",
);

const BANCOR_V3_PAIR_ASSET_TOPICS = new Set([
  "0x77f29993cf2c084e726f7e802da0719d6a0ade3e204badc7a3ffd57ecb768c24",
  "0x276856b36cbc45526a0ba64f44611557a2a8b68662c5388e9fe6d72e86e1c8cb",
]);

const V4_ASSET_SCOPED_HOOK_TOPIC1_BY_ADDR: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["0xc2988a37d611779ad34b561231ee33603d15a0cc", new Set(["0xe0e765ab26c1caf691c510426951246128b96830e49cc81d8c093fd551abac35"])],
  ["0x0d62529346ac2c61f5c0582210d01214687bc0cc", new Set(["0x8bfe3c7ea5ffc0d8951d20f096f55944070816210948f2f56db10b4e7cf54bee"])],
  ["0xb8d9477eb6ef5f0df5219cf0c8130dd7e520e0cc", new Set(["0x0736d84b8930bc29990ba4cfaa8dee79b720320ad3f38d515c11cf647791cc8b"])],
]);

export function decodeSharedCreditPoolAssets(log: {
  address: string;
  topics: readonly string[];
  data: string;
}): readonly string[] | null {
  if (!Array.isArray(log.topics) || log.topics.length < 1 || log.topics.length > 4) return null;
  const addr = typeof log.address === "string" ? log.address.toLowerCase() : "";
  const t0 = log.topics[0]?.toLowerCase();
  if (!t0) return null;
  if (addr === BANCOR_V3_NETWORK) {
    if (BANCOR_V3_PAIR_ASSET_TOPICS.has(t0)) {
      const a1 = topicAddress(log.topics[1]);
      const a2 = topicAddress(log.topics[2]);
      if (a1 && a2) return a1 === a2 ? [a1] : [a1, a2];
      if (a1) return [a1];
      if (a2) return [a2];
      return null;
    }
    return null;
  }
  const v4AssetTopics = V4_ASSET_SCOPED_HOOK_TOPIC1_BY_ADDR.get(addr);
  if (v4AssetTopics) {
    if (v4AssetTopics.has(t0)) {
      const a1 = topicAddress(log.topics[1]);
      return a1 ? [a1] : null;
    }
    return null;
  }
  if (AAVE_NON_PRICE_TOPICS.has(t0)) return [];
  if (AAVE_TOPIC1_ASSET.has(t0) || SILO_TOPIC1_ASSET.has(t0)) {
    const a1 = topicAddress(log.topics[1]);
    return a1 ? [a1] : null;
  }
  if (t0 === AAVE_LIQUIDATION_TOPIC) {
    const c = topicAddress(log.topics[1]);
    const d = topicAddress(log.topics[2]);
    return c && d ? (c === d ? [c] : [c, d]) : null;
  }
  if (t0 === AAVE_FLASHLOAN_TOPIC || t0 === COMET_BUY_COLLATERAL_TOPIC) {
    const a2 = topicAddress(log.topics[2]);
    return a2 ? [a2] : null;
  }
  if (COMET_TOPIC3_ASSET.has(t0)) {
    const a3 = topicAddress(log.topics[3]);
    return a3 ? [a3] : null;
  }
  if (COMET_BASE_ASSET_TOPICS.has(t0)) return ["*all*"];
  if (t0 === ERC20_TRANSFER_TOPIC && log.topics.length === 3) {
    // Comet itself is an ERC-20 base token share; user-to-user share transfers don't alter pool rates,
    // while mint/burn accompany Supply/Withdraw or interest accrual on baseToken.
    const fromZero = /^0x0{64}$/i.test(log.topics[1] ?? "");
    const toZero = /^0x0{64}$/i.test(log.topics[2] ?? "");
    return fromZero || toZero ? ["*all*"] : [];
  }
  return null;
}

export function withCreditPoolLogScopes(
  base: PoolLogScopes,
  options?: { readonly morphoEnabled?: boolean; readonly fluidEnabled?: boolean; readonly sharedAssetEnabled?: boolean },
): PoolLogScopes {
  const morphoOn = options?.morphoEnabled !== false;
  const fluidOn = options?.fluidEnabled !== false;
  const assetOn = options?.sharedAssetEnabled !== false;
  const read = (log: { address: string; topics: readonly string[]; data: string }): readonly string[] | null => {
    const addr = typeof log?.address === "string" ? log.address.toLowerCase() : "";
    const t0 = log?.topics?.[0]?.toLowerCase();
    if (morphoOn && addr === MORPHO_BLUE_SINGLETON && t0) {
      if (MORPHO_MARKET_ID_TOPICS.has(t0)) {
        const id = log.topics[1];
        return typeof id === "string" && /^0x[0-9a-f]{64}$/i.test(id) ? [id.toLowerCase()] : null;
      }
      if (MORPHO_NON_PRICE_TOPICS.has(t0)) return [];
      return null;
    }
    if (morphoOn && addr === MORPHO_ADAPTIVE_CURVE_IRM) {
      if (t0 === MORPHO_IRM_BORROW_RATE_UPDATE_TOPIC) {
        const id = log.topics[1];
        return typeof id === "string" && /^0x[0-9a-f]{64}$/i.test(id) ? [id.toLowerCase()] : null;
      }
      return null;
    }
    if (fluidOn && addr === FLUID_LIQUIDITY && t0) {
      if (t0 === FLUID_LOG_OPERATE_TOPIC && log.topics.length >= 3) {
        const userWord = log.topics[1]?.toLowerCase();
        const tokenWord = log.topics[2]?.toLowerCase();
        if (userWord && tokenWord && /^0x[0-9a-f]{64}$/.test(userWord) && /^0x[0-9a-f]{64}$/.test(tokenWord)) {
          return userWord === tokenWord ? [userWord] : [userWord, tokenWord];
        }
        return null;
      }
      return [];
    }
    return base(log);
  };
  return Object.assign(read, {
    settlementBalanceOnly: (owner: string) => {
      const low = owner.toLowerCase();
      if (morphoOn && (low === MORPHO_BLUE_SINGLETON || low === MORPHO_ADAPTIVE_CURVE_IRM)) return true;
      if (fluidOn && low === FLUID_LIQUIDITY) return true;
      return base.settlementBalanceOnly?.(owner) === true;
    },
    ...(assetOn ? { readAssets: decodeSharedCreditPoolAssets } : {}),
  });
}

let cachedDefs: readonly SelectorNativeExecutionDefinition[] | undefined;
let cachedScopes: PoolLogScopes | undefined;

/** Unified singleton & asset-scoped Vault log decoders across all adapted definitions. */
export function productionPoolLogScopes(): PoolLogScopes {
  const defs = GENERATED_PRODUCTION_FAMILY_ENTRIES
    .map(entry => entry.module.selectorFamilyModule.definition)
    .filter((d): d is SelectorNativeExecutionDefinition => d.domain === "swap" || d.domain === "protocol");
  if (
    cachedScopes &&
    cachedDefs &&
    cachedDefs.length === defs.length &&
    defs.every((d, i) => d === cachedDefs![i] && Object.isFrozen(d))
  ) {
    return cachedScopes;
  }
  const baseScopes = withBalancerV3AndSingletonVaultScopes(
    withEkuboCorePoolLogScopes(createSqlEdgePriceLogScopes(defs)),
  );
  const scopes = withCreditPoolLogScopes(baseScopes, {
    morphoEnabled: true,
    fluidEnabled: true,
    sharedAssetEnabled: true,
  });
  if (defs.every(d => Object.isFrozen(d))) {
    cachedDefs = defs;
    cachedScopes = scopes;
  }
  return scopes;
}
