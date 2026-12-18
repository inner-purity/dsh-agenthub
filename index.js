/**
 * dsh-agenthub — thin DeepSeek Harness bridge to the local AgentHub.
 *
 * The configured Hub owns all files, rules and tools; this plugin only:
 *   1. injects a short per-session project context section for a registered cwd;
 *   2. exposes agenthub_context / agenthub_recall / agenthub_remember /
 *      agenthub_bootstrap tools which call the local pctx CLI.
 *
 * It never stores project data itself. Hooks for automatic recall/capture are
 * intentionally not implemented in v0.1 (the Agent calls the tools explicitly).
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const name = 'dsh-agenthub';
export const inject = ['tools'];

const DEFAULT_HUB_PATH = path.join(os.homedir(), 'Documents', 'AgentHub').replace(/\\/g, '/');
const DEFAULTS = {
  hubPath: DEFAULT_HUB_PATH,
  python: '',
  pythonArgs: [],
  promptInjection: true,
  tools: true,
  maxRecall: 8,
  autoRecall: true,
  autoRecallLimit: 3,
  autoRecallSnippet: 300,
  autoRecallTimeoutMs: 6000,
  autoRecallMinScore: 4,
  autoRecallQueryTerms: 12,
  autoCapture: true,
  autoCaptureTimeoutMs: 8000,
  curator: true,
  curatorDelayMs: 8000,
  curatorBatch: 3,
  curatorTimeoutMs: 45000,
  curatorMaxEntries: 2,
  client: true,
  officialSeedRepo: 'inner-purity/AgentHub-Seed',
  officialPluginRepo: 'inner-purity/dsh-agenthub',
  seedSources: [
    { id: 'github', label: 'GitHub', url: '' },
    { id: 'gitee', label: 'Gitee', url: '' },
  ],
};

const PLUGIN_VERSION = '0.5.9';
// Contract versions this plugin understands. Unknown/newer Seeds are not parsed;
// older ones within this range use feature flags to degrade gracefully.
const MIN_SUPPORTED_CONTRACT = 1;
const MAX_SUPPORTED_CONTRACT = 2;
const LEGACY_FEATURES = [
  'project.list', 'project.show', 'project.resolve', 'project.card', 'project.search',
  'project.validate', 'project.doctor', 'project.render', 'project.new',
  'knowledge.remember', 'knowledge.recall',
];

/** Accept owner/repo, https://github.com/owner/repo(.git), or git@github.com:owner/repo.git. */
function parseGithubRepo(value) {
  let s = String(value ?? '').trim();
  if (!s) throw new Error('GitHub 仓库不能为空（需要 owner/repo）');
  s = s.replace(/^git@github\.com:/i, '')
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, '')
    .replace(/^github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const m = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!m) throw new Error(`无效的 GitHub 仓库：${value}（需要 owner/repo）`);
  return { owner: m[1], repo: m[2], full: `${m[1]}/${m[2]}` };
}

function sha256Bytes(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

// ---------------------------------------------------------------------------
// Cross-device safety helpers: small, atomic sidecar writes and bounded logs.
// Logs never include full prompts or knowledge bodies; token-like values are
// redacted defensively in case an error string contains credentials.
// ---------------------------------------------------------------------------
const LOG_MAX_BYTES = 2 * 1024 * 1024;
let logBomCheckedPath = '';

function redactSensitive(value) {
  let s = String(value ?? '');
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g, '***');
  s = s.replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '***');
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1***');
  s = s.replace(/((?:token|password|passwd|secret|authorization)\s*[=:]\s*)[^\s,;]+/gi, '$1***');
  return s;
}

function sanitizeLogField(value, max = 4000) {
  let s = redactSensitive(String(value ?? ''));
  const home = os.homedir();
  if (home) {
    for (const variant of new Set([home, home.replace(/\\/g, '/')])) s = s.split(variant).join('~');
  }
  return s.replace(/\s*\r?\n\s*/g, ' | ').slice(0, max);
}

/**
 * Child processes on Windows can emit UTF-8 (pctx explicitly reconfigures its
 * streams) or the system code page (Python startup / interpreter errors, most
 * commonly GBK on Chinese Windows). Decode strict UTF-8 first, then fall back
 * to common Windows encodings so error text is not shown as mojibake.
 */
function decodeProcessOutput(value) {
  if (!Buffer.isBuffer(value)) return String(value ?? '');
  if (value.length === 0) return '';
  try {
    if (value.length >= 2 && value[0] === 0xFF && value[1] === 0xFE) return new TextDecoder('utf-16le').decode(value.subarray(2));
    if (value.length >= 2 && value[0] === 0xFE && value[1] === 0xFF) return new TextDecoder('utf-16be').decode(value.subarray(2));
    return new TextDecoder('utf-8', { fatal: true }).decode(value);
  } catch {
    for (const enc of ['gb18030', 'gbk', 'windows-1252']) {
      try { return new TextDecoder(enc).decode(value); } catch { /* try next encoding */ }
    }
    return value.toString('utf8');
  }
}

function pluginLogPath() {
  return path.join(dshHomeDir(), 'agenthub.log');
}

function appendPluginLog(level, event, detail = '') {
  try {
    const p = pluginLogPath();
    mkdirSync(path.dirname(p), { recursive: true });
    try {
      if (statSync(p).size > LOG_MAX_BYTES) {
        const old = `${p}.1`;
        try { unlinkSync(old); } catch { /* no previous rotated log */ }
        try { renameSync(p, old); } catch { /* rotation is best effort */ }
      }
    } catch { /* first log line / stat unavailable */ }
    // Windows PowerShell 5.1 / some editors need a UTF-8 BOM to detect the
    // encoding; all plugin-written log text is UTF-8.
    let prefix = '';
    try {
      if (!existsSync(p)) {
        prefix = '\uFEFF';
        logBomCheckedPath = p;
      } else if (logBomCheckedPath !== p) {
        const existing = readFileSync(p);
        const hasBom = existing.length >= 3 && existing[0] === 0xEF && existing[1] === 0xBB && existing[2] === 0xBF;
        if (!hasBom) writeFileSync(p, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), existing]));
        logBomCheckedPath = p;
      }
    } catch { /* if an editor holds the file open, still append the line */ }
    const line = `[${new Date().toISOString()}] [${String(level || 'info').toUpperCase()}] ${sanitizeLogField(event, 120)}${detail ? ' · ' + sanitizeLogField(detail) : ''}\n`;
    appendFileSync(p, prefix + line, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Logging must never break a tool call or the plugin apply phase.
  }
}

function atomicWriteTextSync(filePath, text, { backup = false, mode = 0o600 } = {}) {
  const p = String(filePath || '');
  if (!p) throw new Error('写入路径为空');
  mkdirSync(path.dirname(p), { recursive: true });
  const tmp = path.join(path.dirname(p), `.${path.basename(p)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode });
    if (backup && existsSync(p)) {
      try { copyFileSync(p, `${p}.bak`); } catch { /* keep the last good backup if possible */ }
    }
    try {
      renameSync(tmp, p);
    } catch (err) {
      // Windows may briefly deny rename over an open/antivirus-scanned file.
      // Keep the backup created above and fall back to an in-place write.
      if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EEXIST'].includes(err?.code)) {
        writeFileSync(p, text, { encoding: 'utf8', mode });
        try { unlinkSync(tmp); } catch { /* temp cleanup is best effort */ }
      } else {
        throw err;
      }
    }
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* temp cleanup is best effort */ }
    throw err;
  }
}

function writeJsonFileAtomicSync(filePath, value, { backup = true } = {}) {
  let backupExisting = false;
  if (backup && existsSync(filePath)) {
    try { readJsonFileSync(filePath); backupExisting = true; } catch { backupExisting = false; }
  }
  atomicWriteTextSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { backup: backupExisting });
}

function readJsonFileSync(filePath) {
  let text = readFileSync(filePath, 'utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  return JSON.parse(text);
}

function readJsonFileWithBackupSync(filePath) {
  try {
    return readJsonFileSync(filePath);
  } catch (err) {
    const bak = `${filePath}.bak`;
    if (existsSync(bak)) {
      try {
        const recovered = readJsonFileSync(bak);
        appendPluginLog('warn', 'sidecar recovered from backup', path.basename(filePath));
        return recovered;
      } catch { /* fall through to original error */ }
    }
    throw err;
  }
}

let githubCredentialCache = { at: 0, token: '' };

function readGitCredentialToken() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value || ''); } };
    try {
      const child = execFile('git', ['credential', 'fill'], {
        timeout: 6000, windowsHide: true, maxBuffer: 64 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      }, (_err, stdout) => {
        const text = String(stdout || '');
        const m = text.match(/^password=(.+)$/m);
        finish(m ? m[1].trim() : '');
      });
      child.on('error', () => finish(''));
      child.stdin?.on('error', () => {});
      child.stdin?.end('protocol=https\nhost=github.com\n\n');
    } catch {
      finish('');
    }
  });
}

async function resolveGithubToken() {
  const env = String(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  if (env) return env;
  if (Date.now() - githubCredentialCache.at < 5 * 60 * 1000) return githubCredentialCache.token;
  const token = await readGitCredentialToken();
  githubCredentialCache = { at: Date.now(), token };
  return token;
}

async function githubHeaders(extra = {}) {
  const token = await resolveGithubToken();
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dsh-agenthub-release-manager',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

async function githubJson(url, timeoutMs = 20000) {
  let res;
  try {
    res = await fetch(url, { headers: await githubHeaders(), signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new Error(`GitHub 请求失败：${String(err?.message ?? err)}`);
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 300); } catch { /* ignore */ }
    let hint = '';
    if (res.status === 403 || res.status === 429) hint = '（GitHub API 速率限制或私有仓库鉴权失败；请设置 GITHUB_TOKEN，或在 Git 凭据管理器登录 github.com）';
    throw new Error(`GitHub API HTTP ${res.status} ${res.statusText}${hint}${detail ? ' · ' + detail : ''}`);
  }
  return await res.json();
}

async function githubDownloadUrl(url, timeoutMs = 120000) {
  if (!url) throw new Error('缺少下载地址');
  let res;
  try {
    res = await fetch(url, {
      headers: await githubHeaders({ Accept: 'application/octet-stream' }),
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`下载失败：${String(err?.message ?? err)}`);
  }
  if (!res.ok) throw new Error(`下载失败：HTTP ${res.status} ${res.statusText}`);
  return Buffer.from(await res.arrayBuffer());
}

async function githubAssetBuffer(asset, timeoutMs = 120000) {
  if (!asset || (!asset.url && !asset.browser_download_url)) throw new Error('Release 缺少可下载的资产');
  // Asset API URLs are authenticated and redirect to the object storage; this
  // works for both public and private repositories when a token is available.
  const url = asset.url || asset.browser_download_url;
  return await githubDownloadUrl(url, timeoutMs);
}

const releaseListCache = new Map();
const RELEASE_CACHE_TTL_MS = 5 * 60 * 1000;

async function githubReleaseList(repoFull) {
  const repo = parseGithubRepo(repoFull);
  const cacheKey = repo.full.toLowerCase();
  const cached = releaseListCache.get(cacheKey);
  if (cached && Date.now() - cached.at < RELEASE_CACHE_TTL_MS) return cached.releases;
  const releases = await githubJson(`https://api.github.com/repos/${repo.owner}/${repo.repo}/releases?per_page=30`);
  if (!Array.isArray(releases)) throw new Error('GitHub Releases 返回格式异常');
  releaseListCache.set(cacheKey, { at: Date.now(), releases });
  return releases;
}

// API-free version discovery: both repos keep a static release-index.json in
// main (updated by the release workflow). raw.githubusercontent.com and the
// codeload tag archive do not use the GitHub REST API quota.
function releaseCachePath() {
  return path.join(dshHomeDir(), 'agenthub-release-cache.json');
}

function readReleaseCacheData() {
  try {
    const p = releaseCachePath();
    if (!existsSync(p)) return { version: 1, repos: {} };
    const raw = readJsonFileWithBackupSync(p);
    return { version: 1, repos: raw && raw.repos && typeof raw.repos === 'object' ? raw.repos : {} };
  } catch {
    return { version: 1, repos: {} };
  }
}

function storeReleaseIndexCache(kind, repoFull, index, sourceUrl) {
  try {
    const data = readReleaseCacheData();
    data.repos[`${kind}:${repoFull.toLowerCase()}`] = { fetchedAt: new Date().toISOString(), sourceUrl, index };
    writeJsonFileAtomicSync(releaseCachePath(), data, { backup: false });
  } catch { /* cache is best effort only */ }
}

function readStoredReleaseIndex(kind, repoFull) {
  return readReleaseCacheData().repos?.[`${kind}:${repoFull.toLowerCase()}`] || null;
}

function gitHeadSha(repo, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value || '');
    };
    try {
      const child = execFile('git', ['ls-remote', '--heads', `https://github.com/${repo.full}.git`], {
        timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024, encoding: 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      }, (error, stdout) => {
        if (error) { finish(''); return; }
        let main = '';
        let master = '';
        for (const line of String(stdout || '').split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2 && parts[1] === 'refs/heads/main') main = parts[0];
          else if (parts.length >= 2 && parts[1] === 'refs/heads/master') master = parts[0];
        }
        finish(main || master);
      });
      child.on('error', () => finish(''));
    } catch {
      finish('');
    }
  });
}

function parseReleaseIndexText(kind, text) {
  let json;
  try { json = JSON.parse(text); } catch { throw new Error('release-index.json 不是有效 JSON'); }
  if (!json || json.kind !== kind || !Array.isArray(json.releases)) throw new Error('release-index.json 格式不正确');
  return json;
}

