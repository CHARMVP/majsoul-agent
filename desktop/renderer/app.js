import { renderTileHtml } from "/tiles-svg.js";

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const ACT_CN = {
  discard: "切牌",
  riichi: "立直切",
  pon: "碰",
  chi: "吃",
  kan: "杠",
  tsumo: "自摸",
  ron: "荣和",
  skip: "跳过",
};

let latestState = null;
let viewingMatchId = null;
let viewingJournal = null;
let onlyDisagreements = false;
let agentFormDirty = false;
let autoCollapsedOnce = false;

async function apiPost(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function fmtMs(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "-";
  return v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${v.toFixed(1)}ms`;
}

// Tabs
for (const btn of document.querySelectorAll(".tab-btn")) {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab}`));
  });
}

// Electron desktop bridge hooks (shown automatically when running inside Electron)
if (window.majsoulDesktop) {
  $("electronBar").style.display = "flex";
  $("collapseBtn").style.display = "inline-flex";
  $("collapseBtn").addEventListener("click", () => window.majsoulDesktop.togglePanel());
  $("reloadGameBtn").addEventListener("click", () => window.majsoulDesktop.reloadGame());
  $("resyncGameBtn")?.addEventListener("click", async () => {
    const res = await window.majsoulDesktop.resyncGame();
    $("statusLine").textContent = res?.ok
      ? `已重新同步当前牌局（重放 ${res.replayed} 帧，step=${res.lastStep ?? "-"}）`
      : "当前无可重放帧：请点「刷新游戏」让雀魂自动发送重连快照。";
  });
  $("regionSelect").addEventListener("change", (e) => window.majsoulDesktop.switchRegion(e.target.value));
}

// Primary controls
$("modeSuggest").addEventListener("click", () => apiPost("/api/mode", { mode: "suggest" }).then(renderPayload));
$("modeAuto").addEventListener("click", () => apiPost("/api/mode", { mode: "auto" }).then(renderPayload));
$("pauseBtn").addEventListener("click", () =>
  apiPost("/api/mode", { paused: !(latestState && latestState.paused) }).then(renderPayload)
);
$("hudBtn").addEventListener("click", () =>
  apiPost("/api/mode", { hudEnabled: !(latestState && latestState.hudEnabled !== false) }).then(renderPayload)
);
$("engineSelect").addEventListener("change", (e) =>
  apiPost("/api/mode", { engine: e.target.value }).then(renderPayload)
);
$("newMatchBtn")?.addEventListener("click", async () => {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const data = await apiPost("/api/match/select", { matchId: `match-${stamp}` });
  viewingMatchId = null;
  renderPayload(data);
  // If a game is already mid-round, immediately replay current-round frames into the new match!
  if (window.majsoulDesktop?.resyncGame) {
    await window.majsoulDesktop.resyncGame();
  }
});

const NONE_EFFORT_SUPPORTED_RE = /^(gpt-6-sol|gpt-6-luna|gpt-5\.6-sol|gpt-5\.6-sol-fast|gpt-5\.6-luna|gpt-5\.4-nano|gpt-4o)/i;

function modelSupportsNoneEffort(modelName) {
  return NONE_EFFORT_SUPPORTED_RE.test(String(modelName || "").trim());
}

function syncEffortDropdownForModel(modelName) {
  const sel = $("llmEffortSelect");
  if (!sel) return;
  const noneOpt = sel.querySelector('option[value="none"]');
  const allowsNone = modelSupportsNoneEffort(modelName);
  if (noneOpt) {
    noneOpt.disabled = !allowsNone;
    noneOpt.hidden = !allowsNone;
  }
  if (!allowsNone && sel.value === "none") {
    sel.value = "low";
  }
}

// Mark Agent config form dirty when user edits inputs so SSE doesn't overwrite typing
for (const id of [
  "directProvider",
  "directBaseUrl",
  "directApiKey",
  "directModelCustom",
  "llmEffortSelect",
  "llmMaxWaitSelect",
  "llmPlaystyleSelect",
  "llmCustomRules",
]) {
  $(id)?.addEventListener("input", () => {
    agentFormDirty = true;
    if (id === "directModelCustom") syncEffortDropdownForModel($("directModelCustom").value);
  });
}

