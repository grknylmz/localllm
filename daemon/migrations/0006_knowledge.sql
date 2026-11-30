-- Knowledge collections: documents split into chunks with embeddings (RAG).
CREATE TABLE collections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    embed_model_id TEXT NULL,
    dims INTEGER NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE documents (
    id TEXT PRIMARY KEY,
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    source_path TEXT NULL,
    chars INTEGER NOT NULL DEFAULT 0,
    chunks INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    error TEXT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX documents_collection_idx ON documents(collection_id, created_at);
CREATE INDEX documents_status_idx ON documents(status);

-- `embedding`: L2-normalized f32 little-endian vector; NULL when the collection has no embedding model.
CREATE TABLE chunks (
    id INTEGER PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    collection_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    text TEXT NOT NULL,
    embedding BLOB NULL
);

CREATE INDEX chunks_document_idx ON chunks(document_id, idx);
CREATE INDEX chunks_collection_idx ON chunks(collection_id);

CREATE VIRTUAL TABLE chunks_fts USING fts5(text, collection_id UNINDEXED);

CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, text, collection_id) VALUES (new.id, new.text, new.collection_id);
END;

CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
    DELETE FROM chunks_fts WHERE rowid = old.id;
END;
