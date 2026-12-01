import { Hono, type Context } from 'hono';
import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from './env';

type App = { Bindings: Env };
type Row = Record<string, string | number | null>;
type Rule = 'text' | 'bool' | readonly [number, number];
type Fields = Record<string, readonly [string, Rule]>;
const five = [1, 5] as const;
const checkinFields: Fields = {
  precedingActivityId: ['preceding_activity_id', 'text'],
  energy: ['energy', five],
  generalFatigue: ['general_fatigue', five],
  legFreshness: ['leg_freshness', five],
  motivation: ['motivation', five],
  painLevel: ['pain_level', [0, 3]],
  muscleSoreness: ['muscle_soreness', five],
  stairHeaviness: ['stair_heaviness', five],
  lifeStress: ['life_stress', five],
  sleepQuality: ['sleep_quality', five],
  painLocation: ['pain_location', 'text'],
  illnessSymptoms: ['illness_symptoms', 'text'],
  note: ['note', 'text'],
};
const feedbackFields: Fields = {
  declaredWorkoutType: ['declared_workout_type', 'text'],
  perceivedEffort: ['perceived_effort', [1, 10]],
  painAfter: ['pain_after', [0, 10]],
  controlled: ['controlled', 'bool'],
  completed: ['completed', 'bool'],
  shortened: ['shortened', 'bool'],
  alteredGait: ['reported_gait_change', 'bool'],
  muscleSoreness: ['muscle_soreness', five],
  generalFatigue: ['general_fatigue', five],
  legHeaviness: ['leg_heaviness', five],
  modificationReason: ['modification_reason', 'text'],
  painLocation: ['pain_location', 'text'],
  note: ['note', 'text'],
};

export function realDay(day: unknown): day is string {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

function readRow(row: Row) {
  const values: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(row)) {
    const key = column.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
    if (['illness_suspected', 'pain_altered_gait', 'altered_gait'].includes(column)) {
      values[key] = value === 1 ? true : null;
    } else if (['controlled', 'completed', 'shortened', 'reported_gait_change'].includes(column)) {
      values[key] = value === null ? null : value === 1;
    } else values[key] = value;
  }
  if (values.reportedGaitChange != null) values.alteredGait = values.reportedGaitChange;
  delete values.reportedGaitChange;
  return values;
}

export async function getEvidenceCheckins(db: D1Database, from: string, to: string) {
  const { results } = await db
    .prepare('SELECT * FROM daily_checkins WHERE day BETWEEN ? AND ? ORDER BY day')
    .bind(from, to)
    .all<Row>();
  return results.map(readRow);
}
export async function getEvidenceFeedback(db: D1Database, activityId: string) {
  const row = await db
    .prepare('SELECT * FROM activity_feedback WHERE activity_id=?')
    .bind(activityId)
    .first<Row>();
  return row ? readRow(row) : null;
}
export { readRow as evidenceObservationRow };

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Dynamic column names come exclusively from the two fixed field maps. Updating
// only supplied columns lets two forms save different observations independently.
async function saveReport(c: Context<App>, kind: 'checkin' | 'feedback') {
  const input: unknown = await c.req.json().catch(() => null);
  if (!object(input)) return c.json({ error: 'Expected a JSON object.' }, 400);
  const isDay = kind === 'checkin';
  const id = isDay ? input.day : c.req.param('id');
  if (typeof id !== 'string' || (isDay && !realDay(id)))
    return c.json({ error: 'Invalid date or activity ID.' }, 400);
  const table = isDay ? 'daily_checkins' : 'activity_feedback';
  const fields = isDay ? checkinFields : feedbackFields;
  const columns: string[] = [];
  const values: (string | number | null)[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (isDay && key === 'day') continue;
    if (!Object.hasOwn(fields, key)) return c.json({ error: `Unknown field: ${key}` }, 400);
    const [column, rule] = fields[key];
    let stored: string | number | null = null;
    if (value !== null) {
      if (rule === 'text' && typeof value === 'string' && value.length <= 16000) stored = value;
      else if (rule === 'bool' && typeof value === 'boolean') stored = Number(value);
      else if (
        Array.isArray(rule) &&
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= rule[0] &&
        value <= rule[1]
      )
        stored = value;
      else return c.json({ error: `Invalid value for ${key}.` }, 400);
    }
    columns.push(column);
    values.push(key === 'note' ? (stored ?? '') : stored);
  }
  if (!columns.length) return c.json({ error: 'Supply at least one observation.' }, 400);
  const db = c.env.lydiard;
  if (!isDay && !(await db.prepare('SELECT id FROM activities WHERE id=?').bind(id).first()))
    return c.json({ error: 'Activity not found.' }, 404);
  if (
    input.declaredWorkoutType != null &&
    ![
      'easy_continuous',
      'recovery_run',
      'easy_with_strides',
      'steady_continuous',
      'threshold_intervals',
      'high_intensity_intervals',
      'hill_sprints',
      'hill_repetitions',
      'race',
      'time_trial',
      'mixed',
    ].includes(String(input.declaredWorkoutType))
  ) {
    return c.json({ error: 'Unknown declared workout type.' }, 400);
  }
  if (
    typeof input.precedingActivityId === 'string' &&
    !(await db
      .prepare(
        "SELECT id FROM activities WHERE id=? AND substr(coalesce(nullif(start_date_local,''),start_date),1,10)<=?",
      )
      .bind(input.precedingActivityId, id)
      .first())
  ) {
    return c.json({ error: 'Select an activity on or before the check-in date.' }, 400);
  }
  if (isDay) {
    columns.push('source');
    values.push('platform');
  }
  const idColumn = isDay ? 'day' : 'activity_id';
  const now = new Date().toISOString();
  const updates = columns.map((col) => `${col}=excluded.${col}`);
  const result = await db
    .prepare(
      `INSERT INTO ${table} (${idColumn},created_at,updated_at,${columns.join(',')})
    VALUES (?,?,?,${columns.map(() => '?').join(',')})
    ON CONFLICT(${idColumn}) DO UPDATE SET ${updates.join(',')},updated_at=excluded.updated_at,version=${table}.version+1 RETURNING *`,
    )
    .bind(id, now, now, ...values)
    .first<Row>();
  return c.json({ [kind]: readRow(result!) }, isDay ? 201 : 200);
}

