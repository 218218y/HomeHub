import { createContext, useContext } from 'react';

export const CameraAssetPrefix = createContext('../');

export function CameraIcon({ name }: { name: string }) {
  const prefix = useContext(CameraAssetPrefix);
  return (
    <svg aria-hidden="true">
      <use href={prefix + 'assets/icons.svg#' + name} />
    </svg>
  );
}
