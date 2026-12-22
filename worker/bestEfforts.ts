import type { D1Database } from '@cloudflare/workers-types';
import type { BestEffortDistance, BestEffortEntry } from '../src/types';
import { BEST_EFFORT_TARGETS } from '../src/analysis/bestEfforts';
import { inferGoldenZone, recentEffortRange, RECENT_EFFORT_WINDOWS, type RecentEffortsResponse } from '../src/analysis/bakken';

export interface StoredBestEffortRow {
  distance_label: string;
  distance_km: number;
  activity_id: string;
  activity_name: string;
  start_date: string;
  start_date_local: string;
  seconds: number;
  pace_sec_per_km: number;
  source: BestEffortEntry['source'];
  segment_start_sec: number | null;
  segment_end_sec: number | null;
}

const BEST_EFFORT_COLUMNS = `e.distance_label, e.distance_km, e.activity_id, a.name AS activity_name,
  a.start_date, a.start_date_local, e.seconds, e.pace_sec_per_km, e.source,
  e.segment_start_sec, e.segment_end_sec`;
const ACCEPTED_BEST_EFFORT = `NOT EXISTS (
  SELECT 1 FROM best_effort_rejections r
  WHERE r.distance_label = e.distance_label AND r.activity_id = e.activity_id
)`;

export async function loadBestEffortRows(
  db: D1Database,
  opts: { from?: string; to?: string; streamOnly?: boolean },
): Promise<StoredBestEffortRow[]> {
  const clauses = [ACCEPTED_BEST_EFFORT];
  const binds: string[] = [];
  if (opts.streamOnly) clauses.push("e.source = 'stream'");
  if (opts.from) {
    binds.push(opts.from);
    clauses.push(`a.start_date >= ?${binds.length}`);
  }
  if (opts.to) {
    binds.push(opts.to);
    clauses.push(`a.start_date <= ?${binds.length}`);
  }
  // CROSS JOIN keeps the small, date-indexed activities range on the outer
  // loop. The efforts primary key then looks up each activity's distances.
  const rows = await db
    .prepare(`SELECT ${BEST_EFFORT_COLUMNS}
      FROM activities a INDEXED BY idx_activities_start
      CROSS JOIN activity_best_efforts e ON e.activity_id = a.id
      WHERE ${clauses.join(' AND ')}`)
    .bind(...binds)
    .all<StoredBestEffortRow>();
  return rows.results ?? [];
}

export async function computeBestEfforts(
  db: D1Database,
  opts: { from?: string; to?: string } = {},
): Promise<BestEffortDistance[]> {
  if (opts.from || opts.to) return rankBestEfforts(await loadBestEffortRows(db, opts));
  // Seek directly to each distance's fastest efforts and stop at five.
  // This avoids ranking every persisted effort for the all-time panel.
  const groups = await Promise.all(BEST_EFFORT_TARGETS.map(({ label }) => distanceEfforts(db, label, 5)));
  return rankBestEfforts(groups.flat());
}

export async function distanceEfforts(db: D1Database, label: string, limit: number): Promise<StoredBestEffortRow[]> {
  const rows = await db
    .prepare(`SELECT ${BEST_EFFORT_COLUMNS}
      FROM activity_best_efforts e INDEXED BY idx_activity_best_efforts_distance_time
      CROSS JOIN activities a ON a.id = e.activity_id
      WHERE e.distance_label = ?1 AND ${ACCEPTED_BEST_EFFORT}
      ORDER BY e.seconds ASC, a.start_date DESC, e.activity_id ASC LIMIT ?2`)
    .bind(label, limit)
    .all<StoredBestEffortRow>();
  return rows.results ?? [];
}

export function rankedEffort(row: StoredBestEffortRow, index: number): BestEffortEntry {
  return {
    rank: index + 1,
    activityId: row.activity_id,
    activityName: row.activity_name,
    startDate: row.start_date,
    startDateLocal: row.start_date_local,
    seconds: row.seconds,
    paceSecPerKm: row.pace_sec_per_km,
    source: row.source,
    segmentStartSec: row.segment_start_sec ?? undefined,
    segmentEndSec: row.segment_end_sec ?? undefined,
  };
}

export function rankBestEfforts(rows: StoredBestEffortRow[]): BestEffortDistance[] {
  const sorted = [...rows].sort(
    (a, b) =>
      a.seconds - b.seconds ||
      (a.start_date > b.start_date ? -1 : a.start_date < b.start_date ? 1 : 0) ||
      (a.activity_id < b.activity_id ? -1 : a.activity_id > b.activity_id ? 1 : 0),
  );
  const byLabel = new Map<string, BestEffortEntry[]>();
  for (const row of sorted) {
    const efforts = byLabel.get(row.distance_label) ?? [];
    if (efforts.length >= 5) continue;
    efforts.push(rankedEffort(row, efforts.length));
    byLabel.set(row.distance_label, efforts);
  }
  return BEST_EFFORT_TARGETS.map((target) => ({ ...target, efforts: byLabel.get(target.label) ?? [] }));
}

export async function computeRecentBestEfforts(db: D1Database, now = new Date()): Promise<RecentEffortsResponse> {
  // One indexed 90-day read serves every window; do not scan all history
  // three times with date functions or SQL window rankings.
  const oldest = recentEffortRange(90, now).from;
  const rows = await loadBestEffortRows(db, {
    from: `${oldest}T00:00:00`,
    to: now.toISOString(),
    streamOnly: true,
  });
  const windows = RECENT_EFFORT_WINDOWS.map((days) => {
    const range = recentEffortRange(days, now);
    const distances = rankBestEfforts(rows.filter((row) => row.start_date >= `${range.from}T00:00:00`));
    return { days, ...range, distances, goldenZone: inferGoldenZone(distances) };
  });
  return { asOf: now.toISOString(), windows };
}
