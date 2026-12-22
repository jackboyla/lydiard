import { Hono, type ExecutionContext } from 'hono';
import { cors } from 'hono/cors';
import type { Env } from './env';
import { LLM_ANALYSIS_INSTRUCTIONS } from './llmAccess';
import { authenticateAgentKey, extractAgentCredential } from './shareAuth';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const SUPPORTED_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MCP_TOOLS = [
  {
    name: 'get_training_brief',
    description:
      'Get a concise overview of the runner’s entire multi-year history (yearly totals, all-time + 30/60/90-day personal bests, last 16 weeks) plus detailed activities, recovery, check-ins, day notes, and gym sessions for the recent window.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 7, maximum: 365, description: 'Recent detail window in days (default 90).' },
        format: { type: 'string', enum: ['markdown', 'json'], description: 'Output format (default markdown).' },
      },
    },
  },
  {
    name: 'get_full_history',
    description:
      'Get the entire recorded training history across all years in one compact response (all activities, weekly totals, personal bests, recovery nights, check-ins, diary notes, and gym sessions). Optionally bound by from/to dates.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Optional inclusive start date (YYYY-MM-DD).' },
        to: { type: 'string', description: 'Optional inclusive end date (YYYY-MM-DD).' },
        format: { type: 'string', enum: ['markdown', 'json'], description: 'Output format (default markdown).' },
      },
    },
  },
  {
    name: 'get_best_efforts',
    description:
      'Get all-time personal bests (200m–marathon), date-bounded bests, recent 30/60/90-day bests with Bakken Golden Zone paces, or every recorded performance for a single distance (e.g. 5K, 10K, Half Marathon).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        distance: { type: 'string', description: 'Optional distance label (e.g. 400m, 1K, 1 Mile, 5K, 10K, Half Marathon, Marathon) to list all efforts.' },
        from: { type: 'string', description: 'Optional inclusive start date (YYYY-MM-DD).' },
        to: { type: 'string', description: 'Optional inclusive end date (YYYY-MM-DD).' },
      },
    },
  },
  {
    name: 'get_data_coverage',
    description: 'Count available activities, HR, power, streams, laps, feedback, recovery days, check-ins, and gym sessions across 1–31 inclusive calendar days.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      required: ['from', 'to'],
      properties: {
        from: { type: 'string', description: 'Inclusive start date (YYYY-MM-DD).' },
        to: { type: 'string', description: 'Inclusive end date (YYYY-MM-DD), within 31 days of from.' },
      },
    },
  },
  {
    name: 'get_activity_history',
    description: 'Page recorded activities across any date range by UTC start date and ID. Follow nextCursor until null.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Inclusive start date (YYYY-MM-DD).' },
        to: { type: 'string', description: 'Inclusive end date (YYYY-MM-DD).' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Page size (default 30, max 100).' },
        cursor: { type: 'string', description: 'Opaque cursor from the previous page.' },
      },
    },
  },
  {
    name: 'get_activity_detail',
    description: 'Read one activity’s complete summary, athlete note, post-run feedback, recorded device laps, and source archive metadata.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Activity ID.' },
      },
    },
  },
  {
    name: 'get_activity_laps',
    description: 'Read recorded device laps with cumulative elapsed-time and distance boundaries for one activity.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Activity ID.' },
      },
    },
  },
  {
    name: 'get_activity_streams',
    description: 'Page stored chart samples (downsampled) or original archived sensor samples (raw) for an activity or specific time window.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Activity ID.' },
        resolution: { type: 'string', enum: ['downsampled', 'raw'], description: 'Stream resolution (default downsampled).' },
        channels: { type: 'string', description: 'Optional comma-separated channel list (e.g. heartrate,velocity,power,cadence).' },
        startSec: { type: 'number', description: 'Inclusive start elapsed second.' },
        endSec: { type: 'number', description: 'Inclusive end elapsed second.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Samples per page (default 150, max 500).' },
        cursor: { type: 'string', description: 'Opaque cursor from previous page.' },
        sha256: { type: 'string', description: 'Optional raw archive SHA-256.' },
      },
    },
  },
  {
    name: 'get_weeks',
    description: 'Page full local Monday–Sunday running weeks with volume, pace, HR/cadence/decoupling coverage, recovery, and partial-week elapsed days.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Inclusive start date (YYYY-MM-DD).' },
        to: { type: 'string', description: 'Inclusive end date (YYYY-MM-DD).' },
        limit: { type: 'integer', minimum: 1, maximum: 52, description: 'Weeks per page (default 16, max 52).' },
        cursor: { type: 'string', description: 'Monday YYYY-MM-DD cursor from previous page.' },
      },
    },
  },
  {
    name: 'get_recovery_observations',
    description: 'Page recorded overnight sleep, HRV (RMSSD), resting HR, respiration, and skin-temperature measurements by local day and provider.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Inclusive start date (YYYY-MM-DD).' },
        to: { type: 'string', description: 'Inclusive end date (YYYY-MM-DD).' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Records per page (default 30).' },
        cursor: { type: 'string', description: 'Opaque cursor from previous page.' },
      },
    },
  },
  {
    name: 'get_daily_checkins',
    description: 'Page subjective daily check-ins (leg freshness, energy, pain, motivation, sleep quality, notes).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Inclusive start date (YYYY-MM-DD).' },
        to: { type: 'string', description: 'Inclusive end date (YYYY-MM-DD).' },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
        cursor: { type: 'string' },
      },
    },
  },
  {
    name: 'get_activity_feedback',
    description: 'Page athlete-reported post-run notes, workout intents, RPE, feel, and pain reports.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Inclusive start date (YYYY-MM-DD).' },
        to: { type: 'string', description: 'Inclusive end date (YYYY-MM-DD).' },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
        cursor: { type: 'string' },
      },
    },
  },
  {
    name: 'get_gym_sessions',
    description: 'Page gym/strength sessions and their recorded exercise sets. Optional exact exercise filter.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Inclusive start date (YYYY-MM-DD).' },
        to: { type: 'string', description: 'Inclusive end date (YYYY-MM-DD).' },
        exercise: { type: 'string', description: 'Optional exact case-insensitive exercise name.' },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
        cursor: { type: 'string' },
      },
    },
  },
];

