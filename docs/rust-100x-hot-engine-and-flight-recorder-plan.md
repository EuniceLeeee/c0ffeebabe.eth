# MEV 热路径 Rust 化 100× 时效性架构 + 全量 Victim 黑匣子复现与卡点归因总方案

> **适用环境**：法兰克福 GCP `mev-eu-fra-reth`（`c3-standard-8-lssd`，8 vCPU Intel Sapphire Rapids / 32 GiB RAM / 737 GiB NVMe RAID0，本地 Reth 2.12.1 + Nimbus CL，Titan-EU 1.5 ms RTT，零 Alchemy 实盘）  
> **基线来源**：法兰克福首轮零 Alchemy 实盘 `live-2026-12-22T10-37-00-231Z-7b71de09`（`HEAD = 8dadaffc`，BotVM v5 `0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9`，108 协议族 / 176,788 条 SQL 边）  
> **核心原则**：**控制面留在 TypeScript（108 族适配器/编译器、SQL 准入、风控 Permit、结算账本 0 重写），热路径全面 Rust 化 + 直连本地 Reth 状态；同时将“全量 Victim 零开销黑匣子 + 确定性复现 + 12 阶段卡点归因”作为一等公民原生内建在 Rust 热引擎中。**

---

## 一、现状实测基线：延迟死在哪里？为什么现在查不清卡点？

### 1. 法兰克福实盘实测耗时剖析

| 路径 | 实测 `p50` | 实测 `p90` / 尾部 | 根因剖析（代码与日志实证） |
|---|---:|---:|---|
| **Titan-EU / Bombora State Stream** | **`59–73 ms`** | **`96–105 ms`**<br>*(单帧 miss 飙到 `90 ms`)* | ① WS 收帧后 Node.js V8 `JSON.parse` 17 场所 × 175 slots 耗 `2–4 ms`；<br>② R2 虽然 `r2RpcCrit=0ms`，但 `r2=18–27ms` 里真 REVM 仅 `7–11ms`，其余 **`11–17 ms` 纯粹是 JS `JSON.stringify` ↔ Rust `serde_json` ↔ V8 `JSON.parse`**（`listener/src/searcher/simulator/r2-local.ts`），且每 100ms 重复探价 **未变价的 80%+ 边**；<br>③ R3a 对 `16 环 × 6 档 = 96 次` 跑标准解释器 REVM（`listener/rust-enumerator/src/inproc_revm.rs`）+ 又一轮 JSON 跨边界；<br>④ **~45% 的帧出现 `r3aFb=1`（仅缺 1 个 storage slot）**，退回 JS 发本地 HTTP `debug_traceCall`/`eth_simulateV1`，**读本机磁盘上已有的 32 字节白花 `+32–47 ms`**。<br>实盘后果：半程 42 块就被顶掉 `preemptedInFlight=344`、超时 `deadline_or_aborted=592`、过期 `slotDeadlineDropped=1,037`。 |
| **Mempool / MEV Blocker / SERVO Backrun** | **`121.9 ms`**<br>*(实发盈利单 `218 ms`)* | **`425.9 ms`**<br>*(p99 `1,509 ms`)* | `listener/src/searcher/backrun/victim-evaluator.ts` 串行发 **3 轮 HTTP `eth_simulateV1` 到本机 Reth**（Round 1 受害模拟 `40–65ms` + Round 2 探价 `15–70ms` + Round 3a 扫量 `30–58ms`），再加 JS 准备 `27ms` + V8 GC 尾部抖动。 |
| **新块切换增量定价** | **`2,237 ms`**<br>*(+ `2,630 ms` headerLag)* | **`3,692 ms`** | 每块仅 `~200–500` 条边状态变化，却由 Node.js 走 HTTP 批量 `eth_call` 拉本地 Reth 再做 61ms overlay 投影；叠加出块到达等待，**每个 12s slot 开头近 5 秒处于旧块盲区**。 |

### 2. 当前可观测性与复现能力的 4 个缺口

现有代码已有 `observed-orderflow-journal.ts`、`state-stream-frames.jsonl`、`backrun-shadow.jsonl`、`state-stream-historical-replay.ts`，但离“**每个看到的 Victim 都能一键复现并定位卡在哪一步**”仍有 4 个结构性缺口：

1. **淘汰/卡住的 Victim 缺少细粒度诊断载荷**：大量被丢弃的 Victim（`no_impacted_pools`、`deadline_or_aborted`、`no_overlay_cycles`、`no_profitable_amount`、`slotDeadlineDropped`）只有聚合计数，没保留“触碰了哪些不在 108 族里的新池子、哪条边探价最慢/报错、最近乎盈利的近似环差几个 bps、被哪一帧在哪个子步骤顶掉”；
2. **多文件数据割裂**：原始交易在 `orderflow-journal/segment-*.bin`，帧在 `state-stream-frames.jsonl`，路由在 `routes.jsonl`，发包在 `events.jsonl`，日志在 `live.log`，缺乏以统一 `victimTraceId` 串联的单一条目索引；
3. **缺少当时内存价格视图版本号**：只知道 `txHash + parentBlockHash` 但不知道当时内存 `overlay` 的精确 epoch 版本与运行参数快照，导致事后复现选环可能漂移；
4. **缺少出块后自动与链上赢家对账**：无法自动判定我们错失某笔链上 Backrun 究竟是因为 **到达慢了（Latency） / 出价低了（Bribe） / 缺池缺族（Coverage） / 路由或扫量不如对手（Sizing/Route） / 被误杀（False-Negative）**。

