import type { Env } from './env';

export interface ActivitySource {
  kind: string;
  sha256: string;
  byteCount: number;
  importedAt: string;
}

export async function listActivitySources(env: Env, id: string) {
  return (
    await env.lydiard
      .prepare(
        'SELECT kind, sha256, byte_count AS byteCount, imported_at AS importedAt FROM activity_sources WHERE activity_id=? ORDER BY imported_at DESC, sha256',
      )
      .bind(id)
      .all<ActivitySource>()
  ).results;
}

export async function readActivitySource(env: Env, id: string, hash: string, requestedRange: string | undefined) {
  const source = await env.lydiard
    .prepare(
      'SELECT kind, byte_count AS byteCount, summary_json AS inline FROM activity_sources WHERE activity_id=? AND sha256=?',
    )
    .bind(id, hash)
    .first<{ kind: string; byteCount: number; inline: string | null }>();
  if (!source) return Response.json({ error: 'Source not found.' }, { status: 404 });

  const headers = new Headers({
    'Cache-Control': 'private, no-store',
    'Accept-Ranges': 'bytes',
    ETag: '"' + hash + '"',
  });
  const length = source.byteCount;
  let range: { offset: number; length: number } | undefined;
  if (requestedRange !== undefined) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(requestedRange);
    const start = match?.[1] ? Number(match[1]) : Math.max(0, length - Number(match?.[2]));
    const end = match?.[1] && match[2] ? Math.min(Number(match[2]), length - 1) : length - 1;
    if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || start < 0 || start > end) {
      headers.set('Content-Range', 'bytes */' + length);
      return new Response(null, { status: 416, headers });
    }
    range = { offset: start, length: end - start + 1 };
    headers.set('Content-Range', `bytes ${start}-${end}/${length}`);
  }
  let body: BodyInit;
  if (source.inline !== null) {
    const bytes = new TextEncoder().encode(source.inline);
    body = range ? bytes.subarray(range.offset, range.offset + range.length) : bytes;
  } else {
    const object = await env.ACTIVITY_SOURCES.get(hash, { range });
    if (!object) return Response.json({ error: 'Archive unavailable.' }, { status: 503 });
    body = object.body as unknown as ReadableStream<Uint8Array>;
  }
  const extension = source.kind === 'fit' ? 'fit' : source.kind === 'garmin-metrics' ? 'ndjson' : 'json';
  headers.set('Content-Disposition', `attachment; filename="${hash}.${extension}"`);
  headers.set(
    'Content-Type',
    extension === 'ndjson'
      ? 'application/x-ndjson'
      : extension === 'json'
        ? 'application/json'
        : 'application/octet-stream',
  );
  headers.set('Content-Length', String(range?.length ?? length));
  return new Response(body, { status: range ? 206 : 200, headers });
}
