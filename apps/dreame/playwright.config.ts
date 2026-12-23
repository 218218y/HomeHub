import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    viewport: { width: 1440, height: 930 },
    // The dashboard opens live without a saved choice. Most specs exercise the demonstration,
    // so every page starts as a browser that chose it; live specs set 'live' themselves.
    storageState: {
      cookies: [],
      origins: [{ origin: 'http://127.0.0.1:4173', localStorage: [{ name: 'dreame.mode', value: 'demo' }] }],
    },
    launchOptions: process.env.DREAME_TEST_BROWSER ? { executablePath: process.env.DREAME_TEST_BROWSER } : undefined,
  },
  webServer: {
    command: 'npm run dev -- --port 4173',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: !process.env.CI && process.env.HOMEHUB_DREAME_ISOLATED_TEST !== '1',
  },
});
