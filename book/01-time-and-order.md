# DIST-01｜时间与不可能｜时间、偏序与因果：从 Lamport 时钟到向量时钟

> 物理世界里两块主板上的石英晶振永远不可能绝对同步，靠墙钟时间戳去排先后，轻则把回复排在提问前面，重则在无主存储里悄悄吞掉用户的最新写入。读完本章，你能从狭义相对论的光锥直觉一路打通 Lamport 逻辑时钟、向量时钟、点状版本向量（DVV）与区间树时钟（ITC）的演进脉络，并在架构评审时准确判断什么时候该上全序授时（TSO / HLC）、什么时候必须用 DVV 保留并发分支，以及什么时候才能放心使用物理时间戳 LWW。

## 核心结论

- **没有共享物理时钟时，时间只能由因果定义**：两台独立服务器之间的墙钟偏差与 NTP 阶跃校时无法彻底消除，物理时间戳只适合做粗粒度日志索引，绝不能直接充当分布式并发事件的先后裁判。
- **Lamport 时钟只能单向保序，分不清因果与并发**：标量逻辑时钟严格满足 $`a \to b \Rightarrow C(a) < C(b)`$，但反过来看到 $`C(a) < C(b)`$ 时，你无从判断 $`a`$ 是 $`b`$ 的原因，还是两者根本毫不相干的并发事件；借节点 ID 打破平局得到的全序也只是人为线性化，并非物理真实先后。
- **向量时钟补齐双向等价，但撞上了 $`\Omega(N)`$ 空间硬墙**：Fidge 与 Mattern 提出的向量时钟实现了 $`a \to b \iff VC(a) < VC(b)`$ 的精准判别，可 Charron-Bost 在 1991 年从数学上证明，要完整保留 $`N`$ 个参与者的任意并发关系，时钟维度至少是 $`N`$，想靠压缩编码突破线性空间在理论上行不通。
- **Dynamo 的教训逼出 Riak DVV**：把百万级客户端 ID 塞进向量时钟会导致元数据比业务值还大，强行按条数截断又会破坏偏序传递性、诱发旧值复活与伪冲突；Riak 采纳的点状版本向量（DVV）把记账主体迁回固定数量的存储副本，拆出「因果上下文 + 单点 Dot」，才在 $`O(\text{副本数})`$ 空间里堵死了并发写互相覆盖的漏洞。
- **工业界在时间与定序上已分化出三条清晰路线**：强一致事务库选择单调全序或混合时钟（TiDB PD TSO、CockroachDB HLC）；高可用多主存储用 DVV 配合 CRDT 或应用层合并显式收敛冲突（Riak KV）；追求极简吞吐的宽列存储则豪赌物理时间戳 LWW（Apache Cassandra），以接受钟偏静默丢写为代价换取零兄弟版本开销。

---

## 一块晶振引发的哲学危机：为什么物理手表在机房里会撒谎

把时钟同步问题摆在桌面之前，先看一个在分布式社交系统里真实上演过的尴尬画面（【示意】）：工程师甲在华东机房的 Node A 上发了一条帖子，内容是「生产库切主完成，别往老主写了」，Node A 本地时钟显示 `10:00:00.150`。消息跨越专线在 15 ms 后抵达华北机房的 Node B，工程师乙看到帖子立刻回了一句「收到，已停老主写入」，可 Node B 本地时钟显示的却是 `09:59:59.980`。

如果下游的消息流服务或者宽列数据库天真地按照每条记录附带的 `timestamp` 字段从小到大排序，第三位值班同事打开屏幕看到的聊天记录就会变成一场荒诞剧：

1. `09:59:59.980` 乙：收到，已停老主写入
2. `10:00:00.150` 甲：生产库切主完成，别往老主写了

这看起来像乙提前 170 ms 预知了未来。更要命的还在后头：如果这两条消息不是聊天记录，而是对同一条配置键 `primary_host` 的两次写入——Node A 先写了旧值 `v1`（时间戳 `.150`），Node B 读到 `v1` 后基于它改写出因果上更晚的新值 `v2`（时间戳 `.980`），而存储副本采用「时间戳大者胜出（Last-Write-Wins, LWW）」策略——那么副本对比 `.980 < .150` 之后，会面不改色地把因果上更晚的 `v2` 当成过期垃圾直接扔掉，连一行错误日志都不会打印。

![墙钟骗人与因果倒置：为什么两台机器不能靠“看手表”排先后](assets/01-time-and-order/fig-02.svg)

问题究竟出在哪里？并不一定是有人手欠改了系统时间。每台普通商用服务器主板上驱动实时时钟（RTC）的，都是一枚造价几美分的石英晶体振荡器。受切割工艺、老化程度和机柜温度波动影响，廉价晶振的典型漂移率在 $`10\text{ ppm}`$ 到 $`100\text{ ppm}`$ 之间（ppm 为百万分之一）。算一笔很直白的账本：$`100\text{ ppm}`$ 意味着每过 1 秒就可能偏出 100 微秒，一天 $`86{,}400`$ 秒下来，两台完全没做校准的服务器之间就能拉开超过 8.6 秒的差距；即便都在跑 NTP 校时，跨广域网或拥塞局域网的非对称往返延迟（去程 2 ms、回程 40 ms）也会直接把时钟拉偏十几毫秒，而一旦 NTP 守护进程发现偏差超过阈值（默认 128 ms）触发阶跃跳变（step），或者虚拟机热迁移、宿主机 CPU 过载暂停导致虚拟时钟停摆，本地 `CLOCK_REALTIME` 甚至会当场往回倒流。

我们在 [DIST-02](./02-physical-clocks-hlc.md) 里会专门拆解 NTP、PTP、原子钟、Google TrueTime 和混合逻辑时钟是如何死磕物理时钟误差的。但在 1970 年代中期，硬件团队连微秒级广域同步的影子都没见到，计算机科学家被迫正面回答一个更根本的问题：既然机房里根本不存在一块全宇宙共享的标准怀表，分布式系统还能不能谈「谁先发生、谁后发生」？

答案在 1978 年以一篇仅有八页纸的论文炸响了整个计算机科学界。

---

## 狭义相对论照进机房：Lamport 1978 与 Happens-Before 偏序