let cachedModelOptions = ["gpt-6-sol", "gpt-5.6-sol-fast", "gpt-6.1-sol", "gemini-4-neon", "mai-code-2-flash"];

function renderModelSelectOptions(models, selectedModel) {
  const sel = $("directModel");
  if (!sel) return;
  const merged = [...new Set([selectedModel, ...(models || []), ...cachedModelOptions].map((x) => String(x || "").trim()).filter(Boolean))];
  cachedModelOptions = merged;
  sel.innerHTML =
    merged.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join("") +
    '<option value="__custom__">✏ 自定义模型名...</option>';
  if (selectedModel && merged.includes(selectedModel)) {
    sel.value = selectedModel;
    if ($("directModelCustom")) $("directModelCustom").style.display = "none";
  }
}

function getSelectedModelName() {
  const sel = $("directModel");
  if (!sel) return "gpt-6-sol";
  if (sel.value === "__custom__") {
    return $("directModelCustom")?.value?.trim() || "gpt-6-sol";
  }
  return sel.value.trim() || "gpt-6-sol";
}

function getCheckedSkillsFromForm() {
  const boxes = [...document.querySelectorAll('#skillCheckList input[type="checkbox"]')];
  if (boxes.length === 0) return null;
  return boxes.filter((b) => b.checked).map((b) => b.value);
}

async function saveAgentConfig({ collapseOnReady = false } = {}) {
  const model = getSelectedModelName();
  syncEffortDropdownForModel(model);
  const baseUrl = $("directBaseUrl").value.trim();
  const keyVal = $("directApiKey").value.trim();
  const hasExistingKey = Boolean(latestState?.llmConfig?.directApi?.hasApiKey);
  const directApi = {
    enabled: Boolean(baseUrl || keyVal || hasExistingKey),
    provider: $("directProvider").value,
    baseUrl,
    model,
    reasoningEffort: $("llmEffortSelect").value,
  };
  if (keyVal) directApi.apiKey = keyVal;
  try {
    const data = await apiPost("/api/mode", {
      llmConfig: {
        model,
        reasoningEffort: $("llmEffortSelect").value,
        maxLlmWaitMs: Number($("llmMaxWaitSelect").value),
        playstyle: $("llmPlaystyleSelect")?.value || "balanced",
        enabledSkills: getCheckedSkillsFromForm(),
        customInstructions: $("llmCustomRules")?.value?.trim() || "",
        autoPreload: true,
        ponderEnabled: true,
        autoFastTsumogiri: true,
        autoEarlyHonors: true,
        directApi,
      },
    });
    agentFormDirty = false;
    if (collapseOnReady && data?.state?.llmConfig?.directApi?.ready) {
      $("apiConnDetails").open = false;
    }
    showProbeMsg(
      data?.state?.llmConfig?.directApi?.ready
        ? `⏳ 已切换至 ${model}，正在自动预加载 Skill 与打法配置...`
        : "配置已保存，请填写 Base URL 与 API Key 以启用直连。",
      false
    );
    renderPayload(data);
  } catch (err) {
    showProbeMsg(err.message, true);
  }
}

$("saveAgentBtn").addEventListener("click", () => saveAgentConfig({ collapseOnReady: true }));
$("directModel").addEventListener("change", () => {
  const customInput = $("directModelCustom");
  if ($("directModel").value === "__custom__") {
    if (customInput) {
      customInput.style.display = "block";
      customInput.focus();
    }
    return;
  }
  if (customInput) customInput.style.display = "none";
  syncEffortDropdownForModel($("directModel").value);
  saveAgentConfig({ collapseOnReady: false });
});
$("directModelCustom")?.addEventListener("change", () => {
  const val = $("directModelCustom").value.trim();
  if (!val) return;
  renderModelSelectOptions(cachedModelOptions, val);
  saveAgentConfig({ collapseOnReady: false });
});
$("llmEffortSelect").addEventListener("change", () => saveAgentConfig({ collapseOnReady: false }));
$("llmPlaystyleSelect")?.addEventListener("change", () => saveAgentConfig({ collapseOnReady: false }));
$("skillCheckList")?.addEventListener("change", () => saveAgentConfig({ collapseOnReady: false }));
$("preloadNowBtn")?.addEventListener("click", async () => {
  showProbeMsg("⚡ 正在重新读取磁盘 Skill 并预热模型上下文...", false);
  try {
    const data = await apiPost("/api/model/preload", {});
    renderPayload(data);
    const p = data.preload || data.state?.preload;
    if (p?.status === "ready") {
      showProbeMsg(
        `✅ 预加载完成（${p.model} · ${p.loadedSkills?.length || 0} 个 Skill · ${p.latencyMs}ms）`,
        false
      );
    } else if (p?.error) {
      showProbeMsg(`❌ 预加载失败：${p.error}`, true);
    }
  } catch (err) {
    showProbeMsg(`❌ 预加载失败：${err.message}`, true);
  }
});

