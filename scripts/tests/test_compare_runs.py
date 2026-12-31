#!/usr/bin/env python3
"""
Unit tests for `scripts/compare_runs.py` and refactored `scripts/checkpoint-audit.py`.

Pure Python 3 standard library (`unittest`).
"""

import csv
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional

SCRIPTS_DIR = Path(__file__).resolve().parents[1]
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import compare_runs  # noqa: E402
import competitor_classifier  # noqa: E402


V4_PM = "0x000000000004444c5dc75cb358380d2e3de08a90"
BAL_VAULT = "0xba12222222228d8ba445958a75a0704d566bf2c8"
POOL_V3_A = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640"
POOL_V3_B = "0x11b815efb8f581194ae79006d24e0d814b7697f6"
POOL_PROP_1 = "0x4367985a63063fc970b009c6e599e9225181f551"
V4_ID_AAA = "0x" + "a" * 64
V4_ID_BBB = "0x" + "b" * 64
TITAN_MINER = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97"
BEAVER_MINER = "0x95222290dd7278aa3ddd389cc1e1d165cc4bafe5"


def write_jsonl(path: Path, rows: List[Dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row) + "\n")


def make_cp_record(
    checkpoint: str,
    block_number: int,
    source: str = "state-stream",
    stream_name: str = "titan-eu",
    seq: Optional[int] = 1,
    maker_slot: str = "slot0",
    **extras: Any,
) -> Dict[str, Any]:
    rec: Dict[str, Any] = {
        "schema_version": "cp-audit-v1",
        "checkpoint": checkpoint,
        "ts_ms": 1_798_600_000_000 + block_number,
        "block_number": block_number,
        "binary_git_sha": "abc1234",
        "mode": "dryrun",
        "source": source,
        "stream_name": stream_name,
        "maker_slot": maker_slot,
    }
    if seq is not None:
        rec["seq"] = seq
    rec.update(extras)
    return rec


def write_competitor_block(
    cache_dir: Path,
    block_number: int,
    arbs: List[Dict[str, Any]],
    *,
    miner: str = TITAN_MINER,
    builder: str = "Titan",
    base_fee_wei: int = 10_000_000_000,
    timestamp: int = 1_798_600_000,
) -> Path:
    cache_dir.mkdir(parents=True, exist_ok=True)
    u_victim = sum(1 for a in arbs if a["arb_kind"] == "U_victim")
    u_propamm = sum(1 for a in arbs if a["arb_kind"] == "U_propamm")
    u_public = sum(1 for a in arbs if a["arb_kind"] == "U_public_other")
    total_gross = sum(int(a["gross_profit_wei"]) for a in arbs)
    total_pay = sum(int(a["builder_pay_wei"]) for a in arbs)

    l1_summary: Dict[str, Dict[str, Any]] = {
        b: {"tx_count": 0, "coinbase_wei": "0", "priority_fee_wei": "0", "total_bribe_wei": "0"}
        for b in competitor_classifier.L1_BUCKETS
    }
    for a in arbs:
        b = a.get("l1_bucket") or "SINGLE_TX_ATOMIC_STANDARD"
        cb = int(a.get("coinbase_wei", a["builder_pay_wei"]))
        pf = int(a.get("priority_fee_wei", "0"))
        l1_summary[b]["tx_count"] += 1
        l1_summary[b]["coinbase_wei"] = str(int(l1_summary[b]["coinbase_wei"]) + cb)
        l1_summary[b]["priority_fee_wei"] = str(int(l1_summary[b]["priority_fee_wei"]) + pf)
        l1_summary[b]["total_bribe_wei"] = str(int(l1_summary[b]["total_bribe_wei"]) + cb + pf)

    doc = {
        "schema_version": "competitor-block/v1",
        "block_meta": {
            "block_number": block_number,
            "block_hash": f"0x{block_number:064x}",
            "parent_hash": f"0x{block_number - 1:064x}",
            "miner": miner,
            "builder": builder,
            "is_legacy21_builder": True,
            "base_fee_wei": str(base_fee_wei),
            "timestamp": timestamp,
            "timestamp_ms": timestamp * 1000,
            "gas_used": 15_000_000,
            "gas_limit": 30_000_000,
            "tx_count": 100,
            "succeeded_txs": 98,
        },
        "ref_prices": {"eth_usd": 3125.5, "wbtc_eth": 28.4},
        "l0_totals": {
            "tx_count": len(arbs),
            "coinbase_wei": str(total_pay),
            "priority_fee_wei": "0",
            "total_bribe_wei": str(total_pay),
        },
        "l1_summary": l1_summary,
        "arb_counts": {
            "U_total": len(arbs),
            "U_victim": u_victim,
            "U_propamm": u_propamm,
            "U_public_other": u_public,
        },
        "arb_gross_profit_wei": {
            "U_total": str(total_gross),
            "U_victim": str(sum(int(a["gross_profit_wei"]) for a in arbs if a["arb_kind"] == "U_victim")),
            "U_propamm": str(sum(int(a["gross_profit_wei"]) for a in arbs if a["arb_kind"] == "U_propamm")),
            "U_public_other": str(
                sum(int(a["gross_profit_wei"]) for a in arbs if a["arb_kind"] == "U_public_other")
            ),
        },
        "arb_builder_pay_wei": {
            "U_total": str(total_pay),
            "U_victim": str(sum(int(a["builder_pay_wei"]) for a in arbs if a["arb_kind"] == "U_victim")),
            "U_propamm": str(sum(int(a["builder_pay_wei"]) for a in arbs if a["arb_kind"] == "U_propamm")),
            "U_public_other": str(
                sum(int(a["builder_pay_wei"]) for a in arbs if a["arb_kind"] == "U_public_other")
            ),
        },
        "atomic_arbs": arbs,
    }
    p = cache_dir / f"block_{block_number}.json"
    with open(p, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, indent=2)
    return p


def make_arb(
    block_number: int,
    tx_index: int,
    tx_hash: str,
    arb_kind: str,
    canonical_pools: List[str],
    builder_pay_wei: int,
    gross_profit_wei: Optional[int] = None,
    gas_used: int = 200_000,
    builder: str = "Titan",
    victim_tx_hash: Optional[str] = None,
) -> Dict[str, Any]:
    gp = gross_profit_wei if gross_profit_wei is not None else builder_pay_wei + 50_000_000_000_000
    return {
        "block_number": block_number,
        "block_timestamp": 1_798_600_000,
        "builder": builder,
        "tx_index": tx_index,
        "tx_hash": tx_hash,
        "eoa": "0x1111111111111111111111111111111111111111",
        "bot": "0x2222222222222222222222222222222222222222",
        "bribe_payer": "0x2222222222222222222222222222222222222222",
        "to": "0x2222222222222222222222222222222222222222",
        "l1_bucket": "SINGLE_TX_ATOMIC_STANDARD",
        "treasury_rescued": False,
        "passive_treasuries": [],
        "arb_kind": arb_kind,
        "victim_tx_hash": victim_tx_hash,
        "victim_tx_index": (tx_index - 1) if victim_tx_hash else None,
        "victim_gap": 1 if victim_tx_hash else None,
        "victim_shared_pools": canonical_pools[:1] if victim_tx_hash else [],
        "has_propamm": arb_kind == "U_propamm",
        "propamm_pools": [POOL_PROP_1] if arb_kind == "U_propamm" else [],
        "canonical_pools": sorted(canonical_pools),
        "pool_protocols": {},
        "gross_profit_wei": str(gp),
        "gross_is_estimated": False,
        "profit_token": "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
        "profit_token_raw_amount": str(gp),
        "builder_pay_wei": str(builder_pay_wei),
        "coinbase_wei": str(builder_pay_wei),
        "priority_fee_wei": "0",
        "gas_used": gas_used,
        "base_gas_cost_wei": str(gas_used * 10_000_000_000),
        "payment_channel": "COINBASE_ONLY",
        "callback_bucket": "UNI_CALLBACK",
        "is_eip7702_self_call": False,
        "protocol_gaps": [],
    }


