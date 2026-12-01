import type { ImportedTrainingData } from './importActivities';

const STORAGE_KEY = 'lydiard.importedTraining.v1';

export function loadImportedTraining(): ImportedTrainingData | null {
  const raw = window.localStorage.getItem(STORAGE_KEY);

  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as ImportedTrainingData;

    if (!Array.isArray(parsed.weeks) || parsed.weeks.length === 0) {
      return null;
    }

    // Older saved imports retained weekly summaries without the input readings.
    // The placeholders cannot be distinguished from actual HRV/sleep values.
    parsed.weeks = parsed.weeks.map(week => week.paceBasis ? week : {
      ...week,
      hrvMs: null, sleepHours: null, hrPaceDecouplingPct: null, qualitySessions: null,
      easyHeartRate: null,
      paceBasis: 'Historical pace estimate from run summaries with varying average heart rates.',
      dataCompleteness: {
        heartRate: week.dataCompleteness?.heartRate ?? false,
        cadence: week.dataCompleteness?.cadence ?? false, recovery: false, streams: false,
      },
    });
    return parsed;
  } catch {
    return null;
  }
}

export function saveImportedTraining(training: ImportedTrainingData): void {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(training));
}

export function clearImportedTraining(): void {
  window.localStorage.removeItem(STORAGE_KEY);
}
