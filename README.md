# majsoul-agent (v0.1.0)

基于 **被动只读 WebSocket 采集 + LLM Agent + 本地 ML 协同** 的雀魂（Mahjong Soul）四人立直麻将 AI 助手与复盘工具。

> **合规与使用声明**：本项目仅供日麻牌理学习、牌谱复盘与友人场 / 人机对局研究，**请勿用于官方排位段位赛**。日常学习推荐使用「仅建议 + 透明 HUD」模式。

## 核心亮点

- **双形态开箱即用**（共用同一套核心日麻引擎 `src/`）：
  1. **Chrome / Edge 浏览器插件 + Copilot 原生模式**（`browser-extension/` + `.github/extensions/majsoul-agent/`）：网页第 0 毫秒自动采集、零配置自动配对、网页内可折叠 `◀ Agent` 侧边抽屉、支持跨局/跨场无限连打，实测均巡决策 **1–2 秒**（60%+ 巡 `0ms` 瞬发）。
  2. **Electron 一体化桌面端**（`desktop/` + `start-desktop.cmd`）：脱离 Copilot 独立运行，支持任意 OpenAI 兼容接口 / 本地代理 / Ollama / Google Gemini；内置雀魂持久化视图、3D SVG 手牌复盘库、模型选中自动预加载 Skill 与后台防休眠保活。
- **低延迟三层协同架构**：
  - **0ms 确定性快通**：必和（荣和/自摸）、立直锁定摸切、单方立直安全暗杠、早巡孤张客风、双确认安全摸切、鸣牌后附带切牌；
  - **后台非阻塞 Ponder 预思考**：利用三家出牌的 ~3.6 秒提前规划多巡孤张队列、立直安牌队列与关键进张分支（内置禁拆两面/防退向听硬守卫）；
  - **8 秒兜底与透明来源标识**：超时由可选本地 ML（Mortal v4）接管，牌桌 HUD 与复盘库清晰标注每手来源（`Agent 实时` / `预案` / `快通` / `本地ML兜底`）及双脑对比。
- **全场景四人日麻协议支持**：
  - 支持一局战、东风战、半庄（南风场）、西入/北入，自动识别场风/自风/连风 2 番、赤五与真宝牌；
  - 支持多组合吃/碰/杠二级选牌、2 步立直防误点取消重试、`ResSyncGame` 局中刷新恢复。

## 快速开始

详细安装、配对、快捷键与常见问题请直接阅读 👉 **[完整使用指南（docs/usage-guide.md）](docs/usage-guide.md)**。

```bash
# 1. 安装依赖 & 运行全量测试（32 项测试）
npm install
npm test

# 2. 方式一（浏览器插件 + Copilot 模式）
#    Chrome / Edge 打开 chrome://extensions/ -> 加载已解压扩展程序 -> 选择 browser-extension/
#    详见 browser-extension/README.md 与 docs/usage-guide.md

# 3. 方式二（Electron 独立桌面端）
cp .env.example .env.local   # 按需填入你的 API Key（也可启动后在界面填写）
npm run desktop              # 或在 Windows 上双击 start-desktop.cmd
```

## 目录结构

- `src/mahjong/` — MPSZ 牌面解析（含赤五与宝牌映射）、向听/进张/振听/防守安全度、役种与打点评估
- `src/policy/` — 决策策略、确定性快通（`fast-turn.mjs`）、Ponder 预思考（`ponder.mjs`）、紧凑简报（`compact-brief.mjs`）、无状态直连 LLM 客户端（`direct-llm.mjs`）、动态 Skill 预加载（`skill-loader.mjs`）与可选 Mortal v4 ONNX 桥接（`mortal.mjs`）
- `src/protocol/` — 零依赖 `liqi` Protobuf/XOR 解码器（含 `ResSyncGame` 递归重连恢复）与无焦点 `TouchEvent` 自动执行循环
- `src/computer-use/` — 雀魂 16:9 归一化牌桌坐标、手牌/按钮/多组合二级选牌坐标规划器
- `src/state/` — 持久化对局状态、结构化复盘学习日志（JSONL）与 6 段耗时监控指标
- `src/server/app-server.mjs` — Electron 桌面端独立后端（HTTP + SSE + 自动预热 + 复盘库接口）
- `browser-extension/` — Chrome / Edge Manifest V3 浏览器插件（`document_start` 只读钩子、Service Worker 中转、透明 HUD、可折叠 `◀ Agent` 侧边抽屉）
- `desktop/` — Electron 双视图一体化桌面客户端与 3D SVG 控制台前端
- `.github/extensions/majsoul-agent/` — 项目级 Copilot Canvas 扩展与 `majsoul_turn` 工具
- `.github/skills/riichi-mahjong-coach/` — 内置立直麻将教练 Skill
- `docs/` — [使用指南](docs/usage-guide.md)、[LLM Sub-Agent 工作流](docs/llm-subagent-workflow.md)、[问题排查记录](docs/issues-and-fixes.md)
- `tests/engine.test.mjs` — 32 项核心算牌、协议解码、Ponder、桌面端与浏览器插件单元测试

## 许可证

[MIT License](LICENSE)