interface EpisodeRow {
  id: string;
  onset_day: string;
  payload_json: string;
  created_at: string;
  updated_at: string;
}
function episode(row: EpisodeRow) {
  return {
    ...JSON.parse(row.payload_json),
    id: row.id,
    onsetDay: row.onset_day,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function episodeReads() {
  const app = new Hono<App>();
  app.get('/', async (c) => {
    const from = c.req.query('from') ?? '0001-01-01',
      to = c.req.query('to') ?? '9999-12-31';
    const after = c.req.query('cursor') ?? '';
    if (
      !realDay(from) ||
      !realDay(to) ||
      to < from ||
      (after && !/^\d{4}-\d{2}-\d{2}\/[\da-f-]{36}$/i.test(after))
    )
      return c.json({ error: 'Invalid date range or cursor.' }, 400);
    const [day, id] = after.split('/');
    const { results } = await c.env.lydiard
      .prepare(
        'SELECT * FROM fatigue_episodes WHERE onset_day BETWEEN ? AND ? AND (onset_day,id)>(?,?) ORDER BY onset_day,id LIMIT 101',
      )
      .bind(from, to, day ?? '', id ?? '')
      .all<EpisodeRow>();
    const last = results[99];
    return c.json({
      episodes: results.slice(0, 100).map(episode),
      nextCursor: results.length > 100 ? `${last.onset_day}/${last.id}` : null,
    });
  });
  return app;
}

export function observationRoutes() {
  const app = new Hono<App>();
  app.route('/fatigue-episodes', episodeReads());
  app.post('/fatigue-episodes', async (c) => {
    const input: unknown = await c.req.json().catch(() => null);
    if (!object(input) || !realDay(input.onsetDay) || typeof input.symptoms !== 'string' || !input.symptoms.trim())
      return c.json({ error: 'Supply an onset day and symptoms.' }, 400);
    const id = input.id ?? crypto.randomUUID();
    if (typeof id !== 'string' || !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id))
      return c.json({ error: 'Invalid episode ID.' }, 400);
    const details: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      if (['id', 'onsetDay'].includes(key) || value === null) continue;
      if (
        key === 'priorActivityIds' &&
        Array.isArray(value) &&
        value.length <= 100 &&
        value.every((v) => typeof v === 'string' && v.length <= 128)
      )
        details[key] = value;
      else if (
        ['trainingToleranceDay', 'normalFunctionDay'].includes(key) &&
        realDay(value) &&
        value >= input.onsetDay
      )
        details[key] = value;
      else if (
        ['symptoms', 'severity', 'trainingChanges', 'course', 'recurrence'].includes(key) &&
        typeof value === 'string' &&
        value.length <= 16000
      )
        details[key] = value;
      else return c.json({ error: `Invalid episode field: ${key}` }, 400);
    }
    const now = new Date().toISOString();
    const row = await c.env.lydiard
      .prepare(
        'INSERT INTO fatigue_episodes(id,onset_day,payload_json,created_at,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET onset_day=excluded.onset_day,payload_json=excluded.payload_json,updated_at=excluded.updated_at RETURNING *',
      )
      .bind(id, input.onsetDay, JSON.stringify(details), now, now)
      .first<EpisodeRow>();
    return c.json({ episode: episode(row!) }, 201);
  });
  app.post('/checkins', (c) => saveReport(c, 'checkin'));
  app.get('/checkins', async (c) => {
    const from = c.req.query('from') ?? '0001-01-01',
      to = c.req.query('to') ?? '9999-12-31';
    if (!realDay(from) || !realDay(to) || to < from) return c.json({ error: 'Invalid dates.' }, 400);
    return c.json({ checkins: await getEvidenceCheckins(c.env.lydiard, from, to) });
  });
  app.get('/activities/:id/feedback', async (c) =>
    c.json({ feedback: await getEvidenceFeedback(c.env.lydiard, c.req.param('id')) }),
  );
  app.patch('/activities/:id/feedback', (c) => saveReport(c, 'feedback'));
  return app;
}
