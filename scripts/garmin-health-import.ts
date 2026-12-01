import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import polyline from '@mapbox/polyline';
import { recordedPowerPeaks } from '../src/analysis/recordedPower';
import { normalizeStreams, simplifyLatLng } from '../worker/streams';
import type { ActivityLap, ActivityStreams, SourceActivitySummary } from '../src/types';
import { sqliteJson } from './lib/sqlite';

interface GarminActivityRow {
  activity_id: number;
  activity_name: string | null;
  activity_type_key: string;
  start_ts: string;
  end_ts: string;
  timezone_offset_hours: number;
  duration: number | null;
  elapsed_duration: number | null;
  moving_duration: number | null;
  distance: number | null;
  average_speed: number | null;
  start_latitude: number | null;
  start_longitude: number | null;
  end_latitude: number | null;
  end_longitude: number | null;
  average_hr: number | null;
  max_hr: number | null;
  activity_training_load: number | null;
  elevation_gain: number | null;
  avg_running_cadence: number | null;
  running_avg_power: number | null;
  path_json: string | null;
  point_count: number | null;
}

interface MetricRow {
  timestamp: string;
  position_lat: number | null;
  position_long: number | null;
  heart_rate: number | null;
  enhanced_speed: number | null;
  speed: number | null;
  enhanced_altitude: number | null;
  altitude: number | null;
  distance_m: number | null;
  power: number | null;
  developer_power: number | null;
}

interface LapMetricRow {
  lap_idx: number;
  distance_m: number | null;
  duration_sec: number | null;
  elapsed_sec: number | null;
  moving_sec: number | null;
  min_hr: number | null;
  min_power: number | null;
  average_hr: number | null;
  max_hr: number | null;
  average_power: number | null;
  max_power: number | null;
  average_speed_mps: number | null;
}

interface IngestActivity {
  summary: SourceActivitySummary;
  streams?: ActivityStreams;
}

const dbPath = process.env.GARMIN_DB_PATH ?? 'garmin_data.db';
const baseUrl = (process.env.LYDIARD_BASE_URL ?? '').replace(/\/$/, '');
if (!baseUrl) throw new Error('Set LYDIARD_BASE_URL to your Worker origin, e.g. https://lydiard.<subdomain>.workers.dev');
const ingestKey = process.env.LYDIARD_INGEST_KEY;
const dryRun = process.argv.includes('--dry-run');
const allowEmpty = process.argv.includes('--allow-empty');
const archiveOnly = process.argv.includes('--archive-only');
const replace = false;
const quiet = process.argv.includes('--quiet');
const batchSize = positiveInteger(readArg('--batch-size') ?? process.env.GARMIN_IMPORT_BATCH_SIZE) ?? 1;
const offset = nonNegativeInteger(readArg('--offset') ?? process.env.GARMIN_IMPORT_OFFSET) ?? 0;
const limit = positiveInteger(readArg('--limit') ?? process.env.GARMIN_IMPORT_LIMIT);
const importFrom = dateArgument('--from', process.env.GARMIN_IMPORT_FROM);
const importTo = dateArgument('--to', process.env.GARMIN_IMPORT_TO);
const includeTypes = (process.env.GARMIN_IMPORT_ACTIVITY_TYPES ?? 'running')
  .split(',')
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean);

if (!ingestKey && !dryRun) {
  throw new Error('Set LYDIARD_INGEST_KEY, or run with --dry-run.');
}

