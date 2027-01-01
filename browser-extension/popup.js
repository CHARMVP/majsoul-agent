const $ = (id) => document.getElementById(id);
const DEFAULT_CFG = {
  bridgeBaseUrl: "http://127.0.0.1:14720",
  bridgeToken: "",
  enabled: true,
};

let cfg = { ...DEFAULT_CFG };
let liveState = null;

function parsePairingInput(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const hashIdx = s.indexOf("#");
  if (hashIdx > 0) {
    const url = s.slice(0, hashIdx).trim().replace(/\/api\/ws-bridge$/i, "").replace(/\/$/, "");
    const tok = s.slice(hashIdx + 1).trim();
    if (url && tok) return { bridgeBaseUrl: url, bridgeToken: tok };
  }
  return null;
}

function showMsg(text, isError = false) {
  const el = $("pairMsg");
  el.style.display = "block";
  el.style.color = isError ? "#fda4af" : "#86efac";
  el.textContent = text;
}

async function fetchBridge(path, { method = "GET", body = null } = {}) {
  if (!cfg.bridgeBaseUrl || !cfg.bridgeToken) {
    throw new Error("请先从 Copilot 面板点击「🔗 配对插件」并粘贴到此处");
  }
  const url = cfg.bridgeBaseUrl.replace(/\/$/, "") + path;
  const res = await fetch(url, {
    method,
    headers: {
      "X-Majsoul-Bridge-Token": cfg.bridgeToken,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function queryActiveMajsoulTab(type) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return null;
    return await chrome.tabs.sendMessage(tab.id, { type });
  } catch {
    return null;
  }
}

function renderState(payload, pageStatus) {
  const st = payload?.state || null;
  liveState = st;
  if (!st) {
    $("controlCard").style.display = "none";
    $("statusDot").className = "dot err";
    return;
  }
  $("controlCard").style.display = "block";
  $("pairDetails").open = false;
  $("statusDot").className = "dot ok";

  const eng = st.engine || "llm";
  const model =
    eng === "llm"
      ? (st.llmConfig?.directApi?.enabled && st.llmConfig?.directApi?.model) || st.llmConfig?.model || "gemini-4-neon"
      : "Mortal v4";
  $("modelBadge").textContent = model;

  const pageTxt = pageStatus?.status
    ? ` · 网页已捕获 ${pageStatus.status.historyFrames} 帧`
    : " · 请打开雀魂网页标签";
  $("statusLine").textContent = `已连接 Copilot（${st.matchId}）${pageTxt}`;

  $("modeAutoBtn").className = "btn" + (st.mode === "auto" ? " emerald" : "");
  $("modeSuggestBtn").className = "btn" + (st.mode === "suggest" ? " active" : "");
  $("pauseBtn").textContent = st.paused ? "已暂停 · 恢复" : "紧急暂停";
  $("pauseBtn").className = "btn danger" + (st.paused ? " active" : "");
  $("hudBtn").textContent = st.hudEnabled !== false ? "HUD 开" : "HUD 关";
  $("hudBtn").className = "btn" + (st.hudEnabled !== false ? " active" : "");

  const t = st.table;
  $("roundLabel").textContent = t ? `${t.roundLabel || ""} · 余${t.remainingTiles}` : "等待开局";

  const m = st.metrics;
  const latEl = $("latencyStrip");
  if (latEl) {
    if (m && m.turns > 0) {
      const fmt = (v) => (typeof v !== "number" ? "-" : v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${Math.round(v)}ms`);
      latEl.style.display = "block";
      latEl.textContent = `⏱ ${m.turns}巡 · 均决策 ${fmt(m.avgMs?.llmDecideMs)} · P95 ${fmt(m.p95Ms?.llmDecideMs)} · 墙钟 ${fmt(m.avgMs?.wallTurnMs)}`;
    } else {
      latEl.style.display = "none";
    }
  }

  const learn = st.latestLearning;
  const plan = st.pendingPlan?.status === "pending" ? st.pendingPlan : null;
  if (learn || plan) {
    $("coachBox").style.display = "flex";
    const actMap = { discard: "切", riichi: "立直切", pon: "碰", chi: "吃", kan: "杠", tsumo: "自摸", ron: "荣和", skip: "跳过" };
    const headline = plan
      ? `本巡：${actMap[plan.actionType] || plan.actionType} ${plan.tile || ""}`
      : st.analysis?.topAction?.summary || "已同步牌面";
    $("coachHeadline").textContent = headline;
    $("coachWhy").textContent = learn?.why ? `💡 ${learn.why}` : "";
    $("coachEffect").textContent = learn?.effect ? `🎯 ${learn.effect}` : "";
  } else {
    $("coachBox").style.display = "none";
  }
}

async function tryAutoPair(baseUrl) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "AUTO_PAIR", bridgeBaseUrl: baseUrl }, (res) => {
      if (chrome.runtime.lastError) return resolve({ ok: false, error: chrome.runtime.lastError.message });
      resolve(res || { ok: false, error: "无响应" });
    });
  });
}

async function refresh() {
  const pageStatus = await queryActiveMajsoulTab("GET_PAGE_STATUS");
  if (!cfg.bridgeToken) {
    $("statusLine").textContent = "正在自动配对 Copilot 桥接...";
    const paired = await tryAutoPair(cfg.bridgeBaseUrl);
    if (paired.ok && paired.bridgeToken) {
      cfg.bridgeBaseUrl = paired.bridgeBaseUrl;
      cfg.bridgeToken = paired.bridgeToken;
      $("bridgeUrl").value = cfg.bridgeBaseUrl;
      $("bridgeToken").value = cfg.bridgeToken;
    } else {
      $("statusDot").className = "dot";
      $("statusLine").textContent = "未检测到 Copilot 桥接（请先打开右侧雀魂 AI 助手面板，或手动粘贴配对码）。";
      $("controlCard").style.display = "none";
      $("pairDetails").open = true;
      return;
    }
  }
  try {
    const data = await fetchBridge("/api/ext/state");
    renderState(data, pageStatus);
  } catch (err) {
    // Auto re-pair once if token changed or bridge restarted on 14720
    const paired = await tryAutoPair(cfg.bridgeBaseUrl);
    if (paired.ok && paired.bridgeToken) {
      cfg.bridgeBaseUrl = paired.bridgeBaseUrl;
      cfg.bridgeToken = paired.bridgeToken;
      $("bridgeUrl").value = cfg.bridgeBaseUrl;
      $("bridgeToken").value = cfg.bridgeToken;
      try {
        const data = await fetchBridge("/api/ext/state");
        renderState(data, pageStatus);
        return;
      } catch {}
    }
    $("statusDot").className = "dot err";
    $("statusLine").textContent = `未连接到 Copilot：${err.message}`;
    $("controlCard").style.display = "none";
    $("pairDetails").open = true;
  }
}

async function setMode(patch) {
  try {
    const data = await fetchBridge("/api/ext/mode", { method: "POST", body: patch });
    await queryActiveMajsoulTab("KICK_LOOP");
    const pageStatus = await queryActiveMajsoulTab("GET_PAGE_STATUS");
    renderState(data, pageStatus);
  } catch (err) {
    showMsg(`操作失败：${err.message}`, true);
  }
}

$("pairingPaste").addEventListener("input", () => {
  const parsed = parsePairingInput($("pairingPaste").value);
  if (parsed) {
    $("bridgeUrl").value = parsed.bridgeBaseUrl;
    $("bridgeToken").value = parsed.bridgeToken;
  }
});

$("enabledToggle").addEventListener("change", () => {
  cfg.enabled = $("enabledToggle").checked;
  chrome.storage.local.set({ enabled: cfg.enabled });
});

$("saveBtn").addEventListener("click", async () => {
  const pasted = parsePairingInput($("pairingPaste").value);
  cfg.bridgeBaseUrl = (pasted ? pasted.bridgeBaseUrl : $("bridgeUrl").value).trim().replace(/\/api\/ws-bridge$/i, "").replace(/\/$/, "");
  cfg.bridgeToken = (pasted ? pasted.bridgeToken : $("bridgeToken").value).trim();
  cfg.enabled = $("enabledToggle").checked;
  $("bridgeUrl").value = cfg.bridgeBaseUrl;
  $("bridgeToken").value = cfg.bridgeToken;

  await new Promise((r) => chrome.storage.local.set(cfg, r));
  showMsg("正在测试连接 Copilot 桥接...", false);
  try {
    const data = await fetchBridge("/api/ext/state");
    showMsg("✅ 连接成功！配对信息已保存，以后打开雀魂自动直连。", false);
    const pageStatus = await queryActiveMajsoulTab("GET_PAGE_STATUS");
    renderState(data, pageStatus);
  } catch (err) {
    showMsg(`❌ 连接失败：${err.message}`, true);
  }
});

$("modeAutoBtn").addEventListener("click", () => setMode({ mode: "auto" }));
$("modeSuggestBtn").addEventListener("click", () => setMode({ mode: "suggest" }));
$("pauseBtn").addEventListener("click", () => setMode({ paused: !(liveState && liveState.paused) }));
$("hudBtn").addEventListener("click", () => setMode({ hudEnabled: !(liveState && liveState.hudEnabled !== false) }));
$("resyncBtn").addEventListener("click", async () => {
  const res = await queryActiveMajsoulTab("RESYNC_GAME");
  if (res?.ok) {
    $("statusLine").textContent = `✅ 已重新同步当前牌局（重放 ${res.replayed} 帧，step=${res.lastStep ?? "-"}）`;
  } else {
    $("statusLine").textContent = res?.error ? `同步提示：${res.error}` : "请先切到雀魂网页标签后再点「重新同步」。";
  }
});

chrome.storage.local.get(DEFAULT_CFG, (stored) => {
  cfg = { ...DEFAULT_CFG, ...stored };
  $("enabledToggle").checked = cfg.enabled !== false;
  $("bridgeUrl").value = cfg.bridgeBaseUrl || DEFAULT_CFG.bridgeBaseUrl;
  $("bridgeToken").value = cfg.bridgeToken || "";
  refresh();
});
