# TLA+ / TLC 工业魔改形式化验证套件（`labs/tla/`）

`labs/tla/` 是《分布式算法演进录》配套的形式化验证实验室。它用真实可执行的 TLA+ 规约与 TLC 广度优先模型检测器，对书稿中最具代表性的两处工业协议魔改——**TiKV Hibernated Regions**（[DIST-07](../../book/07-raft-in-industry.md)）与 **CockroachDB Parallel Commits**（[DIST-13](../../book/13-distributed-transactions.md)）——建立有限状态模型，并在同一份 `.tla` 源码上通过常量开关对照验证「全护栏安全版」与「缺护栏缺陷版」。

全套运行脚本（`run_tlc.py`、`export_traces.py`、`test_tla_traces.py`）仅使用 Python 3.10+ 标准库，自动探测本机 OpenJDK、按需缓存并校验官方 `tla2tools.jar`（`v1.8.0`），并可将真实 TLC 反例与 [Mini-DST](../mini-dst/README.md) 确定性仿真轨迹统一导出到 `playground/data/traces.json` 供交互游乐场回放。

## 与书稿章节对照

| 规约模块 | 对应章节 | 工业护栏开关 | 验证不变量 |
|---|---|---|---|
| `TiKVHibernate.tla` | [DIST-07 §TiKV / raft-rs](../../book/07-raft-in-industry.md) | `RequireCaughtUp`、`EnableStaleCheck` | `TypeOK`、`ElectionSafety`、`HibernateSafety` |
| `ParallelCommits.tla` | [DIST-13 §CockroachDB Parallel Commits](../../book/13-distributed-transactions.md) | `RequireIntentRecoveryScan` | `TypeOK`、`AtomicCommitSafety` |

## 模型一：`TiKVHibernate.tla`（Multi-Raft 冷分片休眠）

### 建模思路

模型刻画一个 3 节点 Raft Region（`Nodes = {"n1", "n2", "n3"}`，多数派 `Quorum = 2`，单节点容错 $`f = 1`$），核心状态变量简洁直观，直接映射为游乐场可视化字段：

- `role`：各节点角色（`"Leader"` / `"Follower"`）
- `term`：各节点任期（`1..MaxTerm`）
- `logLen` 与 `commitIdx`：各节点已复制日志长度与全局已提交位点（`0..MaxLog`）
- `hibernated`：各节点是否已摘除 Raftstore 周期 Tick 进入休眠态
- `alive`：各节点存活状态
- `staleAlarm`：`peer-stale-state-check` 巡检是否触发告警并唤醒副本
- `silentFreeze`：休眠期间主节点宕机且未被后台巡检感知，导致分片陷入静默假死

### 两道工业护栏

1. **`RequireCaughtUp`（全员追平门禁）**：开启时，Leader 仅在全部副本存活且日志完全追平（`\A p \in Nodes : alive[p] /\ logLen[p] = logLen[ldr]`）后才允许执行 `LeaderHibernate`；关闭时，只要已提交多数派即可带着落后 Follower 一起休眠。
2. **`EnableStaleCheck`（后台失联巡检）**：开启时，若休眠期间 Leader 宕机，`StaleStateCheck` 触发 `staleAlarm` 并唤醒全部存活副本重新选主；关闭时，所有存活 Follower 的选举计时器均已停转，进入 `silentFreeze = TRUE`。

安全不变量 `HibernateSafety` 要求：集群永远不得进入 `silentFreeze`；且任何带有已提交数据的休眠 Region，存活副本中至少必须有多数派持有全部已提交日志，防止休眠期间静默丧失副本冗余。

## 模型二：`ParallelCommits.tla`（1-RTT 并发提交）

### 建模思路

模型刻画协调者向两个分片并发写入写意图 `W1`、`W2`，同时将携带在途键清单的事务记录以 `STAGING` 状态落盘的完整并发过程，并引入两个并发竞争恢复者（`Contenders = {"c1", "c2"}`）模拟协调者崩溃后的并发抢占恢复：

- `txnRecord`：事务记录状态（`"NONE"` / `"STAGING"` / `"COMMITTED"` / `"ABORTED"`）
- `intents`：分片写意图状态（`"NONE"` / `"WRITTEN"` / `"PREVENTED"` / `"CLEANED"`）
- `intentAcked` 与 `stagingAcked`：协调者收到的写意图与 `STAGING` 落盘确认
- `clientResult`：客户端已收到的最终应答（`"PENDING"` / `"COMMITTED"` / `"ABORTED"`）
- `coordAlive`：协调者存活状态
- `recoveryScan`：各竞争恢复者对 `W1`、`W2` 的逐项核验结果（`"UNSCANNED"` / `"FOUND"` / `"MISSING"`）
- `visible`：各分片写意图是否已解析为对外可见的已提交版本

### 关键并发细节与护栏

