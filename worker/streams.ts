import { GAP_PRESERVING_CHART } from '../src/types';
import { measured, completeSamples } from '../src/data/sensorSeries';
// Pure stream utilities: downsampling, line simplification, and true
// first-half/second-half HR-pace decoupling. No runtime dependencies.

import { classifyWorkout } from '../src/data/workoutEvidence';
import type { ActivityStreams, SensorSeries } from '../src/types';

export interface RawStreams {
  time?: number[];
  latlng?: Array<[number, number]>;
  heartrate?: SensorSeries;
  cadence?: SensorSeries;
  power?: SensorSeries;
  velocity_smooth?: SensorSeries;
  altitude?: SensorSeries;
  distance?: SensorSeries;
}

const MAX_STREAM_POINTS = 1200;
const MAX_LATLNG_POINTS = 1000;
const LATLNG_TOLERANCE_DEG = 0.00002; // ~2m

/** Evenly decimate an array to at most `max` points, always keeping the ends. */
export function decimate<T>(values: T[] | undefined, max: number, stride: number): T[] | undefined {
  if (!values || values.length === 0) {
    return undefined;
  }
  if (stride <= 1) {
    return values.slice();
  }
  const out: T[] = [];
  for (let i = 0; i < values.length; i += stride) {
    out.push(values[i]);
  }
  const last = values[values.length - 1];
  if ((values.length - 1) % stride !== 0) {
    out.push(last);
  }
  return out;
}

/** Douglas-Peucker line simplification in lat/lng space, then a hard point cap. */
export function simplifyLatLng(
  points: Array<[number, number]> | undefined,
  tolerance = LATLNG_TOLERANCE_DEG,
  maxPoints = MAX_LATLNG_POINTS,
): Array<[number, number]> | undefined {
  if (!points || points.length <= 2) {
    return points && points.length ? points.slice() : undefined;
  }

  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];

  while (stack.length > 0) {
    const [start, end] = stack.pop() as [number, number];
    let maxDist = 0;
    let index = -1;
    for (let i = start + 1; i < end; i += 1) {
      const dist = perpendicularDistance(points[i], points[start], points[end]);
      if (dist > maxDist) {
        maxDist = dist;
        index = i;
      }
    }
    if (maxDist > tolerance && index !== -1) {
      keep[index] = 1;
      stack.push([start, index], [index, end]);
    }
  }

  let simplified: Array<[number, number]> = [];
  for (let i = 0; i < points.length; i += 1) {
    if (keep[i]) {
      simplified.push(points[i]);
    }
  }

  if (simplified.length > maxPoints) {
    const stride = Math.ceil(simplified.length / maxPoints);
    simplified = decimate(simplified, maxPoints, stride) ?? simplified;
  }

  return simplified;
}

function perpendicularDistance(
  point: [number, number],
  lineStart: [number, number],
  lineEnd: [number, number],
): number {
  const [x, y] = point;
  const [x1, y1] = lineStart;
  const [x2, y2] = lineEnd;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) {
    return Math.hypot(x - x1, y - y1);
  }
  let t = ((x - x1) * dx + (y - y1) * dy) / lengthSq;
  t = Math.max(0, Math.min(1, t));
  const projX = x1 + t * dx;
  const projY = y1 + t * dy;
  return Math.hypot(x - projX, y - projY);
}

/** Normalize raw activity streams into stored (downsampled, aligned) arrays. */
export function normalizeStreams(raw: RawStreams): ActivityStreams {
  const length = Math.max(
    raw.time?.length ?? 0,
    raw.heartrate?.length ?? 0,
    raw.distance?.length ?? 0,
    raw.velocity_smooth?.length ?? 0,
    raw.cadence?.length ?? 0,
    raw.power?.length ?? 0,
    raw.altitude?.length ?? 0,
  );
  const stride = length > MAX_STREAM_POINTS ? Math.ceil(length / MAX_STREAM_POINTS) : 1;

  return {
    chartMethod: GAP_PRESERVING_CHART,
    latlng: simplifyLatLng(raw.latlng),
    timeSec: decimate(raw.time, MAX_STREAM_POINTS, stride),
    heartrate: decimate(raw.heartrate, MAX_STREAM_POINTS, stride),
    cadence: decimate(raw.cadence, MAX_STREAM_POINTS, stride),
    power: decimate(raw.power, MAX_STREAM_POINTS, stride),
    velocity: decimate(raw.velocity_smooth, MAX_STREAM_POINTS, stride),
    altitude: decimate(raw.altitude, MAX_STREAM_POINTS, stride),
    distanceM: decimate(raw.distance, MAX_STREAM_POINTS, stride),
  };
}

