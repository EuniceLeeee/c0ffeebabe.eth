# MEV Flash Arbitrage

以太坊原子套利搜索器。区块扫描和 Backrun 使用同一套运行时。默认 `SEARCHER_DRY_RUN=1`。

| 任务 | 入口 |
| --- | --- |
| 生产与回放共用模块 | [createProductionRuntime](listener/src/searcher/production-runtime.ts) · [Live 入口](listener/src/searcher/main.ts) |
| 限额运行与策略选择 | [人工操作入口](scripts/cloud-live.mjs) · [单进程单策略](scripts/bounded-live-launcher.mjs) |
| 历史交易、区块、地址或 Live Run | [统一回放](docs/research/HISTORICAL-GAP.md) · [CLI](listener/src/searcher/live-dryrun-replay-cli.ts) |
| Family 发现、报价和执行 | [Selector 定义](listener/src/searcher/venues/selector-native/) · [验收](docs/research/gates.md) |
| 链上执行器与本地测试 | [合约](src/) · [Foundry 测试](test/) |

从仓库根目录查看当前参数或执行针对性检查。

```sh
npm --prefix listener run searcher:replay-live -- --help
npm --prefix listener run accept:protocols -- --help
npm --prefix listener run build:live
```

[脚本清单](listener/package.json) · [实盘安全边界](docs/live-safety-envelope.md)
