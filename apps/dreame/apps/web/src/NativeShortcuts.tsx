import { useId } from 'react';
import { ChevronDown, ListOrdered } from 'lucide-react';
import { ShortcutManager } from './shortcuts/ShortcutManager';
import { ShortcutsPanel } from './shortcuts/ShortcutsPanel';
import { StartConfirmation } from './shortcuts/StartConfirmation';
import type { NativeShortcutsProps } from './shortcuts/types';
import { useShortcuts } from './shortcuts/useShortcuts';

export function NativeShortcuts(props: NativeShortcutsProps) {
  const model = useShortcuts(props);
  const { t, expanded, editorOpen, asked, confirmation, toggleExpanded } = model;
  const panelId = useId();
  return (
    <section className="control-group plan-card shortcuts-card" aria-label={t('nativeShortcutsTitle')}>
      <button
        type="button"
        className="shortcuts-toggle"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={toggleExpanded}
      >
        <ListOrdered size={18} aria-hidden="true" />
        <span>{t('nativeShortcutsTitle')}</span>
        <ChevronDown size={17} aria-hidden="true" />
      </button>
      {expanded && <ShortcutsPanel model={model} id={panelId} />}
      {editorOpen && <ShortcutManager model={model} />}
      {asked && <StartConfirmation model={model} asked={asked} />}
      {confirmation}
    </section>
  );
}
