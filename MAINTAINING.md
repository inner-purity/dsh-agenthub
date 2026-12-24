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
| `agenthub-sessions.json` | 每会话旧沉淀策略 / 会话总结游标与摘要 | 原子写 + `.bak` |
| `agenthub-settings.json` | 定时整理周期 `reconcileIntervalHours`（0/6/12/24/168）与上次计划时间 | 原子写 + `.bak` |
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
| `autoCapture` | `true` | legacy；`apply()` 已完全不安装逐轮自动沉淀（旧 `policy: auto` 也不再写） |
| `autoCaptureTimeoutMs` | `8000` | 兼容保留 |
| `curator` | `true` | legacy；旧逐轮队列/curator 已退役（工具也不注册） |
| `curatorDelayMs` | `8000` | 结束后延迟 |
| `curatorBatch` | `3` | 每次队列文件数上限 |
| `curatorTimeoutMs` | `45000` | LLM 调用超时 |
| `curatorMaxEntries` | `2` | 一次最多生成候选 |
| `sessionSummary` | `true` | 显示会话末尾的总结卡片 |
| `sessionSummaryMaxChars` | `52000` | 提炼前字符预算；超出先分块压缩 |
| `sessionSummaryTimeoutMs` | `120000` | 单次模型调用超时 |
| `sessionSummaryMaxPoints` | `3` | 单次最多经验点；prompt 优先把同一主题合并为 1 条，只有互不相关的主题才拆分 |
| `reconcile` | `true` | 会话总结确认后异步整理 |
| `reconcileDelayMs` | `6000` | 触发后延迟 |
| `reconcileBatch` | `2` | 每轮处理的候选数 |
| `reconcileProposalBatch` | `2` | 每轮处理的跨项目提案数 |
| `reconcileTimeoutMs` | `60000` | 入库对账模型调用超时 |
| `reconcileMaxOps` | `12` | 单个新条目/候选最多应用的 ops 数 |
| `knowledgeReview` | `true` | 已入库 verified 知识整理开关（也是定时检查开关） |
| `knowledgeReviewMaxChars` | `30000` | 单批送模型的 verified 条目字符预算（优先最久未整理） |
| `knowledgeReviewMaxEntries` | `30` | 单批最多条目数 |
| `knowledgeReviewMaxOps` | `18` | 单次知识整理最多应用 ops |
| `knowledgeReviewTimeoutMs` | `180000` | 知识整理模型调用超时 |
| `client` | `true` | Web 路由、页面、`/agenthub` |
| `officialSeedRepo` | `inner-purity/AgentHub-Seed` | Seed 官方仓库 |
| `officialPluginRepo` | `inner-purity/dsh-agenthub` | 插件官方仓库 |
| `seedSources` | legacy | 仅兼容 `hub-init`；Settings 不显示旧远程 ZIP 向导 |

## 5. Host 接口与 hooks

### 工具

注册的工具：`agenthub_context`、`agenthub_recall`（默认包含直接邻居的 shared 条目，返回 `origin/shared/topics`）、`agenthub_bootstrap`。

**已退役、不再注册**：`agenthub_remember`、`agenthub_curate`（定义仍留在 `makeTools` 里仅供兼容/测试；`installTools` 通过 `RETIRED_TOOL_NAMES` 过滤）。原因：DSH 助手曾在普通回合自行调用 remember，与用户点击会话总结卡片形成两条并行、重复的沉淀线；现在**唯一自动写入入口是用户确认的会话总结**（确认即 verified），再加 AgentHub 页面人工编辑。不要在 project prompt 或工具列表里重新加入它们。

### Web Client 路由

`POST /api/dsh-agenthub/{...}`：

- 状态/项目：`state`、`validate`、`card`、`recall`、`review`、`workspace-bind`、`model-options`；
- 知识：`knowledge-action`（新增 `review`）、`knowledge-create`、`knowledge-edit`、`knowledge-assist`；
- 会话总结：`session-summary-state`、`session-summary-start`、`session-summary-confirm`、`session-summary-discard`；
- 入库对账（reconcile，历史命名；会话确认/提案自动触发）：`reconcile-status`、`reconcile-now`、`reconcile-set-schedule`（Settings 已不再调用它们做“知识自动整理”）；
- 知识自动整理（已入库 verified 知识）：`knowledge-review-status`、`knowledge-review-now`、`knowledge-review-set-schedule`；
- 跨项目共享：`sharing-get`、`sharing-toggle`；
- Hub/Seed：`hub-state`、`hub-bind`、`seed-releases`、`seed-install-release`、`plugin-releases`、`bootstrap`；`hub-init` 仅为兼容保留；
- 旧版逐轮沉淀：`turn-kb-state`、`turn-kb-action`。

