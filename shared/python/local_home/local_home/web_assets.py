import mimetypes

# Windows takes file types from the registry, which does not have to know this one.
mimetypes.add_type("font/woff2", ".woff2")


def cache_control(path: str, status: int) -> str:
    """Only the typeface is kept: updates do not change it, and loading it anew for each page may show another one."""
    return "max-age=604800" if path.endswith(".woff2") and status in (200, 304) else "no-store"
