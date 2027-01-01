/**
 * Collapsible Right-Edge AI Sidebar Drawer (Shadow DOM isolated) for Mahjong Soul.
 *
 * Mirrors the desktop app's sleek slide-over panel directly inside Chrome/Edge:
 *   - Collapsed by default into a compact floating right-edge `◀ AI` handle (zero table occlusion)
 *   - Press `F2` or click `◀ AI` to expand/collapse; press `F8` for instant emergency pause
 *   - Syncs 2-way with Copilot (`http://127.0.0.1:14720`) via `background.js` Service Worker
 *     (exposes ALL Agent settings: engine, model, reasoning effort, context tier, playstyle,
 *      8s fallback, Ponder / fast-turn toggles, plus live coaching & recent journal!).
 */
(() => {
  if (window.__msExtDrawerMounted) return;
  window.__msExtDrawerMounted = true;

  const MSG_CMD = "__majsoul_ext_cmd__";
  const MSG_RES = "__majsoul_ext_res__";
  const NONE_EFFORT_RE = /^(gpt-6-sol|gpt-6-luna|gpt-5\.6-sol|gpt-5\.6-sol-fast|gpt-5\.6-luna|gpt-5\.4-nano|gpt-4o)/i;
  const ACT_CN = { discard: "切", riichi: "立直切", pon: "碰", chi: "吃", kan: "杠", tsumo: "自摸", ron: "荣和", skip: "跳过" };

  let open = false;
  let onlyDiff = false;
  let liveState = null;
  let pollTimer = null;
  let shadow = null;
  let reqId = 0;
  const pendingCmd = new Map();

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.origin !== window.location.origin) return;
    const m = ev.data;
    if (m && m.channel === MSG_RES && pendingCmd.has(m.id)) {
      const fn = pendingCmd.get(m.id);
      pendingCmd.delete(m.id);
      fn(m.payload);
    }
  });

  function pageCmd(type) {
    return new Promise((resolve) => {
      const id = ++reqId;
      const t = setTimeout(() => { pendingCmd.delete(id); resolve({ ok: false }); }, 3500);
      pendingCmd.set(id, (res) => { clearTimeout(t); resolve(res); });
      window.postMessage({ channel: MSG_CMD, id, type, payload: {} }, window.location.origin);
    });
  }

  function bridgeApi(path, method = "GET", body = null) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "BRIDGE_API", path, method, body }, (res) => {
        if (chrome.runtime.lastError) return resolve({ ok: false, error: chrome.runtime.lastError.message });
        resolve(res || { ok: false, error: "无响应" });
      });
    });
  }

  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function mount() {
    if (!document.body) return;
    const old = document.getElementById("__ms_ext_drawer_host__");
    if (old) old.remove();

    const host = document.createElement("div");
    host.id = "__ms_ext_drawer_host__";
    host.style.cssText = "position:fixed;top:0;right:0;bottom:0;z-index:2147483645;pointer-events:none;";
    document.body.appendChild(host);
    shadow = host.attachShadow({ mode: "open" });

    shadow.innerHTML = `
      <style>
        :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", sans-serif; color: #e2e8f0; }
        * { box-sizing: border-box; }
        .handle {
          position: fixed; right: 0; top: 50%; transform: translateY(-50%);
          width: 28px; height: 110px; pointer-events: auto;
          border: 1px solid #38bdf8; border-right: none; border-radius: 10px 0 0 10px;
          background: linear-gradient(180deg, rgba(19,34,56,0.95), rgba(15,23,42,0.95));
          color: #e2e8f0; cursor: pointer;
          display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;
          font-size: 10.5px; font-weight: 700; line-height: 1.05; box-shadow: -4px 4px 16px rgba(0,0,0,0.45);
          transition: background 0.14s, transform 0.14s;
        }
        .handle:hover { background: #0284c7; color: #fff; }
        .handle.hidden { display: none; }
        .dot { width: 7px; height: 7px; border-radius: 50%; background: #f59e0b; display: inline-block; }
        .dot.ok { background: #22c55e; box-shadow: 0 0 7px rgba(34,197,94,0.8); }
        .dot.err { background: #f43f5e; }

        .drawer {
          position: fixed; top: 0; right: 0; bottom: 0; width: 370px; max-width: 92vw;
          background: rgba(11, 15, 23, 0.96); backdrop-filter: blur(10px);
          border-left: 1px solid #243047; box-shadow: -8px 0 28px rgba(0,0,0,0.55);
          display: flex; flex-direction: column; pointer-events: auto;
          transform: translateX(102%); transition: transform 0.18s ease-out;
          font-size: 12px; line-height: 1.45;
        }
        .drawer.open { transform: translateX(0); }

        .top {
          padding: 10px 12px 8px; border-bottom: 1px solid #243047;
          background: #111827; display: flex; flex-direction: column; gap: 7px;
        }
        .row { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
        .between { justify-content: space-between; }
        .brand { display: flex; align-items: center; gap: 6px; font-weight: 700; font-size: 13px; }
        .pill {
          padding: 1px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 700;
          border: 1px solid #243047; background: rgba(56,189,248,0.14); color: #38bdf8;
        }
        .pill.emerald { background: rgba(34,197,94,0.16); border-color: #22c55e; color: #86efac; }
        .pill.rose { background: rgba(244,63,94,0.16); border-color: #f43f5e; color: #fda4af; }
        .sub { font-size: 11px; color: #94a3b8; }
        .mono { font-family: ui-monospace, Consolas, monospace; }

        .btn, select, input[type="text"] {
          border: 1px solid #243047; background: #182235; color: #e2e8f0;
          border-radius: 7px; padding: 4px 8px; font-size: 11.5px; font-family: inherit;
        }
        .btn { font-weight: 600; cursor: pointer; }
        .btn:hover { border-color: #38bdf8; }
        .btn.active { background: rgba(56,189,248,0.18); border-color: #38bdf8; color: #e0f2fe; }
        .btn.emerald { background: rgba(34,197,94,0.16); border-color: #22c55e; color: #dcfce7; }
        .btn.danger { background: rgba(244,63,94,0.15); border-color: rgba(244,63,94,0.55); color: #ffe4e6; }
        .btn.danger.active { background: #f43f5e; border-color: #f43f5e; color: #fff; }

        .body {
          flex: 1; overflow-y: auto; padding: 10px 12px;
          display: flex; flex-direction: column; gap: 9px;
        }
        .card {
          background: #111827; border: 1px solid #243047; border-radius: 10px; padding: 9px 10px;
          display: flex; flex-direction: column; gap: 6px;
        }
        .hero {
          background: linear-gradient(135deg, rgba(16,185,129,0.14), rgba(14,165,233,0.09));
          border: 1px solid rgba(56,189,248,0.38); border-radius: 10px; padding: 10px;
          display: flex; flex-direction: column; gap: 6px;
        }
        .hero.fold { background: linear-gradient(135deg, rgba(244,63,94,0.16), rgba(17,24,39,0.9)); border-color: rgba(244,63,94,0.5); }
        .hero-title { font-size: 14px; font-weight: 700; color: #f8fafc; }
        .learn-box {
          background: rgba(11,15,23,0.65); border: 1px solid #243047; border-radius: 8px;
          padding: 6px 8px; font-size: 11.5px;
        }
        .learn-lbl { font-size: 10.5px; font-weight: 700; color: #38bdf8; margin-bottom: 2px; }
        .learn-lbl.g { color: #4ade80; }
        .diff-alert {
          padding: 6px 8px; border-radius: 7px; font-size: 11px;
          background: rgba(244,63,94,0.14); border: 1px solid rgba(244,63,94,0.45); color: #fecdd3;
        }

        details summary { cursor: pointer; font-size: 12px; font-weight: 700; color: #cbd5e1; user-select: none; }
        .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 7px; }
        .field { display: flex; flex-direction: column; gap: 2px; }
        .field.full { grid-column: 1 / -1; }
        .field label { font-size: 10.5px; color: #94a3b8; }
        .field select, .field input { width: 100%; }
        .checks { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; font-size: 11px; color: #cbd5e1; }
        .checks label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }

        .j-item {
          border: 1px solid #243047; border-radius: 7px; padding: 6px 8px; font-size: 11px;
          background: rgba(11,15,23,0.55);
        }
        .j-item.diff { border-color: rgba(244,63,94,0.55); background: rgba(244,63,94,0.08); }
        .kpi-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 5px; margin-top: 6px; }
        .kpi {
          background: rgba(11,15,23,0.65); border: 1px solid #243047; border-radius: 7px;
          padding: 5px 7px;
        }
        .kpi-lbl { font-size: 10px; color: #94a3b8; }
        .kpi-val { font-size: 13px; font-weight: 700; color: #f8fafc; font-family: ui-monospace, Consolas, monospace; }
        .lat-row { display: grid; grid-template-columns: 74px 1fr 48px; align-items: center; gap: 6px; font-size: 10.5px; }
        .lat-track { height: 6px; border-radius: 3px; background: #1e293b; overflow: hidden; }
        .lat-fill { height: 100%; border-radius: 3px; }
      </style>

      <button id="handleBtn" class="handle" title="展开 Agent 侧边控制台 (F2)">
        <span id="handleDot" class="dot"></span>
        <span>◀</span>
        <span>A</span>
        <span>g</span>
        <span>e</span>
        <span>n</span>
        <span>t</span>
      </button>

      <aside id="drawer" class="drawer">
        <div class="top">
          <div class="row between">
            <div class="brand">
              <span id="dot" class="dot"></span>
              <span>雀魂 Agent 控制台</span>
              <span id="modelPill" class="pill">Copilot</span>
            </div>
            <div class="row">
              <button id="pauseBtn" class="btn danger" title="快捷键 F8">暂停</button>
              <button id="closeBtn" class="btn" title="折叠到右边缘 (F2)">◧</button>
            </div>
          </div>
          <div class="row between">
            <div class="row">
              <button id="modeAuto" class="btn">Agent</button>
              <button id="modeSuggest" class="btn">仅建议</button>
              <button id="hudBtn" class="btn">HUD 开</button>
            </div>
            <div class="row">
              <button id="resyncBtn" class="btn" title="立即重放本局帧恢复同步">同步</button>
              <button id="resetBtn" class="btn" title="清空当前记录开始新局">新局</button>
            </div>
          </div>
          <div id="statusLine" class="sub">连接 Copilot 桥接中...</div>
        </div>

        <div class="body">
          <div id="heroCard" class="hero">
            <div class="row between">
              <span id="posturePill" class="pill">待机</span>
              <span id="roundPill" class="sub mono"></span>
            </div>
            <div id="heroSummary" class="hero-title">等待雀魂开局...</div>
            <div id="heroMeta" class="sub">进局后自动零延迟同步牌面。</div>
            <div id="learnBox" style="display:none;flex-direction:column;gap:5px;">
              <div class="learn-box"><div class="learn-lbl">💡 为什么这样打</div><div id="whyTxt">-</div></div>
              <div class="learn-box"><div class="learn-lbl g">🎯 下一步计划</div><div id="effTxt">-</div></div>
            </div>
            <div id="diffBox" class="diff-alert" style="display:none;"></div>
          </div>

          <details id="cfgDetails" class="card" open>
            <summary>⚙ Agent 模型与打法配置（与 Copilot 实时同步）</summary>
            <div class="grid2">
              <div class="field">
                <label>决策引擎</label>
                <select id="engineSel">
                  <option value="llm">Agent 模式</option>
                  <option value="mortal">Mortal v4</option>
                </select>
              </div>
              <div class="field">
                <label>模型（Copilot 原生）</label>
                <select id="modelSel">
                  <option value="gemini-4-neon">gemini-4-neon（默认）</option>
                  <option value="gpt-6-sol">gpt-6-sol</option>
                  <option value="mai-code-2-flash">mai-code-2-flash</option>
                  <option value="gpt-6.3-astra">gpt-6.3-astra</option>
                  <option value="gpt-6.2-sol">gpt-6.2-sol</option>
                  <option value="gpt-6.1-sol">gpt-6.1-sol</option>
                  <option value="gpt-5.3-codex">gpt-5.3-codex</option>
                  <option value="grok-4.7">grok-4.7</option>
                  <option value="auto">auto</option>
                </select>
              </div>
              <div class="field">
                <label>推理强度</label>
                <select id="effortSel">
                  <option value="none">none（无思考极速）</option>
                  <option value="low">low（推荐）</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                </select>
              </div>
              <div class="field">
                <label>超时兜底</label>
                <select id="maxWaitSel">
                  <option value="5500">5.5s 兜底</option>
                  <option value="8000">8.0s 兜底（默认）</option>
                  <option value="12000">12.0s 兜底</option>
                  <option value="0">不限（关闭）</option>
                </select>
              </div>
              <div class="field">
                <label>上下文窗口</label>
                <select id="ctxSel">
                  <option value="default">default（推荐）</option>
                  <option value="long_context">long_context</option>
                </select>
              </div>
              <div class="field">
                <label>打法风格</label>
                <select id="styleSel">
                  <option value="balanced">均衡实战</option>
                  <option value="big-hand">高打点路线</option>
                  <option value="max-score">激进进攻</option>
                  <option value="defensive">铁壁防守</option>
                </select>
              </div>
            </div>
            <div class="checks">
              <label><input id="chkPonder" type="checkbox" checked /> Ponder 预思考</label>
              <label><input id="chkFastTsumo" type="checkbox" checked /> 安全摸切快通</label>
              <label><input id="chkEarlyHonors" type="checkbox" checked /> 早巡客风快切</label>
            </div>
          </details>

          <details id="telemetryDetails" class="card" open>
            <summary id="telemetrySummary">⏱ 延迟统计（0 巡）</summary>
            <div class="kpi-grid">
              <div class="kpi"><div class="kpi-lbl">均巡决策</div><div id="kpiLlmAvg" class="kpi-val">-</div></div>
              <div class="kpi"><div class="kpi-lbl">P95 决策</div><div id="kpiLlmP95" class="kpi-val">-</div></div>
              <div class="kpi"><div class="kpi-lbl">均巡墙钟</div><div id="kpiWallAvg" class="kpi-val">-</div></div>
              <div class="kpi"><div class="kpi-lbl">0ms 瞬发率</div><div id="kpiInstantPct" class="kpi-val">-</div></div>
            </div>
            <div id="latBars" style="display:flex;flex-direction:column;gap:4px;margin-top:7px;"></div>
          </details>

          <details id="journalDetails" class="card">
            <summary id="journalSummary">📚 最近复盘（0 巡）</summary>
            <div class="row" style="margin-top:6px;">
              <button id="fAll" class="btn active">全部</button>
              <button id="fDiff" class="btn">⚡ 仅看有分歧</button>
            </div>
            <div id="jList" style="display:flex;flex-direction:column;gap:5px;margin-top:6px;"></div>
          </details>
        </div>
      </aside>
    `;

    const $ = (id) => shadow.getElementById(id);

    function syncEffortForModel(model) {
      const sel = $("effortSel");
      const noneOpt = sel.querySelector('option[value="none"]');
      const allows = NONE_EFFORT_RE.test(String(model || ""));
      if (noneOpt) { noneOpt.disabled = !allows; noneOpt.hidden = !allows; }
      if (!allows && sel.value === "none") sel.value = "low";
    }

    function setOpen(next) {
      open = Boolean(next);
      $("drawer").classList.toggle("open", open);
      $("handleBtn").classList.toggle("hidden", open);
      chrome.storage.local.set({ drawerOpen: open });
      if (open) {
        refreshState();
        if (!pollTimer) pollTimer = setInterval(refreshState, 1200);
      } else if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    async function pushMode(patch) {
      const res = await bridgeApi("/api/ext/mode", "POST", patch);
      if (res.ok && res.data) {
        render(res.data);
        pageCmd("KICK");
      } else {
        $("statusLine").textContent = `同步失败：${res.error || "未连接 Copilot"}`;
      }
    }

    function saveConfig() {
      const model = $("modelSel").value;
      syncEffortForModel(model);
      pushMode({
        engine: $("engineSel").value,
        llmConfig: {
          model,
          reasoningEffort: $("effortSel").value,
          contextTier: $("ctxSel").value,
          maxLlmWaitMs: Number($("maxWaitSel").value),
          playstyle: $("styleSel").value,
          ponderEnabled: $("chkPonder").checked,
          autoFastTsumogiri: $("chkFastTsumo").checked,
          autoEarlyHonors: $("chkEarlyHonors").checked,
        },
      });
    }

    function render(payload) {
      const st = payload?.state;
      liveState = st || null;
      if (!st) {
        $("dot").className = "dot err";
        $("handleDot").className = "dot err";
        return;
      }
      $("dot").className = "dot ok";
      $("handleDot").className = "dot ok";

      const eng = st.engine || "llm";
      const lc = st.llmConfig || {};
      const modelName = eng === "llm" ? (lc.model || "gemini-4-neon") : "Mortal v4";
      $("modelPill").textContent = modelName;
      $("statusLine").textContent = `已连接 Copilot · ${st.mode === "auto" ? "Agent 自动" : "仅建议"} · ${st.matchId}`;

      $("modeAuto").className = "btn" + (st.mode === "auto" ? " emerald" : "");
      $("modeSuggest").className = "btn" + (st.mode === "suggest" ? " active" : "");
      $("hudBtn").className = "btn" + (st.hudEnabled !== false ? " active" : "");
      $("hudBtn").textContent = st.hudEnabled !== false ? "HUD 开" : "HUD 关";
      $("pauseBtn").className = "btn danger" + (st.paused ? " active" : "");
      $("pauseBtn").textContent = st.paused ? "已暂停·恢复" : "暂停";

      // Sync config selects without clobbering focused inputs
      if (shadow.activeElement?.tagName !== "SELECT") {
        $("engineSel").value = eng === "mortal" ? "mortal" : "llm";
        if (lc.model && [...$("modelSel").options].some((o) => o.value === lc.model)) $("modelSel").value = lc.model;
        syncEffortForModel($("modelSel").value);
        if (lc.reasoningEffort) $("effortSel").value = lc.reasoningEffort;
        $("ctxSel").value = lc.contextTier || "default";
        $("maxWaitSel").value = String(lc.maxLlmWaitMs ?? 8000);
        $("styleSel").value = lc.playstyle || "balanced";
      }
      $("chkPonder").checked = lc.ponderEnabled !== false;
      $("chkFastTsumo").checked = lc.autoFastTsumogiri !== false;
      $("chkEarlyHonors").checked = lc.autoEarlyHonors !== false;

      // Live tactical hero
      const t = st.table, a = st.analysis;
      if (!t || !a) {
        $("posturePill").textContent = "待机";
        $("roundPill").textContent = "";
        $("heroSummary").textContent = "等待同步雀魂牌局...";
        $("heroMeta").textContent = "进入对局后自动采集牌面并渲染透明 HUD。";
        $("learnBox").style.display = "none";
        $("diffBox").style.display = "none";
      } else {
        $("heroCard").className = "hero" + (a.posture === "fold" ? " fold" : "");
        $("posturePill").textContent = a.posture === "fold" ? "🛡 优先防守" : a.posture === "cautious" ? "⚖ 攻守平衡" : "⚔ 主动推进";
        $("posturePill").className = "pill " + (a.posture === "fold" ? "rose" : a.posture === "cautious" ? "" : "emerald");
        $("roundPill").textContent = `${t.roundLabel || ""} · 余${t.remainingTiles}`;
        const plan = st.pendingPlan?.status === "pending" ? st.pendingPlan : null;
        const planDesc = plan
          ? plan.actionType === "chi" && plan.meldShape
            ? `吃 ${plan.meldShape}${plan.consumedTiles?.length ? ` (用${plan.consumedTiles.join("")})` : ""}`
            : `${ACT_CN[plan.actionType] || plan.actionType} ${plan.tile || ""}`
          : "";
        $("heroSummary").textContent = plan
          ? `[${modelName}] ${planDesc}`
          : st.awaitingLlmDecision
            ? `[${modelName}] 思考中...`
            : a.topAction?.summary || "等待本巡行动...";
        const sh = a.currentShanten?.shanten;
        $("heroMeta").textContent = `向听：${sh === 0 ? "听牌" : sh === -1 ? "和牌" : sh + "向听"} · 进张 ${a.ukeire?.totalRemaining ?? "-"} 枚`;
        const learn = st.latestLearning;
        if (learn && (learn.why || learn.effect)) {
          $("learnBox").style.display = "flex";
          $("whyTxt").textContent = learn.why || "-";
          $("effTxt").textContent = learn.effect || "-";
        } else {
          $("learnBox").style.display = "none";
        }
        if (learn?.disagreement) {
          $("diffBox").style.display = "block";
          $("diffBox").textContent = `⚡ 有分歧：${learn.disagreementNote || "与备用方案选择不同"}`;
        } else {
          $("diffBox").style.display = "none";
        }
      }

      // Latency telemetry card
      const fmtMs = (v) =>
        typeof v !== "number" || !Number.isFinite(v) ? "-" : v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${Math.round(v)}ms`;
      const m = st.metrics;
      const recentM = Array.isArray(m?.recent) ? m.recent : [];
      const llmSamples = recentM.map((r) => r.llmDecideMs).filter((x) => typeof x === "number");
      const instantCnt = llmSamples.filter((x) => x === 0).length;
      const instantPct = llmSamples.length ? `${Math.round((instantCnt / llmSamples.length) * 100)}% (${instantCnt}/${llmSamples.length})` : "-";
      $("telemetrySummary").textContent = `⏱ 延迟统计（${m?.turns || 0} 巡${m?.avgMs?.llmDecideMs != null ? ` · 均 ${fmtMs(m.avgMs.llmDecideMs)}` : ""}）`;
      $("kpiLlmAvg").textContent = fmtMs(m?.avgMs?.llmDecideMs);
      $("kpiLlmP95").textContent = fmtMs(m?.p95Ms?.llmDecideMs);
      $("kpiWallAvg").textContent = fmtMs(m?.avgMs?.wallTurnMs);
      $("kpiInstantPct").textContent = instantPct;
      const bars = recentM.slice(-8).reverse();
      $("latBars").innerHTML = bars.length
        ? bars
            .map((r) => {
              const v = typeof r.llmDecideMs === "number" ? r.llmDecideMs : 0;
              const pct = Math.min(100, Math.max(v > 0 ? 5 : 2, Math.round((v / 8000) * 100)));
              const color = v === 0 ? "#22c55e" : v < 3000 ? "#38bdf8" : v < 6500 ? "#f59e0b" : "#f43f5e";
              const actTxt = `#${r.turn} ${ACT_CN[r.actionType] || r.actionType || ""}${r.tile || ""}`;
              return (
                `<div class="lat-row">` +
                `<span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(actTxt)}</span>` +
                `<div class="lat-track"><div class="lat-fill" style="width:${pct}%;background:${color};"></div></div>` +
                `<span class="mono" style="text-align:right;color:${color};">${esc(fmtMs(v))}</span>` +
                `</div>`
              );
            })
            .join("")
        : '<div class="sub">开打后自动统计逐巡决策与墙钟耗时。</div>';

      // Recent journal preview
      const SRC_TAG = {
        agent: "🧠Agent",
        ponder: "⚡预案",
        fast: "🚀快通",
        ml_fallback: "🤖ML兜底",
        ml: "🤖ML",
      };
      const j = st.journal;
      $("journalSummary").textContent = `📚 最近复盘（${j?.totalTurns || 0} 巡${j?.disagreements ? ` · ⚡${j.disagreements}` : ""}）`;
      const entries = (j?.entries || []).slice().reverse().filter((e) => !onlyDiff || e.disagreement).slice(0, 8);
      $("jList").innerHTML = entries.length
        ? entries
            .map(
              (e) =>
                `<div class="j-item${e.disagreement ? " diff" : ""}">` +
                `<div class="row between"><span><strong>#${e.turn} ${esc(ACT_CN[e.action?.type] || e.action?.type || "")} ${esc(e.action?.meldShape || e.action?.tile || "")}</strong>` +
                (e.source && SRC_TAG[e.source] ? ` <span class="pill" style="margin-left:3px;">${esc(SRC_TAG[e.source])}</span>` : "") +
                `</span><span class="sub mono">${esc(e.roundLabel || "")}${e.disagreement ? " ⚡" : ""}</span></div>` +
                (e.why ? `<div style="margin-top:2px;color:#cbd5e1;">💡 ${esc(e.why)}</div>` : "") +
                (e.effect ? `<div style="color:#86efac;">🎯 ${esc(e.effect)}</div>` : "") +
                `</div>`
            )
            .join("")
        : '<div class="sub">暂无记录</div>';
    }

    async function refreshState() {
      const res = await bridgeApi("/api/ext/state", "GET");
      if (res.ok && res.data) {
        render(res.data);
      } else {
        $("dot").className = "dot err";
        $("handleDot").className = "dot err";
        $("statusLine").textContent = `未连接 Copilot：${res.error || "请先打开右侧雀魂 AI 助手面板"}`;
      }
    }

    // Bind events
    $("handleBtn").addEventListener("click", () => setOpen(true));
    $("closeBtn").addEventListener("click", () => setOpen(false));
    $("modeAuto").addEventListener("click", () => pushMode({ mode: "auto" }));
    $("modeSuggest").addEventListener("click", () => pushMode({ mode: "suggest" }));
    $("hudBtn").addEventListener("click", () => pushMode({ hudEnabled: !(liveState && liveState.hudEnabled !== false) }));
    $("pauseBtn").addEventListener("click", () => pushMode({ paused: !(liveState && liveState.paused) }));
    $("resyncBtn").addEventListener("click", async () => {
      const r = await pageCmd("RESYNC");
      $("statusLine").textContent = r?.ok
        ? `✅ 已重新同步（重放 ${r.replayed} 帧，step=${r.lastStep ?? "-"}）`
        : `同步提示：${r?.error || "当前无牌局帧"}`;
    });
    $("resetBtn").addEventListener("click", async () => {
      const res = await bridgeApi("/api/ext/reset", "POST", {});
      if (res.ok && res.data) render(res.data);
    });

    for (const id of ["engineSel", "modelSel", "effortSel", "maxWaitSel", "ctxSel", "styleSel", "chkPonder", "chkFastTsumo", "chkEarlyHonors"]) {
      $(id).addEventListener("change", saveConfig);
    }

    $("fAll").addEventListener("click", () => {
      onlyDiff = false; $("fAll").classList.add("active"); $("fDiff").classList.remove("active");
      if (liveState) render({ state: liveState });
    });
    $("fDiff").addEventListener("click", () => {
      onlyDiff = true; $("fDiff").classList.add("active"); $("fAll").classList.remove("active");
      if (liveState) render({ state: liveState });
    });

    // Global shortcuts: F2 toggle sidebar, F8 emergency pause
    window.addEventListener("keydown", (e) => {
      if (e.key === "F2") {
        e.preventDefault();
        setOpen(!open);
      } else if (e.key === "F8") {
        e.preventDefault();
        pushMode({ paused: !(liveState && liveState.paused) });
      }
    });

    // Restore persisted open/collapsed state and check initial connection dot
    chrome.storage.local.get({ drawerOpen: false }, ({ drawerOpen }) => {
      setOpen(Boolean(drawerOpen));
      if (!drawerOpen) refreshState();
    });
  }

  if (document.body) mount();
  else document.addEventListener("DOMContentLoaded", mount, { once: true });
})();
