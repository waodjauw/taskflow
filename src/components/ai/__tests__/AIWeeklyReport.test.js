import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import AIWeeklyReport from '../AIWeeklyReport.vue'

// 每次 fetch 返回一条可以手动推数据的 SSE 流；不响应 abort，
// 用来模拟"abort 之前已经在路上的数据"——组件必须自己保证旧流的数据写不进新内容
function setupFetch() {
  const streams = []
  const fetch = vi.fn(async (_url, init) => {
    const enc = new TextEncoder()
    let ctrl
    const response = new Response(new ReadableStream({ start(c) { ctrl = c } }), { headers: { 'Content-Type': 'text/event-stream' } })
    streams.push({ signal: init.signal, push: (ev) => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`)) })
    return response
  })
  vi.stubGlobal('fetch', fetch)
  return { fetch, streams }
}

const reportText = (w) => w.find('.report-content').text()

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
})
afterEach(() => vi.unstubAllGlobals())

describe('AIWeeklyReport', () => {
  it('关掉弹窗会中止请求；快速关掉再打开，旧流的数据不会写进新周报', async () => {
    const { fetch, streams } = setupFetch()
    const w = mount(AIWeeklyReport, { props: { modelValue: false }, global: { stubs: { teleport: true } } })

    await w.setProps({ modelValue: true })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    streams[0].push({ chunk: '旧周报开头' })
    await vi.waitFor(() => expect(reportText(w)).toContain('旧周报开头'))

    // 关掉 → 第一条请求被 abort
    await w.setProps({ modelValue: false })
    expect(streams[0].signal.aborted).toBe(true)

    // 马上重新打开 → 新请求；旧流还在往外吐数据
    await w.setProps({ modelValue: true })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    streams[1].push({ chunk: '新周报' })
    streams[0].push({ chunk: '旧周报后半段' })
    streams[0].push({ done: true })
    streams[1].push({ chunk: '完整内容' })
    streams[1].push({ done: true })

    await vi.waitFor(() => expect(w.find('.modal-footer').exists()).toBe(true))
    expect(reportText(w)).toBe('新周报完整内容')
    w.unmount()
  })

  it('断流重连：清空已显示的内容并提示"连接中断，正在重新生成"，再显示新生成的完整周报', async () => {
    vi.useFakeTimers()
    try {
      const { fetch, streams } = setupFetch()
      const w = mount(AIWeeklyReport, { props: { modelValue: false }, global: { stubs: { teleport: true } } })
      await w.setProps({ modelValue: true })
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
      streams[0].push({ chunk: '第一次生成的半截' })
      await vi.waitFor(() => expect(reportText(w)).toContain('第一次生成的半截'))

      streams[0].push({ error: 'AI 生成中断: Network connection lost.' })
      await vi.waitFor(() => expect(reportText(w)).toContain('连接中断，正在重新生成'))
      expect(reportText(w)).not.toContain('第一次生成的半截')

      await vi.advanceTimersByTimeAsync(1000) // 第 1 次重试等 1 秒
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
      streams[1].push({ chunk: '第二次生成的完整周报' })
      streams[1].push({ done: true })
      await vi.waitFor(() => expect(w.find('.modal-footer').exists()).toBe(true))
      expect(reportText(w)).toBe('第二次生成的完整周报')
      w.unmount()
    } finally {
      vi.useRealTimers()
    }
  })
})
