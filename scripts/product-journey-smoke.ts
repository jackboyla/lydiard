import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const url = new URL(process.env.LYDIARD_BASE_URL ?? 'http://127.0.0.1:8787');
const month = process.env.LYDIARD_TEST_MONTH ?? new Date().toISOString().slice(0, 7);
url.searchParams.set('month', month);
const browser = await chromium.launch();
try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width < 600 });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(
      (key) => localStorage.setItem('lydiard.siteKey', key),
      process.env.LYDIARD_SITE_KEY ?? '',
    );
    await page.goto(url.href);
    await page.getByRole('heading', { name: 'Daily check-in' }).waitFor();
    await page.getByRole('button', { name: 'Save check-in' }).waitFor();
    const run = page.locator('.calendar-run-card').first();
    await run.click();
    const back = page.getByRole('button', { name: 'Back to log' });
    await back.waitFor();
    assert(await back.evaluate((button) => button === document.activeElement), 'Opening a run should focus Back to log.');
    await page.getByRole('heading', { name: 'Recorded laps' }).waitFor();
    await page.getByRole('textbox', { name: 'Workout note', exact: true }).waitFor();
    await back.click();
    assert(await run.evaluate((button) => button === document.activeElement), 'Returning should focus the original calendar card.');
    await page.getByRole('button', { name: 'Progress & Analysis', exact: true }).click();
    await page.getByRole('heading', { name: 'Weekly running' }).waitFor();
    await page.getByRole('tab', { name: 'Performance', exact: true }).click();
    await page
      .getByRole('heading', { name: /Golden Zone/i })
      .first()
      .waitFor();
    await page.getByRole('button', { name: 'Data & Agent Access', exact: true }).click();
    await page.getByRole('link', { name: 'OpenAPI specification' }).waitFor();
    await page.locator('.ev-list li').first().waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
      'Page overflows at ' + width,
    );
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('Verified Log, workout, Progress and Data views at mobile and desktop widths.');
} finally {
  await browser.close();
}
