import { Hono } from 'hono';
import type { ActivityLap, ActivityStreams, SourceActivitySummary, GymSession, RecoveryObservation } from '../../src/types';
import type { Env } from '../env';
import {
  getActivitiesByLocalDateRange,
  getActivity,
  getStreams,
  getDateRange,
  getTrainingPlanDays,
  importTrainingPlanDays,
  upsertActivities,
  saveStreams,
  updateSyncState,
  saveActivityLaps,
  upsertDailyRecoveries,
  upsertGymSessions,
  type TrainingPlanImportInput,
} from '../db';
import { matchPlanActualDurations } from '../../src/data/planMatching';
import { computeDecoupling } from '../streams';
import { saveActivitySource, storeSource } from '../rawSources';

interface IngestActivity {
  summary: SourceActivitySummary;
  streams?: ActivityStreams;
}

interface IngestPayload {
  source?: string;
  replace?: boolean;
  activities?: IngestActivity[];
}

interface GymIngestPayload {
  source?: string;
  replace?: boolean;
  sessions?: GymSession[];
}

interface RecoveryIngestPayload {
  source?: string;
  replace?: boolean;
  records?: RecoveryObservation[];
}

interface LapIngestPayload {
  activities?: Array<{
    activityId: string;
    laps: ActivityLap[];
  }>;
}

interface PlanIngestPayload {
  source?: unknown;
  overwrite?: unknown;
  dryRun?: unknown;
  requireActualMatches?: unknown;
  days?: unknown;
}

interface PlanMatchReport {
  date: string;
  expectedActivities: number;
  candidateActivities: number;
  matchedActivities: number;
  matched: boolean;
  maxDeltaMinutes: number | null;
}

