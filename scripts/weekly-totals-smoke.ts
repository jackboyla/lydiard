import fs from 'node:fs';
import { chromium } from 'playwright';

const BASE_URL = process.env.LYDIARD_BASE_URL ?? 'http://127.0.0.1:8787';
const API_BASE_URL = process.env.LYDIARD_API_BASE_URL;

function readSiteKey(): string {
  if (process.env.LYDIARD_SITE_KEY) return process.env.LYDIARD_SITE_KEY;
  if (!fs.existsSync('.dev.vars')) return '';
  const line = fs.readFileSync('.dev.vars', 'utf8').split(/\r?\n/).find((item) => /^SITE_PASSWORD\s*=/.test(item));
  return line?.slice(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '') ?? '';
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const browser = await chromium.launch({ headless: true });

try {
  for (const mobile of [true, false]) {
    const label = mobile ? 'mobile' : 'desktop';
    const page = await browser.newPage({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      hasTouch: mobile,
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    await page.addInitScript((siteKey) => localStorage.setItem('lydiard.siteKey', siteKey), readSiteKey());
    if (API_BASE_URL) {
      await page.route('**/api/**', async (route) => {
        const requestUrl = new URL(route.request().url());
        const proxyUrl = new URL(`${requestUrl.pathname}${requestUrl.search}`, API_BASE_URL);
        try {
          await route.fulfill({ response: await route.fetch({ url: proxyUrl.toString() }) });
        } catch {
          // The page can close with a proxied request still in flight; that is not a failure.
        }
      });
    }

    const url = new URL(BASE_URL);
    url.searchParams.set('view', 'progress');
    if (process.env.LYDIARD_TEST_MONTH) url.searchParams.set('month', process.env.LYDIARD_TEST_MONTH);
    const weeksResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/agent/weeks');
    await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    const { records } = await (await weeksResponse).json() as {
      records: { weekStart: string; distanceKm: number | null; durationSec: number | null; elevationGainM: number | null }[];
    };
    const hits = page.locator('.weekly-totals-hit');
    await hits.first().waitFor();
    assert(records.length >= 2 && await hits.count() === records.length, label + ': choose a period with at least two recorded weeks.');
    const surface = page.locator('.weekly-totals-surface');
    await surface.scrollIntoViewIfNeeded();
    const box = (await surface.boundingBox())!;
    const midY = box.y + box.height / 2;
    const readout = () => page.locator('.weekly-totals-summary h3').innerText();
    await page.mouse.move(box.x + 2, midY);
    const firstWeek = await readout();
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 2, midY, { steps: 10 });
    await page.mouse.up();
    assert(await readout() !== firstWeek, label + ': scrubbing should change the displayed week.');
    assert(await page.locator('.ev-weeks details[open]').count() === 0, label + ': scrubbing opened weekly details.');

    await hits.first().focus();
    assert(await readout() === firstWeek, label + ': keyboard focus should select the first week.');
    const first = records[0];
    const stats = await page.locator('.weekly-totals-stats strong').allInnerTexts();
    const minutes = Math.round((first.durationSec ?? 0) / 60);
    assert(stats[0] === (first.distanceKm == null ? '—' : first.distanceKm.toFixed(2) + ' km'), label + ': distance differs from weekly record.');
    assert(stats[1] === (first.durationSec == null ? '—' : Math.floor(minutes / 60) + 'h ' + String(minutes % 60).padStart(2, '0') + 'm'), label + ': time differs from weekly record.');
    assert(stats[2] === (first.elevationGainM == null ? '—' : Math.round(first.elevationGainM).toLocaleString() + ' m'), label + ': elevation differs from weekly record.');
    await page.keyboard.press('Enter');
    const firstRow = page.locator('#week-' + first.weekStart);
    assert(await firstRow.evaluate(el => (el as HTMLDetailsElement).open && el.querySelector('summary') === document.activeElement), label + ': keyboard activation should open and focus the selected week.');

    await page.getByRole('button', { name: 'Time', exact: true }).click();
    await page.getByRole('group', { name: /weekly totals by training time/ }).waitFor();
    await surface.scrollIntoViewIfNeeded();
    const tapBox = (await surface.boundingBox())!;
    const x = tapBox.x + tapBox.width - 2, y = tapBox.y + tapBox.height / 2;
    if (mobile) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
    const lastRow = page.locator('#week-' + records.at(-1)!.weekStart);
    assert(await lastRow.evaluate(el => (el as HTMLDetailsElement).open), label + ': tapping the last week should open its details.');

    const recoveryResponse = page.waitForResponse(r => new URL(r.url()).pathname === '/api/recovery');
    await page.getByRole('button', { name: 'Training Log', exact: true }).click();
    const { nights } = await (await recoveryResponse).json() as { nights: unknown[] };
    if (nights.length) {
      for (const metric of ['sleep', 'hrv']) {
        const chart = page.locator('.recovery-chart-' + metric);
        await chart.getByRole('button', { name: '30D' }).click();
        const plot = chart.locator('.recovery-chart-surface');
        await plot.scrollIntoViewIfNeeded();
        const bounds = (await plot.boundingBox())!;
        await page.mouse.move(bounds.x + 1, bounds.y + bounds.height / 2);
        const date = await chart.locator('.recovery-chart-readout small').innerText();
        await chart.locator('svg[tabindex]').press('ArrowRight');
        assert(await chart.locator('.recovery-chart-readout small').innerText() !== date, label + ': ' + metric + ' should read the next day.');
      }
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(overflow <= 0, `${label}: the page overflows horizontally by ${overflow}px.`);

    assert(pageErrors.length === 0, `${label}: page errors — ${pageErrors.slice(0, 3).join(' | ')}`);
    console.log(`${label}: ${records.length} weeks, ${stats.join(' / ')}, ${nights.length} recovery records.`);
    await page.close();
  }
} finally {
  await browser.close();
}
