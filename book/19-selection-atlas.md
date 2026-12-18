# DIST-19｜索引｜分布式算法全景速查：演进谱系、企业魔改总表与选型决策树

> 面对真实架构评审与系统选型，最难的从来在于把业务约束精准映射到正确的算法家族、避开前人撞烂的理论反例，并看清每个开源底座到底改了教科书的哪一行。本篇是全书的总索引与实战速查图谱，集中收纳 1978–2026 编年谱系、八大工程场景选型决策树、二十二套工业系统的算法基因总表、十二个高发面试与评审反例，以及全部十八个可运行 Python 仿真清单。

## 核心结论

- **分布式算法的演进是一条严格的因果链**：从 1978 年逻辑时钟告别全局墙钟，到 1985 年 FLP 划定异步禁区，再到 Paxos/Raft 用多数派夺回强一致、Dynamo/CRDT 用弱语义换取永远可写、TrueTime/HLC 让物理时钟重返数据库核心、HotStuff 与确定性仿真重塑零信任与验证闭环，每一代协议都只是上一代在真实网络、硬件与规模约束下撞墙后的工程解法。
- **选型的第一刀切在「信任边界 × 一致性级别 × 规模形态」**：MB–GB 控制面优先单组 Raft/ZAB，TB–PB 强一致业务转进 Multi-Raft 与跨片事务，无状态缓存路由用一致性哈希或 Jump Hash，离线协同用 CRDT，万级节点探测用 SWIM/Phi Accrual，跨组织对抗记账才动用 $`3f+1`$ 拜占庭共识。
- **同一篇论文落进不同源码库必然长出不同物种**：etcd、TiKV、CockroachDB、MongoDB 与 Kafka KRaft 共享 Raft 血缘，却因为单组与十万组、推模型与拉模型、租约解耦与硬件时钟，分叉成截然不同的状态机；选型只看论文名不看魔改点，上线必踩坑。
- **理论边界决定不可逾越的物理标价**：崩溃容错守 $`N \ge 2f+1`$ 且 $`Q_1 + Q_2 > N`$，拜占庭容错守 $`N \ge 3f+1`$ 且法定人数 $`2f+1`$，外部一致在时钟误差 $`\varepsilon`$ 下逃不开 $`2\varepsilon`$ 等待或读不确定重启；宣称「跨洲强一致零延迟且分区不停写」的方案，都只是把风险藏进了尚未触发的故障路径。
- **协议魔改上线前必须过完「验钞三步曲」**：TLA+ 查协议设计，确定性仿真测试（DST）查代码实现，Jepsen 黑盒混沌查真实 OS、文件系统与时钟部署；三层各自覆盖不同盲区，彼此不可替代。

---

## 一、1978–2026 分布式算法编年谱系与因果主线

把近五十年的分布式论文摊在同一张桌子上，表面看名词繁杂；一旦按「旧世界死胡同 → 新破局机制 → 随之长出的新代价」的因果链串起来，整部历史其实只走过了六个紧凑的演进阶段。

![1978–2026 分布式算法五十年演进全景谱系：六代撞墙与破局](assets/19-selection-atlas/fig-01.svg)

这张全景图背后贯穿四条长期暗线：