路由统一返回 `{ok:true,result}` 或 `{ok:false,message}`；失败写 `agenthub.log` 后返回 400。

### hooks

- `agent/pre-step`：只召回 verified 经验，高于阈值才注入；仅当 `hubInfo.features` 含 `knowledge.recall.shared` 时才加 `--include-shared`（本项目优先，直接邻居只读）；注入消息带 `source.kind='agenthub-recall'`，并标明来源与优先级规则。
- `agent/turn-stopping`：旧版逐轮自动沉淀/curator 已**整体退役**，`apply()` 不再调用 `installAutoCapture`（即使某会话尾车还保留 `policy: auto` 也不会自动写）；唯一自动沉淀入口是用户确认的会话级总结。旧的 `turn-kb-*` 路由与 `curation-queue` 仅留作历史兼容，没有 UI 入口，不应恢复自动调度。
- `agenthub_remember` / `agenthub_curate` 工具已从注册表移除（见上节）；旧 curator 只生成 `candidate` 的逻辑不属于正常流程。

### 会话级总结与整理链路（v0.6，改这里前先读）

- 会话读取使用 DSH 的 `sessionQuery.readSession(sessionId)`：快照含 `session` header（`cwd`/origin）与 `events`。`buildSessionTranscript` 按 `turn/start`、`user/message`（只取 `source.kind === 'user'`）、`assistant/message` 组装；**每轮只保留最后一条 assistant 文本**，中间工具往返不入总结上下文；每条消息截断（user 2600 / assistant 5200 字）。
- 路由来自 `curatorRoute(agent)` → 事件里的 `request/context` 或 `request/header` → `lastModelRoute` 回退。模型调用统一走 `callModelText`。
- 超长时 `compressTranscriptForSummary` 先分块压缩（每块约 14k 字，单轮最多 16 块，2 轮），再 `SESSION_SUMMARY_SYSTEM` 提炼 JSON。输出经过 `normalizeSummaryPoint` 校验。
- **粒度与风格约束（0.6.1）**：`SESSION_SUMMARY_SYSTEM` 要求先把同一主题合并为 1 条（默认上限 `sessionSummaryMaxPoints = 3`），标题 ≤40 字符；`triggers` 2-5 个短词、`topics` 1-3 个高层标签且互不重复。`normalizeSummaryPoint` 用 `compactAiTitle`（去项目前缀、去日期/来源括号、冒号前主句优先、48 字符硬上限）与 `normalizeAiTags`（topics 小写去重≤3；triggers 去除项目名、与 topics 重复、大小写/空格-连字符变体近重复、≤5）兜底。已退役的 `agenthub_remember` 内部实现仍使用同一组 helper（仅测试用）；`cleanReconcileFields` 对整理器 update/propose 的 title/triggers/topics 也套用，防止自动整理把旧条目标题/标签又改长。调 prompt 时不要放宽这些上限，否则用户会看到条目膨胀。
- 预览草稿只存在 host 内存 `sessionSummaryDrafts`，按 token 校验；确认前不写文件。确认“全部入库”时逐条 `pctx remember --status candidate --allow-duplicate`（`--topics/--visibility/--origin/--source`）后**立即 `pctx promote --by user`** → `verified`（`verified_by=user`）。用户已在前端确认过，因此不再把条目丢回 candidate inbox 让用户在 AgentHub 页点击“通过沉淀”。只有全部成功写入/提升后才推进游标并 `enqueueReconcileItems` + `scheduleReconcile`；后台整理只做对账（update/supersede/link 等），不产生第二份总结。
- 会话游标在 `agenthub-sessions.json` 的 `sessions[<id>].summary = {lastSeq,lastTurn,entryIds,summaryText,updatedAt,mode}`。`pendingNew` = 当前会话最后 seq > `lastSeq`。不要直接把 outcoms 的 `lastTurn` 当总结游标。
- 入库对账（reconcile；只处理新条目/提案，不是 knowledge-review）：队列 `projects/<id>/cache/reconcile-queue.json`，跨项目提案 `cache/reconcile-proposals.json`，日志 `knowledge/stats/reconcile.jsonl`。`runReconcileForProject` 先处理提案（不改写不属主条目），再逐候选 `recall --include-shared` 取相关项、`RECONCILE_SYSTEM` 产出 ops，由 `applyReconcileOps` 校验并应用：
  - `update` 只能落在 `origin == 当前项目` 的条目；`supersede/stale/link/conflict` 同样只允许写本项目的条目。
  - 跨项目条目只能 `propose`（目标项目必须是 sharing 中当前项目的直接邻居），由属主项目处理。**不要放开这条**，否则会绕过共享读权限与桥接泄漏约束。
  - `pctx edit --by ai` 对 verified 条目自动 `needs_review: true` 并归档旧版到 `knowledge/history/<id>/`；`pctx review` 清除。
  - ops 有数量上限；模型失败/非 JSON 时不从队列移除，避免丢候选；成功后移出队列。调度链仅在本次有进展时才继续，避免失败风暴。
