// Desktop Control — sidebar page for the desktop-control Hermes plugin.
// Reads and writes the plugin's Settings (the same fields the Settings →
// Plugins hub and `hermes plugins config desktop-control` show) through the
// Python half at /api/plugins/desktop-control/ (dashboard/plugin_api.py).
// Plain disk-plugin ESM; React and the UI kit are supplied by Desktop.
import { host, Button, ROUTES_AREA, SIDEBAR_NAV_AREA, PALETTE_AREA } from '@hermes/plugin-sdk';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { jsx, jsxs } from 'react/jsx-runtime';

const ID = 'desktop-control';
const PATH = '/desktop-control';

// The plugin-level keys (read by the Hermes half, mcp_client.py). Everything
// else is a server knob forwarded to src/server.js as NEWEST_DC_*.
const PLUGIN_KEYS = new Set([
  'desktop_control_repo',
  'node_path',
  'server_path',
  'enabled_tool_groups',
  'allow_input_tools',
  'allow_dangerous_tools',
  'request_timeout_s',
]);

const GROUP_ORDER = ['Hermes plugin', 'Server (NEWEST_DC_* env)'];

function groupOf(field) {
  return PLUGIN_KEYS.has(field.key) ? GROUP_ORDER[0] : GROUP_ORDER[1];
}

function errText(err) {
  if (!err) return 'unknown error';
  const detail = err.detail && typeof err.detail === 'object' ? err.detail : null;
  return String(
    (detail && (detail.error || detail.message)) ||
      err.error ||
      err.message ||
      (typeof err === 'string' ? err : 'request failed'),
  );
}

function fieldValue(field) {
  if (field.type === 'boolean') return field.value === true;
  if (field.type === 'number') return field.value === '' || field.value == null ? '' : String(field.value);
  return field.value == null ? '' : String(field.value);
}

function sameValue(field, a, b) {
  if (field.type === 'boolean') return Boolean(a) === Boolean(b);
  return String(a) === String(b);
}

function coerce(field, raw) {
  if (field.type === 'boolean') return raw === true;
  if (field.type === 'number') return raw === '' ? 0 : Number(raw);
  return String(raw);
}

function Row({ field, value, onChange, disabled }) {
  const id = 'ndc-' + field.key;
  const base =
    'w-full rounded-md border border-(--ui-stroke-tertiary) bg-transparent px-2 py-1 text-[12.5px] text-(--ui-text-primary) outline-none focus:border-(--ui-accent)';
  let control;
  if (field.type === 'boolean') {
    control = jsx('input', {
      id,
      type: 'checkbox',
      checked: value === true,
      disabled,
      className: 'h-4 w-4 accent-(--ui-accent)',
      onChange: (e) => onChange(e.target.checked),
    });
  } else if (field.type === 'enum') {
    control = jsx('select', {
      id,
      className: base,
      value: String(value),
      disabled,
      onChange: (e) => onChange(e.target.value),
      children: (field.choices || []).map((c) => jsx('option', { value: c, children: c })),
    });
  } else {
    control = jsx('input', {
      id,
      type: field.type === 'number' ? 'number' : 'text',
      className: base,
      value: String(value ?? ''),
      placeholder: field.default == null ? '' : String(field.default),
      disabled,
      spellCheck: false,
      onChange: (e) => onChange(e.target.value),
    });
  }
  return jsxs('div', {
    className: 'grid grid-cols-[minmax(190px,240px)_minmax(0,1fr)] items-start gap-3 py-2',
    children: [
      jsx('label', { htmlFor: id, className: 'text-[12.5px] font-medium text-(--ui-text-primary)', children: field.label }),
      jsxs('div', { className: 'space-y-1', children: [
        control,
        field.description ? jsx('p', { className: 'text-[11px] leading-snug text-(--ui-text-tertiary)', children: field.description }) : null,
      ] }),
    ],
  });
}

