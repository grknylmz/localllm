-- Whole-Mac resource samples in 10 s buckets (kept 24 h) and when each model was last used.
CREATE TABLE system_samples (
    ts INTEGER PRIMARY KEY,            -- unix seconds, bucket start
    cpu_pct REAL NOT NULL,
    gpu_pct REAL NULL,
    mem_used_bytes INTEGER NOT NULL,
    mem_wired_bytes INTEGER NOT NULL,
    mem_compressed_bytes INTEGER NOT NULL,
    swap_used_bytes INTEGER NOT NULL,
    pressure INTEGER NOT NULL,         -- max in bucket: 0 unknown, 1 normal, 2 warn, 4 critical
    disk_free_bytes INTEGER NOT NULL,
    disk_read_bps INTEGER NOT NULL,
    disk_write_bps INTEGER NOT NULL,
    thermal INTEGER NOT NULL           -- max in bucket: 0 unknown, 1 nominal, 2 fair, 3 serious, 4 critical
);
ALTER TABLE models ADD COLUMN last_used_at TEXT NULL;
