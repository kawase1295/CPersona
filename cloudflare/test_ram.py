"""Offline regressions for the local CPersona process."""

import asyncio
import tempfile
import unittest
from pathlib import Path

import httpx

from ram import check_ram
from runtime import Store


class RamTest(unittest.TestCase):
    def test_ram_mount_cannot_fall_back_to_disk_or_swap(self):
        check_ram("tmpfs /data tmpfs rw,noswap 0 0", "/data")
        for line in ("", "disk /data xfs rw 0 0", "tmpfs /data tmpfs rw 0 0", "tmpfs /other tmpfs rw,noswap 0 0"):
            with self.assertRaises(RuntimeError):
                check_ram(line, "/data")

    def test_existing_service_rejects_a_fresh_manifest(self):
        with tempfile.TemporaryDirectory() as temp:
            store = Store(Path(temp) / "cpersona.db", allow_empty=False)
            store.client.close()
            response = httpx.Response(200, headers={"etag": '"a"'}, json={"version": 1, "empty": True})
            store.client = httpx.Client(
                base_url="https://test.invalid",
                transport=httpx.MockTransport(lambda _: response),
            )
            self.addCleanup(store.client.close)
            with self.assertRaises(RuntimeError):
                store.restore()
            self.assertFalse(store.db.exists())

    def test_stream_probe_does_not_take_writer_lock(self):
        async def exercise():
            store = Store("/data/cpersona.db")
            try:
                messages = []

                async def send(message):
                    messages.append(message)

                async def unexpected(*_):
                    self.fail("stream reached the MCP handler")

                scope = {"type": "http", "path": "/mcp", "method": "GET"}
                async with store.lock:
                    await asyncio.wait_for(store.wrap(unexpected)(scope, unexpected, send), 1)
                self.assertEqual(messages[0]["status"], 405)
            finally:
                store.client.close()

        asyncio.run(exercise())


if __name__ == "__main__":
    unittest.main()
