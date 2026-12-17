# DIST-17｜大规模集群与前沿｜拜占庭容错的复活：两将军、PBFT、Tendermint 与 HotStuff

> 前面十六章讨论的所有算法——从 Paxos、Raft 到 2PC 与 Chandy-Lamport 快照——都站在一份隐含契约之上：节点可能崩溃、卡顿或断网，但绝不会伪造消息、两头撒谎。一旦撕掉这层假设，让集群混进既能沉默又能精准造谣的「叛徒」，为什么副本数必须从 $`2f+1`$ 跳涨到 $`3f+1`$，又为什么在学术界冬眠了十七年的拜占庭容错（BFT），能在近十年把视图切换从 $`O(N^3)`$ 砍回线性 $`O(N)`$ 并跑出十万级吞吐？读完本章，你能从第一性原理看清 PBFT、Tendermint、HotStuff、DAG-BFT、Hyperledger Fabric 与 Ethereum Gasper 的代际因果，在分布式系统评审会上准确划出 CFT 与 BFT 的信任边界，不再为伪需求买单。

## 核心结论

- **故障模型升级的精确代价是额外的 $`f`$ 个副本**：崩溃容错（CFT）只需保证任意两个多数派交集里至少有 1 个节点，故 $`N = 2f+1`$ 足够；拜占庭容错（BFT）必须保证任意两个法定人数交集里至少有 $`f+1`$ 个节点，在扣除至多 $`f`$ 个撒谎叛徒后仍剩至少 1 名诚实证人，联立活性条件 $`Q \le N - f`$ 直接锁死紧下界 $`N = 3f+1`$ 与 $`Q = 2f+1`$。
- **PBFT 用多项式复杂度打破十七年僵局，却撞上 $`O(N^3)`$ 切主天花板**：Castro 与 Liskov 在 1999 年放弃强同步指数协议，在部分同步模型下用 `Pre-Prepare`、`Prepare`、`Commit` 三阶段和对称 MAC 跑通真实复制文件系统；但两阶段全互联投票使稳态为 $`O(N^2)`$，一旦触发视图切换（View Change），打包 $`2f+1`$ 份证据广播的通信量飙升至 $`O(N^3)`$，将经典 PBFT 锁死在约 20 节点以内。
- **HotStuff 的反直觉破局是「多加一轮投票换回线性切主」**：两阶段 BFT 要么在换主时携带 $`O(N^2)`$ 证明（PBFT），要么在换主前干等最坏网络超时 $`\Delta`$（Tendermint）；HotStuff 在 `Prepare` 与 `Commit` 之间插入 `Pre-Commit` 缓冲层，配合星型主节点收集与门限签名（定长 QC），让新主只需广播单个最高 `highQC` 即可自证安全，将切主从 $`O(N^3)`$ 直压回 $`O(N)`$，再借三链流水线把额外轮次摊薄成稳态吞吐。
- **现代高吞吐 BFT 的终极解法是把数据传播与共识定序拆家**：即便 HotStuff 把投票压到线性，单主节点广播交易载荷的网卡带宽依然是硬顶；Narwhal-Bullshark 与 Mysticeti 等 DAG-BFT 让全网节点并发可靠广播织出因果有向无环图，共识层只靠本地解读 DAG 结构即可零额外消息定序，彻底释放多核与多网卡吞吐。
- **工程选型的第一法则在于信任边界**：只要所有节点同属单一运维与权限体系，硬件静默坏道与网络篡改应当用 CFT（Raft / Multi-Paxos）配合 mTLS 和端到端校验和解决；只有当节点操作者处于不同利益实体、存在篡改账本的经济动机时，BFT 的 $`3f+1`$ 副本开销与密码学验签税才物有所值。

---

## 一、从两将军到拜占庭：恶意撒谎如何击碎 2f+1 共识

在分布式系统四十多年的历史里，拜占庭容错（Byzantine Fault Tolerance，BFT）拥有最跌宕的命运曲线。1982 年论文刚出炉时，它在理论界声名鹊起，随后却在真实机房里坐了十七年冷板凳；1999 年 PBFT 让工程界眼前一亮，但大多数互联网基础架构团队看完后仍转身去写了 Paxos 和 Raft；直到近十年跨机构清算网络与开放式分布式账本把「节点间彼此不信任」推到舞台中央，这套沉睡已久的算法家族才爆发出惊人的演进速度。

要看懂这条横跨四十八年的技术演化链，得先从山谷两边两位倒霉的将军说起。

![拜占庭容错的四十八年演进：从两将军难题到 DAG-BFT](assets/17-bft-evolution/fig-01.svg)

### 1. 1978 年的两将军难题：信使不靠谱时，绝对共识不存在

