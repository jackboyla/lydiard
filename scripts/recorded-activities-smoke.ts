import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { recordedActivities } from '../worker/routes/recordedActivities';
import { saveStreams } from '../worker/db';
import type { Env } from '../worker/env';

const { env, dispose } = await getPlatformProxy<Env>({ persist: false });
try {
  const db = env.lydiard;
  for (const file of (await readdir('migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    const statements = unstable_splitSqlQuery(await readFile('migrations/' + file, 'utf8'));
    await db.batch(statements.map((sql) => db.prepare(sql)));
  }

  const get = (path: string, headers?: Record<string, string>) =>
    recordedActivities.request('http://localhost/' + path, { headers }, env);
  const json = async (path: string) => {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    return res.json();
  };
  const date = '2026-01-01T00:00:00Z';
  for (const id of ['a☃', 'b', 'c']) {
    await db.prepare('INSERT INTO activities (id,start_date) VALUES (?,?)').bind(id, date).run();
  }
  const history = 'history?limit=1&from=2026-01-01&to=2026-01-01';
  let cursor: string | null = null;
  for (const id of ['a☃', 'b', 'c']) {
    const result = await json(history + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    assert.equal(result.activities[0].id, id);
    assert.equal(result.activities[0].averageWatts, null);
    cursor = result.nextCursor;
  }
  assert.equal(cursor, null);
  assert.equal((await get('history?from=2026-02-31')).status, 400);

  const laps = [
    { index: 1, durationSec: 8, elapsedSec: 10, distanceM: 50 },
    { index: 3, durationSec: 10, elapsedSec: 11, distanceM: 60 },
  ];
  await db
    .prepare(
      `INSERT INTO activity_streams (activity_id,laps,time_s,heartrate,power,cadence,chart_method)
    VALUES ('b',?,'[0,2,4,8]','[120,null,125,124]','[1]','[0,0,90,90]','observed-decimation-v1')`,
    )
    .bind(JSON.stringify(laps))
    .run();
  const detail = await json('b');
  assert.equal(detail.feedback, null);
  assert.deepEqual(detail.laps, laps);
  const intervals = await json('b/laps');
  assert.equal(intervals.laps[0].endSec, 10);
  assert.equal(intervals.laps[1].startSec, null);
  const chart = await json('b/streams?startSec=2&endSec=4&limit=1&channels=cadence,power,heartrate');
  assert.deepEqual(chart.records, [{ timeSec: 2, values: { cadence: 0, power: null, heartrate: null } }]);
  assert.equal(chart.nextCursor, '2');
  await saveStreams(db, 'b', { timeSec: [0, 1] }, undefined);
  assert.equal((await json('b/streams')).chartMethod, null);

  const channels = [
    { name: 'HR', units: 'bpm' },
    { name: 'power', units: 'W' },
  ];
  const header = JSON.stringify({ summary: { start_ts: date }, channels });
  const samples = Array.from({ length: 7200 }, (_, t) => {
    const stamp = new Date(Date.parse(date) + t * 1000).toISOString();
    return [JSON.stringify([stamp, 0, t]), ...(t % 2 ? [] : [JSON.stringify([stamp, 1, 200])])].join('\n');
  });
  const archive = [header, ...samples].join('\n') + '\n';
  const sha = createHash('sha256').update(archive).digest('hex');
  await env.ACTIVITY_SOURCES.put(sha, archive);
  await db
    .prepare('INSERT INTO activity_sources(activity_id,kind,sha256,byte_count,imported_at) VALUES (?,?,?,?,?)')
    .bind('b', 'garmin-metrics', sha, Buffer.byteLength(archive), date)
    .run();
  const raw = 'b/streams?resolution=raw&limit=2&startSec=7194&endSec=7197';
  const first = await json(raw);
  assert.deepEqual(
    first.records.map((r: { timeSec: number }) => r.timeSec),
    [7194, 7195],
  );
  assert.deepEqual(first.records[1].values, { HR: 7195, power: null });
  // A new archive can arrive between calls. The cursor pins the first version.
  await db
    .prepare('INSERT INTO activity_sources(activity_id,kind,sha256,byte_count,imported_at) VALUES (?,?,?,?,?)')
    .bind('b', 'garmin-metrics', 'f'.repeat(64), 100, '2026-02-01')
    .run();
  const last = await json(raw + '&cursor=' + first.nextCursor);
  assert.deepEqual(
    last.records.map((r: { timeSec: number }) => r.timeSec),
    [7196, 7197],
  );
  assert.equal(last.nextCursor, null);
  const empty = await json('b/streams?resolution=raw&startSec=8000&sha256=' + sha);
  assert.deepEqual(empty.records, []);
  assert.equal(empty.nextCursor, null);
  assert.equal((await get('a%E2%98%83/sources/' + sha)).status, 404);
  const download = await get('b/sources/' + sha, { Range: 'bytes=-20' });
  assert.equal(download.status, 206);
  assert.equal(await download.text(), archive.slice(-20));
  assert.equal((await get('b/sources/' + sha, { Range: 'bytes=9999999-' })).status, 416);
  console.log(
    'Passed activity history, missing data, lap boundaries, chart provenance, late raw pages and original byte ranges on local D1 and R2.',
  );
} finally {
  await dispose();
}
