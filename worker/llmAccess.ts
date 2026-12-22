import type { D1Database } from '@cloudflare/workers-types';
import type { BestEffortDistance, WeeklyRunBlock } from '../src/types';
import { computeBestEfforts, computeRecentBestEfforts } from './bestEfforts';
import { getAthlete, getCounts, getDateRange, getWeeklyFeatures } from './db';
import { recoveryReadCtes } from './recoveryQuery';

export const LLM_ANALYSIS_INSTRUCTIONS = [
  'You are inspecting real, recorded training data from Lydiard (Garmin/Strava runs, Fitbit/device recovery, daily check-ins, diary notes, and gym sessions).',
  '1. Always cite exact dates and activity IDs for material findings.',
  '2. Distinguish device measurements (HR, pace, power, cadence, sleep, HRV), athlete notes/check-ins, and your own interpretation.',
  '3. Null or missing fields mean unknown — never assume a missing check-in means no pain or normal fatigue.',
  '4. Before making claims about workout intervals, pacing drift, or reps, inspect the activity detail, recorded laps, and (when needed) time-series streams.',
  '5. Note partial weeks (days elapsed) before comparing weekly totals to full Monday–Sunday weeks.',
].join('\n');

interface CompactActivityRow {
  id: string;
  name: string | null;
  sportType: string | null;
  startDate: string;
  startDateLocal: string | null;
  distanceKm: number | null;
  movingTimeSec: number | null;
  elapsedTimeSec: number | null;
  averageHeartRate: number | null;
  maxHeartRate: number | null;
  averageCadenceSpm: number | null;
  elevationGainM: number | null;
  averageWatts: number | null;
  relativeEffort: number | null;
  decouplingPct: number | null;
  hasStreams: number;
  note: string | null;
  declaredWorkoutType: string | null;
  perceivedEffort: number | null;
  sessionFeel: string | null;
  painDuring: number | null;
  painAfter: number | null;
  painLocation: string | null;
}

interface CompactRecoveryRow {
  day: string;
  source: string;
  sleepDurationMin: number | null;
  hrvRmssdMs: number | null;
  restingHrBpm: number | null;
  respiratoryRate: number | null;
  skinTempDeltaC: number | null;
  spo2Avg: number | null;
  sleepScore: number | null;
  readinessScore: number | null;
}

interface CompactCheckinRow {
  day: string;
  source: string;
  legFreshness: number | null;
  energy: number | null;
  painLevel: number | null;
  painLocation: string | null;
  motivation: number | null;
  sleepQuality: number | null;
  illnessSuspected: number | null;
  note: string | null;
}

interface CompactDayNoteRow {
  day: string;
  plannedText: string;
  notes: string;
}

interface CompactGymRow {
  id: string;
  name: string | null;
  sportType: string | null;
  startDate: string;
  startDateLocal: string | null;
  durationSec: number | null;
  averageHeartRate: number | null;
  calories: number | null;
}

interface CompactStrengthSetRow {
  gymSessionId: string;
  exercise: string;
  setNumber: number | null;
  weightKg: number | null;
  reps: number | null;
  distanceM: number | null;
  durationSec: number | null;
  rir: number | null;
  rawText: string | null;
  note: string | null;
}

export interface YearlyRollup {
  year: string;
  activities: number;
  runningActivities: number;
  totalDistanceKm: number;
  totalDurationHours: number;
  longestRunKm: number;
  avgHeartRate: number | null;
}

export interface HistoryBundle {
  generatedAt: string;
  mode: 'brief' | 'full';
  range: { from: string | null; to: string | null; days: number | null };
  athlete: { name: string | null };
  totals: {
    activities: number;
    streamedActivities: number;
    weeks: number;
    gymSessions: number;
    recoveryNights: number;
    checkins: number;
    dayNotes: number;
    firstActivityDate: string | null;
    lastActivityDate: string | null;
  };
  yearlySummary: YearlyRollup[];
  allTimeBestEfforts: BestEffortDistance[];
  recentBestEfforts: Awaited<ReturnType<typeof computeRecentBestEfforts>> | null;
  weeks: WeeklyRunBlock[];
  activities: Array<Omit<CompactActivityRow, 'hasStreams'> & { hasStreams: boolean; localDay: string; paceSecPerKm: number | null }>;
  recovery: CompactRecoveryRow[];
  checkins: CompactCheckinRow[];
  dayNotes: CompactDayNoteRow[];
  gymSessions: Array<CompactGymRow & { localDay: string; sets: CompactStrengthSetRow[] }>;
  endpoints: Record<string, string>;
  instructions: string;
}

