# dsh-agenthub

AgentHub bridge for DeepSeek Harness (Host + Web Client, v0.5.5).

The local AgentHub owns all data, rules and the `pctx` CLI. This plugin is a thin adapter. It does **not** bundle a Seed.

## Hub binding and Seed versions (v0.5)

- Binding file: `%DSH_HOME%/agenthub.json` (DSH_HOME defaults to `%USERPROFILE%/.dsh`), e.g. `{"hubPath":"C:/path/to/AgentHub"}`. Any folder chosen by the user can be bound.
- Priority: `AGENTHUB_HOME` env > binding file > plugin row `hubPath` (default `~/Documents/AgentHub`). `pctxPath` is derived from the chosen hub unless explicitly configured.
- The AgentHub page has a **current Hub** summary, a **切换到已有 Seed** panel (the path input is the existing Seed root containing `seed.json` / `hub.yaml`; **校验并绑定** validates it, writes `hubPath`, and switches the current Hub — it never downloads, copies, moves, or deletes files), and an **安装新 Seed (GitHub Releases)** panel for installing another version into a new directory and switching to it.
- `seedSources` config is legacy `[{id,label,url}]` / `{github,{label,url},gitee}` data; the Settings page no longer exposes the old remote ZIP wizard, and the `hub-init` host route remains only for compatibility. Remote installs use the versioned release manager instead.
- Compatibility: `seed.json` has `seedVersion` / `contractVersion` / `minPluginVersion` / `features`; the plugin reads `pctx capabilities --json`. Supported contract range is `1..2`. Newer contract → refuse bind/init and ask to upgrade plugin; legacy (no manifest/no capabilities) → basic compat mode and auto-recall fallback; review UI hidden unless `knowledge.review` capability exists. Unknown file layouts are not parsed.
- Binding never copies or moves user data. A Release install creates a new version directory; the `projects/` migration checkbox is on by default and copies the current Hub's `projects/` to the new directory while leaving the old Hub untouched. In-place Seed migration is not implemented.

## Dynamic binding in code

`apply()` calls `applyHubBinding(config)` before installing tools/hooks. Binding changes update the shared `config.hubPath/pctxPath` at runtime, write the binding file, and clear curator timers/locks; all pctx calls already pass `--hub <hubPath>`. A failed bind (invalid seed or unsupported contract) leaves the previous config and binding unchanged.

## Tools

| Tool | Reads / writes | Purpose |
|---|---|---|
| `agenthub_context` | read-only | manifest, card, entry skill, knowledge counts |
| `agenthub_recall` | read-only | recall `knowledge/{entries,inbox}` by keywords (status shown) |
| `agenthub_remember` | writes one file | write a lesson; candidate by default, verified only when confirmed/tested |
| `agenthub_bootstrap` | writes project package + adapters | `pctx new` for cwd after user asks |
| `agenthub_curate` | writes candidates via LLM curator | immediately drain `cache/curation-queue` (normal auto-run after a turn) |

Knowledge lifecycle is on the `pctx` CLI: `remember` has near-duplicate blocking (`--allow-duplicate` to force), `recall` defaults to verified+candidate only (`--min-score`, `--status`), plus `promote`, `reject`, `stale`, `merge`.

## Web Client / `/agenthub` command

