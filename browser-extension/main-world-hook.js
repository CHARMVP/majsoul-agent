/**
 * Main-world document_start passive WebSocket observer, click-through HUD,
 * and TouchEvent executor for Mahjong Soul (雀魂) + GitHub Copilot Bridge.
 *
 * Strictly read-only on WebSocket traffic (never sends or modifies WS frames).
 * Receives bridge URL/token & resync commands from `content-bridge.js` via
 * same-origin `window.postMessage`.
 */
(() => {
  if (window.__msExtHookInstalled) return;
  window.__msExtHookInstalled = true;

  const MSG_CMD = "__majsoul_ext_cmd__";
  const MSG_RES = "__majsoul_ext_res__";
  const MSG_FETCH = "__majsoul_ext_fetch__";
  const MSG_FETCH_RES = "__majsoul_ext_fetch_res__";

  let fetchSeq = 0;
  const pendingFetch = new Map();

  function bridgePost(body) {
    return new Promise((resolve, reject) => {
      const id = ++fetchSeq;
      const timer = setTimeout(() => {
        if (pendingFetch.has(id)) {
          pendingFetch.delete(id);
          reject(new Error("本地桥接请求超时"));
        }
      }, 15000);
      pendingFetch.set(id, (payload) => {
        clearTimeout(timer);
        if (payload && payload.ok) resolve(payload.data);
        else reject(new Error((payload && payload.error) || "本地桥接失败"));
      });
      window.postMessage({ channel: MSG_FETCH, id, body }, window.location.origin);
    });
  }

  // 1. Passive read-only WebSocket observer (installed before Unity connects)
  const OrigWS = window.WebSocket;
  const notifyQueue = [];
  const historyRing = [];
  let totalFrames = 0;

  const toB64 = (buf) => {
    const u = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < u.length; i += 8192) {
      bin += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
    }
    return btoa(bin);
  };

  const NEW_ROUND_SIG = [65, 99, 116, 105, 111, 110, 78, 101, 119, 82, 111, 117, 110, 100]; // "ActionNewRound"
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
    // For type=3 responses, capture ANY frame containing "ActionNewRound" (up to 512KB) so
    // mid-game reconnect snapshots are NEVER dropped regardless of size, while ignoring lobby bloat!
    const isSyncGame = u.length > 20 && u[0] === 3 && u.length < 524288 && containsNewRoundSig(u);
    if (isNotify || isSyncGame) {
      totalFrames++;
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
  Object.setPrototypeOf(HookedWS, OrigWS);
  window.WebSocket = HookedWS;

  window.__msWs = {
    drainNotify: () => notifyQueue.splice(0, notifyQueue.length),
    getHistory: () => historyRing.slice(),
    peekCount: () => notifyQueue.length,
    getTotalFrames: () => totalFrames,
  };

  // 2. Zero-focus-stealing TouchEvent executor on #unity-canvas
  const touch = {
    _mk(c, id, x, y) {
      return new Touch({
        identifier: id,
        target: c,
        clientX: x,
        clientY: y,
        pageX: x + window.scrollX,
        pageY: y + window.scrollY,
        screenX: x,
        screenY: y,
        radiusX: 2,
        radiusY: 2,
        force: 1,
      });
    },
    async tap(nx, ny) {
      const c = document.querySelector("#unity-canvas");
      if (!c) throw new Error("未找到 #unity-canvas");
      const r = c.getBoundingClientRect();
      const x = Math.round(r.left + r.width * nx);
      const y = Math.round(r.top + r.height * ny);
      const id = Math.floor(Math.random() * 10000);
      const t0 = Date.now();
      const t = this._mk(c, id, x, y);
      c.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, composed: true, touches: [t], targetTouches: [t], changedTouches: [t] }));
      await new Promise((res) => setTimeout(res, 70));
      c.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true, composed: true, touches: [], targetTouches: [], changedTouches: [t] }));
      const t1 = Date.now();
      return { prevActStartedAt: t0, prevActEndedAt: t1, prevGameActMs: t1 - t0 };
    },
    async swipe(nx, ny = 0.9225) {
      const c = document.querySelector("#unity-canvas");
      if (!c) throw new Error("未找到 #unity-canvas");
      const r = c.getBoundingClientRect();
      const x = Math.round(r.left + r.width * nx);
      const y0 = Math.round(r.top + r.height * ny);
      const y1 = Math.round(r.top + r.height * 0.64);
      const id = Math.floor(Math.random() * 10000);
      const t0 = Date.now();
      const startTouch = this._mk(c, id, x, y0);
      c.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, composed: true, touches: [startTouch], targetTouches: [startTouch], changedTouches: [startTouch] }));
      for (let i = 1; i <= 4; i++) {
        await new Promise((res) => setTimeout(res, 22));
        const ti = this._mk(c, id, x, Math.round(y0 + ((y1 - y0) * i) / 4));
        c.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, cancelable: true, composed: true, touches: [ti], targetTouches: [ti], changedTouches: [ti] }));
      }
      await new Promise((res) => setTimeout(res, 22));
      const endTouch = this._mk(c, id, x, y1);
      c.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true, composed: true, touches: [], targetTouches: [], changedTouches: [endTouch] }));
      const t1 = Date.now();
      return { prevActStartedAt: t0, prevActEndedAt: t1, prevGameActMs: t1 - t0 };
    },
  };
  window.__msTouch = touch;

  // 3. Click-through transparent HUD overlay aligned to #unity-canvas
  const hud = {
    el: null,
    ensure() {
      if (this.el && document.body && document.body.contains(this.el)) return this.el;
      if (!document.body) return null;
      const old = document.getElementById("__ms_hud_overlay__");
      if (old) old.remove();
      const div = document.createElement("div");
      div.id = "__ms_hud_overlay__";
      div.style.cssText =
        'position:fixed;inset:0;pointer-events:none;z-index:2147483640;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif;';
      document.body.appendChild(div);
      this.el = div;
      return div;
    },
    clear() {
      if (this.el) this.el.innerHTML = "";
    },
    esc(s) {
      return String(s == null ? "" : s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
    },
    render(hudData) {
      const root = this.ensure();
      if (!root) return;
      if (!hudData || hudData.enabled === false) {
        root.innerHTML = "";
        return;
      }
      const canvas = document.querySelector("#unity-canvas");
      if (!canvas) {
        root.innerHTML = "";
        return;
      }
      const r = canvas.getBoundingClientRect();
      if (r.width < 200 || r.height < 120) {
        root.innerHTML = "";
        return;
      }

      const parts = [];
      const stripTop = r.top >= 78 ? Math.max(8, Math.round(r.top - 72)) : Math.round(r.top + 8);
      const stripW = Math.min(Math.round(r.width - 16), 920);
      const stripLeft = Math.round(r.left + (r.width - stripW) / 2);
      const srcMap = {
        agent: (hudData.model || "Agent") + " · 实时",
        ponder: (hudData.model || "Agent") + " · 预案",
        fast: "⚡ 快通",
        ml_fallback: "🤖 本地ML兜底",
        ml: "🤖 本地ML",
      };
      const engLabel =
        srcMap[hudData.source] ||
        (hudData.engine === "llm"
          ? hudData.model || "Agent"
          : hudData.engine === "mortal"
            ? "🤖 本地ML"
            : hudData.engine || "Agent");
      // Keep top HUD strip visually calm: green for local ML, sky blue for Agent/Ponder/Fast
      const isMlBar = hudData.engine === "mortal" || hudData.source === "ml_fallback" || hudData.source === "ml";
      const badgeColor = isMlBar ? "#3fb950" : "#58a6ff";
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

      for (const m of Array.isArray(hudData.markers) ? hudData.markers : []) {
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

  // 4. Auto-play bridge loop (managed by extension config)
  const loop = {
    enabled: false,
    bridgeBaseUrl: "",
    bridgeToken: "",
    running: false,
    busy: false,
    timer: null,
    pollIntervalMs: 80,
    actionDelayMs: 450,
    buttonDelayMs: 950,
    retryAfterMs: 1500,
    maxRetriesPerStep: 6,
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
    pendingKickoff: false,
    lastAutoResyncAt: 0,
    turnsExecuted: 0,
    lastError: null,
    lastResponse: null,

    configuredKey: "",

    configure({ enabled, configuredKey }) {
      const nextKey = typeof configuredKey === "string" ? configuredKey : "";
      const changed = nextKey !== this.configuredKey;
      this.configuredKey = nextKey;
      this.enabled = Boolean(enabled);
      this.lastError = null;

      if (this.enabled) {
        if (!this.running) this.start();
        if (changed && historyRing.length > 0) {
          this.resync();
        } else {
          this.pendingKickoff = true;
        }
      } else {
        this.stop();
        hud.clear();
      }
    },

    async executeSteps(steps, actionType = null) {
      const startedAt = Date.now();
      const interStepMs = ["riichi", "chi", "pon", "kan"].includes(actionType) ? 650 : 420;
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        const isTileSwipe =
          (typeof s.normY === "number" && s.normY >= 0.85 && s.normX >= 0.1 && s.normX <= 0.88) ||
          (s.kind === "drag" && typeof s.toY === "number" && s.toY < s.y - 30);
        if (isTileSwipe) {
          await touch.swipe(s.normX, s.normY);
        } else {
          await touch.tap(s.normX, s.normY);
        }
        if (i + 1 < steps.length) {
          await new Promise((res) => setTimeout(res, interStepMs));
        }
      }
      const endedAt = Date.now();
      return { prevActStartedAt: startedAt, prevActEndedAt: endedAt, prevGameActMs: endedAt - startedAt };
    },

    kick() {
      this.lastActedStep = -1;
      this.lastActedPlanId = null;
      this.lastActedSteps = null;
      this.lastActedActionType = null;
      this.retriesForStep = 0;
      this.pendingKickoff = true;
    },

    async tick() {
      if (!this.running || !this.enabled || this.busy) return;
      const frames = window.__msWs.drainNotify();
      const doKickoff = this.pendingKickoff;
      const pollLlmPlan = this.awaitingLlm;
      const nowTs = Date.now();
      const heartbeatPoll =
        Boolean(this.lastResponse && this.lastResponse.isMyTurn && !this.lastResponse.roundEnded) &&
        nowTs - this.lastPollAt >= 1200;

      if (frames.length === 0 && !doKickoff && !pollLlmPlan && !heartbeatPoll) {
        if (
          this.lastActedSteps &&
          this.lastActedSteps.length > 0 &&
          this.retriesForStep < this.maxRetriesPerStep &&
          nowTs - this.lastActedAt >= this.retryAfterMs
        ) {
          this.busy = true;
          try {
            this.retriesForStep++;
            // Protect 2-step Riichi / multi-combo Chi-Pon-Kan from clicking [取消] on retry!
            const isTwoStepPopup = ["riichi", "chi", "pon", "kan"].includes(this.lastActedActionType);
            const retrySteps =
              isTwoStepPopup &&
              this.lastActedSteps.length === 2 &&
              this.retriesForStep % 2 === 1
                ? [this.lastActedSteps[1]]
                : this.lastActedSteps;
            this.lastActTiming = await this.executeSteps(retrySteps, this.lastActedActionType);
            this.lastActedAt = Date.now();
          } catch (err) {
            this.lastError = String(err);
          } finally {
            this.busy = false;
          }
        }
        return;
      }

      this.busy = true;
      this.pendingKickoff = false;
      this.lastPollAt = nowTs;
      try {
        const timings = {};
        if (this.lastActTiming) {
          timings.prevActStartedAt = this.lastActTiming.prevActStartedAt;
          timings.prevActEndedAt = this.lastActTiming.prevActEndedAt;
          const newestAt = frames.length ? frames[frames.length - 1].at : Date.now();
          if (newestAt >= this.lastActTiming.prevActEndedAt) {
            timings.oppWaitMs = newestAt - this.lastActTiming.prevActEndedAt;
          }
        }
        const data = await bridgePost({
          wsFrames: frames,
          requestCurrentPlan: doKickoff || pollLlmPlan || heartbeatPoll,
          timings,
        });
        this.lastError = null;
        hud.render(data.hud);
        // Self-heal immediately if backend restarted mid-round and needs ActionNewRound from historyRing!
        if (data.needsResync && historyRing.length > 0 && Date.now() - this.lastAutoResyncAt >= 3000) {
          this.lastAutoResyncAt = Date.now();
          this.busy = false;
          await this.resync();
          return;
        }
        this.awaitingLlm = Boolean(data.awaitingLlmDecision);

        const resumedToAuto =
          (this.lastPaused === true && !data.paused) ||
          (this.lastMode && this.lastMode !== "auto" && data.mode === "auto");
        this.lastPaused = Boolean(data.paused);
        this.lastMode = data.mode || null;
        if (resumedToAuto) {
          this.lastActedStep = -1;
          this.lastActedPlanId = null;
          this.retriesForStep = 0;
        }

        this.lastResponse = {
          at: Date.now(),
          engine: data.engine,
          mode: data.mode,
          paused: data.paused,
          isMyTurn: data.isMyTurn,
          roundEnded: data.roundEnded,
          lastStep: data.lastStep,
          actionType: data.actionType,
          tile: data.tile,
        };

        if (data.roundEnded || (!data.shouldAct && !this.awaitingLlm)) {
          this.lastActedSteps = null;
          this.lastActedActionType = null;
          this.retriesForStep = 0;
        }
        if (data.roundEnded) {
          this.awaitingLlm = false;
          this.lastActedStep = -1;
          this.lastActedPlanId = null;
          this.lastActTiming = null;
          return;
        }

        const stepKey = typeof data.lastStep === "number" ? data.lastStep : -1;
        const planChanged = Boolean(data.planId && this.lastActedPlanId && data.planId !== this.lastActedPlanId);
        const alreadyActed =
          !planChanged &&
          ((stepKey >= 0 && stepKey === this.lastActedStep) ||
            (data.planId && data.planId === this.lastActedPlanId));

        if (data.shouldAct && !alreadyActed && Array.isArray(data.steps) && data.steps.length > 0) {
          if (stepKey >= 0) this.lastActedStep = stepKey;
          if (data.planId) this.lastActedPlanId = data.planId;
          this.lastActedSteps = data.steps;
          this.lastActedActionType = data.actionType || null;
          this.retriesForStep = 0;
          this.awaitingLlm = false;
          const needsBtn = data.actionType && data.actionType !== "discard";
          const fallbackDelay = needsBtn ? this.buttonDelayMs : this.actionDelayMs;
          const delay = typeof data.animDelayMs === "number" ? Math.max(0, data.animDelayMs) : fallbackDelay;
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          if (!this.running || !this.enabled) return;
          this.lastActTiming = await this.executeSteps(data.steps, data.actionType);
          this.lastActedAt = Date.now();
          this.turnsExecuted++;
        }
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      } finally {
        this.busy = false;
      }
    },

    async resync() {
      if (!this.enabled) return { ok: false, error: "尚未启用或未配置配对码" };
      const hist = window.__msWs.getHistory();
      window.__msWs.drainNotify();
      this.lastActedStep = -1;
      this.lastActedPlanId = null;
      this.lastActedSteps = null;
      this.lastActedActionType = null;
      this.retriesForStep = 0;
      this.awaitingLlm = false;
      this.busy = true;
      try {
        const data = await bridgePost({
          wsFrames: hist,
          resetWsTracker: true,
          requestCurrentPlan: true,
        });
        this.lastError = null;
        hud.render(data.hud);
        this.awaitingLlm = Boolean(data.awaitingLlmDecision);
        this.lastPollAt = Date.now();
        this.lastPaused = Boolean(data.paused);
        this.lastMode = data.mode || null;
        this.lastResponse = {
          at: Date.now(),
          engine: data.engine,
          mode: data.mode,
          paused: data.paused,
          isMyTurn: data.isMyTurn,
          roundEnded: data.roundEnded,
          lastStep: data.lastStep,
          actionType: data.actionType,
          tile: data.tile,
        };
        if (data.shouldAct && Array.isArray(data.steps) && data.steps.length > 0) {
          if (typeof data.lastStep === "number" && data.lastStep >= 0) this.lastActedStep = data.lastStep;
          if (data.planId) this.lastActedPlanId = data.planId;
          this.lastActedSteps = data.steps;
          this.lastActedActionType = data.actionType || null;
          this.lastActTiming = await this.executeSteps(data.steps, data.actionType);
          this.lastActedAt = Date.now();
          this.turnsExecuted++;
        } else {
          this.pendingKickoff = Boolean(data.awaitingLlmDecision);
        }
        return { ok: true, replayed: hist.length, isMyTurn: Boolean(data.isMyTurn), lastStep: data.lastStep };
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        return { ok: false, error: this.lastError };
      } finally {
        this.busy = false;
      }
    },

    start() {
      if (this.running) return;
      this.running = true;
      this.timer = setInterval(() => this.tick(), this.pollIntervalMs);
    },

    stop() {
      this.running = false;
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    },

    status() {
      return {
        enabled: this.enabled,
        running: this.running,
        connected: Boolean(this.enabled && !this.lastError && this.lastResponse),
        historyFrames: historyRing.length,
        totalFrames,
        turnsExecuted: this.turnsExecuted,
        lastError: this.lastError,
        lastResponse: this.lastResponse,
      };
    },
  };
  window.__msAutoLoop = loop;

  // 5. Same-origin postMessage bridge to isolated content script
  window.addEventListener("message", async (ev) => {
    if (ev.source !== window || ev.origin !== window.location.origin) return;
    const msg = ev.data;
    if (!msg) return;
    if (msg.channel === MSG_FETCH_RES && pendingFetch.has(msg.id)) {
      const resolve = pendingFetch.get(msg.id);
      pendingFetch.delete(msg.id);
      resolve(msg.payload);
      return;
    }
    if (msg.channel !== MSG_CMD) return;

    const reply = (payload) => {
      window.postMessage({ channel: MSG_RES, id: msg.id, payload }, window.location.origin);
    };

    if (msg.type === "CONFIG") {
      loop.configure(msg.payload || {});
      reply({ ok: true, status: loop.status() });
    } else if (msg.type === "RESYNC") {
      const r = await loop.resync();
      reply(r);
    } else if (msg.type === "KICK") {
      loop.kick();
      reply({ ok: true });
    } else if (msg.type === "GET_STATUS") {
      reply({ ok: true, status: loop.status() });
    }
  });
})();
