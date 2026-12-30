// Isolated UI demo. No credentials, usage files, remote agents, or upstream APIs are read.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';

const publicDir = resolve(fileURLToPath(new URL('../src/dist/public/', import.meta.url)));
// The page offers a reload when the server's version is not its own. Without a build there is no version, and requests
// answer with a hint to build first.
const { version } = JSON.parse(await readFile(new URL('../src/dist/version.json', import.meta.url), 'utf8').catch(() => '{}'));
// The copy that ships with the release. The demo never asks models.dev for a newer one.
const { logos } = JSON.parse(await readFile(new URL('../src/maker-logos.json', import.meta.url), 'utf8'));
const makerLogos = Object.fromEntries(Object.keys(logos).map((maker) => [maker, 'demo']));
const { families: modelFamilies } = JSON.parse(await readFile(new URL('../src/model-families.json', import.meta.url), 'utf8'));
const port = Number(process.env.DEMO_PORT || 4174);
const host = process.env.DEMO_HOST || '127.0.0.1';
const dayMs = 86_400_000;
const now = () => new Date().toISOString();
let usageGeneratedAt = now();
let refreshReadyAt = 0;
const date = (offset = 0) => new Date(Date.now() + offset * dayMs).toISOString().slice(0, 10);
const at = (hours) => new Date(Date.now() + hours * 3_600_000).toISOString();
const providers = Object.fromEntries([
  ['claude', 'Claude', 'Claude', 'orange', 'Max subscription'],
  ['codex', 'ChatGPT / Codex', 'Codex', 'mint', 'Plus subscription'],
  ['openrouter', 'OpenRouter', 'OpenRouter', 'teal', 'Key credit usage in USD'],
  ['opencode-go', 'OpenCode Go', 'OpenCode Go', 'violet', 'Coding subscription'],
  ['ollama', 'Ollama Cloud', 'Ollama', 'blue', 'Cloud credits'],
  ['grok', 'Grok (X Subscription)', 'Grok', 'grok', 'Weekly usage pool shared by Grok and Cursor'],
  ['antigravity', 'Antigravity', 'Antigravity', 'antigravity', 'Weekly and 5-hour limits per model group'],
].map(([id, name, shortName, accent, description]) => [id, { id, name, shortName, accent, description, enabled: true, configured: true, status: 'connected' }]));
let providerOrder = Object.keys(providers);
const toolColors = {};
// gemini and cursor are stored as their own sources; the dashboard shows them as Antigravity and Grok Build.
const usageSources = { codex: { enabled: true }, opencode: { enabled: true }, hermes: { enabled: true }, antigravity: { enabled: true }, gemini: { enabled: true }, grok: { enabled: true }, cursor: { enabled: true } };
const window = (name, usedPercent, hours, elapsed) => ({ name, usedPercent, resetAt: at(hours), windowStart: at(-elapsed), windowEnd: at(hours), windowSeconds: (hours + elapsed) * 3600 });
// Two Codex accounts. The provider's own fields repeat the first one, as the server sends them.
const codexAccounts = [
  { id: 'default', label: 'Personal', configured: true, status: 'ok', error: null, fetchedAt: now(), windows: [window('5-hour', 67, 1, 4), window('weekly', 31, 102, 66)], planType: 'Plus', resetCredits: [{ id: 'demo-reset', title: 'Full reset', expiresAt: at(30) }, { id: 'demo-reset-later', title: 'Full reset', expiresAt: at(400) }] },
  { id: 'account-1', label: 'Work', inUseByOpenCode: true, configured: true, status: 'ok', error: null, fetchedAt: now(), windows: [window('5-hour', 12, 3, 2), window('weekly', 88, 41, 127)], planType: 'Pro', resetCredits: [], apiSpend: { budgetUsd: 50, monthUsd: 12.3, pastYearUsd: 148.2, fetchedAt: now(), error: null } },
];
const quotas = {
  claude: { windows: [window('5-hour', 24, 3, 2), window('weekly', 42, 70, 98), window('Fable (Weekly)', 18, 70, 98)], planType: 'Max', apiCredit: { creditUsd: 100, spentUsd: 23.4, periodStart: at(-500), resetsAt: at(220), dataAt: at(-3), fetchedAt: now(), nextReadAt: at(1), error: null } },
  codex: { windows: codexAccounts[0].windows, planType: codexAccounts[0].planType, resetCredits: codexAccounts[0].resetCredits, codexAccounts },
  openrouter: { openrouterKeys: [{ id: 'default', label: 'Default', configured: true, status: 'ok', error: null, fetchedAt: now(), accountBalanceUsd: 15.16, windows: [{ name: 'total', usedPercent: null, usedValue: 9.84, limitValue: null, unit: 'USD', valueLabel: '$9.84 spent' }, { name: 'monthly (UTC)', usedPercent: null, usedValue: 2.1, limitValue: null, unit: 'USD', valueLabel: '$2.10 spent' }], byokWindows: [{ name: 'total', valueLabel: '$7.41 spent' }] }] },
  'opencode-go': { windows: [window('weekly', 83, 30, 138), window('monthly', 56, 240, 480)] },
  ollama: { windows: [{ ...window('monthly', 36, 240, 480), valueLabel: '$7.20 used', limitValue: 20, unit: 'USD' }], creditBalance: { includedUsd: 12.8, purchasedUsd: 5 } },
  grok: { windows: [{ ...window('Weekly', 38, 102, 66), valueLabel: 'Cursor 26% · Grok Build 12%' }] },
  antigravity: { windows: [{ ...window('Gemini Models · Five Hour Limit', 41, 2, 3), group: 'Gemini Models' }, { ...window('Gemini Models · Weekly Limit', 23, 126, 42), group: 'Gemini Models' }, { name: 'Claude and GPT models · Five Hour Limit', group: 'Claude and GPT models', usedPercent: 0, windowSeconds: 18000 }, { name: 'Claude and GPT models · Weekly Limit', group: 'Claude and GPT models', usedPercent: 0, windowSeconds: 604800 }] },
};
// A quota as just read, including each Codex account's own reading time.
const fresh = (quota) => ({ ...quota, fetchedAt: now(), ...(quota.codexAccounts ? { codexAccounts: quota.codexAccounts.map((account) => ({ ...account, fetchedAt: now(), ...(account.apiSpend ? { apiSpend: { ...account.apiSpend, fetchedAt: now() } } : {}) })) } : {}) });
// [source, model, spend scale, used every N days]
const models = [['codex', 'gpt-5.4'], ['opencode', 'claude-sonnet-4-6'], ['opencode', 'openai/gpt-5.4-mini', .5], ['opencode', 'gpt-5.4', .7], ['opencode', 'kimi-k3.2-flash', .3], ['opencode', 'big-pickle', .1, 3], ['antigravity', 'gemma-4-31b', .5, 2], ['hermes', 'gemini-3.1-pro'], ['antigravity', 'gemini-4-neon', 1.4], ['antigravity', 'gemini-4-hydrogen-high', .6, 2], ['gemini', 'gemini-3.1-pro-preview', .15, 4], ['grok', 'grok-4.7-build-fast', 1.2, 3], ['grok', 'grok-4.7-build', .4, 3], ['cursor', 'gemini-4-neon-medium', .5, 2], ['cursor', 'grok-4.7-low', .3, 3]];