- Full-height two-pane workspace: fixed project rail on the left (workspace selector, project list with verified/candidate counts, Hub/Seed status, connect button) and an independently scrolling content area on the right with three focused tabs: **概览 / 知识 / 设置**.
- Overview: selected project header, three stat cards (verified / candidate / queued), primary actions (view card, validate, review, recall), project info grid, conditional card/validation previews.
- Knowledge: sub-tabs **审阅 / 经验召回**. Filters: a **title search** (case-insensitive substring over candidate/verified/recall titles) and a **searchable tag picker** replacing the native select. The tag picker lists all tags on focus, filters by substring first and then by an in-order fuzzy fallback (`etp` → `EtherCATPLC`), supports Enter to choose the first match and Esc to close, highlights the active tag, and includes 全部标签. Title + tag filters are AND-combined and reset pagination. Pagination is 4 items per page. Review cards show a 2-line body preview plus confidence/kind/id and **通过沉淀 / 合并到所选 / 拒绝**; full body and source are in “查看完整正文与来源”. Verified items show title/tags/a 2-line preview and are **collapsed per entry**; expand “展开全部内容与来源” at the bottom to read the full body + source. They offer **编辑 / AI 优化** and **标记过期**. Recall uses a focused search field + result cards.
- **Authoring/editing**: “新增经验” opens a right-side editor for title / kind (custom category allowed) / confidence (fixed dropdown: 低/中/高/绝对可信) / comma-separated tags / Markdown body. The same editor opens for any candidate or verified entry. Save writes via `pctx edit` (status preserved); a candidate can be saved-and-approved (`promote`). A new entry can be saved as candidate or directly verified.
- **AI model selection**: the editor loads available provider/model routes from the running DSH LLM service (`listProviders` + `listModels`) and shows them in a selector. Only routes the current user actually has configured are listed; the list refreshes each time the editor opens. The choice is remembered locally. `knowledge-assist` receives the chosen provider/model and rejects unavailable choices. The edited entry's message/proposal is shown; nothing is saved until the user clicks save.
- **AI optimization discussion**: inside the editor (existing entries only, requires `knowledge.assist` capability) the user chats with AI. The host returns a message plus a proposed full set of fields; the proposal only updates the form. Nothing is written to Markdown until the user clicks save. AI never changes status itself.
- **Workspace → project binding**: the sidebar has a “项目绑定” selector with `自动匹配（按目录）` plus every Hub project. Manual binding is stored in `%DSH_HOME%/agenthub-workspaces.json` (separate from `agenthub.json`, scoped by Hub path, longest workspace-path prefix wins), so deleting/re-creating a DSH workspace at the same folder path keeps it; binding a new path is explicit. Manual aliases never edit `project.yaml.root`, knowledge, or other Seed files. `resolveProject` consults the binding for state, auto-recall/capture/curator, tools, project prompt and `/agenthub`; overview shows `手动绑定` and the separately computed directory auto-match. Selecting `自动匹配` removes the alias.
- **Per-turn knowledge-capture prompt**: the `conversation.chat.turnTail` slot shows a card at the end of each latest handled turn: 本次不沉淀 / 本次沉淀 / 本会话持续沉淀 / 本会话始终不沉淀. Default policy is `ask`; an unanswered turn is not queued and is marked skipped when the next turn arrives. After a decision, the card shows the outcome and a “本会话沉淀” select (每轮询问 / 持续沉淀 / 始终不沉淀) to change the session policy for subsequent turns. Policy/outcomes live in `%DSH_HOME%/agenthub-sessions.json`; pending turn content is memory-only until saved, and `off/never` never deletes already queued items or existing candidates.
- **GitHub Release version manager**: Settings lists Seed releases from an official or custom `owner/repo` (`seed-releases`), shows `seedVersion` / `contractVersion` / features and compatibility; `seed-install-release` resolves a pinned tag, verifies the release asset sha256 + contract, installs into a new empty directory (default `~/AgentHub-Seeds/v<version>`) and optionally copies the current Hub's `projects/` without changing the old Hub. Plugin releases are listed by `plugin-releases` with `supportedContracts` and zip download links; the plugin never self-replaces — install a chosen version through DSH plugin management. Release tags/artifacts are built by each repository's `.github/workflows/release.yml`; tags are immutable.
- **Stable discovery (API-free primary)**: each repository keeps a static `release-index.json` on `main`, updated by its release workflow. The host reads it from `raw.githubusercontent.com` (then `master`, then jsDelivr) and stores the last good copy in `~/.dsh/agenthub-release-cache.json` as an offline fallback. The GitHub REST API is only a fallback when the index and cache are unavailable. Install tries the Release asset (SHA256 verified), then falls back to the GitHub tag source archive from codeload when the asset download is unavailable; both paths verify the extracted Seed version/contract. `GITHUB_TOKEN`/`GH_TOKEN` takes precedence; otherwise the host reads an existing `github.com` entry from the Git credential helper (non-interactive) for authenticated requests. API release metadata is cached for 5 minutes.
- Settings: current Hub/Seed/binding summary; **切换到已有 Seed** (path + 校验并绑定 in one panel, with an explicit no-file-changes explanation); **安装新 Seed (GitHub Releases)** with official-repo default/reset hint, target directory hint, default-on migration copy preview, version picker and installer; and DSH plugin release list/download links with the same official-repo default/reset hint. Actions call `POST /api/dsh-agenthub/knowledge-action` / `hub-bind` / `seed-releases` / `seed-install-release` / `plugin-releases`.
- Host routes: `POST /api/dsh-agenthub/{state,validate,card,recall,review,knowledge-action,knowledge-create,knowledge-edit,knowledge-assist,model-options,workspace-bind,turn-kb-state,turn-kb-action,seed-releases,seed-install-release,plugin-releases,bootstrap,hub-state,hub-bind,hub-init}`.
- The AI editor/optimizer uses the provider/model selected in the `model-options` list (falling back to the provider/model route captured from the most recent `agent/pre-step`). The curator uses the same underlying `ctx.llm.stream`, with a separate editor prompt. AI proposals are advisory and never write files directly.
- `/agenthub`: `help`, `list`, `context`, `validate [project]`, `recall <keywords>`, `bootstrap <id> [name...]`, `curate`.