1. **物理时钟的螺旋回归**：1978 年 Lamport 指出物理墙钟漂移不可靠，改用纯逻辑计数器建立 Happens-Before 偏序 [[1]](https://lamport.azurewebsites.net/pubs/time-clocks.pdf)；三十四年后，Spanner 搬出 GPS 与原子钟把误差锁进区间 TrueTime [[20]](https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf)，2014 年 HLC 又用软件把逻辑位焊回 NTP 墙钟 [[21]](https://cse.buffalo.edu/tech-reports/2014-04.pdf)，物理时钟最终重返分布式数据库核心原语。
2. **从纸上安全到工业大分化**：Paxos 奠定了交集多数派的安全基石 [[7]](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)，但工程留白逼出了 VR [[8]](https://doi.org/10.1145/62546.62549)、ZAB [[9]](https://doi.org/10.1109/DSN.2011.5958223) 与 Raft [[11]](https://raft.github.io/raft.pdf)。Raft 进厂后，单组吞吐封顶又立刻催生出 Multi-Raft、反向拉取（MongoDB / KRaft）[[12]](https://www.usenix.org/conference/nsdi21/presentation/zhou) 与存算分离共享日志（Flexible Paxos / Aurora）[[13]](https://doi.org/10.4230/LIPIcs.OPODIS.2016.25) [[14]](https://doi.org/10.1145/3035918.3056101)。
3. **共识与无共识的长期拔河**：强一致阵营持续压缩跨洲 RTT（EPaxos、Parallel Commits）[[10]](https://doi.org/10.1145/2517349.2517350)，弱一致阵营持续把冲突合并推进到半格自动收敛（Dynamo → CRDT）[[16]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf) [[18]](https://inria.hal.science/inria-00609399/document)，两派沿 CAP 与 PACELC 分水岭各守半壁江山 [[5]](https://doi.org/10.1145/564585.564601) [[6]](https://doi.org/10.1109/MC.2012.33)。
4. **验证从人肉审查进化为机械验钞**：异步网络的万亿级交错让直觉彻底失灵，TLA+ 模型检验、FoundationDB 确定性仿真 [[25]](https://dl.acm.org/doi/10.1145/3448016.3457559) 与 Jepsen 黑盒混沌 [[26]](https://jepsen.io/) 构成了分布式协议上线前的刚性底座。

下表将全书十八篇正文的编年坐标、奠基文献与因果跳变浓缩为一页速查表。

| 篇号与章节 | 阶段 | 奠基年代与文献 | 旧痛点 | 新破局 | 新代价 |
|---|---|---|---|---|---|
| [DIST-01 时间、偏序与因果](./01-time-and-order.md) | 时间与不可能 | 1978 Lamport [[1]](https://lamport.azurewebsites.net/pubs/time-clocks.pdf)；1988 VC | 物理钟漂移，排不出跨机因果 | 逻辑时钟 + 向量时钟刻画精确偏序 | 元数据随节点数 $`O(N)`$ 膨胀，无并发仲裁 |
| [DIST-02 物理时钟的逆袭](./02-physical-clocks-hlc.md) | 时间与不可能 | 2012 Spanner [[20]](https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf)；2014 HLC [[21]](https://cse.buffalo.edu/tech-reports/2014-04.pdf) | 纯逻辑钟无法对齐真实时间 | 暴露误差界 $`\varepsilon`$ 或混入逻辑位 | 硬件成本或 $`2\varepsilon`$ 等待 / 读重启 |
| [DIST-03 不可能三角与边界](./03-flp-cap-pacelc.md) | 时间与不可能 | 1985 FLP [[3]](https://doi.org/10.1145/3149.214121)；1988 DLS [[4]](https://doi.org/10.1145/42282.42283)；CAP [[5]](https://doi.org/10.1145/564585.564601)；PACELC [[6]](https://doi.org/10.1109/MC.2012.33) | 幻想纯异步下既安全又永不停机 | 划定异步禁区与部分同步绕行路 | 安全与活性不可兼得，常态强一致必付 RTT |
| [DIST-04 Paxos 的九年漂流](./04-paxos-origins.md) | 强一致与共识 | 1998/2001 Paxos [[7]](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf) | 多提案并发写入极易脑裂 | Prepare/Accept 交集多数派 + 稳定主 | 双提案活锁；Multi-Paxos 工程留白过多 |
| [DIST-05 VR、ZAB 与 EPaxos](./05-vr-zab-epaxos.md) | 强一致与共识 | 1988 VR [[8]](https://doi.org/10.1145/62546.62549)；2011 ZAB [[9]](https://doi.org/10.1109/DSN.2011.5958223)；2013 EPaxos [[10]](https://doi.org/10.1145/2517349.2517350) | 单主跨洲瓶颈或广播顺序脱节 | ZAB 主备因果序；EPaxos 无主 1 RTT 快路径 | 高冲突退化为 2 RTT，依赖环恢复复杂 |
| [DIST-06 Raft 可理解性革命](./06-raft-design.md) | 强一致与共识 | 2014 Raft [[11]](https://raft.github.io/raft.pdf) | Paxos 难实现、各家代码各写一套 | 强领导者 + 单调任期 + 日志匹配拆解 | Figure 8、Term 风暴、成员变更与读热点 |
| [DIST-07 八种 Raft 工业魔改](./07-raft-in-industry.md) | 强一致与共识 | 2014–2021 etcd / TiKV / CRDB / MongoDB [[12]](https://www.usenix.org/conference/nsdi21/presentation/zhou) / KRaft | 单组 Push-Raft 扛不住十万分片 | 剥离 I/O、休眠合并心跳、租约解耦、推改拉 | 源码分叉后验证门槛暴涨，易打破原不变量 |
| [DIST-08 松弛 Quorum 与存算分离](./08-flexible-quorum-shared-log.md) | 强一致与共识 | 2016 Flexible Paxos [[13]](https://doi.org/10.4230/LIPIcs.OPODIS.2016.25)；2017 Aurora [[14]](https://doi.org/10.1145/3035918.3056101) | 写与选主强绑过半，存算紧耦合 | 只需 $`Q_1 + Q_2 > N`$；共享日志解耦存算 | 压低写 Quorum 会抬高选主容错门槛 |
| [DIST-09 分片与路由演化](./09-consistent-hashing-sharding.md) | 数据分布与弱一致 | 1997 Consistent Hashing [[15]](https://dl.acm.org/doi/10.1145/258533.258660)；2014 Jump Hash | 取模扩容一次迁移超九成数据 | 虚拟节点哈希环、Jump Hash、固定槽与 Range | 哈希难范围扫；Range 分裂依赖中心调度 |
| [DIST-10 无主复制与反熵](./10-dynamo-quorum-anti-entropy.md) | 数据分布与弱一致 | 2007 Dynamo [[16]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf) | 单主切主停写、跨区延迟难控 | 无主可调 $`R/W`$ + Sloppy 回退 + Merkle 反熵 | Sloppy 破交集；Strict 仍可能非单调读 |
| [DIST-11 一致性谱系与 CRDT](./11-consistency-models-crdt.md) | 数据分布与弱一致 | 1990 Linearizability [[17]](https://cs.brown.edu/~mph/HerlihyW90/p463-herlihy.pdf)；2011 CRDT [[18]](https://inria.hal.science/inria-00609399/document) | 线性一致难离线，弱一致合并易错 | 精细一致性谱系 + CRDT 半格强最终一致 | 墓碑元数据增长，无法表达跨实体全局约束 |
| [DIST-12 原子提交的宿命](./12-2pc-3pc-xa.md) | 事务与协调 | 1978 Jim Gray 2PC [[19]](https://doi.org/10.1007/3-540-08755-9_9)；1981 3PC | 跨库更新无法保证全成或全败 | 两阶段投票 + WAL 落盘；3PC 尝试消阻塞 | 2PC 协调者崩溃持锁阻塞；3PC 分区脑裂 |
| [DIST-13 分布式事务四条岔路](./13-distributed-transactions.md) | 事务与协调 | 2010 Percolator；2012 Spanner [[20]](https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf) / Calvin | 传统 XA 跨片延迟高、吞吐低 | Percolator、Parallel Commits、Calvin、Saga | 分别付出 TSO、时钟界、读写集预知或弱隔离 |
| [DIST-14 锁、租约与防脑裂](./14-locks-leases-fencing.md) | 事务与协调 | 2006 Chubby；2016 Kleppmann 批判 [[22]](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html) | GC 停顿或时钟跳跃令旧锁脏覆盖 | 共识背书租约 + 单调 Fencing Token 验票 | 必须穿透到下游存储层校验，纯 TTL 锁仅防重做 |
| [DIST-15 去中心化成员管理](./15-gossip-membership.md) | 大规模集群与前沿 | 2002 SWIM [[23]](https://www.cs.cornell.edu/projects/Quicksilver/public_pdfs/SWIM.pdf)；2004 Phi Accrual | 全网心跳 $`O(N^2)`$，死阈值误杀 | 间接探活 + $`O(\log N)`$ 传染 + 连续怀疑度 $`\Phi`$ | 视图最终一致有滞后，不可直接当强一致选主 |
| [DIST-16 全局快照与流式容错](./16-snapshots-streaming.md) | 大规模集群与前沿 | 1985 Chandy-Lamport [[2]](https://doi.org/10.1145/214451.214456)；2017 Flink ABS | 停机备份断业务，流重放丢重数 | FIFO Marker 一致割集 + Watermark + Sink 2PC | 强依赖 FIFO 通道；反压需切非对齐快照 |
| [DIST-17 拜占庭容错的复活](./17-bft-evolution.md) | 大规模集群与前沿 | 1999 PBFT；2019 HotStuff [[24]](https://arxiv.org/abs/1803.05069) | 崩溃共识防不住叛徒，PBFT 切主 $`O(n^3)`$ | 门限签名 QC + 流水线压至 $`O(n)`$，衍生 DAG-BFT | $`3f+1`$ 冗余与验签开销高，互信集群纯属负优化 |
| [DIST-18 分布式算法的验钞机](./18-verification-testing.md) | 大规模集群与前沿 | 2002 TLA+；2021 FoundationDB [[25]](https://dl.acm.org/doi/10.1145/3448016.3457559)；Jepsen [[26]](https://jepsen.io/) | 并发轨迹爆炸，单测压测撞不到 | TLA+ 穷举 + 确定性仿真复现 + 黑盒验历史 | 规约与源码易漂移，DST 要求初期抽象全部 I/O |
| [DIST-20 对象存储原生共识](./20-zero-disk-object-store-consensus.md) | 前沿番外 | 2024 S3 `If-None-Match` / `If-Match`；WarpStream / SlateDB | 3-AZ Multi-Raft 跨区流量费远超磁盘 | 对象存储条件写 CAS + 无盘不可变分段日志 | 写提交延迟底线 50–500 ms，多写者直抢 412 放大 |
| [DIST-21 微秒级硬件共识](./21-rdma-cxl-microsecond-consensus.md) | 前沿番外 | 2014 FaRM；2019 Derecho；2020 Mu；2023 CXL Pond | 内核协议栈与对端 CPU 调度钉死百微秒下限 | 单边 RDMA 写 + 网卡权限吊销（ModifyQP） | 限于同机房无损 RDMA，CXL 池化放大共享故障域 |
| [DIST-22 分布式调度与容灾放置](./22-distributed-scheduling-placement.md) | 前沿番外 | 2006 CRUSH；2011 DRF；2013 Omega / Sparrow；2015 Borg | 单锁调度吞吐瓶颈，随机放置跨 AZ 碰撞率 71% | 乐观并发、二选一批采样、DRF 与故障域约束 | 分布式采样丢全局视角，约束越细调度耗时越长 |
| [DIST-23 亚稳态故障与背压控制](./23-metastable-overload-control.md) | 前沿番外 | 2012 CoDel；2021 HotOS / 2022 OSDI Metastable | 协议完全正确却因重试风暴跌入自维持雪崩 | P2C + EWMA、Shuffle Sharding、Vegas/Gradient2 | 过激限流易误伤正当突发，分片过细增加冷尾 |
| [DIST-24 万卡 AI 集群分布式算法](./24-ai-cluster-distributed-algorithms.md) | 前沿番外 | 2019 NCCL Tree；2023 DiLoCo；2024 Llama 3 / SGLang | 万卡 Ring 延迟爆炸、慢卡拖尾与 Prefix 命中低 | Tree/RHD AllReduce、DiLoCo 500× 压缩与亲和路由 | 同步屏障受极值慢卡牵制，亲和路由需防热点倾斜 |

---

## 二、八大工业场景选型决策树与反模式红线

架构评审中最常见的事故，大多源于团队把「在场景 A 表现极佳的协议」硬搬进了「约束完全相反的场景 B」。例如拿无 Fencing Token 的缓存锁保护资金扣款，拿单组 Raft 硬塞 TB 级订单，或者在互信数据中心里硬上 $`3f+1`$ 拜占庭共识。选型必须先沿信任边界、一致性底线与数据规模三道闸门逐层切分。

![八大工程场景总选型决策树：先定信任与一致性边界，再选算法家族](assets/19-selection-atlas/fig-02.svg)

下面逐一给出八大典型业务场景的首选方案、备选切换条件与绝对不要踩的反模式红线。

### 1. 控制面元数据与分布式协调（Control Plane & Metadata）

- **首选方案**：单组 Raft 或 ZAB（etcd、ZooKeeper、Consul 控制面、ClickHouse Keeper）。节点数取 3 或 5，配租约与单调版本号（`revision` / `zxid`）作 Fencing Token 穿透到下游存储 [[22]](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)，读热点靠 ReadIndex 批量确认或 Observer 节点分担（见 [DIST-05](./05-vr-zab-epaxos.md)、[DIST-06](./06-raft-design.md)、[DIST-14](./14-locks-leases-fencing.md)）。
- **备选与切换条件**：遭遇 ZooKeeper 的 JVM Full GC 假死又不想改客户端协议时，平滑切换 C++ ClickHouse Keeper；需在进程内零外部依赖内嵌控制面时，直接集成 `go.etcd.io/raft` 或 `hashicorp/raft`。
- **反模式红线**：不把单组 Raft 当业务库塞数百 GB 大对象（快照发送会卡死心跳引发切主风暴）；不用无单调令牌验票的纯 TTL 锁保护资金或写独占资源；不在单共识组塞 15 个以上投票节点。

### 2. 全球强一致 OLTP 数据库（Geo-Distributed Strong OLTP）

- **首选方案**：Multi-Raft 或 Multi-Paxos 负责分片复制，叠加时钟协议与跨片原子提交（Spanner、CockroachDB、TiDB、YugabyteDB）。有硬件时钟界时走 Spanner TrueTime + Commit Wait 拿外部一致 [[20]](https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf)；商用机房走 CockroachDB 的 HLC + Parallel Commits [[21]](https://cse.buffalo.edu/tech-reports/2014-04.pdf) 或 TiDB 的 TSO + Percolator + Async Commit（见 [DIST-02](./02-physical-clocks-hlc.md)、[DIST-13](./13-distributed-transactions.md)）。
- **备选与切换条件**：读极多写极少且能接受单写节点时，优选 AWS Aurora 4/6 跨 AZ 共享日志存算分离架构 [[14]](https://doi.org/10.1145/3035918.3056101)，免去跨分片事务开销；读写集静态可预知时，考察 Calvin 确定性定序。
- **反模式红线**：不在跨洲高 RTT 下对热键开长事务或传统 XA 2PC；不盲目调小 HLC 的 `max_offset` 导致海量读重启与节点熔断；不拿 3PC 替代 2PC 企图消除阻塞（分区下直接脑裂，见 [DIST-12](./12-2pc-3pc-xa.md)）。

### 3. 分布式高吞吐键值存储（High-Throughput Distributed KV）

- **首选方案**：要求强一致与跨键事务时，选 Multi-Raft（TiKV）、存算解耦事务 KV（FoundationDB）[[25]](https://dl.acm.org/doi/10.1145/3448016.3457559) 或托管 Multi-Paxos（DynamoDB）；要求极端写可用、接受最终一致与业务侧冲突处理时，选无主 Dynamo 架构配可调 $`R/W`$ 与 Merkle 反熵（Cassandra / ScyllaDB）[[16]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)（见 [DIST-07](./07-raft-in-industry.md)、[DIST-10](./10-dynamo-quorum-anti-entropy.md)）。
- **备选与切换条件**：十万级分片 Multi-Raft 必开 Region 休眠或节点级心跳合并；写放大敏感的云原生场景可用共享日志层将持久化与状态计算拆离。
- **反模式红线**：开启 Sloppy Quorum 后绝不再向业务承诺 $`R + W > N`$ 读最新；不依赖物理时间 LWW 存储不可丢的状态变更，几毫秒 NTP 漂移即可静默吞写。

### 4. 分布式缓存、负载均衡与分片路由（Caching & Routing）

- **首选方案**：节点频繁上下线或带权重时，用 100–200 虚拟节点的一致性哈希环或 Maglev 查表 [[15]](https://dl.acm.org/doi/10.1145/258533.258660)；均匀编号存储桶且仅尾部扩缩容时，用 6 行代码零内存的 Jump Hash；有状态集群需精细调度热点时，用逻辑固定槽位表（如 Redis Cluster 16384 槽位）（见 [DIST-09](./09-consistent-hashing-sharding.md)）。
- **备选与切换条件**：业务强依赖有序前缀扫描时，放弃全部哈希分片，改用动态 Range 分裂加中心路由缓存。
- **反模式红线**：严禁对大规模缓存用简单取模 `hash(k) % N`（10 扩 11 迁移 90.91% 键引发击穿）；严禁一致性哈希环只放 1 个物理节点不配虚拟节点（最大负载超均值 3 倍）。

### 5. 多人实时协同编辑与离线应用（Real-Time Collaborative Editing）

- **首选方案**：需真正 P2P 或离线长时间并发合并时，用列表/集合 CRDT（Yjs、Automerge、OR-Set）[[18]](https://inria.hal.science/inria-00609399/document)；天然有中心权威服务器但要本地零延迟乐观渲染时，走 Figma 实用变种——借用 CRDT 属性级收敛结构但由中心定序以砍掉墓碑膨胀（见 [DIST-11](./11-consistency-models-crdt.md)）。
- **备选与切换条件**：客户端永远在线的传统文档协作仍可选中心化 OT，但切勿在无中心拓扑下自研多端 OT。
- **反模式红线**：绝不拿 CRDT 保护「不能透支的账户余额」或「不能超卖的限量库存」——CRDT 只保副本收敛到同一个数，拦不住离线双端同时把最后 1 件库存扣成负数。

### 6. 无界有状态流计算（Stateful Unbounded Streaming）

- **首选方案**：Apache Flink 异步屏障快照（Chandy-Lamport ABS）+ 事件时间 Watermark + 端到端 2PC Sink，配 RocksDB 增量状态；强反压阻塞对齐时切 Unaligned Checkpoint 把在途缓冲区落盘 [[2]](https://doi.org/10.1145/214451.214456)（见 [DIST-16](./16-snapshots-streaming.md)）。
- **备选与切换条件**：纯 Kafka 内部流变换选 Kafka Streams EOS v2 运维更轻；可接受秒级延迟时用微批引擎降低状态调优门槛。
- **反模式红线**：绝不在非 FIFO 乱序通道上直接套用原生 Chandy-Lamport Marker（超车会漏记在途消息破坏守恒）；绝不把引擎内部状态一致误当成端到端不重不漏（下游非幂等 Sink 重放照样写重）。

### 7. 跨组织可信账本与零信任清算（Cross-Organization Ledgers）

- **首选方案**：数十至百余验证者且要求即时确定性时，选 Tendermint / CometBFT 或线性视图切换的 HotStuff [[24]](https://arxiv.org/abs/1803.05069)；追求超高吞吐与广播定序解耦时，选 Narwhal-Bullshark 或 Mysticeti 类 DAG-BFT（见 [DIST-17](./17-bft-evolution.md)）。
- **备选与切换条件**：开放无准入公链需叠加 PoS 质押与罚没机制防范女巫攻击，动态轮换验证者集。
- **反模式红线**：跨组织存在作恶动机时绝不拿 Raft/Paxos 凑数（恶意主向两侧发矛盾日志直接双花）；互信私有集群内也绝不硬上 $`3f+1`$ BFT，徒增一半机器与验签开销。

### 8. 超大规模集群成员发现与故障探测（Large-Scale Membership & Failure Detection）

- **首选方案**：SWIM 协议（周期随机探测 + Ping-Req 间接探活 + 搭便车传染病广播）叠加 Lifeguard 本地健康评分防误踢，慢节点抖动环境配 Phi Accrual 连续怀疑度检测（Consul Serf、Cassandra、Akka Cluster）[[23]](https://www.cs.cornell.edu/projects/Quicksilver/public_pdfs/SWIM.pdf)（见 [DIST-15](./15-gossip-membership.md)）。
- **备选与切换条件**：几百节点以内且需要强一致成员表作为选主依据时，直接托管给 etcd / ZooKeeper，不必自建 Gossip。
- **反模式红线**：不用全网两两心跳管理上千节点（$`O(N^2)`$ 流量打满网卡）；不用刚性固定超时在共享云宿主机上做生死一刀切；更不把 Gossip 的最终一致视图直接当强一致选主凭证。

---

## 三、20+ 工业级系统算法基因与企业魔改总表

论文里的算法像标准骨架，一旦进入真实源码库，吞吐上限、跨洋 RTT、存储引擎与 GC 抖动都会逼出截然不同的手术方案。下面两张对照图与完整二十二套系统总表，将主流基础设施的底层算法基因与魔改切口一次摊开。

![十大主流共识与存储系统算法基因总表：同一套理论，十种工业魔改](assets/19-selection-atlas/fig-03.svg)

![八大协调、流式、协作与账本系统算法基因总表：边界外的新物种](assets/19-selection-atlas/fig-04.svg)

下表在两张图十八套系统的基础上补齐 TiDB/PD、YugabyteDB、Chubby 与 TigerBeetle，共二十二套工业级系统，方便按列对标。

| 系统 | 共识 / 复制内核 | 时钟与一致性 | 分片 / 事务 / 成员 | 改了论文哪一处（核心工业魔改） | 对应章节 |
|---|---|---|---|---|---|
| **etcd** | 单组纯状态机 `etcd/raft` | 线性一致读（ReadIndex） | bbolt MVCC + 单库 CAS | 剥离全部 I/O 吐 `Ready`；补齐 PreVote、CheckQuorum、Joint Consensus | [DIST-06](./06-raft-design.md)、[DIST-07](./07-raft-in-industry.md) |
| **TiKV** | Rust `raft-rs` Multi-Raft | LeaseRead + Follower Read | Range 动态分裂 + RocksDB | Region 休眠降噪 95% 心跳；异步 WAL 与异步 Apply 流水线 | [DIST-07](./07-raft-in-industry.md)、[DIST-09](./09-consistent-hashing-sharding.md) |
| **TiDB / PD** | PD 单组 Raft + TiKV Multi-Raft | PD 中心单调授时 TSO | Percolator 乐观/悲观 2PC | Async Commit + 1PC 压缩跨分片提交至单轮 RTT | [DIST-02](./02-physical-clocks-hlc.md)、[DIST-13](./13-distributed-transactions.md) |
| **CockroachDB** | 改造 `etcd/raft` Multi-Raft | 无原子钟 HLC + 可串行化 | Range Leaseholder + Parallel Commits | 节点级合并心跳 + 租约解耦；Parallel Commits 省一轮跨区 RTT | [DIST-02](./02-physical-clocks-hlc.md)、[DIST-07](./07-raft-in-industry.md)、[DIST-13](./13-distributed-transactions.md) |
| **Google Spanner** | 每 Tablet 独立 Multi-Paxos | GPS+原子钟 TrueTime 外部一致 | Directory 分片 + 2PL + 2PC | Commit Wait 等过 $`2\varepsilon`$ 不确定窗，锁死全球严格可串行化 | [DIST-02](./02-physical-clocks-hlc.md)、[DIST-04](./04-paxos-origins.md)、[DIST-13](./13-distributed-transactions.md) |
| **YugabyteDB** | C++ Multi-Raft（DocDB） | HLC（可配 `max_clock_skew`） | 哈希/范围 Tablet + 混合 2PC | 结合 Spanner 复制架构与 PG 查询层，单分片走快路径 | [DIST-02](./02-physical-clocks-hlc.md)、[DIST-13](./13-distributed-transactions.md) |
| **MongoDB** | Pull-based Raft（PV1） | HLC 集群钟 + 可调读写关注 | Chunk 分片 + 跨片 2PC | 推改拉 Oplog 支持链式二级复制；经 TLA+ 与 Jepsen 补齐回滚边界 | [DIST-07](./07-raft-in-industry.md)、[DIST-18](./18-verification-testing.md) |
| **Kafka KRaft** | KIP-595 Pull-Raft + 分区 ISR | Leader Epoch + 高水位 | Partition 分区日志 | 仅元数据层用 Raft，数据面留 ISR；Fetch 合一承载日志、背压与心跳 | [DIST-07](./07-raft-in-industry.md) |
| **AWS Aurora** | 跨 3 AZ 4/6 写、3/6 读 Quorum | 计算单写多读、存储拼页 | 10 GB PG 共享日志 | 网络只传 Redo 不传脏页；绕过传统多轮共识，存储层 Gossip 补洞 | [DIST-08](./08-flexible-quorum-shared-log.md) |
| **Cassandra** | Dynamo 无主 $`R/W`$ + LWT Paxos | LWW 最终一致 + Phi Accrual | 虚拟节点环 + Merkle 反熵 | 日常写入无单主高可用；5.0 引入 Accord 类 EPaxos 提速跨片强一致 | [DIST-05](./05-vr-zab-epaxos.md)、[DIST-10](./10-dynamo-quorum-anti-entropy.md)、[DIST-15](./15-gossip-membership.md) |
| **DynamoDB** | 从无主 Dynamo 演进为 3 AZ Paxos | 最终一致读 / 强一致主读 | 哈希分片 + 托管 2PC | 彻底放弃向量时钟与业务冲突合并，换毫秒级可预测尾延迟 | [DIST-04](./04-paxos-origins.md)、[DIST-10](./10-dynamo-quorum-anti-entropy.md) |
| **FoundationDB** | 协调 Paxos + Proxy/Resolver/TLog | 严格可串行化（OCC） | Range 切分 + 存算彻底解耦 | 日志、冲突解析与存储彻底拆分；先造确定性仿真引擎 Flow 再写库 | [DIST-08](./08-flexible-quorum-shared-log.md)、[DIST-13](./13-distributed-transactions.md)、[DIST-18](./18-verification-testing.md) |
| **Google Chubby** | 5 节点 Multi-Paxos 锁服务 | 线性一致 + Master 租约 | 文件树命名空间 + Sequencer | 证明 Paxos 落地必配快照、成员变更与存储侧 Fencing 验票 | [DIST-04](./04-paxos-origins.md)、[DIST-14](./14-locks-leases-fencing.md) |
| **ZooKeeper** | ZAB（主备原子广播） | 写线性、读顺序（`sync` 线性） | 树形 ZNode + 临时节点 + `zxid` | 强绑单主因果序，用 `zxid` 当天然令牌；Observer 扩读不降写 | [DIST-05](./05-vr-zab-epaxos.md)、[DIST-14](./14-locks-leases-fencing.md) |
| **ClickHouse Keeper** | C++ NuRaft（兼容 ZK 协议） | 线性一致写 + 可配强读 | 内存状态机 + 压缩快照 | 剥离 JVM 消除 Full GC 假死；异步快照与批量请求优化 | [DIST-07](./07-raft-in-industry.md) |
| **HashiCorp Consul** | 控制面 Raft + 数据面 Serf | 三档读（租约/强一致/旧读） | SWIM + Lifeguard 万节点发现 | 控制面强一致与数据面 Gossip 分层解耦；Autopilot 自动接管 | [DIST-06](./06-raft-design.md)、[DIST-15](./15-gossip-membership.md) |
| **TigerBeetle** | Viewstamped Replication（VSR） | 严格串行化复式记账引擎 | 单线程 io_uring + PAR 恢复 | 复活 1988 VR 血脉；修补存储损坏恢复盲区，VOPR 确定性压测 | [DIST-05](./05-vr-zab-epaxos.md)、[DIST-18](./18-verification-testing.md) |
| **Redis Cluster / Ent.** | 异步主从 + Gossip（Ent. 加 CRDT） | 原生弱一致；多活强最终一致 | 16384 固定哈希槽 | 放弃一致性哈希用槽位表直查；Enterprise 将常用结构改造成 CRDT | [DIST-09](./09-consistent-hashing-sharding.md)、[DIST-11](./11-consistency-models-crdt.md)、[DIST-14](./14-locks-leases-fencing.md) |
| **Apache Flink** | Chandy-Lamport ABS 快照 | 端到端 Exactly-Once | Watermark + RocksDB 增量 | 反压阻塞时切 Unaligned Checkpoint 将在途缓冲区落盘 | [DIST-16](./16-snapshots-streaming.md) |
| **Figma / Yjs** | YATA 列表 CRDT / 中心定序收敛 | 强最终一致（SEC），本地零延迟 | 逻辑时钟 ID + 属性级 LWW | Figma 引入中心权威服务器砍掉 P2P 墓碑膨胀，换工程极简 | [DIST-11](./11-consistency-models-crdt.md) |
| **CometBFT** | Tendermint BFT 两轮投票 | 即时确定性，容忍 $`f < N/3`$ | ABCI 共识应用解耦 + Gossip | 视图切换融入常规轮次与 Polka 锁定，甩掉最长链概率分叉 | [DIST-17](./17-bft-evolution.md) |
| **HotStuff / Aptos-Sui** | 门限签名流水线 / Mysticeti DAG | 乐观响应性 + $`3f+1`$ BFT | Leader 聚合 QC / Narwhal 解耦 | 把 PBFT $`O(n^3)`$ 切主压至 $`O(n)`$，支撑百级验证者并行出块 | [DIST-17](./17-bft-evolution.md) |

纵观二十二套系统的演进，工业魔改反复落回五套固定招式：其一「推改拉」（MongoDB、KRaft 借拉流拿天然背压与心跳合并），其二「拆组再降噪」（TiKV 休眠与 CockroachDB 合并心跳压制十万组信令风暴），其三「租约换本地读」（ReadIndex、LeaseRead 与 Follower Read 避开全日志读），其四「解耦存算改写 Quorum」（Aurora 与 FoundationDB 把日志和存储独立成层），其五「克制地退回中心化」（DynamoDB 弃向量时钟、Figma 用中心定序消墓碑、TiDB 用高可用中心 TSO 换简洁事务）。

---

## 四、经典反例与理论边界速查清单

技术评审与面试中区分「背过概念」和「吃透协议」的分水岭，在于能否在三句话内画出让直觉方案崩溃的最小反例。下面先把一致性强度、延迟与容错边界放进同一张三维坐标系，再速查全书最易翻车的十二个经典反例。

![一致性强度 × 延迟 × 容错边界三维地图：每一级强语义的物理标价](assets/19-selection-atlas/fig-05.svg)

图中的四条核心不变量构成不可讨价还价的物理底线：崩溃容错守 $`N \ge 2f+1`$ 与 $`Q_1 + Q_2 > N`$；拜占庭容错守 $`N \ge 3f+1`$ 与法定人数 $`2f+1`$；外部一致受物理误差 $`\varepsilon`$ 约束必付 $`2\varepsilon`$ 等待或读重启；无分区常态下 PACELC 决定强一致仍需支付跨区 RTT [[6]](https://doi.org/10.1109/MC.2012.33)。

### 1. Lamport 假先后

- **误区与反例**：以为 $`C(a) < C(b)`$ 就能推出 $`a \to b`$。反例：节点 A 发送事件 $`a`$ 得 $`C(a)=1`$，无通信的节点 C 连发两次本地事件得 $`C(c_1)=1, C(c_2)=2`$；虽然 $`C(a) < C(c_2)`$，两者纯属并发 [[1]](https://lamport.azurewebsites.net/pubs/time-clocks.pdf)。
- **修补铁律**：标量逻辑钟只有单向蕴含，精确判别并发必须上向量时钟。见 [DIST-01](./01-time-and-order.md)（`sim.py lamport`）。

### 2. HLC / 物理时钟越界漏检

- **误区与反例**：以为引入 HLC 就无需关心 NTP 漂移。反例：配置 $`\text{max\_offset}=250\text{ ms}`$ 而节点实际偏移 $`350\text{ ms}`$，后发生的跨节点读事务落出不确定重启窗口，直接读不到已提交的前序写，击穿外部一致 [[21]](https://cse.buffalo.edu/tech-reports/2014-04.pdf)。
- **修补铁律**：节点偏移逼近阈值必须主动熔断停服（Crash on Clock Jump），绝不带病服务。见 [DIST-02](./02-physical-clocks-hlc.md)（`sim.py hlc`）。

### 3. FLP 异步不可能

- **误区与反例**：以为在纯异步网络里容忍 1 节点崩溃也能写出必停机的确定性共识。反例：调度器总能从初始双价态挑选关键消息无限延迟，将系统永远停留在双价态，使所有健康节点永不拍板 [[3]](https://doi.org/10.1145/3149.214121)。
- **修补铁律**：绕行 FLP 只能靠部分同步超时（Paxos/Raft）[[4]](https://doi.org/10.1145/42282.42283) 或随机抛硬币（概率 1 终止）。见 [DIST-03](./03-flp-cap-pacelc.md)（`sim.py flp`）。

### 4. Basic Paxos 双提案者活锁

- **误区与反例**：以为两阶段多数派总能写入。反例：P1 用编号 1 完成 Prepare 后，P2 抢先用编号 2 Prepare 令多数派拒收 1；P1 立刻提编号 3 反手拒掉 P2 的 Accept(2)，两人交替抬价永远写入 0 条 [[7]](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)。
- **修补铁律**：叠加稳定领导者（Multi-Paxos）或随机退避打破对称僵局。见 [DIST-04](./04-paxos-origins.md)（`sim.py paxos`）。

### 5. Raft Figure 8 幽灵覆盖

- **误区与反例**：以为日志复制到过半节点即可提交。反例：S1 在 Term 2 写入条目并复制到 S2 后崩溃，S5 在 Term 3 写入冲突条目后崩溃；S1 在 Term 4 复活把 Term 2 旧条目补复制到 S3（已 3/5 过半）再崩溃，随后 S5 凭更高末条任期 Term 3 赢得 S2/S3/S4/S5 选票并彻底覆盖该旧条目 [[11]](https://raft.github.io/raft.pdf)。
- **修补铁律**：禁止按副本数直接提交旧任期日志，新主必须先提交一条当前任期日志（如 `no-op`）间接锁死前缀。见 [DIST-06](./06-raft-design.md)（`sim.py raft`）。

### 6. 无 Pre-Vote 引发 Term 风暴

- **误区与反例**：以为 5 节点里断开 1 个 Follower 不影响健康主。反例：孤岛节点收不到心跳，每次超时自增 Term（30 轮飙至 31）；网络恢复后高 Term 传回集群，迫使健康 Leader 退位重选，引发全集群写毛刺 [[11]](https://raft.github.io/raft.pdf)。
- **修补铁律**：生产 Raft 必须开启 Pre-Vote 与 CheckQuorum 双护栏。见 [DIST-06](./06-raft-design.md)（`sim.py raft`）。

### 7. Sloppy Quorum 破交集

- **误区与反例**：以为 $`N=3, W=2, R=2`$ 就必读最新。反例：偏好列表 `[A, B, C]` 中 A、B 失联，Sloppy Quorum 把写落到临时接盘节点 `{D, E}` 返回成功；随后客户端从 `{A, B}` 读齐 $`R=2`$，读写集合交集为空，全读旧值 [[16]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)。
- **修补铁律**：启用 Sloppy Quorum 即放弃交集保证，业务必须接受读旧与异步反熵。见 [DIST-10](./10-dynamo-quorum-anti-entropy.md)。

### 8. Strict Quorum 非线性化

- **误区与反例**：以为关掉 Sloppy、在原集合 `{A, B, C}` 严守 $`W=2, R=2`$ 就是线性一致。反例：写 `v2` 仅落盘 A 尚未到 B、C 时，读 R1 扫 `{A, B}` 看到 `v2` 返回，更晚的读 R2 扫 `{B, C}` 退回旧值 `v1`，违反线性一致 [[17]](https://cs.brown.edu/~mph/HerlihyW90/p463-herlihy.pdf)。
- **修补铁律**：无主寄存器要达线性一致，读者必须在返回前把所见最大值同步回写过半节点（ABD Read-Repair Write-Back）。见 [DIST-10](./10-dynamo-quorum-anti-entropy.md)、[DIST-11](./11-consistency-models-crdt.md)。

### 9. 3PC 分区脑裂

- **误区与反例**：以为 3PC 靠 `PreCommit` 超时自动推进就能无损消除 2PC 阻塞。反例：协调者发 `PreCommit` 后遇网络分区，收到消息的一侧超时转 `COMMIT`，未收到的一侧超时转 `ABORT`，同一事务半提交半回滚 [[19]](https://doi.org/10.1007/3-540-08755-9_9)。
- **修补铁律**：消除 2PC 协调者单点阻塞的正道是用 Raft/Paxos 复制协调者，绝不靠 3PC 赌不分区。见 [DIST-12](./12-2pc-3pc-xa.md)（`sim.py tpc`）。

### 10. GC 停顿无 Fencing 覆盖

- **误区与反例**：以为客户端写前检查本地锁 TTL 未过期就安全。反例：客户端 1 检查完锁立刻遭遇 15 秒 Full GC，10 秒 TTL 过期后客户端 2 拿锁写入新值；第 15 秒客户端 1 苏醒直接发包，无验票存储层当场被旧数据覆盖 [[22]](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)。
- **修补铁律**：安全锁必配单调递增 Fencing Token，并由下游存储层校验拦截旧令牌。见 [DIST-14](./14-locks-leases-fencing.md)（`sim.py lease`）。

### 11. 非 FIFO 通道破坏 Chandy-Lamport

- **误区与反例**：以为任意网络发 Marker 拍快照总账都守恒。反例：B 转给 A 50 元后拍快照并发 Marker；若通道非 FIFO，Marker 超车先到 A，A 拍完快照以为通道空，迟到的 50 元被双边漏记，总账蒸发 [[2]](https://doi.org/10.1145/214451.214456)。
- **修补铁律**：非 FIFO 通道必须改用 Lai-Yang 算法给每条业务消息打快照颜色位。见 [DIST-16](./16-snapshots-streaming.md)（`sim.py snapshot`）。

### 12. $`3f`$ 拜占庭双花

- **误区与反例**：以为容忍 1 个叛徒放 3 节点（诚实 2 比 1）足够。反例：3 节点 `{A, B, M}` 中法定人数只能为 $`N-f=2`$，叛徒 M 分别对 A 签转给 X、对 B 签转给 Y，两侧各凑 2 票拍板双花，交集里只有叛徒自己 [[24]](https://arxiv.org/abs/1803.05069)。
- **修补铁律**：任意两法定人数交集必须含至少 $`f+1`$ 节点（保 1 名诚实证人），即 $`2(N-f)-N \ge f+1 \implies N \ge 3f+1`$。见 [DIST-17](./17-bft-evolution.md)（`sim.py bft`）。

---

## 五、`tools/sim.py` 全书 23 个可运行仿真速查、工程实战套件与验证路线

仓库自带零外部依赖的 Python 仿真套件 `tools/sim.py`，将 `DIST-01` 至 `DIST-18` 与前沿番外 `DIST-20` 至 `DIST-24` 的核心机制与反例全部做成了可确定性复跑的命令行实验。执行 `--list` 可查看全部二十三个子命令，任意子命令均支持 `--seed <int>`（默认 `42`）逐字节复现；仓库还附带了可直接动手猎雷与跑 TLC 模型检测的实战套件（[`labs/mini-dst/`](../labs/mini-dst/README.md) 与 [`labs/tla/`](../labs/tla/README.md)）以及零依赖手绘风交互游乐场（[在线打开 Playground](https://zyaochen.github.io/distributed-algorithms/playground/)）：

```bash
python3 tools/sim.py --list
python3 tools/sim.py raft --seed 42
python3 tools/sim.py zero_disk --seed 42
python3 labs/mini-dst/mini_dst.py hunt --bug stale-matched-idx --seeds 120
python3 labs/tla/run_tlc.py --verify
```

下表给出全部二十三个子命令在默认 `seed=42` 下的真实输出指标与工程解读。

| 子命令 | 章节 | 演示机制 / 反例 | 默认 `seed=42` 真实运行输出 | 核心工程启示 |
|---|---|---|---|---|
| `python3 tools/sim.py lamport` | [DIST-01](./01-time-and-order.md) | Lamport 假先后 vs 向量时钟 | `lamport_misleading=true`，`vc_causal_A_to_B=true`，`vc_concurrent_A_and_C2=true` | 标量钟只定偏序延伸全序，判并发必用向量时钟 |
| `python3 tools/sim.py hlc` | [DIST-02](./02-physical-clocks-hlc.md) | 物理漂移下 HLC 读重启率 | `max_offset=250ms`，偏移 `10/50/150/350ms` 重启率 `32.8%/46.0%/47.0%/36.3%` | 越界 `350ms` 时重启率反降，因为已漏出保护窗 |
| `python3 tools/sim.py flp` | [DIST-03](./03-flp-cap-pacelc.md) | FLP 停滞 vs 随机抛硬币 | 确定性对抗停滞 `20` 轮零产出；200 次随机平均 `4.13` 轮（最慢 `22` 轮） | 破 FLP 必靠部分同步超时或随机化 |
| `python3 tools/sim.py paxos` | [DIST-04](./04-paxos-origins.md) | Basic Paxos 活锁 vs 退避 | 双提案互掐 `20` 轮写入 `0` 次；200 次退避平均 `1.51` 轮（P95 `3` 轮） | Basic Paxos 不保活性，落地必配稳定主或退避 |
| `python3 tools/sim.py quorum` | [DIST-05](./05-vr-zab-epaxos.md) | Multi-Paxos vs EPaxos 冲突 | `wan_rtt=80ms` 下 Multi-Paxos 恒 `160.0ms`；EPaxos `0/5/20/50%` 冲突为 `80.0/83.5/96.3/119.1ms` | 低冲突跨洲写是无主快路径主场，高冲突红利收窄 |
| `python3 tools/sim.py raft` | [DIST-06](./06-raft-design.md) | Figure 8、Pre-Vote 与选举 | 无规则 S5 拿 4 票覆写，加规则仅 2 票；隔离 30 tick 任期 `31` vs `1`；首轮胜率 `71.4%` | 生产 Raft 必补本任期提交、Pre-Vote 与随机超时 |
| `python3 tools/sim.py multi_raft` | [DIST-07](./07-raft-in-industry.md) | 十万组 Multi-Raft 心跳降噪 | 10 万组朴素 `2,000,000 msg/s`（`256.0 MB/s`）；5% 休眠降噪 `95.0%`；合并降至 `99,000 msg/s` | 十万分片不做休眠或合并心跳，空转信令打满网卡 |
| `python3 tools/sim.py flex_quorum` | [DIST-08](./08-flexible-quorum-shared-log.md) | Flexible Paxos 不对称容错 | `N=6` 时 `(Q2=2,Q1=5)` 写容 `4` 选主容 `1`；`(Q2=3,Q1=4)` 写容 `3` 选主容 `2` | 写入不必执着过半，按写/切主频次调优收益极大 |
| `python3 tools/sim.py hash_ring` | [DIST-09](./09-consistent-hashing-sharding.md) | 取模、虚拟节点与 Jump Hash | 5 万键 `10->11`：取模迁移 `90.91%`；Jump `8.98%`（标准差 `1.34%`）；1/10/150 虚点最大/均值 `3.13/1.53/1.15x` | 哈希环必配百级虚点，均匀编号桶直接选 Jump Hash |
| `python3 tools/sim.py merkle` | [DIST-10](./10-dynamo-quorum-anti-entropy.md) | Merkle 反熵差异定位 | `1024` 桶藏 `3` 处差异（`51,228,563`），精准命中仅比对 `53` 次，省带宽 `94.82%` | 对数剪枝让海量副本增量对账从扫盘变毫秒定位 |
| `python3 tools/sim.py crdt` | [DIST-11](./11-consistency-models-crdt.md) | OR-Set 乱序重放收敛 | `50` 次乱序重放最终状态种类恒为 `1`（`["bread","eggs","milk"]`），Add-Wins 保留 `milk` | 满足交换、结合与幂等即可无锁强最终一致 |
| `python3 tools/sim.py tpc` | [DIST-12](./12-2pc-3pc-xa.md) | 2PC 阻塞 vs 3PC 分区脑裂 | 2PC 持锁阻塞（`safety_preserved=true`）；3PC 分区半提交半中止（`atomicity_violated=true`） | 2PC 牺牲活性保安全，3PC 换非阻塞却丢了安全 |
| `python3 tools/sim.py txn` | [DIST-13](./13-distributed-transactions.md) | 四种分布式事务跨区时延 | `wan=60ms, local=1ms`：Percolator `121.0`、Spanner `127.0`、Parallel Commits `61.0`、Calvin `65.0ms` | Parallel Commits 与定序把跨洲提交压进 1 RTT |
| `python3 tools/sim.py lease` | [DIST-14](./14-locks-leases-fencing.md) | GC 停顿越界与 Fencing 拦截 | `TTL=10s, GC=15s`：无 Fencing 旧主覆盖（`true`）；加 Fencing 存储拒绝（`true`） | 安全锁最后一道防线永远在存储侧验票 |
| `python3 tools/sim.py gossip` | [DIST-15](./15-gossip-membership.md) | Gossip 不同规模收敛轮数 | `fanout=3` 时 `N=50/200/1000` 平均收敛 `5.07 / 6.43 / 8.23` 轮（贴合 $`O(\log N)`$） | 规模涨 20 倍仅增 3 轮，撑起万级去中心化发现 |
| `python3 tools/sim.py snapshot` | [DIST-16](./16-snapshots-streaming.md) | Chandy-Lamport 在途守恒 | 初始 `1000`，忽略通道仅 `900`；Chandy-Lamport 录得 `A=400, B=550, in_flight=50` 守恒 `1000` | 一致割集必把跨割集在途消息纳入全局账本 |
| `python3 tools/sim.py bft` | [DIST-17](./17-bft-evolution.md) | $`3f+1`$ 证人与切主复杂度 | `f=1/2/3` 对应 `N=4/7/10` 恒保 `1` 诚实证人；切主阶数 PBFT `64/343/1000` vs HotStuff `4/7/10` | 视图切换从立方压到线性，百节点 BFT 才可落地 |
| `python3 tools/sim.py dst` | [DIST-18](./18-verification-testing.md) | 确定性仿真同种子 100% 复现 | `seed=42` 录制 `13` 条乱序丢包事件，二次重放 `deterministic_replay_identical=true` | 把偶发海森堡 Bug 变成固定种子，排障效率跃迁 |
| `python3 tools/sim.py zero_disk` | [DIST-20](./20-zero-disk-object-store-consensus.md) | 无盘 S3 CAS 跨 AZ 账单与 412 冲突 | 100 MB/s 月总计：3-AZ 经典 `$31,050` vs S3 250ms 攒包 `$1,410.28`（22×）；8 写者 412 率 `85.4%` | 跨 AZ 流量是云上隐形大头，CAS 只适合单写者 Fencing |
| `python3 tools/sim.py rdma_consensus` | [DIST-21](./21-rdma-cxl-microsecond-consensus.md) | TCP / 双边 RDMA / Mu 单边延迟 | 提交 P99：`2156.54 / 96.89 / 5.14 µs`；权限吊销切主 `950 µs`（快 `157.9×`）；CXL 单池爆炸半径 `100%` | 绕过对端 CPU 必配网卡权限隔离，CXL 池不等于多机架容灾 |
| `python3 tools/sim.py scheduling` | [DIST-22](./22-distributed-scheduling-placement.md) | Sparrow 二选一、DRF 与跨 AZ 放置 | 最大队列 `d=1/2/4/Oracle`：`17/12/11/10`；DRF `30:20` 主导份额 `0.667`；3 AZ 随机碰撞 `71.4%` vs `0.0%` | 二选一以极低开销逼近全局最优，三副本放置必须显式约束 AZ |
| `python3 tools/sim.py metastable` | [DIST-23](./23-metastable-overload-control.md) | 亚稳态重试风暴与 Shuffle Sharding | 无保护尖峰后永久困死（队列 `11987.8`）；限流+10% 重试预算第 `35` tick 归零；Shuffle 零重叠 `59.0%` | 重试放大器会把短尖峰锁成永久雪崩，需自适应并发限流掐断 |
| `python3 tools/sim.py ai_cluster` | [DIST-24](./24-ai-cluster-distributed-algorithms.md) | Ring/Tree、慢卡、DiLoCo 与 Prefix | 4096 卡 16MB：Ring `123.49ms` vs Tree `1.10ms`；慢卡拖慢 `44.8%`；DiLoCo 压 `500×`；Prefix 命中 `44.1%→95.2%` | 万卡同步被延迟项与极值慢卡夹击，推理需亲和路由配合背压 |

若团队需要真正修改或自研生产级协议，验证必须从单机玩具仿真升级为工业级「验钞三步曲」流水线。

![分布式系统上线前的「验钞三步曲」：TLA+ 查协议 → DST 查代码 → Jepsen 查部署](assets/19-selection-atlas/fig-06.svg)

三道门禁分别守住三层互不重叠的故障域：第一步用 TLA+ / PlusCal 穷举协议状态空间，在写生产代码前消灭需要十几步罕见交错才会触发的脑裂设计；第二步用确定性仿真测试（DST）接管随机源、虚拟时钟与网络磁盘 I/O，在单线程 CI 里一晚上跑完十年高密度故障并保证按种子 100% 复现 [[25]](https://dl.acm.org/doi/10.1145/3448016.3457559)；第三步用 Jepsen / Maelstrom 在真实 Linux 内核、文件系统与 NTP 环境里注入非对称分区、`kill -9` 与时钟回拨，并用 Knossos / Porcupine 检验黑盒观测历史 [[26]](https://jepsen.io/)。只有协议模型、确定性代码与真实环境三张验钞单全部过关，分布式系统才真正配得上接管核心生产流量。

---

## 参考文献

[1] Leslie Lamport, Time, Clocks, and the Ordering of Events in a Distributed System, Communications of the ACM 21(7):558–565, 1978 [https://lamport.azurewebsites.net/pubs/time-clocks.pdf](https://lamport.azurewebsites.net/pubs/time-clocks.pdf)

[2] K. Mani Chandy, Leslie Lamport, Distributed Snapshots: Determining Global States of Distributed Systems, ACM TOCS 3(1), 1985 [https://doi.org/10.1145/214451.214456](https://doi.org/10.1145/214451.214456)

[3] Michael J. Fischer, Nancy A. Lynch, Michael S. Paterson, Impossibility of Distributed Consensus with One Faulty Process, JACM 32(2), 1985 [https://doi.org/10.1145/3149.214121](https://doi.org/10.1145/3149.214121)

[4] Cynthia Dwork, Nancy Lynch, Larry Stockmeyer, Consensus in the Presence of Partial Synchrony, JACM 35(2), 1988 [https://doi.org/10.1145/42282.42283](https://doi.org/10.1145/42282.42283)

[5] Seth Gilbert, Nancy Lynch, Brewer's Conjecture and the Feasibility of Consistent, Available, Partition-Tolerant Web Services, ACM SIGACT News 33(2), 2002 [https://doi.org/10.1145/564585.564601](https://doi.org/10.1145/564585.564601)

[6] Daniel J. Abadi, Consistency Tradeoffs in Modern Distributed Database System Design: CAP is Only Part of the Story, IEEE Computer 45(2), 2012 [https://doi.org/10.1109/MC.2012.33](https://doi.org/10.1109/MC.2012.33)

[7] Leslie Lamport, Paxos Made Simple, ACM SIGACT News 32(4):51–58, 2001 [https://lamport.azurewebsites.net/pubs/paxos-simple.pdf](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)

[8] Brian M. Oki, Barbara H. Liskov, Viewstamped Replication: A New Primary Copy Method to Support Highly-Available Distributed Systems, ACM PODC 1988 [https://doi.org/10.1145/62546.62549](https://doi.org/10.1145/62546.62549)

[9] Flavio Paiva Junqueira, Benjamin C. Reed, Marco Serafini, Zab: High-performance broadcast for primary-backup systems, IEEE/IFIP DSN 2011 [https://doi.org/10.1109/DSN.2011.5958223](https://doi.org/10.1109/DSN.2011.5958223)

[10] Iulian Moraru, David G. Andersen, Michael Kaminsky, There Is More Consensus in Egalitarian Parliaments, ACM SOSP 2013 [https://doi.org/10.1145/2517349.2517350](https://doi.org/10.1145/2517349.2517350)

[11] Diego Ongaro, John Ousterhout, In Search of an Understandable Consensus Algorithm (Extended Version), USENIX ATC 2014 [https://raft.github.io/raft.pdf](https://raft.github.io/raft.pdf)

[12] Siyuan Zhou, Shuai Mu, Fault-Tolerant Replication with Pull-Based Consensus in MongoDB, USENIX NSDI 2021 [https://www.usenix.org/conference/nsdi21/presentation/zhou](https://www.usenix.org/conference/nsdi21/presentation/zhou)

[13] Heidi Howard, Dahlia Malkhi, Alexander Spiegelman, Flexible Paxos: Quorum Intersection Revisited, OPODIS 2016 [https://doi.org/10.4230/LIPIcs.OPODIS.2016.25](https://doi.org/10.4230/LIPIcs.OPODIS.2016.25)

[14] Alexandre Verbitski et al., Amazon Aurora: Design Considerations for High Throughput Cloud-Native Relational Databases, ACM SIGMOD 2017 [https://doi.org/10.1145/3035918.3056101](https://doi.org/10.1145/3035918.3056101)

[15] David Karger et al., Consistent Hashing and Random Trees: Distributed Caching Protocols for Relieving Hot Spots on the World Wide Web, ACM STOC 1997 [https://dl.acm.org/doi/10.1145/258533.258660](https://dl.acm.org/doi/10.1145/258533.258660)

[16] Giuseppe DeCandia et al., Dynamo: Amazon's Highly Available Key-value Store, ACM SOSP 2007 [https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)

[17] Maurice P. Herlihy, Jeannette M. Wing, Linearizability: A Correctness Condition for Concurrent Objects, ACM TOPLAS 1990 [https://cs.brown.edu/~mph/HerlihyW90/p463-herlihy.pdf](https://cs.brown.edu/~mph/HerlihyW90/p463-herlihy.pdf)

[18] Marc Shapiro, Nuno Preguiça, Carlos Baquero, Marek Zawirski, Conflict-Free Replicated Data Types, SSS 2011 [https://inria.hal.science/inria-00609399/document](https://inria.hal.science/inria-00609399/document)

[19] Jim Gray, Notes on Data Base Operating Systems, LNCS 60, Springer, 1978 [https://doi.org/10.1007/3-540-08755-9_9](https://doi.org/10.1007/3-540-08755-9_9)

[20] James C. Corbett et al., Spanner: Google's Globally-Distributed Database, USENIX OSDI 2012 [https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf](https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf)

[21] Sandeep S. Kulkarni et al., Logical Physical Clocks and Consistent Snapshots in Globally Distributed Databases, OPODIS 2014 [https://cse.buffalo.edu/tech-reports/2014-04.pdf](https://cse.buffalo.edu/tech-reports/2014-04.pdf)

[22] Martin Kleppmann, How to do distributed locking, 2016 [https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)

[23] Abhinandan Das, Indranil Gupta, Ashish Motivala, SWIM: Scalable Weakly-consistent Infection-style Process Group Membership Protocol, IEEE/IFIP DSN 2002 [https://www.cs.cornell.edu/projects/Quicksilver/public_pdfs/SWIM.pdf](https://www.cs.cornell.edu/projects/Quicksilver/public_pdfs/SWIM.pdf)

[24] Maofan Yin, Dahlia Malkhi, Michael K. Reiter, Guy Golan Gueta, Ittai Abraham, HotStuff: BFT Consensus with Linearity and Responsiveness, ACM PODC 2019 [https://arxiv.org/abs/1803.05069](https://arxiv.org/abs/1803.05069)

[25] Jingyu Zhou et al., FoundationDB: A Distributed Unbundled Transactional Key Value Store, ACM SIGMOD 2021 [https://dl.acm.org/doi/10.1145/3448016.3457559](https://dl.acm.org/doi/10.1145/3448016.3457559)

[26] Kyle Kingsbury, Jepsen: Distributed Systems Safety Research [https://jepsen.io/](https://jepsen.io/)

---

[上一篇：DIST-18 分布式算法的验钞机](./18-verification-testing.md) ｜ [目录](./README.md) ｜ [前沿番外起点：DIST-20 对象存储原生共识](./20-zero-disk-object-store-consensus.md)
