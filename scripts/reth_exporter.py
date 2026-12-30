#!/usr/bin/env python3
"""
Unified Local-Reth Block Exporter (ethereum-parquet-trace-store/v1).

Single source of truth for BOTH:
  1. Per-run competitor classification (`export_block`, `fetch_ref_prices_onchain`)
  2. Daily GCS Parquet trace archive (`write_parquet_segment`, `export-blocks`, `sync-parquet`)

Hard invariants:
  - Pure Python 3 standard library + `/usr/local/bin/duckdb` CLI (0 pip dependencies).
  - ZERO Alchemy CU, ZERO BigQuery.
  - Loopback-only Reth JSON-RPC enforced fail-closed (`127.0.0.1` / `localhost` / `::1`).
  - Fail-fast on missing/pruned receipts, missing traces, or failed/invalid on-chain
    UniV3 `slot0()` reference prices (ZERO hardcoded price fallbacks).
"""

from __future__ import annotations

import argparse
from decimal import Decimal, localcontext
from datetime import datetime, timezone
import hashlib
import http.client
import ipaddress
import json
import math
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple, Union
import urllib.error
import urllib.parse
import urllib.request

# ---------------------------------------------------------------------------
# Public constants
# ---------------------------------------------------------------------------
DEFAULT_RETH_RPC = "http://127.0.0.1:8545"
DEFAULT_PARQUET_STORE_URI = "gs://contract_yoyo_use4/mev-parquet-store/eth-mainnet-raw"
DEFAULT_DUCKDB_BIN = "/usr/local/bin/duckdb"
RETH_RETAINED_WINDOW_BLOCKS = 10064
DEFAULT_HEAD_OFFSET = 64
DEFAULT_ROWS_PER_SHARD = 25000

PARQUET_STORE_FORMAT = "ethereum-parquet-trace-store/v1"

# Mainnet UniV3 reference pools for on-chain spot pricing (fail-fast; no fallbacks)
UNIV3_WETH_USDC_500 = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640"   # token0=USDC (6), token1=WETH (18)
UNIV3_WBTC_WETH_3000 = "0xcbcdf9626bc03e24f779434178a73a0b4bad62ed"  # token0=WBTC (8), token1=WETH (18)
UNIV3_SLOT0_SELECTOR = "0x3850c7bd"

TRACES_DUCKDB_TYPE = (
    "STRUCT("
    "trace_address VARCHAR, "
    "trace_type VARCHAR, "
    "call_type VARCHAR, "
    "status BIGINT, "
    "from_address VARCHAR, "
    "to_address VARCHAR, "
    '"input" VARCHAR, '
    "output VARCHAR, "
    '"value" VARCHAR, '
    "subtraces BIGINT"
    ")[]"
)

LOGS_DUCKDB_TYPE = (
    "STRUCT("
    "log_index BIGINT, "
    "log_address VARCHAR, "
    "topics VARCHAR[], "
    '"data" VARCHAR'
    ")[]"
)

PARQUET_DUCKDB_SCHEMA: Tuple[Tuple[str, str], ...] = (
    ("tx_hash", "VARCHAR"),
    ("block_hash", "VARCHAR"),
    ("block_number", "BIGINT"),
    ("transaction_index", "BIGINT"),
    ("receipt_status", "BIGINT"),
    ("from_address", "VARCHAR"),
    ("to_address", "VARCHAR"),
    ("input", "VARCHAR"),
    ("value", "VARCHAR"),
    ("trace_rows_present", "BOOLEAN"),
    ("traces", TRACES_DUCKDB_TYPE),
    ("logs", LOGS_DUCKDB_TYPE),
)

PARQUET_COLUMNS: Tuple[str, ...] = tuple(col for col, _ in PARQUET_DUCKDB_SCHEMA)

PARQUET_SCHEMA_SHA256 = hashlib.sha256(
    json.dumps(PARQUET_DUCKDB_SCHEMA, separators=(",", ":")).encode("utf-8")
).hexdigest()

RECEIPTS_PF_DUCKDB_SCHEMA: Tuple[Tuple[str, str], ...] = (
    ("block_number", "BIGINT"),
    ("transaction_index", "BIGINT"),
    ("tx_hash", "VARCHAR"),
    ("block_hash", "VARCHAR"),
    ("miner", "VARCHAR"),
    ("base_fee_wei", "VARCHAR"),
    ("gas_used", "BIGINT"),
    ("effective_gas_price_wei", "VARCHAR"),
    ("base_gas_cost_wei", "VARCHAR"),
    ("priority_fee_wei", "VARCHAR"),
)


# ---------------------------------------------------------------------------
# Exceptions & Low-Level Normalization Helpers
# ---------------------------------------------------------------------------
class RethRpcError(RuntimeError):
    """Raised when local Reth JSON-RPC fails or returns an RPC error / missing data."""


def assert_loopback_rpc_url(rpc_url: str) -> str:
    """Validate that rpc_url points strictly to a loopback HTTP(S) endpoint."""
    url = (rpc_url or "").strip()
    if not url:
        raise ValueError("Empty Reth RPC URL is forbidden (loopback-only fail-closed)")
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(
            f"Unsupported Reth RPC scheme {parsed.scheme!r} in {url!r}; only http/https loopback allowed"
        )
    if parsed.username is not None or parsed.password is not None:
        raise ValueError(f"Credentials in Reth RPC URL are forbidden: {url!r}")
    host = parsed.hostname
    if not host:
        raise ValueError(f"Missing hostname in Reth RPC URL: {url!r}")
    if host.lower() == "localhost":
        return url
    try:
        ip = ipaddress.ip_address(host)
    except ValueError as exc:
        raise ValueError(
            f"Non-loopback Reth RPC host {host!r} in {url!r} is forbidden (loopback-only fail-closed)"
        ) from exc
    if not ip.is_loopback:
        raise ValueError(
            f"Non-loopback Reth RPC IP {host!r} in {url!r} is forbidden (loopback-only fail-closed)"
        )
    return url


def _parse_hex_int(raw: Any, field: str = "value") -> int:
    if isinstance(raw, bool) or raw is None:
        raise RuntimeError(f"Expected integer/hex for {field}, got {raw!r}")
    if isinstance(raw, int):
        return raw
    s = str(raw).strip()
    if not s:
        raise RuntimeError(f"Empty string for {field}")
    try:
        if s.startswith(("0x", "0X")):
            return int(s, 16)
        return int(s, 10)
    except ValueError as exc:
        raise RuntimeError(f"Invalid integer/hex for {field}: {raw!r}") from exc


def _hex_or_int_to_dec_str(raw: Any) -> str:
    if raw is None or raw == "" or raw == "0x":
        return "0"
    return str(_parse_hex_int(raw, field="value"))


def _norm_addr(raw: Any) -> Optional[str]:
    if raw is None:
        return None
    s = str(raw).strip().lower()
    if not s:
        return None
    if not s.startswith("0x"):
        s = "0x" + s
    return s


def _norm_hash(raw: Any, field: str = "hash") -> str:
    if raw is None:
        raise RuntimeError(f"Missing {field}")
    s = str(raw).strip().lower()
    if not s.startswith("0x") or len(s) != 66:
        raise RuntimeError(f"Invalid 32-byte hex for {field}: {raw!r}")
    return s


def _norm_hex(raw: Any, default: Optional[str] = "0x") -> Optional[str]:
    if raw is None:
        return default
    s = str(raw).strip().lower()
    if not s:
        return default
    if not s.startswith("0x"):
        s = "0x" + s
    return s


