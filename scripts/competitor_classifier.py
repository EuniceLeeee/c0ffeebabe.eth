#!/usr/bin/env python3
"""
Unified On-Chain Competitor Classifier (Census v3 Strict Rules + CP-0 Attribution).

THE SINGLE classifier serving TWO consumers with identical code:
  1. Multi-Day Census (`scripts/competitor_classifier.py census ...`):
     Aggregates per-block classifications across Reth, per-block cache, or exported
     Parquet shards with Form B Union-Find `(bot, eoa)` team clustering, 12-bucket
     L1 funnel, 6-tier call-tree protocol coverage gaps, and 0-wei conservation check.
  2. Per-Block Competitor Cache (`scripts/competitor_classifier.py scan-blocks ...`
     and `get_or_build_block_competitors(...)`):
     Pure function of chain block N stored atomically as `<cache_dir>/block_<N>.json`
     (`competitor-block/v1`), reused across all replay/live run comparisons.

Hard invariants:
  - Pure Python 3 standard library (+ optional `/usr/local/bin/duckdb` CLI for raw Parquet).
  - ZERO Node.js, ZERO TypeScript family loader (reads Rust `venues/selector-native/` JSONs).
  - ZERO hardcoded maker pool list (protocol-derived PropAMM detection ONLY).
  - ZERO hardcoded reference price fallbacks (fail-fast via `reth_exporter.fetch_ref_prices_onchain`).
  - ZERO private competitor addresses in `SHARED_SINGLETONS` (protocol infra singletons only).
  - Exact arbitrary-precision Python `int` for all wei accounting + 0-wei conservation assertion.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import json
import os
import re
import subprocess
import sys
import threading
import time
from collections import Counter, defaultdict
from decimal import Decimal
from pathlib import Path
from typing import Any, Dict, FrozenSet, Iterable, List, Optional, Sequence, Set, Tuple, Union

# ---------------------------------------------------------------------------
# Schema & Enumeration Constants
# ---------------------------------------------------------------------------
SCHEMA_VERSION = "competitor-block/v1"

L1_BUCKETS: Tuple[str, ...] = (
    "SINGLE_TX_ATOMIC_STANDARD",
    "SINGLE_TX_ATOMIC_TREASURY",
    "CROSS_TX_MULTI_EOA_LOOP",
    "LP_COLLECT_OR_KEEPER_DUMP",
    "LENDING_LIQUIDATION",
    "INTENT_SOLVER_SETTLEMENT",
    "NON_ATOMIC_UNCLOSED_MULTI",
    "NON_ATOMIC_SINGLE_SWAP",
    "OTHER_CONTRACT_BRIBE",
    "DIRECT_EOA_MINER_TIP",
    "RETAIL_NON_SWAP_PRIORITY_TX",
    "BUILDER_INTERNAL_FUNDING_0x41ff",
)

ATOMIC_SINGLE_L1_BUCKETS: FrozenSet[str] = frozenset({
    "SINGLE_TX_ATOMIC_STANDARD",
    "SINGLE_TX_ATOMIC_TREASURY",
})

PAYMENT_CHANNELS: Tuple[str, ...] = (
    "COINBASE_ONLY",
    "COINBASE_AND_PRIORITY",
    "PRIORITY_FEE_ONLY",
)

CALLBACK_BUCKETS: Tuple[str, ...] = (
    "UNI_CALLBACK",
    "OTHER_KNOWN_DEX_CB",
    "FLASHLOAN_CB_ONLY",
    "OTHER_REENTRANT_CB",
    "NO_CALLBACK",
)

PROTOCOL_GAP_STATUSES: Tuple[str, ...] = (
    "COVERED_ENABLED",
    "FOLDED_WRAPPER_TARGET",
    "FOLDED_STATELESS_ROUTER",
    "FOLDED_INTERNAL_SUB_SELECTOR",
    "FOLDED_NESTED_SUBCALL",
    "SAME_POOL_ALT_SELECTOR",
    "COVERED_DISABLED",
    "TRUE_UNCOVERED_GAP",
)

ARB_KINDS: Tuple[str, ...] = ("U_victim", "U_propamm", "U_public_other")

# ---------------------------------------------------------------------------
# Protocol-Level Ethereum Mainnet Constants (ZERO private competitor addresses,
# ZERO hardcoded maker pool addresses)
# ---------------------------------------------------------------------------
ZERO_ADDR = "0x0000000000000000000000000000000000000000"
WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"

# Tokens for on-chain ref-price ETH-wei valuation ONLY (never hardcoded prices!)
USD_STABLES_6: FrozenSet[str] = frozenset({
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",  # USDC
    "0xdac17f958d2ee523a2206206994597c13d831ec7",  # USDT
    "0x6c3ea9036406852006290770bedfcaba0e23a0e8",  # PYUSD
})
USD_STABLES_18: FrozenSet[str] = frozenset({
    "0x6b175474e89094c44da98b954eedeac495271d0f",  # DAI
    "0xdc035d45d973e3ec169d2276ddab16f1e407384f",  # USDS
    "0x4c9edd5852cd905f086c759e8383e09bff1e68b3",  # USDe
    "0xcacd6fd266af91b8aed52accc382b4e165586e29",  # frxUSD
})
BTC_TOKENS_8: FrozenSet[str] = frozenset({
    "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599",  # WBTC
    "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf",  # cbBTC
})

UNIV4_POOL_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90"
BALANCER_V2_VAULT = "0xba12222222228d8ba445958a75a0704d566bf2c8"
BALANCER_V3_VAULT = "0xba1333333333a1ba1108e8412f11850a5c319ba9"
EKUBO_CORE = "0x00000000000014aa86c5d3c41765bb24e11bd701"
COW_SETTLEMENT = "0x9008d19f58aabd9ed0d60971565aa8510560ab41"

# Strictly protocol infrastructure singletons matching Census v3 (ZERO private competitor addresses!)
SHARED_SINGLETONS: FrozenSet[str] = frozenset({
    UNIV4_POOL_MANAGER,                            # UniV4 PoolManager
    EKUBO_CORE,                                    # Ekubo Core
    "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb",  # Morpho Blue
    WETH,                                          # WETH9
    BALANCER_V2_VAULT,                             # Balancer V2 Vault
    BALANCER_V3_VAULT,                             # Balancer V3 Vault
    "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2",  # Aave V3 Pool
    "0x7d2768de32b0b80b7a3454c06bdac94a69ddc7a9",  # Aave V2 Pool
    "0x52aa899454998be5b000ad077a46bbe360f4e497",  # Fluid Liquidity
    "0x000000000022d473030f116ddee9f6b43ac78ba3",  # Permit2
    "0x66a9893cc07d91d95644aedd05d03f95e1dba8af",  # Uni Universal Router V4
    "0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad",  # Uni Universal Router V2
    "0xef1c6e67703c7bd7107eed8303fbe6ec2554bf6b",  # Uni Universal Router V1
    COW_SETTLEMENT,                                # CoW Settlement
    "0x111111125421ca6dc452d289314280a0f8842a65",  # 1inch v6
    "0x1111111254eeb25477b68fb85ed929f73a960582",  # 1inch v5
    "0xdef1c0ded9bec7f1a1670819833240f027b25eff",  # 0x Exchange Proxy
    "0x0000000000001ff3684f28c67538d4d072c22734",  # 0x AllowanceHolder
    "0x0000000000000068f116a894984e2db1123eb395",  # OpenSea Seaport 1.6
    "0x00000000000000adc04c56bf30ac9d3c0aaf14dc",  # OpenSea Seaport 1.5
    "0xb2ecfe4e4d61f8790bbb9de2d1259b9e2410cea5",  # Blur Blend/Exchange
    "0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e",  # UniV4 PositionManager
    "0xc36442b4a4522e871399cd717abdd847ab11fe88",  # UniV3 NonfungiblePositionManager
    "0xca11bde05977b3631167028862be2a173976ca11",  # Multicall3
    ZERO_ADDR,                                     # Zero address
})

# Legacy hardcoded 21 builders (observational A/B comparison tag ONLY, never a filter!)
LEGACY_21_BUILDERS: FrozenSet[str] = frozenset({
    "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97",
    "0xdadb0d80178819f2319190d340ce9a924f783711",
    "0x396343362be2a4da1ce0c1c210945346fb82aa49",
    "0x85c2e985a4fb5c3ff25ee27ee424abd851e4cb33",
    "0x7122182f93c5a15f8a578874fc326ffaf26a7dde",
    "0x388c818ca8b9251b393131c08a736a67ccb19297",
    "0xda5db751929a72bef2e7a0a81ae87834f27e4fcb",
    "0xfb74767c1ce1aada0a0e114441173b57f8c1571b",
    "0x6c42a0b5d13059fa36d5567ab04f83bab57bbf0e",
    "0x7e2a2fa2a064f693f0a55c5639476d913ff12d05",
    "0x3b64216ad1a58f61538b4fa1b27327675ab7ed67",
    "0x5e3d955aa806c8493d5935279286385fb7c16b4e",
    "0xe43cc5b6ff052f5aa931a4f9ef2bfa0c500014ca",
    "0xdfe3d2087af25cd1053b2957956663e0cf32e3d6",
    "0xdc0b0f579fb988d9216b4c9bbe5dbb062fad2a9d",
    "0xc22a62ed39e72558a032342d927bdd97e4b40a26",
    "0x95222290dd7278aa3ddd389cc1e1d165cc4bafe5",
    "0x1f9090aae28b8a3dceadf281b0f12828e676c326",
    "0xdafea492d9c6733ae3d56b7ed1adb60692c98bc5",
    "0x690b9a9e9aa1c9db991c7721a92d351db4fac990",
    "0x4675c7e5baafbffbca748158becba61ef3b0a263",
})

UNI_CALLBACKS: FrozenSet[str] = frozenset({
    "0xfa461e33",  # UniV3 uniswapV3SwapCallback
    "0x91dd7346",  # UniV4 unlockCallback
    "0x10d1e85c",  # UniV2 uniswapV2Call
    "0x23a69e75",  # PancakeV3 pancakeV3SwapCallback
})

OTHER_DEX_CALLBACKS: FrozenSet[str] = frozenset({
    "0x4d49e87d",  # Ekubo locked
    "0x1b83b6ce",  # Fluid dexCallback
    "0x2c8958f6",  # Algebra algebraSwapCallback
    "0xd3487997",  # Maverick V1 swapCallback
    "0x2083cd40",  # Maverick V2 maverickV2SwapCallback
    "0xf4c3e807",  # Kyber Elastic swapCallback
})

FLASHLOAN_CALLBACKS: FrozenSet[str] = frozenset({
    "0x31f57072",  # Morpho onMorphoFlashLoan
    "0xf04f2707",  # Balancer V2 receiveFlashLoan
    "0x1b11d0ff",  # Aave V3 executeOperation
    "0x920f5c84",  # Aave V2 executeOperation
    "0x23e30c8b",  # ERC-3156 onFlashLoan
})

ACTOR_CALLBACKS: FrozenSet[str] = UNI_CALLBACKS | OTHER_DEX_CALLBACKS | FLASHLOAN_CALLBACKS

LIQ_SELECTORS: FrozenSet[str] = frozenset({
    "0x00a718a9",  # Aave V2/V3 liquidationCall
    "0x26c01303",  # Morpho Blue liquidate
    "0x96cd4ddb",  # Euler / generic liquidate
    "0xf5e3c462",  # Compound V2 liquidateBorrow
    "0xd65e0b3a",  # Compound V3 absorb
    "0x284e57cc",  # Fluid liquidate
})

ERC20_PLUMBING_SELECTORS: FrozenSet[str] = frozenset({
    "0xa9059cbb", "0x23b872dd", "0x095ea7b3", "0x70a08231", "0xdd62ed3e",
    "0x313ce567", "0x18160ddd", "0xd0e30db0", "0x2e1a7d4d", "0x0902f1ac",
    "0x3850c7bd", "0x1a686502", "0x0dfe1681", "0xd21220a7", "0xddca3f43",
    "0x00000000", "0x36c78516",
}) | ACTOR_CALLBACKS

# Protocol-derived PropAMM detection signatures (ZERO hardcoded maker pool list!)
PROPAMM_SELECTORS: Tuple[str, ...] = ("0x9908fc8b", "0xe24f0884")
PROPAMM_SELECTOR_LABELS: Dict[str, str] = {
    "0x9908fc8b": "PropAMM_0x9908fc8b",
    "0xe24f0884": "PropAMM_0xe24f0884",
}
PROPAMM_TOPIC = "0x1eeaa4acf3c225a4033105c2647625dbb298dec93b14e16253c4231e26c02b1d"

TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
WETH_DEPOSIT_TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c"
WETH_WITHDRAW_TOPIC = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65"

UNIV3_SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67"
UNIV4_SWAP_TOPIC = "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f"
UNIV2_SWAP_TOPIC = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822"
PANCAKEV3_SWAP_TOPIC = "0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83"
CURVE_EXCHANGE_TOPIC = "0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140"
CURVE_UNDERLYING_TOPIC = "0xd013ca23e77a65003c2c659c5442c00c805371b7fc1ebd4c206c41d1536bd90b"
BALANCER_V2_SWAP_TOPIC = "0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b"
BALANCER_V3_SWAP_TOPIC = "0x0874b2d545cb271cdbda4e093020c452328b24af12382ed62c4d00f5c26709db"

# Exact Census v3 swap log topics for L1 classification parity
CENSUS_SWAP_TOPICS: FrozenSet[str] = frozenset({
    UNIV3_SWAP_TOPIC,
    UNIV4_SWAP_TOPIC,
    UNIV2_SWAP_TOPIC,
    PANCAKEV3_SWAP_TOPIC,
    CURVE_EXCHANGE_TOPIC,
    CURVE_UNDERLYING_TOPIC,
    BALANCER_V2_SWAP_TOPIC,
})

# Extended DEX swap topics for canonical_pools / victim matching
SWAP_TOPIC_PROTOCOLS: Dict[str, str] = {
    UNIV2_SWAP_TOPIC: "UniswapV2",
    UNIV3_SWAP_TOPIC: "UniswapV3",
    PANCAKEV3_SWAP_TOPIC: "PancakeSwapV3",
    UNIV4_SWAP_TOPIC: "UniswapV4",
    CURVE_EXCHANGE_TOPIC: "Curve",
    CURVE_UNDERLYING_TOPIC: "Curve",
    "0xb2e76ae99761dc136e598d4a629bb347eccb9532a5f8bbd72c18467c3c34cc98": "CurveCrypto",
    "0x143f1f8e861fbdeddd5b46e844b7d3ac7b86a122f36e8c463859ee6811b1f29c": "CurveTricrypto",
    BALANCER_V2_SWAP_TOPIC: "BalancerV2",
    BALANCER_V3_SWAP_TOPIC: "BalancerV3",
    "0xc2c0245e056d5fb095f4cd6373bc770802ebd1e6c918eb78fdef843cdb37b0f": "DODO",
    "0x066402325f89c3b8e4f97b044f796b215a021b552645a7308c54463743510346": "FluidDEX",
    "0x4d43295966a35e9d9b17b433b3b9f7561f61f107475e4cc979fb0905d2c7a495": "FluidDEX",
    "0x5b6a0c8d71a79d15235c9c4300c8c8b6826be2f43c32eb9d18be25c39c67dfcf": "EulerSwap",
}

LP_WITHDRAW_TOPICS: FrozenSet[str] = frozenset({
    "0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c",  # UniV3 Burn
    "0x26f6a048ee9138f2c0ce266f322cb99228e8d619ae2bff30c67f8dcf9d2377b4",  # NFTPM DecreaseLiquidity
    "0x70935338e69775456a85ddef226c395fb668b63fa0115f5f20610b388e6ca9c0",  # UniV3 Collect
    "0x40d0efd1a53d60ecbf40971b9daf7dc90178c3aadc7aab1765632738fa8b8f01",  # NFTPM Collect
})

LP_MINT_TOPICS: FrozenSet[str] = frozenset({
    "0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde",  # UniV3 Mint
    "0x3067048beee31b25b2f1681f88dac838c8bba36af25bfb2b7cf7473a5847e35f",  # NFTPM IncreaseLiquidity
})

SEAPORT_ORDER_FULFILLED_TOPIC = "0x9d9af8e38d66c62e2c12f0225249fd9d721c54b83f48d9352c97c6cacdcb6f31"
UNIV4_MODIFY_LIQ_TOPIC = "0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec"

DEFAULT_CANDIDATE_INSTANCES_PATH = "/opt/mev-cloud/protocol-acceptance/tables/edges/candidate-instances.ndjson.gz"
DEFAULT_DUCKDB_BIN = "/usr/local/bin/duckdb"

_HEX_ADDR_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")
_HEX_SEL_RE = re.compile(r"^0x[0-9a-fA-F]{8}$")
_FAMILY_DIR_RE = re.compile(r"^selector-([0-9a-fA-F]{8})-family$")

# In-process cache for parsed candidate-instances.ndjson.gz (keyed by (path, size, mtime_ns))
_CATALOG_CACHE: Dict[Tuple[str, int, int], Dict[str, FrozenSet[str]]] = {}


# ---------------------------------------------------------------------------
# Generic Parsing & Formatting Helpers
# ---------------------------------------------------------------------------
def _import_reth_exporter():
    script_dir = str(Path(__file__).resolve().parent)
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    import reth_exporter  # type: ignore
    return reth_exporter


def parse_int_wei(raw: Any, default: int = 0) -> int:
    """Exact arbitrary-precision int parser for int, decimal str, or 0x-hex str."""
    if raw is None or raw == "":
        return default
    if isinstance(raw, bool):
        return int(raw)
    if isinstance(raw, int):
        return raw
    s = str(raw).strip()
    if not s or s.lower() in ("none", "null"):
        return default
    if s.startswith(("0x", "0X")):
        return int(s, 16)
    return int(s, 10)


def normalize_addr(raw: Any) -> str:
    if not raw:
        return ""
    s = str(raw).strip().lower()
    if not s or s in ("none", "null"):
        return ""
    return s


def normalize_hex(raw: Any) -> str:
    if not raw:
        return ""
    s = str(raw).strip().lower()
    if s in ("none", "null"):
        return ""
    return s


def _topic_to_addr(topic: str) -> str:
    t = topic.lower()
    if len(t) >= 40:
        return "0x" + t[-40:]
    return ""


def _parse_u256_word(data_hex: str) -> Optional[int]:
    """Parse exact 32-byte uint256 hex word (length == 66: '0x' + 64 hex chars)."""
    if len(data_hex) != 66 or not data_hex.startswith("0x"):
        return None
    try:
        return int(data_hex, 16)
    except ValueError:
        return None


def _normalize_trace_address(raw: Any) -> str:
    if raw is None:
        return ""
    if isinstance(raw, str):
        return raw.strip()
    if isinstance(raw, (list, tuple)):
        return ",".join(str(x) for x in raw)
    return str(raw).strip()


def wei_to_eth_float(wei: int) -> float:
    return float(Decimal(wei) / Decimal(10**18))


def fmt_eth(wei: int, decimals: int = 4) -> str:
    q = Decimal(10) ** (-decimals)
    return str((Decimal(wei) / Decimal(10**18)).quantize(q))


def parse_blocks_arg(spec: str) -> List[int]:
    s = spec.strip()
    if "..=" in s:
        a, b = s.split("..=", 1)
        start, end = int(a), int(b)
        if end < start:
            raise ValueError(f"Invalid block range: {spec}")
        return list(range(start, end + 1))
    if ".." in s:
        a, b = s.split("..", 1)
        start, end = int(a), int(b)
        if end < start:
            raise ValueError(f"Invalid block range: {spec}")
        return list(range(start, end + 1))
    if "-" in s and not s.startswith("-"):
        a, b = s.split("-", 1)
        start, end = int(a), int(b)
        if end < start:
            raise ValueError(f"Invalid block range: {spec}")
        return list(range(start, end + 1))
    if "," in s:
        return sorted({int(x.strip()) for x in s.split(",") if x.strip()})
    return [int(s)]


def classify_builder(miner: str, extra_data: str = "0x") -> str:
    """Observational builder label derived from block coinbase + extraData."""
    m = normalize_addr(miner)
    ed = ""
    if extra_data and extra_data.startswith(("0x", "0X")) and len(extra_data) > 2:
        try:
            ed = bytes.fromhex(extra_data[2:]).decode("utf-8", errors="replace")
        except ValueError:
            ed = ""
    ed_l = ed.lower()
    if m == "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97" or "titan" in ed_l:
        return "Titan"
    if m == "0x396343362be2a4da1ce0c1c210945346fb82aa49" or "quasar" in ed_l:
        return "Quasar"
    if m == "0xdadb0d80178819f2319190d340ce9a924f783711" or "buildernet" in ed_l:
        return "BuilderNet"
    if m == "0xfb74767c1ce1aada0a0e114441173b57f8c1571b" or "eureka" in ed_l:
        return "Eureka"
    if m == "0x85c2e985a4fb5c3ff25ee27ee424abd851e4cb33" or "bombora" in ed_l:
        return "Bombora"
    if m == "0x7122182f93c5a15f8a578874fc326ffaf26a7dde" or "btcs" in ed_l:
        return "BTCS_BuilderPlus"
    if m == "0x95222290dd7278aa3ddd389cc1e1d165cc4bafe5" or "beaver" in ed_l:
        return "Beaverbuild"
    if m == "0x1f9090aae28b8a3dceadf281b0f12828e676c326" or "rsync" in ed_l:
        return "rsync"
    clean_ed = "".join(ch for ch in ed if 32 <= ord(ch) < 127).strip()
    if clean_ed:
        return f"Other_Vanilla({clean_ed[:30]})"
    return f"Other_Vanilla({m[:10]})"


def token_to_eth_wei(
    token: str,
    raw_amount: int,
    ref_prices: Optional[Dict[str, Any]],
) -> Tuple[int, bool]:
    """
    Convert a token raw integer amount to ETH wei using strictly on-chain `ref_prices`.
    NEVER uses hardcoded fallback prices! If `ref_prices` is None for a non-WETH token,
    returns `(0, True)`.
    """
    t = normalize_addr(token)
    if t == WETH:
        return (raw_amount, False)
    if raw_amount == 0 or not ref_prices:
        return (0, True)

    eth_usd_raw = ref_prices.get("eth_usd")
    wbtc_eth_raw = ref_prices.get("wbtc_eth")
    if eth_usd_raw is None or wbtc_eth_raw is None:
        raise ValueError(f"Invalid ref_prices (missing eth_usd/wbtc_eth): {ref_prices!r}")
    eth_usd = Decimal(str(eth_usd_raw))
    wbtc_eth = Decimal(str(wbtc_eth_raw))
    if eth_usd <= 0 or wbtc_eth <= 0:
        raise ValueError(f"Invalid non-positive ref_prices: {ref_prices!r}")

    if t in USD_STABLES_6:
        wei = int((Decimal(raw_amount) * Decimal(10**12) / eth_usd).to_integral_value())
        return (wei, True)
    if t in USD_STABLES_18:
        wei = int((Decimal(raw_amount) / eth_usd).to_integral_value())
        return (wei, True)
    if t in BTC_TOKENS_8:
        wei = int((Decimal(raw_amount) * Decimal(10**10) * wbtc_eth).to_integral_value())
        return (wei, True)
    return (0, True)


# ---------------------------------------------------------------------------
# Rust-Derived Coverage Policy Loader (Pure Python JSON, ZERO TypeScript)
# ---------------------------------------------------------------------------
def _resolve_venues_root(
    venues_root: Optional[Union[str, Path]],
    release_dir: Optional[Union[str, Path]],
) -> Path:
    def _check_dir(p: Path) -> Optional[Path]:
        if (p / "selector-native").is_dir():
            return (p / "selector-native").resolve()
        if p.is_dir() and any(
            _FAMILY_DIR_RE.match(entry.name) and entry.is_dir()
            for entry in p.iterdir()
        ):
            return p.resolve()
        return None

    if venues_root is not None:
        p = Path(venues_root)
        found = _check_dir(p)
        if found is not None:
            return found
        raise FileNotFoundError(
            f"venues_root '{venues_root}' does not contain selector-*-family directories"
        )

    candidates: List[Path] = []
    if release_dir is not None:
        r = Path(release_dir)
        candidates.extend([
            r / "venues" / "selector-native",
            r / "selector-native",
            r.parent / "venues" / "selector-native",
        ])
    repo_root = Path(__file__).resolve().parent.parent
    candidates.extend([
        repo_root / "venues" / "selector-native",
        repo_root / "listener" / "src" / "searcher" / "venues" / "selector-native",
    ])

    for cand in candidates:
        if cand.is_dir():
            found = _check_dir(cand)
            if found is not None:
                return found

    raise FileNotFoundError(
        "Unable to locate selector-native venues directory; tried: "
        + ", ".join(str(c) for c in candidates)
    )


def _walk_exact_addresses(obj: Any, out: Set[str], skip_keys: FrozenSet[str] = frozenset()) -> None:
    if isinstance(obj, str):
        if _HEX_ADDR_RE.match(obj):
            out.add(obj.lower())
    elif isinstance(obj, list):
        for item in obj:
            _walk_exact_addresses(item, out, skip_keys)
    elif isinstance(obj, dict):
        for k, v in obj.items():
            if k in skip_keys:
                continue
            _walk_exact_addresses(v, out, skip_keys)


def _load_candidate_instances(path: Path) -> Dict[str, FrozenSet[str]]:
    st = path.stat()
    cache_key = (str(path.resolve()), st.st_size, st.st_mtime_ns)
    cached = _CATALOG_CACHE.get(cache_key)
    if cached is not None:
        return cached

    tmp: Dict[str, Set[str]] = defaultdict(set)
    opener = gzip.open if str(path).endswith(".gz") else open
    with opener(path, "rt", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            obj = json.loads(line)
            sel = normalize_hex(obj.get("selector"))
            for key in ("poolAddress", "target", "pool"):
                val = obj.get(key)
                if isinstance(val, str) and _HEX_ADDR_RE.match(val):
                    al = val.lower()
                    if sel and _HEX_SEL_RE.match(sel):
                        tmp[al].add(sel)
                    else:
                        tmp.setdefault(al, set())
    frozen = {k: frozenset(v) for k, v in tmp.items()}
    _CATALOG_CACHE[cache_key] = frozen
    return frozen


def _find_activation_file(release_dir: Path) -> Optional[Path]:
    for rel in (
        Path("acceptance") / "activation.json",
        Path("sealed-acceptance") / "acceptance" / "activation.json",
        Path("selector-activation.json"),
        Path("activation.json"),
    ):
        cand = release_dir / rel
        if cand.is_file():
            return cand
    return None


def _find_candidate_instances_file(
    release_dir: Optional[Path],
    candidate_instances_path: Optional[Union[str, Path]],
    include_default_catalog: bool,
) -> Optional[Path]:
    if candidate_instances_path is not None:
        if str(candidate_instances_path) == "":
            return None
        p = Path(candidate_instances_path)
        if not p.is_file():
            raise FileNotFoundError(f"candidate_instances_path not found: {p}")
        return p.resolve()

    if release_dir is not None:
        for rel in (
            Path("tables") / "edges" / "candidate-instances.ndjson.gz",
            Path("runtime-input") / "candidate-instances.ndjson.gz",
            Path("sealed-acceptance") / "runtime-input" / "candidate-instances.ndjson.gz",
            Path("sealed-acceptance") / "acceptance" / "tables" / "edges" / "candidate-instances.ndjson.gz",
        ):
            cand = release_dir / rel
            if cand.is_file():
                return cand.resolve()

    if include_default_catalog:
        default_p = Path(DEFAULT_CANDIDATE_INSTANCES_PATH)
        if default_p.is_file():
            return default_p.resolve()

    return None


def load_rust_coverage_policy(
    venues_root: Optional[Union[str, Path]] = None,
    release_dir: Optional[Union[str, Path]] = None,
    candidate_instances_path: Optional[Union[str, Path]] = None,
    include_default_catalog: bool = True,
) -> Dict[str, Any]:
    """
    Pure-Python Rust-derived coverage & call-folding policy loader.

    Mirrors `crates/mev-selector-vm/src/definition.rs` (`SelectorNativeCatalog::load_from_dir`
    & `build_call_folding_policy`) and `crates/mev-bin/src/bootstrap.rs` (`activation.json`
    `activeSelectors`) directly from JSON files — ZERO TypeScript dependency!
    """
    resolved_venues = _resolve_venues_root(venues_root, release_dir)
    resolved_release = Path(release_dir).resolve() if release_dir is not None else None

    enabled_selectors: Dict[str, Dict[str, str]] = {}
    disabled_selectors: Dict[str, Dict[str, str]] = {}
    funding_selectors: Dict[str, Dict[str, str]] = {}
    wrapper_targets: Set[str] = set()
    wrapper_targets_by_address: Dict[str, Set[str]] = defaultdict(set)
    stateless_routers: Set[str] = set()
    internal_sub_selectors: Set[str] = set()
    internal_sub_selectors_by_family: Dict[str, Set[str]] = defaultdict(set)
    touched_scope_targets: Dict[str, Set[str]] = defaultdict(set)

    family_dirs = sorted(
        entry for entry in resolved_venues.iterdir()
        if entry.is_dir() and _FAMILY_DIR_RE.match(entry.name)
    )
    if not family_dirs:
        raise FileNotFoundError(
            f"No selector-*-family directories found in {resolved_venues}"
        )

    for family_dir in family_dirs:
        m = _FAMILY_DIR_RE.match(family_dir.name)
        assert m is not None
        hex_tag = m.group(1).lower()
        def_path = family_dir / f"selector-{hex_tag}.json"
        if not def_path.is_file():
            continue
        with open(def_path, "r", encoding="utf-8") as fh:
            raw_def = json.load(fh)
        if not isinstance(raw_def, dict):
            continue

        sel = normalize_hex(raw_def.get("selector") or f"0x{hex_tag}")
        if not _HEX_SEL_RE.match(sel):
            continue
        domain = str(raw_def.get("domain") or "swap").strip().lower()

        act_obj = raw_def.get("activation")
        if not isinstance(act_obj, dict):
            prod = raw_def.get("production")
            if isinstance(prod, dict) and isinstance(prod.get("activation"), dict):
                act_obj = prod.get("activation")
        is_enabled = bool(act_obj.get("enabled", False)) if isinstance(act_obj, dict) else False

        if domain == "funding":
            if is_enabled:
                funding_selectors[sel] = {"selector": sel, "domain": domain, "status": "enabled"}
            else:
                disabled_selectors[sel] = {"selector": sel, "domain": domain, "status": "disabled"}
        elif is_enabled:
            enabled_selectors[sel] = {"selector": sel, "domain": domain, "status": "enabled"}
        else:
            disabled_selectors[sel] = {"selector": sel, "domain": domain, "status": "disabled"}

        # Folding policy: matches crates/mev-selector-vm/src/definition.rs:build_call_folding_policy
        if domain != "funding":
            ts = raw_def.get("touchedScopes")
            if isinstance(ts, dict):
                for r in ts.get("statelessRouters") or []:
                    if isinstance(r, str) and _HEX_ADDR_RE.match(r):
                        stateless_routers.add(r.lower())
                for w in ts.get("wrapperTargets") or []:
                    if isinstance(w, str) and _HEX_ADDR_RE.match(w):
                        wl = w.lower()
                        wrapper_targets.add(wl)
                        wrapper_targets_by_address[wl].add(sel)
                for sub in ts.get("internalSubSelectors") or []:
                    if isinstance(sub, str) and _HEX_SEL_RE.match(sub):
                        sl = sub.lower()
                        internal_sub_selectors.add(sl)
                        internal_sub_selectors_by_family[sel].add(sl)

                # Extract exact 20-byte touchedScopes target addresses (excluding statelessRouters)
                ts_addrs: Set[str] = set()
                _walk_exact_addresses(ts, ts_addrs, skip_keys=frozenset({"statelessRouters"}))
                for addr in ts_addrs:
                    touched_scope_targets[addr].add(sel)

            ot = raw_def.get("oracleTouch")
            if isinstance(ot, dict):
                for r in ot.get("statelessRouters") or []:
                    if isinstance(r, str) and _HEX_ADDR_RE.match(r):
                        stateless_routers.add(r.lower())

        # Also harvest touched.json logScopes addresses when present
        touched_json_path = family_dir / "touched.json"
        if touched_json_path.is_file():
            with open(touched_json_path, "r", encoding="utf-8") as fh:
                tj = json.load(fh)
            if isinstance(tj, dict):
                tj_addrs: Set[str] = set()
                _walk_exact_addresses(tj, tj_addrs, skip_keys=frozenset({"statelessRouters"}))
                for addr in tj_addrs:
                    touched_scope_targets[addr].add(sel)

    # Optional release-dir `activeSelectors` / ready manifest
    active_selectors: Optional[List[str]] = None
    activation_path: Optional[Path] = None
    if resolved_release is not None:
        activation_path = _find_activation_file(resolved_release)
        if activation_path is not None:
            with open(activation_path, "r", encoding="utf-8") as fh:
                act_doc = json.load(fh)
            arr = act_doc.get("activeSelectors")
            if isinstance(arr, list):
                active_selectors = sorted({
                    normalize_hex(item)
                    for item in arr
                    if isinstance(item, str) and _HEX_SEL_RE.match(item.strip())
                })

    # Covered target pools = touchedScopes targets U candidate-instances.ndjson.gz
    covered_targets: Dict[str, Set[str]] = {
        addr: set(sels) for addr, sels in touched_scope_targets.items()
    }
    cand_path = _find_candidate_instances_file(
        resolved_release, candidate_instances_path, include_default_catalog
    )
    if cand_path is not None:
        catalog_targets = _load_candidate_instances(cand_path)
        for addr, sels in catalog_targets.items():
            if addr in covered_targets:
                covered_targets[addr].update(sels)
            else:
                covered_targets[addr] = set(sels)

    known_venue_selectors: Set[str] = (
        set(enabled_selectors.keys())
        | set(funding_selectors.keys())
        | set(active_selectors or [])
    )

    return {
        "venues_root": str(resolved_venues),
        "release_dir": str(resolved_release) if resolved_release is not None else None,
        "activation_path": str(activation_path) if activation_path is not None else None,
        "candidate_instances_path": str(cand_path) if cand_path is not None else None,
        "family_count": len(enabled_selectors) + len(disabled_selectors) + len(funding_selectors),
        "enabled_selectors": enabled_selectors,
        "disabled_selectors": disabled_selectors,
        "funding_selectors": funding_selectors,
        "active_selectors": active_selectors,
        "known_venue_selectors": known_venue_selectors,
        "wrapper_targets": wrapper_targets,
        "wrapper_targets_by_address": dict(wrapper_targets_by_address),
        "stateless_routers": stateless_routers,
        "internal_sub_selectors": internal_sub_selectors,
        "internal_sub_selectors_by_family": dict(internal_sub_selectors_by_family),
        "touched_scope_targets": dict(touched_scope_targets),
        "covered_targets": covered_targets,
        "shared_singletons": SHARED_SINGLETONS | frozenset(stateless_routers),
    }


def make_empty_policy() -> Dict[str, Any]:
    """Minimal valid policy dict for synthetic unit tests."""
    return {
        "venues_root": "",
        "release_dir": None,
        "activation_path": None,
        "candidate_instances_path": None,
        "family_count": 0,
        "enabled_selectors": {},
        "disabled_selectors": {},
        "funding_selectors": {},
        "active_selectors": None,
        "known_venue_selectors": set(),
        "wrapper_targets": set(),
        "wrapper_targets_by_address": {},
        "stateless_routers": set(),
        "internal_sub_selectors": set(),
        "internal_sub_selectors_by_family": {},
        "touched_scope_targets": {},
        "covered_targets": {},
        "shared_singletons": SHARED_SINGLETONS,
    }


# ---------------------------------------------------------------------------
# Hard 0-Wei Conservation Assertion
# ---------------------------------------------------------------------------
def assert_zero_wei_conservation(
    l0_totals: Dict[str, Any],
    l1_summary: Dict[str, Dict[str, Any]],
    context: str = "",
) -> None:
    """Hard invariant: sum of all 12 L1 buckets MUST equal L0 totals with strictly 0 wei drift."""
    exp_tx = int(l0_totals["tx_count"])
    exp_cb = parse_int_wei(l0_totals["coinbase_wei"])
    exp_pf = parse_int_wei(l0_totals["priority_fee_wei"])
    exp_tot = parse_int_wei(l0_totals["total_bribe_wei"])

    if exp_cb + exp_pf != exp_tot:
        raise AssertionError(
            f"L0 internal mismatch{' (' + context + ')' if context else ''}: "
            f"coinbase({exp_cb}) + priority({exp_pf}) != total({exp_tot})"
        )

    unknown_buckets = set(l1_summary.keys()) - set(L1_BUCKETS)
    if unknown_buckets:
        raise AssertionError(
            f"Unknown L1 buckets{' (' + context + ')' if context else ''}: {sorted(unknown_buckets)}"
        )

    sum_tx = 0
    sum_cb = 0
    sum_pf = 0
    sum_tot = 0
    for b in L1_BUCKETS:
        row = l1_summary.get(b)
        if not row:
            continue
        b_tx = int(row["tx_count"])
        b_cb = parse_int_wei(row["coinbase_wei"])
        b_pf = parse_int_wei(row["priority_fee_wei"])
        b_tot = parse_int_wei(row["total_bribe_wei"])
        if b_cb + b_pf != b_tot:
            raise AssertionError(
                f"L1 bucket {b} internal mismatch{' (' + context + ')' if context else ''}: "
                f"{b_cb} + {b_pf} != {b_tot}"
            )
        sum_tx += b_tx
        sum_cb += b_cb
        sum_pf += b_pf
        sum_tot += b_tot

    if (sum_tx != exp_tx) or (sum_cb != exp_cb) or (sum_pf != exp_pf) or (sum_tot != exp_tot):
        raise AssertionError(
            f"0-wei conservation FAILED{' (' + context + ')' if context else ''}: "
            f"tx {sum_tx}/{exp_tx}, "
            f"coinbase_wei {sum_cb}/{exp_cb} (diff={sum_cb - exp_cb}), "
            f"priority_fee_wei {sum_pf}/{exp_pf} (diff={sum_pf - exp_pf}), "
            f"total_bribe_wei {sum_tot}/{exp_tot} (diff={sum_tot - exp_tot})"
        )


# ---------------------------------------------------------------------------
# Core Per-Block Classifier (Census v3 Strict Rules + CP-0 Attribution)
# ---------------------------------------------------------------------------
def _prune_live_traces(traces: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """
    Prune all failed trace frames (status == 0) AND their entire descendant subtrees.
    Matches Census v3 failed-ancestor rule:
      fp == '' OR trace_address == fp OR trace_address.startswith(fp + ',')
    """
    if not traces:
        return []

    normalized: List[Tuple[str, Dict[str, Any]]] = []
    failed_prefixes: Set[str] = set()
    for tr in traces:
        ta = _normalize_trace_address(tr.get("trace_address"))
        status = int(tr.get("status", 1))
        if status == 0:
            failed_prefixes.add(ta)
        normalized.append((ta, tr))

    if not failed_prefixes:
        return [tr for _, tr in normalized]
    if "" in failed_prefixes:
        return []

    live: List[Dict[str, Any]] = []
    for ta, tr in normalized:
        if int(tr.get("status", 1)) == 0:
            continue
        if ta in failed_prefixes:
            continue
        # Walk ancestor prefixes of ta (e.g. "0,2,1" -> "0", "0,2")
        reverted = False
        idx = ta.find(",")
        while idx != -1:
            if ta[:idx] in failed_prefixes:
                reverted = True
                break
            idx = ta.find(",", idx + 1)
        if not reverted:
            live.append(tr)
    return live


def _extract_tx_pools(
    logs: Sequence[Dict[str, Any]],
    live_traces: Sequence[Dict[str, Any]],
    eoa: str,
    bot: str,
    miner: str,
    shared_singletons: FrozenSet[str],
) -> Tuple[Dict[str, str], Set[str], Set[str], int, List[str]]:
    """
    Extract canonical pool identifiers (`<pool_address>:<pool_id>` for singletons,
    `<pool_address>` for regular pools) and protocol-derived PropAMM pools.
    ZERO hardcoded maker pool addresses!

    Returns:
      (pool_protocols, public_swap_pools, propamm_pools, extended_swap_count, census_swap_pools)
    """
    pool_protocols: Dict[str, str] = {}
    public_swap_pools: Set[str] = set()
    propamm_pools: Set[str] = set()
    census_swap_pools: Set[str] = set()
    ext_swap_count = 0

    for log in logs:
        addr = normalize_addr(log.get("log_address") or log.get("address"))
        topics = [normalize_hex(t) for t in (log.get("topics") or [])]
        data = normalize_hex(log.get("data"))

        # Ekubo Core anonymous Swapped log (0 topics, 234 hex chars, poolId at [42:106])
        if addr == EKUBO_CORE and len(topics) == 0 and len(data) == 234 and data.startswith("0x"):
            pid = "0x" + data[42:106]
            key = f"{EKUBO_CORE}:{pid}"
            pool_protocols[key] = "Ekubo"
            public_swap_pools.add(key)
            ext_swap_count += 1
            continue

        if not topics:
            continue
        t0 = topics[0]

        if t0 == PROPAMM_TOPIC:
            if addr:
                propamm_pools.add(addr)
                pool_protocols.setdefault(addr, "PropAMM_Event")
                census_swap_pools.add(addr)
                ext_swap_count += 1
            continue

        if t0 in SWAP_TOPIC_PROTOCOLS:
            proto = SWAP_TOPIC_PROTOCOLS[t0]
            ext_swap_count += 1
            if t0 == UNIV4_SWAP_TOPIC and addr == UNIV4_POOL_MANAGER and len(topics) >= 2:
                key = f"{UNIV4_POOL_MANAGER}:{topics[1]}"
            elif t0 == BALANCER_V2_SWAP_TOPIC and addr == BALANCER_V2_VAULT and len(topics) >= 2:
                key = f"{BALANCER_V2_VAULT}:{topics[1]}"
            elif t0 == BALANCER_V3_SWAP_TOPIC and addr == BALANCER_V3_VAULT and len(topics) >= 2:
                key = f"{BALANCER_V3_VAULT}:{_topic_to_addr(topics[1])}"
            else:
                key = addr

            if key:
                pool_protocols[key] = proto
                public_swap_pools.add(key)
                if t0 in CENSUS_SWAP_TOPICS:
                    census_swap_pools.add(key)

    # Protocol-derived PropAMM calls: selector 0x9908fc8b or 0xe24f0884
    for tr in live_traces:
        c_type = (tr.get("call_type") or "").lower()
        if c_type != "call":
            continue
        inp = normalize_hex(tr.get("input"))
        if len(inp) < 10:
            continue
        sel = inp[:10]
        if sel in PROPAMM_SELECTOR_LABELS:
            target = normalize_addr(tr.get("to_address"))
            if target and target not in (eoa, bot, miner) and target not in shared_singletons:
                propamm_pools.add(target)
                pool_protocols[target] = PROPAMM_SELECTOR_LABELS[sel]

    return (
        pool_protocols,
        public_swap_pools,
        propamm_pools,
        ext_swap_count,
        sorted(census_swap_pools),
    )


def _compute_actor_flows(
    actors: Set[str],
    live_traces: Sequence[Dict[str, Any]],
    logs: Sequence[Dict[str, Any]],
    miner: str,
    coinbase_wei: int,
) -> Dict[str, Any]:
    """
    Compute exact arbitrary-precision ETH + WETH + ERC-20 flows for an actor set `A`.
    Returns exact Census v3 conservation inputs and surplus metrics.
    """
    eth_in = 0
    eth_out_non_miner = 0
    eth_bribe_by_actor = 0

    for tr in live_traces:
        t_type = (tr.get("trace_type") or "").lower()
        c_type = (tr.get("call_type") or "").lower()
        if not (t_type == "suicide" or c_type == "call"):
            continue
        val = parse_int_wei(tr.get("value"))
        if val <= 0:
            continue
        frm = normalize_addr(tr.get("from_address"))
        to = normalize_addr(tr.get("to_address"))
        to_in = to in actors
        frm_in = frm in actors
        if to_in and not frm_in:
            eth_in += val
        if frm_in and not to_in and to != miner:
            eth_out_non_miner += val
        if frm_in and to == miner:
            eth_bribe_by_actor += val

    tok_in: Dict[str, int] = defaultdict(int)
    tok_out: Dict[str, int] = defaultdict(int)

    for log in logs:
        topics = [normalize_hex(t) for t in (log.get("topics") or [])]
        if len(topics) < 2:
            continue
        addr = normalize_addr(log.get("log_address") or log.get("address"))
        t0 = topics[0]
        data = normalize_hex(log.get("data"))
        if len(topics) == 3 and t0 == TRANSFER_TOPIC:
            val = _parse_u256_word(data)
            if val is None or val == 0:
                continue
            frm = _topic_to_addr(topics[1])
            to = _topic_to_addr(topics[2])
            frm_in = frm in actors
            to_in = to in actors
            if to_in and not frm_in:
                tok_in[addr] += val
            elif frm_in and not to_in:
                tok_out[addr] += val
        elif addr == WETH and t0 == WETH_DEPOSIT_TOPIC:
            val = _parse_u256_word(data)
            if val is None or val == 0:
                continue
            who = _topic_to_addr(topics[1])
            if who in actors:
                tok_in[WETH] += val
        elif addr == WETH and t0 == WETH_WITHDRAW_TOPIC:
            val = _parse_u256_word(data)
            if val is None or val == 0:
                continue
            who = _topic_to_addr(topics[1])
            if who in actors:
                tok_out[WETH] += val

    weth_in = tok_in.get(WETH, 0)
    weth_out = tok_out.get(WETH, 0)
    weth_net = weth_in - weth_out

    neg_cnt = 0
    pos_cnt = 0
    non_weth_nets: Dict[str, int] = {}
    pos_non_weth: Dict[str, int] = {}

    all_tokens = set(tok_in.keys()) | set(tok_out.keys())
    for tok in all_tokens:
        if tok == WETH:
            continue
        t_in = tok_in.get(tok, 0)
        t_out = tok_out.get(tok, 0)
        net = t_in - t_out
        if net != 0:
            non_weth_nets[tok] = net
        if net < 0:
            tol = max(100, t_in // 10000)
            if not (t_in > 0 and (-net) <= tol):
                neg_cnt += 1
        elif net > 0:
            tol = max(100, t_out // 10000)
            if not (t_out > 0 and net <= tol):
                pos_cnt += 1
                pos_non_weth[tok] = net

    eth_pre = eth_in - eth_out_non_miner + weth_net
    eth_bribe_singleton = coinbase_wei - eth_bribe_by_actor
    eth_weth_in = eth_in + weth_in
    eth_weth_out = eth_out_non_miner + weth_out
    eth_rt = (eth_weth_in > 0) and (eth_weth_out > 0)

    eth_non_neg = (eth_pre >= 0) or (
        eth_weth_in > 0 and (-eth_pre) <= max(10**12, eth_weth_in // 10000)
    )
    eth_gross_surplus = eth_pre + eth_bribe_singleton
    strict_pos_surplus = (eth_gross_surplus > 0) or (pos_cnt >= 1)

    return {
        "eth_in": eth_in,
        "eth_out_non_miner": eth_out_non_miner,
        "eth_bribe_by_actor": eth_bribe_by_actor,
        "eth_bribe_singleton": eth_bribe_singleton,
        "weth_in": weth_in,
        "weth_out": weth_out,
        "weth_net": weth_net,
        "eth_pre": eth_pre,
        "eth_gross_surplus": eth_gross_surplus,
        "eth_rt": eth_rt,
        "eth_non_neg": eth_non_neg,
        "neg_cnt": neg_cnt,
        "pos_cnt": pos_cnt,
        "strict_pos_surplus": strict_pos_surplus,
        "non_weth_nets": non_weth_nets,
        "pos_non_weth": pos_non_weth,
    }


def _classify_protocol_gaps(
    live_traces: Sequence[Dict[str, Any]],
    exp_actors: Set[str],
    bot: str,
    eoa: str,
    miner: str,
    policy: Dict[str, Any],
) -> Tuple[List[Dict[str, Any]], List[Tuple[str, str, str]]]:
    """
    6-tier call-tree protocol coverage classification (deduped per (tx_hash, status, selector)).

    Returns:
      - `deduped_gaps`: list of `{status, selector, sample_target, targets, covered_by_selectors}`
      - `raw_targets`: list of `(status, selector, target)` for per-target census aggregation
    """
    wrapper_targets: Set[str] = policy["wrapper_targets"]
    stateless_routers: Set[str] = policy["stateless_routers"]
    internal_subs_by_family: Dict[str, Set[str]] = policy["internal_sub_selectors_by_family"]
    known_venue_selectors: Set[str] = policy["known_venue_selectors"]
    disabled_selectors: Dict[str, Any] = policy["disabled_selectors"]
    covered_targets: Dict[str, Set[str]] = policy["covered_targets"]

    tx_called_sels: Set[str] = set()
    ext_calls: Set[Tuple[str, str, str]] = set()
    for tr in live_traces:
        c_type = (tr.get("call_type") or "").lower()
        if c_type != "call":
            continue
        inp = normalize_hex(tr.get("input"))
        if len(inp) < 10:
            continue
        sel = inp[:10]
        tx_called_sels.add(sel)
        target = normalize_addr(tr.get("to_address"))
        if not target or target in (bot, eoa, miner):
            continue
        if sel in ERC20_PLUMBING_SELECTORS:
            continue
        caller = normalize_addr(tr.get("from_address"))
        ext_calls.add((sel, target, caller))

    active_internal_subs: Set[str] = set()
    for parent_sel, subs in internal_subs_by_family.items():
        if parent_sel in tx_called_sels:
            active_internal_subs.update(subs)

    by_status_sel: Dict[Tuple[str, str], Dict[str, Any]] = {}
    raw_targets: Set[Tuple[str, str, str]] = set()

    for sel, target, caller in sorted(ext_calls):
        if target in wrapper_targets:
            status = "FOLDED_WRAPPER_TARGET"
        elif target in stateless_routers:
            status = "FOLDED_STATELESS_ROUTER"
        elif sel in active_internal_subs:
            status = "FOLDED_INTERNAL_SUB_SELECTOR"
        elif sel in known_venue_selectors:
            status = "COVERED_ENABLED"
        elif not (caller in exp_actors or caller in stateless_routers or caller in wrapper_targets):
            status = "FOLDED_NESTED_SUBCALL"
        elif target in covered_targets:
            status = "SAME_POOL_ALT_SELECTOR"
        elif sel in disabled_selectors:
            status = "COVERED_DISABLED"
        else:
            status = "TRUE_UNCOVERED_GAP"

        raw_targets.add((status, sel, target))
        key = (status, sel)
        cur = by_status_sel.get(key)
        if cur is None:
            cur = {
                "status": status,
                "selector": sel,
                "sample_target": target,
                "targets": set(),
                "covered_by_selectors": set(),
            }
            by_status_sel[key] = cur
        cur["targets"].add(target)
        cov_sels = covered_targets.get(target)
        if cov_sels:
            cur["covered_by_selectors"].update(cov_sels)

    deduped = [
        {
            "status": item["status"],
            "selector": item["selector"],
            "sample_target": item["sample_target"],
            "targets": sorted(item["targets"]),
            "covered_by_selectors": sorted(item["covered_by_selectors"]),
        }
        for _, item in sorted(by_status_sel.items())
    ]
    return deduped, sorted(raw_targets)


def _detect_same_block_cross_tx_loops(
    candidates: List[Dict[str, Any]],
    block_number: int,
) -> List[Dict[str, Any]]:
    """
    Form C: Same-block cross-tx / multi-EOA closed-loop pairing.
    Strictly matches Census v3 (`postprocess_census_v3.mjs:L76-159`).
    """
    if len(candidates) < 2 or not any(c["is_l0_primary"] for c in candidates):
        return []

    ordered = sorted(candidates, key=lambda c: c["tx_index"])
    used: Set[int] = set()
    pairs: List[Dict[str, Any]] = []

    for i in range(len(ordered)):
        if i in used:
            continue
        a = ordered[i]
        best_j = -1
        best_info: Optional[Dict[str, Any]] = None

        for j in range(i + 1, len(ordered)):
            if j in used:
                continue
            b = ordered[j]
            if not a["is_l0_primary"] and not b["is_l0_primary"]:
                continue

            same_bot = a["bot"] == b["bot"]
            same_eoa = a["eoa"] == b["eoa"]
            shared_pools = sorted(a["swap_pools"] & b["swap_pools"])
            if not same_bot and not same_eoa and not shared_pools:
                continue

            all_toks = set(a["nets"].keys()) | set(b["nets"].keys())
            matched_tok: Optional[str] = None
            matched_amt_a = 0
            matched_amt_b = 0
            neg_count = 0
            pos_count = 0
            worst_rel_err = 0.0

            for tok in all_toks:
                na = a["nets"].get(tok, 0)
                nb = b["nets"].get(tok, 0)
                s = na + nb
                scale = max(abs(na), abs(nb))
                tol = max(1000, scale // 1000)  # 0.1% exact conservation

                if (na > 0 and nb < 0) or (na < 0 and nb > 0):
                    if abs(s) <= tol:
                        if matched_tok is None or scale > max(abs(matched_amt_a), abs(matched_amt_b)):
                            matched_tok = tok
                            matched_amt_a = na
                            matched_amt_b = nb
                            worst_rel_err = float((abs(s) * 1_000_000) // (scale if scale > 0 else 1)) / 1e6
                    elif s < -tol:
                        neg_count += 1
                    elif s > tol:
                        pos_count += 1
                else:
                    if s < -tol:
                        neg_count += 1
                    elif s > tol:
                        pos_count += 1

            if matched_tok is None or neg_count > 0:
                continue
            combined_eth_pre = a["eth_pre"] + b["eth_pre"]
            if combined_eth_pre < -1_000_000_000_000:
                continue
            if combined_eth_pre <= 0 and pos_count == 0:
                continue

            if not same_eoa and same_bot:
                sub_type = "DIFF_EOA_SAME_BOT"
            elif not same_eoa and not same_bot:
                sub_type = "DIFF_EOA_DIFF_BOT_SHARED_POOL"
            else:
                sub_type = "SAME_EOA_CROSS_TX"

            combined_cb = a["coinbase_wei"] + b["coinbase_wei"]
            combined_pf = a["priority_fee_wei"] + b["priority_fee_wei"]
            combined_bribe = combined_cb + combined_pf
            if combined_cb > 0 and combined_pf > 0:
                pay_channel = "COINBASE_AND_PRIORITY"
            elif combined_cb > 0:
                pay_channel = "COINBASE_ONLY"
            else:
                pay_channel = "PRIORITY_FEE_ONLY"

            bribe_mode = "BOTH_BRIBED" if (a["is_l0_primary"] and b["is_l0_primary"]) else "CLOSING_LEG_BRIBED"
            gap_idx = b["tx_index"] - a["tx_index"]
            pattern = "ADJACENT_SPLIT_LOOP" if gap_idx == 1 else "SANDWICH_OR_SEPARATED"

            score = (
                (8 if same_bot else 0)
                + (4 if same_eoa else 0)
                + (2 if (a["is_l0_primary"] and b["is_l0_primary"]) else 0)
                + (1 if shared_pools else 0)
            )
            if (
                best_info is None
                or score > best_info["_score"]
                or (score == best_info["_score"] and combined_bribe > best_info["_combined_bribe"])
            ):
                best_j = j
                best_info = {
                    "_score": score,
                    "_combined_bribe": combined_bribe,
                    "block_number": block_number,
                    "sub_type": sub_type,
                    "payment_channel": pay_channel,
                    "bribe_mode": bribe_mode,
                    "pattern": pattern,
                    "tx_idx_gap": gap_idx,
                    "tx_a_hash": a["tx_hash"],
                    "tx_a_index": a["tx_index"],
                    "eoa_a": a["eoa"],
                    "bot_a": a["bot"],
                    "cb_a": a["callback_bucket"],
                    "promoted_from_l1_a": a["l1_bucket"],
                    "channel_a": a["payment_channel"],
                    "is_l0_a": a["in_l0"],
                    "coinbase_a_wei": str(a["coinbase_wei"]),
                    "priority_fee_a_wei": str(a["priority_fee_wei"]),
                    "tx_b_hash": b["tx_hash"],
                    "tx_b_index": b["tx_index"],
                    "eoa_b": b["eoa"],
                    "bot_b": b["bot"],
                    "cb_b": b["callback_bucket"],
                    "promoted_from_l1_b": b["l1_bucket"],
                    "channel_b": b["payment_channel"],
                    "is_l0_b": b["in_l0"],
                    "coinbase_b_wei": str(b["coinbase_wei"]),
                    "priority_fee_b_wei": str(b["priority_fee_wei"]),
                    "combined_coinbase_wei": str(combined_cb),
                    "combined_priority_fee_wei": str(combined_pf),
                    "combined_bribe_wei": str(combined_bribe),
                    "combined_eth_surplus_wei": str(combined_eth_pre),
                    "matched_token": matched_tok,
                    "amt_a_raw": str(matched_amt_a),
                    "amt_b_raw": str(matched_amt_b),
                    "closure_rel_err": round(worst_rel_err, 6),
                    "shared_pools": shared_pools,
                }

        if best_j >= 0 and best_info is not None:
            used.add(i)
            used.add(best_j)
            best_info.pop("_score", None)
            best_info.pop("_combined_bribe", None)
            pairs.append(best_info)

    pairs.sort(key=lambda p: parse_int_wei(p["combined_bribe_wei"]), reverse=True)
    return pairs


def classify_block(
    block_export: Dict[str, Any],
    policy: Dict[str, Any],
    ref_prices: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Classify all transactions in one normalized `block_export` (from `reth_exporter.export_block`
    or `reth_exporter.load_parquet_blocks`) under locked Census v3 strict rules + CP-0 orthogonal
    attribution tags.

    Returns a `competitor-block/v1` dict passing the 0-wei L0/L1 hard conservation assertion.
    """
    if ref_prices is not None:
        # Validate ref_prices immediately (fail fast on malformed/non-positive values)
        if not isinstance(ref_prices, dict):
            raise ValueError(f"ref_prices must be dict or None, got {type(ref_prices).__name__}")
        eu = ref_prices.get("eth_usd")
        we = ref_prices.get("wbtc_eth")
        if eu is None or we is None or float(eu) <= 0 or float(we) <= 0:
            raise ValueError(f"Invalid ref_prices: {ref_prices!r}")

    raw_meta = block_export.get("block_meta") or {}
    rows_raw = block_export.get("rows") or []

    block_number = int(raw_meta.get("block_number") or (rows_raw[0]["block_number"] if rows_raw else 0))
    block_hash = normalize_hex(raw_meta.get("block_hash") or (rows_raw[0].get("block_hash") if rows_raw else ""))
    parent_hash = normalize_hex(raw_meta.get("parent_hash") or "")
    miner = normalize_addr(raw_meta.get("miner") or (rows_raw[0].get("miner") if rows_raw else ZERO_ADDR))
    extra_data = normalize_hex(raw_meta.get("extra_data") or "0x")
    timestamp = int(raw_meta.get("timestamp") or 0)
    base_fee_wei = parse_int_wei(
        raw_meta.get("base_fee_wei")
        if raw_meta.get("base_fee_wei") is not None
        else (rows_raw[0].get("base_fee_wei") if rows_raw else 0)
    )
    gas_used_blk = int(raw_meta.get("gas_used") or 0)
    gas_limit_blk = int(raw_meta.get("gas_limit") or 0)
    tx_count_blk = int(raw_meta.get("tx_count") if raw_meta.get("tx_count") is not None else len(rows_raw))

    builder = classify_builder(miner, extra_data)
    is_legacy21 = miner in LEGACY_21_BUILDERS

    shared_singletons: FrozenSet[str] = policy.get("shared_singletons") or (
        SHARED_SINGLETONS | frozenset(policy.get("stateless_routers") or ())
    )
    known_venue_selectors: Set[str] = set(policy.get("known_venue_selectors") or ())
    stateless_routers: Set[str] = set(policy.get("stateless_routers") or ())

    sorted_rows = sorted(rows_raw, key=lambda r: int(r.get("transaction_index", 0)))

    succeeded_txs = 0
    l0_tx_records: List[Dict[str, Any]] = []
    l0_by_hash: Dict[str, Dict[str, Any]] = {}
    xtx_candidates: List[Dict[str, Any]] = []
    tx_victim_index: Dict[int, Dict[str, Any]] = {}

    for row in sorted_rows:
        receipt_status = int(row.get("receipt_status", 0))
        tx_index = int(row.get("transaction_index", 0))
        tx_hash = normalize_hex(row.get("tx_hash"))

        if receipt_status != 1:
            tx_victim_index[tx_index] = {
                "tx_hash": tx_hash,
                "status": 0,
                "is_atomic_single": False,
                "to": normalize_addr(row.get("to_address")),
                "bot": "",
                "public_swap_pools": set(),
                "all_pools": set(),
                "swap_count": 0,
            }
            continue

        succeeded_txs += 1
        eoa = normalize_addr(row.get("from_address"))
        raw_to = normalize_addr(row.get("to_address"))
        tx_input = normalize_hex(row.get("input"))
        tx_val = parse_int_wei(row.get("value"))
        gas_used = int(row.get("gas_used") or 0)
        row_base_fee = parse_int_wei(row.get("base_fee_wei"), default=base_fee_wei)
        eff_gp = parse_int_wei(row.get("effective_gas_price_wei"), default=row_base_fee)
        if row.get("base_gas_cost_wei") is not None:
            base_gas_cost_wei = parse_int_wei(row.get("base_gas_cost_wei"))
        else:
            base_gas_cost_wei = gas_used * row_base_fee
        if row.get("priority_fee_wei") is not None:
            priority_fee_wei = parse_int_wei(row.get("priority_fee_wei"))
        else:
            priority_fee_wei = gas_used * max(0, eff_gp - row_base_fee)

        raw_traces = row.get("traces") or []
        logs = row.get("logs") or []

        # Failed-ancestor subtree pruning (live_traces)
        live_traces = _prune_live_traces(raw_traces)

        # Dual-channel builder payment (L0): coinbase_wei + priority_fee_wei > 0
        coinbase_wei = 0
        first_bribe_payer = ""
        for tr in live_traces:
            t_type = (tr.get("trace_type") or "").lower()
            c_type = (tr.get("call_type") or "").lower()
            if not (t_type == "suicide" or c_type == "call"):
                continue
            val = parse_int_wei(tr.get("value"))
            if val <= 0:
                continue
            to = normalize_addr(tr.get("to_address"))
            if to == miner:
                coinbase_wei += val
                if not first_bribe_payer:
                    first_bribe_payer = normalize_addr(tr.get("from_address"))

        bribe_payer = first_bribe_payer or eoa
        total_bribe_wei = coinbase_wei + priority_fee_wei

        # Log summaries
        swap_logs = 0
        propamm_logs = 0
        erc20_trf_logs = 0
        trf_and_weth_logs = 0
        has_lp_withdraw_log = False
        has_lp_mint_log = False
        has_v4_modify_liq = False
        has_cow_log = False
        is_nft_marketplace = False

        for log in logs:
            l_addr = normalize_addr(log.get("log_address") or log.get("address"))
            if l_addr == COW_SETTLEMENT:
                has_cow_log = True
            topics = [normalize_hex(t) for t in (log.get("topics") or [])]
            if not topics:
                continue
            t0 = topics[0]
            if t0 in CENSUS_SWAP_TOPICS:
                swap_logs += 1
            elif t0 == PROPAMM_TOPIC:
                propamm_logs += 1
            if len(topics) == 3 and t0 == TRANSFER_TOPIC:
                erc20_trf_logs += 1
                trf_and_weth_logs += 1
            elif len(topics) >= 2 and l_addr == WETH and t0 in (WETH_DEPOSIT_TOPIC, WETH_WITHDRAW_TOPIC):
                trf_and_weth_logs += 1
            if t0 in LP_WITHDRAW_TOPICS:
                has_lp_withdraw_log = True
            if t0 in LP_MINT_TOPICS:
                has_lp_mint_log = True
            if t0 == UNIV4_MODIFY_LIQ_TOPIC:
                has_v4_modify_liq = True
            if t0 == SEAPORT_ORDER_FULFILLED_TOPIC:
                is_nft_marketplace = True

        has_swap_or_prop_log = (swap_logs + propamm_logs) > 0

        # Non-L0 succeeded transaction (0 coinbase AND 0 priorityFee)
        if total_bribe_wei <= 0:
            zb_bot = raw_to if (raw_to and raw_to not in shared_singletons and raw_to != miner) else eoa
            pool_protocols, public_swap_pools, propamm_pools, ext_swap_cnt, census_swap_pools = _extract_tx_pools(
                logs, live_traces, eoa, zb_bot, miner, shared_singletons
            )
            tx_victim_index[tx_index] = {
                "tx_hash": tx_hash,
                "status": 1,
                "is_atomic_single": False,
                "to": raw_to,
                "bot": zb_bot,
                "public_swap_pools": public_swap_pools,
                "all_pools": set(pool_protocols.keys()),
                "swap_count": ext_swap_cnt,
            }
            # Zero-bribe frontrun candidate for Form C cross-tx pairing
            if raw_to and has_swap_or_prop_log and (1 <= trf_and_weth_logs <= 8):
                zb_actors = {a for a in (eoa, raw_to) if a and a not in shared_singletons and a != miner}
                if zb_actors:
                    zb_flows = _compute_actor_flows(zb_actors, live_traces, logs, miner, 0)
                    zb_non_weth = zb_flows["non_weth_nets"]
                    if 1 <= len(zb_non_weth) <= 3:
                        zb_eth_pre = (
                            zb_flows["eth_pre"]
                            if live_traces
                            else (zb_flows["weth_net"] - tx_val)
                        )
                        xtx_candidates.append({
                            "is_l0_primary": False,
                            "in_l0": False,
                            "tx_index": tx_index,
                            "tx_hash": tx_hash,
                            "eoa": eoa,
                            "bot": zb_bot,
                            "callback_bucket": "NO_BRIBE",
                            "l1_bucket": "ZERO_BRIBE_SWAP",
                            "payment_channel": "ZERO_BRIBE",
                            "coinbase_wei": 0,
                            "priority_fee_wei": 0,
                            "eth_pre": zb_eth_pre,
                            "nets": zb_non_weth,
                            "swap_pools": set(census_swap_pools) | public_swap_pools,
                        })
            continue

        # Trace-level callback & liquidation scan
        has_uni_cb = False
        has_other_dex_cb = False
        has_flash_cb = False
        has_liq = False
        first_cb_target = ""

        for tr in live_traces:
            c_type = (tr.get("call_type") or "").lower()
            if c_type != "call":
                continue
            inp = normalize_hex(tr.get("input"))
            if len(inp) < 10:
                continue
            sel = inp[:10]
            if sel in LIQ_SELECTORS:
                has_liq = True
            if sel in UNI_CALLBACKS:
                has_uni_cb = True
            if sel in OTHER_DEX_CALLBACKS:
                has_other_dex_cb = True
            if sel in FLASHLOAN_CALLBACKS:
                has_flash_cb = True
            if sel in ACTOR_CALLBACKS and not first_cb_target:
                to = normalize_addr(tr.get("to_address"))
                if to and to != miner and to not in shared_singletons:
                    first_cb_target = to

        has_actor_cb = has_uni_cb or has_other_dex_cb or has_flash_cb

        # Payment channel (3 mutually exclusive channels)
        if coinbase_wei > 0 and priority_fee_wei == 0:
            payment_channel = "COINBASE_ONLY"
        elif coinbase_wei > 0 and priority_fee_wei > 0:
            payment_channel = "COINBASE_AND_PRIORITY"
        else:
            payment_channel = "PRIORITY_FEE_ONLY"

        # Fast retail non-swap priority-fee path
        is_cow_hint = (raw_to == COW_SETTLEMENT) or (tx_input[:10] == "0x13d79a0b") or has_cow_log
        is_deep = (
            (coinbase_wei > 0)
            or has_swap_or_prop_log
            or (trf_and_weth_logs >= 3)
            or has_liq
            or has_actor_cb
            or is_cow_hint
        )
        if not is_deep:
            # Guaranteed coinbase_wei == 0 and priority_fee_wei > 0
            rec = {
                "tx_hash": tx_hash,
                "tx_index": tx_index,
                "eoa": eoa,
                "bot": eoa,
                "bribe_payer": eoa,
                "to": raw_to or None,
                "coinbase_wei": 0,
                "priority_fee_wei": priority_fee_wei,
                "total_bribe_wei": priority_fee_wei,
                "gas_used": gas_used,
                "base_gas_cost_wei": base_gas_cost_wei,
                "payment_channel": "PRIORITY_FEE_ONLY",
                "l1_bucket": "RETAIL_NON_SWAP_PRIORITY_TX",
                "callback_bucket": "NO_CALLBACK",
                "has_uni_cb": False,
                "is_deep": False,
                "is_eip7702_self_call": (raw_to == eoa),
                "treasury_rescued": False,
                "has_propamm": False,
                "propamm_logs": 0,
                "eth_settled": False,
                "eth_gross_wei": 0,
                "reentrant_cb_sels": [],
                "atomic_info": None,
            }
            l0_tx_records.append(rec)
            l0_by_hash[tx_hash] = rec
            tx_victim_index[tx_index] = {
                "tx_hash": tx_hash,
                "status": 1,
                "is_atomic_single": False,
                "to": raw_to,
                "bot": eoa,
                "public_swap_pools": set(),
                "all_pools": set(),
                "swap_count": 0,
            }
            continue

        # Deep MEV candidate path
        is_direct_miner_tip = (raw_to == miner and len(live_traces) == 1)
        is_builder_funding_0x41ff = ((not raw_to) and tx_input.startswith("0x41ff") and len(logs) == 0)
        is_cow_settlement = (
            (raw_to == COW_SETTLEMENT)
            or (tx_input[:10] == "0x13d79a0b")
            or has_cow_log
        )
        is_eip7702_self_call = (raw_to == eoa)

        # 3-column actor disambiguation (exact Census v3 priority)
        if is_builder_funding_0x41ff:
            bot = eoa
        elif not raw_to:
            bot = f"create:{tx_hash}"
        elif is_direct_miner_tip:
            bot = eoa
        elif is_cow_settlement:
            bot = COW_SETTLEMENT
        elif raw_to not in shared_singletons and raw_to != miner:
            bot = raw_to
        elif first_cb_target:
            bot = first_cb_target
        elif coinbase_wei > 0 and bribe_payer not in shared_singletons and bribe_payer != miner:
            bot = bribe_payer
        else:
            bot = eoa

        # Reentrant callbacks & known non-router venue calls & core_actors components
        reentrant_cb_sels_set: Set[str] = set()
        known_venue_pairs: Set[Tuple[str, str]] = set()
        cb_targets: Set[str] = set()
        created_addrs: Set[str] = set()
        transfer_from_sources: Set[str] = set()
        called_with_data: Set[str] = set()
        any_outflow_addrs: Set[str] = set()

        base_actors = {a for a in (eoa, bot, raw_to, bribe_payer) if a}

        for tr in live_traces:
            ta = _normalize_trace_address(tr.get("trace_address"))
            t_type = (tr.get("trace_type") or "").lower()
            c_type = (tr.get("call_type") or "").lower()
            frm = normalize_addr(tr.get("from_address"))
            to = normalize_addr(tr.get("to_address"))
            inp = normalize_hex(tr.get("input"))
            val = parse_int_wei(tr.get("value"))

            if (t_type == "suicide" or c_type == "call") and val > 0 and frm:
                any_outflow_addrs.add(frm)
            if t_type in ("create", "create2") and to:
                created_addrs.add(to)

            if c_type == "call" and len(inp) >= 10:
                sel = inp[:10]
                if to:
                    called_with_data.add(to)
                if ta != "" and to == bot and frm != bot and frm != eoa:
                    reentrant_cb_sels_set.add(sel)
                if sel in ACTOR_CALLBACKS and to:
                    cb_targets.add(to)
                if sel in known_venue_selectors and to and to not in stateless_routers:
                    known_venue_pairs.add((sel, to))
                if sel == "0x23b872dd" and len(inp) >= 138 and frm in base_actors:
                    src = "0x" + inp[34:74]
                    if _HEX_ADDR_RE.match(src):
                        transfer_from_sources.add(src)

        for log in logs:
            topics = [normalize_hex(t) for t in (log.get("topics") or [])]
            if len(topics) == 3 and topics[0] == TRANSFER_TOPIC:
                src = _topic_to_addr(topics[1])
                if src:
                    any_outflow_addrs.add(src)

        reentrant_cb_sels = sorted(reentrant_cb_sels_set)
        known_venue_call_cnt = len(known_venue_pairs)

        # 5-tier callback bucket (exact Census v3 priority)
        if has_uni_cb:
            cb_bucket = "UNI_CALLBACK"
        elif has_other_dex_cb:
            cb_bucket = "OTHER_KNOWN_DEX_CB"
        elif has_flash_cb:
            cb_bucket = "FLASHLOAN_CB_ONLY"
        elif reentrant_cb_sels:
            cb_bucket = "OTHER_REENTRANT_CB"
        else:
            cb_bucket = "NO_CALLBACK"

        # core_actors
        core_actors = {
            a for a in (base_actors | cb_targets | created_addrs | transfer_from_sources)
            if a and a != miner and a not in shared_singletons
        }

        # Form A passive_treasuries (4-constraint expansion)
        treasury_candidates: Set[str] = set()
        for log in logs:
            topics = [normalize_hex(t) for t in (log.get("topics") or [])]
            if len(topics) == 3 and topics[0] == TRANSFER_TOPIC:
                src = _topic_to_addr(topics[1])
                dst = _topic_to_addr(topics[2])
                if src in core_actors and dst:
                    treasury_candidates.add(dst)
        for tr in live_traces:
            t_type = (tr.get("trace_type") or "").lower()
            c_type = (tr.get("call_type") or "").lower()
            if (t_type == "suicide" or c_type == "call") and parse_int_wei(tr.get("value")) > 0:
                frm = normalize_addr(tr.get("from_address"))
                to = normalize_addr(tr.get("to_address"))
                if frm in core_actors and to:
                    treasury_candidates.add(to)

        passive_treasuries = sorted(
            dst for dst in treasury_candidates
            if dst
            and dst != miner
            and dst not in shared_singletons
            and dst not in core_actors
            and dst not in called_with_data
            and dst not in any_outflow_addrs
        )
        exp_actors = core_actors | set(passive_treasuries)

        # Unpaired LP withdrawal exclusion
        has_unpaired_lp_withdraw = (
            (has_lp_withdraw_log and not has_lp_mint_log)
            or (has_v4_modify_liq and not has_swap_or_prop_log)
        )

        # Asset conservation (skip detailed log math only for 0x41ff / direct tip / CoW, exact Census v3)
        not_excluded_infra = not (
            is_direct_miner_tip
            or is_builder_funding_0x41ff
            or is_cow_settlement
            or is_nft_marketplace
            or has_liq
        )

        if is_direct_miner_tip or is_builder_funding_0x41ff or is_cow_settlement:
            c_flows = {
                "eth_pre": 0, "eth_bribe_singleton": 0, "eth_gross_surplus": 0,
                "eth_rt": False, "eth_non_neg": False, "neg_cnt": 0, "pos_cnt": 0,
                "strict_pos_surplus": False, "non_weth_nets": {}, "pos_non_weth": {},
            }
            e_flows = c_flows
        else:
            c_flows = _compute_actor_flows(core_actors, live_traces, logs, miner, coinbase_wei)
            if passive_treasuries:
                e_flows = _compute_actor_flows(exp_actors, live_traces, logs, miner, coinbase_wei)
            else:
                e_flows = c_flows

        c_conserved = (
            not_excluded_infra
            and (c_flows["neg_cnt"] == 0)
            and c_flows["eth_non_neg"]
            and c_flows["strict_pos_surplus"]
        )
        e_conserved = (
            not_excluded_infra
            and bool(passive_treasuries)
            and (e_flows["neg_cnt"] == 0)
            and e_flows["eth_non_neg"]
            and e_flows["strict_pos_surplus"]
        )

        def _real_arb_loop(eth_rt: bool) -> bool:
            if has_unpaired_lp_withdraw:
                return False
            return (
                (swap_logs + propamm_logs >= 2)
                or (known_venue_call_cnt >= 2)
                or (
                    cb_bucket in ("UNI_CALLBACK", "OTHER_KNOWN_DEX_CB", "FLASHLOAN_CB_ONLY")
                    and (swap_logs + propamm_logs >= 1 or known_venue_call_cnt >= 1)
                )
                or (
                    coinbase_wei > 0
                    and eth_rt
                    and (swap_logs + propamm_logs >= 1 or known_venue_call_cnt >= 1 or erc20_trf_logs >= 4)
                )
            )

        c_real_arb_loop = _real_arb_loop(c_flows["eth_rt"])
        e_real_arb_loop = _real_arb_loop(e_flows["eth_rt"])

        # 12-bucket mutually exclusive L1 assignment (exact priority order)
        c_atomic = c_conserved and c_real_arb_loop
        e_atomic = e_conserved and e_real_arb_loop
        treasury_rescued = False

        if is_builder_funding_0x41ff:
            l1_bucket = "BUILDER_INTERNAL_FUNDING_0x41ff"
        elif is_direct_miner_tip:
            l1_bucket = "DIRECT_EOA_MINER_TIP"
        elif is_cow_settlement:
            l1_bucket = "INTENT_SOLVER_SETTLEMENT"
        elif has_liq:
            l1_bucket = "LENDING_LIQUIDATION"
        elif c_atomic and not passive_treasuries:
            l1_bucket = "SINGLE_TX_ATOMIC_STANDARD"
        elif c_atomic and passive_treasuries:
            l1_bucket = "SINGLE_TX_ATOMIC_TREASURY"
        elif (not c_atomic) and e_atomic:
            l1_bucket = "SINGLE_TX_ATOMIC_TREASURY"
            treasury_rescued = True
        elif (c_conserved or e_conserved) and (
            has_unpaired_lp_withdraw or (swap_logs + propamm_logs >= 1) or (erc20_trf_logs >= 2)
        ):
            l1_bucket = "LP_COLLECT_OR_KEEPER_DUMP"
        elif (swap_logs + propamm_logs >= 2) or (erc20_trf_logs >= 4):
            l1_bucket = "NON_ATOMIC_UNCLOSED_MULTI"
        elif (swap_logs + propamm_logs >= 1) or (erc20_trf_logs >= 1):
            l1_bucket = "NON_ATOMIC_SINGLE_SWAP"
        else:
            l1_bucket = "OTHER_CONTRACT_BRIBE"

        is_atomic_single = l1_bucket in ATOMIC_SINGLE_L1_BUCKETS

        # Extract canonical pools & protocol-derived PropAMM pools
        pool_protocols, public_swap_pools, propamm_pools, ext_swap_cnt, census_swap_pools = _extract_tx_pools(
            logs, live_traces, eoa, bot, miner, shared_singletons
        )

        tx_victim_index[tx_index] = {
            "tx_hash": tx_hash,
            "status": 1,
            "is_atomic_single": is_atomic_single,
            "to": raw_to,
            "bot": bot,
            "public_swap_pools": public_swap_pools,
            "all_pools": set(pool_protocols.keys()),
            "swap_count": ext_swap_cnt,
        }

        eth_settled = bool(
            is_atomic_single and e_flows["pos_cnt"] == 0 and e_flows["eth_gross_surplus"] > 0
        )
        eth_gross_wei = e_flows["eth_gross_surplus"] if eth_settled else 0

        atomic_info: Optional[Dict[str, Any]] = None
        if is_atomic_single:
            # Gross profit & profit token (exact ETH/WETH first, else on-chain ref_prices conversion)
            eth_surplus = e_flows["eth_gross_surplus"]
            pos_non_weth = e_flows["pos_non_weth"]
            profit_token: Optional[str] = None
            profit_token_raw: Optional[int] = None
            gross_profit_wei = 0
            gross_is_estimated = False

            if eth_surplus > 0:
                profit_token = WETH
                profit_token_raw = eth_surplus
                gross_profit_wei = eth_surplus
                gross_is_estimated = False
            elif pos_non_weth:
                best_tk: Optional[str] = None
                best_wei = -1
                best_raw = 0
                for tk, amt in sorted(pos_non_weth.items()):
                    w, _est = token_to_eth_wei(tk, amt, ref_prices)
                    if w > best_wei:
                        best_wei = w
                        best_tk = tk
                        best_raw = amt
                if best_tk is not None and best_wei > 0:
                    profit_token = best_tk
                    profit_token_raw = best_raw
                    gross_profit_wei = best_wei
                    gross_is_estimated = True
                else:
                    # Unpriced token or ref_prices=None: record token & raw amount, 0 ETH estimate (no hardcoded fallback!)
                    top_tk, top_amt = max(pos_non_weth.items(), key=lambda kv: kv[1])
                    profit_token = top_tk
                    profit_token_raw = top_amt
                    gross_profit_wei = 0
                    gross_is_estimated = True

            deduped_gaps, raw_gap_targets = _classify_protocol_gaps(
                live_traces, exp_actors, bot, eoa, miner, policy
            )

            atomic_info = {
                "block_number": block_number,
                "block_timestamp": timestamp,
                "builder": builder,
                "tx_index": tx_index,
                "tx_hash": tx_hash,
                "eoa": eoa,
                "bot": bot,
                "bribe_payer": bribe_payer,
                "to": raw_to or None,
                "l1_bucket": l1_bucket,
                "treasury_rescued": treasury_rescued,
                "passive_treasuries": passive_treasuries,
                "arb_kind": "U_public_other",  # populated in victim/PropAMM pass below
                "victim_tx_hash": None,
                "victim_tx_index": None,
                "victim_gap": None,
                "victim_shared_pools": [],
                "has_propamm": bool(propamm_pools),
                "propamm_pools": sorted(propamm_pools),
                "canonical_pools": sorted(pool_protocols.keys()),
                "pool_protocols": dict(sorted(pool_protocols.items())),
                "gross_profit_wei": str(gross_profit_wei),
                "gross_is_estimated": gross_is_estimated,
                "profit_token": profit_token,
                "profit_token_raw_amount": str(profit_token_raw) if profit_token_raw is not None else None,
                "builder_pay_wei": str(total_bribe_wei),
                "coinbase_wei": str(coinbase_wei),
                "priority_fee_wei": str(priority_fee_wei),
                "gas_used": gas_used,
                "base_gas_cost_wei": str(base_gas_cost_wei),
                "payment_channel": payment_channel,
                "callback_bucket": cb_bucket,
                "is_eip7702_self_call": is_eip7702_self_call,
                "protocol_gaps": deduped_gaps,
                "_raw_gap_targets": raw_gap_targets,
                "_public_pools": {p for p in pool_protocols.keys() if p not in propamm_pools},
            }

        rec = {
            "tx_hash": tx_hash,
            "tx_index": tx_index,
            "eoa": eoa,
            "bot": bot,
            "bribe_payer": bribe_payer,
            "to": raw_to or None,
            "coinbase_wei": coinbase_wei,
            "priority_fee_wei": priority_fee_wei,
            "total_bribe_wei": total_bribe_wei,
            "gas_used": gas_used,
            "base_gas_cost_wei": base_gas_cost_wei,
            "payment_channel": payment_channel,
            "l1_bucket": l1_bucket,
            "callback_bucket": cb_bucket,
            "has_uni_cb": has_uni_cb,
            "is_deep": True,
            "is_eip7702_self_call": is_eip7702_self_call,
            "treasury_rescued": treasury_rescued,
            "has_propamm": bool(propamm_pools),
            "propamm_logs": propamm_logs,
            "eth_settled": eth_settled,
            "eth_gross_wei": eth_gross_wei,
            "reentrant_cb_sels": reentrant_cb_sels,
            "atomic_info": atomic_info,
        }
        l0_tx_records.append(rec)
        l0_by_hash[tx_hash] = rec

        # Form C candidate registration (exact Census v3 thresholds)
        if l1_bucket in ("NON_ATOMIC_UNCLOSED_MULTI", "NON_ATOMIC_SINGLE_SWAP"):
            nw_nets = e_flows["non_weth_nets"]
            if (1 <= len(nw_nets) <= 6) and (coinbase_wei > 0 or priority_fee_wei >= 50_000_000_000_000):
                xtx_candidates.append({
                    "is_l0_primary": True,
                    "in_l0": True,
                    "tx_index": tx_index,
                    "tx_hash": tx_hash,
                    "eoa": eoa,
                    "bot": bot,
                    "callback_bucket": cb_bucket,
                    "l1_bucket": l1_bucket,
                    "payment_channel": payment_channel,
                    "coinbase_wei": coinbase_wei,
                    "priority_fee_wei": priority_fee_wei,
                    "eth_pre": e_flows["eth_gross_surplus"],
                    "nets": nw_nets,
                    "swap_pools": set(census_swap_pools) | public_swap_pools,
                })
            elif (1 <= len(nw_nets) <= 3) and (coinbase_wei == 0 and 0 < priority_fee_wei < 50_000_000_000_000):
                xtx_candidates.append({
                    "is_l0_primary": False,
                    "in_l0": True,
                    "tx_index": tx_index,
                    "tx_hash": tx_hash,
                    "eoa": eoa,
                    "bot": bot,
                    "callback_bucket": cb_bucket,
                    "l1_bucket": l1_bucket,
                    "payment_channel": "PRIORITY_FEE_ONLY",
                    "coinbase_wei": 0,
                    "priority_fee_wei": priority_fee_wei,
                    "eth_pre": e_flows["eth_pre"],
                    "nets": nw_nets,
                    "swap_pools": set(census_swap_pools) | public_swap_pools,
                })

    # -----------------------------------------------------------------------
    # Form C Promotion: promote matched L0 legs into CROSS_TX_MULTI_EOA_LOOP
    # (conserves L0 totals with 0 wei drift!)
    # -----------------------------------------------------------------------
    cross_tx_loops = _detect_same_block_cross_tx_loops(xtx_candidates, block_number)
    for pair in cross_tx_loops:
        for leg_hash_key in ("tx_a_hash", "tx_b_hash"):
            lh = pair[leg_hash_key]
            rec = l0_by_hash.get(lh)
            if rec is not None and rec["l1_bucket"] in ("NON_ATOMIC_UNCLOSED_MULTI", "NON_ATOMIC_SINGLE_SWAP"):
                rec["l1_bucket"] = "CROSS_TX_MULTI_EOA_LOOP"

    # -----------------------------------------------------------------------
    # CP-0 Orthogonal Attribution Pass (U_victim / U_propamm / U_public_other)
    # -----------------------------------------------------------------------
    atomic_arbs: List[Dict[str, Any]] = []
    arb_counts: Dict[str, int] = {"U_total": 0, "U_victim": 0, "U_propamm": 0, "U_public_other": 0}
    arb_gross_sums: Dict[str, int] = {"U_total": 0, "U_victim": 0, "U_propamm": 0, "U_public_other": 0}
    arb_pay_sums: Dict[str, int] = {"U_total": 0, "U_victim": 0, "U_propamm": 0, "U_public_other": 0}

    # Protocol gap & unknown callback aggregation within this block
    gap_cell_agg: Dict[Tuple[str, str, str, str], Dict[str, Any]] = {}
    gap_target_agg: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
    unk_cb_agg: Dict[str, Dict[str, Any]] = {}

    for rec in l0_tx_records:
        # Unknown reentrant callback selectors
        if rec["callback_bucket"] == "OTHER_REENTRANT_CB":
            is_atom = rec["l1_bucket"] in ATOMIC_SINGLE_L1_BUCKETS
            for sel in rec["reentrant_cb_sels"]:
                u = unk_cb_agg.get(sel)
                if u is None:
                    u = {
                        "selector": sel,
                        "tx_count": 0,
                        "atomic_cnt": 0,
                        "total_bribe_wei": 0,
                        "atomic_bribe_wei": 0,
                        "sample_tx": "",
                        "sample_bot": "",
                    }
                    unk_cb_agg[sel] = u
                u["tx_count"] += 1
                u["total_bribe_wei"] += rec["total_bribe_wei"]
                if is_atom:
                    u["atomic_cnt"] += 1
                    u["atomic_bribe_wei"] += rec["total_bribe_wei"]
                    if not u["sample_tx"]:
                        u["sample_tx"] = rec["tx_hash"]
                        u["sample_bot"] = rec["bot"]
                elif not u["sample_tx"]:
                    u["sample_tx"] = rec["tx_hash"]
                    u["sample_bot"] = rec["bot"]

        ai = rec["atomic_info"]
        if ai is None:
            continue

        my_all_pools = set(ai["canonical_pools"])
        my_public_pools: Set[str] = ai.pop("_public_pools")
        raw_gap_targets: List[Tuple[str, str, str]] = ai.pop("_raw_gap_targets")

        idx = ai["tx_index"]
        victim_tx_hash: Optional[str] = None
        victim_tx_index: Optional[int] = None
        victim_gap: Optional[int] = None
        victim_shared_pools: List[str] = []

        for gap in (1, 2, 3):
            pidx = idx - gap
            if pidx < 0:
                break
            ptx = tx_victim_index.get(pidx)
            if not ptx or ptx["status"] != 1 or ptx["is_atomic_single"]:
                continue
            # Do not attribute our own bot's split tx as a victim
            if (
                ptx["to"]
                and ai["to"]
                and ptx["to"] == ai["to"]
                and ai["to"] not in shared_singletons
            ):
                continue
            shared_pub = my_public_pools & ptx["public_swap_pools"]
            if not shared_pub and gap == 1:
                shared_pub = my_all_pools & ptx["all_pools"]
            if shared_pub and ptx["swap_count"] >= 1:
                victim_tx_hash = ptx["tx_hash"]
                victim_tx_index = pidx
                victim_gap = gap
                victim_shared_pools = sorted(shared_pub)
                break

        has_propamm = ai["has_propamm"]
        if victim_tx_hash is not None and victim_gap == 1:
            arb_kind = "U_victim"
        elif has_propamm:
            arb_kind = "U_propamm"
        elif victim_tx_hash is not None:
            arb_kind = "U_victim"
        else:
            arb_kind = "U_public_other"

        ai["arb_kind"] = arb_kind
        ai["victim_tx_hash"] = victim_tx_hash
        ai["victim_tx_index"] = victim_tx_index
        ai["victim_gap"] = victim_gap
        ai["victim_shared_pools"] = victim_shared_pools
        atomic_arbs.append(ai)

        arb_counts["U_total"] += 1
        arb_counts[arb_kind] += 1
        g_wei = parse_int_wei(ai["gross_profit_wei"])
        p_wei = parse_int_wei(ai["builder_pay_wei"])
        arb_gross_sums["U_total"] += g_wei
        arb_gross_sums[arb_kind] += g_wei
        arb_pay_sums["U_total"] += p_wei
        arb_pay_sums[arb_kind] += p_wei

        # Tx-deduped protocol gap cells
        cbw = rec["coinbase_wei"]
        pfw = rec["priority_fee_wei"]
        totw = rec["total_bribe_wei"]
        for g in ai["protocol_gaps"]:
            gkey = (g["status"], g["selector"], ai["callback_bucket"], ai["payment_channel"])
            cell = gap_cell_agg.get(gkey)
            if cell is None:
                cell = {
                    "status": g["status"],
                    "selector": g["selector"],
                    "callback_bucket": ai["callback_bucket"],
                    "payment_channel": ai["payment_channel"],
                    "tx_count": 0,
                    "coinbase_wei": 0,
                    "priority_fee_wei": 0,
                    "total_bribe_wei": 0,
                    "sample_tx": ai["tx_hash"],
                    "sample_target": g["sample_target"],
                    "covered_by_selectors": set(),
                }
                gap_cell_agg[gkey] = cell
            cell["tx_count"] += 1
            cell["coinbase_wei"] += cbw
            cell["priority_fee_wei"] += pfw
            cell["total_bribe_wei"] += totw
            cell["covered_by_selectors"].update(g["covered_by_selectors"])

        for status, sel, target in raw_gap_targets:
            tkey = (status, sel, target)
            tcell = gap_target_agg.get(tkey)
            if tcell is None:
                tcell = {"status": status, "selector": sel, "target": target, "tx_count": 0, "total_bribe_wei": 0}
                gap_target_agg[tkey] = tcell
            tcell["tx_count"] += 1
            tcell["total_bribe_wei"] += totw

    # -----------------------------------------------------------------------
    # L0 Totals, 12-Bucket L1 Summary, Funnel Cells, Bot-EOA Edges, Bot Stats
    # -----------------------------------------------------------------------
    l0_tx_count = len(l0_tx_records)
    l0_coinbase_wei = sum(r["coinbase_wei"] for r in l0_tx_records)
    l0_priority_fee_wei = sum(r["priority_fee_wei"] for r in l0_tx_records)
    l0_total_bribe_wei = l0_coinbase_wei + l0_priority_fee_wei

    l1_acc: Dict[str, Dict[str, int]] = {
        b: {"tx_count": 0, "coinbase_wei": 0, "priority_fee_wei": 0, "total_bribe_wei": 0}
        for b in L1_BUCKETS
    }
    funnel_acc: Dict[Tuple[str, str, str, bool, bool], Dict[str, Any]] = {}
    edge_acc: Dict[Tuple[str, str], Dict[str, Any]] = {}
    bot_acc: Dict[str, Dict[str, Any]] = {}

    for rec in l0_tx_records:
        l1 = rec["l1_bucket"]
        cb = rec["callback_bucket"]
        ch = rec["payment_channel"]
        cbw = rec["coinbase_wei"]
        pfw = rec["priority_fee_wei"]
        tot = rec["total_bribe_wei"]

        l1_row = l1_acc[l1]
        l1_row["tx_count"] += 1
        l1_row["coinbase_wei"] += cbw
        l1_row["priority_fee_wei"] += pfw
        l1_row["total_bribe_wei"] += tot

        fkey = (l1, cb, ch, is_legacy21, rec["has_uni_cb"])
        fcell = funnel_acc.get(fkey)
        if fcell is None:
            fcell = {
                "l1_bucket": l1,
                "callback_bucket": cb,
                "payment_channel": ch,
                "is_legacy21": is_legacy21,
                "has_uni_cb": rec["has_uni_cb"],
                "tx_count": 0,
                "coinbase_wei": 0,
                "priority_fee_wei": 0,
                "total_bribe_wei": 0,
                "eth_gross_wei": 0,
                "eth_settled_cnt": 0,
                "propamm_cnt": 0,
                "tob_cnt": 0,
                "treasury_rescued_cnt": 0,
                "treasury_rescued_bribe_wei": 0,
                "eip7702_cnt": 0,
                "sample_tx": rec["tx_hash"],
            }
            funnel_acc[fkey] = fcell
        fcell["tx_count"] += 1
        fcell["coinbase_wei"] += cbw
        fcell["priority_fee_wei"] += pfw
        fcell["total_bribe_wei"] += tot
        if rec["eth_settled"]:
            fcell["eth_settled_cnt"] += 1
            fcell["eth_gross_wei"] += rec["eth_gross_wei"]
        if rec["propamm_logs"] > 0 or rec["has_propamm"]:
            fcell["propamm_cnt"] += 1
        if rec["tx_index"] <= 3:
            fcell["tob_cnt"] += 1
        if rec["treasury_rescued"]:
            fcell["treasury_rescued_cnt"] += 1
            fcell["treasury_rescued_bribe_wei"] += tot
        if rec["is_eip7702_self_call"]:
            fcell["eip7702_cnt"] += 1

        is_single_atomic = l1 in ATOMIC_SINGLE_L1_BUCKETS
        if is_single_atomic:
            ekey = (rec["bot"], rec["eoa"])
            ecell = edge_acc.get(ekey)
            if ecell is None:
                ecell = {
                    "bot": rec["bot"],
                    "eoa": rec["eoa"],
                    "tx_count": 0,
                    "total_bribe_wei": 0,
                    "atomic_cnt": 0,
                    "atomic_bribe_wei": 0,
                    "atomic_pf_only_cnt": 0,
                    "atomic_pf_only_wei": 0,
                }
                edge_acc[ekey] = ecell
            ecell["tx_count"] += 1
            ecell["total_bribe_wei"] += tot
            ecell["atomic_cnt"] += 1
            ecell["atomic_bribe_wei"] += tot
            if ch == "PRIORITY_FEE_ONLY":
                ecell["atomic_pf_only_cnt"] += 1
                ecell["atomic_pf_only_wei"] += tot

        # Tracked deep bots (matches Census v3 BOT filter)
        if rec["is_deep"] and (
            cbw > 0
            or l1 in (
                "SINGLE_TX_ATOMIC_STANDARD",
                "SINGLE_TX_ATOMIC_TREASURY",
                "CROSS_TX_MULTI_EOA_LOOP",
                "LENDING_LIQUIDATION",
                "LP_COLLECT_OR_KEEPER_DUMP",
                "INTENT_SOLVER_SETTLEMENT",
            )
            or pfw >= 100_000_000_000_000
        ):
            b = bot_acc.get(rec["bot"])
            if b is None:
                b = {
                    "bot": rec["bot"],
                    "tx_count": 0,
                    "coinbase_wei": 0,
                    "priority_fee_wei": 0,
                    "total_bribe_wei": 0,
                    "atomic_std_cnt": 0,
                    "atomic_std_bribe_wei": 0,
                    "atomic_trs_cnt": 0,
                    "atomic_trs_bribe_wei": 0,
                    "cross_tx_cnt": 0,
                    "cross_tx_bribe_wei": 0,
                    "atomic_cb_only_cnt": 0,
                    "atomic_cb_only_wei": 0,
                    "atomic_both_pay_cnt": 0,
                    "atomic_both_pay_wei": 0,
                    "atomic_pf_only_cnt": 0,
                    "atomic_pf_only_wei": 0,
                    "atomic_coinbase_part_wei": 0,
                    "atomic_priority_part_wei": 0,
                    "lp_or_bounty_cnt": 0,
                    "lp_or_bounty_bribe_wei": 0,
                    "liq_cnt": 0,
                    "liq_bribe_wei": 0,
                    "unclosed_multi_cnt": 0,
                    "unclosed_multi_bribe_wei": 0,
                    "single_swap_cnt": 0,
                    "single_swap_bribe_wei": 0,
                    "other_cnt": 0,
                    "other_bribe_wei": 0,
                    "atomic_uni_cb_cnt": 0,
                    "atomic_uni_cb_bribe_wei": 0,
                    "atomic_other_dex_cb_cnt": 0,
                    "atomic_other_dex_cb_bribe_wei": 0,
                    "atomic_flash_only_cnt": 0,
                    "atomic_flash_only_bribe_wei": 0,
                    "atomic_other_reent_cnt": 0,
                    "atomic_other_reent_bribe_wei": 0,
                    "atomic_no_cb_cnt": 0,
                    "atomic_no_cb_bribe_wei": 0,
                    "atomic_propamm_cnt": 0,
                    "atomic_tob_cnt": 0,
                    "atomic_eth_gross_wei": 0,
                    "atomic_eth_settled_cnt": 0,
                    "max_bribe_wei": 0,
                    "max_atomic_bribe_wei": 0,
                    "sample_eoa": rec["eoa"],
                    "sample_tx": rec["tx_hash"],
                    "sample_atomic_tx": "",
                    "sample_pf_only_atomic_tx": "",
                    "sample_no_cb_atomic_tx": "",
                }
                bot_acc[rec["bot"]] = b
            b["tx_count"] += 1
            b["coinbase_wei"] += cbw
            b["priority_fee_wei"] += pfw
            b["total_bribe_wei"] += tot
            if tot > b["max_bribe_wei"]:
                b["max_bribe_wei"] = tot
            if l1 == "SINGLE_TX_ATOMIC_STANDARD":
                b["atomic_std_cnt"] += 1
                b["atomic_std_bribe_wei"] += tot
            elif l1 == "SINGLE_TX_ATOMIC_TREASURY":
                b["atomic_trs_cnt"] += 1
                b["atomic_trs_bribe_wei"] += tot
            elif l1 == "CROSS_TX_MULTI_EOA_LOOP":
                b["cross_tx_cnt"] += 1
                b["cross_tx_bribe_wei"] += tot
            elif l1 == "LP_COLLECT_OR_KEEPER_DUMP":
                b["lp_or_bounty_cnt"] += 1
                b["lp_or_bounty_bribe_wei"] += tot
            elif l1 == "LENDING_LIQUIDATION":
                b["liq_cnt"] += 1
                b["liq_bribe_wei"] += tot
            elif l1 == "NON_ATOMIC_UNCLOSED_MULTI":
                b["unclosed_multi_cnt"] += 1
                b["unclosed_multi_bribe_wei"] += tot
            elif l1 == "NON_ATOMIC_SINGLE_SWAP":
                b["single_swap_cnt"] += 1
                b["single_swap_bribe_wei"] += tot
            else:
                b["other_cnt"] += 1
                b["other_bribe_wei"] += tot

            if is_single_atomic:
                if tot > b["max_atomic_bribe_wei"]:
                    b["max_atomic_bribe_wei"] = tot
                if not b["sample_atomic_tx"]:
                    b["sample_atomic_tx"] = rec["tx_hash"]
                b["atomic_coinbase_part_wei"] += cbw
                b["atomic_priority_part_wei"] += pfw
                if ch == "COINBASE_ONLY":
                    b["atomic_cb_only_cnt"] += 1
                    b["atomic_cb_only_wei"] += tot
                elif ch == "COINBASE_AND_PRIORITY":
                    b["atomic_both_pay_cnt"] += 1
                    b["atomic_both_pay_wei"] += tot
                else:
                    b["atomic_pf_only_cnt"] += 1
                    b["atomic_pf_only_wei"] += tot
                    if not b["sample_pf_only_atomic_tx"]:
                        b["sample_pf_only_atomic_tx"] = rec["tx_hash"]
                if cb == "UNI_CALLBACK":
                    b["atomic_uni_cb_cnt"] += 1
                    b["atomic_uni_cb_bribe_wei"] += tot
                elif cb == "OTHER_KNOWN_DEX_CB":
                    b["atomic_other_dex_cb_cnt"] += 1
                    b["atomic_other_dex_cb_bribe_wei"] += tot
                elif cb == "FLASHLOAN_CB_ONLY":
                    b["atomic_flash_only_cnt"] += 1
                    b["atomic_flash_only_bribe_wei"] += tot
                elif cb == "OTHER_REENTRANT_CB":
                    b["atomic_other_reent_cnt"] += 1
                    b["atomic_other_reent_bribe_wei"] += tot
                else:
                    b["atomic_no_cb_cnt"] += 1
                    b["atomic_no_cb_bribe_wei"] += tot
                    if not b["sample_no_cb_atomic_tx"]:
                        b["sample_no_cb_atomic_tx"] = rec["tx_hash"]
                if rec["propamm_logs"] > 0 or rec["has_propamm"]:
                    b["atomic_propamm_cnt"] += 1
                if rec["tx_index"] <= 3:
                    b["atomic_tob_cnt"] += 1
                if rec["eth_settled"]:
                    b["atomic_eth_settled_cnt"] += 1
                    b["atomic_eth_gross_wei"] += rec["eth_gross_wei"]

    l0_totals = {
        "tx_count": l0_tx_count,
        "coinbase_wei": str(l0_coinbase_wei),
        "priority_fee_wei": str(l0_priority_fee_wei),
        "total_bribe_wei": str(l0_total_bribe_wei),
    }
    l1_summary = {
        b: {
            "tx_count": l1_acc[b]["tx_count"],
            "coinbase_wei": str(l1_acc[b]["coinbase_wei"]),
            "priority_fee_wei": str(l1_acc[b]["priority_fee_wei"]),
            "total_bribe_wei": str(l1_acc[b]["total_bribe_wei"]),
        }
        for b in L1_BUCKETS
    }

    # HARD 0-WEI CONSERVATION ASSERTION!
    assert_zero_wei_conservation(l0_totals, l1_summary, context=f"block {block_number}")

    def _stringify_wei_fields(d: Dict[str, Any]) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        for k, v in d.items():
            if k.endswith("_wei") and isinstance(v, int):
                out[k] = str(v)
            elif isinstance(v, set):
                out[k] = sorted(v)
            else:
                out[k] = v
        return out

    funnel_cells = [_stringify_wei_fields(c) for c in funnel_acc.values()]
    bot_eoa_edges = [_stringify_wei_fields(e) for e in edge_acc.values()]
    bot_stats = [
        _stringify_wei_fields(b)
        for b in sorted(bot_acc.values(), key=lambda x: x["total_bribe_wei"], reverse=True)
    ]
    protocol_gap_summary = [
        _stringify_wei_fields(c)
        for c in sorted(gap_cell_agg.values(), key=lambda x: x["total_bribe_wei"], reverse=True)
    ]
    protocol_gap_targets = [
        _stringify_wei_fields(t)
        for t in sorted(gap_target_agg.values(), key=lambda x: x["total_bribe_wei"], reverse=True)
    ]
    unknown_callback_selectors = [
        _stringify_wei_fields(u)
        for u in sorted(unk_cb_agg.values(), key=lambda x: x["total_bribe_wei"], reverse=True)
    ]

    return {
        "schema_version": SCHEMA_VERSION,
        "block_meta": {
            "block_number": block_number,
            "block_hash": block_hash,
            "parent_hash": parent_hash,
            "miner": miner,
            "builder": builder,
            "is_legacy21_builder": is_legacy21,
            "base_fee_wei": str(base_fee_wei),
            "timestamp": timestamp,
            "timestamp_ms": timestamp * 1000,
            "gas_used": gas_used_blk,
            "gas_limit": gas_limit_blk,
            "tx_count": tx_count_blk,
            "succeeded_txs": succeeded_txs,
        },
        "ref_prices": (
            {"eth_usd": float(ref_prices["eth_usd"]), "wbtc_eth": float(ref_prices["wbtc_eth"])}
            if ref_prices is not None
            else None
        ),
        "l0_totals": l0_totals,
        "l1_summary": l1_summary,
        "funnel_cells": funnel_cells,
        "arb_counts": arb_counts,
        "arb_gross_profit_wei": {k: str(v) for k, v in arb_gross_sums.items()},
        "arb_builder_pay_wei": {k: str(v) for k, v in arb_pay_sums.items()},
        "atomic_arbs": atomic_arbs,
        "cross_tx_loops": cross_tx_loops,
        "bot_eoa_edges": bot_eoa_edges,
        "bot_stats": bot_stats,
        "protocol_gap_summary": protocol_gap_summary,
        "protocol_gap_targets": protocol_gap_targets,
        "unknown_callback_selectors": unknown_callback_selectors,
    }


