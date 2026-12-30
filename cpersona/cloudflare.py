"""Scope-bound D1 transport for the cpersona stdio entry point."""

import os

import httpx
from mcp.server.fastmcp import FastMCP


def server(env, transport=None):
    url = httpx.URL(env["CPERSONA_WORKER_URL"])
    token = env["CPERSONA_WORKER_TOKEN"]
    if (url.scheme != "https" or not url.host or url.userinfo or url.path != "/"
            or url.query or url.fragment or len(token) < 32):
        raise ValueError("Expected HTTPS Worker origin and dedicated token")
    scope = {axis: env["CPERSONA_" + axis.upper()]
             for axis in ("user_id", "project_id", "agent_id", "channel")}
    if not all(scope.values()):
        raise ValueError("Missing scope")
    mcp = FastMCP("CPersona D1")

    async def call(operation, **payload):
        try:
            async with httpx.AsyncClient(transport=transport, trust_env=False, timeout=12) as client:
                response = await client.post(
                    url.join("/" + operation), json={**payload, **scope},
                    headers={"Authorization": "Bearer " + token},
                )
                response.raise_for_status()
                return response.json()
        except (httpx.HTTPError, ValueError):
            raise RuntimeError("CPersona Worker request failed. Verify revision before retry.") from None

    @mcp.tool()
    async def store(content: str, msg: str = "", source: str = "") -> dict:
        """Store an explicitly requested memory. Use a stable message id for retries."""
        return await call("store", content=content, msg=msg, source=source)

    @mcp.tool()
    async def archive_episode(summary: str, source: str = "") -> dict:
        """Archive a supplied summary. No transcript or summarizer is used."""
        return await call("archive_episode", content=summary, source=source)

    @mcp.tool()
    async def recall(query: str, limit: int = 10, mode: str = "rrf", min_score: float = 0) -> dict:
        """Return matches strongest last. Choose rrf or rsf. Empty query lists recent records."""
        return await call("recall", query=query, limit=limit, mode=mode, min_score=min_score)

    @mcp.tool()
    async def associate(id: int, target: int, relation: str) -> dict:
        """Declare one directed relation between two records in this scope."""
        return await call("associate", id=id, target=target, relation=relation)

    @mcp.tool()
    async def traverse(id: int) -> dict:
        """List up to 64 outgoing links without changing recall ranking."""
        return await call("traverse", id=id)

    @mcp.tool()
    async def update(id: int, revision: int, content: str) -> dict:
        """Correct a record at the given revision."""
        return await call("update", id=id, revision=revision, content=content)

    @mcp.tool()
    async def delete(id: int, revision: int) -> dict:
        """Delete a record at the given revision."""
        return await call("delete", id=id, revision=revision)

    return mcp


def run():
    server(os.environ).run(transport="stdio")
