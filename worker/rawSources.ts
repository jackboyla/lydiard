import type { ReadableStream as WorkerStream } from '@cloudflare/workers-types';
import type { StravaActivity } from './strava';
import type { Env } from './env';

export type SourceKind =
  | 'fit'
  | 'garmin-metrics'
  | 'strava-streams'
  | 'strava-summary'
  | 'previous-activity'
  | 'ingest-activity';
export interface ActivitySource {
  kind: SourceKind;
  sha256: string;
  byteCount: number;
  importedAt: string;
}

export async function listActivitySources(env: Env, id: string): Promise<ActivitySource[]> {
  const result = await env.lydiard
    .prepare(
      'SELECT kind, sha256, byte_count AS byteCount, imported_at AS importedAt FROM activity_sources WHERE activity_id=? ORDER BY imported_at DESC, sha256',
    )
    .bind(id)
    .all<ActivitySource>();
  return result.results;
}

export async function readActivitySource(
  env: Env,
  id: string,
  hash: string,
  range?: { offset: number; length?: number },
) {
  const row = await env.lydiard
    .prepare('SELECT summary_json FROM activity_sources WHERE activity_id=? AND sha256=?')
    .bind(id, hash)
    .first<{ summary_json: string | null }>();
  if (!row) return null;
  if (row.summary_json === null) return env.ACTIVITY_SOURCES.get(hash, { range });
  const bytes = new TextEncoder().encode(row.summary_json);
  const part = range
    ? bytes.slice(range.offset, range.length === undefined ? undefined : range.offset + range.length)
    : bytes;
  return { body: new Response(part).body! as unknown as WorkerStream<Uint8Array> };
}

export async function saveActivitySource(env: Env, id: string, kind: SourceKind, body: ArrayBuffer | string) {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const hash = await sha256(bytes);
  return storeSource(env, id, kind, hash, bytes);
}

async function sha256(bytes: ArrayBuffer | Uint8Array) {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', bytes instanceof Uint8Array ? new Uint8Array(bytes).buffer : bytes),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function saveStravaSummaries(env: Env, activities: StravaActivity[]) {
  const importedAt = new Date().toISOString();
  for (let i = 0; i < activities.length; i += 75) {
    const statements = await Promise.all(
      activities.slice(i, i + 75).map(async (activity) => {
        const json = JSON.stringify(activity);
        const bytes = new TextEncoder().encode(json);
        return env.lydiard
          .prepare(
            `INSERT INTO activity_sources(activity_id,kind,sha256,byte_count,imported_at,summary_json)
        VALUES (?,'strava-summary',?,?,?,?) ON CONFLICT(activity_id,sha256) DO NOTHING`,
          )
          .bind(String(activity.id), await sha256(bytes), bytes.length, importedAt, json);
      }),
    );
    await env.lydiard.batch(statements);
  }
}

export async function storeSource(
  env: Env,
  id: string,
  kind: SourceKind,
  hash: string,
  bytes: WorkerStream | ArrayBuffer | Uint8Array,
) {
  const put = await env.ACTIVITY_SOURCES.put(hash, bytes, {
    sha256: hash,
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: {
      contentType:
        kind === 'fit'
          ? 'application/octet-stream'
          : kind === 'garmin-metrics'
            ? 'application/x-ndjson'
            : 'application/json',
    },
  });
  const object = put ?? (await env.ACTIVITY_SOURCES.head(hash));
  if (!object) throw new Error('Stored activity source missing');
  await env.lydiard
    .prepare(
      'INSERT INTO activity_sources(activity_id,kind,sha256,byte_count,imported_at) VALUES (?,?,?,?,?) ON CONFLICT(activity_id,sha256) DO NOTHING',
    )
    .bind(id, kind, hash, object.size, new Date().toISOString())
    .run();
  return hash;
}
