"""D1 is an explicit transport choice. No real Worker or local store needed."""
import asyncio
import json
import sys

import httpx
import pytest

from cpersona import cloudflare, entry


def test_stdio(monkeypatch):
    calls = []
    monkeypatch.setattr(sys, "argv", ["cpersona"])
    monkeypatch.setenv("CPERSONA_STORAGE", "d1")
    monkeypatch.setattr(cloudflare, "run", lambda: calls.append("remote"))
    entry.run()
    assert calls == ["remote"]
    monkeypatch.setenv("CPERSONA_STORAGE", "unknown")
    with pytest.raises(SystemExit):
        entry.run()


def test_d1_tools():
    env = dict(CPERSONA_WORKER_URL="https://test.invalid", CPERSONA_WORKER_TOKEN="x"*40,
               CPERSONA_USER_ID="u", CPERSONA_PROJECT_ID="p", CPERSONA_AGENT_ID="a", CPERSONA_CHANNEL="c")

    def reply(request):
        assert request.headers["authorization"] == "Bearer " + "x"*40
        assert request.url.path == "/recall"
        assert json.loads(request.content) == dict(user_id="u", project_id="p", agent_id="a",
            channel="c", query="旅行", mode="rsf", limit=10, min_score=0)
        return httpx.Response(200, json={"messages": []})

    server = cloudflare.server(env, httpx.MockTransport(reply))
    tools = asyncio.run(server.list_tools())
    assert {tool.name for tool in tools} == {"recall", "store", "archive_episode", "update",
                                              "delete", "associate", "traverse"}
    result = asyncio.run(server.call_tool("recall", {"query": "旅行", "mode": "rsf"}))
    assert json.loads(result[0].text) == {"messages": []}
    with pytest.raises(ValueError):
        cloudflare.server({**env, "CPERSONA_WORKER_URL": "http://test.invalid"})
