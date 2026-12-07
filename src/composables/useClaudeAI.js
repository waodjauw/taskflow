export function useClaudeAI() {
  const BASE = "/api/ai";

  async function parseNaturalLanguage(text) {
    const res = await fetch(`${BASE}/parse-task`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "请求失败" }));
      throw new Error(err.error || "AI 解析失败");
    }
    return res.json();
  }

  async function breakdownGoal(goal, existingTasks = []) {
    const res = await fetch(`${BASE}/breakdown`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ goal, existingTasks }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "请求失败" }));
      throw new Error(err.error || "AI 拆解失败");
    }
    return res.json();
  }

  // SSE 流式周报。返回 cancel()：中止当前请求、取消还没触发的重试，之后不会再回调任何 onXxx。
  //
  // 断流重连：服务端没法"接着上次写"——重新请求就是让模型重新生成一篇，和上一篇不是同一段文字，
  // 所以不能把新内容接在旧内容后面。重连前先调 onRetry 让界面清空已显示的内容，再从头完整生成一遍。
  function streamWeeklyReport(tasks, stats, { onChunk, onDone, onError, onRetry }) {
    const MAX_RETRIES = 2;
    let cancelled = false;
    let retries = 0;
    let controller = null; // 当前这次请求的 AbortController
    let retryTimer = null;

    async function readStream(response) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (cancelled) return; // 已取消：这条流里剩下的数据一律丢掉，不能再写进界面
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6);

          if (data === "[DONE]") {
            onDone?.();
            return;
          }

          let parsed;
          try {
            parsed = JSON.parse(data);
          } catch {
            continue; // 跳过解析不了的行
          }
          if (parsed.error) throw new Error(parsed.error); // 服务端报"AI 生成中断"→ 走重试
          if (parsed.chunk) onChunk?.(parsed.chunk);
          if (parsed.done) {
            onDone?.();
            return;
          }
        }
      }
    }

    async function connect() {
      controller = new AbortController();
      try {
        const response = await fetch(`${BASE}/weekly-report`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tasks, stats }),
          signal: controller.signal,
        });
        if (cancelled) return;
        if (!response.ok) {
          // 显示服务端给的中文原因（如 429 限流）；4xx 是请求本身的问题，重试也没用
          const err = await response.json().catch(() => ({}));
          const e = new Error(err.error || "请求失败");
          e.noRetry = response.status >= 400 && response.status < 500;
          throw e;
        }
        await readStream(response);
      } catch (e) {
        if (cancelled) return; // 主动取消（abort 也会走到这里），不算出错
        if (!e.noRetry && retries < MAX_RETRIES) {
          retries++;
          onRetry?.(retries); // 界面清空旧内容、提示"连接中断，正在重新生成"
          retryTimer = setTimeout(connect, 1000 * retries);
        } else {
          onError?.(e.message || "流式生成中断");
        }
      }
    }

    connect();

    return function cancel() {
      cancelled = true;
      clearTimeout(retryTimer);
      controller?.abort();
    };
  }

  return { parseNaturalLanguage, breakdownGoal, streamWeeklyReport };
}