function SettingsPage() {
  const [fields, setFields] = useState(null);
  const [draft, setDraft] = useState({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await window.__ndcRest('/settings');
      if (res && res.success !== false && Array.isArray(res.fields)) {
        setFields(res.fields);
        setDraft({});
      } else {
        setError(errText(res));
      }
    } catch (err) {
      setError(errText(err));
    }
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  const changed = useMemo(() => {
    if (!fields) return {};
    const out = {};
    for (const field of fields) {
      if (!(field.key in draft)) continue;
      const original = fieldValue(field);
      if (!sameValue(field, draft[field.key], original)) out[field.key] = coerce(field, draft[field.key]);
    }
    return out;
  }, [fields, draft]);

  const changedCount = Object.keys(changed).length;

  const save = useCallback(async () => {
    if (!changedCount) return;
    setSaving(true);
    setNotice(null);
    try {
      const res = await window.__ndcRest('/settings', { method: 'POST', body: { values: changed } });
      if (res && res.success) {
        setNotice({ kind: 'ok', text: 'Saved ' + (res.written || []).join(', ') });
        await load();
      } else {
        setNotice({ kind: 'bad', text: errText(res) });
      }
    } catch (err) {
      setNotice({ kind: 'bad', text: errText(err) });
    }
    setSaving(false);
  }, [changed, changedCount, load]);

  const groups = useMemo(() => {
    const map = new Map(GROUP_ORDER.map((g) => [g, []]));
    for (const field of fields || []) map.get(groupOf(field)).push(field);
    return GROUP_ORDER.map((g) => ({ name: g, fields: map.get(g) })).filter((g) => g.fields.length);
  }, [fields]);

  const tone = notice && notice.kind === 'ok' ? 'text-emerald-400' : 'text-red-400';

  return jsxs('div', {
    className: 'flex h-full flex-col overflow-y-auto px-5 py-4 text-(--ui-text-primary)',
    children: [
      jsxs('div', { className: 'flex shrink-0 items-start justify-between gap-4', children: [
        jsxs('div', { children: [
          jsx('h1', { className: 'text-[19px] font-semibold tracking-tight', children: 'Desktop Control' }),
          jsx('p', { className: 'mt-0.5 text-[12px] text-(--ui-text-secondary)', children: 'Settings for the desktop-control MCP plugin — screens, OCR, mouse and keyboard, decision model.' }),
        ] }),
        jsxs('div', { className: 'flex items-center gap-2', children: [
          jsx(Button, { size: 'sm', variant: 'ghost', disabled: loading || saving, onClick: () => void load(), children: 'Reload' }),
          jsx(Button, { size: 'sm', variant: 'primary', disabled: !changedCount || saving, onClick: () => void save(), children: saving ? 'Saving…' : changedCount ? 'Save ' + changedCount : 'Saved' }),
        ] }),
      ] }),
      error ? jsx('div', { className: 'mt-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-[12px] text-red-300', children: 'Could not load the settings: ' + error }) : null,
      notice ? jsx('div', { className: 'mt-3 rounded-lg border border-(--ui-stroke-tertiary) px-3 py-2 text-[12px] ' + tone, children: notice.text }) : null,
      loading && !fields ? jsx('p', { className: 'mt-4 text-[12.5px] text-(--ui-text-secondary)', children: 'Loading settings…' }) : null,
      ...groups.map((group) => jsxs('section', {
        key: group.name,
        className: 'mt-4 rounded-xl border border-(--ui-stroke-tertiary) bg-(--ui-bg-card) px-3 py-2',
        children: [
          jsx('h2', { className: 'px-1 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-wider text-(--ui-text-tertiary)', children: group.name }),
          jsx('div', { className: 'divide-y divide-(--ui-stroke-tertiary)', children: group.fields.map((field) => jsx(Row, {
            field,
            value: field.key in draft ? draft[field.key] : fieldValue(field),
            disabled: saving,
            onChange: (v) => setDraft((prev) => ({ ...prev, [field.key]: v })),
          }, field.key)) }),
        ],
      })),
      jsx('p', { className: 'mt-4 pb-2 text-[11px] text-(--ui-text-tertiary)', children: 'Stored in config.yaml (secrets in .env) — the same place Hermes → Settings → Plugins and “hermes plugins config desktop-control” write.' }),
    ],
  });
}

export default {
  id: ID,
  name: 'Desktop Control',
  register(ctx) {
    // ctx.rest is scoped to /api/plugins/<id>/ ; keep it on a module global so
    // the page component (rendered by the host, not by us) can reach it.
    window.__ndcRest = (path, opts) => ctx.rest(path, opts || { timeoutMs: 15000 });
    ctx.register([
      { id: 'page', area: ROUTES_AREA, data: { path: PATH }, render: () => jsx(SettingsPage, {}) },
      { id: 'nav', area: SIDEBAR_NAV_AREA, data: { path: PATH, label: 'Desktop Control', codicon: 'device-desktop' } },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'desktop-control.open',
          label: 'Open Desktop Control settings',
          keywords: ['desktop', 'control', 'computer use', 'ocr', 'settings'],
          run: () => host.navigate(PATH),
        },
      },
    ]);
  },
};
