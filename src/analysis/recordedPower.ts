export const powerDurations = [10, 30, 60, 180, 300, 600, 1200, 1800, 3600];
export type PowerPeak = { duration: number; watts: number; endSec: number; activityId: string };
export function recordedPowerPeaks(
  activityId: string,
  samples: { timeSec: number | null; watts: number | null }[],
) {
  const best = new Map<number, PowerPeak>();
  let sums = [0],
    previous: number | null = null;
  for (const sample of samples) {
    if (
      sample.timeSec == null ||
      !Number.isFinite(sample.timeSec) ||
      sample.watts == null ||
      !Number.isFinite(sample.watts) ||
      sample.watts < 0 ||
      sample.watts > 2000
    ) {
      previous = null;
      sums = [0];
      continue;
    }
    if (previous === null || sample.timeSec - previous !== 1) {
      previous = sample.timeSec;
      sums = [0];
      continue;
    }
    previous = sample.timeSec;
    sums.push(sums[sums.length - 1] + sample.watts);
    const count = sums.length - 1;
    for (const duration of powerDurations) {
      if (count < duration) continue;
      const watts = (sums[count] - sums[count - duration]) / duration;
      if (!best.has(duration) || watts > best.get(duration)!.watts)
        best.set(duration, { activityId, duration, watts, endSec: sample.timeSec });
    }
  }
  return [...best.values()];
}
