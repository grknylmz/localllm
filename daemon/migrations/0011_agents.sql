-- Recent agent launch folders, with the harness and model last used in each.
CREATE TABLE agent_folders (
  path TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  model_id TEXT,
  last_used_at TEXT NOT NULL
);
