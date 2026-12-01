import type { D1Database } from '@cloudflare/workers-types';
import type { ActivityLap, WeeklyRunBlock } from '../src/types';
import { monday, summarizeRuns } from '../src/data/weeklyEvidence';
import { recoveryReadCtes } from './recoveryQuery';

const daySql = "substr(coalesce(nullif(start_date_local,''),start_date),1,10)";
const localWeekSql = `date(${daySql},'-6 days','weekday 1')`;
const runningSql = "(sport_type LIKE '%run%' OR sport_type LIKE '%jog%')";

function dayOffset(day: string, offset: number) {
  return new Date(Date.parse(day) + offset * 86400000).toISOString().slice(0, 10);
}

interface RecoveryWeek {
  week: string;
  source: string;
  hrvMs: number | null;
  sleepHours: number | null;
  hrvDays: number;
  sleepDays: number;
}

async function recoveryWeeks(db: D1Database, first: string, endDay: string) {
  const { results } = await db.prepare(`
    WITH ${recoveryReadCtes('day BETWEEN ?1 AND ?2')}
    SELECT date(day,'-6 days','weekday 1') AS week, source,
      avg(hrvRmssdMs) AS hrvMs, avg(sleepDurationMin) / 60.0 AS sleepHours,
      count(hrvRmssdMs) AS hrvDays, count(sleepDurationMin) AS sleepDays
    FROM current_recovery WHERE hrvRmssdMs IS NOT NULL OR sleepDurationMin IS NOT NULL
    GROUP BY week, source ORDER BY week,source
  `).bind(first, endDay).all<RecoveryWeek>();
  const byWeek = new Map<string, RecoveryWeek[]>();
  for (const record of results) {
    const nights = byWeek.get(record.week) ?? [];
    nights.push(record);
    byWeek.set(record.week, nights);
  }
  return byWeek;
}

function weeklyRecovery(groups: RecoveryWeek[]) {
  const hrv = groups.filter(g => g.hrvDays);
  const sleep = groups.filter(g => g.sleepDays);
  return {
    hrvMs: hrv.length === 1 ? hrv[0].hrvMs : null,
    sleepHours: sleep.length === 1 ? sleep[0].sleepHours : null,
    recoveryBySource: groups.map(({ week, ...source }) => source),
  };
}

/** Cached load/pace models remain usable. Correct legacy fields from their source rows on read. */
export async function correctStoredWeeks(db: D1Database, weeks: WeeklyRunBlock[]): Promise<WeeklyRunBlock[]> {
  if (!weeks.length) return weeks;
  const first = weeks[0].weekStart;
  const last = weeks[weeks.length - 1].weekStart;
  const endDay = dayOffset(last, 6);
  const recoveries = await recoveryWeeks(db, first, endDay);
  return weeks.map(week => {
    const recovery = weeklyRecovery(recoveries.get(week.weekStart) ?? []);
    const hrPaceDecouplingPct = week.paceBasis ? week.hrPaceDecouplingPct : null;
    return {
      ...week,
      ...recovery,
      qualitySessions: week.paceBasis ? week.qualitySessions : null,
      easyHeartRate: week.paceBasis && week.dataCompleteness?.heartRate ? week.easyHeartRate : null,
      paceBasis: 'Summary pace estimate from selected lower-HR or slower runs. HR is unconstrained.',
      hrPaceDecouplingPct,
      dataCompleteness: {
        heartRate: week.dataCompleteness?.heartRate ?? false,
        cadence: week.dataCompleteness?.cadence ?? false,
        streams: hrPaceDecouplingPct !== null,
        recovery: recovery.recoveryBySource.length > 0,
      },
      notes: week.notes?.filter(note => note !== 'Recovery unavailable' || !recovery.recoveryBySource.length),
    };
  });
}

interface RunRow {
  id: string;
  localDay: string;
  name: string | null;
  movingTimeSec: number | null;
  distanceKm: number | null;
  elevationGainM: number | null;
  decouplingPct: number | null;
  lapsJson: string | null;
  declaredWorkoutType: string | null;
  averageHeartRate: number | null;
  averageCadenceSpm: number | null;
}