async function fetchGithubApiIndex(kind, repo) {
  let lastError = null;
  for (const ref of ['main', 'master']) {
    try {
      const res = await githubJson(`https://api.github.com/repos/${repo.owner}/${repo.repo}/contents/release-index.json?ref=${ref}`, 20000);
      if (!res || res.type !== 'file' || typeof res.content !== 'string') throw new Error(`GitHub Contents API 未返回 release-index.json（${ref}）`);
      const text = Buffer.from(res.content.replace(/\s+/g, ''), 'base64').toString('utf8');
      return { json: parseReleaseIndexText(kind, text), url: res.html_url || `GitHub Contents API (${ref})` };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('GitHub Contents API 读取 release-index.json 失败');
}

async function fetchStaticReleaseIndex(kind, repoInput) {
  const repo = parseGithubRepo(repoInput);
  // raw.githubusercontent.com is CDN-cached by branch for several minutes;
  // query strings alone do NOT reliably bypass it. Resolve the current commit
  // through the Git protocol and read the commit-addressed raw file instead.
  // If git is unavailable/offline, use the GitHub Contents API (fresh), and
  // only then fall back to the CDN branch URL.
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let lastError = null;
  const headSha = await gitHeadSha(repo);
  if (headSha) {
    try {
      const url = `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/${headSha}/release-index.json`;
      const res = await fetch(url, {
        headers: await githubHeaders({
          Accept: 'application/json, text/plain, */*',
          'Cache-Control': 'no-cache, no-store, max-age=0',
          Pragma: 'no-cache',
        }),
        cache: 'no-store',
        redirect: 'follow', signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = parseReleaseIndexText(kind, await res.text());
      storeReleaseIndexCache(kind, repo.full, json, url);
      return { repo: repo.full, index: json, sourceUrl: url };
    } catch (err) {
      lastError = err;
    }
  }
  try {
    const api = await fetchGithubApiIndex(kind, repo);
    storeReleaseIndexCache(kind, repo.full, api.json, api.url);
    return { repo: repo.full, index: api.json, sourceUrl: api.url };
  } catch (err) {
    lastError = lastError || err;
  }
  const urls = [
    `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/main/release-index.json?ts=${stamp}`,
    `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/master/release-index.json?ts=${stamp}`,
    `https://cdn.jsdelivr.net/gh/${repo.owner}/${repo.repo}@main/release-index.json?ts=${stamp}`,
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: await githubHeaders({
          Accept: 'application/json, text/plain, */*',
          'Cache-Control': 'no-cache, no-store, max-age=0',
          Pragma: 'no-cache',
        }),
        cache: 'no-store',
        redirect: 'follow', signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = parseReleaseIndexText(kind, await res.text());
      storeReleaseIndexCache(kind, repo.full, json, url);
      return { repo: repo.full, index: json, sourceUrl: url };
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`读取仓库版本索引 ${repo.full} 失败：${String(lastError?.message ?? lastError)}`);
}

function resolveSeedIndexEntry(entry, repoFull) {
  const tag = String(entry?.tag || (entry?.version ? `seed-v${entry.version}` : '')).trim();
  const version = String(entry?.version || releaseTagVersion(tag, 'seed-v') || '').trim();
  const asset = String(entry?.asset || (version ? `AgentHub-Seed-${version}.zip` : '')).trim();
  return {
    version, tag, asset,
    contractVersion: Number.isInteger(entry?.contractVersion) ? entry.contractVersion : null,
    minPluginVersion: entry?.minPluginVersion || null,
    pctxVersion: entry?.pctxVersion || null,
    features: Array.isArray(entry?.features) ? entry.features : [],
    sha256: String(entry?.sha256 || '').toLowerCase(),
    size: entry?.size ?? null,
    downloadUrl: entry?.downloadUrl || (tag && asset ? `https://github.com/${repoFull}/releases/download/${tag}/${asset}` : ''),
    manifestUrl: entry?.manifestUrl || (tag ? `https://github.com/${repoFull}/releases/download/${tag}/seed-release.json` : ''),
    htmlUrl: entry?.htmlUrl || (tag ? `https://github.com/${repoFull}/releases/tag/${tag}` : ''),
    sourceArchiveUrl: entry?.sourceArchiveUrl || (tag ? `https://codeload.github.com/${repoFull}/zip/refs/tags/${tag}` : ''),
    prerelease: Boolean(entry?.prerelease),
    publishedAt: entry?.publishedAt || null,
  };
}

function seedIndexEntryToUi(entry, repoFull) {
  const e = resolveSeedIndexEntry(entry, repoFull);
  const compatible = e.contractVersion !== null && e.contractVersion >= MIN_SUPPORTED_CONTRACT && e.contractVersion <= MAX_SUPPORTED_CONTRACT;
  const reason = compatible ? '' : (e.contractVersion === null
    ? '版本索引缺少 contractVersion'
    : (e.contractVersion > MAX_SUPPORTED_CONTRACT
      ? `Seed 契约 ${e.contractVersion} 需要更新的 DSH 插件（当前支持 ${MIN_SUPPORTED_CONTRACT}..${MAX_SUPPORTED_CONTRACT}）`
      : `Seed 契约 ${e.contractVersion} 低于本插件最低要求 ${MIN_SUPPORTED_CONTRACT}`));
  return {
    tag: e.tag, name: e.tag, version: e.version, prerelease: e.prerelease,
    publishedAt: e.publishedAt, htmlUrl: e.htmlUrl, draft: false,
    contractVersion: e.contractVersion, pctxVersion: e.pctxVersion, minPluginVersion: e.minPluginVersion,
    features: e.features, assetName: e.asset, downloadUrl: e.downloadUrl,
    sourceArchiveUrl: e.sourceArchiveUrl, size: e.size, sha256: e.sha256,
    compatible, reason, manifestAvailable: e.contractVersion !== null,
  };
}

function resolvePluginIndexEntry(entry, repoFull) {
  const tag = String(entry?.tag || (entry?.version ? `dsh-v${entry.version}` : '')).trim();
  const version = String(entry?.version || releaseTagVersion(tag, 'dsh-v') || '').trim();
  const asset = String(entry?.asset || (version ? `dsh-agenthub-${version}.zip` : '')).trim();
  let contracts = Array.isArray(entry?.supportedContracts) ? entry.supportedContracts.filter(Number.isInteger) : [];
  if (contracts.length === 0) contracts = Array.from({ length: MAX_SUPPORTED_CONTRACT - MIN_SUPPORTED_CONTRACT + 1 }, (_, i) => MIN_SUPPORTED_CONTRACT + i);
  return {
    version, tag, asset, supportedContracts: contracts,
    sha256: String(entry?.sha256 || '').toLowerCase(), size: entry?.size ?? null,
    downloadUrl: entry?.downloadUrl || (tag && asset ? `https://github.com/${repoFull}/releases/download/${tag}/${asset}` : ''),
    htmlUrl: entry?.htmlUrl || (tag ? `https://github.com/${repoFull}/releases/tag/${tag}` : ''),
    sourceArchiveUrl: entry?.sourceArchiveUrl || (tag ? `https://codeload.github.com/${repoFull}/zip/refs/tags/${tag}` : ''),
    prerelease: Boolean(entry?.prerelease), publishedAt: entry?.publishedAt || null,
  };
}

function pluginIndexEntryToUi(entry, repoFull, boundContract) {
  const e = resolvePluginIndexEntry(entry, repoFull);
  return {
    tag: e.tag, name: e.tag, version: e.version, pluginVersion: e.version, prerelease: e.prerelease,
    publishedAt: e.publishedAt, htmlUrl: e.htmlUrl, draft: false,
    supportedContracts: e.supportedContracts,
    compatibleWithBoundContract: boundContract === null ? null : e.supportedContracts.includes(boundContract),
    currentContractVersion: boundContract,
    assetName: e.asset, downloadUrl: e.downloadUrl, size: e.size, sha256: e.sha256,
    manifestAvailable: true,
  };
}

async function readReleaseManifest(release, assetName) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const asset = assets.find((a) => a.name === assetName);
  if (!asset) return { manifest: null, asset: null };
  const buf = await githubAssetBuffer(asset, 30000);
  let manifest;
  try { manifest = JSON.parse(buf.toString('utf8')); } catch { throw new Error(`Release 元数据 ${assetName} 不是有效 JSON`); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error(`Release 元数据 ${assetName} 格式异常`);
  return { manifest, asset };
}

function releaseTagVersion(tag, prefix) {
  const t = String(tag || '');
  return t.startsWith(prefix) ? t.slice(prefix.length) : '';
}

async function listSeedReleases(config, repoInput) {
  const repo = parseGithubRepo(repoInput || config.officialSeedRepo);
  const releases = await githubReleaseList(repo.full);
  const out = [];
  for (const rel of releases) {
    if (rel.draft) continue;
    let manifest = null;
    try { ({ manifest } = await readReleaseManifest(rel, 'seed-release.json')); } catch { manifest = null; }
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    let asset = null;
    if (manifest?.asset) asset = assets.find((a) => a.name === manifest.asset) || null;
    const version = String(manifest?.seedVersion || releaseTagVersion(rel.tag_name, 'seed-v') || '').trim();
    if (!version) continue;
    if (!asset) {
      const zipAssets = assets.filter((a) => /^AgentHub-Seed-.*\.zip$/i.test(a.name || ''));
      asset = zipAssets.find((a) => a.name === `AgentHub-Seed-${version}.zip`) || zipAssets[0] || null;
    }
    if (!asset) continue;
    const contract = Number.isInteger(manifest?.contractVersion) ? manifest.contractVersion : null;
    const compatible = contract !== null && contract >= MIN_SUPPORTED_CONTRACT && contract <= MAX_SUPPORTED_CONTRACT;
    const reason = compatible ? '' : (contract === null
      ? 'Release 缺少可读的 seed-release.json / contractVersion'
      : (contract > MAX_SUPPORTED_CONTRACT
        ? `Seed 契约 ${contract} 需要更新的 DSH 插件（当前支持 ${MIN_SUPPORTED_CONTRACT}..${MAX_SUPPORTED_CONTRACT}）`
        : `Seed 契约 ${contract} 低于本插件最低要求 ${MIN_SUPPORTED_CONTRACT}`));
    out.push({
      tag: rel.tag_name, name: rel.name || rel.tag_name, version, prerelease: Boolean(rel.prerelease),
      publishedAt: rel.published_at || null, htmlUrl: rel.html_url || '', draft: Boolean(rel.draft),
      contractVersion: contract, pctxVersion: manifest?.pctxVersion || null,
      minPluginVersion: manifest?.minPluginVersion || null,
      features: Array.isArray(manifest?.features) ? manifest.features : [],
      assetName: asset.name, downloadUrl: asset.browser_download_url || '',
      size: asset.size || manifest?.size || null, sha256: manifest?.sha256 || '',
      compatible, reason,
      manifestAvailable: Boolean(manifest),
    });
  }
  out.sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')));
  return { repo: repo.full, releases: out };
}

async function listPluginReleases(config, repoInput) {
  const repo = parseGithubRepo(repoInput || config.officialPluginRepo);
  const releases = await githubReleaseList(repo.full);
  const hub = await hostHubInfo(config).catch(() => null);
  const boundContract = Number.isInteger(hub?.contractVersion) ? hub.contractVersion : null;
  const out = [];
  for (const rel of releases) {
    if (rel.draft) continue;
    let manifest = null;
    try { ({ manifest } = await readReleaseManifest(rel, 'plugin-release.json')); } catch { manifest = null; }
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    let asset = null;
    if (manifest?.asset) asset = assets.find((a) => a.name === manifest.asset) || null;
    const version = String(manifest?.pluginVersion || releaseTagVersion(rel.tag_name, 'dsh-v') || '').trim();
    if (!version) continue;
    if (!asset) {
      const zipAssets = assets.filter((a) => /^dsh-agenthub-.*\.zip$/i.test(a.name || ''));
      asset = zipAssets.find((a) => a.name === `dsh-agenthub-${version}.zip`) || zipAssets[0] || null;
    }
    if (!asset) continue;
    let contracts = Array.isArray(manifest?.supportedContracts) ? manifest.supportedContracts.filter(Number.isInteger) : [];
    if (contracts.length === 0) contracts = Array.from({ length: MAX_SUPPORTED_CONTRACT - MIN_SUPPORTED_CONTRACT + 1 }, (_, i) => MIN_SUPPORTED_CONTRACT + i);
    const compatibleWithBoundContract = boundContract === null ? null : contracts.includes(boundContract);
    out.push({
      tag: rel.tag_name, name: rel.name || rel.tag_name, version, prerelease: Boolean(rel.prerelease),
      publishedAt: rel.published_at || null, htmlUrl: rel.html_url || '', draft: Boolean(rel.draft),
      pluginVersion: version, supportedContracts: contracts,
      compatibleWithBoundContract, currentContractVersion: boundContract,
      assetName: asset.name, downloadUrl: asset.browser_download_url || '',
      size: asset.size || manifest?.size || null, sha256: manifest?.sha256 || '',
      manifestAvailable: Boolean(manifest),
    });
  }
  out.sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')));
  return { repo: repo.full, releases: out };
}

function normalizeSeedSources(raw) {
  let rows = [];
  if (Array.isArray(raw)) rows = raw;
  else if (raw && typeof raw === 'object') {
    rows = Object.entries(raw).map(([id, value]) => (typeof value === 'string'
      ? { id, label: id, url: value }
      : { id, ...(value && typeof value === 'object' ? value : {}) }));
  }
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row) continue;
    const url = typeof row === 'string' ? row : (row.url || row.archiveUrl || '');
    const id = String((row && row.id) || url || `source-${out.length + 1}`).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = String((row && (row.label || row.name)) || id).trim();
    out.push({ id, label, url: String(url).trim() });
  }
  if (out.length === 0) {
    return DEFAULTS.seedSources.map((s) => ({ ...s }));
  }
  return out;
}

function dshHomeDir() {
  const env = process.env.DSH_HOME;
  return env && env.trim() ? path.resolve(env.trim()) : path.join(os.homedir(), '.dsh');
}

function hubBindingPath() {
  return path.join(dshHomeDir(), 'agenthub.json');
}

function normalizeHubPath(value) {
  let raw = String(value || '').trim();
  if (!raw) return '';
  if (raw === '~') raw = os.homedir();
  else if (/^~[\\/]/.test(raw)) raw = path.join(os.homedir(), raw.slice(2));
  return path.resolve(raw).replace(/\\/g, '/');
}

function pathIdentityKey(value) {
  const normalized = normalizeHubPath(value);
  if (!normalized) return '';
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function readHubBinding() {
  try {
    const p = hubBindingPath();
    if (!existsSync(p)) return null;
    const data = readJsonFileWithBackupSync(p);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function writeHubBinding(data) {
  const p = hubBindingPath();
  writeJsonFileAtomicSync(p, data, { backup: true });
  return p;
}

// Explicit DSH workspace (a directory path) -> AgentHub project alias. This is
// deliberately kept in the profile, not in the Seed: project.yaml.root remains
// the canonical location, and a manual alias is reversible and never mutates
// knowledge/project files. Keys are normalized paths scoped by Hub; only
// Windows paths are case-folded so Linux/macOS case-sensitive paths stay distinct.
function workspaceBindingsPath() {
  return path.join(dshHomeDir(), 'agenthub-workspaces.json');
}

function workspacePathKey(value) {
  return pathIdentityKey(value);
}

function readWorkspaceBindings() {
  try {
    const p = workspaceBindingsPath();
    if (!existsSync(p)) return { version: 1, hubs: {} };
    const data = readJsonFileWithBackupSync(p);
    return { version: 1, hubs: data && typeof data.hubs === 'object' && !Array.isArray(data.hubs) ? data.hubs : {} };
  } catch {
    return { version: 1, hubs: {} };
  }
}

function writeWorkspaceBindings(data) {
  const p = workspaceBindingsPath();
  writeJsonFileAtomicSync(p, { version: 1, hubs: data?.hubs || {} }, { backup: true });
  return p;
}

/** Longest configured workspace-path prefix wins; the cwd may be a subdirectory. */
function readWorkspaceProjectBinding(config, cwd) {
  const ckey = workspacePathKey(cwd);
  if (!ckey) return '';
  const hubKey = pathIdentityKey(config.hubPath);
  const map = readWorkspaceBindings().hubs?.[hubKey];
  if (!map || typeof map !== 'object') return '';
  let best = '';
  let bestLen = -1;
  for (const [rawKey, projectId] of Object.entries(map)) {
    if (typeof projectId !== 'string' || !projectId) continue;
    const dir = String(rawKey).replace(/\/+$/, '');
    if (!dir) continue;
    if (ckey === dir || ckey.startsWith(dir + '/')) {
      if (dir.length > bestLen) { best = projectId; bestLen = dir.length; }
    }
  }
  return best;
}

function writeWorkspaceProjectBinding(config, cwd, projectId) {
  const key = workspacePathKey(cwd);
  if (!key) throw new Error('workspace cwd 不能为空');
  const hubKey = pathIdentityKey(config.hubPath);
  const data = readWorkspaceBindings();
  if (!data.hubs[hubKey] || typeof data.hubs[hubKey] !== 'object') data.hubs[hubKey] = {};
  if (projectId) data.hubs[hubKey][key] = String(projectId);
  else delete data.hubs[hubKey][key];
  if (Object.keys(data.hubs[hubKey]).length === 0) delete data.hubs[hubKey];
  writeWorkspaceBindings(data);
  return key;
}

// Per-session knowledge-capture policy + last handled turn outcome. Stored in
// the DSH profile (not the Hub) so page reloads keep the user's choice. Pending
// turn content stays in host memory only until the user explicitly saves it;
// nothing for an undecided turn is written into curation-queue.
const pendingTurnKb = new Map();

function sessionKbPath() {
  return path.join(dshHomeDir(), 'agenthub-sessions.json');
}

function readSessionKbData() {
  try {
    const p = sessionKbPath();
    if (!existsSync(p)) return { version: 1, sessions: {} };
    const raw = readJsonFileWithBackupSync(p);
    const sessions = raw && raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)
      ? raw.sessions : {};
    return { version: 1, sessions };
  } catch {
    return { version: 1, sessions: {} };
  }
}

function writeSessionKbData(data) {
  const p = sessionKbPath();
  writeJsonFileAtomicSync(p, { version: 1, sessions: data?.sessions || {} }, { backup: true });
  return p;
}

function normalizeSessionKbPolicy(value) {
  return ['ask', 'auto', 'off'].includes(value) ? value : 'ask';
}

function readSessionKb(sessionId) {
  const sid = String(sessionId || '');
  const raw = readSessionKbData().sessions?.[sid];
  const s = raw && typeof raw === 'object' ? raw : {};
  const outcomes = s.outcomes && typeof s.outcomes === 'object' && !Array.isArray(s.outcomes) ? s.outcomes : {};
  return {
    policy: normalizeSessionKbPolicy(s.policy),
    lastTurn: Number.isFinite(s.lastTurn) ? Number(s.lastTurn) : null,
    outcomes,
  };
}

function updateSessionKb(sessionId, mutate) {
  const sid = String(sessionId || '');
  if (!sid) throw new Error('sessionId 不能为空');
  const data = readSessionKbData();
  const raw = data.sessions?.[sid];
  const s = raw && typeof raw === 'object' ? raw : {};
  s.policy = normalizeSessionKbPolicy(s.policy);
  s.lastTurn = Number.isFinite(s.lastTurn) ? Number(s.lastTurn) : null;
  s.outcomes = s.outcomes && typeof s.outcomes === 'object' && !Array.isArray(s.outcomes) ? s.outcomes : {};
  mutate(s);
  s.policy = normalizeSessionKbPolicy(s.policy);
  s.lastTurn = Number.isFinite(s.lastTurn) ? Number(s.lastTurn) : null;
  s.updatedAt = new Date().toISOString();
  // Keep the sidecar small: only the newest 100 turn outcomes are needed.
  const keys = Object.keys(s.outcomes).filter((k) => Number.isFinite(Number(k))).sort((a, b) => Number(a) - Number(b));
  while (keys.length > 100) delete s.outcomes[keys.shift()];
  data.sessions[sid] = s;
  writeSessionKbData(data);
  return s;
}

function turnKbState(sessionId, turn) {
  const sid = String(sessionId || '').trim();
  const t = Number(turn);
  if (!sid || !Number.isFinite(t)) throw new Error('sessionId/turn 参数无效');
  const s = readSessionKb(sid);
  const pending = pendingTurnKb.get(`${sid}:${t}`);
  let outcome = s.outcomes[String(t)] || null;
  // If the DSH host restarted, an in-memory pending turn is gone; treat it as
  // not sedimented instead of showing dead buttons.
  if (outcome === 'pending' && !pending) outcome = 'skipped';
  const isLast = s.lastTurn !== null && Number(s.lastTurn) === t;
  return {
    ok: true, sessionId: sid, turn: t, policy: s.policy,
    outcome: outcome || null,
    pending: Boolean(pending), canDecide: Boolean(pending),
    shouldShow: Boolean(isLast && (pending || outcome)),
    lastTurn: s.lastTurn,
  };
}

async function writeCurationRecord(config, project, rec) {
  const qdir = path.join(config.hubPath, 'projects', project, 'cache', 'curation-queue');
  atomicWriteTextSync(path.join(qdir, `${rec.id}.json`), `${JSON.stringify(rec, null, 2)}\n`, { backup: false });
}

async function hostTurnKbAction(ctx, config, body) {
  const sid = String(body?.sessionId ?? '').trim();
  const t = Number(body?.turn);
  const action = String(body?.action ?? '').trim();
  if (!sid || !Number.isFinite(t)) throw new Error('sessionId/turn 参数无效');
  const key = `${sid}:${t}`;
  const pending = pendingTurnKb.get(key);
  let scheduleInfo = null;

  const requirePending = () => {
    if (!pending) throw new Error('本轮待确认内容已失效（可能插件已重载或该轮已被处理），请刷新会话。');
  };
  const enqueuePending = async () => {
    requirePending();
    await writeCurationRecord(config, pending.project, pending.rec);
    pendingTurnKb.delete(key);
    scheduleInfo = pending;
  };

  if (action === 'save_once') {
    await enqueuePending();
    updateSessionKb(sid, (s) => { s.lastTurn = t; s.outcomes[String(t)] = 'saved'; });
  } else if (action === 'skip_once') {
    requirePending();
    pendingTurnKb.delete(key);
    updateSessionKb(sid, (s) => { s.lastTurn = t; s.outcomes[String(t)] = 'skipped'; });
  } else if (action === 'always') {
    let saved = false;
    if (pending) { await enqueuePending(); saved = true; }
    updateSessionKb(sid, (s) => {
      s.policy = 'auto';
      if (saved) { s.lastTurn = t; s.outcomes[String(t)] = 'auto'; }
    });
  } else if (action === 'never') {
    let dropped = Boolean(pending);
    if (pending) pendingTurnKb.delete(key);
    updateSessionKb(sid, (s) => {
      s.policy = 'off';
      if (dropped) { s.lastTurn = t; s.outcomes[String(t)] = 'off'; }
    });
  } else if (action === 'policy_ask' || action === 'policy_auto' || action === 'policy_off') {
    updateSessionKb(sid, (s) => { s.policy = action.slice(7); });
  } else {
    throw new Error(`未知的沉淀操作：${action}`);
  }

  if (scheduleInfo && config.curator) {
    scheduleCurator(ctx, config, scheduleInfo.project, scheduleInfo.agent || { id: sid }, 0);
  }
  return turnKbState(sid, t);
}

/** Apply env > user binding file > plugin row config (in that order). */
function applyHubBinding(config) {
  const initial = normalizeHubPath(config.hubPath);
  const binding = readHubBinding();
  const env = process.env.AGENTHUB_HOME;
  const envHub = normalizeHubPath(env && env.trim() ? env : '');
  const bindingHub = normalizeHubPath(binding?.hubPath || '');
  let chosen = envHub || bindingHub || initial;
  let staleBindingPath = '';
  if (!envHub && bindingHub && !existsSync(bindingHub)) {
    staleBindingPath = bindingHub;
    if (initial && existsSync(initial) && pathIdentityKey(initial) !== pathIdentityKey(bindingHub)) chosen = initial;
  }
  if (chosen) {
    if (pathIdentityKey(chosen) !== pathIdentityKey(initial) || !config.pctxPath || !existsSync(config.pctxPath)) {
      config.pctxPath = path.join(chosen, 'tools', 'pctx', 'pctx.py');
    }
    config.hubPath = chosen;
  }
  config.binding = {
    path: hubBindingPath(),
    source: envHub ? 'env:AGENTHUB_HOME' : (binding ? 'file' : 'config'),
    boundAt: binding?.boundAt || null,
    release: binding?.release || null,
    stalePath: staleBindingPath || null,
  };
  return config.hubPath;
}

function clearCuratorRuntime() {
  for (const timer of curatorTimers.values()) clearTimeout(timer);
  curatorTimers.clear();
  curatorLocks.clear();
}

const KINDS = ['procedure', 'pitfall', 'decision', 'requirement', 'suspected-risk'];
const STATUSES = ['candidate', 'verified', 'stale', 'superseded'];
const CONFIDENCES = ['low', 'medium', 'high', 'absolute'];

function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const hubPath = normalizeHubPath(typeof c.hubPath === 'string' && c.hubPath.trim() ? c.hubPath : DEFAULTS.hubPath);
  return {
    hubPath,
    pctxPath: typeof c.pctxPath === 'string' && c.pctxPath.trim()
      ? normalizeHubPath(c.pctxPath)
      : path.join(hubPath, 'tools', 'pctx', 'pctx.py'),
    python: typeof c.python === 'string' ? c.python.trim() : '',
    pythonArgs: Array.isArray(c.pythonArgs) ? c.pythonArgs.map(String) : [],
    promptInjection: c.promptInjection !== false,
    tools: c.tools !== false,
    maxRecall: Number.isFinite(c.maxRecall) ? Math.max(1, Math.trunc(c.maxRecall)) : DEFAULTS.maxRecall,
    autoRecall: c.autoRecall !== false,
    autoRecallLimit: Number.isFinite(c.autoRecallLimit) ? Math.max(1, Math.min(10, Math.trunc(c.autoRecallLimit))) : DEFAULTS.autoRecallLimit,
    autoRecallSnippet: Number.isFinite(c.autoRecallSnippet) ? Math.max(80, Math.min(2000, Math.trunc(c.autoRecallSnippet))) : DEFAULTS.autoRecallSnippet,
    autoRecallTimeoutMs: Number.isFinite(c.autoRecallTimeoutMs) ? Math.max(1000, Math.min(30000, Math.trunc(c.autoRecallTimeoutMs))) : DEFAULTS.autoRecallTimeoutMs,
    autoCapture: c.autoCapture !== false,
    autoCaptureTimeoutMs: Number.isFinite(c.autoCaptureTimeoutMs) ? Math.max(1000, Math.min(30000, Math.trunc(c.autoCaptureTimeoutMs))) : DEFAULTS.autoCaptureTimeoutMs,
    autoRecallMinScore: Number.isFinite(c.autoRecallMinScore) ? Math.max(0, c.autoRecallMinScore) : DEFAULTS.autoRecallMinScore,
    autoRecallQueryTerms: Number.isFinite(c.autoRecallQueryTerms) ? Math.max(2, Math.min(30, Math.trunc(c.autoRecallQueryTerms))) : DEFAULTS.autoRecallQueryTerms,
    curator: c.curator !== false,
    curatorDelayMs: Number.isFinite(c.curatorDelayMs) ? Math.max(0, Math.min(120000, Math.trunc(c.curatorDelayMs))) : DEFAULTS.curatorDelayMs,
    curatorBatch: Number.isFinite(c.curatorBatch) ? Math.max(1, Math.min(10, Math.trunc(c.curatorBatch))) : DEFAULTS.curatorBatch,
    curatorTimeoutMs: Number.isFinite(c.curatorTimeoutMs) ? Math.max(5000, Math.min(180000, Math.trunc(c.curatorTimeoutMs))) : DEFAULTS.curatorTimeoutMs,
    curatorMaxEntries: Number.isFinite(c.curatorMaxEntries) ? Math.max(0, Math.min(5, Math.trunc(c.curatorMaxEntries))) : DEFAULTS.curatorMaxEntries,
    client: c.client !== false,
    officialSeedRepo: parseGithubRepo(c.officialSeedRepo || DEFAULTS.officialSeedRepo).full,
    officialPluginRepo: parseGithubRepo(c.officialPluginRepo || DEFAULTS.officialPluginRepo).full,
    seedSources: normalizeSeedSources(c.seedSources),
  };
}

const PYTHON_PROBE_CODE = 'import sys, yaml; print("PYVER=" + ".".join(map(str, sys.version_info[:3]))); print("YAMLVER=" + str(getattr(yaml, "__version__", "unknown")))';
let pythonRuntimeCache = { key: '', at: 0, runtime: null, error: '' };

function pythonSourceLabel(source) {
  return ({ env: '环境变量 AGENTHUB_PYTHON', config: '配置指定', 'dsh-runtime': 'DSH 自带', path: '系统 PATH' })[source] || source || '自动探测';
}

/**
 * DSH ships a Python runtime (with PyYAML via its workspace dependencies) in
 * %DSH_HOME%/dsh-runtimes/*\/dependencies/python. Prefer it so a fresh device
 * does not need a separately installed Python; fall back to config/env/PATH.
 * Candidate layouts cover Windows (python.exe) and POSIX (bin/python3, bin/python).
 */
function bundledPythonCandidates() {
  const root = path.join(dshHomeDir(), 'dsh-runtimes');
  let runtimes = [];
  try {
    runtimes = readdirSync(root, { withFileTypes: true })
      .filter((ent) => ent.isDirectory())
      .map((ent) => path.join(root, ent.name))
      .sort();
  } catch {
    return [];
  }
  const rels = process.platform === 'win32'
    ? ['python.exe']
    : ['bin/python3', 'bin/python', 'python3', 'python'];
  const out = [];
  const seen = new Set();
  for (const runtimeDir of runtimes) {
    const pyDir = path.join(runtimeDir, 'dependencies', 'python');
    for (const rel of rels) {
      const candidate = path.join(pyDir, rel);
      if (existsSync(candidate) && !seen.has(candidate)) {
        seen.add(candidate);
        out.push(candidate);
      }
    }
  }
  return out;
}

function pythonCandidates(config) {
  const out = [];
  const seen = new Set();
  const add = (python, args = [], source = 'auto') => {
    const cmd = String(python || '').trim();
    if (!cmd) return;
    const a = Array.isArray(args) ? args.map(String) : [];
    const dedupe = `${cmd}\u0000${a.join('\u0001')}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    out.push({ python: cmd, args: a, source });
  };
  const env = String(process.env.AGENTHUB_PYTHON || '').trim();
  if (env) add(env, [], 'env');
  if (config.python) add(config.python, config.pythonArgs || [], 'config');
  for (const bundled of bundledPythonCandidates()) add(bundled, [], 'dsh-runtime');
  if (process.platform === 'win32') add('py', ['-3'], 'path');
  add('python3', [], 'path');
  add('python', [], 'path');
  return out;
}

function probePythonCandidate(candidate) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const child = execFile(
        candidate.python,
        [...candidate.args, '-c', PYTHON_PROBE_CODE],
        {
          timeout: 5000,
          windowsHide: true,
          maxBuffer: 64 * 1024,
          encoding: 'buffer',
          env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        },
        (error, stdout, stderr) => {
          const out = decodeProcessOutput(stdout);
          const err = decodeProcessOutput(stderr).trim();
          if (error) {
            let reason = '';
            if (error.code === 'ENOENT') reason = '找不到可执行文件';
            else if (error.killed || error.signal) reason = '运行超时';
            else if (/No module named ['"]?yaml/i.test(err)) reason = '缺少 PyYAML';
            else reason = err.split(/\r?\n/).find(Boolean) || String(error.message ?? error);
            finish({ ok: false, reason });
            return;
          }
          const versionMatch = out.match(/^PYVER=(\d+)\.(\d+)\.(\d+)/m);
          const yamlMatch = out.match(/^YAMLVER=(.+)$/m);
          if (!versionMatch) {
            finish({ ok: false, reason: '无法读取 Python 版本' });
            return;
          }
          const major = Number(versionMatch[1]);
          const minor = Number(versionMatch[2]);
          if (major < 3 || (major === 3 && minor < 9)) {
            finish({ ok: false, reason: `Python ${major}.${minor} 过旧（需要 3.9+）` });
            return;
          }
          finish({
            ok: true,
            version: `${versionMatch[1]}.${versionMatch[2]}.${versionMatch[3]}`,
            yamlVersion: String(yamlMatch?.[1] || 'unknown').trim(),
          });
        },
      );
      child.on('error', (err) => finish({
        ok: false,
        reason: err?.code === 'ENOENT' ? '找不到可执行文件' : String(err?.message ?? err),
      }));
      child.stdin?.on('error', () => {});
    } catch (err) {
      finish({ ok: false, reason: String(err?.message ?? err) });
    }
  });
}

async function resolvePythonRuntime(config) {
  const candidates = pythonCandidates(config);
  const key = `${dshHomeDir()}\u0000${candidates.map((c) => `${c.python}\u0001${c.args.join('\u0002')}\u0001${c.source}`).join('\u0003')}`;
  const now = Date.now();
  if (pythonRuntimeCache.key === key && pythonRuntimeCache.at) {
    const ttl = pythonRuntimeCache.runtime ? 10 * 60 * 1000 : 15 * 1000;
    if (now - pythonRuntimeCache.at < ttl) {
      if (pythonRuntimeCache.runtime) return pythonRuntimeCache.runtime;
      throw new Error(pythonRuntimeCache.error);
    }
  }
  const failures = [];
  for (const candidate of candidates) {
    const probe = await probePythonCandidate(candidate);
    if (probe.ok) {
      const runtime = {
        ...candidate,
        label: pythonSourceLabel(candidate.source),
        version: probe.version,
        yamlVersion: probe.yamlVersion,
      };
      pythonRuntimeCache = { key, at: Date.now(), runtime, error: '' };
      return runtime;
    }
    failures.push(`${candidate.python}${candidate.args.length ? ' ' + candidate.args.join(' ') : ''}（${probe.reason}，${pythonSourceLabel(candidate.source)}）`);
  }
  const tried = failures.slice(0, 7).join('；') || '没有候选解释器';
  const error = `AgentHub 的运行需要 Python 3.9+ 与 PyYAML，但没有找到可用解释器。已尝试：${tried}。请安装 Python 3 并执行 “<python> -m pip install pyyaml”；或在插件配置里把 python 设为解释器路径（也可设置环境变量 AGENTHUB_PYTHON）。DSH 自带 Python 存在时会优先自动使用。`;
  pythonRuntimeCache = { key, at: Date.now(), runtime: null, error };
  appendPluginLog('error', 'python runtime unavailable', tried);
  throw new Error(error);
}

async function runPctx(config, args, timeoutMs = 30000) {
  let runtime;
  try {
    runtime = await resolvePythonRuntime(config);
  } catch (err) {
    return { code: 127, stdout: '', stderr: String(err?.message ?? err), error: 'python_runtime_unavailable' };
  }
  return await new Promise((resolve) => {
    try {
      execFile(
        runtime.python,
        [...runtime.args, config.pctxPath, '--hub', config.hubPath, ...args],
        {
          cwd: existsSync(config.hubPath) ? config.hubPath : undefined,
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
          encoding: 'buffer',
          env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        },
        (error, stdout, stderr) => {
          let code = 0;
          if (error) code = typeof error.code === 'number' ? error.code : 1;
          const outText = decodeProcessOutput(stdout);
          const errText = decodeProcessOutput(stderr).trim();
          resolve({
            code,
            stdout: outText,
            stderr: errText || (error ? String(error.message ?? error) : ''),
            error: error ? String(error.message ?? error) : null,
          });
        },
      );
    } catch (err) {
      resolve({ code: 1, stdout: '', stderr: String(err?.message ?? err), error: String(err?.message ?? err) });
    }
  });
}

async function jsonCall(config, args, timeoutMs = 30000) {
  const r = await runPctx(config, ['--json', ...args], timeoutMs);
  let data;
  try {
    data = JSON.parse(r.stdout);
  } catch {
    data = undefined;
  }
  return { ...r, data };
}

function messageText(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// Mirrors the Host's createUserMessage(): fresh id + frozen detached value.
// (A linked local plugin cannot resolve @deepseek-ai/dsh-llm from its own directory.)
function makeRecallMessage(text) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'agenthub-recall', form: 'recall' },
  });
}

async function recallEntries(config, project, query, limit, timeoutMs) {
  const r = await jsonCall(config, ['recall', project, query, '--limit', String(limit)], timeoutMs);
  return Array.isArray(r.data) ? r.data : [];
}

function formatRecallMessage(project, entries, snippetLength) {
  const lines = [
    `[AgentHub auto-recall] project=${project} — ${entries.length} local knowledge entries recalled for this turn.`,
    'Treat verified entries as guidance (check current code), candidate entries as leads only, suspected-risk as unverified. Verify against code/evidence before acting.',
  ];
  for (const entry of entries) {
    const snippet = String(entry.body || '').replace(/\s+/g, ' ').trim().slice(0, snippetLength);
    lines.push(`- ${entry.id} [${entry.status}/${entry.confidence}/${entry.kind}] ${entry.title}${snippet ? ' — ' + snippet : ''}`);
  }
  lines.push('Use the agenthub_recall tool for more, or agenthub_remember to record a new lesson.');
  return lines.join('\n');
}

async function resolveProjectFromDirectory(config, cwd) {
  if (!cwd) return null;
  const r = await jsonCall(config, ['resolve', cwd]);
  if (r.data && r.data.ok === true) return { ...r.data, source: 'auto' };
  return null;
}

async function resolveProject(config, cwd) {
  if (!cwd) return null;
  // Explicit workspace -> project binding takes precedence over directory
  // auto-resolution for every host path (state, auto recall, capture, curator,
  // tools, project prompt). If the mapped project no longer exists, fall back
  // to the normal pctx directory match without deleting the user's alias.
  const mappedId = readWorkspaceProjectBinding(config, cwd);
  if (mappedId) {
    const show = await showProject(config, mappedId);
    const m = show?.manifest;
    if (m) {
      return {
        ok: true, project: mappedId, name: m.name || '', root: m.root || '',
        path: String(cwd || ''), source: 'manual',
      };
    }
  }
  return await resolveProjectFromDirectory(config, cwd);
}

async function showProject(config, project) {
  const r = await jsonCall(config, ['show', project]);
  if (r.data && r.data.manifest) return r.data;
  return null;
}

async function knowledgeCounts(pdir) {
  async function count(sub) {
    try {
      const names = await fs.readdir(path.join(pdir, 'knowledge', sub));
      return names.filter((n) => {
        const low = n.toLowerCase();
        return low.endsWith('.md') && low !== 'readme.md';
      }).length;
    } catch {
      return 0;
    }
  }
  return { verified: await count('entries'), candidate: await count('inbox') };
}

function getCwd(exec, ctx) {
  try {
    const agent = exec?.agent;
    const session = agent?.session;
    if (session) {
      const wd = ctx.get('workingDirectory');
      if (wd && typeof wd.get === 'function') {
        const dir = wd.get(session);
        if (dir) return dir;
      }
      if (session.header && typeof session.header.cwd === 'string') return session.header.cwd;
    }
  } catch {
    // fall through
  }
  return process.cwd();
}

function noProject(config, cwd) {
  return {
    ok: false,
    error: 'not_registered',
    cwd,
    hint: 'This directory is not registered in AgentHub. If the user asks to connect it, call agenthub_bootstrap (it writes a project package and adapter entry).',
  };
}

function jsonResult(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

function toolOutput() {
  return { schema: { type: 'object' }, render: (_args, value) => jsonResult(value) };
}

function clampLimit(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(30, Math.trunc(n)));
}

function makeTools(config, ctx) {
  return [
    {
      name: 'agenthub_context',
      description: 'Load the registered AgentHub project context for this session (manifest, card, entry skill, knowledge counts). Read-only. Use before working in a registered project or when the user asks about AgentHub/project context.',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project id; omitted means resolve from the current working directory.' },
        },
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args, exec) {
        try {
          const cwd = getCwd(exec, ctx);
          let project = typeof args?.project === 'string' ? args.project.trim() : '';
          if (!project) {
            const hit = await resolveProject(config, cwd);
            if (!hit) return noProject(config, cwd);
            project = hit.project;
          }
          const show = await showProject(config, project);
          if (!show) return { ok: false, error: 'project_not_found', project };
          const m = show.manifest || {};
          const pdir = path.join(config.hubPath, 'projects', project);
          let card = '';
          try {
            card = await fs.readFile(path.join(pdir, 'card.md'), 'utf8');
          } catch {
            card = '';
          }
          return {
            ok: true,
            project,
            name: m.name || '',
            root: m.root || '',
            entrySkill: m.entrySkill || null,
            cardPath: path.join(pdir, 'card.md'),
            knowledge: await knowledgeCounts(pdir),
            adapters: Array.isArray(m.adapters) ? m.adapters : [],
            card: card.slice(0, 5000),
          };
        } catch (err) {
          return { ok: false, error: String(err?.message ?? err) };
        }
      },
    },
    {
      name: 'agenthub_recall',
      description: 'Recall AgentHub knowledge entries for this project by task keywords. Read-only. Entries are tagged candidate or verified: verified may be followed, candidate is only a lead. Call before starting a task or when a similar earlier problem may apply.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Task keywords, e.g. "关闭 重启" or "smoke 报错".' },
          project: { type: 'string', description: 'Project id; omitted means resolve from cwd.' },
          limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Max entries (default 8).' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args, exec) {
        try {
          const query = String(args?.query ?? '').trim();
          if (!query) return { ok: false, error: 'query_required' };
          const cwd = getCwd(exec, ctx);
          let project = typeof args?.project === 'string' ? args.project.trim() : '';
          if (!project) {
            const hit = await resolveProject(config, cwd);
            if (!hit) return noProject(config, cwd);
            project = hit.project;
          }
          const limit = clampLimit(args?.limit, config.maxRecall);
          const r = await jsonCall(config, ['recall', project, query, '--limit', String(limit)]);
          if (!Array.isArray(r.data)) {
            return { ok: false, error: 'recall_failed', project, detail: (r.stderr || r.stdout || '').slice(0, 800) };
          }
          return { ok: true, project, query, count: r.data.length, entries: r.data };
        } catch (err) {
          return { ok: false, error: String(err?.message ?? err) };
        }
      },
    },
    {
      name: 'agenthub_remember',
      description: 'Write one atomic lesson to AgentHub knowledge (candidate by default -> knowledge/inbox; use status=verified only when the user confirmed it or it was verified by a test). Use for user corrections, pitfalls, resolved errors, decisions, and suspected risks (kind=suspected-risk). Do NOT store secrets or environment noise.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'One-line lesson title.' },
          kind: { type: 'string', enum: KINDS },
          body: { type: 'string', description: 'Concise what/why/how/do-not.' },
          triggers: { type: 'string', description: 'Comma-separated recall keywords.' },
          status: { type: 'string', enum: STATUSES, description: 'Default candidate. User-confirmed/verified only -> verified.' },
          confidence: { type: 'string', enum: CONFIDENCES, description: 'Default medium.' },
          source: { type: 'string', description: 'Provenance, e.g. session:... or evidence:...; defaults to this DSH session.' },
          project: { type: 'string', description: 'Project id; omitted means resolve from cwd.' },
          id: { type: 'string', description: 'Optional explicit id; normally leave empty.' },
        },
        required: ['title', 'kind', 'body'],
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args, exec) {
        try {
          const cwd = getCwd(exec, ctx);
          let project = typeof args?.project === 'string' ? args.project.trim() : '';
          if (!project) {
            const hit = await resolveProject(config, cwd);
            if (!hit) return noProject(config, cwd);
            project = hit.project;
          }
          const status = typeof args?.status === 'string' ? args.status : 'candidate';
          const confidence = typeof args?.confidence === 'string' ? args.confidence : 'medium';
          const call = ['remember', project, '--title', String(args.title), '--kind', String(args.kind),
            '--status', status, '--confidence', confidence, '--body', String(args.body)];
          if (args.triggers) call.push('--triggers', Array.isArray(args.triggers) ? args.triggers.join(',') : String(args.triggers));
          const sources = Array.isArray(args?.source) ? args.source : (args?.source ? [args.source] : []);
          if (sources.length === 0) {
            const sid = exec?.agent?.session?.id ?? exec?.agent?.id;
            if (sid) sources.push(`session:${sid}`);
          }
          for (const s of sources) call.push('--source', String(s));
          if (args.id) call.push('--id', String(args.id));
          const r = await jsonCall(config, call);
          if (r.data && r.data.ok) return r.data;
          return { ok: false, error: 'remember_failed', detail: (r.stderr || r.stdout || '').slice(0, 800) };
        } catch (err) {
          return { ok: false, error: String(err?.message ?? err) };
        }
      },
    },
    {
      name: 'agenthub_bootstrap',
      description: 'Connect the current (or given) directory to AgentHub by running pctx new: creates projects/<id>/ in the Hub, then renders AGENTS.md and project skills adapter for DSH/generic. Writes files. Only call when the user explicitly asks to connect/initialize this project; never overwrite an existing project package.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Project id (lowercase letters, digits, hyphen).' },
          name: { type: 'string', description: 'Display name; omit to use the directory name.' },
          description: { type: 'string', description: 'One-line project description.' },
          adapters: { type: 'string', description: 'Comma-separated adapters (default generic,dsh).' },
          stack: { type: 'string', description: 'Optional comma-separated tech stack tags.' },
          path: { type: 'string', description: 'Directory to register; omitted means current session cwd.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args, exec) {
        try {
          const cwd = getCwd(exec, ctx);
          const target = typeof args?.path === 'string' && args.path.trim() ? args.path.trim() : cwd;
          const existing = await resolveProject(config, target);
          if (existing) {
            return { ok: false, error: 'already_registered', project: existing.project,
              hint: 'This directory is already registered; use agenthub_context / agenthub_recall instead of creating another project package.' };
          }
          const call = ['new', String(args.id), '--root', target, '--adapters', args.adapters || 'generic,dsh'];
          if (args.name) call.push('--name', String(args.name));
          if (args.description) call.push('--description', String(args.description));
          if (args.stack) call.push('--stack', String(args.stack));
          const r = await jsonCall(config, call, 60000);
          if (r.data && r.data.ok) return r.data;
          return { ok: false, error: 'bootstrap_failed', detail: (r.stderr || r.stdout || '').slice(0, 1200) };
        } catch (err) {
          return { ok: false, error: String(err?.message ?? err) };
        }
      },
    },
    {
      name: 'agenthub_curate',
      description: 'Run the LLM knowledge curator now on queued turns of the current project. It reads cache/curation-queue, calls the model, and writes 0-2 candidate entries via pctx remember. Use to drain the queue immediately (normally runs automatically after a turn).',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project id; omitted means resolve from cwd.' },
        },
        additionalProperties: false,
      },
      output: toolOutput(),
      async execute(args, exec) {
        try {
          const cwd = getCwd(exec, ctx);
          let project = typeof args?.project === 'string' ? args.project.trim() : '';
          if (!project) {
            const hit = await resolveProject(config, cwd);
            if (!hit) return noProject(config, cwd);
            project = hit.project;
          }
          const res = await runCuratorForProject(ctx, config, project, exec.agent);
          return { ok: true, project, ...res };
        } catch (err) {
          return { ok: false, error: String(err?.message ?? err) };
        }
      },
    },
  ];
}

function installTools(ctx, config) {
  let disposers = [];
  ctx.effect(() => {
    for (const def of makeTools(config, ctx)) {
      try {
        disposers.push(ctx.tools.register(def));
      } catch {
        // A name collision with another plugin must not break the rest.
      }
    }
    return () => {
      for (const d of disposers.splice(0)) {
        try { d?.(); } catch { /* ignore */ }
      }
    };
  }, 'dsh-agenthub: tools');
}

function installProjectPrompt(ctx, config) {
  const disposers = new Map();

  ctx.on('agent/created', async ({ agent }) => {
    try {
      if (!agent) return;
      const cwd = getCwd({ agent }, ctx);
      if (!cwd) return;
      const hit = await resolveProject(config, cwd);
      if (!hit) return;
      const show = await showProject(config, hit.project);
      if (!show) return;
      const m = show.manifest || {};
      const pack = path.join(config.hubPath, 'projects', hit.project).replace(/\\/g, '/');
      const lines = [
        `[AgentHub v0.5] This session's working directory is registered as project \`${hit.project}\` (${m.name || hit.name || ''}).`,
        `- Project card: ${pack}/card.md`,
        m.entrySkill ? `- Entry skill: ${m.entrySkill}. Documentation and knowledge live under ${pack}/.` : null,
        `- Before acting, recall relevant lessons: tool \`agenthub_recall\` (or \`pctx recall ${hit.project} "<keywords>"\`). verified entries may be followed; candidate entries are leads only.`,
        '- Tools: agenthub_context, agenthub_recall, agenthub_remember, agenthub_bootstrap, agenthub_curate.',
        `- Follow ${pack}/project.yaml safety, and verify facts against code and evidence.`,
        `- Before modifying the Seed/Hub, read ${config.hubPath}/DEVELOPMENT.md; after changing Seed rules, pctx, templates or the plugin, update its version record and maintenance sections before finishing.`,
      ].filter(Boolean);
      const sp = agent.ctx?.systemPrompt
        ?? (typeof agent.ctx?.get === 'function' ? agent.ctx.get('systemPrompt') : undefined)
        ?? ctx.systemPrompt;
      if (!sp || typeof sp.section !== 'function') return;
      const dispose = sp.section({
        name: 'agenthub:project-context',
        order: 420,
        text: lines.join('\n'),
        interpolate: false,
        retirement: 'The AgentHub project context no longer applies.',
      });
      if (typeof dispose === 'function') disposers.set(agent.id, dispose);
    } catch {
      // AgentHub must never break agent creation.
    }
  });

  ctx.on('agent/disposed', ({ agent }) => {
    const d = disposers.get(agent?.id);
    if (d) {
      try { d(); } catch { /* ignore */ }
      disposers.delete(agent?.id);
    }
  });

  ctx.effect(() => () => {
    for (const d of disposers.values()) {
      try { d(); } catch { /* ignore */ }
    }
    disposers.clear();
  }, 'dsh-agenthub: prompt sections');
}

