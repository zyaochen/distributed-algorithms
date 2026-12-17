# DIST-07｜强一致与共识｜同一种 Raft，八种工业魔改：从 etcd 到 TiKV、MongoDB 与 KRaft

> 2014 年的 Raft 论文原本想让全世界的工程师写出长得一模一样的共识代码，但十年之后，读过同一篇论文的八支顶级基础架构团队却交出了八副面孔：无 I/O 纯内核、十万组 Multi-Raft、反向 Pull 拉流和零 GC 的 C++ 协调器。读完本章，你能看透每一处魔改背后的物理约束与吞吐算术，在控制面选型、分布式存储分片和共识引擎演进时一眼避开教科书原版的性能悬崖。

## 核心结论

- **论文与生产之间隔着四堵墙**：原始 Raft 论文故意留白了网络与磁盘边界、多共识组扩展、复制背压以及读路径优化；八种主流工业实现看似南辕北辙，本质上都是围绕这四堵墙做出的正交拆解。
- **I/O 剥离决定库的复用寿命**：`etcd/raft` 将状态机与网络、WAL、线程调度彻底解耦，只对外吐出 `Ready` 结构体，使其既能用确定性仿真测出极端并发缺陷，又成为 CockroachDB 与 `TiKV/raft-rs` 共同的基因源头。
- **Multi-Raft 不改心跳就会死于自嗨**：100 台物理机承接 $`R = 100{,}000`$ 个三副本分片、心跳间隔 100 ms 时，裸跑标准 Raft 每秒仅空心跳就会砸出 $`2{,}000{,}000`$ 条消息（$`256.0\text{ MB/s}`$）；TiKV 靠冷分片休眠（Hibernated Regions）砍掉 95.0% 的无效心跳，CockroachDB 靠节点对合并心跳将复杂度从 $`O(R)`$ 压到 $`O(N^2)`$，两者配合静默（Quiescence）才让海量分片活下来。
- **Push 并非 Raft 的教条，Pull 才是流式系统的天然形态**：MongoDB PV1 与 Apache Kafka KRaft 把 `AppendEntries` 倒过来写，让 Follower 主动拉取 Oplog 或 `Fetch` 日志段，不仅免费获得慢节点背压、零拷贝传输与多跳链式同步，在 KRaft 中甚至直接用 `Fetch` 兼任心跳与确认。
- **吞吐瓶颈不在共识数学，而在串行等待与语言运行时**：TiKV 的 `StoreWriter` 异步落盘与异步 Apply、SOFAJRaft/braft 的 Disruptor 环形队列合并 `fsync`、CockroachDB 的 Parallel Commits 把跨分片事务从两轮共识压成一轮，ClickHouse Keeper 换用 C++ NuRaft 抹平 JVM GC 停顿——工业级共识拼到最后，全是把串行等待拆成流水线与控制尾延迟的硬功夫。

---

## 一篇论文，八种物种：为什么教科书 Raft 一进机房就必须动手术

