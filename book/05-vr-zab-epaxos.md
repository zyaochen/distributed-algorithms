# DIST-05｜强一致与共识｜跳出单主与重走主流：VR、ZAB、Fast Paxos 与 EPaxos

> 在 Paxos 与 Raft 统治工程教科书的两侧，藏着两条同样深刻却常被忽略的演进暗线：一条早在 Paxos 诞生之前就把主备复制做成了可落地的视图协议（VR 与 ZAB），另一条则为突破跨洲单主的 2 WAN RTT 物理天花板展开了长达二十年的无主突围（Fast Paxos、Mencius、EPaxos 与 Accord）。读完这篇，你可以看清强一致协议在主序保序、存储容错与无主去中心化之间的硬核权衡，在真实系统里准确判断何时该死守主备、何时才敢引入无主共识。

## 核心结论

- **主备复制共识的真正先驱比 Paxos 更早，且正在金融总账内核里强力复活**：Oki 与 Liskov 在 1988 年提出的 Viewstamped Replication（VR）早于 Paxos 手稿诞生，却因早期与数据库事务耦合而沉寂二十余年；2012 年剥离事务层的 *VR Revisited* 与 2018 年的协议感知恢复（CTRL）结合后，在 TigerBeetle VSR 中演化出了能直面磁盘坏块与静默数据损坏的高性能共识引擎。
- **ZAB 与 Multi-Paxos 的根本分叉不在性能，而在增量状态转移的「主序」约束**：Apache ZooKeeper 广播的是依赖前置状态的增量事务，必须通过 64 位 `zxid = (epoch, counter)` 与 `Discovery → Synchronization → Broadcast` 三阶段机制，保证同一纪元严格按 TCP FIFO 主序提交，并在新主激活前把前朝未提交分叉彻底对齐或截断。
- **跳出单主是为了砍掉跨洲写入的 1 次 WAN RTT，但每条突围路径都要付物理代价**：非主地域写单主协议固定付出 2 WAN RTT；Fast Paxos 允许客户端直连 Acceptor，却被迫把快速法定人数抬高到 $`\lceil 3N/4 \rceil`$（5 节点需 4 票）以满足三重交集铁律 $`2Q_f + Q_c > 2N`$；Mencius 按副本轮流切分槽位，却会被任意一台半死不活的慢节点卡住全局执行进度。
- **EPaxos 用依赖图加 Tarjan SCC 实现了 1 WAN RTT 无主提交，但高冲突下的尾延迟反噬极其残酷**：无冲突场景下，任意副本可就近在 1 WAN RTT 内提交命令（且 $`N \in \{3, 5\}`$ 时优化快速法定人数恰好等于普通多数派）；然而 2020 年的形式化缺陷披露与 NSDI 2021《EPaxos Revisited》实测表明，广域网冲突稍一抬头，依赖链级联阻塞就会把尾延迟推高至 Multi-Paxos 的 4 倍以上，恢复状态机也极难写对。
- **工程选型的分水岭在于「数据局部性」与「写冲突率」**：同城高可用与协调场景优先选主备协议族（Raft、ZAB、VSR）；跨洲多活写入如果能按用户地域切分分片（如 CockroachDB 的 `REGIONAL BY ROW`），用数据局部性保住单主仍是维护成本最低的解法；只有在真正无地域归属、跨洲高频读改写且键冲突率长期低于 5% 的场景下，才值得承担 EPaxos 与 Cassandra Accord 这类无主协议的复杂度成本。

---

## 一、被 Paxos 遮蔽的二十年：Viewstamped Replication 与主备复制的真正源头

