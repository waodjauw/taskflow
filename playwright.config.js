import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  timeout: 30000,
  retries: 1,
  use: {
    baseURL: 'http://localhost:5173/test/',
    headless: true,
    // 没装 Playwright 对应版本的浏览器时，可以用 PW_CHROMIUM_PATH 指向本机已有的 Chromium
    launchOptions: { executablePath: process.env.PW_CHROMIUM_PATH || undefined },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:5173/test/',
    reuseExistingServer: true,
    timeout: 30000,
  },
})