function usage(url) {
  if (refreshReadyAt && Date.now() >= refreshReadyAt) {
    usageGeneratedAt = now();
    refreshReadyAt = 0;
  }
  const preset = url.searchParams.get('range');
  const today = new Date(`${date()}T00:00:00Z`);
  let days = Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 1));
  if (preset === 'calendar-week') days = (today.getUTCDay() + 6) % 7 + 1;
  if (preset === 'calendar-month') days = today.getUTCDate();
  if (preset === 'calendar-year') days = Math.round((today - new Date(`${today.getUTCFullYear()}-01-01T00:00:00Z`)) / dayMs) + 1;
  const records = [];
  for (let offset = 1 - days; offset <= 0; offset++) {
    for (const [hostIndex, hostId] of ['workstation', 'macbook-pro'].entries()) {
      for (const [index, [provider, model, scale = 1, every = 1]] of models.entries()) {
        if (!usageSources[provider].enabled) continue;
        const seed = Math.floor(today.getTime() / dayMs) + offset;
        if ((seed + index) % every) continue;
        const costUsd = Number(((2.4 + Math.sin(seed * .83 + index) * 1.7 + ((seed + index) % 5) * .45) * scale * (hostIndex ? .46 : 1)).toFixed(2));
        records.push({ hostId, date: date(offset), provider, model, inputTokens: Math.round(costUsd * 22000), cachedInputTokens: Math.round(costUsd * 8000), cacheCreationTokens: 0, outputTokens: Math.round(costUsd * 3000), reasoningTokens: 0, costUsd });
      }
    }
  }
  const totalTokens = (record) => record.inputTokens + record.cachedInputTokens + record.outputTokens;
  return {
    from: date(1 - days), to: date(), providers: Object.keys(usageSources).filter((id) => usageSources[id].enabled), records, modelFamilies, makerLogos,
    totalCostUsd: records.reduce((sum, record) => sum + record.costUsd, 0),
    totalTokens: records.reduce((sum, record) => sum + totalTokens(record), 0),
    hosts: [
      { hostId: 'workstation', status: 'ok', category: 'hot', local: true, active: true, usable: true, included: true, complete: true, generatedAt: usageGeneratedAt },
      { hostId: 'macbook-pro', status: 'offline', severity: 'warning', error: 'Publisher offline. Stored usage is complete for this period.', active: false, usable: true, included: true, complete: true, generatedAt: at(-2) },
    ],
  };
}

async function body(request) {
  let value = '';
  for await (const chunk of request) {
    value += chunk;
    if (value.length > 16_384) throw new Error('Request too large');
  }
  return value ? JSON.parse(value) : {};
}