export function ingestRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.use('*', async (c, next) => {
    const expected = c.env.INGEST_API_KEY;
    const header = c.req.header('Authorization') ?? '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (expected && bearer === expected) return next();
    const sourcePath = /^\/api\/ingest\/activities\/(garmin-\d+)\/sources\/(?:fit|garmin-metrics)$/.exec(c.req.path);
    if (c.req.method === 'PUT' && sourcePath && c.env.ARCHIVE_API_KEY && bearer === c.env.ARCHIVE_API_KEY) {
      const known = await c.env.lydiard.prepare('SELECT 1 FROM activities WHERE id=?').bind(sourcePath[1]).first();
      if (!known) return c.json({ error: 'Activity not found.' }, 404);
      return next();
    }
    return c.json({ error: 'An authorized import credential is required.' }, 401);
  });

  app.put('/activities/:id/sources/:kind', async (c) => {
    const {id, kind} = c.req.param();
    if (!/^garmin-\d+$/.test(id) || (kind !== 'garmin-metrics' && kind !== 'fit')) {
      return c.json({error: 'Unsupported source kind or activity ID.'}, 400);
    }
    const hash = c.req.header('X-Content-SHA256');
    if (!hash || !/^[0-9a-f]{64}$/.test(hash) || !c.req.raw.body || c.req.header('Content-Length') === '0') {
      return c.json({error: 'An original file and its SHA-256 digest are required.'}, 400);
    }
    return c.json({sha256: await storeSource(c.env, id, kind, hash, c.req.raw.body)});
  });

  app.post('/activities', async (c) => {
    let payload: IngestPayload;
    try {
      payload = (await c.req.json()) as IngestPayload;
    } catch {
      return c.json({ error: 'Request body must be JSON.' }, 400);
    }

    const activities = payload.activities ?? [];
    if (activities.length === 0) {
      return c.json({ error: 'No activities provided.' }, 400);
    }

    const summaries: SourceActivitySummary[] = [];
    for (const activity of activities) {
      const error = validateSummary(activity.summary);
      if (error) {
        return c.json({ error }, 400);
      }
      summaries.push({
        ...activity.summary,
        hasStreams: Boolean(activity.streams?.timeSec?.length || activity.streams?.latlng?.length),
      });
    }

    if (payload.replace) {
      return c.json({ error: 'Activity imports only support non-destructive upserts.' }, 400);
    }

    for (const activity of activities) {
      // Preserve the last chart and summary even when only a cropped export is reimported.
      const id = activity.summary.id;
      const previous = await getActivity(c.env.lydiard, id);
      if (previous) {
        const { activityNote: _privateNote, ...summary } = previous;
        await saveActivitySource(c.env, id, 'previous-activity', JSON.stringify({
          summary, streams: await getStreams(c.env.lydiard, id),
        }));
      }
      if (!id.startsWith('garmin-') || payload.source !== 'garmin-health-data') {
        await saveActivitySource(c.env, id, 'ingest-activity', JSON.stringify(activity));
      }
    }
    await upsertActivities(c.env.lydiard, summaries, payload.source === 'garmin-health-data');

    let streamsSaved = 0;
    for (const activity of activities) {
      if (!activity.streams?.timeSec?.length && activity.streams?.laps?.length) {
        await saveActivityLaps(c.env.lydiard, activity.summary.id, activity.streams.laps);
      } else if (activity.streams?.timeSec?.length) {
        await saveStreams(c.env.lydiard, activity.summary.id, activity.streams, computeDecoupling(activity.streams));
        streamsSaved += 1;
      }
    }

    return c.json({
      ok: true,
      source: payload.source ?? 'external',
      replace: Boolean(payload.replace),
      upserted: summaries.length,
      streamsSaved,
      finishedAt: new Date().toISOString(),
    });
  });

  app.post('/finish', async (c) => {
    const range = await getDateRange(c.env.lydiard);
    const result = { source: 'garmin-health-data', finishedAt: new Date().toISOString() };
    await updateSyncState(c.env.lydiard, {
      last_sync_at: result.finishedAt,
      last_activity_date: range.last ?? undefined,
      last_result: JSON.stringify(result),
      last_error: null,
    });

    return c.json({ ok: true, ...result });
  });

  // Historical device laps can be backfilled without replacing summaries or
  // high-resolution streams. The activity must already exist (enforced by D1).
  app.post('/laps', async (c) => {
    let payload: LapIngestPayload;
    try {
      payload = (await c.req.json()) as LapIngestPayload;
    } catch {
      return c.json({ error: 'Request body must be JSON.' }, 400);
    }

    const activities = payload.activities ?? [];
    if (activities.length === 0 || activities.length > 100) {
      return c.json({ error: 'Provide between 1 and 100 activities.' }, 400);
    }
    for (const activity of activities) {
      if (!activity.activityId?.trim()) return c.json({ error: 'Every activity requires an activityId.' }, 400);
      if (!Array.isArray(activity.laps) || activity.laps.length === 0 || activity.laps.length > 500) {
        return c.json({ error: `${activity.activityId} must contain between 1 and 500 laps.` }, 400);
      }
      const invalidLap = activity.laps.find((lap) => !validActivityLap(lap));
      if (invalidLap) return c.json({ error: `${activity.activityId} contains an invalid lap.` }, 400);
    }

    for (const activity of activities) {
      const previous = await getStreams(c.env.lydiard, activity.activityId);
      if (previous?.laps && JSON.stringify(previous.laps) !== JSON.stringify(activity.laps)) {
        await saveActivitySource(c.env, activity.activityId, 'previous-activity',
          JSON.stringify({streams: previous}));
      }
      await saveActivityLaps(c.env.lydiard, activity.activityId, activity.laps);
    }
    return c.json({ ok: true, activitiesUpdated: activities.length, finishedAt: new Date().toISOString() });
  });

  // Gym / strength sessions live in a separate table and never touch the run
  // load model. This endpoint only writes gym_sessions.
  app.post('/gym', async (c) => {
    let payload: GymIngestPayload;
    try {
      payload = (await c.req.json()) as GymIngestPayload;
    } catch {
      return c.json({ error: 'Request body must be JSON.' }, 400);
    }

    const sessions = payload.sessions ?? [];
    if (sessions.length === 0) {
      return c.json({ error: 'No gym sessions provided.' }, 400);
    }

    const clean: GymSession[] = [];
    for (const session of sessions) {
      const error = validateGymSession(session);
      if (error) {
        return c.json({ error }, 400);
      }
      clean.push(session);
    }

    if (payload.replace) {
      return c.json({ error: 'Gym imports only support non-destructive upserts.' }, 400);
    }
    await upsertGymSessions(c.env.lydiard, clean);

    return c.json({
      ok: true,
      source: payload.source ?? 'external',
      replace: Boolean(payload.replace),
      upserted: clean.length,
      finishedAt: new Date().toISOString(),
    });
  });

  // Objective overnight-recovery observations live in their own day-keyed table
  // and never touch the run load model. Source-agnostic so Fitbit (Google Health)
  // and other feeders can post here with a `source` tag.
  app.post('/feed-status',async c=>{
    const body=await c.req.json<Record<string,unknown>>().catch(()=>null);
    if (!body || !['fitbit','garmin'].includes(String(body.source)) || !['success','failure','cancelled'].includes(String(body.status))
      || typeof body.runUrl !== 'string' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(body.runUrl)) {
      return c.json({error:'Invalid import status.'},400);
    }
    await c.env.lydiard.prepare('INSERT INTO feed_status(source,status,observed_at,run_url) VALUES(?,?,?,?) ON CONFLICT(source) DO UPDATE SET status=excluded.status,observed_at=excluded.observed_at,run_url=excluded.run_url')
      .bind(body.source,body.status,new Date().toISOString(),body.runUrl).run();
    return c.json({ok:true});
  });

  app.post('/daily-recovery', async (c) => {
    let payload: RecoveryIngestPayload;
    try {
      payload = (await c.req.json()) as RecoveryIngestPayload;
    } catch {
      return c.json({ error: 'Request body must be JSON.' }, 400);
    }

    if (payload.replace) return c.json({error: 'Recovery imports preserve prior observations.'},400);
    const records = payload.records ?? [];
    if (records.length === 0) {
      return c.json({ error: 'No recovery records provided.' }, 400);
    }
    if (records.length > 400) {
      return c.json({ error: 'A recovery import is limited to 400 records.' }, 400);
    }

    const defaultSource =
      typeof payload.source === 'string' && payload.source.trim() ? payload.source.trim() : 'fitbit';
    const clean: RecoveryObservation[] = [];
    const seen = new Set<string>();
    for (const record of records) {
      const error = validateRecoveryRecord(record, defaultSource);
      if (error) {
        return c.json({ error }, 400);
      }
      const day = record.day.trim();
      const sourceDay = JSON.stringify([record.source?.trim() || defaultSource,day]);
      if (seen.has(sourceDay)) {
        return c.json({ error: `Duplicate recovery day: ${day}.` }, 400);
      }
      seen.add(sourceDay);
      clean.push(normalizeRecoveryRecord(record, defaultSource));
    }

    await upsertDailyRecoveries(c.env.lydiard, clean);

    return c.json({
      ok: true,
      source: defaultSource,
      replace: Boolean(payload.replace),
      upserted: clean.length,
      finishedAt: new Date().toISOString(),
    });
  });

  app.post('/plan', async (c) => {
    let payload: PlanIngestPayload;
    try {
      payload = (await c.req.json()) as PlanIngestPayload;
    } catch {
      return c.json({ error: 'Request body must be JSON.' }, 400);
    }

    const payloadError = validatePlanPayload(payload);
    if (payloadError) {
      return c.json({ error: payloadError }, 400);
    }

    const source = typeof payload.source === 'string' ? payload.source.trim() : 'legacy-google-sheet';
    const overwrite = payload.overwrite === true;
    const dryRun = payload.dryRun === true;
    const requireActualMatches = payload.requireActualMatches === true;
    const rawDays = payload.days as Array<Record<string, unknown>>;
    const cleanDays: TrainingPlanImportInput[] = rawDays.map((raw) => ({
      date: (raw.date as string).trim(),
      plannedText: raw.plannedText as string,
      legacyActualText: raw.legacyActualText as string,
      notes: raw.notes as string,
      sourceFile: (raw.sourceFile as string).trim(),
    }));

    const firstDate = cleanDays.reduce((lowest, day) => (day.date < lowest ? day.date : lowest), cleanDays[0].date);
    const lastDate = cleanDays.reduce((highest, day) => (day.date > highest ? day.date : highest), cleanDays[0].date);
    const [activities, storedDays] = await Promise.all([
      getActivitiesByLocalDateRange(c.env.lydiard, { from: firstDate, to: lastDate }),
      getTrainingPlanDays(c.env.lydiard, { from: firstDate, to: lastDate }),
    ]);
    const storedDates = new Set(storedDays.map((day) => day.date));
    // A safe no-overwrite rerun validates only rows it could insert. Existing
    // rows may refer to older Garmin history that is no longer in the query
    // window, and must not make an otherwise no-op rerun fail preflight.
    const daysToImport = overwrite ? cleanDays : cleanDays.filter((day) => !storedDates.has(day.date));
    const activitiesByDate = new Map<string, typeof activities>();
    for (const activity of activities) {
      const date = (activity.startDateLocal || activity.startDate).slice(0, 10);
      const bucket = activitiesByDate.get(date);
      if (bucket) {
        bucket.push(activity);
      } else {
        activitiesByDate.set(date, [activity]);
      }
    }

    const reports: PlanMatchReport[] = [];
    let actualRows = 0;
    let matchedRows = 0;
    let matchedActivities = 0;
    let maxDeltaMinutes: number | null = null;
    const unmatchedDates: string[] = [];
    for (const day of daysToImport) {
      const candidates = activitiesByDate.get(day.date) ?? [];
      const match = matchPlanActualDurations(day.legacyActualText, candidates);
      if (match.expectedMinutes.length === 0) {
        if (day.legacyActualText.trim().length > 0) {
          actualRows += 1;
          unmatchedDates.push(day.date);
          reports.push({
            date: day.date,
            expectedActivities: 0,
            candidateActivities: match.actualMinutes.length,
            matchedActivities: 0,
            matched: false,
            maxDeltaMinutes: null,
          });
        }
        continue;
      }
      actualRows += 1;
      matchedActivities += match.pairs.length;
      if (match.matched) {
        matchedRows += 1;
      } else {
        unmatchedDates.push(day.date);
      }
      if (match.maxDeltaMinutes !== null) {
        maxDeltaMinutes = maxDeltaMinutes === null
          ? match.maxDeltaMinutes
          : Math.max(maxDeltaMinutes, match.maxDeltaMinutes);
      }
      reports.push({
        date: day.date,
        expectedActivities: match.expectedMinutes.length,
        candidateActivities: match.actualMinutes.length,
        matchedActivities: match.pairs.length,
        matched: match.matched,
        maxDeltaMinutes: roundedDelta(match.maxDeltaMinutes),
      });
    }

    const wouldImport = daysToImport.length;
    const summary = {
      source,
      overwrite,
      dryRun,
      requireActualMatches,
      imported: 0,
      wouldImport,
      actualRows,
      matchedRows,
      matchedActivities,
      maxDeltaMinutes: roundedDelta(maxDeltaMinutes),
      unmatchedDates,
      reports,
    };

    if (requireActualMatches && unmatchedDates.length > 0) {
      return c.json(
        {
          ok: false,
          error: 'Plan import preflight found Actual rows without parseable, matching same-date Garmin durations.',
          ...summary,
        },
        409,
      );
    }

    if (dryRun) {
      return c.json({ ok: true, ...summary });
    }

    const imported = await importTrainingPlanDays(c.env.lydiard, daysToImport, { source, overwrite });
    return c.json({
      ok: true,
      ...summary,
      imported,
      finishedAt: new Date().toISOString(),
    });
  });

  return app;
}

