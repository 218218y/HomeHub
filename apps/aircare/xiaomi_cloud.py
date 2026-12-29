"""Xiaomi Home password / QR sign-in and read-only inventory.

Adapted from Xiaomi-cloud-tokens-extractor v1.5.1 (MIT), copyright Piotr Machowski.
The legacy cloud wrapping is required by Xiaomi; the transport is verified TLS.
"""

import asyncio
import base64
import hashlib
import json
import logging
import re
import secrets
import ssl
from dataclasses import dataclass, field
from datetime import UTC, datetime
from html import unescape
from time import time
from typing import Any
from urllib.parse import parse_qs, urljoin, urlsplit

import httpx
from cryptography.hazmat.decrepit.ciphers.algorithms import ARC4
from cryptography.hazmat.primitives.ciphers import Cipher

from local_home.contracts import Json

REGIONS = frozenset({"cn", "de", "us", "ru", "tw", "sg", "in", "i2"})
ACCOUNT = "https://account.xiaomi.com"
STS = "https://sts.api.io.mi.com/sts"
AGENT = "Android APP/com.xiaomi.mihome APPV/10.5.201"
JPEG_MAGIC = b"\xff\xd8\xff"
QR_MAGIC = b"\x89PNG\r\n\x1a\n"
COOKIE = re.compile(r"[A-Za-z0-9_+/=.%~:-]{1,2048}\Z")
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)


class CloudError(Exception):
    def __init__(
        self,
        code: str,
        *,
        stage: str | None = None,
        status: int | None = None,
        target: str | None = None,
        response_type: str | None = None,
        via_netfree: bool = False,
        occurred_at: str | None = None,
    ) -> None:
        super().__init__(code)
        self.code = code
        self.stage = stage
        self.status = status
        self.target = target
        self.response_type = response_type
        self.via_netfree = via_netfree
        self.occurred_at = occurred_at


@dataclass(frozen=True)
class Login:
    qr: bytes = field(repr=False)
    poll: str = field(repr=False)
    seconds: int
    cookies: httpx.Cookies = field(default_factory=httpx.Cookies, repr=False)


@dataclass
class PasswordLogin:
    username: str = field(repr=False)
    password_hash: str = field(repr=False)
    cookies: httpx.Cookies = field(default_factory=httpx.Cookies, repr=False)
    sign: str = field(default="", repr=False)
    captcha: bytes | None = field(default=None, repr=False)
    captcha_type: str | None = None
    challenge: int = 0
    email_context: str | None = field(default=None, repr=False)
    email_sends: int = 0
    email_attempts: int = 0


@dataclass(frozen=True)
class Account:
    user: int = field(repr=False)
    security: str = field(repr=False)
    token: str = field(repr=False)


def numeric(value: object, limit: int = 2**63 - 1) -> int | None:
    if type(value) is int or isinstance(value, str) and re.fullmatch(r"[0-9]{1,19}", value):
        value = int(value)
        if 0 < value <= limit:
            return value
    return None


def checked_url(value: object, kind: str) -> str:
    if not isinstance(value, str) or len(value) > 8192 or re.search(r"[\x00-\x20\x7f\\]", value):
        raise CloudError("xiaomiProtocol")
    try:
        parsed = urlsplit(value)
        host = parsed.hostname or ""
    except ValueError:
        raise CloudError("xiaomiProtocol") from None
    rules = {
        "qr": (r"(?:[a-z0-9-]+\.)?account\.xiaomi\.com", "/pass/qr/login"),
        "poll": (r"(?:[a-z0-9-]+\.)?lp\.account\.xiaomi\.com", "/lp/s"),
        "callback": (r"sts\.api\.io\.mi\.com", "/sts"),
        "captcha": (r"account\.xiaomi\.com", "/pass/getCode"),
        "identity_start": (r"account\.xiaomi\.com", ("/identity/authStart", "/fe/service/identity/authStart")),
        "identity_check": (r"account\.xiaomi\.com", "/identity/result/check"),
        "identity_end": (r"account\.xiaomi\.com", "/pass/serviceLoginAuth2/end"),
    }
    pattern, path = rules[kind]
    if (
        parsed.scheme != "https"
        or parsed.netloc.lower() != host
        or not re.fullmatch(pattern, host)
        or parsed.path not in ((path,) if isinstance(path, str) else path)
        or parsed.fragment
    ):
        raise CloudError("xiaomiProtocol")
    return value


