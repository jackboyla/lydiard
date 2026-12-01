import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { ExecutionContext, ScheduledController } from '@cloudflare/workers-types';
import type { Env } from './env';
import { buildOpenApiDocument } from './openapi';
import { publicRoutes } from './routes/public';
import { agentRoutes } from './routes/agent';
import { authRoutes } from './routes/auth';
import { ingestRoutes } from './routes/ingest';
import { dispatchFitbitWorkflow, dispatchGarminWorkflow } from './garminDispatch';
import { checkinPageRoutes, sendDailyCheckinIfDue, whatsappWebhookRoutes } from './checkins';

const app = new Hono<{ Bindings: Env }>();

// Browser CORS for the Pages frontend. Agent calls are server-to-server (CORS-exempt).
app.use('/api/*', (c, next) => {
  const origin = c.env.APP_ORIGIN || new URL(c.req.url).origin;
  return cors({
    origin,
    allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-Lydiard-Key'],
  })(c, next);
});

app.use('/api/*', async (c,next)=>{
  c.header('Cache-Control','private, no-store');
  // Ingest and signed webhooks have separate credentials and request budgets.
  if (!c.req.path.startsWith('/api/ingest/') && !c.req.path.startsWith('/api/whatsapp/')) {
    if (c.env.EVIDENCE_LIMITER && !(await c.env.EVIDENCE_LIMITER.limit({key:c.req.header('CF-Connecting-IP') || 'local'})).success) {
      c.header('Retry-After','60');
      return c.json({error:'Request limit reached. Retry after one minute.'},429);
    }
  }
  await next();
});

app.get('/openapi.json', (c) => c.json(buildOpenApiDocument(new URL(c.req.url).origin) as object));

app.route('/auth', authRoutes());
app.route('/check-in', checkinPageRoutes());
app.route('/api/whatsapp/webhook', whatsappWebhookRoutes());
app.route('/api/agent', agentRoutes());
app.route('/api/ingest', ingestRoutes());
app.route('/api', publicRoutes());

app.onError((error, c) => {
  console.error('Worker request failed', c.req.method, error.name);
  return c.json({ error: 'Request failed. Please retry.' }, 500);
});

export default {
  fetch: app.fetch,

  // Keep Garmin dispatch separate from checkins and Fitbit imports.
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (controller.cron === '7,37 * * * *') {
      ctx.waitUntil(dispatchGarminWorkflow(env, 'lydiard-cron'));
      return;
    }
    const tasks: Promise<unknown>[] = [
      sendDailyCheckinIfDue(env),
      dispatchFitbitWorkflow(env).catch((error) => console.error('Fitbit sync dispatch failed', error)),
    ];
    ctx.waitUntil(Promise.all(tasks).then(() => undefined));
  },
};