function validActivityLap(lap: ActivityLap): boolean {
  if (!lap || !Number.isInteger(lap.index) || lap.index < 1) return false;
  if (!finiteInRange(lap.distanceM, 0, 1_000_000) || !finiteInRange(lap.durationSec, 0, 604_800)) return false;
  return [lap.elapsedSec, lap.movingSec, lap.minHeartRate, lap.minPower, lap.averageHeartRate, lap.maxHeartRate, lap.averagePower, lap.maxPower, lap.averageSpeedMps]
    .every((value) => value === undefined || (Number.isFinite(value) && value >= 0));
}

function finiteInRange(value: number, minExclusive: number, maxInclusive: number): boolean {
  return Number.isFinite(value) && value > minExclusive && value <= maxInclusive;
}

function validateGymSession(session: GymSession | undefined): string | null {
  if (!session) {
    return 'Gym session is missing.';
  }
  if (!session.id || !session.name || !session.sportType) {
    return 'Gym session must include id, name, and sportType.';
  }
  if (!Number.isFinite(new Date(session.startDate).getTime())) {
    return `Gym session ${session.id} has an invalid startDate.`;
  }
  if (!Number.isFinite(session.durationSec) || session.durationSec < 0) {
    return `Gym session ${session.id} has an invalid durationSec.`;
  }
  return null;
}

