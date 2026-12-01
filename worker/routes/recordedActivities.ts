import { Hono } from 'hono';
import type { ActivityLap } from '../../src/types';
import { getActivityLaps } from '../db';
import type { Env } from '../env';
import { page } from '../evidencePage';
import { listActivitySources, readActivitySource } from '../rawSources';
import { activityStreams } from '../recordedStreams';
import { readActivityReport } from './observationReads';

export const recordedActivities = new Hono<{ Bindings: Env }>();

const summaryColumns = `a.id,a.name,a.sport_type AS sportType,a.start_date AS startDate,a.start_date_local AS startDateLocal,
      a.distance_km AS distanceKm,a.moving_time_s AS movingTimeSec,a.elapsed_time_s AS elapsedTimeSec,
      a.average_heartrate AS averageHeartRate,a.max_heartrate AS maxHeartRate,a.average_cadence_spm AS averageCadenceSpm,
      a.elevation_gain_m AS elevationGainM,a.average_watts AS averageWatts,a.average_speed AS averageSpeed,
      a.relative_effort AS relativeEffort,a.decoupling_pct AS decouplingPct,NULLIF(f.note,'') AS activityNote`;
const activityTable = 'activities a LEFT JOIN activity_feedback f ON a.id=f.activity_id';
const provenance = {
  summary:
    'Stored import summary. Older imports could substitute chart averages, timer time or zero for missing measurements. Original archives identify provider values.',
  sportType: 'Stored activity type from the import. Workout intent, when reported, is in feedback.declaredWorkoutType.',
  decouplingPct:
    'Historically stored calculation of heart rate against speed, in percent. Eligibility and sample coverage are unverified.',
  relativeEffort: 'Provider-specific score. Garmin training load and Strava suffer score have different meanings.',
};

recordedActivities.get('/history', async (c) => {
  const { records, nextCursor } = await page(c, {
    table: activityTable,
    date: 'a.start_date',
    id: 'a.id',
    select: summaryColumns,
  });
  return c.json({ activities: records, nextCursor, provenance });
});

recordedActivities.get('/:id/streams', activityStreams);
recordedActivities.get('/:id/sources/:hash', (c) =>
  readActivitySource(c.env, c.req.param('id'), c.req.param('hash'), c.req.header('Range')),
);

recordedActivities.get('/:id/laps', async (c) => {
  const id = c.req.param('id');
  const db = c.env.lydiard;
  if (!(await db.prepare('SELECT 1 FROM activities WHERE id=?').bind(id).first()))
    return c.json({ error: 'Activity not found.' }, 404);
  const laps = await getActivityLaps(db, id);
  let elapsed: number | null = 0;
  let distance: number | null = 0;
  const records = laps.map((lap: ActivityLap, i) => {
    // Older imports skipped incomplete laps. An index gap makes every later
    // cumulative offset unknown, even if those individual laps are complete.
    if (lap.index !== i + 1) {
      elapsed = null;
      distance = null;
    }
    const startSec: number | null = elapsed;
    const startDistanceM: number | null = distance;
    elapsed =
      elapsed !== null && typeof lap.elapsedSec === 'number' && lap.elapsedSec >= 0 ? elapsed + lap.elapsedSec : null;
    distance =
      distance !== null && typeof lap.distanceM === 'number' && lap.distanceM >= 0 ? distance + lap.distanceM : null;
    return { ...lap, startSec, endSec: elapsed, startDistanceM, endDistanceM: distance };
  });
  return c.json({
    activityId: id,
    lapDataStatus: laps.length ? 'recorded' : 'unavailable',
    laps: records,
    boundaryMethod:
      'Cumulative recorded elapsed seconds and metres from the activity start. A missing input makes subsequent offsets null.',
  });
});

recordedActivities.get('/:id', async (c) => {
  const id = c.req.param('id');
  const db = c.env.lydiard;
  const summary = await db
    .prepare(
      `SELECT ${summaryColumns}, a.start_lat AS startLat, a.start_lng AS startLng,
    a.end_lat AS endLat, a.end_lng AS endLng, a.has_streams AS hasStreams FROM ${activityTable} WHERE a.id=?`,
    )
    .bind(id)
    .first();
  if (!summary) return c.json({ error: 'Activity not found.' }, 404);
  const [laps, feedback, sources] = await Promise.all([
    getActivityLaps(db, id),
    readActivityReport(db, id),
    listActivitySources(c.env, id),
  ]);
  return c.json({
    ...summary,
    hasStreams: summary.hasStreams === 1,
    feedback,
    sources,
    laps,
    lapDataStatus: laps.length ? 'recorded' : 'unavailable',
    provenance: {
      ...provenance,
      feedback: 'Athlete-reported values. Null means no report for that field.',
    },
  });
});