const MCP_PROMPTS = [
  {
    name: 'review_training_history',
    description: 'Review the runner’s recorded training history, recovery, and trends and provide evidence-grounded advice.',
    arguments: [
      {
        name: 'question',
        description: 'Optional specific question (e.g. race readiness, recent fatigue, 10K pacing, volume progression).',
        required: false,
      },
    ],
  },
];

function queryString(params: Record<string, unknown>, keys: string[]): string {
  const sp = new URLSearchParams();
  for (const key of keys) {
    const val = params[key];
    if (val !== undefined && val !== null && val !== '') {
      sp.set(key, String(val));
    }
  }
  const str = sp.toString();
  return str ? `?${str}` : '';
}

function toolToAgentPath(name: string, args: Record<string, unknown>): string | null {
  const reqId = () => {
    const id = args.id;
    if (typeof id !== 'string' || !id.trim()) throw new Error('Tool argument "id" is required.');
    return encodeURIComponent(id.trim());
  };
  switch (name) {
    case 'get_training_brief':
      return `/brief${queryString(args, ['days', 'format'])}`;
    case 'get_full_history':
      return `/full-history${queryString(args, ['from', 'to', 'format'])}`;
    case 'get_best_efforts':
      return `/best-efforts${queryString(args, ['distance', 'from', 'to'])}`;
    case 'get_data_coverage':
      return `/data-coverage${queryString(args, ['from', 'to'])}`;
    case 'get_activity_history':
      return `/activities/history${queryString(args, ['from', 'to', 'limit', 'cursor'])}`;
    case 'get_activity_detail':
      return `/activities/${reqId()}`;
    case 'get_activity_laps':
      return `/activities/${reqId()}/laps`;
    case 'get_activity_streams':
      return `/activities/${reqId()}/streams${queryString(args, ['resolution', 'channels', 'startSec', 'endSec', 'limit', 'cursor', 'sha256'])}`;
    case 'get_weeks':
      return `/weeks${queryString(args, ['from', 'to', 'limit', 'cursor'])}`;
    case 'get_recovery_observations':
      return `/recovery-observations${queryString(args, ['from', 'to', 'limit', 'cursor'])}`;
    case 'get_daily_checkins':
      return `/daily-checkins${queryString(args, ['from', 'to', 'limit', 'cursor'])}`;
    case 'get_activity_feedback':
      return `/activity-feedback${queryString(args, ['from', 'to', 'limit', 'cursor'])}`;
    case 'get_gym_sessions':
      return `/gym-sessions${queryString(args, ['from', 'to', 'exercise', 'limit', 'cursor'])}`;
    default:
      return null;
  }
}

interface AgentFetcher {
  fetch(request: Request, env?: Env, executionCtx?: ExecutionContext): Response | Promise<Response>;
}

