# DIST-11｜数据分布与弱一致｜一致性谱系与无冲突收敛：从线性一致到因果一致与 CRDT

> 「你们这套存储是强一致还是最终一致？」这句话大概是分布式系统评审会上最昂贵的懒话——问话的人心里想的往往是单对象实时最新（线性一致），答话的数据库工程师心里想的却是多键事务隔离（可串行化），而一旁的前端开发只关心用户刚改完头像别刷新又变回旧的（读己之写）。读完本章，你能把五十多种一致性模型拆进清晰的双轴坐标系，看懂为什么因果一致加收敛（Causal+）是分区高可用下的理论天花板，掌握 CRDT 并半格与序列协同算法的真实代价，在「上共识」「加会话保证」「用 CRDT」与「中心定序混合架构」之间做出不被术语忽悠的选型判断。

## 核心结论

- **「强一致 vs 弱一致」把两套正交坐标系揉成了一锅粥**：单对象并发操作关心实时先后（线性一致 vs 顺序一致），多对象数据库事务关心跨键原子隔离（可串行化 vs 快照隔离）；两者相交才得到严格可串行化（Strict Serializability），缺任何一轴都会在评审与选型里鸡同鸭讲。
- **Causal+ 是网络分区期保持始终可写的数学天花板**：只要系统要求跨洲多活写入或离线编辑在分区期间不阻塞（Sticky Availability），Mahajan 等人已证明因果一致加并发收敛（Causal+）是理论上能达到的最强一致性；哪怕再往前多要半步全局顺序，都会直接撞上 CAP 墙。
- **CRDT 的魔法不在网络，而在并半格代数**：只要副本状态构成有界并半格（Bounded Join-Semilattice），且合并函数 $`\sqcup`$ 满足交换律、结合律与幂等律，网络乱序、丢包重试与重复投递就统统无法破坏收敛性；增量状态型（Delta-CRDT）更把状态型的容错力与操作型的低带宽捏在了一起。
- **序列协同没有银弹，OT 与 CRDT 各有命门**：Google Docs 借中心服务器把 OT 的变换复杂度砍成单轴 TP1，换来零墓碑与极省内存；Yjs（YATA）、Automerge（RGA）与 Fugue 换来去中心化与离线优先，但必须直面墓碑膨胀与并发插入穿插（Interleaving）两大工程难题。
- **CRDT 绝不能替代共识去守卫跨对象强不变量**：按照 Peter Bailis 的不变量汇合（I-Confluence）定理，凡是「账户余额非负」「库存防超卖」「用户名全局唯一」这类跨操作约束，纯无协调合并在数学上必然被并发击穿；架构上必须先画不变量红线，再把可收敛状态交还给 CRDT。

---

## 一、术语沼泽：为什么「强一致 vs 最终一致」是工程沟通里最贵的懒话

