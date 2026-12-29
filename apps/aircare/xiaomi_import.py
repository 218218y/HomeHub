"""Ephemeral Xiaomi account access and explicit local device enrollment."""

import asyncio
import logging
import re
import sqlite3
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from secrets import token_hex
from time import monotonic

import pywintypes

from devices import Devices
from local_home.contracts import Json
from miot import MODELS, ConnectionFailure, IdentityMismatch, local_address, probe_identity
from registry import DeviceError, Purifier, Registry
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

    def public(self, registry: Registry) -> Json:
        return {
            "key": self.key,
            "model": self.model,
            "name": self.name,
            "room": self.room,
            "shared": self.shared,
            "availability": self.availability,
            "registered": registry.active(self.identity) is not None,
            "selectable": self.purifier() is not None,
        }

    def purifier(self) -> Purifier | None:
        """What can be connected here, or None when the account does not say how, or another device answers there."""
        if self.ip is None or self.token is None or self.availability == "addressConflict":
            return None
        return Purifier(self.identity, self.model, self.ip, self.name, self.room, self.token)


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
    catalog: dict[str, Candidate] = field(default_factory=dict, repr=False)
    restricted: bool = False
    results: list[Json] = field(default_factory=list)
    job: asyncio.Task[None] | None = field(default=None, repr=False)
    expiry: asyncio.Task[None] | None = field(default=None, repr=False)

    def public(self, registry: Registry) -> Json:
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
            "devices": [entry.public(registry) for entry in self.catalog.values()]
            if self.phase in {"ready", "importing", "done"}
            else [],
            "results": self.results.copy(),
        }


def label(value: object) -> str:
    return re.sub(r"[\x00-\x1f\x7f]", "", value).strip()[:64] if isinstance(value, str) else ""


