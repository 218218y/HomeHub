"""One live preview at a time: the lamp shows the edited look, and returns to what it was."""

import asyncio
from uuid import uuid4

from fastapi import HTTPException

import lan
from control import RateLimit
from lamp_state import capture
from local_home.contracts import Json, Matches
from models import Action
from services import Services


class Preview:
    def __init__(self, services: Services) -> None:
        self._services = services
        self._active: Json | None = None
        self._expiry: asyncio.Task[None] | None = None

    async def start(self, action: Action) -> Json:
        device = self._services.device()
        ctl = self._services.controller
        async with ctl.gate:
            if self._active:
                raise HTTPException(409, "תצוגה חיה אחרת עדיין פעילה")
            try:
                original = await ctl.refresh()
                before = capture(original)
            except (RateLimit, *lan.ERRORS) as error:
                raise HTTPException(409, "לא ניתן לאמת את המצב לפני התצוגה החיה") from error
            identity = device["id"]
            generation = ctl.override(identity)
            after: Json | None = None

            def report(_matches: Matches) -> None:
                nonlocal after
                after = ctl.state.copy()

            fields = action.model_dump(exclude_none=True)
            result = await ctl.apply(fields, lambda: ctl.generations.get(identity, 0) == generation, report=report)
            if after is None or ctl.generations.get(identity, 0) != generation:
                return {"status": result}

            # Mode changes can also alter the lamp's reported level or color.
            expected_changes = set(fields)
            if "main_kelvin" in fields:
                expected_changes.add("main_night")
            if {"ambient_rgb", "ambient_kelvin", "ambient_hue"} & fields.keys():
                expected_changes.update(
                    ("ambient_mode", "ambient_rgb", "ambient_kelvin", "ambient_hue", "ambient_saturation")
                )
            edited = {key for key in original.keys() | after.keys() if original.get(key) != after.get(key)}
            for channel in ("main", "ambient"):
                power = channel + "_power"
                if power in fields and power in edited:
                    expected_changes.update(key for key in edited if key.startswith(channel + "_"))
            if "main_night" in expected_changes and "main_night" in edited:
                expected_changes.add("main_brightness")
            if edited - expected_changes:
                return {"status": "superseded"}
            token = str(uuid4())
            self._active = {
                "token": token,
                "before": before,
                "after": after,
                "device": identity,
                "generation": generation,
            }
            self._expiry = asyncio.create_task(self._expire(token))
            return {"status": result, "token": token}

    async def end(self, token: str) -> Json:
        ctl = self._services.controller
        async with ctl.gate:
            if not self._active or self._active["token"] != token:
                return {"status": "canceled"}
            saved, self._active = self._active, None
            if self._expiry and self._expiry is not asyncio.current_task():
                self._expiry.cancel()
            self._expiry = None
            try:
                current = await ctl.refresh()

                def unchanged() -> bool:
                    return ctl.generations.get(saved["device"], 0) == saved["generation"]

                if current != saved["after"] or not unchanged():
                    return {"status": "superseded"}
                ctl.override(saved["device"])
                generation = ctl.generations[saved["device"]]
                return {
                    "status": await ctl.apply(
                        saved["before"],
                        lambda: ctl.generations.get(saved["device"], 0) == generation and ctl.state == current,
                    )
                }
            except (RateLimit, *lan.ERRORS):
                return {"status": "unverified"}

    async def _expire(self, token: str) -> None:
        await asyncio.sleep(60)
        await self.end(token)

    async def restore(self) -> None:
        if self._active:
            await self.end(self._active["token"])
