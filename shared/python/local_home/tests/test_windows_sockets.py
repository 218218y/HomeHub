import asyncio
import contextlib
import socket
import unittest

from local_home.windows_sockets import complete_reset_connections


class ResetSocket(socket.socket):
    """A socket whose other side reset the connection a moment ago."""

    def shutdown(self, _how):
        raise ConnectionResetError(10054, "An existing connection was forcibly closed by the remote host")


class ResetConnectionTests(unittest.TestCase):
    def close_after_reset(self, correction):
        """Close one reset connection. Returns the reported errors and whether the server could then end."""

        async def run():
            loop, transports, reported = asyncio.get_running_loop(), [], []
            loop.set_exception_handler(lambda _loop, context: reported.append(type(context["exception"])))

            class Protocol(asyncio.Protocol):
                def connection_made(self, transport):
                    transports.append(transport)

            server = await loop.create_server(Protocol, "127.0.0.1", 0)
            with socket.create_connection(server.sockets[0].getsockname()):
                while not transports:  # noqa: ASYNC110 -- the connection is announced by the loop alone
                    await asyncio.sleep(0.01)
                transport = transports[0]
                connection = transport._sock
                transport._sock = ResetSocket(fileno=connection.detach())
                transport.close()
                await asyncio.sleep(0.05)
            server.close()
            try:
                await asyncio.wait_for(server.wait_closed(), 1)
            except TimeoutError:
                transport._sock.close()
                return reported, False
            return reported, True

        with correction, asyncio.Runner(loop_factory=asyncio.ProactorEventLoop) as runner:
            return runner.run(run())

    def test_a_reset_during_the_closing_does_not_hold_the_server_or_report_a_fault(self):
        self.assertEqual(self.close_after_reset(complete_reset_connections()), ([], True))

    def test_python_still_needs_the_correction(self):
        """When this fails, Python closes such a connection itself: remove `windows_sockets.py`."""
        self.assertEqual(self.close_after_reset(contextlib.nullcontext()), ([ConnectionResetError], False))