## Automatic hooks

- **Auto-recall** (`agent/pre-step`): new user-role messages → English tokens + Chinese bigrams → `pctx recall <project> <query> --status verified --min-score autoRecallMinScore`. Only **verified** hits over the threshold are injected (synthetic user message `source.kind='agenthub-recall'`, `form='recall'`). Candidates are NOT auto-injected; use `agenthub_recall` explicitly to see them. Deduplicated by message id.
- **Queue only** (`agent/turn-stopping`): every non-trivial top-level turn is handled by the session policy: `ask` stages it in host memory only (no `curation-queue` entry until the user chooses 本次沉淀/持续沉淀); `auto` appends to `projects/<id>/cache/curation-queue/<timestamp>.json` (user/assistant excerpt, session ids) and schedules the curator; `off` drops it. **No direct knowledge write.** A new turn supersedes an unanswered pending prompt (previous outcome = skipped).
- **LLM curator**: `curatorDelayMs` after turn end, `ctx.llm.stream` using the current Session's provider/model reads up to `curatorBatch` queue files plus existing knowledge titles, returns strict JSON `{"entries":[...]}` (max 2). Entries are written via `pctx remember --status candidate` (dedupe blocks duplicates). Queue files are removed after successful processing; failures leave them for retry. `/agenthub curate` or the `agenthub_curate` tool triggers it immediately.
- `autoCapture=false` stops queueing; `curator=false` stops automatic processing (manual curate still works); `autoRecall=false` disables auto recall.

Requires a bound Hub folder (or configured `hubPath`). The Seed's `pctx` CLI requires Python 3.8+ with PyYAML; see the runtime section below. The plugin does not store data in DSH itself and never touches project runtime systems.

## Runtime and cross-device behavior

- **Python auto-discovery**: DSH often ships a Python runtime under `%DSH_HOME%/dsh-runtimes/*/dependencies/python` (Windows `python.exe`; POSIX `bin/python3` / `bin/python`). The plugin probes and prefers it, so a new device normally needs no separately installed Python. Override order: `AGENTHUB_PYTHON` env → plugin config `python` → DSH bundled runtime → `py -3` on Windows → `python3` / `python` on PATH. Each candidate is verified with `import yaml` before use.
- **Failure UX**: if no interpreter works, Settings shows `运行环境异常` with the candidates tried and an actionable installation hint (`<python> -m pip install pyyaml`). `pythonArgs` is paired with an explicit `python` config; the auto path supplies its own safe defaults.
- **No external archive tools**: Seed ZIP/extracted tag archives are unpacked in-process by Node (`zlib`), with path-traversal, symlink, CRC and size checks; no `tar`, `unzip` or PowerShell is required. `git` is optional and only used for credential-helper token lookup.
- **User-specific data**: sidecars live under DSH_HOME (`agenthub.json`, `agenthub-workspaces.json`, `agenthub-sessions.json`, `agenthub-release-cache.json`). JSON writes are atomic and keep the previous valid content as `<file>.bak`. `agenthub.log` is UTF-8 **with BOM** (so Windows PowerShell 5.1 / editors detect Chinese correctly), rotated at 2 MB (`agenthub.log.1`); tokens and user-home paths are redacted and no prompt/knowledge bodies are logged. Child-process stderr is decoded as UTF-8 first and falls back to GB18030/GBK/Windows-1252, so Python/OS errors are readable instead of mojibake.
- **Paths**: no machine-specific absolute paths are baked into the plugin; hub paths are binding data and support `~` expansion. A binding copied from another device whose path is missing is reported explicitly (and may fall back to the configured `hubPath`); workspace path matching is case-folded only on Windows.

