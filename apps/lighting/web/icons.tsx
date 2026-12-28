const paths = {
  light: 'M4 7h9m4 0h3M4 17h3m4 0h9M15 4.5v5M9 14.5v5',
  profiles: 'M12 3 3.5 7.5 12 12l8.5-4.5zM3.5 12 12 16.5 20.5 12M3.5 16.5 12 21l8.5-4.5',
  schedules: 'M12 7v5l3 2M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18',
  settings: 'M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4',
  power: 'M12 3v8M6.3 6.8a8 8 0 1 0 11.4 0',
  main: 'M12 3v4M5 14a7 7 0 0 1 14 0zM8 18l-1 2m5-2v2m4-2 1 2',
  halo: 'M12 8.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7M4.5 15.5a8.3 8.3 0 0 1 0-7M19.5 15.5a8.3 8.3 0 0 0 0-7M8.5 4.5a8.3 8.3 0 0 1 7 0M8.5 19.5a8.3 8.3 0 0 0 7 0',
  both: 'M12 2.5v2M4.5 5.5 6 7m13.5-1.5L18 7M5 14a7 7 0 0 1 14 0zM3 18.5h18M7 21.5h10',
  sun: 'M12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8M12 2.5v2m0 15v2M2.5 12h2m15 0h2M5.3 5.3l1.4 1.4m10.6 10.6 1.4 1.4m0-13.4-1.4 1.4M6.7 17.3l-1.4 1.4',
  moon: 'M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5',
  work: 'M4 8h16v11H4zM9 8V5h6v3M4 13h16M12 12v2',
  color:
    'M12 3a9 9 0 1 0 0 18c1.5 0 2-1 1.5-2.2-.7-1.7.3-2.8 2-2.8H18a3 3 0 0 0 3-3c0-5.5-4-10-9-10M7.5 12v.01M9.5 7.5v.01M14.5 7.5v.01',
  star: 'm12 3.5 2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9L3.5 9.7l5.9-.8z',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  remove: 'M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v5m4-5v5',
  add: 'M12 5v14M5 12h14',
  skip: 'M5 5l9 7-9 7zM18 5v14',
  back: 'm9 5 7 7-7 7',
};
export type IconName = keyof typeof paths;

export const Icon = ({ name }: { name: IconName }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d={paths[name]} />
  </svg>
);

/** The sign that a profile carries. An unknown one is shown as the usual sun. */
export const profileIcons = { sun: 'שמש', moon: 'ירח', work: 'עבודה', color: 'צבע' };
export const profileIcon = (name: string): IconName => (Object.hasOwn(profileIcons, name) ? (name as IconName) : 'sun');
