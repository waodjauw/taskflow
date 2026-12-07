// 本地 mock 的 DeepSeek（OpenAI 兼容的 /v1/chat/completions），不花钱、可控地测三个 AI 接口。
//   node scripts/mock-deepseek.js            # 默认端口 9876，可用 MOCK_PORT 改
// 然后让后端指向它：DEEPSEEK_API_URL=http://127.0.0.1:9876/v1/chat/completions
//
// 测试控制接口：
//   POST /__mock/config {"failStreams":1,"failAfterChunks":3}  接下来 1 次流式请求发 3 块后直接掐断连接
//   POST /__mock/config {"varyText":true}                      每次流式生成的标题带"第 N 次生成"，模拟真实模型每次输出都不一样
//   POST /__mock/config {"chunkDelayMs":300}                   流式输出每块之间的间隔（默认 60ms，或环境变量 MOCK_CHUNK_DELAY_MS）
//   POST /__mock/config {"failStatus":500}                      接下来所有请求返回 500（传 0 取消）
//   GET  /__mock/stats                                          看收到了几次请求、最后一次请求体
//   POST /__mock/reset                                          清空计数和配置
import http from "node:http";

const PORT = Number(process.env.MOCK_PORT) || 9876;
const REPORT_CHUNKS = [
  "## 本周总结\n\n",
  "本周共 **8** 个任务，",
  "已完成 3 个，完成率 38%。\n\n",
  "## 进行中\n\n- 准备面试\n- 写周报\n\n",
  "## 逾期\n\n- 交房租 ⚠\n\n",
  "## 下周建议\n\n",
  "先处理逾期任务，再推进进行中的事项。",
];

let config = {};
let stats = { requests: 0, streams: 0, json: 0, last: null };

const sendJSON = (res, status, data) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function jsonAnswer(messages) {
  const system = messages?.[0]?.content || "";
  if (system.includes("JSON 数组")) {
    return JSON.stringify([
      { title: "整理简历", desc: "突出 AI 工程化项目", priority: "high", cat: "work" },
      { title: "刷 20 道前端面试题", desc: "重点 Vue 响应式和事件循环", priority: "medium", cat: "study" },
      { title: "模拟面试一次", desc: "找朋友计时演练", priority: "medium", cat: "study" },
    ]);
  }
  // 故意包一层说明文字，验证后端能从里面抠出 JSON
  return '好的，解析结果如下：\n{"title":"周五前交周报","desc":"","cat":"work","priority":"high","deadline":"2026-12-11T18:00","cycle":"none","progress":0,"confidence":"high"}';
}

const server = http.createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : {};

  if (req.url === "/__mock/config") {
    config = { ...config, ...body };
    return sendJSON(res, 200, config);
  }
  if (req.url === "/__mock/reset") {
    config = {};
    stats = { requests: 0, streams: 0, json: 0, last: null };
    return sendJSON(res, 200, { ok: true });
  }
  if (req.url === "/__mock/stats") return sendJSON(res, 200, stats);
  if (req.url !== "/v1/chat/completions" || req.method !== "POST") return sendJSON(res, 404, { error: { message: "not found" } });

  stats.requests++;
  stats.last = { auth: req.headers.authorization, body };
  if (!req.headers.authorization?.startsWith("Bearer ")) {
    return sendJSON(res, 401, { error: { message: "Authentication Fails (no key)" } });
  }
  if (config.failStatus) return sendJSON(res, config.failStatus, { error: { message: "mock upstream failure" } });

  if (!body.stream) {
    stats.json++;
    return sendJSON(res, 200, { choices: [{ message: { role: "assistant", content: jsonAnswer(body.messages) } }] });
  }

  stats.streams++;
  const failThis = config.failStreams > 0;
  if (failThis) config.failStreams--;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  let sent = 0;
  const chunks = config.varyText
    ? [`## 本周总结（第 ${stats.streams} 次生成）\n\n`, ...REPORT_CHUNKS.slice(1)]
    : REPORT_CHUNKS;
  for (const piece of chunks) {
    if (failThis && sent >= (config.failAfterChunks ?? 2)) {
      res.socket.destroy(); // 模拟上游中途断流
      return;
    }
    // 故意把一个事件拆成两次 write，验证后端的分包拼行逻辑
    const line = `data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`;
    res.write(line.slice(0, 10));
    await sleep(5);
    res.write(line.slice(10));
    sent++;
    await sleep(config.chunkDelayMs ?? Number(process.env.MOCK_CHUNK_DELAY_MS ?? 60));
  }
  res.end("data: [DONE]\n\n");
});

server.listen(PORT, "127.0.0.1", () => console.log(`mock DeepSeek on http://127.0.0.1:${PORT}/v1/chat/completions`));
