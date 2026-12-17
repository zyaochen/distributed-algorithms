# DIST-10｜数据分布与弱一致｜无主复制与反熵：Dynamo、Merkle Tree 与 Sloppy Quorum

> 2007 年 Amazon 发表 Dynamo 论文，以「哪怕机房断网也不拒绝一次购物车写入」的宣言掀起无主复制与最终一致的十年热潮；然而十五年后，同一家电商巨头在 USENIX ATC 2022 上公开的 Amazon DynamoDB 底层架构，却早已悄悄抛弃了无主宽松法定人数与向量时钟，彻底回归 Multi-Paxos 单主复制。读完本章，你能从数学反例看穿 $`W + R > N`$ 为何不能自动换来线性一致，摸清墓碑复活与 Merkle 树反熵的工程成本，在「极致写可用无主复制」与「清晰强一致单主共识」之间做出经得起线上故障考验的架构决策。

## 核心结论

- **无主复制是一场刻意的可用性豪赌**：Amazon Dynamo 在 2007 年选择把一致性哈希、宽松法定人数（Sloppy Quorum）、提示移交（Hinted Handoff）与向量时钟缝合在一起，核心目标是把网络分区时的写入失败率压到零，代价是把冲突合并、读陈旧与后台反熵的复杂度全部转嫁给系统维护者与业务代码。
- **严格满足 $`W + R > N`$ 仍不等于线性一致**：Gifford 在 1979 年提出的读写交集不等式只保证读集合与写集合至少重合一个副本；在异步网络并发读写场景下，若读操作未按 ABD（Attiya-Bar-Noy-Dolev）协议在返回前把最高版本同步写回多数派，后续读请求依然会把时间拨回旧值。
- **Sloppy Quorum 用交集归零换取写可用，Hinted Handoff 暗藏丢数与风暴风险**：当首选副本失联、写路径借道环上健康节点寄存 Hint 时，写集合与分区另一侧的读集合交集瞬间消失；一旦寄存节点在移交前宕机或盘满，所谓「已落盘的写入」就会彻底蒸发。
- **无主架构里删除比写入更危险，反熵是活命的底线**：删除必须写成 Tombstone（墓碑）并保留超过 `gc_grace_seconds` 的窗口，节点一旦失联超期归队就会触发僵尸数据复活；Merkle Tree 把全量比对从 $`O(M)`$ 压到 $`O(k \log_2 M)`$（1024 桶 3 处漂移仅需 53 次哈希比对，节省 94.82% 流量），但在动态分片下需要按需构树或改用行级对账。
- **Amazon DynamoDB 的反向演进揭示了行业边界**：保留 Dynamo 品牌却改用跨 3 AZ 的 Multi-Paxos 单主复制，证明绝大多数通用在线业务既不愿自己处理向量时钟兄弟冲突，也不想替 Sloppy Quorum 和墓碑买单；无主架构只适合能接受最终一致、冲突可自动收敛且必须跨地域永不拒写的特定场景。

---

## 一辆绝不能拒绝加购的购物车：2007 年 Dynamo 为何向单主共识宣战

2004 年的圣诞购物季，Amazon 的基础设施团队经历了一段让所有架构师冷汗直流的阵痛期。当时支撑全球电商交易的核心存储大多还是传统的关系型数据库与主从架构：平时风平浪静，可一旦遇上黑色星期五的流量洪峰、机房光纤抖动或者某台主库硬件卡顿，切主延迟与分区拒写就会立刻把前端页面打出一连串超时报错。更要命的是，他们用内部监控拉出延迟分布后发现，只盯着平均响应时间（Mean）或中位数（P50）根本是在自欺欺人——真正往购物车里塞满高客单价商品的活跃老客户，历史订单和会话状态最庞大，恰恰最容易撞上第 99.9 百分位（P99.9）的尾延迟悬崖 [[1]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)。

在强一致共识阵营（我们在 [DIST-04](./04-paxos-origins.md) 和 [DIST-06](./06-raft-design.md) 拆解过的 Paxos 与 Raft）看来，网络分区时拒绝少数派一侧的写入是天经地义的安全底线：宁可暂时不可写，绝不让两个脑裂分区各自写出互相矛盾的历史。可站在电商交易转化率的视角，购物车服务算的却是另一笔账单——如果顾客点击「加入购物车」时因为机房抖动被系统冷冰冰地拒之门外，这笔订单大概率当场流失；反过来，如果系统无论如何先把写入收下来，事后万一因为网络分区导致购物车里凭空多出一件重复商品，或者把刚才删掉的一本书又复活了回来，顾客顶多皱皱眉再点一次删除，很少会因此摔门离开。

正是这种「业务容忍偶发冲突，但绝不容忍写入失败」的硬约束，催生了分布式系统史上最具叛逆精神的论文之一：2007 年 ACM SOSP 上由 Giuseppe DeCandia、Werner Vogels 等人发表的《Dynamo: Amazon's Highly Available Key-value Store》[[1]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)。它在序言里亮出一面旗帜鲜明的旗号：Always Writable（永远可写）。为了兑现这四个词，Dynamo 干脆把单主架构里的 Leader 宝座一脚踹翻——集群里所有节点完全对等（Symmetry），没有谁是唯一发号施令的中心，任何节点收到读写请求都能充当临时协调者（Coordinator），靠一致性哈希环定位副本，靠宽松法定人数（Sloppy Quorum）绕过故障节点，再靠向量时钟（Vector Clock）和反熵（Anti-Entropy）在后台慢慢收拾残局。

