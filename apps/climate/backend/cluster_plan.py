from local_home.cluster_plan import compile_plan, plan_from_stdin

from .models import Schedule
from .scheduler import actions_conflict, is_shutdown, normalize


def _normalize(form, devices):
    return normalize(Schedule(**form, devices=devices))


def plan(request):
    return compile_plan(
        request, "climate", normalize=_normalize, actions_conflict=actions_conflict, is_shutdown=is_shutdown
    )


if __name__ == "__main__":
    raise SystemExit(plan_from_stdin(plan))
