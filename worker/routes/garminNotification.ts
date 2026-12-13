import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { timingSafeEqual } from 'hono/utils/buffer';
import { sha256 } from 'hono/utils/crypto';
import type { Env } from '../env';
import { dispatchGarminWorkflow } from '../garminDispatch';

export const garminNotification = new Hono<{ Bindings: Env }>();

garminNotification.post('/', bodyLimit({ maxSize: 512 }), async (c) => {
  const key = c.env.IFTTT_GARMIN_KEY;
  if (!key || !await timingSafeEqual(c.req.header('Authorization') ?? '', `Bearer ${key}`)) {
    return c.body(null, 401);
  }

  // IFTTT's LinkToActivity is only a deduplication key. Never fetch the URL.
  const link = (await c.req.text()).trim();
  const id = /^https?:\/\/(?:www\.)?strava\.com\/activities\/(\d{1,20})\/?(?:[?#].*)?$/.exec(link)?.[1];
  if (!id) return c.json({ error: 'Expected the Strava activity link.' }, 400);

  // Reserve before calling GitHub so concurrent deliveries share the same
  // budget. The next scheduled import covers bursts and failed dispatches.
  const db = c.env.lydiard;
  const [, reservation] = await db.batch([
    db.prepare("DELETE FROM garmin_notifications WHERE received_at < unixepoch('now', '-2 days')"),
    db.prepare(`
      INSERT INTO garmin_notifications (activity_hash, received_at)
      SELECT ?, unixepoch()
      WHERE (SELECT COUNT(*) FROM garmin_notifications WHERE received_at >= unixepoch('now', 'start of day')) < 8
        AND NOT EXISTS (SELECT 1 FROM garmin_notifications WHERE received_at > unixepoch() - 180)
      ON CONFLICT(activity_hash) DO NOTHING
    `).bind(await sha256(id)),
  ]);
  if (!reservation.meta.changes) return c.json({ status: 'skipped' });

  const result = await dispatchGarminWorkflow(c.env, 'lydiard-ifttt');
  return c.json({ status: result.alreadyRunning ? 'busy' : 'queued' }, 202);
});
