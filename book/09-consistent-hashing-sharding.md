# DIST-09｜数据分布与弱一致｜分片与路由的演化：取模、一致性哈希、Jump Hash 与 Range 分裂

> 单机存储撞上容量与吞吐天花板后，水平分片看似只需一行 `hash(key) % N` 就能搞定，可一旦集群从 10 台扩到 11 台，超过 90% 的键会瞬间换主并打穿后端数据库。读完本章，你能看透从静态取模、一致性哈希、虚拟节点、HRW、Jump Hash、Maglev 查找表到动态 Range 分裂的六代演进逻辑，在设计缓存集群、四层负载均衡与分布式数据库时选对数据分布引擎，避开雪崩、偏斜与热点陷阱。

## 核心结论

- **取模分片的本质缺陷是全局耦合**：集群从 $`N`$ 台扩容到 $`N+1`$ 台时，`hash(k) % N` 会迫使 $`\frac{N}{N+1}`$ 比例的键重新映射；在 `10 -> 11` 扩容实测中，高达 `90.91%` 的键改变归属，而数学下限仅有 `9.09%`，两者相差整整十倍。
- **裸一致性哈希解决了迁移率，却换来致命偏斜**：每台物理机只在圆环上放 1 个节点时，10 节点承载 50,000 个键的负载标准差高达 `79.74%`，最忙节点吃下 `3.13` 倍均值流量，且单机宕机后其 100% 压力会瞬间砸向唯一的顺时针邻居，引发多米诺雪崩。
- **虚拟节点是一把双刃剑，并非越多越好**：每节点配置 150 个 Vnodes 可将负载标准差从 `79.74%` 压低至 `7.02%`（最大负载 `1.15x`），但过度切分会让 Gossip 元数据急剧膨胀，并把任意双节点或三节点并发故障的数据丢失概率推向近乎 100%；这也是 Apache Cassandra 在 4.0 将默认 `num_tokens` 从 `256` 猛砍至 `16` 的直接原因。
- **零内存与极速查表各有硬边界**：Google Jump Consistent Hash 仅用 5 行 C 代码就能在 $`O(\ln N)`$ 时间内做到 `1.34%` 的极低标准差和 `8.98%` 的最小迁移率，却死锁在「桶编号必须连续 `0..N-1`」的约束里，无法摘除中间节点；Google Maglev 靠双哈希素数表把 L4 转发查表压进 $`O(1)`$ 数组寻址，但和所有哈希算法一样彻底粉碎了键的字典序。
- **需要范围查询时，必须跨越哈希高墙转向有序分片**：所有纯哈希算法都会把相邻主键打散到不同物理机，使区间扫描退化为全集群扇出风暴；工业界由此分化出固定槽位（Redis 16,384 Slots）、混合哈希加排序键（DynamoDB）与动态 Key-Range 分裂（Bigtable / Spanner / TiKV / CockroachDB）三条主流路线，并靠 Raft 日志原子切分与 Epoch 路由屏障守住在线分裂的正确性。

---

## 死胡同的起点：为什么一行 `hash(k) % N` 会把源站打穿

所有分布式存储故事的开场几乎都长得一样：一台机器的磁盘装不下业务数据，或者单机内存扛不住每秒几十万次读请求，于是工程师决定买 10 台机器，把数据水平拆成 10 份。

最直觉的路由公式只需要半秒钟就能敲出来：

$$\text{server}(k) = \text{hash}(k) \bmod N$$

这行代码优雅得令人心动。客户端不需要查任何中央路由表，不用维护状态，算一次哈希再做一次取模，耗时不过几十纳秒，就能在 $`O(1)`$ 时间内直达目标机器。只要哈希函数足够均匀，10 台机器分到的键数量几乎完全一致。

灾难发生在业务大促前夜的扩容时刻。运维同学看着 10 台缓存集群的内存水位逼近 85%，决定加 1 台机器缓解压力，把配置里的 $`N = 10`$ 改成 $`N = 11`$。接下来发生的事情，是无数后端工程师职业生涯里第一次真切体会到什么叫「数学的反噬」。

让我们用一点初等数论算一笔明白账单：对于一个随机分布的整数哈希值 $`h`$，它在扩容前后依然留在同一台机器上的充要条件是

$$h \bmod 10 = h \bmod 11$$

因为 10 和 11 互质，由中国剩余定理可知，$`h \bmod 110`$ 在 $`[0, 109]`$ 上均匀分布。上述等式成立当且仅当 $`h \bmod 110 \in \{0, 1, 2, \dots, 9\}`$——也就是说，每 110 个连续的哈希值里，只有前 10 个在扩容后留在原地，剩下整整 100 个全部换了新东家：

$$P_{\text{moved}}(10 \to 11) = 1 - \frac{10}{110} = \frac{10}{11} \approx 90.91\%$$

更一般地，只要 $`N`$ 与 $`N+1`$ 互质（任何相邻两个正整数都天然互质），从 $`N`$ 台扩到 $`N+1`$ 台，或者其中 1 台机器故障掉线导致集群从 $`N+1`$ 缩到 $`N`$ 台，取模路由触发的全局重映射比例恒为：

$$P_{\text{moved}}(N \leftrightarrow N+1) = \frac{N}{N+1}$$

如果集群原本有 100 台缓存服务器，仅仅挂了 1 台，就会有 $`99/100 = 99\%`$ 的缓存键瞬间失效。哪怕原本 99% 的读流量都被缓存挡在门外，故障发生的那一秒，打向后端关系型数据库的查询量会瞬间放大近百倍——原本只承接 1% 流量的数据库连反应时间都没有就会被直接击穿。

有人可能会灵机一动：既然加 1 台这么惨，那我每次扩容都翻倍（$`N \to 2N`$）行不行？翻倍确实好一点，因为 $`h \bmod 2N`$ 等于 $`h \bmod N`$ 的概率恰好是 50%，旧数据的搬迁量减半了；但 50% 的缓存瞬间失效依然足以酿成重大事故，而且当集群规模长到 500 台时，为了加 10% 的余量被迫一次性采购 500 台新机器，财务审批根本不可能通过。

![数据分片与路由算法的六代演进：从朴素取模到动态 Range 分裂](assets/09-consistent-hashing-sharding/fig-01.svg)

真正的问题出在路由公式把「键的归属」和「集群总节点数 $`N`$」死死绑在了一起。要打破这个魔咒，必须寻找一种新的映射机制：当集群从 $`N`$ 台扩到 $`N+1`$ 台时，只有真正需要搬给新机器的那 $`\frac{1}{N+1}`$ 数据发生迁移，其余 $`\frac{N}{N+1}`$ 的键纹丝不动。

---

## 1997 年的破局：Karger 一致性哈希与 Akamai 的诞生

1995 年前后，万维网正处在第一次爆发期。只要某个新闻网站放出一段热门视频或大事件报道，成千上万的浏览器就会同时冲向同一台 Web 服务器，把它挤到彻底瘫痪——当时互联网圈管这叫「Slashdot 效应」或热点拥塞（Hot Spots）。万维网发明人 Tim Berners-Lee 在 MIT 遇到算法教授 Tom Leighton 时，顺口抛出一个挑战：能不能设计一套分布式缓存算法，把热门内容动态铺开到互联网边缘的成百上千台缓存机上，且在节点频繁加入和宕机时依然不乱套？

