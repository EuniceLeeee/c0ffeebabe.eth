#!/usr/bin/env python3
"""
Unit tests for `scripts/competitor_classifier.py`:
  - Census v3 strict 12-bucket classification (standard atomic, Form A passive treasury,
    Form C same-block cross-tx loop, unpaired UniV3/V4 LP rejection, CoW/liquidation/
    0x41ff/direct-miner-tip/Seaport isolation, retail fast path, failed-ancestor subtree
    pruning, exact tolerances, arbitrary-precision >1e38 uint256 int math, 0-wei assertion)
  - Protocol-derived PropAMM (`0x9908fc8b`, `0xe24f0884`, `PROPAMM_TOPIC`) & CP-0
    `U_victim` (gap 1..3) / `U_propamm` / `U_public_other` attribution with ZERO hardcoded
    maker pool addresses and ZERO hardcoded reference price fallbacks
  - Singleton `<pool_address>:<pool_id>` canonical pool formatting (UniV4, Balancer V2, Ekubo)
  - Rust JSON policy loader (`venues/selector-native/*`) + 6-tier call-tree gap classification
  - Per-block cache atomic write & 0-RPC hit idempotency (`competitor-block/v1`)
  - Multi-block `aggregate_census` + Form B Union-Find `(bot, eoa)` team clustering
"""

from __future__ import annotations

import gzip
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS_DIR = Path(__file__).resolve().parent.parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import competitor_classifier as cc  # noqa: E402


# ---------------------------------------------------------------------------
# Deterministic Synthetic Test Builders
# ---------------------------------------------------------------------------
MINER = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97"  # Titan (observational builder label)
EOA_1 = "0x1111111111111111111111111111111111111111"
EOA_2 = "0x2222222222222222222222222222222222222222"
EOA_3 = "0x3333333333333333333333333333333333333333"
BOT_1 = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
BOT_2 = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
TREASURY = "0x7777777777777777777777777777777777777777"
POOL_A = "0x1000000000000000000000000000000000000001"
POOL_B = "0x2000000000000000000000000000000000000002"
POOL_C = "0x3000000000000000000000000000000000000003"
PROP_POOL = "0x4000000000000000000000000000000000000004"
WRAPPER_ADDR = "0x5000000000000000000000000000000000000005"
ROUTER_ADDR = "0x6000000000000000000000000000000000000006"
HOOK_ADDR = "0x8000000000000000000000000000000000000008"
UNKNOWN_VENUE = "0x9000000000000000000000000000000000000009"
USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
TOKEN_X = "0xdeadbeef00000000000000000000000000000001"
TOKEN_Y = "0xdeadbeef00000000000000000000000000000002"

REF_PRICES = {"eth_usd": 2500.0, "wbtc_eth": 30.0}


def _pad_addr(addr: str) -> str:
    return "0x" + ("0" * 24) + addr.lower().replace("0x", "")


def _u256_hex(val: int) -> str:
    return "0x" + f"{val:064x}"


def _transfer_log(token: str, frm: str, to: str, amount: int, log_index: int = 0) -> dict:
    return {
        "log_index": log_index,
        "log_address": token.lower(),
        "topics": [cc.TRANSFER_TOPIC, _pad_addr(frm), _pad_addr(to)],
        "data": _u256_hex(amount),
    }


def _weth_deposit_log(dst: str, amount: int, log_index: int = 0) -> dict:
    return {
        "log_index": log_index,
        "log_address": cc.WETH,
        "topics": [cc.WETH_DEPOSIT_TOPIC, _pad_addr(dst)],
        "data": _u256_hex(amount),
    }


def _weth_withdraw_log(src: str, amount: int, log_index: int = 0) -> dict:
    return {
        "log_index": log_index,
        "log_address": cc.WETH,
        "topics": [cc.WETH_WITHDRAW_TOPIC, _pad_addr(src)],
        "data": _u256_hex(amount),
    }


def _swap_log(pool: str, topic0: str = cc.UNIV2_SWAP_TOPIC, extra_topics=None, data: str = "0x", log_index: int = 0) -> dict:
    topics = [topic0] + list(extra_topics or [])
    return {
        "log_index": log_index,
        "log_address": pool.lower(),
        "topics": topics,
        "data": data,
    }


def _trace(
    trace_address: str,
    frm: str,
    to: str,
    value: int = 0,
    inp: str = "0x",
    call_type: str = "call",
    trace_type: str = "call",
    status: int = 1,
    subtraces: int = 0,
) -> dict:
    return {
        "trace_address": trace_address,
        "trace_type": trace_type,
        "call_type": call_type if trace_type == "call" else None,
        "status": status,
        "from_address": frm.lower() if frm else "",
        "to_address": to.lower() if to else None,
        "input": inp,
        "output": "0x",
        "value": str(value),
        "subtraces": subtraces,
    }


