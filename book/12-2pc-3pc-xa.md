# DIST-12｜事务与协调｜原子提交的宿命：2PC、3PC 与协调者阻塞问题

> 当一笔跨节点写操作必须在「全员生效」与「全员撤销」之间二选一时，两阶段提交（2PC）为何注定会在协调者宕机的瞬间冻结所有参与者，而试图用超时消灭阻塞的三阶段提交（3PC）又为何会在异步网络分区里把数据撕成两半？读完这篇，你可以吃透原子提交协议的安全下界与阻塞根源，并看清现代分布式数据库如何借共识组与 RTT 折叠让 2PC 重获新生。

## 核心结论

- **原子提交与普通共识的核心分叉在于「一票否决权」**：共识算法允许集群从任意多数派提议中挑一个合法值，而原子提交协议（Atomic Commit Protocol, ACP）强制要求只要有哪怕一个参与者投票 `NO` 或在投票前崩溃，全局结果就必须回滚；只有全员都投 `YES` 时，系统才有资格（且无故障时必须）提交。
- **2PC 的阻塞窗口并非代码写砸了，而是交出决定权后的结构宿命**：参与者在收到 `Prepare` 后必须先把 `Prepared` 记录通过 `fsync` 强制刷盘，再回复 `Vote-YES`；从这一刻起到收到协调者最终指令之前，参与者落入 `Uncertain`（又称 `In-Doubt`）悬疑窗口，既不敢单边提交也不敢单边回滚，只能死守行锁干等，直至协调者恢复。
- **IBM R* 提出的 Presumed Abort 是工业界压降 2PC 磁盘开销的默认标配**：传统 Presumed Nothing 2PC 无论提交还是回滚都要付出多轮同步刷盘与 ACK；Mohan 团队（1986）把「查无记录」的默认语义定义为回滚，直接把回滚路径与只读分支的强制 `fsync` 削减为零，成为 X/Open XA 与主流关系型数据库的默认实现。
- **教科书 3PC 用活性换坏了安全性，几乎绝迹于现代生产数据库**：Skeen（1981）在 `Prepare` 与 `Commit` 之间塞入 `Pre-Commit` 阶段并引入超时自决，虽在无分区的崩溃-停机模型里实现了非阻塞，但一旦真实网络发生分区，收到 `Pre-Commit` 的分区 A 超时提交、未收到该消息的分区 B 超时回滚，原子性当场击穿。
- **现代工业界消灭 2PC 阻塞与高延迟的真正解法，不是换用 3PC，而是「高可用协调者 + 提交 RTT 折叠」**：Gray 与 Lamport（2006）用 Paxos Commit 证明 2PC 只是容错数 $`F = 0`$ 的退化共识；Spanner 把协调者放进 Paxos 组（2PC-over-Paxos）彻底拔掉单点，CockroachDB（Parallel Commits）与 TiDB（Async Commit / 1PC）进一步将状态写与锁写流水线化，把广域网提交关键路径压缩到 1 个 RTT。

---

## 一、跨库转账的古老诅咒：Jim Gray 1978 与 X/Open XA 的两阶段约定

把时间拨回 1970 年代末。单机关系型数据库刚刚借着预写日志（WAL）和两阶段锁（2PL）站稳脚跟，工程师们很快就被业务推向了下一个棘手场景：一笔跨行转账【示意】要从波士顿机房的账户表里扣掉 100 美元，同时给旧金山机房的账户表加上 100 美元。在单台主机上，这两条 `UPDATE` 共用同一个事务日志和同一个提交点，哪怕磁盘刚写一半遭遇停电，重启后回放 WAL 也能干脆地全留或全撤。可一旦两张表拆到了两台由不可靠网络相连的独立机器上，那个天然唯一的「原子提交点」凭空蒸发了。

