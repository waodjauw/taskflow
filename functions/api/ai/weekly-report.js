// POST /api/ai/weekly-report — SSE 流式 Markdown 周报
//
// Workers 里没有 Express 的 res.write()，流式响应的写法是：
//   1. new TransformStream() 得到一根"管子"：readable 一头、writable 一头；
//   2. 立刻 return new Response(readable)，浏览器开始收；
//   3. 后台（waitUntil）边读 DeepSeek 的流，边把转换后的事件写进 writable。
// 事件格式和 Express 版完全一样：data: {"chunk"} / data: {"done":true} / data: {"error"}
import {
  weeklyReportInput,
  weeklyReportMessages,
  callDeepSeek,
  createDeltaParser,
  sseEvent,
  streamErrorMessage,
} from "../../../shared/ai.js";
import { deepseekConfig } from "../../_lib/guard.js";

export function onRequestPost(context) {
  const { env, data } = context;
  const { tasks, stats, lastCharCount } = weeklyReportInput(data.body);

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const upstreamAbort = new AbortController();
  let clientGone = false;

  async function send(event) {
    try {
      await writer.write(encoder.encode(sseEvent(event)));
    } catch (e) {
      // 写失败 = 浏览器已经断开（关了弹窗 / 断网）：停止向 DeepSeek 拉流，省 token
      clientGone = true;
      upstreamAbort.abort();
      throw e;
    }
  }

  async function pump() {
    let reader;
    try {
      const { apiKey, url } = deepseekConfig(env);
      if (!apiKey) throw new Error("服务端未配置 DEEPSEEK_API_KEY");
      const upstream = await callDeepSeek({
        apiKey,
        url,
        messages: weeklyReportMessages(tasks, stats),
        max_tokens: 2048,
        stream: true,
        signal: upstreamAbort.signal,
      });

      const parser = createDeltaParser({ skipChars: lastCharCount });
      reader = upstream.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const chunk of parser.push(value)) await send({ chunk });
      }
      for (const chunk of parser.flush()) await send({ chunk });
      await send({ done: true });
    } catch (e) {
      // DeepSeek 报错或中途断流：和 Express 版一样发一条 error 事件，前端据此重试
      if (!clientGone) {
        console.error("weekly-report stream error:", e.message);
        await send({ error: streamErrorMessage(e) }).catch(() => {});
      }
    } finally {
      // 不管成功、失败还是浏览器先断开，都把上游连接释放掉
      upstreamAbort.abort();
      reader?.cancel().catch(() => {});
      await writer.close().catch(() => {});
    }
  }

  context.waitUntil(pump());

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    },
  });
}
