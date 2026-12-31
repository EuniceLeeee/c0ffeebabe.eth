#!/usr/bin/env python3
"""
Architecture-Independent 7-Checkpoint (CP-0..CP-6) Offline Auditor.

Pure Python 3 standard library ONLY (reusing `scripts/reth_exporter.py` and
`scripts/competitor_classifier.py`), ZERO Alchemy CU, strictly sequential local
Reth JSON-RPC (concurrency = 1).

Rules (Cut-2 single-path architecture):
  - Reads ONLY new-format `<run_dir>/checkpoints.jsonl` (`cp-audit-v1`).
    If missing or empty, FAILS FAST (zero legacy log synthesis!).
  - Delegates CP-0 on-chain competitor scanning to
    `competitor_classifier.get_or_build_block_competitors(...)` with per-block
    disk caching (`competitor-block/v1`) so repeated audits never rescan blocks.
  - ZERO hardcoded maker pool list, ZERO hardcoded ETH/WBTC ref price fallbacks.
  - Exposes `evaluate_cp6_for_claimed_wins(...)` so `compare_runs.py` invokes the
    exact same deployed BotVM v5 witness engine without code duplication.

Usage:
  scripts/checkpoint-audit.py <run_dir> \\
    [--reth-rpc http://127.0.0.1:8545] \\
    [--competitor-cache <dir>] \\
    [--venues-root <dir>] \\
    [--release-dir <dir>] \\
    [--blocks <start>..<end>] \\
    [--out-dir <dir>] \\
    [--with-cp6-botvm] \\
    [--botvm-address 0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9] \\
    [--botvm-owner 0xb8578B6de173C8554FF0390dB5a7effA567DDA3c] \\
    [--max-cp6-cases 25]
"""

import argparse
import glob
import json
import math
import os
import re
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from typing import Any, Dict, FrozenSet, Iterable, List, Optional, Sequence, Set, Tuple

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import competitor_classifier  # noqa: E402
import reth_exporter  # noqa: E402

# ---------------------------------------------------------------------------
# Protocol-level Ethereum mainnet constants (zero hardcoded maker lists / prices)
# ---------------------------------------------------------------------------
ZERO_ADDR = "0x0000000000000000000000000000000000000000"

DEFAULT_BOTVM_ADDRESS = "0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9"
DEFAULT_BOTVM_OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c"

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
    "UNVERIFIED_NO_CALLDATA",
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
        if (
            s_clean in ("mev-share", "mevshare", "flashbots-mev-share")
            or "mev-share" in s_clean
            or "mevshare" in s_clean
        ):
            return "mev-share"
        if s_clean in ("mev-blocker", "mevblocker") or "mev-blocker" in s_clean or "mevblocker" in s_clean:
            return "mev-blocker"
        if s_clean in ("servo", "titan-servo", "servo-ofa") or "servo" in s_clean:
            return "servo"
        if (
            s_clean in ("public-mempool", "publicmempool", "mempool", "txpool", "simulated-call")
            or "mempool" in s_clean
        ):
            return "public-mempool"
        if s_clean in ("claim", "claims", "claim-scan") or "claim" in s_clean:
            return "claim"
        if s_clean in ("block-scan", "blockscan", "tob", "block-scan-tob") or "block-scan" in s_clean or "blockscan" in s_clean:
            return "block-scan"
        if s_clean in ("state-stream", "statestream", "propamm", "prop-amm") or any(
            tok in s_clean
            for tok in (
                "titan",
                "bombora",
                "beaver",
                "quasar",
                "eureka",
                "buildernet",
                "state-stream",
                "statestream",
                "public-atomic",
            )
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


def normalize_pool_id(raw: Any) -> Optional[str]:
    """
    Canonicalizes a pool identifier while strictly preserving `<pool_address>:<pool_id>`
    for singleton contracts (UniV4 PoolManager, Balancer V2 Vault, etc.) so two distinct
    pools on the same singleton NEVER collide.
    """
    if raw is None:
        return None
    s = str(raw).strip().lower()
    if not s:
        return None
    if ":" in s:
        addr, pid = s.split(":", 1)
        addr = addr.strip()
        pid = pid.strip()
        if not addr:
            return None
        return f"{addr}:{pid}" if pid else addr
    return s


def normalize_pool_set(pools: Iterable[Any]) -> FrozenSet[str]:
    out: Set[str] = set()
    for p in pools or ():
        norm = normalize_pool_id(p)
        if norm:
            out.add(norm)
    return frozenset(out)


def pools_match_arb(
    wave_pools: FrozenSet[str],
    arb_pools: FrozenSet[str],
    is_packed: bool = False,
) -> Optional[str]:
    """
    Order-independent canonical pool-set matcher that NEVER strips `:pool_id` on
    singleton pool managers (UniV4 / Balancer V2).

    Returns:
      - `"pool_set"` when `wave_pools == arb_pools` (exact order-independent match)
      - `"packed_pool_superset"` when `is_packed` and `len(arb_pools) >= 2` and
        `arb_pools.issubset(wave_pools)` (a packed `0x16` wave containing the full cycle)
      - `None` otherwise
    """
    if not wave_pools or not arb_pools:
        return None
    if wave_pools == arb_pools:
        return "pool_set"
    if is_packed and len(arb_pools) >= 2 and arb_pools.issubset(wave_pools):
        return "packed_pool_superset"
    return None


def classify_builder(miner: str, extra_hex: str = "0x") -> str:
    return competitor_classifier.classify_builder(miner, extra_hex)


def builder_matches_targets(block_builder: str, target_builders: Sequence[str]) -> bool:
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
            return True
    return False


def classify_builder_receipt(
    accepted: Optional[bool], http_status: Optional[int], error_raw: Optional[str]
) -> str:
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
# Reth RPC Helper (delegates strictly to `reth_exporter.LoopbackRethRpc`)
# ---------------------------------------------------------------------------
def create_reth_client(rpc_url: Optional[str]) -> Tuple[Optional[reth_exporter.LoopbackRethRpc], Dict[str, Any]]:
    raw = (rpc_url or "").strip()
    if not raw or raw.lower() in ("none", "off", "disabled"):
        return (
            None,
            {
                "url": raw or "none",
                "reachable": False,
                "headBlock": None,
                "probeError": "rpc_disabled",
                "rpcCalls": 0,
                "concurrency": 1,
            },
        )
    reth = reth_exporter.LoopbackRethRpc(rpc_url=raw)
    reth.probe()
    meta = {
        "url": reth.rpc_url,
        "reachable": bool(reth.reachable),
        "headBlock": reth.head_block,
        "probeError": reth.probe_error,
        "rpcCalls": int(reth.rpc_calls),
        "concurrency": 1,
    }
    return (reth, meta)


# ---------------------------------------------------------------------------
# Target Block Window Inference (strictly from `checkpoints.jsonl`)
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
    """
    Infers the inclusive target block range strictly from `<run_dir>/checkpoints.jsonl`.
    Raises FileNotFoundError / ValueError when `checkpoints.jsonl` is missing or empty.
    """
    cp_path = os.path.join(run_dir, "checkpoints.jsonl")
    if not os.path.isfile(cp_path):
        raise FileNotFoundError(
            f"Missing required checkpoints.jsonl in {run_dir} "
            "(legacy checkpoint synthesis has been removed; only cp-audit-v1 runs are supported)"
        )
    if os.path.getsize(cp_path) == 0:
        raise ValueError(f"Empty checkpoints.jsonl in {run_dir}")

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
            if not isinstance(obj, dict):
                continue
            bn = parse_int(get_field(obj, "block_number", "blockNumber", "targetBlock"))
            if bn is not None and bn > 0:
                blks.add(bn)
    if not blks:
        raise ValueError(f"No valid block numbers found in {cp_path}")
    return (list(range(min(blks), max(blks) + 1)), "checkpoints.jsonl")


# ---------------------------------------------------------------------------
# CP-0: Cached Per-Block Competitor Loader (`competitor_classifier`)
# ---------------------------------------------------------------------------
def _empty_cp0_result(
    reason: str,
    elapsed_sec: float,
    unmined: Optional[List[int]] = None,
    cache_dir: Optional[str] = None,
) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "available": False,
        "reason": reason,
        "cacheDir": cache_dir,
        "cacheHits": 0,
        "cacheMisses": 0,
        "blocksScanned": 0,
        "blocks": {},
        "blocksByBuilder": {},
        "totalTxs": 0,
        "succeededTxs": 0,
        "ethUsdRefPrice": None,
        "wbtcEthRefPrice": None,
        "uTotalCount": 0,
        "counts": {"U_victim": 0, "U_propamm": 0, "U_public_other": 0},
        "grossProfitWei": {"U_total": "0", "U_victim": "0", "U_propamm": "0", "U_public_other": "0"},
        "builderPayWei": {"U_total": "0", "U_victim": "0", "U_propamm": "0", "U_public_other": "0"},
        "arbs": [],
        "blockCompetitors": {},
        "elapsedSec": round(elapsed_sec, 3),
    }
    if unmined is not None:
        out["unminedBlocks"] = unmined
    return out


