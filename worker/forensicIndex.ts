import { GAP_PRESERVING_CHART } from '../src/types';
import { classifyWorkout } from '../src/data/workoutEvidence';
import type { ActivityLap } from '../src/types';
import { bad, numeric, page, range, type EvidenceContext } from './evidencePage';
import { channelColumns } from './forensicStreams';

const streamFlags = Object.entries(channelColumns)
  .map(
    ([name, col]) =>
      `(s.${col} IS NOT NULL AND json_array_length(s.${col})>0 AND json_array_length(s.${col})=json_array_length(s.time_s) AND EXISTS (SELECT 1 FROM json_each(s.${col}) WHERE type IN ('integer','real'))) AS has_${name}`,
  )
  .join(',');
export async function activityIndex(c: EvidenceContext, quality = false) {
  const where: string[] = [],
    args: (string | number)[] = [];
  const fields = {
    minDurationSec: ['a.moving_time_s', '>='],
    maxDurationSec: ['a.moving_time_s', '<='],
    minDistanceKm: ['a.distance_km', '>='],
    maxDistanceKm: ['a.distance_km', '<='],
    minHr: ['a.average_heartrate', '>='],
    maxHr: ['a.average_heartrate', '<='],
    minWatts: ['a.average_watts', '>='],
    maxWatts: ['a.average_watts', '<='],
  };
  for (const [key, [col, op]] of Object.entries(fields)) {
    const n = numeric(c, key, 0, 1e8);
    if (n !== null) {
      where.push(`${col} ${op} ?`);
      args.push(n);
    }
  }
  if (c.req.query('type')) {
    where.push('a.sport_type=?');
    args.push(c.req.query('type')!);
  }
  const intent = c.req.query('intent');
  if (intent) {
    where.push('f.declared_workout_type=?');
    args.push(intent);
  }
  const sensor = c.req.query('sensor'),
    classification = c.req.query('classification');
  if (sensor && !Object.hasOwn(channelColumns, sensor)) bad('Invalid sensor.');
  if (classification && !['structured_intervals', 'strides', 'unclassified'].includes(classification))
    bad('Invalid lap classification. Hill confirmation requires workout detail.');
  const result = await page(
    c,
    {
      table:
        'activities a LEFT JOIN activity_streams s ON a.id=s.activity_id LEFT JOIN activity_feedback f ON a.id=f.activity_id',
      date: 'a.start_date',
      id: 'a.id',
      where,
      args,
      select: `a.id,a.name,a.start_date,a.start_date_local,a.sport_type,a.distance_km,a.moving_time_s,a.elapsed_time_s,
    a.average_heartrate,a.max_heartrate,a.average_speed,a.average_cadence_spm,a.elevation_gain_m,a.average_watts,s.chart_method AS chartMethod,f.declared_workout_type AS intent,s.laps,${streamFlags}`,
    },
    50,
  );
  const records = result.records.flatMap((row) => {
    const laps = JSON.parse(String(row.laps ?? '[]')) as ActivityLap[];
    const structure = classifyWorkout(laps).classification;
    const channels = Object.keys(channelColumns).filter((k) => row['has_' + k] === 1);
    const missingChannels = Object.keys(channelColumns).filter((k) => !channels.includes(k));
    for (const k of Object.keys(channelColumns)) delete row['has_' + k];
    delete row.laps;
    if ((sensor && !channels.includes(sensor)) || (classification && classification !== structure)) return [];
    return [
      {
        ...row,
        classification: structure,
        channels,
        missingChannels,
        lapCount: laps.length,
        warnings: [
          ...(String(row.id).startsWith('garmin-') && row.chartMethod!==GAP_PRESERVING_CHART?['legacy_summary_may_include_import_defaults']:[]),
          ...(channels.length && row.chartMethod!==GAP_PRESERVING_CHART?['legacy_chart_gap_handling_unverified']:[]),
          ...(!laps.length ? ['recorded_laps_missing'] : []),
          ...(channels.length ? [] : ['aligned_display_channels_missing']),
        ],
      },
    ];
  });
  const sync = quality
    ? await c.env.lydiard.prepare('SELECT last_sync_at,last_error FROM sync_state WHERE id=1').first()
    : undefined;
  const feeds = quality
    ? (await c.env.lydiard.prepare('SELECT source,status,observed_at,run_url FROM feed_status ORDER BY source').all())
        .results
    : undefined;
  const dates = new URLSearchParams();
  for (const key of ['from', 'to']) {
    const value = c.req.query(key);
    if (value) dates.set(key, value);
  }
  return {
    recoveryQualityHref: quality ? '/api/agent/daily-recovery?' + dates.toString() : undefined,
    records,
    nextCursor: result.nextCursor,
    sync,
    feeds,
    channelCounts: Object.fromEntries(
      Object.keys(channelColumns).map((k) => [k, records.filter((r) => r.channels.includes(k)).length]),
    ),
  };
}

