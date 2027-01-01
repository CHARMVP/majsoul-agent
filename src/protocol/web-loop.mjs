/**
 * Local 0-LLM browser auto-play loop generator for Mahjong Soul WebGL.
 *
 * Connects the passive read-only WebSocket frame observer (`window.__msWs`)
 * to the local loopback Canvas bridge (`POST /api/ws-bridge`) and executes
 * returned normalized `TouchEvent` steps directly on `#unity-canvas` without
 * stealing OS focus or invoking any LLM round-trip.
 *
 * Guardrails:
 *  - Authenticated via per-panel random 128-bit token (`X-Majsoul-Bridge-Token`).
 *  - Strictly read-only on WebSocket traffic (never modifies/sends WS packets).
 *  - Immediately yields when the Canvas panel is paused or in `suggest` mode.
 *  - Deduplicates actions by `ActionPrototype.step` so each turn executes once.
 */

export const ALLOWED_WEB_ORIGINS = new Set([
  "https://game.maj-soul.com",
  "https://mahjongsoul.game.yo-star.com",
  "https://game.mahjongsoul.com",
]);

/**
 * Generates an idempotent JavaScript snippet to run inside the shared Majsoul
 * browser tab. Installs `window.__msWs`, `window.__msTouch`, and `window.__msAutoLoop`.
 */
