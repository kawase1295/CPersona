"""Cloudflare adapter: SQLite WAL durability, fail-closed restore and reply ordering."""

import asyncio
import json
import sqlite3
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from cloudflare import runtime
from cpersona import session


@pytest.fixture
def store_factory(tmp_path, monkeypatch):
    # Make even a small SQLite database span several R2 objects.
    monkeypatch.setattr(runtime, "CHUNK", 240)
    monkeypatch.setattr(session, "_pauses", {})
    objects = {"/head": b'{"version":1,"empty":true}'}
    writes = []
    clients = []

    def storage(req):
        key = req.url.path
        etag = f'"{len(writes)}"'
        if req.method == "GET":
            if key not in objects:
                return httpx.Response(404)
            return httpx.Response(200, content=objects[key], headers={"etag": etag})
        if key == "/head":
            if req.headers.get("if-match") != etag:
                return httpx.Response(412)
            writes.append(key)
        objects[key] = req.content
        return httpx.Response(200, headers={"etag": f'"{len(writes)}"'})

    def make():
        folder = tmp_path / str(len(clients))
        folder.mkdir()
        store = runtime.Store(folder / "test.db")
        store.client.close()
        store.client = httpx.Client(base_url=runtime.ORIGIN, transport=httpx.MockTransport(storage))
        clients.append(store.client)
        return store

    yield make, objects, writes
    for client in clients:
        client.close()


def test_cold_restore_and_fencing(store_factory):
    make, objects, writes = store_factory
    first = make()
    first.restore()
    stale = make()
    stale.restore()
    deadline = datetime.now(UTC) + timedelta(minutes=10)
    with sqlite3.connect(first.db) as conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("CREATE TABLE notes (content)")
        conn.execute("INSERT INTO notes VALUES ('京都')")
        conn.commit()
        first.db.with_suffix(".db.calibration.json").write_text("settings")
        (first.root / "files" / "copy.json").write_text("export")
        session._pauses["test"] = deadline
        asyncio.run(first.checkpoint())
        asyncio.run(first.checkpoint())
        assert len(writes) == 1
        assert len(json.loads(objects["/head"])["parts"]) > 1
        session._pauses.clear()
        new = make()
        new.restore()
        assert session._pauses["test"] == deadline
        with sqlite3.connect(new.db) as restored:
            assert restored.execute("SELECT content FROM notes").fetchone() == ("京都",)
        assert new.db.with_suffix(".db.calibration.json").read_text() == "settings"
        assert (new.root / "files" / "copy.json").read_text() == "export"
        conn.execute("INSERT INTO notes VALUES ('東京')")
        conn.commit()
        asyncio.run(first.checkpoint())
    assert len(writes) == 2
    with sqlite3.connect(stale.db) as conn:
        conn.execute("CREATE TABLE other (name)")
    with pytest.raises(httpx.HTTPStatusError, match="412"):
        stale.save("{}")
    assert len(writes) == 2
    part = json.loads(objects["/head"])["parts"][0]
    objects["/part/" + part] = b"bad"
    with pytest.raises(ValueError, match="Incomplete"):
        make().restore()
    del objects["/head"]
    with pytest.raises(httpx.HTTPStatusError, match="404"):
        make().restore()


def test_uncommitted_reply_never_leaves_process(store_factory, monkeypatch):
    make, _, writes = store_factory
    store = make()
    store.restore()
    sent = []

    async def ready(scope, receive, send):
        with sqlite3.connect(store.db) as db:
            db.execute("CREATE TABLE IF NOT EXISTS records (id)")
            db.execute("INSERT INTO records VALUES (42)")
        await send({"type": "http.response.start", "status": 200})
        await send({"type": "http.response.body", "body": b"success"})
        assert sent == []

    async def send(message):
        assert writes
        sent.append(message)

    handle = store.wrap(ready)
    scope = {"type": "http", "path": "/mcp"}
    asyncio.run(handle(scope, None, send))
    assert sent[-1]["body"] == b"success"
    sent.clear()
    monkeypatch.setattr(runtime.os, "_exit", lambda code: None)
    store.etag = "stale"
    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(handle(scope, None, send))
    assert sent == []
    assert not store.healthy
    asyncio.run(handle(scope, None, send))
    assert sent[0]["status"] == 503
