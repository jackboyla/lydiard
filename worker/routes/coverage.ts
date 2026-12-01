import { Hono } from 'hono';
import { range } from '../evidencePage';
import type { Env } from '../env';

export function coverageRoutes() {
  const app = new Hono<{ Bindings: Env }>();
  app.get('/data-coverage', async (c) => {
    const { from, to } = range(c);
    if (!from || !to) return c.json({ error: 'Supply both from and to.' }, 400);
    const first = Date.parse(from);
    const last = Date.parse(to);
    const days = (last - first) / 86_400_000 + 1;
    if (!Number.isInteger(days) || days < 1 || days > 31) {
      return c.json({ error: 'Supply from and to as calendar dates spanning 1 to 31 inclusive days.' }, 400);
    }
    const until = new Date(last + 86_400_000).toISOString().slice(0, 10);
    const db = c.env.lydiard;
    const runs = db.prepare(`SELECT count(*) AS activities,
      count(a.average_heartrate) AS withSummaryHeartRate, count(a.average_watts) AS withSummaryPower,
      count(CASE WHEN json_array_length(s.time_s)>0 THEN 1 END) AS withStoredChart,
      count(CASE WHEN EXISTS (SELECT 1 FROM activity_sources r WHERE r.activity_id=a.id AND r.kind='garmin-metrics') THEN 1 END) AS withArchivedRecords,
      count(CASE WHEN json_array_length(s.laps)>0 THEN 1 END) AS withLaps,
      count(f.activity_id) AS withFeedback
      FROM activities a LEFT JOIN activity_streams s ON s.activity_id=a.id
      LEFT JOIN activity_feedback f ON f.activity_id=a.id WHERE a.start_date>=? AND a.start_date<?`).bind(from, until);
    const daysAndGym = db.prepare(`SELECT
      (SELECT count(*) FROM (SELECT day FROM daily_recovery WHERE day BETWEEN ?1 AND ?2 UNION SELECT day FROM recovery_sources WHERE day BETWEEN ?1 AND ?2)) AS daysWithRecovery,
      (SELECT count(*) FROM daily_checkins WHERE day BETWEEN ?1 AND ?2) AS daysWithCheckin,
      (SELECT count(*) FROM gym_sessions WHERE start_date>=?1 AND start_date<?3) AS gymSessions`).bind(from, to, until);
    const [activity, calendar] = await db.batch<Record<string, number>>([runs, daysAndGym]);
    return c.json({ from, to, days, ...activity.results[0], ...calendar.results[0] });
  });
  return app;
}
