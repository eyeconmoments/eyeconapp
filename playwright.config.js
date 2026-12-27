import { defineConfig } from '@playwright/test';
import { existsSync } from 'fs';

const LOCAL_CHROMIUM = '/opt/pw-browsers/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell';

export default defineConfig({
  testDir: './tests',
  timeout: 30000,
  use: {
    baseURL: 'http://localhost:4173',
    headless: true,
    launchOptions: {
      ...(existsSync(LOCAL_CHROMIUM) ? { executablePath: LOCAL_CHROMIUM } : {}),
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    },
  },
  webServer: [
    { command: 'npm run preview', url: 'http://localhost:4173', reuseExistingServer: true, timeout: 30000 },
    { command: 'npx vite preview --config vite.gallery.config.js', url: 'http://localhost:4174/gallery.html', reuseExistingServer: true, timeout: 30000 },
  ],
});
