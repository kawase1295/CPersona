"""Cloudflare lifetime and storage adapter for the stock CPersona HTTP server."""

import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import shutil
import sqlite3
import ssl
import tempfile
import uuid
import zipfile
from datetime import datetime
from pathlib import Path

import httpx
from starlette.requests import Request
from starlette.responses import FileResponse, Response

from cpersona import config, server, session
from cpersona._vendored_mcp_common.embedding_client import EmbeddingClient, EmbedOutcome, TokenInfo

# This name is intercepted in ContainerProxy. There are no R2 credentials here.
ORIGIN = "https://storage.cpersona.invalid"
CHUNK = 8 * 1024 * 1024
PAUSES = ".session-pauses.json"


class WorkersAI(EmbeddingClient):
    """Give CPersona's native overflow tree the same window we send to Workers AI."""

    def __init__(self, tokenizer, token=""):
        super().__init__(
            mode="http",
            http_url=config.EMBEDDING_URL,
            api_key=token,
            model=config.EMBEDDING_MODEL,
            expected_dimension=1024,
            timeout=config.embedding_timeout_secs(),
            cache_size=config.EMBEDDING_CACHE_SIZE,
            cache_ttl=config.EMBEDDING_CACHE_TTL,
        )
        self.tokenizer = tokenizer
        self.special = tokenizer.num_special_tokens_to_add(False)
        self.window = 8192

    def measure(self, text):
        tokens = self.tokenizer.encode(text, add_special_tokens=False)
        count = len(tokens.ids) + self.special
        truncated = count > self.window
        end = tokens.offsets[self.window - self.special - 1][1] if truncated else len(text)
        return TokenInfo(count=count, window=self.window, truncated=truncated, window_end_char=end)

    async def count_tokens_with_outcome(self, texts):
        reports = await asyncio.to_thread(lambda: [self.measure(text) for text in texts])
        return reports, EmbedOutcome(attempted=True, ok=True)

    async def _embed_via_http(self, texts):
        reports, _ = await self.count_tokens_with_outcome(texts)
        return await super()._embed_via_http(
            [text[:report.window_end_char] for text, report in zip(texts, reports, strict=True)]
        )


async def transfer(scope, receive, send):
    """Bearer-only transfer of files inside CPersona's own import/export directory."""
    request = Request(scope, receive)
    token = os.environ.get("CPERSONA_AUTH_TOKEN")
    auth = request.headers.get("authorization", "").encode()
    name = scope["path"][len("/files/"):]
    if not token or not hmac.compare_digest(auth, ("Bearer " + token).encode()):
        return await Response(status_code=401)(scope, receive, send)
    if not re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,160}\.jsonl?", name):
        return await Response(status_code=400)(scope, receive, send)
    path = Path(config.EXPORT_DIR, name)
    if request.method == "PUT":
        with tempfile.NamedTemporaryFile(dir=path.parent) as temp:
            async for data in request.stream():
                temp.write(data)
            temp.flush()
            if path.exists():
                return await Response(status_code=409)(scope, receive, send)
            os.link(temp.name, path)
        response = Response(status_code=201)
    elif not path.is_file() or path.is_symlink():
        response = Response(status_code=404)
    elif request.method == "GET":
        response = FileResponse(path, filename=name, media_type="application/octet-stream")
    elif request.method == "DELETE":
        path.unlink()
        response = Response(status_code=204)
    else:
        response = Response(status_code=405)
    await response(scope, receive, send)