$("probeApiBtn").addEventListener("click", async () => {
  showProbeMsg("正在刷新可用模型列表...", false);
  try {
    const res = await apiPost("/api/direct-api/probe", {
      provider: $("directProvider").value,
      baseUrl: $("directBaseUrl").value.trim(),
      apiKey: $("directApiKey").value.trim(),
    });
    const cur = getSelectedModelName();
    renderModelSelectOptions(res.models || [], cur);
    showProbeMsg(`✅ 已刷新模型下拉列表（${res.models.length} 个模型 · ${res.latencyMs}ms），直接下拉切换即生效！`, false);
  } catch (err) {
    showProbeMsg(`❌ 检测失败：${err.message}`, true);
  }
});

function showProbeMsg(msg, isError) {
  const el = $("directProbeMsg");
  el.style.display = "block";
  el.style.color = isError ? "#fda4af" : "#86efac";
  el.textContent = msg;
}

// Review / Replay controls
$("filterAllBtn").addEventListener("click", () => {
  onlyDisagreements = false;
  $("filterAllBtn").classList.add("active");
  $("filterDiffBtn").classList.remove("active");
  renderJournal(viewingJournal || latestState?.journal);
});
$("filterDiffBtn").addEventListener("click", () => {
  onlyDisagreements = true;
  $("filterDiffBtn").classList.add("active");
  $("filterAllBtn").classList.remove("active");
  renderJournal(viewingJournal || latestState?.journal);
});
$("matchSelect").addEventListener("change", async (e) => {
  const targetId = e.target.value;
  if (!latestState || targetId === latestState.matchId) {
    viewingMatchId = null;
    viewingJournal = null;
    $("exportJournalLink").href = "/api/journal/export";
    renderJournal(latestState?.journal);
    return;
  }
  viewingMatchId = targetId;
  $("exportJournalLink").href = `/api/journal/export?matchId=${encodeURIComponent(targetId)}`;
  const res = await fetch(`/api/matches/${encodeURIComponent(targetId)}/history`).then((r) => r.json());
  viewingJournal = res.journal;
  renderJournal(viewingJournal);
});
$("clearJournalBtn").addEventListener("click", () => apiPost("/api/journal/clear", {}).then(renderPayload));
$("clearMetricsBtn").addEventListener("click", () => apiPost("/api/metrics/clear", {}).then(renderPayload));