---

## 二、总体架构：Rust 一体化极速热引擎 + 原生零开销黑匣子

在现有 `listener/rust-enumerator`（已有 `650 KB` 生产 Rust：`inproc_revm.rs`、`joint_dfs.rs`、`closure.rs`、`fast_sign.rs`、`keccak.rs`）基础上，演进为统一的 **`mev-hot-engine`**：

```mermaid
flowchart TB
    subgraph CP["控制面 Control Plane (Node.js / TypeScript — 冷启动 & 异步治理, 108族代码0重写)"]
        C1["108 族协议编译器 + SQL Catalog<br/>一次性导出二进制 ProbeTemplate + BotVM v5 ProgramTemplate"]
        C2["风控 Permit 控制器 (1Hz 原子刷新)<br/>钱包余额 / 块窗 / EV 门禁"]
        C3["离线复现与归因工具 (scripts/replay-victim.mjs)<br/>精准复现 / What-If 反事实 / 链上赢家自动对比"]
    end

    subgraph RETH_BOX["本机 Reth 2.12.1 + Nimbus CL (绑定 CPU 0-3)"]
        CL["Nimbus CL (Beacon SSE 推送)<br/>+ 欧洲优质 Trusted Peers"] --> RETH["Reth 执行层<br/>/mnt/reth/mainnet/db/mdbx.dat (260GB NVMe)"]
        RETH -->|"ExEx 零拷贝推送 (UDS / SHM, <50us)<br/>新块 BundleStateDiff + Pending Tx"| SHM["共享状态通道"]
    end

    subgraph RUST["Rust 极速热引擎 mev-hot-engine (绑定 CPU 4-7, 零 JSON, 零 HTTP, 零 GC)"]
        ING["原生异步收流层 (tokio + simd-json)<br/>Titan-EU / Bombora / SERVO / MEV-Blocker / Reth ExEx"]
        DB["Zero-Miss 三级 StateDB<br/>L0 帧/Victim Overlay (15ns)<br/>L1 本块热状态缓存 (50ns)<br/>L2 只读 mmap Reth MDBX (1-5us, 0 HTTP!)"]
        R1["S3: 受害 Tx 进程内 REVM 模拟<br/>直出精确 StateDiff + Touched Pools (0.15ms)"]
        R2["S4: 增量 R2 探价<br/>仅重算 Witness∩DirtySlots 脏边 (0.08-0.15ms)"]
        DFS["S5: 增量局部 CSR 寻路 (joint_dfs)<br/>只扫脏边邻域 (0.05-0.15ms)"]
        R3["S6-S7: 并行 revmc AOT R3a+R3b 合一<br/>单点预筛 + 细化 + EV 门禁 + 早停 (0.20-0.50ms)"]
        SIGN["S9: 原生 fast_sign (secp256k1 汇编, 35us)<br/>+ 预热 HTTP/2 TLS 并发直发多 Builder"]
        FR["无锁环形黑匣子 Flight Recorder RingBuffer<br/>每个阶段写固定 256B 定长结构体 (<150ns, 0 阻塞)"]

        ING -->|"S0-S2 收流/去重/准入"| R1
        ING -->|"State Stream 帧级 Slot Diff"| R2
        SHM --> DB
        DB --> R1 & R2 & R3
        R1 --> R2 --> DFS --> R3 --> SIGN
        ING & R1 & R2 & DFS & R3 & SIGN -.->|"原子追加 <150ns"| FR
    end

    subgraph REC["异步落盘与复现存储 (独立低优线程, 永不阻塞热路径)"]
        FR --> WRITER["Rust Zstd 分段落盘 + SQLite 索引<br/>flight-recorder/traces-*.bin.zst + index.sqlite"]
        WRITER --> C3
    end

    C1 -->|"冷启动一次性下发二进制模板"| RUST
    C2 -->|"共享内存 Permit 快照"| R3
```

### 职责切分（为什么零功能损失）
- **TypeScript 控制面保留**：全部 108 族协议适配器、SQL 准入与 Touch 绑定、BotVM v5 指令编译、Permit 生命周期、结算审计与发包对账——**一行协议业务逻辑不重写**，冷启动一次性导出二进制指令模板给 Rust。
- **Rust 热路径接管**：状态读取（MDBX/ExEx）、订单流收帧、受害 tx 模拟（R1）、增量探价（R2）、增量寻路（DFS）、并行精确扫量与终验（R3a+R3b）、签名（`fast_sign.rs`）、Builder 并发发包、以及无锁黑匣子记录（Flight Recorder）。

---

## 三、100× 时效性五大技术支柱

### 支柱 1：直连本地 Reth 状态（只读 MDBX + ExEx）——消灭全部本机 HTTP 与 Cache Miss
1. **阶段 A（只读 MDBX `DatabaseRef`，不改 Reth 源码即可落地）**：
   - 本机 `/mnt/reth/mainnet/db/mdbx.dat`（260 GB，NVMe RAID0）原生支持单写多读无锁 MVCC `mmap`。
   - Rust `inproc_revm` 构建三级 Zero-Miss `DatabaseRef`：
     - **L0**：当前帧 `stateOverrides` / 受害 tx 执行产出的内存 `BundleState`（`~15 ns`）；
     - **L1**：本块内存热状态缓存（新块到达时仅失效该块修改过的 slot，预热 108 族活跃池代码与热槽，命中率 >99.5%，`~50 ns`）；
     - **L2**：只读 `mmap` 直读本机 Reth MDBX（Page Cache 命中 `1–5 µs`，冷 NVMe 读 `30–80 µs`，比本机 HTTP `14,000–32,000 µs` 快 **500–3,000×**）。
   - **立竿见影效果**：
     - State Stream 的 `r3aFb=1`（`+32–47 ms`）**彻底归零**；
     - Mempool / MEV Blocker / SERVO Backrun 的 **R1（受害模拟）+ R2 + R3a 全部在同一进程内 REVM 跑完**，受害 tx 模拟 1 次产出 `StateDiff + logs`（`~150 µs`）直接挂入 L0，**消灭 3 轮串行 HTTP（`105 ms`）**；
     - 新块增量定价 400 条脏边切到 Rust 8 核直读 MDBX，**`2,237 ms → ~12–18 ms`**。