function cleanTsv(value: string | null | undefined, maxLen = 280): string {
  if (!value) return '';
  const cleaned = value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function fmtNum(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '';
  return digits === 0 ? String(Math.round(value)) : value.toFixed(digits);
}

function fmtDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function fmtPace(secPerKm: number | null | undefined): string {
  if (secPerKm == null || !Number.isFinite(secPerKm) || secPerKm <= 0 || secPerKm > 3600) return '';
  const rounded = Math.round(secPerKm);
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  return `${m}:${String(s).padStart(2, '0')}/km`;
}

function computePaceSecPerKm(distanceKm: number | null, movingTimeSec: number | null): number | null {
  if (!distanceKm || !movingTimeSec || distanceKm <= 0.05 || movingTimeSec <= 0) return null;
  const pace = movingTimeSec / distanceKm;
  return Number.isFinite(pace) && pace >= 60 && pace <= 3600 ? Math.round(pace) : null;
}

function isRunningSport(sport: string | null): boolean {
  if (!sport) return true;
  return /run|jog/i.test(sport);
}

function addDays(isoDate: string, delta: number): string {
  const ts = Date.parse(`${isoDate}T00:00:00Z`) + delta * 86_400_000;
  return new Date(ts).toISOString().slice(0, 10);
}

function buildEndpoints(origin: string): Record<string, string> {
  return {
    llmsTxt: `${origin}/llms.txt`,
    mcp: `${origin}/mcp`,
    openApi: `${origin}/openapi.json`,
    index: `${origin}/api/agent`,
    brief: `${origin}/api/agent/brief`,
    fullHistory: `${origin}/api/agent/full-history`,
    bestEfforts: `${origin}/api/agent/best-efforts`,
    dataCoverage: `${origin}/api/agent/data-coverage?from=YYYY-MM-DD&to=YYYY-MM-DD`,
    activityHistory: `${origin}/api/agent/activities/history?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=100`,
    activityDetail: `${origin}/api/agent/activities/{id}`,
    activityLaps: `${origin}/api/agent/activities/{id}/laps`,
    activityStreams: `${origin}/api/agent/activities/{id}/streams?resolution=downsampled`,
    weeks: `${origin}/api/agent/weeks?from=YYYY-MM-DD&to=YYYY-MM-DD`,
    recovery: `${origin}/api/agent/recovery-observations?from=YYYY-MM-DD&to=YYYY-MM-DD`,
    checkins: `${origin}/api/agent/daily-checkins?from=YYYY-MM-DD&to=YYYY-MM-DD`,
    feedback: `${origin}/api/agent/activity-feedback?from=YYYY-MM-DD&to=YYYY-MM-DD`,
    gym: `${origin}/api/agent/gym-sessions?from=YYYY-MM-DD&to=YYYY-MM-DD`,
  };
}

export function buildLlmsTxt(origin: string): string {
  return `# Lydiard — Running & Training History API

Lydiard is a personal running diary backed by Garmin Connect, Fitbit recovery observations, daily subjective check-ins, diary notes, and gym strength logs.

## Authentication

All private endpoints under \`${origin}/api/agent/*\` and \`${origin}/mcp\` require an API key:
- **Preferred (HTTP header):** \`Authorization: Bearer <API_KEY>\`
- **Query parameter (for URL-only fetchers):** append \`?key=<API_KEY>\` (or \`&key=<API_KEY>\`)

Read-only share keys (\`lyd_ro_...\`) grant read-only access to the entire training history and cannot modify notes, plans, or trigger syncs.

## Fastest ways to inspect the training history

### 1. MCP (Model Context Protocol — Streamable HTTP)
- Endpoint: \`POST ${origin}/mcp\`
- Header: \`Authorization: Bearer <API_KEY>\`
- Tools: \`get_training_brief\`, \`get_full_history\`, \`get_best_efforts\`, \`get_data_coverage\`, \`get_activity_history\`, \`get_activity_detail\`, \`get_activity_laps\`, \`get_activity_streams\`, \`get_weeks\`, \`get_recovery_observations\`, \`get_daily_checkins\`, \`get_activity_feedback\`, \`get_gym_sessions\`.

### 2. Single-fetch full history or coaching brief (REST)
- **Entire history (all years, all runs, weekly rollups, personal bests, recovery, check-ins, diary notes, gym):**
  \`GET ${origin}/api/agent/full-history\` (default Markdown; add \`?format=json\` for JSON, or \`?from=YYYY-MM-DD&to=YYYY-MM-DD\` to bound dates)
- **Quick overview + recent 90 days (plus all-year rollups & all-time PBs):**
  \`GET ${origin}/api/agent/brief\` (supports \`?days=90\` from 7–365 and \`?format=markdown|json\`)
- **Dataset index & counts:**
  \`GET ${origin}/api/agent\`
- **Personal bests & distance progression:**
  \`GET ${origin}/api/agent/best-efforts\` (optional \`?from=YYYY-MM-DD&to=YYYY-MM-DD\` or \`?distance=5K\`)

### 3. Deep-dive endpoints (paginated & raw sensor data)
- \`GET ${origin}/api/agent/data-coverage?from=YYYY-MM-DD&to=YYYY-MM-DD\` (1–31 inclusive days)
- \`GET ${origin}/api/agent/activities/history?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=100\` (follow \`nextCursor\` until null)
- \`GET ${origin}/api/agent/activities/{id}\` — full summary, athlete note, feedback, device laps, and source archives
- \`GET ${origin}/api/agent/activities/{id}/laps\` — device-recorded laps with cumulative elapsed time and distance boundaries
- \`GET ${origin}/api/agent/activities/{id}/streams?resolution=downsampled|raw&channels=...&startSec=...&endSec=...\` — time-series samples
- \`GET ${origin}/api/agent/weeks?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=52\` — local Monday–Sunday running weeks
- \`GET ${origin}/api/agent/recovery-observations?from=YYYY-MM-DD&to=YYYY-MM-DD\` — nightly sleep/HRV/RHR with provenance
- \`GET ${origin}/api/agent/recovery-observations/{day}/versions\` — provider source versions when readings disagree
- \`GET ${origin}/api/agent/daily-checkins?from=YYYY-MM-DD&to=YYYY-MM-DD\` — daily subjective check-ins
- \`GET ${origin}/api/agent/activity-feedback?from=YYYY-MM-DD&to=YYYY-MM-DD\` — athlete post-run notes and reports
- \`GET ${origin}/api/agent/gym-sessions?from=YYYY-MM-DD&to=YYYY-MM-DD\` — strength sessions and sets
- OpenAPI 3.1 schema: \`${origin}/openapi.json\`

## Analysis rules

${LLM_ANALYSIS_INSTRUCTIONS}
`;
}

export async function buildDatasetOverview(db: D1Database, origin: string, scope: 'read' | 'full') {
  const [athlete, counts, range, extra] = await Promise.all([
    getAthlete(db),
    getCounts(db),
    getDateRange(db),
    db
      .prepare(
        `SELECT
          (SELECT count(*) FROM gym_sessions) AS gymSessions,
          (SELECT count(*) FROM (SELECT day FROM daily_recovery UNION SELECT day FROM recovery_sources)) AS recoveryNights,
          (SELECT count(*) FROM daily_checkins) AS checkins,
          (SELECT count(*) FROM training_plan_days WHERE notes != '' OR planned_text != '') AS dayNotes`,
      )
      .first<{ gymSessions: number; recoveryNights: number; checkins: number; dayNotes: number }>(),
  ]);
  const name = [athlete?.firstname, athlete?.lastname].filter(Boolean).join(' ').trim() || null;
  return {
    generatedAt: new Date().toISOString(),
    scope,
    athlete: { name },
    totals: {
      activities: counts.activities,
      streamedActivities: counts.streamed,
      weeks: counts.weeks,
      gymSessions: extra?.gymSessions ?? 0,
      recoveryNights: extra?.recoveryNights ?? 0,
      checkins: extra?.checkins ?? 0,
      dayNotes: extra?.dayNotes ?? 0,
      firstActivityDate: range.first,
      lastActivityDate: range.last,
    },
    endpoints: buildEndpoints(origin),
    instructions: LLM_ANALYSIS_INSTRUCTIONS,
  };
}

async function loadYearlyRollups(db: D1Database): Promise<YearlyRollup[]> {
  const { results } = await db
    .prepare(
      `SELECT
        substr(coalesce(nullif(start_date_local,''), start_date), 1, 4) AS year,
        count(*) AS activities,
        sum(CASE WHEN sport_type LIKE '%run%' OR sport_type LIKE '%jog%' THEN 1 ELSE 0 END) AS runningActivities,
        coalesce(sum(CASE WHEN sport_type LIKE '%run%' OR sport_type LIKE '%jog%' THEN distance_km ELSE 0 END), 0) AS totalDistanceKm,
        coalesce(sum(CASE WHEN sport_type LIKE '%run%' OR sport_type LIKE '%jog%' THEN moving_time_s ELSE 0 END), 0) / 3600.0 AS totalDurationHours,
        coalesce(max(CASE WHEN sport_type LIKE '%run%' OR sport_type LIKE '%jog%' THEN distance_km ELSE 0 END), 0) AS longestRunKm,
        avg(CASE WHEN (sport_type LIKE '%run%' OR sport_type LIKE '%jog%') AND average_heartrate > 0 THEN average_heartrate END) AS avgHeartRate
      FROM activities
      GROUP BY year
      ORDER BY year DESC`,
    )
    .all<YearlyRollup>();
  return results.map((row) => ({
    year: String(row.year),
    activities: Number(row.activities ?? 0),
    runningActivities: Number(row.runningActivities ?? 0),
    totalDistanceKm: Math.round(Number(row.totalDistanceKm ?? 0) * 10) / 10,
    totalDurationHours: Math.round(Number(row.totalDurationHours ?? 0) * 10) / 10,
    longestRunKm: Math.round(Number(row.longestRunKm ?? 0) * 10) / 10,
    avgHeartRate: row.avgHeartRate != null ? Math.round(Number(row.avgHeartRate)) : null,
  }));
}

export async function buildHistoryBundle(
  db: D1Database,
  origin: string,
  opts: { mode: 'brief' | 'full'; from?: string | null; to?: string | null; days?: number },
): Promise<HistoryBundle> {
  const today = new Date().toISOString().slice(0, 10);
  const days = opts.mode === 'brief' ? Math.min(365, Math.max(7, opts.days ?? 90)) : null;
  const fromDate = opts.from ?? (days != null ? addDays(today, -(days - 1)) : null);
  const toDate = opts.to ?? null;

  const actClauses: string[] = [];
  const actBinds: string[] = [];
  if (fromDate) {
    actBinds.push(fromDate);
    actClauses.push(`substr(coalesce(nullif(a.start_date_local,''), a.start_date), 1, 10) >= ?${actBinds.length}`);
  }
  if (toDate) {
    actBinds.push(toDate);
    actClauses.push(`substr(coalesce(nullif(a.start_date_local,''), a.start_date), 1, 10) <= ?${actBinds.length}`);
  }
  const actWhere = actClauses.length ? `WHERE ${actClauses.join(' AND ')}` : '';

  const recFrom = fromDate ?? '0001-01-01';
  const recTo = toDate ?? '9999-12-31';

  const gymClauses: string[] = [];
  const gymBinds: string[] = [];
  if (fromDate) {
    gymBinds.push(fromDate);
    gymClauses.push(`substr(coalesce(nullif(start_date_local,''), start_date), 1, 10) >= ?${gymBinds.length}`);
  }
  if (toDate) {
    gymBinds.push(toDate);
    gymClauses.push(`substr(coalesce(nullif(start_date_local,''), start_date), 1, 10) <= ?${gymBinds.length}`);
  }
  const gymWhere = gymClauses.length ? `WHERE ${gymClauses.join(' AND ')}` : '';

  const [
    overview,
    yearlySummary,
    allTimeBestEfforts,
    recentBestEfforts,
    weeksRaw,
    activitiesRes,
    recoveryRes,
    checkinsRes,
    dayNotesRes,
    gymRes,
    setsRes,
  ] = await Promise.all([
    buildDatasetOverview(db, origin, 'read'),
    loadYearlyRollups(db),
    computeBestEfforts(
      db,
      (fromDate || toDate) && opts.mode === 'full'
        ? {
            from: fromDate ? `${fromDate}T00:00:00` : undefined,
            to: toDate ? `${toDate}T23:59:59.999Z` : undefined,
          }
        : {},
    ),
    computeRecentBestEfforts(db),
    getWeeklyFeatures(db, {
      from: opts.mode === 'full' && fromDate ? addDays(fromDate, -6) : undefined,
      to: opts.mode === 'full' && toDate ? toDate : undefined,
    }),
    db
      .prepare(
        `SELECT a.id, a.name, a.sport_type AS sportType, a.start_date AS startDate,
           a.start_date_local AS startDateLocal, a.distance_km AS distanceKm,
           a.moving_time_s AS movingTimeSec, a.elapsed_time_s AS elapsedTimeSec,
           a.average_heartrate AS averageHeartRate, a.max_heartrate AS maxHeartRate,
           a.average_cadence_spm AS averageCadenceSpm, a.elevation_gain_m AS elevationGainM,
           a.average_watts AS averageWatts, a.relative_effort AS relativeEffort,
           a.decoupling_pct AS decouplingPct, a.has_streams AS hasStreams,
           NULLIF(f.note, '') AS note, f.declared_workout_type AS declaredWorkoutType,
           f.perceived_effort AS perceivedEffort, f.session_feel AS sessionFeel,
           f.pain_during AS painDuring, f.pain_after AS painAfter, f.pain_location AS painLocation
         FROM activities a
         LEFT JOIN activity_feedback f ON f.activity_id = a.id
         ${actWhere}
         ORDER BY a.start_date DESC, a.id DESC`,
      )
      .bind(...actBinds)
      .all<CompactActivityRow>(),
    db
      .prepare(
        `WITH ${recoveryReadCtes('day BETWEEN ?1 AND ?2')}
         SELECT day, source, sleepDurationMin, hrvRmssdMs, restingHrBpm, respiratoryRate,
           skinTempDeltaC, spo2Avg, sleepScore, readinessScore
         FROM current_recovery
         ORDER BY day DESC, source ASC`,
      )
      .bind(recFrom, recTo)
      .all<CompactRecoveryRow>(),
    db
      .prepare(
        `SELECT day, source, leg_freshness AS legFreshness, energy, pain_level AS painLevel,
           pain_location AS painLocation, motivation, sleep_quality AS sleepQuality,
           illness_suspected AS illnessSuspected, note
         FROM daily_checkins
         WHERE day BETWEEN ?1 AND ?2
         ORDER BY day DESC`,
      )
      .bind(recFrom, recTo)
      .all<CompactCheckinRow>(),
    db
      .prepare(
        `SELECT plan_date AS day, planned_text AS plannedText, notes
         FROM training_plan_days
         WHERE (notes != '' OR planned_text != '') AND plan_date BETWEEN ?1 AND ?2
         ORDER BY plan_date DESC`,
      )
      .bind(recFrom, recTo)
      .all<CompactDayNoteRow>(),
    db
      .prepare(
        `SELECT id, name, sport_type AS sportType, start_date AS startDate,
           start_date_local AS startDateLocal, duration_s AS durationSec,
           average_heartrate AS averageHeartRate, calories
         FROM gym_sessions
         ${gymWhere}
         ORDER BY start_date DESC, id DESC`,
      )
      .bind(...gymBinds)
      .all<CompactGymRow>(),
    db
      .prepare(
        `SELECT gym_session_id AS gymSessionId, exercise, set_number AS setNumber,
           weight_kg AS weightKg, reps, distance_m AS distanceM, duration_s AS durationSec,
           rir, raw_text AS rawText, note
         FROM strength_sets
         ORDER BY gym_session_id, set_number, created_at, id`,
      )
      .all<CompactStrengthSetRow>(),
  ]);

  const setsBySession = new Map<string, CompactStrengthSetRow[]>();
  for (const row of setsRes.results ?? []) {
    const list = setsBySession.get(row.gymSessionId) ?? [];
    list.push(row);
    setsBySession.set(row.gymSessionId, list);
  }

  const weeks = opts.mode === 'brief' ? [...weeksRaw].reverse().slice(0, 16) : [...weeksRaw].reverse();
  const activities = (activitiesRes.results ?? []).map((row) => {
    const localDay = (row.startDateLocal || row.startDate).slice(0, 10);
    return {
      ...row,
      hasStreams: row.hasStreams === 1,
      localDay,
      paceSecPerKm: isRunningSport(row.sportType) ? computePaceSecPerKm(row.distanceKm, row.movingTimeSec) : null,
    };
  });
  const gymSessions = (gymRes.results ?? []).map((row) => ({
    ...row,
    localDay: (row.startDateLocal || row.startDate).slice(0, 10),
    sets: setsBySession.get(row.id) ?? [],
  }));

  return {
    generatedAt: overview.generatedAt,
    mode: opts.mode,
    range: { from: fromDate, to: toDate, days },
    athlete: overview.athlete,
    totals: overview.totals,
    yearlySummary,
    allTimeBestEfforts,
    recentBestEfforts,
    weeks,
    activities,
    recovery: recoveryRes.results ?? [],
    checkins: checkinsRes.results ?? [],
    dayNotes: dayNotesRes.results ?? [],
    gymSessions,
    endpoints: overview.endpoints,
    instructions: LLM_ANALYSIS_INSTRUCTIONS,
  };
}

function summarizeGymSets(sets: CompactStrengthSetRow[]): string {
  if (!sets.length) return '';
  const parts: string[] = [];
  for (const s of sets) {
    const bits: string[] = [];
    if (s.reps != null) bits.push(`${s.reps}r`);
    if (s.weightKg != null) bits.push(`${s.weightKg}kg`);
    if (s.distanceM != null) bits.push(`${s.distanceM}m`);
    if (s.durationSec != null) bits.push(`${s.durationSec}s`);
    if (s.rir != null) bits.push(`RIR${s.rir}`);
    const detail = bits.length ? bits.join(' ') : cleanTsv(s.rawText, 60);
    parts.push(detail ? `${cleanTsv(s.exercise, 40)} (${detail})` : cleanTsv(s.exercise, 40));
  }
  return parts.join('; ');
}

export function renderHistoryMarkdown(bundle: HistoryBundle): string {
  const lines: string[] = [];
  const title = bundle.mode === 'full' ? 'Lydiard — Complete Training History' : 'Lydiard — Training Brief';
  lines.push(`# ${title}`);
  lines.push('');
  lines.push(`- Generated: ${bundle.generatedAt}`);
  if (bundle.athlete.name) lines.push(`- Athlete: ${bundle.athlete.name}`);
  lines.push(
    `- Full dataset span: ${bundle.totals.firstActivityDate?.slice(0, 10) ?? 'n/a'} to ${bundle.totals.lastActivityDate?.slice(0, 10) ?? 'n/a'} (${bundle.totals.activities} activities, ${bundle.totals.streamedActivities} with sensor streams, ${bundle.totals.weeks} weeks, ${bundle.totals.gymSessions} gym sessions, ${bundle.totals.recoveryNights} recovery nights, ${bundle.totals.checkins} check-ins, ${bundle.totals.dayNotes} day notes)`,
  );
  if (bundle.mode === 'brief') {
    lines.push(
      `- This brief includes all-year rollups, all-time + 30/60/90-day personal bests, the last ${bundle.weeks.length} weeks, and detailed records from ${bundle.range.from ?? 'start'} onward. For every activity across all years in one call, fetch \`${bundle.endpoints.fullHistory}\`.`,
    );
  } else if (bundle.range.from || bundle.range.to) {
    lines.push(`- Filtered window: ${bundle.range.from ?? 'earliest'} to ${bundle.range.to ?? 'latest'} (${bundle.activities.length} activities in window).`);
  }
  lines.push('');

  lines.push('## Analysis Guidelines');
  lines.push(bundle.instructions);
  lines.push('');

  lines.push('## Yearly Running Totals (all years)');
  lines.push('```tsv');
  lines.push('year\truns\tkm\thours\tlongest_km\tavg_hr');
  for (const y of bundle.yearlySummary) {
    lines.push([y.year, y.runningActivities, fmtNum(y.totalDistanceKm), fmtNum(y.totalDurationHours), fmtNum(y.longestRunKm), fmtNum(y.avgHeartRate, 0)].join('\t'));
  }
  lines.push('```');
  lines.push('');

  lines.push('## Personal Bests (All-Time)');
  lines.push('```tsv');
  lines.push('distance\ttime\tpace\tdate\tactivity_id\tactivity_name\tsource');
  for (const group of bundle.allTimeBestEfforts) {
    const top = group.efforts[0];
    if (!top) continue;
    lines.push(
      [
        group.label,
        fmtDuration(top.seconds),
        fmtPace(top.paceSecPerKm),
        (top.startDateLocal || top.startDate).slice(0, 10),
        top.activityId,
        cleanTsv(top.activityName, 80),
        top.source,
      ].join('\t'),
    );
  }
  lines.push('```');
  lines.push('');

  if (bundle.recentBestEfforts) {
    lines.push('## Recent Best Efforts (30 / 60 / 90 days)');
    lines.push('```tsv');
    lines.push('window_days\tdistance\ttime\tpace\tdate\tactivity_id');
    for (const win of bundle.recentBestEfforts.windows) {
      for (const group of win.distances) {
        const top = group.efforts[0];
        if (!top) continue;
        lines.push(
          [
            win.days,
            group.label,
            fmtDuration(top.seconds),
            fmtPace(top.paceSecPerKm),
            (top.startDateLocal || top.startDate).slice(0, 10),
            top.activityId,
          ].join('\t'),
        );
      }
    }
    lines.push('```');
    lines.push('');
  }

  lines.push(`## Weekly Totals (${bundle.weeks.length} weeks, newest first)`);
  lines.push('```tsv');
  lines.push('week_start\tkm\thours\tlong_km\teasy_pace\tthresh_pace\tavg_cadence\tdecoupling_pct\thrv_ms\tsleep_h\tload');
  for (const w of bundle.weeks) {
    lines.push(
      [
        w.weekStart,
        fmtNum(w.distanceKm),
        fmtNum(w.durationHours),
        fmtNum(w.longRunKm),
        fmtPace(w.easyPaceSecPerKm),
        fmtPace(w.thresholdPaceSecPerKm),
        fmtNum(w.cadenceSpm, 0),
        fmtNum(w.hrPaceDecouplingPct),
        fmtNum(w.hrvMs, 0),
        fmtNum(w.sleepHours),
        fmtNum(w.trainingLoad, 0),
      ].join('\t'),
    );
  }
  lines.push('```');
  lines.push('');

  lines.push(`## Activities (${bundle.activities.length}, newest first)`);
  lines.push('```tsv');
  lines.push('date\tid\tsport\tname\tkm\ttime\tpace\tavg_hr\tmax_hr\twatts\tcadence\telev_m\tstreams\tintent\trpe\tfeel\tpain\tnote');
  for (const a of bundle.activities) {
    const pain =
      a.painDuring != null || a.painAfter != null || a.painLocation
        ? `${a.painDuring ?? '-'}/${a.painAfter ?? '-'}${a.painLocation ? ` ${cleanTsv(a.painLocation, 40)}` : ''}`
        : '';
    lines.push(
      [
        a.localDay,
        a.id,
        cleanTsv(a.sportType, 24),
        cleanTsv(a.name, 70),
        fmtNum(a.distanceKm, 2),
        fmtDuration(a.movingTimeSec),
        fmtPace(a.paceSecPerKm),
        fmtNum(a.averageHeartRate, 0),
        fmtNum(a.maxHeartRate, 0),
        fmtNum(a.averageWatts, 0),
        fmtNum(a.averageCadenceSpm, 0),
        fmtNum(a.elevationGainM, 0),
        a.hasStreams ? '1' : '0',
        cleanTsv(a.declaredWorkoutType, 24),
        fmtNum(a.perceivedEffort, 0),
        cleanTsv(a.sessionFeel, 20),
        pain,
        cleanTsv(a.note, 200),
      ].join('\t'),
    );
  }
  lines.push('```');
  lines.push('');

  if (bundle.recovery.length) {
    lines.push(`## Overnight Recovery (${bundle.recovery.length} nights, newest first)`);
    lines.push('```tsv');
    lines.push('day\tsource\tsleep_h\thrv_ms\trhr_bpm\tresp_rate\ttemp_delta_c\tspo2\tsleep_score\treadiness');
    for (const r of bundle.recovery) {
      lines.push(
        [
          r.day,
          cleanTsv(r.source, 24),
          r.sleepDurationMin != null ? (r.sleepDurationMin / 60).toFixed(2) : '',
          fmtNum(r.hrvRmssdMs, 1),
          fmtNum(r.restingHrBpm, 0),
          fmtNum(r.respiratoryRate, 1),
          fmtNum(r.skinTempDeltaC, 2),
          fmtNum(r.spo2Avg, 1),
          fmtNum(r.sleepScore, 0),
          fmtNum(r.readinessScore, 0),
        ].join('\t'),
      );
    }
    lines.push('```');
    lines.push('');
  }

  if (bundle.checkins.length) {
    lines.push(`## Daily Check-ins (${bundle.checkins.length}, newest first)`);
    lines.push('```tsv');
    lines.push('day\tlegs\tenergy\tpain\tpain_loc\tmotivation\tsleep_q\tillness\tnote');
    for (const c of bundle.checkins) {
      lines.push(
        [
          c.day,
          fmtNum(c.legFreshness, 0),
          fmtNum(c.energy, 0),
          fmtNum(c.painLevel, 0),
          cleanTsv(c.painLocation, 40),
          fmtNum(c.motivation, 0),
          fmtNum(c.sleepQuality, 0),
          c.illnessSuspected === 1 ? 'yes' : '',
          cleanTsv(c.note, 200),
        ].join('\t'),
      );
    }
    lines.push('```');
    lines.push('');
  }

  if (bundle.dayNotes.length) {
    lines.push(`## Diary & Plan Day Notes (${bundle.dayNotes.length}, newest first)`);
    lines.push('```tsv');
    lines.push('day\tplanned\tnote');
    for (const d of bundle.dayNotes) {
      lines.push([d.day, cleanTsv(d.plannedText, 120), cleanTsv(d.notes, 240)].join('\t'));
    }
    lines.push('```');
    lines.push('');
  }

  if (bundle.gymSessions.length) {
    lines.push(`## Gym & Strength Sessions (${bundle.gymSessions.length}, newest first)`);
    lines.push('```tsv');
    lines.push('date\tid\tname\tduration\tavg_hr\tsets');
    for (const g of bundle.gymSessions) {
      lines.push(
        [
          g.localDay,
          g.id,
          cleanTsv(g.name, 60),
          fmtDuration(g.durationSec),
          fmtNum(g.averageHeartRate, 0),
          summarizeGymSets(g.sets),
        ].join('\t'),
      );
    }
    lines.push('```');
    lines.push('');
  }

  lines.push('## Drill-Down Endpoints');
  lines.push('Use the same API key via `Authorization: Bearer <KEY>` or `?key=<KEY>` to inspect individual workouts:');
  lines.push(`- Activity detail + laps + feedback: \`${bundle.endpoints.activityDetail}\``);
  lines.push(`- Activity laps with boundaries: \`${bundle.endpoints.activityLaps}\``);
  lines.push(`- Activity streams (downsampled or raw): \`${bundle.endpoints.activityStreams}\``);
  lines.push(`- Distance progression (e.g. 5K): \`${bundle.endpoints.bestEfforts}?distance=5K\``);
  lines.push(`- Full API guide: \`${bundle.endpoints.llmsTxt}\``);
  lines.push('');

  return lines.join('\n');
}
