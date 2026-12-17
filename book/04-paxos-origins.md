# DIST-04｜强一致与共识｜Paxos 的九年漂流：从希腊议会到 Basic 与 Multi-Paxos

> 为什么分布式共识领域最著名的一篇论文曾因「太爱讲故事」在抽屉里雪藏整整九年，而真正落进生产机房的 Multi-Paxos 又为何在 Chubby、Spanner、OceanBase、PhxPaxos 与 Cassandra 里长出了六副截然不同的面孔？读完这篇，你可以彻底看穿 Basic Paxos 的多数派交集不变量与活锁成因，看懂单值共识跃迁到多值日志时留下的工程空白，并在真实架构里为 Multi-Paxos、Raft 与单键 LWT 做出清醒的选型取舍。

## 核心结论

- **Paxos 真正难懂的从来不是单值证明，而是论文对多值日志工程细节的刻意留白**：Lamport 用不到三行本地状态 `maxBal / maxVBal / maxVal` 和两条多数派规则就把 Basic Paxos 的安全性锁得密不透风，但对工业系统真正要用的 Multi-Paxos 选主、空洞补齐、日志截断与动态成员变更惜字如金，直接造成了后来二十年各家实现的剧烈分叉。
- **Basic Paxos 的全部安全性都压在「多数派交集 + 继承 maxVBal 最大值」两根支柱上**：任意两轮多数派至少共享一名证人 Acceptor，配合 P2c 铁律（一旦探路阶段见到历史已接受值，新提案者必须放弃自己的值、改提 `maxVBal` 最大的那个历史值），就能通过强归纳保证已选定的值永不被后来的更高轮次覆盖。
- **Basic Paxos 无法在完全异步网络下同时封死活锁（Dueling Proposers）**：两个提案者交替用更大编号打断对方的 Phase 1 与 Phase 2，就会出现零提交的永久空转——这是 FLP 不可能定理在协议层的直接投影；工程上必须借助随机退避（单键无主 CAS）或稳态主提案者（Multi-Paxos Leader）打破对称性。
- **Multi-Paxos 用一次全局 Prepare 摊销掉稳态 Phase 1，却把「乱序槽位空洞」甩给了工程层**：稳态下主节点直接走 Phase 2 实现 1 RTT 写入，且不同日志槽位可并发乱序提交；一旦旧主宕机导致中间槽位悬空，新主必须先通过一轮全局探路扫描空洞、用 `no-op` 堵死无人接受的槽位，状态机才能按序继续回放。
- **六套工业 Paxos 证明没有「唯一正确的 Paxos」**：Google Chubby 补齐了主租约与失忆防线，Spanner 用 TrueTime 把万组 Paxos 租约压成零 RTT 外部一致读，OceanBase 用 PALF 日志引擎与异构副本扛住金融级高吞吐，微信 PhxPaxos 放弃强单主拥抱多组并发，Cassandra LWT 在无主底座上直接跑单键 Basic Paxos，微软 Vertical Paxos 则把成员变更干脆剥离给了外部配置主控。

---

## 一、抽屉里的九年漂流：希腊议会、审稿拉锯与「其实很简单」

分布式系统历史上，恐怕再也找不到第二篇像 Paxos 这样命运充满喜剧色彩的奠基论文。