// Ranges mirror the daily_recovery CHECK constraints so a bad value returns a
// clean 400 instead of surfacing as a 500 from a rejected SQLite write.
const RECOVERY_NUMERIC_FIELDS: Array<{ key: keyof RecoveryObservation; min: number; max: number; minExclusive?: boolean }> = [
  { key: 'sleepDurationMin', min: 0, max: 1440 },
  { key: 'timeInBedMin', min: 0, max: 1440 },
  { key: 'sleepEfficiency', min: 0, max: 100 },
  { key: 'deepSleepMin', min: 0, max: 1440 },
  { key: 'remSleepMin', min: 0, max: 1440 },
  { key: 'lightSleepMin', min: 0, max: 1440 },
  { key: 'awakeMin', min: 0, max: 1440 },
  { key: 'sleepScore', min: 0, max: 100 },
  { key: 'hrvRmssdMs', min: 0, max: 1000, minExclusive: true },
  { key: 'restingHrBpm', min: 0, max: 250, minExclusive: true },
  { key: 'respiratoryRate', min: 0, max: 60, minExclusive: true },
  { key: 'skinTempDeltaC', min: -10, max: 10 },
  { key: 'spo2Avg', min: 0, max: 100 },
  { key: 'spo2Low', min: 0, max: 100 },
  { key: 'overnightStress', min: 0, max: 100 },
  { key: 'readinessScore', min: 0, max: 100 },
];

