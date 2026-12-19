# 分布式算法演进录：从纸上难题到工业变种

- 在线阅读：<https://zyaochen.github.io/distributed-algorithms/>
- 手绘风浏览器交互游乐场：<https://zyaochen.github.io/distributed-algorithms/playground/>

一本按「旧方案撞墙 → 新算法破局 → 企业源码级魔改 → 场景选型与实战验证」因果主线组织的分布式算法中文书稿。全书共 **24 篇**（18 篇主干 + 5 篇前沿番外 + 1 篇全景选型速查，另加总览 `DIST-00`），配 **168 张**纯标准库生成的 Excalidraw 手绘风矢量图、**23 个**零依赖 Python 仿真实验、**2 套**可直接运行缺陷排查与形式化验证的工程实战（`labs/mini-dst/` + `labs/tla/`），以及 **8 大模块**零依赖浏览器交互游乐场（`playground/`）。

## 这本书写什么、不写什么

- **写什么**：
  - 1978–2026 年主流分布式算法的起源与代际演进：逻辑时钟、物理时钟与 HLC、FLP/CAP/PACELC、Paxos、VR/ZAB/EPaxos、Raft、Flexible Paxos 与存算分离日志、一致性哈希与 Range 分裂、Dynamo 无主复制、一致性模型与 CRDT、2PC/3PC、现代分布式事务、分布式锁与 Fencing Token、Gossip/SWIM、Chandy-Lamport 与流式快照、BFT（PBFT → HotStuff）、TLA+/DST/Jepsen。
  - 五篇前沿番外深水区：对象存储原生共识（Zero-Disk / S3 CAS）、RDMA/CXL 微秒级硬件共识、分布式调度与容灾放置（Borg/Omega/Sparrow/DRF/CRUSH）、亚稳态故障与背压控制（P2C/Shuffle Sharding/CoDel/Vegas），以及万卡 AI 集群分布式算法（AllReduce/DiLoCo/Prefix-Cache 路由）。
  - 同一算法在不同工业系统中的源码级分叉：例如专章拆解同一篇 2014 Raft 论文如何在 `etcd/raft`、`TiKV/raft-rs`、`CockroachDB`、`HashiCorp Raft`、`MongoDB PV1`、`Apache Kafka KRaft`、`SOFAJRaft/braft`、`ClickHouse Keeper/NuRaft` 中演化出八种截然不同的架构。
  - 动手实践与交互体验：用纯 Python 确定性仿真器（`labs/mini-dst/`）自动猎杀 ClickHouse `#134150` 风格脑裂、用真实 TLA+/TLC（`labs/tla/`）检验 TiKV 休眠与 CockroachDB Parallel Commits 保护机制，并在浏览器手绘游乐场里单步回放每条反例。
- **不写什么**：
  - 不收录值班排障 Runbook、Prometheus 告警规则或磁盘/JVM 参数调优；这类内容归在兄弟书 [SRE-Data](https://zyaochen.github.io/sre-data/)。
  - 只使用公开论文、开源仓库、官方架构文档与公开事故报告；教学算例统一标注 `【示意】`。

## 快速体验仿真与工程实战

```bash
# 1. 列出全书 23 个可运行仿真场景（Python >= 3.10，零第三方依赖）
python3 tools/sim.py --list
python3 tools/sim.py zero_disk
python3 tools/sim.py metastable

# 2. Mini-DST 确定性混沌猎雷（抓出 Raft §5.4.2 与 ClickHouse #134150 风格脑裂）
python3 labs/mini-dst/mini_dst.py hunt --bug no-current-term-commit --seeds 120
python3 labs/mini-dst/mini_dst.py hunt --bug stale-matched-idx --seeds 120

# 3. TLA+ / TLC 真机验证工业魔改（需 Java 11+，首次自动缓存 tla2tools.jar）
python3 labs/tla/run_tlc.py --verify
```

## 手绘风 SVG 引擎与本地质量校验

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