const server = createServer(async (request, response) => {
  const json = (value, status = 200) => {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(value));
  };
  try {
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    const path = url.pathname;
    if (path.startsWith('/api/')) {
      if (request.method === 'PUT') {
        const data = await body(request);
        if (path === '/api/v1/appearance/colors') {
          const entries = Object.entries(data.colors && typeof data.colors === 'object' && !Array.isArray(data.colors) ? data.colors : { '': 0 });
          if (entries.some(([key, value]) => !/^(?:family:[a-z]{1,32}|[a-z0-9_~][a-z0-9._~-]{0,127})$/i.test(key) || (value !== null && !/^#[0-9a-f]{6}$/i.test(String(value))))) return json({ error: 'Invalid colors' }, 400);
          for (const [key, value] of entries) { if (value === null) delete toolColors[key]; else toolColors[key] = value.toLowerCase(); }
          return json({ colors: toolColors });
        }
        if (path === '/api/v1/providers/order') {
          if (!Array.isArray(data.order) || data.order.length !== providerOrder.length || new Set(data.order).size !== providerOrder.length || data.order.some((id) => !providers[id])) return json({ error: 'Invalid provider order' }, 400);
          providerOrder = data.order;
        } else {
          const match = path.match(/^\/api\/v1\/(providers|usage-sources)\/([^/]+)\/enabled$/);
          const source = match && (match[1] === 'providers' ? providers : usageSources)[decodeURIComponent(match[2])];
          if (!source || typeof data.enabled !== 'boolean') return json({ error: 'Unknown demo setting' }, 400);
          source.enabled = data.enabled;
        }
        return json({ ok: true });
      }
      if (path === '/api/v1/appearance/colors') return json({ colors: toolColors });
      if (path === '/api/v1/providers') return json({ version, providerOrder, providers, usageSources });
      if (path === '/api/v1/icons/refresh') return json({ icons: {} });
      const quotaRefresh = path.match(/^\/api\/v1\/quotas\/([^/]+)\/refresh$/);
      if (quotaRefresh && request.method === 'POST') {
        const id = decodeURIComponent(quotaRefresh[1]);
        if (!providers[id]) return json({ error: 'Unknown provider' }, 404);
        if (!providers[id].enabled || !quotas[id]) return json({ error: 'Provider is disabled' }, 409);
        await new Promise((resolve) => setTimeout(resolve, 600));
        return json({ version, apiVersion: 1, serverNow: now(), provider: providers[id], quota: fresh(quotas[id]) });
      }
      if (path === '/api/v1/usage/cold/revert') return json({ error: 'Demo only. No usage is reverted.' }, 409);
      if (path === '/api/v1/usage/cold') return json({ error: 'Demo only. No historical collection is started.' }, 409);
      if (path === '/api/v1/usage/import') return json({ error: 'Demo only. No usage is imported.' }, 409);
      if (path === '/api/v1/usage/refresh') {
        refreshReadyAt = Date.now() + 4_000;
        return json({ accepted: true });
      }
      if (path === '/api/v1/time') return json({ version, apiVersion: 1, serverNow: now() });
      if (path === '/api/v1/usage') return json({ version, apiVersion: 1, serverNow: now(), timezone: 'UTC', usage: usage(url) });
      if (path === '/api/v1/dashboard') return json({ version, providerOrder, providers, quotas: Object.fromEntries(Object.entries(quotas).map(([id, quota]) => [id, fresh(quota)])), serverNow: now(), cache: { fetchedAt: now() }, usage: usage(url) });
      return json({ error: 'Unknown demo endpoint' }, 404);
    }
    // This worker never caches or intercepts requests. The demo has its own origin.
    if (path === '/sw.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
      return response.end('// Demo: no offline caching.');
    }
    const logo = path.match(/^\/icons\/maker-(.+)\.svg$/)?.[1];
    if (logo && Object.hasOwn(logos, logo)) {
      response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
      return response.end(logos[logo]);
    }
    const file = resolve(publicDir, path === '/' ? 'index.html' : `.${decodeURIComponent(path)}`);
    if (!file.startsWith(publicDir + sep)) return json({ error: 'Not found' }, 404);
    let content = await readFile(file);
    if (file.endsWith('index.html')) content = Buffer.from(content.toString().replace('<body>', '<body><div class="demo-banner"><strong>Sample data.</strong> No accounts connected. Settings changes last until this demo restarts.</div>'));
    if (file.endsWith('app.js')) content = Buffer.from(content.toString().replace('days: 1, range: "today"', 'days: 30, range: "relative-30"'));
    const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : file.endsWith('.svg') ? 'image/svg+xml' : 'application/json';
    response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    response.end(content);
  } catch (error) {
    json({ error: error.code === 'ENOENT' ? 'Build the application first with npm run build in src/.' : 'Demo request failed' }, error.code === 'ENOENT' ? 404 : 400);
  }
});
server.listen(port, host, () => console.log(`UI demo: http://${host}:${server.address().port} (sample data only)`));
