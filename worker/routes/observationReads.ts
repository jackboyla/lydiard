import type { D1Database } from '@cloudflare/workers-types';
import { Hono } from 'hono';
import type { Env } from '../env';
import { bad, page, type Row } from '../evidencePage';
import { listRecoveryObservations, recoveryVersions } from '../recoveryObservations';

function observationRow(row: Row): Row {
  const record: Row = {};
  for (const [column, value] of Object.entries(row)) {
    const field = column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    // The original check-in and feedback writers filled unanswered flags with zero.
    if (['illness_suspected', 'pain_altered_gait', 'altered_gait'].includes(column)) {
      record[field] = value === 1 ? true : null;
    } else if (['controlled', 'completed', 'shortened', 'reported_gait_change'].includes(column)) {
      record[field] = value == null ? null : value === 1;
    } else {
      record[field] = value;
    }
  }
  if (record.reportedGaitChange != null) record.alteredGait = record.reportedGaitChange;
  delete record.reportedGaitChange;
  return record;
}

export async function readActivityReport(db: D1Database, id: string) {
  const row = await db.prepare('SELECT * FROM activity_feedback WHERE activity_id=?').bind(id).first<Row>();
  return row ? observationRow(row) : null;
}

async function setsBySession(db: D1Database, sessionIds: string[]) {
  const sets = new Map<string, Row[]>();
  if (!sessionIds.length) return sets;
  const result = await db.prepare(`SELECT id, gym_session_id AS gymSessionId, exercise, set_number AS setNumber,
    weight_kg AS weightKg, reps, distance_m AS distanceM, duration_s AS durationSec, rir, raw_text AS rawText,
    note, source, created_at AS createdAt, updated_at AS updatedAt
    FROM strength_sets WHERE gym_session_id IN (${sessionIds.map(() => '?').join(',')})
    ORDER BY gym_session_id,set_number,created_at,id`).bind(...sessionIds).all<Row & { gymSessionId: string }>();
  for (const row of result.results) {
    const group = sets.get(row.gymSessionId) ?? [];
    group.push(row);
    sets.set(row.gymSessionId, group);
  }
  return sets;
}

export function observationReadRoutes() {
  const app = new Hono<{ Bindings: Env }>();
  app.get('/recovery-observations', listRecoveryObservations);
  app.get('/recovery-observations/:day/versions', recoveryVersions);
  app.get('/daily-checkins', async c => {
    const result = await page(c, { table: 'daily_checkins', select: '*', date: 'day', id: 'day' }, 30);
    return c.json({ records: result.records.map(observationRow), nextCursor: result.nextCursor });
  });
  app.get('/activity-feedback', async c => {
    const dateFiltered = Boolean(c.req.query('from') || c.req.query('to'));
    // Date filters can seek the activity index. An unrestricted history must also
    // include reports whose activity is missing.
    const result = await page(c, {
      table: dateFiltered
        ? 'activities a CROSS JOIN activity_feedback f ON a.id=f.activity_id'
        : 'activity_feedback f LEFT JOIN activities a ON a.id=f.activity_id',
      select: 'f.*,a.start_date,a.start_date_local',
      date: dateFiltered
        ? "coalesce(nullif(a.start_date_local,''),a.start_date)"
        : "coalesce(nullif(a.start_date_local,''),a.start_date,'')",
      id: dateFiltered ? 'a.id' : 'f.activity_id',
      seekDate: dateFiltered,
    }, 30);
    return c.json({ records: result.records.map(observationRow), nextCursor: result.nextCursor });
  });
  app.get('/activities/:id/feedback', async c => {
    const id = c.req.param('id');
    const db = c.env.lydiard;
    const feedback = await readActivityReport(db, id);
    if (!feedback && !(await db.prepare('SELECT 1 FROM activities WHERE id=?').bind(id).first())) {
      return c.json({ error: 'Activity not found.' }, 404);
    }
    return c.json({ feedback });
  });
  app.get('/gym-sessions', async c => {
    const exercise = c.req.query('exercise')?.trim();
    if (exercise === '') bad('Supply an exercise name.');
    const result = await page(c, {
      table: 'gym_sessions g',
      select: `g.id,name,sport_type AS sportType,start_date AS startDate,start_date_local AS startDateLocal,
        duration_s AS durationSec,average_heartrate AS averageHeartRate,calories`,
      date: "coalesce(nullif(start_date_local,''),start_date)", id: 'g.id', seekDate: true,
      where: exercise ? [`EXISTS (SELECT 1 FROM strength_sets s WHERE s.gym_session_id=g.id
        AND trim(s.exercise)=? COLLATE NOCASE)`] : [],
      args: exercise ? [exercise] : [],
    }, 30);
    const sets = await setsBySession(c.env.lydiard, result.records.map(row => String(row.id)));
    return c.json({
      records: result.records.map(row => ({ ...row, sets: sets.get(String(row.id)) ?? [] })),
      nextCursor: result.nextCursor,
    });
  });
  app.get('/gym-sessions/:id/sets', async c => {
    const sessionId = c.req.param('id');
    const db = c.env.lydiard;
    const session = await db.prepare('SELECT 1 FROM gym_sessions WHERE id=?').bind(sessionId).first();
    if (!session) return c.json({ error: 'Gym session not found.' }, 404);
    const sets = await setsBySession(db, [sessionId]);
    return c.json({ sessionId, sets: sets.get(sessionId) ?? [] });
  });
  return app;
}
