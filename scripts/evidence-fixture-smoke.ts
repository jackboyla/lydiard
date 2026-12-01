import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = new URL(process.env.LYDIARD_BASE_URL ?? 'http://127.0.0.1:8787');
const key = process.env.LYDIARD_SITE_KEY;
if (!key || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
  throw new Error('Use an isolated local fixture Worker and set LYDIARD_SITE_KEY.');
const headers = { 'X-Lydiard-Key': key };
const status = (await (await fetch(new URL('/api/status', base), { headers })).json()) as {
  athlete: { username: string };
  dateRange: { first: string; last: string };
};
assert.equal(
  status.athlete?.username,
  'testrunner',
  'Seed the disposable fixture before running this mutation test.',
);
const day = status.dateRange.first.slice(0, 10),
  last = status.dateRange.last.slice(0, 10);
const range = new URLSearchParams({ from: day, to: last });
const runs = (await (await fetch(new URL('/api/activities?' + range, base), { headers })).json()) as {
  activities: { id: string; hasStreams: boolean }[];
};
const run = runs.activities.find((a) => a.hasStreams)!;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(String(e)));
try {
  await page.goto(base.href);
  await page.getByLabel('Site password').fill(key);
  await page.getByRole('button', { name: 'Unlock' }).click();
  const reportDay = new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
  const fetched = page.waitForResponse((r) =>
    r.url().includes('/api/checkins?from=' + reportDay + '&to=' + reportDay),
  );
  await page.getByLabel('Check-in date').fill(reportDay);
  await fetched;
  const fatigue = page.getByRole('combobox', { name: 'General fatigue', exact: true });
  await fatigue.selectOption((await fatigue.inputValue()) === '4' ? '3' : '4');
  await page.getByText('Symptoms and notes', { exact: true }).click();
  const heavyLegs = page.getByRole('combobox', { name: 'Heavy legs', exact: true });
  await heavyLegs.selectOption({ label: '5 · very heavy' });
  assert.equal(await heavyLegs.inputValue(), '1');
  const linked = page.getByRole('combobox', { name: 'Related prior session' });
  await linked.selectOption({ index: 1 });
  const linkedId = await linked.inputValue();
  await page.getByRole('button', { name: 'Save check-in' }).click();
  await page.getByText('Check-in saved for ' + reportDay).waitFor();
  const saved = (
    await (
      await fetch(new URL('/api/checkins?from=' + reportDay + '&to=' + reportDay, base), { headers })
    ).json()
  ).checkins[0];
  assert.equal(saved.precedingActivityId, linkedId);
  assert.equal(saved.legFreshness, 1);
  assert.ok([3, 4].includes(saved.generalFatigue));
  await page.goto(base.origin + '/?view=log&' + range + '&activity=' + run.id);
  const note = page.getByRole('textbox', { name: 'Workout note', exact: true });
  const original = await note.inputValue();
  const next = original + ' · fixture edit';
  const intent = page.getByRole('combobox', { name: 'Intended session (athlete report)' });
  await intent.selectOption('hill_repetitions');
  await note.fill(next);
  await page.getByRole('button', { name: 'Save workout feedback' }).click();
  await page.getByText('Workout notes saved.').waitFor();
  await page.reload();
  assert.equal(await note.inputValue(), next);
  assert.equal(await intent.inputValue(), 'hill_repetitions');
  await note.fill(original);
  await page.getByRole('button', { name: 'Save workout feedback' }).click();
  await page.getByText('Workout notes saved.').waitFor();
  await page.getByRole('heading', { name: 'Workout chart' }).waitFor();
  await page.getByRole('button', { name: 'Progress & Analysis', exact: true }).click();
  await page.getByRole('tab', { name: 'Performance', exact: true }).click();
  await page.getByText('Add a verified result', { exact: true }).click();
  await page.getByLabel('Race date').fill(day);
  await page.getByLabel('Finish time').fill('20:00');
  await page.getByRole('textbox', { name: 'Result source', exact: true }).fill('Fixture race timing');
  await page.getByText('I verified this result and its source.').click();
  await page.getByRole('button', { name: 'Save verified result' }).click();
  await page.getByText('Result saved.', { exact: false }).waitFor();
  await page.getByRole('button', { name: 'Pin', exact: true }).last().click();
  await page.getByText('VDOT-derived training prescription', { exact: false }).waitFor();
  await page.getByRole('button', { name: 'Data & Agent Access', exact: true }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: /Export.*activity summaries/ }).click();
  assert.ok((await download).suggestedFilename().endsWith('.json'));
  assert.deepEqual(errors, []);
  console.log(
    'Verified fixture writes for historical fatigue, workout notes, performance confirmation and pin, and activity export.',
  );
} finally {
  await browser.close();
}
