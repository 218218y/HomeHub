import { test } from 'node:test';
import assert from 'node:assert/strict';
import { robotSettingGroups, matchesSettingGroup } from '../apps/web/src/robotSettingsGroups.ts';
import { he } from '../packages/i18n/he.ts';
import { en } from '../packages/i18n/en.ts';

const translations = { he, en };

test('settings groups have stable unique IDs and translated titles and descriptions', () => {
  assert.deepEqual(
    robotSettingGroups.map(group => group.id),
    ['general', 'cleaning', 'carpet', 'edges', 'smart', 'washing', 'drying', 'emptying', 'quiet'],
  );
  for (const lang of ['he', 'en']) {
    const titles = robotSettingGroups.map(group => translations[lang][group.title]);
    assert.equal(new Set(titles).size, robotSettingGroups.length);
    for (const group of robotSettingGroups) {
      assert.ok(translations[lang][group.title]);
      assert.ok(translations[lang][group.hint]);
    }
  }
});

test('group search supports Hebrew diacritics, case, punctuation and multiple words', () => {
  assert.equal(matchesSettingGroup('  יִבּוּשׁ  מַגָּבִים ', ['משך ייבוש מגבים', 'ייבוש מגבים אוטומטי']), true);
  assert.equal(matchesSettingGroup('יִיבּוּשׁ מַגָּבִים', ['משך ייבוש מגבים']), true);
  assert.equal(matchesSettingGroup('PAD-drying', ['Automatic pad drying']), true);
  assert.equal(matchesSettingGroup('quiet charging', ['Quiet hours', 'Charging preferences']), true);
  assert.equal(matchesSettingGroup('  ', ['Voice volume']), true);
  assert.equal(matchesSettingGroup('unreported', ['Voice volume']), false);
  assert.equal(matchesSettingGroup('temperature', ['Automatic pad drying']), false);
});
