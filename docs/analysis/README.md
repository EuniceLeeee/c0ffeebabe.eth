# 学习记录

仅在要求学习记录时从可核对的会话记录和执行证据生成。未知项标明未知。只写可审计的操作、依据和结果，保留脱敏后的记录。Hermes 交接另按 [规则 16](../research/HERMES.md) 执行。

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

架构复核需附 [12 轴矩阵](../research/templates/architecture-review.md)。发现工具缺陷须按 HERMES 16 复核和关闭。

在 `analysis/` 下执行 `npm run method-trace-check -- <记录文件>` 和 `npm run distill-harvest`。后者从本目录和轮次报告生成[方法库](../distill/method-traces.md)。记录验证、汇总、缺陷处置和决策日志更新情况。