class MockRethClient:
    """Fake loopback Reth client recording every JSON-RPC call for CP-6 tests."""

    def __init__(
        self,
        *,
        head_block: int = 30_000_000,
        calldata_outcomes: Optional[Dict[int, Dict[str, Any]]] = None,
    ) -> None:
        self.rpc_url = "http://127.0.0.1:8545"
        self.reachable = True
        self.head_block = head_block
        self.probe_error = None
        self.rpc_calls = 0
        self.calls_log: List[Dict[str, Any]] = []
        self.calldata_outcomes = calldata_outcomes or {}

    def call(self, method: str, params: List[Any], timeout: Optional[float] = None) -> Dict[str, Any]:
        self.rpc_calls += 1
        self.calls_log.append({"method": method, "params": params})

        if method == "eth_getCode":
            return {"jsonrpc": "2.0", "id": self.rpc_calls, "result": "0x6080604052"}

        if method == "debug_traceCallMany":
            state_ctx = params[1]
            tracer_cfg = params[2]
            bn = int(state_ctx["blockNumber"], 16)
            tracer = tracer_cfg.get("tracer")
            outcome = self.calldata_outcomes.get(bn)

            if tracer == "callTracer":
                if outcome is None:
                    # Harmless probe or default success
                    return {"jsonrpc": "2.0", "id": self.rpc_calls, "result": [[{"gasUsed": "0x5208"}]]}
                if outcome.get("revert"):
                    return {
                        "jsonrpc": "2.0",
                        "id": self.rpc_calls,
                        "result": [
                            [
                                {
                                    "error": "execution reverted",
                                    "gasUsed": hex(outcome.get("gas_used", 180_000)),
                                    "output": "0x",
                                }
                            ]
                        ],
                    }
                miner = outcome.get("miner", TITAN_MINER).lower()
                owner = outcome.get("owner", compare_runs.get_checkpoint_audit_module().DEFAULT_BOTVM_OWNER).lower()
                return {
                    "jsonrpc": "2.0",
                    "id": self.rpc_calls,
                    "result": [
                        [
                            {
                                "gasUsed": hex(outcome.get("gas_used", 180_000)),
                                "calls": [
                                    {"to": miner, "value": hex(outcome.get("coinbase_wei", 0))},
                                    {"to": owner, "value": hex(outcome.get("owner_sweep_wei", 0))},
                                ],
                            }
                        ]
                    ],
                }
            if tracer == "prestateTracer":
                miner = (outcome or {}).get("miner", TITAN_MINER).lower()
                cb = (outcome or {}).get("coinbase_wei", 0)
                return {
                    "jsonrpc": "2.0",
                    "id": self.rpc_calls,
                    "result": [
                        [
                            {
                                "pre": {miner: {"balance": "0x1000"}},
                                "post": {miner: {"balance": hex(0x1000 + cb)}},
                            }
                        ]
                    ],
                }
        raise AssertionError(f"Unexpected RPC call in mock: {method}({params})")


