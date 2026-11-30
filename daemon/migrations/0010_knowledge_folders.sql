-- Linked folders: a collection can mirror one folder; syncs add, reindex and remove its documents.
ALTER TABLE collections ADD COLUMN folder TEXT NULL;
ALTER TABLE collections ADD COLUMN synced_at TEXT NULL;
ALTER TABLE collections ADD COLUMN sync_error TEXT NULL;
-- Size and modification time (unix ms) of a path-sourced file when last queued; NULL for uploads.
ALTER TABLE documents ADD COLUMN source_size INTEGER NULL;
ALTER TABLE documents ADD COLUMN source_mtime INTEGER NULL;
