"""What the routes work with: the lamp's controller and the user's library."""

from fastapi import FastAPI

from control import Controller
from lamp_state import equal
from library import Library
from local_home.command_state import command_outcome
from local_home.contracts import Json, Matches
from local_home.errors import NotFound
from local_home.supervision import service_health
from store import Store


class Services:
    """The controller and the store exist only while the application runs, so each use reads them again."""

    def __init__(self, app: FastAPI) -> None:
        self._state = app.state
        self.library = Library(lambda: self.store, lambda: self.controller, self.device)

    @property
    def controller(self) -> Controller:
        controller: Controller = self._state.controller
        return controller

    @property
    def store(self) -> Store:
        store: Store = self._state.store
        return store

    def health(self) -> Json:
        return service_health(self.store, self._state.workers)

    def device(self, identity: str | None = None) -> Json:
        device = self.controller.device
        if not device or (identity is not None and device["id"] != identity):
            raise NotFound("המנורה טרם זוהתה")
        return device

    def overview(self) -> Json:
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

    async def manual(self, action: Json, identity: str | None = None) -> Json:
        device = self.device(identity)
        ctl = self.controller
        identity = device["id"]
        generation = ctl.override(identity)
        fields = {key: value for key, value in action.items() if key != "transition_ms"}
        verified: list[str] = []

        def report(matches: Matches) -> None:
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