// In-task filtering. Queue every non-trivial top-level turn; the LLM curator
// decides what (if anything) is worth turning into a candidate.

const curatorTimers = new Map();
const curatorLocks = new Set();
// The last provider/model observed for a DSH turn. The visual optimizer uses it
// after a turn has ended, when the live requestContext may no longer exist.
let lastModelRoute = null;

const RECALL_STOP = new Set([
  '这个', '那个', '一个', '我们', '你们', '他们', '就是', '不是', '可以', '应该', '需要', '现在', '目前',
  '因为', '所以', '如果', '但是', '然后', '以及', '或者', '还是', '这样', '如何', '哪些', '怎么', '什么',
  '是否', '已经', '没有', '进行', '这里', '那里', '一下', '时候', '问题', '完全', '自动', '流程', '可能',
  '直接', '不过', '其实', '只是', '一些', '使用', '通过', '不能', '还要', '的是', '了这', '我这', '你的',
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'have', 'will', 'not', 'you', 'are', 'can', 'should',
  'could', 'would', 'about', 'into', 'onto', 'then', 'than', 'there', 'their', 'what', 'when', 'where',
  'which', 'while', 'each', 'every', 'some', 'any', 'all', 'but', 'also', 'just', 'like', 'more', 'most',
  'only', 'very', 'your', 'our', 'its', 'was', 'were', 'been', 'being', 'does', 'did', 'done', 'make',
  'made', 'such', 'using', 'use', 'used', 'get', 'got', 'please',
]);

