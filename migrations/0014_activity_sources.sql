CREATE TABLE activity_sources (
  activity_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_count INTEGER NOT NULL,
  imported_at TEXT NOT NULL,
  summary_json TEXT,
  PRIMARY KEY (activity_id, sha256)
);

-- Keep the signed, historically stored result available with its original method.
ALTER TABLE activities ADD COLUMN eligible_decoupling_pct REAL;
