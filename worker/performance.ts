import { Hono } from 'hono';
import type { PowerPeak } from '../src/analysis/recordedPower';
import { listActivitySources, readActivitySource } from './rawSources';
import { lines } from './forensicStreams';
import { page } from './evidencePage';
import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from './env';
import {
  BAKKEN_SOURCE,
  calculateVDOT,
  prescriptionFromVDOT,
  raceDistances,
  type PerformanceResult,
} from '../src/analysis/bakken';

const columns =
  'id, day, distance_m AS distanceM, seconds, source, activity_id AS activityId, confirmed_at AS confirmedAt';
export const performanceReads = new Hono<{ Bindings: Env }>();
performanceReads.get('/history', async (c) => {
  const distance = c.req.query('distanceM');
  if (distance && !raceDistances.some((d) => d === Number(distance)))
    return c.json({ error: 'Unsupported distance.' }, 400);
  const { records, nextCursor } = await page(c, {
    table: 'verified_performances',
    select: columns,
    date: 'day',
    id: 'id',
    where: distance ? ['distance_m=?'] : [],
    args: distance ? [Number(distance)] : [],
  });
  return c.json({ results: records, nextCursor });
});
performanceReads.get('/golden-zone', async (c) => {
  const anchor = await c.env.lydiard
    .prepare(
      `SELECT ${columns} FROM verified_performances WHERE id = (SELECT performance_id FROM golden_zone_anchor WHERE singleton = 1)`,
    )
    .first<PerformanceResult>();
  const vdot = anchor && calculateVDOT(anchor.distanceM, anchor.seconds);
  const seconds = Number(c.env.GOLDEN_ZONE_5K_CANDIDATE_SECONDS);
  const candidate =
    seconds > 0 && calculateVDOT(5000, seconds) ? { distanceM: 5000, seconds, verified: false } : null;
  return c.json({
    anchor,
    candidate,
    prescription: vdot ? prescriptionFromVDOT(vdot) : null,
    formula:
      'Daniels race VDOT, 88% VO2 pace, then duration-specific pace multipliers (0.99–1.01, 1.01–1.03, 1.03–1.06, 1.06–1.09).',
    reference: BAKKEN_SOURCE,
  });
});

function recordedCandidate(db: D1Database, activityId: string, distanceM: number) {
  return db
    .prepare(
      `SELECT substr(coalesce(nullif(a.start_date_local,''), a.start_date),1,10) AS day, e.seconds, a.name,
      e.segment_start_sec AS startSec, e.segment_end_sec AS endSec
      FROM activity_best_efforts e JOIN activities a ON a.id=e.activity_id
      WHERE e.activity_id=? AND e.distance_km=? AND e.source='stream'
      AND e.segment_start_sec >= 0 AND e.segment_end_sec > e.segment_start_sec
      AND NOT EXISTS (SELECT 1 FROM best_effort_rejections r WHERE r.activity_id=e.activity_id AND r.distance_label=e.distance_label)`,
    )
    .bind(activityId, distanceM / 1000)
    .first<{ day: string; seconds: number; name: string; startSec: number; endSec: number }>();
}
performanceReads.get('/power-peaks/:id', async (c) => {
  const id = c.req.param('id');
  const source = (await listActivitySources(c.env, id)).find((s) => s.kind === 'garmin-metrics');
  if (!source) return c.json({ peaks: [], source: null, reason: 'Original samples unavailable.' });
  const obj = await readActivitySource(c.env, id, source.sha256);
  if (!obj) return c.json({ error: 'Archived source object unavailable.' }, 503);
  const records = lines(obj.body);
  try {
    const first = await records.next();
    if (first.done) return c.json({ error: 'Empty archived source.' }, 422);
    const header = JSON.parse(first.value.line) as {
      powerDuration?: { method: string; channel: { name: string; units: string } | null; peaks: PowerPeak[] };
    };
    const summary = header.powerDuration;
    if (summary?.method !== 'original-1hz-v1')
      return c.json({
        peaks: [],
        source,
        reason: 'Original archive predates indexed power peaks. Reimport to calculate them.',
      });
    return c.json({
      peaks: summary.peaks,
      source,
      channel: summary.channel,
      method: summary.method,
      sensor: 'unverified',
    });
  } finally {
    await records.return(undefined);
  }
});
export const performanceRoutes = new Hono<{ Bindings: Env }>();
performanceRoutes.route('/', performanceReads);
performanceRoutes.get('/candidate', async (c) => {
  const id = c.req.query('activityId'),
    distance = Number(c.req.query('distanceM'));
  if (!id?.startsWith('garmin-') || !raceDistances.some((d) => d === distance))
    return c.json({ error: 'Choose a recorded Garmin activity and race distance.' }, 400);
  return c.json({ candidate: await recordedCandidate(c.env.lydiard, id, distance) });
});
performanceRoutes.post('/results', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || body.confirmed !== true || !raceDistances.some((value) => value === body.distanceM))
    return c.json({ error: 'Confirm the performance and choose a supported race distance.' }, 400);
  const db = c.env.lydiard;
  let { day, seconds, source } = body;
  let activityId: string | null = null;
  if (body.activityId !== undefined) {
    if (typeof body.activityId !== 'string' || !body.activityId.startsWith('garmin-'))
      return c.json({ error: 'Choose a recorded Garmin activity.' }, 400);
    const effort = await recordedCandidate(db, body.activityId, body.distanceM);
    if (!effort)
      return c.json({ error: 'No eligible recorded effort at this distance in that activity.' }, 400);
    if (effort.seconds !== body.seconds || effort.startSec !== body.startSec || effort.endSec !== body.endSec)
      return c.json({ error: 'The recorded segment has changed. Check its time and boundaries again.' }, 409);
    activityId = body.activityId;
    day = effort.day;
    seconds = effort.seconds;
    source = `Garmin · ${effort.name} · ${effort.startSec}–${effort.endSec} s`;
  }
  if (
    typeof day !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(Date.parse(day)) ||
    new Date(day).toISOString().slice(0, 10) !== day ||
    day > new Date().toISOString().slice(0, 10) ||
    typeof seconds !== 'number' ||
    !calculateVDOT(body.distanceM, seconds) ||
    typeof source !== 'string' ||
    !source.trim() ||
    source.length > 500
  )
    return c.json({ error: 'Enter the race date, finish time and a source.' }, 400);
  const id = crypto.randomUUID();
  await db
    .prepare(
      'INSERT INTO verified_performances (id, day, distance_m, seconds, source, activity_id, confirmed_at) VALUES (?,?,?,?,?,?,?)',
    )
    .bind(id, day, body.distanceM, seconds, source.trim(), activityId, new Date().toISOString())
    .run();
  return c.json({ id }, 201);
});
performanceRoutes.put('/anchor', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (typeof body?.id !== 'string') return c.json({ error: 'Choose a verified performance.' }, 400);
  const result = await c.env.lydiard
    .prepare(
      `INSERT INTO golden_zone_anchor (singleton,performance_id)
    SELECT 1,id FROM verified_performances WHERE id=? ON CONFLICT(singleton) DO UPDATE SET performance_id=excluded.performance_id`,
    )
    .bind(body.id)
    .run();
  if (!result.meta.changes) return c.json({ error: 'Performance not found.' }, 404);
  return c.json({ id: body.id });
});
