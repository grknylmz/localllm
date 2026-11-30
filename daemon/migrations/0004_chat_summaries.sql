-- Rolling summary of a chat's oldest turns for the "summarize" context strategy. `covered` is how
-- many leading history messages it condenses and `covered_hash` fingerprints them, so the summary
-- is reused while those messages are unchanged and extended when more turns fall out of the window.
CREATE TABLE chat_summaries (
    chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
    covered INTEGER NOT NULL,
    covered_hash TEXT NOT NULL,
    summary TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
