import { createContext, useContext } from 'react';

export const IconAsset = createContext('/assets/icons.svg');

export function Icon({ name }: { name: string }) {
  return (
    <svg aria-hidden="true">
      <use href={useContext(IconAsset) + '#' + name} />
    </svg>
  );
}
