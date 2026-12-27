// Joins a view to the page modules that hold its state. They send only what changed, and the page
// already shows it when the call returns, so the next line can measure an element or focus it.
import type { ComponentType } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { IconAsset } from '../../../shared/ui/react/Icon.tsx';

/** The drawings of the icons stand beside this script. */
export const icons = new URL('icons.svg', new URL(/* @vite-ignore */ '.', import.meta.url)).pathname;

/** An attribute that says something only by being there. */
export const flag = (set: boolean) => (set ? '' : undefined);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** Whether two values look the same on the page: equal, or objects of equal values. */
function same(before: unknown, after: unknown) {
  if (Object.is(before, after)) return true;
  if (!isObject(before) || !isObject(after)) return false;
  const keys = Object.keys(before);
  return keys.length === Object.keys(after).length && keys.every(key => Object.is(before[key], after[key]));
}

export function mountView<State extends object>(
  element: Element,
  View: ComponentType<State>,
  initial: State,
  iconAsset = icons,
) {
  const root = createRoot(element);
  let state = initial;
  let mounted = true;
  const paint = () =>
    flushSync(() =>
      root.render(
        <IconAsset.Provider value={iconAsset}>
          <View {...state} />
        </IconAsset.Provider>,
      ),
    );
  function update(patch: Partial<State>) {
    const next = { ...state, ...patch };
    const changed = (Object.keys(patch) as (keyof State)[]).some(key => !same(state[key], next[key]));
    if (!mounted || !changed) return;
    state = next;
    paint();
  }
  paint();
  return {
    update,
    /** Changes some of the values that belong together under one name. */
    updatePart<Key extends keyof State>(key: Key, patch: Partial<State[Key]>) {
      update({ [key]: { ...state[key], ...patch } } as unknown as Partial<State>);
    },
    dispose() {
      mounted = false;
      root.unmount();
    },
  };
}
