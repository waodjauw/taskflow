// AI 接口的公共逻辑：prompt 构造、调用 DeepSeek、解析返回。
// Express（server/index.js）和 Cloudflare Pages Functions（functions/api/ai/*）都 import 这一份，
// 保证两边的请求/响应格式一致。只用 fetch / TextDecoder 这类 Web 标准 API，Node 18+ 和 Workers 都能跑。

export const DEFAULT_DEEPSEEK_URL = "https://api.deepseek.com/v1/chat/completions";
export const MODEL = "deepseek-chat";

export const MAX_TEXT_LENGTH = 2000; // parse-task 的 text、breakdown 的 goal 最多多少字

// 每次请求现算日期（以前在进程启动时算一次，服务跑过夜后日期就旧了）；
// 服务器在 UTC，用户在国内，所以固定按北京时间。
export function systemPrompt(now = new Date()) {
  const date = now.toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" });
  return `你是一个智能任务管理助手。当前日期是 ${date}。所有日期输出统一使用 YYYY-MM-DDTHH:mm 格式。`;
}

export function parseTaskMessages(text, now) {
  return [
    { role: "system", content: systemPrompt(now) + " 你的回复必须是一个严格的 JSON 对象，不要包含其他内容。" },
    {
      role: "user",
      content: `将以下自然语言描述解析为任务对象。请推断标题、描述、优先级、分类、截止日期、周期和初始进度。\n\n描述：${text}\n\n按以下 JSON 格式输出（不要包含 markdown 代码块）：\n{"title":"任务标题","desc":"任务描述或空字符串","cat":"work|study|personal|health|finance 之一","priority":"critical|high|medium|low 之一","deadline":"YYYY-MM-DDTHH:mm 或空字符串","cycle":"none|daily|weekly|monthly 之一","progress":0到100的整数,"confidence":"high|medium|low"}`,
    },
  ];
}

export function breakdownMessages(goal, existingTasks = [], now) {
  const existingHint = existingTasks.length
    ? `\n注意：用户已存在以下任务，请避免重复：${existingTasks.join("、")}`
    : "";
  return [
    { role: "system", content: systemPrompt(now) + " 你的回复必须是一个严格的 JSON 数组，不要包含其他内容。" },
    {
      role: "user",
      content: `将以下大目标拆解为 3-6 个可执行的子任务。每个子任务应具体、可衡量。${existingHint}\n\n大目标：${goal}\n\n按以下 JSON 数组格式输出（不要包含 markdown 代码块）：\n[{"title":"子任务标题","desc":"简要描述","priority":"critical|high|medium|low","cat":"work|study|personal|health|finance"}]`,
    },
  ];
}

export function weeklyReportMessages(tasks = [], stats = {}, now = new Date()) {
  const taskSummary = tasks
    .map((t) => {
      const status = t.done ? "✓" : new Date(t.deadline) < now ? "⚠" : "○";
      return `- ${status} ${t.title} (${t.progress || 0}%) ${t.cat || ""}`;
    })
    .join("\n");
  return [
    { role: "system", content: systemPrompt(now) },
    {
      role: "user",
      content: `根据以下本周任务数据，生成一份简明的 Markdown 格式周报。包括：总体完成情况、进行中的任务、逾期任务（如有）、下周建议。\n\n总任务数: ${stats.total || 0}\n已完成: ${stats.done || 0}\n完成率: ${stats.rate || 0}%\n逾期: ${stats.overdue || 0}\n\n任务详情:\n${taskSummary}\n\n请以 Markdown 格式输出周报，不要包含 JSON。`,
    },
  ];
}

// opts: { apiKey, url? }
export async function callDeepSeek({ apiKey, url, messages, max_tokens = 512, stream = false, signal }) {
  const res = await fetch(url || DEFAULT_DEEPSEEK_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: MODEL, messages, max_tokens, stream }),
    signal,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error?.message || `API 请求失败 (${res.status})`);
  }
  return res;
}

// 模型偶尔会在 JSON 外面包一层说明文字或 ```json，取第一个 { 到最后一个 }（或 [ ]）
export function extractJSON(content, kind) {
  const match = content.match(kind === "array" ? /\[[\s\S]*\]/ : /\{[\s\S]*\}/);
  if (!match) throw new Error("无法解析 AI 返回的 JSON");
  return JSON.parse(match[0]);
}

const isNonEmptyString = (v) => typeof v === "string" && v.trim() !== "";

