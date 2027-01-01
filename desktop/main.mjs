/**
 * Electron All-in-One Desktop Client for Mahjong Soul AI Assistant (`majsoul-agent`).
 *
 * Layout:
 *   - Left Main WebContentsView: Mahjong Soul web client (persistent login partition)
 *     with automatic zero-touch passive WebSocket hook & click-through transparent HUD.
 *   - Right Collapsible WebContentsView (430px): Modern wide desktop console with SVG
 *     Mahjong tiles, 3-brain switcher (Mortal v4 / Agent 模式 / 本地规则), historical
 *     match replay library, and telemetry dashboard.
 *
 * Shortcuts:
 *   - F2: Toggle right console sidebar (full-screen table view vs side-by-side)
 *   - F8: Emergency Pause / Resume
 */

import { app, BrowserWindow, WebContentsView, globalShortcut, ipcMain, Menu, powerSaveBlocker } from "electron";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startDesktopServer } from "../src/server/app-server.mjs";

// Prevent Chromium from throttling Unity WebGL rAF & auto-play timers when user alt-tabs or occludes the window
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

const ALLOWED_GAME_URLS = new Set([
  "https://game.maj-soul.com/1/",
  "https://game.mahjongsoul.com/",
  "https://mahjongsoul.game.yo-star.com/",
]);

