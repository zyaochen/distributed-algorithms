# Mini-DST：纯标准库 Raft 确定性仿真器（Deterministic Simulation Testing）

`labs/mini-dst/` 是《分布式算法演进录》配套的工程实战套件。它用零第三方依赖的纯 Python 3.10+ 标准库，把一台 5 节点（`S0`–`S4`）Raft 集群、丢包乱序网络、双向网络分区、节点宕机重启、异步 WAL 刷盘与尾部撕裂（`torn_write`），全部装进一个单线程离散事件优先队列里。

只要给定同一个整数 `--seed`，整场仿真从第一条选举超时到最后一次日志提交都保持 **100% 字节级确定性可重放**；任何线上需要碰运气才撞见一次的并发幽灵缺陷，在这里都能被 `hunt` 在几秒内定位到最小复现种子，并导出完整步骤轨迹供复盘或浏览器游乐场回放。

## 与书稿章节对照

| 缺陷开关 / 能力 | 对应书稿章节 | 复现的真实机理 |
|---|---|---|
| `--bug none` | [DIST-06](../../book/06-raft-design.md)、[DIST-18](../../book/18-verification-testing.md) | 完整 Raft §5.4.2 任期提交约束 + Pre-Vote + 选主清零 `match_index`；120 颗随机混沌种子零安全违例 |
| `--bug no-current-term-commit` | [DIST-06 §3.1 暗礁一（Figure 8）](../../book/06-raft-design.md) | 关闭 Raft §5.4.2，允许 Leader 仅凭多数派副本数直接提交旧任期日志，触发 Figure 8 幽灵覆盖 |
| `--bug stale-matched-idx` | [DIST-07 ClickHouse Keeper / NuRaft `#134150`](../../book/07-raft-in-industry.md) | 节点再次当选 Leader 时漏掉清零上一任期残留的 `match_index`，在少数派分区里误判过半数并提前提交，随后被合法新主覆写 |
| `--bug no-prevote` | [DIST-06 §3.2 孤岛节点 Term 风暴](../../book/06-raft-design.md) | 关闭 Pre-Vote，被隔离的少数派节点持续自增 `current_term`，分区愈合后凭超高任期打断健康 Leader 引发选举风暴 |
| 离散事件引擎 + 实时 Oracle | [DIST-18 §三、确定性仿真（DST）](../../book/18-verification-testing.md) | 复刻 FoundationDB Sim2 / TigerBeetle VOPR 思路：单一 PRNG 派生子流 + 全局优先队列 + 实时不变量裁判 |

## 核心架构与实时不变量裁判

仿真器内部由三部分构成：

1. **全序离散事件队列**：以 `(deliver_tick, seq, event_kind, args)` 压入 `heapq`，彻底消除线程调度与物理时钟不确定性。主 PRNG `random.Random(seed)` 派生出 `chaos_rng`、`net_rng`、`timer_rng` 三个独立子流，确保在同一种子下对比不同 `--bug` 模式时故障时间表公平可比。
2. **混沌故障注入器**：
   - 网络层：6% 随机丢包、两段式延迟抖动（85% 为 1–4 ticks，15% 为 6–13 ticks，自然诱导消息乱序）、周期性 1v4 / 2v3 双向分区与愈合；
   - 节点与磁盘层：周期性宕机与持久化重启（保留 `current_term`、`voted_for` 与已 `fsync` 的 `log[:persisted_len]`，清空易失状态）；未完成异步 `WAL_FSYNC` 的尾部未提交条目在宕机时被截断，模拟磁盘尾部撕裂（`torn_write`）。
3. **实时不变量裁判（Oracle）**：
   - `ElectionSafety`：同一 Term 内最多只允许出现一个 Leader；
   - `LogMatching`：任两节点在相同索引拥有相同 Term 时，其前缀日志必须逐条一致；
   - `StateMachineSafety`：只要任意节点将某 `(index, term, cmd)` 记入全局 `committed_history[index]`，此后任何节点在同一索引提交或覆写不同条目时，立即触发 `SAFETY_VIOLATION` 并终止记录反例。

