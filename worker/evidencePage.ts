import { HTTPException } from 'hono/http-exception';
import type { Context } from 'hono';
import type { Env } from './env';

export type EvidenceContext = Context<{ Bindings: Env }>;
export type Row = Record<string, unknown>;
export function bad(message: string): never {
  throw new HTTPException(400, { message });
}

export function numeric(c: EvidenceContext, key: string, low: number, high: number, integer = false) {
  const raw = c.req.query(key);
  if (raw === undefined) return null;
  const n = Number(raw);
  if (!raw.trim() || !Number.isFinite(n) || n < low || n > high || (integer && !Number.isInteger(n))) {
    bad(`Invalid ${key}. Expected ${integer ? 'an integer' : 'a number'} from ${low} through ${high}.`);
  }
  return n;
}

export function range(c: EvidenceContext) {
  function date(k: string) {
    const s = c.req.query(k);
    if (s === undefined) return null;
    const t = Date.parse(s);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s)
      bad(`Invalid ${k} date.`);
    return s;
  }
  const from = date('from'),
    to = date('to');
  if (from && to && from > to) bad('from must precede to.');
  return { from, to };
}

// The date and ID are a stable ordering even when two runs start at the same instant.
export async function page(
  c: EvidenceContext,
  cfg: {
    table: string;
    select: string;
    date: string;
    id: string;
    where?: string[];
    args?: (string | number)[];
    seekDate?: boolean;
  },
  max = 100,
) {
  const limit = numeric(c, 'limit', 1, max, true) ?? Math.min(30, max);
  const { from, to } = range(c);
  const clauses = [...(cfg.where ?? [])],
    args = [...(cfg.args ?? [])];
  const cursor = c.req.query('cursor');
  let lowerDate = from;
  if (cursor !== undefined) {
    let pair: unknown;
    try {
      const bytes = Uint8Array.from(atob(cursor), (ch) => ch.charCodeAt(0));
      pair = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      bad('Invalid cursor.');
    }
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every((x) => typeof x === 'string')) bad('Invalid cursor.');
    // One lower bound lets SQLite seek directly to the later page inside a date range.
    if (!from || pair[0] >= from) {
      clauses.push(`(${cfg.date},${cfg.id}) > (?,?)`);
      args.push(pair[0], pair[1]);
      // SQLite needs a scalar lower bound to seek on an expression-only date index.
      lowerDate = cfg.seekDate ? pair[0] : null;
    }
  }
  if (lowerDate) {
    clauses.push(cfg.date + ' >= ?');
    args.push(lowerDate);
  }
  if (to) {
    clauses.push(cfg.date + ' < ?');
    args.push(to + '\uffff');
  }
  const { results } = await c.env.lydiard
    .prepare(
      `SELECT ${cfg.select}, ${cfg.date} AS _date, ${cfg.id} AS _id
    FROM ${cfg.table} ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
    ORDER BY ${cfg.date},${cfg.id} LIMIT ?`,
    )
    .bind(...args, limit + 1)
    .all<Row>();
  const items = results.slice(0, limit);
  const last = items.at(-1);
  const nextCursor =
    results.length > limit && last
      ? btoa(
          Array.from(new TextEncoder().encode(JSON.stringify([last._date, last._id])), (byte) =>
            String.fromCharCode(byte),
          ).join(''),
        )
      : null;
  return { records: items.map(({ _date, _id, ...row }) => row), nextCursor };
}
