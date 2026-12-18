# HERMES

只在已授权的自主运行、实盘、交接或 A/B 中使用。先读 [安全规则](../../AGENTS.md)、[实盘边界](../live-safety-envelope.md)和[验收标准](gates.md)。任何流程、节点标记或历史授权都不能扩大本次权限。

## Mechanics

- 核实任务范围、部署版本、进程、运行模式、租约和预算。只通过受保护入口操作。禁止手动重启、抢占资源或中断测量。常规测量遇有效 B 租约或重复轮次时退出。
- 常规轮次每次最多 1000 Alchemy CU。限额实盘前核实每个测试钱包的上限与起始余额，禁止重置已有基准。任一低于基准的 50% 时按安全边界熔断、撤销实盘标记并报告。模式异常立即停止。
- 每轮一份[测量报告](templates/hermes-live-run.md)，保存到 `docs/research/reports/live-run-<run_id>-hermes.md`。记录版本、输入、窗口、资源、判断、验收和待办。
- **Step-1** 每个测量窗口都要提交 `step1` 和配套产物。按[当前观察名单](../../analysis/config/live-competitors.json)扫描所有 EOA 及其执行器，记录 `profile_id`。按 `analysis_mode` 全查或按结果抽样。至少一笔关键交易用独立来源复核，样本不足时扩窗或注明不足。
- 生产 JSON 用 `schema_version: 3`。`run_analysis` 填 `funnel`、`dominant_drop`、`events_source`、`lane_mode: dual` 及 `lanes.block_scan`、`lanes.backrun` 各自的漏斗和主要损失。`intake_audit` 填 `pending_received`、`pending_filtered`、`mevshare_enabled`。
- [hermes-gate](../../analysis/src/cli/hermes-gate.ts) 的 `--emit-kpi` 仅生成待补全的 `coverage_kpi`。填完后在 `analysis/` 下运行 `npm run hermes-gate -- <报告路径>`，通过才记录 `hermes_gate: PASS`。

## Rounds

0. 读取上轮结论及未决事项。核对开销、节点保护和并发占用。macOS 后台任务检查防休眠进程。
1. [限额启动器](../../scripts/bounded-live-launcher.mjs)按单进程单策略运行。Hermes v3 生产验收要求同窗覆盖 BlockScan 与公共内存池 Backrun，禁用 MEV-Share。缺任一路、断连或 `SEARCHER_EVENTS_PATH` 未实际写入时，窗口不完整。禁止擅自补开实例。
2. 按 `run_id` 分段对比 `pipeline_dropped`。对 `no_candidate_plans` 依次查闪电贷可借性、路径模板、图覆盖和不支持的路线形态。追到最终模拟和净 EV。
3. 对照同窗竞品和自身未入块交易。先核对原始调用、资产守恒、净收益和机会来源。仅比较[范围内的闭环](gates.md)。区分原子机会与有真实触发的 Backrun。单笔净收益低于 0.1 美元记为微利。单凭优先费或未观测到交易无法证明订单流来源。
4. 两名分析者从同一原始资料独立定位首个瓶颈，互不预览结论。按规则 17 复核后比较差异，记录主因、替代解释和验证方法。
5. 根据决定和实施范围修改，独立复核。按规则 12 验收，按规则 13 交接。

## A/B Canary

**当前[部署脚本](../../scripts/deploy-ab-challenger.sh)只接受 `blockscan-only`，无法满足[生产门禁](../../analysis/src/ab-canary.ts)要求的 `dual`。** 只能做范围内的诊断。禁止绕过门禁、冒用基础设施验证或以单路结果批准生产部署。

