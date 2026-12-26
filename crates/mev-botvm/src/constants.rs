//! Canonical mainnet addresses, BotVM capability magic markers, and execution constants.
//! Ports `listener/src/shared/constants/addresses.ts` and BotVM constants from `coinbase-bribe.ts`
//! and `botvm-executor.ts`.

#![forbid(unsafe_code)]

use alloy_primitives::{address, Address, U256};

pub const ADDR_WETH: Address = address!("C02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2");
pub const ADDR_USDC: Address = address!("A0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48");
pub const ADDR_USDT: Address = address!("dAC17F958D2ee523a2206206994597C13D831ec7");
pub const ADDR_DAI: Address = address!("6B175474E89094C44Da98b954EedeAC495271d0F");
pub const ADDR_WBTC: Address = address!("2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599");
pub const ADDR_USDE: Address = address!("4c9EDD5852cd905f086C759E8383e09bff1E68B3");
pub const ADDR_SUSDE: Address = address!("9D39A5DE30e57443BfF2A8307A4256c8797A3497");
pub const ADDR_WSTUSR: Address = address!("1202F5C7b4B9E47a1A484E8B270be34dbbC75055");
pub const ADDR_USR: Address = address!("66a1E37c9b0eAddca17d3662D6c05F4DECf3e110");
pub const ADDR_USDX: Address = address!("eb269732ab75A6fD61Ea60b06fE994cD32a83549");
pub const ADDR_PAXG: Address = address!("45804880De22913dAFE09f4980848ECE6EcbAf78");
pub const ADDR_GOLDX: Address = address!("355C665e101B9DA58704A8fDDb5FeeF210eF20c0");
pub const ADDR_RETH: Address = address!("ae78736Cd615f374D3085123A210448E74Fc6393");
pub const ADDR_WSTETH: Address = address!("7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0");
pub const ADDR_STETH: Address = address!("ae7ab96520de3a18e5e111b5eaab095312d7fe84");
pub const ADDR_DOLA: Address = address!("865377367054516e17014CcdED1e7d814EDC9ce4");
pub const ADDR_SUSDS: Address = address!("a3931d71877C0E7a3148CB7Eb4463524FEc27fbD");
pub const ADDR_USDS: Address = address!("dC035D45d973E3EC169d2276DDab16f1e407384F");
pub const ADDR_FRXETH: Address = address!("5E8422345238F34275888049021821E8E08CAa1f");
pub const ADDR_CRVUSD: Address = address!("f939E0A03FB07F59A73314E73794Be0E57ac1b4E");
pub const ADDR_FRXUSD: Address = address!("cacd6fd266af91b8aed52accc382b4e165586e29");

pub const ADDR_MORPHO: Address = address!("BBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb");
pub const ADDR_BALANCER_VAULT: Address = address!("BA12222222228d8Ba445958a75a0704d566BF2C8");
pub const ADDR_BALANCER_V3_VAULT: Address = address!("bA1333333333a1BA1108E8412f11850A5C319bA9");
pub const ADDR_BALANCER_V3_ROUTER: Address = address!("AE563E3f8219521950555F5962419C8919758Ea2");
pub const ADDR_SKY_PSM_LITE: Address = address!("f6e72Db5454dd049d0788e411b06CfAF16853042");
pub const ADDR_UNISWAP_V4_POOL_MANAGER: Address =
    address!("000000000004444c5dc75cB358380D2e3dE08A90");
pub const ADDR_UNISWAP_V4_POSITION_MANAGER: Address =
    address!("bd216513d74c8cf14cf4747e6aaa6420ff64ee9e");
pub const ADDR_UNISWAP_V4_QUOTER: Address = address!("52F0E24D1c21C8A0cB1e5a5dD6198556BD9E1203");
pub const ADDR_UNISWAP_V4_STATE_VIEW: Address =
    address!("7fFE42C4a5DEeA5b0feC41C94C136Cf115597227");
pub const ADDR_CURVE_3POOL: Address = address!("bEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7");
pub const ADDR_UNISWAP_V3_USDC_WETH_500: Address =
    address!("88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640");
pub const ADDR_UNISWAP_V3_USDC_USDT_100: Address =
    address!("3416cF6C708Da44DB2624D63ea0AAef7113527C6");
