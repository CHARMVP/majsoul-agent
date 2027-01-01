/**
 * Isolated-world content script bridging chrome.storage.local + Popup actions
 * to the main-world WebSocket hook (`main-world-hook.js`) on Mahjong Soul tabs.
 */
(() => {
  const MSG_CMD = "__majsoul_ext_cmd__";
  const MSG_RES = "__majsoul_ext_res__";
  const MSG_FETCH = "__majsoul_ext_fetch__";
  const MSG_FETCH_RES = "__majsoul_ext_fetch_res__";
  const DEFAULT_CFG = {
    bridgeBaseUrl: "http://127.0.0.1:14720",
    bridgeToken: "",
    enabled: true,
  };

  let reqCounter = 0;
  const pending = new Map();

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.origin !== window.location.origin) return;
    const msg = ev.data;
    if (!msg) return;
    if (msg.channel === MSG_RES && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg.payload);
      return;
    }
    // Relay /api/ws-bridge POSTs through background.js Service Worker (immune to LNA/CORS/Mixed Content!)
    if (msg.channel === MSG_FETCH && msg.id != null) {
      chrome.runtime.sendMessage({ type: "BRIDGE_POST", body: msg.body }, (res) => {
        const err = chrome.runtime.lastError;
        window.postMessage(
          {
            channel: MSG_FETCH_RES,
            id: msg.id,
            payload: err ? { ok: false, error: err.message } : res || { ok: false, error: "无响应" },
          },
          window.location.origin
        );
      });
    }
  });

  function sendToPage(type, payload = {}) {
    return new Promise((resolve) => {
      const id = ++reqCounter;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          resolve({ ok: false, error: "页面桥接响应超时" });
        }
      }, 4000);
      pending.set(id, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      window.postMessage({ channel: MSG_CMD, id, type, payload }, window.location.origin);
    });
  }

  function pushStoredConfig() {
    chrome.storage.local.get(DEFAULT_CFG, (cfg) => {
      // Enable MAIN-world observer whenever extension is enabled; background.js auto-pairs seamlessly!
      sendToPage("CONFIG", {
        enabled: cfg.enabled !== false && Boolean(cfg.bridgeBaseUrl),
        configuredKey: `${cfg.bridgeBaseUrl || ""}:${cfg.bridgeToken ? cfg.bridgeToken.length : 0}`,
      });
    });
  }

  // Push config immediately at document_start and again on DOMContentLoaded (in case main world initialized slightly later)
  pushStoredConfig();
  document.addEventListener("DOMContentLoaded", pushStoredConfig, { once: true });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local") pushStoredConfig();
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;
    if (msg.type === "GET_PAGE_STATUS") {
      sendToPage("GET_STATUS").then(sendResponse);
      return true;
    }
    if (msg.type === "RESYNC_GAME") {
      sendToPage("RESYNC").then(sendResponse);
      return true;
    }
    if (msg.type === "KICK_LOOP") {
      sendToPage("KICK").then(sendResponse);
      return true;
    }
    return false;
  });
})();
