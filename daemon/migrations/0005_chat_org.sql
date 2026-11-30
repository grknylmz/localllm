CREATE TABLE folders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

ALTER TABLE chats ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN folder_id TEXT NULL REFERENCES folders(id) ON DELETE SET NULL;

CREATE INDEX chats_folder_idx ON chats(folder_id);