export function mcpRoutes(agentApp: AgentFetcher): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.use('*', cors({
    origin: '*',
    allowMethods: ['POST', 'GET', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Accept', 'Authorization', 'Mcp-Session-Id', 'MCP-Protocol-Version'],
    exposeHeaders: ['Mcp-Session-Id'],
  }));

  app.use('*', async (c, next) => {
    if (c.req.method === 'OPTIONS') return next();
    c.header('Cache-Control', 'private, no-store');
    const credential = extractAgentCredential(c);
    const scope = await authenticateAgentKey(c.env, credential);
    if (!scope) {
      c.header('WWW-Authenticate', 'Bearer realm="lydiard"');
      return c.json({ error: 'Unauthorized. Provide a valid Lydiard API key via Authorization: Bearer <key> or ?key=.' }, 401);
    }
    await next();
  });

  app.get('/', (c) => {
    c.header('Allow', 'POST, DELETE, OPTIONS');
    return c.json({ error: 'Method Not Allowed. Send MCP JSON-RPC requests via HTTP POST.' }, 405);
  });

  app.delete('/', () => new Response(null, { status: 204 }));

  app.post('/', async (c) => {
    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: request body must be valid JSON.' } },
        400,
      );
    }

    const origin = new URL(c.req.url).origin;
    const credential = extractAgentCredential(c);
    const isBatch = Array.isArray(payload);
    const messages = (isBatch ? payload : [payload]) as JsonRpcRequest[];
    if (messages.length === 0) {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch.' } },
        400,
      );
    }

    const responses: JsonRpcResponse[] = [];
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        responses.push({
          jsonrpc: '2.0',
          id: msg && typeof msg === 'object' && 'id' in msg ? (msg.id ?? null) : null,
          error: { code: -32600, message: 'Invalid Request.' },
        });
        continue;
      }

      const isNotification = msg.id === undefined;
      const id = msg.id ?? null;

      if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
        continue;
      }

      if (msg.method === 'initialize') {
        const requestedVersion = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
        const protocolVersion = SUPPORTED_VERSIONS.has(requestedVersion) ? requestedVersion : '2025-03-26';
        responses.push({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: { name: 'lydiard', version: '1.0.0' },
            instructions: LLM_ANALYSIS_INSTRUCTIONS,
          },
        });
        continue;
      }

      if (msg.method === 'ping') {
        responses.push({ jsonrpc: '2.0', id, result: {} });
        continue;
      }

      if (msg.method === 'tools/list') {
        responses.push({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
        continue;
      }

      if (msg.method === 'prompts/list') {
        responses.push({ jsonrpc: '2.0', id, result: { prompts: MCP_PROMPTS } });
        continue;
      }

      if (msg.method === 'prompts/get') {
        const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
        if (name !== 'review_training_history') {
          responses.push({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown prompt: ${name}` } });
          continue;
        }
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        const question = typeof args.question === 'string' && args.question.trim()
          ? args.question.trim()
          : 'Review my training history, recent trends, recovery, and personal bests, and give practical running advice.';
        responses.push({
          jsonrpc: '2.0',
          id,
          result: {
            description: 'Inspect recorded Lydiard training history and give grounded running advice.',
            messages: [
              {
                role: 'user',
                content: {
                  type: 'text',
                  text: `Use the Lydiard tools (start with get_training_brief or get_full_history, then drill into get_activity_detail / get_activity_laps / get_activity_streams for key workouts) to answer:\n\n${question}`,
                },
              },
            ],
          },
        });
        continue;
      }

      if (msg.method === 'tools/call') {
        const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
        const rawArgs = msg.params?.arguments;
        const toolArgs = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
        let path: string | null;
        try {
          path = toolToAgentPath(toolName, toolArgs);
        } catch (error) {
          responses.push({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: error instanceof Error ? error.message : 'Invalid tool arguments.' }],
            },
          });
          continue;
        }
        if (!path) {
          responses.push({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${toolName}` } });
          continue;
        }

        const internalReq = new Request(`${origin}${path}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${credential}` },
        });
        const upstream = await agentApp.fetch(internalReq, c.env, c.executionCtx);
        const text = await upstream.text();
        responses.push({
          jsonrpc: '2.0',
          id,
          result: {
            isError: !upstream.ok,
            content: [{ type: 'text', text }],
          },
        });
        continue;
      }

      if (!isNotification) {
        responses.push({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      }
    }

    if (responses.length === 0) {
      return new Response(null, { status: 202 });
    }
    return c.json(isBatch ? responses : responses[0]);
  });

  return app;
}
