from control import Profile, Schedule, actions_conflict, is_shutdown, schedule_definition
from local_home.cluster_plan import compile_plan, plan_from_stdin


def _normalize(form, devices):
    if len(devices) != 1:
        raise ValueError("A Lighting schedule has one device")
    return schedule_definition(Schedule(**form), devices[0])


def _profile(value):
    return Profile(**value).action.model_dump(exclude_none=True)


def plan(request):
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
