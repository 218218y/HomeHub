import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { seal, sha256 } from '../../platform/integrity.mts';
import { testWorkspace } from '../../tests/workspace.mjs';
import { root } from './config.mts';
import { stageLightingProfile } from './lighting-profile.mts';

test(
  'A sealed Lighting backup prepares a private profile with disabled schedules and no replay state',
  { timeout: 45000 },
  async t => {
    const python = process.env.HOMEHUB_DEV_PYTHON;
    assert.ok(python, 'Run Dev.cmd verify-sandbox.');
    const work = await testWorkspace(t, 'lighting-import');
    const dataRoot = join(work, 'installed-data');
    const installRoot = join(work, 'installed');
    const profileRoot = join(work, 'private-development');
    const id = 'f'.repeat(32);
    const backup = join(dataRoot, 'backups', id);
    const lighting = join(backup, 'lighting');
    await Promise.all([lighting, installRoot, profileRoot].map(path => mkdir(path, { recursive: true })));
    const db = join(lighting, 'lighting.sqlite3');
    const exec = promisify(execFile);
    const fixture = `
import sys
from pathlib import Path
sys.path[:0] = sys.argv[2:]
from models import Profile, Schedule, schedule_record
from store import Store
store = Store(Path(sys.argv[1]))
with store.transaction():
    store.put("settings", "name", "Test Lighting")
    store.put("settings", "device", {"id":"0x900d","ip":"192.168.0.20","model":"ceiling","firmware":"fixture","name":"Fixture","commands":["get_prop"]})
    store.put("settings", "last_state", {"state": {"main_power": True}, "seen": 10})
    store.put("profiles", "demo", Profile(name="Bright", action={"main_brightness": 60}).model_dump(exclude_none=True))
    schedule = Schedule(name="Weekday", kind="weekly", time="10:00", days=[1], profile="demo")
    store.put("schedules", "weekly", schedule_record(schedule, "0x900d"))
    store.put("history", "unconfirmed", {"status":"sending"})
store.db.execute("PRAGMA journal_mode=DELETE")
store.db.close()
`;
    await exec(
      python,
      ['-I', '-B', '-c', fixture, db, join(root, 'apps/lighting'), join(root, 'shared/python/local_home')],
      { windowsHide: true },
    );
    await seal(
      backup,
      {
        format: 1,
        id,
        createdAt: new Date().toISOString(),
        apps: [{ id: 'lighting', buildId: 'c'.repeat(32), dataSchema: 1, desired: 'running' }],
      },
      'backup.json',
    );
    const before = await sha256(db);
    const locations = { dataRoot, installRoot, profileRoot };
    const summary = await stageLightingProfile(id, 'preview', python, locations);
    assert.deepEqual(summary, { backup: id, deviceConfigured: true, profiles: 1, schedules: 1, enabledInBackup: 1 });
    const receipt = await stageLightingProfile(id, 'import', python, locations);
    assert.equal(receipt.schedulesEnabled, false);
    const imported = join(receipt.path, 'lighting.sqlite3');
    assert.equal(await sha256(imported), receipt.sha256);
    assert.equal(await sha256(db), before);
    assert.equal(receipt.sourceSha256, before);
    assert.doesNotMatch(await readFile(join(receipt.path, 'profile.json'), 'utf8'), /192\.168|0x900d|unconfirmed/);
    const inspection = `
import sqlite3, sys, json
from pathlib import Path
db = sqlite3.connect(Path(sys.argv[1]).as_uri() + "?mode=ro", uri=True)
db.row_factory = sqlite3.Row
rows = {row["kind"] + "-" + row["id"]:json.loads(row["data"]) for row in db.execute("SELECT * FROM records")}
schedule = rows["schedules-weekly"]
assert not schedule["enabled"] and not schedule["form"]["enabled"]
assert schedule["skip"] is None and schedule["devices"] == ["0x900d"]
assert rows["profiles-demo"]["action"]["main_brightness"] == 60
assert rows["settings-device"]["id"] == "0x900d"
assert "history-unconfirmed" not in rows and "settings-last_state" not in rows
`;
    await exec(python, ['-I', '-B', '-c', inspection, imported], { windowsHide: true });
    await assert.rejects(stageLightingProfile(id, 'import', python, locations), /already has/);
    await assert.rejects(
      stageLightingProfile(id, 'preview', python, { ...locations, profileRoot: dataRoot }),
      /separate/,
    );
    const alias = join(profileRoot, 'outside.sqlite3');
    await link(db, alias);
    await assert.rejects(stageLightingProfile(id, 'preview', python, locations), /private regular files/);
    await unlink(alias);
  },
);
