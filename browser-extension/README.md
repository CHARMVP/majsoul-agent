# 雀魂 AI 助手 — 浏览器插件（Chrome / Edge MV3）

用于将你日常浏览器里的雀魂网页端（`maj-soul.com` / `mahjongsoul.com` / `yo-star.com`）**零手动注入**直连到 GitHub Copilot 麻将 Agent（默认原生 `gemini-4-neon (low)` + 双 Agent Ponder）。

## 30 秒安装步骤（Chrome / Edge）

1. 在浏览器地址栏打开：
   - Chrome：`chrome://extensions/`
   - Edge：`edge://extensions/`
2. 打开右上角 **「开发者模式」**。
3. 点击 **「加载已解压的扩展程序」**，选中本仓库下的 `browser-extension` 文件夹。

## 零配置自动配对

1. 在 GitHub Copilot 里打开 `majsoul-table` 画布面板（监听 `http://127.0.0.1:14720`）。
2. 插件安装后会自动通过受 Chrome/Edge 锁定的 `chrome-extension://` Origin 完成首次自动配对，**无需手工复制粘贴配对码**！
3. 直接在独立 Chrome/Edge 窗口打开雀魂网页开局，即可自动采集牌面、渲染透明 HUD 并支持 Copilot Agent 自动出牌。
   （若使用了非默认端口，仍可在插件弹窗里粘贴 Copilot 面板的 `🔗 配对插件` 配对码手动覆盖。）

> **后台防节流提示**：将雀魂放在一个独立浏览器窗口（不要切到同窗口的其他标签页），可避免 Chrome/Edge 对后台标签页限频。