function validateRecoveryRecord(record: unknown, defaultSource: string): string | null {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return 'Each recovery record must be an object.';
  }
  const raw = record as Record<string, unknown>;
  if (typeof raw.day !== 'string' || !validPlanDate(raw.day.trim())) {
    return 'Each recovery record needs a valid day (YYYY-MM-DD).';
  }
  const source = raw.source ?? defaultSource;
  if (typeof source !== 'string' || source.trim() === '' || source.length > 50) {
    return `Recovery record ${raw.day} has an invalid source.`;
  }
  for (const field of RECOVERY_NUMERIC_FIELDS) {
    const value = raw[field.key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return `Recovery record ${raw.day} field ${field.key} must be a number.`;
    }
    const okMin = field.minExclusive ? value > field.min : value >= field.min;
    if (!okMin || value > field.max) {
      return `Recovery record ${raw.day} field ${field.key} is out of range.`;
    }
  }
  for (const field of ['sleepStart', 'sleepEnd', 'hrvStatus'] as const) {
    if (raw[field] !== undefined && raw[field] !== null && typeof raw[field] !== 'string') {
      return `Recovery record ${raw.day} field ${field} must be a string.`;
    }
  }
  if (raw.raw !== undefined && raw.raw !== null && (typeof raw.raw !== 'object' || Array.isArray(raw.raw))) {
    return `Recovery record ${raw.day} field raw must be an object.`;
  }
  return null;
}

