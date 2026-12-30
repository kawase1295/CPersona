"""Linux host for CPersona. Only the R2 checkpoint and embeddings go to the Worker."""

import asyncio
import logging
import os
from pathlib import Path
from urllib.parse import urlsplit


def check_ram(mounts: str, path: str) -> None:
    for line in mounts.splitlines():
        parts = line.split()
        if len(parts) >= 4 and parts[1] == path and parts[2] == "tmpfs" and "noswap" in parts[3].split(","):
            return
    raise RuntimeError(f"{path} must be a private tmpfs mounted with noswap")


def configure() -> tuple[str, str]:
    os.umask(0o077)
    mounts = Path("/proc/self/mounts").read_text()
    for path in ("/data", "/tmp"):
        check_ram(mounts, path)
    if any(Path("/data").iterdir()):
        raise RuntimeError("Expected a fresh private /data mount")
    origin = os.environ["CPERSONA_STORAGE_ORIGIN"]
    url = urlsplit(origin)
    if url.scheme != "https" or not url.hostname or origin != "https://" + url.hostname:
        raise RuntimeError("Expected an HTTPS Worker origin")
    token = os.environ["CPERSONA_STORAGE_TOKEN"]
    local = os.environ["CPERSONA_AUTH_TOKEN"]
    if len(token) < 32 or len(local) < 32 or token == local:
        raise RuntimeError("Set separate storage and local credentials")
    # Configure the upstream package before it reads the environment at import.
    os.environ.update(
        CPERSONA_DB_PATH="/data/cpersona.db",
        CPERSONA_EXPORT_DIR="/data/files",
        CPERSONA_TRANSPORT="streamable-http",
        CPERSONA_HTTP_HOST="127.0.0.1",
        CPERSONA_TOOL_SURFACE="full",
        CPERSONA_DASHBOARD_REMOTE="true",
        CPERSONA_HTTP_WRITE_ROUTE="true",
        CPERSONA_LOGICAL_DIRECTORY="true",
        CPERSONA_DECLARED_FOLDERS="true",
        CPERSONA_EMBEDDING_MODE="http",
        CPERSONA_EMBEDDING_URL=origin + "/embed",
        CPERSONA_EMBEDDING_MODEL="@cf/baai/bge-m3",
        CPERSONA_OPERATING_CONTEXT_PATH=str(Path(__file__).with_name("operating-context.toml")),
        CPERSONA_MAX_CONTENT_LENGTH="110000",
        CPERSONA_RECALL_LOG="false",
        CPERSONA_RECALL_MODE="rrf",
        TMPDIR="/tmp",
        SQLITE_TMPDIR="/tmp",
    )
    return origin, token


async def main():
    origin, token = configure()
    from tokenizers import Tokenizer

    from runtime import Store, WorkersAI, config, serve

    # Dashboard URLs can contain search text. Keep access logs out of the host journal.
    logging.getLogger("uvicorn.access").disabled = True
    tokenizer = Tokenizer.from_file(str(Path(__file__).with_name("tokenizer.json")))
    store = Store(
        config.DB_PATH,
        origin,
        token=token,
        allow_empty=os.environ.get("CPERSONA_ALLOW_EMPTY") == "1",
    )
    await serve(store, WorkersAI(tokenizer, token))


if __name__ == "__main__":
    asyncio.run(main())
