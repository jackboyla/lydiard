import type { D1Database } from '@cloudflare/workers-types';
import type { RecoveryObservation } from '../src/types';
import { getDailyRecoveries } from './db';

const daysBack = (day: string, days: number) =>
  new Date(Date.parse(day) - days * 86_400_000).toISOString().slice(0, 10);
function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function sourceMethod(record: RecoveryObservation) {
  const methods = record.raw?.restingHrCalculationMethods;
  if (!Array.isArray(methods) || !methods.length) return 'unknown';
  return methods.length === 1 ? String(methods[0]) : 'mixed';
}

function restingQuality(record: RecoveryObservation, reference: number[]) {
  const bpm = record.restingHrBpm;
  if (record.raw?.restingHrConflict) return { status: 'invalid', reason: 'conflicting_provider_values' };
  if (bpm == null) return { status: 'unavailable', reason: 'missing_daily_resting_hr' };
  if (bpm < 30 || bpm > 100) return { status: 'flagged', reason: 'outside_resting_hr_review_range' };
  const center = median(reference);
  if (center !== null && reference.length >= 7) {
    const mad = median(reference.map((value) => Math.abs(value - center)))!;
    if (Math.abs(bpm - center) > Math.max(20, 4 * 1.4826 * mad))
      return { status: 'flagged', reason: 'outside_personal_review_range' };
  }
  return { status: 'observed', reason: null };
}

export function describeRecovery(records: RecoveryObservation[], from: string) {
  const history = new Map<string, { record: RecoveryObservation; method: string; usable: boolean }[]>();
  const result = [];
  for (const record of [...records].sort((a, b) => a.day.localeCompare(b.day))) {
    const cutoff = daysBack(record.day, 28);
    const nights = (history.get(record.source) ?? []).filter(
      (n) => n.record.day >= cutoff && n.record.day < record.day,
    );
    const method = sourceMethod(record);
    const comparable = method === 'mixed' ? [] : nights.filter((n) => n.method === method);
    const reference = comparable
      .filter((n) => n.usable)
      .map((n) => n.record.restingHrBpm)
      .filter((v): v is number => v != null && v >= 30 && v <= 100);
    const quality = restingQuality(record, reference);
    history.set(record.source, [...nights, { record, method, usable: quality.status === 'observed' }]);
    if (record.day < from) continue;
    const baseline = (values: (number | undefined)[], unit: string) => {
      const measured = values.filter((v): v is number => v != null && Number.isFinite(v));
      return { value: measured.length >= 7 ? median(measured) : null, count: measured.length, unit };
    };
    result.push({
      ...record,
      restingHrBpm: record.restingHrBpm ?? null,
      hrvRmssdMs: record.hrvRmssdMs ?? null,
      sleepDurationMin: record.sleepDurationMin ?? null,
      restingHrCalculationMethod: sourceMethod(record),
      quality: { restingHrBpm: quality },
      baseline: {
        method: 'same-source-prior-28-calendar-days-median-v1',
        minimumDays: 7,
        restingHrBpm: baseline(
          comparable.filter((n) => n.usable).map((n) => n.record.restingHrBpm),
          'bpm',
        ),
        hrvRmssdMs: baseline(
          nights.map((n) => n.record.hrvRmssdMs),
          'ms',
        ),
        sleepDurationMin: baseline(
          nights.map((n) => n.record.sleepDurationMin),
          'min',
        ),
      },
    });
  }
  return result;
}
export async function recoveryEvidence(db: D1Database, from: string, to: string) {
  return describeRecovery(await getDailyRecoveries(db, { from: daysBack(from, 56), to }), from);
}

export async function recoveryVersions(db: D1Database, day: string, after: number) {
  const { results } = await db
    .prepare(
      'SELECT id,source,payload_json,updated_at FROM recovery_sources WHERE day=? AND id>? ORDER BY id LIMIT 6',
    )
    .bind(day, after)
    .all<{ id: number; source: string; payload_json: string; updated_at: string }>();
  const legacy =
    after === 0 ? await db.prepare('SELECT * FROM daily_recovery WHERE day=?').bind(day).first() : null;
  return {
    day,
    legacy,
    versions: results
      .slice(0, 5)
      .map((r) => ({
        id: r.id,
        source: r.source,
        importedAt: r.updated_at,
        observation: JSON.parse(r.payload_json),
      })),
    nextCursor: results.length > 5 ? results[4].id : null,
  };
}
