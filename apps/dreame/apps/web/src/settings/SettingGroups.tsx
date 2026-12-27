import { Fragment, useRef } from 'react';
import {
  ChevronDown,
  Clock,
  LockKeyhole,
  RotateCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Waves,
  Wind,
  X,
} from 'lucide-react';
import type { TextKey } from '../../../../packages/i18n';
import type { SettingGroups } from './useSettingGroups';

type Props = { groups: SettingGroups; t: (key: TextKey) => string };

const groupIcons = {
  general: Settings2,
  cleaning: SlidersHorizontal,
  carpet: Wind,
  edges: RotateCw,
  smart: LockKeyhole,
  washing: Waves,
  drying: Wind,
  emptying: Wind,
  quiet: Clock,
};

/** The search box and the buttons that open and close every group. */
export function SettingsToolbar({ groups, t }: Props) {
  const { visible, open, query, changeOpen, changeQuery } = groups;
  const searchInput = useRef<HTMLInputElement>(null);
  return (
    <div className="robot-settings-toolbar">
      <div className="robot-settings-search">
        <Search size={17} aria-hidden="true" />
        <input
          ref={searchInput}
          type="text"
          aria-label={t('settingsSearch')}
          placeholder={t('settingsSearch')}
          value={query}
          onChange={event => changeQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape' && query) {
              event.preventDefault();
              changeQuery('');
            }
          }}
        />
        {query && (
          <button
            type="button"
            className="robot-settings-clear"
            aria-label={t('settingsSearchClear')}
            onClick={() => {
              changeQuery('');
              searchInput.current?.focus();
            }}
          >
            <X size={16} />
          </button>
        )}
      </div>
      <div className="robot-settings-actions">
        <button
          type="button"
          className="secondary-button"
          disabled={visible.every(group => open.has(group.id))}
          onClick={() => changeOpen(new Set([...open, ...visible.map(group => group.id)]))}
        >
          {t('settingsExpandAll')}
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={visible.every(group => !open.has(group.id))}
          onClick={() => changeOpen(new Set([...open].filter(id => !visible.some(group => group.id === id))))}
        >
          {t('settingsCollapseAll')}
        </button>
      </div>
    </div>
  );
}

export function SettingGroupList({ groups, t }: Props) {
  const { available, visible, open, toggle } = groups;
  return (
    <div className="robot-settings-groups">
      {available.map(group => {
        const Icon = groupIcons[group.id];
        const expanded = open.has(group.id);
        const bodyId = `robot-settings-${group.id}`;
        return (
          <section
            className="robot-settings-group"
            key={group.id}
            data-settings-group={group.id}
            hidden={!visible.some(item => item.id === group.id)}
          >
            <h3 className="robot-settings-group-heading">
              <button
                type="button"
                className="robot-settings-group-toggle"
                aria-expanded={expanded}
                aria-controls={bodyId}
                onClick={() => toggle(group.id)}
              >
                <span className="robot-settings-group-icon">
                  <Icon size={20} aria-hidden="true" />
                </span>
                <span className="robot-settings-group-copy">
                  <strong>{t(group.title)}</strong>
                  <small>{t(group.hint)}</small>
                </span>
                <ChevronDown className="robot-settings-chevron" size={17} aria-hidden="true" />
              </button>
            </h3>
            <div className="robot-settings-group-body" id={bodyId} hidden={!expanded}>
              {group.items.map(item => (
                <Fragment key={item.id}>{item.content}</Fragment>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}