## 快速上手

以下命令均在仓库根目录执行（需 Python 3.10+）：

### 1. 运行单次确定性仿真（`run`）

```bash
# 健康全护栏模式（退出码 0）
python3 labs/mini-dst/mini_dst.py run --seed 42 --ticks 2500 --bug none

# 重放 Figure 8 反例（检测到安全违例，退出码 1）
python3 labs/mini-dst/mini_dst.py run --seed 4 --ticks 2500 --bug no-current-term-commit

# 输出结构化 JSON 摘要
python3 labs/mini-dst/mini_dst.py run --seed 42 --ticks 2500 --bug none --json
```

### 2. 批量扫种子猎雷（`hunt`）

```bash
# 抓出 Figure 8 幽灵覆盖的最小复现种子
python3 labs/mini-dst/mini_dst.py hunt --bug no-current-term-commit --seeds 120 --ticks 2500

# 抓出跨任期残留 match_index 违例的最小复现种子
python3 labs/mini-dst/mini_dst.py hunt --bug stale-matched-idx --seeds 120 --ticks 2500

# 抓出无 Pre-Vote 引发的 Term 膨胀与主节点被打断
python3 labs/mini-dst/mini_dst.py hunt --bug no-prevote --seeds 30 --ticks 2500
```

### 3. 导出回放轨迹 JSON（`export-trace`）

```bash
python3 labs/mini-dst/mini_dst.py export-trace \
  --bug stale-matched-idx \
  --seed 56 \
  --ticks 2500 \
  --out /tmp/stale-matched-idx-seed56.json
```

导出的 JSON 包含以下顶层字段，可直接供可视化回放器或浏览器游乐场加载：

- `meta`：`simulator`、`version`、`nodes`、`quorum`、`max_ticks`、`final_tick`
- `seed`、`bug`、`violated`、`violation_type`、`violation_detail`、`stats`
- `steps`：按时间顺序记录的关键状态快照数组，每步包含 `tick`、`event`、`partition`、`nodes`（各节点 `role`/`term`/`alive`/`commit_index`/`persisted_len`/`log_len`/`log_tail`/`match_index`/`voted_for`）、`committed_history` 与 `recent_messages`

### 4. 运行自动化回归单测

```bash
python3 -m unittest discover -s labs/mini-dst -v
```

单测覆盖：健康模式连续 120 颗种子（`seed=0..119`）零违例且累计提交 > 500 条（实测 7,193 条）、两个安全缺陷在 `hunt(seeds=150)` 内必现 `StateMachineSafety` 违例且同一种子切回 `none` 通过、`no-prevote` 相对健康基线的 `max_term` 膨胀、以及同一种子两次导出的 trace JSON 字节级完全一致。

## 实测猎雷输出示例

### 反例一：`no-current-term-commit`（最小种子 `seed=4`，`tick=1280`）

```text
[mini-dst hunt] FOUND bug=no-current-term-commit seed=4 (scanned=5) type=StateMachineSafety tick=1280 conflict_index=36
  detail: {"conflict_index": 36, "conflicting": {"cmd": "k46=v7", "node": "S1", "term": 7}, "first_committed": {"cmd": "k49=v8", "node": "S4", "term": 8, "tick": 1169}, "node": "S1", "reason": "committed_entry_overwritten", "tick": 1280, "type": "StateMachineSafety"}
    t=1150  S4 became LEADER T12 (log_len=38, match={'S0': 0, 'S1': 0, 'S2': 0, 'S3': 0, 'S4': 38})
    t=1169  S4 committed idx=36 (T8, k49=v8)
    t=1188  PARTITION ['S2', 'S4'] | ['S0', 'S1', 'S3']
    t=1208  CRASH S4 at T12
    t=1257  S3 starts election T13
    t=1272  S3 became LEADER T13 (log_len=37, match={'S0': 0, 'S1': 0, 'S2': 0, 'S3': 37, 'S4': 0})
    t=1280  SAFETY_VIOLATION(StateMachineSafety): ...
```