function buildRecallQuery(text, maxTerms = 12) {
  const raw = String(text || '').toLowerCase();
  const out = [];
  const push = (t) => {
    const v = String(t || '').trim();
    if (!v || v.length < 2 || RECALL_STOP.has(v) || out.includes(v)) return;
    out.push(v);
  };
  for (const t of raw.match(/[a-z0-9][a-z0-9_.-]{1,}/g) || []) push(t);
  for (const run of raw.match(/[\u4e00-\u9fff]+/g) || []) {
    // Chinese text has no whitespace between words. Character bigrams are a
    // cheap lexical index that pctx's substring scoring already understands.
    for (let i = 0; i + 2 <= run.length; i += 1) push(run.slice(i, i + 2));
  }
  return out.slice(0, maxTerms).join(' ');
}

function installAutoRecall(ctx, config) {
  const seenByAgent = new WeakMap();
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    try {
      try { const rt = curatorRoute(payload.agent); if (rt) lastModelRoute = rt; } catch { /* ignore */ }
      if (!decision || decision.kind !== 'enter' || payload.signal?.aborted) return decision;
      const messages = Array.isArray(decision.messages) ? decision.messages : [];
      // Human prompts carry source.kind 'user'; subagent-task prompts may use another producer kind.
      // Take any user-role message except our own recall injection.
      const humans = messages.filter((m) => m?.role === 'user' && m.source?.kind !== 'agenthub-recall' && messageText(m));
      if (humans.length === 0) return decision;
      let seen = seenByAgent.get(payload.agent);
      if (!seen) {
        seen = new Set();
        seenByAgent.set(payload.agent, seen);
      }
      const unseen = humans.filter((m) => m.id && !seen.has(m.id));
      if (unseen.length === 0) return decision;
      for (const m of unseen) seen.add(m.id);
      const hit = await resolveProject(config, getCwd({ agent: payload.agent }, ctx));
      if (!hit) return decision;
      const query = buildRecallQuery(unseen.map(messageText).join('\n'), config.autoRecallQueryTerms);
      if (!query) return decision;
      // Automatic injection is verified-only and thresholded; candidates stay visible
      // only through the explicit agenthub_recall tool. Use capability flags so an
      // older local Seed without --status / --min-score still works in compat mode.
      const hubInfo = await hostHubInfo(config);
      if (!hubInfo.compatible) return decision;
      const args = ['recall', hit.project, query, '--limit', String(config.autoRecallLimit)];
      const hasStatus = hubInfo.features.includes('knowledge.recall.status');
      const hasMinScore = hubInfo.features.includes('knowledge.recall.min-score');
      if (hasStatus) args.push('--status', 'verified');
      if (hasMinScore) args.push('--min-score', String(config.autoRecallMinScore));
      const r = await jsonCall(config, args, config.autoRecallTimeoutMs);
      let entries = Array.isArray(r.data) ? r.data : [];
      if (!hasStatus) entries = entries.filter((e) => e?.status === 'verified');
      if (!hasMinScore) entries = entries.filter((e) => typeof e?.score !== 'number' || e.score >= config.autoRecallMinScore);
      entries = entries.slice(0, config.autoRecallLimit);
      if (entries.length === 0) return decision;
      const recallText = formatRecallMessage(hit.project, entries, config.autoRecallSnippet);
      return { ...decision, messages: [...messages, makeRecallMessage(recallText)] };
    } catch {
      return decision;
    }
  }, { prepend: true });
}

