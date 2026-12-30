# CPersona on Cloudflare

This fork starts at Cloto-dev/CPersona master 1d176eacc41fc2fd4e16f32b97d01ffbe7976696. Keep the root LICENSE (MIT, Copyright (c) 2025-2026 ClotoCore Project) with redistributions. This is an independent adaptation.

## Hosted memory MCP for mochi

The `memory.mjs` entry point runs directly on Workers with a dedicated D1 database. One deployment serves a single owner, project, agent and channel. The Worker handles the MCP connection itself. No Python service or client-side database is required.

From this directory, with a configured Wrangler CLI and a new database:

```sh
npm ci
npm test
npm run build
cp wrangler.memory.example.toml wrangler.toml
wrangler d1 create cpersona-memory
wrangler vectorize create cpersona-memory-bge-m3 --dimensions=1024 --metric=cosine
# Set the returned database_id, choose the name and set the four scope values.
wrangler d1 execute cpersona-memory --remote --file=schema.sql
wrangler deploy
wrangler secret put API_TOKEN
```

Use a separate random secret of at least 32 characters. Until it exists, the endpoint rejects use. The only route is `POST /mcp` over HTTPS (stateless MCP Streamable HTTP with JSON responses). A GET event stream is unsupported. Use `Authorization: Bearer <secret>` and `X-CPersona-Project` set to JavaScript `encodeURIComponent(PROJECT_ID)`. The latter checks for configuration mistakes. The token authorizes access. Browser requests with an Origin header are rejected. Keep the secret in the calling server's private token file. Disable request body logging.

- `store({entry})` saves a stable ID or returns the existing receipt with `duplicate: true`. Compare the receipt to the intended entry.
- `update_memory({entry,expected})` and `delete_memory({id,expected})` compare the current revision in D1. An edit advances it by one. Each write commits record and lexical index changes in one batch.
- `get_contents({id})` returns the current entry or null. `list_memories({pinned,after})` returns up to 16 entries and a numeric cursor `next` or null. Both arguments are optional.
- `reconstruct({query})` returns up to eight matches, strongest first, combining full text, record vectors and passages. `matches` aligns with `entries` by ID and order. Each item includes its admission path, a UTF-16 body offset for the excerpt, and retrieval signals. `semantic` indicates that vector retrieval ran, not that every entry matched by meaning. `degraded` indicates lexical-only operation. `pending` reports unsubmitted embeddings.

Entries contain `id`, `kind: "memory"`, `title`, `body`, `pinned`, `revision`, `updatedAt` (Unix milliseconds) and `source` (human or astra). Tool receipts are JSON text with a status and the requested entry or entries. Rejected writes, conflicts and unavailable storage produce MCP tool errors. Text and queries go to Cloudflare. The credential and contact pattern filter is a precaution and cannot guarantee redaction.

This entry point implements mochi's memory operations. Use mochi's verified migration command to import its documents. The native SQL exporter below targets a different record format. The Python dashboard, episode archive, graph and administrative APIs are outside this deployment.

### Hybrid retrieval and upgrades

Apply `schema.sql` again to the existing memory D1 before upgrading. It adds an idempotent delivery table and index. Create a fresh 1024-dimensional cosine index for this deployment and follow `wrangler.memory.example.toml` for the AI, Vectorize and scheduled bindings. Preserve the existing scope values and API secret. An existing lexical index is eligible for backfill automatically. For a fresh lexical-only deployment use `EMBEDDING = "none"` and omit the AI, Vectorize and cron bindings. Keep the original bindings until any outstanding deletions are complete. A model or index change needs a fresh backfill.

Workers AI embeds the query once with `@cf/baai/bge-m3`. The record and its body blocks have separate Vectorize namespaces. Vectors carry opaque version and part IDs, with no attached text or metadata. D1 owns the documents and versions. Updating or deleting a record immediately invalidates the old token for retrieval. Background delivery records how many vector IDs belong to a token before sending them. After a write, or every five minutes, a worker claims up to four records or retired versions with a two-minute lease. Stable IDs allow retries. The `ready` state means that Vectorize acknowledged submission. Changes can take longer to appear in queries. Check `cp_index.state`, `cp_memory_vectors.retry_at`, scheduled errors and index mutation progress. A search falls back to D1 on AI or Vectorize failure.

The hosted mode follows the uncalibrated memory path in this fork's Python source.

- `memory-recall.mjs` follows `memory_handlers.py` for CJK trigram phrases, identifier handling, RRF with K=60, optional RSF and the pool-size quality gate. It uses a retrieval depth of 20, independent of mochi's final eight-result cap. Following `reconstruct.py` Lite, up to two additional block candidates and one keyword candidate are considered after the main ranking. Treat these supplementary candidates as leads and check relevance against the text.
- `blocks.mjs` ports the block boundaries from `blocks.py` without node bounds. It respects brackets and fences, caps each block at 739 code points and folds blank spans. The best returned block per document contributes a single candidate. As in `reconstruct.py`, shared trigram and cosine ranks select an excerpt with ties broken by block order.
- The server uses the mochi document contract, title plus body for the parent input and the body for block offsets. To fit the inference window the parent is limited to an 8000-byte UTF-8 prefix. All body blocks remain eligible. Vectorize retrieves up to 100 block neighbors by cosine, replacing the Python binary scan and int8 rerank. The service does not run per-agent calibration, graph clustering or the Python quote-budget pipeline. The mochi client handles prompt budgeting.

## Other runtimes

