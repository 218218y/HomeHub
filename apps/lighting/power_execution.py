"""Execute one coordinator-authorized main power occurrence on a verified connection."""

import asyncio
import base64
import http.client
import json
import re
import time
from datetime import datetime
from urllib.parse import urlsplit

UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
TOKEN = re.compile(r"[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2}")
PUBLISHABLE_KEY = re.compile(r"sb_publishable_[A-Za-z0-9_-]+")
PROJECT = re.compile(r"[a-z0-9]{20}\.supabase\.co")
LOCAL_AUTHORITY = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.home\.arpa")
UTC = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?Z")
CONNECTION_ERRORS = (OSError, ValueError, http.client.HTTPException)


def object_fields(value, *fields):
    if not isinstance(value, dict) or value.keys() != set(fields):
        raise ValueError("Invalid Lighting coordination message.")
    return value


def matches(pattern, value, limit):
    return isinstance(value, str) and len(value) <= limit and pattern.fullmatch(value) is not None


def has_role(token, role, limit):
    if not matches(TOKEN, token, limit):
        return False
    encoded = token.split(".")[1]
    try:
        claims = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
    except ValueError:
        return False
    return isinstance(claims, dict) and claims.get("role") == role


class PowerProject:
    def __init__(self, target, home, node, publishable_key, access_token):
        self.target = target
        self.connection = None
        self.parameters = {"p_home": home, "p_node": node, "p_protocol": 1, "p_version": 1}
        self.headers = {
            "apikey": publishable_key,
            "authorization": f"Bearer {access_token}",
            "content-type": "application/json",
            "cache-control": "no-store",
        }

    @classmethod
    def configured(cls, value):
        config = object_fields(value, "origin", "home", "node", "publishableKey", "accessToken")
        origin = config["origin"]
        if not isinstance(origin, str) or len(origin) > 81:
            raise ValueError("Invalid Lighting coordination project.")
        url = urlsplit(origin)
        if (
            not url.hostname
            or origin != f"https://{url.hostname}"
            or not (PROJECT.fullmatch(url.hostname) or LOCAL_AUTHORITY.fullmatch(url.hostname))
        ):
            raise ValueError("Invalid Lighting coordination project.")
        if (
            not all(matches(UUID, config[key], 36) for key in ("home", "node"))
            or not (
                matches(PUBLISHABLE_KEY, config["publishableKey"], 4096)
                or has_role(config["publishableKey"], "anon", 4096)
            )
            or not has_role(config["accessToken"], "authenticated", 8192)
        ):
            raise ValueError("Invalid Lighting coordination credentials.")
        return cls(
            lambda: http.client.HTTPSConnection(url.hostname, timeout=5),
            config["home"],
            config["node"],
            config["publishableKey"],
            config["accessToken"],
        )

    def _post(self, operation, parameters):
        if self.connection is None:
            self.connection = self.target()
        connection = self.connection
        try:
            connection.request(
                "POST",
                f"/rest/v1/rpc/homehub_lighting_power_{operation}",
                json.dumps(self.parameters | parameters),
                self.headers,
            )
            response = connection.getresponse()
            if response.status != 200:
                raise ValueError("Lighting coordination was denied.")
            payload = response.read(4097)
            if len(payload) > 4096:
                raise ValueError("Lighting coordination response exceeded its limit.")
            return json.loads(payload)
        except CONNECTION_ERRORS:
            self.close()
            raise

    def close(self):
        if self.connection is not None:
            self.connection.close()
            self.connection = None

    async def execute(self, wire, device, vendor_ref, plan):
        if not matches(UUID, device, 36):
            raise ValueError("Invalid Lighting catalog device.")
        plan = object_fields(plan, "occurrenceUtc", "deviceRevision", "definitionRevision", "power")
        occurrence = plan["occurrenceUtc"]
        if (
            not matches(UTC, occurrence, 27)
            or type(plan["power"]) is not bool
            or not all(
                type(plan[name]) is int and 1 <= plan[name] <= 9007199254740991
                for name in ("deviceRevision", "definitionRevision")
            )
        ):
            raise ValueError("Invalid Lighting execution plan.")
        due = datetime.fromisoformat(occurrence)
        timings = dict.fromkeys(("claim", "begin", "wire", "finish"))

        def receipt(outcome, evidence, occurrence_utc=occurrence):
            return {"outcome": outcome, "occurrenceUtc": occurrence_utc, "evidence": evidence, "timingsMs": timings}

        phase = time.perf_counter()
        claim = await asyncio.to_thread(
            self._post,
            "plan_claim",
            {
                "p_version": 2,
                "p_device": device,
                "p_occurrence": occurrence,
                "p_device_revision": plan["deviceRevision"],
                "p_definition_revision": plan["definitionRevision"],
                "p_power": plan["power"],
            },
        )
        timings["claim"] = round((time.perf_counter() - phase) * 1000)
        if claim is None:
            return receipt("notClaimed", "noClaim", None)
        claim = object_fields(claim, "id", "token", "vendorRef", "power", "occurrenceUtc")
        if (
            not all(matches(UUID, claim[key], 36) for key in ("id", "token"))
            or claim["vendorRef"] != vendor_ref
            or claim["power"] is not plan["power"]
            or not matches(UTC, claim["occurrenceUtc"], 27)
            or datetime.fromisoformat(claim["occurrenceUtc"]) != due
        ):
            raise ValueError("Invalid Lighting dispatch claim.")
        proof = {"p_id": claim["id"], "p_token": claim["token"]}
        phase = time.perf_counter()
        started = time.monotonic_ns()
        wall_started = time.time_ns()
        try:
            permit = await asyncio.to_thread(self._post, "begin", proof)
        except CONNECTION_ERRORS:
            # The authority may have committed. A missing reply never permits a wire write.
            timings["begin"] = round((time.perf_counter() - phase) * 1000)
            return receipt("uncertain", "beginUnconfirmed")
        timings["begin"] = round((time.perf_counter() - phase) * 1000)
        if permit is None:
            return receipt("notAuthorized", "beginDenied")

        observed = None
        guard_consumed = False
        evidence = "notSent"
        phase = time.perf_counter()
        try:
            budget = object_fields(permit, "budgetMs")["budgetMs"]
            if type(budget) is not int or not 1 <= budget <= 1000:
                raise ValueError("Invalid Lighting dispatch budget.")
            budget_ns = budget * 1_000_000

            def consume_guard():
                nonlocal guard_consumed
                wall_elapsed = time.time_ns() - wall_started
                if guard_consumed or not 0 <= wall_elapsed < budget_ns or time.monotonic_ns() - started >= budget_ns:
                    return False
                guard_consumed = True
                return True

            readback = await wire.set_main_power(claim["power"], consume_guard)
            if guard_consumed and type(readback) is bool:
                observed = readback
        except CONNECTION_ERRORS:
            # A failed write or invalid readback is resolved by the coordinator as unknown.
            pass
        timings["wire"] = round((time.perf_counter() - phase) * 1000)
        if guard_consumed:
            if observed is None:
                evidence = "writeUnverified"
            else:
                evidence = "observedExpected" if observed is claim["power"] else "observedDifferent"
        phase = time.perf_counter()
        try:
            outcome = await asyncio.to_thread(self._post, "finish", proof | {"p_observed": observed})
            if outcome == "verified" and observed is claim["power"]:
                return receipt("verified", evidence)
        except CONNECTION_ERRORS:
            pass
        finally:
            timings["finish"] = round((time.perf_counter() - phase) * 1000)
        return receipt("uncertain", evidence)
