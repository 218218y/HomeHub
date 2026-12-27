import type { TextKey } from '../../../packages/i18n';

// Stable IDs are presentation-only. Keep this order independent of the order in
// which optional properties arrive from the engine.
export const robotSettingGroups = [
  { id: 'general', title: 'settingsGroupGeneral', hint: 'settingsGroupGeneralHint' },
  { id: 'cleaning', title: 'settingsGroupCleaning', hint: 'settingsGroupCleaningHint' },
  { id: 'carpet', title: 'settingsGroupCarpet', hint: 'settingsGroupCarpetHint' },
  { id: 'edges', title: 'settingsGroupEdges', hint: 'settingsGroupEdgesHint' },
  { id: 'smart', title: 'settingsGroupSmart', hint: 'settingsGroupSmartHint' },
  { id: 'washing', title: 'settingsGroupWashing', hint: 'settingsGroupWashingHint' },
  { id: 'drying', title: 'settingsGroupDrying', hint: 'settingsGroupDryingHint' },
  { id: 'emptying', title: 'settingsGroupEmptying', hint: 'settingsGroupEmptyingHint' },
  { id: 'quiet', title: 'settingsGroupQuiet', hint: 'settingsGroupQuietHint' },
] as const satisfies readonly { id: string; title: TextKey; hint: TextKey }[];

export type RobotSettingGroupId = (typeof robotSettingGroups)[number]['id'];

function normalize(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// Search is at group level, not row level, so prerequisites stay visible next
// to dependent controls. The caller provides only currently reported entries.
export function matchesSettingGroup(query: string, labels: readonly string[]): boolean {
  const terms = normalize(query).split(' ').filter(Boolean);
  const searchable = labels.map(normalize).join(' ');
  return terms.every(term => searchable.includes(term));
}