// 两个返回 JSON 的接口：校验 → 调 DeepSeek → 抽 JSON
const JSON_ENDPOINTS = {
  "parse-task": {
    validate(body) {
      if (!isNonEmptyString(body.text)) return "缺少文本输入";
      if (body.text.length > MAX_TEXT_LENGTH) return `描述太长了，最多 ${MAX_TEXT_LENGTH} 字`;
    },
    messages: (body, now) => parseTaskMessages(body.text, now),
    max_tokens: 512,
    kind: "object",
    failPrefix: "AI 解析失败: ",
  },
  breakdown: {
    validate(body) {
      if (!isNonEmptyString(body.goal)) return "缺少目标描述";
      if (body.goal.length > MAX_TEXT_LENGTH) return `目标描述太长了，最多 ${MAX_TEXT_LENGTH} 字`;
      if (body.existingTasks !== undefined && !Array.isArray(body.existingTasks)) return "existingTasks 必须是数组";
    },
    messages: (body, now) => breakdownMessages(body.goal, (body.existingTasks || []).map(String), now),
    max_tokens: 1024,
    kind: "array",
    failPrefix: "AI 拆解失败: ",
  },
};

// 返回 { status, body }，由 Express / Functions 各自写回响应
export async function runJSONEndpoint(name, body, { apiKey, url, now = new Date() }) {
  const ep = JSON_ENDPOINTS[name];
  const invalid = ep.validate(body || {});
  if (invalid) return { status: 400, body: { error: invalid } };
  try {
    if (!apiKey) throw new Error("服务端未配置 DEEPSEEK_API_KEY");
    const res = await callDeepSeek({ apiKey, url, messages: ep.messages(body, now), max_tokens: ep.max_tokens });
    const data = await res.json();
    const content = data.choices?.[0]?.message?.content || "";
    return { status: 200, body: extractJSON(content, ep.kind) };
  } catch (e) {
    console.error(`${name} error:`, e.message);
    return { status: 500, body: { error: ep.failPrefix + e.message } };
  }
}

// 周报接口的输入整理：tasks 必须是数组；lastCharCount 是前端断线重连时已收到的字数
export function weeklyReportInput(body = {}) {
  const tasks = Array.isArray(body.tasks) ? body.tasks.filter((t) => t && typeof t === "object") : [];
  const stats = body.stats && typeof body.stats === "object" ? body.stats : {};
  const n = Number(body.lastCharCount);
  const lastCharCount = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  return { tasks, stats, lastCharCount };
}

// 把 DeepSeek 的 SSE 字节流（data: {"choices":[{"delta":{"content":"..."}}]}）
// 逐块解析成纯文本片段。网络分包可能把一行切成两半，所以要留一个 buffer 拼行。
//
// skipChars：前端重连时会带上 lastCharCount（已经显示了多少字）。服务端无法"续上"上一次生成，
// 只能重新生成一遍，这里把新结果的前 skipChars 个字丢掉，避免前端把开头重复拼一遍。
export function createDeltaParser({ skipChars = 0 } = {}) {
  const decoder = new TextDecoder();
  let buffer = "";
  let toSkip = skipChars;

  function parseLines(lines) {
    const out = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data: ")) continue;
      const jsonStr = trimmed.slice(6);
      if (jsonStr === "[DONE]") continue;
      let content;
      try {
        content = JSON.parse(jsonStr).choices?.[0]?.delta?.content;
      } catch {
        continue; // 跳过解析不了的行
      }
      if (!content) continue;
      if (toSkip > 0) {
        const cut = Math.min(toSkip, content.length);
        toSkip -= cut;
        content = content.slice(cut);
        if (!content) continue;
      }
      out.push(content);
    }
    return out;
  }

  return {
    // bytes: Uint8Array，返回这一块里解析出的文本片段数组
    push(bytes) {
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      return parseLines(lines);
    },
    // 上游结束时调用，处理最后一行没有换行符的情况
    flush() {
      const rest = buffer + decoder.decode();
      buffer = "";
      return parseLines([rest]);
    },
  };
}

// 统一的 SSE 事件格式：data: {"chunk":"..."} / data: {"done":true} / data: {"error":"AI 生成中断: ..."}
export const sseEvent = (data) => `data: ${JSON.stringify(data)}\n\n`;
export const streamErrorMessage = (e) => "AI 生成中断: " + (e?.message || String(e));
