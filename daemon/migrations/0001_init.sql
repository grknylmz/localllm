CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE models (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    repo TEXT NOT NULL,
    variant TEXT NOT NULL,
    display_name TEXT NOT NULL,
    primary_path TEXT NOT NULL,
    mmproj_path TEXT NULL,
    size_bytes INTEGER NOT NULL,
    quant TEXT NULL,
    arch TEXT NULL,
    ctx_max INTEGER NULL,
    has_vision INTEGER NOT NULL DEFAULT 0,
    load_ctx INTEGER NOT NULL,
    load_ngl INTEGER NOT NULL,
    added_at TEXT NOT NULL
);

CREATE TABLE downloads (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    repo TEXT NOT NULL,
    variant TEXT NOT NULL,
    status TEXT NOT NULL,
    total_bytes INTEGER NOT NULL,
    done_bytes INTEGER NOT NULL DEFAULT 0,
    error TEXT NULL,
    files_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    model_id TEXT NULL,
    system_prompt TEXT NOT NULL DEFAULT '',
    params_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    reasoning TEXT NULL,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    stats_json TEXT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX messages_chat_idx ON messages(chat_id, created_at);

CREATE VIRTUAL TABLE messages_fts USING fts5(content, chat_id UNINDEXED);

CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, content, chat_id) VALUES (new.rowid, new.content, new.chat_id);
END;

CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = old.rowid;
END;

CREATE TRIGGER messages_au AFTER UPDATE OF content ON messages BEGIN
    UPDATE messages_fts SET content = new.content WHERE rowid = old.rowid;
END;
