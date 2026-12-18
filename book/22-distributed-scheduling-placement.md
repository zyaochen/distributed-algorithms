# DIST-22｜前沿番外｜分布式调度与容灾放置：从 Borg、DRF 到多故障域约束求解

> 在分布式的世界里，共识协议决定了「多个副本如何对齐同一份状态」，而调度与容灾放置决定了「这些容器和副本究竟该落在哪几台物理机上」。看似只是选机器的派活动作，一旦放到万台宿主机、十万级短任务与跨可用区多副本的真实战场，立刻暴露出组合优化、并发控制、多维公平与故障域隔离四重撕裂。读完本章，你能从架构演进、主导资源公平（DRF）数学机制、二选一幂律与多故障域组合概率出发，看穿 Borg、Omega、Mesos、Sparrow、Kubernetes、Ceph CRUSH 与 TiKV PD 背后的设计取舍，并给计算与存储集群挑出稳妥的调度底座。

## 核心结论

- **分布式调度本质上是动态超图上的在线多维装箱与约束求解**：它既要在 CPU、内存、GPU、网卡、盘型等多个维度同时做向量装箱（Vector Bin Packing），又要实时守住亲和性、反亲和性、污点容忍与跨可用区等拓扑硬约束。单锁中心调度器在毫秒级海量短任务面前会被队头阻塞压垮，而草率拆成去中心化后又会滋生并发超卖、资源碎片化与容灾拓扑静默破坏三大恶果。
- **调度器架构历经四代演化，核心矛盾始终是「全局视图质量」与「并发决策吞吐」的拉锯**：从 Monolithic 单体中心（Borg / Kubernetes `kube-scheduler` 的 Filter+Score 管线）[[1]](https://doi.org/10.1145/2741948.2741964) [[11]](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/)，到 Two-Level 两级悲观资源协商（Mesos Offer）[[4]](https://www.usenix.org/conference/nsdi11/mesos-platform-fine-grained-resource-sharing-data-center)，再到 Shared-State 乐观并发共享状态（Omega / Nomad）[[3]](https://doi.org/10.1145/2465351.2465386) [[16]](https://developer.hashicorp.com/nomad/docs/concepts/architecture)，最后分化出 Fully Distributed 随机批采样与晚绑定（Sparrow）[[6]](https://doi.org/10.1145/2517349.2522716) 以及 Flow-Based 全局最小费用最大流求解（Quincy / Firmament）[[8]](https://doi.org/10.1145/1629575.1629601) [[9]](https://www.usenix.org/conference/osdi16/technical-sessions/presentation/gog)。没有哪一代能通吃所有负载，工业生产往往在同一集群里分层混用。
- **多维资源公平必须抛弃单维平分，转向主导资源公平（DRF）**：单维 Max-Min Fairness 在内存敏感型与算力敏感型混部集群里会直接失效甚至触发整池内存耗尽。UC Berkeley 提出的 DRF 通过拉齐每个租户最紧缺那一维的资源占比（Dominant Share），同时严格满足共享激励、防策略作弊、无嫉妒与帕累托最优四条经济学公理 [[5]](https://www.usenix.org/conference/nsdi11/dominant-resource-fairness-fair-allocation-multiple-resource-types)。
- **「二选一」采样以极小探测代价撬动指数级尾延迟塌缩**：在 200 机、2,000 任务的仿真中，纯随机放置（$`d=1`$）最深队列冲到 `17`（高出均值 70%）；仅仅多看一台变成 Power of Two Choices（$`d=2`$），最深队列骤降至 `12`；叠加 Sparrow 批采样（$`d=4`$）进一步逼近全局神谕下界 `10` [[6]](https://doi.org/10.1145/2517349.2522716) [[7]](https://doi.org/10.1109/71.963420)。用极小通信成本换取近乎全局最优的排队尾部，是去中心化短任务调度成立的数学根基。
- **无故障域感知的随机副本放置等于裸奔容灾**：在 3 个可用区（AZ）、每区 4 台宿主机的 12 机集群里随机放 3 副本，至少 2 个副本撞进同一可用区的理论概率高达 $`70.9\%`$（仿真 500 次实测 `71.4%`），一旦整区断电将直接打掉共识组的 $`2/3`$ 多数派。存储系统必须依赖 Ceph CRUSH 的层级伪随机拓扑树 [[14]](https://doi.org/10.1145/1188455.1188582) 或 TiKV PD / CockroachDB 的约束均衡器 [[17]](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf) [[18]](https://doi.org/10.1145/3318464.3386134)，计算服务则须借 Kubernetes `TopologySpreadConstraints` 把 `maxSkew` 焊死在 Filter 阶段 [[13]](https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/)。

---

## 在线超图上的多维装箱：单锁崩溃与去中心化乱局

前面二十一章里，我们一路解决了物理时钟漂移、共识协议、分片路由、跨库事务、租约栅栏、成员探活乃至微秒级 RDMA 硬件加速。可只要真正接手一座几千台物理机起步的生产集群，很快就会碰上一道在共识论文里鲜少提及、却天天决定业务生死的基础难题：一个新提交的容器实例、一批刚切出来的 Serverless 函数，或者一个需要重建的三副本 Raft 分片，究竟该放到集群里的哪几台机器上？

从组合优化的视角看，集群调度是在高速变化超图上的「在线多维向量装箱与约束满足问题（Online Multi-Dimensional Vector Bin Packing with Constraints）」。每台物理机代表一个包含 CPU 核数、内存带宽、显存、NVMe 盘位、PCIe 拓扑、端口段、机架电源域与可用区标签的多维资源向量；每个待放置任务或副本同样附带一长串硬约束与软偏好——比如必须落在特定 GPU 机型、严禁与同服务其他副本共享机架电源、尽量紧挨输入数据块以省跨机架流量、资源紧缺时允许驱逐低优批处理任务。即便所有任务提前已知、机器永不宕机，二维以上的多维装箱也早已是 NP-Hard 问题；更严峻的是，真实集群里的任务逐毫秒随机涌入，机器随时失联，热点 QPS 每秒漂移，调度器必须在几毫秒到几十毫秒的预算内给出一个「足够好、绝不违背硬约束、且不会引发雪崩」的落点。

围绕这个难题，工程界在过去二十年里接连撞上了两堵截然相反却同样惨烈的墙。

第一堵墙叫「单锁中心吞吐悬崖」。早期集群管理器（包括初代 Borg、Hadoop JobTracker 与早期 Kubernetes）都默认把全集群状态收拢在单个主节点的内存里，用一个中心调度循环按顺序为任务打分选点。这套设计管理长稳态在线服务时运转得非常体面：一个微服务实例一跑就是数天甚至数月，全集群每秒新增调度请求不过几十到几百个，中心调度器从容地把全网拓扑和资源余量摸得一清二楚，能算出极高的装箱率与严密的跨区排布。可一旦大数据批处理、交互式 SQL 引擎（如 Spark、Presto）和 Serverless 函数计算杀进集群，画风瞬间突变：单个查询拆出几千个生命周期仅 100 毫秒的短任务，全集群调度速率飙升到每秒数万乃至数十万次。此时单锁中心调度器里哪怕一次遍历 10,000 台机器做评分只要 50 毫秒，单线程吞吐上限也被锁死在每秒 20 个任务；任务真正执行只需 100 毫秒，在中心锁外面光排队就排了十几秒，系统彻底丧失交互性 [[6]](https://doi.org/10.1145/2517349.2522716)。

既然中心锁成了瓶颈，工程师的自然反射便是拆成多套独立调度器并行派活，甚至彻底去掉中心。结果一脚踩进第二堵墙——「去中心化并发乱局」。当几十个彼此不知情的调度器拿着略有滞后的负载快照同时往同一批「看起来最空」的物理机塞任务时，三场灾难接踵而至：

1. **惊群冲突与双重超卖**：某台大内存机器刚腾出 64 GB 空闲空间，三台并发调度器同时看到它最空，各自塞进一个 48 GB 的任务。三个任务同时落地，机器瞬间触发 OOM Killer，连带把上面原本安稳运行的高优在线服务一起拖垮。
2. **资源碎片与大规格饥饿**：去中心化调度器只顾着把小任务塞进最快响应的机器，很快把每台物理机的 CPU 或内存啃成支离破碎的边角料。全集群明明还剩 30% 的总空闲资源，但任何一个需要「32 核 + 128 GB + 整卡 GPU」的大规格任务却在全网找不到一台放得下的完整机器，陷入永久 Pending 饥饿。
3. **容灾拓扑被静默破坏**：两个并发放置决策在彼此不可见的情况下，分别把同一套三副本存储组的 Replica-1 和 Replica-2 放进了 `AZ-0` 下的不同机架。平时监控面板一片绿灯，直到某天 `AZ-0` 断电，该分片瞬间丢掉 $`2/3`$ 多数派彻底停写，事后复盘才发现容灾底线早在几个月前的一次并发扩容里就被悄悄击穿。

![分布式调度四代演进：从单锁中心、两级悲观到乐观并发、去中心化采样与全局流网络](assets/22-distributed-scheduling-placement/fig-01.svg)

过去二十年间分布式调度与放置算法的整部演化史，正是围绕如何在这两堵墙之间凿出一条生路展开的：既要拿到逼近全局视图的装箱率与零破绽的故障域安全，又要扛得住万台宿主机和十万级并发请求的吞吐冲击。

---

## 调度架构的四代演进：在全局视野与并发吞吐之间走钢丝

在 2013 年 Google 发表的经典论文《Omega》里，作者 Malte Schwarzkopf 与 John Wilkes 第一次给纷繁复杂的集群调度器画出了清晰的谱系分类：单体式（Monolithic）、两级式（Two-Level）与共享状态乐观并发式（Shared-State）[[3]](https://doi.org/10.1145/2465351.2465386)。随后 UC Berkeley 的 Sparrow 把去中心化采样推向极端 [[6]](https://doi.org/10.1145/2517349.2522716)，而 Microsoft Quincy 与剑桥 Firmament 则把全局最小费用最大流求解拉进生产可用门槛 [[8]](https://doi.org/10.1145/1629575.1629601) [[9]](https://www.usenix.org/conference/osdi16/technical-sessions/presentation/gog)，完整的四代架构版图由此拼齐。

### 第一代：Monolithic 单体中心调度（Borg 与 Kubernetes）

单体调度器的哲学非常直接：整个集群只有一套逻辑上统一的调度核心，独占一份全集群机器资源与任务状态的内存视图。Google 从 2003 年前后起在内部运转的 Borg，以及后来脱胎于 Borg 经验的开源 Kubernetes `kube-scheduler`，都属于这一代最杰出的代表 [[1]](https://doi.org/10.1145/2741948.2741964) [[11]](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/)。

为了让单逻辑调度器同时驾驭复杂约束与大集群规模，Borg 和 Kubernetes 都将调度决策拆解成标准的两阶段管线：

1. **可行性过滤（Feasibility Checking / Filter）**：拿着待调度任务的硬约束清单（资源请求、节点标签、端口冲突、污点容忍、跨故障域分布上限），逐台筛选物理机，一票否决所有不达标节点，产出可行节点子集 $`V_{\text{feasible}}`$。
2. **打分优选（Scoring / Score）**：对筛选出的可行节点，按一组可配置的软偏好函数逐一打分加权求和——例如偏向打散负载防单点热的 Spread（最空优先），偏向塞紧整机腾出大片空地的 Bin-Packing（最紧优先），以及 Borg 标志性的 E-PVM（Enhanced Parallel Virtual Machine）与 Best-Fit 混合评分策略 [[1]](https://doi.org/10.1145/2741948.2741964)。

这套两阶段模型在百台规模下无可挑剔，一旦集群扩张到 5,000 乃至 10,000 台宿主机，全量遍历立刻撞墙：哪怕单台机器只耗时 20 微秒，单次调度扫满全集群也要 200 毫秒，每秒连 5 个容器都放不完。为此，Borg 与 Kubernetes 各自打磨出三把核心加速手术刀 [[1]](https://doi.org/10.1145/2741948.2741964) [[12]](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduler-perf-tuning/)：

- **等价类合并（Equivalence Classes）与评分缓存（Score Caching）**：生产作业常一次提交几百个镜像、规格与亲和性完全一致的副本。归入同一等价类后，只要集群未发生影响该类约束的节点变更，后续副本无需重算可行性与历史分值，直接复用缓存并剔除已满节点。
- **放松随机采样（Relaxed Randomization）**：与其死磕全集群找绝对第一名，不如按随机顺序或轮转游标扫描机器，一旦凑齐固定比例的可行节点（如 10% 或 500 台），立刻中止 Filter 进入 Score，在局部样本里挑最高分。Borg 实测表明，这一招将单次调度耗时砍掉数倍，放置质量却与全量扫描几乎无异 [[1]](https://doi.org/10.1145/2741948.2741964)。
- **决策与落盘异步解耦（Optimistic Binding）**：Kubernetes `kube-scheduler` 将调度拆分为同步串行的 `Scheduling Cycle` 和异步并发的 `Binding Cycle`。选定目标节点后，先通过 `Reserve` 插件在本地内存缓存乐观预扣资源，再把耗时的 API Server 持久化写入（`Bind`）交给后台协程异步落盘，主循环零等待捞取下一个 Pending Pod [[11]](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/)。

即便加上这三把刀，第一代单体架构仍有一块硬骨头：当同一座集群要同时混跑在线服务、Spark、MPI 与深度学习训练时，各框架对调度语义的需求迥异（在线服务重容灾防漂移，MPI 要 Gang Scheduling 全员同时启动防死锁，MapReduce 要贴近本地 HDFS 数据块）。把所有逻辑塞进同一个单体代码库，研发迭代与稳定性测试很快会陷入泥潭。

### 第二代：Two-Level 两级悲观资源协商（Mesos 与 YARN）

为把底层资源切分与上层作业语义彻底解耦，UC Berkeley AMPLab 在 2011 年发布了 Apache Mesos [[4]](https://www.usenix.org/conference/nsdi11/mesos-platform-fine-grained-resource-sharing-data-center)，随后 Hadoop 社区也在 2013 年推出思路相近的 YARN [[19]](https://doi.org/10.1145/2523616.2523633)。

Mesos 采用「两级调度 + 资源提议（Resource Offers）」模型：第一级底层 Master 不关心上层业务语义，只追踪物理机空闲资源，按公平算法（默认 DRF）算出轮到哪个框架拿资源，把一批空闲机器打包成 `Resource Offer` 推送出去；第二级上层各框架自带的 Scheduler 收到 Offer 后，结合自身数据局部性或容灾约束决定接受哪些机器、启动哪些任务，再将剩余资源 `Decline` 退还给 Master。

这套两级架构让企业第一次无需把 Hadoop、Spark 与 Storm 切分成孤立物理池，但在生产规模放大后，其悲观锁（Pessimistic Locking）缺陷迅速暴露 [[3]](https://doi.org/10.1145/2465351.2465386)：一份空闲资源被打包发给框架 A 后、直到框架 A 回复前，必须被 Master 锁定，对其他框架完全隐身。这直接催生三个棘手痛点：

1. **资源扣留（Resource Hoarding）与慢框架拖累**：只要某个框架响应迟钝，或者为了凑齐 Gang Scheduling 的整机群而故意攥着刚收到的 20 台机器 Offer 迟迟不放，这批空闲算力就被硬锁在半空，其他短任务框架只能眼看资源空转。
2. **局部视野盲区**：任何框架每次只能见到 Master 塞给它的那一小把 Offer，永远看不到全集群完整拓扑。需要跨全网评估抢占或严格跨机架打散的长稳态服务，靠守株待兔等 Offer 的延迟与失败率都极难控制。
3. **大规格饥饿**：多个短任务框架高频切走小块 Offer 后，整机迅速碎片化，大规格长服务等来的全是零散残片。Mesos 后期被迫叠加 Offer 超时回收、拒收过滤器与乐观 Offer 补丁缓解，仍难根除两级悲观模型的结构性割裂。

### 第三代：Shared-State 乐观并发调度（Google Omega 与 HashiCorp Nomad）

既然单体难扩展、两级悲观锁视野窄且互相卡锁，Google 团队在 EuroSys 2013 提出了第三条路——Omega：共享状态乐观并发调度（Shared-State Optimistic Concurrency Control）[[3]](https://doi.org/10.1145/2465351.2465386)。

Omega 把数据库领域的 MVCC 与乐观并发控制（见 [DIST-13](./13-distributed-transactions.md)）直接嫁接到了集群调度上：全集群权威状态存放在由 Paxos 保护的中心 Cell State 中；在线服务、批处理、MapReduce 等多套独立调度器各自在本地维护一份实时全量快照，均拥有 100% 全局视野，可并行求解复杂抢占与跨区拓扑；算好方案后直接向 Cell State 发起原子事务提交（底层类似带版本号校验的 CAS），只要目标机器资源槽位在决策窗口内未被别人抢先改写即告成功，若撞车则拉取最新增量状态，仅对冲突任务局部重算重试。

Omega 论文通过 Google 真实集群 trace 仿真回答了最关键的质疑：若事务锁粒度粗到锁定整台机器，高负载下冲突确实剧烈；但只要采用「增量细粒度冲突校验（Incremental Transactions）」，只校验目标机器剩余资源是否仍够放当前任务，即便集群利用率逼近 80% 以上、十余套调度器并发抢占，冲突重试率依然被稳稳压在极低水平，吞吐与延迟全面胜过两级悲观锁 [[3]](https://doi.org/10.1145/2465351.2465386)。

![并发调度冲突解剖：Mesos 悲观资源扣留 vs Omega 乐观重试 vs Sparrow 批采样晚绑定](assets/22-distributed-scheduling-placement/fig-02.svg)

Omega 的设计迅速在工业界落地生根：开源项目 HashiCorp Nomad 直接将 Omega 架构浓缩进单二进制引擎，内置 Raft 承载共享集群快照，多个 Evaluation Worker 并行读不可变内存快照算方案，再汇总到 Plan Queue 做乐观校验提交 [[16]](https://developer.hashicorp.com/nomad/docs/concepts/architecture)；而在 Google 内部，Omega 的解耦状态库与乐观并发机制最终被反向吸收进演进后的下一代 Borg 主干中 [[1]](https://doi.org/10.1145/2741948.2741964) [[2]](https://doi.org/10.1145/3342195.3387517)。

### 第四代：去中心化随机采样（Sparrow）与全局流网络（Quincy / Firmament）

2013–2016 年间，在两个相反极端需求的牵引下，第四代调度分化出两极路线：一端把吞吐与延迟卷到毫秒级，另一端把全局解质量卷到数学最优。

先看极速短任务那一端——UC Berkeley 在 SOSP 2013 发表的 Sparrow [[6]](https://doi.org/10.1145/2517349.2522716)。当大规模交互式数据分析集群每秒涌入数百万个仅耗时 100 毫秒的微任务时，哪怕 Omega 的中心 Paxos 状态库也会被海量 CAS 写入彻底打穿。Sparrow 干脆彻底去掉中心状态库，让数百个无状态调度器直接向物理机 Node Monitor 发轻探测，靠三项精妙算法把尾延迟压近全局最优：

1. **二选一幂律（The Power of Two Choices，$`d=2`$）**：Michael Mitzenmacher 在 2001 年证明了经典的随机球盒定理 [[7]](https://doi.org/10.1109/71.963420)：把 $`n`$ 个任务纯随机扔进 $`n`$ 台机器（$`d=1`$），最倒霉机器的最大队列深度随 $`\Theta\left(\frac{\ln n}{\ln\ln n}\right)`$ 增长；只要每次多看一台——随机抽 $`d=2`$ 台机器并选队列更短者——最深队列立刻指数塌缩到 $`\Theta\left(\frac{\ln\ln n}{\ln 2}\right)`$。而再从 $`d=2`$ 往 $`d=4`$ 加探测数，只带来分母从 $`\ln 2`$ 换到 $`\ln d`$ 的边际微调。仅凭 2 次极其廉价的随机探测，即可吃下全局视图 80% 以上的削峰红利。
2. **批采样（Batch Sampling）**：大数据作业的一个 Stage 往往包含整批 $`m`$ 个同构并发任务，Stage 完工耗时取决于最慢长尾。Sparrow 将整批 $`m`$ 个任务合并决策：一次随机探测 $`d \cdot m`$ 台机器（常取 $`d=2`$），把回报队列深度统一排序后挑出最轻闲的 $`m`$ 台机器，跨任务共享探测信息进一步削平尾延迟 [[6]](https://doi.org/10.1145/2517349.2522716)。
3. **晚绑定（Late Binding）**：探测瞬间看到的队列长度可能因慢任务或并发调度器撞车而迅速失真。Sparrow 干脆不在探测期绑死任务，而是往随机抽出的 $`d \cdot m`$ 台机器本地预约队列里同时投递轻量占位凭证（Reservation）；哪台机器真正干完手头的活、空出真实 CPU 槽位，就主动反向回调调度器 `Pull` 领走一个尚未执行的任务，全批 $`m`$ 个任务领完后多余凭证自动作废。「谁先空手谁来领活」彻底消灭了队列估算误差与并发探测撞车。

微软研究院在 OSDI 2014 发表的 Apollo 则走了折中路线：面向单日数十亿任务的超大规模批处理集群，Apollo 允许各作业独立并发调度，同时聚合一份松弛一致的全局机器等待时间估测矩阵，辅以机器端延迟修正队列对抗状态陈旧 [[10]](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/boutin)。

再看另一极——全局流网络调度（Flow-Based Scheduling），代表作是 Microsoft Research 的 Quincy（SOSP 2009）[[8]](https://doi.org/10.1145/1629575.1629601) 与剑桥大学的 Firmament（OSDI 2016）[[9]](https://www.usenix.org/conference/osdi16/technical-sessions/presentation/gog)。逐任务贪心打分算不清「抢占机器 X 上的低优任务腾位给本地数据就在 X 上的新任务 Z 是否全局更划算」，而 Quincy 将整个集群调度精准映射为有向带权流网络上的最小费用最大流（Min-Cost Max-Flow，MCMF）问题：任务作为发出 1 单位流量的源点，物理机、机架与全局聚合节点作为中间网络，汇点吸收落地流量；边容量刻画机器槽位与公平配额，边费用则把数据本地读取、跨机架通信、抢占迁移惩罚与短暂排队等待统一度量到同一把标尺上。一次 MCMF 求解即可吐出兼顾局部性、公平性与迁移代价的数学全局最优解。Quincy 的致命伤是在 2,500 机规模下全图重算需耗数秒；七年后 Firmament 引入增量残量网络松弛求解（Incremental Cost-Scaling / Relaxation），在 12,500 台模拟 Google 机器规模下把全局求解延迟压进亚秒级，让流网络调度首次跨过超大规模生产门槛 [[9]](https://www.usenix.org/conference/osdi16/technical-sessions/presentation/gog)。

![工业调度管线与并发提交状态机：从 Filter/Score 采样到乐观绑定与退避重试](assets/22-distributed-scheduling-placement/fig-05.svg)

观察图中融合 Kubernetes Scheduling Framework 与 Omega/Nomad 乐观并发思想的现代工业状态机：用 `Filter` 死守硬约束底线，用采样截断砍掉 $`O(N)`$ 扫描，用 `Reserve` 内存乐观预留配合异步 `Bind` 与 `BackoffQ` 退避释放并发红利，当今主流调度器早已把四代精华融为一炉。

---

## 多维资源公平：为什么 Max-Min 失效，而 DRF 守住四条黄金性质

理顺了并发选机的架构演进，紧接着撞上的第二个核心算法难题是「多租户混部时，怎么算才叫公平」。

当集群里只有单维资源（如网络带宽或单核 CPU 时间片），计算机科学早有公认标尺——最大最小公平（Max-Min Fairness）：像给高低不同的水杯同步注水，小杯满则停、余水平分给未满者，保证所有受限租户拿到的资源份额严格一致。可真实数据中心机器永远同时捆绑着 CPU、内存、本地盘 IOPS、网卡带宽与 GPU 显存。异构混部集群里，内存数据库疯狂吃内存、几乎不耗 CPU，视频转码则是纯 CPU 吞噬兽、内存占比极低。把单维 Max-Min 硬套进多维资源池，公平性立刻崩盘。

### 一个数字算例看穿单维平分的死穴

【示意】假设有一座总容量 `90 CPU`、`180 GB RAM` 的共享集群（与后文 `tools/sim.py scheduling` 真实参数一致），两个需求源源不断的租户同时提交任务：

- **用户 A（内存密集型）**：单任务需要 `(1 CPU, 4 GB)`，占全池 `1/90 = 1.11% CPU` 与 `4/180 = 2.22% 内存`，瓶颈维度在内存。
- **用户 B（算力密集型）**：单任务需要 `(3 CPU, 1 GB)`，占全池 `3/90 = 3.33% CPU` 与 `1/180 = 0.56% 内存`，瓶颈维度在 CPU。

拿几种直觉上的「朴素公平」方案一试便知破绽：

1. **按单维 CPU 平分**：各分 45 核。用户 A 跑满 45 个任务瞬间吃掉 `45 × 4 = 180 GB` 全部内存，用户 B 攥着 45 核 CPU 却连 1 GB 内存都拿不到，可运行任务数为 0，直接被饿死。
2. **按任务个数平分**：设每人跑 $`k`$ 个任务，由 $`k + 3k \le 90`$ 得 $`k = 22`$。用户 A 得 `(22 CPU, 88 GB)`，主导内存占比仅 `48.9%`；用户 B 得 `(66 CPU, 22 GB)`，主导 CPU 占比高达 `73.3%`。用户 A 完全有理由退群单干：若把物理机直接对半切分，自己独占 `(45 CPU, 90 GB)` 还能稳跑 `22.5` 个任务，共享完反倒吃亏，且全池白白浪费了 2 核 CPU 与 70 GB 内存。
3. **资产公平（Asset Fairness）**：给 CPU 和内存定一个名义汇价按总价平分。一旦名义定价与某租户真实稀缺维度错位，该租户拿到的任务数仍可能低于静态切分 $`1/n`$ 单干的下限，直接破坏共享激励 [[5]](https://www.usenix.org/conference/nsdi11/dominant-resource-fairness-fair-allocation-multiple-resource-types)。

### DRF：拉平主导资源份额的渐进注水法

2011 年，UC Berkeley 的 Ali Ghodsi、Matei Zaharia、Benjamin Hindman、Scott Shenker 与 Ion Stoica 等人在 NSDI 发表里程碑论文《Dominant Resource Fairness: Fair Allocation of Multiple Resource Types》[[5]](https://www.usenix.org/conference/nsdi11/dominant-resource-fairness-fair-allocation-multiple-resource-types)，只引入两个极简定义便终结了这场争论：

- **主导资源（Dominant Resource）**：对于单任务需求向量 $`\mathbf{d}_i = (d_{i,1}, \dots, d_{i,m})`$ 与集群总容量向量 $`\mathbf{C} = (C_1, \dots, C_m)`$，归一化占比最大的那一维即为租户 $`i`$ 的主导资源：

$$r_i^* = \arg\max_{r \in \{1,\dots,m\}} \frac{d_{i,r}}{C_r}$$

- **主导份额（Dominant Share）**：若租户 $`i`$ 当前已获资源向量 $`\mathbf{u}_i = (u_{i,1}, \dots, u_{i,m})`$，其主导份额为所有维度上已占全池比例的最大值：

$$s_i = \max_{r \in \{1,\dots,m\}} \frac{u_{i,r}}{C_r}$$

DRF 的调度规则极其干净：将单维 Max-Min 的注水对象替换为每个租户各自的主导份额 $`s_i`$。每当集群有空余资源，调度器永远把下一个任务发给当前 $`s_i`$ 最小的活跃租户，循环渐进注水直到任一维资源再也塞不下任何租户的下一个任务为止。

套回 `90 CPU / 180 GB` 算例，设用户 A 得 $`x`$ 个任务、用户 B 得 $`y`$ 个任务。用户 A 的主导份额 $`s_A = 4x/180 = x/45`$，用户 B 的主导份额 $`s_B = 3y/90 = y/30`$。令二者齐平并逼近容量边界：

$$\begin{cases} \dfrac{x}{45} = \dfrac{y}{30} \implies 2x = 3y \\[6pt] x + 3y \le 90 \quad (\text{CPU 上限}) \\[4pt] 4x + y \le 180 \quad (\text{RAM 上限}) \end{cases}$$

将 $`x = 1.5y`$ 代入两条约束，CPU 上限给出 $`4.5y \le 90 \implies y \le 20`$，内存上限给出 $`7y \le 180 \implies y \le 25.7`$。瓶颈率先触及 CPU 边界，唯一最优解立现：$`y = 20,\; x = 30`$。核对分配结果：用户 A 获 30 任务（`30 CPU, 120 GB`，主导份额 `0.667`），用户 B 获 20 任务（`60 CPU, 20 GB`，主导份额 `0.667`），集群总 CPU 打满 `100.0%`、内存达到 `77.8%`。

![多维资源公平分配对比：DRF 如何在 90 CPU / 180 GB 集群将主导份额严格拉平在 0.667](assets/22-distributed-scheduling-placement/fig-03.svg)

### 为什么这四条经济学性质缺一不可

DRF 被 Mesos、YARN 及新一代云原生多租户配额系统奉为基石，在于它同时守住了四条缺一不可的黄金公理 [[5]](https://www.usenix.org/conference/nsdi11/dominant-resource-fairness-fair-allocation-multiple-resource-types)：

1. **共享激励（Sharing Incentive）**：$`n`$ 租户共享时，每人主导份额绝不低于静态平分单干的 $`1/n`$。上例里两人单干上限都是 `50%`，加入 DRF 共享池后双双涨到 `66.7%`，互补型业务把彼此闲置维度换成了真实增量算力。
2. **防策略作弊（Strategy-Proofness）**：租户无法通过虚报非主导资源需求占便宜。若用户 A 把 `(1 CPU, 4 GB)` 虚报成 `(2 CPU, 4 GB)`，其主导份额不会减少，虚报过头反会让主导份额跳涨、在注水队列里提前受限，从机制上根除虚报博弈。
3. **无嫉妒（Envy-Freeness）**：没有任何租户真心愿与别人互换资源包。用户 A 若换走用户 B 的 `(60 CPU, 20 GB)`，按 `(1 CPU, 4 GB)` 只能跑 5 个任务（远不如自己的 30 个）；用户 B 若换走 `(30 CPU, 120 GB)`，按 `(3 CPU, 1 GB)` 也只能跑 10 个任务（远不如自己的 20 个）。
4. **帕累托最优（Pareto Efficiency）**：注水一直推进到至少一维物理资源完全饱和（上例中 90 CPU 跑满 100.0%），不削减他人份额已不可能凭空挤出任何新任务。

将 DRF 搬进真实生产同样有三条必须看清的工程边界：第一，面对整卡 GPU、NUMA 绑定等不可分大规格任务，需结合加权 DRF（按付费权重 $`w_i`$ 比较 $`s_i / w_i`$）与有限度回填调度防止队头卡死；第二，长稳态在线服务占据整池后，DRF 需配合显式抢占驱逐（Preemption）或等待任务自然周转才能拉回均衡；第三，真实容器水位随早晚高峰剧烈波动，Google Borg 在公平配额之上进一步叠加了基于历史 P99 水位的资源回收与 Autopilot 自动缩容 [[1]](https://doi.org/10.1145/2741948.2741964) [[2]](https://doi.org/10.1145/3342195.3387517)。

---

## 多故障域容灾放置与副本均衡：用组合数学和拓扑树兜住多数派

解决完计算任务的吞吐与公平，我们转向分布式系统里代价最高的一环——多故障域容灾放置与副本均衡。在 [DIST-06](./06-raft-design.md) 到 [DIST-08](./08-flexible-quorum-shared-log.md) 中，三副本共识组能容忍 1 个副本失效而不停写，但这一安全前提高度依赖物理失效独立性。一旦两个副本落在同一个机架或同一个可用区（AZ），一次机房市电切换或光缆中断就能瞬间打掉 $`2/3`$ 多数派，令服务全面停摆。

### 为什么朴素随机放置等于容灾裸奔：70.9% 的组合陷阱

假设集群横跨 3 个可用区、每区 4 台宿主机（共 12 机），若不做故障域感知，直接随机不放回抽取 3 台放 3 个副本，总组合数为 $`\binom{12}{3} = 220`$；而真正满足「每区恰好 1 副本」的安全组合数仅为 $`4 \times 4 \times 4 = 64`$。因此，至少 2 个副本撞进同一可用区的精确理论概率高达：

$$P_{\text{collision}} = 1 - \frac{64}{220} = \frac{156}{220} \approx 70.91\%$$

更反直觉的是，即便将集群扩容到每区 1,000 台（共 3,000 机），碰撞率非但不会下降，反而趋近更高的渐近极限：

$$\lim_{k \to \infty} \left(1 - \frac{k^3}{\binom{3k}{3}}\right) = 1 - \frac{3!}{3^3} = \frac{7}{9} \approx 77.78\%$$

换言之，在一个拥有 10,000 个三副本分片的集群里，若只靠无拓扑感知的随机放置或朴素一致性哈希（见 [DIST-09](./09-consistent-hashing-sharding.md)），随时会有超过 7,000 个分片处于「单 AZ 断电即丢多数派」的裸奔状态。

![多故障域容灾放置拓扑：朴素随机 71.4% 跨区碰撞 vs Ceph CRUSH 层级约束 0.0% 碰撞](assets/22-distributed-scheduling-placement/fig-04.svg)

为把这高达 `70.9%–77.8%` 的跨区碰撞率压死在 `0.0%`，存储与容器编排领域演化出三套硬核解法。

### 解法一：Ceph CRUSH——无中心查表的层级伪随机确定性算法

在存有数十亿对象的 PB/EB 级对象存储里，每次读写都去查中心元数据表会瞬间压垮控制面。2006 年 Sage Weil 等人在 SC 2006 提出 CRUSH（Controlled Replication Under Scalable Hashing），成为 Ceph RADOS 底座二十年的核心 [[14]](https://doi.org/10.1145/1188455.1188582)。

CRUSH 将数据分布与故障域隔离编译成纯确定性伪随机函数 `CRUSH(pg_id, cluster_map, rule) -> [osd_1, osd_2, osd_3]`。客户端仅凭本地缓存的轻量集群拓扑图（Cluster Map）即可零网络通信算出任意归置组（PG）的副本列表。它靠两件法宝同时守住跨区隔离与加权均匀：

1. **层级拓扑树与 `chooseleaf` 下钻规则**：Cluster Map 将物理设施建模为带权树 `Root -> AZ -> Rack -> Host -> OSD`。执行规则 `take root -> chooseleaf firstn 3 type az -> emit` 时，算法先在 `Root` 下按权重无放回抽取 3 个互不相同的 `AZ` 子树，再分别向每棵子树递归下钻穿过机架与宿主机，各自挑出 1 块健康 `OSD` 磁盘。若抽中宕机盘，仅在当前子树递增重试序号重新哈希，确保跨 AZ 碰撞率恒为 `0.0%` 且故障波及面最小 [[14]](https://doi.org/10.1145/1188455.1188582)。
2. **Straw2 桶与 Balancer `upmap` 纠偏**：CRUSH 用抽签桶（Straw Bucket）按权重挑选子项，但老版 Straw 桶计算缩放因子时耦合了兄弟节点的权重差，导致微调单机权重会连带翻转其他健康节点的稻草长短，引发大规模无谓数据搬迁风暴。Ceph 随后升级为 Straw2 桶，让每根稻草长度仅依赖「输入键哈希与自身权重」的独立对数函数 $`\ln(\text{hash}(x, i)) / w_i`$，根除连坐抖动。同时，针对伪随机统计涨落带来的 15%–25% 单盘水位方差（平均水位 75% 时最满盘已触及 95% 拒写线），Ceph Luminous 引入了 Balancer 模块 [[15]](https://docs.ceph.com/en/latest/rados/operations/balancer/)：在 `upmap` 模式下，Monitor 仅向 Cluster Map 写入少量 `pg-upmap-items` 例外覆写项，精准挪走过载盘上的少数 PG 同时严守原跨 AZ 约束，以「95% 无状态数学公式 + 5% 轻量例外表」的混合结构将磁盘方差压进 `1%` 以内。

### 解法二：Kubernetes Topology Spread Constraints——计算层的硬约束打散

早期 Kubernetes 的 `podAntiAffinity` 只能表达「每区最多 1 个」的二元互斥，面对 12 个无状态副本跨 3 AZ 的均匀铺开束手无策。Pod Topology Spread Constraints 用三个参数把拓扑均匀性写进硬不变量 [[13]](https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/)：`topologyKey` 指定故障域标签（如 `topology.kubernetes.io/zone`）；`maxSkew` 限制任意两故障域间副本数之差上限（`maxSkew: 1` 时 7 副本在 3 AZ 只能排成 `(3,2,2)`）；`whenUnsatisfiable` 设为 `DoNotSchedule` 则挂入硬性 `Filter` 阶段，宁可 Pending 报警也不允许静默破坏跨区均衡。工程实践中务必配合 `nodeTaintsPolicy: Honor` 与 `minDomains`，防止某个 AZ 整区故障打污点后，调度器因坏区副本数为 0 触发 `maxSkew` 限制而拒绝在剩余健康 AZ 扩容补齐容量。

### 解法三：TiKV PD 与 CockroachDB——动态状态约束均衡器与搬迁风暴防线

对象存储的 PG 流量近似均匀，但分布式事务数据库（TiKV / CockroachDB）的 Key-Range 分片天生冷热悬殊：一个 96 MB 的秒杀热分片可能扛着 50,000 QPS，旁边 500 个冷分片合计不到 10 QPS。纯静态伪随机函数挡不住多个热 Leader 撞在同一台物理机。

因此，TiKV 的中心大脑 PD（Placement Driver）[[17]](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf) 与 CockroachDB Rebalancer [[18]](https://doi.org/10.1145/3318464.3386134) 采用基于实时全量遥测的约束均衡器：存储节点周期上报各分片字节数与读写 QPS，PD 综合 Placement Rules（跨 AZ 硬规则）、容量与冷热多维指标动态调优——遇到 CPU 热点优先发零拷贝的 `TransferLeader` 毫秒级切主，遇到磁盘或写带宽瓶颈才走 `Add Learner → Snapshot → Promote Voter → Remove Old Peer` 四步安全换盘。更关键的是防范动态均衡器因过度灵敏引发搬迁风暴与乒乓空洞抖动，为此两者都强制焊死了四道护栏：滞后死区（负载差低于 5%–10% 不动手）、热度持续窗口与冷却期、按机限速的令牌桶（`store-limit` / `region-schedule-limit`）以及故障容忍静默期（如 `max-store-down-time` 默认 30 分钟，防止节点短暂重启误触发 TB 级重建）。

---

## 可复现仿真：量化验证二选一幂律、DRF 注水与跨区碰撞

本书配套仓库 `tools/sim.py` 内置了零第三方依赖的 `scheduling` 仿真子命令，用固定随机种子一次跑出本章最核心的三组量化对比实验：

```bash
python3 tools/sim.py scheduling
```

真实运行输出如下：

```json
{
  "placement_tail_200_machines_2000_tasks": {
    "random_d1": {
      "max_queue_depth": 17,
      "p99_queue_depth": 17,
      "mean_queue_depth": 10.0
    },
    "power_of_two_d2": {
      "max_queue_depth": 12,
      "p99_queue_depth": 12,
      "mean_queue_depth": 10.0
    },
    "sparrow_batch_d4": {
      "max_queue_depth": 11,
      "p99_queue_depth": 11,
      "mean_queue_depth": 10.0
    },
    "global_oracle": {
      "max_queue_depth": 10,
      "p99_queue_depth": 10,
      "mean_queue_depth": 10.0
    }
  },
  "drf_allocation_90cpu_180gb": {
    "user_a_tasks_1cpu_4gb": 30,
    "user_b_tasks_3cpu_1gb": 20,
    "user_a_dominant_share": 0.667,
    "user_b_dominant_share": 0.667,
    "cluster_cpu_util_pct": 100.0,
    "cluster_mem_util_pct": 77.8
  },
  "multi_az_3replica_500_trials": {
    "naive_random_az_collision_pct": 71.4,
    "az_constrained_collision_pct": 0.0
  }
}
```

逐组拆解这份实测数据背后的物理含义：

1. **200 机 2,000 任务队列尾深（`placement_tail_200_machines_2000_tasks`）**：理论绝对均匀均值与上帝视角 `global_oracle` 均为 `10.0`。纯随机 `random_d1` 最大队列与 P99 飙升至 `17`（尾部膨胀 +70%）；仅仅多探测 1 台启用 `power_of_two_d2`，最深队列骤降至 `12`（一次性砍掉 71.4% 的多余长尾）；继续翻倍到 `sparrow_batch_d4`，仅再微降 1 格至 `11`，距神谕 `10` 只差 1 步。`17 → 12 → 11 → 10` 的阶梯直观印证了二选一幂律的边际收益曲线：质变发生在 $`d=1 \to 2`$，这正是 Sparrow 生产默认取 $`d=2`$ 的数学依据 [[6]](https://doi.org/10.1145/2517349.2522716) [[7]](https://doi.org/10.1109/71.963420)。
2. **90 CPU / 180 GB 多维公平（`drf_allocation_90cpu_180gb`）**：离散逐任务模拟最终收敛在用户 A `(1 CPU, 4 GB)` 获 `30` 个任务、用户 B `(3 CPU, 1 GB)` 获 `20` 个任务，双方主导份额严格拉平在 `0.667`（均大幅超越静态对半切分上限 `0.500`），同时集群 CPU 利用率跑满 `100.0%`、内存达到 `77.8%`，CPU 彻底饱和证明了帕累托最优与无嫉妒的同时达成 [[5]](https://www.usenix.org/conference/nsdi11/dominant-resource-fairness-fair-allocation-multiple-resource-types)。
3. **3 AZ 12 机三副本碰撞（`multi_az_3replica_500_trials`）**：500 次蒙特卡洛试验中，朴素随机放置有 `71.4%`（357 次）发生同区双副本碰撞，与理论精确值 `70.91%` 高度贴合（500 次伯努利试验标准差约 `2.03%`）；加上跨 AZ 硬约束后碰撞率瞬间归零为 `0.0%`。

---

## 工业落地与企业魔改：五套生产调度与放置系统的工程真相

把学术模型塞进千万核级真实数据中心，几乎没有一套系统能原封不动运转。下面剖析五套经受过长期生产拷打的工业系统，看清它们各自在真实瓶颈前落下的工程魔改。

### Google Borg 与 Omega：单体融合、乐观并发与超售艺术

Google 在 EuroSys 2015 与 2020 两篇经典论文里完整披露了 Borg 的演进脉络 [[1]](https://doi.org/10.1145/2741948.2741964) [[2]](https://doi.org/10.1145/3342195.3387517)。生产中 Borg 的核心魔改集中在三处：第一，将作业划分为严格优先级的生产在线（Prod）与非生产批处理（Batch），平时批处理吃满低谷余量，在线突发时毫秒级抢占驱逐；第二，用等价类评分缓存与放松随机采样将万机集群调度耗时砍掉数倍，并把 Omega 的解耦持久化状态与细粒度乐观并发事务反向融合进新一代 Borg 主干 [[3]](https://doi.org/10.1145/2465351.2465386)；第三，通过持续追踪真实水位的 Resource Reclamation 与 Autopilot 机器学习垂扩组件，自动挤压业务虚高配额声明，把泡沫算力回收再分配给离线任务。

### Apache Mesos + DRF：多框架混部与悲观锁补丁

Apache Mesos 首次把 DRF 完整跑进了数千台机器的多框架生产池，通过内置 `HierarchicalDRFAllocator` 按事业部层级树与框架两级分配配额 [[4]](https://www.usenix.org/conference/nsdi11/mesos-platform-fine-grained-resource-sharing-data-center) [[5]](https://www.usenix.org/conference/nsdi11/dominant-resource-fairness-fair-allocation-multiple-resource-types)。针对两级悲观 Offer 的资源扣留痛点，Mesos 在工程上补齐了 Offer 超时强制回收、框架级拒收时间窗口过滤（Offer Filters）、面向在线弹性余量的可撤销资源（Revocable Resources）以及实验性乐观 Offer 机制。即便云原生浪潮后 Mesos 逐步退居幕后，其沉淀的分层 DRF 模型依然是当今大数据与 AI 算力池配额调度的通用语言。

### Kubernetes `kube-scheduler`：可插拔插件管线与亚线性采样

面向全球异构云生态，Kubernetes `kube-scheduler` 以 Scheduling Framework 将单次调度标准切分为 `QueueSort`、`PreFilter`、`Filter`、`PostFilter`（抢占）、`PreScore`、`Score`、`Reserve`、`Permit` 与异步 `Bind` 十余个扩展点 [[11]](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/)，既原生守住 `TopologySpreadConstraints` 等容灾硬约束 [[13]](https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/)，也允许社区以零侵入方式外挂 AI 训推 Gang Scheduling 闸门。在大规模性能优化上，`percentageOfNodesToScore` 采用随节点数自适应递减的线性采样函数（100 机扫 50%，5,000 机自动降至约 10% 即 500 台）并配合轮转游标续扫，把单次调度从 $`O(N)`$ 压至亚线性开销 [[12]](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduler-perf-tuning/)。

### Ceph CRUSH + Balancer：确定性拓扑函数与轻量例外表协奏

Ceph CRUSH 以零中心查表的层级伪随机函数撑起 EB 级对象存储的跨区零碰撞放置 [[14]](https://doi.org/10.1145/1188455.1188582)。面对真实生产暴露的两大痛点，Ceph 先后用 Straw2 桶消除了权重微调触发的连坐搬迁风暴，再用 Balancer `upmap` 模块在 Cluster Map 附挂少量 PG 例外覆写项，把 15%–25% 的纯统计水位方差压进 `1%` [[15]](https://docs.ceph.com/en/latest/rados/operations/balancer/)——既保住了无状态寻址的扩展神话，又补齐了物理磁盘容量红线的最后一公里。

### HashiCorp Nomad：单二进制轻量化落地 Omega

HashiCorp Nomad 直接把 Omega 的共享状态乐观并发架构浓缩进单个无外部依赖的二进制文件：内置 Raft 承载全集群状态快照，按 `service` / `system` / `batch` 提供专用调度器，多 Evaluation Worker 并行读不可变内存快照生成放置 Plan，再汇聚到 Leader 的串行 Plan Queue 做轻量乐观校验与冲突重算 [[16]](https://developer.hashicorp.com/nomad/docs/concepts/architecture)。在边缘集群与高吞吐批处理混部场景中，它以极低运维负担提供了媲美重型编排平台的并发吞吐与拓扑打散能力。

![五大工业调度与放置系统横向解剖：Borg/Omega、Mesos、Kubernetes、Ceph CRUSH 与 Nomad](assets/22-distributed-scheduling-placement/fig-06.svg)

| 系统 / 代表文献 | 调度架构与并发控制 | 公平性与打分机制 | 容灾放置与约束求解 | 大规模瓶颈与工程魔改 |
| :--- | :--- | :--- | :--- | :--- |
| **Google Borg & Omega** [[1]](https://doi.org/10.1145/2741948.2741964) [[2]](https://doi.org/10.1145/3342195.3387517) [[3]](https://doi.org/10.1145/2465351.2465386) | 单体高可用 Master，后期吸收 Omega 共享状态细粒度乐观并发提交 | E-PVM + Best-Fit 混合评分；生产/批处理严格优先级抢占与超售回收 | 跨电源域、机架、故障域反亲和；Autopilot 动态校准容器配额 | 等价类评分缓存（Score Caching）+ 放松随机抽样压低万机耗时 |
| **Apache Mesos + DRF** [[4]](https://www.usenix.org/conference/nsdi11/mesos-platform-fine-grained-resource-sharing-data-center) [[5]](https://www.usenix.org/conference/nsdi11/dominant-resource-fairness-fair-allocation-multiple-resource-types) | 两级悲观资源协商：Master 推 Offer 锁定空闲资源，上层框架自主接拒 | 首创多维 DRF 与分层配额，严格满足四条经济学公理 | 依赖框架本地过滤 Offer，缺乏全局视图，大规格任务易受碎片阻滞 | 引入 Offer 超时、拒收过滤器、可撤销资源与乐观 Offer 缓解资源扣留 |
| **Kubernetes `kube-scheduler`** [[11]](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/) [[12]](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduler-perf-tuning/) [[13]](https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/) | 单逻辑调度器 + 内存快照；同步 Scheduling Cycle 与异步 Binding Cycle 解耦 | 高度可插拔 Scheduling Framework（Filter / Score / Reserve / Permit） | 原生 `TopologySpreadConstraints`（`maxSkew`）、亲和反亲和与污点完备 | `percentageOfNodesToScore` 自适应降采样（5,000 机仅评约 10%）+ 轮转游标 |
| **Ceph CRUSH + Balancer** [[14]](https://doi.org/10.1145/1188455.1188582) [[15]](https://docs.ceph.com/en/latest/rados/operations/balancer/) | 彻底去中心化无状态伪随机函数，客户端凭轻量 Cluster Map 独立寻址 | 按物理磁盘 OSD 权重比例分布 PG，零中心元数据查表瓶颈 | 层级拓扑树（Root→AZ→Rack→Host→OSD）+ `chooseleaf` 强制跨区 0% 碰撞 | 升级 Straw2 桶消除改权重连坐迁徙；Balancer `upmap` 微调表将方差压至 1% |
| **HashiCorp Nomad** [[16]](https://developer.hashicorp.com/nomad/docs/concepts/architecture) | 单二进制内置 Raft 状态机 + 多 Worker 并行读不可变快照 + Plan Queue CAS | 支持 Bin-Packing / Spread 评分切换，原生兼顾 Service、System 与 Batch | 支持 Datacenter/Rack 拓扑打散、声明式 Constraint/Affinity 与抢占 | 轻量化落地 Omega 乐观模型，无外置状态库依赖，低冲突下批处理吞吐极高 |

---

## 场景选型与适用边界：三类负载的调度取舍与反模式

回到真实的架构评审会，决定选型成败的关键在于先给负载做好精准体检：调度对象是计算容器还是存储副本？任务生命周期是几个月还是 100 毫秒？容灾硬约束和极致吞吐，究竟哪一个先撞上天花板？

![分布式调度与容灾放置选型决策树：长稳态服务、短任务集群与存储副本的三叉取舍](assets/22-distributed-scheduling-placement/fig-07.svg)

对照这棵决策树，把三类核心场景的选型边界彻底钉死：

- **长稳态在线微服务与多租户混部（高密度约束 + 容灾拓扑优先）**：首选中心化采样管线或共享状态乐观并发（Kubernetes `kube-scheduler`、Borg 范式或轻量化场景下的 HashiCorp Nomad）。核心调优手段是把跨 AZ `TopologySpreadConstraints`（`maxSkew: 1`）焊死为硬性 `DoNotSchedule`（配合 `nodeTaintsPolicy: Honor` 避免整区故障自锁），千机以上开启自适应采样截断与异步绑定，并在多租户 GPU/CPU 准入层叠加加权 DRF 配额管理。切忌把长稳态强约束服务丢给纯随机采样调度器，否则必然在资源高水位下遭遇碎片死锁与容灾静默击穿。
- **毫秒级海量短任务、Serverless 与交互式大数据（决策吞吐与尾延迟优先）**：面对每秒数万到数十万次百毫秒微任务提交，首选 Sparrow 式去中心化随机批采样 + 晚绑定，或在混部集群里做「长短分离」（长服务走中心强约束，短任务走去中心化采样并借用长服务低谷余量）。若属于分钟级高价值批处理且跨机架拷贝中间数据代价高昂，在万机以内规模可评估 Quincy / Firmament 的增量最小费用最大流求解器，以亚秒级求解代价换取全局数据局部性与精准抢占收益 [[8]](https://doi.org/10.1145/1629575.1629601) [[9]](https://www.usenix.org/conference/osdi16/technical-sessions/presentation/gog)。
- **有状态存储副本放置与热点均衡（零中心查表 vs 实时动态纠偏）**：海量对象存储与块存储首选 Ceph CRUSH（Straw2）+ Balancer `upmap` 轻量例外表 [[14]](https://doi.org/10.1145/1188455.1188582) [[15]](https://docs.ceph.com/en/latest/rados/operations/balancer/)，零中心查表同时守住 0% 跨区碰撞与 1% 级水位偏差；强冷热偏斜的分布式事务数据库则首选 TiKV PD / CockroachDB 式中心状态约束均衡器 [[17]](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf) [[18]](https://doi.org/10.1145/3318464.3386134)，以零拷贝切主与限速换盘化解实时热点。

收尾前记下三条在真实故障复盘中反复付出血泪学费的反模式：

1. **反模式一：把故障域隔离写成软打分或寄希望于随机打散**。3 AZ 12 机随机放 3 副本的同区碰撞率高达 `71.4%`；软评分在发布高峰或单区率先空出机器时会被剩余资源分轻松压过，悄悄把多数派塞进同一机房。凡关乎高可用多数派底线的拓扑隔离，必须放进硬性 Filter 或 CRUSH `chooseleaf` 层级规则。
2. **反模式二：动态热点均衡器不设冷却期、滞后死区与搬迁限速**。拷贝几十 GB 的分片快照本身就是重型 I/O 负载；对瞬时毛刺过度敏感的均衡器会把正在抖动的节点拖入源端与目标端双双打死的搬迁雪崩。好的均衡器必须克制、带死区与令牌桶限速。
3. **反模式三：在多维异构混部池里继续沿用单维 CPU 切分**。大内存缓存与高算力离线作业共存时，单维配额必然导致一维资源爆仓、另一维颗粒无收，并诱发业务方虚报规格的军备竞赛。异构共享池必须切到 DRF 及其加权变体，配合持续观测的资源回收闭环。

至此，我们补齐了分布式系统里「把计算与数据安全、公平、低延迟地落到物理机器上」这一块关键拼图。然而，哪怕共识无懈可击、调度也把每个副本严严实实铺满了三个可用区，真实生产系统仍可能在零硬件损坏的情况下陷入一种诡异死循环：一波短暂毛刺早已退去，集群却被重试风暴与队列积压死死锁在高延迟泥潭里无法自愈。下一篇 DIST-23（亚稳态故障与背压控制），我们将直面这种现代超大规模分布式系统最隐蔽的杀手。

---

## 参考文献

[1] Abhishek Verma, Luis Pedrosa, Madhukar Korupolu, David Oppenheimer, Eric Tune, John Wilkes, Large-scale cluster management at Google with Borg (ACM EuroSys 2015) [https://doi.org/10.1145/2741948.2741964](https://doi.org/10.1145/2741948.2741964)

[2] Muhammad Tirmazi, Adam Barker, Nan Deng, Md E. Haque, Zhijing Gene Qin, Steven Hand, Mor Harchol-Balter, John Wilkes, Borg: the Next Generation (ACM EuroSys 2020) [https://doi.org/10.1145/3342195.3387517](https://doi.org/10.1145/3342195.3387517)

[3] Malte Schwarzkopf, Andy Konwinski, Michael Abd-El-Malek, John Wilkes, Omega: flexible, scalable schedulers for large compute clusters (ACM EuroSys 2013) [https://doi.org/10.1145/2465351.2465386](https://doi.org/10.1145/2465351.2465386)

[4] Benjamin Hindman, Andy Konwinski, Matei Zaharia, Ali Ghodsi, Anthony D. Joseph, Randy Katz, Scott Shenker, Ion Stoica, Mesos: A Platform for Fine-Grained Resource Sharing in the Data Center (USENIX NSDI 2011) [https://www.usenix.org/conference/nsdi11/mesos-platform-fine-grained-resource-sharing-data-center](https://www.usenix.org/conference/nsdi11/mesos-platform-fine-grained-resource-sharing-data-center)

[5] Ali Ghodsi, Matei Zaharia, Benjamin Hindman, Andy Konwinski, Scott Shenker, Ion Stoica, Dominant Resource Fairness: Fair Allocation of Multiple Resource Types (USENIX NSDI 2011) [https://www.usenix.org/conference/nsdi11/dominant-resource-fairness-fair-allocation-multiple-resource-types](https://www.usenix.org/conference/nsdi11/dominant-resource-fairness-fair-allocation-multiple-resource-types)

[6] Kay Ousterhout, Patrick Wendell, Matei Zaharia, Ion Stoica, Sparrow: Distributed, Low Latency Scheduling (ACM SOSP 2013) [https://doi.org/10.1145/2517349.2522716](https://doi.org/10.1145/2517349.2522716)

[7] Michael Mitzenmacher, The Power of Two Choices in Randomized Load Balancing (IEEE TPDS Vol. 12, No. 10, 2001) [https://doi.org/10.1109/71.963420](https://doi.org/10.1109/71.963420)

[8] Michael Isard, Vijayan Prabhakaran, Jon Currey, Udi Wieder, Kunal Talwar, Andrew Goldberg, Quincy: Fair Scheduling for Distributed Computing Clusters (ACM SOSP 2009) [https://doi.org/10.1145/1629575.1629601](https://doi.org/10.1145/1629575.1629601)

[9] Ionel Gog, Malte Schwarzkopf, Adam Gleave, Robert N. M. Watson, Steven Hand, Firmament: Fast, Centralized Cluster Scheduling at Scale (USENIX OSDI 2016) [https://www.usenix.org/conference/osdi16/technical-sessions/presentation/gog](https://www.usenix.org/conference/osdi16/technical-sessions/presentation/gog)

[10] Eric Boutin, Jaliya Ekanayake, Wei Lin, Bing Shi, Jingren Zhou, Zhengping Qian, Ming Wu, Lidong Zhou, Apollo: Scalable and Coordinated Scheduling for Cloud-Scale Computing (USENIX OSDI 2014) [https://www.usenix.org/conference/osdi14/technical-sessions/presentation/boutin](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/boutin)

[11] Kubernetes Documentation, Scheduling Framework [https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/)

[12] Kubernetes Documentation, Scheduler Performance Tuning [https://kubernetes.io/docs/concepts/scheduling-eviction/scheduler-perf-tuning/](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduler-perf-tuning/)

[13] Kubernetes Documentation, Pod Topology Spread Constraints [https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/](https://kubernetes.io/docs/concepts/scheduling-eviction/topology-spread-constraints/)

[14] Sage A. Weil, Scott A. Brandt, Ethan L. Miller, Carlos Maltzahn, CRUSH: Controlled, Scalable, Decentralized Placement of Replicated Data (ACM/IEEE SC 2006) [https://doi.org/10.1145/1188455.1188582](https://doi.org/10.1145/1188455.1188582)

[15] Ceph Documentation, Balancer Module (upmap and crush-compat) [https://docs.ceph.com/en/latest/rados/operations/balancer/](https://docs.ceph.com/en/latest/rados/operations/balancer/)

[16] HashiCorp Developer Documentation, Nomad Architecture and Optimistic Scheduling [https://developer.hashicorp.com/nomad/docs/concepts/architecture](https://developer.hashicorp.com/nomad/docs/concepts/architecture)

[17] Dongxu Huang et al., TiDB: A Raft-based HTAP Database (PVLDB Vol. 13, No. 12, 2020) [https://www.vldb.org/pvldb/vol13/p3072-huang.pdf](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf)

[18] Rebecca Taft et al., CockroachDB: The Resilient Geo-Distributed SQL Database (ACM SIGMOD 2020) [https://doi.org/10.1145/3318464.3386134](https://doi.org/10.1145/3318464.3386134)

[19] Vinod Kumar Vavilapalli et al., Apache Hadoop YARN: Yet Another Resource Negotiator (ACM SoCC 2013) [https://doi.org/10.1145/2523616.2523633](https://doi.org/10.1145/2523616.2523633)

---

[上一篇：DIST-21 微秒级硬件共识](./21-rdma-cxl-microsecond-consensus.md) · [目录](./README.md) · [下一篇：DIST-23 亚稳态故障与背压控制](./23-metastable-overload-control.md)