2. **阶段 B（Reth 2.12.1 ExEx 极速推块）**：
   - 编写约 200 行只读 ExEx 编译进本地 Reth：每个新块执行完毕的**同一微秒**，通过 Unix Domain Socket / 共享内存直推 `(blockHeader, allModifiedSlots, receipts)` 与已验签 pending tx，绕过 `newHeads` WS、绕过 `eth_getBlockReceipts` HTTP、绕过落盘等待。

### 支柱 2：消灭 JS ↔ Rust JSON/N-API 税 → 最终全热路径脱离 V8/GC
1. **过渡期（Phase 1）**：
   - `r2-local.ts` ↔ `inproc_revm.rs` 去掉全部 `JSON.stringify` / `JSON.parse`，改为**固定布局扁平二进制 `Buffer`**（Address 20B、Slot 32B、U256 32B，0 hex 编解码、0 字符串分配）；
   - **有状态增量帧上下文**：Rust 侧缓存上一帧 `stateOverrides`，跨边界只传相邻帧变化的 `5–20` 个增量 slots（`~500 字节`）；
   - **冷启动模板预注册**：108 族探价 calldata 模板与 BotVM v5 环程序模板一次性注册进 Rust 内存，热路径只传整数 ID。
   - 跨边界开销：**`25–35 ms → < 0.1 ms`**。
2. **终局态（Phase 3）**：
   - Rust 直接维持 Titan-EU / Bombora / MEV Blocker / SERVO 的 `tokio-tungstenite` WS 连接 + `simd-json` 原位解析 + 复用已有 `fast_sign.rs`（改为直接吃原始字节切片，`~35 µs`）+ `hyper` 预热 HTTP/2 TLS 并发发包；
   - **整条 `收流 → 计算 → 签名 → 写出字节` 链路 0 行 JS 执行，永久消灭 V8 事件循环阻塞和 `p99 = 1,509 ms` GC 毛刺**。

### 支柱 3：算法级「数学等价增量计算 + 早停剪枝」（计算量再降 `10–15×`，0 漏单）
1. **基于 `ProbeWitness` 的 Slot 级增量 R2（`34–63 边 → 2–8 边`，快 `6–10×`）**：
   - 利用现有 `ProbeWitness` 记录的每条边精确 `(address, slot)` 读依赖集，新帧到达先与上帧做 slot 级 XOR diff 得 `dirty_slots`；
   - **仅对 `witness_slots ∩ dirty_slots ≠ ∅` 的脏边重跑 R2**，其余 85–95% 边直接复用上帧精确报价（确定性 EVM 下 **100% 数学等价，0 误差**）。
2. **增量局部 CSR 图 DFS（`2.5–8.9 ms → 0.05–0.15 ms`，快 `50×`）**：
   - 使用连续内存扁平 CSR 邻接表（无 `HashMap` 追指针），仅从**报价变优的脏边**出发做受限深度局部环枚举，未受影响环直接复用缓存。
3. **两阶段 R3a 剪枝 + R3a/R3b 合一 + Fire-on-First-Winner（`96 次 EVM → 6–14 次`，快 `8–12×`）**：
   - **Stage A 单点预筛**：16 条候选环各跑 **1 个预测最优量**（8 核并行仅 2 轮，`< 0.15 ms`），直接剪掉 75–85% 负毛利环；
   - **Stage B 精搜合一**：仅对正毛利 Top-3 环跑 3–4 点抛物线/黄金分割细化，**直接跑完整 BotVM v5 `0x17` 动态分润程序**，产出真实 `gasUsed + 收益代币余额差 + 零回滚校验`，**去掉冗余的 R3b 第二次模拟**；
   - **先发先得 + 覆盖升级**：第 1 条净正 EV 胜出环算完瞬间立即签名发包；若 0.2ms 后同帧算出更优解，用同 `replacementUuid` 覆盖更新。

### 支柱 4：EVM 执行引擎提速 `10×`（`revmc` LLVM AOT + 零分配 Arena + 原生 CPU 指令）
1. **BotVM v5 + Top-50 高频合约启用 `revmc` AOT 原生编译**：
   - Paradigm 官方 `revmc` 将真实主网 EVM 字节码通过 LLVM 编译为原生 x86-64 机器码接入 REVM——**100% 真实 EVM 语义、精确 gas 与所有 revert 边界，绝不用手工近似公式**；
   - BotVM v5（24 KB）+ Top-50 高频合约（WETH/USDC/USDT/UniV3/UniV4/Curve/Balancer/Fluid/Sky 等，覆盖 90%+ 执行指令）单次 3 跳套利模拟从 **`400–800 µs` → `25–60 µs`（快 `10–20×`）**；长尾 108 族合约自动无缝走标准 `revm` 解释器。