const rows = await sqliteJson<GarminActivityRow>(
  dbPath,
  `
  SELECT
    a.activity_id,
    a.activity_name,
    a.activity_type_key,
    a.start_ts,
    a.end_ts,
    a.timezone_offset_hours,
    a.duration,
    a.elapsed_duration,
    a.moving_duration,
    a.distance,
    a.average_speed,
    a.start_latitude,
    a.start_longitude,
    a.end_latitude,
    a.end_longitude,
    a.average_hr,
    a.max_hr,
    a.activity_training_load,
    r.elevation_gain AS elevation_gain,
    r.avg_running_cadence,
    r.avg_power AS running_avg_power,
    p.path_json,
    p.point_count
  FROM activity a
  LEFT JOIN running_agg_metrics r ON r.activity_id = a.activity_id
  LEFT JOIN activity_path p ON p.activity_id = a.activity_id
  WHERE a.start_ts IS NOT NULL
    ${importFrom ? `AND a.start_ts >= '${importFrom}'` : ''}
    ${importTo ? `AND a.start_ts < '${importTo}'` : ''}
  ORDER BY a.start_ts ASC
  `,
  { maxBuffer: 512 * 1024 * 1024 },
);

const allCandidates = rows.filter((row) => isIncludedType(row));
const candidates = allCandidates.slice(offset, limit ? offset + limit : undefined);
if (candidates.length === 0) {
  if (allowEmpty) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          skipped: true,
          dbPath,
          replace,
          from: importFrom ?? null,
          to: importTo ?? null,
          matchedActivities: allCandidates.length,
          activities: 0,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }
  throw new Error(
    `No Garmin activities matched import types/window: ${includeTypes.join(', ')} from=${importFrom ?? 'any'} to=${importTo ?? 'any'} offset=${offset} limit=${limit ?? 'all'}`,
  );
}

const stats = {
  activities: 0,
  withHr: 0,
  withPower: 0,
  withStreams: 0,
  first: undefined as string | undefined,
  last: undefined as string | undefined,
  batches: 0,
  upserted: 0,
  streamsSaved: 0,
};

const sourceDir = process.env.GARMIN_SOURCE_DIR ?? 'garmin_files/storage';
const sourceFiles = new Map<string, string[]>();
for (const name of await readdir(sourceDir).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return [];
  throw error;
})) {
  const match = /_ACTIVITY_(\d+)_.*\.fit$/i.exec(name);
  if (match) sourceFiles.set(match[1], [...(sourceFiles.get(match[1]) ?? []), name]);
}

if (archiveOnly) {
  for (const [index, row] of candidates.entries()) {
    await archiveSources(row.activity_id);
    if (!quiet) console.log(`source ${index + 1}/${candidates.length} garmin-${row.activity_id}`);
  }
  console.log(JSON.stringify({ archiveOnly, dryRun, activities: candidates.length }));
  process.exit(0);
}

let batch: IngestActivity[] = [];
let sentAnyBatch = false;
for (const [index, row] of candidates.entries()) {
  await archiveSources(row.activity_id);
  let streams = await loadStreams(row.activity_id,row.start_ts);
  const laps = await loadLaps(row.activity_id);
  if (laps.length > 0) {
    streams = { ...streams, laps };
  }
  const activity = toIngestActivity(row, streams);
  recordActivityStats(activity);
  if (!dryRun) batch.push(activity);
  if (!quiet) {
    console.log(`prepared garmin-${row.activity_id} ${row.activity_type_key} ${localDate(row.start_ts, row.timezone_offset_hours)}`);
  }

  const isFinalActivity = index === candidates.length - 1;
  if (!dryRun && (batch.length >= batchSize || isFinalActivity)) {
    const batchNumber = stats.batches + 1;
    const response = await postBatch(batch, { batchNumber, replace: replace && !sentAnyBatch });
    stats.batches = batchNumber;
    stats.upserted += response.upserted;
    stats.streamsSaved += response.streamsSaved;
    sentAnyBatch = true;
    batch = [];
  }
}

if (sentAnyBatch) {
  await ingestRequest('finish','/api/ingest/finish',{});
}

