# DIST-08｜强一致与共识｜松弛法定人数与存算分离：Flexible Paxos、Shared Log 与云原生共识

> 过去近三十年，分布式工程界把两条假设当成了不可动摇的物理定律：共识的每一个阶段都必须凑齐严格过半数，且共识协议必须与状态机存储绑在同一台机器上。直到 Flexible Paxos 戳破「写多数派不必相交」的数学真相，以及 CORFU、BookKeeper、Aurora、PolarDB 与 Delos 把共享日志从计算层彻底剥离，云原生共识才真正打开第二重天花板。读完本章，你能算清任意非对称法定人数与网格拓扑的可用性边界，并在耦合共识、松弛法定人数与存算分离共享日志之间做出清醒的架构拍板。

## 核心结论

- **多数派只是充分条件，跨阶段相交才是共识安全的底线**：Heidi Howard、Dahlia Malkhi 与 Alexander Spiegelman 在 2016 年证明，Paxos 的安全性只要求 Phase 1（选主集合 $`Q_1`$）与 Phase 2（复制集合 $`Q_2`$）两两相交，即 $`|Q_1| + |Q_2| > N`$，而任意两个 Phase 2 写集合之间永远不需要相交 [[1]](https://doi.org/10.4230/LIPIcs.OPODIS.2016.25)。这一结论立刻释放了稳态写优化空间，也让原本被视为浪费硬件的偶数集群（$`N=4`$、$`N=6`$）与二维网格法定人数（Grid Quorum）重新焕发生机。
- **非对称法定人数遵守严格的容错守恒律**：在 $`N=6`$ 节点集群上，满足紧相交条件 $`Q_1 + Q_2 = N + 1 = 7`$ 时，写容错 $`f_{\text{write}} = N - Q_2`$ 与选主容错 $`f_{\text{election}} = N - Q_1`$ 之和恒等于 $`N - 1 = 5`$。缩小 $`Q_2`$（如 `Q2=3, Q1=4`）能压低日常写延迟并提升写可用性，代价是缩小故障切主时的容错余量；AWS Aurora 反向采用 `Q2=4, Q1=3` 配合三可用区六副本，换来抗整区宕机继续写、抗「整区加一节点」宕机不丢数据且可读的黄金组合 [[12]](https://doi.org/10.1145/3035918.3056101)。
- **共享日志反转了状态机复制的控制流**：CORFU 与 Apache BookKeeper 将「逻辑定序」与「数据持久化」拆开——定序器只吐出 8 字节单调偏移量或轻量元数据，业务载荷直接条带化写入闪存与存储节点（Bookie），再用存储侧 Ledger Fencing 栅栏一刀斩断旧主脑裂 [[6]](https://www.usenix.org/conference/nsdi12/technical-sessions/presentation/balakrishnan) [[9]](https://bookkeeper.apache.org/docs/getting-started/concepts/)。自此，单主网卡与磁盘不再是整个集群吞吐的天花板。
- **云原生数据库在共享日志上走出了四条迥异的工业刀法**：AWS Aurora 用单主单调 LSN 与异构保护组（3 Full + 3 Tail）在稳态下彻底绕开两阶段共识 [[13]](https://doi.org/10.1145/3183713.3196937)；Alibaba PolarDB 的 ParallelRaft 借 Look-Behind 缓冲区与选举 Merge 阶段打破 Raft 串行提交枷锁，吃满 RDMA 与 NVMe 并发 [[14]](https://www.vldb.org/pvldb/vol11/p1849-cao.pdf)；Microsoft Socrates 把持久性（XLOG）与可用性（Page Server）拆成四层解耦 [[15]](https://doi.org/10.1145/3299869.3314047)；Meta Delos 则用 VirtualLog 虚拟化共享日志，实现生产环境零停机热替换共识引擎并将延迟压低约 10 倍 [[16]](https://www.usenix.org/conference/osdi20/presentation/balakrishnan)。
- **存算分离不是免费的午餐**：拆层换来了无状态计算秒级扩容与百 TB 级存储弹性，也引入了跨层网络尾延迟、独立元数据与定序层运维、以及更复杂的崩溃截断恢复协议。几 GB 规模的控制面应死守单组耦合 Raft，只有当吞吐、弹性或跨 AZ 容灾撞上硬墙时，才值得切入松弛法定人数与共享日志赛道。

---

## 二十七年的思维钢印：耦合多数派的两堵天花板

翻完 [DIST-04](./04-paxos-origins.md) 到 [DIST-07](./07-raft-in-industry.md)，如果你顺手把 Paxos、VR、ZAB 和八种工业 Raft 的架构图叠在一起，会发现尽管它们在工程细节上打得不可开交，却都默契地守着两条从未动摇的底线。

第一条底线叫「全阶段严格过半数」。从 1989 年 Lamport 构想希腊议会那天起 [[3]](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)，到 2014 年 Ongaro 写出 Raft 论文，分布式工程师脑子里刻着一条铁律：集群节点数必须是奇数 $`2f+1`$，选主需要 $`f+1`$ 票，复制提交也需要 $`f+1`$ 个副本确认。这条铁律顺手制造了分布式领域最广为流传的运维常识——「永远别配偶数台节点」。一台四节点集群，过半数是 3，只能容忍 1 台宕机，跟三节点容错能力一模一样，却白白多花 33% 的硬件预算，还因为要等 4 台里的第 3 快节点而不是 3 台里的第 2 快节点，搞不好尾延迟反而更难看。六节点集群也一样尴尬：过半数是 4，容错数 $`f=2`$ 与五节点持平，买单的人总觉得自己像被多收了一份空气税。

更让人肉疼的是稳态与异常态的严重失衡。在真实生产集群里，99.99% 的时间系统都风平浪静，每毫秒都在跑 Phase 2 日志复制；而 Phase 1 选主往往几个月才发生一次。可经典多数派偏偏把这两种频率相差八个数量级的操作绑在同一套门槛上：为了防止几个月才出现一次的换主脑裂，每一笔日常写入都必须老老实实跨机房攒齐严格过半数确认。如果集群横跨三个可用区（AZ），哪怕本 AZ 内有两台低延迟副本，写入也必须跨越城域网去等另一个 AZ 的回包。

第二条底线叫「存算一体耦合」。在经典状态机复制（SMR）模型里，共识协议、写前日志（WAL）和业务状态机（如 InnoDB、RocksDB、bbolt）全都焊死在同一个进程和同一块本地磁盘上。这套设计在中小规模控制面里简洁优雅，可一旦放进公有云数据库和超大规模消息系统，立刻撞出三道硬伤：

1. **单主带宽锁死吞吐**：无论底层拆多少线程，单个共识组的全部写载荷都必须穿过同一台 Leader 的网卡，再由它扇出给所有 Follower。在多副本架构下，传统关系型数据库甚至还要反复传输脏页、双写缓冲区（Doublewrite Buffer）、Redo Log 和 Binlog，把网络打成系统头号瓶颈 [[12]](https://doi.org/10.1145/3035918.3056101)。
2. **扩计算必搬存储**：业务大促流量暴涨，你想临时多拉起两个只读计算节点分担查询。在存算一体架构下，新节点必须从头拉取数 TB 的全量快照再追赶海量 WAL，等它追平，大促早结束了。
3. **共识引擎与业务终身绑定**：今天你为了赶进度，基于 ZooKeeper 或标准 Raft 把元数据服务上线了；两年后业务增长十倍，你想把底层共识换成 RDMA 优化引擎或者高吞吐条带化日志，往往只能停服导数据或者写一套九死一生的双写迁移工具。

![共识的两次大松绑：从严格过半到松弛法定人数与存算分离](assets/08-flexible-quorum-shared-log/fig-01.svg)

正是这两堵天花板，在 2012 年到 2021 年的十年间，逼出了共识领域的两次大松绑：一次向内动数学手术，把「全阶段多数派」松绑成「跨阶段相交的松弛法定人数」；一次向外动架构手术，把「存算一体状态机」拆解成「共享日志基础设施 + 无状态计算层 + 可插拔虚拟共识」。

---

## 第一次松绑：Flexible Paxos 如何推翻二十七年的多数派迷信

2016 年 8 月，剑桥大学博士生 Heidi Howard 联合 Dahlia Malkhi 与 Alexander Spiegelman 贴出一篇仅有 14 页的论文《Flexible Paxos: Quorum Intersection Revisited》（后发表于 OPODIS 2016）[[1]](https://doi.org/10.4230/LIPIcs.OPODIS.2016.25) [[2]](https://arxiv.org/abs/1608.06696)。这篇论文没有发明什么晦涩的新密码学，也没有堆砌三页希腊字母，它只问了一个让所有分布式老兵后背一凉的问题：

> 「Paxos 的安全性证明里，到底哪一步真正用到了『两个 Phase 2 写集合必须相交』？」

答案是：一步也没有。

### 捅破窗户纸的安全性证明

回头审视 [DIST-04](./04-paxos-origins.md) 里 Lamport 的单决议 Paxos（以及多决议 Multi-Paxos）协议 [[3]](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)，一个日志槽位上的提案流程分为两个阶段：

- **Phase 1（Prepare / Promise，选主与历史侦察阶段）**：提议者携带严格递增的唯一提案编号（Ballot / Term）$`b`$，向一个 Phase 1 法定人数集合 $`Q_1 \in \mathcal{Q}_1`$ 发送 `Prepare(b)`。接受者承诺不再接受任何编号小于 $`b`$ 的提案，并返回自己此前接受过的最大编号提案 $`(b_{\text{prev}}, v_{\text{prev}})`$。
- **Phase 2（Accept / Accepted，写复制阶段）**：提议者汇总 $`Q_1`$ 的回包；如果其中存在历史提案，则必须挑选编号最大者对应的值 $`v`$，否则才能提议自己的新值。随后向一个 Phase 2 法定人数集合 $`Q_2 \in \mathcal{Q}_2`$ 发送 `Accept(b, v)`；一旦收到 $`Q_2`$ 中所有节点的确认，值 $`v`$ 即告提交（Chosen）。

现在我们来检查唯一需要守住的安全不变式：如果值 $`v`$ 在编号 $`b`$ 上经由某个写集合 $`Q_2`$ 达成提交，那么任何编号 $`b' > b`$ 的提议者，在 Phase 2 里提议的值必须也是 $`v`$。

对 $`b'`$ 用数学归纳法走一遍就真相大白了：

1. **同一编号内绝无冲突**：Paxos 规定每个提案编号 $`b`$ 归属唯一提议者（例如用 `(round, server_id)` 拼接）。因此在同一个 $`b`$ 内部，根本不可能同时出现两个提议者去提议不同的值，自然也用不着两个 $`Q_2`$ 集合靠相交来「碰头打架」。
2. **跨编号只靠 $`Q_1`$ 拦截 $`Q_2`$**：编号 $`b' > b`$ 的提议者在发出 `Accept(b', v')` 之前，必须先完成 `Prepare(b')` 并收集某个集合 $`Q_1`$ 的承诺。只要满足「跨阶段相交条件」：

$$\forall Q_1 \in \mathcal{Q}_1,\; \forall Q_2 \in \mathcal{Q}_2:\quad Q_1 \cap Q_2 \neq \emptyset$$

那么集合 $`Q_1`$ 中至少存在一个公共接受者 $`a \in Q_1 \cap Q_2`$。因为 $`v`$ 在编号 $`b`$ 上已被 $`Q_2`$ 全部接受，且 $`b' > b`$：如果 $`a`$ 先响应了 `Prepare(b')` 并许下承诺，它就会直接拒绝 `Accept(b, v)`，与 $`v`$ 在 $`Q_2`$ 提交矛盾；因此 $`a`$ 必然先接受了 `(b, v)`，后收到 `Prepare(b')`，从而一定在 `Promise` 回包里把编号 $`\ge b`$ 的记录汇报给提议者 $`b'`$。再结合归纳假设，所有编号落在 $`[b, b')`$ 之间的提案值都只能是 $`v`$，所以提议者 $`b'`$ 挑出的最大编号提案值必定也是 $`v`$。

推演结束。整段证明从头到尾压根没碰过 $`Q_2 \cap Q_2'`$，甚至没碰过 $`Q_1 \cap Q_1'`$。也就是说，哪怕写集合 $`Q_2`$ 小到只有 2 个节点（彼此完全不相交），只要每个选主集合 $`Q_1`$ 足够大以至于必定撞上任意历史写集合 $`Q_2`$，Paxos 的安全性依然固若金汤 [[1]](https://doi.org/10.4230/LIPIcs.OPODIS.2016.25)。

对于最直观的「按节点个数计数」的简单法定人数（Simple Quorums），跨阶段相交条件化简成一个极其清爽的不等式：

$$|Q_1| + |Q_2| > N$$

经典多数派只不过是这个不等式里最偷懒、最对称的一个特例：硬令 $`|Q_1| = |Q_2| = \lfloor N/2 \rfloor + 1`$。就像一家人吃饭，明明只要爸爸或者妈妈在厨房看着火就行，结果大家误以为每次烧水都得全家过半数挤进厨房盯着灶台，一盯就是二十七年。

### 偶数集群翻身与三 AZ 黄金配比

一旦松开「$`Q_1 = Q_2`$」这根绳子，两件工程奇观立刻出现。

第一件奇观是「日常写提速」：在 Multi-Paxos 里，稳态下只有唯一 Leader 连续发起 Phase 2 写复制，Phase 1 仅在 Leader 宕机换主时才触发。拿一个 5 节点集群举例：经典多数派必须等 3/5 确认才能提交；改用 Flexible Paxos 取 $`Q_2 = 2, Q_1 = 4`$ 后，Leader 写完本地磁盘只需要再等最快的那 1 个 Follower 回包就立刻提交，写延迟直接从「等第 3 快节点」降成「等第 2 快节点」，稳态写容错从 2 台提升到 3 台——代价仅仅是罕见的换主时刻需要凑齐 4 台存活节点（选主容错降为 1 台）。

第二件奇观是「偶数集群彻底翻身」：以 $`N=4`$ 节点为例，经典多数派取 $`3/4`$，写容错 1、选主容错 1，全面落后于 3 节点性价比；改用 Flexible Paxos 取 $`Q_2 = 2, Q_1 = 3`$，写容错跃升到 2 台（掉两台机器照常写），选主容错依然保持 1 台，四台机器终于打出了超越三台机器的真实收益 [[2]](https://arxiv.org/abs/1608.06696)。

而在云上最常见的「3 个可用区（AZ）× 每区 2 副本 = 6 节点」部署里，Flexible Paxos 的对称之美更是被发挥到极致。你可以根据业务需求在同一个 6 节点物理拓扑上拧出两种截然不同的模式：

- **写优先模式（$`Q_2 = 3, Q_1 = 4`$）**：比经典 4/6 少等 1 个副本确认，写容错高达 3 台（甚至允许掉一整 AZ 外加另一区 1 台节点继续写），同时选主容错仍维持 2 台（整 AZ 故障照样能切主），严格碾压经典 4/6 多数派。
- **跨 AZ 抗灾模式（$`Q_2 = 4, Q_1 = 3`$）**：这就是 AWS Aurora 写进 SIGMOD 论文的招牌配比 [[12]](https://doi.org/10.1145/3035918.3056101)。每条写入必须落满 4/6 副本，因此掉整个 AZ（2 台）时剩余 4 台照常承接写入；而恢复与读取只需凑齐 3/6 副本，意味着哪怕整个 AZ 彻底失火、同时另一个 AZ 又巧合坏掉 1 块盘（AZ+1 = 3 副本损失），集群依然保住每一条已提交数据且可读。

![六节点上的非对称魔法：Flexible Paxos 4/6 写与 3/6 读选主](assets/08-flexible-quorum-shared-log/fig-02.svg)

### 网格法定人数（Grid Quorums）：击穿 $`Q_1 + Q_2 > N`$ 的二维拓扑术

如果只按节点数量凑数，$`|Q_1| + |Q_2|`$ 至少得等于 $`N + 1`$。可 Flexible Paxos 论文里还藏着一个更锋利的武器——把 1992 年 Cheung、Ammar 与 Ahamad 提出的网格协议（Grid Protocol）[[4]](https://doi.org/10.1109/69.180609) 搬进 Paxos 的跨阶段相交框架里。

假设我们把 $`N = r \times c`$ 个接受者排成一个 $`r`$ 行 $`c`$ 列的逻辑矩阵（例如 3 行 × 2 列共 6 个节点，或者 4 行 × 4 列共 16 个节点）：

- **规定 Phase 2 写集合 $`Q_2`$**：包含任意完整的一行（大小为 $`c`$）。
- **规定 Phase 1 选主集合 $`Q_1`$**：包含每一行里至少一个节点（最小大小为 $`r`$，例如完整的一列）。

现在检查它们是否相交：无论 $`Q_2`$ 选了第 $`i`$ 行的全部 $`c`$ 个节点，任何合法的 $`Q_1`$ 都必须在第 $`i`$ 行至少挑出一个节点，因此两者必定在第 $`i`$ 行至少重叠 1 个节点，安全不变式 $`Q_1 \cap Q_2 \neq \emptyset`$ 百分之百成立 [[1]](https://doi.org/10.4230/LIPIcs.OPODIS.2016.25)。

算一笔直观的节点开销（【示意】）：在 $`N = 16`$（$`4 \times 4`$ 网格）的跨地域集群里，经典多数派要求读写都要凑齐 9 个节点；简单非对称法定人数里，$`|Q_1| + |Q_2|`$ 至少要 17；而网格法定人数下，写只需凑齐本地机房所在的 1 行共 4 个节点，选主只需跨 4 个机房各拿 1 票共 4 个节点，两者之和 $`4 + 4 = 8`$ 甚至只有集群总数的一半，双双压到了 $`O(\sqrt{N})`$。哪怕在小小的 $`3 \times 2 = 6`$ 节点矩阵里（每 AZ 放一行、每行 2 节点），写只需写满本 AZ 的 2 个节点（零跨 AZ 延迟），选主只需在三个 AZ 各连上 1 个节点（共 3 节点），$`2 + 3 = 5 < 6`$ 依然严格安全。

天下当然没有白捡的便宜。网格法定人数的代价藏在「结构化故障」里：

- 如果整整一行（在 $`3 \times 2`$ 拓扑里就是整整一个 AZ 的 2 台机器）全军覆没，虽然还剩 4 台活机器，却再也凑不出「每行至少 1 台」的 $`Q_1`$，选主直接卡死；
- 反过来，如果三个 AZ 里恰好各坏了 1 台机器（总共只死 3 台），此时每一行都不再完整，写集合 $`Q_2`$ 也瞬间瘫痪。

所以，简单非对称法定人数防的是「任意位置节点故障」，网格法定人数则是把容错赌注精准押在「机房内部低延迟写、极少整机房长期离线」的拓扑假设上。工程师如果盲目套用网格而不看故障域映射，一次整 AZ 断电就会让集群停摆。

### 补上一刀：Raft 能不能直接套用 Flexible Quorum

读到这里，很多熟悉 Raft 的读者一定会追问：既然 Flexible Paxos 这么香，那我把 etcd 或 TiKV 里的 Raft 也改成 `Q_replication = 2, Q_election = 4`（或者反过来 `Q_replication = 4, Q_election = 3`）行不行？

答案是：一半可以，另一半会当场引发双主脑裂。Heidi Howard 在她的博士论文《Distributed Consensus Revised》（2019）[[19]](https://doi.org/10.17863/CAM.38840) 以及与 Richard Mortier 合著的《Paxos vs Raft》（2020）[[5]](https://arxiv.org/abs/2004.05074) 中把这道隐蔽的差异拆得清清楚楚：

- **Paxos 的 Ballot 所有权是静态切分的**：编号 `b = (round, node_id)` 天然保证同一个编号绝不会有两个提议者，所以就算 $`Q_1 < N/2`$（例如 Aurora 风格 $`Q_2 = 4, Q_1 = 3`$ on $`N = 6`$），也不会在同一轮里冒出两个合法主节点。
- **Raft 的 Term 是所有节点共享竞争的**：在同一个 `Term T` 里，Node A 和 Node B 可能同时发起拉票。Raft 的 Election Safety（每 Term 至多一名 Leader）死死依赖「任意两个选主集合 $`Q_{\text{election}}`$ 必须相交」，即 $`2 \cdot |Q_{\text{election}}| > N`$。

因此，Flexible Raft 的合法空间被两条约束共同夹紧：

$$|Q_{\text{election}}| + |Q_{\text{replication}}| > N \quad \text{且} \quad |Q_{\text{election}}| \ge \lfloor N/2 \rfloor + 1$$

换句话说，在 Raft 里你可以放大选主集合、缩小复制集合（比如 6 节点配 $`Q_{\text{election}} = 4, Q_{\text{replication}} = 3`$，或者 5 节点配 $`Q_{\text{election}} = 4, Q_{\text{replication}} = 2`$），以加速稳态写入；但你绝不能把选主集合缩到过半数以下（在 6 节点原版 Raft 里强行配 $`Q_{\text{election}} = 3`$ 会让两组各 3 台机器在同一 Term 里各选出一名 Leader，直接写爆状态机）。顺带一提，一旦 Raft 缩小了复制集合，原有的 `ReadIndex` 线性读心跳也要跟着切到与 $`Q_{\text{election}}`$ 相交的规模，否则分区旧主会在租约过期前吐出脏读。

---

## 可运行仿真：在六节点集群上亲手拧动 $`(Q_1, Q_2)`$ 旋钮

光看公式容易眼花，本书配套的仿真工具内置了 `flex_quorum` 子命令，直接枚举 $`N = 6`$ 节点集群上所有满足紧相交条件 $`Q_1 + Q_2 = N + 1`$ 的非对称法定人数配对，并精确计算每一种配对下的写容错与选主容错。在仓库根目录运行：

```bash
python3 tools/sim.py flex_quorum
```

真实运行输出如下：

```json
{
  "N": 6,
  "quorum_pairs": [
    {
      "N": 6,
      "write_Q2": 1,
      "election_Q1": 6,
      "write_fault_tolerance": 5,
      "election_fault_tolerance": 0,
      "intersects": true
    },
    {
      "N": 6,
      "write_Q2": 2,
      "election_Q1": 5,
      "write_fault_tolerance": 4,
      "election_fault_tolerance": 1,
      "intersects": true
    },
    {
      "N": 6,
      "write_Q2": 3,
      "election_Q1": 4,
      "write_fault_tolerance": 3,
      "election_fault_tolerance": 2,
      "intersects": true
    },
    {
      "N": 6,
      "write_Q2": 4,
      "election_Q1": 3,
      "write_fault_tolerance": 2,
      "election_fault_tolerance": 3,
      "intersects": true
    },
    {
      "N": 6,
      "write_Q2": 5,
      "election_Q1": 2,
      "write_fault_tolerance": 1,
      "election_fault_tolerance": 4,
      "intersects": true
    },
    {
      "N": 6,
      "write_Q2": 6,
      "election_Q1": 1,
      "write_fault_tolerance": 0,
      "election_fault_tolerance": 5,
      "intersects": true
    }
  ]
}
```

把这 6 组真实输出排开细读，里面藏着一整本分布式权衡教科书：

1. **守恒律一目了然**：每一行里 `write_fault_tolerance + election_fault_tolerance` 严格等于 5（即 $`N - 1`$），而经典多数派 `(Q2=4, Q1=4)` 对应的容错是 `(2, 2)`，总和只有 4——整整白扔了 1 个节点的容错额度。换句话说，在偶数集群上坚持对称多数派，从数学上就是帕累托劣解（Pareto-dominated）。
2. **两个极端端点都是工程教科书里的老熟人**：
   - 第 1 行 `(write_Q2=1, election_Q1=6)`：本地一写完立刻返回，写容错高达 5，但 `election_fault_tolerance = 0`——只要有任意一台机器宕机，整个集群就永远无法完成新主选举（必须靠外部强一致配置中心介入强行剔除坏节点，这正是传统主从异步复制加外部切主器的本质）。
   - 第 6 行 `(write_Q2=6, election_Q1=1)`：这就是经典的「写全部、读任意（ROWA / Chain Replication 极值）」——任意单台活副本就能提供强一致读和状态恢复（`election_fault_tolerance = 5`），代价是 `write_fault_tolerance = 0`，坏掉任意一块盘全集群停止写入。
3. **两个中间甜点定义了现代云架构的两大流派**：
   - 第 3 行 `(write_Q2=3, election_Q1=4)`：写容错 3、选主容错 2，且因为 `election_Q1 = 4 > 3`，连 Flexible Raft 也能直接安全落地。在 6 节点集群上它既保留了与标准多数派完全一致的切主容错，又把稳态写确认数砍掉 1 个副本、写容错多赚 1 台。
   - 第 4 行 `(write_Q2=4, election_Q1=3)`：写容错 2（刚好扛住三 AZ 架构里一整 AZ 失联）、读与恢复容错 3（扛住整 AZ 加任意 1 台单点故障），这正是 AWS Aurora 存储保护组的数学骨架 [[12]](https://doi.org/10.1145/3035918.3056101)。
4. **激进写优化的边界警示**：第 2 行 `(write_Q2=2, election_Q1=5)` 看起来很诱人——写只需落 2 副本，跨城延迟几乎归零；但请注意它的 `election_fault_tolerance = 1`。如果你的 6 台机器分布在 3 个 AZ（每 AZ 2 台），一旦某个 AZ 断网导致 2 台同时失联，剩余 4 台机器根本凑不齐 `election_Q1 = 5`，若原主恰好在失联 AZ 里，整个集群就会彻底卡死在选主阶段。选配比前，永远要把 $`f_{\text{election}}`$ 和物理故障域大小对齐核验。

---

## 第二次松绑：共享日志（Shared Log）如何把共识从存储里解耦出来

松弛法定人数解决了「每写一笔要等几个副本」的问题，却还没动摇第二条钢印——计算、定序与数据持久化依然捆在同一个集群节点里。要让数据库计算层像无状态 Web 服务器一样十秒弹出一批新实例，让消息系统存储层像积木一样无限横扩而不搬迁老数据，就必须对经典状态机复制来一次彻底的「架构反转」：把隐藏在每个共识组内部的 WAL 日志抽出来，做成一层独立、共享、高吞吐、全序的底层服务——这就是「共享日志（Shared Log）」范式。

### CORFU、Tango 与 vCorfu：让定序器只发 8 字节号段

2012 年，微软研究院硅谷实验室的 Mahesh Balakrishnan、Dahlia Malkhi 等人在 USENIX NSDI 上发表了奠基之作《CORFU: A Shared Log Design for Flash Clusters》[[6]](https://www.usenix.org/conference/nsdi12/technical-sessions/presentation/balakrishnan)。论文名字藏着一个极雅致的地理双关梗：CORFU 既是 *Clusters of Raw Flash Units* 的首字母缩写，也是希腊爱奥尼亚海上离 Paxos 岛最近的一座大岛——作者们用名字明明白白宣告，他们要给 Paxos 修一条面向现代闪存阵列的高速公路。

传统 Multi-Paxos 或 Raft 的瓶颈在于「谁定序，谁扛流」：Leader 既决定第 42 号日志归谁，又必须亲手接住客户端发来的几十 KB 业务数据，再亲手复制给所有 Follower。CORFU 做了一个堪称拍案叫绝的切分：

1. **轻量定序器（Sequencer）只管发号，不碰载荷**：当客户端想追加一条日志时，它先向 Sequencer 发一个极小的 RPC，只换回一个 64 位单调递增整数令牌（Token），比如 `#42`。全过程没有任何业务字节流过 Sequencer。论文实测表明，仅凭一个普通用户态定序器，单套 CORFU 实例就能支撑每秒 200,000 次追加（`200K appends/s`）[[6]](https://www.usenix.org/conference/nsdi12/technical-sessions/presentation/balakrishnan)。
2. **数据面直写条带化闪存池**：拿到令牌 `#42` 后，客户端查一下本地缓存的紧凑映射表（称为 Projection），算出逻辑位点 `#42` 映射到哪几块物理闪存页，随后直接通过客户端驱动的链式复制（Chain Replication 变体）把数据写进那组被动的闪存单元。由于不同位点 `#42`、`#43`、`#44` 均匀条带化散落在整个闪存集群里，集群的总写入带宽与总读取带宽随闪存节点数量线性扩展，彻底甩掉了单主瓶颈。
3. **定序器挂了也不丢安全**：这是 CORFU 最容易被初学者误解、却也最精妙的一点——Sequencer 并非强一致的权威真相源，它只是一台防止大家同时去抢同一个槽位的「叫号机」（性能优化提示）[[6]](https://www.usenix.org/conference/nsdi12/technical-sessions/presentation/balakrishnan)。真正的安全性牢牢焊死在「每个物理闪存页只允许写一次（Write-Once）」的不变式上：如果两个客户端因为定序器切换不幸领到了同一个 `#42`，第一个抢先写满复制链的赢，第二个撞上已写页被拒绝，乖乖重领新号即可；如果某个客户端领走 `#42` 后当场崩溃导致日志出现空洞，后续读者超时后会显式往 `#42` 写入一条特殊的「空洞填充标记（Fill Hole）」，保证全序日志永不永久卡死。而闪存节点上下线或故障切换时，才动用辅助 Paxos 服务原子切换 Projection 映射版本（把共识降频到极低频的控制面配置变更上）。

有了高速共享日志基础设施，接下来怎么在上面写应用？次年（2013 年），同一批作者在 ACM SOSP 上推出了 Tango [[7]](https://doi.org/10.1145/2517349.2522732)。Tango 让开发者像写单机内存数据结构一样写分布式强一致 Map、Tree 或 Register：每个 Tango 对象由持久化在 CORFU 里的「历史记录（History）」和客户端内存里的「软状态视图（View）」组成。写操作只需把变更 `append` 进共享日志；读操作只需调用 `query` 把共享日志里的新条目追平并回放进本地内存视图。更妙的是，当多个对象复用同一条全序共享日志时，跨对象 ACID 事务几乎成了顺手送的赠品——客户端采用乐观并发控制（OCC），把事务的读集版本号与写集打包成一条推测提交记录追加进共享日志，所有节点按日志顺序确定性地做同一套冲突校验，无需任何跨节点两阶段锁协商就能得出完全一致的提交或回滚结论。

当然，Tango 很快暴露了早期共享日志的典型痛点：如果一千张业务表全挤在同一条共享日志里，只关心其中一张小表的客户端也要跳过海量无关条目，随机点查极慢。于是在 NSDI 2017 的 vCorfu [[8]](https://www.usenix.org/conference/nsdi17/technical-sessions/presentation/wei-michael) 里，团队引入了「物化流（Materialized Streams）」和可组合状态机复制（CSMR），由存储侧按流索引并保留后向指针，让客户端直接按逻辑流高效跳读，不必再把整条共享日志从头扫到尾。

### Apache BookKeeper 与 Pulsar：三元条带法定人数与存储侧 Fencing

几乎与 CORFU 同期，工业界另一支来自 Yahoo 的团队（Flavio Junqueira、Benjamin Reed、Ivan Kelly 等人）为了解决 HDFS NameNode 高可用和实时消息持久化，打造出了开源界最具生命力的共享日志存储引擎——Apache BookKeeper [[9]](https://bookkeeper.apache.org/docs/getting-started/concepts/) [[10]](https://github.com/apache/bookkeeper)。如今它作为 Apache Pulsar 的持久化存储基础设施，支撑着全球大量高吞吐实时流系统 [[11]](https://pulsar.apache.org/docs/concepts-architecture-overview/)。

如果把 Kafka（分区绑定单台 Broker 本地磁盘）和 Pulsar + BookKeeper 摆在一起，共享日志存算分离的威力一目了然：

- **分段式账本（Ledger）替代巨型单分区文件**：Pulsar 的 Broker 本身完全无状态，不把主题数据落本地盘；每个主题分区被切成一连串有界的只追加分段——即 BookKeeper 里的 Ledger [[11]](https://pulsar.apache.org/docs/concepts-architecture-overview/)。一旦一台 Broker 宕机，另一台 Broker 只需几毫秒接管分区元数据即可继续对外服务，完全不需要搬运历史数据；往集群里新加几台存储节点（Bookie）时，新开的 Ledger 立刻把流量条带化打到新机器上，告别痛苦的存量分区重平衡。
- **三元法定人数参数 $`(E, Q_w, Q_a)`$ 玩转条带与尾延迟**：BookKeeper 允许为每一条 Ledger 独立配置三个弹性旋钮 [[9]](https://bookkeeper.apache.org/docs/getting-started/concepts/)：
  - **Ensemble Size（$`E`$）**：分配给这条 Ledger 的 Bookie 存储池大小（例如 $`E = 5`$），连续的日志条目按轮询方式条带化写进池内不同子集，单条流即可突破单台机器的磁盘 IOPS 上限；
  - **Write Quorum（$`Q_w`$）**：每一条日志实际要复制落盘的副本数（$`Q_w \le E`$，例如 $`Q_w = 3`$），决定数据的最终持久副本数；
  - **Ack Quorum（$`Q_a`$）**：客户端返回写成功前至少要等到的确认数（$`Q_a \le Q_w`$，例如 $`Q_a = 2`$）。
  看一眼 `E=5, Qw=3, Qa=2` 的效果：单条写入发给 3 台 Bookie，但只要最快的 2 台刷盘返回就立刻确认给上游，完美削平单台存储节点的慢盘毛刺（Tail Latency），同时后台第 3 台照常落盘补齐 3 副本耐久度。
- **Bookie 内部读写物理隔离**：传统消息队列最怕「历史消费者追赶回放把实时写入的磁盘随机读打崩」。BookKeeper 在每台 Bookie 内部把写路径的 Journal（纯顺序追加 `fsync`）和存数据的 EntryLog + Index 严格挂在不同物理盘上——实时写入落完 Journal 与内存表即可返回，实时尾读直接命中 Broker 内存缓存，历史补数读则去扫 EntryLog 盘，互不干扰 [[9]](https://bookkeeper.apache.org/docs/getting-started/concepts/) [[11]](https://pulsar.apache.org/docs/concepts-architecture-overview/)。

最值得细品的是 BookKeeper 如何在不给每条数据跑 Paxos/Raft 的前提下杜绝双写脑裂。答案是「单写者约定 + 存储侧显式栅栏（Ledger Fencing）」：

![共享日志如何解耦定序与落盘：CORFU 定序与 BookKeeper Ledger 栅栏](assets/08-flexible-quorum-shared-log/fig-03.svg)

整套接管戏码分三步走，丝丝入扣：

1. **正常写入（无共识开销）**：每条打开的 Ledger 在任意时刻只允许唯一一位 Writer（如 Pulsar 的当前分区 Broker）追加写入，条目元数据里顺手捎带一条 `LAC`（Last Add Confirmed，已确认提交位点），读者只能读到 `LAC` 及以前的条目，绝不窥探未确认的在途数据。
2. **故障接管与显式封口（Fencing Read）**：假设旧主 `Writer-1` 陷入长时间 JVM GC 停顿，元数据协调层（ZooKeeper 或 Oxia）判定其失联并把分区交给新主 `Writer-2`。新主绝不轻信「旧主已经死了」这种一厢情愿的假设——它立刻向旧 Ledger 的 Bookie 池发送带有 Fencing 标志的恢复读请求。Bookie 一旦收到 Fencing 请求，便会在持久化存储上把旧 Ledger 不可逆地标为 `Fenced`，从此以后，哪怕 `Writer-1` 从 GC 梦中醒来继续拿着旧连接往里猛写 `#43`，Bookie 也会直接把它一脚踢出门外（我们在 [DIST-14](./14-locks-leases-fencing.md) 会把这种存储侧栅栏与分布式锁租约串成完整防脑裂体系）。
3. **跨阶段相交捞齐边界记录**：新主如何确信自己在封口前没有漏掉任何一条 `Writer-1` 曾经向客户端返回过成功的条目？这背后跑的正是 Flexible Quorum 算术：每条记录发往 $`Q_w`$ 台 Bookie，且收到至少 $`Q_a`$ 台确认才算成功；因此只要恢复封口阶段在每组 $`Q_w`$ 台 Bookie 里至少覆盖 $`Q_w - Q_a + 1`$ 台（保证 $`Q_a + (Q_w - Q_a + 1) = Q_w + 1 > Q_w`$），就必然与成功确认集相交。新主把捞到的末尾合法条目补齐复制，再把最终截断号 `LastEntryId` 写入元数据层关闭旧 Ledger，然后开辟全新段 `Ledger L+1` 继续服务。

你看，通过把「高频数据写」下放给无共识的单主条带追加，把「低频切主与防脑裂」收口到 Ledger Fencing 和轻量元数据层，CORFU 与 BookKeeper 一起打响了存算分离共识的第一枪。

---

## 云原生共识与共享日志的工业实现差异

2017 年以后，公有云基础设施进入高速网络（25GbE/100GbE、RDMA）与高速 NVMe 闪存时代，各大云厂商和超大规模互联网工程团队不再满足于通用共享日志原型，而是把 Flexible Quorum 与共享日志思想深度融进核心数据库与控制面基础设施，分化出五套风格迥异的工业标杆。

### 1. AWS Aurora：「日志即数据库」与稳态零共识的 4/6 异构法定人数

2017 年与 2018 年，AWS 团队连续在 ACM SIGMOD 抛出两篇重磅论文 [[12]](https://doi.org/10.1145/3035918.3056101) [[13]](https://doi.org/10.1145/3183713.3196937)，直接改写了云原生关系型数据库的架构词典。论文第一篇开宗明义：在云上 OLTP 数据库里，真正的瓶颈早已从单机 CPU 或磁盘转移到了网络写放大。传统 MySQL 跑在云盘（EBS）上做跨区同步，一次事务提交要跨网来回倒腾 16 KB 数据页、双写缓冲、Redo Log、Binlog 与元数据文件，写放大高得惊人。

Aurora 的解法激进得近乎偏执——「The Log is the Database（日志即数据库）」：

- **计算层彻底停发数据页**：MySQL/PostgreSQL 计算引擎不再把沉重的脏页刷往磁盘，它跨网络发给底层共享存储服务的只有紧凑的 Redo Log 记录。底层多租户存储节点自己收拢 Redo Log，在后台异步排序、合并并物化成数据页，还要负责把它们切成每片 10 GB 的保护组（Protection Group）分散在数百上千台存储服务器上。
- **三 AZ 六副本的非对称防线**：每个 10 GB 逻辑分段在 3 个可用区里各存 2 份副本，总共 $`N = 6`$ 份，配以写法定人数 $`V_w = 4`$、读法定人数 $`V_r = 3`$ [[12]](https://doi.org/10.1145/3035918.3056101)。对照上一节的仿真结果，这套配比刚好满足 $`4 + 3 = 7 > 6`$：整整一个 AZ（2 副本）掉线，剩下 4 副本写路径毫发无损；哪怕整 AZ 掉线外加另一区再坏一块盘（AZ+1 = 3 副本），剩下 3 副本依然凑得齐 $`V_r = 3`$，做到零数据丢失且可读。而且因为存储以 10 GB 为粒度分散在海量存储节点上，一块坏盘引发的并行重建往往在数十秒内就自动自愈完毕，大大压低了「双重故障叠加」的概率窗口。
- **SIGMOD 2018 的神来之笔——稳态避开分布式共识**：很多人读完 2017 论文以为 Aurora 底层在跑某种 6 节点 Paxos。2018 年第二篇论文直接揭晓真相：Aurora 在常规读写、事务提交甚至成员变更路径上，刻意避开了重型两阶段分布式共识 [[13]](https://doi.org/10.1145/3183713.3196937)。秘诀在于三道环环相扣的工程不变式：
  1. **单写主全局单调 LSN**：整个数据库卷由唯一的主计算实例单调分配 Log Sequence Number（LSN），并且每条 Redo 记录通过后向指针串连，天然消除了多写者定序冲突。
  2. **本地瞬态状态追踪取代同步共识与读法定人数**：所有 Redo 记录全部异步派发给 6 个存储节点，主库在本地内存中追踪每个分段的已确认位点，进而推导出全局的「卷持久 LSN（VDL）」与事务提交点——根本不需要为了提交再跑一轮 2PC 或 Paxos。更绝的是，既然主库本地就知道哪台存储节点已经攒齐了某页的最新 LSN，常规读请求压根不用向 3 台存储节点发法定人数读（Quorum Read），直接挑延迟最低的单台存储节点一把读回即可；存储节点之间若发现丢包空洞，则靠后向链表互相 Gossip 悄悄补齐 [[13]](https://doi.org/10.1145/3183713.3196937)。
  3. **把协调成本全推给极罕见的崩溃恢复**：只有当主计算节点真的宕机重启，本地瞬态追踪表灰飞烟灭时，新接管的主库才启动一次读法定人数扫描（收集至少 3/6 副本的日志边界），精确算出卷完整位点（VCL）与一致点（CPL），截断那些只落了 1～3 份的未提交孤儿日志，瞬间完成崩溃恢复——因为不需要像传统 InnoDB 那样重放巨量 Redo Log，故障恢复耗时从分钟级压进秒级。
- **异构法定人数集合（Heterogeneous Quorum Sets）**：6 份完整副本听起来很贵？2018 年论文亮出了降本绝活：把 6 份保护组拆成「3 份完整段（Full Segments，存日志 + 物化数据页）+ 3 份尾段（Tail Segments，只存轻量的近期 Redo Log，不存庞大数据页）」[[13]](https://doi.org/10.1145/3183713.3196937)。写路径依然凑齐 4/6 持久确认（必然包含至少 1 份 Full 与若干 Tail），抗 AZ+1 的数学安全一分没少，而实际磁盘空间开销却逼近传统 3 副本。

### 2. Alibaba PolarDB 与 PolarFS：用 ParallelRaft 砸碎串行提交枷锁

几乎同一时期，阿里云数据库团队在 PVLDB 2018 发表了《PolarFS》论文，展示了另一条完全不同的云原生路线 [[14]](https://www.vldb.org/pvldb/vol11/p1849-cao.pdf)。Aurora 选择改造存储节点使其理解数据库 Redo 语义；而 PolarDB 的底层共享存储 PolarFS 提供了一个类 POSIX 接口的用户态分布式文件系统（通过 `libpfs` 编译进数据库进程），让一写多读的多个数据库计算节点直接挂载同一份底层逻辑卷，把网络和存储栈全部搬进用户态，借 RDMA + NVMe SSD + SPDK 绕开操作系统内核锁与中断，把单次分布式存储写延迟压到了接近本地 SSD 的几十微秒级别。

可硬件一旦快到几十微秒，原本在毫秒级网络里显得温和乖巧的标准 Raft 共识协议，突然露出了狰狞的獠牙——严格串行提交带来的队头阻塞（Head-of-Line Blocking）。

在标准 Raft 里，即便日志 `#103`（修改磁盘块 `LBA 8`）和 `#104`（修改磁盘块 `LBA 12`）早已在多数派 ChunkServer 上写盘确认，只要前面的 `#102`（修改 `LBA 4`）因为某个存储节点的 NVMe 垃圾回收抖动慢了半拍，Leader 就绝不允许推进 `commitIndex`，状态机更是严禁跳过 `#102` 去应用 `#103` 和 `#104`。在 RDMA 高并发 I/O 场景下，这种人为强加的全局全序把硬件并发度糟蹋得一干二净。

PolarFS 团队提出了一个极其精准的洞察：块存储设备服务的对象是数据库引擎（InnoDB），而数据库引擎本身就允许互不重叠的独立块 I/O 乱序完成（只有写同一个 LBA 区域、或者显式 WAL 刷盘屏障之间才有先后依赖）。顺着这条业务语义，他们对标准 Raft 动了一场外科手术，造出了 ParallelRaft [[14]](https://www.vldb.org/pvldb/vol11/p1849-cao.pdf)：

![打破串行提交枷锁：标准 Raft 队头阻塞 vs PolarDB ParallelRaft 乱序提交](assets/08-flexible-quorum-shared-log/fig-04.svg)

ParallelRaft 打破串行枷锁却不破坏副本一致性的秘诀，靠两件精巧的工程配件备用保障：

1. **乱序确认、提交与应用 + Look-Behind 缓冲区**：Leader 并发把多条块写日志通过 RDMA 甩给 ChunkServer 副本；一旦某条日志在多数派落盘，哪怕前面还有在途空洞，Leader 也可以立刻向数据库返回该 I/O 完成。然而，Follower 拿到 `#103` 时发现 `#102` 是空的，它怎么敢保证 `#103` 修改的 `LBA 8` 没有跟失踪的 `#102` 撞车？ParallelRaft 的办法是在每条发出的日志头部，附带一小段 Look-Behind Buffer，里面记着前 $`N`$ 条日志触碰过的 LBA 范围列表（相当于搭起一座长度最多跨 $`N`$ 个空洞的侦察桥）[[14]](https://www.vldb.org/pvldb/vol11/p1849-cao.pdf)。Follower 扫一眼 `#103` 自带的 Look-Behind 列表，确认空洞 `#102` 动的是 `LBA 4` 而非 `LBA 8`，立刻放心大胆地跳过 `#102`、直接把 `#103` 落进数据块；如果发现 LBA 重叠，就老老实实挂起等待旧条目到达后再按序覆盖，绝不让老版本反杀新版本。
2. **选举合并阶段（Merge Stage）修补空洞**：允许乱序提交后，标准 Raft 那个省心的「候选人日志最新就自动包含全部已提交条目」假设不再成立——因为日志里可能遍布零星的未填充空洞。于是 ParallelRaft 在选主流程里补了一道 Merge 阶段：新选出的 Leader 在正式接单前，先向多数派 ChunkServer 收集自己缺失的空洞日志条目，汇总确认哪些条目已经安全达标、需要补齐提交，把全组日志空洞抚平后再开启新任期的并发写入 [[14]](https://www.vldb.org/pvldb/vol11/p1849-cao.pdf)。至于文件系统目录与元数据日志的并发互斥（防止网络分区时旧主继续改元数据），PolarFS 则用经典的 Disk Paxos 在共享卷上做轻量互斥锁。

ParallelRaft 给所有做底层存储的工程师上了一堂极好的课：教科书共识给的是最保守的全局全序，一旦吃透上层业务的偏序冲突域（如不重叠的 LBA），就能在不牺牲强一致性的前提下把并行度成倍释放出来。

### 3. Microsoft Socrates（Azure SQL Hyperscale）：把「持久性」与「可用性」拆成四层

如果说 AWS Aurora 把单体数据库拆成了「计算 + 智能共享存储」两层，那么微软在 SIGMOD 2019 发表的 Socrates（即公有云产品 Azure SQL DB Hyperscale）[[15]](https://doi.org/10.1145/3299869.3314047) 则提出了一个更彻底的架构宣言：持久性（Durability）和可用性（Availability）本就是两件物理属性截然不同的事，硬把它们绑在同一个存储层里必然顾此失彼。

Socrates 把数据库沿纵向一刀切成了四层独立服务 [[15]](https://doi.org/10.1145/3299869.3314047)：

1. **计算层（Compute Tier）**：一主多从的无状态 SQL Server 实例，只靠内存和本地高速 SSD 做缓冲池（RBPEX），故障切换时无需搬运数据，秒级接管。
2. **日志层（XLOG Service）**：整个系统里唯一负责强持久性的独立一等公民。主计算节点提交事务时，把日志同步写进 XLOG 的高可靠着陆区（Landing Zone）即可返回提交成功；XLOG 异步把日志流同时推送给只读副本、Page Server 以及长期云存储。
3. **页面服务层（Page Servers）**：专门负责高可用性与热数据读取的水平分片集群。每台 Page Server 管辖约 1 TB 的数据库分片，持续消费 XLOG 流在本地维护最新数据页；当计算节点缓存未命中时，直接向对应 Page Server 拉取指定 LSN 的页面。
4. **冷备与快照层（XStore / Azure Storage）**：廉价高耐久的通用云对象存储，承载全量数据基础设施与增量日志归档。

这样四层拆解换来一个传统数据库做梦都想不到的工程指标：「操作耗时与数据库体积解耦（Bounded-Time Operations）」[[15]](https://doi.org/10.1145/3299869.3314047)。哪怕数据库膨胀到 100 TB，因为底层备份直接依托 XStore 存储快照、只读扩容只挂载同一批 Page Server，一次全库备份、恢复或新增只读节点都能在恒定时间内完成，不再随容量线性恶化。当然，代价同样明明白白摆在台面上：四层跨网络服务意味着极度依赖云基础设施的高带宽低抖动数据中心网络，且一旦 Page Server 缓存击穿落到 XStore，尾延迟的排查链路会比单体库长出一大截。

### 4. Meta Delos：虚拟共识（Virtual Consensus）与生产零停机热切引擎

前面几套系统都是为了某一类特定存储场景量身定制了一套共享日志。而 Meta（原 Facebook）基础架构团队在 USENIX OSDI 2020 拿下最佳论文奖（Best Paper）的 Delos [[16]](https://www.usenix.org/conference/osdi20/presentation/balakrishnan)，把问题拔高到了一个全新的元维度：

> 「既然分布式共识协议隔三五年就会冒出更快的变种，为什么我们不能把共享日志本身虚拟化，像换轮胎一样在不停服的情况下在线替换底层共识算法？」

这个看似科幻的想法在 Delos 里落地成了极其干净的两层结构——「VirtualLog（控制面）+ Loglet（可插拔数据面）」：

- **Loglet（极简数据面定序段）**：每个 Loglet 只负责一小段有限区间（如 `[0, k)`）的共享日志追加与读取，它可以是封装了 ZooKeeper 的 `ZKLoglet`，可以是基于自研 Paxos/Raft 的 `NativeLoglet`，也可以是底层跑存算分离集群（类似开源的 LogDevice [[18]](https://github.com/facebookincubator/LogDevice)）的远程 Loglet，甚至可以像 RAID-0/1 一样把多个小 Loglet 组合成条带化并发的 `StripedLoglet`。最爽的是，单个 Loglet 根本不需要实现分布式共识里最折磨人、最容易出 Bug 的动态成员变更（Dynamic Reconfiguration）[[16]](https://www.usenix.org/conference/osdi20/presentation/balakrishnan)——要加减机器、换机房还是换共识算法，统统交给外层的 VirtualLog。
- **VirtualLog（统一控制面与链条拼接）**：VirtualLog 把逻辑上无限增长的共享日志，映射成一条由多个物理 Loglet 首尾相接的链条（例如 `Loglet-A: [0, k) → Loglet-B: [k, m) → Loglet-C: [m, ∞)`），这条极短的段链拓扑存在一个轻量级、高可靠的 `MetaStore` 中。

![Meta Delos 虚拟共识热切换：VirtualLog 如何在线无停机替换底层 Loglet](assets/08-flexible-quorum-shared-log/fig-05.svg)

当运维团队决定在线把底层共识从 `ZKLoglet` 热切换成自研 `NativeLoglet` 时，VirtualLog 只跑一个简洁到令人发指的三步切链协议：

1. **封口（Seal）**：控制面向旧引擎 `Loglet-A` 发起 `Seal` 指令，在 `Loglet-A` 内部多数派落盘封口标记并冻结其最大有效尾号 $`k`$——从此之后任何飘在网络里的旧写入到达 `Loglet-A` 都会被拒绝，绝不可能污染 $`\ge k`$ 的槽位。
2. **原子切链（MetaStore CAS）**：控制面用条件更新（Compare-And-Swap）把段链映射原子更新为 `A:[0, k) → B:[k, ∞)`。所有客户端探测到链版本升级后，无缝将新写入路由到 `Loglet-B` 的第 $`k`$ 号位继续追加，而读历史数据时依然按区间透明回放 `Loglet-A`。
3. **快照推进与卸载（Trim）**：等上层业务状态机把本地快照打到超过位点 $`k`$ 之后，调用 `Trim` 安全摘除并下线整套 `Loglet-A` 集群，历史包袱清零。

这套设计绝非纸上谈兵。OSDI 2020 论文给出了硬核的生产战绩 [[16]](https://www.usenix.org/conference/osdi20/presentation/balakrishnan)：Delos 团队借助现成的 `ZKLoglet` 仅用 8 个月就将核心控制面表存储推上生产；上线 4 个月后，他们在生产环境在线热切为自研 `NativeLoglet`，做到全程零停机、写延迟直降 10 倍；在压力测试中，通过在线切换为存算分离 Loglet，在 15 ms p99 SLA 约束下把系统吞吐动态拉升高达 10 倍；而切换到 `StripedLoglet` 后，在不损失吞吐的情况下直接把集群容错门槛翻了一倍。

一年后，Delos 团队又在 ACM SOSP 2021 发表续作《Log-structured Protocols in Delos》[[17]](https://doi.org/10.1145/3477132.3483544)，把上层状态机也拆成可堆叠的微引擎（如租约引擎、批处理引擎、会话引擎、表存储引擎），让同一套 VirtualLog 基础设施同时长出了表数据库 `DelosTable` 和 ZooKeeper 替代品 `Zelos`，靠租约微引擎把读延迟最高压低 100 倍、批处理引擎把吞吐翻倍。至此，共享日志从「一条能容错的磁盘字节流」进化成了「像乐高一样热插拔组装的分布式操作系统内核」。

### 五大工业实现横向对照

把上述五套在生产环境久经沙场的云原生共识与共享日志系统摆在同一张解剖台上，它们各自在法定人数、存算分层、延迟绝招与恢复代价上的分野一目了然：

![五大云原生共识与共享日志工业实现横向解剖](assets/08-flexible-quorum-shared-log/fig-06.svg)

| 系统 / 论文 | 法定人数与共识机制 | 存算解耦形态 | 稳态延迟与吞吐优化 | 崩溃恢复与主要工程代价 |
| :--- | :--- | :--- | :--- | :--- |
| **AWS Aurora** [[12]](https://doi.org/10.1145/3035918.3056101) [[13]](https://doi.org/10.1145/3183713.3196937) | 3 AZ × 2 副本（$`N=6`$），$`V_w=4, V_r=3`$；3 Full + 3 Tail 异构保护组 | 两层：计算节点只发 Redo Log，智能存储层异步物化 10 GB 分段数据页 | 单主分配全局单调 LSN，稳态无两阶段共识；单节点就近直读最新页，免去常规法定人数读 | 依赖主库瞬态状态追踪持久位点，主库崩溃时需靠读法定人数重算 VCL/CPL 并截断未提交孤儿日志 |
| **Alibaba PolarDB**（PolarFS）[[14]](https://www.vldb.org/pvldb/vol11/p1849-cao.pdf) | ChunkServer 3 副本跑 ParallelRaft（允许乱序确认、提交与应用）；元数据靠 Disk Paxos 互斥 | 共享分布式文件系统（`libpfs` 用户态挂载），一写多读计算节点共享逻辑卷 | 全用户态 RDMA + NVMe + SPDK 零拷贝；Look-Behind 缓冲区跳过无 LBA 冲突空洞，消除队头阻塞 | 选主流程必须新增 Merge 阶段向多数派收集并抚平日志空洞；强依赖 RDMA 高速硬件基础设施 |
| **Apache BookKeeper**（Pulsar）[[9]](https://bookkeeper.apache.org/docs/getting-started/concepts/) [[11]](https://pulsar.apache.org/docs/concepts-architecture-overview/) | 单写者分段 Ledger + 三元条带参数 $`(E, Q_w, Q_a)`$；元数据交由 ZooKeeper / Oxia | 两层 + 元数据：无状态 Broker 负责路由与尾读缓存，Bookie 存储池独立水平扩缩 | 轮询条带化突破单机 IOPS；$`Q_a < Q_w`$ 削平慢盘尾延迟；Bookie 内部 Journal 与 EntryLog 物理分盘 | 切主依赖显式 Ledger Fencing 封口旧段并按 $`Q_w - Q_a + 1`$ 恢复读；多组件运维复杂度高于单体分区 |
| **Microsoft Socrates**（Hyperscale）[[15]](https://doi.org/10.1145/3299869.3314047) | 持久性交由专用 XLOG 日志服务，可用性交由分片 Page Server，冷备交由 XStore | 四层极致拆分：Compute + XLOG + Page Servers + XStore 对象存储 | 写入落本地缓存并同步 XLOG 即提交；百 TB 级数据库快照备份、还原与加只读节点耗时与库体积解耦 | 请求路径横跨多层网络服务，对数据中心网络质量与多层 SSD/内存缓存命中率极度敏感 |
| **Meta Delos** [[16]](https://www.usenix.org/conference/osdi20/presentation/balakrishnan) [[17]](https://doi.org/10.1145/3477132.3483544) | 控制面 VirtualLog 串联多段 Loglet；数据面可热插拔 ZKLoglet、NativeLoglet、LogDevice 或 StripedLoglet | 融合部署与存算分离可在线零停机互切，上层叠加可组合日志结构微引擎 | 从 ZK 热切 NativeLoglet 延迟降约 10 倍；StripedLoglet 并行条带提速并令容错阈值翻倍 | 需要高可靠 MetaStore 守住切链原子性；长期运行依赖上层状态机及时打快照并 Trim 回收旧段 |

---

## 架构选型与工程取舍

看懂了从 Flexible Paxos 到 Delos 的两次大松绑，回到真实的架构评审会，最容易犯的错误不是「不懂新技术」，而是「拿着锤子看啥都像钉子」——把一个 5 GB 的配置中心硬拆成四层存算分离共享日志，或者为了省半毫秒延迟把 6 节点集群的写集合缩到 2 却忘了整 AZ 宕机时根本选不出新主。下面这棵四问决策树把绝大多数真实选型收敛成清晰路径。

![耦合共识 vs 存算分离共享日志：四问选型决策树](assets/08-flexible-quorum-shared-log/fig-07.svg)

逐条过一遍四个核心判断：

1. **第一问：你真的需要无状态计算秒级弹性，或者单库百 TB 级共享存储池吗？**
   如果答案是否定的——比如你的业务是几 GB 的服务注册表、配置中心、分布式锁，或者是中小规模的分布式 KV（几十台机器以内、存算比例稳定）——请毫不犹豫地停在标准耦合共识（[DIST-07](./07-raft-in-industry.md) 的单组 `etcd/raft`、ClickHouse Keeper，或成品 Multi-Raft 数据库 TiKV / CockroachDB）。耦合架构的数据路径最短、组件数最少、没有独立定序器或元数据层的级联故障面，对中小团队而言永远是综合成本最低的答案。
2. **第二问：留在耦合架构下，写延迟或硬件成本是不是被「偶数拓扑 / 跨 AZ 多数派」卡住了脖子？**
   如果是，不必急着重构整套存算分离存储层，先上第一层松绑——Flexible Quorum：
   - 在偶数节点（$`N=4`$ 或 $`N=6`$）集群上，优先考虑 $`Q_2 = 3, Q_1 = 4`$（6 节点）或 $`Q_2 = 2, Q_1 = 3`$（4 节点），在不牺牲选主容错的前提下白赚 1 个节点的写容错与更低写延迟，而且 Raft 与 Paxos 都能直接兼容；
   - 在三 AZ 每区两副本（$`N=6`$）且数据安全压倒一切的存储系统里，采用 Aurora 同款 $`Q_2 = 4, Q_1 = 3`$（注意需用 Paxos 风格唯一 Ballot 或外部单主定序，不可直接塞进原版共享 Term 的 Raft）；
   - 仅当集群规模较大（如 $`N \ge 9`$）、跨城延迟极高且机房整区长期断电概率极低时，才审慎评估 Grid Quorum，并务必在故障演练里验证整行/整列失效时的降级预案。
3. **第三问：确定要走存算分离共享日志，你的核心负载是流式平台基础设施，还是云原生 OLTP 数据库？**
   - **消息队列、事件流、需要强读写隔离或可演进控制面基础设施**：首选独立分段共享日志架构。业务偏向实时消息与流存储，直接站在 Apache BookKeeper + Pulsar 的成熟生态上，按业务 SLA 调好 $`(E, Q_w, Q_a)`$ 旋钮与 Bookie 读写分盘；如果是自研大型控制面且预见未来需要跨代升级共识协议，参考 Meta Delos 的 `VirtualLog + Seal + MetaStore` 模式，哪怕第一版底层只套一个现成 Raft/ZK Loglet，也先用极薄的一层虚拟日志 API 把未来十年的演进退路留出来。
   - **云原生关系型数据库（OLTP）**：如果你拥有大规模云存储基础设施与自研能力，面向通用 TCP 以太网环境，Aurora 的「计算只发 Redo + 存储异步物化 + 异构保护组」与 Socrates 的「XLOG 与 Page Server 分离」能把网络写放大和容量扩容弹性做到极致；如果你坐拥全栈 RDMA + NVMe + SPDK 高速硬件池且希望尽量少改上层数据库引擎，PolarFS + ParallelRaft 这条「用户态共享文件系统 + 乱序并行共识」路线能以更低的引擎改造代价榨干微秒级硬件性能。
4. **第四问：你的底层网络与排障能力，兜得住「拆层后的尾延迟与恢复复杂度」吗？**
   存算分离本质上是把本地 PCIe 总线上的磁盘调用，换成了跨交换机的多次网络 RPC。如果没有 25GbE 以上低抖动数据中心网络、缺乏全链路 Trace 与确定性故障注入测试（见 [DIST-18](./18-verification-testing.md)），把单体库拆成四层往往换来的并非弹性，而是凌晨三点查不清究竟卡在计算缓存、XLOG、Page Server 还是元数据层的漫长事故。

收尾前记下三条用血泪换来的选型反模式：

- **反模式一：只看写集合 $`Q_2`$ 爽，不核对选主集合 $`Q_1`$ 与故障域的关系**。在三 AZ 6 节点集群里盲目配 `Q2=2, Q1=5`，平时压测写延迟确实漂亮，可只要一个 AZ 抖动失联 2 台机器，原主一挂就彻底选不出新主。配非对称法定人数时，务必满足 $`N - Q_1 \ge \text{单故障域最大节点数}`$。
- **反模式二：手写共享日志却漏掉存储侧 Fencing**。仅仅靠客户端租约超时或 ZooKeeper 临时节点防脑裂是不够的（一次 15 秒的 GC 停顿或网络延迟包就能击穿软租约）。任何单写者共享日志，必须在存储节点落盘路径上强制校验单调递增的 Fencing Token / Ledger Seal 状态，把「旧主必被拒写」做成存储层硬不变式。
- **反模式三：拿几 GB 元数据服务去模仿四层云原生数据库架构**。Socrates 与 Aurora 是为了解决百 TB 数据、数千只读实例、多租户云盘写放大而生的重武器；小体量控制面硬拆定序器、日志服务和页面服务，除了把延迟多加三跳、运维值班表拉长三倍，几乎换不来任何业务收益。

至此，本书第二阶段「强一致与共识」的全部五章（[DIST-04](./04-paxos-origins.md) 至本章）画上了一个完整的句号：从希腊议会的理论孤岛出发，穿越 VR、ZAB、EPaxos 与 Raft 的工程普及，再到八种工业魔改，最后亲手拆掉了「严格过半数」与「存算一体」两根最后的紧箍咒。下一章 [DIST-09](./09-consistent-hashing-sharding.md)，我们将跨入第三阶段「数据分布与弱一致」，看看当数据彻底超出单个共识组甚至单套共享日志的承载边界后，人类如何用一致性哈希、Jump Hash 与 Range 分裂把海量数据优雅地铺满成千上万台机器。

---

## 参考文献

[1] Heidi Howard, Dahlia Malkhi, Alexander Spiegelman, Flexible Paxos: Quorum Intersection Revisited (OPODIS 2016 / LIPIcs Vol. 70, pp. 25:1–25:14) [https://doi.org/10.4230/LIPIcs.OPODIS.2016.25](https://doi.org/10.4230/LIPIcs.OPODIS.2016.25)

[2] Heidi Howard, Dahlia Malkhi, Alexander Spiegelman, Flexible Paxos: Quorum intersection revisited (arXiv:1608.06696) [https://arxiv.org/abs/1608.06696](https://arxiv.org/abs/1608.06696)

[3] Leslie Lamport, Paxos Made Simple (ACM SIGACT News, 2001) [https://lamport.azurewebsites.net/pubs/paxos-simple.pdf](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)

[4] Shun Yan Cheung, Mostafa H. Ammar, Mustaque Ahamad, The Grid Protocol: A High Performance Scheme for Maintaining Replicated Data (IEEE TKDE Vol. 4, 1992) [https://doi.org/10.1109/69.180609](https://doi.org/10.1109/69.180609)

[5] Heidi Howard, Richard Mortier, Paxos vs Raft: Have we reached consensus on distributed consensus? (PaPoC 2020 / arXiv:2004.05074) [https://arxiv.org/abs/2004.05074](https://arxiv.org/abs/2004.05074)

[6] Mahesh Balakrishnan, Dahlia Malkhi, Vijayan Prabhakaran, Ted Wobber, Michael Wei, John D. Davis, CORFU: A Shared Log Design for Flash Clusters (USENIX NSDI 2012) [https://www.usenix.org/conference/nsdi12/technical-sessions/presentation/balakrishnan](https://www.usenix.org/conference/nsdi12/technical-sessions/presentation/balakrishnan)

[7] Mahesh Balakrishnan et al., Tango: Distributed Data Structures over a Shared Log (ACM SOSP 2013) [https://doi.org/10.1145/2517349.2522732](https://doi.org/10.1145/2517349.2522732)

[8] Michael Wei et al., vCorfu: A Cloud-Scale Object Store on a Shared Log (USENIX NSDI 2017) [https://www.usenix.org/conference/nsdi17/technical-sessions/presentation/wei-michael](https://www.usenix.org/conference/nsdi17/technical-sessions/presentation/wei-michael)

[9] Apache BookKeeper Documentation, BookKeeper Concepts and Architecture [https://bookkeeper.apache.org/docs/getting-started/concepts/](https://bookkeeper.apache.org/docs/getting-started/concepts/)

[10] Apache BookKeeper, apache/bookkeeper: Scalable, fault-tolerant, and low-latency storage service [https://github.com/apache/bookkeeper](https://github.com/apache/bookkeeper)

[11] Apache Pulsar Documentation, Architecture Overview [https://pulsar.apache.org/docs/concepts-architecture-overview/](https://pulsar.apache.org/docs/concepts-architecture-overview/)

[12] Alexandre Verbitski et al., Amazon Aurora: Design Considerations for High Throughput Cloud-Native Relational Databases (ACM SIGMOD 2017) [https://doi.org/10.1145/3035918.3056101](https://doi.org/10.1145/3035918.3056101)

[13] Alexandre Verbitski et al., Amazon Aurora: On Avoiding Distributed Consensus for I/Os, Commits, and Membership Changes (ACM SIGMOD 2018) [https://doi.org/10.1145/3183713.3196937](https://doi.org/10.1145/3183713.3196937)

[14] Wei Cao et al., PolarFS: An Ultra-low Latency and Failure Resilient Distributed File System for Shared Storage Cloud Database (PVLDB Vol. 11, No. 12, 2018) [https://www.vldb.org/pvldb/vol11/p1849-cao.pdf](https://www.vldb.org/pvldb/vol11/p1849-cao.pdf)

[15] Panagiotis Antonopoulos et al., Socrates: The New SQL Server in the Cloud (ACM SIGMOD 2019) [https://doi.org/10.1145/3299869.3314047](https://doi.org/10.1145/3299869.3314047)

[16] Mahesh Balakrishnan et al., Virtual Consensus in Delos (USENIX OSDI 2020, Best Paper) [https://www.usenix.org/conference/osdi20/presentation/balakrishnan](https://www.usenix.org/conference/osdi20/presentation/balakrishnan)

[17] Mahesh Balakrishnan et al., Log-structured Protocols in Delos (ACM SOSP 2021) [https://doi.org/10.1145/3477132.3483544](https://doi.org/10.1145/3477132.3483544)

[18] Meta / Facebook, facebookincubator/LogDevice: Distributed storage for sequential data [https://github.com/facebookincubator/LogDevice](https://github.com/facebookincubator/LogDevice)

[19] Heidi Howard, Distributed Consensus Revised (University of Cambridge Technical Report UCAM-CL-TR-935, 2019) [https://doi.org/10.17863/CAM.38840](https://doi.org/10.17863/CAM.38840)

---

[上一章：DIST-07 同一种 Raft，八种工业魔改](./07-raft-in-industry.md) · [目录](./README.md) · [下一章：DIST-09 分片与路由的演化](./09-consistent-hashing-sharding.md)
