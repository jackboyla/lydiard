import { deriveStoredWeeklyFeatures, monday } from '../src/data/deriveWeekly';
import { getWeeklyRecoveryInputs, localWeekSql, runningTypeSql, weeklyRuns } from './db';
import { bad, numeric, range, type EvidenceContext } from './evidencePage';

export async function weeks(c: EvidenceContext) {
  const { from, to } = range(c);
  const limit = numeric(c, 'limit', 1, 52, true) ?? 16;
  const cursor = c.req.query('cursor');
  if (
    cursor &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(cursor) || !Number.isFinite(Date.parse(cursor)) || monday(cursor) !== cursor)
  ) {
    bad('Invalid weekly cursor.');
  }
  const { results } = await c.env.lydiard
    .prepare(
      `
    SELECT DISTINCT ${localWeekSql} AS week FROM activities
    WHERE ${localWeekSql} BETWEEN ?1 AND ?2 AND ${localWeekSql} > ?3 AND ${runningTypeSql}
    ORDER BY week LIMIT ?4
  `,
    )
    .bind(from ? monday(from) : '0001', to ? monday(to) : '9999', cursor || '', limit + 1)
    .all<{ week: string }>();
  if (!results.length) return c.json({ records: [], nextCursor: null });
  const first = results[0].week,
    last = results[Math.min(limit, results.length) - 1].week;
  const sunday = new Date(Date.parse(last) + 6 * 86400000).toISOString().slice(0, 10);
  const [runs, recovery] = await Promise.all([
    weeklyRuns(c.env.lydiard, first, last),
    getWeeklyRecoveryInputs(c.env.lydiard, first, sunday),
  ]);
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: c.env.CHECKIN_TIME_ZONE || 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const records = deriveStoredWeeklyFeatures(runs, recovery).map((w) => ({
    ...w,
    runCount: w.activityCount,
    activityIds: w.sourceActivityIds,
    daysElapsed: Math.min(
      7,
      Math.max(0, 1 + Math.floor((Date.parse(today) - Date.parse(w.weekStart)) / 86400000)),
    ),
  }));
  return c.json({
    records,
    nextCursor: results.length > limit ? last : null,
    rangeBasis: 'Full local Monday–Sunday weeks intersecting from/to.',
  });
}
