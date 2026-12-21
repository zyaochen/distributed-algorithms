# DIST-13｜事务与协调｜分布式事务的四条岔路：Percolator、Spanner、Calvin 与 Saga

> 经典 2PC 叠加两阶段锁（2PL）一遇到跨地域网络延迟和高争用热键，就会迅速在协调者单点阻塞与锁等待雪崩中熄火；过去十余年间，工业界围绕「去中心化提交」「时钟换无锁读」「先定序消灭 2PC」与「放弃隔离换长链路可用」四条截然不同的工程哲学，演化出了 Percolator/TiDB、Spanner/CockroachDB、Calvin/FoundationDB 与 Saga/TCC 四大流派。读完本章，你能算出每条路线在跨区网络下的延迟账单、看透各派背后的真实隔离边界，并在业务选型时决定该把一致性交给数据库内核还是业务补偿状态机。

## 核心结论

- **经典 2PC + 2PL 的死穴是锁持有时间被跨区 RTT 放大**：按排队论利特尔法则（$`L = \lambda W`$），在往返 60 ms 的跨区网络里，传统两阶段提交攥着排他锁熬过两轮 WAN 往返，同一热键的理论上限瞬间跌破每秒 10 笔交易，协调者一旦宕机还会令所有参与者无限期阻塞。
- **岔路一（Percolator / TiDB）用单行原子写消灭有状态协调者**：Google Percolator 把全局提交状态折叠进 Primary Key 的一行元数据，配合中心化 TSO 授时实现跨行快照隔离（SI）；为应对热点 OLTP 下的重试风暴，TiDB 进一步演化出悲观锁、Async Commit 与单分片 1PC，把跨区提交从 2 WAN RTT 压向 1 WAN RTT。
- **岔路二（Spanner / CockroachDB）用共识组托底 2PC，再用时钟决定延迟上限**：Spanner 用 Paxos 组替代单机参与者消除 2PC 阻塞，靠 TrueTime 的 7 ms Commit Wait 换来外部一致性与全局无锁快照读（跨区读写事务 127.0 ms）；CockroachDB 在商用服务器上用 HLC 替代原子钟，靠 Parallel Commits 的 `STAGING` 状态记录将 60 ms WAN 下的跨区写延迟压到 61.0 ms。
- **岔路三（Calvin / FoundationDB）直接掀翻 2PC 牌桌**：Calvin 先用 Sequencer 在 1 轮跨区共识里定死事务输入序（65.0 ms），再让各分片无死锁确定性执行，全程零 2PC 往返，代价是必须提前声明读写集；FoundationDB 将存储、日志与内存 OCC 裁决器（Resolver）解耦，在单域内实现极速严格可串行化，但硬性限制单事务存活不超过 5 秒。
- **岔路四（Saga / TCC）承认跨异构系统无法共享数据库锁**：跨越支付、库存、航旅等外部服务的长事务只能拆成一串本地短事务，失败时用逆向补偿（Saga）或资源预留回滚（TCC）备用保障；这条路线彻底交出了 ACID 中的隔离性（I），业务必须补齐语义锁、全局幂等表、空回滚占位与防悬挂闸门。

---

## 经典 2PC + 2PL 的物理天花板：为什么老牌 XA 一上云就熄火

在上一章 [DIST-12](./12-2pc-3pc-xa.md) 里，我们已经解剖过两阶段提交（2PC）最著名的理论伤疤：它是一个阻塞式协议。协调者在发出 `Prepare` 并收齐参与者 `YES` 投票后、写下最终决策日志前一旦断电，所有已投赞成票的参与者立刻陷入悬停——既不敢单方面提交，也不敢擅自回滚，只能攥着排他锁死等协调者起死回生。

在 1980 年代的小型局域网里，数据库节点屈指可数，跨机房多活更是天方夜谭，老牌 X/Open XA 标准靠 2PC 加严格两阶段锁（Strict 2PL）勉强撑过了二十年。但只要把这套协议搬进现代跨地域分布式集群，物理定律立刻就会给它上一堂残酷的算术课。

做一笔极简的吞吐推算（`【示意】`）。假设电商核心库存表水平切分在跨城双活的两个数据中心，跨区往返延迟（WAN RTT）为 $`60\text{ ms}`$。一笔涉及「扣减北京仓商品库存 + 写入上海仓订单明细」的分布式事务采用经典 XA（2PC + Strict 2PL）：

1. 客户端向两个分片发写请求，各分片在本地加排他锁（若有多轮交互式 SQL 查询，网络往返继续叠加）；
2. 协调者发第一阶段 `Prepare`，消息跨城到达两个分片并等待各自 `fsync` 回包，至少吃掉 $`1 \times \text{WAN RTT} = 60\text{ ms}`$；
3. 协调者本地落盘 `COMMIT` 决策，再发第二阶段 `Commit` 通知分片提交并释放排他锁，再吃掉 $`1 \times \text{WAN RTT} = 60\text{ ms}`$。

即便忽略磁盘 `fsync`、SQL 解析和死锁检测开销，排他锁在临界区里的持有总时长 $`W`$ 也已超过 $`120\text{ ms}`$。对于秒杀场景里的同一个热点 SKU，锁严格串行，单热键的物理吞吐天花板瞬间被钉死在：

$$\text{Max TPS}_{\text{hot-key}} \le \frac{1000\text{ ms}}{120\text{ ms}} \approx 8.3\text{ TPS}$$

每秒 8 笔交易，还不如菜市场手工拨算盘快。更糟的是，一旦并发到达率 $`\lambda`$ 超过吞吐上限，事务在各分片互相攥着对方等待的行锁，分布式死锁环频发。没有全局锁表时，协调者要么靠长达数秒的粗暴超时暴力回滚，要么周期性广播等待图（Wait-For Graph），在网络抖动时把正常事务误杀一大片。

这正是现代分布式事务大分裂的起点。经典模型同时押注了四个前提：有状态的单机协调者、跨网络持续持有悲观排他锁、先执行后靠 2PC 投票定生死，以及所有参与方都在同一个可信数据库内核之内。过去十余年，四波工程团队分别拆掉了其中一两个前提，踩出了四条截然不同的演化岔路。

![经典 2PC+2PL 撞墙后的四条岔路：现代分布式事务的四大流派](assets/13-distributed-transactions/fig-01.svg)

图 1 勾勒出了四条岔路的全景血缘：

- **岔路一（Percolator / TiDB）**：干掉有状态中心协调者，把 2PC 状态塞进数据表里的一行主锁（Primary Lock），配上轻量级全局授时器（TSO）玩多版本并发控制（MVCC）；
- **岔路二（Spanner / CockroachDB）**：保留 2PC 骨架，但把每个参与者与协调者升级成永不失联的 Paxos/Raft 共识组，再用原子钟 TrueTime 或混合逻辑时钟 HLC + Parallel Commits 压缩提交往返与读路径成本；
- **岔路三（Calvin / FoundationDB）**：彻底抛弃「先执行再 2PC 投票」——要么像 Calvin 先定死输入序再无 2PC 确定性执行，要么像 FoundationDB 把冲突检测剥离成独立的纯内存裁决器；
- **岔路四（Saga / TCC / Temporal / Seata）**：走出数据库边界，承认跨微服务与外部三方接口的长流程锁不住，主动放弃 ACID 的隔离性（I），改用正向短事务加逆向补偿状态机保证最终一致。

沿着这四条岔路，我们逐一剖开每一派的核心协议、隐藏暗礁与工业级魔改。

---

## 岔路一：去中心化 2PC + TSO——从 Google Percolator 到 TiDB 的三次进化

### 历史起源：为了不再每天重跑一遍全网 MapReduce

