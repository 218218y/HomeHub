"""Ephemeral Xiaomi account access and explicit local device enrollment."""

import asyncio
import logging
import re
import sqlite3
from dataclasses import dataclass, field
from secrets import token_hex
from time import monotonic

import pywintypes

from devices import DeviceError
from miot import MODELS, ConnectionFailure, IdentityMismatch, local_address, probe_identity
from xiaomi_cloud import Account, CloudError, Login, PasswordLogin, XiaomiCloud, numeric

LOG = logging.getLogger("uvicorn.error")


@dataclass
class Candidate:
    identity: str
    model: str
    name: str
    room: str
    shared: bool
    ip: str | None
    token: bytes | None = field(repr=False)
    key: str = field(default_factory=lambda: token_hex(12))
    availability: str = "noAddress"

    def public(self, devices):
        return {
            "key": self.key,
            "model": self.model,
            "name": self.name,
            "room": self.room,
            "shared": self.shared,
            "availability": self.availability,
            "registered": bool(devices.active(self.identity)),
            "selectable": self.ip is not None and self.token is not None and self.availability != "addressConflict",
        }


@dataclass
class Flow:
    region: str
    id: str = field(default_factory=lambda: token_hex(16))
    phase: str = "starting"
    method: str = "qr"
    password_login: PasswordLogin | None = field(default=None, repr=False)
    email_retry_at: float = 0
    email_error: str | None = None
    error: str | None = None
    error_stage: str | None = None
    error_status: int | None = None
    error_target: str | None = None
    error_response_type: str | None = None
    error_via_netfree: bool = False
    error_at: str | None = None
    expires: float | None = None
    account: Account | None = field(default=None, repr=False)
    login: Login | None = field(default=None, repr=False)
    catalog: dict = field(default_factory=dict, repr=False)
    restricted: bool = False
    results: list = field(default_factory=list)
    job: asyncio.Task | None = field(default=None, repr=False)
    expiry: asyncio.Task | None = field(default=None, repr=False)

    def public(self, devices):
        return {
            "id": self.id,
            "phase": self.phase,
            "error": self.error,
            "errorStage": self.error_stage,
            "method": self.method,
            "challenge": self.password_login.challenge if self.phase == "captcha" and self.password_login else None,
            "emailSent": bool(self.password_login and self.password_login.email_sends),
            "emailRetrySeconds": max(0, int(self.email_retry_at - monotonic() + 0.999)) if self.phase == "email" else 0,
            "emailCanSend": bool(self.phase == "email" and self.password_login and self.password_login.email_sends < 3),
            "emailError": self.email_error if self.phase == "email" else None,
            "errorStatus": self.error_status,
            "errorTarget": self.error_target,
            "errorResponseType": self.error_response_type,
            "errorViaNetFree": self.error_via_netfree,
            "errorAt": self.error_at,
            "restricted": self.restricted,
            "seconds": max(0, int(self.expires - monotonic())) if self.phase == "qr" and self.expires else None,
            "devices": [entry.public(devices) for entry in self.catalog.values()]
            if self.phase in {"ready", "importing", "done"}
            else [],
            "results": self.results.copy(),
        }


def label(value):
    return re.sub(r"[\x00-\x1f\x7f]", "", value).strip()[:64] if isinstance(value, str) else ""


def candidate(row, room, shared):
    model = row.get("model")
    identity = numeric(row.get("did"), 0xFFFFFFFE)
    if not isinstance(model, str) or model not in MODELS or identity is None:
        return None
    try:
        address = row.get("localip")
        ip = local_address(address) if isinstance(address, str) and len(address) <= 15 else None
    except ValueError:
        ip = None
    token = row.get("token")
    secret = bytes.fromhex(token) if isinstance(token, str) and re.fullmatch(r"[a-fA-F0-9]{32}", token) else None
    if secret == bytes(16) or secret == b"\xff" * 16:
        secret = None
    return Candidate(
        f"{identity:08x}",
        model,
        label(row.get("name")) or "Xiaomi Smart Air Purifier 4",
        label(room) or label(row.get("room_name")),
        shared,
        ip,
        secret,
    )


