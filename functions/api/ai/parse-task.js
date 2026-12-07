// POST /api/ai/parse-task — 自然语言 → 结构化任务对象（逻辑在 shared/ai.js，和 Express 版共用）
import { runJSONEndpoint } from "../../../shared/ai.js";
import { json, deepseekConfig } from "../../_lib/guard.js";

export async function onRequestPost({ env, data }) {
  const { status, body } = await runJSONEndpoint("parse-task", data.body, deepseekConfig(env));
  return json(body, status);
}
