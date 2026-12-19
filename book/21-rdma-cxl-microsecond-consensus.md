# DIST-21｜前沿番外｜微秒级硬件共识：RDMA 单边原语、权限隔离与 CXL 池化内存

> 过去二十年，分布式共识协议几乎全部默认站在「异步不可靠网络 + 毫秒级内核协议栈」的软件假设之上：即便两台服务器紧挨在同一机柜里，一次 Raft 日志复制也动辄耗时 170 微秒到 2 毫秒。可当 NVMe 固态盘、持久内存与 100GbE/400GbE 网卡把硬件往返压进个位数微秒后，操作系统内核与远端 CPU 调度本身反而变成了共识路径上最粗的瓶颈。从双边 RDMA 绕过内核，到 Mu 用单边 RDMA 写叠加网卡级权限吊销把切主从 150 毫秒砍到 950 微秒，再到 CXL 池化共享内存把跨机访存推到 350 纳秒却顺手击穿 Shared-Nothing 故障隔离底线，微秒级共识的每一次提速，本质上都是在用硬件边界重写分布式容错约定。读完本章，你能厘清单边 RDMA 权限隔离的底层机理、看透六大工业路线的魔改取舍，并在物理光速墙与爆炸半径之间做出清醒的硬件架构拍板。

## 核心结论