class XiaomiImport:
    def __init__(self, devices, *, cloud=None, probe=probe_identity, poll_delay=0.8, cooldown=3, lifetime=900):
        self.devices = devices
        self.cloud = cloud or XiaomiCloud()
        self.probe = probe
        self.poll_delay, self.cooldown, self.lifetime = poll_delay, cooldown, lifetime
        self.flow: Flow | None = None
        self.next_start = 0.0

    def get(self, flow_id):
        if self.flow is None or self.flow.id != flow_id:
            raise CloudError("xiaomiNoAttempt")
        return self.flow

    def start(self, region, *, username=None, password=None):
        if self.flow is not None or monotonic() < self.next_start:
            raise CloudError("xiaomiBusy")
        self.next_start = monotonic() + self.cooldown
        flow = self.flow = Flow(region)
        if username is not None and password is not None:
            flow.method = "password"
            flow.password_login = self.cloud.password_session(username, password)
            flow.job = asyncio.create_task(self.password_sign_in(flow))
        else:
            flow.job = asyncio.create_task(self.sign_in(flow))
        flow.expiry = asyncio.create_task(self.expire(flow))
        return flow

    async def expire(self, flow: Flow):
        await asyncio.sleep(self.lifetime)
        if self.flow is flow:
            self.fail(flow, "xiaomiSessionExpired")
            if flow.job is not None:
                flow.job.cancel()

    @staticmethod
    def fail(flow, code, stage=None):
        flow.phase, flow.error = "failed", code
        flow.error_stage = stage
        flow.error_status, flow.error_target = None, None
        flow.error_response_type, flow.error_via_netfree, flow.error_at = None, False, None
        flow.login, flow.account, flow.password_login = None, None, None
        flow.catalog.clear()

    def cloud_failure(self, flow, error, stage):
        stage = error.stage or stage
        if error.code == "xiaomiRateLimit":
            self.next_start = max(self.next_start, monotonic() + 60)
        LOG.warning(
            "AirCare Xiaomi connection stage=%s reason=%s status=%s endpoint=%s response=%s netfree_tls=%s at=%s",
            stage,
            error.code,
            error.status or "none",
            error.target or "none",
            error.response_type or "none",
            error.via_netfree,
            error.occurred_at or "none",
        )
        self.fail(flow, error.code, stage)
        flow.error_status, flow.error_target = error.status, error.target
        flow.error_response_type, flow.error_via_netfree, flow.error_at = (
            error.response_type,
            error.via_netfree,
            error.occurred_at,
        )

    async def stop(self, flow_id=None):
        flow = self.flow if flow_id is None else self.get(flow_id)
        if flow is None:
            return
        self.flow = None
        tasks = [task for task in (flow.job, flow.expiry) if task is not None]
        for task in tasks:
            task.cancel()
        self.fail(flow, "xiaomiCancelled")
        await asyncio.gather(*tasks, return_exceptions=True)

    def answer_captcha(self, flow_id, challenge, code):
        flow = self.get(flow_id)
        if flow.phase != "captcha" or flow.password_login is None or flow.password_login.challenge != challenge:
            raise CloudError("xiaomiBusy")
        flow.phase = "starting"
        flow.job = asyncio.create_task(self.password_sign_in(flow, code))
        return flow

    async def password_sign_in(self, flow, captcha=None):
        try:
            login = flow.password_login
            flow.account = (
                await self.cloud.begin_password(login)
                if captcha is None
                else await self.cloud.submit_password(login, captcha)
            )
            if flow.account is None:
                if login.email_context:
                    flow.phase = "email"
                elif login.captcha is not None:
                    flow.phase = "captcha"
                else:
                    raise CloudError("xiaomiProtocol", stage="password")
                return
            flow.password_login = None
            login = None
            await self.load(flow)
        except CloudError as error:
            self.cloud_failure(flow, error, "password")

    def send_email(self, flow_id):
        flow = self.get(flow_id)
        login = flow.password_login
        if flow.phase != "email" or login is None or monotonic() < flow.email_retry_at:
            raise CloudError("xiaomiBusy")
        if login.email_sends >= 3:
            raise CloudError("xiaomiEmailLimit")
        flow.phase, flow.email_error = "emailSending", None
        flow.job = asyncio.create_task(self.email_action(flow))
        return flow

    def answer_email(self, flow_id, code):
        flow = self.get(flow_id)
        login = flow.password_login
        if flow.phase != "email" or login is None or not login.email_sends:
            raise CloudError("xiaomiBusy")
        flow.phase, flow.email_error = "emailVerifying", None
        flow.job = asyncio.create_task(self.email_action(flow, code))
        return flow

    async def email_action(self, flow, code=None):
        try:
            login = flow.password_login
            if code is None:
                await self.cloud.send_email(login)
                flow.email_retry_at = monotonic() + 60
                flow.phase = "email"
                return
            flow.account = await self.cloud.verify_email(login, code)
            flow.password_login = None
            login = None
            await self.load(flow)
        except CloudError as error:
            if error.code == "xiaomiEmailInvalid":
                flow.email_error = error.code
                flow.phase = "email"
            else:
                self.cloud_failure(flow, error, "email")

    async def sign_in(self, flow):
        try:
            flow.login = await self.cloud.begin()
            flow.expires = monotonic() + flow.login.seconds
            flow.phase = "qr"
            failures = 0
            try:
                async with asyncio.timeout_at(asyncio.get_running_loop().time() + flow.login.seconds):
                    for _ in range(80):
                        try:
                            flow.account = await self.cloud.confirm(flow.login)
                        except CloudError as error:
                            if error.stage != "approval" or error.code != "xiaomiTransport" or failures >= 2:
                                raise
                            failures += 1
                            await asyncio.sleep(self.poll_delay * (2**failures))
                            continue
                        failures = 0
                        if flow.account is not None:
                            break
                        await asyncio.sleep(self.poll_delay)
            except TimeoutError:
                raise CloudError("xiaomiQrExpired") from None
            if flow.account is None:
                raise CloudError("xiaomiQrExpired")
            flow.login = None
            await self.load(flow)
        except CloudError as error:
            self.cloud_failure(flow, error, "qr" if flow.phase == "starting" else "approval")

    async def load(self, flow):
        flow.phase = "loading"
        flow.results.clear()
        try:
            async with asyncio.timeout(40):
                rows, flow.restricted = await self.cloud.inventory(flow.account, flow.region)
                unique: dict = {}
                for row, room, shared in rows:
                    item = candidate(row, room, shared)
                    if item is None:
                        continue
                    prior = unique.get(item.identity)
                    if prior is None or (not item.shared, bool(item.ip and item.token)) > (
                        not prior.shared,
                        bool(prior.ip and prior.token),
                    ):
                        unique[item.identity] = item
                if len(unique) > 64:
                    raise CloudError("xiaomiInventory")
                limiter = asyncio.Semaphore(6)

                async def check(item):
                    if item.ip is None:
                        return
                    async with limiter:
                        found = await asyncio.to_thread(self.probe, item.ip)
                    item.availability = (
                        "offline" if found is None else "reachable" if found == item.identity else "addressConflict"
                    )

                await asyncio.gather(*(check(item) for item in unique.values()))
                flow.catalog = {
                    item.key: item
                    for item in sorted(unique.values(), key=lambda item: (item.name.casefold(), item.identity))
                }
                flow.phase = "ready"
        except TimeoutError:
            self.fail(flow, "xiaomiTimeout", "inventory")
        except CloudError as error:
            self.cloud_failure(flow, error, "inventory")

    def refresh(self, flow_id):
        flow = self.get(flow_id)
        if flow.phase not in {"ready", "done"}:
            raise CloudError("xiaomiBusy")
        flow.phase = "loading"
        flow.job = asyncio.create_task(self.load(flow))
        return flow

    def import_selected(self, flow_id, keys):
        flow = self.get(flow_id)
        if flow.phase not in {"ready", "done"}:
            raise CloudError("xiaomiBusy")
        selected = [flow.catalog.get(key) for key in keys]
        if any(item is None or not item.public(self.devices)["selectable"] for item in selected):
            raise CloudError("xiaomiBadSelection")
        flow.phase = "importing"
        flow.results.clear()
        flow.job = asyncio.create_task(self.enroll(flow, selected))
        return flow

    async def enroll(self, flow, selected):
        for item in selected:
            try:
                code = await self.enroll_one(item)
            except DeviceError as error:
                code = error.code
            except (OSError, pywintypes.error, sqlite3.Error):
                code = "vaultUnavailable"
            flow.results.append(
                {
                    "key": item.key,
                    "name": item.name,
                    "code": code,
                    "id": item.identity if code in {"verified", "pending", "retained"} else None,
                }
            )
        flow.phase = "done"

    async def enroll_one(self, item):
        try:
            await self.devices.add(item.ip, item.token, item.name, item.room, item.identity, cloud_model=item.model)
        except IdentityMismatch:
            return "identityMismatch"
        except ConnectionFailure:
            found = await asyncio.to_thread(self.probe, item.ip)
            if found is None:
                return await self.devices.queue_import(item)
            return "authorizationUnverified" if found == item.identity else "identityMismatch"
        return "verified"