- **1-RTT 乐观返回（`ClientCommit1RTT`）**：一旦 `stagingAcked` 与全部 `intentAcked[w]` 就绪，协调者不等第二轮跨区显式翻写 `STAGING -> COMMITTED`，即刻向客户端返回 `COMMITTED`。
- **全量意图扫描 + 防晚到墓碑（`RequireIntentRecoveryScan = TRUE`）**：协调者崩溃后，竞争者遇到 `STAGING` 记录必须逐个核验 `W1`、`W2`。全部为 `"WRITTEN"` 才推向 `"COMMITTED"`；若任一意图为 `"NONE"`，核验时原子写入 `"PREVENTED"` 墓碑拒收延迟到达的在途写意图 RPC，再安全翻为 `"ABORTED"`。
- **缺陷模式（`RequireIntentRecoveryScan = FALSE`）**：竞争者将尚未显式标记 `COMMITTED` 的 `STAGING` 记录当作超时未提交事务直接 `ContenderBlindAbort`，击穿 `AtomicCommitSafety`（客户端已收到 `COMMITTED`，事务记录却被翻回 `ABORTED`）。

## 快速复现

以下命令均在仓库根目录执行，需安装 Python 3.10+ 与 OpenJDK（`JAVA_HOME`、Homebrew OpenJDK 或 `PATH` 中的有效 `java`）：

```bash
# 1. 顺序运行全部 4 组 TLC 模型检测（2 组全护栏 PASS + 2 组缺护栏抓出最短反例）
python3 labs/tla/run_tlc.py --verify

# 输出机器可读 JSON 报告
python3 labs/tla/run_tlc.py --verify --json

# 2. 导出真实 TLC 反例与 Mini-DST 仿真轨迹至 playground/data/traces.json
python3 labs/tla/export_traces.py

# 3. 运行自动化回归单测（核验 traces.json、TLA+ 实跑状态数与 Mini-DST 重放一致性）
python3 -m unittest discover -s labs/tla -v
```

`run_tlc.py` 会优先读取 `TLA2TOOLS_JAR` 环境变量；未设置时自动下载官方 `tla2tools.jar`（`v1.8.0`）缓存至 `~/.cache/tla/tla2tools-v1.8.0.jar` 并写入 `.sha256` 校验文件。如需离线校验指定哈希，可设置 `TLA2TOOLS_SHA256`。

## TLC 实测状态空间与最短反例

全部 4 组配置均使用 `-workers 1` 广度优先搜索（BFS）穷举，保证反例为最短路径，单组耗时均在 3 秒以内：

| 规约 + 配置 | 护栏设置 | 结果 | 生成状态数 | 去重状态数 | 搜索深度 |
|---|---|---|---|---|---|
| `TiKVHibernate.tla` + `TiKVHibernate.cfg` | `RequireCaughtUp=TRUE`, `EnableStaleCheck=TRUE` | **PASS（0 违例）** | 10,205 | 2,796 | 19 |
| `TiKVHibernate.tla` + `TiKVHibernateBuggy.cfg` | `RequireCaughtUp=FALSE`, `EnableStaleCheck=FALSE` | **VIOLATED (`HibernateSafety`)** | 721 | 354 | 6 |
| `ParallelCommits.tla` + `ParallelCommits.cfg` | `RequireIntentRecoveryScan=TRUE` | **PASS（0 违例）** | 1,344 | 822 | 13 |
| `ParallelCommits.tla` + `ParallelCommitsBuggy.cfg` | `RequireIntentRecoveryScan=FALSE` | **VIOLATED (`AtomicCommitSafety`)** | 121 | 85 | 7 |

### 反例一：`TiKVHibernateBuggy.cfg`（6 步最短反例）

```text
State 1: Init                    n1 为 Leader(T1)，n1/n2/n3 均清醒，logLen=[0, 0, 0]，commitIdx=0
State 2: ClientWrite("n1")       Leader n1 写入第 1 条日志，logLen=[1, 0, 0]
State 3: ReplicateEntry("n1","n2") 复制到 n2，logLen=[1, 1, 0]（n3 仍落后）
State 4: AdvanceCommit("n1")     {n1, n2} 达成多数派，commitIdx 推进至 1
State 5: LeaderHibernate("n1")   缺失 RequireCaughtUp 门禁，n1 带着落后的 n3 让全组进入 hibernated=TRUE
State 6: CrashNode("n1")         Leader n1 宕机，存活副本 {n2, n3} 均在休眠且仅 n2 持有 commitIdx=1 -> HibernateSafety 违例
```

补充消融验证：即使单独打开 `RequireCaughtUp = TRUE`、仅关闭 `EnableStaleCheck = FALSE`，TLC 仍会在第 8 步抓出 `StaleStateCheck` 触发的 `silentFreeze = TRUE` 违例；只有两道护栏同时开启时，全部 2,796 个可达去重状态才 100% 通过校验。

### 反例二：`ParallelCommitsBuggy.cfg`（7 步最短反例）

```text
State 1: Init                    协调者存活，txnRecord="NONE"，intents=[W1:NONE, W2:NONE]，clientResult="PENDING"
State 2: PersistIntent("W1")     分片 1 落盘写意图 W1 并返回 ACK
State 3: PersistIntent("W2")     分片 2 落盘写意图 W2 并返回 ACK
State 4: PersistStagingRecord    事务记录落盘为 STAGING 并返回 ACK
State 5: ClientCommit1RTT        收齐 W1/W2/STAGING 全部 ACK，1 RTT 乐观向客户端返回 clientResult="COMMITTED"
State 6: CoordinatorCrash        协调者在异步翻写 STAGING -> COMMITTED 之前崩溃（coordAlive=FALSE）
State 7: ContenderBlindAbort("c1") 竞争者 c1 跳过意图扫描，将 STAGING 误杀为 ABORTED -> AtomicCommitSafety 违例
```
