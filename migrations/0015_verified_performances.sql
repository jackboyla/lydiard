CREATE TABLE verified_performances (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  distance_m REAL NOT NULL CHECK (distance_m IN (5000,10000,21097.5,42195)),
  seconds REAL NOT NULL CHECK (seconds > 0),
  source TEXT NOT NULL,
  activity_id TEXT REFERENCES activities(id),
  confirmed_at TEXT NOT NULL
);
CREATE INDEX verified_performances_day ON verified_performances(day, id);
CREATE TABLE golden_zone_anchor (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  performance_id TEXT NOT NULL REFERENCES verified_performances(id)
);
