// Pages Functions 的通用小工具：JSON 响应、读请求体（带大小上限）、按 IP 限流。
// 这个文件没有导出 onRequest*，所以不会被当成路由。

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });

export const deepseekConfig = (env) => ({
  apiKey: env.DEEPSEEK_API_KEY,
  url: env.DEEPSEEK_API_URL || undefined, // 本地测试可以指向 mock
});

// 边读边数字节，超过上限立刻停：不能只信 Content-Length（可以不带或者造假）
export async function readJsonBody(request, maxBytes) {
  const tooLarge = { status: 413, error: `请求内容太大了（上限 ${Math.floor(maxBytes / 1024)} KB）` };
  if (Number(request.headers.get("Content-Length") || 0) > maxBytes) return tooLarge;
  if (!request.body) return { body: {} };

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return tooLarge;
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();

  if (!text.trim()) return { body: {} };
  try {
    const body = JSON.parse(text);
    return { body: body && typeof body === "object" && !Array.isArray(body) ? body : {} };
  } catch {
    return { status: 400, error: "请求体不是合法的 JSON" };
  }
}

// 限流按"谁"计数：CF-Connecting-IP 是 Cloudflare 填的真实客户端 IP（客户端伪造不了）。
// IPv6 用户一般分到一整段 /64，随便换地址，所以 IPv6 按前 64 位计数。
export function clientId(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = ip.includes("::") && tail ? tail.split(":") : [];
  const groups = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return groups.slice(0, 4).join(":") + "::/64";
}

// 固定窗口计数：key = rl:<ip>:<第几个小时>，值是这个小时已经用了几次。
// 返回 null 表示放行；被拦时返回 { retryAfter: 秒 }。
// KV 是最终一致的（不同机房之间有延迟、没有原子自增），并发时可能多放过几次——
// 对"防刷 + 控成本"够用；要严格计数得换 Durable Objects。
export async function checkRateLimit({ kv, id, limit, now = Date.now(), waitUntil }) {
  if (!kv) return null; // 没绑 KV（比如本地没配）就不限流
  const windowMs = 60 * 60 * 1000;
  const bucket = Math.floor(now / windowMs);
  const key = `rl:${id}:${bucket}`;
  try {
    const used = Number(await kv.get(key)) || 0;
    if (used >= limit) {
      return { retryAfter: Math.max(1, Math.ceil(((bucket + 1) * windowMs - now) / 1000)) };
    }
    // 写 KV 不用等它完成再响应；过期时间比窗口多一点，过了这个小时自动清掉
    const write = kv.put(key, String(used + 1), { expirationTtl: 2 * 60 * 60 });
    if (waitUntil) waitUntil(write.catch((e) => console.warn("rate-limit KV put failed:", e.message)));
    else await write;
  } catch (e) {
    // KV 出故障时放行（fail-open）：宁可少拦几次，也别让 AI 功能整体不可用
    console.warn("rate-limit KV error, fail open:", e.message);
  }
  return null;
}
