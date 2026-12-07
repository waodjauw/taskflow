import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useClaudeAI } from '../useClaudeAI.js'

// 模拟后端（Express / Pages Functions 行为一致）：返回 SSE 事件；可以在中途发 error 事件，或直接断开连接
const REPORT = ['## 周报\n', '本周完成 3 个任务，', '下周继续。']

function sseResponse(events, { breakAfter } = {}) {
  const enc = new TextEncoder()
  let i = 0
  return new Response(new ReadableStream({
    pull(c) {
      if (breakAfter !== undefined && i === breakAfter) return c.error(new TypeError('network error'))
      if (i >= events.length) return c.close()
      c.enqueue(enc.encode(`data: ${JSON.stringify(events[i++])}\n\n`))
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } })
}

// 服务端按 lastCharCount 跳过已发过的字（shared/ai.js 的 createDeltaParser 做的事）
function serverEvents(lastCharCount) {
  let skip = lastCharCount
  const out = []
  for (const piece of REPORT) {
    const cut = Math.min(skip, piece.length)
    skip -= cut
    if (piece.slice(cut)) out.push({ chunk: piece.slice(cut) })
  }
  return [...out, { done: true }]
}

function run() {
  const { streamWeeklyReport } = useClaudeAI()
  return new Promise((resolve) => {
    let text = ''
    streamWeeklyReport([{ title: 'a' }], { total: 1 }, {
      onChunk: (c) => { text += c },
      onDone: () => resolve({ status: 'done', text }),
      onError: (msg) => resolve({ status: 'error', msg, text }),
    })
  })
}

async function finish(promise) {
  await vi.runAllTimersAsync()
  return promise
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('streamWeeklyReport', () => {
  it('正常流：逐块回调，收到 done 结束', async () => {
    const fetch = vi.fn(async () => sseResponse(serverEvents(0)))
    vi.stubGlobal('fetch', fetch)
    expect(await finish(run())).toEqual({ status: 'done', text: REPORT.join('') })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('中途收到 error 事件 → 带 lastCharCount 重连，拼出完整且不重复的周报', async () => {
    const fetch = vi.fn()
      .mockImplementationOnce(async () => sseResponse([{ chunk: REPORT[0] }, { chunk: REPORT[1] }, { error: 'AI 生成中断: Network connection lost.' }]))
      .mockImplementation(async (_url, init) => sseResponse(serverEvents(JSON.parse(init.body).lastCharCount)))
    vi.stubGlobal('fetch', fetch)
    expect(await finish(run())).toEqual({ status: 'done', text: REPORT.join('') })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetch.mock.calls[1][1].body).lastCharCount).toBe(REPORT[0].length + REPORT[1].length)
  })

  it('连接直接断开（读流报错）→ 同样重连', async () => {
    const fetch = vi.fn()
      .mockImplementationOnce(async () => sseResponse(serverEvents(0), { breakAfter: 1 }))
      .mockImplementation(async (_url, init) => sseResponse(serverEvents(JSON.parse(init.body).lastCharCount)))
    vi.stubGlobal('fetch', fetch)
    expect(await finish(run())).toEqual({ status: 'done', text: REPORT.join('') })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('一直失败 → 最多重试 2 次后报错', async () => {
    const fetch = vi.fn(async () => { throw new TypeError('Failed to fetch') })
    vi.stubGlobal('fetch', fetch)
    expect(await finish(run())).toMatchObject({ status: 'error', msg: 'Failed to fetch' })
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('429 限流 → 直接显示服务端的中文提示，不重试', async () => {
    const msg = 'AI 功能调用太频繁了：每个 IP 每小时最多 20 次，请 12 分钟后再试'
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: msg }), { status: 429, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetch)
    expect(await finish(run())).toMatchObject({ status: 'error', msg })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('静态托管没有后端（GitHub Pages 返回 404 HTML）→ 提示"请求失败"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>404</html>', { status: 404 })))
    expect(await finish(run())).toMatchObject({ status: 'error', msg: '请求失败' })
  })
})

describe('parseNaturalLanguage / breakdownGoal', () => {
  it('429 时把服务端的中文提示抛出来', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'AI 功能调用太频繁了' }), { status: 429 })))
    const { parseNaturalLanguage, breakdownGoal } = useClaudeAI()
    await expect(parseNaturalLanguage('x')).rejects.toThrow('AI 功能调用太频繁了')
    await expect(breakdownGoal('x')).rejects.toThrow('AI 功能调用太频繁了')
  })
})