1978 年，数据库先驱 Jim Gray 在《Notes on Data Base Operating Systems》讲义里写下了著名的两将军问题（Two Generals Problem）[[1]](https://doi.org/10.1007/3-540-08755-9_9)。两支蓝军驻扎在两座山头上，中间的峡谷盘踞着兵力强于任意单支蓝军的红军。只有两支蓝军在同一时刻发起总攻才能取胜，孤军冲锋必然覆灭。偏偏两座山头之间只能派信使徒步穿过敌占峡谷送信，信使随时可能被截杀。

跟着 Gray 的逻辑推演一遍：蓝军甲派信使通知乙「明早六点总攻」，但甲怕信使半路被抓，规定没收到乙的回执绝不进攻；乙收到信后发回执，又怕回执半路丢了导致自己孤军送死，于是要求再等甲的二次确认；甲发完二次确认又开始担心这封信会不会丢，陷入无休止的确认套娃。

Gray 用简洁的数学归纳法终结了这场拉锯：假设存在能在有限条消息内达成确定性共识的协议，那么必定存在所需消息数最少的合法协议，设其最少需发 $`m`$ 条消息。现在设想第 $`m`$ 条（最后一条）消息恰好在峡谷里丢失。对发送方而言，发完最后一条消息并不等回包，因此无论是否送达，发送方行动不变；既然协议在丢包时仍须保安全，接收方没收到第 $`m`$ 条消息时也必须做出与收到时一致的决定——这意味着第 $`m`$ 条消息纯属多余，删掉它 $`m-1`$ 条消息同样成立，与最小性矛盾。一路归谬下去，连第 1 条消息都不必发，两支军队只能听天由命 [[1]](https://doi.org/10.1007/3-540-08755-9_9)。

初学者常把两将军问题和拜占庭将军问题混为一谈，其实两者刻画的是两类正交灾难：

- **两将军问题**：将军都是绝对忠诚的好人，但通信链路不可靠（任意丢包），在无概率妥协的前提下不存在确定性共识。
- **拜占庭将军问题**：假设点对点通信链路可靠（发件人身份可辨且不被链路篡改），但将军内部出了叛徒——叛徒不仅会装死沉默，还会挑拨离间，给甲发「进攻」、给乙发「撤退」。

### 2. 1982 年的拜占庭将军：为什么改名自一座灭亡的帝国

现实中把研究团队逼进这个坑的其实是美国航空航天局（NASA）资助的 SRI 国际研究院容错飞控计算机项目（SIFT）。上世纪七十年代末，Marshall Pease、Robert Shostak 和 Leslie Lamport 在研究多机热备航电系统时发现：一块坏掉的时钟芯片或电压漂移的电路板未必老实宕机，它可能在临界电平下让总线左侧处理器读到 `1`、右侧处理器读到 `0`。这种对不同观察者呈现不同状态的任意故障，后来被称为 equivocation（模棱两可 / 两头撒谎）。

1980 年，三人在 JACM 发表了奠基论文《Reaching Agreement in the Presence of Faults》，首次在口头消息模型下证出 $`3f+1`$ 下界 [[2]](https://lamport.azurewebsites.net/pubs/reaching.pdf)。不过该文满纸抽象的「处理器」与「交互一致性」，读者寥寥。深谙讲故事之道的 Lamport（我们在 [DIST-04](./04-paxos-origins.md) 见过他为 Paxos 编造希腊议会的执念）决定套上一层军事故事外衣，并在 1982 年将重写版发到 ACM TOPLAS [[3]](https://lamport.azurewebsites.net/pubs/byz.pdf)。

论文标题背后藏着一段冷幽默。Lamport 在个人论文手记里披露，初稿标题叫「阿尔巴尼亚将军问题（The Albanian Generals Problem）」[[4]](https://lamport.azurewebsites.net/pubs/pubs.html#byz)。当时项目负责人 Jack Goldberg 觉得 1979 年的阿尔巴尼亚与西方高度隔绝，应该没人读到后觉得受冒犯。但同事随即提醒，阿尔巴尼亚毕竟是一个活生生的现代国家，难保引发外交尴尬。Lamport 灵机一动：找一个以宫廷阴谋著称、且早已灭亡数百年的帝国，总没人来抗议了吧？于是「拜占庭将军问题」就此定名，成了分布式系统流传最广的专有名词 [[4]](https://lamport.azurewebsites.net/pubs/pubs.html#byz)。

### 3. 三将军反例与 $`N = 3f+1`$ 的两行证明

为什么一旦允许叛徒撒谎，我们在 [DIST-04](./04-paxos-origins.md) 和 [DIST-06](./06-raft-design.md) 里用得顺手的 $`N = 2f+1`$（例如 3 台机器容忍 1 台故障）会当场解体？

先看三将军反例（$`N = 3, f = 1`$，无数字签名）：司令官 $`C`$ 带着两位副官 $`L_1`$ 与 $`L_2`$，要求司令官忠诚时两位副官服从命令，司令官叛变时两位忠诚副官至少做出一致决定。比较两个平行宇宙：

- **宇宙一（副官 $`L_2`$ 是叛徒）**：忠诚的 $`C`$ 同时向 $`L_1`$ 和 $`L_2`$ 下令「进攻」。两位副官互相核对时，叛徒 $`L_2`$ 故意撒谎告诉 $`L_1`$：「司令官让我撤退」。此时忠诚的 $`L_1`$ 看到的是「`$C$` 说进攻、`$L_2$` 说撤退」，按规则必须执行「进攻」。
- **宇宙二（司令官 $`C`$ 是叛徒）**：叛徒 $`C`$ 给 $`L_1`$ 下令「进攻」、给 $`L_2`$ 下令「撤退」。两位忠诚副官如实互报情报：`$L_2$` 把收到的「撤退」转告 $`L_1`$，`$L_1$` 把「进攻」转告 $`L_2`$。站在 $`L_1`$ 视角，他收到的消息与宇宙一逐比特完全一致，根本无法分辨谁在撒谎，只能照旧执行「进攻」；对称地，忠诚的 $`L_2`$ 必然执行「撤退」。两位忠诚副官一个冲锋一个逃跑，共识当场破裂 [[3]](https://lamport.azurewebsites.net/pubs/byz.pdf)。

将三个角色替换为三组规模为 $`f`$ 的节点群，同理可证无签名同步口头模型下 $`N \le 3f`$ 必然无解。

而当系统进入真实互联网所处的「部分同步模型（Partial Synchrony，Dwork-Lynch-Stockmeyer 1988）」[[5]](https://groups.csail.mit.edu/tds/papers/Lynch/jacm88.pdf)——消息延迟平时有界，但在未知的全局稳定时间（GST）之前网络可以任意延迟或分区——即便用上最强的密码学数字签名，$`N \ge 3f + 1`$ 依然是铁律。法定人数交集证明干净得只有两行代数：

![为什么 BFT 必须 3f+1：双法定人数交集如何揪出撒谎的叛徒](assets/17-bft-evolution/fig-02.svg)

设集群共有 $`N`$ 个节点、至多 $`f`$ 个叛徒，法定人数规模为 $`Q`$：

1. **活性约束（防装死）**：在部分同步网络里，诚实节点无法区分「叛徒装死」还是「链路很慢」。为确保全部 $`f`$ 个叛徒同时失联时系统仍能推进，法定人数绝不能超过诚实节点下限：
   $$Q \le N - f$$
2. **安全约束（防撒谎）**：假设叛徒试图同时帮冲突提议 $`A`$ 和 $`B`$ 凑齐两个法定人数 $`Q_1`$ 与 $`Q_2`$。由鸽巢原理，交集最小规模为 $`|Q_1 \cap Q_2| \ge 2Q - N`$。若交集里全是叛徒，他们绝不会揭发冲突；要彻底堵死脑裂，交集里必须至少留有 1 名诚实证人（绝不会对冲突值双投），故交集规模必须严格大于 $`f`$：
   $$2Q - N \ge f + 1$$

两式联立，结果一步落地：

$$2(N - f) - N \ge f + 1 \implies N \ge 3f + 1$$

取最小规模 $`N = 3f + 1`$，反代得 $`Q = 2f + 1`$，任意两个法定人数交集至少有 $`f + 1`$ 个节点——即便 $`f`$ 个叛徒全数混进交集里两头撒谎，仍卡着至少 1 名诚实证人 $`H_1`$ 拦截冲突。对比 CFT（[DIST-04](./04-paxos-origins.md)）：崩溃模型里节点绝不撒谎，安全约束只需 $`2Q - N \ge 1`$，联立即得 $`N \ge 2f + 1`$。从 $`2f+1`$ 跳涨到 $`3f+1`$ 多出的那 $`f`$ 台机器，每一分都是为「防内鬼两头签字」交的保护费。

### 4. 十七年学术冬眠：为什么 1982 年的算法进不了机房

尽管 1982 年的论文后来斩获 Dijkstra 大奖，随后的十七年里工业界几乎没人部署它，三条硬伤条条致命：

- **指数级消息风暴**：口头递归算法 `OM(f)` 需 $`f+1`$ 轮递归转发，总消息数高达 $`O(N^{f+1})`$；即便仅容忍 $`f=3`$（$`N=10`$），一轮决策就会炸出近万条级联转发包。
- **苛刻的强同步假设**：早期协议要求全局锁步轮次与已知延迟硬上界 $`\Delta`$，超时未到即判叛徒；搬到随时存在 GC 停顿与抖动的以太网上，一次普通拥塞就能把诚实节点误杀成叛徒。
- **单信任域性价比极低**：封闭机房里的商业数据库用 $`2f+1`$ 的 CFT 加磁盘 CRC32 校验和即可挡住绝大多数硬件静默位翻转，没必要多买 50% 的服务器防自家机器「主动谋反」。

直到 1999 年冬天，麻省理工学院的两位学者用一篇十四页的论文打破了僵局。

---

## 二、PBFT 破冰与 O(N³) 的隐形天花板

1999 年 2 月，Miguel Castro 与导师 Barbara Liskov 在 USENIX OSDI 上发表了《Practical Byzantine Fault Tolerance》（PBFT）[[6]](https://pmg.csail.mit.edu/papers/osdi99.pdf)，三年后在 ACM TOCS 补全了主动恢复与状态传输细节 [[7]](https://pmg.csail.mit.edu/papers/bft-tocs.pdf)。标题里的「Practical」在当时堪称对整个学术界的宣言：在此之前，异步/部分同步 BFT 被普遍视作纸上谈兵；而两人不仅将复杂度压进多项式，还真的用 C++ 写出了拜占庭容错网络文件系统 BFS，挂到 Linux 内核上与无复制的原生 NFS 跑 Andrew 基准测试——结果端到端开销竟只有大约 3% [[6]](https://pmg.csail.mit.edu/papers/osdi99.pdf)。

PBFT 靠三把精准的手术刀驯服了拜占庭难题。

### 1. 第一把刀：部分同步护安全，对称 MAC 换极速

PBFT 继承了 DLS（1988）的部分同步哲学 [[5]](https://groups.csail.mit.edu/tds/papers/Lynch/jacm88.pdf)：安全性在完全异步网络下无条件成立，活性仅依赖最终弱同步。即便攻击者把消息延迟拉长一小时，系统顶多暂时停摆，绝不会让两个诚实副本在同一序号上执行不同指令。

更见功力的是密码学裁剪。当时公认 BFT 慢的一大元凶是频繁的 RSA 公钥签名——1999 年的奔腾 II 处理器做一次 1024 位 RSA 签名要吃掉十几毫秒 CPU。Castro 与 Liskov 指出：正常推进路径里，副本之间用节点对预共享对称密钥计算消息认证码向量（MAC Authenticator）即可，速度比 RSA 快出三个数量级；只有极少数视图切换（View Change）异常路径才动用公钥签名（TOCS 升级版甚至连切主都用对称认证器进一步加速）[[6]](https://pmg.csail.mit.edu/papers/osdi99.pdf) [[7]](https://pmg.csail.mit.edu/papers/bft-tocs.pdf)。

### 2. 第二把刀：Pre-Prepare / Prepare / Commit 三阶段缺一不可

PBFT 将时间划分为递增的视图（View）$`v = 0, 1, 2, \dots`$，每视图通过取模 $`p = v \bmod N`$ 选出主节点（Primary），其余为备份副本（Backup）。客户端发送请求后，稳态经历三个咬合阶段：

![PBFT 稳态三阶段与视图切换：O(N²) 广播如何滚成 O(N³) 风暴](assets/17-bft-evolution/fig-03.svg)

1. **Pre-Prepare（预准备，$`O(N)`$）**：主节点给请求 $`m`$ 分配单调序号 $`n`$，构造 `⟨PRE-PREPARE, v, n, d⟩`（$`d = \text{digest}(m)`$ 为摘要，把大载荷与轻投票解耦）连同 $`m`$ 广播给所有副本。若主节点是叛徒，它完全可以给 $`R_1`$ 发 `⟨v, n, d_A⟩`、同时给 $`R_2`$ 发 `⟨v, n, d_B⟩`。
2. **Prepare（准备，$`O(N^2)`$）**：每个诚实副本校验合法性、水位线 `[h, H]` 且未在 `(v, n)` 见过冲突摘要后，向全网所有节点广播 `⟨PREPARE, v, n, d, i⟩`。收齐 1 条 `Pre-Prepare` 与 $`2f`$ 条不同副本的匹配 `Prepare`（共 $`2f+1`$ 份背书）后，进入 `prepared` 状态。
3. **Commit（提交，$`O(N^2)`$）**：进入 `prepared` 后，副本再次向全网广播 `⟨COMMIT, v, n, d, i⟩`。收齐 $`2f+1`$ 条匹配 `Commit`（且本地已 `prepared`）即进入 `committed-local` 状态，按序号 $`n`$ 执行状态机并向客户端回包 `⟨REPLY, v, t, c, i, r⟩`。客户端凑齐 $`f+1`$ 份一致回包，便确信至少 1 份出自诚实节点，请求落袋。

熟悉 Raft 或 Paxos 的工程师几乎都会追问：**Raft 一轮复制就能提交，为什么 PBFT 在 `Pre-Prepare` 后非得连跑两轮全互联的 `Prepare` 和 `Commit`？砍掉 `Commit` 行不行？**

绝对不行，两轮全互联各自守着一道截然不同的安全防线：

- **`Prepare` 锁住单视图内的全序唯一性**：某诚实副本在 `(v, n, d)` 达成 `prepared`（$`2f+1`$ 票），因任意两个 $`2f+1`$ 法定人数至少共享 1 名诚实证人，同一视图 $`v`$ 内的任何其他诚实副本绝无可能在同一序号 $`n`$ 为冲突摘要 $`d'`$ 凑齐 `prepared`。坏主节点无法在当前视图内让两个诚实副本执行不同指令。
- **`Commit` 锁住跨视图切主后的历史持久性**：设想砍掉 `Commit`，某诚实副本 $`R_1`$ 刚凑齐 `prepared` 就立刻执行回复，而其余诚实副本 $`R_2, R_3`$ 因网络延迟还没收齐 `Prepare`。此时触发视图切换进入 $`v+1`$，若 $`R_1`$ 恰巧失联，新主收集到 $`\{R_2, R_3, \text{叛徒 } R_4\}`$ 的报告后，因其中无人见过 `prepared`，新主会误以为槽位 $`n`$ 仍为空而覆盖掉 $`R_1`$ 已执行的旧值。
- **加上 `Commit` 后局面彻底锁定**：只有已 `prepared` 的节点才发 `Commit`。当 $`R_1`$ 凑齐 $`2f+1`$ 条 `Commit` 准备执行时，扣除至多 $`f`$ 个叛徒，全网至少已有 $`f+1`$ 个诚实副本手握完整 `prepared` 证书。此后无论何时发生 View Change，新主收集的任意 $`2f+1`$ 份报告必与这 $`f+1`$ 个诚实副本相交（$`(f+1)+(2f+1)-(3f+1)=1`$），历史值必被完整继承 [[6]](https://pmg.csail.mit.edu/papers/osdi99.pdf)。

### 3. 立方级隐形天花板：View Change 为何飙到 $`O(N^3)`$

正常路径里，PBFT 配合周期性稳定检查点（Stable Checkpoint，每执行一批请求收集 $`2f+1`$ 份状态摘要截断日志）与水位线 `[h, H]` 跑得颇为利落。然而一旦主节点宕机、变慢或恶意审查请求，副本超时触发视图切换（View Change），PBFT 的规模魔咒立刻现形：

1. 每个超时副本发送 `⟨VIEW-CHANGE, v+1, n, C, P, i⟩`。其中 `C` 为稳定检查点证明，而 `P` 是该副本在检查点后所有已进入 `prepared` 请求的证据集合——每条 `prepared` 证据必须附带 1 条 `Pre-Prepare` 与 $`2f`$ 条不同副本的 `Prepare` 消息，光是一份 `View-Change` 的体积就达到 $`O(N)`$。
2. 新主 $`p' = (v+1) \bmod N`$ 收集 $`2f+1`$ 份合法 `View-Change` 组成集合 `V`，按最高视图继承规则算出重提议集合 `O`，构造巨包 `⟨NEW-VIEW, v+1, V, O⟩` 广播给全网 $`N`$ 个副本。
3. 之所以不能省略原件集合 `V`，是因为新主自己也可能是叛徒——不把全部 $`2f+1`$ 份原始证据摊开给全网核验，其他诚实副本就无法确认新主有没有偷偷藏匿已 `prepared` 的旧值。

把复杂度算清楚（以单槽位计）：每份 `View-Change` 含 $`O(N)`$ 证明；`New-View` 打包 $`2f+1 = O(N)`$ 份 `View-Change`，单条消息体积膨胀至 $`O(N^2)`$；再一对多广播给 $`N`$ 个副本，单次切主总通信量直冲 $`O(N^3)`$（连续坏主超时甚至恶化至 $`O(N^4)`$）[[6]](https://pmg.csail.mit.edu/papers/osdi99.pdf) [[12]](https://arxiv.org/abs/1803.05069)。再加上静态成员名单约束，经典 PBFT 在 4 至 16 节点局域网里表现优秀，一旦迈过 20 节点门槛就会在网络抖动时迅速崩溃。

---

## 三、2008 范式大分裂与经典 BFT 的现代复活

### 1. 中本聪的 2008 范式分叉：打破准入壁垒的代价

2008 年 10 月，中本聪发布的比特币白皮书在分布式共识坐标系里劈出了一条 PBFT 从未敢碰的岔路：废除预先已知的静态成员名单（Permissioned Membership）[[8]](https://bitcoin.org/bitcoin.pdf)。

在经典 BFT 里，若允许陌生人零门槛注册节点，攻击者用一台笔记本起一万个虚拟机（女巫攻击，Sybil Attack）就能轻松拿下超过 $`1/3`$ 席位。中本聪改用物理世界难以伪造的稀缺资源——工作量证明（Proof-of-Work，PoW）哈希算力——抽奖决定出块权，并用「累积工作量最长的链胜出」替代显式法定人数投票 [[8]](https://bitcoin.org/bitcoin.pdf)。这场分叉换来了全球开放无许可与同步窗口下接近 $`< 50\%`$ 的算力容错，却付出了沉重工程代价：丧失确定性即时终局（只能靠等待后续区块让回滚概率指数衰减）、高昂电力开销以及个位数 TPS 吞吐。

正因如此，工程界很快意识到：只要用权益质押（Proof-of-Stake，PoS）或机构准入 PKI 重新把抗女巫的「加权验证者名单」立起来，就能把经典 BFT 的确定性即时终局请回舞台。但这一次，新战场要求 BFT 支撑百级跨洲节点、高频轮换主节点、把切主压回线性，并把吞吐拉向十万级。2014 至 2024 年间，现代 BFT 完成了三次代际跃迁。

### 2. 第一代复活：Tendermint / CometBFT——轮转主节点与 Polka 锁定

2014 至 2018 年，Jae Kwon、Ethan Buchman 与 Zarko Milosevic 推出 Tendermint（现演进为 CometBFT，支撑着 Cosmos 生态上百条应用链）[[9]](https://atrium.lib.uoguelph.ca/items/5459099e-67aa-4a23-83ae-d3471d8d8336) [[10]](https://arxiv.org/abs/1807.04938) [[11]](https://github.com/cometbft/cometbft)。它对经典 PBFT 动了三处干脆的手术：

1. **把 View Change 揉进常规出块轮次**：取消长期固定主节点，改按质押权重做确定性轮询，每个高度甚至每轮都自动切换提议者（Proposer）。当前提议者失联或超时后，诚实节点直接对 `nil` 投票并顺滑滑入 `round + 1` 换下一任提议者，既消除了独立的 $`O(N^3)`$ `New-View` 巨包，也抑制了单主审查交易 [[10]](https://arxiv.org/abs/1807.04938)。
2. **两阶段 Gossip 投票与 Polka 锁定**：每轮提议者广播 `Proposal`，验证者经 P2P Gossip 互发 `Prevote`（对应 `Prepare`）与 `Precommit`（对应 `Commit`）。同一轮收集超 $`2/3`$ 权重的针对区块 $`B`$ 的 `Prevote` 即形成一个 `Polka`，节点随即将本地锁 `lockedValue` 锁在 $`B`$ 上并投 `Precommit(B)`；任何诚实节点收齐超 $`2/3`$ 权重 `Precommit(B)` 即刻达成单块确定性终局（通常 1 至 6 秒）。
3. **补齐防活锁解锁规则与 ABCI 解耦**：初版 Tendermint 曾面临「节点锁死在旧块上、新提议者不知情引发僵持」的活锁漏洞；2018 年正式论文通过引入 `validValue`/`validRound` 并允许提议者附带更高轮次 Polka 证明解锁旧锁，在形式化证明上彻底闭环活性 [[10]](https://arxiv.org/abs/1807.04938)。同时，它用 ABCI 接口把共识内核与应用层彻底解耦，任何语言编写的状态机都能直接挂载 [[11]](https://github.com/cometbft/cometbft)。

CometBFT 的主要局限也很清晰：全员 Gossip 投票依然是 $`O(N^2)`$，活跃验证者规模通常锁定在 100 至 200 台；且在无巨型切主证据包的前提下，换主环节依赖显式超时等待，无法做到完全由真实 RTT 驱动的乐观响应性（Optimistic Responsiveness）。

### 3. 第二代复活：HotStuff——多加一轮投票，反而把切主压回线性 O(N)

2019 年，Maofan Yin、Dahlia Malkhi、Michael K. Reiter、Guy Golan Gueta 与 Ittai Abraham 在 ACM PODC 发表了里程碑论文 HotStuff [[12]](https://arxiv.org/abs/1803.05069)，旋即被 Libra/Diem 与后来的 Aptos 选为核心共识底座。

HotStuff 给分布式算法设计上了一堂反直觉大课：**从两阶段改成三阶段，为什么反而让切主复杂度从 $`O(N^3)`$ 暴跌到线性 $`O(N)`$，还同时保住了乐观响应性？**

第一招是星型拓扑与门限/聚合签名（BLS）。HotStuff 废除副本间全互联广播：每轮所有副本只把局部签名投票发给当前主节点（$`O(N)`$）；主节点收齐 $`2f+1`$ 票后聚合成一个固定字节长度的法定人数证书（Quorum Certificate，QC）再广播给全网（$`O(N)`$），单轮通信量直接从 $`O(N^2)`$ 压到 $`O(N)`$ [[12]](https://arxiv.org/abs/1803.05069)。

![HotStuff 星型拓扑与三阶段流水线：把视图切换砍回线性 O(N)](assets/17-bft-evolution/fig-04.svg)

第二招才是灵魂——在 `Prepare` 与 `Commit` 之间插入 `Pre-Commit` 缓冲层。不妨反推：如果在两阶段协议里强套星型线性换主，副本一见到 `prepareQC(B)` 就必须立即加锁并投 `Commit`。一旦发生换主，若新主只想广播单个最高 `highQC`（保持 $`O(N)`$ 体积），某个已经锁在 `B` 上的慢副本见到较低的 `highQC` 绝不敢解锁——要证明「我没隐瞒更高的锁」，两阶段协议要么退回 PBFT 打包 $`2f+1`$ 份原件（$`O(N^2)/O(N^3)`$），要么在换主前死等最坏超时 $`\Delta`$ 牺牲乐观响应性 [[12]](https://arxiv.org/abs/1803.05069)。

HotStuff 通过把「形成可继承证据」与「副本加锁」拆成两轮，一举解开死结：

1. **第一轮 `Prepare`**：主节点收齐 $`2f+1`$ 票聚合成 `prepareQC`，但此时没有任何诚实副本加锁。
2. **第二轮 `Pre-Commit`**：副本收到 `prepareQC` 后记作最新证据并投 `Pre-Commit` 票；主节点聚合成 `precommitQC`。
3. **第三轮 `Commit`**：副本直到看见 `precommitQC` 才真正加锁（`lockedQC = precommitQC`），并投 `Commit` 票；主节点聚合成 `commitQC`。
4. **第四步 `Decide`**：主节点广播 `commitQC`，副本敲定执行。

看看这层缓冲的精妙之处：只要有哪怕 1 个诚实副本锁在了 `precommitQC(B)` 上，就说明上一轮已有至少 $`f+1`$ 个诚实副本持有了 `prepareQC(B)`。视图切换时，每个副本只把本地最高的单个 `prepareQC` 塞进 `New-View` 发给新主（总计 $`O(N)`$）；新主收齐 $`2f+1`$ 份后，由鸽巢原理必然拿到至少不低于 `B` 视图号的 `prepareQC`，于是只挑出最高的单个定长 `highQC` 附在新提案里广播全网。诚实副本只需执行两行 `SafeNode` 检查——新提案延伸自我的 `lockedQC`，或新提案携带的 `highQC` 视图号严格高于我的 `lockedQC`——就能零风险投票，无需打包历史原件，也无需干等最坏超时 $`\Delta`$ [[12]](https://arxiv.org/abs/1803.05069)。

多出来的这一轮延迟怎么消化？第三招叫 Chained HotStuff（链式流水线）。既然四个阶段都是「带 QC 提案 -> 收票成新 QC」，干脆叠进连续区块的同一类投票里：区块 $`B_2`$ 携带 `QC(B_1)`，大家给 $`B_2`$ 投票即同步完成 $`B_2`$ 的 `Prepare` 与 $`B_1`$ 的 `Pre-Commit`；区块 $`B_3`$ 携带 `QC(B_2)` 锁死 $`B_1`$；连续三个直接相连的 QC（3-Chain）成型，队首 $`B_1`$ 立刻提交，且每个 View 都能无缝把票直接投给下一任主节点完成每块轮换。随后学术界与工业界继续打磨延迟：Gelashvili 等人的 Jolteon（FC 2022，落地于 AptosBFT）[[13]](https://arxiv.org/abs/2106.10362) 与 Malkhi、Nayak 的 HotStuff-2（2023）[[14]](https://eprint.iacr.org/2023/397) 证明，只要在极少数坏主超时的非正常切主路径上付出一次额外等待，99% 的正常稳态路径就能把 3-Chain 压缩回 2-Chain，砍掉三分之一提交延迟且死守线性切主。

### 4. 第三代复活：DAG-BFT——把数据传播与共识定序彻底拆家

即便 HotStuff 把投票压到线性，跨洲百节点压测依然撞上了另一堵物理墙：单主节点的网卡出向带宽。若集群有 $`N = 100`$ 个节点、目标 100,000 TPS（每秒 50 MB 交易载荷），单主节点必须独自把 50 MB 载荷复制给其余 99 台机器——单机出向带宽瞬间飙至近 5 GB/s（40 Gbps），其余 99 台节点的上行网卡却在旁边闲置。

2022 年，Danezis 等人在 EuroSys 发表 Narwhal and Tusk [[16]](https://arxiv.org/abs/2105.11827)，Spiegelman 等人在 ACM CCS 发表部分同步版 Bullshark [[17]](https://arxiv.org/abs/2201.05677)，把「把数据可靠广播给全网」与「给数据排定唯一顺序」彻底拆成两层：

1. **数据传播层（Narwhal Mempool）**：所有 $`N`$ 个验证者（每个验证者还可水平挂载多台 Worker）同时并发打包交易批次并可靠广播，凑齐 $`2f+1`$ 份可用性签名形成证书（Certificate）；下一轮每个新顶点显式引用上一轮至少 $`2f+1`$ 个证书的哈希指针，全网 $`N`$ 条上行带宽满载织出一张严密的因果有向无环图（DAG）[[16]](https://arxiv.org/abs/2105.11827)。
2. **共识定序层（Tusk / Bullshark）**：一旦因果 DAG 在本地生长出来，排序层不再需要发送任何额外的共识投票消息。协议在每个偶数轮（Wave）指定一个确定性「锚点（Anchor）」顶点；只要本地观测到下一轮有至少 $`f+1`$ 个顶点直接指向该锚点，锚点及其整个因果历史子图就同步确定性提交，再按确定性拓扑排序展开成全局全序日志，跨洲 AWS 实测吞吐轻松突破 130,000 TPS [[16]](https://arxiv.org/abs/2105.11827) [[17]](https://arxiv.org/abs/2201.05677)。

初代认证型 DAG 每轮收集可用性证书仍需额外往返，端到端延迟约 6 轮消息（2 至 3 秒）。2024 年 Mysten Labs 在 ACM SOSP 发表 Mysticeti（落地于 Sui）[[18]](https://arxiv.org/abs/2310.14821)，直接去掉显式可用性证书做成无证书 DAG（Uncertified DAG）：各节点直接发块互相引用前序区块哈希，利用 DAG 自身的隐式引用链条同步完成防双签与投票，将提交延迟压到接近理论极限的 3 轮消息（跨洲约 500 毫秒级终局），把高吞吐与亚秒延迟合二为一 [[18]](https://arxiv.org/abs/2310.14821)。

---

## 四、终局性范式对照：安全优先、活性优先与混合双层模型

即便现代 BFT 把吞吐和延迟卷到极致，仍绕不开我们在 [DIST-03](./03-flp-cap-pacelc.md) 剖析过的可用性与终局性两难。一旦跨洋光缆断裂导致超过 $`1/3`$ 节点失联，三大共识范式走向三条岔路。

![三种终局性范式对照：确定性 BFT、概率性最长链与混合 Gasper](assets/17-bft-evolution/fig-05.svg)

- **确定性终局（PBFT / Tendermint / HotStuff / DAG-BFT）**：死守 CP（安全优先）。在线诚实节点不足 $`2f+1`$ 时果断停止敲定新块，绝不产生分叉双花；适合跨机构清算与强一致账本，但对大规模广域网分区的活性耐受弱于最长链。
- **概率性终局（Nakamoto PoW）**：死守 AP（动态可用优先）。即便全球网络劈成东西两半，两侧照常各自延长链条；代价是连通后短链整段孤立回滚（Reorg），永远只能提供随确认深度指数衰减的概率安全。
- **混合双层模型（Ethereum Gasper）**：以太坊在 2022 年转向权益证明后，面临「百万级验证者 + 和平期 BFT 终局 + 分区时不断块」的三重约束。Buterin 等人提出的 Gasper [[20]](https://arxiv.org/abs/2003.03052)——由 Neu、Tas 与 Tse 在 IEEE S&P 2021 形式化归纳为潮汐协议（Ebb-and-Flow Protocols）[[21]](https://arxiv.org/abs/2009.04987)——将共识拆成上下两层：
  - **底层 LMD-GHOST（动态可用出块）**：按 12 秒一个 Slot、32 Slot 为一个 Epoch（6.4 分钟）推进，用随机抽签委员会与 Gossip 子网分层 BLS 聚合支撑百万级验证者；即便半数节点离线，在线侧依然按最重子树规则持续出块。
  - **顶层 Casper FFG（BFT 经济终局）**：每逢 Epoch 检查点收集两轮超过 $`2/3`$ 总质押权重的投票（`Justified` -> `Finalized`），和平期约 2 个 Epoch（约 12.8 分钟）铸造不可逆 BFT 终局。一旦超过 $`1/3`$ 节点共谋双签打破终局，协议依据可验证签名证据直接没收其质押资产（Slashing）；若超过 $`1/3`$ 节点长期离线导致无法终局，则启动闲置泄压（Inactivity Leak），按二次方加速扣除离线者权重，直到在线权重重新跨过 $`2/3`$ 强行重启终局引擎 [[20]](https://arxiv.org/abs/2003.03052) [[21]](https://arxiv.org/abs/2009.04987)。

Gasper 并未突破 CAP 定理，而是把选择权分层交给了客户端：小额交互采信 LMD-GHOST 快速确认，大额清算则死等 Casper FFG 终局钢印。

---

## 五、六套系统的工业实现差异：从联盟链到百万验证者

和 [DIST-07](./07-raft-in-industry.md) 中「一篇 Raft 论文分化出八种工业魔改」如出一辙，现代 BFT 落进真实源码库后，也因信任模型、验证者规模与业务形态不同分化出六副截然不同的骨架。

![六大 BFT 与混合共识工业实现源码级对照](assets/17-bft-evolution/fig-06.svg)

| 协议 / 代表系统 | 稳态 / 切主复杂度 | 通信拓扑与签名机制 | 典型验证者规模 | 终局语义与延迟 | 核心架构改造 | 典型工程代价与失效边界 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **PBFT**（Castro-Liskov / BFS）[[6]](https://pmg.csail.mit.edu/papers/osdi99.pdf) | $`O(N^2)`$ / $`O(N^3)`$ | 全互联 Mesh；正常路径对称 MAC，切主用公钥/认证器 | $`4 \sim 20`$ | 确定性即时终局（2 轮投票，局域网毫秒级） | 首次在部分同步下实用化 BFT；引入检查点垃圾回收与水位线防内存攻击 | 节点数稍大即触发切主风暴；静态成员名单，不适合频繁扩缩容 |
| **Tendermint / CometBFT**（Cosmos 生态）[[10]](https://arxiv.org/abs/1807.04938) [[11]](https://github.com/cometbft/cometbft) | $`O(N^2)`$ / $`O(N^2)`$ | P2P Gossip 广播 `Prevote` / `Precommit`；Ed25519 签名 | $`50 \sim 200`$ | 单块确定性即时终局（跨洲 $`1 \sim 6\text{ s}`$） | 按权益权重逐块轮转提议者消除独立 View Change；ABCI 解耦应用状态机 | 全员 Gossip 带宽随 $`N^2`$ 攀升；超 $`1/3`$ 验证者离线整链立刻停块 |
| **HotStuff / Jolteon**（Diem / AptosBFT）[[12]](https://arxiv.org/abs/1803.05069) [[13]](https://arxiv.org/abs/2106.10362) [[15]](https://github.com/aptos-labs/aptos-core) | $`O(N)`$ / $`O(N)`$ | 星型主节点收集 + BLS 聚合签名压成定长 QC | $`100 \sim 300`$ | 3-Chain（Jolteon 缩至 2-Chain）亚秒至秒级确定性终局 | 加 `Pre-Commit` 换线性切主；Aptos 叠加信誉选主、Pacemaker 与 Quorum Store | 星型主节点易成瞬时带宽热点；BLS 验签 CPU 常数因子高于对称 MAC |
| **Narwhal-Bullshark / Mysticeti**（Sui DAG-BFT）[[16]](https://arxiv.org/abs/2105.11827) [[18]](https://arxiv.org/abs/2310.14821) | 数据并发 $`O(N)`$ / 排序零额外消息 | 全员并发织出因果 DAG；Mysticeti 去掉显式可用性证书 | $`100 \sim 200`$ | 确定性终局；Mysticeti 压至 3 轮消息（约 $`500\text{ ms}`$） | 数据传播与共识定序彻底拆家；Sui 将无共享冲突对象走快速路径绕过全序共识 | DAG 内存与垃圾回收实现复杂度远高于链式 BFT；异步垃圾收集需严密水位控制 |
| **Hyperledger Fabric**（Linux Foundation 联盟链）[[19]](https://arxiv.org/abs/1801.10228) | 排序层 CFT $`O(N)`$（v3.0 可选 SmartBFT） | 背书节点模拟执行签名 + 独立排序集群 + 节点本地验证 | 组织数通常 $`3 \sim 50`$ | 通道内确定性终局（亚秒至秒级） | 跳出传统「先排序后执行」，首创执行-排序-验证（EOV）三段式架构 | 热点键并发写会触发高 MVCC 版本冲突回滚率；排序层默认仅防崩溃不防作恶 |
| **Ethereum Gasper**（LMD-GHOST + Casper FFG）[[20]](https://arxiv.org/abs/2003.03052) [[21]](https://arxiv.org/abs/2009.04987) | 委员会抽签 + Gossip 子网分层 BLS 聚合 | 每 32 Slot 为一 Epoch，随机抽签委员会并行签名 | 百万级验证者（$`> 10^6`$） | 12 s 动态出块 + 2 Epoch（约 12.8 min）BFT 经济终局 | 分离动态可用层（LMD-GHOST）与 BFT 终局层（Casper FFG），配罚没与闲置泄压 | 终局等待较长；两层交互存在复杂重组攻击面，协议规格与客户端工程体量庞大 |

### 1. Hyperledger Fabric 的反套路：执行-排序-验证（EOV）

传统复制状态机默认「先排序、后执行（Order-Execute）」，每个节点按序重跑全部合约。这在跨机构联盟里撞上三堵墙：通用语言（Go/Java）里的非确定性操作（时间戳、随机迭代）直接撕裂共识；全网串行重跑拖垮吞吐；商业隐私难以在同链竞争对手间隔离。

EuroSys 2018 的 Hyperledger Fabric 反其道而行之，将流水线改造成执行-排序-验证（Execute-Order-Validate，EOV）[[19]](https://arxiv.org/abs/1801.10228)：

1. **执行（Execute / Endorse）**：客户端仅向策略指定的背书节点（Endorsing Peers）发起模拟执行，拿到带签名的读写集（RW-Set）。即使合约内部调用了外部接口或随机数，只要背书各方签字认可最终读写集，结果便已锁定。
2. **排序（Order）**：攒齐多方背书签名后交由排序服务（Ordering Service）统一打包定序。既然跨组织防作弊已被背书策略锁死，排序层无需碰业务语义，默认直接跑轻量级 `etcd/raft`（CFT），仅在强对抗场景按需启用 SmartBFT。
3. **验证（Validate）**：区块广播至通道各节点，本地并行校验背书签名与 MVCC 读集版本号，通过则落盘、版本撞车则作废。其硬代价也很直接：高并发热点键抢写会推高 MVCC 废单率，必须配合账户分片等业务改造。

### 2. AptosBFT、CometBFT 与生产部署里的「双活热备」禁区

在同源现代 BFT 里，各家补丁同样直指线上痛点：AptosBFT（`aptos-labs/aptos-core`）在 Jolteon 两链骨架上叠加了 Pacemaker 起搏器（靠超时证书 TC 快速对齐轮次）、链上信誉选主（降低慢节点/离线节点轮值概率）以及吸收 Narwhal 思想的 Quorum Store（剥离批次数据广播与共识提案）[[13]](https://arxiv.org/abs/2106.10362) [[15]](https://github.com/aptos-labs/aptos-core)；CometBFT 则借 ABCI++ 的 `VoteExtensions` 让验证者在共识投票里顺带承载预言机数据与跨链证明 [[11]](https://github.com/cometbft/cometbft)。

最后必须点破一个 CFT 工程师转向 BFT 时最容易踩爆的运维反差：在 Raft / Paxos 集群里，哪怕主备切换脚本因心跳抖动短暂拉起两个重叠进程，任期号和日志匹配机制也能安全兜底。但在带罚没机制的 BFT 验证者节点上，绝对禁止裸配双活热备（【示意】反例：两台机器共享同一把验证者签名私钥，一旦心跳误判同时拉起，在同一高度同一轮次对先后看到的两个区块分别签字，在协议眼里完全等同于蓄意双签叛徒，瞬间触发 Slashing 没收保证金并踢出集群）。生产级 BFT 验证者必须依赖带持久化防双签高水位锁的远程签名机（HSM/KMS），在物理层死守「同一高度同轮绝不二签」。

---

## 六、可运行仿真：用 Python 量化 3f+1 证人交集与切主复杂度鸿沟

运行本书配套的纯标准库仿真脚本，将前文推导的 $`3f+1`$ 交集紧下界与 PBFT/HotStuff 切主复杂度差距用确凿数据摊在桌面上：

```bash
python3 tools/sim.py bft
```

真实运行输出如下：

```json
{
  "bft_bounds": [
    {
      "f": 1,
      "N_3f_plus_1": 4,
      "quorum_2f_plus_1": 3,
      "min_overlap": 2,
      "guaranteed_honest_witnesses": 1,
      "pbft_view_change_msgs_order": 64,
      "hotstuff_view_change_msgs_order": 4
    },
    {
      "f": 2,
      "N_3f_plus_1": 7,
      "quorum_2f_plus_1": 5,
      "min_overlap": 3,
      "guaranteed_honest_witnesses": 1,
      "pbft_view_change_msgs_order": 343,
      "hotstuff_view_change_msgs_order": 7
    },
    {
      "f": 3,
      "N_3f_plus_1": 10,
      "quorum_2f_plus_1": 7,
      "min_overlap": 4,
      "guaranteed_honest_witnesses": 1,
      "pbft_view_change_msgs_order": 1000,
      "hotstuff_view_change_msgs_order": 10
    }
  ]
}
```

逐列读懂这组数字背后的三层工程含义：

1. **`guaranteed_honest_witnesses` 恒为 `1`——走钢丝般的数学紧下界**：随着 $`f`$ 从 1 增至 3，最小节点数 $`N = 3f+1`$ 依次取 `4`、`7`、`10`，法定人数 $`Q = 2f+1`$ 依次为 `3`、`5`、`7`，任意双法定人数的最小交集 `min_overlap`（$`2Q - N`$）依次为 `2`、`3`、`4`。扣除潜伏其中的全部 $`f`$ 个叛徒后，必为诚实的证人数恒定卡在 `1`。哪怕总节点少 1 台退到 $`N = 3f`$，最坏交集里叛徒就能占满全部名额，诚实证人瞬间归零。
2. **从 `16 倍` 到 `100 倍` 再到 `10,000 倍` 的立方悬崖**：对比 `pbft_view_change_msgs_order`（$`N^3`$ 阶）与 `hotstuff_view_change_msgs_order`（$`N`$ 阶）。$`N=4`$ 时为 `64` 比 `4`（16 倍）；$`N=7`$ 时拉大至 `343` 比 `7`（49 倍）；等到了 $`N=10`$，PBFT 已冲上 `1000`，HotStuff 仅为 `10`（100 倍）。若外推到如今常见的 $`N=100`$ 跨洲验证者网络（【示意】测算），PBFT 切主阶数飙至 `1,000,000`，而 HotStuff 仍停在 `100`——整整四个数量级的通信鸿沟，量化解释了 PBFT 的 20 节点天花板与 HotStuff 的百节点破局。
3. **渐近线之外的常数因子提醒**：如果集群永远只有 $`N=4`$ 台机器跑在同机房万兆局域网且极少切主，使用对称 MAC 认证器的原版 PBFT 在稳态 CPU 验签开销（微秒级）与投票轮数（两轮）上，反而可能优于使用 BLS 配对聚合签名（毫秒级验签）与三轮投票的基础 HotStuff。线性复杂度赢得的是规模化与高频换主，小规模局域网切忌唯渐近线论英雄。

---

## 七、工程选型与取舍：你真的需要为拜占庭模型买单吗

在真实架构评审里，BFT 最容易出现两极误用：要么在跨机构结算里误用 CFT 留下作弊漏洞，要么在单一组织的封闭机房里盲目引入重型 BFT 徒增硬件与延迟税。下面这棵四步决策树帮你快速收敛技术选型。

![故障模型与共识选型决策树：什么时候真的需要付出 BFT 的代价](assets/17-bft-evolution/fig-07.svg)

沿着四个递进问题逐一排查，95% 以上的伪需求会在第一关被直接拦截：

1. **第一问：所有共识节点是否同属单一信任域（统一运维团队与 IAM 权限体系）？**
   若是，死守 CFT（Raft / Multi-Paxos，见 [DIST-07](./07-raft-in-industry.md)）。机房里偶发的内存位翻转、磁盘静默坏道或网卡错包属于非恶意随机硬件损坏，绝不会像拜占庭敌手那样精准串通伪造合法签名；用 mTLS 链路加密加 WAL/数据块端到端 CRC32C / SHA-256 校验和，校验失败即按崩溃（Fail-Stop）停机重同步，远比上 BFT 便宜且可靠。
2. **第二问：跨信任域后，参与方是身份准入受控的联盟，还是开放无许可网络？**
   由已知商业机构、银行或审计方共同维护账本时，走 PKI 许可联盟路线即可，免去复杂的开放抗女巫与代币激励设计。
3. **第三问：许可联盟的核心诉求是商业多方背书与隐私隔离，还是高频低延迟定序？**
   - 偏重多方背书策略、商业通道隐私与通用语言合约：选 Hyperledger Fabric（EOV 模式）[[19]](https://arxiv.org/abs/1801.10228)，排序层按对抗烈度在 Raft 与 SmartBFT 间切换。
   - 偏重公开可验证的高频定序与即时终局（数十至两百节点）：模块化稳健生态选 CometBFT [[11]](https://github.com/cometbft/cometbft)；高频轮转主节点与线性切主选 HotStuff / Jolteon 范式 [[12]](https://arxiv.org/abs/1803.05069) [[13]](https://arxiv.org/abs/2106.10362)；目标直指十万级 TPS 选 Narwhal-Bullshark / Mysticeti 等 DAG-BFT 范式 [[16]](https://arxiv.org/abs/2105.11827) [[18]](https://arxiv.org/abs/2310.14821)。
4. **第四问：开放无许可网络里，你要百万级去中心化，还是亚秒至秒级确定性终局？**
   - 优先去中心化规模与极端分区不断块：参考 Ethereum Gasper（LMD-GHOST + Casper FFG）双层混合架构 [[20]](https://arxiv.org/abs/2003.03052)。
   - 优先极速终局与高吞吐交互体验：用权益质押筛选百级活跃验证者委员会，叠加线性 BFT 或 DAG-BFT 并配罚没机制。

收尾留三条选型反模式（Anti-Patterns）：

- **反模式一：单一组织内部微服务硬塞联盟链或 PBFT**。多花 33% 以上副本机器（$`3f+1`$ vs $`2f+1`$）和全链路验签延迟，所有节点的 root 权限与部署流水线却仍握在同一批人手里，徒增复杂度而无真实信任隔离。
- **反模式二：忽视物理带宽与密码学上限盲目扩验证者数**。把 $`O(N^2)`$ 全员 Gossip 硬塞进五百个跨洲节点，或在单主模型下不做传排分离却幻想十万 TPS，压测当天就会撞死在网卡出向队列与验签 CPU 上。
- **反模式三：把 BFT 共识当成业务安全的万灵药**。BFT 只保证所有诚实节点对同一份输入按完全相同的顺序达成一致；若上层合约存在漏洞或外部喂价数据被污染，BFT 只会极其忠诚、不可逆地把错误结果永久刻进所有副本。

走完从两将军到 DAG-BFT 的四十八年演进长廊，回头审视全书从 Paxos、Raft、2PC 到 HotStuff 与 Mysticeti 的每一代算法，你会发现它们精巧得像瑞士钟表——哪怕漏写一行锁判断或少比一个视图号，都可能在百万分之一的异步网络交错下撕出幽灵分叉。究竟怎样才能在上线前揪出这些藏在状态空间深处的幽灵缺陷？下一章 [DIST-18](./18-verification-testing.md)，我们走进分布式算法的「验钞机」：TLA+ 形式化规约、确定性仿真测试（DST）与 Jepsen 故障注入。

---

## 参考文献

[1] Jim Gray, Notes on Data Base Operating Systems (LNCS Vol. 60, 1978) [https://doi.org/10.1007/3-540-08755-9_9](https://doi.org/10.1007/3-540-08755-9_9)

[2] Marshall Pease, Robert Shostak, Leslie Lamport, Reaching Agreement in the Presence of Faults (JACM 1980) [https://lamport.azurewebsites.net/pubs/reaching.pdf](https://lamport.azurewebsites.net/pubs/reaching.pdf)

[3] Leslie Lamport, Robert Shostak, Marshall Pease, The Byzantine Generals Problem (ACM TOPLAS 1982) [https://lamport.azurewebsites.net/pubs/byz.pdf](https://lamport.azurewebsites.net/pubs/byz.pdf)

[4] Leslie Lamport, My Writings: The Byzantine Generals Problem (Author's Historical Note) [https://lamport.azurewebsites.net/pubs/pubs.html#byz](https://lamport.azurewebsites.net/pubs/pubs.html#byz)

[5] Cynthia Dwork, Nancy Lynch, Larry Stockmeyer, Consensus in the Presence of Partial Synchrony (JACM 1988) [https://groups.csail.mit.edu/tds/papers/Lynch/jacm88.pdf](https://groups.csail.mit.edu/tds/papers/Lynch/jacm88.pdf)

[6] Miguel Castro, Barbara Liskov, Practical Byzantine Fault Tolerance (USENIX OSDI 1999) [https://pmg.csail.mit.edu/papers/osdi99.pdf](https://pmg.csail.mit.edu/papers/osdi99.pdf)

[7] Miguel Castro, Barbara Liskov, Practical Byzantine Fault Tolerance and Proactive Recovery (ACM TOCS 2002) [https://pmg.csail.mit.edu/papers/bft-tocs.pdf](https://pmg.csail.mit.edu/papers/bft-tocs.pdf)

[8] Satoshi Nakamoto, Bitcoin: A Peer-to-Peer Electronic Cash System (2008) [https://bitcoin.org/bitcoin.pdf](https://bitcoin.org/bitcoin.pdf)

[9] Ethan Buchman, Tendermint: Byzantine Fault Tolerance in the Age of Blockchains (M.Sc. Thesis, 2016) [https://atrium.lib.uoguelph.ca/items/5459099e-67aa-4a23-83ae-d3471d8d8336](https://atrium.lib.uoguelph.ca/items/5459099e-67aa-4a23-83ae-d3471d8d8336)

[10] Ethan Buchman, Jae Kwon, Zarko Milosevic, The latest gossip on BFT consensus (arXiv:1807.04938) [https://arxiv.org/abs/1807.04938](https://arxiv.org/abs/1807.04938)

[11] CometBFT Authors, cometbft/cometbft: A distributed, Byzantine fault-tolerant, deterministic state machine replication engine [https://github.com/cometbft/cometbft](https://github.com/cometbft/cometbft)

[12] Maofan Yin, Dahlia Malkhi, Michael K. Reiter, Guy Golan Gueta, Ittai Abraham, HotStuff: BFT Consensus with Linearity and Responsiveness (ACM PODC 2019 / arXiv:1803.05069) [https://arxiv.org/abs/1803.05069](https://arxiv.org/abs/1803.05069)

[13] Rati Gelashvili, Lefteris Kokoris-Kogias, Alberto Sonnino, Alexander Spiegelman, Zhuolun Xiang, Jolteon and Ditto: Network-Adaptive Efficient Consensus with Asynchronous Fallback (FC 2022 / arXiv:2106.10362) [https://arxiv.org/abs/2106.10362](https://arxiv.org/abs/2106.10362)

[14] Dahlia Malkhi, Kartik Nayak, HotStuff-2: Optimal Two-Phase Responsive BFT (IACR ePrint 2023/397) [https://eprint.iacr.org/2023/397](https://eprint.iacr.org/2023/397)

[15] Aptos Labs, aptos-labs/aptos-core: AptosBFT and Quorum Store implementation [https://github.com/aptos-labs/aptos-core](https://github.com/aptos-labs/aptos-core)

[16] George Danezis, Lefteris Kokoris-Kogias, Alberto Sonnino, Alexander Spiegelman, Narwhal and Tusk: A DAG-based Mempool and Efficient BFT Consensus (EuroSys 2022 / arXiv:2105.11827) [https://arxiv.org/abs/2105.11827](https://arxiv.org/abs/2105.11827)

[17] Alexander Spiegelman, Neil Giridharan, Alberto Sonnino, Lefteris Kokoris-Kogias, Bullshark: DAG BFT Protocols Made Practical (ACM CCS 2022 / arXiv:2201.05677) [https://arxiv.org/abs/2201.05677](https://arxiv.org/abs/2201.05677)

[18] Kushal Babel, Andrey Chursin, George Danezis, Anastasios Kichidis, Lefteris Kokoris-Kogias, Arun Koshy, Alberto Sonnino, Mingwei Tian, Mysticeti: Reaching the Latency Limits with Uncertified DAGs (ACM SOSP 2024 / arXiv:2310.14821) [https://arxiv.org/abs/2310.14821](https://arxiv.org/abs/2310.14821)

[19] Elli Androulaki et al., Hyperledger Fabric: A Distributed Operating System for Permissioned Blockchains (EuroSys 2018 / arXiv:1801.10228) [https://arxiv.org/abs/1801.10228](https://arxiv.org/abs/1801.10228)

[20] Vitalik Buterin, Diego Hernandez, Thor Kamphefner, Khiem Pham, Zhi Qiao, Danny Ryan, Juhyeok Sin, Ying Wang, Yan X Zhang, Combining GHOST and Casper (arXiv:2003.03052) [https://arxiv.org/abs/2003.03052](https://arxiv.org/abs/2003.03052)

[21] Joachim Neu, Ertem Nusret Tas, David Tse, Ebb-and-Flow Protocols: A Resolution of the Availability-Finality Dilemma (IEEE S&P 2021 / arXiv:2009.04987) [https://arxiv.org/abs/2009.04987](https://arxiv.org/abs/2009.04987)

---

[上一章：DIST-16 全局快照与流式容错](./16-snapshots-streaming.md) · [目录](./README.md) · [下一章：DIST-18 分布式算法的验钞机](./18-verification-testing.md)
