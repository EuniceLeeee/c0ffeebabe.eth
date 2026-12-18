# 统一历史回放

使用 [searcher:replay-live](../../listener/src/searcher/live-dryrun-replay-cli.ts)，别名 `searcher:competitor-gap`。回放和 Live 通过 [createProductionRuntime](../../listener/src/searcher/production-runtime.ts) 共用生产逻辑，回放仅记录模拟结果。

```sh
SEARCHER_DRY_RUN=1 npm --prefix listener run searcher:replay-live -- --tx "$TX_HASH" --replay-mode production --strict-cutoff
```

- 批量输入可将 `--tx` 替换为 `--tx-file`、`--address`、`--shadow-log` 或 `--live-run`。单块用 `--target-block N`，区间再传 `--through-block M`。
- CLI 默认 `diagnostic`。验证生产能力显式用 `production`。默认代码来自工作区，复核指定发布版本用 `--runtime-source release --release-dir DIR`。核实实际版本和配置。
- 先核对原始交易、回执、调用和余额变化。批量入口自动[分类](../../listener/src/searcher/competitor-triage.ts)并按覆盖情况分组回放。`--no-replay` 只做初筛。

## Ready 与状态

1. 优先匹配 [Live 快照](../../listener/src/searcher/runtime/live-snapshot-client.ts)。指定 Live Run 时也可复用对应发布包。引擎不匹配时可单独复用 Ready 表并重新预热价格。
2. 先读 manifest、`readyWindow` 和子任务日志，核实来源及起止块。[验收表增量刷新](../../listener/src/searcher/test/protocol-acceptance-test.ts)沿用原表或 Parquet 的起点，可覆盖数十天。回放缺可用包时，[共享 SQL 冷建](../../listener/src/searcher/runtime/sql-ready-builder.ts)的 `--ready-window-blocks` 默认 7,200 块。不要用这个默认值推算实际覆盖天数。
3. 短窗口漏边时，先复核当时的完整 Ready。可用 `--ready-dir` 提供已验证的包，或在单块模式按当时的起点和截止块用 `--from-block`、`--to-block` 重建。证据不足时保留缺口，禁止拿未来数据判定当时可发现性。
4. 对目标块 N，BlockScan 从 N−2 预热、在 N−1 上搜索。Backrun 从 N−1 加真实触发与有序前缀。`--strict-cutoff` 限制 Ready 的截止块，独立于 `--replay-mode`。

批量结果读 `replay-analysis-report.json`，按需追到 `summary.json`、`details.jsonl` 和子任务摘要。见[交易归因](tx-gap-analysis-format.md)与[正式验收](gates.md)。
