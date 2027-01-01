# 雀魂（Mahjong Soul）Computer Use 核心工作流

## 1. 启动与校准

1. 打开雀魂客户端（建议先使用友人场或人机练习局）。
2. 在 Copilot 中打开 `majsoul-table` 控制台，传入持久化的 `matchId`。
3. 通过 `computer-use-exec_js` 定位雀魂窗口坐标，并调用 `calibrate_viewport`（或在面板底部折叠栏保存）：
   - 浏览器网页版需填写顶部地址栏高度 `insetTop`；
   - 根据游戏设置选择 `double_click`（默认）或 `single_click`。

## 2. 单巡闭环（含 1-Round 极速并行与 8 段自动计时）

1. **观测与合并采图**：通过 `computer-use-exec_js` 在单次脚本内串联「上巡 `drag` → 短暂等待对手动画 → 下巡 `getScreenshot()`」，并记录 `prevActStartedAt / prevActEndedAt / captureStartedAt / captureEndedAt` 四个 `Date.now()` 时间戳。
2. **同步与决策**：调用 `update_table` 并传入 `timings`：
   - 返回 `agentBrief`（推荐动作、Top-3 候选项与 `fastPath`）、`pendingPlan` 以及 `nextFastMoves`（下巡所有确定摸切/手切坐标分组表）；
   - `MetricsStore` 自动按同一时钟差值拆出 **对手等待 `oppWaitMs` / 截图 `captureMs` / 识图轮 `visionParseMs` / 本地引擎 `engineMs` / 预计算 `precomputeMs` / 面板 `canvasSyncMs` / 纯文本决策轮 `llmDecideMs` / 拖牌 `gameActMs` / 单巡真实耗时 `wallTurnMs`**，并自动估算纯识图增量。
3. **1-Round 极速并行出牌（提速 ~2×）**：
   - 当下巡手牌与 `nextFastMoves.expectedHand` 一致、无新增他家立直且无鸣牌/立直/和牌按钮，并且摸牌命中 `nextFastMoves.tsumogiri` 或 `cuts` 时：
   - Agent 在**同一轮响应里并行调用** `update_table`（标记 `timings.speculativeParallel: true`）与 `computer-use-exec_js`（立即 `drag` + 截下巡图），把第 2 轮 LLM 决策耗时（`llmDecideMs`）直接降为 **`0 ms`**；
   - 遇到关键变化牌、他家新立直或鸣牌/听牌按钮时，自动回退为标准 2-Round（先 `update_table` 复核再执行）。

## 3. 网页版 WebSocket 零截图识牌模式（实验）

在内置浏览器面板运行 `https://game.maj-soul.com/1/`（Unity WebGL）时，可免截图直接通过只读 WebSocket 旁路识别牌局：

1. 在开局前挂载只读 `window.WebSocket` 旁路缓冲（仅收集公共 `ActionPrototype` 通知帧 `bytes[0] === 1`）；
2. 每巡将新增的 base64 通知帧传入 `update_table({ wsFrames })`，由 `src/protocol/liqi.mjs` 零依赖完成 Protobuf + `liqi` 异或解码与 4 家状态机还原（`captureMs = 0ms`，`visionParseMs ≈ 0.5–2ms`，零误读）；
3. 结合 `#unity-canvas` 的 `TouchEvent` 滑切/点按（`gameActMs ≈ 120ms`，后台零抢焦点），本地识别 + 决策 + 执行合计约 `0.12 秒`。

## 4. 安全提示

- 随时可在面板点击【紧急暂停】清空当前计划并拦截新计划；
- Windows 下请使用**普通权限（非管理员）**启动 Steam/雀魂或浏览器，否则系统 UIPI 会拦截点击输入；
- Steam Unity 客户端后台不支持静默双击时，可通过向上拖拽手牌 `drag([x, y], [x, y - 240])` 出牌，按钮使用微距拖拽 `drag([x, y], [x + 2, y])` 触发；
- 请仅在人机练习、友人场或自建测试对局中使用自动出牌功能。
