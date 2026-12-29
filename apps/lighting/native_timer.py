"""The lamp's own turn-off timer, which keeps working without this service."""

from collections.abc import Sequence

from fastapi import HTTPException

import lan
from control import RateLimit
from local_home.command_state import command_outcome
from local_home.contracts import Json
from services import Services


async def native_timer(services: Services, id: str, writer: str | None = None, parameters: Sequence[int] = ()) -> Json:
    device = services.device(id)
    ctl = services.controller
    if "cron_get" not in device["commands"] or (writer and writer not in device["commands"]):
        raise HTTPException(409, "ההתקן אינו מפרסם תמיכה בטיימר כיבוי")
    async with ctl.gate:
        try:
            await ctl.connect()
            ctl.budget(writes=int(bool(writer)), reads=1)
            if writer:
                await ctl.send(writer, [0, *parameters])
            await ctl.rate()
            values = await ctl.transport.command(ctl.bulb, "cron_get", [0])
            if (
                not isinstance(values, list)
                or len(values) > 1
                or any(
                    not isinstance(item, dict)
                    or item.get("type") != 0
                    or type(item.get("delay")) is not int
                    or item["delay"] < 0
                    for item in values
                )
            ):
                raise ValueError("Invalid cron_get reply")
            verified = True
            if writer == "cron_del":
                verified = not values
            elif writer == "cron_add":
                verified = bool(values and max(0, parameters[0] - 1) <= values[0]["delay"] <= parameters[0])
            reply = {"timers": values, "source": "device", "verified": verified}
            if writer:
                reply["outcome"] = command_outcome("verified" if verified else "unverified")
            return reply
        except (RateLimit, *lan.ERRORS) as error:
            raise HTTPException(409, "לא ניתן לאמת את הטיימר מול המנורה") from error