function renderJournal(journal) {
  const box = $("journalList");
  const pill = $("journalCountPill");
  if (!journal || !journal.totalTurns) {
    pill.textContent = "0";
    box.innerHTML = '<div class="card sub">暂无复盘记录，开局后自动写入每巡决策与有效进张。</div>';
    return;
  }
  pill.textContent = journal.disagreements ? `${journal.totalTurns} · ⚡${journal.disagreements}` : String(journal.totalTurns);
  const rows = (journal.entries || []).slice().reverse().filter((e) => !onlyDisagreements || e.disagreement);
  if (!rows.length) {
    box.innerHTML = '<div class="card sub">当前对局暂无有分歧巡（Agent 与 Mortal v4 意见一致）。</div>';
    return;
  }
  const activeModel = latestState?.activeModelName || "gemini-4-neon";
  const engMap = { local: "本地规则", mortal: "Mortal v4", llm: activeModel };

  box.innerHTML = rows
    .map((e) => {
      const actLabel = `${ACT_CN[e.action?.type] || e.action?.type || ""}`;
      const badgeLabel = e.engine === "llm" ? e.model || activeModel : engMap[e.engine] || e.engine;
      const tileSvg = e.action?.tile ? renderTileHtml(e.action.tile, { size: "xs" }) : "";
      const ukeTiles = (e.metrics?.ukeireTiles || [])
        .slice(0, 10)
        .map((u) => `<span style="display:inline-flex;align-items:center;gap:1px;">${renderTileHtml(u.tile, { size: "xs" })}<span class="sub mono">×${u.remaining}</span></span>`)
        .join("");
      const snap = e.tableSnapshot;
      const snapHtml =
        snap && Array.isArray(snap.hand) && snap.hand.length
          ? `<details style="margin-top:5px;"><summary class="sub" style="cursor:pointer;">🀄 当巡手牌快照 (${snap.hand.length}${snap.tsumo ? "+1" : ""}张)</summary><div class="hand-row" style="padding:4px 0 2px;">${snap.hand
              .map((c) => renderTileHtml(c, { size: "xs", highlight: c === e.action?.tile && !e.action?.isTsumoTile ? "primary" : "" }))
              .join("")}${snap.tsumo ? renderTileHtml(snap.tsumo, { size: "xs", isTsumo: true, highlight: snap.tsumo === e.action?.tile && e.action?.isTsumoTile ? "primary" : "" }) : ""}</div></details>`
          : "";
      return `
        <div class="j-card${e.disagreement ? " diff" : ""}">
          <div class="j-top">
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
              <strong>#${e.turn} ${esc(actLabel)}</strong>
              ${tileSvg}
              <span class="pill sky">${esc(badgeLabel)}</span>
              ${e.category ? `<span class="pill">${esc(e.category)}</span>` : ""}
              ${e.disagreement ? '<span class="pill rose">⚡ 有分歧</span>' : ""}
            </div>
            <span class="sub mono">${esc(e.roundLabel || "")}${e.remainingTiles != null ? ` · 余${e.remainingTiles}` : ""}</span>
          </div>
          <div><strong style="color:var(--accent);">因：</strong>${esc(e.why || "-")}</div>
          <div style="margin-top:2px;"><strong style="color:var(--emerald);">下步：</strong>${esc(e.effect || "-")}</div>
          ${ukeTiles ? `<div class="j-uke"><span class="sub">进张(${e.metrics?.ukeireCount ?? 0}枚):</span>${ukeTiles}</div>` : ""}
          ${snapHtml}
          ${e.disagreementNote ? `<div class="diff-alert" style="margin-top:5px;">${esc(e.disagreementNote)}</div>` : ""}
        </div>
      `;
    })
    .join("");
}

function renderTelemetry(m, ponderStats) {
  const head = $("metricsHead");
  const bars = $("metricsBars");
  if (!m || !m.turns) {
    head.textContent = "暂无数据，同步牌局后自动统计每阶段均值 / P50 / P95 / Max。";
    bars.innerHTML = "";
  } else {
    const wallAvg = m.stages.wallTurnMs?.avg ?? m.stages.totalMs?.avg;
    head.innerHTML = `已统计 <strong>${m.turns}</strong> 巡 · 单巡均耗 <strong class="mono">${fmtMs(wallAvg)}</strong> · 缓存命中 <strong class="mono">${m.cacheHitRatePct}%</strong>`;
    const items = [
      ["对手动画", m.stages.oppWaitMs, ""],
      ["WS 解析", m.stages.visionParseMs, "local"],
      ["引擎计算", m.stages.engineMs, "local"],
      ["Agent 思考", m.stages.llmDecideMs, "llm"],
      ["出牌执行", m.stages.gameActMs, "local"],
      ["单巡总墙钟", m.stages.wallTurnMs, ""],
    ];
    const maxVal = Math.max(1000, ...items.map(([, s]) => s?.avg || 0));
    bars.innerHTML = items
      .map(([name, s, cls]) => {
        const pct = s?.avg != null ? Math.min(100, Math.max(2, (s.avg / maxVal) * 100)) : 0;
        return `
          <div class="metric-row" title="P50: ${fmtMs(s?.p50)} | P95: ${fmtMs(s?.p95)} | Max: ${fmtMs(s?.max)}">
            <span>${esc(name)}</span>
            <div class="m-track"><div class="m-fill ${cls}" style="width:${pct.toFixed(1)}%"></div></div>
            <span class="mono" style="text-align:right;">${fmtMs(s?.avg)}</span>
          </div>
          <div class="sub mono" style="margin:-3px 0 6px 96px;">P50 ${fmtMs(s?.p50)} · P95 ${fmtMs(s?.p95)} · Max ${fmtMs(s?.max)}</div>
        `;
      })
      .join("");
  }

  const ps = ponderStats || { hits: 0, misses: 0, autoFast: 0, deadlineFallbacks: 0 };
  $("ponderStatsBox").innerHTML = `
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <span class="pill emerald">预思考命中: ${ps.hits || 0}</span>
      <span class="pill sky">自动快通: ${ps.autoFast || 0}</span>
      <span class="pill amber">Mortal 8s兜底: ${ps.deadlineFallbacks || 0}</span>
      <span class="pill">预思考未中: ${ps.misses || 0}</span>
    </div>
  `;
}