2. **Thread-Local EVM Arena 零分配**：每个工作线程常驻 1 个 `Evm` 与预分配 scratch buffer，每 trial 只 `clear()` 复用内存，消除 `Vec/HashMap` 反复申请和 `format!("{amt:#x}")`。
3. **编译参数吃满 C3 Sapphire Rapids**：`[profile.release]` 开启 `lto = "fat"`、`codegen-units = 1`、`target-cpu=native`（启用 AVX-512 / BMI2 / ADX 大整数指令，256-bit 算术再快 `25–40%`）。

### 支柱 5：出块发现 + 投递网络 + CPU 绑核隔离
1. **压低 `headerLag`（`2,630 ms → ~300–600 ms`）**：Nimbus 开启本地 Beacon REST SSE `/eth/v1/events?topics=head,block`，Reth 配置欧洲低延迟 `--trusted-peers`，结合 ExEx 在 `forkchoiceUpdated` 落地瞬间触发新块定价。
2. **Builder 常驻 HTTP/2 + TLS 零建连**：预热并常驻 `eu.rpc.titanbuilder.xyz`（`1.5 ms`）、`rpc.beaverbuild.org`（`8.4 ms`）、`builder-rpc-eu.ultrasound.money`、`rpc.buildernet.org`（`9.9 ms`）连接（`TCP_NODELAY` + 5s ping 保活 cwnd），预分配 JSON-RPC 模板 buffer 原地填 `rawTx` 并发直发。
3. **CPU 隔离绑核**：C3-8 的 8 核切分为 `0–3`（Reth + Nimbus）与 `4–7`（Rust 热引擎），彻底隔离 Reth 验块/压缩 DB 引发的 `p99` 抖动。

---

## 四、全量 Victim 零开销黑匣子（Flight Recorder）与 12 阶段卡点归因系统

**硬性目标**：每一个进入系统的 Victim / State Stream 帧，无论成交、被抢、被顶掉、还是准入就被丢，都必须在热路径 **`< 0.5 µs` 额外开销** 下完整留痕，事后随时能查出 **“卡在哪一步、为什么卡、差多少、对手怎么赢的”**。

### 1. 零阻塞存储架构
- **热路径写入（`< 150 ns/次`）**：每个 Victim/帧分配单调 `trace_id: u64`，热线程只向线程本地无锁 SPSC RingBuffer（`rtrb`）写入缓存行对齐的定长二进制事件（64B–256B），**0 锁、0 磁盘 I/O、0 JSON、0 堆分配**；若 RingBuffer 满，仅递增 `dropped_trace_events`，**永不反压交易热线程**。
- **后台异步归档（非热核独立线程）**：
  - 全量事件流 + 原始 `rawTx` / 增量帧载荷 Zstd 压缩落盘至 `runs/<run>/flight-recorder/traces-NNNN.bin.zst`（约 `5–15 MB / 100 块`）；
  - 同步写入轻量查询索引 `runs/<run>/flight-recorder/index.sqlite`（索引键：`victim_tx_hash`、`stream_seq`、`source`、`target_block`、`terminal_stage`、`stall_code`、`total_us`、`net_profit_wei`、`onchain_winner_tx`）。

### 2. 12 阶段标准状态机（`S0 → S11`）与精确 `StallCode` 诊断载荷

