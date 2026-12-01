import type { ActivityLap, DataSource } from '../types';
import { classifyWorkout } from './workoutEvidence';

export interface ImportedActivity {
  id: string;
  name: string;
  type: string;
  date: Date;
  distanceKm: number | null;
  movingTimeSec: number | null;
  elapsedTimeSec: number | null;
  averageHeartRate?: number;
  averageCadenceSpm?: number;
  elevationGainM: number | null;
  relativeEffort?: number;
  hrvMs?: number;
  sleepHours?: number;
  localDay?: string;
  laps?: ActivityLap[];
  decouplingPct?: number;
  historicalDecouplingPct?: number;
}

export interface ImportedTrainingData {
  source: DataSource;
  fileName: string;
  importedAt: string;
  activityCount: number;
  runCount: number;
  weekCount: number;
  dateRangeLabel: string;
  warnings: string[];
  weeks: EvidenceWeek[];
}

export function isUsefulHeartRate(value?: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 80 && value <= 220;
}

export function isFinitePositive(value?: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export interface RecoveryDay {
  day: string;
  source: string;
  hrvMs: number | null;
  sleepHours: number | null;
}

export function monday(day: string) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

function average(numbers: Array<number | null | undefined>) {
  const values = numbers.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

export type EvidenceWeek = ReturnType<typeof summarizeWeek>;

function summarizeWeek(weekStart: string, runs: ImportedActivity[], days: RecoveryDay[]) {
  const distances = runs.map((r) => r.distanceKm).filter((v): v is number => v !== null && Number.isFinite(v));
  const distanceKm = distances.length === runs.length ? distances.reduce((n, v) => n + v, 0) : null;
  const durations = runs.map((r) => r.movingTimeSec).filter((v): v is number => v !== null && Number.isFinite(v));
  const durationSec = durations.length === runs.length ? durations.reduce((n, v) => n + v, 0) : null;
  const drift = runs.filter((r) => Number.isFinite(r.decouplingPct) && r.movingTimeSec !== null && r.movingTimeSec > 0);
  const driftWeight = drift.reduce((n, r) => n + r.movingTimeSec!, 0);
  const workouts = runs.map((run) => ({ activityId: run.id, ...classifyWorkout(run.laps ?? []) }));
  const lapActivities = runs.filter((r) => r.laps?.length);
  const roleSeconds = { work: 0, stride: 0, recovery: 0, warmup: 0, cooldown: 0, unclassified: 0 };
  workouts.forEach((workout, index) => {
    runs[index].laps?.forEach((lap, i) => {
      roleSeconds[workout.roles[i]] += lap.durationSec;
    });
  });
  const elevationActivities = runs.filter((r) => r.elevationGainM !== null && Number.isFinite(r.elevationGainM) && r.elevationGainM >= 0);
  const known = workouts.filter((w) => w.classification !== 'unclassified');
  const quality = known.filter(
    (w) => w.classification === 'structured_intervals' || w.classification === 'hill_repetitions',
  );
  const sources = [...new Set(days.map((day) => day.source))];
  const recoveryBySource = sources.map((source) => {
    const nights = days.filter((day) => day.source === source);
    return {
      source,
      hrvMs: average(nights.map((day) => day.hrvMs)),
      sleepHours: average(nights.map((day) => day.sleepHours)),
    };
  });
  const runsByDay = new Map<string, number>();
  for (const run of runs) {
    const day = run.localDay ?? run.date.toISOString().slice(0, 10);
    runsByDay.set(day, (runsByDay.get(day) ?? 0) + 1);
  }
  return {
    method: 'weekly-running-evidence-v1' as const,
    weekStart,
    year: Number(weekStart.slice(0, 4)),
    distanceKm,
    durationSec,
    durationHours: durationSec === null ? null : durationSec / 3600,
    activityCount: runs.length,
    runningDays: runsByDay.size,
    doubleDays: [...runsByDay.values()].filter((count) => count >= 2).length,
    longestRunSec: durationSec === null ? null : Math.max(...durations),
    meanRunPaceSecPerKm:
      distanceKm !== null && distanceKm > 0 && durationSec !== null ? durationSec / distanceKm : null,
    longRunKm: distanceKm === null ? null : Math.max(...distances),
    sourceActivityIds: runs.map((r) => r.id),
    hrPaceDecouplingPct: driftWeight
      ? drift.reduce((n, r) => n + r.decouplingPct! * r.movingTimeSec!, 0) / driftWeight
      : null,
    historicalDecoupling: runs
      .filter((r) => Number.isFinite(r.historicalDecouplingPct))
      .map((r) => ({
        activityId: r.id,
        value: r.historicalDecouplingPct,
        unit: '%',
        method: 'legacy-chart-halves-v1',
        eligibility: 'unverified',
      })),
    hrvMs: recoveryBySource.length === 1 ? recoveryBySource[0].hrvMs : null,
    sleepHours: recoveryBySource.length === 1 ? recoveryBySource[0].sleepHours : null,
    recoveryBySource,
    recoveryDays: days,
    qualitySessions: known.length ? quality.length : null,
    elevationGainM:
      elevationActivities.length === runs.length ? runs.reduce((n, r) => n + r.elevationGainM!, 0) : null,
    roleSeconds: lapActivities.length ? roleSeconds : null,
    qualitySessionIds: quality.map((w) => w.activityId),
    coverage: {
      classifiedActivities: known.length,
      elevationActivities: elevationActivities.length,
      lapActivities: lapActivities.length,
      distanceActivities: distances.length,
      movingTimeActivities: durations.length,
      decouplingActivityIds: drift.map((r) => r.id),
      hrvDays: new Set(days.filter((d) => d.hrvMs != null).map((d) => d.day)).size,
      sleepDays: new Set(days.filter((d) => d.sleepHours != null).map((d) => d.day)).size,
      runDays: new Set(runs.map((r) => r.localDay ?? r.date.toISOString().slice(0, 10))).size,
    },
  };
}

export function deriveStoredWeeklyFeatures(
  activities: ImportedActivity[],
  recoveries: RecoveryDay[] = [],
): EvidenceWeek[] {
  const grouped = new Map<string, ImportedActivity[]>();
  const days = new Map<string, RecoveryDay[]>();
  for (const recovery of recoveries) {
    const week = monday(recovery.day);
    if (!days.has(week)) days.set(week, []);
    days.get(week)!.push(recovery);
  }
  for (const run of activities) {
    if (!/run|jog/i.test(run.type)) continue;
    const week = monday(run.localDay ?? run.date.toISOString().slice(0, 10));
    if (!grouped.has(week)) grouped.set(week, []);
    grouped.get(week)!.push(run);
  }
  return [...grouped]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, runs]) => summarizeWeek(week, runs, days.get(week) ?? []));
}

export function buildImportedTrainingFromActivities(
  activities: ImportedActivity[],
  source: DataSource,
  fileName: string,
): ImportedTrainingData {
  const byDay = new Map<string, RecoveryDay>();
  for (const r of activities) {
    if (!isFinitePositive(r.hrvMs) && !isFinitePositive(r.sleepHours)) continue;
    const day = r.localDay ?? r.date.toISOString().slice(0, 10);
    const prev = byDay.get(day);
    byDay.set(day, {
      day,
      source,
      hrvMs: r.hrvMs ?? prev?.hrvMs ?? null,
      sleepHours: r.sleepHours ?? prev?.sleepHours ?? null,
    });
  }
  const weeks = deriveStoredWeeklyFeatures(activities, [...byDay.values()]);
  if (!weeks.length) throw new Error('No recorded running activities in this file.');
  return {
    source,
    fileName,
    importedAt: new Date().toISOString(),
    activityCount: activities.length,
    runCount: weeks.reduce((n, w) => n + w.activityCount, 0),
    weekCount: weeks.length,
    dateRangeLabel: weeks[0].weekStart + ' – ' + weeks.at(-1)!.weekStart,
    warnings: [],
    weeks,
  };
}