def _unix_to_utc_micro_iso(ts_sec: int) -> str:
    dt = datetime.fromtimestamp(int(ts_sec), tz=timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _now_utc_micro_iso() -> str:
    return datetime.now(tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _format_block_tag(block_tag: Union[int, str]) -> str:
    if isinstance(block_tag, int) and not isinstance(block_tag, bool):
        if block_tag < 0:
            raise ValueError(f"Negative block number: {block_tag}")
        return hex(block_tag)
    return str(block_tag)


def _trace_address_sort_key(trace_address: str) -> Tuple[int, ...]:
    if not trace_address:
        return ()
    return tuple(int(part) for part in trace_address.split(","))


def _sql_quote_str(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


# ---------------------------------------------------------------------------
# Loopback-Enforced Sequential Local Reth JSON-RPC Client
# ---------------------------------------------------------------------------
class LoopbackRethRpc:
    """
    Sequential, loopback-enforced local Reth HTTP JSON-RPC client.

    Supports retries on transient loopback transport errors (never retries
    deterministic JSON-RPC application errors).
    """

    def __init__(
        self,
        rpc_url: str = DEFAULT_RETH_RPC,
        timeout: float = 60.0,
        max_retries: int = 3,
        retry_backoff_sec: float = 0.25,
    ) -> None:
        self.rpc_url = assert_loopback_rpc_url(rpc_url)
        self.timeout = float(timeout)
        self.max_retries = max(1, int(max_retries))
        self.retry_backoff_sec = float(retry_backoff_sec)
        self.rpc_calls = 0
        self._req_id = 0
        self.reachable: bool = False
        self.head_block: Optional[int] = None
        self.probe_error: Optional[str] = None

    def call(
        self,
        method: str,
        params: Sequence[Any],
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        self._req_id += 1
        self.rpc_calls += 1
        req_timeout = self.timeout if timeout is None else float(timeout)
        payload = json.dumps(
            {
                "jsonrpc": "2.0",
                "id": self._req_id,
                "method": method,
                "params": list(params),
            }
        ).encode("utf-8")

        last_exc: Optional[BaseException] = None
        for attempt in range(self.max_retries):
            req = urllib.request.Request(
                self.rpc_url,
                data=payload,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=req_timeout) as resp:
                    raw = resp.read().decode("utf-8", errors="replace")
                data = json.loads(raw)
                if not isinstance(data, dict):
                    raise RethRpcError(f"Non-object JSON-RPC response for {method}: {raw[:200]!r}")
                return data
            except urllib.error.HTTPError as exc:
                last_exc = exc
                if exc.code not in (429, 500, 502, 503, 504) or attempt + 1 >= self.max_retries:
                    body = ""
                    try:
                        body = exc.read().decode("utf-8", errors="replace")[:300]
                    except Exception:
                        pass
                    finally:
                        try:
                            exc.close()
                        except Exception:
                            pass
                    raise RethRpcError(
                        f"HTTP {exc.code} calling {method} on {self.rpc_url}: {body or exc}"
                    ) from exc
                try:
                    exc.close()
                except Exception:
                    pass
            except (
                urllib.error.URLError,
                TimeoutError,
                socket.timeout,
                ConnectionResetError,
                BrokenPipeError,
                http.client.HTTPException,
                OSError,
            ) as exc:
                last_exc = exc
                if attempt + 1 >= self.max_retries:
                    raise RethRpcError(
                        f"Transport error calling {method} on {self.rpc_url} after {self.max_retries} attempts: {exc}"
                    ) from exc
            except json.JSONDecodeError as exc:
                raise RethRpcError(f"Malformed JSON response for {method}: {exc}") from exc

            time.sleep(self.retry_backoff_sec * (2 ** attempt))

        raise RethRpcError(f"Failed calling {method} on {self.rpc_url}: {last_exc}")

    def call_result(
        self,
        method: str,
        params: Sequence[Any],
        timeout: Optional[float] = None,
    ) -> Any:
        resp = self.call(method, params, timeout=timeout)
        if resp.get("error") is not None:
            raise RethRpcError(f"JSON-RPC error in {method}: {resp['error']}")
        if "result" not in resp:
            raise RethRpcError(f"JSON-RPC response for {method} missing 'result'")
        return resp["result"]

    def probe(self) -> bool:
        try:
            resp = self.call("eth_blockNumber", [], timeout=min(self.timeout, 5.0))
            if resp.get("error") is not None:
                self.reachable = False
                self.probe_error = str(resp["error"])
                return False
            hex_num = resp.get("result")
            if isinstance(hex_num, str) and hex_num.startswith(("0x", "0X")):
                self.head_block = int(hex_num, 16)
                self.reachable = True
                self.probe_error = None
                return True
            self.reachable = False
            self.probe_error = f"invalid_eth_blockNumber:{hex_num!r}"
            return False
        except Exception as exc:
            self.reachable = False
            self.probe_error = str(exc)
            return False

    def eth_block_number(self) -> int:
        res = self.call_result("eth_blockNumber", [])
        if not isinstance(res, str) or not res.startswith(("0x", "0X")):
            raise RethRpcError(f"Invalid eth_blockNumber result: {res!r}")
        bn = int(res, 16)
        self.head_block = bn
        self.reachable = True
        self.probe_error = None
        return bn

    def eth_get_block_by_number(self, block_number: int, full_txs: bool = True) -> Dict[str, Any]:
        res = self.call_result("eth_getBlockByNumber", [_format_block_tag(block_number), bool(full_txs)])
        if not isinstance(res, dict):
            raise RethRpcError(f"Block {block_number} unavailable from Reth (result={res!r})")
        return res

    def eth_get_block_receipts(self, block_number: int) -> List[Dict[str, Any]]:
        res = self.call_result("eth_getBlockReceipts", [_format_block_tag(block_number)])
        if not isinstance(res, list):
            raise RethRpcError(
                f"Receipts unavailable or pruned for block {block_number} (result={res!r})"
            )
        return res

    def trace_block(self, block_number: int) -> Tuple[str, List[Dict[str, Any]]]:
        tag = _format_block_tag(block_number)
        trace_timeout = max(self.timeout, 90.0)
        resp1 = self.call("trace_block", [tag], timeout=trace_timeout)
        if resp1.get("error") is None and isinstance(resp1.get("result"), list):
            return ("trace_block", resp1["result"])

        err1 = resp1.get("error") if resp1.get("error") is not None else f"non-list result={resp1.get('result')!r}"
        resp2 = self.call(
            "debug_traceBlockByNumber",
            [tag, {"tracer": "callTracer"}],
            timeout=trace_timeout,
        )
        if resp2.get("error") is None and isinstance(resp2.get("result"), list):
            return ("callTracer", resp2["result"])

        err2 = resp2.get("error") if resp2.get("error") is not None else f"non-list result={resp2.get('result')!r}"
        raise RethRpcError(
            f"Both trace_block and debug_traceBlockByNumber(callTracer) failed for block {block_number}: "
            f"trace_block={err1}; callTracer={err2}"
        )

    def eth_call(
        self,
        tx_obj: Dict[str, Any],
        block_tag: Union[int, str] = "latest",
        timeout: Optional[float] = None,
    ) -> str:
        res = self.call_result("eth_call", [tx_obj, _format_block_tag(block_tag)], timeout=timeout)
        if not isinstance(res, str) or not res.startswith(("0x", "0X")):
            raise RethRpcError(f"Invalid eth_call hex result: {res!r}")
        return res

    def eth_get_storage_at(
        self,
        address: str,
        slot: Union[int, str],
        block_tag: Union[int, str] = "latest",
    ) -> str:
        slot_str = hex(slot) if isinstance(slot, int) and not isinstance(slot, bool) else str(slot)
        res = self.call_result("eth_getStorageAt", [address, slot_str, _format_block_tag(block_tag)])
        if not isinstance(res, str) or not res.startswith(("0x", "0X")):
            raise RethRpcError(f"Invalid eth_getStorageAt result: {res!r}")
        return res

    def eth_get_code(
        self,
        address: str,
        block_tag: Union[int, str] = "latest",
    ) -> str:
        res = self.call_result("eth_getCode", [address, _format_block_tag(block_tag)])
        if not isinstance(res, str) or not res.startswith(("0x", "0X")):
            raise RethRpcError(f"Invalid eth_getCode result: {res!r}")
        return res

    def debug_trace_call_many(
        self,
        bundles: List[Dict[str, Any]],
        state_context: Dict[str, Any],
        tracer_config: Optional[Dict[str, Any]] = None,
        timeout: Optional[float] = None,
    ) -> Any:
        params: List[Any] = [bundles, state_context]
        if tracer_config is not None:
            params.append(tracer_config)
        return self.call_result("debug_traceCallMany", params, timeout=timeout)


# ---------------------------------------------------------------------------
# On-Chain Reference Prices (UniV3 slot0(), FAIL FAST — ZERO hardcoded fallbacks!)
# ---------------------------------------------------------------------------
def _parse_univ3_slot0_sqrt_price_x96(raw_hex: Any, pool_label: str, block_number: int) -> int:
    if not isinstance(raw_hex, str) or not raw_hex.startswith(("0x", "0X")) or len(raw_hex) < 66:
        raise RuntimeError(
            f"Invalid UniV3 slot0() hex response for {pool_label} at block {block_number}: {raw_hex!r}"
        )
    word0 = raw_hex[2:66]
    try:
        sqrt_price_x96 = int(word0, 16)
    except ValueError as exc:
        raise RuntimeError(
            f"Non-hex UniV3 slot0() sqrtPriceX96 for {pool_label} at block {block_number}: {raw_hex!r}"
        ) from exc
    if sqrt_price_x96 <= 0:
        raise RuntimeError(
            f"Non-positive UniV3 slot0() sqrtPriceX96={sqrt_price_x96} for {pool_label} at block {block_number}"
        )
    return sqrt_price_x96


def fetch_ref_prices_onchain(reth: LoopbackRethRpc, block_number: int) -> Dict[str, float]:
    """
    Fetch spot ETH/USD and WBTC/ETH reference prices directly from on-chain
    UniV3 `slot0()` at `block_number`.

    FAILS FAST with RuntimeError on any RPC error, invalid hex, or non-positive/non-finite price.
    NEVER falls back to hardcoded prices.
    """
    try:
        raw_usdc_weth = reth.eth_call(
            {"to": UNIV3_WETH_USDC_500, "data": UNIV3_SLOT0_SELECTOR},
            block_number,
            timeout=15.0,
        )
    except Exception as exc:
        raise RuntimeError(
            f"On-chain eth_usd slot0() RPC failed on {UNIV3_WETH_USDC_500} at block {block_number}: {exc}"
        ) from exc

    sqrt_p_usdc_weth = _parse_univ3_slot0_sqrt_price_x96(
        raw_usdc_weth, "USDC/WETH(500bp)", block_number
    )

    try:
        raw_wbtc_weth = reth.eth_call(
            {"to": UNIV3_WBTC_WETH_3000, "data": UNIV3_SLOT0_SELECTOR},
            block_number,
            timeout=15.0,
        )
    except Exception as exc:
        raise RuntimeError(
            f"On-chain wbtc_eth slot0() RPC failed on {UNIV3_WBTC_WETH_3000} at block {block_number}: {exc}"
        ) from exc

    sqrt_p_wbtc_weth = _parse_univ3_slot0_sqrt_price_x96(
        raw_wbtc_weth, "WBTC/WETH(3000bp)", block_number
    )

    with localcontext() as ctx:
        ctx.prec = 60
        q96 = Decimal(1 << 96)
        # Pool 0x88e6...5640: token0 = USDC (6 dec), token1 = WETH (18 dec)
        # p_t1_per_t0 = (sqrtPriceX96 / 2^96)^2 = raw_WETH / raw_USDC = (WETH / USDC) * 10^12
        # => USDC per WETH = (1 / p_t1_per_t0) * 10^12
        p_weth_per_usdc_raw = (Decimal(sqrt_p_usdc_weth) / q96) ** 2
        if p_weth_per_usdc_raw <= 0:
            raise RuntimeError(
                f"Computed non-positive USDC/WETH ratio at block {block_number}"
            )
        eth_usd_dec = (Decimal(1) / p_weth_per_usdc_raw) * Decimal("1e12")

        # Pool 0xcbcd...62ed: token0 = WBTC (8 dec), token1 = WETH (18 dec)
        # p_t1_per_t0 = (sqrtPriceX96 / 2^96)^2 = raw_WETH / raw_WBTC = (WETH / WBTC) * 10^10
        # => WETH per WBTC = p_t1_per_t0 / 10^10
        p_weth_per_wbtc_raw = (Decimal(sqrt_p_wbtc_weth) / q96) ** 2
        wbtc_eth_dec = p_weth_per_wbtc_raw / Decimal("1e10")

        eth_usd = round(float(eth_usd_dec), 4)
        wbtc_eth = round(float(wbtc_eth_dec), 6)

    if not math.isfinite(eth_usd) or eth_usd <= 0.0:
        raise RuntimeError(f"Invalid on-chain eth_usd={eth_usd!r} at block {block_number}")
    if not math.isfinite(wbtc_eth) or wbtc_eth <= 0.0:
        raise RuntimeError(f"Invalid on-chain wbtc_eth={wbtc_eth!r} at block {block_number}")

    return {"eth_usd": eth_usd, "wbtc_eth": wbtc_eth}


# ---------------------------------------------------------------------------
# Trace Normalization & Block Export Primitive
# ---------------------------------------------------------------------------
def _normalize_parity_trace(trace: Dict[str, Any]) -> Dict[str, Any]:
    raw_type = str(trace.get("type") or "call").strip().lower()
    action = trace.get("action") if isinstance(trace.get("action"), dict) else {}
    result = trace.get("result") if isinstance(trace.get("result"), dict) else None
    has_error = bool(trace.get("error"))
    status = 0 if has_error else 1

    raw_addr_path = trace.get("traceAddress") or []
    trace_address = ",".join(str(int(x)) for x in raw_addr_path)
    subtraces = int(trace.get("subtraces", 0))

    if raw_type == "suicide":
        trace_type = "suicide"
        call_type: Optional[str] = None
        from_address = _norm_addr(action.get("address")) or ""
        to_address = _norm_addr(action.get("refundAddress"))
        inp: Optional[str] = None
        out: Optional[str] = None
        val = _hex_or_int_to_dec_str(action.get("balance", "0x0"))
    elif raw_type in ("create", "create2"):
        trace_type = "create"
        call_type = None
        from_address = _norm_addr(action.get("from")) or ""
        to_address = _norm_addr(result.get("address")) if result else None
        inp = _norm_hex(action.get("init"), default="0x")
        out = _norm_hex(result.get("code"), default=None) if result else None
        val = _hex_or_int_to_dec_str(action.get("value", "0x0"))
    else:
        trace_type = "call"
        call_type = str(action.get("callType") or "call").strip().lower()
        from_address = _norm_addr(action.get("from")) or ""
        to_address = _norm_addr(action.get("to"))
        inp = _norm_hex(action.get("input"), default="0x")
        out = _norm_hex(result.get("output"), default=None) if result else None
        val = _hex_or_int_to_dec_str(action.get("value", "0x0"))

    return {
        "trace_address": trace_address,
        "trace_type": trace_type,
        "call_type": call_type,
        "status": status,
        "from_address": from_address,
        "to_address": to_address,
        "input": inp,
        "output": out,
        "value": val,
        "subtraces": subtraces,
    }


def _flatten_call_tracer_node(
    node: Dict[str, Any],
    path: List[int],
    out_list: List[Dict[str, Any]],
) -> None:
    if not isinstance(node, dict):
        return
    raw_type = str(node.get("type") or "CALL").strip().upper()
    children = node.get("calls") if isinstance(node.get("calls"), list) else []
    has_error = bool(node.get("error"))
    status = 0 if has_error else 1
    trace_address = ",".join(str(i) for i in path)

    if raw_type in ("SELFDESTRUCT", "SUICIDE"):
        trace_type = "suicide"
        call_type: Optional[str] = None
        from_address = _norm_addr(node.get("from")) or ""
        to_address = _norm_addr(node.get("to"))
        inp: Optional[str] = None
        out: Optional[str] = None
    elif raw_type in ("CREATE", "CREATE2"):
        trace_type = "create"
        call_type = None
        from_address = _norm_addr(node.get("from")) or ""
        to_address = _norm_addr(node.get("to")) if status == 1 else None
        inp = _norm_hex(node.get("input"), default="0x")
        out = _norm_hex(node.get("output"), default=None) if status == 1 else None
    else:
        trace_type = "call"
        call_type = raw_type.lower()
        from_address = _norm_addr(node.get("from")) or ""
        to_address = _norm_addr(node.get("to"))
        inp = _norm_hex(node.get("input"), default="0x")
        out = _norm_hex(node.get("output"), default=None)

    val = _hex_or_int_to_dec_str(node.get("value", "0x0"))
    out_list.append(
        {
            "trace_address": trace_address,
            "trace_type": trace_type,
            "call_type": call_type,
            "status": status,
            "from_address": from_address,
            "to_address": to_address,
            "input": inp,
            "output": out,
            "value": val,
            "subtraces": len(children),
        }
    )
    for idx, child in enumerate(children):
        _flatten_call_tracer_node(child, path + [idx], out_list)


def _validate_tx_trace_tree(traces: List[Dict[str, Any]], tx_hash: str, block_number: int) -> None:
    if not traces:
        raise RuntimeError(f"Missing traces for tx {tx_hash} in block {block_number}")
    seen: Dict[str, int] = {}
    child_counts: Dict[str, int] = {}
    for tr in traces:
        ta = tr["trace_address"]
        if ta in seen:
            raise RuntimeError(
                f"Duplicate trace_address {ta!r} for tx {tx_hash} in block {block_number}"
            )
        seen[ta] = int(tr["subtraces"])
    if "" not in seen:
        raise RuntimeError(f"Missing root trace ('') for tx {tx_hash} in block {block_number}")
    for ta in seen:
        if ta == "":
            continue
        pos = ta.rfind(",")
        parent = "" if pos < 0 else ta[:pos]
        if parent not in seen:
            raise RuntimeError(
                f"Orphan trace {ta!r} (missing parent {parent!r}) for tx {tx_hash} in block {block_number}"
            )
        child_counts[parent] = child_counts.get(parent, 0) + 1
    for ta, declared_subs in seen.items():
        actual_subs = child_counts.get(ta, 0)
        if declared_subs != actual_subs:
            raise RuntimeError(
                f"Trace subtraces mismatch at {ta!r} for tx {tx_hash} in block {block_number}: "
                f"declared={declared_subs} actual={actual_subs}"
            )


def _normalize_logs(raw_logs: Any) -> List[Dict[str, Any]]:
    logs: List[Dict[str, Any]] = []
    for lg in raw_logs or []:
        if not isinstance(lg, dict):
            continue
        log_idx = _parse_hex_int(lg.get("logIndex"), field="logIndex")
        log_addr = _norm_addr(lg.get("address"))
        if not log_addr:
            raise RuntimeError(f"Log missing address: {lg!r}")
        topics = [_norm_hex(tp, default="0x") or "0x" for tp in (lg.get("topics") or [])]
        data = _norm_hex(lg.get("data"), default="0x") or "0x"
        logs.append(
            {
                "log_index": log_idx,
                "log_address": log_addr,
                "topics": topics,
                "data": data,
            }
        )
    logs.sort(key=lambda item: item["log_index"])
    return logs


def export_block(reth: LoopbackRethRpc, block_number: int) -> Dict[str, Any]:
    """
    Fetch and normalize a single canonical Ethereum block from local Reth.

    Produces:
      {
        "block_meta": {block_number, block_hash, parent_hash, miner, extra_data,
                       timestamp, timestamp_iso, base_fee_wei, gas_used, gas_limit,
                       tx_count, succeeded_txs, trace_source},
        "rows": [ ... normalized per-tx dicts matching ethereum-parquet-trace-store/v1
                      PLUS receipt economics (gas_used, effective_gas_price_wei,
                      base_gas_cost_wei, priority_fee_wei, miner, base_fee_wei,
                      contract_address) ... ]
      }

    Fails fast with RuntimeError if receipts or traces are missing/pruned/mismatched.
    """
    block = reth.eth_get_block_by_number(block_number, full_txs=True)
    bn = _parse_hex_int(block.get("number"), field="block.number")
    if bn != block_number:
        raise RuntimeError(f"Requested block {block_number} but Reth returned block {bn}")

    block_hash = _norm_hash(block.get("hash"), field="block.hash")
    parent_hash = _norm_hash(block.get("parentHash"), field="block.parentHash")
    miner = _norm_addr(block.get("miner"))
    if not miner:
        raise RuntimeError(f"Block {block_number} missing miner address")
    extra_data = _norm_hex(block.get("extraData"), default="0x") or "0x"
    timestamp = _parse_hex_int(block.get("timestamp"), field="block.timestamp")
    timestamp_iso = _unix_to_utc_micro_iso(timestamp)
    base_fee_wei = _parse_hex_int(block.get("baseFeePerGas") or "0x0", field="block.baseFeePerGas")
    block_gas_used = _parse_hex_int(block.get("gasUsed") or "0x0", field="block.gasUsed")
    block_gas_limit = _parse_hex_int(block.get("gasLimit") or "0x0", field="block.gasLimit")

    raw_txs = block.get("transactions")
    if not isinstance(raw_txs, list):
        raise RuntimeError(f"Block {block_number} transactions field is not a list")
    tx_count = len(raw_txs)

    # 1. Receipts (FAIL FAST if missing or pruned)
    raw_receipts = reth.eth_get_block_receipts(block_number)
    if len(raw_receipts) != tx_count:
        raise RuntimeError(
            f"Missing/pruned receipts for block {block_number}: "
            f"block has {tx_count} txs but eth_getBlockReceipts returned {len(raw_receipts)}"
        )

    receipt_by_hash: Dict[str, Dict[str, Any]] = {}
    for r in raw_receipts:
        if not isinstance(r, dict):
            raise RuntimeError(f"Malformed receipt entry in block {block_number}: {r!r}")
        th = _norm_hash(r.get("transactionHash"), field="receipt.transactionHash")
        r_bh = _norm_hash(r.get("blockHash"), field="receipt.blockHash")
        if r_bh != block_hash:
            raise RuntimeError(
                f"Receipt blockHash mismatch in block {block_number} for tx {th}: "
                f"expected {block_hash}, got {r_bh}"
            )
        receipt_by_hash[th] = r

    # 2. Traces (`trace_block` with `debug_traceBlockByNumber(callTracer)` fallback)
    trace_source, raw_traces = reth.trace_block(block_number)
    traces_by_hash: Dict[str, List[Dict[str, Any]]] = {}

    if trace_source == "trace_block":
        for tr in raw_traces:
            if not isinstance(tr, dict):
                continue
            th_raw = tr.get("transactionHash")
            if th_raw is None:
                # Filter out block-level reward traces with no transactionHash
                if str(tr.get("type") or "").lower() == "reward":
                    continue
                continue
            th = _norm_hash(th_raw, field="trace.transactionHash")
            traces_by_hash.setdefault(th, []).append(_normalize_parity_trace(tr))
        for th in traces_by_hash:
            traces_by_hash[th].sort(key=lambda item: _trace_address_sort_key(item["trace_address"]))
    elif trace_source == "callTracer":
        if len(raw_traces) != tx_count:
            raise RuntimeError(
                f"callTracer count mismatch for block {block_number}: "
                f"block has {tx_count} txs, callTracer returned {len(raw_traces)}"
            )
        for idx, item in enumerate(raw_traces):
            if not isinstance(item, dict):
                raise RuntimeError(
                    f"Malformed callTracer entry at idx {idx} in block {block_number}: {item!r}"
                )
            th_raw = item.get("txHash")
            if th_raw is None:
                tx_obj = raw_txs[idx]
                th_raw = tx_obj.get("hash") if isinstance(tx_obj, dict) else tx_obj
            th = _norm_hash(th_raw, field="callTracer.txHash")
            root_node = item["result"] if isinstance(item.get("result"), dict) else item
            flat: List[Dict[str, Any]] = []
            _flatten_call_tracer_node(root_node, [], flat)
            traces_by_hash[th] = flat
    else:
        raise RuntimeError(f"Unsupported trace_source {trace_source!r} for block {block_number}")

    # 3. Assemble normalized per-tx rows
    rows: List[Dict[str, Any]] = []
    for idx, tx in enumerate(raw_txs):
        if not isinstance(tx, dict):
            raise RuntimeError(
                f"Expected full tx object at idx {idx} in block {block_number}, got {tx!r}"
            )
        tx_hash = _norm_hash(tx.get("hash"), field="tx.hash")
        tx_index = _parse_hex_int(tx.get("transactionIndex", idx), field="tx.transactionIndex")
        receipt = receipt_by_hash.get(tx_hash)
        if receipt is None:
            raise RuntimeError(f"Missing receipt for tx {tx_hash} in block {block_number}")

        receipt_status_raw = receipt.get("status")
        if receipt_status_raw is None:
            raise RuntimeError(
                f"Receipt missing status field for tx {tx_hash} in block {block_number}"
            )
        receipt_status = _parse_hex_int(receipt_status_raw, field="receipt.status")
        if receipt_status not in (0, 1):
            raise RuntimeError(
                f"Unexpected receipt.status={receipt_status} for tx {tx_hash} in block {block_number}"
            )

        from_address = _norm_addr(tx.get("from"))
        if not from_address:
            raise RuntimeError(f"Missing from address for tx {tx_hash} in block {block_number}")
        to_address = _norm_addr(tx.get("to"))
        tx_input = _norm_hex(tx.get("input"), default="0x") or "0x"
        tx_value = _hex_or_int_to_dec_str(tx.get("value", "0x0"))

        tx_traces = traces_by_hash.get(tx_hash)
        if not tx_traces:
            raise RuntimeError(
                f"Missing traces for tx {tx_hash} (index {tx_index}) in block {block_number}"
            )
        _validate_tx_trace_tree(tx_traces, tx_hash, block_number)

        tx_logs = _normalize_logs(receipt.get("logs"))

        tx_gas_used = _parse_hex_int(receipt.get("gasUsed"), field="receipt.gasUsed")
        eff_gas_price_raw = receipt.get("effectiveGasPrice")
        if eff_gas_price_raw is None:
            eff_gas_price_raw = tx.get("gasPrice") or "0x0"
        effective_gas_price_wei = _parse_hex_int(
            eff_gas_price_raw, field="receipt.effectiveGasPrice"
        )
        base_gas_cost_wei = tx_gas_used * base_fee_wei
        priority_fee_wei = max(0, effective_gas_price_wei - base_fee_wei) * tx_gas_used
        contract_address = _norm_addr(receipt.get("contractAddress"))

        rows.append(
            {
                # Exact ethereum-parquet-trace-store/v1 12 columns
                "tx_hash": tx_hash,
                "block_hash": block_hash,
                "block_number": bn,
                "transaction_index": tx_index,
                "receipt_status": receipt_status,
                "from_address": from_address,
                "to_address": to_address,
                "input": tx_input,
                "value": tx_value,
                "trace_rows_present": True,
                "traces": tx_traces,
                "logs": tx_logs,
                # Receipt economics for competitor_classifier.py & companion parquet
                "gas_used": tx_gas_used,
                "effective_gas_price_wei": effective_gas_price_wei,
                "base_gas_cost_wei": base_gas_cost_wei,
                "priority_fee_wei": priority_fee_wei,
                "miner": miner,
                "base_fee_wei": base_fee_wei,
                "contract_address": contract_address,
            }
        )

    rows.sort(key=lambda r: r["transaction_index"])
    for expected_idx, r in enumerate(rows):
        if r["transaction_index"] != expected_idx:
            raise RuntimeError(
                f"Non-contiguous transaction_index in block {block_number}: "
                f"expected {expected_idx}, got {r['transaction_index']}"
            )

    succeeded_txs = sum(1 for r in rows if r["receipt_status"] == 1)
    block_meta: Dict[str, Any] = {
        "block_number": bn,
        "block_hash": block_hash,
        "parent_hash": parent_hash,
        "miner": miner,
        "extra_data": extra_data,
        "timestamp": timestamp,
        "timestamp_iso": timestamp_iso,
        "base_fee_wei": base_fee_wei,
        "gas_used": block_gas_used,
        "gas_limit": block_gas_limit,
        "tx_count": tx_count,
        "succeeded_txs": succeeded_txs,
        "trace_source": trace_source,
    }
    return {"block_meta": block_meta, "rows": rows}


# ---------------------------------------------------------------------------
# DuckDB CLI ZSTD Parquet Writer & Reader
# ---------------------------------------------------------------------------
def _resolve_duckdb_bin(duckdb_bin: str = DEFAULT_DUCKDB_BIN) -> str:
    if duckdb_bin and os.path.isfile(duckdb_bin) and os.access(duckdb_bin, os.X_OK):
        return duckdb_bin
    found = shutil.which(duckdb_bin or "duckdb")
    if found:
        return found
    raise RuntimeError(f"DuckDB CLI binary not found or not executable: {duckdb_bin!r}")


def _run_duckdb_sql(sql: str, duckdb_bin: str = DEFAULT_DUCKDB_BIN, json_output: bool = False) -> str:
    bin_path = _resolve_duckdb_bin(duckdb_bin)
    cmd = [bin_path]
    if json_output:
        cmd.append("-json")
    proc = subprocess.run(
        cmd,
        input=sql,
        text=True,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"DuckDB CLI exited with code {proc.returncode}:\nSTDERR:\n{proc.stderr}\nSQL:\n{sql[:1000]}"
        )
    return proc.stdout


def _parquet_row_projection(row: Dict[str, Any]) -> Dict[str, Any]:
    return {col: row[col] for col in PARQUET_COLUMNS}


def _receipts_pf_row_projection(row: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "block_number": int(row["block_number"]),
        "transaction_index": int(row["transaction_index"]),
        "tx_hash": str(row["tx_hash"]),
        "block_hash": str(row["block_hash"]),
        "miner": str(row["miner"]),
        "base_fee_wei": str(int(row["base_fee_wei"])),
        "gas_used": int(row["gas_used"]),
        "effective_gas_price_wei": str(int(row["effective_gas_price_wei"])),
        "base_gas_cost_wei": str(int(row["base_gas_cost_wei"])),
        "priority_fee_wei": str(int(row["priority_fee_wei"])),
    }


def _write_single_trace_parquet_shard(
    rows: Sequence[Dict[str, Any]],
    parquet_path: str,
    duckdb_bin: str,
    tmp_dir: str,
    shard_idx: int,
) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(parquet_path)), exist_ok=True)
    tmp_pq = f"{parquet_path}.tmp-{os.getpid()}-{shard_idx}"

    if not rows:
        empty_cols = ", ".join(
            f"CAST(NULL AS {col_type}) AS {col_name}"
            for col_name, col_type in PARQUET_DUCKDB_SCHEMA
        )
        sql = (
            "SET threads = 2;\n"
            f"COPY (SELECT {empty_cols} WHERE FALSE) "
            f"TO {_sql_quote_str(tmp_pq)} (FORMAT PARQUET, COMPRESSION ZSTD);\n"
        )
    else:
        ndjson_path = os.path.join(tmp_dir, f"shard-{shard_idx:012d}.ndjson")
        with open(ndjson_path, "w", encoding="utf-8") as fh:
            for r in rows:
                fh.write(json.dumps(_parquet_row_projection(r), separators=(",", ":")) + "\n")

        cols_spec = ",\n      ".join(
            f"{col_name}: {_sql_quote_str(col_type)}"
            for col_name, col_type in PARQUET_DUCKDB_SCHEMA
        )
        select_cols = ", ".join(PARQUET_COLUMNS)
        sql = (
            "SET threads = 2;\n"
            f"COPY (\n"
            f"  SELECT {select_cols}\n"
            f"  FROM read_json(\n"
            f"    {_sql_quote_str(ndjson_path)},\n"
            f"    format='newline_delimited',\n"
            f"    maximum_object_size=134217728,\n"
            f"    columns={{\n      {cols_spec}\n    }}\n"
            f"  )\n"
            f") TO {_sql_quote_str(tmp_pq)} (FORMAT PARQUET, COMPRESSION ZSTD);\n"
        )

    _run_duckdb_sql(sql, duckdb_bin=duckdb_bin)
    os.replace(tmp_pq, parquet_path)


def _write_receipts_pf_parquet(
    rows: Sequence[Dict[str, Any]],
    parquet_path: str,
    duckdb_bin: str,
    tmp_dir: str,
) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(parquet_path)), exist_ok=True)
    tmp_pq = f"{parquet_path}.tmp-{os.getpid()}"

    if not rows:
        empty_cols = ", ".join(
            f"CAST(NULL AS {col_type}) AS {col_name}"
            for col_name, col_type in RECEIPTS_PF_DUCKDB_SCHEMA
        )
        sql = (
            "SET threads = 2;\n"
            f"COPY (SELECT {empty_cols} WHERE FALSE) "
            f"TO {_sql_quote_str(tmp_pq)} (FORMAT PARQUET, COMPRESSION ZSTD);\n"
        )
    else:
        ndjson_path = os.path.join(tmp_dir, "receipts_pf.ndjson")
        with open(ndjson_path, "w", encoding="utf-8") as fh:
            for r in rows:
                fh.write(json.dumps(_receipts_pf_row_projection(r), separators=(",", ":")) + "\n")

        cols_spec = ",\n      ".join(
            f"{col_name}: {_sql_quote_str(col_type)}"
            for col_name, col_type in RECEIPTS_PF_DUCKDB_SCHEMA
        )
        select_cols = ", ".join(col for col, _ in RECEIPTS_PF_DUCKDB_SCHEMA)
        sql = (
            "SET threads = 2;\n"
            f"COPY (\n"
            f"  SELECT {select_cols}\n"
            f"  FROM read_json(\n"
            f"    {_sql_quote_str(ndjson_path)},\n"
            f"    format='newline_delimited',\n"
            f"    maximum_object_size=134217728,\n"
            f"    columns={{\n      {cols_spec}\n    }}\n"
            f"  )\n"
            f") TO {_sql_quote_str(tmp_pq)} (FORMAT PARQUET, COMPRESSION ZSTD);\n"
        )

    _run_duckdb_sql(sql, duckdb_bin=duckdb_bin)
    os.replace(tmp_pq, parquet_path)


