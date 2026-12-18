# 交易归因

先给出能否复现、首个有证据的断点、影响和最小修复位置。单笔与批量都用[统一历史回放](HISTORICAL-GAP.md)。

- **事实**　核对交易哈希、区块和顺序、同块资金依赖、真实触发、调用与资产变化。按收付连续性和直接调用确定有序闭环，另计借还、利润处置、gas 和直接支付，避免重复扣费。
- **覆盖**　按腿核对实际调用目标、方向、身份、Ready 边和价格。分别说明历史与当前实现的覆盖，以及补齐 Family 后是否还有堵点。
- **结果**　结合 `coreVerdict`、`replayOutcome`、模拟毛利和净 EV 定位。Backrun 对照 `actualPrefixReplay`、`liveObservedReplay` 和 `orderflowVisibility`，有录制帧时核对 `stateStreamReplays`。看不到订单流证据时保留未知。
- **复核**　记录运行版本、有效配置、Ready 来源和窗口、状态锚、证据路径与未跑项。工具结论与链上事实有分歧时，保留原始结果并复核。同一原因的样本合并说明。