- 已授权实验使用受信主线脚本，先查租约并受保护地回收失效实例。唯一 B 租约有效时跳过，禁止重启 A。过期或崩溃须停 B、恢复 A 的 CPU、保留分支及证据。
- 从当前 `origin/main` 与已部署 A 相同的提交新建 `ab/*`。每轮一个未被占用的假设，先提交[预注册报告](templates/hermes-ab-canary.md)。只改一项运行行为。冻结测试通过的远端提交，此后只允许本报告和它引用的证据。工具和门禁修改须单独前置。
- 输入必须为 `shared`，`allowed_config_delta=[]`。同源、同区块、同截止和不可变快照。核对视图及图哈希，差异须预声明并获准。钱包、BotVM、端口、日志隔离，CPU 均分。B 禁自动重启。租约 300–7200 秒，暂停 60–1800 秒。续期须复验安全与身份且实际延长硬时限，单纯延时失败保留原截止。
- 双路分别计数。剔除全量预热、预算截断和多块追赶，明确胜负要求零重启。先暂停 B，恢复 A 的 CPU。按规则 17 对照同窗竞品并校准分类，缺样本如实记零。用 `ab-manual-verdict` 先封存独立判断和日志哈希，再启动对比。决策清单须同时覆盖 `competitor-window,classification,block-scan,ab,comparison` 和假设所需能力。
- 性能胜出要求 `--require-output-match` 且零输出差异。正确性和能力胜出须 `deterministic_gate.result=pass`。能力胜出、疑似假阳性、指标与因果冲突或未决均须新非作者复核。机械失败只重试一次，两次实施停滞或三次复核未通过则升级。
- `ab-canary-gate --phase decision` 有否决权。B 停止后按判定提交推送证据，受信脚本核对报告后关闭。仅授权的明确胜负交给 [ab-promotion-close](../../analysis/src/ab-promotion-close.ts) 归档、验证、受保护地清理精确分支及干净工作树，再验 `--phase close`。胜出只合并冻结提交，落败只归档。主线漂移或未完成关闭时禁止推进。
- 未决标 `needs_escalation`，保留远端分支。选题前和胜出合并后按授权执行 `ab-resolution-sweep -- --apply`。遗留路线须有 [main 上的解决声明](resolutions/README.md)，绑定原报告与分支顶端，原始回放在旧基线失败且在后续主线通过，归档后才可清理。系统性问题须另起正式 A/B 复验原样本和资源判据。禁止手工删除。

## Governance（固定编号）

1. 只按 `Claude Final Decision` 和 `Implementation Brief` 实施。
2. 以最终决定为准，由主持方记录审批，实施者与复核者分离。
3. 结论回到当前代码和实际数据核实。
4. 文档改动当轮提交并推送。只提交脱敏证据。
5. 各自维护负责的段落，保留他人改动。
6. 修复阻断项及范围内的 P1 后复验。延期注明负责人、原因和下轮安排。
7. 每轮最多三次复核，每次包含复核与处置。
8. 第三次后明确通过、未通过、延期或阻断，并落实负责人。
9. 非作者亲自执行检查，记录 `ran_gate` 和 `finding` 后方可批准。
10. 每轮前检查单次、每日 CU 上限及复核次数，记录 `cu_spent`。
11. 命令行分派用 [codex-run.sh](../../scripts/codex-run.sh)，明确文件范围与权限，不改全局配置。脚本依赖 `caffeinate`，默认启动监控 30 秒，运行软限 10–15 分钟、硬限 25–30 分钟。核对输出文件及预期差异。连续两次达到硬限且无进展才算停滞。记录真实环境限制，代做仅限明确的机械改动。无人值守可换实施者，保持独立复核。A/B 按专用升级规则处理。
12. 按[结果判据](gates.md)区分 Adapter、生产复现和系统性 A/B。无行为证据标为 `observability-only`。
13. 每项发现填 `owner`、`carry_to_round`，逾期先处理或由人工终止。Brief 填 `searcher_behavior_change`，只允许连续一轮纯观测，下一轮须验证行为变化或升级。同类缺口单窗 ≥3 例或连续 ≥2 轮，建立分阶段验收的 `epic`，禁逐池特判。真实正 EV 的非微利 `simSuccess` 连续两轮未增长，按[架构复核](templates/architecture-review.md)重新独立审查。
14. 已授权多轮任务内自行决策，记录选择、理由和未做项。仅在该工作流期间使用 `/tmp/mev-workflow-active`。资金、密钥、上限、越界广播、信用持仓及预算限制遵循安全门。
15. 活跃轮次持续到完成或明确停止条件。状态汇报不能替代后续动作。关闭时释放本轮资源。
16. 手工证据与工具结论有分歧时，由新的非作者裁决。确认缺陷须在本轮建立对应 `tooling_defect`、修复、加回归、复跑并记录 `codify_commit`。仅本轮引用的未关闭缺陷阻塞，人工终止记 `human_killed`。旧工具例外限[验收标准](gates.md)所述范围。`fable_manual: yes` 时附[八字段 Method Trace](../analysis/README.md)，架构复核另附 12 轴矩阵。
17. 先独立查原始证据。再在 `analysis/` 下运行 `npm run tool-index -- --check`，按能力检查推荐集与备选项。同窗至少覆盖 `competitor-window,classification,block-scan` 及假设所需能力。交易归因另加 `single-transaction,competitor-loss,causality,pnl`。通过 `tool-run` 执行并对照，记录查询、成功 ID、清单路径、SHA-256 和回执。缺覆盖、未执行或仅 fixture 不能作为实测证据。重复使用或已有分类的临时检查应在本轮固化。