因果拆解：`S4` 在 `T12` 上任后，把旧任期条目 `idx=36 (T8, k49=v8)` 复制到多数派便直接提交（未等待 `T12` 条目落盘复制）。随后 `S4` 分区并宕机，此前在 `T9` 写过 `idx=37` 的 `S3` 凭更高的末尾任期（`T9 > T8`）在 `{S0, S1, S3}` 合法赢得 `T13`，把 `S1` 上已提交的 `idx=36 (T8, k49=v8)` 覆写为 `(T7, k46=v7)`，直接击穿状态机安全。

### 反例二：`stale-matched-idx`（最小种子 `seed=56`，`tick=1625`）

```text
[mini-dst hunt] FOUND bug=stale-matched-idx seed=56 (scanned=57) type=StateMachineSafety tick=1625 conflict_index=52
  detail: {"conflict_index": 52, "conflicting": {"cmd": "k70=v17", "node": "S0", "term": 17}, "first_committed": {"cmd": "k67=v15", "node": "S1", "term": 15, "tick": 1553}, "node": "S0", "reason": "committed_entry_overwritten", "tick": 1625, "type": "StateMachineSafety"}
    t=1504  S1 became LEADER T15 (log_len=50, match={'S1': 50, 'S0': 48, 'S3': 48, 'S2': 42, 'S4': 53})
    t=1536  PARTITION ['S0', 'S1'] | ['S2', 'S3', 'S4']
    t=1553  S1 committed idx=52 (T15, k67=v15)
    t=1586  CRASH S1 at T15
    t=1601  HEAL all nodes connected
    t=1615  S3 became LEADER T17 (log_len=51, match={'S3': 51})
    t=1625  SAFETY_VIOLATION(StateMachineSafety): ...
```

因果拆解：`t=1504` 时 `S1` 再次当选 `T15` Leader，但内存里残留了旧任期的 `match_index['S4'] = 53`。`t=1536` 发生 2v3 分区后，`S1` 落入少数派 `['S0', 'S1']`，却在把 `idx=52 (T15, k67=v15)` 仅复制到 `S0` 后，把残留的 `S4: 53` 计入多数派并在 `t=1553` 提前提交。分区愈合后，多数派合法选出的 `S3 (T17)` 根本没有 `idx=52`，写下 `(T17, k70=v17)` 并在 `t=1625` 覆写 `S0`，触发 `StateMachineSafety` 违例。

### 反例三：`no-prevote`（最小种子 `seed=0`）

```text
[mini-dst hunt] FOUND bug=no-prevote seed=0 (scanned=1) type=TermStorm tick=2500 conflict_index=-
  detail: {"baseline_max_term": 17, "max_term": 66, "max_term_spike": 49, "unnecessary_stepdowns": 1}
```

同一颗 `seed=0` 在相同分区和宕机剧本下，开启 Pre-Vote 的健康模式 `max_term` 仅为 `17`；关闭 Pre-Vote 后，被隔离的少数派反复超时自增任期，把集群推高到 `max_term = 66`（膨胀 `+49`）并在分区愈合时迫使健康 Leader 退位。

## 模型范围与已知限制

- 固定 5 节点静态配置，不包含单步/联合共识成员变更（Joint Consensus）。
- 日志保存在内存中，不包含快照截断（`InstallSnapshot`）与磁盘空间压缩。
- 假设节点属于崩溃恢复模型（Crash-Recovery），不覆盖拜占庭作恶或磁盘静默位翻转（Bit Rot）。
- 定位是教学与工程方法论演示套件，不面向生产部署。