export async function recordedWeeks(db: D1Database, opts: {
  from?: string; to?: string; cursor?: string; limit: number; today: string;
}) {
  let lower = opts.from ? monday(opts.from) : '0001';
  if (opts.cursor) {
    const nextWeek = dayOffset(opts.cursor, 7);
    if (nextWeek > lower) lower = nextWeek;
  }
  const { results: keys } = await db.prepare(`
    SELECT DISTINCT ${localWeekSql} AS week FROM activities
    WHERE ${runningSql} AND ${localWeekSql} BETWEEN ? AND ?
    ORDER BY week LIMIT ?
  `).bind(lower, opts.to ? monday(opts.to) : '9999', opts.limit + 1)
    .all<{ week: string }>();
  const weeks = keys.slice(0, opts.limit).map(key => key.week);
  if (!weeks.length) return { weeks: [], nextCursor: null };
  const first = weeks[0], last = weeks[weeks.length - 1], endDay = dayOffset(last, 6);
  const [runs, recovery, checkins, cached] = await Promise.all([
    db.prepare(`
      SELECT a.id, a.name, ${daySql} AS localDay, a.moving_time_s AS movingTimeSec,
        a.distance_km AS distanceKm, a.elevation_gain_m AS elevationGainM, a.average_heartrate AS averageHeartRate,
        a.average_cadence_spm AS averageCadenceSpm,
        a.decoupling_pct AS decouplingPct, s.laps AS lapsJson, f.declared_workout_type AS declaredWorkoutType
      FROM activities a LEFT JOIN activity_streams s ON s.activity_id=a.id
      LEFT JOIN activity_feedback f ON f.activity_id=a.id
      WHERE ${localWeekSql} BETWEEN ? AND ? AND ${runningSql} ORDER BY ${localWeekSql},a.start_date,a.id
    `).bind(first, last).all<RunRow>(),
    recoveryWeeks(db, first, endDay),
    db.prepare('SELECT day FROM daily_checkins WHERE day BETWEEN ? AND ? ORDER BY day')
      .bind(first, endDay).all<{ day: string }>(),
    db.prepare('SELECT week_start AS week,data FROM weekly_features WHERE week_start BETWEEN ? AND ?')
      .bind(first, last).all<{ week: string; data: string }>(),
  ]);
  const models = new Map(cached.results.map(row => [row.week, JSON.parse(row.data) as WeeklyRunBlock]));
  const grouped = new Map<string, Array<RunRow & { laps?: ActivityLap[] }>>();
  for (const run of runs.results) {
    const key = monday(run.localDay);
    const group = grouped.get(key) ?? [];
    group.push({ ...run, laps: run.lapsJson ? JSON.parse(run.lapsJson) : undefined });
    grouped.set(key, group);
  }
  return {
    weeks: weeks.map(weekStart => {
      const group = grouped.get(weekStart)!;
      const summary = summarizeRuns(group);
      const nights = weeklyRecovery(recovery.get(weekStart) ?? []);
      const reportedDays = checkins.results.filter(c => monday(c.day) === weekStart).map(c => c.day);
      const daysElapsed = Math.min(7, Math.max(0, 1 + (Date.parse(opts.today) - Date.parse(weekStart)) / 86400000));
      const cachedWeek = models.get(weekStart);
      const easy = group.filter((r, i) => summary.workouts[i].intent === 'declared_easy' && r.averageHeartRate != null && (r.movingTimeSec ?? 0) > 0);
      const easySeconds = easy.reduce((n, r) => n + r.movingTimeSec!, 0);
      const cadence = group.filter(r => (r.averageCadenceSpm ?? 0) > 0 && (r.movingTimeSec ?? 0) > 0);
      const cadenceSeconds = cadence.reduce((n, r) => n + r.movingTimeSec!, 0);
      return {
        ...cachedWeek,
        modelProvenance: cachedWeek ? {
          fields: ['trainingLoad', 'acuteLoad', 'chronicLoad', 'acRatio', 'thresholdPaceSecPerKm', 'strideLengthCm'],
          source: 'Cached weekly estimates. Older imports assigned workouts to weeks by UTC start time.',
        } : null,
        cadenceSpm: cadenceSeconds ? cadence.reduce((n, r) => n + r.averageCadenceSpm! * r.movingTimeSec!, 0) / cadenceSeconds : null,
        cadenceActivityIds: cadence.map(r => r.id),
        id: weekStart, weekStart, weekEnd: dayOffset(weekStart, 6), year: Number(weekStart.slice(0, 4)),
        ...summary, ...nights,
        easyHeartRate: easySeconds ? easy.reduce((n, r) => n + r.averageHeartRate! * r.movingTimeSec!, 0) / easySeconds : null,
        dataCompleteness: {
          heartRate: group.some(r => r.averageHeartRate != null), cadence: cadence.length > 0,
          recovery: nights.recoveryBySource.length > 0, streams: summary.decouplingActivityIds.length > 0,
        },
        notes: [],
        daysElapsed, isPartialWeek: opts.today <= dayOffset(weekStart, 6),
        checkinDays: reportedDays, checkinCount: reportedDays.length,
      };
    }),
    nextCursor: keys.length > weeks.length ? last : null,
  };
}