# ---------------------------------------------------------------------------
# Per-Block Cache API (Atomic Write + 0-RPC Cache Hit)
# ---------------------------------------------------------------------------
def _cache_file_path(cache_dir: Union[str, Path], block_number: int) -> Path:
    return Path(cache_dir) / f"block_{int(block_number)}.json"


def _atomic_write_json(path: Path, payload: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.parent / f".{path.name}.tmp.{os.getpid()}.{threading.get_ident()}"
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, separators=(",", ":"), sort_keys=False)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise


def get_or_build_block_competitors(
    block_number: int,
    cache_dir: Optional[Union[str, Path]],
    reth: Any = None,
    policy: Optional[Dict[str, Any]] = None,
    force_rebuild: bool = False,
) -> Dict[str, Any]:
    """
    Pure function of chain block N:
      - If `<cache_dir>/block_<N>.json` exists with matching `schema_version == "competitor-block/v1"`
        and `block_meta.block_number == block_number` (and `not force_rebuild`), reads and returns it
        with ZERO RPC calls (works cleanly with `reth=None` and `policy=None`!).
      - Otherwise exports block N and on-chain reference prices from `reth` via `reth_exporter`
        (fail-fast if `reth is None` or RPC/ref_prices fail), runs `classify_block`, and writes
        `<cache_dir>/block_<N>.json` atomically.
    """
    bn = int(block_number)
    cache_path = _cache_file_path(cache_dir, bn) if cache_dir is not None else None

    if cache_path is not None and not force_rebuild and cache_path.is_file():
        try:
            with open(cache_path, "r", encoding="utf-8") as fh:
                cached = json.load(fh)
            if (
                isinstance(cached, dict)
                and cached.get("schema_version") == SCHEMA_VERSION
                and int((cached.get("block_meta") or {}).get("block_number", -1)) == bn
            ):
                assert_zero_wei_conservation(
                    cached["l0_totals"],
                    cached["l1_summary"],
                    context=f"cached block {bn}",
                )
                return cached
        except (json.JSONDecodeError, KeyError, TypeError, ValueError):
            # Corrupt or outdated schema file: rebuild below if reth is available
            pass

    if reth is None:
        raise RuntimeError(
            f"Block {bn} not found in valid cache ({cache_path}) and reth client is None"
        )

    if policy is None:
        policy = load_rust_coverage_policy()

    reth_exporter = _import_reth_exporter()
    block_export = reth_exporter.export_block(reth, bn)
    ref_prices = reth_exporter.fetch_ref_prices_onchain(reth, bn)
    result = classify_block(block_export, policy, ref_prices=ref_prices)

    if cache_path is not None:
        _atomic_write_json(cache_path, result)

    return result


