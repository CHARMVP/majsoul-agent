/**
 * Document-start passive read-only WebSocket hook for the embedded Mahjong Soul view.
 *
 * Runs inside the preload before Unity WebGL opens its WebSocket connection so zero
 * frames (including ActionNewRound) are ever missed. Strictly read-only on WS traffic.
 */
const { webFrame } = require("electron");

const EARLY_WS_HOOK = `(() => {
  if (window.__msWs) return;
  const OrigWS = window.WebSocket;
  const notifyQueue = [];
  const historyRing = [];
  const toB64 = (buf) => {
    const u = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < u.length; i += 8192) {
      bin += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
    }
    return btoa(bin);
  };
  const NEW_ROUND_SIG = [65, 99, 116, 105, 111, 110, 78, 101, 119, 82, 111, 117, 110, 100];
  const containsNewRoundSig = (u) => {
    if (u.length < NEW_ROUND_SIG.length) return false;
    outer: for (let i = 0; i <= u.length - NEW_ROUND_SIG.length; i++) {
      if (u[i] !== 65) continue;
      for (let j = 1; j < NEW_ROUND_SIG.length; j++) {
        if (u[i + j] !== NEW_ROUND_SIG[j]) continue outer;
      }
      return true;
    }
    return false;
  };
  const pushBuf = (ab) => {
    const u = new Uint8Array(ab);
    const isNotify = u.length > 2 && u[0] === 1;
    const isSyncGame = u.length > 20 && u[0] === 3 && u.length < 524288 && containsNewRoundSig(u);
    if (isNotify || isSyncGame) {
      const item = { at: Date.now(), b64: toB64(ab) };
      notifyQueue.push(item);
      if (notifyQueue.length > 300) notifyQueue.shift();
      historyRing.push(item);
      if (historyRing.length > 1000) historyRing.shift();
    }
  };
  function HookedWS(url, protocols) {
    const ws = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
    ws.addEventListener("message", (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        pushBuf(ev.data);
      } else if (ev.data instanceof Blob) {
        ev.data.arrayBuffer().then(pushBuf);
      }
    });
    return ws;
  }
  HookedWS.prototype = OrigWS.prototype;
  HookedWS.CONNECTING = OrigWS.CONNECTING;
  HookedWS.OPEN = OrigWS.OPEN;
  HookedWS.CLOSING = OrigWS.CLOSING;
  HookedWS.CLOSED = OrigWS.CLOSED;
  window.WebSocket = HookedWS;
  window.__msWs = {
    drainNotify: () => notifyQueue.splice(0, notifyQueue.length),
    getHistory: () => historyRing.slice(),
    peekCount: () => notifyQueue.length,
  };
})();`;

try {
  webFrame.executeJavaScript(EARLY_WS_HOOK);
} catch {
  // Fallback injection also runs on dom-ready from desktop/main.mjs
}
