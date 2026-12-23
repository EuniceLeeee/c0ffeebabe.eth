# MEV Flash Arbitrage

## 1. 工作原则

以当前工作区源码、实际配置和运行产物为准。只改任务范围内的文件，保留他人改动，运行对应检查并说明未验证项。
`AGENTS.md` 与 `CLAUDE.md` 保持一致。修改 Markdown 时，当轮只提交并推送本次改动。

## 2. 架构边界

- Live 和历史回放共用 `listener/src/searcher/production-runtime.ts`。
- Family 负责链上身份反查、发现、状态依赖、报价、容量和执行编码。禁止按实例白名单准入。协议分支、ABI、存储布局和数学留在 Family 内。
- 中央管线负责通用调度、图、枚举、选额和安全检查。估值和 gas 策略独立。缓存由所属模块维护。新增通用能力须有契约测试。
- 动工前边界决策树：
  - 一次性临时分析 -> 仅写到 `replay/scratch/`（已 gitignore，绝不进入 `listener/src/` 或 `scripts/`）；
  - 长期提交的分析 / 审计 / 对比 -> 仅扩展 `searcher:replay-live`（`live-dryrun-replay-cli.ts` + `competitor-triage.ts` + `live-run-victim-selector.ts` + `live-run-gap-report.ts`），复用已编译的 `selector-*.json`（`FamilyCallFoldingPolicy`）和 `VictimFlightRecorder`；严禁放入 Live 目录或新增平行 `scripts/` 分析工具；
  - Live 修改边界 -> 仅允许策略逻辑与经由统一 `createOrderflowObserver` 的轻量非阻塞原始事实落盘；严禁任何离线归因/trace 代码。

## 3. 回放与验收

- 历史分析用 `searcher:replay-live`，按当时的 Ready 窗口和区块状态[统一回放](docs/research/HISTORICAL-GAP.md)。
- 目标是资金守恒的 DEX ↔ DEX 或 DEX ↔ 无许可协议闭环。Backrun 需真实触发和因果证据。最终模拟、偿还、持仓和 EV 检查失败或缺证据时拒绝执行。
- Family 验收用 `accept:protocols`。编译、单族验收、生产机会复现各按[验收标准](docs/research/gates.md)给出结论。

## 4. 安全规则（编号固定）

1. 主网签名和广播须明确人工授权。限额实盘须满足节点标记、钱包上限、盈利模拟和 EV 门禁。使用真实资金密钥、追加资金、提高上限或越界广播须重新授权。历史授权不自动生效。见[实盘边界](docs/live-safety-envelope.md)。
2. 默认 `SEARCHER_DRY_RUN=1`，改变运行模式须授权。
3. 执行正确性测试在本地 fork 上进行。
4. 禁止泄露或提交密钥、含凭据的 RPC 地址、`.env`、原始日志和 JSONL。原始数据放在忽略目录，报告须脱敏。
5. 脚本默认关闭广播，广播须显式传入 `--broadcast`。
6. 准确描述实际行为，禁止掩饰操作或规避控制。

## 5. 专项流程

- 交易归因先查原始证据，诊断工具按 `analysis` 的 `tool-index` 选取并通过 `tool-run` 核对。[学习记录](docs/analysis/README.md)仅按要求生成。
- Claude Workflow 分派遵循[现有钩子](scripts/hooks/guard-workflow-codex-first.py)，调用 Codex CLI 用 `scripts/codex-run.sh`。
- Family 开发用 `codex/*`。自主运行、实盘、交接和 A/B 先读 [HERMES](docs/research/HERMES.md)，遵守授权范围、资源上限、独立复核和分支门禁。