故事的导火索其实是一份鲜为人知的 ARPANET 备忘录。1975 年 1 月，Paul Johnson 和 Robert Thomas 发表了 RFC 677《重复数据库的维护》（*The Maintenance of Duplicate Databases*）[[3]](https://datatracker.ietf.org/doc/html/rfc677)。他们首次提出在分布式数据库复制算法里给每条更新消息盖上时间戳，再用时间戳大小决定多个副本上的更新顺序。这份笔记落到了当时还在 Massachusetts Computer Associates 工作的 Leslie Lamport 手里。

据 Lamport 后来在个人著作自传里回忆 [[2]](https://lamport.azurewebsites.net/pubs/pubs.html#time-clocks)，他年轻时对爱因斯坦的狭义相对论有着非常直观甚至「发自肺腑的（visceral）」理解。他只扫了一眼 Johnson 和 Thomas 的设计就立刻看出不对劲：两人的算法虽然想用时间戳维持副本一致，却没有严格定义「什么叫先发生」，结果允许出现明显违背因果关系的反常行为。

狭义相对论里最打破牛顿直觉的结论是什么？空间中相隔遥远的两个事件，并没有全宇宙统一的「同时」概念——不同参考系的观察者完全可能对「A 先还是 B 先」得出相反结论；宇宙中真正具有绝对不变性的，只有光锥之内的因果先后：只有当事件 $`e_1`$ 发出的光信号（或任何信息）来得及在 $`e_2`$ 发生前抵达 $`e_2`$，我们才能斩钉截铁地说 $`e_1`$ 发生在 $`e_2`$ 之前。落在彼此光锥之外的两个事件，不存在任何物理因果关联，它们就是并发的。

Lamport 把这套物理图景原封不动地搬进了分布式系统 [[1]](https://lamport.azurewebsites.net/pubs/time-clocks.pdf)。他彻底抛弃了物理墙钟，只把系统看成一组顺序执行事件的进程集合 $`\{P_1, P_2, \dots, P_n\}`$，进程间唯一能够互相施加影响的通道就是发送与接收消息。在此之上，他定义了一个流传半个世纪的二元关系——Happens-Before（先行发生），记作 $`\to`$，由三条朴素到令人发指的公理构成：

1. **同进程顺序**：如果事件 $`a`$ 和 $`b`$ 发生在同一个进程内部，且 $`a`$ 在 $`b`$ 之前执行，那么 $`a \to b`$。
2. **发先于收**：如果 $`a`$ 是一条消息的发送事件，$`b`$ 是同一条消息在另一进程上的接收事件，那么 $`a \to b`$。
3. **传递性**：如果 $`a \to b`$ 且 $`b \to c`$，那么 $`a \to c`$。

如果两个事件 $`a`$ 和 $`b`$ 既不满足 $`a \to b`$，也不满足 $`b \to a`$，Lamport 就称它们是并发的（concurrent），记作 $`a \parallel b`$。注意在离散时间线上，任何事件都不会先行于自己（反自反性 $`\neg(a \to a)`$），也不可能互为因果（反对称性），因此 $`\to`$ 在所有系统事件的集合上严格构成一个不可逆的严格偏序（Strict Partial Order）。

![从物理墙钟到因果结构：逻辑时钟四十年的四代演进](assets/01-time-and-order/fig-01.svg)

图灵奖得主 Jim Gray 后来有一次对 Lamport 开玩笑说，他听过学术界对这篇 1978 年论文的两种截然相反的评价：一半人觉得它太显而易见、近乎平庸（trivial），另一半人觉得它简直是天才手笔（brilliant）。Lamport 在自传里留下了一句教科书级别的冷幽默回应：「对于前一种评价我没法反驳，对于后一种评价我懒得反驳。」[[2]](https://lamport.azurewebsites.net/pubs/pubs.html#time-clocks) 他点破了真正的关键：一旦看透了分布式系统的本质是狭义相对论式的因果偏序，后面的一切推导水到渠成；可在这层窗户纸被捅破之前，包括 RFC 677 作者在内的一代工程师都在物理时钟的泥潭里打转。

### Lamport 标量逻辑时钟与它的“单行道”缺陷

有了抽象的偏序关系 $`\to`$，工程上怎么把它变成代码里可比较的数字？Lamport 给每个进程 $`P_i`$ 配了一个纯内存整数计数器 $`C_i`$（初始为 0），只需遵守两条时钟更新规则（论文中的 IR1 与 IR2）[[1]](https://lamport.azurewebsites.net/pubs/time-clocks.pdf)：

- **本地推进（IR1）**：进程 $`P_i`$ 每执行一个本地事件或发送消息之前，先将本地计数器加 1：$`C_i \leftarrow C_i + 1`$；若是发送消息 $`m`$，则在消息头里捎带当前时间戳 $`t_m = C_i`$。
- **接收校准（IR2）**：进程 $`P_j`$ 收到携有时间戳 $`t_m`$ 的消息 $`m`$ 时，先把本地计数器拨到两者较大值，再加 1 作为接收事件的时间戳：

$$C_j \leftarrow \max(C_j, t_m) + 1$$

仅凭这两行算术，就立刻严格满足时钟条件（Clock Condition）：

$$\forall a, b:\quad a \to b \implies C(a) < C(b)$$

证明几乎只有两步：同进程事件每步加 1，自然严格递增；跨进程消息发送时附带 $`C(a)`$，接收端取 $`\max(\cdot, C(a)) + 1`$，必然严格大于 $`C(a)`$；再由传递性一推到底，任何因果链上的时间戳都绝不可能倒挂。

而且 Lamport 还顺手干了一件影响深远的大事：只要把每个事件的时间戳扩充成二元组 $`(C(a), \text{pid}(a))`$，在标量值相等时用进程编号的大小打破平局，就可以把任意偏序扩展成一个所有节点都一致认可的全序关系（Total Order） $`\Rightarrow`$：

$$a \Rightarrow b \iff \big(C(a) < C(b)\big) \lor \big(C(a) = C(b) \land \text{pid}(a) < \text{pid}(b)\big)$$

凭借这个全序关系，Lamport 在 1978 年同一篇论文里给出了分布式互斥锁协议，并在文末顺势种下了整座分布式共识大厦的种子——复制状态机（State Machine Replication, SMR）：任何分布式服务都可以抽象成一个确定性状态机，只要所有副本按照相同的全序依次执行输入命令，它们就会步调一致地到达完全相同的状态 [[1]](https://lamport.azurewebsites.net/pubs/time-clocks.pdf)。不过当时他假设网络不丢包、节点不崩溃；把这套思路放进会宕机、会分区的真实机房里，就是后面 [DIST-04](./04-paxos-origins.md) 到 [DIST-07](./07-raft-in-industry.md) 的 Paxos 与 Raft 史诗了。

听起来几乎完美无缺？别急，Lamport 标量时钟藏着两颗足以让粗心工程师踩爆的暗雷。

第一颗暗雷是单向推导陷阱。时钟条件只是一条单行道：$`a \to b`$ 必然推出 $`C(a) < C(b)`$，但反过来，$`C(a) < C(b)`$ 根本推不出 $`a \to b`$。假设节点 C 闷头在本地连续做了两次毫无通信的内部计算，时钟一路跳到 `1` 和 `2`；与此同时节点 A 刚发了第一条消息，时钟是 `1`。你把两条日志摆在一起，看到 `C(A_send) = 1 < C(C_e2) = 2`，如果误以为 `A_send` 导致了 `C_e2` 或者覆盖了 `C_e2`，就犯了把「标量大小」当成「因果先后」的致命错误。在多副本无主键值存储里，这颗雷直接宣判了 Lamport 标量时钟的死刑：当两个客户端并发修改同一个购物车键，分别拿到标量时间戳 `1` 和 `2` 时，副本根本看不出它们是并发冲突，只会照着全序规则 `2 > 1` 把第一笔修改静默覆盖掉。

第二颗暗雷叫「反常行为（Anomalous Behavior）」，而且是 Lamport 自己在 1978 年论文里诚实指出来的 [[1]](https://lamport.azurewebsites.net/pubs/time-clocks.pdf)。假如用户在华东节点 A 提交完订单（事件 $`a`$）后，没有通过系统内部消息通知华北，而是直接拿起手机打了一通语音电话告诉在华北的朋友去节点 B 查单（事件 $`b`$）。从现实世界的物理时间看，$`a`$ 铁定发生在 $`b`$ 之前，且存在真实因果；可系统内部根本不知道这通「带外通道（Out-of-Band Channel）」的存在，对逻辑时钟而言 $`a`$ 和 $`b`$ 之间没有任何消息箭头，完全可能算出 $`C(b) < C(a)`$，让系统理直气壮地把结果排在原因前面。要想连带外因果一起管住（即后世所谓的外部一致性 / 线性一致性），光靠逻辑计数已经无能为力，必须把物理时钟的误差界限重新拉回战场——那是 [DIST-02](./02-physical-clocks-hlc.md) 的主线故事。

---

## 把一维数轴拉成多维网格：版本向量与向量时钟的升维破局

既然单一整数把一棵分叉的因果树压扁成了一条直线，丢掉了「谁和谁并发」的关键信息，工程师自然会问：能不能多存几个数字，把每个节点各自走了多远完整记下来？

有意思的是，历史在这里出现了学术界与系统界两条几乎平行的发明线。早在 1983 年，UCLA 的 D. Stott Parker Jr. 等人在为 Locus 分布式文件系统解决网络分区后的文件冲突检测问题时，率先发表了版本向量（Version Vectors） [[4]](https://doi.org/10.1109/TSE.1983.236733)。他们为每个文件副本维护一个按站点编号索引的整数向量，每当某站点修改文件就把自己那一维加 1，分区恢复后比对两份副本的版本向量，就能一锤定音地判断是「一方严格领先另一方，直接覆盖」还是「双方独立改过，出现互不兼容的冲突」。

五年后的 1988 年，澳大利亚学者 Colin Fidge（后续于 1991 年在 *IEEE Computer* 系统阐述）[[6]](https://doi.org/10.1109/2.84874) 与德国学者 Friedemann Mattern（论文定稿于 1988 年 10 月研讨会，1989 年正式结集出版）[[5]](https://vs.inf.ethz.ch/publ/papers/VirtTimeGlobStates.pdf) 各自独立提出了面向通用分布式计算的向量时钟（Vector Clocks）。虽然版本向量和向量时钟在数据结构上长得几乎一模一样，但语义上有一处细腻差别，工程文档里经常混为一谈：

- **向量时钟（Vector Clock）**面向通用事件流，进程每发生一次本地事件、发送消息或接收消息，都会推进自己对应的分量，目标是完整刻画分布式执行历史里任意两个事件之间的 Happens-Before 关系（常用于分布式调试、因果广播与全局快照一致切面，见 [DIST-16](./16-snapshots-streaming.md)）。
- **版本向量（Version Vector）**面向复制数据对象，只有当某个副本真正修改了数据状态时才递增自己的分量，纯只读操作或无关本地计算不推进版本，目标是精准判断多副本状态之间是因果继承还是并发冲突（Sibling）。

回到通用的向量时钟算法。对于由 $`N`$ 个进程组成的系统，每个进程 $`P_i`$ 维护一个长度为 $`N`$ 的整型数组 $`VC_i[0..N-1]`$，初始全为 0。规则同样只有两条：

1. **本地或发送事件**：进程 $`P_i`$ 只把属于自己的那一维加 1：$`VC_i[i] \leftarrow VC_i[i] + 1`$；发送消息时，把整个数组 $`VC_i`$ 附在消息里发出去。
2. **接收事件**：进程 $`P_j`$ 收到携有向量 $`V_m`$ 的消息后，逐位取最大值合并因果认知，再把自己的分量加 1：

$$\forall k \in \{0, \dots, N-1\}:\quad VC_j[k] \leftarrow \max(VC_j[k], V_m[k]),\qquad VC_j[j] \leftarrow VC_j[j] + 1$$

拿到任意两个事件的向量时间戳 $`u`$ 和 $`v`$ 后，定义逐位偏序比较：

- **小于等于（$`u \le v`$）**：对所有维度 $`k`$ 都有 $`u[k] \le v[k]`$。
- **严格小于（$`u < v`$）**：$`u \le v`$，且至少存在一个维度 $`k`$ 满足 $`u[k] < v[k]`$。
- **并发（$`u \parallel v`$）**：既不满足 $`u \le v`$，也不满足 $`v \le u`$（即存在维度 $`i`$ 使 $`u[i] > v[i]`$，同时存在维度 $`j`$ 使 $`u[j] < v[j]`$）。

这一升维直接把 Lamport 时钟的单向箭头变成了分布式系统里最漂亮的充要条件（Isomorphism，同构） [[5]](https://vs.inf.ethz.ch/publ/papers/VirtTimeGlobStates.pdf) [[8]](https://doi.org/10.1007/BF02277859)：

$$a \to b \iff VC(a) < VC(b), \qquad a \parallel b \iff VC(a) \parallel VC(b)$$

直觉上极其清晰：$`VC(a)[i]`$ 记录的是「事件 $`a`$ 已经直接或间接见证了进程 $`P_i`$ 上多少个事件」。如果 $`b`$ 真的受到了 $`a`$ 的因果影响，那么 $`a`$ 见过的每一个历史碎片必然通过消息传递流进了 $`b`$ 的视野里（所以每一维 $`b`$ 都不会比 $`a`$ 小），再加上 $`b`$ 自己推进的那一步，$`VC(b)`$ 必然严格支配 $`VC(a)`$。反过来，只要 $`a`$ 见过 $`P_i`$ 的某个进度是 $`b`$ 没见过的，而 $`b`$ 也见过 $`P_j`$ 的某个进度是 $`a`$ 没见过的，那两者之间就绝对不可能存在单向消息链路——它们铁定是并发的。

---

## 可运行仿真：眼见为实拆穿 Lamport 标量的“假因果”

空谈偏序公式容易发飘，我们直接跑一遍配套仿真器 `tools/sim.py lamport`，让三台虚拟节点 A、B、C 在同一段执行轨迹上同时维护 Lamport 标量时钟和 3 维向量时钟。在仓库根目录执行：

```bash
python3 tools/sim.py lamport
```

你会得到以下精确输出：

```json
{
  "events": {
    "A_send": {
      "lamport": 1,
      "vc": [
        1,
        0,
        0
      ]
    },
    "B_recv": {
      "lamport": 2,
      "vc": [
        1,
        1,
        0
      ]
    },
    "C_e1": {
      "lamport": 1,
      "vc": [
        0,
        0,
        1
      ]
    },
    "C_e2": {
      "lamport": 2,
      "vc": [
        0,
        0,
        2
      ]
    }
  },
  "lamport_misleading": true,
  "vc_causal_A_to_B": true,
  "vc_concurrent_A_and_C2": true
}
```

把这份 JSON 还原成下面这张手绘时空轨迹图，所有反直觉之处瞬间一目了然。

![Lamport 时钟 vs 向量时钟：同一份仿真轨迹下的“真因果”与“假先后”](assets/01-time-and-order/fig-03.svg)

顺着代码里的四步事件逐行核对：

1. **事件 `A_send`（节点 A，向量索引 0）**：A 发起一条消息发往 B。本地标量从 0 推到 `1`，向量推进为 `[1, 0, 0]`。
2. **事件 `B_recv`（节点 B，向量索引 1）**：B 收到来自 A 的消息，将本地时钟与消息头做逐位取大并自增。标量算出 $`\max(0, 1) + 1 = 2`$，向量先取 $`\max([0,0,0], [1,0,0]) = [1,0,0]`$，再把索引 1 加 1 得到 `[1, 1, 0]`。
3. **事件 `C_e1` 与 `C_e2`（节点 C，向量索引 2）**：与此同时，节点 C 完全没有跟 A 或 B 说过一句话，独自闷头跑了两个本地事件，标量依次变成 `1` 和 `2`，向量依次变成 `[0, 0, 1]` 和 `[0, 0, 2]`。

现在拿两把尺子分别去量两对事件，结果耐人寻味：

- **对比 `A_send` 与 `B_recv`（真因果）**：Lamport 给出 `1 < 2`；向量时钟对比 `[1, 0, 0]` 与 `[1, 1, 0]`，三位逐一满足 `1 <= 1`、`0 <= 1`、`0 <= 0` 且第二位严格小于，因此 `vc_causal_A_to_B` 为 `true`，两把尺子都指对了方向。
- **对比 `A_send` 与 `C_e2`（假先后）**：Lamport 标量给出 `1 < 2`，`lamport_misleading` 立刻亮起 `true`——单看标量数字，`A_send` 和 `C_e2` 的数值关系跟 `A_send` 和 `B_recv` 一模一样，甚至 `B_recv` 和 `C_e2` 标量都是 `2`，标量本身完全抹去了「B 收到过 A 的消息而 C 从未收到过」这一事实。切换到向量时钟对比 `[1, 0, 0]` 与 `[0, 0, 2]`：在索引 0 上 `1 > 0`，在索引 2 上 `0 < 2`，互不包含，于是 `vc_concurrent_A_and_C2` 稳稳判为 `true`。

### 无法绕开的数学硬墙：Charron-Bost 下界定理

看到向量时钟如此锋利，工程师的第一个本能反应往往是优化：假如集群里有 10,000 个微服务实例或者 1,000 万个移动客户端，难道每发一个 100 字节的小包都要拖着一条 10,000 维甚至千万维的数组尾巴？能不能用布隆过滤器、哈希摘要或者某个巧妙的固定长度编码把向量压成常数大小 $`O(1)`$？

早在 1991 年，法国学者 Bernadette Charron-Bost 就用一篇干脆利落的短论文泼了一盆冷水 [[7]](https://doi.org/10.1016/0020-0190%2891%2990055-M)。她借用偏序集理论里的「维度（Order Dimension）」证明：对于任意由 $`N`$ 个进程组成的分布式系统，总可以构造出一组合法的并发执行历史，其对应的 Happens-Before 偏序集的序维度恰好等于 $`N`$。这直接锁死了一个信息论下界：

$$\text{Dimension}(E, \to) = N \implies \text{无损向量时钟长度} \ge N$$

也就是说，如果你想对 $`N`$ 个独立参与者之间的任意因果与并发关系做到百分百无损判别，每个时间戳就必须携带至少 $`N`$ 个独立整数分量——少一维都不行。这不是编码技巧不够高明的问题，而是组合数学的物理定律。

正是这堵 $`\Omega(N)`$ 空间硬墙，在十六年后把一座全球最大的电商高可用存储推入了著名的工程泥潭。

---

## Amazon Dynamo 的向量时钟危机：从论文光环到“截断陷阱”

2007 年，Amazon 团队在 SOSP 发表了改变整个 NoSQL 时代的 Dynamo 论文 [[9]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)。我们在 [DIST-10](./10-dynamo-quorum-anti-entropy.md) 会完整剖析它的一致性哈希、Sloppy Quorum 与反熵机制；这里只把聚光灯打在它最出名的设计之一——用向量时钟保卫购物车永远可写（Always-Writable）。

Dynamo 的业务诉求非常鲜明：在「黑色星期五」流量洪峰或者跨机房网络抖动期间，哪怕写协调节点失联、副本之间发生短暂分区，用户点击「加入购物车」也绝不能报错。既然允许不同副本在分区期间各自接单，冲突就必然发生。Dynamo 拒绝用物理时间 LWW 悄悄吞掉用户的商品，于是把教科书里的版本向量搬进了生产库：每条 KV 记录附带一个形如 `[(node_1, c_1), (node_2, c_2), ...]` 的列表，客户端写回时必须携带上次读出的上下文（Context），如果两个版本向量互不包含，存储层就把两个冲突版本都留下来（称为 Sibling），等下次读取时一并返回给应用层把两份购物车取并集合并 [[9]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)。

论文里的故事写得酣畅淋漓，可一旦这套机制进入百万用户高频读写的真实生产环境，两只大怪兽接连钻了出来。

### 第一只怪兽：按客户端 ID 记账导致的向量爆炸，以及截断引发的“旧值复活”

按照最直觉的写法，每次写请求谁发起就给谁的 ID 计数器加 1。如果把成千上万个客户端进程、无状态前端 Web 服务器或者动态扩缩容的 Actor ID 放进向量时钟里，一条本身只有 200 字节的购物车记录，过几天向量列表就能长到几百甚至上千项——元数据反客为主，把网络带宽、内存和磁盘撑爆。

Dynamo 论文里其实已经预见到了向量增长问题，于是引入了一个听起来很务实的补丁——向量时钟截断（Vector Clock Truncation / Pruning） [[9]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)：给向量里的每一项额外附带一个物理更新时间戳，当列表长度超过阈值（论文给出的默认阈值是 10 项）时，直接把时间戳最老的那一项砍掉。作者在论文里乐观地写了一句：生产中从未观察到截断引发的合并异常，因为购物车总是由少数几个协调节点处理。

然而，后来把 Dynamo 蓝图做成开源数据库 Riak KV 的 Basho 工程团队，以及专门研究因果存储的学术界（Preguiça、Almeida、Baquero 等人），用真实线上踩坑和反例狠狠打破了这个乐观假设 [[10]](https://arxiv.org/abs/1011.5808) [[18]](https://aphyr.com/posts/285-call-me-maybe-riak)。看一个极简反例（【示意】）就能明白截断有多危险：

1. 键 `k` 的历史版本经历了多个节点写入，当前最新值 `v_new` 的版本向量里有 11 项，包含 `(N1, 1)` 且已经因果覆盖了很早以前的旧版本 `v_old = [(N1, 1)]`。
2. 触发截断阈值（10 项）后，系统把最老的 `(N1, 1)` 从 `v_new` 的向量里删掉了，于是 `v_new` 的向量里不再记录 `N1` 的进度（等价于 `N1` 维度退回 0）。
3. 此时一台刚从网络分区或慢盘反熵里恢复的落后副本，把手里尘封已久的 `v_old = [(N1, 1)]` 同步了过来。
4. 节点比对两个向量：`v_new` 的其他维度比 `v_old` 大，但 `N1` 维度 `0 < 1` 反倒比 `v_old` 小。向量时钟瞬间判定 `v_new || v_old`——一个早该入土为安的古老版本，就这么顶着「并发兄弟」的假身份死而复生了。

这就是著名的伪冲突（False Conflict）与旧值复活。更糟的是，如果业务应用没做好兄弟收敛，或者高并发客户端不断在没读最新上下文的情况下重复盲写，同一个键下面会在几分钟内裂变出成百上千个 Sibling，单条 KV 体积膨胀到几十 MB，直接把读请求和序列化 CPU 打挂——业内给这种惨剧起了个形象的名字，叫兄妹爆炸（Sibling Explosion） [[14]](https://docs.riak.com/riak/kv/latest/developing/usage/conflict-resolution/index.html) [[18]](https://aphyr.com/posts/285-call-me-maybe-riak)。

### 第二只怪兽：直接改成按服务器 ID 记账，竟然会静默吞掉并发写

既然客户端成千上万个没法记，那干脆只用负责该分片的存储副本 ID（Server ID）当向量的键行不行？比如三副本集群里键永远只有 `{S1, S2, S3}` 三个，空间复杂度直接锁死在 $`O(3)`$，这下总不用截断了吧？

可惜，历史跟工程师开了一个极其刁钻的玩笑 [[10]](https://arxiv.org/abs/1011.5808)。假设某个键当前的版本是 `v0`，上下文为 `[(S1, 2)]`。现在两个客户端 C1 和 C2 同时读到了 `v0`（都拿到相同的旧上下文 `[(S1, 2)]`），然后各自修改：C1 想把值改成 `"Book"`，C2 想把值改成 `"Pen"`，并且恰好两笔写请求都路由到了同一个协调副本 `S1`。

看看传统版本向量在 `S1` 上会发生什么：

1. C1 的请求先抵达 `S1`，带着上下文 `[(S1, 2)]`。`S1` 递增自己的服务器计数器，把 `"Book"` 标成 `[(S1, 3)]` 存盘。
2. 几毫秒后 C2 的请求也抵达 `S1`，带着同样的旧上下文 `[(S1, 2)]`。如果 `S1` 照常规只用自己维护的版本向量递增，把 `"Pen"` 标成 `[(S1, 4)]`——坏事发生了：比对 `[(S1, 3)]` 和 `[(S1, 4)]`，由于 4 严格大于 3，版本向量会错误地认为 `"Pen"` 在因果上覆盖了 `"Book"`，直接把 C1 的写入静默吞掉。
3. 有人说：「那我别按 `S1` 本地最新值递增，我按客户端传来的上下文 `[(S1, 2)]` 加 1 不就行了？」那结果更荒唐：C1 和 C2 两个不同的值会拿到一模一样的版本号 `[(S1, 3)]`，后续同步时副本彻底分不清哪份才是真货。

这个死结困住了无主存储整整几年：用客户端 ID 记账，向量无限膨胀被迫截断；用服务器 ID 记账，同协调者上的并发写又会撞车互吞。直到 2010 年，葡萄牙米尼奥大学与新里斯本大学的研究团队（Nuno Preguiça、Carlos Baquero、Paulo Sérgio Almeida、Victor Fonte 与 Ricardo Gonçalves）亮出了两把精巧的手术刀：点状版本向量（Dotted Version Vectors, DVV）与区间树时钟（Interval Tree Clocks, ITC）。

---

## 拆出单点 Dot 与二叉树：DVV 与 ITC 的绝妙破局

### Riak DVV：把「看过的历史」与「本次写入身份」拆成两半

DVV 的核心洞察其实非常朴素，看一眼就会拍案叫绝 [[10]](https://arxiv.org/abs/1011.5808) [[11]](https://doi.org/10.1007/978-3-662-43352-2_6)：传统版本向量之所以会在同副本并发写时撞车，是因为它把两件不同的事混在同一个向量里表达了——一件是「这次写入之前，客户端已经见过哪些历史版本（Causal Context）」，另一件是「这次写入自己在全球独一无二的出生编号（Dot）」。

DVV 干脆把它们彻底拆开。一个对象在存储副本上不再只存一条笼统的版本向量，而是存成一个 DVVSet，包含两部分 [[11]](https://doi.org/10.1007/978-3-662-43352-2_6) [[15]](https://github.com/ricardobcl/Dotted-Version-Vectors)：

- **因果上下文（Causal Context / Version Vector）**：记录当前已知的连续历史水位，键严格限定为存储副本 ID，例如 `[(S1, 2), (S2, 1)]` 表示该副本已经吸收了 `S1` 的第 1、2 号写入和 `S2` 的第 1 号写入。
- **单点写入标识（Dot）**：每笔新写入抵达协调副本 $`S_i`$ 时，$`S_i`$ 查出当前关于自己维度的最大序号 $`n`$（取本地上下文与现有所有 Dot 中 $`S_i`$ 的最大值），为这笔写入签发一个唯一的单点事件对 $`(S_i, n + 1)`$，称之为 Dot；同时这笔写入还记着客户端提交时带回来的旧上下文 $`C_{\text{client}}`$，代表它究竟覆盖了哪些老版本，而没有覆盖哪些并发版本。

![Dynamo 截断陷阱 vs Riak DVV：服务器单点 Dot 如何堵死“客户端向量爆炸”](assets/01-time-and-order/fig-04.svg)

我们拿刚才撞车的 `"Book"` 与 `"Pen"` 重演一遍，感受 DVV 的外科手术精度（【示意】）：

1. 初始状态：键 `cart` 的基线值是 `v0`，因果上下文为 `[(S1, 2)]`。C1 和 C2 并发读出 `v0`，两者手里拿到的客户端上下文都是 `ctx = [(S1, 2)]`。
2. C1 先把 `"Book"` 连同 `ctx = [(S1, 2)]` 发给协调副本 `S1`。`S1` 看到本地关于 `S1` 的最大计数是 2，于是给 `"Book"` 签发 Dot `(S1, 3)`。因为老值 `v0` 的 Dot 被包含在 C1 的上下文 `[(S1, 2)]` 中，`v0` 被安全淘汰；此时副本里存着单一活跃值 `("Book", dot=(S1, 3))`，整体上下文推进为 `[(S1, 3)]`。
3. 几毫秒后，C2 把 `"Pen"` 连同它手里那份旧的 `ctx = [(S1, 2)]` 发到同一个 `S1`。`S1` 查看本地关于 `S1` 的最大计数已经是 3，于是给 `"Pen"` 签发新的唯一 Dot `(S1, 4)`。关键判断来了：`S1` 检查现有值 `"Book"` 的 Dot `(S1, 3)` 是否落在了 C2 携带的上下文 `[(S1, 2)]` 之内——`3 <= 2` 为假。这铁板钉钉地证明 C2 写 `"Pen"` 时根本没见过 `"Book"`，两者是真并发。于是 `S1` 绝不丢弃 `"Book"`，而是将两者作为并发兄弟同时保留：
   - 兄弟 1：`("Book", dot=(S1, 3))`
   - 兄弟 2：`("Pen", dot=(S1, 4))`
   - 共享因果上下文摘要：`[(S1, 4)]`（连续覆盖 1..4，不再存在空洞）。
4. 下一次客户端读取 `cart` 时，Riak 返回两个 Sibling `{"Book", "Pen"}` 以及汇总上下文 `ctx = [(S1, 4)]`。应用层（或内置 CRDT）把它们合并成 `{"Book", "Pen"}`，带着 `ctx = [(S1, 4)]` 写回 `S1`。`S1` 签发 `(S1, 5)`，检查发现 `(S1, 3)` 和 `(S1, 4)` 都已落入 `[(S1, 4)]` 之中，于是同时淘汰两个旧兄弟，干净利落地收敛回单一版本。

回头再看一眼空间复杂度：无论前端挂载了十万还是十亿个移动客户端，DVV 的向量键永远只有负责该键的那几个存储节点 ID（例如 3 到 5 个）[[13]](https://docs.riak.com/riak/kv/latest/learn/concepts/causal-context/index.html)。它既彻底消除了按客户端 ID 记账导致的元数据爆炸和截断伪冲突，又堵死了纯服务器 ID 版本向量在同协调者并发写下的静默覆盖漏洞。Riak KV 2.0 正式将 `dvv_enabled` 设为推荐默认值（配合开源 Erlang 库 `ricardobcl/Dotted-Version-Vectors`），成为教科书级理论反哺工业存储的典范 [[13]](https://docs.riak.com/riak/kv/latest/learn/concepts/causal-context/index.html) [[15]](https://github.com/ricardobcl/Dotted-Version-Vectors)。

### 区间树时钟（ITC）：没有中心 ID 分配器时怎么动态裂变？

不过，DVV 依然隐含了一个前提：参与记账的存储节点集合虽然比客户端小得多，但每个存储节点需要有一个全局唯一的 `server_id`。如果你要构建的是一套彻底去中心化、节点随时可以离线分叉又随时可能合并销毁的 P2P 协作系统或边缘离线网络，谁来给每个新冒出来的参与者颁发全局唯一的 ID？

2008 年，同一批葡萄牙学者（Almeida、Baquero、Fonte）在 OPODIS 上发表了极具数学美感的区间树时钟（Interval Tree Clocks, ITC） [[12]](https://doi.org/10.1007/978-3-540-92221-6_18)。ITC 彻底抛弃了全局唯一节点编号，改用定义在实数区间 $`[0, 1]`$ 上的一对二叉树 `Stamp = (id, event)` 来编码身份与因果进度：

- **身份树 `id`**：把单位区间 $`[0, 1]`$ 递归对半分，用 `1` 代表「本节点拥有这一段区间的所有权」，用 `0` 代表「不拥有」。初始创世节点拥有整段区间 `id = 1`。
- **事件树 `event`**：记录整个区间上各个子区间已经推进到的逻辑高度（一个阶梯函数）。
- **核心三操作（Fork / Event / Join）**：
  - **Fork（无中心裂变）**：当一个节点要派生新副本或分叉新协作者时，根本不需要请示任何中心协调者，直接把自己拥有的区间树一劈为二，例如把 `1` 拆成 `(1, 0)`（左半区间归自己）和 `(0, 1)`（右半区间归新节点），两份身份树天然互不相交，永远不会冲突。
  - **Event（本地推进）**：节点只抬高自己身份树覆盖范围内某个子区间的事件高度，同时尽量保持树形紧凑。
  - **Join（合并回收）**：当两个副本同步状态或某副本下线退出时，把两棵事件树按位取最大，把两棵身份树按位取并集；如果某棵子树左右两侧都重新凑齐了 `1`（即 `(1, 1)`），立刻自动折叠归一化成单个 `1`，把曾经分裂出去的维度凭空回收掉。

ITC 在理论上非常惊艳：它没有违反 Charron-Bost 的 $`\Omega(N)`$ 下界（活跃并发参与者越多，区间树拆得越深，体积依然与并发参与者数成正比），但它优雅地支持了动态弹性伸缩——节点来时靠 Fork 自发拆分命名空间，走时靠 Join 自动坍缩回收空间，不再留下一堆僵尸节点的历史垃圾。不过由于树结构序列化与归一化实现复杂度高于简单的固定节点字典，在传统机房静态副本存储里 DVV 仍是绝对主流，而 ITC 更多出现在学术研究、去中心化同步原型以及局部弹性因果引擎中。

---

## 工业实现差异：六套主流系统如何回答“谁先发生”

离开论文堆，把六套在真实生产环境跑着海量数据的工业系统并排摆上解剖台，你会发现一个极有意思的规律：大家面临的都是 1978 年 Lamport 提出的同一个问题——「多机并发事件怎么排先后、怎么判冲突」——但因为业务容忍度、网络拓扑和一致性目标不同，源码库里长出了六种风格迥异的骨架。

![并发写碰撞现场：Cassandra LWW 静默丢写 vs Riak DVV 兄弟共存 vs Git DAG](assets/01-time-and-order/fig-05.svg)

先看横向总览，再逐一剖开每套系统的源码级机理与真实踩坑。

![六大工业系统的时间与定序路线对照：从 Riak DVV 到 TiDB TSO 与 Git DAG](assets/01-time-and-order/fig-06.svg)

| 系统 / 实现 | 定序元数据结构 | 并发冲突检测 | 元数据与通信开销 | 物理时钟敏感度 | 典型生产代价与公开缺陷 |
|---|---|---|---|---|---|
| **Amazon Dynamo (2007)** [[9]](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf) | `[(id, counter)]` 向量列表 + 物理淘汰时间戳 | 截断前可精确判别；截断后会出现伪冲突 | 随写入者线性增长，默认超 10 项触发 Pruning | 定序不依赖墙钟，但淘汰最旧项依赖墙钟 | 客户端 ID 写入导致向量膨胀；截断破坏传递性诱发旧值复活 |
| **Riak KV (DVV / DVVSet)** [[13]](https://docs.riak.com/riak/kv/latest/learn/concepts/causal-context/index.html) [[15]](https://github.com/ricardobcl/Dotted-Version-Vectors) | 共享因果上下文向量 + 每值单点 `Dot(server_id, n)` | 100% 精准区分因果覆盖与真并发，支持同副本并发写 | $`O(\text{副本数})`$（典型 3–5 项），写前须携带读出上下文 | 完全免疫物理墙钟跳变与 NTP 漂移 | 需应用层或 CRDT 合并 Sibling；盲写不带上下文会触发兄妹爆炸 |
| **Apache Cassandra** [[16]](https://cassandra.apache.org/doc/latest/cassandra/architecture/guarantees.html) | 单列 64 位微秒物理时间戳（客户端或协调者签发） | 无冲突检测，按时间戳取大值直接覆盖，相等按值字典序决胜 | $`O(1)`$（每列 8 字节），无需读出上下文即可盲写 | 极高：钟偏或回拨导致后发写被先发写静默吞噬 | Jepsen 实测复现 LWW 静默丢写；墓碑删除与写入时间戳相撞亦会丢失数据 |
| **CockroachDB (HLC)** [[20]](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer) | 混合逻辑时钟 `(physical_ms, logical)` + `max_offset` | 配合 MVCC 与写意图表检测事务冲突，输出全局全序 | $`O(1)`$ 定长时间戳，RPC 捎带 HLC 自动推进 | 中等：须严控 NTP/PTP 偏差，超 `max_offset` 节点主动下线 | 读请求命中不确定窗口触发 Read Restart 重试，放大跨区尾延迟 |
| **TiDB (PD TSO)** [[19]](https://docs.pingcap.com/tidb/stable/tso) | 64 位单调整数（高 46 bit 物理毫秒 + 低 18 bit 逻辑计数） | 配合 Percolator 2PC 与 MVCC 提供全局严格全序 | $`O(1)`$ 8 字节；每次事务开始/提交批量向 PD Leader 发 1 次 RPC | 极低：单 PD Leader 授时，切主靠 etcd 持久化时间窗口保单调 | 跨地域部署时远端事务申请全局 TSO 承受跨城 RTT（需 Local TSO 缓解） |
| **Git (Merkle DAG)** [[21]](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects) | Commit 对象内嵌父提交 SHA-1/SHA-256 内容哈希 | 完整保留任意拓扑分叉与合并，100% 精准识别并发分支 | 历史线性增长，依赖 Packfile 增量压缩与浅克隆传输 | 完全免疫：Commit 时间仅作展示，不参与祖先拓扑计算 | 必须显式 Merge / Rebase 解决文本冲突，不适合高频毫秒自动覆盖 KV |

### 1. Riak KV 与 `dvvset`：忠实于偏序的代价与护栏

Riak KV 早期直接照搬了 Amazon Dynamo 的向量时钟设计，并且经历了几乎所有真实世界能想到的苦头。在 2013 年的 Jepsen 评测（【公开事故】/ 第三方形式化故障注入审计）中 [[18]](https://aphyr.com/posts/285-call-me-maybe-riak)，Kyle Kingsbury 对 Riak 在网络分区下的默认配置与冲突模式进行了高强度压测：如果用户贪图省事关闭了 `allow_mult`（实质退化为按时间戳 LWW 丢弃冲突），网络分区恢复后高达数成比例的已确认写入会悄无声息地人间蒸发；而开启 `allow_mult` 后，早期基于普通向量时钟与客户端 `X-Riak-ClientId` 的实现，一旦客户端忘记传上下文或遭遇高并发重复写，又很容易触发兄妹爆炸。

为了从根上治本，Riak 2.0 全面引入了基于 `ricardobcl/Dotted-Version-Vectors` 的 `dvvset` 引擎 [[13]](https://docs.riak.com/riak/kv/latest/learn/concepts/causal-context/index.html) [[15]](https://github.com/ricardobcl/Dotted-Version-Vectors)，并把配套工程约束写进了官方文档的铁律里 [[14]](https://docs.riak.com/riak/kv/latest/developing/usage/conflict-resolution/index.html)：

- 写前必读上下文（Read-before-Write）：客户端更新已有键时必须回传上次读到的 `vclock` / `causal_context` 令牌，否则协调节点只能视这次写入为「没见过任何历史」的全新并发分支，强行长出一个新 Sibling；
- 强制收敛手段：要么在应用层实现确定性的合并函数（如购物车取并集），要么直接使用 Riak 2.0 内置的数据类型（Riak Data Types，本质是状态型 CRDT，如 Counter、Set、Map，见 [DIST-11](./11-consistency-models-crdt.md)），同时配置 `max_siblings` 告警和硬上限，防止失控的业务代码把单个键撑成几百 MB 的巨无霸。

### 2. Apache Cassandra 的 LWW：把赌注押在石英晶振上的极简美学

与 Riak 的「宁可麻烦应用合并，绝不悄悄吞数据」截然相反，Apache Cassandra 从设计基因里就走上了另一条极端务实的道路：彻底放弃向量时钟与兄弟版本，每个单元格（Column Cell）只附带一个 64 位微秒级物理时间戳，副本合并和读修复（Read Repair）全部遵循最后写入胜出（Last-Write-Wins, LWW） [[16]](https://cassandra.apache.org/doc/latest/cassandra/architecture/guarantees.html)。如果两条并发写入不巧碰上了完全相同的微秒时间戳，Cassandra 甚至不做任何因果追问，直接按字节序（Lexicographical Order）挑出数值更大的那个字节串胜出——哪怕它是一条把数据抹掉的墓碑（Tombstone，在时间戳相同时墓碑优先胜出，防止已删数据复活）。

这种设计给 Cassandra 换来了惊人的工程红利：写路径彻底不需要先读旧上下文（盲写即追加进 CommitLog 和 Memtable），单列元数据恒定只有 8 字节，客户端永远只拿到唯一结果，没有 Sibling 爆炸的烦恼。

可代价同样血淋淋。在 Jepsen 对 Cassandra 的经典剖析（【公开事故】/ 第三方故障注入审计）中 [[17]](https://aphyr.com/posts/294-call-me-maybe-cassandra)，Kingsbury 直接戳破了 LWW 的软肋：

- **钟偏静默丢写**：哪怕所有写入都走 `QUORUM` 强读写，只要两个客户端（或两个协调节点）之间的物理时钟存在哪怕几毫秒的偏差，时钟较慢节点发出的「因果上更晚」的更新就会因为时间戳数值偏小而被静默丢弃，而且客户端收到的照样是 HTTP 200 / 成功 ACK；
- **同微秒碰撞与删除陷阱**：高并发写入或批量导入撞在同一微秒时，按字典序决胜完全破坏业务语义；更隐蔽的是，如果客户端 A 删除了一行（写入墓碑，时间戳 `t`），客户端 B 随后在本地时钟偏慢的节点上重新插入同一行（时间戳 `t - 1`），新插入的数据会在后台 Compaction 时被老墓碑无声抹平。

Cassandra 官方后来也坦诚承认了纯 LWW 的边界 [[16]](https://cassandra.apache.org/doc/latest/cassandra/architecture/guarantees.html)：如果你真的需要防并发覆盖（比如用户注册抢占唯一用户名），不要指望普通 LWW，而必须开启轻量级事务（Lightweight Transactions, LWT，底层走 Paxos 共识，见 [DIST-04](./04-paxos-origins.md)），用多轮网络往返换回强一致。

### 3. TiDB PD TSO 与 CockroachDB HLC：分布式 SQL 为什么集体抛弃了向量时钟？

你可能会纳闷：既然 DVV 这么精准，为什么 TiDB、CockroachDB、Spanner 这些现代分布式关系型数据库（NewSQL）统统不用向量时钟或 DVV？

答案藏在数据模型与隔离级别里。KV 存储面对的是单键冲突，把一个购物车的两个兄弟丢给应用层取并集还不算太难；可关系型数据库要提供跨行、跨分片、跨表的快照隔离（Snapshot Isolation）甚至可串行化（Serializable）事务（见 [DIST-13](./13-distributed-transactions.md)）。如果一笔涉及账户 A 扣款和账户 B 入账的转账事务产生了偏序分支，你根本不可能让数据库把两个并行的账户余额吐出来叫业务代码自己「合并一下」——金融账务需要的是一个所有分片一致认可的全局单调全序时间戳，用来精准切分 MVCC 多版本快照的可见性边界。

为了拿到这把全局全序的尺子，TiDB 与 CockroachDB 各自走出了一条极具代表性的工业路线：

- **TiDB 的中心化授时派（PD TSO）**：TiDB 干脆把授时权收拢到 Placement Driver（PD）集群的单一 Leader 手里 [[19]](https://docs.pingcap.com/tidb/stable/tso)。PD Leader 对外签发的每一个 TSO（Timestamp Oracle）都是一个紧凑的 64 位无符号整数：高 46 位是自 1970 年以来的物理毫秒数，低 18 位是单调递增的逻辑计数器。每毫秒内单台 PD Leader 可以无阻塞地批发出高达 $`2^{18} = 262{,}144`$ 个严格递增的逻辑时间戳，即便遇到宿主机 NTP 时钟倒退，PD 也会锁住高 46 位物理部分不变，只靠推进低 18 位逻辑计数守住绝对单调性；而在 PD 切主时，它通过提前向 etcd 持久化一个未来几秒的安全时间窗口（例如提前申请 3 秒的物理时间上限），确保新当选的 PD Leader 一定从旧主窗口之后继续发号，彻底杜绝切主时钟回退 [[19]](https://docs.pingcap.com/tidb/stable/tso)。TiDB 为此付出的代价是每个事务获取 `start_ts` 和 `commit_ts` 需要向 PD 发起局域网批处理 RPC（同机房往往低于 1 ms，但在跨洲多活场景下跨城 RTT 会成为显著开销，因此后续又演化出 Local TSO 供单地域事务使用）。
- **CockroachDB 的去中心化混合时钟派（HLC）**：CockroachDB 不想在架构里放任何中心授时单点，于是采用物理时间与 Lamport 逻辑计数器融合的混合逻辑时钟（Hybrid Logical Clock, HLC） [[20]](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer)。每个节点维护 `(physical, logical)` 二元组，跨节点通信时像 Lamport 时钟一样捎带 HLC 并取最大推进，从而在去中心化前提下保住因果偏序；同时利用集群配置的最大容忍钟偏 `max_offset`（经典默认 500 ms，云上调优常压至 250 ms 或更低），在读事务遇到时间戳落在 `(read_ts, read_ts + max_offset]` 不确定区间内的并发版本时，触发一次 Read Restart 把读时间戳推高重试，从而保证外部一致的读视图。关于 HLC 的数学性质与不确定窗口重试率，我们将在下一章 [DIST-02](./02-physical-clocks-hlc.md) 用专门的仿真 `sim.py hlc` 做定量拆解。

### 4. Git Merkle DAG：干脆不要时钟的终极因果结构

最后看一个所有工程师天天都在敲、却很少意识到它就是一座活生生的分布式因果引擎的系统——Git [[21]](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects)。

Git 的每一个 Commit 对象在底层长什么样？里面除了指向文件树快照的 `tree` 哈希和作者信息之外，最关键的字段是零个、一个或多个 `parent` 指针，直接填着父提交的 SHA-1（或 SHA-256）内容哈希 [[21]](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects)。这意味着 Git 根本不靠任何物理时钟，也不靠固定维度的整数向量去猜测因果关系——它直接用不可篡改的内容哈希指针，把整部代码演进史织成了一张显式的有向无环图（Merkle DAG）。

在这个图里，Happens-Before 关系变成了一个纯图论判断：提交 $`a \to b`$ 当且仅当在有向图里从 $`b`$ 沿着 `parent` 指针逆向追溯能够走到 $`a`$。哪怕某位同事把笔记本电脑的系统日期错调到了 1999 年并敲下了 `git commit`，他推送的提交依然因为明确指向了共同祖先 `c1` 而与另一位同事的提交 `c3` 构成精确的并发分叉；执行 `git merge` 时生成的新提交 `c4` 同时写下两个父哈希 `[c2, c3]`，在因果图里亲手把两条平行宇宙重新拧成一股。

为什么数据库不都照抄 Git DAG？原因也很实在：Git 的 DAG 节点体积和完整历史拓扑保留了每一次分叉轨迹，适合开发协同这类低频、容忍人工三方合并的场景；如果把它塞进每秒十万次更新的在线键值库里，单是维护和遍历不断生长的因果图指针就会吃干所有内存。不过近年来在离线优先（Local-First）协同编辑软件和因果广播研究里，利用哈希指针构建局部轻量级 Causal DAG 正在重新焕发活力。

---

## 选型与取舍：四问敲定你的定序底座

看遍了从 1978 年论文到六套工业系统的演化分叉，回到自己的架构设计文档前，到底该怎么选？不要去背诵教科书名词，顺着下面这棵四步决策树逐一拷问业务需求，绝大多数团队都能在五分钟内锁死正确路线。

![时间与因果定序选型决策树：四问敲定逻辑时钟、DVV、LWW 还是全序服务](assets/01-time-and-order/fig-07.svg)

1. **第一问：你的业务需要跨行、跨分片的强一致线性化与 ACID 事务吗？**
   如果是金融账务、电商库存扣减、订单状态机或分布式元数据控制面，直接放弃向量时钟、DVV 和 LWW——你需要的是严格全序（或者基于共识协议的复制日志全序，见 [DIST-04](./04-paxos-origins.md) 至 [DIST-07](./07-raft-in-industry.md)）。业务上绝不可能把一笔扣款拆成两个并行余额让用户自己「合并」。
2. **第二问：在强一致路线里，你的集群拓扑能承受一次低延迟中心授时 RPC 吗？**
   - 同城三机房或单一地域内部署（节点间 RTT 在 0.5–2 ms）：单调全序授时服务（如 TiDB PD TSO）或者单组 Raft 日志序号是最干净的选择。$`O(1)`$ 的 8 字节全序时间戳让你彻底摆脱钟偏焦虑，也不用承受去中心化混合时钟的不确定窗口读重试。
   - 跨洲、跨国全球多活部署（地域间 RTT 动辄 80–200 ms）：每次写前都跨洋找中心授时节点会直接拖垮延迟，此时必须转向去中心化混合时钟（CockroachDB HLC）或带硬件误差边界的 TrueTime（下一章 [DIST-02](./02-physical-clocks-hlc.md) 深入展开）。
3. **第三问：如果你选择了高可用无主/多主复制（AP 优先），并发写撞车时静默丢掉一条，业务能不能忍？**
   - **能忍，或者数据本身天然幂等/只增不改**：比如页面曝光埋点、监控指标时序点、全量覆盖型缓存、设备最新上报心跳快照（偶尔丢一次三毫秒前的上报马上就会被下一秒覆盖）。此时大胆用 Cassandra 风格的物理时间戳 LWW，吃下 $`O(1)`$ 零上下文、免读直接写的极致吞吐红利；唯一前提是运维必须把 NTP/PTP 偏差监控和时钟跳变告警配齐。
   - **绝对不能静默丢写**：比如离线可编辑的购物车、移动端多端同步笔记、协同白板或跨区域多活用户配置。此时必须上 Riak DVV 风格的因果上下文 + 单点 Dot，而且在架构第一天就必须同步敲定「并发兄弟怎么收敛」——要么用明确的业务语义合并（取并集、保留两者标红提示），要么直接选用成熟的 CRDT 数据结构（见 [DIST-11](./11-consistency-models-crdt.md)）。
4. **第四问：参与者集合是静态固定机房节点，还是高度动态的去中心化客户端？**
   机房固定副本集合（几台到几十台存储节点）无脑选 DVV，向量维度天然定界；如果是无中心 P2P 离线协作或内容寻址版本控制，评估 Merkle DAG（Git 范式）或 ITC，别在没有全局协调器的拓扑里强行发自增节点 ID。

最后记下三条踩坑率最高的反模式红线：

- **反模式一：拿 Cassandra 默认 LWW 扛账务、库存或状态机流转**。平时测试环境几台虚拟机跑在同宿主机上时钟齐刷刷的，压测指标漂亮得像艺术品；一上跨机柜真实生产环境，只要一台机器晶振飘出 30 ms，订单状态就能在无报错的情况下从「已支付」诡异倒退回「待支付」，事后连查日志都无从下手。
- **反模式二：手写分布式缓存/配置中心时，把百万客户端 UUID 塞进向量时钟，再顺手加个 `if len(vc) > 10: drop_oldest()`**。这等于亲手把 2007 年 Amazon Dynamo 踩过、Riak 团队花了整整五年才擦干净的截断雷原样复刻一遍；只要发生一次网络抖动后的反熵回放，早已删除的旧配置就会像幽灵一样复活成伪冲突。
- **反模式三：把 Lamport 标量时钟配节点 ID 打破平局得到的全序，当成「线性一致性」拿去对外承诺**。Lamport 全序只保证内部因果不倒置，既防不住「打一通电话」式的带外因果反转，也解决不了单节点宕机后的消息丢失；想要在会崩溃的真实网络里达成所有节点一致认可的线性化顺序，必须请出真正的共识算法。

回望本章走过的路，Leslie Lamport 在 1978 年教给分布式系统工程师的第一课其实相当克制：当你手里的物理手表靠不住时，最诚实的做法是承认「全局同时」并不存在，退回到只依靠消息传递的因果偏序。逻辑时钟与 DVV 把「因果」这根主轴打磨到了数学极限，但工程界并不甘心永远放弃物理时间——毕竟真实世界里人类依然会打电话，金融交易依然需要跨地域的外部一致性，运维依然想查「今天下午三点整的数据库快照」。于是工程师们杀了个回马枪：既然裸石英晶振太烂，那能不能用更精密的物理时钟协议、硬件误差区间，或者把物理时钟与逻辑计数器拧成一股绳？下一章 [DIST-02](./02-physical-clocks-hlc.md)，我们就看物理时钟如何绝地反击，演化出 NTP、Google TrueTime 与混合逻辑时钟（HLC）。

---

## 参考文献

[1] Leslie Lamport, Time, Clocks, and the Ordering of Events in a Distributed System, Communications of the ACM 21(7):558–565, 1978 [https://lamport.azurewebsites.net/pubs/time-clocks.pdf](https://lamport.azurewebsites.net/pubs/time-clocks.pdf)

[2] Leslie Lamport, The Writings of Leslie Lamport — Historical Commentary on Time, Clocks, and the Ordering of Events [https://lamport.azurewebsites.net/pubs/pubs.html#time-clocks](https://lamport.azurewebsites.net/pubs/pubs.html#time-clocks)

[3] Paul R. Johnson, Robert H. Thomas, The Maintenance of Duplicate Databases, RFC 677, January 1975 [https://datatracker.ietf.org/doc/html/rfc677](https://datatracker.ietf.org/doc/html/rfc677)

[4] D. Stott Parker Jr., Gerald J. Popek, Gerard Rudisin, Allen Stoughton, Bruce J. Walker, Evelyn Walton, Johanna M. Chow, David Edwards, Stephen Kiser, Charles Kline, Detection of Mutual Inconsistency in Distributed Systems, IEEE Transactions on Software Engineering SE-9(3):240–247, 1983 [https://doi.org/10.1109/TSE.1983.236733](https://doi.org/10.1109/TSE.1983.236733)

[5] Friedemann Mattern, Virtual Time and Global States of Distributed Systems, Parallel and Distributed Algorithms, 1989 [https://vs.inf.ethz.ch/publ/papers/VirtTimeGlobStates.pdf](https://vs.inf.ethz.ch/publ/papers/VirtTimeGlobStates.pdf)

[6] Colin J. Fidge, Logical Time in Distributed Computing Systems, IEEE Computer 24(8):28–33, 1991 [https://doi.org/10.1109/2.84874](https://doi.org/10.1109/2.84874)

[7] Bernadette Charron-Bost, Concerning the Size of Logical Clocks in Distributed Systems, Information Processing Letters 39(1):11–16, 1991 [https://doi.org/10.1016/0020-0190%2891%2990055-M](https://doi.org/10.1016/0020-0190%2891%2990055-M)

[8] Reinhard Schwarz, Friedemann Mattern, Detecting Causal Relationships in Distributed Computations: In Search of the Holy Grail, Distributed Computing 7(3):149–174, 1994 [https://doi.org/10.1007/BF02277859](https://doi.org/10.1007/BF02277859)

[9] Giuseppe DeCandia, Deniz Hastorun, Madan Jampani, Gunavardhan Kakulapati, Avinash Lakshman, Alex Pilchin, Swaminathan Sivasubramanian, Peter Vosshall, Werner Vogels, Dynamo: Amazon's Highly Available Key-value Store, SOSP 2007 [https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf)

[10] Nuno Preguiça, Carlos Baquero, Paulo Sérgio Almeida, Victor Fonte, Ricardo Gonçalves, Dotted Version Vectors: Logical Clocks for Optimistic Replication, arXiv:1011.5808, 2010 [https://arxiv.org/abs/1011.5808](https://arxiv.org/abs/1011.5808)

[11] Ricardo Gonçalves, Paulo Sérgio Almeida, Carlos Baquero, Victor Fonte, Scalable and Accurate Causality Tracking for Eventually Consistent Stores, DAIS 2014 [https://doi.org/10.1007/978-3-662-43352-2_6](https://doi.org/10.1007/978-3-662-43352-2_6)

[12] Paulo Sérgio Almeida, Carlos Baquero, Victor Fonte, Interval Tree Clocks: A Logical Clock for Dynamic Systems, OPODIS 2008 [https://doi.org/10.1007/978-3-540-92221-6_18](https://doi.org/10.1007/978-3-540-92221-6_18)

[13] Riak KV Documentation, Causal Context: Vector Clocks and Dotted Version Vectors [https://docs.riak.com/riak/kv/latest/learn/concepts/causal-context/index.html](https://docs.riak.com/riak/kv/latest/learn/concepts/causal-context/index.html)

[14] Riak KV Documentation, Conflict Resolution and Siblings [https://docs.riak.com/riak/kv/latest/developing/usage/conflict-resolution/index.html](https://docs.riak.com/riak/kv/latest/developing/usage/conflict-resolution/index.html)

[15] Ricardo Gonçalves, ricardobcl/Dotted-Version-Vectors: Erlang Implementation of Dotted Version Vector Sets [https://github.com/ricardobcl/Dotted-Version-Vectors](https://github.com/ricardobcl/Dotted-Version-Vectors)

[16] Apache Cassandra Documentation, Guarantees and Last-Write-Wins Semantics [https://cassandra.apache.org/doc/latest/cassandra/architecture/guarantees.html](https://cassandra.apache.org/doc/latest/cassandra/architecture/guarantees.html)

[17] Kyle Kingsbury (Jepsen), Call me maybe: Cassandra [https://aphyr.com/posts/294-call-me-maybe-cassandra](https://aphyr.com/posts/294-call-me-maybe-cassandra)

[18] Kyle Kingsbury (Jepsen), Call me maybe: Riak [https://aphyr.com/posts/285-call-me-maybe-riak](https://aphyr.com/posts/285-call-me-maybe-riak)

[19] PingCAP Documentation, TimeStamp Oracle (TSO) in TiDB [https://docs.pingcap.com/tidb/stable/tso](https://docs.pingcap.com/tidb/stable/tso)

[20] CockroachDB Documentation, Architecture: Transaction Layer [https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer)

[21] Scott Chacon, Ben Straub, Pro Git — Git Internals: Git Objects [https://git-scm.com/book/en/v2/Git-Internals-Git-Objects](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects)

---

[目录](./README.md) · [下一章：DIST-02 物理时钟的逆袭](./02-physical-clocks-hlc.md)
