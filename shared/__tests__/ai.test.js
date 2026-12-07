// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  systemPrompt,
  extractJSON,
  createDeltaParser,
  runJSONEndpoint,
  weeklyReportInput,
  weeklyReportMessages,
} from '../ai.js'

const enc = (s) => new TextEncoder().encode(s)
const delta = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`

afterEach(() => vi.unstubAllGlobals())

describe('systemPrompt', () => {
  it('按北京时间取日期（UTC 16:30 已经是北京时间第二天）', () => {
    expect(systemPrompt(new Date('2026-12-07T16:30:00Z'))).toContain('当前日期是 2026/12/8')
  })
})

describe('extractJSON', () => {
  it('从说明文字里抠出对象 / 数组', () => {
    expect(extractJSON('好的：\n{"a":1}\n以上', 'object')).toEqual({ a: 1 })
    expect(extractJSON('```json\n[{"t":1}]\n```', 'array')).toEqual([{ t: 1 }])
  })
  it('没有 JSON 时报中文错误', () => {
    expect(() => extractJSON('抱歉', 'object')).toThrow('无法解析 AI 返回的 JSON')
  })
})

describe('createDeltaParser', () => {
  it('能拼回被网络切成两半的行，忽略 [DONE] 和坏行', () => {
    const p = createDeltaParser()
    const all = delta('你好') + 'data: {broken\n\n' + delta('世界') + 'data: [DONE]\n\n'
    const out = []
    for (let i = 0; i < all.length; i += 7) out.push(...p.push(enc(all.slice(i, i + 7))))
    out.push(...p.flush())
    expect(out.join('')).toBe('你好世界')
  })

  it('一个汉字的 UTF-8 字节被切开也不会乱码', () => {
    const p = createDeltaParser()
    const bytes = enc(delta('周报'))
    const out = [...p.push(bytes.slice(0, 40)), ...p.push(bytes.slice(40)), ...p.flush()]
    expect(out.join('')).toBe('周报')
  })

  it('最后一行没有换行符也能解析出来', () => {
    const p = createDeltaParser()
    expect([...p.push(enc(delta('a').trim())), ...p.flush()]).toEqual(['a'])
  })

  it('skipChars：重连时跳过前端已经收到的字数', () => {
    const p = createDeltaParser({ skipChars: 4 })
    const out = [...p.push(enc(delta('abc') + delta('defg') + delta('h'))), ...p.flush()]
    expect(out).toEqual(['efg', 'h'])
  })
})

describe('weeklyReportInput', () => {
  it('清洗输入', () => {
    expect(weeklyReportInput({ tasks: 'x', stats: null, lastCharCount: '12.7' })).toEqual({ tasks: [], stats: {}, lastCharCount: 12 })
    expect(weeklyReportInput({ lastCharCount: -3 }).lastCharCount).toBe(0)
  })
  it('prompt 里带任务状态', () => {
    const now = new Date('2026-12-08T00:00:00Z')
    const [, user] = weeklyReportMessages(
      [{ title: '已完成', done: true, progress: 100 }, { title: '逾期', deadline: '2026-12-01T00:00', cat: 'work' }, { title: '没截止' }],
      { total: 3, done: 1, rate: 33, overdue: 1 },
      now,
    )
    expect(user.content).toContain('- ✓ 已完成 (100%)')
    expect(user.content).toContain('- ⚠ 逾期 (0%) work')
    expect(user.content).toContain('- ○ 没截止 (0%)')
    expect(user.content).toContain('完成率: 33%')
  })
})

describe('runJSONEndpoint', () => {
  const okFetch = (content) => vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content } }] })))

  it('缺字段返回 400，不调用 DeepSeek', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    expect(await runJSONEndpoint('parse-task', {}, { apiKey: 'k' })).toEqual({ status: 400, body: { error: '缺少文本输入' } })
    expect(await runJSONEndpoint('breakdown', { goal: '  ' }, { apiKey: 'k' })).toEqual({ status: 400, body: { error: '缺少目标描述' } })
    expect((await runJSONEndpoint('parse-task', { text: 'a'.repeat(2001) }, { apiKey: 'k' })).status).toBe(400)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('parse-task：调用 DeepSeek 并返回对象', async () => {
    const fetch = okFetch('结果：{"title":"交周报","priority":"high"}')
    vi.stubGlobal('fetch', fetch)
    const r = await runJSONEndpoint('parse-task', { text: '周五交周报' }, { apiKey: 'sk-test', url: 'http://mock/v1' })
    expect(r).toEqual({ status: 200, body: { title: '交周报', priority: 'high' } })
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('http://mock/v1')
    expect(init.headers.Authorization).toBe('Bearer sk-test')
    const sent = JSON.parse(init.body)
    expect(sent).toMatchObject({ model: 'deepseek-chat', max_tokens: 512, stream: false })
    expect(sent.messages[1].content).toContain('描述：周五交周报')
  })

  it('breakdown：existingTasks 写进 prompt，返回数组', async () => {
    const fetch = okFetch('[{"title":"a"}]')
    vi.stubGlobal('fetch', fetch)
    const r = await runJSONEndpoint('breakdown', { goal: '找实习', existingTasks: ['写简历', '刷题'] }, { apiKey: 'k' })
    expect(r).toEqual({ status: 200, body: [{ title: 'a' }] })
    expect(JSON.parse(fetch.mock.calls[0][1].body).messages[1].content).toContain('请避免重复：写简历、刷题')
  })

  it('DeepSeek 报错 → 500 + 中文前缀（和 Express 版一致）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Insufficient Balance' } }), { status: 402 })))
    expect(await runJSONEndpoint('parse-task', { text: 'x' }, { apiKey: 'k' })).toEqual({
      status: 500,
      body: { error: 'AI 解析失败: Insufficient Balance' },
    })
  })

  it('没配 key → 500，不发请求', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const r = await runJSONEndpoint('breakdown', { goal: 'x' }, {})
    expect(r).toEqual({ status: 500, body: { error: 'AI 拆解失败: 服务端未配置 DEEPSEEK_API_KEY' } })
    expect(fetch).not.toHaveBeenCalled()
  })
})
