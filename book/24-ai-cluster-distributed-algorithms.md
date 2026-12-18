# DIST-24｜前沿番外｜万卡 AI 集群的分布式算法：集合通信、跨机房训练与 Prefix 路由

> 前面二十三章讨论的分布式算法，无论是 Paxos、Raft、Dynamo 还是 Spanner，同步的对象大多是几百字节到几 KB 的状态机日志或事务记录。当算力规模跨过万卡大关、模型参数迈向千亿乃至万亿级，分布式系统面对的物理约束发生了一次彻底换代：数据面每秒要吞吐数百 GB 稠密张量，全员同步屏障把 0.2% 的单卡抖动放大成吃掉近半吞吐的极值拖尾，单机房百兆瓦供电墙迫使训练跨越城域广域网，而在线大模型推理则把 TB 级 KV-Cache 变成了必须靠近似前缀树追赶的易失分布状态。读完本章，你能从 Alpha-Beta 延迟模型、极值分布统计、双层伪梯度优化与缓存亲和路由四条主线看清万卡 AI 集群的算法演化，并明确强一致控制面与高速弱一致数据面之间的切分边界。

## 核心结论

- **万卡 AI 集群把主矛盾从「小状态强一致」改写为「大张量吞吐与尾延迟对抗」**：传统共识协议在异步丢包网络里追求字节级线性一致，而大模型训练每秒要在数千张 GPU 之间归约数十 GB 梯度。强一致共识并未退场，它从高频数据面撤回低频控制面——只负责 Rendezvous 成员纪元、Rank 拓扑映射与 Checkpointing 原子提交点，数据面全权交给硬件拓扑感知的集合通信原语与弱一致状态路由。
- **集合通信在千卡规模上被延迟项反杀，拓扑必须按张量尺寸与物理层级分治**：Ring AllReduce 以 $`2(N-1)/N`$ 触达带宽理论下界 [[2]](https://doi.org/10.1016/j.jpdc.2008.09.002)，却背着 $`2(N-1)\alpha`$ 的线性跳数包袱；4,096 卡上 16 MB 中小张量的 Ring 耗时从 0.77 ms 恶化到 123.49 ms，而 NCCL 2.4+ 双二叉树（Double Binary Tree）将其压在 1.10 ms，相差 112 倍 [[4]](https://developer.nvidia.com/blog/massively-scale-deep-learning-training-nccl-2-4/)。ZeRO 与 PyTorch FSDP 再把完整 AllReduce 拆成前向 `AllGather` 与反向 `ReduceScatter` [[6]](https://arxiv.org/abs/1910.02054) [[7]](https://arxiv.org/abs/2304.11277)，配合 3D/4D 并行将张量并行锁在机内 NVLink，将跨机通信交给 RDMA 与计算重叠 [[9]](https://arxiv.org/abs/2104.04473)。
- **同步屏障（BSP）下慢卡是吞吐头号杀手，容错必须转向「异步分层 + 纪元围栏」**：按极值分布统计，单卡仅 0.2% 的偶发抖动在 8 卡只拖慢 2.3%，扩到 4,096 卡却令每步撞上慢卡的概率逼近 99.97%，直接吞掉 44.8% 步时。Meta Llama 3 的 16,384 张 H100 集群在 54 天内遭遇 419 次非计划中断 [[10]](https://arxiv.org/abs/2407.21783)，靠显存→主机内存→持久存储异步分层快照 [[12]](https://arxiv.org/abs/2407.20143) [[13]](https://pytorch.org/docs/stable/distributed.checkpoint.html)、热备替换与单调 Epoch 围栏才守住 90% 以上有效训练时间。
- **冲破单机房供电墙靠压低同步频率与外层动量矫正**：单座数据中心电力与散热见顶后，同步 DDP 每步在广域网上往返传输数十 GB 参数毫无可行性。DeepMind DiLoCo 让每个数据中心孤岛独立跑满 $`H = 500`$ 步内层 AdamW，再通过广域网聚合伪梯度并做外层 Nesterov 动量更新 [[14]](https://arxiv.org/abs/2311.08105)，在 7B bf16 模型上将每步均摊广域网流量从 28.0 GB 压到 0.056 GB（500× 压缩）且几乎不损收敛质量。
- **在线推理路由的博弈发生在「缓存命中率」与「热点排队尾延迟」之间**：无状态轮询把共享长 System Prompt 与多轮对话的 KV-Cache 打散在各机，16 台工作节点上的命中率仅 44.1%；SGLang RadixAttention、vLLM 与 Mooncake 用近似全局前缀路由表与 PD 分离将命中率推至 95.2% [[16]](https://arxiv.org/abs/2312.07104) [[18]](https://arxiv.org/abs/2407.00079)，但必须叠加队列深度阈值回退至 P2C 二选一负载均衡 [[20]](https://doi.org/10.1109/71.963420) 防止爆款前缀打爆单机。

---

## 一堵旧协议推不动的墙：当同步载荷从 KB 级日志变成数百 GB 稠密张量

把一位浸淫分布式数据库十年的资深工程师直接空投进万卡大模型训练集群，他第一周最常脱口而出的困惑往往是：「这里既看不见 Paxos，也看不见 Raft，连 2PC 都没有，万把张昂贵的 GPU 到底靠什么保证算出来的是同一个模型？」

答案藏在载荷尺寸、通信模式与故障密度的量级跃迁里。

回顾全书前面各章解决的经典问题：在 [DIST-04](./04-paxos-origins.md) 到 [DIST-08](./08-flexible-quorum-shared-log.md) 中，共识组处理的是几百字节到几十 KB 的元数据变更或事务 WAL，容错目标是任意少数派节点宕机甚至网络分区时依然对外线性一致；在 [DIST-09](./09-consistent-hashing-sharding.md) 与 [DIST-10](./10-dynamo-quorum-anti-entropy.md) 中，一致性哈希与无主 Quorum 面对的是彼此相对独立的海量键值请求，一台机器短暂变慢可以通过重试或切换副本绕过。

一旦步入万卡大模型训练与大规模在线推理，这四条前提全被掀翻了。

1. **载荷从 KB 级稀疏记录暴涨为数百 GB 稠密张量**：训练一个 70B 参数的大语言模型，仅 bf16 格式的权重与梯度各占约 140 GB，加上 fp32 主权重与 AdamW 一阶、二阶动量，完整模型状态接近 1.1 TB。每隔一两百毫秒到数秒的一个训练步（Step），全集群 GPU 就必须把这上百 GB 梯度精确相加并更新到所有副本。如果把这套数据流塞进基于 TCP 的 Raft 主从复制通道，单台 Leader 网卡连一步梯度都发不完就会堵死。
2. **从「少数派可容忍」退回「全员同步屏障（BSP）」**：经典共识只要凑齐过半数就能推进，个别慢节点不影响集群步调。但在同步数据并行与模型并行训练里，每张 GPU 承载着全局梯度或某几层权重的唯一分片，缺了它的梯度就无法完成无偏更新——全集群 $`N`$ 张卡在每步末尾都被钉死在同一个 Bulk Synchronous Parallel（BSP）同步屏障前。只要万张卡里有 1 张卡因为温控降频、光模块误码或交换机微突发慢了 40 ms，其余 9,999 张卡就得齐刷刷空转 40 ms。
3. **单机房物理供电封顶逼出跨地域训练**：单张高端训练卡连同主机、网络与制冷折算功耗已超 1.2–1.5 kW。把十万张卡塞进同一座数据中心需要 120 MW 以上连续供电，当单个园区再也找不到额外变电站指标，算力只能散落在相距数百乃至数千公里的多个机房里，而跨城广域网的 RTT（50–100 ms）与可用带宽（百 Gbps 级）比数据中心无阻塞 InfiniBand/RoCEv2 差出两到三个数量级。
4. **在线推理变成「TB 级易失状态」的路由战场**：传统 Web 微服务追求无状态，负载均衡器只要看 CPU 和连接数轮询即可。可大模型推理在 Prefill 阶段算出的 KV-Cache 动辄数十 GB，跨几十台机器组成 TB 级热点状态池。同一段 16K Token 的系统提示词或 Agent 历史上下文，若被无状态网关随手轮询到不同节点，每一次都在重做 $`O(L^2)`$ 注意力预填充；反过来，死板地把相同前缀钉死在同一台机器上，一个热门业务前缀就能瞬间打爆单机显存队列。

![万卡 AI 集群分布式算法四重演进：从参数服务器到集合通信、跨机房联邦与 Prefix 路由](assets/24-ai-cluster-distributed-algorithms/fig-01.svg)

这张演进图串起了 2012 年至 2026 年 AI 集群分布式算法的四次破壁：先从中心化 Parameter Server 转向去中心化集合通信（Ring → Double Binary Tree → 3D 并行原语拆分）；接着为对抗万卡极值拖尾与高频硬件故障，演化出异步分层 Checkpointing 与弹性 Rendezvous 控制面；随后为冲破单机房供电墙，长出跨地域低通信训练协议 DiLoCo；最终在万亿级在线 Token 推理场景里，催生出结合 Radix 前缀树与过载退避的状态亲和路由。在这四重演进背后，Alpha-Beta 通信模型、Fencing 纪元围栏、Chandy-Lamport 快照思想、一致性哈希与 P2C 随机负载均衡全都以全新形态复活了。

---

## 第一重演进：集合通信从中心瓶颈到拓扑分层——Parameter Server、Ring、Double Binary Tree 与 3D 并行

### 参数服务器为何先盛后衰：中心带宽墙与陈旧梯度陷阱

2012 年前后，深度学习刚跨出单机边界，Google 的 DistBelief 与 CMU 随后系统化的 Parameter Server（PS，Mu Li 等人发表于 OSDI 2014）[[1]](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/li_mu) 是最符合传统分布式直觉的方案。集群拆成两类角色：Worker 各自读分片算本地梯度，推给分片部署的 Parameter Server；PS 累加梯度更新权重，再由 Worker 拉回。为避免快节点干等慢节点，PS 生态还引入了有界陈旧同步（SSP）：只要最快 Worker 领先最慢 Worker 不超过 $`s`$ 步，便可拿着略微过时的权重继续前推。这套设计在早期广告 CTR 稀疏嵌入模型里游刃有余——单条样本只触碰千万维特征里的几十个 ID，网络压力极小。

一换到稠密矩阵乘法主导的视觉与大语言模型，Parameter Server 立刻在两个方向上撞墙：

- **中心扇入扇出带宽锁死扩展性**：设模型参数量为 $`M`$，集群有 $`N`$ 台 Worker 和 $`K`$ 台 PS。每步每台 Worker 上传 $`M`$ 梯度并下载 $`M`$ 权重，进出 PS 层的总流量高达 $`2NM`$，单台 PS 网卡扛压 $`2NM/K`$。除非按与昂贵 GPU 节点同等比例堆 PS 服务器，否则几十张卡就能把 PS 网卡彻底打满。
- **异步陈旧梯度摧毁大模型收敛**：大语言模型损失曲面高度非凸且对学习率、批量尺度极度敏感。一旦梯度陈旧度 $`s`$ 随集群扩大而放宽，旧梯度会把参数推向过时方向，引发训练损失尖刺（Loss Spike）甚至彻底发散。到了 Transformer 时代，同步梯度聚合重新成为稳住千亿模型收敛质量的底线。

既然每台 GPU 节点自己都插着高速网卡，跳过中心 PS 让所有 GPU 直接手拉手规约梯度，便开启了集合通信时代。

### Ring AllReduce：触达带宽理论下界，却埋下线性跳数炸弹

2009 年，Pitch Patarasuk 与 Xin Yuan 系统给出了带宽最优的环形 AllReduce 算法 [[2]](https://doi.org/10.1016/j.jpdc.2008.09.002)。2017 年，百度硅谷实验室把这一源自超算 MPI 的算法引入深度学习，Uber 紧接着开源 Horovod [[3]](https://arxiv.org/abs/1802.05799)，NVIDIA 则将其打造成 NCCL 核心引擎 [[5]](https://github.com/NVIDIA/nccl)，终结了稠密训练里的 Parameter Server 时代。

Ring AllReduce 将 $`N`$ 张 GPU 连成逻辑单向环（$`0 \to 1 \to \dots \to N-1 \to 0`$），把总大小为 $`M`$ 的梯度张量切成 $`N`$ 等份，分两阶段接力完成：

1. **第一阶段 Reduce-Scatter（共 $`N-1`$ 步）**：第 1 步每张卡 $`i`$ 将第 $`i`$ 块切片发给下游卡 $`(i+1)\bmod N`$，同时接收上游卡发来的切片并与本地对应切片相加；后续每步继续把刚累加完的切片往下传。经过 $`N-1`$ 步接力后，每张卡手上恰好各握着 1 块已集齐全部 $`N`$ 卡之和的完整梯度切片。
2. **第二阶段 AllGather（共 $`N-1`$ 步）**：每张卡把自己那块求完和的切片顺着环再传 $`N-1`$ 步，沿途只覆盖不累加。全部结束后，所有卡均拿到完整的全局归约梯度。

用并行计算经典的 Alpha-Beta 通信模型（Hockney 模型）定量分析：设单跳固定启动与传播延迟为 $`\alpha`$，单卡有效出向带宽为 $`B`$，张量字节数为 $`M`$，卡数为 $`N`$。总共 $`2(N-1)`$ 步接力里每步单卡只发 $`M/N`$ 字节，总耗时为：

$$T_{\text{ring}}(N, M) = 2(N - 1)\alpha + 2\frac{N - 1}{N}\cdot\frac{M}{B}$$

看第二项带宽项 $`2\frac{N-1}{N}\cdot\frac{M}{B}`$：无论集群从 8 卡扩到 4,096 卡，系数 $`2(N-1)/N`$ 始终压在 $`2`$ 以内，且已被证明是任何拓扑下 AllReduce 通信量的理论下界。带宽利用率逼近 100%，这正是 Ring AllReduce 统治中小规模训练的底气。

再看第一项延迟项 $`2(N-1)\alpha`$，隐患立现。环上每多 1 张卡，接力跳数严格增加 2 跳。设单跳延迟 $`\alpha = 15\;\mu\text{s}`$（0.015 ms），64 卡时延迟项仅 $`2 \times 63 \times 0.015 = 1.89\;\text{ms}`$，藏在反向传播里毫不起眼；一旦扩到 4,096 卡，仅延迟项就飙升到：

$$2 \times 4095 \times 0.015\;\text{ms} \approx 122.85\;\text{ms}$$

哪怕只同步一个 16 MB 中小张量（按 400 Gbps 有效带宽 50 GB/s 算，纯带宽耗时仅 0.64 ms），Ring 也会把 122.85 ms 全耗在绕环接力上，传输效率跌破 0.6%。更麻烦的是，现代训练框架为了把梯度通信与反向计算重叠起来，会把梯度切成 16 MB 到 64 MB 的桶（Bucket）分批发起 AllReduce；每个桶都去走一圈 4,096 跳的长环，整套流水线立刻被延迟项卡死。

### Double Binary Tree 与在网计算：两棵互补树把延迟砍到 $`O(\log N)`$

把单链改成树形拓扑，深度立刻降为 $`O(\log_2 N)`$。但老式单棵二叉树（Single Binary Tree）有一个致命硬伤——带宽腰斩：满二叉树里约一半节点是叶子，只收发一次数据，链路利用率只有 50%；另一半内部节点既要汇聚两个孩子又要往上转发，成为整棵树的带宽瓶颈，在大张量上被 Ring 彻底碾压。

2019 年，NVIDIA 在 NCCL 2.4 中落地了基于双二叉树（Double Binary Tree）的经典构造 [[4]](https://developer.nvidia.com/blog/massively-scale-deep-learning-training-nccl-2-4/) [[5]](https://github.com/NVIDIA/nccl)，用一招对称图论手法同时吃下了树形的对数延迟与环形的满载带宽：

- **张量对半切流**：将待归约张量拆成两流（流 A 与流 B），在同一组 $`N`$ 张 GPU 上并行构造两棵互补二叉树 Tree A 与 Tree B。
- **叶干角色互换**：构造规则保证任意一张在 Tree A 里当叶子的 GPU，在 Tree B 里都充当内部节点；反之亦然（首尾极少数节点特殊配对）。
- **双树满带宽流水**：一半带宽走 Tree A，另一半走 Tree B，每个物理端口收发全部打满，关键路径跳数却从 $`2(N-1)`$ 骤降至 $`2\log_2 N`$。

计入约 15% 的树形流水调度与分块开销系数，树形模型耗时近似为：

$$T_{\text{tree}}(N, M) \approx 2\log_2(N)\cdot\alpha + 2\cdot 1.15\cdot\frac{M}{B}$$

在 4,096 张 GPU 上，$`2\log_2(4096) = 24`$ 跳，延迟项仅 $`24 \times 0.015 = 0.36\;\text{ms}`$，比 Ring 的 122.85 ms 低了三百多倍。如图 2 所示，在 8–64 卡的 2 GB 大张量上，Ring 凭借更低的带宽系数仍略占优；一旦越过 512 卡特别是扩到 4,096 卡，哪怕 2 GB 大张量也被 Ring 自身的线性延迟项反杀。

![Ring AllReduce 与 Double Binary Tree 的拓扑对决：带宽最优为何在 4,096 卡被延迟反杀](assets/24-ai-cluster-distributed-algorithms/fig-02.svg)

在双二叉树之外，集合通信还沿着两条技术线继续逼近硬件极限：

- **Recursive Halving-Doubling（RHD，递归折半加倍）**：当 $`N`$ 为 2 的幂次时，每步两两配对交换一半数据并归约，$`\log_2 N`$ 步完成 Reduce-Scatter，再递归加倍 $`\log_2 N`$ 步完成 AllGather，兼顾对数跳数与理论带宽下界，但对非 2 的幂次规模及异构多级交换机拓扑的适配不如双树灵活，常用于子通信域。
- **在网计算（NVLS 与 IB SHARP）**：前面所有算法都假设浮点加法必须回到 GPU 上做，数据两进两出网络链路。NVIDIA InfiniBand SHARP 与基于 NVSwitch 的 NVLS（NVLink SHARP）直接把规约算术单元焊进交换机 ASIC [[5]](https://github.com/NVIDIA/nccl)——各卡单向发梯度给交换机，交换机就地归约并组播回所有端口，既把物理总线流量再砍一半，也避免抢占 GPU SM 算力。

NCCL 在生产中并不押注单一算法，而是内置基于硬件探测的动态代价模型：结合机内 NVLink、机间 RDMA 拓扑、节点数 $`N`$ 与消息尺寸 $`M`$，自动在 Ring、Double Binary Tree、CollNet（SHARP）与 NVLS 间切换，并执行「机内 NVLink 先规约 → 机间树/环归约 → 机内广播」的分层集合通信。

### 3D/4D 并行与 ZeRO/FSDP：把整块 AllReduce 拆碎，按物理带宽分层摆放

模型膨胀到 70B 甚至 405B 后，连把一份权重塞进单张 80 GB 显存都做不到，纯 DDP 启动即 OOM。工业界用「原语拆分 + 物理拓扑分级映射」给出了答案 [[6]](https://arxiv.org/abs/1910.02054) [[7]](https://arxiv.org/abs/2304.11277) [[8]](https://arxiv.org/abs/1909.08053) [[9]](https://arxiv.org/abs/2104.04473)。

第一刀切在数据并行原语本身，即 DeepSpeed ZeRO [[6]](https://arxiv.org/abs/1910.02054) 与 PyTorch FSDP [[7]](https://arxiv.org/abs/2304.11277)。传统 DDP 在每卡全量冗余存储参数、梯度与优化器状态，反向末尾跑一次完整 AllReduce（等价于 1 次 Reduce-Scatter + 1 次 AllGather）。ZeRO-3 / FSDP 干脆把这两个半场拆开错位执行：

- **显存按 $`1/N`$ 彻底分片**：平时每张卡只持有一份参数、梯度与优化器状态的 $`1/N`$ 分片，显存压力随卡数线性摊薄。
- **前向逐层预取 `AllGather`**：算到第 $`l`$ 层前异步拉全该层权重，算完即释放非本卡归属分片。
- **反向逐层触发 `ReduceScatter`**：算完第 $`l`$ 层梯度后只做一次 `ReduceScatter`，将全局梯度和送回对应宿主卡，在本地更新各自 $`1/N`$ 优化器状态与参数分片。

算一笔通信开销【示意】：设模型参数字节数为 $`\Psi`$，传统 DDP 每步一次 AllReduce 的单卡流量为 $`2\Psi`$；ZeRO-3 / FSDP 在前向 `AllGather`（$`\Psi`$）、反向若不缓存权重再次 `AllGather`（$`\Psi`$）与梯度 `ReduceScatter`（$`\Psi`$）合计 $`3\Psi`$，仅多出 50% 通信量却靠逐层异步预取藏进了矩阵乘法耗时里，换来单卡显存占用数量级下降。

第二刀把不同通信密度的并行维度精准贴合到硬件带宽阶梯（Megatron-LM 3D 并行与 Llama 3 4D 并行）[[8]](https://arxiv.org/abs/1909.08053) [[9]](https://arxiv.org/abs/2104.04473) [[10]](https://arxiv.org/abs/2407.21783)：

1. **张量并行（TP）锁死单机 8 卡 NVLink**：切分单层矩阵乘法，每层前向反向均需两次处于关键路径正中的同步规约（配合 Sequence Parallelism 拆成 `AllGather` + `ReduceScatter`）。单机 H100 NVLink 双向带宽达 900 GB/s，是跨机 400 Gbps（50 GB/s）网卡的 18 倍，因此工程铁律是尽量将 TP 域限制在单台 8 卡机内（$`\text{TP} \le 8`$）。
2. **上下文并行（CP）化解 128K 超长序列**：切分序列维度，借助 Ring Attention 或 DeepSpeed-Ulysses 在子组内交换 KV 块，用长序列 $`O(L^2)`$ 注意力计算掩盖通信 [[10]](https://arxiv.org/abs/2407.21783)。
3. **流水线并行（PP）横跨机架窄通信**：按层切分模型，相邻阶段间只做极小体积的点对点激活值 `Send/Recv`，最适合跨高收敛比网络边界；算法核心在于用 1F1B、Interleaved 1F1B 与 Zero-Bubble 调度压低流水线空转气泡 [[9]](https://arxiv.org/abs/2104.04473)。
4. **数据并行（DP / FSDP）铺满外层维度**：通信仅落在宏观微批累积边界或异步重叠窗口内，顺理成章放在最外层横跨上百台机器。

举例说明【示意】：在 1,024 张 H100（128 台 8 卡机）上训 70B 模型，典型配比是 `TP=8`（吃满单机 900 GB/s NVLink）× `PP=8`（跨 8 台机传点对点激活）× `DP=16`（16 副本间跑 FSDP/AllReduce），每一层通信密度都精准落在对应物理链路的舒适区。

---

## 第二重演进：万卡同步屏障下的慢卡拖尾、异步分层 Checkpointing 与弹性控制面

把集合通信拓扑排得再整齐，进了万卡真实机房，工程师很快会撞上第二堵更阴险的墙：硬件大部分时间并不会干脆宕机，而是「半死不活地变慢」。

### 极值分布效应：0.2% 单卡抖动如何在 4,096 卡吞掉 44.8% 步时

微服务遇到单台下游变慢，可以用 [DIST-22](./22-distributed-scheduling-placement.md) 的对冲请求或切换副本绕开。可在同步训练的 BSP 屏障里，第 $`k`$ 步耗时严格等于全部 $`N`$ 张卡中最慢那一张的耗时：

$$T_{\text{barrier}} = \max_{1 \le i \le N} T_i$$

这就是概率论里冷酷的极值分布（Extreme Value Theory）放大器。设单张 GPU 在某一步发生偶发抖动（短暂温控降频、无损以太网 RoCEv2 的 PFC 暂停帧微拥塞、宿主 CPU GC 或 PCIe 重传）的概率仅为 $`p = 0.002`$（千分之二，单机跑 500 步才露一次头）。当集群扩至 $`N`$ 卡，单步至少撞上 1 张慢卡的概率按指数逼近 1：

$$P_{\text{hit}}(N) = 1 - (1 - p)^N$$

代入 $`p = 0.002`$ 算四组概率【示意】：

- **8 卡单机**：$`1 - 0.998^8 \approx 1.6\%`$，平均 60 多步才碰上一次小抖动，研发调试时几乎无感；
- **64 卡小集群**：$`1 - 0.998^{64} \approx 12.0\%`$，监控曲线开始出现轻微毛刺；
- **512 卡中型集群**：$`1 - 0.998^{512} \approx 64.1\%`$，大半训练步都在等慢卡；
- **4,096 卡大型集群**：$`1 - 0.998^{4096} \approx 99.97\%`$——几乎每一步都必然有约 8 张卡同时抖动，全集群永远在等这 8 张卡里最慢的那 1 张。

后面 `tools/sim.py ai_cluster` 的仿真直接量化了这份惨烈：单卡 100 ms 基准步时叠加 0.2% 概率的 18–48 ms 抖动，在 8 卡只拖慢 2.3%，扩到 512 卡变成 24.3%，到了 4,096 卡直接吞掉 44.8% 步时。更隐蔽的是持续性灰度故障（Grey Failure）：某块光模块信噪比劣化高频重传、某张 GPU 散热退化长期降频 15%、某条 PCIe 从 Gen5 降级到 Gen3——它们心跳照常、进程不崩，却像船锚一样把万卡集群死死拖慢。

### 异步分层 Checkpointing：把几分钟停机落盘压成 1–2 秒瞬拷

比慢卡更频繁的是硬故障。Meta 2024 年发布的 Llama 3 报告披露：16,384 张 H100 连续 54 天预训练中共发生 419 次非计划中断（平均每 3 小时 1 次），其中约 78% 源于 GPU HBM 不可纠正 ECC 错误、GPU 芯片损坏、主机硬件或网络交换机/光模块异常 [[10]](https://arxiv.org/abs/2407.21783)。

面对 3 小时的平均故障间隔时间（MTBF），检查点频率设低了（如 2 小时一次），每次故障回滚白扔 1 小时万卡算力；设高了（如 15 分钟一次），传统同步 Checkpointing 又会反噬集群——405B 模型完整状态超数 TB，同步写盘期间万张 GPU 集体停训排队轰击对象存储网关，单次耗掉 3–8 分钟，直接吃掉 20%–30% 有效时间。

借鉴 [DIST-16](./16-snapshots-streaming.md) 中 Chandy-Lamport 快照异步化思路，工业界（PyTorch DCP [[13]](https://pytorch.org/docs/stable/distributed.checkpoint.html)、ByteCheckpoint [[12]](https://arxiv.org/abs/2407.20143)、MegaScale [[11]](https://arxiv.org/abs/2402.15627)）演化出两阶段异步分层 Checkpointing：

1. **第一阶段 GPU HBM → Host DRAM 同步瞬拷**：现代 8 卡机通常配 1–2 TB 主机内存与 64 GB/s PCIe Gen5 总线。经 ZeRO/FSDP 与 3D 并行切分后，单卡待保存分片仅几 GB 到几十 GB；通过锁页内存与异步 CUDA Stream，GPU 仅需暂停计算约 1–2 秒即可把分片拷贝进本地 Host DRAM，随后立刻恢复 Step $`k+1`$ 训练。
2. **第二阶段 Host DRAM → 并行文件/对象存储后台流式刷盘**：独立后台 CPU I/O 线程接管内存快照，限速分片上传至持久存储，全程与 GPU 计算重叠；即便后台刷盘耗时 60–90 秒，也不占用一毫秒 GPU 算力。
3. **原子提交与可重分片恢复（Reshardable DCP）**：只有所有 Rank 完成分片落盘后，协调节点才向强一致控制面写入带 Step 号与 Epoch 纪元的 `COMMIT` 索引清单，杜绝半残快照污染恢复。更进一步，PyTorch DCP 与 ByteCheckpoint 按逻辑张量名与全局切片坐标组织元数据 [[12]](https://arxiv.org/abs/2407.20143) [[13]](https://pytorch.org/docs/stable/distributed.checkpoint.html)，哪怕集群因坏机缩容或调整 3D 并行拓扑，重启时也能直接在线重映射加载旧快照。

![万卡同步屏障（BSP）下的慢卡拖尾放大与异步分层 Checkpointing 时序](assets/24-ai-cluster-distributed-algorithms/fig-03.svg)

### 控制面与数据面彻底分家：为什么 Raft 只管 Rendezvous 绝不管梯度

至此，经典强一致共识协议（etcd/Raft、ZooKeeper/ZAB）在万卡集群里的真实站位就非常清晰了：控制面严守强一致，数据面彻底零共识。

没人会拿 Raft 管每步百 GB 梯度，原因有三条：其一，训练数据面吞吐比控制面大 8 个数量级，单 Leader 串行转发与 WAL 落盘会让算力归零；其二，同步训练要求全员无遗漏聚合而非过半数截断，漏掉任意分片都会破坏并行切片语义；其三，每 10–30 分钟一次的异步快照已足够兜底，丢掉几分钟算力远比每步写多副本日志便宜。

但一旦转回控制面——成员变更、坏机剔除、热备补位、NCCL 通信域重建与快照提交——离开强一致共识立刻出大事故。以 PyTorch TorchElastic / C10d Rendezvous 为例，当 2,048 台节点中坏了 1 台触发弹性重聚，etcd/Raft 必须守住三条硬不变式：

1. **成员视图与 Rank 映射唯一性**：所有存活节点必须在同一轮单调 `Epoch` 下就成员列表、Rank 0 归属与 NCCL `UniqueID` 达成严格一致，防止网络抖动分裂出两个并行训练团伙同时写同一份快照目录。
2. **纪元围栏防僵尸覆盖（Epoch Fencing）**：这正是 [DIST-14](./14-locks-leases-fencing.md) 中 Fencing Token 在 AI 集群里的直接复用。旧 Epoch 中某台卡顿节点可能在新集群已切到 `Epoch + 1` 并重训到 Step 10,005 后，才慢吞吞把手里残存的旧异步快照刷完。存储控制面必须核验单调递增 Epoch，拒收任何过期纪元的快照提交。
3. **Flight Recorder 定位死锁元凶**：当万张卡在某次 `AllReduce` 集体挂死超时，逐机翻日志犹如大海捞针。PyTorch 与 Meta 在每张 GPU 进程内存里维护极轻量的环形缓冲区 Flight Recorder [[10]](https://arxiv.org/abs/2407.21783) [[11]](https://arxiv.org/abs/2402.15627)，持续记录最近数千次集合通信序号与起止时间戳；看门狗一超时，控制面拉取全群环形记录即可画通信依赖图，秒级揪出唯一没进屏障的坏卡，自动隔离并从热备池拉入新节点推进 Epoch 重训。

![万卡弹性训练控制面状态机：Rendezvous、故障剔除与 Checkpointing 元数据守恒](assets/24-ai-cluster-distributed-algorithms/fig-04.svg)

正是这套状态机闭环，让 Meta 在平均每 3 小时一次硬件中断的高压环境下把有效训练时间稳在了 90% 以上，也让 MegaScale 在超万卡集群上实现了分钟级故障自愈 [[11]](https://arxiv.org/abs/2402.15627)。

---

## 第三重演进：冲破单机房百兆瓦供电墙——跨机房低通信训练 DiLoCo 与 Local SGD

单座数据中心哪怕配齐 100 MW 供电与液冷系统，装下三五万张顶级加速器也就碰到物理红线。想把十万张以上加速卡拧成一股绳，训练不可避免要跨越相距数百乃至上千公里的多座数据中心孤岛。

用传统同步 DDP 硬拉跨城专线会撞上什么物理底线【示意】？拿 7B bf16 模型（14 GB 参数）举例，两座相距 1,000 公里的机房之间 RTT 约 20–50 ms，即便专享 100 Gbps（12.5 GB/s）广域网带宽，同步 DDP 每步双程要传 28 GB 梯度与权重，纯通信耗时就达 $`28 / 12.5 = 2.24\;\text{s}`$；而机房内算完这一步前向+反向可能只花 0.25 秒——GPU 有 90% 时间都在干等跨城光纤。换到 70B 模型（双程 280 GB），单步通信拖到 22 秒以上，完全丧失工程可行性。

### DeepMind DiLoCo：双层优化与伪梯度聚合把广域网流量压降 500 倍

跨城带宽比机房内低两到三个数量级，唯一出路是把跨城同步频率同步压低两到三个数量级。早期联邦学习里的 FedAvg 与朴素 Local SGD 曾尝试各节点本地跑 $`H`$ 步再直接对权重求算术平均，可搬到大语言模型预训练上只要 $`H > 20`$，各孤岛参数便在非凸损失地形中越漂越远，直接平均反而掉进高损失山脊。

2023 年底，Google DeepMind 的 Arthur Douillard 等人提出 DiLoCo（Distributed Low-Communication Training of Language Models）[[14]](https://arxiv.org/abs/2311.08105)，用极其精炼的双层优化器（Bi-level Optimization）破解了这一僵局。设全球有 $`M`$ 个算力孤岛（每个孤岛内部可各自运行常规 3D 并行同步训练），共享初始权重 $`\theta^{(0)}`$。在第 $`t`$ 轮全局周期中：

1. **内层优化（Inner Loop，孤岛内零广域网通信）**：各孤岛 $`k \in \{1, \dots, M\}`$ 从当前全局参数 $`\theta^{(t-1)}`$ 出发，独立消费各自数据分片，用标准 AdamW 连跑 $`H`$ 步（典型值 $`H = 500`$）。在这 500 步期间，跨城光纤零流量，短时链路闪断毫不影响岛内 GPU 满载。
2. **伪梯度提取（Pseudo-Gradient）**：跑满 $`H`$ 步得到本地新权重 $`\theta_k^{(t, H)}`$ 后，计算这 500 步的累计位移向量作为伪梯度：

$$\Delta_k^{(t)} = \theta^{(t-1)} - \theta_k^{(t, H)}$$

3. **外层优化（Outer Loop，广域网聚合 + Nesterov 动量）**：各孤岛通过广域网做一次全局 AllReduce 算出平均伪梯度 $`\bar{\Delta}^{(t)} = \frac{1}{M}\sum_{k=1}^M \Delta_k^{(t)}`$，再由外层 Nesterov Momentum SGD 更新全局权重（典型超参 $`\eta_{\text{outer}} = 0.7, \mu = 0.9`$）：

$$v^{(t)} = \mu \cdot v^{(t-1)} + \bar{\Delta}^{(t)}$$

$$\theta^{(t)} = \theta^{(t-1)} - \eta_{\text{outer}} \cdot \left(\mu \cdot v^{(t)} + \bar{\Delta}^{(t)}\right)$$

随后将新权重 $`\theta^{(t)}`$ 下发回各孤岛开启下一轮 500 步。

![同步 DDP vs 跨机房 DiLoCo：500 步本地 AdamW 如何把广域网通信压降 500 倍](assets/24-ai-cluster-distributed-algorithms/fig-05.svg)

为何把「简单权重平均」换成「伪梯度 + 外层 Nesterov 动量」，就能撑起 $`H = 500`$ 步独立训练而不垮收敛？核心在于两层分工：内层 AdamW 的二阶动量先完成了各层曲率自适应缩放，使 500 步累积出的伪梯度比单步随机梯度平滑得多；外层 Nesterov 动量则充当低通滤波器，抵消不同孤岛因数据分片差异引发的横向漂移，同时沿主谷底方向保持惯性加速。

在 `tools/sim.py ai_cluster` 的 7B bf16（14 GB 参数）测算中，单次全局同步双程流量同为 28.0 GB，按步均摊后：同步 DDP（`H=1`）每步 28.0 GB；`H=50` 降至 0.56 GB（50× 压缩）；`H=500` 骤降至 0.056 GB（500× 压缩）。假设岛内跑完 500 步耗时 120 秒，跨城平均带宽需求不到 2 Gbps，连常规城域云专线都游刃有余。同时各机房变成了天然的故障隔离舱：某座机房内一台机器重启不再拖垮其余机房，后续异步/流式 DiLoCo 变体甚至能把不同代际的异构算力孤岛拼成统一训练池。

当然 DiLoCo 也有清晰边界：每个孤岛内部至少要能靠 3D 并行装下完整模型副本（因此它替代的是最外层数据并行，而非机内张量并行）；当孤岛数 $`M`$ 过大或 $`H`$ 推得过高时，有效全局批量膨胀会令外层学习率与动量超参更敏感，处理不当仍会带来轻微困惑度损失。

---

## 第四重演进：分布式大模型推理的新一致性难题——Prefix-Cache 亲和路由与 PD 分离

模型训完上线，分布式算法的战场从周期性全员张量同步切换到高并发请求的状态路由。在线大模型推理彻底改写了传统无状态负载均衡规则，根源在于两项物理特征：计算-访存两阶段割裂，以及 TB 级可复用 KV-Cache 状态。

### Prefill 与 Decode 互相踩踏：PD 分离如何解耦 TTFT 与 TPOT

一次大模型推理拆成两个物理脾气截然相反的阶段 [[17]](https://arxiv.org/abs/2309.06180) [[19]](https://arxiv.org/abs/2401.09670)：

- **Prefill（预填充）**：一次性并行消化整段输入 Prompt（如 8K–32K Token），算出首字（决定 TTFT）并写入整套 KV-Cache，属于典型算力受限（Compute-Bound）负载。
- **Decode（自回归解码）**：每吐一个新 Token（决定 TPOT）都要把全部历史 KV-Cache 从 HBM 显存搬进芯片做一次矩阵-向量乘，几乎全卡在显存带宽上，属于显存带宽受限（Memory-Bandwidth-Bound）负载。

混部引擎里，一条突然闯入的 32K 长 Prompt Prefill 会抢光 SM 算力几百毫秒，把同机几十个正在流畅吐字的 Decode 请求瞬间卡出毛刺。Chunked Prefill 通过切块缓解了卡顿，却解决不了两者在最优并行配置上的冲突。于是 DistServe（OSDI 2024）[[19]](https://arxiv.org/abs/2401.09670) 与 Mooncake（FAST 2025）[[18]](https://arxiv.org/abs/2407.00079) 推动了 PD 分离（Prefill-Decode Disaggregation）：将集群显式拆成 Prefill 池与 Decode 池，Prefill 算完首字后经高速 RDMA 把 KV-Cache 零拷贝推给 Decode 节点接管吐字，彻底解耦两条 SLA 并实现独立扩缩容。

### 无状态轮询的缓存惨案与「近似前缀树 + 过载 P2C 回退」路由

然而即便做好 PD 分离，真实生产流量（长 System Prompt、企业知识库 RAG、多轮对话与十几轮工具调用的 Coding Agent）里动辄 70%–95% 的输入 Token 属于重复公共前缀。单机侧，vLLM 的 PagedAttention + Automatic Prefix Caching [[17]](https://arxiv.org/abs/2309.06180) 与 SGLang 的 RadixAttention [[16]](https://arxiv.org/abs/2312.07104) 已能将历史 KV 块组织成前缀基数树（Radix Tree）留存在显存中按 LRU 复用。

可一扩展到 16 台乃至上百台推理节点，无状态轮询或最小连接数网关立刻毁掉了单机 Radix Tree 的全部努力：用户第 1 轮落在 Worker-3 算完 10K 前缀，第 2 轮被网关随手轮询到 Worker-4 重算一遍，第 3 轮又飘去 Worker-5。在 `tools/sim.py ai_cluster` 的 16 节点二八热点仿真里，轮询命中率跌至 44.1%，超过一半 Prefill 算力白白烧在重复计算里。

如何构建分布式前缀路由？直接上强一致全局缓存索引（每次显存块 LRU 淘汰都走 Raft 或锁同步网关）完全行不通——每秒上万次显存块分配驱逐瞬间就会压垮控制面；若套用 [DIST-09](./09-consistent-hashing-sharding.md) 对整条 Prompt 做一致性哈希，多轮对话每轮末尾都在追加新词，哈希值轮轮剧变；即便只截取前 $`k`$ 个 Token 做前缀哈希，既无法匹配多级分叉树，又会在热门前缀突发流量时把单机队列彻底打爆。

SGLang Cache-Aware Router、vLLM Production Stack 与 Mooncake 给出的工业解法，是刻意放弃强一致、把「近似全局前缀树」与「过载动态退避」揉在一起 [[16]](https://arxiv.org/abs/2312.07104) [[18]](https://arxiv.org/abs/2407.00079)：

1. **路由器侧维护轻量级近似前缀树**：网关在本地内存为每台 Worker 维护一棵逻辑前缀树（辅以 Worker 周期性异步上报活跃前缀摘要）。每路由一条请求到 Worker $`w`$，网关顺手将其 Token 前缀插入 $`w`$ 的近似树并按近似 LRU 修剪。哪怕个别叶子因后端显存紧张提前被逐出，代价仅仅是那次请求退化为缓存未命中重算一遍 Prefill——弱一致绝不破坏推理语义正确性，却换来了亚毫秒级无锁转发吞吐。
2. **命中率与队列平衡的动态双因子裁决**：请求到达后先检索所有 Worker 近似前缀树找到最长匹配节点 $`w^*`$，同时检查全集群最大队列深度 $`L_{\max}`$ 与最小队列深度 $`L_{\min}`$ 的失衡比值。稳态平衡期直接发往 $`w^*`$，将 16 节点命中率从 44.1% 拉升至 95.2%；一旦爆款前缀导致 $`w^*`$ 排队越过过载阈值，立刻熔断死板亲和，回退到 Power of Two Choices（P2C，随机二选一）[[20]](https://doi.org/10.1109/71.963420) 或最空闲节点 $`w_{\text{idle}}`$。这不仅即时救活尾延迟，还顺手让 $`w_{\text{idle}}`$ 算出一份该热点前缀的自然副本，后续流量得以在多机间自动分摊。
3. **跨机共享 RDMA KV 池化（Mooncake / LMCache）**：对于超长 RAG 文档与高频上下文，Mooncake 将闲置服务器 CPU DRAM 与 NVMe SSD 联成统一 RDMA KV-Cache 池 [[18]](https://arxiv.org/abs/2407.00079)；当热点节点显存满载、请求被调度到空闲节点时，新节点直接经 RDMA 以数十 GB/s 拉取现成 KV 块灌入显存，连重算 Prefill 的开销也一并省去。

---

## 可复现仿真实验：量化四重物理瓶颈与算法收益

仓库内置的 `tools/sim.py ai_cluster` 以确定性随机种子（`--seed 42`）一次性复现了本章四个关键定量拐点。在仓库根目录运行：

```bash
python3 tools/sim.py ai_cluster
```

实测输出如下：

```json
{
  "allreduce_ring_vs_tree_ms": [
    {"n_gpus": 8, "16MB": {"ring_ms": 0.77, "tree_ms": 0.83}, "2GB": {"ring_ms": 70.21, "tree_ms": 92.09}},
    {"n_gpus": 64, "16MB": {"ring_ms": 2.52, "tree_ms": 0.92}, "2GB": {"ring_ms": 80.64, "tree_ms": 92.18}},
    {"n_gpus": 512, "16MB": {"ring_ms": 15.97, "tree_ms": 1.01}, "2GB": {"ring_ms": 95.17, "tree_ms": 92.27}},
    {"n_gpus": 4096, "16MB": {"ring_ms": 123.49, "tree_ms": 1.1}, "2GB": {"ring_ms": 202.83, "tree_ms": 92.36}}
  ],
  "barrier_straggler_scaling": [
    {"n_gpus": 8, "mean_barrier_step_ms": 102.3, "straggler_overhead_pct": 2.3},
    {"n_gpus": 64, "mean_barrier_step_ms": 106.9, "straggler_overhead_pct": 6.9},
    {"n_gpus": 512, "mean_barrier_step_ms": 124.3, "straggler_overhead_pct": 24.3},
    {"n_gpus": 4096, "mean_barrier_step_ms": 144.8, "straggler_overhead_pct": 44.8}
  ],
  "diloco_wan_compression": [
    {"local_steps_H": 1, "wan_gb_per_global_step_per_replica": 28.0, "wan_gb_amortized_per_step": 28.0, "compression_vs_sync_ddp": "1x"},
    {"local_steps_H": 50, "wan_gb_per_global_step_per_replica": 28.0, "wan_gb_amortized_per_step": 0.56, "compression_vs_sync_ddp": "50x"},
    {"local_steps_H": 500, "wan_gb_per_global_step_per_replica": 28.0, "wan_gb_amortized_per_step": 0.056, "compression_vs_sync_ddp": "500x"}
  ],
  "prefix_cache_routing_16_workers": {
    "round_robin_hit_rate_pct": 44.1,
    "prefix_affinity_hit_rate_pct": 95.2
  }
}
```

四组数据逐一拆解：

1. **Ring vs Tree AllReduce 的规模反杀拐点**（单跳延迟 $`\alpha = 15\;\mu\text{s}`$、有效带宽 $`B = 50\;\text{GB/s}`$）：对于 `16 MB` 中小张量，8 卡时 Ring 略快（`0.77 ms` vs `0.83 ms`），64 卡即被反超（`2.52 ms` vs `0.92 ms`），扩到 4,096 卡时 Ring 崩到 `123.49 ms`，而 Tree 仅缓升至 `1.10 ms`（快 112 倍）。对于 `2 GB` 大张量，8–64 卡上 Ring 凭借带宽下界占优（`70.21 ms` vs `92.09 ms`；`80.64 ms` vs `92.18 ms`），但跨越 512 卡出现交叉（`95.17 ms` vs `92.27 ms`），到 4,096 卡连大张量也被 Ring 的 $`O(N)`$ 延迟项反杀（`202.83 ms` vs `92.36 ms`）。
2. **同步屏障下的慢卡拖尾放大**：基准步时 100 ms、单卡 0.2% 概率触发 18–48 ms 抖动（连续 80 步均值）。8 卡集群平均步时仅 `102.3 ms`（额外开销 `2.3%`），64 卡升至 `106.9 ms`（`6.9%`），512 卡跳至 `124.3 ms`（`24.3%`），到 4,096 卡恶化至 `144.8 ms`，直接吃掉 `44.8%` 步时。这说明把 8 卡单机实测的算力利用率线性外推到万卡集群，必然严重低估尾部开销。
3. **DiLoCo 广域网流量压缩**：在 7B bf16（14 GB 参数）模型上，单次全局同步双程流量恒为 `28.0 GB / 副本`。同步 DDP（`H=1`）每步均摊 `28.0 GB`；`H=50` 压至 `0.56 GB`（50× 压缩）；`H=500` 压至 `0.056 GB`（500× 压缩），跨机房训练的广域网压力直接降低两个多数量级。
4. **16 节点推理集群 Prefix 亲和路由**：模拟 800 条二八热点请求（20% 高频系统提示词承载 80% 流量，共 40 种前缀）进入 16 台单机容量 6 个前缀的 Worker。轮询路由反复驱逐热点前缀，命中率仅 `44.1%`；Prefix 亲和路由将热点稳定汇聚在对应宿主节点，命中率飙升至 `95.2%`。

---

## 工业落地与企业级系统对照：五套生产栈的架构切刀

同样的物理瓶颈落进不同组织的硬件基因与业务诉求里，分化出五套代表性工业栈。

![五大工业 AI 集群分布式系统对照：NCCL、Llama 3、DiLoCo、FSDP/ZeRO 与 SGLang/Mooncake](assets/24-ai-cluster-distributed-algorithms/fig-06.svg)

- **NVIDIA NCCL（2.4+ / NVLS / SHARP）**：启动时穿透 sysfs 自发现 GPU、PCIe Switch、NUMA、NVLink 与 RDMA 网卡拓扑，编织多条互不干扰的并行 Channel [[4]](https://developer.nvidia.com/blog/massively-scale-deep-learning-training-nccl-2-4/) [[5]](https://github.com/NVIDIA/nccl)。运行期按 `(N, M)` 动态在 Ring、Double Binary Tree、CollNet（IB SHARP）与 NVLS（NVSwitch 在网归约）间切换；小消息走 LL/LL128 低延迟协议，大消息走 Simple 零拷贝协议。数据面刻意不引入任何共识或局部摘除逻辑，异常直接抛超时交由上层框架重建通信域。
- **Meta Llama 3（16,384 张 H100 RoCEv2 集群）**：在 2024 年报告中把 4D 并行（TP/CP/PP/DP）严格映射到三级胖树（Clos）物理拓扑上——Pod 内无收敛比、跨 Pod 收敛比 1:7，强行把 TP=8 锁进单机 NVLink，CP/PP 留在同 Pod 内，仅让 FSDP/DP 跨越收敛层 [[10]](https://arxiv.org/abs/2407.21783)。网络层改造交换机 ECN 阈值与增强型 ECMP 路由消除 RoCEv2 微突发拥塞；容错层依靠 PyTorch Flight Recorder 快速定界 54 天内的 419 次中断、自动化剔除坏机并拉起热备，把有效训练时间稳在 90% 以上。
- **Google DeepMind DiLoCo 与 Pathways**：在单园区多 Pod 编排层，Pathways（MLSys 2022）用集中式轻量数据流调度与 Gang Scheduling 取代刚性 SPMD，把跨 Pod TPU 切片编排成异步计算图 [[15]](https://arxiv.org/abs/2203.12533)；在跨地域广域网层，DiLoCo 用 $`H=500`$ 步内层 AdamW 叠加外层 Nesterov 动量聚合伪梯度 [[14]](https://arxiv.org/abs/2311.08105)，使跨数据中心训练摆脱百 Gbps 专线桎梏并获得孤岛级故障隔离。
- **PyTorch FSDP / DeepSpeed ZeRO-3**：把 AllReduce 拆成前向 `AllGather` 与反向 `ReduceScatter` 并与计算流深度重叠 [[6]](https://arxiv.org/abs/1910.02054) [[7]](https://arxiv.org/abs/2304.11277)；通过 Hybrid Sharding（HSDP）在机内做全分片、跨机做常规复制平衡通信与显存；配合 TorchElastic Rendezvous 与可重分片 PyTorch DCP 异步快照 [[13]](https://pytorch.org/docs/stable/distributed.checkpoint.html)，打通大规模弹性续训闭环。
- **SGLang Router / vLLM Production Stack / Mooncake**：SGLang 在单机 RadixAttention 基础上推出带近似前缀树与负载均衡熔断的分布式路由器 [[16]](https://arxiv.org/abs/2312.07104)；vLLM 以 PagedAttention 解决显存碎片并向 PD 分离与缓存感知路由演进 [[17]](https://arxiv.org/abs/2309.06180)；Mooncake 更进一步以分布式 RDMA KV-Cache 池为中心，通过全局调度器 Conductor 统一协管 Prefill 池、Decode 池、前缀路由与过载早拒绝（Early Rejection）[[18]](https://arxiv.org/abs/2407.00079)，防止过载请求触发全集群亚稳态崩塌（见 [DIST-23](./23-metastable-overload-control.md)）。

| 工业系统 / 框架 | 核心解决的分布式痛点 | 关键通信 / 路由算法魔改 | 一致性与容错边界 | 工程代价与适用盲区 |
|---|---|---|---|---|
| **NVIDIA NCCL (2.4+ / NVLS)** [[4]](https://developer.nvidia.com/blog/massively-scale-deep-learning-training-nccl-2-4/) [[5]](https://github.com/NVIDIA/nccl) | Ring 在千卡中小张量上 $`O(N)`$ 延迟爆炸；单树带宽减半 | 按 `(N, M)` 动态切 Ring / Double Binary Tree；多 Channel 并行；NVLS / IB SHARP 在网规约 | 数据面零共识、零局部摘除；链路或单卡异常即抛超时由上层整组重建 | 强绑定高速同构互联（NVLink / IB / 无损 RoCEv2）；遇灰度慢卡即全局卡顿 |
| **Meta Llama 3（16K H100）** [[10]](https://arxiv.org/abs/2407.21783) | 万卡高频硬件故障（54 天 419 次中断）与以太网拥塞拖尾 | 4D 并行严格映射 Clos 物理拓扑；ECN 与流调度改造 RoCEv2；Flight Recorder 定位死锁 | 控制面自动隔离坏机 + 热备替换 + 高频异步快照，守住 90%+ 有效训练时间 | 需要深度调优网卡/交换机与全链路诊断探针，中小团队运维门槛极高 |
| **DeepMind DiLoCo / Pathways** [[14]](https://arxiv.org/abs/2311.08105) [[15]](https://arxiv.org/abs/2203.12533) | 单机房供电封顶、跨地域 WAN 带宽比机内低 2–3 个数量级 | 岛内跑 $`H=500`$ 步 AdamW，跨城仅传伪梯度并做外层 Nesterov 动量；Pathways 异步数据流编排 | 孤岛级故障隔离，容忍跨地域短时断网与异构速度差异，无需跨洲硬屏障 | 单岛需装得下完整模型副本；岛数过多或 $`H`$ 过大时外层超参敏感且有轻微漂移 |
| **PyTorch FSDP / DeepSpeed ZeRO-3** [[6]](https://arxiv.org/abs/1910.02054) [[7]](https://arxiv.org/abs/2304.11277) [[13]](https://pytorch.org/docs/stable/distributed.checkpoint.html) | 数据并行每卡全量冗余参数/优化器状态导致显存 OOM | 拆 AllReduce 为前向 `AllGather` + 反向 `ReduceScatter`；HSDP 机内分片/机间复制；异步 DCP 快照 | 借助 TorchElastic / etcd 管 Rendezvous 纪元与可重分片快照提交点 | 过细拆分粒度或小微批下高频小包通信反压计算，导致重叠收益缩水 |
| **SGLang / vLLM / Mooncake** [[16]](https://arxiv.org/abs/2312.07104) [[17]](https://arxiv.org/abs/2309.06180) [[18]](https://arxiv.org/abs/2407.00079) | 无状态轮询浪费长前缀 KV-Cache；Prefill 阻塞同机 Decode | 近似全局 Radix 前缀路由表 + 负载阈值 P2C 回退；PD 分离 + 分布式 RDMA KV 池 + 准入早拒 | 路由表主动接受弱一致与缓存驱逐陈旧，换取亚毫秒转发吞吐与 95%+ 命中率 | 爆款前缀易触发热点队列倾斜，需精细调校过载阈值、副本扩散与早拒策略 |

---

## 场景选型与工程取舍：四问裁决与三条反模式

面对真实业务的 AI 集群架构评审，按下面这棵四步决策树逐层划清物理边界，就能把绝大多数争论收敛成可执行方案。

![AI 集群训练与推理分布式算法选型决策树：拓扑、带宽与状态亲和的四步裁决](assets/24-ai-cluster-distributed-algorithms/fig-07.svg)

1. **第一问：核心负载是大规模同步训练，还是在线大模型推理？**
   训练追求全集群吞吐（MFU / Goodput）与收敛稳定性，通信是高度规整的周期性大张量同步；推理追求单请求 TTFT、TPOT 与单位 Token 成本，面对高度偏斜的随机并发流。把训练的大批量强同步照搬进推理会毁掉交互体验，把传统无状态轮询照搬进长前缀推理则会白烧大半 Prefill 算力。
2. **第二问（训练路线）：全部算力是否位于同一套高带宽无损 RDMA 集群内？**
   - **单园区高带宽集群（IB / 调优 RoCEv2）**：走 NCCL 2.4+（Tree/Ring 自动切换，硬件支持则开 NVLS/SHARP）+ 3D/4D 并行（TP 锁死单机 NVLink，PP 与 FSDP/HSDP 跨机 RDMA）。规模刚过 512 卡就应同步上线 GPU→Host DRAM→对象存储异步分层 Checkpointing 与 Flight Recorder 坏卡自动隔离，别等上了 4,096 卡被慢卡吃掉近半算力再补课。
   - **跨机房 / 跨地域算力拼盘**：切向 DiLoCo / Local SGD。单岛内跑常规同步 3D 并行，岛间每 $`H = 50 \sim 500`$ 步聚合一次伪梯度并用外层 Nesterov 动量更新。按跨城实测带宽反推最小可行 $`H`$：只要外层通信占岛内总计算耗时低于 5%，就不必盲目拉大 $`H`$ 冒漂移风险。
3. **第三问（推理路线）：在线流量是否具有高复用长前缀特征？**
   - **高复用长前缀（System Prompt > 2K Token、多轮对话、固定知识库 RAG、多步 Agent）**：采用近似 Prefix-Cache 亲和路由 + 队列阈值过载回退 P2C；对长短请求混合且 TTFT/TPOT 双敏感的业务，进一步叠加 PD 分离与跨机 RDMA KV 池（Mooncake / LMCache）。切记把网关前缀树刻意做成弱一致近似结构，把调优精力留给热点熔断与副本扩散阈值。
   - **独立短 Prompt / 低复用场景（短翻译、分类、单轮随机问答）**：前缀缓存省下的算力微乎其微，直接走无状态 P2C 或最小排队 Token 数（Least-Queued-Tokens）路由即可拿到最优尾延迟，免除维护分布式前缀索引的额外复杂度。
4. **第四问（全局边界）：强一致控制面与高速数据面是否切分干净？**
   凡涉及成员纪元（Epoch）、Rank 拓扑视图、Checkpoint 原子提交指针、权重版本切换与故障机黑名单，全部留在强一致控制面（etcd / ZooKeeper / Raft，见 [DIST-06](./06-raft-design.md) 与 [DIST-14](./14-locks-leases-fencing.md)）；凡涉及百 GB 梯度规约、激活传递与万级 QPS 前缀转发，放手交给拓扑感知协议与弱一致路由。

收尾前记下三条交过昂贵学费的选型反模式：

- **反模式一：拿 8 卡单机的通信与抖动表现线性外推万卡规模**。8 卡上 Ring 比 Tree 还快 8%（0.77 vs 0.83 ms），0.2% 抖动仅添 2.3% 噪声；扩到 4,096 卡，同样参数会瞬间翻脸成 Ring 慢 112 倍、慢卡吞掉 44.8% 步时。千卡以上架构选型必须先过 Alpha-Beta 缩放曲线与极值压测。
- **反模式二：同步停训写 Checkpointing，或丢掉 Epoch 围栏做异步快照**。同步停训写盘每小时焚烧十几分钟万卡算力；但做了异步后台刷盘却不靠控制面单调 Epoch 加 Fencing 锁，一次网络抖动后的僵尸重连就能把旧快照写进新目录，静默污染价值高昂的模型权重。
- **反模式三：推理网关在「无状态死轮询」和「无退避静态前缀哈希」两个极端里二选一**。纯轮询浪费过半 Prefill 算力；不带过载回退的静态前缀哈希会在爆款业务前缀突增时把单台 GPU 打进亚稳态雪崩（见 [DIST-23](./23-metastable-overload-control.md)）。只有「近似前缀亲和 + 负载失衡触发 P2C 熔断扩散」，才同时守住命中率与尾延迟。

至此，五篇前沿番外篇全部合拢。从零磁盘对象存储共识（[DIST-20](./20-zero-disk-object-store-consensus.md)）、微秒级 RDMA/CXL 共识（[DIST-21](./21-rdma-cxl-microsecond-consensus.md)）、大规模调度放置（[DIST-22](./22-distributed-scheduling-placement.md)）、亚稳态过载背压（[DIST-23](./23-metastable-overload-control.md)）走到本章的万卡 AI 集群，贯穿近半个世纪的不变规律愈发清晰：每当硬件物理边界（磁盘、网卡、供电、显存带宽）改写一次数量级，分布式算法就要在一致性强度、同步频率与拓扑映射之间重新寻找平衡点。看懂了这门平衡术，未来无论计算介质如何换代，你都能第一时间认出新协议里的老灵魂。

---

## 参考文献

[1] Mu Li et al., Scaling Distributed Machine Learning with the Parameter Server (USENIX OSDI 2014) [https://www.usenix.org/conference/osdi14/technical-sessions/presentation/li_mu](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/li_mu)

[2] Pitch Patarasuk, Xin Yuan, Bandwidth Optimal All-reduce Algorithms for Clusters of Workstations (JPDC Vol. 69, No. 2, 2009) [https://doi.org/10.1016/j.jpdc.2008.09.002](https://doi.org/10.1016/j.jpdc.2008.09.002)

[3] Alexander Sergeev, Mike Del Balso, Horovod: fast and easy distributed deep learning in TensorFlow (arXiv:1802.05799, 2018) [https://arxiv.org/abs/1802.05799](https://arxiv.org/abs/1802.05799)

[4] NVIDIA Developer Blog, Massively Scale Your Deep Learning Training with NCCL 2.4 (Double Binary Trees, 2019) [https://developer.nvidia.com/blog/massively-scale-deep-learning-training-nccl-2-4/](https://developer.nvidia.com/blog/massively-scale-deep-learning-training-nccl-2-4/)

[5] NVIDIA, NVIDIA/nccl: Optimized primitives for collective multi-GPU communication [https://github.com/NVIDIA/nccl](https://github.com/NVIDIA/nccl)

[6] Samyam Rajbhandari, Jeff Rasley, Olatunji Ruwase, Yuxiong He, ZeRO: Memory Optimizations Toward Training Trillion Parameter Models (SC 2020 / arXiv:1910.02054) [https://arxiv.org/abs/1910.02054](https://arxiv.org/abs/1910.02054)

[7] Yanli Zhao et al., PyTorch FSDP: Experiences on Scaling Fully Sharded Data Parallel (PVLDB Vol. 16, No. 12, 2023 / arXiv:2304.11277) [https://arxiv.org/abs/2304.11277](https://arxiv.org/abs/2304.11277)

[8] Mohammad Shoeybi et al., Megatron-LM: Training Multi-Billion Parameter Language Models Using Model Parallelism (arXiv:1909.08053, 2019) [https://arxiv.org/abs/1909.08053](https://arxiv.org/abs/1909.08053)

[9] Deepak Narayanan et al., Efficient Large-Scale Language Model Training on GPU Clusters Using Megatron-LM (SC 2021 / arXiv:2104.04473) [https://arxiv.org/abs/2104.04473](https://arxiv.org/abs/2104.04473)

[10] Meta Llama Team (Aaron Grattafiori, Abhimanyu Dubey et al.), The Llama 3 Herd of Models (arXiv:2407.21783, 2024) [https://arxiv.org/abs/2407.21783](https://arxiv.org/abs/2407.21783)

[11] Ziheng Jiang et al., MegaScale: Scaling Large Language Model Training to More Than 10,000 GPUs (USENIX NSDI 2024 / arXiv:2402.15627) [https://arxiv.org/abs/2402.15627](https://arxiv.org/abs/2402.15627)

[12] Borui Wan et al., ByteCheckpoint: A Unified Checkpointing System for LLM Development (USENIX NSDI 2025 / arXiv:2407.20143) [https://arxiv.org/abs/2407.20143](https://arxiv.org/abs/2407.20143)

[13] PyTorch Documentation, Distributed Checkpoint (torch.distributed.checkpoint) [https://pytorch.org/docs/stable/distributed.checkpoint.html](https://pytorch.org/docs/stable/distributed.checkpoint.html)

[14] Arthur Douillard et al., DiLoCo: Distributed Low-Communication Training of Language Models (arXiv:2311.08105, 2023) [https://arxiv.org/abs/2311.08105](https://arxiv.org/abs/2311.08105)

[15] Paul Barham et al., Pathways: Asynchronous Distributed Dataflow for ML (MLSys 2022 / arXiv:2203.12533) [https://arxiv.org/abs/2203.12533](https://arxiv.org/abs/2203.12533)

[16] Lianmin Zheng et al., SGLang: Efficient Execution of Structured Language Model Programs (NeurIPS 2024 / arXiv:2312.07104) [https://arxiv.org/abs/2312.07104](https://arxiv.org/abs/2312.07104)

[17] Woosuk Kwon et al., Efficient Memory Management for Large Language Model Serving with PagedAttention (ACM SOSP 2023 / arXiv:2309.06180) [https://arxiv.org/abs/2309.06180](https://arxiv.org/abs/2309.06180)

[18] Ruoyu Qin et al., Mooncake: A KVCache-centric Disaggregated Architecture for LLM Serving (USENIX FAST 2025 / arXiv:2407.00079) [https://arxiv.org/abs/2407.00079](https://arxiv.org/abs/2407.00079)

[19] Yinmin Zhong et al., DistServe: Disaggregating Prefill and Decoding for Goodput-optimized Large Language Model Serving (USENIX OSDI 2024 / arXiv:2401.09670) [https://arxiv.org/abs/2401.09670](https://arxiv.org/abs/2401.09670)

[20] Michael Mitzenmacher, The Power of Two Choices in Randomized Load Balancing (IEEE TPDS Vol. 12, No. 10, 2001) [https://doi.org/10.1109/71.963420](https://doi.org/10.1109/71.963420)

---

[上一篇：DIST-23 亚稳态故障与背压控制](./23-metastable-overload-control.md) · [目录](./README.md) · [全书全景速查：DIST-19](./19-selection-atlas.md)