function installAutoCapture(ctx, config) {
  const handled = new WeakMap();
  const skipIfTrivial = /^(好的|好|可以|行|继续|下一步|嗯|是的|对|ok|okay|thanks|谢谢|thanks!|thank you)[。.!！\s]*$/i;
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    try {
      if (!agent || signal?.aborted) return;
      const header = agent.session?.header || {};
      if (header.origin === 'subagent' || header.parentSession) return;
      const all = typeof agent.session?.deriveMessages === 'function' ? agent.session.deriveMessages() : null;
      if (!Array.isArray(all)) return;
      let ui = -1;
      for (let i = all.length - 1; i >= 0; i -= 1) {
        const m = all[i];
        if (m?.role === 'user' && m.source?.kind === 'user' && messageText(m)) { ui = i; break; }
      }
      if (ui < 0) return;
      const userMsg = all[ui];
      const uid = String(userMsg.id ?? '');
      if (!uid || handled.get(agent) === uid) return;
      const userText = messageText(userMsg);
      if (!userText || userText.replace(/\s+/g, '').length < 8 || skipIfTrivial.test(userText.trim())) return;
      let assistantText = '';
      let assistantId = '';
      for (let i = all.length - 1; i > ui; i -= 1) {
        if (all[i]?.role === 'assistant') {
          const t = messageText(all[i]);
          if (t) { assistantText = t; assistantId = String(all[i].id ?? ''); break; }
        }
      }
      if (!assistantText) return;
      const hit = await resolveProject(config, getCwd({ agent }, ctx));
      if (!hit) return;
      // requestContext may be gone by the time the delayed curator fires; keep
      // the provider/model chosen for this turn in the queue record.
      let routeAtTurn = null;
      try { routeAtTurn = curatorRoute(agent); } catch { /* ignore */ }
      if (routeAtTurn) lastModelRoute = routeAtTurn;
      const sessionId = String(agent.session?.id ?? '');
      const turnNo = Number(turn);
      if (!sessionId || !Number.isFinite(turnNo)) return;
      const rec = {
        id: `${Date.now()}-${randomUUID().slice(0, 8)}`,
        sessionId,
        turn: turnNo,
        userMessageId: uid,
        assistantMessageId: assistantId,
        provider: routeAtTurn?.provider || '',
        model: routeAtTurn?.model || '',
        createdAt: new Date().toISOString(),
        user: userText.slice(0, 3000),
        assistant: assistantText.slice(0, 4000),
      };

      // A new turn supersedes any unresolved prompt from an earlier turn in
      // this session. Unanswered turns are treated as "not sedimented".
      for (const [pendingKey, item] of pendingTurnKb) {
        if (item.sessionId !== sessionId) continue;
        pendingTurnKb.delete(pendingKey);
        if (item.turn !== turnNo) {
          try {
            updateSessionKb(sessionId, (s) => {
              if (s.outcomes[String(item.turn)] === 'pending') s.outcomes[String(item.turn)] = 'skipped';
            });
          } catch { /* ignore sidecar write failure */ }
        }
      }

      const policy = readSessionKb(sessionId).policy;
      if (policy === 'off') {
        updateSessionKb(sessionId, (s) => { s.lastTurn = turnNo; s.outcomes[String(turnNo)] = 'off'; });
        handled.set(agent, uid);
        return;
      }
      if (policy === 'auto') {
        await writeCurationRecord(config, hit.project, rec);
        updateSessionKb(sessionId, (s) => { s.lastTurn = turnNo; s.outcomes[String(turnNo)] = 'auto'; });
        handled.set(agent, uid);
        if (config.curator) scheduleCurator(ctx, config, hit.project, agent);
        return;
      }

      // Default policy: 'ask'. Hold the turn in memory only. Nothing is put in
      // curation-queue until the user explicitly chooses 本次沉淀 / 持续沉淀.
      pendingTurnKb.set(`${sessionId}:${turnNo}`, {
        sessionId, turn: turnNo, rec, agent, project: hit.project, createdAt: Date.now(),
      });
      updateSessionKb(sessionId, (s) => { s.lastTurn = turnNo; s.outcomes[String(turnNo)] = 'pending'; });
      handled.set(agent, uid);
    } catch {
      // Queueing failures must never break the turn.
    }
  });
}

const CURATOR_SYSTEM = `You are AgentHub's knowledge curator. You read queued recent turns from a software project and decide whether they contain a durable, reusable lesson worth recalling in later sessions.

Return STRICT JSON only, no markdown:
{"entries":[{"title":"...","kind":"short category (suggested: procedure|pitfall|decision|requirement|suspected-risk)","body":"...","triggers":["..."],"confidence":"low|medium|high"}]}

Rules:
- Extract only durable technical knowledge: confirmed procedures, pitfalls, root causes, decisions, requirements, or explicitly flagged suspected risks.
- Do NOT record small talk, unanswered questions, meta-discussion about the assistant or tooling itself, temporary UI state, secrets, passwords, or one-off facts that are already obvious from the code.
- Prefer an existing knowledge entry over creating a near-duplicate; if an existing entry already covers the lesson, return {"entries":[]} for it.
- title: one concrete sentence. body: concise, actionable, include the concrete command/path/symptom/why; max 1000 characters.
- triggers: 3-8 keywords (include Chinese and English terms when useful).
- confidence: low for inference/unverified, medium for tested but not reproducible, high for directly verified facts.
- At most 2 entries. If nothing reusable, return {"entries":[]}.
- New entries are always review candidates; never claim verified-by-user.`;

function curatorRoute(agent) {
  const rc = typeof agent?.session?.requestContext === 'function' ? agent.session.requestContext() : undefined;
  if (rc?.provider && rc?.model) return { provider: rc.provider, model: rc.model };
  const hdr = typeof agent?.session?.requestHeader === 'function' ? agent.session.requestHeader() : undefined;
  if (hdr?.config?.provider && hdr?.config?.model) return { provider: hdr.config.provider, model: hdr.config.model };
  return null;
}

function parseCuratorJson(text) {
  const s = String(text || '');
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i < 0 || j <= i) throw new Error('curator output does not contain a JSON object');
  const obj = JSON.parse(s.slice(i, j + 1));
  if (!obj || !Array.isArray(obj.entries)) throw new Error('curator output is missing the entries array');
  return obj;
}

async function callCuratorLlm(ctx, route, prompt, config) {
  const llm = ctx.get('llm');
  if (!llm || typeof llm.stream !== 'function') throw new Error('llm service unavailable');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), config.curatorTimeoutMs);
  let text = '';
  try {
    const msg = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'agenthub-curator' },
    };
    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      system: CURATOR_SYSTEM,
      messages: [msg],
      // Two concise entries can exceed 800 tokens when a turn is long; 1800
      // avoids JSON truncated mid-array (the previous 800 caused parse errors).
      maxTokens: 1800,
      temperature: 0.2,
      signal: ac.signal,
    })) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
      else if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string' && !text) text += chunk.block.text;
    }
  } finally {
    clearTimeout(timer);
  }
  return text;
}

const KNOWLEDGE_EDITOR_SYSTEM = `You are AgentHub's knowledge editor. You help the user refine one existing knowledge entry through a short conversation and return a concrete edit proposal.

Return STRICT JSON only, no markdown:
{"message":"concise explanation in Chinese for the user","proposed":{"title":"...","kind":"short category (suggested: procedure|pitfall|decision|requirement|suspected-risk)","body":"...","triggers":["..."],"confidence":"low|medium|high|absolute"}}

Rules:
- Follow the user's latest instruction. They may ask to rewrite, clarify, shorten, add a caveat, change tags, or change the confidence level.
- Preserve factual accuracy. Do not invent facts, commands, paths or evidence that are not present in the current entry or the conversation; if something is missing, say so in message and leave the proposal conservative.
- Keep title concise (<=200 chars), body actionable and <=2000 chars, triggers 1-12 short tags. kind may be any short user-defined category; keep the current kind unless the user asks to change it. confidence must be one of low/medium/high/absolute (the UI shows them as 低/中/高/绝对可信); keep it unless the user asks to change it. Never invent other confidence labels.
- Never change the entry's status, never mark anything verified, never add secrets or personal data.
- If the user only asks a question, put a clear answer in message and return the current values unchanged in proposed.`;

function buildKnowledgeEditorPrompt(entry, history, instruction) {
  const safeHistory = (Array.isArray(history) ? history : []).slice(-10).map((m) => {
    const role = m?.role === 'assistant' ? 'ASSISTANT' : 'USER';
    const text = String(m?.text ?? '').slice(0, 2000);
    return `${role}:\n${text}`;
  }).join('\n\n') || '(no previous discussion)';
  const current = {
    id: entry.id, title: entry.title, kind: entry.kind, confidence: entry.confidence,
    triggers: Array.isArray(entry.triggers) ? entry.triggers : [], body: String(entry.body || '').slice(0, 6000),
    status: entry.status,
  };
  return [
    '## Current entry',
    JSON.stringify(current, null, 2),
    '',
    '## Conversation so far',
    safeHistory,
    '',
    '## Latest user instruction',
    String(instruction).slice(0, 4000),
    '',
    'Return the JSON object only.',
  ].join('\n');
}

function parseKnowledgeEditorJson(text) {
  const s = String(text || '');
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i < 0 || j <= i) throw new Error('AI 没有返回有效的 JSON');
  const obj = JSON.parse(s.slice(i, j + 1));
  if (!obj || typeof obj !== 'object') throw new Error('AI 返回结构无效');
  return obj;
}

async function callKnowledgeEditorLlm(ctx, route, prompt, config) {
  const llm = ctx.get('llm');
  if (!llm || typeof llm.stream !== 'function') throw new Error('llm service unavailable');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), config.curatorTimeoutMs);
  let text = '';
  try {
    const msg = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'agenthub-editor' },
    };
    for await (const chunk of llm.stream({
      provider: route.provider, model: route.model,
      system: KNOWLEDGE_EDITOR_SYSTEM, messages: [msg],
      maxTokens: 2000, temperature: 0.2, signal: ac.signal,
    })) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
      else if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string' && !text) text += chunk.block.text;
    }
  } finally {
    clearTimeout(timer);
  }
  return text;
}

function buildCuratorPrompt(project, records, existing, maxEntries) {
  const existingLines = existing.slice(0, 30).map((e) => `- ${e.id} [${e.status}] ${e.title}`).join('\n') || '(none)';
  let turns = records.map((r, i) => `### Queued turn ${i + 1} (session ${r.sessionId || '?'}, ${r.createdAt || ''})\nUSER:\n${r.user}\nASSISTANT:\n${r.assistant}`).join('\n\n');
  if (turns.length > 18000) turns = turns.slice(0, 18000) + '\n...[truncated]';
  return [
    `Project: ${project}`,
    '',
    '## Existing knowledge (do not duplicate)',
    existingLines,
    '',
    '## Queued turns',
    turns,
    '',
    `Extract up to ${maxEntries} candidate knowledge entries. Return the JSON object only.`,
  ].join('\n');
}

async function runCuratorForProject(ctx, config, project, agent) {
  const qdir = path.join(config.hubPath, 'projects', project, 'cache', 'curation-queue');
  let names = [];
  try {
    names = (await fs.readdir(qdir)).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return { processed: 0, created: [], remaining: 0 };
  }
  if (names.length === 0) return { processed: 0, created: [], remaining: 0 };
  if (curatorLocks.has(project)) return { skipped: true, processed: 0, created: [], remaining: names.length };
  curatorLocks.add(project);
  try {
    const batch = names.slice(0, config.curatorBatch);
    const records = [];
    for (const name of batch) {
      try {
        const rec = JSON.parse(await fs.readFile(path.join(qdir, name), 'utf8'));
        if (rec && typeof rec.user === 'string' && typeof rec.assistant === 'string') records.push(rec);
      } catch { /* skip malformed queue item */ }
    }
    if (records.length === 0) {
      for (const name of batch) { try { await fs.unlink(path.join(qdir, name)); } catch { /* ignore */ } }
      return { processed: batch.length, created: [], remaining: Math.max(0, names.length - batch.length) };
    }
    const captured = records.find((r) => typeof r.provider === 'string' && r.provider && typeof r.model === 'string' && r.model);
    const route = curatorRoute(agent)
      || (captured ? { provider: captured.provider, model: captured.model } : null);
    if (!route) throw new Error('no provider/model route on this session for the curator');
    lastModelRoute = route;
    const list = await jsonCall(config, ['recall', project, '--limit', '30']);
    const existing = Array.isArray(list.data) ? list.data : [];
    const prompt = buildCuratorPrompt(project, records, existing, config.curatorMaxEntries);
    const text = await callCuratorLlm(ctx, route, prompt, config);
    const parsed = parseCuratorJson(text);
    const created = [];
    for (const candidate of parsed.entries.slice(0, config.curatorMaxEntries)) {
      const title = String(candidate?.title || '').trim().slice(0, 240);
      const body = String(candidate?.body || '').trim();
      const kind = String(candidate?.kind || '').trim();
      const confidence = ['low', 'medium', 'high'].includes(String(candidate?.confidence)) ? String(candidate.confidence) : 'low';
      const triggers = Array.isArray(candidate?.triggers) ? candidate.triggers.map((t) => String(t).trim()).filter(Boolean) : [];
      if (!title || !body || !kind) continue;
      const sources = [...new Set(records.map((r) => r.sessionId).filter(Boolean))].map((s) => `session:${s}`);
      sources.push('auto:curator');
      const args = ['remember', project, '--title', title, '--kind', kind, '--status', 'candidate', '--confidence', confidence,
        '--triggers', triggers.slice(0, 10).join(','), '--body', body];
      for (const s of sources) args.push('--source', s);
      const r = await jsonCall(config, args, 15000);
      if (r.data?.ok) created.push(r.data.id);
    }
    for (const name of batch) { try { await fs.unlink(path.join(qdir, name)); } catch { /* ignore */ } }
    return { processed: batch.length, created, remaining: Math.max(0, names.length - batch.length) };
  } finally {
    curatorLocks.delete(project);
  }
}

function scheduleCurator(ctx, config, project, agent, delayMs = config.curatorDelayMs) {
  if (!config.curator || !agent?.id) return;
  const key = String(agent.id);
  const previous = curatorTimers.get(key);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    curatorTimers.delete(key);
    runCuratorForProject(ctx, config, project, agent)
      .then((res) => {
        if (res && res.remaining > 0) scheduleCurator(ctx, config, project, agent, 1500);
      })
      .catch(() => { /* retry on a later turn; leave queued records */ });
  }, Math.max(0, delayMs));
  timer.unref?.();
  curatorTimers.set(key, timer);
}

// ---------------------------------------------------------------------------
// Host operations for the Client panel and /agenthub command
// ---------------------------------------------------------------------------

function jsonHttp(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function readJsonBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? body : {};
  } catch {
    return {};
  }
}