2014 年夏天，Diego Ongaro 和 John Ousterhout 在 USENIX ATC 上发表了那篇改变无数后端工程师命运的 Raft 论文 [[1]](https://raft.github.io/raft.pdf)。我们在 [DIST-06](./06-raft-design.md) 里聊过，他们当年写 Raft 的头号动机是反击 Paxos 的「不可理解」：论文里给出一张经典的 Figure 2 规格表，从持久化状态、易失状态到 `RequestVote`、`AppendEntries` 的每一条字段和判断分支都写得清清楚楚，仿佛只要照着抄完那两百行伪代码，全世界就能用上整齐划一的强一致模块。

然而十年过去，如果你把 GitHub 上 Star 数最高、线上跑着最核心生产数据的八套 Raft 源码摊开在桌面上，画面会颇具喜剧色彩：

- `etcd/raft` 里你翻遍核心包都找不到一行 `net.Dial` 或 `os.Write`，它连发包和写盘都不干，只肯吐出一张清单让你自己跑腿 [[2]](https://github.com/etcd-io/raft)；
- `TiKV` 和 `CockroachDB` 往同一个集群里塞进了十万甚至上百万个 Raft 组，一边让冷分片集体「装睡停心跳」，一边把成千上万个分片的心跳塞进同一个 TCP 包里捎带出去 [[6]](https://tikv.org/deep-dive/scalability/multi-raft/) [[8]](https://www.cockroachlabs.com/blog/scaling-raft/)；
- `MongoDB` 和 `Apache Kafka KRaft` 干脆把论文里的箭头反着画——原本是 Leader 居高临下往 Follower 嘴里灌 `AppendEntries`，到了它们手里变成 Follower 拿个大碗追着 Leader 喊 `PullEntries` 或 `Fetch` [[14]](https://www.usenix.org/conference/nsdi21/presentation/zhou) [[18]](https://cwiki.apache.org/confluence/display/KAFKA/KIP-595%3A+A+Raft+Protocol+for+the+Metadata+Quorum)；
- `SOFAJRaft` 和 `Baidu braft` 往日志提交路径里焊进了 LMAX Disruptor 和 `bthread` 无锁流水线 [[19]](https://github.com/sofastack/sofa-jraft) [[20]](https://github.com/baidu/braft)，而 `ClickHouse Keeper` 拿着 `eBay/NuRaft` 把整个状态机装进 C++ 内存，只为彻底摆脱 ZooKeeper 的 JVM GC 惊魂 [[21]](https://github.com/eBay/NuRaft) [[22]](https://clickhouse.com/docs/guides/oss/deployment-and-scaling/keeper)。

![一篇 Raft 论文的八路分叉：四种工程痛点逼出四大家族](assets/07-raft-in-industry/fig-01.svg)

这八支团队当然没有在玩「谁改得最不像原著」的创意大赛。教科书 Raft 像一台放在实验室玻璃柜里的精密单缸发动机：它证明了四冲程循环的数学正确性，却在四个地方故意留白，而这四处留白一进入真实机房就会立刻变成四堵硬墙：

1. **边界留白（耦合即噩梦）**：论文把选主、复制、WAL 落盘和网络发送画在同一个逻辑状态机里。如果工程上也把网络 socket 和磁盘 `fsync` 写死在共识循环里，哪怕一次慢盘抖动也会锁死整个状态机，而且你几乎没法在单元测试里复现「第 3 号消息延迟 400 ms、第 5 号节点恰好崩溃」的边界时序。
2. **规模留白（单组天花板）**：单组 Raft 的所有写入都必须穿过同一个 Leader 的网卡与磁盘。单节点吞吐顶多几万到十几万 QPS，状态机体积一旦超过几十 GB，快照生成与新副本全量追赶就能把集群拖进泥潭。要存几十 TB 甚至 PB 级数据，必须拆成海量 Multi-Raft 分片，可一旦拆出十万组，原本微不足道的 100 ms 心跳就会乘以十万倍变成风暴。
3. **流向与背压留白（推流冲垮慢节点）**：论文默认 Leader 主动向 Follower 推送日志。在元数据体量小、节点对等的控制面里，Push 延迟最低；可如果底层原本就是 Kafka 那样靠 `sendfile` 零拷贝拉流的日志引擎，或者像 MongoDB 那样存在跨机房多级同步和慢速只读从节点，Leader 盲目 Push 不但要为每个 Follower 维护复杂的滑动流控窗口，还很容易把刚从 GC 里醒来的慢节点再次冲垮。
4. **串行与读路径留白（延迟与成本账单）**：照搬论文最朴素的实现，写请求要串行经历「Leader 写盘 → 发网 → 等多数派写盘回包 → 本地 Apply」，读请求甚至要走一遍空日志共识来防脑裂。放进跨机房分布式数据库里，一次普通查询多吃一轮甚至两轮跨城 RTT，业务方马上就会掀桌子。

下面我们沿着这四条演化岔路，逐一剖开八种工业 Raft 的源码级骨架，看看每一支团队是如何针对自己的核心矛盾动刀的。

---

## 路线一：纯状态机微内核 vs 开箱即用工具箱（etcd/raft 与 HashiCorp Raft）

同样是用 Go 语言写给云原生控制面用的单组 Raft，同样诞生于 2014–2015 年，但 CoreOS 团队（现 CNCF `etcd`）与 HashiCorp 团队从第一天起就走了两条截然不同的软件工程哲学路线。把这两套库放在一起读，几乎能看懂所有共识库 API 设计的原点。

### 物种 1：`etcd/raft`（Go）——洁癖到极致的零 I/O 状态机微内核

如果你第一次打开 `github.com/etcd-io/raft` 的源码，很可能会怀疑自己少下了一个包：里面没有 TCP 服务器，没有 WAL 文件读写，没有 `time.Ticker`，甚至没有启动后台 goroutine 的强迫行为 [[2]](https://github.com/etcd-io/raft)。整个共识引擎被压缩成了一个近乎纯函数的有限状态机。

它的驱动契约浓缩在 `Node` / `RawNode` 与 `Ready` 结构体之间。外层宿主（例如 `etcdserver`）通过一个经典的主循环驱动它 [[3]](https://github.com/etcd-io/etcd)：

```go
// etcd/raft 核心驱动循环（示意，对应 etcd-io/raft 的 Node/Ready 契约）
for {
    select {
    case <-ticker.C:
        n.Tick() // 外部注入逻辑时钟滴答，核心绝不自己读物理时间
    case rd := <-n.Ready():
        // 1. Follower 必须先将 HardState(Term/Vote/Commit) 与 Entries 写入 WAL 并 fsync，再回包；
        //    Leader 则可按论文 §10.2.1 将 sendMessages(AppendEntries) 与本地 WAL 落盘并行。
        saveToStorage(rd.HardState, rd.Entries, rd.Snapshot)
        // 2. 将 raft 生成的 raftpb.Message 交给外层网络层异步发送
        sendMessages(rd.Messages)
        // 3. 将已提交的 CommittedEntries 顺序应用到业务状态机（如 MVCC/bbolt）
        applyToStateMachine(rd.CommittedEntries)
        // 4. 通知 raft 内核本轮 Ready 已安全落盘，可以推进内部游标
        n.Advance()
    }
}
```

这个「把所有脏活累活甩给调用方」的极简设计，带来了三个改变行业的工程红利：

1. **并行刷盘与发包成为可能**：在 `etcd/raft` 的契约里，Leader 收到 `Ready` 后不必傻等本地 WAL `fsync` 完才发 `AppendEntries`，可以把发送网络包与写本地 WAL 并行执行（对应 Raft 论文 §10.2.1 的并行写盘优化），只要在 `n.Advance()` 前完成本地持久化即可；但必须严守边界——**只有 Leader 能并行发包，Follower 必须先把 `HardState` 和日志安全 `fsync` 落盘后才能发送回包**，否则一旦 Follower 提前回 `AppendEntriesResponse` 后掉电丢盘，就可能打破已提交日志的持久性不变量。这一不对称顺序直接把 Leader 的「本地刷盘耗时」和「网络 RTT」重叠起来，砍掉一截写尾延迟。
2. **极致的确定性测试能力**：因为核心不碰系统时钟也不碰真实 Socket，测试框架可以用一个内存数组充当网络队列，手工控制每一次 `Tick()` 的先后顺序、随意丢包、乱序、分区甚至模拟节点重启，在几秒钟内跑完上万种极端故障交错场景。我们在 [DIST-18](./18-verification-testing.md) 会专门拆解这种确定性仿真的威力。
3. **跨系统的基因复用**：因为不绑定任何存储引擎（不管是 bbolt、RocksDB 还是 Pebble）或 RPC 框架（HTTP、gRPC 还是自研协议），CockroachDB 直接引入了 `etcd/raft`，而 PingCAP 则照着它的接口哲学用 Rust 完整移植出了 `tikv/raft-rs` [[4]](https://github.com/tikv/raft-rs)。可以说，今天分布式数据库半壁江山的共识代码里都流着 `Ready/Advance` 的血。

除了零 I/O 抽象，`etcd/raft` 还率先把论文正文中一笔带过、却在生产中极其致命的四个补丁做成了工业标配 [[2]](https://github.com/etcd-io/raft)：

- **PreVote 与 CheckQuorum**：我们在 [DIST-06](./06-raft-design.md) 剖析过，孤立节点不断超时自增 `Term`，分区恢复后会用高任期把健康 Leader 拉下马。`etcd/raft` 实现的两阶段预投票让节点先以 `MsgPreVote` 探路，拿不到多数派预票绝不自增 `Term`；`CheckQuorum` 则要求 Leader 每个选举周期检查自己是否还与多数派保持活跃连接，一旦失联立刻主动退位，堵死分区旧主的孤岛服务窗口。
- **批量 ReadIndex 线性读**：如果每次强一致读都要往 Raft 日志里写一条空日志并 `fsync`，读吞吐会立刻腰斩。`etcd/raft` 实现了论文 §6.4 提到的 `ReadIndex` 机制：Leader 收到读请求时记录当前的 `commitIndex` 作为 `readIndex`，然后向多数派发出一轮轻量级心跳确认自己仍是合法 Leader，一旦确认且本地状态机 `appliedIndex >= readIndex`，直接从本地内存/存储返回结果。更妙的是，短时间内涌入的数百个读请求会被打包进同一轮心跳广播里批处理确认，彻底省去磁盘写放大。
- **Learner（非投票学习者）**：新节点加入集群时如果直接成为 Voter，在它追赶数 GB 快照期间既不贡献可用性，反而可能拉高 Quorum 门槛导致三节点集群容错退化。`etcd/raft` 引入只接收日志、不参与投票和提交计数的 `Learner` 角色，等日志追平后再原子提升为正式 Voter，把成员变更风险降到最低。
- **流控与乐观流水线（Inflights）**：内核为每个 Follower 维护状态机（`StateProbe` / `StateReplicate` / `StateSnapshot`）。处于 `StateReplicate` 稳态时，Leader 乐观递增 `Next` 指针连续发送多批日志，同时用 `Inflights` 环形队列限制在途消息总数，防止网络拥塞或慢节点把发送缓冲区撑爆。

### 物种 2：`HashiCorp Raft`（Go）——面向控制面运维的「全家桶」框架

如果说 `etcd/raft` 像一套精雕细琢的乐高积木，那么驱动 Consul、Nomad 和 Vault 集成存储的 `hashicorp/raft` 就是一台插电即用的工业控制器 [[12]](https://github.com/hashicorp/raft)。它同样用 Go 编写，但在抽象边界上做出了与 `etcd/raft` 相反的决定：把网络传输、日志存储、快照存储和后台调度全部收编进框架内部，通过一组清晰的 Go 接口对外暴露插件点：

- `FSM`（业务有限状态机）：实现 `Apply`、`Snapshot`、`Restore` 三个方法；
- `LogStore` 与 `StableStore`：分别存 Raft 日志与持久化元数据（`CurrentTerm`、`VotedFor`），经典默认后端是 `hashicorp/raft-boltdb`（基于 BoltDB/bbolt 的单文件 B+ 树），新版本则推出了专为顺序写优化的 `hashicorp/raft-wal` 以消除 BoltDB 的写放大；
- `Transport`：内置基于 TCP 连接池的流式 RPC 传输层，同时提供 `InmemTransport` 用于单测；
- `SnapshotStore`：负责本地磁盘快照的滚动落盘与保留策略。

因为掌控了底层连接与线程模型，`HashiCorp Raft` 在两个工程痛点上做得极为贴心：

第一是 `AppendPipeline` 流式复制。早期版本里，Leader 向 Follower 复制日志是严格的一问一答（同步 RPC），跨机房 RTT 一高，吞吐立刻掉成直线。`HashiCorp Raft` 为 `Transport` 定义了 `AppendPipeline` 接口：当 Follower 与 Leader 日志基本对齐时，复制协程会切换进流式管道模式，在单条长连接上持续异步写入多个 `AppendEntries` 请求，由一个独立的接收协程按序收回响应并推进 `commitIndex` [[12]](https://github.com/hashicorp/raft)。一旦发生超时或日志冲突，管道自动降级回普通逐包探测模式重新对齐，兼顾了稳态高吞吐与异常恢复的简单性。

第二是面向真实集群运维的 `Autopilot` 与 `LeadershipTransfer` [[13]](https://github.com/hashicorp/raft-autopilot)。任何运维过服务发现集群的人都知道，最怕的不是协议本身出 Bug，而是机房裁撤、节点滚动升级或跨机架故障时手忙脚乱地人工 `remove-peer`。HashiCorp 围绕 Raft 打造了独立的 `raft-autopilot` 治理层，把四大运维难题自动化：

- **Server Health Checking**：Leader 周期性拉取各节点状态，结合日志落后条数、最后联系时间与健康状态实时判定每个节点是否健康；
- **Non-Voter Staging（非投票预热）**：新扩容节点加入时先作为 `Nonvoter` 同步全量日志，直到满足 `LastContactThreshold` 和 `ServerStabilizationTime` 稳定窗口后，Autopilot 才自动将其晋升为 `Voter`；
- **Dead Server Cleanup**：宕机失联的旧节点在替代新节点稳定接班后，由 Autopilot 自动从 Raft 配置中踢除，避免僵尸节点长期占据多数派名额；
- **Redundancy Zones（冗余区）**：允许按可用区（AZ）配置每个区只保留 1 个 Voter，同区其余节点作为热备 Nonvoter 实时同步日志。一旦某区 Voter 挂掉，同区热备立刻顶上，既保证跨 AZ 容错，又不让多余的投票节点拖慢写 Quorum。

此外，`HashiCorp Raft` 原生内置了 `LeadershipTransfer`（以及定向 `LeadershipTransferToServer`）：计划内重启 Leader 时，旧主先暂停接收新提案、把最新日志追平给目标继任者，再发一条 `TimeoutNow` 指令让对方跳过选举超时立刻拉票上位。整个切主窗口被压缩到几十毫秒，而普通客户端读操作则提供 `VerifyLeader` 与 `Barrier`（向日志塞入一条屏障指令等待全量 Apply）按需换取线性一致性。

拿这两套 Go 实现一比，架构取舍一目了然：如果你正在从零搭建一套深度定制的分布式数据库，需要掌控每一根线程、每一次批量合并和底层 RocksDB 写入，`etcd/raft` 的零 I/O 微内核让你拥有绝对自由；如果你的诉求是给一套 Go 微服务控制面快速装上高可用强一致选主与自动扩缩容，不想自己造连接池、快照管理和运维状态机，`HashiCorp Raft` 加上 `Autopilot` 能省掉至少半年的人力坑。

---

## 路线二：十万组 Multi-Raft 的生存法则（TiKV 与 CockroachDB）

用单组 Raft 管 Kubernetes 元数据（etcd）或服务注册表（Consul）绰绰有余——数据量几百 MB 到几 GB，QPS 几千到几万，一台高配 SSD 机器就能扛住。可一旦你野心勃勃地想用 Raft 造一个能装 100 TB 数据、扛百万 QPS 的分布式 KV 或分布式 SQL 数据库，单组 Raft 立刻撞上三堵物理南墙：

1. **单主带宽与写盘天花板**：再强的单节点 Leader，网卡和 NVMe 顺序写 IOPS 也有物理上限，无法随集群加机器水平扩容；
2. **大快照灾难**：单组里塞进 1 TB 数据，哪怕某个 Follower 断网半小时触发 `InstallSnapshot`，传完快照不仅把机架局域网打满，恢复期间的磁盘抖动还会连累在线业务；
3. **跨地域局部性丧失**：全球部署的集群里，亚洲用户的数据和欧洲用户的数据如果挤在同一个 Raft 组里，总有一半用户每次写入都要跨洋跑 150 ms。

解法听起来非常直觉：Multi-Raft——把整个键空间按连续范围切成成千上万个小分片（TiKV 叫 Region，其 `region-split-size` 在 v8.4.0 之前默认 96 MiB，自 v8.4.0 起默认上调至 256 MiB [[7]](https://docs.pingcap.com/tidb/stable/tikv-configuration-file)；CockroachDB 叫 Range，默认上限 `512 MiB`），每个分片各自运行一个独立的三副本或五副本 Raft 共识组，然后把这些分片像拼图一样均匀散落在几十到几百台物理机（Store/Node）上 [[6]](https://tikv.org/deep-dive/scalability/multi-raft/) [[8]](https://www.cockroachlabs.com/blog/scaling-raft/)。

![Multi-Raft 拓扑精髓：多组混部、租约解耦与节点级合并心跳](assets/07-raft-in-industry/fig-06.svg)

想法很美好，现实很骨感。当你真的把 100,000 个 Raft 组塞进 100 台物理机里，教科书 Raft 立刻会原地爆炸：按每组 3 副本、每 100 ms 一次心跳算，每秒光空心跳就要产生 200 万条 RPC 消息；如果每个 Raft 组像教科书那样开 1 条独立线程和 1 条独立 TCP 连接，操作系统内核光上下文切换和文件描述符就能先把自己送走。

TiKV 和 CockroachDB 这对当今工业界最著名的 Multi-Raft 双雄，虽然都脱胎于 `etcd/raft` 的设计思想，却在解决这头十万头怪兽的过程中各自炼出了独门绝技。

### 物种 3：`TiKV / raft-rs`（Rust）——批处理流水线、休眠分片与 Witness

TiKV 底层使用纯 Rust 实现的 `tikv/raft-rs` [[4]](https://github.com/tikv/raft-rs)，并在外层构建了极为精密的调度引擎 Raftstore [[5]](https://github.com/tikv/tikv)。它的核心哲学可以概括成八个字：「化整为零，批处理到底」。

第一刀砍在线程与批处理模型上。TiKV 绝不可能为每台机器上的几千个 Region 各开一条线程，而是把所有 Region 的副本状态机（`PeerFsm`）和节点控制状态机（`StoreFsm`）放进一套基于事件驱动的多线程批处理系统（BatchSystem，由 `raftstore.store-pool-size` 控制线程数）[[6]](https://tikv.org/deep-dive/scalability/multi-raft/)。单次轮询中，一条 Raftstore 线程会一口气收集几十个就绪 `Peer` 产生的 `Ready` 数据，把它们的 Raft 日志打包进同一个底层 RocksDB / Raft Engine 的 `WriteBatch` 里一次刷盘，再复用物理节点之间的 gRPC 长连接批量把消息发往对端。这样一来，原本散碎的一千次随机小 `fsync` 就被合并成了一次大顺序写。

第二刀是把写盘和 Apply 从主循环里彻底剥离：

- **Async Apply（异步应用）**：Raftstore 线程拿到已提交日志（`CommittedEntries`）后，不亲自解析写入 KV 存储引擎，而是直接丢进独立的 `ApplyFsm` 线程池异步落盘。Raftstore 线程立刻转身去处理下一批共识消息，避免大事务的 KV 写入阻塞同线程上其他上百个 Region 的心跳与选举；
- **Async Write（异步落盘，`StoreWriter`）**：在早期架构里，Raftstore 线程仍要同步等待 Raft 日志的本地 `fsync`，这让共识主循环卡在磁盘 I/O 上。TiKV 引入独立的 `StoreWriter` 线程池（由 `raftstore.store-io-pool-size` 控制，在 v8.0.0 起默认由 `0` 改为 `1`）[[7]](https://docs.pingcap.com/tidb/stable/tikv-configuration-file)，把 Raft 日志持久化异步卸载出去，甚至允许 Leader 在收到多数派回复前并行推进多批日志。TiKV 还提供由 `max_apply_unpersisted_log_limit` 控制的「未持久化日志提前 Apply」优化，允许多数派已确认的条目不必苦等本机 WAL 落盘完毕即可先进入 Apply 队列，进一步削平本地 SSD 长尾抖动带来的 P99 毛刺；不过这一优化的代价也很明确——节点必须严守持久化边界，在真正落盘前不得将结果暴露为外部已持久化状态，且崩溃重启后必须按已落盘的 Raft 日志精确重放对齐，否则会埋下状态机与日志脱节的隐患。

第三刀专治十万分片的心跳风暴——Hibernated Regions（休眠分片）[[7]](https://docs.pingcap.com/tidb/stable/tikv-configuration-file)。真实业务的数据访问天然遵循二八甚至一九定律：集群里十万个 Region，可能只有 5% 是正在承受读写的冷热焦点，其余 95% 都是几个月没人碰的历史订单或归档分区。TiKV 在 v5.0.2 起默认开启 `raftstore.hibernate-regions = true`：当一个 Region 的所有副本日志完全追平，且连续多个选举周期（由 `raft-election-timeout-ticks` 决定）没有任何读写或成员变更消息时，Leader 通知所有 Follower 一起进入休眠态——Raftstore 直接把该 Region 从周期性 `Tick` 列表里摘除，心跳彻底归零。

![冷分片休眠周期：TiKV Hibernated Region 与 CockroachDB Quiescence](assets/07-raft-in-industry/fig-05.svg)

休眠听起来省心，却暗藏一个狡猾的边界问题：如果休眠期间 Leader 所在的物理机突然断电，Follower 们因为停了选举计时器都在安心睡觉，岂不是永远不知道主已经死了？TiKV 的修补方式是双管齐下：一方面，一旦有新读写请求打到某个副本或客户端路由重试失败，会立刻唤醒对应 Region 恢复 Tick；另一方面，配置了低频后台检查间隔（`peer-stale-state-check-interval`），让休眠副本以极低频率抽查主节点存活状态，一旦发现失联立刻唤醒发起重选 [[7]](https://docs.pingcap.com/tidb/stable/tikv-configuration-file)。

第四刀则是围绕分片动态演化、存储隔离与低成本容灾的三大结构件：

- **Region Split/Merge 与 `RegionEpoch`**：当单个 Region 体积长大到阈值，TiKV 不需要搬迁底层 SST 文件，只需在 Raft 日志里提交一条 `AdminCmdType::Split` 元数据指令，将键区间一分为二，同时递增 `RegionEpoch` 里的 `version`（成员变更则递增 `conf_ver`）。任何携带旧 `RegionEpoch` 的读写请求都会被 Raftstore 当场拒收并让客户端向 PD（Placement Driver）刷新路由，彻底杜绝分裂瞬间的跨分片错写；
- **Follower Read 与 Witness（仅投票副本）**：读多写少场景下，TiKV 支持在 Leader 上用 `LeaseRead` 跳过心跳（基于本地时钟租约），也支持 Follower 向 Leader 取一次 `ReadIndex` 并在本地追平后直接提供线性一致的 Follower Read；而在跨两地三中心部署时，如果第三机房只为凑多数派仲裁而不想白花一份全量数据盘与计算资源，TiKV 借鉴 Spanner 引入了 Witness 副本——它参与投票和日志元数据复制，不应用状态机也不存全量业务数据，也不当选 Leader，直接省掉近三分之一的存储与计算成本 [[5]](https://github.com/tikv/tikv)；
- **下一代演进：Partitioned Raft KV（Raftstore v2）**：在经典 Raftstore v1 中，单台 TiKV 节点上成千上万个 Region 共享同一个巨大的 RocksDB 实例；当单机容量扩张到数 TB 且扩缩容频繁时，不同 Region 的 SST 混杂在同一个 LSM-Tree 里会造成严重的 Compaction 读写放大，删除或迁移一个 Region 也必须走范围清理。为此，TiKV 从 TiDB v6.6.0 起引入了 `storage.engine = "partitioned-raft-kv"`（即 Raftstore v2 路线），为每个 Region 独立分配一个轻量 RocksDB 实例（Tablet），在物理层隔离各分片的读写与 Compaction，搬迁或下线 Region 时可直接整目录切分与销毁 [[24]](https://docs.pingcap.com/tidb/stable/partitioned-raft-kv/)。它的反面代价同样清晰：多实例元数据会明显推高单机内存占用，目前官方文档仍将其标注为实验特性，不建议直接用于生产集群——这恰恰印证了 Multi-Raft 在存储隔离与内存开销之间持续拉锯的现实。

### 物种 4：`CockroachDB`（Go）——租约解耦、节点级合并心跳与 Parallel Commits

如果说 TiKV 的气质是「极致压榨 Rust 批处理与硬件吞吐」，那么基于 `etcd/raft` 魔改而来的 CockroachDB，其灵魂则是用精巧的分布式协议解耦去对抗广域网 RTT [[8]](https://www.cockroachlabs.com/blog/scaling-raft/) [[9]](https://www.cockroachlabs.com/docs/stable/architecture/replication-layer)。

早在 2015 年 Ben Darnell 发表那篇著名的《Scaling Raft》博客时，CockroachDB 就提出了一招令同行拍案叫绝的心跳治理术：Coalesced Heartbeats（节点级合并心跳）[[8]](https://www.cockroachlabs.com/blog/scaling-raft/)。它的洞察极其犀利：虽然一台物理机上挂着上万个 Range 的 Raft 组，但这些 Range 的对端副本无非就落在集群里另外几十到几百台物理机上。与其让 10,000 个 Range 各自独立向 Node B 发 10,000 个 `MsgHeartbeat`，不如在 MultiRaft 层把发往同一台目标物理机的所有心跳请求截胡，合并成一个批量结构体，每对物理节点每个心跳周期只发 1 个网络包，到达 Node B 后再按 Range ID 拆包派发给各自的 Raft 状态机。

这一招的数学威力有多恐怖？假设集群有 $`N = 100`$ 台物理机、$`R = 100{,}000`$ 个分片，哪怕一整个集群都在活跃状态，按分片发心跳是 $`O(R)`$ 级别，而节点对合并心跳直接把它锁死在了 $`O(N^2)`$——无论你把数据再扩容 10 倍变成一百万个分片，节点间的心跳网络包数纹丝不动。当然，为了连空闲分片的 CPU 轮询都省下来，CockroachDB 后来又叠加了 Quiescence（静默）机制（与 TiKV 的 Hibernate 异曲同工）：当一个 Range 所有副本日志对齐且暂无流量时，Leader 发送一个带静默标志的特殊心跳，指示所有 Follower 暂停选举计时器，直到有新请求到达才重新唤醒 [[9]](https://www.cockroachlabs.com/docs/stable/architecture/replication-layer)。

CockroachDB 第二处极具辨识度的魔改，是把 Leaseholder（租约持有人）从 Raft Leader 里独立出来 [[9]](https://www.cockroachlabs.com/docs/stable/architecture/replication-layer)。

在标准 Raft 里，Leader 既管日志复制，又管客户端读请求。而在 CockroachDB 里，每个 Range 在同一时刻由且仅由一个 Leaseholder 副本持有该 Range 的读写租约（Range Lease）：所有对该 Range 的读写请求都先发给 Leaseholder；读请求由 Leaseholder 本地直接服务（无需再过 Raft 共识）；写请求则由 Leaseholder 做事务并发控制、冲突检测和时间戳分配，然后把写入命令提案给 Raft Leader 进行多数派复制。

为什么多此一举？因为把租约抽象出来之后，系统就获得了惊人的调度自由度（例如按地域访问热度做 Follow-the-Workload，把租约平滑迁到离用户最近的机房，同时利用租约互斥直接保证无须时钟同步或每读一次心跳就能安全读）。当然，工程里没有免费的午餐：如果 Leaseholder 和 Raft Leader 恰好不在同一台机器上，每次写请求就要先从 Leaseholder 转发给 Raft Leader，白白多吃一跳网络延迟。因此 CockroachDB 在稳态下总是尽量让 Leaseholder 与 Raft Leader 重合（colocated），并在较新架构中演进出了 Leader Leases 与 Leader Fortification 机制，配合去中心化的 Liveness Fabric 节点级探活，把每个 Range 独立续租的开销压低了一个数量级，既省掉了跨节点转发，又避免了网络抖动时 Raft Leader 意外漂移导致的租约震荡 [[9]](https://www.cockroachlabs.com/docs/stable/architecture/replication-layer)。

第三处与第四处魔改则直接打在了分布式 SQL 的命门——跨分片写延迟与跨地域读延迟上：

- **Parallel Commits（并行提交）** [[10]](https://www.cockroachlabs.com/blog/parallel-commits/)：传统基于 Multi-Raft 的两阶段提交（2PC）事务，必须先花第 1 轮 Raft 共识把所有数据分片的写意图（Write Intents）写完，等全部确认后，再花第 2 轮 Raft 共识把事务记录（Transaction Record）改成 `COMMITTED` 才能回复客户端。在跨城 40 ms RTT 的机房里，两轮共识就是 80 ms 起步。CockroachDB 在 19.2 引入了极为精妙的 `STAGING` 状态：协调者把事务记录写成 `STAGING`（里面记录了全部在途写意图的 Key 列表），并与最后一波写意图在同一轮共识里并行发出。只要 `STAGING` 记录和所有写意图在同一轮内全部获得各自 Raft 多数派确认，客户端就可以立刻收到 `COMMIT` 成功响应，后续把 `STAGING` 异步翻转为正式 `COMMITTED` 即可。哪怕期间协调者崩了，后续恢复流程只要检查 `STAGING` 清单里的所有写意图是否都已落盘，就能确定性地判定该事务已提交还是应回滚。整整省掉了一半的跨洲共识 RTT（我们在 [DIST-13](./13-distributed-transactions.md) 会把这套机制与 Spanner、Percolator 做完整对比）。
- **Closed Timestamps（封闭时间戳）与 Follower Reads** [[11]](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer)：如果亚洲的只读分析查询非要跨洋找美洲的 Leaseholder 读数据，延迟怎么都下不来。CockroachDB 让每个 Range 的 Leaseholder 周期性向所有 Follower 广播一个承诺——Closed Timestamp（既可搭 Raft 日志的顺风车，也可走专门的流式 RPC `side-transport` 增量广播）：「我保证以后绝不再接受时间戳小于等于 $`T_{\text{closed}}`$ 的任何新写入」。于是，任何带有历史时间点（`AS OF SYSTEM TIME`）且小于等于 $`T_{\text{closed}}`$ 的查询，都可以由离用户最近的本地 Follower 直接就地吐出，零跨洋通信。到了 Global Tables 场景，CockroachDB 甚至把封闭时间戳往前推一点点（覆盖最大时钟偏移与共识耗时），用写入多等几十毫秒换来全球任意节点上的强一致、零阻塞本地读。

---

## 路线三：把 AppendEntries 倒着写——反向 Pull 派的逆袭（MongoDB PV1 与 Apache Kafka KRaft）

前面讲的四套系统，无论怎么拆线程、怎么合并心跳，骨子里都遵守 Raft 论文最基本的通信姿势：Leader 主动 Push。只要 Leader 觉得该发数据了，就把 `AppendEntries` 往 Follower 头上砸。

可当你走进文档数据库 MongoDB 和分布式消息流 Apache Kafka 的源码仓库，你会发现两支完全独立的顶尖团队不约而同地干了一件「离经叛道」的事：他们把 Raft 的数据流向彻底掉了个个儿，改成了 Follower 主动 Pull。

![Push 派 vs Pull 派：谁握着水龙头，谁就掌控背压与流量](assets/07-raft-in-industry/fig-03.svg)

先别急着吐槽他们不尊重原著，想想现实里的喝水逻辑就明白了：

- **Push 模式** 像拿水管往别人嘴里灌水。灌水的人（Leader）必须操心每个接水人（Follower）的吞吐速度、喉咙有没有呛到（网络拥塞/GC 停顿）、喝到第几口了（`nextIndex` / `Inflights` 流控窗口），一旦对方没反应还得定时拍拍肩膀问「你还活着吗」（独立 `Heartbeat`）。
- **Pull 模式** 则是让每个接水人拿碗自己去水龙头下面打水。如果某个 Follower 磁盘突然抖动或者在跑重查询，它自然会放慢下一次拉取的节奏，背压（Backpressure）是零代码自动成立的；如果系统原本就是为海量顺序读打造的（比如 Kafka 的零拷贝 `sendfile` 和页缓存），反向拉取几乎能把整套经过十几年打磨的高性能复制引擎原封不动地复用下来。

### 物种 5：`MongoDB`（C++ Replica Set PV1）——Oplog 链式拉取与无日志变配

MongoDB 早在 Raft 论文发表之前就已经在生产里跑着主从 Oplog 拉取复制（Protocol Version 0），但旧协议在网络分区和频繁切主下存在严重的回滚丢数据与双主风险。2016 年前后，MongoDB 团队引入了基于 Raft 改造的 Protocol Version 1（PV1），并在 USENIX NSDI 2021 [[14]](https://www.usenix.org/conference/nsdi21/presentation/zhou) 与 PVLDB 2019 [[15]](https://www.vldb.org/pvldb/vol12/p2071-schultz.pdf) 论文中公开了这套反向 Raft 的完整形式化分析。

MongoDB PV1 对标准 Raft 动了五处极其硬核的手术：

1. **一拆三的反向复制模型**：标准 Raft 的 `AppendEntries` 既运日志、又捎带 `leaderCommit`、还兼任心跳。MongoDB PV1 把它彻底拆成三条独立通道 [[14]](https://www.usenix.org/conference/nsdi21/presentation/zhou)：
   - `PullEntries`：Secondary 主动向同步源发起 tailable cursor 长轮询，拉取新产生的 `oplog` 条目；
   - `UpdatePosition`：Secondary 拉完并本地落盘后，通过该消息把自己的最新日志位点汇报给上游，一路汇聚回 Primary 用于推进 `commitPoint`（多数派提交位点）；
   - `Heartbeats`：独立的心跳协议，负责选主存活探测、传递当前 `Term` 与全局 `commitPoint`。
2. **链式同步（Chained Replication，`chainingAllowed`）**：这是 Push 派 Raft 做梦都很难优雅支持的特性。在跨机房三副本或五副本部署里，MongoDB 允许机房 B 里的 Secondary 2 直接去拉取同机房里 Secondary 1 的 Oplog，而不必所有从节点都跨专线挤爆机房 A 的 Primary 出口带宽。只要每跳节点都通过 `UpdatePosition` 把真实持久化的位点传回 Primary，多数派提交的安全性依然完全成立。
3. **推测执行与公共点回滚（Speculative Execution & Rollback）**：标准 Raft 要求日志必须先获得多数派提交，才能 Apply 到状态机。MongoDB 为了把文档写入吞吐拉到极致，允许 Primary 和 Secondary 在收到 Oplog 后先直接应用到 WiredTiger 存储引擎（即所谓推测执行），同时在内存里维护多数派快照位点 [[15]](https://www.vldb.org/pvldb/vol12/p2071-schultz.pdf)。这也解释了为什么 MongoDB 需要区分 `WriteConcern: {w: "majority"}`（等多数派落盘才回复客户端）和 `ReadConcern: "majority"` / `"linearizable"`（只读已达多数派快照的数据，防止读到未来可能回滚的脏写）。一旦旧 Primary 在分区期间写了一批未获多数派承认的推测数据，重新归队时它必须执行 Rollback-to-Common-Point：沿着 Oplog 倒推找到与新 Primary 的最近公共祖先，把多出来的本地文档变更逆向撤销。这一魔改的运维代价同样真实存在——被撤销的文档会被写入 `<dbpath>/rollback/<database>.<collection>/` 目录下的独立 BSON 文件，MongoDB 无法自动将其合并回主库，只能由管理员用 `bsondump` 逐条排查并结合业务语义决定是否手工补写；此外，回滚跨度受 `rollbackTimeLimitSecs`（默认 24 小时）限制，一旦超出上限自动回滚会直接中止，只能靠全量重建副本恢复 [[25]](https://www.mongodb.com/docs/manual/core/replica-set-rollbacks/)。
4. **优先级加权选主（Priority-Weighted Elections）**：MongoDB 生产集群经常有「主力高配机房」和「灾备低配机房」，不允许低配灾备节点因为运气好早 10 毫秒超时就抢走 Primary 宝座。PV1 给每个投票节点赋予 `priority` 权重：低优先级节点在发现更高优先级且日志足够新的节点存活时，会主动延迟发起选举，或者在临时上位后等待高优先级节点追平 Oplog 并在 `catchUpTimeoutMillis` 窗口内主动让贤（step down）。
5. **无日志动态成员变更（`MongoRaftReconfig`）** [[16]](https://arxiv.org/abs/2102.11960)：标准 Raft 把成员配置变更当成普通日志写进 Log 里，但在 MongoDB 的架构里，管理员经常需要在多数派尚在恢复或主从状态微妙时执行 `replSetReconfig`。MongoDB 团队设计并形式化验证了名为 `MongoRaftReconfig` 的无日志动态变配协议：将配置版本号 `(configVersion, configTerm)` 独立于数据 Oplog 之外持久化，通过严格的配置多数派交集条件与「任期内至少提交过当前任期日志」约束，确保不走 Oplog 也能无脑裂地安全切换集群成员。

### 物种 6：`Apache Kafka KRaft`（Java，KIP-500 / KIP-595）——用 `Fetch` 吞掉心跳与 ZooKeeper

在长达十年的时间里，Apache Kafka 的架构师们一直有个心病：Kafka 自己就是全世界最擅长存分布式复制日志的系统，却不得不每天伺候着外部的 Apache ZooKeeper 来存自己的 Topic、Partition 和 ISR 元数据。这种「双系统架构」带来了无穷无尽的运维分裂——ZooKeeper 里的元数据与活跃 Controller 内存状态经常脱节，单次 Controller 切换动辄需要从 ZooKeeper 重新加载几十万个分区的状态，耗时数十秒甚至数分钟，集群分区数上限被死死卡在二十万量级。

2019 年社区抛出 KIP-500 [[17]](https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum)，决心彻底把 ZooKeeper 请出门外，让 Kafka 自己长出一个内嵌的元数据共识层；2020 年 Jason Gustafson 紧接着写出 KIP-595 [[18]](https://cwiki.apache.org/confluence/display/KAFKA/KIP-595%3A+A+Raft+Protocol+for+the+Metadata+Quorum)，正式定义了 Kafka 专属的 Pull 式 Raft 协议——KRaft（并在 Kafka 4.0 中彻底移除了 ZooKeeper 支持）。

KRaft 的设计美感在于它几乎把「物尽其用」四个字刻进了骨子里：

- **元数据的本质就是一条单分区 Topic**：所有集群元数据变更（建 Topic、切分区 Leader、Broker 上下线）全部以事件记录的形式追加写入内部单分区主题 `__cluster_metadata` 中。几台专职 Controller 节点组成投票法定人数（Voter Quorum，典型 3 或 5 节点），而集群里成百上千台普通数据 Broker 则作为非投票观察者（Observer）订阅这条元数据流，在本地实时回放成内存元数据缓存。哪怕有 1,000 台 Broker 同时在线，投票 Quorum 依然只有 3 或 5 台，完全不拖慢提交速度 [[17]](https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum)。
- **`Fetch` 一箭三雕：拉数据 + 报进度 + 当心跳**：在 KIP-595 的 `KafkaRaftClient` 里，既没有 `AppendEntries`，也没有单独的稳态 `Heartbeat` RPC [[18]](https://cwiki.apache.org/confluence/display/KAFKA/KIP-595%3A+A+Raft+Protocol+for+the+Metadata+Quorum)。无论 Voter 还是 Observer，统统通过复用 Kafka 原生协议的 `Fetch` 请求去向当前 Leader 拉取日志段：
  - Follower 在 `Fetch(fetchOffset, lastFetchedEpoch)` 里报出自己要拉的偏移量，Leader 一看偏移量就知道它上一批已经安全落盘，顺手就能更新该 Follower 的复制进度并推进全局 High Watermark（HW，对应 Raft 的 `commitIndex`）；
  - 当没有新元数据写入时，`Fetch` 会利用 Kafka 经典的长轮询机制挂起等待直到超时或有新数据，这一来一回本身就完成了双向存活探测——Follower 只要在 `controller.quorum.fetch.timeout.ms`（默认 `2000` ms）内能持续拿到 Leader 的 `FetchResponse`，就不会触发选举超时；反之，Leader 只要在周期内持续收到多数派 Voter 发来的 `Fetch`，就知道自己仍握有合法多数派（天然自带 `CheckQuorum` 效果）；
  - 只有在新主刚当选或主动卸任的瞬间，Leader 才会主动推一次控制包：`BeginQuorumEpoch`（通知大家新纪元开始了，快朝我发 `Fetch`）和 `EndQuorumEpoch`（我要体面退位了，接班人请立刻上位），并写入一条 `LeaderChangeMessage` 日志记录。
- **Leader Epoch 截断替代逐条回溯**：标准 Raft 发生日志冲突时，Leader 需要不断往回试探 `nextIndex`。KRaft 直接沿用了 Kafka 成熟的 Leader Epoch 机制：Follower 发起 `Fetch` 时携带 `(fetchOffset, lastFetchedEpoch)`，如果 Leader 发现这个偏移和纪元与本地日志分叉，会在响应里直接返回 `DivergingEpoch(epoch, endOffset)`，告诉 Follower「你在那个纪元最多只能留到 `endOffset`，后面全砍掉」，一个 RTT 就能精确截断全部冲突日志，不需要像早期教科书 Raft 那样一步步往回挪。
- **从静态 Quorum 到 KIP-853 动态成员变更的补课**：早期按 KIP-595 落地的 KRaft 曾背负一笔沉重的运维欠债——Controller 投票列表（`controller.quorum.voters`）被写死在静态配置文件里，哪怕只是替换一台损坏的控制器机器，都必须滚动修改全集群配置并重启节点。为了补齐这道缺口，Kafka 社区专门设计了 KIP-853 [[26]](https://cwiki.apache.org/confluence/display/KAFKA/KIP-853%3A+KRaft+Controller+Membership+Changes)，在元数据日志里引入独立的 `VotersRecord` 与单节点步进变更（AddVoter / RemoveVoter），让控制器 Quorum 终于能在不中断集群服务的前提下在线扩缩容与换机，彻底走完去 ZooKeeper 的最后一公里。

把 MongoDB PV1 和 Kafka KRaft 放在一起看，一个深刻的系统定律浮出水面：协议在白板上怎么画箭头是次要的，真正决定 Push 还是 Pull 的，是你在跟什么历史资产和流量形态打交道。对于已经拥有成熟拉流协议、页缓存零拷贝、或存在海量只读订阅者（如数百台 Broker Observer）和慢速跨区从节点的系统，反向 Pull Raft 不是妥协，而是最省心、最贴合底层物理特性的最优解。

---

## 路线四：极致流水线与零 GC 替身（SOFAJRaft / braft 与 ClickHouse Keeper / NuRaft）

前六种实现大多诞生在 Go、Rust 或既有分布式数据库/消息队列内部。但在庞大的 Java 企业微服务生态与高频 C++ 基础设施世界里，工程师面临着两个极其现实的痛点：第一，Java 和 C++ 生态需要能直接嵌入高性能 RPC 框架、把单机吞吐压到极致的通用 Multi-Raft 库；第二，无数依赖 Apache ZooKeeper 的在线系统（尤其是 ClickHouse 集群）每天都在和 JVM Full GC 引起的会话超时、内存膨胀以及 `zxid` 溢出斗智斗勇。

![吞吐翻倍的三把斧：流水线、异步写/Apply 与 Parallel Commits](assets/07-raft-in-industry/fig-04.svg)

### 物种 7：`SOFAJRaft`（Java）与 `Baidu braft`（C++）——跨语言双胞胎的极致批处理流水线

在开源共识库谱系里，`baidu/braft` [[20]](https://github.com/baidu/braft) 和 `sofastack/sofa-jraft` [[19]](https://github.com/sofastack/sofa-jraft) 是一对罕见的「跨语言双胞胎」：`braft` 是基于 C++ 高性能框架 `apache/brpc` 与用户态协程 `bthread` 打造的重型武器，而 `SOFAJRaft` 则是将其设计理念逐模块移植到 Java 世界并深度打磨后的产物。它们共同的目标很纯粹：把一台机器的 CPU、网卡和 NVMe 磁盘同时喂饱，绝不让任何硬件在等待另一个硬件时闲着。

拆开 `SOFAJRaft` 的 `NodeImpl`（以及 `braft` 的对应组件），你能看到一条堪比现代汽车总装厂的四级流水线 [[19]](https://github.com/sofastack/sofa-jraft)：

1. **全链路 MPSC 无锁环形队列批处理**：传统多线程实现往往在锁竞争和逐条刷盘上白白浪费 70% 的 CPU。`SOFAJRaft` 在核心路径的四个关卡——客户端任务提交（`apply(task)`）、日志写入 `LogManager`、已提交日志派发给业务状态机（`FSMCaller`）、以及读请求聚合（`ReadOnlyService`）——全部部署了 LMAX Disruptor 多生产者单消费者（MPSC）环形缓冲区（默认容量 `disruptorBufferSize = 16384`），而 `braft` 则用 `bthread` 的无锁 `ExecutionQueue` 实现同等效果。当高并发写请求涌入时，消费者线程每次唤醒都会把环形队列里攒下的一整批事件一次性收割，打包成单次网络发送、单次合并 `fsync` 落盘，最后通过 `Iterator` 批量喂给用户状态机，既没有给单请求强加人为延迟，又在高负载下自动放大批量收益。
2. **`Replicator` / `ReplicatorGroup` 与 Replication Pipeline**：Leader 写本地日志与向 Follower 发网络包完全并发进行。在稳态复制阶段，每个 Follower 对应一个 `Replicator`，支持 Replication Pipeline 允许多个 `AppendEntries` 批次同时在途，而不必傻等上一批 RPC 返回再发下一批——在 `SOFAJRaft` 里这一选项（`replicatorPipeline`）默认开启，在途上限由 `maxReplicatorInflightMsgs`（默认 `256`）控制；在 `baidu/braft` 中则由标志位 `raft_max_parallel_append_entries_rpc_num`（默认 `1`，高吞吐场景需显式调大）控制并发度 [[20]](https://github.com/baidu/braft)。根据开源基准记录，仅开启流水线复制一项就能让吞吐提升约 30% [[19]](https://github.com/sofastack/sofa-jraft)。
3. **快照限流（`SnapshotThrottle`）与抗不对称分区**：工业界最惨痛的故障之一，是某台新扩容 Follower 一上线就拉取全量快照，直接把 Leader 的磁盘读带宽和万兆网卡打满，导致在线业务 P99 延迟雪崩。`braft` 与 `SOFAJRaft` 原生提供 `ThroughputSnapshotThrottle`，对快照生成和网络传输精确限速；同时完整补齐了 PreVote 与领导者租约校验，防止出现「节点 A 能发包给 B、B 收不到 C」这类不对称网络分区引发的反复无效选举。
4. **半确定性优先级选主与 `RheaKV`**：和 MongoDB 类似，它们也支持给节点配置选举优先级，通过动态衰减优先级门槛避免高优节点永远宕机导致选不出主的活锁问题；同时内置了 `ReadIndex` 与 Follower Read，并在 `SOFAJRaft` 上层直接打包了基于 Multi-Raft-Group 的嵌入式分布式 KV 组件 `RheaKV`，让 Java 业务团队不必自己从零拼装分片路由。

### 物种 8：`ClickHouse Keeper` 与 `eBay NuRaft`（C++）——零 GC 干掉 ZooKeeper 的轻骑兵

最后一个物种，专门解决一个让无数基础架构工程师头疼了十五年的老问题：如何体面地替换掉 Apache ZooKeeper？

ClickHouse 依赖协调服务来管理 `ReplicatedMergeTree` 副本日志和分布式 DDL。早年大家清一色外挂三节点 ZooKeeper，但在高吞吐写入场景下，Java 编写的 ZooKeeper 暴露出三个顽疾：内存占用居高不下且频繁触发 JVM GC 停顿（一次十几秒的 Stop-The-World 就足以让临时节点会话过期、触发雪崩重连）；事务 ID `zxid` 存在高位溢出重启魔咒；且必须额外维护一套独立的 Java 集群运维体系。

ClickHouse 团队没有去重写一整套 ZAB 协议，而是挑选了 eBay 开源的轻量级 C++ Raft 库 `eBay/NuRaft`（最初源自 Andy Chen 的极简项目 `cornerstone`，经 eBay 工程团队加固为生产级复制库）[[21]](https://github.com/eBay/NuRaft)，在其上打造了与 ZooKeeper 客户端协议 100% 兼容的 `ClickHouse Keeper` [[22]](https://clickhouse.com/docs/guides/oss/deployment-and-scaling/keeper)。

`ClickHouse Keeper` + `NuRaft` 的魔改打法非常精准，每一刀都切在 ZooKeeper 的痛处上：

- **全内存状态机 + 压缩异步快照**：ZooKeeper 节点树结构原本就要求放进内存。改用 C++ 实现后（`KeeperStorage`），不仅没有 JVM 对象头膨胀和 GC 停顿，相同数据量下内存占用往往只有 ZooKeeper 的几分之一；快照由 `KeeperSnapshotManager` 配合 NuRaft 的异步快照接口在后台压缩生成，不阻塞前台在线写请求，故障恢复速度成倍提升，也彻底告别了 `zxid` 溢出 [[22]](https://clickhouse.com/docs/guides/oss/deployment-and-scaling/keeper)。
- **兼容协议与双部署形态**：它完整复刻了 ZooKeeper 的客户端二进制协议、数据树模型、ACL（`world` / `auth` / `digest`）以及运维最爱的四字命令（`mntr` / `stat` / `srvr` / `cons`），既可以独立起三节点进程，也可以直接内嵌进 `clickhouse-server` 里跑，极大降低了中小集群的部署负担。
- **语义对齐与 Streaming Mode 演进**：默认情况下，ClickHouse Keeper 为了贴合 ZooKeeper 的低延迟习惯，提供「线性一致写 + 允许非线性一致读」（同时支持按需开启 Raft 强一致线性读 `quorum_reads`）。早期 `NuRaft` 采用较保守的逐包复制模型，随着高并发场景增多，上游 `eBay/NuRaft` v3.0.0 推出了 Streaming Mode，允许在途并发多批 `AppendEntries` RPC，ClickHouse 随之合入并默认启用 `nuraft_streaming_mode = true`，将高延迟网络下的写吞吐推高了数倍。

不过，讲到 `NuRaft` 时有一个极具教学价值的真实反例必须如实记录。`【开源缺陷】` 在 ClickHouse 社区公开追踪的 Issue `#134150` 中 [[23]](https://github.com/ClickHouse/ClickHouse/issues/134150)，研究者发现在 `contrib/NuRaft` 的提交逻辑中同时存在两处违背 Raft 论文 §5.4.2（即我们在 [DIST-06](./06-raft-design.md) 剖析过的 Figure 8 幽灵覆盖规则）的隐患：其一，`get_expected_committed_log_idx` 直接对各投票节点的 `peer::matched_idx_` 取多数派中位数就触发提交，缺少 `term_at(committed_index) == current_term` 的当前任期约束；其二，跨任期切换时未能正确重置对端节点的 `peer::matched_idx_`。两处缺陷叠加，在 ClickHouse Keeper 默认 `max_append_size = 100` 下甚至可能让 5 节点集群中仅复制到 2 个节点的旧任期条目被提前提交，随后在切主时发生已提交条目回滚与状态机分叉。

这件事给所有迷信「C++ 成熟库肯定没 Bug」的工程师敲了一记极其清醒的警钟：哪怕是一个已经在无数生产集群稳定运行多年的明星 Raft 库，只要有一行状态重置漏掉了论文里的隐含不变量，在极端网络调度下依然会踩进 Figure 8 的陷阱。魔改优化可以百花齐放，但形式化验证与确定性故障注入（见 [DIST-18](./18-verification-testing.md)）永远不能省。

### 延伸分叉：Thread-per-Core 与 Async-First 新物种（Redpanda 与 OpenRaft）

上述八大家族覆盖了云原生控制面、分布式存储、文档库与消息流的主干，但如果把视线拉到近几年的新一代共识工程实践，还有两个极具启发性的分叉值得放在视野里对照：

- **Redpanda（C++ Seastar Thread-per-Core Raft）** [[27]](https://docs.redpanda.com/streaming/current/get-started/architecture/)：同样做 Kafka 协议兼容的流式日志，Kafka KRaft 只用一条 Raft 组管元数据、数据分区继续走 ISR 复制，而 Redpanda 干脆让**每一个 Topic Partition 本身就是一个独立 Raft 组**。为了扛住数万分区的并发复制且彻底绕开 JVM GC 与 OS Page Cache 抖动，Redpanda 建立在 C++ Seastar 的 share-nothing thread-per-core 框架之上——每个 CPU 核心独占固定线程、本地内存和分区 Raft 状态机，跨核不抢锁，磁盘 I/O 直接走 DMA 与异步调度，走出了一条把 Raft 与硬件微架构深度绑定的硬核路线。
- **`databendlabs/openraft`（Rust Async-First Raft）** [[28]](https://github.com/databendlabs/openraft)：在 Rust 生态里，`tikv/raft-rs` 沿袭了 `etcd/raft` 的纯同步零 I/O 驱动哲学，调用方必须自己手写事件循环、批落盘与网络调度；而支撑 Databend 元数据服务的 `openraft` 则走向了另一端——原生基于 Rust `async/await` 与可插拔异步运行时，把网络与存储抽象为异步 Trait，开箱即内置 Joint Consensus 联合共识成员变更、内置基于 `turmoil` 的确定性仿真模糊测试以及持续集成的 Jepsen 混沌测试，大幅降低了新团队构建强一致存储服务的起步门槛。

---

## 工业实现差异总览

把八种工业 Raft 全部拆解完毕后，我们既需要一张高密度的手绘对照卡片看清全貌，也需要一张结构化源码对照表方便随时翻查。

![八种工业 Raft 实现五维硬核对照：同一张协议蓝图如何长出八种骨架](assets/07-raft-in-industry/fig-02.svg)

下表从七个硬核维度，对八套主流工业实现做了全景收束：

| 系统与语言 | 复制流向与传输 | 并发与 I/O 模型 | 读路径与租约机制 | 多组与心跳治理 | 成员变更与高可用魔改 | 典型落地场景 |
|---|---|---|---|---|---|---|
| `etcd/raft` (Go) [[2]](https://github.com/etcd-io/raft) [[3]](https://github.com/etcd-io/etcd) | Leader Push；调用方自供网络层与序列化 | 核心零 I/O 纯状态机，靠 `Ready`/`Advance` 驱动，支持本地 WAL 与网络并发 | 批量 `ReadIndex` 心跳确认；可选 `LeaseRead` | 原生聚焦单组控制面；外层可封装 Multi-Raft | `PreVote`、`CheckQuorum`、`Learner`、乐观 `Inflights` 流控 | Kubernetes 元数据、服务发现、自研共识内核基座 |
| `TiKV / raft-rs` (Rust) [[4]](https://github.com/tikv/raft-rs) [[6]](https://tikv.org/deep-dive/scalability/multi-raft/) | Leader Push；多 Region 复用节点间 gRPC 长连接批发送 | `Raftstore` 多线程 BatchSystem；`StoreWriter` 异步写盘 + 独立 `ApplyFsm` 池 | `LeaseRead` + `ReadIndex` + 线性一致 Follower Read | `Hibernated Regions` 休眠冷分片停发 Tick，默认开启 | `RegionEpoch` 防 Split/Merge 错写、`Witness` 仅投票副本 | PB 级分布式事务 KV、TiDB 底层存储引擎 |
| `CockroachDB` (Go) [[8]](https://www.cockroachlabs.com/blog/scaling-raft/) [[9]](https://www.cockroachlabs.com/docs/stable/architecture/replication-layer) | Leader Push；按物理节点对聚合消息批量传输 | 魔改 `etcd/raft`；Per-Range 多组调度 + Liveness Fabric 探活 | **Leaseholder 与 Raft Leader 解耦**（稳态趋同）；`Closed Timestamps` 支撑 Follower Read | **节点级合并心跳**（Coalesced Heartbeats）+ `Quiescence` 静默 | `Parallel Commits`（`STAGING` 一轮提交）、Leader Leases、Joint Consensus | 全球多活分布式关系型数据库（NewSQL） |
| `HashiCorp Raft` (Go) [[12]](https://github.com/hashicorp/raft) [[13]](https://github.com/hashicorp/raft-autopilot) | Leader Push；`AppendPipeline` 稳态长连接流式并发 | 内置 `Transport` + `LogStore`（BoltDB / `raft-wal`）+ `SnapshotStore` | `VerifyLeader`、`Barrier` 强一致读；默认支持 Stale 读 | 专注单组高可用控制面，不做海量分片 | `Autopilot` 健康检查、Non-Voter 预热、死节点清理、冗余区、优雅移主 | Consul、Nomad、Vault 等云原生控制面集群 |
| `MongoDB PV1` (C++) [[14]](https://www.usenix.org/conference/nsdi21/presentation/zhou) [[15]](https://www.vldb.org/pvldb/vol12/p2071-schultz.pdf) | **反向 Pull**；Secondary 拉取 Oplog，支持多跳链式拉取 | 拆分 `PullEntries`、`UpdatePosition`、`Heartbeats`；推测执行先落 WiredTiger | 可调 `WriteConcern` / `ReadConcern`（`majority` / `linearizable`） | 单副本集高吞吐；分片集群顶层由路由协调多副本集 | 优先级加权选主、公共点回滚、`MongoRaftReconfig` 无日志动态变配 | 通用文档数据库、跨地域高吞吐副本集 |
| `Apache Kafka KRaft` (Java) [[17]](https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum) [[18]](https://cwiki.apache.org/confluence/display/KAFKA/KIP-595%3A+A+Raft+Protocol+for+the+Metadata+Quorum) | **反向 Pull**；复用原生零拷贝 `Fetch` 拉取 `__cluster_metadata` | 单分区元数据日志 + 事件循环 `KafkaRaftClient`；Broker 作 Observer 拉流 | `High Watermark` 提交位点 + `Leader Epoch` 一轮精确截断 | **`Fetch` 兼任心跳与进度确认**；海量 Broker 不入投票组 | `BeginQuorumEpoch`/`EndQuorumEpoch` 快速切主、KIP-853 动态控制器变更 | 百万分区级流式消息中间件无 ZK 控制面 |
| `SOFAJRaft` / `braft` (Java / C++) [[19]](https://github.com/sofastack/sofa-jraft) [[20]](https://github.com/baidu/braft) | Leader Push；`ReplicatorGroup` 并发 Pipeline 复制 | LMAX Disruptor / `bthread` 无锁队列全链路批处理与合并 `fsync` | `ReadIndex` + Follower Read，读请求跳过日志落盘 | 原生 `MULTI-RAFT-GROUP`；`SnapshotThrottle` 限速保护在线流量 | 半确定性优先级选主、不对称分区防护、`RheaKV` 嵌入式存储 | 高并发 Java/C++ 企业 RPC 中间件与自研分布式存储 |
| `ClickHouse Keeper` / `NuRaft` (C++) [[21]](https://github.com/eBay/NuRaft) [[22]](https://clickhouse.com/docs/guides/oss/deployment-and-scaling/keeper) | Leader Push；NuRaft v3.0.0 引入 `Streaming Mode` 多在途复制 | C++ 全内存状态机 + 异步压缩快照，彻底消除 JVM GC 停顿 | 默认对齐 ZK 语义（线性写+可选线性读） | 单组高 IOPS 元数据，极低内存与依赖开销 | 完整兼容 ZK 客户端协议/ACL/四字命令、支持嵌入服务端运行 | 替换 ZooKeeper 支撑 ClickHouse 复制与分布式 DDL |

透过这张大表，你会发现所有看似纷繁复杂的工业变种，其实只由四根正交工程轴张成：

1. **边界轴（Pure Kernel vs Batteries-Included）**：要不要把网络、磁盘和线程调度放进共识库？越底层的分布式数据库越偏向 `etcd/raft` 和 `raft-rs` 这种零 I/O 微内核；越上层的控制面应用越喜欢 `HashiCorp Raft` 和 `SOFAJRaft` 这种全套工具箱。
2. **流向轴（Push vs Pull）**：谁握着流量控制的水龙头？追求最低单次写入延迟且节点对等的选 Push；已有零拷贝日志拉流引擎、存在海量非投票观察者或需要链式跨机房同步的选 Pull。
3. **规模轴（Single-Group vs Multi-Raft）**：数据量超过单机几十 GB 就必须走 Multi-Raft，而一旦踏进 Multi-Raft，休眠（Hibernate/Quiesce）、节点级合并心跳（Coalesced Heartbeats）与异步落盘/Apply 就是强制绑定的生存三件套，缺一不可。
4. **语义轴（Strict Linearizable vs Tunable / ZooKeeper-Compat）**：强一致读要不要每次走共识？能接受时钟边界就用 `LeaseRead` 或 `Leader Leases`；不想赌物理时钟就用批量 `ReadIndex`；愿意用几秒陈旧度换本地零跨洋读，就用 `Closed Timestamps`；想用推测执行换文档写吞吐，就必须准备好 `Rollback-to-Common-Point` 的兜底逻辑。

---

## 可运行仿真：量化十万 Region 的心跳风暴、休眠与合并收益

口说无凭，定量算清才见真章。前面我们反复强调「裸跑十万组 Multi-Raft 会被心跳风暴淹死」，到底淹到什么程度？TiKV 的冷分片休眠和 CockroachDB 的节点级合并心跳，各自又能把流量砍掉几个数量级？

本书配套的仿真脚本 `tools/sim.py` 内置了 `multi_raft` 场景，直接在仓库根目录执行即可复现这组核心对比数据：

```bash
python3 tools/sim.py multi_raft
```

真实运行输出如下（100% 确定性输出）：

```json
{
  "regions": 100000,
  "heartbeat_interval_ms": 100,
  "naive_multi_raft_msgs_per_sec": 2000000,
  "naive_bandwidth_mb_per_sec": 256.0,
  "hibernated_5pct_msgs_per_sec": 100000,
  "hibernated_reduction_pct": 95.0,
  "node_coalesced_msgs_per_sec": 99000,
  "node_coalesced_1000_nodes_msgs_per_sec": 9990000,
  "combined_5pct_coalesced_100_nodes_msgs_per_sec": 62950,
  "combined_5pct_coalesced_1000_nodes_msgs_per_sec": 99501
}
```

让我们把这组 JSON 背后的算术展开，每一项都值得架构评审时直接写在白板上：

### 1. 裸跑标准 Multi-Raft 的心跳公式

设集群共有 $`R = 100{,}000`$ 个三副本分片（每组 1 个 Leader、2 个 Follower），心跳间隔 $`\Delta t = 100\text{ ms}`$（即心跳频率 $`f = 10\text{ Hz}`$），单条心跳 RPC 含协议头与元数据约 $`B = 128\text{ B}`$。在不做任何优化的朴素实现里，集群每秒仅空心跳消息数和带宽消耗为：

$$M_{\text{naive}} = R \times (k - 1) \times f = 100{,}000 \times (3 - 1) \times 10 = 2{,}000{,}000\text{ msg/s}$$

$$BW_{\text{naive}} = M_{\text{naive}} \times B = 2{,}000{,}000 \times 128\text{ B} = 256.0\text{ MB/s}$$

注意，这 `256.0 MB/s` 还是按最乐观的 128 字节裸载荷算的——还没算上 TCP/IP 协议栈包头、TLS 加密开销、每秒 200 万次 `epoll` 系统调用、以及对应 200 万条 `HeartbeatResponse` 回包。集群里一笔业务读写还没进来，光是一百台机器互相拍肩膀问「你睡了吗」，就已经吃掉了相当可观的 CPU 核数与网卡 PPS 预算。

### 2. TiKV 路线：冷分片休眠（Hibernated Regions）

按照真实在线业务的典型冷热分布，假设只有 $`\alpha = 5\%`$ 的分片（$`R_{\text{active}} = 5{,}000`$）处于持续读写活跃态，其余 $`95.0\%`$ 的历史分片进入休眠停发 Tick。此时集群每秒心跳消息数骤降为：

$$M_{\text{hibernate}} = \alpha \cdot M_{\text{naive}} = 0.05 \times 2{,}000{,}000 = 100{,}000\text{ msg/s}$$

消息量直接砍掉 95.0%，更关键的是，它把网络与 CPU 开销从「与总存储容量 $`R`$ 成正比」彻底改写成了「与实时活跃流量成正比」。但注意它的软肋：如果业务突然发起一次全表大扫描（比如凌晨批量离线导出扫过全部十万个 Region），所有休眠分片会在几秒钟内集体惊醒，心跳曲线会瞬间弹回 `2,000,000 msg/s` 的高位。

### 3. CockroachDB 路线与双开组合拳：节点级合并心跳（Coalesced Heartbeats）

如果把十万个分片部署在 $`N`$ 台物理机上，按有序物理节点对 $`(i, j)`$ 合并心跳——每对物理节点每个心跳周期只发 1 个打包后的心跳消息，全活跃时的每秒包数变为：

$$M_{\text{coalesced}}(N) = N \times (N - 1) \times f$$

当 $`N = 100`$ 时，$`M_{\text{coalesced}}(100) = 99{,}000\text{ msg/s}`$，哪怕十万分片被全表扫描同时惊醒，网络包数依然死锁在十万以内；可一旦集群扩大到 $`N = 1{,}000`$ 台物理机，$`O(N^2)`$ 反噬立刻显现，全节点合并心跳会暴涨到 `9,990,000 msg/s`，反而比裸跑标准 Multi-Raft 还高出近 5 倍。

而当「冷分片休眠（5% 活跃）」与「节点级合并心跳」双管齐下时，每个活跃分片均匀命中任意有向节点对的概率为 $`p = \frac{k - 1}{N(N - 1)}`$，因此每秒非空心跳包的精确期望为：

$$M_{\text{combined}}(N) = N(N - 1)\left[1 - \left(1 - \frac{k - 1}{N(N - 1)}\right)^{R_{\text{active}}}\right] \times f$$

把四种策略放进同一张对照表，渐近曲线高下立判：

| 心跳治理策略（$`R = 100{,}000, k = 3, f = 10\text{ Hz}`$） | $`N = 100`$ 节点（msg/s） | $`N = 1{,}000`$ 节点（msg/s） | 扩展瓶颈与失效场景 |
|---|---|---|---|
| 裸跑标准 Multi-Raft | `2,000,000` | `2,000,000` | 与总分片数 $`R`$ 线性增长，空集群即打满 PPS |
| 仅冷分片休眠（5% 活跃） | `100,000` | `100,000` | 怕全表扫描一次性惊醒全部冷分片 |
| 仅节点级合并心跳 | `99,000` | `9,990,000` | 受 $`O(N^2)`$ 支配，千节点集群直接爆炸 |
| **休眠（5% 活跃）+ 节点级合并双开** | **`62,950`** | **`99,501`** | 兼顾日常最低开销与局部热点合并，仅在「千节点 + 全量扫描」极端态退化 |

这也完美解释了为什么现代工业 Multi-Raft 最终走向了殊途同归：CockroachDB 在合并心跳之外叠加了 `Quiescence` 静默和去中心化 Liveness Fabric，TiKV 在休眠分片之外也用连接复用批发送和分片大小调优（如自 v8.4.0 起将单 Region 默认容量从 `96 MiB` 上调至 `256 MiB` 以减少总 Region 数 $`R`$）双管齐下。两条曲线交汇的地方，才是十万分片集群既抗全表扫描又省日常 CPU 的甜点区。

---

## 选型与架构取舍

看懂了八种工业魔改，落到自己的架构评审会上该怎么拍板？下面这棵四步决策树把绝大多数真实工程场景收敛到了具体路线。

![工业 Raft 选型决策树：四问锁定你该抄谁的作业](assets/07-raft-in-industry/fig-07.svg)

按四个递进问题逐一排查，几乎不会选错大方向：

1. **第一问：总数据规模和写入吞吐，单 Raft 组能不能装下？**
   经验红线很明确：元数据、配置中心、分布式锁、服务注册表这类总容量在几百 MB 到几十 GB、单主写入几万 QPS 以内的控制面，死守单组 Raft。千万不要因为 Multi-Raft 听起来高级就给一个 2 GB 的配置中心强行拆分片——跨分片事务、路由缓存失效、Split/Merge 调度带来的复杂度会让你多养一个十人存储团队。只有当容量迈向 TB 级、或写入 QPS 突破单机 NVMe 上限时，才考虑踏进 Multi-Raft。
2. **第二问：单组场景里，你是在写控制面框架，还是替换 ZooKeeper？**
   - Go 生态自建高可用控制面：想要完全掌控存储引擎与确定性测试，或者后续有演化为 Multi-Raft 的可能，选 `etcd/raft` [[2]](https://github.com/etcd-io/raft)；想两周内上线且顺手拿走健康巡检、Non-Voter 预热和冗余区自动运维，选 `HashiCorp Raft` + `Autopilot` [[12]](https://github.com/hashicorp/raft) [[13]](https://github.com/hashicorp/raft-autopilot)。
   - C++ / Java 高吞吐 RPC 服务：Java 团队首选 `SOFAJRaft` [[19]](https://github.com/sofastack/sofa-jraft)，C++ 团队若已在用 `brpc` 首选 `baidu/braft` [[20]](https://github.com/baidu/braft)，想要极小依赖的嵌入式 C++ 共识库选 `eBay/NuRaft` [[21]](https://github.com/eBay/NuRaft)。
   - 现有架构苦 ZooKeeper 的 JVM GC 和内存占用久矣：直接考察 `ClickHouse Keeper` 这类 C++ 协议兼容替身 [[22]](https://clickhouse.com/docs/guides/oss/deployment-and-scaling/keeper)，不必为了换底座去重写全套业务客户端。
3. **第三问：超大规模场景里，你的数据是随机点查/事务，还是顺序事件流/文档副本？**
   - 强一致分布式 KV 与分布式 SQL：直接复用成熟成品（TiKV / CockroachDB），或在其开源架构范式上组装 Multi-Raft，务必把「异步落盘 + 异步 Apply + 休眠/合并心跳 + 分片 Epoch」作为第一版就落地的刚需，不要幻想先上线裸版以后再优化。
   - 高吞吐流式日志、海量只读 Observer 订阅或需要跨机房多跳链式复制：认真评估反向 Pull Raft（参考 Kafka KRaft 与 MongoDB PV1）。把背压还给下游、让 `Fetch` 兼任心跳，往往比在 Push 框架上打十层流控补丁干净得多。
4. **第四问：跨地域写入的 1 RTT 你扛得住吗？**
   请注意，本章讨论的全部八种工业 Raft——无论怎么魔改——依然没有突破标准多数派交集的数学下限：写入至少需要跨越多数派节点完成 1 轮网络往返。如果你的集群横跨欧亚美三大洲，连 1 轮跨洋 RTT 都无法接受，或者想进一步压缩多数派规模与存算耦合成本，那就需要跳出经典 Raft 框框，进入下一章 [DIST-08](./08-flexible-quorum-shared-log.md) 探讨的 Flexible Paxos 松弛法定人数、Witness 进阶组合与云原生共享日志（Shared Log）架构。

最后留三条用无数线上事故换来的选型红线（Anti-Patterns）：

- **反模式一：把几百 GB 业务热表硬塞进 etcd 或单个 Raft 组**。etcd 官方长期建议默认存储配额控制在几 GB 级别（最大通常不超过 8 GB）；塞成巨无霸单组后，一次压缩（Compaction）或快照传输就能把集群拖入不可用。
- **反模式二：照着教科书抄完单组 Raft，套个 `for` 循环跑一万个分片就敢上线**。没有批处理 `WriteBatch`、没有休眠和合并心跳，磁盘 `fsync` 队列和空心跳包会在第一周就把机器打穿。
- **反模式三：团队不到五个人却决定「为了彻底掌握核心技术，从零手写一个全新 Raft」**。哪怕是打磨多年的开源 C++ 明星库也会冒出类似 `matched_idx_` 未重置的 Figure 8 幽灵缺陷 [[23]](https://github.com/ClickHouse/ClickHouse/issues/134150)。如果你没有配套投入 TLA+ 规约检查、确定性仿真器与 Jepsen 故障注入（见 [DIST-18](./18-verification-testing.md)），直接站在 `etcd/raft`、`raft-rs`、`braft`/`SOFAJRaft` 或成品数据库的肩膀上，永远是最划算的工程决策。

读完本章的八种魔改，你再回头翻 [DIST-06](./06-raft-design.md) 里的 Raft 教科书图解，就会有一种豁然开朗的通透感：论文给出的是不可逾越的安全红线（Safety），而工业界全部的创造力，都是在严守这条红线的前提下，拼尽全力把 I/O、时钟、租约（见 [DIST-14](./14-locks-leases-fencing.md)）和网络拓扑的每一分性能压榨干净。下一章 [DIST-08](./08-flexible-quorum-shared-log.md)，我们将进一步松开「读写都必须过半数」这根紧箍咒，看看 Flexible Quorum 与存算分离的云原生共享日志如何重新定义共识边界。

---

## 参考文献

[1] Diego Ongaro, John Ousterhout, In Search of an Understandable Consensus Algorithm (Extended Version) [https://raft.github.io/raft.pdf](https://raft.github.io/raft.pdf)

[2] etcd Authors, etcd-io/raft: Go Raft Consensus Library [https://github.com/etcd-io/raft](https://github.com/etcd-io/raft)

[3] etcd Authors, etcd-io/etcd: Distributed reliable key-value store [https://github.com/etcd-io/etcd](https://github.com/etcd-io/etcd)

[4] TiKV Authors, tikv/raft-rs: Raft distributed consensus algorithm implemented in Rust [https://github.com/tikv/raft-rs](https://github.com/tikv/raft-rs)

[5] TiKV Authors, tikv/tikv: Distributed transactional key-value database [https://github.com/tikv/tikv](https://github.com/tikv/tikv)

[6] TiKV Documentation, Scalability: Multi-Raft [https://tikv.org/deep-dive/scalability/multi-raft/](https://tikv.org/deep-dive/scalability/multi-raft/)

[7] PingCAP Documentation, TiKV Configuration File [https://docs.pingcap.com/tidb/stable/tikv-configuration-file](https://docs.pingcap.com/tidb/stable/tikv-configuration-file)

[8] Ben Darnell (Cockroach Labs), Scaling Raft [https://www.cockroachlabs.com/blog/scaling-raft/](https://www.cockroachlabs.com/blog/scaling-raft/)

[9] CockroachDB Documentation, Architecture: Replication Layer [https://www.cockroachlabs.com/docs/stable/architecture/replication-layer](https://www.cockroachlabs.com/docs/stable/architecture/replication-layer)

[10] Cockroach Labs, Parallel Commits: An atomic commit protocol for globally distributed transactions [https://www.cockroachlabs.com/blog/parallel-commits/](https://www.cockroachlabs.com/blog/parallel-commits/)

[11] CockroachDB Documentation, Architecture: Transaction Layer [https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer)

[12] HashiCorp, hashicorp/raft: Golang implementation of the Raft consensus protocol [https://github.com/hashicorp/raft](https://github.com/hashicorp/raft)

[13] HashiCorp, hashicorp/raft-autopilot: Server health, redundancy zones, and non-voter staging [https://github.com/hashicorp/raft-autopilot](https://github.com/hashicorp/raft-autopilot)

[14] Siyuan Zhou, Shuai Mu, Fault-Tolerant Replication with Pull-Based Consensus in MongoDB (USENIX NSDI 2021) [https://www.usenix.org/conference/nsdi21/presentation/zhou](https://www.usenix.org/conference/nsdi21/presentation/zhou)

[15] William Schultz, Tess Avitabile, Alyson Cabral, Tunable Consistency in MongoDB (PVLDB 2019) [https://www.vldb.org/pvldb/vol12/p2071-schultz.pdf](https://www.vldb.org/pvldb/vol12/p2071-schultz.pdf)

[16] William Schultz, Siyuan Zhou, Ian Dardik, Stavros Tripakis, Design and Analysis of a Logless Dynamic Reconfiguration Protocol [https://arxiv.org/abs/2102.11960](https://arxiv.org/abs/2102.11960)

[17] Apache Kafka, KIP-500: Replace ZooKeeper with a Self-Managed Metadata Quorum [https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum](https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum)

[18] Jason Gustafson (Apache Kafka), KIP-595: A Raft Protocol for the Metadata Quorum [https://cwiki.apache.org/confluence/display/KAFKA/KIP-595%3A+A+Raft+Protocol+for+the+Metadata+Quorum](https://cwiki.apache.org/confluence/display/KAFKA/KIP-595%3A+A+Raft+Protocol+for+the+Metadata+Quorum)

[19] SOFAStack, sofastack/sofa-jraft: Production-grade Java implementation of Raft [https://github.com/sofastack/sofa-jraft](https://github.com/sofastack/sofa-jraft)

[20] Baidu / bRPC Community, baidu/braft: Industrial-grade C++ implementation of Raft based on brpc [https://github.com/baidu/braft](https://github.com/baidu/braft)

[21] eBay, eBay/NuRaft: C++ implementation of Raft core logic [https://github.com/eBay/NuRaft](https://github.com/eBay/NuRaft)

[22] ClickHouse Documentation, ClickHouse Keeper: C++ Drop-in Replacement for ZooKeeper [https://clickhouse.com/docs/guides/oss/deployment-and-scaling/keeper](https://clickhouse.com/docs/guides/oss/deployment-and-scaling/keeper)

[23] ClickHouse GitHub Issue #134150, Raft commitment safety and stale peer::matched_idx_ across terms in NuRaft [https://github.com/ClickHouse/ClickHouse/issues/134150](https://github.com/ClickHouse/ClickHouse/issues/134150)

[24] PingCAP Documentation, Partitioned Raft KV (`storage.engine = "partitioned-raft-kv"`) [https://docs.pingcap.com/tidb/stable/partitioned-raft-kv/](https://docs.pingcap.com/tidb/stable/partitioned-raft-kv/)

[25] MongoDB Documentation, Rollbacks During Replica Set Failover [https://www.mongodb.com/docs/manual/core/replica-set-rollbacks/](https://www.mongodb.com/docs/manual/core/replica-set-rollbacks/)

[26] José Armando García Sancio (Apache Kafka), KIP-853: KRaft Controller Membership Changes [https://cwiki.apache.org/confluence/display/KAFKA/KIP-853%3A+KRaft+Controller+Membership+Changes](https://cwiki.apache.org/confluence/display/KAFKA/KIP-853%3A+KRaft+Controller+Membership+Changes)

[27] Redpanda Documentation, How Redpanda Works (Seastar Thread-per-Core & Per-Partition Raft) [https://docs.redpanda.com/streaming/current/get-started/architecture/](https://docs.redpanda.com/streaming/current/get-started/architecture/)

[28] Databend Labs, databendlabs/openraft: Async-first Raft in Rust [https://github.com/databendlabs/openraft](https://github.com/databendlabs/openraft)

---

[上一章：DIST-06 Raft 的可理解性革命](./06-raft-design.md) · [目录](./README.md) · [下一章：DIST-08 松弛法定人数与存算分离](./08-flexible-quorum-shared-log.md)
