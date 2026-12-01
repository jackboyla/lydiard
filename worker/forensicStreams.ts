import { GAP_PRESERVING_CHART, LEGACY_CHART_WARNING } from '../src/types';
import type { ReadableStream } from '@cloudflare/workers-types';
import { getActivity, getStreams } from './db';
import { bad, numeric, type EvidenceContext } from './evidencePage';
import { listActivitySources, readActivitySource } from './rawSources';

export const channelColumns = {
  heartrate: 'heartrate',
  power: 'power',
  velocity: 'velocity',
  cadence: 'cadence',
  altitude: 'altitude',
  distanceM: 'distance_m',
} as const;
export type Channel = keyof typeof channelColumns;
const channelUnits = {
  heartrate: 'bpm',
  power: 'W',
  velocity: 'm/s',
  cadence: 'steps/min',
  altitude: 'm',
  distanceM: 'm',
};

interface Header {
  channels: { name: string; units: string | null }[];
  summary: { start_ts?: string };
}
export async function* lines(body: ReadableStream<Uint8Array>, offset = 0) {
  const reader = body.getReader(),
    decoder = new TextDecoder();
  let remainder = '';
  const encoder = new TextEncoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      const chunk = remainder + decoder.decode(value, { stream: !done });
      const parts = chunk.split('\n');
      remainder = parts.pop()!;
      for (const line of parts) {
        const begin = offset;
        offset += encoder.encode(line).length + 1;
        if (line) yield { line, begin };
      }
      if (done) {
        if (remainder) yield { line: remainder, begin: offset };
        break;
      }
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export function sourceTime(s: string) {
  // Garmin archive timestamps and start_ts share the SQLite source clock.
  return Date.parse(s.replace(' ', 'T') + (/Z$|[+-]\d\d:\d\d$/.test(s) ? '' : 'Z'));
}
async function raw(c: EvidenceContext, id: string, limit: number, start: number | null, end: number | null) {
  const sources = await listActivitySources(c.env, id);
  const versions = sources.filter((x) => x.kind === 'garmin-metrics');
  const hash = c.req.query('sha256');
  const source = hash ? versions.find((x) => x.sha256 === hash) : versions[0];
  if (!source)
    return c.json({
      status: 'unavailable',
      reason: 'aligned_raw_archive_missing',
      sources,
      records: [],
      nextCursor: null,
    });
  const cursor = c.req.query('cursor');
  let offset = 0;
  if (cursor) {
    const [version, byte] = cursor.split('.');
    offset = Number(byte);
    if (version !== source.sha256 || !Number.isSafeInteger(offset) || offset < 1 || offset >= source.byteCount)
      bad('Invalid raw cursor or changed source version. Select the same sha256.');
  }
  const object = await readActivitySource(c.env, id, source.sha256);
  if (!object) return c.json({ status: 'unavailable', reason: 'archive_object_missing' }, 503);
  const stream = lines(object.body);
  const first = await stream.next();
  if (first.done) return c.json({ status: 'invalid', reason: 'empty_archive' }, 422);
  const header: Header = JSON.parse(first.value.line);
  const availableChannels = header.channels.map((ch, index) => ({
    ...ch,
    key: header.channels.some((other, i) => i !== index && other.name === ch.name) ? ch.name + '#' + index : ch.name,
  }));
  const requested =
    c.req.query('channels')?.split(',') ??
    availableChannels
      .map((x) => x.key)
      .filter((x) => !/position|latitude|longitude|(^|_)(lat|lng|lon|long)($|_)/i.test(x));
  if (!requested.every((n) => availableChannels.some((ch) => ch.key === n))) {
    await stream.return(undefined);
    bad('Unknown raw channel; use availableChannels for provider keys.');
  }

  let recordsStream = stream;
  if (offset) {
    await stream.return(undefined);
    const part = await readActivitySource(c.env, id, source.sha256, { offset });
    if (!part) return c.json({ status: 'unavailable', reason: 'archive_object_missing' }, 503);
    recordsStream = lines(part.body, offset);
  }
  const channelSet = new Set(requested);
  const records: { timestamp: string; timeSec: number | null; values: Record<string, number | null> }[] = [];
  let previous = '',
    nextCursor: string | null = null,
    row: (typeof records)[number] | null = null;
  let visitedLines = 0;
  const startTime = header.summary.start_ts ? sourceTime(header.summary.start_ts) : NaN;
  for await (const { line, begin } of recordsStream) {
    visitedLines++;
    let tuple: unknown;
    try {
      tuple = JSON.parse(line);
    } catch {
      bad('Invalid raw record offset.');
    }
    if (!Array.isArray(tuple) || tuple.length !== 3 || typeof tuple[0] !== 'string' || !Number.isInteger(tuple[1]))
      bad('Invalid raw sample.');
    const [stamp, index, value] = tuple as [string, number, number | null];
    if (stamp !== previous) {
      if (records.length === limit || visitedLines > 1800) {
        nextCursor = source.sha256 + '.' + begin;
        break;
      }
      previous = stamp;
      const elapsed = (sourceTime(stamp) - startTime) / 1000;
      const timeSec = Number.isFinite(elapsed) ? elapsed : null;
      if (end !== null && timeSec !== null && timeSec > end) break;
      if ((start !== null || end !== null) && (timeSec === null || timeSec < (start ?? 0))) {
        row = null;
        continue;
      }
      row = { timestamp: stamp, timeSec, values: Object.fromEntries(requested.map((n) => [n, null])) };
      records.push(row);
    }
    const name = availableChannels[index]?.key;
    if (row && channelSet.has(name)) row.values[name] = value;
  }
  return c.json({
    activityId: id,
    status: 'observed',
    resolution: 'raw',
    source,
    availableChannels,
    records,
    nextCursor,
    timestampBasis: 'Original Garmin archive timestamp. Relative seconds use the source summary start_ts.',
  });
}
export async function activityStreams(c: EvidenceContext) {
  const id = c.req.param('id')!;
  const limit = numeric(c, 'limit', 1, 500, true) ?? 150;
  const start = numeric(c, 'startSec', 0, 1e8),
    end = numeric(c, 'endSec', 0, 1e8);
  if (start !== null && end !== null && start > end) bad('startSec exceeds endSec.');
  const resolution = c.req.query('resolution') ?? 'downsampled';
  const activity = await getActivity(c.env.lydiard, id);
  if (!activity) return c.json({ error: 'Activity not found.' }, 404);
  if (resolution === 'raw') return raw(c, id, limit, start, end);
  if (resolution !== 'downsampled') bad('Unknown resolution.');
  const offset = numeric(c, 'cursor', 0, 1e8, true) ?? 0;
  const keys = (c.req.query('channels')?.split(',') ?? Object.keys(channelColumns)) as Channel[];
  if (!keys.every((k) => Object.hasOwn(channelColumns, k))) bad('Unknown downsampled channel.');
  const s = await getStreams(c.env.lydiard, id),
    t = s?.timeSec ?? [];
  const aligned = (k: Channel) => !!t.length && s?.[k]?.length === t.length;
  const availableChannels = (Object.keys(channelColumns) as Channel[]).filter(k=>aligned(k) && s![k]!.some(Number.isFinite));
  const records = [];
  let i = offset;
  for (; i < t.length; i++) {
    if (!Number.isFinite(t[i]) || (start !== null && t[i] < start)) continue;
    if (end !== null && t[i] > end) {
      i = t.length;
      break;
    }
    if (records.length === limit) break;
    records.push({
      timeSec: t[i],
      deltaSec: i > 0 ? t[i] - t[i - 1] : null,
      values: Object.fromEntries(keys.map((k) => [k, aligned(k) ? (s![k]![i] ?? null) : null])),
    });
  }
  return c.json({
    activityId: id,
    status: t.length ? 'available' : 'unavailable',
    chartMethod:s?.chartMethod??null,
    resolution,
    units: channelUnits,
    records,
    startDate: activity.startDate,
    availableChannels,
    nextCursor: i < t.length ? String(i) : null,
    limitations: [
      ...(t.length && s?.chartMethod!==GAP_PRESERVING_CHART?[LEGACY_CHART_WARNING]:[]),
      'Stored samples were decimated. Time is elapsed seconds; independently simplified GPS is excluded. Missing or misaligned channels are null.',
    ],
  });
}
