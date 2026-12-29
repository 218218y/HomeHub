from local_home.cluster_plan import compile_plan, plan_from_stdin
from local_home.contracts import Json
from models import Profile, Schedule, actions_conflict, is_shutdown, schedule_definition


def _normalize(form: Json, devices: list[str]) -> Json:
    if len(devices) != 1:
        raise ValueError("A Lighting schedule has one device")
    return schedule_definition(Schedule(**form), devices[0])


def _profile(value: Json) -> Json:
    return Profile(**value).action.model_dump(exclude_none=True)


def plan(request: Json) -> Json:
    return compile_plan(
        request,
        "lighting",
        normalize=_normalize,
        actions_conflict=actions_conflict,
        is_shutdown=is_shutdown,
        parse_profile=_profile,
    )


if __name__ == "__main__":
    raise SystemExit(plan_from_stdin(plan))