- 入库对账（reconcile）没有独立定时器：它由会话确认/提案自动触发；`installReconcileScheduler` 不再安装（`knowledgeReview=true` 时由新 scheduler 的 boot 调用 `catchUpReconcile` 补跑遗留队列）。旧 `reconcile-status/now/set-schedule` 路由只作历史兼容。

### 已入库知识整理（knowledge-review；插件 0.6.2 / Seed 0.7.2 发布）

- **语义**：这是用户说的「知识自动整理」——作用于 `knowledge/entries` 中 `status=verified` 的已入库条目，做反思 / 知识库内校验 / 融合 / 沉淀主题总纲；**不是** inbox 候选的入库对账。定时整理、Settings「立即触发一次整理/立即整理」、`/agenthub organize` 全部走本节。
- **读取与选批**：`readVerifiedEntriesForProject` 列出 entries 文件并逐条 `pctx get`，只保留 verified（candidate/stale/superseded 不动）。`selectKnowledgeReviewBatch` 按 `reviewedAt` 最久未整理优先，受 `knowledgeReviewMaxChars` / `knowledgeReviewMaxEntries` 限制；输入可能只是全库一批，prompt 会声明只准引用本批 id。状态文件 `cache/knowledge-review-state.json`：`{lastRunAt,lastReflection,lastStats,reviewedAt}`；日志 `knowledge/stats/organize.jsonl`。
- **模型**：`KNOWLEDGE_REVIEW_SYSTEM` + `buildKnowledgeReviewPrompt`；输入为 verified 条目的 JSON（id/title/kind/confidence/revision/topics/triggers/related/conflict_with/needs_review/body）。输出 `{reflection, ops}`；ops 复用 `applyReconcileOps`（options `{maxOps:knowledgeReviewMaxOps, allowCreateIndex:true}`）。
- **ops**：`update`（合并/综合正文、压成更高层主题经验；verified 修改保留历史/revision+1/待复核）、`supersede`（被并条目 → keep）、`link`、`conflict`、`stale`；知识整理专用 `create`：只能新建 `kind=index` 的主题总纲，sourceIds 必须为本项目 verified id（最多 2 篇/轮）；用 `pctx remember --status verified --needs-review --source auto:knowledge-organize --source from-entry:<id> ...` 写入（需要 Seed feature `knowledge.review-pending-create`）。private 来源强制总纲 private；confidence 不高于最低来源 confidence。所有 AI 改动都会停留在待复核，不删除任何条目；冲突不裁决。
- **容错**：模型失败/非 JSON 返回 `{ok:false}`，不写 `reviewedAt`/lastRunAt；ops 级错误累计到 `result.errors` 并写 journal；per-project `knowledgeReviewLocks` 防重入。没有 verified 条目直接 skipped，不调模型。
- **定时/立即**：`installKnowledgeReviewScheduler` 在 boot（延迟 `reconcileDelayMs`）与 30 分钟 tick 检查 `knowledgeReviewIntervalHours`(0/6/12/24/168) + `lastKnowledgeReviewAt`；到期则 `runKnowledgeReviewDueProjects` 顺序跑所有项目。新 key 缺失时用旧 `reconcileIntervalHours` / `lastScheduledAt` 一次性迁移回退。`hostKnowledgeReviewSetSchedule` 写新 key，并重置 `lastKnowledgeReviewAt=now`（下一次到期再跑）；`hostKnowledgeReviewNow(project)` 只整理该项目（`hostKnowledgeReviewStatus` 提供每个项目 verified/indexes/needsReview/lastRunAt/lastReflection/lastStats）。Client 的全局「立即触发一次整理」遍历所有 `verified>0` 的项目调用 `knowledge-review-now`，不改定时设置；没有 verified 时只提示不调模型；模型路由优先设置中已保存的 `assistModel`，host 回退 `lastModelRoute`。
- **已发布包仍是旧版**：Seed/插件当前版本号不 bump（按发布授权规则）；本地 pctx 已加 `--needs-review/--review-note`、feature `knowledge.review-pending-create`。发布时记得同步规格、版本记录与 release。

