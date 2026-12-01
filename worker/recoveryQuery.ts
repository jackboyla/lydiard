export const recoveryColumns = [
  'sleep_start', 'sleep_end', 'sleep_duration_min', 'time_in_bed_min', 'sleep_efficiency',
  'deep_sleep_min', 'rem_sleep_min', 'light_sleep_min', 'awake_min', 'sleep_score',
  'hrv_rmssd_ms', 'resting_hr_bpm', 'respiratory_rate', 'skin_temp_delta_c', 'spo2_avg',
  'spo2_low', 'overnight_stress', 'readiness_score', 'hrv_status',
];
export const recoveryFields = recoveryColumns.map(column => column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()));

// The original importer can still update daily_recovery after a versioned import.
// Match on both day and provider. Prefer the archive on an equal timestamp.
export function recoveryReadCtes(daySourceFilters: string, pageLimit = '') {
  return `recovery_keys(day,source) AS (
    SELECT day,source FROM daily_recovery WHERE ${daySourceFilters}
    UNION SELECT day,source FROM recovery_sources WHERE ${daySourceFilters}
    ORDER BY day,source ${pageLimit}
  ), readings AS (
    SELECT k.day AS observedDay, k.source AS provider, d.*, r.id AS archiveId,
      r.payload_json AS payload, r.updated_at AS archivedAt,
      r.id IS NOT NULL AND (d.day IS NULL OR r.updated_at >= d.updated_at) AS useArchive
    FROM recovery_keys k
    LEFT JOIN daily_recovery d ON d.day=k.day AND d.source=k.source
    LEFT JOIN recovery_sources r ON r.id=(
      SELECT id FROM recovery_sources WHERE day=k.day AND source=k.source ORDER BY id DESC LIMIT 1
    )
  ), current_recovery AS (
    SELECT observedDay AS day, provider AS source,
      ${recoveryColumns.map((col, i) => `CASE WHEN useArchive THEN json_extract(payload,'$.${recoveryFields[i]}') ELSE ${col} END AS ${recoveryFields[i]}`).join(',\n      ')},
      CASE WHEN useArchive THEN 'recovery_sources' ELSE 'daily_recovery' END AS storage,
      CASE WHEN useArchive THEN archiveId ELSE version END AS version,
      CASE WHEN useArchive THEN archivedAt ELSE created_at END AS createdAt,
      CASE WHEN useArchive THEN archivedAt ELSE updated_at END AS updatedAt,
      CASE WHEN useArchive THEN json_extract(payload,'$.raw') ELSE raw_json END AS raw
    FROM readings
  )`;
}