| 阶段 ID | 阶段名称 | 必记微秒指标 | 标准卡点码 (`StallCode`) | 卡住/淘汰时必存的诊断载荷 |
|---|---|---|---|---|
| **`S0_INGRESS`** | 网络收流 | `t_socket_ns`、`t_parse_ns`、`source`、`first_seen_source` | `DROP_MALFORMED_FRAME`<br>`DROP_DUPLICATE_SEEN`<br>`DROP_STALE_TARGET_BLOCK` | 原始 `rawTx` 字节（或帧 `seq` + 增量 slots）；重复源记录 `delta_first_seen_us`（量化各源速度差） |
| **`S1_ADMIT`** | 准入预筛 | `t_admit_ns` | `DROP_ADMIT_UNMATCHED_TO`<br>`DROP_ADMIT_ZERO_CALLDATA`<br>`DROP_ADMIT_KNOWN_NON_DEX`<br>`DROP_NONCE_TOO_HIGH`<br>`DROP_MAX_FEE_BELOW_BASE` | `tx.from`、`tx.to`、4B `selector`、`gasPrice` vs `nextBaseFee`、`senderNonce` vs `txNonce`、规则命中详情 |
| **`S2_QUEUE`** | 队列调度 | `t_enqueued_ns`、`t_dequeued_ns`、`queue_depth` | `DROP_QUEUE_FULL`<br>`DROP_PREEMPTED_IN_QUEUE`<br>`DROP_SLOT_DEADLINE_BEFORE_START` | 排在前面的 `trace_id`、队列深度、剩余 slot 时间、抢占它的新帧 `seq` |
| **`S3_R1_VICTIM`** | 受害 Tx 模拟 | `t_r1_start_ns`、`t_r1_end_ns`、`r1_gas_used`、`r1_l2_reads` | `DROP_R1_VICTIM_REVERTED`<br>`DROP_R1_CACHED_REVERT`<br>`DROP_R1_NO_IMPACTED_POOLS`<br>`DROP_R1_DEADLINE` | 精确 revert reason / 4B error；**受害 tx 实际写入/发出日志的全部合约地址 & log topic0，自动标注“命中 108 族 SQL 目录”与“未收录的新池/新协议”！** |
| **`S4_R2_PROBE`** | 增量探价 | `t_r2_start_ns`、`t_r2_end_ns`、`dirty_edges`、`cached_edges`、`probed_ok`、`probed_fail` | `DROP_R2_NO_PROBEABLE_EDGES`<br>`DROP_R2_ALL_PROBES_FAILED`<br>`STALL_R2_SLOW_EDGE`<br>`DROP_R2_PREEMPTED` | 脏边 ID 列表、每条失败边的 `edgeId + revert`、最慢 Top-3 边 ID 及单边 µs、当时 `overlay_epoch_id` |
| **`S5_ENUM`** | 局部寻路 | `t_enum_start_ns`、`t_enum_end_ns`、`seed_edges`、`visited_nodes`、`cycles_found` | `DROP_ENUM_NO_CYCLE`<br>`DROP_ENUM_BUDGET_HIT` | 脏边最大价差 bps；**即使 `cycles_found == 0`，也记录 Top-3 最接近平衡的近似环（各跳 `edgeId` + 乘积如 `0.9984`）**，一眼分辨真无价差还是漏边/剪枝 |
| **`S6_R3A_SIZE`** | 扫量 & BotVM 终验 | `t_r3a_start_ns`、`t_r3a_end_ns`、`cycles_tested`、`trials_run`、`revmc_hits`、`l2_mdbx_reads` | `DROP_R3A_NO_PROFITABLE_AMOUNT`<br>`DROP_R3A_ALL_CYCLES_REVERT`<br>`DROP_R3A_PREEMPTED`<br>`STALL_R3A_SLOW_CYCLE` | Top-5 候选环完整 `(edgeIds, preScreenAmt, bestAmt, grossWei, gasUsed, failStage, revertSelector)`；被抢占时精确记录停在第几环第几次 trial |
| **`S7_EV_GATE`** | EV & 风控门禁 | `t_gate_ns` | `DROP_NET_PROFIT_BELOW_THRESHOLD`<br>`DROP_PERMIT_INACTIVE`<br>`DROP_PERMIT_OUTSIDE_WINDOW`<br>`DROP_BALANCE_BELOW_MIN`<br>`DROP_BRIBE_EXCEEDS_GROSS` | 完整账单：`grossWei`、`baseFeePerGas`、`gasUsed`、`baseGasCostWei`、`coinbaseBidWei`、`netProfitWei`、`minNetThresholdWei`、`permitStatus` |
| **`S8_PREEMPT`** | 任意阶段中止钩子 | `t_abort_ns`、`aborted_in_stage`、`elapsed_us` | `ABORT_PREEMPTED_BY_NEWER_FRAME`<br>`ABORT_SLOT_DEADLINE`<br>`ABORT_NEW_HEAD_ARRIVED` | **精确记录在哪个子阶段、哪条边/哪个环被中止**，以及触发中止的新帧 `seq` 或新块号 |
| **`S9_SIGN_WIRE`** | 签名与并发发包 | `t_sign_start_ns`、`t_sign_end_ns`、`t_wire_write_ns`（分 Builder） | `FAIL_SIGN_ERROR`<br>`FAIL_BUILDER_CONN_RESET`<br>`FAIL_BUILDER_TIMEOUT`<br>`REJECT_BUILDER_SIM_FAILED` | 最终 `txHash`、`nonce`、`replacementUuid`、各 Builder 写完时刻、HTTP 状态、原始 JSON-RPC 回包 |
| **`S10_BUILDER_STAT`** | 竞拍回执 | `t_stat_ns`（异步关联 `titan_getBundleStats` 等） | `LOST_BUILDER_OUTBID`<br>`LOST_BUILDER_LATE_ARRIVAL`<br>`LOST_BUILDER_SIM_REVERT`<br>`WON_INCLUDED_ONCHAIN` | Builder 侧记录的到达时间、模拟结果、是否入池竞拍、被出价击败详情 |
| **`S11_POSTMORTEM`** | **出块后自动复盘（块落盘 +2s 异步）** | `block_sealed_ts`、`victim_tx_index`、`backrun_tx_index` | **`WIN_OUR_TX`**<br>**`LOSS_LATENCY`**（到达晚）<br>**`LOSS_BRIBE`**（出价低）<br>**`LOSS_COVERAGE`**（缺池/缺族）<br>**`LOSS_SIZING_ROUTE`**（路由/量差）<br>**`LOSS_FALSE_NEGATIVE`**（被误杀）<br>**`NO_ONCHAIN_ARB`**（链上无人套到） | 自动扫描块 `N` 里该 Victim 紧随其后的交易：若存在竞争对手盈利 Backrun，自动提取对手 `txHash`、池子路径与协议族、Coinbase bribe 和净利，**与我方 `S0–S10` 并排比对并直接给出根本死因** |

---

## 五、100% 确定性复现系统（`scripts/replay-victim.mjs`）

### 1. 锁定 5 项确定性输入（保证 bit-for-bit 原样复现）
1. **原始触发输入**：`rawTx` 字节（Mempool/MEV-Blocker/SERVO）或 State Stream 完整合并后的当帧 `stateOverrides`（存于 `traces-*.bin.zst`）；
2. **链上状态锚点**：`parentBlockNumber` + `parentBlockHash` + `targetBlockEnv`（`number, timestamp, baseFeePerGas, gasLimit, prevRandao, feeRecipient`）：
   - **近 33 小时内任意块（`≤ 10,064` 块）**：直接读本机 Reth 历史状态（本机快照已自带 `account_history = storage_history = 10064`），**0 Alchemy、微秒级本地免费复现**；
   - **超过 33 小时的远期块**：自动无缝回落 `/home/eunice/ds-rpc.json`（Alchemy Archive）；
