#!/usr/bin/env python3
"""
Architecture-Independent 7-Checkpoint (CP-0..CP-6) Offline Auditor (Master Plan Section 5.2 & 5.3).

Pure Python 3 standard library ONLY (0 pip dependencies), ZERO Alchemy CU,
strictly sequential local Reth JSON-RPC (concurrency = 1).

Audits BOTH:
  - C14.4+ runs with `<run_dir>/checkpoints.jsonl` (`schema_version == "cp-audit-v1"`), AND
  - Pre-C14.4 legacy runs (e.g. `live-20261229-160646-09c9cb61`, `dryrun-c14-3`) via graceful
    synthesis of CP-1..CP-5 from `orderflow-journal/payloads.jsonl`, `state-stream-shadow.jsonl`,
    `live.log`, `causal-telemetry-summary.json`, `flight-recorder/index.sqlite`, and
    `state-stream-frames*.jsonl`.

Usage:
  scripts/checkpoint-audit.py <run_dir> \\
    [--reth-rpc http://127.0.0.1:8545] \\
    [--blocks <start>..<end>] \\
    [--out-dir <dir>] \\
    [--with-cp6-botvm] \\
    [--botvm-address 0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9] \\
    [--max-cp6-cases 25]
"""

import argparse
import glob
import json
import math
import os
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

# ---------------------------------------------------------------------------
# Protocol-level Ethereum mainnet constants (100% independent of searcher)
# ---------------------------------------------------------------------------
WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"
USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7"
DAI = "0x6b175474e89094c44da98b954eedeac495271d0f"
USDS = "0xdc035d45d973e3ec169d2276ddab16f1e407384f"
USDE = "0x4c9edd5852cd905f086c759e8383e09bff1e68b3"
FRXUSD = "0xcacd6fd266af91b8aed52accc382b4e165586e29"
PYUSD = "0x6c3ea9036406852006290770bedfcaba0e23a0e8"
WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599"
CBBTC = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf"
ZERO_ADDR = "0x0000000000000000000000000000000000000000"
V4_PM = "0x000000000004444c5dc75cb358380d2e3de08a90"
BALANCER_VAULT = "0xba12222222228d8ba445958a75a0704d566bf2c8"
UNIV3_WETH_USDC_500 = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640"
UNIV3_WBTC_WETH_3000 = "0xcbcdf9626bc03e24f779434178a73a0b4bad62ed"

DEFAULT_BOTVM_ADDRESS = "0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9"
DEFAULT_BOTVM_OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c"

TOPIC_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
TOPIC_WETH_DEPOSIT = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c"
TOPIC_WETH_WITHDRAW = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65"

SWAP_TOPICS: Dict[str, str] = {
    "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822": "UniswapV2_Fork",
    "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67": "UniswapV3_Fork",
    "0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83": "PancakeSwapV3",
    "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f": "UniswapV4",
    "0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140": "Curve",
    "0xd013ca23e77a65003c2c659c5442c00c805371b7fc1ebd4c206c41d1536bd90b": "Curve",
    "0xb2e76ae99761dc136e598d4a629bb347eccb9532a5f8bbd72c18467c3c34cc98": "Curve_Crypto",
    "0x143f1f8e861fbdeddd5b46e844b7d3ac7b86a122f36e8c463859ee6811b1f29c": "Curve_Tricrypto",
    "0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b": "BalancerV2",
    "0xc2c0245e056d5fb095f04cd6373bc770802ebd1e6c918eb78fdef843cdb37b0f": "DODO",
    "0x066402325f89c3b8e4f97b044f796b215a021b552645a7308c54463743510346": "FluidDEX",
    "0x4d43295966a35e9d9b17b433b3b9f7561f61f107475e4cc979fb0905d2c7a495": "FluidDEX",
    "0x5b6a0c8d71a79d15235c9c4300c8c8b6826be2f43c32eb9d18be25c39c67dfcf": "EulerSwap",
}

# Standard routers / settlement / AA / bridge contracts (excluded from pool classification & CC FPs)
INFRA_ADDRS: Set[str] = {
    WETH,
    ZERO_ADDR,
    "0x000000000000000000000000000000000000dead",
    "0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad",  # UniversalRouter
    "0x66a9893cc07d91d95644aedd05d03f95e1dba8af",  # UniversalRouter v4
    "0xef1c6e67703c7bd7107eed8303fbe6ec2554bf6b",  # UniversalRouter old
    "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45",  # SwapRouter02
    "0xe592427a0aece92de3edee1f18e0157c05861564",  # SwapRouter
    "0x7a250d5630b4cf539739df2c5dacb4c659f2488d",  # UniV2 Router
    "0x111111125421ca6dc452d289314280a0f8842a65",  # 1inch v6
    "0x1111111254eeb25477b68fb85ed929f73a960582",  # 1inch v5
    "0x9008d19f58aabd9ed0d60971565aa8510560ab41",  # CoW Settlement
    "0x000000000022d473030f116ddee9f6b43ac78ba3",  # Permit2
    "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2",  # Aave V3 Pool
    "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb",  # Morpho Blue
    "0x6131b5fae19ea4f9d964eac0408e4408b66337b5",  # Kyber MetaRouter
    "0xdef1c0ded9bec7f1a1670819833240f027b25eff",  # 0x ExchangeProxy
    "0x0000000000001ff3684f28c67538d4d072c22734",  # 0x Settler
    "0x6352a56caadc4f1e25cd6c75970fa768a3304e64",  # OpenOcean
    "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae",  # LiFi Diamond
    "0x6a000f20005980200259b80c5102003040001068",  # ParaSwap Augustus
}

NON_ARB_TX_TO: Dict[str, str] = {
    "0x9008d19f58aabd9ed0d60971565aa8510560ab41": "CoW_Settlement",
    "0x0000000071727de22e5e9d8baf0edac6f37da032": "ERC4337_EntryPoint_v07",
    "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789": "ERC4337_EntryPoint_v06",
    "0x111111125421ca6dc452d289314280a0f8842a65": "Intent_LimitOrder_1inch_v6",
    "0x1111111254eeb25477b68fb85ed929f73a960582": "Intent_LimitOrder_1inch_v5",
}

PROPAMM_SELECTORS: Dict[str, str] = {
    "0x9908fc8b": "PropAMM_0x9908fc8b",
    "0xe24f0884": "PropAMM_MetricOMM",
}

# Well-known public mainnet PropAMM contracts / maker labels (purely observational on-chain labels)
KNOWN_PROPAMM_POOL_TO_MAKER: Dict[str, str] = {
    "0x4367985a63063fc970b009c6e599e9225181f551": "Goliath",
    "0x79d282a9e14a9ed1f30f458f9529822448d09b01": "ElZorro",
    "0x1b3c6a93eb517a34bdba9ead799080c989e52cae": "ElZorro",
    "0x45662fd79d7216faccfd59a6d274719a75ee1135": "ElZorro",
    "0xc96f780a5d0e16aed2f83b5a7fd043c5edf07ce0": "Blockzen",
    "0x5f4ae506d1ae7531544d7f6c6548ad598176c685": "Wilbrr",
    "0x00000003f1ec2379e79f58e12ec6c4f51ee92149": "Tempest",
    "0x9e1aeed31832656c379b0029bfbf41f1e4be2888": "Tempest",
    "0xb09aaa8933626d7e4c48d65dad2d77021cfbca9a": "Bebop",
    "0xb405eff42177073ec145515e67e1adca8144c44c": "Blazar",
    "0xc72f21e158b62658fdcb745d786a43a205030f3c": "Jolt",
    "0xb8d4e06e3038b07b4376ba3020eabce69f673463": "Kaliber",
    "0xf639cf213b63f7e77d699ff686d591c0ba55fc63": "Kaliber",
    "0xc9a956b5196dfe110debe8781857bc8b97d32091": "Kipseli",
    "0x5cdbe59400cc2efdcc2b54acca4a99fe00dd588c": "Kipseli",
    "0x77047af6cd8f7f84d96a020a2833d24916b75fde": "Stelaxis",
    "0x7a8edc21bb5222e7a72905e86d48baa8baaf949f": "Stelaxis",
    "0x20861433d9119b866eeb398cb1ad46652a3cf953": "TaurusFi",
    "0x7b5e145257ecb84aa35c748b9941df564750a1d0": "Efficient",
    "0x0cc977ac7f1b8c688eef0cd9ef30bb42ecd708e4": "Efficient",
    "0xbb19377f3481b3c47ac946f9ecb339a60895d2c6": "Efficient",
    "0xe844701934d9c6085b292e428f41b911cc0b3872": "Metric",
    "0x30a88bf894d1b806125a23ebf23d715496fd7102": "Metric",
    "0xd255021e507d8678791df1d18a91a400a675db48": "Metric",
    "0x57806ffd46d8707aa87f242c6293d3f3d4455d1c": "Metric",
}

ALL_SOURCES: Tuple[str, ...] = (
    "state-stream",
    "public-mempool",
    "mev-share",
    "servo",
    "mev-blocker",
    "block-scan",
    "claim",
)

CP_KINDS: Tuple[str, ...] = ("CP-1", "CP-2", "CP-3", "CP-4", "CP-5")

CP6_VERDICTS: Tuple[str, ...] = (
    "LANDED_ONCHAIN",
    "WOULD_LAND",
    "LOST_OUTBID",
    "LOST_REVERT",
    "LOST_GAS",
    "LOST_UNLANDED_MAKER",
    "LOST_OVERWRITE",
    "LOST_TIMING",
    "WRONG_BUILDER",
)

KV_RE = re.compile(r"(\w+)=([^\s]+)")


# ---------------------------------------------------------------------------
# Generic parsing & formatting helpers
# ---------------------------------------------------------------------------
def parse_kv(line: str) -> Dict[str, str]:
    return {m.group(1): m.group(2) for m in KV_RE.finditer(line)}


def get_field(obj: Dict[str, Any], *names: str, default: Any = None) -> Any:
    for name in names:
        if name in obj and obj[name] is not None:
            return obj[name]
    return default


def parse_int(raw: Any) -> Optional[int]:
    if raw is None:
        return None
    if isinstance(raw, bool):
        return int(raw)
    if isinstance(raw, int):
        return raw
    s = str(raw).strip()
    if not s or s.lower() in ("none", "null", "n/a"):
        return None
    try:
        if s.startswith(("0x", "0X")):
            return int(s, 16)
        return int(s)
    except ValueError:
        try:
            f = float(s)
            return int(round(f)) if math.isfinite(f) else None
        except ValueError:
            return None


def parse_float(raw: Any) -> Optional[float]:
    if raw is None:
        return None
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return float(raw) if math.isfinite(float(raw)) else None
    s = str(raw).strip()
    if s.endswith("ms"):
        s = s[:-2]
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except ValueError:
        return None


def parse_bool(raw: Any) -> Optional[bool]:
    if raw is None:
        return None
    if isinstance(raw, bool):
        return raw
    s = str(raw).strip().lower()
    if s in ("1", "true", "yes"):
        return True
    if s in ("0", "false", "no"):
        return False
    return None


def parse_iso_to_ms(raw: Any) -> Optional[int]:
    if raw is None:
        return None
    iv = parse_int(raw)
    if iv is not None and iv > 1_000_000_000_000:
        return iv
    s = str(raw).strip()
    if not s:
        return None
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


def pct(num: int, den: int) -> Optional[float]:
    if not den:
        return None
    return round((float(num) * 100.0) / float(den), 2)


def fmt_pct(v: Optional[float]) -> str:
    return f"{v:.2f}%" if isinstance(v, (int, float)) else "n/a"


def fmt_me(wei: Optional[int]) -> str:
    if wei is None:
        return "n/a"
    return f"{wei / 1e15:.4f} mE"


def quantiles(values: Iterable[Optional[float]]) -> Dict[str, Any]:
    clean = sorted(float(v) for v in values if v is not None and math.isfinite(float(v)))
    n = len(clean)
    if n == 0:
        return {"count": 0, "p50": None, "p90": None, "max": None}

    def pick(p: float) -> float:
        idx = max(0, min(n - 1, int(math.ceil(n * p)) - 1))
        return round(clean[idx], 3)

    return {"count": n, "p50": pick(0.50), "p90": pick(0.90), "max": pick(1.00)}


def normalize_source(raw_source: Any, raw_stream: Any = "") -> str:
    candidates = [str(raw_source or "").strip().lower(), str(raw_stream or "").strip().lower()]
    for s in candidates:
        if not s:
            continue
        s_clean = s.replace("_", "-")
        if s_clean in ("mev-share", "mevshare", "flashbots-mev-share") or "mev-share" in s_clean or "mevshare" in s_clean:
            return "mev-share"
        if s_clean in ("mev-blocker", "mevblocker") or "mev-blocker" in s_clean or "mevblocker" in s_clean:
            return "mev-blocker"
        if s_clean in ("servo", "titan-servo", "servo-ofa") or "servo" in s_clean:
            return "servo"
        if s_clean in ("public-mempool", "publicmempool", "mempool", "txpool", "simulated-call") or "mempool" in s_clean:
            return "public-mempool"
        if s_clean in ("claim", "claims", "claim-scan") or "claim" in s_clean:
            return "claim"
        if s_clean in ("block-scan", "blockscan", "tob", "block-scan-tob") or "block-scan" in s_clean or "blockscan" in s_clean:
            return "block-scan"
        if s_clean in ("state-stream", "statestream", "propamm", "prop-amm") or any(
            tok in s_clean for tok in ("titan", "bombora", "beaver", "quasar", "eureka", "buildernet", "state-stream", "statestream", "public-atomic")
        ):
            return "state-stream"
    return "block-scan"


def normalize_checkpoint_kind(raw: Any) -> Optional[str]:
    if raw is None:
        return None
    s = str(raw).strip().upper().replace("_", "-")
    mapping = {
        "CP-1": "CP-1",
        "CP1": "CP-1",
        "CP1INGRESS": "CP-1",
        "CP1-INGRESS": "CP-1",
        "CP-2": "CP-2",
        "CP2": "CP-2",
        "CP2QUOTES": "CP-2",
        "CP2-QUOTES": "CP-2",
        "CP-3": "CP-3",
        "CP3": "CP-3",
        "CP3ENUMSEATS": "CP-3",
        "CP3-ENUM-SEATS": "CP-3",
        "CP-4": "CP-4",
        "CP4": "CP-4",
        "CP4SETTLEBID": "CP-4",
        "CP4-SETTLE-BID": "CP-4",
        "CP-5": "CP-5",
        "CP5": "CP-5",
        "CP5SUBMITRECEIPT": "CP-5",
        "CP5-SUBMIT-RECEIPT": "CP-5",
    }
    return mapping.get(s)


def normalize_maker_slot(raw_slot: Any, bundle_mode: str = "", replacement_uuid: str = "") -> str:
    if raw_slot is not None:
        s = str(raw_slot).strip()
        sl = s.lower()
        if "scale" in sl:
            return sl
        if sl in ("slot0", "0"):
            return "slot0"
        if sl in ("slot1", "1"):
            return "slot1"
        if sl in ("passa", "pass_a", "pass-a"):
            return "passA"
        if sl in ("passb", "pass_b", "pass-b"):
            return "passB"
        if "slot1" in sl:
            return "slot1"
        if "slot0" in sl:
            return "slot0"
        if "overlay:" in sl:
            return "passB"
        if s:
            return s
    bm = (bundle_mode or "").lower()
    ru = (replacement_uuid or "").lower()
    if "-scale" in bm or ":scale" in ru:
        slot_base = "slot1" if ("slot1" in bm or ":slot1:" in ru) else "slot0"
        m = re.search(r"scale(\d+)", ru) or re.search(r"scale(\d+)", bm)
        if m:
            return f"{slot_base}-scale{m.group(1)}"
        return f"{slot_base}-scale"
    if "slot1" in bm or ":slot1:" in ru:
        return "slot1"
    if "passb" in bm or "overlay:" in ru:
        return "passB"
    if "passa" in bm:
        return "passA"
    return "slot0"


def classify_builder(miner: str, extra_hex: str) -> str:
    m = (miner or "").lower()
    ed = ""
    if extra_hex and extra_hex.startswith("0x") and len(extra_hex) > 2:
        try:
            ed = bytes.fromhex(extra_hex[2:]).decode("utf-8", errors="replace")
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


def builder_matches_targets(block_builder: str, target_builders: List[str]) -> bool:
    if not target_builders:
        return True
    bb = (block_builder or "").lower()
    for tb in target_builders:
        t = (tb or "").lower()
        if not t:
            continue
        if t in bb or bb in t:
            return True
        if "titan" in t and "titan" in bb:
            return True
        if "bombora" in t and "bombora" in bb:
            return True
        if "quasar" in t and "quasar" in bb:
            return True
        if "buildernet" in t and "buildernet" in bb:
            return True
        if "beaver" in t and "beaver" in bb:
            return True
        if "rsync" in t and "rsync" in bb:
            return True
        if "mev-blocker" in t or "mevblocker" in t or "mev-share" in t or "servo" in t:
            # Multi-builder OFA relays forward to major builders
            return True
    return False


def classify_builder_receipt(accepted: Optional[bool], http_status: Optional[int], error_raw: Optional[str]) -> str:
    if accepted is True:
        return "accepted"
    err_str = (error_raw or "").strip()
    err_lower = err_str.lower()
    has_error = bool(err_str) and err_lower not in ("none", "null", "false", "ok")
    if (
        http_status is not None
        and 200 <= http_status < 300
        and not (
            has_error
            and any(
                tok in err_lower
                for tok in ("timeout", "timed_out", "connect", "connection", "transport")
            )
        )
    ):
        return "rejected"
    if http_status is not None and (http_status == 0 or http_status < 200 or http_status >= 300):
        return "error"
    if has_error:
        return "error"
    return "rejected"


def decode_revert(output_hex: Optional[str]) -> Optional[str]:
    if not output_hex or output_hex == "0x":
        return None
    h = output_hex[2:] if output_hex.startswith("0x") else output_hex
    if len(h) < 8:
        return f"raw:0x{h}"
    sel = h[:8].lower()
    if sel == "08c379a0" and len(h) >= 8 + 128:
        try:
            offset = int(h[8:72], 16) * 2
            length = int(h[8 + offset : 8 + offset + 64], 16)
            msg_bytes = bytes.fromhex(h[8 + offset + 64 : 8 + offset + 64 + length * 2])
            return f"Error({msg_bytes.decode('utf-8', errors='replace')})"
        except Exception:
            pass
    if sel == "4e487b71" and len(h) >= 8 + 64:
        code = int(h[8:72], 16)
        return f"Panic(0x{code:x})"
    return f"custom:0x{h[:72]}"


