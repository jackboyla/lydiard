import { GAP_PRESERVING_CHART } from '../src/types';
import { completeSamples } from '../src/data/sensorSeries';
import { getStreams, runningTypeSql } from './db';
import { bad, numeric, page, type EvidenceContext } from './evidencePage';
import { classifyWorkout } from '../src/data/workoutEvidence';
import type { ActivityStreams } from '../src/types';

type Controls = {
  minHr: number | null;
  maxHr: number | null;
  minWatts: number | null;
  maxWatts: number | null;
  maxAbsGrade: number | null;
  startSec: number;
  endSec: number | null;
};
function within(value: number | null, low: number | null, high: number | null) {
  return (
    (low === null || (value !== null && value >= low)) && (high === null || (value !== null && value <= high))
  );
}

/** Non-overlapping windows, time-weighted readings, no interpolation across missing samples. */
export function comparableSegments(s: ActivityStreams, criteria: Controls) {
  const t = s.timeSec ?? [],
    d = s.distanceM ?? [],
    windows = [];
  if (!t.length || d.length !== t.length || classifyWorkout(s.laps ?? []).classification !== 'unclassified')
    return [];
  if (!t.every((v, i) => Number.isFinite(v) && (i === 0 || v > t[i - 1]))) return [];
  let i = 0;
  while (i < t.length - 1) {
    const first = i;
    while (i < t.length - 1 && t[i] - t[first] < 300) i++;
    const elapsed = t[i] - t[first],
      distance = (d[i] ?? NaN) - (d[first] ?? NaN);
    if (
      !Number.isFinite(elapsed) ||
      elapsed < 300 ||
      elapsed > 315 ||
      !(distance > 0) ||
      t[first] < criteria.startSec ||
      (criteria.endSec !== null && t[i] > criteria.endSec)
    )
      continue;
    let valid = true,
      hrTime = 0,
      wattsTime = 0,
      hr = 0,
      watts = 0;
    for (let j = first + 1; j <= i; j++) {
      const dt = t[j] - t[j - 1],
        dd = (d[j] ?? NaN) - (d[j - 1] ?? NaN);
      if (
        !(
          dt > 0 &&
          dt <= 15 &&
          Number.isFinite(d[j]) &&
          Number.isFinite(d[j - 1]) &&
          dd > 0 &&
          dd / dt >= (0.65 * distance) / elapsed &&
          dd / dt <= (1.35 * distance) / elapsed
        )
      ) {
        valid = false;
        break;
      }
      const h = s.heartrate?.length === t.length ? s.heartrate[j] : null;
      const w = s.power?.length === t.length ? s.power[j] : null;
      if (h !== null && Number.isFinite(h) && h > 0) {
        hr += h * dt;
        hrTime += dt;
      }
      if (w !== null && Number.isFinite(w) && w > 0) {
        watts += w * dt;
        wattsTime += dt;
      }
    }
    const meanHr = hrTime === elapsed ? hr / elapsed : null,
      meanWatts = wattsTime === elapsed ? watts / elapsed : null;
    const heights = completeSamples(s.altitude?.length === t.length ? s.altitude.slice(first, i + 1) : undefined);
    const gradePct = heights?.every((v) => Number.isFinite(v))
      ? (100 * (heights.at(-1)! - heights[0])) / distance
      : null;
    // Use total vertical travel for the filter so opposite slopes cannot cancel.
    const absoluteGrade = heights?.every((v) => Number.isFinite(v))
      ? (100 * heights.slice(1).reduce((sum, h, k) => sum + Math.abs(h - heights[k]), 0)) / distance
      : null;
    if (
      !valid ||
      !within(meanHr, criteria.minHr, criteria.maxHr) ||
      !within(meanWatts, criteria.minWatts, criteria.maxWatts) ||
      !within(absoluteGrade, null, criteria.maxAbsGrade)
    )
      continue;
    windows.push({
      startSec: t[first],
      endSec: t[i],
      meanHr,
      meanWatts,
      speedMps: distance / elapsed,
      gradePct,
      absoluteGradePct: absoluteGrade,
      speedPerBpm: meanHr === null ? null : distance / elapsed / meanHr,
      powerPerBpm: meanHr !== null && meanWatts !== null ? meanWatts / meanHr : null,
      coverage: { heartRate: hrTime / elapsed, power: wattsTime / elapsed, samples: i - first + 1 },
    });
  }
  return windows;
}