function normalizeRecoveryRecord(record: RecoveryObservation, defaultSource: string): RecoveryObservation {
  const clean: RecoveryObservation = {
    day: record.day.trim(),
    source: (record.source ?? defaultSource).trim() || defaultSource,
  };
  for (const field of RECOVERY_NUMERIC_FIELDS) {
    const value = record[field.key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      (clean as unknown as Record<string, unknown>)[field.key] = value;
    }
  }
  if (typeof record.sleepStart === 'string') clean.sleepStart = record.sleepStart;
  if (typeof record.sleepEnd === 'string') clean.sleepEnd = record.sleepEnd;
  if (typeof record.hrvStatus === 'string') clean.hrvStatus = record.hrvStatus;
  if (record.raw && typeof record.raw === 'object' && !Array.isArray(record.raw)) {
    clean.raw = record.raw;
  }
  return clean;
}

function validateSummary(summary: SourceActivitySummary | undefined): string | null {
  if (!summary) {
    return 'Activity is missing summary.';
  }
  if (!summary.id || !summary.name || !summary.sportType) {
    return 'Activity summary must include id, name, and sportType.';
  }
  if (!Number.isFinite(new Date(summary.startDate).getTime())) {
    return `Activity ${summary.id} has an invalid startDate.`;
  }
  if (summary.distanceKm !== null && (!Number.isFinite(summary.distanceKm) || summary.distanceKm < 0)) {
    return `Activity ${summary.id} has an invalid distanceKm.`;
  }
  if (summary.movingTimeSec !== null && (!Number.isFinite(summary.movingTimeSec) || summary.movingTimeSec < 0)) {
    return `Activity ${summary.id} has an invalid movingTimeSec.`;
  }
  return null;
}

function validatePlanPayload(payload: PlanIngestPayload): string | null {
  if (!payload || typeof payload !== 'object') {
    return 'Request body must be an object.';
  }
  if (payload.source !== undefined) {
    if (typeof payload.source !== 'string' || payload.source.trim() === '' || payload.source.length > 100) {
      return 'source must be a non-empty string of at most 100 characters.';
    }
  }
  for (const field of ['overwrite', 'dryRun', 'requireActualMatches'] as const) {
    if (payload[field] !== undefined && typeof payload[field] !== 'boolean') {
      return `${field} must be a boolean.`;
    }
  }
  if (!Array.isArray(payload.days) || payload.days.length === 0) {
    return 'days must be a non-empty array.';
  }
  if (payload.days.length > 1000) {
    return 'A plan import is limited to 1000 days.';
  }
  if (payload.dryRun !== true && payload.days.length > 40) {
    return 'A plan write is limited to 40 days; split larger imports into smaller files or batches.';
  }

  const seenDates = new Set<string>();
  for (const [index, value] of payload.days.entries()) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return `days[${index}] must be an object.`;
    }
    const day = value as Record<string, unknown>;
    if (typeof day.date !== 'string' || !validPlanDate(day.date.trim())) {
      return `days[${index}].date must use YYYY-MM-DD.`;
    }
    const date = day.date.trim();
    if (seenDates.has(date)) {
      return `Duplicate plan date: ${date}.`;
    }
    seenDates.add(date);
    if (typeof day.plannedText !== 'string') {
      return `days[${index}].plannedText must be a string.`;
    }
    if (day.plannedText.length > 20_000) {
      return `days[${index}].plannedText must not exceed 20000 characters.`;
    }
    if (typeof day.legacyActualText !== 'string') {
      return `days[${index}].legacyActualText must be a string.`;
    }
    if (day.legacyActualText.length > 20_000) {
      return `days[${index}].legacyActualText must not exceed 20000 characters.`;
    }
    if (typeof day.notes !== 'string') {
      return `days[${index}].notes must be a string.`;
    }
    if (day.notes.length > 100_000) {
      return `days[${index}].notes must not exceed 100000 characters.`;
    }
    if (
      typeof day.sourceFile !== 'string' ||
      day.sourceFile.trim() === '' ||
      day.sourceFile.trim().length > 500 ||
      day.sourceFile.includes('\0')
    ) {
      return `days[${index}].sourceFile must be a non-empty filename of at most 500 characters.`;
    }
  }
  return null;
}

function validPlanDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function roundedDelta(value: number | null): number | null {
  return value === null ? null : Number(value.toFixed(3));
}