3. **内存 Overlay 价格表版本**：记录 `overlay_epoch_id`，复现时直接从 `price-continuation` 的 `baseline + delta` 精确还原当时的 96,000 条边报价；
4. **代码与模板版本**：记录 `releaseSha256`、`gitCommit`、`botvmCodeHash`、`activeFamilyManifestHash`；
5. **运行时参数快照**：记录 `nonce`、`walletBalanceWei`、`bribeBps`、`minNetEth`、`permitWindow`。

### 2. 三种复现模式（单命令调用）

```bash
# 模式 A：按任意 Victim TxHash / State Stream 帧精确复现当时现场 + 12 阶段卡点瀑布流 + 对手对比
node scripts/replay-victim.mjs --run <runDir> --tx 0xd61f4f4b...
node scripts/replay-victim.mjs --run <runDir> --stream titan-eu --seq 4600

# 模式 B：一键扫描本轮实盘所有“链上被别人套走、我方错失的 Top-20 机会”并按死因分类
node scripts/replay-victim.mjs --run <runDir> --missed-arbs --top 20

# 模式 C：反事实 What-If 复现（验证换新 Rust 引擎 / 放宽超时 / 补齐池子后能赚多少）+ 导出永久回归单测
node scripts/replay-victim.mjs --run <runDir> --tx 0xd61f4f4b... --replay-exact --what-if-no-deadline --engine rust-new
node scripts/replay-victim.mjs --run <runDir> --tx 0xd61f4f4b... --export-regression-fixture
```

---

## 六、端到端微秒级时延预算对比表

| 阶段 | State Stream 现状 | State Stream 终局 | Mempool Backrun 现状 | Mempool Backrun 终局 |
|---|---:|---:|---:|---:|
| `S0–S2` 收流 + 解析 + 准入 | `2,000–4,000 µs` | **`35 µs`** | `1,500–3,000 µs` | **`40 µs`** |
| `S3` Victim 模拟（Backrun） | — | — | `45,000–65,000 µs` | **`150–250 µs`** |
| `S4` 增量 R2 探价（MDBX + 无 JSON） | `18,000–27,000 µs` | **`80–150 µs`** | `25,000–70,000 µs` | **`150–300 µs`** |
| `S5` 增量局部 CSR 寻路 | `3,700–8,900 µs` | **`50–150 µs`** | `3,000–8,000 µs` | **`80–180 µs`** |
| `S6–S7` R3a+R3b 合一（`revmc` + 剪枝 + 0 miss） | `14,000–60,000 µs` | **`200–450 µs`** | `30,000–58,000 µs` | **`350–650 µs`** |
| `S9` 原生签名（`fast_sign`）+ HTTP/2 写出 | `1,500–4,200 µs` | **`60–120 µs`** | `2,000–4,000 µs` | **`60–120 µs`** |
| **Flight Recorder 全量黑匣子写入** | *(未全量记录)* | **`< 0.5 µs`** | *(未全量记录)* | **`< 0.5 µs`** |
| **端到端本地算完发包 (`p50`)** | **`61,000–73,000 µs`** | **`450–900 µs`** | **`122,000 µs`** | **`850–1,550 µs`** |
| **加速倍数** | `1×` | **`~80–130×`** | `1×` | **`~80–140×`** |
| 新块增量定价（`blockPricing + overlayProj`） | `2,298,000 µs` | **`12,000–25,000 µs`**（**`~100–150×`**） | 同左 | 同左 |

---

## 七、分阶段实施路线图（Phase 0 → Phase 3）

| 阶段 | 核心交付物 | 预计工期 | 目标里程碑 | 回滚开关 |
|---|---|---:|---|---|
| **Phase 0：全量黑匣子 + 复现归因基线** | ① `listener/rust-enumerator/src/flight_recorder.rs`（无锁 SPSC RingBuffer + Zstd 分段 + `index.sqlite`）<br>② 现有热路径全面接入 `S0–S11` 埋点与 `StallCode` 诊断载荷（含 `S3` 未覆盖池子吐出、`S5` 近盈利 Top-3 近似环）<br>③ `scripts/replay-victim.mjs`（精准复现、`--missed-arbs` 链上赢家归因、导出离线回归单测） | **2 天** | 100% Victim 可一键复现并定位卡点；热路径增加开销 `< 1 µs`；产出法兰克福首轮实盘 Top-20 漏单死因报告 | `SEARCHER_FLIGHT_RECORDER=0/1` |
| **Phase 1：Rust 增量计算 + 二进制零拷贝** | ① `r2-local.ts` ↔ `inproc_revm.rs` 去掉 JSON，改扁平二进制 `Buffer` + 有状态增量帧上下文 + 冷启动模板预注册<br>② Rust 实现基于 `ProbeWitness` 的 Slot 级增量 R2 + 增量局部 CSR DFS<br>③ R3a 两阶段单点预筛剪枝 + R3a/R3b 合一 + `lto=fat, target-cpu=native` + Thread-Local Arena | **2–3 天** | State Stream `p50`: **`65 ms → 6–10 ms`**（`~8×`）；`preemptedInFlight` 降 >80% | `SEARCHER_HOT_ENGINE_MODE=legacy\|binary` |
| **Phase 2：Rust 直连本地 Reth 只读 MDBX（消灭本机 HTTP）** | ① `inproc_revm.rs` 接入 `libmdbx`/`reth-db` 只读句柄（L0/L1/L2 Zero-Miss StateDB），彻底消灭 `r3aFb=1` 回退 HTTP<br>② Mempool / MEV Blocker / SERVO 的 R1 受害模拟 + R2 + R3a 全部切入 Rust REVM<br>③ 新块增量定价切 Rust 8 核直读 MDBX | **4–6 天** | State Stream `p50`: **`1.5–2.5 ms`**<br>Backrun `p50`: **`2.5–4.0 ms`**<br>新块定价: **`2,237 ms → 15 ms`**<br>`r3aFb` 与 `r2RpcCrit` 归 `0` | `SEARCHER_HOT_ENGINE_MODE=binary\|mdbx` |
| **Phase 3：全热路径 Rust 化 + `revmc` AOT + Reth ExEx** | ① Rust 独立热引擎接管 WS 收流 + 原生 `fast_sign` 零拷贝签名 + 常驻 HTTP/2 并发直发 Builder（彻底脱离 V8/GC）<br>② BotVM v5 + Top-50 高频主网合约启用 `revmc` LLVM AOT 原生编译<br>③ 编译 ~200 行只读 Reth ExEx 推新块 StateDiff + Pending Tx；C3-8 实施 CPU `0–3` / `4–7` 绑核隔离 | **7–10 天** | State Stream `p50`: **`0.45–0.90 ms`**<br>Backrun `p50`: **`0.9–1.6 ms`**<br>新块到块+定价: **`< 500 ms`**（对比 `4.9s`） | `SEARCHER_HOT_ENGINE_MODE=mdbx\|rust-full` |

