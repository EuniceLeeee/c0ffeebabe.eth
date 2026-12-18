# 验收标准

按实际改动选择验证范围，保留可复核的版本、输入、状态和产物。构建通过只说明实现可编译。缺样本、RPC 失败或未执行的步骤标为未验证。

## Family 与共用管线

- 从 [Selector 定义](../../listener/src/searcher/venues/selector-native/)、[Family 接口](../../listener/src/searcher/venues/adapter-family-plugin.ts)和[运行时](../../listener/src/searcher/venues/selector-native-runtime.ts)确认归属。验证反向身份、方向、金额、舍入、限制、实际到账和失败路径。检查定价依赖变化能触发刷新，复用数据仍与当前来源匹配。
- 在 `listener/` 按改动选用 `npm run build:live`、`test:selector-ready`、`test:selector-programs` 和 `test:foundation-gates`。生成物通过仓库脚本更新。检查共用接口时覆盖所有受影响的 Family。
- 正式协议验收从 [accept:protocols](../../listener/src/searcher/test/protocol-acceptance-cli.ts) 进入。按[实际判据](../../listener/src/searcher/test/protocol-acceptance-test.ts)核对交易发现覆盖、有效报价、真实样本的编译与执行守恒、状态变化绑定和因果验证。Claim 另有[独立验收](../../listener/src/searcher/claim/claim-acceptance-gates.ts)。
- `--selector` 仍跑全套，但会限制展示和退出码统计范围，并使全局 Gate 4 的 `engineVerified` 为假。全局验收须去掉此参数，核对逐族 receipt。`--enforce-active` 将失败判定限定在启用族，隔离输出用 `--acceptance-root DIR`。

## 确定性修复

[历史样本](../../analysis/src/historical-gap.ts)限正净收益、资金守恒的公开闭环。Backrun 须有真实 swap 或预言机更新触发。排除 keeper、奖励、库存、私有路径、信用策略、夹击和 JIT-LP。

[历史回放](HISTORICAL-GAP.md)用于诊断。要宣称修复，先在相同历史输入上复现基线失败并验证修复，再由独立可信的生产者生成、认证[证据](templates/six-step-validation.md)，交给[结果判定器](../../analysis/src/six-step-judgment.ts)。

```sh
npm --prefix analysis run six-step-validation-gate -- --input "$RECEIPT"
```

| 结论 | 必要证据 |
| --- | --- |
| `adapter_fixed` | 同一执行族和 fixture 的稳定失败或未注册翻转为 Adapter Replay 通过。可固定路线，前两步标为 `bypassed`。金额、报价、计划和 calldata 由生产代码生成。 |
| `adapter_merge_ready` | 另需所有受影响 Family 的完整样本、符合性验证、可信生产者未被改动及独立的 `family_local` 边界凭证。仅覆盖该族改动。 |
| `production_gap_fixed` | 同一运行和状态锚的六步全过。生产入口自然发现和枚举，完整排序和选取，自主选额，独立最终模拟成功，生产 EV 放行且净值为正。目标路线仅在输出冻结后由验证器比对。 |

六步依次为发现与准入建图、路线枚举、精确报价、计划与选额、fork 最终模拟、生产 EV。逐步绑定同一链、区块哈希和状态根、触发及前缀、配置与路线。取首个失败、拒绝或无法继续的步骤，后续保留未执行状态。

- Backrun 因果验证冻结同一交易、图和配置。比较父块、仅触发、完整有序前缀。父块已有机会则复核 BlockScan。仅触发与完整前缀须在路线、最终模拟和 EV 符号上一致，分歧时检查多交易依赖。
- 最终模拟须核对编译产物、偿还、资金守恒和残余持仓。仅当可信证据完整且独立复核确认旧工具误报时，才可将其列为范围外诊断。安全门与正式验证失败一律保留。
- 正式历史修复分支按[历史报告](templates/historical-gap.md)及 `historical-gap-gate` 核对既有分支、证据和变更归属。按根因复用已有修复，判定结果不授予部署或删分支权限。

## 系统性改动

涉及跨族准入、图规模、候选分布、排序、订单流可见性或延迟时，预先确定正负样本、输出和资源指标，按 [HERMES](HERMES.md) 做同输入配对 A/B。单笔回放仅支持该样本的结论。
