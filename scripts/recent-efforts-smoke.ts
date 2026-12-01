import assert from 'node:assert/strict';
import { calculateVDOT, prescriptionFromVDOT, recentEffortRange } from '../src/analysis/bakken';
import type { BestEffortDistance } from '../src/types';

const now = new Date('2026-09-15T23:59:59Z');
assert.deepEqual(recentEffortRange(30, now), { from: '2026-08-17', to: '2026-09-15' });
assert.deepEqual(recentEffortRange(60, now), { from: '2026-07-18', to: '2026-09-15' });
assert.deepEqual(recentEffortRange(90, now), { from: '2026-06-18', to: '2026-09-15' });
assert.deepEqual(recentEffortRange(30, new Date('2024-03-01T00:00:00Z')), {
  from: '2024-02-01',
  to: '2024-03-01',
});
const result = prescriptionFromVDOT(calculateVDOT(5000, 1200)!);
assert(Math.abs(result.vdot - 49.806233) < 0.0001);
assert(Math.abs(result.thresholdPaceSecPerKm - 256.000588) < 0.01);
const candidate = prescriptionFromVDOT(calculateVDOT(5000, 1030)!);
assert(Math.abs(candidate.vdot - 59.511857) < 0.00001);
assert.deepEqual(
  candidate.intervals.map((i) => [Math.round(i.fastPaceSecPerKm), Math.round(i.slowPaceSecPerKm)]),
  [
    [219, 224],
    [224, 228],
    [228, 235],
    [235, 242],
  ],
);
assert.equal(calculateVDOT(5000, 0), null);
assert.equal(calculateVDOT(5000, Number.NaN), null);

// Execute the route's real SQL against SQLite: whole-run estimates must not
// crowd measured efforts out of the ranking; rejected and future rows stay out.
const { execFileSync } = await import('node:child_process');
const { publicRoutes } = await import('../worker/routes/public');
const fixtureNow = new Date();
const boundary = recentEffortRange(30, fixtureNow).from;
const fixtureDate = recentEffortRange(30, fixtureNow).to;
const sqlite = `
import json, sqlite3, sys
payload=json.load(sys.stdin)
db=sqlite3.connect(':memory:')
db.row_factory=sqlite3.Row
db.executescript('''
CREATE TABLE activities(id TEXT PRIMARY KEY, name TEXT, start_date TEXT, start_date_local TEXT);
CREATE TABLE activity_best_efforts(distance_label TEXT, distance_km REAL, activity_id TEXT, seconds REAL, pace_sec_per_km REAL, source TEXT, segment_start_sec REAL, segment_end_sec REAL, PRIMARY KEY(activity_id, distance_label));
CREATE TABLE best_effort_rejections(distance_label TEXT, activity_id TEXT, PRIMARY KEY(distance_label, activity_id));
CREATE INDEX idx_activities_start ON activities(start_date);
CREATE INDEX idx_activity_best_efforts_distance_time ON activity_best_efforts(distance_label, seconds, activity_id);
''')
for id, date, seconds, source in payload['fixtures']:
 db.execute('INSERT INTO activities VALUES (?,?,?,?)',(id,id,date,date))
 db.execute('INSERT INTO activity_best_efforts VALUES (?,?,?,?,?,?,?,?)',('5K',5,id,seconds,seconds/5,source,0,seconds))
db.execute("INSERT INTO best_effort_rejections VALUES ('5K','rejected')")
print(json.dumps([dict(r) for r in db.execute(payload['query'],{str(i+1): v for i,v in enumerate(payload['binds'])})]))
`;
const fixtures = [
  ['boundary', `${boundary}T00:00:00Z`, 1200, 'stream'],
  ['old', new Date(new Date(`${boundary}T00:00:00Z`).getTime() - 1000).toISOString(), 1100, 'stream'],
  ['rejected', `${fixtureDate}T00:00:00Z`, 900, 'stream'],
  ['future', '2099-01-01T00:00:00Z', 800, 'stream'],
  ...Array.from({ length: 6 }, (_, i) => [
    `estimated-${i}`,
    `${fixtureDate}T00:00:00Z`,
    950 + i,
    'whole_run',
  ]),
];
const queries: { query: string; binds: string[] }[] = [];
const db = {
  prepare(query: string) {
    return {
      bind(...binds: string[]) {
        return {
          async all() {
            queries.push({ query, binds });
            return {
              results: JSON.parse(
                execFileSync('python3', ['-c', sqlite], {
                  input: JSON.stringify({ query, binds, fixtures }),
                  encoding: 'utf8',
                }),
              ),
            };
          },
        };
      },
    };
  },
};
const response = await publicRoutes().request(
  'http://localhost/best-efforts/recent',
  { headers: { 'X-Lydiard-Key': 'fixture' } },
  { lydiard: db, SITE_PASSWORD: 'fixture' } as never,
);
assert.equal(response.status, 200);
const payload = (await response.json()) as import('../src/analysis/bakken').RecentEffortsResponse;
assert.equal(
  payload.windows[0].distances.find((group) => group.label === '5K')?.efforts[0]?.activityId,
  'boundary',
);
assert.equal(payload.windows[0].distances.find((group) => group.label === '5K')?.efforts.length, 1);
assert.equal(payload.windows[1].goldenZone, null);
assert.equal(payload.windows[2].goldenZone, null);
console.log(
  'Rolling API SQL: inclusive boundary, exclusions, measured ranking and 60/90-day expansion passed.',
);