如果你把视线拉长到四十年，会发现无主复制的演进轨迹画出了一个充满黑色幽默的闭环：从 1979 年 Gifford 在纸上优雅写下法定人数交集公式起步，经 1995 年 ABD 补齐线性一致理论拼图，到 2007 年 Amazon Dynamo 彻底拥抱弱一致与高可用，紧接着点燃 Apache Cassandra、Riak KV、ScyllaDB 等一整代开源 NoSQL 生态；可就在全世界工程师忙着照抄 Dynamo 论文造无主数据库时，Amazon 自己却在 2012 年推出的云托管服务 Amazon DynamoDB 里完成了一次静悄悄的「大反转」——十年后的 USENIX ATC 2022 论文坦白承认，DynamoDB 底层早已全面转向 Multi-Paxos 单主复制 [[18]](https://www.usenix.org/conference/atc22/presentation/elhemali)。

![无主复制四十年演进与大反转：从 Gifford 投票到 Dynamo 再回潮 Paxos 单主](assets/10-dynamo-quorum-anti-entropy/fig-01.svg)

要读懂这四十年从「拥抱无主」到「谨慎回潮单主」的全部技术因果，我们必须先回到 1979 年那条人人都会背、却几乎人人都用错的不等式。

---

## 从 Gifford 1979 到 Sloppy Quorum：法定人数交集的数学美感与现实塌方

### Gifford 加权投票：鸽巢原理撑起的读写平衡

早在 1979 年的 ACM SOSP 会议上，当时还在斯坦福攻读博士的 David K. Gifford 发表了奠基论文《Weighted Voting for Replicated Data》[[2]](https://dl.acm.org/doi/10.1145/800215.806583)。他面对的矛盾非常朴素：如果一份文件只存 1 份，机器一坏数据就没了；如果同步写满全部 $`N`$ 个副本（ROWA，Read-One Write-All），只要任意一台机器宕机或网络丢包，整个系统立刻禁止写入。

Gifford 给出的解法干净得像一道初中奥数题——给每个副本分配投票权重（在最常见的等权场景下每个副本 1 票，总票数 $`N`$），每次写操作只需拿到至少 $`W`$ 个副本的确认，每次读操作只需向至少 $`R`$ 个副本索取数据与版本号，只要满足两条交集不等式：

$$W + R > N \quad \text{且} \quad W > \frac{N}{2}$$

根据鸽巢原理，任何一次成功的写集合（大小 $`W`$）与任何一次成功的读集合（大小 $`R`$），在这 $`N`$ 个副本里必然至少有 $`W + R - N \ge 1`$ 个公共交集节点；同时，任意两次成功的写集合也必然至少重合 $`2W - N \ge 1`$ 个节点，从而防止两条写路径完全错开、彼此看不见对方。

这套框架最迷人的地方在于把「一致性、延迟与容错」变成了三个可以拧动的旋钮（我们在 [DIST-08](./08-flexible-quorum-shared-log.md) 中看到过 Flexible Paxos 如何把同一套思路搬进共识协议）。以经典的 3 副本（$`N = 3`$）集群为例：

- **均衡配置 $`(N=3, W=2, R=2)`$**：读写各容忍 1 台节点宕机，每次读写至少交集 1 台节点；写延迟由最快返回的前 2 台决定，能天然屏蔽 1 台慢盘或长尾 GC 节点。
- **读极速配置 $`(N=3, W=3, R=1)`$**：读请求只问最近的一台副本就能直接返回，延迟最低；代价是任何一台节点故障都会导致写入全部阻断，写可用性退化回 ROWA。
- **写极速配置 $`(N=3, W=1, R=3)`$**：只要有 1 台副本活着就能写入，写延迟极低；代价是任何一台故障都会阻断强读，且 1 副本落盘即返回面临单机掉盘丢数风险。
- **弱一致配置 $`(N=3, W=1, R=1)`$**：刻意打破 $`W + R > N`$（$`1 + 1 \le 3`$），换取最低延迟与最高可用性，但系统不再承诺读到最新写入，完全依赖后续异步复制慢慢收敛。

### 一致性哈希与首选列表：当严格法定人数撞上 CAP 峭壁

把 Gifford 的法定人数搬进成百上千台机器组成的 Amazon 集群时，第一步是确定每个键（Key）到底归哪 $`N`$ 个节点保管。Dynamo 采用了我们在 [DIST-09](./09-consistent-hashing-sharding.md) 详解过的一致性哈希环（叠加虚拟节点 Virtual Nodes 均衡异构机型负载）：将 Key 哈希到环上的某个位置后，顺时针跳过属于同一物理机或同一故障域的虚拟节点，挑出前 $`N`$ 个互异的物理节点组成该 Key 的首选列表（Preference List） [[1]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)。

如果系统老老实实执行严格法定人数（Strict Quorum），即要求 $`W`$ 和 $`R`$ 必须全部落在这 $`N`$ 个首选副本内，那么只要遇到跨机架交换机故障或双节点同时重启（例如 $`N=3, W=2`$ 时首选列表里的 `Node B` 和 `Node C` 同时失联），协调者凑不齐 2 个首选副本的确认，就只能向前端返回写入失败。这正是 [DIST-03](./03-flp-cap-pacelc.md) 里 CAP 定理划下的物理红线：分区发生时，严格交集与写可用不可兼得。

### Sloppy Quorum 与 Hinted Handoff：拆掉交集换取「永远可写」

Amazon Dynamo 面对这条红线的选择非常干脆——既然首选列表里的节点凑不够 $`W`$ 个，那我就在哈希环上继续顺时针往下找，随便拉几个当前活着的健康节点顶班，只要凑够 $`W`$ 个节点落盘就给用户返回成功。这就是声名显赫也争议不断的宽松法定人数（Sloppy Quorum）与提示移交（Hinted Handoff）机制 [[1]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)。

让我们用图来看清这一步操作如何悄悄拆掉了 Gifford 的数学交集。假设 Key `cart:42` 的首选列表是 `{A, B, C}`（$`N=3, W=2, R=2`$）。某时刻机房网络发生分区，协调者所在的分区能连上 `A` 和备用节点 `D`，却连不上 `B` 和 `C`；与此同时，另一侧分区里的客户端依然能连上 `B` 和 `C`。在 Sloppy Quorum 下，写协调者把数据写进 `A`，顺手把本该发给 `B` 的那份数据加上一条元数据标签（Hint：「这包货属于 `Node B`，等它上线赶紧还回去」），临时存进健康节点 `D` 的独立本地目录，凑齐 `{A, D}` 两个确认后兴高采烈地告诉购物车服务写入成功。

![严格法定人数与宽松法定人数对比：Hinted Handoff 如何拆掉交集保证](assets/10-dynamo-quorum-anti-entropy/fig-02.svg)

问题一眼可见：写集合落在了 `{A, D}`，而分区另一侧（或者网络刚恢复、Hint 还没来得及移交完的窗口内）的读集合落在了 `{B, C}`。虽然从数字上看 $`W = 2`$、$`R = 2`$、$`N = 3`$，仍然满足 $`2 + 2 > 3`$，但因为参与计数的节点已经溢出了首选列表的边界，实际读写集合的交集是：

$$\{A, D\} \cap \{B, C\} = \emptyset$$

交集归零意味着读请求拿到的是彻头彻尾的旧值。甚至在没有发生网络脑裂、仅仅是 `B` 和 `C` 短暂重启的单边故障场景下，Sloppy Quorum 也会埋下三个工程陷阱：

1. **Hinted Handoff 移交窗口的读陈旧**：当 `B` 重启恢复后，在 `D` 扫描本地 Hint 目录并把积压数据发回 `B` 之前，任何落在 `{B, C}` 上的读请求都读不到刚才写在 `D` 上的新数据。在 Apache Cassandra 的实际实现里，默认策略对 Sloppy Quorum 做了一层克制——Hinted Handoff 不计入 `QUORUM` 的成功票数（只有在一致性级别设为 `ANY` 时才把纯 Hint 写算作成功），从而把「写成功但不在首选节点」的风险限制在显式降级的请求里 [[11]](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/hints.html)。
2. **寄存节点掉盘导致的静默丢数**：如果 `D` 替 `B` 保管着一批 Hint，还没来得及移交，`D` 自己主板烧了或磁盘损坏，这批写入就永远消失了——即便当初写客户端拿到了「成功」回执。更微妙的是，Cassandra 会为 Hint 设定保留上限（`max_hint_window_in_ms`，默认 3 小时），一旦目标节点失联超过 3 小时，协调者直接停止为它攒 Hint，防止临时文件把健康节点的磁盘撑爆，后续全靠离线反熵修补 [[11]](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/hints.html)。
3. **恢复瞬间的 Hint 风暴（Hint Storm）**：当故障机架集体上电恢复时，全集群几十台健康节点同时向刚起死回生的机器倾倒过去数小时积压的数 GB Hint 日志，极易把刚恢复的节点瞬间打成 CPU 100% 和磁盘 I/O 饱和，引发二次宕机与恶性循环。

所以，Sloppy Quorum 从来不是「既要强一致又要高可用」的魔法，它只是一份诚实的延迟兑现契约：为了保住写入可用性，系统允许在故障窗口里暂时打破交集，把数据先寄存在邻居家，等天晴了再搬回来。

---

## 所有人都背错的一条不等式：为什么严格 $`W + R > N`$ 依然打破线性一致

很多工程师读到这里会松一口气：「明白了，Sloppy Quorum 会破坏交集，那我关掉 Sloppy Quorum，老老实实只在首选 3 个副本里跑 Strict Quorum，配成 $`N=3, W=2, R=2`$，这下总算拿到线性一致（Linearizability）了吧？」

很遗憾，答案依然是不行。这恐怕是分布式系统面试与架构评审里踩坑率最高的一个误区。我们在 [DIST-01](./01-time-and-order.md) 和 [DIST-11](./11-consistency-models-crdt.md) 里定义过，线性一致（原子寄存器语义）要求所有并发操作看起来都在调用到返回之间的某个原子瞬间生效，最直观的推论是不允许时间倒流：一旦某个读操作 $`R_1`$ 在时刻 $`t_1`$ 已经对外返回了新值 $`v_1`$，那么在 $`t_1`$ 之后才发起的任何读操作 $`R_2`$，绝不能再返回更旧的 $`v_0`$。

哪怕你严格禁止 Sloppy Quorum、零节点宕机、时钟也完全精准，朴素的 $`W + R > N`$ 在异步网络里依然至少有四条路径会把线性一致撕得粉碎。

### 反例一：并发读写翻转与 ABD（1995）两阶段读修复

让我们看一个只需 3 台健康节点（`S1, S2, S3`，初始值均为 `v0(ts=1)`）、配成严格 $`N=3, W=2, R=2`$ 的最小反例：

1. `t = 0.6`：写客户端 `Writer` 发起写请求 `Put(v1, ts=2)`，并发向 `S1`、`S2`、`S3` 发送更新。
2. `t = 1.8`：去往 `S1` 的网络包一路畅通，`S1` 率先落盘 `v1(ts=2)`；但去往 `S2` 和 `S3` 的包因为交换机微突发拥塞或垃圾回收停顿仍在在途。注意，此时 `Writer` 自己还没收到 2 个确认，写操作仍在进行中。
3. `t = 2.4`：读客户端 `Reader 1` 发起并发读（$`R=2`$），碰巧最先收到 `S1` 返回的 `v1(ts=2)` 与 `S2` 返回的 `v0(ts=1)`。`Reader 1` 比对时间戳发现 `ts=2 > ts=1`，于是信心满满地在 `t = 4.1` 把新值 `v1` 返回给调用方。
4. `t = 5.2`：在 `Reader 1` 已经结束之后，读客户端 `Reader 2` 才姗姗来迟地发起一次全新读请求（$`R=2`$）。由于此时 `Writer` 发给 `S2` 和 `S3` 的包依然在路上，`Reader 2` 恰好问到了 `{S2, S3}`——两台节点异口同声返回 `v0(ts=1)`，`Reader 2` 于是在 `t = 7.2` 把旧值 `v0` 交给了调用方。

![严格 W+R>N 为何仍会打破线性一致：并发读写翻转与 ABD 读修复写回](assets/10-dynamo-quorum-anti-entropy/fig-03.svg)

停下来感受一下这个结果的荒谬感：全程没有一台机器崩溃，没有网络分区，严格遵守了 $`W + R = 4 > 3`$，客户端视角却实实在在地看到状态从 `v1` 倒退回了 `v0`。原因在于 Gifford 的交集定理隐含了一个「操作在时间上不重叠」的隐藏前提——它只保证一次已经完成的写集合会与后续读集合重合，却挡不住「写了一半还没凑够 $`W`$ 个副本的半成品值」提前被一个手快的读请求窥见并广播给外部世界。

真正把这个漏洞在数学上焊死的，是 Hagit Attiya、Amotz Bar-Noy 与 Danny Dolev 在 1995 年《Journal of the ACM》上发表的里程碑论文《Sharing Memory Robustly in Message-Passing Systems》，后世简称 ABD 协议 [[3]](https://dl.acm.org/doi/10.1145/200836.200869)。ABD 证明了在纯异步消息传递网络中，只要故障节点数 $`f < N / 2`$，无需任何共识领导者（甚至不违背 FLP 不可能定理，因为读写寄存器比共识弱），就可以靠法定人数模拟出严格线性一致的多读者单写者（乃至多写者）原子寄存器，核心秘诀只有一句话：**读操作自己也必须执行一次同步写回（Read-Repair Write-Back）**。

具体而言，ABD 把单键读与写全部拆成两轮网络通信（2 RTT）：

- **写操作（Two-Phase Write）**：Phase 1 先向多数派查询当前最大逻辑标签 `(ts, writer_id)`，生成严格更大的新标签 `(max_ts + 1, self_id)`；Phase 2 把 `(new_val, new_tag)` 写入多数派副本，等收到至少 $`\lfloor N/2 \rfloor + 1`$ 个确认后再向调用方返回成功。
- **读操作（Two-Phase Read）**：Phase 1 向多数派读取所有副本的 `(val, tag)`，选出标签最大的记录 `(v_max, tag_max)`；Phase 2（最关键一步）绝不直接返回，而是立刻把 `(v_max, tag_max)` 写回给多数派副本，等至少 $`\lfloor N/2 \rfloor + 1`$ 个节点确认落盘后，才把 `v_max` 返回给调用方 [[3]](https://dl.acm.org/doi/10.1145/200836.200869)。

有了 ABD 的 Phase 2 写回，回到刚才图中的反例：`Reader 1` 在 `t = 3.8` 看到 `S1` 上的 `v1(ts=2)` 后，必须先把它同步刷写到至少 2 个副本（例如顺手把 `S2` 也刷成 `v1`），然后才能在外部返回 `v1`。这样一来，只要 `Reader 2` 在 `Reader 1` 返回之后发起查询，无论它选哪两个副本，根据鸽巢原理都必然至少命中一个已经被 `Reader 1` 刷成 `v1` 的副本，时光倒流从此被彻底消灭。

讽刺的是，工业界绝大多数无主数据库（包括早期的 Dynamo、Cassandra 和 Riak 默认路径）为了省掉强读多出来的一轮网络 RTT，普遍没有完整实现 ABD 的阻塞写回——或者只在部分路径做了异步后台 Read Repair，甚至当读请求看到滞后副本时只修那一台差生而不等待多数派确认。省掉这一轮 RTT 换来的是几毫秒延迟收益，丢掉的却是单键线性一致。

### 反例二至反例四：LWW 静默丢写、未遂写残留与重启失忆

即便你老老实实补齐了 ABD 两阶段读，工业落地里还有三个隐蔽陷阱会让严格 $`W + R > N`$ 翻车：

1. **LWW（Last-Write-Wins）物理时钟漂移静默丢更新**：像 Apache Cassandra 这样用客户端或协调者微秒级墙上时钟给写入打时间戳的系统，如果两个并发写（甚至一前一后相隔几毫秒的因果写）分别落在时钟慢 5 ms 的节点 A 与时钟快 5 ms 的节点 B 上，后发生的写反而拿到更小的时间戳，在合并时被无声无息地丢弃。我们在 [DIST-02](./02-physical-clocks-hlc.md) 里剖析过 NTP 时钟漂移的量级；Kyle Kingsbury（Jepsen）早在 2013 年对 Cassandra 的测试中就用真实故障注入复现了 LWW 下的静默丢写现象【公开测试】[[16]](https://aphyr.com/posts/294-call-me-maybe-cassandra)。
2. **部分写失败（Partial Write Failure）永不回滚**：客户端发一次 `W=2` 的写入，结果 `S1` 落盘成功，`S2` 和 `S3` 超时。协调者如实向客户端返回「写入失败」。客户端以为这笔修改没生效，可 `S1` 磁盘上那份已经落盘的「未遂写」并不会被回滚——过一会儿另一个读请求命中 `S1`，就能把这笔已经被告知失败的数据堂而皇之地读出来，而且经由 Read Repair 还会扩散到全集群。
3. **节点坏盘重装导致副本失忆**：如果 `S1` 曾作为 `W=2` 的成员之一确认过 `v1`，随后 `S1` 磁盘彻底损坏，运维换了一块空盘把 `S1` 以原节点身份重新拉起加入环里（未先完成数据流式重补），此时拥有最新数据的只剩 `S2` 一台节点，有效副本数悄然跌破法定人数，后续读 `{S1, S3}` 就会瞬间退回旧值。

这也解释了为什么 Martin Kleppmann 与 Kyle Kingsbury 反复提醒架构师：把 $`W + R > N`$ 理解成「提升读到最新值的概率旋钮」，比把它当成「线性一致保证书」安全得多。如果你的业务真的需要严格单键线性一致（比如分布式锁、唯一用户名注册或扣减余额），请直接用 ABD 全两阶段或转向 Raft / Multi-Paxos 单主复制，不要拿普通无主 Quorum 赌运气。

---

## 删除比写入更危险：墓碑堆积、读延迟雪崩与僵尸数据复活

在单机关系型数据库里，执行一条 `DELETE FROM orders WHERE id = 99` 简单明了：找到 B+ 树里的记录删掉、释放页空间，世界清净。可在无主复制架构里，「直接把磁盘上的行抹掉」却会酿成一场离奇的灵异事件。

设想一个 3 副本集群（`A, B, C`）存着 `order:99 = paid`。某天 `C` 因为机房电源维护离线，期间用户取消订单，系统把 `order:99` 删除（满足 $`W=2`$，在 `A` 和 `B` 上生效）。如果 `A` 和 `B` 傻乎乎地直接把这条记录从本地存储里物理擦除，那么等 `C` 通电重启归队时，三台机器对账的画面会让人哭笑不得：`A` 说「我这儿没这条记录」，`B` 说「我这儿也没这条记录」，`C` 掏出自己磁盘上沉睡的 `order:99 = paid` 说「我这儿有啊，看来你们俩漏同步了」。因为缺失记录本身不带时间戳，反熵协议根本分不清「`A` 和 `B` 从没写过它」还是「`A` 和 `B` 把它删掉了」，于是只能把 `C` 上的旧值当成唯一存活的真理重新复制给 `A` 和 `B`——一条已经被删除的订单就这样原地复活。

为了表达「我不是没见过这条数据，而是明确在时刻 $`T_2`$ 把它杀死了」，所有 Dynamo 系与 LSM-Tree 无主存储都必须把删除转化成一种特殊的写入：墓碑（Tombstone）——一条只存 Key、删除时间戳 $`T_2`$ 和空载荷的标记记录。读取时只要看到 $`T_2`$ 的墓碑压过 $`T_1`$ 的旧值，就对外返回「记录不存在」。

可墓碑不能永远留在磁盘上，否则删得越多磁盘越满。于是系统必须约定一个墓碑回收宽限期，在 Apache Cassandra 中这就是鼎鼎大名的 `gc_grace_seconds`（默认 864,000 秒，即 10 天）[[10]](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/repair.html)。只有当一条墓碑的存活时间超过 `gc_grace_seconds`，底层的 LSM-Tree Compaction（合并压缩）才敢把它和被它压制的旧值一起从磁盘上彻底抹除。

而一旦某台宕机副本离线的时间超过了 `gc_grace_seconds`，或者运维连续十天忘了跑反熵修复（Repair），经典的僵尸数据复活（Zombie Data Resurrection）三部曲就会准时上演：

![墓碑堆积与僵尸数据复活：节点失联超过 gc_grace_seconds 后的诡异回魂](assets/10-dynamo-quorum-anti-entropy/fig-04.svg)

看清这三阶段流转，就能理解为什么无主数据库的运维手册里有一条铁律：任何宕机超过 `gc_grace_seconds` 的节点，绝对不能直接重启放回集群，必须彻底销毁本地数据以空节点身份重新 Bootstrap；同时，全集群必须在每个 `gc_grace_seconds` 周期内至少完整跑完一轮反熵修复，确保所有活着的副本都已经吞下墓碑。

更让应用开发者头疼的，是墓碑本身对读路径的恐怖杀伤力。如果你不小心把无主宽列数据库（如 Cassandra / ScyllaDB）当成消息队列或任务表来用——在同一个分区键下持续写入新任务、消费完就删掉旧任务——短短几天内这个分区里就会堆满数十万条尚未过宽限期的墓碑。此时哪怕你想只读「最新 10 条未消费任务」，存储引擎也必须从分区头部把前面几十万条已经死掉的墓碑逐条扫描、读进 JVM 堆内存、在内存里一一跳过，才能摸到最后那 10 条活记录。这不仅会把 P99 读延迟瞬间拉爆到秒级、触发疯狂 GC，在 Cassandra 里一旦单次查询扫过的墓碑超过 `tombstone_failure_threshold`（默认 100,000 条），查询会直接被引擎熔断抛错拒绝服务。

这也引出一条反直觉的存储建模原则：在无主 LSM 引擎里，如果业务有固定生命周期的时序数据（例如只保留 30 天的监控指标或日志），切忌用逐行 `DELETE` 制造海量零散墓碑，而应该按时间窗口建表或配合 TWCS（Time Window Compaction Strategy）让整块过期 SSTable 文件到期后直接 `unlink` 物理整文件删除，绕开逐条墓碑扫描的泥潭。

---

## 反熵引擎与 Merkle Tree：从被动读修复到对数级哈希树对账

既然无主复制允许写路径在抖动时先落一部分副本、也允许 Hinted Handoff 超期放弃，那长期运行下去，不同副本之间的磁盘数据必然会产生「熵增」——彼此渐行渐远。为了把发散的副本重新拉回一致，Alan Demers 等人早在 1987 年 Xerox PARC 的论文《Epidemic Algorithms for Replicated Database Maintenance》里就借用热力学概念，为这种后台同步过程起了一个极富诗意的名字：反熵（Anti-Entropy） [[4]](https://dl.acm.org/doi/10.1145/41840.41841)。稍后 1995 年的 Bayou 系统又把反熵推进到弱连接移动设备的冲突合并场景 [[5]](https://dl.acm.org/doi/10.1145/224056.224070)。

### 被动反熵（Read Repair）的盲区

Dynamo 系系统通常同时部署两条反熵管线：

- **被动反熵（Read Repair，读修复）**：当客户端发起读请求拿到多个副本的版本后，如果协调者发现副本 A 的版本比副本 B 新，就顺手把新版本异步（或同步）写回副本 B。它的优点是零额外后台扫描开销、热数据修得极快；致命盲区在于只修被读到的热键。如果某条订单记录写入后连续两周没人查询，恰好当时有一个副本漏写了，读修复永远不会光顾它——一旦活着的另外两台副本坏了一台，或者墓碑过期，冷数据就会悄无声息地腐烂或复活。
- **主动反熵（Active Anti-Entropy，AAE）**：不管有没有用户查询，后台进程定期在副本之间两两对账，找出全部差异并同步补齐。

### Merkle Tree：把密码学数字签名树搬进分布式对账

主动反熵面临的头号工程难题是网络带宽与磁盘开销。假设节点 A 和节点 B 共同负责一段包含 1,000 万个 Key（总计 500 GB）的哈希区间，其中 99.99% 的数据完全一致，只有 3 个 Key 发生了漂移。如果每次反熵都要把 500 GB 数据通过网卡发给对方逐行比对，集群网卡还没来得及服务用户请求，就已经先死在自我对账的路上了。

Amazon Dynamo 的作者们翻出了密码学大师 Ralph Merkle 在 1979 年斯坦福博士论文及 1987 年 CRYPTO 论文里发明的二叉哈希树（Merkle Tree） [[6]](https://link.springer.com/chapter/10.1007/3-540-48184-2_32) [[1]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)。Merkle 当年原本是为了在不依赖 RSA 的情况下用单向哈希函数构造高效数字签名，没想到二十八年后成了分布式副本差异定位的完美手术刀：

1. **分桶叶哈希**：把共同负责的 Key 区间按哈希顺序切分成 $`M`$ 个连续子区间（Bucket，例如 $`M = 1024`$），对每个桶内所有键值有序拼接计算一次哈希，作为 Merkle 树的叶子节点（Level 0）。
2. **自底向上归约**：把相邻两个子节点的哈希值拼在一起再做一次哈希，生成父节点，一路向上收敛成唯一的树根（Root Hash，Level $`\log_2 M`$）。
3. **自顶向下剪枝比对**：节点 A 与节点 B 对账时，第一步只交换 1 个 16–32 字节的 Root Hash。如果树根相等，说明这 500 GB 数据一比特不差，对账当场结束，耗时毫秒级、流量几十字节。如果树根不等，才展开比较左右两个子节点的哈希；凡是哈希相等的子树立刻整枝剪掉，只沿着哈希不等的路径一路下钻到叶子分桶，最后仅流式传输那几个真正漂移的桶内数据。

用一点简单的组合数学就能算出它的惊人压缩率：当一棵满二叉树有 $`M = 2^h`$ 个叶子桶，且其中仅有 $`k`$ 个孤立桶发生漂移时，从根到叶子的每条差异路径最多访问 $`h + 1`$ 层，每层最多展开两个孩子节点，因此最坏情况下总共比对的哈希节点数上界为：

$$C_{\max}(M, k) \le 1 + 2 k \log_2 M$$

对比全量扫描必须比对或传输全部 $`M`$ 个桶，Merkle Tree 把对账通信复杂度从线性 $`O(M)`$ 压缩到了对数级 $`O(k \log_2 M)`$。

### 可运行仿真：用 `tools/sim.py merkle` 亲眼验证 94.82% 的流量削减

本仓库内置了纯 Python 标准库编写的 Merkle Tree 反熵仿真器（`tools/sim.py`），在 1,024 个键值分桶（树高 $`h = \log_2 1024 = 10`$）中随机注入 3 处副本滞后漂移，精确统计自顶向下剪枝递归过程究竟比对了多少次哈希节点。你可以直接在仓库根目录运行以下命令复现：

```bash
python3 tools/sim.py merkle
```

默认随机种子（`--seed 42`）下的真实输出如下：

```json
{
  "total_buckets": 1024,
  "divergent_buckets": [
    51,
    228,
    563
  ],
  "detected_buckets": [
    51,
    228,
    563
  ],
  "exact_match": true,
  "hashes_compared": 53,
  "reduction_pct": 94.82
}
```

拆解这组仿真数字，能看到二叉哈希树精确的收敛几何结构：

- **全量基线 vs 实际比对**：全量扫描需要比对 `total_buckets = 1024` 个叶子分桶；而在 `divergent_buckets = [51, 228, 563]` 三处漂移发生时，Merkle Tree 自顶向下仅执行了 `hashes_compared = 53` 次哈希比对，就 100% 精准命中了全部 3 个差异桶（`detected_buckets = [51, 228, 563]`，`exact_match = true`），比对次数与元数据带宽直接削减了 `94.82%`。
- **为什么是 53 次而不是理论最坏上界 $`1 + 2 \times 3 \times 10 = 61`$ 次**：观察三个漂移桶的二进制编号位置——桶 `51` 与桶 `228` 都落在左半区 `[0, 511]` 内（甚至共享了 L10 根、L9 左半区 `[0, 511]` 与 L8 区间 `[0, 255]` 的上层差异路径），而桶 `563` 落在右半区 `[512, 1023]`。因为上层差异路径发生了重叠，省去了重复展开，实际只需 53 次节点访问（根节点 1 次，加上 26 个内部差异节点的 52 个子节点比对）。
- **直观流转图解**：下图把这 53 次比对与三处叶子桶定位的完整协议握手过程拆解成了时序流。

![Merkle Tree 二叉哈希树反熵协议：53 次哈希比对精准定位 1024 分桶中的 3 处差异](assets/10-dynamo-quorum-anti-entropy/fig-05.svg)

### Merkle Tree 落进真实机房的三道硬伤

论文里的 Merkle Tree 优雅得像一件水晶工艺品，可一旦塞进每秒承受数十万写入、还会频繁扩缩容的生产集群，工程师很快就会撞上三道论文里轻描淡写、线上却痛彻心扉的硬伤：

1. **动态 Range 分裂会瞬间摧毁静态 Merkle Tree**：2007 年 Amazon Dynamo 论文自己在第 4.7 节就老实承认了这一点——因为每棵 Merkle 树都是绑定在某一段具体的 Key 哈希区间 `[start_token, end_token]` 上构建的，每当有新节点加入、旧节点下线或者热点分片分裂，环上大量虚拟节点负责的键区间边界就会重新切分，原本辛辛苦苦在内存/磁盘里维护的静态 Merkle 树立刻全部作废，被迫全量扫盘重建 [[1]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)。
2. **按需构树与树深上限引发的「超量流式传输（Over-streaming）」**：为了避开常驻静态树的维护成本，Apache Cassandra 在执行 `nodetool repair` 时改为临时扫描全量 SSTable 现场构建 Merkle Tree [[10]](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/repair.html)。可如果一台节点存着 2 TB 数据，又不能把树深无限做深（否则单棵树自身就会吃光几个 GB 的 JVM 堆内存，历史上 Cassandra 默认深度上限长期卡在 15–20 层），结果一个叶子桶底下可能塞着上万条 Key——只要这上万条里哪怕有 1 条记录不一致，整个叶子桶的哈希就对不上，引擎被迫把一整桶几百 MB 原本完全一致的数据重新通过网络流式发给对方，造成严重的写放大与磁盘空间暴涨。
3. **验证扫描的磁盘 I/O 争抢**：在读多写重的线上业务高峰期，触发一次全量 Merkle Tree 验证扫描意味着把所有 SSTable 从头到尾读一遍算哈希，直接打满 NVMe 磁盘带宽、把操作系统页缓存（Page Cache）冲刷得一干二净，往往导致「还没修好不一致，先把在线业务的 P99 延迟修崩了」。

正因如此，现代无主存储都在想方设法给 Merkle Tree 动大手术：Cassandra 4.x 引入了增量修复（Incremental Repair），给已经修好的 SSTable 打上 `repairedAt` 标记，下次只扫描新写入的未修复文件，大幅削减扫描基数 [[10]](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/repair.html)；而 ScyllaDB 做得更绝——干脆彻底扔掉了按需构树的 Merkle Tree，改用 Row-Level Repair（行级对账）[[13]](https://github.com/scylladb/scylladb)：每次只把极小一段 Token 范围里的实际行拉进内存算行级哈希集合做差集同步，不仅彻底消除了因为树深截断造成的 Over-streaming，还把修复内存占用控制在严格上限内，且支持断点续修。

---

## 世纪大反转与五代工业实现差异：从无主 Dynamo 到 DynamoDB 回归 Paxos 单主

如果说 2007 年的 Dynamo 论文是分布式弱一致阵营的《独立宣言》，那么 2022 年 USENIX ATC 上由 Mostafa Elhemali 等人代表 AWS 发表的 Amazon DynamoDB 十年架构总结论文，就是整个行业历史上最具戏剧性的「剧情大反转」[[18]](https://www.usenix.org/conference/atc22/presentation/elhemali)。

### 为什么 Amazon 亲手「背叛」了 2007 年的 Dynamo

无数工程师在面试里都曾脱口而出：「DynamoDB 就是 Amazon 把 2007 年那篇 Dynamo 论文做成了云服务嘛，底层是无主一致性哈希、Sloppy Quorum 加向量时钟。」——这个流传了十几年的「行业常识」，其实是彻头彻尾的误解。

2007 年的 Dynamo 确实是 Amazon 内部自用的系统，可当团队在 2012 年准备面向全球外部云客户推出全托管 NoSQL 数据库 Amazon DynamoDB 时，他们回过头盘点了过去五年在内部运营原版 Dynamo 踩过的血泪坑，做出了一个让学术界瞠目结舌的决定：**保留「Dynamo」这个响当当的品牌名，却在底层架构里把无主复制、Sloppy Quorum、向量时钟（Vector Clock）和客户端兄弟合并（Sibling Resolution）统统扫进了垃圾桶，全面转向基于 Multi-Paxos 的单主复制组** [[18]](https://www.usenix.org/conference/atc22/presentation/elhemali)。

促成这场反向演进的，是四记无法回避的工程重锤：

1. **应用层冲突合并是一场灾难**：论文里把「购物车合并两个兄弟版本」写得轻描淡写，现实中却发现连自家购物车团队都经常被「已删除的商品神奇复活」折磨得焦头烂额。一旦面向外部成千上万种通用业务场景——游戏背包、金融风控状态、会员订阅、库存扣减——绝大多数业务根本写不出满足交换律和幂等律的合并函数。如果把冲突检测和合并推给外部云客户，客户写错三行合并代码就能把核心数据洗掉，反过来骂的还是数据库厂商。
2. **弱一致与 Sloppy Quorum 撑不起现代事务与二级索引**：随着云客户提出强一致读、条件写（Conditional Put / Compare-and-Swap）、全局二级索引（GSI）乃至跨分片 ACID 事务（`TransactWriteItems`）的需求，无主 Sloppy Quorum 的底层模型完全捉襟见肘；而一旦每个分片都有了 Multi-Paxos 选举出的单一 Leader，强一致读只需走 Leader 本地租约（Leader Lease，零额外网络 RTT 校验），条件写与局部锁也能在 Leader 内存里一气呵成。
3. **无主集群的运维复杂度无法多租户规模化**：原版 Dynamo 要求业务团队自己管理节点扩容、调优 `(N, W, R)` 参数、监控 Hinted Handoff 堆积并调度反熵修复；而在云上同时承载数百万张多租户表时，控制面必须能秒级自动分裂热点分区、自动隔离慢盘、秒级切主并替换损坏副本。DynamoDB 把每个分片封装成跨 3 个可用区（AZ）的 Multi-Paxos 复制组（包含 Storage Nodes 与更轻量的 Log Replicas，后者只存预写日志不存完整 B 树数据，用于加速故障时的新副本补齐与维持法定人数），再配合全局 Request Router 和元数据缓存，在 2021 年 Prime Day 峰值扛下了每秒 8,920 万次请求且保持个位数毫秒延迟 [[18]](https://www.usenix.org/conference/atc22/presentation/elhemali)。
4. **硬件与网络底座变了**：2004–2007 年数据中心内部还是千兆以太网、机械硬盘与频发网络抖动，单主切主可能卡死几十秒；到了现代云数据中心，多可用区之间拥有低延迟光纤、NVMe SSD 与亚秒级故障探测，Multi-Paxos 在正常路径下只需 1 个同城跨 AZ RTT（约 1–2 ms）即可提交，单主故障切换也能压缩在几秒内完成。为了极少数跨多 AZ 同时断网的极端分钟，去让一年 365 天的业务代码天天背负冲突合并与脏读的沉重债务，这笔工程账单已经彻底反过来了。

### 同源五岔路：Dynamo 血统的五种工业物种对比

即便把 DynamoDB 的大反转放在一边，依然留在无主阵营里的几套主流开源系统，在过去十五年里也各自长出了截然不同的工业骨架。把这五套带有 Dynamo 基因的代表系统并排摊开，你能清晰看到同一套理论在不同工程约束下的剧烈分叉：

| 系统与代表时期 | 拓扑与复制模型 | 冲突仲裁机制 | 反熵与故障恢复 | 强一致与事务路径 | 典型适用场景 |
|---|---|---|---|---|---|
| **Amazon Dynamo**（SOSP 2007 原型）[[1]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf) | 无主一致性哈希环 + 虚拟节点；默认 $`N=3, W=2, R=2`$；分区启用 Sloppy Quorum | 向量时钟（Vector Clock）检测并发分支，返回兄弟版本交由业务层手工合并（含长度截断上限） | Hinted Handoff 临时移交 + 后台静态 Merkle Tree 周期性比对 | 无强一致事务；以「永远可写」换取最终一致语义 | 早期内部购物车、会话状态等天然可合并的 KV 场景 |
| **Apache Cassandra**（LADIS 2009 / 4.x–5.x）[[8]](https://dl.acm.org/doi/10.1145/1773912.1773922) [[9]](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html) | 无主 Token Ring + Bigtable 宽列 LSM-Tree；每次请求动态指定 `ONE` / `LOCAL_QUORUM` / `EACH_QUORUM` | 放弃向量时钟，按微秒级时间戳 LWW（Last-Write-Wins）静默覆盖（时钟漂移可丢写） | Read Repair + 限窗 Hinted Handoff（默认 3 小时）+ `nodetool repair` 按需构树与增量修复 | 单分区 LWT 走 4 轮 Basic Paxos；社区以 CEP-15 Accord 推进无主单 RTT 多键事务 [[12]](https://cwiki.apache.org/confluence/display/CASSANDRA/CEP-15%3A+General+Purpose+Transactions) | 跨多数据中心高写入吞吐宽列存储、时序日志、消息收件箱 |
| **ScyllaDB**（C++ Share-Nothing 重构）[[13]](https://github.com/scylladb/scylladb) | 兼容 Cassandra CQL 与无主数据面；用 Seastar 单核无锁框架消灭 JVM GC；用 **Raft** 接管 Schema/拓扑与 Tablets 动态分片 | 数据面默认沿用 LWW 时间戳；控制面靠 Raft 日志定序彻底消除旧 Gossip 并发改表分裂 | 抛弃传统按需 Merkle Tree，改用 **Row-Level Repair** 行级哈希对账大幅降内存与流量浪费 | 支持单键 Paxos LWT，并逐步提供基于 Raft 复制组的强一致表模式 | 对 P99 尾延迟极其敏感（个位数毫秒）的高密宽列在线服务 |
| **Riak KV**（原教旨无主 KV）[[14]](https://github.com/basho/riak_kv) [[15]](https://arxiv.org/abs/1011.5808) | 无主一致性哈希环 + VNode（Erlang 编写）；支持严格或 Sloppy Quorum 及多机房异步复制 | 从向量时钟演进为 **Dotted Version Vectors（DVV）** 防兄弟爆炸，并内置 Riak Data Types（CRDT）引擎级收敛 | Hinted Handoff + 持久化 **AAE**（Active Anti-Entropy，底层 LevelDB 哈希树常驻维护） | 曾提供基于共识的 Strong Consistency 扩展，但核心竞争力仍在高可用 AP 负载 | 需要真正保留并发写分支或直接用 CRDT（计数器/集合/映射）自动合并的 AP 场景 |
| **Amazon DynamoDB**（USENIX ATC 2022 托管云）[[18]](https://www.usenix.org/conference/atc22/presentation/elhemali) | **反向演进**：按分区键水平分片，每个分片内部为跨 3 AZ 的 **Multi-Paxos 单主复制组**（含轻量 Log Replicas） | 主节点单点顺序定序日志，彻底消灭向量时钟与兄弟版本冲突，业务零合并负担 | 副本损坏走 Paxos 成员重配置 + 存储节点快照/日志重放，无 Merkle 反熵 | Leader 租约支持零额外 RTT 强一致读；叠加协调者实现跨分片 ACID `TransactWriteItems` | 绝大多数云原生高并发在线交易、元数据、条件写与强一致 KV/文档业务 |

![五代 Dynamo 血统系统的工业实现差异：从无主冲突合并到彻底回归 Paxos 单主](assets/10-dynamo-quorum-anti-entropy/fig-06.svg)

这张对照表背后藏着四处值得细品的源码级工程演进细节：

1. **Riak KV 与「兄弟爆炸」的精准手术（DVV）**：原版 Amazon Dynamo 使用按节点 ID 索引的向量时钟（我们在 [DIST-01](./01-time-and-order.md) 讲过其原理），但论文里埋了个大坑——如果两个客户端先后向同一个协调者发写请求，或者为了防止向量无限膨胀强行截断超过 10 条的旧节点记录，就会把原本存在因果先后关系的更新误判成并发冲突，导致一个 Key 底下瞬间滚雪球般积攒出几十甚至上百个兄弟版本（Sibling Explosion），单个对象膨胀到几十 MB 直接把节点内存打爆 [[17]](https://aphyr.com/posts/285-call-me-maybe-riak)。Riak 团队与学者 Nuno Preguiça 等人合作，在生产中率先落地了 Dotted Version Vectors（DVV，点版本向量） [[15]](https://arxiv.org/abs/1011.5808)：把「因果历史上下文（连续版本向量）」与「本次具体写入事件（单个 Dot：`node_id, counter`）」彻底分离，使服务器只靠服务端节点编号就能精确区分真并发与同一客户端的因果覆盖，同时引入内置 CRDT（我们在 [DIST-11](./11-consistency-models-crdt.md) 展开详解）把常见计数器和集合合并从业务代码里解放出来。
2. **Cassandra 的现实主义妥协与 Accord 突围**：Facebook 早期孵化 Cassandra 时，将 Dynamo 的分布式环骨架与 Google Bigtable 的列族 LSM-Tree 磁盘引擎嫁接在了一起 [[8]](https://dl.acm.org/doi/10.1145/1773912.1773922)。为了免除业务写合并代码的痛苦，Cassandra 直接砍掉了向量时钟，改用粗暴但省心的微秒级 LWW，并在多数据中心场景下发明了极具实用价值的 `LOCAL_QUORUM`（本地机房多数派落盘即返回，跨洲机房后台异步复制，兼顾本地低延迟与同城强容错）[[9]](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html)。到了需要强一致 CAS 的场景，Cassandra 2.0 曾加入基于 4 轮 Basic Paxos 的轻量级事务（LWT），但 4 轮往返在跨机房场景下延迟惨不忍睹；近年来 Cassandra 社区通过 CEP-15（Accord 协议）吸收我们在 [DIST-05](./05-vr-zab-epaxos.md) 剖析过的 EPaxos 无主依赖图思想，试图用 1 轮跨区 RTT（无冲突快路径）在无主架构里跑出通用的多键线性一致事务 [[12]](https://cwiki.apache.org/confluence/display/CASSANDRA/CEP-15%3A+General+Purpose+Transactions)。
3. **ScyllaDB 用 Raft 修补 Gossip 的阿喀琉斯之踵**：老一代无主数据库连集群元数据（建表、改列、节点上下线拓扑）都靠最终一致的 Gossip（参见 [DIST-15](./15-gossip-membership.md)）传播。结果只要运维在两台节点上同时执行 `ALTER TABLE`，或者扩缩容中途恰好有节点掉线，集群就会陷入极其凶险的「Schema Disagreement（表结构分裂）」或 Token 归属错乱，甚至引发丢数。ScyllaDB 痛定思痛，在保留数据面高吞吐架构的同时，果断把控制面的 Schema 与拓扑状态机整体切到 Raft 共识上 [[13]](https://github.com/scylladb/scylladb)——这其实也是整个行业「控制面必走强一致共识，数据面按业务语义选型」的缩影。
4. **两套「最终一致」的本质差异**：Werner Vogels 在 2009 年 CACM 经典文章《Eventually Consistent》里把弱一致细分成了单调读、读己之写、会话一致等层次 [[7]](https://dl.acm.org/doi/10.1145/1466443.1466448)。DynamoDB 虽然回归了 Multi-Paxos 单主复制，却依然贴心地保留了「最终一致读（Eventually Consistent Read，价格减半）」选项——它不是靠无主 Sloppy Quorum 实现的，而是把读请求直接路由到 3 副本里的任意一台（可能是刚落后几毫秒的 Follower），让业务在「省一半钱的亚秒级弱读」与「直连主节点租约的强一致读」之间按需切换 [[18]](https://www.usenix.org/conference/atc22/presentation/elhemali)。

---

## 无主复制与单主共识的选型与取舍

走到这里，你手里已经握齐了评估无主复制所需的全部尺子。面对一个新业务存储架构选型，别被「去中心化」「无单点故障」「写永不拒绝」这类自带光环的词汇冲昏头脑——在分布式系统里，没有免费的可用性，无主复制省下的选主与跨洲协调开销，全部转化成了冲突语义复杂度、读放大、墓碑治理与反熵带宽。

你可以直接沿着下面这棵选型决策树，用三个逐层递进的问题快速定盘：

![无主 Quorum vs 单主共识选型决策树：什么时候该学 2007 Dynamo，什么时候该学 2022 DynamoDB](assets/10-dynamo-quorum-anti-entropy/fig-07.svg)

### 三个必答的定盘问题

1. **业务有没有单键线性一致、唯一性约束或跨键 ACID 事务刚需？**
   只要涉及账户余额、订单状态机跃迁、库存防超卖、全局唯一用户名注册或配置中心选主，果断选择 Multi-Paxos / Raft 单主共识引擎（如 DynamoDB、TiKV、CockroachDB、Spanner、etcd）。不要指望在无主数据库上靠调成 `QUORUM` 就能蒙混过关（如前文 ABD 反例所示，普通 `QUORUM` 既防不住并发读翻转，也防不住 LWW 丢更新），更不要把高冲突热键塞进 4 轮 Paxos LWT 里自寻死路。
2. **在跨洋多活或单机房断网时，业务是否真的需要「就近永不拒绝写入」？**
   许多系统其实只是读多写少、或者只需要跨洲低延迟读，写入完全可以容忍同城单主 1–2 秒内的故障切主。这类场景用「单主共识 + 异地异步只读从库」就能满足 99% 的需求，根本没必要背上无主架构的墓碑和定期 Repair 运维债。只有当业务明确要求多个大洲同时独立接受海量本地写入、且单地域失联时必须继续吃进本地流量（如全球物联网遥测上报、跨洲聊天消息流、广告点击归因日志），无主复制的 `LOCAL_QUORUM` 才真正显露锋芒。
3. **一旦发生并发写冲突，你的数据模型能否靠幂等追加、可接受的 LWW 或 CRDT 安全收敛？**
   - **绿灯场景**：按时间戳只追加不修改的事件流（Append-only）、传感器时序指标、用户浏览历史、可用 OR-Set / PN-Counter（CRDT）表达的点赞与购物车、靠 TWCS 整文件过期的短期缓存。
   - **红灯反模式（切勿强上无主 LWW）**：高频写入又高频按行删除的队列/任务调度表（墓碑会瞬间打穿读延迟）、依赖「先读旧值再加减写回」的计数或扣减逻辑（无锁读改写遇上 LWW 必丢更新）、需要跨多分区实时强一致对账的资金流水。

### 若确定选用无主复制：核心参数与治理边界速查

当你确认业务稳稳落入右侧绿灯分支，并选用 Cassandra / ScyllaDB 这类无主宽列引擎时，下面这张 3 副本（每机房 $`N=3`$）一致性级别取舍表可以直接用来校准读写旋钮：

| 一致性级别（读 / 写） | 每次请求同步落盘/查询副本数 | 同城容忍宕机数 | 延迟特征 | 典型工程搭配与风险边界 |
|---|---|---|---|---|
| `ONE` / `ONE` | 1 / 1 | 2（写）/ 2（读） | 最低（同机架 1 RTT 内） | $`W+R=2 \le 3`$，不保证读最新；仅限允许偶发丢数的非核心日志/埋点 |
| `LOCAL_QUORUM` / `LOCAL_QUORUM` | 本地机房 2 / 2 | 每机房容忍 1 台宕机 | 低（仅同城 RTT，不跨洋） | **多数据中心黄金默认搭配**：同城读多半能见最新写入，跨洲异步复制不拖慢尾延迟，但跨洲切换瞬间可能短暂读旧 |
| `QUORUM` / `QUORUM` | 全局多数派 | 跨全部机房合计少于半数 | 高（跨机房/跨洲 RTT） | 单机房部署时等同 `LOCAL_QUORUM`；跨洲部署时每次读写都吃跨洋 RTT，除非强需全局交集否则慎用 |
| `ALL` / `ONE` | 3 / 1（或反向） | 写容忍 0 台 / 读容忍 2 台 | 写受最慢盘拖累 | 任意一台节点重启或抖动都会导致 `ALL` 路径全线报错，在线核心链路极少使用 |
| `EACH_QUORUM`（仅写） | 每个数据中心各自多数派 | 每机房容忍 1 台宕机 | 极高（等最远机房多数派） | 保证跨洲写入均在远端机房落盘，适合写少读多、要求任意单洲灾难级断网零丢数的特定业务 |

此外，落地无主引擎必须把三条纪律写进架构评审清单（具体磁盘压缩参数与巡检排障动作可与《SRE-Data》运维手册交叉参考，此处只划架构红线）：第一，所有表的数据生命周期模型必须在建表前明确——能用固定 TTL + TWCS 整块淘汰，就绝不逐行写墓碑；第二，把自动化增量反熵（Repair）纳入集群基建，确保每张表在 `gc_grace_seconds` 到期前必完成至少一轮全量对账；第三，任何离线超期超过宽限期的故障节点一律按空节点重建，绝不允许带旧盘直接回炉复活僵尸数据。

---

回望这四十年的曲线：1979 年 Gifford 写下 $`W + R > N`$ 时，计算机网络还连在实验室的粗同轴电缆上；2007 年 Amazon Dynamo 顶着「永远可写」的大旗，用 Sloppy Quorum、向量时钟和 Merkle Tree 撬开了 NoSQL 时代的大门；而 2022 年 DynamoDB 的架构解密，又给盲目崇拜去中心化的热潮泼了一盆清醒的冷水。真正成熟的分布式工程师不会在「无主」与「单主」之间站队表忠心——当你既能随手画出 ABD 读修复打破时光倒流的时序图，又算得清 Merkle Tree 53 次比对背后隐藏的动态分片重建账单，你就真正掌握了弱一致与强一致之间那条精准的刀锋边界。下一章 [DIST-11](./11-consistency-models-crdt.md)，我们将把镜头对准无主与弱一致世界里最核心的两个后续命题：到底存在多少种严格定义的一致性模型，以及 CRDT 如何在彻底放弃锁和共识的前提下，用纯粹的代数半格保证所有副本零冲突收敛。

---

## 参考文献

[1] Giuseppe DeCandia, Deniz Hastorun, Madan Jampani, Gunavardhan Kakulapati, Avinash Lakshman, Alex Pilchin, Swaminathan Sivasubramanian, Peter Vosshall, Werner Vogels, Dynamo: Amazon's Highly Available Key-value Store, ACM SOSP 2007 [https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)

[2] David K. Gifford, Weighted Voting for Replicated Data, ACM SOSP 1979 [https://dl.acm.org/doi/10.1145/800215.806583](https://dl.acm.org/doi/10.1145/800215.806583)

[3] Hagit Attiya, Amotz Bar-Noy, Danny Dolev, Sharing Memory Robustly in Message-Passing Systems, Journal of the ACM 1995 [https://dl.acm.org/doi/10.1145/200836.200869](https://dl.acm.org/doi/10.1145/200836.200869)

[4] Alan Demers, Dan Greene, Carl Hauser, Wes Irish, John Larson, Scott Shenker, Howard Sturgis, Dan Swinehart, Doug Terry, Epidemic Algorithms for Replicated Database Maintenance, ACM PODC 1987 [https://dl.acm.org/doi/10.1145/41840.41841](https://dl.acm.org/doi/10.1145/41840.41841)

[5] Douglas B. Terry, Marvin M. Theimer, Karin Petersen, Alan J. Demers, Mike J. Spreitzer, Carl H. Hauser, Managing Update Conflicts in Bayou, a Weakly Connected Replicated Storage System, ACM SOSP 1995 [https://dl.acm.org/doi/10.1145/224056.224070](https://dl.acm.org/doi/10.1145/224056.224070)

[6] Ralph C. Merkle, A Digital Signature Based on a Conventional Encryption Function, CRYPTO 1987 [https://link.springer.com/chapter/10.1007/3-540-48184-2_32](https://link.springer.com/chapter/10.1007/3-540-48184-2_32)

[7] Werner Vogels, Eventually Consistent, Communications of the ACM 2009 [https://dl.acm.org/doi/10.1145/1466443.1466448](https://dl.acm.org/doi/10.1145/1466443.1466448)

[8] Avinash Lakshman, Prashant Malik, Cassandra: A Decentralized Structured Storage System, ACM SIGOPS Operating Systems Review 2010 [https://dl.acm.org/doi/10.1145/1773912.1773922](https://dl.acm.org/doi/10.1145/1773912.1773922)

[9] Apache Cassandra Documentation, Dynamo Architecture and Tunable Consistency [https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html)

[10] Apache Cassandra Documentation, Anti-Entropy Repair and Tombstone Garbage Collection [https://cassandra.apache.org/doc/latest/cassandra/managing/operating/repair.html](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/repair.html)

[11] Apache Cassandra Documentation, Hinted Handoff [https://cassandra.apache.org/doc/latest/cassandra/managing/operating/hints.html](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/hints.html)

[12] Apache Cassandra Enhancement Proposal CEP-15, General Purpose Transactions with Accord [https://cwiki.apache.org/confluence/display/CASSANDRA/CEP-15%3A+General+Purpose+Transactions](https://cwiki.apache.org/confluence/display/CASSANDRA/CEP-15%3A+General+Purpose+Transactions)

[13] ScyllaDB Open-Source Repository, Seastar Share-Nothing Engine, Row-Level Repair and Raft Metadata [https://github.com/scylladb/scylladb](https://github.com/scylladb/scylladb)

[14] Basho Riak KV Open-Source Repository, Distributed Dynamo-Style Key-Value Store [https://github.com/basho/riak_kv](https://github.com/basho/riak_kv)

[15] Nuno Preguiça, Carlos Baquero, Paulo Sérgio Almeida, Victor Fonte, Ricardo Gonçalves, Dotted Version Vectors: Logical Clocks for Optimistic Replication, arXiv 2010 [https://arxiv.org/abs/1011.5808](https://arxiv.org/abs/1011.5808)

[16] Kyle Kingsbury (Jepsen), Call Me Maybe: Cassandra [https://aphyr.com/posts/294-call-me-maybe-cassandra](https://aphyr.com/posts/294-call-me-maybe-cassandra)

[17] Kyle Kingsbury (Jepsen), Call Me Maybe: Riak [https://aphyr.com/posts/285-call-me-maybe-riak](https://aphyr.com/posts/285-call-me-maybe-riak)

[18] Mostafa Elhemali, Niall Gallagher, Nicholas Gordon, Joseph Idziorek, Richard Krog, Colin Lazier, Erben Mo, Akhilesh Mritunjai, Somu Perianayagam, Tim Rath, Sivasubramanian Swaminathan, Christopher Taylor, Amazon DynamoDB: A Scalable, Predictably Performant, and Fully Managed NoSQL Database Service, USENIX ATC 2022 [https://www.usenix.org/conference/atc22/presentation/elhemali](https://www.usenix.org/conference/atc22/presentation/elhemali)

---

[上一篇：DIST-09 分片与路由的演化](./09-consistent-hashing-sharding.md) ｜ [目录](./README.md) ｜ [下一篇：DIST-11 一致性谱系与无冲突收敛](./11-consistency-models-crdt.md)
