import { GAP_PRESERVING_CHART, LEGACY_CHART_WARNING } from '../../src/types';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Env } from '../env';
import { getActivity, getStreams } from '../db';
import { episodeReads, realDay, evidenceObservationRow, getEvidenceFeedback } from '../observations';
import { performanceReads } from '../performance';
import { listActivitySources, readActivitySource } from '../rawSources';
import { recoveryEvidence, recoveryVersions } from '../recoveryEvidence';
import { decouplingEvidence } from '../streams';
import { classifyWorkout, enrichLaps } from '../../src/data/workoutEvidence';
import { activityStreams } from '../forensicStreams';
import { activityIndex, manifest } from '../forensicIndex';
import { weeks } from '../evidenceWeeks';
import { comparableRuns } from '../comparableRuns';
import { bad, numeric, page, range } from '../evidencePage';

export function agentRoutes() {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    const bearer = c.req.header('Authorization');
    const owner = c.req.header('X-Lydiard-Key');
    c.header('Cache-Control', 'private, no-store');
    if (
      !(c.env.AGENT_API_KEY && bearer === 'Bearer ' + c.env.AGENT_API_KEY) &&
      !(c.env.SITE_PASSWORD && owner === c.env.SITE_PASSWORD)
    )
      return c.json({ error: 'Authenticated header required.' }, 401);
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return c.json({ error: 'This API is read-only.' }, 405);
    await next();
  });
  app.onError((e, c) => {
    if (e instanceof HTTPException) return c.json({ error: e.message }, e.status);
    throw e;
  });
  app.route('/performance', performanceReads);
  app.route('/fatigue-episodes', episodeReads());
  app.get('/weeks', weeks);
  app.get('/activities', async (c) => {
    const format = c.req.query('format') ?? 'json';
    if (format !== 'csv' && format !== 'json') bad('Unknown export format.');
    const result = await activityIndex(c);
    if (format === 'json') return c.json(result);
    const columns = [
      'id',
      'name',
      'start_date',
      'start_date_local',
      'sport_type',
      'distance_km',
      'moving_time_s',
      'elapsed_time_s',
      'average_heartrate',
      'max_heartrate',
      'average_speed',
      'average_watts',
      'classification',
      'intent',
      'channels',
      'missingChannels',
      'lapCount',
      'warnings',
    ];
    const cell = (value: unknown) => {
      const text = Array.isArray(value) ? value.join('|') : String(value ?? '');
      return '"' + text.replaceAll('"', '""') + '"';
    };
    if (result.nextCursor) c.header('X-Next-Cursor', result.nextCursor);
    c.header('Content-Type', 'text/csv; charset=utf-8');
    return c.body(
      [
        columns.join(','),
        ...result.records.map((row) => columns.map((col) => cell((row as Record<string, unknown>)[col])).join(',')),
      ].join('\r\n'),
    );
  });
  app.get('/data-quality', async (c) => c.json(await activityIndex(c, true)));
  app.get('/forensic-dataset', manifest);
  app.get('/comparable-runs', comparableRuns);
  app.get('/activities/:id/streams', activityStreams);
  app.get('/activities/:id/sources/:hash', async (c) => {
    const { id, hash } = c.req.param();
    const source = (await listActivitySources(c.env, id)).find((s) => s.sha256 === hash);
    if (!source) return c.json({ error: 'Source not found.' }, 404);
    let chunk: { offset: number; length: number } | undefined;
    const requested = c.req.header('Range');
    if (requested !== undefined) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(requested);
      const offset = match ? Number(match[1]) : NaN;
      const end = match?.[2] ? Math.min(Number(match[2]), source.byteCount - 1) : source.byteCount - 1;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > end || offset >= source.byteCount) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${source.byteCount}`, 'Cache-Control': 'private, no-store' },
        });
      }
      chunk = { offset, length: end - offset + 1 };
    }
    const obj = await readActivitySource(c.env, id, hash, chunk);
    if (!obj) return c.json({ error: 'Archive unavailable.' }, 503);
    return new Response(obj.body, {
      status: chunk ? 206 : 200,
      headers: {
        'Accept-Ranges': 'bytes',
        ...(chunk
          ? { 'Content-Range': `bytes ${chunk.offset}-${chunk.offset + chunk.length - 1}/${source.byteCount}` }
          : {}),

        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'private, no-store',
        'Content-Disposition': `attachment; filename="${hash}.${source.kind === 'fit' ? 'fit' : source.kind === 'garmin-metrics' ? 'ndjson' : 'json'}"`,
        ETag: '"' + hash + '"',
      },
    });
  });
  app.get('/activities/:id/workout', async (c) => {
    const id = c.req.param('id');
    if (!(await getActivity(c.env.lydiard, id))) return c.json({ error: 'Activity not found.' }, 404);
    const streams = (await getStreams(c.env.lydiard, id)) ?? {},
      verified = streams.chartMethod===GAP_PRESERVING_CHART,
      laps = enrichLaps(streams.laps ?? [], verified ? streams : {});
    const classification = classifyWorkout(laps);
    let firstSpeed: number | null = null,
      previousSpeed: number | null = null;
    return c.json({
      activityId: id,
      classification,
      boundarySource: laps.length ? 'recorded' : 'unavailable',
      laps: laps.map((l, i) => {
        const role = classification.roles[i],
          speed = role === 'work' && l.durationSec > 0 ? l.distanceM / l.durationSec : null;
        const changeFromFirstPct = speed && firstSpeed ? 100 * (speed / firstSpeed - 1) : null;
        const changeFromPreviousPct = speed && previousSpeed ? 100 * (speed / previousSpeed - 1) : null;
        if (speed) {
          firstSpeed ??= speed;
          previousSpeed = speed;
        }
        return { ...l, role, changeFromFirstPct, changeFromPreviousPct };
      }),
      chartMethod:streams.chartMethod??null,
      decoupling: decouplingEvidence(streams),
      limitations: [
        ...(!verified && streams.timeSec?.length?[LEGACY_CHART_WARNING]:[]),
        'Timer paused is elapsed minus recorded timer time. Slow movement totals sampled intervals above 0 and up to 2 m/s; this speed range includes walking and slow running. Sampled peaks can miss short spikes.',
        'Elevation and cadence use decimated samples within cumulative recorded elapsed lap times. Net grade uses endpoint elevation change divided by lap distance. Gain/loss include sensor noise.',
      ],
    });
  });
  app.get('/activities/:id/feedback', async (c) =>
    c.json({ feedback: await getEvidenceFeedback(c.env.lydiard, c.req.param('id')) }),
  );
  app.get('/activities/:id', async (c) => {
    const id = c.req.param('id'),
      db = c.env.lydiard;
    const activity = await getActivity(db, id);
    if (!activity) return c.json({ error: 'Activity not found.' }, 404);
    const { summaryPolyline, startLat, startLng, endLat, endLng, decouplingPct, ...summary } = activity;
    const [stored, feedback, sources, intent] = await Promise.all([
      db.prepare('SELECT laps,chart_method FROM activity_streams WHERE activity_id=?').bind(id).first<{ laps: string | null;chart_method:string|null }>(),
      getEvidenceFeedback(db, id),
      listActivitySources(c.env, id),
      db
        .prepare(
          'SELECT p.*, l.match_method FROM planned_activity_links l JOIN planned_sessions p ON p.id=l.planned_session_id WHERE l.activity_id=?',
        )
        .bind(id)
        .all(),
    ]);
    const laps = JSON.parse(stored?.laps ?? '[]');
    return c.json({
      ...summary,
      chartMethod:stored?.chart_method??null,
      summaryProvenance: {
        provider: id.startsWith('garmin-') ? 'Garmin import' : 'see source archive',
        relativeEffort:
          'Provider-specific. Garmin activity training load and Strava suffer score have different meanings.',
        limitations:
          'Legacy summaries can contain import fallbacks. Consult the archived provider summary for original ascent, elapsed time and averages.',
      },
      storedDecoupling: {
        value: decouplingPct ?? null,
        unit: '%',
        method: 'as originally stored; eligibility unverified',
      },
      laps,
      lapDataStatus: laps.length ? 'recorded' : 'unavailable',
      feedback,
      linkedPlans: intent.results,
      sources,
      warnings: [
        ...(stored && stored.chart_method!==GAP_PRESERVING_CHART?[LEGACY_CHART_WARNING]:[]),
        ...(!sources.length ? ['original_archive_unavailable'] : []),
        ...(!laps.length ? ['recorded_laps_missing'] : []),
      ],
      workoutHref: `/api/agent/activities/${encodeURIComponent(id)}/workout`,
      streamsHref: `/api/agent/activities/${encodeURIComponent(id)}/streams`,
    });
  });
  app.get('/daily-recovery/:day/versions', async (c) => {
    const day = c.req.param('day');
    if (!realDay(day)) bad('Invalid day.');
    return c.json(
      await recoveryVersions(c.env.lydiard, day, numeric(c, 'cursor', 0, Number.MAX_SAFE_INTEGER, true) ?? 0),
    );
  });
  app.get('/daily-recovery', async (c) => {
    const { from, to } = range(c);
    const cursor = c.req.query('cursor'),
      limit = numeric(c, 'limit', 1, 31, true) ?? 31;
    if (cursor && !realDay(cursor)) bad('Invalid recovery cursor.');
    const low = [from ?? '0001-01-01', cursor ?? '0001-01-01'].sort()[1];
    const high = to ?? '9999-12-31';
    const db = c.env.lydiard;
    async function nextDay(after: string) {
      const row = await db
        .prepare(
          `SELECT min(day) AS day FROM (
        SELECT min(day) AS day FROM daily_recovery WHERE day BETWEEN ?1 AND ?2
        UNION ALL SELECT min(day) AS day FROM recovery_sources WHERE day BETWEEN ?1 AND ?2)`,
        )
        .bind(after, high)
        .first<{ day: string | null }>();
      return row?.day ?? null;
    }
    const first = await nextDay(low);
    if (!first) return c.json({ records: [], nextCursor: null });
    const last = new Date(Math.min(Date.parse(high), Date.parse(first) + (limit - 1) * 86400000))
      .toISOString()
      .slice(0, 10);
    const records = await recoveryEvidence(db, first, last);
    const nextCursor =
      last < high ? await nextDay(new Date(Date.parse(last) + 86400000).toISOString().slice(0, 10)) : null;
    return c.json({ records, nextCursor });
  });
  app.get('/daily-checkins', async (c) => {
    const p = await page(c, { table: 'daily_checkins', select: '*', date: 'day', id: 'day' });
    return c.json({
      ...p,
      records: p.records.map((r) => evidenceObservationRow(r as Record<string, string | number | null>)),
    });
  });
  app.get('/activity-feedback', async (c) => {
    const p = await page(c, {
      table: 'activities a JOIN activity_feedback f ON a.id=f.activity_id',
      select: 'f.*,a.start_date',
      date: 'a.start_date',
      id: 'a.id',
    });
    return c.json({
      ...p,
      records: p.records.map((r) => evidenceObservationRow(r as Record<string, string | number | null>)),
    });
  });
  app.get('/gym-sessions', async (c) => {
    const p = await page(c, { table: 'gym_sessions', select: '*', date: 'start_date', id: 'id' }, 30);
    const ids = p.records.map((r) => r.id as string);
    const sets = ids.length
      ? (
          await c.env.lydiard
            .prepare(
              `SELECT * FROM strength_sets WHERE gym_session_id IN (${ids.map(() => '?').join(',')}) ORDER BY gym_session_id,set_number,created_at,id`,
            )
            .bind(...ids)
            .all()
        ).results
      : [];
    return c.json({
      ...p,
      records: p.records.map((row) => ({ ...row, sets: sets.filter((s) => s.gym_session_id === row.id) })),
    });
  });
  app.get('/planned-sessions', async (c) =>
    c.json(await page(c, { table: 'planned_sessions', select: '*', date: 'planned_date', id: 'id' })),
  );
  app.get('/critical-power', async (c) =>
    c.json(
      await page(c, {
        table: 'critical_power_history',
        select: 'id,effective_from,critical_power_watts,source,device,algorithm,supporting_activity_ids,notes',
        date: 'effective_from',
        id: 'id',
        where: ["source!='platform_estimate'"],
      }),
    ),
  );
  app.get('/archived-decisions', async (c) =>
    c.json(await page(c, { table: 'coach_decisions', select: '*', date: 'as_of', id: 'id' })),
  );
  app.get('/plan-days', async (c) =>
    c.json(await page(c, { table: 'training_plan_days', select: '*', date: 'plan_date', id: 'plan_date' })),
  );
  app.get('/goals', async (c) =>
    c.json({
      profile: await c.env.lydiard
        .prepare(
          'SELECT primary_goal,secondary_goal,goal_5k_seconds,goal_10k_seconds,target_race_date,constraints_json,updated_at FROM coach_profile WHERE id=1',
        )
        .first(),
      provenance:
        'Stored coaching profile. Historical schema supplied default goals; explicit confirmation is unknown.',
    }),
  );
  app.all('*', (c) => c.json({ error: 'Unknown evidence endpoint.' }, 404));
  return app;
}
