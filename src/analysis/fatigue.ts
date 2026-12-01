export function formatPace(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) {
    return '-/km';
  }
  const roundedSeconds = Math.round(totalSeconds);
  const minutes = Math.floor(roundedSeconds / 60);
  const seconds = (roundedSeconds % 60)
    .toString()
    .padStart(2, '0');

  return `${minutes}:${seconds}/km`;
}

export function median(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const midpoint = Math.floor(sorted.length / 2);

  if (sorted.length % 2 === 0) {
    return (sorted[midpoint - 1] + sorted[midpoint]) / 2;
  }

  return sorted[midpoint];
}

export function robustSpread(values: number[], baseline: number): number {
  if (values.length < 2) {
    return Math.max(Math.abs(baseline) * 0.02, 1);
  }

  const deviations = values.map((value) => Math.abs(value - baseline));
  const mad = median(deviations) * 1.4826;
  const minimumUsefulSpread = Math.max(Math.abs(baseline) * 0.015, 0.2);

  return Math.max(mad, minimumUsefulSpread);
}
