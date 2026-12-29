"""An isolated lifecycle run owns no physical Lighting hardware.

The same immutable scope selects the Windows exclusion name and denies all
physical transport. There is deliberately no independent lock override.
"""

import os
import re
from collections.abc import Mapping


def read_test_scope(environment: Mapping[str, str]) -> str | None:
    scope = environment.get("HOMEHUB_LIGHTING_TEST_SCOPE")
    if scope is None:
        return None
    if environment.get("HOMEHUB_TEST_LOCAL_ONLY") != "1" or not re.fullmatch(r"[0-9a-f]{32}", scope):
        raise ValueError("Invalid isolated Lighting test scope.")
    return scope


TEST_SCOPE = read_test_scope(os.environ)


def reservation_name(name: str) -> str:
    return name if TEST_SCOPE is None else f"{name}.Test.{TEST_SCOPE}"


def require_physical_transport() -> None:
    if TEST_SCOPE is not None:
        raise OSError("Physical Lighting transport is disabled in an isolated test.")
