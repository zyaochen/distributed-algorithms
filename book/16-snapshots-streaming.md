# DIST-16｜大规模集群与前沿｜全局快照与流式容错：Chandy-Lamport、Watermark 与 Exactly-Once

> 当成千上万笔资金和事件正以每秒百万级的速度穿梭在 TCP 管道里，我们既没有全局同步时钟，又绝不能按下暂停键停机冻结集群，究竟该如何给整个分布式系统拍出一张总额守恒、因果自洽的「全景照片」？读完这篇，你可以吃透 Chandy-Lamport 快照到 Flink 非对齐屏障的四十年演进逻辑，理清 Watermark 与端到端精确一次的真实代价，并在 Flink、Spark、Kafka Streams、Dataflow 与 RisingWave 之间做出经得起线上反压考验的架构取舍。

## 核心结论

- **全局快照不追求「同一物理毫秒」，而追求「因果一致切面」**：Chandy 与 Lamport 在 1985 年证明，只要快照切面绝不包含「有果无因」的事件，并把跨越切面的在途通道消息一并录下，拼出的全局状态即便从未在某一物理时刻同时存在，依然等价于一个合法可达的中间状态，既可用于死锁等稳定性质检测，也可直接作为故障回滚锚点[[1]](https://doi.org/10.1145/214451.214456)。
- **点对点 FIFO 是 Chandy-Lamport 的隐蔽命门，非对齐快照则是三十五年后的螺旋回归**：一旦通道乱序，标记帧超车就会把一致切面切碎，迫使学界发展出 Lai-Yang 着色与 Mattern 计数协议[[3]](https://doi.org/10.1016/0020-0190%2887%2990125-6)[[4]](https://doi.org/10.1006/jpdc.1993.1075)；三十年后 Apache Flink 用 DAG 屏障对齐（ABS）省掉了在途通道录制，却在重度反压下撞上对齐卡死的南墙，最终在 Flink 1.11 推出非对齐快照，把在途网络缓冲重新请回快照里，绕了一个大圈又回到了 1985 年原版算法[[6]](https://arxiv.org/abs/1506.08603)[[8]](https://flink.apache.org/2020/10/15/from-aligned-to-unaligned-checkpoints-part-1.html)。
- **Watermark 并非绝对物理真相，而是正确性与延迟之间的显式定价约定**：Google MillWheel 与 Dataflow 模型将事件发生时间（Event Time）与引擎收到时间（Processing Time）彻底剥离，用单调低水位线声明「此前数据大概率已到齐」，再配以 Trigger、Allowed Lateness 与 Side Output 备用保障乱序和迟到记录，终结了必须维护双套代码的 Lambda 架构[[11]](https://doi.org/10.14778/2536222.2536229)[[12]](https://doi.org/10.14778/2824032.2824076)。
- **物理网络层不存在真正的 Exactly-Once 投递，工业界交付的是 Effectively-Once**：受异步网络丢包与确认二义性（两将军问题与 FLP 边界）制约，传输层只能做 At-Most-Once 或 At-Least-Once[[5]](https://doi.org/10.1145/3149.214121)；端到端精确一次必须同时锁死三重约定——可重放 Source、一致快照引擎、以及幂等或两阶段提交（2PC）Sink，且 2PC 必然附带至少一个快照周期的可见性延迟与事务超时运维风险[[10]](https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink/)。
- **没有放之四海而皆准的流式容错基础设施**：纯 Kafka 完整链路微服务优选 Kafka Streams EOS 省去独立计算集群；秒级微批与湖仓一体优选 Spark Structured Streaming 确定性重算；超大状态亚秒复杂流选 Apache Flink 并善用 Buffer Debloating；实时 SQL 增量物化视图可考察存算分离、1 秒屏障直刷对象存储的 RisingWave；全托管免运维跨云流则看 Google Cloud Dataflow[[14]](https://doi.org/10.1145/3183713.3190664)[[16]](https://doi.org/10.1145/3448016.3457556)[[18]](https://docs.risingwave.com/reference/fault-tolerance)。

---

## 一、给满天飞鸟拍照的难题：为什么分布式世界拍不出「同时」的照片

1985 年初，K. Mani Chandy 和 Leslie Lamport 在《ACM Transactions on Computer Systems》发表了仅有十三页却影响深远的论文《Distributed Snapshots: Determining Global States of Distributed Systems》[[1]](https://doi.org/10.1145/214451.214456)。论文开篇抛出了一个极富画面感的思维实验：假设你想给一整片飞满候鸟的天空拍一张全景照片来清点鸟的总数，但相机画幅太小一次只能拍一角，你又不可能冲着天上大喊「全体定住别动」。

如果硬着头皮分块抓拍再拼接，灾难立刻发生：一只鸟在第一张快门后从左侧飞进右侧，第二张快门又拍到它，一只鸟在照片里变成了两只；反过来，另一只鸟在第一张快门前刚离开右侧飞往左侧，结果两次快门都完美错过，这只鸟凭空蒸发了。把天上的飞鸟换成跨节点穿梭的转账数据包，就是分布式系统最经典的全局快照难题。

### 1.1 千元转账之谜：停机太贵，直拍必错

构造一个极简跨节点转账算例（`【示意】`，对应后文 `tools/sim.py snapshot` 的基准场景）：系统里有账户进程 $`A`$ 和账户进程 $`B`$，初始余额各自为 500 美元，全局总额恒定为 1000 美元，两者通过异步网络互相转账。

如果运维团队想在零点核对全网总余额，最笨的办法叫 Stop-the-World 全局冻结：发一道停服令暂停所有写入，等网络管道排空后再逐台抄余额。这套冷备思路在在线集群里根本停不起，更何况在没有全局同步物理时钟的异步系统里（见 [DIST-01｜时间、偏序与因果](./01-time-and-order.md)），你连「所有机器在同一微秒同时停手」都做不到。

既然停不下来，趁着业务照常运转各自抓拍本地余额汇总行不行？两个最经典的翻车现场立刻出现：

- **凭空蒸发 100 美元（漏记在途消息）**：$`A`$ 先扣除 100 美元向 $`B`$ 发出转账消息；在消息还堵在交换机和 TCP 缓冲里赶路时，监控系统抓拍了 $`A`$（400 美元）和 $`B`$（500 美元）。两数相加只有 900 美元，整整 100 美元在快照里人间蒸发，对账程序立刻拉响资金丢失告警。
- **凭空多出 100 美元（有果无因的非法切面）**：$`A`$ 在扣款前先拍下本地快照（500 美元），紧接着发出 100 美元；$`B`$ 动作慢了半拍，等收到这笔 100 美元并计入余额（变成 600 美元）之后才自拍。两数相加变成 1100 美元，系统凭空印出了 100 美元。

第一种错误缺了通道状态，第二种错误更致命——直接违背了因果律。为了从数学上把合法照片和错乱照片一刀切开，学界借用了 Lamport 在 1978 年建立的偏序工具[[2]](https://doi.org/10.1145/359545.359563)。

### 1.2 一致切面（Consistent Cut）：绝不允许「有果无因」

在分布式系统的时空图里，每个进程 $`P_i`$ 上发生的一连串本地动作、发消息与收消息构成了它的事件历史。在每条进程时间轴上各自划一刀，把这一刀左边（快照之前）的所有事件收集起来形成前缀集合 $`C`$，就叫做一个切面（Cut）。借助 Lamport 的因果先行关系 $`e_1 \to e_2`$，一致切面（Consistent Cut）的定义只有一行公式：

$$\forall e_1, e_2:\quad (e_2 \in C \;\land\; e_1 \to e_2) \implies e_1 \in C$$

翻译成人话极其直白：如果某个事件的结果被拍进了照片里，那么导致这个结果的全部原因也必须同时被拍进照片里。

回头对照刚才两次翻车：
- 凭空多出 100 美元的快照，把「$`B`$ 收到 100 美元」（果）划进了切面，却把「$`A`$ 发出 100 美元」（因）留在了切面外，公然违背闭包要求，属于彻底的不一致切面（Inconsistent Cut），无论怎么补录通道消息都救不回来。
- 而凭空蒸发 100 美元的快照，把「$`A`$ 发出 100 美元」（因）划进了切面，把「$`B`$ 收到 100 美元」（果）留在了切面外——它其实满足一致切面条件。之所以总额少了 100 美元，仅仅因为快照漏掉了从切面内发出、落到切面外接收的在途消息（In-Flight Messages）。只要把全局状态完整定义为「所有进程的本地状态集合 + 所有通信通道上的在途消息集合」，400 美元加上 500 美元再加上通道里的 100 美元，总额严丝合缝地回到 1000 美元。

### 1.3 最反直觉的数学定理：一张从未在真实物理时刻存在过的合法照片

Chandy 与 Lamport 在 1985 年给出了一个极具洞察力的结论：不暂停系统、异步在不同物理时间点拍下节点状态与通道状态后拼出的全局快照 $`S^*`$，在真实物理时间轴上可能从来没有在任何一微秒完整出现过。

既然实际运行中从未出现过 $`S^*`$，拿它做死锁检测或宕机恢复难道不会出错吗？Chandy 与 Lamport 用事件重排论证消除了疑虑[[1]](https://doi.org/10.1145/214451.214456)。设快照发起前的状态为 $`S_{\text{init}}`$，结束时的状态为 $`S_{\text{final}}`$。由于一致切面严格遵守因果偏序，前快照事件与后快照事件之间绝不存在因果倒置边。因此我们一定能合法交换并发事件的顺序，构造出一条与真实运行完全等价的合法轨迹，使 $`S^*`$ 恰好落在正中，满足可达链：

$$S_{\text{init}} \rightsquigarrow S^* \rightsquigarrow S_{\text{final}}$$

这条可达链直接送出两份改变分布式系统史的工程大礼：
1. **稳定性质检测（Stable Property Detection）**：若某性质 $`P`$ 一旦成立便永不再翻转（如分布式死锁、全局终止、令牌环丢令牌），在快照里测出 $`P(S^*) = \text{true}`$，因 $`S^* \rightsquigarrow S_{\text{final}}`$，可断言结束时必为真（零误报）；若发起前已成立，因 $`S_{\text{init}} \rightsquigarrow S^*`$，快照必能抓现行（零漏报）。
2. **故障恢复检查点（Checkpointing & Recovery）**：集群崩溃时把所有节点与通道回滚到 $`S^*`$，等价于从一条完全合法的历史轨道正中重启，既不丢在途资金，也不重复入款。

正是这份埋在 1985 年死锁检测论文里的第二份大礼，在整整三十年后被大数据流计算引擎挖掘出来，演化成了支撑每天数万亿条实时事件的容错基石。

![从停机冷备到非对齐屏障：分布式快照与流式容错四十年演进](assets/16-snapshots-streaming/fig-01.svg)

---

## 二、Chandy-Lamport 标记协议与非 FIFO 破局：从 Marker 到 Lai-Yang 着色

明白了「要拍一致切面 + 录在途通道」的目标，怎么在没有全局时钟的异步网络里落地？Chandy 与 Lamport 给出的算法优雅得近乎奢侈——全部规则只有三条，却藏着一个必须绷紧神经的前提条件。

### 2.1 三条极简规则：用一枚 Marker 切开时空

算法假设系统由进程与单向通道构成强连通图，且每条通道都是可靠、无重复、严格先入先出（FIFO）的（标准 TCP 长连接天然满足点对点 FIFO）。算法引入一种与业务消息走同一条通道的特殊控制帧 Marker（标记）[[1]](https://doi.org/10.1145/214451.214456)：

1. **发起规则（Initiator Rule）**：任意进程随时可主动发起快照。它先原子地记录本地状态，随后在发出任何新业务消息之前，沿每一条出站通道各发出一枚 `Marker`，同时开始录制每一条入站通道上后续到达的业务消息。
2. **首次收到 Marker 规则（First Marker Receipt）**：进程 $`P`$ 从入站通道 $`c`$ 首次收到本轮 `Marker`（尚未自拍过），立刻按序执行四步：记录本地状态；将通道 $`c`$ 的快照状态记为空（$`\text{state}(c) = \emptyset`$）；在发出新业务消息前沿全部出站通道转发一枚 `Marker`；对除 $`c`$ 之外的其他所有入站通道 $`c' \neq c`$ 开启消息录制。
3. **再次收到 Marker 规则（Subsequent Marker Receipt）**：若 $`P`$ 已自拍过，又从另一入站通道 $`c'`$ 收到 `Marker`，立刻停止录制 $`c'`$，将自拍时刻起到收到该 `Marker` 之前在 $`c'`$ 上截获的全部消息封存为 $`c'`$ 的通道状态。所有入站通道都收齐 `Marker` 后，该进程本轮快照收官。

这套法则之所以能从数学上锁死一致切面，全靠 FIFO 通道充当「物理隔板」：若 $`P`$ 在自拍后（切面外）发了消息 $`m'`$ 给 $`Q`$，规则强迫 $`P`$ 先发 `Marker` 再发 $`m'`$；严格 FIFO 保证 `Marker` 必定先到 $`Q`$，于是 $`Q`$ 消费 $`m'`$ 铁定落在 $`Q`$ 自拍之后，彻底堵死「有果无因」。反过来，$`P`$ 自拍前发出的消息 $`m`$ 若恰逢 $`Q`$ 已通过其他路径自拍，FIFO 同样保证 $`m`$ 必定卡在「$`Q`$ 已自拍」与「$`P \to Q`$ 的 Marker 抵达」之间，一条不漏地录进通道状态。

### 2.2 双向转账慢动作推演：为什么 400 + 550 + 50 恰好等于 1000

慢动作走一遍后文仿真器 `tools/sim.py snapshot` 里的双向转账场景（`【示意】`），把通道有消息和通道为空两条分支同时看透。初始时刻，$`A`$ 和 $`B`$ 各持 500 美元，总额 1000 美元：

1. $`t_1`$：$`A`$ 先向 $`B`$ 转出 100 美元，本地余额扣成 400 美元，消息 `Transfer($100)` 进入通道 $`A \to B`$。
2. $`t_2`$：$`A`$ 主动发起快照，记下本地快照 $`S_A = 400`$ 美元，立刻沿 $`A \to B`$ 发出 `Marker`，并打开对入站通道 $`B \to A`$ 的录像机。
3. $`t_3`$：此时 $`B`$ 尚未收到任何消息，反手向 $`A`$ 转出 50 美元，余额降为 450 美元，消息 `Transfer($50)` 进入通道 $`B \to A`$。
4. $`t_4`$：因通道 $`A \to B`$ 严格 FIFO，`Transfer($100)` 必定先于 `Marker` 抵达 $`B`$。$`B`$ 正常入款 100 美元，余额变为 $`450 + 100 = 550`$ 美元。
5. $`t_5`$：紧接着 `Marker` 抵达 $`B`$。$`B`$ 首次见 Marker，拍下本地快照 $`S_B = 550`$ 美元，记 $`\text{ch}(A \to B) = \emptyset`$，并沿 $`B \to A`$ 回传一枚 `Marker`。
6. $`t_6`$：在通道 $`B \to A`$ 上，同样因 FIFO，`Transfer($50)` 抢在回传 `Marker` 之前抵达 $`A`$。$`A`$ 一边正常给自己加 50 美元，一边将这笔穿越切面的 50 美元录进通道快照 $`\text{ch}(B \to A) = [50]`$。
7. $`t_7`$：回传 `Marker` 抵达 $`A`$，$`A`$ 关闭录像机，快照圆满结束。

把全部快照碎片相加验算：
$$S_{\text{total}} = S_A + S_B + \text{ch}(A \to B) + \text{ch}(B \to A) = 400 + 550 + 0 + 50 = 1000$$

既没少一分钱，也没多一分钱，且全程正常转账一微秒都没停过。

![千元转账之谜：朴素快照漏掉 100 美元 vs Chandy-Lamport 在途消息守恒](assets/16-snapshots-streaming/fig-02.svg)

### 2.3 非 FIFO 通道反例：Marker 一超车，算法当场崩塌

一旦底层换成 UDP、多路径负载均衡 RPC 或并行线程池，消息与 `Marker` 可以互相超车，守恒定律立刻崩溃。看两个字节级反例（`【示意】`）：

- **反例 A（Marker 跑得比前快照消息快 → 资金蒸发）**：$`A`$ 先发 `Transfer($100)`，再自拍 $`S_A = 400`$，再发 `Marker`。若非 FIFO 让 `Marker` 超车先到 $`B`$，$`B`$ 立刻自拍（此时 100 美元未到，$`S_B = 450`$）并把 $`\text{ch}(A \to B)`$ 标为空集。几毫秒后 100 美元迟到，录像早已结束，全局总额跌成 $`400 + 450 + 50 = 900`$ 美元，100 美元不翼而飞。
- **反例 B（后快照消息跑得比 Marker 快 → 凭空印钞）**：$`A`$ 自拍 $`S_A = 500`$ 并发出 `Marker` 后，又追加转出 200 美元给 $`B`$。若 200 美元超车抢在 `Marker` 之前冲进 $`B`$ 完成入款（$`B`$ 涨到 700 美元），随后 `Marker` 才触发 $`B`$ 自拍 $`S_B = 700`$。快照合计 $`500 + 700 = 1200`$ 美元，切出典型的「有果无因」非法状态。

为了在非 FIFO 网络补齐短板，学界在随后八年给出两套经典解法：

1. **Lai-Yang 着色算法（1987）**[[3]](https://doi.org/10.1016/0020-0190%2887%2990125-6)：Ten H. Lai 与 Tao H. Yang 直接取消独立控制帧，改成给所有进程和业务消息涂色。初始进程全是白色（未快照），发出的消息顺带打 1 bit 白色标记；发起快照后进程把自己刷成红色（已快照），此后消息全打红色标记。一旦白色进程收到红色消息，哪怕没收到任何控制指令，也必须立刻先原地自拍并刷红，再处理这条红消息——彻底封死反例 B。至于跨越切面的在途白消息（白发红收），原版方案要求各进程保存完整白消息收发历史并做集合差 $`\text{SentWhite}_{P \to Q} \setminus \text{RecvWhite}_{P \to Q}`$，摆脱了 FIFO 却背上了沉重的历史内存开销。
2. **Mattern 向量计数算法（1993）**[[4]](https://doi.org/10.1006/jpdc.1993.1075)：Friedemann Mattern 指出，既然红进程天然能认出每一条晚到的白消息，只需知道「全网还剩几条白消息在半空飘着」就能安全收尾。每个进程只需维护极小的整数向量计数器（发一条白消息加 1，收一条减 1），借轻量控制波把各进程向量相加，所有通道收发差值归零即宣告在途白消息全部截获。这一算法也成为并行离散事件仿真计算全局虚拟时间（GVT）的基石。

---

## 三、三十年后的惊人复活：Apache Flink ABS、反压卡死与非对齐快照的螺旋回归

2010 年代初，实时风控、广告计费与交易大盘要求系统在毫秒至秒级持续吞吐无界数据流（Unbounded Stream）。早期流计算先驱 Apache Storm（SIGMOD 2014）[[17]](https://doi.org/10.1145/2588555.2595641) 发明了精妙的 Acker 异或树：每个根元组生成 64 位随机 ID，下游每派生或确认一个子元组就与主值按位异或（XOR），靠 $`x \oplus x = 0`$ 仅用 20 字节内存就能追踪整棵派生树是否完成。但这套机制仅保 At-Least-Once，面对上百 GB 的有状态算子（如大窗口聚合、双流 Join）无能为力；补丁 Trident 退回微批强序事务，要求状态库按严格递增批号串行提交，在大规模并行作业下迅速撞上吞吐天花板。

怎么让每秒吞吐千万条记录、挂着上百 GB 状态的流作业，在不中断流水线的前提下低开销拍出一致检查点？

### 3.1 ABS（Asynchronous Barrier Snapshotting）：给 Chandy-Lamport 做减法

2015 年，Paris Carbone、Gyula Fóra、Stephan Ewen 等人在论文《Lightweight Asynchronous Snapshots for Distributed Dataflows》[[6]](https://arxiv.org/abs/1506.08603) 及随后的 PVLDB 2017 长文《State Management in Apache Flink》[[7]](https://doi.org/10.14778/3137765.3137777) 中，亮出了 Apache Flink 的核心武器——异步屏障快照（ABS）。

ABS 对 1985 年 Chandy-Lamport 算法做了两刀精准的工程裁剪：

1. **流计算图多为有向无环图（DAG）**：不必由任意节点触发快照，统一由中心协调器（JobManager 的 Checkpoint Coordinator）定期向所有数据源算子（Source）同步注入轻量标记 Checkpoint Barrier（检查点屏障），携单调快照号 $`n`$ 与普通记录共乘 TCP FIFO 管道顺流而下。
2. **用「屏障对齐（Barrier Alignment）」换取「零通道状态存储」**：当多输入算子从快通道 $`c_1`$ 率先收到 `Barrier #n` 时，它不像 1985 年原版那样边消费边录慢通道，而是暂时阻塞不再消费 $`c_1`$ 后续到达的记录（先缓存在输入缓冲池里），专心把慢通道 $`c_2, c_3`$ 排在屏障前的老数据消化完，直到所有输入通道的 `Barrier #n` 齐聚一堂。

屏障对齐瞬间产生了魔术效果：所有属于快照 $`n`$ 的记录均已消化进本地状态，属于 $`n+1`$ 的记录全被挡在屏障后，全部通道在途状态自然归零（$`\text{ch} = \emptyset`$）。算子只需触发本地状态异步快照（内存状态走写时复制，超大 RocksDB 状态走增量 SSTable 硬链接，同步阶段仅几毫秒，上传 HDFS/S3 全由后台异步完成），随即广播 `Barrier #n` 并解除 $`c_1`$ 阻塞继续全速运转[[7]](https://doi.org/10.14778/3137765.3137777)。若作业只需 At-Least-Once，则可关闭对齐，允许等待期间照常消费快通道，故障恢复时重放一遍多算的记录即可。

### 3.2 致命阿喀琉斯之踵：当对齐屏障撞上生产反压

ABS 对齐快照在通畅网络里快照体积极小、吞吐开销微乎其微，可一旦落进真实生产集群，立刻撞上了致命的阿喀琉斯之踵——反压（Backpressure）[[8]](https://flink.apache.org/2020/10/15/from-aligned-to-unaligned-checkpoints-part-1.html)[[9]](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/checkpointing_under_backpressure/)。

症结恰恰在于 Barrier 与普通数据同乘一列 FIFO 火车。一旦下游数据库抖动或某个热点 Key 发生数据倾斜，下游输入缓冲池迅速打满，信用流控（Credit-based Flow Control）逐级向上游传导反压，沿途网络队列全塞满待处理的在途数据。此时注入的 `Barrier #7` 绝不能插队，只能排在几百兆积压数据末尾龟速爬行；而通畅分支先到的屏障又触发对齐暂停消费，把局部反压放大成全图拥堵。监控指标上 Start Delay（屏障排队进算子耗时）和 Alignment Duration（等待屏障对齐耗时）从毫秒飙到十几分钟，直至超过 `checkpointTimeout` 连续失败。最惨的是，一旦在反压风暴里发生机器崩溃，作业只能回滚到几小时前的老快照重拉海量历史数据，把下游彻底压垮。

### 3.3 Flink 1.11 非对齐快照与 Buffer Debloating：三十五年的螺旋完整链路

2020 年，Arvid Heise 与 Stephan Ewen 在 Flink 1.11（并在 1.12 完善）推出非对齐快照（Unaligned Checkpoints）[[8]](https://flink.apache.org/2020/10/15/from-aligned-to-unaligned-checkpoints-part-1.html)[[9]](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/checkpointing_under_backpressure/)：既然死等对齐会把快照拖死，那就让屏障直接插队，把被越过的在途缓冲全部存进快照。

流程分四步：第一，任一输入通道缓冲区出现 `Barrier #n` 时，它立刻跳跃越过当前输入与输出缓冲里积压的全部记录，第一时间塞到输出队列最前端发往下一跳；第二，算子瞬间把本地状态加上刚才被越过的输入/输出在途缓冲记录打包交给异步线程落盘；第三，算子完全不暂停消费，对尚未见到 `Barrier #n` 的慢通道，在慢屏障抵达前持续将后续流进的越界记录追加写进通道快照；第四，待全部慢通道的 `Barrier #n` 抵达后封存收官。

对照第二节的三步法则，历史完成了一次令人拍案叫绝的螺旋完整链路：2015 年 Flink ABS 为省通道存储发明了屏障对齐，2020 年为扛生产反压又亲手把在途通道缓冲请回快照里，绕了一圈整整三十五年，几乎原样回归了 1985 年完整的 Chandy-Lamport 算法。

非对齐快照同样带着明码标价的代价[[9]](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/checkpointing_under_backpressure/)：反压越重，在途缓冲越大，快照体积与远端存储写 I/O 成倍膨胀；它还要求 `EXACTLY_ONCE` 模式且并发快照上限为 1，也无法打断单条输入记录的内部执行（例如一条输入触发 `flatMap` 炸出海量输出时仍会阻塞等待缓冲）。因此 Flink 1.14 补上了两枚务实配套阀：
- **Buffer Debloating（缓冲去膨胀）**：开启 `taskmanager.network.memory.buffer-debloat.enabled: true` 后，运行时按吞吐动态收缩网络缓冲容量，把单通道在途数据压到几百毫秒消费量，既加速对齐屏障通行，也大幅瘦身非对齐快照体积。
- **自适应超时降级（Aligned Checkpoint Timeout）**：每次快照默认以轻量的对齐模式启动，仅当 Start Delay 或对齐等待超过阈值时才在运行中自动切换成非对齐救急——平时享对齐之轻，反压时借非对齐之韧。

![Flink 对齐屏障反压卡死 vs 非对齐屏障在途缓冲落盘](assets/16-snapshots-streaming/fig-03.svg)

---

## 四、时间之谜与水位线：Google MillWheel 与 Dataflow 模型如何驯服乱序流

快照解决了机器宕机丢状态的问题，但线上还有一头天天见面的拦路虎：乱序与迟到数据（Out-of-Order & Late Data）。

设想一款全球手游实时营收大盘（`【示意】`），按每 5 分钟统计玩家充值，如窗口 `[12:00, 12:05)`。一位玩家 12:03 在地铁进站前一秒点下充值确认，手机瞬间断网；12:08 驶出隧道才补传这条带时间戳 `12:03` 的记录。若按服务端收到日志的墙钟——处理时间（Processing Time）——划窗口，这笔钱会被算错进 `[12:05, 12:10)`，一旦队列积压重放，实时曲线直接扭曲变形。可如果按真实发生时刻——事件时间（Event Time）——划窗口，当墙钟走到 12:05:00 时，引擎永远不知道地球另一端是不是还有一台在隧道里的手机，会在十分钟后补传一条 `12:03` 的记录。

2013 年之前，业界的妥协叫 Lambda 架构：流链路用处理时间算个近似值应付大盘，离线批处理每晚重扫全天日志覆盖修正。维护两套代码且口径天天打架，折磨了一代数据工程师。

### 4.1 MillWheel 的低水位线公式与单调时间约定

真正终结这场混乱的，是 Google 接连抛出的两篇奠基论文——MillWheel（PVLDB 2013）[[11]](https://doi.org/10.14778/2536222.2536229) 与 The Dataflow Model（PVLDB 2015）[[12]](https://doi.org/10.14778/2824032.2824076)。

MillWheel 首次在互联网规模的生产流引擎里，将「数据收齐进度」形式化为全图传播的单调时间下界——低水位线（Low Watermark）[[11]](https://doi.org/10.14778/2536222.2536229)。对计算图里任意算子 $`A`$，其低水位线 $`W(A)`$ 满足递归最小值公式：

$$W(A) = \min\Big(\text{oldest work in } A,\; \min_{C \in \text{inputs}(A)} W(C)\Big)$$

算子 $`A`$ 对外宣称的水位线绝不能超过自己手里尚未处理完的最老记录时间，也绝不能超过任意上游支流汇报的最低水位线。这条公式立刻引出一个高频线上暗坑——空闲分区锁死水位线（Idle Partition Stall）：若 Kafka Topic 有 16 个分区，15 个分区跑到 12:10，唯独冷门的第 16 分区半小时零流量停在 11:40，套进 $`\min`$ 公式后下游全局水位线会被死死冻在 11:40，所有窗口全部停止触发直到内存耗尽。因此现代引擎必须配置空闲源检测（Idleness Detection），超时无流量时暂时将该分区移出最小值计算。

MillWheel 同时划清了两种水位线的本质区别：
- **完美水位线（Perfect Watermark）**：输入源拥有全知视角（如静态离线文件或严格单调单分区日志），保证绝无晚于水位线的迟到记录。
- **启发式水位线（Heuristic Watermark）**：面对移动端断网与跨洲抖动，只能基于乱序分布估算（典型如 $`W = \max(\text{eventTimeSeen}) - \Delta_{\text{lag}}`$）。启发式水位线本质上是在完整度与输出延迟间明码标价：$`\Delta_{\text{lag}}`$ 设短则出数快但迟到多，设长则精准但大盘延迟高。

### 4.2 Dataflow 四维模型：把 What / Where / When / How 彻底解耦

既然启发式水位线总会猜错，2015 年 Tyler Akidau 等人在《The Dataflow Model》（后演化为 Apache Beam 内核思想）[[12]](https://doi.org/10.14778/2824032.2824076) 中提出四维正交抽象，把批处理与流处理彻底统一：

1. **What（算什么）**：纯业务逻辑变换（`Sum`、`Join`、`TopK`），不耦合时间推进。
2. **Where（在事件时间哪里切分）**：滚动窗口（Tumbling）、滑动窗口（Sliding）以及按用户静默间隙动态合并的会话窗口（Session Window）。
3. **When（在处理时间何时输出）**：由 Watermark 与 Trigger（触发器）联手控制——水位线未到可先按处理时间吐出「早期推测值」让大盘跳动；水位线跨过窗口末端时吐出「准点基准值」；随后在 Allowed Lateness（允许迟到宽限期）内收到迟到事件，继续触发「迟到修正值」。
4. **How（多次修正如何衔接）**：支持 Discarding（仅发增量）、Accumulating（发累计全值）与 Accumulating & Retracting（先发负向撤回冲销旧值再发新值，防止下游二级聚合重复累加）。

而超过 `Watermark + Allowed Lateness` 的远古迟到记录，窗口状态已清理以防内存无限膨胀，引擎可将其路由进 Side Output（侧输出旁路）落冷盘留档，交给离线对账备用保障。正确性、延迟与内存成本自此变成三个独立可调的工程旋钮。

![事件时间、处理时间与 Watermark：在乱序洪流里何时敲定窗口](assets/16-snapshots-streaming/fig-04.svg)

---

## 五、戳破「Exactly-Once」神话：为什么物理投递不可能，工业界如何靠 2PC 与幂等合成 Effectively-Once

几乎所有流处理和消息中间件的宣传首页都挂着「端到端 Exactly-Once」。但在分布式系统里，「Exactly-Once Delivery（精确一次投递）」本身就是一个违背物理规律的伪命题。

### 5.1 为什么物理层不存在 Exactly-Once 投递

回到两将军问题与 FLP 不可能性边界[[5]](https://doi.org/10.1145/3149.214121)（详见 [DIST-03｜不可能三角与现实边界](./03-flp-cap-pacelc.md)）。发件人 $`S`$ 经异步不可靠网络向收件人 $`R`$ 发送扣款请求，迟迟收不到 ACK。对 $`S`$ 而言，「请求包半路丢了」与「$`R`$ 早已扣款但 ACK 半路丢了或 $`R`$ 刚扣完就断电」在观测上完全不可区分。于是传输层只有两个诚实选项：不重试得到 At-Most-Once（不重但可能丢），超时重试得到 At-Least-Once（不丢但必有重复）。物理网线上绝不存在「恰好投递一次」。

工业界真正交付的叫做 Effectively-Once（等效精确一次状态语义）：消息在网络上完全可以重发三次、故障恢复后也完全可以重算两遍，但系统凭借一致快照、去重或事务提交，确保其对内部状态与外部存储产生的可观测副作用与恰好处理一次完全等价。

### 5.2 端到端精确一次的三重约定与 2PC Sink 状态机

要做到端到端等效精确一次，单靠引擎内部拍快照远远不够，必须同时焊死三段约定[[10]](https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink/)：

1. **可重放数据源（Replayable Source）**：支持按确定性位点回拨重读（如 Kafka Partition Offset、文件字节偏移）。裸 UDP 或不可重放的实时套接字绝无可能实现端到端精确一次。
2. **一致快照计算引擎（Consistent Internal State）**：ABS 屏障或微批 WAL 将 Source 消费位点与算子聚合状态原子绑定在同一个一致切面上。
3. **外部落库原子化（Idempotent or Transactional Sink）**：两条工程正道——
   - **路径 A：幂等写入（Idempotent Sink）**。用确定性主键（如 `(window_end, account_id)`）向 KV、关系库或 Delta/Iceberg 表做 UPSERT 覆盖。重启重放只会导致相同主键覆写相同结果，零分布式事务、延迟最低，局限在于不适用于无法覆写的纯追加流。
   - **路径 B：快照驱动的两阶段提交（2PC Sink）**[[10]](https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink/)。面向 Kafka 0.11+ 或事务型外部库，Flink 1.4 的 `TwoPhaseCommitSinkFunction` 将经典 2PC（见 [DIST-12｜原子提交的宿命](./12-2pc-3pc-xa.md)）精密嫁接在 Checkpoint 屏障上：
     - 阶段 1（开启事务写入）：Epoch $`N`$ 开启外部事务 $`T_N`$，持续写入未决数据。
     - 阶段 2（Pre-Commit 预提交）：`Barrier #N` 抵达 Sink，立刻刷盘冻结 $`T_N`$，将事务句柄写进 Sink 快照状态，并顺手开启新事务 $`T_{N+1}`$ 承接后续流量。
     - 阶段 3（Notify & Commit 正式提交）：待 JobManager 收齐整张计算图全部并行子任务的快照成功回执，广播 `notifyCheckpointComplete(N)`，Sink 正式向外部系统发起 `commit(T_N)`，结果原子可见。
     - 故障双线保护机制：阶段 2 完成前任意算子崩溃，全局回滚快照 $`N-1`$ 并 Abort 未决事务 $`T_N`$；阶段 3 之后即便 Sink 在 Commit 途中崩溃，也绝不允许回滚已全局确认的快照 $`N`$，重启后必须从快照读回事务句柄执行幂等补交，直至外部确认。

![端到端精确一次的真实面目：Checkpoint 屏障驱动的 2PC Sink 状态机](assets/16-snapshots-streaming/fig-05.svg)

### 5.3 2PC 精确一次的三笔隐蔽运维税

线上盲目一键开启 Kafka 2PC Exactly-Once，最常在三个暗礁翻船[[10]](https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink/)：
1. **下游漏配 `read_committed`**：Kafka 消费者默认 `read_uncommitted`，忘了改配置就会提前把阶段 1 写进未决事务、稍后被 Abort 的脏数据一把读走，2PC 彻底白开。
2. **可见性延迟锁死在快照周期**：开启 `read_committed` 后，下游在 `commit(T_N)` 完成前一个字节都读不到。算子内部哪怕只要 2 毫秒，快照间隔设 60 秒，端到端可见性延迟就铁定不低于 60 秒；把快照缩到 1 秒又会把大 RocksDB 的磁盘与小文件打爆。
3. **外部事务超时静默丢数**：Kafka Broker 默认 `transaction.max.timeout.ms` 为 15 分钟。若作业在 `preCommit(T_N)` 后宕机且 20 分钟才恢复，Broker 早已超时强制 Abort 回收了 $`T_N`$。作业重启后带着已推进到快照 $`N`$ 的 Source 位移去补交 $`T_N`$，却发现事务灰飞烟灭，整批 Epoch $`N`$ 数据永久蒸发。因此外部事务超时必须严格大于「最大快照间隔 + 故障最大恢复时长」。

---

## 六、工业实现差异：六大流处理引擎如何把快照与精确一次改出截然不同的路线

面对同一道「一致快照 + 乱序时间 + 精确一次」命题，不同商业基因与基础设施核心催生出了六条截然不同的工业源码路线：

| 工业系统 / 架构路线 | 容错与全局快照核心机制 | 时间与乱序模型 | 端到端精确一次实现路径 | 核心工程代价与失效边界 |
|---|---|---|---|---|
| **Apache Flink**（ABS 异步屏障）[[6]](https://arxiv.org/abs/1506.08603)[[7]](https://doi.org/10.14778/3137765.3137777)[[9]](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/checkpointing_under_backpressure/) | 源端周期注入 Barrier 沿 DAG 传播；对齐模式省通道状态、RocksDB 增量落盘；Flink 1.11 非对齐模式插队录在途缓冲，1.14 配 Buffer Debloating | 一等 Event Time + 启发式/自定义 Watermark + Allowed Lateness + Side Output | 可重放 Source + 一致快照 + 2PC Sink（`TwoPhaseCommitSinkFunction`）或幂等写入 | 对齐模式怕重度反压卡超时；非对齐模式怕远端存储写 I/O 打爆；2PC 下可见延迟不低于快照周期且怕外部事务超时 |
| **Apache Spark Structured Streaming**（微批确定性重算）[[13]](https://doi.org/10.1145/2517349.2522737)[[14]](https://doi.org/10.1145/3183713.3190664)[[15]](https://spark.apache.org/docs/latest/structured-streaming-programming-guide.html) | 默认微批引擎将无界流切成小 Batch；Driver 先写 Offset WAL 锁死本批区间，状态存版本化 HDFS/S3 StateStore；Spark 4.1+ 增 Real-time Mode | 支持 Event Time 与单调 Watermark，按微批边界统一推进状态淘汰 | 批级确定性血缘重算 + 幂等事务 Sink（如 Delta Lake / Iceberg 按 `batchId` 原子去重） | 默认微批受调度开销制约，端到端延迟常在百毫秒至数秒级；不适合超细粒度逐事件毫秒级状态机 |
| **Apache Kafka Streams EOS**（去中心化事务日志）[[16]](https://doi.org/10.1145/3448016.3457556) | **无全局协调快照**；每条 Task 本地 RocksDB 变更实时镜像到 Kafka 压缩 Changelog Topic，故障重放日志恢复状态 | 支持 Event Time / Processing Time + 窗口宽限期（Grace Period） | 单笔 Kafka 事务（`exactly_once_v2`）将消费位移 + 状态 Changelog + 输出消息原子提交，靠单调 Epoch 驱逐僵尸实例 | 极度轻量、零独立计算集群，但严格限定在 **Kafka-to-Kafka 完整链路**；一旦直写外部关系库立刻丧失原子性 |
| **Google Cloud Dataflow / MillWheel**（逐键强一致持久化）[[11]](https://doi.org/10.14778/2536222.2536229)[[12]](https://doi.org/10.14778/2824032.2824076) | **无全局同步屏障**；按 Key 分片，每条记录更新状态、生产下游消息与唯一 ID 去重表，在单事务内原子持久化到强一致存储（Bigtable/Spanner） | 现代流式时间模型鼻祖：Dataflow 四维正交模型（What/Where/When/How）+ 分布式低水位线 | 逐条持久化 + Bloom 过滤加速的唯一记录 ID 幂等去重 + 单主租约令牌（Sequencer Token）防僵尸写 | 彻底免疫全局反压卡快照，扩缩容弹性极佳；但每条记录走强一致远端存储写盘，I/O 放大与单条成本高于纯内存屏障 |
| **RisingWave**（云原生存算分离屏障库）[[18]](https://docs.risingwave.com/reference/fault-tolerance)[[19]](https://docs.risingwave.com/reference/data-persistence) | 直接采用 Chandy-Lamport 屏障快照（默认 `barrier_interval_ms=1000`、`checkpoint_frequency=1`），脏状态增量直刷对象存储 S3/GCS（Hummock） | 内置 SQL Watermark 与增量物化视图维护；所有读查询锚定最新已完成快照保证跨表一致性 | Epoch 级原子快照 + 下游 Sink Decoupling 批提交（默认每 10 个快照）；故障重启只需秒级挂接 S3 元数据 | 摆脱本地盘超大 RocksDB 重建噩梦、扩缩容快；但高吞吐持续写入强依赖对象存储远程压缩（Remote Compaction）带宽 |
| **Apache Storm / Trident**（早期参照系）[[17]](https://doi.org/10.1145/2588555.2595641) | 原生 Storm 用 64 位 XOR 异或树（Acker）追踪元组血缘（仅 At-Least-Once）；Trident 退回微批，靠单调 TxID 强序提交 | 早期仅依赖处理时间，缺少原生一等 Watermark 与复杂乱序撤回能力 | Trident 要求所有状态更新按批号严格串行提交，借单调 TxID 拦截重放 | 历史先驱；原生无一致状态快照，Trident 强序提交锁死并行扩展性，新项目已普遍迁离 |

![六大工业流处理系统容错与精确一次实现对照矩阵](assets/16-snapshots-streaming/fig-06.svg)

### 6.1 为什么 Spark Structured Streaming 故意绕开 Chandy-Lamport

Spark 团队从 2013 年的 DStreams（SOSP 2013）[[13]](https://doi.org/10.1145/2517349.2522737) 一路演进到 2018 年的 Structured Streaming（SIGMOD 2018）[[14]](https://doi.org/10.1145/3183713.3190664)，在默认引擎里刻意不用常驻连接上的屏障对齐，而是把流抽象成持续追加的无界表，走微批确定性重算路线：Driver 在每批启动前只往 Offset WAL 写几百字节锁死偏移量区间，状态按批号存进版本化存储，故障只需重跑同一批次即可算出分毫不差的结果。这套设计天然免疫「屏障堵在网络队列」的反压难题（上一批没算完下一批根本不启动，限流只需调 `maxOffsetsPerTrigger`），再配上 Delta Lake 或 Apache Iceberg 按 `batchId` 原子去重，连 2PC 协调器都省了。代价则是微批调度带来百毫秒至秒级延迟下限；直到较新的 Spark 4.1+ 推出面向长驻任务的 Real-time Mode[[15]](https://spark.apache.org/docs/latest/structured-streaming-programming-guide.html)，Spark 才开始向毫秒级连续流领地发起进攻。

### 6.2 Kafka Streams EOS：放弃中心协调，把状态与位移绑进同一笔 Broker 事务

Guozhang Wang 等人在 ACM SIGMOD 2021 的论文[[16]](https://doi.org/10.1145/3448016.3457556) 中展示了另一条极其精巧的去中心化路线：Kafka Streams 作为轻量嵌入式库直接跑在业务微服务进程里，没有中心快照协调器。每个 Task 的本地 RocksDB 变更实时镜像到 Kafka 压缩 Changelog Topic，每隔约 100 毫秒直接用一笔 Kafka 原生事务（`exactly_once_v2`）将「输出主题消息 + 状态 Changelog 增量 + 上游消费位移」原子提交，并用单调递增的 Producer Epoch 令牌（与 [DIST-14](./14-locks-leases-fencing.md) 的 Fencing Token 同源）当场抛出 `ProducerFencedException` 处决网络分区产生的僵尸实例。它省掉了整套独立流计算集群，唯一边界是严格止步于 Kafka-to-Kafka 完整链路——一旦中间直写外部数据库，事务原子性立刻失效。

### 6.3 Google MillWheel 与 RisingWave：重存储无屏障 vs 云原生对象存储高频屏障

另外两家代表把杠杆撬向了两个极端：
- **MillWheel / Cloud Dataflow**[[11]](https://doi.org/10.14778/2536222.2536229) 依仗底层 Bigtable 与 Spanner 的强一致事务能力，干脆取消全局屏障，按 Key 把用户状态、下游待发消息与 Bloom 过滤加速的唯一记录 ID 去重表打包进单行强一致事务原子落盘，并用单主租约防僵尸写。一台慢节点绝不会拖垮全图快照，代价则是每条记录写远端强一致存储的硬件 I/O 成本更高。
- **RisingWave**[[18]](https://docs.risingwave.com/reference/fault-tolerance)[[19]](https://docs.risingwave.com/reference/data-persistence) 保留 Chandy-Lamport 屏障（默认 `barrier_interval_ms = 1000`、`checkpoint_frequency = 1`），却将状态引擎 Hummock 彻底存算分离：计算节点只缓存热数据与脏页，每 1 秒屏障扫过即增量刷盘到共享对象存储 S3/GCS，远程压缩节点后台整理 SSTable。由此外部 SQL 读请求直接锚定最新已完成快照实现跨表强一致，计算节点故障重启只需秒级挂接 S3 元数据即可恢复，彻底告别本地 SSD 搬运数百 GB RocksDB 文件的运维噩梦。

---

## 七、选型与取舍：什么时候该上精确一次，什么时候该果断降级

真实工程里最贵的弯路，往往源自把「精确一次」当成不问代价的政治正确。很多团队花几周调通了 2PC Sink 并承受高延迟与事务超时风险，回头才发现下游表本来就有业务主键，一条幂等 UPSERT 五分钟就能解决。

![流式容错与精确一次架构选型决策树](assets/16-snapshots-streaming/fig-07.svg)

### 7.1 四道落地决策闸门

1. **第一闸（业务语义底线）**：广告近似去重、指标监控、日志入库，或下游支持确定性主键 UPSERT 的场景，果断选 At-Least-Once + 业务幂等写入，彻底避开 2PC 的可见性延迟与事务超时雷区；只有真实计费清结算或下游为纯追加且无去重能力的队列，才值得上端到端 2PC。
2. **第二闸（生态是否完整链路）**：纯粹的 Kafka 进、Kafka 出事件驱动微服务，优先 Kafka Streams EOS，省去一套独立集群；涉及多源 CDC、维表 Join、落湖仓或异构外部库，再引入专用流计算引擎。
3. **第三闸（延迟预算）**：延迟容忍在 5 秒到分钟级的近实时数仓 ETL 与湖仓同步，优选 Spark Structured Streaming 享受极简微批反压与流批代码复用；要求亚秒至百毫秒响应的复杂自定义大状态流选 Apache Flink，面向云原生 SQL 增量物化视图选 RisingWave，追求全托管免运维选 Google Cloud Dataflow。
4. **第四闸（反压与迟到保护机制）**：Flink 作业上线即配 Buffer Debloating 与 Aligned Checkpoint Timeout，平时走轻量对齐、极端反压自动切非对齐，但需提前确认远端 DFS/S3 写带宽未饱和[[9]](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/checkpointing_under_backpressure/)；所有 Event Time 窗口必须显式敲定乱序容忍度 $`\Delta_{\text{lag}}`$、空闲源检测超时与 Allowed Lateness 旁路去向。

### 7.2 容错模式与代价速查表

| 工程取舍项 | 推荐默认配置 | 何时切换备选方案 | 绝不能踩的红线 |
|---|---|---|---|
| **投递与落库语义** | At-Least-Once + 幂等主键 UPSERT | 下游无幂等键且为纯追加计费/账务流时，升级 2PC Sink | 引擎只开内部 Exactly-Once 却连普通非事务 HTTP/DB Sink，对外宣称端到端精确一次 |
| **Flink 快照模式** | 对齐快照 + Buffer Debloating + 超时降级非对齐 | 持续重度反压且远端快照存储写带宽充裕时，启用非对齐快照 | 远端 DFS/S3 已写满，仍盲目全量开启非对齐快照引发存储 I/O 雪崩 |
| **Kafka 2PC 超时设置** | `transaction.timeout.ms` 远大于最大快照周期 + 预期恢复时长 | 业务可接受下游业务键去重时，彻底弃用 2PC 换低延迟 | 保持过短超时且无告警，重启窗口内 Broker 强行回收预提交事务导致静默丢数 |
| **Watermark 与迟到** | 有界乱序启发式水位线 + 空闲源检测 + Allowed Lateness + Side Output | 离线补数或严格单调单分区源，可用完美水位线零等待 | 多分区源漏开空闲源检测，单个冷分区把整张计算图窗口彻底冻死 |

---

## 八、可运行仿真：用 Python 亲手验证 Chandy-Lamport 资金守恒与朴素快照漏算

仓库自带纯标准库零依赖仿真器 `tools/sim.py`，直接运行以下单条命令即可复现第二节的双向转账快照实验：

```bash
python3 tools/sim.py snapshot
```

终端输出如下确定性 JSON 结果：

```json
{
  "initial_total": 1000,
  "naive_no_channel_total": 900,
  "chandy_lamport_a_state": 400,
  "chandy_lamport_b_state": 550,
  "chandy_lamport_in_flight_b_to_a": 50,
  "chandy_lamport_total": 1000,
  "conservation_holds": true
}
```

逐项对照这组真实仿真数据：

1. **初始守恒基线（`initial_total = 1000`）**：账户 $`A`$ 与 $`B`$ 各持 500 美元，总额恒定 1000 美元。
2. **朴素无通道直拍翻车（`naive_no_channel_total = 900`）**：$`A`$ 扣出 100 美元发出转账、消息尚在途中时直拍 $`A = 400`$ 与 $`B = 500`$，漏掉在途通道消息，总额凭空蒸发 100 美元变成 900 美元。
3. **Chandy-Lamport 双向在途守恒（`400 + 550 + 50 = 1000`，`conservation_holds = true`）**：
   - `chandy_lamport_a_state = 400`：$`A`$ 转出 100 美元后立刻自拍并发出 `Marker`，同时开始录制入站通道 $`B \to A`$。
   - `chandy_lamport_b_state = 550`：严格 FIFO 保证 100 美元先于 `Marker` 抵达 $`B`$ 完成入款，期间 $`B`$ 又反手向 $`A`$ 转出 50 美元；当 `Marker` 抵达 $`B`$ 时，$`B`$ 本地快照恰好为 $`500 + 100 - 50 = 550`$ 美元，$`\text{ch}(A \to B) = 0`$。
   - `chandy_lamport_in_flight_b_to_a = 50`：$`B`$ 在见 `Marker` 前发出的 50 美元穿越切面，由 FIFO 保证先于回传 `Marker` 抵达 $`A`$，被正开着录像机的 $`A`$ 精准录进 `ch(B -> A) = 50`。
   - 汇总节点状态与在途通道：`chandy_lamport_total = 400 + 550 + 50 = 1000`，守恒断言 `conservation_holds` 为 `true`。

再顺手做一个反事实检验（`【示意】`）：若撤掉 FIFO 假设让 `Marker` 抢在 100 美元前到达 $`B`$，$`B`$ 拍下本地快照 $`500 - 50 = 450`$ 美元且将 $`\text{ch}(A \to B)`$ 标空，哪怕反向通道准确录下 50 美元，总额仍跌成 $`400 + 450 + 50 = 900`$ 美元。无论 1985 年原版协议还是今天的 Apache Flink 屏障引擎，点对点通道的严格 FIFO 保序都是不可动摇的底层承重墙。

---

## 参考文献

[1] K. Mani Chandy, Leslie Lamport, Distributed Snapshots: Determining Global States of Distributed Systems, ACM Transactions on Computer Systems (TOCS), Vol. 3, No. 1, 1985 [https://doi.org/10.1145/214451.214456](https://doi.org/10.1145/214451.214456)

[2] Leslie Lamport, Time, Clocks, and the Ordering of Events in a Distributed System, Communications of the ACM, Vol. 21, No. 7, 1978 [https://doi.org/10.1145/359545.359563](https://doi.org/10.1145/359545.359563)

[3] Ten H. Lai, Tao H. Yang, On Distributed Snapshots, Information Processing Letters, Vol. 25, No. 3, 1987 [https://doi.org/10.1016/0020-0190%2887%2990125-6](https://doi.org/10.1016/0020-0190%2887%2990125-6)

[4] Friedemann Mattern, Efficient Algorithms for Distributed Snapshots and Global Virtual Time Approximation, Journal of Parallel and Distributed Computing (JPDC), Vol. 18, No. 4, 1993 [https://doi.org/10.1006/jpdc.1993.1075](https://doi.org/10.1006/jpdc.1993.1075)

[5] Michael J. Fischer, Nancy A. Lynch, Michael S. Paterson, Impossibility of Distributed Consensus with One Faulty Process, Journal of the ACM (JACM), Vol. 32, No. 2, 1985 [https://doi.org/10.1145/3149.214121](https://doi.org/10.1145/3149.214121)

[6] Paris Carbone, Gyula Fóra, Stephan Ewen, Seif Haridi, Kostas Tzoumas, Lightweight Asynchronous Snapshots for Distributed Dataflows, arXiv:1506.08603, 2015 [https://arxiv.org/abs/1506.08603](https://arxiv.org/abs/1506.08603)

[7] Paris Carbone, Stephan Ewen, Gyula Fóra, Seif Haridi, Stefan Richter, Kostas Tzoumas, State Management in Apache Flink: Consistent Stateful Distributed Stream Processing, PVLDB, Vol. 10, No. 12, 2017 [https://doi.org/10.14778/3137765.3137777](https://doi.org/10.14778/3137765.3137777)

[8] Arvid Heise, Stephan Ewen, From Aligned to Unaligned Checkpoints - Part 1: Checkpoints, Alignment, and Backpressure, Apache Flink Blog, 2020 [https://flink.apache.org/2020/10/15/from-aligned-to-unaligned-checkpoints-part-1.html](https://flink.apache.org/2020/10/15/from-aligned-to-unaligned-checkpoints-part-1.html)

[9] Apache Flink Documentation, Checkpointing under Backpressure [https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/checkpointing_under_backpressure/](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/checkpointing_under_backpressure/)

[10] Piotr Nowojski, Mike Winters, An Overview of End-to-End Exactly-Once Processing in Apache Flink (with Apache Kafka, too!), Apache Flink Blog, 2018 [https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink/](https://flink.apache.org/2018/02/28/an-overview-of-end-to-end-exactly-once-processing-in-apache-flink/)

[11] Tyler Akidau, Alex Balikov, Kaya Bekiroğlu, Slava Chernyak, Josh Haberman, Reuven Lax, Sam McVeety, Daniel Mills, Paul Nordstrom, Sam Whittle, MillWheel: Fault-Tolerant Stream Processing at Internet Scale, PVLDB, Vol. 6, No. 11, 2013 [https://doi.org/10.14778/2536222.2536229](https://doi.org/10.14778/2536222.2536229)

[12] Tyler Akidau, Robert Bradshaw, Craig Chambers, Slava Chernyak, Rafael J. Fernández-Moctezuma, Reuven Lax, Sam McVeety, Daniel Mills, Frances Perry, Eric Schmidt, Sam Whittle, The Dataflow Model: A Practical Approach to Balancing Correctness, Latency, and Cost in Massive-Scale, Unbounded, Out-of-Order Data Processing, PVLDB, Vol. 8, No. 12, 2015 [https://doi.org/10.14778/2824032.2824076](https://doi.org/10.14778/2824032.2824076)

[13] Matei Zaharia, Tathagata Das, Haoyuan Li, Timothy Hunter, Scott Shenker, Ion Stoica, Discretized Streams: Fault-Tolerant Streaming Computation at Scale, ACM SOSP 2013 [https://doi.org/10.1145/2517349.2522737](https://doi.org/10.1145/2517349.2522737)

[14] Michael Armbrust, Tathagata Das, Joseph Torres, Burak Yavuz, Shixiong Zhu, Reynold Xin, Ali Ghodsi, Ion Stoica, Matei Zaharia, Structured Streaming: A Declarative API for Real-Time Applications in Apache Spark, ACM SIGMOD 2018 [https://doi.org/10.1145/3183713.3190664](https://doi.org/10.1145/3183713.3190664)

[15] Apache Spark Documentation, Structured Streaming Programming Guide [https://spark.apache.org/docs/latest/structured-streaming-programming-guide.html](https://spark.apache.org/docs/latest/structured-streaming-programming-guide.html)

[16] Guozhang Wang, Lei Chen, Ayusman Dikshit, Jason Gustafson, Bo-Shoe Chen, Matthias Sax, John Roesler, Sophie Blee-Goldman, Bruno Cadonna, Apurva Mehta, Varun Madan, Jun Rao, Consistency and Completeness: Rethinking Distributed Stream Processing in Apache Kafka, ACM SIGMOD 2021 [https://doi.org/10.1145/3448016.3457556](https://doi.org/10.1145/3448016.3457556)

[17] Ankit Toshniwal et al., Storm@twitter, ACM SIGMOD 2014 [https://doi.org/10.1145/2588555.2595641](https://doi.org/10.1145/2588555.2595641)

[18] RisingWave Documentation, Fault Tolerance [https://docs.risingwave.com/reference/fault-tolerance](https://docs.risingwave.com/reference/fault-tolerance)

[19] RisingWave Documentation, Data Persistence [https://docs.risingwave.com/reference/data-persistence](https://docs.risingwave.com/reference/data-persistence)

---

[目录](./README.md) · [回看：DIST-01 时间、偏序与因果](./01-time-and-order.md) · [回看：DIST-12 原子提交的宿命](./12-2pc-3pc-xa.md)
