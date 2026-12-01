ALTER TABLE daily_checkins ADD COLUMN muscle_soreness INTEGER CHECK (muscle_soreness BETWEEN 1 AND 5);
ALTER TABLE daily_checkins ADD COLUMN stair_heaviness INTEGER CHECK (stair_heaviness BETWEEN 1 AND 5);
ALTER TABLE daily_checkins ADD COLUMN pain_location TEXT;
ALTER TABLE daily_checkins ADD COLUMN illness_symptoms TEXT;

ALTER TABLE activity_feedback ADD COLUMN controlled INTEGER CHECK (controlled IN (0,1));
ALTER TABLE activity_feedback ADD COLUMN completed INTEGER CHECK (completed IN (0,1));
ALTER TABLE activity_feedback ADD COLUMN shortened INTEGER CHECK (shortened IN (0,1));
ALTER TABLE activity_feedback ADD COLUMN reported_gait_change INTEGER CHECK (reported_gait_change IN (0,1));
ALTER TABLE activity_feedback ADD COLUMN general_fatigue INTEGER CHECK (general_fatigue BETWEEN 1 AND 5);
ALTER TABLE activity_feedback ADD COLUMN muscle_soreness INTEGER CHECK (muscle_soreness BETWEEN 1 AND 5);
ALTER TABLE activity_feedback ADD COLUMN leg_heaviness INTEGER CHECK (leg_heaviness BETWEEN 1 AND 5);
ALTER TABLE activity_feedback ADD COLUMN modification_reason TEXT;

CREATE TABLE fatigue_episodes (
  id TEXT PRIMARY KEY, onset_day TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_episode_onset ON fatigue_episodes(onset_day,id);

-- Each changed source payload is retained. The original daily_recovery table
-- remains the source for days imported before versioned storage began.
CREATE TABLE recovery_sources (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_recovery_source_versions ON recovery_sources(day,source,id DESC);

CREATE TABLE feed_status (
  source TEXT PRIMARY KEY, status TEXT NOT NULL, observed_at TEXT NOT NULL,
  run_url TEXT
);
