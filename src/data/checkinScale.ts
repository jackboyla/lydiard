// These four source fields increase with well-being. Forms display difficulty instead.
export function difficultyRating(field: string, value: number): number {
  return ['legFreshness', 'energy', 'motivation', 'sleepQuality'].includes(field) ? 6 - value : value;
}