2010 年，Google 的 Daniel Peng 与 Frank Dabek 在 USENIX OSDI 发表了 Percolator 论文 [[1]](https://www.usenix.org/conference/osdi10/large-scale-incremental-processing-using-distributed-transactions-and-notifications)。触发这个项目的痛点很直接：Google 新一代网页索引系统 Caffeine 面对数十 PB 网页库，早期用 MapReduce 全量重建索引，哪怕只更新了 0.1% 的网页，批处理也得把整座仓库重新犁一遍，延迟按天算。

团队想改成增量更新：新抓到一张网页，顺带把反向链接、去重哈希表和摘要表原子更新掉。底层 Bigtable 久经考验，但只提供单行事务，跨行写入毫无原子性。若为百万并发爬虫另养一套中心化 2PC 协调者集群，单点故障后的锁恢复会变成灾难。Peng 和 Dabek 提出了一个极具极简美学的方案：既然 Bigtable 每一行本身支持原子读-改-写（CAS），干脆从事务修改的键里挑出一行作为主锁（Primary），让这一行的元数据状态充当整笔 2PC 事务的唯一生死开关。

### 协议骨架：三列族、TSO 与 Primary Lock 的单点魔术

Percolator 在底层分布式 KV（原论文为 Bigtable，开源界落地为基于 Multi-Raft 的 TiKV）上为每个逻辑键划分三个物理列族（Column Family）[[1]](https://www.usenix.org/conference/osdi10/large-scale-incremental-processing-using-distributed-transactions-and-notifications)：

- `data` 列族：存放实际写入的值，键后缀带事务开始戳 `start_ts`；
- `lock` 列族：存放进行中的写锁，键后缀为 `start_ts`，内容记录本事务指定的 Primary Key 坐标（`primary_key`）与锁超时 TTL；
- `write` 列族：存放已提交的记录元数据，键后缀为 `commit_ts`，指向对应 `start_ts`（读请求扫 `write` 列族即可定位可见的 `data` 版本）。

整笔事务无需任何有状态协调者节点，客户端自己跑完两阶段，只依赖一个轻量级的全局单调授时服务 TSO（Timestamp Oracle）[[1]](https://www.usenix.org/conference/osdi10/large-scale-incremental-processing-using-distributed-transactions-and-notifications)：

1. **取开始戳与本地缓冲**：客户端向 TSO 申请全局唯一且单调递增的 `start_ts`（例如 10）。执行期间所有读请求只读 `write` 列族中 `commit_ts <= 10` 的最新版本，撞见 `lock` 列族里更小的未提交锁则等待或清理；所有写入先缓存在客户端内存里，不碰存储层。
2. **第一阶段 Prewrite（并行预写）**：客户端从待写键中挑一个作为 Primary（键 `P`），其余标为 Secondary（键 `S`），并行向各分片发 `Prewrite`。分片在单行原子操作里检查两项：是否存在 `commit_ts >= start_ts` 的较新提交（写写冲突则中止重试），以及是否存在其他事务留下的 `lock`（撞锁中止）。两项皆无冲突时，原子写入 `data@10` 与 `lock@10`（`S` 的锁里写下指针 `ptr -> P`）。
3. **第二阶段 Commit（单点原子提交）**：所有 Prewrite 成功后，客户端再次向 TSO 取 `commit_ts`（例如 15，严格大于 `start_ts`）。紧接着客户端只先提交 Primary Key `P`——在 `P` 的单行原子操作里确认 `lock@10` 仍健在，然后删掉 `lock@10` 并写入 `write@15`（指向 `start_ts=10`）。
4. **异步清理 Secondary**：Primary 的 `Commit` 一旦落盘，整笔事务在数学上就不可逆转地提交了。客户端立即返回业务成功，把剩余 Secondary 键的提交（删 `lock@10`、写 `write@15`）丢到后台异步完成。

![Google Percolator 事务时序：Primary Lock 单点提交与 Secondary 懒恢复](assets/13-distributed-transactions/fig-02.svg)

这套设计的精妙全在宕机懒恢复（Lazy Lock Resolution）。如图 2 所示，即便客户端在提交完 Primary `P` 的下一毫秒断电，Secondary `S` 上残留的 `lock@10` 也不会把集群卡死。任何后续读写 `S` 的并发事务 `Tx2` 撞见这把孤儿锁，只需顺着锁里自带的指针 `ptr -> P` 去 `Shard A` 查一眼 `P` 的状态即可当场破案：

- 若 `P` 上已有对应 `start_ts=10` 的 `write@15`，说明原事务早已提交，`Tx2` 顺手帮 `S` 前滚（Roll Forward）——删锁、补写 `write@15`，再读新值；
- 若 `P` 上既无 `lock@10` 也无对应 `write`，说明原事务在 Prewrite 阶段已失败，`Tx2` 直接替 `S` 回滚（Roll Back），清掉 `lock@10` 与 `data@10`；
- 若 `P` 上 `lock@10` 仍在，则检查其 TTL 是否过期（TiKV 还会检查客户端心跳续约 TTL）：未过期便短暂等待，过期则直接清理 `P` 的锁并判原事务回滚。

把全局生死判断收敛到 Primary Key 一行的原子状态上，Percolator 既消灭了有状态中心协调者，也把 2PC 崩溃恢复变成了完全无中心的「路人顺手打扫卫生」。

### 隐藏暗礁：快照隔离的写偏斜与热键重试风暴

但 Percolator 的第一道理论边界是隔离级别仅为快照隔离（Snapshot Isolation, SI），而非可串行化（Serializable）[[2]](https://dl.acm.org/doi/10.1145/223784.223785)。Prewrite 只检查写写冲突、不追踪读写冲突，因此天然放过写偏斜（Write Skew）。用经典隔离综述里的 `【示意】` 案例 [[2]](https://dl.acm.org/doi/10.1145/223784.223785)：医院要求急诊室至少留 1 名值班医生，当前 Alice 和 Bob 都在岗（`on_call = true`）。两人同时请假：

- 事务 1（Alice）在 `start_ts = 10` 查到 2 人在岗，安心将 `Alice.on_call` 改为 `false`；
- 事务 2（Bob）在 `start_ts = 11` 同样查到 2 人在岗，安心将 `Bob.on_call` 改为 `false`。

两者写键毫无交集，Percolator 双双放行，提交后急诊室空无一人。业务要防写偏斜，必须显式用 `SELECT ... FOR UPDATE` 把读集转成写锁冲突。

更猛烈的工程撞墙发生在高并发 OLTP 场景。Google 造 Percolator 给离线增量爬虫用，冲突极低；可当开源分布式 SQL 数据库 TiDB 把 Percolator 搬进电商、金融交易库时，纯乐观模式立刻暴露两道裂痕 [[3]](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf) [[4]](https://docs.pingcap.com/tidb/stable/pessimistic-transaction)：

- **热点行重试风暴**：大促期间 500 个请求同时扣减同一 SKU 库存，乐观模式下 500 个事务全都读完快照、跑完计算，到 `Prewrite` 阶段只有 1 个胜出，其余 499 个撞锁回滚并整笔重来，集群 CPU 被无效计算打满，尾延迟飙升数十倍；
- **早期版本边缘语义漏洞**：`【开源缺陷】` 2019 年 Jepsen 审计 TiDB 2.1.7 时，暴露了早期版本在谓词读（Predicate Reads）与默认乐观重试语义下的快照隔离边界缺陷（包括丢失更新与异常可见性）[[5]](https://jepsen.io/analyses/tidb-2.1.7)，直接推动 TiDB 在 3.0 之后大刀阔斧重构事务层。

### 工业级魔改：TiDB 的悲观锁、Async Commit 与 1PC 三连跳

为了把离线增量引擎锻造成扛得住高争用在线交易的数据库，TiDB 对原版 Percolator 连续做了三场手术 [[3]](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf) [[4]](https://docs.pingcap.com/tidb/stable/pessimistic-transaction) [[6]](https://docs.pingcap.com/tidb/stable/transaction-overview)：

1. **悲观事务模式（Pessimistic Transaction）**：TiDB 3.0 引入与 MySQL InnoDB 对齐的悲观锁 [[4]](https://docs.pingcap.com/tidb/stable/pessimistic-transaction)。执行 `UPDATE`/`DELETE`/`SELECT FOR UPDATE` 时立刻向 TiKV 申请不带数据的 `PessimisticLock`；若加锁时发现该键已有比 `start_ts` 更新的提交，就拉高 `for_update_ts` 重读最新已提交值，并由集中式死锁检测器打断死锁环。等到最终 `COMMIT` 时，待改键早已攥在锁里，Prewrite 几乎 100% 一次通过，彻底终结热键重试雪崩。
2. **Async Commit（异步提交）**：标准 Percolator 串行等「Prewrite 落盘 → 再取 `commit_ts` → Primary Commit 落盘」，跨区吃掉 2 轮 WAN RTT（121.0 ms）。TiDB 5.0 推出 Async Commit [[6]](https://docs.pingcap.com/tidb/stable/transaction-overview)：Prewrite 时把所有 Secondary 键清单塞进 Primary Lock，各分片回报本地见过的最大读时间戳 `max_ts` 以算出 `min_commit_ts`。只要全部 Prewrite 落盘，事务即逻辑提交——直接取最大 `min_commit_ts` 当 `commit_ts`，省掉第二次 TSO 请求与第二轮显式 Commit 往返，立刻回包并在后台异步清理锁。客户端宕机时，路人查 Primary 清单核验全部 Prewrite 是否齐全即可前滚或回滚。
3. **1PC（单阶段提交）**：读写键全落在同一个 TiKV Region 里的短事务（合理选定分片键后往往占 60%–80%），跳过 Lock 列族与二次提交，把修改与 `Write` 记录打进单条 Raft 日志一次性提交，同时砍掉延迟与一半 RocksDB 写放大 [[6]](https://docs.pingcap.com/tidb/stable/transaction-overview)。

即便如此，Percolator/TiDB 家族仍留着一根抹不掉的脐带：全局 TSO 授时器（PD Leader）。同城单地域内批量取号不到 1 ms，堪称完美；可一旦跨洲部署全球多活写，远端节点光取 `start_ts` 就要硬扛 150 ms 跨洋光速 RTT。这正是 Google 在发表 Percolator 仅两年后又推出 Spanner 的根本动因。

---

## 岔路二：共识备用保障 2PC + 物理/混合时钟——Spanner 与 CockroachDB 的时钟与延迟博弈

### Google Spanner：用 Paxos 治好 2PC 阻塞，用原子钟买下无锁快照读

2012 年，Google 在 OSDI 发表 Spanner 论文 [[7]](https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf)。拆开看，Spanner 表面上竟回到了最古老的 2PC + Strict 2PL 组合，但两块地基已被彻底翻新：

- **第一块新地基：Paxos-Backed 2PC（共识托底消除阻塞）**。2006 年 Jim Gray 与 Leslie Lamport 在 *Consensus on Transaction Commit* 中证明过：经典 2PC 会阻塞，只因协调者和参与者是会宕机的单机 [[8]](https://lamport.azurewebsites.net/pubs/paxos-commit.pdf)。Spanner 将数据切为海量 Tablet，每个 Tablet 都是一个高可用 Multi-Paxos 组 [[7]](https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf)。跨分片事务里，协调者是一个 Paxos 组，参与者也是各自的 Paxos 组，2PC 每一步 `Prepare` 投票和 `Commit` 决策都直接写进 Paxos 日志复制到多数派机房。即便协调者 Leader 当场烧毁，Paxos 组几秒内选出新主便能从日志接管并完成提交，2PC 的单点阻塞魔咒就此成为历史。
- **第二块新地基：TrueTime Commit Wait（物理误差界换外部一致性）**。如 [DIST-02](./02-physical-clocks-hlc.md) 所述，Spanner 在机房部署 GPS 与铷原子钟 Time Master，对外暴露 `TT.now() -> [earliest, latest]`，保证真实物理时间 $`t_{\text{abs}}`$ 必落在该区间内（典型半宽 $`\epsilon \approx 3.5\text{ ms}`$，窗口宽度 $`2\epsilon \approx 7\text{ ms}`$）[[7]](https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf)。读写事务提交时严守两条铁律：
  1. **Start 规则**：协调者所选提交戳 $`s`$ 不小于所有参与者汇报的 `prepare_ts`，且 $`s \ge \text{TT.now().latest}`$；
  2. **Commit Wait 规则**：协调者在 Paxos 落盘提交日志后、释放 2PL 排他锁并向客户端返回成功之前，必须原地等待直到 `TT.after(s)` 为真（即 `TT.now().earliest > s`），最坏等待约 $`2\epsilon = 7\text{ ms}`$。

为何甘愿让每笔跨区写多等 7 毫秒？答案藏在读路径上。只要事务 $`T_2`$ 在真实世界里开始于 $`T_1`$ 返回之后，因为 $`T_1`$ 熬过了 Commit Wait，物理时钟必然已越过 $`s_1`$，故必有 $`s_2 > s_1`$——这就是比可串行化更强的外部一致性（External Consistency / Strict Serializability）。凭借这条铁律，Spanner 赢得了终极红利：无锁只读事务与任意历史时刻快照读 [[7]](https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf) [[9]](https://research.google/pubs/spanner-becoming-a-sql-system/)。只读事务取 $`s_{\text{read}} = \text{TT.now().latest}`$，找离用户最近的任意 Paxos 副本（哪怕是 Follower），只要其平安水位 $`t_{\text{safe}} \ge s_{\text{read}}`$，就能零锁、零 2PC、零跨洋通信地读出全局一致快照。对 95% 读、5% 写的全球互联网核心业务而言，花 7 ms 写等待换全球零锁本地强一致读，是一笔极划算的买卖。

但 Spanner 读写事务依然沉重：60 ms 跨区 WAN RTT 下，串行跑完「参与者 2PC Prepare + Paxos（60 ms）→ 协调者 2PC Commit + Paxos（60 ms）→ TrueTime Commit Wait（7 ms）」，总延迟达 $`127.0\text{ ms}`$，且绑定昂贵的机房级原子钟基础设施。

### CockroachDB：商用服务器上的 HLC 与 Parallel Commits 绝技

2015 年，几名前 Google 工程师创立 Cockroach Labs，目标是用开源软件在只有普通 NTP 的商用云主机上复刻 Spanner [[10]](https://dl.acm.org/doi/10.1145/3318464.3386134)。没有原子钟，团队直面两道硬题：时钟怎么办？以及能否把 Spanner 肉痛的 2 轮跨区 WAN RTT 砍成 1 轮？

第一题的答案是 [DIST-02](./02-physical-clocks-hlc.md) 剖析过的混合逻辑时钟（HLC）加读重启（Read Restart）[[10]](https://dl.acm.org/doi/10.1145/3318464.3386134)。CockroachDB 用 `MaxOffset`（默认 250–500 ms）划定全集群允许的最大时钟偏斜线：读到落入不确定窗口 $`(t_{\text{read}}, t_{\text{read}} + \text{MaxOffset}]`$ 内的已提交版本时，拉高读时间戳重启事务；一旦节点偏斜越过 `MaxOffset` 则触发保护性自杀。它省去了 Commit Wait，代价则是将跨不相关键的外部一致性降级为针对键值依赖的可串行化（Serializable）。`【开源缺陷】` 2016 年 Jepsen 对早期测试版 CockroachDB 的审计曾针对时钟边界与快照读异常击穿初版事务层的若干假设 [[11]](https://jepsen.io/analyses/cockroachdb-beta-20160829)，促使团队彻底加固了 HLC 监控与 MVCC 冲突协议。

第二题的答案则是 CockroachDB 19.2 推出、载入 SIGMOD 2020 论文的杀手锏——Parallel Commits（并行提交）[[10]](https://dl.acm.org/doi/10.1145/3318464.3386134) [[12]](https://www.cockroachlabs.com/blog/parallel-commits/)。

在此之前，CockroachDB 把未提交修改以 Write Intents（写意图）直接落盘到各 Multi-Raft 分片，另在某分片存一条初始为 `PENDING` 的 Transaction Record（事务记录）。旧流程逃不开 2 轮 WAN RTT：第 1 轮并发写全部 Write Intents 经 Raft 落盘，确认后再用第 2 轮把 Transaction Record 翻为 `COMMITTED`。两者不能同时发，是因为万一记录先翻成 `COMMITTED` 而某个 Intent 写入失败，数据库就会撕裂。

CockroachDB 工程师在事务状态机里插入了一个精巧的中间态 `STAGING`（暂存态）[[12]](https://www.cockroachlabs.com/blog/parallel-commits/)。

![跨区延迟对决：Spanner 2PC+TrueTime（127 ms）vs CockroachDB Parallel Commits（61 ms）](assets/13-distributed-transactions/fig-03.svg)

对照图 3 下半部分，Parallel Commits 仅用三步就把 2 轮 WAN RTT 压成 1 轮：

1. **并发一击（1 WAN RTT）**：提交时，网关节点（`TxnCoordSender`）将所有在途 Write Intents 与一条状态为 `STAGING` 的 Transaction Record 在同一轮网络往返里并发发出；这条 `STAGING` 记录的载荷里额外塞入了全部在途 Write Intents 的键清单（`in_flight_writes`）。
2. **逻辑提交即刻返回（61.0 ms）**：网关收齐「`STAGING` 记录落盘」与「清单里全部 Write Intents 落盘」的回包后，事务在数学上已达成不可逆转的隐式提交。网关不等第二轮跨区复制，立即向客户端返回 `COMMIT OK`，把耗时死死压在 `1 WAN RTT + 1 Local RTT = 61.0 ms`，比 Spanner 的 127.0 ms 快了一倍有余。
3. **异步翻转与故障恢复**：返回客户端后，网关异步把记录从 `STAGING` 翻成显式 `COMMITTED` 并清理 Intents。万一网关刚返回就宕机，后续撞见 Intent 的并发事务只需读取 `STAGING` 记录里的 `in_flight_writes` 清单逐一核验——清单中每个 Intent 都健在（且时间戳未被推高）就翻为 `COMMITTED`，缺哪怕一个就安全翻为 `ABORTED` 并回滚。

把 TiDB 的 Async Commit 与 CockroachDB 的 Parallel Commits 并排放在桌面上，你会看到一种惊人的工程趋同：尽管一个出身 Percolator、一个脱胎 Spanner，但在面对「把 2 轮跨区 2PC 压成 1 轮」这道物理题时，两者殊途同归——把全量在途键清单塞进唯一主状态记录，用「所有从键均存在」这个可核验谓词充当隐式提交位，从而把显式状态翻转踢出关键路径。

---

## 岔路三：掀翻 2PC 牌桌——Calvin 确定性定序与 FoundationDB 解耦裁决

即使 Parallel Commits 与 Async Commit 把 2PC 压到了 1 轮 WAN RTT，耶鲁大学 Daniel Abadi 团队仍直指 2PC 家族无法根治的沉疴：只要数据库还在「执行阶段边跑边拿锁、执行完再跨网络跑共识提交」，任何跨区波动或死锁都会直接拉长持锁时间，在高争用热键下把吞吐砸穿地板 [[13]](https://dl.acm.org/doi/10.1145/2213836.2213838) [[14]](https://dl.acm.org/doi/10.1145/3181853)。

沿着「彻底消灭跨分片 2PC 持锁」这条思路，学术与工业界演化出了两套风格迥异的利器：Calvin（先定序后执行）与 FoundationDB（存算解耦 + 内存 OCC 裁决）。

### Calvin：把事务协议倒过来写，彻底消灭 2PC

2012 年，Alexander Thomson 与 Daniel Abadi 等人在 ACM SIGMOD 发表 Calvin 论文 [[13]](https://dl.acm.org/doi/10.1145/2213836.2213838)。它的核心思路彻底反直觉：传统数据库是先各自执行拿锁，最后用 2PC 商量能不能提交；Calvin 把顺序整个倒过来——在碰任何一行数据、加任何一把锁之前，先用一层极轻量的共识日志把所有待执行事务的全局输入顺序彻底定死。

![Calvin 确定性执行流水线：先用 Sequencer 定死输入序，彻底消灭 2PC](assets/13-distributed-transactions/fig-04.svg)

如图 4 所示，Calvin 将数据库切为三层流水线 [[13]](https://dl.acm.org/doi/10.1145/2213836.2213838)：

1. **Sequencer（定序层，Epoch 攒批）**：各地域定序节点以极短时间窗（Epoch，典型 5–10 ms）攒批收集客户端请求（含存储过程、参数及预声明的读写键集合），通过 Paxos/Raft 共识日志写入全局有序的事务输入流（跨区强一致部署耗 1 轮 WAN RTT）。
2. **Scheduler（确定性锁调度层）**：批次落盘定序后（60 ms WAN + 5 ms 攒批 = 65.0 ms）流式推送给所有数据分片。各分片调度器严格按全局日志序号授锁——若日志里 `Tx1` 排在 `Tx2` 前，全集群每个涉及它们的分片都必须先授锁给 `Tx1` 再授锁给 `Tx2`。这一条约束直接带来两个奇迹：
   - **分布式死锁在数学上消失**：授锁顺序严格全序，等待图永不成环；
   - **不再需要 2PC 投票**：所有副本按相同顺序、吃相同输入、跑确定性代码，必然得出完全一致的结果（同成或同败），执行完直接本地落盘，零 `Prepare / Commit` 往返。
3. **Storage & Execution（单向读转发 + 本地提交）**：若 `Tx1` 需读 `Shard A` 的余额来更新 `Shard B`，拿到锁后 `Shard A` 直接把本地读值 `val(A)` 单向推给 `Shard B`（无需双向锁确认 RPC），`Shard B` 算完就地提交。

高争用跨区基准测试里，因为跨 WAN 定序期间压根没有持有任何数据锁，锁只在最后几百微秒的本地执行期被短暂占用，Calvin 跑出了每秒数十万笔跨分片严格可串行化吞吐，甩开同期 2PC 系统一个数量级 [[13]](https://dl.acm.org/doi/10.1145/2213836.2213838) [[14]](https://dl.acm.org/doi/10.1145/3181853)。

然而，上帝开了一扇大窗，也顺手焊死了两扇门 [[14]](https://dl.acm.org/doi/10.1145/3181853)：

- **阿喀琉斯之踵一：定序前必须预知全部读写集**。面对 `UPDATE orders SET status='PAID' WHERE user_email='alice@example.com'` 这类走二级索引的动态查询，提交那一刻根本不知道对应哪些主分片键。Calvin 只能靠 OLLP（Optimistic Lock Location Prediction）侦察阶段补救：先跑一趟无锁只读查询拿到主键列表，再打包送去定序；真执行时若发现二级索引在半路被改过，整笔作废重走侦察与定序。二级索引写频繁时，额外 RTT 与重跑开销会吃光全部红利。
- **阿喀琉斯之踵二：拒绝交互式多语句事务与非确定性逻辑**。传统业务习惯的 `BEGIN; SELECT ...; [应用层思考 50ms]; UPDATE ...; COMMIT;` 根本塞不进一次性定序日志，代码必须全部改写成无 `RAND()`、无 `NOW()`、无非确定性中断分支的存储过程。
- **工业踩坑警示**：FaunaDB 是将 Calvin 确定性思想推向商业化云数据库的代表先驱（后演化为结合 Raft 的变体）。`【开源缺陷】` 2019 年 Jepsen 对 FaunaDB 2.5.4 的审计显示，在节点崩溃、时钟偏移与索引/Schema 变更交织下，系统仍暴露出实时序反转与陈旧读等违反严格可串行化的缺陷 [[15]](https://jepsen.io/analyses/faunadb-2.5.4)——在含动态元数据与磁盘故障的真实系统里守住 100% 全链路确定性，难度绝不亚于写好 2PC。

### FoundationDB：把数据库拆成乐高，用纯内存 OCC Resolver 跳过 2PC

如果说 Calvin 靠先定序消灭 2PC，2021 年在 ACM SIGMOD 公开完整架构的 FoundationDB（FDB）则走了另一条极简解耦之路：把数据库彻底拆解（Unbundle），让事务冲突裁决全部在纯内存里微秒级完成，绝不让存储节点参与 2PC [[16]](https://dl.acm.org/doi/10.1145/3448016.3457559)。

FoundationDB 将分布式 KV 拆成五个专一角色 [[16]](https://dl.acm.org/doi/10.1145/3448016.3457559)：

1. **Master / Sequencer**：轻量定序中枢，每秒百万级单调派发 `Read Version` 与 `Commit Version`，不碰业务数据；
2. **Commit Proxies**：无状态提交代理，批量聚合客户端版本申请与提交；
3. **Resolvers**：按主键范围分片的纯内存 OCC 冲突裁决器，内存中只保存最近 5 秒已提交事务的写键历史；
4. **Transaction Logs（TLogs）**：纯顺序追加写日志节点，多副本 `fsync` 保证持久性；
5. **Storage Servers**：多版本 KV 存储节点，完全不参与事务投票，仅在后台异步从 TLogs 拉取日志更新本地引擎并提供无锁 MVCC 快照读。

事务执行流干净利落：读阶段客户端找 Proxy 拿全局 `read_version`（如 `V = 1000`），直连 Storage Server 无锁读快照，同时本地记录读冲突键范围（`read_conflict_ranges`）与写冲突键范围（`write_conflict_ranges`）。提交时 Proxy 取到递增 `commit_version`（如 `V = 1050`），只把极小的冲突键元数据发给内存 Resolvers。Resolver 按序检查一条铁律：在 `(read_version, commit_version)` 区间内，是否有更早提交的事务写过本事务的 `read_conflict_ranges`？全部 Resolver 放行后，Proxy 并行把变更顺序追加进 TLogs 落盘即返回成功——严格可串行化达成，全程无 Storage 2PC、无跨节点行锁；若冲突则直接拒绝重试，连 TLogs 磁盘都不用碰。

代价同样赤裸直白：为防 Resolver 内存撑爆，FDB 划死了两条硬红线——单笔事务存活最长 5 秒、总大小不超过 10 MB [[16]](https://dl.acm.org/doi/10.1145/3448016.3457559)，超时即报 `transaction_too_old` 中止。正是这种克制的边界，使 FDB 成为 Apple CloudKit 与 Snowflake 元数据层的黄金基础设施，并借确定性仿真测出了绝大多数极端并发故障（详见 [DIST-18](./18-verification-testing.md)）。

---

## 岔路四：走出数据库边界——Saga 补偿、TCC 三大防线与 Temporal / Seata

上述三条岔路都在单一数据库内核之内做文章。但在真实业务里，至少一半让人半夜惊醒的资金与订单一致性事故根本装不进任何单一数据库。

想象一笔跨国差旅预订（`【示意】`）：用户点击下单，请求需依次调用内部订单库、航空联盟外部 GDS 订座 API、合作酒店网关与第三方支付渠道（用户输入短信验证码可能拖上 3 分钟）。2007 年 Pat Helland 在 CIDR 经典论文《Life beyond Distributed Transactions》里给全行业泼了盆冷水：跨越自治实体与外部接口时，不存在任何全局 2PC 能让你锁住别人的数据库长达三分钟 [[17]](https://queue.acm.org/detail.cfm?id=3025012)。出了数据库大门，只能靠带唯一标识的消息、幂等重试、超时放弃与业务补偿。

### Saga：来自 1987 年的「考古神器」与失去隔离性的代价

微服务界把 1987 年 Hector Garcia-Molina 与 Kenneth Salem 发表在 SIGMOD 的论文 Sagas 重新请了出来 [[18]](https://dl.acm.org/doi/10.1145/38713.38742)。有趣的是，当年发明 Saga 压根不是为了微服务，而是为了解决单机数据库里跑几小时的批量长事务（Long-Lived Transactions）锁表难题。论文将大事务 $`T`$ 拆成一串独立提交、立刻放锁的短子事务 $`T_1, T_2, \dots, T_n`$，并为除最后一步外的每个 $`T_i`$ 编写逆向补偿事务 $`C_i`$，保证最终只落入两种终态之一 [[18]](https://dl.acm.org/doi/10.1145/38713.38742)：全部正向完成 $`T_1 \dots T_n`$，或在第 $`k`$ 步失败后倒序补偿 $`T_1 \dots T_k, C_k \dots C_1`$。

工程驱动分两派：

- **协同式（Choreography）**：无中心大脑，服务提交本地事务后往消息队列发领域事件（如 `OrderCreated`），下游订阅推进或补偿。零单点耦合，但链路超过 4 步就会演化成极难排障的「分布式意大利面」。
- **编排式（Orchestration）**：由持久化状态机引擎当总指挥显式编排正向与补偿调用，链路清晰、便于追踪与人工介入。

无论哪种驱动，Saga 都交出了 ACID 中的 I（隔离性）。因为 $`T_1`$ 提交后立即全网可见，在后续步骤完成或回滚前的窗口期里，三大并发异常会迎面扑来（`【示意】`）：

1. **脏读（Dirty Read）**：$`T_1`$ 扣完 500 元优惠券后立即提交，另一并发请求读到余额为零直接拒单；随后 $`T_2`$ 支付失败触发 $`C_1`$ 退券，刚才那笔正常订单已白白流失。
2. **丢失更新（Lost Update）**：Saga A 推进发货期间，Saga B 响应取消把订单改为 `CANCELLED`，紧接着 Saga A 浑然不知地把状态覆盖回 `SHIPPED`——货发出去了，钱却退了。
3. **脏写导致补偿卡死**：$`T_1`$ 往账户打入 100 元，在 $`T_2`$ 失败触发 $`C_1`$ 扣回之前，用户抢先提现花光这 100 元，结果 $`C_1`$ 报余额不足，回滚链路彻底卡死。

生产级 Saga 绝非把 `try/catch` 换成发 MQ，业务必须亲手打上四块隔离性补丁：

- **语义锁（Semantic Lock）**：正向 $`T_1`$ 提交时写入显式中间态（如 `status = PENDING_PAYMENT`），其他并发事务见此标记主动退避或提示「处理中」，在应用层重建逻辑锁；
- **可交换更新（Commutative Updates）**：优先采用满足交换律的增量更新（`balance = balance - 100`）而非绝对值覆盖，防乱序丢失更新；
- **枢轴事务（Pivot Transaction）**：将链路切为「可补偿步骤 → 唯一不可逆枢轴步骤（如银行最终扣款）→ 必成功可重试步骤（发积分、短信）」，跨过枢轴后只准向前无限重试，绝不回滚；
- **事后对账巡检（Reconciliation）**：用分钟级或日终资金对账备用保障，确保极端补偿失败可被迅速暴露完整链路。

### TCC（Try-Confirm-Cancel）与三大网络并发梦魇

对资金冻结隔离要求更高的金融核心链路，往往把语义锁标准化成两阶段业务协议 TCC [[19]](https://seata.apache.org/docs/dev/mode/tcc-mode/)：

- **Try（检查与冻结预留）**：把 100 元从 `available_balance` 划进 `frozen_balance`（钱未真扣，但别的交易抢不走也提不现）；
- **Confirm（确认核销）**：所有参与方 Try 成功后，从 `frozen_balance` 真正扣除；
- **Cancel（取消解冻）**：任一 Try 失败或超时，把 `frozen_balance` 原路退回 `available_balance`。

逻辑看似严密，可一放进会丢包、乱序、超时的真实网络，新手写的 TCC 第一周就会被三个并发幽灵压垮 [[19]](https://seata.apache.org/docs/dev/mode/tcc-mode/)：

![长事务防御状态机：Saga 补偿链路与 TCC 空回滚、防悬挂闸门](assets/13-distributed-transactions/fig-05.svg)

对照图 5 的状态机，看看这三个幽灵如何用持久化控制表（如 Apache Seata 的 `tcc_fence_log` [[19]](https://seata.apache.org/docs/dev/mode/tcc-mode/)）一网打尽：

1. **幽灵一：空回滚（Empty Rollback）**。`Try(XID=901)` 在半路丢包拥堵，协调器超时判定失败，下发 `Cancel(XID=901)`。账户服务根本没收到过 `Try`，若因查无冻结记录而抛异常，协调器会无限重试 `Cancel`。正解是允许空回滚——在本地数据库事务里往 `tcc_fence_log` 写入 `(XID=901, branch_id, status=STATUS_SUSPENDED)` 占位并返回成功。
2. **幽灵二：防悬挂（Anti-Hanging）**。`Cancel` 空回滚刚结束 5 秒，迷路的僵尸 `Try(XID=901)` 姗姗来迟。若毫无防备地冻结用户 100 元，由于全局事务早已结案，这辈子再无第二个 `Confirm` 或 `Cancel`，100 元将永久悬挂冻结。靠控制表防悬挂干净利落：`Try` 在同一本地事务里先插入 `(XID=901, branch_id, status=STATUS_TRIED)`，撞上 `STATUS_SUSPENDED` 的主键唯一索引冲突立刻回滚拒绝，彻底堵死资源悬挂。
3. **幽灵三：网络重试导致的重复投递（幂等性）**。`Confirm` 或 `Cancel` 成功后回包丢失触发重试，靠 `tcc_fence_log` 里的状态跃迁（`TRIED -> COMMITTED / ROLLBACKED`）加行锁判重，见已是终态直接返回成功，绝不重复扣款或退钱。

### 现代工业演化：Temporal 持久化执行与 Apache Seata

早年手写 Saga 编排状态机，光处理「重启恢复」「重试退避」「防重入」就要写数千行脆弱胶水代码。如今岔路四演化出两套标杆基础设施：

- **Temporal（持久化执行引擎）**：由前 Uber Cadence 核心作者打造 [[20]](https://docs.temporal.io/evaluate/why-temporal)。开发者直接用 Go / Java / TypeScript / Python 写 Saga Workflow，引擎以事件溯源（Event Sourcing）持久化每一步外部调用（Activity）与计时器。即便跑在半路的容器物理断电，集群在另一节点通过确定性重放（Deterministic Replay）瞬间还原内存现场，跳过已完成的第 1–3 步继续推进或倒序触发补偿，失败超阈值自动转人工介入。
- **Apache Seata（微服务分布式事务框架）**：广泛落地于 Java/Go 微服务体系，提供 AT（基于 SQL 解析生成 `undo_log` 的自动两阶段提交）、TCC（内置 `tcc_fence_log` 防空回滚/防悬挂拦截器）与状态机 Saga 模式 [[19]](https://seata.apache.org/docs/dev/mode/tcc-mode/)。AT 模式适合库内轻量改造（默认读未提交，防脏读需加全局锁）；高并发核心资金链路则更偏向 TCC 防悬挂表或 Temporal 显式 Saga 编排。

---

## 可运行仿真：60 ms 跨区 WAN 下的四派提交延迟算术

纸上谈兵不如拿光速尺子量一量。本书配套仓库自带零依赖 Python 仿真脚本 `tools/sim.py`，`txn` 子命令将 Percolator 跨区、Spanner 读写事务、CockroachDB Parallel Commits 与 Calvin 确定性定序放进同一组跨区网络参数下核算延迟。

在仓库根目录执行：

```bash
python3 tools/sim.py txn
```

真实运行输出如下：

```json
{
  "wan_rtt_ms": 60.0,
  "local_rtt_ms": 1.0,
  "latency_breakdown_ms": {
    "percolator_cross_region": 121.0,
    "spanner_rw_txn": 127.0,
    "cockroach_parallel_commits": 61.0,
    "calvin_deterministic": 65.0
  }
}
```

逐项还原四个数字背后的物理往返账单：

1. **标准 Percolator 跨区（$`121.0\text{ ms}`$）**：
   $$T_{\text{Percolator}} = 1 \times \text{RTT}_{\text{local}} + 2 \times \text{RTT}_{\text{wan}} = 1.0 + 2 \times 60.0 = 121.0\text{ ms}$$
   假设 TSO 在本地主地域（$`1.0\text{ ms}`$），跨区 Prewrite 占 1 轮 WAN RTT（$`60.0\text{ ms}`$），Primary Key Commit 再占 1 轮（$`60.0\text{ ms}`$）。TiDB 开启 Async Commit 后可踢掉第二轮显式 Commit 压近 $`61.0\text{ ms}`$；反之若发起端远离 TSO 所在地域，光取时间戳就要额外多吃 1–2 轮跨区 RTT。
2. **Spanner 读写事务（$`127.0\text{ ms}`$）**：
   $$T_{\text{Spanner-RW}} = 2 \times \text{RTT}_{\text{wan}} + 2\epsilon_{\text{TrueTime}} = 2 \times 60.0 + 7.0 = 127.0\text{ ms}$$
   参与者 Paxos Prepare（$`60.0\text{ ms}`$）加协调者 Paxos Commit（$`60.0\text{ ms}`$），再叠加上兑现全球外部一致性的 TrueTime Commit Wait（$`7.0\text{ ms}`$）。读写虽最慢，却换来所有跨地域只读事务 $`0\text{ WAN RTT}`$ 的无锁本地快照读。
3. **CockroachDB Parallel Commits（$`61.0\text{ ms}`$）**：
   $$T_{\text{CRDB-PC}} = 1 \times \text{RTT}_{\text{wan}} + 1 \times \text{RTT}_{\text{local}} = 60.0 + 1.0 = 61.0\text{ ms}$$
   Write Intents 与带键清单的 `STAGING` 记录并入同一轮跨区 Raft 共识，硬生生砍掉整整 $`60.0\text{ ms}`$ 往返，比 Spanner 读写快了一倍以上；持锁时长减半，按利特尔法则热键并发吞吐上限也同步翻倍。
4. **Calvin 确定性定序（$`65.0\text{ ms}`$）**：
   $$T_{\text{Calvin}} = 1 \times \text{RTT}_{\text{wan}} + T_{\text{epoch}} = 60.0 + 5.0 = 65.0\text{ ms}$$
   Sequencer 攒批（$`5.0\text{ ms}`$）加 1 轮跨区共识定序（$`60.0\text{ ms}`$），随后全集群无 2PC 本地提交。单笔无争用延迟虽比 CockroachDB 略多 $`4.0\text{ ms}`$，但那 $`60.0\text{ ms}`$ 跨区共识期间全程未持任何数据锁，热点高争用下吞吐能甩开 2PC 派一个数量级。

需要诚实说明该极简模型的边界：它核算的是无冲突、读写集已知的跨区短事务稳态下界，未计入 CockroachDB 时钟偏斜引发的 HLC 读重启、乐观 Percolator 高争用重试放大，以及 Calvin 动态二级索引侦察阶段的额外往返。但剥离噪声之后，每条路线最底层的光速账单已清清楚楚。

---

## 工业实现差异总览：六大系统的设计取舍与落地分叉

将四大流派最具代表性的六套工业系统放到同一张刻度尺上对照，会发现一个反复出现的规律：每一套系统最引以为傲的核心突破，几乎都和它最痛的工程短板长在同一条因果链上。

![六大工业分布式事务架构对照：从 Percolator、Spanner 到 FoundationDB 与 Temporal](assets/13-distributed-transactions/fig-06.svg)

下表进一步展开六大系统的源码级实现差异与生产暗礁：

| 工业系统 / 流派 | 协调与并发控制机制 | 时钟与全局定序来源 | 隔离级别保证 | 跨区提交下界（60 ms WAN） | 宕机恢复机制 | 核心短板与已知暗礁 |
|---|---|---|---|---|---|---|
| **Google Percolator / TiDB** [[1]](https://www.usenix.org/conference/osdi10/large-scale-incremental-processing-using-distributed-transactions-and-notifications) [[3]](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf) [[4]](https://docs.pingcap.com/tidb/stable/pessimistic-transaction) [[6]](https://docs.pingcap.com/tidb/stable/transaction-overview) | 无状态客户端；Primary Lock 单行提交；TiDB 补悲观锁、Async Commit 与 1PC | 中心化高可用 TSO（PD Raft 组批量分配单调戳） | 快照隔离（SI，默认有写偏斜风险，需 `FOR UPDATE`） | 标准 121.0 ms；Async Commit 压近 61 ms；单 Region 1PC 仅 1 轮 Raft | 路人懒恢复：撞见 Secondary Lock 顺指针查 Primary 决定前滚或回滚 | 跨洲受制于全局 TSO 往返；纯乐观高争用重试风暴；早期版本曾被 Jepsen 测出谓词读边界缺陷 [[5]](https://jepsen.io/analyses/tidb-2.1.7) |
| **Google Spanner** [[7]](https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf) [[9]](https://research.google/pubs/spanner-becoming-a-sql-system/) | 2PC over Multi-Paxos；读写用严格 2PL（Wound-Wait 防死锁）；只读无锁快照 | GPS + 原子钟 TrueTime API（带界区间 $`[earliest, latest]`$） | 外部一致性（Strict Serializability） | 127.0 ms（2 轮 Paxos + 7 ms Commit Wait）；只读 0 WAN RTT 就近读 | 协调者为 Paxos 组，切主后新 Leader 读日志接手完成 2PC | 强依赖专用原子钟/GPS 基础设施；长读写事务仍受 2PL 锁争用限制 |
| **CockroachDB** [[10]](https://dl.acm.org/doi/10.1145/3318464.3386134) [[12]](https://www.cockroachlabs.com/blog/parallel-commits/) | Multi-Raft + 持久化 Write Intents + `STAGING` 记录并行提交（Parallel Commits） | 商用服务器 NTP/PTP 驱动的 HLC（`MaxOffset` 保护线） | 可串行化（Serializable，非跨键外部一致） | 61.0 ms（1 轮 WAN 并行落盘 Intents + STAGING + 1 ms 本地） | 路人查 `STAGING` 键清单，全齐翻 `COMMITTED`，缺一翻 `ABORTED` | 时钟偏斜触发 Read Restart；偏斜越界节点自杀；高争用交互式事务易重试 [[11]](https://jepsen.io/analyses/cockroachdb-beta-20160829) |
| **Calvin / FaunaDB** [[13]](https://dl.acm.org/doi/10.1145/2213836.2213838) [[14]](https://dl.acm.org/doi/10.1145/3181853) [[15]](https://jepsen.io/analyses/faunadb-2.5.4) | Sequencer 先定全局输入序，各分片确定性加锁执行，彻底消灭 2PC | 全局共识日志 Epoch 序列号 | 严格可串行化（Strict Serializability） | 65.0 ms（1 轮 WAN 定序 + 5 ms 攒批，零 2PC） | 重放持久化输入日志即可确定性重建完全一致状态 | 必须预知读写集；动态二级索引需侦察重跑；不支持交互式长事务；全链路守确定性极难 [[15]](https://jepsen.io/analyses/faunadb-2.5.4) |
| **FoundationDB** [[16]](https://dl.acm.org/doi/10.1145/3448016.3457559) | 彻底解耦：Proxy + 内存分片 OCC Resolver + 顺序 TLogs + 异步拉取存储层 | Master / Sequencer 百万级 QPS 单调派发 Read/Commit Version | 严格可串行化（Strict Serializability） | 单地域极低（数 ms 级，无 Storage 2PC）；跨区受日志与定序 RTT 约束 | 角色快速重选切纪元，秒级自动恢复无阻塞 | 硬限单事务最长 5 秒、最大 10 MB；只提供有序 KV API，上层 SQL 需额外构建 |
| **Temporal / Apache Seata** [[20]](https://docs.temporal.io/evaluate/why-temporal) [[19]](https://seata.apache.org/docs/dev/mode/tcc-mode/) | 事件溯源持久化工作流（Temporal）或全局 XID + 本地分支协调（Seata） | 无全局快照时钟；靠本地日志与 `(XID, BranchID)` 状态机保序 | 最终一致（ACD，彻底放弃数据库级隔离性 I） | 单步本地提交立刻返回，总链路异步推进（秒级至天级） | 确定性重放历史事件（Temporal）或扫描未决分支重试补偿（Seata） | 业务需手写正向与补偿逻辑，并自补语义锁、空回滚与防悬挂 |

表下还有两处容易被忽略的源码级分叉值得细看：

### 分叉细看一：同样压缩成 1 WAN RTT，TiDB Async Commit 与 CockroachDB Parallel Commits 差在哪？

两者都把全量在途键清单塞进唯一主状态记录，用「全部从键落盘」充当隐式提交位，但因时钟基因不同，敲定最终提交戳 `commit_ts` 的路径截然不同：CockroachDB 靠 HLC，事务开局先暂定候选提交戳，若任一分片存在更新读戳把 Intent 时间戳推高且超出安全边界，这笔 `STAGING` 事务就不能直接隐式生效，需重试或显式推进 [[12]](https://www.cockroachlabs.com/blog/parallel-commits/)；TiDB 开启 Async Commit 省掉第二次 TSO 请求后，要求每个参与 Prewrite 的 TiKV 分片回报本地见过的最大读戳 `max_ts`，客户端取 `max(各分片 max_ts, start_ts) + 1` 作为 `min_commit_ts` 写进锁里 [[6]](https://docs.pingcap.com/tidb/stable/transaction-overview)，代价是集群所有读路径都必须严格维护各 Region 的 `max_ts` 水位，防止并发只读请求漏读隐式提交的数据。

### 分叉细看二：乐观 OCC vs 悲观 2PL，为何「更老土」的悲观锁在 OLTP 里常胜？

很多工程师本能崇拜无锁的乐观并发控制（OCC），但在生产负载面前，胜负完全取决于冲突率：

- **低争用、短事务、读多写少（元数据、配置中心、增量索引）**：OCC（FoundationDB、原始 Percolator）省去了加解锁 RPC 与死锁检测，延迟最低；
- **高争用、热点行、多语句交互式 SQL（电商秒杀、核心商户总账）**：冲突率一过 5%–10%，OCC 就会坠入「集体白算 → 临门撞车回滚 → 疯狂重试把冲突率推向 99%」的活锁地狱，此时老老实实排队拿悲观锁（TiDB 悲观模式、Spanner 2PL）或提前排队定序（Calvin），才能把宝贵的 CPU 全部花在真正能提交成功的事务上。

---

## 选型与取舍：四问锁定你的分布式事务架构与三条反模式红线

架构师面对四大流派最需要的，是一把能快速划掉错误选项的剪刀。对照图 7 的决策树，按四个递进问题逐一排查即可落定方案。

![分布式事务架构选型决策树：四问锁定哪条岔路适合你的业务](assets/13-distributed-transactions/fig-07.svg)

1. **第一问：事务是否跨越外部异构系统（第三方支付、物流、独立微服务），或持续数秒至数天？**
   - **是 → 走岔路四（Saga / TCC）**。链路短、资金冻结隔离要求严且全为内部可控服务时，选 TCC 加持久化防悬挂表（如 Seata `tcc_fence_log`）；链路长、含人工审批或外部慢回调时，直接用 Temporal 跑编排式 Saga，并把语义锁、幂等表与对账巡检写进首版上线清单。
   - **否（全部数据在同一数据库体系内，单笔毫秒级结束）→ 进入第二问**。
2. **第二问：业务能否在提交前提前声明全部读写键，且不需要客户端交互式多轮 SQL？**
   - **是 → 重点评估岔路三（Calvin 确定性路线）**。面向高频金融撮合、固定模板账户划转或极端跨区热键争用时，先定序后执行可彻底消灭 2PC 死锁与跨区持锁。
   - **否（需要通用 SQL、ORM 框架、动态二级索引与交互式 `BEGIN ... COMMIT`）→ 进入第三问**。
3. **第三问：核心写流量集中在同城单地域（低延迟局域网），还是必须跨洲际多活强一致写？**
   - **同城 / 近距多机房 → 优先考察岔路一（TiDB / Percolator）或岔路三（FoundationDB）**。要开箱即用 MySQL 生态与 HTAP 扩展选 TiDB（热点交易开悲观模式，短事务吃 Async Commit / 1PC 红利）；若为云存储、分布式文件系统或上层多模库挑底层事务 KV 内核且单事务严守 5 秒 / 10 MB 边界，FoundationDB 几乎是开源黄金标准。
   - **跨洲际多活强一致写 → 走岔路二（Spanner 或 CockroachDB）**。具备高精度硬件时间基础设施且强要求跨键外部一致性与全球无锁本地读，选 Spanner 路线；跑在多云商用主机、偏好 PostgreSQL 生态且追求 1 WAN RTT 跨区写延迟，选 CockroachDB（务必做好全集群 NTP/PTP 时钟监控）。
4. **第四问：在引入任何分布式事务之前，先问一句——这笔业务真的非跨分片不可吗？**
   现实 SaaS、电商与金融系统里，九成高频交易其实只涉及同一租户或同一订单。建模时按 `tenant_id` 或 `user_id` 把父子表共置在同一分片（借助 TiDB 1PC 或 Spanner Interleaved Tables），昂贵的分布式事务就会瞬间退化成单 Raft 组本地事务——零跨区协调、零分布式死锁，延迟直降一个数量级。

最后记住三条用真实线上事故换来的选型反模式红线：

- **反模式一：跨地域硬跑同步 XA / 2PC + 2PL，或自己手写没有共识组托底的简易 2PC**。前者在首个流量高峰就会把热点压成 8 TPS；后者会在宿主机重启时连同未落盘决策一起蒸发，留下满库解不开的死锁悬疑事务。
- **反模式二：核心账务或秒杀库存直接套裸 Saga 冒充 ACID，却不写语义锁、防悬挂表与对账巡检**。放弃隔离性却假装有隔离性，并发一上来立刻冒出超卖、负余额、重复退款与僵尸冻结金额，且数据库日志里毫无报错。
- **反模式三：把 FoundationDB 当通用长事务 SQL 库用，或把 Calvin 硬塞进充满动态 `WHERE` 条件的后台系统**。前者频繁撞上 5 秒生命周期上限，后者被无尽的侦察阶段重跑拖垮——没有纸面最先进的协议，只有假设边界与真实负载严丝合缝的选型。

走完分布式事务的四条岔路，你会发现从 Percolator 主锁 TTL、Spanner Leader 租约到 TCC 防悬挂状态表，背后都反复出现一个随时能引爆脑裂与脏写的基础原语——分布式锁与租约（Lease）。当一个持锁节点遭遇 15 秒 Full GC 停顿、醒来时锁早已易主，存储层究竟该如何精准拦下它迟到的写请求？下一章 [DIST-14](./14-locks-leases-fencing.md)，我们拆解 Chubby、etcd 租约、Fencing Token 与争论十年的 Redlock 论战。

---

## 参考文献

[1] Daniel Peng, Frank Dabek, Large-scale Incremental Processing Using Distributed Transactions and Notifications (USENIX OSDI 2010) [https://www.usenix.org/conference/osdi10/large-scale-incremental-processing-using-distributed-transactions-and-notifications](https://www.usenix.org/conference/osdi10/large-scale-incremental-processing-using-distributed-transactions-and-notifications)

[2] Hal Berenson et al., A Critique of ANSI SQL Isolation Levels (ACM SIGMOD 1995) [https://dl.acm.org/doi/10.1145/223784.223785](https://dl.acm.org/doi/10.1145/223784.223785)

[3] Dongxu Huang et al., TiDB: A Raft-based HTAP Database (PVLDB 2020) [https://www.vldb.org/pvldb/vol13/p3072-huang.pdf](https://www.vldb.org/pvldb/vol13/p3072-huang.pdf)

[4] PingCAP Documentation, TiDB Pessimistic Transaction Mode [https://docs.pingcap.com/tidb/stable/pessimistic-transaction](https://docs.pingcap.com/tidb/stable/pessimistic-transaction)

[5] Kyle Kingsbury (Jepsen), TiDB 2.1.7 Analysis [https://jepsen.io/analyses/tidb-2.1.7](https://jepsen.io/analyses/tidb-2.1.7)

[6] PingCAP Documentation, TiDB Transaction Overview: Async Commit and 1PC [https://docs.pingcap.com/tidb/stable/transaction-overview](https://docs.pingcap.com/tidb/stable/transaction-overview)

[7] James C. Corbett et al., Spanner: Google's Globally-Distributed Database (USENIX OSDI 2012) [https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf](https://static.googleusercontent.com/media/research.google.com/en//archive/spanner-osdi2012.pdf)

[8] Jim Gray, Leslie Lamport, Consensus on Transaction Commit (ACM TODS 2006) [https://lamport.azurewebsites.net/pubs/paxos-commit.pdf](https://lamport.azurewebsites.net/pubs/paxos-commit.pdf)

[9] David F. Bacon et al., Spanner: Becoming a SQL System (ACM SIGMOD 2017) [https://research.google/pubs/spanner-becoming-a-sql-system/](https://research.google/pubs/spanner-becoming-a-sql-system/)

[10] Rebecca Taft et al., CockroachDB: The Resilient Geo-Distributed SQL Database (ACM SIGMOD 2020) [https://dl.acm.org/doi/10.1145/3318464.3386134](https://dl.acm.org/doi/10.1145/3318464.3386134)

[11] Kyle Kingsbury (Jepsen), CockroachDB Beta-20160829 Analysis [https://jepsen.io/analyses/cockroachdb-beta-20160829](https://jepsen.io/analyses/cockroachdb-beta-20160829)

[12] Nathan VanBenschoten (Cockroach Labs), Parallel Commits: An Atomic Commit Protocol for Globally Distributed Transactions [https://www.cockroachlabs.com/blog/parallel-commits/](https://www.cockroachlabs.com/blog/parallel-commits/)

[13] Alexander Thomson et al., Calvin: Fast Distributed Transactions for Partitioned Database Systems (ACM SIGMOD 2012) [https://dl.acm.org/doi/10.1145/2213836.2213838](https://dl.acm.org/doi/10.1145/2213836.2213838)

[14] Daniel J. Abadi, Jose M. Faleiro, An Overview of Deterministic Database Systems (CACM 2018) [https://dl.acm.org/doi/10.1145/3181853](https://dl.acm.org/doi/10.1145/3181853)

[15] Kyle Kingsbury (Jepsen), FaunaDB 2.5.4 Analysis [https://jepsen.io/analyses/faunadb-2.5.4](https://jepsen.io/analyses/faunadb-2.5.4)

[16] Jingyu Zhou et al., FoundationDB: A Distributed Unbundled Transactional Key Value Store (ACM SIGMOD 2021) [https://dl.acm.org/doi/10.1145/3448016.3457559](https://dl.acm.org/doi/10.1145/3448016.3457559)

[17] Pat Helland, Life beyond Distributed Transactions: an Apostate's Opinion (ACM Queue / CIDR 2007) [https://queue.acm.org/detail.cfm?id=3025012](https://queue.acm.org/detail.cfm?id=3025012)

[18] Hector Garcia-Molina, Kenneth Salem, Sagas (ACM SIGMOD 1987) [https://dl.acm.org/doi/10.1145/38713.38742](https://dl.acm.org/doi/10.1145/38713.38742)

[19] Apache Seata Documentation, TCC Mode and Fence Log for Empty Rollback and Hanging Prevention [https://seata.apache.org/docs/dev/mode/tcc-mode/](https://seata.apache.org/docs/dev/mode/tcc-mode/)

[20] Temporal Documentation, Why Temporal: Durable Execution and Saga Workflows [https://docs.temporal.io/evaluate/why-temporal](https://docs.temporal.io/evaluate/why-temporal)

---

[上一章：DIST-12 原子提交的宿命](./12-2pc-3pc-xa.md) · [目录](./README.md) · [下一章：DIST-14 分布式锁、租约与防脑裂](./14-locks-leases-fencing.md)
