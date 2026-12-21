# DIST-20｜前沿番外｜对象存储原生共识：S3 条件写、无盘架构与跨 AZ 账单革命

> 读完 [DIST-08](./08-flexible-quorum-shared-log.md) 时，很多人以为 AWS Aurora、Apache BookKeeper 和 Meta Delos 已经把「存算分离」推到了尽头——计算层无状态化，日志池独立扩缩，一切看起来无懈可击。直到云账单给出了一记冷酷的耳光：在公有云上，传统三可用区（3-AZ）多副本复制真正烧钱的大头往往早已超过 CPU 和块存储本身，而是每跨一次可用区边界都要双边计费的跨 AZ 网络流量。随着 2020 年 AWS S3 免费升级强读写一致，以及 2024 年 8 月与 11 月先后补齐 `If-None-Match` 与 `If-Match` 原子条件写，廉价的对象存储桶一夜之间拥有了线性一致 Compare-And-Swap（CAS）能力，直接从「冷归档仓库」跃升为共识原语与无限耐久共享日志基础设施。读完本章，你将看清对象存储原生共识的理论基石、五大工业系统的源码级架构分叉、22 倍成本落差背后的延迟—争抢数学边界，以及什么业务必须对纯无盘 S3 坚决踩刹车。

## 核心结论

