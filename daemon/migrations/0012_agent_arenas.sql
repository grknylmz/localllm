-- Arenas: one prompt run by 2-4 agent lanes, each in its own git worktree off `base_sha`.
CREATE TABLE agent_arenas (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  subdir TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  prompt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE agent_arena_lanes (
  arena_id TEXT NOT NULL,
  lane INTEGER NOT NULL,
  harness TEXT NOT NULL,
  model_id TEXT,
  worktree TEXT NOT NULL,
  branch TEXT NOT NULL,
  PRIMARY KEY (arena_id, lane)
);
