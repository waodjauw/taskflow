// @vitest-environment node
// Cloudflare Pages Functions 的单测：直接调用导出的 onRequestPost，手工构造 context（env / data / next / waitUntil）。
import { describe, it, expect, vi, afterEach } from 'vitest'
import { onRequestPost as middleware } from '../functions/api/ai/_middleware.js'
import { onRequestPost as parseTask } from '../functions/api/ai/parse-task.js'
import { onRequestPost as breakdown } from '../functions/api/ai/breakdown.js'
import { onRequestPost as weeklyReport } from '../functions/api/ai/weekly-report.js'
import { readJsonBody, clientId, checkRateLimit } from '../functions/_lib/guard.js'

afterEach(() => vi.unstubAllGlobals())

// 内存版 KV，接口和 Workers KV 一样（get / put）
function fakeKV() {
  const store = new Map()
  return { store, get: async (k) => store.get(k) ?? null, put: async (k, v) => void store.set(k, v) }
}

function ctx({ body, env = {}, ip = '1.1.1.1', headers = {} } = {}) {
  const pending = []
  const request = new Request('http://x/api/ai/parse-task', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body ?? {}),
  })
  return {
    request,
    env: { DEEPSEEK_API_KEY: 'sk-test', ...env },
    data: {},
    next: vi.fn(async () => new Response('next')),
    waitUntil: (p) => pending.push(p),
    pending,
  }
}

