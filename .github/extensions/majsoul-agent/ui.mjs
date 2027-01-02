/**
 * Web-first v2 Learning & Review Console for Mahjong Soul AI.
 *
 * Designed to pair with the click-through In-Game HUD Overlay:
 *  - No manual 16:9 viewport calibration or raw pixel-coordinate clutter
 *  - Top bar: Auto/Suggest + 3-Engine Switcher (Local / Mortal v4 / LLM) + HUD Toggle + Pause
 *  - Card 1: Current Decision Learning Card (Why / Effect / Disagreement + Inline Hand & Top-3)
 *  - Card 2: Structured Decision Journal Timeline (All / Disagreements-only filter + JSONL export)
 *  - Collapsible Footer: Performance & Cache Metrics
 */

export function renderCanvasHtml(matchId) {
  const safeId = String(matchId || "default").replace(/[<>&"']/g, "");
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>雀魂 AI 学习与复盘台 · ${safeId}</title>
  <style>
    :root {
      --status-bar-color: var(--background-color-default, #ffffff);
      --blue: var(--true-color-blue, #0969da);
      --blue-bg: var(--true-color-blue-muted, rgba(9, 105, 218, 0.12));
      --red: var(--true-color-red, #cf222e);
      --red-bg: var(--true-color-red-muted, rgba(207, 34, 46, 0.12));
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 14px;
      background: var(--background-color-default, #ffffff);
      color: var(--text-color-default, #1f2328);
      font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      font-size: var(--text-body-medium, 14px);
      line-height: var(--leading-body-medium, 20px);
    }
    .app { max-width: 860px; margin: 0 auto; display: flex; flex-direction: column; gap: 10px; }
    .header {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 8px; padding-bottom: 10px; border-bottom: 1px solid var(--border-color-default, #d0d7de);
    }
    .header h1 { margin: 0; font-size: 15px; font-weight: var(--font-weight-semibold, 600); display: flex; align-items: center; gap: 6px; }
    .sub { font-size: 12px; color: var(--text-color-muted, #656d76); }
    .row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .btn, select {
      border: 1px solid var(--border-color-default, #d0d7de);
      background: var(--background-color-default, #ffffff);
      color: var(--text-color-default, #1f2328);
      border-radius: 6px;
      padding: 4px 9px;
      font-size: 12px;
      text-decoration: none;
    }
    .btn { font-weight: var(--font-weight-semibold, 600); cursor: pointer; }
    .btn:hover { border-color: var(--blue); }
    .btn:focus-visible { outline: 2px solid var(--color-focus-outline, #0969da); outline-offset: 1px; }
    .btn-danger { background: var(--red); border-color: var(--red); color: var(--color-white, #ffffff); }
    .btn-active { background: var(--blue-bg); border-color: var(--blue); color: var(--blue); }
    .badge {
      display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px;
      font-weight: var(--font-weight-semibold, 600); border: 1px solid var(--border-color-default, #d0d7de);
      color: var(--text-color-muted, #656d76);
    }
    .badge-blue { background: var(--blue-bg); border-color: var(--blue); color: var(--blue); }
    .badge-red { background: var(--red-bg); border-color: var(--red); color: var(--red); }
    .card {
      border: 1px solid var(--border-color-default, #d0d7de);
      border-radius: 8px; padding: 11px 12px;
    }
    .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
    .card-head h2 { margin: 0; font-size: 13px; font-weight: var(--font-weight-semibold, 600); }
    .banner {
      padding: 10px 12px; border-radius: 8px; border: 1px solid var(--blue); background: var(--blue-bg);
      display: flex; flex-direction: column; gap: 6px;
    }
    .banner.fold { border-color: var(--red); background: var(--red-bg); }
    .learn-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 8px; }
    .learn-box {
      padding: 8px 10px; border-radius: 6px;
      border: 1px solid var(--border-color-default, #d0d7de);
      background: var(--background-color-default, #ffffff);
      font-size: 12.5px; line-height: 1.45;
    }
    .learn-label { font-size: 11px; font-weight: 700; color: var(--text-color-muted, #656d76); margin-bottom: 2px; }
    .diff-box {
      padding: 7px 10px; border-radius: 6px; border: 1px solid var(--red); background: var(--red-bg);
      color: var(--red); font-size: 12px; font-weight: 600;
    }
    .hand-strip { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin: 6px 0 8px; }
    .chip {
      display: inline-flex; align-items: center; gap: 3px; padding: 2px 6px; border-radius: 5px;
      border: 1px solid var(--border-color-default, #d0d7de); font-size: 12px;
      background: var(--background-color-default, #ffffff);
    }
    .chip.rec { border-color: var(--blue); background: var(--blue-bg); color: var(--blue); font-weight: 700; }
    .chip.red { color: var(--red); font-weight: 700; }
    .chip.tsumo { margin-left: 8px; border-style: dashed; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 5px 6px; border-bottom: 1px solid var(--border-color-default, #d0d7de); }
    th { font-size: 11px; color: var(--text-color-muted, #656d76); }
    .mono { font-family: var(--font-mono, monospace); }
    .safe { color: var(--blue); font-weight: 600; }
    .danger { color: var(--red); font-weight: 600; }
    .journal-list { display: flex; flex-direction: column; gap: 7px; max-height: 360px; overflow-y: auto; }
    .j-item {
      border: 1px solid var(--border-color-default, #d0d7de); border-radius: 7px; padding: 8px 10px;
      font-size: 12px; line-height: 1.45;
    }
    .j-item.diff { border-color: var(--red); background: var(--red-bg); }
    .j-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 4px; }
    details summary { cursor: pointer; font-size: 12px; font-weight: var(--font-weight-semibold, 600); color: var(--text-color-muted, #656d76); }
  </style>
</head>
<body>
  <div class="app">
    <div class="header">
      <div>
        <h1>🀄 雀魂 AI 学习与复盘台 <span class="badge badge-blue">${safeId}</span></h1>
        <div class="sub" id="statusLine">正在连接...</div>
      </div>
      <div class="row">
        <button class="btn" id="modeSuggest" onclick="setMode('suggest')">建议</button>
        <button class="btn" id="modeAuto" onclick="setMode('auto')">自动</button>
        <select id="engineSelect" onchange="setEngine(this.value)" title="决策引擎">
          <option value="llm">Agent 模式</option>
          <option value="mortal">Mortal v4</option>
        </select>
        <button class="btn" id="hudBtn" onclick="toggleHud()" title="在游戏画面上直接高亮推荐切牌与点评">HUD</button>
        <button class="btn" id="copyPairBtn" onclick="copyPairing()" title="复制浏览器插件配对码（地址#Token），在插件弹窗粘贴一次即永久直连">🔗 配对插件</button>
        <button class="btn" onclick="resetMatch()" title="清空当前牌局准备新一局">新局</button>
        <button class="btn" id="pauseBtn" onclick="togglePause()">暂停</button>
      </div>
    </div>

    <div id="llmBar" class="card" style="display: none; padding: 8px 12px;">
      <div class="row" style="justify-content: space-between;">
        <div class="row">
          <span class="sub" style="font-weight: 600;">🤖 LLM Sub-Agent</span>
          <select id="llmModelSelect" onchange="saveLlmConfig()" title="打牌模型（默认 gemini-4-neon）">
            <option value="gemini-4-neon">Gemini 4 Neon（默认）</option>
            <option value="gpt-6.3-astra">GPT-6.3 Astra</option>
            <option value="gpt-6.2-sol">GPT-6.2 Sol</option>
            <option value="gpt-6.1-sol">GPT-6.1 Sol</option>
            <option value="gpt-6-sol">GPT-6 Sol</option>
            <option value="gpt-5.3-codex">GPT-5.3 Codex</option>
            <option value="grok-4.7">Grok 4.7</option>
            <option value="mai-code-2-flash">MAI Code 2 Flash</option>
            <option value="auto">Auto</option>
          </select>
          <select id="llmEffortSelect" onchange="saveLlmConfig()" title="推理强度">
            <option value="none">推理: none（无思考极速）</option>
            <option value="low">推理: low（推荐）</option>
            <option value="medium">推理: medium</option>
            <option value="high">推理: high</option>
          </select>
          <select id="llmContextSelect" onchange="saveLlmConfig()" title="上下文窗口">
            <option value="default">窗口: default（推荐）</option>
            <option value="long_context">窗口: long_context</option>
          </select>
          <select id="llmMaxWaitSelect" onchange="saveLlmConfig()" title="单巡最大时延上限（超时由本地 Mortal v4 兜底）">
            <option value="4000">兜底: 4.0s</option>
            <option value="5500">兜底: 5.5s</option>
            <option value="8000">兜底: 8.0s（默认）</option>
            <option value="0">兜底: 不限</option>
          </select>
        </div>
        <div class="row">
          <label class="sub" style="display:flex;align-items:center;gap:3px;cursor:pointer;">
            <input id="llmRefLocal" type="checkbox" onchange="saveLlmConfig()" checked /> 本地参考
          </label>
          <label class="sub" style="display:flex;align-items:center;gap:3px;cursor:pointer;">
            <input id="llmRefMortal" type="checkbox" onchange="saveLlmConfig()" /> Mortal 参考
          </label>
          <label class="sub" style="display:flex;align-items:center;gap:3px;cursor:pointer;">
            <input id="llmPonder" type="checkbox" onchange="saveLlmConfig()" checked /> Ponder 预思考
          </label>
          <label class="sub" style="display:flex;align-items:center;gap:3px;cursor:pointer;">
            <input id="llmFastTsumo" type="checkbox" onchange="saveLlmConfig()" checked /> 简单摸切快通
          </label>
          <label class="sub" style="display:flex;align-items:center;gap:3px;cursor:pointer;">
            <input id="llmEarlyHonors" type="checkbox" onchange="saveLlmConfig()" checked /> 早巡孤张快通
          </label>
          <label class="sub" style="display:flex;align-items:center;gap:3px;cursor:pointer;" title="开启后跳过编程 Sub-Agent 框架，直接调用无状态精简 LLM API（支持环境变量 GEMINI_API_KEY / OPENAI_API_KEY / MAJSOUL_LLM_API_URL 或本地 Ollama）">
            <input id="llmDirectEnabled" type="checkbox" onchange="saveLlmConfig()" /> 无状态直连 API
          </label>
        </div>
        <div id="directApiRow" class="row" style="display:none;margin-top:4px;gap:4px;">
          <select id="directProvider" onchange="saveLlmConfig()" title="直连协议">
            <option value="gemini">Gemini REST</option>
            <option value="openai">OpenAI / Ollama 兼容</option>
          </select>
          <input id="directModel" type="text" placeholder="模型(如 gemini-2.5-flash)" onchange="saveLlmConfig()" style="width:130px;padding:3px 6px;border-radius:6px;border:1px solid #30363d;background:#0d1117;color:#c9d1d9;font-size:11px;" />
          <input id="directBaseUrl" type="text" placeholder="Base URL (留空用默认)" onchange="saveLlmConfig()" style="width:160px;padding:3px 6px;border-radius:6px;border:1px solid #30363d;background:#0d1117;color:#c9d1d9;font-size:11px;" />
        </div>
      </div>
    </div>

    <div id="topBanner" class="banner">
      <div class="row" style="justify-content: space-between;">
        <div>
          <div id="topSummary" style="font-weight: 700; font-size: 13.5px;">等待同步雀魂网页牌桌...</div>
          <div class="sub" id="topMeta">开局后自动通过 WebSocket 实时更新并在游戏画面叠加 HUD</div>
        </div>
        <div class="row">
          <span id="catBadge" class="badge badge-blue" style="display:none;"></span>
          <span id="postureBadge" class="badge">待机</span>
        </div>
      </div>
      <div class="learn-grid" id="learnBoxes" style="display:none;">
        <div class="learn-box">
          <div class="learn-label">💡 为什么这样打</div>
          <div id="whyText">-</div>
        </div>
        <div class="learn-box">
          <div class="learn-label">🎯 下一步计划</div>
          <div id="effectText">-</div>
        </div>
      </div>
      <div id="diffBox" class="diff-box" style="display:none;"></div>
    </div>
    <div id="warningBox" class="banner fold" style="display: none; font-size: 12px;"></div>

    <div class="card">
      <div class="card-head">
        <h2>手牌与候选对比（Top 3）</h2>
        <span id="roundInfo" class="sub"></span>
      </div>
      <div id="callBar" class="row" style="margin-bottom: 4px;"></div>
      <div id="handRow" class="hand-strip"><span class="sub">暂无手牌</span></div>
      <table>
        <thead>
          <tr><th>切牌</th><th>向听</th><th>进张</th><th>预估打点</th><th>安全度</th></tr>
        </thead>
        <tbody id="recBody"><tr><td colspan="5" class="sub">等待同步牌局</td></tr></tbody>
      </table>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>📚 结构化决策学习流 <span id="journalCount" class="badge" style="margin-left:4px;">0 巡</span></h2>
        <div class="row">
          <button class="btn btn-active" id="filterAll" onclick="setJournalFilter(false)">全部</button>
          <button class="btn" id="filterDiff" onclick="setJournalFilter(true)">⚡ 仅看有分歧</button>
          <a class="btn" href="/api/journal/export" download>导出 JSONL</a>
          <button class="btn" onclick="clearJournal()">清空</button>
        </div>
      </div>
      <div id="journalList" class="journal-list"><span class="sub">开打后每巡自动记录动作、为什么这样打、预期效果与有分歧提示（Agent vs Mortal v4）。</span></div>
    </div>

    <details class="card">
      <summary>⏱ 性能耗时与缓存统计 <span id="metricsSummary" class="mono" style="margin-left: 8px;">暂无数据</span></summary>
      <div id="metricsBody" class="sub" style="margin-top: 8px;">同步牌局后自动记录每巡精细耗时。</div>
      <div class="row" style="justify-content: flex-end; margin-top: 8px;">
        <button class="btn" onclick="clearMetrics()">清空统计</button>
      </div>
    </details>
  </div>

  <script>
    let current = null;
    let onlyDisagreements = false;
    const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));

    async function post(path, body) {
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {})
      });
      const data = await res.json();
      if (!res.ok) {
        document.getElementById("statusLine").textContent = "错误：" + (data.error || res.statusText);
        return;
      }
      render(data);
    }

    const setMode = (mode) => post("/api/mode", { mode });
    const setEngine = (engine) => post("/api/mode", { engine });
    const setProfile = (profile) => post("/api/mode", { profile });
    const toggleHud = () => post("/api/mode", { hudEnabled: !(current && current.hudEnabled !== false) });
    const copyPairing = async () => {
      const pairing = current?.bridge?.pairingString;
      const btn = document.getElementById("copyPairBtn");
      if (!pairing) return;
      try {
        await navigator.clipboard.writeText(pairing);
        if (btn) {
          btn.textContent = "✅ 已复制配对码";
          setTimeout(() => { btn.textContent = "🔗 配对插件"; }, 2200);
        }
      } catch {
        window.prompt("复制以下配对码并粘贴到浏览器插件弹窗中：", pairing);
      }
    };
    const togglePause = () => post("/api/mode", { paused: !(current && current.paused) });
    const resetMatch = () => post("/api/reset", {});
    const clearMetrics = () => post("/api/metrics/clear", {});
    const clearJournal = () => post("/api/journal/clear", {});
    const setJournalFilter = (onlyDiff) => {
      onlyDisagreements = onlyDiff;
      document.getElementById("filterAll").className = "btn" + (!onlyDiff ? " btn-active" : "");
      document.getElementById("filterDiff").className = "btn" + (onlyDiff ? " btn-active" : "");
      if (current) renderJournal(current.journal);
    };
    const saveLlmConfig = () => post("/api/mode", {
      llmConfig: {
        model: document.getElementById("llmModelSelect").value,
        reasoningEffort: document.getElementById("llmEffortSelect").value,
        contextTier: document.getElementById("llmContextSelect").value,
        includeLocalRef: document.getElementById("llmRefLocal").checked,
        includeMortalRef: document.getElementById("llmRefMortal").checked,
        ponderEnabled: document.getElementById("llmPonder").checked,
        autoFastTsumogiri: document.getElementById("llmFastTsumo").checked,
        autoEarlyHonors: document.getElementById("llmEarlyHonors").checked,
        maxLlmWaitMs: Number(document.getElementById("llmMaxWaitSelect").value),
        directApi: {
          enabled: document.getElementById("llmDirectEnabled").checked,
          provider: document.getElementById("directProvider").value,
          model: document.getElementById("directModel").value,
          baseUrl: document.getElementById("directBaseUrl").value
        }
      }
    });

    function renderJournal(j) {
      const box = document.getElementById("journalList");
      const cnt = document.getElementById("journalCount");
      if (!box || !cnt) return;
      if (!j || !j.totalTurns) {
        cnt.textContent = "0 巡";
        box.innerHTML = '<span class="sub">开打后每巡自动记录动作、为什么这样打、预期效果与有分歧提示。</span>';
        return;
      }
      cnt.textContent = j.totalTurns + " 巡" + (j.disagreements ? " · ⚡" + j.disagreements + " 有分歧" : "");
      const list = (j.entries || []).slice().reverse().filter((e) => !onlyDisagreements || e.disagreement);
      if (!list.length) {
        box.innerHTML = '<span class="sub">当前暂无有分歧巡。</span>';
        return;
      }
      const activeLlmModel =
        (current?.llmConfig?.directApi?.enabled && current?.llmConfig?.directApi?.model) ||
        current?.llmConfig?.model ||
        "gemini-4-neon";
      const engMap = { local: "本地规则", mortal: "Mortal v4", llm: activeLlmModel };
      const actMap = { discard: "切", riichi: "立直切", pon: "碰", chi: "吃", kan: "杠", tsumo: "自摸", ron: "荣和", skip: "跳过" };
      box.innerHTML = list.map((e) => {
        const actLabel = (actMap[e.action?.type] || e.action?.type || "") + (e.action?.tile ? " " + e.action.tile : "");
        const ukeList = (e.metrics?.ukeireTiles || []).slice(0, 8).map((u) => u.tile + "×" + u.remaining).join(" ");
        const ukeMore = (e.metrics?.ukeireTiles || []).length > 8 ? " …" : "";
        const badgeModel = e.engine === "llm" ? (e.model || activeLlmModel) : (engMap[e.engine] || e.engine);
        return '<div class="j-item' + (e.disagreement ? ' diff' : '') + '">' +
          '<div class="j-head">' +
            '<span><strong>#' + e.turn + ' ' + esc(actLabel) + '</strong> <span class="badge badge-blue">' + esc(badgeModel) + '</span> ' +
            (e.category ? '<span class="badge">' + esc(e.category) + '</span>' : '') +
            (e.disagreement ? ' <span class="badge badge-red">⚡ 有分歧</span>' : '') + '</span>' +
            '<span class="sub mono">' + esc(e.roundLabel || "") + (e.remainingTiles != null ? ' · 余' + e.remainingTiles : '') + '</span>' +
          '</div>' +
          '<div><strong>为什么：</strong>' + esc(e.why || "-") + '</div>' +
          '<div><strong>效果：</strong>' + esc(e.effect || "-") + '</div>' +
          (ukeList ? '<div class="sub mono" style="margin-top:2px;">有效进张(' + (e.metrics?.ukeireCount ?? 0) + '枚): ' + esc(ukeList + ukeMore) + '</div>' : '') +
          (e.disagreementNote ? '<div class="danger" style="margin-top:3px;">' + esc(e.disagreementNote) + '</div>' : '') +
        '</div>';
      }).join("");
    }

    function render(payload) {
      const st = payload.state || payload;
      current = st;
      const t = st.table;
      const a = st.analysis;
      const curEngine = st.engine || "local";
      const activeModelName =
        (st.llmConfig?.directApi?.enabled && st.llmConfig?.directApi?.model) ||
        st.llmConfig?.model ||
        "gemini-4-neon";
      const engineNames = { local: "本地规则", mortal: "Mortal v4", llm: "Agent 模式 (" + activeModelName + ")" };

      document.getElementById("statusLine").textContent =
        (st.mode === "auto" ? "自动出牌" : "建议模式") +
        " · 引擎: " + (engineNames[curEngine] || curEngine) +
        " · HUD: " + (st.hudEnabled !== false ? "开" : "关") +
        (st.paused ? " · 已暂停" : "") +
        " · " + new Date(st.updatedAt).toLocaleTimeString();

      document.getElementById("modeSuggest").className = "btn" + (st.mode === "suggest" ? " btn-active" : "");
      document.getElementById("modeAuto").className = "btn" + (st.mode === "auto" ? " btn-active" : "");
      const hudBtn = document.getElementById("hudBtn");
      if (hudBtn) {
        hudBtn.className = "btn" + (st.hudEnabled !== false ? " btn-active" : "");
        hudBtn.textContent = st.hudEnabled !== false ? "HUD 开" : "HUD 关";
      }
      const engSel = document.getElementById("engineSelect");
      if (engSel) {
        engSel.value = curEngine === "llm" ? "llm" : "mortal";
        const mOpt = engSel.querySelector('option[value="mortal"]');
        if (mOpt) mOpt.textContent = st.mortalAvailable === false ? "Mortal v4（未部署）" : "Mortal v4";
      }
      const llmBar = document.getElementById("llmBar");
      if (llmBar) {
        llmBar.style.display = curEngine === "llm" ? "block" : "none";
        const lc = st.llmConfig || {};
        const setVal = (id, v) => { const el = document.getElementById(id); if (el && v != null) el.value = v; };
        setVal("llmModelSelect", lc.model || "gemini-4-neon");
        setVal("llmEffortSelect", lc.reasoningEffort || "low");
        setVal("llmContextSelect", lc.contextTier || "default");
        setVal("llmMaxWaitSelect", String(lc.maxLlmWaitMs ?? 8000));
        const rL = document.getElementById("llmRefLocal"); if (rL) rL.checked = lc.includeLocalRef !== false;
        const rM = document.getElementById("llmRefMortal"); if (rM) rM.checked = Boolean(lc.includeMortalRef);
        const rP = document.getElementById("llmPonder"); if (rP) rP.checked = lc.ponderEnabled !== false;
        const rF = document.getElementById("llmFastTsumo"); if (rF) rF.checked = lc.autoFastTsumogiri !== false;
        const rE = document.getElementById("llmEarlyHonors"); if (rE) rE.checked = lc.autoEarlyHonors !== false;
        const da = lc.directApi || {};
        const rD = document.getElementById("llmDirectEnabled"); if (rD) rD.checked = Boolean(da.enabled);
        const dRow = document.getElementById("directApiRow"); if (dRow) dRow.style.display = da.enabled ? "flex" : "none";
        setVal("directProvider", da.provider || "gemini");
        const dMod = document.getElementById("directModel"); if (dMod && document.activeElement !== dMod) dMod.value = da.model || "";
        const dUrl = document.getElementById("directBaseUrl"); if (dUrl && document.activeElement !== dUrl) dUrl.value = da.baseUrl || "";
      }
      const pauseBtn = document.getElementById("pauseBtn");
      pauseBtn.textContent = st.paused ? "恢复" : "紧急暂停";
      pauseBtn.className = "btn" + (st.paused ? " btn-danger" : "");

      // Learning journal timeline
      renderJournal(st.journal);

      // Performance metrics panel
      const m = st.metrics;
      const mSum = document.getElementById("metricsSummary");
      const mBody = document.getElementById("metricsBody");
      if (mSum && mBody) {
        if (!m || !m.turns) {
          mSum.textContent = "暂无数据";
          mBody.innerHTML = '<span class="sub">同步牌局后自动记录每巡精细耗时。</span>';
        } else {
          const fmt = (v) => (typeof v !== "number" ? "-" : v >= 1000 ? (v / 1000).toFixed(2) + "s" : v.toFixed(1) + "ms");
          const wallOrTotal = m.stages.wallTurnMs?.avg ?? m.stages.totalMs?.avg;
          mSum.textContent = m.turns + "巡 · 均" + fmt(wallOrTotal) + " · 缓存" + m.cacheHitRatePct + "%";
          const rows = [
            ["对手等待 oppWait", m.stages.oppWaitMs],
            ["识别/解析 parse", m.stages.visionParseMs],
            ["决策引擎 engine", m.stages.engineMs],
            ["面板同步 canvas", m.stages.canvasSyncMs],
            ["LLM 思考 llm", m.stages.llmDecideMs],
            ["游戏执行 act", m.stages.gameActMs],
            ["单巡总计 wallTurn", m.stages.wallTurnMs],
          ].map(([name, s]) =>
            "<tr><td>" + esc(name) + "</td><td class='mono'>" + fmt(s?.avg) + "</td><td class='mono'>" + fmt(s?.p50) + "</td><td class='mono'>" + fmt(s?.p95) + "</td></tr>"
          ).join("");
          mBody.innerHTML = "<table><thead><tr><th>阶段</th><th>均值</th><th>P50</th><th>P95</th></tr></thead><tbody>" + rows + "</tbody></table>";
        }
      }

      if (!t || !a) {
        document.getElementById("topSummary").textContent = "等待同步雀魂网页牌桌...";
        document.getElementById("topMeta").textContent = "开局后自动通过 WebSocket 实时更新并在游戏画面叠加 HUD";
        document.getElementById("learnBoxes").style.display = "none";
        document.getElementById("diffBox").style.display = "none";
        document.getElementById("catBadge").style.display = "none";
        document.getElementById("handRow").innerHTML = '<span class="sub">暂无手牌</span>';
        document.getElementById("recBody").innerHTML = '<tr><td colspan="5" class="sub">等待同步牌局</td></tr>';
        return;
      }

      const warnBox = document.getElementById("warningBox");
      if (warnBox) {
        const warns = st.warnings || [];
        warnBox.style.display = warns.length ? "block" : "none";
        warnBox.innerHTML = warns.map((w) => "<div>⚠️ " + esc(w) + "</div>").join("");
      }

      const banner = document.getElementById("topBanner");
      banner.className = "banner" + (a.posture === "fold" ? " fold" : "");
      const activeSummary =
        curEngine === "mortal" && st.mortalAdvice?.summary
          ? st.mortalAdvice.summary
          : curEngine === "llm"
            ? "[Agent 模式 · " + activeModelName + "] " + (st.awaitingLlmDecision ? "等待 " + activeModelName + " 决策..." : (a.topAction?.summary || "等待中"))
            : a.topAction?.summary || "等待中";
      document.getElementById("topSummary").textContent = activeSummary;
      const shText = a.currentShanten.shanten === -1 ? "牌形完成" : a.currentShanten.shanten === 0 ? "听牌" : a.currentShanten.shanten + "向听";
      document.getElementById("topMeta").textContent =
        shText + " · 宝牌: " + ((a.dora || []).map((d) => d.label).join("/") || "无") +
        " · 立直威胁: " + (a.riichiThreatCount || 0) + "家" +
        (st.mortalAdvice && curEngine !== "mortal" ? " · Mortal: " + st.mortalAdvice.summary : "");

      const learn = st.latestLearning;
      const learnBoxes = document.getElementById("learnBoxes");
      const catBadge = document.getElementById("catBadge");
      const diffBox = document.getElementById("diffBox");
      if (learn && (learn.why || learn.effect)) {
        learnBoxes.style.display = "grid";
        document.getElementById("whyText").textContent = learn.why || "-";
        document.getElementById("effectText").textContent = learn.effect || "-";
        if (learn.category) {
          catBadge.style.display = "inline-block";
          catBadge.textContent = learn.category;
        }
        if (learn.disagreement && learn.disagreementNote) {
          diffBox.style.display = "block";
          diffBox.textContent = learn.disagreementNote;
        } else {
          diffBox.style.display = "none";
        }
      } else {
        learnBoxes.style.display = "none";
        diffBox.style.display = "none";
        catBadge.style.display = "none";
      }

      document.getElementById("roundInfo").textContent =
        (t.roundLabel || "") + " · 余" + (t.remainingTiles ?? "-") + " · 自家" + (t.scores?.self ?? 25000);
      const pMap = { win: "和牌", push: "进攻", cautious: "谨慎", fold: "弃和" };
      const pb = document.getElementById("postureBadge");
      pb.textContent = pMap[a.posture] || "待机";
      pb.className = "badge " + (a.posture === "fold" ? "badge-red" : "badge-blue");

      const callBar = document.getElementById("callBar");
      const btns = (t.availableActions || []).filter((x) => x !== "riichi");
      callBar.innerHTML = btns.map((act) => '<span class="badge badge-blue">' + esc(act.toUpperCase()) + '</span>').join("") +
        (a.callAdvice ? '<span class="safe" style="font-size:12px;">' + esc(a.callAdvice.reason) + '</span>' : "");

      // Compact read-only inline hand strip
      const slots = a.handSlots || [];
      const recTile = (curEngine === "mortal" && st.mortalAdvice?.tile) || a.topAction?.tile;
      let html = slots.map((tile, i) => {
        const rec = tile.code === recTile && (!a.tsumoTile || !a.topAction?.isTsumoTile || a.topAction?.tileIndex === i);
        return '<span class="chip' + (rec ? ' rec' : '') + (tile.isRed ? ' red' : '') + '">' +
          esc(tile.unicode) + ' ' + esc(tile.label) + ' <span class="mono sub">' + esc(tile.code) + '</span></span>';
      }).join("");
      if (a.tsumoTile) {
        const ts = a.tsumoTile;
        const rec = Boolean(a.topAction?.isTsumoTile) || (curEngine === "mortal" && st.mortalAdvice?.isTsumoTile);
        html += '<span class="chip tsumo' + (rec ? ' rec' : '') + (ts.isRed ? ' red' : '') + '">摸 ' +
          esc(ts.unicode) + ' ' + esc(ts.label) + ' <span class="mono sub">' + esc(ts.code) + '</span></span>';
      }
      document.getElementById("handRow").innerHTML = html;

      // Top-3 candidates comparison
      const recs = (a.recommendations || []).slice(0, 3);
      document.getElementById("recBody").innerHTML = recs.length
        ? recs.map((r) => {
            const sCls = r.safety.level === "safe" ? "safe" : r.safety.level === "danger" ? "danger" : "";
            const route = (r.value?.routes || []).slice(0, 1).map((x) => x.name).join("");
            return '<tr>' +
              '<td><strong>' + esc(r.label) + '</strong> <span class="mono sub">' + esc(r.code) + '</span></td>' +
              '<td>' + (r.shanten === 0 ? "听牌" : r.shanten + "向听") + (r.isFuriten ? ' <span class="danger">振听</span>' : '') + '</td>' +
              '<td><strong>' + r.ukeireCount + '</strong> 枚</td>' +
              '<td><strong>' + (r.value?.exactTenpai && r.value.lowPoints !== r.value.highPoints ? (r.value.lowPoints + "~" + r.value.highPoints) : (r.value?.expectedPoints ?? "-")) + '</strong> <span class="sub">' + esc(route) + '</span></td>' +
              '<td><span class="' + sCls + '">' + r.safety.score + '</span></td></tr>';
          }).join("")
        : '<tr><td colspan="5" class="sub">' + (a.canTsumo ? "可自摸和牌" : "等待摸牌或鸣牌") + '</td></tr>';
    }

    (async () => {
      const res = await fetch("/api/state");
      render(await res.json());
      const es = new EventSource("/events");
      es.onmessage = (e) => render(JSON.parse(e.data));
      es.onerror = () => { document.getElementById("statusLine").textContent = "连接重连中..."; };
    })();
  </script>
</body>
</html>`;
}
