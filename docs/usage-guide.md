# 雀魂 AI 助手（majsoul-agent）v0.1 使用指南

> **合规与使用声明**：本项目仅供四人立直麻将（雀魂 / Mahjong Soul）的牌理学习、牌谱复盘、算法研究以及友人场 / 人机对局测试使用。**请勿在官方排位段位赛中使用自动出牌功能**；日常学习推荐使用 **「仅建议 + 透明 HUD」** 模式。

`majsoul-agent` v0.1 提供 **两种互补的使用方式**，两者共享同一套核心日麻算牌、协议解码、预思考（Ponder）与复盘引擎：

| 对比项 | 方式一：Chrome / Edge 浏览器插件 + Copilot | 方式二：Electron 一体化桌面客户端 |
|---|---|---|
| **适合人群** | 已安装 GitHub Copilot CLI / App 的用户 | 想独立运行、自由接入任意大模型 API 的用户 |
| **大模型通道** | GitHub Copilot 原生 Sub-Agent（默认 `gemini-4-neon (low)`） | 任意 OpenAI 兼容接口 / 本地代理 / Ollama / Google Gemini |
| **雀魂登录** | 直接复用你日常 Chrome / Edge 登录态 | 内置独立持久化雀魂视图（自动记住登录 Cookie） |
| **特色能力** | 网页右边缘 `◀ Agent` 侧边抽屉、零配置自动配对、跨局无限连打 | 开箱免装插件、3D SVG 手牌复盘库、自动预加载 Skill、后台防休眠 |
| **支持场次** | 四人麻将：一局战 / 东风战 / 半庄（南风场）/ 西入北入 | 四人麻将：一局战 / 东风战 / 半庄（南风场）/ 西入北入 |

---

## 一、环境准备（仅需一次）

1. 安装 **Node.js 20+**（推荐 Node 22 / 24）。
2. 克隆仓库并安装依赖：
   ```bash
   git clone https://github.com/CHARMVP/majsoul-agent.git
   cd majsoul-agent
   npm install
   ```
3. 运行全量测试验证环境正常：
   ```bash
   npm test
   ```
   看到 **32/32 tests pass** 即表示本地引擎已就绪。

---

## 二、方式一：Chrome / Edge 浏览器插件 + Copilot 原生模式

适合追求 **超低延迟（均巡 1–2 秒）+ 零额外 API 配置** 的 GitHub Copilot 用户。

### 第 1 步：安装浏览器插件（20 秒）
1. 在 Chrome 地址栏输入 `chrome://extensions/`（Edge 输入 `edge://extensions/`）并回车。
2. 打开右上角 **「开发者模式」** 开关。
3. 点击左上角 **「加载已解压的扩展程序」**，选择仓库内的 **`browser-extension`** 目录。
4. 建议将插件固定到浏览器右上角工具栏，方便随时查看连接状态。

### 第 2 步：在 Copilot 中打开控制台（自动配对）
1. 在 GitHub Copilot 中打开本项目，让 Copilot 打开 `majsoul-table` 画布（默认固定监听 `http://127.0.0.1:14720`）。
2. **零操作自动配对**：插件通过浏览器锁定的 `chrome-extension://` Origin 自动向本机 `127.0.0.1:14720/api/ext/pair` 完成首次安全握手，**无需手动复制 Token**。
   - 若端口 `14720` 被占用而自动切换了端口，可点击 Copilot 面板顶部 **`🔗 配对插件`** 复制配对码，粘贴到插件弹窗保存即可。
3. 配对成功后，即使关掉 Copilot 右侧面板，本地桥接 `127.0.0.1:14720` 也会继续在后台稳定在线，**只用 Chrome 内的 `◀ Agent` 侧边抽屉即可操控全局**。

### 第 3 步：在独立浏览器窗口开打
1. 在 **独立的 Chrome / Edge 窗口** 打开雀魂网页（支持中文服 `https://game.maj-soul.com/1/`、日服 `https://game.mahjongsoul.com/`、英文服 `https://mahjongsoul.game.yo-star.com/`）。
   - 💡 **防节流提示**：请把雀魂放在单独的浏览器窗口中，不要切换到同一窗口的其它标签页，以免浏览器对后台标签页降频。
2. 页面加载完成后，右边缘会出现竖排悬浮把手 **`◀ Agent`**：
   - 点击 **`◀ Agent`** 或按 **`F2`**：展开 / 折叠侧边控制台（含模式切换、模型/推理/打法配置、`⏱ 延迟统计` 与 `📚 最近复盘`）；
   - 按 **`F8`**：一键紧急暂停 / 恢复托管；
   - 点击 **`同步`**：局中刷新网页后自动通过 `ResSyncGame` 快照恢复手牌并继续同步。
3. 在 Copilot 中启动跨局常驻双 Agent（`continuous: true` 主脑 + 后台 Ponder），之后进入友人场或人机对局即可自动出牌，支持连续打完整场东风战 / 半庄战无需每局重启。

### 牌桌 HUD 颜色与来源标识说明
- **顶部提示条徽章**：
  - 🔵 **`模型名 · 实时`**：Agent 实时思考决策；
  - 🔵 **`模型名 · 预案`**：后台 Ponder 预思考队列命中（`0ms` 瞬发）；
  - 🔵 **`⚡ 快通`**：必和 / 立直摸切 / 双确认废牌（`0ms` 瞬发）；
  - 🟢 **`🤖 本地ML兜底`**：超过超时阈值（默认 8 秒）时由本地 ML 接管；