export function buildBrowserAutoLoopScript({
  bridgeUrl,
  bridgeToken,
  pollIntervalMs = 60,
  actionDelayMs = 450,
  buttonDelayMs = 950,
  retryAfterMs = 1500,
  maxRetriesPerStep = 6,
  autoStart = true,
  kickoffCurrentPlan = false,
} = {}) {
  if (!bridgeUrl || !bridgeToken) {
    throw new Error("缺少本地桥接地址 bridgeUrl 或鉴权令牌 bridgeToken");
  }
  const cfg = JSON.stringify({
    bridgeUrl,
    bridgeToken,
    pollIntervalMs: Math.max(100, Number(pollIntervalMs) || 220),
    actionDelayMs: Math.max(120, Number(actionDelayMs) || 360),
    buttonDelayMs: Math.max(200, Number(buttonDelayMs) || 560),
    retryAfterMs: Math.max(450, Number(retryAfterMs) || 650),
    maxRetriesPerStep: Math.max(0, Number(maxRetriesPerStep) || 2),
    autoStart: Boolean(autoStart),
    kickoffCurrentPlan: Boolean(kickoffCurrentPlan),
  });

  return `(() => {
  const CFG = ${cfg};

  // 1. Passive read-only WebSocket observer (preserves existing hook/buffer)
  if (!window.__msWs) {
    const OrigWS = window.WebSocket;
    const state = {
      installedAt: Date.now(),
      sockets: [],
      frames: [],
      totalFrames: 0,
      toBase64(buf) {
        const bytes = new Uint8Array(buf);
        let bin = "";
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin);
      },
      pushFrame(wsIdx, dir, data) {
        if (data instanceof ArrayBuffer) {
          state.totalFrames++;
          if (state.frames.length >= 600) state.frames.shift();
          state.frames.push({ wsIdx, dir, at: Date.now(), len: data.byteLength, b64: state.toBase64(data) });
        } else if (data instanceof Blob) {
          data.arrayBuffer().then((ab) => state.pushFrame(wsIdx, dir, ab));
        }
      },
      drain() {
        const out = state.frames.splice(0, state.frames.length);
        return { totalFrames: state.totalFrames, sockets: state.sockets.map((s) => ({ url: s.url, readyState: s.ws.readyState, inCount: s.inCount })), frames: out };
      },
      drainNotify() {
        const all = state.frames.splice(0, state.frames.length);
        return all.filter((f) => f.b64 && f.b64.startsWith("AQ")).map((f) => ({ b64: f.b64, at: f.at }));
      },
    };
    function WrappedWebSocket(url, protocols) {
      const ws = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
      const idx = state.sockets.length;
      const entry = { idx, url: String(url).replace(/\\?.*$/, ""), ws, inCount: 0 };
      state.sockets.push(entry);
      ws.addEventListener("message", (ev) => {
        entry.inCount++;
        state.pushFrame(idx, "in", ev.data);
      });
      return ws;
    }
    WrappedWebSocket.prototype = OrigWS.prototype;
    Object.setPrototypeOf(WrappedWebSocket, OrigWS);
    window.WebSocket = WrappedWebSocket;
    window.__msWs = state;
  } else if (!window.__msWs.drainNotify) {
    window.__msWs.drainNotify = function () {
      const all = this.frames.splice(0, this.frames.length);
      return all.filter((f) => f.b64 && f.b64.startsWith("AQ")).map((f) => ({ b64: f.b64, at: f.at }));
    };
  }

  // 2. Zero-focus-stealing TouchEvent executor on #unity-canvas
  if (!window.__msTouch) {
    window.__msTouch = {
      _mk(c, id, x, y) {
        return new Touch({
          identifier: id, target: c,
          clientX: x, clientY: y,
          pageX: x + window.scrollX, pageY: y + window.scrollY,
          screenX: x, screenY: y,
          radiusX: 2, radiusY: 2, force: 1,
        });
      },
      async tap(nx, ny, waitMs = 0) {
        const c = document.querySelector("#unity-canvas");
        if (!c) throw new Error("未找到 #unity-canvas");
        const r = c.getBoundingClientRect();
        const x = Math.round(r.left + r.width * nx);
        const y = Math.round(r.top + r.height * ny);
        const id = Math.floor(Math.random() * 10000);
        const prevActStartedAt = Date.now();
        const t = this._mk(c, id, x, y);
        c.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, composed: true, touches: [t], targetTouches: [t], changedTouches: [t] }));
        await new Promise((res) => setTimeout(res, 70));
        c.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true, composed: true, touches: [], targetTouches: [], changedTouches: [t] }));
        const prevActEndedAt = Date.now();
        if (waitMs > 0) await new Promise((res) => setTimeout(res, waitMs));
        return { kind: "tap", x, y, prevActStartedAt, prevActEndedAt, prevGameActMs: prevActEndedAt - prevActStartedAt };
      },
      async swipe(nx, ny = 0.9225, waitMs = 0) {
        const c = document.querySelector("#unity-canvas");
        if (!c) throw new Error("未找到 #unity-canvas");
        const r = c.getBoundingClientRect();
        const x = Math.round(r.left + r.width * nx);
        const y0 = Math.round(r.top + r.height * ny);
        const y1 = Math.round(r.top + r.height * 0.64);
        const id = Math.floor(Math.random() * 10000);
        const prevActStartedAt = Date.now();
        const t0 = this._mk(c, id, x, y0);
        c.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, composed: true, touches: [t0], targetTouches: [t0], changedTouches: [t0] }));
        for (let i = 1; i <= 4; i++) {
          await new Promise((res) => setTimeout(res, 22));
          const ti = this._mk(c, id, x, Math.round(y0 + ((y1 - y0) * i) / 4));
          c.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, cancelable: true, composed: true, touches: [ti], targetTouches: [ti], changedTouches: [ti] }));
        }
        await new Promise((res) => setTimeout(res, 22));
        const tEnd = this._mk(c, id, x, y1);
        c.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true, composed: true, touches: [], targetTouches: [], changedTouches: [tEnd] }));
        const prevActEndedAt = Date.now();
        if (waitMs > 0) await new Promise((res) => setTimeout(res, waitMs));
        return { kind: "swipe", x, y0, y1, prevActStartedAt, prevActEndedAt, prevGameActMs: prevActEndedAt - prevActStartedAt };
      },
    };
  }

  // 2.5. Click-through In-Game Transparent HUD Overlay (auto-aligned to #unity-canvas)
  if (!window.__msHud) {
    const hud = {
      root: null,
      ensure() {
        if (this.root && document.body.contains(this.root)) return this.root;
        const el = document.createElement("div");
        el.id = "ms-ai-hud";
        el.style.cssText =
          "position:fixed;inset:0;pointer-events:none;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;";
        document.body.appendChild(el);
        this.root = el;
        return el;
      },
      clear() {
        if (this.root) this.root.innerHTML = "";
      },
      esc(s) {
        return String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
      },
      render(hudData) {
        const root = this.ensure();
        if (!hudData || hudData.enabled === false) {
          root.innerHTML = "";
          return;
        }
        const c = document.querySelector("#unity-canvas");
        if (!c) {
          root.innerHTML = "";
          return;
        }
        const r = c.getBoundingClientRect();
        if (r.width < 100 || r.height < 60) {
          root.innerHTML = "";
          return;
        }

        const parts = [];
        // 1) Compact Learning Strip positioned in the top letterbox above #unity-canvas (zero table occlusion!)
        const stripTop = r.top >= 78 ? Math.max(8, Math.round(r.top - 72)) : Math.round(r.top + 8);
        const stripW = Math.min(Math.round(r.width - 16), 920);
        const stripLeft = Math.round(r.left + (r.width - stripW) / 2);
        const engLabel =
          hudData.engine === "llm"
            ? hudData.model || "Agent"
            : { local: "本地规则", mortal: "Mortal v4" }[hudData.engine] || hudData.engine || "AI";
        // Keep top HUD strip visually calm (disagreements are recorded in the review journal, no red alarm on table!)
        const badgeColor = hudData.engine === "mortal" ? "#3fb950" : "#58a6ff";
        const headline = hudData.headline || "等待牌局...";
        const whyTxt = hudData.why || "";
        const effTxt = hudData.effect || "";
        const metaTag = hudData.category ? " · " + hudData.category : "";
        const diffTag = "";

        parts.push(
          '<div style="position:fixed;left:' + stripLeft + "px;top:" + stripTop + "px;width:" + stripW +
            'px;background:rgba(13,17,23,0.86);backdrop-filter:blur(6px);color:#f0f6fc;border:1px solid ' + badgeColor +
            ';border-radius:10px;padding:7px 12px;box-shadow:0 6px 20px rgba(0,0,0,0.4);line-height:1.35;">' +
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:13px;font-weight:700;">' +
              '<span><span style="display:inline-block;background:' + badgeColor + ';color:#0d1117;padding:1px 7px;border-radius:999px;font-size:11px;margin-right:6px;">' +
              this.esc(engLabel) + "</span>" + this.esc(headline) + '<span style="color:#8b949e;font-weight:500;font-size:12px;">' + this.esc(metaTag) + "</span>" + diffTag + "</span>" +
              (hudData.paused ? '<span style="color:#f85149;font-size:11px;">已暂停</span>' : "") +
            "</div>" +
            (whyTxt || effTxt
              ? '<div style="font-size:11.5px;color:#c9d1d9;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' +
                (whyTxt ? '<strong style="color:#79c0ff;">因:</strong> ' + this.esc(whyTxt) : "") +
                (whyTxt && effTxt ? ' <span style="color:#6e7681;margin:0 5px;">|</span> ' : "") +
                (effTxt ? '<strong style="color:#56d364;">下步:</strong> ' + this.esc(effTxt) : "") +
                "</div>"
              : "") +
          "</div>"
        );

        // 2) Runner-up & Primary Tile / Button Markers aligned directly over #unity-canvas
        const markers = Array.isArray(hudData.markers) ? hudData.markers : [];
        for (const m of markers) {
          if (typeof m.normX !== "number" || typeof m.normY !== "number") continue;
          const cx = Math.round(r.left + r.width * m.normX);
          const cy = Math.round(r.top + r.height * m.normY);
          const isBtn = m.kind === "button";
          const bw = Math.round(r.width * (isBtn ? 0.12 : 0.048));
          const bh = Math.round(r.height * (isBtn ? 0.095 : 0.125));
          const color = m.primary ? "#3fb950" : "#58a6ff";
          const bg = m.primary ? "rgba(63,185,80,0.18)" : "rgba(88,166,255,0.10)";
          parts.push(
            '<div style="position:fixed;left:' + (cx - Math.round(bw / 2)) + "px;top:" + (cy - Math.round(bh / 2)) +
              "px;width:" + bw + "px;height:" + bh + "px;border:" + (m.primary ? "2.5px" : "1.5px") + " solid " + color +
              ";background:" + bg + ';border-radius:6px;box-sizing:border-box;">' +
              '<div style="position:absolute;left:50%;top:-22px;transform:translateX(-50%);background:' + color +
                ';color:#0d1117;font-size:10.5px;font-weight:700;padding:1px 6px;border-radius:4px;white-space:nowrap;box-shadow:0 2px 6px rgba(0,0,0,0.35);">' +
                this.esc(m.label || (m.primary ? "▼ 推荐" : "备选")) +
              "</div></div>"
          );
        }

        root.innerHTML = parts.join("");
      },
    };
    window.__msHud = hud;
  }

  // 3. Stop any previous loop cleanly before installing/updating config
  if (window.__msAutoLoop && typeof window.__msAutoLoop.stop === "function") {
    window.__msAutoLoop.stop();
  }

  const loop = {
    running: false,
    busy: false,
    timer: null,
    bridgeUrl: CFG.bridgeUrl,
    bridgeToken: CFG.bridgeToken,
    pollIntervalMs: CFG.pollIntervalMs,
    actionDelayMs: CFG.actionDelayMs,
    buttonDelayMs: CFG.buttonDelayMs,
    retryAfterMs: CFG.retryAfterMs,
    maxRetriesPerStep: CFG.maxRetriesPerStep,
    lastActedStep: -1,
    lastActedPlanId: null,
    lastActedSteps: null,
    lastActedActionType: null,
    lastActedAt: 0,
    lastPollAt: 0,
    lastMode: null,
    lastPaused: null,
    retriesForStep: 0,
    lastActTiming: null,
    awaitingLlm: false,
    turnsExecuted: 0,
    retriesExecuted: 0,
    roundEndedCount: 0,
    errors: [],
    lastResponse: null,
    pendingKickoff: CFG.kickoffCurrentPlan,

    async executeSteps(steps, actionType = null) {
      const startedAt = Date.now();
      const interStepMs = ["riichi", "chi", "pon", "kan"].includes(actionType) ? 650 : 420;
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        const isTileSwipe =
          (typeof s.normY === "number" && s.normY >= 0.85 && s.normX >= 0.1 && s.normX <= 0.88) ||
          (s.kind === "drag" && typeof s.toY === "number" && s.toY < s.y - 30);
        if (isTileSwipe) {
          await window.__msTouch.swipe(s.normX, s.normY, 0);
        } else {
          await window.__msTouch.tap(s.normX, s.normY, 0);
        }
        if (i + 1 < steps.length) {
          await new Promise((res) => setTimeout(res, interStepMs));
        }
      }
      const endedAt = Date.now();
      return { prevActStartedAt: startedAt, prevActEndedAt: endedAt, prevGameActMs: endedAt - startedAt };
    },

    kick() {
      loop.lastActedStep = -1;
      loop.lastActedPlanId = null;
      loop.lastActedSteps = null;
      loop.lastActedActionType = null;
      loop.retriesForStep = 0;
      loop.pendingKickoff = true;
    },

    async tick() {
      if (!loop.running || loop.busy) return;
      const frames = window.__msWs.drainNotify();
      const doKickoff = loop.pendingKickoff;
      const pollLlmPlan = loop.awaitingLlm;
      const nowTs = Date.now();
      // Heartbeat poll every 1.2s while it's still our turn so manual pause/resume,
      // suggest->auto switches, or model/engine changes NEVER stall waiting for a WS frame!
      const heartbeatPoll =
        Boolean(loop.lastResponse && loop.lastResponse.isMyTurn && !loop.lastResponse.roundEnded) &&
        nowTs - loop.lastPollAt >= 1200;

      // Self-healing retry: if an action was dispatched while Unity was still animating
      // and no new WebSocket frames arrived within retryAfterMs, re-dispatch cleanly.
      // CRITICAL for Riichi: after Step 0 clicks [立直], the same coordinate becomes [取消]!
      // So on odd retries of a 2-step Riichi plan, retry ONLY Step 1 (the tile swipe) first
      // instead of blindly toggling [取消] and cancelling Riichi!
      if (frames.length === 0 && !doKickoff && !pollLlmPlan && !heartbeatPoll) {
        if (
          loop.lastActedSteps &&
          loop.lastActedSteps.length > 0 &&
          loop.retriesForStep < loop.maxRetriesPerStep &&
          nowTs - loop.lastActedAt >= loop.retryAfterMs
        ) {
          loop.busy = true;
          try {
            loop.retriesForStep++;
            loop.retriesExecuted++;
            const isTwoStepPopup = ["riichi", "chi", "pon", "kan"].includes(loop.lastActedActionType);
            const retrySteps =
              isTwoStepPopup &&
              loop.lastActedSteps.length === 2 &&
              loop.retriesForStep % 2 === 1
                ? [loop.lastActedSteps[1]]
                : loop.lastActedSteps;
            loop.lastActTiming = await loop.executeSteps(retrySteps, loop.lastActedActionType);
            loop.lastActedAt = Date.now();
          } catch (err) {
            loop.errors.push({ at: Date.now(), msg: String(err) });
          } finally {
            loop.busy = false;
          }
        }
        return;
      }

      loop.busy = true;
      loop.pendingKickoff = false;
      loop.lastPollAt = nowTs;
      try {
        const now = Date.now();
        const timings = {};
        if (loop.lastActTiming) {
          timings.prevActStartedAt = loop.lastActTiming.prevActStartedAt;
          timings.prevActEndedAt = loop.lastActTiming.prevActEndedAt;
          const newestAt = frames.length ? frames[frames.length - 1].at : now;
          if (newestAt >= loop.lastActTiming.prevActEndedAt) {
            timings.oppWaitMs = newestAt - loop.lastActTiming.prevActEndedAt;
          }
        }

        const res = await fetch(loop.bridgeUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Majsoul-Bridge-Token": loop.bridgeToken,
          },
          body: JSON.stringify({
            wsFrames: frames,
            requestCurrentPlan: doKickoff || pollLlmPlan || heartbeatPoll,
            timings,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
        if (window.__msHud) window.__msHud.render(data.hud);
        if (data.needsResync && window.__msWs && typeof window.__msWs.getHistory === "function" && window.__msWs.getHistory().length > 0 && Date.now() - (loop.lastAutoResyncAt || 0) >= 3000) {
          loop.lastAutoResyncAt = Date.now();
          loop.busy = false;
          await loop.resync();
          return;
        }
        loop.awaitingLlm = Boolean(data.awaitingLlmDecision);

        // If user just unpaused or switched suggest -> auto, allow re-executing the current turn!
        const resumedToAuto =
          (loop.lastPaused === true && !data.paused) ||
          (loop.lastMode && loop.lastMode !== "auto" && data.mode === "auto");
        loop.lastPaused = Boolean(data.paused);
        loop.lastMode = data.mode || null;
        if (resumedToAuto) {
          loop.lastActedStep = -1;
          loop.lastActedPlanId = null;
          loop.retriesForStep = 0;
        }

        loop.lastResponse = {
          at: Date.now(),
          engine: data.engine,
          shouldAct: data.shouldAct,
          awaitingLlmDecision: loop.awaitingLlm,
          paused: data.paused,
          mode: data.mode,
          isMyTurn: data.isMyTurn,
          roundEnded: data.roundEnded,
          lastStep: data.lastStep,
          actionType: data.actionType,
          tile: data.tile,
          summary: data.summary,
        };

        if (data.roundEnded || (!data.shouldAct && !loop.awaitingLlm)) {
          loop.lastActedSteps = null;
          loop.lastActedActionType = null;
          loop.retriesForStep = 0;
        }
        if (data.roundEnded) {
          loop.awaitingLlm = false;
          loop.lastActedStep = -1;
          loop.lastActedPlanId = null;
          loop.lastActTiming = null;
          loop.roundEndedCount++;
          return;
        }

        const stepKey = typeof data.lastStep === "number" ? data.lastStep : -1;
        const planChanged = Boolean(data.planId && loop.lastActedPlanId && data.planId !== loop.lastActedPlanId);
        const alreadyActed =
          !planChanged &&
          ((stepKey >= 0 && stepKey === loop.lastActedStep) ||
            (data.planId && data.planId === loop.lastActedPlanId));

        if (data.shouldAct && !alreadyActed && Array.isArray(data.steps) && data.steps.length > 0) {
          if (stepKey >= 0) loop.lastActedStep = stepKey;
          if (data.planId) loop.lastActedPlanId = data.planId;
          loop.lastActedSteps = data.steps;
          loop.lastActedActionType = data.actionType || null;
          loop.retriesForStep = 0;
          loop.awaitingLlm = false;
          const needsButtonAnim = data.actionType && data.actionType !== "discard";
          const fallbackDelay = needsButtonAnim ? loop.buttonDelayMs : loop.actionDelayMs;
          const delay = typeof data.animDelayMs === "number" ? Math.max(0, data.animDelayMs) : fallbackDelay;
          if (delay > 0) {
            await new Promise((res) => setTimeout(res, delay));
          }
          if (!loop.running) return;
          loop.lastActTiming = await loop.executeSteps(data.steps, data.actionType);
          loop.lastActedAt = Date.now();
          loop.turnsExecuted++;
        }
      } catch (err) {
        loop.errors.push({ at: Date.now(), msg: String(err) });
        if (loop.errors.length > 20) loop.errors.shift();
      } finally {
        loop.busy = false;
      }
    },

    async resync() {
      const hist = window.__msWs && typeof window.__msWs.getHistory === "function" ? window.__msWs.getHistory() : [];
      if (window.__msWs) window.__msWs.drainNotify();
      loop.lastActedStep = -1;
      loop.lastActedPlanId = null;
      loop.lastActedSteps = null;
      loop.retriesForStep = 0;
      loop.awaitingLlm = false;
      if (hist.length === 0) return { ok: false, replayed: 0 };
      loop.busy = true;
      try {
        const res = await fetch(loop.bridgeUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Majsoul-Bridge-Token": loop.bridgeToken,
          },
          body: JSON.stringify({ wsFrames: hist, resetWsTracker: true, requestCurrentPlan: true }),
        });
        const data = await res.json();
        if (res.ok) {
          if (window.__msHud) window.__msHud.render(data.hud);
          loop.awaitingLlm = Boolean(data.awaitingLlmDecision);
          loop.lastPollAt = Date.now();
          loop.lastPaused = Boolean(data.paused);
          loop.lastMode = data.mode || null;
          loop.lastResponse = {
            at: Date.now(),
            engine: data.engine,
            shouldAct: data.shouldAct,
            awaitingLlmDecision: loop.awaitingLlm,
            paused: data.paused,
            mode: data.mode,
            isMyTurn: data.isMyTurn,
            roundEnded: data.roundEnded,
            lastStep: data.lastStep,
            actionType: data.actionType,
            tile: data.tile,
          };
          if (data.shouldAct && Array.isArray(data.steps) && data.steps.length > 0) {
            if (typeof data.lastStep === "number" && data.lastStep >= 0) loop.lastActedStep = data.lastStep;
            if (data.planId) loop.lastActedPlanId = data.planId;
            loop.lastActedSteps = data.steps;
            loop.lastActedActionType = data.actionType || null;
            loop.retriesForStep = 0;
            loop.lastActTiming = await loop.executeSteps(data.steps, data.actionType);
            loop.lastActedAt = Date.now();
            loop.turnsExecuted++;
          } else {
            loop.pendingKickoff = Boolean(data.awaitingLlmDecision);
          }
        }
        return { ok: res.ok, replayed: hist.length, isMyTurn: Boolean(data.isMyTurn), lastStep: data.lastStep };
      } catch (err) {
        return { ok: false, error: String(err) };
      } finally {
        loop.busy = false;
      }
    },

    start() {
      if (loop.running) return loop.status();
      loop.running = true;
      loop.timer = setInterval(() => { loop.tick(); }, loop.pollIntervalMs);
      loop.tick();
      return loop.status();
    },

    stop() {
      loop.running = false;
      if (loop.timer) {
        clearInterval(loop.timer);
        loop.timer = null;
      }
      if (window.__msHud) window.__msHud.clear();
      return loop.status();
    },

    status() {
      return {
        running: loop.running,
        busy: loop.busy,
        turnsExecuted: loop.turnsExecuted,
        retriesExecuted: loop.retriesExecuted,
        roundEndedCount: loop.roundEndedCount,
        lastActedStep: loop.lastActedStep,
        lastResponse: loop.lastResponse,
        errorCount: loop.errors.length,
        lastError: loop.errors.length ? loop.errors[loop.errors.length - 1] : null,
        wsBufferedFrames: window.__msWs ? window.__msWs.frames.length : 0,
      };
    },
  };

  window.__msAutoLoop = loop;
  return CFG.autoStart ? loop.start() : loop.status();
})();`;
}
