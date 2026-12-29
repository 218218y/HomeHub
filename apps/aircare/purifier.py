"""What a purifier answers, and what may be changed in it in its present mode."""

from collections.abc import Sequence

from local_home.contracts import Json
from miot import FIELDS, MODELS, ConnectionFailure, Session

# Read the operating mode and its related properties together. A valid write
# range is not the same thing as a value currently reported by the firmware.
MODE_FIELDS = ("mode", "favoriteLevel", "favoriteSpeed", "fanLevel", "manualLevel")
FAVORITE_FIELDS = frozenset({"favoriteLevel", "favoriteSpeed"})
LEVEL_FIELDS = frozenset({"fanLevel", "manualLevel"})
REQUIRED_MODE = {**dict.fromkeys(FAVORITE_FIELDS, 2), **dict.fromkeys(LEVEL_FIELDS, 3)}


def controls_for(model: str, values: Json) -> list[str]:
    controls = {name for name in values if FIELDS[name].writable and name not in REQUIRED_MODE}
    mode = values.get("mode")
    if mode == 2 and model in MODELS:
        # Both profiles document these absolute writes. A custom RPM can leave
        # no valid preset level; a missing read must not prevent choosing one.
        controls.update(FAVORITE_FIELDS)
    elif mode == 3:
        controls.update(name for name in LEVEL_FIELDS if name in values)
    return [name for name in FIELDS if name in controls]


ALL_FIELDS = (*MODE_FIELDS, *(name for name in FIELDS if name not in MODE_FIELDS))


def read_groups(session: Session, names: Sequence[str], values: Json) -> Sequence[str]:
    """Read `names` in groups of five into `values`, and return the names that were not answered."""
    for index in range(0, len(names), 5):
        try:
            values.update(session.read(list(names[index : index + 5])))
        except ConnectionFailure:
            return names[index:]
    return ()


def snapshot(session: Session) -> Json:
    values: Json = {}
    read_groups(session, ALL_FIELDS, values)
    if not values:
        raise ConnectionFailure()
    return values
