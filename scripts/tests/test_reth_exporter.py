#!/usr/bin/env python3
"""Unit tests for scripts/reth_exporter.py and scripts/install-reth-parquet-sync-unit.sh."""

from __future__ import annotations

import hashlib
import http.server
import json
import math
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from typing import Any, Callable, Dict, List, Optional, Tuple

SCRIPTS_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import reth_exporter as rx


# ---------------------------------------------------------------------------
# Helpers: Fake Reth Client & Local Loopback JSON-RPC Test Server
# ---------------------------------------------------------------------------
def _u256_hex(val: int) -> str:
    return "0x" + f"{val:064x}"


def _sqrt_price_x96_for_eth_usd(eth_usd: float) -> int:
    # token0=USDC (6), token1=WETH (18): eth_usd = 1e12 / (sqrtP / 2^96)^2
    p = 1e12 / eth_usd
    return int(round(math.sqrt(p) * (1 << 96)))


def _sqrt_price_x96_for_wbtc_eth(wbtc_eth: float) -> int:
    # token0=WBTC (8), token1=WETH (18): wbtc_eth = (sqrtP / 2^96)^2 / 1e10
    p = wbtc_eth * 1e10
    return int(round(math.sqrt(p) * (1 << 96)))


def _make_sample_block(
    bn: int,
    block_hash: str,
    parent_hash: str,
    miner: str = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97",
    base_fee_wei: int = 10_000_000_000,
    timestamp: int = 1798620000,
    txs: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    return {
        "number": hex(bn),
        "hash": block_hash,
        "parentHash": parent_hash,
        "miner": miner,
        "extraData": "0x546974616e",
        "timestamp": hex(timestamp),
        "baseFeePerGas": hex(base_fee_wei),
        "gasUsed": hex(210000),
        "gasLimit": hex(30_000_000),
        "transactions": txs if txs is not None else [],
    }


class FakeRethRpc(rx.LoopbackRethRpc):
    """In-memory loopback Reth stub for deterministic unit testing."""

    def __init__(self, handler: Callable[[str, List[Any]], Dict[str, Any]]) -> None:
        super().__init__(rpc_url="http://127.0.0.1:8545", max_retries=1)
        self._handler = handler
        self.calls_log: List[Tuple[str, List[Any]]] = []

    def call(
        self,
        method: str,
        params: List[Any],
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        self._req_id += 1
        self.rpc_calls += 1
        self.calls_log.append((method, list(params)))
        return self._handler(method, list(params))


class FakeGcsClient(rx.GcsHttpClient):
    """In-memory GCS stub that records every upload without touching the network."""

    def __init__(self, objects: Optional[Dict[str, bytes]] = None) -> None:
        super().__init__(token="fake-token-12345678901234567890")
        self.objects: Dict[str, bytes] = dict(objects or {})
        self.uploads: List[Tuple[str, int, str]] = []

    def read_bytes(self, gs_uri: str, allow_404: bool = False) -> Optional[bytes]:
        if gs_uri in self.objects:
            return self.objects[gs_uri]
        if allow_404:
            return None
        raise RuntimeError(f"Fake GCS 404: {gs_uri}")

    def upload_bytes(
        self,
        gs_uri: str,
        content: bytes,
        content_type: str = "application/octet-stream",
    ) -> None:
        self.objects[gs_uri] = content
        self.uploads.append((gs_uri, len(content), content_type))


# ---------------------------------------------------------------------------
# 1. Loopback Enforcement & Transport Retry Tests
# ---------------------------------------------------------------------------
class TestLoopbackRethRpc(unittest.TestCase):
    def test_loopback_urls_accepted(self) -> None:
        for url in (
            "http://127.0.0.1:8545",
            "http://localhost:8545",
            "http://[::1]:8545",
            "https://127.0.0.1:8545/rpc",
        ):
            c = rx.LoopbackRethRpc(url)
            self.assertEqual(c.rpc_url, url)

    def test_non_loopback_urls_rejected_fail_closed(self) -> None:
        for bad in (
            "",
            "https://eth-mainnet.g.alchemy.com/v2/secret",
            "http://10.0.0.5:8545",
            "http://192.168.1.10:8545",
            "http://8.8.8.8:8545",
            "ws://127.0.0.1:8546",
            "http://user:pass@127.0.0.1:8545",
            "file:///tmp/reth.ipc",
        ):
            with self.subTest(url=bad):
                with self.assertRaises(ValueError):
                    rx.LoopbackRethRpc(bad)

    def test_http_retry_and_rpc_methods(self) -> None:
        state = {"attempts": 0}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                pass

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                method = body["method"]
                state["attempts"] += 1
                if method == "eth_blockNumber" and state["attempts"] == 1:
                    self.send_response(503)
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(b"transient busy")
                    return
                if method == "eth_blockNumber":
                    resp = {"jsonrpc": "2.0", "id": body["id"], "result": "0x1980d60"}
                elif method == "eth_getStorageAt":
                    resp = {"jsonrpc": "2.0", "id": body["id"], "result": "0x" + "00" * 31 + "05"}
                elif method == "eth_getCode":
                    resp = {"jsonrpc": "2.0", "id": body["id"], "result": "0x60806040"}
                elif method == "debug_traceCallMany":
                    resp = {"jsonrpc": "2.0", "id": body["id"], "result": [[{"type": "CALL"}]]}
                else:
                    resp = {"jsonrpc": "2.0", "id": body["id"], "error": {"code": -32601, "message": "not found"}}
                raw = json.dumps(resp).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(raw)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        try:
            client = rx.LoopbackRethRpc(
                f"http://127.0.0.1:{port}", max_retries=3, retry_backoff_sec=0.01
            )
            self.assertEqual(client.eth_block_number(), 0x1980D60)
            self.assertEqual(state["attempts"], 2)  # 1 retry after 503
            self.assertTrue(client.probe())
            self.assertEqual(client.eth_get_storage_at("0x" + "aa" * 20, 0, 100), "0x" + "00" * 31 + "05")
            self.assertEqual(client.eth_get_code("0x" + "aa" * 20, 100), "0x60806040")
            self.assertEqual(
                client.debug_trace_call_many([{"transactions": []}], {"blockNumber": "0x64"}, {"tracer": "callTracer"}),
                [[{"type": "CALL"}]],
            )
            with self.assertRaises(rx.RethRpcError):
                client.call_result("nonexistent_method", [])
        finally:
            server.shutdown()
            server.server_close()


# ---------------------------------------------------------------------------
# 2. On-Chain UniV3 Reference Prices (Exact Math + Fail-Fast)
# ---------------------------------------------------------------------------
class TestFetchRefPricesOnchain(unittest.TestCase):
    def test_exact_univ3_slot0_math(self) -> None:
        sqrt_eth = _sqrt_price_x96_for_eth_usd(2543.125)
        sqrt_btc = _sqrt_price_x96_for_wbtc_eth(31.428571)
        # Pad with extra slot0 words (tick, observationIndex, etc.)
        slot0_eth = _u256_hex(sqrt_eth) + "00" * 32 * 6
        slot0_btc = _u256_hex(sqrt_btc) + "00" * 32 * 6

        def handler(method: str, params: List[Any]) -> Dict[str, Any]:
            self.assertEqual(method, "eth_call")
            tx_obj, btag = params
            self.assertEqual(tx_obj["data"], rx.UNIV3_SLOT0_SELECTOR)
            self.assertEqual(btag, hex(26742000))
            if tx_obj["to"].lower() == rx.UNIV3_WETH_USDC_500:
                return {"jsonrpc": "2.0", "id": 1, "result": slot0_eth}
            if tx_obj["to"].lower() == rx.UNIV3_WBTC_WETH_3000:
                return {"jsonrpc": "2.0", "id": 1, "result": slot0_btc}
            raise AssertionError(f"Unexpected pool {tx_obj['to']}")

        reth = FakeRethRpc(handler)
        prices = rx.fetch_ref_prices_onchain(reth, 26742000)
        self.assertAlmostEqual(prices["eth_usd"], 2543.125, places=3)
        self.assertAlmostEqual(prices["wbtc_eth"], 31.428571, places=5)

    def test_fail_fast_on_rpc_error_zero_or_invalid_hex(self) -> None:
        valid_eth = _u256_hex(_sqrt_price_x96_for_eth_usd(1800.0))
        valid_btc = _u256_hex(_sqrt_price_x96_for_wbtc_eth(28.5))

        cases = [
            ("rpc_error_usdc", {"error": {"code": -32000, "message": "missing trie node"}}, {"result": valid_btc}),
            ("rpc_error_wbtc", {"result": valid_eth}, {"error": {"code": -32000, "message": "execution reverted"}}),
            ("zero_sqrt_usdc", {"result": _u256_hex(0)}, {"result": valid_btc}),
            ("zero_sqrt_wbtc", {"result": valid_eth}, {"result": _u256_hex(0)}),
            ("empty_hex_usdc", {"result": "0x"}, {"result": valid_btc}),
            ("short_hex_wbtc", {"result": valid_eth}, {"result": "0x1234"}),
            ("non_hex_usdc", {"result": "0x" + "zz" * 32}, {"result": valid_btc}),
        ]
        for label, resp_usdc, resp_wbtc in cases:
            with self.subTest(case=label):
                def handler(method: str, params: List[Any], r1=resp_usdc, r2=resp_wbtc) -> Dict[str, Any]:
                    to_addr = params[0]["to"].lower()
                    return r1 if to_addr == rx.UNIV3_WETH_USDC_500 else r2

                reth = FakeRethRpc(handler)
                with self.assertRaises(RuntimeError):
                    rx.fetch_ref_prices_onchain(reth, 26742000)


# ---------------------------------------------------------------------------
# 3. export_block Normalization (trace_block + callTracer + Fail-Fast)
# ---------------------------------------------------------------------------
class TestExportBlock(unittest.TestCase):
    def _build_fixture_block(self) -> Tuple[Dict[str, Any], List[Dict[str, Any]], List[Dict[str, Any]], List[Dict[str, Any]]]:
        bn = 26742100
        bh = "0x" + "11" * 32
        ph = "0x" + "00" * 32
        miner = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97"
        base_fee = 10_000_000_000  # 10 gwei

        tx0_hash = "0x" + "a0" * 32
        tx1_hash = "0x" + "b1" * 32
        eoa0 = "0x" + "12" * 20
        bot0 = "0x" + "34" * 20
        pool0 = "0x" + "56" * 20
        child_addr = "0x" + "78" * 20
        created_addr = "0x" + "9a" * 20

        txs = [
            {
                "hash": tx0_hash.upper().replace("0X", "0x"),
                "transactionIndex": "0x0",
                "from": eoa0,
                "to": bot0,
                "input": "0xAABBCCDD",
                "value": hex(1_500_000_000_000_000_000),  # 1.5 ETH
                "gasPrice": hex(15_000_000_000),
            },
            {
                "hash": tx1_hash,
                "transactionIndex": "0x1",
                "from": eoa0,
                "to": None,  # contract creation
                "input": "0x60806040",
                "value": "0x0",
                "gasPrice": hex(10_000_000_000),
            },
        ]
        blk = _make_sample_block(bn, bh, ph, miner=miner, base_fee_wei=base_fee, txs=txs)

        receipts = [
            {
                "transactionHash": tx0_hash,
                "blockHash": bh,
                "transactionIndex": "0x0",
                "status": "0x1",
                "gasUsed": hex(100_000),
                "effectiveGasPrice": hex(10_000_000_000 + 1_234_567_890_123_456),  # huge exact tip > 2^53 wei
                "contractAddress": None,
                "logs": [
                    {
                        "logIndex": "0x2",
                        "address": pool0.upper().replace("0X", "0x"),
                        "topics": ["0x" + "AA" * 32],
                        "data": "0x0001",
                    },
                    {
                        "logIndex": "0x1",
                        "address": pool0,
                        "topics": ["0x" + "BB" * 32],
                        "data": "0x0002",
                    },
                ],
            },
            {
                "transactionHash": tx1_hash,
                "blockHash": bh,
                "transactionIndex": "0x1",
                "status": "0x1",
                "gasUsed": hex(50_000),
                "effectiveGasPrice": hex(8_000_000_000),  # below base_fee -> clamped priority_fee=0
                "contractAddress": created_addr,
                "logs": [],
            },
        ]

        # Deliberately out-of-order Parity traces + block reward trace + failed subtrace + suicide
        parity_traces = [
            # Block reward (no txHash) -> must be filtered out
            {
                "type": "reward",
                "action": {"author": miner, "rewardType": "block", "value": "0x0"},
                "result": None,
                "subtraces": 0,
                "traceAddress": [],
                "transactionHash": None,
            },
            # tx0 child [1] (suicide paying miner)
            {
                "type": "suicide",
                "action": {"address": bot0, "balance": hex(777), "refundAddress": miner},
                "result": None,
                "subtraces": 0,
                "traceAddress": [1],
                "transactionHash": tx0_hash,
            },
            # tx0 child [0, 0] (succeeded inside failed parent [0])
            {
                "type": "call",
                "action": {
                    "callType": "staticcall",
                    "from": pool0,
                    "to": child_addr,
                    "input": "0x12345678",
                    "value": "0x0",
                },
                "result": {"output": "0x01"},
                "subtraces": 0,
                "traceAddress": [0, 0],
                "transactionHash": tx0_hash,
            },
            # tx0 child [0] (reverted subtrace!)
            {
                "type": "call",
                "action": {
                    "callType": "call",
                    "from": bot0,
                    "to": pool0,
                    "input": "0xdeadbeef",
                    "value": "0x0",
                },
                "error": "Reverted",
                "result": None,
                "subtraces": 1,
                "traceAddress": [0],
                "transactionHash": tx0_hash,
            },
            # tx0 root []
            {
                "type": "call",
                "action": {
                    "callType": "call",
                    "from": eoa0,
                    "to": bot0,
                    "input": "0xaabbccdd",
                    "value": hex(1_500_000_000_000_000_000),
                },
                "result": {"output": "0x"},
                "subtraces": 2,
                "traceAddress": [],
                "transactionHash": tx0_hash,
            },
            # tx1 create root []
            {
                "type": "create",
                "action": {
                    "from": eoa0,
                    "init": "0x60806040",
                    "value": "0x0",
                },
                "result": {"address": created_addr, "code": "0x6000"},
                "subtraces": 0,
                "traceAddress": [],
                "transactionHash": tx1_hash,
            },
        ]

        # Equivalent callTracer payload
        call_tracer_traces = [
            {
                "txHash": tx0_hash,
                "result": {
                    "type": "CALL",
                    "from": eoa0,
                    "to": bot0,
                    "value": hex(1_500_000_000_000_000_000),
                    "input": "0xaabbccdd",
                    "output": "0x",
                    "calls": [
                        {
                            "type": "CALL",
                            "from": bot0,
                            "to": pool0,
                            "value": "0x0",
                            "input": "0xdeadbeef",
                            "error": "execution reverted",
                            "calls": [
                                {
                                    "type": "STATICCALL",
                                    "from": pool0,
                                    "to": child_addr,
                                    "value": "0x0",
                                    "input": "0x12345678",
                                    "output": "0x01",
                                }
                            ],
                        },
                        {
                            "type": "SELFDESTRUCT",
                            "from": bot0,
                            "to": miner,
                            "value": hex(777),
                        },
                    ],
                },
            },
            {
                "txHash": tx1_hash,
                "result": {
                    "type": "CREATE2",
                    "from": eoa0,
                    "to": created_addr,
                    "value": "0x0",
                    "input": "0x60806040",
                    "output": "0x6000",
                },
            },
        ]

        return blk, receipts, parity_traces, call_tracer_traces

    def test_export_block_trace_block_and_call_tracer_parity(self) -> None:
        blk, receipts, parity_traces, call_tracer_traces = self._build_fixture_block()

        def handler_parity(method: str, params: List[Any]) -> Dict[str, Any]:
            if method == "eth_getBlockByNumber":
                return {"result": blk}
            if method == "eth_getBlockReceipts":
                return {"result": receipts}
            if method == "trace_block":
                return {"result": parity_traces}
            raise AssertionError(f"Unexpected method {method}")

        def handler_calltracer(method: str, params: List[Any]) -> Dict[str, Any]:
            if method == "eth_getBlockByNumber":
                return {"result": blk}
            if method == "eth_getBlockReceipts":
                return {"result": receipts}
            if method == "trace_block":
                return {"error": {"code": -32601, "message": "Method not found"}}
            if method == "debug_traceBlockByNumber":
                return {"result": call_tracer_traces}
            raise AssertionError(f"Unexpected method {method}")

        exp_parity = rx.export_block(FakeRethRpc(handler_parity), 26742100)
        exp_ct = rx.export_block(FakeRethRpc(handler_calltracer), 26742100)

        self.assertEqual(exp_parity["block_meta"]["trace_source"], "trace_block")
        self.assertEqual(exp_ct["block_meta"]["trace_source"], "callTracer")
        # Both trace backends must normalize to IDENTICAL rows!
        self.assertEqual(exp_parity["rows"], exp_ct["rows"])

        meta = exp_parity["block_meta"]
        self.assertEqual(meta["block_number"], 26742100)
        self.assertEqual(meta["tx_count"], 2)
        self.assertEqual(meta["succeeded_txs"], 2)
        self.assertEqual(meta["base_fee_wei"], 10_000_000_000)

        r0, r1 = exp_parity["rows"]
        # Decimal wei values
        self.assertEqual(r0["value"], "1500000000000000000")
        # Priority fee & base gas cost math
        self.assertEqual(r0["gas_used"], 100_000)
        self.assertEqual(r0["base_gas_cost_wei"], 100_000 * 10_000_000_000)
        self.assertEqual(r0["priority_fee_wei"], 100_000 * 1_234_567_890_123_456)
        # Clamped priority fee when effectiveGasPrice < baseFee
        self.assertEqual(r1["priority_fee_wei"], 0)
        self.assertIsNone(r1["to_address"])
        self.assertEqual(r1["contract_address"], "0x" + "9a" * 20)

        # Logs sorted by log_index ascending and lowercased
        self.assertEqual([lg["log_index"] for lg in r0["logs"]], [1, 2])
        self.assertEqual(r0["logs"][1]["topics"], ["0x" + "aa" * 32])

        # Traces ordered in DFS preorder with failed subtrace status=0 preserved
        self.assertEqual([t["trace_address"] for t in r0["traces"]], ["", "0", "0,0", "1"])
        self.assertEqual(r0["traces"][0]["status"], 1)
        self.assertEqual(r0["traces"][0]["subtraces"], 2)
        self.assertEqual(r0["traces"][1]["status"], 0)  # failed subtrace!
        self.assertIsNone(r0["traces"][1]["output"])
        self.assertEqual(r0["traces"][2]["status"], 1)  # child inside failed subtrace kept
        self.assertEqual(r0["traces"][2]["call_type"], "staticcall")
        self.assertEqual(r0["traces"][3]["trace_type"], "suicide")
        self.assertIsNone(r0["traces"][3]["call_type"])
        self.assertIsNone(r0["traces"][3]["input"])
        self.assertIsNone(r0["traces"][3]["output"])
        self.assertEqual(r0["traces"][3]["value"], "777")

        # Create trace normalized
        self.assertEqual(r1["traces"][0]["trace_type"], "create")
        self.assertIsNone(r1["traces"][0]["call_type"])
        self.assertEqual(r1["traces"][0]["to_address"], "0x" + "9a" * 20)
        self.assertEqual(r1["traces"][0]["output"], "0x6000")

    def test_missing_pruned_receipts_fail_fast(self) -> None:
        blk, receipts, parity_traces, _ = self._build_fixture_block()

        # Case 1: eth_getBlockReceipts returns null (pruned)
        def handler_null(method: str, params: List[Any]) -> Dict[str, Any]:
            if method == "eth_getBlockByNumber":
                return {"result": blk}
            if method == "eth_getBlockReceipts":
                return {"result": None}
            return {"result": parity_traces}

        with self.assertRaises(rx.RethRpcError):
            rx.export_block(FakeRethRpc(handler_null), 26742100)

        # Case 2: eth_getBlockReceipts returns fewer receipts than block txs
        def handler_short(method: str, params: List[Any]) -> Dict[str, Any]:
            if method == "eth_getBlockByNumber":
                return {"result": blk}
            if method == "eth_getBlockReceipts":
                return {"result": receipts[:1]}
            return {"result": parity_traces}

        with self.assertRaises(RuntimeError):
            rx.export_block(FakeRethRpc(handler_short), 26742100)

    def test_empty_block_exports_cleanly(self) -> None:
        blk = _make_sample_block(26742101, "0x" + "22" * 32, "0x" + "11" * 32, txs=[])

        def handler(method: str, params: List[Any]) -> Dict[str, Any]:
            if method == "eth_getBlockByNumber":
                return {"result": blk}
            if method == "eth_getBlockReceipts":
                return {"result": []}
            if method == "trace_block":
                return {"result": []}
            raise AssertionError(method)

        exp = rx.export_block(FakeRethRpc(handler), 26742101)
        self.assertEqual(exp["block_meta"]["tx_count"], 0)
        self.assertEqual(exp["block_meta"]["succeeded_txs"], 0)
        self.assertEqual(exp["rows"], [])


# ---------------------------------------------------------------------------
# 4. DuckDB ZSTD Parquet Roundtrip & Exact Schema Verification
# ---------------------------------------------------------------------------
class TestDuckDbParquetRoundtrip(unittest.TestCase):
    def test_exact_v1_schema_zstd_shard_index_and_roundtrip(self) -> None:
        tb = TestExportBlock()
        blk0, receipts0, parity0, _ = tb._build_fixture_block()
        blk1 = _make_sample_block(
            26742101, "0x" + "22" * 32, "0x" + "11" * 32, timestamp=1798620012, txs=[]
        )

        def handler(method: str, params: List[Any]) -> Dict[str, Any]:
            bn = int(params[0], 16)
            if bn == 26742100:
                if method == "eth_getBlockByNumber":
                    return {"result": blk0}
                if method == "eth_getBlockReceipts":
                    return {"result": receipts0}
                if method == "trace_block":
                    return {"result": parity0}
            elif bn == 26742101:
                if method == "eth_getBlockByNumber":
                    return {"result": blk1}
                if method == "eth_getBlockReceipts":
                    return {"result": []}
                if method == "trace_block":
                    return {"result": []}
            raise AssertionError((method, params))

        reth = FakeRethRpc(handler)
        with tempfile.TemporaryDirectory(prefix="test-reth-exporter-") as td:
            summary = rx.export_block_range(
                reth=reth,
                from_block=26742100,
                to_block=26742101,
                out_dir=td,
                shards_target=2,
                write_receipts_companion=True,
            )
            self.assertEqual(summary["blocks_exported"], 2)
            self.assertEqual(summary["transactions"], 2)
            self.assertEqual(summary["empty_blocks"], 1)
            self.assertEqual(summary["file_count"], 2)

            # Segment directory must contain ONLY part-*.parquet and _shard-index.json
            seg_dir = os.path.join(td, "delta-26742100-26742101")
            seg_files = sorted(os.listdir(seg_dir))
            self.assertEqual(
                seg_files,
                ["_shard-index.json", "part-000000000000.parquet", "part-000000000001.parquet"],
            )

            # Verify manifest.json structure and index SHA-256
            with open(os.path.join(td, "manifest.json"), "r", encoding="utf-8") as fh:
                manifest = json.load(fh)
            self.assertEqual(manifest["format"], "ethereum-parquet-trace-store/v1")
            self.assertEqual(manifest["chainId"], 1)
            self.assertEqual(manifest["window"]["fromBlock"], 26742100)
            self.assertEqual(manifest["window"]["toBlock"], 26742101)
            self.assertEqual(manifest["window"]["transactions"], "2")
            self.assertEqual(manifest["empty"], [{"block": 26742101, "hash": "0x" + "22" * 32}])

            with open(os.path.join(seg_dir, "_shard-index.json"), "rb") as fh:
                idx_bytes = fh.read()
            self.assertEqual(
                hashlib.sha256(idx_bytes).hexdigest(), manifest["segments"][0]["indexSha256"]
            )
            idx_entries = json.loads(idx_bytes.decode("utf-8"))
            self.assertEqual(sum(e["rows"] for e in idx_entries), 2)

            # Verify EXACT DuckDB DESCRIBE schema + ZSTD compression on every shard!
            for fname in ("part-000000000000.parquet", "part-000000000001.parquet"):
                pq_path = os.path.join(seg_dir, fname)
                desc_out = subprocess.check_output(
                    [
                        rx.DEFAULT_DUCKDB_BIN,
                        "-json",
                        "-c",
                        f"SELECT column_name, column_type FROM (DESCRIBE SELECT * FROM read_parquet('{pq_path}'));",
                    ],
                    text=True,
                )
                actual_schema = [(row["column_name"], row["column_type"]) for row in json.loads(desc_out)]
                self.assertEqual(actual_schema, list(rx.PARQUET_DUCKDB_SCHEMA))

                comp_out = subprocess.check_output(
                    [
                        rx.DEFAULT_DUCKDB_BIN,
                        "-json",
                        "-c",
                        f"SELECT DISTINCT compression FROM parquet_metadata('{pq_path}');",
                    ],
                    text=True,
                )
                compressions = {row["compression"] for row in json.loads(comp_out)}
                self.assertEqual(compressions, {"ZSTD"})

            # Verify lossless load_parquet_blocks roundtrip (0 Reth RPC calls!)
            loaded = rx.load_parquet_blocks(td)
            self.assertEqual(len(loaded), 2)
            self.assertEqual(loaded[0]["block_meta"]["block_number"], 26742100)
            self.assertEqual(loaded[1]["block_meta"]["block_number"], 26742101)
            self.assertEqual(len(loaded[0]["rows"]), 2)
            self.assertEqual(len(loaded[1]["rows"]), 0)
            self.assertEqual(loaded[0]["rows"][0]["priority_fee_wei"], 100_000 * 1_234_567_890_123_456)
            self.assertEqual(loaded[0]["rows"][0]["traces"][1]["status"], 0)
            self.assertEqual(loaded[0]["rows"][0]["traces"][3]["trace_type"], "suicide")

    def test_sync_parquet_gap_warning_dry_run_and_local_out(self) -> None:
        tb = TestExportBlock()
        blk0, receipts0, parity0, _ = tb._build_fixture_block()

        # Fake GCS manifest lagging 30,000 blocks behind Reth head
        lagging_manifest = {
            "format": "ethereum-parquet-trace-store/v1",
            "chainId": 1,
            "storeUri": "gs://test-bucket/store",
            "window": {
                "chainId": 1,
                "fromBlock": 26700000,
                "toBlock": 26708422,
                "firstTime": "2026-12-24T16:00:11.000000Z",
                "lastTime": "2026-12-25T15:59:59.000000Z",
                "headHash": "0x" + "99" * 32,
                "transactions": "1000",
            },
            "empty": [],
            "segments": [],
            "updatedAt": "2026-12-25T16:00:00.000000Z",
        }
        fake_gcs = FakeGcsClient(
            {"gs://test-bucket/store/manifest.json": json.dumps(lagging_manifest).encode("utf-8")}
        )

        def handler(method: str, params: List[Any]) -> Dict[str, Any]:
            if method == "eth_blockNumber":
                return {"result": hex(26742200)}
            if method == "eth_getBlockByNumber":
                return {"result": blk0}
            if method == "eth_getBlockReceipts":
                return {"result": receipts0}
            if method == "trace_block":
                return {"result": parity0}
            raise AssertionError((method, params))

        reth = FakeRethRpc(handler)

        # 1. --dry-run warns cleanly on retention gap, exits cleanly, 0 GCS uploads
        plan = rx.sync_parquet_store(
            reth=reth,
            parquet_store="gs://test-bucket/store",
            dry_run=True,
            gcs=fake_gcs,
        )
        self.assertEqual(plan["status"], "dry_run_retention_gap")
        self.assertFalse(plan["would_upload"])
        self.assertGreater(plan["lag_blocks"], 0)
        self.assertEqual(fake_gcs.uploads, [])

        # 2. Non-dry-run without --allow-gap or --from-block fails fast!
        with self.assertRaises(RuntimeError):
            rx.sync_parquet_store(
                reth=reth,
                parquet_store="gs://test-bucket/store",
                dry_run=False,
                gcs=fake_gcs,
            )
        self.assertEqual(fake_gcs.uploads, [])

        # 3. --local-out-dir with explicit --from-block/--to-block writes locally & 0 GCS uploads!
        with tempfile.TemporaryDirectory(prefix="test-sync-local-") as td:
            res = rx.sync_parquet_store(
                reth=reth,
                parquet_store="gs://test-bucket/store",
                from_block=26742100,
                to_block=26742100,
                local_out_dir=td,
                dry_run=False,
                gcs=fake_gcs,
            )
            self.assertEqual(res["status"], "exported_local")
            self.assertFalse(res["uploaded_to_gcs"])
            self.assertEqual(fake_gcs.uploads, [])
            self.assertTrue(os.path.isfile(os.path.join(td, "manifest.json")))
            self.assertTrue(os.path.isfile(os.path.join(td, "delta-26742100-26742100", "_shard-index.json")))


# ---------------------------------------------------------------------------
# 5. Systemd Unit Installer Safety Test (Isolated Temp Dir ONLY)
# ---------------------------------------------------------------------------
class TestInstallSystemdUnitScript(unittest.TestCase):
    def test_dry_run_apply_and_rollback_in_temp_dir(self) -> None:
        installer = os.path.join(SCRIPTS_DIR, "install-reth-parquet-sync-unit.sh")
        repo_root = os.path.abspath(os.path.join(SCRIPTS_DIR, ".."))
        with tempfile.TemporaryDirectory(prefix="test-unit-install-") as td:
            unit_path = os.path.join(td, "mev-parquet-daily-sync.service")
            backup_path = unit_path + ".bak-pre-reth-exporter"
            original_content = (
                "[Unit]\nDescription=Old TS sync\n\n[Service]\n"
                "Environment=MEV_ALLOW_BIGQUERY_PARQUET_SYNC=1\n"
                "ExecStart=/usr/local/bin/node sql-incremental-window-cli.ts\n"
            )
            with open(unit_path, "w", encoding="utf-8") as fh:
                fh.write(original_content)

            # 1. --dry-run does not modify unit
            out_dry = subprocess.check_output(
                [installer, "--dry-run", "--unit-path", unit_path, "--repo-dir", repo_root],
                text=True,
            )
            proposed_section = out_dry.split("=== Unified diff", 1)[0]
            self.assertIn("reth_exporter.py sync-parquet", proposed_section)
            self.assertNotIn("BIGQUERY", proposed_section)
            self.assertNotIn("sql-incremental-window-cli.ts", proposed_section)
            with open(unit_path, "r", encoding="utf-8") as fh:
                self.assertEqual(fh.read(), original_content)
            self.assertFalse(os.path.exists(backup_path))

            # 2. --apply backs up original and writes new unit (with --no-systemctl)
            subprocess.check_call(
                [
                    installer,
                    "--apply",
                    "--no-systemctl",
                    "--unit-path",
                    unit_path,
                    "--backup-path",
                    backup_path,
                    "--repo-dir",
                    repo_root,
                ]
            )
            self.assertTrue(os.path.isfile(backup_path))
            with open(backup_path, "r", encoding="utf-8") as fh:
                self.assertEqual(fh.read(), original_content)
            with open(unit_path, "r", encoding="utf-8") as fh:
                new_content = fh.read()
            self.assertIn("reth_exporter.py sync-parquet", new_content)
            self.assertIn("http://127.0.0.1:8545", new_content)
            self.assertNotIn("sql-incremental-window-cli.ts", new_content)
            self.assertNotIn("MEV_ALLOW_BIGQUERY_PARQUET_SYNC", new_content)

            # 3. --rollback restores exact original content
            subprocess.check_call(
                [
                    installer,
                    "--rollback",
                    "--no-systemctl",
                    "--unit-path",
                    unit_path,
                    "--backup-path",
                    backup_path,
                ]
            )
            with open(unit_path, "r", encoding="utf-8") as fh:
                self.assertEqual(fh.read(), original_content)

            # 4. Non-loopback --reth-rpc rejected
            proc = subprocess.run(
                [installer, "--dry-run", "--unit-path", unit_path, "--reth-rpc", "https://eth-mainnet.g.alchemy.com/v2/x"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)


if __name__ == "__main__":
    unittest.main()