class TestCompareRunsAndCheckpointAudit(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="test-compare-runs-")
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    # ------------------------------------------------------------------
    # 1. Exact (block, source, stream, seq, maker_slot) alignment
    # ------------------------------------------------------------------
    def test_maker_slot_exact_alignment_no_collision_or_inversion(self) -> None:
        old_dir = self.root / "old"
        new_dir = self.root / "new"

        # Same (block=1000, source=state-stream, stream=titan-eu, seq=7),
        # TWO distinct maker_slots: slot0 and slot1.
        # slot0: old bid=100 -> new bid=160 (+60)
        # slot1: old bid=500 -> new bid=420 (-80)
        # If slot0 and slot1 collided, gain/loss would be inverted/corrupted!
        write_jsonl(
            old_dir / "checkpoints.jsonl",
            [
                make_cp_record(
                    "CP-4",
                    1000,
                    seq=7,
                    maker_slot="slot0",
                    canonical_pools=[POOL_PROP_1, POOL_V3_A],
                    sim_gross_wei="200",
                    sim_base_gas_wei="20",
                    sim_coinbase_bid_wei="100",
                ),
                make_cp_record(
                    "CP-5",
                    1000,
                    seq=7,
                    maker_slot="slot0",
                    submitted=True,
                    target_builders=["titan-eu"],
                ),
                make_cp_record(
                    "CP-4",
                    1000,
                    seq=7,
                    maker_slot="slot1",
                    canonical_pools=[POOL_PROP_1, POOL_V3_B],
                    sim_gross_wei="600",
                    sim_base_gas_wei="20",
                    sim_coinbase_bid_wei="500",
                ),
                make_cp_record(
                    "CP-5",
                    1000,
                    seq=7,
                    maker_slot="slot1",
                    submitted=True,
                    target_builders=["titan-eu"],
                ),
            ],
        )
        write_jsonl(
            new_dir / "checkpoints.jsonl",
            [
                make_cp_record(
                    "CP-4",
                    1000,
                    seq=7,
                    maker_slot="slot0",
                    canonical_pools=[POOL_PROP_1, POOL_V3_A],
                    sim_gross_wei="260",
                    sim_base_gas_wei="20",
                    sim_coinbase_bid_wei="160",
                ),
                make_cp_record(
                    "CP-5",
                    1000,
                    seq=7,
                    maker_slot="slot0",
                    submitted=True,
                    target_builders=["titan-eu"],
                ),
                make_cp_record(
                    "CP-4",
                    1000,
                    seq=7,
                    maker_slot="slot1",
                    canonical_pools=[POOL_PROP_1, POOL_V3_B],
                    sim_gross_wei="520",
                    sim_base_gas_wei="20",
                    sim_coinbase_bid_wei="420",
                ),
                make_cp_record(
                    "CP-5",
                    1000,
                    seq=7,
                    maker_slot="slot1",
                    submitted=True,
                    target_builders=["titan-eu"],
                ),
            ],
        )

        report = compare_runs.compare_runs(
            old_dir=str(old_dir),
            new_dir=str(new_dir),
            reth_rpc="none",
            enable_competitors=False,
            out_dir=str(self.root / "out-slot"),
        )
        fd = report["frameDiff"]
        self.assertEqual(fd["matched_frames"], 2)
        self.assertEqual(fd["matched_by_seq_key"], 2)
        self.assertEqual(fd["only_old_waves"], 0)
        self.assertEqual(fd["only_new_waves"], 0)
        # Net bid delta = (+60) + (-80) = -20
        self.assertEqual(int(fd["bid_delta_wei"]), -20)
        self.assertEqual(int(fd["matched_bid_delta_wei"]), -20)

        diffs_by_slot = {d["makerSlot"]: d for d in fd["top_wave_diffs"]}
        self.assertEqual(int(diffs_by_slot["slot0"]["bidDeltaWei"]), 60)
        self.assertEqual(int(diffs_by_slot["slot1"]["bidDeltaWei"]), -80)

    def test_slot0_vs_slot1_mismatch_hard_fails_with_zero_matched_frames(self) -> None:
        old_dir = self.root / "old_slot0"
        new_dir = self.root / "new_slot1"

        write_jsonl(
            old_dir / "checkpoints.jsonl",
            [make_cp_record("CP-4", 1000, seq=7, maker_slot="slot0", sim_coinbase_bid_wei="100")],
        )
        write_jsonl(
            new_dir / "checkpoints.jsonl",
            [make_cp_record("CP-4", 1000, seq=7, maker_slot="slot1", sim_coinbase_bid_wei="100")],
        )

        with self.assertRaises(compare_runs.ZeroMatchedFramesError):
            compare_runs.compare_runs(
                old_dir=str(old_dir),
                new_dir=str(new_dir),
                reth_rpc="none",
                enable_competitors=False,
                out_dir=str(self.root / "out-slot-fail"),
            )

    # ------------------------------------------------------------------
    # 2. Fail-fast non-zero exit when 0 frames match between --old and --new
    # ------------------------------------------------------------------
    def test_cli_fails_fast_on_zero_matched_frames(self) -> None:
        old_dir = self.root / "old_blk1"
        new_dir = self.root / "new_blk2"
        write_jsonl(
            old_dir / "checkpoints.jsonl",
            [make_cp_record("CP-4", 2000, seq=1, maker_slot="slot0", sim_coinbase_bid_wei="100")],
        )
        write_jsonl(
            new_dir / "checkpoints.jsonl",
            [make_cp_record("CP-4", 2001, seq=1, maker_slot="slot0", sim_coinbase_bid_wei="100")],
        )

        proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "compare_runs.py"),
                "--old",
                str(old_dir),
                "--new",
                str(new_dir),
                "--reth-rpc",
                "none",
                "--no-competitors",
                "--out-dir",
                str(self.root / "out-zero-cli"),
            ],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0, f"Expected non-zero exit, got 0. stdout={proc.stdout}")
        self.assertIn("0 matched frames", proc.stderr)

    # ------------------------------------------------------------------
    # 3. Order-independent pool-set matching + UniV4 <pool_manager>:<pool_id>
    # ------------------------------------------------------------------
    def test_order_independent_pool_set_and_univ4_pool_id_no_false_collision(self) -> None:
        run_dir = self.root / "run_v4"
        cache_dir = self.root / "cache_v4"
        bn = 26_740_700

        # Block has TWO distinct UniV4 arbs sharing the SAME V4 PoolManager & UniV3 pool,
        # differing ONLY in `<pool_id>` (AAA vs BBB)!
        arb_v4_aaa = make_arb(
            bn,
            tx_index=2,
            tx_hash="0x" + "1" * 64,
            arb_kind="U_public_other",
            canonical_pools=[f"{V4_PM}:{V4_ID_AAA}", POOL_V3_A],
            builder_pay_wei=500,
        )
        arb_v4_bbb = make_arb(
            bn,
            tx_index=5,
            tx_hash="0x" + "2" * 64,
            arb_kind="U_public_other",
            canonical_pools=[f"{V4_PM}:{V4_ID_BBB}", POOL_V3_A],
            builder_pay_wei=900,
        )
        # Also a Balancer V2 singleton arb to test non-collision on Balancer pool_id
        arb_bal = make_arb(
            bn,
            tx_index=7,
            tx_hash="0x" + "3" * 64,
            arb_kind="U_public_other",
            canonical_pools=[f"{BAL_VAULT}:{V4_ID_AAA}", POOL_V3_B],
            builder_pay_wei=400,
        )
        write_competitor_block(cache_dir, bn, [arb_v4_aaa, arb_v4_bbb, arb_bal])

        # Our run emits ONLY V4 pool AAA — in REVERSED pool order AND mixed case —
        # plus a Balancer wave with a DIFFERENT pool_id (BBB).
        # Expected:
        #   - arb_v4_aaa: CAUGHT (order-independent match!) and beats competitor (650 > 500)
        #   - arb_v4_bbb: MISSED (MUST NOT falsely collide with V4_ID_AAA!)
        #   - arb_bal:    MISSED (Balancer pool_id BBB != AAA!)
        write_jsonl(
            run_dir / "checkpoints.jsonl",
            [
                make_cp_record(
                    "CP-4",
                    bn,
                    source="block-scan",
                    stream_name="block-scan",
                    seq=10,
                    maker_slot="block-scan",
                    canonical_pools=[POOL_V3_A.upper(), f"{V4_PM.upper()}:{V4_ID_AAA.upper()}"],
                    sim_gross_wei="800",
                    sim_base_gas_wei="50",
                    sim_coinbase_bid_wei="650",
                    winner_kind="single",
                    packed_cycles=1,
                ),
                make_cp_record(
                    "CP-5",
                    bn,
                    source="block-scan",
                    stream_name="block-scan",
                    seq=10,
                    maker_slot="block-scan",
                    submitted=True,
                    target_builders=["titan"],
                ),
                make_cp_record(
                    "CP-4",
                    bn,
                    source="block-scan",
                    stream_name="block-scan",
                    seq=11,
                    maker_slot="block-scan",
                    canonical_pools=[f"{BAL_VAULT}:{V4_ID_BBB}", POOL_V3_B],
                    sim_gross_wei="900",
                    sim_base_gas_wei="50",
                    sim_coinbase_bid_wei="700",
                    winner_kind="single",
                    packed_cycles=1,
                ),
            ],
        )

        report = compare_runs.compare_runs(
            single_run_dir=str(run_dir),
            competitor_cache=str(cache_dir),
            reth_rpc="none",
            out_dir=str(self.root / "out-v4"),
        )
        comp = report["competitorAlignment"]
        self.assertTrue(comp["available"])
        self.assertEqual(comp["cacheHits"], 1)
        self.assertEqual(comp["cacheMisses"], 0)
        self.assertEqual(len(comp["perBlock"]), 1)
        row = comp["perBlock"][0]
        self.assertEqual(row["onchain_arbs_total"], 3)
        self.assertEqual(row["caught"], 1)
        self.assertEqual(row["missed"], 2)
        self.assertEqual(row["beats_competitor"], 1)
        self.assertEqual(row["still_losing_to_competitor"], 0)
        self.assertEqual(row["best_bid_gap_wei"], "150")

    # ------------------------------------------------------------------
    # 4. victim_tx_hash alignment for U_victim (cross-run & competitor)
    # ------------------------------------------------------------------
    def test_victim_tx_hash_alignment_across_runs_and_competitors(self) -> None:
        old_dir = self.root / "old_victim"
        new_dir = self.root / "new_victim"
        cache_dir = self.root / "cache_victim"
        bn = 26_740_701
        vhash_1 = "0x" + "d" * 64
        vhash_2 = "0x" + "e" * 64

        # Two U_victim arbs on the SAME block and SAME pools, different victim_tx_hash!
        arb_v1 = make_arb(
            bn,
            tx_index=4,
            tx_hash="0x" + "4" * 64,
            arb_kind="U_victim",
            canonical_pools=[POOL_V3_A, POOL_V3_B],
            builder_pay_wei=1_000,
            victim_tx_hash=vhash_1,
        )
        arb_v2 = make_arb(
            bn,
            tx_index=9,
            tx_hash="0x" + "5" * 64,
            arb_kind="U_victim",
            canonical_pools=[POOL_V3_A, POOL_V3_B],
            builder_pay_wei=2_000,
            victim_tx_hash=vhash_2,
        )
        write_competitor_block(cache_dir, bn, [arb_v1, arb_v2])

        # Old run has NO stable seq (seq=None) for mev-share passA on vhash_1 (bid=800)
        # New run has a DIFFERENT seq (seq=99) for mev-share passA on vhash_1 (bid=1200)
        # AND new run also catches vhash_2 on passB (bid=1500, still losing to 2000).
        write_jsonl(
            old_dir / "checkpoints.jsonl",
            [
                make_cp_record(
                    "CP-1",
                    bn,
                    source="mev-share",
                    stream_name="mev-share",
                    seq=None,
                    maker_slot="passA",
                    seen=True,
                    victim_tx_hash=vhash_1,
                ),
                make_cp_record(
                    "CP-4",
                    bn,
                    source="mev-share",
                    stream_name="mev-share",
                    seq=None,
                    maker_slot="passA",
                    victim_tx_hash=vhash_1,
                    canonical_pools=[POOL_V3_A, POOL_V3_B],
                    sim_gross_wei="1000",
                    sim_base_gas_wei="50",
                    sim_coinbase_bid_wei="800",
                ),
            ],
        )
        write_jsonl(
            new_dir / "checkpoints.jsonl",
            [
                make_cp_record(
                    "CP-1",
                    bn,
                    source="mev-share",
                    stream_name="mev-share",
                    seq=99,
                    maker_slot="passA",
                    seen=True,
                    victim_tx_hash=vhash_1,
                ),
                # Note: CP-4 omits victim_tx_hash (as Rust does) — must inherit from CP-1 via seq=99!
                make_cp_record(
                    "CP-4",
                    bn,
                    source="mev-share",
                    stream_name="mev-share",
                    seq=99,
                    maker_slot="passA",
                    canonical_pools=[POOL_V3_A, POOL_V3_B],
                    sim_gross_wei="1500",
                    sim_base_gas_wei="50",
                    sim_coinbase_bid_wei="1200",
                ),
                make_cp_record(
                    "CP-1",
                    bn,
                    source="mev-share",
                    stream_name="mev-share",
                    seq=100,
                    maker_slot="passB",
                    seen=True,
                    victim_tx_hash=vhash_2,
                ),
                make_cp_record(
                    "CP-4",
                    bn,
                    source="mev-share",
                    stream_name="mev-share",
                    seq=100,
                    maker_slot="passB",
                    canonical_pools=[POOL_V3_A, POOL_V3_B],
                    sim_gross_wei="1800",
                    sim_base_gas_wei="50",
                    sim_coinbase_bid_wei="1500",
                ),
            ],
        )

        report = compare_runs.compare_runs(
            old_dir=str(old_dir),
            new_dir=str(new_dir),
            competitor_cache=str(cache_dir),
            reth_rpc="none",
            out_dir=str(self.root / "out-victim"),
        )
        fd = report["frameDiff"]
        self.assertEqual(fd["matched_frames"], 1)
        self.assertEqual(fd["matched_by_victim_key"], 1)
        self.assertEqual(fd["only_new_waves"], 1)
        self.assertEqual(int(fd["matched_bid_delta_wei"]), 400)  # 1200 - 800

        row = report["competitorAlignment"]["perBlock"][0]
        self.assertEqual(row["onchain_victim"], 2)
        # Old matched ONLY vhash_1 (NOT vhash_2, even though same pools!)
        self.assertEqual(row["old_matched_arbs"], 1)
        self.assertEqual(row["new_matched_arbs"], 2)
        self.assertEqual(row["gained_vs_old"], 1)
        self.assertEqual(row["lost_vs_old"], 0)
        self.assertEqual(row["new_beats_competitor"], 1)  # vhash_1: 1200 > 1000
        self.assertEqual(row["still_losing_to_competitor"], 1)  # vhash_2: 1500 <= 2000
        self.assertEqual(row["best_bid_gap_wei"], "200")

    def test_shifted_victim_seq_does_not_misalign_distinct_victims(self) -> None:
        """
        Regression test: if local `seq` shifts across runs on a victim source
        (old: seq=5769/0xAAA, seq=5770/0xBBB; new: seq=5770/0xAAA, seq=5771/0xBBB),
        Pass 1 MUST NOT blindly pair seq=5770 (0xBBB vs 0xAAA); Pass 2 must align
        0xAAA <-> 0xAAA and 0xBBB <-> 0xBBB cleanly.
        """
        old_dir = self.root / "old_shift"
        new_dir = self.root / "new_shift"
        bn = 26_740_702
        v_aaa = "0x" + "a" * 64
        v_bbb = "0x" + "b" * 64

        write_jsonl(
            old_dir / "checkpoints.jsonl",
            [
                make_cp_record("CP-1", bn, source="mev-share", stream_name="mev-share", seq=5769, maker_slot="passA", seen=True, victim_tx_hash=v_aaa),
                make_cp_record("CP-4", bn, source="mev-share", stream_name="mev-share", seq=5769, maker_slot="passA", sim_gross_wei="200", sim_base_gas_wei="10", sim_coinbase_bid_wei="100"),
                make_cp_record("CP-1", bn, source="mev-share", stream_name="mev-share", seq=5770, maker_slot="passA", seen=True, victim_tx_hash=v_bbb),
                make_cp_record("CP-4", bn, source="mev-share", stream_name="mev-share", seq=5770, maker_slot="passA", sim_gross_wei="1000", sim_base_gas_wei="10", sim_coinbase_bid_wei="900"),
            ],
        )
        write_jsonl(
            new_dir / "checkpoints.jsonl",
            [
                make_cp_record("CP-1", bn, source="mev-share", stream_name="mev-share", seq=5770, maker_slot="passA", seen=True, victim_tx_hash=v_aaa),
                make_cp_record("CP-4", bn, source="mev-share", stream_name="mev-share", seq=5770, maker_slot="passA", sim_gross_wei="230", sim_base_gas_wei="10", sim_coinbase_bid_wei="130"),
                make_cp_record("CP-1", bn, source="mev-share", stream_name="mev-share", seq=5771, maker_slot="passA", seen=True, victim_tx_hash=v_bbb),
                make_cp_record("CP-4", bn, source="mev-share", stream_name="mev-share", seq=5771, maker_slot="passA", sim_gross_wei="960", sim_base_gas_wei="10", sim_coinbase_bid_wei="860"),
            ],
        )

        report = compare_runs.compare_runs(
            old_dir=str(old_dir),
            new_dir=str(new_dir),
            reth_rpc="none",
            enable_competitors=False,
            out_dir=str(self.root / "out-shift"),
        )
        fd = report["frameDiff"]
        self.assertEqual(fd["matched_frames"], 2)
        self.assertEqual(fd["matched_by_seq_key"], 0)
        self.assertEqual(fd["matched_by_victim_key"], 2)
        diffs_by_victim = {d["victimTxHash"]: d for d in fd["top_wave_diffs"]}
        self.assertEqual(int(diffs_by_victim[v_aaa]["bidDeltaWei"]), 30)   # 130 - 100
        self.assertEqual(int(diffs_by_victim[v_bbb]["bidDeltaWei"]), -40)  # 860 - 900

        # Same seq on two completely disjoint victims MUST fail with 0 matched frames
        old_disj = self.root / "old_disj"
        new_disj = self.root / "new_disj"
        write_jsonl(
            old_disj / "checkpoints.jsonl",
            [make_cp_record("CP-1", bn, source="mev-share", stream_name="mev-share", seq=5770, maker_slot="passA", seen=True, victim_tx_hash=v_aaa)],
        )
        write_jsonl(
            new_disj / "checkpoints.jsonl",
            [make_cp_record("CP-1", bn, source="mev-share", stream_name="mev-share", seq=5770, maker_slot="passA", seen=True, victim_tx_hash=v_bbb)],
        )
        with self.assertRaises(compare_runs.ZeroMatchedFramesError):
            compare_runs.compare_runs(
                old_dir=str(old_disj),
                new_dir=str(new_disj),
                reth_rpc="none",
                enable_competitors=False,
                out_dir=str(self.root / "out-disj"),
            )

    # ------------------------------------------------------------------
    # 5. checkpoint-audit.py fails fast when checkpoints.jsonl is absent/empty
    # ------------------------------------------------------------------
    def test_checkpoint_audit_fails_fast_without_checkpoints_jsonl(self) -> None:
        legacy_dir = self.root / "legacy_run"
        legacy_dir.mkdir(parents=True)
        # Even if legacy files exist, checkpoint-audit.py MUST fail fast (0 legacy synthesis!)
        (legacy_dir / "live.log").write_text(
            "[searcher/state-stream] target=26740700 stream=titan-eu seq=1 outcome=profitable_opportunity\n",
            encoding="utf-8",
        )
        (legacy_dir / "state-stream-shadow.jsonl").write_text(
            json.dumps({"targetBlock": 26740700, "streamName": "titan-eu", "snapshotSeq": 1}) + "\n",
            encoding="utf-8",
        )

        proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "checkpoint-audit.py"),
                str(legacy_dir),
                "--reth-rpc",
                "none",
                "--out-dir",
                str(self.root / "out-legacy-fail"),
            ],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("checkpoints.jsonl", proc.stderr)

        # Empty checkpoints.jsonl must also fail fast
        (legacy_dir / "checkpoints.jsonl").write_text("", encoding="utf-8")
        proc_empty = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "checkpoint-audit.py"),
                str(legacy_dir),
                "--reth-rpc",
                "none",
                "--out-dir",
                str(self.root / "out-empty-fail"),
            ],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc_empty.returncode, 0)
        self.assertIn("Empty checkpoints.jsonl", proc_empty.stderr)

    def test_checkpoint_audit_has_no_deleted_legacy_or_hardcoded_symbols(self) -> None:
        src = (SCRIPTS_DIR / "checkpoint-audit.py").read_text(encoding="utf-8")
        self.assertNotIn("synthesize_legacy_checkpoints", src)
        self.assertNotIn("KNOWN_PROPAMM_POOL_TO_MAKER", src)
        self.assertNotIn("eth_usd = 2000.0", src)
        self.assertNotIn("wbtc_eth = 30.0", src)
        self.assertNotIn("scan_cp0_ground_truth", src)
        self.assertNotIn("loader.ts", src)

    def test_checkpoint_audit_runs_with_cached_competitor_block_zero_rpcs(self) -> None:
        run_dir = self.root / "cp_run"
        cache_dir = self.root / "cp_cache"
        out_dir = self.root / "cp_out"
        bn = 26_740_705

        arb = make_arb(
            bn,
            tx_index=1,
            tx_hash="0x" + "9" * 64,
            arb_kind="U_propamm",
            canonical_pools=[POOL_PROP_1, POOL_V3_A],
            builder_pay_wei=500,
        )
        write_competitor_block(cache_dir, bn, [arb])
        write_jsonl(
            run_dir / "checkpoints.jsonl",
            [
                make_cp_record("CP-1", bn, seq=1, seen=True, maker_name="PropA"),
                make_cp_record("CP-2", bn, seq=1, all_pools_in_catalog=True, compiled_leg_ok=True),
                make_cp_record("CP-3", bn, seq=1, cycle_enumerated=True, cycles_found=4, selected_into_seats=True),
                make_cp_record(
                    "CP-4",
                    bn,
                    seq=1,
                    canonical_pools=[POOL_V3_A, POOL_PROP_1],
                    sim_gross_wei="900",
                    sim_base_gas_wei="50",
                    sim_coinbase_bid_wei="700",
                    winner_kind="packed_0x16",
                    packed_cycles=2,
                ),
                make_cp_record(
                    "CP-5",
                    bn,
                    seq=1,
                    submitted=True,
                    target_builders=["titan"],
                    http_status=200,
                    builder_accepted=True,
                ),
            ],
        )

        proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "checkpoint-audit.py"),
                str(run_dir),
                "--reth-rpc",
                "none",
                "--competitor-cache",
                str(cache_dir),
                "--skip-storage-verify",
                "--out-dir",
                str(out_dir),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr}")
        rep = json.loads((out_dir / "checkpoint_audit_report.json").read_text(encoding="utf-8"))
        self.assertEqual(rep["readerMode"], "checkpoints.jsonl")
        self.assertTrue(rep["cp0GroundTruth"]["available"])
        self.assertEqual(rep["cp0GroundTruth"]["cacheHits"], 1)
        self.assertEqual(rep["cp0GroundTruth"]["cacheMisses"], 0)
        self.assertEqual(rep["rethRpc"]["rpcCalls"], 0)
        self.assertEqual(rep["cp0GroundTruth"]["uTotalCount"], 1)
        self.assertEqual(rep["sevenSourceFunnel"]["state-stream"]["cp0MatchedSubmitted"], 1)

    # ------------------------------------------------------------------
    # 6 & 7. Compact output files + Selective CP-6 ONLY on claimed wins!
    # ------------------------------------------------------------------
    def test_compact_outputs_and_selective_cp6_claimed_wins_only(self) -> None:
        old_dir = self.root / "old_cp6"
        new_dir = self.root / "new_cp6"
        cache_dir = self.root / "cache_cp6"
        out_dir = self.root / "out_cp6"

        b1, b2, b3 = 26_740_710, 26_740_711, 26_740_712

        # Block b1: competitor pays 1_000_000; new bids 1_500_000 -> CLAIMED WIN! (MUST trigger CP-6!)
        # Block b2: competitor pays 2_000_000; new bids 1_200_000 -> STILL LOSING (MUST NOT trigger CP-6!)
        # Block b3: competitor pays 1_000_000; new misses completely -> MISSED (MUST NOT trigger CP-6!)
        write_competitor_block(
            cache_dir,
            b1,
            [
                make_arb(
                    b1,
                    tx_index=2,
                    tx_hash="0x" + "a1" * 32,
                    arb_kind="U_propamm",
                    canonical_pools=[POOL_PROP_1, POOL_V3_A],
                    builder_pay_wei=1_000_000,
                    builder="Titan",
                )
            ],
            miner=TITAN_MINER,
            builder="Titan",
        )
        write_competitor_block(
            cache_dir,
            b2,
            [
                make_arb(
                    b2,
                    tx_index=3,
                    tx_hash="0x" + "a2" * 32,
                    arb_kind="U_propamm",
                    canonical_pools=[POOL_PROP_1, POOL_V3_B],
                    builder_pay_wei=2_000_000,
                    builder="Titan",
                )
            ],
            miner=TITAN_MINER,
            builder="Titan",
        )
        write_competitor_block(
            cache_dir,
            b3,
            [
                make_arb(
                    b3,
                    tx_index=1,
                    tx_hash="0x" + "a3" * 32,
                    arb_kind="U_public_other",
                    canonical_pools=[POOL_V3_A, POOL_V3_B],
                    builder_pay_wei=1_000_000,
                    builder="Beaverbuild",
                )
            ],
            miner=BEAVER_MINER,
            builder="Beaverbuild",
        )

        # Old run only caught b2 (bid 1_100_000) and missed b1 & b3
        write_jsonl(
            old_dir / "checkpoints.jsonl",
            [
                make_cp_record("CP-1", b1, seq=1, seen=True),
                make_cp_record(
                    "CP-4",
                    b2,
                    seq=2,
                    canonical_pools=[POOL_PROP_1, POOL_V3_B],
                    sim_gross_wei="1500000",
                    sim_base_gas_wei="100000",
                    sim_coinbase_bid_wei="1100000",
                ),
                make_cp_record("CP-5", b2, seq=2, submitted=True, target_builders=["titan"]),
                make_cp_record("CP-1", b3, seq=3, seen=True),
            ],
        )

        # New run catches b1 (CLAIMED WIN: 1_500_000 > 1_000_000, with calldata_hex!)
        # and b2 (STILL LOSING: 1_200_000 <= 2_000_000), misses b3
        write_jsonl(
            new_dir / "checkpoints.jsonl",
            [
                make_cp_record("CP-1", b1, seq=1, seen=True),
                make_cp_record(
                    "CP-4",
                    b1,
                    seq=1,
                    canonical_pools=[POOL_V3_A, POOL_PROP_1],
                    sim_gross_wei="2000000",
                    sim_base_gas_wei="100000",
                    sim_coinbase_bid_wei="1500000",
                    sim_gas_used=180_000,
                    calldata_hex="0x1234567890abcdef",
                ),
                make_cp_record("CP-5", b1, seq=1, submitted=True, target_builders=["titan"]),
                make_cp_record(
                    "CP-4",
                    b2,
                    seq=2,
                    canonical_pools=[POOL_PROP_1, POOL_V3_B],
                    sim_gross_wei="1600000",
                    sim_base_gas_wei="100000",
                    sim_coinbase_bid_wei="1200000",
                    sim_gas_used=180_000,
                    calldata_hex="0xdeadbeefcafebabe",
                ),
                make_cp_record("CP-5", b2, seq=2, submitted=True, target_builders=["titan"]),
                make_cp_record("CP-1", b3, seq=3, seen=True),
            ],
        )

        # Mock Reth: b1 BotVM calldata pays 1_500_000 to coinbase and sweeps enough to cover gas -> WOULD_LAND!
        mock_reth = MockRethClient(
            calldata_outcomes={
                b1: {
                    "miner": TITAN_MINER,
                    "gas_used": 180_000,
                    "coinbase_wei": 1_500_000,
                    "owner_sweep_wei": 5_000_000_000_000_000,
                }
            }
        )

        report = compare_runs.compare_runs(
            old_dir=str(old_dir),
            new_dir=str(new_dir),
            competitor_cache=str(cache_dir),
            reth_client=mock_reth,
            with_cp6=True,
            out_dir=str(out_dir),
        )

        # Verify CP-6 ONLY traced block b1 (NEVER b2 or b3!)
        trace_blocks_called = [
            int(c["params"][1]["blockNumber"], 16)
            for c in mock_reth.calls_log
            if c["method"] == "debug_traceCallMany"
        ]
        self.assertTrue(len(trace_blocks_called) >= 1)
        self.assertEqual(set(trace_blocks_called), {b1})
        self.assertNotIn(b2, trace_blocks_called)
        self.assertNotIn(b3, trace_blocks_called)

        cp6 = report["cp6ClaimedWins"]
        self.assertEqual(cp6["claimedWinCount"], 1)
        self.assertEqual(cp6["casesEvaluated"], 1)
        self.assertEqual(cp6["verdictCounts"], {"WOULD_LAND": 1})

        # Verify all 3 compact durable outputs exist and match exact CSV columns
        csv_path = out_dir / "per_block_summary.csv"
        md_path = out_dir / "per_block_summary.md"
        json_path = out_dir / "compare_report.json"
        self.assertTrue(csv_path.is_file())
        self.assertTrue(md_path.is_file())
        self.assertTrue(json_path.is_file())

        with open(csv_path, "r", encoding="utf-8") as fh:
            reader = list(csv.DictReader(fh))
        self.assertEqual(tuple(reader[0].keys()), compare_runs.AB_CSV_COLUMNS)
        self.assertEqual(len(reader), 3)

        by_bn = {int(r["block_number"]): r for r in reader}
        self.assertEqual(by_bn[b1]["gained_vs_old"], "1")
        self.assertEqual(by_bn[b1]["new_beats_competitor"], "1")
        self.assertEqual(by_bn[b1]["best_bid_gap_wei"], "500000")
        self.assertEqual(by_bn[b1]["cp6_verdict"], "WOULD_LAND")

        self.assertEqual(by_bn[b2]["old_matched_arbs"], "1")
        self.assertEqual(by_bn[b2]["new_matched_arbs"], "1")
        self.assertEqual(by_bn[b2]["still_losing_to_competitor"], "1")
        self.assertEqual(by_bn[b2]["best_bid_gap_wei"], "-800000")
        self.assertEqual(by_bn[b2]["cp6_verdict"], "")

        self.assertEqual(by_bn[b3]["new_matched_arbs"], "0")
        self.assertEqual(by_bn[b3]["best_bid_gap_wei"], "")
        self.assertEqual(by_bn[b3]["cp6_verdict"], "")

        # Verify compact file sizes (< 32 KB for 3 blocks)
        self.assertLess(csv_path.stat().st_size, 4096)
        self.assertLess(md_path.stat().st_size, 8192)
        self.assertLess(json_path.stat().st_size, 32768)

    def test_shadow_enrichment_fills_arb_tx_hash_without_legacy_synthesis(self) -> None:
        run_dir = self.root / "shadow_enrich"
        cache_dir = self.root / "shadow_cache"
        bn = 26_740_720
        our_tx = "0x" + "f" * 64

        write_competitor_block(
            cache_dir,
            bn,
            [
                make_arb(
                    bn,
                    tx_index=0,
                    tx_hash=our_tx,
                    arb_kind="U_propamm",
                    canonical_pools=[POOL_PROP_1, POOL_V3_A],
                    builder_pay_wei=5_000,
                )
            ],
        )
        # checkpoints.jsonl omits arb_tx_hash; state-stream-shadow.jsonl provides it!
        write_jsonl(
            run_dir / "checkpoints.jsonl",
            [
                make_cp_record(
                    "CP-4",
                    bn,
                    seq=42,
                    maker_slot="slot0",
                    canonical_pools=[POOL_PROP_1, POOL_V3_A],
                    sim_gross_wei="6000",
                    sim_base_gas_wei="500",
                    sim_coinbase_bid_wei="5000",
                ),
                make_cp_record("CP-5", bn, seq=42, maker_slot="slot0", submitted=True, target_builders=["titan"]),
            ],
        )
        write_jsonl(
            run_dir / "state-stream-shadow.jsonl",
            [
                {
                    "targetBlock": bn,
                    "streamName": "titan-eu",
                    "snapshotSeq": 42,
                    "bundleMode": "slot0",
                    "arbTxHash": our_tx,
                    "coinbaseBidWei": "5000",
                    "netProfitWei": "500",
                }
            ],
        )

        report = compare_runs.compare_runs(
            single_run_dir=str(run_dir),
            competitor_cache=str(cache_dir),
            reth_rpc="none",
            out_dir=str(self.root / "out-shadow-enrich"),
        )
        row = report["competitorAlignment"]["perBlock"][0]
        # Even though bid == comp_pay (5000 == 5000), our_tx == arb_tx_hash -> landedOurs -> beats_competitor=1!
        self.assertEqual(row["caught"], 1)
        self.assertEqual(row["beats_competitor"], 1)
        self.assertEqual(row["still_losing_to_competitor"], 0)

    def test_checkpoint_audit_all_7_sources_stage1_telemetry_contract(self) -> None:
        """Mirrors crates/mev-core/tests/stage1_telemetry.rs assertions 1-for-1."""
        run_dir = self.root / "stage1_contract"
        out_dir = self.root / "stage1_contract_out"
        bn = 26_740_800
        specs = [
            ("state-stream", "titan-eu", "slot0", "titan", True),
            ("state-stream", "titan-eu", "slot1", "titan", False),
            ("public-mempool", "public-mempool", "passA", "flashbots", False),
            ("mev-share", "mev-share", "passB", "flashbots-mev-share", False),
            ("servo", "servo", "passA", "servo", False),
            ("mev-blocker", "mev-blocker", "passA", "mev-blocker", False),
            ("block-scan", "block-scan", "block-scan", "beaverbuild", False),
            ("claim", "claim", "claim", "titan", False),
        ]
        rows: List[Dict[str, Any]] = []
        seq = 2000
        for src, stream, slot, builder, is_packed in specs:
            seq += 1
            rows.append(make_cp_record("CP-1", bn, source=src, stream_name=stream, seq=seq, maker_slot=slot, seen=True))
            rows.append(
                make_cp_record(
                    "CP-2",
                    bn,
                    source=src,
                    stream_name=stream,
                    seq=seq,
                    maker_slot=slot,
                    all_pools_in_catalog=True,
                    quoted_edges=42,
                    r2_probed_edges=8,
                    compiled_leg_ok=True,
                )
            )
            rows.append(
                make_cp_record(
                    "CP-3",
                    bn,
                    source=src,
                    stream_name=stream,
                    seq=seq,
                    maker_slot=slot,
                    cycle_enumerated=True,
                    cycles_found=16,
                    selected_into_seats=True,
                    seats_selected=8,
                )
            )
            rows.append(
                make_cp_record(
                    "CP-4",
                    bn,
                    source=src,
                    stream_name=stream,
                    seq=seq,
                    maker_slot=slot,
                    canonical_pools=[POOL_V3_A, POOL_V3_B],
                    sim_gross_wei="250000000000000",
                    sim_gas_used=290_000,
                    sim_base_gas_wei="30000000000000",
                    sim_coinbase_bid_wei="200000000000000",
                    winner_kind="packed_0x16" if is_packed else "single",
                    packed_cycles=2 if is_packed else 1,
                )
            )
            rows.append(
                make_cp_record(
                    "CP-5",
                    bn,
                    source=src,
                    stream_name=stream,
                    seq=seq,
                    maker_slot=slot,
                    submitted=True,
                    channel="builder_bundle",
                    target_builders=[builder],
                    http_status=200,
                    builder_accepted=True,
                )
            )
        write_jsonl(run_dir / "checkpoints.jsonl", rows)

        proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "checkpoint-audit.py"),
                str(run_dir),
                "--reth-rpc",
                "none",
                "--skip-storage-verify",
                "--out-dir",
                str(out_dir),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr}")
        rep = json.loads((out_dir / "checkpoint_audit_report.json").read_text(encoding="utf-8"))
        self.assertEqual(rep["readerMode"], "checkpoints.jsonl")
        self.assertEqual(rep["invalidCheckpointLines"], 0)
        self.assertGreaterEqual(rep["schemaVersions"]["cp-audit-v1"], 40)
        for src in compare_runs.get_checkpoint_audit_module().ALL_SOURCES:
            f = rep["sevenSourceFunnel"][src]
            self.assertGreaterEqual(f["cp1Seen"], 1, src)
            self.assertGreaterEqual(f["cp2Quoted"], 1, src)
            self.assertGreaterEqual(f["cp3Enumerated"], 1, src)
            self.assertGreaterEqual(f["cp4Sized"], 1, src)
            self.assertGreaterEqual(f["cp5Submitted"], 1, src)
        self.assertGreaterEqual(rep["packing0x16Stats"]["packed0x16Waves"], 1)
        self.assertGreaterEqual(rep["builderReceiptBreakdown"]["accepted"], 8)
        for slot in ("slot0", "slot1", "passA", "passB"):
            self.assertGreaterEqual(rep["makerSlotBreakdown"][slot]["waves"], 1, slot)

    def test_packed_0x16_superset_vs_single_cycle_strict_matching(self) -> None:
        cpa = compare_runs.get_checkpoint_audit_module()
        arb_a = cpa.normalize_pool_set([POOL_PROP_1, POOL_V3_A])
        arb_v4_bbb = cpa.normalize_pool_set([f"{V4_PM}:{V4_ID_BBB}", POOL_V3_A])
        packed_wave = cpa.normalize_pool_set([POOL_PROP_1, POOL_V3_A, POOL_V3_B])

        # Packed 0x16 wave containing both pools of arb_a matches as packed_pool_superset
        self.assertEqual(cpa.pools_match_arb(packed_wave, arb_a, is_packed=True), "packed_pool_superset")
        # Single-cycle 3-pool wave must NOT falsely match a 2-pool arb
        self.assertIsNone(cpa.pools_match_arb(packed_wave, arb_a, is_packed=False))
        # Packed wave must NOT falsely match a V4 pool it did not include
        self.assertIsNone(cpa.pools_match_arb(packed_wave, arb_v4_bbb, is_packed=True))

    def test_selective_cp6_revert_and_wrong_builder_verdicts(self) -> None:
        run_dir = self.root / "cp6_verdicts_run"
        cache_dir = self.root / "cp6_verdicts_cache"
        out_dir = self.root / "cp6_verdicts_out"
        b_rev, b_wrong = 26_740_810, 26_740_811

        write_competitor_block(
            cache_dir,
            b_rev,
            [
                make_arb(
                    b_rev,
                    tx_index=1,
                    tx_hash="0x" + "11" * 32,
                    arb_kind="U_propamm",
                    canonical_pools=[POOL_PROP_1, POOL_V3_A],
                    builder_pay_wei=500_000,
                    builder="Titan",
                )
            ],
            miner=TITAN_MINER,
            builder="Titan",
        )
        write_competitor_block(
            cache_dir,
            b_wrong,
            [
                make_arb(
                    b_wrong,
                    tx_index=2,
                    tx_hash="0x" + "22" * 32,
                    arb_kind="U_propamm",
                    canonical_pools=[POOL_PROP_1, POOL_V3_B],
                    builder_pay_wei=500_000,
                    builder="Beaverbuild",
                )
            ],
            miner=BEAVER_MINER,
            builder="Beaverbuild",
        )
        write_jsonl(
            run_dir / "checkpoints.jsonl",
            [
                make_cp_record(
                    "CP-4",
                    b_rev,
                    seq=1,
                    canonical_pools=[POOL_PROP_1, POOL_V3_A],
                    sim_gross_wei="900000",
                    sim_base_gas_wei="100000",
                    sim_coinbase_bid_wei="700000",
                    calldata_hex="0xdeadbeef01",
                ),
                make_cp_record("CP-5", b_rev, seq=1, submitted=True, target_builders=["titan"]),
                make_cp_record(
                    "CP-4",
                    b_wrong,
                    seq=2,
                    canonical_pools=[POOL_PROP_1, POOL_V3_B],
                    sim_gross_wei="900000",
                    sim_base_gas_wei="100000",
                    sim_coinbase_bid_wei="700000",
                ),
                make_cp_record("CP-5", b_wrong, seq=2, submitted=True, target_builders=["titan"]),
            ],
        )

        mock_reth = MockRethClient(calldata_outcomes={b_rev: {"revert": True, "gas_used": 120_000}})
        report = compare_runs.compare_runs(
            single_run_dir=str(run_dir),
            competitor_cache=str(cache_dir),
            reth_client=mock_reth,
            with_cp6=True,
            out_dir=str(out_dir),
        )
        by_bn = {int(r["block_number"]): r for r in report["competitorAlignment"]["perBlock"]}
        self.assertEqual(by_bn[b_rev]["cp6_verdict"], "LOST_REVERT")
        self.assertEqual(by_bn[b_wrong]["cp6_verdict"], "WRONG_BUILDER")
        self.assertEqual(report["cp6ClaimedWins"]["verdictCounts"], {"LOST_REVERT": 1, "WRONG_BUILDER": 1})

    def test_full_cache_hit_makes_zero_rpc_calls_even_with_default_reth_url(self) -> None:
        run_dir = self.root / "zero_rpc_run"
        cache_dir = self.root / "zero_rpc_cache"
        bn = 26_740_820
        write_competitor_block(
            cache_dir,
            bn,
            [
                make_arb(
                    bn,
                    tx_index=0,
                    tx_hash="0x" + "77" * 32,
                    arb_kind="U_public_other",
                    canonical_pools=[POOL_V3_A, POOL_V3_B],
                    builder_pay_wei=100,
                )
            ],
        )
        write_jsonl(
            run_dir / "checkpoints.jsonl",
            [
                make_cp_record(
                    "CP-4",
                    bn,
                    source="block-scan",
                    stream_name="block-scan",
                    seq=1,
                    maker_slot="block-scan",
                    canonical_pools=[POOL_V3_A, POOL_V3_B],
                    sim_coinbase_bid_wei="150",
                    sim_gross_wei="200",
                    sim_base_gas_wei="10",
                )
            ],
        )
        # Pass an unreachable loopback port — if any RPC/probe were attempted it would touch network
        # and bump rpcCalls; full cache hit MUST do 0 RPC calls!
        report = compare_runs.compare_runs(
            single_run_dir=str(run_dir),
            competitor_cache=str(cache_dir),
            reth_rpc="http://127.0.0.1:19999",
            out_dir=str(self.root / "zero_rpc_out"),
        )
        self.assertTrue(report["competitorAlignment"]["available"])
        self.assertEqual(report["competitorAlignment"]["cacheHits"], 1)
        self.assertEqual(report["competitorAlignment"]["cacheMisses"], 0)
        self.assertEqual(report["rethRpc"]["rpcCalls"], 0)

    def test_cp6_missing_calldata_is_fail_closed_unverified(self) -> None:
        run_dir = self.root / "no_cd_run"
        cache_dir = self.root / "no_cd_cache"
        bn = 26_740_830
        write_competitor_block(
            cache_dir,
            bn,
            [
                make_arb(
                    bn,
                    tx_index=1,
                    tx_hash="0x" + "88" * 32,
                    arb_kind="U_propamm",
                    canonical_pools=[POOL_PROP_1, POOL_V3_A],
                    builder_pay_wei=1_000_000,
                )
            ],
        )
        write_jsonl(
            run_dir / "checkpoints.jsonl",
            [
                make_cp_record(
                    "CP-4",
                    bn,
                    seq=1,
                    canonical_pools=[POOL_PROP_1, POOL_V3_A],
                    sim_gross_wei="2000000",
                    sim_base_gas_wei="100000",
                    sim_coinbase_bid_wei="1500000",
                    sim_gas_used=180_000,
                ),
                make_cp_record("CP-5", bn, seq=1, submitted=True, target_builders=["titan"]),
            ],
        )
        report = compare_runs.compare_runs(
            single_run_dir=str(run_dir),
            competitor_cache=str(cache_dir),
            reth_client=MockRethClient(),
            with_cp6=True,
            out_dir=str(self.root / "no_cd_out"),
        )
        self.assertEqual(report["cp6ClaimedWins"]["verdictCounts"], {"UNVERIFIED_NO_CALLDATA": 1})

    def test_cp6_prestate_miner_parity_mismatch_fails_closed(self) -> None:
        run_dir = self.root / "bad_parity_run"
        cache_dir = self.root / "bad_parity_cache"
        bn = 26_740_831
        write_competitor_block(
            cache_dir,
            bn,
            [
                make_arb(
                    bn,
                    tx_index=1,
                    tx_hash="0x" + "99" * 32,
                    arb_kind="U_propamm",
                    canonical_pools=[POOL_PROP_1, POOL_V3_A],
                    builder_pay_wei=1_000_000,
                )
            ],
        )
        write_jsonl(
            run_dir / "checkpoints.jsonl",
            [
                make_cp_record(
                    "CP-4",
                    bn,
                    seq=1,
                    canonical_pools=[POOL_PROP_1, POOL_V3_A],
                    sim_gross_wei="2000000",
                    sim_base_gas_wei="100000",
                    sim_coinbase_bid_wei="1500000",
                    sim_gas_used=180_000,
                    calldata_hex="0x1234567890abcdef",
                ),
                make_cp_record("CP-5", bn, seq=1, submitted=True, target_builders=["titan"]),
            ],
        )

        class MismatchReth(MockRethClient):
            def call(self, method: str, params: List[Any], timeout: Optional[float] = None) -> Dict[str, Any]:
                if method == "debug_traceCallMany" and params[2].get("tracer") == "prestateTracer":
                    self.rpc_calls += 1
                    miner = TITAN_MINER.lower()
                    return {
                        "jsonrpc": "2.0",
                        "id": self.rpc_calls,
                        "result": [[{"pre": {miner: {"balance": "0x1000"}}, "post": {miner: {"balance": "0x1001"}}}]],
                    }
                return super().call(method, params, timeout=timeout)

        mock = MismatchReth(
            calldata_outcomes={
                bn: {
                    "miner": TITAN_MINER,
                    "gas_used": 180_000,
                    "coinbase_wei": 1_500_000,
                    "owner_sweep_wei": 5_000_000_000_000_000,
                }
            }
        )
        report = compare_runs.compare_runs(
            single_run_dir=str(run_dir),
            competitor_cache=str(cache_dir),
            reth_client=mock,
            with_cp6=True,
            out_dir=str(self.root / "bad_parity_out"),
        )
        self.assertEqual(report["cp6ClaimedWins"]["verdictCounts"], {"LOST_REVERT": 1})

    def test_rsi_gate_allows_dropping_old_ghost_wave_when_gaining_real_win(self) -> None:
        old_dir = self.root / "gate_ok_old"
        new_dir = self.root / "gate_ok_new"
        cache_dir = self.root / "gate_ok_cache"
        b_ghost = 26_740_840
        b_win = 26_740_841
        write_competitor_block(
            cache_dir,
            b_ghost,
            [make_arb(b_ghost, tx_index=1, tx_hash="0x" + "aa" * 32, arb_kind="U_victim", canonical_pools=[POOL_V3_A, POOL_V3_B], builder_pay_wei=2_000_000, victim_tx_hash="0x" + "11" * 32)],
        )
        write_competitor_block(
            cache_dir,
            b_win,
            [make_arb(b_win, tx_index=2, tx_hash="0x" + "bb" * 32, arb_kind="U_propamm", canonical_pools=[POOL_PROP_1, POOL_V3_A], builder_pay_wei=1_000_000)],
        )
        write_jsonl(
            old_dir / "checkpoints.jsonl",
            [
                make_cp_record("CP-4", b_ghost, source="public-mempool", stream_name="public-mempool", seq=1, victim_tx_hash="0x" + "11" * 32, canonical_pools=[POOL_V3_A, POOL_V3_B], sim_gross_wei="500000", sim_base_gas_wei="100000", sim_coinbase_bid_wei="300000"),
                make_cp_record("CP-1", b_win, seq=2, seen=True),
            ],
        )
        write_jsonl(
            new_dir / "checkpoints.jsonl",
            [
                make_cp_record("CP-1", b_ghost, source="public-mempool", stream_name="public-mempool", seq=1, victim_tx_hash="0x" + "11" * 32, seen=True),
                make_cp_record("CP-4", b_win, seq=2, canonical_pools=[POOL_PROP_1, POOL_V3_A], sim_gross_wei="2000000", sim_base_gas_wei="100000", sim_coinbase_bid_wei="1500000", sim_gas_used=180_000, calldata_hex="0x1234567890abcdef"),
                make_cp_record("CP-5", b_win, seq=2, submitted=True, target_builders=["titan"]),
            ],
        )
        mock = MockRethClient(calldata_outcomes={b_win: {"miner": TITAN_MINER, "gas_used": 180_000, "coinbase_wei": 1_500_000, "owner_sweep_wei": 5_000_000_000_000_000}})
        report = compare_runs.compare_runs(old_dir=str(old_dir), new_dir=str(new_dir), competitor_cache=str(cache_dir), reth_client=mock, with_cp6=True, out_dir=str(self.root / "gate_ok_out"))
        self.assertEqual(report["competitorAlignment"]["totals"]["lost_vs_old"], 1)
        gate = compare_runs.evaluate_rsi_gate(report)
        self.assertTrue(gate["passed"], f"expected gate PASS, got {gate}")

    def test_rsi_gate_fails_on_losing_verified_victim_win(self) -> None:
        old_dir = self.root / "gate_fail_old"
        new_dir = self.root / "gate_fail_new"
        cache_dir = self.root / "gate_fail_cache"
        b_vic = 26_740_850
        b_p1 = 26_740_851
        b_p2 = 26_740_852
        write_competitor_block(cache_dir, b_vic, [make_arb(b_vic, tx_index=1, tx_hash="0x" + "cc" * 32, arb_kind="U_victim", canonical_pools=[POOL_V3_A, POOL_V3_B], builder_pay_wei=1_000_000, victim_tx_hash="0x" + "22" * 32)])
        write_competitor_block(cache_dir, b_p1, [make_arb(b_p1, tx_index=1, tx_hash="0x" + "dd" * 32, arb_kind="U_propamm", canonical_pools=[POOL_PROP_1, POOL_V3_A], builder_pay_wei=1_000_000)])
        write_competitor_block(cache_dir, b_p2, [make_arb(b_p2, tx_index=1, tx_hash="0x" + "ee" * 32, arb_kind="U_propamm", canonical_pools=[POOL_PROP_1, POOL_V3_B], builder_pay_wei=1_000_000)])
        write_jsonl(
            old_dir / "checkpoints.jsonl",
            [
                make_cp_record("CP-4", b_vic, source="public-mempool", stream_name="public-mempool", seq=1, victim_tx_hash="0x" + "22" * 32, canonical_pools=[POOL_V3_A, POOL_V3_B], sim_gross_wei="2000000", sim_base_gas_wei="100000", sim_coinbase_bid_wei="1500000", sim_gas_used=180_000, calldata_hex="0x111111111111"),
                make_cp_record("CP-5", b_vic, source="public-mempool", stream_name="public-mempool", seq=1, submitted=True, target_builders=["titan"]),
                make_cp_record("CP-1", b_p1, seq=2, seen=True),
                make_cp_record("CP-1", b_p2, seq=3, seen=True),
            ],
        )
        write_jsonl(
            new_dir / "checkpoints.jsonl",
            [
                make_cp_record("CP-1", b_vic, source="public-mempool", stream_name="public-mempool", seq=1, victim_tx_hash="0x" + "22" * 32, seen=True),
                make_cp_record("CP-4", b_p1, seq=2, canonical_pools=[POOL_PROP_1, POOL_V3_A], sim_gross_wei="2000000", sim_base_gas_wei="100000", sim_coinbase_bid_wei="1500000", sim_gas_used=180_000, calldata_hex="0x222222222222"),
                make_cp_record("CP-5", b_p1, seq=2, submitted=True, target_builders=["titan"]),
                make_cp_record("CP-4", b_p2, seq=3, canonical_pools=[POOL_PROP_1, POOL_V3_B], sim_gross_wei="2000000", sim_base_gas_wei="100000", sim_coinbase_bid_wei="1500000", sim_gas_used=180_000, calldata_hex="0x333333333333"),
                make_cp_record("CP-5", b_p2, seq=3, submitted=True, target_builders=["titan"]),
            ],
        )
        mock = MockRethClient(calldata_outcomes={b: {"miner": TITAN_MINER, "gas_used": 180_000, "coinbase_wei": 1_500_000, "owner_sweep_wei": 5_000_000_000_000_000} for b in (b_vic, b_p1, b_p2)})
        report = compare_runs.compare_runs(old_dir=str(old_dir), new_dir=str(new_dir), competitor_cache=str(cache_dir), reth_client=mock, with_cp6=True, out_dir=str(self.root / "gate_fail_out"))
        gate = compare_runs.evaluate_rsi_gate(report)
        self.assertFalse(gate["passed"])
        self.assertTrue(any("U_victim verified true wins regressed" in r for r in gate["reasons"]), f"unexpected reasons: {gate['reasons']}")


if __name__ == "__main__":
    unittest.main()