pub const ADDR_ZERO: Address = Address::ZERO;

pub const WETH_LOWER: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
pub const ZERO_ADDR_LOWER: &str = "0x0000000000000000000000000000000000000000";
pub const MORPHO_LOWER: &str = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
pub const BALANCER_VAULT_LOWER: &str = "0xba12222222228d8ba445958a75a0704d566bf2c8";
pub const UNIV4_POOL_MANAGER_LOWER: &str = "0x000000000004444c5dc75cb358380d2e3de08a90";

pub const DEFAULT_SEARCHER_OWNER: Address = address!("1000000000000000000000000000000000000001");
pub const DEFAULT_SEARCHER_EXECUTOR: Address =
    address!("00000000000000000000000000000000b07c0de5");

pub const BOTVM_EXECUTE_SELECTOR: [u8; 4] = [0x09, 0xc5, 0xea, 0xbe];
pub const BOTVM_EXECUTE_RAW_SELECTOR: [u8; 4] = [0x06, 0x1c, 0xf1, 0x94];
pub const BOTVM_SUBSCRIPT_SELECTOR: [u8; 4] = [0xb6, 0x99, 0xa4, 0x75];

pub const BOTVM_NATIVE_COINBASE_SWEEP_OPCODE: u8 = 0x10;
pub const BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX: &str = "424f54564d563210";
pub const BOTVM_FAST_WETH_SWEEP_OPCODE: u8 = 0x12;
pub const BOTVM_V3_FAST_OPCODES_MAGIC_HEX: &str = "424f54564d563312";
pub const BOTVM_DYN_CALL_OPCODE: u8 = 0x13;
pub const BOTVM_DYN_CAPTURE_OPCODE: u8 = 0x14;
pub const BOTVM_PROFIT_DELTA_GUARD_OPCODE: u8 = 0x15;
pub const BOTVM_TRY_SUBSCRIPT_OPCODE: u8 = 0x16;
pub const BOTVM_DYNAMIC_WETH_SWEEP_OPCODE: u8 = 0x17;
pub const BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX: &str = "424f54564d563415";
pub const BOTVM_V4_TRY_SUBSCRIPTS_MAGIC_HEX: &str = "424f54564d563416";
pub const BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX: &str = "424f54564d563517";

pub const COINBASE_SWEEP_GAS_OVERHEAD: u64 = 39_000;
pub const NATIVE_COINBASE_SWEEP_GAS_OVERHEAD: u64 = 18_000;
pub const FAST_WETH_SWEEP_GAS_OVERHEAD: u64 = 15_000;
pub const DYNAMIC_WETH_SWEEP_GAS_OVERHEAD: u64 = 25_000;
pub const WETH_PROFIT_GUARD_GAS_OVERHEAD: u64 = 3_500;
pub const PRIORITY_FEE_GAS_VARIANCE_BUFFER: u64 = 2_000;
pub const MIN_PHYSICAL_ARB_GAS_FLOOR: u64 = 60_000;

pub const MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI: u128 = (1u128 << 96) - 1;
pub const MAX_DYNAMIC_WETH_SWEEP_GAS_U32: u32 = u32::MAX;
pub const MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI: u64 = u64::MAX;
pub const MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS: u16 = 10_000;

/// Treat >= MaxUint256 / 2 as permanently warm so `0x0a ENSURE_ALLOWANCE` can be safely omitted.
pub const WARM_ALLOWANCE_THRESHOLD: U256 = U256::from_limbs([
    u64::MAX,
    u64::MAX,
    u64::MAX,
    u64::MAX >> 1,
]);

pub const KNOWN_SUCCESSFUL_ARB_TXS: &[&str] = &[
    "0xf88b498b835279ec9de597c7360ca21b7e8803053b442a04c5fc664e04e39970",
    "0xb44ae26c1324abd752a201f27a98780f9b0dcd47e86e4777b5b0e67e4be7216e",
    "0xf89919583fe87eaa8632a1af52cb4037d402e230a39546404f1e595c77f5b2ef",
    "0x7f335bae8b60b6ad7868fa799e94a0d0f301a6023a7e58cfd5c914e37c230952",
    "0xf025660b830054030e1ee4838c007c783cebe8c56c8e45c09b577e8d7196d823",
];