type Coordinate = [number, number];

function separation(a: Coordinate, b: Coordinate) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b[0] - a[0]) * rad) / 2) ** 2 +
    Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(((b[1] - a[1]) * rad) / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

// Simplified GPS is independently sampled. Compare whole routes at equal
// fractions of geometric distance without attaching coordinates to chart times.
export function routeProfile(points: Coordinate[] | undefined) {
  if (
    !points ||
    points.length < 3 ||
    points.some((p) => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite))
  )
    return null;
  const length = [0];
  for (let i = 1; i < points.length; i++) length.push(length[i - 1] + separation(points[i - 1], points[i]));
  const total = length[length.length - 1];
  if (total <= 0) return null;
  const positions: Coordinate[] = [];
  let i = 1;
  for (let k = 0; k <= 20; k++) {
    const target = (k * total) / 20;
    while (i < points.length - 1 && length[i] < target) i++;
    const fraction = (target - length[i - 1]) / (length[i] - length[i - 1] || 1);
    positions.push([
      points[i - 1][0] + fraction * (points[i][0] - points[i - 1][0]),
      points[i - 1][1] + fraction * (points[i][1] - points[i - 1][1]),
    ]);
  }
  return { total, positions };
}

export async function comparableRuns(c: EvidenceContext) {
  const routeActivityId = c.req.query('routeActivityId');
  const reference = routeActivityId
    ? routeProfile((await getStreams(c.env.lydiard, routeActivityId))?.latlng)
    : null;
  if (routeActivityId && !reference) bad('Reference activity requires a recorded route.');
  const criteria = {
    routeActivityId: routeActivityId ?? null,
    minHr: numeric(c, 'minHr', 1, 300),
    maxHr: numeric(c, 'maxHr', 1, 300),
    minWatts: numeric(c, 'minWatts', 1, 3000),
    maxWatts: numeric(c, 'maxWatts', 1, 3000),
    maxAbsGrade: numeric(c, 'maxAbsGrade', 0, 100),
    startSec: numeric(c, 'startSec', 0, 1e8) ?? 0,
    endSec: numeric(c, 'endSec', 0, 1e8),
  };
  if (
    criteria.minHr === null &&
    criteria.maxHr === null &&
    criteria.minWatts === null &&
    criteria.maxWatts === null
  )
    bad('Specify a heart-rate or power band.');
  if (
    (criteria.minHr ?? 0) > (criteria.maxHr ?? Infinity) ||
    (criteria.minWatts ?? 0) > (criteria.maxWatts ?? Infinity) ||
    criteria.startSec > (criteria.endSec ?? Infinity)
  )
    bad('Reversed comparison bounds.');
  const runs = await page(
    c,
    { table: 'activities', select: 'id,start_date', date: 'start_date', id: 'id', where: [runningTypeSql] },
    8,
  );
  const records = [];
  for (const a of runs.records) {
    const streams = await getStreams(c.env.lydiard, String(a.id));
    if (reference) {
      const candidate = routeProfile(streams?.latlng);
      if (
        !candidate ||
        Math.abs(candidate.total / reference.total - 1) > 0.05 ||
        candidate.positions.some((point, i) => separation(point, reference.positions[i]) > 100)
      )
        continue;
    }
    if (streams?.chartMethod===GAP_PRESERVING_CHART)
      for (const segment of comparableSegments(streams, criteria))
        records.push({ activityId: a.id, startDate: a.start_date, ...segment });
  }
  return c.json({
    records,
    nextCursor: runs.nextCursor,
    criteria,
    method: 'steady-300s-v1',
    limitations: [
      routeActivityId
        ? 'Route filter: geometric length within 5% and 21 ordered distance fractions within 100 m of the reference. This checks whole-route similarity on simplified GPS.'
        : 'No route matching requested.',
      'Legacy charts with unverified gap handling are excluded.',
      'Each page examines up to eight runs. An empty page can have a next cursor.',
      'Segments use five minutes of steady movement. Every distance increment must be within 35% of mean speed. Gaps over 15 s and detected interval/stride sessions are excluded.',
      'Bounds apply to time-weighted mean HR and power. Grade filtering uses absolute vertical travel divided by distance. Weather and device equivalence are unverified.',
    ],
  });
}