if (dryRun) {
  console.log(
    JSON.stringify(
      {
        dryRun: true,
        dbPath,
        replace,
        batchSize,
        offset,
        limit: limit ?? null,
        from: importFrom ?? null,
        to: importTo ?? null,
        matchedActivities: allCandidates.length,
        estimatedBatches: Math.ceil(candidates.length / batchSize),
        activities: stats.activities,
        withHr: stats.withHr,
        withPower: stats.withPower,
        withStreams: stats.withStreams,
        first: stats.first,
        last: stats.last,
      },
      null,
      2,
    ),
  );
} else {
  console.log(
    JSON.stringify(
      {
        ok: true,
        source: 'garmin-health-data',
        replace,
        batchSize,
        offset,
        limit: limit ?? null,
        from: importFrom ?? null,
        to: importTo ?? null,
        matchedActivities: allCandidates.length,
        batches: stats.batches,
        activities: stats.activities,
        withHr: stats.withHr,
        withPower: stats.withPower,
        withStreams: stats.withStreams,
        upserted: stats.upserted,
        streamsSaved: stats.streamsSaved,
        first: stats.first,
        last: stats.last,
      },
      null,
      2,
    ),
  );
}

interface BatchResponse {
  ok: boolean;
  upserted: number;
  streamsSaved: number;
}

async function postBatch(
  activities: IngestActivity[],
  opts: { batchNumber: number; replace: boolean },
): Promise<BatchResponse> {
  const parsed = await ingestRequest<BatchResponse>(`batch ${opts.batchNumber}`, '/api/ingest/activities', {
    source: 'garmin-health-data',
    replace: opts.replace,
    activities,
  });
  console.log(`uploaded batch ${opts.batchNumber}: ${parsed.upserted} activities, ${parsed.streamsSaved} streams`);
  return parsed;
}

async function ingestRequest<T>(label: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${ingestKey}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, init);
    } catch (error) {
      if (attempt === maxAttempts) {
        throw new Error(`Ingest ${label} request failed after ${attempt} attempts: ${String(error)}`);
      }
      await sleep(backoffMs(attempt));
      continue;
    }

    const text = await response.text();
    if (response.ok) {
      return JSON.parse(text) as T;
    }
    if ((response.status === 401 || response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
      console.warn(`Ingest ${label} attempt ${attempt} failed: ${response.status} ${text}`);
      await sleep(backoffMs(attempt));
      continue;
    }
    throw new Error(`Ingest ${label} failed: ${response.status} ${text}`);
  }
  throw new Error(`Ingest ${label} failed unexpectedly.`);
}

function recordActivityStats(activity: IngestActivity): void {
  stats.activities += 1;
  stats.withHr += activity.summary.averageHeartRate ? 1 : 0;
  stats.withPower += activity.summary.averageWatts ? 1 : 0;
  stats.withStreams += activity.streams?.timeSec?.length || activity.streams?.laps?.length ? 1 : 0;
  stats.first ??= activity.summary.startDateLocal;
  stats.last = activity.summary.startDateLocal;
}

