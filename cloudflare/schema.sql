-- Separate from SQLite migrations. No FTS row or vector is authoritative.
CREATE TABLE IF NOT EXISTS cp_records (
 id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('mem','ep')), msg TEXT NOT NULL,
 content TEXT NOT NULL, source TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
 created INTEGER NOT NULL, updated INTEGER NOT NULL, UNIQUE(scope,kind,source,content)
);
CREATE UNIQUE INDEX IF NOT EXISTS cp_msg ON cp_records(scope,msg) WHERE msg<>'';
CREATE TABLE IF NOT EXISTS cp_edges (
 scope TEXT NOT NULL, a INTEGER REFERENCES cp_records(id) ON DELETE CASCADE,
 b INTEGER REFERENCES cp_records(id) ON DELETE CASCADE, relation TEXT NOT NULL,
 PRIMARY KEY(scope,a,b,relation)
);
CREATE TABLE IF NOT EXISTS cp_index (
 token TEXT PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
 revision INTEGER NOT NULL, updated INTEGER NOT NULL, state TEXT NOT NULL,
 UNIQUE(scope,id,revision,updated)
);
CREATE VIRTUAL TABLE IF NOT EXISTS cp_fts USING fts5(token UNINDEXED, content, tokenize='trigram');

-- Only opaque IDs and delivery state. Keep the part count until a
-- retired version's vectors have been deleted, even after a Worker restart.
CREATE TABLE IF NOT EXISTS cp_memory_vectors (
 token TEXT PRIMARY KEY, scope TEXT NOT NULL, parts INTEGER NOT NULL DEFAULT 0,
 retry_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS cp_memory_retry ON cp_memory_vectors(scope,retry_at);
