import { EventFragment, getAddress } from "ethers";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import type { PoolLogScopes } from "../pool-leg-refresh.js";
import { createSqlEdgePriceLogScopes } from "./sql-edge-price-log-scopes.js";
import type { SelectorNativeExecutionDefinition } from "./selector-native-definition.js";

const MORPHO_BLUE_SINGLETON = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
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

export const KNOWN_SCOPED_SINGLETON_ADDRESSES: ReadonlySet<string> = new Set([
  UNISWAP_V4_POOL_MANAGER,
  BALANCER_V2_VAULT,
  EKUBO_CORE_V3,
  EKUBO_CORE_V2,
  MORPHO_BLUE_SINGLETON,
  FLUID_LIQUIDITY,
  ...BALANCER_V3_VAULT_ADDRESSES,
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
    if (STATELESS_FORWARDING_ROUTER_ADDRESSES.has(addr)) {
      return [];
    }
    return base(log);
  };
  return Object.assign(read, {
    settlementBalanceOnly: (owner: string) => {
      const low = owner.toLowerCase();
      if (BALANCER_V3_VAULT_ADDRESSES.has(low) || STATELESS_FORWARDING_ROUTER_ADDRESSES.has(low)) return true;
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

export function decodeSharedCreditPoolAssets(log: {
  address: string;
  topics: readonly string[];
  data: string;
}): readonly string[] | null {
  if (!Array.isArray(log.topics) || log.topics.length < 1 || log.topics.length > 4) return null;
  const t0 = log.topics[0]?.toLowerCase();
  if (!t0) return null;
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
      if (morphoOn && low === MORPHO_BLUE_SINGLETON) return true;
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
