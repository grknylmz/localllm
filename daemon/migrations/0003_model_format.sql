-- Weight format ('gguf' runs on llama-server, 'mlx' on mlx_lm.server) and embedding-only models.
ALTER TABLE models ADD COLUMN format TEXT NOT NULL DEFAULT 'gguf';
ALTER TABLE models ADD COLUMN is_embedding INTEGER NOT NULL DEFAULT 0;
