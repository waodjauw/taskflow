import "dotenv/config";
import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import {
  runJSONEndpoint,
  weeklyReportInput,
  weeklyReportMessages,
  callDeepSeek,
  createDeltaParser,
  sseEvent,
  streamErrorMessage,
} from "../shared/ai.js";

// 本地开发 / Render 用的 Express 版。线上 Cloudflare 版在 functions/api/ai/，两边共用 shared/ai.js。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3001;
const deepseek = {
  apiKey: process.env.DEEPSEEK_API_KEY,
  url: process.env.DEEPSEEK_API_URL, // 可选：指向本地 mock
};

app.use(cors());
app.use(express.json());

// POST /api/ai/parse-task — 自然语言 → 结构化任务对象
// POST /api/ai/breakdown — 大目标 → 子任务列表
for (const name of ["parse-task", "breakdown"]) {
  app.post(`/api/ai/${name}`, async (req, res) => {
    const { status, body } = await runJSONEndpoint(name, req.body, deepseek);
    res.status(status).json(body);
  });
}

// POST /api/ai/weekly-report — SSE 流式 Markdown 周报
app.post("/api/ai/weekly-report", async (req, res) => {
  const { tasks, stats, lastCharCount } = weeklyReportInput(req.body);

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const send = (data) => res.write(sseEvent(data));
  const upstreamAbort = new AbortController();
  // 浏览器断开（关弹窗 / 断网）时停止向 DeepSeek 拉流，不再白白消耗 token
  res.on("close", () => upstreamAbort.abort());

  try {
    if (!deepseek.apiKey) throw new Error("服务端未配置 DEEPSEEK_API_KEY");
    const response = await callDeepSeek({
      ...deepseek,
      messages: weeklyReportMessages(tasks, stats),
      max_tokens: 2048,
      stream: true,
      signal: upstreamAbort.signal,
    });

    const parser = createDeltaParser({ skipChars: lastCharCount });
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const chunk of parser.push(value)) send({ chunk });
    }
    for (const chunk of parser.flush()) send({ chunk });

    send({ done: true });
  } catch (e) {
    if (!upstreamAbort.signal.aborted) {
      console.error("weekly-report stream error:", e.message);
      send({ error: streamErrorMessage(e) });
    }
  } finally {
    res.end();
  }
});

// 生产模式：托管 dist 静态文件
const distPath = path.resolve(__dirname, "..", "dist");
app.use(express.static(distPath));
app.get("/{*splat}", (_req, res) => res.sendFile(path.join(distPath, "index.html")));

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
  console.log(`Using: DeepSeek (deepseek-chat)${deepseek.url ? " @ " + deepseek.url : ""}`);
  console.log(`API endpoints:`);
  console.log(`  POST /api/ai/parse-task`);
  console.log(`  POST /api/ai/breakdown`);
  console.log(`  POST /api/ai/weekly-report (SSE)`);
});
