"""What the routes work with: the lamp's controller and the user's library."""

from control import equal
from library import Library
from local_home.command_state import command_outcome
from local_home.errors import NotFound
from local_home.supervision import service_health


class Services:
    """The controller and the store exist only while the application runs, so each use reads them again."""

    def __init__(self, app):
        self._state = app.state
        self.library = Library(lambda: self.store, lambda: self.controller, self.device)

    @property
    def controller(self):
        return self._state.controller

    @property
    def store(self):
        return self._state.store

    def health(self):
        return service_health(self.store, self._state.workers)

    def device(self, identity=None):
        device = self.controller.device
        if not device or (identity is not None and device["id"] != identity):
            raise NotFound("המנורה טרם זוהתה")
        return device

    def overview(self):
        ctl = self.controller
        profiles = self.library.profiles()
        active = next((p["id"] for p in profiles if equal(p["action"], ctl.state)), None) if ctl.online else None
        return {
            "device": ctl.device,
            "name": self.library.name(),
            "state": ctl.state,
            "online": ctl.online,
            "seen": ctl.seen,
            "pending": ctl.pending,
            "active_profile": active,
            "profiles": profiles,
            "schedules": self.library.schedules(),
            "health": self.health(),
            "history": sorted(self.store.all("history").values(), key=lambda item: item["time"], reverse=True)[:35],
        }

    async def manual(self, action, identity=None):
        device = self.device(identity)
        ctl = self.controller
        identity = device["id"]
        generation = ctl.override(identity)
        fields = {key: value for key, value in action.items() if key != "transition_ms"}
        verified: list[str] = []

        def report(matches):
            verified[:] = [key for key, value in fields.items() if matches({key: value})]

        result = await ctl.command(
            identity, action, guard=lambda: ctl.generations[identity] == generation, report=report, external=False
        )
        return {
            "status": result,
            "outcome": command_outcome(result),
            "state": ctl.state,
            "verified_fields": verified,
            "unverified_fields": [key for key in fields if key not in verified],
        }
