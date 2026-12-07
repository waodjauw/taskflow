// /api/ai/* 的所有 POST 请求先过这里：限制请求体大小 → 解析 JSON → 按 IP 限流，
// 通过后把解析好的 body 放进 context.data，交给具体接口（parse-task.js 等）。
import { json, readJsonBody, clientId, checkRateLimit } from "../../_lib/guard.js";

const DEFAULT_MAX_BODY_BYTES = 100 * 1024; // 和 Express 的 express.json() 默认上限一样
const DEFAULT_LIMIT_PER_HOUR = 20;

export async function onRequestPost(context) {
  const { request, env } = context;

  const maxBytes = Number(env.MAX_BODY_BYTES) || DEFAULT_MAX_BODY_BYTES;
  const parsed = await readJsonBody(request, maxBytes);
  if (parsed.error) return json({ error: parsed.error }, parsed.status);
  context.data.body = parsed.body;

  const limit = Number(env.RATE_LIMIT_PER_HOUR) || DEFAULT_LIMIT_PER_HOUR;
  const blocked = await checkRateLimit({
    kv: env.RATE_LIMIT,
    id: clientId(request),
    limit,
    waitUntil: (p) => context.waitUntil(p),
  });
  if (blocked) {
    const minutes = Math.ceil(blocked.retryAfter / 60);
    return json(
      { error: `AI 功能调用太频繁了：每个 IP 每小时最多 ${limit} 次，请 ${minutes} 分钟后再试` },
      429,
      { "Retry-After": String(blocked.retryAfter) },
    );
  }

  return context.next();
}
