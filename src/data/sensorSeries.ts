import type { SensorSeries } from '../types';

export function measured(value: number | null): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** For calculations that require every timestamp to have a measurement. */
export function completeSamples(series?: SensorSeries): number[] | undefined {
  return series?.length && series.every(measured) ? series : undefined;
}
