# DIST-00｜索引｜分布式算法演进录：历史地图、企业分叉与阅读路径

> 分布式算法的每一次换代，都不是数学家在黑板上凭空炫技，而是前一代协议在真实网络、时钟与业务约束下撞墙后被迫长出的解法。本书用 24 篇长文、168 张手绘风矢量图、23 个可运行 Python 仿真、2 套硬核工程验证实验（Mini-DST 确定性混沌猎雷 + 真实 TLA+/TLC 工业魔改规约）与 1 个零依赖手绘风浏览器交互游乐场，讲清 1978–2026 年主流分布式算法的起源、演进与企业源码级魔改差异。

> **在线交互游乐场**：[打开《分布式算法演进录》手绘交互游乐场（8 大可玩实验：含浏览器内 Mini-DST 猎雷台与真实 TLC 反例播放器）](https://zyaochen.github.io/distributed-algorithms/playground/)

## 本书试图回答的三个问题

1. **为什么会有这么多长得像的算法**：从 Lamport 逻辑时钟到向量时钟、TrueTime 与 HLC，从 Basic Paxos 到 Multi-Paxos、VR、ZAB、EPaxos 再到 Raft 与 Flexible Paxos，每一步到底是为了解决前一代的什么死局，又悄悄引入了什么新代价。
2. **同一篇论文落进不同企业的源码库，为什么长成八副模样**：为什么读过同一篇 2014 Raft 论文的团队，有人做成零 I/O 微内核（`etcd/raft`），有人靠冷分片休眠塞进十万组 Multi-Raft（`TiKV`、`CockroachDB`），有人干脆把 Push 倒过来写成 Pull（`MongoDB`、`Kafka KRaft`），还有人为了甩掉 JVM GC 用 C++ 内存状态机重做 ZooKeeper（`ClickHouse Keeper / NuRaft`）。
3. **面对真实业务场景，到底怎么选、怎么取舍**：抛弃面试场上的「CAP 三选二」口号，把控制面元数据、全球强一致 OLTP、高吞吐 KV、分布式缓存、实时协同编辑、无界流计算与跨组织账本放进同一套代价框架里算清延迟、一致性、容错与运维成本。

![《分布式算法演进录》五阶段阅读地图：从逻辑时间到确定性验钞](assets/00-overview/fig-01.svg)

## 全书篇目与阅读导航

### 一、时间与不可能

| 篇号 | 标题 | 核心问题与工业对照 | 配套仿真 |
|---|---|---|---|
| DIST-01 | [时间、偏序与因果：从 Lamport 时钟到向量时钟](./01-time-and-order.md) | 墙钟不可信如何定序；Riak DVV、Dynamo、Cassandra LWW、Git DAG | `python3 tools/sim.py lamport` |
| DIST-02 | [物理时钟的逆袭：NTP、TrueTime 与混合逻辑时钟](./02-physical-clocks-hlc.md) | 闰秒事故、原子钟 Commit Wait 与 HLC；Spanner vs CockroachDB vs AWS Time Sync | `python3 tools/sim.py hlc` |
| DIST-03 | [不可能三角与现实边界：FLP、CAP、PACELC 与故障模型](./03-flp-cap-pacelc.md) | FLP 双价态直觉、三扇逃生门、打破 CAP 三选二迷思与 CALM 定理 | `python3 tools/sim.py flp` |

### 二、强一致与共识

| 篇号 | 标题 | 核心问题与工业对照 | 配套仿真 |
|---|---|---|---|
| DIST-04 | [Paxos 的九年漂流：从希腊议会到 Basic 与 Multi-Paxos](./04-paxos-origins.md) | 审稿九年掌故、双提案者活锁；Chubby、Spanner、OceanBase、PhxPaxos、Cassandra LWT | `python3 tools/sim.py paxos` |
| DIST-05 | [跳出单主与重走主流：VR、ZAB、Fast Paxos 与 EPaxos](./05-vr-zab-epaxos.md) | 被低估的 VR 与 TigerBeetle VSR、ZooKeeper ZAB、EPaxos 依赖图与 Cassandra Accord | `python3 tools/sim.py quorum` |
| DIST-06 | [Raft 的可理解性革命：任期、日志匹配与教科书里的四个暗礁](./06-raft-design.md) | Figure 8 幽灵覆盖、Pre-Vote、Joint Consensus 勘误与 ReadIndex/LeaseRead | `python3 tools/sim.py raft` |
| DIST-07 | [同一种 Raft，八种工业魔改：从 etcd 到 TiKV、MongoDB 与 KRaft](./07-raft-in-industry.md) | 源码级拆解 etcd、HashiCorp、TiKV、CockroachDB、MongoDB、KRaft、SOFAJRaft/braft、NuRaft | `python3 tools/sim.py multi_raft` |
| DIST-08 | [松弛法定人数与存算分离：Flexible Paxos、Shared Log 与云原生共识](./08-flexible-quorum-shared-log.md) | 不对称 Quorum、CORFU/BookKeeper、AWS Aurora 4/6、PolarDB ParallelRaft、Meta Delos | `python3 tools/sim.py flex_quorum` |

### 三、数据分布与弱一致

| 篇号 | 标题 | 核心问题与工业对照 | 配套仿真 |
|---|---|---|---|
| DIST-09 | [分片与路由的演化：取模、一致性哈希、Jump Hash 与 Range 分裂](./09-consistent-hashing-sharding.md) | 取模雪崩、虚拟节点、Jump Hash、Maglev；Redis 16384 Slots vs Cassandra vs TiKV Range | `python3 tools/sim.py hash_ring` |
| DIST-10 | [无主复制与反熵：Dynamo、Merkle Tree 与 Sloppy Quorum](./10-dynamo-quorum-anti-entropy.md) | 严格 Quorum 为何仍非线性化、墓碑复活，以及 DynamoDB 反向回归 Paxos 单主 | `python3 tools/sim.py merkle` |
| DIST-11 | [一致性谱系与无冲突收敛：从线性一致到因果一致与 CRDT](./11-consistency-models-crdt.md) | 线性/顺序/因果/会话保证、半格与 OR-Set；Redis Enterprise、Figma、Yjs、Automerge | `python3 tools/sim.py crdt` |

### 四、事务与协调

| 篇号 | 标题 | 核心问题与工业对照 | 配套仿真 |
|---|---|---|---|
| DIST-12 | [原子提交的宿命：2PC、3PC 与协调者阻塞问题](./12-2pc-3pc-xa.md) | 协调者阻塞窗、3PC 分区脑裂、Presumed Abort；MySQL XA、Spanner、TiDB Async Commit | `python3 tools/sim.py tpc` |
| DIST-13 | [分布式事务的四条岔路：Percolator、Spanner、Calvin 与 Saga](./13-distributed-transactions.md) | 去中心化 2PC、时钟+Parallel Commits、确定性无锁排序与长事务补偿四派对照 | `python3 tools/sim.py txn` |
| DIST-14 | [分布式锁、租约与防脑裂：从 Chubby 到 Redlock 论战](./14-locks-leases-fencing.md) | GC 停顿僵尸写覆盖、Fencing Token、Kleppmann vs Antirez 论战与五大锁服务对照 | `python3 tools/sim.py lease` |

### 五、大规模集群与前沿

| 篇号 | 标题 | 核心问题与工业对照 | 配套仿真 |
|---|---|---|---|
| DIST-15 | [去中心化成员管理：Gossip、SWIM 与 Phi Accrual 故障检测](./15-gossip-membership.md) | 传染病收敛、SWIM+Lifeguard、连续怀疑度；Consul、Cassandra、Redis Cluster 上限 | `python3 tools/sim.py gossip` |
| DIST-16 | [全局快照与流式容错：Chandy-Lamport、Watermark 与 Exactly-Once](./16-snapshots-streaming.md) | 银行转账在途守恒、Flink 对齐/非对齐屏障快照 vs Spark 微批 vs Kafka Streams EOS | `python3 tools/sim.py snapshot` |
| DIST-17 | [拜占庭容错的复活：两将军、PBFT、Tendermint 与 HotStuff](./17-bft-evolution.md) | 3f+1 交集证人、PBFT 三次方切主到 HotStuff 线性流水线；CometBFT、Aptos/Sui、Fabric、Gasper | `python3 tools/sim.py bft` |
| DIST-18 | [分布式算法的验钞机：TLA+、确定性仿真与 Jepsen](./18-verification-testing.md) | AWS TLA+、FoundationDB 单线程 DST、TigerBeetle/Antithesis 与 Jepsen Knossos/Elle | `python3 tools/sim.py dst` |

### 六、前沿番外

| 篇号 | 标题 | 核心问题与工业对照 | 配套仿真 |
|---|---|---|---|
| DIST-20 | [对象存储原生共识：S3 条件写、无盘架构与跨 AZ 账单革命](./20-zero-disk-object-store-consensus.md) | 3-AZ 跨区流量账单、`If-None-Match`/`If-Match` CAS；WarpStream、AutoMQ、SlateDB、Turbopuffer | `python3 tools/sim.py zero_disk` |
| DIST-21 | [微秒级硬件共识：RDMA 单边原语、权限隔离与 CXL 池化内存](./21-rdma-cxl-microsecond-consensus.md) | 单边 RDMA 绕过对端 CPU、网卡权限吊销（ModifyQP）；FaRM、Derecho、Mu、PolarFS、CXL Pond | `python3 tools/sim.py rdma_consensus` |
| DIST-22 | [分布式调度与容灾放置：从 Borg、DRF 到多故障域约束求解](./22-distributed-scheduling-placement.md) | Borg/Omega/Sparrow/Firmament、DRF 多维公平、Ceph CRUSH 与跨 AZ 容灾副本放置 | `python3 tools/sim.py scheduling` |
| DIST-23 | [亚稳态故障与背压控制：为什么协议完全正确的系统照样雪崩](./23-metastable-overload-control.md) | 亚稳态自维持重试风暴、P2C+EWMA、Shuffle Sharding、CoDel 与 Vegas/Gradient2 限流 | `python3 tools/sim.py metastable` |
| DIST-24 | [万卡 AI 集群的分布式算法：集合通信、跨机房训练与 Prefix 路由](./24-ai-cluster-distributed-algorithms.md) | Ring vs Tree AllReduce、慢卡拖尾、DiLoCo 500× 广域网训练与 Radix Prefix 亲和路由 | `python3 tools/sim.py ai_cluster` |

### 工程实战套件与浏览器交互游乐场

| 入口 | 内容与玩法 | 运行方式 |
|---|---|---|
| [浏览器交互游乐场（8 大模块）](https://zyaochen.github.io/distributed-algorithms/playground/) | Figure 8、Pre-Vote、Redlock+GC、2PC/3PC、一致性哈希、S3 无盘账本、浏览器 Mini-DST 猎雷台、TLA+ 真实 TLC 反例播放器 | 浏览器直开，零外部依赖 |
| [Mini-DST 确定性仿真器实战](../labs/mini-dst/README.md) | 纯标准库 5 节点 Raft 混沌仿真器，埋雷复现 Raft §5.4.2 与 ClickHouse `#134150` 风格脑裂 | `python3 labs/mini-dst/mini_dst.py hunt --bug stale-matched-idx` |
| [TLA+ / TLC 工业魔改验证实战](../labs/tla/README.md) | 真实 OpenJDK + TLC 检验 TiKV `Hibernated Regions` 与 CockroachDB `Parallel Commits` | `python3 labs/tla/run_tlc.py --verify` |

### 索引与速查

| 篇号 | 标题 | 用途 |
|---|---|---|
| DIST-19 | [分布式算法全景速查：演进谱系、企业魔改总表与选型决策树](./19-selection-atlas.md) | 1978–2026 编年谱系、22 套工业系统基因总表、12 个经典反例、23 个仿真命令速查 |

## 按角色推荐三条阅读路径

- **直奔工业魔改与选型**：`DIST-06` → `DIST-07` → `DIST-08` → `DIST-13` → `DIST-19`。
- **补齐理论地基与反例直觉**：`DIST-01` → `DIST-02` → `DIST-03` → `DIST-04` → `DIST-05` → `DIST-11` → `DIST-18`。
- **聚焦大规模集群与数据架构**：`DIST-09` → `DIST-10` → `DIST-14` → `DIST-15` → `DIST-16` → `DIST-17`。

## 与兄弟书的分工

本书专注算法起源、数学不变量、反例推导与企业级源码分叉，刻意不收录值班 Runbook、告警阈值或运维调优命令。如果你需要 etcd `bbolt` 配额扩容、ZooKeeper 会话抖动、MySQL 复制延迟或分布式存储值班排障清单，可直接配合阅读 [SRE-Data](https://zyaochen.github.io/sre-data/)。
