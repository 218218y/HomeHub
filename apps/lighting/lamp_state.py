"""What the lamp reports, in the names of the application, and the commands that change it."""

from typing import Any, NamedTuple

from local_home.contracts import Json
from models import Action

WIRE = {
    "main_brightness": ("set_bright", "bright", "main"),
    "main_kelvin": ("set_ct_abx", "ct", "main"),
    "ambient_brightness": ("bg_set_bright", "bg_bright", "ambient"),
    "ambient_kelvin": ("bg_set_ct_abx", "bg_ct", "ambient"),
    "ambient_rgb": ("bg_set_rgb", "bg_rgb", "ambient"),
    "ambient_hue": ("bg_set_hsv", "bg_hue", "ambient"),
}


def normalized(state: Json) -> Json:
    fields = {
        "main_power": state.get("main_power", state.get("power") if "bg_power" not in state else None),
        "ambient_power": state.get("bg_power"),
        "main_night": state.get("active_mode"),
        "ambient_saturation": state.get("bg_sat"),
        **{key: state.get(prop) for key, (_, prop, _) in WIRE.items()},
    }
    result = {key: value == "on" for key, value in fields.items() if key.endswith("power") and value in {"on", "off"}}
    result.update(
        {
            key: int(value)
            for key, value in fields.items()
            if not key.endswith("power") and value is not None and value.isdecimal()
        }
    )
    if "main_night" in result:
        result["main_night"] = result["main_night"] == 1
        if result["main_night"] and state.get("nl_br", "").isdecimal():
            result["main_brightness"] = int(state["nl_br"])
    if state.get("bg_lmode", "").isdecimal():
        result["ambient_mode"] = int(state["bg_lmode"])
    return result


def capture(state: Json) -> Json:
    result = {key: value for key, value in state.items() if key.endswith("_power")}
    if result.get("main_power"):
        result.update({key: state[key] for key in ("main_brightness", "main_night", "main_kelvin") if key in state})
        if result.get("main_night"):
            result.pop("main_kelvin", None)
    if result.get("ambient_power"):
        color = {1: ("ambient_rgb",), 2: ("ambient_kelvin",), 3: ("ambient_hue", "ambient_saturation")}
        result.update(
            {
                key: state[key]
                for key in ("ambient_brightness", *color.get(state.get("ambient_mode", 0), ()))
                if key in state
            }
        )
    return Action(**result).model_dump(exclude_none=True)


def equal(action: Json, state: Json) -> bool:
    for key, mode in (("ambient_rgb", 1), ("ambient_kelvin", 2), ("ambient_hue", 3), ("ambient_saturation", 3)):
        if key in action and state.get("ambient_mode") != mode:
            return False
    return all(key == "transition_ms" or state.get(key) == value for key, value in action.items())


class Command(NamedTuple):
    method: str
    parameters: list[Any]
    # What the lamp reports differently once it carried the command out.
    fields: set[str]


class Refused(Exception):
    """The lamp cannot carry the action out in its present state. `args[0]` is the status to report."""


def commands_for(action: Json, before: Json) -> tuple[list[Command], Json]:
    """The commands that take the lamp from `before` to the action, and what it should report after them."""
    duration = action.get("transition_ms", 0)
    effect = ["smooth", max(30, duration)] if duration else ["sudden", 0]
    commands: list[Command] = []
    expected = action.copy()
    for channel, stem in (("main", ""), ("ambient", "bg_")):
        power = channel + "_power"
        implicit = before.get(power)
        if implicit is None and any(key.startswith(channel + "_") for key in action):
            raise Refused("unsupported")
        target = action.get(power, implicit)
        has_settings = any(key.startswith(channel + "_") and key != power for key in action)
        if has_settings and not target:
            raise Refused("channel_off")
        night = action.get("main_night") if channel == "main" else None
        if channel == "main" and "main_kelvin" in action:
            night = False
            expected["main_night"] = False
        if has_settings:
            # A level or color applies to an active channel. The other
            # channel can follow the lamp's native power linkage.
            expected[power] = target
        switching = target != implicit or (night is not None and night != before.get("main_night"))
        if switching:
            mode = [5 if night else 1] if target and night is not None else []
            fields = {power, "main_night"} if channel == "main" and mode else {power}
            commands.append(Command(stem + "set_power", ["on" if target else "off", *effect, *mode], fields))
        for key, (method, _, owner) in WIRE.items():
            if key not in action or owner != channel:
                continue
            value = {key: action[key]}
            if key == "ambient_hue":
                value["ambient_saturation"] = action["ambient_saturation"]
            if switching or not equal(value, before):
                commands.append(Command(method, [*value.values(), *effect], set(value)))
    return commands, expected