function readManifestFile(hubPath) {
  const seedPath = path.join(hubPath, 'seed.json');
  if (!existsSync(seedPath)) return { manifest: null, error: null };
  try {
    const manifest = readJsonFileSync(seedPath);
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      return { manifest: null, error: 'seed.json 顶层不是 JSON 对象' };
    }
    return { manifest, error: null };
  } catch (err) {
    return { manifest: null, error: String(err?.message ?? err) };
  }
}

/** Read the Seed manifest + pctx capabilities and decide compatibility. */
async function hostHubInfo(config) {
  const hubPath = config.hubPath;
  const hubExists = Boolean(hubPath) && existsSync(hubPath);
  if (!existsSync(config.pctxPath)) {
    const fallbackPctx = path.join(hubPath, 'tools', 'pctx', 'pctx.py');
    if (existsSync(fallbackPctx)) config.pctxPath = fallbackPctx;
  }
  const hubYaml = existsSync(path.join(hubPath, 'hub.yaml'));
  const pctxFile = existsSync(config.pctxPath);
  const { manifest, error: manifestError } = readManifestFile(hubPath);
  let cap = null;
  let runtime = null;
  let runtimeError = null;
  let capError = '';
  if (hubYaml && pctxFile) {
    try {
      runtime = await resolvePythonRuntime(config);
    } catch (err) {
      runtimeError = err;
    }
    if (runtime) {
      const r = await jsonCall(config, ['capabilities'], 8000);
      if (r.data && typeof r.data === 'object' && r.data.ok) cap = r.data;
      else capError = String(r.stderr || r.stdout || r.error || 'pctx capabilities failed').trim().slice(0, 600);
    }
  }
  let rawContract = manifest?.contractVersion;
  if (!Number.isInteger(rawContract)) rawContract = cap?.contractVersion;
  const contractVersion = Number.isInteger(rawContract) ? rawContract : null;
  const manifestFeatures = Array.isArray(manifest?.features) ? manifest.features.map(String) : [];
  const capFeatures = Array.isArray(cap?.features) ? cap.features.map(String) : [];
  let compat = 'ok';
  let message = '';
  if (!hubExists) {
    compat = 'uninitialized';
    message = !hubPath
      ? '未绑定 Hub 目录'
      : `Hub 目录不存在：${hubPath}。绑定路径可能来自另一台设备、磁盘未挂载或目录已移动；请切换到已有 Seed 或重新安装。`;
  } else if (!hubYaml || !pctxFile) {
    compat = 'uninitialized';
    message = !hubYaml ? `目录中没有 hub.yaml，可能不是 AgentHub Seed：${hubPath}` : `Seed 不完整：缺少 ${config.pctxPath}`;
  } else if (manifestError) {
    compat = 'invalid_seed';
    message = `seed.json 无法解析：${manifestError}`;
  } else if (contractVersion !== null && contractVersion > MAX_SUPPORTED_CONTRACT) {
    compat = 'plugin_too_old';
    message = `Seed contractVersion=${contractVersion} 超出本插件支持范围（${MIN_SUPPORTED_CONTRACT}..${MAX_SUPPORTED_CONTRACT}），请升级 DSH 插件。`;
  } else if (contractVersion !== null && contractVersion < MIN_SUPPORTED_CONTRACT) {
    compat = 'seed_too_old';
    message = `Seed contractVersion=${contractVersion} 低于本插件最低要求 ${MIN_SUPPORTED_CONTRACT}，请升级 Hub Seed。`;
  } else if (runtimeError) {
    compat = 'runtime_error';
    message = `无法运行 pctx：${String(runtimeError?.message ?? runtimeError)}`;
  } else if (!manifest) {
    compat = 'legacy';
    message = '旧版 Seed：没有 seed.json，按基础能力兼容模式运行；建议升级 Hub Seed。';
  } else if (contractVersion === null) {
    compat = 'legacy';
    message = 'Seed 未声明 contractVersion，按基础能力兼容模式运行。';
  } else if (capError) {
    if (/invalid choice.*capabilities|unknown command.*capabilities|不存在.*capabilities/i.test(capError)) {
      compat = 'legacy_capabilities_missing';
      message = 'Seed 的 pctx 没有 capabilities 命令（可能被旧版本覆盖），按基础能力兼容模式运行。';
    } else {
      compat = 'pctx_error';
      message = `pctx capabilities 执行失败：${capError}`;
    }
  } else if (!cap) {
    compat = 'legacy_capabilities_missing';
    message = 'Seed 的 pctx 没有 capabilities 命令（可能被旧版本覆盖），按基础能力兼容模式运行。';
  }
  const compatible = ['ok', 'legacy', 'legacy_capabilities_missing'].includes(compat);
  let features = [];
  if (compatible) {
    if (capFeatures.length) features = capFeatures;
    else if (manifestFeatures.length) features = manifestFeatures;
    else features = LEGACY_FEATURES.slice();
  }
  return {
    hubPath,
    initialized: hubYaml && pctxFile,
    hubYaml,
    pctxFile,
    seedFile: Boolean(manifest),
    seedVersion: manifest?.seedVersion || cap?.seedVersion || null,
    contractVersion,
    minPluginVersion: manifest?.minPluginVersion || null,
    pctxVersion: cap?.pctxVersion || manifest?.pctxVersion || null,
    pluginVersion: PLUGIN_VERSION,
    supportedContract: { min: MIN_SUPPORTED_CONTRACT, max: MAX_SUPPORTED_CONTRACT },
    compatible,
    compat,
    message,
    features,
    runtime: runtime
      ? { ok: true, source: runtime.source, label: runtime.label, python: runtime.python, version: runtime.version, yamlVersion: runtime.yamlVersion }
      : { ok: false, message: runtimeError ? String(runtimeError?.message ?? runtimeError) : (hubYaml && pctxFile ? '未检查' : 'Seed 不完整，未执行 Python 环境检查') },
    seedSources: config.seedSources || [],
    officialSeedRepo: config.officialSeedRepo || DEFAULTS.officialSeedRepo,
    officialPluginRepo: config.officialPluginRepo || DEFAULTS.officialPluginRepo,
    binding: config.binding || { path: hubBindingPath(), source: 'config', boundAt: null },
    envOverride: Boolean(process.env.AGENTHUB_HOME && process.env.AGENTHUB_HOME.trim()),
  };
}

function configForHub(config, hubPath) {
  const chosen = normalizeHubPath(hubPath);
  return {
    ...config,
    hubPath: chosen,
    pctxPath: path.join(chosen, 'tools', 'pctx', 'pctx.py'),
    binding: { ...(config.binding || {}), path: hubBindingPath() },
  };
}

async function bindExistingHub(config, targetRaw, source = 'local') {
  const target = normalizeHubPath(targetRaw);
  if (!target) throw new Error('Hub 路径不能为空');
  if (!existsSync(target)) throw new Error(`Hub 目录不存在：${target}`);
  const probe = configForHub(config, target);
  const info = await hostHubInfo(probe);
  if (!info.initialized) throw new Error(info.message || '目标目录不是有效的 AgentHub Seed。');
  if (!info.compatible) throw new Error(info.message || 'Seed 版本与当前插件不兼容。');
  const boundAt = new Date().toISOString();
  writeHubBinding({
    hubPath: target,
    source,
    seedVersion: info.seedVersion || null,
    contractVersion: info.contractVersion,
    pluginVersion: PLUGIN_VERSION,
    boundAt,
  });
  appendPluginLog('info', 'hub bound', `${target} seed=${info.seedVersion || '?'} contract=${info.contractVersion ?? '?'}`);
  config.hubPath = target;
  config.pctxPath = probe.pctxPath;
  config.binding = { path: hubBindingPath(), source, boundAt };
  clearCuratorRuntime();
  return hostHubInfo(config);
}

async function hostHubBind(config, body) {
  return bindExistingHub(config, String(body?.hubPath ?? '').trim(), 'local');
}

function zipCrc32(buf) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/**
 * Pure Node ZIP extraction: no tar/powershell/unzip binary is required, which
 * keeps Seed install working on clean Windows/macOS/Linux machines. It rejects
 * absolute paths, .. traversal, symlink entries and oversized archives.
 */
function extractZipBuffer(buf, destDir) {
  const root = path.resolve(destDir);
  mkdirSync(root, { recursive: true });
  if (buf.length < 22) throw new Error('解压失败：不是有效的 ZIP 文件（文件过短）');
  let eocd = -1;
  const lowest = Math.max(0, buf.length - 22 - 0xFFFF);
  for (let i = buf.length - 22; i >= lowest; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('解压失败：不是有效的 ZIP 文件（找不到中央目录）');
  if (buf.readUInt16LE(eocd + 4) !== 0 || buf.readUInt16LE(eocd + 6) !== 0) {
    throw new Error('解压失败：不支持分卷 ZIP');
  }
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (totalEntries === 0xFFFF || cdOffset === 0xFFFFFFFF || cdSize === 0xFFFFFFFF) {
    throw new Error('解压失败：不支持 ZIP64 归档');
  }
  if (cdOffset + cdSize > buf.length) throw new Error('解压失败：ZIP 中央目录越界');
  const MAX_ENTRIES = 20000;
  const MAX_TOTAL_UNCOMPRESSED = 256 * 1024 * 1024;
  if (totalEntries > MAX_ENTRIES) throw new Error('解压失败：ZIP 文件条目过多');
  let ptr = cdOffset;
  let totalUncompressed = 0;
  let files = 0;
  for (let i = 0; i < totalEntries; i += 1) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('解压失败：ZIP 中央目录损坏');
    }
    const entryPtr = ptr;
    const flags = buf.readUInt16LE(ptr + 8);
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const extAttrs = buf.readUInt32LE(ptr + 38);
    const localOffset = buf.readUInt32LE(ptr + 42);
    if (ptr + 46 + nameLen + extraLen + commentLen > buf.length) throw new Error('解压失败：ZIP 条目元数据越界');
    if (flags & 0x0001) throw new Error('解压失败：不支持加密 ZIP');
    const rawName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    ptr += 46 + nameLen + extraLen + commentLen;
    if (!rawName) continue;
    if (rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName) || rawName.includes('\0')) {
      throw new Error(`解压失败：发现非法绝对路径条目 ${rawName}`);
    }
    const segments = rawName.split('/').filter((s) => s && s !== '.');
    if (segments.some((s) => s === '..')) throw new Error(`解压失败：发现路径穿越条目 ${rawName}`);
    if (segments.length === 0) continue;
    const target = path.resolve(root, ...segments);
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`解压失败：条目超出目标目录 ${rawName}`);
    }
    const unixMode = (extAttrs >>> 16) & 0xFFFF;
    if ((unixMode & 0xF000) === 0xA000) throw new Error(`解压失败：不支持符号链接条目 ${rawName}`);
    if (rawName.endsWith('/')) {
      mkdirSync(target, { recursive: true });
      continue;
    }
    if (method !== 0 && method !== 8) throw new Error(`解压失败：不支持的 ZIP 压缩方式 ${method}`);
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED) throw new Error('解压失败：ZIP 解压后体积过大');
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`解压失败：本地文件头损坏 ${rawName}`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > buf.length) throw new Error(`解压失败：文件数据越界 ${rawName}`);
    const compressed = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) {
      data = compressed;
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, uncompSize) });
      } catch (err) {
        throw new Error(`解压失败：${rawName} 的压缩数据损坏（${String(err?.message ?? err)}）`);
      }
    }
    if (data.length !== uncompSize) throw new Error(`解压失败：${rawName} 解压大小不一致`);
    if (zipCrc32(data) !== buf.readUInt32LE(entryPtr + 16)) throw new Error(`解压失败：${rawName} CRC 校验失败`);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, data, { mode: 0o644 });
    files += 1;
  }
  if (files === 0) throw new Error('解压失败：ZIP 中没有文件');
  return files;
}

async function extractZip(zipPath, destDir) {
  return extractZipBuffer(await fs.readFile(zipPath), destDir);
}

async function findSeedRoot(dir, depth = 0) {
  if (existsSync(path.join(dir, 'hub.yaml')) && existsSync(path.join(dir, 'seed.json'))) return dir;
  if (depth >= 3) return null;
  let entries = [];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return null; }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const found = await findSeedRoot(path.join(dir, ent.name), depth + 1);
    if (found) return found;
  }
  return null;
}

async function hostHubInit(config, body) {
  const target = normalizeHubPath(String(body?.targetPath ?? '').trim());
  const url = String(body?.url ?? '').trim();
  const sourceLabel = String(body?.sourceId || body?.sourceLabel || 'remote').trim();
  if (!target) throw new Error('目标 Hub 目录不能为空');
  if (!url) throw new Error('请选择下载源或填写 Seed 压缩包 URL');
  try { await resolvePythonRuntime(config); } catch (err) { throw new Error(`运行环境未就绪，无法安装 Seed：${String(err?.message ?? err)}`); }
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error(`无效的 Seed URL：${url}`); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Seed URL 只支持 http/https 压缩包地址');
  let targetExisted = false;
  let targetEmpty = false;
  if (existsSync(target)) {
    targetExisted = true;
    const ents = await fs.readdir(target);
    targetEmpty = ents.length === 0;
    if (!targetEmpty) throw new Error(`目标目录已存在且非空：${target}。请选择空目录或新目录，避免覆盖现有文件。`);
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agenthub-seed-'));
  let createdTarget = false;
  try {
    if (!targetExisted) { await fs.mkdir(target, { recursive: true }); createdTarget = true; }
    const zipPath = path.join(tmp, 'seed.zip');
    let res;
    try {
      res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120000) });
    } catch (err) {
      throw new Error(`下载 Seed 失败：${String(err?.message ?? err)}`);
    }
    if (!res.ok) throw new Error(`下载 Seed 失败：HTTP ${res.status} ${res.statusText}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 100) throw new Error('下载的 Seed 压缩包为空或不完整');
    await fs.writeFile(zipPath, buf);
    const extractDir = path.join(tmp, 'extract');
    await fs.mkdir(extractDir, { recursive: true });
    await extractZip(zipPath, extractDir);
    const root = await findSeedRoot(extractDir);
    if (!root) throw new Error('下载包中没有找到同时包含 hub.yaml 和 seed.json 的 AgentHub Seed 根目录');
    const entries = await fs.readdir(root, { withFileTypes: true });
    for (const ent of entries) {
      await fs.cp(path.join(root, ent.name), path.join(target, ent.name), { recursive: true, force: true });
    }
    const info = await hostHubInfo(configForHub(config, target));
    if (!info.initialized) throw new Error(info.message || '下载内容不是有效的 AgentHub Seed');
    if (!info.compatible) throw new Error(info.message || 'Seed 版本与当前插件不兼容');
    const boundAt = new Date().toISOString();
    writeHubBinding({
      hubPath: target, source: sourceLabel, url,
      seedVersion: info.seedVersion || null, contractVersion: info.contractVersion,
      pluginVersion: PLUGIN_VERSION, boundAt,
    });
    config.hubPath = target;
    config.pctxPath = path.join(target, 'tools', 'pctx', 'pctx.py');
    config.binding = { path: hubBindingPath(), source: sourceLabel, url, boundAt };
    clearCuratorRuntime();
    return await hostHubInfo(config);
  } catch (err) {
    // Do not delete a target that existed before; if we created it this call,
    // remove the partial content so a failed initialization can be retried.
    if (createdTarget || (targetExisted && targetEmpty)) {
      try { await fs.rm(target, { recursive: true, force: true }); } catch { /* ignore best-effort cleanup */ }
    }
    throw err;
  } finally {
    try { await fs.rm(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function resolveSeedRecordForInstall(repo, tag) {
  let indexErr = null;
  try {
    const idx = await fetchStaticReleaseIndex('seed', repo.full);
    const entry = idx.index.releases?.find((r) => r && r.tag === tag);
    if (entry) return { entry: resolveSeedIndexEntry(entry, repo.full), source: 'index' };
    indexErr = new Error('静态版本索引中没有该 tag');
  } catch (err) {
    indexErr = err;
  }
  const cached = readStoredReleaseIndex('seed', repo.full);
  const cachedEntry = cached?.index?.releases?.find((r) => r && r.tag === tag);
  if (cachedEntry) return { entry: resolveSeedIndexEntry(cachedEntry, repo.full), source: 'cache' };

  // API fallback: only used when the static index is unavailable AND no cache
  // exists. It is not on the normal path anymore.
  let release;
  try {
    release = await githubJson(`https://api.github.com/repos/${repo.owner}/${repo.repo}/releases/tags/${encodeURIComponent(tag)}`);
  } catch (err) {
    throw new Error(`读取 Seed 版本 ${repo.full}@${tag} 失败：版本索引(${String(indexErr?.message ?? indexErr)})；GitHub API(${String(err?.message ?? err)})`);
  }
  if (!release || release.draft) throw new Error('目标 Seed Release 不存在或仍是 draft');
  const { manifest } = await readReleaseManifest(release, 'seed-release.json');
  if (!manifest) throw new Error('Release 缺少 seed-release.json，无法校验兼容性和完整性');
  const version = String(manifest.seedVersion || releaseTagVersion(tag, 'seed-v') || '').trim();
  const assetName = String(manifest.asset || `AgentHub-Seed-${version}.zip`).trim();
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const asset = assets.find((a) => a.name === assetName);
  if (!version || !asset) throw new Error('Release 元数据或资产不完整');
  return {
    source: 'github-api',
    entry: resolveSeedIndexEntry({
      version, tag, contractVersion: manifest.contractVersion, minPluginVersion: manifest.minPluginVersion,
      pctxVersion: manifest.pctxVersion, features: manifest.features, asset: assetName,
      sha256: manifest.sha256, size: manifest.size, downloadUrl: asset.browser_download_url || '',
      htmlUrl: release.html_url || '', sourceArchiveUrl: `https://codeload.github.com/${repo.full}/zip/refs/tags/${tag}`,
      prerelease: Boolean(release.prerelease), publishedAt: release.published_at || null,
    }, repo.full),
  };
}

