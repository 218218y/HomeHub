import json
from pathlib import Path
from typing import Any

from local_home.command_state import recovered_receipts
from local_home.contracts import Json
from local_home.storage import SQLiteStore


class Store(SQLiteStore):
    def __init__(self, path: Path) -> None:
        super().__init__(
            path,
            ("CREATE TABLE IF NOT EXISTS records (kind TEXT, id TEXT, data TEXT, PRIMARY KEY(kind,id))",),
            wal=True,
        )

    def all(self, table: str) -> dict[str, Any]:
        return {
            identity: json.loads(body)
            for identity, body in self.db.execute("SELECT id,data FROM records WHERE kind=? ORDER BY rowid", (table,))
        }

    def get(self, table: str, identity: str) -> Any:
        row = self.db.execute("SELECT data FROM records WHERE kind=? AND id=?", (table, identity)).fetchone()
        return json.loads(row[0]) if row else None

    def put(self, table: str, identity: str, data: object) -> None:
        self.db.execute(
            "INSERT INTO records VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
            (table, identity, json.dumps(data)),
        )

    def remove(self, table: str, identity: str) -> None:
        self.db.execute("DELETE FROM records WHERE kind=? AND id=?", (table, identity))

    def record(self, identity: str, data: Json) -> None:
        self.put("history", identity, data)
        self.db.execute(
            "DELETE FROM records WHERE kind='history' "
            "AND json_extract(data,'$.status') != 'sending' AND rowid NOT IN "
            "(SELECT rowid FROM records WHERE kind='history' ORDER BY rowid DESC LIMIT 500)"
        )

    def recover(self) -> None:
        with self.transaction():
            for identity, receipt in recovered_receipts(
                self.all("history").items(), sending="sending", uncertain="unknown"
            ):
                self.record(identity, receipt)
