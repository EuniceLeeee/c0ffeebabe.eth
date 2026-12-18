# 架构复核

按 [HERMES 13](../HERMES.md) 触发。用当前代码和本轮原始资料重新生成交接。两位复核者独立判断后再对照。

1. 先核对入口总量、过滤比例和未观测来源，区分策略可见性与市场机会。样本不足则扩窗或注明限制。
2. 选至少两笔有真实净收益的可比机会，至少一笔自行从原始数据找出。沿接收、图、路线、选额、报价、最终模拟和 EV 逐段核实，给出首个断点和差额。
3. 记录 `localized_lever`、关键数字的来源、次要解释、区分两者的证据和可证伪实验。检查已有实现，给出 `decision: epic | funnel-fix` 及首个可验证改动。
4. 填满下表 12 项判断，并附 [Method Trace](../../analysis/README.md)，`task_class` 用 `architecture_review`。

## Architecture Coverage Matrix
| axis | decision | repo mechanism | missing piece | gate |
|---|---|---|---|---|
| strategy source |  |  |  |  |
| edge model |  |  |  |  |
| universe/admission |  |  |  |  |
| planner |  |  |  |  |
| quote/pnl |  |  |  |  |
| state/freshness |  |  |  |  |
| sim/replay |  |  |  |  |
| execution |  |  |  |  |
| safety/position |  |  |  |  |
| learning/auto-close |  |  |  |  |
| observability/tooling |  |  |  |  |
| non-goals/isolation |  |  |  |  |
