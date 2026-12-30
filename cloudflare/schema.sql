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
