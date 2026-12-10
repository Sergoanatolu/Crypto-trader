import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests/browser', timeout: 45000, workers: 1,
  use: { baseURL: 'http://127.0.0.1:5173/Crypto-trader/', browserName: 'chromium', channel: process.platform === 'win32' ? 'chrome' : undefined, viewport: { width: 1440, height: 950 }, screenshot: 'only-on-failure' },
  webServer: { command: 'npm run dev -- --host 127.0.0.1', url: 'http://127.0.0.1:5173/Crypto-trader/', reuseExistingServer: true },
})
