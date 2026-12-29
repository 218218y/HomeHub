// The first screen of every application, as the development servers show it.
// Each entry: application, path, the key and value of its saved theme, its background, and other saved choices.
export const screens = [
  ['hub', '/', 'camera-hub.theme', 'light', '#f5f3ee'],
  ['hub', '/manage/', 'camera-hub.theme', 'light', '#f5f3ee'],
  ['camera', '/cameras/', 'camera-hub.theme', 'light', '#f5f3ee'],
  ['camera', '/cameras/recordings/', 'camera-hub.theme', 'light', '#f5f3ee'],
  ['lighting', '/', 'homehub.theme', 'light', '#f8f4ee'],
  ['switcher', '/', 'switcher-theme', 'light', '#f3f5ed'],
  ['aircare', '/', 'aircare-theme', 'light', '#eef4f7'],
  ['climate', '/', 'climate.display-theme', 'dark', '#101c1b'],
  // Dreame opens the real vacuum unless this browser chose the demonstration; the demonstration map is measured here.
  ['dreame', '/', 'dreame.lang', 'en', '#f5f7f4', { 'dreame.mode': 'demo' }],
];
// What appears once the screen has its data.
export const readiness = {
  'hub/': '#home-apps > a',
  'hub/manage/': '#services [data-state="ready"]',
  'camera/cameras/': '#camera-grid .camera-card:not([data-catalog-pending])',
  'camera/cameras/recordings/': '#review-selection-message',
  'lighting/': '.connection[data-online="true"]',
  'switcher/': '.device',
  'aircare/': '.panel.air',
  'climate/': '.device-grid > *',
  'dreame/': '.map-canvas',
};
// What opens the other pages and panels of an application. None of these sends anything to a device.
export const views = {
  'lighting/': '.app-header-tabs button:not([aria-pressed="true"])',
  'switcher/': '.app-header-tabs button:not([aria-pressed="true"]), .devices > li:first-child .fact',
  'aircare/': '.app-header-tabs button:not([aria-pressed="true"])',
  'climate/': 'nav a:not([aria-current])',
  'dreame/': 'nav button:not([aria-current])',
};
