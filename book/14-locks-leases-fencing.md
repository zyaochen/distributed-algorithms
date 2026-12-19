# DIST-14｜事务与协调｜分布式锁、租约与防脑裂：从 Chubby 到 Redlock 论战

> 把单机互斥锁搬到网络上，只要给锁加上过期时间就会立刻掉进「僵尸客户端静默覆盖数据」的陷阱，即便锁服务本身跑在强一致共识之上也无济于事。读完这篇，你可以看透租约、栅栏令牌与 2016 年 Redlock 论战的底层分歧，并在真实架构里干净利落地把「效率锁」与「正确性锁」拆开选型。

## 核心结论

- **没有过期时间的分布式锁等于埋雷，加了过期时间的分布式锁默认不安全**：持锁节点一旦掉电，无期限互斥锁会把整套系统拖进永久死锁；引入有期限租约（Lease）虽能换回活性，但只要客户端遭遇长 GC、虚拟机冻结或网络积压，租约过期后苏醒的「僵尸客户端」仍会凭过时记忆覆写新持锁者的数据。
- **任何锁服务都无法单方面保证互斥安全，真正锁住大门的是存储侧 Fencing Token**：无论是 Paxos 驱动的 Chubby、ZAB 驱动的 ZooKeeper，还是 Raft 驱动的 etcd，锁服务能做的上限只是在每次授锁时吐出一个全局严格单调递增的栅栏令牌（如 `Sequencer`、`zxid` 或 `CreateRevision`）；只有下游存储拒绝所有小于历史高水位的写入，才能把安全证明从「祈祷物理时钟与进程不卡顿」转为确定性不变量。
- **2016 年 Redlock 论战的本质是故障模型之争，也是「效率锁」与「正确性锁」的楚河汉界**：Martin Kleppmann 站在异步网络与严格安全性立场，指出 Redlock 既缺乏全局单调令牌，又会被时钟跳变与未落盘重启击穿；Redis 作者 Salvatore Sanfilippo（Antirez）则从单调时钟与工程概率立场反击。双方交锋留给架构师最宝贵的遗产是一把手术刀——仅防重复计算的效率锁用单主 Redis 足够便宜，事关资金与状态完整性的正确性锁则绝不能托付给无栅栏的定时锁。
- **五大工业锁实现沿着「共识深度 × 存储耦合度」分化出截然不同的边界**：Chubby 强调粗粒度建议锁与 `Lock-Delay` 宽限期；ZooKeeper 用临时顺序节点加前驱 Watch 化解惊群；etcd 用 Lease 绑定 Key 并把 `ModRevision` 塞进原生原子 `Txn`；Redis 守住亚毫秒低成本效率锁阵地；PostgreSQL 等关系型数据库则在锁与业务表同库时靠行锁、咨询锁与乐观锁版本实现零脑裂完整链路。
- **选型的第一条省钱法则，是先问一句「能不能根本不用分布式锁」**：只要受保护状态位于同一数据库或同一共识分片内，唯一索引、条件更新 `CAS` 或数据库事务行锁永远比外挂一套独立锁服务更简单、更安全。

---

## 一、单机互斥锁搬上网络的第一场灾难：从永久死锁到 1989 年租约

写过多线程程序的工程师，对互斥锁（Mutex）都有一种近乎本能的安全感。单机操作系统里，线程 A 调用 `pthread_mutex_lock` 拿到锁，进临界区改完共享内存，再调用 `pthread_mutex_unlock` 交还钥匙。即便线程 A 在临界区里因为空指针解引用崩掉了，整个进程也会被操作系统内核一并回收，锁和共享内存同归于尽，绝不会留下一个「人死了、钥匙还攥在尸体手里」的烂摊子。

可一旦把这把锁搬到跨网络的分布式系统里，物理世界的规则立刻翻脸。

### 1.1 为什么朴素分布式互斥锁必然撞死在死锁墙上

假设我们用一台强一致的锁服务器来协调三台业务节点，锁协议简单到只有两条命令：`LOCK(resource, owner)` 与 `UNLOCK(resource, owner)`。节点 A 成功拿到锁，正准备去改对象存储里的账本文件，结果机柜电源跳闸，节点 A 瞬间黑屏。

锁服务器此时陷入了两难的荒诞剧。在异步网络里（见 [DIST-03｜不可能三角与现实边界](./03-flp-cap-pacelc.md)），锁服务器根本分辨不出节点 A 到底是彻底烧毁了主板，还是只是被一条慢得像蜗牛的跨机房链路卡住了十秒钟。如果锁服务器死守互斥安全，坚持等节点 A 亲口发来 `UNLOCK` 才放行，那么节点 B 和节点 C 就会等到地老天荒——系统彻底丧失活性（Liveness）。

有人立刻想到一个直觉补丁：让锁服务器给持锁者发心跳探活，连续三次没回就判定它死了，强行收回锁。可惜，只要网络发生单向分区或临时拥塞，锁服务器就会误杀一个活蹦乱跳的节点 A，并把锁转手发给节点 B。结果节点 A 和节点 B 各自手里攥着「我觉得我有锁」的幻觉，同时冲进临界区把数据改得面目全非。

这就是分布式互斥的第一个死结：不设超时就会因为单点崩溃永久死锁；一设超时自动回收，网络延迟就会在瞬间制造双主脑裂。

### 1.2 Cary Gray 与 David Cheriton 的 1989 年破局：租约（Leases）

