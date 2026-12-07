import { test, expect } from '@playwright/test'

const MOCK = 'http://127.0.0.1:19877'
const LIMIT = 5 // 和 playwright.cloudflare.config.js 里的 RATE_LIMIT_PER_HOUR 一致

// 本地 wrangler 会透传 CF-Connecting-IP（线上由 Cloudflare 填真实 IP，客户端改不了）。
// 每个用例用一个随机 IP，限流计数互不干扰。
const randomIp = () => `10.${(Math.random() * 255) | 0}.${(Math.random() * 255) | 0}.${(Math.random() * 255) | 0}`

test.beforeEach(async ({ page, request }) => {
  await request.post(`${MOCK}/__mock/reset`)
  await page.setExtraHTTPHeaders({ 'CF-Connecting-IP': randomIp() })
  await page.goto('/')
  // 不用 networkidle：index.html 引了 Google Fonts，网络不好时会一直等
  await expect(page.locator('.task-card').first()).toBeVisible()
})

const mockStats = async (request) => (await request.get(`${MOCK}/__mock/stats`)).json()

test('自然语言创建任务：AI 解析后自动填表', async ({ page }) => {
  await page.click('button:has-text("新建任务")')
  await page.fill('textarea[placeholder*="AI 将自动填充"]', '周五前交周报，很重要')
  await page.click('button:has-text("AI 解析")')
  await expect(page.locator('input[placeholder*="任务标题"]')).toHaveValue('周五前交周报')
})

test('AI 拆解：返回 3 个子任务', async ({ page, request }) => {
  await page.click('button:has-text("AI 拆解")')
  await page.fill('textarea[placeholder*="技术分享"]', '拿到前端实习 offer')
  await page.click('button:has-text("开始拆解")')
  await expect(page.locator('.breakdown-item')).toHaveCount(3)
  await expect(page.locator('.breakdown-item input[type="text"]').first()).toHaveValue('整理简历')
  // existingTasks（已有任务标题）被带进了 prompt
  const { last } = await mockStats(request)
  expect(last.body.messages[1].content).toContain('请避免重复')
})

test('AI 周报：SSE 流式输出，结束后出现操作按钮', async ({ page }) => {
  await page.click('button:has-text("AI 周报")')
  const report = page.locator('.report-content')
  await expect(report).toContainText('本周总结')
  await expect(page.locator('.modal-footer button:has-text("复制")')).toBeVisible()
  await expect(report).toContainText('先处理逾期任务，再推进进行中的事项。')
})

test('AI 周报：上游中途断流 → 清空并提示"正在重新生成"，最终只显示重新生成的那一篇', async ({ page, request }) => {
  // 第 1 次流发 3 块后掐断；每次生成的标题不同（真实模型重新生成也不会逐字相同）
  await request.post(`${MOCK}/__mock/config`, { data: { failStreams: 1, failAfterChunks: 3, varyText: true } })
  const bodies = []
  page.on('request', (r) => r.url().endsWith('/api/ai/weekly-report') && bodies.push(r.postData()))

  await page.click('button:has-text("AI 周报")')
  const report = page.locator('.report-content')
  await expect(report).toContainText('连接中断，正在重新生成')
  await expect(page.locator('.modal-footer button:has-text("复制")')).toBeVisible({ timeout: 15000 })

  const text = await report.innerText()
  expect(text).toContain('本周总结（第 2 次生成）')
  expect(text).not.toContain('第 1 次生成') // 第一次的半截已经清掉，没有拼进来
  expect(text.match(/本周总结/g)).toHaveLength(1)
  expect(text.match(/已完成 3 个/g)).toHaveLength(1)
  expect(text).toContain('先处理逾期任务，再推进进行中的事项。')
  expect((await mockStats(request)).streams).toBe(2) // 第一次断了，第二次完整
  // 两次请求体一样：重连就是从头重新生成，不带 lastCharCount
  expect(bodies).toHaveLength(2)
  expect(bodies[1]).toBe(bodies[0])
  expect(JSON.parse(bodies[0])).not.toHaveProperty('lastCharCount')
})

test('AI 周报：关掉弹窗会中止请求，马上重新打开只显示新的一篇', async ({ page, request }) => {
  // 放慢输出（7 块 × 300ms），保证关弹窗时第一篇还没生成完
  await request.post(`${MOCK}/__mock/config`, { data: { varyText: true, chunkDelayMs: 300 } })
  const aborted = []
  page.on('requestfailed', (r) => r.url().endsWith('/api/ai/weekly-report') && aborted.push(r.failure()?.errorText))

  await page.click('button:has-text("AI 周报")')
  const report = page.locator('.report-content')
  await expect(report).toContainText('第 1 次生成') // 第一篇还在流式输出中
  await page.locator('.modal-close:visible').click()
  await expect.poll(() => aborted.length).toBe(1) // 浏览器侧的请求被 abort 了

  await page.click('button:has-text("AI 周报")')
  await expect(page.locator('.modal-footer button:has-text("复制")')).toBeVisible({ timeout: 15000 })
  const text = await report.innerText()
  expect(text).toContain('本周总结（第 2 次生成）')
  expect(text).not.toContain('第 1 次生成')
  expect(text.match(/先处理逾期任务/g)).toHaveLength(1)
})

test(`限流：同一 IP 第 ${LIMIT + 1} 次起返回 429，界面显示中文提示`, async ({ page, request }) => {
  // 先用掉额度（从页面里发请求，带同一个 IP 头）
  const statuses = await page.evaluate(async (n) => {
    const out = []
    for (let i = 0; i < n; i++) {
      const r = await fetch('/api/ai/parse-task', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '测试' }) })
      out.push(r.status)
    }
    return out
  }, LIMIT)
  expect(statuses).toEqual(Array(LIMIT).fill(200))
  const before = (await mockStats(request)).requests

  // 自然语言创建
  await page.click('button:has-text("新建任务")')
  await page.fill('textarea[placeholder*="AI 将自动填充"]', '再来一次')
  await page.click('button:has-text("AI 解析")')
  await expect(page.locator('.ai-parse-section')).toContainText('AI 功能调用太频繁了')

  // 周报（SSE 接口在建立流之前就返回 429 JSON，前端显示原因、不重试）
  await page.goto('/')
  await page.click('button:has-text("AI 周报")')
  await expect(page.locator('.modal-body:visible')).toContainText('AI 功能调用太频繁了')

  expect((await mockStats(request)).requests).toBe(before) // 被拦的请求没有打到 DeepSeek
})

test('请求体过大 → 413 中文提示', async ({ page }) => {
  const res = await page.evaluate(async () => {
    const r = await fetch('/api/ai/parse-task', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'a'.repeat(200 * 1024) }) })
    return { status: r.status, body: await r.json() }
  })
  expect(res.status).toBe(413)
  expect(res.body.error).toContain('请求内容太大了')
})
