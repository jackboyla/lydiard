import type { Env } from './env';

interface WorkflowRun {
  id: number;
  status: string;
  created_at?: string;
  html_url?: string;
}

interface WorkflowRunsResponse {
  workflow_runs?: WorkflowRun[];
  message?: string;
}

export interface GarminDispatchResult {
  alreadyRunning: boolean;
  runUrl?: string;
}

export class GarminDispatchConfigurationError extends Error {}
export class GarminDispatchUpstreamError extends Error {}

const GITHUB_API = 'https://api.github.com';
const QUEUE_START_TIMEOUT_MS = 15 * 60 * 1000;

export async function dispatchGarminWorkflow(
  env: Env,
  source: 'lydiard-web' | 'lydiard-cron' | 'lydiard-ifttt' = 'lydiard-web',
): Promise<GarminDispatchResult> {
  if (!env.SITE_PASSWORD) {
    throw new GarminDispatchConfigurationError('Manual Garmin sync requires SITE_PASSWORD to be configured.');
  }
  return dispatchWorkflow(env, env.GITHUB_SYNC_WORKFLOW?.trim() || 'garmin-sync.yml', source, 'Garmin');
}

/**
 * Queues the Fitbit recovery import from the Worker's hourly cron. GitHub's own
 * schedule runs hours late, which left last night's sleep missing until the
 * afternoon. Deployments without FITBIT_SYNC_WORKFLOW skip it.
 */
export async function dispatchFitbitWorkflow(env: Env): Promise<GarminDispatchResult | null> {
  const workflow = env.FITBIT_SYNC_WORKFLOW?.trim();
  return workflow ? dispatchWorkflow(env, workflow, 'lydiard-cron', 'Fitbit') : null;
}

async function dispatchWorkflow(env: Env, workflow: string, source: string, label: string): Promise<GarminDispatchResult> {
  const token = env.GITHUB_SYNC_TOKEN?.trim();
  const repository = env.GITHUB_SYNC_REPOSITORY?.trim();
  const ref = env.GITHUB_SYNC_REF?.trim() || 'main';

  if (!token || !repository || !/^[^/]+\/[^/]+$/.test(repository)) {
    throw new GarminDispatchConfigurationError(
      `Manual ${label} sync is not configured. Set GITHUB_SYNC_TOKEN and GITHUB_SYNC_REPOSITORY.`,
    );
  }

  const workflowPath = `${GITHUB_API}/repos/${repository}/actions/workflows/${encodeURIComponent(workflow)}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'lydiard-worker',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  const runsResponse = await fetch(`${workflowPath}/runs?per_page=10`, { headers });
  const runsPayload = (await readJson(runsResponse)) as WorkflowRunsResponse | null;
  if (!runsResponse.ok) {
    throw new GarminDispatchUpstreamError(githubError(`check ${label} workflow status`, runsResponse, runsPayload));
  }

  for (const run of runsPayload?.workflow_runs ?? []) {
    if (!['queued', 'in_progress', 'waiting', 'pending'].includes(run.status)) continue;

    const createdAt = Date.parse(run.created_at ?? '');
    if (run.status === 'queued' && Date.now() - createdAt >= QUEUE_START_TIMEOUT_MS) {
      // GitHub can leave a run queued without ever creating jobs. Such runs
      // must not block every later poll; workflow concurrency still serializes jobs.
      const jobsResponse = await fetch(`${GITHUB_API}/repos/${repository}/actions/runs/${run.id}/jobs?per_page=1`, { headers });
      const jobs = await readJson(jobsResponse) as { total_count?: number; message?: string } | null;
      if (!jobsResponse.ok) {
        throw new GarminDispatchUpstreamError(githubError(`check ${label} workflow jobs`, jobsResponse, jobs));
      }
      if (jobs?.total_count === 0) {
        console.warn(`${label} sync: ignoring queued run ${run.id} with no jobs after 15 minutes.`);
        continue;
      }
    }
    return { alreadyRunning: true, runUrl: run.html_url };
  }

  const dispatchResponse = await fetch(`${workflowPath}/dispatches`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref, inputs: { source } }),
  });
  if (!dispatchResponse.ok) {
    const payload = (await readJson(dispatchResponse)) as WorkflowRunsResponse | null;
    throw new GarminDispatchUpstreamError(githubError(`queue ${label} sync`, dispatchResponse, payload));
  }

  return { alreadyRunning: false };
}

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

function githubError(action: string, response: Response, payload: WorkflowRunsResponse | null): string {
  const detail = typeof payload?.message === 'string' ? `: ${payload.message}` : '';
  return `Could not ${action} (GitHub ${response.status})${detail}`;
}