async function archiveSources(activityId: number) {
  const id = `garmin-${activityId}`;
  const upload = async (kind: string, bytes: Uint8Array<ArrayBuffer> | string) => {
    if (dryRun) return;
    const response = await fetch(`${baseUrl}/api/ingest/activities/${id}/sources/${kind}`, {
      method: 'PUT', headers: { Authorization: `Bearer ${ingestKey}`, 'X-Content-SHA256':createHash('sha256').update(bytes).digest('hex') }, body: bytes,
    });
    if (!response.ok) throw new Error(`Source upload for ${id} failed: ${response.status}`);
  };
  for (const file of sourceFiles.get(String(activityId)) ?? []) {
    await upload('fit', new Uint8Array(await readFile(join(sourceDir, file))));
  }
  const [summary] = await sqliteJson<{start_ts:string}>(dbPath, `SELECT * FROM activity WHERE activity_id=${activityId}`);
  const [runningSummary] = await sqliteJson(dbPath, `SELECT * FROM running_agg_metrics WHERE activity_id=${activityId}`);
  const laps = await sqliteJson(dbPath, `SELECT lap_idx,name,value,units FROM activity_lap_metric WHERE activity_id=${activityId} ORDER BY lap_idx,name`);
  const rows = await sqliteJson<{timestamp:string;name:string;units:string|null;value:number|null}>(
    dbPath, `SELECT timestamp,name,units,value FROM activity_ts_metric WHERE activity_id=${activityId} ORDER BY timestamp,name,units`,
  );
  const channels: Array<{name:string;units:string|null}> = [];
  const indices = new Map<string, number>();
  const samples = rows.map(row => {
    const key = JSON.stringify([row.name, row.units]);
    let index = indices.get(key);
    if (index === undefined) {
      index = channels.length;
      indices.set(key,index);
      channels.push({name: row.name, units: row.units});
    }
    return JSON.stringify([row.timestamp,index,row.value]);
  });
  const powerChannel = channels.find(ch=>ch.name === 'Power' && ch.units === 'Watts')
    ?? channels.find(ch=>ch.name === 'power' && ch.units === 'watts') ?? null;
  const start = timestampMs(summary.start_ts);
  const powerSamples = powerChannel ? rows.filter(row=>row.name === powerChannel.name && row.units === powerChannel.units)
    .map(row=>({timeSec:(timestampMs(row.timestamp)-start)/1000, watts:row.value})) : [];
  const powerDuration = {method:'original-1hz-v1',channel:powerChannel,peaks:recordedPowerPeaks(id,powerSamples)};
  const header = JSON.stringify({version:1,activityId:id,summary,runningSummary,laps,channels,powerDuration});
  await upload('garmin-metrics', [header, ...samples].join('\n') + '\n');
}

async function loadStreams(activityId: number, startTimestamp: string): Promise<ActivityStreams | undefined> {
  const metrics = await sqliteJson<MetricRow>(
    dbPath,
    `
    SELECT
      timestamp,
      MAX(CASE WHEN name = 'position_lat' THEN value END) AS position_lat,
      MAX(CASE WHEN name = 'position_long' THEN value END) AS position_long,
      MAX(CASE WHEN name = 'heart_rate' THEN value END) AS heart_rate,
      MAX(CASE WHEN name = 'enhanced_speed' THEN value END) AS enhanced_speed,
      MAX(CASE WHEN name = 'speed' THEN value END) AS speed,
      MAX(CASE WHEN name = 'enhanced_altitude' THEN value END) AS enhanced_altitude,
      MAX(CASE WHEN name = 'altitude' THEN value END) AS altitude,
      MAX(CASE WHEN name = 'distance' THEN value END) AS distance_m,
      MAX(CASE WHEN name = 'power' AND units = 'watts' THEN value END) AS power,
      MAX(CASE WHEN name = 'Power' AND units = 'Watts' THEN value END) AS developer_power
    FROM activity_ts_metric
    WHERE activity_id = ${activityId}
    GROUP BY timestamp
    ORDER BY timestamp ASC
    `,
    { maxBuffer: 96 * 1024 * 1024 },
  );

  if (metrics.length < 2) {
    return undefined;
  }

  const startMs = timestampMs(startTimestamp);
  const time = metrics.map((row) => (timestampMs(row.timestamp) - startMs) / 1000);
  const latlng = metrics
    .map((row) => {
      const lat = coordinate(row.position_lat);
      const lng = coordinate(row.position_long);
      return lat === undefined || lng === undefined ? undefined : ([lat, lng] as [number, number]);
    })
    .filter((point): point is [number, number] => Boolean(point));

  // The recorder and developer may both report power. Keep one channel for the entire timeline.
  const nativePower = metrics.map(row=>finiteNumber(row.power));
  const developerPower = metrics.map(row=>finiteNumber(row.developer_power));
  const power = nativePower.filter(v=>v !== undefined).length >= developerPower.filter(v=>v !== undefined).length
    ? nativePower : developerPower;

  return normalizeStreams({
    time,
    latlng,
    heartrate: observedSeries(metrics.map((row) => usefulHr(row.heart_rate))),
    velocity_smooth: observedSeries(metrics.map((row) => finiteNumber(row.enhanced_speed ?? row.speed))),
    altitude: observedSeries(metrics.map((row) => finiteNumber(row.enhanced_altitude ?? row.altitude))),
    distance: observedSeries(metrics.map((row) => finiteNumber(row.distance_m))),
    power: observedSeries(power),
  });
}

