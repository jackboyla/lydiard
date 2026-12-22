import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import type { ExecutionContext, ScheduledController } from '@cloudflare/workers-types';
import type { Env } from './env';
import { buildOpenApiDocument } from './openapi';
import { buildLlmsTxt } from './llmAccess';
import { mcpRoutes } from './mcp';
import { publicRoutes } from './routes/public';
import { agentRoutes } from './routes/agent';
import { authRoutes } from './routes/auth';
import { ingestRoutes } from './routes/ingest';
import { garminNotification } from './routes/garminNotification';
import { coachRoutes } from './routes/coach';
import { refreshAdaptiveZones } from './maintenance';
import { dispatchFitbitWorkflow, dispatchGarminWorkflow } from './garminDispatch';
import { checkinPageRoutes, sendDailyCheckinIfDue, whatsappWebhookRoutes } from './checkins';

const app = new Hono<{ Bindings: Env }>();

// Browser CORS for the Pages frontend. Agent calls are server-to-server (CORS-exempt).
app.use('/api/*', (c, next) => {
  const origin = c.env.APP_ORIGIN || '*';
  return cors({
    origin,
    allowMethods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-Lydiard-Key'],
  })(c, next);
});

app.get('/openapi.json', (c) => c.json(buildOpenApiDocument(new URL(c.req.url).origin) as object));
app.get('/llms.txt', (c) => c.text(buildLlmsTxt(new URL(c.req.url).origin), 200, { 'Content-Type': 'text/markdown; charset=utf-8' }));

const agentApp = agentRoutes();
app.route('/auth', authRoutes());
app.route('/check-in', checkinPageRoutes());
app.route('/api/whatsapp/webhook', whatsappWebhookRoutes());
app.route('/api/garmin/ifttt', garminNotification);
app.route('/api/agent', agentApp);
app.route('/mcp', mcpRoutes(agentApp));
app.route('/api/ingest', ingestRoutes());
app.route('/api/coach', coachRoutes());
app.route('/api', publicRoutes());

app.onError((error, c) => {
  if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
  return c.json({ error: error instanceof Error ? error.message : 'Unexpected error' }, 500);
});

export default {
  fetch: app.fetch,

  // Keep Garmin dispatch separate from checkins and daily coach maintenance.
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (controller.cron === '7,37 * * * *') {
      ctx.waitUntil(dispatchGarminWorkflow(env, 'lydiard-cron'));
      return;
    }
    const tasks: Promise<unknown>[] = [
      sendDailyCheckinIfDue(env),
      dispatchFitbitWorkflow(env).catch((error) => console.error('Fitbit sync dispatch failed', error)),
    ];
    // Keep the prior once-daily maintenance cadence even though outreach needs
    // an hourly tick to follow the configured local hour through DST.
    if (new Date(controller.scheduledTime).getUTCHours() === 0) {
      tasks.push(refreshAdaptiveZones(env.lydiard));
    }
    ctx.waitUntil(Promise.all(tasks).then(() => undefined));
  },
};
