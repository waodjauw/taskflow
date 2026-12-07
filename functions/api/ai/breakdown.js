// POST /api/ai/breakdown — 大目标 → 子任务列表（逻辑在 shared/ai.js，和 Express 版共用）
import { runJSONEndpoint } from "../../../shared/ai.js";
import { json, deepseekConfig } from "../../_lib/guard.js";

export async function onRequestPost({ env, data }) {
  const { status, body } = await runJSONEndpoint("breakdown", data.body, deepseekConfig(env));
  return json(body, status);
}