async function loadLaps(activityId: number): Promise<ActivityLap[]> {
  const rows = await sqliteJson<LapMetricRow>(
    dbPath,
    `
    SELECT
      lap_idx,
      MAX(CASE WHEN name = 'total_distance' THEN value END) AS distance_m,
      MAX(CASE WHEN name = 'total_timer_time' THEN value END) AS duration_sec,
      MAX(CASE WHEN name = 'total_elapsed_time' THEN value END) AS elapsed_sec,
      MAX(CASE WHEN name = 'total_moving_time' THEN value END) AS moving_sec,
      MAX(CASE WHEN name = 'min_heart_rate' THEN value END) AS min_hr,
      MAX(CASE WHEN name = 'min_power' THEN value END) AS min_power,
      MAX(CASE WHEN name = 'avg_heart_rate' THEN value END) AS average_hr,
      MAX(CASE WHEN name = 'max_heart_rate' THEN value END) AS max_hr,
      COALESCE(
        MAX(CASE WHEN name = 'Lap Power' THEN value END),
        MAX(CASE WHEN name = 'avg_power' THEN value END)
      ) AS average_power,
      MAX(CASE WHEN name = 'max_power' THEN value END) AS max_power,
      COALESCE(
        MAX(CASE WHEN name = 'enhanced_avg_speed' THEN value END),
        MAX(CASE WHEN name = 'avg_speed' THEN value END)
      ) AS average_speed_mps
    FROM activity_lap_metric
    WHERE activity_id = ${activityId}
    GROUP BY lap_idx
    ORDER BY lap_idx ASC
    `,
  );
  return rows.flatMap((row) => {
    const distanceM = positiveNumber(row.distance_m);
    const durationSec = positiveNumber(row.duration_sec);
    if (!distanceM || !durationSec) return [];
    return [{
      index: positiveInteger(row.lap_idx) ?? 1,
      distanceM,
      durationSec,
      elapsedSec: positiveNumber(row.elapsed_sec),
      movingSec: row.moving_sec !== null && row.moving_sec >= 0 ? row.moving_sec : undefined,
      minPower: row.min_power !== null && row.min_power >= 0 ? row.min_power : undefined,
      minHeartRate: usefulHr(row.min_hr),
      averageHeartRate: usefulHr(row.average_hr),
      maxHeartRate: usefulHr(row.max_hr),
      averagePower: positiveNumber(row.average_power),
      maxPower: positiveNumber(row.max_power),
      averageSpeedMps: positiveNumber(row.average_speed_mps),
    }];
  });
}