def _normalize_atomic_arb(raw_arb: Dict[str, Any], block_meta: Dict[str, Any]) -> Dict[str, Any]:
    bn = parse_int(get_field(raw_arb, "block_number", "blockNumber")) or int(
        block_meta.get("block_number", 0)
    )
    arb_kind = str(get_field(raw_arb, "arb_kind", "arbKind", default="U_public_other"))
    if arb_kind not in ("U_victim", "U_propamm", "U_public_other"):
        arb_kind = "U_public_other"

    canon_raw = get_field(raw_arb, "canonical_pools", "canonicalPools", default=[]) or []
    canon_pools = sorted(normalize_pool_set(canon_raw))
    propamm_pools = sorted(
        normalize_pool_set(get_field(raw_arb, "propamm_pools", "propammPools", default=[]) or [])
    )

    vhash = get_field(raw_arb, "victim_tx_hash", "victimTxHash")
    vhash_norm = str(vhash).lower() if vhash else None

    return {
        "blockNumber": bn,
        "blockTimestamp": parse_int(get_field(raw_arb, "block_timestamp", "blockTimestamp"))
        or int(block_meta.get("timestamp", 0)),
        "builder": str(get_field(raw_arb, "builder", default=block_meta.get("builder", "unknown"))),
        "txIndex": parse_int(get_field(raw_arb, "tx_index", "txIndex")) or 0,
        "txHash": str(get_field(raw_arb, "tx_hash", "txHash", default="")).lower(),
        "arbKind": arb_kind,
        "from": str(get_field(raw_arb, "eoa", "from", default="")).lower(),
        "to": str(get_field(raw_arb, "to", "bot", default="")).lower(),
        "bot": str(get_field(raw_arb, "bot", "to", default="")).lower(),
        "l1Bucket": get_field(raw_arb, "l1_bucket", "l1Bucket"),
        "paymentChannel": get_field(raw_arb, "payment_channel", "paymentChannel"),
        "callbackBucket": get_field(raw_arb, "callback_bucket", "callbackBucket"),
        "grossProfitWei": str(parse_int(get_field(raw_arb, "gross_profit_wei", "grossProfitWei")) or 0),
        "grossIsEstimated": bool(get_field(raw_arb, "gross_is_estimated", "grossIsEstimated", default=False)),
        "profitToken": get_field(raw_arb, "profit_token", "profitToken"),
        "gasUsed": parse_int(get_field(raw_arb, "gas_used", "gasUsed")) or 0,
        "baseGasCostWei": str(parse_int(get_field(raw_arb, "base_gas_cost_wei", "baseGasCostWei")) or 0),
        "priorityFeeWei": str(parse_int(get_field(raw_arb, "priority_fee_wei", "priorityFeeWei")) or 0),
        "coinbaseWei": str(parse_int(get_field(raw_arb, "coinbase_wei", "coinbaseWei")) or 0),
        "builderPayWei": str(parse_int(get_field(raw_arb, "builder_pay_wei", "builderPayWei")) or 0),
        "canonicalPools": canon_pools,
        "poolProtocols": get_field(raw_arb, "pool_protocols", "poolProtocols", default={}) or {},
        "hasPropamm": bool(get_field(raw_arb, "has_propamm", "hasPropamm", default=bool(propamm_pools))),
        "propammPools": propamm_pools,
        "victimTxHash": vhash_norm,
        "victimTxIndex": parse_int(get_field(raw_arb, "victim_tx_index", "victimTxIndex")),
        "victimGap": parse_int(get_field(raw_arb, "victim_gap", "victimGap")),
        "protocolGaps": get_field(raw_arb, "protocol_gaps", "protocolGaps", default=[]) or [],
    }


