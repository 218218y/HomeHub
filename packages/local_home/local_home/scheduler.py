import asyncio
from datetime import UTC, datetime, timedelta
from time import time
from zoneinfo import ZoneInfo

ZONE = ZoneInfo("Asia/Jerusalem")
START_GRACE = 12
RETRY_WINDOW = 55


def wall_time(value):
    if value.tzinfo is not None:
        raise ValueError("התאריך והשעה צריכים להיות לפי שעון ישראל")
    local = value.replace(tzinfo=ZONE, fold=0)
    if local.astimezone(UTC).astimezone(ZONE).replace(tzinfo=None) != value:
        return None
    return local.timestamp()


def event_time(value):
    return value.timestamp() if value.tzinfo is not None else wall_time(value)


def pattern(item):
    if item["kind"] == "once":
        moment = datetime.fromisoformat(item["at"])
        if moment.tzinfo:
            moment = moment.astimezone(ZONE)
        yield moment.weekday(), moment.strftime("%H:%M"), moment.date(), item["action"]
        return
    for day in item["days"]:
        yield day, item["time"][:5], None, item["action"]
        if item["kind"] == "range":
            overnight = item["end"] < item["time"]
            yield (day + overnight) % 7, item["end"][:5], None, item.get("end_action", {"power": 0})


def overlapping(a, b, actions_conflict):
    if not a["enabled"] or not b["enabled"] or not set(a["devices"]).intersection(b["devices"]):
        return False
    for day, clock, exact, action in pattern(a):
        for other_day, other_clock, other_exact, other_action in pattern(b):
            if day != other_day or clock != other_clock or (exact and other_exact and exact != other_exact):
                continue
            if actions_conflict(action, other_action):
                return True
    return False


def next_run(item, after):
    if not item["enabled"]:
        return None
    if item["paused_until"]:
        after = max(after, wall_time(datetime.fromisoformat(item["paused_until"])) - .001)
    base = datetime.fromtimestamp(after, ZONE).date()
    choices = []
    for day, clock, exact, action in pattern(item):
        candidate = exact or base + timedelta(days=(day - base.weekday()) % 7)
        for weeks in range(1 if exact else 3):
            local = datetime.fromisoformat(f"{candidate + timedelta(weeks=weeks)}T{clock}")
            if exact:
                local = datetime.fromisoformat(item["at"])
            stamp = event_time(local)
            if stamp is not None and stamp > after:
                choices.append((stamp, action))
                break
    return min(choices, key=lambda choice: choice[0], default=None)


class Scheduler:
    def __init__(self, store, controller, actions_conflict):
        self.store, self.controller = store, controller
        self.active = set()
        self.latest = {}
        self.actions_conflict = actions_conflict

    async def run(self):
        try:
            self.store.recover()
            while True:
                self.tick(time())
                await asyncio.sleep(1)
        finally:
            for task in self.active:
                task.cancel()
            await asyncio.gather(*self.active, return_exceptions=True)

    def tick(self, now):
        due = {}
        with self.store.transaction():
            for id, item in self.store.all("schedules").items():
                run = next_run(item, item["cursor"])
                if run is None or run[0] > now:
                    continue
                stamp, action = run
                status = "sending"
                cursor = stamp
                if item.get("skip") == stamp:
                    status = "skipped"
                elif now - stamp > START_GRACE:
                    status, cursor = "missed", now
                self.store.put("schedules", id, {**item, "cursor": cursor, "skip": None})
                for device in item["devices"]:
                    receipt_id = f"{id}/{stamp}/{device}"
                    receipt = {"id": receipt_id, "schedule": id, "name": item["name"], "device": device,
                               "time": stamp, "status": status, "action": action}
                    self.store.record(receipt_id, receipt)
                    if status == "sending":
                        due.setdefault(device, []).append((receipt, item["revision"]))
        for device, commands in due.items():
            self.latest[device] = max(receipt["time"] for receipt, _ in commands)
            task = asyncio.create_task(self.execute(device, commands))
            self.active.add(task)
            task.add_done_callback(self.active.discard)
        if due:
            self.controller.changed()

    async def execute(self, device, commands):
        def eligible(receipt, revision):
            current = self.store.get("schedules", receipt["schedule"])
            return (current and current["enabled"] and current["revision"] == revision and
                    time() < receipt["time"] + RETRY_WINDOW)

        initial = self.controller.generations.get(device, 0)
        stamp = max(receipt["time"] for receipt, _ in commands)

        def superseded():
            return self.latest[device] != stamp or self.controller.generations.get(device, 0) != initial

        result = "canceled"
        for delay in (0, 4, 12):
            await asyncio.sleep(delay)
            relevant = [(r, rev) for r, rev in commands if eligible(r, rev)]
            if superseded():
                result = "superseded"
                break
            if not relevant:
                break
            action = {}
            for receipt, _ in relevant:
                action.update(receipt["action"])
            if any(int(first["time"]) // 60 == int(second["time"]) // 60
                   and self.actions_conflict(first["action"], second["action"])
                   for index, (first, _) in enumerate(relevant) for second, _ in relevant[index + 1:]):
                result = "conflict"
                break

            def guard():
                return not superseded() and all(eligible(receipt, revision) for receipt, revision in relevant)

            result = await self.controller.command(device, action, guard=guard)
            if result in {"verified", "unsupported", "canceled", "superseded", "unverified", "partial", "channel_off"}:
                break
        with self.store.transaction():
            for receipt, revision in commands:
                status = result if eligible(receipt, revision) or result == "verified" else "canceled"
                self.store.record(receipt["id"], {**receipt, "status": status})
        self.controller.changed()
