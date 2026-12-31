"""The routes of the purifiers and of their schedules."""

import re
from typing import Literal

import pywintypes
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, SecretStr, StrictBool, StrictInt, field_validator

from devices import Devices
from local_home.contracts import Json
from local_home.refusals import NOT_DISPATCHED
from miot import ConnectionFailure, IdentityMismatch, UnsupportedModel, local_address
from schedules import ScheduleEdit, ScheduleSettings


class Enrollment(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    ip: str = Field(max_length=15)
    token: SecretStr
    name: str = Field(min_length=1, max_length=64)
    room: str = Field(default="", max_length=64)

    @field_validator("ip")
    @classmethod
    def valid_ip(cls, value: str) -> str:
        return local_address(value)

    @field_validator("token")
    @classmethod
    def valid_token(cls, value: SecretStr) -> SecretStr:
        if not re.fullmatch(r"[a-fA-F0-9]{32}", value.get_secret_value()):
            raise ValueError("Invalid token")
        return value


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid")
    field: str = Field(max_length=24, pattern=r"^[a-zA-Z][a-zA-Z0-9]*$")
    value: StrictBool | StrictInt
    scheduleBudgetMs: StrictInt | None = Field(default=None, ge=1, le=12000)


class ScheduledCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")
    power: StrictBool
    settings: ScheduleSettings
    budgetMs: StrictInt = Field(ge=1, le=12000)


def register_overview_routes(app: FastAPI) -> None:
    @app.get("/api/devices")
    async def overview(viewing: str | None = None):
        return {"devices": app.state.ctl.overview(viewing), "scheduleProtocol": 2, "dated": True}

    @app.get("/api/schedules")
    async def schedules():
        return app.state.schedules.overview()

    @app.post("/api/schedules")
    async def change_schedule(body: ScheduleEdit):
        return app.state.schedules.change(body)


def register_device_routes(app: FastAPI) -> None:
    async def enroll(body: Enrollment, expected: str | None = None) -> Json:
        try:
            ctl: Devices = app.state.ctl
            return await ctl.add(body.ip, bytes.fromhex(body.token.get_secret_value()), body.name, body.room, expected)
        except UnsupportedModel:
            raise HTTPException(422, "unsupportedModel") from None
        except IdentityMismatch:
            raise HTTPException(409, "identityMismatch") from None
        except ConnectionFailure:
            raise HTTPException(502, "authorizationUnverified") from None
        except (OSError, pywintypes.error):
            raise HTTPException(503, "vaultUnavailable") from None

    @app.post("/api/devices", status_code=201)
    async def add(body: Enrollment):
        return await enroll(body)

    @app.patch("/api/devices/{identity}")
    async def reconnect(identity: str, body: Enrollment):
        return await enroll(body, identity)

    @app.post("/api/devices/{identity}/refresh")
    async def refresh(identity):
        return await app.state.ctl.refresh(identity)

    @app.post("/api/devices/{identity}/command")
    async def command(identity: str, body: Command):
        if body.scheduleBudgetMs is not None:
            if body.field != "power":
                raise HTTPException(422, "invalidInput", NOT_DISPATCHED)
            return {
                "outcome": await app.state.ctl.command(
                    identity, body.field, body.value, budget_ms=body.scheduleBudgetMs
                )
            }
        return {"outcome": await app.state.ctl.command(identity, body.field, body.value)}

    @app.post("/api/devices/{identity}/scheduled-command")
    async def scheduled_command(identity: str, body: ScheduledCommand):
        if not body.power:
            raise HTTPException(422, "invalidInput", NOT_DISPATCHED)
        actions: list[tuple[str, object]] = [("power", True), ("mode", body.settings.mode)]
        if body.settings.field is not None:
            actions.append((body.settings.field, body.settings.value))
        return {"outcome": await app.state.ctl.execute_commands(identity, actions, budget_ms=body.budgetMs)}

    @app.get("/api/devices/{identity}/history")
    async def history(identity: str, period: Literal["day", "week"] = "day"):
        return {"samples": app.state.ctl.history(identity, days=7 if period == "week" else 1)}

    @app.delete("/api/devices/{identity}", status_code=204, response_class=Response)
    async def forget(identity):
        await app.state.ctl.remove(identity)
        return Response(status_code=204)
