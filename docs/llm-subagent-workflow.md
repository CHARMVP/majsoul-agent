# LLM Sub-Agent 独立打牌工作流

当右侧面板将决策引擎切换到 **`Agent 模式`** 时，推荐使用独立的短上下文 Sub-Agent 接管单局对局，既不污染主开发会话，也能大幅降低单巡推理耗时。

## 1. 架构分工（纯 JSON、零截图）

```mermaid
flowchart LR
  Game[雀魂网页版 WebSocket] -->|只读帧| Loop[浏览器 __msAutoLoop]
  Loop -->|POST /api/ws-bridge| Panel[majsoul-table 面板]
  Panel -->|get_state 纯JSON| Sub[独立打牌 Sub-Agent]
  Sub -->|plan_action 决策| Panel
  Panel -->|300ms 轮询拾取 steps| Loop
  Loop -->|TouchEvent ~120ms| Game
```

- **浏览器自动循环**负责实时同步 WebSocket 牌局和执行 `TouchEvent`，在 `engine = "llm"` 且尚未收到决策时自动挂起等待（`awaitingLlmDecision = true`）。
- **独立打牌 Sub-Agent** 只需读 `get_state`（约 `600–1,200 tokens` 结构化 JSON），思考后调一次 `plan_action` 下发动作，全程无需截图、无需操作浏览器、无需计算像素坐标。

## 2. 推荐模型与参数配置（默认 `gemini-4-neon`）

在右侧面板选择 `LLM Agent 决策` 后，顶栏下方会展开配置条，也可通过 `set_mode({ engine: "llm", llmConfig: { ... } })` 设置：

| 参数 | 默认值 | 可选值与建议 |
|---|---|---|
| `model` | **`gemini-4-neon`** | `gemini-4-neon`、`gpt-6.3-astra`、`gpt-6.2-sol`、`gpt-6.1-sol`、`gpt-6-sol`、`gpt-5.3-codex`、`grok-4.7`、`mai-code-2-flash`、`auto`（也支持传入任意可用模型 ID） |
| `reasoningEffort` | **`low`** | `low`（配本地/Mortal参考最快，约 2–4s）、`medium`（纯 LLM 独立读河最均衡）、`high`（复杂终局复盘） |
| `contextTier` | **`default`** | 始终推荐 `default`；纯 JSON 牌局远用不到 `long_context` |
| `includeLocalRef` | **`true`** | 是否向 Sub-Agent 提供本地引擎 Top-3 进张/打点/安全度参考 |
| `includeMortalRef` | **`false`** | 是否附带 Mortal v4 推荐与 Q 值（关闭时可纯测 LLM 独立牌力） |

## 3. 推荐启动顺序：先预热 Sub-Agent，再开局（单轮极速 `majsoul_turn`）

1. **挂载网页自动循环**（每打开新标签页一次）：在共享浏览器标签页执行 `get_state().bridge.autoLoopScript`。
2. **切到 LLM 模式并配置模型**：
   - 在右侧面板选 **`LLM Agent 决策`** 与目标模型（默认 `gemini-4-neon` + `low` + `default`）；
   - `autoSkipObviousCalls` 默认开启：无役吃碰跳过与立直后强制摸切由本地毫秒自动处理，不浪费 LLM 轮次。
3. **先后台启动独立打牌 Sub-Agent 预热**：
   - 调用 `get_state()` 获取 `llmSubagentSpec`（已内联 `riichi-mahjong-coach` 核心牌理精华，免首巡读文件）；
   - 用 `mode: "background"` 启动 Sub-Agent，它会立即调用 `majsoul_turn({ timeoutMs: 45000 })` 在服务端事件驱动挂起等待第 1 巡。
4. **再点游戏内「開始」开局**：
   - 发牌到达的瞬间，服务端零轮询唤醒已就位的 Sub-Agent；
   - 之后每巡 Sub-Agent **只需调 1 次 `majsoul_turn({ actionType, tile, ..., category, why, effect })`**（或外部程序 `node scripts/turn.mjs --port <port> ...`），一步完成“提交本巡 + 阻塞等下巡”，零 PowerShell 冷启、零中文乱码，单巡大幅提速！