export const collections = [
  ['activities', 'activities', 'start_date'],
  ['gym-sessions', 'gym_sessions', 'start_date'],
  ['daily-checkins', 'daily_checkins', 'day'],
  ['daily-recovery', '(SELECT day,source FROM daily_recovery UNION SELECT day,source FROM recovery_sources)', 'day'],
  ['activity-feedback', 'activity_feedback f JOIN activities a ON a.id=f.activity_id', 'a.start_date'],
  ['fatigue-episodes', 'fatigue_episodes', 'onset_day'],
] as const;
export async function manifest(c: EvidenceContext) {
  const { from, to } = range(c);
  if (!from || !to) bad('Supply from and to for the dataset manifest.');
  const upper = to + '\uffff';
  const statements = collections.map(([name, table, col]) => {
    if (name === 'daily-recovery')
      return c.env.lydiard
        .prepare(
          `SELECT COUNT(*) AS n FROM (
      SELECT day,source FROM daily_recovery WHERE day>=?1 AND day<?2 UNION
      SELECT day,source FROM recovery_sources WHERE day>=?1 AND day<?2)`,
        )
        .bind(from, upper);
    return c.env.lydiard.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${col}>=? AND ${col}<?`).bind(from, upper);
  });
  const provenance = c.env.lydiard
    .prepare(
      `SELECT s.kind,COUNT(*) AS versionCount,COUNT(DISTINCT a.id) AS activityCount FROM activities a JOIN activity_sources s ON s.activity_id=a.id WHERE a.start_date>=? AND a.start_date<? GROUP BY s.kind`,
    )
    .bind(from, upper);
  const laps = c.env.lydiard
    .prepare(
      `SELECT coalesce(sum(json_array_length(s.laps)),0) AS lapCount,
    count(CASE WHEN json_array_length(s.laps)>0 THEN 1 END) AS activitiesWithLaps
    FROM activities a JOIN activity_streams s ON a.id=s.activity_id WHERE a.start_date>=? AND a.start_date<?`,
    )
    .bind(from, upper);
  const counts = await c.env.lydiard.batch([...statements, provenance, laps]);
  return c.json({
    asOf: new Date().toISOString(),
    version: 'evidence-v1',
    range: { from, to },
    timezone: {
      activities: 'UTC start time',
      subjective: 'recorded local calendar date',
      recovery: 'source wake date',
    },
    consistency: 'Counts share one D1 read transaction. Linked pages are live reads; a later import can change them.',
    collections: collections.map(([key], i) => ({
      name: key,
      count: (counts[i].results[0] as { n: number }).n,
      href: `/api/agent/${key}?from=${from}&to=${to}`,
    })),
    archivedSourceCounts: counts[statements.length].results,
    recordedLaps: counts[statements.length + 1].results[0],
    qualityHref: `/api/agent/data-quality?from=${from}&to=${to}`,
    provenance:
      'Activity detail lists stored source versions and SHA-256 digests. Source and field-level coverage are attached to individual records.',
  });
}