- **手牌与按钮选框**：
  - 🟢 **粗绿框**（如 `▼ 立直切 9m`、`▼ 切 3z`、`▼ 碰`）：最终执行的主选动作；
  - 🔵 **细蓝框**（如 `ML 立直9m`、`ML 默听9m`、`ML 切6p`）：本地 ML 给出不同建议（含同牌但「立直 vs 默听」不同）时的对照标示；双方意见一致时只显示一个干净绿框。

---

## 三、方式二：Electron 独立一体化桌面端

适合不依赖 Copilot、希望一个窗口搞定「雀魂 + AI 控制台 + 3D SVG 牌谱复盘」的用户。

### 第 1 步：准备本地模型配置（可选，也可启动后在界面填写）
复制 `.env.example` 为 `.env.local` 并填入你的接口信息（`.env.local` 已被 `.gitignore` 忽略，API Key 仅驻留内存永不落盘）：

```bash
cp .env.example .env.local
```

常见配置参考：
- **OpenAI 兼容接口 / 本地代理**：`MAJSOUL_LLM_PROVIDER=openai`，推荐支持 `none` 无思考模式的快速模型（如 `gpt-6-sol` / `gpt-5.6-sol-fast` / `gpt-4.1-mini`，均巡约 1.1–1.9s）；
- **本地 Ollama / vLLM**：`MAJSOUL_LLM_API_URL=http://127.0.0.1:11434/v1`，`MAJSOUL_LLM_API_KEY` 留空即可；
- **Google Gemini 原生**：`MAJSOUL_LLM_PROVIDER=gemini`，`MAJSOUL_LLM_MODEL=gemini-2.5-flash`。

### 第 2 步：启动桌面客户端
- Windows 可直接双击根目录的 **`start-desktop.cmd`**；
- 或在终端运行：
  ```bash
  npm run desktop
  ```
- 若国内网络下载 Electron 二进制较慢，安装依赖前可设置镜像：
  ```bash
  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm install
  ```

### 第 3 步：使用与快捷键
1. 左侧内置雀魂支持切换 **国际中文服 / 日服 / 英文服**，登录态自动持久化保存在 `persist:majsoul`。
2. 右侧面板默认开启 **Agent 模式** 与 **后台防休眠保活**（切到后台聊天也不会中断出牌）：
   - 在顶部下拉框切换模型后，系统会自动扫描 `.github/skills/` 预加载麻将 Skill、打法风格与自定义规则，并执行一次轻量预热握手；
   - 切换 **🎯 实时对局 / 📚 复盘库 / ⏱ 耗时监控** 三个标签页，可查看 14 张 3D SVG 手牌快照、双脑分歧过滤（`⚡ 仅看有分歧`）与自动局终总结；
   - 支持 **`F2`** 折叠右侧面板（变为右边缘 `◀ Agent` 把手）、**`F8`** 紧急暂停、**`Ctrl+R`** 热刷新控制台界面。

---

## 四、进阶配置

### 1. 自定义麻将 Skill 与打法规则
- 项目内置日麻教练 Skill：`.github/skills/riichi-mahjong-coach/SKILL.md`。
- 你可以在 `.github/skills/<你的Skill名>/SKILL.md` 或 `desktop-data/skills/<名称>.md` 放入自定义战术规则，桌面端点击 **`⚡ 预热`** 即可实时热重载生效。

### 2. 可选本地 ML 引擎（Mortal v4 ONNX）
- **开箱即用说明**：仓库**不强制依赖** Mortal v4 权重文件。未部署时，程序自动降级运行（Agent 模式正常运行，复盘库照常记录）。
- 如果你希望启用本地 ML 引擎（用于 **8 秒超时兜底**、**手牌蓝框对比** 以及 **0ms 双确认快通**），可按本地 Python ONNX 环境将 Mortal v4 模型部署到仓库下的 `models/` 与 `.venv-mortal/`（均已加入 `.gitignore`），程序启动时会自动探测并显示为已就绪。

---

## 五、常见问题（FAQ）

1. **更新代码后 Chrome 插件怎么刷新？**
   - 95% 的算法、Prompt、Skill 更新都在后端，插件无需任何操作；
   - 仅当修改了 `browser-extension/` 里的文件时，打开 `chrome://extensions/` 点击卡片右下角的 **圆形刷新图标 `↻`**，然后切回雀魂页按 **`F5`** 刷新即可（配对码与配置全部保留）。
2. **局中刷新网页后怎么恢复同步？**
   - 刷新后雀魂会自动重连并下发 `ResSyncGame` 快照，插件和桌面端均会自动捕获并恢复手牌与牌河；若需要手动重放，直接点击面板里的 **`同步` / `重新同步`** 按钮。
3. **为什么不建议用慢思考模型跑桌面端直连？**
   - 桌面端是无状态 HTTP 请求，若模型强制生成大量隐藏思考 token（单巡 10–20s），容易频繁触发 8 秒兜底；桌面端建议优先选用支持 `none` 或快速响应的模型，Copilot 原生通道则推荐使用 `gemini-4-neon (low)`。
4. **切到后台会不会掉线？**
   - Electron 桌面端已内置防休眠保活；Chrome 浏览器插件版只需把雀魂放在**独立浏览器窗口**（不切去同窗口其它标签页）即可持续稳定托管。
