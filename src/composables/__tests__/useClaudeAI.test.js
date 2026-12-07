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

// 重连后模型重新生成的是另一篇（措辞、长度都可能不同），用一份不同的文本模拟
const REPORT_V2 = ['## 本周周报\n', '共完成 3 项任务。', '下周重点：面试准备。']
const serverEvents = (pieces = REPORT) => [...pieces.map((chunk) => ({ chunk })), { done: true }]

// 模拟界面：onChunk 往 text 里追加，onRetry 清空（AIWeeklyReport.vue 的做法）
function run() {
  const { streamWeeklyReport } = useClaudeAI()
  const retries = []
  return new Promise((resolve) => {
    let text = ''
    streamWeeklyReport([{ title: 'a' }], { total: 1 }, {
      onChunk: (c) => { text += c },
      onRetry: (n) => { retries.push(n); text = '' },
      onDone: () => resolve({ status: 'done', text, retries }),
      onError: (msg) => resolve({ status: 'error', msg, text, retries }),
    })
  })
}

// 一个可以手动推数据的 SSE 响应，用来模拟"还在流式输出中"的请求
function manualSSE() {
  const enc = new TextEncoder()
  let ctrl
  const response = new Response(new ReadableStream({ start(c) { ctrl = c } }), { headers: { 'Content-Type': 'text/event-stream' } })
  return { response, push: (ev) => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`)) }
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
    const fetch = vi.fn(async () => sseResponse(serverEvents()))
    vi.stubGlobal('fetch', fetch)
    expect(await finish(run())).toEqual({ status: 'done', text: REPORT.join(''), retries: [] })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('中途收到 error 事件 → 先 onRetry 让界面清空，再从头完整重新生成，不和旧内容拼接', async () => {
    const fetch = vi.fn()
      .mockImplementationOnce(async () => sseResponse([{ chunk: REPORT[0] }, { chunk: REPORT[1] }, { error: 'AI 生成中断: Network connection lost.' }]))
      .mockImplementation(async () => sseResponse(serverEvents(REPORT_V2)))
    vi.stubGlobal('fetch', fetch)
    // 最终内容完全是第二次生成的那篇，第一次的半截已经被清掉
    expect(await finish(run())).toEqual({ status: 'done', text: REPORT_V2.join(''), retries: [1] })
    expect(fetch).toHaveBeenCalledTimes(2)
    // 两次请求体完全一样：不再带 lastCharCount，服务端也不跳字
    expect(fetch.mock.calls[1][1].body).toBe(fetch.mock.calls[0][1].body)
    expect(JSON.parse(fetch.mock.calls[1][1].body)).not.toHaveProperty('lastCharCount')
  })

  it('连接直接断开（读流报错）→ 同样清空后重新生成', async () => {
    const fetch = vi.fn()
      .mockImplementationOnce(async () => sseResponse(serverEvents(), { breakAfter: 1 }))
      .mockImplementation(async () => sseResponse(serverEvents(REPORT_V2)))
    vi.stubGlobal('fetch', fetch)
    expect(await finish(run())).toEqual({ status: 'done', text: REPORT_V2.join(''), retries: [1] })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('一直失败 → 最多重试 2 次后报错', async () => {
    const fetch = vi.fn(async () => { throw new TypeError('Failed to fetch') })
    vi.stubGlobal('fetch', fetch)
    expect(await finish(run())).toMatchObject({ status: 'error', msg: 'Failed to fetch', retries: [1, 2] })
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('cancel()：中止 fetch（signal.aborted），之后旧流再来的数据不再回调', async () => {
    const stream = manualSSE()
    let signal
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => { signal = init.signal; return stream.response }))
    const onChunk = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()
    const cancel = useClaudeAI().streamWeeklyReport([], {}, { onChunk, onDone, onError })

    stream.push({ chunk: '旧的第一段' })
    await vi.waitFor(() => expect(onChunk).toHaveBeenCalledWith('旧的第一段'))
    cancel()
    expect(signal.aborted).toBe(true)

    // 模拟 abort 之前已经在路上的数据：照样到达，但不能再写进界面
    stream.push({ chunk: '旧的第二段' })
    stream.push({ done: true })
    await vi.runAllTimersAsync()
    expect(onChunk).toHaveBeenCalledTimes(1)
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('cancel() 发生在等待重试期间 → 取消重试，不再发请求', async () => {
    const fetch = vi.fn(async () => { throw new TypeError('Failed to fetch') })
    vi.stubGlobal('fetch', fetch)
    const onRetry = vi.fn()
    const onError = vi.fn()
    const cancel = useClaudeAI().streamWeeklyReport([], {}, { onRetry, onError })
    await vi.waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1))
    cancel()
    await vi.runAllTimersAsync()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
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
