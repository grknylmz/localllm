-- Session notes: the per-chat memory the model keeps with the note tools and the user edits in the
-- Notes tile. `n` numbers notes within a chat (#1, #2 …) so small models can refer to them.
CREATE TABLE chat_notes (
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    n INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('fact', 'decision', 'todo', 'done')),
    text TEXT NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('model', 'user')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (chat_id, n)
);