时间拨回 1989 年夏天。当时 Leslie Lamport 正在 Digital Equipment Corporation（DEC）旗下的系统研究中心（SRC）工作。一年前，MIT 的 Brian Oki 与 Barbara Liskov 刚刚发表了 Viewstamped Replication（VR）协议，而整个分布式理论界还笼罩在 1985 年 FLP 不可能定理的阴影之下（参见 [DIST-03｜不可能三角与现实边界](./03-flp-cap-pacelc.md)）[[6]](https://doi.org/10.1145/3149.214121)——人们已经知道在纯异步网络里不存在同时满足安全性与活性的确定性容错共识算法，但工业界迫切需要一套「哪怕网络再烂也绝不出脏数据，网络一旦稳下来就能自动收敛」的通用复制状态机协议[[20]](https://doi.org/10.1145/98163.98167)。

Lamport 很快就推导出了那套如今闻名遐迩的两阶段法定人数算法。按学术界的惯例，他本可以像写其他形式化论文一样，甩出三十页希腊字母、谓词逻辑和归纳引理。但 Lamport 当时刚吃过另一篇论文的亏——此前他写过一篇非常严谨的拜占庭协议论文，结果几乎没人耐心从头读到尾。为了这次能让读者微笑着把定理看完，他干脆脑洞大开，编了一个虚构的考古故事：在爱琴海上一座名叫 Paxos 的古希腊小岛上，有一群整天忙着经商的「兼职议员」，他们随时可能中途离开议事厅、随时可能失忆重返，而议会雇来的信使不仅送信奇慢，还经常把同一封信送两遍甚至半路弄丢。为了在这种一团糟的环境里依然能把法律条文准确一致地抄录进每个人的议事簿，古希腊贤哲发明了一套投票规矩——甚至连故事里各位议员和考古学家的希腊文名字，都是 Lamport 拿同期计算机科学家的姓氏硬拼出来的谐音梗[[1]](https://doi.org/10.1145/279227.279229)。

1990 年初，Lamport 兴冲冲地把这篇题为《The Part-Time Parliament》（兼职议会）的手稿投给了计算机系统顶级期刊 ACM Transactions on Computer Systems（TOCS）。结果几个月后审稿意见回来，三位审稿人给出的反馈让 Lamport 哭笑不得：他们一致承认论文里的算法和证明颇有价值，但异口同声地嫌弃那个希腊小岛故事「轻浮多余、影响严肃学术阅读」，要求 Lamport 把所有考古学家和兼职议员删得一干二净，改成标准的计算机术语重写一遍再给录用。

Lamport 后来在自己的论文手记里毫不客气地吐槽：他实在受不了这些审稿人身上那股「彻底缺失幽默感」的死板劲头[[2]](https://lamport.azurewebsites.net/pubs/pubs.html#lamport-paxos)。既然对方听不懂冷笑话，他也懒得伺候，干脆拒绝修改、直接撤稿，把原稿印成了一份编号为 SRC Research Report 49 的内部技术报告，随手塞进了办公桌抽屉里。

这一塞，就是整整八年。

如果不是两位重量级学者的「考古发掘」，Paxos 很可能就会在技术报告的故纸堆里默默无闻地老去。到了 1990 年代中期，图灵奖得主 Butler Lampson 在研究高可用系统架构时重新翻出了这份报告，惊为天人。1996 年，Lampson 在 WDAG 国际会议上发表了那篇极具影响力的主题演讲《How to Build a Highly Available System Using Consensus》，用清晰的工程语言替 Paxos 站台背书[[4]](https://doi.org/10.1007/3-540-61769-8_1)。紧接着，MIT 的 Nancy Lynch 带着学生 Roberto De Prisco 与 Butler Lampson 联手，专门写了一篇论文《Revisiting the Paxos Algorithm》，用严谨的 I/O 自动机模型把协议的安全性与活性重新证明了一遍[[5]](https://doi.org/10.1007/BFb0030676)。学术界这才如梦初醒：原来 Lamport 八年前锁进抽屉里的那个希腊笑话，竟然藏着异步容错共识的圣杯。

1998 年，当 Keith Marzullo 接任 ACM TOCS 编委时，主动找上门请 Lamport 把当年的手稿原样拿出来发表。Lamport 这次不仅一字未删那些希腊议员，还颇具恶趣味地在正文末尾加了一段「注释」，一本正经地解释为什么八年前发掘出来的古希腊文献今天才正式刊印。1998 年 5 月，《The Part-Time Parliament》终于登上 ACM TOCS[[1]](https://doi.org/10.1145/279227.279229)——从 1989 年动笔算起，整整漂流了九年。

故事的反转还没结束。论文正式见刊后，Lamport 原本以为大家终于能笑着读懂了，结果收件箱里却挤满了世界各地教授和工程师的抱怨邮件：那些弯弯绕绕的希腊词汇、议事簿编号、牧师与信使隐喻，反而成了比数学公式更厚的阅读壁垒，以至于江湖上开始流传「世上只有三个人懂 Paxos，而另外两个人已经忘了」的调侃。被问烦了的 Lamport 终于在 2001 年 12 月提笔写了一篇只有 11 页的短文，发表在 ACM SIGACT News 上，标题带着一股藏不住的无奈——《Paxos Made Simple》[[3]](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)。文章摘要只有一句话：「The Paxos algorithm, when presented in plain English, is very simple.」（把 Paxos 算法用大白话写出来，其实非常简单。）

![Paxos 从希腊议会抽屉手稿到六代工业演进脉络](assets/04-paxos-origins/fig-01.svg)

平心而论，《Paxos Made Simple》确实把单值共识（Basic Paxos）写成了教科书级别的逻辑艺术品。但它也在无意间埋下了后来二十年分布式工程界最大的痛点：整篇 11 页的论文里，Lamport 用前 8 页把「如何就单个值达成一致」推演得水泼不进，却在最后区区两页多一点的篇幅里，轻描淡写地带过了工业界真正要用的复制日志（Multi-Paxos）。选主超时怎么设、日志中间出现空洞怎么补、磁盘塞满了怎么打快照截断、集群换机器怎么在线重配置——统统化作一句「这些都是直观的工程细节」。

结果就像图 1 所示：一纸论文落进不同企业的生产机房，Google Chubby、Google Spanner、OceanBase、微信 PhxPaxos、Apache Cassandra 与微软 Vertical Paxos 各自撞上了不同的业务暗礁，被迫在 Lamport 留下的空白处写出了六套截然不同的工业变种。要看懂这六条岔路为什么各奔东西，我们得先把 Lamport 雕琢得最完美的原点——Basic Paxos——亲手拆开揉碎。

---

## 二、Basic Paxos 的核心直觉：为什么必须是两阶段，以及三条铁律

在急着背诵 `Prepare / Promise / Accept / Accepted` 这四个名词之前，我们不妨先回到 1989 年的起点，站在设计者的位置上自己试着从零发明一遍单值共识。一旦亲眼见过「一阶段方案」是怎么翻车的，两阶段设计里的每一行约束就会变得天经地义。

### 2.1 问题边界与三种逻辑角色

Basic Paxos 要解决的问题非常克制：在一组通过异步不可靠网络通信的节点之间，就「唯一一个值」达成不可撤销的一致（Single-Decree Consensus）。这里的故障模型是崩溃-恢复（Crash-Recovery）：

- 节点随时可能以任意速度运行、停顿（如长 GC）、崩溃宕机，之后又带着持久化磁盘数据重启归队；但节点不会恶意撒谎或伪造协议报文（拜占庭故障留待 DIST-17 讨论）。
- 网络消息可能任意延迟、乱序、重复送达，甚至直接丢失，但不会被篡改内容。

协议把参与节点抽象成三种逻辑角色（生产部署里，同一台物理服务器通常同时身兼三职）：

- **Proposer（提案者）**：接收客户端请求，负责替客户端把某个提议值 $`v`$ 推上决议。
- **Acceptor（接受者 / 投票者）**：负责保存持久化状态并对提案投票，构成集群的容错多数派核心。假设有 $`N`$ 个 Acceptor，只要严格多数派 $`Q = \lfloor N/2 \rfloor + 1`$ 个节点在线（可容忍 $`f = \lfloor (N-1)/2 \rfloor`$ 台宕机），系统就能推进。
- **Learner（学习者）**：不参与投票，只负责获知最终哪个值被多数派选定，并应用到业务状态机。

在此模型下，Basic Paxos 必须无条件守住三条安全性（Safety）红线[[3]](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)：

1. **合法性（Non-triviality）**：只有真正被某个 Proposer 提议过的值才可能被选定，系统不能凭空捏造默认值。
2. **唯一性（Agreement）**：全集群最终至多只能选定一个值，绝不允许一半节点以为选定了 $`v_1`$、另一半以为选定了 $`v_2`$。
3. **可学习性（Validity）**：除非某个值确实已经被多数派选定，否则任何 Learner 都绝不能误以为它已经选定。

至于活性（Liveness，即「最终总能选出一个值」），由 FLP 定理可知在完全异步下不可能被确定性算法无条件保证，协议的目标是：一旦网络进入短暂同步且有稳定 Proposer 存活，系统就能迅速收口。

### 2.2 为什么一阶段投票必然撞墙

既然要防单点宕机，最朴素的念头当然是「直接投票」：Proposer 把自己的值 $`v`$ 广播给所有 Acceptor，谁先凑齐多数派谁赢。我们试着给 Acceptor 定两条直觉规则，看看会发生什么：

- **尝试一：Acceptor 只认初恋，只接受收到的第一个值，以后来谁都拒绝。**
  假设有 5 台 Acceptor（A1 到 A5），三个 Proposer 同时分别提议红、蓝、绿，因为网络乱序，A1/A2 先收到红，A3/A4 先收到蓝，A5 先收到绿。2:2:1，谁都凑不够 3 票，而且所有 Acceptor 都已经锁死了初恋，哪怕之后网络恢复得再顺畅，整个集群也永久死锁了。
- **尝试二：允许 Acceptor 见异思迁，来一个新提案就覆盖旧值。**
  这下不会死锁了，但唯一性瞬间崩盘。假设 P1 把红发给了 A1/A2/A3，凑满 3 票，Learner 兴高采烈地宣布「红已被选定」；两毫秒后，P2 的蓝姗姗来迟，先后到达 A3/A4/A5，A3 毫不犹豫地把红改成了蓝，于是蓝也凑满了 3 票，全网瞬间出现了两个合法决议。

这两个反例把矛盾逼到了墙角：Acceptor 既必须允许后续提案覆盖自己曾经接受过的未决值（以防死锁），又必须绝对禁止后续提案推翻已经被多数派选定的值（以保安全）。

怎么在「既能改口、又不推翻既成事实」之间走钢丝？Lamport 给出的破局思路极其优雅：在允许任何 Proposer 发起正式写入（Phase 2）之前，先强迫它做一轮「探路 + 封门」（Phase 1）。探路是为了打听多数派里有没有前任留下的已接受值；封门是为了警告 Acceptor「比我辈分低的前朝旧包，哪怕此刻还在网线里飘着，送到也一律拒收」。

### 2.3 提案编号、三行本地状态与两阶段交互

为了给所有提案排出绝对的「辈分顺序」，每个提案都必须附带一个全局唯一且全序可比的提案编号（Ballot Number / Proposal Number）$`n`$。工程上最通用的做法是把编号拼成二元组 $`(round, server\_id)`$：先比递增轮次 `round`，若轮次相同再比各节点互不冲突的唯一编号 `server_id`，彻底杜绝两个不同 Proposer 撞出相同编号的可能。

整个 Basic Paxos 对 Acceptor 的存储要求极度克制，每个 Acceptor 只需在持久化存储上维护三个字段：

- `maxBal`（也常写作 `promised_n`）：本 Acceptor 迄今为止承诺过的最高提案编号，初始为 0。
- `maxVBal`（也常写作 `accepted_n`）：本 Acceptor 迄今为止已经实际接受过的最高提案编号，初始为 0。
- `maxVal`（也常写作 `accepted_v`）：与 `maxVBal` 对应的那个已接受提案值，初始为空 `nil`。

完整的两阶段交互如下[[3]](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)：

**第一阶段：准备与承诺（Phase 1a Prepare / Phase 1b Promise）**

1. **Phase 1a（Proposer）**：Proposer 挑一个比自己此前见过的任何编号都大的新编号 $`n`$，向至少一个多数派（通常直接向全部 Acceptor）发送 `Prepare(n)`。
2. **Phase 1b（Acceptor）**：Acceptor 收到 `Prepare(n)` 后，只做一次大小比较：
   - 如果 $`n > \text{maxBal}`$，立刻把本地 `maxBal` 更新为 $`n`$ 并持久化落盘（`fsync`），然后回复 `Promise(n, maxVBal, maxVal)`。这条回复包含两重庄严承诺：其一，「我发誓从此不再接受任何编号严格小于 $`n`$ 的提案」；其二，「这是我目前手里接受过的编号最高的值，如实上交给你」。
   - 如果 $`n \le \text{maxBal}`$，可以直接忽略，或者在工程优化里回复一个 `Nack(maxBal)`，好心提醒对方「你的号太小了，现在场面上都已经叫到 `maxBal` 了，别白等超时」。

**第二阶段：接受与确认（Phase 2a Accept / Phase 2b Accepted）**

3. **Phase 2a（Proposer）**：如果 Proposer 收齐了严格多数派（$`\ge \lfloor N/2 \rfloor + 1`$）的 `Promise` 回复，就进入选值裁决，向 Acceptor 广播 `Accept(n, v)`。这里的值 $`v`$ 必须严格遵守 P2c 铁律：
   - 如果收到的多数派 `Promise` 里，所有 Acceptor 上报的 `(maxVBal, maxVal)` 都是空 `nil`，说明这个多数派里从未有人接受过历史值，Proposer 可以自由填入客户端给自己的新值 $`v`$。
   - 只要收到的 `Promise` 中至少有一条非空，Proposer 必须放弃自己的值，从所有非空回复里挑出 `maxVBal` 最大的那一条，原封不动地采纳它的 `maxVal` 作为本次 `Accept(n, v)` 的值。
4. **Phase 2b（Acceptor）**：Acceptor 收到 `Accept(n, v)` 后，检查是否违背过更高承诺：
   - 只要 $`n \ge \text{maxBal}`$（注意这里是大于等于，因为本轮 Phase 1 刚把 `maxBal` 抬到了 $`n`$），Acceptor 就把本地三元组持久化更新为 `maxBal = n, maxVBal = n, maxVal = v`，并回复 `Accepted(n, v)`。
   - 如果 $`n < \text{maxBal}`$，说明在 Phase 1 和 Phase 2 之间的空隙里，已经有辈分更高的对手抢先封了门，Acceptor 必须毫不留情地拒收（可回 `Nack(maxBal)`）。
5. **选定与学习（Chosen）**：一旦某个 `(n, v)` 拿到严格多数派 Acceptor 的 `Accepted` 确认，值 $`v`$ 在数学意义上就已经被永久选定（Chosen），无论 Proposer 此时是否立刻宕机、客户端是否收到回包，后续任何新提案都再也无法改写这个结果。

![Proposer 与 Acceptor 状态机：单调提案号与三项铁律](assets/04-paxos-origins/fig-04.svg)

图 4 浓缩了 Proposer 与 Acceptor 的全部状态转换与三条持久化守卫。这里必须特别点出一条在无数初版自研 Paxos 里酿成生产事故的底层红线：**Acceptor 的 `maxBal` 承诺与 `(maxVBal, maxVal)` 接受记录，必须先 `fsync` 刷盘再发送网络回包**。设想一台 Acceptor 只把 `maxBal` 放在内存里，承诺完 `Promise(n=5)` 之后突然断电重启，失忆把 `maxBal` 变回 0，结果重连后又收到了网络延迟飘过来的旧包 `Accept(n=3, v_old)` 并糊里糊涂接受了它——它当场撕毁了自己发过的承诺，整个多数派交集安全证明顷刻瓦解。

### 2.4 多数派交集与「为什么必须选 maxVBal 最大者」的反例验算

把两阶段流程过一遍之后，几乎每个初次深挖 Paxos 的工程师都会冒出两个灵魂拷问：第一，Phase 1 怎么确保一定能撞见已经被选定的值？第二，既然多数派里可能同时回来多个不同的历史值，为什么一定要挑 `maxVBal` 最大的那个，而不是挑出现次数最多的、或者随便挑一个？

第一个问题的答案是极其朴素的鸽巢原理（Pigeonhole Principle），如图 3 所示。

![多数派交集不变量：为何 Phase 1 必然撞见已选定的值](assets/04-paxos-origins/fig-03.svg)

假设全集群有 $`N`$ 个 Acceptor，任意写入多数派 $`Q_2`$ 和任意探路多数派 $`Q_1`$ 的大小都满足 $`|Q_1| \ge \lfloor N/2 \rfloor + 1`$ 与 $`|Q_2| \ge \lfloor N/2 \rfloor + 1`$，于是两者的交集必然非空：

$$|Q_1 \cap Q_2| \ge |Q_1| + |Q_2| - N \ge 2\left(\left\lfloor \frac{N}{2} \right\rfloor + 1\right) - N \ge 1$$

这意味着：只要某个值 $`v_1`$ 在轮次 $`b`$ 被多数派 $`Q_2`$ 选定，那么之后任何轮次 $`n > b`$ 的 Proposer 想要闯过 Phase 1，它凑齐的多数派 $`Q_1`$ 里至少有一名证人节点（图 3 中的 A3）同属 $`Q_2`$。又因为 $`n > b`$ 且该证人是在接受 `(b, v1)` 之后才响应 `Prepare(n)`（如果它先响应了 `Prepare(n)` 并把 `maxBal` 抬到 $`n`$，它后来根本就不会接受编号更小的 $`b`$），所以这名证人在 `Promise` 回复里必然携带着编号不低于 $`b`$ 的已接受记录，绝不可能回报空值。

那第二个问题呢——为什么一定要选 `maxVBal` 最大的那个值？我们直接构造一个【示意】5 节点（A1 至 A5）反例来验证，看看「不按最大 `maxVBal` 选」会怎么当场翻车：

1. 轮次 $`n = 1`$：P1 想提议 `v1`。它发 `Accept(1, v1)`，但运气不好，只落盘到了 A1 和 A2（2/5，未凑满多数派），随即宕机。此时 `v1` 并未被选定。
2. 轮次 $`n = 2`$：P2 想提议 `v2`。它向 `{A3, A4, A5}` 发 `Prepare(2)`，三个节点都是空的，于是 P2 合法地向 `{A3, A4, A5}` 发 `Accept(2, v2)` 并全部落盘。注意：此时 `v2` 已经拿到 3/5 多数派，被正式选定了。假设 P2 在通知 Learner 之前正好断电。
3. 轮次 $`n = 3`$：P3 启动，向 `{A1, A2, A3}` 发 `Prepare(3)` 凑满 3 票。看看它收到的三份 `Promise` 回复：
   - A1 回报 `(maxVBal=1, v1)`
   - A2 回报 `(maxVBal=1, v1)`
   - A3 回报 `(maxVBal=2, v2)`

盯紧这三份回复。在 P3 的视野里，`v1` 出现了 2 次，而真正被选定的 `v2` 只出现了 1 次。如果 P3 耍小聪明按「回复里出现次数最多」选了 `v1`，或者按「最早写入」选了 `v1`，它就会把 `v1` 推进到 `{A1, A2, A3}` 凑满 3 票——当场推翻已经合法选定的 `v2`，酿成双值脑裂。

反过来，只要严格按 `maxVBal` 最大（$`2 > 1`$）选出 `v2`，结果就滴水不漏。把这套逻辑写成对提案编号 $`n`$ 的强归纳证明（即 Lamport 论文中的不变量 P2b / P2c）[[3]](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)，不过短短四行：

- 设 $`b`$ 是历史上第一个真正选定某值 $`v`$ 的提案编号（被多数派 $`Q_2`$ 接受）。我们要证明：对于一切 $`n > b`$，凡是发出的 `Accept(n, w)` 都必然满足 $`w = v`$。
- 归纳假设：在区间 $`[b, n-1]`$ 内的所有已发出提案，只要编号不小于 $`b`$，其提案值全是 $`v`$。
- 考察编号为 $`n`$ 的 Proposer 收齐的多数派 $`Q_1`$。因为 $`Q_1 \cap Q_2 \ne \emptyset`$，其中至少有一名证人已经接受了 `(b, v)`，所以 $`Q_1`$ 上报的所有非空历史记录里，最大的 `maxVBal`（记为 $`k`$）必然满足 $`b \le k \le n - 1`$。
- 由归纳假设，编号 $`k`$ 对应的提案值必然是 $`v`$。遵循 P2c 规则选出最大 `maxVBal` 的值，Proposer $`n`$ 被迫只能发出 `Accept(n, v)`。证毕。

这段四行归纳堪称分布式算法皇冠上的明珠。没有任何时钟假设，没有任何节点同步前提，只要硬盘不撒谎、多数派交集非空，哪怕网络把消息延迟三个月，系统也绝不可能吐出第二个矛盾的值。

顺便提一句 Learner 的学习拓扑。当 Acceptor 接受某个提案后，怎样通知 Learner 才最划算？如果每个 Acceptor 都把 `Accepted` 广播给所有 Learner，消息量是 $`O(|A| \times |L|)`$ 的平方级开销；为了省带宽，可以指定一名「主学习者（Distinguished Learner）」集中收齐多数派确认再转发给其余 Learner，把消息压成 $`O(|A| + |L|)`$，但会多 1 跳网络延迟且存在单点重传抖动；工业界常见的折中是选出一小组（例如 2–3 个）Distinguished Learners，或者干脆让发出 `Accept` 的 Proposer（在 Multi-Paxos 里就是稳态 Leader）兼任汇总者，收齐多数派 `Accepted` 后直接在下一轮心跳或批量通知里把「已提交水位」捎带给全集群。

---

## 三、活锁与跃迁：从双提案者互撕到 Multi-Paxos 的四处留白

Basic Paxos 把安全性修成了铜墙铁壁，但如果你直接照着上面两阶段代码部署上线，马上就会撞上两堵厚墙：一堵叫活性活锁，另一堵叫 2 RTT 性能与多值日志留白。

### 3.1 Dueling Proposers：两个急性子的礼貌互撕

设想在一个完全没有主节点的 Basic Paxos 集群里，Proposer P1 和 Proposer P2 同时收到客户端请求，而且俩人的网络延迟恰好势均力敌：

1. P1 发出 `Prepare(n=1)`，Acceptor 多数派老老实实把 `maxBal` 设为 1 并回复 `Promise(1, nil)`。
2. 就在 P1 的 `Accept(1, v1)` 还在网线里飞的这半毫秒，P2 抢先发出 `Prepare(n=2)`。Acceptor 一看 $`2 > 1`$，立刻把 `maxBal` 抬到 2 并给 P2 回了 `Promise(2, nil)`。
3. P1 的 `Accept(1, v1)` 终于到了，Acceptor 摊摊手：「不好意思，我已经承诺到 2 号了，你的 1 号作废。」
4. 吃瘪的 P1 气不过，立刻把编号加 2 变成 `n=3`，火速广播 `Prepare(n=3)`——恰好在 P2 的 `Accept(2, v2)` 落地之前把 Acceptor 的 `maxBal` 抬到了 3。
5. 于是 P2 的 `Accept(2, v2)` 也撞墙了，P2 立刻掏出 `n=4` 反插回去……

![Basic Paxos 两阶段交锋与双提案者活锁（Dueling Proposers）](assets/04-paxos-origins/fig-02.svg)

如图 2 所示，这幕经典的「双提案者决斗（Dueling Proposers）」可以在安全红线分毫未损的前提下，永无止境地循环下去：Acceptor 的 `maxBal` 从 1 飙到 100 万，CPU 和网卡跑满，却没有哪怕一条客户端提案真正落地。在本文第六节的可运行仿真里，我们会亲眼看到这种确定性交错在连续 20 轮里跑出 `0` 次成功提交，而只要引入简单的随机退避，平均 1.51 轮就能打破僵局。

打破活锁在工程上只有两条路：

- **无主局部场景走随机退避（Randomized Backoff）**：每次收到 `Nack` 或超时后，不是立刻抬号重发，而是休眠一段随机抖动时间（常配合指数退避），主动把 Phase 1 + Phase 2 的独占时间窗让给对手。
- **连续日志场景选出稳态主提案者（Distinguished Proposer / Leader）**：只要集群通过租约或心跳尽量把所有提案收敛到唯一一位主提案者手里，平时压根不会出现第二个抢号者，活锁自然烟消云散。即使偶发网络分区同时冒出两个自以为是主节点的 Proposer，安全性依然由底层 Paxos 兜底，不会脑裂，只是短暂退化为争抢直到分区恢复。

### 3.2 跃迁到 Multi-Paxos：如何把 2 RTT 压成稳态 1 RTT

真实业务几乎从来不只需要「一辈子只选一个值」；数据库、锁服务和消息队列需要的是一个源源不断追加的强一致命令日志——也就是 Fred Schneider 在 1990 年总结的复制状态机（Replicated State Machine, RSM）[[20]](https://doi.org/10.1145/98163.98167)：只要所有副本以完全相同的顺序执行完全相同的确定性命令序列，它们最终就会停在完全相同的状态。

最直白的思路，是给日志里的每一个槽位（Slot / Instance `#1, #2, #3, ...`）各跑一套独立的 Basic Paxos。但这在性能上太奢侈了：每写一条 SQL 都要先跑 1 RTT `Prepare`、再跑 1 RTT `Accept`，光是跨机房网络往返就要吃掉 2 RTT，还要白白多做一倍的 `fsync` 落盘。

Lamport 在论文后半段指出了那步决定性的性能跃迁——Multi-Paxos[[3]](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)。核心洞察非常锋利：Phase 1（Prepare）压根不携带具体的客户端提案值，它只负责确立提案者编号的权威并打探前朝遗留。既然集群里已经选出了一位相对稳定的主提案者（Leader），它完全没必要在槽位 `#101, #102, #103` 上一遍又一遍重复问 Acceptor「你承诺认我这个主了吗？」。

Multi-Paxos 把这一步彻底摊销掉了：

1. **上任时跑一次「全局 Phase 1」**：当新主（携带轮次编号 $`B`$）刚刚上位时，它发送一条覆盖从「当前已确认连续提交水位之后的所有槽位 $`[k, +\infty)`$」的合并 `Prepare(B)`。Acceptor 收到后，一次性承诺在所有未决及未来槽位上都不再接受低于 $`B`$ 的提案，并把自己在这些槽位里曾经接受过的零星历史记录一次性打包返回。
2. **稳态下直接跳进 Phase 2（1 RTT 写入）**：完成这次全局摸底和遗留清理之后，只要这位主节点不宕机、没被更高轮次 $`B' > B`$ 的竞争者篡位，每当新客户端写请求进来，主节点直接分配下一个递增槽位号 `#i`，跳过 Phase 1，直接广播 `Accept(slot=i, ballot=B, cmd)`。多数派落盘回复 `Accepted` 即告提交——写路径从 2 RTT 稳稳压到 1 RTT，与单主主从同步复制的物理理论下界完全齐平。

### 3.3 乱序填槽与日志空洞：Multi-Paxos 与 Raft 的结构分水岭

把 Multi-Paxos 和后来居上的 Raft（参见 [DIST-06｜Raft 的可理解性革命](./06-raft-design.md)）放在同一张手术台上对照，最显眼的解剖学差异就在日志槽位的独立性上[[18]](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro)[[19]](https://doi.org/10.1145/3380787.3393681)。

Raft 强制要求日志严格连续追加，每次 `AppendEntries` 必须核验 `prevLogIndex` 与 `prevLogTerm`，绝不允许跳过 `#2` 先提交 `#3`。而经典 Multi-Paxos 天生把每个槽位视为独立的共识实例：

- 主节点收到客户端并发发来的三条写请求，完全可以流水线并发地同时发起 `slot=#2`、`slot=#3`、`slot=#4` 的 `Accept` 广播；
- 哪怕网络乱序让 `#3` 先凑齐了多数派 `Accepted`、而 `#2` 的包恰好在旧主宕机前丢在半路上，从共识层的角度看，`#3` 已经合法提交了。

![从单值到多值日志：Multi-Paxos 乱序槽位空洞与新主补洞机制](assets/04-paxos-origins/fig-05.svg)

图 5 直观展示了这把双刃剑在主切换瞬间的真实样貌：

- 在上半部分（a）里，旧主 S1 挂掉时，`#1` 和 `#3` 已经提交，但 `#2` 在多数派 `{S2, S3}` 上是一片空白的空洞（Hole），`#4` 则只在 S3 上留下了未提交的半截记录 `set k=4`。此时尽管 `#3` 已经提交，状态机却绝不能跳过 `#2` 直接执行 `#3`（万一 `#2` 是修改了同一余额的前置操作，乱序执行会破坏状态机确定性），执行引擎被迫死死卡在 `#1` 后面干等。
- 在下半部分（b）里，新主 S2 带着更高轮次 `B=2` 发起全局 `Prepare(B=2)`，一趟就把 S2 与 S3 上的所有未决槽位摸了个底朝天：对于 `#4`，因为 S3 回报了旧值 `set k=4`，S2 严格遵守 P2c 继承它并用 `B=2` 重新推送提交；对于在多数派里一片空白的 `#2`，S2 既不能凭空把后面的 `#3` 往前挪（`#3` 的槽位号已定），也不能留着洞不管，唯一的解法就是显式向 `#2` 写入一条无副作用的 `no-op` 空指令，走一轮 Phase 2 把空洞永久封死。`#2` 落定那一刻，`#2(no-op) → #3 → #4` 立刻像决堤的闸门一样按序回放给状态机。

这正是工程师在读 Multi-Paxos 论文时最容易漏掉的隐形成本：允许乱序提交固然能榨出更高的流水线并发度、降低单槽网络抖动带来的队头阻塞，但也逼着实现方必须维护两套独立水位——共识层的「乱序已选定集合（Chosen Set）」与状态机层的「连续已执行水位（Applied Watermark）」，还要为新主扫洞、补 `no-op`、以及慢节点异步拉取缺失空洞（Catch-Up）编写大量边角逻辑。Robbert Van Renesse 与 Deniz Altinbuken 在 2015 年特意发表长篇综述《Paxos Made Moderately Complex》[[17]](https://doi.org/10.1145/2673577)，洋洋洒洒近四十页伪代码，就是为了把 Lamport 一笔带过的多槽窗口、垃圾回收、并发补洞和主切逻辑第一次完整地摊开在阳光下。

### 3.4 Lamport 留给工业界的四道「课后习题」

除了空洞治理之外，《Paxos Made Simple》还有四处关键工程空白，几乎每一家把 Multi-Paxos 搬进生产系统的团队都在这四道题上交过昂贵的学费：

1. **日志压缩与快照（Log Compaction & Snapshot）**：共识日志不可能无限膨胀，必须定期把已连续执行到水位 $`k`$ 的状态机转储为快照（Snapshot / Checkpoint），然后截断释放 $`\le k`$ 的旧日志。一旦某台长期宕机的节点恢复归队，它缺失的日志区间早已被截断，系统就必须提供一套独立的快照传输与状态机重装通道，而不能只靠重放 Paxos 实例来追赶。
2. **在线成员变更（Dynamic Reconfiguration）**：机器会报废、机房会迁移，如何在不停服的前提下把集群从 `{S1, S2, S3}` 换成 `{S1, S2, S4}`？Lamport 在论文末尾提出了一个巧妙但颇为抽象的窗口参数 $`\alpha`$：规定在槽位 $`i`$ 提交的成员配置命令，并不立刻生效，而是推迟到槽位 $`i + \alpha`$ 才开始启用，以此允许同时有最多 $`\alpha`$ 条命令在管道里并发飞行[[3]](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)。可一旦落进生产代码，如果集群此刻业务流量冷清，发完配置变更后迟迟凑不够 $`\alpha`$ 条新业务写入，还得人工往管道里灌 $`\alpha`$ 条 `no-op` 去「推」配置生效；更棘手的是，新旧配置交接期若控制不好并发边界，极易触发双配置脑裂。Lamport、Malkhi 与 Zhou 后来不得不在 2010 年专门另写论文《Reconfiguring a State Machine》系统梳理 Stop-Sign、延迟激活与外部控制面三条路线[[11]](https://doi.org/10.1145/1753171.1753191)。
3. **主节点租约与线性一致读（Leader Lease & Linearizable Reads）**：如果只靠纯 Paxos，连一次只读查询（`Get(x)`）都得包装成一条只读日志跑一轮 Phase 2 凑齐多数派，才能确保自己不是被网线隔离的旧主。这在读多写少的系统里代价惊人。要让主节点在本地 0 RTT 直接吐出强一致读结果，就必须给主节点引入基于有界时钟的「主租约（Master Lease）」，保证在旧主租约过期前，其他节点绝不会投票选出新主。
4. **磁盘损坏与「失忆节点」防线（Disk Corruption & Amnesia）**：Basic Paxos 的安全证明默认硬盘永不丢失已经 `fsync` 的三元组。可现实机房里，RAID 卡缓存掉电、坏扇区静默损坏、运维误删数据目录重装空盘，每隔几个月就会真实上演。如果一台丢光本地磁盘状态的旧成员带着原节点 ID 直接重启入群，它在内存和硬盘里都以为 `maxBal = 0`，就会瞬间违背断电前许下的 Promise。生产系统必须专门为这种「失忆重启」设计识别与隔离机制。

---

## 四、同一篇论文，六套工业实现差异：从 Chubby 到 OceanBase 与 Cassandra LWT

正是因为 Lamport 把上述四道大题留作了开放习题，当六支顶尖工程团队带着各自截然不同的业务指标走进同一间考场时，交出来的答卷几乎像六个不同的物种。

| 工业实现 | 协议形态与稳态写 RTT | 主节点与线性读策略 | 空洞 / 截断 / 成员变更方案 | 核心业务定位与工程取舍 |
|---|---|---|---|---|
| **Google Chubby** (PODC 2007) | 经典 Multi-Paxos；稳态单主直走 Phase 2，写 1 RTT | Master Lease 租约护主，租约内本地 0 RTT 强一致读 | 周期快照截断 + Epoch 编号管成员变更 + 失忆节点强制观察期防坏盘 | 分布式锁与元数据协调服务；低 QPS 极致可靠，首次公开论文到代码的工程鸿沟 |
| **Google Spanner** (OSDI 2012) | 万级 Tablet 独立 Paxos Groups；流水线并发写日志，1 RTT | 长生命周期 Leader 租约（默认 10s）+ TrueTime 硬件时钟保不相交与快照读 | 日志落 Colossus 分布式文件系统；支持分片动态分裂合并与自动补洞 | 全球跨洲强一致关系数据库；用原子钟/GPS 硬件成本换取外部一致与低延迟本地读 |
| **OceanBase PALF** (PVLDB 2022) | 独立 PALF Multi-Paxos 日志引擎；单流顺序落盘、乱序接收、按序回调，1 RTT | Leader Lease + 强弱读分离；支持只读副本与日志型副本降本 | 支持动态降级（应对多数派极端失联）、平滑切主与在线无损成员变更 | 金融级高并发分布式关系数据库；面向三地五中心容灾与百万级分区调度 |
| **WeChat PhxPaxos** (Tencent 开源) | 弱单主多组（Multi-Group）Paxos；支持并发填槽批处理 | 可选 Master 租约插件；无 Master 时自动回退两阶段竞争 | CheckPoint 快照 + 独立异步 CatchUp 线程专门填补乱序空洞 | 嵌入式 C++ 共识库；服务微信核心后台 KV 与队列，追求弱中心化与高吞吐 |
| **Apache Cassandra LWT** (v1 & CEP-14 v2) | 每行独立运行 Basic Paxos（无全局日志）；v1 需 4 RTT，CEP-14 v2 压至 2 RTT | 无全局 Leader；`SERIAL` 强一致读需走一轮 Paxos 决议（v2 为 1 RTT） | 无持续日志流；靠周期清理 Paxos 状态表 + 反熵 Repair 修复遗留状态 | AP 无主宽列库上的按需单行 CAS 补丁；低冲突好用，高冲突热键易陷活锁抖动 |
| **Microsoft Vertical Paxos** (PODC 2009) | 稳态 1 RTT 主备同步复制；数据面与配置面彻底解耦 | 外部高可用 Configuration Master 授权单主与新世代配置 | 配置变更彻底移出数据面日志，支持单副本宕机秒级重构且不靠多数派硬扛 | 云存储与搜索引擎（Bing 等）主备复制底座；后来云原生共享日志与存算分离的先声 |

![六大工业 Paxos 实现源码级分叉：从 Chubby 到 OceanBase 与 Cassandra LWT](assets/04-paxos-origins/fig-06.svg)

下面我们按演进与分叉脉络，逐一拆解这六套系统在源码与架构层面到底动了哪些手术。

### 4.1 Google Chubby（*Paxos Made Live*）：工业界第一份坦白书

在 2006 年 Mike Burrows 发表 Chubby 锁服务架构论文[[7]](https://www.usenix.org/conference/osdi-06/chubby-lock-service-loosely-coupled-distributed-systems)的次年，负责具体编写 Chubby 底层容错数据库的 Tushar Chandra、Robert Griesemer 与 Joshua Redstone 在 ACM PODC 2007 上发表了那篇让无数分布式工程师产生强烈共鸣的传奇论文——《Paxos Made Live: An Engineering Perspective》[[8]](https://doi.org/10.1145/1281100.1281103)。

文章一上来就毫不留情地戳破了学术界的幻想：「从 Paxos 算法的纸面描述到一套经得起真实机房考验的系统之间，存在巨大的鸿沟；最终跑在线上的代码建立在已被验证的协议之上，但为了填平所有工程缺口，它已经长成了另一套未经原论文完整证明的系统。」为了把 Chubby 的 Multi-Paxos 跑稳，团队一口气焊上了四道硬核补丁：

- **Master Lease 撑起本地 0 RTT 强一致读**：Chubby 绝大多数流量都是读锁状态与元数据（如 GFS 和 Bigtable 的根表定位）。如果每次读都要走一遍 Paxos 多数派，吞吐会当场腰斩。Chubby 为主节点引入了租约机制：Acceptor 在响应主节点心跳时顺带续签租约，承诺在租约窗口内绝不响应其他竞选者的 `Prepare`。只要主节点本地单调时钟确认租约尚未过期，就直接从本地复制数据库回答读请求，彻底跳过网络往返。
- **用 Epoch 编号管住成员变更，放弃晦涩的延迟窗口**：Chubby 没有在业务流里硬套复杂的延迟配置窗口，而是把所有成员变更指令当成普通数据库事务写入 Paxos 日志，并在每个提案里强制打上单调递增的「配置纪元号（Epoch Number）」。任何旧纪元飘过来的过期消息一露头就被拦截。
- **用独立「观察者隔离期」解决磁盘损坏与失忆**：Chubby 团队在生产机房里真的遇到了磁盘静默损坏导致 Acceptor 丢失已落盘承诺的极端情况。他们的防线非常巧妙：首先对本地日志和数据库加校验和，一旦检测到坏块立刻视作彻底失忆；其次，失忆重启的节点绝不允许直接恢复投票权，必须先作为「非投票观察者」加入集群，静静追平日志并熬过一次完整的成员变更周期（确保它此前可能参与过的所有旧共识实例都已经彻底定型并被快照截断），才被重新放回投票队列[[8]](https://doi.org/10.1145/1281100.1281103)。
- **专门为共识编写并发故障注入测试机**：Chubby 团队发现传统单元测试根本抓不出 Paxos 的深层状态机 Bug，于是专门写了一套模拟网络环境，用确定的随机种子疯狂注入丢包、乱序、进程挂起与重启——这套思想直接孕育了后来 FoundationDB 与 TigerBeetle 的确定性仿真测试（详见 DIST-18）。

### 4.2 Google Spanner：万级 Paxos Groups 与 TrueTime 租约不相交

Chubby 虽然稳如磐石，但单个 Chubby 单元（Cell）本质上还是一个 5 节点的单 Paxos 组，写吞吐被死死按在单台主机的磁盘和网卡上限之内。五年后，当 Google 在 OSDI 2012 发布全球分布式数据库 Spanner 时[[9]](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett)，它把 Multi-Paxos 从「单个协调器」彻底规模化成了「数据面万级分片集群」。

Spanner 的核心切分单位叫 Directory / Tablet，每一个 Tablet 背后都运行着一个独立的 Multi-Paxos 状态机（即 Paxos Group），数据日志统一持久化在底层的分布式文件系统 Colossus 上。一台 Spanner 服务器（Spanserver）同时承载成百上千个 Paxos Group，某个分片在北美机房当主、另一个分片在欧洲机房当主，彻底打破了单主吞吐天花板。

Spanner 对 Multi-Paxos 最精彩的改造在于把长生命周期 Leader 租约与物理时钟 TrueTime 深度绑定：

- 传统 Multi-Paxos 切换主节点时，通常只靠多数派交集防脑裂，但如果要做零 RTT 本地快照读，就必须确保旧主与新主的租约在真实物理时间轴上严格不相交（Disjointness Invariant）。
- Spanner 给每个 Paxos Group 配置了默认长达 10 秒的 Leader 租约。当选主或续约时，节点调用配备了 GPS 接收器与原子钟的 TrueTime API 获取当前绝对时间区间 $`[earliest, latest]`$（当时误差上界 $`\varepsilon`$ 通常在 1–7 毫秒以内），把租约截止时间定为 $`t_{\text{end}} = \text{TT.now().latest} + 10\text{s}`$；如果原主主动退位或超时失联，新主必须等到 $`\text{TT.after}(t_{\text{end\_old}})`$ 为真后才能正式接管新租约。
- 凭着这条由物理硬件背书的「租约不相交铁律」，Spanner 的 Paxos Leader 可以给每笔事务分配严格单调的全局提交时间戳，并在不惊动多数派的前提下，直接由主节点甚至追平安全时间水位（`t_safe`）的任意只读副本本地回答无锁历史一致性读，同时把跨分片的 2PC 协调者状态持久化进 Paxos Group，一举消除了传统 2PC 协调者单点阻塞的宿命（参见 DIST-02 与 DIST-13）。

### 4.3 OceanBase PALF：金融级关系数据库的异构副本与动态降级

把目光转向关系数据库高并发事务处理（OLTP）与金融级同城/异地多活场景，OceanBase 在 PVLDB 2022 论文《OceanBase: A 707 Million tpmC Distributed Relational Database System》[[12]](https://doi.org/10.14778/3554821.3554830)及其开源代码库[[13]](https://github.com/oceanbase/oceanbase)中，交出了一份极具中国特色的 Multi-Paxos 工业演进答卷。

早期 OceanBase 和 Spanner 一样，为每个表分区建一个独立 Paxos 组，但随着集群里分区数量飙升到几十万乃至百万级，海量独立日志流带来的随机小 I/O 和心跳风暴成了性能瓶颈。在 OceanBase 4.0 架构里，团队把共识层彻底下沉抽象为一个独立的日志服务内核 PALF（Paxos-based Append-Only Log File），将同一节点上大量分区的事务日志合并进少数几个日志流（Log Stream）里顺序追加写盘，同时在共识协议内部做了三项关键工程创新：

- **乱序接收、按序回调的并发流水线**：PALF 忠实保留了 Multi-Paxos 的并发红利——主节点对不同事务并发分配递增的日志编号（LSN）并流水线发送 `Accept`，从节点允许按网络到达顺序异步并发落盘（利用 NVMe SSD 的高队列深度压榨写带宽），但只向上层事务引擎按严格连续的 LSN 顺序触发提交回调，既不牺牲并发吞吐，又保住了数据库事务日志的严格偏序。
- **三类异构副本精准控成本**：传统 3 副本或 5 副本 Multi-Paxos 要求每台投票节点都保存全量数据（内存 MemTable + 磁盘 SSTable），在三地五中心金融容灾里硬件账单惊人。OceanBase 在 Paxos 成员集里拆出了全功能副本（Full Replica，存数据+日志+投票）、只读副本（Read-Only Replica，不参与投票）以及日志型副本（Log-Only / Arbitration Replica，只存 Paxos 日志与参与投票，完全不建内存索引和全量数据表），用极低硬件成本就能凑齐跨城仲裁多数派，实现零数据丢失（RPO = 0）的机房级容灾。
- **动态降级（Dynamic Degradation）破除「极端多数派失联」僵局**：标准 Paxos 的数学下界是多数派（如 3 副本挂 2 台或 2 副本挂 1 台时必须停写保安全）。OceanBase 在配备轻量化独立仲裁服务（Arbitration Service）的部署形态里，当检测到某副本彻底失联且仲裁节点确认其不可能双主时，允许在线把剩余存活副本动态降级成单副本成员集继续承接写入，在故障副本恢复并追平日志后再自动升回高可用多副本，极大拉升了中小规模两副本/三副本集群在极端网络割裂下的业务连续性[[12]](https://doi.org/10.14778/3554821.3554830)。

### 4.4 微信 PhxPaxos：放弃「绝对强单主」的嵌入式 C++ 多组哲学

与 Chubby、Spanner 和 OceanBase 普遍强调「强主节点序列化」不同，微信团队开源的 C++ 共识库 PhxPaxos[[14]](https://github.com/Tencent/phxpaxos) 走出了一条更具弹性、偏「弱中心化」的路线。

微信后台有大量高并发键值存储、账号元数据与消息队列，对单点切换抖动极度敏感。如果严格按强单主模式运行，一旦主节点发生几百毫秒的网卡抖动或主备切换，所有挂在它上面的写请求都要经历超时、重选主、路由刷新一整套停顿。PhxPaxos 在设计上直接把「无强主并行」作为底层原语：

- **任何节点天生都能直接发起提案**：PhxPaxos 底层忠实保留了 Basic Paxos 与 Multi-Paxos 的无缝切换机制。业务层不必非得把流量转发给固定 Leader——当某个节点发起写入时，如果它恰好持有该槽位的连续预承诺（类似于轻量级 Master 租约插件），就直接走 1 RTT Phase 2 极速提交；如果遇到并发冲突或主失联，协议原地自动降级走两阶段 Prepare/Accept 竞争，甚至利用「批量打包（Batch Propose）」把并发请求合并成一个 Paxos 实例提交，既消化了冲突，又拉高了单次落盘的吞吐。
- **多组并发（Multi-Group）与独立异步补洞引擎**：PhxPaxos 允许在单进程内按 Key 哈希切分出数十个独立的 Paxos Group 并行运转，互不争锁；针对 Multi-Paxos 不可避免的日志空洞问题，PhxPaxos 把「实时共识线程」与「事后补洞线程（CatchUp / Learn）」彻底解耦，节点发现本地某槽位落后或出现跳号空洞时，由后台异步线程向其他副本拉取缺失日志或直接拉取 CheckPoint 状态机快照，绝不阻塞前台共识热路径。

### 4.5 Apache Cassandra LWT：唯一把纯 Basic Paxos 跑在数据热路径上的异类

前面四家本质上都是 Multi-Paxos 的各色变体，而 Apache Cassandra 则干了一件让分布式教科书作者都拍案叫绝的事：它是工业界唯一大规模把「单值 Basic Paxos」（几乎没有全局多值日志）直接塞进在线数据热路径的明星系统[[15]](https://github.com/apache/cassandra)。

原因很现实。Cassandra 的底层架构脱胎于 Amazon Dynamo（参见 DIST-10），天生是一座彻底去中心化的 AP 无主集群——所有节点地位完全平等，没有主节点、没有中心协调器，随便连上哪台机器都能直接读写任意分片，靠可调法定人数（`R + W > N`）和最终一致反熵修复换取极致的写可用性与线性水平扩展。

可业务总有拧不过来的强一致需求，比如用户注册时必须保证「邮箱全局唯一」（`INSERT INTO users ... IF NOT EXISTS`），或者分布式状态流转需要原子条件更新（`UPDATE ... IF status = 'PENDING'`）。如果为了这 1% 的条件更新把整套 Cassandra 改成单主 Multi-Paxos 或 Raft，就会彻底毁掉它引以为傲的无主高可用基因。

于是 Cassandra 2.0 剑走偏锋，推出了轻量级事务（Lightweight Transactions, LWT）：既然平时不需要全局全序日志，那就只在用户显式写下 `IF` 条件的那一瞬间，针对这「单独一行主键」，临时拉起一轮完整的 Basic Paxos 决议。

这份无主自由的代价写在每一毫秒的延迟账单里：

- **早期 Paxos v1 惊人的 4 RTT 写代价**：在 Cassandra 早期的 LWT 实现中，一次条件写入竟然需要整整 4 次全副本组网络往返：
  1. **Prepare / Promise（1 RTT）**：协调者生成 TimeUUID 作为提案编号，询问多数派并先顺手把上次未提交完的残留提案推完；
  2. **Read & Evaluate（1 RTT）**：读取该行当前最新数据，判断业务写的 `IF` 条件到底成不成立；
  3. **Propose / Accept（1 RTT）**：条件成立后，把新行数据作为提案值走 Basic Paxos Phase 2 写入多数派的 `system.paxos` 状态表；
  4. **Commit / Apply（1 RTT）**：多数派确认后，再把数据正式写入业务表并广播清理 Paxos 临时状态。
- **热键活锁与 CEP-14（Paxos v2）的绝地优化**：因为完全没有 Leader 居中调度，只要十几个客户端同时对同一行主键跑 LWT，立刻就会重现本文第三节的 Dueling Proposers 噩梦，大把请求在 Prepare 和 Propose 之间互相踩踏、反复退避重试，P99 延迟轻轻松松飙到秒级。为了把这套无主单键 Paxos 救出泥潭，Cassandra 社区在 CEP-14: Paxos Improvements（随 Cassandra 4.1 正式落地）中进行了大刀阔斧的重构[[16]](https://cwiki.apache.org/confluence/display/CASSANDRA/CEP-14%3A+Paxos+Improvements)：一方面把 Read 阶段合并进 Prepare 响应里、并把最终 Commit 改为异步落盘捎带（让后续读顺手完成提交可见性），直接将无冲突条件写从 4 RTT 腰斩到 2 RTT、将 `SERIAL` 强一致读从 2 RTT 压回 1 RTT；另一方面引入了更精细的带抖动退避策略，专门遏制高并发热键下的双提案者互撕。即便如此，官方架构文档至今仍反复告诫用户：LWT 只适合低冲突单键约束，切忌拿它替代全功能分布式事务。

### 4.6 Microsoft Vertical Paxos：把成员变更踢出数据面的降维打击

看完了五家各自苦战成员变更与空洞补齐的系统，最后一家代表直接掀了桌子——2009 年，Leslie Lamport 亲自联手微软研究院的 Dahlia Malkhi 与 Lidong Zhou，在 ACM PODC 上发表了《Vertical Paxos and Primary-Backup Replication》[[10]](https://doi.org/10.1145/1582716.1582783)，把微软在云存储与 Bing 搜索引擎背后打磨出的主备复制架构提炼成了一套全新范式。

Vertical Paxos 的核心发问振聋发聩：传统 Multi-Paxos 之所以把成员变更做得如此痛苦，是因为它死磕「系统自己管自己的配置」（水平重配置），非要把换机器的元数据塞进同一条数据日志流里；可在一个大规模数据中心里，本来就已经存在一个高可用、低吞吐的外部元数据集群（比如 Chubby、ZooKeeper 或专门的配置主控 Configuration Master），为什么不把「谁是当前合法成员集合、谁是当前世代主节点」这个低频决策彻底外包给它？

把配置控制面从数据面剥离出去之后，整个协议瞬间豁然开朗：

- **两套法定人数彻底解耦**：数据面写盘只关心当前配置世代 $`c`$ 里的写入法定人数（甚至可以是极简的 2 副本全写主备模式，挂了 1 台立刻切配置，不必非要凑 3 副本奇数多数派）；只有当某台机器宕机需要换新成员时，才由外部 Configuration Master 签发新世代编号 $`c + 1`$，强迫新主先向旧世代 $`c`$ 的读取法定人数跑一轮 Phase 1 同步未决状态，确认交接完毕后再由 Configuration Master 正式激活世代 $`c + 1`$。
- **数据面恢复极致简约**：稳态下数据面就是纯正的 1 RTT 主备复制，无需在数据热路径里操心配置窗口 $`\alpha`$ 或双重多数派；更深远的是，这种「控制面小 Paxos 管配置 + 数据面按世代切流」的垂直解耦思想，直接开启了十几年后云原生数据库（如 Apache BookKeeper、AWS Aurora、Socrates、LogDevice）存算分离共享日志架构的大门（详见 DIST-08）。

---

## 五、选型与取舍：Multi-Paxos、Raft 与单键 LWT 的工程决策边界

从 1989 年的希腊小岛一路走到 2020 年代的云原生存储，工程师在选型评审会上最常吵翻天的辩题，莫过于「今天新做一个强一致系统，到底该选 Multi-Paxos 还是 Raft，以及什么时候才该碰单键 Basic Paxos（LWT）」。

在拍板之前，先用 2020 年 Heidi Howard 与 Richard Mortier 在 PaPoC 会议上的名作《Paxos vs Raft: Have we reached consensus on distributed consensus?》[[19]](https://doi.org/10.1145/3380787.3393681)帮大家拆掉两个流传最广的认知误区：

- **误区一：「Multi-Paxos 在数学上比 Raft 更快。」** 并不成立。在标准的 3 节点或 5 节点单主稳态写入路径上，Multi-Paxos 的 `Accept/Accepted` 与 Raft 的 `AppendEntries` 都是 1 RTT + 多数派落盘，两者碰到的都是同一条光速与磁盘物理下界。Multi-Paxos 唯一能拉开性能差距的牌，是乱序并发填槽（以及结合 Flexible Quorum 缩小写多数派，见 DIST-08），但这需要你的业务层真的能消化乱序提交，且愿意为此承担更复杂的空洞修复代码。
- **误区二：「Raft 已经彻底淘汰了 Paxos。」** 同样以偏概全。Raft 通过强单主与日志完备性选主限制，把状态空间砍小了一个数量级，成了 90% 通用基础设施的首选（见 [DIST-06](./06-raft-design.md) 与 [DIST-07](./07-raft-in-industry.md)）；但在需要脱离全局单主做局部 CAS（Cassandra LWT）、需要多核并发乱序写日志（OceanBase PALF / PhxPaxos）、或者需要外部控制面垂直切配置与非对称多数派（Vertical Paxos / Flexible Paxos）的深水区里，Paxos 家族依然握着 Raft 刻意放弃的自由度。

![共识协议工程选型决策树：Multi-Paxos、Raft 与单键 LWT 如何抉择](assets/04-paxos-origins/fig-07.svg)

沿着图 7 的三步决策树，我们可以把三种路线的工程边界浓缩为下表：

| 选型路线 | 稳态写延迟 | 核心结构红利 | 隐藏工程代价 / 失效边界 | 适用场景与代表底座 |
|---|---|---|---|---|
| **开源 Raft 生态**（etcd/raft、raft-rs、braft） | 1 RTT（单主串行） | 强单主 + 连续日志，无空洞治理负担；状态空间极简、排障与招人成本最低 | 日志严格保序，单槽慢盘易引发队头阻塞；选主必须依赖最新日志约束 | 90% 新建控制面、配置中心、元数据存储与通用分布式 KV |
| **工业 Multi-Paxos**（OceanBase、PhxPaxos、自研） | 1 RTT（可乱序并发） | 支持槽位乱序提交压榨 SSD 并发；易扩展弱单主多组、异构仲裁副本与非对称多数派 | 需自建空洞补齐、双水位状态机、快照与成员变更全套工程骨架；Bug 极难排查 | 拥有专职存储内核团队的超大规模金融数据库、高并发核心基础底座 |
| **单键 Basic Paxos / LWT**（Cassandra Paxos v2） | 2–4 RTT（无全局主） | 零全局 Leader 运维负担，直接长在 AP 无主库之上提供按需单行线性 CAS | 写放大极高（2–4 RTT）；**热键并发冲突率超过 5%–10% 即触发活锁尾延迟雪崩** | AP 底座里极低频的唯一性约束（注册防重、低频分布式锁、幂等单据初始化） |
| **Vertical / 控制面解耦路线**（Vertical Paxos） | 1 RTT（数据面极简主备） | 成员变更剥离出数据日志，支持偶数主备极速重构与存算分离弹性扩缩 | 必须额外维护一套极高可用的外部 Configuration Master（不能出现循环依赖） | 大规模云存储块服务、搜索引擎索引复制与云原生共享日志层 |

落到一线架构评审时，有三条直截了当的拍板纪律：

1. **没有专职内核团队，别从零手写 Multi-Paxos**。Chubby 团队用亲身教训证明，写完 Basic Paxos 只需要一下午，但把空洞、快照、成员变更、失忆坏盘和主租约全部磨到线上零丢数，往往需要一支资深团队打磨两年以上。绝大多数业务团队直接复用成熟的 Raft 开源状态机库，省下来的工程精力远比理论上那点乱序自由度值钱。
2. **绝不拿单键 LWT 去扛热点扣减**。如果你在 Cassandra 或自研无主存储上用 Basic Paxos 做电商秒杀库存扣减或全局自增发号器，高并发下 Dueling Proposers 会把集群活活拖死。高冲突热点键天然需要一位单主（或分区单主）在内存里把请求排成队，把网络层的激烈竞争化解成单机锁竞争。
3. **如果业务卡在「跨洲多活写延迟」或「写吞吐吃不满万兆网卡」**，单纯在标准 Multi-Paxos 和标准 Raft 之间横跳毫无意义——两者在单主 1 RTT 的物理定律面前众生平等。此时应该跳出单主框架，向下一步的进化分支寻找答案：要么走向多主/无主冲突图协议（EPaxos，见 DIST-05），要么走向读写不对称法定人数与共享日志解耦（Flexible Paxos，见 DIST-08）。

---

## 六、可运行仿真：复现 Dueling Proposers 活锁与随机退避收敛

纸上画十张时序图，不如让代码把「零提交活锁」和「随机退避破局」的量化反差直接打印在终端上。本仓库自带零第三方依赖的纯 Python 标准库仿真器 `tools/sim.py`，直接执行以下命令即可复现本章的核心实验：

```bash
python3 tools/sim.py paxos
```

在默认随机种子（`--seed 42`）下，终端会输出如下完全可复现的 JSON 结果：

```json
{
  "dueling_livelock_rounds": 20,
  "dueling_accepted_count": 0,
  "backoff_trials": 200,
  "backoff_avg_rounds": 1.51,
  "backoff_p95_rounds": 3
}
```

拆开 `tools/sim.py` 里 `sim_paxos` 的逻辑，这五个数字精准印证了 Basic Paxos 活性边界的两面性：

1. **第一组实验——确定性对称交错（`dueling_livelock_rounds = 20`, `dueling_accepted_count = 0`）**：
   - 仿真让 P1 持有严格递增的奇数提案号（`1, 3, 5, ...`），P2 持有偶数提案号（`2, 4, 6, ...`）。在每一轮里，P1 刚发完 `Prepare(n_p1)` 把 Acceptor 的 `promised` 抬到 `n_p1`，P2 就抢先用 `Prepare(n_p2)` 把 `promised` 覆盖成 `n_p2`；紧接着 P1 的 `Accept(n_p1)` 抵达，因为 `n_p1 < promised` 惨遭拒收。
   - 吃瘪的 P1 立刻把编号加 2 发起新一轮 `Prepare`，又精准赶在 P2 的 `Accept(n_p2)` 之前把 `promised` 再次抬高，导致 P2 同样拒收。
   - 如此循环 `20` 轮（实际上就算循环两百万轮也一样），Acceptor 忙着一路刷高 `promised`，最终真正落地的提案数 `dueling_accepted_count` 稳稳停在刺眼的 `0`。

2. **第二组实验——随机退避打破对称性（`backoff_trials = 200`, `backoff_avg_rounds = 1.51`, `backoff_p95_rounds = 3`）**：
   - 接下来我们给两个 Proposer 加上最朴素的随机退避：每一轮开始时，P1 和 P2 各自独立地在 $`[0, 10]\text{ ms}`$ 的退避窗口内均匀抽取自己的起跑时刻 $`t_1, t_2 \sim \text{Uniform}(0, 10)`$。
   - 假设一名 Proposer 连续跑完 Phase 1 + Phase 2 不被打断需要 $`w = 2.0\text{ ms}`$ 的独占时间窗。只要两个起跑点相距至少 2.0 ms（即 $`|t_1 - t_2| \ge 2.0`$），先起跑的那一方就能在对手发出 `Prepare` 之前顺利完成 `Accept` 并选定值；如果 $`|t_1 - t_2| < 2.0`$，两者再次在半路撞车，进入下一轮重新抽签。
   - 在 200 次独立试验里，算法平均只需 `1.51` 轮就达成共识，95% 的试验在 `3` 轮以内彻底收口。

我们可以用几何概率手算一遍理论值，来给仿真结果做一次独立验算。在边长 $`L = 10`$ 的二维正方形样本空间 $`[0, 10] \times [0, 10]`$ 中，满足不冲突条件 $`|t_1 - t_2| \ge w`$ 的区域恰好是左上角与右下角两个直角边长为 $`L - w = 8`$ 的等腰直角三角形，总面积为 $`(L - w)^2`$。因此单轮直接胜出的精确概率为：

$$p = \frac{(L - w)^2}{L^2} = \left(1 - \frac{w}{L}\right)^2 = \left(1 - \frac{2.0}{10}\right)^2 = 0.8^2 = 0.64$$

由于各轮相互独立，收敛轮数 $`R`$ 严格服从参数为 $`p = 0.64`$ 的几何分布，其理论期望与 95% 分位数分别为：

$$E[R] = \frac{1}{p} = \frac{1}{0.64} = 1.5625, \qquad R_{0.95} = \left\lceil \frac{\ln(1 - 0.95)}{\ln(1 - 0.64)} \right\rceil = \left\lceil \frac{\ln 0.05}{\ln 0.36} \right\rceil = \lceil 2.93 \rceil = 3$$

理论期望 `1.5625` 与仿真跑出的 `1.51` 误差仅 3.4%，理论 P95 分位 `3` 与仿真的 `3` 严丝合缝。

更重要的是，这个简短的公式 $`p = (1 - w/L)^2`$ 直接点破了无主 Basic Paxos 在生产里调参的命门：

- 如果跨机房部署让完成两阶段所需的独占窗口 $`w`$ 从 2 ms 暴涨到 6 ms，而退避区间 $`L`$ 还停留在 10 ms，单轮胜率就会断崖式跌落到 $`(1 - 0.6)^2 = 0.16`$，平均收敛轮数暴涨至 6.25 轮，P95 飙到 18 轮；
- 而一旦并发争抢同一把锁的客户端从 2 个涨到 $`m`$ 个，随机退避窗口就必须按 $`m \cdot w`$ 的量级指数级拉宽，导致单次请求的尾延迟急剧恶化——这就是为什么所有追求稳定低延迟的复制日志系统，在演进的尽头几乎无一例外都走向了 Multi-Paxos 的稳态主节点，或是走向了下一篇即将登场的两条平行路线：把选主与视图变更做得更直白的 Viewstamped Replication / ZAB，以及彻底试图摆脱单主瓶颈的 Fast Paxos 与 EPaxos。

---

## 参考文献

[1] Leslie Lamport, The Part-Time Parliament, ACM Transactions on Computer Systems (TOCS), 16(2):133–169, May 1998 [https://doi.org/10.1145/279227.279229](https://doi.org/10.1145/279227.279229)

[2] Leslie Lamport, My Writings: Commentary on The Part-Time Parliament [https://lamport.azurewebsites.net/pubs/pubs.html#lamport-paxos](https://lamport.azurewebsites.net/pubs/pubs.html#lamport-paxos)

[3] Leslie Lamport, Paxos Made Simple, ACM SIGACT News, 32(4):51–58, December 2001 [https://lamport.azurewebsites.net/pubs/paxos-simple.pdf](https://lamport.azurewebsites.net/pubs/paxos-simple.pdf)

[4] Butler W. Lampson, How to Build a Highly Available System Using Consensus, Distributed Algorithms (WDAG 1996), LNCS 1151, pp. 1–17 [https://doi.org/10.1007/3-540-61769-8_1](https://doi.org/10.1007/3-540-61769-8_1)

[5] Roberto De Prisco, Butler Lampson, Nancy Lynch, Revisiting the Paxos Algorithm, Distributed Algorithms (WDAG 1997), LNCS 1320, pp. 111–125 [https://doi.org/10.1007/BFb0030676](https://doi.org/10.1007/BFb0030676)

[6] Michael J. Fischer, Nancy A. Lynch, Michael S. Paterson, Impossibility of Distributed Consensus with One Faulty Process, Journal of the ACM, 32(2):374–382, April 1985 [https://doi.org/10.1145/3149.214121](https://doi.org/10.1145/3149.214121)

[7] Mike Burrows, The Chubby Lock Service for Loosely-Coupled Distributed Systems, USENIX OSDI 2006 [https://www.usenix.org/conference/osdi-06/chubby-lock-service-loosely-coupled-distributed-systems](https://www.usenix.org/conference/osdi-06/chubby-lock-service-loosely-coupled-distributed-systems)

[8] Tushar D. Chandra, Robert Griesemer, Joshua Redstone, Paxos Made Live: An Engineering Perspective, ACM PODC 2007 [https://doi.org/10.1145/1281100.1281103](https://doi.org/10.1145/1281100.1281103)

[9] James C. Corbett et al., Spanner: Google's Globally-Distributed Database, USENIX OSDI 2012 [https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett)

[10] Leslie Lamport, Dahlia Malkhi, Lidong Zhou, Vertical Paxos and Primary-Backup Replication, ACM PODC 2009 [https://doi.org/10.1145/1582716.1582783](https://doi.org/10.1145/1582716.1582783)

[11] Leslie Lamport, Dahlia Malkhi, Lidong Zhou, Reconfiguring a State Machine, ACM SIGACT News, 41(1):63–73, March 2010 [https://doi.org/10.1145/1753171.1753191](https://doi.org/10.1145/1753171.1753191)

[12] Zhenkun Yang et al., OceanBase: A 707 Million tpmC Distributed Relational Database System, PVLDB, 15(12):3385–3397, 2022 [https://doi.org/10.14778/3554821.3554830](https://doi.org/10.14778/3554821.3554830)

[13] OceanBase Official Repository (PALF Multi-Paxos Log Engine) [https://github.com/oceanbase/oceanbase](https://github.com/oceanbase/oceanbase)

[14] Tencent WeChat Team, PhxPaxos: Open-Source Production-Grade C++ Paxos Library [https://github.com/Tencent/phxpaxos](https://github.com/Tencent/phxpaxos)

[15] Apache Cassandra Official Repository (Lightweight Transactions / Paxos Implementation) [https://github.com/apache/cassandra](https://github.com/apache/cassandra)

[16] Apache Cassandra Wiki, CEP-14: Paxos Improvements (Paxos v2) [https://cwiki.apache.org/confluence/display/CASSANDRA/CEP-14%3A+Paxos+Improvements](https://cwiki.apache.org/confluence/display/CASSANDRA/CEP-14%3A+Paxos+Improvements)

[17] Robbert Van Renesse, Deniz Altinbuken, Paxos Made Moderately Complex, ACM Computing Surveys, 47(3), Article 42, 2015 [https://doi.org/10.1145/2673577](https://doi.org/10.1145/2673577)

[18] Diego Ongaro, John Ousterhout, In Search of an Understandable Consensus Algorithm, USENIX ATC 2014 [https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro)

[19] Heidi Howard, Richard Mortier, Paxos vs Raft: Have we reached consensus on distributed consensus?, PaPoC 2020 [https://doi.org/10.1145/3380787.3393681](https://doi.org/10.1145/3380787.3393681)

[20] Fred B. Schneider, Implementing Fault-Tolerant Services Using the State Machine Approach: A Tutorial, ACM Computing Surveys, 22(4):299–319, December 1990 [https://doi.org/10.1145/98163.98167](https://doi.org/10.1145/98163.98167)

---

[目录](./README.md) · [上一篇：DIST-03 不可能三角与现实边界](./03-flp-cap-pacelc.md) · [延伸阅读：DIST-06 Raft 的可理解性革命](./06-raft-design.md)
