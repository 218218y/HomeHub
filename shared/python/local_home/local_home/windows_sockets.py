"""A correction for the closing of a connection in asyncio on Windows."""

import socket
from asyncio import proactor_events
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from typing import Any


@contextmanager
def complete_reset_connections() -> Iterator[None]:
    """
    Close a connection to its end also when the other side has just reset it.

    asyncio shuts the socket down before it closes it. After a reset the shutdown raises, and asyncio then leaves the
    socket open and still counts the connection. The server waits for it when it stops, until its time limit ends.
    With the socket already closed asyncio skips the shutdown and does the rest itself.
    """
    transport: Any = proactor_events._ProactorBasePipeTransport
    original = transport._call_connection_lost

    def call_connection_lost(self: Any, error: Exception | None) -> None:
        if isinstance(self._sock, socket.socket):
            with suppress(OSError):
                self._sock.shutdown(socket.SHUT_RDWR)
            self._sock.close()
        original(self, error)

    transport._call_connection_lost = call_connection_lost
    try:
        yield
    finally:
        transport._call_connection_lost = original
