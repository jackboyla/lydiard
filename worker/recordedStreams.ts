import type { ReadableStream } from '@cloudflare/workers-types';
import { HTTPException } from 'hono/http-exception';
import { bad, numeric, type EvidenceContext } from './evidencePage';
import { listActivitySources } from './rawSources';

const chartChannels = {
  heartrate: ['heartrate', 'bpm'],
  power: ['power', 'W'],
  velocity: ['velocity', 'm/s'],
  cadence: ['cadence', 'provider cadence/min'],
  altitude: ['altitude', 'm'],
  distanceM: ['distance_m', 'm'],
} as const;
type Channel = keyof typeof chartChannels;

async function* lines(body: ReadableStream<Uint8Array>, offset = 0) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let remainder = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      const parts = (remainder + decoder.decode(value, { stream: !done })).split('\n');
      remainder = parts.pop()!;
      for (const line of parts) {
        const begin = offset;
        offset += encoder.encode(line).length + 1;
        yield { line, begin, next: offset };
      }
      if (done) {
        if (remainder) yield { line: remainder, begin: offset, next: offset + encoder.encode(remainder).length };
        return;
      }
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

function sourceTime(stamp: string) {
  // Garmin start_ts and measurement timestamps share the same source clock.
  return Date.parse(stamp.replace(' ', 'T') + (/Z$|[+-]\d\d:\d\d$/.test(stamp) ? '' : 'Z'));
}

async function rawSeries(c: EvidenceContext, id: string, limit: number, start: number | null, end: number | null) {
  const sources = await listActivitySources(c.env, id);
  const versions = sources.filter((s) => s.kind === 'garmin-metrics');
  const cursor = c.req.query('cursor');
  const match = cursor === undefined ? null : /^([a-f0-9]{64})\.(\d+)$/.exec(cursor);
  if (cursor !== undefined && !match) bad('Invalid raw cursor.');
  const hash = c.req.query('sha256') ?? match?.[1];
  const source = hash === undefined ? versions[0] : versions.find((s) => s.sha256 === hash);
  if (!source) {
    if (hash !== undefined) return c.json({ error: 'Garmin measurement source not found for this activity.' }, 404);
    return c.json({
      activityId: id,
      resolution: 'raw',
      status: 'unavailable',
      reason: 'aligned_raw_archive_missing',
      sources,
      records: [],
      nextCursor: null,
    });
  }
  const sourceHash = source.sha256;
  async function open(offset: number, length?: number) {
    const object = await c.env.ACTIVITY_SOURCES.get(sourceHash, { range: { offset, length } });
    if (!object) throw new HTTPException(503, { message: 'Archive metadata exists but object is unavailable.' });
    return lines(object.body, offset);
  }

  const headerStream = await open(0);
  let recordsStream = headerStream;
  try {
    const first = await headerStream.next();
    if (first.done) throw new HTTPException(422, { message: 'Empty measurement archive.' });
    const header: { summary: { start_ts?: string }; channels: { name: string; units: string | null }[] } = JSON.parse(
      first.value.line,
    );
    const availableChannels = header.channels.map((ch, index) => ({
      ...ch,
      key: header.channels.some((other, i) => i !== index && other.name === ch.name) ? ch.name + '#' + index : ch.name,
    }));
    const keys = c.req.query('channels')?.split(',') ?? availableChannels.map((ch) => ch.key);
    const requested = new Set(keys);
    const startTime = header.summary.start_ts ? sourceTime(header.summary.start_ts) : NaN;
    if (!keys.every((k) => availableChannels.some((ch) => ch.key === k)))
      bad('Unknown raw channel; use availableChannels for provider keys.');
    if ((start !== null || end !== null) && !Number.isFinite(startTime))
      throw new HTTPException(422, { message: 'Source start timestamp unavailable for a relative time range.' });
    let offset = first.value.next;
    if (match) {
      offset = Number(match[2]);
      if (
        match[1] !== source.sha256 ||
        !Number.isSafeInteger(offset) ||
        offset < first.value.next ||
        offset >= source.byteCount
      )
        bad('Invalid raw cursor or changed source version. Select the same sha256.');
    } else if (start !== null) {
      // Rows are sorted by timestamp. Probe at record boundaries until the remaining
      // scan fits in a small range, even near the end of a multi-hour activity.
      let high = source.byteCount;
      while (high - offset > 16384) {
        const mid = Math.floor((high + offset) / 2);
        const probe = await open(mid, Math.min(8192, source.byteCount - mid));
        try {
          await probe.next(); // The first line can start inside a tuple.
          const second = await probe.next();
          if (!second.done && sourceTime(JSON.parse(second.value.line)[0]) < startTime + start * 1000)
            offset = second.value.next;
          else high = mid;
        } finally {
          await probe.return(undefined);
        }
      }
    }
    const records: { timestamp: string; timeSec: number | null; values: Record<string, number | null> }[] = [];
    let nextCursor: string | null = null;
    if (offset > first.value.next && offset < source.byteCount) {
      await headerStream.return(undefined);
      recordsStream = await open(offset);
    }
    let previous: string | undefined;
    let current: (typeof records)[number] | undefined;
    let visited = 0;
    if (offset < source.byteCount)
      for await (const { line, begin } of recordsStream) {
        let tuple: [string, number, number | null];
        try {
          tuple = JSON.parse(line);
        } catch {
          bad('Invalid raw sample offset.');
        }
        if (
          !Array.isArray(tuple) ||
          tuple.length !== 3 ||
          typeof tuple[0] !== 'string' ||
          !Number.isInteger(tuple[1]) ||
          !availableChannels[tuple[1]]
        )
          bad('Invalid raw sample.');
        const [stamp, index, value] = tuple;
        if (stamp !== previous) {
          previous = stamp;
          const elapsed = (sourceTime(stamp) - startTime) / 1000;
          const timeSec = Number.isFinite(elapsed) ? elapsed : null;
          if (end !== null && timeSec !== null && timeSec > end) break;
          if (records.length === limit || visited >= 1800) {
            nextCursor = source.sha256 + '.' + begin;
            break;
          }
          current = undefined;
          if (start === null || (timeSec !== null && timeSec >= start)) {
            current = { timestamp: stamp, timeSec, values: Object.fromEntries(keys.map((k) => [k, null])) };
            records.push(current);
          }
        }
        visited++;
        const key = availableChannels[index].key;
        if (current && requested.has(key)) current.values[key] = value;
      }
    return c.json({
      activityId: id,
      resolution: 'raw',
      status: 'available',
      source,
      availableChannels,
      records,
      nextCursor,
      timestampBasis: 'Original Garmin timestamp; timeSec is seconds from the source summary start_ts.',
    });
  } finally {
    await recordsStream.return(undefined);
  }
}

