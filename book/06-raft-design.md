# DIST-06｜强一致与共识｜Raft 的可理解性革命：任期、日志匹配与教科书里的四个暗礁

> 为什么在 Paxos 已经数学完备二十多年后，工程界还要重新发明一套等价的共识协议，而把 Raft 论文照搬进生产代码库时又几乎人人都会撞上哪四个隐蔽暗礁？读完这篇，你可以吃透 Raft 的安全不变量推导，并在真实系统里为线性读、成员变更与分区防抖做出不踩坑的架构选择。

## 核心结论

- **可理解性是一等架构目标，也是工程容错率本身**：Raft 在容错边界与稳态性能上与 Multi-Paxos 完全等价，但通过强单主、单调任期与问题拆解把实现难度压低了一个量级；斯坦福与伯克利 43 名学生的对照测验中，Raft 平均分比 Paxos 高出 4.9 分，而在十年后的学术复盘里，它真正的结构红利落在更轻量的日志完备性选主约束与更少的协议状态分支上。
- **日志匹配性质靠相邻两格的归纳链锁死全局历史**：Leader 绝不覆盖或删除自己的日志，每次 `AppendEntries` 都附带 `prevLogIndex` 与 `prevLogTerm` 做前缀核验，使任意两个节点只要在某一格的索引与任期吻合，其前方整条历史就必然逐字相同。
- **绝不能按副本数直接提交旧任期日志（Figure 8 铁律）**：即便一条旧任期条目已经复制到多数派节点，只要它后面没有紧跟一条当前任期的已复制条目，持有更高旧任期日志的孤立节点依然能合法赢得选举并抹平它；工程上新主上任立刻写一条本任期 `no-op` 空日志，借日志匹配性质一次性间接锁定所有前置历史。
- **教科书论文有意省略了四个生产暗礁，工业库无一例外都补了保护机制**：孤立节点归队的 Term 风暴必须用 `Pre-Vote` 与 `CheckQuorum` 拦截；多节点配置切换必须走 `Joint Consensus` 双重多数派，即便单节点逐个变更也必须先提交本任期日志（2015 年勘误）；线性一致读绝不能直读无租约的本地内存，必须在无时钟假设的 `ReadIndex`（1 RTT 心跳）与依赖有界时钟的 `LeaseRead`（0 RTT 本地）之间做显式取舍。
- **同一篇论文落进四大开源库已经分化出四套保护机制哲学**：etcd 守住零时钟假设与完整 `ConfChangeV2`；Consul 把读路径切出 `default / consistent / stale` 三档；TiKV 用写请求顺带续约 `LeaseRead` 并用 `Follower Read` 泄洪读热点；CockroachDB 则把租约抽成独立 `Leaseholder` 叠加 `Closed Timestamp`。

---

## 一、斯坦福的忍无可忍：为什么工程界要重新发明共识

2010 年前后，斯坦福大学教授 John Ousterhout 带着博士生 Diego Ongaro 正在搭建高性能内存存储系统 RAMCloud。系统需要一个高可靠的协调器来保存集群元数据，按分布式系统的常规思路，他们翻开了 Leslie Lamport 的 Paxos 论文，打算老老实实写一套工业可用的 Multi-Paxos。

结果事情卡在了一个尴尬的起点上：两位科班出身的系统研究者花了整整一年反复研读 Paxos 文献，却发现每次讨论具体边界条件时，团队成员脑子里想的都是不同版本的协议。Lamport 在论文里把单值共识（Basic Paxos）雕琢得滴水不漏，却对工业界真正要用的多值复制日志（Multi-Paxos）惜字如金，把选主切换、日志空洞补齐、快照截断、集群成员变更等脏活统统留给了「读者自行发挥」。更让人哭笑不得的是，Chubby 团队早在 2007 年的经验论文里就坦白过：从 Paxos 的纸面描述到一套经得起机房断电考验的生产代码，中间隔着一道巨大的鸿沟，最终上线运行的系统往往已经面目全非，根本没法直接复用论文里的安全证明。

Ousterhout 当时的判断非常直白：如果连斯坦福计算机系的研究生都讲不清楚 Paxos，更别指望一线工程师在凌晨三点的线上事故里把它修对。既然现有算法在正确性和吞吐上已经贴近物理下界，下一代共识协议最值得攻克的指标就不该是再省半个 RTT，而是把「可理解性（Understandability）」提拔成最高优先级的设计准则[[1]](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro)。只要一个新点子能让协议少一种状态、少一条特例分支，哪怕在极端场景下多发一次心跳，也毫不犹豫选更简单的方案。