### Client 设置页

- 当前 Hub：路径、Seed/pctx 版本、运行环境（来源/Python/PyYAML/解释器路径）、绑定来源、旧路径告警。
- 切换到已有 Seed：输入路径与“校验并绑定”同区；明确不复制/移动/删除文件。
- 安装新 Seed：仓库输入有官方默认提示和“使用官方地址”按钮；输入留空按官方仓库读取；安装目录留空默认 `~/AgentHub-Seeds/v<version>`；迁移 projects 默认勾选并展示复制后果；按钮为“安装并切换”。
- DSH 插件版本：共享相同官方默认/恢复逻辑；只给 zip/Release 链接，不自动替换插件。
- 知识自动整理（已入库知识）：标题显示已入库 verified 总数、主题总纲篇数、待复核数；标题行有「立即触发一次整理」（对全部有 verified 的项目依次做一次知识整理，不改定时设置）与定时周期下拉（关闭 / 6 / 12 / 24 / 168 小时）；下方每个项目行显示 `已验证 N 条 · 主题总纲 M 篇 · 待复核 K · 上次整理时间`、上次反思摘要与自己的「立即整理」按钮（verified 0 时置灰）。模型路由优先级见上文；无路由报错；无 verified 时全局按钮提示无可整理，不调用模型；成功后 `setTick` 刷新状态。它不再显示候选/提案待整理计数。
- 跨项目知识共享：对 Hub 中所有项目显示勾选矩阵；勾选调用 `sharing-toggle`（`pctx sharing --link/--unlink`）。关系对称；未在 `sharing.yaml` 中的项目不可见。`sharing-get` 的 `issues` 会显示未知项目等校验问题。
- 知识页：候选/已验证条目显示 `origin`、`topics`、`needs_review`；待复核的 verified 条目有“标记已复核”按钮（走 `knowledge-action action=review`）。召回结果带“本项目/共享自 X”标签和优先级说明。编辑器可编辑 `topics` 与 `visibility`。
- 版本列表：Host 和 Client 都按语义版本降序排序（正式版高于预发布）；列表 `.ah-release-list` 最大高度 420px、内部纵向滚动。**实测仅给 raw 分支 URL 加 `ts` 不能避开 GitHub CDN 缓存**：每次读取先通过 `git ls-remote` 取 `main` 当前 commit，再读取 commit-addressed 的 `raw.githubusercontent.com/.../<sha>/release-index.json`；git 不可用/失败时用 GitHub Contents API（最新），最后才回退 branch raw/jsDelivr。响应带 `indexUpdatedAt` 供 UI 显示索引新鲜度。

## 6. Seed / 插件兼容和发布流程

> **发布授权（用户要求，2026-12-21）：改完 ≠ 发布。** 平时修 bug、加功能、改文档后只做本地改动与验证（可本地 commit）；**不要自行升 `package.json.version` / `PLUGIN_VERSION`、打 tag、push main、触发 GitHub Release 或更新 `release-index.json`**。只有用户明确说“发布 / 发版 / 推送 / Release”时才执行下面的发布流程；“优化 / 修复 / 继续 / 开始”都不算发布授权。如认为需要发布，先询问用户。

