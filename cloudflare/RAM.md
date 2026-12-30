# CPersona in RAM with R2 and Workers AI

The Python process runs the full upstream MCP server, SQLite, FTS, vector
ranking, maintenance tasks and the read-only dashboard. Only the authenticated
storage and embedding routes run on the Worker. The same R2 checkpoint format
works with the [Containers deployment](README.md). Use one writer per bucket.

## Storage and limits

The systemd unit mounts private Linux tmpfs filesystems for the live database
and scratch space. Both require `noswap`. The service refuses a disk-backed
directory and refuses an empty store by default. The OS still stores the
executable, libraries and tokenizer. The unit allows 2 GiB for the live
directory, 3 GiB for temporary files and 6 GiB for the entire service. These
are ceilings. Monitor peak usage, including WAL, exports, backup and compression,
before increasing the corpus. Set enough RAM aside for the rest of the host.

A response waits for the R2 manifest update if state changed. Background work
checkpoints every 15 seconds. Restore verifies all parts and checks SQLite.
An upload failure stops the service so the next process starts from committed
state. A lost response can still mean a committed change. Check before retrying.
The snapshot includes the entire database and exported files. This favors small
private stores. Keep exports short-lived. The Worker also receives the text and
queries to embed.

## Set up the Worker

Use a dedicated private R2 bucket. On a brand-new bucket only, initialize the
`head` object as described under [Deploy](README.md#deploy). For an existing
store keep the original bucket, manifest and parts. Choose a unique service
name and configure the bucket in `wrangler.ram.toml`. From this directory
run `npm ci`, then `npx wrangler deploy -c wrangler.ram.toml --secrets-file <private-json>`.
The JSON contains only `STORAGE_TOKEN`, a random secret of at least 32 bytes.
Keep credentials outside the checkout and restrict them to the owner.

## Set up the host

Use Linux with systemd and tmpfs noswap support. From the repository root
prepare a service directory that the runtime user can read. The installer
needs write access during setup.

```sh
set -eu
root=/opt/mochi-persona
sudo install -d -m 0755 -o "$(id -un)" -g "$(id -gn)" "$root"
uv venv --python 3.13 "$root/venv"
uv export --frozen --no-dev --no-emit-project -o "$root/requirements.txt"
uv pip install --python "$root/venv/bin/python" -r "$root/requirements.txt"
uv pip install --python "$root/venv/bin/python" --no-deps . tokenizers==0.22.2
install -m 0600 cloudflare/ram.py cloudflare/runtime.py cloudflare/operating-context.toml "$root/"
curl -fsSL https://huggingface.co/BAAI/bge-m3/resolve/5617a9f61b028005a4858fdac845db406aefb181/tokenizer.json -o "$root/tokenizer.json"
echo "21106b6d7dab2952c1d496fb21d5dc9db75c28ed361a05f5020bbba27810dd08  $root/tokenizer.json" | sha256sum -c -
```

Write the following variables to `~/.config/astra-console/cpersona-ram.env`
with mode 0600. Use different high-entropy secrets for storage and MCP.

* `CPERSONA_STORAGE_ORIGIN` is the HTTPS origin of the new storage Worker.
* `CPERSONA_STORAGE_TOKEN` is the Worker's storage secret.
* `CPERSONA_AUTH_TOKEN` is the local bearer shared with the mochi server.
* `CPERSONA_DASHBOARD_PUBLIC_URL` is mochi's HTTPS origin. Its authenticated
  proxy serves the dashboard at `/dashboard/` on the same host.

For a new store set `CPERSONA_ALLOW_EMPTY=1` only for the initial bootstrap.
Remove it after the first successful R2 checkpoint and verify a restart.
For a migration, first stop writes, take a verified R2 backup, and disable
the old Worker. Confirm the new storage endpoint serves the same manifest.

```sh
sed -e "s|@USER@|$(id -un)|g;s|@UID@|$(id -u)|g;s|@HOME@|$HOME|g" \
  cloudflare/mochi-persona.service.in | sudo tee /etc/systemd/system/mochi-persona.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now mochi-persona.service
```

Connect mochi to `http://127.0.0.1:8402/mcp` with the local bearer. Never
publish this port. Keep the existing agent ID. Verify the library, semantic
search and dashboard session before resuming writes. To switch back, stop
the local process first and restore the other service from the latest
committed manifest. Do not restart a stale writer.

Run `npm test` and `/opt/mochi-persona/venv/bin/python -B -m unittest test_ram`
from this directory. Test restart and recovery on a separate staging bucket.