# ---------------------------------------------------------------------------
# Multi-Block Census Aggregator (Consumer 1: Form B + Funnel + 6-Tier Gaps)
# ---------------------------------------------------------------------------
class _UnionFind:
    def __init__(self) -> None:
        self._parent: Dict[str, str] = {}

    def find(self, x: str) -> str:
        p = self._parent.get(x)
        if p is None:
            self._parent[x] = x
            return x
        root = x
        while self._parent[root] != root:
            root = self._parent[root]
        cur = x
        while self._parent[cur] != root:
            nxt = self._parent[cur]
            self._parent[cur] = root
            cur = nxt
        return root

    def union(self, a: str, b: str) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self._parent[ra] = rb


def _write_csv(path: Path, headers: Sequence[str], rows: Sequence[Dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=list(headers))
        writer.writeheader()
        for row in rows:
            writer.writerow({h: row.get(h, "") for h in headers})


def aggregate_census(
    block_results: Sequence[Dict[str, Any]],
    policy: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Aggregate per-block `competitor-block/v1` outputs into a full Census v3 report:
      - Exact 0-wei L0/L1 conservation assertion across the entire window
      - 12-bucket x 3-channel x 5-callback funnel + 3-stage A/B comparison
      - Form B Union-Find `(bot, eoa)` team clustering
      - Form C same-block cross-tx closed-loop summary
      - 6-tier call-tree protocol coverage gaps (tx-deduped)
      - CP-0 orthogonal `U_victim` / `U_propamm` / `U_public_other` totals
      - Bot & Miner leaderboards
    """
    ordered_blocks = sorted(
        block_results,
        key=lambda b: int((b.get("block_meta") or {}).get("block_number", 0)),
    )
    block_nums = [int(b["block_meta"]["block_number"]) for b in ordered_blocks]

    l0_tx_total = 0
    l0_cb_total = 0
    l0_pf_total = 0
    total_txs_all = 0
    succeeded_txs_all = 0

    l1_totals: Dict[str, Dict[str, int]] = {
        b: {"tx_count": 0, "coinbase_wei": 0, "priority_fee_wei": 0, "total_bribe_wei": 0}
        for b in L1_BUCKETS
    }
    funnel_agg: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
    ch_agg: Dict[str, Dict[str, int]] = {
        ch: {
            "tx_count": 0, "coinbase_wei": 0, "priority_fee_wei": 0, "total_bribe_wei": 0,
            "atomic_single_tx_count": 0, "atomic_single_wei": 0,
            "cross_tx_count": 0, "cross_tx_wei": 0,
        }
        for ch in PAYMENT_CHANNELS
    }
    cb_agg: Dict[str, Dict[str, int]] = {
        cb: {
            "tx_count": 0, "total_bribe_wei": 0,
            "atomic_single_tx_count": 0, "atomic_single_wei": 0,
            "atomic_pf_only_tx_count": 0, "atomic_pf_only_wei": 0,
        }
        for cb in CALLBACK_BUCKETS
    }

    # 3-stage A/B comparison accumulators
    st_a_tx = 0
    st_a_cb_wei = 0
    st_b_tx = 0
    st_b_cb_wei = 0
    st_b_tot_wei = 0
    st_c_pf_only_tx = 0
    st_c_pf_only_wei = 0
    non_legacy21_atomic_tx = 0
    non_legacy21_atomic_wei = 0

    # CP-0 orthogonal totals
    arb_counts = {"U_total": 0, "U_victim": 0, "U_propamm": 0, "U_public_other": 0}
    arb_gross_sums = {"U_total": 0, "U_victim": 0, "U_propamm": 0, "U_public_other": 0}
    arb_pay_sums = {"U_total": 0, "U_victim": 0, "U_propamm": 0, "U_public_other": 0}

    # Miners, Bots, Edges, Cross-Tx, Gaps, Unknown Callbacks
    miner_agg: Dict[str, Dict[str, Any]] = {}
    bot_agg: Dict[str, Dict[str, Any]] = {}
    edge_agg: Dict[Tuple[str, str], Dict[str, Any]] = {}
    all_cross_tx: List[Dict[str, Any]] = []
    gap_agg: Dict[Tuple[str, str], Dict[str, Any]] = {}
    gap_tgt_agg: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
    unk_cb_agg: Dict[str, Dict[str, Any]] = {}

    wrapper_by_addr = (policy or {}).get("wrapper_targets_by_address") or {}
    sub_by_fam = (policy or {}).get("internal_sub_selectors_by_family") or {}
    enabled_sels = (policy or {}).get("enabled_selectors") or {}
    funding_sels = (policy or {}).get("funding_selectors") or {}

    for blk in ordered_blocks:
        bm = blk["block_meta"]
        bn = int(bm["block_number"])
        assert_zero_wei_conservation(blk["l0_totals"], blk["l1_summary"], context=f"census block {bn}")

        total_txs_all += int(bm.get("tx_count", 0))
        succeeded_txs_all += int(bm.get("succeeded_txs", 0))

        b_l0_tx = int(blk["l0_totals"]["tx_count"])
        b_l0_cb = parse_int_wei(blk["l0_totals"]["coinbase_wei"])
        b_l0_pf = parse_int_wei(blk["l0_totals"]["priority_fee_wei"])
        l0_tx_total += b_l0_tx
        l0_cb_total += b_l0_cb
        l0_pf_total += b_l0_pf

        for bname in L1_BUCKETS:
            row = blk["l1_summary"].get(bname)
            if not row:
                continue
            l1_totals[bname]["tx_count"] += int(row["tx_count"])
            l1_totals[bname]["coinbase_wei"] += parse_int_wei(row["coinbase_wei"])
            l1_totals[bname]["priority_fee_wei"] += parse_int_wei(row["priority_fee_wei"])
            l1_totals[bname]["total_bribe_wei"] += parse_int_wei(row["total_bribe_wei"])

        # Miner aggregation
        m_addr = bm["miner"]
        mrow = miner_agg.get(m_addr)
        if mrow is None:
            mrow = {
                "miner": m_addr,
                "builder": bm.get("builder", ""),
                "is_legacy21": bool(bm.get("is_legacy21_builder", m_addr in LEGACY_21_BUILDERS)),
                "blocks": 0,
                "tx_count": 0,
                "coinbase_wei": 0,
                "priority_fee_wei": 0,
                "total_bribe_wei": 0,
                "atomic_cnt": 0,
                "atomic_coinbase_wei": 0,
                "atomic_priority_wei": 0,
                "atomic_total_bribe_wei": 0,
            }
            miner_agg[m_addr] = mrow
        mrow["blocks"] += 1
        mrow["tx_count"] += b_l0_tx
        mrow["coinbase_wei"] += b_l0_cb
        mrow["priority_fee_wei"] += b_l0_pf
        mrow["total_bribe_wei"] += b_l0_cb + b_l0_pf
        for ab in ATOMIC_SINGLE_L1_BUCKETS:
            arow = blk["l1_summary"].get(ab)
            if arow:
                mrow["atomic_cnt"] += int(arow["tx_count"])
                mrow["atomic_coinbase_wei"] += parse_int_wei(arow["coinbase_wei"])
                mrow["atomic_priority_wei"] += parse_int_wei(arow["priority_fee_wei"])
                mrow["atomic_total_bribe_wei"] += parse_int_wei(arow["total_bribe_wei"])

        # Funnel cells + 3-stage comparison
        for fc in blk.get("funnel_cells") or []:
            l1 = fc["l1_bucket"]
            cb = fc["callback_bucket"]
            ch = fc["payment_channel"]
            cnt = int(fc["tx_count"])
            cbw = parse_int_wei(fc["coinbase_wei"])
            pfw = parse_int_wei(fc["priority_fee_wei"])
            tot = cbw + pfw

            fkey = (l1, cb, ch)
            cur = funnel_agg.get(fkey)
            if cur is None:
                cur = {
                    "l1_bucket": l1,
                    "callback_bucket": cb,
                    "payment_channel": ch,
                    "tx_count": 0,
                    "coinbase_wei": 0,
                    "priority_fee_wei": 0,
                    "total_bribe_wei": 0,
                    "eth_gross_wei": 0,
                    "eth_settled_cnt": 0,
                    "propamm_cnt": 0,
                    "tob_cnt": 0,
                    "treasury_rescued_cnt": 0,
                    "treasury_rescued_bribe_wei": 0,
                    "eip7702_cnt": 0,
                    "sample_tx": fc.get("sample_tx", ""),
                }
                funnel_agg[fkey] = cur
            cur["tx_count"] += cnt
            cur["coinbase_wei"] += cbw
            cur["priority_fee_wei"] += pfw
            cur["total_bribe_wei"] += tot
            cur["eth_gross_wei"] += parse_int_wei(fc.get("eth_gross_wei"))
            cur["eth_settled_cnt"] += int(fc.get("eth_settled_cnt", 0))
            cur["propamm_cnt"] += int(fc.get("propamm_cnt", 0))
            cur["tob_cnt"] += int(fc.get("tob_cnt", 0))
            cur["treasury_rescued_cnt"] += int(fc.get("treasury_rescued_cnt", 0))
            cur["treasury_rescued_bribe_wei"] += parse_int_wei(fc.get("treasury_rescued_bribe_wei"))
            cur["eip7702_cnt"] += int(fc.get("eip7702_cnt", 0))
            if not cur["sample_tx"] and fc.get("sample_tx"):
                cur["sample_tx"] = fc["sample_tx"]

            ch_row = ch_agg[ch]
            ch_row["tx_count"] += cnt
            ch_row["coinbase_wei"] += cbw
            ch_row["priority_fee_wei"] += pfw
            ch_row["total_bribe_wei"] += tot

            cb_row = cb_agg[cb]
            cb_row["tx_count"] += cnt
            cb_row["total_bribe_wei"] += tot

            if l1 in ATOMIC_SINGLE_L1_BUCKETS:
                ch_row["atomic_single_tx_count"] += cnt
                ch_row["atomic_single_wei"] += tot
                cb_row["atomic_single_tx_count"] += cnt
                cb_row["atomic_single_wei"] += tot
                if ch == "PRIORITY_FEE_ONLY":
                    cb_row["atomic_pf_only_tx_count"] += cnt
                    cb_row["atomic_pf_only_wei"] += tot
                    st_c_pf_only_tx += cnt
                    st_c_pf_only_wei += pfw
                else:
                    st_b_tx += cnt
                    st_b_cb_wei += cbw
                    st_b_tot_wei += tot
                    if fc.get("is_legacy21") and fc.get("has_uni_cb"):
                        st_a_tx += cnt - int(fc.get("treasury_rescued_cnt", 0))
                        st_a_cb_wei += cbw
                if not fc.get("is_legacy21"):
                    non_legacy21_atomic_tx += cnt
                    non_legacy21_atomic_wei += tot
            elif l1 == "CROSS_TX_MULTI_EOA_LOOP":
                ch_row["cross_tx_count"] += cnt
                ch_row["cross_tx_wei"] += tot

        # CP-0 arb totals
        for k in ("U_total", "U_victim", "U_propamm", "U_public_other"):
            arb_counts[k] += int((blk.get("arb_counts") or {}).get(k, 0))
            arb_gross_sums[k] += parse_int_wei((blk.get("arb_gross_profit_wei") or {}).get(k, 0))
            arb_pay_sums[k] += parse_int_wei((blk.get("arb_builder_pay_wei") or {}).get(k, 0))

        # Bot-EOA edges
        for e in blk.get("bot_eoa_edges") or []:
            ekey = (e["bot"], e["eoa"])
            cur = edge_agg.get(ekey)
            if cur is None:
                cur = {
                    "bot": e["bot"],
                    "eoa": e["eoa"],
                    "tx_count": 0,
                    "total_bribe_wei": 0,
                    "atomic_cnt": 0,
                    "atomic_bribe_wei": 0,
                    "atomic_pf_only_cnt": 0,
                    "atomic_pf_only_wei": 0,
                }
                edge_agg[ekey] = cur
            cur["tx_count"] += int(e["tx_count"])
            cur["total_bribe_wei"] += parse_int_wei(e["total_bribe_wei"])
            cur["atomic_cnt"] += int(e["atomic_cnt"])
            cur["atomic_bribe_wei"] += parse_int_wei(e["atomic_bribe_wei"])
            cur["atomic_pf_only_cnt"] += int(e.get("atomic_pf_only_cnt", 0))
            cur["atomic_pf_only_wei"] += parse_int_wei(e.get("atomic_pf_only_wei", 0))

        # Bot stats
        for bs in blk.get("bot_stats") or []:
            bot = bs["bot"]
            cur = bot_agg.get(bot)
            if cur is None:
                cur = {
                    "bot": bot,
                    "tx_count": 0, "coinbase_wei": 0, "priority_fee_wei": 0, "total_bribe_wei": 0,
                    "atomic_std_cnt": 0, "atomic_std_bribe_wei": 0,
                    "atomic_trs_cnt": 0, "atomic_trs_bribe_wei": 0,
                    "cross_tx_cnt": 0, "cross_tx_bribe_wei": 0,
                    "atomic_cb_only_cnt": 0, "atomic_cb_only_wei": 0,
                    "atomic_both_pay_cnt": 0, "atomic_both_pay_wei": 0,
                    "atomic_pf_only_cnt": 0, "atomic_pf_only_wei": 0,
                    "atomic_coinbase_part_wei": 0, "atomic_priority_part_wei": 0,
                    "lp_or_bounty_cnt": 0, "lp_or_bounty_bribe_wei": 0,
                    "liq_cnt": 0, "liq_bribe_wei": 0,
                    "unclosed_multi_cnt": 0, "unclosed_multi_bribe_wei": 0,
                    "single_swap_cnt": 0, "single_swap_bribe_wei": 0,
                    "other_cnt": 0, "other_bribe_wei": 0,
                    "atomic_uni_cb_cnt": 0, "atomic_uni_cb_bribe_wei": 0,
                    "atomic_other_dex_cb_cnt": 0, "atomic_other_dex_cb_bribe_wei": 0,
                    "atomic_flash_only_cnt": 0, "atomic_flash_only_bribe_wei": 0,
                    "atomic_other_reent_cnt": 0, "atomic_other_reent_bribe_wei": 0,
                    "atomic_no_cb_cnt": 0, "atomic_no_cb_bribe_wei": 0,
                    "atomic_propamm_cnt": 0, "atomic_tob_cnt": 0,
                    "atomic_eth_gross_wei": 0, "atomic_eth_settled_cnt": 0,
                    "max_bribe_wei": 0, "max_atomic_bribe_wei": 0,
                    "sample_eoa": bs.get("sample_eoa", ""),
                    "sample_tx": bs.get("sample_tx", ""),
                    "sample_atomic_tx": bs.get("sample_atomic_tx", ""),
                    "sample_pf_only_atomic_tx": bs.get("sample_pf_only_atomic_tx", ""),
                    "sample_no_cb_atomic_tx": bs.get("sample_no_cb_atomic_tx", ""),
                }
                bot_agg[bot] = cur
            for k in list(cur.keys()):
                if k in ("bot", "sample_eoa", "sample_tx", "sample_atomic_tx", "sample_pf_only_atomic_tx", "sample_no_cb_atomic_tx"):
                    continue
                if k in ("max_bribe_wei", "max_atomic_bribe_wei"):
                    v = parse_int_wei(bs.get(k, 0))
                    if v > cur[k]:
                        cur[k] = v
                elif k.endswith("_wei"):
                    cur[k] += parse_int_wei(bs.get(k, 0))
                else:
                    cur[k] += int(bs.get(k, 0))
            for sk in ("sample_eoa", "sample_tx", "sample_atomic_tx", "sample_pf_only_atomic_tx", "sample_no_cb_atomic_tx"):
                if not cur[sk] and bs.get(sk):
                    cur[sk] = bs[sk]

        # Cross-tx loops
        all_cross_tx.extend(blk.get("cross_tx_loops") or [])

        # Protocol gaps (tx-deduped)
        for gc in blk.get("protocol_gap_summary") or []:
            gkey = (gc["status"], gc["selector"])
            cur = gap_agg.get(gkey)
            if cur is None:
                cur = {
                    "status": gc["status"],
                    "selector": gc["selector"],
                    "tx_count": 0,
                    "coinbase_wei": 0,
                    "priority_fee_wei": 0,
                    "total_bribe_wei": 0,
                    "uni_cb_tx_count": 0,
                    "uni_cb_wei": 0,
                    "non_uni_tx_count": 0,
                    "non_uni_wei": 0,
                    "pf_only_tx_count": 0,
                    "pf_only_wei": 0,
                    "sample_tx": gc.get("sample_tx", ""),
                    "sample_target": gc.get("sample_target", ""),
                    "covered_by_selectors": set(),
                }
                gap_agg[gkey] = cur
            cnt = int(gc["tx_count"])
            cbw = parse_int_wei(gc["coinbase_wei"])
            pfw = parse_int_wei(gc["priority_fee_wei"])
            tot = cbw + pfw
            cur["tx_count"] += cnt
            cur["coinbase_wei"] += cbw
            cur["priority_fee_wei"] += pfw
            cur["total_bribe_wei"] += tot
            if gc.get("callback_bucket") == "UNI_CALLBACK":
                cur["uni_cb_tx_count"] += cnt
                cur["uni_cb_wei"] += tot
            else:
                cur["non_uni_tx_count"] += cnt
                cur["non_uni_wei"] += tot
            if gc.get("payment_channel") == "PRIORITY_FEE_ONLY":
                cur["pf_only_tx_count"] += cnt
                cur["pf_only_wei"] += tot
            cur["covered_by_selectors"].update(gc.get("covered_by_selectors") or [])

        for gt in blk.get("protocol_gap_targets") or []:
            tkey = (gt["status"], gt["selector"], gt["target"])
            cur = gap_tgt_agg.get(tkey)
            if cur is None:
                cur = {"status": gt["status"], "selector": gt["selector"], "target": gt["target"], "tx_count": 0, "total_bribe_wei": 0}
                gap_tgt_agg[tkey] = cur
            cur["tx_count"] += int(gt["tx_count"])
            cur["total_bribe_wei"] += parse_int_wei(gt["total_bribe_wei"])

        for u in blk.get("unknown_callback_selectors") or []:
            sel = u["selector"]
            cur = unk_cb_agg.get(sel)
            if cur is None:
                cur = {
                    "selector": sel,
                    "tx_count": 0,
                    "atomic_cnt": 0,
                    "total_bribe_wei": 0,
                    "atomic_bribe_wei": 0,
                    "sample_tx": u.get("sample_tx", ""),
                    "sample_bot": u.get("sample_bot", ""),
                }
                unk_cb_agg[sel] = cur
            cur["tx_count"] += int(u["tx_count"])
            cur["atomic_cnt"] += int(u["atomic_cnt"])
            cur["total_bribe_wei"] += parse_int_wei(u["total_bribe_wei"])
            cur["atomic_bribe_wei"] += parse_int_wei(u["atomic_bribe_wei"])

    # Global 0-wei conservation assertion across the entire window!
    global_l0_totals = {
        "tx_count": l0_tx_total,
        "coinbase_wei": str(l0_cb_total),
        "priority_fee_wei": str(l0_pf_total),
        "total_bribe_wei": str(l0_cb_total + l0_pf_total),
    }
    global_l1_summary = {
        b: {
            "tx_count": l1_totals[b]["tx_count"],
            "coinbase_wei": str(l1_totals[b]["coinbase_wei"]),
            "priority_fee_wei": str(l1_totals[b]["priority_fee_wei"]),
            "total_bribe_wei": str(l1_totals[b]["total_bribe_wei"]),
        }
        for b in L1_BUCKETS
    }
    assert_zero_wei_conservation(global_l0_totals, global_l1_summary, context="aggregate_census")

    # Form B: Union-Find (bot, eoa) connected-component team clustering
    uf = _UnionFind()
    atomic_edges = [e for e in edge_agg.values() if e["atomic_cnt"] > 0]
    for e in atomic_edges:
        uf.union(f"B:{e['bot']}", f"E:{e['eoa']}")

    cluster_acc: Dict[str, Dict[str, Any]] = {}
    for e in atomic_edges:
        root = uf.find(f"B:{e['bot']}")
        c = cluster_acc.get(root)
        if c is None:
            c = {
                "bots": defaultdict(int),
                "eoas": defaultdict(int),
                "atomic_cnt": 0,
                "atomic_bribe_wei": 0,
                "atomic_pf_only_cnt": 0,
                "atomic_pf_only_wei": 0,
            }
            cluster_acc[root] = c
        c["atomic_cnt"] += e["atomic_cnt"]
        c["atomic_bribe_wei"] += e["atomic_bribe_wei"]
        c["atomic_pf_only_cnt"] += e["atomic_pf_only_cnt"]
        c["atomic_pf_only_wei"] += e["atomic_pf_only_wei"]
        c["bots"][e["bot"]] += e["atomic_bribe_wei"]
        c["eoas"][e["eoa"]] += e["atomic_bribe_wei"]

    clusters: List[Dict[str, Any]] = []
    cluster_shape_stats: Dict[str, Dict[str, Any]] = {}
    bot_to_cluster_id: Dict[str, Tuple[str, str]] = {}

    for idx, c in enumerate(
        sorted(cluster_acc.values(), key=lambda x: x["atomic_bribe_wei"], reverse=True),
        start=1,
    ):
        bot_count = len(c["bots"])
        eoa_count = len(c["eoas"])
        if bot_count > 1 and eoa_count > 1:
            shape = "MULTI_EOA_MULTI_BOT"
        elif eoa_count > 1:
            shape = "MULTI_EOA_SINGLE_BOT"
        elif bot_count > 1:
            shape = "SINGLE_EOA_MULTI_BOT"
        else:
            shape = "SINGLE_EOA_SINGLE_BOT"

        sorted_bots = sorted(c["bots"].items(), key=lambda kv: kv[1], reverse=True)
        sorted_eoas = sorted(c["eoas"].items(), key=lambda kv: kv[1], reverse=True)
        cid = f"CL-{idx:04d}"
        for b_addr, _ in sorted_bots:
            bot_to_cluster_id[b_addr] = (cid, shape)

        clusters.append({
            "rank": idx,
            "cluster_id": cid,
            "shape": shape,
            "bot_count": bot_count,
            "eoa_count": eoa_count,
            "atomic_cnt": c["atomic_cnt"],
            "atomic_bribe_wei": str(c["atomic_bribe_wei"]),
            "atomic_bribe_eth": round(wei_to_eth_float(c["atomic_bribe_wei"]), 6),
            "atomic_pf_only_cnt": c["atomic_pf_only_cnt"],
            "atomic_pf_only_wei": str(c["atomic_pf_only_wei"]),
            "primary_bot": sorted_bots[0][0],
            "primary_eoa": sorted_eoas[0][0],
            "bots": [a for a, _ in sorted_bots],
            "eoas": [a for a, _ in sorted_eoas],
        })

        cs = cluster_shape_stats.setdefault(shape, {
            "clusters": 0, "bots": 0, "eoas": 0,
            "atomic_cnt": 0, "atomic_bribe_wei": 0,
            "atomic_pf_only_cnt": 0, "atomic_pf_only_wei": 0,
        })
        cs["clusters"] += 1
        cs["bots"] += bot_count
        cs["eoas"] += eoa_count
        cs["atomic_cnt"] += c["atomic_cnt"]
        cs["atomic_bribe_wei"] += c["atomic_bribe_wei"]
        cs["atomic_pf_only_cnt"] += c["atomic_pf_only_cnt"]
        cs["atomic_pf_only_wei"] += c["atomic_pf_only_wei"]

    # Cross-tx summary
    all_cross_tx.sort(key=lambda p: parse_int_wei(p["combined_bribe_wei"]), reverse=True)
    xtx_by_sub: Dict[str, Dict[str, int]] = {}
    xtx_by_ch: Dict[str, Dict[str, int]] = {}
    xtx_l0_legs = 0
    xtx_cb_wei = 0
    xtx_pf_wei = 0
    xtx_tot_wei = 0
    xtx_eth_surplus_wei = 0
    for p in all_cross_tx:
        legs = (1 if p.get("is_l0_a") else 0) + (1 if p.get("is_l0_b") else 0)
        cbw = parse_int_wei(p["combined_coinbase_wei"])
        pfw = parse_int_wei(p["combined_priority_fee_wei"])
        tot = parse_int_wei(p["combined_bribe_wei"])
        es = max(0, parse_int_wei(p["combined_eth_surplus_wei"]))
        xtx_l0_legs += legs
        xtx_cb_wei += cbw
        xtx_pf_wei += pfw
        xtx_tot_wei += tot
        xtx_eth_surplus_wei += es
        for mapping, key in ((xtx_by_sub, p["sub_type"]), (xtx_by_ch, p["payment_channel"])):
            m = mapping.setdefault(key, {
                "pairs": 0, "l0_txs": 0, "coinbase_wei": 0, "priority_fee_wei": 0,
                "bribe_wei": 0, "eth_surplus_wei": 0,
            })
            m["pairs"] += 1
            m["l0_txs"] += legs
            m["coinbase_wei"] += cbw
            m["priority_fee_wei"] += pfw
            m["bribe_wei"] += tot
            m["eth_surplus_wei"] += es

    # Protocol gap rows with target breakdown
    tgts_by_status_sel: Dict[Tuple[str, str], List[Dict[str, Any]]] = defaultdict(list)
    for t in gap_tgt_agg.values():
        tgts_by_status_sel[(t["status"], t["selector"])].append(t)
    for arr in tgts_by_status_sel.values():
        arr.sort(key=lambda x: x["total_bribe_wei"], reverse=True)

    protocol_gaps: List[Dict[str, Any]] = []
    for (status, sel), r in sorted(
        gap_agg.items(), key=lambda kv: kv[1]["total_bribe_wei"], reverse=True
    ):
        tgts = tgts_by_status_sel.get((status, sel)) or []
        top_target = tgts[0]["target"] if tgts else r["sample_target"]
        top_target_wei = tgts[0]["total_bribe_wei"] if tgts else 0
        cov_sels_str = "|".join(sorted(r["covered_by_selectors"]))

        if status == "FOLDED_WRAPPER_TARGET":
            note = "wrapper_of:" + ",".join(sorted(wrapper_by_addr.get(top_target, ())))
        elif status == "FOLDED_STATELESS_ROUTER":
            note = "stateless_router"
        elif status == "FOLDED_INTERNAL_SUB_SELECTOR":
            parents = sorted(fam for fam, subs in sub_by_fam.items() if sel in subs)
            note = "internal_sub_of:" + ",".join(parents)
        elif status == "FOLDED_NESTED_SUBCALL":
            note = f"nested_internal_subcall(covered_target:{cov_sels_str})" if cov_sels_str else "nested_internal_subcall"
        elif status == "SAME_POOL_ALT_SELECTOR":
            note = f"same_pool_covered_by:{cov_sels_str or 'catalog'}"
        elif status == "COVERED_ENABLED":
            info = enabled_sels.get(sel) or funding_sels.get(sel) or {}
            note = info.get("domain", "enabled")
        elif status == "COVERED_DISABLED":
            note = "disabled_family"
        else:
            note = "unadapted_direct_venue"

        protocol_gaps.append({
            "status": status,
            "selector": sel,
            "note": note,
            "atomic_tx_count": r["tx_count"],
            "total_bribe_wei": str(r["total_bribe_wei"]),
            "coinbase_wei": str(r["coinbase_wei"]),
            "priority_fee_wei": str(r["priority_fee_wei"]),
            "total_bribe_eth": fmt_eth(r["total_bribe_wei"], 4),
            "pf_only_tx_count": r["pf_only_tx_count"],
            "pf_only_wei": str(r["pf_only_wei"]),
            "uni_cb_tx_count": r["uni_cb_tx_count"],
            "uni_cb_wei": str(r["uni_cb_wei"]),
            "non_uni_tx_count": r["non_uni_tx_count"],
            "non_uni_wei": str(r["non_uni_wei"]),
            "distinct_targets": len(tgts),
            "top_target": top_target,
            "top_target_wei": str(top_target_wei),
            "sample_tx": r["sample_tx"],
        })

    # Bot EOA counts
    bot_eoas: Dict[str, Set[str]] = defaultdict(set)
    for e in edge_agg.values():
        bot_eoas[e["bot"]].add(e["eoa"])

    bots_out: List[Dict[str, Any]] = []
    for b in sorted(
        bot_agg.values(),
        key=lambda x: (x["atomic_std_bribe_wei"] + x["atomic_trs_bribe_wei"], x["total_bribe_wei"]),
        reverse=True,
    ):
        atom_cnt = b["atomic_std_cnt"] + b["atomic_trs_cnt"]
        atom_wei = b["atomic_std_bribe_wei"] + b["atomic_trs_bribe_wei"]
        cid, cshape = bot_to_cluster_id.get(b["bot"], ("", ""))
        out_b = {
            k: (str(v) if k.endswith("_wei") and isinstance(v, int) else v)
            for k, v in b.items()
        }
        out_b["atomic_cnt"] = atom_cnt
        out_b["atomic_bribe_wei"] = str(atom_wei)
        out_b["atomic_bribe_eth"] = round(wei_to_eth_float(atom_wei), 6)
        out_b["total_bribe_eth"] = round(wei_to_eth_float(b["total_bribe_wei"]), 6)
        out_b["distinct_atomic_eoas"] = len(bot_eoas.get(b["bot"], ()))
        out_b["cluster_id"] = cid
        out_b["cluster_shape"] = cshape
        bots_out.append(out_b)

    miners_out = [
        {
            k: (str(v) if k.endswith("_wei") and isinstance(v, int) else v)
            for k, v in m.items()
        }
        for m in sorted(miner_agg.values(), key=lambda x: x["total_bribe_wei"], reverse=True)
    ]

    funnel_out = []
    for l1 in L1_BUCKETS:
        for ch in PAYMENT_CHANNELS:
            for cb in CALLBACK_BUCKETS:
                c = funnel_agg.get((l1, cb, ch))
                if not c or c["tx_count"] == 0:
                    continue
                funnel_out.append({
                    k: (str(v) if k.endswith("_wei") and isinstance(v, int) else v)
                    for k, v in c.items()
                })

    def _str_dict_wei(d: Dict[str, Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
        return {
            outer_k: {
                k: (str(v) if k.endswith("_wei") and isinstance(v, int) else v)
                for k, v in inner.items()
            }
            for outer_k, inner in d.items()
        }

    return {
        "schema_version": "competitor-census/v3",
        "window": {
            "from_block": min(block_nums) if block_nums else None,
            "to_block": max(block_nums) if block_nums else None,
            "blocks_scanned": len(ordered_blocks),
            "total_txs": total_txs_all,
            "succeeded_txs": succeeded_txs_all,
        },
        "l0_totals": global_l0_totals,
        "l1_summary": global_l1_summary,
        "conservation_verified_zero_wei": True,
        "payment_channels": _str_dict_wei(ch_agg),
        "callback_buckets": _str_dict_wei(cb_agg),
        "arb_counts": arb_counts,
        "arb_gross_profit_wei": {k: str(v) for k, v in arb_gross_sums.items()},
        "arb_builder_pay_wei": {k: str(v) for k, v in arb_pay_sums.items()},
        "three_stage_comparison": {
            "stage_a_legacy21_uni_cb_coinbase_only": {
                "atomic_tx": st_a_tx,
                "coinbase_wei": str(st_a_cb_wei),
                "coinbase_eth": fmt_eth(st_a_cb_wei, 4),
            },
            "stage_b_dynamic_miners_no_cb_filter_coinbase_included": {
                "single_tx_atomic_tx": st_b_tx,
                "coinbase_part_wei": str(st_b_cb_wei),
                "total_with_pf_wei": str(st_b_tot_wei),
            },
            "stage_c_priority_fee_only_incremental": {
                "single_tx_atomic_tx": st_c_pf_only_tx,
                "priority_fee_wei": str(st_c_pf_only_wei),
            },
            "stage_c_full_dual_bribe_all_closed_loop": {
                "single_tx_atomic_tx": st_b_tx + st_c_pf_only_tx,
                "single_tx_atomic_total_wei": str(st_b_tot_wei + st_c_pf_only_wei),
                "cross_tx_pairs": len(all_cross_tx),
                "cross_tx_l0_legs": xtx_l0_legs,
                "cross_tx_total_wei": str(xtx_tot_wei),
                "combined_closed_loop_tx": st_b_tx + st_c_pf_only_tx + xtx_l0_legs,
                "combined_closed_loop_total_wei": str(st_b_tot_wei + st_c_pf_only_wei + xtx_tot_wei),
            },
            "non_legacy21_miners_atomic": {
                "tx_count": non_legacy21_atomic_tx,
                "total_wei": str(non_legacy21_atomic_wei),
            },
        },
        "funnel": funnel_out,
        "cluster_shape_stats": _str_dict_wei(cluster_shape_stats),
        "team_clusters": clusters,
        "cross_tx_summary": {
            "total_pairs": len(all_cross_tx),
            "total_l0_txs_promoted": xtx_l0_legs,
            "total_coinbase_wei": str(xtx_cb_wei),
            "total_priority_fee_wei": str(xtx_pf_wei),
            "total_combined_bribe_wei": str(xtx_tot_wei),
            "total_combined_eth_surplus_wei": str(xtx_eth_surplus_wei),
            "by_sub_type": _str_dict_wei(xtx_by_sub),
            "by_payment_channel": _str_dict_wei(xtx_by_ch),
        },
        "cross_tx_loops": all_cross_tx,
        "protocol_gaps": protocol_gaps,
        "bots": bots_out,
        "miners": miners_out,
        "unknown_callback_selectors": [
            {
                k: (str(v) if k.endswith("_wei") and isinstance(v, int) else v)
                for k, v in u.items()
            }
            for u in sorted(unk_cb_agg.values(), key=lambda x: x["total_bribe_wei"], reverse=True)
        ],
    }


def write_census_csvs(census: Dict[str, Any], out_dir: Union[str, Path]) -> List[str]:
    """Write compact Census v3 CSV reports (funnel, bots, clusters, cross-tx, protocol gaps)."""
    d = Path(out_dir)
    d.mkdir(parents=True, exist_ok=True)
    written: List[str] = []

    if census.get("funnel"):
        p = d / "competitor_census_funnel.csv"
        _write_csv(
            p,
            [
                "l1_bucket", "payment_channel", "callback_bucket", "tx_count",
                "total_bribe_wei", "coinbase_wei", "priority_fee_wei",
                "eth_settled_cnt", "eth_gross_wei", "propamm_cnt", "tob_cnt",
                "treasury_rescued_cnt", "eip7702_cnt", "sample_tx",
            ],
            census["funnel"],
        )
        written.append(str(p))

    if census.get("bots"):
        p = d / "competitor_census_bots.csv"
        _write_csv(
            p,
            [
                "bot", "cluster_id", "cluster_shape", "distinct_atomic_eoas",
                "tx_count", "total_bribe_wei", "coinbase_wei", "priority_fee_wei",
                "atomic_cnt", "atomic_bribe_wei", "atomic_pf_only_cnt", "atomic_pf_only_wei",
                "atomic_uni_cb_cnt", "atomic_no_cb_cnt", "atomic_propamm_cnt",
                "sample_eoa", "sample_atomic_tx",
            ],
            census["bots"][:250],
        )
        written.append(str(p))

    multi_clusters = [c for c in census.get("team_clusters") or [] if c["shape"] != "SINGLE_EOA_SINGLE_BOT"]
    if multi_clusters:
        p = d / "competitor_census_team_clusters.csv"
        _write_csv(
            p,
            [
                "rank", "cluster_id", "shape", "bot_count", "eoa_count",
                "atomic_cnt", "atomic_bribe_wei", "atomic_pf_only_cnt", "atomic_pf_only_wei",
                "primary_bot", "primary_eoa",
            ],
            multi_clusters[:200],
        )
        written.append(str(p))

    if census.get("cross_tx_loops"):
        p = d / "competitor_census_cross_tx_loops.csv"
        _write_csv(
            p,
            [
                "block_number", "sub_type", "payment_channel", "bribe_mode", "pattern",
                "tx_idx_gap", "combined_bribe_wei", "combined_coinbase_wei",
                "combined_priority_fee_wei", "combined_eth_surplus_wei",
                "tx_a_hash", "tx_a_index", "eoa_a", "bot_a",
                "tx_b_hash", "tx_b_index", "eoa_b", "bot_b",
                "matched_token", "closure_rel_err",
            ],
            census["cross_tx_loops"][:1000],
        )
        written.append(str(p))

    if census.get("protocol_gaps"):
        p = d / "competitor_census_protocol_gaps.csv"
        _write_csv(
            p,
            [
                "status", "selector", "note", "atomic_tx_count",
                "total_bribe_wei", "coinbase_wei", "priority_fee_wei",
                "pf_only_tx_count", "uni_cb_tx_count", "non_uni_tx_count",
                "distinct_targets", "top_target", "top_target_wei", "sample_tx",
            ],
            census["protocol_gaps"][:250],
        )
        written.append(str(p))

    return written


# ---------------------------------------------------------------------------
# DuckDB Parquet Loader (Fallback for raw Parquet shards + companion CSV/Parquet)
# ---------------------------------------------------------------------------
def _load_blocks_from_raw_parquet_duckdb(
    parquet_dir: Path,
    receipts_pf_path: Optional[Path],
    miners_csv_path: Optional[Path],
    block_filter: Optional[Set[int]] = None,
    duckdb_bin: str = DEFAULT_DUCKDB_BIN,
) -> List[Dict[str, Any]]:
    """Read raw `ethereum-parquet-trace-store/v1` Parquet shards via `/usr/local/bin/duckdb` CLI."""
    parquet_files = sorted(str(p) for p in parquet_dir.rglob("*.parquet") if "receipts_pf" not in p.parts)
    if not parquet_files:
        raise FileNotFoundError(f"No .parquet trace shards found under {parquet_dir}")

    files_sql = ", ".join(f"'{f.replace(chr(39), chr(39)*2)}'" for f in parquet_files)
    where_clauses: List[str] = []
    if block_filter:
        bmin, bmax = min(block_filter), max(block_filter)
        where_clauses.append(f"r.block_number BETWEEN {bmin} AND {bmax}")
    where_sql = ("WHERE " + " AND ".join(where_clauses)) if where_clauses else ""

    joins = ""
    miner_expr = "'' AS miner"
    base_fee_expr = "'0' AS base_fee_wei"
    pf_expr = "'0' AS priority_fee_wei"
    gas_expr = "0 AS gas_used"
    eff_gp_expr = "'0' AS effective_gas_price_wei"

    if miners_csv_path and miners_csv_path.is_file():
        mp = str(miners_csv_path).replace("'", "''")
        joins += f" LEFT JOIN read_csv_auto('{mp}', header=true) m ON r.block_number = CAST(m.block_number AS BIGINT)"
        miner_expr = "lower(coalesce(m.miner, '')) AS miner"
        base_fee_expr = "CAST(coalesce(m.base_fee_wei, 0) AS VARCHAR) AS base_fee_wei"

    if receipts_pf_path and receipts_pf_path.is_file():
        pp = str(receipts_pf_path).replace("'", "''")
        reader = f"read_parquet('{pp}')" if str(receipts_pf_path).endswith(".parquet") else f"read_csv_auto('{pp}', header=true)"
        joins += f" LEFT JOIN {reader} pf ON r.block_number = CAST(pf.block_number AS BIGINT) AND r.transaction_index = CAST(pf.transaction_index AS BIGINT)"
        pf_expr = "CAST(coalesce(pf.priority_fee_wei, 0) AS VARCHAR) AS priority_fee_wei"

    sql = f"""
    SELECT
      r.tx_hash, r.block_hash, r.block_number, r.transaction_index, r.receipt_status,
      r.from_address, r.to_address, r.input, r.value, r.trace_rows_present,
      r.traces, r.logs,
      {miner_expr}, {base_fee_expr}, {pf_expr}, {gas_expr}, {eff_gp_expr}
    FROM read_parquet([{files_sql}]) r
    {joins}
    {where_sql}
    ORDER BY r.block_number, r.transaction_index;
    """
    proc = subprocess.run(
        [duckdb_bin, "-jsonlines", "-c", sql],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"duckdb failed ({proc.returncode}): {proc.stderr.strip()}")

    by_block: Dict[int, List[Dict[str, Any]]] = defaultdict(list)
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line or not line.startswith("{"):
            continue
        row = json.loads(line)
        bn = int(row["block_number"])
        if block_filter and bn not in block_filter:
            continue
        by_block[bn].append(row)

    blocks_out: List[Dict[str, Any]] = []
    for bn in sorted(by_block.keys()):
        brows = by_block[bn]
        first = brows[0]
        blocks_out.append({
            "block_meta": {
                "block_number": bn,
                "block_hash": normalize_hex(first.get("block_hash")),
                "parent_hash": "",
                "miner": normalize_addr(first.get("miner") or ZERO_ADDR),
                "extra_data": "0x",
                "timestamp": 0,
                "base_fee_wei": parse_int_wei(first.get("base_fee_wei")),
                "gas_used": 0,
                "gas_limit": 0,
                "tx_count": len(brows),
            },
            "rows": brows,
        })
    return blocks_out


# ---------------------------------------------------------------------------
# CLI Entrypoint (Consumer 1: `census`, Consumer 2: `scan-blocks`)
# ---------------------------------------------------------------------------
def _cmd_scan_blocks(args: argparse.Namespace) -> int:
    t0 = time.time()
    blocks = parse_blocks_arg(args.blocks)
    cache_dir = Path(args.cache_dir)
    need_reth = args.force_rebuild or any(
        not _cache_file_path(cache_dir, bn).is_file() for bn in blocks
    )
    policy = None
    reth = None
    if need_reth:
        policy = load_rust_coverage_policy(
            venues_root=args.venues_root,
            release_dir=args.release_dir,
            candidate_instances_path=args.candidate_instances,
        )
        reth_exporter = _import_reth_exporter()
        reth = reth_exporter.LoopbackRethRpc(args.reth_rpc)

    results: List[Dict[str, Any]] = []
    cache_hits = 0
    cache_misses = 0
    for bn in blocks:
        before_calls = reth.rpc_calls if reth is not None else 0
        res = get_or_build_block_competitors(
            bn,
            cache_dir=cache_dir,
            reth=reth,
            policy=policy,
            force_rebuild=args.force_rebuild,
        )
        after_calls = reth.rpc_calls if reth is not None else 0
        if after_calls == before_calls:
            cache_hits += 1
        else:
            cache_misses += 1
        results.append(res)

    census = aggregate_census(results, policy=policy)
    summary = {
        "schema_version": SCHEMA_VERSION,
        "cache_dir": str(cache_dir.resolve()),
        "blocks_requested": len(blocks),
        "cache_hits": cache_hits,
        "cache_misses": cache_misses,
        "rpc_calls": reth.rpc_calls if reth is not None else 0,
        "elapsed_sec": round(time.time() - t0, 3),
        "window": census["window"],
        "l0_totals": census["l0_totals"],
        "l1_summary": census["l1_summary"],
        "conservation_verified_zero_wei": census["conservation_verified_zero_wei"],
        "arb_counts": census["arb_counts"],
        "arb_gross_profit_wei": census["arb_gross_profit_wei"],
        "arb_builder_pay_wei": census["arb_builder_pay_wei"],
    }
    if args.out_json:
        _atomic_write_json(Path(args.out_json), summary)
    print(json.dumps(summary, indent=2))
    return 0


def _cmd_census(args: argparse.Namespace) -> int:
    t0 = time.time()
    policy = load_rust_coverage_policy(
        venues_root=args.venues_root,
        release_dir=args.release_dir,
        candidate_instances_path=args.candidate_instances,
    )
    block_filter: Optional[Set[int]] = set(parse_blocks_arg(args.blocks)) if args.blocks else None
    block_results: List[Dict[str, Any]] = []

    if args.parquet_dir:
        pdir = Path(args.parquet_dir)
        blocks_data: List[Dict[str, Any]]
        if args.receipts_pf or args.miners_csv:
            blocks_data = _load_blocks_from_raw_parquet_duckdb(
                pdir,
                Path(args.receipts_pf) if args.receipts_pf else None,
                Path(args.miners_csv) if args.miners_csv else None,
                block_filter=block_filter,
                duckdb_bin=args.duckdb_bin,
            )
        else:
            reth_exporter = _import_reth_exporter()
            from_b = min(block_filter) if block_filter else None
            to_b = max(block_filter) if block_filter else None
            blocks_data = reth_exporter.load_parquet_blocks(
                str(pdir), from_block=from_b, to_block=to_b, duckdb_bin=args.duckdb_bin
            )
            if block_filter:
                blocks_data = [
                    bd for bd in blocks_data
                    if int(bd["block_meta"]["block_number"]) in block_filter
                ]
        for bd in blocks_data:
            block_results.append(classify_block(bd, policy, ref_prices=None))
    elif args.cache_dir and not args.blocks:
        cdir = Path(args.cache_dir)
        files = sorted(cdir.glob("block_*.json"))
        if not files:
            raise FileNotFoundError(f"No block_*.json cache files found in {cdir}")
        for fp in files:
            with open(fp, "r", encoding="utf-8") as fh:
                res = json.load(fh)
            if res.get("schema_version") != SCHEMA_VERSION:
                raise ValueError(f"Unexpected schema_version in {fp}: {res.get('schema_version')}")
            block_results.append(res)
    elif args.blocks:
        blocks = sorted(block_filter or [])
        cache_dir = Path(args.cache_dir) if args.cache_dir else None
        reth = None
        need_reth = (cache_dir is None) or any(
            not _cache_file_path(cache_dir, bn).is_file() for bn in blocks
        )
        if need_reth:
            reth_exporter = _import_reth_exporter()
            reth = reth_exporter.LoopbackRethRpc(args.reth_rpc)
        for bn in blocks:
            block_results.append(
                get_or_build_block_competitors(bn, cache_dir=cache_dir, reth=reth, policy=policy)
            )
    else:
        raise ValueError("census requires one of --parquet-dir, --cache-dir, or --blocks")

    census = aggregate_census(block_results, policy=policy)
    census["elapsed_sec"] = round(time.time() - t0, 3)
    census["policy_meta"] = {
        "venues_root": policy["venues_root"],
        "release_dir": policy["release_dir"],
        "candidate_instances_path": policy["candidate_instances_path"],
        "enabled_selectors_count": len(policy["enabled_selectors"]),
        "disabled_selectors_count": len(policy["disabled_selectors"]),
        "funding_selectors_count": len(policy["funding_selectors"]),
        "active_selectors_count": (
            len(policy["active_selectors"]) if policy["active_selectors"] is not None else None
        ),
        "covered_targets_count": len(policy["covered_targets"]),
    }

    csv_files: List[str] = []
    if args.out_dir:
        csv_files = write_census_csvs(census, args.out_dir)
        census["csv_files"] = csv_files
    if args.out_json:
        _atomic_write_json(Path(args.out_json), census)

    compact_stdout = {
        "schema_version": census["schema_version"],
        "elapsed_sec": census["elapsed_sec"],
        "window": census["window"],
        "l0_totals": census["l0_totals"],
        "l1_summary": census["l1_summary"],
        "conservation_verified_zero_wei": census["conservation_verified_zero_wei"],
        "arb_counts": census["arb_counts"],
        "arb_gross_profit_wei": census["arb_gross_profit_wei"],
        "arb_builder_pay_wei": census["arb_builder_pay_wei"],
        "cluster_shape_stats": census["cluster_shape_stats"],
        "cross_tx_summary": census["cross_tx_summary"],
        "protocol_gaps_count": len(census["protocol_gaps"]),
        "policy_meta": census["policy_meta"],
        "csv_files": csv_files,
    }
    print(json.dumps(compact_stdout, indent=2))
    return 0


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Unified Competitor Classifier (Census v3 strict rules + CP-0 attribution)"
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_scan = sub.add_parser(
        "scan-blocks",
        help="Populate/reuse per-block competitor cache (<cache_dir>/block_<N>.json)",
    )
    p_scan.add_argument("--blocks", required=True, help="Block range (e.g. 26741582..26741584 or list)")
    p_scan.add_argument("--cache-dir", required=True, help="Per-block competitor cache directory")
    p_scan.add_argument("--reth-rpc", default="http://127.0.0.1:8545", help="Local loopback Reth RPC URL")
    p_scan.add_argument("--venues-root", default=None, help="Path to venues/selector-native")
    p_scan.add_argument("--release-dir", default=None, help="Optional release dir for activeSelectors & catalog")
    p_scan.add_argument("--candidate-instances", default=None, help="Optional path to candidate-instances.ndjson.gz")
    p_scan.add_argument("--force-rebuild", action="store_true", help="Ignore existing cache files and rebuild")
    p_scan.add_argument("--out-json", default=None, help="Optional output summary JSON path")
    p_scan.set_defaults(func=_cmd_scan_blocks)

    p_cen = sub.add_parser(
        "census",
        help="Run full Census v3 aggregation over Reth, cached blocks, or exported Parquet directory",
    )
    p_cen.add_argument("--blocks", default=None, help="Optional block range (e.g. 26741582..26741584)")
    p_cen.add_argument("--cache-dir", default=None, help="Per-block competitor cache directory")
    p_cen.add_argument("--parquet-dir", default=None, help="Exported Parquet directory (reth_exporter format or raw)")
    p_cen.add_argument("--receipts-pf", default=None, help="Optional companion priority-fee Parquet/CSV for raw Parquet")
    p_cen.add_argument("--miners-csv", default=None, help="Optional companion miners CSV for raw Parquet")
    p_cen.add_argument("--reth-rpc", default="http://127.0.0.1:8545", help="Local loopback Reth RPC URL")
    p_cen.add_argument("--venues-root", default=None, help="Path to venues/selector-native")
    p_cen.add_argument("--release-dir", default=None, help="Optional release dir for activeSelectors & catalog")
    p_cen.add_argument("--candidate-instances", default=None, help="Optional path to candidate-instances.ndjson.gz")
    p_cen.add_argument("--duckdb-bin", default=DEFAULT_DUCKDB_BIN, help="Path to duckdb CLI binary")
    p_cen.add_argument("--out-json", default=None, help="Optional full census JSON output path")
    p_cen.add_argument("--out-dir", default=None, help="Optional directory to write Census v3 CSVs")
    p_cen.set_defaults(func=_cmd_census)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