def _partition_rows_into_shards(
    rows: Sequence[Dict[str, Any]],
    shards_target: int,
) -> List[List[Dict[str, Any]]]:
    n = len(rows)
    if n == 0:
        return [[]]
    k = max(1, min(int(shards_target), n))
    base_size, rem = divmod(n, k)
    shards: List[List[Dict[str, Any]]] = []
    offset = 0
    for i in range(k):
        sz = base_size + (1 if i < rem else 0)
        shards.append(list(rows[offset : offset + sz]))
        offset += sz
    return shards


def write_parquet_segment(
    blocks_data: Sequence[Dict[str, Any]],
    out_dir: str,
    segment_id: str,
    shards_target: Optional[int] = None,
    duckdb_bin: str = DEFAULT_DUCKDB_BIN,
    write_receipts_companion: bool = True,
    store_uri_base: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Write normalized block exports as ZSTD-compressed Parquet shards matching the
    EXACT `ethereum-parquet-trace-store/v1` schema, plus `_shard-index.json`
    (with exact SHA-256) and optional companion `receipts_pf/receipts_pf_<segment_id>.parquet`.

    Note: Companion receipts files are written under `<out_dir>/receipts_pf/`
    (NOT inside `<out_dir>/<segment_id>/`) so `<segment_id>/` contains strictly
    `part-*.parquet` + `_shard-index.json`.
    """
    if not blocks_data:
        raise ValueError("blocks_data must contain at least one exported block")

    ordered_blocks = sorted(blocks_data, key=lambda b: int(b["block_meta"]["block_number"]))
    for i in range(1, len(ordered_blocks)):
        prev_meta = ordered_blocks[i - 1]["block_meta"]
        cur_meta = ordered_blocks[i]["block_meta"]
        if int(cur_meta["block_number"]) != int(prev_meta["block_number"]) + 1:
            raise ValueError(
                f"Non-contiguous blocks in segment {segment_id}: "
                f"{prev_meta['block_number']} -> {cur_meta['block_number']}"
            )
        if cur_meta["parent_hash"].lower() != prev_meta["block_hash"].lower():
            raise ValueError(
                f"parent_hash continuity failure at block {cur_meta['block_number']}: "
                f"expected {prev_meta['block_hash']}, got {cur_meta['parent_hash']}"
            )

    from_block = int(ordered_blocks[0]["block_meta"]["block_number"])
    to_block = int(ordered_blocks[-1]["block_meta"]["block_number"])
    first_time = str(ordered_blocks[0]["block_meta"]["timestamp_iso"])
    last_time = str(ordered_blocks[-1]["block_meta"]["timestamp_iso"])
    head_hash = str(ordered_blocks[-1]["block_meta"]["block_hash"]).lower()

    empty_blocks: List[Dict[str, Any]] = []
    block_metas: List[Dict[str, Any]] = []
    all_rows: List[Dict[str, Any]] = []
    for blk in ordered_blocks:
        meta = blk["block_meta"]
        block_metas.append(meta)
        blk_rows = blk["rows"]
        if len(blk_rows) == 0:
            empty_blocks.append(
                {"block": int(meta["block_number"]), "hash": str(meta["block_hash"]).lower()}
            )
        all_rows.extend(blk_rows)

    all_rows.sort(key=lambda r: (int(r["block_number"]), int(r["transaction_index"])))
    total_txs = len(all_rows)

    if shards_target is None:
        effective_shards = max(1, math.ceil(total_txs / DEFAULT_ROWS_PER_SHARD)) if total_txs > 0 else 1
    else:
        effective_shards = max(1, int(shards_target))

    seg_dir = os.path.join(out_dir, segment_id)
    os.makedirs(seg_dir, exist_ok=True)

    # Remove stale part-*.parquet in segment dir if overwriting
    for name in os.listdir(seg_dir):
        if name.startswith("part-") and name.endswith(".parquet"):
            os.remove(os.path.join(seg_dir, name))

    shard_slices = _partition_rows_into_shards(all_rows, effective_shards)
    shard_index: List[Dict[str, Any]] = []
    parquet_files: List[str] = []

    with tempfile.TemporaryDirectory(prefix="reth-exporter-pq-") as tmp_dir:
        for idx, shard_rows in enumerate(shard_slices):
            fname = f"part-{idx:012d}.parquet"
            fpath = os.path.join(seg_dir, fname)
            _write_single_trace_parquet_shard(shard_rows, fpath, duckdb_bin, tmp_dir, idx)
            parquet_files.append(fpath)
            if shard_rows:
                min_b = min(int(r["block_number"]) for r in shard_rows)
                max_b = max(int(r["block_number"]) for r in shard_rows)
            else:
                min_b = from_block
                max_b = to_block
            shard_index.append(
                {
                    "file": fname,
                    "minBlock": min_b,
                    "maxBlock": max_b,
                    "rows": len(shard_rows),
                }
            )

        receipts_pf_path: Optional[str] = None
        blocks_meta_path: Optional[str] = None
        if write_receipts_companion:
            pf_dir = os.path.join(out_dir, "receipts_pf")
            os.makedirs(pf_dir, exist_ok=True)
            receipts_pf_path = os.path.join(pf_dir, f"receipts_pf_{segment_id}.parquet")
            _write_receipts_pf_parquet(all_rows, receipts_pf_path, duckdb_bin, tmp_dir)
            blocks_meta_path = os.path.join(pf_dir, f"blocks_{segment_id}.json")
            tmp_bm = f"{blocks_meta_path}.tmp-{os.getpid()}"
            with open(tmp_bm, "w", encoding="utf-8") as fh:
                json.dump(block_metas, fh, indent=2)
                fh.write("\n")
            os.replace(tmp_bm, blocks_meta_path)

    shard_index.sort(key=lambda e: (e["minBlock"], e["maxBlock"], e["file"]))
    idx_bytes = (json.dumps(shard_index, indent=2) + "\n").encode("utf-8")
    index_sha256 = hashlib.sha256(idx_bytes).hexdigest()
    index_path = os.path.join(seg_dir, "_shard-index.json")
    tmp_idx = f"{index_path}.tmp-{os.getpid()}"
    with open(tmp_idx, "wb") as fh:
        fh.write(idx_bytes)
    os.replace(tmp_idx, index_path)

    uri_root = (store_uri_base or os.path.abspath(out_dir)).rstrip("/")
    seg_uri_prefix = f"{uri_root}/{segment_id}"
    index_uri = f"{seg_uri_prefix}/_shard-index.json"

    segment_meta: Dict[str, Any] = {
        "id": segment_id,
        "uriPrefix": seg_uri_prefix,
        "indexUri": index_uri,
        "indexSha256": index_sha256,
        "fromBlock": from_block,
        "toBlock": to_block,
        "firstTime": first_time,
        "lastTime": last_time,
        "headHash": head_hash,
        "transactions": str(total_txs),
        "fileCount": len(shard_index),
        "source": {
            "kind": "local-reth-parquet-export",
            "exporter": "scripts/reth_exporter.py",
        },
    }
    return {
        "segment_meta": segment_meta,
        "shard_index": shard_index,
        "index_sha256": index_sha256,
        "index_path": index_path,
        "empty_blocks": empty_blocks,
        "parquet_files": parquet_files,
        "receipts_pf_path": receipts_pf_path,
        "blocks_meta_path": blocks_meta_path,
        "block_metas": block_metas,
    }


def build_manifest(
    store_uri: str,
    segment_result: Dict[str, Any],
    schema_sha256: str = PARQUET_SCHEMA_SHA256,
) -> Dict[str, Any]:
    seg = segment_result["segment_meta"]
    return {
        "format": PARQUET_STORE_FORMAT,
        "chainId": 1,
        "storeUri": store_uri.rstrip("/"),
        "schemaSha256": schema_sha256,
        "window": {
            "chainId": 1,
            "fromBlock": int(seg["fromBlock"]),
            "toBlock": int(seg["toBlock"]),
            "firstTime": str(seg["firstTime"]),
            "lastTime": str(seg["lastTime"]),
            "headHash": str(seg["headHash"]).lower(),
            "transactions": str(seg["transactions"]),
        },
        "empty": sorted(segment_result["empty_blocks"], key=lambda e: int(e["block"])),
        "segments": [seg],
        "updatedAt": _now_utc_micro_iso(),
    }


def append_segment_to_manifest(
    manifest: Dict[str, Any],
    segment_result: Dict[str, Any],
    allow_gap: bool = False,
) -> Dict[str, Any]:
    seg = segment_result["segment_meta"]
    prev_win = manifest["window"]
    prev_to = int(prev_win["toBlock"])
    seg_from = int(seg["fromBlock"])
    if seg_from != prev_to + 1 and not allow_gap:
        raise ValueError(
            f"Segment {seg['id']} starts at {seg_from}, expected {prev_to + 1} "
            f"(pass allow_gap=True to append after a retention gap)"
        )
    if seg_from <= prev_to:
        raise ValueError(
            f"Segment {seg['id']} overlaps existing manifest toBlock={prev_to} (seg_from={seg_from})"
        )

    merged_empty_map = {int(e["block"]): str(e["hash"]).lower() for e in (manifest.get("empty") or [])}
    for e in segment_result["empty_blocks"]:
        merged_empty_map[int(e["block"])] = str(e["hash"]).lower()
    merged_empty = [{"block": b, "hash": h} for b, h in sorted(merged_empty_map.items())]

    updated_txs = str(int(prev_win["transactions"]) + int(seg["transactions"]))
    updated_window = {
        "chainId": 1,
        "fromBlock": int(prev_win["fromBlock"]),
        "toBlock": int(seg["toBlock"]),
        "firstTime": str(prev_win["firstTime"]),
        "lastTime": str(seg["lastTime"]),
        "headHash": str(seg["headHash"]).lower(),
        "transactions": updated_txs,
    }
    updated = dict(manifest)
    updated["window"] = updated_window
    updated["empty"] = merged_empty
    updated["segments"] = list(manifest.get("segments") or []) + [seg]
    updated["updatedAt"] = _now_utc_micro_iso()
    return updated


def load_parquet_blocks(
    store_dir: str,
    from_block: Optional[int] = None,
    to_block: Optional[int] = None,
    duckdb_bin: str = DEFAULT_DUCKDB_BIN,
) -> List[Dict[str, Any]]:
    """
    Load exported local Parquet trace shards + companion `receipts_pf` back into the
    exact same list of `export_block`-shaped dicts (`{"block_meta": ..., "rows": [...]}`),
    requiring ZERO Reth RPC calls.
    """
    manifest_path = os.path.join(store_dir, "manifest.json")
    if not os.path.isfile(manifest_path):
        raise FileNotFoundError(f"Missing manifest.json in Parquet store directory: {store_dir}")
    with open(manifest_path, "r", encoding="utf-8") as fh:
        manifest = json.load(fh)
    if manifest.get("format") != PARQUET_STORE_FORMAT:
        raise ValueError(f"Unsupported manifest format: {manifest.get('format')!r}")

    win_from = int(manifest["window"]["fromBlock"])
    win_to = int(manifest["window"]["toBlock"])
    lo = win_from if from_block is None else max(win_from, int(from_block))
    hi = win_to if to_block is None else min(win_to, int(to_block))
    if lo > hi:
        return []

    trace_files: List[str] = []
    pf_files: List[str] = []
    block_metas_by_num: Dict[int, Dict[str, Any]] = {}

    for seg in manifest.get("segments") or []:
        seg_from = int(seg["fromBlock"])
        seg_to = int(seg["toBlock"])
        if seg_to < lo or seg_from > hi:
            continue
        seg_id = str(seg["id"])
        seg_dir = os.path.join(store_dir, seg_id)
        idx_path = os.path.join(seg_dir, "_shard-index.json")
        with open(idx_path, "rb") as fh:
            idx_bytes = fh.read()
        if hashlib.sha256(idx_bytes).hexdigest() != seg["indexSha256"]:
            raise RuntimeError(f"SHA-256 mismatch on {idx_path}")
        entries = json.loads(idx_bytes.decode("utf-8"))
        for entry in entries:
            if int(entry["maxBlock"]) >= lo and int(entry["minBlock"]) <= hi and int(entry["rows"]) > 0:
                trace_files.append(os.path.join(seg_dir, str(entry["file"])))

        pf_candidate = os.path.join(store_dir, "receipts_pf", f"receipts_pf_{seg_id}.parquet")
        if os.path.isfile(pf_candidate):
            pf_files.append(pf_candidate)
        bm_candidate = os.path.join(store_dir, "receipts_pf", f"blocks_{seg_id}.json")
        if os.path.isfile(bm_candidate):
            with open(bm_candidate, "r", encoding="utf-8") as fh:
                for bm in json.load(fh):
                    bn = int(bm["block_number"])
                    if lo <= bn <= hi:
                        block_metas_by_num[bn] = bm

    rows_by_block: Dict[int, List[Dict[str, Any]]] = {}
    if trace_files:
        files_sql = "[" + ", ".join(_sql_quote_str(p) for p in trace_files) + "]"
        if pf_files:
            pf_sql = "[" + ", ".join(_sql_quote_str(p) for p in pf_files) + "]"
            sql = f"""
SET threads = 2;
SELECT
  t.tx_hash, t.block_hash, t.block_number, t.transaction_index, t.receipt_status,
  t.from_address, t.to_address, t.input, t.value, t.trace_rows_present,
  t.traces, t.logs,
  pf.gas_used, pf.effective_gas_price_wei, pf.base_gas_cost_wei,
  pf.priority_fee_wei,
  pf.miner, pf.base_fee_wei
FROM read_parquet({files_sql}) t
LEFT JOIN read_parquet({pf_sql}) pf
  ON t.block_number = pf.block_number AND t.transaction_index = pf.transaction_index
WHERE t.block_number BETWEEN {lo} AND {hi}
ORDER BY t.block_number, t.transaction_index;
"""
        else:
            sql = f"""
SET threads = 2;
SELECT
  tx_hash, block_hash, block_number, transaction_index, receipt_status,
  from_address, to_address, input, value, trace_rows_present,
  traces, logs
FROM read_parquet({files_sql})
WHERE block_number BETWEEN {lo} AND {hi}
ORDER BY block_number, transaction_index;
"""
        raw_out = _run_duckdb_sql(sql, duckdb_bin=duckdb_bin, json_output=True).strip()
        loaded_rows = json.loads(raw_out) if raw_out else []
        for r in loaded_rows:
            bn = int(r["block_number"])
            row = {
                "tx_hash": str(r["tx_hash"]).lower(),
                "block_hash": str(r["block_hash"]).lower(),
                "block_number": bn,
                "transaction_index": int(r["transaction_index"]),
                "receipt_status": int(r["receipt_status"]),
                "from_address": str(r["from_address"]).lower(),
                "to_address": None if r.get("to_address") is None else str(r["to_address"]).lower(),
                "input": str(r["input"]).lower(),
                "value": str(r["value"]),
                "trace_rows_present": bool(r["trace_rows_present"]),
                "traces": r.get("traces") or [],
                "logs": r.get("logs") or [],
                "gas_used": int(r["gas_used"]) if r.get("gas_used") is not None else 0,
                "effective_gas_price_wei": int(r["effective_gas_price_wei"]) if r.get("effective_gas_price_wei") is not None else 0,
                "base_gas_cost_wei": int(r["base_gas_cost_wei"]) if r.get("base_gas_cost_wei") is not None else 0,
                "priority_fee_wei": int(r["priority_fee_wei"]) if r.get("priority_fee_wei") is not None else 0,
                "miner": (str(r["miner"]).lower() if r.get("miner") else ""),
                "base_fee_wei": int(r["base_fee_wei"]) if r.get("base_fee_wei") is not None else 0,
                "contract_address": None,
            }
            rows_by_block.setdefault(bn, []).append(row)

    all_block_nums = sorted(set(block_metas_by_num.keys()) | set(rows_by_block.keys()))
    out_blocks: List[Dict[str, Any]] = []
    for bn in all_block_nums:
        b_rows = rows_by_block.get(bn, [])
        bm = block_metas_by_num.get(bn)
        if bm is None:
            first_r = b_rows[0] if b_rows else None
            bm = {
                "block_number": bn,
                "block_hash": first_r["block_hash"] if first_r else "",
                "parent_hash": "",
                "miner": first_r["miner"] if first_r else "",
                "extra_data": "0x",
                "timestamp": 0,
                "timestamp_iso": "",
                "base_fee_wei": first_r["base_fee_wei"] if first_r else 0,
                "gas_used": sum(r["gas_used"] for r in b_rows),
                "gas_limit": 0,
                "tx_count": len(b_rows),
                "succeeded_txs": sum(1 for r in b_rows if r["receipt_status"] == 1),
                "trace_source": "parquet",
            }
        out_blocks.append({"block_meta": bm, "rows": b_rows})
    return out_blocks


# ---------------------------------------------------------------------------
# Minimal Pure-Stdlib GCS HTTP Client (via gcloud OAuth bearer token)
# ---------------------------------------------------------------------------
def parse_gcs_uri(uri: str) -> Optional[Tuple[str, str]]:
    if not uri.startswith("gs://"):
        return None
    rest = uri[5:]
    parts = rest.split("/", 1)
    bucket = parts[0].strip()
    if not bucket:
        return None
    obj = parts[1].rstrip("/") if len(parts) > 1 else ""
    return (bucket, obj)


class GcsHttpClient:
    """Minimal GCS JSON API client using stdlib urllib + gcloud OAuth bearer token."""

    def __init__(self, token: Optional[str] = None, timeout: float = 60.0) -> None:
        self._cached_token = token
        self._token_fetched_at = time.time() if token else 0.0
        self.timeout = float(timeout)

    def get_bearer_token(self, force_refresh: bool = False) -> str:
        env_tok = os.environ.get("MEV_GCS_BEARER_TOKEN", "").strip()
        if env_tok:
            return env_tok
        if (
            not force_refresh
            and self._cached_token
            and (time.time() - self._token_fetched_at) < 25 * 60
        ):
            return self._cached_token

        attempts: List[List[str]] = [
            ["gcloud", "auth", "application-default", "print-access-token"],
        ]
        cfg = os.environ.get("SELECTOR_GCLOUD_CONFIG", "").strip()
        if cfg:
            attempts.append(["gcloud", f"--configuration={cfg}", "auth", "print-access-token"])
        attempts.append(["gcloud", "auth", "print-access-token"])

        last_err = ""
        for cmd in attempts:
            try:
                out = subprocess.check_output(
                    cmd, text=True, stderr=subprocess.PIPE, timeout=20
                ).strip()
                if len(out) >= 20:
                    self._cached_token = out
                    self._token_fetched_at = time.time()
                    return out
            except Exception as exc:
                last_err = str(exc)
        raise RuntimeError(f"Unable to obtain GCP OAuth access token for GCS: {last_err}")

    def read_bytes(self, gs_uri: str, allow_404: bool = False) -> Optional[bytes]:
        parsed = parse_gcs_uri(gs_uri)
        if not parsed or not parsed[1]:
            raise ValueError(f"Invalid GCS object URI: {gs_uri!r}")
        bucket, obj = parsed
        url = (
            f"https://storage.googleapis.com/storage/v1/b/{bucket}/o/"
            f"{urllib.parse.quote(obj, safe='')}?alt=media"
        )
        for attempt in range(4):
            tok = self.get_bearer_token(force_refresh=(attempt > 0))
            req = urllib.request.Request(url, headers={"Authorization": f"Bearer {tok}"})
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    return resp.read()
            except urllib.error.HTTPError as exc:
                if allow_404 and exc.code == 404:
                    return None
                if exc.code not in (401, 429, 500, 502, 503, 504) or attempt == 3:
                    body = exc.read().decode("utf-8", errors="replace")[:400]
                    raise RuntimeError(f"GCS GET {gs_uri} failed ({exc.code}): {body}") from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                if attempt == 3:
                    raise RuntimeError(f"GCS GET {gs_uri} failed: {exc}") from exc
            time.sleep(0.4 * (2 ** attempt))
        raise RuntimeError(f"GCS GET {gs_uri} exhausted retries")

    def upload_bytes(
        self,
        gs_uri: str,
        content: bytes,
        content_type: str = "application/octet-stream",
    ) -> None:
        parsed = parse_gcs_uri(gs_uri)
        if not parsed or not parsed[1]:
            raise ValueError(f"Invalid GCS object URI: {gs_uri!r}")
        bucket, obj = parsed
        url = (
            f"https://storage.googleapis.com/upload/storage/v1/b/{bucket}/o"
            f"?uploadType=media&name={urllib.parse.quote(obj, safe='')}"
        )
        for attempt in range(4):
            tok = self.get_bearer_token(force_refresh=(attempt > 0))
            req = urllib.request.Request(
                url,
                data=content,
                headers={
                    "Authorization": f"Bearer {tok}",
                    "Content-Type": content_type,
                },
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=max(self.timeout, 120.0)) as resp:
                    resp.read()
                    return
            except urllib.error.HTTPError as exc:
                if exc.code not in (401, 429, 500, 502, 503, 504) or attempt == 3:
                    body = exc.read().decode("utf-8", errors="replace")[:400]
                    raise RuntimeError(f"GCS PUT {gs_uri} failed ({exc.code}): {body}") from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                if attempt == 3:
                    raise RuntimeError(f"GCS PUT {gs_uri} failed: {exc}") from exc
            time.sleep(0.4 * (2 ** attempt))
        raise RuntimeError(f"GCS PUT {gs_uri} exhausted retries")

    def upload_file(self, gs_uri: str, local_path: str, content_type: str) -> None:
        with open(local_path, "rb") as fh:
            data = fh.read()
        self.upload_bytes(gs_uri, data, content_type=content_type)


def _read_store_manifest(
    store_uri: str,
    gcs: Optional[GcsHttpClient] = None,
) -> Dict[str, Any]:
    if store_uri.startswith("gs://"):
        client = gcs or GcsHttpClient()
        raw = client.read_bytes(f"{store_uri.rstrip('/')}/manifest.json", allow_404=False)
        assert raw is not None
        doc = json.loads(raw.decode("utf-8"))
    else:
        manifest_path = os.path.join(store_uri, "manifest.json")
        with open(manifest_path, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
    if doc.get("format") != PARQUET_STORE_FORMAT:
        raise RuntimeError(
            f"Unsupported manifest format in {store_uri}: {doc.get('format')!r}"
        )
    if doc.get("chainId") != 1:
        raise RuntimeError(f"Expected chainId=1 in manifest, got {doc.get('chainId')!r}")
    return doc


# ---------------------------------------------------------------------------
# High-Level Export & Sync Flows
# ---------------------------------------------------------------------------
def export_block_range(
    reth: LoopbackRethRpc,
    from_block: int,
    to_block: int,
    out_dir: str,
    segment_id: Optional[str] = None,
    shards_target: Optional[int] = None,
    duckdb_bin: str = DEFAULT_DUCKDB_BIN,
    write_receipts_companion: bool = True,
    store_uri_base: Optional[str] = None,
) -> Dict[str, Any]:
    if from_block <= 0 or to_block < from_block:
        raise ValueError(f"Invalid block range {from_block}..{to_block}")

    blocks_data: List[Dict[str, Any]] = []
    for bn in range(from_block, to_block + 1):
        blocks_data.append(export_block(reth, bn))

    seg_id = segment_id or f"delta-{from_block}-{to_block}"
    seg_res = write_parquet_segment(
        blocks_data=blocks_data,
        out_dir=out_dir,
        segment_id=seg_id,
        shards_target=shards_target,
        duckdb_bin=duckdb_bin,
        write_receipts_companion=write_receipts_companion,
        store_uri_base=store_uri_base,
    )
    manifest = build_manifest(
        store_uri=store_uri_base or os.path.abspath(out_dir),
        segment_result=seg_res,
    )
    manifest_path = os.path.join(out_dir, "manifest.json")
    tmp_mf = f"{manifest_path}.tmp-{os.getpid()}"
    with open(tmp_mf, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=2)
        fh.write("\n")
    os.replace(tmp_mf, manifest_path)

    return {
        "status": "exported",
        "from_block": from_block,
        "to_block": to_block,
        "blocks_exported": len(blocks_data),
        "transactions": int(seg_res["segment_meta"]["transactions"]),
        "empty_blocks": len(seg_res["empty_blocks"]),
        "segment_id": seg_id,
        "file_count": seg_res["segment_meta"]["fileCount"],
        "index_sha256": seg_res["index_sha256"],
        "out_dir": os.path.abspath(out_dir),
        "manifest_path": os.path.abspath(manifest_path),
        "receipts_pf_path": seg_res["receipts_pf_path"],
        "rpc_calls": reth.rpc_calls,
    }


def sync_parquet_store(
    reth: LoopbackRethRpc,
    parquet_store: str = DEFAULT_PARQUET_STORE_URI,
    from_block: Optional[int] = None,
    to_block: Optional[int] = None,
    through_head_offset: int = DEFAULT_HEAD_OFFSET,
    max_blocks_per_run: Optional[int] = None,
    retained_window: int = RETH_RETAINED_WINDOW_BLOCKS,
    allow_gap: bool = False,
    local_out_dir: Optional[str] = None,
    dry_run: bool = False,
    shards_target: Optional[int] = None,
    duckdb_bin: str = DEFAULT_DUCKDB_BIN,
    write_receipts_companion: bool = True,
    gcs: Optional[GcsHttpClient] = None,
) -> Dict[str, Any]:
    """
    Incrementally sync newly mined blocks from local Reth into a GCS (or local)
    `ethereum-parquet-trace-store/v1` store.

    - In `--dry-run` mode: reads current manifest + Reth head, validates retention
      window, prints the sync plan, and NEVER writes or uploads anything.
    - In `--local-out-dir` mode: exports locally and NEVER uploads to GCS.
    - Warns cleanly if GCS manifest lags beyond Reth's retained window unless
      `--allow-gap` or explicit `--from-block` is passed.
    """
    is_gcs = parquet_store.startswith("gs://")
    gcs_client = gcs or (GcsHttpClient() if is_gcs else None)
    manifest = _read_store_manifest(parquet_store, gcs=gcs_client)

    manifest_to = int(manifest["window"]["toBlock"])
    manifest_head_hash = str(manifest["window"]["headHash"]).lower()
    reth_head = reth.eth_block_number()
    retained_floor = max(1, reth_head - int(retained_window) + 1)

    target_to = int(to_block) if to_block is not None else max(1, reth_head - max(0, int(through_head_offset)))
    if target_to > reth_head:
        raise ValueError(f"Requested --to-block {target_to} exceeds Reth head {reth_head}")

    next_contiguous = manifest_to + 1
    lag_beyond_retained = max(0, retained_floor - next_contiguous)

    if from_block is not None:
        sync_from = int(from_block)
        gap_mode = sync_from != next_contiguous
    else:
        gap_mode = False
        if next_contiguous > target_to:
            return {
                "status": "unchanged",
                "parquet_store": parquet_store,
                "manifest_to_block": manifest_to,
                "reth_head": reth_head,
                "target_to_block": target_to,
                "retained_floor": retained_floor,
                "dry_run": dry_run,
                "would_upload": False,
            }
        if lag_beyond_retained > 0:
            warning = (
                f"Parquet store manifest toBlock={manifest_to} (next={next_contiguous}) lags "
                f"beyond Reth retained window floor={retained_floor} (head={reth_head}, "
                f"window={retained_window}) by {lag_beyond_retained} blocks."
            )
            if dry_run:
                print(f"[warn] {warning}", file=sys.stderr)
                return {
                    "status": "dry_run_retention_gap",
                    "warning": warning,
                    "parquet_store": parquet_store,
                    "manifest_to_block": manifest_to,
                    "next_contiguous_block": next_contiguous,
                    "reth_head": reth_head,
                    "retained_floor": retained_floor,
                    "lag_blocks": lag_beyond_retained,
                    "suggested_from_block": retained_floor,
                    "target_to_block": target_to,
                    "allow_gap": allow_gap,
                    "dry_run": True,
                    "would_upload": False,
                }
            if not allow_gap:
                raise RuntimeError(
                    f"{warning} Pass --allow-gap or an explicit --from-block >= {retained_floor} "
                    f"to start exporting inside Reth's retained window."
                )
            print(f"[warn] {warning} Proceeding from {retained_floor} due to --allow-gap.", file=sys.stderr)
            sync_from = retained_floor
            gap_mode = True
        else:
            sync_from = next_contiguous

    if max_blocks_per_run is not None and max_blocks_per_run > 0:
        target_to = min(target_to, sync_from + int(max_blocks_per_run) - 1)

    if sync_from > target_to:
        return {
            "status": "unchanged",
            "parquet_store": parquet_store,
            "manifest_to_block": manifest_to,
            "reth_head": reth_head,
            "sync_from": sync_from,
            "target_to_block": target_to,
            "retained_floor": retained_floor,
            "dry_run": dry_run,
            "would_upload": False,
        }

    if sync_from < retained_floor:
        print(
            f"[warn] Requested start block {sync_from} is older than nominal Reth retained floor "
            f"{retained_floor}; export will fail fast if receipts or traces were pruned.",
            file=sys.stderr,
        )

    seg_id = f"delta-{sync_from}-{target_to}"
    plan: Dict[str, Any] = {
        "status": "dry_run" if dry_run else "syncing",
        "parquet_store": parquet_store,
        "manifest_to_block": manifest_to,
        "reth_head": reth_head,
        "retained_floor": retained_floor,
        "from_block": sync_from,
        "to_block": target_to,
        "block_count": target_to - sync_from + 1,
        "segment_id": seg_id,
        "gap_mode": gap_mode,
        "local_out_dir": os.path.abspath(local_out_dir) if local_out_dir else None,
        "dry_run": dry_run,
        "would_upload": (not dry_run) and (local_out_dir is None) and is_gcs,
    }
    if dry_run:
        return plan

    # Export blocks sequentially from local Reth
    blocks_data: List[Dict[str, Any]] = []
    for bn in range(sync_from, target_to + 1):
        blk = export_block(reth, bn)
        if bn == next_contiguous and not gap_mode:
            if blk["block_meta"]["parent_hash"] != manifest_head_hash:
                raise RuntimeError(
                    f"parent_hash continuity failed at block {bn}: "
                    f"manifest headHash={manifest_head_hash}, block parentHash={blk['block_meta']['parent_hash']}"
                )
        blocks_data.append(blk)

    # Decide destination staging directory
    should_upload_gcs = is_gcs and (local_out_dir is None)
    temp_ctx = tempfile.TemporaryDirectory(prefix="reth-sync-stage-") if should_upload_gcs else None
    try:
        stage_dir = (
            temp_ctx.name
            if temp_ctx is not None
            else (local_out_dir if local_out_dir is not None else parquet_store)
        )
        os.makedirs(stage_dir, exist_ok=True)
        uri_base = parquet_store if should_upload_gcs else os.path.abspath(stage_dir)

        seg_res = write_parquet_segment(
            blocks_data=blocks_data,
            out_dir=stage_dir,
            segment_id=seg_id,
            shards_target=shards_target,
            duckdb_bin=duckdb_bin,
            write_receipts_companion=write_receipts_companion,
            store_uri_base=uri_base,
        )
        updated_manifest = append_segment_to_manifest(
            manifest,
            seg_res,
            allow_gap=(allow_gap or gap_mode),
        )
        manifest_bytes = (json.dumps(updated_manifest, indent=2) + "\n").encode("utf-8")

        if should_upload_gcs:
            assert gcs_client is not None
            seg_uri_prefix = f"{parquet_store.rstrip('/')}/{seg_id}"
            # 1. Upload Parquet shards first
            for fpath in seg_res["parquet_files"]:
                fname = os.path.basename(fpath)
                gcs_client.upload_file(
                    f"{seg_uri_prefix}/{fname}",
                    fpath,
                    content_type="application/octet-stream",
                )
            # 2. Upload _shard-index.json
            gcs_client.upload_file(
                f"{seg_uri_prefix}/_shard-index.json",
                seg_res["index_path"],
                content_type="application/json",
            )
            # 3. Upload optional companion receipts_pf outside segment dir
            if seg_res["receipts_pf_path"]:
                gcs_client.upload_file(
                    f"{parquet_store.rstrip('/')}/receipts_pf/{os.path.basename(seg_res['receipts_pf_path'])}",
                    seg_res["receipts_pf_path"],
                    content_type="application/octet-stream",
                )
            if seg_res["blocks_meta_path"]:
                gcs_client.upload_file(
                    f"{parquet_store.rstrip('/')}/receipts_pf/{os.path.basename(seg_res['blocks_meta_path'])}",
                    seg_res["blocks_meta_path"],
                    content_type="application/json",
                )
            # 4. Commit updated manifest.json LAST
            gcs_client.upload_bytes(
                f"{parquet_store.rstrip('/')}/manifest.json",
                manifest_bytes,
                content_type="application/json",
            )
        else:
            manifest_path = os.path.join(stage_dir, "manifest.json")
            tmp_mf = f"{manifest_path}.tmp-{os.getpid()}"
            with open(tmp_mf, "wb") as fh:
                fh.write(manifest_bytes)
            os.replace(tmp_mf, manifest_path)

        return {
            "status": "uploaded" if should_upload_gcs else "exported_local",
            "parquet_store": parquet_store,
            "local_out_dir": None if should_upload_gcs else os.path.abspath(stage_dir),
            "from_block": sync_from,
            "to_block": target_to,
            "blocks_exported": len(blocks_data),
            "transactions": int(seg_res["segment_meta"]["transactions"]),
            "segment_id": seg_id,
            "file_count": seg_res["segment_meta"]["fileCount"],
            "index_sha256": seg_res["index_sha256"],
            "gap_mode": gap_mode,
            "uploaded_to_gcs": should_upload_gcs,
            "rpc_calls": reth.rpc_calls,
        }
    finally:
        if temp_ctx is not None:
            temp_ctx.cleanup()


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------
def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Unified local-Reth block exporter (ethereum-parquet-trace-store/v1)."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_exp = sub.add_parser(
        "export-blocks",
        help="Export a range of blocks from local Reth into local ZSTD Parquet + manifest.json",
    )
    p_exp.add_argument("--from-block", type=int, required=True, help="Inclusive start block number")
    p_exp.add_argument("--to-block", type=int, required=True, help="Inclusive end block number")
    p_exp.add_argument("--out-dir", type=str, required=True, help="Local output directory")
    p_exp.add_argument("--reth-rpc", type=str, default=DEFAULT_RETH_RPC, help="Loopback Reth HTTP RPC URL")
    p_exp.add_argument("--segment-id", type=str, default=None, help="Optional segment id (default delta-N-M)")
    p_exp.add_argument("--shards-target", type=int, default=None, help="Target Parquet shard file count")
    p_exp.add_argument("--duckdb-bin", type=str, default=DEFAULT_DUCKDB_BIN, help="Path to duckdb CLI binary")
    p_exp.add_argument(
        "--no-receipts-companion",
        action="store_true",
        help="Skip writing sibling receipts_pf companion parquet",
    )

    p_sync = sub.add_parser(
        "sync-parquet",
        help="Incrementally sync local Reth blocks into GCS (or local) ethereum-parquet-trace-store/v1",
    )
    p_sync.add_argument(
        "--parquet-store",
        type=str,
        default=DEFAULT_PARQUET_STORE_URI,
        help="GCS gs://... or local Parquet store URI",
    )
    p_sync.add_argument("--reth-rpc", type=str, default=DEFAULT_RETH_RPC, help="Loopback Reth HTTP RPC URL")
    p_sync.add_argument("--from-block", type=int, default=None, help="Explicit inclusive start block")
    p_sync.add_argument("--to-block", type=int, default=None, help="Explicit inclusive end block")
    p_sync.add_argument(
        "--through-head-offset",
        type=int,
        default=DEFAULT_HEAD_OFFSET,
        help="Stop K blocks behind Reth head when --to-block is omitted (default: 64)",
    )
    p_sync.add_argument(
        "--max-blocks-per-run",
        type=int,
        default=None,
        help="Optional cap on blocks exported in a single sync invocation",
    )
    p_sync.add_argument(
        "--retained-window",
        type=int,
        default=RETH_RETAINED_WINDOW_BLOCKS,
        help=f"Reth retained history window in blocks (default: {RETH_RETAINED_WINDOW_BLOCKS})",
    )
    p_sync.add_argument(
        "--allow-gap",
        action="store_true",
        help="Allow starting inside Reth retained window if store lags beyond retained window",
    )
    p_sync.add_argument(
        "--local-out-dir",
        type=str,
        default=None,
        help="Write synced segment + updated manifest locally instead of uploading to GCS",
    )
    p_sync.add_argument(
        "--dry-run",
        action="store_true",
        help="Inspect manifest and Reth head, print plan, and exit without writing or uploading",
    )
    p_sync.add_argument("--shards-target", type=int, default=None, help="Target Parquet shard file count")
    p_sync.add_argument("--duckdb-bin", type=str, default=DEFAULT_DUCKDB_BIN, help="Path to duckdb CLI binary")
    p_sync.add_argument(
        "--no-receipts-companion",
        action="store_true",
        help="Skip writing sibling receipts_pf companion parquet",
    )

    p_ref = sub.add_parser(
        "ref-prices",
        help="Print on-chain UniV3 spot ETH/USD and WBTC/ETH at a block (fail-fast)",
    )
    p_ref.add_argument("--block", type=int, required=True, help="Block number")
    p_ref.add_argument("--reth-rpc", type=str, default=DEFAULT_RETH_RPC, help="Loopback Reth HTTP RPC URL")

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    reth = LoopbackRethRpc(rpc_url=args.reth_rpc)

    if args.command == "export-blocks":
        res = export_block_range(
            reth=reth,
            from_block=args.from_block,
            to_block=args.to_block,
            out_dir=args.out_dir,
            segment_id=args.segment_id,
            shards_target=args.shards_target,
            duckdb_bin=args.duckdb_bin,
            write_receipts_companion=not args.no_receipts_companion,
        )
        print(json.dumps(res, indent=2))
        return 0

    if args.command == "sync-parquet":
        res = sync_parquet_store(
            reth=reth,
            parquet_store=args.parquet_store,
            from_block=args.from_block,
            to_block=args.to_block,
            through_head_offset=args.through_head_offset,
            max_blocks_per_run=args.max_blocks_per_run,
            retained_window=args.retained_window,
            allow_gap=args.allow_gap,
            local_out_dir=args.local_out_dir,
            dry_run=args.dry_run,
            shards_target=args.shards_target,
            duckdb_bin=args.duckdb_bin,
            write_receipts_companion=not args.no_receipts_companion,
        )
        print(json.dumps(res, indent=2))
        return 0

    if args.command == "ref-prices":
        res = fetch_ref_prices_onchain(reth, args.block)
        print(json.dumps({"block_number": args.block, **res}, indent=2))
        return 0

    parser.error(f"Unknown command: {args.command}")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
