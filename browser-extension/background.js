/**
 * MV3 Background Service Worker for 雀魂 AI 助手 (Copilot Bridge).
 *
 * Relays `/api/ws-bridge` requests from the Mahjong Soul tab's content script
 * directly to `http://127.0.0.1:14720`, completely bypassing Chrome/Edge 142+
 * Mixed Content & Local Network Access blocks while keeping `bridgeToken` out
 * of the web page's MAIN world.
 */
const DEFAULT_CFG = {
  bridgeBaseUrl: "http://127.0.0.1:14720",
  bridgeToken: "",
  enabled: true,
};

function getStoredConfig() {
  return new Promise((resolve) => chrome.storage.local.get(DEFAULT_CFG, resolve));
}

function setStoredConfig(patch) {
  return new Promise((resolve) => chrome.storage.local.set(patch, resolve));
}

async function autoPair(baseUrl) {
  const cleanBase = String(baseUrl || DEFAULT_CFG.bridgeBaseUrl).trim().replace(/\/$/, "");
  const res = await fetch(`${cleanBase}/api/ext/pair`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Majsoul-Ext-Client": "majsoul-agent-mv3",
    },
    body: "{}",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.bridgeToken) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  const updated = {
    bridgeBaseUrl: (data.bridgeBaseUrl || cleanBase).replace(/\/$/, ""),
    bridgeToken: data.bridgeToken,
    enabled: true,
  };
  await setStoredConfig(updated);
  return updated;
}

// Automatically pair on first install and browser startup (zero manual copy/paste!)
chrome.runtime.onInstalled.addListener(() => {
  getStoredConfig().then((cfg) => {
    if (!cfg.bridgeToken) autoPair(cfg.bridgeBaseUrl).catch(() => {});
  });
});
chrome.runtime.onStartup.addListener(() => {
  getStoredConfig().then((cfg) => {
    if (!cfg.bridgeToken) autoPair(cfg.bridgeBaseUrl).catch(() => {});
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg) return false;

  if (msg.type === "AUTO_PAIR") {
    getStoredConfig()
      .then((cfg) => autoPair(msg.bridgeBaseUrl || cfg.bridgeBaseUrl))
      .then((paired) => sendResponse({ ok: true, ...paired }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  if (msg.type === "BRIDGE_API") {
    const allowedPaths = new Set(["/api/ext/state", "/api/ext/mode", "/api/ext/reset"]);
    const path = allowedPaths.has(msg.path) ? msg.path : "/api/ext/state";
    const method = msg.method === "POST" ? "POST" : "GET";
    (async () => {
      let cfg = await getStoredConfig();
      const base = (cfg.bridgeBaseUrl || DEFAULT_CFG.bridgeBaseUrl).replace(/\/$/, "");
      if (!cfg.bridgeToken) {
        try {
          cfg = await autoPair(base);
        } catch (err) {
          sendResponse({ ok: false, error: err instanceof Error ? err.message : "尚未连接到 Copilot 桥接" });
          return;
        }
      }
      const doReq = async (token) => {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: {
            "X-Majsoul-Bridge-Token": token,
            ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
          },
          ...(method === "POST" ? { body: JSON.stringify(msg.body || {}) } : {}),
        });
        const data = await res.json().catch(() => ({}));
        return { res, data };
      };
      try {
        let { res, data } = await doReq(cfg.bridgeToken);
        if (res.status === 403) {
          cfg = await autoPair(base);
          ({ res, data } = await doReq(cfg.bridgeToken));
        }
        if (!res.ok) {
          sendResponse({ ok: false, status: res.status, error: data.error || `HTTP ${res.status}` });
          return;
        }
        sendResponse({ ok: true, data });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (msg.type !== "BRIDGE_POST") return false;

  (async () => {
    let cfg = await getStoredConfig();
    if (!cfg.enabled) {
      sendResponse({ ok: false, error: "扩展已停用" });
      return;
    }
    const base = (cfg.bridgeBaseUrl || DEFAULT_CFG.bridgeBaseUrl).replace(/\/$/, "");
    if (!cfg.bridgeToken) {
      try {
        cfg = await autoPair(base);
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : "尚未连接到 Copilot 桥接" });
        return;
      }
    }

    const doPost = async (token) => {
      const res = await fetch(`${base}/api/ws-bridge`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Majsoul-Bridge-Token": token,
        },
        body: JSON.stringify(msg.body || {}),
      });
      const data = await res.json().catch(() => ({}));
      return { res, data };
    };

    try {
      let { res, data } = await doPost(cfg.bridgeToken);
      // If token rotated or stale, silently re-pair once and retry!
      if (res.status === 403) {
        cfg = await autoPair(base);
        ({ res, data } = await doPost(cfg.bridgeToken));
      }
      if (!res.ok) {
        sendResponse({ ok: false, status: res.status, error: data.error || `HTTP ${res.status}` });
        return;
      }
      sendResponse({ ok: true, data });
    } catch (err) {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  })();

  return true; // Keep message channel open for async response
});