1979 年，Leslie Lamport 为了给多核处理器写一份严谨的内存规范，随手抛出了一篇只有两页纸的短文《How to Make a Multiprocessor Computer That Correctly Executes Multiprocess Programs》，首次给出了顺序一致性（Sequential Consistency）的数学定义 [[1]](https://lamport.azurewebsites.net/pubs/multi.pdf)。当时没人想到，这颗石子在接下来四十多年里会激起整片术语汪洋。到 2016 年，Paolo Viotti 与 Marko Vukolić 在 ACM Computing Surveys 上发表那篇著名的综述时，竟然从分布式存储、数据库、硬件内存模型与并发编程四个领域里，硬生生梳理出了超过五十种命名各异的一致性模型 [[5]](https://arxiv.org/abs/1512.00168)。

![从线性一致到富文本 CRDT：一致性模型与无冲突收敛的六代演进](assets/11-consistency-models-crdt/fig-01.svg)

工程师在白板前之所以经常吵得面红耳赤，根源在于大家习惯把五十多种模型粗暴压成「强一致」和「最终一致」两个抽屉，结果把两套完全独立的坐标系混为一谈 [[22]](https://jepsen.io/consistency)：

- **第一套坐标系：单对象并发顺序轴（Distributed Systems / Concurrent Objects）**。研究对象是单个寄存器、单个队列或单个键值对上的并发读写，核心问题是「一个写入完成后，另一个客户端在物理时间轴上何时必须看见它」。代表选手是线性一致、顺序一致、因果一致、会话保证与最终一致。
- **第二套坐标系：多对象事务隔离轴（Database Transactions）**。研究对象是横跨多行、多表、多分片的读写事务，核心问题是「并发事务之间能不能读到未提交脏数据、不可重复读或写偏斜（Write Skew）」。代表选手是读已提交（Read Committed）、快照隔离（Snapshot Isolation）与可串行化（Serializability）。

把这两条轴拆开看，许多困扰分布式初学者多年的「反直觉冷知识」会瞬间变得明明白白。

### 1.1 线性一致 vs 顺序一致：差的那一根真实时钟准星

先看单对象轴最顶端的两座山峰。Lamport 在 1979 年定义的顺序一致性要求两条性质 [[1]](https://lamport.azurewebsites.net/pubs/multi.pdf)：第一，所有进程看到的操作执行结果，等价于所有操作排成某一条全局全序（Total Order）；第二，在这条全局全序里，单个进程自己发出的操作顺序（Program Order）必须原样保留。

听起来已经够严格了？且慢。顺序一致性只关心「每个进程内部不乱序」，却故意不管「两个不同进程之间在真实物理世界里的先后关系」。举一个经典教学例【示意】：假设全局注册表里键 $`x`$ 初始值为 0。上午 10:00:00.000，客户端 A 调用 `write(x, 1)`，在 10:00:00.010 收到成功返回；客户端 A 转头给坐在隔壁工位的客户端 B 打了个电话说「我写好了」。10:00:00.050，客户端 B 发起 `read(x)`。

在顺序一致性宇宙里，如果数据库把客户端 B 的 `read(x)` 排到逻辑全序里 `write(x, 1)` 之前，返回旧值 0，这是完全合法的——因为 B 和 A 是两个不同进程，数据库并不知道他俩在带外打过电话，只要 B 自己之后不再反复横跳，全局依然存在一条合法全序 `read_B(x)->0, write_A(x,1)`。可放在真实生产系统里，B 刚听完电话就查不到 A 已经提交成功的数据，用户马上就会提工单报故障。

于是 1990 年，Maurice Herlihy 与 Jeannette Wing 在 ACM TOPLAS 上提出了更苛刻的线性一致性（Linearizability，又称原子一致性） [[2]](https://cs.brown.edu/~mph/HerlihyW90/p463-herlihy.pdf)。它在顺序一致性的基础上焊死了一条「实时顺序约束（Real-time Ordering）」：只要操作 $`op_1`$ 的响应时间早于操作 $`op_2`$ 的调用时间（即 $`\text{res}(op_1) <_{\text{rt}} \text{inv}(op_2)`$，两者在墙上时钟区间完全不重叠），那么在等效全局全序中，$`op_1`$ 必须排在 $`op_2`$ 之前。换言之，每一个并发操作看起来都像是在「调用发起到收到响应」这段区间内的某一个瞬时原子点（Linearization Point）上瞬间生效，一旦生效，整个宇宙里此后的所有读操作都必须立刻看见它。

Herlihy 与 Wing 还顺手证明了线性一致性一个极其宝贵的工程性质——局部可组合性（Locality / Composability） [[2]](https://cs.brown.edu/~mph/HerlihyW90/p463-herlihy.pdf)：如果对象 $`X`$ 是线性一致的，对象 $`Y`$ 也是线性一致的，那么把 $`X`$ 和 $`Y`$ 拼在一起组成的复合系统天然也是线性一致的。

反过来，顺序一致性不具备可组合性。拿一个两行就能看穿的反例【示意】：假设有两个独立队列 $`Q_1`$ 和 $`Q_2`$，各自都是顺序一致的。进程 P1 先往 $`Q_1`$ 入队 `a`、再往 $`Q_2`$ 入队 `b`；进程 P2 先往 $`Q_2`$ 入队 `b'`、再往 $`Q_1`$ 入队 `a'`。由于 $`Q_1`$ 独立决定全序，它可以排出 `a` 在 `a'` 前面；而 $`Q_2`$ 独立决定全序，完全可以排出 `b'` 在 `b` 前面。单独看 $`Q_1`$ 或 $`Q_2`$ 都满足顺序一致，可合在一起看，进程程序序要求 `a < b` 且 `b' < a'`，再加上队列出队序 `a < a'` 与 `b' < b`，立刻形成无解的循环依赖 $`a < b \text{ 与 } b' < a' \text{ 与 } a < a' \text{ 与 } b' < b`$（当两进程交替从对方队列出队时，会出现全局找不出任何合法全序的死结）。正是因为少了实时顺序这根全局标尺，顺序一致的独立分片拼不出整体顺序一致，而线性一致的分片（例如 Multi-Raft 里的一个个独立 Region，见 [DIST-07](./07-raft-in-industry.md)）却天然能组合成全局单键线性一致。

### 1.2 可串行化 vs 严格可串行化：别拿单键模型去套跨行转账

理清了单对象轴，再看多对象事务轴。数据库教科书里的可串行化（Serializability）说的是：一堆并发执行的多步事务，最终产生的数据库状态必须等价于这些事务按某种串行顺序一个接一个跑完的结果。

注意，单纯的可串行化同样没有实时约束。一个严格满足可串行化的数据库，理论上可以把你今天下午提交的一笔只读事务，排到昨天凌晨的所有写入事务之前执行，让你读到一份完全自洽但陈旧了二十四小时的快照——这在纯可串行化定义里竟然挑不出毛病。反过来，一个满足单对象线性一致的键值存储（比如原生 etcd 或单键 Raft），对单个 Key 的读写无懈可击，但如果你用两次独立请求先给账户 A 扣 100 元、再给账户 B 加 100 元，中间插进来的读请求依然可能看到总金额少了 100 元的半成品状态。

只有把两套坐标系取交集，才会诞生最昂贵也最省心的皇冠明珠——严格可串行化（Strict Serializability，在 Google Spanner 论文里叫 External Consistency） [[5]](https://arxiv.org/abs/1512.00168) [[22]](https://jepsen.io/consistency)：

$$\text{Strict Serializability} = \text{Serializability (多对象原子隔离)} + \text{Linearizability (实时先后约束)}$$

它同时承诺「多键事务绝不撕裂」和「前一个事务返回提交后，后一个事务必见其果」。代价是什么？在 [DIST-02](./02-physical-clocks-hlc.md) 与 [DIST-03](./03-flp-cap-pacelc.md) 里我们已经算过这笔物理开销：跨洲写提交至少要付一轮跨洋共识 RTT（通常 60–200 ms），再加上跨分片事务协调或 TrueTime 提交等待窗口，一旦遭遇网络分区，少数派一侧必须果断拒绝读写以保安全。

### 1.3 一条朋友圈里的四种宇宙

为了把这几层抽象落到肉眼可见的直觉上，我们借用 Lloyd 等人在 COPS 论文里那则脍炙人口的社交网络场景，把它放进同一张时空图里横向比对 [[7]](https://www.cs.princeton.edu/~wlloyd/papers/cops-sosp11.pdf)。

![同一条朋友圈，四种一致性宇宙：线性一致、顺序一致、因果一致与最终一致](assets/11-consistency-models-crdt/fig-02.svg)

故事很简单【示意】：Alice 发了一条动态 `p1`（「找到新工作了」），Bob 刷到 `p1` 后顺手回了一条评论 `r1`（「恭喜」）。此时站在第三方的 Carol 打开动态流，在四种一致性模型下，她会看到截然不同的世界：

1. **线性一致宇宙**：只要 `r1` 写完返回，哪怕 1 毫秒后 Carol 在地球另一端发起读取，也必须同时看到 `[p1, r1]`。任何过时的前缀都不被允许，代价是 Carol 的读请求或者 Bob 的写请求必须跨洲同步协调。
2. **顺序一致宇宙**：Carol 刷新时可以暂时看到空列表，或者只看到 `[p1]`（因为系统允许把她的读排在全局序列略靠前的位置），甚至所有副本都达成同一条全球播放顺序；但她绝不可能先看到 `r1` 却看不到 `p1`，因为全局序列里 `p1` 排在 `r1` 之前。
3. **因果一致宇宙**：由于 Bob 是读到 `p1` 之后才写出 `r1`，两条数据之间存在明确的因果偏序 $`p_1 \to r_1`$（见 [DIST-01](./01-time-and-order.md) 的 happens-before 关系）。因果副本可以不管远方另一位路人 Dave 发的无关帖子和 `p1` 谁先谁后，但必须死守一条底线：在 `p1` 尚未同步到本地之前，绝不把携带依赖 `dep={p1}` 的 `r1` 展示给 Carol。
4. **纯最终一致宇宙**：副本之间异步乱序复制，恰好 `p1` 走的那条跨洋链路丢了个包触发重传，而 `r1` 搭上了顺风车抢先落地。Carol 刷新页面，只看见 Bob 孤零零的一句「恭喜」，满头雾水「你恭喜啥呢」，过几秒再刷新，原帖 `p1` 才姗姗来迟。

这个小例子精准戳破了「最终一致只要等几秒就好了」的幻觉：纯最终一致（Eventual Consistency）在形式化定义里其实薄如蝉翼——它只承诺「如果未来不再有新写入，最终所有副本会收敛到同一状态」，却对「收敛之前用户能看到多离谱的因果倒置」以及「写入源源不断到来时是否永远不收敛」只字不提。

---

## 二、在 CAP 墙内挖到天花板：会话保证与因果一致（Causal+）

回到真实工程现场。当你运营一个覆盖美东、欧洲与亚太的全球应用，或者一款允许用户在飞机上离线编辑的客户端软件时，跨洋线性一致的 150 ms 写入延迟和断网即不可写（CP）往往会让产品体验直接崩盘。可如果一头扎进纯最终一致，用户马上就会撞上「刚发的评论刷不出来」「刷新一下消息反而变少了」「先见回复后见原帖」三大灵异事件。

有没有一条中间道路，既不要求跨洲共识、允许分区期间继续本地读写，又能把用户肉眼可见的诡异倒退全挡在门外？二十年的探索最终沉淀出两层阶梯：以客户端会话为锚点的四大保证，以及以因果偏序为锚点的 Causal+ 一致性。

### 2.1 Bayou 四大会话保证：用最低成本止住 80% 的感知延迟毛刺

1994 年，施乐帕克研究中心（Xerox PARC）的 Douglas Terry 等人在构建弱一致移动数据库 Bayou 时，敏锐地发现普通用户在乎的往往不是「全人类同一毫秒看到同一版本」，而是「我自己的单次会话别精神分裂」 [[3]](https://dl.acm.org/doi/10.1109/PDIS.1994.331722)。他们在 PDIS 1994 论文里总结了四条至今仍是后端面试与架构设计必修课的会话保证（Session Guarantees）：

- **读己之写（Read-Your-Writes, RYW）**：用户在同一会话中完成一次写入后，随后的读操作必须至少看到自己刚才的写入（或更新的版本）。经典反例是用户刚改完个人简介点保存，负载均衡把下一个刷新请求甩到还没同步完的只读从库，页面啪地弹回旧简介，用户以为保存失败又连点五次提交。
- **单调读（Monotonic Reads, MR）**：如果用户已经读到了某个对象的版本 $`v_2`$，之后在同一会话里绝不能再读到比 $`v_2`$ 更旧的 $`v_1`$。否则刷新评论区时数字在 `12 -> 15 -> 11` 之间反复横跳，用户会怀疑自己穿越了。
- **单调写（Monotonic Writes, MW）**：同一用户先后发起的两笔写操作 $`w_1`$ 与 $`w_2`$，在每一个副本上都必须按先 $`w_1`$ 后 $`w_2`$ 的顺序生效。想象一下你在代码库里先删掉一个旧函数再写同名新函数，如果异步复制让副本 B 先执行新写再执行删除，新函数就凭空人间蒸发了。
- **写后读因果 / 写随读行（Writes-Follow-Reads, WFR）**：如果用户先读到了某条数据 $`x`$，再基于它写出 $`y`$，那么在所有副本上 $`x`$ 都必须先于 $`y`$ 生效。这正是防止 Carol「先见恭喜后见发帖」的直接保护机制。

妙就妙在，这四条会话保证全部不需要全局共识。工程落地通常只需要两件轻武器：要么在客户端会话 Cookie / Token 里塞进一个「已见高水位版本号（Read/Write Set Version）」，每次发往任意只读副本时，若该副本的复制位点落后于客户端携带的水位，副本就稍等几十毫秒追平或自动转发回主库；要么直接按用户 ID 做会话粘滞路由（Sticky Session），把同一用户的短期读写固定落到同一个健康副本上。花小钱办大事，正是 Bayou 留给工业界最实用的遗产。

### 2.2 因果一致与那个封顶定理：为什么 Causal+ 是可用性的理论极限

把 Bayou 的四条会话保证从单会话推广到跨用户的完整依赖传递，就跨进了因果一致性（Causal Consistency）的大门。1995 年，Mustaque Ahamad 等人在 *Distributed Computing* 上正式将其定义为维护 Lamport 偏序关系 $`\to`$ 的共享内存模型 [[4]](https://link.springer.com/article/10.1007/BF01784241)：只要操作 $`a`$ 因果先于 $`b`$（同线程程序序、读到某次写的结果、或两者经传递闭包相连），全球所有副本都必须先应用 $`a`$ 再应用 $`b`$；至于彼此不存在因果链的并发写操作（$`a \parallel b`$），不同副本可以按不同顺序看到它们。

可光有「因果可见序」还差临门一脚：假如两个副本同时修改同一个 Key（$`w_1: x \leftarrow \text{"cat"}`$ 与 $`w_2: x \leftarrow \text{"dog"}`$），它们彼此并发、互不因果依赖。如果副本 A 最终定格在 `"cat"` 而副本 B 永远定格在 `"dog"`，哪怕两人都守住了因果序，系统依然永久分裂了。

于是 2011 年几乎在同一时间，普林斯顿团队的 COPS 论文与德州大学奥斯汀分校的 Prince Mahajan、Lorenzo Alvisi、Mike Dahlin 各自将因果一致与并发收敛合二为一，提出了 Causal+（因果一致 + 冲突收敛，Causal Consistency with Convergent Conflict Handling） [[7]](https://www.cs.princeton.edu/~wlloyd/papers/cops-sosp11.pdf) [[9]](https://www.cs.utexas.edu/users/lorenzo/papers/cac-tr.pdf)。

Mahajan 等人在那篇技术报告《Consistency, Availability, and Convergence》里证明了一道堪称「后 CAP 时代地标」的不可能定理 [[9]](https://www.cs.utexas.edu/users/lorenzo/papers/cac-tr.pdf)：如果一个分布式存储系统要在网络分区时保持粘滞高可用（Sticky Availability / Always-On）——也就是说，任何非崩溃节点只要还连着本地客户端，就必须能在不等待跨分区通信的前提下完成本地读写——那么 Real-Time Causal（近似 Causal+）就是数学上能够实现的最强一致性。任何比它更强的模型（比如要求全球所有副本对并发写达成统一顺序的顺序一致性，更不用说线性一致），在遭遇网络分区时都必然存在某些场景迫使节点阻塞或报错。

这个结论对架构师的震撼力极强：它把过去模糊的「弱一致大杂烩」划出了一条硬邦邦的黄金分割线——共识之上最高是严格可串行化，无共识高可用之下最高就是 Causal+。你不必再幻想「有没有一种不用跨洲协调、分区不断写、还能全局强顺序的魔法协议」，数学已经把门焊死了。

### 2.3 从理论走入机房的 16 年：COPS 的显式依赖 vs GentleRain 的物理时钟

既然 1995 年 Ahamad 就把因果一致定义得明明白白，为什么直到 2011 年之后才开始在广域网分布式存储里大规模落地？答案就两个字：元数据爆炸。

早期教科书实现因果一致靠的是全量向量时钟（Vector Clock，见 [DIST-01](./01-time-and-order.md)）或把历史读过的全部 Key 版本统统塞进依赖列表。在一个拥有十亿个 Key、跨五大洲部署的 KV 存储里，一次读操作可能扫过几百个 Key，如果每次写都要背着几百条依赖元数据跨洋同步，带宽和存储立马原地爆炸。

为了驯服这头元数据猛兽，学术界与工业界接连走出了两条精彩路线：

1. **显式最近依赖压缩（COPS, SOSP 2011）** [[7]](https://www.cs.princeton.edu/~wlloyd/papers/cops-sosp11.pdf)：Wyatt Lloyd 等人观察到因果关系具备传递性——如果 $`A \to B`$ 且 $`B \to C`$，那么只要副本确认 $`B`$ 已经按因果序安全落盘，就隐含 $`A`$ 也早已就位，根本不必在 $`C`$ 的包裹里重复写上 $`A`$。因此 COPS 客户端只记录「最近依赖集（Nearest Dependencies）」，每次写入跨机房异步复制时，目标机房只需对其最近依赖做一次本地 `dep_check` 栅栏校验，确认依赖全部落齐后立刻暴露新值；它的增强版 COPS-GT 甚至支持两轮无阻塞只读事务（Non-blocking Get Transactions），让客户端一次性读到跨多个 Key 的因果一致快照（比如同时读完相册权限表和相册照片列表，绝不出现「先删权限再传私密照，结果被旧权限的人偷看」的经典事故）。
2. **用物理时钟压成 $`O(1)`$ 元数据（GentleRain, SoCC 2014）** [[8]](https://dl.acm.org/doi/10.1145/2670979.2670983)：Jiaqing Du 等人觉得连 `dep_check` 的 RPC 来回都嫌啰嗦，于是换了个思路——直接给每次写入盖上一个单调递增的物理时间戳（类似 [DIST-02](./02-physical-clocks-hlc.md) 的逻辑），各数据中心后台周期性交换彼此已收到全部远端副本更新的最小时间戳，算出一个全局稳定时间（Global Stable Time, GST）。读取任何数据时，只需返回时间戳 $`\le \text{GST}`$ 的最新版本，所有先于该时间的因果依赖必然已经跨越海洋抵达本地，无需逐条查依赖表，每条写入的额外元数据硬生生压成了 $`O(1)`$ 的单个 64 位整数。

当然，天下没有免费的午餐。GentleRain 的命门也很清楚：GST 取决于全集群里最慢或时钟最落后的那个数据中心（木桶效应）。一旦某个海外机房发生严重时钟漂移或跨洋链路拥塞，整个全球系统的 GST 都会被拽着走不动，新写入的可见延迟随之拉长；而 COPS 的显式依赖虽然元数据稍重，却只让真正有因果链的数据互相等待，无关数据可以飞速可见。

---

## 三、把冲突消解写进代数：CRDT 的并半格魔法与三种同步范式

Causal+ 解决了「有因果先后的数据别乱序」，但还剩下一半最棘手的硬骨头：彼此并发的修改（$`a \parallel b`$）最终该怎么自动收敛成同一个结果？

早期无主存储（例如 2007 年的 Amazon Dynamo，我们在 DIST-10 里详细剖析过它的反熵与版本向量机制）采取的策略非常直白：要么偷懒用最后写入胜出（Last-Write-Wins, LWW），拿物理时间戳直接覆盖，结果在 NTP 漂移几百毫秒的机房里动不动就静默吞掉用户刚提交的更新；要么把所有冲突版本打包成「兄弟节点（Siblings）」原样甩给业务代码自己写合并逻辑——著名的 Dynamo 购物车案例里，客户端自己做集合并集，结果用户明明刚把一本买重了的书从购物车删掉，下一次合并却因为某台离线副本还留着旧版本，那本书像僵尸一样又复活在购物车里。

有没有办法让数据结构自己天生就「吵不起来」，不管消息怎么乱序、怎么丢包、怎么重复投递、怎么先删后增，只要收到相同的更新集合，所有副本都能在零协调的前提下秒级收敛到完全一致且语义合理的状态？

2011 年，法国国家信息与自动化研究所（INRIA）的 Marc Shapiro、Nuno Preguiça、Carlos Baquero 与 Marek Zawirski 给出了一份优雅得近乎艺术品的回答——无冲突复制数据类型（Conflict-Free Replicated Data Types, CRDT） [[10]](https://inria.hal.science/inria-00609399/document) [[11]](https://inria.hal.science/inria-00555588/document)。他们同时正式确立了 强最终一致性（Strong Eventual Consistency, SEC） 的概念：如果两个副本收到了相同的更新集合（顺序任意），它们就立即处于完全等价的状态，不需要任何后台协商或回滚重试。

### 3.1 并半格（Join-Semilattice）：三条代数公理封杀网络的一切恶意

Shapiro 团队的洞见极其深刻：工程师在网络层花大价钱去修补乱序、重复与丢包，不如直接从抽象代数里挑一种对乱序和重复天生免疫的运算结构。这种结构就是有界并半格（Bounded Join-Semilattice） $`(S, \sqsubseteq, \sqcup, \bot)`$ [[10]](https://inria.hal.science/inria-00609399/document)。

别被「并半格」三个字吓住，其实你小学一年级就用过它——比如正整数集合配上取最大值运算 `max(a, b)`，或者集合配上并集运算 $`A \cup B`$。任何合法的并半格只需满足四条极其朴素的性质：

$$\begin{aligned}
\text{交换律（Commutativity）：} & \quad x \sqcup y = y \sqcup x \\
\text{结合律（Associativity）：} & \quad (x \sqcup y) \sqcup z = x \sqcup (y \sqcup z) \\
\text{幂等律（Idempotence）：} & \quad x \sqcup x = x \\
\text{单调性（Monotonicity）：} & \quad \forall \text{ 本地更新 } u,\; s \sqsubseteq u(s)
\end{aligned}$$

把这四条数学公理翻译成分布式系统里的网络原语，简直就是对残酷真实网络的一次降维打击：

- **交换律**抹平了网络乱序：不管副本 B 的包先到还是副本 C 的包先到，合并结果一模一样；
- **结合律**抹平了任意拓扑归并：A 先和 B 合再和 C 合，还是 B 先和 C 合再和 A 合，甚至分批通过 Gossip 多跳传播，结果丝毫不差；
- **幂等律**抹平了重复投递：网络超时重传发了五遍同一个状态包，接收端照单全收再合并五遍，状态纹丝不动，从此彻底告别去重缓存与恰好一次（Exactly-Once）投递执念；
- **单调性**保证了状态在偏序格上永远只往最小上界（Least Upper Bound, LUB）爬坡，绝不出现合并后反而把旧状态翻出来的回退悲剧。

![并半格的数学魔法：为什么 CvRDT 靠合并、CmRDT 靠因果广播、Delta-CRDT 取中间路](assets/11-consistency-models-crdt/fig-03.svg)

围绕这四条公理，CRDT 演化出了三种截然不同的同步范式：

1. **状态型 CRDT（CvRDT / Convergent RDT）** [[10]](https://inria.hal.science/inria-00609399/document)：副本之间直接发送完整状态，接收端用最小上界函数 `merge(local, remote) = local ⊔ remote` 合并。它的最大优点是对底层网络几乎零要求——哪怕信道丢包、乱序、翻倍重发，只要偶尔能连通把状态捎过去就稳稳收敛。致命缺点则是带宽开销随整个对象体积线性增长 $`O(|S|)`$：哪怕你只给一个包含十万个元素的集合里加了一个词，每次同步也得把十万个元素打包发出去。
2. **操作型 CRDT（CmRDT / Commutative RDT）** [[10]](https://inria.hal.science/inria-00609399/document)：副本之间不发全量状态，只把本地产生的轻量级增量操作拆成 `prepare`（在源副本执行）和 `effect`（广播给所有副本执行）两阶段，只要求并发操作彼此可交换。它的网络包体极小，但把复杂性狠狠甩给了传输层——因为像 `inc(+1)` 这样的操作并不满足幂等律（收两遍就会加 2），CmRDT 必须强依赖底层提供可靠因果广播（Reliable Causal Broadcast），保证不丢包、不重复、且因果序不乱。
3. **增量状态型 CRDT（Delta-CRDT / δ-CRDT）** [[12]](https://arxiv.org/abs/1603.01529)：难道一定要在「全量发包吃爆网卡」和「重型可靠广播层」之间二选一吗？2016–2018 年，Paulo Sérgio Almeida、Ali Shoker 与 Carlos Baquero 在 JPDC 上给出了鱼与熊掌兼得的第三条路。他们把状态变更拆成极小的增量变更子（Delta-Mutator） $`\delta`$，而这个 $`\delta`$ 本身就是同一个并半格里的合法状态元素，满足 $`s' = s \sqcup \delta`$。于是节点之间只需发送体积极小的 $`\delta`$（或者把几条 $`\delta`$ 在发送缓冲区里提前合并成一个增量组 $`\delta_1 \sqcup \delta_2`$），接收端依然用完全相同的幂等、可交换、可结合函数 `s ⊔ δ` 合并。哪怕网络丢包重发或乱序到达，照样丝毫不怕——这几乎成了现代工业界构建状态同步 CRDT 的标准形态。

### 3.2 四种经典 CRDT 解剖：为什么计数器、寄存器和集合都要重新发明一遍

明白了并半格原理，我们亲手拆开四种最常用的基础 CRDT，看看工程师是如何把「非幂等、非单调」的日常操作（比如加一、减一、删除）改造成单调并半格的 [[11]](https://inria.hal.science/inria-00555588/document)。

#### （1）G-Counter 与 PN-Counter：为什么不能直接发 +1

如果三个副本各存一个标量整数 `x = 5`，副本 A 和 B 都收到一次点赞加 1 变成 6，合并时如果取 `max(6, 6) = 6`，一次点赞就凭空消失了；如果取 `6 + 6 = 12`，那就彻底破坏了幂等律（重复同步一次就变成 24）。

G-Counter（Grow-Only Counter） 的解法巧妙到令人拍案：把单个标量拆成长度等于副本数 $`N`$ 的向量 $`P = [p_0, p_1, \dots, p_{N-1}]`$。每个副本 $`i`$ 只允许修改自己的那一格 $`P[i] \leftarrow P[i] + 1`$；读取全局总值时求和 $`\text{value}(P) = \sum_{k=0}^{N-1} P[k]`$；两副本合并时逐格取最大值 $`(P_A \sqcup P_B)[k] = \max(P_A[k], P_B[k])`$。

由于每个槽位各自单调递增，`max` 运算天然满足交换、结合与幂等，全局和绝不会少算也不会多算。那如果要支持减一（Decrement）怎么办？减法破坏单调性，直接减回去就不再是半格了。PN-Counter（Positive-Negative Counter） 的破局招数几乎像会计复式记账——维护两个各自单调递增的 G-Counter 向量 $`(P, N)`$，加一记在 $`P[i]`$ 上，减一记在 $`N[i]`$ 上，查询时返回 $`\sum P[k] - \sum N[k]`$，合并时对 $`P`$ 和 $`N`$ 各自逐格取 `max`。把「不可逆的减法」翻译成「另一个单调增长桶里的加法」，这是 CRDT 设计里反复出现的核心手法。

#### （2）LWW-Element-Set 与 OR-Set：为什么购物车里的商品总复活，又该如何终结

集合（Set）比计数器麻烦得多，因为同一个元素可以被反复加入、删除、再重新加入。最偷懒的做法是 LWW-Element-Set：维护一个添加集 `A` 和一个删除集 `R`，每次加入或删除都贴上物理时间戳，如果元素 $`e`$ 在 `A` 里的最大时间戳大于在 `R` 里的最大时间戳，就判定它存活。可一旦两台机器时钟差了 200 ms，用户后执行的删除可能被早于它的添加盖掉，或者并发添加与删除的结果完全取决于谁的服务器时钟跑得快，毫无因果可言。

为了彻底摆脱物理时钟赌博，Shapiro 等人设计了 OR-Set（Observed-Remove Set，观察-移除集合） [[11]](https://inria.hal.science/inria-00555588/document)。它的核心铁律只有一句话：删除操作只能杀死「发起删除那一刻，本地亲眼见过的那些添加实例」，绝不能跨时空误杀尚未观测到的并发添加。

具体怎么做到？很简单：

- 每次执行 `add(e)` 时，本地节点为这次添加铸造一枚全局唯一标签 `tag = (replica_id, monotonic_seq)`（例如 `A:1`），将 `(e, A:1)` 塞进添加集合 `adds`；
- 每次执行 `remove(e)` 时，本地节点只收集自己当前在 `adds` 里已经观测到的所有与 `e` 关联的标签集合 $`T_{\text{obs}}`$，把它们塞进墓碑集合 `tomb`；
- 查询元素 `e` 是否还在集合中，只需判断它是否还剩至少一枚未被埋进墓碑的活标签：$`\text{tags}(e) \setminus \text{tomb} \neq \emptyset`$；
- 两个副本合并时，只需对 `adds` 取并集、对 `tomb` 取并集——集合并集天生满足交换、结合、幂等三定律。

![Add-Wins OR-Set 乱序与重放收敛：为什么 LWW 丢数据而带标签的集合永不打架](assets/11-consistency-models-crdt/fig-04.svg)

图 4 展示的正是这种 Add-Wins（添加胜出） 语义：副本 A 添加了 `milk(A:1)` 后又删掉了它（产生墓碑 `{A:1}`），与此同时处于网络分区另一侧的副本 B 并发添加了 `milk(B:1)`。无论消息在网络里被洗成什么离谱顺序，哪怕 `-milk{A:1}` 跑在 `+milk(A:1)` 之前先到达，最终 `A:1` 精准归西而并发的 `B:1` 毫发无损，全集群 100% 锁定 `milk` 存活，完美告别「靠 NTP 猜拳定生死」的荒诞局面。如果某些业务场景（例如黑名单封禁）希望并发增删时删除占上风，只需对称构造 Remove-Wins 变体即可。

不过细心的读者可能已经嗅到了一丝隐患：如果一个集合里的元素被反复增删一百万次，`tomb` 墓碑集合岂不是会像滚雪球一样永无止境地长大？没错，Riak 团队后来发明的 ORSWOT（Observed-Remove Set Without Tombstones） 正是冲着这颗炸弹去的——他们发现没必要逐条保存死掉的标签，只要维护一份精简的因果上下文（Causal Context / Dotted Version Vector），凡是时间戳已被上下文覆盖却不在活元素集合里的标签，天然就代表它已经被删掉了，从而把墓碑空间压到了接近零 [[21]](https://dl.acm.org/doi/10.1145/2596631.2596633)。这个精妙的工程瘦身术，我们在第六章展开细讲。

---

## 四、协同编辑的百年战场：OT 中心变换 vs 序列 CRDT（RGA、YATA 与 Fugue）

计数器与无序集合只是热身赛。真正把一致性与并发收敛推向地狱难度的，是有序序列的实时协同编辑——比如十个人同时打开一篇在线文档、一块代码编辑器或一张设计画布，在同一个段落里疯狂插入、删除、换行与粘贴。

为什么序列比集合难上一个数量级？因为字符串里每个字符的位置都是相对下标。假设文档初始内容是 `"ABC"`（下标 0, 1, 2）：

- 用户 A 在下标 1 插入 `'X'`，本地看到 `"AXBC"`；
- 与此同时，用户 B 删掉了下标 0 的 `'A'`，本地看到 `"BC"`。

如果直接把彼此的操作原封不动地发给对方执行，惨案立刻发生：用户 A 收到 `del(0)` 后把 `'A'` 删掉得到 `"XBC"`；而用户 B 收到 `ins('X', 1)` 后，在自己的 `"BC"` 下标 1 处插进 `'X'`，得到 `"BXC"`——文档当场劈叉。为了驯服这个相对下标诅咒，过去三十五年里协同编辑领域分化出了两大针锋相对的门派：操作变换（OT）与序列 CRDT。

![协同编辑双雄对决：Google Docs 的 OT 中心变换 vs Yjs/Fugue 的去中心化序列 CRDT](assets/11-consistency-models-crdt/fig-05.svg)

### 4.1 Google Docs 的 OT 路线：用一台中心服务器绕开数学泥潭

操作变换（Operational Transformation, OT） 早在 1989 年就由 Ellis 与 Gibbs 提出，思路很直观：既然远端操作是基于旧文档版本生成的下标，那我在本地应用它之前，先根据我本地已经抢先执行的并发操作，对它的下标做一次坐标变换（Transform）。在刚才的例子里，当用户 B 收到用户 A 的 `ins('X', 1)` 时，发现自己已经删掉了它左边下标 0 的字符，于是变换函数 $`T(\text{ins}(\text{'X'}, 1), \text{del}(0))`$ 把插入下标自动减 1，变成 `ins('X', 0)`，最终双方齐刷刷收敛到 `"XBC"`。

听上去很简单？其实这里藏着协同算法史上最著名的暗坑——TP1 与 TP2 性质。如果只有两方并发，变换函数只需满足 TP1（收敛性质）：先执行 $`o_1`$ 再执行变换后的 $`o_2'`$，等价于先执行 $`o_2`$ 再执行变换后的 $`o_1'`$。可一旦变成三方及以上的去中心化 P2P 协作，变换函数还必须满足极其苛刻的 TP2（路径无关性质）：当操作 $`o_3`$ 依次穿过两条不同的并发变换路径时，变换后的操作结果必须完全等价。在长达近二十年的时间里，学术界发表的诸多去中心化 OT 变换算法几乎每隔几年就被形式化验证工具（如模型检测器）抓出反例推翻，维护一套支持富文本、表格、缩进、剪切粘贴的 P2P OT 变换矩阵，复杂度会迅速膨胀成组合爆炸。

1995 年，施乐帕克研究中心的 David Nichols 等人在 Jupiter 协作系统论文里甩出了一记化繁为简的工程杀招 [[13]](https://dl.acm.org/doi/10.1145/215585.215706)：放弃纯 P2P，在所有客户端中间立起一台权威中心服务器。每个客户端只和服务器这一对一地做双边变换，所有操作都经由服务器排成唯一一条线性历史主轴。这一招直接把噩梦般的 TP2 需求连根拔除，整个系统只需保证简单的 TP1 即可 100% 收敛。

后来 Google Wave 与 Google Docs 继承并发扬了 Jupiter 范式。它的工程回报极其丰厚：文档本身就是干干净净的纯文本/树结构，零墓碑、零每字符唯一 ID 膨胀，哪怕一篇十万字的巨型文档反复修改一整年，内存占用依然轻盈如燕。而它的硬伤同样一目了然：极度依赖中心服务器定序，一旦客户端长时间离线（比如在无网航班上改了一整天代码或文档）或者多端分叉合并，重新联网后要把积攒的几千条本地操作逐一跨过服务端几万条历史变更做坐标变换，不仅算力惊人，冲突语义也很容易变得面目全非。

### 4.2 序列 CRDT 路线：给每个字符颁发终身身份证，再堵住「穿插乱码」暗礁

序列 CRDT 选择了与 OT 截然相反的哲学：既然相对数组下标会漂移，那就彻底废掉数组下标，给文档里诞生的每一个字符颁发一枚全球唯一且终身不变的逻辑坐标。

早期探路者（如 WOOT、Logoot、LSEQ）尝试用「实数稠密序 / 分数索引（Fractional Indexing）」给字符编号：`'A'` 编号 0.1，`'B'` 编号 0.2，往中间插一个 `'X'` 就编 0.15。但这种做法有一个隐藏的长期麻烦——如果在两个相邻字符之间反复在最左侧插入，编号串长度会不断拉长，更麻烦的是它埋下了协同编辑里最隐蔽的体验杀手：交错穿插异常（Interleaving Anomaly）。

2019 年，Martin Kleppmann、Victor Gomes、Dominic Mulligan 与 Alastair Beresford 在 PaPoC 论文里正式揭开了这个潜伏多年的幽灵 [[16]](https://dl.acm.org/doi/10.1145/3301419.3323972)。想象一个极为常见的场景【示意】：文档末尾为空，Alice 和 Bob 在同一瞬间各自打下一句完整的话——Alice 敲下 `"Hello "`，Bob 敲下 `"World "`。由于两人各自输入时处于并发状态，在很多早期序列 CRDT（包括 Logoot、LSEQ 甚至未优化的链表算法）中，每个字符独立生成排序键，合并后两人看到的既可能是 `"Hello World "`，也完全可能惨不忍睹地穿插成 `"HWeolrllod  "`。明明双方收敛到了完全相同的乱码（数学上严格满足 SEC），用户却只想砸键盘。

为了让并发长句像正常人类思维一样整段相邻、绝不打散穿插，现代工业级序列 CRDT 走出了三代代表性演进：

- **RGA（Replicated Growable Array）**：放弃抽象分数编码，改为维护一棵隐式因果树 / 链表。每个新插入的字符记录它的「前驱字符 ID（Origin Left）」以及自己的 Lamport 时间戳 `(counter, replicaID)`。并发插在同一前驱之后的字符，按时间戳从大到小降序排在前面，这样同一个作者连续往前敲出的整个词组因为时间戳递增且逐字挂在前一字之后，天然紧挨在一起形成连续子树。Automerge 的底层文本引擎正是建立在 RGA 的深度工程化变种之上 [[19]](https://github.com/automerge/automerge)。
- **YATA（Yet Another Transformation Approach, GROUP 2016）** [[14]](https://dl.acm.org/doi/10.1145/2957276.2957310)：Petru Nicolaescu 与 Kevin Jahns（即 Yjs 作者）提出的算法，让每个插入块同时记住左锚点（Origin Left）和右锚点（Origin Right），规定任意两条并发插入区间绝不允许在拓扑关系上交叉，用确定性规则在冲突区内排定次序。相比 RGA，YATA 在前向连续打字与大部分混合编辑场景下大幅缓解了穿插，同时极易做连续字符块压缩（Run-length Encoding），成就了前端生态性能标杆 Yjs [[20]](https://github.com/yjs/yjs)。
- **Fugue（PaPoC / arXiv 2023）** [[15]](https://arxiv.org/abs/2305.00583)：即便强大如 RGA 和 YATA，在「逆向逐字插入」（例如不断把光标移回句首往前敲字，或结合删除与并发编辑的极端拓扑）里依然存在构造出的穿插反例。2023 年，Matthew Weidner、Joseph Gentle 与 Martin Kleppmann 提出了 Fugue 算法，将文档显式建模为一棵节点带「左子树与右子树」的有根树——并发插在节点 $`L`$ 与其右邻居 $`R`$ 之间时，若 $`R`$ 并非 $`L`$ 的后代则挂为 $`L`$ 的右子节点，否则挂为 $`R`$ 的左子节点，并在数学上严格证明了最大不穿插性（Maximal Non-Interleaving）：无论是正向打字还是逆向插字，并发段落都绝不会发生字符级乱码穿插，而实现复杂度与内存开销与 YATA 几乎持平。

---

## 五、CRDT 的真实代价与能力边界：墓碑膨胀与跨对象强不变量

聊到这里，CRDT 听起来几乎像分布式系统的万能灵药：不用选主、不怕断网、不怕乱序、不怕重发、并发自动收敛。如果文章停在这里，就成了典型的技术布道软文。真实生产环境里，凡是把 CRDT 当银弹无脑乱用的团队，几乎都踩过两颗血淋淋的大雷。

### 5.1 第一颗雷：墓碑与元数据膨胀（Tombstone & Metadata Bloat）

为了保证「删除不会误杀未见的并发新增」以及「字符插入依然能找到已经被删掉的前驱锚点」，朴素 CRDT 在删除数据时根本不能真的把数据从内存里 `free` 掉，只能给它立一块墓碑（Tombstone）留在原地占位。

这会带来极其残酷的空间放大。设想一个教学估算场景【示意】：一篇最终只剩 50 KB 的精修长文，在三个月协作过程里前后经历过 100 万次敲击与删改。如果按最朴素的逐字符序列 CRDT 存储，每个字符对象需要保存字符本身、`(clientID, seq)`、左右锚点 ID 以及删除标记，大约占用 40–64 字节。哪怕 95% 的字符早已被删掉，这 100 万个历史节点和墓碑依然死死赖在内存和序列化文件里，硬生生撑出 40–64 MB 的庞然大物——元数据比有效正文大出将近一千倍。用户每次打开文档，浏览器光下载和反序列化历史墓碑就要卡顿几秒钟。

工业界为了给墓碑瘦身，使出了三板斧：

1. **连续区间压缩（Run-Length Encoding / 列式编码）**：人类打字绝大部分是连续键入和整段删除。Yjs 把同一客户端连续敲出的几十字合并成单个带长度的 `Item` 块，并把删除区间压成紧凑的 `DeleteSet` 区间表 [[20]](https://github.com/yjs/yjs)；Automerge 2.0 改用 Rust 重写并引入列式存储（Columnar Encoding），把操作码、Actor ID、计数器、字符流分别按列做差分与压缩，将真实编辑轨迹的体积压缩到了与纯文本接近的量级 [[19]](https://github.com/automerge/automerge)。
2. **因果稳定性垃圾回收（Causal Stability GC）**：在副本集合已知且封闭的服务器端集群（如 Redis Enterprise Active-Active [[17]](https://redis.io/docs/latest/operate/rs/databases/active-active/)），每个数据中心定期广播自己的版本向量。一旦某个墓碑的时间戳被全体数据中心的版本向量所超越（意味着全宇宙里再也不会冒出依赖该旧标签的在途消息），系统就可以安全地把这块墓碑彻底物理清除。
3. **中心快照截断（Centralized Checkpointing）**：在开放式多端应用（用户随时可能拿出一台断网半年的旧平板连上来）里，永远凑不齐「全宇宙在线确认」，因此纯去中心化 GC 根本无法安全执行。Figma 和 Apple Notes 的现实解法是借助中心云端定期落盘最新状态快照，把远古历史折叠掉；若真有一台失联半年的旧设备上线，直接拉取最新基准快照重新变基或按冲突副本提示处理。

### 5.2 第二颗雷：跨对象强不变量的数学禁区（I-Confluence 定理）

比内存膨胀更致命的，是用错场景导致的业务资损。很多刚学完 `PN-Counter` 的工程师会灵光一闪：「既然 `PN-Counter` 支持多机房无锁并发增减还能自动收敛，那我拿它来做全球多活的账户余额或者电商秒杀库存，岂不是吞吐翻十倍、延迟降到 1 毫秒？」

千万住手。假设某账户余额目前为 100 元【示意】，上海机房和法兰克福机房在网络抖动或跨洋同步延迟窗口内，同时收到两笔各扣 80 元的提现请求：

- 上海机房查本地副本：$`100 \ge 80`$，余额充足，放行扣款 80，记录 $`N_{\text{SH}} \leftarrow 80`$；
- 法兰克福机房查本地副本：$`100 \ge 80`$，余额充足，放行扣款 80，记录 $`N_{\text{FRA}} \leftarrow 80`$；
- 几百毫秒后两地 `PN-Counter` 优雅地完成了并半格合并，双方毫秒级无冲突收敛到完全一致的最终状态——账户余额 -60 元。

问题并不出在 CRDT 写得不够好，而是出在业务不变量本身不允许无协调并行。2014–2015 年，Peter Bailis、Alan Fekete、Ali Ghodsi、Joseph Hellerstein 与 Ion Stoica 在 VLDB 上发表了极具里程碑意义的论文《Coordination Avoidance in Database Systems》，提出了 不变量汇合（Invariant Confluence, 简称 I-Confluence） 判定准则 [[6]](https://arxiv.org/abs/1402.2237)：

> 一组并发事务或操作能够在不进行全局同步协调（无需锁、无需共识）的前提下安全并行，当且仅当它们对应的业务不变量 $`I`$ 满足 I-Confluence——即任意两个各自合法的状态 $`s_1, s_2`$（满足 $`I(s_1) = \text{true}`$ 且 $`I(s_2) = \text{true}`$），经合并运算 $`s_1 \sqcup s_2`$ 之后必然仍然满足 $`I(s_1 \sqcup s_2) = \text{true}`$。

拿这把尺子往常见业务上一量，真相立刻水落石出：

- **满足 I-Confluence（放心用 CRDT / 弱协调）**：外键只增引用（新订单引用已存在商品）、内容不可变追加、文章点赞计数、购物车商品增删、标签集合合并、实时光标位置同步。两个合法状态合并完依然合法。
- **不满足 I-Confluence（必须上共识或分布式锁）**：账户余额 $`\ge 0`$、商品库存防超卖、全局唯一用户名注册、分布式选主唯一 Leader。两个各自合法的「余额 20 元」状态合并完就变成了非法的「-60 元」；两个各自合法的「注册用户名 `alice`」状态合并完就变成了非法的重名冲突。

哪怕工程上采用「有界计数器（Bounded Counter / Escrow Reservation）」——提前把 100 件库存切分成上海 50 件、法兰克福 50 件各自本地扣减——也只是把跨洋协调推迟到了某一边本地配额扣光的那一刻；只要你想把最后一件跨区调拨出去，依然必须老老实实走共识协议。CRDT 消灭的是「状态收敛的协调」，绝不可能消灭「守卫全局硬不变量的协调」。

---

## 六、六大系统的工业实现差异：从多活 KV 到千人协同画布

正像我们在 [DIST-07](./07-raft-in-industry.md) 里看到同一篇 Raft 论文在八大系统里长出八副骨架一样，CRDT 与弱一致性思想落进工业界后，各支顶级团队根据自己的网络拓扑、延迟预算与数据结构，做出了截然不同的务实剪裁。甚至其中最出名的一位——Figma——直接公开坦言：「我们借鉴了 CRDT 的灵魂，但故意没用纯 CRDT。」

![六大工业实现差异矩阵：从 Redis Active-Active 与 Figma 到 Yjs、Automerge、Riak 与 Apple Notes](assets/11-consistency-models-crdt/fig-06.svg)

### 6.1 Redis Enterprise Active-Active CRDB：把 CRDT 焊进多活内存数据库

对于跨欧美亚部署的在线业务，原生 Redis 主从复制要求所有写请求跨洋回源到唯一主节点，动辄吃下 150–250 ms 的写延迟；一旦跨洋海缆抖动，海外用户直接只读降级。Redis Enterprise 的 Active-Active Geo-Distribution（CRDB） 直接在 Redis 引擎层重写了一整套内置 CRDT 数据类型 [[17]](https://redis.io/docs/latest/operate/rs/databases/active-active/)：包括计数器（`INCRBY` 映射到 PN-Counter 语义）、字符串（LWW Register）、集合（Observed-Remove Set）、哈希表、有序集合（Sorted Set，对分数变动区分增量修改与全量覆写）以及 JSON 文档。

它的精妙之处在于结合了因果向量时钟与服务器端可控副本集：因为参与多活的 Redis 数据中心数量是有限且受控的（通常 2 到十几个），CRDB 可以高效地在集群间交换矢量时钟并执行后台因果稳定性 GC，及时清理已经全员确认的 OR-Set 墓碑，防止内存数据库被元数据吃爆。同时文档也非常诚实地划清边界：凡是强依赖跨键事务或严格上限校验的指令（例如拿 `DECRBY` 当库存防超卖），用户不能指望 Active-Active 自动备用保障。

### 6.2 Figma Multiplayer Engine：务实派的「去纯化」教科书

如果有一篇工程博客能把所有陷入「学术完美主义」的架构师一盆冷水浇醒，那就是 Figma 联合创始人 Evan Wallace 写的那篇《How Figma's Multiplayer Technology Works》 [[18]](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)。

Figma 支持上百甚至上千名设计师在同一张矢量画布上实时拖拽、缩放、改色、调整图层层级。外行第一反应往往以为它底层塞满了一套极其复杂的去中心化树形 CRDT。然而 Evan Wallace 摊开底牌时却说：Figma 是受 CRDT 启发的系统，但并非传统意义上的纯去中心化 CRDT。

为什么？因为 Figma 是一个 SaaS 网页应用，天然拥有一台权威中心服务器。客户端通过 WebSocket 连到中心服，所有并发编辑都流经这台中心服务器定序并广播。有了这台中心服，纯 P2P CRDT 里最沉重的两大包袱——全量向量时钟追踪与永久保留的历史墓碑——立刻变得多余：

- **数据模型扁平化**：整张设计稿被拆成一张巨大的键值映射 `Map<ObjectID, Map<PropertyName, Value>>`，每个图形节点是一个 ID，它的坐标、填充色、透明度、文本属性都是一个个独立的 LWW 寄存器；两个设计师同时改同一个矩形的颜色和宽度，因为落在不同属性槽位上，天然互不覆盖。
- **树形层级防环**：把图层嵌套关系建模成对象上的 `parent` 属性与 `position` 字符串（采用分数索引 Fractional Indexing 表示同级排序）。如果两人并发把节点 A 拖进 B、同时把 B 拖进 A，中心服务器直接检测出父子环并拒绝形成环路的那次变更，干净利落。
- **零墓碑存储**：由于中心服掌握全局最新权威状态，被删除且已被确认的节点可以直接清理，无需为去中心化重放保留永恒墓碑；如果某个断网用户过了一会儿重连，客户端只需把本地尚未被服务端确认的未决操作重新叠放到服务端最新权威状态之上。

Figma 给所有工程师上了一堂价值连城的架构课：去中心化是手段，不是宗教。只要你的产品架构里本来就有一台权威中心服，强行照搬 P2P CRDT 的全套元数据协议，纯属自己给自己找罪受。

### 6.3 Yjs vs Automerge：前端协同双雄的性能与历史取舍

在真正需要离线优先（Local-First）、端到端加密或去中心化同步（WebRTC / IndexedDB / 任意中继）的领域，开源社区的两面大旗则是 Yjs 与 Automerge。两者的设计取舍堪称绝妙对照：

- **Yjs（基于 YATA 算法）** [[14]](https://dl.acm.org/doi/10.1145/2957276.2957310) [[20]](https://github.com/yjs/yjs) 追求极致的实时协同性能与低内存占用。它把文档状态设计成一组紧凑的双向链表结构，自动把同一客户端连续插入的字符合并成一个块（避免为每个字母分配独立 JS 对象），把被删除的 ID 区间剥离进专门的 `DeleteSet`，并且默认不保留每一步的完整 Git 式历史快照，换来了浏览器端处理数十万字符文档依然毫秒级响应的惊人速度，成为 TipTap、ProseMirror、CodeMirror 等主流富文本/代码编辑器的协同首选。
- **Automerge（基于 RGA 与 Rust 列式引擎）** [[19]](https://github.com/automerge/automerge) 则从一开始就瞄准了通用的 Local-First 嵌套 JSON 文档与完整版本历史。你可以像操作 Git 分支一样，对一份离线文档随时创建分支、回溯任意历史时间点、再把两个离线一周的分支无冲突合并回来。早期纯 JavaScript 实现的 Automerge 1.0 曾因每个操作对象占用数百字节而在超长文本基准测试里被 Yjs 甩开几个数量级；痛定思痛后，团队在 Automerge 2.0 用 Rust 彻底重写内核，引入类似数据库列存的 Columnar Compression 编码格式，把文件体积压缩了十倍以上、内存与加载速度跃升一整个档次，正式形成了「极速轻量协同选 Yjs，通用 JSON 离线分支与版本审计选 Automerge」的格局。

### 6.4 Riak Data Types 与 Apple Notes：从无主存储到十亿台移动设备

最后看两个在各自赛道把 CRDT 推向大规模生产的经典样本：

- **Riak Data Types（Riak 2.0+）** [[21]](https://dl.acm.org/doi/10.1145/2596631.2596633)：作为 Amazon Dynamo 论文最忠实的开源继承者，Riak 1.x 时代长期饱受「把冲突 Siblings 扔给应用层导致业务 Bug 频发」的吐槽。从 2.0 起，Basho 团队将 Counter、Flag、Register、Set、Map 五种收敛数据类型直接内建进无主复制引擎，并在 PaPoC 2014 论文里发表了经典的 ORSWOT（无墓碑观察-移除集合） 与组合字典（Composable Map）。利用 Dotted Version Vector（DVV） 把历史已观测事件压缩成紧凑的因果上下文，Riak 彻底消灭了 OR-Set 中逐元素积累的墓碑包袱，同时将任意并发更新的收敛逻辑下沉进存储内核。
- **Apple Notes（iCloud CloudKit 协同备忘录）**：也许是地球上日活用户规模最大的 CRDT 消费级应用之一。用户在地铁隧道里的 iPhone 上改了一段待办清单，同时在飞行模式的 iPad 上往同一条备忘录里贴了张图并改了标题，几小时后两台设备连上 Wi-Fi 经由 iCloud CloudKit 同步，几乎从不弹出令人崩溃的「冲突副本」对话框。根据公开的架构剖析与逆向工程研究，Apple Notes 底层将备忘录正文构建在富文本序列 CRDT 之上，用拓扑排序与唯一时间戳处理字符序列、段落格式及嵌套附件树的合并，并借助 iCloud 云端周期性归档压缩，把移动设备端长期离线写作的元数据膨胀压在可控区间内。

### 6.5 六大工业实现横向对比总表

| 工业系统 / 开源库 | 底层范式与拓扑 | 核心数据结构与收敛算法 | 墓碑与元数据压缩手段 | 因果与定序机制 | 典型场景与主动放弃的能力 |
|---|---|---|---|---|---|
| **Redis Enterprise CRDB** [[17]](https://redis.io/docs/latest/operate/rs/databases/active-active/) | 跨洲多活双向异步复制（State/Op 混合） | Counter、OR-Set、LWW Register、Hash、Sorted Set、JSON | 靠有限数据中心全局矢量时钟做因果稳定性 GC | 矢量时钟 + LWW 备用保障 | 跨洲低延迟缓存/会话/榜单；放弃跨键强不变量与防超卖 |
| **Figma Multiplayer** [[18]](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/) | 权威中心服务器 WebSocket 扇出（CRDT-Inspired） | 扁平 `ObjectID -> PropMap`（属性级 LWW）+ 分数索引树 | 中心服落盘后直接裁剪，零 P2P 墓碑膨胀 | 中心服线性定序 + 环路检测拦截 | 千人实时矢量设计画布；放弃纯 P2P 与长期离线多分叉 |
| **Yjs** [[14]](https://dl.acm.org/doi/10.1145/2957276.2957310) [[20]](https://github.com/yjs/yjs) | 去中心化 / 任意网络中继（WebRTC/WS/本地库） | YATA 双向锚点序列 CRDT + Map / Array / XML | 连续键入合并为单 `Item` 块 + `DeleteSet` 区间压缩 | `(clientID, clock)` 状态向量 | 浏览器端高并发富文本/代码/白板协同；默认不保完整历史 DAG |
| **Automerge (2.0+)** [[19]](https://github.com/automerge/automerge) | Local-First 离线优先 / Git 式分支合并 | 改进 RGA 文本 + 嵌套 JSON（Map/List/Counter） | Rust 列式压缩编码（Columnar），大幅压降磁盘与内存 | 完整变更历史 DAG + Lamport 时钟 | 跨端离线文档与版本审计回溯；保留全历史时内存略高于 Yjs |
| **Riak Data Types** [[21]](https://dl.acm.org/doi/10.1145/2596631.2596633) | 无主 Dynamo 环 + Sloppy Quorum + 反熵 | ORSWOT（无墓碑 OR-Set）、Counter、Flag、嵌套 Map | Dotted Version Vector 因果上下文替代逐元素墓碑 | 节点级 DVV 因果上下文 | 极高可用无主 KV（购物车/状态集）；不支持跨桶 ACID 事务 |
| **Apple Notes** | 多设备离线优先 + CloudKit 云端汇聚 | 富文本序列 CRDT + 属性与附件树拓扑合并 | iCloud 云端周期性快照归档与压缩，控制移动端体积 | 设备 UUID + 逻辑时钟 + 云端基准 | iOS/macOS 亿级用户日常离线笔记同步；强绑定云端账号生态 |

---

## 七、可运行仿真：用 `tools/sim.py crdt` 压测乱序与重复投递下的 OR-Set 收敛

讲了这么多并半格定律，不如直接写段代码往真实乱序与重复投递的火坑里扔一扔，亲眼验证 Add-Wins OR-Set 到底是不是真能做到「怎么折腾都收敛到唯一值」。仓库自带的零依赖仿真脚本 `tools/sim.py` 内置了 `crdt` 子命令，直接执行：

```bash
python3 tools/sim.py crdt
```

在本机实测的真实输出如下（默认固定随机种子 `--seed 42`，结果 100% 确定可复现）：

```json
{
  "trials_with_reorder_and_dup": 50,
  "unique_final_states": 1,
  "converged_value": [
    "bread",
    "eggs",
    "milk"
  ],
  "add_wins_milk_present": true
}
```

把这四行 JSON 拆开对照仿真源码，里面藏着三个极其硬核的工程验证点：

1. **刻意制造的并发冲突**：仿真在两个隔离副本之间构造了 5 条操作——副本 A 依次执行 `add("milk", "A:1")`、`add("eggs", "A:2")` 以及删除它观测到的牛奶标签 `rem("milk", ("A:1",))`；与此同时，处于分区另一侧的副本 B 并发执行 `add("milk", "B:1")` 与 `add("bread", "B:2")`。如果换成普通 LWW 寄存器或无标签集合，`"milk"` 的命运要么取决于谁的时间戳更大，要么在先增后删的乱序投递里彻底消失。
2. **极端恶劣的异步网络模拟**：在连续 50 轮试验（`trials_with_reorder_and_dup: 50`）中，脚本不仅对全部操作做彻底随机洗牌（完全打乱因果顺序，经常出现 `rem("milk", ("A:1",))` 跑到 `add("milk", "A:1")` 之前到达的「先收到墓碑、后收到出生证明」场景），还故意随机复制 4 条重复消息塞进消息流里（模拟至少一次投递与超时重传）。
3. **并半格定律的确定性胜利**：无论这 9 条带重复、全乱序的消息以什么组合撞进状态机，由于 `adds` 和 `tomb` 均采用集合并集累计（天然满足交换律、结合律与幂等律），最终读取逻辑 `tags - tomb` 精确过滤掉死去的 `A:1`、完整保留并发诞生的 `B:1`，50 轮高压洗牌后不同最终状态的种类严格等于 1（`unique_final_states: 1`），100% 锁定 `["bread", "eggs", "milk"]` 且 `add_wins_milk_present: true`。

这 30 行代码生动说明了为什么 CRDT 能把分布式系统的复杂度重心从「修补不可靠的网络协议」转移到「设计封闭的代数数据结构」——一旦数据结构本身站稳了并半格，网络层哪怕只提供最廉价的尽力而为 Gossip 转发，收敛性依然稳如磐石。

---

## 八、选型与取舍：先画不变量红线，再挑一致性格子

面对真实业务需求，最忌讳两种极端：一种是迷信强一致，给点赞计数、已读红点、购物车草稿全都套上跨洲 Raft 或两阶段提交，结果白白交出高昂延迟与分区雪崩；另一种则是迷信弱一致与 CRDT，把秒杀库存、余额扣款、唯一账号塞进多活异步复制里，上线第一天促销就被并发压垮库存与资金记录。

![一致性模型与无冲突数据结构选型决策树：什么时候必须上共识，什么时候放心用 CRDT](assets/11-consistency-models-crdt/fig-07.svg)

结合图 7 的决策树，在架构评审会上你只需连续追问四个硬问题，就能在五分钟内锁死正确路线：

1. **第一问（生死红线）：业务是否存在不满足 I-Confluence 的强不变量？** 凡涉及账户余额非负、库存总量不超卖、席位不双占、用户名全局唯一、控制面选主唯一性，直接切进左侧强一致分支——单键原子操作选线性一致共识引擎（如 etcd / ZooKeeper / 单组 Raft，见 [DIST-04](./04-paxos-origins.md) 与 [DIST-06](./06-raft-design.md)）；跨键跨分片原子约束选严格可串行化分布式数据库（如 Spanner / CockroachDB / TiDB，我们在 DIST-13 展开）。在此红线内，绝不允许拿 `PN-Counter` 或 LWW 赌并发概率。
2. **第二问（可用性与地理半径）：数据是否需要跨洲多活本地写入，或支持客户端长时间离线编辑？** 如果业务只集中在单区域、或者可以接受跨洲写请求回源到单一主节点（仅在海外部署只读副本），千万别急着把整套系统改造成复杂的因果一致或 CRDT。给主从异步复制叠加上一层轻量级的 Bayou 会话保证（读己之写 + 单调读）——靠客户端会话携带复制水位或粘滞路由——就能以极低工程成本消解 80% 的用户投诉。
3. **第三问（数据类型边界）：如果是多活写入的 KV、状态集、计数、标签或社交动态流怎么办？** 优先选用带因果栅栏或内置状态/增量 CRDT 的成熟引擎（如 Redis Enterprise Active-Active、Riak ORSWOT，或在应用层采用 Delta-CRDT + 周期因果稳定 GC）。既拿到分区期 100% 本地可写和亚毫秒写入延迟，又彻底杜绝「回复跑在原帖前」与「LWW 静默丢更新」。
4. **第四问（协同编辑与拓扑）：如果是富文本、表格或矢量画布多人协同，有没有中心权威服务器？** 如果产品形态以在线为主且天然经由中心服务中继（如网页版在线文档或 SaaS 设计工具），优先评估 Jupiter 风格中心化 OT（Google Docs 路线）或 Figma 式中心定序混合属性 LWW——它们零墓碑膨胀、服务端内存极其友好、调试难度远低于纯去中心化算法；只有当你明确把「离线优先（Local-First）、P2P 同步、端到端加密（服务器看不见明文因此无法做 OT 变换）」作为核心卖点时，才毫不犹豫地拥抱 Yjs（YATA）、Automerge（Rust 列存 RGA） 或 Fugue，并从第一天起就把快照压缩与墓碑治理写进架构设计文档里。

把一致性从「非强即弱的信仰之争」，还原成「不变量红线 × 可用性半径 × 数据结构代数」的三维工程权衡，你才算真正走出了那片困扰行业四十年的术语沼泽。下一阶段，我们将跨入事务与协调的疆域，看看当业务真的触碰到跨对象强不变量红线时，分布式系统如何靠 2PC、Percolator、Spanner 与 Saga 守住原子提交的底线。

---

## 参考文献

[1] Leslie Lamport, How to Make a Multiprocessor Computer That Correctly Executes Multiprocess Programs, IEEE Transactions on Computers, 1979 [https://lamport.azurewebsites.net/pubs/multi.pdf](https://lamport.azurewebsites.net/pubs/multi.pdf)

[2] Maurice P. Herlihy & Jeannette M. Wing, Linearizability: A Correctness Condition for Concurrent Objects, ACM TOPLAS, 1990 [https://cs.brown.edu/~mph/HerlihyW90/p463-herlihy.pdf](https://cs.brown.edu/~mph/HerlihyW90/p463-herlihy.pdf)

[3] Douglas B. Terry, Alan J. Demers, Karin Petersen, Mike J. Spreitzer, Marvin M. Theimer & Brent B. Welch, Session Guarantees for Weakly Consistent Replicated Data, PDIS, 1994 [https://dl.acm.org/doi/10.1109/PDIS.1994.331722](https://dl.acm.org/doi/10.1109/PDIS.1994.331722)

[4] Mustaque Ahamad, Gil Neiger, James E. Burns, Prince Kohli & Phillip W. Hutto, Causal Memory: Definitions, Implementation, and Programming, Distributed Computing, 1995 [https://link.springer.com/article/10.1007/BF01784241](https://link.springer.com/article/10.1007/BF01784241)

[5] Paolo Viotti & Marko Vukolić, Consistency in Non-Transactional Distributed Storage Systems, ACM Computing Surveys, 2016 [https://arxiv.org/abs/1512.00168](https://arxiv.org/abs/1512.00168)

[6] Peter Bailis, Alan Fekete, Ali Ghodsi, Joseph M. Hellerstein & Ion Stoica, Coordination Avoidance in Database Systems, VLDB, 2014 [https://arxiv.org/abs/1402.2237](https://arxiv.org/abs/1402.2237)

[7] Wyatt Lloyd, Michael J. Freedman, Michael Kaminsky & David G. Andersen, Don't Settle for Eventual: Scalable Causal Consistency for Wide-Area Storage with COPS, SOSP, 2011 [https://www.cs.princeton.edu/~wlloyd/papers/cops-sosp11.pdf](https://www.cs.princeton.edu/~wlloyd/papers/cops-sosp11.pdf)

[8] Jiaqing Du, Calin Iorgulescu, Amitabha Roy & Willy Zwaenepoel, GentleRain: Cheap and Scalable Causal Consistency with Physical Clocks, SoCC, 2014 [https://dl.acm.org/doi/10.1145/2670979.2670983](https://dl.acm.org/doi/10.1145/2670979.2670983)

[9] Prince Mahajan, Lorenzo Alvisi & Mike Dahlin, Consistency, Availability, and Convergence, UT Austin Technical Report UTCS TR-11-22, 2011 [https://www.cs.utexas.edu/users/lorenzo/papers/cac-tr.pdf](https://www.cs.utexas.edu/users/lorenzo/papers/cac-tr.pdf)

[10] Marc Shapiro, Nuno Preguiça, Carlos Baquero & Marek Zawirski, Conflict-Free Replicated Data Types, SSS, 2011 [https://inria.hal.science/inria-00609399/document](https://inria.hal.science/inria-00609399/document)

[11] Marc Shapiro, Nuno Preguiça, Carlos Baquero & Marek Zawirski, A Comprehensive Study of Convergent and Commutative Replicated Data Types, INRIA Research Report RR-7506, 2011 [https://inria.hal.science/inria-00555588/document](https://inria.hal.science/inria-00555588/document)

[12] Paulo Sérgio Almeida, Ali Shoker & Carlos Baquero, Delta State Replicated Data Types, Journal of Parallel and Distributed Computing, 2018 [https://arxiv.org/abs/1603.01529](https://arxiv.org/abs/1603.01529)

[13] David A. Nichols, Pavel Curtis, Michael Dixon & John Lamping, High-Latency, Low-Bandwidth Windowing in the Jupiter Collaboration System, UIST, 1995 [https://dl.acm.org/doi/10.1145/215585.215706](https://dl.acm.org/doi/10.1145/215585.215706)

[14] Petru Nicolaescu, Kevin Jahns, Michael Derntl & Ralf Klamma, Near Real-Time Peer-to-Peer Shared Editing on Extensible Data Types, GROUP, 2016 [https://dl.acm.org/doi/10.1145/2957276.2957310](https://dl.acm.org/doi/10.1145/2957276.2957310)

[15] Matthew Weidner, Joseph Gentle & Martin Kleppmann, The Art of the Fugue: Minimizing Interleaving in Collaborative Text Editing, arXiv, 2023 [https://arxiv.org/abs/2305.00583](https://arxiv.org/abs/2305.00583)

[16] Martin Kleppmann, Victor B. F. Gomes, Dominic P. Mulligan & Alastair R. Beresford, Interleaving Anomalies in Collaborative Text Editors, PaPoC, 2019 [https://dl.acm.org/doi/10.1145/3301419.3323972](https://dl.acm.org/doi/10.1145/3301419.3323972)

[17] Redis, Active-Active Geo-Distribution (CRDTs) Documentation [https://redis.io/docs/latest/operate/rs/databases/active-active/](https://redis.io/docs/latest/operate/rs/databases/active-active/)

[18] Evan Wallace (Figma), How Figma's Multiplayer Technology Works [https://www.figma.com/blog/how-figmas-multiplayer-technology-works/](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)

[19] Automerge, Automerge CRDT Library Repository [https://github.com/automerge/automerge](https://github.com/automerge/automerge)

[20] Kevin Jahns (Yjs), Yjs Shared Data Types Repository [https://github.com/yjs/yjs](https://github.com/yjs/yjs)

[21] Russell Brown, Sean Cribbs, Christopher Meiklejohn & Sam Elliott (Riak), Riak DT Map: A Composable, Convergent Replicated Dictionary, PaPoC, 2014 [https://dl.acm.org/doi/10.1145/2596631.2596633](https://dl.acm.org/doi/10.1145/2596631.2596633)

[22] Kyle Kingsbury (Jepsen), Consistency Models Overview [https://jepsen.io/consistency](https://jepsen.io/consistency)

---

[目录](./README.md)