assert.equal(queries.length, 1, 'All recent windows must share one indexed read');
const allTimeResponse = await publicRoutes().request(
  'http://localhost/best-efforts',
  { headers: { 'X-Lydiard-Key': 'fixture' } },
  { lydiard: db, SITE_PASSWORD: 'fixture' } as never,
);
assert.equal(allTimeResponse.status, 200);
const allTime = (await allTimeResponse.json()) as { distances: BestEffortDistance[] };
assert.equal(allTime.distances.find((group) => group.label === '5K')?.efforts.length, 5);
assert.equal(
  allTime.distances.find((group) => group.label === '5K')?.efforts[0].activityId,
  'future',
  'Existing all-time behavior is preserved',
);
assert(
  !allTime.distances.flatMap((group) => group.efforts).some((effort) => effort.activityId === 'rejected'),
);
console.log('Single recent read and indexed all-time top-five queries passed.');

const { DatabaseSync } = await import('node:sqlite');
const { readFileSync } = await import('node:fs');
const { performanceRoutes } = await import('../worker/performance');
const store = new DatabaseSync(':memory:');
for (const name of [
  '0001_init',
  '0007_best_effort_rejections',
  '0009_activity_best_efforts',
  '0015_verified_performances',
])
  store.exec(readFileSync('migrations/' + name + '.sql', 'utf8'));
