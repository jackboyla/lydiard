import { bad, numeric, range, type EvidenceContext, type Row } from './evidencePage';
import { recoveryReadCtes, recoveryColumns as columns, recoveryFields as fields } from './recoveryQuery';

function realDay(day: string) {
  const ms = Date.parse(day);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

export async function listRecoveryObservations(c: EvidenceContext) {
  const { from, to } = range(c);
  const limit = numeric(c, 'limit', 1, 30, true) ?? 30;
  const cursor = c.req.query('cursor');
  const day = cursor?.slice(0, 10) ?? '';
  const provider = cursor?.slice(11) ?? '';
  if (cursor !== undefined && (!realDay(day) || cursor[10] !== ':' || !provider)) bad('Invalid recovery cursor.');
  const lower = from && from > day ? from : day;
  const bounds = 'day BETWEEN ?1 AND ?2 AND (day,source) > (?3,?4)';
  const { results } = await c.env.lydiard.prepare(`
    WITH ${recoveryReadCtes(bounds, 'LIMIT ?5')}
    SELECT day,source,${fields.join(',')},storage,version,updatedAt,
      json_remove(raw,'$.googleHealthPoints') AS metadata,
      EXISTS(SELECT 1 FROM json_each(raw,'$.googleHealthPoints')
        WHERE type='array' AND json_array_length(value)>0) AS hasPoints
    FROM current_recovery ORDER BY day,source`)
    .bind(lower, to ?? '9999-12-31', day, provider, limit + 1).all<Row>();
  const records = results.slice(0, limit).map(({ storage, version, updatedAt, metadata, hasPoints, ...record }) => ({
    ...record,
    missingFields: fields.filter(field => record[field] == null),
    provenance: {
      storage, version, updatedAt,
      metadata: metadata ? JSON.parse(String(metadata)) : null,
      rawPointsAvailable: hasPoints === 1,
      versionsHref: `/api/agent/recovery-observations/${record.day}/versions`,
    },
  }));
  const last = results[limit - 1];
  return c.json({ records, nextCursor: results.length > limit ? `${last.day}:${last.source}` : null });
}

export async function recoveryVersions(c: EvidenceContext) {
  const day = c.req.param('day') ?? '';
  if (!realDay(day)) bad('Invalid day.');
  const after = numeric(c, 'cursor', 0, Number.MAX_SAFE_INTEGER, true) ?? 0;
  const limit = numeric(c, 'limit', 1, 5, true) ?? 5;
  const db = c.env.lydiard;
  const [stored, page] = await Promise.all([
    after === 0 ? db.prepare(`SELECT day,source,${columns.map((col, i) => `${col} AS ${fields[i]}`).join(',')},
      raw_json,version,created_at AS createdAt,updated_at AS updatedAt FROM daily_recovery WHERE day=?`)
      .bind(day).first<Row & { raw_json: string }>() : null,
    db.prepare(`SELECT id,source,payload_json,updated_at FROM recovery_sources
      WHERE day=? AND id>? ORDER BY id LIMIT ?`).bind(day, after, limit + 1)
      .all<{ id: number; source: string; payload_json: string; updated_at: string }>(),
  ]);
  const records = page.results.slice(0, limit).map(row => ({
    id: row.id, source: row.source, importedAt: row.updated_at, observation: JSON.parse(row.payload_json),
  }));
  let legacy = null;
  if (stored) {
    const { raw_json, ...observation } = stored;
    legacy = { ...observation, raw: JSON.parse(raw_json) };
  }
  return c.json({ day, legacy, records, nextCursor: page.results.length > limit ? String(records[limit - 1].id) : null });
}
