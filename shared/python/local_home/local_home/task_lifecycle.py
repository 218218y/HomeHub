"""Cancellation-safe ownership of admitted background work.

Cancel producers explicitly; never cancel an operation merely because its
owner is waiting for it to finish. In particular, a thread-backed operation
must keep its resources until its executor work has actually completed.
"""

import asyncio
from collections.abc import Iterable


async def drain_tasks(tasks: Iterable[asyncio.Task]) -> None:
    pending = tuple(tasks)
    if not pending:
        return
    settled = asyncio.gather(*pending, return_exceptions=True)
    cancellation = None
    while not settled.done():
        try:
            await asyncio.shield(settled)
        except asyncio.CancelledError as error:
            # A shutdown request may itself be canceled. Keep ownership of
            # the child work until cleanup completes, then propagate it.
            cancellation = error
    if cancellation is not None:
        raise cancellation


async def cancel_tasks(tasks: Iterable[asyncio.Task]) -> None:
    pending = tuple(tasks)
    for task in pending:
        if not task.done() and not task.cancelling():
            task.cancel()
    await drain_tasks(pending)