def identity_url(value: object, *kinds: str) -> str:
    # Resolve relative account URLs, but validate the raw input before urljoin
    # can normalize it. Never forward account cookies to an arbitrary host.
    if not isinstance(value, str) or not value or len(value) > 8192 or re.search(r"[\x00-\x20\x7f\\]", value):
        raise CloudError("xiaomiProtocol", stage="email")
    try:
        url = urljoin(ACCOUNT, value)
    except ValueError:
        raise CloudError("xiaomiProtocol", stage="email") from None
    for kind in kinds:
        try:
            return checked_url(url, kind)
        except CloudError:
            continue
    raise CloudError("xiaomiProtocol", stage="email")


def parse_object(body: bytes) -> Json:
    try:
        value = json.loads(body.removeprefix(b"&&&START&&&"))
    except (ValueError, RecursionError):
        raise CloudError("xiaomiProtocol") from None
    if not isinstance(value, dict):
        raise CloudError("xiaomiProtocol")
    return value


def rows(value: object) -> list[Any]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise CloudError("xiaomiProtocol")
    return value


def crypt(key: bytes, payload: bytes) -> bytes:
    stream = Cipher(ARC4(key), mode=None).encryptor()
    stream.update(bytes(1024))
    return stream.update(payload) + stream.finalize()


def b64(value: bytes) -> str:
    return base64.b64encode(value).decode("ascii")


def uses_netfree(response: httpx.Response) -> bool:
    network = response.extensions.get("network_stream")
    try:
        tls = network.get_extra_info("ssl_object") if network else None
        certificate = tls.getpeercert() if tls else None
    except (OSError, ValueError):
        certificate = None
    issuer = (certificate or {}).get("issuer", ())
    return any("netfree" in value.casefold() for group in issuer for _, value in group)


async def rejection_type(response: httpx.Response) -> str:
    content_type = response.headers.get("content-type", "").partition(";")[0].lower().strip()
    if content_type not in {"text/html", "application/xhtml+xml"}:
        return "json" if content_type == "application/json" else "other"
    # Keep only an observation about the error page. URLs, cookies, and body
    # content must not reach diagnostics even when authenticating fails.
    try:
        async with asyncio.timeout(1.5):
            preview = bytearray()
            async for chunk in response.aiter_bytes(1024):
                preview.extend(chunk)
                if len(preview) >= 8192:
                    break
    except (TimeoutError, httpx.HTTPError):
        return "html"
    return "html-with-netfree-link" if b"netfree.link/" in preview.lower() else "html"


def cloud_fields(path: str, body: Json, security: str, nonce: bytes) -> tuple[dict[str, str], bytes]:
    key = hashlib.sha256(base64.b64decode(security, validate=True) + nonce).digest()
    signed = b64(key)

    def signature(fields: dict[str, str]) -> str:
        text = "&".join(("POST", path, *(f"{key}={val}" for key, val in fields.items()), signed))
        return b64(hashlib.sha1(text.encode()).digest())

    params = {"data": json.dumps(body, separators=(",", ":"))}
    params["rc4_hash__"] = signature(params)
    fields = {k: b64(crypt(key, v.encode())) for k, v in params.items()}
    return {**fields, "signature": signature(fields), "ssecurity": security, "_nonce": b64(nonce)}, key


