import type { D1Database } from '@cloudflare/workers-types';
import type { SourceActivitySummary } from '../src/types';
import type { Env } from './env';
import { fetchYears, streamsPerRun } from './env';
import {
  getActivitiesNeedingStreams,
  getSyncState,
  saveStreams,
  updateSyncState,
  upsertActivities,
  type StoredActivity,
} from './db';
import {
  ensureAccessToken,
  fetchActivities,
  fetchStreams,
  mapActivityToSummary,
  type RateLimit,
} from './strava';
import { saveActivitySource, saveStravaSummaries } from './rawSources';
import { computeDecoupling, normalizeStreams } from './streams';

export interface SyncResult {
  fetched: number;
  upserted: number;
  streamsFetched: number;
  rateLimitedStop: boolean;
  startedAt: string;
  finishedAt: string;
}

const OVERLAP_MS = 2 * 24 * 60 * 60 * 1000; // re-fetch a 2-day window to catch edits

export async function runSync(env: Env, db: D1Database, options: { force?: boolean } = {}): Promise<SyncResult> {
  const startedAt = new Date().toISOString();
  const accessToken = await ensureAccessToken(env, db);
  const state = await getSyncState(db);

  const afterUnix = computeAfter(state.last_activity_date, options.force ?? false, fetchYears(env));
  const rawActivities = await fetchActivities(accessToken, afterUnix);
  await saveStravaSummaries(env, rawActivities);
  const summaries = rawActivities
    .map(mapActivityToSummary)
    .filter((activity): activity is SourceActivitySummary => activity !== null);

  await upsertActivities(db, summaries, true);

  const latestDate = summaries.reduce<string | null>((latest, activity) => {
    return !latest || activity.startDate > latest ? activity.startDate : latest;
  }, state.last_activity_date ?? null);

  // Backfill streams for activities that don't have them yet (rate-limit aware).
  const pending = await getActivitiesNeedingStreams(db, streamsPerRun(env));
  let streamsFetched = 0;
  let rateLimitedStop = false;
  let lastRateLimit: RateLimit | null = null;

  for (const activity of pending) {
    if (lastRateLimit && lastRateLimit.shortUsage >= lastRateLimit.shortLimit - 5) {
      rateLimitedStop = true;
      break;
    }
    const result = await fetchStreams(accessToken, activity.id);
    lastRateLimit = result.rateLimit ?? lastRateLimit;

    if (result.status === 429) {
      rateLimitedStop = true;
      break;
    }
    if (result.status === 404) {
      // No stream data (e.g. manual entry). Mark as processed so we don't retry forever.
      await saveStreams(db, activity.id, {}, undefined);
      continue;
    }

    if (!result.streams || !result.raw) throw new Error(`Strava streams unavailable (HTTP ${result.status})`);
    await saveActivitySource(env, activity.id, 'strava-streams', result.raw);
    const normalized = normalizeStreams(result.streams);
    const decoupling = isRunLike(activity) ? computeDecoupling(normalized) : undefined;
    await saveStreams(db, activity.id, normalized, decoupling);
    streamsFetched += 1;
  }

  const finishedAt = new Date().toISOString();
  const result: SyncResult = {
    fetched: rawActivities.length,
    upserted: summaries.length,
    streamsFetched,
    rateLimitedStop,
    startedAt,
    finishedAt,
  };

  await updateSyncState(db, {
    last_sync_at: finishedAt,
    last_activity_date: latestDate ?? undefined,
    last_result: JSON.stringify(result),
    last_error: null,
    rate_limit: lastRateLimit ? JSON.stringify(lastRateLimit) : undefined,
  });

  return result;
}

function isRunLike(activity: StoredActivity): boolean {
  return /run|jog|race/i.test(activity.sportType);
}

function computeAfter(lastActivityDate: string | null, force: boolean, years: number): number {
  if (!force && lastActivityDate) {
    const last = new Date(lastActivityDate).getTime();
    if (Number.isFinite(last)) {
      return Math.floor((last - OVERLAP_MS) / 1000);
    }
  }
  return Math.floor((Date.now() - years * 365.25 * 24 * 60 * 60 * 1000) / 1000);
}