1997 年，MIT 的 David Karger、Eric Lehman、Tom Leighton、Matthew Levine、Daniel Lewin 和 Rina Panigrahy 在理论计算机顶会 STOC 上发表了那篇载入史册的论文《Consistent Hashing and Random Trees》[[1]](https://dl.acm.org/doi/10.1145/258533.258660)。次年，Leighton 和自己的博士生 Daniel Lewin 拿着这套算法创立了 Akamai Technologies，直接开创了现代 CDN 行业。

Karger 等人的想法事后看简单得令人拍案叫绝：既然 `hash(k) % N` 死在分母 $`N`$ 会变，那就把模数永远锁死在一个极大常数上——例如 $`2^{32}`$（或者单位圆周 $`[0, 1)`$），首尾相接卷成一个封闭的哈希环（Hash Ring）。

映射规则只有两步：

1. **物理节点上环**：用同一个哈希函数计算每台服务器标识（如 IP 与端口）的哈希值 $`h(\text{Node}_i) \in [0, 2^{32}-1]`$，把它们钉在圆环的对应刻度上。
2. **数据键顺时针找主**：对任意数据键 $`k`$ 计算 $`h(k) \in [0, 2^{32}-1]`$，从这个刻度出发沿顺时针方向往前走，遇到的第一台物理服务器就是 $`k`$ 的宿主（如果走过 $`2^{32}-1`$ 还没遇到节点，就绕回 0 继续走）。

![一致性哈希环与节点加入：为何扩容只切走逆时针相邻的一小段弧](assets/09-consistent-hashing-sharding/fig-02.svg)

观察一下图中的扩容瞬间。假设环上原本有 `Node 1`、`Node 2`、`Node 3` 三台节点。此时把新节点 `N4` 插入 `Node 1` 和 `Node 2` 之间。沿着圆环扫一圈你会发现：

- 落在弧段 `(Node 1, N4]` 里的键（如图中的 `k1`），原本顺时针走会撞到 `Node 2`，现在半路先撞上了 `N4`，所以它们需要从 `Node 2` 迁往 `N4`；
- 落在弧段 `(N4, Node 2]` 里的键（如 `k2`）依然归 `Node 2`；
- 落在 `Node 2 -> Node 3` 与 `Node 3 -> Node 1` 弧段里的键（如 `k3`、`k4`）完全不知道集群里来过新成员，归属丝毫未变。

论文为这类映射严格定义了三大理论性质 [[1]](https://dl.acm.org/doi/10.1145/258533.258660)：

- **平衡性（Balance）**：所有键尽可能均匀地落到各个物理桶里，每个节点承载的键比例接近 $`1/N`$。
- **单调性（Monotonicity）**：当新节点加入集群时，数据键只允许从旧节点迁往新节点，绝不允许在两个旧节点之间互相倒腾；在 $`N \to N+1`$ 扩容时，期望迁移率恰好命中数学下限 $`\frac{1}{N+1}`$。
- **分散性（Spread）与负载界（Load）**：即使不同客户端因为网络分区看到略有差异的存活节点子集，同一个键也不会被胡乱映射到过多不同的缓存节点上，且任意单台缓存节点承载的不同键总数有严格上界。

用工程实现时，这圈环甚至不需要真的画成链表：只要把所有节点的哈希值排个序放进连续数组，每次路由对 $`h(k)`$ 做一次二分查找（`bisect_left`），复杂度不过 $`O(\log N)`$。看起来，人类已经彻底驯服了分布式分片。

---

## 裸哈希环的残酷真相：偏斜 3.13 倍与虚拟节点的隐形账单

只要你真把「每台物理机在环上落 1 个点」的裸一致性哈希放进机房跑上一周，就会发现论文里轻描淡写的一句假设藏着多大的坑。

在圆周上独立随机撒下 $`N`$ 个点，把圆周切成 $`N`$ 段弧。直觉可能会骗你：既然是随机均匀分布，每段弧长应该都差不多在 $`1/N`$ 附近吧？概率论会立刻给你泼一盆冷水。把单位圆周随机切成 $`N`$ 段，最短弧长的期望大约只有 $`\frac{1}{N^2}`$，而最长弧长的期望服从调和级数：

$$\mathbb{E}[L_{\max}] = \frac{H_N}{N} \approx \frac{\ln N + \gamma}{N}$$

当 $`N = 10`$ 时，$`H_{10} \approx 2.93`$——也就是说，即使使用密码学级完美均匀的哈希函数，仅仅因为节点数量少、随机落点存在天然聚簇，运气最差的那台机器平均也要吃下接近 3 倍于均值的键空间。在后面运行的 `tools/sim.py hash_ring` 实测里（10 台节点承载 50,000 个键），1 个虚拟节点的裸环标准差高达 `79.74%`，最忙节点负载确实冲到了均值的 `3.13` 倍。

偏斜只是第一重打击，裸哈希环还有第二重更要命的故障模式：单点雪崩链（Cascading Failover）。当 `Node 2` 突然断电下线，它所管辖的整段弧上 100% 的流量会一股脑全部压到顺时针方向的唯一邻居 `Node 3` 头上。如果 `Node 3` 原本水位就在 60%，瞬间翻倍到 120% 后立刻 OOM 崩溃；接着 `Node 2 + Node 3` 两台机器的流量叠加在一起砸向 `Node 1`，整个集群就像推倒一排多米诺骨牌一样在几十秒内全军覆没。同理，扩容时新加入的 `N4` 也只替它的顺时针邻居 `Node 2` 分担了一半压力，其他 9 台机器连一口气都喘不上。

### 虚拟节点（Virtual Nodes）：把大石块砸成细沙

其实 Karger 等人在 1997 年原论文里就已经给出了数学补丁：别让每台物理机只落 1 个点，而是给每台物理机分配 $`V = \Omega(\log N)`$ 个虚拟标识，分散钉在环上 [[1]](https://dl.acm.org/doi/10.1145/258533.258660)。十年后，Amazon 在 SOSP 2007 的经典论文《Dynamo: Amazon's Highly Available Key-value Store》中将这一技巧正式命名为虚拟节点（Virtual Nodes，简称 Vnodes）并推向了全行业 [[2]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)。

做法非常直接：物理机 `node-3` 不再只计算一次 `hash("node-3")`，而是生成 `node-3#v0`、`node-3#v1`……`node-3#v149` 共 150 个虚拟节点全部打上哈希环。只要键顺时针落在 `node-3` 的任意一个虚拟节点上，路由就指向物理机 `node-3`。

根据中心极限定理，每台物理机的总负载等于 $`V`$ 段独立指数分布弧长之和，其相对标准差大约按 $`\frac{1}{\sqrt{V}}`$ 收敛：

$$\text{CV}(V) \approx \frac{1}{\sqrt{V}}$$

代入几个数字感受一下威力：当 $`V = 1`$ 时理论变异系数约 100%（实测 `79.74%`）；当 $`V = 10`$ 时理论约 31.6%（实测 `29.48%`）；当 $`V = 150`$ 时理论约 8.16%（实测 `7.02%`，最大节点与均值比从 `3.13` 压平到 `1.15`）。

除此之外，Vnodes 还免费赠送了两份工程大礼：

1. **故障与扩容的均匀分摊**：当一台拥有 150 个 Vnodes 的物理机宕机，它的 150 段细碎弧段分散在整个圆环各处，顺时针邻居恰好涵盖集群里几乎所有存活机器——于是故障流量被均匀摊薄到全部 $`N-1`$ 台机器上，每台只多承接约 $`\frac{1}{N-1}`$ 的额外流量，彻底斩断单邻居雪崩链。
2. **异构硬件按能力配权**：机房里既有老旧的 8 核 64 GB 机器，也有新采购的 32 核 256 GB 机器。只要给老机器配 50 个 Vnodes、给新机器配 200 个 Vnodes，无需改动一行路由算法，流量与存储容量就会严格按 1:4 自动对齐。

![50,000 键负载偏斜实测对比：1 Vnode 裸环 vs 150 Vnodes vs Jump Hash](assets/09-consistent-hashing-sharding/fig-03.svg)

### 工业界的惨痛反转：为什么虚拟节点越多越危险

故事讲到这里，教科书通常会打完收工，留下一句「生产环境建议每节点配 100–256 个虚拟节点」。然而真实机房里的分布式数据库工程师们，在接下来十年里为这句建议交出了惨痛的学费。

最早撞墙的是 Amazon Dynamo 团队自己 [[2]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf) 和开源界的 Apache Cassandra 社区 [[10]](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html)。Cassandra 在 1.2 版本引入 Vnodes 时，为了在 3–10 台机器的小集群里也能看起来足够均匀，拍脑袋把默认配置 `num_tokens` 设成了 `256`。结果当用户集群规模扩大到上百台物理机后，三个灾难接踵而至：

第一，元数据体积与路由表爆炸。一个 1,000 节点的集群如果每台挂 256 个 Vnodes，哈希环上就有整整 256,000 个条目。每次节点通过 Gossip 交换拓扑状态、每次客户端拉取全量路由表、每次在内存里二分查找，都会吃掉可观的带宽、内存与 CPU L1/L2 Cache 命中率。

第二，修复与扩容的扇出风暴。当 1 台挂有 256 个 Vnodes 的物理机硬盘彻底损坏需要换新机补数据时，它的 256 段令牌区间散落在全集群几乎每一台存活节点的副本里。于是新节点启动（Bootstrap）或运行反熵修复（Repair，详见 [DIST-10](./10-dynamo-quorum-anti-entropy.md)）时，不得不向全集群上百台节点同时发起数百条流式传输连接，把整个集群网络和每台机器的磁盘 I/O 拖进泥潭。

第三，也是最隐蔽、最致命的一条——多节点并发故障时的数据丢失爆炸半径暴增。设想一个 100 台物理机、三副本（$`\text{RF} = 3`$）的集群，恰好在同一小时内因为同一批次固件缺陷同时宕掉了 3 台机器：

- 如果每台物理机只有 1 个连续令牌段（无 Vnodes），100 台节点在环上总共只有 100 组不同的连续三元组副本集合（每组由相邻 3 台物理机构成）。任意抽掉 3 台物理机恰好命中同一组三副本集合的概率只有 $`\frac{100}{\binom{100}{3}} = \frac{100}{161{,}700} \approx 0.06\%`$。
- 可一旦每台物理机被切成 256 个随机散落的 Vnodes，环上就凭空冒出了 $`100 \times 256 = 25{,}600`$ 段细碎的令牌区间，每一段都由 3 台几乎完全随机的物理机共同持有副本。此时全集群里任意 3 台物理机共同拥有至少一个令牌段全部 3 份副本的概率，会从 `0.06%` 飙升至超过 `15%`；而如果集群规模是 50 台物理机、每台 256 Vnodes（12,800 段区间），在总共只有 $`\binom{50}{3} = 19{,}600`$ 种三机组合的池子里随机抽 12,800 次，任意 3 台机器同时宕机几乎有近半数概率造成至少一段数据彻底失去全部 3 个副本。只要任意两台节点同时掉线，Quorum 读（$`R = 2`$）就会立刻对全集群相当一部分请求直接报错不可用。

【开源缺陷与演进】正因如此，Cassandra 社区先是在 CASSANDRA-7032 中由 Branimir Lambov 引入了确定性的智能令牌分配算法（不再纯随机撒点，而是主动挑选能让最大弧长最小化的切分位置）[[11]](https://issues.apache.org/jira/browse/CASSANDRA-7032)，随后在 CASSANDRA-13701 中干脆将 Cassandra 4.0 起的默认 `num_tokens` 从 `256` 断崖式下调到了 `16`（甚至在智能分配器配合下低至 4–16 就能把偏斜压在 10% 以内）[[12]](https://issues.apache.org/jira/browse/CASSANDRA-13701)。

而 Amazon Dynamo 团队在 2007 年的 SOSP 论文 §6.2 里也诚实记录了同样的觉醒过程：他们最初用随机 Vnodes（Strategy 1），很快发现每次加减节点都要重新切分区间、重建所有 Merkle Tree，运维成本极高；最终转向了 Strategy 3——把整个哈希空间预先静态划分成固定数量 $`Q`$ 个等宽分区（$`Q \gg N`$，且与节点数彻底解耦），每台物理机领走 $`Q/N`$ 个完整分区，分区边界永远不变，迁移数据时直接把整个分区文件打包拷贝过去 [[2]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)。你看，Dynamo 兜了一大圈，亲手推开了后来 Redis 固定 Hash Slots 的大门。

---

## 跳出圆环的三条奇路：HRW、Jump Hash 与 Google Maglev

当存储团队忙着在哈希环上调教 Vnodes 数量时，另一批做代理缓存、分片计算和四层负载均衡的工程师提出了一个更叛逆的问题：我们为什么非要画一个圆环，再去维护一张沉重的 Vnodes 排序表不可？

过去三十年里，工业界跳出哈希环框架，走出了三条极具巧思的纯算法路线。

### 奇路一：Rendezvous / HRW 最高随机权重哈希（1998）

几乎与 Karger 的一致性哈希论文同期，密歇根大学的 David Thaler 与 Chinya Ravishankar 在 1996 年技术报告与 1998 年 IEEE/ACM Transactions on Networking 论文中独立提出了 Rendezvous Hashing，又名最高随机权重哈希（Highest Random Weight，HRW）[[3]](https://ieeexplore.ieee.org/document/663936)。

HRW 的思路彻底抛弃了圆环和排序表。给定一个键 $`k`$ 和当前所有存活节点集合 $`S = \{s_1, s_2, \dots, s_N\}`$，路由规则只需要把键和每个节点拼在一起算一次哈希权重，选出得分最高的那个节点：

$$\text{owner}(k) = \arg\max_{s_i \in S}\ \text{weight}(k, s_i)$$

别小看这短短一行公式，它同时解锁了哈希环很难优雅处理的三大特性：

1. **零虚拟节点、天然近乎完美的均匀性**：因为对每个键而言，哪台节点得分最高是完全独立同分布的均匀抽签，根本不存在圆环随机弧长偏斜，无需任何 Vnodes，负载标准差自然贴近二项分布理论下限。
2. **原生多副本选主无坑**：在 Vnodes 哈希环上选 3 个副本时，顺时针走经常会连续遇到同一台物理机的不同虚拟节点，必须手写去重跳过逻辑（Dynamo 论文专门为此定义了 Preference List）；而在 HRW 里，直接把 $`N`$ 个节点的得分从高到低排个序取前 3 名，天然就是 3 台互不相同的物理机。
3. **节点增删严格最小迁移**：只有原先排第一的节点下线时，键才会自动落到原本排第二的节点手里；加入新节点时，也只有新节点得分恰好超过原冠军的那 $`\frac{1}{N+1}`$ 键会迁移。

那为什么 HRW 没有一统江湖？看复杂度就知道了：每查一个键，都必须对全部 $`N`$ 台节点各算一遍哈希，时间复杂度是 $`O(N)`$。当后端只有几十台代理服务器（如 Envoy、CDN 回源网关、Kafka 分区或中小型对象存储节点）时，几十次 Murmur3/xxHash 运算耗时不到一微秒，HRW 简单到令人愉悦；可一旦集群扩大到几千上万台节点，每次请求算一万次哈希就会直接烧光 CPU（虽然后续学术界提出了分层 Skeleton HRW 将复杂度压到 $`O(\log N)`$，但实现复杂度也随之回升）。

### 奇路二：Jump Consistent Hash（Google 2014）—— 5 行 C 代码的数学魔术

2014 年，Google 的 John Lamping 和 Eric Veach 在 arXiv 上放出一篇只有 6 页的短论文《A Fast, Minimal Memory, Consistent Hash Algorithm》[[4]](https://arxiv.org/abs/1406.2294)。论文里的核心算法叫 Jump Consistent Hash，完整源码短到可以印在文化衫上：

```c
// Lamping & Veach (Google, 2014) Jump Consistent Hash 完整实现
int32_t JumpConsistentHash(uint64_t key, int32_t num_buckets) {
    int64_t b = -1, j = 0;
    while (j < num_buckets) {
        b = j;
        key = key * 2862933555777941757ULL + 1;
        j = (b + 1) * (double(1LL << 31) / double((key >> 33) + 1));
    }
    return b;
}
```

第一次读这 5 行代码的人几乎都会揉眼睛：没有哈希环，没有数组，没有内存分配，没有排序表，甚至连哈希函数本体都只是一个 64 位线性同余伪随机数生成器（LCG，以 `key` 为种子），它是怎么做到一致性哈希的？

背后的概率论推导干净得像一首诗。先看一个朴素的 $`O(N)`$ 版本：设想桶数从 1 个依次增加到 2、3、……、$`N`$ 个，用 `key` 作为伪随机数种子 `rng(key)`。

- 只有 1 个桶（编号 `0`）时，任何键都只能落入桶 `0`。
- 桶数从 $`j`$ 增到 $`j+1`$ 时（加入新桶编号 $`j`$），为了满足一致性哈希的最小迁移性质，键必须以概率 $`\frac{1}{j+1}`$ 跳入新桶 $`j`$，以概率 $`\frac{j}{j+1}`$ 留在旧桶里。

只要一路从 $`j = 1`$ 掷硬币掷到 $`N - 1`$，最后停在哪个桶就返回哪个桶。显然，它天然满足绝对均匀（归纳法立证每个桶概率严格为 $`1/N`$）和绝对最小迁移（从 $`N`$ 扩到 $`N+1`$ 时只多掷一次硬币，严格只有 $`1/(N+1)`$ 的键跳去新桶 $`N`$）。

Lamping 和 Veach 的天才之处在于把这 $`N`$ 次掷硬币压缩成了 $`O(\ln N)`$ 次「大跳跃」。假设键当前正待在桶 $`b`$ 里，我们直接问：它下一次真正发生跳跃的桶号 $`j`$ 会落在哪里？键在经过 $`b+1, b+2, \dots, k-1`$ 这些新桶时一直没跳、直到至少 $`k`$ 才跳（即 $`j \ge k`$）的概率，是一串美妙的裂项相乘：

$$P(j \ge k) = \frac{b+1}{b+2} \cdot \frac{b+2}{b+3} \cdots \frac{k-1}{k} = \frac{b+1}{k}$$

于是只需生成一个 $`(0, 1]`$ 区间内的均匀随机数 $`r`$，令 $`r \le \frac{b+1}{k}`$ 解出最大的整数 $`k`$，就一步算出下一次真正起跳的位置：

$$j = \left\lfloor \frac{b + 1}{r} \right\rfloor$$

因为每次跳跃的期望步长与当前桶号 $`b`$ 成正比，从 0 跳出 $`N`$ 所需的循环次数期望仅为调和数 $`H_N \approx \ln N + 1`$。当 $`N = 10{,}000`$ 时，循环平均只跑 10 次，耗时仅几十纳秒，零字节内存占用，在我们的 50,000 键仿真里交出了惊人的 `1.34%` 负载标准差和 `8.98%` 扩容迁移率（理论下限 `9.09%`）。

但天下没有免费的午餐。Jump Consistent Hash 有一个极其致命的工程硬伤：它只能输出从 `0` 到 `N - 1` 的连续整数桶编号，完全无法命名节点，更无法摘除任意中间节点。

假如集群有 10 台缓存主机 `0..9`，此时 `3` 号机电源烧了。如果你把 `num_buckets` 从 10 改成 9，Jump Hash 会认为消失的是尾部 `9` 号机，继续疯狂往挂掉的 `3` 号机发请求；如果你把存活的 9 台机器重新编号为 `0..8`，那么原先的 `4..9` 号机全都会错位改名，触发超过 50% 的灾难性重映射。

因此，Jump Consistent Hash 绝不适合直接对接随时可能上下线的无状态物理缓存节点或代理后端；它真正的黄金舞台，是把键映射到一组「逻辑编号永远连续、底层各自带高可用副本组」的持久化存储分片（例如 1,024 个只增不减的 Raft/主从分片组，每组内部故障由主从切换消化，对上层路由永远表现为稳定的整数槽位 `0..1023`）。

### 奇路三：Google Maglev 查找表（NSDI 2016）与有界负载一致性哈希（SODA 2018）

如果场景正好与 Jump Hash 相反——你正在写一台面向全网入口的四层（L4）软件负载均衡器，每秒要转发数百万个 TCP/UDP 数据包，后端 Web 服务器随时会发布重启或宕机，既要求任意中间节点上下线不打断存量 TCP 长连接，又要求单包查表必须在几纳秒内完成——该怎么办？

2016 年，Google 在 USENIX NSDI 上公开了支撑其全球入口流量十年的软件四层负载均衡器 Maglev [[7]](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud)。如果每来一个 IP 包都去跑一遍 $`O(N)`$ 的 HRW 或者在几十万项 Vnodes 环上做二分查找导致 L3 Cache Miss，千万级 PPS 的转发核瞬间就会被拖垮。Maglev 选择用极小的离线重算成本换取极致的在线 $`O(1)`$ 查表：

1. 预先选定一个远大于后端数量 $`N`$ 的素数作为查找表长度 $`M`$（论文示例为 `65537`，约 256 KB，恰好能稳稳塞进现代 CPU 的 L2/L3 缓存里）。
2. 为每台存活的后端服务器 $`b_i`$ 用两个独立哈希函数生成 `offset` 和 `skip`：
   $$\text{offset}_i = h_1(b_i) \bmod M, \qquad \text{skip}_i = (h_2(b_i) \bmod (M - 1)) + 1$$
   由于 $`M`$ 是素数且 $`1 \le \text{skip}_i < M`$，序列 `permutation[i][j] = (offset_i + j * skip_i) mod M` 构成 $`0..M-1`$ 的一个完整排列。
3. 所有后端按轮询（Round-Robin）方式轮流上场「占座」：轮到后端 $`b_i`$ 时，它沿着自己的偏好排列往前看，找到第一个还空着的槽位就写上自己的编号，然后把话筒交给下一台后端，直到 `M` 个槽位全部填满。

这套轮询填表法的效果堪称艺术品：

- **在线查表纯 $`O(1)`$**：数据包进来，对五元组（源/目的 IP、端口、协议）算一次哈希取模 `M`，直接读一次数组 `lookup[hash(5-tuple) % M]` 就拿到后端机器，连分支跳转都几乎没有。
- **接近绝对均匀的负载**：因为每台后端严格轮流各占一格，最终各后端在表里占据的槽位数最多相差 1 个（在 `M = 65537`、1,000 台后端时偏斜不到 1.5%）。
- **极低的后端变动扰动**：当 1 台后端掉线重新填表时，绝大多数槽位的原主人依然先手抢到自己的老位子，只有约 $`1\%\sim 2\%`$ 原本不该动的槽位会因抢座连锁反应顺延移位；再叠加每台 Maglev 本地的 5 元组连接跟踪表（Connection Tracking Table），即使发生微小的表项漂移，已建立的存量 TCP 长连接也不会闪断 [[7]](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud)。

顺带一提，在 CDN 与大流量缓存领域，还有一块一致性哈希长期没啃下来的硬骨头：热点键（Hot Key）。无论 Vnodes 怎么均匀、Maglev 怎么精准，只要全网一千万观众同时点击同一条爆款短视频，这一个键永远只会命中同一台边缘缓存机，把它瞬间压垮。

2016–2018 年，Google Research 的 Vahab Mirrokni、Mikkel Thorup 与 Morteza Zadimoghaddam 提出了有界负载一致性哈希（Consistent Hashing with Bounded Loads）[[5]](https://arxiv.org/abs/1608.01350)，Vimeo 工程团队率先将其投入全球视频 CDN 生产环境并公开了令人惊艳的效果 [[6]](https://medium.com/vimeo-engineering-blog/improving-load-balancing-with-a-new-consistent-hashing-algorithm-9f1bd75709ed)。它的规则极其直观：为每台服务器设定一个实时并发上限 $`C = \lceil (1 + \epsilon) \cdot \frac{\text{总在途请求数}}{N} \rceil`$（例如 $`\epsilon = 0.25`$ 即允许超出均值 25%）；当某个热点键顺时针命中的主节点已经触顶 $`C`$ 时，路由不再硬塞，而是沿着哈希环继续顺时针往下找，把溢出流量交给下一个未满负荷的节点。这样既在正常流量下保持高缓存局部性，又用严格的数学天花板彻底消灭了单机热点过载。

---

## 所有哈希分片共同的高墙：范围查询与动态 Range 分裂

走过取模、一致性哈希、Vnodes、HRW、Jump Hash 与 Maglev，我们似乎已经把「把键均匀打散到多台机器」这件事做到了物理极限。可一旦把这套武器搬进分布式数据库里，一条最普通的 SQL 语句就能把前面五代算法瞬间打回原形：

```sql
SELECT order_id, amount
FROM orders
WHERE user_id = 42 AND created_at BETWEEN '2026-12-01' AND '2026-12-07';
```

所有哈希函数的核心使命，就是把输入里哪怕 1 个比特的微小差异彻底打碎、映射成毫无规律的伪随机输出。`orders:42:2026-12-01` 可能落在第 3 号分片，`orders:42:2026-12-02` 可能飞去第 97 号分片。结果就是：任何纯哈希分片都会彻底摧毁键的字典序（Lexicographical Order）。

面对区间查询、前缀扫描（`LIKE 'user_42%'`）、按时间倒序翻页或者二级索引范围遍历，纯哈希集群只剩下一个笨办法——Scatter-Gather（广播扇出聚合）：协调节点把同一条查询同时发给集群里的全部 $`N`$ 个分片，等最慢的那台分片扫完并返回，再在内存里做归并排序。集群越扩容、分片数 $`N`$ 越大，单次范围查询消耗的总 CPU 和受长尾延迟（P99）拖累的程度就越惨烈。

这堵无法绕过的高墙，把整个分布式数据库世界永久劈成了两半：不需要全局有序扫描的缓存与 KV 系统留在了哈希阵营（演进出固定 Hash Slots 与混合键），而必须支持区间扫描、二级索引与分布式 SQL 的系统，则毅然转向了 Key-Range 动态分片——这条由 Google Bigtable（OSDI 2006）[[14]](https://research.google/pubs/bigtable-a-distributed-storage-system-for-structured-data/) 与 Spanner（OSDI 2012）[[15]](https://research.google/pubs/spanner-googles-globally-distributed-database/) 开创，如今由 TiKV [[16]](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf) [[17]](https://tikv.org/deep-dive/key-value-engine/overview/) 与 CockroachDB [[18]](https://www.cockroachlabs.com/docs/stable/architecture/distribution-layer) 发扬光大的路线。

### Range 分片的运作方式：把全库切成连续的百科全书卷册

Range 分片的思路就像图书馆整理一套 26 卷的百科全书：不再对词条做哈希，而是直接按原始键的字节序把整个键空间切成一段段左闭右开的连续区间，例如 `["" , "b")`, `["b", "f")`, `["f", "m")`, `["m", "")`。在 Bigtable 里一段区间叫 Tablet，在 TiKV 里叫 Region（默认约 96 MB），在 CockroachDB 里叫 Range（默认 512 MB）[[18]](https://www.cockroachlabs.com/docs/stable/architecture/distribution-layer)。

每一段连续 Range 底层对应一个独立的共识复制组（我们在 [DIST-07](./07-raft-in-industry.md) 详拆过的 Multi-Raft 或 Multi-Paxos）。因为相邻的键物理上紧紧挨在同一个 LSM-Tree（如 RocksDB / Pebble）的有序 SSTable 文件里，范围查询只需定位到起始键所在的 Range，然后顺着磁盘顺序读一路扫下去即可，几乎零扇出放大。

可一旦数据持续写入，某个 Range 膨胀到 96 MB 或 512 MB 上限，或者某个区间突然涌入极高 QPS 热点，系统必须在不停服、不阻塞外部读写、不丢失线性一致性的前提下，把这一段一分为二（Online Split）。这一步的工程精妙之处，远比在白板上画一条切分线复杂得多。

![在线 Range 分裂与 Epoch 路由屏障：如何防止旧缓存写入分裂前的分片](assets/09-consistent-hashing-sharding/fig-04.svg)

以 TiKV 与 CockroachDB 的在线分裂为例，有三个核心设计决定了系统会不会在分裂瞬间写花数据 [[16]](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf) [[17]](https://tikv.org/deep-dive/key-value-engine/overview/) [[18]](https://www.cockroachlabs.com/docs/stable/architecture/distribution-layer)：

1. **零物理搬运的「逻辑瞬间切分」**：很多人误以为把一个 96 MB 的 Region 拆成两个 48 MB 的 Region 需要立刻在磁盘上拷贝 48 MB 数据。实际恰恰相反——在单台 TiKV 节点的本地 RocksDB 里，所有 Region 的键值原本就共存于同一套有序 LSM-Tree 中。分裂操作只需往原 Region `R1` 的 Raft 日志里追加一条特殊的 `AdminSplit(split_key="m", new_region_id=R2)` 指令。当这条日志被多数派提交并 Apply 时，所有副本在完全相同的 Raft Log Index 上原子修改内存与元数据的边界描述：原 `R1` 缩成 `[a, m)`，新 `R2` 诞生为 `[m, z)`，且 `R2` 初始就地继承 `R1` 相同的物理节点集合。整个分裂耗时只有几毫秒，零物理数据拷贝。真正耗时的数据搬迁（把新生成的 `R2` 某几个副本挪去空闲物理机以均衡负载），全部交由后台调度器（如 PD）通过标准的 Raft `AddLearner -> Snapshot -> PromoteVoter -> RemovePeer` 流程异步慢速完成。
2. **Epoch 路由屏障（Epoch Fencing）**：分裂完成后最大的危险来自客户端。客户端为了避免每次读写都去问元数据中心，本地一定会缓存一份路由表（记录着 `[a, z) -> R1`）。假如分裂发生在 $`t = 4.8`$，某个客户端在 $`t = 6.0`$ 仍然拿着过期的本地缓存，把 `Put(key="x")` 发给了已经缩成 `[a, m)` 的 `R1` Leader——如果不加阻拦，`"x"` 就会被写进已经不属于它的旧分片里，彻底破坏数据一致性。因此，每个 Range 的元数据都维护一个严格单调递增的 Epoch，通常包含两个版本号：`version`（每经历一次 Split 或 Merge 加 1）和 `conf_ver`（每经历一次副本成员变更 Add/Remove Peer 加 1）。客户端发出的每一笔 RPC 都必须夹带自己缓存里的 `region_epoch`；服务端在 Raft 提案与 Apply 前硬性校验 `req.epoch == local.epoch`。一旦对不上，立刻拒绝执行并返回 `EpochNotMatch`（甚至顺手把最新的两段分片元数据塞在错误响应里带回），逼迫客户端刷新缓存并重试到正确的 `R2`。整套机制不依赖任何全局时钟同步，纯靠单调版本号守住并发安全。
3. **两阶段冷分片合并（Range Merge）**：业务不仅会插入数据，还会按天 `DROP` 或批量 `DELETE` 历史数据。如果只分裂不合并，跑上一年集群里就会留下一大片只有几 KB 的「空洞 Region」，徒增 Multi-Raft 心跳与元数据开销。可合并比分裂更危险，因为合并涉及两个不同的 Raft 组（源 Region 和目标相邻 Region），没有办法塞进同一条单组 Raft 日志里原子执行。TiKV 为此设计了严谨的两阶段合并协议：先由源 Region 提交 `PrepareMerge` 日志（冻结源分片的所有外部写入、递增 Epoch 挡掉旧客户端、记下源分片最后一条日志游标）；再向目标 Region 提案 `CommitMerge`（目标分片必须先追平源分片冻结前的所有日志条目，确认无遗漏后，一次性把自己的边界吞并扩展到覆盖源分片区间并递增 Epoch），最后安全销毁源 Region。哪怕在两个阶段之间任何节点断电重启，状态机依然能够无损重放或安全回滚。

![动态 Range 分片的全生命周期状态机：从热点分裂到冷分片合并](assets/09-consistent-hashing-sharding/fig-05.svg)

### Range 分片的阿喀琉斯之踵：单调递增写热点

当然，Range 分片也不是银弹。它最出名的陷阱，恰好是哈希分片最不屑一顾的场景：单调递增主键（Monotonic Keys）。

如果业务表用 `AUTO_INCREMENT` 自增主键，或者用当前时间戳 `timestamp` 作为主键前缀，那么每一秒钟涌入的全部新写入都会拥有「当前全表最大的键」，从而 100% 精准砸在最后一个 Range（边界为 `[last_key, +∞)`）的唯一 Leader 节点上。即使你的集群买了 100 台顶配 NVMe 服务器，此时 99 台在旁边嗑瓜子，只有 1 台在拼命抗全网写入。更尴尬的是，哪怕调度器发现热点迅速把这个尾部分片切成了两半，切完之后所有新来的自增主键还是比切分点大，于是 100% 的流量立刻又涌向新诞生的那个更靠右的尾部分片，形成「怎么切都追着尾部打」的热点死循环。

工业界为此沉淀了三套标准解法：

- **前缀打散（Key Salting / Sharded Row ID）**：在单调键前拼上几位随机前缀或哈希高位（例如 TiDB 经典的 `SHARD_ROW_ID_BITS = 4` 或 `AUTO_RANDOM` 主键，把隐藏行号的高位填入随机比特，把顺序写入均匀拆成 16 路并发落入 16 个不同 Range [[16]](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf)；CockroachDB 提供的 `Hash-Sharded Indexes` 在索引键前自动前置取模桶号 [[18]](https://www.cockroachlabs.com/docs/stable/architecture/distribution-layer)）。代偿成本是按时间范围查询时，需要并发扫描这 16 个已知前缀段再归并——以极小、可控的固定扇出（16 路而非全集群 1,000 路）换回线性扩展的写吞吐。
- **反转位序或用 UUIDv4 替换自增 ID**：彻底放弃全局写入顺序，换来全集群均匀落盘（注意 UUIDv7 因为高位自带毫秒时间戳，在 Range 分片数据库里依然会制造尾部写热点，选型时切勿误用）。
- **混合键（Hash Partition Key + Ordered Sort Key）**：这也是 Amazon DynamoDB 选择的中间道路——我们在下一节的工业实现对照里拆开来看。

---

## 工业实现差异：六大系统的分片与路由源码级分叉

同样面对「把海量数据铺到成百上千台机器上」这道考题，六套全球最具代表性的工业系统因为各自的延迟预算、查询语义与硬件假设不同，交出了截然不同的工程答案。

![六大工业级分片与路由架构源码级差异对照](assets/09-consistent-hashing-sharding/fig-06.svg)

| 系统 / 架构 | 分片算法与键映射 | 元数据与路由方式 | 扩容与热点应对 | 范围查询支持 | 典型代价与软肋 |
|---|---|---|---|---|---|
| **Redis Cluster** [[8]](https://github.com/redis/redis/issues/2576) [[9]](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/) | 固定 16,384 个逻辑槽位：`CRC16(key) mod 16384`；支持 `{hash_tag}` 强制多键同槽 | 无中心；每个节点在 Gossip 心跳头携带 `2 KB` 槽位位图（16,384 bit）；客户端缓存映射，错发时收 `MOVED` / `ASK` | 靠运维工具触发按槽位在线迁移（`MIGRATING` / `IMPORTING`），逐 Key 执行 `MIGRATE` 搬运 | 不支持；跨槽多键命令直接报 `CROSSSLOT` | 迁移大 Key 时主线程卡顿；集群逼近千节点时 Gossip 槽位与节点心跳带宽消耗显著 |
| **Apache Cassandra** [[10]](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html) [[12]](https://issues.apache.org/jira/browse/CASSANDRA-13701) | Murmur3 64 位哈希环 + Vnodes（4.0 起默认 `num_tokens = 16`，淘汰旧默认 256） | 去中心化 Gossip 传播 Token Ring 与副本拓扑；智能驱动按 Token-Aware 直连目标副本 | 新节点按确定性分配器认领令牌段，从邻居并行流式拉取数据 | 仅支持同一 Partition Key 内部按 Clustering Key 范围查询；跨分区无序 | 高 Vnodes 放大修复扇出与多机并发故障丢数风险；变更副本拓扑后需持续做反熵修复 |
| **Amazon DynamoDB** [[13]](https://www.usenix.org/conference/atc22/presentation/elhemali) | 混合键：Partition Key 哈希定位物理分区，分区内按 Sort Key 维护有序 B-Tree | 独立 Request Router 层缓存高命中率分区路由表，异步订阅内部元数据服务并按需拉取 | 全自动按 10 GB 容量或读写吞吐阈值触发 Split for Heat；自适应容量动态借用突发配额 | 原生高效支持单 Partition Key 内的 Sort Key 范围查询；跨分区需并行 Scan | 单个热 Partition Key 仍受底层单分区硬件上限（约 1,000 WCU / 3,000 RCU）约束 |
| **Google Maglev** [[7]](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud) | 双哈希生成偏好排列，轮询填满素数长度 $`M`$（如 `65537`）查找表 | 每台转发机独立在本地由存活后端列表构建表；转发纯 $`O(1)`$ 数组寻址，配连接跟踪表 | 后端上下线时本地快速重算查找表，仅极少存量映射漂移，尽量保住 TCP 长连接 | 不适用（面向 L4 五元组数据包转发，无存储键值语义） | 后端集合频繁抖动时需重复 $`O(M \log M)`$ 建表；不适合直接承接有状态持久化存储 |
| **TiKV / TiDB** [[16]](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf) [[17]](https://tikv.org/deep-dive/key-value-engine/overview/) | 纯有序 Key-Range 切片（默认 96 MB/Region），底层 Multi-Raft 复制 | 独立控制面 PD（基于 etcd）维护全量 Region B-Tree 路由；客户端懒加载缓存 + `EpochNotMatch` 刷新 | 按大小、键数与实时热点自动 Split/Merge；自增热点靠 `SHARD_ROW_ID_BITS` 或 `AUTO_RANDOM` 打散 | 原生高效支持任意跨行范围扫描、前缀查询与分布式 SQL 二级索引 | 顺序递增写入天然击中尾部分片；路由缓存穿透与 PD 心跳规模需精细调优 |
| **CockroachDB / Spanner** [[15]](https://research.google/pubs/spanner-googles-globally-distributed-database/) [[18]](https://www.cockroachlabs.com/docs/stable/architecture/distribution-layer) | 全局有序 Key-Range（CockroachDB 默认 512 MB/Range），配 Leaseholder 读主 | 无独立元数据集群：路由表本身存储在两级系统 Range（`meta1`/`meta2`）里自举寻址 | 基于大小与 QPS 自动触发 Load-Based Splitting；支持按地理地域固定 Leaseholder 降跨洲延迟 | 原生支持全局有序扫描与跨 Range 强一致分布式事务 | 突发热点在自动分裂生效前的窗口期仍有延迟抖动；跨 Range 事务需走分布式提交协议 |

这张对照表背后藏着三个极有意思的源码级八卦，值得拆开细品：

### 细节一：为什么 Redis Cluster 的槽位数是 16,384，而不是 65,536？

这是面试与架构评审里最经典的灵魂发问。Redis Cluster 用 `CRC16(key)` 计算键的哈希值，而 `CRC16` 的输出明明是 16 位无符号整数（范围 `0..65535`），作者 Salvatore Sanfilippo（antirez）为什么非要多此一举再对 `16384` 取一次模？

2015 年在 Redis 官方仓库 Issue #2576 里，antirez 亲自算了一笔极其硬核的网络协议账单 [[8]](https://github.com/redis/redis/issues/2576)：

1. **心跳包体积硬约束**：Redis Cluster 没有独立元数据中心，节点之间靠 Gossip 协议每秒互发 `PING/PONG` 心跳（详见 [DIST-15](./15-gossip-membership.md)）。每个心跳包的消息头里必须塞进一个位图（Bitmap），用来宣告「这 16,384 个槽里哪些归我管」。如果用 `65536` 个槽，位图就要占 $`65536 / 8 = 8\text{ KB}`$；缩到 `16384` 个槽，位图直接砍成 `2 KB`。在每秒高频互发心跳的集群里，把基础协议头压在 2 KB 以内能省下极其可观的集群网络带宽。
2. **集群规模上限与压缩收益**：受限于去中心化 Gossip 的收敛带宽，Redis Cluster 在设计目标上就不推荐单集群超过 `1,000` 个主节点 [[9]](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)。对于 1,000 个以内的节点，16,384 个槽平均每节点也能分到十几到上百个槽，颗粒度已经足够做平滑均衡；而且当节点数较少时，槽位位图里大段连续为 `0`，在配置传播压缩时效率更高。
3. **固定槽位带来的两层解耦**：用 `key -> 16384 fixed slots -> physical nodes` 两层映射代替动态哈希环，意味着无论未来怎么加减节点，一个键对应的槽号永远不变。运维迁移数据时只需把槽位 `S` 在源节点标为 `MIGRATING`、目标节点标为 `IMPORTING`；期间如果客户端打到老节点却发现键已搬走，老节点只回一次临时重定向 `ASK`（不改客户端持久缓存），等整槽搬完再切归属并回 `MOVED`（更新持久缓存）[[9]](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)。

### 细节二：Amazon DynamoDB 如何在十年演进里吃下「哈希与范围」两头红利？

2022 年，AWS 团队在 USENIX ATC 发表了里程碑论文《Amazon DynamoDB: A Scalable, Predictably Performant, and Fully Managed NoSQL Database Service》[[13]](https://www.usenix.org/conference/atc22/presentation/elhemali)。与 2007 年那个无主最终一致的 Dynamo 相比，今天的云上 DynamoDB 早已脱胎换骨：底层用 Multi-Paxos 替代无主 Quorum，分片模型则巧妙站在了哈希与范围的黄金分割点上。

DynamoDB 的主键由两段组成：Partition Key（分区键）加可选的 Sort Key（排序键）。路由器对 Partition Key 做哈希来决定数据落进哪一个物理存储分区，而在每一个分区内部，所有共享同一 Partition Key 的记录严格按照 Sort Key 存入有序 B-Tree。

这套混合模型几乎精准踩中了 80% 互联网在线业务的真实访问特征：对于电商订单表，用 `user_id` 做 Partition Key、用 `order_timestamp` 做 Sort Key，既保证了百万用户的写入均匀打散到全集群无尾部热点，又能让「查询某用户最近 30 天订单」在单分区内完成一次极速有序 Range Query，彻底免去全集群广播。更狠的是它的 Split for Heat（热点自动分裂）机制 [[13]](https://www.usenix.org/conference/atc22/presentation/elhemali)：早期版本只要某个分区容量超过 10 GB 才会分裂，而现代 DynamoDB 会持续监控每个分区的实时读写吞吐，哪怕一个分区里只存了 50 MB 数据，只要内部不同键的访问热到触发吞吐告警，后台就会自动挑出一个按吞吐权重平分的切分点把它拆成两个独立分区，并在毫秒级内由 Request Router 无感切换路由。

### 细节三：CockroachDB 自举元数据 vs TiKV 独立 PD

同属纯 Key-Range + Multi-Raft 阵营，TiKV 与 CockroachDB 在「路由表本身放哪儿」这件事上走了两条不同架构路线：

- **TiKV 选了专业分工**：由独立部署的 PD（Placement Driver）集群（底层跑 3 或 5 节点 etcd）统一在内存里维护全库所有 Region 的 B-Tree 路由表，同时兼任全局单调时间戳授时器（TSO）与副本负载均衡调度器 [[16]](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf)。优点是控制面与数据面职责清晰，全局调度视野一目了然；代价是部署架构多了一套必须高可用的 PD 集群，且超大集群下 PD 单点 Leader 的心跳与路由查询压力需要做 Follower 分担与 Region 缓存优化。
- **CockroachDB 选了递归自举**：架构里没有独立 PD 组件，每个节点都是完全对称的二进制进程 [[18]](https://www.cockroachlabs.com/docs/stable/architecture/distribution-layer)。全库所有用户 Range 的位置记录在系统级 `meta2` Range 里，而 `meta2` Range 自己的位置记录在唯一一个 `meta1` Range 里，最后 `meta1` 的位置通过 Gossip 全网广播给所有节点。查找任意一个用户键，最多只需要两跳元数据检索（且几乎全部命中节点本地 RangeDescriptor Cache），一条 `meta1 -> meta2` 两层索引就足以轻松寻址高达 PB 级乃至 EB 级的海量数据（在 512 MB 单 Range 规模下，两级索引理论容量超过 $`10^{18}`$ 字节）。

---

## 可运行仿真：用 50,000 个键亲手拆穿取模雪崩与裸环偏斜

纸上公式讲得再天花乱坠，也不如亲手跑一遍仿真代码看到真实数字震撼。本书配套的零依赖 Python 仿真脚本 `tools/sim.py` 内置了 `hash_ring` 子命令，它用标准的 64 位 BLAKE2b 哈希函数生成 `50,000` 个键（`k:0` .. `k:49999`），完整重现了集群从 `10` 台物理机扩容到 `11` 台时，朴素取模、裸一致性哈希（`vnodes = 1`）、中等虚拟节点（`vnodes = 10`）、充足虚拟节点（`vnodes = 150`）与 Google Jump Consistent Hash 的真实负载标准差、最大节点过载倍数与键迁移比例。

在仓库根目录直接运行：

```bash
python3 tools/sim.py hash_ring
```

你会得到与下面逐字一致的确定性 JSON 输出：

```json
{
  "n_keys": 50000,
  "scale": "10 -> 11",
  "modulo_moved_pct": 90.91,
  "ideal_moved_pct": 9.09,
  "jump_hash": {
    "std_dev_pct": 1.34,
    "moved_pct": 8.98
  },
  "ring": {
    "vnodes_1": {
      "std_dev_pct": 79.74,
      "max_over_avg": 3.13,
      "moved_pct": 6.62
    },
    "vnodes_10": {
      "std_dev_pct": 29.48,
      "max_over_avg": 1.53,
      "moved_pct": 8.49
    },
    "vnodes_150": {
      "std_dev_pct": 7.02,
      "max_over_avg": 1.15,
      "moved_pct": 9.65
    }
  }
}
```

让我们把这组实测数字逐一掰开，看清每一个百分比背后的工程含义：

### 1. 取模雪崩的铁证：`90.91%` vs `9.09%`

在 `50,000` 个键从 10 台扩到 11 台的实验中，`modulo_moved_pct` 精准停在了 `90.91%`，与我们前文用中国剩余定理推出来的理论值 $`\frac{10}{11} = 90.909\%`$ 小数点后两位分毫不差；而理想最小迁移率 `ideal_moved_pct` 仅为 $`\frac{1}{11} = 9.09\%`$。仅仅加了 1 台机器，朴素取模就白白多搬了 81.82% 的无辜数据。如果你把这组数字贴进缓存架构评审 PPT 里，再也没人会提议「先用取模凑合上线以后再改」。

### 2. 裸一致性哈希环的偏斜噩梦：`std_dev 79.74%` 与 `3.13x`

看 `ring.vnodes_1` 这一组，数字触目惊心：

- 10 台节点分 50,000 个键，理想均值是每台 5,000 个键；可每台只落 1 个点时，相对标准差高达 `79.74%`，最倒霉的那台物理机直接吞下了 `3.13` 倍于均值的键（超过 15,600 个键），相当于单机吃掉全集群近三分之一的容量与流量。
- 再看一个极容易被忽略的诡异数字：`vnodes_1` 下的 `moved_pct` 是 `6.62%`，明显低于理想值 `9.09%`。为什么少迁了？这可不是什么好消息——这恰恰说明新加入的第 11 台物理机 `node-10#v0` 随机落进了一段原本就很窄的弧里，只帮集群分担了 `6.62%` 的微薄负载，最忙的那台 `3.13x` 热点机器很可能连一丁点流量都没被切走。

### 3. 虚拟节点的收敛曲线：`79.74% -> 29.48% -> 7.02%`

当把每节点虚拟节点数从 `1` 提升到 `10` 再提升到 `150` 时，曲线严格沿着 $`1/\sqrt{V}`$ 的统计规律向下收敛：

- `vnodes = 10`：标准差砍掉超过一半（降到 `29.48%`），最大过载倍数从 `3.13x` 压到 `1.53x`，迁移率回升至 `8.49%`；但 53% 的峰值过载在生产容量规划里依然意味着必须常年多买一半冗余机器。
- `vnodes = 150`：标准差进一步压低至 `7.02%`，最忙机器只比均值多干 15% 的活（`max_over_avg = 1.15`），扩容迁移率 `9.65%` 紧贴 `9.09%` 理论下限。同时别忘了我们在前文算过的另一笔账单：在纯内存无复制的缓存集群里（如 Memcached 客户端环），150–200 个 Vnodes 几乎是完美甜点；可在三副本强持久化存储（如 Cassandra）里，直接照搬 150–256 个纯随机 Vnodes 会大幅抬高修复扇出与多机故障丢数风险，此时应该改用「低 Vnodes（如 16）+ 确定性令牌分配器」或「固定槽位映射」。

### 4. Jump Consistent Hash 的数学降维打击：`std_dev 1.34%` 与 `8.98%`

最后看 `jump_hash`：零字节内存表、5 行循环代码，在完全相同的 50,000 个键上跑出了 `1.34%` 的惊人标准差（比 150 个 Vnodes 的哈希环还均匀 5 倍以上）和 `8.98%` 的几乎零冗余迁移率。对于 50,000 个键均匀独立落入 10 个桶的理论二项分布标准差，计算如下：

$$\text{CV}_{\text{binomial}} = \frac{\sqrt{K \cdot p(1-p)}}{K \cdot p} = \sqrt{\frac{1 - 1/10}{50{,}000 \times 0.1}} = \sqrt{\frac{0.9}{5000}} \approx 1.342\%$$

实测的 `1.34%` 几乎一分不差地撞上了概率论允许的绝对物理下限。只要你的系统满足「桶编号从 `0` 到 `N-1` 连续且只追加不挖空」这一前提，Jump Hash 在均匀度、内存与速度三个维度上都是当之无愧的终极解法。

---

## 选型与架构取舍：四步决策树与三条工程红线

站在白板前为一整套新系统敲定数据分布方案时，最忌讳拿着最时髦的论文名词硬套业务。结合 Kleppmann 在《Designing Data-Intensive Applications》第 6 章的分区分析框架 [[19]](https://dataintensive.net/) 与本章的六代演进，下面这棵四步决策树能帮你在一分钟内把选型范围收敛到最契合的那一条路线。

![分片与路由选型决策树：四步锁定适合业务的数据分布引擎](assets/09-consistent-hashing-sharding/fig-07.svg)

顺着四个递进问题逐一排查：

1. **第一问：业务是否需要范围查询、前缀扫描、有序翻页或分布式 SQL 二级索引？**
   这是整棵决策树的分水岭。只要答案是肯定的，请立刻放弃所有纯哈希路线（取模、哈希环、HRW、Jump Hash、Maglev）——强行在纯哈希上做 Scatter-Gather 扫描只会让集群越扩容越慢。
2. **第二问（有序分支）：主键写入是随机分布，还是高度单调递增（如时间戳、自增订单号）？**
   - 主键本身已打散，或业务需要跨任意主键做全局有序遍历与分布式事务：直接选用纯 Key-Range 动态分裂（TiKV / CockroachDB / Spanner 架构），务必把「Raft 日志原子 Split + Epoch 路由屏障 + 后台热点调度与冷分片 Merge」作为完整闭环引入。
   - 写入高度单调递增，或者范围查询天然局限在某个实体内部（例如「查某用户的历史订单」「查某物联网设备的近 7 天时序指标」）：首选 Hash + Sort 混合分片（DynamoDB 范式），或者在 Range 分片数据库里对自增主键加固定位数的随机/哈希盐前缀（如 `SHARD_ROW_ID_BITS`），既守住单实体内的极速 Range Scan，又彻底打散全集群的尾部分片写热点。
3. **第三问（纯哈希分支）：集群是否允许摘除任意中间节点，或需要为异构物理机配权重？**
   - 不需要摘除中间编号（例如哈希层只负责把键映向一组编号恒为 `0..M-1` 的持久化逻辑分片，单机故障由分片内部的主从或 Raft 副本组消化）：首选 Jump Consistent Hash，免费拿走零内存、纳秒级延迟和贴近二项分布下限的极致均匀度。
   - 节点是随时可能上下线的真实主机或无状态代理：继续进入第四问。
4. **第四问（动态节点分支）：你身处百万 PPS 四层转发网关，还是有状态的缓存与 KV 存储层？**
   - **L4 负载均衡与无状态代理网关**：追求 $`O(1)`$ 极速转发且对后端增删时的 TCP 连接扰动极度敏感，抄 Google Maglev 素数查找表与本地连接跟踪表的作业；如果后端规模较小（几十台以内）且需要无表直接选主加备选副本，HRW 最高随机权重代码不到二十行就能完美胜任；若还面临爆款热点打爆单台边缘缓存节点，叠加有界负载一致性哈希（Bounded Loads）加上实时并发天花板。
   - **有状态分布式缓存与 NoSQL 存储**：在需要显式掌控拓扑变更、批量搬迁和副本隔离的存储系统里，优先选用固定逻辑槽位（参考 Redis Cluster 的 `16384` 槽或 Dynamo Strategy 3 的固定 $`Q`$ 分区），把数据键与物理拓扑彻底解耦；如果坚持采用去中心化 Vnodes 哈希环，请记住 Cassandra 的十年血泪教训——严控 `num_tokens` 在 `16–32` 区间并配合确定性令牌分配算法，绝不要盲目拉到 `256` 以上。

最后留三条用无数次深夜扩容事故换来的工程红线（Anti-Patterns）：

- **红线一：严禁在背后挂着脆弱关系型数据库的缓存集群里使用 `hash(k) % N`**。哪怕初期只有 3 台 Memcached 或 Redis 实例，只要某天因为流量上涨或者一台机器故障需要把 3 改成 4 或 2，66%–75% 的瞬间缓存穿透就足以把源站数据库直接拖死。
- **红线二：严禁在无排序需求的纯点查缓存上强行套用动态 Range 分裂与独立调度中心**。动态 Range 分裂是为了换取范围扫描能力而不得不背上的复杂度包袱（PD 元数据、Epoch 校验、Split/Merge 状态机、热点写打散）；给纯 KV 缓存强上 Range 分片，纯属白白引入额外网络跳数与运维负担。
- **红线三：严禁把「数据分布均匀」等同于「流量负载均匀」**。无论是 150 个 Vnodes 还是标准差 1.34% 的 Jump Hash，它们保证的都只是键数量在节点间均匀分布。现实世界里的用户请求永远服从 Zipf 幂律分布——前 0.1% 的热键往往吃掉 30% 以上的 QPS。架构设计必须区分「静态键分布」与「动态热键防护」两道防线：前者靠本章的算法选型，后者需要叠加本地多级缓存、有界负载溢出、热点自动分裂（Split for Heat）或读写分离副本。

沿着这条演化脉络一路走下来，你会发现一个贯穿整本书的共同规律：早期的分片算法总想用一行纯粹的数学公式一劳永逸地消灭元数据（`hash(k) % N` -> 一致性哈希 -> Jump Hash），但真实世界的流量热点、范围查询和在线迁移最终把工业界拉回了「轻量级显式元数据 + 智能调度控制面」的务实终点（Redis 固定槽、DynamoDB Request Router、TiKV PD 与 CockroachDB Meta Range）。

解决完「一个键该去哪台机器」之后，下一个直击灵魂的问题立刻浮出水面：当这台机器和它的副本同时面临网络分区、写冲突和磁盘静默损坏时，像 Dynamo 和 Cassandra 这样的无主架构，不靠 Paxos 和 Raft 也能把数据收拢一致吗？下一章 [DIST-10](./10-dynamo-quorum-anti-entropy.md)，我们将拆解无主复制世界的三件核心武器：可调 Quorum（$`R + W > N`$）、Sloppy Quorum 临时接管，以及用 Merkle Tree 做带宽省下九成的反熵对账。

---

## 参考文献

[1] David Karger, Eric Lehman, Tom Leighton, Matthew Levine, Daniel Lewin, Rina Panigrahy, Consistent Hashing and Random Trees: Distributed Caching Protocols for Relieving Hot Spots on the World Wide Web (STOC 1997) [https://dl.acm.org/doi/10.1145/258533.258660](https://dl.acm.org/doi/10.1145/258533.258660)

[2] Giuseppe DeCandia, Deniz Hastorun, Madan Jampani, Gunavardhan Kakulapati, Avinash Lakshman, Alex Pilchin, Swaminathan Sivasubramanian, Peter Vosshall, Werner Vogels, Dynamo: Amazon's Highly Available Key-value Store (SOSP 2007) [https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)

[3] David G. Thaler, Chinya V. Ravishankar, Using Name-Based Mappings to Increase Hit Rates (IEEE/ACM Transactions on Networking, 1998) [https://ieeexplore.ieee.org/document/663936](https://ieeexplore.ieee.org/document/663936)

[4] John Lamping, Eric Veach, A Fast, Minimal Memory, Consistent Hash Algorithm (Google, 2014) [https://arxiv.org/abs/1406.2294](https://arxiv.org/abs/1406.2294)

[5] Vahab Mirrokni, Mikkel Thorup, Morteza Zadimoghaddam, Consistent Hashing with Bounded Loads (SODA 2018 / arXiv 2016) [https://arxiv.org/abs/1608.01350](https://arxiv.org/abs/1608.01350)

[6] Andrew Rodland (Vimeo Engineering), Improving Load Balancing with a New Consistent-Hashing Algorithm [https://medium.com/vimeo-engineering-blog/improving-load-balancing-with-a-new-consistent-hashing-algorithm-9f1bd75709ed](https://medium.com/vimeo-engineering-blog/improving-load-balancing-with-a-new-consistent-hashing-algorithm-9f1bd75709ed)

[7] Daniel E. Eisenbud, Cheng Yi, Carlo Contavalli, Cody Smith, Roman Kononov, Eric Mann-Hielscher, Ardas Cilingiroglu, Bin Cheyney, Wentao Shang, Jinnah Dylan Hosein, Maglev: A Fast and Reliable Software Network Load Balancer (USENIX NSDI 2016) [https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud)

[8] Salvatore Sanfilippo (antirez), Redis Issue #2576: Why Redis Cluster uses 16384 hash slots [https://github.com/redis/redis/issues/2576](https://github.com/redis/redis/issues/2576)

[9] Redis Documentation, Redis Cluster Specification [https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/)

[10] Apache Cassandra Documentation, Virtual Nodes (Vnodes) and Token Allocation [https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html)

[11] Apache Cassandra JIRA, CASSANDRA-7032: Improve vnodes token allocation algorithm [https://issues.apache.org/jira/browse/CASSANDRA-7032](https://issues.apache.org/jira/browse/CASSANDRA-7032)

[12] Apache Cassandra JIRA, CASSANDRA-13701: Reduce default num_tokens from 256 to 16 [https://issues.apache.org/jira/browse/CASSANDRA-13701](https://issues.apache.org/jira/browse/CASSANDRA-13701)

[13] Mostafa Elhemali, Niall Gallagher, Nicholas Gordon, Joseph Idziorek, Richard Krog, Colin Lazier, Erben Mo, Akhilesh Mritunjai, Somu Perianayagam, Tim Rath, Sivasubramanian Sivasubramanian, James Sorenson III, Sroaj Sosothikul, Doug Terry, Akshat Vig, Amazon DynamoDB: A Scalable, Predictably Performant, and Fully Managed NoSQL Database Service (USENIX ATC 2022) [https://www.usenix.org/conference/atc22/presentation/elhemali](https://www.usenix.org/conference/atc22/presentation/elhemali)

[14] Fay Chang, Jeffrey Dean, Sanjay Ghemawat, Wilson C. Hsieh, Deborah A. Wallach, Mike Burrows, Tushar Chandra, Andrew Fikes, Robert E. Gruber, Bigtable: A Distributed Storage System for Structured Data (OSDI 2006) [https://research.google/pubs/bigtable-a-distributed-storage-system-for-structured-data/](https://research.google/pubs/bigtable-a-distributed-storage-system-for-structured-data/)

[15] James C. Corbett et al., Spanner: Google's Globally-Distributed Database (OSDI 2012) [https://research.google/pubs/spanner-googles-globally-distributed-database/](https://research.google/pubs/spanner-googles-globally-distributed-database/)

[16] Dongxu Huang, Qi Liu, Qiu Cui, Zhuhe Fang, Xiaoyu Ma, Fei Xu, Li Shen, Liu Tang, Yuxing Zhou, Menglong Huang, Wan Wei, Cong Liu, Jian Zhang, Jianjun Li, Xuelian Wu, Lingyu Song, Ruoxi Sun, Shuaipeng Yu, Lei Zhao, Nicholas Cameron, Liquan Pei, Xin Tang, TiDB: A Raft-based HTAP Database (PVLDB 2020) [https://www.vldb.org/pvldb/vol13/p3072-huang.pdf](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf)

[17] TiKV Documentation, Deep Dive: Key-Value Layer and Region Split/Merge [https://tikv.org/deep-dive/key-value-engine/overview/](https://tikv.org/deep-dive/key-value-engine/overview/)

[18] CockroachDB Documentation, Architecture: Distribution Layer (Ranges and Meta Ranges) [https://www.cockroachlabs.com/docs/stable/architecture/distribution-layer](https://www.cockroachlabs.com/docs/stable/architecture/distribution-layer)

[19] Martin Kleppmann, Designing Data-Intensive Applications (Chapter 6: Partitioning) [https://dataintensive.net/](https://dataintensive.net/)

---

[上一章：DIST-08 松弛法定人数与存算分离](./08-flexible-quorum-shared-log.md) · [目录](./README.md) · [下一章：DIST-10 无主复制与反熵](./10-dynamo-quorum-anti-entropy.md)
