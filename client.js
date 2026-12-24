// Client half of dsh-agenthub.
//
// One sidebar entry "AgentHub" opens a full-height workspace with a project
// rail and three focused tabs: Overview / Knowledge / Settings. Each tab
// scrolls independently so the page itself never grows into a long form.
//
// The browser never touches files. Every action posts JSON to
// /api/dsh-agenthub/* served by the Host half (which calls pctx).
window.__ModuleLoader__.load({
  id: '@local/dsh-agenthub',
  factory(require) {
    const React = require('react');
    const { useEffect, useMemo, useState } = React;
    const e = (tag, props, ...kids) => React.createElement(tag, props ?? {}, ...kids);
    const API = '/api/dsh-agenthub';
    const PANEL_ID = 'agenthub';
    const REVIEW_PAGE_SIZE = 4;
    const KIND_OPTIONS = [
      ['procedure', '流程'], ['pitfall', '踩坑'], ['decision', '决策'],
      ['requirement', '需求'], ['suspected-risk', '待确认风险'], ['index', '主题总纲'],
    ];
    const CONFIDENCE_OPTIONS = [
      ['low', '低'], ['medium', '中'], ['high', '高'], ['absolute', '绝对可信'],
    ];

    async function call(route, body, timeoutMs = 45000) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(`${API}/${route}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
          signal: controller.signal,
        });
        const text = await response.text();
        let value = null;
        try {
          value = text === '' ? null : JSON.parse(text);
        } catch {
          throw new Error(`HTTP ${response.status} ${text.trim().slice(0, 160)}`);
        }
        if (!response.ok || !value || value.ok === false) {
          throw new Error(value?.message || `HTTP ${response.status}`);
        }
        return value.result;
      } catch (error) {
        if (error?.name === 'AbortError') throw new Error('请求超时，请重试');
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }

    function suggestId(path) {
      const base = String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
      let s = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      if (!s) s = 'project';
      if (!/^[a-z0-9]/.test(s)) s = `p-${s}`;
      return s;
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
      return lines.length ? lines.join('\n') : '(无校验结果)';
    }

    function HubIcon(props) {
      const size = props?.size ?? 20;
      return e(
        'svg',
        { width: size, height: size, viewBox: '0 0 36 36', fill: 'none', 'aria-hidden': 'true' },
        e('path', { d: 'M18 12.4v4.8M14.7 20.8l-5.4 4.9M21.3 20.8l5.4 4.9', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', opacity: 0.72 }),
        e('circle', { cx: 18, cy: 18, r: 4.3, fill: 'currentColor' }),
        e('circle', { cx: 18, cy: 8, r: 2.7, fill: 'currentColor', opacity: 0.55 }),
        e('circle', { cx: 7.5, cy: 27.5, r: 2.7, fill: 'currentColor', opacity: 0.55 }),
        e('circle', { cx: 28.5, cy: 27.5, r: 2.7, fill: 'currentColor', opacity: 0.55 }),
      );
    }

    const CSS = `
.ah-page { --ah-line: var(--dsw-alias-border-l1); --ah-surface: var(--dsw-alias-bg-layer-1); --ah-bg: var(--dsw-alias-bg-base); --ah-muted: var(--dsw-alias-label-secondary); --ah-brand: var(--dsw-alias-brand-primary); height: 100%; overflow: hidden; display: flex; background: var(--ah-bg); color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 1.5; }
.ah-page * { box-sizing: border-box; }
.ah-shell { display: grid; grid-template-columns: 276px minmax(0, 1fr); height: 100%; width: 100%; max-width: 1460px; margin: 0 auto; min-height: 0; }
.ah-side { display: flex; flex-direction: column; min-height: 0; padding: 24px 18px 18px 24px; border-right: 1px solid var(--ah-line); background: linear-gradient(180deg, color-mix(in srgb, var(--ah-brand) 4%, transparent) 0, transparent 260px); }
.ah-brand { display: flex; align-items: center; gap: 11px; flex: none; margin-bottom: 26px; }
.ah-logo { width: 40px; height: 40px; flex: none; display: flex; align-items: center; justify-content: center; border-radius: 12px; color: var(--ah-brand); background: color-mix(in srgb, var(--ah-brand) 12%, transparent); }
.ah-brand-name { font-size: 20px; line-height: 1.2; font-weight: 700; letter-spacing: -.02em; }
.ah-brand-sub { margin-top: 3px; font-size: 12.5px; color: var(--ah-muted); }
.ah-select { width: 100%; height: 38px; padding: 0 10px; border: 1px solid var(--ah-line); border-radius: 10px; background: var(--ah-surface); color: inherit; outline: none; font: inherit; font-size: 13px; text-overflow: ellipsis; }
.ah-select:focus { border-color: var(--ah-brand); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ah-brand) 12%, transparent); }
.ah-side-label { display: block; margin: 0 2px 8px; font-size: 12px; font-weight: 650; color: var(--ah-muted); letter-spacing: .01em; }
.ah-side-status { display: flex; align-items: center; gap: 7px; margin-top: 9px; font-size: 12px; color: var(--ah-muted); line-height: 1.5; }
.ah-dot { display: inline-block; width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--ah-muted); }
.ah-dot[data-tone='ok'] { background: #2f9e70; }
.ah-side-block { display: flex; flex-direction: column; min-height: 0; }
.ah-side-block.grow { flex: 1; margin-top: 24px; }
.ah-side-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 0 2px 8px; font-size: 12px; font-weight: 650; color: var(--ah-muted); }
.ah-count { min-width: 22px; padding: 1px 8px; border: 1px solid var(--ah-line); border-radius: 999px; background: var(--ah-surface); color: var(--ah-muted); font-size: 11.5px; text-align: center; }
.ah-project-list { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 4px; margin: 0 -6px; padding: 2px 6px 8px; }
.ah-project { width: 100%; padding: 10px 12px; border: 1px solid transparent; border-radius: 12px; background: transparent; color: inherit; text-align: left; cursor: pointer; font: inherit; }
.ah-project:hover { background: color-mix(in srgb, var(--ah-surface) 78%, transparent); }
.ah-project[data-active='true'] { background: color-mix(in srgb, var(--ah-brand) 9%, var(--ah-surface)); border-color: color-mix(in srgb, var(--ah-brand) 28%, transparent); }
.ah-project-top { display: flex; align-items: center; gap: 6px; }
.ah-project-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13.5px; font-weight: 620; }
.ah-project-sub { margin-top: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11.5px; color: var(--ah-muted); }
.ah-side-foot { flex: none; display: flex; flex-direction: column; gap: 10px; margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--ah-line); }
.ah-mini-hub { display: flex; align-items: center; gap: 7px; font-size: 12px; line-height: 1.5; color: var(--ah-muted); }
.ah-mini-hub b { font-weight: 600; color: var(--dsw-alias-label-primary); }
.ah-main { position: relative; display: flex; flex-direction: column; min-width: 0; min-height: 0; padding: 24px 32px 0 30px; }
.ah-top { flex: none; display: flex; align-items: center; gap: 12px; margin-bottom: 18px; }
.ah-tabs { display: inline-flex; gap: 2px; padding: 4px; border: 1px solid var(--ah-line); border-radius: 13px; background: var(--ah-surface); }
.ah-tab { display: inline-flex; align-items: center; gap: 7px; height: 36px; padding: 0 18px; border: 0; border-radius: 9px; background: transparent; color: var(--ah-muted); cursor: pointer; font: inherit; font-size: 13.5px; font-weight: 600; }
.ah-tab:hover { color: var(--dsw-alias-label-primary); }
.ah-tab[data-active='true'] { color: var(--dsw-alias-label-primary); background: var(--ah-bg); box-shadow: 0 1px 3px rgba(15,23,42,.08); }
.ah-tab-count { display: inline-block; min-width: 18px; padding: 0 6px; border-radius: 999px; background: color-mix(in srgb, var(--ah-brand) 12%, transparent); color: var(--ah-brand); font-size: 11.5px; line-height: 18px; text-align: center; }
.ah-top-right { display: flex; align-items: center; gap: 10px; margin-left: auto; }
.ah-content { flex: 1; min-height: 0; overflow: auto; padding: 0 4px 44px 0; }
.ah-panel { margin: 0 0 16px; padding: 22px 24px; border: 1px solid var(--ah-line); border-radius: 16px; background: var(--ah-surface); }
.ah-panel.quiet { background: color-mix(in srgb, var(--ah-surface) 55%, transparent); }
.ah-panel-head { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 14px; }
.ah-panel-head .ah-h2 { flex: none; }
.ah-spacer { flex: 1; min-width: 4px; }
.ah-eyebrow { margin-bottom: 6px; font-size: 12px; font-weight: 650; color: var(--ah-muted); letter-spacing: .02em; }
.ah-h1 { margin: 0; font-size: 26px; line-height: 1.25; font-weight: 700; letter-spacing: -.02em; }
.ah-h2 { margin: 0; font-size: 19px; line-height: 1.35; font-weight: 650; letter-spacing: -.01em; }
.ah-h3 { margin: 0; font-size: 15px; line-height: 1.45; font-weight: 620; }
.ah-sub { margin: 6px 0 0; font-size: 13.5px; line-height: 1.65; color: var(--ah-muted); }
.ah-muted { font-size: 12.5px; line-height: 1.6; color: var(--ah-muted); }
.ah-note { margin: 10px 0 0; font-size: 12.5px; line-height: 1.65; color: var(--ah-muted); }
.ah-label { font-size: 12px; line-height: 1.5; color: var(--ah-muted); }
.ah-code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; word-break: break-all; color: var(--ah-muted); }
.ah-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.ah-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.ah-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 36px; padding: 0 14px; border-radius: 10px; border: 1px solid var(--ah-line); background: var(--ah-bg); color: inherit; font: inherit; font-size: 13.5px; line-height: 1; cursor: pointer; white-space: nowrap; transition: background .14s ease, border-color .14s ease, opacity .14s ease; }
.ah-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--ah-surface) 70%, var(--ah-bg)); }
.ah-btn:disabled { opacity: .45; cursor: not-allowed; }
.ah-btn[data-tone='primary'] { background: var(--ah-brand); border-color: transparent; color: #fff; }
.ah-btn[data-tone='primary']:hover:not(:disabled) { background: var(--ah-brand); filter: brightness(1.06); }
.ah-btn[data-tone='ghost'] { border-color: transparent; background: transparent; color: var(--ah-muted); }
.ah-btn[data-tone='ghost']:hover:not(:disabled) { background: color-mix(in srgb, var(--ah-surface) 78%, transparent); color: var(--dsw-alias-label-primary); }
.ah-btn[data-tone='danger'] { color: #c0392b; border-color: rgba(192,57,43,.22); background: rgba(192,57,43,.05); }
.ah-btn[data-tone='danger']:hover:not(:disabled) { background: rgba(192,57,43,.1); }
.ah-btn-sm { height: 30px; padding: 0 11px; border-radius: 8px; font-size: 12.5px; }
.ah-input { height: 38px; padding: 0 12px; border-radius: 10px; border: 1px solid var(--ah-line); background: var(--ah-bg); color: inherit; outline: none; font: inherit; font-size: 13.5px; min-width: 0; }
.ah-input::placeholder { color: color-mix(in srgb, var(--ah-muted) 70%, transparent); }
.ah-input:focus, .ah-select:focus { border-color: var(--ah-brand); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ah-brand) 12%, transparent); }
.ah-chip { display: inline-flex; align-items: center; gap: 4px; min-height: 24px; padding: 0 9px; border-radius: 999px; font-size: 12px; line-height: 1.2; background: color-mix(in srgb, var(--ah-bg) 70%, transparent); border: 1px solid var(--ah-line); color: var(--ah-muted); white-space: nowrap; }
.ah-chip[data-tone='ok'] { color: var(--ah-brand); border-color: color-mix(in srgb, var(--ah-brand) 35%, transparent); background: color-mix(in srgb, var(--ah-brand) 10%, transparent); }
.ah-chip[data-tone='warn'] { color: #b6782a; border-color: rgba(182,120,42,.35); background: rgba(182,120,42,.1); }
.ah-msg { margin: 0 0 12px; padding: 11px 14px; border-radius: 11px; font-size: 13px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
.ah-toast-layer { position: absolute; top: 68px; left: 50%; transform: translateX(-50%); z-index: 130; display: flex; flex-direction: column; align-items: center; gap: 8px; width: min(680px, calc(100% - 40px)); pointer-events: none; }
.ah-toast { width: max-content; max-width: 100%; padding: 12px 20px; border-radius: 12px; border: 1px solid var(--ah-line); background: var(--ah-surface); color: var(--dsw-alias-label-primary); box-shadow: 0 14px 36px rgba(15,23,42,.16); font-size: 13.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; pointer-events: auto; animation: ah-toast-in .18s ease-out; }
.ah-toast[data-tone='error'] { color: #b33a2f; background: color-mix(in srgb, var(--ah-surface) 88%, #fbe9e7); border-color: rgba(192,57,43,.28); }
.ah-toast[data-tone='ok'] { color: var(--dsw-alias-label-primary); border-color: color-mix(in srgb, var(--ah-brand) 32%, var(--ah-line)); }
@keyframes ah-toast-in { from { opacity: 0; transform: translateY(-8px) scale(.98); } to { opacity: 1; transform: none; } }
.ah-msg[data-tone='error'] { color: #c0392b; background: rgba(192,57,43,.08); border: 1px solid rgba(192,57,43,.22); }
.ah-msg[data-tone='ok'] { color: var(--ah-brand); background: color-mix(in srgb, var(--ah-brand) 9%, transparent); border: 1px solid color-mix(in srgb, var(--ah-brand) 28%, transparent); }
.ah-stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-top: 20px; }
.ah-stat { padding: 14px 16px; border: 1px solid var(--ah-line); border-radius: 12px; background: color-mix(in srgb, var(--ah-bg) 72%, transparent); }
.ah-stat-val { font-size: 24px; line-height: 1.15; font-weight: 700; letter-spacing: -.02em; }
.ah-stat-label { margin-top: 5px; font-size: 12.5px; color: var(--ah-muted); }
.ah-stat.accent .ah-stat-val { color: var(--ah-brand); }
.ah-stat.warn .ah-stat-val { color: #b6782a; }
.ah-overview-head { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 16px; }
.ah-overview-head > div:first-child { flex: 1; min-width: 240px; }
.ah-badges { display: flex; gap: 7px; flex-wrap: wrap; justify-content: flex-end; }
.ah-kv { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 28px; }
.ah-kv-row { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.ah-kv-row.wide { grid-column: 1 / -1; }
.ah-pre { margin: 0; padding: 14px 16px; border-radius: 12px; background: var(--ah-bg); border: 1px solid var(--ah-line); white-space: pre-wrap; font-size: 13px; line-height: 1.65; max-height: 300px; overflow: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.ah-empty { padding: 28px 20px; text-align: center; color: var(--ah-muted); border: 1px dashed var(--ah-line); border-radius: 12px; }
.ah-empty-title { font-size: 16px; font-weight: 620; color: var(--dsw-alias-label-primary); }
.ah-empty-text { margin-top: 6px; font-size: 13px; line-height: 1.65; color: var(--ah-muted); }
.ah-empty .ah-actions { justify-content: center; margin-top: 14px; }
.ah-spinner { display: inline-block; width: 14px; height: 14px; border: 2px solid var(--ah-line); border-top-color: var(--ah-brand); border-radius: 50%; animation: ah-spin .8s linear infinite; vertical-align: -2px; }
@keyframes ah-spin { to { transform: rotate(360deg); } }
.ah-section-head { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 16px; justify-content: space-between; margin: 2px 0 16px; }
.ah-segment { display: inline-flex; align-self: center; gap: 3px; padding: 3px; border: 1px solid var(--ah-line); border-radius: 11px; background: var(--ah-surface); }
.ah-seg { display: inline-flex; align-items: center; gap: 6px; height: 31px; padding: 0 14px; border: 0; border-radius: 8px; background: transparent; color: var(--ah-muted); font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; }
.ah-seg[data-active='true'] { background: var(--ah-bg); color: var(--dsw-alias-label-primary); box-shadow: 0 1px 2px rgba(15,23,42,.08); }
.ah-review-list { display: flex; flex-direction: column; gap: 12px; }
.ah-review-card { padding: 16px 18px; border: 1px solid var(--ah-line); border-radius: 13px; background: var(--ah-bg); }
.ah-review-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.ah-review-titlewrap { flex: 1; min-width: 260px; }
.ah-meta-row { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; margin-top: 8px; }
.ah-review-actions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.ah-disclosure { margin-top: 12px; border-top: 1px solid var(--ah-line); padding-top: 10px; }
.ah-disclosure > summary { cursor: pointer; font-size: 12.5px; color: var(--ah-muted); user-select: none; }
.ah-disclosure[open] > summary { margin-bottom: 10px; }
.ah-body { font-size: 13.5px; line-height: 1.7; color: var(--ah-muted); white-space: pre-wrap; word-break: break-word; }
.ah-source { margin-top: 8px; font-size: 12px; line-height: 1.5; color: var(--ah-muted); word-break: break-word; }
.ah-verified { margin-top: 22px; padding-top: 18px; border-top: 1px solid var(--ah-line); }
.ah-verified-heading { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.ah-verified-list { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
.ah-verified-item > summary { list-style: none; cursor: pointer; user-select: none; display: block; }
.ah-verified-item > summary::-webkit-details-marker { display: none; }
.ah-expand-hint { margin-top: 8px; font-size: 12px; line-height: 1.5; color: var(--ah-brand); }
.ah-verified-item[open] .ah-expand-hint { display: none; }
.ah-verified-full { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--ah-line); }
.ah-verified-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 12px 14px; border: 1px solid var(--ah-line); border-radius: 10px; background: var(--ah-bg); }
.ah-verified-main { flex: 1; min-width: 220px; display: flex; flex-direction: column; gap: 6px; }
.ah-verified-head { display: flex; flex-direction: column; gap: 3px; }
.ah-verified-title { font-size: 13.5px; font-weight: 600; }
.ah-verified-body { font-size: 13px; line-height: 1.68; color: var(--ah-muted); white-space: pre-wrap; word-break: break-word; }
.ah-verified-actions { flex: none; display: flex; flex-direction: column; align-items: flex-end; gap: 7px; flex-wrap: wrap; margin-top: 1px; }
.ah-preview { margin-top: 9px; font-size: 13px; line-height: 1.65; color: var(--ah-muted); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.ah-search-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.ah-search-input { flex: 1; min-width: 260px; height: 40px; font-size: 14px; }
.ah-result-list { display: flex; flex-direction: column; gap: 11px; margin-top: 14px; }
.ah-result-card { padding: 15px 17px; border: 1px solid var(--ah-line); border-radius: 13px; background: var(--ah-bg); }
.ah-result-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.ah-result-title { flex: 1; min-width: 220px; font-size: 14.5px; line-height: 1.45; font-weight: 620; }
.ah-result-body { margin-top: 8px; font-size: 13px; line-height: 1.65; color: var(--ah-muted); white-space: pre-wrap; word-break: break-word; max-height: 130px; overflow: auto; }
.ah-form-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.ah-form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.ah-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.ah-span-2 { grid-column: 1 / -1; }
.ah-setup-block { margin-top: 20px; padding-top: 18px; border-top: 1px solid var(--ah-line); }
.ah-text-link { border: 0; padding: 0; background: transparent; color: var(--ah-brand); font: inherit; cursor: pointer; }
.ah-text-link:hover { text-decoration: underline; }
.ah-k-head-actions { display: flex; align-items: center; justify-content: flex-end; gap: 10px; flex-wrap: wrap; }
.ah-filter-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 0 0 14px; }
.ah-tag-select { width: 220px; max-width: 100%; }
.ah-side-help { font-size: 11.5px; line-height: 1.55; color: var(--ah-muted); }
.ah-release-list { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; max-height: 420px; overflow-y: auto; overflow-x: hidden; padding-right: 6px; scrollbar-width: thin; }
.ah-release-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 10px 12px; border: 1px solid var(--ah-line); border-radius: 10px; background: var(--ah-bg); }
.ah-release-info { flex: 1; min-width: 240px; display: flex; flex-direction: column; gap: 3px; }
.ah-release-title { font-size: 13.5px; font-weight: 600; }
.ah-release-actions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.ah-check { display: inline-flex; align-items: center; gap: 6px; color: var(--ah-muted); font-size: 12.5px; cursor: pointer; }
.ah-repo-default { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 6px; font-size: 12.5px; }
.ah-linkbtn { display: inline-flex; align-items: center; justify-content: center; height: 30px; padding: 0 10px; border: 1px solid var(--ah-line); border-radius: 8px; font-size: 12.5px; color: inherit; text-decoration: none; white-space: nowrap; }
.ah-linkbtn:hover { border-color: var(--ah-brand); }
.ah-title-search { width: 250px; max-width: 100%; }
.ah-tag-picker { position: relative; width: 250px; max-width: 100%; }
.ah-tag-search { width: 100%; }
.ah-tag-menu { position: absolute; top: calc(100% + 6px); left: 0; right: 0; z-index: 50; max-height: 300px; overflow: auto; padding: 5px; border: 1px solid var(--ah-line); border-radius: 10px; background: var(--ah-surface); box-shadow: 0 14px 36px rgba(15,23,42,.18); }
.ah-tag-option { display: block; width: 100%; padding: 7px 9px; border: 0; border-radius: 7px; background: transparent; color: inherit; font: inherit; font-size: 12.5px; line-height: 1.4; text-align: left; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
.ah-tag-option:hover, .ah-tag-option[data-active='true'] { background: color-mix(in srgb, var(--ah-brand) 10%, transparent); color: var(--ah-brand); }
.ah-tag-empty { padding: 9px 10px; font-size: 12px; color: var(--ah-muted); }
.ah-tag-row { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 2px; }
.ah-tag { display: inline-block; padding: 1px 6px; border-radius: 6px; font-size: 11.5px; line-height: 1.5; color: var(--ah-brand); background: color-mix(in srgb, var(--ah-brand) 8%, transparent); }
.ah-pager { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 14px; }
.ah-textarea { width: 100%; min-height: 80px; padding: 10px 12px; border: 1px solid var(--ah-line); border-radius: 10px; background: var(--ah-bg); color: inherit; outline: none; font: inherit; font-size: 13.5px; line-height: 1.65; resize: vertical; }
.ah-textarea::placeholder { color: color-mix(in srgb, var(--ah-muted) 70%, transparent); }
.ah-textarea:focus { border-color: var(--ah-brand); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ah-brand) 12%, transparent); }
.ah-editor-body-text { min-height: 190px; }
.ah-editor-backdrop { position: fixed; inset: 0; z-index: 90; display: flex; justify-content: flex-end; align-items: stretch; padding: 16px; background: rgba(15,23,42,.34); backdrop-filter: blur(2px); }
.ah-editor { display: flex; flex-direction: column; width: min(780px, 96vw); height: 100%; min-height: 0; overflow: hidden; background: var(--ah-surface); border: 1px solid var(--ah-line); border-radius: 18px; box-shadow: 0 24px 70px rgba(15,23,42,.28); }
.ah-editor-head { flex: none; display: flex; align-items: flex-start; gap: 12px; padding: 20px 24px 15px; border-bottom: 1px solid var(--ah-line); }
.ah-editor-body { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 17px; padding: 20px 24px; }
.ah-editor-foot { flex: none; display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; padding: 14px 24px; border-top: 1px solid var(--ah-line); background: var(--ah-surface); }
.ah-ai-section { border-top: 1px solid var(--ah-line); padding-top: 18px; display: flex; flex-direction: column; gap: 10px; }
.ah-ai-messages { display: flex; flex-direction: column; gap: 9px; max-height: 220px; overflow: auto; padding-right: 2px; }
.ah-ai-msg { padding: 10px 12px; border: 1px solid var(--ah-line); border-radius: 11px; background: var(--ah-bg); }
.ah-ai-msg[data-role='user'] { background: color-mix(in srgb, var(--ah-brand) 7%, var(--ah-bg)); border-color: color-mix(in srgb, var(--ah-brand) 24%, var(--ah-line)); }
.ah-ai-role { margin-bottom: 4px; font-size: 11.5px; font-weight: 650; color: var(--ah-muted); }
.ah-ai-text { font-size: 13px; line-height: 1.65; white-space: pre-wrap; word-break: break-word; }
.ah-ai-input-row { display: flex; align-items: flex-end; gap: 10px; }
.ah-ai-input { flex: 1; min-width: 0; min-height: 62px; }
.ah-hidden { display: none; }
@media (max-width: 720px) { .ah-editor-backdrop { padding: 0; } .ah-editor { width: 100%; border-radius: 0; } .ah-editor-head, .ah-editor-body, .ah-editor-foot { padding-left: 18px; padding-right: 18px; } .ah-ai-input-row { flex-direction: column; align-items: stretch; } .ah-editor-foot { justify-content: flex-start; } }
@media (max-width: 980px) { .ah-shell { grid-template-columns: 236px minmax(0, 1fr); } .ah-main { padding: 20px 20px 0 20px; } .ah-kv { grid-template-columns: 1fr; } .ah-kv-row.wide { grid-column: auto; } }
@media (max-width: 720px) { .ah-shell { grid-template-columns: 1fr; grid-template-rows: auto minmax(0, 1fr); } .ah-side { padding: 18px 18px 14px; border-right: 0; border-bottom: 1px solid var(--ah-line); max-height: 42vh; } .ah-side-foot { flex-direction: row; align-items: center; } .ah-hub-mini { flex: 1; } .ah-brand { margin-bottom: 16px; } .ah-project-list { flex-direction: row; overflow-x: auto; } .ah-project { min-width: 190px; } .ah-main { padding: 16px 16px 0; } .ah-stats { gap: 8px; } .ah-stat { padding: 11px 12px; } .ah-stat-val { font-size: 20px; } .ah-form-grid { grid-template-columns: 1fr; } .ah-span-2 { grid-column: auto; } }
`;

    const TAIL_CSS = `
.ah-turnk { --ah-line: var(--dsw-alias-border-l1); --ah-surface: var(--dsw-alias-bg-layer-1); --ah-bg: var(--dsw-alias-bg-base); --ah-muted: var(--dsw-alias-label-secondary); --ah-brand: var(--dsw-alias-brand-primary); box-sizing: border-box; width: 100%; max-width: 760px; margin: 10px 0 2px; padding: 11px 13px; border: 1px solid var(--ah-line); border-radius: 12px; background: color-mix(in srgb, var(--ah-brand) 3%, var(--ah-bg)); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.55; display: flex; flex-direction: column; gap: 8px; }
.ah-turnk * { box-sizing: border-box; }
.ah-turnk-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ah-turnk-dot { width: 7px; height: 7px; border-radius: 999px; background: var(--ah-brand); flex: none; }
.ah-turnk-title { font-weight: 650; font-size: 13px; }
.ah-turnk-sub { color: var(--ah-muted); font-size: 12px; line-height: 1.55; }
.ah-turnk-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.ah-turnk-btn { appearance: none; border: 1px solid var(--ah-line); border-radius: 8px; background: var(--ah-bg); color: inherit; font: inherit; font-size: 12.5px; line-height: 1; padding: 7px 10px; cursor: pointer; white-space: nowrap; }
.ah-turnk-btn:hover:not(:disabled) { border-color: color-mix(in srgb, var(--ah-brand) 38%, var(--ah-line)); }
.ah-turnk-btn:disabled { opacity: .5; cursor: default; }
.ah-turnk-btn[data-tone='primary'] { background: var(--ah-brand); border-color: transparent; color: #fff; }
.ah-turnk-btn[data-tone='soft'] { border-color: color-mix(in srgb, var(--ah-brand) 35%, var(--ah-line)); color: var(--ah-brand); background: color-mix(in srgb, var(--ah-brand) 6%, var(--ah-bg)); }
.ah-turnk-btn[data-tone='quiet'] { color: var(--ah-muted); }
.ah-turnk-status { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ah-turnk-text { color: var(--ah-muted); font-size: 12.5px; }
.ah-turnk-policy { display: flex; align-items: center; gap: 6px; margin-left: auto; color: var(--ah-muted); font-size: 12px; white-space: nowrap; }
.ah-turnk-select { height: 30px; padding: 0 8px; border: 1px solid var(--ah-line); border-radius: 8px; background: var(--ah-bg); color: inherit; font: inherit; font-size: 12.5px; outline: none; }
.ah-turnk-error { color: #b42318; font-size: 12px; }
.ah-turnk-hint { color: var(--ah-muted); font-size: 11.5px; }
.ah-sum-list { max-height: 460px; overflow: auto; display: flex; flex-direction: column; gap: 8px; margin-top: 2px; }
.ah-sum-item { border: 1px solid var(--ah-line); border-radius: 9px; padding: 9px 10px; display: flex; flex-direction: column; gap: 6px; background: var(--ah-bg); }
.ah-sum-item[data-checked='false'] { opacity: .62; }
.ah-sum-item-head { display: flex; gap: 6px; align-items: center; }
.ah-sum-item-head input[type='checkbox'] { flex: none; }
.ah-sum-input, .ah-sum-text { width: 100%; min-width: 0; border: 1px solid var(--ah-line); border-radius: 7px; background: var(--ah-surface); color: inherit; font: inherit; padding: 6px 8px; outline: none; }
.ah-sum-input { font-size: 12.5px; }
.ah-sum-text { font-size: 12px; line-height: 1.55; resize: vertical; min-height: 96px; white-space: pre-wrap; }
.ah-sum-small { height: 28px; font-size: 12px; padding: 0 6px; border: 1px solid var(--ah-line); border-radius: 7px; background: var(--ah-bg); color: inherit; font: inherit; }
.ah-sum-row2 { display: flex; gap: 6px; flex-wrap: wrap; }
.ah-sum-row2 > label { flex: 1 1 130px; display: flex; flex-direction: column; gap: 3px; font-size: 11.5px; color: var(--ah-muted); }
.ah-sum-summary { font-size: 12.5px; line-height: 1.6; white-space: pre-wrap; padding: 8px 10px; border-radius: 8px; background: color-mix(in srgb, var(--ah-brand) 5%, var(--ah-bg)); border: 1px solid color-mix(in srgb, var(--ah-brand) 18%, var(--ah-line)); }
.ah-sum-notice { font-size: 12px; color: #2f7a5a; }
`;

    // Per-turn interaction embedded in the conversation flow (turnTail slot).
    // The host owns policy/pending state; this card only calls its JSON routes.
    function KnowledgeTurnTail(props) {
      const sessionId = String(props?.sessionId || '');
      const turnNo = Number(props?.turn?.turn);
      const [data, setData] = useState(null);
      const [busy, setBusy] = useState('');
      const [err, setErr] = useState('');

      useEffect(() => {
        let alive = true;
        let timer = null;
        setData(null);
        setErr('');
        if (!sessionId || !Number.isFinite(turnNo)) return undefined;
        // The host only marks the latest handled turn as shouldShow. Polling
        // while visible lets the old card disappear when a newer turn arrives;
        // hidden/historical turns stop polling immediately.
        const load = async () => {
          try {
            const res = await call('turn-kb-state', { sessionId, turn: turnNo }, 15000);
            if (!alive) return;
            setData(res);
            if (res && res.shouldShow) timer = setTimeout(load, 1500);
          } catch {
            // Card is optional UI; hide silently when state cannot be read.
          }
        };
        load();
        return () => { alive = false; if (timer) clearTimeout(timer); };
      }, [sessionId, turnNo]);

      async function act(action) {
        if (busy || !data) return;
        setBusy(action);
        setErr('');
        try {
          const res = await call('turn-kb-action', { sessionId, turn: turnNo, action }, 30000);
          setData(res);
        } catch (error) {
          setErr(String(error?.message ?? error));
        } finally {
          setBusy('');
        }
      }

      if (!data || !data.shouldShow) return null;
      const policy = data.policy || 'ask';
      const outcome = data.outcome || '';
      if (data.canDecide) {
        const disabled = Boolean(busy);
        return e(
          React.Fragment,
          null,
          e('style', null, TAIL_CSS),
          e('section', { className: 'ah-turnk', 'aria-label': 'AgentHub 知识沉淀确认' },
            e('div', { className: 'ah-turnk-head' },
              e('span', { className: 'ah-turnk-dot' }),
              e('span', { className: 'ah-turnk-title' }, '本轮对话要沉淀为经验吗？'),
            ),
            e('div', { className: 'ah-turnk-sub' }, '本轮尚未入队；只有你选择后才会交给 LLM curator 整理成待审候选。不选则默认不沉淀。'),
            e('div', { className: 'ah-turnk-actions' },
              e('button', { type: 'button', className: 'ah-turnk-btn', 'data-tone': 'quiet', disabled, onClick: () => act('skip_once') }, busy === 'skip_once' ? '处理中…' : '本次不沉淀'),
              e('button', { type: 'button', className: 'ah-turnk-btn', 'data-tone': 'primary', disabled, onClick: () => act('save_once') }, busy === 'save_once' ? '处理中…' : '本次沉淀'),
              e('button', { type: 'button', className: 'ah-turnk-btn', 'data-tone': 'soft', disabled, onClick: () => act('always') }, busy === 'always' ? '处理中…' : '本会话持续沉淀'),
              e('button', { type: 'button', className: 'ah-turnk-btn', 'data-tone': 'quiet', disabled, onClick: () => act('never') }, busy === 'never' ? '处理中…' : '本会话始终不沉淀'),
            ),
            err ? e('div', { className: 'ah-turnk-error' }, err) : null,
          ),
        );
      }

      const outcomeText = outcome === 'saved' ? '本轮已提交沉淀，稍后生成待审候选。'
        : outcome === 'skipped' ? '本轮不沉淀。'
        : outcome === 'auto' ? '本轮已自动提交沉淀。'
        : outcome === 'off' ? '本会话已关闭知识沉淀，本轮未入队。'
        : '';
      if (!outcomeText) return null;
      const policyText = policy === 'auto' ? '持续沉淀' : policy === 'off' ? '始终不沉淀' : '每轮询问';
      return e(
        React.Fragment,
        null,
        e('style', null, TAIL_CSS),
        e('section', { className: 'ah-turnk', 'aria-label': 'AgentHub 知识沉淀状态' },
          e('div', { className: 'ah-turnk-status' },
            e('span', { className: 'ah-turnk-dot' }),
            e('span', { className: 'ah-turnk-text' }, outcomeText),
            e('label', { className: 'ah-turnk-policy' },
              e('span', null, '本会话沉淀'),
              e('select', {
                className: 'ah-turnk-select', value: policy, disabled: Boolean(busy),
                'aria-label': '本会话知识沉淀策略',
                title: '更改策略仅影响下一轮起，不追溯本轮',
                onChange: (ev) => {
                  const value = ev.target.value;
                  if (value !== policy) act(`policy_${value}`);
                },
              },
                e('option', { value: 'ask' }, '每轮询问'),
                e('option', { value: 'auto' }, '持续沉淀'),
                e('option', { value: 'off' }, '始终不沉淀'),
              ),
            ),
          ),
          e('div', { className: 'ah-turnk-hint' }, busy ? '更新策略中…' : `当前策略：${policyText} · 更改仅从下一轮生效`),
          err ? e('div', { className: 'ah-turnk-error' }, err) : null,
        ),
      );
    }

    // Session-level summary card in the conversation flow (turnTail slot).
    // Only the latest turn's instance stays visible/polling; preview entries
    // are editable and committed as one batch.
    function SessionSummaryTail(props) {
      const sessionId = String(props?.sessionId || '');
      const turnNo = Number(props?.turn?.turn);
      const [data, setData] = useState(null);
      const [busy, setBusy] = useState('');
      const [err, setErr] = useState('');
      const [notice, setNotice] = useState('');
      const [entries, setEntries] = useState(null);
      const tokenRef = React.useRef('');

      const acceptState = (res) => {
        setData(res);
        const draft = res?.draft || null;
        if (!draft) {
          tokenRef.current = '';
          setEntries(null);
        } else if (tokenRef.current !== (draft.token || '')) {
          tokenRef.current = draft.token || '';
          setEntries((Array.isArray(draft.entries) ? draft.entries : []).map((x) => ({ ...x, checked: true })));
        }
      };

      useEffect(() => {
        let alive = true;
        let timer = null;
        if (!sessionId || !Number.isFinite(turnNo)) return undefined;
        tokenRef.current = '';
        setData(null);
        setEntries(null);
        setErr('');
        setNotice('');
        const tick = async () => {
          try {
            const res = await call('session-summary-state', { sessionId, turn: turnNo }, 20000);
            if (!alive) return;
            acceptState(res);
            if (res?.isLatest) timer = setTimeout(tick, 7000);
          } catch { /* optional UI: stay hidden when state cannot be read */ }
        };
        tick();
        return () => { alive = false; if (timer) clearTimeout(timer); };
      }, [sessionId, turnNo]);

      async function start(mode) {
        if (busy) return;
        setBusy('start');
        setErr('');
        setNotice('');
        try {
          const res = await call('session-summary-start', { sessionId, turn: turnNo, mode }, 420000);
          acceptState(res);
          if (!res?.draft) setNotice('没有新的对话需要总结。');
        } catch (e2) {
          setErr(String(e2?.message ?? e2));
        } finally {
          setBusy('');
        }
      }

      async function confirm() {
        if (!data?.draft || busy) return;
        const chosen = (entries || []).filter((x) => x.checked).map((x) => ({
          key: x.key, title: x.title, kind: x.kind, body: x.body, triggers: x.triggers,
          topics: x.topics, confidence: x.confidence, visibility: x.visibility, turns: x.turns,
        }));
        if (chosen.length === 0) { setErr('请至少勾选一个经验点。'); return; }
        if (chosen.some((x) => !String(x.title || '').trim() || !String(x.body || '').trim())) {
          setErr('勾选的经验点必须有标题和正文。');
          return;
        }
        setBusy('confirm');
        setErr('');
        setNotice('');
        try {
          const res = await call('session-summary-confirm', {
            sessionId, turn: turnNo, token: data.draft.token, entries: chosen,
          }, 180000);
          acceptState(res);
          setNotice(`已入库 ${res?.created?.length || 0} 条已验证经验（无需再审）${res?.reconcileQueued ? '，并已加入自动整理队列' : ''}${res?.skipped?.length ? `；跳过 ${res.skipped.length} 条` : ''}。`);
        } catch (e2) {
          setErr(String(e2?.message ?? e2));
        } finally {
          setBusy('');
        }
      }

      async function discard() {
        if (busy) return;
        setBusy('discard');
        setErr('');
        setNotice('');
        try {
          const res = await call('session-summary-discard', { sessionId, turn: turnNo, token: data?.draft?.token || '' }, 20000);
          acceptState(res);
        } catch (e2) {
          setErr(String(e2?.message ?? e2));
        } finally {
          setBusy('');
        }
      }

      function updateEntry(i, patch) {
        setEntries((prev) => (prev || []).map((x, j) => (j === i ? { ...x, ...patch } : x)));
      }

      if (!data || !data.isLatest) return null;
      const cursor = data.cursor || null;
      const draft = data.draft || null;
      const disabled = Boolean(busy);
      const selectedCount = (entries || []).filter((x) => x.checked).length;
      let body = null;

      if (!data.project) {
        body = e('div', { className: 'ah-turnk-sub' }, '当前会话目录还没有接入 AgentHub 项目，无法保存会话经验。请先到 AgentHub 页面“接入当前工作区”。');
      } else if (!data.supported) {
        body = e('div', { className: 'ah-turnk-sub' }, data.hubMessage || '当前 Hub Seed 不支持会话级总结（需要升级 Seed 到带 knowledge.meta.* / knowledge.revision 的版本）。');
      } else if (draft) {
        const list = entries || [];
        body = e(React.Fragment, null,
          e('div', { className: 'ah-turnk-sub' }, `项目 ${data.project} · ${draft.mode === 'full' ? '全量重新总结' : '增量总结'} · 第 ${draft.range?.fromTurn ?? '?'}–${draft.range?.toTurn ?? '?'} 轮 · 模型 ${draft.model?.provider || '?'}/${draft.model?.model || '?'}`),
          draft.summary ? e('div', { className: 'ah-sum-summary' }, draft.summary) : null,
          e('div', { className: 'ah-turnk-sub' }, '勾选并点击“全部入库”即完成采纳：会直接记为已验证（相当于你确认通过），不需要再到 AgentHub 页点“通过沉淀”。后面的后台整理只做对账/关联，不会另写一份知识。'),
          list.length === 0
            ? e('div', { className: 'ah-turnk-sub' }, '这次没有提炼出值得长期复用的经验点。')
            : e('div', { className: 'ah-sum-list' },
              ...list.map((x, i) => e('div', { className: 'ah-sum-item', key: x.key || ('p' + i), 'data-checked': x.checked ? 'true' : 'false' },
                e('div', { className: 'ah-sum-item-head' },
                  e('input', { type: 'checkbox', checked: Boolean(x.checked), disabled, 'aria-label': '选择此经验点', onChange: (ev) => updateEntry(i, { checked: ev.target.checked }) }),
                  e('input', { className: 'ah-sum-input', value: x.title || '', disabled, placeholder: '经验标题', 'aria-label': '经验标题', onChange: (ev) => updateEntry(i, { title: ev.target.value }) }),
                ),
                e('div', { className: 'ah-sum-row2' },
                  e('label', null, '类别', e('select', { className: 'ah-sum-small', value: x.kind || 'procedure', disabled, onChange: (ev) => updateEntry(i, { kind: ev.target.value }) },
                    ...['procedure', 'pitfall', 'decision', 'requirement', 'suspected-risk'].map((k) => e('option', { key: k, value: k }, k)))),
                  e('label', null, '置信', e('select', { className: 'ah-sum-small', value: x.confidence || 'medium', disabled, onChange: (ev) => updateEntry(i, { confidence: ev.target.value }) },
                    ...['low', 'medium', 'high'].map((c) => e('option', { key: c, value: c }, c)))),
                  e('label', null, '可见性', e('select', { className: 'ah-sum-small', value: x.visibility || 'shared', disabled, onChange: (ev) => updateEntry(i, { visibility: ev.target.value }) },
                    e('option', { value: 'shared' }, 'shared · 邻居可见'), e('option', { value: 'private' }, 'private · 仅本项目'))),
                ),
                e('div', { className: 'ah-sum-row2' },
                  e('label', null, '领域标签 topics（逗号分隔）', e('input', { className: 'ah-sum-input', value: Array.isArray(x.topics) ? x.topics.join(', ') : '', disabled, onChange: (ev) => updateEntry(i, { topics: ev.target.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean) }) })),
                  e('label', null, '触发词 triggers', e('input', { className: 'ah-sum-input', value: Array.isArray(x.triggers) ? x.triggers.join(', ') : '', disabled, onChange: (ev) => updateEntry(i, { triggers: ev.target.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean) }) })),
                ),
                e('textarea', { className: 'ah-sum-text', rows: 6, value: x.body || '', disabled, placeholder: '经验正文', 'aria-label': '经验正文', onChange: (ev) => updateEntry(i, { body: ev.target.value }) }),
              ))),
          e('div', { className: 'ah-turnk-actions' },
            e('button', { type: 'button', className: 'ah-turnk-btn', 'data-tone': 'primary', disabled: disabled || selectedCount === 0, onClick: confirm }, busy === 'confirm' ? '入库中…' : `全部入库（${selectedCount}）`),
            e('button', { type: 'button', className: 'ah-turnk-btn', 'data-tone': 'soft', disabled, onClick: () => start(draft.mode || 'auto') }, busy === 'start' ? '总结中…' : '重新生成'),
            e('button', { type: 'button', className: 'ah-turnk-btn', 'data-tone': 'quiet', disabled, onClick: discard }, '放弃'),
          ),
        );
      } else {
        const hasCursor = Boolean(cursor);
        const pending = Boolean(data.pendingNew);
        body = e(React.Fragment, null,
          e('div', { className: 'ah-turnk-sub' },
            hasCursor
              ? `已总结至第 ${cursor.lastTurn || '?'} 轮${pending ? '，之后有新对话' : '，目前没有新增对话'}。`
              : '点击按钮，让 Agent 总结本会话截至当前的全部轮次，分点提炼可长期复用的经验。结果先预览，确认后一次入库为已验证经验。'),
          e('div', { className: 'ah-turnk-actions' },
            e('button', { type: 'button', className: 'ah-turnk-btn', 'data-tone': 'primary', disabled: disabled || !data.project || (hasCursor && !pending), onClick: () => start('auto') },
              busy === 'start' ? '正在总结会话…' : (hasCursor ? (pending ? '总结新增对话' : '已是最新') : '总结本次会话')),
            hasCursor ? e('button', { type: 'button', className: 'ah-turnk-btn', 'data-tone': 'soft', disabled, onClick: () => start('full') }, '重新总结全部') : null,
          ),
        );
      }

      return e(React.Fragment, null,
        e('style', null, TAIL_CSS),
        e('section', { className: 'ah-turnk', 'aria-label': 'AgentHub 会话级经验总结' },
          e('div', { className: 'ah-turnk-head' },
            e('span', { className: 'ah-turnk-dot' }),
            e('span', { className: 'ah-turnk-title' }, draft ? '预览：确认要入库的经验点' : 'AgentHub 会话经验'),
            cursor ? e('span', { className: 'ah-turnk-hint' }, `上次总结：第 ${cursor.lastTurn || '?'} 轮`) : null,
          ),
          body,
          notice ? e('div', { className: 'ah-sum-notice' }, notice) : null,
          err ? e('div', { className: 'ah-turnk-error' }, err) : null,
        ),
      );
    }

    function AgentHubPage(props) {
      const [cwd, setCwd] = useState('');
      const [newId, setNewId] = useState('');
      const [newName, setNewName] = useState('');
      const [newDesc, setNewDesc] = useState('');
      const [state, setState] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [busy, setBusy] = useState('');
      const [tick, setTick] = useState(0);
      const [selected, setSelected] = useState('');
      const [recallProject, setRecallProject] = useState('');
      const [query, setQuery] = useState('');
      const [recallResult, setRecallResult] = useState(null);
      const [validation, setValidation] = useState({});
      const [cardView, setCardView] = useState(null);
      const [review, setReview] = useState(null);
      const [reviewTarget, setReviewTarget] = useState('');
      const [hubPathInput, setHubPathInput] = useState('');
      const [seedRepoInput, setSeedRepoInput] = useState('');
      const [pluginRepoInput, setPluginRepoInput] = useState('');
      const [seedReleasesData, setSeedReleasesData] = useState(null);
      const [pluginReleasesData, setPluginReleasesData] = useState(null);
      const [releaseTarget, setReleaseTarget] = useState('');
      const [copyProjectsToNew, setCopyProjectsToNew] = useState(true);
      const [releaseInstallingTag, setReleaseInstallingTag] = useState('');
      const [tab, setTab] = useState('overview');
      const [knowledgeView, setKnowledgeView] = useState('review');
      const [showBootstrap, setShowBootstrap] = useState(false);
      const [editor, setEditor] = useState(null);
      const [assistInput, setAssistInput] = useState('');
      const [assistHistory, setAssistHistory] = useState([]);
      const [assistBusy, setAssistBusy] = useState(false);
      const [editorBusy, setEditorBusy] = useState('');
      const [modelOptions, setModelOptions] = useState([]);
      const [modelLoading, setModelLoading] = useState(false);
      const [assistModel, setAssistModel] = useState(() => {
        try { return window.localStorage.getItem('agenthub.aiModel') || ''; } catch { return ''; }
      });
      const [tagFilter, setTagFilter] = useState('');
      const [tagQuery, setTagQuery] = useState('');
      const [tagOpen, setTagOpen] = useState(false);
      const [titleQuery, setTitleQuery] = useState('');
      const [candidatePage, setCandidatePage] = useState(1);
      const [verifiedPage, setVerifiedPage] = useState(1);
      const [reconcileStatus, setReconcileStatus] = useState(null);
      const [sharingData, setSharingData] = useState(null);

      // Main-slot hooks provided by the DSH web shell.
      const wsSnap = typeof props?.useWorkspaces === 'function' ? props.useWorkspaces((s) => s) : undefined;
      const sessSnap = typeof props?.useSessions === 'function' ? props.useSessions((s) => s) : undefined;
      const panelInfo = typeof props?.usePanelInfo === 'function' ? props.usePanelInfo((s) => s) : undefined;
      const activePanelId = panelInfo?.activePanelId;

      const workspacePaths = useMemo(() => {
        const out = [];
        const add = (p, label) => {
          if (typeof p !== 'string' || !p) return;
          if (!out.some((x) => x.path === p)) out.push({ path: p, label: typeof label === 'string' && label ? label : p });
        };
        for (const w of Array.isArray(wsSnap?.items) ? wsSnap.items : []) add(w?.path, w?.title);
        for (const id of Array.isArray(sessSnap?.ids) ? sessSnap.ids : []) add(sessSnap?.byId?.[id]?.cwd);
        return out;
      }, [wsSnap, sessSnap]);

      // Prefer the directory of the most recently updated Session (the one the
      // sidebar shows as current); fall back to the first DSH Workspace path.
      const recentCwd = useMemo(() => {
        let best = null;
        for (const id of Array.isArray(sessSnap?.ids) ? sessSnap.ids : []) {
          const row = sessSnap?.byId?.[id];
          if (!row || typeof row.cwd !== 'string' || !row.cwd) continue;
          if (!best || (row.updatedAt ?? 0) > (best.updatedAt ?? 0)) best = row;
        }
        return best ? best.cwd : '';
      }, [sessSnap]);
      const initialCwd = recentCwd || workspacePaths[0]?.path || '';

      useEffect(() => {
        if (cwd === '' && initialCwd) setCwd(initialCwd);
      }, [cwd, initialCwd]);

      useEffect(() => {
        setNewId(suggestId(cwd));
      }, [cwd]);

      useEffect(() => {
        if (activePanelId === PANEL_ID) setTick((t) => t + 1);
      }, [activePanelId]);

      // Messages are floating toasts now: successes fade after a few seconds,
      // errors stay a little longer, then both disappear on their own.
      useEffect(() => {
        if (!error && !notice) return undefined;
        const timer = setTimeout(() => {
          setError('');
          setNotice('');
        }, error ? 6000 : 3800);
        return () => clearTimeout(timer);
      }, [error, notice]);

      useEffect(() => {
        let alive = true;
        setLoading(true);
        setError('');
        setState((prev) => (prev && prev.cwd === cwd ? prev : null));
        call('state', { cwd })
          .then((data) => {
            if (!alive) return;
            setState(data);
            if (data?.hub) {
              setHubPathInput(data.hub.hubPath || '');
            }
            // The project rail is workspace-scoped: only show the project that
            // the selected workspace resolves to. Other Hub projects stay hidden
            // instead of leaking into an unrelated workspace view.
            const resolvedId = data?.resolved?.project || '';
            const ids = resolvedId && Array.isArray(data?.projects)
              ? data.projects.filter((p) => p.id === resolvedId).map((p) => p.id)
              : [];
            setSelected((prev) => (ids.includes(prev) ? prev : (ids[0] || '')));
            setRecallProject((prev) => (ids.includes(prev) ? prev : (ids[0] || '')));
          })
          .catch((err) => { if (alive) setError(String(err?.message ?? err)); })
          .finally(() => { if (alive) setLoading(false); });
        return () => { alive = false; };
      }, [cwd, tick]);

      useEffect(() => {
        const seedDefault = state?.hub?.officialSeedRepo || '';
        const pluginDefault = state?.hub?.officialPluginRepo || '';
        if (seedDefault) setSeedRepoInput((prev) => prev || seedDefault);
        if (pluginDefault) setPluginRepoInput((prev) => prev || pluginDefault);
      }, [state?.hub?.officialSeedRepo, state?.hub?.officialPluginRepo]);

      // Knowledge review inbox for the selected project. Reloaded on tick so a
      // promote/reject/merge/stale action immediately refreshes both lists.
      useEffect(() => {
        if (!selected) {
          setReview(null);
          return undefined;
        }
        let alive = true;
        call('review', { project: selected })
          .then((data) => {
            if (!alive) return;
            setReview(data);
            const ids = Array.isArray(data?.verified) ? data.verified.map((v) => v.id) : [];
            setReviewTarget((prev) => (ids.includes(prev) ? prev : (ids[0] || '')));
          })
          .catch((err) => {
            if (alive) setReview({ candidates: [], verified: [], error: String(err?.message ?? err) });
          });
        return () => { alive = false; };
      }, [selected, tick]);

      // Settings-tab data: pending reconcile queues and Hub-level sharing graph.
      useEffect(() => {
        if (tab !== 'settings' || !state?.hub?.compatible) return undefined;
        let alive = true;
        call('knowledge-review-status', {}, 20000)
          .then((d) => { if (alive) setReconcileStatus(d); })
          .catch(() => { if (alive) setReconcileStatus(null); });
        const feats = new Set(Array.isArray(state?.hub?.features) ? state.hub.features : []);
        if (feats.has('knowledge.sharing')) {
          call('sharing-get', {}, 20000)
            .then((d) => { if (alive) setSharingData(d); })
            .catch(() => { if (alive) setSharingData({ shares: [], byProject: {}, issues: [{ level: 'error', message: '读取共享关系失败，请查看 agenthub.log。' }] }); });
        } else {
          setSharingData({ shares: [], byProject: {}, issues: [{ level: 'warning', message: '当前 Seed 不支持跨项目共享关系（knowledge.sharing）；升级 Seed 后可用。' }] });
        }
        return () => { alive = false; };
      }, [tab, tick, state?.hub?.compatible]);

      // Reset filters/pages and close an open editor whenever the project changes.
      useEffect(() => {
        setTagFilter('');
        setTagQuery('');
        setTagOpen(false);
        setTitleQuery('');
        setCandidatePage(1);
        setVerifiedPage(1);
        setEditor(null);
        setAssistHistory([]);
        setAssistInput('');
        setAssistBusy(false);
        setEditorBusy('');
      }, [selected]);

      const allProjects = Array.isArray(state?.projects) ? state.projects : [];
      const current = state?.resolved || null;
      const projects = current ? allProjects.filter((p) => p.id === current.project) : [];
      const selectedProject = projects.find((p) => p.id === selected) || null;
      const hub = state?.hub || null;
      const hubStatusLabel = !hub ? ''
        : (hub.compat === 'ok' ? `Seed v${hub.seedVersion || '?'} · 契约 ${hub.contractVersion ?? '?'}`
          : (hub.compat === 'legacy' || hub.compat === 'legacy_capabilities_missing' ? '旧版 Seed · 兼容模式'
            : (hub.compat === 'uninitialized' ? '未初始化 / 未找到有效 Hub'
              : (hub.compat === 'runtime_error' || hub.compat === 'pctx_error' ? '运行环境异常'
                : (hub.compat === 'invalid_seed' ? 'Seed 配置有误'
                  : (hub.compat === 'plugin_too_old' ? 'Seed 版本过新'
                    : (hub.compat === 'seed_too_old' ? 'Seed 版本过旧' : '版本不兼容')))))));
      const hubStatusTone = hub && hub.compatible ? (hub.compat === 'ok' ? 'ok' : 'warn') : 'warn';

      function refresh() {
        setTick((t) => t + 1);
      }

      async function bindWorkspace(projectId) {
        if (!cwd || busy !== '') return;
        setBusy('workspace-bind');
        setError('');
        setNotice('');
        try {
          const data = await call('workspace-bind', { cwd, project: projectId }, 30000);
          setState(data);
          const resolvedId = data?.resolved?.project || '';
          const ids = resolvedId && Array.isArray(data?.projects)
            ? data.projects.filter((p) => p.id === resolvedId).map((p) => p.id)
            : [];
          setSelected((prev) => (ids.includes(prev) ? prev : (ids[0] || '')));
          setRecallProject((prev) => (ids.includes(prev) ? prev : (ids[0] || '')));
          setCardView(null);
          setRecallResult(null);
          const auto = data?.autoResolved?.project || '';
          if (projectId) {
            setNotice(`已手动绑定到项目 ${resolvedId || projectId}${auto && auto !== (resolvedId || projectId) ? `（目录自动匹配为 ${auto}）` : ''}`);
          } else {
            setNotice(resolvedId ? `已解除手动绑定，按目录自动匹配为 ${resolvedId}` : '已解除手动绑定；当前目录没有自动匹配项目');
          }
          setTick((t) => t + 1);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      function chooseProject(id) {
        if (!id || id === selected) return;
        setSelected(id);
        setRecallProject(id);
        setCardView(null);
        setRecallResult(null);
        if (tab === 'settings') setTab('overview');
      }

      function openKnowledge(view) {
        setTab('knowledge');
        setKnowledgeView(view);
      }

      async function doBootstrap() {
        setNotice('');
        setError('');
        setBusy('bootstrap');
        try {
          const data = await call('bootstrap', {
            id: newId.trim(),
            name: newName.trim() || undefined,
            description: newDesc.trim() || undefined,
            path: cwd,
            adapters: 'generic,dsh',
          }, 90000);
          setNotice(`已接入：${data.project || newId}（${data.files ?? '?'} 个文件）`);
          if (data.project) {
            setSelected(data.project);
            setRecallProject(data.project);
          }
          setNewName('');
          setNewDesc('');
          setShowBootstrap(false);
          setTab('overview');
          setTick((t) => t + 1);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      async function doValidate(project) {
        setSelected(project);
        setNotice('');
        setError('');
        setBusy(`validate:${project}`);
        try {
          const data = await call('validate', { project });
          setValidation((prev) => ({ ...prev, [project]: data }));
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      async function doCard(project) {
        setSelected(project);
        setNotice('');
        setError('');
        setBusy(`card:${project}`);
        try {
          const data = await call('card', { project });
          setCardView(data);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      async function doRecall() {
        const project = recallProject || selected;
        if (!project || !query.trim()) return;
        setNotice('');
        setError('');
        setBusy('recall');
        try {
          const entries = await call('recall', { project, query: query.trim(), limit: 8 });
          setRecallResult({ project, query: query.trim(), entries: Array.isArray(entries) ? entries : [] });
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      async function doBindHub() {
        const target = hubPathInput.trim();
        if (!target) {
          setError('请先填写已有 Hub / Seed 目录。');
          return;
        }
        setNotice('');
        setError('');
        setBusy('hub-bind');
        try {
          const info = await call('hub-bind', { hubPath: target }, 30000);
          setNotice(`已绑定 Hub：${info.hubPath} · Seed ${info.seedVersion || '未声明版本'} · 契约 ${info.contractVersion ?? '?'}`);
          setTick((t) => t + 1);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      async function loadSeedReleases() {
        setError('');
        setNotice('');
        setBusy('seed-release-list');
        try {
          const data = await call('seed-releases', { repo: seedRepoInput.trim() || undefined }, 60000);
          setSeedReleasesData(data);
          if (!seedRepoInput.trim() && data?.repo) setSeedRepoInput(data.repo);
          setNotice(`已读取 ${data.repo}：${data.releases?.length || 0} 个 Release`);
        } catch (err) {
          setSeedReleasesData(null);
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      async function loadPluginReleases() {
        setError('');
        setNotice('');
        setBusy('plugin-release-list');
        try {
          const data = await call('plugin-releases', { repo: pluginRepoInput.trim() || undefined }, 60000);
          setPluginReleasesData(data);
          if (!pluginRepoInput.trim() && data?.repo) setPluginRepoInput(data.repo);
          setNotice(`已读取 ${data.repo}：${data.releases?.length || 0} 个插件 Release`);
        } catch (err) {
          setPluginReleasesData(null);
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      async function installSeedRelease(rel) {
        if (!rel || busy !== '') return;
        setError('');
        setNotice('');
        setBusy('seed-release-install');
        setReleaseInstallingTag(rel.tag);
        try {
          const info = await call('seed-install-release', {
            repo: seedReleasesData?.repo || seedRepoInput.trim() || undefined,
            tag: rel.tag,
            targetPath: releaseTarget.trim() || undefined,
            copyProjectsFrom: copyProjectsToNew ? (hub?.hubPath || '') : '',
          }, 600000);
          setHubPathInput(info.hubPath || '');
          setReleaseTarget('');
          setNotice(`已安装并切换到 Seed ${info.seedVersion || rel.version}：${info.hubPath}${copyProjectsToNew ? '；已复制当前 Hub 的 projects/（旧 Hub 保留）' : '；未复制 projects/'}`);
          setTick((t) => t + 1);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setReleaseInstallingTag('');
          setBusy('');
        }
      }

      async function doKnowledgeAction(action, id, extra = {}) {
        setNotice('');
        setError('');
        setBusy('knowledge');
        try {
          await call('knowledge-action', { project: selected, action, id, ...extra });
          const verb = { promote: '已提升为已验证', reject: '已拒绝', stale: '已标记为过期', merge: '已合并', review: '已标记为已复核' }[action] || action;
          setNotice(`${verb}: ${id}${action === 'merge' ? ' → ' + extra.target : ''}`);
          setRecallResult(null);
          setTick((t) => t + 1);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      async function doReconcileNow(project) {
        if (!project || busy !== '') return;
        setNotice('');
        setError('');
        setBusy(`reconcile:${project}`);
        try {
          const cut = assistModel.indexOf('|');
          const provider = cut > 0 ? assistModel.slice(0, cut) : '';
          const model = cut > 0 ? assistModel.slice(cut + 1) : '';
          const res = await call('knowledge-review-now', { project, ...(provider && model ? { provider, model } : {}) }, 330000);
          if (res?.ok === false) throw new Error(res.error || '知识整理失败');
          if (res?.skipped) {
            setNotice(`知识整理未执行：${res.reason || '没有已入库的 verified 知识'}。`);
            setTick((t) => t + 1);
            return;
          }
          const firstErr = Array.isArray(res?.errors) && res.errors.length ? `；问题：${String(res.errors[0]).slice(0, 200)}` : '';
          setNotice(`知识整理完成：扫描 ${res?.scanned ?? 0}/${res?.totalVerified ?? 0} 条已入库 verified，改动 ${res?.changed ?? 0} 条，生成主题总纲 ${res?.createdIndexIds?.length ?? 0} 篇，剩余未扫描 ${res?.remaining ?? 0} 条${firstErr}`);
          setTick((t) => t + 1);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      async function doReconcileAllNow() {
        if (busy !== '') return;
        setNotice('');
        setError('');
        if (!reconcileStatus) { setError('正在读取知识整理状态，请稍候再试。'); return; }
        const infos = reconcileStatus.projects || {};
        const targets = allProjects
          .map((p) => p.id)
          .filter((id) => id && Number(infos[id]?.verified ?? 0) > 0);
        if (targets.length === 0) {
          setNotice('当前没有已入库的 verified 知识可整理。');
          setTick((t) => t + 1);
          return;
        }
        setBusy('reconcile:all');
        try {
          const cut = assistModel.indexOf('|');
          const provider = cut > 0 ? assistModel.slice(0, cut) : '';
          const model = cut > 0 ? assistModel.slice(cut + 1) : '';
          let scanned = 0;
          let totalVerified = 0;
          let changed = 0;
          let created = 0;
          let remaining = 0;
          const errors = [];
          for (const project of targets) {
            const res = await call('knowledge-review-now', { project, ...(provider && model ? { provider, model } : {}) }, 330000);
            if (res?.ok === false) { errors.push(`${project}: ${res.error || '知识整理失败'}`); continue; }
            if (res?.skipped) { errors.push(`${project}: ${res.reason || '未执行'}`); continue; }
            scanned += Number(res?.scanned ?? 0);
            totalVerified += Number(res?.totalVerified ?? 0);
            changed += Number(res?.changed ?? 0);
            created += Number(res?.createdIndexIds?.length ?? 0);
            remaining += Number(res?.remaining ?? 0);
            if (Array.isArray(res?.errors) && res.errors.length) errors.push(...res.errors.map((x) => `${project}: ${x}`));
          }
          const firstErr = errors.length ? `；问题：${String(errors[0]).slice(0, 200)}` : '';
          setNotice(`知识整理完成（全部项目）：扫描 ${scanned}/${totalVerified} 条已入库 verified，改动 ${changed} 条，生成主题总纲 ${created} 篇，剩余未扫描 ${remaining} 条${firstErr}`);
          setTick((t) => t + 1);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      async function doSetReconcileSchedule(ev) {
        const hours = Number(ev.target.value);
        if (busy !== '') return;
        setNotice('');
        setError('');
        setBusy('reconcile-schedule');
        try {
          const res = await call('knowledge-review-set-schedule', { intervalHours: hours }, 30000);
          setReconcileStatus(res);
          setNotice(hours > 0 ? `已设置知识整理定时：每 ${hours} 小时一次（仅在 DSH 运行期间生效；下次到期自动整理已入库的 verified 知识）` : '已关闭知识整理定时；会话确认后的入库对账与手动知识整理不受影响。');
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      async function toggleSharing(a, b, linked) {
        if (busy !== '') return;
        setNotice('');
        setError('');
        setBusy('sharing');
        try {
          const res = await call('sharing-toggle', { a, b, linked }, 20000);
          setSharingData(res);
          setNotice(linked ? `已建立共享：${a} ↔ ${b}` : `已解除共享：${a} ↔ ${b}`);
          setTick((t) => t + 1);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setBusy('');
        }
      }

      async function loadModelOptions() {
        setModelLoading(true);
        try {
          const data = await call('model-options', {}, 45000);
          let providers = Array.isArray(data?.providers) ? data.providers : [];
          // Compatibility fallback: if the runtime cannot enumerate providers,
          // still offer the route of the current session when it is known.
          if (providers.length === 0 && data?.current?.provider && data?.current?.model) {
            providers = [{ id: data.current.provider, name: data.current.provider, models: [{ id: data.current.model, name: data.current.model }] }];
          }
          setModelOptions(providers);
          let saved = '';
          try { saved = window.localStorage.getItem('agenthub.aiModel') || ''; } catch { /* ignore */ }
          const isValid = (key) => {
            const cut = key.indexOf('|');
            if (cut <= 0) return false;
            const provider = key.slice(0, cut);
            const model = key.slice(cut + 1);
            const p = providers.find((x) => x.id === provider);
            return Boolean(p && Array.isArray(p.models) && p.models.some((m) => m.id === model));
          };
          if (saved && isValid(saved)) {
            setAssistModel(saved);
          } else if (data?.current?.provider && data?.current?.model && isValid(`${data.current.provider}|${data.current.model}`)) {
            setAssistModel(`${data.current.provider}|${data.current.model}`);
          } else {
            const first = providers.find((p) => Array.isArray(p.models) && p.models.length > 0);
            setAssistModel(first ? `${first.id}|${first.models[0].id}` : '');
          }
        } catch (err) {
          setModelOptions([]);
          setError(String(err?.message ?? err));
        } finally {
          setModelLoading(false);
        }
      }

      function openCreateEditor() {
        setError('');
        setNotice('');
        setEditor({ mode: 'create', id: '', status: 'candidate', title: '', kind: '流程', confidence: 'medium', triggersText: '', topicsText: '', visibility: 'shared', body: '' });
        setAssistInput('');
        setAssistHistory([]);
        setAssistBusy(false);
        setEditorBusy('');
      }

      function openEntryEditor(entry) {
        setError('');
        setNotice('');
        setEditor({
          mode: 'edit',
          id: entry.id,
          status: entry.status || 'candidate',
          title: entry.title || '',
          kind: kindLabel(entry.kind || 'procedure'),
          confidence: confidenceValue(entry.confidence || 'medium'),
          triggersText: Array.isArray(entry.triggers) ? entry.triggers.join(', ') : '',
          topicsText: Array.isArray(entry.topics) ? entry.topics.join(', ') : '',
          visibility: entry.visibility === 'private' ? 'private' : 'shared',
          body: entry.body || '',
        });
        setAssistInput('');
        setAssistHistory([]);
        setAssistBusy(false);
        setEditorBusy('');
        loadModelOptions();
      }

      function closeEditor() {
        if (editorBusy || assistBusy) return;
        setEditor(null);
        setAssistHistory([]);
        setAssistInput('');
      }

      function updateEditor(patch) {
        setEditor((prev) => (prev ? { ...prev, ...patch } : prev));
      }

      async function saveEditor(approve) {
        if (!editor) return;
        const title = String(editor.title || '').trim();
        const body = String(editor.body || '');
        if (!title) { setError('标题不能为空'); return; }
        if (!body.trim()) { setError('正文不能为空'); return; }
        setError('');
        setNotice('');
        setEditorBusy(approve ? 'approve' : 'save');
        try {
          const payload = {
            project: selected,
            title,
            kind: kindRaw(editor.kind),
            confidence: confidenceValue(editor.confidence),
            triggers: String(editor.triggersText || '').replace(/，/g, ',').split(',').map((t) => t.trim()).filter(Boolean),
            topics: String(editor.topicsText || '').replace(/，/g, ',').split(',').map((t) => t.trim()).filter(Boolean),
            visibility: editor.visibility === 'private' ? 'private' : 'shared',
            body,
          };
          if (editor.mode === 'create') {
            const data = await call('knowledge-create', { ...payload, status: approve ? 'verified' : 'candidate' }, 30000);
            setNotice(approve ? `已新增并沉淀：${data.id}` : `已新增待审经验：${data.id}`);
          } else {
            await call('knowledge-edit', { ...payload, id: editor.id }, 30000);
            if (approve && editor.status === 'candidate') {
              await call('knowledge-action', { project: selected, action: 'promote', id: editor.id, by: 'user' }, 20000);
              setNotice(`已保存并通过沉淀：${editor.id}`);
            } else {
              setNotice(`已保存修改：${editor.id}`);
            }
          }
          setEditor(null);
          setAssistHistory([]);
          setAssistInput('');
          setKnowledgeView('review');
          setTab('knowledge');
          setTick((t) => t + 1);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setEditorBusy('');
        }
      }

      async function sendAssistant() {
        if (!editor || editor.mode !== 'edit' || assistBusy) return;
        const instruction = assistInput.trim();
        if (!instruction) return;
        setError('');
        setNotice('');
        setAssistBusy(true);
        setAssistHistory((prev) => [...prev, { role: 'user', text: instruction }]);
        setAssistInput('');
        try {
          const cut = assistModel.indexOf('|');
          const provider = cut > 0 ? assistModel.slice(0, cut) : '';
          const model = cut > 0 ? assistModel.slice(cut + 1) : '';
          const data = await call('knowledge-assist', {
            project: selected, id: editor.id, instruction, history: assistHistory,
            ...(provider && model ? { provider, model } : {}),
          }, 90000);
          const p = data?.proposed || {};
          setEditor((prev) => (prev ? {
            ...prev,
            title: p.title ?? prev.title,
            kind: kindLabel(p.kind ?? prev.kind),
            confidence: confidenceValue(p.confidence ?? prev.confidence),
            triggersText: Array.isArray(p.triggers) ? p.triggers.join(', ') : prev.triggersText,
            body: p.body ?? prev.body,
          } : prev));
          setAssistHistory((prev) => [...prev, { role: 'assistant', text: data?.message || '已生成优化建议，请查看左侧表单。' }]);
        } catch (err) {
          setError(String(err?.message ?? err));
        } finally {
          setAssistBusy(false);
        }
      }

      const reviewEnabled = Boolean(hub?.features?.includes('knowledge.review'));
      const editEnabled = Boolean(hub?.features?.includes('knowledge.edit'));
      const assistEnabled = Boolean(hub?.features?.includes('knowledge.assist'));
      const candidateCount = review?.candidates?.length ?? selectedProject?.knowledge?.candidate ?? 0;
      const verifiedCount = review?.verified?.length ?? selectedProject?.knowledge?.verified ?? 0;
      const canBootstrap = Boolean(cwd && newId.trim() && busy !== 'bootstrap');
      const allTags = [...new Set([
        ...(Array.isArray(review?.candidates) ? review.candidates : []),
        ...(Array.isArray(review?.verified) ? review.verified : []),
      ].flatMap((entry) => (Array.isArray(entry.triggers) ? entry.triggers : [])).map((t) => String(t).trim()).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
      const activeTag = allTags.includes(tagFilter) ? tagFilter : '';
      const tagSuggestions = (() => {
        const q = tagQuery.trim().toLowerCase();
        if (!q) return allTags;
        const direct = allTags.filter((t) => t.toLowerCase().includes(q));
        if (direct.length > 0) return direct;
        // Fuzzy fallback: every character of the query appears in order.
        return allTags.filter((t) => {
          let i = 0;
          const s = t.toLowerCase();
          for (const ch of s) {
            if (ch === q[i]) i += 1;
            if (i === q.length) return true;
          }
          return false;
        });
      })();
      const titleNeedle = titleQuery.trim().toLowerCase();
      const matchesTitle = (entry) => !titleNeedle || String(entry?.title || '').toLowerCase().includes(titleNeedle);
      function chooseTag(tag) {
        setTagFilter(tag);
        setTagQuery('');
        setTagOpen(false);
        setCandidatePage(1);
        setVerifiedPage(1);
      }
      function clearKnowledgeFilters() {
        setTagFilter('');
        setTagQuery('');
        setTagOpen(false);
        setTitleQuery('');
        setCandidatePage(1);
        setVerifiedPage(1);
      }

      function statusLabel(value) {
        return { verified: '已验证', candidate: '待审候选', stale: '已过期', superseded: '已替代' }[value] || value || '';
      }
      function confidenceLabel(value) {
        return { high: '高', medium: '中', low: '低', absolute: '绝对可信' }[value] || value || '';
      }
      function confidenceValue(value) {
        const raw = String(value ?? '').trim();
        const map = {
          low: 'low', medium: 'medium', high: 'high', absolute: 'absolute',
          '低': 'low', '中': 'medium', '高': 'high', '绝对可信': 'absolute',
        };
        return map[raw] || map[raw.toLowerCase()] || 'medium';
      }
      function kindLabel(value) {
        return { procedure: '流程', pitfall: '踩坑', decision: '决策', requirement: '需求', 'suspected-risk': '待确认风险', index: '主题总纲' }[value] || value || '';
      }
      function kindRaw(value) {
        const raw = String(value ?? '').trim();
        const map = { '流程': 'procedure', '踩坑': 'pitfall', '决策': 'decision', '需求': 'requirement', '待确认风险': 'suspected-risk', '主题总纲': 'index' };
        return map[raw] || raw || 'procedure';
      }
      function bindingSourceLabel(value) {
        const source = String(value || '');
        if (source === 'config') return '默认配置';
        if (source === 'file') return '绑定文件';
        if (source.startsWith('env:')) return '环境变量';
        if (source === 'local' || source === 'local-dev') return '本地目录';
        if (source === 'custom-url') return '自定义地址';
        return source;
      }

      function releaseVersionParts(value) {
        const m = String(value || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
        if (!m) return null;
        return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' };
      }

      function sortReleaseRows(rows) {
        return [...(Array.isArray(rows) ? rows : [])].sort((a, b) => {
          const A = releaseVersionParts(a?.version);
          const B = releaseVersionParts(b?.version);
          if (A && B) {
            for (let i = 0; i < 3; i += 1) if (A.nums[i] !== B.nums[i]) return B.nums[i] - A.nums[i];
            if (A.pre !== B.pre) return A.pre ? 1 : -1;
            if (A.pre && B.pre) return B.pre.localeCompare(A.pre);
          } else if (A || B) {
            return A ? -1 : 1;
          }
          return String(b?.publishedAt || '').localeCompare(String(a?.publishedAt || ''));
        });
      }

      function formatReleaseTime(value) {
        const s = String(value || '').trim();
        return s ? s.replace('T', ' ').slice(0, 19) : '';
      }

      function renderEmpty(title, text, action) {
        return e(
          'div',
          { className: 'ah-empty' },
          e('div', { className: 'ah-empty-title' }, title),
          e('div', { className: 'ah-empty-text' }, text),
          action || null,
        );
      }

      function renderSpinner(text) {
        return e('div', { className: 'ah-empty' }, e('span', { className: 'ah-spinner' }), ' ', text || '加载中…');
      }

      function renderBootstrapForm() {
        return e(
          'section',
          { className: 'ah-panel' },
          e('div', { className: 'ah-panel-head' },
            e('h2', { className: 'ah-h2' }, '接入当前工作区'),
            e('span', { className: 'ah-muted' }, cwd || '未选择工作区'),
            e('span', { className: 'ah-spacer' }),
            e('button', { className: 'ah-btn ah-btn-sm', 'data-tone': 'ghost', onClick: () => setShowBootstrap(false) }, '关闭'),
          ),
          e('div', { className: 'ah-form-grid' },
            e('label', { className: 'ah-field' },
              e('span', { className: 'ah-label' }, '项目 id'),
              e('input', { className: 'ah-input', value: newId, onChange: (ev) => setNewId(ev.target.value), placeholder: 'my-project' }),
            ),
            e('label', { className: 'ah-field' },
              e('span', { className: 'ah-label' }, '显示名（可选）'),
              e('input', { className: 'ah-input', value: newName, onChange: (ev) => setNewName(ev.target.value) }),
            ),
            e('label', { className: 'ah-field ah-span-2' },
              e('span', { className: 'ah-label' }, '一句话说明（可选）'),
              e('input', { className: 'ah-input', value: newDesc, onChange: (ev) => setNewDesc(ev.target.value) }),
            ),
          ),
          e('div', { className: 'ah-actions', style: { marginTop: 16 } },
            e('button', { className: 'ah-btn', 'data-tone': 'primary', onClick: doBootstrap, disabled: !canBootstrap }, busy === 'bootstrap' ? '接入中…' : '接入当前工作区'),
            e('span', { className: 'ah-muted' }, '创建项目包与 AGENTS.md / .dsh/skills；不覆盖已有项目包。'),
          ),
        );
      }

      function renderOverview() {
        if (loading && !state) return e('section', { className: 'ah-panel' }, renderSpinner('正在读取 AgentHub…'));
        if (!selectedProject) {
          const canOpenBootstrap = Boolean(cwd && !current);
          if (showBootstrap && canOpenBootstrap) return renderBootstrapForm();
          return e(
            'section',
            { className: 'ah-panel quiet' },
            renderEmpty(
              hub && !hub.compatible ? 'Hub 需要处理' : '还没有可用的项目',
              hub && !hub.compatible ? hub.message : (cwd ? '当前工作区还未接入 AgentHub。接入后会生成项目卡、知识库与适配入口。' : '请先在左侧选择工作区。'),
              canOpenBootstrap
                ? e('div', { className: 'ah-actions' },
                  e('button', { className: 'ah-btn', 'data-tone': 'primary', onClick: () => setShowBootstrap(true) }, '接入当前工作区'),
                  e('button', { className: 'ah-btn', 'data-tone': 'ghost', onClick: () => setTab('settings') }, 'Hub 设置'),
                )
                : null,
            ),
          );
        }
        const v = validation[selectedProject.id];
        const cardData = cardView && cardView.project === selectedProject.id ? cardView : null;
        return e(
          React.Fragment,
          null,
          e(
            'section',
            { className: 'ah-panel' },
            e('div', { className: 'ah-overview-head' },
              e('div', null,
                e('div', { className: 'ah-eyebrow' }, '当前项目'),
                e('h1', { className: 'ah-h1' }, selectedProject.name || selectedProject.id),
                selectedProject.description ? e('p', { className: 'ah-sub' }, selectedProject.description) : null,
              ),
              e('div', { className: 'ah-badges' },
                e('span', { className: 'ah-chip' }, selectedProject.id),
                e('span', { className: 'ah-chip' }, selectedProject.status || 'active'),
                current && current.project === selectedProject.id ? e('span', { className: 'ah-chip', 'data-tone': 'ok' }, current.source === 'manual' ? '当前工作区 · 手动绑定' : '当前工作区') : null,
                current?.source === 'manual' ? e('span', { className: 'ah-chip', 'data-tone': 'warn' }, `目录自动匹配：${state?.autoResolved?.project || '无'}`) : null,
              ),
            ),
            e('div', { className: 'ah-stats' },
              e('div', { className: 'ah-stat accent' }, e('div', { className: 'ah-stat-val' }, verifiedCount), e('div', { className: 'ah-stat-label' }, '已验证经验')),
              e('div', { className: 'ah-stat' }, e('div', { className: 'ah-stat-val' }, candidateCount), e('div', { className: 'ah-stat-label' }, '待审候选')),
              e('div', { className: 'ah-stat' }, e('div', { className: 'ah-stat-val' }, selectedProject.knowledge?.indexes ?? 0), e('div', { className: 'ah-stat-label' }, '主题总纲')),
            ),
            e('div', { className: 'ah-actions', style: { marginTop: 18 } },
              e('button', { className: 'ah-btn', 'data-tone': 'primary', onClick: () => doCard(selectedProject.id), disabled: busy !== '' }, busy === `card:${selectedProject.id}` ? '读取中…' : '查看项目卡'),
              e('button', { className: 'ah-btn', onClick: () => doValidate(selectedProject.id), disabled: busy !== '' }, busy === `validate:${selectedProject.id}` ? '校验中…' : '校验项目'),
              reviewEnabled ? e('button', { className: 'ah-btn', 'data-tone': 'ghost', onClick: () => openKnowledge('review') }, '审阅知识 →') : null,
              e('button', { className: 'ah-btn', 'data-tone': 'ghost', onClick: () => openKnowledge('recall') }, '召回经验 →'),
            ),
          ),
          e(
            'section',
            { className: 'ah-panel quiet' },
            e('div', { className: 'ah-panel-head' }, e('h2', { className: 'ah-h2' }, '项目信息')),
            e('div', { className: 'ah-kv' },
              e('div', { className: 'ah-kv-row wide' }, e('span', { className: 'ah-label' }, '项目目录'), e('span', { className: 'ah-code' }, selectedProject.root || '—')),
              e('div', { className: 'ah-kv-row' }, e('span', { className: 'ah-label' }, '入口技能'), e('span', { className: 'ah-code' }, selectedProject.entrySkill || '—')),
              e('div', { className: 'ah-kv-row' }, e('span', { className: 'ah-label' }, '适配器'), e('span', { className: 'ah-code' }, (selectedProject.adapters || []).join(', ') || '—')),
            ),
          ),
          v ? e('section', { className: 'ah-panel' }, e('div', { className: 'ah-panel-head' }, e('h2', { className: 'ah-h2' }, '校验结果')), e('pre', { className: 'ah-pre' }, formatValidation(v))) : null,
          cardData ? e('section', { className: 'ah-panel' }, e('div', { className: 'ah-panel-head' }, e('h2', { className: 'ah-h2' }, '项目卡')), e('pre', { className: 'ah-pre' }, cardData.card)) : null,
          showBootstrap && !current ? renderBootstrapForm() : null,
        );
      }

      function renderReview() {
        if (review === null) return e('section', { className: 'ah-panel' }, renderSpinner('正在读取候选…'));
        const candidates = Array.isArray(review.candidates) ? review.candidates : [];
        const verified = Array.isArray(review.verified) ? review.verified : [];
        const filteredCandidates = (activeTag ? candidates.filter((c) => Array.isArray(c.triggers) && c.triggers.includes(activeTag)) : candidates)
          .filter(matchesTitle);
        const filteredVerified = (activeTag ? verified.filter((v) => Array.isArray(v.triggers) && v.triggers.includes(activeTag)) : verified)
          .filter(matchesTitle);
        const cTotalPages = Math.max(1, Math.ceil(filteredCandidates.length / REVIEW_PAGE_SIZE));
        const vTotalPages = Math.max(1, Math.ceil(filteredVerified.length / REVIEW_PAGE_SIZE));
        const cPage = Math.min(candidatePage, cTotalPages);
        const vPage = Math.min(verifiedPage, vTotalPages);
        const pagedCandidates = filteredCandidates.slice((cPage - 1) * REVIEW_PAGE_SIZE, cPage * REVIEW_PAGE_SIZE);
        const pagedVerified = filteredVerified.slice((vPage - 1) * REVIEW_PAGE_SIZE, vPage * REVIEW_PAGE_SIZE);
        return e(
          'section',
          { className: 'ah-panel' },
          e('div', { className: 'ah-panel-head' },
            e('h2', { className: 'ah-h2' }, '待审候选'),
            e('span', { className: 'ah-muted' }, `${filteredCandidates.length} 条 · 确认前只是线索`),
            e('span', { className: 'ah-spacer' }),
            (selectedProject.curationQueued ?? 0) > 0 ? e('span', { className: 'ah-chip', 'data-tone': 'warn' }, `待整理 ${selectedProject.curationQueued}`) : null,
          ),
          review.error ? e('div', { className: 'ah-msg', 'data-tone': 'error' }, review.error) : null,
          filteredCandidates.length === 0
            ? renderEmpty((activeTag || titleNeedle) ? '没有符合筛选条件的待审候选' : '没有待审候选', (activeTag || titleNeedle) ? '可以修改标题搜索、切换或清除标签筛选。' : '自动整理器新生成的候选会先进入待审收件箱；只有经你复验后才提升为已验证。')
            : e(React.Fragment, null,
              verified.length > 0
                ? e('div', { className: 'ah-form-row', style: { marginBottom: 14 } },
                  e('span', { className: 'ah-label' }, '合并目标'),
                  e('select', { className: 'ah-select', style: { maxWidth: 520 }, value: reviewTarget, onChange: (ev) => setReviewTarget(ev.target.value) },
                    ...verified.map((v) => e('option', { value: v.id, key: v.id }, `${v.id} · ${v.title}`)),
                  ),
                )
                : null,
              e('div', { className: 'ah-review-list' },
                ...pagedCandidates.map((c) => e('article', { className: 'ah-review-card', key: c.id },
                  e('div', { className: 'ah-review-top' },
                    e('div', { className: 'ah-review-titlewrap' },
                      e('h3', { className: 'ah-h3' }, c.title),
                      e('div', { className: 'ah-meta-row' },
                        e('span', { className: 'ah-chip' }, confidenceLabel(c.confidence || 'medium')),
                        e('span', { className: 'ah-chip' }, kindLabel(c.kind || '')),
                        e('span', { className: 'ah-code' }, c.id),
                        c.origin ? e('span', { className: 'ah-chip', key: 'origin' }, c.origin) : null,
                        c.needs_review ? e('span', { className: 'ah-chip', 'data-tone': 'warn', key: 'needs-review' }, '待复核') : null,
                        ...(Array.isArray(c.topics) ? c.topics.slice(0, 5) : []).map((t) => e('span', { className: 'ah-chip', key: 'topic-' + t }, 'topic:' + t)),
                        ...(Array.isArray(c.triggers) ? c.triggers.slice(0, 8) : []).map((t) => e('span', { className: 'ah-tag', key: 'tag-' + t }, '#' + t)),
                      ),
                    ),
                    e('div', { className: 'ah-review-actions' },
                      editEnabled ? e('button', { className: 'ah-btn ah-btn-sm', disabled: busy !== '', onClick: () => openEntryEditor(c) }, '编辑 / AI 优化') : null,
                      e('button', { className: 'ah-btn ah-btn-sm', 'data-tone': 'primary', disabled: busy !== '', onClick: () => doKnowledgeAction('promote', c.id) }, '通过沉淀'),
                      e('button', { className: 'ah-btn ah-btn-sm', disabled: busy !== '' || !reviewTarget, onClick: () => doKnowledgeAction('merge', c.id, { target: reviewTarget }) }, '合并到所选'),
                      e('button', { className: 'ah-btn ah-btn-sm', 'data-tone': 'danger', disabled: busy !== '', onClick: () => doKnowledgeAction('reject', c.id) }, '拒绝'),
                    ),
                  ),
                  String(c.body || '').trim()
                    ? e('div', { className: 'ah-preview' }, String(c.body).replace(/\s+/g, ' ').trim())
                    : null,
                  e('details', { className: 'ah-disclosure' },
                    e('summary', null, '查看完整正文与来源'),
                    e('div', { className: 'ah-body' }, c.body),
                    Array.isArray(c.source) && c.source.length > 0 ? e('div', { className: 'ah-source' }, '来源：' + c.source.join(' · ')) : null,
                  ),
                )),
              ),
              renderPager(filteredCandidates.length, cPage, setCandidatePage, '待审'),
            ),
          filteredVerified.length > 0
            ? e('div', { className: 'ah-verified' },
              e('div', { className: 'ah-verified-heading' },
                e('span', { className: 'ah-h2' }, '已验证经验'),
                e('span', { className: 'ah-muted' }, `${filteredVerified.length} 条 · 默认折叠；点条目底部展开全文`),
              ),
              e('div', { className: 'ah-verified-list' },
                ...pagedVerified.map((v) => e('div', { className: 'ah-verified-row', key: v.id },
                  e('div', { className: 'ah-verified-main' },
                    e('details', { className: 'ah-verified-item' },
                      e('summary', { className: 'ah-verified-summary' },
                        e('div', { className: 'ah-verified-head' },
                          e('span', { className: 'ah-verified-title' }, v.title),
                          e('span', { className: 'ah-muted' }, `${v.id}${v.origin ? ' · ' + v.origin : ''}${v.visibility === 'private' ? ' · private' : ''}${v.confidence ? ' · ' + confidenceLabel(v.confidence) : ''}${v.kind ? ' · ' + kindLabel(v.kind) : ''}${v.needs_review ? ' · 待复核' : ''}`),
                          (Array.isArray(v.topics) && v.topics.length > 0) ? e('div', { className: 'ah-tag-row', style: { marginTop: 2 } }, ...v.topics.slice(0, 6).map((t) => e('span', { className: 'ah-chip', key: 'topic-' + t }, 'topic:' + t))) : null,
                          (Array.isArray(v.triggers) && v.triggers.length > 0) ? e('div', { className: 'ah-tag-row', style: { marginTop: 2 } }, ...v.triggers.slice(0, 8).map((t) => e('span', { className: 'ah-tag', key: 'tag-' + t }, '#' + t))) : null,
                        ),
                        String(v.body || '').trim()
                          ? e('div', { className: 'ah-preview' }, String(v.body).replace(/\s+/g, ' ').trim())
                          : e('div', { className: 'ah-muted' }, '（无正文）'),
                        e('div', { className: 'ah-expand-hint' }, '展开全部内容与来源 ↓'),
                      ),
                      e('div', { className: 'ah-verified-full' },
                        e('div', { className: 'ah-verified-body' }, String(v.body || '').trim() || '（无正文）'),
                        Array.isArray(v.source) && v.source.length > 0 ? e('div', { className: 'ah-source' }, '来源：' + v.source.join(' · ')) : null,
                      ),
                    ),
                  ),
                  e('div', { className: 'ah-verified-actions' },
                    v.needs_review ? e('button', { className: 'ah-btn ah-btn-sm', 'data-tone': 'primary', disabled: busy !== '', onClick: () => doKnowledgeAction('review', v.id) }, '标记已复核') : null,
                    editEnabled ? e('button', { className: 'ah-btn ah-btn-sm', disabled: busy !== '', onClick: () => openEntryEditor(v) }, '编辑 / AI 优化') : null,
                    e('button', { className: 'ah-btn ah-btn-sm', disabled: busy !== '', onClick: () => doKnowledgeAction('stale', v.id) }, '标记过期'),
                  ),
                )),
              ),
              renderPager(filteredVerified.length, vPage, setVerifiedPage, '已验证'),
            )
            : (verified.length === 0 ? null : renderEmpty((activeTag || titleNeedle) ? '没有符合筛选条件的已验证经验' : '没有已验证经验', (activeTag || titleNeedle) ? '可以修改标题搜索、切换或清除标签筛选。' : '通过复验的候选会出现在这里。')),
        );
      }
      function renderRecall() {
        const entries = Array.isArray(recallResult?.entries)
          ? (activeTag ? recallResult.entries.filter((e2) => Array.isArray(e2.triggers) && e2.triggers.includes(activeTag)) : recallResult.entries)
            .filter(matchesTitle)
          : [];
        return e(
          React.Fragment,
          null,
          e('section', { className: 'ah-panel' },
            e('div', { className: 'ah-search-row' },
              e('input', {
                className: 'ah-input ah-search-input',
                value: query,
                placeholder: '输入任务关键词，例如：部署 / 重启 / 报错',
                onChange: (ev) => setQuery(ev.target.value),
                onKeyDown: (ev) => { if (ev.key === 'Enter') doRecall(); },
              }),
              e('button', { className: 'ah-btn', 'data-tone': 'primary', onClick: doRecall, disabled: busy !== '' || !query.trim() || !(recallProject || selected) }, busy === 'recall' ? '召回中…' : '召回'),
            ),
            e('p', { className: 'ah-note' }, '在当前项目中按标题、触发词、领域标签和正文匹配，并附带 Hub 共享邻居的经验（标注来源）。本项目优先；已验证的经验可直接遵循，待审候选只是线索。'),
          ),
          recallResult
            ? e('section', { className: 'ah-panel quiet' },
              e('div', { className: 'ah-panel-head' },
                e('h2', { className: 'ah-h2' }, '召回结果'),
                e('span', { className: 'ah-muted' }, `${recallResult.project} · “${recallResult.query}” · ${entries.length} 条${activeTag ? ` · 标签 ${activeTag}` : ''}${titleNeedle ? ` · 标题含“${titleQuery.trim()}”` : ''}`),
              ),
              entries.length === 0
                ? renderEmpty('没有命中经验', (activeTag || titleNeedle) ? '当前标签或标题筛选下没有结果，可修改或清除筛选。' : '换一个关键词再试试。')
                : e('div', { className: 'ah-result-list' },
                  ...entries.map((entry) => e('article', { className: 'ah-result-card', key: entry.id },
                    e('div', { className: 'ah-result-head' },
                      e('div', { className: 'ah-result-title' }, entry.title),
                      e('div', { className: 'ah-meta-row', style: { marginTop: 0 } },
                        e('span', { className: 'ah-chip', 'data-tone': entry.status === 'verified' ? 'ok' : (entry.kind === 'suspected-risk' ? 'warn' : '') }, statusLabel(entry.status)),
                        e('span', { className: 'ah-chip' }, confidenceLabel(entry.confidence)),
                        e('span', { className: 'ah-chip' }, kindLabel(entry.kind)),
                        e('span', { className: 'ah-code' }, entry.id),
                        e('span', { className: 'ah-chip', 'data-tone': entry.shared ? 'warn' : '' }, entry.shared ? `共享自 ${entry.origin || '?'}` : '本项目'),
                        ...(Array.isArray(entry.topics) ? entry.topics.slice(0, 5) : []).map((t) => e('span', { className: 'ah-chip', key: 'topic-' + t }, 'topic:' + t)),
                        ...(entry.needs_review ? [e('span', { className: 'ah-chip', 'data-tone': 'warn', key: 'needs-review' }, '待复核')] : []),
                      ),
                    ),
                    entry.shared ? e('div', { className: 'ah-muted', style: { fontSize: 12, marginBottom: 6 } }, '共享邻居的经验仅作参考与印证；冲突时以本项目条目为准。') : null,
                    e('div', { className: 'ah-result-body' }, entry.body),
                  )),
                ),
            )
            : null,
        );
      }

      function renderKnowledge() {
        if (!selectedProject) return e('section', { className: 'ah-panel quiet' }, renderEmpty('未选择项目', '从左侧选择一个项目，查看它的知识与召回。'));
        const showReview = reviewEnabled && knowledgeView === 'review';
        return e(
          React.Fragment,
          null,
          e('div', { className: 'ah-section-head' },
            e('div', null,
              e('div', { className: 'ah-eyebrow' }, '知识库'),
              e('h1', { className: 'ah-h1' }, selectedProject.name || selectedProject.id),
              e('p', { className: 'ah-sub' }, `已验证 ${selectedProject.knowledge?.verified ?? 0} · 待审候选 ${selectedProject.knowledge?.candidate ?? 0} · 主题总纲 ${selectedProject.knowledge?.indexes ?? 0} · 待复核 ${selectedProject.knowledge?.needsReview ?? 0}`),
            ),
            e('div', { className: 'ah-k-head-actions' },
              editEnabled ? e('button', { type: 'button', className: 'ah-btn', onClick: openCreateEditor }, '＋ 新增经验') : null,
              e('div', { className: 'ah-segment' },
                reviewEnabled
                  ? e('button', { type: 'button', className: 'ah-seg', 'data-active': knowledgeView === 'review' ? 'true' : 'false', onClick: () => setKnowledgeView('review') }, '审阅', candidateCount > 0 ? e('span', { className: 'ah-tab-count' }, candidateCount) : null)
                  : null,
                e('button', { type: 'button', className: 'ah-seg', 'data-active': showReview ? 'false' : 'true', onClick: () => setKnowledgeView('recall') }, '经验召回'),
              ),
            ),
          ),
          e('div', { className: 'ah-filter-bar' },
            e('span', { className: 'ah-label' }, '标题'),
            e('input', {
              className: 'ah-input ah-title-search',
              value: titleQuery,
              onChange: (ev) => { setTitleQuery(ev.target.value); setCandidatePage(1); setVerifiedPage(1); },
              onFocus: () => setTagOpen(false),
              placeholder: '按标题搜索相关经验…',
              'aria-label': '按标题筛选经验',
            }),
            allTags.length > 0 ? e(React.Fragment, null,
              e('span', { className: 'ah-label' }, '标签'),
              e('div', {
                className: 'ah-tag-picker',
                onBlur: (ev) => { if (!ev.currentTarget.contains(ev.relatedTarget)) setTagOpen(false); },
              },
                e('input', {
                  className: 'ah-input ah-tag-search',
                  value: tagQuery,
                  placeholder: activeTag ? `已选：${activeTag}` : '输入关键字搜索标签…',
                  'aria-label': '搜索标签',
                  onFocus: () => setTagOpen(true),
                  onChange: (ev) => {
                    setTagQuery(ev.target.value);
                    if (tagFilter) setTagFilter('');
                    setTagOpen(true);
                    setCandidatePage(1);
                    setVerifiedPage(1);
                  },
                  onKeyDown: (ev) => {
                    if (ev.key === 'Escape') { setTagOpen(false); ev.currentTarget.blur(); }
                    else if (ev.key === 'Enter' && tagOpen && tagSuggestions.length > 0) { ev.preventDefault(); chooseTag(tagSuggestions[0]); }
                  },
                }),
                tagOpen
                  ? e('div', { className: 'ah-tag-menu', role: 'listbox', 'aria-label': '标签候选' },
                    e('button', { type: 'button', className: 'ah-tag-option', 'data-active': activeTag ? 'false' : 'true', onMouseDown: (ev) => ev.preventDefault(), onClick: () => chooseTag('') }, '全部标签'),
                    ...tagSuggestions.map((t) => e('button', { type: 'button', key: t, className: 'ah-tag-option', 'data-active': activeTag === t ? 'true' : 'false', onMouseDown: (ev) => ev.preventDefault(), onClick: () => chooseTag(t) }, t)),
                    tagSuggestions.length === 0 ? e('div', { className: 'ah-tag-empty' }, '没有匹配的标签') : null,
                  )
                  : null,
              ),
            ) : null,
            (activeTag || titleQuery || tagQuery)
              ? e('button', { type: 'button', className: 'ah-btn ah-btn-sm', 'data-tone': 'ghost', onClick: clearKnowledgeFilters }, '清除筛选')
              : null,
            e('span', { className: 'ah-spacer' }),
            e('span', { className: 'ah-muted' }, activeTag ? `已选标签：${activeTag}` : (allTags.length > 0 ? `${allTags.length} 个标签可搜索` : '暂无标签')),
          ),
          showReview ? renderReview() : renderRecall(),
        );
      }

      function renderPager(total, page, setPage, noun) {
        const pages = Math.max(1, Math.ceil(total / REVIEW_PAGE_SIZE));
        if (pages <= 1) return null;
        return e('div', { className: 'ah-pager' },
          e('button', { type: 'button', className: 'ah-btn ah-btn-sm', disabled: page <= 1, onClick: () => setPage(Math.max(1, page - 1)) }, '上一页'),
          e('span', { className: 'ah-muted' }, `第 ${page} / ${pages} 页 · 共 ${total} 条${noun || ''}`),
          e('button', { type: 'button', className: 'ah-btn ah-btn-sm', disabled: page >= pages, onClick: () => setPage(Math.min(pages, page + 1)) }, '下一页'),
        );
      }

      function renderEditor() {
        if (!editor) return null;
        const isNew = editor.mode === 'create';
        const status = isNew ? 'candidate' : editor.status;
        return e(
          'div',
          { className: 'ah-editor-backdrop', role: 'dialog', 'aria-modal': 'true' },
          e(
            'section',
            { className: 'ah-editor' },
            e(
              'header',
              { className: 'ah-editor-head' },
              e('div', { style: { flex: 1, minWidth: 0 } },
                e('div', { className: 'ah-eyebrow' }, isNew ? '新建经验' : '编辑经验'),
                e('h2', { className: 'ah-h2' }, isNew ? '新增经验条目' : (editor.title || editor.id)),
                e('div', { className: 'ah-meta-row', style: { marginTop: 6 } },
                  e('span', { className: 'ah-chip' }, statusLabel(status)),
                  editor.id ? e('span', { className: 'ah-code' }, editor.id) : null,
                ),
              ),
              e('button', { type: 'button', className: 'ah-btn ah-btn-sm', 'data-tone': 'ghost', disabled: editorBusy !== '' || assistBusy, onClick: closeEditor }, '关闭'),
            ),
            e(
              'div',
              { className: 'ah-editor-body' },
              e('div', { className: 'ah-form-grid' },
                e('label', { className: 'ah-field ah-span-2' },
                  e('span', { className: 'ah-label' }, '标题'),
                  e('input', { className: 'ah-input', value: editor.title, onChange: (ev) => updateEditor({ title: ev.target.value }), placeholder: '一句话说明这条经验' }),
                ),
                e('label', { className: 'ah-field' },
                  e('span', { className: 'ah-label' }, '类别（可自定义）'),
                  e('input', { className: 'ah-input', list: 'ah-kind-options', value: editor.kind, onChange: (ev) => updateEditor({ kind: ev.target.value }), placeholder: '流程 / 踩坑 / 决策 / 需求 / 待确认风险，或自定义' }),
                ),
                e('label', { className: 'ah-field' },
                  e('span', { className: 'ah-label' }, '可信度（固定选项）'),
                  e('select', { className: 'ah-select', value: editor.confidence, onChange: (ev) => updateEditor({ confidence: ev.target.value }) },
                    ...CONFIDENCE_OPTIONS.map(([value, label]) => e('option', { value, key: value }, label)),
                  ),
                ),
                e('label', { className: 'ah-field ah-span-2' },
                  e('span', { className: 'ah-label' }, '标签（逗号分隔）'),
                  e('input', { className: 'ah-input', value: editor.triggersText, onChange: (ev) => updateEditor({ triggersText: ev.target.value }), placeholder: '例如：部署, 回滚, 注意事项' }),
                ),
                e('label', { className: 'ah-field' },
                  e('span', { className: 'ah-label' }, '领域标签 topics（逗号分隔）'),
                  e('input', { className: 'ah-input', value: editor.topicsText || '', onChange: (ev) => updateEditor({ topicsText: ev.target.value }), placeholder: '例如：pump, vacuum, wpf-uia' }),
                ),
                e('label', { className: 'ah-field' },
                  e('span', { className: 'ah-label' }, '可见性'),
                  e('select', { className: 'ah-select', value: editor.visibility || 'shared', onChange: (ev) => updateEditor({ visibility: ev.target.value }) },
                    e('option', { value: 'shared' }, 'shared · 共享邻居可读'),
                    e('option', { value: 'private' }, 'private · 仅本项目'),
                  ),
                ),
                e('datalist', { id: 'ah-kind-options' },
                  ...KIND_OPTIONS.map(([, label]) => e('option', { value: label, key: label })),
                ),
              ),
              e('label', { className: 'ah-field' },
                e('span', { className: 'ah-label' }, '正文（Markdown）'),
                e('textarea', { className: 'ah-textarea ah-editor-body-text', value: editor.body, onChange: (ev) => updateEditor({ body: ev.target.value }), placeholder: '写给未来 AI / 人看的具体做法、原因、验证方式、注意事项…' }),
              ),
              (editor.mode === 'edit' && assistEnabled)
                ? e('section', { className: 'ah-ai-section' },
                  e('div', { className: 'ah-h3' }, 'AI 优化讨论'),
                  e('p', { className: 'ah-note' }, '告诉 AI 想怎么改（例如：改短、补充原因、换标签、把可信度改成绝对可信）。AI 的建议只会填入表单，点击“保存修改”后才会写回 Markdown。'),
                  e('div', { className: 'ah-form-row' },
                    e('span', { className: 'ah-label' }, 'AI 模型'),
                    e('select', {
                      className: 'ah-select',
                      style: { maxWidth: 460, minWidth: 260 },
                      value: assistModel,
                      disabled: modelLoading || assistBusy || modelOptions.length === 0,
                      onChange: (ev) => {
                        const value = ev.target.value;
                        setAssistModel(value);
                        try { window.localStorage.setItem('agenthub.aiModel', value); } catch { /* ignore */ }
                      },
                    },
                      ...modelOptions.flatMap((p) => (Array.isArray(p.models) ? p.models : []).map((m) => e('option', { value: `${p.id}|${m.id}`, key: `${p.id}|${m.id}` }, `${p.name} / ${m.name || m.id}`))),
                    ),
                    modelLoading
                      ? e('span', { className: 'ah-muted' }, '读取可用模型…')
                      : (modelOptions.length === 0 ? e('span', { className: 'ah-muted' }, '未发现可用模型；请先在 DSH 设置里配置 AI 密钥') : null),
                  ),
                  assistHistory.length
                    ? e('div', { className: 'ah-ai-messages' },
                      ...assistHistory.map((m, i) => e('div', { className: 'ah-ai-msg', 'data-role': m.role, key: i },
                        e('div', { className: 'ah-ai-role' }, m.role === 'user' ? '你' : 'AI'),
                        e('div', { className: 'ah-ai-text' }, m.text),
                      )),
                    )
                    : e('div', { className: 'ah-muted' }, '还没有讨论。输入一条指令开始。'),
                  e('div', { className: 'ah-ai-input-row' },
                    e('textarea', {
                      className: 'ah-textarea ah-ai-input',
                      value: assistInput,
                      onChange: (ev) => setAssistInput(ev.target.value),
                      placeholder: '例如：请把步骤改得更短，并补充“先备份配置”的注意事项',
                      onKeyDown: (ev) => { if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) sendAssistant(); },
                    }),
                    e('button', { type: 'button', className: 'ah-btn', 'data-tone': 'primary', disabled: assistBusy || editorBusy !== '' || !assistInput.trim(), onClick: sendAssistant }, assistBusy ? 'AI 思考中…' : '发送给 AI'),
                  ),
                )
                : null,
              (!assistEnabled && editor.mode === 'edit')
                ? e('p', { className: 'ah-note' }, '当前 Hub Seed 不支持 AI 优化讨论（需 pctx capability knowledge.assist）。')
                : null,
            ),
            e(
              'footer',
              { className: 'ah-editor-foot' },
              e('span', { className: 'ah-muted', style: { marginRight: 'auto' } },
                isNew
                  ? '保存后进入待审收件箱；也可直接设为已验证。'
                  : (editor.status === 'candidate' ? '保存不会改变状态；通过沉淀后才会成为已验证。' : '此条已是已验证经验，保存会保留已验证状态。'),
              ),
              e('button', { type: 'button', className: 'ah-btn', disabled: editorBusy !== '' || assistBusy, onClick: () => saveEditor(false) }, editorBusy === 'save' ? '保存中…' : (isNew ? '保存为待审候选' : '保存修改')),
              status === 'candidate'
                ? e('button', { type: 'button', className: 'ah-btn', 'data-tone': 'primary', disabled: editorBusy !== '' || assistBusy, onClick: () => saveEditor(true) }, editorBusy === 'approve' ? '处理中…' : '保存并通过沉淀')
                : null,
            ),
          ),
        );
      }

      function renderSettings() {
        const seedOfficial = hub?.officialSeedRepo || '';
        const pluginOfficial = hub?.officialPluginRepo || '';
        const seedIsOfficial = Boolean(seedOfficial) && seedRepoInput.trim().toLowerCase() === seedOfficial.toLowerCase();
        const pluginIsOfficial = Boolean(pluginOfficial) && pluginRepoInput.trim().toLowerCase() === pluginOfficial.toLowerCase();
        const seedReleaseRows = sortReleaseRows(seedReleasesData?.releases);
        const pluginReleaseRows = sortReleaseRows(pluginReleasesData?.releases);
        return e(
          React.Fragment,
          null,
          e('section', { className: 'ah-panel' },
            e('div', { className: 'ah-panel-head' },
              e('h2', { className: 'ah-h2' }, '当前 Hub'),
              hub ? e('span', { className: 'ah-chip', 'data-tone': hubStatusTone }, hubStatusLabel) : null,
              e('span', { className: 'ah-spacer' }),
              hub ? e('span', { className: 'ah-muted' }, `插件 v${hub.pluginVersion} · 支持契约 ${hub.supportedContract.min}..${hub.supportedContract.max}`) : null,
            ),
            hub && !hub.compatible ? e('div', { className: 'ah-msg', 'data-tone': 'error' }, hub.message) : null,
            hub && hub.compatible && hub.message ? e('p', { className: 'ah-note' }, hub.message) : null,
            hub
              ? e('div', { className: 'ah-kv', style: { marginTop: 8 } },
                e('div', { className: 'ah-kv-row wide' }, e('span', { className: 'ah-label' }, 'Hub 路径'), e('span', { className: 'ah-code' }, hub.hubPath)),
                e('div', { className: 'ah-kv-row' }, e('span', { className: 'ah-label' }, 'Seed'), e('span', { className: 'ah-muted' }, `${hub.seedVersion || '未声明版本'} · 契约 ${hub.contractVersion ?? '—'} · pctx ${hub.pctxVersion || '—'}`)),
                hub.runtime ? e('div', { className: 'ah-kv-row wide' }, e('span', { className: 'ah-label' }, '运行环境'), e('span', { className: 'ah-muted' }, hub.runtime.ok
                  ? `${hub.runtime.label || '自动探测'} · Python ${hub.runtime.version || '?'} · PyYAML ${hub.runtime.yamlVersion || '?'} · ${hub.runtime.python || ''}`
                  : `未就绪：${hub.runtime.message || '未找到可用的 Python 3 + PyYAML'}`)) : null,
                e('div', { className: 'ah-kv-row' }, e('span', { className: 'ah-label' }, '绑定来源'), e('span', { className: 'ah-muted' }, `${bindingSourceLabel(hub.binding?.source || 'config')}${hub.binding?.boundAt ? ' · ' + hub.binding.boundAt : ''}`)),
                e('div', { className: 'ah-kv-row wide' }, e('span', { className: 'ah-label' }, '绑定文件'), e('span', { className: 'ah-code' }, hub.binding?.path || '~/.dsh/agenthub.json')),
                hub.binding?.release ? e('div', { className: 'ah-kv-row wide' }, e('span', { className: 'ah-label' }, '发布版本'), e('span', { className: 'ah-code' }, `${hub.binding.release.repo}@${hub.binding.release.tag} · ${hub.binding.release.asset}`)) : null,
              )
              : renderSpinner('正在读取 Hub 状态…'),
            hub?.envOverride ? e('div', { className: 'ah-msg', 'data-tone': 'error', style: { marginTop: 12 } }, '当前环境变量 AGENTHUB_HOME 优先于绑定文件；要让页面里的绑定生效，请移除该环境变量。') : null,
            hub?.binding?.stalePath ? e('p', { className: 'ah-note' }, `绑定文件里的旧路径当前不存在：${hub.binding.stalePath}。可能来自另一台设备；已临时使用配置里的 Hub 路径。请用下方“校验并绑定”重新保存本机路径。`) : null,
          ),
          e('section', { className: 'ah-panel' },
            e('div', { className: 'ah-panel-head' }, e('h2', { className: 'ah-h2' }, '切换到已有 Seed')),
            e('p', { className: 'ah-note', style: { marginBottom: 10 } }, '如果你已经下载或 clone 了 Seed，把它作为当前 Hub 使用。下方路径就是“校验并绑定”的输入对象。'),
            e('label', { className: 'ah-label' }, '已有 Seed 根目录'),
            e('div', { className: 'ah-form-row', style: { marginTop: 6 } },
              e('input', { className: 'ah-input', style: { flex: 1, minWidth: 280 }, value: hubPathInput, placeholder: '已有 Seed 根目录的完整路径（目录内应有 seed.json、hub.yaml）', onChange: (ev) => setHubPathInput(ev.target.value) }),
              e('button', { className: 'ah-btn', 'data-tone': 'primary', onClick: doBindHub, disabled: busy !== '' || !hubPathInput.trim() }, busy === 'hub-bind' ? '校验中…' : '校验并绑定'),
            ),
            e('p', { className: 'ah-note' }, '点击“校验并绑定”只做三件事：校验该目录是有效 Seed 且契约兼容 → 把 hubPath 写入绑定文件 → 切换当前 Hub。它不会下载、复制、移动或删除任何文件，也不会改动旧 Hub 的 projects/。'),
            e('p', { className: 'ah-note' }, `绑定文件：${hub?.binding?.path || '~/.dsh/agenthub.json'}。优先级：AGENTHUB_HOME > 绑定文件 > 默认 hubPath。`),
          ),
          e('section', { className: 'ah-panel' },
            e('div', { className: 'ah-panel-head' }, e('h2', { className: 'ah-h2' }, '安装新 Seed（GitHub Releases）')),
            e('p', { className: 'ah-note' }, '从 GitHub 仓库读取已发布版本；安装到新的版本目录后自动切换当前 Hub，不会覆盖旧 Hub。'),
            e('div', { className: 'ah-form-row' },
              e('input', { className: 'ah-input', style: { flex: 1, minWidth: 280 }, value: seedRepoInput, onChange: (ev) => setSeedRepoInput(ev.target.value), placeholder: 'GitHub 仓库 owner/repo（留空使用官方仓库）' }),
              e('button', { type: 'button', className: 'ah-btn', onClick: loadSeedReleases, disabled: busy !== '' }, busy === 'seed-release-list' ? '读取中…' : '读取可安装版本'),
            ),
            e('div', { className: 'ah-repo-default' },
              e('span', { className: 'ah-muted' }, seedOfficial ? `官方默认：${seedOfficial}` : '正在读取官方默认仓库…'),
              seedOfficial && !seedIsOfficial ? e('button', { type: 'button', className: 'ah-linkbtn', onClick: () => setSeedRepoInput(seedOfficial) }, '使用官方地址') : null,
            ),
            e('div', { className: 'ah-form-row', style: { marginTop: 10 } },
              e('input', { className: 'ah-input', style: { flex: 1, minWidth: 280 }, value: releaseTarget, onChange: (ev) => setReleaseTarget(ev.target.value), placeholder: '安装目录（留空：~/AgentHub-Seeds/v<版本>；必须为空或不存在）' }),
            ),
            e('p', { className: 'ah-note' }, '安装目录留空时使用 ~/AgentHub-Seeds/v<版本>；目录必须为空或尚不存在。'),
            e('label', { className: 'ah-check', style: { marginTop: 10, alignItems: 'flex-start' } },
              e('input', { type: 'checkbox', checked: copyProjectsToNew, onChange: (ev) => setCopyProjectsToNew(ev.target.checked) }),
              e('span', null,
                '迁移当前项目（自动复制 projects/，默认勾选）',
                e('span', { className: 'ah-muted', style: { display: 'block', fontWeight: 400, marginTop: 2, lineHeight: 1.6 } },
                  copyProjectsToNew
                    ? `将把当前 Hub（${hub?.hubPath || '当前未绑定'}）的 projects/ 复制到新版本；旧 Hub 原样保留，不移动、不删除。`
                    : '不复制：新版本只含 Seed 模板，旧项目的知识不会自动带过去。',
                ),
              ),
            ),
            seedReleasesData
              ? e('div', { className: 'ah-release-list' },
                e('div', { className: 'ah-muted' }, `来源 ${seedReleasesData.repo} · 当前插件 v${seedReleasesData.pluginVersion} · 支持契约 ${seedReleasesData.supportedContract?.min}..${seedReleasesData.supportedContract?.max} · ${seedReleaseRows.length} 个 Release${seedReleasesData.indexUpdatedAt ? ' · 索引更新于 ' + formatReleaseTime(seedReleasesData.indexUpdatedAt) : ''}${seedReleasesData.source === 'github-api' ? ' · GitHub API 回退' : (seedReleasesData.source === 'cache' ? ' · 本地缓存' : '')}`),
                seedReleasesData.warning ? e('div', { className: 'ah-note' }, seedReleasesData.warning) : null,
                ...seedReleaseRows.map((rel) => e('div', { className: 'ah-release-row', key: rel.tag },
                  e('div', { className: 'ah-release-info' },
                    e('div', { className: 'ah-release-title' }, `Seed ${rel.version}`, rel.prerelease ? e('span', { className: 'ah-chip', style: { marginLeft: 6 } }, '预发布') : null),
                    e('div', { className: 'ah-muted' }, `${rel.tag} · 契约 ${rel.contractVersion ?? '—'} · ${rel.compatible ? '兼容当前插件' : (rel.reason || '不兼容')}`),
                    e('div', { className: 'ah-muted' }, `${rel.publishedAt ? String(rel.publishedAt).slice(0, 10) : '日期未知'} · ${rel.assetName || ''}${rel.size ? ' · ' + Math.round(Number(rel.size) / 1024) + ' KB' : ''}`),
                  ),
                  e('div', { className: 'ah-release-actions' },
                    rel.compatible
                      ? e('button', { type: 'button', className: 'ah-btn ah-btn-sm', 'data-tone': 'primary', disabled: busy !== '', onClick: () => installSeedRelease(rel) }, releaseInstallingTag === rel.tag ? '安装中…' : '安装并切换')
                      : e('span', { className: 'ah-chip', 'data-tone': 'warn' }, '不兼容'),
                    rel.htmlUrl ? e('a', { className: 'ah-linkbtn', href: rel.htmlUrl, target: '_blank', rel: 'noreferrer' }, 'GitHub Release') : null,
                  ),
                )),
              )
              : null,
            seedReleasesData && seedReleaseRows.length === 0 ? e('p', { className: 'ah-note' }, '该仓库还没有已发布的 Release。') : null,
          ),
          e('section', { className: 'ah-panel' },
            e('div', { className: 'ah-panel-head' }, e('h2', { className: 'ah-h2' }, 'DSH 插件版本（GitHub Releases）')),
            e('p', { className: 'ah-note' }, '读取插件 Release 元数据，查看每个版本支持的 Seed 契约。插件不会自我替换：下载对应版本后，请用 DSH 插件管理安装/降级。'),
            e('div', { className: 'ah-form-row' },
              e('input', { className: 'ah-input', style: { flex: 1, minWidth: 280 }, value: pluginRepoInput, onChange: (ev) => setPluginRepoInput(ev.target.value), placeholder: 'GitHub 仓库 owner/repo（留空使用官方仓库）' }),
              e('button', { type: 'button', className: 'ah-btn', onClick: loadPluginReleases, disabled: busy !== '' }, busy === 'plugin-release-list' ? '读取中…' : '读取插件版本'),
            ),
            e('div', { className: 'ah-repo-default' },
              e('span', { className: 'ah-muted' }, pluginOfficial ? `官方默认：${pluginOfficial}` : '正在读取官方默认仓库…'),
              pluginOfficial && !pluginIsOfficial ? e('button', { type: 'button', className: 'ah-linkbtn', onClick: () => setPluginRepoInput(pluginOfficial) }, '使用官方地址') : null,
            ),
            pluginReleasesData
              ? e('div', { className: 'ah-release-list' },
                e('div', { className: 'ah-muted' }, `来源 ${pluginReleasesData.repo} · ${pluginReleaseRows.length} 个插件 Release${pluginReleasesData.indexUpdatedAt ? ' · 索引更新于 ' + formatReleaseTime(pluginReleasesData.indexUpdatedAt) : ''}${pluginReleasesData.source === 'github-api' ? ' · GitHub API 回退' : (pluginReleasesData.source === 'cache' ? ' · 本地缓存' : '')}`),
                pluginReleasesData.warning ? e('div', { className: 'ah-note' }, pluginReleasesData.warning) : null,
                ...pluginReleaseRows.map((rel) => e('div', { className: 'ah-release-row', key: rel.tag },
                  e('div', { className: 'ah-release-info' },
                    e('div', { className: 'ah-release-title' }, `dsh-agenthub ${rel.version}`, rel.prerelease ? e('span', { className: 'ah-chip', style: { marginLeft: 6 } }, '预发布') : null),
                    e('div', { className: 'ah-muted' }, `${rel.tag} · 支持契约 ${Array.isArray(rel.supportedContracts) ? rel.supportedContracts.join(', ') : '—'}${rel.compatibleWithBoundContract === null || rel.compatibleWithBoundContract === undefined ? '' : (rel.compatibleWithBoundContract ? ' · 适用于当前 Seed 契约' : ' · 不适用于当前 Seed 契约 ' + rel.currentContractVersion)}`),
                  ),
                  e('div', { className: 'ah-release-actions' },
                    rel.downloadUrl ? e('a', { className: 'ah-linkbtn', href: rel.downloadUrl, target: '_blank', rel: 'noreferrer' }, '下载插件 zip') : null,
                    rel.htmlUrl ? e('a', { className: 'ah-linkbtn', href: rel.htmlUrl, target: '_blank', rel: 'noreferrer' }, 'GitHub Release') : null,
                  ),
                )),
              )
              : null,
            pluginReleasesData && pluginReleaseRows.length === 0 ? e('p', { className: 'ah-note' }, '该仓库还没有已发布的插件 Release。') : null,
          ),
          e('section', { className: 'ah-panel' },
            e('div', { className: 'ah-panel-head' },
              e('h2', { className: 'ah-h2' }, '知识自动整理'),
              reconcileStatus ? e('span', { className: 'ah-muted' }, `已入库 verified ${reconcileStatus.totals?.verified ?? 0} 条 · 主题总纲 ${reconcileStatus.totals?.indexes ?? 0} 篇${(reconcileStatus.totals?.needsReview ?? 0) > 0 ? ` · 待复核 ${reconcileStatus.totals.needsReview}` : ''}`) : null,
              e('span', { className: 'ah-spacer' }),
              e('button', {
                type: 'button', className: 'ah-btn ah-btn-sm',
                disabled: busy !== '' || !hub?.compatible || !reconcileStatus,
                title: '立即对已入库的 verified 知识做一次整理（反思 / 库内校验 / 融合 / 生成主题总纲；只这一次，不改定时设置）',
                onClick: doReconcileAllNow,
              }, busy === 'reconcile:all' ? '整理中…' : '立即触发一次整理'),
              e('select', {
                className: 'ah-select', style: { maxWidth: 240 }, value: String(reconcileStatus?.intervalHours ?? 0),
                disabled: busy !== '' || !hub?.compatible,
                'aria-label': '知识整理定时频率',
                onChange: doSetReconcileSchedule,
              },
                e('option', { value: '0' }, '定时整理：关闭'),
                e('option', { value: '6' }, '每 6 小时'),
                e('option', { value: '12' }, '每 12 小时'),
                e('option', { value: '24' }, '每天'),
                e('option', { value: '168' }, '每周'),
              ),
            ),
            e('p', { className: 'ah-note' }, '这里整理的是已入库的 verified 知识（不是待审候选）：先反思找重复/过细/矛盾/过时/缺边界，再做知识库内校验、融合（合并/改写/冲突标待复核）并沉淀主题总纲（kind=index）。“全部入库”后的候选对账仍会在会话确认后自动进行，不占用这里的定时/立即触发。verified 被 AI 修改会保留 history、revision+1 并标“待复核”。'),
            !reconcileStatus
              ? renderSpinner('正在读取已入库知识…')
              : e('div', null,
                ...allProjects.map((p) => {
                  const info = (reconcileStatus.projects && reconcileStatus.projects[p.id]) || { verified: 0, indexes: 0, needsReview: 0, lastRunAt: null, lastReflection: '', lastStats: null, running: false };
                  const running = info.running || (Array.isArray(reconcileStatus.running) && reconcileStatus.running.includes(p.id));
                  const lastText = info.lastRunAt ? `上次整理 ${new Date(info.lastRunAt).toLocaleString()}` : '尚未整理';
                  return e('div', { key: p.id, style: { marginTop: 8 } },
                    e('div', { className: 'ah-form-row', style: { flexWrap: 'wrap', alignItems: 'center' } },
                      e('span', { className: 'ah-code', style: { minWidth: 110 } }, p.id),
                      e('span', { className: 'ah-muted' }, `已验证 ${info.verified ?? 0} 条 · 主题总纲 ${info.indexes ?? 0} 篇 · 待复核 ${info.needsReview ?? 0} · ${lastText}`),
                      e('span', { className: 'ah-spacer' }),
                      running
                        ? e('span', { className: 'ah-chip', 'data-tone': 'warn' }, '整理中…')
                        : e('button', { type: 'button', className: 'ah-btn ah-btn-sm', disabled: busy !== '' || (info.verified ?? 0) === 0, onClick: () => doReconcileNow(p.id) }, busy === `reconcile:${p.id}` ? '整理中…' : '立即整理'),
                    ),
                    info.lastReflection ? e('div', { className: 'ah-note', style: { marginTop: 4 } }, `上次反思：${String(info.lastReflection).slice(0, 300)}`) : null,
                  );
                }),
                e('p', { className: 'ah-note' }, '「立即触发一次整理」和「立即整理」都会调用模型路由（优先使用上次用过的模型）；若提示没有路由，请先在任意对话中发送一条消息。每次处理一批已入库 verified 知识（优先最久未整理；大库可分多次整理）。没有已入库 verified 知识时按钮置灰，不调用模型。'),
              ),
          ),
          e('section', { className: 'ah-panel' },
            e('div', { className: 'ah-panel-head' },
              e('h2', { className: 'ah-h2' }, '跨项目知识共享'),
              sharingData ? e('span', { className: 'ah-muted' }, `${(sharingData.shares || []).length} 条共享关系`) : null,
              e('span', { className: 'ah-spacer' }),
              e('button', { type: 'button', className: 'ah-btn ah-btn-sm', disabled: busy !== '', onClick: () => setTick((t) => t + 1) }, '刷新'),
            ),
            e('p', { className: 'ah-note' }, '由 Hub 统一管理：关系对称、只按直接邻居生效、不可传递（A 与 B、B 与 C 共享，不代表 A 与 C 共享）。知识仍归原项目所有、不做复制；已连接项目默认互读 shared 条目，private 永不出项目。跨项目修改只能投递修订提案，由属主项目应用。召回时本项目条目永远优先于共享条目。'),
            !sharingData
              ? renderSpinner('正在读取共享关系…')
              : e('div', null,
                allProjects.length < 2
                  ? e('p', { className: 'ah-note' }, 'Hub 中至少有 2 个项目才能建立共享关系。')
                  : e('div', null,
                    e('p', { className: 'ah-note' }, '勾选即建立或解除共享（对称生效）：'),
                    ...allProjects.map((p) => e('div', { className: 'ah-form-row', key: p.id, style: { marginTop: 8, flexWrap: 'wrap', alignItems: 'center' } },
                      e('span', { className: 'ah-code', style: { minWidth: 110 } }, p.id),
                      ...allProjects.filter((o) => o.id !== p.id).map((o) => {
                        const linked = Array.isArray(sharingData.byProject?.[p.id]) && sharingData.byProject[p.id].includes(o.id);
                        return e('label', { className: 'ah-check', key: o.id, style: { marginRight: 10 } },
                          e('input', { type: 'checkbox', checked: linked, disabled: busy !== '', onChange: (ev) => toggleSharing(p.id, o.id, ev.target.checked) }),
                          e('span', null, o.id),
                        );
                      }),
                    )),
                  ),
                Array.isArray(sharingData.issues) && sharingData.issues.length > 0
                  ? e('div', { className: 'ah-msg', 'data-tone': 'error' }, sharingData.issues.map((i) => i.message).join('；'))
                  : null,
              ),
          ),
        );
      }

      function tabButton(id, label, badge) {
        return e(
          'button',
          { type: 'button', className: 'ah-tab', 'data-active': tab === id ? 'true' : 'false', onClick: () => setTab(id) },
          label,
          badge ? e('span', { className: 'ah-tab-count' }, badge) : null,
        );
      }

      return e(
        'div',
        { className: 'ah-page' },
        e('style', null, CSS),
        e(
          'div',
          { className: 'ah-shell' },
          e(
            'aside',
            { className: 'ah-side' },
            e(
              'div',
              { className: 'ah-brand' },
              e('div', { className: 'ah-logo' }, e(HubIcon, { size: 24 })),
              e('div', { style: { minWidth: 0 } },
                e('div', { className: 'ah-brand-name' }, 'AgentHub'),
                e('div', { className: 'ah-brand-sub' }, '项目上下文与知识库'),
              ),
            ),
            e(
              'div',
              { className: 'ah-side-block' },
              e('span', { className: 'ah-side-label' }, '当前工作区'),
              e(
                workspacePaths.length > 0 ? 'select' : 'input',
                {
                  className: 'ah-select',
                  value: cwd,
                  onChange: (ev) => { setCwd(ev.target.value); setError(''); setNotice(''); },
                  ...(workspacePaths.length > 0 ? {} : { placeholder: '工作区目录路径' }),
                },
                ...(workspacePaths.length > 0
                  ? workspacePaths.map((w) => e('option', { value: w.path, key: w.path }, w.label && w.label !== w.path ? `${w.label} — ${w.path}` : w.path))
                  : []),
              ),
              e('div', { className: 'ah-side-status' },
                e('span', { className: 'ah-dot', 'data-tone': current ? 'ok' : '' }),
                e('span', null, current ? `已接入 · ${current.project}${current.source === 'manual' ? ' · 手动绑定' : ''}` : (cwd ? '当前目录未接入' : '未选择工作区')),
              ),
            ),
            allProjects.length > 0
              ? e('div', { className: 'ah-side-block' },
                e('span', { className: 'ah-side-label' }, '项目绑定'),
                e('select', {
                  className: 'ah-select',
                  value: current?.source === 'manual' ? current.project : '',
                  disabled: busy !== '' || !cwd,
                  title: '手动指定当前工作区对应的 AgentHub 项目；手动绑定优先于按目录自动匹配，不会改动 Seed 的项目文件。',
                  onChange: (ev) => bindWorkspace(ev.target.value),
                },
                  e('option', { value: '' }, state?.autoResolved?.project ? `自动匹配（当前：${state.autoResolved.project}）` : '自动匹配（按目录）'),
                  ...allProjects.map((p) => e('option', { value: p.id, key: p.id }, `${p.name || p.id} · ${p.id}`)),
                ),
                e('div', { className: 'ah-side-help' }, current?.source === 'manual'
                  ? '手动绑定优先；选择“自动匹配”可解除绑定。'
                  : '默认按目录自动匹配；也可以手动指定项目。'),
              )
              : null,
            e(
              'div',
              { className: 'ah-side-block grow' },
              e('div', { className: 'ah-side-head' }, e('span', null, '项目'), e('span', { className: 'ah-count' }, projects.length)),
              loading && projects.length === 0
                ? renderSpinner('读取项目…')
                : projects.length === 0
                  ? e('div', { className: 'ah-side-status' }, '还没有登记项目')
                  : e('div', { className: 'ah-project-list' },
                    ...projects.map((p) => e(
                      'button',
                      {
                        type: 'button',
                        key: p.id,
                        className: 'ah-project',
                        'data-active': p.id === selected ? 'true' : 'false',
                        onClick: () => chooseProject(p.id),
                        title: p.name || p.id,
                      },
                      e('div', { className: 'ah-project-top' },
                        e('span', { className: 'ah-project-name' }, p.name || p.id),
                        current && current.project === p.id ? e('span', { className: 'ah-dot', 'data-tone': 'ok' }) : null,
                      ),
                      e('div', { className: 'ah-project-sub' }, `${p.id} · ✓ ${p.knowledge?.verified ?? 0}${(p.knowledge?.candidate ?? 0) > 0 ? ` · 待审 ${p.knowledge.candidate}` : ''}`),
                    )),
                  ),
            ),
            e(
              'div',
              { className: 'ah-side-foot' },
              e('div', { className: 'ah-mini-hub' },
                e('span', { className: 'ah-dot', 'data-tone': hub?.compatible ? 'ok' : '' }),
                e('span', null, 'Hub ', e('b', null, hub?.seedVersion ? `Seed ${hub.seedVersion}` : '未初始化'), ` · 契约 ${hub?.contractVersion ?? '?'}`),
              ),
              current
                ? null
                : e('button', { className: 'ah-btn', 'data-tone': 'primary', onClick: () => { setTab('overview'); setShowBootstrap(true); }, disabled: !cwd || busy !== '' }, busy === 'bootstrap' ? '接入中…' : '接入当前工作区'),
              e('button', { className: 'ah-btn ah-btn-sm', 'data-tone': 'ghost', onClick: () => setTab('settings') }, 'Hub 设置 →'),
            ),
          ),
          e(
            'main',
            { className: 'ah-main' },
            e(
              'header',
              { className: 'ah-top' },
              e(
                'nav',
                { className: 'ah-tabs', 'aria-label': 'AgentHub sections' },
                tabButton('overview', '概览'),
                tabButton('knowledge', '知识', candidateCount > 0 ? candidateCount : null),
                tabButton('settings', '设置'),
              ),
              e(
                'div',
                { className: 'ah-top-right' },
                e('span', { className: 'ah-muted' }, selectedProject ? selectedProject.id : (hub?.compatible ? '未选择项目' : 'Hub 不可用')),
                e('button', { className: 'ah-btn ah-btn-sm', 'data-tone': 'ghost', onClick: refresh, disabled: busy !== '' }, '刷新'),
              ),
            ),
            (error || notice)
              ? e('div', { className: 'ah-toast-layer' },
                error ? e('div', { className: 'ah-toast', 'data-tone': 'error', role: 'alert' }, error) : null,
                notice ? e('div', { className: 'ah-toast', 'data-tone': 'ok', role: 'status' }, notice) : null,
              )
              : null,
            e(
              'div',
              { className: 'ah-content' },
              tab === 'overview' ? renderOverview() : (tab === 'knowledge' ? renderKnowledge() : renderSettings()),
            ),
          ),
        ),
        renderEditor(),
      );
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, AgentHubPage));
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register(
          { name: 'conversation.chat.turnTail', id: 'agenthub-session-summary', order: 45, inject: (sessionId) => ({ sessionId }) },
          SessionSummaryTail,
        ));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 48, label: () => 'AgentHub' },
          (props) => e(HubIcon, { size: props?.size ?? 20 }),
        ));
      },
    };
  },
});
