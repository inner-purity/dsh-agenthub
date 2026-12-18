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
- 通过工具召回、写入和整理项目经验；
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
3. Agent 可调用 `agenthub_recall`、`agenthub_remember` 等工具；写入的经验默认进入 `candidate` 待审。
4. 每轮对话末尾可确认是否沉淀；若开启 curator，DSH 的模型只会生成候选，不会直接写成已验证。
5. 你在 AgentHub 页面完成审阅、编辑、AI 优化和生命周期操作。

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
- **知识**：审阅候选、查看已验证经验、召回搜索；支持新增/编辑、AI 优化建议、通过/合并/拒绝/过期。
- **设置**：当前 Hub 与运行环境、Seed 版本管理、插件版本列表。
- 每轮对话末尾的卡片可决定是否沉淀本轮知识；默认不自动写入。
- 版本列表按**新版本到旧版本**排序；版本较多时在列表区域内滚动；每次读取通过 `git ls-remote` 解析 `main` 当前 commit，再读取该 commit 的 `release-index.json`（避免 branch CDN 旧缓存；git 不可用时用 GitHub Contents API，再回退分支 raw），并显示索引更新时间。
- Agent 工具：`agenthub_context`、`agenthub_recall`、`agenthub_remember`、`agenthub_bootstrap`、`agenthub_curate`。
- 斜杠命令：`/agenthub help | list | context | validate [project] | recall <keywords> | bootstrap <id> [name] | curate`。

> 开启 AI curator / AI 优化时，相关对话文本会发送给你在 DSH 中配置的模型服务；知识文件和项目代码仍保留在本地。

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
├── agenthub-sessions.json        # 每会话知识沉淀策略/结果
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
| `autoRecall` | `true` | 每轮自动召回已验证经验 |
| `autoCapture` | `true` | 让每轮末尾选择是否沉淀知识 |
| `curator` | `true` | 由 DSH 当前模型生成候选知识 |
| `officialSeedRepo` | `inner-purity/AgentHub-Seed` | Seed Release 官方仓库 |
| `officialPluginRepo` | `inner-purity/dsh-agenthub` | 插件 Release 官方仓库 |

## 数据与安全

- 项目数据只在你的 Hub 目录；插件侧车文件在 `DSH_HOME`。
- JSON 侧车写入是原子的，并保留 `<file>.bak`；损坏时读取器会尝试备份。
- 日志做 token/密码形态脱敏和用户主目录替换，不记录 prompt 或知识正文。
- Seed 安装目标是新目录或空目录，不覆盖非空目录；`projects/` 迁移默认复制，不改动旧 Hub。
- 插件不会自动替换自身；升级/降级由 DSH 插件管理完成。
- 公共仓库的版本读取优先使用仓库内静态 `release-index.json`，GitHub API 只是回退；私有仓库可用 `GITHUB_TOKEN` 或 Git 凭据。

## 相关链接

- [AgentHub Seed 仓库](https://github.com/inner-purity/AgentHub-Seed)
- [AgentHub Seed README](https://github.com/inner-purity/AgentHub-Seed/blob/main/README.md)
- [AgentHub Seed 开发与维护手册](https://github.com/inner-purity/AgentHub-Seed/blob/main/DEVELOPMENT.md)
- [dsh-agenthub Releases](https://github.com/inner-purity/dsh-agenthub/releases)
- [维护说明](MAINTAINING.md)

## License

本项目采用 [MIT License](LICENSE)。
