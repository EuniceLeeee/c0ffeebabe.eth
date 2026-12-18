# Hermes A/B `<experiment_id>`

仅用于[受保护的 A/B](../HERMES.md)。当前部署脚本与生产双路门禁不兼容。根据真实证据填写，示例值没有验收效力。

- 预注册单一假设、主因、成功判据、样本与资源预算。路线类填真实正 EV 样本、预期阶段变化和固定回放。系统性改动填正负对照、覆盖、输出、公平性、CPU、延迟、预算及假阳性。
- 记录改动与冻结 SHA、独立验证、实测配对区块、剔除项、双路漏斗和外部校准。附逐笔可比机会差距、清单与回执、手工封印、工具对比和独立复核。
- 判定与关闭前核实 B 已停并填 `b_stopped=true`。胜出还须填写 `mergeability` 的 `current_main_commit`、`tested_base_is_current` 和 `evidence`，证明测试基线仍是当前主线。
- 分支动作随判定推进。胜出 `pending_merge → merged_deleted`，落败 `pending_delete → deleted_unmerged`，未决 `retained`。归档器补 `closing_branch_tip`，胜出还须 `merge_commit`。后续解决按原判据归档。记录所有发现的 `owner` 和 `carry_to_round`。

```ab_experiment
{
  "schema_version": 3,
  "experiment_id": "<id>",
  "problem_id": "<learning-case-or-finding-id>",
  "branch": "ab/<problem>",
  "base_commit": "<40-char-sha>",
  "challenger_commit": "<40-char-sha>",
  "change_class": "capability",
  "hypothesis": "<causal hypothesis and semantic success criterion>",
  "input_mode": "shared",
  "lane_mode": "dual",
  "infrastructure_shakedown": false,
  "expected_runtime_view_delta": false,
  "allowed_config_delta": [],
  "a": {
    "commit": "<40-char-sha>",
    "config_hash": "<sha256>",
    "universe_hash": "<sha256>",
    "discovery_to_block": 0,
    "blockscan_view_hash": "<64-char-keccak-without-0x>",
    "blockscan_graph_hash": "<64-char-keccak-without-0x>"
  },
  "b": {
    "commit": "<40-char-sha>",
    "config_hash": "<sha256>",
    "universe_hash": "<sha256>",
    "discovery_to_block": 0,
    "blockscan_view_hash": "<64-char-keccak-without-0x>",
    "blockscan_graph_hash": "<64-char-keccak-without-0x>"
  },
  "window": {
    "min_paired_blocks": 120,
    "warmup_blocks": 10,
    "measured_from_block": 0,
    "measured_to_block": 0
  },
  "fairness": {
    "same_block_window": false,
    "paired_blocks": 0,
    "champion_restart_delta": 0,
    "champion_pid_changed": false,
    "challenger_restarts": 0,
    "a_universe_hash_after": "unavailable",
    "b_universe_hash_after": "unavailable",
    "a_blockscan_view_hash_after": "unavailable",
    "b_blockscan_view_hash_after": "unavailable",
    "a_blockscan_graph_hash_after": "unavailable",
    "b_blockscan_graph_hash_after": "unavailable"
  },
  "deterministic_gate": { "result": "pass", "evidence": "<hypothesis-specific check command/result>" },
  "production_evidence": {
    "searcher_behavior_change": true,
    "strategy_kind": "block-scan",
    "trigger_kind": "standing-state",
    "route_scope": "dex-dex",
    "position_conserving": true,
    "posture": {
      "victim_dependent": false,
      "keeper": false,
      "inventory": false,
      "private_path": false,
      "credit": false,
      "sandwich": false,
      "jit_lp": false
    }
  },
  "analysis": {
    "agent_manual_author": "<orchestrator>",
    "agent_manual_verdict": "inconclusive",
    "agent_manual_evidence": "<independent causal analysis written before script result>",
    "agent_manual_written_at": "<ISO-8601 timestamp when the manual verdict was persisted>",
    "agent_manual_artifact": "ab-<id>-manual.json",
    "agent_manual_artifact_sha256": "<sha256 of exact manual artifact bytes>",
    "comparator_started_at": "<later ISO-8601 timestamp captured before starting the indexed comparator>",
    "script_exit_code": 1,
    "script_assessment": "inconclusive",
    "script_artifact": "<relative redacted compare.json path>",
    "reconciliation": "inconclusive",
    "tool_selection": {
      "capability_query": ["<hypothesis-specific-capability>", "competitor-window", "classification", "block-scan", "ab", "comparison"],
      "selected_tools": ["<successfully executed current indexed IDs; never copy a fixed tool list>"],
      "catalog_check_exit_code": 0,
      "evidence_manifest": "ab-<id>-tools.json",
      "evidence_manifest_sha256": "<sha256 of exact machine execution manifest bytes>"
    },
    "adversarial_review": {
      "verdict": "inconclusive",
      "evidence": "<fresh non-author evidence>",
      "reviewer": "<fresh reviewer distinct from agent_manual_author>"
    }
  },
  "final_verdict": "needs_escalation",
  "branch_action": "retained",
  "b_stopped": false,
  "evidence_bundle": "<redacted evidence paths>"
}
```

[旧路线诊断](../../../analysis/src/ab-canary.ts)仅接受 `blockscan-hunt.ts` 和 `backrun-hunt.ts`。当前仓库缺少这两个入口，相关验收标为未验证。历史分析走[统一回放](../HISTORICAL-GAP.md)，其结果不能替代旧诊断凭证。

Step-1 JSON 按[外部校准检查](../../../analysis/src/cli/hermes-gate.ts)填写 `ab_external_calibration`。无可比样本仍要提交校准证据，填 `comparable_txs=[]` 和 `next_problem_id=none:no_comparable_sample`。

```step1
run_id: <experiment_id>
window_blocks: <from>..<to>
watchlist: <all current EOAs>
watchlist_profile: <current profile_id>
artifact: docs/research/reports/step1-<experiment_id>.json
method: manual-onchain-trace
fable_manual: no
```

纯基础设施验证要求运行树相同、共享输入、零配置与视图差异、仅报告变动。声明 `infrastructure_shakedown=true`、`AB_SHAKEDOWN=1`、`deterministic_gate.result=not_applicable`，省略 `production_evidence`，验证 `--expect-equal --require-output-match`。只允许归档报告。