class XiaomiCloud:
    def __init__(self, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.transport = transport
        self.tls = ssl.create_default_context() if transport is None else None

    async def request(
        self,
        method: str,
        url: str,
        *,
        stage: str,
        timeout: float = 8,
        limit: int = 2_000_000,
        jar: httpx.Cookies | None = None,
        metadata: Json | None = None,
        **options: Any,
    ) -> tuple[bytes, httpx.Cookies]:
        # Account cookies are scoped by host. Regional requests get only the
        # explicit cloud credentials. Redirects stay disabled.
        try:
            async with (
                asyncio.timeout(timeout + 1),
                httpx.AsyncClient(
                    transport=self.transport,
                    trust_env=False,
                    follow_redirects=False,
                    timeout=timeout,
                    cookies=jar,
                    verify=self.tls or True,
                    headers={"Accept-Encoding": "identity"},
                ) as client,
            ):
                async with client.stream(method, url, **options) as result:
                    status = result.status_code
                    if metadata is not None:
                        metadata.update(
                            status=status,
                            location=result.headers.get("location"),
                            extension=result.headers.get("extension-pragma"),
                        )
                        if status in (301, 302, 303, 307, 308):
                            if jar is not None:
                                jar.jar.clear()
                                jar.update(client.cookies)
                            return b"", result.cookies
                    if (
                        stage == "handshake"
                        and status in (301, 302, 303, 307, 308)
                        and any(cookie.name == "serviceToken" for cookie in result.cookies.jar)
                    ):
                        # Xiaomi can issue the cookie on a redirect response. The
                        # cookie is sufficient, and the target is never followed.
                        return b"", result.cookies
                    if status != 200:
                        codes = {
                            401: "xiaomiAuthorization",
                            403: "xiaomiForbidden",
                            429: "xiaomiRateLimit",
                            408: "xiaomiTransport",
                            500: "xiaomiTransport",
                            502: "xiaomiTransport",
                            503: "xiaomiTransport",
                            504: "xiaomiTransport",
                            418: "xiaomiRequestRejected",
                        }
                        # A filtering CA identifies the TLS route, not the source
                        # of a 403. Preserve the evidence independently of the error.
                        via_netfree = uses_netfree(result)
                        occurred_at = datetime.now(UTC).isoformat(timespec="seconds")
                        endpoint = urlsplit(url)
                        response_type = await rejection_type(result) if status in {403, 418} else None
                        code = (
                            "xiaomiNetFree" if status == 418 and via_netfree else codes.get(status, "xiaomiUnavailable")
                        )
                        raise CloudError(
                            code,
                            stage=stage,
                            status=status,
                            target=f"{endpoint.hostname}{endpoint.path}",
                            response_type=response_type,
                            via_netfree=via_netfree,
                            occurred_at=occurred_at,
                        )
                    body = bytearray()
                    async for chunk in result.aiter_bytes(16384):
                        body += chunk
                        if len(body) > limit:
                            raise CloudError("xiaomiProtocol", stage=stage)
                    if jar is not None:
                        jar.jar.clear()
                        jar.update(client.cookies)
                    return bytes(body), result.cookies
        except (httpx.TimeoutException, TimeoutError):
            raise CloudError("xiaomiTimeout", stage=stage) from None
        except httpx.HTTPError as error:
            current: BaseException | None = error
            while current is not None:
                if isinstance(current, ssl.SSLCertVerificationError):
                    raise CloudError("xiaomiTls", stage=stage) from None
                current = current.__cause__
            raise CloudError("xiaomiTransport", stage=stage) from None

    async def begin(self) -> Login:
        jar = httpx.Cookies()
        body, _ = await self.request(
            "GET",
            ACCOUNT + "/longPolling/loginUrl",
            stage="qr",
            limit=65536,
            jar=jar,
            params={
                "_qrsize": "480",
                "qs": "%3Fsid%3Dxiaomiio%26_json%3Dtrue",
                "callback": STS,
                "_hasLogo": "false",
                "sid": "xiaomiio",
                "serviceParam": "",
                "_locale": "en_GB",
                "_dc": str(int(time() * 1000)),
            },
        )
        reply = parse_object(body)
        if not (seconds := numeric(reply.get("timeout"), 900)):
            raise CloudError("xiaomiProtocol")
        qr, _ = await self.request("GET", checked_url(reply.get("qr"), "qr"), stage="qr", limit=262144, jar=jar)
        if not qr.startswith(QR_MAGIC):
            raise CloudError("xiaomiProtocol")
        return Login(qr, checked_url(reply.get("lp"), "poll"), min(seconds, 300), jar)

    @staticmethod
    def password_session(username: str, password: str) -> PasswordLogin:
        # Xiaomi's legacy serviceLoginAuth2 requires an uppercase MD5 digest.
        # It is a password-equivalent secret, kept only in this short-lived flow.
        login = PasswordLogin(username, hashlib.md5(password.encode("utf-8")).hexdigest().upper())
        device = "".join(secrets.choice("abcdefghijklmnopqrstuvwxyz") for _ in range(6))
        for domain in ("xiaomi.com", "mi.com"):
            login.cookies.set("sdkVersion", "accountsdk-18.8.15", domain=domain)
            login.cookies.set("deviceId", device, domain=domain)
        return login

    async def begin_password(self, login: PasswordLogin) -> Account | None:
        initial = httpx.Cookies(login.cookies)
        initial.set("userId", login.username, domain="account.xiaomi.com")
        body, cookies = await self.request(
            "GET",
            ACCOUNT + "/pass/serviceLogin",
            stage="password",
            limit=65536,
            jar=initial,
            params={"sid": "xiaomiio", "_json": "true"},
            headers={"User-Agent": AGENT, "Content-Type": "application/x-www-form-urlencoded"},
        )
        login.cookies.update(cookies)
        reply = parse_object(body)
        sign = reply.get("_sign")
        if not isinstance(sign, str) or not sign or len(sign) > 2048:
            raise CloudError("xiaomiAuthorization", stage="password")
        login.sign = sign
        return await self.submit_password(login)

    async def submit_password(self, login: PasswordLogin, captcha: str | None = None) -> Account | None:
        login.captcha = None
        login.captcha_type = None
        fields = {
            "sid": "xiaomiio",
            "hash": login.password_hash,
            "callback": STS,
            "qs": "%3Fsid%3Dxiaomiio%26_json%3Dtrue",
            "user": login.username,
            "_sign": login.sign,
            "_json": "true",
        }
        if captcha is not None:
            fields["captCode"] = captcha
        body, _ = await self.request(
            "POST",
            ACCOUNT + "/pass/serviceLoginAuth2",
            stage="password",
            limit=65536,
            jar=login.cookies,
            params=fields,
            headers={"User-Agent": AGENT, "Content-Type": "application/x-www-form-urlencoded"},
        )
        reply = parse_object(body)
        if reply.get("captchaUrl"):
            if login.challenge >= 4:
                raise CloudError("xiaomiCaptchaLimit", stage="captcha")
            value = reply["captchaUrl"]
            if not isinstance(value, str):
                raise CloudError("xiaomiProtocol", stage="captcha")
            url = checked_url(urljoin(ACCOUNT, value), "captcha")
            image, _ = await self.request(
                "GET", url, stage="captcha", limit=262144, jar=login.cookies, headers={"User-Agent": AGENT}
            )
            kind = "image/png" if image.startswith(QR_MAGIC) else "image/jpeg" if image.startswith(JPEG_MAGIC) else None
            if kind is None:
                raise CloudError("xiaomiCaptchaImage", stage="captcha")
            login.captcha, login.captcha_type = image, kind
            login.challenge += 1
            return None
        if reply.get("code") == 87001:
            raise CloudError("xiaomiCaptchaInvalid", stage="captcha")
        if reply.get("notificationUrl"):
            await self.prepare_email(login, reply["notificationUrl"])
            return None
        return await self.finish_account(reply, jar=login.cookies)

    @staticmethod
    def identity_params(login: PasswordLogin) -> Json:
        return {"sid": "xiaomiio", "context": login.email_context, "_locale": "en_US"}

    @staticmethod
    def identity_cookie(jar: httpx.Cookies, name: str) -> str:
        # Use only cookies issued for Xiaomi account endpoints, never unrelated domains.
        values = {
            c.value
            for c in jar.jar
            if c.name == name
            and c.value
            and c.domain.lstrip(".") in {"xiaomi.com", "account.xiaomi.com"}
            and not c.is_expired()
        }
        if len(values) > 1:
            raise CloudError("xiaomiProtocol", stage="email")
        return next(iter(values), "")

    async def identity_request(
        self, login: PasswordLogin, method: str, url: str, **options: Any
    ) -> tuple[bytes, httpx.Cookies]:
        return await self.request(
            method,
            url,
            stage="email",
            jar=login.cookies,
            limit=262144,
            headers={"User-Agent": AGENT, "Content-Type": "application/x-www-form-urlencoded"},
            **options,
        )

    async def prepare_email(self, login: PasswordLogin, notification: object) -> None:
        url = identity_url(notification, "identity_start")
        contexts = parse_qs(urlsplit(url).query).get("context", [])
        if len(contexts) != 1 or not 1 <= len(contexts[0]) <= 4096:
            raise CloudError("xiaomiVerification", stage="email")
        login.email_context = contexts[0]
        # The password is no longer necessary once the identity challenge exists.
        login.password_hash = login.username = login.sign = ""
        # The start page may redirect to the Xiaomi front-end. The following
        # identity/list call is the actual API initialization (no HTML execution).
        meta: Json = {}
        await self.identity_request(login, "GET", url, metadata=meta)
        if meta.get("location"):
            target = identity_url(meta["location"], "identity_start")
            await self.identity_request(login, "GET", target)
        body, _ = await self.identity_request(
            login, "GET", ACCOUNT + "/identity/list", params=self.identity_params(login)
        )
        reply = parse_object(body)
        if reply.get("code") != 0:
            raise CloudError("xiaomiVerification", stage="email")
        options = reply.get("options", [reply.get("flag")])
        if not isinstance(options, list) or 8 not in options:
            raise CloudError("xiaomiEmailUnsupported", stage="email")
        if not self.identity_cookie(login.cookies, "identity_session"):
            raise CloudError("xiaomiProtocol", stage="email")

    async def send_email(self, login: PasswordLogin) -> None:
        if not login.email_context or login.email_sends >= 3:
            raise CloudError("xiaomiEmailLimit", stage="email")
        login.email_sends += 1
        body, _ = await self.identity_request(
            login,
            "POST",
            ACCOUNT + "/identity/auth/sendEmailTicket",
            params={**self.identity_params(login), "mask": "0", "_dc": str(int(time() * 1000))},
            data={"retry": "0", "icode": "", "_json": "true", "ick": self.identity_cookie(login.cookies, "ick")},
        )
        reply = parse_object(body)
        if reply.get("code") == 70022:
            raise CloudError("xiaomiEmailLimit", stage="email")
        if reply.get("code") != 0:
            raise CloudError("xiaomiEmailSend", stage="email")

    async def verify_email(self, login: PasswordLogin, code: str) -> Account:
        if not login.email_context or not login.email_sends or login.email_attempts >= 4:
            raise CloudError("xiaomiEmailLimit", stage="email")
        login.email_attempts += 1
        meta: Json = {}
        body, _ = await self.identity_request(
            login,
            "POST",
            ACCOUNT + "/identity/auth/verifyEmail",
            metadata=meta,
            params={**self.identity_params(login), "_flag": "8", "_json": "true", "mask": "0"},
            data={
                "_flag": "8",
                "ticket": code,
                "trust": "false",
                "_json": "true",
                "ick": self.identity_cookie(login.cookies, "ick"),
            },
        )
        try:
            reply = parse_object(body)
        except CloudError:
            reply = {}
        if reply.get("code") not in (None, 0):
            if reply.get("code") == 70022 or login.email_attempts >= 4:
                raise CloudError("xiaomiEmailLimit", stage="email")
            raise CloudError("xiaomiEmailInvalid", stage="email")
        location = reply.get("location") or meta.get("location")
        if not location:
            match = re.search(rb'https://account\.xiaomi\.com/identity/result/check\?[^"\'<>\s]+', body)
            if match:
                location = unescape(match.group().decode("ascii", errors="replace"))
        if not location:
            # Upstream also supports empty/non-JSON responses. Never treat those
            # as success; the subsequent verified STS handshake is mandatory.
            meta = {}
            await self.identity_request(
                login, "GET", ACCOUNT + "/identity/result/check", metadata=meta, params=self.identity_params(login)
            )
            location = meta.get("location")
        if not isinstance(location, str) or not location:
            raise CloudError("xiaomiEmailFinish", stage="email")
        location = identity_url(location, "identity_check", "identity_end")
        if urlsplit(location).path == "/identity/result/check":
            meta = {}
            await self.identity_request(login, "GET", location, metadata=meta)
            location = meta.get("location")
        if not location:
            raise CloudError("xiaomiEmailFinish", stage="email")
        end = identity_url(location, "identity_end")
        meta = {}
        body, _ = await self.identity_request(login, "GET", end, metadata=meta)
        if meta["status"] == 200 and b"Xiaomi Account - Tips" in body:
            meta = {}
            body, _ = await self.identity_request(login, "GET", end, metadata=meta)
        extension = meta.get("extension")
        if not extension or len(extension) > 8192:
            raise CloudError("xiaomiEmailFinish", stage="email")
        security = parse_object(extension.encode()).get("ssecurity")
        location = meta.get("location")
        if not location:
            match = re.search(rb'https://sts\.api\.io\.mi\.com/sts(?:\?[^"\'<>\s]+)?', body)
            if match:
                location = unescape(match.group().decode("ascii", errors="replace"))
        if not location:
            raise CloudError("xiaomiEmailFinish", stage="email")
        location = identity_url(location, "callback")
        return await self.finish_email(security, location, login.cookies)

    async def confirm(self, login: Login) -> Account | None:
        try:
            body, _ = await self.request(
                "GET", login.poll, stage="approval", timeout=10, limit=65536, jar=login.cookies
            )
        except CloudError as error:
            if error.code == "xiaomiTimeout":
                return None
            raise
        reply = parse_object(body)
        # Xiaomi may require verification from its own account interface.
        if reply.get("notificationUrl") or reply.get("captchaUrl"):
            raise CloudError("xiaomiVerification")
        return await self.finish_account(reply)

    async def finish_account(self, reply: Json, jar: httpx.Cookies | None = None) -> Account:
        user = numeric(reply.get("userId"))
        if user is None:
            raise CloudError("xiaomiAuthorization")
        token, _ = await self.handshake(reply.get("ssecurity"), reply.get("location"), jar)
        return Account(user, reply["ssecurity"], token)

    async def finish_email(self, security: Any, location: str, jar: httpx.Cookies) -> Account:
        token, cookies = await self.handshake(security, location, jar)
        # The email flow provides userId in account/STS cookies rather than
        # serviceLoginAuth2 JSON. Do not use the user-entered login name.
        users = {
            user
            for c in (*jar.jar, *cookies.jar)
            if c.name == "userId"
            and c.domain.lstrip(".") in {"xiaomi.com", "account.xiaomi.com", "sts.api.io.mi.com"}
            and not c.is_expired()
            and (user := numeric(c.value)) is not None
        }
        if len(users) != 1:
            raise CloudError("xiaomiEmailFinish", stage="email")
        return Account(users.pop(), security, token)

    async def handshake(
        self, security: object, location: object, jar: httpx.Cookies | None
    ) -> tuple[str, httpx.Cookies]:
        """The service token that Xiaomi issues once the account was confirmed, and the cookies it came with."""
        if not isinstance(security, str) or len(security) > 128:
            raise CloudError("xiaomiAuthorization")
        try:
            if not 16 <= len(base64.b64decode(security, validate=True)) <= 64:
                raise ValueError()
        except ValueError:
            raise CloudError("xiaomiProtocol") from None
        _, cookies = await self.request(
            "GET",
            checked_url(location, "callback"),
            stage="handshake",
            limit=65536,
            jar=jar,
            headers={"User-Agent": AGENT, "Content-Type": "application/x-www-form-urlencoded"},
        )
        try:
            token = cookies.get("serviceToken")
        except httpx.CookieConflict:
            raise CloudError("xiaomiProtocol") from None
        if not isinstance(token, str) or not COOKIE.fullmatch(token):
            raise CloudError("xiaomiAuthorization")
        return token, cookies

    async def api(self, account: Account, region: str, path: str, body: Json) -> Json:
        if region not in REGIONS:
            raise CloudError("xiaomiProtocol")
        host = "api.io.mi.com" if region == "cn" else f"{region}.api.io.mi.com"
        nonce = secrets.token_bytes(8) + int(time() // 60).to_bytes(4, "big")
        fields, key = cloud_fields(path, body, account.security, nonce)
        response, _ = await self.request(
            "POST",
            f"https://{host}/app{path}",
            stage="inventory",
            params=fields,
            headers={
                "User-Agent": AGENT,
                "Content-Type": "application/x-www-form-urlencoded",
                "x-xiaomi-protocal-flag-cli": "PROTOCAL-HTTP2",
                "MIOT-ENCRYPT-ALGORITHM": "ENCRYPT-RC4",
                "Cookie": f"userId={account.user}; yetAnotherServiceToken={account.token}; "
                f"serviceToken={account.token}; locale=en_GB; timezone=GMT%2B00%3A00; channel=MI_APP_STORE",
            },
        )
        try:
            reply = parse_object(crypt(key, base64.b64decode(response.strip(), validate=True)))
        except ValueError:
            raise CloudError("xiaomiProtocol") from None
        if reply.get("code") in (2, 3):
            raise CloudError("xiaomiAuthorization")
        if reply.get("code") != 0 or not isinstance(reply.get("result"), dict):
            raise CloudError("xiaomiInventory")
        return reply["result"]

    async def inventory(self, account: Account, region: str) -> tuple[list[tuple[Json, object, bool]], bool]:
        homes = await self.api(
            account,
            region,
            "/v2/homeroom/gethome",
            {"fg": True, "fetch_share": True, "fetch_share_dev": True, "limit": 300, "app_ver": 7},
        )
        entries: dict[tuple[int, int], Json] = {}
        for home in rows(homes.get("homelist")):
            if isinstance(home, dict) and (home_id := numeric(home.get("id"))):
                entries[(home_id, account.user)] = home
        restricted = False
        try:
            counts = await self.api(
                account, region, "/v2/user/get_device_cnt", {"fetch_own": True, "fetch_share": True}
            )
        except CloudError as error:
            if error.code != "xiaomiInventory":
                raise
            restricted = True
        else:
            share = counts.get("share")
            if share is not None and not isinstance(share, dict):
                raise CloudError("xiaomiProtocol")
            for home in rows((share or {}).get("share_family")):
                if (
                    isinstance(home, dict)
                    and (home_id := numeric(home.get("home_id")))
                    and (owner := numeric(home.get("home_owner")))
                ):
                    entries.setdefault((home_id, owner), {})
        if len(entries) > 32:
            raise CloudError("xiaomiInventory")
        devices: list[tuple[Json, object, bool]] = []
        for (home_id, owner), home in entries.items():
            rooms = {
                numeric(did): room.get("name")
                for room in rows(home.get("roomlist"))
                if isinstance(room, dict)
                for did in rows(room.get("dids"))
                if numeric(did)
            }
            cursor = ""
            for _ in range(8):
                try:
                    result = await self.api(
                        account,
                        region,
                        "/v2/home/home_device_list",
                        {
                            "home_owner": owner,
                            "home_id": home_id,
                            "limit": 200,
                            "get_split_device": True,
                            "support_smart_home": True,
                            **({"start_did": cursor} if cursor else {}),
                        },
                    )
                except CloudError as error:
                    if owner == account.user or error.code != "xiaomiInventory":
                        raise
                    restricted = True
                    break
                devices.extend(
                    (device, rooms.get(numeric(device.get("did"))), owner != account.user)
                    for device in rows(result.get("device_info"))
                    if isinstance(device, dict)
                )
                if not result.get("has_more"):
                    break
                next_cursor = numeric(result.get("max_did"))
                if next_cursor is None or str(next_cursor) == cursor:
                    raise CloudError("xiaomiProtocol")
                cursor = str(next_cursor)
            else:
                raise CloudError("xiaomiInventory")
        return devices, restricted