- **微秒级硬件时代，内核协议栈与远端 CPU 调度是尾延迟的真正元凶**：当同机柜存储与网络延迟跌入 1–50 微秒的「杀手微秒」区间 [[1]](https://doi.org/10.1145/3015146)，经典 TCP/IP + RPC 路径上的系统调用、内存拷贝、中断聚合与远端线程抢占会吃掉 90% 以上的延迟预算。仿真基线显示，同机柜三副本 TCP Raft 的 P50 为 173.16 µs、P99 飙升至 2156.54 µs，P99/P50 膨胀比达 12.45 倍。
- **双边 RDMA 只是「更快的 Socket」，单边 RDMA 才把远端 CPU 踢出热路径**：双边 `RDMA Send/Recv` 虽绕过内核协议栈，仍需远端 CPU 主动轮询接收队列并执行协议逻辑，尾延迟仍受对端抢占与 GC 牵制（仿真 P50 16.47 µs、P99 96.89 µs）；单边 `RDMA Write` 由远端网卡（RNIC）直接经 PCIe DMA 落入已注册内存区（MR）并硬件回包，远端 CPU 零指令参与，从而将提交延迟收敛至 P50 2.75 µs、P99 5.14 µs [[6]](https://www.usenix.org/conference/osdi20/presentation/aguilera)。
- **没有对端 CPU 当门卫，必须把 Fencing 门锁下沉到网卡硬件权限**：单边写的致命隐患在于僵死旧主仍握有远程写密钥（`rkey`），复苏后发出的滞后 DMA 会绕过 Follower 软件逻辑直接写花新主已提交日志。Mu（OSDI 2020）通过「先吊销、后授权」机制，在切主前由 Follower 本地执行 `ModifyQP` 剥夺旧主 `REMOTE_WRITE` 权限，在网卡入口硬截断脑裂报文，既守住 Paxos 安全性，又将故障切换从 150,000 µs 压到 950 µs（157.9 倍提速）[[5]](https://doi.org/10.1145/3293611.3331601) [[6]](https://www.usenix.org/conference/osdi20/presentation/aguilera)。
- **CXL 池化内存把访存压到 350 ns，代价是彻底反转故障域边界**：CXL 2.0/3.0 基于 PCIe 物理层提供缓存一致 `Load/Store` 语义，单跳池化访存比单边 RDMA（2400 ns）快近 7 倍 [[19]](https://computeexpresslink.org/cxl-specification/)。可把多台主机挂在同一台 CXL 交换机与共享内存池下，等于拆掉三机架 Shared-Nothing（单域爆炸半径 33.3%）的物理隔离墙，使单交换机掉电或一致性硬件错乱酿成 100% 爆炸半径。工业界通常用 Pond / TPP 把 CXL 当透明分层内存降本 [[17]](https://doi.org/10.1145/3575693.3578835) [[18]](https://doi.org/10.1145/3582016.3582063)，或叠加 Hydra 式跨故障域纠删码 [[16]](https://www.usenix.org/conference/fast22/presentation/lee)，绝不拿单池冒充多副本容灾共识。
- **光速墙划死了硬件共识的地理半径**：光纤中光速约 200 km/ms（单程 5 µs/km），一旦副本跨越城域可用区（30 km 单程传播即达 150 µs），RDMA 省下的几十微秒协议栈开销便被物理传输延迟淹没，跨区强推 RoCEv2 无损队列还会引爆 PFC 死锁 [[15]](https://doi.org/10.1145/2934872.2934908)。RDMA 共识属于同机柜、同机房的高密近距武器，广域网仍应死守以太网 TCP 共识与批量流水线。

---

## 痛点起源：当「杀手微秒」撞碎内核 TCP 共识的毫秒天花板

回看 [DIST-04](./04-paxos-origins.md) 到 [DIST-08](./08-flexible-quorum-shared-log.md) 的经典共识协议，无论 Multi-Paxos、Raft 还是共享日志，工程落地时都默认站在同一硬件坐标系里：本地落盘用机械盘（随机寻道加落盘约 5–10 ms），跨节点通信走万兆以太网加内核 TCP/IP 协议栈（同机房 RPC 往返约 150 µs–2 ms）。在这个坐标系下，软件协议多跑两次内存拷贝、多触发三次上下文切换，藏在 10 毫秒的磁盘 `fsync` 阴影里几乎看不见水花。

过去十余年，底层硬件以极不均衡的速度撕裂了这个旧平衡。存储介质率先断代：NVMe 固态盘把随机落盘压进 10–50 µs，带断电保护的电池备电 DRAM 与持久内存更将持久化写压至 100–300 ns；网络介质同步跃迁：机架内互联迈入 100GbE / 200GbE / 400GbE，交换机单跳转发跌破 1 µs。

2017 年，Luiz Barroso、Mike Marty、David Patterson 与 Parthasarathy Ranganathan 在《Communications of the ACM》发表《Attack of the Killer Microseconds》[[1]](https://doi.org/10.1145/3015146)，点破了软件栈的尴尬境地：

- **纳秒级延迟（1–100 ns）**：现代超标量 CPU 靠乱序执行窗口、硬件预取与多级缓存，能把几十纳秒访存停顿掩盖得无影无踪。
- **毫秒级延迟（1–20 ms）**：操作系统内核同样游刃有余——线程发起阻塞 I/O，内核花几微秒切换上下文把 CPU 让给就绪线程，切换代价连总延迟的 0.5% 都不到。
- **微秒级延迟（1–50 µs）**：恰好卡在硬件管不住、内核又太笨重的夹缝里。对 CPU 流水线而言，10 µs 等于三万个时钟周期，乱序窗口早已排空；对操作系统而言，走一趟 `sendmsg()` / `epoll_wait()`、触发硬件中断与软中断、再做两次用户态与内核态拷贝，开销本身就达数十微秒，比底层硬件传输还贵数倍。

把同机柜一次标准三副本 TCP Raft 写提交拆开看，时间账单立刻一目了然（【示意】以下分段耗时对应典型同机柜 Linux 内核协议栈与通用 RPC 路径）：

1. **Leader 序列化与系统调用（约 15–25 µs）**：编码日志条目、加锁入队，调 `sendmsg()` 陷入内核，拷贝进 `sk_buff`，依次穿过 TCP 拥塞控制、IP 路由与 qdisc 排队后写入网卡 TX Ring。
2. **物理线缆与 ToR 交换机转发（约 2–4 µs）**：报文经光电转换与机顶交换机查表抵达 Follower 网卡，纯物理传输耗时极短。
3. **Follower 中断聚合、内核协议栈与唤醒（约 40–65 µs）**：网卡 DMA 放入 RX Ring 后触发硬中断或 NAPI 软中断（为防中断风暴，Linux 网卡常开 `rx-usecs` 聚合攒包等待 10–30 µs）；协议栈校验并拷贝至用户态 socket 缓冲区，再唤醒 `epoll_wait()` 线程，若目标核繁忙，CFS 调度器还要叠加排队等待。
4. **Follower 状态机处理与回程（约 50–80 µs）**：反序列化条目、比对 `prevLogIndex` / `prevLogTerm`、追加日志，再原路经内核协议栈与中断送回 `AppendEntriesResponse`。

风平浪静时，这四段就已把同机柜提交钉在 140–180 µs。更致命的是长尾抖动：只要多数派里任意一台 Follower 撞上内存页回收、软中断风暴、邻核争抢或托管语言短暂停顿（STW GC），整笔写入的 P99 立刻弹射到 2 毫秒以上。当业务进入证券撮合引擎（如 Mu 论文评测的 Liquibook [[6]](https://www.usenix.org/conference/osdi20/presentation/aguilera)）、千万级 QPS 内存数据库（FaRM [[7]](https://www.usenix.org/system/files/conference/nsdi14/nsdi14-paper-dragojevic.pdf)）或全 NVMe 云原生共享块存储（PolarFS [[11]](https://www.vldb.org/pvldb/vol11/p1849-cao.pdf)），应用自身逻辑只需 3 µs，套一层 TCP Raft 却平白放大几十到几百倍延迟，软件共识本身成了最大瓶颈。

![微秒级共识的硬件跃迁：从内核 TCP 协议栈到单边 RDMA 与 CXL 内存池](assets/21-rdma-cxl-microsecond-consensus/fig-01.svg)

破局路径唯有沿着硬件栈逐层剥离软件冗余：先用内核旁路与双边 RDMA 踢走操作系统，再用单边 RDMA 绕开远端 CPU，再把 Fencing 校验机制刻进网卡硬件权限表，最后直面 CXL 池化内存带来的亚微秒诱惑与故障域反噬。

---

## 硬件原语第一跳：双边 RDMA 只是「更快的 Socket」，单边 RDMA 才踢走了远端 CPU

在 Linux 生态里，应用通过 `rdma-core` 提供的 `libibverbs` 直接对话 InfiniBand 或 RoCEv2 智能网卡（RNIC）[[20]](https://github.com/linux-rdma/rdma-core)，通信模型围绕四个硬件对象展开：

- **队列对（QP，Queue Pair）**：由发送队列（SQ）、接收队列（RQ）与完成队列（CQ）构成。应用将操作描述子（WQE）写入用户态映射内存并敲响网卡 MMIO 门铃（Doorbell），全程内核旁路，零系统调用与零 `sk_buff` 拷贝。
- **内存区域（MR，Memory Region）**：应用预先注册并锁定一段虚拟内存的物理页（Pin Pages，防止换出），RNIC 在内存转换表（MTT）登记页表映射，并颁发本地密钥 `lkey` 与远端访问密钥 `rkey`。
- **保护域（PD，Protection Domain）**：将一组 QP 与 MR 绑进同一隔离容器；仅当 QP 归属同一 PD 且权限标志匹配时，网卡才放行读写。
- **传输类型**：可靠连接（RC，点对点保序、支持全部单双边原语）与不可靠数据报（UD，无连接、仅支持双边收发，但单个 QP 即可面向全集群通信）。

站在共识协议视角，RDMA 原语裂成双边与单边两大阵营，正是它们的分野决定了尾延迟能否跌进个位数微秒。

### 双边 RDMA（Send / Recv）：砍掉了内核，却没砍掉远端 CPU

双边原语 `RDMA Send` 与 `RDMA Recv` 在语义上与 Socket 收发如出一辙：发送方敲门铃提交 `Send` 前，接收方必须提前在 RQ 挂载空缓冲区（`Post Recv`）。报文抵达接收方 RNIC 后，网卡经 DMA 写入缓冲区并在 CQ 放入完成通知（CQE），接收方 CPU 线程仍需轮询 CQ（或等待中断）、解析协议头、执行共识状态机逻辑，再发回 `RDMA Send` 确认。

早期 RDMA 系统大辩论里，双边原语一度占过上风。Anuj Kalia、Michael Kaminsky 与 David G. Andersen 在 USENIX ATC 2016 [[2]](https://www.usenix.org/conference/atc16/technical-sessions/presentation/kalia)、OSDI 2016 FaSST [[3]](https://www.usenix.org/conference/osdi16/technical-sessions/presentation/kalia) 及 NSDI 2019 eRPC [[4]](https://www.usenix.org/conference/nsdi19/presentation/kalia) 中揭示了关键硬件约束：RNIC 片上缓存（SRAM）只能装下几百个活跃 RC QP 上下文，百节点集群两两建全互联 RC 连接会触发网卡缓存颠簸，被迫经 PCIe 去主机内存慢吞吞换页导致吞吐暴跌；改用 UD 双边 RPC 则每线程仅需一个 QP，且便于应用层批量打包，在通用高扇出 RPC 与分布式事务里表现优异。

可放进只有 3 到 5 个节点的共识组（远不足以撑爆网卡 QP 缓存），双边 RDMA 的短板立刻暴露：Follower CPU 依然站在提交热路径正中央。只要节点存在业务混部、后台快照压缩或几十微秒的调度抢占，挂在 CQ 里的 `AppendEntries` 就得干等远端 CPU 回神轮询。对共识协议而言，双边 RDMA 本质上只是一个没有内核拷贝的更快 Socket——它能把 P50 压到 16 µs 左右，P99 却照样被远端 CPU 抖动拖向 100 µs。

### 单边 RDMA（Read / Write / Atomic）：把远端 CPU 彻底请出热路径

单边原语彻底改写了双端协同范式。发起 `RDMA Write` 或 `RDMA Read` 时，发送方在 WQE 里直接指明远端目标虚拟地址、长度与 `rkey`。报文抵达远端 RNIC 后，网卡硬件查 MTT、校验该 QP 的权限标志位，直接发起 PCIe DMA 读写远端 DRAM（或经 DDIO 写入处理器末级缓存 LLC），并由网卡硬件直接回发传输层 ACK。全程远端 CPU 一条指令不跑、零中断、零线程唤醒，就算远端共识进程正陷入 50 ms GC 停顿或被内核挂起，这条 `RDMA Write` 依然在 2–3 µs 内落稳拿回确认。

![一次复制的三条路径：TCP RPC、双边 RDMA 与单边 RDMA 的微秒级时序拆解](assets/21-rdma-cxl-microsecond-consensus/fig-02.svg)

对照时序图的三条路径，延迟收敛的因果一目了然：

- **路径 ①（TCP RPC）**：穿过软中断、内核拷贝、线程唤醒并撞上紫色调度/GC 卡顿区，多数派提交 P99 飙到 2156 µs。
- **路径 ②（双边 RDMA）**：砍掉内核拷贝，但仍绕道 `Follower 内核/CPU` 泳道，受对端轮询线程牵制，P99 落在 96.9 µs。
- **路径 ③（单边 RDMA）**：从 `Follower 网卡` 直扎 `Follower 内存 MR` 再硬件回 ACK，远端 CPU 休眠丝毫不影响提交，P99 收敛到 5.14 µs。

顺带需要避开一个常见陷阱：RDMA 虽提供单边原子操作 `RDMA Atomic CAS` 与 `Fetch-And-Add`，但拿硬件 CAS 直接争抢共享日志尾指针做无主共识往往得不偿失。Kalia 等人在 ATC 2016 实测指出 [[2]](https://www.usenix.org/conference/atc16/technical-sessions/presentation/kalia)，RNIC 执行远程原子操作需走网卡内部原子缓存与昂贵的 PCIe 锁总线事务，多写者高频争抢同一缓存行时吞吐会暴跌至普通 `RDMA Write` 的十分之一以下，且部分网卡不保证远程 RNIC 原子与本地 CPU 原子之间的全局互斥。因此高性能单边共识普遍达成默契：热路径只跑最轻快的 `RDMA Write` 与 `RDMA Read`。

---

## 硬件共识的生死劫：没有对端 CPU 当门卫，谁来挡住僵死旧主的静默覆盖？

把远端 CPU 请出热路径后，延迟跌进了 2 µs，却顺手捅出了分布式系统最凶险的窟窿：在 [DIST-04](./04-paxos-origins.md) 的 Paxos、[DIST-06](./06-raft-design.md) 的 Raft、[DIST-08](./08-flexible-quorum-shared-log.md) 的 BookKeeper 以及 [DIST-14](./14-locks-leases-fencing.md) 的分布式锁里，Follower CPU 从来不只是被动抄写员，它更是守住共识安全的 Fencing 守门员——靠那行 `if req.term < currentTerm { return Reject }` 或存储侧 Ledger Seal 检查，把滞后旧主的脑裂写入挡在门外。

换成单边 `RDMA Write` 之后，门卫消失了。按以下【示意】时间线推演一次灾难：

1. $`t = 0\text{ µs}`$：Term 1 旧主 L1 握有所有 Follower 日志 MR 的写密钥 `rkey`，成功单边写完 `#1`、`#2` 后，准备往 `#3` 写入 `SET x=1`，却恰在敲门铃前遭遇宿主机调度抢占或拥塞滞留。
2. $`t = 500\text{ µs}`$：集群检测到 L1 失联，合法选出 Term 2 新主 L2；L2 向多数派槽位 `#3` 写入 `SET x=9` 提交并向客户端返回成功。
3. $`t = 620\text{ µs}`$：复苏的旧主 L1 把滞后的 `RDMA Write(offset=#3, payload="T1: SET x=1")` 发了出来。
4. $`t = 622\text{ µs}`$：报文抵达 Follower F1 网卡。RNIC 硬件不懂 Paxos Ballot 或 Raft Term，只机械核对 QP 连接与 `rkey` 写权——两项全绿，随即发起 PCIe DMA 把 `SET x=1` 直接踩进已提交的槽位 `#3`。由于绕过 F1 CPU，进程毫无察觉，线性一致性在静默中彻底崩塌。

![没有对端 CPU 当门卫的灾难：僵死旧主如何用残留 RDMA 写权限写花共享日志](assets/21-rdma-cxl-microsecond-consensus/fig-03.svg)

### 理论破壁与 Mu 的核心洞察：把网卡权限表变成硬件级 Fencing 门卫

破局点来自软硬件协同的精妙反转。2019 年，Marcos K. Aguilera、Naama Ben-David、Rachid Guerraoui、Virendra J. Marathe 与 Igor Zablotchi 在 ACM PODC 2019 发表《The Impact of RDMA on Agreement》[[5]](https://doi.org/10.1145/3293611.3331601)，建立「消息与共享内存混合模型（M&M Model）」，证明 RDMA 带来的不仅是高带宽，更是可动态切换细粒度访问权限的远程共享内存：借助硬件权限的动态吊销与授予，常态共识只需 2 个网络单程延迟（1 RTT），且在多数派内存存活前提下，崩溃容错下界可压缩至 $`n \ge f_P + 1`$ 进程、拜占庭容错可压缩至 $`n \ge 2f_P + 1`$ 进程 [[5]](https://doi.org/10.1145/3293611.3331601)。

2020 年，同一团队在 USENIX OSDI 2020 拿出工程实现 Mu（《Microsecond Consensus for Microsecond Applications》）[[6]](https://www.usenix.org/conference/osdi20/presentation/aguilera)。Mu 的核心思想直击要害：既然 Follower 的 RNIC 每次放行 `RDMA Write` 前都必须在硬件流水线里核对目标 QP 写权限，那就直接把 RNIC 权限表变成硬件 Fencing 门卫。平时稳态下，每个 Follower 日志 MR 严格只对当前唯一 Leader 的 QP 开放 `REMOTE_WRITE`，其余节点 QP 保持只读（`REMOTE_READ`）。切主时，Follower 仅需在本机唤醒控制面，调用 `ibv_modify_qp()`（`ModifyQP`）在本地网卡里瞬间吊销旧主 QP 的写权限，再向新候选主授出写权。

这一「先吊销、后授权（Revoke-Before-Grant）」动作纯在 Follower 本机与本机 RNIC 之间完成，无需旧主响应，不怕旧主卡顿或分区。只要 `ModifyQP` 返回成功，物理闸门即刻落下：旧主 L1 滞后发来的任何 `RDMA Write` 都会在网卡入口撞上权限缺失，被硬件直接丢弃并返回 `Remote Access Error`（NAK），连一字节都碰不到 Follower 内存。

### Mu 协议状态机走查：热路径零 CPU，冷路径亚毫秒收口

![Mu 硬件权限切换状态机：本地 ModifyQP 吊销如何将切主从 150 ms 压到 950 µs](assets/21-rdma-cxl-microsecond-consensus/fig-04.svg)

整套协议严格遵循热冷路径分离：

1. **热路径（稳态 Paxos Phase 2）**：唯一持写权的 Leader 将客户端请求封装为带提案号与首尾哨兵字节（Canary Flags，防止 PCIe DMA 跨缓存行乱序写入导致读出半截残缺条目）的槽位，并行向所有 Follower 日志区 `log[next_slot]` 发起一轮单边 `RDMA Write`。只要 Leader 在本地 CQ 收齐多数派网卡硬件 ACK，该槽位即安全提交，Leader 直接应用状态机回复客户端；Follower 状态机线程只需按自身节奏后台轮询本地内存日志尾指针顺序回放即可，完全不拖累写提交延迟 [[6]](https://www.usenix.org/conference/osdi20/presentation/aguilera)。
2. **拉取式故障探测**：传统推式心跳一旦缩到百微秒会引发中断风暴。Mu 让每个节点在内存维护单调递增心跳计数器，后台线程用极轻量的单边 `RDMA Read` 定期拉取 Leader 心跳槽位，不打扰 Leader CPU 也能在数百微秒内察觉停滞。
3. **冷路径（本地吊销 + 单边扫尾，Paxos Phase 1）**：Follower 响应更高 Ballot 选主请求时，先调本地 `ModifyQP` 剥夺旧主 `REMOTE_WRITE` 权限，再登记新 Ballot 并授予新候选主独占写权。新主凑齐多数派授权后，用单边 `RDMA Read` 扫描多数派日志尾部，按 Paxos 规则挑选各未决槽位中最大 Ballot 对应的值并抚平空洞，对齐后立刻切回 1-RTT 单边热路径。

在真实 InfiniBand 集群上，Mu 复制小内存请求的常态中位数低于 1.3 µs（P99 仅 1.6 µs），端到端切主收敛在 1 ms 以内，将复制延迟与切主延迟分别比先前 RDMA 共识系统压低至少 61% 与 90% [[6]](https://www.usenix.org/conference/osdi20/presentation/aguilera)。

### 藏在微秒底下的三颗硬件暗雷

把单边 RDMA 共识搬进真实数据中心，还必须跨过三道硬坎：

- **暗雷一：RoCEv2 无损网络的 PFC 死锁与暂停帧风暴**。绝大多数云数据中心用通用以太网跑 RoCEv2 而非专用 InfiniBand。RoCEv2 对丢包极度敏感（尾丢包引发 Go-Back-N 重传瞬间把延迟打回毫秒），因此机房常开启基于优先级的链路流控（PFC）。微软在 SIGCOMM 2015（DCQCN [[14]](https://doi.org/10.1145/2785956.2787484)）与 SIGCOMM 2016 [[15]](https://doi.org/10.1145/2934872.2934908) 披露了惨痛教训：微突发、路由环路或异常网卡狂发 Pause 帧会触发交换机级联反压、队头阻塞甚至整网树形死锁，必须配套部署基于 ECN 的端到端拥塞控制 DCQCN 与交换机 PFC Watchdog。
- **暗雷二：内存掉电持久化缺口**。纯 DRAM 多数派复制只防节点独立崩溃，不防机房双路齐断电。补齐持久性要么像 FaRM 那样在机架配电池备电模块（UPS）让 DRAM 断电自动刷 SSD [[8]](https://doi.org/10.1145/2815400.2815425)，要么接持久内存 / RDMA Flush 扩展原语，或接受异步 NVMe 落盘边界。
- **暗雷三：`ModifyQP` 的控制面延迟波动**。不同型号 RNIC 执行一次 `ibv_modify_qp()` 耗时在几十到数百微秒不等，且高频修改会冲击网卡固件，因此稳态热路径绝不可混入任何权限修改动作。

---

## 下一跳边界：CXL 2.0/3.0 池化共享内存如何把延迟压进 350 ns，又如何击穿 Shared-Nothing？

当单边 RDMA 把跨机复制压到 2.4 µs 左右，体系结构界又往前迈了一步：能不能彻底省掉网卡封包、队列门铃与完成队列轮询，把共享内存直接挂到 CPU 的 PCIe 总线上，让多台服务器用普通 `Load/Store` 指令读写同一片物理内存？

CXL（Compute Express Link）标准 [[19]](https://computeexpresslink.org/cxl-specification/) 复用 PCIe 5.0/6.0 物理层，定义了 `CXL.io`、`CXL.cache` 与核心的 `CXL.mem` 三条子协议。随着规范从 CXL 1.1（单机扩展）走到 CXL 2.0（单级交换机与内存池化 MLD），再到 CXL 3.0/3.1（多级交换织网与基于硬件反向失效 Back-Invalidation 的跨主机共享缓存一致性）[[19]](https://computeexpresslink.org/cxl-specification/)，访存延迟阶梯被压缩至全新量级：

- **本地直连 DRAM**：约 90 ns；
- **CXL 2.0/3.0 单交换机池化共享内存**：约 350 ns（约本地 DRAM 的 3.9 倍）；
- **单边 RDMA 远程写**：约 2,400 ns（约 CXL 单跳的 6.9 倍、本地 DRAM 的 26.7 倍）。

350 纳秒的诱惑极大，让人忍不住畅想在共享 CXL 内存池里放一份日志，直接用原子指令完成亚微秒跨机同步。可只要退后一步看电源线和交换芯片，反噬立刻浮出水面。

### 故障域边界大反转：从 33.3% 到 100% 的爆炸半径

经典分布式共识能扛住机房故障，根基在于 Shared-Nothing（无共享）物理故障隔离假设。在三机架三副本集群里，每个副本拥有独立 CPU、DRAM、电源、网卡与机顶交换机；Rack 1 整架掉电只损失 33.3% 副本，其余 66.7% 副本立刻凑齐多数派继续服务。

反观单交换机 CXL 池化共享内存：Host-A、Host-B 等计算节点经 PCIe/CXL 线缆汇聚到同一台 CXL 交换机与共享内存机箱。表面上跑着多台独立主机，底层数据却全收敛进同一共享硬件域里。一旦这台 CXL 交换机掉电、固件卡死、PCIe 链路触发毒化错误（Poisoned TLP），或者 CXL 3.0 的硬件目录一致性引擎（Snoop Filter / Back-Invalidation）因某主机异常复位而锁死，池内 100% 数据瞬间集体失联——爆炸半径从 33.3% 直接拉满到 100%。

![故障域边界大反转：三机架 Shared-Nothing（33.3% 爆炸半径）vs CXL 单交换机共享池（100%）](assets/21-rdma-cxl-microsecond-consensus/fig-05.svg)

此外，CXL 共享内存还暗藏两道一致性与隔离陷阱：

1. **缓存撕裂与刷盘语义迷雾**：在非硬件一致的 CXL 2.0 共享池里，CPU `Store` 数据会滞留于本机 L1/L2/L3 缓存，主机若在 `clwb` + `sfence` 完成前断电，共享池里就会残留写了一半的撕裂日志；即便底层配备全链路持久化冲刷（GPF），共识协议仍须靠校验和与尾指针原子推进来判别完整性。
2. **故障传导放大**：Shared-Nothing 架构下某台主机内核崩溃（Kernel Panic）绝不会拖死邻机；但在紧耦合 CXL 总线上，异常主机若触发反向失效超时或持共享锁崩溃，若缺乏严格的 PCIe DPC 硬件隔离与无等待数据结构保护，极易连带阻塞同池其他主机。

### 工业界的清醒定位：分层内存降本归 Pond/TPP，高可用韧性靠跨池纠删码

看清这层物理反差后，头部云厂商的首代 CXL 落地论文极其克制——他们先把 CXL 用在了「消灭内存搁浅」而非「替代多机架共识」：

- **Microsoft Azure Pond（ASPLOS 2023 杰出论文）**[[17]](https://doi.org/10.1145/3575693.3578835)：针对云主机 CPU 卖光但内存闲置的「内存搁浅」痛点，Pond 用 CXL 2.0 组建 8–16 插槽小内存池，结合机器学习预测虚拟机对内存延迟的敏感度，最终削减云平台 7% DRAM 成本且将性能损耗压在 1%–5%。它明确把 CXL 池当作易失扩展内存，容灾仍交由上层跨机架多副本备用保障。
- **Meta TPP（Transparent Page Placement，ASPLOS 2023）**[[18]](https://doi.org/10.1145/3582016.3582063)：在 Linux 内核层实现冷页降级到 CXL、热页晋升回本地 DRAM 的透明分层放置（核心补丁已入 Linux 5.18+），实测跑出接近全本地内存 99% 的性能，较默认 Linux 最高提升 18%。
- **Hydra（USENIX FAST 2022）**[[16]](https://www.usenix.org/conference/fast22/presentation/lee)：若要让远程内存真正扛住节点与域级故障，Hydra 给出了蓝本——对远程内存页施加在线纠删码，配合 CodingSets 放置算法把分片打散到独立故障域，在维持个位数微秒访问延迟的同时，把多机并发共死丢数概率降低约 10 倍，且比纯内存复制节省 1.6 倍内存开销。

这三项工作共同划清了红线：单交换机 CXL 池是高速共享扩展内存，不可替代独立故障域副本；只有跨多个物理独立池或机架叠加复制或纠删码，亚微秒共享内存才具备承载状态机复制的容错资格。

---

## 工业落地与系统级魔改对照：六条微秒级路线的取舍

过去十年，六类代表性微秒级系统分别踩在各自最痛的业务场景与硬件基础设施上，在单双边原语、Fencing 手段、持久介质与吞吐重心之间走出了六条泾渭分明的工程路线。

### 1. Microsoft FaRM / FaRMv2：电池备电 DRAM 叠加单边 RDMA 事务

微软研究院在 NSDI 2014 [[7]](https://www.usenix.org/system/files/conference/nsdi14/nsdi14-paper-dragojevic.pdf) 与 SOSP 2015 [[8]](https://doi.org/10.1145/2815400.2815425) 推出的 FaRM 直接瞄准强一致分布式内存事务（对照 [DIST-13](./13-distributed-transactions.md) 与 [DIST-12](./12-2pc-3pc-xa.md)）。它靠三把垂直整合手术刀跑出千万级 TPS 与数十微秒提交：机架级锂电池备电模块（UPS）保证断电自动刷 SSD，使单边写入远程 DRAM 环形日志即等价于持久化落盘；事务读阶段用纯单边 `RDMA Read` 配合乐观并发控制（OCC）与版本号校验，几乎零对端 CPU 开销；提交阶段用并行 `RDMA Write` 压缩 2PC 往返，并由配置管理器（CM）与精准租约处理故障恢复。代价是深度绑定定制机架备电硬件，难以直接搬上普通公有云虚机。

### 2. Cornell Derecho：放弃小包争艳，用共享状态表把 RDMA 带宽打满至 16 GB/s

康奈尔大学在 ACM TOCS 2019 推出的 Derecho [[9]](https://doi.org/10.1145/3302258) [[10]](https://github.com/Derecho-Project/derecho) 专攻 100Gbps RDMA 上的超大吞吐流式状态复制。它将轻控制面与大数据面彻底拆成无锁数据流：数据面用 RDMC（二项式管道多播）切块接力转发，把全集群每张网卡双向带宽同时吃满；控制面维护一张共享状态表（SST），每节点仅用单边 `RDMA Write` 更新自己独占行的单调计数，再靠本地轮询与单调谓词求值判定提交。结果单分片峰值吞吐高达 16 GB/s、每秒处理数百万事件，取舍是超小消息单笔延迟不如 Mu，且视图变更仍需短暂静默切换。

### 3. EPFL Mu：纯单边写 + 本地 `ModifyQP` 权限吊销，专攻微秒级小消息 SMR

Mu [[6]](https://www.usenix.org/conference/osdi20/presentation/aguilera) 聚焦通用小消息状态机复制，把稳态压至 1.3 µs 中位数（P99 1.6 µs）、切主压至 1 ms 以内，成为金融撮合（Liquibook）与高频内存键值库（Redis / Memcached / HERD）在同机房强一致复制上的标杆；其边界则是依赖可信 RNIC 硬件权限语义且默认驻留内存。

### 4. Alibaba PolarFS / PolarDB：用户态 RDMA + SPDK + ParallelRaft 解除存储队头阻塞

阿里云 PolarFS（PVLDB 2018）[[11]](https://www.vldb.org/pvldb/vol11/p1849-cao.pdf) 坐拥全用户态 RoCEv2 RDMA 与 SPDK + NVMe SSD 硬件基础设施，却撞上了标准 Raft 严格顺序提交制造的块存储队头阻塞：哪怕相邻两条 I/O 写入完全不重叠的磁盘逻辑块地址（LBA），前面一条偶发盘抖动也会卡死整条流水线。PolarFS 用 ParallelRaft 破局：日志携带 Look-Behind 缓冲区记录前序未确认 LBA，凡无地址冲突即可乱序确认、提交并落盘；代价是切主时必须新增复杂的 Merge 阶段向多数派收集并抚平乱序空洞，用罕见切主复杂度换取日常满载微秒级并发。

### 5. DARE 与 APUS：早期纯单边先驱与零代码改动透明代理

ETH Zurich 的 DARE（ACM HPDC 2015）[[12]](https://doi.org/10.1145/2749246.2749267) 率先用纯单边 `RDMA Write` 加 `CAS` 跑通无等待状态机复制，但因缺少 `ModifyQP` 细粒度权限切换，切主流程偏重。香港大学的 APUS（ACM SoCC 2017）[[13]](https://doi.org/10.1145/3127479.3128609) 则走透明兼容路线，在用户态拦截未修改 Redis / MySQL 的 Socket 输入流，用 RDMA Fast Paxos 并发定序复制，把业务改造成本降为零，代价是代理拦截引入额外微秒开销。

### 6. Pond / TPP / Hydra：内存池化与远程内存韧性的清晰边界

Pond [[17]](https://doi.org/10.1145/3575693.3578835) 与 TPP [[18]](https://doi.org/10.1145/3582016.3582063) 证明了 CXL 350 ns 池化内存最稳妥的落点是透明冷热分层与削减 DRAM 成本；Hydra [[16]](https://www.usenix.org/conference/fast22/presentation/lee) 则补齐了远程内存高可用拼图，用跨故障域纠删码对抗单池共死风险。

![微秒级硬件共识与远程内存系统工业对照：FaRM、Derecho、Mu、PolarFS 与 CXL 池化方案](assets/21-rdma-cxl-microsecond-consensus/fig-06.svg)

| 系统 / 论文 | 底层硬件与通信原语 | 防脑裂与并发控制机制 | 稳态延迟与吞吐特征 | 故障切换与主要工程代价 |
| :--- | :--- | :--- | :--- | :--- |
| **Microsoft FaRM / FaRMv2** [[7]](https://www.usenix.org/system/files/conference/nsdi14/nsdi14-paper-dragojevic.pdf) [[8]](https://doi.org/10.1145/2815400.2815425) | 单边 `RDMA Read` 读远程对象 + `RDMA Write` 写环形日志；机架电池备电非易失 DRAM（UPS） | 乐观并发控制（OCC）+ 版本号校验 + 精简 RDMA 2PC；配置管理器（CM）与毫秒级租约 | 事务读几乎零对端 CPU 开销，单集群实现千万级 TPS 与数十微秒强一致分布式事务 | 强绑定定制机架备电硬件保证断电不丢 DRAM；软硬件垂直耦合，跨云移植门槛高 |
| **Cornell Derecho** [[9]](https://doi.org/10.1145/3302258) [[10]](https://github.com/Derecho-Project/derecho) | 控制面用单边 `RDMA Write` 维护共享状态表（SST）；数据面用 RDMC 二项式管道多播 | 单写者独占 SST 行 + 无锁单调谓词求值；定序流与大数据流彻底解耦 | 100Gbps RDMA 下单分片峰值吞吐高达 16 GB/s、每秒数百万事件，吃满全网线速 | 重吞吐轻超小包单笔延迟；成员视图变更（View Change）需短暂静默切换新视图 |
| **EPFL Mu** [[6]](https://www.usenix.org/conference/osdi20/presentation/aguilera) | 稳态纯单边 `RDMA Write` 直写 Follower 日志 MR；后台轻量 `RDMA Read` 轮询心跳 | 本机 `ModifyQP` 硬件级吊销旧主写权（Revoke-Before-Grant），网卡入口硬拒脑裂报文 | 小消息内存复制中位数低至 1.3 µs（P99 1.6 µs），仿真 P50 2.75 µs / P99 5.14 µs | 依赖可信 RNIC 硬件权限语义；默认面向内存状态机，落盘持久化需另接持久介质 |
| **Alibaba PolarFS** [[11]](https://www.vldb.org/pvldb/vol11/p1849-cao.pdf) | 全用户态数据面：RoCEv2 RDMA + NVMe SSD + SPDK 轮询，零内核拷贝直通裸盘 | ParallelRaft 放宽严格顺序提交，靠 Look-Behind 缓冲区允许无 LBA 冲突写乱序确认 | 彻底消除高并发块存储队头阻塞，在公有云数据库基础设施上释放微秒级 NVMe 性能 | 切主必须新增复杂 Merge 阶段收拢并抚平乱序空洞；需配套运维全栈 RDMA 与 SPDK |
| **DARE / APUS** [[12]](https://doi.org/10.1145/2749246.2749267) [[13]](https://doi.org/10.1145/3127479.3128609) | DARE 用单边 Write + CAS 实现无等待日志；APUS 用户态拦截 Socket 并经 RDMA 复制输入流 | DARE 靠无等待环形槽位与 CAS 选主；APUS 借 Fast Paxos 并发定序降低多连接争用 | DARE 验证纯单边 SMR 路线；APUS 让未修改的 Redis / MySQL 直接获得微秒级复制能力 | DARE 切主未用 `ModifyQP` 细粒度权限切换、开销较重；APUS 代理层限制了延迟下限 |
| **Pond / TPP / Hydra** [[16]](https://www.usenix.org/conference/fast22/presentation/lee) [[17]](https://doi.org/10.1145/3575693.3578835) [[18]](https://doi.org/10.1145/3582016.3582063) | Pond / TPP 基于 CXL.mem 缓存一致总线（~350 ns）；Hydra 基于 RDMA 远程内存施加纠删码 | TPP 用内核透明页冷降热升控延迟；Hydra 用 CodingSets 算法降低多机共死丢数率 | Pond 省下 7% 云平台 DRAM 成本且损耗 1–5%；Hydra 比全内存复制省 1.6 倍内存开销 | 单 CXL 交换机内存池打破无共享隔离（100% 爆炸半径），绝不可直接替代跨机架共识 |

---

## 可复现仿真实验：量化两个数量级的尾延迟收敛与爆炸半径反差

在仓库根目录运行配套仿真脚本，可直接复现同机柜三副本下三条复制路径的延迟分位、两套故障切换的提速倍率，以及 CXL 与三机架 Shared-Nothing 的爆炸半径对照：

```bash
python3 tools/sim.py rdma_consensus
```

默认随机种子下的真实输出如下：

```json
{
  "tcp_rpc_raft": {
    "p50_us": 173.16,
    "p99_us": 2156.54,
    "p999_us": 2761.55
  },
  "rdma_two_sided": {
    "p50_us": 16.47,
    "p99_us": 96.89,
    "p999_us": 147.26
  },
  "rdma_one_sided_mu": {
    "p50_us": 2.75,
    "p99_us": 5.14,
    "p999_us": 13.1
  },
  "failover": {
    "tcp_raft_heartbeat_failover_us": 150000,
    "rdma_mu_permission_revoke_failover_us": 950,
    "speedup_ratio": 157.9
  },
  "cxl_vs_rdma": {
    "local_dram_ns": 90,
    "cxl_single_switch_ns": 350,
    "rdma_one_sided_ns": 2400,
    "shared_pool_single_switch_blast_radius_pct": 100.0,
    "three_rack_shared_nothing_blast_radius_pct": 33.3
  }
}
```

每条路径采样 1000 次，由物理基础往返、指数排队抖动与长尾毛刺构成，三组数据揭示了三个硬核结论。

### 观察一：尾延迟膨胀比从 12.45 倍收紧到 1.87 倍

中位数（P50）上，Mu 单边 RDMA（2.75 µs）较 TCP Raft（173.16 µs）快 63.0 倍、较双边 RDMA（16.47 µs）快 6.0 倍。真正分出胜负的则是 P99 与 P999 尾延迟：

- **TCP RPC Raft**：P99 飙升至 2156.54 µs、P999 达 2761.55 µs，膨胀比 $`\text{P99}/\text{P50} = 2156.54 / 173.16 \approx 12.45\times`$，由软中断聚合、线程抢占与 GC 停顿这类重尾排队驱动。
- **双边 RDMA**：P50 降至 16.47 µs，但远端 CPU 轮询调度仍把 P99 拉至 96.89 µs（P999 147.26 µs），膨胀比为 $`96.89 / 16.47 \approx 5.88\times`$。
- **Mu 单边 RDMA**：远端 CPU 彻底退出热路径后，P50 压到 2.75 µs、P99 仅 5.14 µs（比 TCP P99 快 419.6 倍、比双边 RDMA P99 快 18.8 倍）、P999 也仅 13.1 µs，膨胀比收紧至 $`5.14 / 2.75 \approx 1.87\times`$。

硬件共识最珍贵的收益在于近乎确定性的尾延迟分布：当一条业务链路串行经过 10 次状态更新时，单步 P99 从 2.15 ms 收敛至 5.14 µs，整条链路长尾直接从二十余毫秒压进几十微秒。

### 观察二：157.9 倍切主提速，底气在于隔离了虚假超时噪声

`failover` 数据显示，传统 TCP Raft 依靠心跳超时切主需 150,000 µs（150 ms），Mu 借助本地 `ModifyQP` 权限吊销与单边 `RDMA Read` 日志扫尾仅需 950 µs，提速 157.9 倍。经典 TCP Raft 绝不敢直接把 `electionTimeout` 拧到 1 ms——一次正常后台压缩或 GC 停顿就会触发全网虚假选主风暴；Mu 则靠单边拉取心跳消除了远端调度误判，再靠本机网卡硬件截断旧主写权，方能让亚毫秒切主既快又稳 [[6]](https://www.usenix.org/conference/osdi20/presentation/aguilera)。

### 观察三：350 ns 甜头与 100% 爆炸半径的可用性对账

`cxl_vs_rdma` 给出访存三级阶梯：本地 DRAM 90 ns → CXL 单交换机 350 ns → 单边 RDMA 2400 ns，同时并列标出单交换机共享池 100.0% 爆炸半径与三机架 Shared-Nothing 33.3% 爆炸半径。做一笔极简【示意】可用性算术：设单个独立物理故障域年均不可用概率为 $`p = 10^{-3}`$（99.9% 单域可用性）：

- **CXL 单交换机共享池**：全部计算节点共用同一交换机与内存池，单域失效即全盘停摆，不可用概率为：

$$P_{\text{down, CXL-1SW}} \approx p = 10^{-3} \quad (\text{可用性 } 99.9\%)$$

- **三机架 Shared-Nothing 共识**：三架各置 1 副本，仅当任意 2 架或全部 3 架在修复窗口内同时宕机才丧失多数派写，独立故障假设下不可用概率骤降为：

$$P_{\text{down, 3-Rack}} = \binom{3}{2} p^2 (1 - p) + p^3 \approx 3p^2 = 3 \times 10^{-6} \quad (\text{可用性 } 99.9997\%)$$

为了省下单次访存约 2 微秒延迟，若未经跨池冗余就拿单交换机 CXL 池充当多副本共识，系统可用性会从五个九（99.9997%）跌回三个九（99.9%），故障风险凭空放大超 330 倍。

---

## 场景选型与物理边界：什么时候该上 RDMA，什么时候别碰 CXL

架构选型的第一道红线由物理定律划下。光纤纤芯折射率约 $`n \approx 1.47`$，光信号在光纤中的传播速度约为 $`c_{\text{fiber}} \approx 2.04 \times 10^8\text{ m/s}`$，换算成工程常数即单程每公里 5 µs、往返（RTT）每公里 10 µs。

把这把光速标尺套在四种部署距离上（【示意】以下距离与传播耗时反映物理传输占比变化）：

- **同机柜内（5–10 m）**：单程传播 < 0.05 µs。TCP 173 µs 里超 99.9% 全是软件栈开销，属于 Mu 单边 RDMA 与 CXL 内存扩展的绝对主场。
- **同机房跨机架（100–200 m）**：单程约 0.5–1 µs、往返约 1–2 µs。部署三机架 Shared-Nothing RDMA 共识既守住 33.3% 故障隔离，又能把 P99 锁在 10 µs 以内，是微秒级强一致系统的黄金甜点。
- **同城跨可用区（跨 AZ，通常 20–50 km）**：按 30 km 计，单程光速传播即达 150 µs、往返 300 µs 起步（叠城域传输设备常达 0.5–2 ms）。RDMA 省下的几十微秒协议栈开销被光速墙彻底淹没，且长距链路运行 RoCEv2 无损 PFC 队列极易触发缓冲区溢出与死锁 [[15]](https://doi.org/10.1145/2934872.2934908)。
- **跨地域广域网（1,000–5,000 km）**：单程光速 5–25 ms、往返 10–50 ms。此时应放弃微秒硬件执念，转向 [DIST-08](./08-flexible-quorum-shared-log.md) 的松弛法定人数、[DIST-05](./05-vr-zab-epaxos.md) 的多主就近提交与批量流水线。

![硬件共识与池化内存选型决策树：什么时候该上 RDMA，什么时候别碰 CXL](assets/21-rdma-cxl-microsecond-consensus/fig-07.svg)

顺着决策树依次核对四问，即可完成清晰拍板：

1. **第一问：副本是否跨越可用区（AZ）或城市（距离 > 1 km）？**
   是则受制于 5 µs/km 光速墙，死守通用以太网 TCP Raft / Multi-Paxos 与批量流水线，不要在广域网上强推 RoCEv2 无损队列。
2. **第二问：同机房部署下，P99 写提交预算是否硬性要求压在 50 µs 以内？**
   若 1–10 ms 完全可接受（绝大多数配置中心、元数据服务与常规数据库），果断留在标准以太网内核 Raft + NVMe，省去专用 RNIC 采购与 PFC / ECN 调参运维负担。
3. **第三问：确有微秒级硬指标时，按负载形态分流三条赛道。**
   - **小消息极低尾延迟（撮合引擎、核心风控、内存 KV）**：走 Mu / FaRM 路线（单边 `RDMA Write` + 本机 `ModifyQP` 权限吊销），并提前落实机架备电 DRAM 或持久化刷盘边界。
   - **高吞吐流复制或共享块存储**：走 Derecho（SST 无锁表 + RDMC 多播）或 PolarFS（RDMA + SPDK + ParallelRaft）路线，释放 100GbE 带宽与 NVMe 并发。
   - **降低单机 DRAM 搁浅成本**：走 Pond / TPP 路线，将 CXL 池化内存当作透明冷热分层内存使用，跨机高可用仍由多机架副本或 Hydra 纠删码负责。
4. **第四问：上下游全链路是否同步进入微秒级？**
   若客户端接入还走着 5 ms 网关转发或状态机后端挂着普通慢盘，单独把共识压到 2 µs 毫无端到端收益；唯有接入、计算、互联与持久介质全栈微秒对齐，硬件共识才值回票价。

最后记下三条必须规避的选型反模式：

- **反模式一：把同机房 RoCEv2 无损队列直接拉到跨 AZ 链路跑共识**。光速墙先抹掉延迟收益，长距微突发叠加 PFC 反压还会引爆交换机死锁并波及同网段业务 [[15]](https://doi.org/10.1145/2934872.2934908)。
- **反模式二：拿单交换机 CXL 共享内存池冒充「三副本容灾共识」**。共享内存容量视图不等于独立故障域隔离；在缺乏多交换机多池复制或跨故障域纠删码前，单池始终背负 100% 爆炸半径。
- **反模式三：上了单边 `RDMA Write` 却仅靠软件心跳超时防脑裂**。旧主残留的 `rkey` 会让 RNIC 忠实执行滞后 DMA 静默踩烂已提交日志；绕过对端 CPU 就必须用本地 `ModifyQP` 将 Fencing 校验机制焊死在网卡入口。

回头对照两篇前沿番外，[DIST-20](./20-zero-disk-object-store-consensus.md) 把共识推向无盘对象存储的极致低成本，本章则将共识推向单边 RDMA 与 CXL 的极致微秒物理极限。两极殊途同归：共识协议永远是硬件物理约束、传播规律与故障域边界共同雕塑的工程解。下一篇 [DIST-22](./22-distributed-scheduling-placement.md)，我们将视角拉升至万台集群，看分布式调度器如何用双选幂次、主导资源公平与多可用区反亲和放置，把海量副本精准铺进彼此隔离的物理故障域里。

---

## 参考文献

[1] Luiz Barroso, Mike Marty, David Patterson, Parthasarathy Ranganathan, Attack of the Killer Microseconds (Communications of the ACM, Vol. 60, No. 4, 2017) [https://doi.org/10.1145/3015146](https://doi.org/10.1145/3015146)

[2] Anuj Kalia, Michael Kaminsky, David G. Andersen, Design Guidelines for High Performance RDMA Systems (USENIX ATC 2016) [https://www.usenix.org/conference/atc16/technical-sessions/presentation/kalia](https://www.usenix.org/conference/atc16/technical-sessions/presentation/kalia)

[3] Anuj Kalia, Michael Kaminsky, David G. Andersen, FaSST: Fast, Scalable and Simple Distributed Transactions with Two-Sided (RDMA) Datagram RPCs (USENIX OSDI 2016) [https://www.usenix.org/conference/osdi16/technical-sessions/presentation/kalia](https://www.usenix.org/conference/osdi16/technical-sessions/presentation/kalia)

[4] Anuj Kalia, Michael Kaminsky, David G. Andersen, Datacenter RPCs can be General and Fast (USENIX NSDI 2019, eRPC) [https://www.usenix.org/conference/nsdi19/presentation/kalia](https://www.usenix.org/conference/nsdi19/presentation/kalia)

[5] Marcos K. Aguilera, Naama Ben-David, Rachid Guerraoui, Virendra J. Marathe, Igor Zablotchi, The Impact of RDMA on Agreement (ACM PODC 2019) [https://doi.org/10.1145/3293611.3331601](https://doi.org/10.1145/3293611.3331601)

[6] Marcos K. Aguilera, Naama Ben-David, Rachid Guerraoui, Virendra J. Marathe, Athanasios Xygkis, Igor Zablotchi, Microsecond Consensus for Microsecond Applications (USENIX OSDI 2020, Mu) [https://www.usenix.org/conference/osdi20/presentation/aguilera](https://www.usenix.org/conference/osdi20/presentation/aguilera)

[7] Aleksandar Dragojević, Dushyanth Narayanan, Orion Hodson, Miguel Castro, FaRM: Fast Remote Memory (USENIX NSDI 2014) [https://www.usenix.org/system/files/conference/nsdi14/nsdi14-paper-dragojevic.pdf](https://www.usenix.org/system/files/conference/nsdi14/nsdi14-paper-dragojevic.pdf)

[8] Aleksandar Dragojević, Dushyanth Narayanan, Edmund B. Nightingale, Matthew Renzelmann, Alex Shamis, Anirudh Badam, Miguel Castro, No Compromises: Distributed Transactions with Consistency, Availability, and Performance (ACM SOSP 2015, FaRMv2) [https://doi.org/10.1145/2815400.2815425](https://doi.org/10.1145/2815400.2815425)

[9] Sagar Jha, Jonathan Behrens, Theo Gkountouvas, Matthew Milano, Weijia Song, Edward Tremel, Robbert Van Renesse, Sydney Zink, Kenneth P. Birman, Derecho: Fast State Machine Replication for Cloud Services (ACM TOCS, Vol. 36, No. 2, 2019) [https://doi.org/10.1145/3302258](https://doi.org/10.1145/3302258)

[10] Cornell Derecho Project, Derecho-Project/derecho: C++ library for RDMA-accelerated state machine replication [https://github.com/Derecho-Project/derecho](https://github.com/Derecho-Project/derecho)

[11] Wei Cao et al., PolarFS: An Ultra-low Latency and Failure Resilient Distributed File System for Shared Storage Cloud Database (PVLDB Vol. 11, No. 12, 2018) [https://www.vldb.org/pvldb/vol11/p1849-cao.pdf](https://www.vldb.org/pvldb/vol11/p1849-cao.pdf)

[12] Marius Poke, Torsten Hoefler, DARE: High-Performance State Machine Replication on RDMA Networks (ACM HPDC 2015) [https://doi.org/10.1145/2749246.2749267](https://doi.org/10.1145/2749246.2749267)

[13] Cheng Wang, Jianyu Jiang, Xusheng Chen, Ning Yi, Heming Cui, APUS: Fast and Scalable Paxos on RDMA (ACM SoCC 2017) [https://doi.org/10.1145/3127479.3128609](https://doi.org/10.1145/3127479.3128609)

[14] Yibo Zhu et al., Congestion Control for Large-Scale RDMA Deployments (ACM SIGCOMM 2015, DCQCN) [https://doi.org/10.1145/2785956.2787484](https://doi.org/10.1145/2785956.2787484)

[15] Chuanxiong Guo et al., RDMA over Commodity Ethernet at Scale (ACM SIGCOMM 2016) [https://doi.org/10.1145/2934872.2934908](https://doi.org/10.1145/2934872.2934908)

[16] Youngmoon Lee, Hasan Al Maruf, Mosharaf Chowdhury, Asaf Cidon, Kang G. Shin, Hydra: Resilient and Highly Available Remote Memory (USENIX FAST 2022) [https://www.usenix.org/conference/fast22/presentation/lee](https://www.usenix.org/conference/fast22/presentation/lee)

[17] Huaicheng Li et al., Pond: CXL-Based Memory Pooling Systems for Cloud Platforms (ACM ASPLOS 2023) [https://doi.org/10.1145/3575693.3578835](https://doi.org/10.1145/3575693.3578835)

[18] Hasan Al Maruf et al., TPP: Transparent Page Placement for CXL-Enabled Tiered-Memory (ACM ASPLOS 2023) [https://doi.org/10.1145/3582016.3582063](https://doi.org/10.1145/3582016.3582063)

[19] Compute Express Link Consortium, Compute Express Link (CXL) Specification [https://computeexpresslink.org/cxl-specification/](https://computeexpresslink.org/cxl-specification/)

[20] Linux RDMA Core, linux-rdma/rdma-core: RDMA core userspace libraries and daemons [https://github.com/linux-rdma/rdma-core](https://github.com/linux-rdma/rdma-core)

---

[上一篇：DIST-20 对象存储原生共识](./20-zero-disk-object-store-consensus.md) · [目录](./README.md) · [下一篇：DIST-22 分布式调度与容灾放置](./22-distributed-scheduling-placement.md)
