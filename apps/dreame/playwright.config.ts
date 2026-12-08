import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  use: {
    baseURL: 'http://127.0.0.1:4173', viewport: { width: 1440, height: 930 },
    launchOptions: process.env.DREAME_TEST_BROWSER ? { executablePath: process.env.DREAME_TEST_BROWSER } : undefined,
  },
  webServer: {
    command: 'npm run dev -- --port 4173',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: !process.env.CI && process.env.HOMEHUB_DREAME_ISOLATED_TEST !== '1',
  },
});
