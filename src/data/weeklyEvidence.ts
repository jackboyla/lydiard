import type { ActivityLap, WorkoutIntent } from '../types';

export function monday(day: string): string {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

interface WeekRun {
  id: string;
  name: string | null;
  localDay: string;
  distanceKm: number | null;
  movingTimeSec: number | null;
  elevationGainM: number | null;
  decouplingPct?: number | null;
  declaredWorkoutType?: string | null;
  laps?: ActivityLap[];
}

/** A run title can declare intent. Only a repeated work/recovery pattern adds evidence from laps. */
export function workoutIntent(name: string | null, laps: ActivityLap[] = [], declared?: string | null): WorkoutIntent {
  if (declared) {
    if (['easy_continuous', 'recovery_run', 'easy_with_strides'].includes(declared)) return 'declared_easy';
    if (['threshold_intervals', 'high_intensity_intervals', 'hill_repetitions', 'race', 'time_trial'].includes(declared))
      return 'declared_quality';
    return 'unclassified';
  }
  const title = name ?? '';
  const qualityTitle = /\b(threshold|intervals?|tempo|fartlek|race|hill reps?)\b/i.test(title);
  const easyTitle = /\b(easy|recovery)\b/i.test(title);
  const autoKm = laps.length > 2 && laps.slice(0, -1).every(lap => Math.abs(lap.distanceM - 1000) < 15);
  let previousWork = -2;
  for (let i = 1; !autoKm && i + 1 < laps.length; i++) {
    const [before, work, after] = laps.slice(i - 1, i + 2);
    if (work.index !== before.index + 1 || after.index !== work.index + 1) continue;
    if (![before, work, after].every(l => l.distanceM > 0 && l.durationSec > 0) || work.durationSec <= 25) continue;
    const speed = work.distanceM / work.durationSec;
    if (speed < 1.15 * Math.max(before.distanceM / before.durationSec, after.distanceM / after.durationSec)) continue;
    if (i - previousWork === 2) {
      const previousDuration = laps[previousWork].durationSec;
      if (Math.abs(previousDuration - work.durationSec) <= 0.3 * Math.max(previousDuration, work.durationSec))
        return 'repeated_work_laps';
    }
    previousWork = i;
  }
  if (qualityTitle && !easyTitle) return 'declared_quality';
  if (easyTitle && !qualityTitle) return 'declared_easy';
  return 'unclassified';
}

export function summarizeRuns(runs: WeekRun[]) {
  const sumField = (field: 'distanceKm' | 'movingTimeSec' | 'elevationGainM') =>
    runs.every(run => run[field] != null && Number.isFinite(run[field]) && run[field]! >= 0)
      ? runs.reduce((n, run) => n + run[field]!, 0) : null;
  const distanceKm = sumField('distanceKm');
  const durationSec = sumField('movingTimeSec');
  const drift = runs.filter(r => Number.isFinite(r.decouplingPct) && (r.movingTimeSec ?? 0) > 0);
  const driftSeconds = drift.reduce((n, r) => n + r.movingTimeSec!, 0);
  const workouts = runs.map(run => ({
    id: run.id, declaredWorkoutType: run.declaredWorkoutType ?? null, intent: workoutIntent(run.name, run.laps, run.declaredWorkoutType),
  }));
  const quality = workouts.filter(w => w.intent === 'declared_quality' || w.intent === 'repeated_work_laps');
  const easy = runs.filter((_, i) => workouts[i].intent === 'declared_easy');
  const easyDistance = easy.reduce((n, r) => n + (r.distanceKm ?? 0), 0);
  const unknown = workouts.filter(w => w.intent === 'unclassified');
  return {
    activityCount: runs.length,
    sourceActivityIds: runs.map(run => run.id),
    runningDays: new Set(runs.map(run => run.localDay)).size,
    distanceKm, durationSec,
    durationHours: durationSec === null ? null : durationSec / 3600,
    longRunKm: distanceKm === null ? null : Math.max(...runs.map(run => run.distanceKm!)),
    elevationGainM: sumField('elevationGainM'),
    meanRunPaceSecPerKm: distanceKm !== null && distanceKm > 0 && durationSec !== null ? durationSec / distanceKm : null,
    easyPaceSecPerKm: easyDistance > 0 && easy.every(r => r.distanceKm !== null && r.movingTimeSec !== null)
      ? easy.reduce((n, r) => n + r.movingTimeSec!, 0) / easyDistance : null,
    paceBasis: 'Moving time divided by measured distance. Easy pace includes explicitly named easy or recovery runs only; heart rate is unconstrained.',
    hrPaceDecouplingPct: driftSeconds ? drift.reduce((n, r) => n + r.decouplingPct! * r.movingTimeSec!, 0) / driftSeconds : null,
    decouplingMethod: 'Moving-time-weighted signed change in speed per heartbeat from stored first/second-half estimates; workouts and hills may affect the comparison.',
    decouplingActivityIds: drift.map(r => r.id),
    workouts,
    qualitySessions: unknown.length ? null : quality.length,
    identifiedQualitySessions: quality.length,
    unclassifiedSessions: unknown.length,
  };
}