为了证明「更好懂」不是作者自吹自擂，Ongaro 与 Ousterhout 在 2014 年发表于 USENIX ATC 的论文（并获当届最佳论文）里，做了一件分布式系统顶会史上极其罕见的事：把共识协议拉进课堂做双盲 A/B 测验[[1]](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro)。他们在斯坦福与加州大学伯克利分校找来 43 名学生，先分别看一段讲课视频学完 Paxos 和 Raft（一半人先学 Paxos 再学 Raft，另一半反过来消除顺序偏差），接着立刻闭卷做题，考察对核心机制与边界反例的掌握。成绩单非常直观：满分 60 分的试卷里，学生在 Raft 卷上的平均分比 Paxos 高出 4.9 分（25.7 分对 20.8 分）；在全部 33 名把两份考卷都考完的学生里，有 25 人在问卷里直言「如果让我下周写一个分布式系统，我肯定选 Raft，因为更容易写对和排查」。论文的扩展版[[2]](https://raft.github.io/raft.pdf)与 Ongaro 随后的博士毕业论文《Consensus: Bridging Theory and Practice》[[3]](https://purl.stanford.edu/qr033xr6097)甚至专门配了交互式动画网页，把枯燥的 RPC 状态跳变变成了肉眼可见的红蓝小圆圈。

不过，把 Raft 捧上神坛同样会掩盖真相。一年后，剑桥大学的 Heidi Howard 团队在 *Raft Refloated* 中从零重写了一套 Raft 并在模拟网络里跑了一万多条状态轨迹，肯定了 Raft 的易读性，但也犀利指出：ATC 2014 论文为了保持精炼，把不少关键工程细节藏到了博士论文和代码注释里[[8]](https://doi.org/10.1145/2723872.2723876)。到了 2020 年，Howard 与 Richard Mortier 在 PaPoC 会议上干脆写了一篇《Paxos vs Raft: Have we reached consensus on distributed consensus?》[[9]](https://doi.org/10.1145/3380787.3393681)，直接用 Raft 的术语和抽象框架把 Multi-Paxos 重新翻译了一遍。对照之下，迷雾散去了一大半：两者在复制状态机骨架、多数派交集原理与稳态 1 RTT 写入上几乎同源，真正本质的算法分叉只剩两处——选主时谁有资格上位，以及新主怎么对待前朝留下的未提交日志。换句话说，Raft 并没有推翻 Paxos 的数学地基，而是用一场彻底的工程重构和教科书级的叙事拆解，把原本散落在十篇论文和口耳相传中的最佳实践拧成了一套拿来就能编码的规范。

![从 Paxos 晦涩迷宫到 Raft 可理解性革命的三级演进](assets/06-raft-design/fig-01.svg)

---

## 二、把一团乱麻拆成三件事：强单主、单调任期与日志匹配

Paxos 之所以让人抓狂，核心在于它太「民主」：任何 Proposer 随时都能发起提案，任何历史槽位（Slot）都能乱序填空，节点之间既可以互相补洞，也能把半截日志拼来拼去。状态空间的组合爆炸，直接压垮了人的工作记忆。

Raft 采取了截然相反的独裁美学，用两把手术刀砍掉了绝大部分非确定性[[2]](https://raft.github.io/raft.pdf)。第一把刀叫问题分解：把整个共识问题干净地切成三个相对独立的子模块——选主（Leader Election）、日志复制（Log Replication）与安全性约束（Safety）。第二把刀叫状态空间缩减：强制确立「强单主（Strong Leader）」原则，所有客户端写请求只能交给 Leader，所有日志条目只能单向从 Leader 流向 Follower，绝不允许 Follower 反向给 Leader 补日志，也不允许日志中间留空洞。

### 2.1 单调任期与三态流转：用逻辑朝代替代物理表盘

在没有全局同步时钟的异步网络里，节点怎么知道谁的消息更权威？Raft 引入了一个极其朴素的整数变量：任期（Term）。你可以把 Term 理解成分布式世界的「朝代年号」，每个朝代由一次选举开篇，如果选出新皇帝（Leader），就由他统治整个朝代直到退位或驾崩；如果选票平分无人胜出，这个朝代就空着跳过，直接进入下一个年号。

每个节点在任何时刻只处于三种角色之一：Follower（跟随者）、Candidate（候选人）或 Leader（领导者）。所有节点启动时都是 Follower，只做两件被动的事：响应 Leader 的心跳与日志追加（`AppendEntries`），以及响应 Candidate 的拉票请求（`RequestVote`）。如果一个 Follower 在一段被称为选举超时（Election Timeout）的时间内没收到合法 Leader 的心跳，就认为当前皇帝已经失联，于是把自己切到 Candidate，把本地 `currentTerm` 加 1，先给自己投上一票，再向集群里所有同伴广播 `RequestVote`。

所有 RPC 请求和响应的报文头里都强制携带发送方的 `term`。规则简单到只有两句话：

1. 如果收到消息的 `term` 小于自己的 `currentTerm`，直接拒收并把自己的高 `term` 退回去——「前朝的剑斩不了本朝的官」。
2. 如果收到消息的 `term` 大于自己的 `currentTerm`，不管自己现在是 Leader 还是 Candidate，立刻无条件更新 `currentTerm` 并退位变成 Follower——「新朝已立，旧主交权」。

凭着「每个节点在同一任期内至多投出一票（持久化记录 `votedFor`）」和「必须拿到严格多数派 $`\lfloor N/2 \rfloor + 1`$ 张选票才能上位」两条规矩，由鸽巢原理立刻得出第一条核心安全不变量——选举安全性（Election Safety）：任意一个给定任期内，全集群至多只能产生一名 Leader。

### 2.2 随机选举超时：用 150 毫秒方差化解活锁

如果两个 Follower 恰好在同一毫秒超时并同时发起拉票，在 4 节点或 5 节点集群里各自拿到两票，谁也凑不够多数派，怎么办？Basic Paxos 在这里容易陷入两个急性子互相抢号的活锁（见 DIST-04），而 Raft 的解法干脆得像个魔术：不用复杂的退避算法，直接让每个节点在每次重置计时器时，从一个区间（论文推荐 $`[150, 300]\text{ ms}`$）里均匀随机抽一个选举超时时间[[1]](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro)。

只要这个随机区间的宽度远大于网络广播往返时间，大概率总有一个节点比别人早醒几十毫秒，在第二个节点超时之前就完成拉票、登基并发出第一轮心跳，瞬间把所有对手的计时器按回零点。论文给出了著名的时序不等式：

$$\text{broadcastTime} \ll \text{electionTimeout} \ll \text{MTBF}$$

其中 `broadcastTime` 是节点并发向所有同伴发一轮 RPC 并收到回复的平均耗时（局域网通常 0.5–20 ms），`electionTimeout` 是选举超时（通常 150–500 ms，甚至跨机房设到 1–10 s），`MTBF` 是单机平均无故障时间（通常以月计）。左半边不等式保证 Leader 能从容发完心跳不至于误判宕机，且随机超时区间足以拉开竞选者身位；右半边不等式保证整个集群在单次选主耗时上只占机器寿命的极小比例，绝大多数时间都在稳态干活。在后文的仿真一节里，我们会亲手用 500 轮随机试验验证这套时序下的首轮胜率。

![Raft 节点三态流转与 Pre-Vote 防护闸门](assets/06-raft-design/fig-02.svg)

### 2.3 日志匹配性质：一条两格校验的数学多米诺骨牌

选出 Leader 之后，怎么保证全集群状态机按完全一致的顺序执行命令？Leader 收到客户端写请求后，把命令包装成一条日志条目，标上自己的当前 `term` 和递增的槽位号 `index`，先落盘到自己的本地日志，再通过 `AppendEntries` RPC 并行发给所有 Follower。只要多数派节点把条目持久化并回复成功，Leader 就认为该条目已提交（Committed），将其应用到本地状态机并把结果返回客户端，同时在后续心跳里捎带最新的 `leaderCommit` 通知各 Follower 跟进应用。

这里藏着 Raft 最优雅的一块积木：日志匹配性质（Log Matching Property）[[2]](https://raft.github.io/raft.pdf)。它包含两条看似平平无奇的断言：

- **同格同令**：如果两份不同日志里的两条条目拥有相同的 `index` 和 `term`，那么它们存储的必然是同一条客户端命令。因为每个任期至多有一名 Leader，而每名 Leader 在同一 `index` 上至多创建一条条目，且创建后永不改写。
- **同格同前缀**：如果两份不同日志里的两条条目拥有相同的 `index` 和 `term`，那么它们在 `index` 之前的所有日志条目必然完全一致。

第二条是怎么做到的？全靠 `AppendEntries` 里顺手捎带的两个小字段：`prevLogIndex`（紧挨着新条目的前一个槽位号）和 `prevLogTerm`（前一个槽位的任期号）。Follower 收到追加请求时，必须先查自己本地日志里 `prevLogIndex` 这一格的任期是否严格等于 `prevLogTerm`；但凡对不上（少了格子，或者同一格存着前朝的冲突残留），Follower 直接拒绝，Leader 就把发给该 Follower 的 `nextIndex` 往回退，直到找到两者最后一条完全吻合的锚点，再从锚点往后用 Leader 的日志覆盖掉 Follower 的冲突分叉。

用数学归纳法扫一眼就明白了：空日志天然满足前缀一致；每当新条目通过 `prevLogIndex / prevLogTerm` 校验并追加成功，它立刻确认「我前面那一格和你一模一样」，而归纳假设已经保证「前面那一格之前全都一模一样」，于是整条日志像拉链一样从头到尾严丝合缝。

### 2.4 选举限制与形式化验钞：为什么 Raft 选主不用搬日志

有了单调任期和日志匹配，最后还差一块拼图：领导者完备性（Leader Completeness）——如果一条日志在某个任期已经提交，它就必须出现在之后所有更高任期 Leader 的日志里。

Multi-Paxos 的做法是「谁都能当主，上任后再问多数派要一遍旧日志，把缺的洞补齐」；Raft 嫌这个补洞流程太绕，反手加了一条极简的选举限制（Election Restriction）：选主时干脆不搬运日志，只在 `RequestVote` 里附上候选人最后一条日志的 `(lastLogIndex, lastLogTerm)`。投票者用字典序做一次比较——先比 `lastLogTerm`，更大者更新；若任期相同，再比 `lastLogIndex`，更长者更新。只有当候选人的日志至少和自己一样新时，投票者才肯把票交出去[[2]](https://raft.github.io/raft.pdf)。

为什么这条两行代码的比较就够了？因为任何已提交的日志条目都必定存放在某个多数派 $`Q_{\text{commit}}`$ 里，而新当选的 Leader 必须拿到某个选票多数派 $`Q_{\text{vote}}`$。两个多数派至少有一个重叠证人 $`W \in Q_{\text{commit}} \cap Q_{\text{vote}}`$。既然 $`W`$ 肯投票给新主，新主的日志就至少和 $`W`$ 一样新——在没有旧任期提交漏洞的前提下，这恰好迫使新主天然携带着所有已提交条目。

这套逻辑到底严不严密？纸面归纳证明毕竟是人写的，难免有盲区。Ongaro 本人先用 Lamport 发明的 TLA+ 写了完整的 Raft 形式化规约 `raft.tla` 进行模型检测[[7]](https://github.com/ongardie/raft.tla)；2015 年，华盛顿大学团队在 PLDI 会议上推出 Verdi 验证框架[[10]](https://doi.org/10.1145/2737924.2737958)，用 Coq 定理证明器完成了全球首个可机检的 Raft 线性一致性证明，证明了大约 90 条辅助不变量并直接抽取出可执行的 OCaml 代码。

然而，形式化验证只保证「你写进模型里的那套规则自洽」。当工程团队把 15 页纸的 ATC 2014 论文翻译成跑在真实交换机、JVM 垃圾回收器与跨机房时钟上的代码时，四个教科书里或隐藏在角落、或被有意省略的暗礁，立刻挨个露出了獠牙。

---

## 三、教科书里的四个暗礁：当论文撞上真实生产网

如果只看 ATC 2014 论文的前五节，你会产生一种「周末就能手撸一个生产级 Raft」的错觉。这正是 Raft 可理解性带来的甜蜜副作用。以下沿着真实踩坑的频率与杀伤力，把四个最著名的暗礁逐一拆解到字节级细节。

### 3.1 暗礁一（Figure 8）：幽灵覆盖——为什么 Leader 不能按副本数提交旧任期日志

很多工程师第一次实现 Raft 时，都会自然而然地写出这样一行逻辑：「只要 Leader 发现日志索引 $`N`$ 已经成功复制到了超过半数的节点（即多数派的 `matchIndex >= N`），就可以把 `commitIndex` 推进到 $`N`$ 并通知客户端写入成功。」

看着天经地义？错，而且是会把已经返回客户端「提交成功」的数据静默擦除的致命安全漏洞。这就是 Raft 论文里最让人拍案叫绝的反例——Figure 8[[1]](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro)。

让我们在一套 5 节点集群（`S1` 至 `S5`）上，慢动作回放这场幽灵覆盖的发生过程（与后文 `tools/sim.py raft` 仿真的日志状态完全一致）：

1. **Term 1**：`S1` 当选 Leader，把 `(#1, T1, x=1)` 成功复制到全部 5 个节点并提交。此时大家起点一致。
2. **Term 2**：`S1` 继续在 Term 2 担任 Leader（或重新当选），在本地写入 `(#2, T2, x=2)`，只来得及把它复制到 `S2`（此时仅 2/5 节点持有，尚未提交），`S1` 突然宕机。
3. **Term 3**：`S5` 趁 `S1` 宕机发起选举，拿到 `S3`、`S4` 和自己共 3 票（3/5 多数派）当选 Term 3 Leader。因为 `S3`、`S4` 只有 `#1`，`S5` 完全满足选举限制。上任后，`S5` 在本地写下 `(#2, T3, x=9)`，还没来得及复制给任何人，`S5` 自己也断网失联。
4. **Term 4**：`S1` 重启回归。此时 `S1` 拿着 `(#2, T2, x=2)`，比 `S2`（同为 T2）、`S3`、`S4`（停在 T1）都一样新或更新，于是 `S1` 轻松拿到 `S1`、`S2`、`S3`、`S4` 的选票当选 Term 4 Leader。接着 `S1` 按规矩同步日志，把前朝遗留的 `(#2, T2, x=2)` 补发给了 `S3`。

停在这里，仔细盯着此刻 5 台机器上的日志纸带：
- `S1`、`S2`、`S3` 全部持有 `(#1, T1, x=1)` 和 `(#2, T2, x=2)`——已经凑齐了 3/5 多数派。
- `S4` 持有 `(#1, T1, x=1)`。
- `S5` 孤悬在外，持有 `(#1, T1, x=1)` 和 `(#2, T3, x=9)`。

危险瞬间降临：如果 `S1` 此时按「多数派副本数」的天真规则，把 `(#2, T2, x=2)` 标记为已提交并告诉客户端「`x=2` 写入成功」，随后 `S1` 再次宕机，`S5` 重新连回网络发起 Term 5 选举——请算一算 `S5` 能拿几张票？

对比 `lastLogTerm`：`S5` 的末尾条目是 Term 3，而 `S2`、`S3` 的末尾条目是 Term 2，`S4` 是 Term 1。按选举限制的字典序规则，`3 > 2 > 1`，`S5` 的日志比 `S2`、`S3`、`S4` 都要「新」。于是 `S2`、`S3`、`S4` 加上 `S5` 自己，整整 4 张选票（4/5 压倒性多数）全部合法投给了 `S5`。`S5` 登基后，立刻用自己的 `(#2, T3, x=9)` 无情覆盖掉 `S2`、`S3` 乃至日后回归的 `S1` 上已经返回客户端成功的 `x=2`。已提交的数据就这样凭空蒸发了。

为什么会出这么诡异的漏洞？因为日志条目上刻着的是创建它时的旧任期号（T2），而不是当前新主的任期号（T4）。只要 `S2` 和 `S3` 末尾停留在 T2，它们手里就没有挡住 T3 幽灵 `S5` 的护身符。

![暗礁一（Figure 8）：为什么 Leader 绝不能按副本数提交旧任期日志](assets/06-raft-design/fig-03.svg)

Raft 给出的铁律简洁到令人发指：**Leader 永远只通过计算副本数来提交自己当前任期（currentTerm）创建的日志条目；旧任期的条目绝不直接按副本数提交，而是等一条当前任期的日志被复制到多数派并提交后，借助日志匹配性质被顺带「间接提交」**[[1]](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro)。

回头看刚才的局面，只要 `S1` 在 Term 4 上任后立刻追加一条当前任期的空操作条目 `(#3, T4, noop)` 并复制到 `S2`、`S3`，看看发生了什么变化：`S1`、`S2`、`S3` 的末尾任期瞬间抬升到了 Term 4。此刻即便 `S1` 立刻爆炸、`S5` 卷土重来，`S5` 拿着末尾 Term 3 去敲 `S2`、`S3` 的门，立刻吃闭门羹（`3 < 4`），全场只剩 `S4` 和 `S5` 自己共 2 票，彻底丧失当选资格。`(#2, T2, x=2)` 从此稳如泰山。

顺便一提，这也是 Heidi Howard 在 PaPoC 2020 论文里点出的 Raft 与 Multi-Paxos 的第二大本质分叉[[9]](https://doi.org/10.1145/3380787.3393681)：Multi-Paxos 在新主上任后，会把前朝未提交的条目换上新任期编号重新提议一遍，所以它可以安全地按多数派直接提交；而 Raft 恪守「绝不篡改已有日志条目的 term 标签」的极简教条，换来的代价就是多写一条 `no-op` 并遵守 Figure 8 铁律。工业界几乎所有 Raft 实现都在新主当选的瞬间自动追加这条 `no-op`——它不仅锁死了旧任期日志，还顺便为后面的成员变更和线性读扫清了前置障碍。

---

### 3.2 暗礁二：网络隔离节点的 Term 风暴——Pre-Vote 与 CheckQuorum 双重防线

讲完安全漏洞，再看一个能让在线集群每逢机房网线松动就集体抖动的活性暗礁。

假设一套 3 节点集群 `S1`（Leader）、`S2`、`S3` 正在 Term 1 下平稳运行。突然，连接 `S3` 的交换机端口出了单向故障或短暂断连，`S3` 收不到 `S1` 的心跳了。在标准 ATC 2014 论文的状态机里，`S3` 完全不知道是自己网线断了还是 Leader 死了，只能尽职尽责地履行义务：

- 过了 200 ms，`S3` 超时，切到 Candidate，`currentTerm` 变成 2，发拉票包（石沉大海）。
- 又过 250 ms，再次超时，`currentTerm` 变成 3，继续发包（石沉大海）。
- 就这样隔离不到 10 秒钟，经历 30 次选举超时，`S3` 的 `currentTerm` 已经悄悄膨胀到了 31。

灾难发生在第 11 秒——`S3` 的网线修好了。归队的 `S3` 兴冲冲地甩出一记 `RequestVote(term=31)`。注意，因为 `S3` 隔离期间落下了大量日志，它根本不可能通过 `S1` 或 `S2` 的日志新旧检查，绝无当选可能。但是，还记得前面那条「看到更高 `term` 必须立刻退位」的铁律吗？正稳稳当当干活的 Leader `S1` 收到这个 `term=31` 的废包后，被迫立刻交出皇冠退成 Follower，全集群陷入新一轮选举停顿，所有在线写入毛刺飙升，直到重新选主并再写一轮 `no-op` 才恢复。要是网络在通与断之间反复抽风（flapping），一个半死不活的边缘节点就能把整套健康的多数派拖进无穷无尽的选主震荡里。

Ongaro 在 2014 年博士论文的第 9.6 节专门给这个痛点打上了补丁，称为 Pre-Vote（预投票）[[3]](https://purl.stanford.edu/qr033xr6097)。思路非常符合人类直觉：你断网归来想竞选皇帝，别一进门就先撕毁现任的年号，先敲门问问大家愿不愿意听你演讲。

具体来说，在 Follower 和 Candidate 之间插入一个过渡态 `Pre-Candidate`：
1. 超时后节点先进入 `Pre-Candidate`，绝不自增本地 `currentTerm`，而是发一种试探包 `PreVote(nextTerm = currentTerm + 1, lastLogIndex, lastLogTerm)`。
2. 同伴收到 `PreVote` 时，绝不更新自己的 `currentTerm`，也不会退位，只在同时满足两个条件时才回 `granted=true`：（a）对方的日志至少和自己一样新；（b）自己最近一个选举超时周期内没有收到合法 Leader 的心跳。
3. 只有当 `Pre-Candidate` 真的凑齐多数派预投票，确认自己不是孤魂野鬼且集群确实无主时，才正式切到 `Candidate`、自增 `currentTerm` 发起真正选举。

被网线隔离的 `S3` 会怎么样？它在隔离期间发出去的 30 轮试探全是 `PreVote`，一票都拿不到，本地 `currentTerm` 始终牢牢钉死在 1。等它网线修好归队，`S1` 和 `S2` 因为心跳正常直接拒掉它的 `PreVote`，整套集群连眼睛都没眨一下，无缝把它重新拉回 Follower 追日志。

但只有 Pre-Vote 还不够。考虑一种更刁钻的非对称网络分区：`S1` 是当前 Leader，它的发包通道对 `S2` 依然畅通（所以 `S2` 不断收到心跳，认为 Leader 活着），但 `S1` 到 `S3`、以及 `S2` 回 `S1` 的回包通道断了。此时 `S1` 其实已经丧失了多数派写入能力，却因为收不到更高 `term` 而赖在 Leader 宝座上不走，还在不断向客户端返回超时；`S2` 又因为一直收到 `S1` 的单向心跳而拒绝给 `S3` 投 Pre-Vote。

这就引出了第二道保护机制：CheckQuorum（法定人数自检）。Leader 每隔一个选举超时周期自查一次，看看自己在这段时间内有没有收到超过半数节点的活跃回包（心跳 ACK 或日志 ACK）。如果没有，说明自己已经成了光杆司令，Leader 必须主动退位（Step Down）变成 Follower，停止发送无效心跳，好让其他节点顺利通过 Pre-Vote 选出真正连通的新主。

在工程历史上，别小看这个「写在博士论文末尾」的小补丁。HashiCorp 的官方 `hashicorp/raft` 库早在 2015 年 1 月就有人开了 Issue #31 请求支持 Pre-Vote，但因为要兼容既有的 `Transport` 网络接口且担心引入微妙状态交互，这个特性硬是拖了整整九年，直到 2024 年 6 月的 PR #530（v1.7.0）才正式合并并默认开启[[16]](https://github.com/hashicorp/raft/pull/530)。而 `etcd/raft` 在同时开启 `PreVote` 与 `CheckQuorum` 后，还专门在测试集里维护了多组关于「Leader 失忆（forget leader）」的交互测试，确保两套机制在极端拓扑下不会互相卡死[[11]](https://github.com/etcd-io/raft)。

---

### 3.3 暗礁三：成员变更脑裂——Joint Consensus 与 2015 年单节点变更勘误

集群总要扩缩容、换坏盘、跨机房迁移。如果你以为把新成员列表写进配置文件，然后发给每台机器重启或热加载就能完成 3 节点扩 5 节点，那恭喜你，你刚刚亲手制造了一次教科书级的双主脑裂。

原因极其简单：网络里不存在「所有节点在同一纳秒原子生效新配置」的魔法。当 3 节点配置 $`C_{\text{old}} = \{S1, S2, S3\}`$ 直接切换为 5 节点配置 $`C_{\text{new}} = \{S1, S2, S3, S4, S5\}`$ 时，必然存在一个时间窗口，一部分机器还在用 $`C_{\text{old}}`$，另一部分机器已经切到了 $`C_{\text{new}}`$。请看这个窗口里的致命组合：
- `S1` 和 `S2` 还没收到新配置，它们按 $`C_{\text{old}}`$ 计票：2 票就是 3 节点的多数派，于是 `S1` 合法当选 Leader A。
- 同一毫秒，`S3`、`S4`、`S5` 已经切到 $`C_{\text{new}}`$：3 票就是 5 节点的多数派，于是 `S5` 合法当选 Leader B。

集合 `{"S1", "S2"}` 与 `{"S3", "S4", "S5"}` 交集为空。没有重叠证人，同一任期内瞬间诞生两位互不服气的合法 Leader，各自提交互相矛盾的日志，数据彻底撕裂。

![暗礁三：直接 3→5 切配置为何脑裂，以及 Joint Consensus 的双重多数派锁](assets/06-raft-design/fig-05.svg)

ATC 2014 论文第 6 节给出的原版解法叫联合共识（Joint Consensus）[[1]](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro)。既然一步跨过去会扯着裆，就拆成两步，中间垫一块叫 $`C_{\text{old,new}}`$ 的跳板：

1. **第一阶段（进入联合态）**：Leader 把联合配置日志条目 $`C_{\text{old,new}}`$ 当成普通日志追加并复制。关键细节在于：任何节点一旦把配置条目写进本地日志（不必等到提交），就立刻按这条最新配置生效。在 $`C_{\text{old,new}}`$ 统治期间，任何选主和日志提交都必须同时拿到 $`C_{\text{old}}`$ 的多数派与 $`C_{\text{new}}`$ 的多数派。这样无论其他节点停留在 $`C_{\text{old}}`$ 还是进入了 $`C_{\text{old,new}}`$，两者都必含 $`C_{\text{old}}`$ 的多数派，交集永不为空。
2. **第二阶段（离开联合态）**：等 $`C_{\text{old,new}}`$ 条目在联合多数派上正式提交后，已经不可能再有只持有 $`C_{\text{old}}`$ 的节点赢得选举（因为它缺了 $`C_{\text{old,new}}`$ 这条更长的日志）。此时 Leader 安全地追加并复制最终配置 $`C_{\text{new}}`$，等 $`C_{\text{new}}`$ 提交后，退出的旧节点功成身退，变更收尾。

这套两阶段方案在数学上滴水不漏，但写起来颇为繁琐——需要同时维护两套多数派计票器、处理 Leader 本身不在 $`C_{\text{new}}`$ 里的自我退位等边界。于是 Ongaro 在 2014 年的博士论文第 4.1 节提出了一个大受欢迎的简化方案：单节点变更（Single-Server Membership Change）[[3]](https://purl.stanford.edu/qr033xr6097)。他的直觉很诱人：既然 3 变 5 会零交集，那我每次只加 1 台或删 1 台行不行？数学上容易验证，对任意整数 $`N`$，集合大小 $`N`$ 的任意多数派与 $`N \pm 1`$ 的任意多数派必定有交集（例如 3 节点的 2 票与 4 节点的 3 票，总和 $`2 + 3 = 5 > 4`$，必有重叠）。只要规定「上一条成员变更还没提交之前，绝不接受下一条变更」，就能把任意复杂扩缩容拆成一串单步增删，彻底绕开联合共识。

【开源缺陷】反转来得比谁都快：2015 年 5 月，卡内基梅隆大学（CMU）的两名学生 Huanchen Zhang 和 Brandon Amos 在做课程形式化验证作业时，竟然在 Ongaro 博士论文的白纸黑字里抓出了一个会导致脑裂的反例，并立刻发邮件报告了作者。两个月后的 2015 年 7 月 10 日，Diego Ongaro 非常坦诚地在 `raft-dev` 邮件列表发出了一篇载入分布式史册的勘误帖《bug in single-server membership changes》[[5]](https://groups.google.com/g/raft-dev/c/t4xj6dJTP6E/m/d2D9LrWRza8J)，同时在博士论文 GitHub 仓库更新了勘误表[[4]](https://github.com/ongardie/dissertation)并补发了完整的安全性证明 Gist[[6]](https://gist.github.com/ongardie/a11f32b70581e20d6bcd)。

这个 Bug 是怎么触发的？条件出乎意料地贴近现实：
1. 集群从偶数规模起步，例如 4 节点 `{S1, S2, S3, S4}`（多数派 = 3）。
2. Term 1 的 Leader `S1` 收到删除 `S4` 的请求，在本地写下未提交配置 $`C_1 = \{S1, S2, S3\}`$，只复制给了自己（或少量节点），还没提交就失联了。
3. 随后 Term 2 选出新 Leader `S4`，它在尚未提交当前任期任何日志的情况下，立刻受理了另一笔单节点变更——比如删掉 `S1` 生成 $`C_2 = \{S2, S3, S4\}`$。如果此时恰好又发生切主，不同任期内各自未提交的单步配置叠加在一起，就会在跨任期边界上拼出超过 1 个节点的净差异，直接击穿单步变更的多数派交集假设，导致两个互不重叠的多数派同时提交日志。

修复办法却只有一行铁律——而且恰好和 Figure 8 暗礁撞到了一起：**新当选的 Leader 在接受并追加任何成员变更条目之前，必须先提交至少一条当前任期的日志条目（也就是上任时的 `no-op` 空日志）**[[5]](https://groups.google.com/g/raft-dev/c/t4xj6dJTP6E/m/d2D9LrWRza8J)。一旦当前任期的 `no-op` 提交成功，之前所有未提交的竞争配置要么已经被历史锁定，要么永远不可能再被提交，单步变更的并发重叠窗口随之关闭。

除此之外，成员变更还有一个极易被忽视的可用性暗礁：当你往一个运行了半年、攒了几十 GB 数据的 3 节点集群里直接加第 4 台空机器做投票成员时，新机器要从零拉快照、回放日志，在它追上之前集群的多数派门槛已经从 2/3 涨到了 3/4——原本能容忍 1 台宕机，现在只要剩下 3 台里挂 1 台，整个集群瞬间不可写。因此，Ongaro 博士论文第 4.2.1 节引入了非投票成员（Learner / Non-voter）机制[[3]](https://purl.stanford.edu/qr033xr6097)：新机器先以 Learner 身份入群，只默默接收 Leader 同步过来的快照与日志，既不参与投票也不计入多数派分母；等它追平进度，再由运维或控制面一键提升（Promote）为正式 Voter。

---

### 3.4 暗礁四：线性一致读的代价——Log Read、ReadIndex、LeaseRead 与 Follower Read

聊完写与选主，来看线上流量占比往往高达 80% 以上的读请求。

很多初学 Raft 的工程师会理直气壮地说：「写请求才要走共识，读请求直接发给 Leader 查它内存里的状态机不就行了吗？反正 Leader 拥有全部已提交日志。」

【公开事故】这句看似顺理成章的话，曾让早期版本的 etcd（0.4.1）在 2014 年的 Jepsen 混沌测试里栽了大跟头，暴露出严重的陈旧读（Stale Read）违规[[20]](https://jepsen.io/analyses/etcd-3.4.3)。原因并不神秘：在异步网络里，一个被分区隔离的旧主 `S1` 根本不知道自己已经被废黜。在 `S1` 自我感觉良好的那几百毫秒乃至几秒钟里，另一侧的多数派 `{S2, S3}` 早已在 Term 2 选出了新主 `S3` 并提交了 `x=2` 返回给客户端 A。紧接着客户端 B 恰好连到了尚未退位的旧主 `S1` 读取 `x`，如果 `S1` 直接读自己本地内存，就会自信满满地吐出早已过时的 `x=1`——直接击穿线性一致性（Linearizability）的实时序约定。

![暗礁二与四：脑裂读脏数据、Pre-Vote 拦截风暴与 ReadIndex 线性读](assets/06-raft-design/fig-04.svg)

为了堵住脑裂旧主的嘴，工业界在十年间走出了四代线性读演进路径：

1. **第一代：Raft Log Read（读走日志）**。最笨但最稳的办法——把每一个读请求也当成一条普通日志塞进 Raft，刷 WAL、发给多数派、等提交再回放。绝对满足线性一致，但每读一次就要落一次盘、占一条日志槽位，吞吐瞬间腰斩再腰斩，只适合玩具原型。
2. **第二代：ReadIndex（心跳验身）**。Ongaro 在博士论文第 6.4 节给出的标准解法[[3]](https://purl.stanford.edu/qr033xr6097)，也是今天 `etcd` 默认启用的 `ReadOnlySafe` 模式[[11]](https://github.com/etcd-io/raft)。Leader 收到读请求时不写日志、不刷盘，只做三件事：
   - 记录自己此刻的 `commitIndex` 作为本次读的基准水位 `readIndex`（前提是本任期已经提交过至少一条 `no-op` 日志，否则 `commitIndex` 可能还没反映前朝已提交数据，这也是 `etcd/raft` 把未就绪请求暂存在 `pendingReadIndexMessages` 的原因[[11]](https://github.com/etcd-io/raft)）；
   - 向集群发一轮空心跳（并且可以把同一毫秒内涌进来的成百上千个读请求打包复用同一轮心跳），只要收到多数派 ACK，就证明在发出心跳的那一刻自己仍是合法 Leader，不存在另一个能提交新数据的平行宇宙；
   - 等待本地状态机的 `applyIndex >= readIndex`，直接查本地存储返回结果。
   ReadIndex 的最大美德是零物理时钟假设——哪怕机房 NTP 服务器集体发疯把时间拨回 1970 年，线性一致性依然纹丝不动。唯一的代价是每次（批）读多出 1 RTT 的局域网心跳延迟。
3. **第三代：LeaseRead（时钟租约）**。对于每秒百万 QPS、容不得多加 1 RTT 的高性能存储，连批量心跳都嫌贵。于是出现了依赖「有界时钟漂移（Bounded Clock Drift）」假设的 LeaseRead：Leader 在发出心跳并拿到多数派回应后，根据发出时刻 `start` 算出一截安全有效期，只要满足：
   $$T_{\text{lease}} < \frac{T_{\text{election}}}{\text{clock\_drift\_bound}}$$
   且 Follower 在收到心跳后的 $`T_{\text{election}}`$ 内绝不给其他候选人投票（依赖 CheckQuorum 配合），那么在这段租约期内全集群在数学上不可能诞生新主。Leader 连心跳都省了，0 RTT 直接查本地内存返回。听起来完美？代价是把安全性悄悄押注给了物理现实：一旦遇到宿主机 CPU 严重饥饿、虚拟机热迁移冻结、或者语言运行时触发一次超过租约长度的 Stop-The-World GC 停顿，旧主醒来后误以为租约还在，照样会吐出脏数据。
4. **第四代：Follower Read（副本泄洪）**。哪怕用了 LeaseRead，所有读写流量依然死死压在单台 Leader 上，三副本集群另外两台 Follower 的 CPU 和网卡常年围观吃灰。解决办法出奇地巧：既然 `ReadIndex` 的本质只是拿到一个全集群认可的 `commitIndex` 水位，那 Follower 收到读请求时，只需发一个极轻量的元数据 RPC 给 Leader 问一句「现在最新的 `ReadIndex` 是多少」，等自己本地状态机把日志回放到 `applyIndex >= readIndex`，就可以直接把大块数据从本地读走并返回客户端，彻底把读带宽放大到整个副本组。如果业务还能接受几秒钟的历史快照，甚至可以像 CockroachDB 那样引入 `Closed Timestamp`，连问 Leader 那一跳都省掉。

---

## 四、工业实现差异：四大开源系统如何修补教科书的四个暗礁

同样捧着 Ongaro 的 ATC 2014 论文与博士论文开工，为什么十年后四个头部开源系统的 Raft 源码长得大相径庭？因为每个系统背负的业务约定不同：有的是绝不能丢一根头发的云原生控制面，有的是既要强一致 KV 又要扛住百万级 DNS 查询的服务注册中心，有的是追求极致 QPS 的分布式事务数据库。下表对照了教科书原版与四大真实开源库在四个暗礁上的源码级落子：

| 系统 / 基线 | 暗礁一：旧任期提交与启动 `no-op` | 暗礁二：Term 风暴防护 | 暗礁三：成员变更机制 | 暗礁四：线性读与读热点解法 |
|---|---|---|---|---|
| **教科书 Raft (ATC 2014)**[[1]](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro) | 确立 Figure 8 铁律，要求上任写 `no-op` | 原版论文未含 Pre-Vote；博士论文 §9.6 补齐[[3]](https://purl.stanford.edu/qr033xr6097) | 原版提 Joint Consensus；博士论文 §4.1 补单节点变更（2015 勘误）[[5]](https://groups.google.com/g/raft-dev/c/t4xj6dJTP6E/m/d2D9LrWRza8J) | 仅简述心跳验身思路，未展开批处理与 Follower 卸载 |
| **etcd / `go.etcd.io/raft`**[[11]](https://github.com/etcd-io/raft) | 上任强制追加空日志，提交前把读请求压入 `pendingReadIndexMessages` 队列 | 提供 `Config.PreVote` + `Config.CheckQuorum`，配专门的失忆交互测试 | `ConfChangeV2` 原生完整实现 Joint Consensus（`EnterJoint` + `autoLeave`）[[12]](https://github.com/etcd-io/raft/blob/main/confchange/confchange.go) + 单 Learner 限流 | 默认 `ReadOnlySafe`（批量 ReadIndex，零时钟假设），提供 `serializable` 弱读与可选 `ReadOnlyLeaseBased`[[13]](https://etcd.io/docs/v3.5/learning/api_guarantees/) |
| **HashiCorp Consul / `hashicorp/raft`**[[14]](https://developer.hashicorp.com/consul/docs/architecture/consensus) | 新主提交 barrier 空条目后才允许一致性读放行 | Issue #31 历时九年，于 v1.7.0（PR #530）合并 Pre-Vote 并默认开启[[16]](https://github.com/hashicorp/raft/pull/530) | 单节点变更（`AddVoter` / `RemovePeer`）+ `Nonvoter` 非投票成员与 Autopilot 自动晋升[[15]](https://github.com/hashicorp/raft/blob/main/membership.md) | 显式三档模式：`default`（Leader 租约）、`consistent`（`VerifyLeader()` 多数派验身）、`stale`（任意 Follower 本地读） |
| **TiKV / `raft-rs`**[[17]](https://tikv.org/blog/lease-read) | 沿袭 etcd 状态机，本任期日志提交后解锁 Lease 与 ReadIndex | Multi-Raft 下默认开启 Pre-Vote + CheckQuorum，防万级 Region 抖动 | 支持 Joint Consensus（`ConfChangeV2`）与 Learner，由 PD 统一编排调度 | 默认 `LeaseRead`（写请求 propose→apply 顺带续约，10s 超时配 9s 租约上限，异步核验防写盘阻塞）+ `ReadIndex` 驱动 Follower Read |
| **CockroachDB**[[18]](https://www.cockroachlabs.com/docs/stable/architecture/replication-layer.html) | 底层深度集成 `etcd/raft`，严守本任期提交与快照隔离边界 | Pre-Vote + CheckQuorum 叠加 v25.2+ 去中心化 Store Liveness 与 Leader Fortification 护主 | 原子副本变更 + 非投票 Learner 先追 MVCC 快照再提权 | 抽象独立 Range Leaseholder 零 RTT 读；`Closed Timestamp` 支撑精确/有界陈旧 Follower Read 与 Global Table 强一致 Follower Read[[19]](https://www.cockroachlabs.com/docs/stable/follower-reads.html) |

![教科书 Raft 的四个暗礁 vs 四大工业开源实现的工程修补](assets/06-raft-design/fig-06.svg)

把四家放在一起细看，就能读出背后截然不同的工程取舍逻辑：

### 4.1 etcd：宁可多付 1 RTT，绝不把正确性赌在时钟上

作为 Kubernetes 等云原生编排系统的元数据基础设施，etcd 存储的不是海量业务明细，而是决定整片集群生死的调度状态。它的设计哲学就四个字：稳健守正。

在读路径上，etcd 3.0 之后痛定思痛（吸取了 0.4.1 时代的教训），把所有 KV 读请求默认设为线性一致[[13]](https://etcd.io/docs/v3.5/learning/api_guarantees/)，底层默认选用 `ReadOnlySafe`（即 ReadIndex），哪怕把网络延迟和时钟偏差拉满也不破防——2020 年 Jepsen 对 etcd 3.4.3 的深度审计证实，在进程随机暂停、崩溃、时钟大幅偏移、网络分区与在线成员变更的组合拷打下，etcd 的 KV 读写与多键事务全量守住了严格可串行化[[20]](https://jepsen.io/analyses/etcd-3.4.3)。只有在业务明确愿意拿陈旧数据换吞吐时，才由调用方显式传 `serializable` 标志改读本地节点。

在成员变更上，etcd 是开源界少有的把 Joint Consensus 完整写进核心库的标杆。在 `confchange/confchange.go` 中，`Changer.EnterJoint(autoLeave, ...)` 会把旧多数派拷贝到 `outgoing`、把变更后的新多数派写入 `incoming`，形成标准的 $`C_{\text{old,new}}`$ 联合配置，并且贴心地提供了 `autoLeave` 自动退出开关，免去了调用方手工触发第二阶段的繁琐[[12]](https://github.com/etcd-io/raft/blob/main/confchange/confchange.go)。同时，etcd 严格限制整个集群同一时刻最多只允许挂 1 个 Learner，防止多个空节点并发拉快照把正在服务的 Leader 网卡和磁盘打爆。

### 4.2 HashiCorp Consul：把一致性当成可按请求拨动的旋钮

Consul 的处境和 etcd 很不一样：它既要管强一致的分布式锁和配置 KV，又要接住微秒级、高并发、哪怕集群失联也希望尽量返回结果的 DNS 服务发现流量。死磕单一读模式肯定两头不讨好。

于是 Consul 在 API 层干脆把 Raft 的读语义显式暴露成三档开关[[14]](https://developer.hashicorp.com/consul/docs/architecture/consensus)：
- **`default` 档**（HTTP API 默认）：走 Leader 租约快读，不发额外多数派心跳。官方文档非常坦诚地写明边界——绝大多数时候强一致，但在旧主租约尚未过期的极罕见切主竞态窗口内，可能返回短暂陈旧值。
- **`consistent` 档**：调用 `hashicorp/raft` 的 `VerifyLeader()` 立刻向多数派发起一轮实时心跳验证，确认领导权无误再读内存，用 1 RTT 换无条件的强一致。
- **`stale` 档**（DNS 默认）：允许任意 Server（哪怕是普通 Follower 甚至非投票只读副本）直接本地应答，不仅水平扩展了读吞吐，连集群丢掉多数派陷入无主瘫痪时，服务发现依然能靠稍旧的目录顶住业务流量。

而在成员管理上，`hashicorp/raft` 放弃了复杂的 Joint Consensus，坚定走单节点变更配合 `Nonvoter` 非投票成员（替代早期已废弃的 `Staging` 状态）的务实路线，再由上层 Autopilot 组件自动监控新节点日志落后量与心跳健康度，达标后才晋升为 Voter[[15]](https://github.com/hashicorp/raft/blob/main/membership.md)。

### 4.3 TiKV：把租约续约藏进写请求，用 26 行代码打通 Follower Read

放到分布式事务 KV 数据库 TiKV 的语境里，单机要同时托管成千上万个 Raft 组（Multi-Raft），每秒面对数十万次点查与事务校验，如果每次读都跑一轮 `ReadIndex` 心跳，哪怕批量合并也会带来可观的 RPC 与延迟抖动。

TiKV 团队因此默认把 `LeaseRead` 打磨到了极致[[17]](https://tikv.org/blog/lease-read)。它的第一个巧思是拿写请求顺带续约：不只靠空心跳刷新租约，每当 Leader 提议（Propose）一条写日志时就记下时间戳 `start`，等这条写日志走完多数派复制并进入 `apply` 阶段，直接用当初的 `start` 把租约往后顺延（默认选举超时 10 秒，最大租约上限卡死在 9 秒，留足 1 秒安全垫）。第二个巧思是异步核验解耦：早年 TiKV 把 LeaseRead 检查放在和写 RocksDB 日志相同的 Raft 线程里，结果一遇磁盘写抖动，本地只读请求也跟着排队；后来团队专门把租约状态异步同步给独立的读线程池，让读彻底摆脱写盘尾延迟。

遇到单个热点 Region 读 QPS 把单台 Leader 网卡打满怎么办？TiKV 直接基于 ReadIndex 实现了 Follower Read：Follower 收到读请求后，只向 Leader 要一个轻量级的 `ReadIndex` 整数，本地等日志追平到该索引就直接从本机 RocksDB 读数据，不需要 Leader 搬运任何大块 Value，官方压测里仅仅核心路径几十行改造就让集群读吞吐直接翻倍。

### 4.4 CockroachDB：把租约升级成一等公民，用 Closed Timestamp 解耦跨洲读

如果说 TiKV 是在标准 Raft 壳子里把 LeaseRead 优化到极致，CockroachDB 则更进一步，在 `etcd/raft` 之上把读租约（Range Lease）直接抽离成架构级的一等抽象[[18]](https://www.cockroachlabs.com/docs/stable/architecture/replication-layer.html)。每个分片（Range）都有一名持有租约的 Leaseholder，由它直接承接全部强一致读，完全绕过 Raft 日志与心跳。早期版本里 Leaseholder 与 Raft Leader 甚至可以分处不同节点，并依赖一个中心化的节点存活表续约；但生产实践发现一旦 Leaseholder 和 Follower 分区却还能连上中心存活表，就会造成漫长卡顿，于是在 v25.2+ 的 Leader Leases 架构里，CockroachDB 重新把 Leaseholder 与 Raft Leader 共址，并用去中心化的 Store Liveness 心跳网络配合 Leader Fortification 护主机制防止健康主节点被轻易踢下台。

更亮眼的是它的 Follower Read 玩法[[19]](https://www.cockroachlabs.com/docs/stable/follower-reads.html)：Leaseholder 会不断推进一个叫 Closed Timestamp 的承诺时间戳（意思是「我保证此后绝不再受理小于等于该时间戳的新写入」），顺着 Raft 复制流捎带给所有 Follower。只要 Follower 把日志回放到该水位，就立刻获得了在本地独立回答历史一致性读的底气——既支持 `AS OF SYSTEM TIME follower_read_timestamp()` 这种相差几秒的精确陈旧读和 `with_max_staleness()` 有界陈旧读，甚至对 Global Table 把写入时间戳故意推向轻微未来（付出写延迟的 commit-wait 代价），换取全球任意机房的 Follower 都能零跨洲 RTT 完成强一致读。

> 以上四家只是冰山一角。同样一块 Raft 基础设施，MongoDB 把主推日志魔改成了从节点反向 Pull 甚至多跳链式同步，Kafka KRaft 为了吞吐把日志本身改成了带 Fetch 偏移量的 Pull 模型，还有 LogCabin、SOFAJRaft 与百万 Region 休眠机制——完整的八大工业变种源码级深潜，留待下一篇 [DIST-07｜同一种 Raft，八种工业魔改](./07-raft-in-industry.md) 展开。

---

## 五、选型与取舍：读路径、成员变更与协议边界决策指南

看透了四大暗礁和四家大厂的解法，落到自己团队设计或选型共识层时，其实不需要背诵一百条配置项，只需要沿着三个关键岔路口做明确取舍。

![Raft 线性读与成员变更工程选型决策树](assets/06-raft-design/fig-07.svg)

### 5.1 读路径选型：在 1 RTT 延迟与物理时钟假设之间划清红线

| 读策略 | 一致性保证 | 网络开销 | 核心前提 / 失效边界 | 典型适用场景 |
|---|---|---|---|---|
| **直接读无租约 Leader 内存** | 无线性一致（脑裂吐脏数据） | 0 RTT | **工程反模式**，仅限单机测试或完全不关心脏读的统计 | 任何生产强一致系统均应明令禁止 |
| **ReadIndex（批量心跳）** | 严格线性一致 | 1 RTT（可批量合并） | **零时钟假设**；唯一代价是心跳抖动会放大读尾延迟 | 控制面元数据、分布式锁、配置中心（如 etcd 默认） |
| **LeaseRead / Range Lease** | 有界时钟前提下线性一致 | 0 RTT | 依赖 $`T_{\text{lease}} < T_{\text{election}} / \text{drift}`$；**怕长 GC、VM 冻结、NTP 回调** | 高吞吐低延迟存储内核、专有物理机或严格控停顿的 Rust/C++ 服务（如 TiKV） |
| **Follower Read（ReadIndex 驱动）** | 单键线性一致（或配合 MVCC 快照一致） | Follower→Leader 1 次轻量元数据 RTT | 需容忍 Follower 追平 `applyIndex` 的短暂等待 | 读多写少且单 Leader 网卡/CPU 打满的热点分片 |
| **Stale / Closed Timestamp 历史读** | 因果或历史快照一致（非实时线性） | 0 RTT（就近任意副本） | 业务可接受毫秒至数秒级数据滞后 | 跨洲只读报表、服务发现 DNS、容灾降级备用保障（如 Consul `stale` / CockroachDB） |

一条最省事的落地原则：**凡是用带 STW 垃圾回收语言（Java / Go）编写、或者部署在共享宿主机虚拟化环境里的强一致控制面，默认先上 `ReadIndex` 批处理**，把批量窗口设在 1–2 ms，往往已经能扛住数万 QPS 且彻底免疫时钟与 GC 惊魂；只有当你实测出那 1 RTT 真的成了业务 P99 瓶颈，并且对节点时钟同步、单调时钟 API（`CLOCK_MONOTONIC` 而非墙钟 `CLOCK_REALTIME`）和停顿监控有硬保障时，再切入 `LeaseRead`。

### 5.2 成员变更选型：别在偶数集群与跨机房整批替换里翻船

- **常规单机故障替换 / 3 扩 5**：优先走 Learner 先追数据 + 单节点逐个变更。先用 Learner 把几十 GB 快照静默同步完，确认日志落后量足够小再提权成 Voter，绝不让空机器直接拉高多数派门槛。如果你自己在手写 Raft 引擎，务必把 Ongaro 2015 勘误刻在代码注释第一行：新主提交本任期 `no-op` 之前，拒绝任何成员变更提案。
- **需要一步替换多名节点（例如 3 节点老机房整批迁到 3 节点新机房）**：优先启用 Joint Consensus（`ConfChangeV2`）。如果硬用单节点变更做 3 换 3，必须经历 `3 → 4 → 3 → 4 → 3 → 4 → 3` 六次串行步骤，其中三次停在偶数规模 4 节点（容错能力和 3 节点一样都是 1 台，但多数派涨成 3/4，可用性反而变差）；而 Joint Consensus 一轮 $`C_{\text{old,new}} \to C_{\text{new}}`$ 直接原子完成，全程不留零交集空窗。

### 5.3 何时该离开「标准单组 Raft」

理解一项技术最好的方式，是知道它在哪儿会撞墙：
- **单组写入吞吐撞上单机磁盘 / 网卡天花板**：Raft 的强单主决定了所有写都必须经过唯一 Leader 串行定序，加机器只会拖慢多数派确认，绝不会扩容写吞吐。此时必须把数据分片，演化为 Multi-Raft（详见 [DIST-07](./07-raft-in-industry.md)）。
- **跨洲多活写入无法接受转发到单主的跨洋 1 RTT**：标准 Raft 要求所有写流量先汇总到主节点所在地，再跨洋复制到其他洲。如果你需要多地就近写入、冲突率又很低，就需要回看无主/多主共识路线（如 DIST-05 的 EPaxos）或松弛法定人数路线（如 DIST-08 的 Flexible Paxos）。
- **节点不受同一信任域管控，可能伪造任期或发送双面假消息**：Raft 只防崩溃故障（Crash-Fault Tolerant，CFT），遇到一个恶意篡改 `term=999999` 的拜占庭节点就能立刻瘫痪全网。这类跨机构、开放网络场景必须转向 BFT 协议族（见 DIST-17）。

---

## 六、可运行仿真：亲手复现 Figure 8 幽灵覆盖、Pre-Vote 与随机选举超时

纸上推演十遍，不如让代码把反例活生生跑出来。仓库自带零第三方依赖的纯标准库仿真器 `tools/sim.py`，直接运行以下命令即可一次性验证本章的三个核心量化结论：

```bash
python3 tools/sim.py raft
```

在默认随机种子（`--seed 42`）下，终端会打印出如下完全可复现的 JSON 结果：

```json
{
  "figure8": {
    "s5_votes_without_term4_rule": [
      "S2",
      "S3",
      "S4",
      "S5"
    ],
    "naive_rule_violates_safety": true,
    "s5_votes_with_term4_entry": [
      "S4",
      "S5"
    ],
    "raft_rule_prevents_overwrite": true
  },
  "prevote": {
    "isolated_ticks": 30,
    "term_without_prevote": 31,
    "term_with_prevote": 1
  },
  "randomized_election": {
    "trials": 500,
    "split_vote_rounds": 143,
    "first_round_win_rate_pct": 71.4
  }
}
```

逐项拆解这三组真实输出的数字含义：

1. **Figure 8 幽灵覆盖与铁律修复（`figure8`）**：
   - 仿真构造了前文 5 节点（`S1` 至 `S5`）的经典快照：`S1`、`S2`、`S3` 都拥有 `[(1, 1, "x=1"), (2, 2, "x=2")]`，`S4` 只有 `[(1, 1, "x=1")]`，孤立归队的 `S5` 带着 `[(1, 1, "x=1"), (2, 3, "x=9")]`。
   - 当没有本任期提交铁律时，按标准字典序 `(lastLogTerm, lastLogIndex)` 比较，`S5` 凭借 `term=3` 轻松赢走 `["S2", "S3", "S4", "S5"]` 整整 4 张选票（$`4 \ge 3`$），`naive_rule_violates_safety` 为 `true`——已复制到 3/5 节点的 `x=2` 被当场抹平。
   - 一旦 `S1` 追加并复制一条本任期条目 `(3, 4, "noop")` 到 `S2`、`S3`，同样再跑一遍 `up_to_date` 计票，`S5` 立刻在 `S2`、`S3` 吃闭门羹，选票暴跌至仅剩 `["S4", "S5"]` 共 2 票（$`2 < 3`$），`raft_rule_prevents_overwrite` 翻转为 `true`。

2. **Pre-Vote 拦截 Term 风暴（`prevote`）**：
   - 一个从 Term 1 起步的节点被网络隔离，经历 `isolated_ticks = 30` 次选举超时。
   - 未开启 Pre-Vote 时，每次超时都会无条件自增本地任期，归队时 `term_without_prevote` 已经飙到 31，只需发出一帧无效拉票包就能把全集群健康 Leader 踹下台；开启 Pre-Vote 后，隔离期间全部卡在 `Pre-Candidate` 试探态，`term_with_prevote` 纹丝不动保持在 1，归队对线上零冲击。

3. **随机选举超时的首轮收敛概率（`randomized_election`）**：
   - 仿真模拟 5 节点集群在 $`[150, 300]\text{ ms}`$ 区间内各自独立均匀抽取超时时间，设定网络广播冲突窗口 $`\Delta = 10\text{ ms}`$（即若第二快的节点在第一名发起选举后 10 ms 内也超时，两者广播交叉就会触发平票分流）。
   - 在 `trials = 500` 轮随机试验里，发生平票的轮数为 `split_vote_rounds = 143`，首轮直接选出唯一 Leader 的胜率 `first_round_win_rate_pct = 71.4%`。
   - 我们还可以用概率论的顺序统计量交叉验算这个结果：$`n = 5`$ 个服从 $`\text{Uniform}(0, L)`$（这里区间跨度 $`L = 150\text{ ms}`$）的独立随机变量，第一名与第二名间距 $`T_{(2)} - T_{(1)}`$ 的生存函数恰好是 $`(1 - \Delta / L)^n`$。代入 $`\Delta = 10`$、$`L = 150`$、$`n = 5`$：
   $$P(T_{(2)} - T_{(1)} \ge 10) = \left(1 - \frac{10}{150}\right)^5 = \left(\frac{14}{15}\right)^5 \approx 70.82\%$$
   理论期望平票轮数为 $`500 \times (1 - 0.7082) \approx 145.9`$，与仿真跑出的 143 轮、71.4% 高度吻合。同时这个公式也直观揭示了一个调参直觉：一旦集群跨机房部署导致 $`\Delta`$ 从 10 ms 涨到 60 ms，却还沿用默认的 `[150, 300] ms` 超时窗口，首轮胜率就会瞬间腰斩到 $`(90/150)^5 \approx 7.8\%`$，整个集群会反复平票选不出主——这正是跨广域网部署 Raft 必须按 RTT 等比例拉宽选举超时区间的数学依据。

---

## 参考文献

[1] Diego Ongaro, John Ousterhout, In Search of an Understandable Consensus Algorithm, USENIX ATC 2014 [https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro](https://www.usenix.org/conference/atc14/technical-sessions/presentation/ongaro)

[2] Diego Ongaro, John Ousterhout, In Search of an Understandable Consensus Algorithm (Extended Version) [https://raft.github.io/raft.pdf](https://raft.github.io/raft.pdf)

[3] Diego Ongaro, Consensus: Bridging Theory and Practice, Stanford University PhD Dissertation, 2014 [https://purl.stanford.edu/qr033xr6097](https://purl.stanford.edu/qr033xr6097)

[4] Diego Ongaro, Dissertation Source, Pre-built PDFs and Errata [https://github.com/ongardie/dissertation](https://github.com/ongardie/dissertation)

[5] Diego Ongaro, Bug in single-server membership changes, raft-dev mailing list, 2015-07-10 [https://groups.google.com/g/raft-dev/c/t4xj6dJTP6E/m/d2D9LrWRza8J](https://groups.google.com/g/raft-dev/c/t4xj6dJTP6E/m/d2D9LrWRza8J)

[6] Diego Ongaro, Safety of Raft single-server membership changes [https://gist.github.com/ongardie/a11f32b70581e20d6bcd](https://gist.github.com/ongardie/a11f32b70581e20d6bcd)

[7] Diego Ongaro, TLA+ Specification for the Raft Consensus Algorithm [https://github.com/ongardie/raft.tla](https://github.com/ongardie/raft.tla)

[8] Heidi Howard, Malte Schwarzkopf, Anil Madhavapeddy, Jon Crowcroft, Raft Refloated: Do We Have Consensus?, ACM SIGOPS Operating Systems Review 49(1), 2015 [https://doi.org/10.1145/2723872.2723876](https://doi.org/10.1145/2723872.2723876)

[9] Heidi Howard, Richard Mortier, Paxos vs Raft: Have we reached consensus on distributed consensus?, PaPoC 2020 [https://doi.org/10.1145/3380787.3393681](https://doi.org/10.1145/3380787.3393681)

[10] James R. Wilcox et al., Verdi: A Framework for Implementing and Formally Verifying Distributed Systems, ACM SIGPLAN PLDI 2015 [https://doi.org/10.1145/2737924.2737958](https://doi.org/10.1145/2737924.2737958)

[11] etcd-io/raft, Go Raft Consensus Library (ReadIndex, CheckQuorum, PreVote) [https://github.com/etcd-io/raft](https://github.com/etcd-io/raft)

[12] etcd-io/raft, ConfChangeV2 and Joint Consensus Implementation [https://github.com/etcd-io/raft/blob/main/confchange/confchange.go](https://github.com/etcd-io/raft/blob/main/confchange/confchange.go)

[13] etcd Documentation, etcd API Guarantees (Linearizable vs Serializable Reads) [https://etcd.io/docs/v3.5/learning/api_guarantees/](https://etcd.io/docs/v3.5/learning/api_guarantees/)

[14] HashiCorp Consul Documentation, Consensus Protocol [https://developer.hashicorp.com/consul/docs/architecture/consensus](https://developer.hashicorp.com/consul/docs/architecture/consensus)

[15] HashiCorp Raft, Cluster Membership and Suffrage Design [https://github.com/hashicorp/raft/blob/main/membership.md](https://github.com/hashicorp/raft/blob/main/membership.md)

[16] HashiCorp Raft, PR #530: Implement Pre-Vote Protocol [https://github.com/hashicorp/raft/pull/530](https://github.com/hashicorp/raft/pull/530)

[17] Siddon Tang (TiKV Blog), How TiKV Uses "Lease Read" to Guarantee High Performances, Strong Consistency and Linearizability, 2020 [https://tikv.org/blog/lease-read](https://tikv.org/blog/lease-read)

[18] CockroachDB Documentation, Architecture: Replication Layer [https://www.cockroachlabs.com/docs/stable/architecture/replication-layer.html](https://www.cockroachlabs.com/docs/stable/architecture/replication-layer.html)

[19] CockroachDB Documentation, Follower Reads and Closed Timestamps [https://www.cockroachlabs.com/docs/stable/follower-reads.html](https://www.cockroachlabs.com/docs/stable/follower-reads.html)

[20] Kyle Kingsbury (Jepsen), etcd 3.4.3 Analysis, 2020 [https://jepsen.io/analyses/etcd-3.4.3](https://jepsen.io/analyses/etcd-3.4.3)

---

[目录](./README.md) · [下一篇：DIST-07 同一种 Raft，八种工业魔改](./07-raft-in-industry.md)