---

## 八、三级轻量分层验收与最终收口闭环（绝不做重型卡脖子测试）

### 1. 分层测试触发策略

| 层级 | 触发时机 | 跑什么 | 耗时 & 成本 | 验证目标 |
|---|---|---|---|---|
| **L1：开发期单步验证** | 每改完一个小模块（**不调用 Astra、不跑重型 dryrun**） | ① `cargo test --release`（Rust 单元与确定性等价测试）<br>② `SEARCHER_DRY_RUN=1 npm run test:foundation-gates`（含 6 行小表离线 intake/boot 回归门禁）<br>③ **实盘录帧样本离线对拍**（用本轮录下的 `state-stream-frames.jsonl` + `orderflow-journal` 抽样 200 帧 / 200 笔真实 Victim 跑 Old vs New） | **~1 分钟**<br>纯本地 **\$0** | 证明改动后**盈利检出集合、最优量、毛利、gas 100% 吻合**，实时测出真实 `p50/p90` 加速倍数 |
| **L2：大 Phase 最终收口验收** | 每个大 Phase（Phase 0 / 1 / 2 / 3）全部功能完成并过 L1 后，进入下方 **4 步收口闭环** | 见下方 **2. 最终收口 4 步铁律（Astra P0 审 → 复审反驳 → Commit → 统一验收）** | 封包 **~3.5 分钟**<br>短 Dry-Run **~5 分钟**<br>零 Alchemy **\$0** | 证明真 P0 清零、无过度改动、真实主网流量下 0 崩溃/0 miss/逐位一致 |
| **L3：全量 108 族协议验收** | **Phase 0–3 全程不触发** | 仅在未来新增/修改协议族适配器或升级 BotVM 合约字节码时按需开 `--acceptance-gate strict` | 不触发 | Phase 0–3 不改 108 族协议语义和 BotVM 字节码，全程走 `advisory` 复用已通过的 108 族 |

### 2. 每个 Phase 最终收口 4 步铁律（严格按顺序执行，全部完成才算结束）

1. **Step 1 — Astra 专项 P0 Review（仅在最后收口阶段触发，绝不在开发途中频繁触发）**：
   - 将该 Phase 的完整 diff 交给 Astra，仅审查真正的 **P0 级高危缺陷**（资金/签名越界、非只读破坏 Reth MDBX、热路径阻塞/死锁、确定性对拍漏单或算错收益、黑匣子丢失关键复现锚点）。
2. **Step 2 — 独立复审与强硬反驳（拒绝盲改与过度工程）**：
   - 逐条核对 Astra 的每条 P0 指控，用代码行号和实测证据分类裁决：
     - **确认真 P0**：立即最小化修复，并补 1 条精准离线回归单测；
     - **非必要 P0 / 假阳性 / 过度防御 / 范围蔓延 / 非必要改动**：**直接给出技术证据反驳并拒绝修改**，不往代码里堆臃肿补丁；
   - 输出简洁的《接受修复 vs 反驳拒绝清单》供留痕。
3. **Step 3 — 干净提交与推送（`git commit` + `git push`）**：
   - 在修复完所有已确认的真 P0、且工作区无无关改动后，执行规范 commit 并推送至远端分支。
4. **Step 4 — 基于已提交 `HEAD` 的最终统一验收（跑通才算 Phase 正式结束）**：
   - ① 全量 Rust `cargo test --release` + `SEARCHER_DRY_RUN=1 npm run test:foundation-gates` + 实盘录帧样本全量 Old vs New 对拍（0 漏单 + 实测加速倍数）；
   - ② `package-manual-live-release.mjs --acceptance-gate advisory --switch-current`（默认 `--boot-verify fast`，4 道门禁全绿）；
   - ③ 仅在涉及底层状态/EVM 引擎切换的 **Phase 2（MDBX）** 和 **Phase 3（全 Rust 热路径 / `revmc`）**，额外补跑 1 次 **20–30 块本地 Reth 零成本短 Dry-Run / Shadow**；
   - **以上 4 步全部绿灯闭环，该 Phase 才算正式结束。**