function renderPayload(payload) {
  const st = payload.state || payload;
  latestState = st;
  const t = st.table;
  const a = st.analysis;
  const eng = st.engine || "local";
  const modelName = st.activeModelName || "gemini-4-neon";

  // Top bar state
  $("statusDot").className = "brand-dot" + (st.paused ? " paused" : "");
  const badgeText = eng === "llm" ? modelName : eng === "mortal" ? "Mortal v4" : "本地规则";
  $("engineBadge").textContent = badgeText;
  $("engineBadge").className = "pill " + (eng === "mortal" ? "emerald" : eng === "llm" ? "sky" : "amber");

  $("modeSuggest").className = "btn" + (st.mode === "suggest" ? " active" : "");
  $("modeAuto").className = "btn" + (st.mode === "auto" ? " emerald" : "");
  $("pauseBtn").textContent = st.paused ? "已暂停 · 点击恢复" : "紧急暂停";
  $("pauseBtn").className = "btn danger" + (st.paused ? " active" : "");
  $("hudBtn").textContent = st.hudEnabled !== false ? "HUD 开" : "HUD 关";
  $("hudBtn").className = "btn" + (st.hudEnabled !== false ? " active" : "");

  $("engineSelect").value = eng === "llm" ? "llm" : "mortal";
  const mOpt = $("engineSelect").querySelector('option[value="mortal"]');
  if (mOpt) mOpt.textContent = st.mortalAvailable === false ? "Mortal v4（未部署）" : "Mortal v4";

  $("statusLine").textContent =
    `${st.mode === "auto" ? "Agent" : "仅建议"} · 引擎: ${eng === "llm" ? `Agent 模式 (${modelName})` : badgeText} · 对局: ${st.matchId}`;

  // Agent drawer
  $("agentDrawer").style.display = eng === "llm" ? "flex" : "none";
  const da = st.llmConfig?.directApi || {};
  const pl = st.preload || {};
  const statusPillText = !da.ready
    ? "待配置连接"
    : pl.status === "loading"
      ? `⏳ 预加载中 · ${modelName}`
      : pl.status === "ready"
        ? `✅ 已预热 ${pl.latencyMs}ms · ${modelName}`
        : pl.status === "error"
          ? `⚠ 预热失败 · ${modelName}`
          : `已连接 · ${modelName}`;
  $("directStatusPill").textContent = statusPillText;
  $("directStatusPill").className =
    "pill " + (!da.ready || pl.status === "loading" ? "amber" : pl.status === "error" ? "rose" : "emerald");

  // Compact preloaded Skill + Playstyle + Custom Rules chip strip
  const chipsEl = $("preloadChips");
  if (chipsEl) {
    const chips = [];
    for (const sk of pl.loadedSkills || []) {
      chips.push(`<span class="pill sky" title="已预加载 Skill (${sk.chars}字)">📘 ${esc(sk.name)}</span>`);
    }
    if (pl.playstyleLabel) {
      chips.push(`<span class="pill">${esc(pl.playstyleLabel.replace(/（默认）/, ""))}</span>`);
    }
    if (pl.customInstructions) {
      chips.push(`<span class="pill emerald" title="${esc(pl.customInstructions)}">✏ 自定义规则</span>`);
    }
    if (pl.status === "ready" && pl.cachedTokens > 0) {
      chips.push(`<span class="pill emerald">⚡ 缓存 ${pl.cachedTokens}t</span>`);
    }
    chipsEl.innerHTML = chips.join("") || '<span class="sub">尚未挂载 Skill</span>';
  }

  if (da.ready && !autoCollapsedOnce) {
    $("apiConnDetails").open = false;
    autoCollapsedOnce = true;
  }
  if (!agentFormDirty) {
    const resolvedModel = da.model || st.llmConfig?.model || "gpt-6-sol";
    $("directProvider").value = da.provider || "openai";
    $("directBaseUrl").value = da.baseUrl || "";
    renderModelSelectOptions(st.availableDirectModels || [], resolvedModel);
    syncEffortDropdownForModel(resolvedModel);
    const wantedEffort = st.llmConfig?.reasoningEffort || (modelSupportsNoneEffort(resolvedModel) ? "none" : "low");
    $("llmEffortSelect").value = !modelSupportsNoneEffort(resolvedModel) && wantedEffort === "none" ? "low" : wantedEffort;
    $("llmMaxWaitSelect").value = String(st.llmConfig?.maxLlmWaitMs ?? 8000);
    if ($("llmPlaystyleSelect")) $("llmPlaystyleSelect").value = st.llmConfig?.playstyle || "balanced";
    if ($("llmCustomRules")) $("llmCustomRules").value = st.llmConfig?.customInstructions || "";
    const skillBox = $("skillCheckList");
    if (skillBox && Array.isArray(pl.availableSkills)) {
      const enabledIds = Array.isArray(st.llmConfig?.enabledSkills)
        ? new Set(st.llmConfig.enabledSkills)
        : new Set(pl.availableSkills.map((s) => s.id));
      skillBox.innerHTML = pl.availableSkills.length
        ? pl.availableSkills
            .map(
              (sk) =>
                `<label class="skill-item" title="${esc(sk.description || sk.name)}"><input type="checkbox" value="${esc(sk.id)}" ${enabledIds.has(sk.id) ? "checked" : ""} /> <span>${esc(sk.name)}</span> <span class="sub">(${sk.chars}字)</span></label>`
            )
            .join("")
        : '<span class="sub">未检测到 .github/skills/ 下的 Skill</span>';
    }
    if (da.hasApiKey && !$("directApiKey").value) {
      $("directApiKey").placeholder = "已通过本机默认配置加载（留空保持不变）";
    }
  }
  if (st.directLlmError) {
    showProbeMsg(`直连调用报错：${st.directLlmError}`, true);
  } else if (pl.status === "error" && pl.error) {
    showProbeMsg(`预加载提示：${pl.error}`, true);
  }

  // Match history selector
  if (Array.isArray(payload.matches)) {
    const sel = $("matchSelect");
    const curSel = viewingMatchId || st.matchId;
    const opts = payload.matches.some((m) => m.matchId === st.matchId)
      ? payload.matches
      : [{ matchId: st.matchId, turns: st.journal?.totalTurns || 0 }, ...payload.matches];
    sel.innerHTML = opts
      .map((m) => `<option value="${esc(m.matchId)}">${esc(m.matchId)} (${m.turns}巡${m.disagreements ? ` · ⚡${m.disagreements}` : ""})</option>`)
      .join("");
    sel.value = curSel;
  }

  if (!viewingMatchId) {
    renderJournal(st.journal);
    const sumCard = $("roundSummaryCard");
    if (sumCard) {
      sumCard.style.display = st.roundSummary ? "block" : "none";
      if (st.roundSummary) $("roundSummaryText").textContent = st.roundSummary;
    }
  }
  renderTelemetry(st.metrics, st.ponderStats);

  // Live board section
  if (!t || !a) {
    $("heroTileBox").innerHTML = "";
    $("heroSummary").textContent = "等待雀魂牌局同步...";
    $("heroMeta").textContent = "在左侧雀魂页面进入对局后，WebSocket 自动实时同步牌面与游戏内透明 HUD。";
    $("learnGrid").style.display = "none";
    $("diffAlert").style.display = "none";
    $("doraStrip").innerHTML = "";
    $("handStrip").innerHTML = '<span class="sub">暂无手牌数据</span>';
    $("agentChoiceText").textContent = "等待开局";
    $("mortalChoiceText").textContent = "等待同步";
    return;
  }

  const doraSet = new Set((a.dora || []).map((d) => d.code));
  $("doraStrip").innerHTML =
    '<span class="sub">宝牌:</span>' +
    ((a.dora || []).map((d) => renderTileHtml(d.code, { size: "xs", isDora: true })).join("") || '<span class="sub">无</span>');

  // Only highlight actual Agent or Mortal v4 decision (never the removed heuristic rule engine!)
  const plan = st.pendingPlan?.status === "pending" ? st.pendingPlan : null;
  const primaryTile = plan?.tile || st.mortalAdvice?.tile || null;
  const primaryIsTsumo = plan ? Boolean(plan.isTsumoTile) : Boolean(st.mortalAdvice?.isTsumoTile);
  const mortalAltTile =
    eng === "llm" && plan?.tile && st.mortalAdvice?.tile && st.mortalAdvice.tile !== plan.tile
      ? st.mortalAdvice.tile
      : null;

  $("heroCard").className = "hero" + (a.posture === "fold" ? " fold" : "");
  $("heroTileBox").innerHTML = primaryTile ? renderTileHtml(primaryTile, { size: "lg", isDora: doraSet.has(primaryTile), highlight: "primary" }) : "";
  $("posturePill").textContent = a.posture === "fold" ? "🛡 优先防守" : a.posture === "cautious" ? "⚖ 攻守平衡" : "⚔ 主动推进";
  $("posturePill").className = "pill " + (a.posture === "fold" ? "rose" : a.posture === "cautious" ? "amber" : "emerald");
  $("roundPill").textContent = `${t.roundLabel || ""} · 余${t.remainingTiles}`;

  const fmtTile = (code) => {
    if (typeof code !== "string") return "";
    const m = code.trim().match(/^0([mps])$/i);
    return m ? `赤5${m[1].toLowerCase()}` : code;
  };
  const fmtPlan = (p) => {
    if (!p) return "";
    if (p.actionType === "chi" && p.meldShape) {
      const used = Array.isArray(p.consumedTiles) && p.consumedTiles.length ? `（用${p.consumedTiles.map(fmtTile).join("")}）` : "";
      return `吃 ${p.meldShape}${used}`;
    }
    return `${ACT_CN[p.actionType] || p.actionType}${p.tile ? " " + fmtTile(p.tile) : ""}`;
  };
  const waitSec = ((st.llmConfig?.maxLlmWaitMs ?? 8000) / 1000).toFixed(1);
  const cleanMortalChoice =
    st.mortalAdvice?.actionType && st.mortalAdvice.actionType !== "wait"
      ? fmtPlan(st.mortalAdvice)
      : "";
  const summaryTxt =
    eng === "mortal"
      ? cleanMortalChoice || "等待本巡行动..."
      : plan
        ? `[${modelName}] ${fmtPlan(plan)}`
        : !da.ready
          ? st.mode === "auto"
            ? `[Agent 模式] 未配置直连，${waitSec}s 后自动兜底出牌`
            : `[Agent 模式] 请展开上方「接口连接设置」填写 Base URL 与 API Key`
          : st.awaitingLlmDecision
            ? `[${modelName}] 思考中...`
            : cleanMortalChoice || "等待本巡行动...";
  $("heroSummary").textContent = summaryTxt;

  const sh = a.currentShanten?.shanten;
  const shTxt = sh === -1 ? "和牌形" : sh === 0 ? "听牌" : `${sh}向听`;
  const valRef = a.recommendations?.[0]?.value || a.handValue;
  const ptsTxt = valRef
    ? valRef.exactTenpai && valRef.lowPoints !== valRef.highPoints
      ? ` · 预估 ${valRef.lowPoints}~${valRef.highPoints}点`
      : ` · 预估 ${valRef.expectedPoints}点`
    : "";
  $("heroMeta").textContent = `${shTxt}${ptsTxt} · 立直威胁: ${a.riichiThreatCount || 0}家`;

  const learn = st.latestLearning;
  if (learn && (learn.why || learn.effect)) {
    $("learnGrid").style.display = "grid";
    $("whyText").textContent = learn.why || "-";
    $("effectText").textContent = learn.effect || "-";
    if (learn.category) {
      $("catPill").style.display = "inline-flex";
      $("catPill").textContent = learn.category;
    } else {
      $("catPill").style.display = "none";
    }
    if (learn.disagreement && learn.disagreementNote) {
      $("diffAlert").style.display = "block";
      $("diffAlert").textContent = learn.disagreementNote;
    } else {
      $("diffAlert").style.display = "none";
    }
  } else {
    $("learnGrid").style.display = "none";
    $("diffAlert").style.display = "none";
  }

  const warns = st.warnings || [];
  $("warningBanner").style.display = warns.length ? "block" : "none";
  $("warningBanner").innerHTML = warns.map((w) => `<div>⚠️ ${esc(w)}</div>`).join("");

  // Call buttons indicator
  $("callBar").innerHTML = (t.availableActions || [])
    .map((act) => `<span class="pill ${act === "riichi" || act === "tsumo" || act === "ron" ? "rose" : "sky"}">${esc(ACT_CN[act] || act)}</span>`)
    .join("");

  // Visual SVG Hand (highlights only real Agent / Mortal v4 choice)
  let markedPrimary = false;
  let markedAlt = false;
  const closedHtml = (a.handSlots || [])
    .map((slot) => {
      let hl = "";
      if (!markedPrimary && slot.code === primaryTile && !primaryIsTsumo) {
        hl = "primary";
        markedPrimary = true;
      } else if (!markedAlt && slot.code === mortalAltTile) {
        hl = "runner";
        markedAlt = true;
      }
      return renderTileHtml(slot.code, { size: "sm", isDora: doraSet.has(slot.code), highlight: hl });
    })
    .join("");
  const tsumoHtml = t.tsumo
    ? renderTileHtml(t.tsumo, {
        size: "sm",
        isDora: doraSet.has(t.tsumo),
        isTsumo: true,
        highlight: !markedPrimary && t.tsumo === primaryTile ? "primary" : "",
      })
    : "";
  $("handStrip").innerHTML = closedHtml + tsumoHtml || '<span class="sub">暂无手牌</span>';

  // Dual-Brain side-by-side comparison (Agent vs Mortal v4 — zero rule engine!)
  const agentHtml =
    eng !== "llm"
      ? '<span class="sub">当前为纯 Mortal v4 模式</span>'
      : plan
        ? `<div style="display:flex;align-items:center;gap:6px;">${plan.tile ? renderTileHtml(plan.tile, { size: "xs", isDora: doraSet.has(plan.tile), highlight: "primary" }) : ""}<strong>${esc(fmtPlan(plan))}</strong> <span class="pill sky">${esc(modelName)}</span></div>`
        : !da.ready
          ? `<span class="sub">未配置直连（${waitSec}s 后由 Mortal v4 兜底）</span>`
          : `<span class="sub">思考中 (${esc(modelName)})...</span>`;
  $("agentChoiceText").innerHTML = agentHtml;

  const ma = st.mortalAdvice;
  const mortalHtml = ma && ma.actionType
    ? `<div style="display:flex;align-items:center;gap:6px;">${ma.tile ? renderTileHtml(ma.tile, { size: "xs", isDora: doraSet.has(ma.tile) }) : ""}<strong>${esc(ACT_CN[ma.actionType] || ma.actionType)}${ma.tile ? " " + esc(ma.tile) : ""}</strong></div>`
    : '<span class="sub">等待本巡同步</span>';
  $("mortalChoiceText").innerHTML = mortalHtml;
}

// Initial load + SSE live stream
fetch("/api/state").then((r) => r.json()).then(renderPayload).catch(() => {});
const es = new EventSource("/events");
es.onmessage = (ev) => {
  try {
    renderPayload(JSON.parse(ev.data));
  } catch {}
};
es.onerror = () => {
  $("statusLine").textContent = "本地引擎重连中...";
};