const env = {
  GOLDEN_ZONE_5K_CANDIDATE_SECONDS: '1030',
  lydiard: {
    prepare(sql: string) {
      const stmt = store.prepare(sql);
      return {
        first: () => stmt.get() ?? null,
        bind(...args: (string | number | null)[]) {
          return {
            first: () => stmt.get(...args) ?? null,
            all: () => ({ results: stmt.all(...args) }),
            run: () => ({ meta: stmt.run(...args) }),
          };
        },
      };
    },
  },
};
function request(path: string, method = 'GET', body?: unknown) {
  return performanceRoutes.request(
    'http://localhost' + path,
    {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    env as never,
  );
}
async function zone() {
  return (await (await request('/golden-zone')).json()) as {
    anchor: { id: string } | null;
    candidate: { seconds: number };
    prescription: unknown;
  };
}
assert.equal((await zone()).anchor, null);
assert.equal((await zone()).candidate.seconds, 1030);
const input = { day: '2025-01-10', distanceM: 5000, seconds: 1030, source: 'Race timing' };
assert.equal((await request('/results', 'POST', input)).status, 400);
const manual = await request('/results', 'POST', { ...input, confirmed: true });
assert.equal(manual.status, 201);
const { id } = (await manual.json()) as { id: string };
assert.equal((await zone()).anchor, null);
assert.equal((await request('/anchor', 'PUT', { id })).status, 200);
const pinned = await zone();
assert.deepEqual(pinned.prescription, candidate);
store.exec(
  "INSERT INTO activities(id,name,start_date) VALUES ('garmin-fixture','Second performance','2025-02-01'); INSERT INTO activity_best_efforts VALUES ('garmin-fixture','5K',5,1010,202,'stream',120,1130,'2025-02-01')",
);
const recorded = {
  confirmed: true,
  activityId: 'garmin-fixture',
  distanceM: 5000,
  seconds: 1010,
  startSec: 120,
  endSec: 1130,
};
assert.equal((await request('/results', 'POST', { ...recorded, seconds: 1030 })).status, 409);
assert.equal((await request('/results', 'POST', recorded)).status, 201);
assert.deepEqual(await zone(), pinned);
assert.equal((await request('/anchor', 'PUT', { id: 'missing' })).status, 404);
assert.deepEqual(await zone(), pinned);
store.exec(
  "INSERT INTO best_effort_rejections VALUES ('5K','garmin-fixture','bad sample','2025-02-01','2025-02-01')",
);
assert.equal((await request('/results', 'POST', recorded)).status, 400);
const history = (await (await request('/history?limit=1')).json()) as {
  results: unknown[];
  nextCursor: string;
};
assert.equal(history.results.length, 1);
assert.ok(history.nextCursor);

const { recordedPowerPeaks } = await import('../src/analysis/recordedPower');
const samples = Array.from({ length: 31 }, (_, i) => ({ timeSec: i, watts: i < 10 ? 100 : 200 }));
assert.equal(recordedPowerPeaks('a', samples).find((p) => p.duration === 10)?.watts, 200);
assert.ok(
  !recordedPowerPeaks(
    'a',
    samples.filter((s) => s.timeSec !== 15),
  ).some((p) => p.duration === 30),
);
assert.equal(recordedPowerPeaks('a', samples.slice(0, 10)).length, 0);
store.exec(readFileSync('migrations/0014_activity_sources.sql', 'utf8'));
store.exec(
  "INSERT INTO activity_sources(activity_id,kind,sha256,byte_count,imported_at) VALUES ('garmin-fixture','garmin-metrics','fixturehash',2048,'2025-02-01')",
);
const powerDuration = {
  method: 'original-1hz-v1',
  channel: { name: 'Power', units: 'Watts' },
  peaks: recordedPowerPeaks('garmin-fixture', samples),
};
const firstLine = JSON.stringify({ powerDuration }) + '\n';
// Only the archive header should be read, even when the recording is large.
const body = new ReadableStream<Uint8Array>(
  {
    start(controller) {
      controller.enqueue(new TextEncoder().encode(firstLine));
    },
    pull() {
      throw new Error('Power lookup scanned source samples.');
    },
  },
  { highWaterMark: 0 },
);
const powerResponse = await performanceRoutes.request('http://localhost/power-peaks/garmin-fixture', {}, {
  ...env,
  ACTIVITY_SOURCES: { get: () => ({ body }) },
} as never);
assert.equal(powerResponse.status, 200);
const powerData = (await powerResponse.json()) as { peaks: unknown[]; sensor: string };
assert.deepEqual(powerData.peaks, recordedPowerPeaks('garmin-fixture', samples));
assert.equal(powerData.sensor, 'unverified');
store.close();
console.log(
  'Golden Zone stability, explicit confirmation, historical pagination, invalid source rejection and continuous power-window regression passed.',
);