---

## 九、六条不可妥协的工程与安全红线

1. **108 族适配器 0 重写**：协议编译和模板生成留在 TypeScript 控制面，新增协议族自动享有 100× 加速与全量黑匣子复现。
2. **0 数学近似妥协**：增量 R2 严格依赖 `ProbeWitness` 槽不变性；`revmc` 由真实主网字节码 AOT 编译，100% 等价真实 EVM。
3. **只读隔离本地 Reth**：Rust 仅以只读无锁方式打开 Reth MDBX（或由 ExEx 只读推送），物理上绝不写坏节点库。
4. **黑匣子永不阻塞交易线程**：无锁 RingBuffer 满时仅计数覆盖，绝不反压热路径。
5. **本机 33 小时零成本复现**：`replay-victim` 优先读本机 Reth `10,064` 块历史状态，仅回放 33 小时前老块才按需回落 `/home/eunice/ds-rpc.json`（Alchemy Archive）。
6. **每阶段一键热回滚**：所有新路径受 `SEARCHER_HOT_ENGINE_MODE` 显式开关控制，异常 1 秒切回上一稳定路径。

---

## 十、模块化封装边界铁律（该封装共享的绝不重复，不能硬封装的坚决保持直白）

### 1. 必须封装并作为单一真源共享的 6 个核心模块（Live / Replay / Dry-Run / 对拍共用同一份代码）

| 模块 | 位置 | 封装职责与共享方 | 解决的痛点 |
|---|---|---|---|
| **`state_db`** | `rust-enumerator/src/state_db.rs` | 统一只读 `HotStateBackend`（L0 Overlay → L1 块热缓存 → L2 只读 Reth MDBX / Archive 回落） | Live 热路径、新块定价、`replay-victim`、L1 对拍**100% 共享同一状态视图**，杜绝“实盘一套、回放一套”漂移 |
| **`revm_core`** | `rust-enumerator/src/revm_core.rs` | 统一 `MainnetProfile`（Osaka/Prague）、`BlockEnv`、`ProbeWitness` 捕获、Thread-Local Arena、`revmc` 挂载 | R1 受害模拟、R2 探价、R3a/R3b 扫量、新块定价、`replay-victim` 共用唯一执行内核，不再多处重复初始化 `CacheDB` |
| **`wire_codec`** | `rust-enumerator/src/wire_codec.rs` + `listener/src/searcher/simulator/hot-wire-codec.ts` | 唯一版本化二进制协议（Address 20B / Slot 32B / U256 32B / 增量 Frame Diff）与模板注册 | TS 控制面 ↔ Rust 热引擎、以及黑匣子离线复现共享唯一二进制编解码，0 重复序列化代码 |
| **`flight_recorder`** | `rust-enumerator/src/flight_recorder.rs` | 唯一 `StageId (S0–S11)`、`StallCode` 枚举、定长二进制事件、无锁 SPSC RingBuffer、Zstd 分段 + `index.sqlite` | 5 路订单流源（Public Mempool / MEV Blocker / SERVO / Bombora / Titan-EU）全走同一套黑匣子格式与解析器，终结多日志割裂 |
| **`fast_sign` & `builder_wire`** | `rust-enumerator/src/fast_sign.rs` + `builder_wire.rs` | 纯字节 EIP-1559 签名 + 常驻 HTTP/2 Builder 连接池 + Region 路由 + `replacementUuid` 覆盖 | 所有策略（Backrun / State Stream / Blockscan）共享唯一发包通道与签名实现 |
| **`replay_engine`** | `scripts/replay-victim.mjs` + `listener/src/searcher/backrun/victim-replay-engine.ts` | 加载 5 项确定性锚点 → 调同一套 `revm_core + state_db` 重放 → 自动运行 `S11_POSTMORTEM` 链上赢家对比 | CLI 手动排查、L1 自动对拍门禁、离线回归夹具生成全部共享同一复现引擎 |

### 2. 明确“不能硬封装”的 5 条红线（拒绝过度抽象、拒绝伪复用、拒绝性能税）

1. **绝不把 108 族协议适配器硬封装进 Rust 或强行塞进统一抽象基类**：各 DeFi 协议族的 ABI/槽位/回调各有特例，继续各自独立留在 TypeScript 协议文件中，只通过极薄的“编译后二进制 calldata/模板字节”跨边界传递。
2. **绝不把 5 种订单流源硬揉成一个“万能超级源适配器”**：State Stream（100ms 状态覆盖帧、无 R1、强抢占）与 Mempool / MEV Blocker / SERVO（完整签名 tx、必须跑 R1 模拟、低频精确追踪）语义本质不同，各自保持独立薄解码器，只在进入 `revm_core` 和 `flight_recorder` 后汇合共享。
3. **绝不把风控门禁、Permit 校验、EV/Bribe 账单算式封装成多层黑盒框架**：必须保持显式、直白、扁平的计算与检查，让审计和复盘一眼看到原始字段与精确公式。
4. **绝不给 Reth MDBX 套一层“通用数据库中间层/ORM”**：只做最薄的只读句柄直连 REVM `DatabaseRef`，不引入多余抽象层和额外拷贝。
5. **绝不在微秒级热路径为了“好看的抽象”引入 `Box<dyn Trait>` 动态派发或深层包装**：`state_db`、`revm_core`、`joint_dfs` 热循环全部走静态单态化（zero-cost static dispatch），零运行时抽象损耗。
