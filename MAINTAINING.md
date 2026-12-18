# dsh-agenthub 维护说明

本文面向修改、调试或发布本插件的人。面向用户的介绍、安装与使用请看 [README.md](README.md)；Seed 自身的规范、模板与 `pctx` 维护请看 [AgentHub Seed 的 DEVELOPMENT.md](https://github.com/inner-purity/AgentHub-Seed/blob/main/DEVELOPMENT.md)。

## 1. 职责边界

```mermaid
flowchart LR
  C["client.js<br/>AgentHub 页面"] -->|"POST /api/dsh-agenthub/*"| H["index.js<br/>Host 插件"]
  H -->|"读写"| D["DSH_HOME 侧车<br/>绑定 / 策略 / 缓存 / 日志"]
  H -->|"工具 / hooks / 命令"| P["pctx.py 确定性 CLI"]
  P --> S["AgentHub Seed<br/>规范 / 模板 / 适配器"]
  P --> R["projects/{id}<br/>项目资料 / 经验 / 证据"]
  H -->|"静态索引 / Release 资产"| G["GitHub Releases"]
  H -->|"仅 curator / AI 优化"| L["DSH 当前配置的 LLM"]
```

- `index.js`：Host 侧入口。注册工具、提示注入、自动召回/沉淀 hooks、`/agenthub` 命令与 HTTP 路由；负责 Seed/插件版本管理、Python 自动发现、ZIP 安全解压、侧车读写。
- `client.js`：Web Client。React 页面（概览 / 知识 / 设置）与样式；只通过 Host 路由读写数据，不直接持有 Hub 文件。
- `cordis.patch.yml`：DSH bundle 声明和默认配置；**不要**写死 `python: py` 等平台专属值。
- `scripts/`、`.github/workflows/release.yml`：发布工具；运行时不依赖这些脚本。

**硬规则：**

- 项目数据只写 Hub 的 `projects/<id>/`；插件侧车只写 `DSH_HOME`。
- 不内嵌 Seed；不写死用户目录、机器路径、账号或具体项目。
- 不覆盖非空目标目录；迁移只复制，不动旧 Hub。
- API 返回值、日志、错误信息不得泄露 token/密码；日志不记录知识正文。

## 2. 关键流程

### 插件加载

`apply(ctx, rawConfig)` → `normalizeConfig` → `applyHubBinding` → 注册 tools / prompt / hooks / client routes / commands。

- Hub 优先级：`AGENTHUB_HOME` > `agenthub.json` > 配置 `hubPath`。
- 绑定文件里的 Hub 路径指向另一台设备且不存在时：若配置中的 `hubPath` 存在则回退，并留 `binding.stalePath`；否则在状态中返回明确的“目录不存在/可能来自另一台设备”消息。
- `pctxPath` 默认 `<hub>/tools/pctx/pctx.py`；旧设备路径不存在时会回退到默认位置。

### Python runtime

`pctx` 是 Python 3.9+ + PyYAML 程序，插件不打包 Python。`resolvePythonRuntime(config)` 按以下顺序探测候选：

1. `AGENTHUB_PYTHON`
2. 插件配置 `python`（`pythonArgs` 只与显式配置配对）
3. DSH 自带 runtime：`%DSH_HOME%/dsh-runtimes/*/dependencies/python/`（Windows `python.exe`；POSIX `bin/python3` / `bin/python`）
4. Windows `py -3`
5. PATH 中的 `python3`、`python`

每个候选执行 `import sys, yaml` 探针；要求 Python ≥3.9。成功缓存 10 分钟，失败缓存 15 秒。全部失败时返回可操作错误（候选 + `pip install pyyaml` 建议），`hostHubInfo` 标记 `compat=runtime_error`、`compatible=false`。

**注意：** `hostHubInfo` 不能再把“capabilities 命令执行失败”简单当作旧版兼容；执行失败（且不是旧版缺少 capabilities 的情况）标记 `pctx_error`，防止 Python 缺失被伪装成“兼容”。

### 运行环境依赖

- Seed ZIP 解压由 `extractZipBuffer` 完成，只用 Node 内置 `zlib`；校验 CRC、解压大小、条目数、路径穿越、符号链接。不要重新引入 `tar`/PowerShell 依赖。
- `git` 仅用于可选 GitHub 凭据助手；缺失不影响公共 release-index 读取。
- 版本发现优先静态 `release-index.json`（raw → master → jsDelivr）；缓存到 `agenthub-release-cache.json`；GitHub API 只作最后回退。
- 安装 Seed 优先 Release 资产（SHA256 校验），失败时回退 codeload tag 源码归档，并校验解压后的版本/契约。

## 3. 本地数据和日志

侧车文件均在 `DSH_HOME`：

| 文件 | 用途 | 写入 |
|---|---|---|
| `agenthub.json` | 当前 Hub 绑定与 release 元数据 | 原子写 + `.bak` |
| `agenthub-workspaces.json` | 工作区路径 → 项目手动别名 | 原子写 + `.bak` |
| `agenthub-sessions.json` | 每会话知识沉淀策略/结果 | 原子写 + `.bak` |
| `agenthub-release-cache.json` | 静态版本索引缓存 | 原子写（无备份） |
| `agenthub.log` / `.1` | 插件运行日志 / 上一份轮转日志 | 追加、2 MB 轮转、UTF-8 BOM |

- `writeJsonFileAtomicSync`：同目录临时文件 + rename；上一份有效 JSON 保留为 `<file>.bak`。主文件损坏时 `readJsonFileWithBackupSync` 尝试 `.bak` 并记录日志。
- 日志字段先脱敏 token/Bearer/password/secret，再将用户主目录替换为 `~`，最后单行写入；单字段上限 4000 字符。
- 子进程 stdout/stderr 以字节读取：严格 UTF-8 → GB18030 → GBK → Windows-1252；识别 UTF-16 BOM。这用于避免 Python/系统中文错误乱码。
- 不要绕过 `appendPluginLog` 直接写 `agenthub.log`，否则 BOM/脱敏/轮转规则会被破坏。

## 4. 配置参考

默认配置在 `index.js` 的 `DEFAULTS`，bundle 默认值在 `cordis.patch.yml`。

| 配置 | 默认 | 说明 |
|---|---|---|
| `hubPath` | `~/Documents/AgentHub` | 绑定文件/环境变量缺失时的 Hub 根 |
| `pctxPath` | `<hubPath>/tools/pctx/pctx.py` | pctx 脚本；失效时回退 hub 内默认位置 |
| `python` / `pythonArgs` | 自动 / `[]` | 可选解释器覆盖；`AGENTHUB_PYTHON` 优先 |
| `promptInjection` | `true` | 每 agent 注入项目上下文 |
| `tools` | `true` | 注册 5 个 `agenthub_*` 工具 |
| `maxRecall` | `8` | `agenthub_recall` 默认条数 |
| `autoRecall` | `true` | 每用户消息自动召回 |
| `autoRecallLimit` | `3` | 自动注入最多条数 |
| `autoRecallSnippet` | `300` | 每条片段字符数 |
| `autoRecallTimeoutMs` | `6000` | pctx 超时 |
| `autoRecallMinScore` | `4` | 自动注入最低分 |
| `autoRecallQueryTerms` | `12` | 查询词上限（英文 token + 中文 bigram） |
| `autoCapture` | `true` | 每轮末尾询问/排队沉淀 |
| `autoCaptureTimeoutMs` | `8000` | 兼容保留 |
| `curator` | `true` | 自动运行 LLM curator |
| `curatorDelayMs` | `8000` | 结束后延迟 |
| `curatorBatch` | `3` | 每次队列文件数上限 |
| `curatorTimeoutMs` | `45000` | LLM 调用超时 |
| `curatorMaxEntries` | `2` | 一次最多生成候选 |
| `client` | `true` | Web 路由、页面、`/agenthub` |
| `officialSeedRepo` | `inner-purity/AgentHub-Seed` | Seed 官方仓库 |
| `officialPluginRepo` | `inner-purity/dsh-agenthub` | 插件官方仓库 |
| `seedSources` | legacy | 仅兼容 `hub-init`；Settings 不显示旧远程 ZIP 向导 |

## 5. Host 接口与 hooks

### 工具

`agenthub_context`、`agenthub_recall`、`agenthub_remember`、`agenthub_bootstrap`、`agenthub_curate`。

### Web Client 路由

`POST /api/dsh-agenthub/{...}`：

- 状态/项目：`state`、`validate`、`card`、`recall`、`review`、`workspace-bind`、`model-options`；
- 知识：`knowledge-action`、`knowledge-create`、`knowledge-edit`、`knowledge-assist`；
- Hub/Seed：`hub-state`、`hub-bind`、`seed-releases`、`seed-install-release`、`plugin-releases`、`bootstrap`；`hub-init` 仅为兼容保留；
- 会话：`turn-kb-state`、`turn-kb-action`。

路由统一返回 `{ok:true,result}` 或 `{ok:false,message}`；失败写 `agenthub.log` 后返回 400。

### hooks

- `agent/pre-step`：只召回 verified 经验，高于阈值才注入；注入消息带 `source.kind='agenthub-recall'`。
- `agent/turn-stopping`：按会话策略处理 top-level 轮次；`ask` 只在内存暂存待确认内容，确认前不写队列；`auto` 写 `curation-queue` 并调度 curator；`off` 丢弃。
- curator 只生成 `candidate`；不覆盖已有知识。

### Client 设置页

- 当前 Hub：路径、Seed/pctx 版本、运行环境（来源/Python/PyYAML/解释器路径）、绑定来源、旧路径告警。
- 切换到已有 Seed：输入路径与“校验并绑定”同区；明确不复制/移动/删除文件。
- 安装新 Seed：仓库输入有官方默认提示和“使用官方地址”按钮；输入留空按官方仓库读取；安装目录留空默认 `~/AgentHub-Seeds/v<version>`；迁移 projects 默认勾选并展示复制后果；按钮为“安装并切换”。
- DSH 插件版本：共享相同官方默认/恢复逻辑；只给 zip/Release 链接，不自动替换插件。
- 版本列表：Host 和 Client 都按语义版本降序排序（正式版高于预发布）；列表 `.ah-release-list` 最大高度 420px、内部纵向滚动。**实测仅给 raw 分支 URL 加 `ts` 不能避开 GitHub CDN 缓存**：每次读取先通过 `git ls-remote` 取 `main` 当前 commit，再读取 commit-addressed 的 `raw.githubusercontent.com/.../<sha>/release-index.json`；git 不可用/失败时用 GitHub Contents API（最新），最后才回退 branch raw/jsDelivr。响应带 `indexUpdatedAt` 供 UI 显示索引新鲜度。

## 6. Seed / 插件兼容和发布流程

**兼容依据：** `seed.json` 的 `contractVersion` + `features`；插件常量 `MIN_SUPPORTED_CONTRACT`/`MAX_SUPPORTED_CONTRACT` 声明范围（当前 1..2）。`seedVersion`/`pluginVersion` 是发布选择号，不用于硬编码一对一配对。

**修改插件后发布：**

1. 更新 `package.json.version`、`index.js` 的 `PLUGIN_VERSION`、`README.md` 顶部版本（如页面有版本引用）。
2. `node --check index.js`、`node --check client.js`。
3. 用 Python 运行 `scripts/package_plugin_release.py --check-tag dsh-v<version>`，检查 zip/manifest/SHA256。
4. 提交 `main`，创建 annotated tag `dsh-v<version>` 并推送。
5. 等 `.github/workflows/release.yml`：build → GitHub Release → `update_release_index.py` 合并 `release-index.json` 并 push main。
6. 用 GitHub API/Release 页面确认资产与 index；不要移动已发布 tag；需要修复时升新补丁版本。
7. 验证：真实 DSH reload、Seed/插件列表、安装 seed、日志、备份。详细历史验证见仓库 Release 记录。

**修改 Seed 核心后：** 同步更新 Seed 的 `seed.json`、`README.md`/`DEVELOPMENT.md` 对应内容与版本记录；若契约变化还要改插件支持范围和 `minPluginVersion`。本插件的 Seed 维护入口是 [Seed DEVELOPMENT](https://github.com/inner-purity/AgentHub-Seed/blob/main/DEVELOPMENT.md) 与 [Seed MAINTAINING](https://github.com/inner-purity/AgentHub-Seed/blob/main/MAINTAINING.md)。

## 7. 维护注意点

- **跨设备**：任何新路径/命令需用 `os.homedir()`/`DSH_HOME` 或绑定数据；不要写死盘符。平台差异用 `process.platform`；路径大小写折叠仅 Windows。
- **Python**：不要移除自动发现或再次写死 `python: py`；新增候选要在探针中验证 `import yaml`。需要全局依赖时优先在 DSH 自带 runtime 中解决。
- **文件写入**：所有侧车用原子写；不要直接 `writeFileSync` 覆盖 JSON。日志用 `appendPluginLog`。
- **安装安全**：不要恢复 `tar`/PowerShell 解压，不要关闭 ZIP 路径穿越/符号链接/CRC 校验，不要覆盖非空目标目录。
- **网络**：保持静态 release-index 优先；API 只作兼容回退；私有仓库设置 token 前先考虑安全存储。
- **UI 文案**：区分“已有 Seed（只绑定）”与“安装新 Seed（下载新版本并切换）”；不要混淆“复制 projects”与“移动旧 Hub”。
- **错误提示**：用户可理解的原因 + 下一步；不要只抛 `pctx failed`/`python`。
- **测试**：改 Host 后用隔离 `DSH_HOME` 和临时目标做 harness；改 UI 后至少 `node --check` 并在 DSH reload 后走一次 Settings。
- **自升级边界**：插件只列出版本和下载链接，不自行替换；不自动原地迁移 Seed。
- **日志**：不要写 prompt/知识正文/完整 token；轮转旧文件 `agenthub.log.1` 可能保留旧格式但只保留一代。

## 8. 常见问题

| 现象 | 处理 |
|---|---|
| `运行环境异常`，提示无 Python/PyYAML | 检查 `agenthub.log` 与 Settings 运行环境；确认 DSH runtime 存在；设置 `AGENTHUB_PYTHON` 或 `python`；安装提示给 `<python> -m pip install pyyaml` |
| `compat=runtime_error` / `pctx_error` | 不要当作兼容旧版；看 `hub.message` 与日志；修 Python 或 pctx 后重试 |
| 绑定路径来自旧设备 | Settings 顶部会显示旧路径；用“校验并绑定”重新保存本机 Seed 目录 |
| 版本列表读不到 | 检查日志的 route 失败；静态索引 raw/jsDelivr 是否可达；本地 `agenthub-release-cache.json` 是否有旧缓存 |
| Release 资产下载失败 | 自动回退 codeload tag 源码归档；记录 `installSource=tag-archive` |
| 日志看起来乱码 | 新日志 UTF-8 BOM；旧 `.1` 用 `Get-Content -Encoding UTF8`；检查子进程编码回退是否被删改 |
| 非空目标目录报错 | 设计如此：不覆盖已有目录；换空目录或新目录，旧 Hub 仍保留 |

## 9. 相关链接

- [README.md](README.md)：GitHub 展示页与用户安装/使用
- [AgentHub Seed](https://github.com/inner-purity/AgentHub-Seed)
- [AgentHub Seed README](https://github.com/inner-purity/AgentHub-Seed/blob/main/README.md)
- [AgentHub Seed DEVELOPMENT](https://github.com/inner-purity/AgentHub-Seed/blob/main/DEVELOPMENT.md)
- [AgentHub Seed MAINTAINING](https://github.com/inner-purity/AgentHub-Seed/blob/main/MAINTAINING.md)
- [dsh-agenthub Releases](https://github.com/inner-purity/dsh-agenthub/releases)

## License

当前仓库尚未声明许可证；对外分发前请先确认并补充 `LICENSE`。