export function decouplingEvidence(streams: ActivityStreams) {
  const { timeSec: t, altitude } = streams;
  const hr = completeSamples(streams.heartrate), d = completeSamples(streams.distanceM);
  const method = 'speed-per-bpm-halves-v3';
  const coverage = { samples: t?.length ?? 0, durationSec: 0, terrainWindows: 0, assessedTerrainWindows: 0 };
  const missing = (reason: string, status: 'invalid' | 'unavailable' = 'unavailable') => ({
    value: null,
    status,
    reason,
    method,
    coverage,
    firstHalf: null,
    secondHalf: null,
  });
  if (t?.length && streams.chartMethod !== GAP_PRESERVING_CHART) return missing('chart_gap_handling_unverified');
  if (!t || !hr || !d) return missing('time_hr_or_distance_missing');
  if (t.length < 20 || hr.length !== t.length || d.length !== t.length)
    return missing('insufficient_aligned_samples');
  const end = t.length - 1;
  coverage.durationSec = t[end] - t[0];
  if (coverage.durationSec < 1200) return missing('under_20_minutes');
  if (classifyWorkout(streams.laps ?? []).classification !== 'unclassified')
    return missing('repeated_work_and_recovery_laps');
  if (!altitude || altitude.length !== t.length) return missing('terrain_unavailable');
  const midpoint = t[0] + coverage.durationSec / 2;
  const halves = [
    { sec: 0, metres: 0, beats: 0 },
    { sec: 0, metres: 0, beats: 0 },
  ];
  let windowStart = 0;
  let steepWindows = 0;
  const speeds: number[] = [];
  for (let i = 1; i <= end; i++) {
    const dt = t[i] - t[i - 1];
    const metres = d[i] - d[i - 1];
    if (
      !Number.isFinite(dt) ||
      dt <= 0 ||
      !Number.isFinite(metres) ||
      metres < 0 ||
      ![hr[i - 1], hr[i]].every((v) => Number.isFinite(v) && v >= 40 && v <= 240)
    ) {
      return missing('invalid_time_distance_hr_or_elevation', 'invalid');
    }
    if (dt > 30) return missing('time_gap_over_30_seconds');
    if (t[i] - t[windowStart] >= 60) {
      const distance = d[i] - d[windowStart];
      const speed = distance / (t[i] - t[windowStart]);
      if (speed < 1) return missing('pause_or_walking');
      coverage.terrainWindows++;
      const firstHeight = altitude[windowStart], lastHeight = altitude[i];
      if (measured(firstHeight) && measured(lastHeight) && altitude.slice(windowStart,i+1).filter(measured).length >= 0.9*(i-windowStart+1)) {
        coverage.assessedTerrainWindows++;
        if (Math.abs(lastHeight - firstHeight) / distance > 0.06) steepWindows++;
      }
      speeds.push(speed);
      windowStart = i;
    }
    const before = Math.max(0, Math.min(dt, midpoint - t[i - 1]));
    for (const [j, sec] of [before, dt - before].entries()) {
      if (!sec) continue;
      const half = halves[j];
      half.sec += sec;
      half.metres += (metres * sec) / dt;
      half.beats += hr[i - 1] * sec;
    }
  }
  if (coverage.assessedTerrainWindows < coverage.terrainWindows * 0.9) return missing('insufficient_elevation_coverage');
  if (steepWindows > coverage.assessedTerrainWindows * 0.1) return missing('variable_terrain');
  const mean = speeds.reduce((a, b) => a + b, 0) / speeds.length;
  const sd = Math.sqrt(speeds.reduce((sum, v) => sum + (v - mean) ** 2, 0) / speeds.length);
  if (sd / mean > 0.15 || speeds.some((v) => Math.abs(v / mean - 1) > 0.4)) return missing('variable_pace');
  const [firstHalf, secondHalf] = halves.map((half) => ({
    durationSec: half.sec,
    distanceM: half.metres,
    averageHeartRate: half.beats / half.sec,
    speedMps: half.metres / half.sec,
    speedPerBpm: half.metres / half.beats,
  }));
  if (Math.abs(firstHalf.speedMps / secondHalf.speedMps - 1) > 0.15) return missing('half_speeds_differ');
  return {
    value: Number((100 * (1 - secondHalf.speedPerBpm / firstHalf.speedPerBpm)).toFixed(1)),
    status: 'derived' as const,
    reason: null,
    method,
    coverage,
    firstHalf,
    secondHalf,
  };
}

export function computeDecoupling(streams: ActivityStreams): number | undefined {
  return decouplingEvidence(streams).value ?? undefined;
}