const sse = (chunks) =>
  chunks.map((c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`).join('') + 'data: [DONE]\n\n'

// 一个会在发完 parts 后报错（模拟断流）或正常结束的上游流
function upstreamStream(parts, { failAtEnd = false } = {}) {
  const enc = new TextEncoder()
  return new ReadableStream({
    async pull(controller) {
      if (parts.length) return controller.enqueue(enc.encode(parts.shift()))
      if (failAtEnd) controller.error(new Error('Network connection lost.'))
      else controller.close()
    },
  })
}

const readEvents = async (res) =>
  (await res.text())
    .split('\n\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l.replace(/^data: /, '')))

describe('_middleware', () => {
  it('合法请求：解析 body 放进 context.data，计数 +1，交给下一个处理器', async () => {
    const kv = fakeKV()
    const c = ctx({ body: { text: 'hi' }, env: { RATE_LIMIT: kv } })
    const res = await middleware(c)
    await Promise.all(c.pending)
    expect(await res.text()).toBe('next')
    expect(c.data.body).toEqual({ text: 'hi' })
    expect([...kv.store.values()]).toEqual(['1'])
  })

  it('同一 IP 超过每小时上限 → 429 + 中文提示 + Retry-After；换个 IP 不受影响', async () => {
    const kv = fakeKV()
    const env = { RATE_LIMIT: kv, RATE_LIMIT_PER_HOUR: '2' }
    for (let i = 0; i < 2; i++) {
      const c = ctx({ body: { text: 'hi' }, env })
      await middleware(c)
      await Promise.all(c.pending)
    }
    const res = await middleware(ctx({ body: { text: 'hi' }, env }))
    expect(res.status).toBe(429)
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect((await res.json()).error).toMatch(/^AI 功能调用太频繁了：每个 IP 每小时最多 2 次/)

    const other = await middleware(ctx({ body: { text: 'hi' }, env, ip: '2.2.2.2' }))
    expect(await other.text()).toBe('next')
  })

  it('请求体超过上限 → 413', async () => {
    const res = await middleware(ctx({ body: { text: 'a'.repeat(2000) }, env: { MAX_BODY_BYTES: '1000' } }))
    expect(res.status).toBe(413)
    expect((await res.json()).error).toContain('请求内容太大了')
  })

  it('不是 JSON → 400', async () => {
    const res = await middleware(ctx({ body: 'not json' }))
    expect(res.status).toBe(400)
  })
})

describe('guard', () => {
  it('readJsonBody：没有 Content-Length 的流式请求体也按实际字节数拦', async () => {
    const enc = new TextEncoder()
    const req = new Request('http://x', {
      method: 'POST',
      body: new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('{"text":"' + 'a'.repeat(600)))
          c.enqueue(enc.encode('a'.repeat(600) + '"}'))
          c.close()
        },
      }),
      duplex: 'half',
    })
    expect(await readJsonBody(req, 1000)).toMatchObject({ status: 413 })
  })

  it('clientId：IPv4 原样，IPv6 按 /64 归并', () => {
    const r = (ip) => new Request('http://x', { headers: { 'CF-Connecting-IP': ip } })
    expect(clientId(r('203.0.113.9'))).toBe('203.0.113.9')
    expect(clientId(r('2001:db8:1:2:aaaa::1'))).toBe('2001:db8:1:2::/64')
    expect(clientId(r('2001:db8::1'))).toBe('2001:db8:0:0::/64')
    expect(clientId(new Request('http://x'))).toBe('unknown')
  })

  it('checkRateLimit：窗口按整点小时，下一个小时重新计数；KV 故障时放行', async () => {
    const kv = fakeKV()
    const t0 = Date.UTC(2026, 11, 8, 3, 59, 0)
    expect(await checkRateLimit({ kv, id: 'a', limit: 1, now: t0 })).toBeNull()
    expect(await checkRateLimit({ kv, id: 'a', limit: 1, now: t0 })).toEqual({ retryAfter: 60 })
    expect(await checkRateLimit({ kv, id: 'a', limit: 1, now: t0 + 60_000 })).toBeNull()

    const broken = { get: async () => { throw new Error('KV down') }, put: async () => {} }
    expect(await checkRateLimit({ kv: broken, id: 'a', limit: 1 })).toBeNull()
    expect(await checkRateLimit({ kv: undefined, id: 'a', limit: 1 })).toBeNull()
  })
})

describe('parse-task / breakdown', () => {
  it('parse-task 返回 JSON，env.DEEPSEEK_API_URL 能覆盖上游地址', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"title":"t"}' } }] })))
    vi.stubGlobal('fetch', fetch)
    const res = await parseTask({ env: { DEEPSEEK_API_KEY: 'k', DEEPSEEK_API_URL: 'http://mock/v1' }, data: { body: { text: 'x' } } })
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8')
    expect(await res.json()).toEqual({ title: 't' })
    expect(fetch.mock.calls[0][0]).toBe('http://mock/v1')
  })

  it('breakdown 缺 goal → 400', async () => {
    const res = await breakdown({ env: { DEEPSEEK_API_KEY: 'k' }, data: { body: {} } })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: '缺少目标描述' })
  })
})

describe('weekly-report (SSE)', () => {
  it('把 DeepSeek 的流转成 {chunk}… {done:true}', async () => {
    const raw = sse(['## 周报\n', '完成 3 个'])
    vi.stubGlobal('fetch', vi.fn(async () => new Response(upstreamStream([raw.slice(0, 13), raw.slice(13)]))))
    const c = ctx()
    const res = weeklyReport({ ...c, data: { body: { tasks: [{ title: 'a' }], stats: { total: 1 } } } })
    expect(res.headers.get('Content-Type')).toBe('text/event-stream')
    expect(await readEvents(res)).toEqual([{ chunk: '## 周报\n' }, { chunk: '完成 3 个' }, { done: true }])
    const sent = JSON.parse(globalThis.fetch.mock.calls[0][1].body)
    expect(sent).toMatchObject({ stream: true, max_tokens: 2048 })
  })

  it('上游中途断流 → 发 error 事件（消息含 "AI"，前端据此重试）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(upstreamStream([sse(['第一段'])], { failAtEnd: true }))))
    const events = await readEvents(weeklyReport({ ...ctx(), data: { body: {} } }))
    expect(events[0]).toEqual({ chunk: '第一段' })
    expect(events.at(-1)).toEqual({ error: 'AI 生成中断: Network connection lost.' })
  })

  it('上游直接报错（如 401）→ 200 + error 事件，和 Express 版一致', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Authentication Fails' } }), { status: 401 })))
    expect(await readEvents(weeklyReport({ ...ctx(), data: { body: {} } }))).toEqual([{ error: 'AI 生成中断: Authentication Fails' }])
  })

  it('请求里带了 lastCharCount（旧版前端）也照样从头完整输出，不跳字', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(upstreamStream([sse(['abc', 'defg'])]))))
    const events = await readEvents(weeklyReport({ ...ctx(), data: { body: { lastCharCount: 5 } } }))
    expect(events).toEqual([{ chunk: 'abc' }, { chunk: 'defg' }, { done: true }])
  })

  it('浏览器断开 → 取消对 DeepSeek 的请求（不再浪费 token）', async () => {
    let upstreamSignal
    let upstreamCancelled = false
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      upstreamSignal = init.signal
      const enc = new TextEncoder()
      return new Response(new ReadableStream({
        async pull(c) {
          await new Promise((r) => setTimeout(r, 5))
          c.enqueue(enc.encode(sse(['x']).split('data: [DONE]')[0]))
        },
        cancel() { upstreamCancelled = true },
      }))
    }))
    const c = ctx()
    const res = weeklyReport({ ...c, data: { body: {} } })
    const reader = res.body.getReader()
    await reader.read()
    await reader.cancel()
    await Promise.all(c.pending)
    expect(upstreamSignal.aborted).toBe(true)
    expect(upstreamCancelled).toBe(true)
  })
})
