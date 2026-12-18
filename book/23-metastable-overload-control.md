# DIST-23｜前沿番外｜亚稳态故障与背压控制：为什么协议完全正确的系统照样雪崩

> 前面二十二章，我们用数学证明与形式化验证把分布式系统的正确性打磨到了近乎滴水不漏：Paxos 与 Raft 绝不脑裂，Spanner 与 Percolator 绝不破损隔离级别，Fencing Token 绝不放行僵尸旧主。然而走进真实机房，最常见也最致命的多小时全网瘫痪，往往发生在协议代码一行 Bug 都没有的系统上——一次持续十几秒的流量毛刺或缓存抖动早已消退，集群却靠自身死循环把服务拖死数小时，直到值班工程师手动重启或腰斩入口流量才肯松口。读完本章，你能用亚稳态故障三段式力学模型看穿系统自锁的物理根因，掌握 P2C + Peak EWMA、Shuffle Sharding、CoDel + LIFO 与 Vegas / Gradient2 自适应并发限制四件武器，并借可复现仿真与五大工业体系对照，为集群搭起能主动剪断正反馈的背压防线。

## 核心结论

- **共识协议守住了安全性（Safety），却对排队论引发的活性雪崩束手无策**：经典分布式算法证明的是「永不返回错误状态」，但只要真实服务靠近容量拐点且内部暗藏正反馈工作放大器，即便协议零 Bug，一次转瞬即逝的扰动也能将整个集群推入无法自愈的降解稳态 [[1]](https://doi.org/10.1145/3458336.3465286) [[2]](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang)。
- **亚稳态故障（Metastable Failure）遵循「脆弱态 → 触发器 → 自维持回路」三段式力学**：系统在正常水位下表面全绿，却潜伏着重试风暴、缓存击穿、连接重建或 GC 塌陷等工作放大器；一旦瞬时触发器把延迟顶过超时线，放大后的有效负载仍超过降解容量，触发器退去后系统照样锁死在降解盆地 [[1]](https://doi.org/10.1145/3458336.3465286) [[2]](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang)。
- **控制论与组合隔离四件套从四个切面掐断正反馈**：P2C + Peak EWMA 微秒级绕开亚健康慢节点 [[10]](https://doi.org/10.1109/71.963420) [[17]](https://twitter.github.io/finagle/guide/Clients.html)；Shuffle Sharding 用组合爆炸把单租户毒流量的全局爆炸半径压至近零 [[4]](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/)；CoDel 盯驻留时间配合 LIFO 保活新鲜请求、速弃死包 [[9]](https://doi.org/10.1145/2208917.2209336)；基于 Little's Law 的 Vegas / Gradient2 自适应并发限制叠加 ≤10% Retry Budget 与 Full Jitter 退避在源头断环 [[3]](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) [[11]](https://doi.org/10.1287/opre.9.3.383) [[14]](https://github.com/Netflix/concurrency-limits)。
- **单纯扩容买机器治不好亚稳态，必须靠闭环卸载与源头节流**：加 30% 硬件冗余只是把悬崖略微右推，无法消灭正反馈环；在 `tools/sim.py metastable` 仿真中，无保护集群受 15 tick 尖峰触发后在 tick 120 队列堆积到 `11,987.8` 且永不自愈（`recovered_tick: null`），而启用自适应并发限制与 10% Retry Budget 后系统在 tick 35 便彻底恢复归零。
- **五大工业体系在各自层级拼出了互补防线**：AWS 把 Shuffle Sharding 与 Full Jitter 做到极致 [[4]](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/) [[6]](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)，Netflix 将 Vegas / Gradient2 搬进微服务并发控制 [[14]](https://github.com/Netflix/concurrency-limits)，Google SRE 用客户端节流把 503 拒单成本挡在门外 [[7]](https://sre.google/sre-book/handling-overload/) [[8]](https://sre.google/sre-book/addressing-cascading-failures/)，Meta 用亚稳态框架与自适应 LIFO CoDel 治理缓存与 RPC [[1]](https://doi.org/10.1145/3458336.3465286)，Envoy / Finagle 把 P2C Peak EWMA 与 Retry Budget 做成透明底座 [[16]](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking) [[17]](https://twitter.github.io/finagle/guide/Clients.html)。

---

## 协议完全正确，集群照样瘫痪：被共识论文藏在幕后的过载悬崖

回看 [DIST-04](./04-paxos-origins.md) 到 [DIST-18](./18-verification-testing.md)，我们走过了一条高度严谨的理论与工程路径：从 Paxos 法定人数交集、Raft 日志匹配不变式，到分布式事务原子提交、Fencing Token 防僵尸旧主，再到用确定性仿真测试（DST）把罕见的网络分区与乱序 Bug 抓得干干净净。许多工程师打通这条路径后，容易生出一种踏实感：既然核心共识、复制与事务协议在数学上滴水不漏，生产稳定性是不是就高枕无忧了？

真实生产机房很快就会给出一个令人窒息的反例。

设想一座运转良好的大型微服务与存储集群【示意】：底层共识引擎经过多年锤炼，没有任何数据错乱、没有双主脑裂，甚至一台物理机都没宕机。平常下午三点，系统稳态承载 68,000 QPS，全集群设计容量 100,000 QPS，CPU 利用率 55%，P99 延迟稳成一条直线。三点零五分，某次营销弹窗或定时任务突然向入口注入一波持续 15 秒的 135,000 QPS 突发流量——仅比容量高 35%，15 秒后流量就回落回平常的 68,000 QPS。

按线性直觉，15 秒尖峰退去后，积压队列应当在几十秒内被剩余 32,000 QPS 富余吞吐消化干净。可值班大屏上的景象截然相反：三点十分，外部入流早就跌回正常水位，集群全网 CPU 却死死焊在 99%，数据库连接池耗尽，P99 延迟冲破 10 秒超时红线，业务成功率从 99.99% 断崖跌到不足 5%；三点三十分，系统毫无恢复迹象；四点整，即便外部用户流量因页面打不开已自然跌去一半，集群内部依然像陷入流沙一样原地自转、寸步难行。最终，值班团队一行代码没改，仅仅是在接入层强行腰斩 80% 流量或分批重启进程，五分钟后集群竟原地复活，所有指标恢复如初。

这种「触发因素早已消失，系统却靠自身惯性长期死锁在瘫痪态，必须靠剧烈外部干预才能拔出泥潭」的现象，过去二十年里反复出现在全球云厂商、社交网络与支付清算平台的重大事故复盘中 [[2]](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang)。它暴露出一个长期被共识教材轻描淡写的盲区：共识论文证明的是安全性（Safety）——绝不丢提交、绝不读脏数据；至于活性（Liveness），理论证明往往靠一句「假设存在全局稳定时间 GST，此后消息在有限时间 $`\Delta`$ 内送达」便一笔带过。

但在真实物理世界里，处理时间绝非与负载无关的常数。按 M/M/1 排队论模型，当服务率为 $`\mu`$、到达率为 $`\lambda`$、利用率 $`\rho = \lambda / \mu`$ 时，平均响应时间呈非线性双曲线发散：

$$W = \frac{1}{\mu - \lambda} = \frac{1}{\mu(1 - \rho)}$$

利用率 $`\rho`$ 从 0.50 爬到 0.80 时，延迟只涨 2.5 倍，一切看起来温顺可控；一旦 $`\rho`$ 越过 0.90 逼近 1.00，延迟垂直冲向无穷大。更致命的是，真实客户端并不是安静排队的理想泊松源——客户端有超时重发、缓存有过期回源、连接池有探活重连、运行时有垃圾回收。当延迟 $`W`$ 撞破超时线，原本用于提升可靠性的工程机制会集体倒戈，把瞬时拥堵放大成永动机式的持续过载。

![过载与背压控制四代演进：从盲目重试到自适应闭环](assets/23-metastable-overload-control/fig-01.svg)

过去二十多年，过载与背压控制历经四代演化：从早期静态令牌桶与盲目重试，到第二代 P2C Peak EWMA 与 CoDel / LIFO 队列治理，再到第三代 Shuffle Sharding 隔离、客户端节流与 Retry Budget，最终演进至以 Little's Law 与控制论闭环为核心的 Vegas / Gradient2 自适应并发限制与微秒级 Credit 背压。看懂这套武器库的第一步，是拆透幕后黑手——亚稳态故障的力学本质。

---

## 亚稳态故障的三段式力学模型：脆弱态、触发器与自维持正反馈

2021 年以前，工程师们给这类离奇事故起过各种名字：雪崩、级联故障、重试风暴或死亡螺旋。大家各自在事后修补具体的触发点——加缓存预热、调大超时、扩容机器——却始终缺少一套统一解释「为何触发器撤走后系统依然不自愈」的动力学框架。

2021 年 ACM HotOS 上，Nathan Bronson、Abutalib Aghayev、Aleksey Charapko 与 Timothy Zhu 发表了《Metastable Failures in Distributed Systems》[[1]](https://doi.org/10.1145/3458336.3465286)；次年，Lexiang Huang 等人在 USENIX OSDI 2022 上发表实证长文《Metastable Failures in the Wild: Lessons from Real-World Systems》[[2]](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang)，系统剖析了工业界数十起真实故障，正式把物理学中的「亚稳态（Metastability）」确立为分布式过载分析的统一语言。

### 从势能盆地看三段式演化

物理学里的亚稳态十分直观：一颗小球躺在半山腰的浅凹坑里，轻碰一下会晃回坑底（局部稳定）；可若一阵强风把它吹过坑沿，它就会滚入山谷深处的大盆地——哪怕强风两秒后彻底停息，小球也绝不会自己爬回半山腰，除非外部施加足够大的干预能量把它硬抬出来。

分布式系统的亚稳态故障精确复刻了这幅势能盆地图像，由三个阶段首尾相扣：

1. **脆弱态（Vulnerable State）**：系统处于正常稳态，SLO 全绿，外部到达率 $`\lambda_{\text{ext}}`$ 明显低于设计容量 $`C_0`$。但它潜伏着一个隐蔽性质：只要延迟或错误率越过临界线，内部工作放大器（Work Amplifier）就会被点燃，使放大后的有效负载超过降解容量。脆弱态最危险之处在于高度静默——系统上线跑半年可能波澜不惊，值班人员根本不知自己正站在悬崖边。
2. **瞬时触发器（Trigger）**：一次短暂扰动把系统推过势能垒，例如十几秒的流量尖峰、发版导致的缓存冷启动、一条全表扫描慢 SQL、单机数秒 GC 停顿，或短暂网络抖动。传统复盘常把 80% 精力花在追责触发器上，却忽略了真正制造数小时中断的元凶在第三步。
3. **自维持正反馈回路（Sustaining Effect）**：当触发器把队列拉长、延迟顶过临界线后，正反馈放大器接管系统。令外部正常流量为 $`\lambda_{\text{ext}}`$，当前排队延迟 $`W`$ 下放大器额外制造的工作量为 $`\lambda_{\text{amp}}(W)`$，过载折损下的实际有效容量为 $`C_{\text{eff}}(W) \le C_0`$。只要在降解态下满足：

$$\lambda_{\text{ext}} + \lambda_{\text{amp}}(W) > C_{\text{eff}}(W)$$

即便瞬时触发器 100% 消失、外部流量彻底回归平常水位，系统内部仍不断给自己喂进超额负载，把延迟 $`W`$ 死死摁在高位并继续催生新的 $`\lambda_{\text{amp}}(W)`$ [[1]](https://doi.org/10.1145/3458336.3465286) [[2]](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang)。此时系统跌入「降解亚稳态盆地」，放任不管数小时也不会自愈。

![亚稳态故障三段式力学模型：为什么触发器消失后系统照样死锁](assets/23-metastable-overload-control/fig-02.svg)

### 五大经典工作放大器解剖

OSDI 2022 的实证研究梳理了大量真实事故报告，发现把系统锁死在降解盆地里的自维持回路几乎全由五类经典放大器驱动 [[2]](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang)：

1. **重试风暴（Retry Storm）**：最普遍也最具毁灭性。若一个请求穿越网关、聚合层、业务服务共 $`d`$ 跳，每跳都配了失败重试 $`k`$ 次（最多发 $`k+1`$ 次），底层存储面临的理论放大倍数呈指数级增长：
   $$A_{\text{retry}} = (k + 1)^d$$
   按常见配置估算【示意】：3 层调用每层重试 2 次即放大 $`3^3 = 27`$ 倍；每层重试 3 次即飙至 $`4^3 = 64`$ 倍。更糟的是，请求在服务端排完队算完结果时，客户端早已因超时放弃并重发了新包，服务端 CPU 100% 花在无用功上（Goodput 归零），负载却丝毫不减。
2. **缓存穿透与冷启动放大（Cache Miss Amplification）**：高并发系统通常靠内存缓存挡住 99% 读流量，数据库仅按 1% 穿透配比硬件【示意】。若缓存抖动或热键集中过期使命中率从 99% 跌到 90%，看似只跌 9 个百分点，落库流量却暴涨 10 倍。数据库被压慢后查询耗时飙至数秒，回填缓存的请求大量超时，在途老缓存继续到期失效，命中率进一步滑向 70%、50%，系统彻底锁死在「空缓存 + 瘫痪数据库」盆地。
3. **超时重连与握手风暴（Connection / TLS Reconnect Storm）**：下游响应变慢时，连接池或探活误判连接假死而频繁断链重连。每次新建 TCP + TLS 非对称加密握手与会话初始化耗费的 CPU 往往是复用短查询的几十倍；海量重连吃光服务端算力，反过来制造更多探活超时与更多断链。
4. **锁护航与逆行吞吐（Lock Convoy & Retrograde Throughput）**：大量线程在过载时争抢内核互斥锁、连接池或页表锁，陷入上下文切换与 CPU 缓存行抖动；锁持有者被抢占后，后面排成长龙的等待线程（Convoy）一起干等，导致并发度越过拐点后系统总吞吐反倒剧烈倒退，队列雪球越滚越大。
5. **垃圾回收吞吐塌陷（GC Thrashing Loop）**：在 Java、Go 等带 GC 的运行时里，正常低延迟下请求对象在新生代即被廉价回收。一旦排队拉长到数秒，海量在途请求的上下文对象晋升老年代并触发长时间 Stop-The-World Full GC；停顿期间新包继续灌满队列，停顿刚结束老年代再度爆仓，陷入连续 Full GC 死循环。

### 为什么多买 30% 机器治不好亚稳态

面对这类事故，直觉反应往往是加机器扩容。但亚稳态力学指出：增加静态硬件冗余，只能略微抬高触发器需要跨越的势能垒，无法消灭脆弱态本身 [[1]](https://doi.org/10.1145/3458336.3465286)。哪怕给数据库扩容 3 倍，缓存命中率从 99% 跌到 90% 的 10 倍穿透或三层 27 倍重试照样能一击击穿。真正治本必须双管齐下：在前端靠智能路由与组合隔离打碎局部过载、压缩爆炸半径；在队列与准入层靠控制论闭环把正反馈增益死死摁在 1 以下，保证巨浪退去后系统能在几秒内自动滑回正常稳态。

---

## 控制论破局四件套：路由、隔离、队列与自适应背压

当协议层与单机优化走到尽头，分布式系统必须借用排队论、组合数学与经典控制论，从路由、隔离、队列和并发闭环四个层面重塑防御。

### 第一件套：负载均衡从随机轮询到 P2C + Peak EWMA

假设集群有 100 台无状态后端，其中 1 台因坏盘或宿主机邻居抢占退化成 200 ms 的慢节点（其余 99 台为 5 ms）。采用随机或轮询（Round-Robin）分发时，代理依然把 1% 的流量灌向慢节点。看似只有 1%，但若一次前端页面渲染要并行扇出 50 个下游 RPC，按独立概率估算【示意】，整次页面踩中慢节点的概率高达：

$$P(\text{至少命中一次慢机}) = 1 - (1 - 0.01)^{50} \approx 39.5\%$$

仅仅 1% 的灰色亚健康机器，就拖慢近四成终端请求并诱发上游超时重试。

若直接改成「全局最少连接数」或「选全局最低延迟节点」，在多代理并发场景下又会立刻撞上两堵墙：一是惊群效应（Herd Effect），几十个独立代理看到同一台节点此刻最闲，在同一毫秒齐刷刷把流量砸过去把它瞬间打爆；二是快错黑洞陷阱（Fast-Failure Black Hole），一台数据库断链的病节点在 0.2 ms 内秒回 `HTTP 500`，在只看延迟的路由器眼里它快如闪电，结果吸走全网流量造成 100% 不可用。

2001 年 Michael Mitzenmacher 证明了「二选一幂律（Power of Two Choices, P2C）」[[10]](https://doi.org/10.1109/71.963420)：客户端无需全局同步，每次发包只需独立随机抽 $`d = 2`$ 个候选节点并选较轻者，即可将最大队列深度从纯随机的 $`\Theta(\ln n / \ln \ln n)`$ 指数级压低到 $`\Theta(\ln \ln n)`$（与 [DIST-22](./22-distributed-scheduling-placement.md) 调度场景一脉相承），同时彻底消除惊群。

为了在异构机型与灰色慢节点面前精准区分「挂着 3 个 300 ms 慢请求」与「挂着 5 个 2 ms 快请求」，Twitter Finagle 首创并被 Linkerd、Envoy 广泛采用的「P2C + Peak EWMA（峰值指数加权移动平均）」登场 [[17]](https://twitter.github.io/finagle/guide/Clients.html) [[18]](https://linkerd.io/2-edge/features/load-balancing/)。记上次更新距今经过 $`\Delta t`$、时间衰减常数为 $`\tau`$（典型值 10 秒），衰减权重为 $`w = e^{-\Delta t / \tau}`$。Peak EWMA 采取非对称更新策略——一旦新样本 $`r_{\text{new}}`$ 高于当前估计（变慢毛刺），立刻跳变拉高到峰值；只有当节点恢复变快时，才按指数平滑缓慢回落：

$$\text{PeakEWMA}_i(t) = \begin{cases} r_{\text{new}}, & r_{\text{new}} > \text{PeakEWMA}_i(t_{\text{prev}}) \\ w \cdot \text{PeakEWMA}_i(t_{\text{prev}}) + (1 - w) \cdot r_{\text{new}}, & \text{otherwise} \end{cases}$$

随后以预估排队耗时作为 P2C 比较代价：

$$\text{Cost}_i = \text{PeakEWMA}_i \times (\text{in\_flight}_i + 1)$$

这种「慢则秒切、快则缓回」的机制能在微秒级把流量从 GC 停顿或慢盘节点切走，又在恢复期柔和试探防二次打爆；同时对 `5xx` 与连接重置赋予极高惩罚延迟并叠加离群摘除（Outlier Detection），彻底堵死快错黑洞 [[16]](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking) [[17]](https://twitter.github.io/finagle/guide/Clients.html)。

### 第二件套：爆炸半径隔离与 Shuffle Sharding 组合魔法

P2C + Peak EWMA 能绕开单台病机，却防不住多租户场景下的「有毒请求（Poison Pill）」：若 1,000 个租户共享 32 台 Worker，1 个毒租户持续发畸形查询或流量洪峰，共享池下 32 台机器几秒内全军覆没，其余 999 个无辜租户遭受 100% 连坐。若把 32 台硬切成 8 个 4 机静态物理分片，爆炸半径虽降到 $`1/8 = 12.5\%`$，但仍有约 125 个租户彻底陪葬。

AWS 在 Amazon Builders' Library 中公开了其支撑 Route 53 与 Hyperplane 的组合隔离方案——洗牌分片（Shuffle Sharding）[[4]](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/)：不硬切物理小池，而是为每个租户从 $`N = 32`$ 台 Worker 中随机抽取 $`k = 4`$ 台，构成租户专属虚拟分片。组合空间瞬间爆炸至：

$$\binom{32}{4} = \frac{32 \times 31 \times 30 \times 29}{24} = 35{,}960$$

一分钱硬件没加，8 个物理分片摇身变成 35,960 个虚拟分片。当毒租户 T0 把自己名下 4 台 Worker 彻底打穿时，另一正常租户恰好与之重叠 $`x`$ 台的概率严格服从超几何分布【示意】：

$$P(X = x) = \frac{\binom{4}{x}\binom{28}{4-x}}{\binom{32}{4}}$$

逐项代入即可见组合爆炸的威力：

- **零交集（$`x = 0`$）**：$`\frac{20{,}475}{35{,}960} \approx 56.94\%`$，近六成租户完全不受波及。
- **重叠 1 台（$`x = 1`$）**：$`\frac{13{,}104}{35{,}960} \approx 36.44\%`$，手握 3 台健康 Worker，靠客户端 P2C 或健康检查毫秒绕开中毒单机。
- **重叠 2 台（$`x = 2`$）**：$`\frac{2{,}268}{35{,}960} \approx 6.31\%`$，仍有 2 台健康节点兜底。
- **重叠 3 台（$`x = 3`$）**：$`\frac{112}{35{,}960} \approx 0.31\%`$，仍剩 1 台存活节点保底。
- **全部 4 台完全撞车（$`x = 4`$）**：$`\frac{1}{35{,}960} \approx 0.0028\%`$，彻底击穿概率压低到十万分之三以内。

Shuffle Sharding 必须与「故障感知路由」成对生效：虽然至少重叠 1 台的概率约 43%，但只要客户端能识别并绕开自己 4 台里中毒的那 1 台，绝大多数有部分交集的租户依然安然无恙 [[4]](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/)。生产中 AWS 还常先用物理分舱（Cell Architecture）切出硬边界，再在 Cell 内跑 Shuffle Sharding，防止攻击者靠大量试探账号遍历撞库。

![Shuffle Sharding 爆炸半径隔离：32 机每租户抽 4 台压出 35,960 个虚拟分片](assets/23-metastable-overload-control/fig-04.svg)

### 第三件套：队列控制——CoDel 驻留时间与 LIFO 反序求生

即便前端路由与隔离到位，遭遇全局洪峰时单机内部仍会排队。绝大多数 RPC 框架默认采用「FIFO + 固定长度队列」，在持续过载下反而成了亚稳态催化剂：

其一，队列长度（Queue Length）极具欺骗性【示意】。100,000 QPS 的内存查询服务排队 500 个仅等 5 ms，属吸收微突发的健康缓冲；50 QPS 的重型聚合服务排队 50 个就已拖出 1,000 ms 长尾。更麻烦的是单机吞吐随后台 Compaction 或缓存变化实时波动，静态队列长度阈值永远滞后。

其二，FIFO 会制造「零有效吞吐陷阱（Zero Goodput Trap）」【示意】。若客户端超时线为 500 ms，持续过载把 FIFO 排队时间顶到 600 ms，Worker 线程每次从队头取出的请求早已在 100 ms 前被客户端放弃并触发重试；整台机器 CPU 跑满 100%，吐出的响应却 100% 是没人要的僵尸结果，Goodput 跌为 0%，而源源不断的重试把队列永久焊死在 600 ms 以上。

2012 年 Kathleen Nichols 与 Van Jacobson 在 ACM Queue 提出 CoDel（Controlled Delay）算法 [[9]](https://doi.org/10.1145/2208917.2209336)，直指要害：不看队列条数，只盯每个请求真实经历的驻留时间（Sojourn Time）$`d = t_{\text{dequeue}} - t_{\text{enqueue}}`$。CoDel 仅需两个与机器规格无关的通用常数——目标延迟 `target`（如 5 ms）与观测周期 `interval`（如 100 ms）——便能精准区分两类队列：

- **好队列（Good Queue）**：短时突发产生，在 `interval` 窗口内最小驻留时间能回落到 `target` 以下，理应放行吸收毛刺。
- **坏队列（Bad Queue / Standing Queue）**：整整一个 `interval` 内，所有出队请求的最小驻留时间都严格高于 `target`，证明积压无法自然消化。此时 CoDel 切入丢弃态，按平方根倒数加密丢包间隔：

$$\Delta t_{\text{next\_drop}}(n) = \frac{\text{interval}}{\sqrt{n}}$$

随着连续丢包次数 $`n`$ 递增，丢弃频率平稳攀升以匹配拥塞动力学，直到最小驻留时间跌回 `target` 以下才退出丢弃态 [[9]](https://doi.org/10.1145/2208917.2209336)。

把 CoDel 搬进微服务队列时，Meta 与 Google 工程师还叠上了「LIFO（后进先出）反序出队」[[2]](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang) [[7]](https://sre.google/sre-book/handling-overload/)：过载时栈顶最新鲜的请求（刚排 4 ms）最有机会在 500 ms 超时前成功交付，优先执行它们能把 Goodput 稳住 95% 以上；而沉在栈底的超时死包被 CoDel 就地速弃（返回轻量 503），绝不浪费一微秒计算 CPU。再叠加上下游透传的请求 Deadline（出队即查 `now > deadline`），僵尸工作彻底清零。为兼顾平峰公平性，工业实现（如 Meta Adaptive LIFO CoDel）平时走 FIFO，仅在驻留时间突破 `target` 时无缝切入 LIFO。

![队列驻留控制：FIFO 全员超时做无用功 vs LIFO + CoDel 精准卸载](assets/23-metastable-overload-control/fig-05.svg)

### 第四件套：自适应并发限制、Retry Budget 与 Jitter 断环

CoDel 治好了入队后的积压，但要想把服务精准钉在吞吐峰值、绝不滑入逆行退化区，还必须解决准入问题：此刻该允许多少个请求同时在途并发（In-Flight Concurrency）？

数学起点是 John D. C. Little 在 1961 年证明的利特尔法则（Little's Law）[[11]](https://doi.org/10.1287/opre.9.3.383)：

$$L = \lambda \cdot W$$

稳态下在途并发数 $`L`$ 恒等于吞吐率 $`\lambda`$ 乘以平均响应时间 $`W`$。假设服务正常耗时 $`W_0 = 10\text{ ms}`$、合理并发上限 $`L_{\max} = 100`$，最大吞吐 $`\lambda_{\max} = 10{,}000\text{ QPS}`$【示意】。若网关写死一道 10,000 QPS 静态令牌桶，某天因下游变慢导致 $`W`$ 涨到 50 ms，真实容量早已跌到 2,000 QPS，静态阈值却照放 10,000 QPS 进门，瞬间把进程推入 500 并发与 Full GC 崩溃。真正的守恒资源是在途并发 $`L`$，正确的思路是像 TCP 拥塞控制一样，依据观测到的 RTT 梯度动态调节并发窗口 $`L`$：

1. **AIMD（Chiu & Jain 1989）** [[13]](https://doi.org/10.1016/0169-7552%2889%2990019-6)：成功时线性慢增（`limit += 1`），遇超时或 503 时乘性急降（`limit *= backoffRatio`）。实现极简且满足公平收敛，但属于事后被动刹车，锯齿震荡明显。
2. **TCP Vegas（Brakmo et al., SIGCOMM 1994）** [[12]](https://doi.org/10.1145/190314.190317)：不等丢包，直接用无排队基线 $`\text{RTT}_{\text{noLoad}}`$ 与实测 $`\text{RTT}_{\text{actual}}`$ 估算内部排队深度：
   $$Q_{\text{est}} = L \cdot \left(1 - \frac{\text{RTT}_{\text{noLoad}}}{\text{RTT}_{\text{actual}}}\right)$$
   当 $`Q_{\text{est}} < \alpha`$ 时增窗吃满算力，当 $`Q_{\text{est}} > \beta`$ 时提前缩窗防坏队列成型，将服务稳稳钉在拐点处。
3. **Netflix Gradient2（`concurrency-limits` 与 Envoy）** [[14]](https://github.com/Netflix/concurrency-limits) [[15]](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/adaptive_concurrency_filter)：针对纯 Vegas 容易被历史单点极小值误导的痛点，改用短期与长期双 EWMA 延迟比值构造梯度：
   $$\text{gradient} = \max\left(0.5,\; \min\left(1.0,\; \frac{\text{RTT}_{\text{long}}}{\text{RTT}_{\text{short}}}\right)\right)$$
   $$L_{\text{raw}} = L_{\text{old}} \times \text{gradient} + Q_{\text{allow}},\qquad L_{\text{new}} = (1 - s)\cdot L_{\text{old}} + s \cdot L_{\text{raw}}$$
   健康时梯度为 1.0，靠探测余量 $`Q_{\text{allow}}`$ 缓步试探；延迟刚抬头，梯度立刻压向 0.5 快速收紧窗口。而在 10 微秒级数据中心 RPC 前沿，OSDI 2020 的 Breakwater [[19]](https://www.usenix.org/conference/osdi20/presentation/cho) 更进一步，由服务端按自身排队延迟主动发放显式 Credit 额度，客户端拿券才能发包，比被动观测 RTT 反应更快一个量级。

守住服务端大门后，客户端与代理层还必须锁上三把彻底断环的大锁：

- **重试预算（Retry Budget）**：废除「每请求最多重试 3 次」的单兵规则，改为 Finagle 与 Envoy 倡导的全局滑动窗口配额——任意窗口内总重试量严禁超过正常请求量的 10%–20%（另留极小保底并发照顾低 QPS 服务）[[16]](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking) [[17]](https://twitter.github.io/finagle/guide/Clients.html)。偶发丢包时 10% 游刃有余；一旦全网过载，预算瞬间封顶把放大倍数硬锁在 $`\le 1.1\times`$。
- **单层重试铁律**：严禁多层微服务逐跳叠加重试，仅在最外层执行受控重试，内部层遇 `503 / 429` 必须携带不可重试标记原路透传 [[3]](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) [[8]](https://sre.google/sre-book/addressing-cascading-failures/)。
- **指数退避 + Full Jitter**：单纯指数退避会让同时超时的万台客户端在 100 ms、300 ms、700 ms 齐步重撞服务端形成同步惊群；Marc Brooker 证明加入全随机抖动（Full Jitter）能把波峰彻底摊平 [[3]](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) [[6]](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)：
  $$t_{\text{sleep}} = \text{random}\left(0,\; \min\left(T_{\text{cap}},\; T_{\text{base}} \cdot 2^{n}\right)\right)$$

![重试风暴如何跨层放大：盲目重试全网死锁 vs 退避抖动与预算熔断](assets/23-metastable-overload-control/fig-03.svg)

---

## 工业落地与五大企业魔改对照：谁在什么层级掐断了正反馈

理论四件套落进超大规模基础设施后，五家头部工程体系围绕各自业务痛点切出了截然不同的工业刀法。

### AWS：组合隔离与 SDK 级退避构筑多租户防线

面对全球百万级多租户的隔离与突发挑战，AWS 在 Amazon Builders' Library 里沉淀出一套纵深架构 [[3]](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) [[4]](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/) [[5]](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/)：在 Route 53 与 Hyperplane 中先用物理细胞（Cell Architecture）切出独立故障域，再在单 Cell 内运行 Shuffle Sharding；客户端 SDK 的 Adaptive Retry Mode 内置重试令牌桶与 Full / Decorrelated Jitter，后端报错时在客户端主动断流；服务端 Load Shedding 则按请求优先级阶梯卸载，并严令绝不可误杀负载均衡器的健康检查探针，避免引发节点被连环摘除的雪崩。

### Netflix：从 Hystrix 静态舱壁演进到 Gradient2 与 Envoy 校准

初代 Hystrix 的固定线程池与静态并发信号量，在数千个动态演化的微服务面前陷入了无休止的人肉调参泥潭。Netflix 在 2018 年开源 `concurrency-limits` [[14]](https://github.com/Netflix/concurrency-limits) 把 AIMD、Vegas 与 Gradient2 引入微服务入口；随后 Envoy 将其移植为 C++ `AdaptiveConcurrency` HTTP Filter [[15]](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/adaptive_concurrency_filter)，并补上了一项关键工程魔改——周期性 `minRTT` 重新采样窗口：每隔数分钟短暂把并发压低到最小基准值跑几秒，重新标定当下版本与硬件的真实空载延迟基线，彻底消除了长期运行后的基线漂移。

### Google SRE：自适应客户端节流把 503 成本挡在门外

Google 在《Site Reliability Engineering》第 21、22 章指出一个残酷事实 [[7]](https://sre.google/sre-book/handling-overload/) [[8]](https://sre.google/sre-book/addressing-cascading-failures/)：当入流暴涨到容量 10 倍以上时，服务端光解析报文、鉴权并返回 `503 Overloaded` 就足以吃光全部 CPU。为此 Google 在 Stubby / gRPC 客户端部署了自适应客户端节流（Client-Side Throttling）：在本地 2 分钟滑动窗口内记录发出的总请求数 `requests` 与后端真正接受的 `accepts`，发包前按如下概率直接本地拒单：

$$P_{\text{reject}} = \max\left(0,\; \frac{\text{requests} - K \cdot \text{accepts}}{\text{requests} + 1}\right)$$

生产默认 $`K = 2`$（极敏感服务可压到 1.1）【示意】：正常接受率近 100% 时 $`P_{\text{reject}} = 0`$；一旦后端接受率跌破 50%（如发 1,000 次仅被接 300 次），公式立刻算出 $`P_{\text{reject}} = (1000 - 600)/1001 \approx 40\%`$，客户端原地自断四成请求，连一个字节都不往后端发。配合全链路透传的四级重要性标签（`CRITICAL_PLUS` 至 `SHEDDABLE`）、Deadline 裁剪与服务端 LIFO CoDel，形成上下游协同背压网。

### Meta / Facebook：亚稳态建模与超大规模缓存防穿透

作为亚稳态故障理论的策源地 [[1]](https://doi.org/10.1145/3458336.3465286) [[2]](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang)，Meta 在 Memcache / TAO 与 Thrift 网格中把两大核心放大器按死：缓存层借 Lease Token 租约把热键失效后的百倍并发回源合并成单次回源，彻底堵住缓存冷启动穿透；Thrift / Proxygen 服务端全面落地 Adaptive LIFO CoDel，并常态化借助故障注入压测主动探测脆弱态边界，在真正大促前提前暴露隐含正反馈。

### Envoy 与 Twitter Finagle：把 P2C Peak EWMA 与 Retry Budget 做成透明底座

Twitter Finagle 与云原生 Service Mesh 底座 Envoy / Linkerd 将通用背压武器彻底下沉到业务代码无感的代理层 [[16]](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking) [[17]](https://twitter.github.io/finagle/guide/Clients.html) [[18]](https://linkerd.io/2-edge/features/load-balancing/)：Finagle 与 Linkerd 默认提供 P2C + Peak EWMA，Envoy 提供 P2C Least Request、离群摘除以及声明式 `retry_budget`（默认 `budget_percent` 与 `min_retry_concurrency`），让整片集群无需改一行应用代码即可统一戴上 10% 重试紧箍咒。

| 体系 / 底座 | 核心算法与代表机制 | 掐断正反馈的关键层级 | 典型调参陷阱与工程代价 |
|---|---|---|---|
| AWS（Builders' Library）[[3]](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) [[4]](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/) | Shuffle Sharding + Cell 物理分舱 + Full Jitter + SDK 重试令牌桶 | 入口租户路由隔离 + 客户端退避打散 | 需较大 Worker 池（通常 ≥16–32 台）与状态外置，路由层须感知分片映射 |
| Netflix（`concurrency-limits`）[[14]](https://github.com/Netflix/concurrency-limits) [[15]](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/adaptive_concurrency_filter) | Little's Law 自适应并发（AIMD / Vegas / Gradient2）+ 周期 minRTT 校准 | 服务端入口并发准入控制（防排长队） | 多跳服务串联开启易控制环振荡；低 QPS 场景下 RTT 采样噪声偏大 |
| Google SRE（SRE Book）[[7]](https://sre.google/sre-book/handling-overload/) [[8]](https://sre.google/sre-book/addressing-cascading-failures/) | 自适应客户端节流（$`K=2`$）+ 四级重要性卸载 + Deadline + LIFO CoDel | 客户端本地截流（省后端 503 CPU） | 需全链路强规范透传重要性与截止时间，难管控外部第三方客户端 |
| Meta / Facebook（HotOS / OSDI）[[1]](https://doi.org/10.1145/3458336.3465286) [[2]](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang) | 亚稳态三段式建模 + Adaptive LIFO CoDel + 缓存 Lease 防穿透 | 服务端队列反序卸载 + 缓存/存储交界 | 脆弱态高度隐蔽，需常态化混沌故障注入才能提前测出放大器边界 |
| Envoy / Twitter Finagle [[16]](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking) [[17]](https://twitter.github.io/finagle/guide/Clients.html) | P2C + Peak EWMA + Retry Budget（≤10%–20%）+ Outlier Detection | Sidecar / RPC 客户端透明代理层 | Peak EWMA 遇低频冷节点易抖动；代理层本身需防内存积压与叠重试 |

![五大工业界亚稳态与过载治理体系横向对照](assets/23-metastable-overload-control/fig-06.svg)

---

## 可复现仿真剖析：亲眼见证亚稳态死锁、自适应自愈与洗牌隔离

纸上推导再严密，不如直接跑一遍离散时间仿真，亲眼看清一次 15 tick 短尖峰如何锁死整个集群，以及两道控制论防线如何在 5 个 tick 内化险为夷。

执行本仓库内置仿真脚本：

```bash
python3 tools/sim.py metastable
```

输出如下确定性结果：

```json
{
  "without_protection_retry_storm": {
    "final_queue_at_tick_120": 11987.8,
    "post_trigger_peak_queue": 11987.8,
    "trapped_in_metastable_state": true,
    "recovered_tick": null
  },
  "with_adaptive_limit_and_retry_budget": {
    "final_queue_at_tick_120": 0.0,
    "post_trigger_peak_queue": 0.0,
    "trapped_in_metastable_state": false,
    "recovered_tick": 35
  },
  "shuffle_sharding_32w_4per_tenant": {
    "total_possible_combinations": 35960,
    "other_tenants_tested": 999,
    "other_tenants_completely_knocked_out": 1,
    "other_tenants_zero_overlap_pct": 59.0,
    "shared_pool_blast_radius_pct": 100.0
  }
}
```

对照 `tools/sim.py` 的物理模型拆解这三组数字，每一项都精准对应前文的动力学结论：

### 实验一：15 tick 短尖峰如何制造永久性亚稳态死锁

仿真中服务恒定容量为 `100.0 req/tick`，正常稳态外部负载仅 `68.0 req/tick`（留有 32% 富余容量）。全流程运行 120 个 tick，只在 `tick 15..29` 这 15 个 tick 注入 `135.0 req/tick` 瞬时尖峰；从 `tick 30` 起外部流量彻底回落至 `68.0 req/tick`。队列超时阈值设为 `40.0`：超出 40 的排队请求发生超时并触发客户端重试。

- **无保护组（`without_protection_retry_storm`）**：尖峰期每个 tick 净增 35 个排队请求，两三个 tick 后队列立刻冲破 40，点燃了无预算重试放大器（超时按 `1.45` 倍生成重试积压并无上限回灌）。待 `tick 30` 尖峰完全消失、外部流量降回 `68.0` 时，队列仍远在 40 之上，`retry_backlog` 死死顶在 `140.0` 上限，导致有效入流高达 `68.0 + 140.0 = 208.0 req/tick`，超过 `100.0` 容量两倍有余。于是直到 `tick 120`，队列一路飙升到 `11,987.8`（`post_trigger_peak_queue: 11987.8`），`trapped_in_metastable_state: true`，`recovered_tick: null`，彻底锁死在降解盆地里永不自愈。
- **自适应限流 + 10% 重试预算组（`with_adaptive_limit_and_retry_budget`）**：施加完全相同的 15 tick 尖峰，但入口自适应并发限流将准入压在 `capacity * 0.96 = 96.0` 以内（超额速拒，不让队列越过超时线），同时 Retry Budget 将重试严格封顶在基础入流的 `10%`。整个尖峰期系统稳吃近 96% 有效吞吐，完全呼应 SEDA（SOSP 2001）提出的「过载平顶高原」理想曲线 [[20]](https://doi.org/10.1145/502034.502057)；尖峰一退，`tick 35` 起峰值队列即归零（`post_trigger_peak_queue: 0.0`），在 `recovered_tick: 35` 彻底恢复并保持 `0.0` 至 `tick 120`（`trapped_in_metastable_state: false`）。

### 实验二：32 机 Shuffle Sharding 爆炸半径实测

仿真在 32 台 Worker、每租户随机抽 4 台的配置下生成 1,000 个租户（虚拟分片总数 `35,960`），令 1 个毒租户彻底打死其名下 4 台 Worker。在受检的其余 `999` 个租户中，仅 `1` 个租户因 4 台全撞而被完全击穿（对比共享池下 `100.0%` 全员瘫痪），而与毒租户零交集的租户占比达 `59.0%`，落在超几何理论值 $`56.94\%`$ 的正常蒙特卡洛抽样区间内。读者可传入不同 `--seed` 参数复跑验证，隔离红利始终稳如磐石。

---

## 场景选型与适用边界：按放大器类型精准布防

把本章所有算法一股脑堆进同一个系统，只会拉长稳态延迟并造出多级控制环互殴。清醒的架构选型，必须围绕「主导工作放大器」「静态 vs 自适应边界」与「集群规模门槛」做减法。

![亚稳态防线与过载控制：四问架构选型决策树](assets/23-metastable-overload-control/fig-07.svg)

### 按主导放大器挑选首选防线

1. **重试风暴为主**：首选单层重试规范 + ≤10% Retry Budget + Full Jitter 退避 + 客户端自适应节流，把跨层放大倍数从指数级硬压到 $`\le 1.1\times`$。
2. **缓存失效穿透为主**：仅限流网关救不了数据库，必须在缓存与存储交界处部署 Singleflight / Lease 回源合并、概率提前刷新与过期兜底缓存，压平回源尖刺。
3. **连接重连 / TLS 握手风暴为主**：拉长合理空闲连接复用周期、对建连速率独立令牌桶限流、启用 TLS Session Resumption，并让健康检查超时比业务超时更宽容。
4. **慢节点拖尾或 GC 塌陷为主**：前端上 P2C + Peak EWMA 绕开亚健康单机，服务端上 LIFO + CoDel + Vegas / Gradient2 控死在途对象总量，切断 Full GC 燃料。

### 静态令牌桶 vs 自适应并发限制（Vegas / Gradient2）

- **选静态令牌桶 / 固定并发池的场景**：外部第三方 API 或计费套餐存在刚性合同 QPS 上限（绝不能让自适应算法往上试探越界）；接口计算耗时高度恒定（如纯内存加解密，零外部慢依赖）；或者超低 QPS（如 < 10 QPS）接口，样本稀疏会导致 EWMA 梯度噪声失真。
- **选 Vegas / Gradient2 的场景**：查询复杂度跨度大（5 ms 与 500 ms 混跑）、下游缓存或数据库延迟动态漂移、云主机异构混部。落盘时务必警惕多跳控制环共振：优先部署在最靠近瓶颈的扇入汇聚层，若确需多层串联，必须将上下游 `minRTT` 重采样周期与平滑系数错开至少 3 倍。

### Shuffle Sharding 的最小集群门槛与冷启动代价

1. **最小集群规模门槛**：当共享 Worker 池小于 12–16 台时，组合数过小（例如 8 台抽 3 台仅 $`\binom{8}{3} = 56`$，零交集率仅 17.9%【示意】），难以发挥组合隔离威力。通常建议无状态 Worker 池达到 16 台（优选 32 台及以上）再引入 Shuffle Sharding；小集群或超大 VIP 租户直接切物理 Cell 或独占池更省心。
2. **重本地状态服务的长尾冷启动代价**：Shuffle Sharding 最契合无状态网关、代理与轻路由层。若节点本地背着沉重热缓存（如大模型 KV Cache 或百 GB 特征缓存），交叉打散会稀释单机命中率，且扩缩容重映射引发的冷启动长尾本身可能变成新触发器，此时须把热状态外置或改用亲和度路由。

### 三条绝不可碰的过载反模式

- **反模式一：静态高阈值 + 逐跳同步无限重试 + FIFO 无界队列**。经典亚稳态自杀三件套，队列长度掩盖驻留灾难，FIFO 保证 CPU 100% 算死包，多层重试则持续浇油。
- **反模式二：过载卸载误杀健康检查与共识心跳**。Load Shedding 期间若把健康探针或 Raft 心跳一并 503 丢弃，外部控制面会误摘健康节点并把流量砸向幸存者，数秒内引爆整集群多米诺崩溃 [[5]](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/) [[8]](https://sre.google/sre-book/addressing-cascading-failures/)。
- **反模式三：复盘只修触发器、不剪正反馈**。只加缓存预热或错峰脚本却留着无预算重试，无异于只禁烟火不搬油桶，换个新毛刺照样全网瘫痪数小时 [[1]](https://doi.org/10.1145/3458336.3465286) [[2]](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang)。

至此，我们揭开了「协议零 Bug 却照样雪崩」的动力学底牌。下一篇收官番外 [DIST-24](./24-ai-cluster-distributed-algorithms.md)，我们将踏入万卡 AI 训练与推理集群的全新疆场，看同步 AllReduce 屏障、单卡慢节点拖尾放大、跨城 DiLoCo 与大模型推理前缀缓存路由如何改写分布式算法的边界。

---

## 参考文献

[1] Nathan Bronson, Abutalib Aghayev, Aleksey Charapko, Timothy Zhu, Metastable Failures in Distributed Systems (ACM HotOS 2021, pp. 1–7) [https://doi.org/10.1145/3458336.3465286](https://doi.org/10.1145/3458336.3465286)

[2] Lexiang Huang, Matthew Magnusson, Abishek Bangalore Muralikrishna, Salman Estyak, Rebecca Isaacs, Abutalib Aghayev, Timothy Zhu, Aleksey Charapko, Metastable Failures in the Wild: Lessons from Real-World Systems (USENIX OSDI 2022) [https://www.usenix.org/conference/osdi22/presentation/huang-lexiang](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang)

[3] Marc Brooker, Timeouts, retries, and backoff with jitter (Amazon Builders' Library) [https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/)

[4] Colm MacCárthaigh, Workload isolation using shuffle-sharding (Amazon Builders' Library) [https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/)

[5] David Yanacek, Using load shedding to avoid overload (Amazon Builders' Library) [https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/)

[6] Marc Brooker, Exponential Backoff And Jitter (AWS Architecture Blog, 2015) [https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)

[7] Alejandro Forero Cuervo, Sarah Chavis, Handling Overload — Site Reliability Engineering: How Google Runs Production Systems (O'Reilly, 2016, Chapter 21) [https://sre.google/sre-book/handling-overload/](https://sre.google/sre-book/handling-overload/)

[8] Mike Ulrich, Addressing Cascading Failures — Site Reliability Engineering: How Google Runs Production Systems (O'Reilly, 2016, Chapter 22) [https://sre.google/sre-book/addressing-cascading-failures/](https://sre.google/sre-book/addressing-cascading-failures/)

[9] Kathleen Nichols, Van Jacobson, Controlling Queue Delay (ACM Queue Vol. 10, No. 5, 2012) [https://doi.org/10.1145/2208917.2209336](https://doi.org/10.1145/2208917.2209336)

[10] Michael Mitzenmacher, The Power of Two Choices in Randomized Load Balancing (IEEE Transactions on Parallel and Distributed Systems, Vol. 12, No. 10, 2001) [https://doi.org/10.1109/71.963420](https://doi.org/10.1109/71.963420)

[11] John D. C. Little, A Proof for the Queuing Formula: L = λW (Operations Research Vol. 9, No. 3, 1961) [https://doi.org/10.1287/opre.9.3.383](https://doi.org/10.1287/opre.9.3.383)

[12] Lawrence S. Brakmo, Sean W. O'Malley, Larry L. Peterson, TCP Vegas: New Techniques for Congestion Detection and Avoidance (ACM SIGCOMM 1994) [https://doi.org/10.1145/190314.190317](https://doi.org/10.1145/190314.190317)

[13] Dah-Ming Chiu, Raj Jain, Analysis of the Increase and Decrease Algorithms for Congestion Avoidance in Computer Networks (Computer Networks and ISDN Systems Vol. 17, No. 1, 1989) [https://doi.org/10.1016/0169-7552%2889%2990019-6](https://doi.org/10.1016/0169-7552%2889%2990019-6)

[14] Netflix, concurrency-limits: Java-based implementation of adaptive concurrency limits (GitHub) [https://github.com/Netflix/concurrency-limits](https://github.com/Netflix/concurrency-limits)

[15] Envoy Proxy Documentation, Adaptive Concurrency Filter [https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/adaptive_concurrency_filter](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/adaptive_concurrency_filter)

[16] Envoy Proxy Documentation, Circuit Breaking and Retry Budgets [https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking)

[17] Twitter Finagle Documentation, Clients: Load Balancing (P2C + Peak EWMA) and Retry Budgets [https://twitter.github.io/finagle/guide/Clients.html](https://twitter.github.io/finagle/guide/Clients.html)

[18] Linkerd Documentation, Load Balancing (EWMA and Power of Two Choices) [https://linkerd.io/2-edge/features/load-balancing/](https://linkerd.io/2-edge/features/load-balancing/)

[19] Inho Cho, Ahmed Saeed, Joshua Fried, Song Joon Park, Mohammad Alizadeh, Adam Belay, Overload Control for μs-scale RPCs with Breakwater (USENIX OSDI 2020) [https://www.usenix.org/conference/osdi20/presentation/cho](https://www.usenix.org/conference/osdi20/presentation/cho)

[20] Matt Welsh, David Culler, Eric Brewer, SEDA: An Architecture for Well-Conditioned, Scalable Internet Services (ACM SOSP 2001) [https://doi.org/10.1145/502034.502057](https://doi.org/10.1145/502034.502057)

---

[上一篇：DIST-22 分布式调度与容灾放置](./22-distributed-scheduling-placement.md) · [目录](./README.md) · [下一篇：DIST-24 万卡 AI 集群的分布式算法](./24-ai-cluster-distributed-algorithms.md)