- Default or CPERSONA_STORAGE=sqlite uses the original entry point, aiosqlite, Python search and full local feature set. Use the existing embedding settings. SQLite with Workers AI can use a separate MODE=embed Worker, CPERSONA_EMBEDDING_MODE=http, CPERSONA_EMBEDDING_URL=https://worker.example/embed and CPERSONA_EMBEDDING_API_KEY set privately to that Worker's API_TOKEN. This endpoint handles only POST /embed with 1–32 texts. It does not provide calibration, model discovery or remote vector search. Use a fresh copy of the database when changing embedding spaces.
- CPERSONA_STORAGE=d1 with the no-argument cpersona command runs a scoped stdio MCP server. Set CPERSONA_WORKER_URL to the HTTPS origin, CPERSONA_WORKER_TOKEN privately, and CPERSONA_USER_ID, CPERSONA_PROJECT_ID, CPERSONA_AGENT_ID and CPERSONA_CHANNEL to the four matching Worker values. Use MODE=native. The tools are store(content,msg,source), archive_episode(summary,source), recall(query,limit,mode,min_score), update(id,revision,content), delete(id,revision), associate(id,target,relation) and traverse(id). This is a reduced tool surface. Existing Python library functions, dashboard, CLI subcommands and maintenance operations remain SQLite-specific.
- MODE=mochi exposes only POST /mochi/recall against the existing astra_knowledge table. It returns ranked identifiers, revisions, update times and match reasons. It never accepts writes to the source table. The host owns source CRUD and the final prompt. Only memories in the exact mochi-v1 user/project workspace participate. Skills and implicit cross-project access are excluded. Use a separate deployment from the native MCP store.

## Bindings and isolation for worker.mjs

Use wrangler.example.toml as a template. Give each owner and scope a dedicated Worker and independent random API_TOKEN secret of at least 32 characters. Never share the token with browsers or include secrets in config files. Each request uses Bearer authentication. Native calls must match all four scope keys. There is no implicit global pool or user switching. Separate databases and indexes are recommended across trust boundaries. Text and queries are processed remotely. Pattern checks catch common credential and personal data formats but do not guarantee redaction. Do not send private data. Disable request body logging.

For native or mochi, apply schema.sql to a backed-up development D1 database. Use EMBEDDING=none for lexical-only search or workers-ai with AI and a fresh 1024-dimensional cosine VECTORS binding. MODE=embed requires only AI and its dedicated secret. Remove the scheduled trigger for embed. The sample cron reconciles up to eight stale and eight missing index rows and embeds up to four documents per pass. A failed upsert remains retryable. Keep Vectorize bound until outstanding deletions have drained. Check cp_index counts by scope and state, scheduled failures and response degraded flags. A current-version join suppresses stale hits before asynchronous cleanup. Vectorize acknowledgements can precede visibility. Avoid concurrent manual synchronizations.

## Port and contracts

The Worker uses D1 prepared statements and batches. It cannot use aiosqlite connection locks, NumPy scans or the Python process lifecycle. The port in rank.mjs follows cpersona/memory_handlers.py and docs/behavior-contracts.md. The three arms are memory and episode FTS5 trigram results with short substring fallback, and namespace-filtered Vectorize results (cosine at least 0.6). Depth is 32 per arm. RRF uses K=60. RSF normalizes each active arm by min/max, maps equal values to one, and averages votes. The strongest result is last. Empty queries list recent rows oldest first. EPISODE_PENALTY=true opts into exponential decay at 0.01 per hour before the latest episode creation with a floor of 0.5. The fixed min_score gate uses RSF, cosine or normalized RRF. It is not the upstream adaptive gate. Matches expose signal, score, prior and quality. Associations are directed one-hop edges, queried separately.

Differences include strict scope-local message and source/content deduplication, summary-only episodes, revisioned CRUD, and no cross-bucket reads. The D1 subset omits Cascade, scan-window reach, confidence calibration, autocut, profile injection, lock operations, full entity graph, reconstruct, task queues, ACL and session plugins. Keep SQLite for those workflows. No automatic fallback writes occur on Worker failure.

## Offline migration for native mode

Stop writers and create a consistent SQLite backup including committed WAL data. Verify ownership. Work from an offline copy of schema v21. Run from this repo with Node 24.14+.

```sh
node cloudflare/export.mjs backup.db owner-dev project-dev mochi main
node cloudflare/export.mjs backup.db owner-dev project-dev mochi main cloudflare/import.private.sql
```

The first command prints eligible counts and skipped record IDs. The second creates a new sensitive SQL file without overwriting a file. Review privately and import only into an empty, isolated development destination after schema.sql. Compare counts, skips and representative recall results before switching clients. Duplicate keys skip rather than overwrite. Never replay after edits or deletions. Keep the source intact. Locked or suspicious records are excluded. Only exact nonempty scopes are supported. Only source.id, message ID, text, summary and timestamps are carried where available. IDs are regenerated. Profiles, links, extra metadata, embeddings, history and access controls are not migrated. For rollback, stop new writes, reconcile changes and switch back to the original SQLite configuration. Protect and dispose of private exports under your data policy.

## Verification and upstream tracking

```sh
uv sync --frozen
uv run --frozen pytest -q
npm --prefix cloudflare ci
npm --prefix cloudflare test
git remote -v
git fetch upstream --tags
git log --oneline HEAD..upstream/master
git diff upstream/master...HEAD -- cpersona cloudflare tests
```

Keep upstream pointed at https://github.com/Cloto-dev/CPersona.git and reserve origin for a verified owner fork. The documentation tests resolve local 2.5.x and 2.6.x or origin branches. In an upstream-only clone create local tracking references with git branch --no-track 2.5.x upstream/2.5.x and similarly for 2.6.x. Keep uv caches outside the source scan. Review upstream changes to contracts, schema, embedding protocols and retrieval on an integration branch before adopting them. Test against Miniflare first. Real service limits, cost, latency, availability and model quality require separate development-environment verification.