把整个行业从这个死结里拽出来的，竟然并非一篇讲分布式锁的论文，而是一篇讲分布式文件系统缓存一致性的经典文献。1989 年，斯坦福大学的博士生 Cary G. Gray 与导师 David R. Cheriton 在操作系统顶会 SOSP 发表了《Leases: An Efficient Fault-Tolerant Mechanism for Distributed File Cache Consistency》[[1]](https://doi.org/10.1145/74850.74870)。

当时分布式文件系统面临一个极其类似的问题：客户端缓存了服务器上的文件块，如果采用传统回调（Callback）机制，服务器在文件被修改前必须逐个通知所有持有缓存的客户端作废副本。只要其中某一台客户端宕机或者网线松了，服务器就会被卡死，谁也别想改这份文件。

Gray 与 Cheriton 提出了一个后来统治分布式协调领域四十年的核心抽象——租约（Lease）。租约本质上是一份「写明了绝对截止时间的授权合同」：服务器在授予客户端控制权（缓存读权限，或者后来的排他锁）时，明确约定这份权限只在未来一段时长 $`T`$ 内有效。

1. 在租约到期之前，服务器绝不会把冲突权限授给其他节点，客户端也无需每次操作都向服务器反复确认。
2. 客户端如果需要继续持有权限，必须在租期届满前主动发请求续租（Renew / Extend）。
3. 如果客户端突然宕机或失联，服务器既不需要无限期干等，也不需要猜测对方是不是真的死了，只需耐心熬到这份租约自然到期，即可安全收回权限并转授给下一个请求者。

这套设计优雅得像一笔精确的约定交易：它把「永远阻塞」的噩梦压缩成了「至多阻塞一个租期 $`T`$」，同时让客户端在绝大多数正常情况下享受本地快速操作。1996 年，图灵奖得主 Butler Lampson 在 WDAG 讲义《How to Build a Highly Available System Using Consensus》[[2]](https://doi.org/10.1007/3-540-61769-8_1)里进一步把租约提炼成共识系统里高可用选主与锁服务的通用基石，指出只要服务器与客户端之间的物理时钟漂移率有上界，租约就能在异步网络之上劈出一块有界时间的绿洲。

![从 Gray-Cheriton 租约到 Redlock 论战：分布式锁与防脑裂的四十年演进](assets/14-locks-leases-fencing/fig-01.svg)

### 1.3 租约埋下的定时炸弹：有界时钟与时间差不等式

不过，Gray 与 Cheriton 在 1989 年论文里非常诚实地写下了租约成立的前提：它是一个依赖物理时间（Physical Time）的机制，必须假设服务端与客户端的时钟速率偏差被严格限制在已知的漂移上界 $`\rho`$ 以内，且消息传输延迟不会无限拉长[[1]](https://doi.org/10.1145/74850.74870)。

让我们把这段时间不等式推导清楚。设服务端在本地时刻 $`t_s`$ 签发一份标称时长为 $`T_{\text{lease}}`$ 的租约，那么服务端保证在本地时刻 $`t_s + T_{\text{lease}}`$ 之前绝不转授该锁。而客户端是在发出请求并收到应答后才开始干活的：如果请求加应答的往返耗时是 $`R`$，最坏情况下服务端在收到请求的瞬间就启动了倒计时，而应答包在网络上晃荡了近乎整个 $`R`$ 才送到客户端手里。再加上双方晶振时钟最多相差 $`\rho`$ 的漂移速率（具体时钟漂移与 NTP 回调机理详见 [DIST-02｜物理时钟的逆袭](./02-physical-clocks-hlc.md)），客户端本地真正能放心使用的安全有效窗口 $`T_{\text{client}}`$ 必须严格满足：

$$T_{\text{client}} < \frac{T_{\text{lease}}}{1 + \rho} - R - \Delta_{\text{safety}}$$

其中 $`\Delta_{\text{safety}}`$ 是预留给客户端调度抖动与请求飞抵下游存储的安全垫。

看着这个不等式，熟悉现代云计算基础设施的工程师后背已经开始发凉了。在 1989 年的局域网工作站实验室里，进程很少莫名其妙冻住十几秒；可在今天的容器、Java/Go 垃圾回收与云原生宿主机世界里，$`\Delta_{\text{safety}}`$ 根本没有可靠的上界。当一个客户端在临界区正中央被操作系统冻住，它的本地时间感知就会与外部世界彻底脱节——于是，分布式锁历史上最防不胜防的反派角色闪亮登场。

---

## 二、僵尸客户端与停顿反例：为什么光靠锁服务永远保不住安全

很多工程师在踩过单机锁宕机死锁的坑之后，会兴冲冲地换上带 TTL 的租约锁，甚至不惜重金把锁服务建在五节点 Paxos 或 Raft 共识集群之上，心想：「这下锁服务绝对不会脑裂了，系统肯定万无一失。」

恰恰相反。即便你的锁服务是用形式化数学证明过、永远只给一个人发钥匙的完美共识系统，只要下游存储层不配合，一次普普通通的进程停顿就能把整套系统的互斥安全撞得粉碎。

### 2.1 15 秒 GC 停顿击穿 10 秒租约：一场人人无辜的数据毁灭

来看一段在生产事故复盘里反复重演的经典剧情【示意】：

假设我们有一套高可用的文件存储服务，每次只能允许一个客户端改写关键配置文件，否则后写者会覆盖前写者的变更导致配置错乱。为此，团队引入了一个强一致的共识锁服务，约定租约时长 `lease_ttl = 10 s`。

1. `t = 0 s`：Client 1 向锁服务申请锁，一切顺利，锁服务在共识日志里记下「Client 1 持锁至 `t = 10 s`」并返回成功。
2. `t = 2 s`：Client 1 读出旧配置，在内存里拼装好新内容 `v1`，手都抬起来准备调用存储服务的 `Write(v1)` 了。就在这一毫秒，JVM 突然触发了一次老年代 Full GC 的 Stop-The-World（STW）全局停顿，整个进程的所有应用线程原地冻结，长达 15 s（从 `t = 2 s` 一直睡到 `t = 17 s`）。
3. `t = 10 s`：外面的世界照常运转。锁服务看到 Client 1 既没有续租也没有释放，10 秒租期已满，于是忠实地履行租约协议，回收锁并开放竞争。
4. `t = 11 s`：Client 2 赶来抢锁，锁服务爽快批准。Client 2 读出配置、计算最新状态 `v2`，在 `t = 13 s` 把 `v2` 写入存储服务并优雅释放锁。
5. `t = 17 s`：冬眠结束，Client 1 揉着眼睛醒了过来。从 Client 1 的程序执行流视角看，上一行指令刚拿到锁，下一行指令就是发 HTTP/RPC 包写存储。它浑然不知洞中方一日、世上已千年，毫不犹豫地把手里攥着的那份过期数据 `v1` 发给了存储服务。
6. `t = 17.1 s`：存储服务收到 `Write(v1)`，它压根不知道外面发生过换锁风波，老老实实把刚刚落盘的 `v2` 覆写成了陈旧的 `v1`。

![僵尸客户端反例：一次 15 秒 GC 停顿如何击穿 10 秒租约并覆盖数据](assets/14-locks-leases-fencing/fig-02.svg)

整场惨案最让人脊背发凉的地方在于：案发现场的三个参与者，单独拿出来看全都是清白的。锁服务在任意一个物理时刻都只把锁授给了唯一一个客户端，从未违背互斥承诺；Client 2 拿的是合法新锁，写的是最新数据；存储服务忠实执行了收到的写指令。可拼在一起，系统还是发生了静默数据损坏（Silent Data Corruption）。

### 2.2 三个最常见的「伪补丁」，为什么全都会被击穿

每当第一次看到这个反例，工程师们总会下意识抛出三个「看起来很聪明」的补丁，但它们在分布式异步模型下全都不堪一击：

- **伪补丁一：「我不用 Java，我用 C++ 或 Rust 写客户端，没有 GC 停顿。」**
  GC 只是进程停顿最出名的背锅侠，绝不是唯一原因。Linux 宿主机发生内存抖动触发 Swap 缺页中断、云厂商热迁移虚拟机（Live Migration）造成的秒级冻结、容器遭遇 CPU CFS 配额节流（Throttling）、甚至一台在磁盘队列里卡死的日志写入线程，都能让 C++ 或 Rust 进程原地停摆数秒到数十秒。更狠的是，就算客户端进程一微秒都没卡，数据包发出去后在网络交换机缓冲队列或内核 TCP 重传队列里晃荡了 12 秒才抵达存储服务，造成的结果与 GC 停顿完全等价[[11]](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)。
- **伪补丁二：「那我在发 `Write` 的前一行代码，检查一下本地时钟看租约过期了没？」**
  这是最容易让人中计的幻觉。假设你在第 100 行检查完 `now() < lease_expire_at`，确认还有 5 秒余量，结果就在第 100 行和第 101 行 `socket.send()` 之间发生了 15 秒停顿，或者内核把包放进网卡缓冲后被交换机延迟了 15 秒。因为「检查租约有效」与「下游存储落盘生效」跨越了网络，两者不可能合并成一个原子操作——这是一个典型的跨节点 TOCTOU（Time-Of-Check to Time-Of-Use）竞态窗口。
- **伪补丁三：「那我用后台守护线程（Watchdog）不停给锁自动续期，把租约拉长到永远不过期？」**
  Watchdog 能缓解正常业务执行耗时超过初始 TTL 的问题，但它挡不住整个进程级停顿（STW GC 或 VM 冻结会让 Watchdog 线程和业务线程一起睡着），也挡不住客户端与锁服务之间的短暂网络分区。一旦 Watchdog 与锁服务失联超过 TTL，锁照样被回收，而业务线程如果恰巧与存储服务网络仍通，就会在浑然不觉中变成僵尸写手。

顺着这条逻辑往下推，只能得出一个冷酷却无可辩驳的定理：**没有任何独立于存储之外的锁服务，能够单靠自身保证共享资源的互斥写入安全。** 锁服务就算把共识算法做到极致，也只能把错误概率压低，绝不可能把错误概率压到零。

### 2.3 终极解法：Fencing Token 栅栏令牌与存储侧高水位

既然拦不住僵尸客户端发包，也拦不住网络延迟送包，唯一能把门真正焊死的关卡，就只剩下数据包最终抵达的终点——存储服务本身。

这就是 Martin Kleppmann 在 2016 年普及、而早在 2006 年 Google Chubby 论文里就以 `Sequencer` 之名落地的核心机制：栅栏令牌（Fencing Token）[[3]](https://www.usenix.org/conference/osdi-06/chubby-lock-service-loosely-coupled-distributed-systems)[[11]](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)。

它的机制简单到只有三行规则，却具备数学级别的确定性：

1. **共识层严格单调发号**：锁服务每成功授予一次锁，都必须附带一个全局严格单调递增的整数令牌（Token）。Client 1 拿到锁时领到 `token = 33`；租约到期后 Client 2 抢到同一把锁，锁服务把令牌推进到 `token = 34`。这个单调递增序列绝不能随着锁服务主节点重启或故障切换而回退，因此发号器本身必须建立在强一致共识日志之上（例如 Paxos 实例号、ZooKeeper 的 `zxid` 或 etcd 的全局 `Revision`）。
2. **客户端透传令牌**：客户端向存储服务发起任何受该锁保护的写操作时，必须在请求里显式携带自己领到的 `token`。
3. **存储侧高水位拦截**：存储服务为该资源持久化维护一个「已见过的最大合法令牌」高水位 `high_water`（初始为 0）。每收到一笔携带 `token` 的写请求，存储服务原子地执行一次比较：
   - 若 $`\text{token} \ge \text{high\_water}`$（对于排他写会话，每次换锁令牌严格增大，高水位随即更新为 $`\max(\text{high\_water}, \text{token})`$），放行写入；
   - 若 $`\text{token} < \text{high\_water}`$，说明发包者必然是一个已经被新主取代的僵尸客户端，存储服务立刻当场拒收，返回过期错误。

![Fencing Token 栅栏令牌机制：用存储侧高水位拒绝僵尸写入](assets/14-locks-leases-fencing/fig-03.svg)

回到刚才那场 15 秒 GC 惨案：Client 2 拿着 `token = 34` 写完 `v2` 时，存储服务已经把高水位推进到了 `hw = 34`。四秒钟后 Client 1 从漫长冬眠里醒来，拿着过期门票 `token = 33` 试图覆写 `v1`，存储服务一眼看出 $`33 < 34`$，干脆利落地一脚把请求踢出门外。

请体会这背后的范式逆转：引入 Fencing Token 之后，整个系统的安全性（Safety）彻底脱离了对物理时钟同步、GC 停顿上限与网络传输延迟的任何假设。即使客户端睡了三天三夜，即使数据包绕着地球飞了十圈才送到，只要它手里拿的是旧朝代的门票，存储层就能用一次无情的整数大小比较守住数据完整性。物理时间与租约退回到了它们本来就该扮演的角色——只负责活性（决定锁多久能被下一个人接管），不再背负安全性（决定数据会不会写坏）的生死重担。

### 2.4 如果下游存储改不动怎么办：Chubby 的 Lock-Delay 折中哲学

现实工程总有骨感的一面。2006 年 Mike Burrows 写下 Chubby 论文时就坦白面对过一个棘手问题：如果受锁保护的下游是个老旧文件服务器或第三方硬件存储，你根本没法给它加上校验 64 位 Sequencer 的代码逻辑，怎么办[[3]](https://www.usenix.org/conference/osdi-06/chubby-lock-service-loosely-coupled-distributed-systems)？

Chubby 给出了一个充满工程智慧的次优妥协方案，叫 `Lock-Delay`（锁延迟 / 静默宽限期）。当一个客户端因为会话超时非正常丢失锁（未体面地主动调用 `Release`）时，Chubby 锁服务不会立刻把这把锁交给下一个排队者，而是强制把锁冻结一段宽限时间（默认上限约 60 s），等这段静默期熬过去了，才允许新客户端拿到锁。

这套做法的盘算很务实：绝大多数网络抖动、重传队列残留包和常规进程停顿都会在几十秒内消散；强行拉出一段真空隔离带，虽说拖慢了故障切换的恢复速度（牺牲了一点活性），却能把绝大多数无栅栏旧存储上的脑裂概率压低好几个数量级。不过 Burrows 也在论文里讲得很明白——`Lock-Delay` 只是给历史遗留系统打的一针止痛剂，绝不是万无一失的数学证明；凡是能够改造协议的现代系统（如 Google 自家的 GFS 与 Bigtable），一律老老实实走 Sequencer 栅栏校验[[3]](https://www.usenix.org/conference/osdi-06/chubby-lock-service-loosely-coupled-distributed-systems)。

---

## 三、2016 年 Redlock 大论战：Kleppmann 与 Antirez 的巅峰交锋

如果说 1989 年的 Leases 与 2006 年的 Chubby Sequencer 奠定了分布式锁的学院与工业正统，那么真正把「分布式锁到底怎么写才对」推上全行业头条、让几乎每一位后端工程师都卷入思辨风暴的，则是 2016 年 2 月那场载入史册的隔空辩论。

交锋的双方个个分量十足：一方是剑桥大学分布式系统研究者、《数据密集型应用系统设计》（DDIA）的作者 Martin Kleppmann；另一方是 Redis 的缔造者、以极简实用主义闻名开源界的意大利程序员 Salvatore Sanfilippo（网名 antirez）。

### 3.1 导火索：为什么 Redis 要发明 Redlock

在单实例 Redis 上写一把轻量锁原本再简单不过：客户端发一条原子命令 `SET resource_name random_value NX PX 30000`（仅当键不存在时设置，并附带 30 秒毫秒级过期时间），解锁时跑一段 Lua 脚本，先校验当前值是否等于自己当初写的 `random_value`，相等再执行 `DEL`，防止锁过期后误删别人刚抢到的新锁[[13]](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)。

问题出在高可用上。如果单台 Redis 宕机了，整套锁服务就不可用。为了容错，工程团队自然会给 Redis 配主从复制（Master-Slave + Sentinel）。可 Redis 的主从复制默认是异步的：

1. Client 1 在 Master 上拿到锁，写入成功返回。
2. 这条 `SET` 命令还没来得及异步复制到 Slave，Master 突然掉电。
3. Sentinel 哨兵将 Slave 提升为新 Master。
4. Client 2 向新 Master 请求同一把锁，新 Master 肚子里空空如也，立刻批准。
5. 结果 Client 1 和 Client 2 同时持有同一把锁。

早在 2013 年，分布式系统「验钞机」Kyle Kingsbury（Aphyr）就在著名的【公开事故】与测试报告 *Jepsen: Redis*[[14]](https://aphyr.com/posts/283-jepsen-redis)里亲手复现过这类异步复制在分区切换下丢失已确认写入的问题。

为了绕开主从异步复制丢锁的死穴，又不想把重量级 Raft/Paxos 共识塞进轻量级的 Redis 里，Antirez 设计了一套名为 Redlock 的多节点算法并写进了 Redis 官方文档[[13]](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)。算法思路非常直观：部署 $`N = 5`$ 台彼此完全独立、不做任何主从复制的 Redis 实例；客户端要加锁时，记下当前时间戳 $`T_1`$，依次向这 5 台实例发送相同的 `SET resource random_val NX PX ttl`（每次设置很短的超时以防被死节点拖慢），等全部尝试完毕记下时间戳 $`T_2`$。只要同时满足两个条件，就宣布加锁成功：

1. 至少在严格多数派（$`\ge 3`$ 台）实例上加锁成功；
2. 整个加锁过程消耗的时间 $`(T_2 - T_1)`$ 严格小于锁的有效期 `ttl`，且最终可用的有效持有时间为 $`\text{ttl} - (T_2 - T_1) - \text{clock\_drift}`$。

如果没凑够 3 台，客户端必须立刻向全部 5 台实例发送解锁脚本清理现场，避免留下半截锁。

### 3.2 Kleppmann 的三记重拳：效率锁 vs 正确性锁、时钟反例与缺失的栅栏

2016 年 2 月 8 日，Martin Kleppmann 在个人博客发表长文《How to do distributed locking》[[11]](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)，直接对 Redlock 发起了一场教科书级别的系统解剖。

第一记重拳，是划清整个分布式锁领域的「第一性问题」：你到底为什么要加这把锁？Kleppmann 把所有加锁需求一刀切成两类：

- **效率锁（Efficiency）**：加锁只是为了省钱、省算力，避免同一件事白做两遍（比如避免两个定时任务重复给同一个用户发一封推销邮件，或者避免缓存失效瞬间一百个线程同时回源查库）。在这类场景下，即便偶发故障导致两个节点同时进了临界区，最多多花一点 CPU 或多发一封重复提醒，不会造成不可逆的数据毁坏。既然如此，单台 Redis 实例就已经够快够省事了，花五倍机器成本去搭 5 节点 Redlock 纯属画蛇添足。
- **正确性锁（Correctness）**：加锁是为了防止并发破坏关键状态（比如两个节点同时改写同一份资金余额、同一份对象存储文件或重复发放不可撤销的金融交易）。在这类场景下，任何一次双持锁都是严重事故，锁算法必须经受最严苛的安全性考验。

第二记重拳，直指 Redlock 无法为正确性锁提供 Fencing Token[[11]](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)。前面第二章已经证明，只要客户端会发生 GC 停顿或网络延迟，不带单调递增 Fencing Token 的锁服务就保不住存储安全。而 Redlock 的 5 台 Redis 实例之间根本不通信、没有共识日志，每个客户端拿到的只是一串本地随机生成的 UUID（`random_value`），用来防止删错别人的锁，根本不是全局严格单调递增的整数。即使你强行给单台 Redis 加一个 `INCR` 计数器，这台机器一挂计数器就断层；若改在多台实例上分别 `INCR`，不同多数派吐出来的数字也无法保证全局单调递增。

第三记重拳最为致命：就算抛开客户端 GC 停顿不谈，Redlock 自身的互斥安全也完全寄托在脆弱的物理时钟假设上。Kleppmann 构造了一个干净利落的 5 节点反例（见下图）：

1. Client 1 向 5 台 Redis 申请锁，成功拿下了 `{A, B, C}` 三台多数派。
2. 此时，处于两个多数派交集位置上的节点 `C` 发生了两种生产环境里极其常见的意外之一：
   - **意外甲（时钟前跳）**：节点 `C` 的系统墙钟被运维手动校时或 NTP 步进（Step）往前猛跳了几十秒，节点 `C` 以为 Client 1 的 TTL 已经到期，立刻把锁键驱逐掉了。
   - **意外乙（延迟落盘重启）**：Redis 默认的 AOF 持久化策略是 `appendfsync everysec`（每秒刷盘一次），或者为了性能干脆关了磁盘持久化。节点 `C` 在收到 Client 1 的锁后还没刷盘就突然断电，几秒钟后迅速重启回来，内存里干干净净，锁凭证不翼而飞。
3. 紧接着，Client 2 发起加锁请求，顺利拿下 `{C, D, E}` 三台多数派（`C` 刚丢了锁，爽快放行）。
4. 此刻，Client 1 以为自己独占 `{A, B, C}`，Client 2 以为自己独占 `{C, D, E}`——两个活生生的客户端在零 GC 停顿的前提下，同时合法地走进了同一个临界区。

![Redlock 安全性反例：时钟跳变与延迟 fsync 如何制造双客户端同时持锁](assets/14-locks-leases-fencing/fig-04.svg)

Kleppmann 由此下了一个极具杀伤力的判词：Redlock 是一个「既不是为了效率（太重，要 5 台独立节点），又保不住正确性（依赖强同步时钟假设且无单调令牌）」的尴尬产物；若真追求正确性，应该老老实实用基于共识的协调服务（如 ZooKeeper、etcd 或 Chubby）配合存储侧 Fencing Token，或者直接利用数据库事务[[11]](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)。

### 3.3 Antirez 的次日反击：工程现实主义的犀利回敬

面对学术大牛的正面拆台，Antirez 的回应速度堪称惊人。仅仅过了一天，2016 年 2 月 9 日，他就在个人站点贴出了长篇反击文章《Is Redlock safe?》[[12]](https://antirez.com/news/101)，逐条接招，同样打得有声有色。

Antirez 的核心反驳集中在三个极具实战说服力的论点上：

1. **「关于延迟重启（Delayed Restarts），我早就写在规范里了」**：针对节点 `C` 崩溃秒启丢失未刷盘锁的反例，Antirez 指出 Redis 官方文档明确提出过「延迟重启」条款——任何宕机恢复的 Redlock 节点，在重新对外提供服务前必须强制静默等待一个完整的最大锁 TTL 周期（或者开启 `fsync=always` 每次同步刷盘），确保它在崩溃前曾经颁发过的所有旧锁在重启接单时都已自然过期[[12]](https://antirez.com/news/101)[[13]](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)。这样一来，未落盘重启制造双锁的漏洞就被堵住了。
2. **「关于时钟跳变，系统工程师本来就不该拿墙钟算耗时」**：针对节点 `C` 时钟被 NTP 猛拽前跳的反例，Antirez 犀利指出，Redlock 并不要求 5 台节点的绝对墙钟对齐，它只需要每台机器各自以大致相同的速率走表即可；只要 Redis 内部与客户端计算耗时都采用操作系统提供的单调时钟（Linux 下的 `CLOCK_MONOTONIC`[[17]](https://man7.org/linux/man-pages/man2/clock_gettime.2.html)，不受 NTP 步进跳变和手动改日期影响），并把 NTP 配置成平滑微调（Slew）而非粗暴步进（Step），时钟前跳反例在规范运维的生产机群里就不会轻易发生。事实上，Redis 服务端在后续演进中也持续加强了单调时钟在内部超时逻辑中的使用。
3. **「关于 GC 停顿，你在哪儿抢锁都一样，而且随机令牌也有用途」**：Antirez 提出了一个相当机敏的反问——如果在客户端与锁服务通信拿到 3/5 确认之后、进入临界区之前发生了长 GC 停顿，Redlock 算法要求客户端在拿到多数派响应后再次读取本地单调时钟，算一遍 `T2 - T1`；如果 GC 恰好发生在收集多数派响应的过程中，算法自己就能检测到耗时超时并主动放弃这把锁。当然，他也坦率承认，如果停顿发生在客户端已经认定加锁成功、正准备发包写下游存储的那一瞬间，没有任何锁算法能靠自己拦住僵尸写。但同时他反唇相讥：既然现实世界里大量外部系统（例如发一封不可撤回的邮件、调一个没有版本号校验的第三方支付网关）本来就不支持 Fencing Token，Redlock 的随机字符串至少能在加锁成功并校验剩余有效期后，配合客户端自身的唯一请求标识，在工程概率意义上提供比单节点 Redis 高得多的可用性与互斥保障[[12]](https://antirez.com/news/101)。

### 3.4 十年后回望这场论战：谁赢了？

这场论战没有裁判举手宣判，双方甚至没有在博客里骂过一句脏话，却成了分布式系统史上含金量最高的公开课。站在十年后的今天回头复盘，我们能非常清晰地看到双方究竟为什么各自说服了一半读者：

- **从严格形式化安全（Safety）角度看，Kleppmann 完胜。** 任何在异步或部分同步模型里把安全性（而不只是活性）押注在「物理时钟不会大跳、网络延迟有硬上界、运维绝不会误操 `ntpdate`、虚拟机绝不会热迁移冻结、崩溃节点绝不会提前拉起」之上的算法，在分布式理论里都属于不安全协议。更关键的是，Redlock 无法签发全局单调递增的 Fencing Token，这就注定它在需要绝对不破坏数据的场景下，永远补不上最后一公里缺口。连 Redis 官方文档后来也在页面顶部加上了醒目提示，专门附上 Kleppmann 与 Antirez 两篇辩论文章的链接，明确提醒读者审慎评估自身对正确性的要求[[13]](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)。
- **从工程复杂度与场景分层角度看，Antirez 同样道出了朴素真相。** 现实世界并不只有「银行核心清算」这一种业务。很多系统只需要一个尽力而为的防重保护机制，而且运维团队已经把 Redis 集群养得滚瓜烂熟，不想为了几个定时任务的互斥去额外维护一套 ZooKeeper 或 etcd 集群。只是正如 Kleppmann 指出的那样，如果真属于这种可容忍极小概率失锁的场景，直接上单主 Redis 往往就够了，5 节点 Redlock 反而卡在了一个「比单机贵五倍、又比共识锁弱一截」的微妙中间地带。

这场辩论最终沉淀成了一条写入无数架构评审清单的金科玉律：**锁服务的选型起点，永远先问「双持锁会不会造成不可逆的数据损坏」，再决定是走便宜的效率锁，还是走「共识发号 + 存储侧 Fencing Token」的正确性锁。**

---

## 四、五大系统的工业实现差异：Chubby、ZooKeeper、etcd、Redis 与 PostgreSQL

从纸面上的租约和栅栏令牌，到一线工程师每天打交道的真实组件，同一套核心理论在不同企业的业务土壤里长出了五种截然不同的工程形态。下面逐一拆开它们的底层机理、源码级细节与踩坑暗礁。

### 4.1 Google Chubby：粗粒度建议锁、Sequencer 与「为什么故意不做得太快」

2006 年 Mike Burrows 在 OSDI 发表的 Chubby 论文[[3]](https://www.usenix.org/conference/osdi-06/chubby-lock-service-loosely-coupled-distributed-systems)，几乎是现代分布式协调服务的总源头（也是 Google 内部第一个大规模跑通 Multi-Paxos 的生产系统，详见 [DIST-04｜Paxos 的九年漂流](./04-paxos-origins.md) 与 Chandra 等人的 PODC 2007 工程回顾[[4]](https://doi.org/10.1145/1281100.1281103)）。

Chubby 最耐人寻味的设计决策，是它明确把自己定位成粗粒度（Coarse-Grained）锁服务，专为「拿一把锁一持就是几小时甚至几天」的场景服务——典型客户是 GFS 和 Bigtable 的主节点选举、以及极小规模的集群根元数据存储。为什么不做成微秒级细粒度锁？Burrows 做过一次冷静的架构权衡：细粒度锁要求极高吞吐与极低延迟，一旦锁服务成了数据面热路径，锁服务抖动就会直接拖垮所有业务；而粗粒度锁的请求频率低几个数量级，哪怕 Chubby 选主切换卡顿几秒钟，正在持锁干活的 GFS Master 根本感知不到。

具体机制上，Chubby 把锁包装成了一套类 UNIX 文件系统接口（每个文件节点就是一个锁，支持排他写锁与共享读锁），并内置了三道极其老辣的防脑裂保护机制[[3]](https://www.usenix.org/conference/osdi-06/chubby-lock-service-loosely-coupled-distributed-systems)：

1. **KeepAlive 阻塞长连接租约**：客户端与 Chubby Master 之间并未采用每秒轮询探活的笨办法，客户端发起一条 KeepAlive RPC 后，Master 故意把这条 RPC 捏在手里一直不回，直到快接近当前租约超时阈值（例如 12 秒）或者有监听事件触发时才回复并顺手把租约往后续期。客户端收到回复后立刻再发下一条 KeepAlive。这种长挂起设计把正常稳态下的网络包数量压到了极低水平。
2. **宽限期（Jeopardy 与 Grace Period）**：一旦客户端在本地租约快到期时还没收到 Master 回复，它不会马上自杀，而是进入约 45 秒的宽限期（Grace Period），先清空本地文件缓存、暂停所有依赖锁的业务动作，并疯狂尝试重连可能已经切换的新 Master；如果在宽限期内接上了新 Master，业务丝滑恢复；若宽限期耗尽仍失联，客户端才正式认定会话死亡。
3. **建议锁 + Sequencer 凭证**：Chubby 的锁是建议锁（Advisory Lock）——不拿锁也能直接读写其他系统，全靠参与者自觉校验。持锁者可以向 Chubby 索取一份不透明字节串 `Sequencer`，里面编码了锁名、读/写模式以及一个 64 位单调递增的生成号（Lock Generation Number）。客户端把 `Sequencer` 附在发给 GFS 或 Bigtable 的 RPC 里，存储服务器既可以拿本地缓存的 Chubby 信息校验，也可以要求 Chubby 核验该生成号是否依然有效且大于历史值。

有趣的历史花絮是，即便 Burrows 反复在内部警告「别把 Chubby 当数据库用，也别疯狂轮询」，当年仍有大批业务团队在 Chubby 里塞进成千上万个小文件、甚至把定时探测循环写成了死循环，逼得 Chubby 团队不得不给客户端库加上激进的本地缓存、事件通知机制，并硬性规定单文件大小上限（约 256 KB）才刹住这股滥用潮[[3]](https://www.usenix.org/conference/osdi-06/chubby-lock-service-loosely-coupled-distributed-systems)。

### 4.2 Apache ZooKeeper：临时顺序节点与化解「惊群效应」的排队艺术

Chubby 虽然名震江湖，但 Google 从未开源过它的代码。四年后的 2010 年，Yahoo 团队在 USENIX ATC 发表了开源替代者 ZooKeeper 的论文[[5]](https://www.usenix.org/conference/usenix-atc-10/zookeeper-wait-free-coordination-internet-scale-systems)，底层基于 ZAB（ZooKeeper Atomic Broadcast）协议[[6]](https://doi.org/10.1109/DSN.2011.5958223)（其协议演进详见 [DIST-05｜跳出单主与重走主流](./05-vr-zab-epaxos.md)）。

与 Chubby 直接提供 `Acquire()` / `Release()` 锁原语不同，ZooKeeper 走了一条「无等待协调原语（Wait-Free Coordination Primitives）」路线：服务端压根没有显式的锁 API，而是把类文件目录树上的节点（znode）切出两个关键属性——临时性（Ephemeral）与顺序性（Sequential），让客户端自己拼装出各式各样的协调配方（Recipes）[[7]](https://zookeeper.apache.org/doc/current/recipes.html)。

如果直接用单个普通临时节点抢锁（所有客户端同时尝试 `create /lock/leader`，谁创建成功谁当主，失败者全部对 `/lock/leader` 注册一个 Watch 监听删除事件），在十来台节点的小集群里风平浪静，可一旦并发争抢者涨到几百上千台，锁一释放就会引爆灾难性的惊群效应（Herd Effect）：ZooKeeper 服务端瞬间向 999 个等待者推送通知，999 个客户端同一毫秒蜂拥而至发起写请求，其中 998 个注定白跑一趟，硬生生把集群带宽和 CPU 打垮。

ZooKeeper 官方锁配方的破局设计堪称队列教科书[[7]](https://zookeeper.apache.org/doc/current/recipes.html)：

1. 每个想抢锁的客户端，都在锁目录下创建一个临时顺序节点：`create -e -s /locks/job/lock-`。ZAB 共识保证服务端原子地给它挂上一个全局严格单调递增的 10 位十进制后缀，例如 `lock-0000000033`、`lock-0000000034`、`lock-0000000035`。
2. 客户端调用 `getChildren(/locks/job)` 拿到当前所有子节点并按后缀排序。如果自己创建的节点序号最小，立刻宣布持锁成功。
3. 如果自己排在后面，绝不监听锁目录，也不监听第一名，只对紧挨在自己前面那一个节点（例如 35 只 `exists(..., watch=true)` 盯住 34）注册一次性 Watch。
4. 前驱节点释放锁或因 Session 超时被自动删除时，ZooKeeper 精准只唤醒排在它身后的那唯一一个继承人。即使队列里排了一万个客户端，每次锁交接的网络唤醒风暴也是精确的 $`O(1)`$。

同时，这套机制天然白送了两份可用的 Fencing Token：既可以直接拿顺序节点的递增后缀号（如 33、34），也可以取创建该节点时 ZAB 日志分配的 64 位全局事务号 `zxid`（`cZxid`）。

不过 ZooKeeper 也有两处令一线工程师掉过无数头发的经典暗礁[[8]](https://zookeeper.apache.org/doc/current/zookeeperProgrammers.html)：
- **Session 超时与 JVM GC 的相爱相杀**：ZooKeeper 的客户端和服务端大多跑在 JVM 上。一旦持锁客户端触发长 GC，心跳断档超过 `sessionTimeout`，服务端就会判定会话失效并删掉它的临时节点把锁发给下家；客户端醒来后会收到 `SessionExpiredException`，可这句异常是在客户端下一次跟 ZooKeeper 说话时才抛出来的——在它没开口之前、刚好拿着旧内存去写下游数据库的那几百毫秒，如果没有传递 `cZxid` 做存储侧栅栏校验，照样发生僵尸覆盖。
- **Watch 的一次性语义与重连空窗**：早期 ZooKeeper 的 Watch 触发一次即失效，如果在收到变更通知到重新注册 Watch 的微小缝隙里节点又变了一次，客户端就会漏掉中间事件，因此标准实践要求收到 Watch 后必须重新全量拉取最新状态，绝不能把 Watch 当成可靠事件流消费。

### 4.3 etcd v3：Raft 共识、Lease 复用与把栅栏写进原子 Txn

到了云原生时代，Kubernetes 把控制面基础设施押在了 CoreOS 开发的 etcd 之上（关于 etcd 底层 Raft 工程实现，详见 [DIST-06｜Raft 的可理解性革命](./06-raft-design.md) 与 [DIST-07｜同一种 Raft，八种工业魔改](./07-raft-in-industry.md)）。

早年 etcd v2 还是内存树结构，键自带 TTL，不仅写放大严重，而且在 2014 年的【公开事故】测试报告 *Jepsen: etcd and Consul*[[15]](https://aphyr.com/posts/316-jepsen-etcd-and-consul)中还暴露过旧版默认非强一致读在网络分区下返回陈旧值的问题。于是团队在 etcd v3 中彻底推倒重来，换上了基于 bbolt 的 MVCC（多版本并发控制）引擎、一等公民 `Lease` 对象，以及把 Fencing 理念原生融入数据模型的原子事务 `Txn`[[9]](https://etcd.io/docs/v3.5/learning/api/)。

![etcd Lease 生命周期与基于 ModRevision 的 CAS 事务防脑裂状态机](assets/14-locks-leases-fencing/fig-05.svg)

etcd v3 的分布式锁设计有三个极其精妙的工程升级：

1. **多键复用同一条 Lease，砍掉心跳风暴**：如果一个节点要同时注册 500 个服务实例和 10 把锁，在 v2 时代得分别给 510 个键续期；在 v3 里，客户端只需调用一次 `LeaseGrant(TTL)` 拿到一个 64 位 `LeaseID`，然后把这 510 个键全部 `Attach` 到同一个 `LeaseID` 上，再用一条 gRPC 双向流 `LeaseKeepAlive` 维持心跳。一旦客户端宕机，Raft Leader 检测到租约过期后绝不偷偷在本地删内存，而是生成一条 `LeaseRevoke` 提案经由 Raft 日志复制到多数派，原子撤销该 `LeaseID` 下挂载的全部 Key，并精确触发 Watch 通知[[9]](https://etcd.io/docs/v3.5/learning/api/)。
2. **用 `CreateRevision` 替代临时顺序号排队**：etcd 官方并发包 `go.etcd.io/etcd/client/v3/concurrency` 里的 `Mutex` 借鉴了 ZooKeeper 的防惊群思想，但写得更简洁[[10]](https://pkg.go.dev/go.etcd.io/etcd/client/v3/concurrency)。抢锁者在前缀 `/my-lock/` 下用自己的 `LeaseID` 拼接出唯一键 `/my-lock/<leaseID>`，通过原子 `Txn` 判断该键的 `CreateRevision == 0`（防止重试时重复创建）后写入。etcd 的 MVCC 引擎为每一次写操作都分配一个随 Raft 日志严格单调递增的全局 64 位 `Revision`；谁的 `CreateRevision` 在当前前缀里最小，谁就持锁，其余竞争者只 Watch 比自己 `CreateRevision` 略小的那个最大前驱键，彻底告别惊群。
3. **原生完整链路栅栏：把 `Txn` 变成锁与存储的合体防线**：如果受锁保护的元数据就存在同一个 etcd 集群里，连额外的存储侧高水位都省了——客户端在修改业务键 `/config/primary` 时，直接发一条原生 Compare-And-Swap 事务：
   `If(CreateRevision("/my-lock/<leaseID>") == myRev) Then(Put("/config/primary", newVal))`
   这条 `If-Then` 在 Raft 状态机里作为单条日志原样原子执行。只要持锁者遭遇 GC 停顿导致租约过期、锁键被删，哪怕一微秒后它把 `Txn` 发了过去，`CreateRevision` 条件也会精准失败，僵尸写被当场拒之门外。而如果业务数据在外部存储（比如对象存储或下游数据库），只需把 `myRev` 作为 Fencing Token 透传给外部存储核验即可。

顺带一提，Kubernetes 在自身 API 层还基于 etcd 封装了一层极其轻量的协调对象 `coordination.k8s.io/v1` 中的 `Lease`[[18]](https://kubernetes.io/docs/concepts/architecture/leases/)。早年 Kubernetes 节点每 10 秒要把整个几十 KB 的 `Node` 对象状态刷一遍 etcd 来汇报存活，大规模集群直接把 etcd 写爆；后来社区把心跳剥离成独立的极小 `Lease` 对象（仅含 `holderIdentity`、`leaseDurationSeconds`、`renewTime`、`leaseTransitions` 几个字段），既支撑上万节点的心跳续租，也驱动 `kube-controller-manager` 与 `kube-scheduler` 的主备选主（Leader Election）。其中 `leaseTransitions` 记录主权交接次数，配合客户端 `resourceVersion`（直接映射自 etcd `ModRevision`）乐观并发控制，把 etcd 的高吞吐续租与防脑裂特性发挥得淋漓尽致。

### 4.4 Redis 单机与 Redlock：极致低延迟的代价清单

前面第三章已经完整拆解了 Redlock 论战，这里聚焦 Redis 锁在生产代码里的三个真实工程细节，也是最容易被业务团队写歪的地方：

- **别用 `SETNX` + `EXPIRE` 两条分开的命令**：早期教程常教人先 `SETNX`，成功后再发 `EXPIRE`。只要客户端在两条命令之间崩溃，这把锁就成了永不过期的死锁。Redis 2.6.12 之后必须使用单条原子命令 `SET key uuid NX PX ttl_ms`[[13]](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)。
- **解锁必须走 Lua 原子脚本核对持锁身份**：直接发 `DEL key` 极其危险——如果 Client 1 卡顿超时、锁已被 Client 2 抢走，Client 1 醒来后一句 `DEL` 会把 Client 2 的锁直接撕掉。必须用原子 Lua 脚本先 `GET` 比对 `uuid` 再 `DEL`。
- **Watchdog 续期救得了长耗时，救不了网络分区与异步切换**：像 Java 生态流行的 Redisson 客户端，默认加锁 30 秒并在后台开定时任务每 10 秒续期一次，只要业务线程没结束就不断延命。这能优雅解决「业务跑了 40 秒把 30 秒锁跑过期」的常见尴尬，却改变不了 Redis 主从异步复制故障切换丢锁的底层事实，也改变不了它没有全局单调 Fencing Token 的硬伤。

### 4.5 PostgreSQL / RDBMS：被严重低估的「同库零脑裂」重武器

很多团队在架构评审时，只要一听到「分布式并发控制」，大脑就条件反射地要引入 Redis 或 etcd，却忘了自己手里本来就握着一座经过五十年锤炼的关系型数据库。

如果受保护的业务状态本来就住在同一个 PostgreSQL（或 MySQL InnoDB）实例或同一分片里，引入外部锁服务反而是把一件单机事务能 100% 原子做完的事，硬生生拆成了跨两个系统的分布式竞态问题。PostgreSQL 原生提供了三把趁手的利器[[16]](https://www.postgresql.org/docs/current/explicit-locking.html)：

1. **悲观行锁 `SELECT ... FOR UPDATE [NOWAIT | SKIP LOCKED]`**：在事务内直接锁住目标数据行，锁的生命周期与 ACID 事务完全绑定。事务提交或回滚、甚至客户端 TCP 连接突然断开，数据库内核自动释放行锁并回滚未提交修改，从根源上消灭了「锁释放了但写还在路上」的僵尸窗口。
2. **咨询锁（Advisory Locks）**：对于没有现成数据行可锁的逻辑资源（比如按租户 ID 做批处理互斥），PostgreSQL 提供内存级轻量咨询锁 `pg_advisory_xact_lock(key)`（事务级，提交自动释放）和 `pg_advisory_lock(key)`（会话级，断连自动释放）[[16]](https://www.postgresql.org/docs/current/explicit-locking.html)。它不写表页、不触发 MVCC 行版本膨胀，且由数据库同一套死锁检测器备用保障。
3. **无锁乐观 CAS 与唯一约束**：连长事务持锁都不需要——在业务表上放一列单调版本号 `version`（或状态机字段），更新时直接写 `UPDATE accounts SET balance = balance - 100, version = version + 1 WHERE id = 42 AND version = 7`；或者对幂等建单直接建唯一索引 `UNIQUE(order_no)`。数据库引擎靠单行原子修改充当了最完美的本地 Fencing Token，吞吐远超长事务行锁。

数据库锁的真正边界在哪里？一是切忌在持锁事务里发跨网络外部 RPC（比如锁住订单行后去调第三方支付接口等 5 秒），那样会把宝贵的数据库连接池迅速耗干，并阻塞 PostgreSQL 的 `AUTOVACUUM` 清理旧版本元组引发膨胀；二是跨库、跨异构存储或无主选主协调时，单库锁管不到外部系统，这时才真正轮到 etcd 或 ZooKeeper 登场。

![五大工业分布式锁与租约实现深度对照：从 Chubby 到 PostgreSQL](assets/14-locks-leases-fencing/fig-06.svg)

为了方便在设计评审时横向拍板，下面把这五大工业实现的关键特性与故障边界压缩成一张速查矩阵：

| 系统 / 实现 | 底层共识与一致性 | 锁原语与防惊群机制 | 过期回收与保活方式 | 单调 Fencing Token | 故障切换下的安全性 | 核心适用边界 |
|---|---|---|---|---|---|---|
| **Google Chubby** | Multi-Paxos（5 节点 Cell） | 粗粒度读写建议锁 + 文件句柄与事件通知 | KeepAlive 长挂起租约 + 45 s 宽限期 + 60 s `Lock-Delay` | 64 位单调 `Sequencer`（锁名+模式+代次） | 强一致不双授；配合下游验 `Sequencer` 可保严格安全 | 小时/天级选主与根元数据，不适合高频细粒度锁 |
| **Apache ZooKeeper** | ZAB 原子广播 | `Ephemeral Sequential` 排队 + Watch 紧邻前驱（$`O(1)`$ 唤醒） | Session 心跳超时自动删临时节点 | 顺序后缀号或 64 位 `cZxid` | 强一致；需下游验令牌拦截 GC 假死僵尸客户端 | 大规模传统大数据生态（HBase/Kafka 旧版/HDFS）选主与协调 |
| **etcd v3** | Raft + bbolt MVCC | `Lease` 绑定前缀键 + 前驱 `CreateRevision` Watch | gRPC 流式 `LeaseKeepAlive`；到期经 Raft 复制删除 | 全局 64 位 `CreateRevision` / `ModRevision` | 强一致；同集群可用原子 `Txn` 完整链路，跨库须透传 `Revision` | 云原生控制面选主、配置协调、低中频强正确性锁 |
| **Redis 单主 / Redlock** | 无共识（单机内存 / 5 节点独立投票） | `SET NX PX` + Lua 校验删除（轮询或 Pub/Sub 唤醒） | 键级毫秒 TTL + 客户端 Watchdog 定时续期 | **无**（随机 UUID 仅防误删，非单调栅栏） | 主从异步切换丢锁；Redlock 怕时钟跳变与未落盘重启 | 亚毫秒级高频效率锁（防缓存击穿、任务去重） |
| **PostgreSQL / RDBMS** | 单主 ACID（或底层同步复制） | 行锁 `FOR UPDATE`、咨询锁 `pg_advisory_xact_lock`、唯一键/CAS | 事务结束或连接断开内核自动释放 + 死锁检测 | 数据库事务隔离与行级 `version` 原生完整链路 | 同库写入零脑裂；跨库外部调用无法直接防护 | 锁与业务数据同库时的金融扣款、库存扣减、订单幂等 |

---

## 五、选型与取舍：效率锁、正确性锁与何时干脆不用分布式锁

吃透了租约、栅栏令牌、Redlock 论战与五大工业实现之后，真实架构落地其实并不复杂。沿着下面这棵三步决策树走一遍，绝大多数团队都能避开「用便宜锁护航核心资金」和「为了防重复拉缓存硬搭一套共识集群」这两个极端。

![分布式锁与租约选型决策树：先划清效率锁与正确性锁](assets/14-locks-leases-fencing/fig-07.svg)

### 5.1 第一步：诚实回答「双持锁会不会出人命」

在评审会上，先把「分布式锁」这个含糊其辞的词拆开，追问业务方一个尖锐问题：如果今天凌晨三点因为网络抖动，有两个工作节点在同一秒钟同时通过了锁校验并跑完了临界区代码，最坏后果是什么？

- **如果最坏后果只是「多算了一遍报表、多查了一次底层库、或极低概率多发了一条无害提醒」**：这把锁就是纯粹的效率锁。直接拿手边现成的单主 Redis 做 `SET NX PX` 加 Lua 解锁，配合合理的业务超时即可。千万别听信某些面试八股文去盲目部署 5 套独立 Redis 跑 Redlock——它不仅把硬件和运维成本乘以五，一旦遇到网络抖动还更难排查，却依然给不了真正的正确性保证。
- **如果最坏后果是「账户扣两遍钱、库存变负数、双主同时往对象存储覆写破坏文件、或两台调度器同时对同一批物理机下发冲突指令」**：这把锁就是正确性锁。从这一秒起，彻底把无栅栏的定时锁请出候选名单。

### 5.2 第二步：能不出库就不出库，优先消灭独立锁服务

确定需要正确性锁之后，第二个问题决定你的系统会不会多长出一块多余的运维赘肉：受保护的资源是不是都在同一个数据库里？

如果是，请直接利用数据库自身的原子能力。对于高并发热点记录（比如秒杀库存或余额扣减），优先用乐观条件更新 `UPDATE ... SET stock = stock - 1, version = version + 1 WHERE id = ? AND version = ? AND stock >= 1`，或者借助唯一索引把重复请求挡在门外；只有在多行复杂校验无法单句完成时，才退回 `SELECT ... FOR UPDATE` 短事务，或者在没有物理行时用 PostgreSQL 的事务级 `pg_advisory_xact_lock`[[16]](https://www.postgresql.org/docs/current/explicit-locking.html)。这套做法最大的美德在于「锁即数据，数据即锁」，不需要维护任何跨系统租约，也不怕客户端 GC 停顿后僵尸复活（连接超时断掉事务自动回滚，连接没断则别人根本拿不到行锁）。

### 5.3 第三步：跨系统强一致正确性锁，必须「共识发号 + 存储验栅栏」成对落地

只有当你要协调的对象跨越多个微服务、涉及无状态计算节点选主（如控制面唯一调度器），或者要保护不支持 ACID 事务的外部存储（如分布式文件系统、对象存储、自研存储引擎）时，才真正需要祭出分布式锁服务——首选已有运维沉淀的 etcd 或 ZooKeeper。

但落地时有一条绝不能打折的硬规矩：把锁服务和存储侧栅栏校验绑定进同一张上线清单。

1. **共识层拿单调令牌**：从 etcd 的 `CreateRevision` 或 ZooKeeper 的 `cZxid` / 顺序号中取出 64 位严格单调整数 `fencing_token`。
2. **存储层落高水位守门**：下游存储把资源状态与 `last_fencing_token` 绑定在同一次原子写里（对象存储可利用条件写 `If-Match` / `ETag` 演化版本，底层块存储可持久化代次 `epoch`），凡遇到 `token < last_fencing_token` 坚决返回不可重试的失锁错误，逼迫僵尸客户端立刻自裁或退位。
3. **万一下游是改不动的第三方接口怎么办**：如果对接的是外部银行网关或无法加高水位校验的 SaaS 接口，换再贵的共识锁也挡不住客户端在发 HTTP 请求前卡死 15 秒的僵尸重发。此时唯一靠谱的工程防线是在协议层补齐业务幂等键（Idempotency Key）——每次意图操作在持久化状态机里生成唯一确定的业务单号，让第三方网关按单号去重；或者在无法幂等的物理动作前，把控制面与执行面的失效后果纳入对账与补偿流（可参考 DIST-13 的 Saga 补偿思想与 DIST-12 的原子提交边界）。

### 5.4 四个容易被忽视的工程细节与失效边界

即便选对了组件，以下四个工程坑仍经常让线上系统在深夜翻车：

- **租约 TTL 不是越短越好，也不是越长越好**：TTL 设得太短（比如 1 秒），一次普通的网卡微突发或轻度 GC 就会触发频繁误切主，导致集群抖动雪崩；TTL 设得太长（比如 10 分钟），真遇持锁节点断电时业务就得干等 10 分钟无法自愈（低可用）。工程上通常将 TTL 设为「正常心跳 RTT 与 P99 停顿之和的 3–5 倍」（例如同城控制面常见 10–30 秒），并在续租周期上留足 3 次以上重试机会（如 TTL 15 秒、每 3–5 秒续约一次）。
- **警惕单调时钟与墙钟混用**：自己写客户端超时检测或租约剩余有效期估算时，务必调用操作系统单调时钟（Linux `CLOCK_MONOTONIC`[[17]](https://man7.org/linux/man-pages/man2/clock_gettime.2.html)、Go `time.Now()` 内部自带的 monotonic 读数、Java `System.nanoTime()`），绝不能拿 `System.currentTimeMillis()` 或 `CLOCK_REALTIME` 做差值，否则一次闰秒或 NTP 回拨就会让客户端算出负数时长或无限延长的假租约。
- **切忌把高 QPS 数据面流量灌进共识锁集群**：ZooKeeper 与 etcd 的每一次加锁、解锁与租约撤销都要走 ZAB/Raft 日志落盘 `fsync`。单组 Raft 集群在常规 SSD 上能稳定承受的写吞吐通常在每秒数千至数万次量级，若拿 etcd 给每秒几十万笔订单逐一加锁，磁盘写入延迟会瞬间飙升，反过来诱发大面积租约续期超时与连锁雪崩。高频细粒度互斥应该按数据分片下沉到分库分表数据库或无锁状态机，把 etcd/ZooKeeper 留给粗粒度选主与分片归属协调。
- **不要混淆「锁服务自身高可用」与「业务临界区正确性」**：即便你的 etcd 集群跨三机房部署了 5 个节点、全年可用性 99.999%，只要客户端拿到锁后往外写数据时不带 `Revision` 校验，它和单机锁在防僵尸覆盖这件事上一样脆弱。

---

## 六、可运行仿真：用 Python 亲手复现 15 秒 GC 僵尸覆盖与 Fencing Token 拦截

纸面推演容易让人觉得「15 秒停顿哪有那么巧」，亲手把状态机跑一遍才能把这根弦绷紧。本仓库内置了零第三方依赖的纯标准库仿真脚本 `tools/sim.py`，直接执行以下命令即可复现第二章的僵尸客户端覆写与栅栏令牌拦截实验：

```bash
python3 tools/sim.py lease
```

在默认参数下，终端会输出如下确定性 JSON 结果：

```json
{
  "lease_ttl_ms": 10000,
  "gc_pause_ms": 15000,
  "client2_write_ok": true,
  "stale_client1_without_fencing_overwrites": true,
  "stale_client1_with_fencing_rejected": true
}
```

逐行对照 `tools/sim.py` 中的 `sim_lease` 逻辑，拆解这五个输出字段背后的精确过程：

1. **停顿压过租期（`lease_ttl_ms: 10000`，`gc_pause_ms: 15000`）**：锁服务授予 Client 1 一份 10 秒租约并签发单调令牌 `token = 33`。Client 1 刚拿完锁就撞上 15 秒 STW 停顿，停顿时长超出租约 5 秒，导致锁服务在 `t = 10 s` 合法回收锁并转授给新到来的 Client 2，同时把令牌单调推进至 `token = 34`。
2. **新主写入推高存储高水位（`client2_write_ok: true`）**：Client 2 携带 `token = 34` 向存储服务写入新值。存储服务初始高水位 `storage_high_water = 0`，校验 `34 >= 0` 通过，落盘成功并将高水位推进至 `storage_high_water = 34`。
3. **无栅栏模式下的静默毁灭（`stale_client1_without_fencing_overwrites: true`）**：第 15 秒结束，Client 1 苏醒并把过期的写请求发往存储服务。在关闭栅栏校验（`use_fencing = False`）的对照分支里，存储服务不检查令牌顺序，直接放行了这次过期写入，`ok1_no_fence` 返回 `true`——新数据被神不知鬼不觉地覆盖。
4. **栅栏令牌的确定性绝杀（`stale_client1_with_fencing_rejected: true`）**：在同一时刻的开启栅栏分支（`use_fencing = True`）里，存储服务执行核心守卫条件 `if token < storage_hw: return False, storage_hw`。由于 $`33 < 34`$，请求被立刻拦在存储门外（`ok1_fenced = False`，故 `not ok1_fenced` 为 `true`），高水位保持 34，业务数据毫发无损。

我们还可以用第一章的租约安全不等式做一次反向数值验证【示意】：假设集群采用标准晶振时钟漂移上界 $`\rho = 2 \times 10^{-4}`$（200 ppm，即每秒最多漂移 0.2 毫秒），同城网络 P99 往返延迟 $`R = 20\text{ ms}`$，租约时长 $`T_{\text{lease}} = 10\,000\text{ ms}`$。仅看物理时钟漂移，10 秒租期内双方时钟误差上限只有：

$$\Delta_{\text{drift}} = T_{\text{lease}} \times \rho = 10\,000 \times 2 \times 10^{-4} = 2\text{ ms}$$

看着是不是小到可以忽略？没错，在绝大多数风平浪静的秒级尺度里，正常晶振漂移确实只有区区 2 毫秒。可一旦计入虚拟化抢占、Full GC 停顿或 NTP 步进跳变，误差瞬间从 2 毫秒跳涨了四个数量级变成 `15 000 ms`，瞬间吞噬整段 10 秒租约。这正是为什么仅靠把时钟同步精度从毫秒压到微秒，永远无法替代存储侧那一行朴素却无坚不摧的整数比较 `token < storage_hw`——击穿租约的往往并非匀速微小的漂移，恰恰是异步世界里防不胜防的离散长停顿。

---

## 参考文献

[1] Cary G. Gray, David R. Cheriton, Leases: An Efficient Fault-Tolerant Mechanism for Distributed File Cache Consistency, ACM SOSP 1989 [https://doi.org/10.1145/74850.74870](https://doi.org/10.1145/74850.74870)

[2] Butler W. Lampson, How to Build a Highly Available System Using Consensus, WDAG 1996 [https://doi.org/10.1007/3-540-61769-8_1](https://doi.org/10.1007/3-540-61769-8_1)

[3] Mike Burrows, The Chubby lock service for loosely-coupled distributed systems, USENIX OSDI 2006 [https://www.usenix.org/conference/osdi-06/chubby-lock-service-loosely-coupled-distributed-systems](https://www.usenix.org/conference/osdi-06/chubby-lock-service-loosely-coupled-distributed-systems)

[4] Tushar D. Chandra, Robert Griesemer, Joshua Redstone, Paxos Made Live: An Engineering Perspective, ACM PODC 2007 [https://doi.org/10.1145/1281100.1281103](https://doi.org/10.1145/1281100.1281103)

[5] Patrick Hunt, Mahadev Konar, Flavio P. Junqueira, Benjamin Reed, ZooKeeper: Wait-free coordination for Internet-scale systems, USENIX ATC 2010 [https://www.usenix.org/conference/usenix-atc-10/zookeeper-wait-free-coordination-internet-scale-systems](https://www.usenix.org/conference/usenix-atc-10/zookeeper-wait-free-coordination-internet-scale-systems)

[6] Flavio P. Junqueira, Benjamin C. Reed, Marco Serafini, Zab: High-performance broadcast for primary-backup systems, IEEE/IFIP DSN 2011 [https://doi.org/10.1109/DSN.2011.5958223](https://doi.org/10.1109/DSN.2011.5958223)

[7] Apache ZooKeeper Documentation, ZooKeeper Recipes and Solutions (Locks) [https://zookeeper.apache.org/doc/current/recipes.html](https://zookeeper.apache.org/doc/current/recipes.html)

[8] Apache ZooKeeper Documentation, ZooKeeper Programmer's Guide: Sessions and Ephemeral Nodes [https://zookeeper.apache.org/doc/current/zookeeperProgrammers.html](https://zookeeper.apache.org/doc/current/zookeeperProgrammers.html)

[9] etcd Documentation, etcd v3 API Learning Guide (Lease, MVCC, Transactions) [https://etcd.io/docs/v3.5/learning/api/](https://etcd.io/docs/v3.5/learning/api/)

[10] etcd Go Client, Package concurrency (Mutex, Session, Election) [https://pkg.go.dev/go.etcd.io/etcd/client/v3/concurrency](https://pkg.go.dev/go.etcd.io/etcd/client/v3/concurrency)

[11] Martin Kleppmann, How to do distributed locking, 2016-02-08 [https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)

[12] Salvatore Sanfilippo (antirez), Is Redlock safe?, 2016-02-09 [https://antirez.com/news/101](https://antirez.com/news/101)

[13] Redis Official Documentation, Distributed Locks with Redis (The Redlock Algorithm) [https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)

[14] Kyle Kingsbury (Aphyr), Jepsen: Redis, 2013-05-15 [https://aphyr.com/posts/283-jepsen-redis](https://aphyr.com/posts/283-jepsen-redis)

[15] Kyle Kingsbury (Aphyr), Jepsen: etcd and Consul, 2014-06-09 [https://aphyr.com/posts/316-jepsen-etcd-and-consul](https://aphyr.com/posts/316-jepsen-etcd-and-consul)

[16] PostgreSQL Official Documentation, Explicit Locking (Row-Level Locks and Advisory Locks) [https://www.postgresql.org/docs/current/explicit-locking.html](https://www.postgresql.org/docs/current/explicit-locking.html)

[17] Linux man-pages, clock_gettime(2) (CLOCK_MONOTONIC vs CLOCK_REALTIME) [https://man7.org/linux/man-pages/man2/clock_gettime.2.html](https://man7.org/linux/man-pages/man2/clock_gettime.2.html)

[18] Kubernetes Official Documentation, Leases (coordination.k8s.io/v1) [https://kubernetes.io/docs/concepts/architecture/leases/](https://kubernetes.io/docs/concepts/architecture/leases/)

---

[目录](./README.md)