function toIngestActivity(row: GarminActivityRow, streams?: ActivityStreams): IngestActivity {
  const path = parsePath(row.path_json);
  const summaryPath = simplifyLatLng(path.length > 1 ? path : streams?.latlng, 0.00003, 800);
  const movingTimeSec = finiteNumber(row.moving_duration) ?? null;
  const elapsedTimeSec = finiteNumber(row.elapsed_duration) ?? null;
  const distanceKm = row.distance === null ? null : row.distance / 1000;

  const summary: IngestActivity['summary'] = {
    id: `garmin-${row.activity_id}`,
    name: row.activity_name ?? 'Garmin run',
    sportType: row.activity_type_key,
    startDate: utcIso(row.start_ts),
    startDateLocal: localDate(row.start_ts, row.timezone_offset_hours),
    distanceKm,
    movingTimeSec,
    elapsedTimeSec,
    averageHeartRate: usefulHr(row.average_hr),
    maxHeartRate: usefulHr(row.max_hr),
    averageCadenceSpm: positiveNumber(row.avg_running_cadence),
    elevationGainM: row.elevation_gain,
    relativeEffort: positiveNumber(row.activity_training_load),
    averageWatts: finiteNumber(row.running_avg_power),
    averageSpeed: finiteNumber(row.average_speed),
    startLat: finiteNumber(row.start_latitude) ?? summaryPath?.[0]?.[0],
    startLng: finiteNumber(row.start_longitude) ?? summaryPath?.[0]?.[1],
    endLat: finiteNumber(row.end_latitude) ?? summaryPath?.[summaryPath.length - 1]?.[0],
    endLng: finiteNumber(row.end_longitude) ?? summaryPath?.[summaryPath.length - 1]?.[1],
    summaryPolyline: summaryPath && summaryPath.length > 1 ? polyline.encode(summaryPath) : undefined,
    hasStreams: Boolean(streams?.timeSec?.length || streams?.latlng?.length || streams?.laps?.length),
  };

  return { summary, streams };
}

function isIncludedType(row: GarminActivityRow): boolean {
  const text = row.activity_type_key.toLowerCase();
  return includeTypes.some((type) => text.includes(type));
}

function parsePath(value: string | null): Array<[number, number]> {
  if (!value) {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .map((point) => {
        if (!Array.isArray(point) || point.length < 2) {
          return undefined;
        }
        const lng = finiteNumber(point[0]);
        const lat = finiteNumber(point[1]);
        return lat === undefined || lng === undefined ? undefined : ([lat, lng] as [number, number]);
      })
      .filter((point): point is [number, number] => Boolean(point));
  } catch {
    return [];
  }
}

function coordinate(value: number | null): number | undefined {
  const n = finiteNumber(value);
  if (n === undefined) {
    return undefined;
  }
  return Math.abs(n) <= 180 ? n : (n * 180) / 2147483648;
}

function observedSeries(values: Array<number | undefined>) {
  return values.some(value => value !== undefined) ? values.map(value => value ?? null) : undefined;
}

function utcIso(value: string): string {
  return new Date(`${value.replace(' ', 'T')}Z`).toISOString();
}

function localDate(value: string, offsetHours: number): string {
  const utcMs = new Date(`${value.replace(' ', 'T')}Z`).getTime();
  const local = new Date(utcMs + offsetHours * 3600000);
  return local.toISOString().replace(/\.\d{3}Z$/, '');
}

function timestampMs(value: string): number {
  return new Date(`${value.replace(' ', 'T')}Z`).getTime();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffMs(attempt: number): number {
  return Math.min(30_000, 2000 * 2 ** (attempt - 1));
}

function readArg(name: string): string | undefined {
  const exact = process.argv.find((arg) => arg.startsWith(`${name}=`));
  if (exact) {
    return exact.slice(name.length + 1);
  }
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function dateArgument(name: string, envValue: string | undefined): string | undefined {
  const value = readArg(name) ?? envValue;
  if (!value) {
    return undefined;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(new Date(`${value}T00:00:00Z`).getTime())) {
    throw new Error(`${name} must be YYYY-MM-DD.`);
  }
  return value;
}

function finiteNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : undefined;
  return n !== undefined && Number.isFinite(n) ? n : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  const n = finiteNumber(value);
  return n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  const n = finiteNumber(value);
  return n !== undefined && Number.isInteger(n) && n >= 0 ? n : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  const n = finiteNumber(value);
  return n !== undefined && n > 0 ? n : undefined;
}

function usefulHr(value: unknown): number | undefined {
  const n = finiteNumber(value);
  return n !== undefined && n >= 80 && n <= 220 ? n : undefined;
}