export async function activityStreams(c: EvidenceContext) {
  const id = c.req.param('id')!;
  const limit = numeric(c, 'limit', 1, 500, true) ?? 150;
  const start = numeric(c, 'startSec', -1e8, 1e8),
    end = numeric(c, 'endSec', -1e8, 1e8);
  if (start !== null && end !== null && start > end) bad('startSec exceeds endSec.');
  const resolution = c.req.query('resolution') ?? 'downsampled';
  if (!['downsampled', 'raw'].includes(resolution)) bad('Unknown resolution.');
  const db = c.env.lydiard;
  const activity = await db
    .prepare('SELECT start_date FROM activities WHERE id=?')
    .bind(id)
    .first<{ start_date: string }>();
  if (!activity) return c.json({ error: 'Activity not found.' }, 404);
  if (resolution === 'raw') return rawSeries(c, id, limit, start, end);

  const offset = numeric(c, 'cursor', 0, Number.MAX_SAFE_INTEGER, true) ?? 0;
  const keys = (c.req.query('channels')?.split(',') ?? Object.keys(chartChannels)) as Channel[];
  if (!keys.every((k) => Object.hasOwn(chartChannels, k))) bad('Unknown downsampled channel.');
  const stored = await db
    .prepare(
      'SELECT time_s, heartrate, power, velocity, cadence, altitude, distance_m, chart_method FROM activity_streams WHERE activity_id=?',
    )
    .bind(id)
    .first<Record<string, string | null>>();
  const times = JSON.parse(stored?.time_s ?? '[]') as (number | null)[];
  const aligned = new Map<Channel, (number | null)[]>();
  for (const name of Object.keys(chartChannels) as Channel[]) {
    const values = JSON.parse(stored?.[chartChannels[name][0]] ?? 'null');
    if (Array.isArray(values) && values.length === times.length && values.some(Number.isFinite))
      aligned.set(name, values);
  }
  const records = [];
  let nextCursor: string | null = null;
  for (let i = offset; i < times.length; i++) {
    const t = times[i];
    if (typeof t !== 'number' || (start !== null && t < start) || (end !== null && t > end)) continue;
    if (records.length === limit) {
      nextCursor = String(i);
      break;
    }
    records.push({ timeSec: t, values: Object.fromEntries(keys.map((k) => [k, aligned.get(k)?.[i] ?? null])) });
  }
  return c.json({
    activityId: id,
    status: times.length ? 'available' : 'unavailable',
    resolution,
    chartMethod: stored?.chart_method ?? null,
    units: Object.fromEntries(Object.entries(chartChannels).map(([k, [, unit]]) => [k, unit])),
    records,
    startDate: activity.start_date,
    availableChannels: [...aligned.keys()],
    nextCursor,
    limitations: [
      'These are stored chart samples. Earlier imports could fill gaps. Missing or unaligned channels are null. GPS uses a separate simplified path.',
    ],
  });
}
