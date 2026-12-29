import { commonSigns } from '../../../shared/ui/react/device-screens.tsx';

export const signs = {
  ...commonSigns,
  air: 'M3 8h10.5a2.8 2.8 0 1 0-2.8-2.8M3 12h15.5a2.6 2.6 0 1 1-2.6 2.6M3 16h7.5a2.4 2.4 0 1 1-2.4 2.4',
  temperature: 'M14 14.8V5.2a2 2 0 0 0-4 0v9.6a4 4 0 1 0 4 0z',
  humidity: 'M12 3.5c3.4 4 5.5 6.7 5.5 9.7a5.5 5.5 0 0 1-11 0c0-3 2.1-5.7 5.5-9.7z',
  fan: 'M10.8 16.4a6.1 6.1 0 0 1-8.6-7l5.4 1.4a6.1 6.1 0 0 1 7-8.6l-1.4 5.4a6.1 6.1 0 0 1 8.6 7l-5.4-1.4a6.1 6.1 0 0 1-7 8.6zM12 12v.01',
  filter: 'M6 4h12v16H6zM10 4v16M14 4v16',
  sound: 'M4 9.5v5h3.5l4.5 4v-13l-4.5 4zM16 9a4.2 4.2 0 0 1 0 6m2.6-8.6a8 8 0 0 1 0 11.2',
  lock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  ions: 'M12 3v3m0 12v3M3 12h3m12 0h3M9.5 12h5M5.6 5.6l2 2m8.8 8.8 2 2m0-12.8-2 2m-8.8 8.8-2 2',
  refresh: 'M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6',
};