**兼容依据：** `seed.json` 的 `contractVersion` + `features`；插件常量 `MIN_SUPPORTED_CONTRACT`/`MAX_SUPPORTED_CONTRACT` 声明范围（当前 1..2）。`seedVersion`/`pluginVersion` 是发布选择号，不用于硬编码一对一配对。

**发布流程（仅在用户明确要求发布时执行）：**

0. 先确认用户已明确要求发布；未发布期间版本号保持上一个已发布版本，不要提前 bump 或追加版本记录。
1. 更新 `package.json.version`、`index.js` 的 `PLUGIN_VERSION`、`README.md`（如有版本引用）；Seed 同步把「未发布变更」整理为版本记录并升版本。
2. `node --check index.js`、`node --check client.js`。
3. 用 Python 运行 `scripts/package_plugin_release.py --check-tag dsh-v<version>`，检查 zip/manifest/SHA256。
4. 提交 `main`，创建 annotated tag `dsh-v<version>` 并推送（Seed 同理 `seed-v<version>`）。
5. 等 `.github/workflows/release.yml`：build → GitHub Release → `update_release_index.py` 合并 `release-index.json` 并 push main。
6. 用 GitHub API/Release 页面确认资产与 index；不要移动已发布 tag；需要修复时升新补丁版本。
7. 验证：真实 DSH reload、Seed/插件列表、安装 seed、日志、备份。详细历史验证见仓库 Release 记录。

**修改 Seed 核心后：** 日常改动更新 Seed 的 `specs`/`README`/`DEVELOPMENT` 等受影响的章节，并把摘要记入 `DEVELOPMENT.md`「未发布变更」；**不要自行升版本或发布**。用户明确要求发布时，再同步 `seed.json` 版本、版本记录；若契约变化还要改插件支持范围和 `minPluginVersion`。本插件的 Seed 维护入口是 [Seed DEVELOPMENT](https://github.com/inner-purity/AgentHub-Seed/blob/main/DEVELOPMENT.md) 与 [Seed MAINTAINING](https://github.com/inner-purity/AgentHub-Seed/blob/main/MAINTAINING.md)。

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
- **会话总结**：`session-summary-start` 必须用新鲜快照（绕过缓存）并独占 busy 锁；确认时必须校验 draft token 与 sessionId；不要绕过预览直接写库。提醒：删除/修改 `agenthub-sessions.json` 里的 summary 会让卡片重新变成“未总结”，是预期（游标丢了）。
- **知识计数必须按 status 统计（2026-12-24 修复）**：`entries/` 同时存放 verified / stale / superseded 文件，不能把 entries 目录 `.md` 文件数当“已验证”。`knowledgeCounts(pdir)` 解析每个文件 frontmatter 的 `status` / `kind` / `needs_review`，返回 `verified`（仅 status=verified）、`candidate`（仅 inbox status=candidate）、`stale`、`superseded`、`indexes`、`needsReview`；`inspectKnowledgeEntryCounts` 同口径。UI 顶部/项目卡用 `state.knowledge`，审阅列表用 `review`（hostRecall status=verified）；两者应一致（例如 E187 是 verified 19 / stale 1 / superseded 2，不是 22）。改动计数逻辑时请加 harness `knowledgeCounts === review list length` 断言。
- **入库对账 / 知识整理与所有权**：跨项目条目只能 `propose`，不可直接 edit/supersede/stale/conflict；`update` 必须先校验 `origin === 当前项目`。所有 AI 修订必须走 `pctx edit --by ai` 以保留历史并设置 `needs_review`；不要直接写 markdown 覆盖。入库对账失败要保留队列，不要丢候选；知识整理失败不写 reviewedAt，可重试。`knowledge-review` 的 `create` 只允许 `kind=index`、sourceIds 必须是本批/本项目 verified 条目，`allowCreateIndex` 只能在知识整理时传。
- **共享关系**：`sharing.yaml` 是 Hub 根目录用户数据，对称、不可传递；读取关系只信任 pctx（不要缓存跨重启）。Seed 打包必须排除 `sharing.yaml`。跨项目召回（含自动注入）只有在 `knowledge.recall.shared` 特性存在时才启用。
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

本项目采用 [MIT License](LICENSE)。