## Not in v0.5

- No in-place Seed upgrade/migration executor; versioned Release install creates a new directory and copies `projects/` by default (old Hub kept). Existing non-empty target directories are never overwritten.
- No embedding/semantic retrieval or feedback reranking (lexical + threshold only).
- No review/promote UI for other editors (CLI only); no candidate edit/diff preview.
- No direct ingestion of already-finished sessions.
- No in-place migration of an existing Hub to a new Seed version; install a new version directory and let the installer copy `projects/` (or keep the old Hub bound).
- No automatic plugin self-upgrade/downgrade; plugin version downloads are links and DSH plugin management performs installation.

## Config (row `dsh-agenthub`)

| key | default | meaning |
|---|---|---|
| `hubPath` | `~/Documents/AgentHub` | fallback Hub root; user binding file overrides |
| `pctxPath` | `<hubPath>/tools/pctx/pctx.py` | pctx entry script; derived on binding switch |
| `officialSeedRepo` | `inner-purity/AgentHub-Seed` | GitHub repo used by the Seed Release picker |
| `officialPluginRepo` | `inner-purity/dsh-agenthub` | GitHub repo used by the plugin Release picker |
| `seedSources` | GitHub/Gitee (URL empty) | legacy direct-ZIP sources; not shown in Settings and only used by the compatibility `hub-init` route |
| `python` / `pythonArgs` | auto (DSH bundled → PATH) / `[]` | optional explicit Python interpreter; `AGENTHUB_PYTHON` also works |
| `promptInjection` | `true` | per-agent project context section |
| `tools` | `true` | register the 5 tools |
| `maxRecall` | `8` | `agenthub_recall` default limit |
| `autoRecall` | `true` | per-user-message verified-only recall |
| `autoRecallLimit` | `3` | top entries injected |
| `autoRecallSnippet` | `300` | snippet chars per entry |
| `autoRecallTimeoutMs` | `6000` | pctx timeout |
| `autoRecallMinScore` | `4` | minimum recall score for auto injection |
| `autoRecallQueryTerms` | `12` | max query tokens (English tokens + Chinese bigrams) |
| `autoCapture` | `true` | queue non-trivial turns (no direct write) |
| `autoCaptureTimeoutMs` | `8000` | legacy/pctx timeout setting |
| `curator` | `true` | auto-run LLM curator after turn |
| `curatorDelayMs` | `8000` | idle delay before curator |
| `curatorBatch` | `3` | max queue files per curator run |
| `curatorTimeoutMs` | `45000` | LLM call timeout |
| `curatorMaxEntries` | `2` | max candidates from one run |
| `client` | `true` | Web routes/panel + `/agenthub` command |

## Install / reload

Use Plugin Manager / `plugin_manager install_bundle` with the absolute path of the folder containing this README.
After editing files, call `plugin_manager set_plugin` on `include:dsh-agenthub` with `enabled:true`; client changes reach open pages through Client HMR.

## Security / failure behavior

- Only sessions whose cwd resolves to a Hub project get context/tools/queue.
- pctx/LLM failures never block a turn; auto-recall failures return the original decision; queue stays on curator failure.
- `agenthub_bootstrap` refuses an already-registered directory. `pctx remember` never overwrites an existing id.