- **跨 AZ 流量计费击穿了传统 3-AZ 复制的经济底线**：自建机房时代机架间局域网近乎免费，因此 Kafka 与 Multi-Raft 习惯让节点自带本地盘并在三副本间高频同步复制。搬上公有云后，跨可用区流量按出向 `0.01 美元/GB` 加入向 `0.01 美元/GB` 双边计费（合计 `0.02 美元/GB`）[[1]](https://aws.amazon.com/ec2/pricing/on-demand/)。在 100 MB/s 持续写入下，生产者跨区路由、两份跨区副本同步与消费者跨区拉取叠加出 $`3.33\times`$ 流量放大，每月仅跨 AZ 流量账单就高达 16,875 美元，反超三副本 EBS 磁盘费用（14,175 美元）。
- **对象存储条件写补齐了共识数 $`\infty`$ 的最后一块拼图**：依据 Maurice Herlihy 的无等待同步分层定理，只提供强一致读写的对象存储其共识数仅为 $`1`$，无法在异步网络下独立实现多进程互斥或定序 [[2]](https://doi.org/10.1145/114005.102808)。随着 AWS S3 在 2024 年 8 月推出 `If-None-Match: *` [[3]](https://aws.amazon.com/about-aws/whats-new/2024/08/amazon-s3-conditional-writes/)、11 月补齐基于 ETag 的 `If-Match` [[4]](https://aws.amazon.com/about-aws/whats-new/2024/11/amazon-s3-functionality-conditional-writes/)（与 Google Cloud Storage 的 `ifGenerationMatch` [[5]](https://cloud.google.com/storage/docs/request-preconditions) 及 Azure Blob 条件头 [[6]](https://learn.microsoft.com/en-us/rest/api/storageservices/specifying-conditional-headers-for-blob-service-operations) 齐平），对象存储获得了线性一致 CAS 寄存器语义，共识数跃升至 $`\infty`$，得以在不依赖 ZooKeeper、Raft 或 DynamoDB 的前提下构造无锁 Leader 租约、Epoch Fencing 与原子 Manifest 提交。
- **「不可变分段 + 条件写指针」重构了共享日志与崩溃恢复**：对象存储原生共识的核心范式是将大体积数据载荷与极小体积状态定序彻底拆离——WAL、SSTable 或 Parquet 数据文件无锁并发直写对象存储且永不原地修改，仅在推进编号 Manifest 链或切换元数据指针时触发条件写。任何被旧写者残留的孤儿分段因未被最新 Manifest 引用而天然不可见，崩溃恢复从复杂的日志截断协商化简为一次线性快照扫描。
- **攒包窗口与单写者收敛决定了成本与可用性的生死线**：可复现仿真 `tools/sim.py zero_disk` 显示，在 100 MB/s 持续写入与 7 天留存场景下，无盘 S3 通过 250 ms 攒包将月度总支出从经典 3-AZ 的 31,050 美元 压缩至 1,410.28 美元（22 倍成本落差），代价是提交 P99 延迟升至约 320 ms；反之，若放任多写者裸抢同一个 `If-None-Match` 槽位，并发写者从 1 增至 8 时 `412 Precondition Failed` 冲突浪费率会从 0.0% 飙升至 85.4%，直接引发尾延迟雪崩。
- **工业界已分化出五条成熟路线，但纯无盘 S3 绝非万能银弹**：WarpStream、AutoMQ、SlateDB、Turbopuffer 与 Apache Iceberg / Delta Lake 分别在消息流、嵌入式 KV、向量检索与湖仓表格式上走出了纯无盘攒包、EBS 混合热通道与去外部锁 OCC 三类工程解。凡是能接受 50–500 ms 写延迟且跨 AZ 流量占比高的吞吐型负载，无盘架构收益巨大；凡是微秒/亚毫秒级撮合、强交互小事务 OLTP 或高并发争抢单热 Key 的场景，则必须坚决留在本地 NVMe 共识或硬件加速赛道。

---

## 隐形头号账单：当 3-AZ 跨区流量把经典复制逼到墙角

翻看本书前面十几章的演进史，从 Paxos、Raft 到 Multi-Raft 与 Kafka，诞生于 2005–2015 年的分布式系统普遍暗含一条前提：磁盘和内存昂贵，机房内机架间带宽近乎免费。因此经典存算一体多副本架构顺理成章——每台节点挂载本地盘，收到写入后在三副本间同步复制，兼顾毫秒级延迟与单点容灾。

这套设计搬上公有云后，经济前提被彻底改写。为了扛住单可用区（Availability Zone，AZ）故障，生产级 Kafka、TiKV 或 CockroachDB 通常跨三 AZ 对称部署；而在 AWS 等主流公有云上，同 Region 跨 AZ 的实例间网络流量实行双边计费：发送端出向 `0.01 美元/GB`，接收端入向再收 `0.01 美元/GB`，每穿越一次 AZ 边界就要付出实打实的 `0.02 美元/GB` [[1]](https://aws.amazon.com/ec2/pricing/on-demand/)。

![从本地盘多副本到对象存储原生共识：四代云上数据基础设施的演进](assets/20-zero-disk-object-store-consensus/fig-01.svg)

### 算一笔让架构师倒吸凉气的 3.33 倍账单

我们用一个教学基线场景来做笔透明核算【示意】（该模型与本章后文可复现仿真 `tools/sim.py zero_disk` 的参数严格对齐）：假设业务有一条持续写入带宽为 100 MB/s 的实时数据流（日志、埋点或变更事件流），按 30 天自然月计，每月新摄入原始数据量约为：

$$V_{\text{month}} = \frac{100\;\text{MB/s} \times 30 \times 86400\;\text{s}}{1024} = 253{,}125\;\text{GB} \approx 247.2\;\text{TB}$$

如果这条数据流跑在经典 3-AZ 三副本 Kafka 或 Multi-Raft 集群上，计算节点（生产者与消费者）与存储节点均匀铺在 AZ-a、AZ-b、AZ-c 三个可用区里，每一字节原始数据从产生到被单个下游消费组读走，会在 AZ 边界上经历三道过路费：

1. **入口路由跨 AZ**：生产者随机分布在三个 AZ，而每个分区的 Leader 位于其中某一个 AZ，因此平均有 $`2/3`$ 的写入流量必须跨越 AZ 边界才能抵达 Leader。
2. **多副本同步跨 AZ**：为了防整 AZ 故障，Leader 必须将完整数据同步复制给另外两个 AZ 里的两台 Follower，此处产生严格的 $`2.0\times`$ 跨 AZ 流量。
3. **消费拉取跨 AZ**：在未启用感知就近副本读（如 Kafka KIP-392 Follower Fetching）或需要强一致 Leader 读的场景下，消费者同样有 $`2/3`$ 的概率落在与 Leader 不同的 AZ，再贡献 $`2/3`$ 跨 AZ 流量。

把三段加总，单消费组场景下的跨 AZ 流量放大系数就已经达到：

$$M_{\text{cross-AZ}} = \frac{2}{3} + 2 + \frac{2}{3} = \frac{10}{3} \approx 3.333$$

乘以 `0.02 美元/GB` 的双边跨区单价，每月仅仅花在「网线过路费」上的支出便是：

$$C_{\text{cross-AZ}} = 253{,}125 \times \frac{10}{3} \times 0.02 = 16{,}875.0\;\text{美元/月}$$

注意，这还没算上游有 3 个或 5 个下游消费组反复扇出读取的情况——每多加一个跨 AZ 消费组，账单就再叠加 `3,375 美元/月`。再对比块存储成本：哪怕数据只留存 7 天，三副本挂载 AWS EBS `gp3` 通用卷（按约 `0.08 美元/GB·月` 估算），7 天滚动窗口占用的块存储费用为：

$$C_{\text{EBS-7d}} = 253{,}125 \times 3 \times 0.08 \times \frac{7}{30} = 14{,}175.0\;\text{美元/月}$$

两条数字摆在同一张财务表格里，荒诞的现实立刻浮出水面：经典 3-AZ 复制架构每月的网络与存储基础设施成本合计 31,050 美元，其中超过一半（54.3%）烧在了看不见摸不着的跨 AZ 流量上，比三份高性能云盘本身还要昂贵。哪怕你把 Follower 读优化做到极致、彻底抹掉消费端那 $`2/3`$ 跨区流量，仅写入入口加两份副本复制依然有 $`2.67\times`$ 跨 AZ 放大，每月照样得交出 13,500 美元 过路费。

![跨 AZ 账单黑洞的拓扑根源：3-AZ 复制 3.33 倍流量放大 vs 无盘 S3 零跨区费](assets/20-zero-disk-object-store-consensus/fig-02.svg)

### 账单之外的第二重枷锁：本地盘弹性与 Rebalance 风暴

即便预算能吞下跨 AZ 流量账单，传统存算一体多副本在云上还有三道运维硬伤：

- **扩缩容必然触发数据搬迁风暴**：高峰期扩容新 Broker 或存储节点，必须通过 Partition Rebalance 或 Multi-Raft 副本迁移把数 TB 历史数据拷到新机，耗时动辄数小时，既赶不上突发流量，还挤占线上磁盘 IOPS 并制造新一轮跨 AZ 账单。
- **容量按峰值静态预留**：为了防止消费端堆积撑爆磁盘，每台节点通常按峰值容量的 2–3 倍预留 EBS 卷，平时利用率不足 20% 却全额付费。
- **分层存储只解了半道题**：Kafka Tiered Storage（KIP-405）把旧日志分段异步卸载到 S3，压低了冷存费用，但热写路径依然要跨三 AZ 写进三台 Broker 本地盘，$`3.33\times`$ 跨 AZ 流量与本地状态运维毫发无损。

此时，一个反直觉的架构念头浮现出来：计算节点通过 AWS S3 Gateway VPC Endpoint 走私有骨干直连同 Region 内的 S3 桶，跨 AZ 流量费是 `0 美元/GB` [[7]](https://aws.amazon.com/s3/pricing/)。对象存储并没有违背物理定律——S3 Standard 底层同样跨至少三个 AZ 持久保存数据（11 个 9 年持久性），只是云厂商把多区复制摊销进了超大规模共享池，按单份逻辑存储 `0.023 美元/GB·月` 与每千次 PUT 0.005 美元 定价 [[7]](https://aws.amazon.com/s3/pricing/)。如果能把本地盘与副本间复制网整块擦掉，让无状态节点直写对象存储，跨 AZ 流量费归零，扩容变成秒级拉起容器，Rebalance 搬迁彻底消失。

过去十几年没人敢这么干，因为对象存储长期缺少两样让分布式算法寸步难行的核心语义。

---

## 理论基石：对象存储如何从「冷归档桶」进化为线性一致共识寄存器

把时间拨回 2019 年，如果你在架构评审会上提议「拿 S3 当 WAL 和元数据共识层」，台下的资深工程师能瞬间甩出两条致命反驳：第一，S3 写完新对象后立刻 `LIST` 甚至覆盖写后立刻 `GET`，都可能读到旧版本或 `404 Not Found`（最终一致性），根本没法构建状态机回放；第二，S3 只提供盲目覆盖式的 `PUT`，两个写者同时往同一个路径写 Manifest，后到的那个会悄无声息地覆盖掉先到的提交，直接制造丢数据事故。

短短四年间，公有云对象存储接连补齐了这两块地基，彻底改写了分布式系统的原语版图。

### 两次关键跃迁：2020 强一致与 2024 条件写

第一次转折发生在 2020 年 12 月 1 日。AWS 宣布 Amazon S3 全球所有区域自动、免费升级为强读写一致（Strong Read-After-Write Consistency），无需修改任何客户端代码、不增加任何性能开销 [[8]](https://aws.amazon.com/s3/consistency/) [[9]](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html#ConsistencyModel)。无论你是新写入（`PUT`）、覆盖写、删除对象，还是紧接着执行 `GET`、`HEAD` 与 `LIST`，只要写操作返回 `200 OK`，后续来自全球任何读者的读请求都严格保证看到最新状态，再也不会出现「刚提交完却列举不到新分段」的幽灵现象。

但仅仅拥有强读写一致（线性一致的读写寄存器），还不足以实现分布式共识。早在 1991 年，Maurice Herlihy 在经典论文《Wait-Free Synchronization》中就建立了并发对象的共识数（Consensus Number）层级体系 [[2]](https://doi.org/10.1145/114005.102808)：

- 仅支持线性 `Read` 与 `Write` 的原子寄存器，其共识数严格等于 $`1`$。这意味着在异步网络与节点可能崩溃的模型下，你永远无法仅靠普通 `GET` / `PUT` 让哪怕两个进程达成无等待共识——两个写者先后读取当前 Manifest 版本为 `v7`，各自在本地生成 `v8` 并同时向 `manifest/v8` 发起盲写 `PUT`，两者都会收到 `200 OK`，其中一个写者的提交会被静默覆盖，安全性瞬间击穿。
- 而一旦底层共享对象提供了线性一致的 Compare-And-Swap（CAS）原语，其共识数立刻跃升为 $`\infty`$。任意数量的无状态计算进程，都可以围绕同一个 CAS 寄存器完成互斥抢主、单调定序与状态机原子转移。

正是因为缺少这颗共识数 $`\infty`$ 的原语，2020 年到 2024 年中期的整整三年半里，构建在 AWS S3 之上的数据系统都过得极为拧巴：Google Cloud Storage 早在多年前就支持 `ifGenerationMatch=0`（对象不存在才创建）和 `ifGenerationMatch=<gen>`（版本匹配才覆盖）[[5]](https://cloud.google.com/storage/docs/request-preconditions)，Azure Blob Storage 同样原生支持 `If-None-Match: *`、`If-Match` 及对象租约（Lease Blob）[[6]](https://learn.microsoft.com/en-us/rest/api/storageservices/specifying-conditional-headers-for-blob-service-operations)，唯独市占率最高的 AWS S3 迟迟不给条件写。结果 Delta Lake 跑在 S3 上被迫外挂一套 AWS DynamoDB 充当提交锁服务，Iceberg 必须依赖 Hive Metastore、AWS Glue 或外部关系型数据库做 Catalog 指针 CAS，WarpStream 则必须自建一套独立的高可用元数据控制面来兜住定序。

真正的分水岭降临在 2024 年下半年：

1. **2024 年 8 月 20 日**：AWS 正式为 Amazon S3（含通用桶与 S3 Express One Zone 目录桶）上线基于 `If-None-Match: *` HTTP 请求头的条件写能力 [[3]](https://aws.amazon.com/about-aws/whats-new/2024/08/amazon-s3-conditional-writes/)。当客户端向 `PUT` 或 `CompleteMultipartUpload` 请求附带 `If-None-Match: *` 时，S3 服务端会在内部线性一致地检查目标 Key 是否已存在——若不存在则原子写入并返回 `200 OK`；若已存在则拒绝写入并返回 `412 Precondition Failed`（若多个写者在同一毫秒并发竞争同一个尚不存在的 Key，胜出者得 `200 OK`，落败者收到 `412 Precondition Failed` 或 `409 Conflict`）[[10]](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-requests.html)。
2. **2024 年 11 月 25 日**：AWS 乘胜追击，为 S3 补齐了基于对象 ETag 的 `If-Match` 条件写 [[4]](https://aws.amazon.com/about-aws/whats-new/2024/11/amazon-s3-functionality-conditional-writes/) [[10]](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-requests.html)。调用方在更新某个可变指针对象（如 `CURRENT`）时带上此前读到的 `ETag`，S3 仅在远端当前 ETag 与之完全一致时原子覆盖，否则直接返回 `412 Precondition Failed`。至此，S3 完整具备了「Create-If-Absent（一次性单调槽位抢占）」与「Compare-And-Swap（原地版本演进）」两套标准 CAS 原语。

顺带一提，AWS 在 2023 年底推出的 Amazon S3 Express One Zone（目录桶）[[11]](https://docs.aws.amazon.com/AmazonS3/latest/userguide/directory-buckets-overview.html) 也同步支持上述条件写原语。它通过把数据约束在单个可用区内换取个位数毫秒级的 `PUT`/`GET` 延迟和约降半的请求单价，为混合热层架构多提供了一把顺手的刀——但切记，它以牺牲跨 AZ 耐久为代价，单 AZ 级别的灾难故障它扛不住，绝不能与标准三区 S3 混为一谈。

### 原语一：用 `If-None-Match` 构造无锁 Leader 租约与 Epoch Fencing

有了线性一致的条件写，对象存储立刻可以取代 [DIST-14](./14-locks-leases-fencing.md) 中讨论的 ZooKeeper / etcd 锁服务，而且还顺手解决了分布式锁最臭名昭著的「GC 停顿脑裂」难题。

回顾 Martin Kleppmann 在分布式锁讨论中反复强调的铁律 [[12]](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)：任何仅靠客户端本地超时判断的租约都是不安全的。假设旧写者 Writer-A 在时刻 $`t_1`$ 拿到了主写权，随后在 $`t_2`$ 遭遇一次长达 30 秒的 JVM Stop-The-World GC 停顿或宿主机网络抖动；新写者 Writer-B 在超时后接管了写入；等到 $`t_3`$ 时 Writer-A 苏醒过来，它以为自己依然是合法主节点，把一条积压在发送缓冲区里的旧请求扔向存储层。要彻底挡住这记回马枪，必须把单调递增的 Fencing Token 校验焊死在存储层自身。

在对象存储原生共识中，S3 自己就是存储层，而「严格单调递增的编号 Manifest 对象链 + `If-None-Match: *`」天生就是最硬核的存储侧 Fencing 栅栏。

![用 S3 条件写取代外部锁：If-None-Match 抢占 Manifest 与 Epoch Fencing 时序](assets/20-zero-disk-object-store-consensus/fig-03.svg)

整套无锁接管与 Fencing 协议可以浓缩成极其简洁的五步流程（以 SlateDB 风格的编号 Manifest 为例 [[13]](https://github.com/slatedb/slatedb)）：

```text
// Manifest 对象命名约定：manifest/{20位零填充单调递增ID}.manifest
// 每个 Manifest 内部记录：{ manifest_id, writer_epoch, compactor_epoch, wal_segments[], sst_levels[] }

1. Discovering（新写者启动或检测旧主失联）：
   - 对 prefix="manifest/" 执行强一致 LIST，找到最大编号对象 M_k（如 manifest/00000000000000000007.manifest）
   - GET M_k，读取其中 current_epoch = E（例如 E = 7）及全部已提交分段列表

2. Fencing（声明新纪元，一刀斩断旧主）：
   - 构造新对象 M_{k+1}（编号 0008），保留原有分段列表，但将 writer_epoch 严格递增为 E + 1 = 8
   - 执行原子条件写：PUT manifest/0008.manifest  Header: [If-None-Match: *]
   - 若返回 200 OK：新写者正式拿到 Epoch=8 的独占写权，进入 ActiveWriter 状态
   - 若返回 412 / 409：说明另一位竞争者抢先占领了 0008 槽位，退避后跳回步骤 1 重新扫描

3. ActiveWriter（稳态攒包刷写）：
   - 接收业务写入，在内存中按时间窗口（如 100–250 ms）或容量阈值攒成不可变大段 wal/{uuid}.sst
   - 无锁执行 PUT wal/{uuid}.sst（无条件写，因为每个 UUID 全局唯一、绝不冲突）
   - 仅当数据段返回 200 OK 后，递增本地 next_manifest_id = 0009，构造包含新段引用的 M_0009
   - 执行原子条件写：PUT manifest/0009.manifest  Header: [If-None-Match: *]

4. Storage-Side Fencing 拦截旧主苏醒：
   - 假如持 Epoch=7 的旧主 Writer-A 此时从 STW GC 醒来，它脑中记录的下一个槽位仍是 0008
   - 哪怕它已经把一批旧脏数据写成孤儿段 wal/orphan-A.sst，当它试图执行 PUT manifest/0008.manifest
     附带 If-None-Match: * 时，S3 线性一致地发现 0008 早已存在，当场返回 412 Precondition Failed
   - Writer-A 收到 412 立即转入 Fenced 状态，停止接受一切写入并驱逐内存脏页

5. Stateless Read（读者无锁快照）：
   - 任意只读节点或消费者只需 LIST/GET 最新编号的 Manifest，再按其中的不可变对象列表直接并发 Range GET
   - 借助 S3 强读写一致，读者绝不可能看到一半提交的数据，也绝不可能读到未被任何 Manifest 引用的孤儿段
```

对比 [DIST-08](./08-flexible-quorum-shared-log.md) 中 Apache BookKeeper 的 Ledger Fencing 协议，你会发现两者的数学骨架如出一辙：BookKeeper 是在多数派 Bookie 存储节点上异步打下 `Fenced` 标记来拦截旧主，而对象存储原生共识则直接把「封口动作」合并成了对 `manifest/{k+1}` 的一次单跳 `If-None-Match: *` 占位。区别在于，后者不需要你维护一台 Bookie、一台 ZooKeeper 或一行复杂的法定人数截断恢复代码。

![基于对象存储 CAS 的单写者租约与 Epoch Fencing 状态机](assets/20-zero-disk-object-store-consensus/fig-05.svg)

值得注意的是，上述协议存在两种等价的对象键组织模式：

- **编号不可变链模式（`If-None-Match: *`）**：每次提交写入一个全新递增键名（如 `manifest/0008`、`manifest/0009`，类似 Delta Lake 的 `_delta_log/00000000000000000008.json` [[14]](https://github.com/delta-io/delta/blob/master/PROTOCOL.md)）。优点是天然保留完整的历史版本时间旅行（Time Travel）轨迹，读节点可以按版本号无冲突回放增量变更；缺点是新节点冷启动需要通过 `LIST`（配合 `StartAfter` 游标或定期 Checkpoint 文件）定位链尾。
- **单指针原地 CAS 模式（`If-Match: <ETag>`）**：维护一个固定键名（例如 `CURRENT.json`），新写者读出内容与 `ETag_old` 后，携带 `If-Match: ETag_old` 原地覆盖写回。优点是读节点只需单次 `GET CURRENT.json` 即可在 1 次 RTT 内拿到最新快照指针，完全免去 `LIST` 开销；缺点是历史快照需要显式保留前驱指针并防覆盖，且在 2024 年 11 月前 AWS S3 尚未支持此原语 [[4]](https://aws.amazon.com/about-aws/whats-new/2024/11/amazon-s3-functionality-conditional-writes/)。

在工业实践中，很多系统会把两种模式结合起来：用固定指针 `CURRENT` 或轻量 Checkpoint 加速冷启动定位，同时保持底层 Manifest 文件编号不可变以支持增量追踪与崩溃审计。

### 原语二：不可变分段与「对象即共识日志」模型

如果把所有写入都塞进 Manifest 的 `If-None-Match` 里，不仅文件体积失控，吞吐也会被彻底锁死。真正让对象存储撑起数百 MB/s 甚至数 GB/s 写入吞吐的设计哲学，叫作「数据面无锁不可变 + 控制面极瘦 CAS」。

![对象存储上的共享日志形态：不可变编号 Manifest 链 vs 攒包复用与混合热通道](assets/20-zero-disk-object-store-consensus/fig-04.svg)

观察上图面板 (a)，对象存储里的共享日志天然分裂成两层：

- **下层是不可变数据段池（Data Segments）**：写者把攒满的 WAL 批次、LSM-Tree 的 SSTable 或分析表的 Parquet 数据文件，赋予全局唯一名称（UUID 或 `(epoch, seq)`）后无锁并行 `PUT` 进对象存储。因为对象键绝不复用、内容永不原地修改，上传过程彻底免除了任何协调开销，直接吃满对象存储的水平带宽上限（AWS S3 单个前缀即可承受每秒 `3,500 PUT` 与 `5,500 GET`，配合哈希打散多前缀更可轻松扩展到数十 GB/s）。
- **上层是线性定序链（Manifest / Offset Metadata）**：只有体积通常在几 KB 到几十 KB 的元数据索引文件才走条件写定序。数据段写完但 Manifest 尚未提交前，哪怕写者机器瞬间断电，留在桶里的半截或孤儿段也不会破坏任何一致性不变式——它们只是失去根引用的不可达垃圾对象，交由后台异步 GC 进程在超过安全保留窗口（Grace Period）后定期扫描清理即可。

这个结构优雅地解决了一个经典难题：在传统本地盘数据库里，写完数据页再写 WAL 还是先写 WAL 再刷脏页，一旦中途掉电就得靠复杂的 ARIES Redo/Undo 或 Raft 日志截断协议把半残状态擦干净；而在对象存储不可变日志模型里，写入的原子性被彻底化简成「要么新 Manifest 成功占位，所有新段瞬间原子可见；要么占位失败，所有新段瞬间原子不可见」。

### 原语三：攒包延迟—成本曲线与 412 争抢放大规律

既然对象存储条件写如此优雅，为什么不每来一条业务记录就顺手 `PUT` 一次 S3 呢？算两笔最朴素的物理与账单数学，答案立刻清晰。

第一笔是「API 请求费与攒包窗口的倒数关系」。AWS S3 Standard 对每次 `PUT` 请求按固定次数收费（约 `0.005 美元 / 1,000 次`，即每百万次 PUT 收 5 美元），与单次 PUT 的字节数无关 [[7]](https://aws.amazon.com/s3/pricing/)。设系统总写入速率为 $`R`$（MB/s），单写者每隔 $`\Delta t`$ 秒攒一次包并触发一次 S3 PUT，则单批载荷大小为 $`B = R \cdot \Delta t`$，每月总 PUT 次数与月度 PUT 费用为：

$$N_{\text{PUT}} = \frac{T_{\text{month}}}{\Delta t}, \qquad C_{\text{PUT}} = \frac{N_{\text{PUT}}}{1000} \times P_{\text{PUT}}$$

假设某业务每秒写入 10,000 条 10 KB 的消息（总吞吐恰为 100 MB/s）【示意】：

- 如果天真地每条消息单发一次 S3 PUT，每月会产生约 259.2 亿 次 PUT，光 API 调用费就会飙到 `129,600 美元/月`——比经典 3-AZ 复制架构还要贵出四倍。
- 如果引入时间窗口攒包：当 $`\Delta t = 10\;\text{ms}`$ 时，每秒 100 次 PUT，月费骤降至 1,296 美元；当 $`\Delta t = 250\;\text{ms}`$ 时，每秒仅需 4 次 PUT，每批 25 MB，月度 PUT 费用直接塌缩到 51.84 美元，几乎可以忽略不计。

但省下来的钱不是白捡的——你用提交延迟买了单。一条恰好在攒包窗口刚开启时抵达的消息，必须先在内存里干等 $`\Delta t`$ 毫秒凑齐批次，再经历一次 S3 `PUT` 的网络往返与底层三区落盘时间（在标准 S3 上基础 P99 延迟通常在 35–80 ms 量级，且随载荷体积线性增长）。因此端到端提交 P99 延迟呈现出清晰的线性下界：

$$L_{\text{p99}}(\Delta t) \approx \Delta t + L_{\text{S3-base}} + \frac{R \cdot \Delta t}{B_{\text{upload}}}$$

这就是无盘对象存储架构最核心的帕累托前沿（Pareto Frontier）：缩短 $`\Delta t`$ 可以把延迟压低到接近 S3 物理下限（约 40–50 ms），代价是 PUT 账单按 $`1/\Delta t`$ 飙升；拉长 $`\Delta t`$ 可以把 PUT 账单压到趋近于零，代价是端到端延迟线性跨进数百毫秒区间。

第二笔是「多写者并发争抢同一 CAS 槽位时的 412 冲突放大」。设想有 $`K`$ 个彼此独立、互不协调的无状态写者同时盯着 `manifest/{next}` 发起 `PUT If-None-Match: *`。在每一轮提交窗口里，假设每个写者以概率 $`p`$ 处于活跃提交态，则当至少有 1 个写者出手时，条件期望总尝试次数为 $`K p / (1 - (1-p)^K)`$，而这一轮里无论有多少个写者同时出拳，S3 严格保证只有 1 个赢家拿到 `200 OK`，其余全部撞上 `412 Precondition Failed`（或 `409 Conflict`）。

这意味着随着并发写者数量 $`K`$ 线性增加，无效冲突率按如下曲线急剧冲向 100%：

$$\text{WasteRate}(K) \approx 1 - \frac{1}{K \cdot p}$$

落败的 $`K-1`$ 个写者被迫重新读取刚刚胜出的新 Manifest、在本地重新合并变更（Rebase）、再发起下一轮 `If-None-Match` 冲锋——如果此时源源不断有新写者加入，系统立刻陷入经典乐观并发控制（OCC）活锁与重试风暴，尾延迟呈指数级炸裂，甚至超出 S3 单前缀每秒 `3,500 PUT` 的限流天花板。

这两条铁律共同决定了所有严肃的工业无盘系统都必须做到两件事：第一，写路径绝不放任客户端散兵游勇式地裸抢对象条件写，而是收敛为「单写者 Epoch Fencing」或「中心化元数据批量定序」；第二，在内存中把多分区、多租户的小写入激进地多路复用攒成大块对象后再刷入 S3。

---

## 工业落地与企业源码级魔改差异

理论边界画清楚之后，回头看 2023–2026 年在生产环境里杀出重围的五套代表性系统——WarpStream、AutoMQ、SlateDB、Turbopuffer 与 Apache Iceberg / Delta Lake——你会发现它们表面上赛道各异（消息队列、嵌入式 KV、向量检索、数据湖表格式），骨子里却全是在围绕同一个「延迟—跨 AZ 成本—外部锁依赖」三角做精准的架构切割。

![五大对象存储原生共识工业系统横向解剖](assets/20-zero-disk-object-store-consensus/fig-06.svg)

### 1. WarpStream：彻底撕掉本地盘与 ZooKeeper 的 BYOC 无盘 Kafka

WarpStream 是这一波无盘架构浪潮里走得最激进、也最具启发性的标志性实现 [[15]](https://docs.warpstream.com/warpstream/overview/architecture) [[16]](https://www.warpstream.com/blog/kafka-is-dead-long-live-kafka)。它在立项第一天就提出了一个极其锋利的判断：Apache Kafka 最昂贵也最脆弱的部分，正是「有状态 Broker + 本地盘 + 副本间同步复制 + ZooKeeper/KRaft 元数据运维」这一整套存算一体遗产。

在 WarpStream 的 BYOC（Bring Your Own Cloud）架构里，整个数据面只剩下完全无状态的 Agent 进程（部署在客户自己的 VPC 内）和客户自己的对象存储桶（S3 / GCS / Azure Blob），彻底移除了本地磁盘、EBS 卷以及任何 Broker 之间的跨 AZ 复制网络：

- **写路径多路复用攒包**：当来自各个 AZ 的 Kafka Producer 把消息发往任意就近同 AZ 的 WarpStream Agent 时（首先消灭了入口 2/3 跨 AZ 流量），Agent 在内存里按约 250 ms 窗口把属于不同 Topic、不同 Partition 的海量小批次全部拼装进单个大的不可变对象文件（例如 10–30 MB），通过同区域私网一次 `PUT` 直写 S3，把 API 调用费压到极低水平。
- **独立控制面批量定序**：数据文件在 S3 落盘返回 `200 OK` 后，Agent 并不直接去跟其他 Agent 抢 `If-None-Match`，而是把极轻量的元数据摘要（文件名、各分区在文件内的字节偏移与记录条数）上报给 WarpStream 托管的元数据控制面。控制面以全局线性化事务为这些文件分配连续的 Kafka Offset 并登记索引，随后 Agent 才向 Producer 返回 `Ack`。
- **读路径与后台 Compaction**：Consumer 同样连接本 AZ 内的任意无状态 Agent，Agent 向控制面查询目标 Offset 对应的对象文件名与字节区间，直接对 S3 发起并发 Range GET（热门尾读优先命中内存缓存，进一步压低读延迟与 GET 费用）。由于写入时为了压低 PUT 费把多个分区混装在同一个文件里，读放大可能偏高，WarpStream 在后台运行无状态 Compactor Agent，异步按分区重排合并成连续大文件并清理旧片段。

WarpStream 的工程取舍极其透明：它坦然接受端到端 P99 延迟落在 250–500 ms（若底层换用 S3 Express One Zone 可进一步压低，但会失去标准 S3 的三 AZ 耐久与低价），换来了跨 AZ 流量账单彻底归零、零磁盘运维以及几秒级弹性扩缩容——机器挂了直接拉起新容器，连一个字节的历史数据都不用搬。

### 2. AutoMQ：保留 Kafka 协议与毫秒级热通道的 S3Stream 混合路径

面对 WarpStream 动辄几百毫秒的延迟，许多核心在线业务的第一反应是摇头：「省钱固然诱人，可我们的风控和实时推荐链路要求 Kafka P99 稳在 15 ms 以内，300 ms 直接触发上游超时」。AutoMQ 正是瞄准这条「既要大幅砍掉跨 AZ 账单与 Rebalance 痛点，又不能丢掉个位数到十余毫秒级写入延迟」的中间裂缝切入的 [[17]](https://github.com/AutoMQ/automq) [[18]](https://docs.automq.com/automq/architecture/overview)。

AutoMQ 在开源 Apache Kafka 的基础上保留了完整的 Kafka 协议层与 KRaft 控制面，但对底层存储引擎做了外科手术级替换，抽离出名为 `S3Stream` 的共享流存储库：

- **默认 EBS WAL 混合热通道**：为了躲开 S3 Standard 单次 PUT 35–80 ms 的物理延迟，AutoMQ 的标准低延迟模式为每台无状态 Broker 挂载一块体积极小（仅用于承接热缓冲、不存历史全量）的云盘 EBS 卷作为极速写前日志（WAL）。由于 AWS EBS 本身已经在底层可用区内完成多副本容错与高耐久保护，AutoMQ 不再在 Broker 之间做应用层的三副本跨 AZ 同步复制——数据落盘本机 EBS 后即可在数毫秒到十余毫秒内向 Producer 返回提交确认，同时常驻内存缓存供尾读直接命中。
- **异步批量压实入 S3**：当内存中积攒的数据达到足够大的块尺寸或超时阈值后，S3Stream 在后台将其合并排序为按流组织的不可变对象批量上传 S3，并将新对象元数据提交给 KRaft 控制器，随后即可回收 EBS WAL 里的对应环形槽位。
- **无数据搬迁的秒级故障接管**：如果某台 Broker 突然宕机，它挂载的那块 EBS WAL 里可能还存着几秒钟尚未上传 S3 的热数据。此时控制器只需调度另一台存活 Broker，借助云厂商 API 快速卸载并重新挂载这块网络块存储卷（或使用多挂载能力），读出最后几秒的未上传尾段刷进 S3，整个故障恢复与分区再均衡在秒级完成，彻底甩掉了传统 Kafka 动辄小时级的历史数据拷贝风暴。
- **双档可选的灵活边界**：对于对延迟不敏感、追求极致零盘成本的日志与分析流场景，AutoMQ 同样提供了纯对象存储直写模式（绕过 EBS WAL 直写 S3，行为与 WarpStream 类似），把延迟与成本的决策权交回给架构师。

### 3. SlateDB：把整棵 LSM-Tree 塞进 S3 的嵌入式无盘存储引擎

如果说 WarpStream 和 AutoMQ 瞄准的是消息流队列，那么开源项目 SlateDB 则直接向「嵌入式存储引擎 + 多副本 Raft」的传统范式发起了正面挑战 [[13]](https://github.com/slatedb/slatedb)。

在云原生时代，大量无状态微服务、流计算引擎（如 Flink / RisingWave 风格的状态后端）或小型控制面，仅仅需要一个持久化 KV 存储。过去要么挂本地 RocksDB——机器一挂状态全丢，扩缩容得手工搬 SSTable；要么花大力气去部署和维护一套独立的 TiKV、etcd 或 Cassandra 集群，为了存几十 GB 状态养三台高配机器加一套复杂值班体系。

SlateDB 给出了第三种答案：一个以库（Library）形态直接嵌入应用进程的云原生 LSM-Tree，把传统引擎里所有需要持久化的组件——WAL、MemTable 刷盘生成的 L0 SSTable、后台 Compaction 产出的 Sorted Run 以及记录全局视图的 Manifest——百分之百放在对象存储上：

- **纯对象存储 CAS 驱动的单写者 Fencing**：SlateDB 不依赖任何外部协调器（无 ZooKeeper、无 etcd、无 DynamoDB）。它直接调用对象存储的条件写原语（AWS S3 的 `If-None-Match: *` / `If-Match`、GCS 的 `ifGenerationMatch` 或 Azure 条件头），通过单调递增编号的 Manifest 对象链维护 `writer_epoch`。新实例接管数据库时，先向下一个编号 Manifest 发起条件写将 `writer_epoch` 加 1，一旦返回 `200 OK`，旧写者此后任何试图推进 Manifest 或写入新 WAL 编号段的尝试都会被对象存储直接弹回 `412 Precondition Failed`。
- **读写分离与独立无状态 Compactor**：SlateDB 把最耗 CPU 和带宽的 LSM-Tree Compaction 从写进程里剥离出来，交给独立的无状态 Compactor 节点运行。Compactor 持有独立的 `compactor_epoch`，在后台从对象存储拉取旧 SSTable 归并生成新的不可变 Sorted Run 后，同样通过 Manifest 条件写 CAS 把归并结果原子合并回最新 Manifest 视图——即使与前台写者偶发撞上 412，也只需读取最新 Manifest 重新合并元数据指针重试，完全不浪费耗时的归并计算成果。
- **用本地 NVMe 与内存缓存补齐读延迟**：对象存储 `GET` 延迟在几十毫秒量级，不适合高频随机点查。SlateDB 在客户端内建了多级缓存（内存块缓存 + 可选本地临时 NVMe SSD 磁盘缓存），由于所有 SSTable 都是不可变对象，缓存一致性天然零痛点——任何本地缓存丢了直接从 S3 拉回来就行，彻底摆脱本地盘持久性焦虑。

### 4. Turbopuffer：基于对象存储冷热分层的向量与全文检索引擎

AI 与 RAG 应用爆发后，向量数据库撞上了一道极其残酷的经济学墙：一个多租户 SaaS 平台往往拥有数百万个独立命名空间（每个客户、每个知识库一个独立索引），其中 95% 以上处于长期低频访问的冷态。如果把全部向量索引常驻内存（HNSW 图索引的内存开销往往是原始向量的数倍）或三副本本地 NVMe SSD，账单会直接击穿商业模型。

Turbopuffer 从第一性原理出发，将向量近似最近邻（ANN）索引、BM25 全文倒排索引与写前日志全部以对象存储作为唯一权威持久化基础设施 [[19]](https://turbopuffer.com/docs/architecture)：

- **按命名空间攒包与原子快照发布**：写请求按租户命名空间路由到负责该空间的无状态写节点，攒包落盘为对象存储上的不可变 WAL 与分簇索引段，再通过对象存储强读写一致与条件写原语原子推进命名空间元数据快照。由于对象存储接管了全部持久化与多副本耐久，新增一百万个冷租户命名空间的空闲持有成本几乎只有 S3 每 GB `0.023 美元/月` 的纯对象存费，零额外内存与计算常驻税。
- **激进的冷热分层读路径**：当一个冷命名空间突然收到检索请求时，无状态查询节点直接从对象存储并行按需拉取所需的质心索引与倒排块（首包冷查询延迟约在百毫秒到数百毫秒量级）；与此同时，该命名空间的热索引块会被缓存在查询节点的本地临时 NVMe SSD 上，后续连续查询的 P50/P99 延迟立刻收敛到十余毫秒。如果机器缩容或故障，缓存随风而去，下一台接管机器按需从 S3 预热即可，彻底实现了存算物理脱钩。

### 5. Apache Iceberg 与 Delta Lake：表格式元数据如何甩掉外部锁服务

在数据湖仓领域，Apache Iceberg 与 Delta Lake 早在 2018–2020 年就实践了「不可变 Parquet 数据文件 + 不可变元数据链」的乐观并发控制（OCC）模型 [[20]](https://iceberg.apache.org/spec/) [[14]](https://github.com/delta-io/delta/blob/master/PROTOCOL.md)。但过去很长一段时间里，这两大生态在 AWS S3 上一直拖着一条沉重的历史尾巴——外部锁与 Catalog 服务。

以 Delta Lake 为例，其协议规定每次事务提交必须生成一个严格连续递增编号的日志 JSON 文件（例如 `_delta_log/00000000000000000042.json`），且绝不允许两个并发 Spark / Flink 作业覆盖同一个编号 [[14]](https://github.com/delta-io/delta/blob/master/PROTOCOL.md)。在 GCS 和 Azure Blob 上，Delta 早已利用 `ifGenerationMatch=0` 与条件头直接向对象存储原子提交，零外部依赖；唯独在 AWS S3 上，由于 2024 年 8 月前缺乏 `If-None-Match: *`，Delta 不得不引入 `S3DynamoDBLogStore`，强迫用户为每张表的每次提交多维护一张 DynamoDB 协调表并承担跨服务故障修复复杂度。Apache Iceberg 同样因为 S3 无法原子切换表元数据指针文件，必须强绑定 Hive Metastore、AWS Glue、Project Nessie 或外置关系型数据库 Catalog 来兜住 Compare-And-Swap [[20]](https://iceberg.apache.org/spec/)。

2024 年 AWS S3 补齐 `If-None-Match` 与 `If-Match` 后，整个湖仓提交栈迎来了大幅瘦身：Delta Lake 得以启用原生无锁 S3 提交（`put-if-absent`），直接由 S3 在 `_delta_log/{version}.json` 上裁决并发胜负；轻量化 Iceberg Catalog 与无服务分析引擎（如 DuckDB 等单机/无状态查询引擎）也开始探索直接借助对象存储条件写实现零运维表提交。不过，对象存储原生 CAS 只消除了「外部锁服务」这一组件，并未改变乐观并发控制本身的争抢规律——如果 20 个流作业每秒同时往同一张热表提交小批次，依然会撞上高比例 412 冲突与重试循环，此时依然需要合并提交器（Commit Coordinator）或按分区拆分写入。

### 五大工业架构核心差异对照

| 系统 / 定位 | 共识与定序机制 | 对象存储原语依赖 | 延迟与成本甜点 | 核心工程代价与适用边界 |
| :--- | :--- | :--- | :--- | :--- |
| **WarpStream** [[15]](https://docs.warpstream.com/warpstream/overview/architecture) [[16]](https://www.warpstream.com/blog/kafka-is-dead-long-live-kafka) | 无状态 Agent 攒包直写 S3；独立元数据控制面批量分配全局 Offset，移除 ZK/KRaft 与副本复制 | 强读写一致 + 不可变大段多路复用（可选 S3 Express 降延迟） | 端到端 P99 约 250–500 ms；跨 AZ 账单清零，总成本可低一个数量级 | 不适合 < 20 ms 硬实时流；强依赖托管控制面可用性与后台 Compaction 控读放大 |
| **AutoMQ**（S3Stream）[[17]](https://github.com/AutoMQ/automq) [[18]](https://docs.automq.com/automq/architecture/overview) | 保留 KRaft 控制器；数据面默认走单 AZ EBS WAL 热写，异步合大块上传 S3（亦支持纯 S3 模式） | S3 不可变对象存冷段与共享池；EBS 挂载切换接管尾段，无历史搬迁 | EBS 混合路径 P99 可压至个位数到十余毫秒；砍掉 2 份副本盘与跨 AZ 复制费 | 引入云盘挂载切换控制面路径；纯 S3 与 EBS 混合模式需按业务 SLA 明确分层 |
| **SlateDB** [[13]](https://github.com/slatedb/slatedb) | 嵌入式无盘 LSM-Tree；单写者 Epoch Fencing + 独立无状态 Compactor，彻底甩掉多副本 Raft | 重度依赖 `If-None-Match: *` / `If-Match`（及 GCS `ifGenerationMatch`）做 Manifest CAS | 批量刷盘数十至数百毫秒；零多副本存储集群运维，本地 NVMe 缓存加速热点读 | 单写者受限于 S3 PUT 频次；多写者裸抢同库会触发严重 412 放大 |
| **Turbopuffer** [[19]](https://turbopuffer.com/docs/architecture) | 按命名空间单写者攒包构建不可变向量/倒排段并原子发布快照，无副本间同步 | 对象存储强读写一致 + 条件写更新索引指针；海量冷命名空间零计算常驻 | 冷查询首包百毫秒级，热命名空间驻留本地 NVMe 缓存压至十余毫秒 | 长尾冷启动尾延迟显著高于全内存向量库；专为高冷热比多租户检索而生 |
| **Iceberg / Delta Lake** [[20]](https://iceberg.apache.org/spec/) [[14]](https://github.com/delta-io/delta/blob/master/PROTOCOL.md) | 乐观并发控制（OCC）：计算引擎并发写 Parquet，最终原子提交递增元数据版本 | S3 `If-None-Match: *` / `If-Match` 使 Delta 原生摆脱 DynamoDB 锁，精简湖仓提交层 | 提交耗时百毫秒至秒级，面向 TB/PB 级批流分析；零外部锁集群成本 | 多引擎高频并发提交同表仍会撞 412 引发 OCC 重试，需批合并或分区隔离 |

---

## 可复现仿真实验：算清 22 倍账单落差与 412 冲突雪崩

为了不让架构拍板停留在定性口号上，本书配套仿真套件 `tools/sim.py` 内置了确定性仿真子命令 `zero_disk`。你可以在仓库根目录直接运行下面这条命令复现全部测算：

```bash
python3 tools/sim.py zero_disk
```

该脚本固定随机种子，在 100 MB/s 持续写入、7 天数据留存的典型生产流规模下，完整计算了三组核心量化指标：经典 3-AZ 复制架构的跨区流量与三副本 EBS 月度账单、无盘 S3 在 `10 / 50 / 100 / 250 / 500 ms` 五档攒包间隔下的 PUT 费用与 P99 提交延迟折中曲线，以及 `1 / 2 / 4 / 8` 并发写者同时争抢下一个日志纪元（`If-None-Match: *`）时的 412 冲突浪费率。以下是脚本的真实运行输出：

```json
{
  "monthly_ingest_tb": 247.2,
  "classic_3az_cross_az_usd": 16875.0,
  "classic_3az_ebs_7d_usd": 14175.0,
  "classic_3az_total_usd": 31050.0,
  "s3_storage_7d_usd": 1358.44,
  "zero_disk_flush_tradeoffs": [
    {"flush_interval_ms": 10, "batch_size_mb": 1.0, "monthly_s3_put_usd": 1296.0, "monthly_total_s3_usd": 2654.44, "estimated_p99_commit_ms": 46.4},
    {"flush_interval_ms": 50, "batch_size_mb": 5.0, "monthly_s3_put_usd": 259.2, "monthly_total_s3_usd": 1617.64, "estimated_p99_commit_ms": 92.0},
    {"flush_interval_ms": 100, "batch_size_mb": 10.0, "monthly_s3_put_usd": 129.6, "monthly_total_s3_usd": 1488.04, "estimated_p99_commit_ms": 149.0},
    {"flush_interval_ms": 250, "batch_size_mb": 25.0, "monthly_s3_put_usd": 51.84, "monthly_total_s3_usd": 1410.28, "estimated_p99_commit_ms": 320.0},
    {"flush_interval_ms": 500, "batch_size_mb": 50.0, "monthly_s3_put_usd": 25.92, "monthly_total_s3_usd": 1384.36, "estimated_p99_commit_ms": 605.0}
  ],
  "cas_if_none_match_contention": [
    {"concurrent_writers": 1, "avg_put_attempts_per_commit": 1.0, "wasted_412_rate_pct": 0.0},
    {"concurrent_writers": 2, "avg_put_attempts_per_commit": 1.76, "wasted_412_rate_pct": 43.3},
    {"concurrent_writers": 4, "avg_put_attempts_per_commit": 3.46, "wasted_412_rate_pct": 71.1},
    {"concurrent_writers": 8, "avg_put_attempts_per_commit": 6.85, "wasted_412_rate_pct": 85.4}
  ]
}
```

把这组冰冷的数字拆成三个维度细读，能直接读出无盘架构设计的全部密码。

### 发现一：22 倍账单落差的真实结构

在 `247.2 TB/月` 的持续数据流入下，经典 3-AZ 架构的月度底层账单高达 31,050.0 美元（其中跨 AZ 流量 16,875.0 美元，7 天三副本 EBS 14,175.0 美元）；而切到无盘 S3 并采用 250 ms 攒包后，7 天单份逻辑数据在 S3 Standard 上的存储费仅为 1,358.44 美元，月度 PUT 请求费仅为 51.84 美元，总计 `1,410.28 美元/月`。两者之间拉开了整整 22.0 倍 的成本断崖：

$$\frac{31{,}050.0}{1{,}410.28} \approx 22.02\times$$

拆解这 22 倍落差的来源非常清醒：约 54.3% 的节省来自彻底消灭了跨 AZ 双边流量费，另外 45.7% 来自将三份静态预留的 EBS 块存储替换为一份按实际用量计费的对象存储（并由云厂商底层统一承接跨 AZ 耐久）。需要强调的是，这组数字尚未计入经典架构为应对 Rebalance 和突发峰值而多开的计算节点冗余，以及多消费组扇出带来的额外跨 AZ 读流量；同时也没有计入无盘架构在下游高频随机小读时的 S3 `GET` 请求费与本地读缓存机器费用——工程评估时必须结合读写比做全链路对账。

### 发现二：攒包间隔的收益拐点落在 100–250 ms

将 `zero_disk_flush_tradeoffs` 摊成对照表，攒包窗口的边际收益递减一目了然：

| 攒包间隔（ms） | 单批对象大小（MB） | 月度 S3 PUT 费（美元） | 月度 S3 总计（美元） | 估算 P99 提交延迟（ms） | PUT 费占总账单比例 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 10 | 1.0 | 1,296.00 | 2,654.44 | 46.4 | 48.8% |
| 50 | 5.0 | 259.20 | 1,617.64 | 92.0 | 16.0% |
| 100 | 10.0 | 129.60 | 1,488.04 | 149.0 | 8.7% |
| 250 | 25.0 | 51.84 | 1,410.28 | 320.0 | 3.7% |
| 500 | 50.0 | 25.92 | 1,384.36 | 605.0 | 1.9% |

盯着最后两列看，拐点呼之欲出：

- 在 10 ms 激进刷盘档位，PUT 费高达 1,296 美元，几乎与 7 天全量 S3 存储费（1,358.44 美元）平起平坐；如果业务有几十个独立小分区各自独立按 10 ms 刷盘而不做多分区合并，PUT 账单还会瞬间乘以分区数，彻底反噬成本红利。
- 从 10 ms 放宽到 100 ms，P99 延迟增加了约 102 ms，却一口气砍掉了 90% 的 PUT 费用（从 1,296 美元 跌至 129.6 美元），月度总账单跌去近半。
- 再从 250 ms 拉长到 500 ms，P99 延迟直接翻倍暴涨到 605 ms，可每月仅仅多省下区区 25.92 美元（总账单降幅不足 1.9%）。

这就是为什么 WarpStream 等工业系统普遍把默认刷盘窗口定在 100–250 ms 区间，并拼命在 Agent 内存里做跨分区多路复用攒包：越过 250 ms 之后，继续牺牲延迟几乎换不来任何实质财务回报；而一旦低于 50 ms，不经合并的细粒度刷盘会迅速让 API 账单失控。

### 发现三：8 并发写者 85.4% 冲突率背后的工程铁律

再看第三组输出 `cas_if_none_match_contention`，这是仿真模拟 400 轮提交窗口（每轮每个写者以 85% 概率并发尝试用 `If-None-Match: *` 抢占下一个日志纪元）的真实统计：

| 并发写者数 | 单次成功提交平均 PUT 尝试次数 | 无效 412 冲突浪费率 | 工程后果评估 |
| :--- | :--- | :--- | :--- |
| 1 | 1.00 | 0.0% | 理想稳态：单写者独占纪元，零冲突、零浪费 |
| 2 | 1.76 | 43.3% | 接近一半尝试作废，尾延迟出现明显双峰抖动 |
| 4 | 3.46 | 71.1% | 逾七成条件写落败重做，开始挤压前缀速率配额 |
| 8 | 6.85 | 85.4% | 接近九成请求沦为无效碰撞，触发退避重试雪崩 |

注意这个仿真假设的还是「每轮每写者只出拳一次且不计入上一轮落败者的堆积重试」的温和下界；在真实高负载系统里，落败的 7 个写者重新读取新 Manifest 并在下一轮继续叠加新到请求，争抢度只会比 85.4% 更惨烈。即便云厂商对部分 `4xx` 失败响应免收或减免 API 调用费，落败请求消耗的 TLS 握手、完整对象载荷上传带宽、序列化 CPU 与指数退避等待时间却一毫秒都不会少，而且高频并发打向同一个 Manifest 前缀极易撞上 S3 单前缀 `3,500 PUT/s` 的限流红线。

因此，这组数字直接给出了无盘共识架构的一条硬纪律：对象存储的 `If-None-Match` 与 `If-Match` 只适合承担低频的「单写者纪元抢占（Fencing）」与「单写者/控制面批提交指针推进」，绝不能当作高并发无锁队列直接暴露给成百上千个并发客户端裸抢。

---

## 场景选型、隐藏陷阱与适用边界

面对 22 倍的账单差距，工程师很容易陷入「把所有有状态组件全改成无盘 S3」的狂热。然而分布式架构世界里从不存在免费午餐——无盘对象存储用 50–500 ms 的写提交物理延迟下限、攒包内存缓冲以及对云厂商对象服务控制面的强依赖，换取了极致的成本与弹性。在拍板之前，先顺着下面这棵选型决策树走完三道硬门槛。

![对象存储原生共识选型决策树：何时拥抱无盘 S3，何时必须踩刹车](assets/20-zero-disk-object-store-consensus/fig-07.svg)

### 四类绿灯场景：大胆拥抱无盘 S3

1. **高吞吐日志、可观测性数据流与分析摄入管道**：日志、Metrics、Traces 与点击流写入带宽大、跨 AZ 账单重，端到端容忍 `200 ms–2 s` 延迟且留存 7–30 天，迁往 WarpStream 或 AutoMQ 纯 S3 模式可直接砍掉 80%–90% 底层成本。
2. **高冷热比多租户检索与长尾 KV 状态存储**：面向百万级租户 AI 向量知识库或长尾特征归档，95% 以上命名空间长期沉睡；用对象存储做唯一耐久基础设施、配合本地临时 NVMe 缓存兜住热命名空间，彻底压垮内存与三副本 SSD 成本墙。
3. **批流一体湖仓表格式与轻量元数据目录**：Iceberg 与 Delta Lake 提交频率在秒级到分钟级，接入 S3 `If-None-Match: *` / `If-Match` 或 GCS `ifGenerationMatch` 替代 DynamoDB 锁服务，既省运维又消除跨服务一致性死角。
4. **中等写频、渴望零存储运维的嵌入式有状态服务**：对于几十 GB 到数 TB 的流计算状态快照或轻量控制面，嵌入 SlateDB 直连 S3 并配本地临时读缓存，免去长期运维三节点分布式 KV 集群的负担。

### 四类红灯禁区：必须对纯无盘 S3 坚决踩刹车

1. **微秒到亚毫秒级硬实时交易与撮合系统**：高频撮合、实时竞价、游戏帧同步与毫秒级选主的延迟上限在微秒至数毫秒，标准 S3 单次 PUT 物理下限就在 35–80 ms，直接出局。此类场景请看下一篇 DIST-21 的 RDMA 与 CXL 硬件共识。
2. **高频强交互小事务 OLTP 核心库**：电商扣库存、支付转账与订单状态机每笔仅数百字节且要求 P99 `< 5–10 ms`，既无法攒包又扛不住天价小对象 PUT 费，应坚守本地 NVMe Multi-Raft（TiKV / CockroachDB）或 [DIST-08](./08-flexible-quorum-shared-log.md) 中的云原生日志即数据库（Aurora / PolarDB）。
3. **多写者无协调并发直抢单热 Key 或单表元数据**：若无法通过分片路由与 Epoch Fencing 收敛为单写者，数十台节点裸抢同一 Manifest Key 会把 412 浪费率推过 85%，高峰期退化为活锁。
4. **对单一公有云对象存储 SLA 零容忍的核心金融账务**：对象存储 11 个 9 持久性不等同于零中断可用性；一旦遭遇罕见区域级控制面故障缺乏脱离对象存储的降级写路径，极端金融核心仍需保留自控跨机房 Raft/Paxos 基础设施。

### 生产落地的五个隐藏陷阱

哪怕业务稳稳落在绿灯区，实战中依然有五处细节足以把 22 倍的成本红利赔个精光，甚至酿成线上丢数事故：

1. **误走 NAT 网关的「二次过路费黑洞」**：同区域 EC2 访问 S3 免费的前提，是在 VPC 路由表里正确配置了免费的 S3 Gateway VPC Endpoint，让流量完全走云厂商内部骨干直连。如果运维疏忽导致私有子网里的无盘节点绕道 NAT Gateway 访问公网 S3 域名，NAT 网关会立刻按约 `0.045 美元/GB` 收取数据处理费——比原本 `0.02 美元/GB` 的跨 AZ 流量还要贵出两倍多。
2. **小对象碎石风暴与 LIST 扫桶卡顿**：如果为了压低延迟把攒包窗口调得过小，又缺乏及时的后台 Compaction 合并与生命周期清理，几周之内桶里就会堆满上亿个几十 KB 的碎对象。不仅 PUT 与 GET 请求账单悄悄翻十倍，而且编号 Manifest 链若未定期打 Checkpoint 快照，新节点冷启动执行 `LIST` 扫描海量前缀时可能耗时数分钟，直接拖垮故障恢复 RTO。
3. **键名设计触发 S3 单前缀限流**：AWS S3 对单个分区前缀默认提供 `3,500 PUT/COPY/POST/DELETE` 与 `5,500 GET/HEAD` 每秒速率上限。如果把高频写入的不可变数据段和低频 Manifest 混在同一个顺序日期前缀下，高吞吐集群极易撞上 `503 Slow Down` 限流。正确做法是将不可变数据段按哈希前缀（例如 4 位十六进制前缀）均匀打散分布，仅把低频推进的 Manifest 链保留在顺序前缀内。
4. **混淆 S3 Express One Zone 与标准 S3 的故障域**：不少团队听说 S3 Express 能把 PUT 延迟压到个位数毫秒，便顺手把主日志全切过去，却忽略了它属于「单可用区（One Zone）」目录桶 [[11]](https://docs.aws.amazon.com/AmazonS3/latest/userguide/directory-buckets-overview.html)。一旦所在 AZ 遭遇机房级断电或不可恢复火灾，未异步同步到标准三区 S3 的热数据将面临不可用甚至永久丢失风险。使用 Express One Zone 时必须明确将其定位为「可重建热缓存」或配合跨 AZ 异步落盘与业务 RPO 豁免协议。
5. **孤儿段 GC 安全窗口短于长尾读写超时**：对象存储本身不提供类似文件系统的引用计数，后台 GC 只能通过扫描最新 Manifest（及历史快照）反向标记未被引用的孤儿数据段。如果 GC 策略过于激进、删掉了创建时间不足数分钟的「暂未入链对象」，恰好遇到一个正在慢速上传或刚要执行 Manifest CAS 的合法写者，就会导致新提交的 Manifest 指向一个已被删掉的空洞对象，直接造成数据损坏。工程上务必给 GC 设置远大于最大写超时与长查询窗口的安全宽限期（Grace Period，通常数小时起步）。

### 与全书演进脉络的衔接

把本章放回整本《分布式算法演进录》的坐标系里看，它的位置极其清晰：[DIST-08](./08-flexible-quorum-shared-log.md) 讲的是「第一代存算分离」——把共享日志从计算节点剥离进专用闪存或块存储池（CORFU、BookKeeper、Aurora、PolarDB、Delos），打破了单机吞吐与计算扩容的物理上限；[DIST-14](./14-locks-leases-fencing.md) 讲清了分布式锁、租约失效与存储侧 Fencing Token 的安全底线；而本章展示的「对象存储原生共识」，则是云上经济学逼出的「第二代存算分离」——连专用日志存储池与独立共识集群也一并卸载，直接把拥有线性 CAS 能力的对象存储桶当作无限耐久的共享日志与 Fencing 寄存器。

如果你希望动手消化本章与前文的联系，不妨试着做两道小练习：第一，在 [DIST-08](./08-flexible-quorum-shared-log.md) 的 BookKeeper Ledger Fencing 协议与本章的 S3 `If-None-Match` Manifest Fencing 状态机之间逐条对照，找出两者在「封口时机」「孤儿日志清理」与「读一致性依赖」上的三处对应关系；第二，修改 `tools/sim.py` 中 `sim_zero_disk` 的写入带宽（例如改为 10 MB/s 或 1,000 MB/s）与留存天数（改为 30 天），观察当吞吐小一个数量级时，攒包间隔的成本拐点会如何向左或向右漂移。

在分布式算法的延迟—成本光谱上，本章代表了向「极致低成本与无限弹性」一端走到底的答案：我们主动交出数百毫秒延迟，换回了 22 倍账单缩水与零盘运维。下一篇 DIST-21，我们将掉转船头奔向光谱的另一极——看看当 RDMA 单边原语、可编程网卡与 CXL 内存池拆掉操作系统内核与 TCP 协议栈后，共识算法如何把提交延迟一路压进个位数微秒的深水区。

---

## 参考文献

[1] Amazon Web Services (2025). Amazon EC2 On-Demand Pricing and Data Transfer Rates [https://aws.amazon.com/ec2/pricing/on-demand/](https://aws.amazon.com/ec2/pricing/on-demand/)

[2] Maurice Herlihy (1991). Wait-Free Synchronization (ACM TOPLAS, Vol. 13, No. 1, pp. 124–149) [https://doi.org/10.1145/114005.102808](https://doi.org/10.1145/114005.102808)

[3] Amazon Web Services (2024). Amazon S3 adds new functionality for conditional writes [https://aws.amazon.com/about-aws/whats-new/2024/08/amazon-s3-conditional-writes/](https://aws.amazon.com/about-aws/whats-new/2024/08/amazon-s3-conditional-writes/)

[4] Amazon Web Services (2024). Amazon S3 now supports conditional writes with If-Match [https://aws.amazon.com/about-aws/whats-new/2024/11/amazon-s3-functionality-conditional-writes/](https://aws.amazon.com/about-aws/whats-new/2024/11/amazon-s3-functionality-conditional-writes/)

[5] Google Cloud Documentation (2024). Cloud Storage Request Preconditions (ifGenerationMatch) [https://cloud.google.com/storage/docs/request-preconditions](https://cloud.google.com/storage/docs/request-preconditions)

[6] Microsoft Azure Documentation (2024). Specifying conditional headers for Blob service operations [https://learn.microsoft.com/en-us/rest/api/storageservices/specifying-conditional-headers-for-blob-service-operations](https://learn.microsoft.com/en-us/rest/api/storageservices/specifying-conditional-headers-for-blob-service-operations)

[7] Amazon Web Services (2025). Amazon S3 Storage and Request Pricing [https://aws.amazon.com/s3/pricing/](https://aws.amazon.com/s3/pricing/)

[8] Amazon Web Services (2020). Amazon S3 now delivers strong read-after-write consistency automatically for all applications [https://aws.amazon.com/s3/consistency/](https://aws.amazon.com/s3/consistency/)

[9] Amazon Web Services Documentation (2024). Amazon S3 data consistency model [https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html#ConsistencyModel](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html#ConsistencyModel)

[10] Amazon Web Services Documentation (2024). Use conditional requests to prevent unintended overwrites in Amazon S3 [https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-requests.html](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-requests.html)

[11] Amazon Web Services Documentation (2024). Working with directory buckets (Amazon S3 Express One Zone) [https://docs.aws.amazon.com/AmazonS3/latest/userguide/directory-buckets-overview.html](https://docs.aws.amazon.com/AmazonS3/latest/userguide/directory-buckets-overview.html)

[12] Martin Kleppmann (2016). How to do distributed locking [https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)

[13] SlateDB (2024). SlateDB: An embedded storage engine built on object storage (GitHub Repository) [https://github.com/slatedb/slatedb](https://github.com/slatedb/slatedb)

[14] Delta Lake (2024). Delta Transaction Log Protocol Specification (PROTOCOL.md) [https://github.com/delta-io/delta/blob/master/PROTOCOL.md](https://github.com/delta-io/delta/blob/master/PROTOCOL.md)

[15] WarpStream Documentation (2024). WarpStream BYOC Architecture Overview [https://docs.warpstream.com/warpstream/overview/architecture](https://docs.warpstream.com/warpstream/overview/architecture)

[16] Richard Artoul / WarpStream Blog (2023). Kafka is Dead, Long Live Kafka [https://www.warpstream.com/blog/kafka-is-dead-long-live-kafka](https://www.warpstream.com/blog/kafka-is-dead-long-live-kafka)

[17] AutoMQ (2024). AutoMQ: Cloud-native Kafka built on S3 and S3Stream (GitHub Repository) [https://github.com/AutoMQ/automq](https://github.com/AutoMQ/automq)

[18] AutoMQ Documentation (2024). AutoMQ Architecture Overview [https://docs.automq.com/automq/architecture/overview](https://docs.automq.com/automq/architecture/overview)

[19] Turbopuffer Documentation (2024). Turbopuffer Architecture: Vector and Full-Text Search on Object Storage [https://turbopuffer.com/docs/architecture](https://turbopuffer.com/docs/architecture)

[20] Apache Iceberg (2024). Apache Iceberg Table Format Specification [https://iceberg.apache.org/spec/](https://iceberg.apache.org/spec/)

---

[上一篇：DIST-19 分布式算法全景速查](./19-selection-atlas.md) · [目录](./README.md) · [下一篇：DIST-21 微秒级硬件共识](./21-rdma-cxl-microsecond-consensus.md)
