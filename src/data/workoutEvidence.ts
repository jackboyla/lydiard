import { measured, completeSamples } from './sensorSeries';
import type { ActivityLap, ActivityStreams } from '../types';

type Role = 'work' | 'stride' | 'recovery' | 'warmup' | 'cooldown' | 'unclassified';
type Lap = ActivityLap & { averageGradePct?: number | null };
function speed(lap: ActivityLap | undefined) {
  return lap && lap.durationSec > 0 && lap.distanceM > 0 ? lap.distanceM / lap.durationSec : null;
}

/** Find repeated fast laps bracketed by slower laps. Leave physiological intent unknown. */
export function classifyWorkout(laps: Lap[]) {
  const roles: Role[] = laps.map(() => 'unclassified');
  const peaks: number[] = [];
  for (let i = 1; i < laps.length - 1; i++) {
    const v = speed(laps[i]),
      prev = speed(laps[i - 1]),
      next = speed(laps[i + 1]);
    if (v && prev && next && v >= 1.15 * Math.max(prev, next) && laps[i].durationSec >= 8) peaks.push(i);
  }
  // An isolated fast split or alternating auto-km laps give weak evidence of a workout.
  const repeated = peaks.filter((i, p) =>
    [peaks[p - 1], peaks[p + 1]].some(
      (j) =>
        j !== undefined &&
        Math.abs(i - j) === 2 &&
        Math.abs(laps[i].durationSec - laps[j].durationSec) <= 0.3 * Math.max(laps[i].durationSec, laps[j].durationSec),
    ),
  );
  const autoKm = laps.length > 2 && laps.slice(0, -1).every((l) => Math.abs(l.distanceM - 1000) < 15);
  if (!autoKm)
    for (const i of repeated) {
      roles[i] = laps[i].durationSec <= 25 ? 'stride' : 'work';
      if (repeated.includes(i + 2)) roles[i + 1] = 'recovery';
    }
  if (!autoKm && repeated.length) {
    if (repeated[0] === 1 && laps[0].durationSec >= 120) roles[0] = 'warmup';
    if (repeated.at(-1) === laps.length - 2 && laps.at(-1)!.durationSec >= 120) roles[laps.length - 1] = 'cooldown';
  }
  const work = laps.filter((_, i) => roles[i] === 'work'),
    strides = laps.filter((_, i) => roles[i] === 'stride');
  const hill = (set: Lap[]) => set.length >= 2 && set.every((l) => l.averageGradePct != null && l.averageGradePct >= 2);
  const classification = work.length
    ? hill(work)
      ? 'hill_repetitions'
      : 'structured_intervals'
    : strides.length
      ? hill(strides)
        ? 'hill_sprints'
        : 'strides'
      : 'unclassified';
  return {
    classification,
    roles,
    workLapIndices: work.map((l) => l.index),
    recoveryLapIndices: laps.filter((_, i) => roles[i] === 'recovery').map((l) => l.index),
    method: 'recorded-lap-speed-contrast-v1',
    limitations: [
      'Lap boundaries are recorded. Roles are inferred from repeated laps at least 15% faster than both neighbours with durations within 30%.',
      'Warm-up and cool-down are inferred only for slower opening or closing laps of at least two minutes adjacent to a repetition.',
      'A short fast lap (up to 25 s) is labelled a stride. Pace alone cannot establish intent, threshold or VO2 intensity.',
    ],
  };
}

export function enrichLaps(
  laps: ActivityLap[],
  s: ActivityStreams,
) {
  const t = s.timeSec ?? [],
    alt = s.altitude,
    cad = s.cadence;
  let start: number | null = 0,
    point = 0;
  return laps.map((l) => {
    const stop: number | null =
      start !== null && l.elapsedSec !== undefined && l.elapsedSec > 0 ? start + l.elapsedSec : null;
    while (start !== null && point < t.length && t[point] < start) point++;
    const begin = point;
    while (stop !== null && point < t.length && t[point] <= stop) point++;
    const indices = point - begin;
    const contiguous = t
      .slice(begin + 1, point)
      .every((stamp, i) => stamp > t[begin + i] && stamp - t[begin + i] <= 15);
    const covered =
      start !== null && stop !== null && indices >= 2 && contiguous && t[point - 1] - t[begin] >= 0.8 * (stop - start);
    const heights = completeSamples(covered && alt?.length === t.length ? alt.slice(begin, point) : undefined) ?? [];
    const cadences =
      covered && cad?.length === t.length ? cad.slice(begin, point).filter((v): v is number => measured(v) && v > 0) : [];
    const validHeights = heights.length >= 2 && heights.every((v) => Number.isFinite(v));
    let gain = 0,
      loss = 0;
    for (let i = 1; i < heights.length; i++) {
      const d = heights[i] - heights[i - 1];
      gain += Math.max(d, 0);
      loss += Math.max(-d, 0);
    }
    const peak = (recorded: number | undefined, series: (number | null)[] | undefined) => {
      if (recorded !== undefined && Number.isFinite(recorded)) return { value: recorded, source: 'recorded lap' };
      const samples = completeSamples(covered && series?.length === t.length ? series.slice(begin, point) : undefined) ?? [];
      if (!samples.length || !samples.every((v) => Number.isFinite(v) && v >= 0))
        return { value: null, source: 'unavailable' };
      return { value: Math.max(...samples), source: 'display samples' };
    };
    const velocity = completeSamples(covered && s.velocity?.length === t.length ? s.velocity.slice(begin, point) : undefined) ?? [];
    const validVelocity = velocity.length >= 2 && velocity.every((v) => Number.isFinite(v) && v >= 0);
    let slowMovingSec = 0;
    for (let i = 1; i < velocity.length; i++)
      if (velocity[i - 1] > 0 && velocity[i - 1] <= 2) slowMovingSec += t[begin + i] - t[begin + i - 1];
    const netHeight = validHeights ? heights.at(-1)! - heights[0] : null;
    const result = {
      peakHeartRate: peak(l.maxHeartRate, s.heartrate),
      peakPower: peak(l.maxPower, s.power),
      timerPausedSec:
        l.elapsedSec !== undefined && l.durationSec > 0 && l.elapsedSec >= l.durationSec
          ? l.elapsedSec - l.durationSec
          : null,
      slowMovingSec: validVelocity ? slowMovingSec : null,
      terrainDirection:
        netHeight === null ? null : netHeight > 0 ? 'net ascent' : netHeight < 0 ? 'net descent' : 'level endpoints',
      ...l,
      startSec: start,
      endSec: stop,
      paceSecPerKm: l.distanceM > 0 && l.durationSec > 0 ? (1000 * l.durationSec) / l.distanceM : null,
      streamCoverage: { samples: indices, meetsWindowCoverage: covered },
      elevationGainM: validHeights ? gain : null,
      elevationLossM: validHeights ? loss : null,
      averageGradePct: validHeights && l.distanceM > 0 ? (100 * (heights.at(-1)! - heights[0])) / l.distanceM : null,
      averageCadenceSpm:
        cadences.length === indices && indices > 0 ? cadences.reduce((a, b) => a + b, 0) / indices : null,
    };
    start = stop;
    return result;
  });
}