def load_cp0_from_competitor_cache(
    target_blocks: Sequence[int],
    cache_dir: Optional[str],
    reth: Optional[Any] = None,
    reth_rpc_url: Optional[str] = None,
    policy: Optional[Dict[str, Any]] = None,
    venues_root: Optional[str] = None,
    release_dir: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Loads CP-0 ground truth for `target_blocks` by delegating strictly to
    `competitor_classifier.get_or_build_block_competitors(...)`.

    - Cache hits (`<cache_dir>/block_<N>.json` matching `competitor-block/v1`)
      return immediately with 0 RPC calls (even when `reth is None`!).
    - When `reth is None` and `reth_rpc_url` is provided (and not disabled),
      lazily instantiates & probes `LoopbackRethRpc` ONLY on the first cache miss,
      guaranteeing strictly 0 RPC calls when all blocks hit cache!
    - Cache misses build via local Reth (fail-fast if receipts pruned or on-chain
      ref prices fail; ZERO hardcoded ETH/WBTC price fallbacks!).
    """
    t0 = time.time()
    blocks_sorted = sorted({int(b) for b in target_blocks if int(b) > 0})
    if not blocks_sorted:
        return _empty_cp0_result("no_target_blocks", time.time() - t0, cache_dir=cache_dir)

    lazy_reth = reth
    lazy_probed = reth is not None

    def _ensure_reth() -> Optional[Any]:
        nonlocal lazy_reth, lazy_probed
        if not lazy_probed:
            lazy_probed = True
            if reth_rpc_url is not None:
                lazy_reth, _ = create_reth_client(reth_rpc_url)
        return lazy_reth

    loaded_blocks: Dict[int, Dict[str, Any]] = {}
    unmined: List[int] = []
    missing_uncached: List[int] = []
    cache_hits = 0
    cache_misses = 0
    loaded_policy = policy

    for bn in blocks_sorted:
        cache_path = os.path.join(cache_dir, f"block_{bn}.json") if cache_dir else None
        has_cache_file = bool(cache_path and os.path.isfile(cache_path))

        if has_cache_file:
            try:
                res = competitor_classifier.get_or_build_block_competitors(
                    bn,
                    cache_dir,
                    reth=None,
                    policy=None,
                )
                loaded_blocks[bn] = res
                cache_hits += 1
                continue
            except RuntimeError:
                # Corrupt/outdated schema file: rebuild below if Reth is reachable
                active = _ensure_reth()
                if not (active is not None and getattr(active, "reachable", False)):
                    raise

        active_reth = _ensure_reth()
        reth_reachable = bool(active_reth is not None and getattr(active_reth, "reachable", False))
        reth_head = getattr(active_reth, "head_block", None) if active_reth is not None else None

        if not reth_reachable:
            missing_uncached.append(bn)
            continue

        if reth_head is not None and bn > reth_head:
            unmined.append(bn)
            continue

        if loaded_policy is None:
            loaded_policy = competitor_classifier.load_rust_coverage_policy(
                venues_root=venues_root,
                release_dir=release_dir,
            )

        res = competitor_classifier.get_or_build_block_competitors(
            bn,
            cache_dir,
            reth=active_reth,
            policy=loaded_policy,
        )
        loaded_blocks[bn] = res
        cache_misses += 1

    if not loaded_blocks:
        reth_head_final = getattr(lazy_reth, "head_block", None) if lazy_reth is not None else None
        reth_probe_err = (
            getattr(lazy_reth, "probe_error", "rpc_disabled") if lazy_reth is not None else "rpc_disabled"
        )
        if unmined and not missing_uncached:
            reason = f"blocks_above_reth_head:{min(unmined)}>{reth_head_final}"
        else:
            reason = f"reth_unreachable:{reth_probe_err}"
        return _empty_cp0_result(reason, time.time() - t0, unmined=unmined, cache_dir=cache_dir)

    blocks_meta: Dict[str, Any] = {}
    blocks_by_builder: Counter = Counter()
    total_txs = 0
    succ_txs = 0
    all_arbs: List[Dict[str, Any]] = []
    eth_usd: Optional[float] = None
    wbtc_eth: Optional[float] = None

    for bn in sorted(loaded_blocks.keys()):
        bdata = loaded_blocks[bn]
        bmeta_raw = bdata.get("block_meta") or {}
        ref_prices = bdata.get("ref_prices") or {}
        if eth_usd is None and ref_prices.get("eth_usd") is not None:
            eth_usd = float(ref_prices["eth_usd"])
        if wbtc_eth is None and ref_prices.get("wbtc_eth") is not None:
            wbtc_eth = float(ref_prices["wbtc_eth"])

        miner = str(bmeta_raw.get("miner") or ZERO_ADDR).lower()
        builder = str(bmeta_raw.get("builder") or classify_builder(miner, "0x"))
        base_fee = str(parse_int(bmeta_raw.get("base_fee_wei")) or 0)
        ts_sec = parse_int(bmeta_raw.get("timestamp")) or 0
        ts_ms = parse_int(bmeta_raw.get("timestamp_ms")) or (ts_sec * 1000)
        tx_count = parse_int(bmeta_raw.get("tx_count")) or 0
        s_txs = parse_int(bmeta_raw.get("succeeded_txs")) or 0

        blocks_by_builder[builder] += 1
        total_txs += tx_count
        succ_txs += s_txs
        blocks_meta[str(bn)] = {
            "blockNumber": bn,
            "hash": bmeta_raw.get("block_hash"),
            "miner": miner,
            "builder": builder,
            "baseFeePerGasWei": base_fee,
            "timestamp": ts_sec,
            "timestampMs": ts_ms,
            "txCount": tx_count,
            "succeededTxs": s_txs,
        }

        for raw_arb in bdata.get("atomic_arbs") or []:
            all_arbs.append(_normalize_atomic_arb(raw_arb, bmeta_raw))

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

    scannable_bns = sorted(loaded_blocks.keys())
    return {
        "available": True,
        "reason": None,
        "schemaVersion": competitor_classifier.SCHEMA_VERSION,
        "cacheDir": cache_dir,
        "cacheHits": cache_hits,
        "cacheMisses": cache_misses,
        "blocksScanned": len(scannable_bns),
        "unminedBlocks": unmined,
        "missingUncachedBlocks": missing_uncached,
        "blockRange": {"start": min(scannable_bns), "end": max(scannable_bns)},
        "blocks": blocks_meta,
        "blocksByBuilder": dict(blocks_by_builder.most_common()),
        "totalTxs": total_txs,
        "succeededTxs": succ_txs,
        "ethUsdRefPrice": eth_usd,
        "wbtcEthRefPrice": wbtc_eth,
        "uTotalCount": len(all_arbs),
        "counts": counts,
        "grossProfitWei": {k: str(v) for k, v in gross_sums.items()},
        "builderPayWei": {k: str(v) for k, v in pay_sums.items()},
        "arbs": all_arbs,
        "blockCompetitors": loaded_blocks,
        "_rethClient": lazy_reth,
        "elapsedSec": round(time.time() - t0, 3),
    }


# ---------------------------------------------------------------------------
# CP-1..CP-5 Strict Reader (ONLY `checkpoints.jsonl` — zero legacy fallback!)
# ---------------------------------------------------------------------------
def read_checkpoints_jsonl(cp_path: str, block_filter: Optional[Set[int]] = None) -> Dict[str, Any]:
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

            canon_pools_raw = get_field(raw, "canonical_pools", "canonicalPools", default=[])
            if not isinstance(canon_pools_raw, list):
                canon_pools_raw = []
            canon_pools = [p for p in (normalize_pool_id(x) for x in canon_pools_raw) if p]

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
                "chunk_count": parse_int(get_field(raw, "chunk_count", "chunkCount")),
                "scale_down_bps": parse_int(get_field(raw, "scale_down_bps", "scaleDownBps")),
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


def load_checkpoints_strict(run_dir: str, block_filter: Optional[Set[int]] = None) -> Dict[str, Any]:
    """
    Strictly loads `<run_dir>/checkpoints.jsonl`. Fails fast with FileNotFoundError /
    ValueError if the file is missing, empty, or contains 0 valid checkpoint records.
    """
    if not os.path.isdir(run_dir):
        raise FileNotFoundError(f"Run directory does not exist: {run_dir}")
    cp_path = os.path.join(run_dir, "checkpoints.jsonl")
    if not os.path.isfile(cp_path):
        raise FileNotFoundError(
            f"Missing required checkpoints.jsonl in {run_dir} "
            "(legacy checkpoint synthesis has been removed; only cp-audit-v1 runs are supported)"
        )
    if os.path.getsize(cp_path) == 0:
        raise ValueError(f"Empty checkpoints.jsonl in {run_dir}")
    cp_data = read_checkpoints_jsonl(cp_path, block_filter=block_filter)
    if not cp_data["records"]:
        raise ValueError(
            f"No valid checkpoint records found in {cp_path} "
            f"(invalid_lines={cp_data['invalidLines']}, block_filter_size={len(block_filter) if block_filter else 0})"
        )
    return cp_data


# ---------------------------------------------------------------------------
# Unlanded-Maker Verification via `eth_getStorageAt`
# ---------------------------------------------------------------------------
def verify_unlanded_makers(
    run_dir: str,
    reth: Optional[Any],
    target_blocks: Sequence[int],
    records: List[Dict[str, Any]],
    cp0_blocks: Dict[str, Any],
    skip_storage_verify: bool = False,
) -> Dict[str, Any]:
    """
    Verifies on-chain PropAMM maker quote landing truth via sequential `eth_getStorageAt`
    comparing block `B-1` vs `B` for streamed `(block, contract, slot)` pairs when
    `state-stream-frames*.jsonl` output logs are present.
    """
    t0 = time.time()
    frame_files = sorted(glob.glob(os.path.join(run_dir, "state-stream-frames*.jsonl")))
    block_set = set(target_blocks)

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

    reth_reachable = bool(reth is not None and getattr(reth, "reachable", False))
    reth_head = getattr(reth, "head_block", None) if reth is not None else None

    unique_queries: List[Tuple[int, str, str]] = sorted(
        {
            (bn, al, sl)
            for bn, mdict in slots_by_block.items()
            for _m, pairs in mdict.items()
            for al, sl in pairs
            if reth_head is None or bn <= reth_head
        }
    )

    storage_checked = False
    maker_landed_by_block: Dict[int, Dict[str, Dict[str, Any]]] = {}
    maker_totals: Dict[str, Dict[str, int]] = defaultdict(
        lambda: {"blocksStreamed": 0, "blocksLanded": 0, "blocksUnlanded": 0, "exactSlotMatches": 0}
    )

    if unique_queries and reth_reachable and not skip_storage_verify:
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
                lbl = (
                    "TARGET_BUILDER_FRAME_HAS_LANDED_MAKER"
                    if any_landed
                    else "TARGET_BUILDER_NO_LANDED_MAKER"
                )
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

    # Propagate CP-1 victim_tx_hash onto matching (block_number, source, stream_name, seq, maker_slot)
    # CP-2..CP-5 records when omitted on downstream records.
    victim_by_eval_key: Dict[Tuple[int, str, str, int, str], str] = {}
    for r in records:
        if r.get("victim_tx_hash") and r.get("seq") is not None:
            ekey = (
                r.get("block_number") or 0,
                r["source"],
                r["stream_name"],
                r["seq"],
                r.get("maker_slot") or "slot0",
            )
            victim_by_eval_key[ekey] = r["victim_tx_hash"]

    for r in records:
        if not r.get("victim_tx_hash") and r.get("seq") is not None:
            ekey = (
                r.get("block_number") or 0,
                r["source"],
                r["stream_name"],
                r["seq"],
                r.get("maker_slot") or "slot0",
            )
            if ekey in victim_by_eval_key:
                r["victim_tx_hash"] = victim_by_eval_key[ekey]

        if r.get("slot_offset_ms") is None:
            bn = r.get("block_number") or 0
            bmeta = cp0_blocks.get(str(bn))
            ts_ms = r.get("ts_ms")
            if ts_ms is None and r.get("seq") is not None:
                ts_ms = frame_received_ms.get((bn, r["seq"]))
            if bmeta and ts_ms is not None:
                r["slot_offset_ms"] = ts_ms - bmeta["timestampMs"]

    # Detect chronological overwrites on the same (block_number, replacement_uuid)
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

    # Propagate CP-4 canonical_pools / economics onto CP-5 records sharing the exact eval key
    cp4_by_eval_key: Dict[Tuple[int, str, str, Optional[int], str], Dict[str, Any]] = {}
    for r in records:
        if r.get("checkpoint") == "CP-4":
            ekey = (
                r.get("block_number") or 0,
                r["source"],
                r["stream_name"],
                r.get("seq"),
                r.get("maker_slot") or "slot0",
            )
            cp4_by_eval_key[ekey] = r

    for r in records:
        if r.get("checkpoint") == "CP-5":
            ekey = (
                r.get("block_number") or 0,
                r["source"],
                r["stream_name"],
                r.get("seq"),
                r.get("maker_slot") or "slot0",
            )
            cp4_ref = cp4_by_eval_key.get(ekey)
            if cp4_ref:
                if not r.get("canonical_pools") and cp4_ref.get("canonical_pools"):
                    r["canonical_pools"] = list(cp4_ref["canonical_pools"])
                for fld in (
                    "sim_gross_wei",
                    "sim_gas_used",
                    "sim_base_gas_wei",
                    "sim_coinbase_bid_wei",
                    "sim_net_wei",
                    "winner_kind",
                    "packed_cycles",
                    "packed_makers",
                    "calldata_hex",
                    "arb_tx_hash",
                ):
                    if r.get(fld) is None and cp4_ref.get(fld) is not None:
                        r[fld] = cp4_ref[fld]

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

    # Align every CP-0 on-chain arb to CP-1..CP-5 (strict canonical pool-set + victim_tx_hash)
    cp0_alignment_rows: List[Dict[str, Any]] = []
    for arb in cp0.get("arbs") or []:
        bn = arb["blockNumber"]
        arb_kind = arb["arbKind"]
        vhash = arb.get("victimTxHash")
        arb_pools = normalize_pool_set(arb.get("canonicalPools") or [])
        tx_hash = arb["txHash"]

        if arb_kind == "U_victim":
            primary_src = "public-mempool"
        elif arb_kind == "U_propamm":
            primary_src = "state-stream"
        else:
            primary_src = "block-scan"

        matched_cp1: List[Dict[str, Any]] = []
        if arb_kind == "U_victim":
            if vhash and vhash in cp1_by_txhash:
                matched_cp1 = [r for r in cp1_by_txhash[vhash] if (r.get("block_number") or bn) == bn]
                if not matched_cp1:
                    matched_cp1 = list(cp1_by_txhash[vhash])
                primary_src = matched_cp1[0]["source"]
        elif arb_kind == "U_propamm":
            matched_cp1 = cp1_by_block_src.get((bn, "state-stream")) or []
        else:
            matched_cp1 = cp1_by_block_src.get((bn, "block-scan")) or []

        seen_flag = bool(matched_cp1) and any(r.get("seen") is not False for r in matched_cp1)

        cp2_block = cp_by_block_src_kind.get((bn, primary_src, "CP-2")) or []
        cp3_block = cp_by_block_src_kind.get((bn, primary_src, "CP-3")) or []
        cp4_block = cp4_by_block.get(bn, [])
        cp5_block = cp5_by_block.get(bn, [])

        def matches_arb(rec: Dict[str, Any]) -> bool:
            if rec.get("arb_tx_hash") and rec["arb_tx_hash"] == tx_hash:
                return True
            rec_vhash = rec.get("victim_tx_hash")
            if vhash and rec_vhash:
                return rec_vhash == vhash
            if arb_kind == "U_victim" and vhash and rec_vhash is None:
                # Victim arb only matches non-victim record if exact canonical pool set matches
                pass
            rec_pools = normalize_pool_set(rec.get("canonical_pools") or [])
            wk = str(rec.get("winner_kind") or "").lower()
            pc = rec.get("packed_cycles")
            is_packed = (pc is not None and pc >= 2) or ("packed" in wk or "0x16" in wk)
            return pools_match_arb(rec_pools, arb_pools, is_packed=is_packed) is not None

        matched_cp4 = [r for r in cp4_block if matches_arb(r)]
        matched_cp5 = [r for r in cp5_block if matches_arb(r)]

        if vhash:
            matched_cp2 = [r for r in cp2_block if r.get("victim_tx_hash") == vhash]
            matched_cp3 = [r for r in cp3_block if r.get("victim_tx_hash") == vhash]
        else:
            matched_cp2 = cp2_block
            matched_cp3 = cp3_block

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
                "propammPools": arb.get("propammPools") or [],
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
                        "simGrossWei": (
                            str(best_wave["sim_gross_wei"])
                            if best_wave.get("sim_gross_wei") is not None
                            else None
                        ),
                        "simCoinbaseBidWei": (
                            str(best_wave["sim_coinbase_bid_wei"])
                            if best_wave.get("sim_coinbase_bid_wei") is not None
                            else None
                        ),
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
        "checkpointsBySource": {s: sum(by_source_kind.get(s, {}).values()) for s in ALL_SOURCES},
        "sevenSourceFunnel": funnel,
        "makerSlotBreakdown": maker_slot_breakdown,
        "packing0x16Stats": packing_0x16_stats,
        "builderReceiptBreakdown": builder_receipt_breakdown,
        "cp0AlignmentRows": cp0_alignment_rows,
    }


# ---------------------------------------------------------------------------
# CP-6: Real-Reth Deployed BotVM v5 Verdict Evaluator (Shared Engine)
# ---------------------------------------------------------------------------
def replay_botvm_calldata_on_reth(
    reth: Any,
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


def _evaluate_cp6_candidates(
    reth: Optional[Any],
    botvm_address: str,
    botvm_owner: str,
    max_cases: Optional[int],
    blocks_meta: Dict[str, Any],
    candidates: Sequence[Dict[str, Any]],
    maker_by_blk: Optional[Dict[str, Any]] = None,
    funnel: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Core deployed BotVM v5 CP-6 witness evaluator shared by both
    `checkpoint-audit.py` and `compare_runs.py` (zero code duplication).
    """
    t0 = time.time()
    limit = len(candidates) if max_cases is None else max(0, int(max_cases))
    if not candidates or limit == 0:
        return {
            "enabled": True,
            "available": bool(reth is not None and getattr(reth, "reachable", False)),
            "botvmAddress": botvm_address,
            "botvmOwner": botvm_owner,
            "botvmCodePresent": False,
            "botvmCodeBytes": 0,
            "maxCases": limit,
            "casesEvaluated": 0,
            "verdictCounts": {},
            "cases": [],
            "elapsedSec": round(time.time() - t0, 3),
        }

    if reth is None or not getattr(reth, "reachable", False):
        probe_err = getattr(reth, "probe_error", "rpc_disabled") if reth is not None else "rpc_disabled"
        return {
            "enabled": True,
            "available": False,
            "reason": f"reth_unreachable:{probe_err}",
            "botvmAddress": botvm_address,
            "botvmOwner": botvm_owner,
            "botvmCodePresent": False,
            "botvmCodeBytes": 0,
            "maxCases": limit,
            "casesEvaluated": 0,
            "verdictCounts": {},
            "cases": [],
            "elapsedSec": round(time.time() - t0, 3),
        }

    botvm_code_present = False
    botvm_code_bytes = 0
    try:
        sample_bn = (
            max(int(k) for k in blocks_meta.keys())
            if blocks_meta
            else (getattr(reth, "head_block", None) or candidates[0]["blockNumber"])
        )
        code = reth.call("eth_getCode", [botvm_address, hex(sample_bn)]).get("result") or "0x"
        botvm_code_bytes = max(0, (len(code) - 2) // 2) if code.startswith("0x") else 0
        botvm_code_present = botvm_code_bytes > 0
    except Exception:
        pass

    evaluated_cases: List[Dict[str, Any]] = []
    verdict_counts: Counter = Counter()
    maker_by_blk = maker_by_blk or {}

    for cand in candidates[:limit]:
        bn = int(cand["blockNumber"])
        bmeta = blocks_meta.get(str(bn)) or {}
        base_fee = parse_int(get_field(bmeta, "baseFeePerGasWei", "base_fee_wei")) or 0
        miner = str(bmeta.get("miner") or ZERO_ADDR).lower()
        block_builder = cand.get("blockBuilder") or bmeta.get("builder") or "unknown"
        wave = cand["wave"]
        src = wave.get("source") or "state-stream"
        target_builders = wave.get("targetBuilders") or (["titan-eu"] if src == "state-stream" else [])
        slot_offset_ms = wave.get("slotOffsetMs")
        overwritten_by = wave.get("overwrittenBy")
        sim_bid_wei = parse_int(wave.get("simCoinbaseBidWei")) or 0
        sim_gas = parse_int(wave.get("simGasUsed")) or 0
        winner_pay_wei = int(cand.get("winnerPayWei") or 0)
        winner_gas = int(cand.get("winnerGasUsed") or 0)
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
                cand.get("txIndex"),
                calldata_hex,
                base_fee,
                miner,
            )
        else:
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
                        {"blockNumber": hex(bn), "transactionIndex": cand.get("txIndex", 0)},
                        {"tracer": "callTracer"},
                    ],
                    timeout=30.0,
                )
                probe_ok = "result" in probe_res and bool(probe_res["result"])
                trace_result = {
                    "stateContextVerified": probe_ok,
                    "botvmAddress": botvm_address,
                    "note": "No raw BotVM calldata persisted in checkpoint record; verified Reth state context + builder/timing/bid economics",
                }
            except Exception as exc:
                trace_result = {"stateContextVerified": False, "error": str(exc)}

        verdict: str
        reason: str
        actual_paid_wei = sim_bid_wei
        actual_gas = sim_gas

        if cand.get("landedOurs"):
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
            elif trace_result.get("accountingParityOk") is not True:
                verdict = "LOST_REVERT"
                reason = (
                    f"prestate_miner_parity_failed "
                    f"(parity={trace_result.get('accountingParityOk')}, "
                    f"miner_delta={trace_result.get('minerBalanceDeltaWei')}, "
                    f"paid={actual_paid_wei})"
                )
            elif winner_pay_wei > 0 and actual_paid_wei <= winner_pay_wei:
                gap = winner_pay_wei - actual_paid_wei
                gas_diff_wei = max(0, actual_gas - winner_gas) * base_fee
                if winner_gas > 0 and actual_gas > winner_gas and gas_diff_wei >= gap:
                    verdict = "LOST_GAS"
                    reason = (
                        f"gas_overhead_delta={actual_gas - winner_gas} "
                        f"({fmt_me(gas_diff_wei)}) >= pay_gap={fmt_me(gap)}"
                    )
                else:
                    verdict = "LOST_OUTBID"
                    reason = f"paid={fmt_me(actual_paid_wei)} <= winner={fmt_me(winner_pay_wei)}"
            else:
                verdict = "WOULD_LAND"
                reason = f"paid={fmt_me(actual_paid_wei)} > winner={fmt_me(winner_pay_wei)}"
        else:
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
                reason = (
                    f"eth_getStorageAt confirmed 0 changed slots on block {bn} "
                    f"for makers={target_makers or 'block_stream'}"
                )
            elif winner_pay_wei > 0 and sim_bid_wei > 0:
                if sim_bid_wei > winner_pay_wei:
                    verdict = "UNVERIFIED_NO_CALLDATA"
                    reason = (
                        f"no calldata_hex persisted; fail-closed refusing offline sim_bid "
                        f"WOULD_LAND (sim_bid={fmt_me(sim_bid_wei)} > winner={fmt_me(winner_pay_wei)})"
                    )
                else:
                    gap = winner_pay_wei - sim_bid_wei
                    gas_diff_wei = max(0, sim_gas - winner_gas) * base_fee
                    if winner_gas > 0 and sim_gas > winner_gas and gas_diff_wei >= gap:
                        verdict = "LOST_GAS"
                        reason = (
                            f"sim_gas={sim_gas} vs winner_gas={winner_gas} "
                            f"(delta={fmt_me(gas_diff_wei)} >= gap={fmt_me(gap)})"
                        )
                    else:
                        verdict = "LOST_OUTBID"
                        reason = f"sim_bid={fmt_me(sim_bid_wei)} <= winner={fmt_me(winner_pay_wei)}"
            elif sim_bid_wei > 0:
                verdict = "UNVERIFIED_NO_CALLDATA"
                reason = (
                    f"no calldata_hex persisted; fail-closed refusing offline sim_bid "
                    f"WOULD_LAND (sim_bid={fmt_me(sim_bid_wei)} on matched builder={block_builder})"
                )
            else:
                verdict = "LOST_REVERT"
                reason = "no_positive_bid_or_reverted"

        verdict_counts[verdict] += 1
        if funnel and src in funnel:
            funnel[src]["cp6Evaluated"] += 1
            funnel[src]["cp6Verdicts"][verdict] = funnel[src]["cp6Verdicts"].get(verdict, 0) + 1

        evaluated_cases.append(
            {
                "caseSource": cand.get("caseSource", "claimed_win"),
                "blockNumber": bn,
                "txIndex": cand.get("txIndex", 0),
                "arbKind": cand.get("arbKind", "unknown"),
                "source": src,
                "streamName": wave.get("streamName"),
                "seq": wave.get("seq"),
                "makerSlot": wave.get("makerSlot"),
                "blockBuilder": block_builder,
                "targetBuilders": target_builders,
                "winnerTxHash": cand.get("winnerTxHash"),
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
        "maxCases": limit,
        "casesEvaluated": len(evaluated_cases),
        "verdictCounts": dict(verdict_counts.most_common()),
        "cases": evaluated_cases,
        "elapsedSec": round(time.time() - t0, 3),
    }


def evaluate_cp6_for_claimed_wins(
    reth: Optional[Any],
    claimed_win_cases: Sequence[Dict[str, Any]],
    blocks_meta: Dict[str, Any],
    botvm_address: str = DEFAULT_BOTVM_ADDRESS,
    botvm_owner: str = DEFAULT_BOTVM_OWNER,
    max_cases: Optional[int] = None,
    maker_by_blk: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Public selective CP-6 BotVM v5 witness entry point for `compare_runs.py`.
    Evaluates ONLY the caller-supplied claimed-win cases (blocks where our run
    claims to beat the on-chain competitor's `builder_pay_wei`), reusing the
    exact same BotVM v5 `debug_traceCallMany` engine as `checkpoint-audit.py`.
    """
    return _evaluate_cp6_candidates(
        reth=reth,
        botvm_address=botvm_address,
        botvm_owner=botvm_owner,
        max_cases=max_cases,
        blocks_meta=blocks_meta,
        candidates=claimed_win_cases,
        maker_by_blk=maker_by_blk,
        funnel=None,
    )


def run_cp6_botvm_verdicts(
    reth: Optional[Any],
    botvm_address: str,
    botvm_owner: str,
    max_cases: int,
    cp0: Dict[str, Any],
    cp_data: Dict[str, Any],
    aligned: Dict[str, Any],
    maker_verify: Dict[str, Any],
) -> Dict[str, Any]:
    cp0_blocks = cp0.get("blocks") or {}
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
                "makers": [],
                "landedOurs": row["landedOurs"],
                "wave": bw,
            }
        )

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
                    "simCoinbaseBidWei": (
                        str(w["sim_coinbase_bid_wei"])
                        if w.get("sim_coinbase_bid_wei") is not None
                        else None
                    ),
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

    return _evaluate_cp6_candidates(
        reth=reth,
        botvm_address=botvm_address,
        botvm_owner=botvm_owner,
        max_cases=max_cases,
        blocks_meta=cp0_blocks,
        candidates=candidates,
        maker_by_blk=maker_verify.get("byBlock") or {},
        funnel=aligned.get("sevenSourceFunnel") or {},
    )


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
    lines.append(
        f"- **Reader Mode**: `{report['readerMode']}` "
        f"(`checkpointsTotal={report['checkpointsTotal']}`, `binaryGitSha={report.get('binaryGitSha') or 'unknown'}`)"
    )
    lines.append(
        f"- **Target Blocks**: `{report['blockWindow']['start']}..={report['blockWindow']['end']}` "
        f"(`{report['blockWindow']['count']}` blocks, inferred via `{report['blockWindow']['inferredFrom']}`)"
    )
    lines.append(
        f"- **Local Reth RPC**: `{report['rethRpc']['url']}` "
        f"(`reachable={report['rethRpc']['reachable']}`, `headBlock={report['rethRpc']['headBlock']}`, "
        f"`rpcCalls={report['rethRpc']['rpcCalls']}`, `concurrency=1`, `0` Alchemy CU)"
    )
    if cp0.get("cacheDir"):
        lines.append(
            f"- **Competitor Cache**: `{cp0['cacheDir']}` "
            f"(`hits={cp0.get('cacheHits', 0)}`, `misses={cp0.get('cacheMisses', 0)}`)"
        )
    lines.append("")

    # Section 1: CP-0 Ground Truth
    lines.append("## 1. `CP-0` On-Chain Ground Truth (`U_total = U_victim ⊔ U_propamm ⊔ U_public_other`)")
    lines.append("")
    if cp0.get("available"):
        c = cp0["counts"]
        g = cp0["grossProfitWei"]
        p = cp0["builderPayWei"]
        lines.append(
            f"- **Blocks Scanned**: `{cp0['blocksScanned']}` | **Txs**: `{cp0['totalTxs']}` "
            f"(`{cp0['succeededTxs']}` succeeded) | **Ref Spot**: `ETH=${cp0['ethUsdRefPrice']}`, "
            f"`WBTC={cp0['wbtcEthRefPrice']} ETH`"
        )
        bstr = ", ".join(f"{k}={v}" for k, v in (cp0.get("blocksByBuilder") or {}).items())
        lines.append(f"- **Builders**: {bstr or 'none'}")
        lines.append("")
        lines.append("| Partition | Count | Gross Profit | Builder Pay |")
        lines.append("|---|---:|---:|---:|")
        for part in ("U_victim", "U_propamm", "U_public_other"):
            lines.append(f"| `{part}` | {c[part]} | {fmt_me(int(g[part]))} | {fmt_me(int(p[part]))} |")
        lines.append(
            f"| **`U_total`** | **{cp0['uTotalCount']}** | **{fmt_me(int(g['U_total']))}** "
            f"| **{fmt_me(int(p['U_total']))}** |"
        )
    else:
        lines.append(f"- *Unavailable*: `{cp0.get('reason')}`")
    lines.append("")

    # Section 2: 7-Source CP-0..CP-6 Funnel
    lines.append("## 2. Unified 7-Source Funnel (`CP-0 -> CP-1 -> CP-2 -> CP-3 -> CP-4 -> CP-5 -> CP-6`)")
    lines.append("")
    lines.append(
        "| Source | CP-0 Arbs | CP-1 Seen | CP-2 Quoted | CP-3 Enum / Seated (allRev) "
        "| CP-4 Sized (`0x16`) | CP-5 Sub (No-Ov) | CP-5 Rcpt (Acc/Rej/Err) | CP-6 Verdicts |"
    )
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
        lines.append(
            "| Maker Slot | Waves | Blocks | Single | `packed_0x16` | `0x16` % "
            "| `0x16` Net Share | Sim Gross | Sim Bid |"
        )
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
            f"- **Total**: `receipts={br['totalReceipts']}`, `accepted={br['accepted']}` "
            f"(`{fmt_pct(br['acceptRatePct'])}`), `rejected={br['rejected']}`, `error={br['error']}`"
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
            f"`codeBytes={cp6.get('botvmCodeBytes', 0)}`) | **Cases Evaluated**: "
            f"`{cp6.get('casesEvaluated', 0)}/{cp6.get('maxCases', 0)}`"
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
    parser.add_argument("run_dir", help="Path to run directory (must contain checkpoints.jsonl)")
    parser.add_argument(
        "--reth-rpc",
        default=reth_exporter.DEFAULT_RETH_RPC,
        help=f"Local loopback Reth HTTP JSON-RPC URL or 'none' (default: {reth_exporter.DEFAULT_RETH_RPC})",
    )
    parser.add_argument(
        "--competitor-cache",
        default=None,
        help="Shared per-block competitor cache dir (default: <out_dir>/competitor-cache)",
    )
    parser.add_argument(
        "--venues-root",
        default=None,
        help="Optional venues/selector-native root for Rust coverage policy",
    )
    parser.add_argument(
        "--release-dir",
        default=None,
        help="Optional release dir for Rust coverage policy",
    )
    parser.add_argument(
        "--blocks",
        default=None,
        help="Optional inclusive block range '<start>..<end>' (inferred from checkpoints.jsonl if omitted)",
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

    t_start = time.time()

    # 1. Strictly load CP-1..CP-5 from `checkpoints.jsonl` (FAIL FAST if absent or empty!)
    try:
        if args.blocks:
            target_blocks = parse_blocks_arg(args.blocks)
            inferred_from = "cli:--blocks"
        else:
            target_blocks, inferred_from = infer_target_blocks(run_dir)
        block_filter = set(target_blocks) if target_blocks else None
        cp_data = load_checkpoints_strict(run_dir, block_filter=block_filter)
    except (FileNotFoundError, ValueError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    out_dir = os.path.abspath(args.out_dir) if args.out_dir else os.path.join(run_dir, "checkpoint-audit")
    os.makedirs(out_dir, exist_ok=True)
    cache_dir = (
        os.path.abspath(args.competitor_cache)
        if args.competitor_cache
        else os.path.join(out_dir, "competitor-cache")
    )

    # 2. Load CP-0 ground truth via cached competitor_classifier (0 RPC on full cache hit!)
    #    Only probe Reth lazily if there is a cache miss, storage verify needs it, or --with-cp6-botvm.
    try:
        cp0 = load_cp0_from_competitor_cache(
            target_blocks=target_blocks,
            cache_dir=cache_dir,
            reth=None,
            reth_rpc_url=args.reth_rpc,
            venues_root=args.venues_root,
            release_dir=args.release_dir,
        )
    except ValueError as exc:
        print(f"ERROR: invalid --reth-rpc: {exc}", file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"ERROR: CP-0 competitor classification failed: {exc}", file=sys.stderr)
        return 1

    reth = cp0.pop("_rethClient", None)
    needs_reth_later = args.with_cp6_botvm or (
        not args.skip_storage_verify
        and bool(glob.glob(os.path.join(run_dir, "state-stream-frames*.jsonl")))
    )
    if reth is None and needs_reth_later:
        try:
            reth, reth_meta = create_reth_client(args.reth_rpc)
        except ValueError as exc:
            print(f"ERROR: invalid --reth-rpc: {exc}", file=sys.stderr)
            return 1
    elif reth is not None:
        reth_meta = {
            "url": reth.rpc_url,
            "reachable": bool(reth.reachable),
            "headBlock": reth.head_block,
            "probeError": reth.probe_error,
            "rpcCalls": int(reth.rpc_calls),
            "concurrency": 1,
        }
    else:
        reth_meta = {
            "url": args.reth_rpc,
            "reachable": False,
            "headBlock": None,
            "probeError": None if cp0.get("available") else "rpc_not_probed",
            "rpcCalls": 0,
            "concurrency": 1,
        }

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
                        "message": (
                            f"builder={bname} errors={bv['error']}/{bv['total']} "
                            f"httpStatuses={bv['httpStatuses']} reasons={bv['errorReasons']}"
                        ),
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

    if reth is not None:
        reth_meta["rpcCalls"] = int(reth.rpc_calls)

    # Strip internal scratch keys before serialization
    maker_verify_clean = {k: v for k, v in maker_verify.items() if k != "frameReceivedMs"}
    cp0_clean = {k: v for k, v in cp0.items() if k != "blockCompetitors"}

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
        "rethRpc": reth_meta,
        "checkpointsTotal": aligned["checkpointsTotal"],
        "checkpointsByKind": aligned["checkpointsByKind"],
        "checkpointsBySource": aligned["checkpointsBySource"],
        "cp0GroundTruth": cp0_clean,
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
