from fastapi import Request
from fastapi.responses import RedirectResponse

from .navigation_policy import home_origin, shortcut_frame_policy


def shortcut_frame_ancestor(request: Request) -> str:
    return shortcut_frame_policy(
        method=request.method,
        path=request.url.path,
        destination=request.headers.get("sec-fetch-dest"),
        site=request.headers.get("sec-fetch-site"),
        ids=request.query_params.getlist("homeShortcut"),
    )


def home_redirect() -> RedirectResponse:
    return RedirectResponse(home_origin() + "/", status_code=302)