如果客户端自作聪明，先后向两台数据库各发一条本地 `COMMIT`，灾难马上就会登门拜访：波士顿节点顺利提交并释放了锁，旧金山节点却在收到命令前突然断电、磁盘写满或者触发了唯一索引约束回滚。结果钱从波士顿人间蒸发，旧金山查无此款，系统留下了永恒的撕裂状态。要堵住这个窟窿，必须在所有参与节点之间架起一套分布式原子提交协议（Atomic Commit Protocol, ACP），严格守住四条公理（形式化定义可溯源至经典恢复理论与 Guerraoui 的分析[[1]](https://doi.org/10.1007/s446-002-8027-4)）：

1. **一致性（Agreement）**：没有任何两个参与者可以做出相反的最终决定（绝不允许一个提交、一个回滚）。
2. **合法性（Validity）**：若任意参与者投票 `NO`，最终决定必为 `ABORT`；若最终决定为 `COMMIT`，则必然所有参与者都投过 `YES`。
3. **非平凡性（Non-Triviality）**：若所有参与者都投了 `YES` 且全程未发生任何故障，最终决定必为 `COMMIT`（堵死「不管三七二十一永远回滚」这种偷懒协议）。
4. **终止性（Termination）**：在满足相应故障假设的前提下，每个存活的参与者最终都能得出明确裁决。

1978 年，图灵奖得主 Jim Gray 在他那份后来被奉为数据库操作系统圣经的讲义《Notes on Data Base Operating Systems》里，首次系统梳理了工业界此前口耳相传的恢复与协调技巧，把「两阶段提交（Two-Phase Commit, 2PC）」正式写进了学术文献[[2]](https://doi.org/10.1007/3-540-08755-9_9)。几乎同一时期，Xerox PARC 的 Butler Lampson 与 Howard Sturgis 在 1979 年流传甚广的技术报告《Crash Recovery in a Distributed Data Storage System》里，从「稳定存储（Stable Storage）」与可重入崩溃恢复的第一性原理出发，独立推导出了等价的两阶段原子写协议[[3]](https://bwlampson.site/21-CrashRecovery/Abstract.html)。有趣的是，Lampson 与 Sturgis 的那份报告当年始终未以独立论文正式发表，却靠着打印复印件在学术界和工业界传阅了整整一代人。

2PC 的核心直觉像极了教堂婚礼上的神父宣誓，把一次「盲目提交」拆成「表态锁定」与「统一下锤」两轮通信：

- **第一阶段（投票阶段 / Prepare Phase）**：引入一个中心角色——事务协调者（Coordinator，在标准体系里称事务管理器 TM）。事务的本地读写全部跑完后，协调者向所有参与者（Participant，即资源管理器 RM）广播 `Prepare(txn_id)`。每个参与者检查本地约束、写入全部重做日志（Redo）与撤销日志（Undo），并把一条 `Prepared` 状态记录通过 `fsync` 强制刷进磁盘，确保即便自己下一秒断电重启也不会失忆。做完这一切，参与者才能向协调者回复 `Vote-YES`；倘若本地校验不通过、锁冲突或超时，它直接回滚本地修改并回复 `Vote-NO`。
- **第二阶段（决断阶段 / Commit Phase）**：协调者收集所有参与者的选票。只要拿到全员 `Vote-YES`，协调者便把全局 `COMMIT` 决策强刷到自己的持久化 WAL 里——这一声落盘的脆响就是整笔分布式事务真正的「原子提交点（Commit Point）」。随后协调者向所有参与者广播 `Commit`，参与者收到后将本地 `Commit` 记录落盘、释放事务持有的全部行锁，并回传 `ACK`。相反，只要哪怕有一位参与者投了 `Vote-NO` 或投票超时，协调者就记下 `ABORT` 并广播通知全员回滚。

1991 年，行业标准组织 X/Open（后并入 The Open Group）把这套两阶段约定固化成了跨厂商的 C 语言接口规范《Distributed Transaction Processing: The XA Specification》（文档编号 C193）[[4]](https://pubs.opengroup.org/onlinepubs/009680699/toc.pdf)。XA 规范清晰切分了三个角色：应用程序（AP）、事务管理器（TM）与资源管理器（RM），用 `xa_start`、`xa_end`、`xa_prepare`、`xa_commit`、`xa_rollback` 与 `xa_recover` 一组函数，把异构关系型数据库、消息队列甚至老式大型机事务监控器强行拧进了同一把原子大伞之下。

![原子提交协议五十年演进：从 2PC 阻塞宿命到云原生无阻塞变种](assets/12-2pc-3pc-xa/fig-01.svg)

然而，2PC 用两轮通信换来干净利落的原子性，却在协议骨子里埋下了一颗谁也拆不掉的定时炸弹。五十年来，从 Skeen 的 3PC、Mohan 的 R* 优化、Gray 与 Lamport 的 Paxos Commit，一直到今天 Spanner、CockroachDB 与 TiDB 的云原生事务引擎，几乎所有演进都在围绕着这颗炸弹以及它连带的磁盘与延迟开销展开反复博弈。

---

## 二、不可回避的「悬疑窗口」：为什么 2PC 在协调者宕机时必然阻塞

初次接触 2PC 的工程师常常会冒出一个朴素的反问：「如果协调者发完 `Prepare` 之后宕机了，参与者等个五秒超时，大家自己商量一下或者直接回滚不就行了吗？」

答案是冷酷的：绝对不行。只要参与者已经回复了 `Vote-YES`，哪怕全集群所有存活的参与者凑在一起开圆桌会议，也无法在协调者失联时安全地做出任何单边裁决。要看清这个死结，必须精准定位参与者状态机里的「交权边界」。

### 2.1 不确定窗口（Uncertain / In-Doubt Window）的数学解剖

把每个参与者的生命周期画成一条时间轴，里面存在两个截然不同的区段：

- **交权之前（Init / Active 态）**：在回复 `Vote-YES` 之前，参与者手握完整的单边否决权。如果迟迟等不到协调者的 `Prepare`，或者本地发生死锁、磁盘报错，参与者可以坦然单方面回滚并释放锁。哪怕协调者随后发来 `Prepare`，参与者只需冷冷回复一句 `Vote-NO`（或直接查无此事务），全局依然安全收敛到 `ABORT`。
- **交权之后（Uncertain / Prepared 态）**：一旦参与者把 `Prepared` 记录强刷落盘并向协调者发出 `Vote-YES`，它就亲手签署了一份「卖身契」——向协调者立下军令状：「我已经把数据、Redo/Undo 日志和排他锁全部冻结妥当，无论接下来你让我提交还是回滚，哪怕我中途断电重启十次，我都能照办不误。」

致命的窗口恰好就在这之后打开。设想一个两参与者集群（`P1` 与 `P2`）正在执行一笔事务 `T1`【示意】：协调者 `C` 发出 `Prepare(T1)`，`P1` 和 `P2` 均已将 `Prepared` 刷盘并回传了 `Vote-YES`。就在两张赞成票飞回协调者 `C` 的那一瞬间，`C` 所在宿主机的电源模块突然烧毁（或者交换机端口掉线导致 `C` 彻底失联）。

![2PC 致命阻塞窗口：参与者投下 YES 后协调者在决策刷盘前宕机](assets/12-2pc-3pc-xa/fig-02.svg)

此时此刻，活着的 `P1` 和 `P2` 互相发消息打听近况，发现两人都处于 `Uncertain` 状态且都投了 `Vote-YES`。站在上帝视角之外的 `P1` 面前，存在两种它从本地消息历史里根本无法区分的平行宇宙：

- **宇宙甲**：协调者 `C` 在断电前的最后一微秒已经收齐了两张 `YES`，把 `COMMIT` 写进了本地持久化磁盘，甚至可能已经把结果告诉了某个正要重启的第三参与者 `P3`（或者客户端已经拿到返回）；此时如果 `P1` 和 `P2` 贸然超时回滚，系统就陷入「部分提交、部分回滚」的灾难性裂脑。
- **宇宙乙**：协调者 `C` 在断电前压根没收到 `P2` 的 `YES`（或者本地超时决定放弃），并在死前已经把 `ABORT` 写进了磁盘（或遵循 Presumed Abort 重启后将查无记录的事务视为回滚）；此时如果 `P1` 和 `P2` 见两人都投了 `YES` 就擅自提交，等 `C` 修好重启后核对记录，同样是灾难性裂脑。

有人或许会较真：「在刚才只有 `P1`、`P2` 两个参与者的例子里，如果 `P1` 和 `P2` 确认全员（无第三者）都在场且都处于 `Uncertain` 态，证明没人收到过 `Commit` 或 `Abort`，那岂不是能集体商量决定？」还是不行。因为即使所有参与者在场，只要协调者 `C` 可能已经把决定写进了自己那块还没修好的磁盘里（或者在死前已经给客户端返回了成功），参与者擅自反转就会在 `C` 复活后破坏一致性。就算把 `C` 只做记录、不向外部泄露的极端假设加上，只要有哪怕一个参与者在收到 `Commit` 后与 `C` 一同宕机，剩下的所有参与者依然无法分辨刚才那位失联同伴到底收没收到过 `Commit`。

这正是 Dale Skeen 与 Michael Stonebraker 在 1983 年 IEEE TSE 论文里给出的「非阻塞充要条件」定理[[5]](https://doi.org/10.1109/TSE.1983.236608)：如果一个原子提交协议的状态转换图里，存在某个全局可达的并发状态集合 $`C(s)`$（意即当某节点处于本地状态 $`s`$ 时，其他节点可能同时所处的状态集合），既包含能单步走向 `COMMIT` 的状态，又包含能单步走向 `ABORT` 的状态，那么这个协议在节点崩溃时就必然阻塞。而在 2PC 中，`Uncertain` 状态的并发集合同时覆盖了 `Commit` 与 `Abort`（协调者可能已提交，也可能已回滚），因此 2PC 在结构上就被锁死为一种阻塞协议（Blocking Protocol）。

### 2.2 WAL 强制刷盘铁律：少一次 `fsync` 就会酿成违约

为什么前文反复强调参与者必须在回复 `Vote-YES` 之前把 `Prepared` 日志强制刷盘（Force-Write，即调用 `fsync` / `fdatasync` 把操作系统页缓存冲刷到持久化介质），而不是先回消息再异步落盘？

![2PC 参与者状态机与 WAL 强制刷盘（Force-Write）铁律](assets/12-2pc-3pc-xa/fig-03.svg)

顺着状态机推演一次反例就能明白：如果 `P1` 先把 `Vote-YES` 发给协调者，随后还没来得及把 `Prepared` 记录和本地修改的 Redo 页冲刷到磁盘就遭遇断电，协调者收齐所有 `YES` 后将 `COMMIT` 写盘并通知 `P2` 提交。几分钟后 `P1` 重启，翻遍本地 WAL 找不到任何关于 `T1` 的痕迹，只能当这笔事务从未发生过。于是 `P2` 永久生效、`P1` 凭空消失——参与者亲口许下的诺言因为偷懒少做一次 `fsync` 而彻底作废。

同理，协调者也在 `COMMIT` 落盘的时机上背负着铁律：必须在向任何参与者发出 `Commit` 指令之前，先把全局 `COMMIT` 决策强制刷入自己的 WAL。否则如果协调者先发了 `Commit` 让 `P1` 执行完毕，自己紧接着在刷盘前宕机，重启后失忆以为 `T1` 没提交过而广播 `Abort`，`P1` 已交、`P2` 已撤，同样瞬间击穿原子性。

把这几条铁律加总起来，经典 2PC 暴露出两大痛点：

1. **可用性软肋（阻塞放大效应）**：一旦协调者单点宕机（且没有高可用替身），所有处于 `Uncertain` 窗口的参与者被迫无限期持有行锁、间隙锁与 Undo 段。在关系型数据库里，一条热点商品库存行被悬挂的 2PC 事务锁死，哪怕只有 1 笔事务卡住，几秒钟内就能让上游整个微服务线程池排队打满，演变成雪崩级故障。
2. **吞吐量软肋（同步 I/O 与 RTT 税）**：在标准 2PC（后文称 Presumed Nothing）下，一笔跨越 $`N`$ 个参与者的事务完成提交，至少需要 2 轮跨节点网络往返（`Prepare/Vote` + `Commit/ACK`），外加协调者与参与者各自多次同步 `fsync` 刷盘。在 1980 年代机械硬盘一次 `fsync` 动辄 10–15 ms 的年代，这笔同步刷盘开销几乎把分布式事务的 TPS 压到了地板上。

---

## 三、向磁盘省出一条生路：IBM R* 的 Presumed Abort 与 Presumed Commit

面对经典 2PC 昂贵的磁盘强制刷盘成本，1980 年代初 IBM 圣何塞研究实验室（IBM San Jose Research Laboratory）在研发全球最早一批真正落地的分布式关系型数据库 R*（System R 的分布式继承者）时，C. Mohan、Bruce Lindsay 与 Ron Obermarck 提出了一个拍案叫绝的优化思路，并于 1986 年正式发表在 ACM TODS 上[[6]](https://doi.org/10.1145/7239.7266)。

Mohan 团队盯着标准 2PC 的日志纸带看出了一个荒诞的浪费：在经典 2PC（他们戏称为 Presumed Nothing，即「啥也不假设」）里，只要协调者或参与者宕机重启，面对磁盘里查不到的事务 ID，协调者必须保守地留存完整记录直到全员确认完毕，导致哪怕一笔最终回滚的事务，协调者也要同步 `fsync` 一条 `Abort` 日志，并且傻等所有参与者回复 `ACK` 后才敢把事务从内存表里清掉。更离谱的是，对于压根没改过任何数据的只读参与者，标准 2PC 依然强迫它跟着跑完两轮通信、老老实实记日志。

能不能给「查无此事务」提前约定一个全局缺省含义？沿着这个脑洞，R* 团队切出了两条截然不同的演进支线：Presumed Abort（PA，推定回滚）与 Presumed Commit（PC，推定提交）。

![WAL 强制刷盘清单对决：Presumed Nothing、Presumed Abort 与 Presumed Commit](assets/12-2pc-3pc-xa/fig-04.svg)

### 3.1 Presumed Abort（PA）：把回滚与只读路径的刷盘压成零

Presumed Abort 的核心约定只有一句话：如果协调者在内存事务表和本地 WAL 里都查不到某个事务的记录，它一律向询查者回答 `ABORT`。

别小看这句看似不起眼的缺省规则，它在协议里引发了一连串漂亮的连锁瘦身[[6]](https://doi.org/10.1145/7239.7266)：

- **回滚路径零强制刷盘、零 ACK**：当协调者因为收到某参与者的 `Vote-NO` 或等待超时决定回滚事务时，它根本不需要把 `Abort` 写进磁盘，只需直接删掉内存里的事务上下文，向所有投过 `YES` 的参与者群发一条 `Abort` 通知即可，甚至连参与者的 `ACK` 都不用等。万一某个参与者没收到这条 `Abort` 通知（或中途重启），它醒来后主动找协调者打听 `T1` 的结局，协调者查表发现「查无此人」，按 PA 约定立刻回复 `ABORT`——结果分毫不差。参与者收到 `Abort` 后本地回滚写一条非强制（异步）的 `Abort` 日志即可，也不用等刷盘就能释锁。
- **只读分支一键退场（Read-Only Optimization）**：如果某个参与者在本地执行期间压根没有修改任何数据，收到 `Prepare` 后它完全不必写 `Prepared` 日志、也不必留在第二阶段凑热闹，而是直接释放读锁，向协调者回复一张特殊选票 `Vote-Read-Only`，从此退出该事务。协调者收到后立刻把它从参与者名单里划掉；倘若全员都是只读参与者，整笔事务甚至连第二阶段和任何一条强制 WAL 都不需要，一轮结束。
- **提交路径维持严谨**：对于确实需要修改数据并最终提交的事务，PA 丝毫没有降低安全门槛——协调者收到全员 `YES` 后，仍须将 `COMMIT` 强制 `fsync` 落盘，随后发 `Commit` 并等待所有写参与者强刷 `Commit` 后回传 `ACK`，最后协调者写一条非强制的 `End` 日志即可安全忘却事务。

### 3.2 Presumed Commit（PC）：为何理论上更诱人，工业界却很少采纳

既然线上业务里成功提交的事务远远多于回滚的事务（往往高达 95% 以上），一个自然而然的反问浮出水面：为什么不把缺省语义反过来，约定「查无此记录一律推定为 `COMMIT`」，把省刷盘、省 ACK 的大红利让给占绝大多数的提交路径呢？

这就是 R* 论文提出的另一套变体 Presumed Commit（PC）[[6]](https://doi.org/10.1145/7239.7266)。它的初衷很美好：在提交路径上，参与者收到 `Commit` 后只需写一条异步日志（省掉 1 次强制 `fsync`）且不需要向协调者回复 `ACK`，协调者发出 `Commit` 后即可忘却事务。

可当你把崩溃恢复的边界推演一遍，就会发现 PC 藏着一个致命的「失忆陷阱」：假设协调者在发完 `Prepare` 之后、收齐选票之前突然宕机重启。它内存里的状态全丢了，本地磁盘里又还没来得及写任何决定。此时某个投过 `Vote-YES` 的参与者醒来问协调者：「`T1` 到底交还是撤？」如果协调者查不到记录就按 PC 规则盲目回答 `COMMIT`，而另一个参与者其实早就本地超时单方面回滚了，原子性当场爆炸。

为了堵住这个漏洞，Mohan 团队被迫在 PC 协议的起点给协调者加上了一条沉重的紧箍咒：协调者在发出第一条 `Prepare` 消息之前，必须先把一条包含全部参与者名单的 `Collecting` 记录强制 `fsync` 落盘。这样一旦协调者在收集选票中途宕机，重启后能凭着这条 `Collecting` 记录认出「这笔事务当年没走完，必须强制回滚」并强刷一条 `Abort` 记录留底。

算一笔冷酷的磁盘开销清单就能看出 PC 为什么在工程落地中输给了 PA：

| 协议变体 | 协调者强制 `fsync`（提交） | 参与者强制 `fsync`（提交） | 协调者强制 `fsync`（回滚） | 只读事务强制 `fsync` | 正常提交是否省 ACK |
|---|---|---|---|---|---|
| 经典 2PC（Presumed Nothing） | 1 次（`Commit`） | 2 次（`Prepared` + `Commit`） | 1 次（`Abort`） | 视实现 1–2 次 | 否 |
| R* Presumed Abort（PA） | 1 次（`Commit`） | 2 次（`Prepared` + `Commit`） | **0 次** | **0 次** | 否（回滚省 ACK） |
| R* Presumed Commit（PC） | **2 次**（`Collecting` + `Commit`） | **1 次**（仅 `Prepared`） | 2 次（`Collecting` + `Abort`） | 协调者仍需 1 次（`Collecting`） | **是** |

对协调者而言，PC 非但没省下刷盘，反而在正常提交路径上多出了 1 次强制 `fsync`（`Collecting`），而且对极其常见的跨库只读查询也强行收税（虽然 1993 年 Butler Lampson 与 David Lomet 提出过一种新式 PC 优化，借持久化少量崩溃区间元数据免去了 `Collecting` 强刷，代价是恢复逻辑显著复杂化并需长期保留崩溃边界表）。综合消息数、协调者热点瓶颈与实现复杂度，X/Open XA、ISO OSI-TP、IBM DB2、Oracle 与 PostgreSQL 生态几乎清一色倒向了简单、干净且零回滚负担的 Presumed Abort。

不过必须清醒地看到：无论 PA 还是 PC，解决的都只是无故障稳态下的 I/O 与消息税。只要协调者在参与者投下 `Vote-YES` 之后宕机，2PC 的 `Uncertain` 阻塞宿命纹丝未动。

---

## 四、3PC 的悲情豪赌：Skeen 如何用超时换活性，又如何在分区里把安全输个精光

其实早在 Mohan 发表 Presumed Abort 的五年前，1981 年加州大学伯克利分校的博士生 Dale Skeen（师从后来同获图灵奖的 Michael Stonebraker）就在 ACM SIGMOD 会议上发表了著名的《Nonblocking Commit Protocols》[[7]](https://doi.org/10.1145/582318.582339)，直指 2PC 最痛的那根神经——协调者阻塞。

Skeen 敏锐地发现了 2PC 之所以不敢超时自决的根本症结：在 2PC 里，从 `Uncertain`（`Prepared`）到 `Committed` 之间没有缓冲隔离带。这意味着当参与者 `P1` 停在 `Uncertain` 态时，它无法排除「另一个节点此刻已经完成提交」的可能性，同时也无法排除「另一边根本没凑齐 `YES` 票」的可能性。两种结局直接贴脸，谁也不敢迈出第一步。

### 4.1 拆开贴脸的两种命运：引入 `Pre-Commit` 缓冲层

Skeen 的破局思路极具数学美感：既然 `Prepared` 和 `Committed` 之间缺一道隔离墙，那就硬生生插进第三个阶段，把原来的两阶段拉长成三阶段提交（Three-Phase Commit, 3PC）[[7]](https://doi.org/10.1145/582318.582339)：

1. **阶段一（CanCommit）**：协调者询问所有参与者能否提交（`CanCommit?`），参与者检查本地锁与约束条件后回复 `Vote-YES`（进入 `Ready` / `Waiting` 态）或 `Vote-NO`（直接中止）。注意，此时仅做可行性表态，尚未把状态推进到不可逆的提交边缘。
2. **阶段二（PreCommit）**：只有收齐全员 `Vote-YES`，协调者才向所有人广播 `PreCommit`。参与者收到后将状态持久化推进至 `Pre-Commit` 态，并回传 `ACK`。如果协调者在阶段一超时或收到任意 `NO`，直接广播 `Abort`。
3. **阶段三（DoCommit）**：协调者收齐全部 `PreCommit` 的 `ACK` 后，广播最终指令 `DoCommit`，参与者正式提交并释放资源。

这道多出来的 `Pre-Commit` 缓冲墙，在理想化的「同步网络 + 纯崩溃停机（Fail-Stop，无网络分区）」模型里，神奇地建立了一条单调安全隔离性质：

- 如果全集群里有任何一个节点已经踏进了 `Committed` 态，那么它必然是在收齐全员 `PreCommit ACK` 之后收到 `DoCommit` 的——也就是说，绝不可能还有任何存活节点停留在 `Init` 或尚未投 `YES` 的状态，所有存活节点至少都已经进入了 `Pre-Commit` 态。
- 反过来，如果某个存活节点在超时后发现自己还停留在 `Ready`（没收到过 `PreCommit`），或者新选出来的替补协调者巡检存活节点发现有人没收到 `PreCommit`，那么它就能笃定：全集群肯定还没有任何节点进入 `Committed` 态，因此放心地全局 `ABORT` 是安全的。
- 而一旦参与者已经进入 `Pre-Commit` 态却迟迟等不到 `DoCommit`（协调者宕机），它知道「既然协调者已经发出了 `PreCommit`，就证明全员在阶段一全都投了 `YES`」，于是在超时之后果断自动推进为 `COMMIT`（或由新选出的协调者收集状态，只要见到任何存活节点处于 `Pre-Commit`，就统一推进 `DoCommit`）。

就这样，3PC 给所有可能卡住的节点都配上了超时出口：停在 `Ready` 等不到 `PreCommit`？超时 `ABORT`；停在 `Pre-Commit` 等不到 `DoCommit`？超时 `COMMIT`。在论文假设的「无网络分区、消息延迟有严格上界」的乌托邦里，3PC 真的彻底消灭了阻塞。

### 4.2 现实网络的一记耳光：Pre-Commit 期间的分区脑裂反例

可惜，真实的数据中心网络从来不给 Skeen 的同步假设留情面。光缆被挖断、核心交换机 TOR 端口黑洞、操作系统网卡软中断打满或者一次 10 秒的 JVM Full GC，都会瞬间把集群切裂成互不相通的孤岛——在分布式系统的眼里，一个被网络分区隔离的活节点和一个彻底断电宕机的死节点，在有限时间内根本无法区分（见 DIST-03 的 FLP 与异步故障检测边界）。

现在，把 3PC 放到最普通不过的一次异步网络分区里，看看会发生什么惨剧。设想协调者 `C` 与两个参与者 `P1`、`P2` 刚刚跑完阶段一，两者全都回复了 `Vote-YES` 并处于 `Ready` 态：

![3PC 的致命反例：Pre-Commit 期间网络分区触发双侧脑裂](assets/12-2pc-3pc-xa/fig-05.svg)

1. 协调者 `C` 准备广播 `PreCommit`。发给 `P1` 的 `PreCommit` 顺利抵达，`P1` 欢欢喜喜进入 `Pre-Commit` 态。
2. 就在同一瞬间，核心交换机发生链路故障，把 `P2` 彻底隔离在了分区 B 里——`C` 发给 `P2` 的 `PreCommit` 被网络黑洞静默吞噬。紧接着，协调者 `C` 自己也发生宕机或与两侧失联。
3. 计时器开始滴答走字，超时线一到，两边的 3PC 状态机各自一丝不苟地执行起论文里的非阻塞规则：
   - **分区 A 的 `P1`**：看着自己本地写得明明白白的 `Pre-Commit` 状态，心想「全员都投了 `YES`，协调者挂了，按规则我超时自动推进 `COMMIT`」——于是把数据永久提交并对外释放了锁。
   - **分区 B 的 `P2`**：死死盯着本地的 `Ready` 状态，迟迟没等到 `PreCommit`，心想「协调者肯定是在阶段一就放弃了或者挂了，按规则我超时自动执行 `ABORT`」——于是干脆利落地回滚了本地所有修改。
4. 几分钟后交换机重启，网络分区愈合。可数据库已经陷入了最可怕的境地：同一笔事务在 `P1` 永久生效，在 `P2` 彻底撤销，原子性（Agreement）被当场击穿。

更耐人寻味的是，哪怕在 3PC 里引入所谓的「终止协议（Termination Protocol）」——规定超时后先在存活节点间选出新协调者、收集所有存活节点的状态再裁决——在网络分区下依然无济于事：分区 A 里的节点互相通信，选出新协调者 A，只看得到处于 `Pre-Commit` 的 `P1`，果断下令提交；分区 B 里的节点自成一派，选出新协调者 B，只看得到处于 `Ready` 的 `P2`，果断下令回滚。哪怕进一步强加「只有占全局多数派 $`> N/2`$ 的分区才允许做裁决」的 Quorum 约束（Skeen 自己在后续论文里也讨论过 Quorum 终止协议[[5]](https://doi.org/10.1109/TSE.1983.236608)），结果又是什么呢？一旦发生对称分区或者节点数不足多数派，少数派依然被迫阻塞，而且在 `Pre-Commit` 未能复制到多数派的情况下，新协调者照样要面临到底怎么在异步环境下达成全局共识的老问题——兜了一大圈，其实已经撞进了 Paxos 共识的大门。

这就解释了分布式系统史上一个著名的讽刺现象：

- **2PC 在故障时选择保安全性（Safety）、牺牲活性（Liveness）**：协调者一死，全员持锁原地不动，业务虽然卡住，但数据绝对不会裂开。
- **3PC 在分区时为了强保活性（Liveness），直接把安全性（Safety）献祭了**：既多花了一整轮网络 RTT（稳态延迟从 2 RTT 涨到 3 RTT），又在最需要备用保障的网络分区时刻引发静默数据撕裂。

对于数据库内核工程师而言，「宁可卡死等人工介入，绝不容忍静默数据损坏」是刻在骨子里的底线。这也是为什么四十五年过去，3PC 除了活跃在计算机系的期末考卷和面试八股文里，几乎在现代主流生产数据库（Oracle、MySQL、PostgreSQL、Spanner、CockroachDB、TiDB）里难觅踪影。

---

## 五、图灵奖得主的终极和解：Gray & Lamport 2006 的 Paxos Commit

既然 2PC 死在「单点协调者」，而 3PC 死在「异步网络下盲信超时」，那么在异步不可靠网络里，究竟有没有办法在绝不牺牲一丁点安全性的前提下，彻底解决协调者宕机阻塞问题？

2006 年，数据库事务宗师 Jim Gray 与分布式共识宗师 Leslie Lamport 联手在 ACM TODS 发表了里程碑论文《Consensus on Transaction Commit》[[8]](https://doi.org/10.1145/1132863.1132867)（最初于 2004 年以微软研究院技术报告 `MSR-TR-2003-96` 公开），用一套极其优雅的统一视角，终结了学术界争论了二十多年的「原子提交 vs 分布式共识」之谜。

### 5.1 为什么 2PC 会阻塞？因为它的容错数是零

Gray 与 Lamport 在论文开篇就抛出一句振聋发聩的洞察：经典两阶段提交（2PC）并非独立于共识算法之外的特殊协议，它仅仅是把一个容错数为 $`F = 0`$ 的退化版共识实例套在了协调者身上。

拆解一下这句话的威力：在 2PC 里，真正负责「记住每个参与者投了什么票、并最终定下 `COMMIT/ABORT` 裁决」的，只有那唯一的一台协调者。因为只有 1 个副本（$`2F + 1 = 1 \implies F = 0`$），它连 1 台机器的宕机都容忍不了；一旦这唯一的副本失联，整个系统的决策记忆就进入了黑盒，所有人只能干等它醒来。

那么，顺理成章的解法是什么？把那 1 台脆弱的单点协调者，替换成由 $`2F + 1`$ 个 Acceptor 节点组成的 Paxos 容错集群，只要有任意 $`F + 1`$ 个 Acceptor 存活且互联，协议就能在不依赖任何同步超时假设的情况下永不阻塞地推进，同时凭借 Paxos 多数派交集定理（见 DIST-04）在任意网络分区下死守安全性，绝对不会像 3PC 那样脑裂[[8]](https://doi.org/10.1145/1132863.1132867)。

### 5.2 Paxos Commit 的核心架构：为每个资源管理器跑一个 Paxos 实例

值得注意的是，Gray 与 Lamport 并没有简单粗暴地「先用 2PC 收集票，再把最终决定写进一个 Paxos 组」（那种直觉做法在他们之前已有研究，但如果在收齐票后、写入 Paxos 之前协调者挂掉，依然容易产生额外等待或重复提案）。Paxos Commit 的精妙之处在于把每个参与者（Resource Manager, RM）的投票本身直接变成一个独立的 Paxos 共识实例：

- **节点角色划分**：假设一笔事务涉及 $`N`$ 个资源管理器（`RM_1` .. `RM_N`），协调记忆由 $`2F + 1`$ 个 Acceptor 节点共同承担，外加一个无状态的牵头 Leader（协调者提议者，挂了随时可换）。
- **独立共识映射**：每个 `RM_i` 对应一个专属的 Paxos 共识实例 $`I_i`$，该实例的合法共识值只有两个：`Prepared` 或 `Aborted`。
- **正常无故障路径（Fast Path）**：
  1. Leader 向所有 `RM_i` 发送 `Prepare`（等价于发起投票）。
  2. 每个 `RM_i` 决定提交后，把本地 `Prepared` 强制落盘，但不再把 `Vote-YES` 单点发给 Leader，改由各参与者直接把 Phase 2a（`Prepared`）并行广播给全部 $`2F + 1`$ 个 Acceptor（巧妙借用了 Fast/Phase-2 跳步：提前约定 Ballot 0 的提案权归各 `RM_i` 自己用于提议 `Prepared`，省掉一次 Leader 中转）。
  3. 每个 Acceptor 收到 `RM_i` 的 `Prepared` 后持久化落盘，并向 Leader 回复 Phase 2b 确认。
  4. 只要 Leader 针对每一个 `RM_i` 都收到了至少 $`F + 1`$ 个 Acceptor 的 `Prepared` 确认，事务的全局 `COMMIT` 裁决就在数学上尘埃落定，Leader 随即向所有 `RM_i` 广播 `Commit`；反之，只要针对任意一个 `RM_k` 达成了 `Aborted` 共识，事务全局回滚。
- **故障接管路径（Leader 宕机时）**：
  - 哪怕牵头 Leader 在任何毫秒突然断电，备用 Leader 随时可以接管。它只需用更高的 Ballot 编号向 $`F + 1`$ 个 Acceptor 发起标准 Paxos Phase 1 探查：
    - 对每一个 `RM_i`，如果多数派 Acceptor 里尚未锁定 `Prepared` 值，新 Leader 就可以合法地在实例 $`I_i`$ 里提议并锁定 `Aborted`；
    - 如果此前旧 Leader 已经让某个 `RM_i` 的 `Prepared` 在多数派 Acceptor 上成型，根据 Paxos 的安全不变量，新 Leader 在 Phase 1 必然读到该值并只能继续维持 `Prepared`；
    - 最终新 Leader 只要看清这 $`N`$ 个实例里是否全员为 `Prepared`，就能得出全集群唯一、不可篡改的 `COMMIT` 或 `ABORT` 裁决，然后广播给所有参与者彻底解锁。

### 5.3 延迟与消息开销的精确核算

Paxos Commit 最让工程师拍案的，是它在无故障路径上的惊人效率：

- **消息延迟与写盘次数**：从 Leader 发出 `Prepare` 算起，经典 2PC 到达协调者做出 `COMMIT` 裁决需要 2 步消息延迟（`Leader -> RM -> Leader`），把结果送达全部 RM 为 3 步，关键路径包含 2 次串行稳定存储写（RM 刷 `Prepared` + 协调者刷 `Commit`）；Paxos Commit 借由 RM 直发 Acceptor 跳步，到达 Leader 做出 `COMMIT` 裁决只需 3 步消息延迟（`Leader -> RM -> Acceptor -> Leader`），送达全部 RM 为 4 步——也就是说，只比经典 2PC 多付出区区 1 步单向消息延迟，而关键路径上的串行稳定存储写依然保持完全一致的 2 次（RM 刷 `Prepared` + Acceptor 并发刷 Phase 2a）[[8]](https://doi.org/10.1145/1132863.1132867)。
- **为什么将 $`F = 0`$ 代入立刻退化为 2PC**：当 $`2F + 1 = 1`$ 时，全集群只有 1 个 Acceptor 且它就是 Leader 本人。RM 直接发消息给这 1 个 Acceptor，Acceptor 落盘后直接发 `Commit`——这逐字节就是 Jim Gray 1978 年的经典 2PC。
- **工程代价与真实落地形态**：尽管 Paxos Commit 在理论上堪称完美，它的原始论文形态在消息扇出上依然略显笨重——当参与方有 $`N`$ 个、Acceptor 有 $`2F+1`$ 个时，仅投票阶段就要在网络上飞出 $`O(N \cdot (2F+1))`$ 条消息。因此，后来真正把它搬上生产集群的 Google Spanner、CockroachDB 与 TiDB，大多吸收了它「用共识副本组替代单点协调者」的灵魂，却在具体工程形态上走出了更契合分片存储的改良路线：不再为外部事务单独养一套 Paxos Commit Acceptor 集群，而是直接让某一个参与分片自带的 Paxos/Raft 副本组兼任高可用协调者。

---

## 六、工业实现差异：从传统 XA 的暗坑到现代分布式数据库的 2PC 复活术

如果只看教科书，你可能会以为 2PC 已经是个过时的老古董。可只要掀开今天全球最主流的六大数据库源码库，你会看到一幅极具戏剧性的分化图景：一边是传统单机关系型数据库的 XA 接口至今仍在为「单点协调者」「长锁阻塞」和「历史 Bug」苦苦打补丁；另一边，新一代云原生分布式数据库（Spanner、CockroachDB、TiDB）却把 2PC 彻底拆骨重构，既拿共识组根治了阻塞，又用流水线把提交延迟砍掉了一半。

![工业界原子提交六大流派：从单点 XA 到共识协调者与 RTT 折叠](assets/12-2pc-3pc-xa/fig-06.svg)

### 6.1 传统关系型数据库的 XA 现实：为什么 DBA 谈 XA 色变

很多团队在分库分表初期，第一反应都是打开 MySQL 或 PostgreSQL 自带的 XA / 两阶段提交功能，觉得「数据库原生支持，肯定万无一失」。真到了线上高并发和机房抖动场景，三个极其现实的暗坑很快就会教人做人：

1. **MySQL XA 的十年历史暗坑与写放大**：在 MySQL InnoDB 引擎内部，哪怕是一笔单机本地事务，为了保证 InnoDB Redo Log 与 Server 层 Binlog 之间崩溃一致，底层其实已经跑了一套内部 2PC（Prepare 写 Redo → 写 Binlog 刷盘 → Commit 写 Redo）。当你再在外部套上一层分布式 `XA START` / `XA PREPARE` / `XA COMMIT` 时，单次提交变成了双层刷盘叠加，同步 `fsync` 延迟和吞吐衰减非常可观[[9]](https://dev.mysql.com/doc/refman/8.4/en/xa.html)。更让人捏把汗的是一桩载入 MySQL 史册的【开源缺陷】——MySQL Bug #12161（提交于 2005 年 7 月，直到整整十年后的 2015 年 4 月才在 MySQL 5.7.7 彻底关闭）[[10]](https://bugs.mysql.com/bug.php?id=12161)：在 MySQL 5.7.7 之前，如果客户端刚执行完 `XA PREPARE`（相当于已经向外部协调者投了 `Vote-YES`）就不小心断开连接或者服务正常重启，MySQL 竟然会自作主张把处于 `PREPARED` 状态的事务直接回滚掉，重连后执行 `XA RECOVER` 返回空集。这意味着在长达十年的版本窗口里，MySQL 的外部 XA 在断连场景下公然违背了 2PC 的持久化承诺。即便 5.7.7 借由两阶段 Binlog（`XA_prepare_log_event`）修补了断连回滚问题，后续 2016 年又曝出断连时虽然保住了行锁却释放了表级元数据锁（MDL）、导致其他会话可以 `DROP`/`ALTER` 表的连环缺陷，直到 MySQL 8.0.13 才最终封堵[[10]](https://bugs.mysql.com/bug.php?id=12161)。
2. **PostgreSQL `PREPARE TRANSACTION` 的 VACUUM 杀手效应**：PostgreSQL 提供 SQL 级的 `PREPARE TRANSACTION 'gid'` 与 `COMMIT PREPARED 'gid'` 原语，持久化状态落进 `pg_twophase` 目录与 WAL，规范程度极高。但 PostgreSQL 官方文档在最显眼的位置竖起了一块红色警告牌：除非你在编写外部事务管理器，否则严禁手动使用该命令[[11]](https://www.postgresql.org/docs/current/sql-prepare-transaction.html)。根源直指 2PC 的 `Uncertain` 阻塞宿命与 PostgreSQL MVCC 机制的致命耦合——一旦外部 TM 宕机留下一条悬挂的预备事务，它不仅无限期死锁所修改的行，还会死死卡住全局最老活跃事务号（`xmin`），导致整库 `AUTOVACUUM` 无法清理此后产生的所有死元组（Dead Tuples），轻则表体积暴涨数倍、查询雪崩，重则逼近 32 位事务 ID 回卷（Transaction ID Wraparound）触发全库只读停摆。
3. **Oracle 与传统 XA TM（Tuxedo / Narayana / Seata XA）的「启发式决策」无奈妥协**：作为老牌商业数据库，Oracle 对分布式 2PC 的工程打磨极为完备：不仅实现了 R* Presumed Abort、支持配置 `COMMIT_POINT_STRENGTH` 把最可靠或最核心的节点推举为首选提交点，还内置了后台恢复守护进程 `RECO` 自动重连解析 `DBA_2PC_PENDING` 中的悬疑事务[[12]](https://docs.oracle.com/en/database/oracle/oracle-database/19/admin/managing-distributed-transactions.html)。可即便强大如 Oracle，一旦遇到协调者彻底损毁、网络断联数小时，热点行被悬疑事务锁死导致业务大面积抛出 `ORA-01591: lock held by in-doubt distributed transaction` 错误时，DBA 别无选择，只能祭出 X/Open XA 规范里留的最后一根逃生绳——启发式决策（Heuristic Decision）：在本地强行敲下 `COMMIT FORCE` 或 `ROLLBACK FORCE` 砸开锁[[12]](https://docs.oracle.com/en/database/oracle/oracle-database/19/admin/managing-distributed-transactions.html)。而一旦人为猜错了远端协调者的真实结局，系统便产生了「混合结果（Mixed Outcome）」，只能靠人工查 `DBA_2PC_PENDING.MIXED` 标志和业务对账单一点点善后。此外，所有异构 XA 方案都有一个常被忽视的盲区：XA 只保证原子提交，不提供跨数据库的全局一致读快照——在 `P1` 已提交而 `P2` 尚在提交路上的几毫秒窗口里，并发读事务能同时看到 `P1` 的新值和 `P2` 的旧值（跨库读偏斜）。

### 6.2 Google Spanner：2PC-over-Paxos 彻底拔掉协调者单点

2012 年，Google 在 USENIX OSDI 发表了改变分布式数据库版图的论文《Spanner: Google's Globally-Distributed Database》[[13]](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett)。面对横跨全球数据中心的数百万个数据分片，Spanner 没有嫌弃 2PC，也没有去碰脆弱的 3PC，而是把 Gray 与 Lamport 的共识思想落地成了工程界最经典的范式——2PC-over-Paxos。

在 Spanner 的架构里，每个分片（Directory / Tablet）本身就是一个多副本 Paxos 共识组（见 DIST-04）。当一笔读写事务只触及单个 Paxos 组时，直接走该组 Leader 本地提交，零 2PC 开销；只有跨越多个 Paxos 组时，客户端才挑选其中一个参与组担任协调者组（Coordinator Group），其余组担任参与者组（Participant Groups）[[13]](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett)：

1. **消除单点阻塞**：无论是参与者写入 `Prepared` 记录，还是协调者写入最终 `COMMIT` 决策，均不再只落单机本地磁盘，改作为状态机日志经由 Paxos 复制到对应副本组的多数派节点上。哪怕协调者组当前的 Leader 机房突然断电，组内剩余的多数派副本在几百毫秒内就会选出新 Leader，从复制日志里无缝读出原封不动的 `COMMIT` 决策或继续完成投票推进——传统 2PC 那道令人窒息的「协调者宕机阻塞窗口」，只要 Paxos 组多数派存活便被彻底抹平。
2. **用 TrueTime 封堵跨组读偏斜**：Spanner 借由原子钟与 GPS 构成的 TrueTime API（误差上界 $`\varepsilon`$ 通常在 1–7 ms，详见 DIST-02），在协调者写下 `COMMIT` 时间戳 $`s`$ 后强制执行 Commit Wait，等待真实物理时间确定越过 $`s + \varepsilon`$ 后才释放锁并向客户端返回成功[[13]](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett)。这样不仅彻底消灭了跨分片 2PC 的读偏斜，还一举拿下了最强的「外部一致性（External Consistency）」。

Spanner 解决了 2PC 的「阻塞死结」与「跨组快照隔离」，却留下了一个显眼的延迟痛点：跨组 2PC 仍需串行等待 2 个跨区域 Paxos RTT（先等所有参与者组完成 Prepare 的 Paxos 多数派复制，协调者组才能启动 Commit 记录的 Paxos 多数派复制），再叠加上 TrueTime 的 Commit Wait。如果跨洲部署一次 RTT 耗时 60 ms，一笔普通读写事务就要白白等掉超过 120 ms。

### 6.3 CockroachDB Parallel Commits：用 `STAGING` 状态把 2 RTT 压成 1 RTT

既然 Spanner 的 2PC-over-Paxos 已经把阻塞问题解决干净了，下一代分布式 SQL 引擎的战场自然转向了压榨延迟。2019 年，CockroachDB 在 19.2 版本中正式推出 Parallel Commits（并于 SIGMOD 2020 论文中完整阐述[[14]](https://doi.org/10.1145/3318464.3386134)[[15]](https://www.cockroachlabs.com/blog/parallel-commits/)），把跨 Range 分布式事务的提交关键路径从 2 轮共识直接腰斩到 1 轮共识。

传统 Percolator 或 Spanner 风格的 2PC 之所以必须串行跑两轮，是因为它们遵循一条看似天经地义的先后顺序：必须先确认所有分片的写入意图（Write Intents / Prewrite）全都复制成功，才敢把事务记录（Transaction Record）改成 `COMMITTED`。如果还没等 Intent 落盘就提前把事务记录写成 `COMMITTED`，万一中途某个 Intent 写入失败，事务记录已经覆水难收。

CockroachDB 的工程师把这条规则拆开重构，往事务记录的状态机（原本只有 `PENDING`、`COMMITTED`、`ABORTED` 三态）里巧妙插进了一个第四态——`STAGING`[[16]](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer.html)：

1. **并行发车**：当 SQL 事务发来 `COMMIT` 请求时，网关协调节点不等前一批写入意图完成复制，立刻把最后一批 Write Intents 和一条将事务记录更新为 `STAGING` 的请求并发发往各自所属的 Raft 组。关键细节在于：这条 `STAGING` 记录里完整附带了所有尚未确认的飞行中写入键（In-Flight Write Keys）的清单。
2. **隐式提交判据（Implicit Commit）**：CockroachDB 定义了一条极具巧思的原子提交判据——一笔事务在逻辑上已经永久提交，当且仅当它的事务记录处于 `STAGING` 态，并且它清单里列出的所有写入意图均已在各自所属的 Raft 组完成持久化复制。
3. **1 RTT 立刻返回**：只要这并发发出的一轮请求（所有 Intent 写 + 1 条 `STAGING` 记录写）全部在各自的 Raft 组达成多数派共识并传回成功，网关节点便确信「隐式提交条件 100% 满足」，立刻向客户端返回 `COMMIT` 成功，耗时只有 1 个跨区域共识 RTT。至于把事务记录正式翻成 `COMMITTED` 以及清理各个 Intent 锁标，全部丢进后台异步慢慢跑[[15]](https://www.cockroachlabs.com/blog/parallel-commits/)。
4. **崩溃恢复确定性**：万一网关节点在这并行 1 RTT 的半路突然宕机，后续任何读/写冲突方撞上这些残余的 Intent，只需去主 Range 查事务记录。如果看到 `STAGING`，就顺着记录里附带的键清单去逐一探测各分片的 Intent：只要清单里所有 Intent 都齐刷刷躺在各自 Raft 组里，说明事务已隐式提交，冲突方直接帮它把状态推进到 `COMMITTED`；只要发现哪怕缺了一个 Intent，说明原事务压根没满足隐式提交条件，冲突方先尝试抢占改写或直接帮它翻转成 `ABORTED`。

为了确保这套绕开串行第二阶段的技巧没有任何幽灵角落，Cockroach Labs 工程师甚至专门为 Parallel Commits 编写了 TLA+ 形式化规约（`ParallelCommits.tla`），用模型检测器穷举验证了「一旦事务满足隐式提交条件，无论此后发生何种宕机与恢复交错，它永远不可能再被回滚（`Committed => []Committed`）」[[17]](https://github.com/cockroachdb/cockroach/blob/master/docs/tla-plus/ParallelCommits/ParallelCommits.tla)。当然，它也不是免费的午餐：虽然客户端看到的提交延迟减半，但 Intent 真正被异步清理释放锁的耗时仍是 2 轮共识，因此在极高冲突的单一热点行争用下，吞吐提升会弱于常规并发负载[[16]](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer.html)。

### 6.4 TiDB / TiKV 的 Async Commit 与 1PC：Percolator 的二次进化

几乎在同一赛道上，源自 Google Percolator 两阶段模型（详见 DIST-13）的开源分布式数据库 TiDB / TiKV[[18]](https://doi.org/10.14778/3415478.3415535)，也长期受困于传统 Percolator 2PC 的两次跨节点串行 RTT：第一阶段并发 Prewrite 写 Primary Lock 与所有 Secondary Lock（每个 Region 走 Raft 多数派），结束后向 PD 获取全局单调递增的 `commit_ts`，第二阶段再发一次请求同步提交 Primary Key 才敢给客户端回成功。

2021 年 TiDB 5.0 发布的 Async Commit 与 One-Phase Commit（1PC），用异曲同工但又极具 Percolator 特色的设计，把同步提交阶段直接从关键路径里抽离了出来[[19]](https://www.pingcap.com/blog/async-commit-the-accelerator-for-transaction-commit-in-tidb-5-0/)：

- **Async Commit（跨 Region 折叠为 1 RTT）**：开启 `tidb_enable_async_commit = ON` 后[[20]](https://docs.pingcap.com/tidb/stable/system-variables/)，TiDB 在第一阶段 Prewrite 时就把所有 Secondary Key 的列表塞进 Primary Lock 里，并将事务是否提交的决定点前移到「所有 Key 均成功 Prewrite」。最棘手的问题在于：如果不走第二阶段再去 PD 拿 `commit_ts`，怎么保证事务时间戳不破坏快照隔离和线性一致？TiKV 给出的解法极其漂亮——每个 TiKV 节点在本地维护一个读取水位 `max_ts`，处理 Prewrite 时返回自己计算出的 `min_commit_ts`（取本地 `max_ts + 1`、`start_ts + 1` 等值的上界）；TiDB 收集齐所有 Prewrite 成功响应后，取全体 `min_commit_ts` 的最大值作为最终 `commit_ts`，当即向客户端返回成功，把正式写入 `Commit` 记录的整个第二阶段彻底丢到后台异步执行[[19]](https://www.pingcap.com/blog/async-commit-the-accelerator-for-transaction-commit-in-tidb-5-0/)。在 PingCAP 官方公布的 TiDB 5.0 基准测试（64 线程 Sysbench `update_index`）中，打开 Async Commit 后平均事务延迟从 12.04 ms 直降至 7.01 ms，降幅达到 41.7%[[19]](https://www.pingcap.com/blog/async-commit-the-accelerator-for-transaction-commit-in-tidb-5-0/)。如果事务涉及的 Key 过多（撑爆 Primary Lock 体积）或计算出的 `min_commit_ts` 越过安全上限 `max_commit_ts`，引擎会自动无感回退到标准 2PC[[20]](https://docs.pingcap.com/tidb/stable/system-variables/)。
- **1PC（单 Region 零锁一步到位）**：顺着 Async Commit 的基础设施，TiDB 5.0 顺势补上了 `tidb_enable_1pc`[[20]](https://docs.pingcap.com/tidb/stable/system-variables/)：一旦 TiDB 发现某笔事务修改的所有 Key 恰好全部落在同一个 TiKV Region 内，连 Lock 都不必单独写，直接在单次 Raft 提案里把数据和提交版本一步落盘，把第二阶段连同后台异步清理一并省去。

### 6.5 六大工业原子提交实现横向对照

把传统单机 XA 与现代云原生分布式引擎放在同一张坐标表里，工业界五十年来的演进路径一目了然：

| 系统 / 协议实现 | 协调者高可用机制 | 提交路径 RTT 与 WAL 代价 | 阻塞窗口与悬挂恢复 | 典型工程局限与适用边界 |
|---|---|---|---|---|
| **MySQL XA（InnoDB）**[[9]](https://dev.mysql.com/doc/refman/8.4/en/xa.html)[[10]](https://bugs.mysql.com/bug.php?id=12161) | 自身仅作 RM，依赖外部应用或 TM | 2 轮网络 RTT + 内部 Binlog/Redo 2PC 叠加外部 XA 强刷 | 5.7.7 起断连保留 Prepared 锁；TM 宕机则永久阻塞需 `XA RECOVER` | 跨实例无全局快照隔离（存在读偏斜）；高并发下双层刷盘吞吐骤降 |
| **PostgreSQL PREPARE**[[11]](https://www.postgresql.org/docs/current/sql-prepare-transaction.html) | 仅提供 SQL 级预备事务原语，无内置 TM | 2 轮网络 RTT + `pg_twophase` 状态与 WAL 同步 `fsync` | 悬挂事务死守行锁并冻结 `xmin`，阻断 `AUTOVACUUM` 回收 | 官方警告非外部 TM 严禁手动调用；必须配严格悬挂超时监控与清理策略 |
| **Oracle / 传统 XA TM**[[12]](https://docs.oracle.com/en/database/oracle/oracle-database/19/admin/managing-distributed-transactions.html) | 外部 TM 依赖共享持久化日志或主备切换 | 默认 Presumed Abort 省回滚盘，提交仍需 2 RTT + 强刷 | `RECO` 自动追查；超长阻塞迫使人工 `COMMIT/ROLLBACK FORCE` | 启发式自决可能制造混合结果（破坏原子性），需事后对账与 `PURGE_MIXED` |
| **Google Spanner**[[13]](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett) | 协调者与参与者均为 Paxos 副本组 | 2 轮跨组 Paxos 复制 + TrueTime Commit Wait（$`2\varepsilon`$ 约 1–7 ms） | 协调者组多数派存活即可秒级换主续跑，彻底消除单机阻塞 | 跨洲部署 2 轮 WAN RTT 延迟仍偏高；强外部一致依赖高精度物理时钟源 |
| **CockroachDB**[[14]](https://doi.org/10.1145/3318464.3386134)[[15]](https://www.cockroachlabs.com/blog/parallel-commits/) | 事务记录落入主 Range 的 Raft 组 | 并发写 Intent 与 `STAGING` 记录，关键路径压至 1 轮共识 RTT | 冲突方查 `STAGING` 清单探测所有 Intent，确定性推演隐式提交或回滚 | 异步锁清理仍需第 2 轮时间，极高热键冲突下收益收窄 |
| **TiDB / TiKV**[[18]](https://doi.org/10.14778/3415478.3415535)[[19]](https://www.pingcap.com/blog/async-commit-the-accelerator-for-transaction-commit-in-tidb-5-0/) | Primary Lock 落入 TiKV Raft 组 | Async Commit 借 `min_commit_ts` 1 RTT 返回；单 Region 1PC 一步提交 | 冲突方扫 Primary 携带的 Secondary 清单，确定性补齐或回滚 | 大事务受 Primary 键列表上限约束自动回退 2PC；开启 Binlog 时禁用 |

---

## 七、选型与取舍：原子提交的适用边界与决策树

理解了从 1978 到 2024 的全部原理与暗坑后，真正摆在架构师面前的选择反而变得异常清晰。评估是否需要 2PC、以及该选哪种形态的原子提交时，应该沿着「收敛分片 → 放宽一致性 → 同构引擎托管 → 异构备用保障」的漏斗层层下沉，把最昂贵的跨资源强原子锁留给真正非它不可的核心业务。

![原子提交架构选型决策树：什么时候用 2PC，什么时候绕开它](assets/12-2pc-3pc-xa/fig-07.svg)

1. **第一优先级：靠数据建模消灭跨分片 2PC**。最快、最不会阻塞的分布式提交协议，就是根本不触发分布式提交。在设计分片键（Shard Key）时，只要能把同一笔业务高频并发修改的实体（例如同一租户下的订单与明细、同一用户的资产与流水）按相同分区键归拢到同一个物理分片或同一个 Raft/Paxos 共识组，就能直接享受单机 ACID 或 TiDB 1PC / Spanner 单组提交的零额外 RTT 红利。
2. **第二优先级：跨微服务、跨外部机构或长耗时流程，直接绕开 2PC**。如果你要串联的是支付网关、第三方物流接口和本地库存服务，绝不能用 2PC 把数据库行锁跨越 HTTP RPC 挂起几秒甚至几分钟——不仅外部服务根本不给你暴露 `xa_prepare` 接口，哪怕暴露了，一次下游超时也会瞬间把核心库连接池拖垮。这类场景应当果断转向异步补偿流派（Saga、TCC 或事务性发件箱 Outbox 模式，我们将在下一篇 DIST-13 展开完整对比）。
3. **第三优先级：确需跨分片强原子 + 全局一致读，选原生「共识协调者 + RTT 折叠」数据库**。金融核心账务、全球库存扣减、强一致元数据目录这类既要求绝对原子性又容不得跨分片读偏斜的负载，最稳妥的归宿是 Spanner、CockroachDB 或 TiDB 这类把协调者状态机与存储层 MVCC 融为一体的分布式数据库。它们既用 Raft/Paxos 组消灭了单点阻塞，又把提交 RTT 压到了逼近物理下界的 1 RTT，同时省去了团队自己维护外部 TM 与清理悬挂锁的沉重运维负担。
4. **第四优先级：遗留异构数据库必须强一致，谨慎使用 Presumed Abort XA + 高可用 TM**。如果系统受历史包袱约束，必须在两套异构关系型数据库（或数据库与支持 XA 的老牌消息中间件）之间强行维持原子写，使用遵循 Presumed Abort 的成熟 XA 事务管理器依然是合法选择，但必须同时焊死四道保护机制：事务管理器自身的日志必须落在高可用共享存储或共识存储上（绝不单机裸奔）；单笔 XA 事务执行时间必须压在毫秒级，严禁在事务内掺杂外部慢调用；必须针对 MySQL `XA RECOVER`、PostgreSQL `pg_prepared_xacts`、Oracle `DBA_2PC_PENDING` 建立悬挂事务监控告警；业务层必须清楚 XA 不防跨库读偏斜。
5. **绝对红线：切勿在真实异步网络里自研或上线教科书 3PC**。每当团队觉得「2PC 阻塞太讨厌，要不我们加个 Pre-Commit 阶段配个超时自动提交吧」，请立刻把本章第四节的分区脑裂时序图拍在评审桌上。只要你的集群跑在会发生丢包、GC 停顿和交换机分区的真实以太网上，3PC 就是在用定时触发的数据撕裂换取虚假的心理安慰。

---

## 八、Python 仿真验证：重现 2PC 阻塞与 3PC 分区脑裂

本仓库自带确定性仿真脚本，可以直接在终端运行以下命令，把 2PC 在协调者宕机时的安全阻塞状态，与 3PC 在 `Pre-Commit` 期间遭遇网络分区时的原子性击穿状态一次性并排重现：

```bash
python3 tools/sim.py tpc
```

真实运行输出如下（与 `tools/sim.py` 输出逐字一致）：

```json
{
  "two_pc_crash_after_prepare": {
    "participants_voted_yes": [
      "P1",
      "P2"
    ],
    "coordinator_state": "CRASHED_BEFORE_DECISION_LOG",
    "participant_action": "BLOCKED_HOLDING_LOCKS",
    "safety_preserved": true
  },
  "three_pc_partition_during_precommit": {
    "side_A_has_precommit": "TIMEOUT -> COMMIT",
    "side_B_missed_precommit": "TIMEOUT -> ABORT",
    "atomicity_violated": true
  }
}
```

对照这两组结构化输出，可以把本章最核心的理论分水岭拆解得清清楚楚：

1. **2PC 协调者崩溃场景（`two_pc_crash_after_prepare`）**：
   - `participants_voted_yes` 为 `["P1", "P2"]`，意味着两个参与者均已将 `Prepared` 强制刷盘、交出单边决断权并锁住相关数据行。
   - `coordinator_state` 停在 `CRASHED_BEFORE_DECISION_LOG`：协调者在收票后、决定写入磁盘前突然宕机。由于 `P1` 与 `P2` 无法凭本地状态观测区分协调者究竟是在写入 `COMMIT` 之后宕机，还是在写入之前宕机，唯一的合法动作就是 `participant_action = "BLOCKED_HOLDING_LOCKS"`。
   - 结果非常典型：`safety_preserved = true`（没有任何节点违背 Agreement 公理），代价是集群在协调者恢复之前丧失活性。如果我们把这里的单点协调者替换成一个 3 节点（$`F = 1`$）的 Paxos/Raft 协调组，哪怕当前协调者 Leader 同样在决策落盘前断电，剩余 2 个存活副本会立刻选出新 Leader 接管决策，把 `BLOCKED_HOLDING_LOCKS` 转化为确定性的安全推进——这正是 Gray-Lamport Paxos Commit 与 Spanner 2PC-over-Paxos 的根本破局点。

2. **3PC 网络分区场景（`three_pc_partition_during_precommit`）**：
   - 故障发生在最危险的缝隙：阶段一 `CanCommit` 已经全员通过，协调者正在广播阶段二 `PreCommit` 时，网络分区将集群劈成 A、B 两侧。
   - `side_A_has_precommit` 顺利收到 `PreCommit` 后遭遇协调者失联，按 3PC 非阻塞状态机触发 `"TIMEOUT -> COMMIT"`；同一时刻，被隔离在分区另一侧的 `side_B_missed_precommit` 从未见到 `PreCommit`，停在 `Ready` 态触发 `"TIMEOUT -> ABORT"`。
   - 最终 `atomicity_violated = true`——两侧节点在各自的视角里都严格遵守了协议规定，也没有发生任何拜占庭恶意篡改，仅仅是一次普通的网络分区加超时，就让整笔事务的原子性彻底粉碎。

把这两组布尔值并排摆在一起看——2PC 是 `safety_preserved: true` 配持锁阻塞，3PC 是无阻塞配 `atomicity_violated: true`——你便彻底看透了原子提交协议五十年的底层宿命：在异步网络中，单纯靠增加阶段数和本地超时绝不可能白嫖「既安全又不阻塞」；唯一的出路是用多数派共识把决策记忆从单机磁盘搬进容错副本组，再靠状态流水线把多余的跨网 RTT 折叠掉。

---

## 参考文献

[1] Rachid Guerraoui, Non-Blocking Atomic Commit in Asynchronous Distributed Systems with Failure Detectors, Distributed Computing 15(1), 2002, pp. 17-25 [https://doi.org/10.1007/s446-002-8027-4](https://doi.org/10.1007/s446-002-8027-4)

[2] Jim Gray, Notes on Data Base Operating Systems, Operating Systems: An Advanced Course, LNCS 60, Springer, 1978, pp. 393-481 [https://doi.org/10.1007/3-540-08755-9_9](https://doi.org/10.1007/3-540-08755-9_9)

[3] Butler W. Lampson, Howard E. Sturgis, Crash Recovery in a Distributed Data Storage System, Xerox PARC Technical Report, 1979 [https://bwlampson.site/21-CrashRecovery/Abstract.html](https://bwlampson.site/21-CrashRecovery/Abstract.html)

[4] X/Open (The Open Group), Distributed Transaction Processing: The XA Specification (C193), 1991 [https://pubs.opengroup.org/onlinepubs/009680699/toc.pdf](https://pubs.opengroup.org/onlinepubs/009680699/toc.pdf)

[5] Dale Skeen, Michael Stonebraker, A Formal Model of Crash Recovery in a Distributed System, IEEE Transactions on Software Engineering SE-9(3), 1983, pp. 219-228 [https://doi.org/10.1109/TSE.1983.236608](https://doi.org/10.1109/TSE.1983.236608)

[6] C. Mohan, Bruce G. Lindsay, Ron Obermarck, Transaction Management in the R* Distributed Database Management System, ACM Transactions on Database Systems (TODS) 11(4), 1986, pp. 378-396 [https://doi.org/10.1145/7239.7266](https://doi.org/10.1145/7239.7266)

[7] Dale Skeen, Nonblocking Commit Protocols, Proceedings of the 1981 ACM SIGMOD International Conference on Management of Data, 1981, pp. 133-142 [https://doi.org/10.1145/582318.582339](https://doi.org/10.1145/582318.582339)

[8] Jim Gray, Leslie Lamport, Consensus on Transaction Commit, ACM Transactions on Database Systems (TODS) 31(1), 2006, pp. 133-160 [https://doi.org/10.1145/1132863.1132867](https://doi.org/10.1145/1132863.1132867)

[9] MySQL 8.4 Reference Manual, XA Transactions [https://dev.mysql.com/doc/refman/8.4/en/xa.html](https://dev.mysql.com/doc/refman/8.4/en/xa.html)

[10] MySQL Bug #12161, XA recovery and client disconnection (2005-2015, fixed in MySQL 5.7.7) [https://bugs.mysql.com/bug.php?id=12161](https://bugs.mysql.com/bug.php?id=12161)

[11] PostgreSQL Documentation, PREPARE TRANSACTION [https://www.postgresql.org/docs/current/sql-prepare-transaction.html](https://www.postgresql.org/docs/current/sql-prepare-transaction.html)

[12] Oracle Database 19c Administrator's Guide, Managing Distributed Transactions [https://docs.oracle.com/en/database/oracle/oracle-database/19/admin/managing-distributed-transactions.html](https://docs.oracle.com/en/database/oracle/oracle-database/19/admin/managing-distributed-transactions.html)

[13] James C. Corbett et al., Spanner: Google's Globally-Distributed Database, USENIX OSDI 2012 [https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett](https://www.usenix.org/conference/osdi12/technical-sessions/presentation/corbett)

[14] Rebecca Taft et al., CockroachDB: The Resilient Geo-Distributed SQL Database, ACM SIGMOD 2020 [https://doi.org/10.1145/3318464.3386134](https://doi.org/10.1145/3318464.3386134)

[15] Nathan VanBenschoten (Cockroach Labs), Parallel Commits: An Atomic Commit Protocol for Globally Distributed Transactions, 2019 [https://www.cockroachlabs.com/blog/parallel-commits/](https://www.cockroachlabs.com/blog/parallel-commits/)

[16] CockroachDB Documentation, Architecture: Transaction Layer [https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer.html](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer.html)

[17] CockroachDB, TLA+ Specification for Parallel Commits [https://github.com/cockroachdb/cockroach/blob/master/docs/tla-plus/ParallelCommits/ParallelCommits.tla](https://github.com/cockroachdb/cockroach/blob/master/docs/tla-plus/ParallelCommits/ParallelCommits.tla)

[18] Dongxu Huang et al., TiDB: A Raft-based HTAP Database, Proceedings of the VLDB Endowment (PVLDB) 13(12), 2020, pp. 3072-3084 [https://doi.org/10.14778/3415478.3415535](https://doi.org/10.14778/3415478.3415535)

[19] Yilin Chen (PingCAP), Async Commit, the Accelerator for Transaction Commit in TiDB 5.0, 2021 [https://www.pingcap.com/blog/async-commit-the-accelerator-for-transaction-commit-in-tidb-5-0/](https://www.pingcap.com/blog/async-commit-the-accelerator-for-transaction-commit-in-tidb-5-0/)

[20] PingCAP TiDB Documentation, System Variables (tidb_enable_async_commit & tidb_enable_1pc) [https://docs.pingcap.com/tidb/stable/system-variables/](https://docs.pingcap.com/tidb/stable/system-variables/)

---

[上一篇：DIST-11 一致性谱系与无冲突收敛](./11-consistency-models-crdt.md) · [目录](./README.md)
