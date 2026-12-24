# dsh-agenthub

**AgentHub 在 DeepSeek Harness 里的插件。**

[AgentHub](https://github.com/inner-purity/AgentHub-Seed) 是一个给 AI 编程 Agent 共用的本地项目上下文与经验库。`dsh-agenthub` 把它接入 DSH，让 Agent 使用项目上下文、召回经验、沉淀和审阅知识，并管理 Seed 版本。

[![Release](https://img.shields.io/github/v/release/inner-purity/dsh-agenthub?label=release&style=flat-square)](https://github.com/inner-purity/dsh-agenthub/releases)
[![Seed](https://img.shields.io/badge/Seed-AgentHub--Seed-24292f?style=flat-square)](https://github.com/inner-purity/AgentHub-Seed)
[![License](https://img.shields.io/github/license/inner-purity/dsh-agenthub?style=flat-square)](https://github.com/inner-purity/dsh-agenthub/blob/main/LICENSE)

| | |
|---|---|
| **插件仓库** | <https://github.com/inner-purity/dsh-agenthub> |
| **AgentHub Seed** | <https://github.com/inner-purity/AgentHub-Seed> |
| **插件维护说明** | [MAINTAINING.md](MAINTAINING.md) |
| **AgentHub 文档** | [README](https://github.com/inner-purity/AgentHub-Seed/blob/main/README.md) · [MAINTAINING](https://github.com/inner-purity/AgentHub-Seed/blob/main/MAINTAINING.md) · [DEVELOPMENT](https://github.com/inner-purity/AgentHub-Seed/blob/main/DEVELOPMENT.md) |

## AgentHub 是什么

AgentHub 把你的项目资料、经验和证据放进一个本地 Hub，让不同的 Agent 和 IDE 可以共用同一份上下文：

- 项目按 `projects/<id>/` 组织，包含文档、skills、证据、场景与知识；
- 经验分为 `candidate`、`verified`、`stale`、`superseded` 等状态，候选经过审阅才会成为已验证；
- 任务规则、模板和 `pctx` 命令行引擎由 AgentHub Seed 提供。

从 [AgentHub README](https://github.com/inner-purity/AgentHub-Seed/blob/main/README.md) 开始了解，手动维护见 [AgentHub MAINTAINING](https://github.com/inner-purity/AgentHub-Seed/blob/main/MAINTAINING.md)。

## 这个插件做什么

`dsh-agenthub` 让 DeepSeek Harness 里的 Agent 能够：

- 自动获得当前工作区对应项目的简要上下文；
- 通过工具召回项目经验；写入统一走会话总结卡片或 AgentHub 页面（不再给 Agent 自主写入知识的工具，避免两条沉淀线并行）；
- 用会话末尾的 **“总结本次会话”** 把截至当前的全部对话分点沉淀：先预览，再一键入库；
- 由整理 Agent **自动对账**：判断重复 / 补充 / 修正 / 冲突等关系并更新经验，保留历史，verified 被修正时标“待复核”；
- 在 Hub 管理的项目共享关系下**跨项目召回**：只读直接邻居、本项目优先、关系不可传递；
- 在 DSH 的 AgentHub 页面审阅知识、编辑条目、让 AI 协助优化；
- 绑定已有 Seed，或从 GitHub Release 安装新的 Seed 版本；
- 查看兼容的 DSH 插件版本并下载对应 zip。

它不内置 Seed，也不保存项目数据；项目资料与经验仍在你的本地 Hub 中。它也不负责云同步、团队权限、语义向量检索或修改你的项目源码。

## 架构与工作原理

```mermaid
flowchart LR
  U["用户 / Agent"] --> D["DeepSeek Harness"]
  D --> P["dsh-agenthub 插件"]
  P -->|"pctx CLI"| C["pctx 确定性引擎"]
  P -->|"读写"| H["DSH_HOME 本地侧车<br/>绑定 / 策略 / 缓存 / 日志"]
  C --> S["AgentHub Seed<br/>规范 / 模板 / 适配器"]
  C --> K["projects/{id}<br/>项目资料 / 经验 / 证据"]
  P -->|"版本索引 / 下载"| G["GitHub Releases"]
```

一轮对话的典型流程：

1. DSH 把当前工作区交给插件；插件用 `pctx resolve` 判断它属于哪个项目。
2. 插件注入简短项目上下文；符合条件时只自动召回 **verified** 经验。
3. Agent 可调用 `agenthub_recall` 读取经验（`agenthub_context` / `agenthub_bootstrap` 也在）。**Agent 没有自主写入知识的工具**（原 `agenthub_remember` / `agenthub_curate` 已退役）；知识统一走会话总结卡片或 AgentHub 页面，只有一条沉淀线。
4. 在会话末尾点击 **“总结本次会话”**：插件读取 DSH 会话记录（按会话游标只总结新增轮次），用当前模型提炼到当前为止的经验点，并给出可编辑预览；你确认“全部入库”后，这些点**直接记为已验证经验**（`verified_by=user`），无需再到 AgentHub 页点“通过沉淀”。
5. 确认后的已验证条目进入**入库对账**队列：Agent 判断它与已有知识的关系（重复 / 补充 / 修正 / 泛化 / 冲突 / 失效 / 相关），自动应用变更并写 `reconcile.jsonl`。verified 被 AI 修正时保留历史并标“待复核”。入库对账只处理新条目/提案，**不是**设置页的“知识自动整理”。
6. 你在 AgentHub 页面完成复核、编辑、AI 优化和生命周期操作。召回时只读取 Hub 共享关系中的直接邻居，且**本项目条目永远优先**。

### 插件与 Seed 的关系

```mermaid
flowchart TB
  P["dsh-agenthub<br/>DSH 适配插件"]
  S["AgentHub Seed<br/>文件契约 + pctx + 模板"]
  H["Hub 实例<br/>Seed + projects/ + 本地绑定"]
  PR["Plugin Release<br/>dsh-v*"]
  SR["Seed Release<br/>seed-v*"]
  P -->|"安装 / 绑定"| H
  S -->|"提供内容"| H
  P -->|"调用 pctx / 读取 seed.json"| S
  S -->|"contractVersion / features"| P
  P --> PR
  S --> SR
```

| | `dsh-agenthub` | AgentHub Seed |
|---|---|---|
| 职责 | DSH 适配、页面、hooks、工具、Seed/插件版本管理 | 文件格式、`pctx` 引擎、规范、模板、适配器 |
| 版本 | `dsh-v<version>` | `seed-v<version>` |
| 兼容依据 | 支持的 `contractVersion` 范围 | `seed.json` 的 `contractVersion` 与 `features` |
| 数据 | 不存项目数据；只在 `DSH_HOME` 存绑定/策略/缓存/日志 | Hub 中的项目资料与经验；发布包不包含 `projects/` |

**兼容规则：** 插件声明支持的契约范围，Seed 声明自己的 `contractVersion` 和 `features`。同一契约内可以增功能；未知功能应降级隐藏；破坏性接口变化才升契约。当前支持契约 **1..2**。

## 在 DSH 中如何使用

### 1. 安装插件

1. 从本仓库的 [Releases](https://github.com/inner-purity/dsh-agenthub/releases) 下载 `dsh-agenthub-<version>.zip`，交给 DSH 的插件管理安装；本地开发也可以把插件目录交给 DSH 加载。
2. 在插件管理里启用，必要时刷新/重载 DSH。
3. 打开左侧 **AgentHub**，或直接输入 `/agenthub`。

### 2. 准备 Seed

首次使用有两个入口，都在 **AgentHub → 设置**：

- **切换到已有 Seed**：选择本机已有的 Seed 根目录（包含 `seed.json`、`hub.yaml`）。只是校验并写入绑定，不会下载、复制或修改文件。
- **安装新 Seed（GitHub Releases）**：从官方仓库 `inner-purity/AgentHub-Seed` 或自定义 GitHub 仓库读取版本，安装到新目录并自动切换。默认勾选“迁移当前项目”，会把旧 Hub 的 `projects/` 复制到新版本，旧 Hub 保持原样。

### 3. 选择工作区

在侧栏选择 DSH 工作区。插件会按项目配置自动匹配项目；也可以在“项目绑定”中手动指定。手动绑定只保存在 DSH profile，不修改 Seed 的项目文件。

### 4. 页面与工具

- **概览**：当前项目、知识统计、快捷操作、项目信息。
- **知识**：审阅候选、查看已验证经验、召回搜索（含共享邻居）；支持新增/编辑、AI 优化建议、通过/合并/拒绝/过期；被 AI 修正的 verified 条目会显示“待复核”和“标记已复核”按钮；条目带来源项目、topics 与可见性。
- **设置**：当前 Hub 与运行环境、Seed 版本管理、插件版本列表；以及 **知识自动整理**（已入库 verified 数量、主题总纲篇数、待复核数、上次整理时间/反思；**立即触发一次整理**（对已入库知识，一次性处理所有项目）、各项目立即整理、定时整理频率）和 **跨项目知识共享**（勾选项目之间的共享关系）。
- 会话末尾（最新一轮下方）有 **AgentHub 会话经验** 卡片：显示“已总结至第 N 轮 / 有新内容”，点击总结后先出现预览（可勾选、可编辑、可改可见性），再一键全部入库。旧的逐轮询问卡片已退役。
- 版本列表按**新版本到旧版本**排序；版本较多时在列表区域内滚动；每次读取通过 `git ls-remote` 解析 `main` 当前 commit，再读取该 commit 的 `release-index.json`（避免 branch CDN 旧缓存；git 不可用时用 GitHub Contents API，再回退分支 raw），并显示索引更新时间。
- Agent 工具：`agenthub_context`、`agenthub_recall`、`agenthub_bootstrap`。`agenthub_remember` / `agenthub_curate` 已退役且不再注册（防止 Agent 在会话总结卡片之外自行写一份 knowledge）；知识写入只走会话总结卡片（你确认后即为 verified）与 AgentHub 页面的人工编辑。
- 斜杠命令：`/agenthub help | list | context | validate [project] | recall <keywords> | bootstrap <id> [name] | curate | organize [project]`。

> 开启 AI curator / AI 优化 / 会话总结 / 自动整理时，相关对话文本或知识片段会发送给你在 DSH 中配置的模型服务；知识文件和项目代码仍保留在本地。

### 5. 会话级总结、入库对账、知识自动整理与跨项目共享

**会话总结（手动，按钮优先）**

- 每个会话的最新一轮下方显示 **AgentHub 会话经验** 卡片；按钮为“总结本次会话” / “总结新增对话” / “重新总结全部”。
- 首次总结覆盖会话开始到当前的全部轮次；之后按会话游标只总结新增轮次（并带上上次摘要作背景）；“重新总结全部”忽略游标重新覆盖整段会话。
- **少而精**：默认目标是 **1 条主题级经验**；默认上限 `sessionSummaryMaxPoints = 3`。同一主题下的相关结论、步骤、边界和反例必须合并进同一条正文，不按子问题、轮次、文件/类名或参数拆条；只有互不相关的多主题才拆分。
- **标题与标签收敛**：标题目标不超过 40 个字符，去掉项目前缀、日期、括号来源说明和子要点罗列；`triggers` 2-5 个短搜索词；`topics` 1-3 个高层领域标签；`triggers` 不重复项目名或 `topics`。插件会对模型输出做最后归一化（去前缀/日期/来源括号、截短、去重近义词、限个数）；自动整理与页面 AI 编辑也遵守同一规则。
- 会话较长时先分块压缩再提炼。经验点是“一个可独立召回、可独立判断真伪的结论 / 流程 / 根因 / 边界”，不是每轮一条；每条自带证据锚点 `session:<id>#t<起>-t<止>`。
- 结果先进入**预览**：可勾选、编辑标题/正文/类别/置信度/topics/triggers/可见性。点击“全部入库”后直接写入为**已验证经验**（`verified_by=user`，相当于你已审阅通过）；不需要再到 AgentHub 页点“通过沉淀”。确认之前不会写入 Hub。
- **只有一条沉淀线**：Agent 不会在普通回合自行写知识（`agenthub_remember` / `agenthub_curate` 不再注册）；会话总结确认后，后台的入库对账只做对账（合并 / 修订 / 关联 / 提案），不会另写一份总结。
- 默认只提取长期可复用的知识；简单问答会得到“没有可提炼的经验点”。

**入库对账（reconcile；会话总结确认后异步触发，不是设置页的“知识自动整理”）**

- 队列在 `projects/<id>/cache/reconcile-queue.json`；整理日志写入 `knowledge/stats/reconcile.jsonl`。
- 整理 Agent 读取待整理条目（刚确认的已验证经验、候选等）与相关既有知识（含共享邻居的 `shared` 条目），输出结构化 ops：`update` / `supersede` / `stale` / `link` / `conflict` / `propose`。一个条目可以触发多条旧条目更新。
- 对 verified 条目的 `update` 会先把旧版归档到 `knowledge/history/<id>/`，递增 `revision` 并标 `needs_review: true`；在“知识”页点“标记已复核”清除。
- 冲突不会被自动裁决：保留双方、写入 `conflict_with` 并标待复核。
- **其他项目拥有的条目不能被直接修改**：只能 `propose`；提案进入属主项目的 `cache/reconcile-proposals.json`，由属主项目的整理流程应用（同样保留历史、标待复核）。
- 入库对账在会话总结确认后自动触发；它只处理新条目/跨项目提案，不负责长期复盘已入库知识。没有可用模型路由时队列保留，不会丢失。

**知识自动整理（对已入库 verified 知识的反思 / 校验 / 融合 / 主题总纲）**

- 它**不是入库对账**，也不处理 inbox 候选：只读取本项目 `knowledge/entries` 中 `status: verified` 的已入库条目（不改 candidate/stale/superseded）。
- 一次整理：**反思**（找重复 / 过细 / 互相补充 / 矛盾 / 过时 / 缺边界 / 可提炼主题）→ **知识库内校验**（只依据条目正文、来源与互相印证，不编造输入外事实）→ **融合**（update 合并改写、supersede 重复或低层条目、link/conflict/stale）→ **主题总纲**（`kind: index` 的已验证索引条目，概括稳定主题并列出关键明细 id）。
- 沿用既有规则：对 verified 的 AI 修改保留 `history`、`revision+1`、标“待复核”；冲突不自动裁决。主题总纲由 AI 新建时是 verified + `needs_review`（`--needs-review`）；private 来源会使总纲为 private，confidence 不高于最低来源 confidence。不会删除条目。
- “设置 → 知识自动整理”显示已入库 verified 数、主题总纲篇数、待复核数、上次整理时间与上次反思；**「立即触发一次整理」**一次性顺序整理所有项目（只这一次，不改定时设置），各项目行「立即整理」只处理该项目；定时可选每 6 / 12 / 24 / 168 小时（默认关闭）。定时只在 DSH 运行期间生效。每次处理一批（默认最多 30 条 / 30000 字符输入，优先最久未整理）；大库可多次运行逐批覆盖，页面会显示剩余未扫描数。
- 日志 `knowledge/stats/organize.jsonl`；状态 `cache/knowledge-review-state.json`（lastRunAt、lastReflection、lastStats、reviewedAt）。设置键 `knowledgeReviewIntervalHours` / `lastKnowledgeReviewAt`；旧设置文件只有 `reconcileIntervalHours` / `lastScheduledAt` 时读取会作为一次性迁移回退。
- 没有已入库 verified 知识时，全局立即按钮提示无可整理；项目行按钮置灰；不会调用模型。没有可用模型路由时提示先发一条会话消息以记录路由。

**跨项目共享（Hub 级）**

- 关系保存在 Hub 根目录 `sharing.yaml`，由 Hub 统一管理：**对称、只按直接邻居生效、不可传递**（A–B、B–C 共享不代表 A–C 共享）。
- 在“设置 → 跨项目知识共享”勾选邻居即可建立或解除关系；`pctx sharing` 可查看与校验。整项目共享，不按主题限定。
- 每条知识带 `origin`（所属项目）、`topics`（领域标签）与 `visibility`：`shared` 可被直接邻居读取，`private` 永不出项目。默认 `shared`；凭据、客户数据、仅本机有效的条目为 `private`（总结/整理时由 Agent 判断，也可手动修改）。
- 召回（自动注入、`agenthub_recall`、`/agenthub recall`、页面搜索）只读本项目 + 直接邻居中 `shared` 的条目；排序先本项目后共享，并注入明确的优先级规则与来源标签。共享邻居的经验只作参考与印证，冲突以本项目为准。
- 知识不复制、不汇总成全局库；每份知识始终归原项目所有，共享是读取可见性。

## 运行环境

- Seed 的 `pctx` 需要 **Python 3.9+ 与 PyYAML**。
- 插件会自动优先使用 **DSH 自带的 Python runtime**，一般不需要另外安装 Python。
- 回退顺序：`AGENTHUB_PYTHON` → 插件配置 `python` → DSH 自带 runtime → Windows `py -3` → PATH 中的 `python3` / `python`。
- 找不到解释器时，“运行环境”会显示实际原因和安装建议，不会只报一个模糊的 `python` 错误。
- 安装 Seed 的解压由 Node 内置 `zlib` 完成，不依赖 `tar`、`unzip` 或 PowerShell；`git` 仅用于可选的 GitHub 凭据助手。

## 目录结构

```text
dsh-agenthub/
├── index.js                  # Host 插件：工具、hooks、路由、Seed/插件管理
├── client.js                 # Web Client：AgentHub 页面与样式
├── cordis.patch.yml          # DSH bundle 声明与默认配置
├── locale/                   # 界面文案
├── icon.svg                  # 插件图标
├── README.md                 # GitHub 展示页（本文件）
├── MAINTAINING.md            # 功能/架构/维护说明
├── release-index.json        # 静态版本索引（由发布 workflow 更新）
├── scripts/
│   ├── package_plugin_release.py
│   └── update_release_index.py
└── .github/workflows/release.yml
```

DSH 侧的本地文件（不是插件源码，也不会提交到仓库）：

```text
%DSH_HOME%/
├── agenthub.json                 # 当前 Hub 绑定
├── agenthub-workspaces.json      # 工作区 → 项目手动别名
├── agenthub-sessions.json        # 每会话知识沉淀策略 / 总结游标 / 结果
├── agenthub-settings.json        # 知识自动整理（已入库知识）的定时设置（默认关闭）
├── agenthub-release-cache.json   # 上次成功读取的版本索引
├── agenthub.log                  # 插件日志（UTF-8 BOM，2 MB 轮转）
├── agenthub.json.bak 等          # 上一份 JSON 的备份
└── dsh-runtimes/...              # DSH 自带 Python（若已提供）
```

## 常用配置

完整配置、路由、维护与发布流程见 [MAINTAINING.md](MAINTAINING.md)。

| 配置 | 默认 | 说明 |
|---|---|---|
| `hubPath` | `~/Documents/AgentHub` | 未找到绑定文件时的 Hub 目录；支持 `~` |
| `python` | 自动 | 可选：显式 Python 解释器；`AGENTHUB_PYTHON` 也可 |
| `autoRecall` | `true` | 每轮自动召回已验证经验（含直接邻居的 shared 条目，本项目优先） |
| `autoCapture` | `true` | 兼容开关；旧的逐轮询问已退役，仅显式设置过 `auto` 策略的旧会话仍走旧队列 |
| `curator` | `true` | legacy；旧逐轮队列/curator 已退役（见知识自动整理 knowledge-review） |
| `sessionSummary` | `true` | 启用会话末尾的“总结本次会话”卡片 |
| `sessionSummaryMaxChars` | `52000` | 提炼前传入模型的对话字符预算；超出时先分块压缩 |
| `sessionSummaryTimeoutMs` | `120000` | 单次总结调用超时 |
| `sessionSummaryMaxPoints` | `3` | 单次总结最多返回的经验点数；prompt 优先把同一主题合并为 1 条，只有互不相关的主题才接近上限 |
| `reconcile` | `true` | 会话总结确认后自动异步整理 |
| `reconcileDelayMs` | `6000` | 确认后首次整理延迟 |
| `reconcileBatch` | `2` | 每轮整理的候选数上限 |
| `reconcileTimeoutMs` | `60000` | 单次整理模型调用超时 |
| `reconcileMaxOps` | `12` | 单个候选最多应用的变更操作数 |
| `officialSeedRepo` | `inner-purity/AgentHub-Seed` | Seed Release 官方仓库 |
| `officialPluginRepo` | `inner-purity/dsh-agenthub` | 插件 Release 官方仓库 |

## 数据与安全

- 项目数据只在你的 Hub 目录；插件侧车文件在 `DSH_HOME`。
- JSON 侧车写入是原子的，并保留 `<file>.bak`；损坏时读取器会尝试备份。
- 日志做 token/密码形态脱敏和用户主目录替换，不记录 prompt 或知识正文。
- Seed 安装目标是新目录或空目录，不覆盖非空目录；`projects/` 迁移默认复制，不改动旧 Hub。
- 插件不会自动替换自身；升级/降级由 DSH 插件管理完成。
- 公共仓库的版本读取优先使用仓库内静态 `release-index.json`，GitHub API 只是回退；私有仓库可用 `GITHUB_TOKEN` 或 Git 凭据。
- 知识修订的旧版本保存在 `knowledge/history/<id>/`，全部软删除（`superseded` / `stale`），ID 不复用；入库对账写 `knowledge/stats/reconcile.jsonl`，已入库知识整理写 `knowledge/stats/organize.jsonl`，可追溯每次变更的依据。
- 跨项目共享只读取直接邻居的 `shared` 条目，`private` 内容不会离开所属项目；共享关系索引 `sharing.yaml` 属于用户数据，不会进入 Seed 发布包。

## 相关链接

- [AgentHub Seed 仓库](https://github.com/inner-purity/AgentHub-Seed)
- [AgentHub Seed README](https://github.com/inner-purity/AgentHub-Seed/blob/main/README.md)
- [AgentHub Seed 开发与维护手册](https://github.com/inner-purity/AgentHub-Seed/blob/main/DEVELOPMENT.md)
- [dsh-agenthub Releases](https://github.com/inner-purity/dsh-agenthub/releases)
- [维护说明](MAINTAINING.md)

## License

本项目采用 [MIT License](LICENSE)。