# ---------------------------------------------------------------------------
# Strict Sequential Local Reth JSON-RPC Client (concurrency = 1, 0 Alchemy CU)
# ---------------------------------------------------------------------------
class SequentialRethClient:
    def __init__(self, rpc_url: str, timeout: float = 60.0):
        self.rpc_url = rpc_url.strip()
        self.timeout = timeout
        self.rpc_calls = 0
        self._req_id = 0
        self._block_cache: Dict[int, Dict[str, Any]] = {}
        self.reachable: bool = False
        self.head_block: Optional[int] = None
        self.probe_error: Optional[str] = None

    def call(self, method: str, params: List[Any], timeout: Optional[float] = None) -> Dict[str, Any]:
        self._req_id += 1
        self.rpc_calls += 1
        body = json.dumps(
            {"jsonrpc": "2.0", "id": self._req_id, "method": method, "params": params}
        ).encode("utf-8")
        req = urllib.request.Request(
            self.rpc_url,
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout or self.timeout) as resp:
            return json.loads(resp.read().decode("utf-8", errors="replace"))

    def probe(self) -> bool:
        if not self.rpc_url or self.rpc_url.lower() in ("none", "off", "disabled"):
            self.reachable = False
            self.probe_error = "rpc_disabled"
            return False
        try:
            res = self.call("eth_blockNumber", [], timeout=5.0)
            hex_num = res.get("result")
            if isinstance(hex_num, str) and hex_num.startswith("0x"):
                self.head_block = int(hex_num, 16)
                self.reachable = True
                self.probe_error = None
                return True
            self.probe_error = str(res.get("error") or "invalid_blockNumber_response")
        except Exception as exc:
            self.probe_error = str(exc)
        self.reachable = False
        return False

    def get_block(self, bn: int, full_txs: bool = True) -> Optional[Dict[str, Any]]:
        if full_txs and bn in self._block_cache:
            return self._block_cache[bn]
        res = self.call("eth_getBlockByNumber", [hex(bn), full_txs])
        blk = res.get("result")
        if full_txs and isinstance(blk, dict):
            self._block_cache[bn] = blk
        return blk

    def get_block_receipts(self, bn: int, blk: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
        res = self.call("eth_getBlockReceipts", [hex(bn)])
        if isinstance(res.get("result"), list):
            return res["result"]
        if blk is None:
            blk = self.get_block(bn, full_txs=True)
        out: List[Dict[str, Any]] = []
        for tx in (blk or {}).get("transactions", []):
            th = tx["hash"] if isinstance(tx, dict) else tx
            r = self.call("eth_getTransactionReceipt", [th]).get("result")
            if isinstance(r, dict):
                out.append(r)
        return out

    def get_block_traces(self, bn: int) -> Tuple[str, List[Dict[str, Any]]]:
        res = self.call("trace_block", [hex(bn)], timeout=90.0)
        if isinstance(res.get("result"), list):
            return ("trace_block", res["result"])
        res2 = self.call("debug_traceBlockByNumber", [hex(bn), {"tracer": "callTracer"}], timeout=90.0)
        if isinstance(res2.get("result"), list):
            return ("callTracer", res2["result"])
        return ("none", [])

    def get_ref_prices_onchain(self, bn: int) -> Tuple[float, float]:
        """Derives ETH/USD and WBTC/ETH reference spot directly from on-chain UniV3 slot0()."""
        eth_usd = 2000.0
        wbtc_eth = 30.0
        try:
            # slot0() selector = 0x3850c7bd
            r1 = self.call(
                "eth_call", [{"to": UNIV3_WETH_USDC_500, "data": "0x3850c7bd"}, hex(bn)], timeout=10.0
            ).get("result")
            if isinstance(r1, str) and len(r1) >= 66:
                sqrt_p = int(r1[2:66], 16)
                if sqrt_p > 0:
                    # token0=USDC (6 dec), token1=WETH (18 dec) -> price(WETH in USDC) = 1 / ((sqrtP/2^96)^2 * 10^-12)
                    p_t1_per_t0 = (sqrt_p / float(1 << 96)) ** 2
                    if p_t1_per_t0 > 0:
                        eth_usd = round((1.0 / p_t1_per_t0) * 1e12, 4)
        except Exception:
            pass
        try:
            r2 = self.call(
                "eth_call", [{"to": UNIV3_WBTC_WETH_3000, "data": "0x3850c7bd"}, hex(bn)], timeout=10.0
            ).get("result")
            if isinstance(r2, str) and len(r2) >= 66:
                sqrt_p = int(r2[2:66], 16)
                if sqrt_p > 0:
                    # token0=WBTC (8 dec), token1=WETH (18 dec) -> WETH per WBTC = (sqrtP/2^96)^2 / 1e10
                    wbtc_eth = round(((sqrt_p / float(1 << 96)) ** 2) / 1e10, 6)
        except Exception:
            pass
        return (eth_usd, wbtc_eth)


# ---------------------------------------------------------------------------
# Target Block Window Inference
# ---------------------------------------------------------------------------
def parse_blocks_arg(spec: str) -> List[int]:
    s = spec.strip()
    if "..=" in s:
        a, b = s.split("..=", 1)
        return list(range(int(a), int(b) + 1))
    if ".." in s:
        a, b = s.split("..", 1)
        return list(range(int(a), int(b) + 1))
    if "-" in s and not s.startswith("-"):
        a, b = s.split("-", 1)
        return list(range(int(a), int(b) + 1))
    if "," in s:
        return sorted({int(x.strip()) for x in s.split(",") if x.strip()})
    v = int(s)
    return [v]


def infer_target_blocks(run_dir: str) -> Tuple[List[int], str]:
    cp_path = os.path.join(run_dir, "checkpoints.jsonl")
    if os.path.isfile(cp_path):
        blks: Set[int] = set()
        with open(cp_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                bn = parse_int(get_field(obj, "block_number", "blockNumber", "targetBlock"))
                if bn is not None and bn > 0:
                    blks.add(bn)
        if blks:
            return (list(range(min(blks), max(blks) + 1)), "checkpoints.jsonl")

    smoke_path = os.path.join(run_dir, "smoke-score.json")
    if os.path.isfile(smoke_path):
        try:
            sc = json.load(open(smoke_path, "r", encoding="utf-8"))
            bo = sc.get("blocksObserved") or {}
            bmin = parse_int(bo.get("minTargetBlock"))
            bmax = parse_int(bo.get("maxTargetBlock"))
            if bmin is not None and bmax is not None and bmin > 0 and bmax >= bmin:
                return (list(range(bmin, bmax + 1)), "smoke-score.json")
        except Exception:
            pass

    live_log_path = os.path.join(run_dir, "live.log")
    if os.path.isfile(live_log_path):
        blks = set()
        with open(live_log_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if "[searcher/state-stream]" in line or "[searcher/builder-receipt]" in line:
                    kv = parse_kv(line)
                    tb = parse_int(kv.get("target"))
                    if tb is not None and tb > 0:
                        blks.add(tb)
        if blks:
            return (list(range(min(blks), max(blks) + 1)), "live.log")

    shadow_path = os.path.join(run_dir, "state-stream-shadow.jsonl")
    if os.path.isfile(shadow_path):
        blks = set()
        with open(shadow_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                tb = parse_int(obj.get("targetBlock"))
                if tb is not None and tb > 0:
                    blks.add(tb)
        if blks:
            return (list(range(min(blks), max(blks) + 1)), "state-stream-shadow.jsonl")

    payloads_path = os.path.join(run_dir, "orderflow-journal", "payloads.jsonl")
    if os.path.isfile(payloads_path):
        blks = set()
        with open(payloads_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                tb = parse_int(obj.get("targetBlock"))
                if tb is None:
                    hb = parse_int(obj.get("headBlock"))
                    tb = hb + 1 if hb is not None else None
                if tb is not None and tb > 0:
                    blks.add(tb)
        if blks:
            return (list(range(min(blks), max(blks) + 1)), "orderflow-journal/payloads.jsonl")

    return ([], "none")


# ---------------------------------------------------------------------------
# CP-0: Architecture-Independent On-Chain Ground Truth Scanner (Local Reth)
# ---------------------------------------------------------------------------
def _flatten_call_tracer(node: Dict[str, Any], tx_hash: str, path: List[int], out: List[Dict[str, Any]]) -> None:
    if not isinstance(node, dict):
        return
    call_type = (node.get("type") or "CALL").lower()
    entry: Dict[str, Any] = {
        "transactionHash": tx_hash,
        "traceAddress": list(path),
        "type": "suicide" if call_type == "selfdestruct" else ("create" if call_type.startswith("create") else "call"),
        "action": {
            "callType": call_type,
            "from": node.get("from"),
            "to": node.get("to"),
            "value": node.get("value", "0x0"),
            "input": node.get("input", "0x"),
        },
        "result": {"address": node.get("to")} if call_type.startswith("create") else {},
    }
    if node.get("error"):
        entry["error"] = node["error"]
    out.append(entry)
    for idx, child in enumerate(node.get("calls") or []):
        _flatten_call_tracer(child, tx_hash, path + [idx], out)


def token_to_eth_wei(tok: str, raw_amt: int, eth_usd: float, wbtc_eth: float) -> Tuple[int, bool]:
    t = tok.lower()
    if t == WETH:
        return (raw_amt, False)
    if t in (USDC, USDT, PYUSD):
        return (int(round((raw_amt / 1e6) / max(eth_usd, 1.0) * 1e18)), True)
    if t in (DAI, USDS, USDE, FRXUSD):
        return (int(round((raw_amt / 1e18) / max(eth_usd, 1.0) * 1e18)), True)
    if t in (WBTC, CBBTC):
        return (int(round((raw_amt / 1e8) * wbtc_eth * 1e18)), True)
    return (0, True)


def scan_cp0_ground_truth(
    reth: SequentialRethClient,
    target_blocks: List[int],
    extra_pool_to_maker: Optional[Dict[str, str]] = None,
) -> Dict[str, Any]:
    """
    Scans every target block on local Reth (concurrency=1) to identify EVERY on-chain
    atomic closed-cycle arb partitioned into disjoint `U_victim ⊔ U_propamm ⊔ U_public_other`.
    100% independent of searcher internals!
    """
    t0 = time.time()
    pool_to_maker = dict(KNOWN_PROPAMM_POOL_TO_MAKER)
    if extra_pool_to_maker:
        for k, v in extra_pool_to_maker.items():
            pool_to_maker.setdefault(k.lower(), v)

    if not target_blocks or not reth.reachable:
        return {
            "available": False,
            "reason": "no_target_blocks" if not target_blocks else f"reth_unreachable:{reth.probe_error}",
            "blocksScanned": 0,
            "blocks": {},
            "blocksByBuilder": {},
            "totalTxs": 0,
            "succeededTxs": 0,
            "ethUsdRefPrice": None,
            "wbtcEthRefPrice": None,
            "excludedFalsePositives": {},
            "uTotalCount": 0,
            "counts": {"U_victim": 0, "U_propamm": 0, "U_public_other": 0},
            "grossProfitWei": {"U_total": "0", "U_victim": "0", "U_propamm": "0", "U_public_other": "0"},
            "builderPayWei": {"U_total": "0", "U_victim": "0", "U_propamm": "0", "U_public_other": "0"},
            "arbs": [],
            "elapsedSec": round(time.time() - t0, 3),
        }

    # Filter out future/unmined synthetic blocks gracefully
    scannable = [bn for bn in target_blocks if reth.head_block is None or bn <= reth.head_block]
    unmined = [bn for bn in target_blocks if bn not in scannable]
    if not scannable:
        return {
            "available": False,
            "reason": f"blocks_above_reth_head:{min(target_blocks)}>{reth.head_block}",
            "blocksScanned": 0,
            "unminedBlocks": unmined,
            "blocks": {},
            "blocksByBuilder": {},
            "totalTxs": 0,
            "succeededTxs": 0,
            "ethUsdRefPrice": None,
            "wbtcEthRefPrice": None,
            "excludedFalsePositives": {},
            "uTotalCount": 0,
            "counts": {"U_victim": 0, "U_propamm": 0, "U_public_other": 0},
            "grossProfitWei": {"U_total": "0", "U_victim": "0", "U_propamm": "0", "U_public_other": "0"},
            "builderPayWei": {"U_total": "0", "U_victim": "0", "U_propamm": "0", "U_public_other": "0"},
            "arbs": [],
            "elapsedSec": round(time.time() - t0, 3),
        }

    eth_usd, wbtc_eth = reth.get_ref_prices_onchain(scannable[0])

    blocks_meta: Dict[str, Any] = {}
    blocks_by_builder: Counter = Counter()
    excluded_fps: Counter = Counter()
    total_txs = 0
    succ_txs = 0
    all_arbs: List[Dict[str, Any]] = []

    for bn in scannable:
        blk = reth.get_block(bn, full_txs=True)
        if not isinstance(blk, dict):
            continue
        rcpts = reth.get_block_receipts(bn, blk)
        trace_kind, raw_traces = reth.get_block_traces(bn)

        miner = (blk.get("miner") or ZERO_ADDR).lower()
        base_fee = int(blk.get("baseFeePerGas", "0x0"), 16)
        block_ts = int(blk.get("timestamp", "0x0"), 16)
        builder = classify_builder(miner, blk.get("extraData") or "0x")
        txs = blk.get("transactions") or []

        blocks_by_builder[builder] += 1
        total_txs += len(txs)
        blocks_meta[str(bn)] = {
            "blockNumber": bn,
            "hash": blk.get("hash"),
            "miner": miner,
            "builder": builder,
            "baseFeePerGasWei": str(base_fee),
            "timestamp": block_ts,
            "timestampMs": block_ts * 1000,
            "txCount": len(txs),
        }

        traces_by_tx: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        if trace_kind == "trace_block":
            for tr in raw_traces:
                th = tr.get("transactionHash")
                if th:
                    traces_by_tx[th.lower()].append(tr)
        elif trace_kind == "callTracer":
            for tx_obj, tr_wrap in zip(txs, raw_traces):
                th = tx_obj["hash"].lower()
                res_node = tr_wrap.get("result") if isinstance(tr_wrap, dict) else None
                if isinstance(res_node, dict):
                    _flatten_call_tracer(res_node, th, [], traces_by_tx[th])

        rcpt_by_hash = {
            (r.get("transactionHash") or "").lower(): r for r in rcpts if isinstance(r, dict)
        }

        tx_infos: List[Dict[str, Any]] = []
        for idx, tx in enumerate(txs):
            th = tx["hash"].lower()
            rcpt = rcpt_by_hash.get(th) or (rcpts[idx] if idx < len(rcpts) else None)
            if not rcpt:
                tx_infos.append({"idx": idx, "hash": th, "status": 0, "pools": {}, "isCC": False})
                continue
            status = int(rcpt.get("status", "0x0"), 16)
            if status != 1:
                tx_infos.append({"idx": idx, "hash": th, "status": 0, "pools": {}, "isCC": False})
                continue
            succ_txs += 1

            tx_from = (tx.get("from") or "").lower()
            tx_to = (tx.get("to") or "").lower()
            gas_used = int(rcpt.get("gasUsed", "0x0"), 16)
            eff_gp = int(rcpt.get("effectiveGasPrice", hex(base_fee)), 16)
            base_gas_cost = gas_used * base_fee
            priority_fee = gas_used * max(0, eff_gp - base_fee)

            tlist = traces_by_tx.get(th, [])
            reverted_prefixes = {
                tuple(tr.get("traceAddress", []))
                for tr in tlist
                if tr.get("error")
            }

            def is_reverted(ta: List[int]) -> bool:
                for k in range(len(ta) + 1):
                    if tuple(ta[:k]) in reverted_prefixes:
                        return True
                return False

            eth_delta: Dict[str, int] = defaultdict(int)
            coinbase_wei = 0
            called_addrs: Set[str] = set()
            called_selectors: Dict[str, Set[str]] = defaultdict(set)

            for tr in tlist:
                if is_reverted(tr.get("traceAddress", [])):
                    continue
                ttype = tr.get("type")
                act = tr.get("action") or {}
                if ttype == "call":
                    ctype = (act.get("callType") or "call").lower()
                    frm = (act.get("from") or "").lower()
                    to = (act.get("to") or "").lower()
                    val = int(act.get("value", "0x0"), 16)
                    inp = (act.get("input") or "0x").lower()
                    sel = inp[:10] if len(inp) >= 10 else ""
                    if to:
                        called_addrs.add(to)
                        if sel:
                            called_selectors[to].add(sel)
                    if ctype == "call" and val > 0:
                        eth_delta[frm] -= val
                        eth_delta[to] += val
                        if to == miner:
                            coinbase_wei += val
                elif ttype == "suicide":
                    frm = (act.get("address") or "").lower()
                    to = (act.get("refundAddress") or "").lower()
                    val = int(act.get("balance", "0x0"), 16)
                    if val > 0:
                        eth_delta[frm] -= val
                        eth_delta[to] += val
                        if to == miner:
                            coinbase_wei += val
                elif ttype == "create":
                    frm = (act.get("from") or "").lower()
                    res = tr.get("result") or {}
                    to = (res.get("address") or "").lower()
                    val = int(act.get("value", "0x0"), 16)
                    if val > 0 and to:
                        eth_delta[frm] -= val
                        eth_delta[to] += val

            tok_delta: Dict[str, Dict[str, int]] = defaultdict(lambda: defaultdict(int))
            swap_pools: Dict[str, str] = {}
            swap_count = 0
            v4_pool_ids: Set[str] = set()

            for log in rcpt.get("logs") or []:
                topics = [t.lower() for t in (log.get("topics") or [])]
                if not topics:
                    continue
                t0_sig = topics[0]
                addr = (log.get("address") or "").lower()
                data = log.get("data") or "0x"
                if t0_sig == TOPIC_TRANSFER and len(topics) >= 3 and len(data) >= 66:
                    frm = "0x" + topics[1][-40:]
                    to = "0x" + topics[2][-40:]
                    val = int(data[2:66], 16)
                    if val > 0:
                        tok_delta[frm][addr] -= val
                        tok_delta[to][addr] += val
                elif addr == WETH and t0_sig == TOPIC_WETH_DEPOSIT and len(topics) >= 2 and len(data) >= 66:
                    dst = "0x" + topics[1][-40:]
                    val = int(data[2:66], 16)
                    tok_delta[dst][WETH] += val
                    tok_delta[WETH][WETH] -= val
                elif addr == WETH and t0_sig == TOPIC_WETH_WITHDRAW and len(topics) >= 2 and len(data) >= 66:
                    src = "0x" + topics[1][-40:]
                    val = int(data[2:66], 16)
                    tok_delta[src][WETH] -= val
                    tok_delta[WETH][WETH] += val
                elif t0_sig in SWAP_TOPICS:
                    proto = SWAP_TOPICS[t0_sig]
                    swap_count += 1
                    if proto == "UniswapV4" and addr == V4_PM and len(topics) >= 2:
                        pid = topics[1]
                        v4_pool_ids.add(pid)
                        swap_pools[f"{V4_PM}:{pid}"] = "UniswapV4"
                    else:
                        swap_pools[addr] = proto

            unified: Dict[str, Dict[str, int]] = {}
            for a in set(eth_delta.keys()) | set(tok_delta.keys()):
                if a in (WETH, ZERO_ADDR):
                    continue
                d: Dict[str, int] = defaultdict(int)
                if eth_delta[a] != 0:
                    d[WETH] += eth_delta[a]
                for tk, v in tok_delta[a].items():
                    if v != 0:
                        d[tk] += v
                d_clean = {tk: v for tk, v in d.items() if v != 0}
                if d_clean:
                    unified[a] = d_clean

            propamm_pools_hit: Dict[str, Tuple[str, str]] = {}
            for a in called_addrs | set(unified.keys()):
                sels = called_selectors.get(a, set())
                has_flow = a in unified
                if a in pool_to_maker and (has_flow or "0x9908fc8b" in sels or "0xe24f0884" in sels):
                    m = pool_to_maker[a]
                    if "0x9908fc8b" in sels:
                        proto = "PropAMM_0x9908fc8b"
                    elif "0xe24f0884" in sels or m == "Metric":
                        proto = "PropAMM_MetricOMM"
                    else:
                        proto = "PropAMM_Venue"
                    propamm_pools_hit[a] = (m, proto)
                elif has_flow and "0x9908fc8b" in sels:
                    propamm_pools_hit[a] = ("UnknownPropAMM", "PropAMM_0x9908fc8b")
                elif has_flow and "0xe24f0884" in sels:
                    propamm_pools_hit[a] = ("Metric", "PropAMM_MetricOMM")

            pools: Dict[str, str] = dict(swap_pools)
            for a, (_m, proto) in propamm_pools_hit.items():
                if a not in pools:
                    pools[a] = proto
                    swap_count += 1

            # Silent non-infra pools that both receive and send distinct tokens
            for a, d in unified.items():
                if a in (tx_from, tx_to, miner, V4_PM, BALANCER_VAULT) or a in INFRA_ADDRS:
                    continue
                if a in pools:
                    continue
                has_pos = any(v > 0 for v in d.values())
                has_neg = any(v < 0 for v in d.values())
                if has_pos and has_neg:
                    pools[a] = "SilentPool_Other"
                    swap_count += 1

            non_pool_net: Dict[str, int] = defaultdict(int)
            pool_addrs_raw = {p.split(":")[0] for p in pools.keys()}
            if v4_pool_ids:
                pool_addrs_raw.add(V4_PM)
            if any(proto == "BalancerV2" for proto in pools.values()):
                pool_addrs_raw.add(BALANCER_VAULT)

            for a, d in unified.items():
                if a in pool_addrs_raw:
                    continue
                for tk, v in d.items():
                    non_pool_net[tk] += v

            zero_mint_burn = {tk: v for tk, v in tok_delta[ZERO_ADDR].items() if v != 0}
            non_pool_clean = {tk: v for tk, v in non_pool_net.items() if abs(v) > 5}
            pos_tokens = {tk: v for tk, v in non_pool_clean.items() if v > 0}
            neg_tokens = {tk: v for tk, v in non_pool_clean.items() if v < 0}

            builder_pay = coinbase_wei + priority_fee
            is_cc = False
            fp_reason: Optional[str] = None
            profit_tok: Optional[str] = None
            gross_wei = 0
            gross_est = False

            if len(pools) >= 2 and not neg_tokens and pos_tokens:
                # Filter known protocol-level non-arb patterns (CoW, ERC-4337, 1inch intent, pure mint)
                if tx_to in NON_ARB_TX_TO:
                    fp_reason = NON_ARB_TX_TO[tx_to]
                elif any(NON_ARB_TX_TO.get(a, "").startswith("ERC4337") for a in called_addrs):
                    fp_reason = "ERC4337_EntryPoint_UserOp"
                else:
                    if WETH in pos_tokens:
                        profit_tok = WETH
                        gross_wei = pos_tokens[WETH]
                        gross_est = False
                    else:
                        best_tk = None
                        best_wei = -1
                        for tk, amt in pos_tokens.items():
                            w, _est = token_to_eth_wei(tk, amt, eth_usd, wbtc_eth)
                            if w > best_wei:
                                best_wei = w
                                best_tk = tk
                        if best_tk is not None and best_wei > 0:
                            profit_tok = best_tk
                            gross_wei, gross_est = token_to_eth_wei(best_tk, pos_tokens[best_tk], eth_usd, wbtc_eth)

                    # Exclude pure mint/bridge harvests where an unbacked token mint from address(0) funded the trade
                    any_minted = any(v < 0 for v in zero_mint_burn.values())
                    if any_minted and not propamm_pools_hit and coinbase_wei == 0:
                        fp_reason = "TokenMint_Or_Bridge_ZeroCoinbase"
                    elif gross_wei <= 0:
                        fp_reason = "ZeroGrossProfit"
                    elif not propamm_pools_hit and len(swap_pools) == 0 and coinbase_wei == 0:
                        fp_reason = "SilentNonSwap_ZeroCoinbase"
                    else:
                        is_cc = True

                if fp_reason:
                    excluded_fps[fp_reason] += 1

            tx_infos.append(
                {
                    "idx": idx,
                    "hash": th,
                    "status": 1,
                    "from": tx_from,
                    "to": tx_to,
                    "gasUsed": gas_used,
                    "baseGasCostWei": base_gas_cost,
                    "priorityFeeWei": priority_fee,
                    "coinbaseWei": coinbase_wei,
                    "builderPayWei": builder_pay,
                    "pools": pools,
                    "swapPools": swap_pools,
                    "propammPools": propamm_pools_hit,
                    "swapCount": swap_count,
                    "isCC": is_cc,
                    "grossWei": gross_wei,
                    "grossIsEstimated": gross_est,
                    "profitToken": profit_tok,
                }
            )

        # Detect classic non-atomic sandwich backlegs so they are not double-counted as atomic CC arbs
        sandwich_backlegs: Set[int] = set()
        for i in range(len(tx_infos) - 2):
            a = tx_infos[i]
            if a["status"] != 1 or not a["pools"] or a["isCC"]:
                continue
            for j in range(i + 2, min(len(tx_infos), i + 5)):
                c = tx_infos[j]
                if c["status"] != 1 or not c["pools"]:
                    continue
                if a.get("to") and a.get("to") == c.get("to") and a["to"] not in INFRA_ADDRS:
                    sh = set(a["pools"]) & set(c["pools"])
                    if sh and any(
                        tx_infos[k]["status"] == 1 and (set(tx_infos[k]["pools"]) & sh)
                        for k in range(i + 1, j)
                    ):
                        if c["isCC"]:
                            sandwich_backlegs.add(j)

        # Partition every confirmed atomic closed-cycle arb into U_victim ⊔ U_propamm ⊔ U_public_other
        for info in tx_infos:
            if not info.get("isCC"):
                continue
            if info["idx"] in sandwich_backlegs:
                excluded_fps["NonAtomic_ClassicSandwich_Backleg"] += 1
                continue

            my_pools = set(info["pools"].keys())
            my_public_pools = {p for p in my_pools if p not in info["propammPools"]}
            victim_tx_hash: Optional[str] = None
            victim_tx_index: Optional[int] = None
            victim_gap: Optional[int] = None

            # Look back gap=1..3 for an immediately preceding non-CC swap tx sharing a public pool
            for gap in range(1, 4):
                pidx = info["idx"] - gap
                if pidx < 0:
                    break
                ptx = tx_infos[pidx]
                if ptx["status"] != 1 or ptx["isCC"]:
                    continue
                if ptx.get("to") and ptx.get("to") == info.get("to") and info["to"] not in INFRA_ADDRS:
                    continue
                shared_pub = my_public_pools & set(ptx.get("swapPools", {}).keys())
                if not shared_pub and gap == 1:
                    shared_pub = my_pools & set(ptx.get("pools", {}).keys())
                if shared_pub and ptx.get("swapCount", 0) >= 1:
                    victim_tx_hash = ptx["hash"]
                    victim_tx_index = pidx
                    victim_gap = gap
                    break

            has_propamm = bool(info["propammPools"])
            # Disjoint partition:
            # 1) Immediate gap==1 backrun of a non-CC swap tx on a shared public pool -> U_victim
            # 2) Otherwise any PropAMM interaction -> U_propamm
            # 3) Otherwise gap<=3 victim backrun -> U_victim
            # 4) Remaining -> U_public_other
            if victim_tx_hash is not None and victim_gap == 1:
                arb_kind = "U_victim"
            elif has_propamm:
                arb_kind = "U_propamm"
            elif victim_tx_hash is not None:
                arb_kind = "U_victim"
            else:
                arb_kind = "U_public_other"

            makers = sorted({m for m, _p in info["propammPools"].values()})
            all_arbs.append(
                {
                    "blockNumber": bn,
                    "blockTimestamp": block_ts,
                    "builder": builder,
                    "txIndex": info["idx"],
                    "txHash": info["hash"],
                    "arbKind": arb_kind,
                    "from": info["from"],
                    "to": info["to"],
                    "grossProfitWei": str(info["grossWei"]),
                    "grossIsEstimated": info["grossIsEstimated"],
                    "profitToken": info["profitToken"],
                    "gasUsed": info["gasUsed"],
                    "baseGasCostWei": str(info["baseGasCostWei"]),
                    "priorityFeeWei": str(info["priorityFeeWei"]),
                    "coinbaseWei": str(info["coinbaseWei"]),
                    "builderPayWei": str(info["builderPayWei"]),
                    "canonicalPools": sorted(info["pools"].keys()),
                    "poolProtocols": dict(sorted(info["pools"].items())),
                    "makers": makers,
                    "victimTxHash": victim_tx_hash,
                    "victimTxIndex": victim_tx_index,
                    "victimGap": victim_gap,
                }
            )

    counts = {"U_victim": 0, "U_propamm": 0, "U_public_other": 0}
    gross_sums = {"U_total": 0, "U_victim": 0, "U_propamm": 0, "U_public_other": 0}
    pay_sums = {"U_total": 0, "U_victim": 0, "U_propamm": 0, "U_public_other": 0}
    for a in all_arbs:
        k = a["arbKind"]
        counts[k] += 1
        g = int(a["grossProfitWei"])
        p = int(a["builderPayWei"])
        gross_sums["U_total"] += g
        gross_sums[k] += g
        pay_sums["U_total"] += p
        pay_sums[k] += p

    return {
        "available": True,
        "reason": None,
        "blocksScanned": len(scannable),
        "unminedBlocks": unmined,
        "blockRange": {"start": min(scannable), "end": max(scannable)},
        "blocks": blocks_meta,
        "blocksByBuilder": dict(blocks_by_builder.most_common()),
        "totalTxs": total_txs,
        "succeededTxs": succ_txs,
        "ethUsdRefPrice": eth_usd,
        "wbtcEthRefPrice": wbtc_eth,
        "excludedFalsePositives": dict(excluded_fps.most_common()),
        "uTotalCount": len(all_arbs),
        "counts": counts,
        "grossProfitWei": {k: str(v) for k, v in gross_sums.items()},
        "builderPayWei": {k: str(v) for k, v in pay_sums.items()},
        "arbs": all_arbs,
        "elapsedSec": round(time.time() - t0, 3),
    }


# ---------------------------------------------------------------------------
# CP-1..CP-5 Unified Reader: Primary `checkpoints.jsonl` + Legacy Fallback
# ---------------------------------------------------------------------------
def _extract_addresses_from_hex_or_hint(hint_obj: Dict[str, Any]) -> List[str]:
    out: Set[str] = set()
    to_addr = hint_obj.get("to")
    if isinstance(to_addr, str) and to_addr.startswith("0x") and len(to_addr) == 42:
        out.add(to_addr.lower())
    for log in hint_obj.get("logs") or []:
        if isinstance(log, dict):
            a = log.get("address")
            if isinstance(a, str) and a.startswith("0x") and len(a) == 42:
                out.add(a.lower())
    for tx in hint_obj.get("txs") or []:
        if isinstance(tx, dict):
            a = tx.get("to")
            if isinstance(a, str) and a.startswith("0x") and len(a) == 42:
                out.add(a.lower())
    return sorted(out)


def read_checkpoints_jsonl(cp_path: str, block_filter: Optional[Set[int]]) -> Dict[str, Any]:
    records: List[Dict[str, Any]] = []
    invalid_lines = 0
    schema_versions: Counter = Counter()
    modes: Counter = Counter()
    binary_git_shas: Counter = Counter()

    with open(cp_path, "r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                raw = json.loads(line)
            except json.JSONDecodeError:
                invalid_lines += 1
                continue
            if not isinstance(raw, dict):
                invalid_lines += 1
                continue

            sv = str(get_field(raw, "schema_version", "schemaVersion", default=""))
            if sv:
                schema_versions[sv] += 1
            cp_kind = normalize_checkpoint_kind(
                get_field(raw, "checkpoint", "checkpoint_kind", "checkpointKind", "kind")
            )
            if cp_kind is None:
                invalid_lines += 1
                continue

            bn = parse_int(get_field(raw, "block_number", "blockNumber", "targetBlock")) or 0
            if block_filter and bn > 0 and bn not in block_filter:
                continue

            raw_source = get_field(raw, "source", "streamSource", default="")
            stream_name = str(get_field(raw, "stream_name", "streamName", default=raw_source) or "")
            source = normalize_source(raw_source, stream_name)
            mode = str(get_field(raw, "mode", default="unknown") or "unknown").lower()
            sha = str(get_field(raw, "binary_git_sha", "binaryGitSha", default="") or "")
            if mode:
                modes[mode] += 1
            if sha:
                binary_git_shas[sha] += 1

            maker_slot = normalize_maker_slot(
                get_field(raw, "maker_slot", "makerSlot"),
                replacement_uuid=str(get_field(raw, "replacement_uuid", "replacementUuid", default="") or ""),
            )

            canon_pools = get_field(raw, "canonical_pools", "canonicalPools", default=[])
            if not isinstance(canon_pools, list):
                canon_pools = []
            canon_pools = [str(p).lower() for p in canon_pools if p]

            packed_makers = get_field(raw, "packed_makers", "packedMakers", default=[])
            if not isinstance(packed_makers, list):
                packed_makers = []

            target_builders = get_field(raw, "target_builders", "targetBuilders", default=[])
            if isinstance(target_builders, str):
                target_builders = [target_builders]
            elif not isinstance(target_builders, list):
                target_builders = []

            rec: Dict[str, Any] = {
                "schema_version": sv or "cp-audit-v1",
                "checkpoint": cp_kind,
                "ts_ms": parse_int(get_field(raw, "ts_ms", "tsMs")),
                "block_number": bn,
                "slot_offset_ms": parse_int(get_field(raw, "slot_offset_ms", "slotOffsetMs")),
                "binary_git_sha": sha,
                "mode": mode,
                "source": source,
                "stream_name": stream_name or source,
                "seq": parse_int(get_field(raw, "seq", "snapshotSeq")),
                "maker_slot": maker_slot,
                # CP-1
                "seen": parse_bool(get_field(raw, "seen")),
                "victim_tx_hash": (
                    str(get_field(raw, "victim_tx_hash", "victimTxHash")).lower()
                    if get_field(raw, "victim_tx_hash", "victimTxHash")
                    else None
                ),
                "has_raw_tx": parse_bool(get_field(raw, "has_raw_tx", "hasRawTx")),
                "has_sender_from": parse_bool(get_field(raw, "has_sender_from", "hasSenderFrom")),
                "maker_name": get_field(raw, "maker_name", "makerName"),
                "state_diff_slot_matched": parse_bool(
                    get_field(raw, "state_diff_slot_matched", "stateDiffSlotMatched")
                ),
                "drop_reason": get_field(raw, "drop_reason", "dropReason"),
                # CP-2
                "all_pools_in_catalog": parse_bool(
                    get_field(raw, "all_pools_in_catalog", "allPoolsInCatalog")
                ),
                "missing_pools": get_field(raw, "missing_pools", "missingPools") or [],
                "quoted_edges": parse_int(get_field(raw, "quoted_edges", "quotedEdges")),
                "disabled_edges": get_field(raw, "disabled_edges", "disabledEdges") or [],
                "r2_probed_edges": parse_int(get_field(raw, "r2_probed_edges", "r2ProbedEdges")),
                "compiled_leg_ok": parse_bool(get_field(raw, "compiled_leg_ok", "compiledLegOk")),
                # CP-3
                "cycle_enumerated": parse_bool(get_field(raw, "cycle_enumerated", "cycleEnumerated")),
                "cycles_found": parse_int(get_field(raw, "cycles_found", "cyclesFound")),
                "hop_count": parse_int(get_field(raw, "hop_count", "hopCount")),
                "selected_into_seats": parse_bool(
                    get_field(raw, "selected_into_seats", "selectedIntoSeats")
                ),
                "seats_selected": parse_int(get_field(raw, "seats_selected", "seatsSelected")),
                "all_rev_seats": parse_int(get_field(raw, "all_rev_seats", "allRevSeats")),
                "enum_ms": parse_float(get_field(raw, "enum_ms", "enumMs")),
                # CP-4
                "canonical_pools": canon_pools,
                "amount_in_wei": parse_int(get_field(raw, "amount_in_wei", "amountInWei")),
                "sim_gross_wei": parse_int(get_field(raw, "sim_gross_wei", "simGrossWei")),
                "sim_gas_used": parse_int(get_field(raw, "sim_gas_used", "simGasUsed")),
                "sim_base_gas_wei": parse_int(get_field(raw, "sim_base_gas_wei", "simBaseGasWei")),
                "sim_coinbase_bid_wei": parse_int(
                    get_field(raw, "sim_coinbase_bid_wei", "simCoinbaseBidWei")
                ),
                "sim_net_wei": parse_int(get_field(raw, "sim_net_wei", "simNetWei", "netProfitWei")),
                "winner_kind": get_field(raw, "winner_kind", "winnerKind"),
                "packed_cycles": parse_int(get_field(raw, "packed_cycles", "packedCycles")),
                "packed_makers": packed_makers,
                "fail_or_revert_reason": get_field(
                    raw, "fail_or_revert_reason", "failOrRevertReason"
                ),
                "calldata_hex": get_field(raw, "calldata_hex", "calldataHex"),
                "arb_tx_hash": (
                    str(get_field(raw, "arb_tx_hash", "arbTxHash")).lower()
                    if get_field(raw, "arb_tx_hash", "arbTxHash")
                    else None
                ),
                # CP-5
                "submitted": parse_bool(get_field(raw, "submitted")),
                "channel": get_field(raw, "channel"),
                "target_builders": target_builders,
                "nonce": parse_int(get_field(raw, "nonce")),
                "replacement_uuid": get_field(raw, "replacement_uuid", "replacementUuid"),
                "replacement_seq": parse_int(get_field(raw, "replacement_seq", "replacementSeq")),
                "overwritten_by": get_field(raw, "overwritten_by", "overwrittenBy"),
                "http_status": parse_int(get_field(raw, "http_status", "httpStatus")),
                "builder_accepted": parse_bool(get_field(raw, "builder_accepted", "builderAccepted")),
                "builder_error": get_field(raw, "builder_error", "builderError"),
                "elapsed_ms": parse_float(get_field(raw, "elapsed_ms", "elapsedMs")),
            }
            # Derive sim_net_wei if gross/base/bid present
            if (
                rec["sim_net_wei"] is None
                and rec["sim_gross_wei"] is not None
                and rec["sim_base_gas_wei"] is not None
                and rec["sim_coinbase_bid_wei"] is not None
            ):
                rec["sim_net_wei"] = (
                    rec["sim_gross_wei"] - rec["sim_base_gas_wei"] - rec["sim_coinbase_bid_wei"]
                )
            records.append(rec)

    return {
        "readerMode": "checkpoints.jsonl",
        "checkpointsPath": cp_path,
        "schemaVersions": dict(schema_versions),
        "schemaValid": ("cp-audit-v1" in schema_versions and invalid_lines == 0),
        "invalidLines": invalid_lines,
        "modes": dict(modes),
        "binaryGitSha": binary_git_shas.most_common(1)[0][0] if binary_git_shas else None,
        "records": records,
    }


def synthesize_legacy_checkpoints(run_dir: str, block_filter: Optional[Set[int]]) -> Dict[str, Any]:
    """
    Graceful legacy fallback when `checkpoints.jsonl` is absent (pre-C14.4 runs like
    `live-20261229-160646-09c9cb61` or `dryrun-c14-3`). Synthesizes CP-1..CP-5 records
    cleanly from:
      - `orderflow-journal/payloads.jsonl`
      - `state-stream-shadow.jsonl`
      - `live.log`
      - `causal-telemetry-summary.json`
      - `flight-recorder/index.sqlite` (read-only)
    """
    records: List[Dict[str, Any]] = []
    sources_used: List[str] = []
    binary_git_sha: Optional[str] = None
    run_mode = "unknown"

    causal_path = os.path.join(run_dir, "causal-telemetry-summary.json")
    causal_summary: Optional[Dict[str, Any]] = None
    if os.path.isfile(causal_path):
        try:
            causal_summary = json.load(open(causal_path, "r", encoding="utf-8", errors="replace"))
            if isinstance(causal_summary, dict):
                sources_used.append("causal-telemetry-summary.json")
                if causal_summary.get("binaryGitSha"):
                    binary_git_sha = str(causal_summary["binaryGitSha"])
        except Exception:
            causal_summary = None

    # 1. `orderflow-journal/payloads.jsonl` -> CP-1 ingress across mempool / mev-share / servo / mev-blocker
    payloads_path = os.path.join(run_dir, "orderflow-journal", "payloads.jsonl")
    if os.path.isfile(payloads_path):
        sources_used.append("orderflow-journal/payloads.jsonl")
        with open(payloads_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                tb = parse_int(obj.get("targetBlock"))
                if tb is None:
                    hb = parse_int(obj.get("headBlock"))
                    tb = (hb + 1) if hb is not None else 0
                if block_filter and tb > 0 and tb not in block_filter:
                    # Keep headBlock-adjacent payloads (tx observed at headBlock N-1 or N-2 can land in block N)
                    if not (tb + 1 in block_filter or tb - 1 in block_filter):
                        continue
                src_raw = str(obj.get("streamSource") or "public-mempool")
                src = normalize_source(src_raw)
                tx_hash = (obj.get("txHash") or "").lower() or None
                has_raw_tx = bool(obj.get("rawTxHex"))
                has_sender_from = has_raw_tx
                hint_pools: List[str] = []
                extra_hashes: List[str] = []

                hint_raw = obj.get("mevShareHintJson") or obj.get("rawJson")
                if isinstance(hint_raw, str) and hint_raw.startswith("{"):
                    try:
                        hobj = json.loads(hint_raw)
                        if isinstance(hobj, dict):
                            if hobj.get("from"):
                                has_sender_from = True
                            hint_pools = _extract_addresses_from_hex_or_hint(hobj)
                            for t in hobj.get("txs") or []:
                                if isinstance(t, dict):
                                    if t.get("from"):
                                        has_sender_from = True
                                    if t.get("hash"):
                                        extra_hashes.append(str(t["hash"]).lower())
                    except json.JSONDecodeError:
                        pass

                records.append(
                    {
                        "schema_version": "cp-audit-v1-legacy-synth",
                        "checkpoint": "CP-1",
                        "ts_ms": parse_int(obj.get("observedAtMs")),
                        "block_number": tb,
                        "slot_offset_ms": None,
                        "binary_git_sha": binary_git_sha or "",
                        "mode": run_mode,
                        "source": src,
                        "stream_name": src_raw,
                        "seq": None,
                        "maker_slot": "slot0",
                        "seen": True,
                        "victim_tx_hash": tx_hash,
                        "extra_tx_hashes": extra_hashes,
                        "has_raw_tx": has_raw_tx,
                        "has_sender_from": has_sender_from,
                        "canonical_pools": hint_pools,
                        "drop_reason": None,
                    }
                )

    # 2. `live.log` -> CP-1/CP-2/CP-3 for state-stream frames + CP-5 builder receipts + binary identity
    live_log_path = os.path.join(run_dir, "live.log")
    shadow_exists = os.path.isfile(os.path.join(run_dir, "state-stream-shadow.jsonl"))
    live_slot1_count = 0
    if os.path.isfile(live_log_path):
        sources_used.append("live.log")
        with open(live_log_path, "r", encoding="utf-8", errors="replace") as fh:
            for raw_line in fh:
                line = raw_line.strip()
                if not line:
                    continue
                if "[searcher/binary-identity]" in line:
                    kv = parse_kv(line)
                    if kv.get("binaryGitSha"):
                        binary_git_sha = kv["binaryGitSha"]
                    continue
                if "[searcher/bootstrap]" in line or "[searcher/live-broadcast-safety]" in line:
                    if "dry_run=true" in line.lower() or "mode=dry-run" in line.lower():
                        run_mode = "dryrun"
                    elif "broadcast=true" in line.lower() or "mode=live" in line.lower():
                        run_mode = "live"
                    continue
                if "[searcher/builder-receipt]" in line:
                    kv = parse_kv(line)
                    tb = parse_int(kv.get("target")) or 0
                    if block_filter and tb > 0 and tb not in block_filter:
                        continue
                    stream_raw = (kv.get("stream") or "unknown").strip()
                    builder = (kv.get("builder") or "unknown").strip()
                    http_status = parse_int(kv.get("httpStatus"))
                    accepted = parse_bool(kv.get("accepted"))
                    err_full = None
                    if "error=" in line:
                        err_val = line.split("error=", 1)[1].strip()
                        if err_val and err_val.lower() not in ("none", "null"):
                            err_full = err_val
                    run_mode = "live"
                    records.append(
                        {
                            "schema_version": "cp-audit-v1-legacy-synth",
                            "checkpoint": "CP-5",
                            "ts_ms": None,
                            "block_number": tb,
                            "slot_offset_ms": None,
                            "binary_git_sha": binary_git_sha or "",
                            "mode": "live",
                            "source": normalize_source(stream_raw, builder),
                            "stream_name": stream_raw,
                            "seq": None,
                            "maker_slot": "slot0",
                            "submitted": True,
                            "channel": kv.get("channel") or "builder_bundle",
                            "target_builders": [builder],
                            "nonce": parse_int(kv.get("nonce")),
                            "replacement_uuid": None,
                            "replacement_seq": parse_int(kv.get("repSeq")),
                            "overwritten_by": None,
                            "http_status": http_status,
                            "builder_accepted": accepted,
                            "builder_error": err_full,
                            "elapsed_ms": parse_float(kv.get("elapsedMs")),
                            "is_receipt_only": True,
                        }
                    )
                    continue
                if "[searcher/state-stream-maker-slot]" in line:
                    live_slot1_count += 1
                    continue
                if "[searcher/state-stream]" in line:
                    kv = parse_kv(line)
                    outcome = kv.get("outcome")
                    if not outcome:
                        continue
                    tb = parse_int(kv.get("target")) or 0
                    if block_filter and tb > 0 and tb not in block_filter:
                        continue
                    stream_raw = (kv.get("stream") or "titan-eu").strip()
                    seq = parse_int(kv.get("seq"))
                    ts_ms = parse_int(kv.get("receivedAtMs"))
                    probed = parse_int(kv.get("probed")) or 0
                    cycles = parse_int(kv.get("cycles")) or 0
                    r3a_trials = parse_int(kv.get("r3aTrials")) or 0
                    all_rev = parse_int(kv.get("allRevSeats")) or 0
                    enum_ms = parse_float(kv.get("enum"))
                    venues_cnt = parse_int(kv.get("venues")) or 0

                    # Synthesize CP-1 (frame seen), CP-2 (R2 probed), CP-3 (enum/seats)
                    records.append(
                        {
                            "schema_version": "cp-audit-v1-legacy-synth",
                            "checkpoint": "CP-1",
                            "ts_ms": ts_ms,
                            "block_number": tb,
                            "slot_offset_ms": None,
                            "binary_git_sha": binary_git_sha or "",
                            "mode": run_mode,
                            "source": "state-stream",
                            "stream_name": stream_raw,
                            "seq": seq,
                            "maker_slot": "slot0",
                            "seen": True,
                            "state_diff_slot_matched": (parse_int(kv.get("slots")) or 0) > 0,
                            "venues_count": venues_cnt,
                        }
                    )
                    records.append(
                        {
                            "schema_version": "cp-audit-v1-legacy-synth",
                            "checkpoint": "CP-2",
                            "ts_ms": ts_ms,
                            "block_number": tb,
                            "slot_offset_ms": None,
                            "binary_git_sha": binary_git_sha or "",
                            "mode": run_mode,
                            "source": "state-stream",
                            "stream_name": stream_raw,
                            "seq": seq,
                            "maker_slot": "slot0",
                            "r2_probed_edges": probed,
                            "compiled_leg_ok": probed > 0,
                            "all_pools_in_catalog": probed > 0,
                        }
                    )
                    records.append(
                        {
                            "schema_version": "cp-audit-v1-legacy-synth",
                            "checkpoint": "CP-3",
                            "ts_ms": ts_ms,
                            "block_number": tb,
                            "slot_offset_ms": None,
                            "binary_git_sha": binary_git_sha or "",
                            "mode": run_mode,
                            "source": "state-stream",
                            "stream_name": stream_raw,
                            "seq": seq,
                            "maker_slot": "slot0",
                            "cycle_enumerated": cycles > 0,
                            "cycles_found": cycles,
                            "hop_count": parse_int(kv.get("firstWaveHop")) or parse_int(kv.get("r3aMaxHop")),
                            "selected_into_seats": (r3a_trials > 0 or parse_bool(kv.get("r3aEntered")) is True),
                            "seats_selected": 1 if (r3a_trials > 0 or parse_bool(kv.get("r3aEntered")) is True) else 0,
                            "all_rev_seats": all_rev,
                            "enum_ms": enum_ms,
                            "drop_reason": None if outcome == "profitable_opportunity" else outcome,
                        }
                    )

    # 3. `state-stream-shadow.jsonl` -> CP-4 & CP-5 for state-stream waves (slot0 & slot1!)
    shadow_path = os.path.join(run_dir, "state-stream-shadow.jsonl")
    shadow_keys_seen: Set[Tuple[str, int, int, str]] = set()
    if shadow_exists:
        sources_used.append("state-stream-shadow.jsonl")
        with open(shadow_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                tb = parse_int(obj.get("targetBlock")) or 0
                if block_filter and tb > 0 and tb not in block_filter:
                    continue
                stream_raw = str(obj.get("streamName") or "titan-eu")
                seq = parse_int(obj.get("snapshotSeq")) or 0
                bm = str(obj.get("bundleMode") or "")
                ru = str(obj.get("replacementUuid") or "")
                slot = normalize_maker_slot(None, bundle_mode=bm, replacement_uuid=ru)
                mode_raw = str(obj.get("mode") or run_mode or "dryrun").lower().replace("-", "")
                if mode_raw in ("dryrun", "live"):
                    run_mode = mode_raw
                ts_ms = parse_iso_to_ms(obj.get("ts"))
                accepted = obj.get("accepted") is not False
                gross_wei = parse_int(obj.get("grossProfitWeth") or obj.get("grossProfitRaw"))
                base_gas_wei = parse_int(obj.get("baseGasCostWei"))
                bid_wei = parse_int(obj.get("coinbaseBidWei"))
                net_wei = parse_int(obj.get("netProfitWei"))
                gas_used = parse_int(obj.get("gasUsed"))
                amount_in = parse_int(obj.get("amountInWeth"))
                wk = obj.get("winnerKind")
                pc = parse_int(obj.get("packedCycles"))
                builders = obj.get("builders") if isinstance(obj.get("builders"), list) else [stream_raw]
                arb_tx_hash = (obj.get("arbTxHash") or "").lower() or None

                shadow_keys_seen.add((normalize_source(stream_raw), tb, seq, slot))

                records.append(
                    {
                        "schema_version": "cp-audit-v1-legacy-synth",
                        "checkpoint": "CP-4",
                        "ts_ms": ts_ms,
                        "block_number": tb,
                        "slot_offset_ms": None,
                        "binary_git_sha": binary_git_sha or "",
                        "mode": run_mode,
                        "source": "state-stream",
                        "stream_name": stream_raw,
                        "seq": seq,
                        "maker_slot": slot,
                        "canonical_pools": [],
                        "edge_ids": obj.get("edgeIds") or [],
                        "amount_in_wei": amount_in,
                        "sim_gross_wei": gross_wei,
                        "sim_gas_used": gas_used,
                        "sim_base_gas_wei": base_gas_wei,
                        "sim_coinbase_bid_wei": bid_wei,
                        "sim_net_wei": net_wei,
                        "winner_kind": wk,
                        "packed_cycles": pc,
                        "packed_makers": [],
                        "fail_or_revert_reason": None if accepted else str(obj.get("disposition") or "rejected"),
                        "arb_tx_hash": arb_tx_hash,
                        "replacement_uuid": ru or None,
                    }
                )
                records.append(
                    {
                        "schema_version": "cp-audit-v1-legacy-synth",
                        "checkpoint": "CP-5",
                        "ts_ms": ts_ms,
                        "block_number": tb,
                        "slot_offset_ms": None,
                        "binary_git_sha": binary_git_sha or "",
                        "mode": run_mode,
                        "source": "state-stream",
                        "stream_name": stream_raw,
                        "seq": seq,
                        "maker_slot": slot,
                        "submitted": accepted,
                        "channel": obj.get("channel") or ("dryrun" if run_mode == "dryrun" else "builderbundle"),
                        "target_builders": builders,
                        "nonce": None,
                        "replacement_uuid": ru or None,
                        "replacement_seq": parse_int(obj.get("revision")),
                        "overwritten_by": None,
                        "http_status": None,
                        "builder_accepted": True if (accepted and run_mode == "dryrun") else None,
                        "builder_error": None if accepted else str(obj.get("disposition") or "rejected"),
                        "arb_tx_hash": arb_tx_hash,
                        "sim_gross_wei": gross_wei,
                        "sim_gas_used": gas_used,
                        "sim_coinbase_bid_wei": bid_wei,
                        "sim_net_wei": net_wei,
                        "winner_kind": wk,
                        "packed_cycles": pc,
                        "is_receipt_only": False,
                    }
                )

    # 4. `flight-recorder/index.sqlite` -> capture non-state-stream S9_SIGN_WIRE waves (mev-share, block-scan, etc.)
    sqlite_path = os.path.join(run_dir, "flight-recorder", "index.sqlite")
    sqlite_non_ss_counts: Counter = Counter()
    if os.path.isfile(sqlite_path):
        try:
            conn = sqlite3.connect(f"file:{sqlite_path}?mode=ro", uri=True)
            cur = conn.cursor()
            rows = cur.execute(
                "SELECT target_block, source_name, stream_name, stream_seq, victim_tx_hash, "
                "gross_wei, net_wei, timestamp_ns, payload_json "
                "FROM trace_events WHERE stage_name = 'S9_SIGN_WIRE'"
            ).fetchall()
            conn.close()
            sources_used.append("flight-recorder/index.sqlite")
            for tb, src_name, st_name, seq, vhash, g_wei, n_wei, ts_ns, pjson in rows:
                tb_i = parse_int(tb) or 0
                if block_filter and tb_i > 0 and tb_i not in block_filter:
                    continue
                src = normalize_source(src_name, st_name or "")
                payload = {}
                if isinstance(pjson, str) and pjson.startswith("{"):
                    try:
                        payload = json.loads(pjson)
                    except json.JSONDecodeError:
                        payload = {}
                ru = str(payload.get("logicalReplacementUuid") or "")
                mslot = normalize_maker_slot(payload.get("makerSlot"), replacement_uuid=ru)
                seq_i = parse_int(seq) or 0
                if (src, tb_i, seq_i, mslot) in shadow_keys_seen:
                    continue
                if src == "state-stream" and shadow_exists:
                    continue
                sqlite_non_ss_counts[src] += 1
                ts_ms = (parse_int(ts_ns) // 1_000_000) if parse_int(ts_ns) else None
                vh_clean = (vhash or "").lower() or None
                # Extract short victim hash prefix from logicalReplacementUuid (e.g. victim:mev-share:2db14d20:...)
                vh_prefix = None
                if not vh_clean and ru.startswith("victim:"):
                    parts = ru.split(":")
                    if len(parts) >= 3 and len(parts[2]) >= 6:
                        vh_prefix = parts[2].lower()
                records.append(
                    {
                        "schema_version": "cp-audit-v1-legacy-synth",
                        "checkpoint": "CP-4",
                        "ts_ms": ts_ms,
                        "block_number": tb_i,
                        "slot_offset_ms": None,
                        "binary_git_sha": binary_git_sha or "",
                        "mode": run_mode,
                        "source": src,
                        "stream_name": st_name or src_name or src,
                        "seq": seq_i,
                        "maker_slot": mslot,
                        "victim_tx_hash": vh_clean,
                        "victim_tx_prefix": vh_prefix,
                        "canonical_pools": [],
                        "sim_gross_wei": parse_int(g_wei),
                        "sim_net_wei": parse_int(n_wei),
                        "sim_coinbase_bid_wei": None,
                        "sim_gas_used": None,
                        "winner_kind": "single",
                        "packed_cycles": 1,
                        "packed_makers": [],
                        "replacement_uuid": ru or None,
                    }
                )
                records.append(
                    {
                        "schema_version": "cp-audit-v1-legacy-synth",
                        "checkpoint": "CP-5",
                        "ts_ms": ts_ms,
                        "block_number": tb_i,
                        "slot_offset_ms": None,
                        "binary_git_sha": binary_git_sha or "",
                        "mode": run_mode,
                        "source": src,
                        "stream_name": st_name or src_name or src,
                        "seq": seq_i,
                        "maker_slot": mslot,
                        "victim_tx_hash": vh_clean,
                        "victim_tx_prefix": vh_prefix,
                        "submitted": True,
                        "channel": "dryrun" if run_mode == "dryrun" else src,
                        "target_builders": ["titan-eu"] if "titan" in ru.lower() else [],
                        "nonce": None,
                        "replacement_uuid": ru or None,
                        "replacement_seq": parse_int(payload.get("revision")),
                        "overwritten_by": None,
                        "http_status": None,
                        "builder_accepted": True if run_mode == "dryrun" else None,
                        "builder_error": None,
                        "is_receipt_only": False,
                    }
                )
        except Exception:
            pass

    # 5. If causal-telemetry-summary.json lists non-state-stream waves not found in SQLite (e.g. C14.0 live), add summary CP-4/CP-5
    if isinstance(causal_summary, dict):
        by_st = (causal_summary.get("profitabilityFourDim") or {}).get("byStream") or {}
        for st_name, st_vals in by_st.items():
            src = normalize_source(st_name)
            if src == "state-stream":
                continue
            want_waves = parse_int(st_vals.get("profitableWaves")) or 0
            have_waves = sqlite_non_ss_counts.get(src, 0)
            missing = max(0, want_waves - have_waves)
            for idx in range(missing):
                records.append(
                    {
                        "schema_version": "cp-audit-v1-legacy-synth",
                        "checkpoint": "CP-4",
                        "ts_ms": None,
                        "block_number": 0,
                        "slot_offset_ms": None,
                        "binary_git_sha": binary_git_sha or "",
                        "mode": run_mode,
                        "source": src,
                        "stream_name": st_name,
                        "seq": idx + 1,
                        "maker_slot": "slot0",
                        "canonical_pools": [],
                        "winner_kind": "single",
                        "packed_cycles": 1,
                        "packed_makers": [],
                        "synthesized_from_causal_summary": True,
                    }
                )
                records.append(
                    {
                        "schema_version": "cp-audit-v1-legacy-synth",
                        "checkpoint": "CP-5",
                        "ts_ms": None,
                        "block_number": 0,
                        "slot_offset_ms": None,
                        "binary_git_sha": binary_git_sha or "",
                        "mode": run_mode,
                        "source": src,
                        "stream_name": st_name,
                        "seq": idx + 1,
                        "maker_slot": "slot0",
                        "submitted": True,
                        "channel": src,
                        "target_builders": [],
                        "is_receipt_only": False,
                        "synthesized_from_causal_summary": True,
                    }
                )

    return {
        "readerMode": "legacy_fallback",
        "checkpointsPath": None,
        "legacySourcesUsed": sources_used,
        "schemaVersions": {"cp-audit-v1-legacy-synth": len(records)},
        "schemaValid": True,
        "invalidLines": 0,
        "modes": {run_mode: len(records)} if records else {},
        "binaryGitSha": binary_git_sha,
        "liveSlot1Lines": live_slot1_count,
        "records": records,
    }


# ---------------------------------------------------------------------------
# Unlanded-Maker Verification via `eth_getStorageAt` / `prestateTracer`
# ---------------------------------------------------------------------------
def verify_unlanded_makers(
    run_dir: str,
    reth: SequentialRethClient,
    target_blocks: List[int],
    records: List[Dict[str, Any]],
    cp0_blocks: Dict[str, Any],
    skip_storage_verify: bool = False,
) -> Dict[str, Any]:
    """
    Verifies on-chain PropAMM maker quote landing truth via sequential `eth_getStorageAt`
    comparing block `B-1` vs `B` for every streamed `(block, contract, slot)` in
    `state-stream-frames*.jsonl` (or maker metadata in `checkpoints.jsonl`).
    """
    t0 = time.time()
    frame_files = sorted(glob.glob(os.path.join(run_dir, "state-stream-frames*.jsonl")))
    block_set = set(target_blocks)

    # Also build wave-level maker mapping from `state-stream-frames*.jsonl`
    wave_seq_keys: Set[Tuple[int, int]] = {
        (r["block_number"], r["seq"])
        for r in records
        if r.get("checkpoint") == "CP-5"
        and r.get("source") == "state-stream"
        and not r.get("is_receipt_only")
        and r.get("block_number", 0) > 0
        and r.get("seq") is not None
    }

    slots_by_block: Dict[int, Dict[str, Set[Tuple[str, str]]]] = defaultdict(lambda: defaultdict(set))
    streamed_vals: Dict[Tuple[int, str, str], Set[str]] = defaultdict(set)
    wave_makers_by_frame: Dict[Tuple[int, int], List[str]] = {}
    discovered_pool_to_maker: Dict[str, str] = {}
    frame_received_ms: Dict[Tuple[int, int], int] = {}

    if frame_files and block_set:
        for fp in frame_files:
            with open(fp, "r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if '"type":"frame"' not in line and '"type": "frame"' not in line:
                        continue
                    try:
                        d = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if d.get("type") != "frame":
                        continue
                    bn = parse_int(d.get("targetBlock")) or 0
                    if bn not in block_set:
                        continue
                    seq = parse_int(d.get("seq")) or 0
                    fr = d.get("frame") or {}
                    rec_ms = parse_int(fr.get("receivedAtMs"))
                    if rec_ms is not None and (bn, seq) in wave_seq_keys:
                        frame_received_ms[(bn, seq)] = rec_ms
                    makers_in_frame: List[str] = []
                    for v in fr.get("venues") or []:
                        maker = v.get("maker") or "Unknown"
                        if v.get("quoteAddress"):
                            discovered_pool_to_maker[v["quoteAddress"].lower()] = maker
                        for pa in v.get("pricedAddresses") or []:
                            discovered_pool_to_maker[pa.lower()] = maker
                        sd = v.get("stateDiff") or {}
                        if sd:
                            makers_in_frame.append(maker)
                            for addr, sdict in sd.items():
                                al = addr.lower()
                                if isinstance(sdict, dict):
                                    for sl, val in sdict.items():
                                        if isinstance(sl, str) and sl.startswith("0x"):
                                            slots_by_block[bn][maker].add((al, sl.lower()))
                                            if isinstance(val, str):
                                                streamed_vals[(bn, al, sl.lower())].add(val.lower())
                    if (bn, seq) in wave_seq_keys:
                        wave_makers_by_frame[(bn, seq)] = sorted(set(makers_in_frame))

    unique_queries: List[Tuple[int, str, str]] = sorted(
        {
            (bn, al, sl)
            for bn, mdict in slots_by_block.items()
            for _m, pairs in mdict.items()
            for al, sl in pairs
            if reth.head_block is None or bn <= reth.head_block
        }
    )

    storage_checked = False
    maker_landed_by_block: Dict[int, Dict[str, Dict[str, Any]]] = {}
    maker_totals: Dict[str, Dict[str, int]] = defaultdict(
        lambda: {"blocksStreamed": 0, "blocksLanded": 0, "blocksUnlanded": 0, "exactSlotMatches": 0}
    )

    if unique_queries and reth.reachable and not skip_storage_verify:
        storage_checked = True
        storage_cache: Dict[Tuple[int, str, str], Tuple[bool, bool]] = {}
        for bn, al, sl in unique_queries:
            try:
                pre_v = (reth.call("eth_getStorageAt", [al, sl, hex(bn - 1)]).get("result") or "").lower()
                post_v = (reth.call("eth_getStorageAt", [al, sl, hex(bn)]).get("result") or "").lower()
                changed = pre_v != post_v
                exact = changed and (post_v in streamed_vals[(bn, al, sl)])
                storage_cache[(bn, al, sl)] = (changed, exact)
            except Exception:
                storage_cache[(bn, al, sl)] = (False, False)

        for bn in sorted(slots_by_block.keys()):
            maker_landed_by_block[bn] = {}
            for maker, pairs in sorted(slots_by_block[bn].items()):
                ch = 0
                ex = 0
                for al, sl in pairs:
                    c, e = storage_cache.get((bn, al, sl), (False, False))
                    if c:
                        ch += 1
                    if e:
                        ex += 1
                landed = ch > 0
                maker_landed_by_block[bn][maker] = {
                    "totalSlots": len(pairs),
                    "changedSlots": ch,
                    "exactSlotMatches": ex,
                    "landed": landed,
                }
                maker_totals[maker]["blocksStreamed"] += 1
                if landed:
                    maker_totals[maker]["blocksLanded"] += 1
                else:
                    maker_totals[maker]["blocksUnlanded"] += 1
                maker_totals[maker]["exactSlotMatches"] += ex

    # Also summarize CP-1 `state_diff_slot_matched` / `maker_name` when checkpoints.jsonl is used without frames
    cp1_maker_counts: Counter = Counter()
    cp1_slot_matched = 0
    cp1_slot_unmatched = 0
    for r in records:
        if r.get("checkpoint") == "CP-1":
            if r.get("maker_name"):
                cp1_maker_counts[str(r["maker_name"])] += 1
            if r.get("state_diff_slot_matched") is True:
                cp1_slot_matched += 1
            elif r.get("state_diff_slot_matched") is False:
                cp1_slot_unmatched += 1

    # Classify state-stream waves against builder & maker storage truth
    wave_landing_breakdown: Counter = Counter()
    wave_landing_by_slot: Dict[str, Counter] = defaultdict(Counter)
    for r in records:
        if r.get("checkpoint") != "CP-5" or r.get("source") != "state-stream" or r.get("is_receipt_only"):
            continue
        bn = r.get("block_number") or 0
        slot = r.get("maker_slot") or "slot0"
        bmeta = cp0_blocks.get(str(bn))
        if not bmeta:
            wave_landing_breakdown["UNKNOWN_BLOCK"] += 1
            wave_landing_by_slot[slot]["UNKNOWN_BLOCK"] += 1
            continue
        if not builder_matches_targets(bmeta["builder"], r.get("target_builders") or ["titan"]):
            wave_landing_breakdown["NON_TARGET_BUILDER"] += 1
            wave_landing_by_slot[slot]["NON_TARGET_BUILDER"] += 1
            continue
        if storage_checked and bn in maker_landed_by_block:
            # Check packed_makers if explicit, else check any landed maker on that block/frame
            explicit_makers = r.get("packed_makers") or []
            if not explicit_makers and r.get("maker_name"):
                explicit_makers = [r["maker_name"]]
            if explicit_makers:
                landed_flags = [
                    (maker_landed_by_block[bn].get(m) or {}).get("landed", False)
                    for m in explicit_makers
                ]
                if all(landed_flags):
                    lbl = "TARGET_BUILDER_ALL_LANDED_MAKER"
                elif any(landed_flags):
                    lbl = "TARGET_BUILDER_MIXED_PACK_MAKER"
                else:
                    lbl = "TARGET_BUILDER_UNLANDED_MAKER"
            else:
                frame_makers = wave_makers_by_frame.get((bn, r.get("seq") or 0)) or []
                any_landed = any(
                    (maker_landed_by_block[bn].get(m) or {}).get("landed", False)
                    for m in frame_makers
                )
                lbl = "TARGET_BUILDER_FRAME_HAS_LANDED_MAKER" if any_landed else "TARGET_BUILDER_NO_LANDED_MAKER"
            wave_landing_breakdown[lbl] += 1
            wave_landing_by_slot[slot][lbl] += 1
        else:
            wave_landing_breakdown["TARGET_BUILDER_STORAGE_UNCHECKED"] += 1
            wave_landing_by_slot[slot]["TARGET_BUILDER_STORAGE_UNCHECKED"] += 1

    return {
        "storageVerified": storage_checked,
        "uniqueStorageSlotQueries": len(unique_queries),
        "stateStreamFrameFilesScanned": len(frame_files),
        "byMaker": {
            m: {
                **stats,
                "landingRatePct": pct(stats["blocksLanded"], stats["blocksStreamed"]),
            }
            for m, stats in sorted(maker_totals.items())
        },
        "byBlock": {str(bn): mdict for bn, mdict in sorted(maker_landed_by_block.items())},
        "waveLandingBreakdown": dict(wave_landing_breakdown),
        "waveLandingBySlot": {k: dict(v) for k, v in sorted(wave_landing_by_slot.items())},
        "cp1StateDiffSlotMatched": cp1_slot_matched,
        "cp1StateDiffSlotUnmatched": cp1_slot_unmatched,
        "cp1MakerCounts": dict(cp1_maker_counts),
        "discoveredPoolToMaker": discovered_pool_to_maker,
        "frameReceivedMs": frame_received_ms,
        "elapsedSec": round(time.time() - t0, 3),
    }


# ---------------------------------------------------------------------------
# Alignment Engine: CP-0 <-> CP-1..CP-5 + 7-Source Funnel + Overwrite/Receipts
# ---------------------------------------------------------------------------
def build_alignment_and_funnel(
    cp0: Dict[str, Any],
    cp_data: Dict[str, Any],
    maker_verify: Dict[str, Any],
) -> Dict[str, Any]:
    records: List[Dict[str, Any]] = cp_data["records"]
    cp0_blocks: Dict[str, Any] = cp0.get("blocks") or {}
    frame_received_ms: Dict[Tuple[int, int], int] = maker_verify.get("frameReceivedMs") or {}

    # Annotate slot_offset_ms when missing using block timestamp and ts_ms (or frameReceivedMs)
    for r in records:
        if r.get("slot_offset_ms") is None:
            bn = r.get("block_number") or 0
            bmeta = cp0_blocks.get(str(bn))
            ts_ms = r.get("ts_ms")
            if ts_ms is None and r.get("seq") is not None:
                ts_ms = frame_received_ms.get((bn, r["seq"]))
            if bmeta and ts_ms is not None:
                # Ethereum block timestamp is the exact slot start; negative = before slot timestamp, positive = after
                r["slot_offset_ms"] = ts_ms - bmeta["timestampMs"]

    # Detect chronological overwrites on the same (block_number, replacement_uuid) when overwritten_by is absent
    cp5_waves_by_uuid: Dict[Tuple[int, str], List[Dict[str, Any]]] = defaultdict(list)
    for r in records:
        if r.get("checkpoint") == "CP-5" and not r.get("is_receipt_only") and r.get("submitted") is not False:
            ru = r.get("replacement_uuid")
            bn = r.get("block_number") or 0
            if ru and bn > 0:
                cp5_waves_by_uuid[(bn, str(ru))].append(r)

    inferred_overwrites = 0
    for (_bn, _ru), wlist in cp5_waves_by_uuid.items():
        if len(wlist) <= 1:
            continue
        wlist_sorted = sorted(
            wlist, key=lambda x: (x.get("replacement_seq") or 0, x.get("ts_ms") or 0, x.get("seq") or 0)
        )
        for idx in range(len(wlist_sorted) - 1):
            w = wlist_sorted[idx]
            nxt = wlist_sorted[idx + 1]
            if not w.get("overwritten_by"):
                w["inferred_superseded_by_seq"] = nxt.get("seq") or nxt.get("replacement_seq")
                inferred_overwrites += 1

    # Index CP-1..CP-5 records by checkpoint, source, block, victim hash, pools, makers
    by_kind: Counter = Counter()
    by_source_kind: Dict[str, Counter] = {s: Counter() for s in ALL_SOURCES}
    cp1_by_txhash: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    cp1_by_block_src: Dict[Tuple[int, str], List[Dict[str, Any]]] = defaultdict(list)
    cp_by_block_src_kind: Dict[Tuple[int, str, str], List[Dict[str, Any]]] = defaultdict(list)
    cp4_by_block: Dict[int, List[Dict[str, Any]]] = defaultdict(list)
    cp5_by_block: Dict[int, List[Dict[str, Any]]] = defaultdict(list)
    cp5_by_arb_hash: Dict[str, Dict[str, Any]] = {}

    for r in records:
        k = r["checkpoint"]
        s = r["source"]
        bn = r.get("block_number") or 0
        by_kind[k] += 1
        by_source_kind.setdefault(s, Counter())[k] += 1
        cp_by_block_src_kind[(bn, s, k)].append(r)

        if k == "CP-1":
            cp1_by_block_src[(bn, s)].append(r)
            vh = r.get("victim_tx_hash")
            if vh:
                cp1_by_txhash[vh].append(r)
            for eh in r.get("extra_tx_hashes") or []:
                cp1_by_txhash[eh].append(r)
        elif k == "CP-4":
            cp4_by_block[bn].append(r)
        elif k == "CP-5" and not r.get("is_receipt_only"):
            cp5_by_block[bn].append(r)
            if r.get("arb_tx_hash"):
                cp5_by_arb_hash[r["arb_tx_hash"]] = r

    # Per-source 7-source funnel metrics
    funnel: Dict[str, Dict[str, Any]] = {}
    for src in ALL_SOURCES:
        cp1_recs = [r for r in records if r["source"] == src and r["checkpoint"] == "CP-1"]
        cp2_recs = [r for r in records if r["source"] == src and r["checkpoint"] == "CP-2"]
        cp3_recs = [r for r in records if r["source"] == src and r["checkpoint"] == "CP-3"]
        cp4_recs = [r for r in records if r["source"] == src and r["checkpoint"] == "CP-4"]
        cp5_waves = [
            r for r in records if r["source"] == src and r["checkpoint"] == "CP-5" and not r.get("is_receipt_only")
        ]
        cp5_rcpts = [
            r
            for r in records
            if r["source"] == src
            and r["checkpoint"] == "CP-5"
            and (r.get("is_receipt_only") or r.get("http_status") is not None or r.get("builder_error") is not None)
        ]

        seen_cnt = sum(1 for r in cp1_recs if r.get("seen") is not False)
        quoted_cnt = sum(
            1
            for r in cp2_recs
            if (r.get("compiled_leg_ok") is True)
            or ((r.get("r2_probed_edges") or 0) > 0)
            or ((r.get("quoted_edges") or 0) > 0)
            or (r.get("all_pools_in_catalog") is True)
        )
        enum_cnt = sum(
            1 for r in cp3_recs if r.get("cycle_enumerated") is True or (r.get("cycles_found") or 0) > 0
        )
        seated_cnt = sum(
            1 for r in cp3_recs if r.get("selected_into_seats") is True or (r.get("seats_selected") or 0) > 0
        )
        all_rev_sum = sum(r.get("all_rev_seats") or 0 for r in cp3_recs)

        sized_cnt = len(cp4_recs)
        single_cnt = 0
        packed_cnt = 0
        cp4_gross_sum = 0
        cp4_bid_sum = 0
        cp4_net_sum = 0
        cp4_packed_net_sum = 0
        for r in cp4_recs:
            wk = str(r.get("winner_kind") or "").lower()
            pc = r.get("packed_cycles")
            is_p = (pc is not None and pc >= 2) or ("packed" in wk or "0x16" in wk)
            if is_p:
                packed_cnt += 1
            else:
                single_cnt += 1
            if r.get("sim_gross_wei"):
                cp4_gross_sum += r["sim_gross_wei"]
            if r.get("sim_coinbase_bid_wei"):
                cp4_bid_sum += r["sim_coinbase_bid_wei"]
            if r.get("sim_net_wei"):
                cp4_net_sum += r["sim_net_wei"]
                if is_p:
                    cp4_packed_net_sum += r["sim_net_wei"]

        sub_cnt = sum(1 for r in cp5_waves if r.get("submitted") is not False)
        explicit_ov = sum(1 for r in cp5_waves if r.get("overwritten_by"))
        no_ov_cnt = sum(1 for r in cp5_waves if r.get("submitted") is not False and not r.get("overwritten_by"))

        rcpt_acc = 0
        rcpt_rej = 0
        rcpt_err = 0
        for r in cp5_rcpts:
            bkind = classify_builder_receipt(r.get("builder_accepted"), r.get("http_status"), r.get("builder_error"))
            if bkind == "accepted":
                rcpt_acc += 1
            elif bkind == "rejected":
                rcpt_rej += 1
            else:
                rcpt_err += 1

        funnel[src] = {
            "source": src,
            "cp0GroundTruthCount": 0,
            "cp0MatchedSeen": 0,
            "cp0MatchedQuoted": 0,
            "cp0MatchedEnumerated": 0,
            "cp0MatchedSized": 0,
            "cp0MatchedSubmitted": 0,
            "cp1Records": len(cp1_recs),
            "cp1Seen": seen_cnt,
            "cp2Records": len(cp2_recs),
            "cp2Quoted": quoted_cnt,
            "cp3Records": len(cp3_recs),
            "cp3Enumerated": enum_cnt,
            "cp3Seated": seated_cnt,
            "cp3AllRevSeatsSum": all_rev_sum,
            "cp4Sized": sized_cnt,
            "cp4Single": single_cnt,
            "cp4Packed0x16": packed_cnt,
            "cp4Packed0x16Pct": pct(packed_cnt, sized_cnt),
            "cp4Packed0x16NetSharePct": pct(cp4_packed_net_sum, cp4_net_sum) if cp4_net_sum > 0 else None,
            "cp4SimGrossWei": str(cp4_gross_sum),
            "cp4SimBidWei": str(cp4_bid_sum),
            "cp4SimNetWei": str(cp4_net_sum),
            "cp5Submitted": sub_cnt,
            "cp5Overwritten": explicit_ov,
            "cp5NoOverwrite": no_ov_cnt,
            "cp5ReceiptTotal": len(cp5_rcpts),
            "cp5ReceiptAccepted": rcpt_acc,
            "cp5ReceiptRejected": rcpt_rej,
            "cp5ReceiptError": rcpt_err,
            "cp6Evaluated": 0,
            "cp6Verdicts": {},
        }

    # Explicit makerSlot (slot0 vs slot1 vs passA vs passB) & packed_0x16 breakdown
    slot_stats: Dict[str, Dict[str, Any]] = {}
    packed_hist: Counter = Counter()
    overall_cp4_waves = 0
    overall_packed_waves = 0
    overall_single_waves = 0
    overall_net_wei = 0
    overall_packed_net_wei = 0

    for r in records:
        if r.get("checkpoint") != "CP-4":
            continue
        slot = r.get("maker_slot") or "slot0"
        st = slot_stats.setdefault(
            slot,
            {
                "waves": 0,
                "single": 0,
                "packed0x16": 0,
                "packedCyclesHistogram": Counter(),
                "simGrossWei": 0,
                "simBidWei": 0,
                "simNetWei": 0,
                "packedNetWei": 0,
                "blocks": set(),
            },
        )
        wk = str(r.get("winner_kind") or "").lower()
        pc = r.get("packed_cycles")
        is_p = (pc is not None and pc >= 2) or ("packed" in wk or "0x16" in wk)
        cyc = pc if (pc is not None and pc >= 1) else (2 if is_p else 1)

        st["waves"] += 1
        overall_cp4_waves += 1
        if is_p:
            st["packed0x16"] += 1
            overall_packed_waves += 1
        else:
            st["single"] += 1
            overall_single_waves += 1
        st["packedCyclesHistogram"][str(cyc)] += 1
        packed_hist[str(cyc)] += 1
        if r.get("sim_gross_wei"):
            st["simGrossWei"] += r["sim_gross_wei"]
        if r.get("sim_coinbase_bid_wei"):
            st["simBidWei"] += r["sim_coinbase_bid_wei"]
        if r.get("sim_net_wei"):
            st["simNetWei"] += r["sim_net_wei"]
            overall_net_wei += r["sim_net_wei"]
            if is_p:
                st["packedNetWei"] += r["sim_net_wei"]
                overall_packed_net_wei += r["sim_net_wei"]
        if r.get("block_number"):
            st["blocks"].add(r["block_number"])

    maker_slot_breakdown: Dict[str, Any] = {}
    for slot, st in sorted(slot_stats.items()):
        maker_slot_breakdown[slot] = {
            "waves": st["waves"],
            "blocks": len(st["blocks"]),
            "single": st["single"],
            "packed0x16": st["packed0x16"],
            "packed0x16Pct": pct(st["packed0x16"], st["waves"]),
            "packed0x16NetSharePct": (
                pct(st["packedNetWei"], st["simNetWei"]) if st["simNetWei"] > 0 else None
            ),
            "packedCyclesHistogram": dict(sorted(st["packedCyclesHistogram"].items())),
            "simGrossWei": str(st["simGrossWei"]),
            "simBidWei": str(st["simBidWei"]),
            "simNetWei": str(st["simNetWei"]),
        }

    packing_0x16_stats = {
        "totalWaves": overall_cp4_waves,
        "singleWaves": overall_single_waves,
        "packed0x16Waves": overall_packed_waves,
        "packed0x16Pct": pct(overall_packed_waves, overall_cp4_waves),
        "packed0x16NetSharePct": (
            pct(overall_packed_net_wei, overall_net_wei) if overall_net_wei > 0 else None
        ),
        "packedCyclesHistogram": dict(sorted(packed_hist.items())),
        "collapseDetected": (overall_cp4_waves >= 10 and overall_packed_waves == 0),
        "inferredUuidSupersedes": inferred_overwrites,
    }

    # Builder HTTP Receipt Breakdown
    builder_rcpt: Dict[str, Dict[str, Any]] = defaultdict(
        lambda: {
            "total": 0,
            "accepted": 0,
            "rejected": 0,
            "error": 0,
            "httpStatuses": Counter(),
            "errorReasons": Counter(),
            "streams": Counter(),
            "elapsedMs": [],
        }
    )
    total_rcpts = 0
    total_rcpt_acc = 0
    total_rcpt_rej = 0
    total_rcpt_err = 0

    for r in records:
        if r.get("checkpoint") != "CP-5":
            continue
        has_http = (
            r.get("is_receipt_only")
            or r.get("http_status") is not None
            or r.get("builder_error") is not None
            or (r.get("mode") == "live" and r.get("builder_accepted") is not None)
        )
        if not has_http:
            continue
        builders = r.get("target_builders") or [r.get("stream_name") or "unknown"]
        bkind = classify_builder_receipt(r.get("builder_accepted"), r.get("http_status"), r.get("builder_error"))
        for b in builders:
            bname = str(b or "unknown")
            rec = builder_rcpt[bname]
            rec["total"] += 1
            total_rcpts += 1
            if bkind == "accepted":
                rec["accepted"] += 1
                total_rcpt_acc += 1
            elif bkind == "rejected":
                rec["rejected"] += 1
                total_rcpt_rej += 1
            else:
                rec["error"] += 1
                total_rcpt_err += 1
            if r.get("http_status") is not None:
                rec["httpStatuses"][str(r["http_status"])] += 1
            else:
                rec["httpStatuses"]["none"] += 1
            if r.get("builder_error"):
                rec["errorReasons"][str(r["builder_error"])[:120]] += 1
            rec["streams"][r.get("source") or "unknown"] += 1
            if r.get("elapsed_ms") is not None:
                rec["elapsedMs"].append(r["elapsed_ms"])

    builder_receipt_breakdown = {
        "available": total_rcpts > 0,
        "totalReceipts": total_rcpts,
        "accepted": total_rcpt_acc,
        "rejected": total_rcpt_rej,
        "error": total_rcpt_err,
        "acceptRatePct": pct(total_rcpt_acc, total_rcpts),
        "byBuilder": {
            bname: {
                "total": v["total"],
                "accepted": v["accepted"],
                "rejected": v["rejected"],
                "error": v["error"],
                "acceptRatePct": pct(v["accepted"], v["total"]),
                "httpStatuses": dict(v["httpStatuses"].most_common()),
                "errorReasons": dict(v["errorReasons"].most_common(10)),
                "streams": dict(v["streams"].most_common()),
                "elapsedMs": quantiles(v["elapsedMs"]),
            }
            for bname, v in sorted(builder_rcpt.items())
        },
    }

    # Align every CP-0 on-chain arb to CP-1..CP-5
    cp0_alignment_rows: List[Dict[str, Any]] = []
    for arb in cp0.get("arbs") or []:
        bn = arb["blockNumber"]
        arb_kind = arb["arbKind"]
        vhash = arb.get("victimTxHash")
        arb_pools = set(arb.get("canonicalPools") or [])
        arb_pool_addrs = {p.split(":")[0] for p in arb_pools}
        arb_makers = set(arb.get("makers") or [])
        tx_hash = arb["txHash"]

        # Map CP-0 arbKind to primary expected source
        if arb_kind == "U_victim":
            primary_src = "public-mempool"
        elif arb_kind == "U_propamm":
            primary_src = "state-stream"
        else:
            primary_src = "block-scan"

        # 1. Exact source-scoped CP-1 alignment (NEVER cross-contaminate U_victim / U_public_other with state-stream!)
        matched_cp1: List[Dict[str, Any]] = []
        if arb_kind == "U_victim":
            if vhash and vhash in cp1_by_txhash:
                matched_cp1 = list(cp1_by_txhash[vhash])
                primary_src = matched_cp1[0]["source"]
            else:
                matched_cp1 = []
        elif arb_kind == "U_propamm":
            # Match state-stream CP-1 frames on this block (and maker name if present)
            ss_cp1 = cp1_by_block_src.get((bn, "state-stream")) or []
            if arb_makers:
                maker_hits = [r for r in ss_cp1 if r.get("maker_name") in arb_makers]
                matched_cp1 = maker_hits if maker_hits else ss_cp1
            else:
                matched_cp1 = ss_cp1
        else:
            # U_public_other: strictly match block-scan CP-1 (or explicit block-scan CP-4/CP-5 on this block)
            matched_cp1 = cp1_by_block_src.get((bn, "block-scan")) or []

        seen_flag = bool(matched_cp1) and any(r.get("seen") is not False for r in matched_cp1)
        if arb_kind == "U_propamm" and not builder_matches_targets(arb["builder"], ["titan"]):
            # Note non-Titan builder even if Titan streamed
            pass

        # 2. Match CP-2, CP-3, CP-4, CP-5 on same block
        cp2_block = cp_by_block_src_kind.get((bn, primary_src, "CP-2")) or []
        cp3_block = cp_by_block_src_kind.get((bn, primary_src, "CP-3")) or []
        cp4_block = [r for r in cp4_by_block.get(bn, []) if r["source"] == primary_src or not vhash]
        cp5_block = [r for r in cp5_by_block.get(bn, []) if r["source"] == primary_src or not vhash]

        # Narrow CP-4/CP-5 matches by victimTxHash, canonicalPools, or makers when available
        def matches_arb(rec: Dict[str, Any]) -> bool:
            if rec.get("arb_tx_hash") and rec["arb_tx_hash"] == tx_hash:
                return True
            if vhash:
                if rec.get("victim_tx_hash") == vhash:
                    return True
                if rec.get("victim_tx_prefix") and vhash.startswith("0x" + rec["victim_tx_prefix"]):
                    return True
                return False
            rec_pools = set(rec.get("canonical_pools") or [])
            rec_pool_addrs = {p.split(":")[0] for p in rec_pools}
            if rec_pools and (rec_pools & arb_pools or rec_pool_addrs & arb_pool_addrs):
                return True
            rec_makers = set(rec.get("packed_makers") or [])
            if rec.get("maker_name"):
                rec_makers.add(rec["maker_name"])
            if rec_makers and arb_makers and (rec_makers & arb_makers):
                return True
            # Legacy fallback: state-stream shadow rows without canonical_pools/packed_makers match by block+source
            if not rec_pools and not rec_makers and rec["source"] == primary_src:
                return True
            return False

        matched_cp4 = [r for r in cp4_block if matches_arb(r)]
        matched_cp5 = [r for r in cp5_block if matches_arb(r)]

        # Narrow CP-2/CP-3 similarly when explicit victim_tx_hash is present
        if vhash:
            matched_cp2 = [r for r in cp2_block if r.get("victim_tx_hash") == vhash]
            matched_cp3 = [r for r in cp3_block if r.get("victim_tx_hash") == vhash]
        else:
            matched_cp2 = cp2_block
            matched_cp3 = cp3_block

        # Legacy block-scan waves may have CP-4/CP-5 without an explicit CP-1 line
        if arb_kind == "U_public_other" and not seen_flag and (matched_cp4 or matched_cp5):
            seen_flag = True

        quoted_flag = any(
            (r.get("compiled_leg_ok") is True)
            or ((r.get("r2_probed_edges") or 0) > 0)
            or ((r.get("quoted_edges") or 0) > 0)
            or (r.get("all_pools_in_catalog") is True)
            for r in matched_cp2
        ) or bool(matched_cp4)
        enum_flag = any(
            r.get("cycle_enumerated") is True or (r.get("cycles_found") or 0) > 0
            for r in matched_cp3
        ) or bool(matched_cp4)
        sized_flag = bool(matched_cp4)
        submitted_flag = any(r.get("submitted") is not False for r in matched_cp5)
        landed_ours = tx_hash in cp5_by_arb_hash

        # Pick best matched CP-5 wave (highest sim_coinbase_bid_wei)
        best_wave = None
        if matched_cp5:
            best_wave = max(
                matched_cp5,
                key=lambda x: (x.get("sim_coinbase_bid_wei") or 0, x.get("sim_gross_wei") or 0),
            )
        elif matched_cp4:
            best_wave = max(
                matched_cp4,
                key=lambda x: (x.get("sim_coinbase_bid_wei") or 0, x.get("sim_gross_wei") or 0),
            )

        # Determine highest checkpoint reached & drop stage
        if landed_ours:
            highest_cp = "CP-6_LANDED"
            drop_stage = None
        elif submitted_flag:
            highest_cp = "CP-5_SUBMITTED"
            drop_stage = "CP-6_COMPETITIVE_LOSS_OR_UNLANDED"
        elif sized_flag:
            highest_cp = "CP-4_SIZED"
            drop_stage = "CP-5_NOT_SUBMITTED"
        elif enum_flag:
            highest_cp = "CP-3_ENUMERATED"
            drop_stage = "CP-4_SIZING_OR_EV_GATE"
        elif quoted_flag:
            highest_cp = "CP-2_QUOTED"
            drop_stage = "CP-3_ENUM_OR_SEAT_CAP"
        elif seen_flag:
            highest_cp = "CP-1_SEEN"
            drop_stage = "CP-2_UNQUOTED_OR_MISSING_POOL"
        else:
            highest_cp = "CP-0_ONLY"
            drop_stage = "CP-1_NOT_SEEN"

        f_bucket = funnel[primary_src]
        f_bucket["cp0GroundTruthCount"] += 1
        if seen_flag:
            f_bucket["cp0MatchedSeen"] += 1
        if quoted_flag:
            f_bucket["cp0MatchedQuoted"] += 1
        if enum_flag:
            f_bucket["cp0MatchedEnumerated"] += 1
        if sized_flag:
            f_bucket["cp0MatchedSized"] += 1
        if submitted_flag:
            f_bucket["cp0MatchedSubmitted"] += 1

        cp0_alignment_rows.append(
            {
                "blockNumber": bn,
                "txIndex": arb["txIndex"],
                "txHash": tx_hash,
                "arbKind": arb_kind,
                "primarySource": primary_src,
                "builder": arb["builder"],
                "grossProfitWei": arb["grossProfitWei"],
                "gasUsed": arb["gasUsed"],
                "builderPayWei": arb["builderPayWei"],
                "canonicalPools": arb["canonicalPools"],
                "makers": arb["makers"],
                "victimTxHash": vhash,
                "cp1Seen": seen_flag,
                "cp2Quoted": quoted_flag,
                "cp3Enumerated": enum_flag,
                "cp4Sized": sized_flag,
                "cp5Submitted": submitted_flag,
                "landedOurs": landed_ours,
                "highestCheckpoint": highest_cp,
                "dropStage": drop_stage,
                "matchedWaveCount": len(matched_cp5),
                "bestWave": (
                    {
                        "source": best_wave.get("source"),
                        "streamName": best_wave.get("stream_name"),
                        "seq": best_wave.get("seq"),
                        "makerSlot": best_wave.get("maker_slot"),
                        "simGrossWei": str(best_wave["sim_gross_wei"]) if best_wave.get("sim_gross_wei") is not None else None,
                        "simCoinbaseBidWei": str(best_wave["sim_coinbase_bid_wei"]) if best_wave.get("sim_coinbase_bid_wei") is not None else None,
                        "simGasUsed": best_wave.get("sim_gas_used"),
                        "winnerKind": best_wave.get("winner_kind"),
                        "packedCycles": best_wave.get("packed_cycles"),
                        "slotOffsetMs": best_wave.get("slot_offset_ms"),
                        "targetBuilders": best_wave.get("target_builders") or [],
                        "overwrittenBy": best_wave.get("overwritten_by"),
                        "replacementUuid": best_wave.get("replacement_uuid"),
                        "calldataHex": best_wave.get("calldata_hex"),
                        "arbTxHash": best_wave.get("arb_tx_hash"),
                    }
                    if best_wave
                    else None
                ),
            }
        )

    return {
        "checkpointsTotal": len(records),
        "checkpointsByKind": {k: by_kind.get(k, 0) for k in CP_KINDS},
        "checkpointsBySource": {
            s: sum(by_source_kind.get(s, {}).values()) for s in ALL_SOURCES
        },
        "sevenSourceFunnel": funnel,
        "makerSlotBreakdown": maker_slot_breakdown,
        "packing0x16Stats": packing_0x16_stats,
        "builderReceiptBreakdown": builder_receipt_breakdown,
        "cp0AlignmentRows": cp0_alignment_rows,
    }


# ---------------------------------------------------------------------------
# CP-6: Real-Reth Deployed BotVM v5 Verdict Evaluator (--with-cp6-botvm)
# ---------------------------------------------------------------------------
def replay_botvm_calldata_on_reth(
    reth: SequentialRethClient,
    botvm_address: str,
    botvm_owner: str,
    block_num: int,
    tx_index: Optional[int],
    calldata_hex: str,
    base_fee: int,
    miner: str,
    gas_limit: int = 3_000_000,
) -> Dict[str, Any]:
    tx_obj = {
        "from": botvm_owner.lower(),
        "to": botvm_address.lower(),
        "data": calldata_hex,
        "gas": hex(gas_limit),
        "maxFeePerGas": hex(base_fee),
        "maxPriorityFeePerGas": "0x0",
        "value": "0x0",
    }
    bundle_obj = {"transactions": [tx_obj]}
    state_ctx: Dict[str, Any] = {"blockNumber": hex(block_num)}
    if tx_index is not None:
        state_ctx["transactionIndex"] = tx_index

    res_call = reth.call("debug_traceCallMany", [[bundle_obj], state_ctx, {"tracer": "callTracer"}], timeout=60.0)
    if "error" in res_call or not res_call.get("result"):
        return {
            "rpcError": res_call.get("error") or "empty_trace_result",
            "execOk": False,
            "gasUsed": 0,
            "coinbasePaidWei": "0",
            "ownerNetProfitWei": "0",
            "revertReason": str(res_call.get("error") or "rpc_error"),
            "accountingParityOk": None,
        }

    top = res_call["result"][0][-1]
    exec_ok = ("error" not in top) or (top["error"] is None)
    gas_used = int(top.get("gasUsed", "0x0"), 16)
    base_gas_wei = gas_used * base_fee
    revert_reason = None
    if not exec_ok:
        dec = decode_revert(top.get("output"))
        revert_reason = f"{top.get('error')}: {dec}" if dec else str(top.get("error"))

    coinbase_transfer_wei = 0
    owner_sweep_wei = 0
    for sub in top.get("calls") or []:
        sub_to = (sub.get("to") or "").lower()
        sub_val = int(sub.get("value") or "0x0", 16)
        if sub.get("error") is None and sub_val > 0:
            if sub_to == miner.lower():
                coinbase_transfer_wei += sub_val
            elif sub_to == botvm_owner.lower():
                owner_sweep_wei += sub_val

    coinbase_paid_wei = coinbase_transfer_wei if exec_ok else 0
    owner_net_wei = (owner_sweep_wei - base_gas_wei) if exec_ok else -base_gas_wei

    # Independent prestateTracer(diffMode: true) parity check on miner balance delta
    miner_bal_delta = None
    parity_ok = None
    try:
        res_diff = reth.call(
            "debug_traceCallMany",
            [[bundle_obj], state_ctx, {"tracer": "prestateTracer", "tracerConfig": {"diffMode": True}}],
            timeout=60.0,
        )
        if "result" in res_diff and res_diff["result"]:
            d0 = res_diff["result"][0][-1]
            pre = {k.lower(): v for k, v in (d0.get("pre") or {}).items()}
            post = {k.lower(): v for k, v in (d0.get("post") or {}).items()}
            pre_bal = int(pre.get(miner.lower(), {}).get("balance", "0x0"), 16)
            post_bal = int(post.get(miner.lower(), {}).get("balance", hex(pre_bal)), 16)
            miner_bal_delta = post_bal - pre_bal
            if exec_ok:
                parity_ok = miner_bal_delta == coinbase_paid_wei
    except Exception:
        pass

    return {
        "execOk": exec_ok,
        "gasUsed": gas_used,
        "baseGasWei": str(base_gas_wei),
        "coinbasePaidWei": str(coinbase_paid_wei),
        "ownerSweepWei": str(owner_sweep_wei),
        "ownerNetProfitWei": str(owner_net_wei),
        "minerBalanceDeltaWei": str(miner_bal_delta) if miner_bal_delta is not None else None,
        "accountingParityOk": parity_ok,
        "revertReason": revert_reason,
    }


def run_cp6_botvm_verdicts(
    reth: SequentialRethClient,
    botvm_address: str,
    botvm_owner: str,
    max_cases: int,
    cp0: Dict[str, Any],
    cp_data: Dict[str, Any],
    aligned: Dict[str, Any],
    maker_verify: Dict[str, Any],
) -> Dict[str, Any]:
    t0 = time.time()
    if not reth.reachable:
        return {
            "enabled": True,
            "available": False,
            "reason": f"reth_unreachable:{reth.probe_error}",
            "botvmAddress": botvm_address,
            "botvmCodePresent": False,
            "casesEvaluated": 0,
            "verdictCounts": {},
            "cases": [],
            "elapsedSec": round(time.time() - t0, 3),
        }

    cp0_blocks = cp0.get("blocks") or {}
    # Verify deployed BotVM v5 bytecode on local Reth
    botvm_code_present = False
    botvm_code_bytes = 0
    try:
        sample_bn = max(int(k) for k in cp0_blocks.keys()) if cp0_blocks else (reth.head_block or 0)
        code = reth.call("eth_getCode", [botvm_address, hex(sample_bn)]).get("result") or "0x"
        botvm_code_bytes = max(0, (len(code) - 2) // 2) if code.startswith("0x") else 0
        botvm_code_present = botvm_code_bytes > 0
    except Exception:
        pass

    # Build prioritized candidate list:
    # 1. Aligned CP-0 contested/submitted cases first
    # 2. Top submitted CP-5 waves by sim_coinbase_bid_wei not yet covered
    candidates: List[Dict[str, Any]] = []
    seen_case_keys: Set[Tuple[int, str, Optional[int]]] = set()

    for row in aligned.get("cp0AlignmentRows") or []:
        bw = row.get("bestWave")
        if not bw:
            continue
        ckey = (row["blockNumber"], str(bw.get("source")), bw.get("seq"))
        if ckey in seen_case_keys:
            continue
        seen_case_keys.add(ckey)
        candidates.append(
            {
                "caseSource": "cp0_aligned",
                "blockNumber": row["blockNumber"],
                "txIndex": row["txIndex"],
                "winnerTxHash": row["txHash"],
                "winnerPayWei": int(row["builderPayWei"]),
                "winnerGasUsed": int(row["gasUsed"]),
                "arbKind": row["arbKind"],
                "blockBuilder": row["builder"],
                "makers": row["makers"],
                "landedOurs": row["landedOurs"],
                "wave": bw,
            }
        )

    # Also add top CP-5 waves from records (especially when CP-0 alignment had fewer than max_cases)
    cp5_waves = [
        r
        for r in cp_data["records"]
        if r.get("checkpoint") == "CP-5"
        and not r.get("is_receipt_only")
        and r.get("submitted") is not False
        and (r.get("block_number") or 0) > 0
    ]
    cp5_waves.sort(
        key=lambda x: (x.get("sim_coinbase_bid_wei") or 0, x.get("sim_gross_wei") or 0),
        reverse=True,
    )
    seen_block_src_slot: Set[Tuple[int, str, str]] = {
        (c["blockNumber"], str(c["wave"].get("source")), str(c["wave"].get("makerSlot") or "slot0"))
        for c in candidates
    }
    for w in cp5_waves:
        if len(candidates) >= max_cases * 2:
            break
        bn = w["block_number"]
        w_src = str(w.get("source"))
        w_slot = str(w.get("maker_slot") or "slot0")
        ckey = (bn, w_src, w.get("seq"))
        if ckey in seen_case_keys or (bn, w_src, w_slot) in seen_block_src_slot:
            continue
        if str(bn) not in cp0_blocks:
            continue
        seen_case_keys.add(ckey)
        seen_block_src_slot.add((bn, w_src, w_slot))
        candidates.append(
            {
                "caseSource": "top_submitted_wave",
                "blockNumber": bn,
                "txIndex": 0,
                "winnerTxHash": None,
                "winnerPayWei": 0,
                "winnerGasUsed": 0,
                "arbKind": "submitted_wave",
                "blockBuilder": cp0_blocks[str(bn)]["builder"],
                "makers": w.get("packed_makers") or ([w["maker_name"]] if w.get("maker_name") else []),
                "landedOurs": False,
                "wave": {
                    "source": w.get("source"),
                    "streamName": w.get("stream_name"),
                    "seq": w.get("seq"),
                    "makerSlot": w.get("maker_slot"),
                    "simGrossWei": str(w["sim_gross_wei"]) if w.get("sim_gross_wei") is not None else None,
                    "simCoinbaseBidWei": str(w["sim_coinbase_bid_wei"]) if w.get("sim_coinbase_bid_wei") is not None else None,
                    "simGasUsed": w.get("sim_gas_used"),
                    "winnerKind": w.get("winner_kind"),
                    "packedCycles": w.get("packed_cycles"),
                    "slotOffsetMs": w.get("slot_offset_ms"),
                    "targetBuilders": w.get("target_builders") or [],
                    "overwrittenBy": w.get("overwritten_by"),
                    "replacementUuid": w.get("replacement_uuid"),
                    "calldataHex": w.get("calldata_hex"),
                    "arbTxHash": w.get("arb_tx_hash"),
                },
            }
        )

    evaluated_cases: List[Dict[str, Any]] = []
    verdict_counts: Counter = Counter()
    funnel = aligned.get("sevenSourceFunnel") or {}
    maker_by_blk = maker_verify.get("byBlock") or {}

    for cand in candidates[:max_cases]:
        bn = cand["blockNumber"]
        bmeta = cp0_blocks.get(str(bn)) or {}
        base_fee = int(bmeta.get("baseFeePerGasWei") or "0")
        miner = bmeta.get("miner") or ZERO_ADDR
        block_builder = cand["blockBuilder"] or bmeta.get("builder") or "unknown"
        wave = cand["wave"]
        src = wave.get("source") or "state-stream"
        target_builders = wave.get("targetBuilders") or (["titan-eu"] if src == "state-stream" else [])
        slot_offset_ms = wave.get("slotOffsetMs")
        overwritten_by = wave.get("overwrittenBy")
        sim_bid_wei = parse_int(wave.get("simCoinbaseBidWei")) or 0
        sim_gas = parse_int(wave.get("simGasUsed")) or 0
        winner_pay_wei = cand["winnerPayWei"]
        winner_gas = cand["winnerGasUsed"]
        calldata_hex = wave.get("calldataHex")

        trace_result: Optional[Dict[str, Any]] = None
        replay_fidelity = "reth_state_and_economics_no_calldata"

        if isinstance(calldata_hex, str) and calldata_hex.startswith("0x") and len(calldata_hex) > 10:
            replay_fidelity = "deployed_botvm_calldata_trace"
            trace_result = replay_botvm_calldata_on_reth(
                reth,
                botvm_address,
                botvm_owner,
                bn,
                cand["txIndex"],
                calldata_hex,
                base_fee,
                miner,
            )
        else:
            # Verify live on-chain BotVM v5 reachability at exact (block, txIndex) via debug_traceCallMany
            # using a harmless 0-value static/read probe (empty calldata to BotVM reverts only on owner/len, confirming exact state context!)
            try:
                probe_res = reth.call(
                    "debug_traceCallMany",
                    [
                        [
                            {
                                "transactions": [
                                    {
                                        "from": botvm_owner.lower(),
                                        "to": botvm_address.lower(),
                                        "data": "0x",
                                        "gas": hex(100_000),
                                        "maxFeePerGas": hex(base_fee),
                                        "maxPriorityFeePerGas": "0x0",
                                    }
                                ]
                            }
                        ],
                        {"blockNumber": hex(bn), "transactionIndex": cand["txIndex"]},
                        {"tracer": "callTracer"},
                    ],
                    timeout=30.0,
                )
                probe_ok = "result" in probe_res and bool(probe_res["result"])
                trace_result = {
                    "stateContextVerified": probe_ok,
                    "botvmAddress": botvm_address,
                    "note": "No raw BotVM calldata persisted in legacy artifact; verified Reth state context + maker storage + builder/timing/bid economics",
                }
            except Exception as exc:
                trace_result = {"stateContextVerified": False, "error": str(exc)}

        # Determine exact CP-6 verdict
        verdict: str
        reason: str
        actual_paid_wei = sim_bid_wei
        actual_gas = sim_gas

        if cand["landedOurs"]:
            verdict = "LANDED_ONCHAIN"
            reason = "our_tx_landed_in_cp0"
        elif not builder_matches_targets(block_builder, target_builders):
            verdict = "WRONG_BUILDER"
            reason = f"block_builder={block_builder} not in target_builders={target_builders}"
        elif overwritten_by:
            verdict = "LOST_OVERWRITE"
            reason = f"overwritten_by={overwritten_by}"
        elif slot_offset_ms is not None and slot_offset_ms > 1200:
            verdict = "LOST_TIMING"
            reason = f"slot_offset_ms={slot_offset_ms} > 1200ms cutoff"
        elif replay_fidelity == "deployed_botvm_calldata_trace" and trace_result is not None:
            actual_paid_wei = parse_int(trace_result.get("coinbasePaidWei")) or 0
            actual_gas = parse_int(trace_result.get("gasUsed")) or 0
            owner_net = parse_int(trace_result.get("ownerNetProfitWei")) or 0
            if not trace_result.get("execOk"):
                verdict = "LOST_REVERT"
                reason = str(trace_result.get("revertReason") or "botvm_reverted")
            elif owner_net <= 0:
                verdict = "LOST_GAS"
                reason = f"owner_net_wei={owner_net} <= 0 after gas={actual_gas}"
            elif winner_pay_wei > 0 and actual_paid_wei <= winner_pay_wei:
                gap = winner_pay_wei - actual_paid_wei
                gas_diff_wei = max(0, actual_gas - winner_gas) * base_fee
                if winner_gas > 0 and actual_gas > winner_gas and gas_diff_wei >= gap:
                    verdict = "LOST_GAS"
                    reason = f"gas_overhead_delta={actual_gas - winner_gas} ({fmt_me(gas_diff_wei)}) >= pay_gap={fmt_me(gap)}"
                else:
                    verdict = "LOST_OUTBID"
                    reason = f"paid={fmt_me(actual_paid_wei)} <= winner={fmt_me(winner_pay_wei)}"
            else:
                verdict = "WOULD_LAND"
                reason = f"paid={fmt_me(actual_paid_wei)} > winner={fmt_me(winner_pay_wei)}"
        else:
            # Economics + storage truth classification when raw calldata is absent
            blk_makers = maker_by_blk.get(str(bn)) or {}
            target_makers = cand.get("makers") or []
            maker_unlanded = False
            if src == "state-stream" and blk_makers:
                if target_makers:
                    maker_unlanded = all(
                        not (blk_makers.get(m) or {}).get("landed", False)
                        for m in target_makers
                        if m in blk_makers
                    )
                else:
                    maker_unlanded = not any(v.get("landed") for v in blk_makers.values())

            if maker_unlanded:
                verdict = "LOST_UNLANDED_MAKER"
                reason = f"eth_getStorageAt confirmed 0 changed slots on block {bn} for makers={target_makers or 'block_stream'}"
            elif winner_pay_wei > 0 and sim_bid_wei > 0:
                if sim_bid_wei > winner_pay_wei:
                    verdict = "WOULD_LAND"
                    reason = f"sim_bid={fmt_me(sim_bid_wei)} > winner={fmt_me(winner_pay_wei)} (maker landed & builder matched)"
                else:
                    gap = winner_pay_wei - sim_bid_wei
                    gas_diff_wei = max(0, sim_gas - winner_gas) * base_fee
                    if winner_gas > 0 and sim_gas > winner_gas and gas_diff_wei >= gap:
                        verdict = "LOST_GAS"
                        reason = f"sim_gas={sim_gas} vs winner_gas={winner_gas} (delta={fmt_me(gas_diff_wei)} >= gap={fmt_me(gap)})"
                    else:
                        verdict = "LOST_OUTBID"
                        reason = f"sim_bid={fmt_me(sim_bid_wei)} <= winner={fmt_me(winner_pay_wei)}"
            elif sim_bid_wei > 0:
                verdict = "WOULD_LAND"
                reason = f"sim_bid={fmt_me(sim_bid_wei)} on matched builder={block_builder} (no competing CP-0 winner)"
            else:
                verdict = "LOST_REVERT"
                reason = "no_positive_bid_or_reverted"

        verdict_counts[verdict] += 1
        if src in funnel:
            funnel[src]["cp6Evaluated"] += 1
            funnel[src]["cp6Verdicts"][verdict] = funnel[src]["cp6Verdicts"].get(verdict, 0) + 1

        evaluated_cases.append(
            {
                "caseSource": cand["caseSource"],
                "blockNumber": bn,
                "txIndex": cand["txIndex"],
                "arbKind": cand["arbKind"],
                "source": src,
                "streamName": wave.get("streamName"),
                "seq": wave.get("seq"),
                "makerSlot": wave.get("makerSlot"),
                "blockBuilder": block_builder,
                "targetBuilders": target_builders,
                "winnerTxHash": cand["winnerTxHash"],
                "winnerPayWei": str(winner_pay_wei),
                "winnerGasUsed": winner_gas,
                "actualOrSimPaidWei": str(actual_paid_wei),
                "actualOrSimGasUsed": actual_gas,
                "vsWinnerPayDeltaWei": str(actual_paid_wei - winner_pay_wei),
                "replayFidelity": replay_fidelity,
                "verdict": verdict,
                "reason": reason,
                "traceResult": trace_result,
            }
        )

    return {
        "enabled": True,
        "available": True,
        "botvmAddress": botvm_address,
        "botvmOwner": botvm_owner,
        "botvmCodePresent": botvm_code_present,
        "botvmCodeBytes": botvm_code_bytes,
        "maxCases": max_cases,
        "casesEvaluated": len(evaluated_cases),
        "verdictCounts": dict(verdict_counts.most_common()),
        "cases": evaluated_cases,
        "elapsedSec": round(time.time() - t0, 3),
    }


# ---------------------------------------------------------------------------
# Markdown Report Generator
# ---------------------------------------------------------------------------
def render_markdown_report(report: Dict[str, Any]) -> str:
    lines: List[str] = []
    cp0 = report["cp0GroundTruth"]
    funnel = report["sevenSourceFunnel"]
    slots = report["makerSlotBreakdown"]
    pk = report["packing0x16Stats"]
    mv = report["unlandedMakerVerification"]
    br = report["builderReceiptBreakdown"]
    cp6 = report["cp6BotvmVerdicts"]

    lines.append("# Architecture-Independent 7-Checkpoint (`CP-0..CP-6`) Offline Audit Report")
    lines.append("")
    lines.append(f"- **Run Directory**: `{report['runDir']}`")
    lines.append(f"- **Reader Mode**: `{report['readerMode']}` (`checkpointsTotal={report['checkpointsTotal']}`, `binaryGitSha={report.get('binaryGitSha') or 'unknown'}`)")
    lines.append(f"- **Target Blocks**: `{report['blockWindow']['start']}..={report['blockWindow']['end']}` (`{report['blockWindow']['count']}` blocks, inferred via `{report['blockWindow']['inferredFrom']}`)")
    lines.append(f"- **Local Reth RPC**: `{report['rethRpc']['url']}` (`reachable={report['rethRpc']['reachable']}`, `headBlock={report['rethRpc']['headBlock']}`, `rpcCalls={report['rethRpc']['rpcCalls']}`, `concurrency=1`, `0` Alchemy CU)")
    lines.append("")

    # Section 1: CP-0 Ground Truth
    lines.append("## 1. `CP-0` On-Chain Ground Truth (`U_total = U_victim ⊔ U_propamm ⊔ U_public_other`)")
    lines.append("")
    if cp0.get("available"):
        c = cp0["counts"]
        g = cp0["grossProfitWei"]
        p = cp0["builderPayWei"]
        lines.append(f"- **Blocks Scanned**: `{cp0['blocksScanned']}` | **Txs**: `{cp0['totalTxs']}` (`{cp0['succeededTxs']}` succeeded) | **Ref Spot**: `ETH=${cp0['ethUsdRefPrice']}`, `WBTC={cp0['wbtcEthRefPrice']} ETH`")
        bstr = ", ".join(f"{k}={v}" for k, v in (cp0.get("blocksByBuilder") or {}).items())
        lines.append(f"- **Builders**: {bstr or 'none'}")
        lines.append("")
        lines.append("| Partition | Count | Gross Profit | Builder Pay |")
        lines.append("|---|---:|---:|---:|")
        for part in ("U_victim", "U_propamm", "U_public_other"):
            lines.append(f"| `{part}` | {c[part]} | {fmt_me(int(g[part]))} | {fmt_me(int(p[part]))} |")
        lines.append(f"| **`U_total`** | **{cp0['uTotalCount']}** | **{fmt_me(int(g['U_total']))}** | **{fmt_me(int(p['U_total']))}** |")
    else:
        lines.append(f"- *Unavailable*: `{cp0.get('reason')}`")
    lines.append("")

    # Section 2: 7-Source CP-0..CP-6 Funnel
    lines.append("## 2. Unified 7-Source Funnel (`CP-0 -> CP-1 -> CP-2 -> CP-3 -> CP-4 -> CP-5 -> CP-6`)")
    lines.append("")
    lines.append("| Source | CP-0 Arbs | CP-1 Seen | CP-2 Quoted | CP-3 Enum / Seated (allRev) | CP-4 Sized (`0x16`) | CP-5 Sub (No-Ov) | CP-5 Rcpt (Acc/Rej/Err) | CP-6 Verdicts |")
    lines.append("|---|---:|---:|---:|---|---:|---:|---|---|")
    for src in ALL_SOURCES:
        f = funnel[src]
        cp6_str = ", ".join(f"{k}:{v}" for k, v in sorted((f.get("cp6Verdicts") or {}).items())) or "-"
        lines.append(
            f"| `{src}` | {f['cp0GroundTruthCount']} (seen:{f['cp0MatchedSeen']}) | {f['cp1Seen']} | {f['cp2Quoted']} "
            f"| {f['cp3Enumerated']} / {f['cp3Seated']} (`{f['cp3AllRevSeatsSum']}`) "
            f"| {f['cp4Sized']} (`{f['cp4Packed0x16']}`) "
            f"| {f['cp5Submitted']} ({f['cp5NoOverwrite']}) "
            f"| {f['cp5ReceiptAccepted']}/{f['cp5ReceiptRejected']}/{f['cp5ReceiptError']} "
            f"| {cp6_str} |"
        )
    lines.append("")

    # Section 3: MakerSlot & packed_0x16
    lines.append("## 3. `makerSlot` (`slot0` vs `slot1` vs `passA`/`passB`) & `packed_0x16` Breakdown")
    lines.append("")
    lines.append(
        f"- **Combined**: `totalWaves={pk['totalWaves']}`, `single={pk['singleWaves']}`, "
        f"`packed_0x16={pk['packed0x16Waves']}` (`{fmt_pct(pk['packed0x16Pct'])}`), "
        f"`packedNetShare={fmt_pct(pk['packed0x16NetSharePct'])}`, "
        f"`collapseDetected={pk['collapseDetected']}`, `inferredUuidSupersedes={pk['inferredUuidSupersedes']}`"
    )
    lines.append("")
    if slots:
        lines.append("| Maker Slot | Waves | Blocks | Single | `packed_0x16` | `0x16` % | `0x16` Net Share | Sim Gross | Sim Bid |")
        lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
        for sname, sv in slots.items():
            lines.append(
                f"| `{sname}` | {sv['waves']} | {sv['blocks']} | {sv['single']} | {sv['packed0x16']} "
                f"| {fmt_pct(sv['packed0x16Pct'])} | {fmt_pct(sv['packed0x16NetSharePct'])} "
                f"| {fmt_me(int(sv['simGrossWei']))} | {fmt_me(int(sv['simBidWei']))} |"
            )
    else:
        lines.append("- *No CP-4 waves recorded.*")
    lines.append("")

    # Section 4: Unlanded-Maker Storage Verification
    lines.append("## 4. Unlanded-Maker Verification (`eth_getStorageAt` `B-1` vs `B`)")
    lines.append("")
    lines.append(
        f"- **Storage Verified**: `{mv['storageVerified']}` "
        f"(`uniqueSlotQueries={mv['uniqueStorageSlotQueries']}`, `frameFiles={mv['stateStreamFrameFilesScanned']}`)"
    )
    if mv.get("waveLandingBreakdown"):
        wstr = ", ".join(f"`{k}={v}`" for k, v in sorted(mv["waveLandingBreakdown"].items()))
        lines.append(f"- **State-Stream Wave Landing Split**: {wstr}")
    if mv.get("byMaker"):
        lines.append("")
        lines.append("| Maker | Blocks Streamed | Blocks Landed | Blocks Unlanded | Landing Rate | Exact Slot Matches |")
        lines.append("|---|---:|---:|---:|---:|---:|")
        for m, st in mv["byMaker"].items():
            lines.append(
                f"| `{m}` | {st['blocksStreamed']} | {st['blocksLanded']} | {st['blocksUnlanded']} "
                f"| {fmt_pct(st['landingRatePct'])} | {st['exactSlotMatches']} |"
            )
    lines.append("")

    # Section 5: Builder HTTP Receipts
    lines.append("## 5. Builder HTTP Receipt Breakdown")
    lines.append("")
    if br.get("available"):
        lines.append(
            f"- **Total**: `receipts={br['totalReceipts']}`, `accepted={br['accepted']}` (`{fmt_pct(br['acceptRatePct'])}`), "
            f"`rejected={br['rejected']}`, `error={br['error']}`"
        )
        lines.append("")
        lines.append("| Builder | Total | Accepted | Rejected | Error | Accept % | HTTP Statuses | Errors |")
        lines.append("|---|---:|---:|---:|---:|---:|---|---|")
        for bname, bv in (br.get("byBuilder") or {}).items():
            st_s = ", ".join(f"{k}:{v}" for k, v in bv["httpStatuses"].items())
            er_s = ", ".join(f"{k}({v})" for k, v in bv["errorReasons"].items()) or "-"
            lines.append(
                f"| `{bname}` | {bv['total']} | {bv['accepted']} | {bv['rejected']} | {bv['error']} "
                f"| {fmt_pct(bv['acceptRatePct'])} | `{st_s}` | `{er_s}` |"
            )
    else:
        lines.append("- *No HTTP builder receipts present (dry-run or uninstrumented run).*")
    lines.append("")

    # Section 6: CP-6 BotVM v5 Verdicts
    lines.append("## 6. `CP-6` Deployed `BotVM v5` Verdicts")
    lines.append("")
    if cp6.get("enabled"):
        lines.append(
            f"- **BotVM**: `{cp6.get('botvmAddress')}` (`codePresent={cp6.get('botvmCodePresent')}`, "
            f"`codeBytes={cp6.get('botvmCodeBytes', 0)}`) | **Cases Evaluated**: `{cp6.get('casesEvaluated', 0)}/{cp6.get('maxCases', 0)}`"
        )
        if cp6.get("verdictCounts"):
            vstr = ", ".join(f"`{k}={v}`" for k, v in cp6["verdictCounts"].items())
            lines.append(f"- **Verdict Totals**: {vstr}")
        if cp6.get("cases"):
            lines.append("")
            lines.append("| Block | Source (`slot`) | Builder | Winner Pay | Our Bid/Paid | Verdict | Fidelity | Reason |")
            lines.append("|---:|---|---|---:|---:|---|---|---|")
            for c in cp6["cases"]:
                lines.append(
                    f"| `{c['blockNumber']}` (tx `{c['txIndex']}`) | `{c['source']}` (`{c['makerSlot']}`) "
                    f"| `{c['blockBuilder']}` | {fmt_me(int(c['winnerPayWei']))} "
                    f"| {fmt_me(int(c['actualOrSimPaidWei']))} | **`{c['verdict']}`** "
                    f"| `{c['replayFidelity']}` | {c['reason']} |"
                )
    else:
        lines.append("- *Skipped (`--with-cp6-botvm` not set).*")
    lines.append("")

    # Section 7: Audit Warnings
    if report.get("warnings"):
        lines.append("## 7. Audit Warnings")
        lines.append("")
        for w in report["warnings"]:
            lines.append(f"- `{w['code']}`: {w['message']}")
        lines.append("")

    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# Main CLI Entry Point
# ---------------------------------------------------------------------------
def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Architecture-Independent 7-Checkpoint (CP-0..CP-6) Offline Auditor"
    )
    parser.add_argument("run_dir", help="Path to run directory (live or dry-run)")
    parser.add_argument(
        "--reth-rpc",
        default="http://127.0.0.1:8545",
        help="Local Reth HTTP JSON-RPC URL (default: http://127.0.0.1:8545; concurrency=1)",
    )
    parser.add_argument(
        "--blocks",
        default=None,
        help="Optional inclusive block range '<start>..<end>' (inferred automatically if omitted)",
    )
    parser.add_argument(
        "--out-dir",
        default=None,
        help="Output directory for checkpoint_audit_report.{json,md} (default: <run_dir>/checkpoint-audit)",
    )
    parser.add_argument(
        "--with-cp6-botvm",
        action="store_true",
        help="Run CP-6 deployed BotVM v5 replay/verdict via local Reth debug_traceCallMany",
    )
    parser.add_argument(
        "--botvm-address",
        default=DEFAULT_BOTVM_ADDRESS,
        help=f"Deployed BotVM v5 contract address (default: {DEFAULT_BOTVM_ADDRESS})",
    )
    parser.add_argument(
        "--botvm-owner",
        default=DEFAULT_BOTVM_OWNER,
        help=f"Deployed BotVM v5 owner address (default: {DEFAULT_BOTVM_OWNER})",
    )
    parser.add_argument(
        "--max-cp6-cases",
        type=int,
        default=25,
        help="Maximum CP-6 BotVM replay cases to evaluate (default: 25)",
    )
    parser.add_argument(
        "--skip-storage-verify",
        action="store_true",
        help="Skip eth_getStorageAt maker landing verification",
    )
    args = parser.parse_args(argv)

    run_dir = os.path.abspath(args.run_dir)
    if not os.path.isdir(run_dir):
        print(f"ERROR: run_dir does not exist: {run_dir}", file=sys.stderr)
        return 1

    out_dir = os.path.abspath(args.out_dir) if args.out_dir else os.path.join(run_dir, "checkpoint-audit")
    os.makedirs(out_dir, exist_ok=True)

    t_start = time.time()
    if args.blocks:
        target_blocks = parse_blocks_arg(args.blocks)
        inferred_from = "cli:--blocks"
    else:
        target_blocks, inferred_from = infer_target_blocks(run_dir)
    block_filter = set(target_blocks) if target_blocks else None

    # 1. Read CP-1..CP-5 (primary checkpoints.jsonl OR graceful legacy fallback)
    cp_path = os.path.join(run_dir, "checkpoints.jsonl")
    if os.path.isfile(cp_path) and os.path.getsize(cp_path) > 0:
        cp_data = read_checkpoints_jsonl(cp_path, block_filter)
    else:
        cp_data = synthesize_legacy_checkpoints(run_dir, block_filter)

    # 2. Probe local Reth (concurrency = 1, 0 Alchemy CU)
    reth = SequentialRethClient(args.reth_rpc)
    reth.probe()

    # 3. Verify unlanded makers (eth_getStorageAt) & collect maker labels from state-stream-frames if present
    #    (First pass: extract frames & storage truth after CP-0 so we also have CP-0 block builders!)
    #    Run CP-0 first using pure on-chain protocol rules (100% independent of searcher internals!)
    cp0 = scan_cp0_ground_truth(reth, target_blocks)

    maker_verify = verify_unlanded_makers(
        run_dir,
        reth,
        target_blocks,
        cp_data["records"],
        cp0.get("blocks") or {},
        skip_storage_verify=args.skip_storage_verify,
    )

    # 4. Align CP-0 <-> CP-1..CP-5 and build 7-source funnel
    aligned = build_alignment_and_funnel(cp0, cp_data, maker_verify)

    # 5. Optional CP-6 BotVM v5 Verdict Evaluator
    if args.with_cp6_botvm:
        cp6 = run_cp6_botvm_verdicts(
            reth,
            args.botvm_address,
            args.botvm_owner,
            max(0, args.max_cp6_cases),
            cp0,
            cp_data,
            aligned,
            maker_verify,
        )
    else:
        cp6 = {
            "enabled": False,
            "available": False,
            "botvmAddress": args.botvm_address,
            "casesEvaluated": 0,
            "verdictCounts": {},
            "cases": [],
        }

    # 6. Collect structured audit warnings
    warnings: List[Dict[str, str]] = []
    if not cp0.get("available"):
        warnings.append(
            {
                "code": "CP0_UNAVAILABLE",
                "message": f"CP-0 on-chain ground truth unavailable: {cp0.get('reason')}",
            }
        )
    if aligned["packing0x16Stats"]["collapseDetected"]:
        warnings.append(
            {
                "code": "PACKED_0X16_COLLAPSE",
                "message": f"0 packed_0x16 waves across {aligned['packing0x16Stats']['totalWaves']} CP-4 waves",
            }
        )
    br = aligned["builderReceiptBreakdown"]
    if br.get("error", 0) > 0:
        for bname, bv in (br.get("byBuilder") or {}).items():
            if bv["error"] > 0:
                warnings.append(
                    {
                        "code": "BUILDER_RECEIPT_ERROR",
                        "message": f"builder={bname} errors={bv['error']}/{bv['total']} httpStatuses={bv['httpStatuses']} reasons={bv['errorReasons']}",
                    }
                )
    ss_all_rev = aligned["sevenSourceFunnel"]["state-stream"]["cp3AllRevSeatsSum"]
    if ss_all_rev > 1000:
        warnings.append(
            {
                "code": "HIGH_ALL_REV_SEATS",
                "message": f"state-stream cp3AllRevSeatsSum={ss_all_rev} (> 1000 stale-L0 revert storm threshold)",
            }
        )

    # Strip internal scratch keys from maker_verify before serialization
    maker_verify_clean = {
        k: v
        for k, v in maker_verify.items()
        if k not in ("discoveredPoolToMaker", "frameReceivedMs")
    }

    report: Dict[str, Any] = {
        "schema": "checkpoint-audit-report/v1",
        "generatedAtUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "runDir": run_dir,
        "outDir": out_dir,
        "readerMode": cp_data["readerMode"],
        "binaryGitSha": cp_data.get("binaryGitSha"),
        "schemaVersions": cp_data.get("schemaVersions"),
        "invalidCheckpointLines": cp_data.get("invalidLines", 0),
        "blockWindow": {
            "count": len(target_blocks),
            "start": min(target_blocks) if target_blocks else None,
            "end": max(target_blocks) if target_blocks else None,
            "inferredFrom": inferred_from,
        },
        "rethRpc": {
            "url": reth.rpc_url,
            "reachable": reth.reachable,
            "headBlock": reth.head_block,
            "probeError": reth.probe_error,
            "rpcCalls": reth.rpc_calls,
            "concurrency": 1,
        },
        "checkpointsTotal": aligned["checkpointsTotal"],
        "checkpointsByKind": aligned["checkpointsByKind"],
        "checkpointsBySource": aligned["checkpointsBySource"],
        "cp0GroundTruth": cp0,
        "sevenSourceFunnel": aligned["sevenSourceFunnel"],
        "makerSlotBreakdown": aligned["makerSlotBreakdown"],
        "packing0x16Stats": aligned["packing0x16Stats"],
        "unlandedMakerVerification": maker_verify_clean,
        "builderReceiptBreakdown": aligned["builderReceiptBreakdown"],
        "cp0AlignmentRows": aligned["cp0AlignmentRows"],
        "cp6BotvmVerdicts": cp6,
        "warnings": warnings,
        "totalElapsedSec": round(time.time() - t_start, 3),
    }

    json_out = os.path.join(out_dir, "checkpoint_audit_report.json")
    md_out = os.path.join(out_dir, "checkpoint_audit_report.md")
    with open(json_out, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2, sort_keys=False)
        fh.write("\n")
    with open(md_out, "w", encoding="utf-8") as fh:
        fh.write(render_markdown_report(report))

    print(
        f"[checkpoint-audit] mode={report['readerMode']} blocks={report['blockWindow']['start']}..={report['blockWindow']['end']} "
        f"({report['blockWindow']['count']}) | CP-0={cp0['uTotalCount']} "
        f"(victim={cp0['counts']['U_victim']}, propamm={cp0['counts']['U_propamm']}, pub={cp0['counts']['U_public_other']}) "
        f"| checkpoints={report['checkpointsTotal']} | CP-6={cp6.get('casesEvaluated', 0)} "
        f"| warnings={len(warnings)} | elapsed={report['totalElapsedSec']}s"
    )
    print(f"[checkpoint-audit] wrote: {json_out}")
    print(f"[checkpoint-audit] wrote: {md_out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
