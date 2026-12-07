# TaskFlow 智能任务管理系统

基于 Vue 3 + Pinia 前端与 Serverless 后端（Cloudflare Pages Functions，本地开发用 Express）的智能任务管理系统，支持 PC、平板、手机三端响应式，数据本地持久化，集成 AI 自然语言创建任务、AI 拆解子任务、SSE 流式周报。零 UI 框架依赖，纯 CSS 构建。

## 在线地址

| 环境 | 地址 | AI 功能 |
|------|------|---------|
| Cloudflare Pages（完整版，迁移中） | https://taskflow.yiming.best （项目 `yiming-taskflow`） | ✅ 可用，不休眠 |
| Render（旧完整版） | https://taskflow-plst.onrender.com/ | ✅ 可用 |
| GitHub Pages | https://waodjauw.github.io/taskflow/ | 仅前端壳 |

> Render 免费套餐有 15 分钟休眠机制，首次打开要等约 20 秒冷启动；Cloudflare Pages Functions 跑在边缘节点，没有休眠。

## 功能

- **任务管理**：新建 / 编辑 / 删除 / 批量操作 / 进度跟踪
- **循环任务**：日/周/月任务完成后自动推进 deadline
- **多维筛选**：按视图、优先级、类别、关键词筛选，搜索带 250ms 防抖
- **AI 功能**：自然语言创建任务、AI 拆解子任务、SSE 流式生成周报（DeepSeek API）
- **截止提醒**：浏览器内 setTimeout 定时提醒
- **PIN 锁屏**：启动密码保护
- **响应式适配**：桌面三列网格 + 侧栏 / 平板两列 / 手机单列 + 抽屉 + 底部 sheet
- **统计数据**：完成率、逾期数、本周完成率、分类分布
- **本地持久化**：localStorage 自动保存，首次访问注入演示数据

## 技术栈

| 类型 | 选型 |
|------|------|
| 框架 | Vue 3 (Composition API + `<script setup>`) |
| 路由 | Vue Router 4 (Hash 模式) |
| 状态管理 | Pinia 2 (6 个独立 store) |
| 后端 | Cloudflare Pages Functions（线上）/ Express（本地开发、Render），共用 `shared/ai.js` |
| AI | DeepSeek API |
| 构建 | Vite 5 |
| 图标 | lucide-vue-next |
| 样式 | 原生 CSS + CSS 变量 |
| 测试 | Vitest + Playwright |
| CI/CD | GitHub Actions |
| 部署 | Cloudflare Pages（完整版）+ GitHub Pages（静态）；Render 为旧版 |

## 快速开始

```bash
# 安装依赖
npm install

# 复制环境变量（填入你的 DeepSeek API Key）
cp .env.example .env

# 启动开发服务器
npm run dev          # Vite :5173 + Express :3001 同时启动

# 测试
npm test             # Vitest：前端 + shared/ai.js + Pages Functions 单测
npm run test:e2e:cf  # Playwright：本地模拟 Cloudflare（wrangler pages dev）+ mock DeepSeek，测三个 AI 功能、断流重连、限流
```

### 本地模拟 Cloudflare Pages

```bash
cp .dev.vars.example .dev.vars   # 填 DEEPSEEK_API_KEY（.dev.vars 已 gitignore）
npm run dev:cf                   # vite build + wrangler pages dev dist → http://localhost:8788

# 不想花 DeepSeek 的钱：另开一个终端起 mock，再把 .dev.vars 里的 DEEPSEEK_API_URL 指向它
npm run mock:deepseek            # http://127.0.0.1:9876/v1/chat/completions
```

## 部署

### Cloudflare Pages（完整功能，含 AI）

前端静态文件和 `functions/` 下的 AI 接口一起部署到 Pages 项目 `yiming-taskflow`。配置在 `wrangler.toml`。

一次性准备（需要 Cloudflare API Token，权限 `Cloudflare Pages: Edit` + `Workers KV Storage: Edit`）：

```bash
export CLOUDFLARE_API_TOKEN=...  CLOUDFLARE_ACCOUNT_ID=...

# 1. 建 Pages 项目，生产分支 main
npx wrangler pages project create yiming-taskflow --production-branch main

# 2. 建限流用的 KV，把输出的 id 填进 wrangler.toml 的 [[kv_namespaces]]（替换 REPLACE_WITH_KV_NAMESPACE_ID）
npx wrangler kv namespace create taskflow-rate-limit

# 3. 存 DeepSeek key（密钥只存在 Cloudflare，不进仓库）
npx wrangler pages secret put DEEPSEEK_API_KEY --project-name yiming-taskflow
```

之后每次部署：

```bash
npm run deploy:cf    # = vite build && wrangler pages deploy --branch main
```

