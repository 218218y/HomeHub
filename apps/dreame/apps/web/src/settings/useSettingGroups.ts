import { useState } from 'react';
import type { TextKey } from '../../../../packages/i18n';
import { matchesSettingGroup, robotSettingGroups, type RobotSettingGroupId } from '../robotSettingsGroups';
import type { SettingEntry } from './types';

/** The groups that have something to show, which of them match the search and which are open. */
export function useSettingGroups(entries: readonly SettingEntry[], t: (key: TextKey) => string) {
  const [expanded, setExpanded] = useState<ReadonlySet<RobotSettingGroupId>>();
  const [query, setQuery] = useState('');
  const [searchExpanded, setSearchExpanded] = useState<ReadonlySet<RobotSettingGroupId>>();
  const available = robotSettingGroups.flatMap(group => {
    const items = entries.filter(entry => entry.group === group.id);
    return items.length ? [{ ...group, items }] : [];
  });
  const searching = query.trim().length > 0;
  const visible = available.filter(group =>
    matchesSettingGroup(query, [t(group.title), t(group.hint), ...group.items.flatMap(item => item.keys.map(t))]),
  );
  // Search opens matching groups without altering the ordinary expansion state.
  // Keep every available group's subtree mounted when collapsed or filtered so
  // local drafts, revision keys and confirmation state retain their semantics.
  const open = searching
    ? (searchExpanded ?? new Set(visible.map(group => group.id)))
    : (expanded ?? new Set(available.slice(0, 1).map(group => group.id)));
  function changeOpen(next: ReadonlySet<RobotSettingGroupId>) {
    if (searching) setSearchExpanded(next);
    else setExpanded(next);
  }
  function changeQuery(value: string) {
    setQuery(value);
    setSearchExpanded(undefined);
  }
  function toggle(id: RobotSettingGroupId) {
    const next = new Set(open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    changeOpen(next);
  }
  return { available, visible, open, query, searching, changeOpen, changeQuery, toggle };
}
export type SettingGroups = ReturnType<typeof useSettingGroups>;
