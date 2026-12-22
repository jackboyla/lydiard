import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';

const BASE_URL = (process.env.LYDIARD_BASE_URL ?? 'http://127.0.0.1:8797').replace(/\/$/, '');

function readVar(name: string): string {
  const fromEnv = process.env[`LYDIARD_${name}`] ?? process.env[name];
  if (fromEnv) return fromEnv;
  if (!fs.existsSync('.dev.vars')) return '';
  const line = fs.readFileSync('.dev.vars', 'utf8').split(/\r?\n/).find((item) => new RegExp(`^${name}\\s*=`).test(item));
  return line?.slice(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '') ?? '';
}

const SITE_KEY = process.env.LYDIARD_SITE_KEY ?? readVar('SITE_PASSWORD');
assert.ok(SITE_KEY, 'SITE_PASSWORD / LYDIARD_SITE_KEY must be set to run llm-share-smoke.');

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<{ status: number; data: T }> {
  const response = await fetch(`${BASE_URL}${path}`, init);
  const data = (await response.json()) as T;
  return { status: response.status, data };
}

async function run() {
  // 1. Public discovery guide
  const llmsRes = await fetch(`${BASE_URL}/llms.txt`);
  assert.equal(llmsRes.status, 200, 'GET /llms.txt should succeed publicly');
  const llmsText = await llmsRes.text();
  assert.ok(llmsText.includes('/api/agent/full-history'), '/llms.txt should document /api/agent/full-history');
  assert.ok(llmsText.includes('/mcp'), '/llms.txt should document /mcp');

  // 2. Unauthorized MCP & agent calls fail cleanly
  const unauthMcp = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
  });
  assert.equal(unauthMcp.status, 401, 'Unauthenticated /mcp must return 401');

  // 3. Enable read-only share key through SITE_PASSWORD endpoint
  const siteHeaders = { 'X-Lydiard-Key': SITE_KEY };
  const initial = await apiJson<{ configured: boolean; enabled: boolean; token: string | null }>('/api/llm-share', { headers: siteHeaders });
  assert.equal(initial.status, 200);
  assert.equal(initial.data.configured, true);

  const enabled = await apiJson<{ enabled: boolean; token: string }>('/api/llm-share/enable', {
    method: 'POST',
    headers: siteHeaders,
  });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.data.enabled, true);
  const firstToken = enabled.data.token;
  assert.ok(firstToken.startsWith('lyd_ro_'), 'Read-only key should start with lyd_ro_');

  // 4. Verify read-only REST endpoints (Bearer + query param)
  const indexRes = await apiJson<{ scope: string; totals: { activities: number } }>('/api/agent', {
    headers: { Authorization: `Bearer ${firstToken}` },
  });
  assert.equal(indexRes.status, 200);
  assert.equal(indexRes.data.scope, 'read');
  assert.ok(indexRes.data.totals.activities > 0, 'Fixture should have activities');

  const briefRes = await fetch(`${BASE_URL}/api/agent/brief?key=${encodeURIComponent(firstToken)}&days=90`);
  assert.equal(briefRes.status, 200);
  const briefMd = await briefRes.text();
  assert.ok(briefMd.includes('# Lydiard — Training Brief'), 'Brief should render Markdown heading');
  assert.ok(briefMd.includes('## Yearly Running Totals'), 'Brief should include yearly totals');

  const fullRes = await fetch(`${BASE_URL}/api/agent/full-history`, {
    headers: { Authorization: `Bearer ${firstToken}` },
  });
  assert.equal(fullRes.status, 200);
  const fullMd = await fullRes.text();
  assert.ok(fullMd.includes('# Lydiard — Complete Training History'), 'Full history should render Markdown heading');
  assert.ok(fullMd.includes(`## Activities (${indexRes.data.totals.activities}, newest first)`), 'Full history should include every activity');

  const bestsRes = await apiJson<{ distances: unknown[] }>('/api/agent/best-efforts', {
    headers: { Authorization: `Bearer ${firstToken}` },
  });
  assert.equal(bestsRes.status, 200);
  assert.ok(Array.isArray(bestsRes.data.distances) && bestsRes.data.distances.length > 0);

  // 5. Read-only key MUST be blocked on write routes
  const writePlan = await fetch(`${BASE_URL}/api/agent/plans`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${firstToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(writePlan.status, 403, 'Read-only key must be rejected on POST /api/agent/plans');

  const writeSync = await fetch(`${BASE_URL}/api/agent/sync`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${firstToken}` },
  });
  assert.equal(writeSync.status, 403, 'Read-only key must be rejected on POST /api/agent/sync');

  // 6. Verify Streamable HTTP MCP protocol
  const mcpGet = await fetch(`${BASE_URL}/mcp`, {
    headers: { Authorization: `Bearer ${firstToken}` },
  });
  assert.equal(mcpGet.status, 405, 'GET /mcp should return 405 Method Not Allowed');

  const mcpInit = await apiJson<{ result: { protocolVersion: string; serverInfo: { name: string } } }>('/mcp', {
    method: 'POST',
    headers: { Authorization: `Bearer ${firstToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
  });
  assert.equal(mcpInit.status, 200);
  assert.equal(mcpInit.data.result.serverInfo.name, 'lydiard');

  const mcpTools = await apiJson<{ result: { tools: Array<{ name: string }> } }>('/mcp', {
    method: 'POST',
    headers: { Authorization: `Bearer ${firstToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  });
  assert.equal(mcpTools.status, 200);
  const toolNames = mcpTools.data.result.tools.map((t) => t.name);
  assert.ok(toolNames.includes('get_full_history') && toolNames.includes('get_training_brief') && toolNames.includes('get_activity_detail'));

  const mcpCall = await apiJson<{ result: { isError: boolean; content: Array<{ text: string }> } }>('/mcp', {
    method: 'POST',
    headers: { Authorization: `Bearer ${firstToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_full_history', arguments: { format: 'json' } },
    }),
  });
  assert.equal(mcpCall.status, 200);
  assert.equal(mcpCall.data.result.isError, false);
  const parsedToolHistory = JSON.parse(mcpCall.data.result.content[0].text) as { totals: { activities: number } };
  assert.equal(parsedToolHistory.totals.activities, indexRes.data.totals.activities);

  // 7. Rotate key: old key immediately stops working, new key works
  const rotated = await apiJson<{ enabled: boolean; token: string }>('/api/llm-share/rotate', {
    method: 'POST',
    headers: siteHeaders,
  });
  assert.equal(rotated.status, 200);
  assert.notEqual(rotated.data.token, firstToken);

  const staleCheck = await fetch(`${BASE_URL}/api/agent`, {
    headers: { Authorization: `Bearer ${firstToken}` },
  });
  assert.equal(staleCheck.status, 401, 'Old key must be rejected immediately after rotation');

  const rotatedCheck = await fetch(`${BASE_URL}/api/agent`, {
    headers: { Authorization: `Bearer ${rotated.data.token}` },
  });
  assert.equal(rotatedCheck.status, 200, 'Rotated key must work immediately');

  // 8. Disable key: stops working immediately
  const disabled = await apiJson<{ enabled: boolean; token: string | null }>('/api/llm-share/disable', {
    method: 'POST',
    headers: siteHeaders,
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.enabled, false);
  assert.equal(disabled.data.token, null);

  const disabledCheck = await fetch(`${BASE_URL}/api/agent`, {
    headers: { Authorization: `Bearer ${rotated.data.token}` },
  });
  assert.equal(disabledCheck.status, 401, 'Disabled key must be rejected immediately');

  // 9. Browser UI journey via Playwright (mobile + desktop viewports)
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const page = await context.newPage();
    await page.addInitScript((siteKey) => localStorage.setItem('lydiard.siteKey', siteKey), SITE_KEY);
    await page.goto(`${BASE_URL}/?view=log`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Open settings' }).click();
    await page.getByRole('button', { name: 'Share with an LLM' }).click();
    const dialog = page.getByRole('dialog', { name: 'Share with an LLM' });
    await dialog.waitFor();

    await dialog.getByRole('button', { name: 'Enable read-only sharing' }).click();
    await dialog.getByText('Read-only sharing on').waitFor();

    const keyInput = dialog.getByLabel('Read-only API key');
    assert.equal(await keyInput.getAttribute('type'), 'password', 'Key should be masked by default');
    await dialog.getByRole('button', { name: 'Show API key' }).click();
    assert.equal(await keyInput.getAttribute('type'), 'text', 'Show toggle should reveal key');
    const uiToken = await keyInput.inputValue();
    assert.ok(uiToken.startsWith('lyd_ro_'));

    await dialog.getByRole('button', { name: /Copy prompt for any LLM/i }).click();
    await dialog.getByRole('button', { name: 'Prompt copied' }).waitFor();
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    assert.ok(clipboard.includes(`${BASE_URL}/api/agent/full-history?key=${uiToken}`), 'Copied prompt must include full-history URL and key');
    assert.ok(clipboard.includes(`${BASE_URL}/mcp`), 'Copied prompt must include MCP URL');
    if (process.env.LYDIARD_SCREENSHOT_PATH) {
      await page.screenshot({ path: process.env.LYDIARD_SCREENSHOT_PATH, fullPage: false });
    }

    // Download full history works from modal
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      dialog.getByRole('button', { name: /Download entire history/i }).click(),
    ]);
    assert.ok(download.suggestedFilename().startsWith('lydiard-history-'), 'Download filename should start with lydiard-history-');

    // Turn off sharing from UI
    await dialog.getByRole('button', { name: 'Turn off sharing' }).click();
    await dialog.getByRole('button', { name: 'Enable read-only sharing' }).waitFor();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await dialog.waitFor({ state: 'hidden' });
  } finally {
    await browser.close();
  }

  console.log(JSON.stringify({ ok: true, activitiesVerified: indexRes.data.totals.activities, fullHistoryBytes: fullMd.length }, null, 2));
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
