# CPersona on Cloudflare

For a Linux host with limited disk space, see [CPersona in RAM with R2 and Workers AI](RAM.md). This runs the full Python service on the host. The rest of this page describes the alternative Cloudflare Containers deployment. Run only one writer against a given bucket.

This folder deploys the [upstream Python server](../cpersona/server.py) as a private
Streamable HTTP MCP service. The repository's Dockerfile builds the wheel. The
Cloudflare image adds the storage adapter and BGE-M3 tokenizer. All tool schemas,
handlers, SQLite migrations, FTS5, ranking, associations, folders, episodes, task
queue, calibration, diagnostics and the read-only dashboard come from CPersona.

The example publishes the full surface (35 tools at upstream revision
`6ce14978`). Set `TOOL_SURFACE = "default"` for the six core tools and the three
operation gateways. mochi uses the full surface. The two settings for directory
and folder operations are enabled on the Cloudflare image.

## Topology and scope

- One Worker origin and one high-entropy bearer token serve one trusted owner.
  The credential can operate on **all** agents, including export and deletion.
  Keep it on a trusted server. The dashboard uses upstream's separate one-time
  link and signed read-only session.
- The Worker sends requests to one named Durable Object and one Linux container.
  R2 holds the durable state. Use a separate private bucket per deployment.
- Container egress to two internal hostnames is handled by ContainerProxy with
  TLS verification. Workers AI embeds text and queries with `@cf/baai/bge-m3`.
  CPersona searches the embeddings in its own store and selects and ranks
  candidates using its normal algorithms. The tokenizer is pinned and hash
  checked. Text beyond the 8,192-token input window uses the upstream overflow
  tree and block queue. The provider controls the model weights, so the
  capabilities response reports an incomplete fingerprint.
- The example uses RRF. RSF and cascade are available through `RECALL_MODE`.
  Recall logging is off by default. Set `RECALL_LOG = "true"` to keep queries
  and recall traces. The example allows 110,000 characters to accommodate
  escapes in mochi's serialized documents. A deployment without that override
  uses 16,000. Edit [operating-context.toml](operating-context.toml) to supply
  operating guidance or an enforced project registry.
- The update tool can check for new releases. Apply upgrades by rebuilding and
  deploying the image. Desktop startup, stdio, and browser-launch commands
  belong on the client. This example uses upstream's single-token HTTP mode.
  It does not configure an OAuth issuer or a multi-user ACL.

## Deploy

Use an account with Containers, R2, Workers AI and Workers enabled. Charges can
apply. Use a Docker engine able to build linux/amd64 images and a Wrangler login
with access to those resources. Run from the repository root.

```sh
npm ci --prefix cloudflare
docker build --platform linux/amd64 -t cpersona-upstream:local .
docker build --platform linux/amd64 -t cpersona-native:v5 cloudflare
cd cloudflare
npx wrangler containers push cpersona-native:v5
cp wrangler.example.toml wrangler.toml
```

Set `image` to the registry URL printed by the push. Set `PUBLIC_URL` to the
exact HTTPS origin of the Worker, without a trailing slash or path. Customize
the Worker and bucket names in the private config. Keep the bucket private.

**Only for a new store**, create a new bucket and initialize its manifest once.
Overwriting the manifest of an existing store would discard its active snapshot.
The following sequence stops if creation fails.

```sh
set -e
umask 077
bucket=cpersona-native
npx wrangler r2 bucket create "$bucket"
printf '%s' '{"version":1,"empty":true}' | npx wrangler r2 object put "$bucket/head" --remote --pipe
mkdir -p "$HOME/.config/cpersona"
node --input-type=module <<'JS'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
const TOKEN = randomBytes(40).toString('base64url')
writeFileSync(process.env.HOME + '/.config/cpersona/secrets.json', JSON.stringify({TOKEN}),
  {mode:0o600,flag:'wx'})
JS
npx wrangler deploy --secrets-file "$HOME/.config/cpersona/secrets.json" --containers-rollout immediate
```

Wait until the container rollout completes before checking the service. On
updates, keep the same Worker name, object class, bucket and token. Rebuild
both images with a new registry tag, update `image` and deploy. A change to
the container's environment, including a rotated token, needs a fresh instance.

## Use

Connect a Streamable HTTP client to `https://<worker>/mcp` with the
`Authorization: Bearer <TOKEN>` header. Allow time for a cold restore.
`tools/list` returns the native MCP schemas. Use `open_dashboard` for a one-time
link. Never place a bearer token or dashboard link in a log. The owner API is
available under `/api/v1/`, including the upstream batch write route.

For file transfers, give `export_memories` a path such as
`/data/files/example.json`. Download it via an authenticated GET to
`/files/example.json`. PUT a new file to that URL for `import_memories`, then
pass the matching absolute path to the tool. PUT refuses overwrites. DELETE
removes only the transfer file. Use a simple ASCII filename ending in
`.json` or `.jsonl`. The export directory confines both native tools.

## Durability and recovery

The adapter restores the private R2 manifest, verifies the archive digest and
checks SQLite integrity before serving. An absent or unreadable manifest stops
startup. It will never silently boot an empty replacement. The adapter serializes
requests and uses SQLite's online backup API to include committed WAL writes.
It also preserves the calibration sidecar, index files, export files, dashboard
key and unexpired pause deadlines. A new archive is uploaded in 8 MiB chunks.
Only a successful conditional change of `head` publishes those chunks. A stale
writer or failed checkpoint cannot return its buffered success response. An
ambiguous transport failure should be reconciled by reading the store before
retrying a mutation.

Background writes are checked every 15 seconds and after requests. The
persistent task queue lets the next instance resume pending work. A crash can
lose progress since the last checkpoint. The adapter rewrites the compressed
archive on changes and buffers finite HTTP responses, so plan for storage,
memory, latency and R2 operations as the store grows. The previous archive's
parts are reclaimed after the swap. Interrupted uploads can leave unreferenced
parts. Take independent backups of the manifest and its referenced parts
while writes are stopped. Restore those parts and then the manifest to a
fresh bucket for recovery.

## Checks

```sh
uv run --frozen pytest -q tests/test_cloudflare.py
npm --prefix cloudflare test
npm --prefix cloudflare run build
```

The tests cover WAL recovery, stale writes, missing and corrupt parts, response
ordering, R2 conditional updates and Workers AI output validation. A deployed
smoke test should also store a temporary record, check vector recall, restart
the container, validate the record and remove the temporary data.