也可以交给 GitHub Actions（`.github/workflows/deploy-cloudflare.yml`）：在仓库 Settings → Secrets 里配 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`，push 到 main 就自动部署；没配这两个 secret 时该 workflow 自动跳过，不影响 CI。

线上限制（`wrangler.toml` 的 `[vars]` 可调）：AI 接口按 IP 每小时最多 20 次（三个接口合计），请求体上限 100 KB，超限分别返回 429 / 413 和中文提示。

### GitHub Pages（仅前端静态，自动部署）

push 到 main → GitHub Actions 自动测试 → 构建 → 部署。没有后端，AI 功能点了会提示“请求失败”。

### Render（旧版，含 AI）

连接 GitHub 仓库，自动从 main 分支构建部署。Build: `npm install && npm run build`，Start: `npm start`，环境变量 `DEEPSEEK_API_KEY`。免费套餐会休眠。

## 项目结构

```
taskflow/
├── index.html
├── vite.config.js
├── wrangler.toml                   # Cloudflare Pages 配置（KV 绑定、限流参数）
├── functions/                      # Cloudflare Pages Functions（线上后端）
│   ├── _lib/guard.js               # 读请求体（限大小）、按 IP 限流
│   └── api/ai/
│       ├── _middleware.js          # /api/ai/* 统一：限大小 → 解析 JSON → 限流
│       ├── parse-task.js
│       ├── breakdown.js
│       └── weekly-report.js        # SSE：TransformStream 转发 DeepSeek 流
├── shared/ai.js                    # prompt、调用 DeepSeek、解析返回（Express 和 Functions 共用）
├── server/
│   └── index.js                    # Express 后端（本地开发 / Render）
├── scripts/mock-deepseek.js        # 本地 mock 的 DeepSeek，测试用
├── src/
│   ├── main.js                     # 入口：注册 Pinia + Router
│   ├── App.vue                     # 根组件，按设备切换两套布局
│   ├── router/index.js             # Hash 路由 (7 条)
│   ├── stores/
│   │   ├── taskStore.js            # 任务 CRUD + 筛选 + 统计
│   │   ├── categoryStore.js        # 分类管理
│   │   ├── settingsStore.js        # 应用设置
│   │   ├── authStore.js            # PIN 锁
│   │   ├── batchStore.js           # 批量操作
│   │   └── contextMenuStore.js     # 右键菜单
│   ├── components/
│   │   ├── mobile/                 # 手机端专属组件
│   │   └── modals/                 # 弹窗组件
│   ├── composables/                # 组合式函数
│   ├── utils/helpers.js            # 工具函数
│   └── style/                      # CSS 文件
├── e2e/                            # Playwright E2E（Vite + Express）
├── e2e-cloudflare/                 # Playwright E2E（wrangler pages dev + mock DeepSeek）
├── .github/workflows/
│   ├── deploy.yml                  # 测试 → 构建 → 部署 GitHub Pages
│   └── deploy-cloudflare.yml       # 测试 → 构建 → 部署 Cloudflare Pages（没配 token 自动跳过）
```

## 产品要点

### 路由

| URL | 视图 |
|-----|------|
| `/` | 全部任务 |
| `/today` | 今日 |
| `/week` | 本周 |
| `/overdue` | 已逾期 |
| `/done` | 已完成 |
| `/priority/:p` | 按优先级 |
| `/category/:id` | 按分类 |

### store 拆分

| Store | 职责 | 持久化 key |
|-------|------|-----------|
| `useTaskStore` | 任务 CRUD、filteredTasks、stats | `taskflow_tasks` |
| `useCategoryStore` | 分类 CRUD、categoryBadges | `taskflow_categories` |
| `useSettingsStore` | 主题/布局/提醒设置 | `taskflow_settings` |
| `useAuthStore` | PIN + 锁定状态 | `taskflow_pin` |
| `useBatchStore` | 批量选择/操作 | 无 |
| `useContextMenuStore` | 右键菜单状态 | 无 |

单向依赖：`categoryStore`、`batchStore`、`contextMenuStore` → `taskStore`，`authStore` → `settingsStore`。

### 循环任务

`toggleComplete()` 检测 `cycle !== 'none'` 时调用 `advanceDeadline()` 推进截止日期到下一周期（daily +1d / weekly +7d / monthly +1mo），重置进度为 0，不标记完成。

### AI 功能

- 自然语言创建：输入一段话 → LLM 解析为结构化任务 → 表单预填 → 确认保存
- AI 拆解：输入大目标 → LLM 拆解为 3-6 个子任务 → 勾选批量添加
- 周报生成：本周任务数据 → SSE 流式生成 Markdown → 打字机效果 + 一键复制
- 周报断流重连：前端最多自动重试 2 次，并带上 `lastCharCount`（已收到的字数），服务端重新生成时跳过这部分，避免内容重复

### 双布局

桌面/平板用 `TopNav + Sidebar + ContentArea`，手机用 `MobileLayout`（独立组件树）。模态框、ContextMenu、Toast 始终挂在两棵树之外共享。

## 默认 PIN

首次启动 PIN 锁屏，默认密码：`1234`。可在设置中修改或关闭。

> PIN 明文存储于 localStorage，仅防误触，不具备安全性。

## 浏览器要求

支持 ES Modules 的现代浏览器（Chrome 90+、Edge 90+、Safari 14+、Firefox 88+）
