"""The answer to a request that is refused before anything was sent to a device."""

from collections.abc import Awaitable, Callable, Mapping

from fastapi import FastAPI, Request, Response
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

# The pages and HomeHub read a refusal as "nothing was sent" only with this mark. A proxy or a filter can
# answer with the same status after the request reached the house, so the status alone proves nothing.
NOT_DISPATCHED = {"X-HomeHub-Dispatch": "none"}


def register_refusals(app: FastAPI, statuses: Mapping[type[Exception], int]) -> None:
    """Answer these errors with their text. They may only be raised before a command starts."""

    def refusal(status: int) -> Callable[[Request, Exception], Awaitable[Response]]:
        async def respond(_request: Request, error: Exception) -> Response:
            return JSONResponse({"detail": str(error)}, status, NOT_DISPATCHED)

        return respond

    for kind, status in statuses.items():
        app.add_exception_handler(kind, refusal(status))

    mark_unreadable_requests(app)


def mark_unreadable_requests(app: FastAPI) -> None:
    @app.exception_handler(RequestValidationError)
    async def unreadable_request(request: Request, error: RequestValidationError) -> Response:
        response = await request_validation_exception_handler(request, error)
        response.headers.update(NOT_DISPATCHED)
        return response
