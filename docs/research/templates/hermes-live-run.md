# Hermes — Live Run `<run_id>`

按 [HERMES](../HERMES.md) 填写。只记录脱敏证据。

```yaml
run_id:
date:
window:
config:
cu_budget:
cu_spent:
codex:
turn_class:
inputs:
  redacted_log:
  redacted_events_summary:
  competitor_cross_reference:
  key_tx_links: []
```

```step1
run_id:
window_blocks:        # <from>..<to>
watchlist:            # 全部 EOA
watchlist_profile:    # live-competitors.json 的 profile_id
artifact:             # 含 coverage_kpi 的 Step-1 JSON
method: manual-onchain-trace
fable_manual: no      # 按实际交接填 yes 或 no
```

## Run Facts

- 运行版本、区块范围、模式、状态来源、重启及前后差异
- 分列 BlockScan 和 Backrun 漏斗、`pipeline_dropped`、主要损失、模拟与净 EV
- 入口覆盖、订单流可见性、可比竞品、逐腿覆盖和 `coverage_kpi`
- 独立判断、能力查询、实际执行 ID、清单路径与 SHA-256、回执、结果差异

## Claude Final Decision

- 主因、证据、选择与未做项

## Implementation Brief

- `searcher_behavior_change`、改动范围、负责人、验收判据

## 实施与独立复核

| 次数 | author | reviewer | ran_gate | finding | 处置与复验 |
| --- | --- | --- | --- | --- | --- |
| 1 | | | | | |

## Findings Ledger

| finding | owner | carry_to_round | status |
| --- | --- | --- | --- |
| | | | |

## Claude Final Approval

- 行为变化、验证范围、基线与复验结果
- `hermes_gate`、审批结论、证据和未验证项
- 下轮事项或停止条件

`fable_manual: yes` 时附以下记录，按 [Method Trace](../../analysis/README.md) 填写。

## Method Trace

```text
task_class:       competitor_path | bundle_postmortem | architecture_review | replay_fixture | protocol_leg | implementation
tools_used:
evidence_order:
analysis_frame:
sanity_checks:
tool_gap:         none | <缺陷和对应 LearningCase>
codify_next:      no | <具体的改动和验证>
distill_for_opus: <可复用的规则>
```