讲起分布式强一致算法，几乎所有教科书和面试官都会把 Leslie Lamport 的 Paxos 奉为开山鼻祖。可如果翻开 ACM PODC 会议的泛黄目录，会发现一段极具戏剧性的历史错位：早在 1988 年 8 月——比 Lamport 动笔写下那篇充满希腊议会隐喻的 Paxos 初稿还早了一年，比 Paxos 正式刊登在 ACM TOCS 上整整早了十年——麻省理工学院的博士生 Brian Oki 与导师 Barbara Liskov（2008 年图灵奖得主）就已经发表了完整的容错复制状态机协议：*Viewstamped Replication*（简称 VR）[[1]](https://doi.org/10.1145/62546.62549)。

更有意思的是，在接下来整整二十年的分布式系统史上，VR 几乎从工程界的视野里蒸发了。每当有人聊起多副本容错，嘴边挂的都是 Paxos 的 Proposer、Acceptor 与 Learner，鲜有人记得 MIT 早在 1988 年就把「视图编号（View Number）」「单主顺次定序」「视图切换（View Change）」这套后来被 Raft 发扬光大的工程骨架写得清清楚楚。

### 1.1 为什么起个大早，却赶了个晚集

VR 当年没能一战封神，原因非常现实：论文里的共识算法被死死缝进了一个分布式数据库系统里。1988 年原版论文的研究背景是 MIT 的 Argus 分布式编程语言与高可用事务存储，作者把复制协议、两阶段提交（2PC）、锁管理、持久化事务日志混写在同一个叙事框架里[[1]](https://doi.org/10.1145/62546.62549)。对于只想给集群找个元数据协调器的系统工程师来说，要想从这篇论文里抽出纯共识核心，就好比从一道已经炖烂的佛跳墙里单挑出高汤配方——既难剥离，又生怕漏掉某味调料导致整套协议漏气。

反观 Lamport 的路线，Paxos 虽然因为希腊小岛的文言文比喻被审稿人冷落了九年，但它把问题提纯到了极致的数学抽象：「多个节点如何就单个值达成一致」。这种与数据库事务彻底绝缘的纯粹性，让 Paxos 在 2000 年代中期被 Google Chubby 团队发掘后迅速封神[[18]](https://doi.org/10.1145/1281100.1281103)。直到 2012 年，Barbara Liskov 与博士生 James Cowling 终于坐不住了，发表了著名的技术报告 *Viewstamped Replication Revisited*（简称 VRR）[[2]](https://pmg.csail.mit.edu/papers/vr-revisited.pdf)。这一次，他们用一把干脆的手术刀把数据库事务彻底切掉，把 VR 还原成了一套通用、独立、甚至比 Multi-Paxos 更贴近代码落地的复制状态机协议。很多工程师在 2012 年读完 VRR 后的第一反应都是拍大腿：这不就是大家梦寐以求的「可实现版 Multi-Paxos」吗。

![Paxos 两侧的两条暗线：从 1988 年 VR 到 ZAB 与无主 EPaxos 的演进谱系](assets/05-vr-zab-epaxos/fig-01.svg)

### 1.2 VR Revisited 的四块骨架：确定性轮换主与无盘优化

把 VRR 的协议拆开来看，它由四个界限分明的子协议组成，每一个都在后来影响了一整代工业系统[[2]](https://pmg.csail.mit.edu/papers/vr-revisited.pdf)：

1. **稳态复制（Normal Operation）**：集群包含 $`N = 2f + 1`$ 个副本，按固定配置列表编号为 $`0, 1, \dots, N-1`$。当前视图编号 `view-number` 为 $`v`$ 时，谁是主节点（Primary）不需要投票抢夺，直接由确定性公式 $`p = v \bmod N`$ 指定。主节点收到客户端请求后，自增全局操作序号 `op-number`，将请求追加到本地日志并向所有备节点（Backup）广播 `Prepare(v, m, n, k)`（其中 $`k`$ 是主节点已知的最新提交号 `commit-number`）。备节点必须按 `op-number` 严格连续追加日志，落盘（或写内存）后回复 `PrepareOk(v, n, i)`。只要主节点攒够 $`f`$ 份来自不同备节点的 `PrepareOk`（连同自己共 $`f + 1`$ 个节点，即严格多数派），就立即将 `commit-number` 推进到 $`n`$、执行状态机并把结果返回客户端。下次心跳或下一条 `Prepare` 顺带把新的 $`k`$ 捎给备节点，整个稳态写入干脆利落，只需 1 个网络 RTT。
2. **视图切换（View Change）**：如果备节点在超时窗口内没收到主节点消息，它不会像 Raft 那样随机睡一会儿再拉票，而是直接把本地 `view-number` 加 1 进入新视图 $`v'`$，把自身状态切为 `view-change`（拒绝处理常规请求），并广播 `StartViewChange(v', i)`。一旦某节点收齐来自至少 $`f`$ 个同伴的 `StartViewChange(v', *)`，它就向新视图的法定主节点 $`p' = v' \bmod N`$ 发送 `DoViewChange(v', l, v_{\text{last}}, n, k, i)`，把自己的日志摘要、最近一次处于正常态的视图号 $`v_{\text{last}}`$、最新操作号 $`n`$ 与提交号 $`k`$ 一股脑交上去。新主 $`p'`$ 收齐含自己在内的 $`f + 1`$ 份 `DoViewChange` 后，直接按字典序 `(v_last, n)` 挑出最新的一份日志作为新视图的权威基线，把 `commit-number` 更新为收到的最大 $`k`$，再向全体同伴广播 `StartView(v', l, n, k)`，全集群随即无缝恢复正常服务。
3. **节点恢复（Recovery）**：这一步藏着 VRR 最具争议也最有创意的设计。传统共识协议默认节点每收一条日志都必须执行 `fsync` 落盘，否则重启失忆会破坏已做出的承诺。Liskov 与 Cowling 提出了一种大胆的「无盘（Diskless）优化」：只要全集群同时宕机失忆的节点不超过 $`f`$ 台，重启节点只需生成一个全新的随机一次性数字 `nonce`，向所有同伴广播 `Recovery(i, nonce)`；在收到至少 $`f + 1`$ 份携带相同 `nonce` 的 `RecoveryResponse`（且其中必须包含当前视图主节点的回复）之前，重启节点绝不参与任何投票或复制，等它从主节点那里把最新视图号、完整日志与提交号全部抄回来之后再重新上岗。
4. **集群重配置（Reconfiguration）**：为了支持在线扩缩容与替换坏机器，VRR 引入了高一层的 `epoch-number`（配置纪元）。重配置命令像普通业务指令一样先在旧配置里走完多数派提交，随后触发一次新纪元状态迁移，等新配置多数派追平日志并确认接管后，旧配置节点才安全退出。

### 1.3 VR、Multi-Paxos 与 Raft 的暗度陈仓

把 2012 年的 VR Revisited 与两年后诞生的 Raft（见 DIST-06）并排放在显微镜下，你会发现两者惊人地相似：都有单调递增的朝代编号（`view` 对应 `term`）、都有严格的连续日志编号（`op-number` 对应 `index`）、都是强单主单向流、都要防网络分区下的孤立旧主。它们最精妙的两处结构差异，正好体现了两种不同的工程取舍：

- **选主靠「排班表」还是靠「抢话筒」**：VR 用 $`v \bmod N`$ 确定性轮换主节点，彻底消灭了分票活锁（Split Vote），不需要靠随机超时撞大运；但它的隐性代价是，如果排在下一顺位的节点恰好也宕机了，集群就得再等一个超时周期才能跳过它切到 $`(v + 2) \bmod N`$，且在单主切换期间，准主必须通过 `DoViewChange` 把缺失的日志从多数派搬过来。Raft 则反过来，用随机超时抢话筒，并加上「日志不够新就不给票」的选举限制，省掉了新主向上游反向搬运日志的麻烦。
- **无盘恢复的边界隐患**：VRR 的无盘恢复建立在一个极强的假设上——全集群绝不会发生「跨机房整体掉电」或「单机磁盘静默损坏但进程没崩溃」。一旦机房市电瞬间拉闸导致超过半数节点同时重启，或者某台机器的 SSD 固件静默丢弃了刚写进缓存的日志块，内存态的承诺就会烟消云散，全集群可能退回到历史更早的视图甚至彻底丢失已提交数据。正是为了堵住这个漏洞，十年后的 TigerBeetle 团队把 VRR 的骨架与现代存储故障模型重新熔铸，走出了后文第六节要细拆的工业变种 VSR[[3]](https://github.com/tigerbeetle/tigerbeetle/blob/main/docs/internals/vsr.md)。

---

## 二、主序原子广播的岔路：Apache ZooKeeper 的 ZAB 为什么不用 Paxos

当 MIT 还在打磨 VR 的时候，硅谷的 Yahoo! Research 正在为海量互联网服务搭建一套中心化的协调引擎——Apache ZooKeeper[[6]](https://www.usenix.org/conference/usenix-atc-10/zookeeper-wait-free-coordination-internet-scale-systems)。ZooKeeper 承担着分布式锁、配置下发、命名服务与主备切换的咽喉职责，任何一次脑裂都会把上层成百上千个业务节点拖进雪崩。

按常理说，既然 Google 刚在 2006–2007 年凭着 Paxos 做出了 Chubby[[18]](https://doi.org/10.1145/1281100.1281103)，ZooKeeper 团队照抄一遍 Multi-Paxos 岂不省事？但核心作者 Benjamin Reed 与 Flavio Junqueira 在动手设计时，却敏锐地踩下刹车：ZooKeeper 的内部复制模型，和教科书里的 Multi-Paxos 有一个看似微小、实则要命的语义错位。

### 2.1 增量状态转移的反例：为什么 Multi-Paxos 的乱序空洞会毁掉主备状态机

在标准状态机复制（SMR）模型里，日志里存的是「客户端输入的确定性操作指令」（比如 `set(k, v)`），只要所有副本按同一顺序把指令重放一遍，大家的状态必然一致。但在追求高写吞吐的 ZooKeeper 内部，架构采用了更贴近数据库的主备增量复制（Primary-Backup State Transfer）：客户端发来一个带条件的写请求（如「仅当 `/config` 版本号等于 5 时将其改为 6」，或依次发送「创建 `/app`」「创建 `/app/node1`」），Leader 在本地先根据当前内存树计算出幂等的增量状态变更（Transaction），再把这个增量补丁广播给所有 Follower，Follower 照单全收地贴到自己的内存树上[[5]](https://doi.org/10.1109/DSN.2011.5958223)。

现在构造一个【示意】反例，看看如果不加额外约束直接套用标准 Multi-Paxos 会发生什么灾难：

1. 客户端连续向当前 Leader $`L_1`$ 发出两条有因果依赖的写请求：请求 1 是「创建父目录 `/app`」，请求 2 是「在 `/app` 下创建子节点 `/app/node1`」。
2. $`L_1`$ 为了榨干网络吞吐，采用流水线并发发送：它在本地生成增量事务 $`T_1`$（填入槽位 1）和 $`T_2`$（填入槽位 2），紧接着把两条提案并行发出。
3. 凑巧发往多数派的 $`T_1`$ 数据包在交换机里卡住丢了，而 $`T_2`$ 却抢先抵达并被多数派 Acceptor 接收；就在下一毫秒，$`L_1`$ 突然断电崩溃。
4. 新主 $`L_2`$ 接管集群，按 Multi-Paxos 的标准恢复流程扫描每个槽位：槽位 2 已经有了多数派认可的 $`T_2`$，必须保留提交；而槽位 1 没人见过 $`T_1`$，于是 $`L_2`$ 合法地往槽位 1 填了一个空操作 `no-op`。
5. 结果惨案发生了：全集群副本先执行了槽位 1 的 `no-op`，紧接着执行了槽位 2 的增量事务「创建 `/app/node1`」——可是父目录 `/app` 压根不存在，依赖前置增量状态的内存树瞬间损坏。

这正是 Junqueira、Reed 与 Marco Serafini 在 IEEE DSN 2011 论文《Zab: High-performance broadcast for primary-backup systems》中抛出的核心论断[[5]](https://doi.org/10.1109/DSN.2011.5958223)：通用共识协议只保证「每个槽位最终选出同一个值」，并不原生保证主序（Primary Order）——即如果同一主节点先后广播了增量状态 $`T_1`$ 与 $`T_2`$，那么集群绝不允许跳过 $`T_1`$ 而单独提交 $`T_2`$；如果主节点 $`L_1`$ 提交了 $`T_1`$ 后崩溃，新主 $`L_2`$ 提出的任何增量 $`T_3`$ 都必须在 $`T_1`$ 之后按序投递，且绝对不能留着前朝已放弃的孤儿增量污染后续状态。

### 2.2 `zxid = (epoch, counter)` 与三阶段严谨状态机

为了在保持高吞吐流水线的同时，用铁链把主序死死锁住，ZAB 设计了一枚精巧的 64 位全局事务标识符 `zxid`（ZooKeeper Transaction ID）[[5]](https://doi.org/10.1109/DSN.2011.5958223)[[7]](https://cwiki.apache.org/confluence/display/ZOOKEEPER/Zab1.0)：

$$\text{zxid} = \langle e, c \rangle = (\underbrace{\text{epoch}}_{\text{高 32 位}} \ll 32) \;\mid\; \underbrace{\text{counter}}_{\text{低 32 位}}$$

高 32 位 `epoch` 代表「纪元号」，全集群每经历一次选主更迭就严格加 1，用来把不同朝代的主节点斩断；低 32 位 `counter` 是本纪元内的单调递增流水号，每产生一条新事务就加 1，换主后归零重启。任意两条事务的先后全序，只需做一次 64 位无符号整数比较就能一目了然。

围绕 `zxid`，ZAB 把节点的生命周期拆成清晰的四个阶段（选主 Phase 0 + 恢复两阶段 + 广播稳态）[[5]](https://doi.org/10.1109/DSN.2011.5958223)[[7]](https://cwiki.apache.org/confluence/display/ZOOKEEPER/Zab1.0)：

![ZAB 协议三阶段状态机：Discovery、Synchronization 与 zxid 主序广播](assets/05-vr-zab-epaxos/fig-02.svg)

1. **Phase 0（选主，FastLeaderElection）**：节点间互相交换投票 `(epoch, lastZxid, sid)`，优先把票投给纪元号更大、若纪元相同则 `lastZxid` 更大、若仍相同则节点 ID 更大的候选人，凑够多数派选出准主 $`l`$。注意，这一步选出来的只是「准主（Prospective Leader）」，还没资格对外接写流量。
2. **Phase 1（发现，Discovery）**：所有支持者（Follower）向准主 $`l`$ 发送 `CEPOCH(f.p)`，汇报自己最近一次落盘承诺过的纪元号 `acceptedEpoch`。准主攒够一个多数派 $`Q`$ 后，挑出一个严格大于所有收到纪元的新纪元号 $`e'`$，向 $`Q`$ 广播 `NEWEPOCH(e')`。Follower 收到后只要确认 $`e' > f.p`$，就把 $`e'`$ 持久化写入 `acceptedEpoch`，从此拒绝一切旧纪元的提案，然后把自己的当前纪元 `currentEpoch`（$`f.a`$）与历史事务日志 $`h_f`$ 放进 `ACK-E` 回传给准主。准主收齐多数派的 `ACK-E` 后，挑选出拥有最高 `(f.a, lastZxid)` 的那份历史，定为新纪元 $`e'`$ 的初始权威历史（Initial History）。
3. **Phase 2（同步，Synchronization）**：定好权威历史后，准主还不能立刻接客，必须向多数派广播 `NEWLEADER(e', history)`，要求所有跟随者把自己的本地日志强制对齐到这份初始历史。在 Apache ZooKeeper 的实际工程代码（Zab 1.0）里，全量传历史太费带宽，于是拆出了三种极其务实的同步指令[[7]](https://cwiki.apache.org/confluence/display/ZOOKEEPER/Zab1.0)[[8]](https://zookeeper.apache.org/doc/current/zookeeperInternals.html)：
   - `DIFF`：跟随者只是落后了几条，把缺失的增量后缀补发过去；
   - `TRUNC`：跟随者曾是上一任孤立旧主（或旧主的残余跟班），手里攥着一条从未在多数派提交过的幽灵后缀，直接勒令截断回滚到共同前缀；
   - `SNAP`：跟随者落后的实在太远，超出内存提议缓存窗口，干脆把主节点的完整内存快照压缩传过去重装。
   跟随者完成对齐、更新并持久化 `currentEpoch = e'` 后回复 `ACK-LD`。一旦准主攒够多数派的 `ACK-LD`，立刻下发 `COMMIT` 并把自己标记为确立主节点（Established Leader）。直到这一刻，集群才打开大门，进入稳态广播。
4. **Phase 3（广播，Broadcast）**：稳态下的 ZAB 干净得像一套教科书里的两阶段提交。所有 Follower 通过持久化 TCP 连接挂在 Leader 名下，TCP 的 FIFO 特性天然保证同一个主节点发出的提案绝不会在链路里乱序抵达。Leader 给每条新事务分配递增的 `zxid = (e', c++)`，按序向全体 Follower 发送 `PROPOSAL`；Follower 按序落盘事务日志后回复 `ACK`；Leader 攒够多数派 `ACK` 就按序发出 `COMMIT` 并在本地应用状态机。因为前一条提案没有确认送出顺序之前，后续提案绝不会超车提交，主序约束在零额外协商开销下自然成立。

### 2.3 细究 Recovery 暗差：ZAB 为何不怕 Raft Figure 8，又付出了什么代价

熟悉 DIST-06 里 Raft Figure 8 幽灵覆盖的读者，看到这里可能会冒出一个犀利的问题：ZAB 的新主在 Phase 2 同步历史时，把前朝留下的未提交日志（那些只在部分节点出现、还没来得及提交的旧纪元提案）也原封不动装进 `NEWLEADER` 发给多数派并提交了，它为什么不会触发 Raft Figure 8 那种「已提交旧日志被后来者抹平」的灾难？

答案藏在两个极微妙的细节里：

- 第一，Raft 在选出新主后立刻进入正常日志复制状态，旧任期的日志依然带着旧的 `term` 标签躺在日志里，所以新主在成功把一条本任期日志复制到多数派之前，绝不能仅凭副本数去提交旧任期日志；而 ZAB 在进入 Phase 3 广播之前，硬生生插了一道全集群同步的 Phase 2 闸门——`NEWLEADER` 消息把整份初始历史连同新纪元 `currentEpoch = e'` 一起打包，在多数派落盘确认 `ACK-LD` 并下发 `COMMIT` 之后，这份历史里的每一条旧提案都已经被锁进了新纪元 $`e'`$ 的多数派承诺里。此后任何想在未来发起选主的候选人，在 Phase 1 Discovery 阶段必定会撞上这个多数派里的至少一位证人，拿到 `currentEpoch >= e'` 的完整历史，绝无可能翻出更旧朝代的残余分支把它覆盖掉[[5]](https://doi.org/10.1109/DSN.2011.5958223)。
- 第二，作为硬币的另一面，ZAB 这道「先全量同步再开门营业」的闸门也带来了明确的可用性代价：每逢 Leader 宕机或网络抖动触发重选，整个集群在 `Phase 0 + Phase 1 + Phase 2` 期间完全拒绝一切写请求（在旧版 ZooKeeper 中甚至连挂在重连 Follower 上的读都会中断）。如果集群快照体积达到数 GB 且正好有落后节点走 `SNAP` 同步，或者选主期间网络持续抖动，不可写窗口很容易从几百毫秒拖长到数秒乃至数十秒。同时，ZAB 与 VR、Multi-Paxos、Raft 一样，依然被困在「唯一主节点」的物理牢笼里——只要一迈出同城机房，跨洲光速的铁壁就会迎面撞来。

---

## 三、单主的广域网天花板：为什么跨洲部署让 Multi-Paxos 付出 2 WAN RTT

让我们把视角从同城三机房拉开，放到一张横跨太平洋与大西洋的世界地图上。假设你的核心业务在东京（Tokyo）、法兰克福（Frankfurt）和美国东岸弗吉尼亚（Virginia）部署了一套跨洲强一致集群，任意两大洲之间的光纤往返时延（WAN RTT）平均为 $`80\text{ ms}`$（光在真空里跑一万公里来回就需要约 $`67\text{ ms}`$，加上光纤折射率约 1.47 与沿途路由器转发，跨洲 $`80\text{–}150\text{ ms}`$ 是硬碰硬的物理下界，换再贵的网卡也加速不了）。

在这个跨洲 3 节点（或 5 节点）集群里，如果你沿用 Multi-Paxos、Raft、VR 或 ZAB 这类单主协议，假设当前唯一的 Leader 落在了美东弗吉尼亚。现在，东京机房里的一台业务服务器收到用户写请求，来看看这个数据包要经历怎样一场环球旅行：

1. **第一趟跨洋来回（转发往返，1 WAN RTT = 80 ms）**：东京本地副本没有写权限，只能把请求封包，跨越太平洋发往美东 Leader（去程 $`40\text{ ms}`$）；等美东处理完后，最终结果还要再跨越太平洋传回东京（回程 $`40\text{ ms}`$）。
2. **第二趟跨洋来回（多数派复制，1 WAN RTT = 80 ms）**：美东 Leader 收到写请求后，自己落盘算 1 票，还差至少 1 票（3 节点）或 2 票（5 节点）才能凑够多数派，于是必须向法兰克福与东京并发发送 `Accept` / `AppendEntries`，等最近的那座跨洲机房落盘并返回 `ACK`——这又消耗了整整 1 个 WAN RTT（$`80\text{ ms}`$）。

两笔硬开销一相加：同城机房里只需要 1–2 毫秒就能落袋的稳态写入，到了非主地域的跨洲客户端手里，死死钉在了 $`2 \times \text{WAN RTT} = 160\text{ ms}`$。

![跨洋写入时延对决：Multi-Paxos 2 WAN RTT 转发 vs EPaxos 1 WAN RTT 快速路径](assets/05-vr-zab-epaxos/fig-03.svg)

延迟翻倍还只是冰山一角。单主架构在广域网里还会同时引爆另外两个结构性痛点：

- **带宽偏科与单点瓶颈**：无论集群横向扩展到 5 个还是 7 个大洲，所有写请求的序列化、日志复制发包与客户端连接维护，统统死压在唯一 Leader 那一台机器上。其余地域的副本只干收日志的轻活，带宽和 CPU 闲得发慌，全局吞吐天花板被单机网卡锁死。
- **Leader 宕机时的跨洲盲区**：一旦美东机房海底光缆抖动或主节点突发宕机，跨洲选主超时通常要设到几秒级别以防误判，在完成新主选举、日志补齐和客户端路由刷新之前，全球所有地域的写流量一起陷入停摆。

如果非主地域的客户端不用先千里迢迢找远方 Leader 报到，而是直接连身边 1 毫秒可达的本地副本，一轮跨洲通信就把写入拍板定案，把 $`160\text{ ms}`$ 硬生生砍半到 $`80\text{ ms}`$，顺便把全球写流量平摊到每个大洲，该有多香？正是这个诱人的物理红利，引燃了分布式共识领域长达二十年的「跳出单主」突围战。

---

## 四、破局三连击：Fast Paxos 的 $`\lceil 3N/4 \rceil`$ 门槛、Mencius 的慢节点噩梦与 EPaxos 的依赖图

想要甩掉唯一 Leader，工程直觉上只有三条路可走：第一条路是保留协调者兜底，但稳态让客户端绕过协调者直接找 Acceptor 拍板（Fast Paxos）；第二条路是别抢同一根日志，按副本编号把日志槽位轮流分田到户，人人轮流当主（Mencius）；第三条路最彻底——干脆取消全局统一编号，让每个副本就近当命令主，只给真正冲突的操作画依赖图，事后再用确定性算法解出同一条执行线（EPaxos）。下面我们把这三条路的巧思与各自的暗礁逐一解剖。

### 4.1 Fast Paxos（Lamport 2006）：省掉一次转发，但要交 $`\lceil 3N/4 \rceil`$ 保护费

2005–2006 年，再次出手破局的正是 Leslie Lamport 本人。他在 *Distributed Computing* 期刊上发表了《Fast Paxos》[[10]](https://doi.org/10.1007/s00446-006-0005-x)，思路极其锐利：经典 Multi-Paxos 之所以从客户端发出到学习者获知结果需要 3 个消息延迟（Client → Leader → Acceptors → Learners），是因为多了一步「向 Leader 汇报」。如果协调者提前把某一轮（Round）标记为「快速轮（Fast Round）」，广播一声「这一轮大伙直接听客户端的，不用找我中转」，那么客户端就可以直接把值 `v` 广播给所有 Acceptor，Acceptor 落盘后直接回复客户端（或 Learner）——从 3 步压成 2 步，正好砍掉 1 个 WAN RTT。

听上去毫无破绽，可分布式世界里从来没有免费的午餐。只要允许多个客户端不经过单一协调者、并发向 Acceptor 群组直写不同值，就必然会发生碰撞（Collision）。

让我们在 5 节点 Acceptor 集群（`A1` 至 `A5`）上走一遍【示意】反例，亲眼看看如果沿用经典多数派（3/5）作为快速提交门槛，安全性是怎么当场崩塌的：

- 设客户端 1 提出值 $`v_1`$，客户端 2 并发提出值 $`v_2`$。
- 在快速轮 $`r`$ 中，`A1`、`A2`、`A3` 先收到了 $`v_1`$ 并接受它，于是客户端 1 看到 3/5 份回执，兴高采烈地认为 $`v_1`$ 已经选定提交；几乎同一时间，`A4`、`A5` 先收到了 $`v_2`$ 并接受它。
- 紧接着网络抖动触发了新一轮经典恢复（Classic Round $`r + 1`$），协调者在 Phase 1 联系了一个合法的经典多数派 $`Q_c = \{A_3, A_4, A_5\}`$。
- 协调者盯着收上来的三份选票傻眼了：`A3` 投了 $`v_1`$，`A4` 和 `A5` 投了 $`v_2`$——在协调者眼里，$`v_2`$ 居然拿到 2 票占了上风，$`v_1`$ 只有可怜的 1 票。如果协调者按多数规则选了 $`v_2`$，就把刚刚已经告诉客户端 1 提交成功的 $`v_1`$ 当场覆盖；如果协调者不敢选，全集群就此卡死。

到底要把快速法定人数 $`Q_f`$ 抬到多大，才能让协调者在碰撞恢复时，永远能从杂讯里一眼认出那个唯一可能已被选定的值？Lamport 给出了优雅的三重交集定理[[10]](https://doi.org/10.1007/s00446-006-0005-x)：要使任意一个快速轮中可能提交的值 $`v_1`$ 在恢复阶段压倒任何竞争者 $`v_2`$，必须满足任意两个快速法定人数与任意一个经典恢复多数派三者交集非空，也就是：

$$Q_f + Q_f + Q_c > 2N \iff 2 Q_f + Q_c > 2N$$

![Fast Paxos 3N/4 快速法定人数与经典多数派的交集几何（5 节点视角）](assets/05-vr-zab-epaxos/fig-04.svg)

当经典恢复法定人数取标准多数派 $`Q_c = \lfloor N/2 \rfloor + 1`$（在 $`N = 2f + 1`$ 时为 $`f + 1`$）代入上式：

$$2 Q_f > 2N - \left(\left\lfloor \frac{N}{2} \right\rfloor + 1\right) \implies Q_f = \left\lceil \frac{3N}{4} \right\rceil$$

来验算几组最常用的集群规模：

- $`N = 3`$：$`Q_c = 2`$，$`Q_f = \lceil 9/4 \rceil = 3`$（3 台机器必须全员在线才能走快速路径，挂 1 台立刻退回慢路径）。
- $`N = 5`$：$`Q_c = 3`$，$`Q_f = \lceil 15/4 \rceil = 4`$（正如 `tools/sim.py quorum` 中的 `fast_paxos_quorum_5nodes = 4`：任何提交的 $`v_1`$ 至少占 4 席，与任意 3 席的经典恢复派至少重叠 $`4 + 3 - 5 = 2`$ 席，绝不会被 1 席杂讯反杀）。
- $`N = 7`$：$`Q_c = 4`$，$`Q_f = \lceil 21/4 \rceil = 6`$。

这个 $`\lceil 3N/4 \rceil`$ 的数学门槛虽然漂亮，却在工程上埋下两颗暗雷：

1. **碰撞退化雪上加霜**：只要两个客户端并发抢同一个槽位撞了车，快速轮就白跑一趟，必须由协调者介入再补跑经典 Paxos，延迟非但没省，反而倒贴成 2–3 WAN RTT；而在高并发写库里，所有写请求都盯着「下一个全局日志槽位」，碰撞几乎每毫秒都在发生。
2. **广域网长尾不降反升**：在 5 个大洲部署的集群里，经典多数派只需等第 3 快的洲回复，可以自动无视最慢的两个远方大洲；而 Fast Paxos 的 4/5 快速派逼着你去等第 4 快的洲回复，往往为了等那座跨半个地球的第 4 洲，单轮 RTT 本身就比 3/5 慢出一大截，还丧失了一半的快速路径容错裕度（挂 2 台时虽然还能走慢路径维持可用，但快速路径已彻底瘫痪）。

### 4.2 Mencius（Mao et al. OSDI 2008）：把日志条分田到户，却败给一只慢节点

Fast Paxos 撞车的根源，在于全球客户端都在抢同一个槽位编号。2008 年，加州大学圣迭戈分校（UCSD）的 Yanhua Mao、Keith Marzullo 与 Yahoo! Research 的 Flavio Junqueira（正是 ZAB 的作者之一）在 USENIX OSDI 发表了以中国思想家命名的协议——Mencius（孟子）[[11]](https://www.usenix.org/conference/osdi-08/mencius-building-efficient-replicated-state-machines-wans)。取名「孟子」，寓意「众节点平等分权，各司其职」，不再搞单主独裁。

Mencius 的点子非常直白，甚至带着几分分田到户的朴素智慧：既然集群有 $`N`$ 个副本（编号 $`0, 1, \dots, N-1`$），干脆把无穷长的全局日志条按取模切成 $`N`$ 份——副本 $`0`$ 专管槽位 $`0, N, 2N, \dots`$，副本 $`1`$ 专管槽位 $`1, N+1, 2N+1, \dots`$，以此类推。

如此一来，奇迹立现：

- 每个地域的客户端直接把写请求交给本地副本，本地副本立刻把请求塞进属于自己的下一个专属槽位，以原生 Leader 身份发起一轮经典 Paxos Phase 2——只需普通多数派（5 节点里只需 3 票，彻底摆脱 Fast Paxos 的 4/5 门槛），1 WAN RTT 就地提交。
- 整个集群的写吞吐量不再卡在单台机器上，而是线性平摊到全部 $`N`$ 个地域的副本，各地域网卡带宽物尽其用。

那如果东京深夜没人写请求，而美东正值白天流量高峰，美东把槽位 1、4、7、10 全写满了，东京专属的槽位 0、3、6、9 一直空着怎么办？状态机必须按 `0, 1, 2, 3, ...` 严格顺序执行，前面有洞后面就得干等。

Mencius 对此准备了 `SKIP` 机制：当空闲节点收到远方同伴的更高槽位提案时，立刻顺手搭便车广播一条 `SKIP` 消息，宣告「我名下从 $`a`$ 到 $`b`$ 这些空槽位都跳过不写了」；如果某台机器干脆宕机失联，其他节点在超时后可以依法启动 Paxos 撤销机制，替宕机节点往它留下的空槽位里填入 `SKIP` 把洞封死[[11]](https://www.usenix.org/conference/osdi-08/mencius-building-efficient-replicated-state-machines-wans)。

听起来天衣无缝，直到它遇上了分布式系统里最讨厌的反派——慢节点（Straggler）。宕机其实最好处理，痛痛快快死了，同伴替你填 `SKIP` 就完事；最致命的是「没死但半死不活」的节点：某地域遭遇跨洲网络拥塞、本地磁盘 I/O 抖动或者长时间 GC 停顿，每隔几百毫秒还能勉强回一两个心跳（不触发宕机接管），却迟迟吐不出自己专属槽位的提案或 `SKIP`。结果整条全局日志的执行指针就像高速路上三条车道里最前面突然停了辆龟速拖拉机，后面另外两个健康大洲哪怕每毫秒提交一万条写请求，也全部堵死在执行队列里寸步难行——全集群的响应延迟退化为最慢那一台机器的延迟。

### 4.3 EPaxos（Moraru et al. SOSP 2013）：把全局全序拆成按需偏序图 + Tarjan SCC 破环

Fast Paxos 怕并发碰撞和 3N/4 高门槛，Mencius 怕慢节点卡住全局编号。2013 年，卡内基梅隆大学（CMU）与 Intel Labs 的 Iulian Moraru、David G. Andersen 和 Michael Kaminsky 在操作系统顶会 ACM SOSP 上祭出了一篇惊艳四座的论文《There Is More Consensus in Egalitarian Parliaments》，正式推出 EPaxos（Egalitarian Paxos，平等主义 Paxos）[[12]](https://doi.org/10.1145/2517349.2517350)。

EPaxos 的破局洞察直接打在了七寸上：为什么东京用户改账户 A，非要等法兰克福用户改账户 B 先排好全局序号？两条操作压根不碰同一份数据，先执行谁、后执行谁，对最终状态和线性一致性毫无影响。只有真正读写同一个键的「冲突命令（Interfering Commands）」才需要彼此定序。

基于这一洞察，EPaxos 彻底抛弃了全局一维日志条，改用二维实例矩阵（每个副本 $`R`$ 独立拥有一行无限递增的槽位 $`R.1, R.2, \dots`$），并用一套精妙的两阶段机制把「达成共识」与「确定执行顺序」彻底解耦[[12]](https://doi.org/10.1145/2517349.2517350)：

1. **就近接单与 `PreAccept`（Phase 1）**：任意地域的客户端直接把命令 $`\gamma`$ 交给身边最近的副本 $`L`$，$`L`$ 当场成为这条命令的「命令主（Command Leader）」，在自己那一行划出一个新实例槽位 $`L.i`$。$`L`$ 扫描自己本地已知的所有与 $`\gamma`$ 冲突（操作键有交集）的实例，打包成初始依赖集合 `deps`，算出初始序号 `seq = 1 + max(deps 中所有实例的 seq)`，然后向一个快速法定人数 $`F_{\text{quorum}}`$ 广播 `PreAccept(γ, seq, deps, L.i)`。
2. **同伴核对与快速路径（1 WAN RTT 提交）**：每个收到 `PreAccept` 的副本 $`R`$ 同样扫描自己本地与 $`\gamma`$ 冲突的实例，把自己看到的补充进去，算出一份合并后的 `(seq_R, deps_R)` 并回复 `PreAcceptOK`。接下来就是见证奇迹的时刻：如果命令主 $`L`$ 收齐了快速法定人数的回复，且所有回复返回的 `(seq_R, deps_R)` 完全一致（说明在跨洲传播窗口里，没有其他大洲并发撞上同一个键），$`L`$ 立刻判定走快速路径——直接给该实例打上 `Committed` 标记、在满足依赖条件后返回客户端成功，并异步向所有同伴发送 `Commit` 通知。全程严格只需 1 WAN RTT。
3. **快速法定人数的数学黑魔法**：更令学术界惊叹的是，EPaxos 优化版把 $`N = 2F + 1`$ 集群上的快速法定人数压缩到了比 Fast Paxos 和 Generalized Paxos 都少 1 席的理论紧下界[[12]](https://doi.org/10.1145/2517349.2517350)：
   $$Q_{\text{fast}}^{\text{EPaxos}} = F + \left\lfloor \frac{F + 1}{2} \right\rfloor \quad (\text{含命令主自身})$$
   把工程上最常见的两种集群规模代进去算一下：
   - 当 $`N = 3\,(F = 1)`$ 时：$`Q_{\text{fast}} = 1 + \lfloor 2/2 \rfloor = 2`$（恰好等于简单多数派 $`2/3`$）；
   - 当 $`N = 5\,(F = 2)`$ 时：$`Q_{\text{fast}} = 2 + \lfloor 3/2 \rfloor = 3`$（恰好等于简单多数派 $`3/5`$，连 Fast Paxos 的 $`4/5`$ 保护费都免了；不过论文同时指出，为了大幅简化故障恢复路径，也可以退而采用 $`2F = N - 1`$ 作为简化版快速法定人数）。
4. **冲突慢路径（2 WAN RTT）**：如果另一大洲恰好并发写入了同一个键 `x`（比如东京 `R1.1: W(x, 1)` 和美东 `R2.1: W(x, 2)`），仲裁同伴 `R3` 在给 `R1.1` 回 `PreAcceptOK` 时会把已经看到的 `R2.1` 塞进 `deps`，导致收上来的回复出现分歧。此时命令主 $`L`$ 自动切入慢路径：把所有同伴返回的 `deps` 取并集、`seq` 取最大值，再补发一轮经典 `Paxos-Accept(γ, seq_final, deps_final, L.i)`，等普通多数派 $`F + 1`$ 确认后宣布提交（共 2 WAN RTT），然后异步广播 `Commit`。
5. **Tarjan 强连通分量（SCC）确定性破环**：慢路径一跑完，一个耐人寻味的现象出现了——`R1.1` 的最终依赖里躺着 `R2.1`，而 `R2.1` 的最终依赖里也躺着 `R1.1`。两个已提交实例在有向依赖图里拧成了一个双向死环 `R1.1 <-> R2.1`。没有全局主节点居中拍板，怎么保证东京、美东、法兰克福三地按完全一致的顺序执行它们？EPaxos 给所有副本装上了同一套纯确定性的图执行引擎（论文 Algorithm 2）[[12]](https://doi.org/10.1145/2517349.2517350)：
   - 对目标已提交实例 $`u`$，递归沿 `deps` 找出所有可达祖先实例（若有祖先尚未 `Committed`，先阻塞等待它提交，必要时主动触发显式恢复接管）；
   - 在这张全已提交的有限子图上运行经典的 Tarjan 强连通分量（SCC）算法，把所有互相纠缠的环各自缩成一个超节点，天然得到一张无环有向图（DAG）；
   - 按拓扑逆序（先执行没有前置依赖的超节点）逐个消费；对于同一个 SCC 超节点内部的多个实例，全集群统一按字典序 `(seq, replica_id, instance_id)` 从小到大逐一执行。
   因为每个副本收到的已提交 `(seq, deps)` 在数学上严格一致，Tarjan 缩点与字典序拆环的结果在全球每台机器上必然分毫不差。

![EPaxos 冲突依赖环与 Tarjan 强连通分量（SCC）的确定性破环执行](assets/05-vr-zab-epaxos/fig-05.svg)

### 4.4 十年后的两记冷水：形式化缺陷与《EPaxos Revisited》的 4 倍尾延迟

2013 年 EPaxos 论文一出，整个分布式社区几乎沸腾了：无需单主、5 节点只需 3 票、无冲突 1 WAN RTT、天生免疫单机慢节点（慢节点只要不和当前键冲突，完全不影响其他大洲提交和执行）。按理说，它应该在三年内席卷全球多活数据库。可十年过去，生产环境里主流的分布式底座依然是 Raft 和 Multi-Paxos，EPaxos 却成了「论文神作、线上稀有动物」。这背后是学术界后来泼出的两盆透心凉的冷水。

第一记冷水来自形式化验证的利剑（【开源缺陷】）：EPaxos 稳态流程已经够绕了，但真正令人头皮发麻的是显式故障恢复（Explicit Prepare）——当某条命令的命令主在 `PreAccept` 半路崩溃，另一台副本必须接手替它收拾残局，不仅要判断原命令有没有可能已经走快速路径提交，还要在缺少部分副本响应的残缺信息里，推导出所有潜在的依赖集合交集。2020 年，法国 Télécom SudParis 的学者 Pierre Sutra 在 *Information Processing Letters* 发表《On the correctness of Egalitarian Paxos》[[13]](https://doi.org/10.1016/j.ipl.2019.105901)，一针见血地指出：EPaxos 不仅参考代码里藏着 Bug，连原论文附带的 TLA+ 形式化规约本身都存在安全性缺陷——当恢复流程在不同 Ballot 之间切换并重算依赖集合时，新恢复者可能漏掉某个曾在旧 Ballot 被部分副本记录的依赖关系，导致不同副本在极端并发交错下计算出不一致的执行序，直接击穿线性一致性。这个发现给所有想手撸 EPaxos 的团队敲响了警钟：连原作者写了 TLA+ 都能看走眼的恢复状态机，普通工程团队的维护风险高得惊人。

第二记冷水来自真实广域网的性能复盘：2021 年，斯坦福大学与 MIT 团队（Sarah Tollman、Seo Jin Park 与 Raft 作者之一 John Ousterhout）在 USENIX NSDI 发表了重磅论文《EPaxos Revisited》[[14]](https://www.usenix.org/conference/nsdi21/presentation/tollman)。他们把 EPaxos 与 Multi-Paxos 拉到真实的跨洲广域网与更贴近业务的冲突负载下重新做了全面体检，揭开了两个当年论文基准测试没完全暴露的残酷事实：

1. **尾延迟（p99）惨遭反杀 4 倍以上**：EPaxos 的快速提交只是把操作写进了依赖图，客户端要拿到执行结果（尤其是带返回值的读改写或线性读），必须等图里所有前置依赖全部提交并按 SCC 跑完。当真实业务里出现中等比例冲突或跨洲热点键时，后来的命令会不断挂在前序未提交命令的尾巴上，拉出长达十几跳的依赖链条（Dependency Chains）甚至巨型 SCC。只要链条最前端有一条命令走了 2 RTT 慢路径或撞上跨洲抖动，整串依赖链上的命令就全部阻塞在「已提交但无法执行」的悬空状态里。实测显示，广域网负载下 EPaxos 的尾延迟比 Multi-Paxos 恶化了 4 倍以上[[14]](https://www.usenix.org/conference/nsdi21/presentation/tollman)。
2. **执行活锁与高冲突退化**：在多地域持续争抢热门键的极端场景下，新命令源源不断地把自己缝进旧命令的依赖环里，导致 SCC 迟迟无法闭合，出现类似「饿死」的执行阻塞。作者在论文里尝试引入同步物理时钟（在本地适当延迟几毫秒处理跨洲消息，让各副本按更接近真实时间顺序看到命令），确实把冲突率砍掉了一半以上、平均延迟降了最多 7.5%，但这恰恰从侧面证明：单靠无主逻辑图并不能白嫖低延迟，越想压住长尾，越得请回物理时钟或中心化定序。

---

## 五、可运行 Python 仿真：`tools/sim.py quorum` 量化跨洋时延与冲突拐点

纸面推演完理论边界，我们直接运行本书自带的确定性仿真脚本，量化观察在典型的跨洲广域网环境（$`\text{WAN RTT} = 80.0\text{ ms}`$）下，Multi-Paxos 非主地域写入、EPaxos 随冲突率攀升的平均提交时延，以及 5 节点 Fast Paxos 的快速法定人数门槛。

在仓库根目录执行以下命令：

```bash
python3 tools/sim.py quorum
```

终端输出如下精确 JSON 结果：

```json
{
  "wan_rtt_ms": 80.0,
  "comparison": {
    "conflict_0pct": {
      "multipaxos_avg_ms": 160.0,
      "epaxos_avg_ms": 80.0,
      "fast_paxos_quorum_5nodes": 4
    },
    "conflict_5pct": {
      "multipaxos_avg_ms": 160.0,
      "epaxos_avg_ms": 83.5,
      "fast_paxos_quorum_5nodes": 4
    },
    "conflict_20pct": {
      "multipaxos_avg_ms": 160.0,
      "epaxos_avg_ms": 96.3,
      "fast_paxos_quorum_5nodes": 4
    },
    "conflict_50pct": {
      "multipaxos_avg_ms": 160.0,
      "epaxos_avg_ms": 119.1,
      "fast_paxos_quorum_5nodes": 4
    }
  }
}
```

把这四组真实仿真数字拆开细读，能直接看到两层极具价值的工程信号：

1. **提交路径均值的线性解析验算**：
   - 在 `tools/sim.py quorum` 的确定性模型中，每档冲突率 $`p \in \{0\%, 5\%, 20\%, 50\%\}`$ 各执行 $`n = 1000`$ 次非主地域写操作，设单次跨洲往返 $`\text{RTT}_{\text{WAN}} = 80.0\text{ ms}`$。
   - **Multi-Paxos** 对所有非主地域请求一律先转发主节点再同步多数派，无论冲突率高低，平均提交延迟纹丝不动地钉在 $`2 \times 80.0 = 160.0\text{ ms}`$。
   - **EPaxos** 在无冲突（概率 $`1 - p`$）时走 1 WAN RTT 快速路径（$`80.0\text{ ms}`$），碰撞冲突（概率 $`p`$）时补一轮 Accept 走 2 WAN RTT 慢路径（$`160.0\text{ ms}`$）。其理论期望时延为：
     $$\mathbb{E}[L_{\text{EPaxos}}] = (1 - p) \cdot \text{RTT}_{\text{WAN}} + p \cdot 2\,\text{RTT}_{\text{WAN}} = (1 + p) \cdot 80.0\text{ ms}$$
     逐档对照理论值与仿真值：
     - 冲突率 0%：理论 `80.0 ms`，仿真 `80.0 ms`（直接砍半，省去整整 80 ms）；
     - 冲突率 5%：理论 `84.0 ms`，仿真 `83.5 ms`（单次抽样标准误 $`\sqrt{0.05 \times 0.95 / 1000} \times 80 \approx 0.55\text{ ms}`$，完全吻合）；
     - 冲突率 20%：理论 `96.0 ms`，仿真 `96.3 ms`；
     - 冲突率 50%：理论 `120.0 ms`，仿真 `119.1 ms`（均值红利已缩水一半）。
   - **Fast Paxos 5 节点门槛**：`fast_paxos_quorum_5nodes = 4` 严格印证了公式 $`\lceil 3 \times 5 / 4 \rceil = 4`$，意味着在 5 洲部署下 Fast Paxos 必须等待第 4 快的洲确认，比经典 3/5 多数派多扛一段跨洲长尾。

2. **为什么不能只盯着均值就盲目上无主（模型边界诚实说明）**：
   - 上述仿真刻意聚焦于单操作提交阶段（Commit Latency）的独立采样均值，没有叠加真实广域网里的两个放大器：一是上一节提到的依赖链执行阻塞（Commit-to-Execute Latency），当冲突率越过 5%–10% 且键访问服从 Zipf 热点分布时，多条慢路径命令会串成雪球般的 SCC 阻塞链，虽然平均提交时延看起来还在 `96.3 ms` 或 `119.1 ms` 优于 Multi-Paxos 的 `160.0 ms`，但客户端真正感受到的 p99 端到端完成时延却可能飙到 `400–600 ms` 以上[[14]](https://www.usenix.org/conference/nsdi21/presentation/tollman)；二是物理网络的不对称 RTT——如果主节点本身就部署在流量最集中的核心大洲，Multi-Paxos 对绝大多数本地请求其实只需要 1 RTT，只有少数跨洋流量才付 2 RTT。仿真均值是判断理论上限的尺子，落到架构评审里必须叠加冲突分布与地域流量占比一起算。

---

## 六、工业实现差异：五套生产系统如何把纸面协议改造成硬核引擎

纸面论文解决的是「逻辑上能不能成立」，工业系统面对的却是「磁盘坏块、跨洲光缆抖动、热点键倾斜与十亿行存量代码」。沿着 VR、ZAB、EPaxos 与 Multi-Paxos 这几条谱线，今天开源界与商业数据库已经演化出五套风格迥异的硬核实现。

| 系统 / 协议家族 | 领导模型与稳态写路径 | 跨洋非主写 RTT | 核心定序机制 | 故障模型与恢复短板 | 典型生产定位 |
|---|---|---|---|---|---|
| **TigerBeetle VSR**（VR Revisited + CTRL） | 强单主 + 副本链式复制 + 灵活法定人数（默认 6 节点：3/6 写、4/6 选主） | 2 WAN RTT（专为单区极速吞吐设计） | 单调 `view` + 连续 `op-number` 严格日志 | 显式抵御磁盘静默损坏与扇区丢失（`superblock` 多份 + `nack`）；不面向跨洲无主多写 | 高频双录金融记账总账引擎 |
| **Apache ZooKeeper**（ZAB 1.0） | 强单主广播；Follower 转发写请求、默认本地直读 | 2 WAN RTT（本地读零跨洋但可能滞后） | 64 位 `zxid = (epoch, counter)` + TCP FIFO 主序 | 换主 `Discovery + Sync` 期间全集群阻塞不可写；单主网卡成写吞吐天花板 | 分布式协调、选主与配置元数据中心 |
| **Apache Cassandra Accord**（CEP-15） | 完全无主；任意副本就近协调跨分区读改写事务 | 无冲突 1 WAN RTT；冲突退化 2 WAN RTT | 全局单调逻辑/混合时间戳 + 依赖集合 + 确定性图执行 | 高冲突热键下尾延迟上升；无主恢复与跨区状态机复杂度远高于主备 | 全球多活宽列库严格可串行化通用事务 |
| **CockroachDB Multi-Region**（Multi-Raft + 地域亲和） | 分片级 Multi-Raft + 独立 Leaseholder 钉在用户近端地域 | 本地域行 1 RTT；`GLOBAL` 表写付多洲高延迟换全球本地读 | Range 级 Raft 日志 + HLC 混合逻辑时钟 | 跨地域共享热键仍受单 Leaseholder 限制，需建表显式声明数据局部性 | 全球分布式 SQL 与跨区强一致事务库 |
| **经典 Multi-Paxos**（Chubby / Spanner 底座） | 稳定租约 Leader 省去 Phase 1，单主批量流水线 | 非主地域 2 WAN RTT；同城 1 LAN RTT | Ballot 提案号 + 槽位日志（可允许并发补洞） | 论文留白多，成员变更、快照与磁盘校验需各系统自行补齐并长期打磨 | 高可靠分布式锁与云原生数据库复制层 |

![从单主到无主：五大工业共识实现在核心机制与故障边界上的分化](assets/05-vr-zab-epaxos/fig-06.svg)

逐一拆解这五家在源码与架构层做出的关键改造，能看清每条协议暗线在真实世界里长出的肌肉。

### 6.1 TigerBeetle VSR：为什么现代金融总账复活了 1988 年的 VR

当绝大部分新项目默认抓起 Raft 开干时，专门做高性能双录金融记账数据库的 TigerBeetle 却反其道而行之，直接基于 Liskov 与 Cowling 的 *Viewstamped Replication Revisited* 从零写了一套 Zig 语言的 VSR 内核[[3]](https://github.com/tigerbeetle/tigerbeetle/blob/main/docs/internals/vsr.md)。他们之所以做出这个看似复古的选择，背后藏着三条硬核的工程考量：

- **向「磁盘永不撒谎」的经典故障模型宣战**：传统 Paxos、Raft 乃至原版 VRR 都运行在「崩溃-恢复（Crash-Recovery）」模型下——假设节点要么好好的，要么干净地死机，绝不假设磁盘会静默损坏、丢扇区或发生位翻转。然而威斯康星大学团队在 USENIX FAST 2018 最佳论文《Protocol-Aware Recovery for Consensus-Based Storage》中用实验狠狠打脸：只要给 ZooKeeper 或 LogCabin 的本地日志注入一个极常见的单块磁盘损坏，传统副本要么盲目截断丢数据，要么把坏状态传播出去导致整个多数派丢弃已提交记录[[4]](https://www.usenix.org/conference/fast18/presentation/alagappan)。TigerBeetle 把这篇论文提出的 CTRL（Corruption-Tolerant Replication）协议感知恢复直接焊进了 VSR：抛弃了原版 VRR 的无盘恢复，改用磁盘上多份冗余的 `superblock` 持久化视图元信息，把 WAL 做成双环形缓冲区，在视图切换（TigerBeetle 将消息更名为更直白的 `ExitView` / `JoinView` / `View`）期间引入 `nack`（显式否定确认）机制，使副本能精准区分「我从未见过这条日志」与「我的本地磁盘弄丢了这条日志」，从而只在安全证明成立时截断日志，坏块则从健康同伴处按校验和自动修复[[3]](https://github.com/tigerbeetle/tigerbeetle/blob/main/docs/internals/vsr.md)。
- **链式复制与 6 节点灵活法定人数**：普通单主共识里，Leader 要把每批数据分别发给 $`N - 1`$ 个 Follower，主节点出口网卡很快打满。TigerBeetle VSR 把副本连成一条复制链（Replication Chain）：主节点只发给链上下一家，每个备节点一边把 `prepare` 写进本地 WAL，一边立刻转发给链上下一个同伴，写盘完毕再把轻量的 `prepare_ok` 回传主节点，把带宽压力均摊到全集群；同时采用偶数 6 节点部署，配合灵活法定人数（Replication Quorum = 3/6，View-Change Quorum = 4/6，满足 $`3 + 4 > 6`$），在保持极低写延迟的同时兼顾单机房多盘容错（关于灵活法定人数的完整理论详见 DIST-08）[[3]](https://github.com/tigerbeetle/tigerbeetle/blob/main/docs/internals/vsr.md)。
- **确定性仿真器 VOPR 压测**：TigerBeetle 把时钟、网络与磁盘 I/O 全部抽象为确定性接口，靠自研仿真器 VOPR 每天替 VSR 跑相当于数千年真实运行时间的分区、丢包、乱序与磁盘位翻转注入，用工业级工程手段把 VR 的安全不变量锤打得固若金汤。

### 6.2 Apache ZooKeeper ZAB 1.0：理论三阶段的务实瘦身与读语义取舍

对照 DSN 2011 论文与 Apache ZooKeeper 线上源码，可以清楚看到理论向生产妥协的痕迹[[5]](https://doi.org/10.1109/DSN.2011.5958223)[[7]](https://cwiki.apache.org/confluence/display/ZOOKEEPER/Zab1.0)[[8]](https://zookeeper.apache.org/doc/current/zookeeperInternals.html)：

- **从全量历史到 `DIFF / TRUNC / SNAP` 增量同步**：理论论文里为了简化证明，Phase 1/2 直接在消息里塞整份历史 $`h_f`$；生产代码在百万级 znode 内存树上绝不能这么干，因此 Zab 1.0 改为只交换最新的 `lastZxid`，再由主节点按 `minCommittedLog` 与 `maxCommittedLog` 窗口分类下发 `DIFF` 增量、`TRUNC` 截断或 `SNAP` 快照。
- **弱化默认读一致性换超高读吞吐**：ZooKeeper 面向「读多写少（如 10:1 甚至 100:1）」的协调场景，因此允许客户端直接向任意 Follower 发起本地零网络开销读取，只保证单客户端会话内的单调读与 FIFO 顺序，不默认保证跨客户端线性一致；若业务需要绝对最新的强一致读，必须先发一次异步 `sync()` 屏障把该 Follower 追平到主节点进度[[6]](https://www.usenix.org/conference/usenix-atc-10/zookeeper-wait-free-coordination-internet-scale-systems)。
- **补课形式化验证**：由于工程实现的 Zab 1.0 与 DSN 2011 理论论文存在若干细节偏差（如纪元号从 `zxid` 提取的边界、Follower 重连并发窗口），社区专门在主仓库维护了 `zookeeper-specifications` TLA+ 规约集[[9]](https://github.com/apache/zookeeper/tree/master/zookeeper-specifications)，用来持续捕捉隐藏在恢复状态机里的微小死角。

### 6.3 Apache Cassandra Accord（CEP-15）：无主思想的第二次工业冲锋

EPaxos 在 NSDI 2021 挨了冷水之后，无主共识是不是就此判了死刑？并没有。Apache Cassandra 社区在 CEP-15（General Purpose Transactions）中推出的 Accord 协议[[15]](https://cwiki.apache.org/confluence/display/CASSANDRA/CEP-15:+General+Purpose+Transactions)[[16]](https://github.com/apache/cassandra-accord)，可以说是对 EPaxos 基因最彻底的一次现代工程化重写。

Cassandra 原本用经典的 Paxos LWT（Lightweight Transactions）支撑单分区条件更新，不仅一次写入要耗 4 个消息往返（2 WAN RTT），还压根做不了跨分区的 ACID 事务。Accord 团队（由 Benedict Elliott Smith、Blake Eggleston 等人领衔）把目标拔高到了一个极有野心的高度：在完全无主的多活集群里，以 1 WAN RTT 快速路径实现跨分区、任意多键的严格可串行化（Strict Serializability）通用事务[[15]](https://cwiki.apache.org/confluence/display/CASSANDRA/CEP-15:+General+Purpose+Transactions)。

为了避开当年 EPaxos 踩过的深坑，Accord 在三个关键机制上做了手术级改造：

- **用逻辑时间戳替代纯依赖环，消除复杂 SCC 死结**：EPaxos 之所以在执行期必须反复跑 Tarjan SCC 拆环，是因为两个冲突命令可能算出相同的 `seq` 互相咬死。Accord 为每笔事务赋予一个由全局唯一时间戳构成的拟议执行时间 `ExecuteAt`（融合节点 ID 打破平局，天然全序）：`PreAccept` 阶段各分区副本返回各自看到的冲突事务集与建议时间戳；若所有快速派副本同意原 `ExecuteAt` 且没有更新的冲突，1 WAN RTT 直接进 `Commit`；一旦发生冲突，协调者取最大时间戳更新 `ExecuteAt`，跑一轮 `Accept`（2 WAN RTT）冻结最终时间戳与依赖。由于 `ExecuteAt` 本身严格全序，所有跨分区副本只需按时间戳顺序等待前置依赖执行即可，彻底告别了大范围 SCC 破环与循环依赖死锁。
- **把共识层独立解耦并暴力仿真**：吸取了 EPaxos 恢复路径极易写错的教训，团队将 Accord 抽成独立零依赖的 Java 协议库 `apache/cassandra-accord`[[16]](https://github.com/apache/cassandra-accord)，内置类似 FoundationDB / TigerBeetle 风格的确定性模拟测试框架（Burn Tests），在合并进 Cassandra 主干之前就用海量随机网络延迟、时钟跳变与分区交错反复拷打协议不变量。
- **坦然承认冲突代价**：即便架构大幅净化，Accord 依然服从物理定律——无冲突跨洲事务可以痛快地吃下 1 WAN RTT 红利，可一旦全球多个大洲高频争抢同一行热数据，它同样会退化为 2 WAN RTT 慢路径并在执行队列产生排队。

### 6.4 CockroachDB Multi-Region 与 Multi-Paxos：用「数据局部性」优雅绕开无主战争

如果不想背负无主协议沉重的恢复状态机，难道跨洲数据库就只能乖乖忍受 2 WAN RTT 吗？CockroachDB 给出了工程界最务实的第三种答案：别和物理定律硬碰硬，把单主拆成十万个微小的分片主，再把每个分片主搬到离用户最近的那个大洲去[[17]](https://www.cockroachlabs.com/docs/stable/multiregion-overview)。

在 CockroachDB 的多地域架构里，底层依然死守稳定好修的 Multi-Raft，但上层在 SQL 建表语句里把数据按访问特征分成三类局部性（Table Localities）[[17]](https://www.cockroachlabs.com/docs/stable/multiregion-overview)：

- **`REGIONAL BY ROW`（按行归属地域）**：一张全球用户表，欧洲用户的行自动把分片 Leaseholder 钉在法兰克福，亚洲用户的行钉在东京，美东用户的行钉在弗吉尼亚。95% 以上用户平时都在自己所在大洲读写自己的数据，既保留了单主 Raft 的简单与强一致，又直接享受 0 RTT 租约本地读与 1 RTT 近端复制写。
- **`REGIONAL BY TABLE`（按表归属地域）**：只在单一业务区活跃的表，全部副本或主租约集中在主地域。
- **`GLOBAL`（全局只读热点表）**：国家代码、汇率、商品类目这类极少修改但全球高频读取的表，写入时主动支付昂贵的跨洲同步延迟（叠加时钟偏移等待窗口），换取全球任意大洲毫秒级本地强一致读。

对比之下，经典 Multi-Paxos（如 Google Chubby 与 Spanner 的复制底座[[18]](https://doi.org/10.1145/1281100.1281103)）采取的也是同一套哲学：通过精细的分片调度把绝大多数写入钉在近端 Leader，在少数不得不跨洲强一致协调的元数据场景里，宁愿稳稳当当付 2 WAN RTT，也不去赌高冲突下无主协议失控的 p99 长尾。

---

## 七、架构选型与取舍：什么时候该死守主备，什么时候才敢押注无主

走完 VR、ZAB、Fast Paxos、Mencius、EPaxos 与 Accord 这条跨度近四十年的演进长廊，落回真实的技术架构评审会，工程师最需要一份不带滤镜的决策标尺。下面这张选型决策树把核心取舍收敛为三个直击要害的问题。

![广域网无主共识 vs 区域主备复制：生产架构选型决策树](assets/05-vr-zab-epaxos/fig-07.svg)

顺着这棵决策树，可以把生产选型的硬红线浓缩为四条可直接拿去评审会拍板的准则：

1. **第一问：业务是否真的需要跨洲多活强一致写（$`\text{WAN RTT} > 40\text{ ms}`$）？**
   - 如果 90% 的部署形态是同城多可用区（AZ 间 RTT 仅 0.5–3 ms），或者异地只需异步容灾备份，直接把无主共识请出候选名单。同城环境下多省 1 ms 的理论优势，远远抵不上无主协议多出来的一个数量级的实现复杂度、排障难度与恢复边界风险。老老实实选主备协议族（Raft、Multi-Paxos、ZAB 或 VSR），把研发精力省下来打磨批量流水线、快照与可观测性，收益高得多。
2. **第二问：在同城主备阵营里，怎么在 VSR、ZAB 与 Raft 之间站队？**
   - 若目标是极致性能、零数据丢失容忍度的金融总账或底层核心存储，且团队具备自研确定性仿真框架的工程底气，VSR 加协议感知恢复（CTRL）（如 TigerBeetle 模式）是目前应对磁盘静默损坏与榨干单机吞吐的最强形态。
   - 若需要成熟现成的分布式协调与强主序 Watch 机制，且负载为典型读多写少，ZooKeeper（ZAB）依然久经沙场；但若新立项需要从零嵌入一款共识库，Raft 生态（etcd/raft、tikv/raft-rs，详见 DIST-06 与 DIST-07）在成员变更、生态工具链与团队上手速度上明显更占优势。
3. **第三问：跨洲多活写场景下，能否靠「数据局部性」把热点拆回各地域？**
   - 只要业务数据存在清晰的地域归属（比如电商订单按收货国家归属、社交账户按注册大区归属），优先采用 Multi-Raft / Multi-Paxos 配合 `REGIONAL BY ROW` 分片亲和，让每个大洲只写本地 Leaseholder。这种架构把单主的可控 p99 尾延迟与近端 1 RTT 写延迟兼收并蓄，是今天全球分布式数据库验证最充分的稳健路线。
4. **第四问：什么时候才真正值得押注 EPaxos / Accord 无主协议族？**
   - 必须同时满足三个苛刻前提：(a) 数据确实没有固定地域归属，多个大洲随时会对同一批分区发起跨洲强一致读改写；(b) 线上真实负载的跨洲并发热键冲突率长期稳定在 5% 以下，不会拉出巨型依赖链引爆 NSDI 2021 揭示的 4 倍尾延迟陷阱；(c) 团队选用经过确定性仿真充分锤打的成熟实现（如未来趋于成熟的 Cassandra Accord），而绝不轻言从零按 SOSP 2013 论文手写一套带优化快速法定人数的 EPaxos 恢复引擎。

如果说 DIST-04 讲清了 Paxos 如何用数学证明奠定强一致共识的地基，本篇则补齐了 Paxos 两侧最精彩的两段历史：一边是 1988 年便已启程、在 ZooKeeper 与 TigerBeetle 身上开枝散叶的主备复制谱系；另一边是向光速物理极限反复冲锋、最终在 Cassandra Accord 里重燃火种的无主共识谱系。接下来，在 DIST-06 里，我们将回到工程界普及度最高的那个名字——看看 Raft 如何在 2014 年把单主复制重新打磨成「可理解性革命」，又在教科书背后悄悄藏下了哪四个生产暗礁；而在 DIST-08 中，我们会进一步拆解 TigerBeetle 与云原生数据库背后的另一把利器：如何用 Flexible Paxos 打破「多数派必须过半」的古老教条。

---

## 参考文献

[1] Brian M. Oki, Barbara H. Liskov, Viewstamped Replication: A New Primary Copy Method to Support Highly-Available Distributed Systems, ACM PODC 1988 [https://doi.org/10.1145/62546.62549](https://doi.org/10.1145/62546.62549)

[2] Barbara Liskov, James Cowling, Viewstamped Replication Revisited, MIT CSAIL Technical Report MIT-CSAIL-TR-2012-021, 2012 [https://pmg.csail.mit.edu/papers/vr-revisited.pdf](https://pmg.csail.mit.edu/papers/vr-revisited.pdf)

[3] TigerBeetle Documentation, Viewstamped Replication Internals (docs/internals/vsr.md) [https://github.com/tigerbeetle/tigerbeetle/blob/main/docs/internals/vsr.md](https://github.com/tigerbeetle/tigerbeetle/blob/main/docs/internals/vsr.md)

[4] Ramnatthan Alagappan, Aishwarya Ganesan, Eric Lee, Aws Albarghouthi, Vijay Chidambaram, Andrea C. Arpaci-Dusseau, Remzi H. Arpaci-Dusseau, Protocol-Aware Recovery for Consensus-Based Storage, USENIX FAST 2018 [https://www.usenix.org/conference/fast18/presentation/alagappan](https://www.usenix.org/conference/fast18/presentation/alagappan)

[5] Flavio Paiva Junqueira, Benjamin C. Reed, Marco Serafini, Zab: High-performance broadcast for primary-backup systems, IEEE/IFIP DSN 2011 [https://doi.org/10.1109/DSN.2011.5958223](https://doi.org/10.1109/DSN.2011.5958223)

[6] Patrick Hunt, Mahadev Konar, Flavio P. Junqueira, Benjamin Reed, ZooKeeper: Wait-free Coordination for Internet-scale Systems, USENIX ATC 2010 [https://www.usenix.org/conference/usenix-atc-10/zookeeper-wait-free-coordination-internet-scale-systems](https://www.usenix.org/conference/usenix-atc-10/zookeeper-wait-free-coordination-internet-scale-systems)

[7] Apache ZooKeeper Wiki, Zab 1.0 Specification [https://cwiki.apache.org/confluence/display/ZOOKEEPER/Zab1.0](https://cwiki.apache.org/confluence/display/ZOOKEEPER/Zab1.0)

[8] Apache ZooKeeper Documentation, ZooKeeper Internals [https://zookeeper.apache.org/doc/current/zookeeperInternals.html](https://zookeeper.apache.org/doc/current/zookeeperInternals.html)

[9] Apache ZooKeeper Repository, Official TLA+ Specifications (zookeeper-specifications) [https://github.com/apache/zookeeper/tree/master/zookeeper-specifications](https://github.com/apache/zookeeper/tree/master/zookeeper-specifications)

[10] Leslie Lamport, Fast Paxos, Distributed Computing 19(2), 2006 [https://doi.org/10.1007/s00446-006-0005-x](https://doi.org/10.1007/s00446-006-0005-x)

[11] Yanhua Mao, Flavio P. Junqueira, Keith Marzullo, Mencius: Building Efficient Replicated State Machines for WANs, USENIX OSDI 2008 [https://www.usenix.org/conference/osdi-08/mencius-building-efficient-replicated-state-machines-wans](https://www.usenix.org/conference/osdi-08/mencius-building-efficient-replicated-state-machines-wans)

[12] Iulian Moraru, David G. Andersen, Michael Kaminsky, There Is More Consensus in Egalitarian Parliaments, ACM SOSP 2013 [https://doi.org/10.1145/2517349.2517350](https://doi.org/10.1145/2517349.2517350)

[13] Pierre Sutra, On the correctness of Egalitarian Paxos, Information Processing Letters 156, 2020 [https://doi.org/10.1016/j.ipl.2019.105901](https://doi.org/10.1016/j.ipl.2019.105901)

[14] Sarah Tollman, Seo Jin Park, John Ousterhout, EPaxos Revisited, USENIX NSDI 2021 [https://www.usenix.org/conference/nsdi21/presentation/tollman](https://www.usenix.org/conference/nsdi21/presentation/tollman)

[15] Apache Cassandra Wiki, CEP-15: General Purpose Transactions (Accord) [https://cwiki.apache.org/confluence/display/CASSANDRA/CEP-15:+General+Purpose+Transactions](https://cwiki.apache.org/confluence/display/CASSANDRA/CEP-15:+General+Purpose+Transactions)

[16] Apache Cassandra, Accord Consensus Library (apache/cassandra-accord) [https://github.com/apache/cassandra-accord](https://github.com/apache/cassandra-accord)

[17] CockroachDB Documentation, Multi-Region Capabilities Overview [https://www.cockroachlabs.com/docs/stable/multiregion-overview](https://www.cockroachlabs.com/docs/stable/multiregion-overview)

[18] Tushar Deepak Chandra, Robert Griesemer, Joshua Redstone, Paxos Made Live: An Engineering Perspective, ACM PODC 2007 [https://doi.org/10.1145/1281100.1281103](https://doi.org/10.1145/1281100.1281103)

---

[目录](./README.md) · [下一篇：DIST-06 Raft 的可理解性革命](./06-raft-design.md)