const SIDEBAR_WIDTH = 440;
const HANDLE_W = 28;
const HANDLE_H = 110;
const HANDLE_HTML = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#0f172a;}
  button{
    width:100%;height:100%;border:1px solid #38bdf8;border-right:none;border-radius:10px 0 0 10px;
    background:linear-gradient(180deg,#132238,#0f172a);color:#e2e8f0;cursor:pointer;
    display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;
    font:700 10.5px/1.05 "Segoe UI","Microsoft YaHei UI",sans-serif;padding:0;
    transition:background 0.14s,color 0.14s;
  }
  button:hover{background:#0284c7;color:#fff;}
  .arrow{font-size:10px;color:#38bdf8;}
  button:hover .arrow{color:#fff;}
</style></head><body><button id="openBtn" title="展开 Agent 控制台 (F2)"><span class="arrow">◀</span><span>A</span><span>g</span><span>e</span><span>n</span><span>t</span></button>
<script>document.getElementById("openBtn").addEventListener("click",()=>window.majsoulDesktop?.togglePanel());</script>
</body></html>`)}`;

let mainWindow = null;
let gameView = null;
let panelView = null;
let handleView = null;
let backend = null;
let panelVisible = true;
let activeGameUrl = "https://game.maj-soul.com/1/";
let powerSaveId = null;

function layoutViews() {
  if (!mainWindow || !gameView || !panelView) return;
  const [w, h] = mainWindow.getContentSize();
  const sideW = panelVisible ? Math.min(SIDEBAR_WIDTH, Math.max(340, Math.round(w * 0.3))) : 0;
  const gameW = Math.max(320, w - sideW);
  gameView.setBounds({ x: 0, y: 0, width: gameW, height: h });
  if (panelVisible) {
    panelView.setVisible(true);
    panelView.setBounds({ x: gameW, y: 0, width: sideW, height: h });
    if (handleView) handleView.setVisible(false);
  } else {
    panelView.setVisible(false);
    if (handleView) {
      handleView.setVisible(true);
      handleView.setBounds({
        x: Math.max(0, w - HANDLE_W),
        y: Math.max(40, Math.round((h - HANDLE_H) / 2)),
        width: HANDLE_W,
        height: HANDLE_H,
      });
    }
  }
}

async function injectBridgeIntoGame() {
  if (!gameView || !backend) return;
  const curUrl = gameView.webContents.getURL() || "";
  if (!curUrl.startsWith("https://")) return;
  try {
    await gameView.webContents.executeJavaScript(backend.getAutoLoopScript(), true);
  } catch {
    // Page may still be navigating; next did-finish-load retries cleanly
  }
}

async function createDesktopApp() {
  const dataDir = join(REPO_ROOT, "desktop-data", "matches");
  backend = await startDesktopServer({
    dataDir,
    initialMode: "auto", // Default to Agent auto-play mode
    initialEngine: "llm", // Default to Agent mode with 8s Mortal v4 neural fallback
  });

  mainWindow = new BrowserWindow({
    width: 1520,
    height: 860,
    minWidth: 1024,
    minHeight: 620,
    backgroundColor: "#0b0f17",
    title: "雀魂 AI 桌面助手 (majsoul-agent)",
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  Menu.setApplicationMenu(null);

  // Keep Electron awake while auto-playing in the background
  if (powerSaveId === null) {
    powerSaveId = powerSaveBlocker.start("prevent-app-suspension");
  }

  // Left main view: embedded Mahjong Soul with persistent login cookies & early WS hook
  gameView = new WebContentsView({
    webPreferences: {
      partition: "persist:majsoul",
      preload: join(__dirname, "game-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  // Right sidebar view: modern React-free SVG desktop console
  panelView = new WebContentsView({
    webPreferences: {
      preload: join(__dirname, "panel-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  // Floating right-edge expand handle (shown only while sidebar is collapsed)
  handleView = new WebContentsView({
    webPreferences: {
      preload: join(__dirname, "panel-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.contentView.addChildView(gameView);
  mainWindow.contentView.addChildView(panelView);
  mainWindow.contentView.addChildView(handleView);
  layoutViews();

  mainWindow.on("resize", layoutViews);
  mainWindow.on("closed", () => {
    mainWindow = null;
    gameView = null;
    panelView = null;
    handleView = null;
  });

  gameView.webContents.on("did-finish-load", () => {
    injectBridgeIntoGame();
  });

  panelView.webContents.on("before-input-event", (event, input) => {
    if ((input.control || input.meta) && input.key.toLowerCase() === "r") {
      event.preventDefault();
      panelView.webContents.reloadIgnoringCache();
    }
  });

  // Load views
  panelView.webContents.loadURL(backend.url);
  handleView.webContents.loadURL(HANDLE_HTML);
  gameView.webContents.loadURL(activeGameUrl);

  // IPC controls from right console sidebar
  ipcMain.handle("desktop:switch-region", (_ev, url) => {
    if (ALLOWED_GAME_URLS.has(url) && gameView) {
      activeGameUrl = url;
      gameView.webContents.loadURL(url);
      return { ok: true };
    }
    return { ok: false };
  });

  ipcMain.handle("desktop:reload-game", () => {
    if (gameView) gameView.webContents.reload();
    return { ok: true };
  });

  ipcMain.handle("desktop:resync-game", async () => {
    if (!gameView) return { ok: false };
    try {
      const hasLoop = await gameView.webContents.executeJavaScript(
        "Boolean(window.__msAutoLoop && window.__msAutoLoop.resync)",
        true
      );
      if (!hasLoop) await injectBridgeIntoGame();
      return await gameView.webContents.executeJavaScript(
        "window.__msAutoLoop && window.__msAutoLoop.resync ? window.__msAutoLoop.resync() : { ok: false }",
        true
      );
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  ipcMain.handle("desktop:toggle-panel", () => {
    panelVisible = !panelVisible;
    layoutViews();
    return { panelVisible };
  });

  // Convenient keyboard shortcuts
  globalShortcut.register("F2", () => {
    panelVisible = !panelVisible;
    layoutViews();
  });
  globalShortcut.register("F8", async () => {
    if (!backend) return;
    try {
      const res = await fetch(`${backend.url}api/state`);
      const data = await res.json();
      await fetch(`${backend.url}api/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused: !data?.state?.paused }),
      });
    } catch {}
  });
}

app.whenReady().then(createDesktopApp);

app.on("window-all-closed", async () => {
  globalShortcut.unregisterAll();
  if (powerSaveId !== null && powerSaveBlocker.isStarted(powerSaveId)) {
    powerSaveBlocker.stop(powerSaveId);
    powerSaveId = null;
  }
  if (backend) {
    await backend.close().catch(() => {});
    backend = null;
  }
  app.quit();
});