class Store:
    def __init__(self, db, origin=ORIGIN, *, token="", allow_empty=True):
        self.db = Path(db)
        self.root = self.db.parent
        self.allow_empty = allow_empty
        self.client = httpx.Client(
            base_url=origin,
            timeout=60,
            headers={"authorization": "Bearer " + token} if token else {},
            trust_env=False,
            verify=ssl.create_default_context(),
        )
        self.lock = asyncio.Lock()
        self.healthy = True
        self.digest = None
        self.last_state = None
        self.etag = None

    def restore(self):
        # An absent object is *not* a new database. Only an operator can create
        # the initial manifest. Never overwrite a store on a failed download.
        response = self.client.get("/head").raise_for_status()
        self.etag = response.headers["etag"]
        manifest = response.json()
        if manifest == {"version": 1, "empty": True}:
            if not self.allow_empty or self.db.exists():
                raise RuntimeError("Refusing to initialize from an empty checkpoint")
        else:
            if manifest["version"] != 1 or not manifest["parts"]:
                raise ValueError("Invalid store manifest")
            with tempfile.TemporaryFile() as file:
                digest = hashlib.sha256()
                for part in manifest["parts"]:
                    data = self.client.get("/part/" + part).raise_for_status().content
                    digest.update(data)
                    file.write(data)
                if digest.hexdigest() != manifest["sha256"]:
                    raise ValueError("Incomplete checkpoint")
                self.digest = manifest["sha256"]
                with zipfile.ZipFile(file) as archive:
                    if self.db.name not in archive.namelist():
                        raise ValueError("Database missing from checkpoint")
                    for item in archive.infolist():
                        path = self.root / item.filename
                        if not path.resolve().is_relative_to(self.root.resolve()):
                            raise ValueError("Unexpected checkpoint path")
                        path.parent.mkdir(parents=True, exist_ok=True)
                        with archive.open(item) as src, path.open("xb") as dst:
                            shutil.copyfileobj(src, dst)
            with sqlite3.connect(self.db) as db:
                if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                    raise ValueError("Database integrity error")
            pauses = self.root / PAUSES
            for key, expires in json.loads(pauses.read_bytes()).items():
                session._pauses[key] = datetime.fromisoformat(expires)
            session._decay()
            pauses.unlink()
        (self.root / "files").mkdir(exist_ok=True)

    def state(self, pauses):
        # A WAL frame, a checkpoint, a replaced sidecar or a new export all
        # invalidate this inexpensive hint. Hashing still deduplicates backups.
        files = {}
        for path in self.root.rglob("*"):
            if not path.is_file() or path.name.endswith(("-shm", ".lock", ".tmp")):
                continue
            try:
                stat = path.stat()
                files[path] = (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
            except FileNotFoundError:
                continue
        return files, pauses

    def save(self, pauses):
        state = self.state(pauses)
        if state == self.last_state:
            return
        # The online backup includes committed WAL pages without copying a live
        # WAL or stopping the native background task queue.
        with tempfile.TemporaryDirectory() as temp, tempfile.TemporaryFile() as file:
            copy = Path(temp) / self.db.name
            source = sqlite3.connect(self.db.as_uri() + "?mode=ro", uri=True)
            target = sqlite3.connect(copy)
            try:
                source.backup(target)
            finally:
                target.close()
                source.close()
            with zipfile.ZipFile(file, "w", zipfile.ZIP_DEFLATED, compresslevel=2) as archive:
                def add(path, name):
                    # Stable timestamps avoid re-uploading identical state.
                    info = zipfile.ZipInfo(name)
                    info.compress_type = zipfile.ZIP_DEFLATED
                    with path.open("rb") as src, archive.open(info, "w", force_zip64=True) as dst:
                        shutil.copyfileobj(src, dst)

                add(copy, self.db.name)
                archive.writestr(zipfile.ZipInfo(PAUSES), pauses)
                for path in sorted(self.root.rglob("*")):
                    if path == self.db or not path.is_file() or path.is_symlink():
                        continue
                    if path.name.endswith(("-shm", "-wal", "-journal", ".lock", ".tmp")):
                        continue
                    add(path, path.relative_to(self.root).as_posix())
            file.seek(0)
            digest = hashlib.file_digest(file, "sha256").hexdigest()
            if digest == self.digest:
                self.last_state = state
                return
            file.seek(0)
            parts = []
            while data := file.read(CHUNK):
                key = uuid.uuid4().hex
                self.client.put("/part/" + key, content=data).raise_for_status()
                parts.append(key)
            response = self.client.put(
                "/head", headers={"if-match": self.etag},
                json={"version": 1, "sha256": digest, "parts": parts},
            ).raise_for_status()
            self.etag = response.headers["etag"]
            self.digest = digest
            self.last_state = state

    async def checkpoint(self):
        session._decay()
        pauses = json.dumps({k: v.isoformat() for k, v in session._pauses.items()})
        try:
            await asyncio.to_thread(self.save, pauses)
        except BaseException:
            # Never serve or later commit the unacknowledged in-memory state.
            self.healthy = False
            logging.exception("Checkpoint failed, discarding this instance")
            asyncio.get_running_loop().call_later(1, os._exit, 1)
            raise

    def wrap(self, app):
        async def persist(scope, receive, send):
            if scope["type"] != "http":
                return await app(scope, receive, send)
            # Stateless clients also probe GET for a permanent notification
            # stream. It can never finish under the checkpoint lock.
            if scope["path"] in ("/mcp", "/mcp/") and scope["method"] not in ("POST", "OPTIONS"):
                return await Response(status_code=405, headers={"allow": "POST, OPTIONS"})(scope, receive, send)
            # Stateless MCP uses finite POST responses, including event-stream.
            # Retain them until the conditional R2 manifest swap has succeeded.
            async with self.lock:
                if not self.healthy:
                    return await Response(status_code=503)(scope, receive, send)
                messages = []

                async def collect(message):
                    messages.append(message)

                try:
                    handler = transfer if scope["path"].startswith("/files/") else app
                    await handler(scope, receive, collect)
                finally:
                    await self.checkpoint()
                for message in messages:
                    await send(message)

        return persist

    async def background(self):
        # The task queue and calibration can finish after an MCP reply.
        while True:
            await asyncio.sleep(15)
            async with self.lock:
                if self.healthy and self.db.exists():
                    await self.checkpoint()


async def main():
    from tokenizers import Tokenizer

    os.umask(0o077)
    Path(config.DB_PATH).parent.chmod(0o700)
    tokenizer = Tokenizer.from_file(str(Path(__file__).with_name("tokenizer.json")))
    # Trust the private CA only inside the container. Keep normal certificate
    # validation for the upstream version check as well as both internal hosts.
    ca = Path("/etc/cloudflare/certs/cloudflare-containers-ca.crt")
    with tempfile.NamedTemporaryFile(delete=False) as bundle:
        bundle.write(Path(ssl.get_default_verify_paths().cafile).read_bytes())
        bundle.write(b"\n" + ca.read_bytes())
        os.environ["SSL_CERT_FILE"] = bundle.name
    await serve(Store(config.DB_PATH), WorkersAI(tokenizer))


async def serve(store, embeddings):
    try:
        await asyncio.to_thread(store.restore)
        task = asyncio.create_task(store.background())
        try:
            await server.main(http_wrapper=store.wrap, embedding_client=embeddings)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            if store.healthy and store.db.exists():
                await store.checkpoint()
    finally:
        store.client.close()


if __name__ == "__main__":
    asyncio.run(main())