def candidate(row: Json, room: object, shared: bool) -> Candidate | None:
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
    def __init__(
        self,
        devices: Devices,
        *,
        cloud: XiaomiCloud | None = None,
        probe: Callable[[str], str | None] = probe_identity,
        poll_delay: float = 0.8,
        cooldown: float = 3,
        lifetime: float = 900,
    ) -> None:
        self.devices = devices
        self.cloud = cloud or XiaomiCloud()
        self.probe = probe
        self.poll_delay, self.cooldown, self.lifetime = poll_delay, cooldown, lifetime
        self.flow: Flow | None = None
        self.next_start = 0.0

    def get(self, flow_id: str) -> Flow:
        if self.flow is None or self.flow.id != flow_id:
            raise CloudError("xiaomiNoAttempt")
        return self.flow

    def start(self, region: str, *, username: str | None = None, password: str | None = None) -> Flow:
        if self.flow is not None or monotonic() < self.next_start:
            raise CloudError("xiaomiBusy")
        self.next_start = monotonic() + self.cooldown
        flow = self.flow = Flow(region)
        if username is not None and password is not None:
            flow.method = "password"
            login = flow.password_login = self.cloud.password_session(username, password)
            flow.job = asyncio.create_task(self.password_sign_in(flow, login))
        else:
            flow.job = asyncio.create_task(self.sign_in(flow))
        flow.expiry = asyncio.create_task(self.expire(flow))
        return flow

    async def expire(self, flow: Flow) -> None:
        await asyncio.sleep(self.lifetime)
        if self.flow is flow:
            self.fail(flow, "xiaomiSessionExpired")
            if flow.job is not None:
                flow.job.cancel()

    @staticmethod
    def fail(flow: Flow, code: str, stage: str | None = None) -> None:
        flow.phase, flow.error = "failed", code
        flow.error_stage = stage
        flow.error_status, flow.error_target = None, None
        flow.error_response_type, flow.error_via_netfree, flow.error_at = None, False, None
        flow.login, flow.account, flow.password_login = None, None, None
        flow.catalog.clear()

    def cloud_failure(self, flow: Flow, error: CloudError, stage: str) -> None:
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

    async def stop(self, flow_id: str | None = None) -> None:
        flow = self.flow if flow_id is None else self.get(flow_id)
        if flow is None:
            return
        self.flow = None
        tasks = [task for task in (flow.job, flow.expiry) if task is not None]
        for task in tasks:
            task.cancel()
        self.fail(flow, "xiaomiCancelled")
        await asyncio.gather(*tasks, return_exceptions=True)

    def answer_captcha(self, flow_id: str, challenge: int, code: str) -> Flow:
        flow = self.get(flow_id)
        login = flow.password_login
        if flow.phase != "captcha" or login is None or login.challenge != challenge:
            raise CloudError("xiaomiBusy")
        flow.phase = "starting"
        flow.job = asyncio.create_task(self.password_sign_in(flow, login, code))
        return flow

    async def password_sign_in(self, flow: Flow, login: PasswordLogin, captcha: str | None = None) -> None:
        try:
            account = flow.account = (
                await self.cloud.begin_password(login)
                if captcha is None
                else await self.cloud.submit_password(login, captcha)
            )
            if account is None:
                if login.email_context:
                    flow.phase = "email"
                elif login.captcha is not None:
                    flow.phase = "captcha"
                else:
                    raise CloudError("xiaomiProtocol", stage="password")
                return
            # The secrets of the sign-in are not kept longer than the sign-in itself.
            flow.password_login = None
            del login
            await self.load(flow, account)
        except CloudError as error:
            self.cloud_failure(flow, error, "password")

    def send_email(self, flow_id: str) -> Flow:
        flow = self.get(flow_id)
        login = flow.password_login
        if flow.phase != "email" or login is None or monotonic() < flow.email_retry_at:
            raise CloudError("xiaomiBusy")
        if login.email_sends >= 3:
            raise CloudError("xiaomiEmailLimit")
        flow.phase, flow.email_error = "emailSending", None
        flow.job = asyncio.create_task(self.email_action(flow, login))
        return flow

    def answer_email(self, flow_id: str, code: str) -> Flow:
        flow = self.get(flow_id)
        login = flow.password_login
        if flow.phase != "email" or login is None or not login.email_sends:
            raise CloudError("xiaomiBusy")
        flow.phase, flow.email_error = "emailVerifying", None
        flow.job = asyncio.create_task(self.email_action(flow, login, code))
        return flow

    async def email_action(self, flow: Flow, login: PasswordLogin, code: str | None = None) -> None:
        try:
            if code is None:
                await self.cloud.send_email(login)
                flow.email_retry_at = monotonic() + 60
                flow.phase = "email"
                return
            account = flow.account = await self.cloud.verify_email(login, code)
            flow.password_login = None
            del login
            await self.load(flow, account)
        except CloudError as error:
            if error.code == "xiaomiEmailInvalid":
                flow.email_error = error.code
                flow.phase = "email"
            else:
                self.cloud_failure(flow, error, "email")

    async def sign_in(self, flow: Flow) -> None:
        try:
            login = flow.login = await self.cloud.begin()
            flow.expires = monotonic() + login.seconds
            account = None
            flow.phase = "qr"
            failures = 0
            try:
                async with asyncio.timeout_at(asyncio.get_running_loop().time() + login.seconds):
                    for _ in range(80):
                        try:
                            account = flow.account = await self.cloud.confirm(login)
                        except CloudError as error:
                            if error.stage != "approval" or error.code != "xiaomiTransport" or failures >= 2:
                                raise
                            failures += 1
                            await asyncio.sleep(self.poll_delay * (2**failures))
                            continue
                        failures = 0
                        if account is not None:
                            break
                        await asyncio.sleep(self.poll_delay)
            except TimeoutError:
                raise CloudError("xiaomiQrExpired") from None
            if account is None:
                raise CloudError("xiaomiQrExpired")
            flow.login = None
            del login
            await self.load(flow, account)
        except CloudError as error:
            self.cloud_failure(flow, error, "qr" if flow.phase == "starting" else "approval")

    async def load(self, flow: Flow, account: Account) -> None:
        flow.phase = "loading"
        flow.results.clear()
        try:
            async with asyncio.timeout(40):
                rows, flow.restricted = await self.cloud.inventory(account, flow.region)
                unique: dict[str, Candidate] = {}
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

                async def check(item: Candidate) -> None:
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

    def refresh(self, flow_id: str) -> Flow:
        flow = self.get(flow_id)
        if flow.phase not in {"ready", "done"} or flow.account is None:
            raise CloudError("xiaomiBusy")
        flow.phase = "loading"
        flow.job = asyncio.create_task(self.load(flow, flow.account))
        return flow

    def import_selected(self, flow_id: str, keys: Sequence[str]) -> Flow:
        flow = self.get(flow_id)
        if flow.phase not in {"ready", "done"}:
            raise CloudError("xiaomiBusy")
        selected: dict[str, Purifier] = {}
        for key in keys:
            chosen = flow.catalog.get(key)
            purifier = chosen.purifier() if chosen else None
            if purifier is None:
                raise CloudError("xiaomiBadSelection")
            selected[key] = purifier
        flow.phase = "importing"
        flow.results.clear()
        flow.job = asyncio.create_task(self.enroll(flow, selected))
        return flow

    async def enroll(self, flow: Flow, selected: Mapping[str, Purifier]) -> None:
        for key, purifier in selected.items():
            try:
                code = await self.enroll_one(purifier)
            except DeviceError as error:
                code = error.code
            except (OSError, pywintypes.error, sqlite3.Error):
                code = "vaultUnavailable"
            flow.results.append(
                {
                    "key": key,
                    "name": purifier.name,
                    "code": code,
                    "id": purifier.identity if code in {"verified", "pending", "retained"} else None,
                }
            )
        flow.phase = "done"

    async def enroll_one(self, purifier: Purifier) -> str:
        try:
            await self.devices.add(
                purifier.ip,
                purifier.token,
                purifier.name,
                purifier.room,
                purifier.identity,
                cloud_model=purifier.model,
            )
        except IdentityMismatch:
            return "identityMismatch"
        except ConnectionFailure:
            found = await asyncio.to_thread(self.probe, purifier.ip)
            if found is None:
                return await self.devices.queue_import(purifier)
            return "authorizationUnverified" if found == purifier.identity else "identityMismatch"
        return "verified"