def _make_tx(
    tx_index: int,
    tx_hash: str,
    frm: str,
    to: str | None,
    traces: list,
    logs: list,
    *,
    inp: str = "0x12345678",
    value: int = 0,
    priority_fee_wei: int = 0,
    gas_used: int = 150_000,
    base_fee_wei: int = 10_000_000_000,
    receipt_status: int = 1,
    block_number: int = 26742000,
) -> dict:
    eff_gp = base_fee_wei + (priority_fee_wei // gas_used if gas_used > 0 else 0)
    return {
        "tx_hash": tx_hash,
        "block_hash": "0x" + "ab" * 32,
        "block_number": block_number,
        "transaction_index": tx_index,
        "receipt_status": receipt_status,
        "from_address": frm.lower(),
        "to_address": to.lower() if to else None,
        "input": inp,
        "value": str(value),
        "trace_rows_present": True,
        "traces": traces,
        "logs": logs,
        "gas_used": gas_used,
        "effective_gas_price_wei": eff_gp,
        "base_gas_cost_wei": gas_used * base_fee_wei,
        "priority_fee_wei": priority_fee_wei,
        "miner": MINER,
        "base_fee_wei": base_fee_wei,
    }


def _make_block(rows: list, block_number: int = 26742000, miner: str = MINER) -> dict:
    norm_rows = []
    for r in rows:
        rc = dict(r)
        rc["block_number"] = block_number
        rc["miner"] = miner.lower()
        norm_rows.append(rc)
    return {
        "block_meta": {
            "block_number": block_number,
            "block_hash": "0x" + "ab" * 32,
            "parent_hash": "0x" + "cd" * 32,
            "miner": miner.lower(),
            "extra_data": "0x546974616e",  # "Titan"
            "timestamp": 1798600000,
            "timestamp_iso": "2026-12-30T03:06:40Z",
            "base_fee_wei": 10_000_000_000,
            "gas_used": 15_000_000,
            "gas_limit": 30_000_000,
            "tx_count": len(norm_rows),
            "succeeded_txs": sum(1 for r in norm_rows if int(r.get("receipt_status", 0)) == 1),
            "trace_source": "trace_block",
        },
        "rows": norm_rows,
    }


def _make_standard_atomic_tx(
    tx_index: int,
    tx_hash: str,
    *,
    eoa: str = EOA_1,
    bot: str = BOT_1,
    pool1: str = POOL_A,
    pool2: str = POOL_B,
    coinbase_wei: int = 5 * 10**15,
    priority_fee_wei: int = 0,
    profit_weth: int = 10 * 10**15,
    with_uni_cb: bool = True,
    extra_traces: list | None = None,
    extra_logs: list | None = None,
    topic1: str = cc.UNIV2_SWAP_TOPIC,
    topic2: str = cc.UNIV3_SWAP_TOPIC,
    extra_topics1: list | None = None,
    extra_topics2: list | None = None,
) -> dict:
    """Build a valid single-tx atomic standard WETH-TOKEN_X-WETH arb."""
    traces = [
        _trace("", eoa, bot, value=0, inp="0xaaaaaaaa", subtraces=3),
        _trace("0", bot, pool1, value=0, inp="0x022c0d9f" + "00" * 32),
        _trace("1", bot, pool2, value=0, inp="0x128acb08" + "00" * 32),
    ]
    if with_uni_cb:
        traces.append(_trace("1,0", pool2, bot, value=0, inp="0xfa461e33" + "00" * 32))
    if coinbase_wei > 0:
        traces.append(_trace("2", cc.WETH, bot, value=coinbase_wei, inp="0x"))
        traces.append(_trace("3", bot, MINER, value=coinbase_wei, inp="0x"))
    if extra_traces:
        traces.extend(extra_traces)

    logs = [
        _transfer_log(cc.WETH, bot, pool1, 10**18, 0),
        _transfer_log(TOKEN_X, pool1, bot, 2000 * 10**6, 1),
        _swap_log(pool1, topic1, extra_topics1, log_index=2),
        _transfer_log(TOKEN_X, bot, pool2, 2000 * 10**6, 3),
        _transfer_log(cc.WETH, pool2, bot, 10**18 + profit_weth, 4),
        _swap_log(pool2, topic2, extra_topics2, log_index=5),
    ]
    if coinbase_wei > 0:
        logs.append(_weth_withdraw_log(bot, coinbase_wei, 6))
    if extra_logs:
        logs.extend(extra_logs)

    return _make_tx(
        tx_index, tx_hash, eoa, bot, traces, logs,
        inp="0xaaaaaaaa", priority_fee_wei=priority_fee_wei,
    )


def _policy_with_basic_venues() -> dict:
    p = cc.make_empty_policy()
    p["enabled_selectors"] = {
        "0x022c0d9f": {"selector": "0x022c0d9f", "domain": "swap", "status": "enabled"},
        "0x128acb08": {"selector": "0x128acb08", "domain": "swap", "status": "enabled"},
        "0x9908fc8b": {"selector": "0x9908fc8b", "domain": "swap", "status": "enabled"},
        "0xe24f0884": {"selector": "0xe24f0884", "domain": "swap", "status": "enabled"},
    }
    p["disabled_selectors"] = {
        "0x0e08bda6": {"selector": "0x0e08bda6", "domain": "protocol", "status": "disabled"},
    }
    p["funding_selectors"] = {
        "0x5c38449e": {"selector": "0x5c38449e", "domain": "funding", "status": "enabled"},
    }
    p["known_venue_selectors"] = set(p["enabled_selectors"]) | set(p["funding_selectors"])
    p["wrapper_targets"] = {WRAPPER_ADDR}
    p["wrapper_targets_by_address"] = {WRAPPER_ADDR: {"0x9908fc8b"}}
    p["stateless_routers"] = {ROUTER_ADDR}
    p["internal_sub_selectors"] = {"0x7c6c84af", "0x171755b1"}
    p["internal_sub_selectors_by_family"] = {
        "0x9908fc8b": {"0x7c6c84af"},
        "0xe24f0884": {"0x171755b1"},
    }
    p["covered_targets"] = {
        POOL_A: {"0x022c0d9f"},
        POOL_B: {"0x128acb08"},
        POOL_C: {"0x128acb08"},
    }
    p["shared_singletons"] = cc.SHARED_SINGLETONS | frozenset({ROUTER_ADDR})
    return p


# ---------------------------------------------------------------------------
# Test Suite
# ---------------------------------------------------------------------------
class TestCensusV3All12BucketsAndConservation(unittest.TestCase):
    def test_all_12_l1_buckets_and_zero_wei_conservation(self) -> None:
        """One block containing every single one of the 12 mutually exclusive L1 buckets."""
        policy = _policy_with_basic_venues()
        rows = []

        # 0. BUILDER_INTERNAL_FUNDING_0x41ff
        rows.append(_make_tx(
            0, "0x" + "00" * 31 + "01", EOA_1, None,
            traces=[
                _trace("", EOA_1, "0x0000000000000000000000000000000000009999", value=10**16, inp="0x41ff", trace_type="create"),
                _trace("0", "0x0000000000000000000000000000000000009999", MINER, value=10**16, trace_type="suicide"),
            ],
            logs=[], inp="0x41ff0000", value=10**16, priority_fee_wei=0,
        ))

        # 1. DIRECT_EOA_MINER_TIP
        rows.append(_make_tx(
            1, "0x" + "00" * 31 + "02", EOA_1, MINER,
            traces=[_trace("", EOA_1, MINER, value=2 * 10**15, inp="0x")],
            logs=[], inp="0x", value=2 * 10**15, priority_fee_wei=10**14,
        ))

        # 2. INTENT_SOLVER_SETTLEMENT (CoW Settlement via wrapper emitting CoW log)
        rows.append(_make_tx(
            2, "0x" + "00" * 31 + "03", EOA_1, BOT_2,
            traces=[
                _trace("", EOA_1, BOT_2, inp="0x13d79a0b"),
                _trace("0", BOT_2, MINER, value=3 * 10**15),
            ],
            logs=[{"log_index": 0, "log_address": cc.COW_SETTLEMENT, "topics": ["0x" + "11" * 32], "data": "0x"}],
            inp="0x13d79a0b", priority_fee_wei=0,
        ))

        # 3. LENDING_LIQUIDATION (Aave liquidationCall 0x00a718a9)
        rows.append(_make_tx(
            3, "0x" + "00" * 31 + "04", EOA_1, BOT_1,
            traces=[
                _trace("", EOA_1, BOT_1, inp="0xdeadbeef"),
                _trace("0", BOT_1, "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2", inp="0x00a718a9" + "00" * 32),
                _trace("1", BOT_1, MINER, value=4 * 10**15),
            ],
            logs=[_transfer_log(cc.WETH, POOL_A, BOT_1, 10**16, 0)],
            priority_fee_wei=5 * 10**14,
        ))

        # 4. SINGLE_TX_ATOMIC_STANDARD (COINBASE_ONLY)
        rows.append(_make_standard_atomic_tx(
            4, "0x" + "00" * 31 + "05", coinbase_wei=5 * 10**15, priority_fee_wei=0,
        ))

        # 5. SINGLE_TX_ATOMIC_TREASURY (Form A treasury-rescued: bot sends all USDC profit to cold TREASURY!)
        rows.append(_make_tx(
            5, "0x" + "00" * 31 + "06", EOA_1, BOT_1,
            traces=[
                _trace("", EOA_1, BOT_1, inp="0xaaaaaaaa"),
                _trace("0", BOT_1, POOL_A, inp="0x022c0d9f" + "00" * 32),
                _trace("1", BOT_1, POOL_B, inp="0x128acb08" + "00" * 32),
            ],
            logs=[
                # Bot borrows/spends 1000 USDC from its own balance, sends 1050 USDC profit+principal straight to TREASURY!
                # Without TREASURY, core_actors has -1000 USDC (neg_cnt=1, fails conservation!).
                # With TREASURY in exp_actors, net = +50 USDC strictly conserved!
                _transfer_log(USDC, BOT_1, POOL_A, 1000 * 10**6, 0),
                _transfer_log(TOKEN_X, POOL_A, BOT_1, 500 * 10**18, 1),
                _swap_log(POOL_A, cc.UNIV2_SWAP_TOPIC, log_index=2),
                _transfer_log(TOKEN_X, BOT_1, POOL_B, 500 * 10**18, 3),
                _transfer_log(USDC, POOL_B, BOT_1, 1050 * 10**6, 4),
                _swap_log(POOL_B, cc.UNIV3_SWAP_TOPIC, log_index=5),
                _transfer_log(USDC, BOT_1, TREASURY, 1050 * 10**6, 6),
            ],
            priority_fee_wei=2 * 10**15,
        ))

        # 6 & 7. CROSS_TX_MULTI_EOA_LOOP (Form C: zero-bribe frontrun + bribed backrun -> L0 leg promoted!)
        # Leg A (tx 6): zero-bribe buys 1000 TOKEN_Y spending 1 WETH on POOL_C
        rows.append(_make_tx(
            6, "0x" + "00" * 31 + "07", EOA_2, BOT_2,
            traces=[_trace("", EOA_2, BOT_2, inp="0x11111111")],
            logs=[
                _transfer_log(cc.WETH, BOT_2, POOL_C, 10**18, 0),
                _transfer_log(TOKEN_Y, POOL_C, BOT_2, 1000 * 10**18, 1),
                _swap_log(POOL_C, cc.UNIV2_SWAP_TOPIC, log_index=2),
            ],
            priority_fee_wei=0,
        ))
        # Leg B (tx 7): different EOA on same BOT_2 sells 1000 TOKEN_Y for 1.05 WETH on POOL_C + coinbase bribe
        rows.append(_make_tx(
            7, "0x" + "00" * 31 + "08", EOA_3, BOT_2,
            traces=[
                _trace("", EOA_3, BOT_2, inp="0x22222222"),
                _trace("0", cc.WETH, BOT_2, value=2 * 10**16),
                _trace("1", BOT_2, MINER, value=2 * 10**16),
            ],
            logs=[
                _transfer_log(TOKEN_Y, BOT_2, POOL_C, 1000 * 10**18, 0),
                _transfer_log(cc.WETH, POOL_C, BOT_2, 105 * 10**16, 1),
                _swap_log(POOL_C, cc.UNIV2_SWAP_TOPIC, log_index=2),
                _weth_withdraw_log(BOT_2, 2 * 10**16, 3),
            ],
            priority_fee_wei=0,
        ))

        # 8. LP_COLLECT_OR_KEEPER_DUMP (unpaired UniV3 Burn/Collect without Mint)
        rows.append(_make_tx(
            8, "0x" + "00" * 31 + "09", EOA_1, BOT_1,
            traces=[
                _trace("", EOA_1, BOT_1, inp="0x33333333"),
                _trace("0", BOT_1, MINER, value=10**15),
            ],
            logs=[
                _swap_log(POOL_A, cc.UNIV2_SWAP_TOPIC, log_index=0),
                _swap_log(POOL_B, cc.UNIV3_SWAP_TOPIC, log_index=1),
                {"log_index": 2, "log_address": POOL_B, "topics": ["0x70935338e69775456a85ddef226c395fb668b63fa0115f5f20610b388e6ca9c0"], "data": "0x"},
                _transfer_log(cc.WETH, POOL_B, BOT_1, 5 * 10**15, 3),
            ],
            priority_fee_wei=0,
        ))

        # 9. NON_ATOMIC_UNCLOSED_MULTI (2 swaps, net negative USDC)
        rows.append(_make_tx(
            9, "0x" + "00" * 31 + "0a", EOA_1, BOT_1,
            traces=[
                _trace("", EOA_1, BOT_1, inp="0x44444444"),
                _trace("0", BOT_1, POOL_A, inp="0x022c0d9f" + "00" * 32),
                _trace("1", BOT_1, POOL_B, inp="0x128acb08" + "00" * 32),
            ],
            logs=[
                _transfer_log(USDC, BOT_1, POOL_A, 500 * 10**6, 0),
                _transfer_log(TOKEN_Y, POOL_A, POOL_B, 250 * 10**18, 1),
                _swap_log(POOL_A, cc.UNIV2_SWAP_TOPIC, log_index=2),
                _swap_log(POOL_B, cc.UNIV3_SWAP_TOPIC, log_index=3),
                _transfer_log(TOKEN_X, POOL_B, BOT_1, 100 * 10**18, 4),
            ],
            priority_fee_wei=10**15,
        ))

        # 10. NON_ATOMIC_SINGLE_SWAP (1 swap, unclosed)
        rows.append(_make_tx(
            10, "0x" + "00" * 31 + "0b", EOA_1, BOT_1,
            traces=[
                _trace("", EOA_1, BOT_1, inp="0x55555555"),
                _trace("0", BOT_1, POOL_A, inp="0x022c0d9f" + "00" * 32),
            ],
            logs=[
                _transfer_log(cc.WETH, BOT_1, POOL_A, 10**17, 0),
                _swap_log(POOL_A, cc.UNIV2_SWAP_TOPIC, log_index=1),
                _transfer_log(TOKEN_X, POOL_A, BOT_1, 50 * 10**18, 2),
            ],
            priority_fee_wei=8 * 10**14,
        ))

        # 11. OTHER_CONTRACT_BRIBE (coinbase > 0, no swaps, no transfers)
        rows.append(_make_tx(
            11, "0x" + "00" * 31 + "0c", EOA_1, BOT_1,
            traces=[
                _trace("", EOA_1, BOT_1, inp="0x66666666"),
                _trace("0", BOT_1, MINER, value=6 * 10**14),
            ],
            logs=[],
            priority_fee_wei=0,
        ))

        # 12. RETAIL_NON_SWAP_PRIORITY_TX (fast path: coinbase=0, pf>0, 0 swap, <3 transfers, 0 liq/cb)
        rows.append(_make_tx(
            12, "0x" + "00" * 31 + "0d", EOA_1, USDC,
            traces=[_trace("", EOA_1, USDC, inp="0xa9059cbb" + "00" * 64)],
            logs=[_transfer_log(USDC, EOA_1, EOA_2, 100 * 10**6, 0)],
            priority_fee_wei=3 * 10**14,
        ))

        result = cc.classify_block(_make_block(rows), policy, ref_prices=REF_PRICES)

        # Verify ALL 12 L1 buckets have exact count == 1!
        for b in cc.L1_BUCKETS:
            self.assertEqual(
                result["l1_summary"][b]["tx_count"], 1,
                f"Expected bucket {b} to have tx_count=1, got {result['l1_summary'][b]}",
            )

        # Verify 0-wei hard conservation holds
        self.assertEqual(result["l0_totals"]["tx_count"], 12)
        cc.assert_zero_wei_conservation(result["l0_totals"], result["l1_summary"])

        # Verify Form A treasury-rescued atomic arb details & on-chain ref-price valuation
        trs_arbs = [a for a in result["atomic_arbs"] if a["l1_bucket"] == "SINGLE_TX_ATOMIC_TREASURY"]
        self.assertEqual(len(trs_arbs), 1)
        self.assertTrue(trs_arbs[0]["treasury_rescued"])
        self.assertEqual(trs_arbs[0]["passive_treasuries"], [TREASURY])
        self.assertEqual(trs_arbs[0]["profit_token"], USDC)
        # 50 USDC @ $2500/ETH = 0.02 ETH = 20_000_000_000_000_000 wei
        self.assertEqual(trs_arbs[0]["gross_profit_wei"], str(20 * 10**15))
        self.assertTrue(trs_arbs[0]["gross_is_estimated"])

        # Verify Form C cross-tx loop details
        self.assertEqual(len(result["cross_tx_loops"]), 1)
        xtx = result["cross_tx_loops"][0]
        self.assertEqual(xtx["sub_type"], "DIFF_EOA_SAME_BOT")
        self.assertEqual(xtx["bribe_mode"], "CLOSING_LEG_BRIBED")
        self.assertEqual(xtx["matched_token"], TOKEN_Y)
        self.assertEqual(xtx["combined_coinbase_wei"], str(2 * 10**16))

    def test_zero_wei_conservation_assertion_catches_1_wei_drift(self) -> None:
        l0 = {"tx_count": 1, "coinbase_wei": "1000", "priority_fee_wei": "500", "total_bribe_wei": "1500"}
        l1 = {b: {"tx_count": 0, "coinbase_wei": "0", "priority_fee_wei": "0", "total_bribe_wei": "0"} for b in cc.L1_BUCKETS}
        l1["SINGLE_TX_ATOMIC_STANDARD"] = {
            "tx_count": 1, "coinbase_wei": "999", "priority_fee_wei": "500", "total_bribe_wei": "1499"
        }
        with self.assertRaises(AssertionError):
            cc.assert_zero_wei_conservation(l0, l1, context="drift-test")

    def test_failed_ancestor_subtree_pruning(self) -> None:
        """A child with status=1 under a failed parent (status=0) must be completely pruned."""
        policy = _policy_with_basic_venues()
        # Tx has priority_fee=0 and ONLY a reverted-ancestor coinbase transfer -> NOT in L0!
        tx_reverted_cb = _make_tx(
            0, "0x" + "10" * 32, EOA_1, BOT_1,
            traces=[
                _trace("", EOA_1, BOT_1, status=1, inp="0xaaaaaaaa", subtraces=1),
                _trace("0", BOT_1, POOL_A, status=0, inp="0x00a718a9", subtraces=1),
                _trace("0,0", POOL_A, MINER, value=9 * 10**17, status=1),
            ],
            logs=[], priority_fee_wei=0,
        )
        # Tx has priority_fee>0 + reverted liquidation branch -> must NOT be LENDING_LIQUIDATION!
        tx_reverted_liq = _make_tx(
            1, "0x" + "11" * 32, EOA_1, BOT_1,
            traces=[
                _trace("", EOA_1, BOT_1, status=1, inp="0xaaaaaaaa", subtraces=2),
                _trace("0", BOT_1, POOL_A, status=0, inp="0xbbbbbbbb", subtraces=1),
                _trace("0,0", POOL_A, POOL_B, status=1, inp="0x00a718a9" + "00" * 32),
                _trace("1", BOT_1, MINER, value=10**15, status=1),
            ],
            logs=[], priority_fee_wei=0,
        )
        res = cc.classify_block(_make_block([tx_reverted_cb, tx_reverted_liq]), policy)
        self.assertEqual(res["l0_totals"]["tx_count"], 1)
        self.assertEqual(res["l0_totals"]["coinbase_wei"], str(10**15))
        self.assertEqual(res["l1_summary"]["LENDING_LIQUIDATION"]["tx_count"], 0)
        self.assertEqual(res["l1_summary"]["OTHER_CONTRACT_BRIBE"]["tx_count"], 1)

    def test_unpaired_univ4_modify_liquidity_and_passive_treasury_4_constraints(self) -> None:
        policy = _policy_with_basic_venues()
        # 1. UniV4 ModifyLiquidity with 0 swaps -> LP_COLLECT_OR_KEEPER_DUMP (NOT atomic arb!)
        tx_v4_lp = _make_tx(
            0, "0x" + "20" * 32, EOA_1, BOT_1,
            traces=[
                _trace("", EOA_1, BOT_1, inp="0xaaaaaaaa"),
                _trace("0", BOT_1, cc.UNIV4_POOL_MANAGER, inp="0x128acb08" + "00" * 32),
                _trace("1", cc.UNIV4_POOL_MANAGER, BOT_1, inp="0x91dd7346" + "00" * 32),
                _trace("2", BOT_1, MINER, value=10**15),
            ],
            logs=[
                {"log_index": 0, "log_address": cc.UNIV4_POOL_MANAGER, "topics": [cc.UNIV4_MODIFY_LIQ_TOPIC], "data": "0x"},
                _transfer_log(cc.WETH, cc.UNIV4_POOL_MANAGER, BOT_1, 5 * 10**15, 1),
            ],
            priority_fee_wei=0,
        )
        # 2. Recipient called WITH calldata fails Form A constraint #3 -> NOT passive treasury -> unclosed!
        tx_active_recipient = _make_tx(
            1, "0x" + "21" * 32, EOA_1, BOT_1,
            traces=[
                _trace("", EOA_1, BOT_1, inp="0xaaaaaaaa"),
                _trace("0", BOT_1, TREASURY, inp="0xdeadbeef"),  # called with calldata!
            ],
            logs=[
                _transfer_log(USDC, BOT_1, POOL_A, 1000 * 10**6, 0),
                _transfer_log(TOKEN_X, POOL_A, BOT_1, 500 * 10**18, 1),
                _swap_log(POOL_A, cc.UNIV2_SWAP_TOPIC, log_index=2),
                _transfer_log(TOKEN_X, BOT_1, POOL_B, 500 * 10**18, 3),
                _transfer_log(USDC, POOL_B, BOT_1, 1050 * 10**6, 4),
                _swap_log(POOL_B, cc.UNIV3_SWAP_TOPIC, log_index=5),
                _transfer_log(USDC, BOT_1, TREASURY, 1050 * 10**6, 6),
            ],
            priority_fee_wei=10**15,
        )
        res = cc.classify_block(_make_block([tx_v4_lp, tx_active_recipient]), policy)
        self.assertEqual(res["l1_summary"]["LP_COLLECT_OR_KEEPER_DUMP"]["tx_count"], 1)
        self.assertEqual(res["l1_summary"]["NON_ATOMIC_UNCLOSED_MULTI"]["tx_count"], 1)
        self.assertEqual(len(res["atomic_arbs"]), 0)

    def test_exact_conservation_tolerances_and_u256_arbitrary_precision(self) -> None:
        """Verify >1e38 uint256 token transfers work with zero precision loss + exact tolerances."""
        policy = _policy_with_basic_venues()
        huge_amt = 10**45  # far exceeds DuckDB HUGEINT max (~1.7e38) and float64 precision!
        # Outflow exceeds inflow by exactly huge_amt // 10000 (within tolerance!) -> conserved!
        tx_huge_ok = _make_tx(
            0, "0x" + "30" * 32, EOA_1, BOT_1,
            traces=[
                _trace("", EOA_1, BOT_1, inp="0xaaaaaaaa"),
                _trace("0", cc.WETH, BOT_1, value=10**15),
                _trace("1", BOT_1, MINER, value=10**15),
            ],
            logs=[
                _transfer_log(TOKEN_X, POOL_A, BOT_1, huge_amt, 0),
                _transfer_log(TOKEN_X, BOT_1, POOL_B, huge_amt + (huge_amt // 10000), 1),
                _swap_log(POOL_A, cc.UNIV2_SWAP_TOPIC, log_index=2),
                _swap_log(POOL_B, cc.UNIV3_SWAP_TOPIC, log_index=3),
                _transfer_log(cc.WETH, POOL_B, BOT_1, 3 * 10**15, 4),
                _weth_withdraw_log(BOT_1, 10**15, 5),
            ],
            priority_fee_wei=0,
        )
        # Outflow exceeds inflow by (huge_amt // 10000) + 1 (just 1 wei past tolerance!) -> rejected!
        tx_huge_over = _make_tx(
            1, "0x" + "31" * 32, EOA_1, BOT_1,
            traces=[
                _trace("", EOA_1, BOT_1, inp="0xaaaaaaaa"),
                _trace("0", BOT_1, MINER, value=10**15),
            ],
            logs=[
                _transfer_log(TOKEN_X, POOL_A, BOT_1, huge_amt, 0),
                _transfer_log(TOKEN_X, BOT_1, POOL_B, huge_amt + (huge_amt // 10000) + 1, 1),
                _swap_log(POOL_A, cc.UNIV2_SWAP_TOPIC, log_index=2),
                _swap_log(POOL_B, cc.UNIV3_SWAP_TOPIC, log_index=3),
                _transfer_log(cc.WETH, POOL_B, BOT_1, 3 * 10**15, 4),
            ],
            priority_fee_wei=0,
        )
        res = cc.classify_block(_make_block([tx_huge_ok, tx_huge_over]), policy)
        self.assertEqual(res["l1_summary"]["SINGLE_TX_ATOMIC_STANDARD"]["tx_count"], 1)
        self.assertEqual(res["l1_summary"]["NON_ATOMIC_UNCLOSED_MULTI"]["tx_count"], 1)
        self.assertEqual(res["atomic_arbs"][0]["tx_hash"], "0x" + "30" * 32)
        self.assertEqual(res["atomic_arbs"][0]["gross_profit_wei"], str(3 * 10**15))

    def test_singleton_bot_disambiguation_and_no_private_addresses(self) -> None:
        """When tx.to is UniV4 PoolManager, bot resolves to first_cb_target (never PoolManager!)."""
        policy = _policy_with_basic_venues()
        # Sanity check: SHARED_SINGLETONS must NOT contain any private competitor addresses
        self.assertNotIn(BOT_1, cc.SHARED_SINGLETONS)
        self.assertFalse(hasattr(cc, "KNOWN_PROPAMM_POOL_TO_MAKER"))

        tx = _make_tx(
            0, "0x" + "40" * 32, EOA_1, cc.UNIV4_POOL_MANAGER,
            traces=[
                _trace("", EOA_1, cc.UNIV4_POOL_MANAGER, inp="0x48c89491"),
                _trace("0", cc.UNIV4_POOL_MANAGER, BOT_1, inp="0x91dd7346" + "00" * 32),
                _trace("0,0", cc.WETH, BOT_1, value=2 * 10**15),
                _trace("0,1", BOT_1, MINER, value=2 * 10**15),
            ],
            logs=[
                _transfer_log(cc.WETH, BOT_1, cc.UNIV4_POOL_MANAGER, 10**18, 0),
                _transfer_log(TOKEN_X, cc.UNIV4_POOL_MANAGER, BOT_1, 500 * 10**6, 1),
                _swap_log(cc.UNIV4_POOL_MANAGER, cc.UNIV4_SWAP_TOPIC, ["0x" + "aa" * 32], log_index=2),
                _transfer_log(TOKEN_X, BOT_1, POOL_A, 500 * 10**6, 3),
                _transfer_log(cc.WETH, POOL_A, BOT_1, 10**18 + 5 * 10**15, 4),
                _swap_log(POOL_A, cc.UNIV2_SWAP_TOPIC, log_index=5),
                _weth_withdraw_log(BOT_1, 2 * 10**15, 6),
            ],
            priority_fee_wei=0,
        )
        res = cc.classify_block(_make_block([tx]), policy)
        self.assertEqual(len(res["atomic_arbs"]), 1)
        arb = res["atomic_arbs"][0]
        self.assertEqual(arb["bot"], BOT_1)
        self.assertEqual(arb["callback_bucket"], "UNI_CALLBACK")

    def test_five_tier_callback_buckets_and_seaport_exclusion(self) -> None:
        policy = _policy_with_basic_venues()
        rows = [
            # 0: OTHER_KNOWN_DEX_CB (Ekubo locked 0x4d49e87d)
            _make_standard_atomic_tx(
                0, "0x" + "50" * 32, with_uni_cb=False,
                extra_traces=[_trace("1,0", cc.EKUBO_CORE, BOT_1, inp="0x4d49e87d" + "00" * 32)],
            ),
            # 1: FLASHLOAN_CB_ONLY (Morpho 0x31f57072)
            _make_standard_atomic_tx(
                1, "0x" + "51" * 32, with_uni_cb=False,
                extra_traces=[_trace("1,0", "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb", BOT_1, inp="0x31f57072" + "00" * 32)],
            ),
            # 2: OTHER_REENTRANT_CB (unknown callback selector 0xabcdef01 from external contract into BOT_1)
            _make_standard_atomic_tx(
                2, "0x" + "52" * 32, with_uni_cb=False,
                extra_traces=[_trace("1,0", POOL_B, BOT_1, inp="0xabcdef01" + "00" * 32)],
            ),
            # 3: NO_CALLBACK
            _make_standard_atomic_tx(
                3, "0x" + "53" * 32, with_uni_cb=False,
            ),
            # 4: Seaport NFT marketplace log excludes tx from atomic arb!
            _make_standard_atomic_tx(
                4, "0x" + "54" * 32, with_uni_cb=False,
                extra_logs=[{"log_index": 30, "log_address": "0x0000000000000068f116a894984e2db1123eb395", "topics": [cc.SEAPORT_ORDER_FULFILLED_TOPIC], "data": "0x"}],
            ),
        ]
        res = cc.classify_block(_make_block(rows), policy)
        by_hash = {a["tx_hash"]: a for a in res["atomic_arbs"]}
        self.assertEqual(by_hash["0x" + "50" * 32]["callback_bucket"], "OTHER_KNOWN_DEX_CB")
        self.assertEqual(by_hash["0x" + "51" * 32]["callback_bucket"], "FLASHLOAN_CB_ONLY")
        self.assertEqual(by_hash["0x" + "52" * 32]["callback_bucket"], "OTHER_REENTRANT_CB")
        self.assertEqual(by_hash["0x" + "53" * 32]["callback_bucket"], "NO_CALLBACK")
        self.assertNotIn("0x" + "54" * 32, by_hash)
        self.assertEqual(res["l1_summary"]["NON_ATOMIC_UNCLOSED_MULTI"]["tx_count"], 1)
        self.assertEqual(len(res["unknown_callback_selectors"]), 1)
        self.assertEqual(res["unknown_callback_selectors"][0]["selector"], "0xabcdef01")


class TestPropammVictimAttributionAndSingletonPools(unittest.TestCase):
    def test_protocol_derived_propamm_and_victim_gap_priority(self) -> None:
        """
        Verify protocol-derived PropAMM (`0x9908fc8b`, `0xe24f0884`, `PROPAMM_TOPIC`),
        NO hardcoded maker pool list, and exact CP-0 gap 1..3 priority:
          gap==1 -> U_victim; else has_propamm -> U_propamm; else gap<=3 -> U_victim; else U_public_other.
        """
        policy = _policy_with_basic_venues()
        rows = []

        # tx 0: Victim swap on POOL_A
        victim0_hash = "0x" + "a0" * 32
        rows.append(_make_tx(
            0, victim0_hash, EOA_2, ROUTER_ADDR,
            traces=[_trace("", EOA_2, ROUTER_ADDR, inp="0x38ed1739")],
            logs=[
                _transfer_log(cc.WETH, EOA_2, POOL_A, 10**18, 0),
                _swap_log(POOL_A, cc.UNIV2_SWAP_TOPIC, log_index=1),
                _transfer_log(TOKEN_X, POOL_A, EOA_2, 1000 * 10**6, 2),
            ],
            priority_fee_wei=10**14,
        ))

        # tx 1 (gap==1 after victim0): touches BOTH POOL_A AND PropAMM 0x9908fc8b -> gap==1 wins => U_victim!
        rows.append(_make_standard_atomic_tx(
            1, "0x" + "a1" * 32, pool1=POOL_A, pool2=POOL_B,
            extra_traces=[_trace("9", BOT_1, PROP_POOL, inp="0x9908fc8b" + "00" * 32)],
        ))

        # tx 2 (gap==2 after victim0): touches POOL_A AND PropAMM 0xe24f0884 -> PropAMM wins over gap==2 => U_propamm!
        rows.append(_make_standard_atomic_tx(
            2, "0x" + "a2" * 32, pool1=POOL_A, pool2=POOL_B,
            extra_traces=[_trace("9", BOT_1, PROP_POOL, inp="0xe24f0884" + "00" * 32)],
        ))

        # tx 3 (gap==3 after victim0): touches POOL_A WITHOUT PropAMM -> gap<=3 => U_victim!
        rows.append(_make_standard_atomic_tx(
            3, "0x" + "a3" * 32, pool1=POOL_A, pool2=POOL_B,
        ))

        # tx 4 (gap==4 after victim0): touches POOL_A WITHOUT PropAMM -> gap>3 => U_public_other!
        rows.append(_make_standard_atomic_tx(
            4, "0x" + "a4" * 32, pool1=POOL_A, pool2=POOL_B,
        ))

        # tx 5: PropAMM detected purely via PROPAMM_TOPIC log (no 0x9908fc8b / 0xe24f0884 call!) -> U_propamm!
        rows.append(_make_standard_atomic_tx(
            5, "0x" + "a5" * 32, pool1=POOL_B, pool2=POOL_C,
            extra_logs=[{"log_index": 20, "log_address": PROP_POOL, "topics": [cc.PROPAMM_TOPIC], "data": "0x"}],
        ))

        # tx 6: Uses a formerly hardcoded Goliath pool address WITHOUT any PropAMM selector/topic -> U_public_other!
        formerly_hardcoded = "0x4367985a63063fc970b009c6e599e9225181f551"
        rows.append(_make_standard_atomic_tx(
            6, "0x" + "a6" * 32, pool1=formerly_hardcoded, pool2=POOL_C,
        ))

        res = cc.classify_block(_make_block(rows), policy, ref_prices=REF_PRICES)
        by_hash = {a["tx_hash"]: a for a in res["atomic_arbs"]}

        self.assertEqual(by_hash["0x" + "a1" * 32]["arb_kind"], "U_victim")
        self.assertEqual(by_hash["0x" + "a1" * 32]["victim_tx_hash"], victim0_hash)
        self.assertEqual(by_hash["0x" + "a1" * 32]["victim_tx_index"], 0)
        self.assertEqual(by_hash["0x" + "a1" * 32]["victim_gap"], 1)
        self.assertTrue(by_hash["0x" + "a1" * 32]["has_propamm"])

        self.assertEqual(by_hash["0x" + "a2" * 32]["arb_kind"], "U_propamm")
        self.assertEqual(by_hash["0x" + "a2" * 32]["victim_gap"], 2)
        self.assertIn(PROP_POOL, by_hash["0x" + "a2" * 32]["propamm_pools"])

        self.assertEqual(by_hash["0x" + "a3" * 32]["arb_kind"], "U_victim")
        self.assertEqual(by_hash["0x" + "a3" * 32]["victim_gap"], 3)

        self.assertEqual(by_hash["0x" + "a4" * 32]["arb_kind"], "U_public_other")
        self.assertIsNone(by_hash["0x" + "a4" * 32]["victim_tx_hash"])

        self.assertEqual(by_hash["0x" + "a5" * 32]["arb_kind"], "U_propamm")
        self.assertIn(PROP_POOL, by_hash["0x" + "a5" * 32]["propamm_pools"])

        self.assertEqual(by_hash["0x" + "a6" * 32]["arb_kind"], "U_public_other")
        self.assertFalse(by_hash["0x" + "a6" * 32]["has_propamm"])

        self.assertEqual(res["arb_counts"], {"U_total": 6, "U_victim": 2, "U_propamm": 2, "U_public_other": 2})

    def test_univ4_and_balancer_singleton_canonical_pool_ids_no_collision(self) -> None:
        """
        Two distinct UniV4 pools on PoolManager must produce distinct `<pool_manager>:<pool_id>`
        identifiers so a victim on PoolID-1 NEVER falsely matches an arb on PoolID-2!
        """
        policy = _policy_with_basic_venues()
        pid1 = "0x" + "11" * 32
        pid2 = "0x" + "22" * 32
        bal_pid = "0x" + "33" * 32
        ekubo_pid = "0x" + "44" * 32

        # tx 0: Victim swaps on UniV4 PoolID-1
        victim_hash = "0x" + "b0" * 32
        tx_victim = _make_tx(
            0, victim_hash, EOA_2, ROUTER_ADDR,
            traces=[_trace("", EOA_2, ROUTER_ADDR, inp="0x38ed1739")],
            logs=[
                _transfer_log(cc.WETH, EOA_2, cc.UNIV4_POOL_MANAGER, 10**18, 0),
                _swap_log(cc.UNIV4_POOL_MANAGER, cc.UNIV4_SWAP_TOPIC, [pid1], log_index=1),
                _transfer_log(TOKEN_X, cc.UNIV4_POOL_MANAGER, EOA_2, 1000 * 10**6, 2),
            ],
            priority_fee_wei=10**14,
        )

        # tx 1: Arb swaps on UniV4 PoolID-2 (DIFFERENT pool!) + Balancer V2 bal_pid -> NOT victim of tx 0!
        tx_arb_other_pid = _make_standard_atomic_tx(
            1, "0x" + "b1" * 32,
            pool1=cc.UNIV4_POOL_MANAGER, topic1=cc.UNIV4_SWAP_TOPIC, extra_topics1=[pid2],
            pool2=cc.BALANCER_V2_VAULT, topic2=cc.BALANCER_V2_SWAP_TOPIC, extra_topics2=[bal_pid],
        )

        # tx 2: Arb swaps on UniV4 PoolID-1 (SAME pool, gap=2!) + Ekubo anonymous Swapped log -> IS U_victim of tx 0!
        ekubo_data = "0x" + ("00" * 20) + ("44" * 32) + ("00" * 64)
        self.assertEqual(len(ekubo_data), 234)
        tx_arb_same_pid = _make_standard_atomic_tx(
            2, "0x" + "b2" * 32,
            pool1=cc.UNIV4_POOL_MANAGER, topic1=cc.UNIV4_SWAP_TOPIC, extra_topics1=[pid1],
            pool2=POOL_B, topic2=cc.UNIV3_SWAP_TOPIC,
            extra_logs=[{"log_index": 20, "log_address": cc.EKUBO_CORE, "topics": [], "data": ekubo_data}],
        )

        res = cc.classify_block(_make_block([tx_victim, tx_arb_other_pid, tx_arb_same_pid]), policy)
        by_hash = {a["tx_hash"]: a for a in res["atomic_arbs"]}

        arb1 = by_hash["0x" + "b1" * 32]
        self.assertEqual(arb1["arb_kind"], "U_public_other")
        self.assertIsNone(arb1["victim_tx_hash"])
        self.assertEqual(
            arb1["canonical_pools"],
            sorted([f"{cc.UNIV4_POOL_MANAGER}:{pid2}", f"{cc.BALANCER_V2_VAULT}:{bal_pid}"]),
        )

        arb2 = by_hash["0x" + "b2" * 32]
        self.assertEqual(arb2["arb_kind"], "U_victim")
        self.assertEqual(arb2["victim_tx_hash"], victim_hash)
        self.assertEqual(arb2["victim_gap"], 2)
        self.assertEqual(arb2["victim_shared_pools"], [f"{cc.UNIV4_POOL_MANAGER}:{pid1}"])
        self.assertIn(f"{cc.EKUBO_CORE}:{ekubo_pid}", arb2["canonical_pools"])


class TestRustPolicyLoaderAndSixTierGaps(unittest.TestCase):
    def test_synthetic_rust_policy_loader_and_all_8_gap_statuses(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            venues = root / "venues" / "selector-native"
            release = root / "release"

            # Family 1: enabled swap with wrapperTarget, statelessRouter, internalSubSelector, touchedScopes
            f1 = venues / "selector-9908fc8b-family"
            f1.mkdir(parents=True)
            (f1 / "selector-9908fc8b.json").write_text(json.dumps({
                "format": "selector-family/v2",
                "selector": "0x9908fc8b",
                "signature": "function swap(address,address,uint256,uint256,address,uint256)",
                "domain": "swap",
                "activation": {"enabled": True, "envKey": "SEARCHER_FAMILY_SELECTOR_9908FC8B_ENABLED"},
                "touchedScopes": {
                    "wrapperTargets": [WRAPPER_ADDR],
                    "statelessRouters": [ROUTER_ADDR],
                    "internalSubSelectors": ["0x7c6c84af"],
                    "logScopes": [{"address": POOL_A}],
                },
            }))

            # Family 2: disabled family
            f2 = venues / "selector-0e08bda6-family"
            f2.mkdir(parents=True)
            (f2 / "selector-0e08bda6.json").write_text(json.dumps({
                "format": "selector-family/v2",
                "selector": "0x0e08bda6",
                "signature": "function disabledFn()",
                "domain": "protocol",
                "activation": {"enabled": False, "envKey": "SEARCHER_FAMILY_SELECTOR_0E08BDA6_ENABLED"},
            }))

            # Family 3: funding family
            f3 = venues / "selector-5c38449e-family"
            f3.mkdir(parents=True)
            (f3 / "selector-5c38449e.json").write_text(json.dumps({
                "format": "selector-family/v2",
                "selector": "0x5c38449e",
                "signature": "function flashLoan()",
                "domain": "funding",
                "activation": {"enabled": True, "envKey": "SEARCHER_FAMILY_SELECTOR_5C38449E_ENABLED"},
            }))

            # Release activation.json + candidate-instances.ndjson.gz
            (release / "acceptance").mkdir(parents=True)
            (release / "acceptance" / "activation.json").write_text(json.dumps({
                "activeSelectors": ["0x9908fc8b", "0x128acb08"],
            }))
            (release / "tables" / "edges").mkdir(parents=True)
            with gzip.open(release / "tables" / "edges" / "candidate-instances.ndjson.gz", "wt") as gz:
                gz.write(json.dumps({"selector": "0x128acb08", "poolAddress": POOL_C}) + "\n")

            policy = cc.load_rust_coverage_policy(
                venues_root=venues, release_dir=release, include_default_catalog=False
            )
            self.assertIn("0x9908fc8b", policy["enabled_selectors"])
            self.assertIn("0x0e08bda6", policy["disabled_selectors"])
            self.assertIn("0x5c38449e", policy["funding_selectors"])
            self.assertEqual(policy["active_selectors"], ["0x128acb08", "0x9908fc8b"])
            self.assertIn(WRAPPER_ADDR, policy["wrapper_targets"])
            self.assertIn(ROUTER_ADDR, policy["stateless_routers"])
            self.assertIn("0x7c6c84af", policy["internal_sub_selectors"])
            self.assertIn(POOL_A, policy["covered_targets"])
            self.assertIn(POOL_C, policy["covered_targets"])

            # Now construct an atomic tx touching ALL 8 protocol gap statuses + duplicate calls to verify tx dedup!
            extra_traces = [
                _trace("10", BOT_1, WRAPPER_ADDR, inp="0x11112222"),              # FOLDED_WRAPPER_TARGET
                _trace("11", BOT_1, ROUTER_ADDR, inp="0x22223333"),               # FOLDED_STATELESS_ROUTER
                _trace("12", BOT_1, PROP_POOL, inp="0x9908fc8b"),                 # COVERED_ENABLED
                _trace("12,0", PROP_POOL, POOL_B, inp="0x7c6c84af"),              # FOLDED_INTERNAL_SUB_SELECTOR
                _trace("13", POOL_B, HOOK_ADDR, inp="0x33334444"),                # FOLDED_NESTED_SUBCALL (caller=POOL_B not in exp_actors)
                _trace("14", BOT_1, POOL_C, inp="0x44445555"),                    # SAME_POOL_ALT_SELECTOR (POOL_C covered by 0x128acb08)
                _trace("15", BOT_1, UNKNOWN_VENUE, inp="0x0e08bda6"),             # COVERED_DISABLED
                _trace("16", BOT_1, UNKNOWN_VENUE, inp="0x66667777"),             # TRUE_UNCOVERED_GAP
                _trace("17", BOT_1, "0x9000000000000000000000000000000000000099", inp="0x66667777"),  # duplicate (TRUE_UNCOVERED_GAP, 0x66667777) -> tx deduped!
            ]
            tx = _make_standard_atomic_tx(
                0, "0x" + "c0" * 32, coinbase_wei=4 * 10**15, extra_traces=extra_traces
            )
            res = cc.classify_block(_make_block([tx]), policy)
            gaps = {(g["status"], g["selector"]): g for g in res["atomic_arbs"][0]["protocol_gaps"]}

            self.assertIn(("FOLDED_WRAPPER_TARGET", "0x11112222"), gaps)
            self.assertIn(("FOLDED_STATELESS_ROUTER", "0x22223333"), gaps)
            self.assertIn(("COVERED_ENABLED", "0x9908fc8b"), gaps)
            self.assertIn(("FOLDED_INTERNAL_SUB_SELECTOR", "0x7c6c84af"), gaps)
            self.assertIn(("FOLDED_NESTED_SUBCALL", "0x33334444"), gaps)
            self.assertIn(("SAME_POOL_ALT_SELECTOR", "0x44445555"), gaps)
            self.assertEqual(gaps[("SAME_POOL_ALT_SELECTOR", "0x44445555")]["covered_by_selectors"], ["0x128acb08"])
            self.assertIn(("COVERED_DISABLED", "0x0e08bda6"), gaps)
            self.assertIn(("TRUE_UNCOVERED_GAP", "0x66667777"), gaps)
            # Deduplicated at tx level: 2 targets but tx_count == 1 and bribe counted ONCE!
            self.assertEqual(len(gaps[("TRUE_UNCOVERED_GAP", "0x66667777")]["targets"]), 2)
            gap_sum = {(g["status"], g["selector"]): g for g in res["protocol_gap_summary"]}
            self.assertEqual(gap_sum[("TRUE_UNCOVERED_GAP", "0x66667777")]["tx_count"], 1)
            self.assertEqual(gap_sum[("TRUE_UNCOVERED_GAP", "0x66667777")]["total_bribe_wei"], str(4 * 10**15))

    def test_real_repo_selector_native_policy_loads_without_ts(self) -> None:
        repo_venues = SCRIPTS_DIR.parent / "listener" / "src" / "searcher" / "venues" / "selector-native"
        if not repo_venues.is_dir():
            self.skipTest("Repo selector-native directory not present")
        policy = cc.load_rust_coverage_policy(venues_root=repo_venues, include_default_catalog=False)
        self.assertEqual(len(policy["enabled_selectors"]), 158)
        self.assertEqual(len(policy["disabled_selectors"]), 17)
        self.assertEqual(len(policy["funding_selectors"]), 2)
        self.assertEqual(len(policy["wrapper_targets"]), 4)
        self.assertEqual(len(policy["stateless_routers"]), 10)
        self.assertEqual(policy["internal_sub_selectors"], {"0x7c6c84af", "0x171755b1"})


class TestPerBlockCacheAndCensusAggregation(unittest.TestCase):
    def test_per_block_cache_write_and_zero_rpc_hit_idempotency(self) -> None:
        policy = _policy_with_basic_venues()
        block_export = _make_block([_make_standard_atomic_tx(0, "0x" + "d0" * 32)], block_number=26742111)

        fake_exporter = mock.MagicMock()
        fake_exporter.export_block.return_value = block_export
        fake_exporter.fetch_ref_prices_onchain.return_value = dict(REF_PRICES)
        fake_reth = object()

        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(tmp) / "cache"

            # Cache miss with reth=None must fail fast!
            with self.assertRaises(RuntimeError):
                cc.get_or_build_block_competitors(26742111, cache_dir, reth=None, policy=policy)

            # First call populates cache atomically
            with mock.patch.object(cc, "_import_reth_exporter", return_value=fake_exporter):
                res1 = cc.get_or_build_block_competitors(26742111, cache_dir, reth=fake_reth, policy=policy)
            self.assertEqual(fake_exporter.export_block.call_count, 1)
            self.assertEqual(fake_exporter.fetch_ref_prices_onchain.call_count, 1)
            cache_file = cache_dir / "block_26742111.json"
            self.assertTrue(cache_file.is_file())
            self.assertEqual(res1["schema_version"], cc.SCHEMA_VERSION)
            self.assertEqual(res1["ref_prices"], REF_PRICES)

            # Second call hits cache with reth=None, policy=None -> strictly 0 RPC calls and identical result!
            with mock.patch.object(cc, "_import_reth_exporter", side_effect=AssertionError("Must not call exporter on cache hit!")):
                res2 = cc.get_or_build_block_competitors(26742111, cache_dir, reth=None, policy=None)
            self.assertEqual(res1, res2)

    def test_ref_prices_no_hardcoded_fallback(self) -> None:
        # None ref_prices -> returns 0 estimate (NEVER falls back to 2000/30!)
        self.assertEqual(cc.token_to_eth_wei(USDC, 2000 * 10**6, None), (0, True))
        # Invalid ref_prices -> raises ValueError
        with self.assertRaises(ValueError):
            cc.token_to_eth_wei(USDC, 2000 * 10**6, {"eth_usd": 0, "wbtc_eth": 30.0})
        # Valid on-chain ref_prices -> exact Decimal conversion
        self.assertEqual(cc.token_to_eth_wei(USDC, 2500 * 10**6, REF_PRICES), (10**18, True))

    def test_multi_block_aggregate_census_form_b_union_find_and_csvs(self) -> None:
        policy = _policy_with_basic_venues()
        # Block 1: EOA_1 -> BOT_1 (coinbase), EOA_2 -> BOT_1 (pf_only) => MULTI_EOA_SINGLE_BOT cluster!
        b1 = cc.classify_block(
            _make_block([
                _make_standard_atomic_tx(0, "0x" + "e1" * 32, eoa=EOA_1, bot=BOT_1, coinbase_wei=3 * 10**15, priority_fee_wei=0),
                _make_standard_atomic_tx(1, "0x" + "e2" * 32, eoa=EOA_2, bot=BOT_1, coinbase_wei=0, priority_fee_wei=2 * 10**15),
            ], block_number=26742001),
            policy, ref_prices=REF_PRICES,
        )
        # Block 2: EOA_2 -> BOT_2 connects BOT_2 into same cluster => MULTI_EOA_MULTI_BOT (2 bots, 2 EOAs)!
        # Plus EOA_3 -> "0xcccccccc..." standalone => SINGLE_EOA_SINGLE_BOT!
        bot3 = "0xcccccccccccccccccccccccccccccccccccccccc"
        b2 = cc.classify_block(
            _make_block([
                _make_standard_atomic_tx(0, "0x" + "e3" * 32, eoa=EOA_2, bot=BOT_2, coinbase_wei=4 * 10**15, priority_fee_wei=1 * 10**15),
                _make_standard_atomic_tx(1, "0x" + "e4" * 32, eoa=EOA_3, bot=bot3, coinbase_wei=1 * 10**15, priority_fee_wei=0),
            ], block_number=26742002),
            policy, ref_prices=REF_PRICES,
        )

        census = cc.aggregate_census([b1, b2], policy=policy)
        self.assertTrue(census["conservation_verified_zero_wei"])
        self.assertEqual(census["l0_totals"]["tx_count"], 4)
        self.assertEqual(census["l0_totals"]["coinbase_wei"], str(8 * 10**15))
        self.assertEqual(census["l0_totals"]["priority_fee_wei"], str(3 * 10**15))
        self.assertEqual(census["l0_totals"]["total_bribe_wei"], str(11 * 10**15))

        # Check Form B clusters
        self.assertEqual(len(census["team_clusters"]), 2)
        top_cl = census["team_clusters"][0]
        self.assertEqual(top_cl["shape"], "MULTI_EOA_MULTI_BOT")
        self.assertEqual(top_cl["bot_count"], 2)
        self.assertEqual(top_cl["eoa_count"], 2)
        self.assertEqual(top_cl["atomic_bribe_wei"], str(10 * 10**15))
        self.assertEqual(census["team_clusters"][1]["shape"], "SINGLE_EOA_SINGLE_BOT")

        # Check CSV export
        with tempfile.TemporaryDirectory() as tmp:
            files = cc.write_census_csvs(census, tmp)
            self.assertGreaterEqual(len(files), 3)
            for f in files:
                self.assertTrue(os.path.isfile(f))

    def test_parquet_roundtrip_census_cli_parity(self) -> None:
        """Verify `reth_exporter` ZSTD Parquet export -> `competitor_classifier.py census --parquet-dir` matches direct classification 1:1."""
        if not os.path.isfile(cc.DEFAULT_DUCKDB_BIN):
            self.skipTest(f"duckdb CLI not found at {cc.DEFAULT_DUCKDB_BIN}")
        import io
        import contextlib
        import reth_exporter  # noqa: E402

        repo_venues = SCRIPTS_DIR.parent / "listener" / "src" / "searcher" / "venues" / "selector-native"
        if not repo_venues.is_dir():
            self.skipTest("Repo selector-native directory not present")

        policy = cc.load_rust_coverage_policy(venues_root=repo_venues, include_default_catalog=False)
        blk_export = _make_block([
            _make_standard_atomic_tx(0, "0x" + "f1" * 32, coinbase_wei=5 * 10**15, priority_fee_wei=10**14),
            _make_tx(
                1, "0x" + "f2" * 32, EOA_1, USDC,
                traces=[_trace("", EOA_1, USDC, inp="0xa9059cbb" + "00" * 64)],
                logs=[_transfer_log(USDC, EOA_1, EOA_2, 100 * 10**6, 0)],
                priority_fee_wei=2 * 10**14,
            ),
        ], block_number=26742200)
        direct = cc.classify_block(blk_export, policy, ref_prices=None)

        with tempfile.TemporaryDirectory() as tmp:
            pdir = Path(tmp) / "parquet"
            out_json = Path(tmp) / "census.json"
            out_csvs = Path(tmp) / "csvs"
            seg_info = reth_exporter.write_parquet_segment(
                [blk_export], str(pdir), "seg-26742200-26742200", shards_target=1
            )
            # Write manifest.json matching reth_exporter.export-blocks format
            manifest = {
                "format": reth_exporter.PARQUET_STORE_FORMAT,
                "window": {"fromBlock": 26742200, "toBlock": 26742200},
                "segments": [seg_info["segment_meta"]],
            }
            (pdir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cc.main([
                    "census",
                    "--parquet-dir", str(pdir),
                    "--venues-root", str(repo_venues),
                    "--candidate-instances", "",
                    "--out-json", str(out_json),
                    "--out-dir", str(out_csvs),
                ])
            self.assertEqual(rc, 0)
            parq_census = json.loads(out_json.read_text(encoding="utf-8"))
            self.assertTrue(parq_census["conservation_verified_zero_wei"])
            self.assertEqual(parq_census["l0_totals"], direct["l0_totals"])
            self.assertEqual(parq_census["l1_summary"], direct["l1_summary"])
            self.assertEqual(parq_census["arb_counts"], direct["arb_counts"])


if __name__ == "__main__":
    unittest.main()
