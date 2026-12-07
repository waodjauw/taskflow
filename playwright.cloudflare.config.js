// 用 `wrangler pages dev` 在本地模拟 Cloudflare Pages（静态文件 + functions/），
// 后端连本地 mock 的 DeepSeek（scripts/mock-deepseek.js），端到端测三个 AI 功能。
//   npm run test:e2e:cf
import { defineConfig, devices } from '@playwright/test'

const MOCK_PORT = 19877
const PORT = 18790

export default defineConfig({
  testDir: './e2e-cloudflare',
  timeout: 30000,
  workers: 1, // 测试会改 mock 的全局状态（比如"下一次流式请求断流"），串行跑
  use: {
    baseURL: `http://127.0.0.1:${PORT}/`,
    headless: true,
    // 没装 Playwright 对应版本的浏览器时，可以用 PW_CHROMIUM_PATH 指向本机已有的 Chromium
    launchOptions: { executablePath: process.env.PW_CHROMIUM_PATH || undefined },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'node scripts/mock-deepseek.js',
      env: { MOCK_PORT: String(MOCK_PORT) },
      url: `http://127.0.0.1:${MOCK_PORT}/__mock/stats`,
    },
    {
      command:
        `npm run build && npx wrangler pages dev dist --port ${PORT} --ip 127.0.0.1 --persist-to .wrangler/e2e-state` +
        ` --binding DEEPSEEK_API_KEY=mock-key` +
        ` --binding DEEPSEEK_API_URL=http://127.0.0.1:${MOCK_PORT}/v1/chat/completions` +
        ` --binding RATE_LIMIT_PER_HOUR=5`,
      env: { WRANGLER_SEND_METRICS: 'false' },
      url: `http://127.0.0.1:${PORT}/`,
      timeout: 120000,
    },
  ],
})
