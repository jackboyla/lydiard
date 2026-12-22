-- Revocable read-only share key for giving any LLM read access to training history.
CREATE TABLE IF NOT EXISTS llm_share_tokens (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  rotated_at TEXT NOT NULL
);