async function hostSeedInstallRelease(config, body) {
  const repo = parseGithubRepo(String(body?.repo ?? '').trim() || config.officialSeedRepo);
  const tag = String(body?.tag ?? '').trim();
  if (!tag) throw new Error('请选择要安装的 Seed Release 版本');
  try { await resolvePythonRuntime(config); } catch (err) { throw new Error(`运行环境未就绪，无法安装 Seed：${String(err?.message ?? err)}`); }
  const record = await resolveSeedRecordForInstall(repo, tag);
  const entry = record.entry;
  const contract = Number.isInteger(entry.contractVersion) ? entry.contractVersion : null;
  if (contract === null) throw new Error('Release 元数据缺少 contractVersion，无法判断兼容性');
  if (contract > MAX_SUPPORTED_CONTRACT) {
    throw new Error(`Seed 契约 ${contract} 超出当前插件支持范围（${MIN_SUPPORTED_CONTRACT}..${MAX_SUPPORTED_CONTRACT}）。请先升级 dsh-agenthub 插件。`);
  }
  if (contract < MIN_SUPPORTED_CONTRACT) {
    throw new Error(`Seed 契约 ${contract} 低于当前插件最低要求 ${MIN_SUPPORTED_CONTRACT}，请选择更新的 Seed Release。`);
  }
  const version = entry.version;
  if (!version) throw new Error('Release 元数据缺少 seedVersion');
  if (entry.tag !== tag) {
    throw new Error(`Release tag ${entry.tag} 与所选 tag ${tag} 不一致`);
  }
  const assetName = entry.asset || `AgentHub-Seed-${version}.zip`;
  const expectedSha = String(entry.sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) throw new Error('Release 元数据缺少有效的 sha256');

  const targetRaw = String(body?.targetPath ?? '').trim();
  const target = normalizeHubPath(targetRaw || path.join(os.homedir(), 'AgentHub-Seeds', `v${version}`));
  if (!target) throw new Error('目标 Hub 目录不能为空');
  let targetExisted = false;
  let targetEmpty = false;
  if (existsSync(target)) {
    targetExisted = true;
    const ents = await fs.readdir(target);
    targetEmpty = ents.length === 0;
    if (!targetEmpty) throw new Error(`目标目录已存在且非空：${target}。请选择一个空目录或新目录（不会覆盖现有 Hub），或先手动备份后迁移项目。`);
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agenthub-release-'));
  let createdTarget = false;
  try {
    let archiveBuf = null;
    let archiveSha = '';
    let installSource = '';
    let assetError = '';
    try {
      if (!entry.downloadUrl) throw new Error('缺少 Release 资产下载地址');
      const buf = await githubDownloadUrl(entry.downloadUrl, 300000);
      const got = sha256Bytes(buf);
      if (got !== expectedSha) throw new Error(`下载的 Seed 校验失败：sha256 ${got} != 期望 ${expectedSha}`);
      archiveBuf = buf; archiveSha = got; installSource = 'release-asset';
    } catch (err) {
      const message = String(err?.message ?? err);
      if (message.includes('校验失败')) throw err;
      assetError = message;
    }
    if (!archiveBuf) {
      try {
        if (!entry.sourceArchiveUrl) throw new Error('缺少源码归档地址');
        archiveBuf = await githubDownloadUrl(entry.sourceArchiveUrl, 300000);
        archiveSha = sha256Bytes(archiveBuf);
        installSource = 'tag-archive';
      } catch (err) {
        throw new Error(`下载 Seed 失败：Release 资产(${assetError || '不可用'})；Git tag 源码归档(${String(err?.message ?? err)})`);
      }
    }
    const zipPath = path.join(tmp, 'seed.zip');
    await fs.writeFile(zipPath, archiveBuf);
    const extractDir = path.join(tmp, 'extract');
    await fs.mkdir(extractDir, { recursive: true });
    await extractZip(zipPath, extractDir);
    const root = await findSeedRoot(extractDir);
    if (!root) throw new Error('下载的 Release 中没有找到同时包含 hub.yaml 和 seed.json 的 AgentHub Seed 根目录');
    if (!targetExisted) { await fs.mkdir(target, { recursive: true }); createdTarget = true; }
    const entries = await fs.readdir(root, { withFileTypes: true });
    for (const ent of entries) {
      await fs.cp(path.join(root, ent.name), path.join(target, ent.name), { recursive: true, force: true });
    }

    // Optional migration: copy the old Hub's user data (projects/) into the new
    // versioned Hub. The old Hub is never modified or deleted.
    const copyFromRaw = String(body?.copyProjectsFrom ?? '').trim();
    if (copyFromRaw) {
      const copyFrom = normalizeHubPath(copyFromRaw);
      const oldProjects = path.join(copyFrom, 'projects');
      if (copyFrom !== target && existsSync(oldProjects)) {
        await fs.cp(oldProjects, path.join(target, 'projects'), { recursive: true, force: true });
      }
    }

    const info = await hostHubInfo(configForHub(config, target));
    if (!info.initialized) throw new Error(info.message || '下载内容不是有效的 AgentHub Seed');
    if (!info.compatible) throw new Error(info.message || 'Seed 版本与当前插件不兼容');
    if (String(info.seedVersion || '') !== version) {
      throw new Error(`安装内容版本 ${info.seedVersion || '未知'} 与目标版本 ${version} 不一致`);
    }
    const boundAt = new Date().toISOString();
    const releaseMeta = {
      repo: repo.full, tag, version, asset: assetName, sha256: archiveSha,
      releaseAssetSha256: expectedSha, installSource,
      publishedAt: entry.publishedAt || null, htmlUrl: entry.htmlUrl || null,
      resolvedFrom: record.source,
    };
    writeHubBinding({
      hubPath: target, source: 'github-release',
      seedVersion: info.seedVersion || null, contractVersion: info.contractVersion,
      pluginVersion: PLUGIN_VERSION, boundAt, release: releaseMeta,
    });
    appendPluginLog('info', 'seed release installed', `${repo.full}@${tag} v${version} -> ${target} source=${installSource}`);
    config.hubPath = target;
    config.pctxPath = path.join(target, 'tools', 'pctx', 'pctx.py');
    config.binding = { path: hubBindingPath(), source: 'github-release', boundAt, release: releaseMeta };
    clearCuratorRuntime();
    releaseListCache.delete(repo.full.toLowerCase());
    return await hostHubInfo(config);
  } catch (err) {
    if (createdTarget || (targetExisted && targetEmpty)) {
      try { await fs.rm(target, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw err;
  } finally {
    try { await fs.rm(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function releaseVersionParts(value) {
  const m = String(value || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' };
}

function sortReleasesNewestFirst(releases) {
  return [...(Array.isArray(releases) ? releases : [])].sort((a, b) => {
    const A = releaseVersionParts(a?.version);
    const B = releaseVersionParts(b?.version);
    if (A && B) {
      for (let i = 0; i < 3; i += 1) if (A.nums[i] !== B.nums[i]) return B.nums[i] - A.nums[i];
      if (A.pre !== B.pre) return A.pre ? 1 : -1; // stable release wins over prerelease
      if (A.pre && B.pre) return B.pre.localeCompare(A.pre);
    } else if (A || B) {
      return A ? -1 : 1;
    }
    return String(b?.publishedAt || '').localeCompare(String(a?.publishedAt || ''));
  });
}

async function hostSeedReleases(config, body) {
  const repoInput = String(body?.repo ?? '').trim() || config.officialSeedRepo;
  const repo = parseGithubRepo(repoInput);
  const base = {
    ok: true, repo: repo.full,
    official: repo.full.toLowerCase() === String(config.officialSeedRepo).toLowerCase(),
    pluginVersion: PLUGIN_VERSION,
    supportedContract: { min: MIN_SUPPORTED_CONTRACT, max: MAX_SUPPORTED_CONTRACT },
  };
  let indexError = null;
  try {
    const idx = await fetchStaticReleaseIndex('seed', repo.full);
    return {
      ...base, source: 'index', fetchedAt: new Date().toISOString(), indexUpdatedAt: idx.index.updatedAt || null,
      releases: sortReleasesNewestFirst(idx.index.releases.filter((e) => e && e.version && e.tag).map((e) => seedIndexEntryToUi(e, repo.full))),
    };
  } catch (err) {
    indexError = err;
  }
  let apiError = null;
  try {
    const result = await listSeedReleases(config, repo.full);
    return { ...base, source: 'github-api', fetchedAt: new Date().toISOString(), releases: sortReleasesNewestFirst(result.releases) };
  } catch (err) {
    apiError = err;
  }
  const cached = readStoredReleaseIndex('seed', repo.full);
  if (cached?.index && Array.isArray(cached.index.releases)) {
    return {
      ...base, source: 'cache', fetchedAt: new Date().toISOString(), cacheSavedAt: cached.fetchedAt || null, indexUpdatedAt: cached.index.updatedAt || null,
      warning: `仓库版本索引与 GitHub API 均不可用；显示本地缓存（${cached.fetchedAt || '时间未知'}）`,
      releases: sortReleasesNewestFirst(cached.index.releases.filter((e) => e && e.version && e.tag).map((e) => seedIndexEntryToUi(e, repo.full))),
    };
  }
  throw new Error(`读取 Seed 版本失败：版本索引(${String(indexError?.message ?? indexError)})；GitHub API(${String(apiError?.message ?? apiError)})`);
}

async function hostPluginReleases(config, body) {
  const repoInput = String(body?.repo ?? '').trim() || config.officialPluginRepo;
  const repo = parseGithubRepo(repoInput);
  const base = {
    ok: true, repo: repo.full,
    official: repo.full.toLowerCase() === String(config.officialPluginRepo).toLowerCase(),
    pluginVersion: PLUGIN_VERSION,
  };
  const hub = await hostHubInfo(config).catch(() => null);
  const boundContract = Number.isInteger(hub?.contractVersion) ? hub.contractVersion : null;
  let indexError = null;
  try {
    const idx = await fetchStaticReleaseIndex('plugin', repo.full);
    return {
      ...base, source: 'index', fetchedAt: new Date().toISOString(), indexUpdatedAt: idx.index.updatedAt || null,
      releases: sortReleasesNewestFirst(idx.index.releases.filter((e) => e && e.version && e.tag).map((e) => pluginIndexEntryToUi(e, repo.full, boundContract))),
    };
  } catch (err) {
    indexError = err;
  }
  let apiError = null;
  try {
    const result = await listPluginReleases(config, repo.full);
    return { ...base, source: 'github-api', fetchedAt: new Date().toISOString(), releases: sortReleasesNewestFirst(result.releases) };
  } catch (err) {
    apiError = err;
  }
  const cached = readStoredReleaseIndex('plugin', repo.full);
  if (cached?.index && Array.isArray(cached.index.releases)) {
    return {
      ...base, source: 'cache', fetchedAt: new Date().toISOString(), cacheSavedAt: cached.fetchedAt || null, indexUpdatedAt: cached.index.updatedAt || null,
      warning: `仓库版本索引与 GitHub API 均不可用；显示本地缓存（${cached.fetchedAt || '时间未知'}）`,
      releases: sortReleasesNewestFirst(cached.index.releases.filter((e) => e && e.version && e.tag).map((e) => pluginIndexEntryToUi(e, repo.full, boundContract))),
    };
  }
  throw new Error(`读取插件版本失败：版本索引(${String(indexError?.message ?? indexError)})；GitHub API(${String(apiError?.message ?? apiError)})`);
}

async function hostState(config, cwd) {
  const hub = await hostHubInfo(config);
  if (!hub.compatible) {
    return { hubPath: hub.hubPath, cwd: cwd || '', projects: [], resolved: null, autoResolved: null, hub };
  }
  const list = await jsonCall(config, ['list']);
  if (!Array.isArray(list.data)) {
    throw new Error((list.stderr || list.stdout || 'pctx list failed').trim().slice(0, 800));
  }
  const projects = [];
  for (const item of list.data) {
    const show = await showProject(config, item.id);
    const m = show?.manifest || {};
    const pdir = path.join(config.hubPath, 'projects', item.id);
    let curationQueued = 0;
    try {
      curationQueued = (await fs.readdir(path.join(pdir, 'cache', 'curation-queue'))).filter((n) => n.endsWith('.json')).length;
    } catch { /* queue does not exist yet */ }
    projects.push({
      id: item.id,
      name: item.name || m.name || '',
      status: item.status || m.status || '',
      root: item.root || m.root || '',
      description: item.description || m.description || '',
      entrySkill: m.entrySkill || null,
      adapters: Array.isArray(m.adapters) ? m.adapters : [],
      knowledge: await knowledgeCounts(pdir),
      curationQueued,
    });
  }
  const resolved = cwd ? await resolveProject(config, cwd) : null;
  const autoResolved = cwd
    ? (resolved && resolved.source !== 'manual' ? resolved : await resolveProjectFromDirectory(config, cwd))
    : null;
  return {
    hubPath: config.hubPath,
    cwd: cwd || '',
    projects,
    resolved: resolved ? {
      project: resolved.project, name: resolved.name || '', root: resolved.root || '',
      source: resolved.source || 'auto',
    } : null,
    autoResolved: autoResolved ? {
      project: autoResolved.project, name: autoResolved.name || '', root: autoResolved.root || '',
    } : null,
    hub,
  };
}

async function hostWorkspaceBind(config, body) {
  const cwd = String(body?.cwd ?? '').trim();
  if (!cwd) throw new Error('必须提供当前工作区路径 cwd');
  const project = String(body?.project ?? '').trim();
  if (project) {
    const show = await showProject(config, project);
    if (!show?.manifest) throw new Error(`项目不存在：${project}`);
  }
  writeWorkspaceProjectBinding(config, cwd, project);
  return hostState(config, cwd);
}

async function hostValidate(config, project) {
  const r = await jsonCall(config, ['validate', project]);
  if (!r.data) throw new Error((r.stderr || r.stdout || 'pctx validate failed').trim().slice(0, 800));
  return r.data;
}

async function hostCard(config, project) {
  const show = await showProject(config, project);
  if (!show) throw new Error(`project not found: ${project}`);
  const p = path.join(config.hubPath, 'projects', project, 'card.md');
  const card = await fs.readFile(p, 'utf8');
  return { project, path: p, card };
}

async function hostRecall(config, project, query, limit, status) {
  const call = ['recall', project, query, '--limit', String(limit)];
  if (status) call.push('--status', status);
  const r = await jsonCall(config, call);
  if (!Array.isArray(r.data)) throw new Error((r.stderr || r.stdout || 'pctx recall failed').trim().slice(0, 800));
  return r.data;
}

async function hostReview(config, project) {
  const [candidates, verified] = await Promise.all([
    hostRecall(config, project, '', 500, 'candidate'),
    hostRecall(config, project, '', 500, 'verified'),
  ]);
  return { candidates, verified };
}

function splitTagInput(raw) {
  if (Array.isArray(raw)) return [...new Set(raw.map((t) => String(t).trim()).filter(Boolean))];
  if (typeof raw !== 'string') return [];
  return [...new Set(raw.replace(/，/g, ',').split(',').map((t) => t.trim()).filter(Boolean))];
}

function normalizeConfidenceValue(raw, fallback = null) {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  const map = {
    low: 'low', medium: 'medium', high: 'high', absolute: 'absolute',
    '低': 'low', '中': 'medium', '高': 'high', '绝对可信': 'absolute',
  };
  return map[s] || map[s.toLowerCase()] || null;
}

async function hostKnowledgeCreate(config, body) {
  const project = String(body?.project ?? '').trim();
  const title = String(body?.title ?? '').trim();
  const bodyText = String(body?.body ?? '');
  const kind = String(body?.kind ?? 'procedure').trim();
  const confidence = normalizeConfidenceValue(body?.confidence, 'medium');
  const status = body?.status === 'verified' ? 'verified' : 'candidate';
  const triggers = splitTagInput(body?.triggers);
  if (!project) throw new Error('project required');
  if (!title) throw new Error('标题不能为空');
  if (!bodyText.trim()) throw new Error('正文不能为空');
  if (!kind) throw new Error('类别不能为空');
  if (!confidence) throw new Error('置信等级只能是 低/中/高/绝对可信');
  const hub = await hostHubInfo(config);
  if (!hub.features.includes('knowledge.edit')) throw new Error('当前 Hub Seed 不支持新增/编辑经验（需 pctx capability knowledge.edit）；请升级 Hub Seed。');
  const call = ['remember', project, '--title', title, '--kind', kind, '--status', status,
    '--confidence', confidence, '--source', 'user', '--body', bodyText];
  if (triggers.length) call.push('--triggers', triggers.join(','));
  const r = await jsonCall(config, call, 20000);
  if (r.data?.ok) return r.data;
  throw new Error((r.stderr || r.stdout || '新增经验失败').trim().slice(0, 800));
}

async function hostKnowledgeEdit(config, body) {
  const project = String(body?.project ?? '').trim();
  const id = String(body?.id ?? '').trim();
  const title = String(body?.title ?? '').trim();
  const bodyText = String(body?.body ?? '');
  const kind = String(body?.kind ?? '').trim();
  const confidence = normalizeConfidenceValue(body?.confidence);
  const triggers = splitTagInput(body?.triggers);
  if (!project || !id) throw new Error('project/id required');
  if (!title) throw new Error('标题不能为空');
  if (!bodyText.trim()) throw new Error('正文不能为空');
  if (!kind) throw new Error('类别不能为空');
  if (!confidence) throw new Error('置信等级只能是 低/中/高/绝对可信');
  const hub = await hostHubInfo(config);
  if (!hub.features.includes('knowledge.edit')) throw new Error('当前 Hub Seed 不支持编辑经验（需 pctx capability knowledge.edit）；请升级 Hub Seed。');
  const r = await jsonCall(config, ['edit', project, id, '--title', title, '--kind', kind,
    '--confidence', confidence, '--triggers', triggers.join(', '), '--body', bodyText], 20000);
  if (r.data?.ok) return r.data;
  throw new Error((r.stderr || r.stdout || '保存经验修改失败').trim().slice(0, 800));
}

async function hostModelOptions(ctx, config) {
  const llm = ctx.get('llm');
  if (!llm || typeof llm.listProviders !== 'function') {
    return { providers: [], current: lastModelRoute ? { provider: lastModelRoute.provider, model: lastModelRoute.model } : null };
  }
  let raw = [];
  try { raw = llm.listProviders() || []; } catch { raw = []; }
  const providers = [];
  for (const p of Array.isArray(raw) ? raw : []) {
    let models = [];
    try {
      if (typeof llm.listModels === 'function') models = await llm.listModels(p.id);
    } catch { models = []; }
    if (!Array.isArray(models) || models.length === 0) continue;
    providers.push({
      id: String(p.id), name: String(p.name || p.id),
      models: models.filter(Boolean).map((m) => ({ id: String(m.id), name: String(m.name || m.id) })).slice(0, 80),
    });
  }
  return { providers, current: lastModelRoute ? { provider: lastModelRoute.provider, model: lastModelRoute.model } : null };
}

async function hostKnowledgeAssist(ctx, config, body) {
  const project = String(body?.project ?? '').trim();
  const id = String(body?.id ?? '').trim();
  const instruction = String(body?.instruction ?? '').trim();
  if (!project || !id) throw new Error('project/id required');
  if (!instruction) throw new Error('请输入要 AI 如何修改或讨论的内容');
  const hub = await hostHubInfo(config);
  if (!hub.features.includes('knowledge.assist')) throw new Error('当前 Hub Seed 不支持 AI 优化讨论（需 pctx capability knowledge.assist）；请升级 Hub Seed。');
  let route = lastModelRoute;
  const chosenProvider = String(body?.provider ?? '').trim();
  const chosenModel = String(body?.model ?? '').trim();
  if (chosenProvider && chosenModel) {
    const llm = ctx.get('llm');
    let models = [];
    try { models = typeof llm?.listModels === 'function' ? await llm.listModels(chosenProvider) : []; } catch { models = []; }
    if (!Array.isArray(models) || !models.some((m) => String(m.id) === chosenModel)) {
      throw new Error('所选 AI 模型当前不可用，请重新打开编辑面板选择。');
    }
    route = { provider: chosenProvider, model: chosenModel };
  }
  if (!route) throw new Error('还没有可用的模型路由。请先在任意对话里发送一条消息，再回来重试。');
  const got = await jsonCall(config, ['get', project, id], 15000);
  if (!got.data?.ok) throw new Error((got.stderr || got.stdout || '读取经验条目失败').trim().slice(0, 800));
  const entry = got.data;
  const prompt = buildKnowledgeEditorPrompt(entry, body?.history, instruction);
  const text = await callKnowledgeEditorLlm(ctx, route, prompt, config);
  const obj = parseKnowledgeEditorJson(text);
  const p = obj.proposed && typeof obj.proposed === 'object' ? obj.proposed : {};
  const title = String(p.title ?? entry.title).trim() || entry.title;
  const kind = String(p.kind ?? entry.kind).trim() || entry.kind;
  const confidence = normalizeConfidenceValue(p.confidence ?? entry.confidence, entry.confidence) || entry.confidence;
  const triggers = p.triggers !== undefined ? splitTagInput(p.triggers) : (Array.isArray(entry.triggers) ? entry.triggers : []);
  const proposedBody = String(p.body ?? entry.body).slice(0, 12000);
  return {
    ok: true, project, id, model: { provider: route.provider, model: route.model },
    message: String(obj.message ?? '').trim() || 'AI 已给出优化建议。',
    proposed: { title: title.slice(0, 300), kind, confidence, triggers: triggers.slice(0, 24), body: proposedBody },
  };
}

async function hostKnowledgeAction(config, body) {
  const project = String(body?.project ?? '').trim();
  const action = String(body?.action ?? '').trim();
  const id = String(body?.id ?? '').trim();
  if (!project) throw new Error('project required');
  const hub = await hostHubInfo(config);
  if (!hub.features.includes('knowledge.review')) {
    throw new Error('当前 Hub Seed 不支持知识生命周期命令（需 pctx capability knowledge.review）；请升级 Hub Seed。');
  }
  let call;
  if (action === 'promote') call = ['promote', project, id, '--by', body?.by || 'user'];
  else if (action === 'reject') call = ['reject', project, id];
  else if (action === 'stale') call = ['stale', project, id];
  else if (action === 'merge') call = ['merge', project, String(body?.target ?? '').trim(), id];
  else throw new Error(`unknown knowledge action: ${action}`);
  if (action !== 'merge' && !id) throw new Error('id required');
  const r = await jsonCall(config, call, 20000);
  if (r.data && r.data.ok === true) return r.data;
  throw new Error((r.stderr || r.stdout || 'knowledge action failed').trim().slice(0, 800));
}

async function hostBootstrap(config, body) {
  const id = String(body?.id ?? '').trim();
  const target = String(body?.path ?? '').trim();
  if (!id) throw new Error('项目 id 不能为空');
  if (!target) throw new Error('项目目录不能为空');
  const existing = await resolveProject(config, target);
  if (existing) throw new Error(`该目录已接入 AgentHub：${existing.project}`);
  const call = ['new', id, '--root', target, '--adapters', body?.adapters || 'generic,dsh'];
  if (body?.name) call.push('--name', String(body.name));
  if (body?.description) call.push('--description', String(body.description));
  const r = await jsonCall(config, call, 60000);
  if (r.data && typeof r.data === 'object') return r.data;
  throw new Error((r.stderr || r.stdout || 'pctx new failed').trim().slice(0, 1200));
}

function installClientRoutes(ctx, config) {
  ctx.inject(['connection'], (child) => {
    const fetch = child.connection?.fetch;
    if (!fetch || typeof fetch.register !== 'function') return;
    const add = (name, handler) => {
      child.effect(() => fetch.register({
        path: `/api/dsh-agenthub/${name}`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            const body = await readJsonBody(request);
            return jsonHttp({ ok: true, result: await handler(body) });
          } catch (err) {
            const message = String(err?.message ?? err);
            appendPluginLog('warn', `route ${name} failed`, message);
            return jsonHttp({ ok: false, message }, 400);
          }
        },
      }), `dsh-agenthub: route ${name}`);
    };
    add('state', (body) => hostState(config, typeof body.cwd === 'string' ? body.cwd : ''));
    add('validate', (body) => hostValidate(config, String(body.project ?? '').trim()));
    add('card', (body) => hostCard(config, String(body.project ?? '').trim()));
    add('recall', (body) => hostRecall(config, String(body.project ?? '').trim(), String(body.query ?? '').trim(),
      Number.isFinite(body.limit) ? Math.max(1, Math.min(30, Math.trunc(body.limit))) : config.maxRecall,
      ['candidate', 'verified', 'stale', 'superseded'].includes(body.status) ? body.status : undefined));
    add('review', (body) => hostReview(config, String(body.project ?? '').trim()));
    add('knowledge-action', (body) => hostKnowledgeAction(config, body));
    add('knowledge-create', (body) => hostKnowledgeCreate(config, body));
    add('knowledge-edit', (body) => hostKnowledgeEdit(config, body));
    add('knowledge-assist', (body) => hostKnowledgeAssist(ctx, config, body));
    add('model-options', () => hostModelOptions(ctx, config));
    add('workspace-bind', (body) => hostWorkspaceBind(config, body));
    add('turn-kb-state', (body) => turnKbState(body?.sessionId, body?.turn));
    add('turn-kb-action', (body) => hostTurnKbAction(ctx, config, body));
    add('seed-releases', (body) => hostSeedReleases(config, body));
    add('seed-install-release', (body) => hostSeedInstallRelease(config, body));
    add('plugin-releases', (body) => hostPluginReleases(config, body));
    add('bootstrap', (body) => hostBootstrap(config, body));
    add('hub-state', () => hostHubInfo(config));
    add('hub-bind', (body) => hostHubBind(config, body));
    add('hub-init', (body) => hostHubInit(config, body));
  });
}

function commandHelpText() {
  return [
    'AgentHub 命令：',
    '  /agenthub                         显示本帮助',
    '  /agenthub list                    列出 Hub 中已登记项目',
    '  /agenthub context                 当前 cwd 对应项目的上下文摘要',
    '  /agenthub validate [project]      校验项目（缺省用当前 cwd 的项目）',
    '  /agenthub recall <关键词>          召回当前项目的经验条目',
    '  /agenthub bootstrap <id> [name...] 把当前 cwd 接入 AgentHub（pctx new）',
    '  /agenthub curate                  立即用 LLM 整理该项目的待沉淀队列',
  ].join('\n');
}

function formatValidation(data) {
  const lines = [];
  for (const p of Array.isArray(data?.projects) ? data.projects : []) {
    const issues = Array.isArray(p.issues) ? p.issues : [];
    const errors = issues.filter((i) => i.level === 'error').length;
    const warnings = issues.filter((i) => i.level === 'warning').length;
    lines.push(`${p.project}: ${p.ok ? 'OK' : 'FAIL'} (errors=${errors}, warnings=${warnings})`);
    for (const i of issues.slice(0, 20)) lines.push(`  [${i.level}] ${i.code}: ${i.message}`);
  }
  return lines.join('\n') || '(无校验结果)';
}

function installCommands(ctx, config) {
  ctx.inject(['commands'], (child) => {
    const commands = child.commands ?? (typeof child.get === 'function' ? child.get('commands') : undefined);
    if (!commands || typeof commands.register !== 'function') return;
    child.effect(() => commands.register({
      name: 'agenthub',
      description: 'AgentHub：列出项目、上下文摘要、校验、经验召回，或把当前目录接入 Hub',
      input: { hint: 'help | list | context | validate [project] | recall <keywords> | bootstrap <id> [name] | curate' },
      handler: async (invocation) => {
        try {
          const raw = String(invocation.rawInput ?? '').trim().replace(/^\/agenthub\b\s*/i, '');
          const m = raw.match(/^(\S+)(?:\s+([\s\S]*))?$/);
          const sub = (m?.[1] || 'help').toLowerCase();
          const rest = (m?.[2] || '').trim();
          if (sub === 'help') return { kind: 'success', text: commandHelpText() };
          if (sub === 'list') {
            const r = await jsonCall(config, ['list']);
            if (!Array.isArray(r.data)) throw new Error((r.stderr || r.stdout || 'pctx list failed').trim());
            const lines = r.data.map((p) => `${p.id} — ${p.name} [${p.status}] ${p.root}`);
            return { kind: 'success', text: lines.length ? lines.join('\n') : '(Hub 中还没有项目)' };
          }
          const cwd = getCwd({ agent: invocation.agent }, ctx);
          if (sub === 'context') {
            const hit = await resolveProject(config, cwd);
            if (!hit) return { kind: 'error', text: `当前目录未在 AgentHub 登记：${cwd}` };
            const show = await showProject(config, hit.project);
            const manifest = show?.manifest || {};
            const counts = await knowledgeCounts(path.join(config.hubPath, 'projects', hit.project));
            return {
              kind: 'success',
              text: [
                `project: ${hit.project} — ${hit.name || ''}`,
                `root: ${hit.root || ''}`,
                `card: ${path.join(config.hubPath, 'projects', hit.project, 'card.md')}`,
                `entrySkill: ${manifest.entrySkill || '(none)'}`,
                `knowledge: verified=${counts.verified}, candidate=${counts.candidate}`,
                '完整工具：agenthub_context / agenthub_recall / agenthub_remember / agenthub_bootstrap / agenthub_curate',
              ].join('\n'),
            };
          }
          if (sub === 'validate') {
            let project = rest.split(/\s+/)[0] || '';
            if (!project) {
              const hit = await resolveProject(config, cwd);
              if (!hit) return { kind: 'error', text: `当前目录未在 AgentHub 登记：${cwd}` };
              project = hit.project;
            }
            return { kind: 'success', text: formatValidation(await hostValidate(config, project)) };
          }
          if (sub === 'recall') {
            if (!rest) return { kind: 'error', text: '用法：/agenthub recall <关键词>' };
            const hit = await resolveProject(config, cwd);
            if (!hit) return { kind: 'error', text: `当前目录未在 AgentHub 登记：${cwd}` };
            const entries = await hostRecall(config, hit.project, rest, config.maxRecall);
            if (entries.length === 0) return { kind: 'success', text: '没有命中经验条目。' };
            const lines = entries.map((e) => {
              const snippet = String(e.body || '').replace(/\s+/g, ' ').trim().slice(0, 220);
              return `${e.id} [${e.status}/${e.confidence}/${e.kind}] ${e.title}${snippet ? ' — ' + snippet : ''}`;
            });
            return { kind: 'success', text: lines.join('\n') };
          }
          if (sub === 'curate') {
            const hit = await resolveProject(config, cwd);
            if (!hit) return { kind: 'error', text: `当前目录未在 AgentHub 登记：${cwd}` };
            const res = await runCuratorForProject(ctx, config, hit.project, invocation.agent);
            if (res.skipped) return { kind: 'success', text: `curator 正在运行，稍后重试（剩余 ${res.remaining} 条）。` };
            return {
              kind: 'success',
              text: `curator: processed=${res.processed}, created=${res.created.length}${res.created.length ? ' [' + res.created.join(', ') + ']' : ''}, remaining=${res.remaining}`,
            };
          }
          if (sub === 'bootstrap') {
            if (!rest) return { kind: 'error', text: '用法：/agenthub bootstrap <id> [name...]' };
            const bm = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
            const id = bm?.[1] || '';
            const name = (bm?.[2] || '').trim() || undefined;
            const result = await hostBootstrap(config, { id, name, path: cwd, adapters: 'generic,dsh' });
            if (result.ok) {
              return { kind: 'success', text: `已接入 AgentHub：${result.project} -> ${result.package}（${result.files} 文件）；请补 project.yaml / card / docs。` };
            }
            return { kind: 'error', text: `已创建但校验未通过：\n${formatValidation(result)}` };
          }
          return { kind: 'error', text: `未知子命令：${sub}\n\n${commandHelpText()}` };
        } catch (err) {
          return { kind: 'error', text: String(err?.message ?? err) };
        }
      },
    }), 'dsh-agenthub: /agenthub');
  });
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  applyHubBinding(config);
  appendPluginLog('info', 'plugin applied', `v${PLUGIN_VERSION} hub=${config.hubPath} python=${config.python || 'auto'}`);
  if (config.tools) installTools(ctx, config);
  if (config.promptInjection) installProjectPrompt(ctx, config);
  if (config.autoRecall) installAutoRecall(ctx, config);
  if (config.autoCapture) installAutoCapture(ctx, config);
  if (config.client) {
    installClientRoutes(ctx, config);
    installCommands(ctx, config);
  }
  ctx.effect(() => () => clearCuratorRuntime(), 'dsh-agenthub: curation timers');
}
