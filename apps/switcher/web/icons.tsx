import { Sign, commonSigns } from '../../../shared/ui/react/device-screens.tsx';

const paths = {
  ...commonSigns,
  devices: 'M8 3h8a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4M9 11v.01M15 11v.01M12 15.5v.01',
  log: 'M8 6h12M8 12h12M8 18h12M4 6v.01M4 12v.01M4 18v.01',
  energy: 'M13 3 5 13.5h6L10 21l8.5-11H13z',
  timer: 'M12 8v5l3 2M9.5 2.5h5M12 5a8 8 0 1 1 0 16 8 8 0 0 1 0-16',
  refresh: 'M20 5v5h-5M4 19v-5h5M19 10a7.5 7.5 0 0 0-13-3M5 14a7.5 7.5 0 0 0 13 3',
  warning: 'M12 4 2.8 20h18.4zM12 10v4.5M12 17.3v.01',
  done: 'm5 12.5 4.5 4.5L19 7.5',
  search: 'M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14M16 16l5 5',
};
export type IconName = keyof typeof paths;

export const Icon = ({ name }: { name: IconName }) => <Sign path={paths[name]} />;
