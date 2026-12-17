# 分布式算法演进录：从纸上难题到工业变种

在线阅读：<https://zyaochen.github.io/distributed-algorithms/>

一本按「旧方案撞墙 → 新算法破局 → 企业源码级魔改 → 场景选型与仿真」因果主线组织的分布式算法中文书稿。全书共 **19 篇**（18 篇正文 + 1 篇全景选型速查，另加总览 `DIST-00`），配 **133 张**纯标准库生成的 Excalidraw 手绘风矢量图与 **18 个**零依赖 Python 仿真实验。

## 这本书写什么、不写什么

- **写什么**：
  - 1978–2026 年主流分布式算法的起源与代际演进：逻辑时钟、物理时钟与 HLC、FLP/CAP/PACELC、Paxos、VR/ZAB/EPaxos、Raft、Flexible Paxos 与存算分离日志、一致性哈希与 Range 分裂、Dynamo 无主复制、一致性模型与 CRDT、2PC/3PC、现代分布式事务、分布式锁与 Fencing Token、Gossip/SWIM、Chandy-Lamport 与流式快照、BFT（PBFT → HotStuff）、TLA+/DST/Jepsen。
  - 同一算法在不同工业系统中的源码级分叉：例如专章拆解同一篇 2014 Raft 论文如何在 `etcd/raft`、`TiKV/raft-rs`、`CockroachDB`、`HashiCorp Raft`、`MongoDB PV1`、`Apache Kafka KRaft`、`SOFAJRaft/braft`、`ClickHouse Keeper/NuRaft` 中演化出八种截然不同的架构。
  - 面向真实工程约束的选型决策树与经典反例复现。
- **不写什么**：
  - 不收录值班排障 Runbook、Prometheus 告警规则或磁盘/JVM 参数调优；这类内容归在兄弟书 [SRE-Data](https://zyaochen.github.io/sre-data/)。
  - 只使用公开论文、开源仓库、官方架构文档与公开事故报告；教学算例统一标注 `【示意】`。

## 快速体验配套仿真（Python ≥ 3.10，零第三方依赖）

```bash
# 列出全书 18 个可运行仿真场景
python3 tools/sim.py --list

# 复现 Basic Paxos 双提案者活锁 vs 随机退避收敛
python3 tools/sim.py paxos

# 复现 Raft Figure 8 幽灵覆盖、Pre-Vote 防护与随机选举超时
python3 tools/sim.py raft

# 对比取模、一致性哈希虚拟节点（1/10/150）与 Jump Consistent Hash 迁移率
python3 tools/sim.py hash_ring

# 复现确定性仿真测试（DST）下同一种子 100% 重放故障轨迹
python3 tools/sim.py dst --seed 12
```

## 手绘风 SVG 引擎与本地质量门禁

本书全部配图由仓库内纯标准库脚本 `tools/sketch_svg.py` 根据 `figures/<chapter>/<NN>.json` 确定性生成（双笔触手绘线条、斜线排线填充、暖纸点阵底纹、对话气泡与便签批注，纯原生 SVG 无外部字体或 `<foreignObject>`，同时兼容 GitHub Markdown 与 MkDocs 浅/深色主题）。

```bash
# 校验全部手绘 SVG 与 JSON spec 字节一致且无文本碰撞/越界
python3 tools/sketch_svg.py --check

# 运行全书结构、引用 1-to-1 对账、图题与文风门禁
python3 tools/check_book.py --all

# 运行全部工具与站点钩子单测
python3 -m unittest discover -s tools
python3 -m unittest discover -s docs-site

# 本地预览在线阅读版
pip install -r docs-site/requirements.txt
mkdocs serve
```

## 限制

- `tools/sim.py` 是面向教学与机理验证的轻量离散模型，旨在几秒内复现协议不变量与反例，不等价于生产级压力测试或完整网络协议栈实现。
- 开源项目的实现细节会随主干版本持续演进，正文均标注了所对照的论文或源码/文档基线与一手链接，生产选型前建议核对目标版本的最新变更日志。
- `tools/sketch_svg.py --preview` 导出本地 PNG 预览依赖本机 Chrome/Chromium；日常构建 SVG 与 CI 检查不依赖浏览器。

## 许可

[MIT](./LICENSE)
