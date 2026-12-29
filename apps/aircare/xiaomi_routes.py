import re

from fastapi import FastAPI
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, SecretStr, StrictInt, field_validator

from local_home.contracts import Json
from xiaomi_cloud import REGIONS, CloudError
from xiaomi_import import Flow


class XiaomiRegion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    region: str = Field(min_length=2, max_length=2)

    @field_validator("region")
    @classmethod
    def valid_region(cls, value: str) -> str:
        if value not in REGIONS:
            raise ValueError("Invalid Xiaomi region")
        return value


class XiaomiPassword(XiaomiRegion):
    username: SecretStr
    password: SecretStr

    @field_validator("username")
    @classmethod
    def valid_username(cls, value: SecretStr) -> SecretStr:
        if not re.fullmatch(r"[A-Za-z0-9@.+_\-]{1,256}", value.get_secret_value()):
            raise ValueError("Invalid username")
        return value

    @field_validator("username", "password")
    @classmethod
    def valid_secret(cls, value: SecretStr) -> SecretStr:
        text = value.get_secret_value()
        if not 1 <= len(text) <= 256 or any(
            ord(char) < 32 or ord(char) == 127 or 0xD800 <= ord(char) <= 0xDFFF for char in text
        ):
            raise ValueError("Invalid credential")
        return value


class XiaomiCaptcha(BaseModel):
    model_config = ConfigDict(extra="forbid")
    challenge: StrictInt = Field(ge=1, le=4)
    code: SecretStr

    @field_validator("code")
    @classmethod
    def valid_code(cls, value: SecretStr) -> SecretStr:
        if not re.fullmatch(r"[A-Za-z0-9]{1,32}", value.get_secret_value()):
            raise ValueError("Invalid CAPTCHA")
        return value


class XiaomiEmailCode(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: SecretStr

    @field_validator("code")
    @classmethod
    def valid_code(cls, value: SecretStr) -> SecretStr:
        if not re.fullmatch(r"[0-9]{6}", value.get_secret_value()):
            raise ValueError("Invalid email verification code")
        return value


class XiaomiSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    keys: list[str] = Field(min_length=1, max_length=16)

    @field_validator("keys")
    @classmethod
    def valid_keys(cls, values: list[str]) -> list[str]:
        if len(values) != len(set(values)) or any(not re.fullmatch(r"[a-f0-9]{24}", key) for key in values):
            raise ValueError("Invalid device selection")
        return values


def register_xiaomi_routes(app: FastAPI) -> None:
    def xiaomi_view(flow: Flow | None) -> Json | None:
        return flow.public(app.state.ctl.registry) if flow is not None else None

    @app.get("/api/xiaomi")
    async def xiaomi_current():
        return {"attempt": xiaomi_view(app.state.xiaomi.flow)}

    @app.post("/api/xiaomi", status_code=202)
    async def xiaomi_start(body: XiaomiRegion):
        return xiaomi_view(app.state.xiaomi.start(body.region))

    @app.post("/api/xiaomi/password", status_code=202)
    async def xiaomi_password(body: XiaomiPassword):
        return xiaomi_view(
            app.state.xiaomi.start(
                body.region, username=body.username.get_secret_value(), password=body.password.get_secret_value()
            )
        )

    @app.get("/api/xiaomi/{flow_id}/captcha/{challenge}")
    async def xiaomi_captcha_image(flow_id: str, challenge: int):
        flow = app.state.xiaomi.get(flow_id)
        login = flow.password_login
        if flow.phase != "captcha" or login is None or login.challenge != challenge or login.captcha is None:
            raise CloudError("xiaomiNoAttempt")
        return Response(login.captcha, media_type=login.captcha_type)

    @app.post("/api/xiaomi/{flow_id}/captcha", status_code=202)
    async def xiaomi_captcha_answer(flow_id: str, body: XiaomiCaptcha):
        return xiaomi_view(app.state.xiaomi.answer_captcha(flow_id, body.challenge, body.code.get_secret_value()))

    @app.post("/api/xiaomi/{flow_id}/email/send", status_code=202)
    async def xiaomi_email_send(flow_id: str):
        return xiaomi_view(app.state.xiaomi.send_email(flow_id))

    @app.post("/api/xiaomi/{flow_id}/email/verify", status_code=202)
    async def xiaomi_email_verify(flow_id: str, body: XiaomiEmailCode):
        return xiaomi_view(app.state.xiaomi.answer_email(flow_id, body.code.get_secret_value()))

    @app.get("/api/xiaomi/{flow_id}/qr")
    async def xiaomi_qr(flow_id: str):
        flow = app.state.xiaomi.get(flow_id)
        if flow.phase != "qr" or flow.login is None:
            raise CloudError("xiaomiNoAttempt")
        return Response(flow.login.qr, media_type="image/png")

    @app.delete("/api/xiaomi/{flow_id}", status_code=204, response_class=Response)
    async def xiaomi_disconnect(flow_id: str):
        await app.state.xiaomi.stop(flow_id)
        return Response(status_code=204)

    @app.post("/api/xiaomi/{flow_id}/refresh", status_code=202)
    async def xiaomi_refresh(flow_id: str):
        return xiaomi_view(app.state.xiaomi.refresh(flow_id))

    @app.post("/api/xiaomi/{flow_id}/import", status_code=202)
    async def xiaomi_enroll(flow_id: str, body: XiaomiSelection):
        return xiaomi_view(app.state.xiaomi.import_selected(flow_id, body.keys))
