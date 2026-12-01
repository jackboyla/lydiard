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
  },
  max = 100,
) {
  const limit = numeric(c, 'limit', 1, max, true) ?? Math.min(30, max);
  const { from, to } = range(c);
  const clauses = [...(cfg.where ?? [])],
    args = [...(cfg.args ?? [])];
  if (from) {
    clauses.push(cfg.date + ' >= ?');
    args.push(from);
  }
  if (to) {
    clauses.push(cfg.date + ' < ?');
    args.push(to + '\uffff');
  }
  if (c.req.query('cursor')) {
    let pair: unknown;
    try {
      pair = JSON.parse(atob(c.req.query('cursor')!));
    } catch {
      bad('Invalid cursor.');
    }
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every((x) => typeof x === 'string' && x.length < 256))
      bad('Invalid cursor.');
    clauses.push(`(${cfg.date},${cfg.id}) > (?,?)`);
    args.push(pair[0], pair[1]);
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
  const nextCursor = results.length > limit && last ? btoa(JSON.stringify([last._date, last._id])) : null;
  return { records: items.map(({ _date, _id, ...row }) => row), nextCursor };
}
