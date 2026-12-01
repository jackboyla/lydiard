import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { getPlatformProxy, unstable_splitSqlQuery as splitSql } from 'wrangler';
import type { Env } from '../worker/env';
import { recordedWeeks } from '../worker/weeklyEvidence';
import { observationReadRoutes } from '../worker/routes/observationReads';

const worker = await getPlatformProxy<Env>({ persist: false, remoteBindings: false, envFiles: [] });
try {
  const db = worker.env.lydiard;
  for (const migration of readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()) {
    await db.batch(splitSql(readFileSync('migrations/' + migration, 'utf8')).map(sql => db.prepare(sql)));
  }
  const day = '2026-06-12';
  const raw = { googleHealthPoints: { restingHr: [{ beatsPerMinute: 55 }, { beatsPerMinute: 39 }] }, restingHrConflict: true };
  const old = '2026-06-12T10:00:00Z';
  const recent = '2026-06-13T10:00:00Z';
  await db.batch([
    db.prepare('INSERT INTO daily_recovery(day,source,resting_hr_bpm,created_at,updated_at) VALUES (?,?,?,?,?)')
      .bind(day, 'fitbit', 39, old, old),
    ...['garmin', 'fitbit', 'fitbit'].map((source, i) => db.prepare(
      'INSERT INTO recovery_sources(day,source,payload_json,updated_at) VALUES (?,?,?,?)',
    ).bind(day, source, JSON.stringify(i === 2 ? { day, source, raw, sleepDurationMin: 360 } : { day, source, hrvRmssdMs: 42 }), recent)),
    db.prepare('INSERT INTO daily_checkins(day,energy,created_at,updated_at) VALUES (?,?,?,?)').bind(day, 3, old, old),
    db.prepare("INSERT INTO activities(id,start_date,start_date_local) VALUES ('run','2026-06-11T23:10:00Z',?)").bind(day + 'T00:10:00'),
    db.prepare("INSERT INTO activity_feedback(activity_id,controlled,reported_gait_change,created_at,updated_at) VALUES ('run',0,0,?,?)").bind(old, old),
    db.prepare("INSERT INTO gym_sessions(id,start_date,start_date_local) VALUES ('gym','2026-06-11T23:01:00Z',?),('empty',?,?)")
      .bind(day + 'T00:01:00', recent, recent),
    db.prepare("INSERT INTO strength_sets(id,gym_session_id,exercise,reps,weight_kg,created_at,updated_at) VALUES ('row','gym','Squat',0,NULL,?,?)").bind(old, old),
  ]);

  const app = observationReadRoutes();
  const request = (path: string) => app.request(path, {}, worker.env);
  async function get(path: string) {
    const response = await request(path);
    assert.equal(response.status, 200);
    return response.json();
  }

  const query = '/recovery-observations?from=' + day + '&to=' + day + '&limit=1';
  const first = await get(query);
  const [fitbit] = first.records;
  assert.equal(fitbit.source, 'fitbit');
  assert.equal(fitbit.restingHrBpm, null);
  assert.ok(fitbit.missingFields.includes('restingHrBpm'));
  assert.equal(fitbit.sleepDurationMin, 360);
  assert.equal(fitbit.provenance.rawPointsAvailable, true);
  assert.deepEqual(fitbit.provenance.metadata, { restingHrConflict: true });
  const second = await get(query + '&cursor=' + encodeURIComponent(first.nextCursor));
  assert.equal(second.records[0].source, 'garmin');
  assert.equal(second.nextCursor, null);

  const path = '/recovery-observations/' + day + '/versions?limit=2';
  const ver = await get(path);
  assert.equal(ver.legacy.restingHrBpm, 39);
  const tail = await get(path + '&cursor=' + ver.nextCursor);
  assert.deepEqual(tail.records[0].observation.raw, raw);
  assert.equal(tail.legacy, null);
  assert.equal(tail.nextCursor, null);
  await db.prepare("UPDATE daily_recovery SET updated_at='2026-06-14T10:00:00Z'").run();
  assert.equal((await get(query)).records[0].provenance.storage, 'daily_recovery');

  assert.equal((await get('/daily-checkins')).records[0].painAlteredGait, null);
  const range = '?from=' + day + '&to=' + day;
  const [report] = (await get('/activity-feedback' + range)).records;
  assert.equal(report.alteredGait, false);
  assert.equal(report.controlled, false);
  assert.equal(report.shortened, null);
  assert.equal((await get('/activities/run/feedback')).feedback.activityId, report.activityId);
  const gym = await get('/gym-sessions' + range + '&exercise=SQUAT');
  assert.deepEqual(gym.records.map((r: { id: string }) => r.id), ['gym']);
  assert.equal(gym.records[0].sets[0].weightKg, null);
  assert.equal(gym.records[0].sets[0].reps, 0);
  assert.deepEqual((await get('/gym-sessions/gym/sets')).sets, gym.records[0].sets);
  assert.deepEqual((await get('/gym-sessions/empty/sets')).sets, []);
  assert.equal((await request('/gym-sessions/missing/sets')).status, 404);
  assert.equal((await request('/recovery-observations/2026-02-31/versions')).status, 400);
  await db.batch([
    db.prepare(`INSERT INTO activities(id,name,sport_type,start_date_local,distance_km,moving_time_s,decoupling_pct)
      VALUES ('easy','Intervals','Run','2026-06-08',5,1800,-3),('neutral','Morning Run','Run','2026-06-09',5,1800,0),
      ('ride','Morning Run','Ride','2026-06-09',40,3600,20)`),
    db.prepare(`INSERT INTO activity_feedback(activity_id,declared_workout_type,created_at,updated_at)
      VALUES ('easy','easy_with_strides',?,?)`).bind(old, old),
  ]);
  const { weeks: [week] } = await recordedWeeks(db, { from: '2026-06-09', to: '2026-06-09', limit: 1, today: '2026-06-09' });
  assert.equal(week.hrPaceDecouplingPct, -1.5);
  assert.deepEqual(week.sourceActivityIds, ['easy', 'neutral']);
  assert.deepEqual(week.workouts.map(w => w.intent), ['declared_easy', 'unclassified']);
  assert.equal(week.easyPaceSecPerKm, 360);
  assert.equal(week.qualitySessions, null);
  assert.equal(week.sleepHours, null);
  assert.deepEqual([week.daysElapsed, week.isPartialWeek], [2, true]);
  console.log('Recovery provenance and paging, subjective reports, local-day exercise history and empty gym sessions passed.');
} finally {
  await worker.dispose();
}
