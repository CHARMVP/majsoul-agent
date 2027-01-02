import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { joinSession, createCanvas, CanvasError } from "@microsoft/copilot-sdk/extension";
import manifest from "./extension.json" with { type: "json" };
import { renderCanvasHtml } from "./ui.mjs";
import { MatchStore, buildAgentBrief, detectObservationWarnings, sanitizeMatchId } from "../../../src/state/store.mjs";
import { computeGameRect, getActionButtonTarget, getHandTileTarget, getObservationRegions } from "../../../src/computer-use/layout.mjs";
import { ALLOWED_WEB_ORIGINS, buildBrowserAutoLoopScript } from "../../../src/protocol/web-loop.mjs";
import { decodeWsFrameBatch } from "../../../src/protocol/liqi.mjs";
import { MortalClient } from "../../../src/policy/mortal.mjs";
import {
  SUPPORTED_LLM_MODELS,
  buildLlmSubagentSpec,
  buildPonderWorkerSpec,
  normalizeLlmConfig,
} from "../../../src/policy/llm-subagent.mjs";
import {
  buildPonderContext,
  computePonderHandKey,
  matchPonderPlan,
  normalizePonderPlan,
  safeDeriveWaitingTable,
} from "../../../src/policy/ponder.mjs";
import { pickObviousAutoLlmMove } from "../../../src/policy/fast-turn.mjs";
import { callDirectLlm, resolveDirectApiConfig } from "../../../src/policy/direct-llm.mjs";
import {
  expandTurnInput,
  formatCompactPonderText,
  formatCompactTurnText,
} from "../../../src/policy/compact-brief.mjs";
import { doraIndicatorsToTiles, formatMpsz, parseTiles } from "../../../src/mahjong/tiles.mjs";

const DEFAULT_BRIDGE_PORT = Number(process.env.MAJSOUL_BRIDGE_PORT || 14720);
const EXTENSION_ORIGIN_RE = /^(chrome|edge|moz)-extension:\/\/[a-z0-9-]+$/i;

function loadOrCreatePersistentBridgeToken() {
  try {
    const dir = join(homedir(), ".majsoul-agent");
    const file = join(dir, "bridge-token");
    if (existsSync(file)) {
      const existing = readFileSync(file, "utf-8").trim();
      if (/^[a-f0-9]{32,64}$/i.test(existing)) return existing;
    }
    mkdirSync(dir, { recursive: true });
    const fresh = randomBytes(16).toString("hex");
    writeFileSync(file, fresh + "\n", { encoding: "utf-8", mode: 0o600 });
    return fresh;
  } catch {
    return randomBytes(16).toString("hex");
  }
}

const stores = new Map(); // baseDir -> MatchStore
const panels = new Map(); // instanceId -> { server, url, matchId, store, sseClients }
const mortalClient = new MortalClient();
const mortalSyncedMatches = new Set();
const mortalQueues = new Map(); // matchId -> Promise chain to serialize concurrent WS frames
let lastMortalError = null;

process.once("exit", () => mortalClient.close());

async function _syncMortalSerial(matchId, store, { forceReplay = false } = {}) {
  const state = store.load(matchId);
  if (!mortalClient.availability().available) return state;
  const tracker = store.getWsTracker(matchId);
  if (tracker.selfSeat === null) return state;

  const needMortal = state.engine === "mortal" || state.engine === "llm" || mortalSyncedMatches.has(matchId);
  if (!needMortal) return state;

  let events = [];
  if (forceReplay || !mortalSyncedMatches.has(matchId)) {
    events = tracker.getRoundMjaiEvents();
    tracker.drainMjaiEvents();
  } else {
    events = tracker.drainMjaiEvents();
  }
  if (events.length === 0) return state;

  try {
    const res = await mortalClient.react(matchId, {
      playerId: tracker.selfSeat,
      events,
      table: state.table,
      viewport: state.viewport,
    });
    mortalSyncedMatches.add(matchId);
    lastMortalError = null;
    if (res.action) {
      return store.applyMortalDecision(matchId, res);
    }
    return store.load(matchId);
  } catch (err) {
    lastMortalError = err?.message || String(err);
    console.error(`[mortal] react failed (step=${state.wsStatus?.lastStep ?? "?"}): ${lastMortalError}`);
    // Auto-heal once on transient Mortal desync by replaying the full current round cleanly!
    mortalSyncedMatches.delete(matchId);
    if (!forceReplay) {
      const fullEvents = tracker.getRoundMjaiEvents();
      if (fullEvents.length > 0) {
        try {
          const retryRes = await mortalClient.react(matchId, {
            playerId: tracker.selfSeat,
            events: fullEvents,
            table: state.table,
            viewport: state.viewport,
          });
          mortalSyncedMatches.add(matchId);
          lastMortalError = null;
          if (retryRes.action) return store.applyMortalDecision(matchId, retryRes);
        } catch (retryErr) {
          lastMortalError = retryErr?.message || String(retryErr);
          console.error(`[mortal] replay failed (${fullEvents.length} evs): ${lastMortalError}`);
        }
      }
    }
    return store.load(matchId);
  }
}

function syncMortalIfNeeded(matchId, store, opts = {}) {
  const prev = mortalQueues.get(matchId) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => _syncMortalSerial(matchId, store, opts));
  mortalQueues.set(matchId, next);
  return next;
}

function getStore(ctx) {
  const workspacePath = ctx.session?.workspacePath;
  const baseDir = workspacePath
    ? join(workspacePath, "majsoul-matches")
    : join(tmpdir(), "majsoul-agent-matches");
  let store = stores.get(baseDir);
  if (!store) {
    store = new MatchStore(baseDir);
    stores.set(baseDir, store);
  }
  return store;
}

const HUD_ACT_CN = {
  discard: "切",
  riichi: "立直",
  pon: "碰",
  chi: "吃",
  kan: "杠",
  tsumo: "自摸",
  ron: "荣和",
  skip: "跳过",
};

const fmtHudTile = (code) => {
  if (typeof code !== "string") return "";
  const m = code.trim().match(/^0([mps])$/i);
  return m ? `赤5${m[1].toLowerCase()}` : code;
};

function buildHudPayload(state) {
  if (state.hudEnabled === false) return { enabled: false };
  // Never draw stale on-disk hand markers when the live WS tracker has not yet synced the current round!
  if (state.wsStatus && state.wsStatus.hasRound === false) {
    return { enabled: true, paused: Boolean(state.paused), engine: state.engine || "llm", headline: "正在自动同步当前牌局...", markers: [] };
  }
  const t = state.table;
  const a = state.analysis;
  const learning = state.latestLearning || null;
  const engine = state.engine || "local";
  const markers = [];

  if (t && a && !state.wsStatus?.roundEnded) {
    const plan = state.pendingPlan?.status === "pending" ? state.pendingPlan : null;
    const primarySteps = plan?.steps || [];
    const planSource = plan?.source || (engine === "mortal" ? "ml" : "agent");
    const isMlPrimary = engine === "mortal" || planSource === "ml_fallback" || planSource === "ml";
    const ownerPrefix = isMlPrimary ? "ML " : planSource === "ponder" ? "预案 " : "";
    if (primarySteps.length > 0) {
      for (const s of primarySteps) {
        const isTile =
          (typeof s.normY === "number" && s.normY >= 0.85 && s.normX >= 0.1 && s.normX <= 0.88) ||
          (s.kind === "drag" && typeof s.toY === "number" && s.toY < s.y - 30);
        const cnAct = HUD_ACT_CN[plan.actionType] || plan.actionType || "";
        const tileText = fmtHudTile(plan.tile || "");
        const tileLbl =
          plan.actionType === "riichi"
            ? `▼ ${ownerPrefix}立直切 ${tileText}`
            : `▼ ${ownerPrefix}切 ${tileText}`;
        const btnLbl = s.comboLabel
          ? `▼ 选 ${s.comboLabel}`
          : s.meldShape
            ? `▼ ${ownerPrefix}${cnAct} ${s.meldShape}`
            : `▼ ${ownerPrefix}${cnAct}`;
        markers.push({
          kind: isTile ? "tile" : "button",
          primary: true,
          normX: s.normX,
          normY: s.normY,
          label: isTile ? tileLbl : btnLbl,
        });
      }
      // For Chi (1 or multi-combo), also highlight the exact 2 hand tiles being consumed so the shape is unmistakable!
      if (plan.actionType === "chi" && Array.isArray(plan.consumedTiles) && plan.consumedTiles.length > 0) {
        const usedIdx = new Set();
        for (const code of plan.consumedTiles) {
          const idx = (a.handSlots || []).findIndex((slot, i) => slot.code === code && !usedIdx.has(i));
          if (idx >= 0) {
            usedIdx.add(idx);
            try {
              const pt = getHandTileTarget({
                tileIndex: idx,
                closedCount: a.handSlots.length,
                isTsumoTile: false,
                viewport: state.viewport,
              });
              markers.push({
                kind: "tile",
                primary: true,
                normX: pt.normX,
                normY: pt.normY,
                label: `吃用 ${fmtHudTile(code)}`,
              });
            } catch {}
          }
        }
      }
      // Show local ML secondary blue box whenever local ML disagrees on actionType, discard tile, OR Chi/Pon combo!
      const ma = state.mortalAdvice;
      const normCombo = (s) =>
        String(s || "")
          .split("|")
          .map((p) => p.replace(/[^0-9mpsz]/gi, "").toLowerCase())
          .filter(Boolean)
          .sort()
          .join("|");
      const mlComboDiffers =
        ma &&
        ["chi", "pon"].includes(ma.actionType) &&
        ma.actionType === plan.actionType &&
        ma.chosenCombo &&
        plan.chosenCombo &&
        normCombo(ma.chosenCombo) !== normCombo(plan.chosenCombo);
      const mlDisagrees =
        ma &&
        ma.actionType &&
        ma.actionType !== "wait" &&
        (ma.actionType !== plan.actionType ||
          mlComboDiffers ||
          (!["chi", "pon"].includes(ma.actionType) && ma.tile && plan.tile && ma.tile !== plan.tile));
      if (engine === "llm" && !isMlPrimary && mlDisagrees) {
        try {
          if (["discard", "riichi"].includes(ma.actionType) && ma.tile && typeof ma.tileIndex === "number") {
            const pt = getHandTileTarget({
              tileIndex: ma.tileIndex,
              closedCount: a.handSlots.length,
              isTsumoTile: Boolean(ma.isTsumoTile),
              viewport: state.viewport,
            });
            const sameTile = ma.tile === plan.tile;
            const maTileText = fmtHudTile(ma.tile);
            const mlLbl =
              ma.actionType === "riichi"
                ? `ML 立直${maTileText}`
                : sameTile && plan.actionType === "riichi"
                  ? `ML 默听${maTileText}`
                  : `ML 切${maTileText}`;
            markers.push({
              kind: "tile",
              primary: false,
              normX: pt.normX,
              normY: pt.normY,
              label: mlLbl,
            });
          } else {
            const cnMa = HUD_ACT_CN[ma.actionType] || ma.actionType;
            const pt = getActionButtonTarget({
              actionType: ma.actionType,
              availableActions: t.availableActions || [],
              viewport: state.viewport,
            });
            markers.push({
              kind: "button",
              primary: false,
              normX: pt.normX,
              normY: pt.normY,
              label: ma.meldShape ? `ML ${cnMa} ${ma.meldShape}` : `ML ${cnMa}`,
            });
            if (["chi", "pon"].includes(ma.actionType) && Array.isArray(ma.consumedTiles) && ma.consumedTiles.length > 0) {
              const usedIdx = new Set();
              for (const code of ma.consumedTiles) {
                const idx = (a.handSlots || []).findIndex((slot, i) => slot.code === code && !usedIdx.has(i));
                if (idx >= 0) {
                  usedIdx.add(idx);
                  const hpt = getHandTileTarget({
                    tileIndex: idx,
                    closedCount: a.handSlots.length,
                    isTsumoTile: false,
                    viewport: state.viewport,
                  });
                  markers.push({
                    kind: "tile",
                    primary: false,
                    normX: hpt.normX,
                    normY: hpt.normY,
                    label: `ML ${cnMa}用 ${fmtHudTile(code)}`,
                  });
                }
              }
            }
          }
        } catch {}
      }
    } else if (state.mortalAdvice && state.mortalAdvice.actionType && state.mortalAdvice.actionType !== "wait") {
      // While Agent is thinking (or in ML mode), display local ML's instant pick directly on the hand!
      const ma = state.mortalAdvice;
      const cnMa = HUD_ACT_CN[ma.actionType] || ma.actionType;
      const mlIsPrimary = engine === "mortal";
      try {
        if (["discard", "riichi"].includes(ma.actionType) && ma.tile && typeof ma.tileIndex === "number") {
          const pt = getHandTileTarget({
            tileIndex: ma.tileIndex,
            closedCount: a.handSlots.length,
            isTsumoTile: Boolean(ma.isTsumoTile),
            viewport: state.viewport,
          });
          const maTileText = fmtHudTile(ma.tile);
          const primaryLbl = ma.actionType === "riichi" ? `▼ 立直切 ${maTileText}` : `▼ 切 ${maTileText}`;
          const mlLbl = ma.actionType === "riichi" ? `ML 立直${maTileText}` : `ML ${maTileText}`;
          markers.push({
            kind: "tile",
            primary: mlIsPrimary,
            normX: pt.normX,
            normY: pt.normY,
            label: mlIsPrimary ? primaryLbl : mlLbl,
          });
        } else {
          const pt = getActionButtonTarget({
            actionType: ma.actionType,
            availableActions: t.availableActions || [],
            viewport: state.viewport,
          });
          const shapeSuffix = ma.meldShape ? ` ${ma.meldShape}` : "";
          markers.push({
            kind: "button",
            primary: mlIsPrimary,
            normX: pt.normX,
            normY: pt.normY,
            label: mlIsPrimary ? `▼ ${cnMa}${shapeSuffix}` : `ML ${cnMa}${shapeSuffix}`,
          });
          if (["chi", "pon"].includes(ma.actionType) && Array.isArray(ma.consumedTiles) && ma.consumedTiles.length > 0) {
            const usedIdx = new Set();
            for (const code of ma.consumedTiles) {
              const idx = (a.handSlots || []).findIndex((slot, i) => slot.code === code && !usedIdx.has(i));
              if (idx >= 0) {
                usedIdx.add(idx);
                const hpt = getHandTileTarget({
                  tileIndex: idx,
                  closedCount: a.handSlots.length,
                  isTsumoTile: false,
                  viewport: state.viewport,
                });
                markers.push({
                  kind: "tile",
                  primary: mlIsPrimary,
                  normX: hpt.normX,
                  normY: hpt.normY,
                  label: mlIsPrimary ? `${cnMa}用 ${fmtHudTile(code)}` : `ML ${cnMa}用 ${fmtHudTile(code)}`,
                });
              }
            }
          }
        }
      } catch {}
    }
  }

  const llmCfg = normalizeLlmConfig(state.llmConfig);
  const activeModel =
    engine === "llm"
      ? (llmCfg.directApi?.enabled && llmCfg.directApi?.model) || llmCfg.model || "gemini-4-neon"
      : null;

  const curStep = state.wsStatus?.lastStep ?? null;
  const curShanten = a?.currentShanten?.shanten ?? null;
  const learningFresh = Boolean(
    learning &&
      (!learning.roundLabel || !t?.roundLabel || learning.roundLabel === t.roundLabel) &&
      (curStep === null || learning.step == null || (curStep >= learning.step && curStep - learning.step <= 4)) &&
      !(curShanten === 0 && typeof learning.metrics?.shanten === "number" && learning.metrics.shanten > 0)
  );
  const freshLearn = learningFresh ? learning : null;

  const activeSource =
    state.pendingPlan?.status === "pending"
      ? state.pendingPlan.source || (engine === "mortal" ? "ml" : "agent")
      : freshLearn?.source || (engine === "mortal" ? "ml" : "agent");

  const planForHead = state.pendingPlan?.status === "pending" ? state.pendingPlan : null;
  const chiSource = planForHead || (engine === "mortal" ? state.mortalAdvice : null);
  const chiHeadline =
    chiSource?.actionType === "chi" && chiSource?.meldShape
      ? `吃 ${chiSource.meldShape}${chiSource.consumedTiles?.length ? `（用 ${chiSource.consumedTiles.join("")}）` : ""}`
      : null;

  return {
    enabled: true,
    paused: Boolean(state.paused),
    engine,
    source: activeSource,
    model: activeModel,
    headline:
      chiHeadline ||
      (engine === "mortal" && state.mortalAdvice?.summary) ||
      a?.topAction?.summary ||
      "等待牌局同步...",
    category: freshLearn?.category || "",
    why: freshLearn?.why || "",
    effect: freshLearn?.effect || "",
    disagreement: Boolean(freshLearn?.disagreement),
    markers,
  };
}

function buildPayload(state, store, panel = null) {
  const metrics = store ? store.getMetrics(state.matchId).summary : null;
  const journal = store ? store.getJournal(state.matchId).summary : null;
  const mortal = mortalClient.availability();
  const wsStatus = state.wsStatus || (store ? store.getWsTracker(state.matchId).getStatus() : null);
  const llmConfig = normalizeLlmConfig(state.llmConfig);
  const awaitingLlmDecision =
    (state.engine || "local") === "llm" &&
    !state.paused &&
    Boolean(wsStatus?.isMyTurn) &&
    !wsStatus?.roundEnded &&
    !(state.pendingPlan?.status === "pending" && state.pendingPlan?.approvedByLlm);
  const bridgeOrigin = panel?.url ? panel.url.replace(/\/$/, "") : null;
  return {
    state: {
      matchId: state.matchId,
      mode: state.mode,
      paused: state.paused,
      hudEnabled: state.hudEnabled !== false,
      engine: state.engine || "local",
      llmConfig,
      llmModels: SUPPORTED_LLM_MODELS,
      awaitingLlmDecision,
      mortalAvailable: mortal.available,
      mortalModel: mortal.modelName,
      mortalError: lastMortalError,
      profile: state.profile,
      viewport: state.viewport,
      table: state.table,
      analysis: state.analysis,
      mortalAdvice: state.mortalAdvice || null,
      latestLearning: state.latestLearning || journal?.latest || null,
      journal,
      fastPath: state.fastPath,
      pendingPlan: state.pendingPlan,
      warnings: detectObservationWarnings(state.table, state.analysis),
      cacheCoveragePct: state.playbook?.instantCoveragePct ?? null,
      metrics,
      wsStatus,
      bridge:
        bridgeOrigin && panel?.bridgeToken
          ? {
              url: bridgeOrigin,
              pairingString: `${bridgeOrigin}#${panel.bridgeToken}`,
            }
          : null,
      updatedAt: state.updatedAt,
    },
    gameRect: computeGameRect(state.viewport),
  };
}

function broadcastMatch(matchId, store) {
  const state = store.load(matchId);
  for (const panel of panels.values()) {
    if (panel.store !== store || panel.matchId !== state.matchId) continue;
    const frame = `data: ${JSON.stringify(buildPayload(state, store, panel))}\n\n`;
    for (const res of panel.sseClients) {
      try {
        res.write(frame);
      } catch {
        panel.sseClients.delete(res);
      }
    }
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (raw.length > 4 * 1024 * 1024) return;
      raw += chunk;
      if (raw.length > 4 * 1024 * 1024) reject(new Error("Request body too large"));
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function tokenMatches(supplied, expected) {
  if (typeof supplied !== "string" || supplied.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

function isObviousAutoLlmTurn(state, wsStatus) {
  return pickObviousAutoLlmMove(state, wsStatus);
}

function triggerDirectLlmIfConfigured(panel) {
  if (!panel) return;
  const state = panel.store.load(panel.matchId);
  const wsStatus = state.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
  if (
    state.engine !== "llm" ||
    state.mode !== "auto" ||
    state.paused ||
    !wsStatus?.isMyTurn ||
    wsStatus?.roundEnded
  ) {
    return;
  }
  if (state.pendingPlan?.status === "pending" && state.pendingPlan?.approvedByLlm) return;

  const cfg = normalizeLlmConfig(state.llmConfig);
  const resolved = resolveDirectApiConfig(cfg.directApi);
  if (!resolved.ready) return;

  const step = wsStatus.lastStep ?? -1;
  if (panel.directLlmInFlightStep === step) return;
  panel.directLlmInFlightStep = step;

  const brief = buildCompactTurnBrief(state, wsStatus, { ponderStats: panel.ponderStats });
  callDirectLlm(brief, cfg.directApi)
    .then(({ decision, evalMs }) => {
      const latest = panel.store.load(panel.matchId);
      const latestWs = latest.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
      if (latest.paused || latestWs?.roundEnded || (latestWs?.lastStep ?? -1) !== step) return;
      if (latest.pendingPlan?.status === "pending" && latest.pendingPlan?.approvedByLlm) return;

      const planned = panel.store.planAction(panel.matchId, {
        actionType: decision.actionType,
        tile: decision.tile,
        tileIndex: decision.tileIndex,
        isTsumoTile: decision.isTsumoTile,
        category: decision.category,
        why: decision.why,
        effect: decision.effect,
      });
      panel.store.metrics.patchLastTurn(panel.matchId, { llmDecideMs: evalMs });
      if (planned.pendingPlan?.actionType === "discard" && planned.pendingPlan?.tile) {
        const waitingTable = safeDeriveWaitingTable(planned.table, planned.pendingPlan.tile);
        panel.pendingWaitingTable = waitingTable;
        if (decision.nextPlan && waitingTable) {
          const inlinePonder = normalizePonderPlan(decision.nextPlan, waitingTable);
          panel.llmPonderPlan = inlinePonder;
          panel.lastPonderKey = inlinePonder ? inlinePonder.handKey : null;
        }
      }
      broadcastMatch(panel.matchId, panel.store);
      notifyTurnWaiters(panel);
    })
    .catch(() => {
      // Non-fatal: falls back to waiting for Sub-Agent or manual action
    })
    .finally(() => {
      if (panel.directLlmInFlightStep === step) panel.directLlmInFlightStep = null;
    });
}

function compactDiscardsMap(discards = {}) {
  const out = {};
  for (const seat of ["self", "right", "across", "left"]) {
    const list = discards?.[seat];
    if (Array.isArray(list) && list.length > 0) {
      out[seat] = formatMpsz(parseTiles(list));
    }
  }
  return out;
}

function compactMeldsMap(melds = {}) {
  const out = {};
  for (const seat of ["self", "right", "across", "left"]) {
    const list = melds?.[seat];
    if (Array.isArray(list) && list.length > 0) {
      out[seat] = list.map((m) => formatMpsz(parseTiles(m.tiles ?? m)));
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function clearLlmDeadline(panel) {
  if (panel?.deadlineTimer) {
    clearTimeout(panel.deadlineTimer);
    panel.deadlineTimer = null;
  }
  if (panel) panel.deadlineStep = null;
}

function resetPanelRuntimeState(panel) {
  if (!panel) return;
  clearLlmDeadline(panel);
  panel.llmPonderPlan = null;
  panel.pendingWaitingTable = null;
  panel.pendingPostCallDiscard = null;
  panel.lastPonderKey = null;
  panel.turnArrivedAt = 0;
  panel.directLlmInFlightStep = null;
  panel.lastSentBriefStep = null;
  panel.deadlineResolvedSteps = new Map();
  panel.agentTurnCounts = new Map();
  panel.ponderStats = { hits: 0, misses: 0, autoFast: 0, deadlineFallbacks: 0 };
}

function fireLlmDeadlineFallback(panel, expectedStep) {
  if (!panel) return;
  panel.deadlineTimer = null;
  const state = panel.store.load(panel.matchId);
  const wsStatus = state.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
  if (
    state.engine !== "llm" ||
    state.mode !== "auto" ||
    state.paused ||
    !wsStatus?.isMyTurn ||
    wsStatus?.roundEnded ||
    (wsStatus?.lastStep ?? -1) !== expectedStep
  ) {
    return;
  }
  if (state.pendingPlan?.status === "pending" && state.pendingPlan?.approvedByLlm) {
    return;
  }

  const cfg = normalizeLlmConfig(state.llmConfig);
  const freshMortal =
    state.mortalAdvice &&
    state.mortalAdvice.step === expectedStep &&
    state.mortalAdvice.actionType &&
    state.mortalAdvice.actionType !== "wait"
      ? state.mortalAdvice
      : null;

  let move;
  if (freshMortal) {
    // Keep why/effect empty so synthesizeExplanation writes pure Mahjong coaching (no model/Q jargon!)
    move = {
      actionType: freshMortal.actionType,
      tile: freshMortal.tile || undefined,
      tileIndex: freshMortal.tileIndex,
      isTsumoTile: Boolean(freshMortal.isTsumoTile),
      source: "ml_fallback",
    };
  } else if (state.analysis?.topAction && state.analysis.topAction.type !== "wait") {
    const top = state.analysis.topAction;
    move = {
      actionType: top.type,
      tile: top.tile || undefined,
      tileIndex: top.tileIndex,
      isTsumoTile: Boolean(top.isTsumoTile),
      source: "fast",
    };
  } else {
    return;
  }

  try {
    const planned = panel.store.planAction(panel.matchId, move);
    const elapsedMs = panel.turnArrivedAt ? Math.max(0, Date.now() - panel.turnArrivedAt) : cfg.maxLlmWaitMs || 5500;
    panel.store.metrics.patchLastTurn(panel.matchId, { llmDecideMs: elapsedMs });
    panel.ponderStats.deadlineFallbacks = (panel.ponderStats.deadlineFallbacks || 0) + 1;
    panel.deadlineResolvedSteps.set(expectedStep, {
      actionType: planned.pendingPlan?.actionType || move.actionType,
      tile: planned.pendingPlan?.tile || move.tile || null,
      resolvedAt: Date.now(),
    });
    if (panel.deadlineResolvedSteps.size > 12) {
      const oldest = panel.deadlineResolvedSteps.keys().next().value;
      panel.deadlineResolvedSteps.delete(oldest);
    }
    if (planned.pendingPlan?.actionType === "discard" && planned.pendingPlan?.tile) {
      panel.pendingWaitingTable = safeDeriveWaitingTable(planned.table, planned.pendingPlan.tile);
    } else if (planned.pendingPlan?.actionType !== "skip") {
      panel.pendingWaitingTable = null;
    }
    panel.llmPonderPlan = null;
    broadcastMatch(panel.matchId, panel.store);
  } catch {
    // Ignore fallback error if state shifted concurrently
  }
}

function armLlmDeadline(panel, step) {
  if (!panel || step < 0) return;
  if (panel.deadlineTimer && panel.deadlineStep === step) return;
  clearLlmDeadline(panel);
  const state = panel.store.load(panel.matchId);
  if (state.engine !== "llm" || state.mode !== "auto" || state.paused) return;
  const cfg = normalizeLlmConfig(state.llmConfig);
  const waitMs = Number(cfg.maxLlmWaitMs ?? 8000);
  if (!Number.isFinite(waitMs) || waitMs <= 0) return;
  panel.deadlineStep = step;
  panel.deadlineTimer = setTimeout(() => fireLlmDeadlineFallback(panel, step), waitMs);
}

function buildCompactTurnBrief(state, wsStatus, { timeout = false, ponderStats = null } = {}) {
  const cfg = normalizeLlmConfig(state.llmConfig);
  const t = state.table;
  const a = state.analysis;
  const isLlmMode = (state.engine || "local") === "llm";
  const llmPlanReady = isLlmMode && state.pendingPlan?.status === "pending" && Boolean(state.pendingPlan?.approvedByLlm);
  const awaitingLlmDecision =
    isLlmMode && !state.paused && Boolean(wsStatus?.isMyTurn) && !wsStatus?.roundEnded && !llmPlanReady;
  const includeStats = Boolean(ponderStats && (wsStatus?.roundEnded || timeout || state.paused));

  const base = {
    phase: a?.phase || "waiting",
    ...(timeout ? { timeout: true } : {}),
    awaitingLlmDecision,
    ...(wsStatus?.roundEnded ? { roundEnded: true } : { roundEnded: false }),
    ...(state.paused ? { paused: true } : {}),
    step: wsStatus?.lastStep ?? -1,
    ...(includeStats ? { ponderStats } : {}),
  };
  if (!t || !a) return base;

  const melds = compactMeldsMap(t.melds);
  const hasRiichi = Boolean(t.riichiPlayers?.length);
  const allEqual25k =
    t.scores &&
    t.scores.self === 25000 &&
    t.scores.right === 25000 &&
    t.scores.across === 25000 &&
    t.scores.left === 25000;
  const shanten = a.currentShanten?.shanten ?? null;
  const out = {
    ...base,
    round: t.roundLabel,
    seatWind: t.seatWind,
    rem: t.remainingTiles,
    doraIndicators: t.doraIndicators,
    doraTiles: doraIndicatorsToTiles(t.doraIndicators),
    ...(!allEqual25k && t.scores ? { scores: t.scores } : {}),
    hand: (a.handSlots || []).map((x) => x.code),
    tsumo: t.tsumo,
    ...(t.lastDiscard ? { lastDiscard: t.lastDiscard } : {}),
    ...(t.availableActions?.length ? { avail: t.availableActions } : {}),
    ...(hasRiichi ? { riichiPlayers: t.riichiPlayers } : {}),
    discards: compactDiscardsMap(t.discards),
    ...(melds ? { melds } : {}),
    shanten,
    ...(a.posture && a.posture !== "push" ? { posture: a.posture } : {}),
    ...(a.phase === "waiting" && a.callAdvice ? { callAdvice: a.callAdvice } : {}),
  };
  if (cfg.includeLocalRef) {
    out.top3 = (a.recommendations || []).slice(0, 3).map((r) => ({
      tile: r.code,
      idx: r.tileIndex,
      ...(r.isTsumoTile ? { isTsumo: true } : {}),
      sh: r.shanten,
      uke: r.ukeireCount,
      pts: r.value?.expectedPoints ?? null,
      ...(shanten !== null && shanten <= 2 && r.value?.routes?.length
        ? { routes: r.value.routes.slice(0, 2).map((x) => x.name) }
        : {}),
      ...(hasRiichi ? { safe: r.safety?.score ?? null } : {}),
      ...(hasRiichi && r.safety?.reasons?.[0] ? { safeWhy: r.safety.reasons[0] } : {}),
      ...(r.canRiichi ? { canRiichi: true } : {}),
      ...(r.isFuriten ? { furiten: true } : {}),
    }));
  }
  if (cfg.includeMortalRef && state.mortalAdvice) {
    out.mortalAdvice = state.mortalAdvice;
  }
  return out;
}

function tryBuildPonderBrief(panel, state, wsStatus) {
  if (!panel || !state || state.engine !== "llm" || state.mode !== "auto" || state.paused || wsStatus?.roundEnded) {
    return null;
  }
  const cfg = normalizeLlmConfig(state.llmConfig);
  // Only fire separate opponent-turn async ponder calls for ultra-fast models (<3s RTT);
  // slower CoT models use zero-penalty inline `nextPlan` attached to each discard.
  if (cfg.ponderEnabled === false || !cfg.asyncPonder) return null;

  // Never emit ponder if a live LLM turn is currently waiting for an immediate decision
  const llmPlanReady = state.pendingPlan?.status === "pending" && Boolean(state.pendingPlan?.approvedByLlm);
  const awaitingLive = Boolean(wsStatus?.isMyTurn) && !llmPlanReady;
  if (awaitingLive) return null;

  const waitingTable = panel.pendingWaitingTable;
  if (!waitingTable) return null;
  if ((waitingTable.riichiPlayers || []).includes("self")) return null;
  if ((waitingTable.remainingTiles ?? 50) < 4) return null;

  const handKey = computePonderHandKey(waitingTable);
  if (panel.llmPonderPlan && panel.llmPonderPlan.handKey === handKey) return null;
  if (panel.lastPonderKey === handKey) return null;

  const ponder = buildPonderContext(waitingTable, state.playbook);
  if (!ponder) return null;

  panel.lastPonderKey = handKey;
  return {
    phase: "ponder",
    timeout: false,
    matchId: state.matchId,
    engine: "llm",
    awaitingLlmDecision: false,
    roundEnded: false,
    paused: false,
    step: wsStatus?.lastStep ?? -1,
    round: waitingTable.roundLabel,
    seatWind: waitingTable.seatWind,
    scores: waitingTable.scores,
    discards: compactDiscardsMap(waitingTable.discards),
    ...(waitingTable.riichiPlayers?.length ? { riichiPlayers: waitingTable.riichiPlayers } : {}),
    ponder,
    ponderStats: panel.ponderStats,
  };
}

function applyAutoOrPonderIfReady(panel, { fromLatePonder = false } = {}) {
  let state = panel.store.load(panel.matchId);
  const wsStatus = state.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
  if (
    state.engine !== "llm" ||
    state.mode !== "auto" ||
    state.paused ||
    !wsStatus?.isMyTurn ||
    wsStatus?.roundEnded
  ) {
    return { applied: false, state, kind: null };
  }
  if (state.pendingPlan?.status === "pending" && state.pendingPlan?.approvedByLlm) {
    return { applied: false, state, kind: null };
  }

  // 0) Post-call 0ms discard pre-authorized when the LLM called Pon/Chi with q:["tile"]!
  if (panel.pendingPostCallDiscard && state.analysis?.phase === "discard" && !state.table?.tsumo) {
    const wanted = panel.pendingPostCallDiscard;
    panel.pendingPostCallDiscard = null;
    const recs = state.analysis.recommendations || [];
    const best = recs[0] || null;
    const rec = recs.find((r) => r.code === wanted);
    if (rec && (!best || rec.shanten <= best.shanten)) {
      try {
        state = panel.store.planAction(panel.matchId, {
          actionType: "discard",
          tile: rec.code,
          tileIndex: rec.tileIndex,
          isTsumoTile: false,
          source: "ponder",
        });
        panel.ponderStats.hits++;
        panel.pendingWaitingTable = safeDeriveWaitingTable(state.table, rec.code);
        panel.store.metrics.patchLastTurn(panel.matchId, { llmDecideMs: 0 });
        return { applied: true, state, kind: "post_call_queue" };
      } catch {}
    }
  }

  // 1) Obvious auto turn (win / locked riichi / clear skip / obvious tsumogiri / 100% safe fold tsumogiri)
  const autoMove = isObviousAutoLlmTurn(state, wsStatus);
  if (autoMove) {
    try {
      state = panel.store.planAction(panel.matchId, { ...autoMove, source: "fast" });
      panel.ponderStats.autoFast++;
      // Preserve existing llmPonderPlan on `skip` or `tsumogiri` because our 13-tile hand is UNCHANGED!
      const handUnchanged =
        autoMove.actionType === "skip" ||
        (autoMove.actionType === "discard" && Boolean(autoMove.isTsumoTile));
      if (!handUnchanged) {
        panel.llmPonderPlan = null;
      }
      if (autoMove.actionType === "discard" && state.pendingPlan?.tile) {
        panel.pendingWaitingTable = safeDeriveWaitingTable(state.table, state.pendingPlan.tile);
      } else if (autoMove.actionType !== "skip") {
        panel.pendingWaitingTable = null;
      }
      panel.store.metrics.patchLastTurn(panel.matchId, { llmDecideMs: 0 });
      return { applied: true, state, kind: "auto" };
    } catch {}
  }

  // 2) Speculative LLM Ponder / inline nextPlan (supports multi-turn discardQueue & safeQueue!)
  if (panel.llmPonderPlan) {
    const match = matchPonderPlan(panel.llmPonderPlan, state.table, state.analysis);
    if (match.hit) {
      try {
        state = panel.store.planAction(panel.matchId, { ...match.move, source: "ponder" });
        panel.ponderStats.hits++;
        panel.llmPonderPlan = match.remainingPlan || null;
        if (match.move.actionType === "discard" && state.pendingPlan?.tile) {
          panel.pendingWaitingTable = safeDeriveWaitingTable(state.table, state.pendingPlan.tile);
        } else {
          panel.pendingWaitingTable = null;
        }
        const elapsedMs = fromLatePonder && panel.turnArrivedAt ? Math.max(0, Date.now() - panel.turnArrivedAt) : 0;
        panel.store.metrics.patchLastTurn(panel.matchId, { llmDecideMs: elapsedMs });
        return { applied: true, state, kind: match.source };
      } catch {}
    } else {
      panel.llmPonderPlan = null;
      panel.ponderStats.misses++;
    }
  }

  return { applied: false, state, kind: null };
}

function formatTurnResult(panel, state, wsStatus, { timeout = false, handoff = false } = {}) {
  const cfg = normalizeLlmConfig(state.llmConfig);
  if (cfg.compactTextBrief !== false) {
    return formatCompactTurnText(state, wsStatus, {
      timeout,
      handoff,
      ponderStats: panel.ponderStats,
      includeLocalRef: cfg.includeLocalRef,
      includeMortalRef: cfg.includeMortalRef,
    });
  }
  const obj = buildCompactTurnBrief(state, wsStatus, { timeout, ponderStats: panel.ponderStats });
  if (handoff) obj.handoff = true;
  return obj;
}

function tryBuildDedicatedPonderPayload(panel, state, wsStatus) {
  if (!panel || !state || state.engine !== "llm" || state.mode !== "auto" || state.paused || wsStatus?.roundEnded) {
    return null;
  }
  const cfg = normalizeLlmConfig(state.llmConfig);
  if (cfg.ponderEnabled === false) return null;
  const waitingTable = panel.pendingWaitingTable;
  if (!waitingTable) return null;
  if ((waitingTable.riichiPlayers || []).includes("self")) return null;
  if ((waitingTable.remainingTiles ?? 50) < 4) return null;

  const handKey = computePonderHandKey(waitingTable);
  if (panel.llmPonderPlan && panel.llmPonderPlan.handKey === handKey) return null;
  if (panel.lastPonderKey === handKey) return null;

  const ponderCtx = buildPonderContext(waitingTable, state.playbook);
  if (!ponderCtx) return null;
  panel.lastPonderKey = handKey;

  if (cfg.compactTextBrief !== false) {
    return formatCompactPonderText(waitingTable, ponderCtx, wsStatus?.lastStep ?? -1);
  }
  return {
    phase: "ponder",
    step: wsStatus?.lastStep ?? -1,
    ponder: ponderCtx,
  };
}

function notifyPonderWaiters(panel) {
  if (!panel?.ponderWaiters || panel.ponderWaiters.size === 0) return;
  const state = panel.store.load(panel.matchId);
  const wsStatus = state.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
  if (wsStatus?.roundEnded || state.paused) {
    const endRes = formatTurnResult(panel, state, wsStatus);
    for (const w of [...panel.ponderWaiters]) {
      // Continuous multi-round Ponder workers stay parked silently across round endings & pauses!
      if (w.continuous) continue;
      panel.ponderWaiters.delete(w);
      clearTimeout(w.timer);
      w.resolve(endRes);
    }
    return;
  }
  const payload = tryBuildDedicatedPonderPayload(panel, state, wsStatus);
  if (!payload) return;
  const first = panel.ponderWaiters.values().next().value;
  if (first) {
    panel.ponderWaiters.delete(first);
    clearTimeout(first.timer);
    first.resolve(payload);
  }
}

function notifyTurnWaiters(panel) {
  if (!panel) return;
  notifyPonderWaiters(panel);
  if (!panel.turnWaiters || panel.turnWaiters.size === 0) return;
  const state = panel.store.load(panel.matchId);
  const wsStatus = state.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
  const brief = buildCompactTurnBrief(state, wsStatus, { ponderStats: panel.ponderStats });
  const hasDedicatedPonder = Boolean(panel.ponderWaiters && panel.ponderWaiters.size > 0);

  for (const waiter of [...panel.turnWaiters]) {
    const stepChanged = waiter.afterStep === null || brief.step !== waiter.afterStep;
    const endSignal = !waiter.continuous && (brief.roundEnded || brief.paused);
    const ready = endSignal || (brief.awaitingLlmDecision && stepChanged);
    if (ready) {
      if (brief.awaitingLlmDecision && brief.step >= 0) {
        panel.lastSentBriefStep = brief.step;
      }
      panel.turnWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(formatTurnResult(panel, state, wsStatus));
      if (brief.awaitingLlmDecision) break; // Wake ONE main player agent per live turn (keeps standby relay clean!)
      continue;
    }
    if (!hasDedicatedPonder) {
      const ponderBrief = tryBuildPonderBrief(panel, state, wsStatus);
      if (ponderBrief) {
        panel.turnWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(ponderBrief);
        break;
      }
    }
  }
}

async function submitAndWaitNextTurn(panel, rawInput = {}) {
  const curLoaded = panel.store.load(panel.matchId);
  const input = expandTurnInput(rawInput, curLoaded);
  const timeoutMs = Math.min(120_000, Math.max(1000, Number(input.timeoutMs) || 35_000));
  const role = input.role === "ponder" ? "ponder" : "main";
  const continuous = Boolean(rawInput?.continuous);

  // Dedicated non-blocking background Ponder worker path (Optimization D)
  if (role === "ponder") {
    if (input.actionType === "ponder" || input.ponderPlan) {
      const rawPlan = input.ponderPlan || input.nextPlan || input;
      const saved = normalizePonderPlan(rawPlan, panel.pendingWaitingTable);
      if (saved) {
        panel.llmPonderPlan = saved;
        panel.lastPonderKey = saved.handKey;
      }
      const late = applyAutoOrPonderIfReady(panel, { fromLatePonder: true });
      if (late.applied) {
        clearLlmDeadline(panel);
        broadcastMatch(panel.matchId, panel.store);
      }
    }

    const st = panel.store.load(panel.matchId);
    const ws = st.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
    if (!continuous && (ws?.roundEnded || st.paused)) {
      return formatTurnResult(panel, st, ws);
    }
    const immediatePonder = !ws?.roundEnded && !st.paused ? tryBuildDedicatedPonderPayload(panel, st, ws) : null;
    if (immediatePonder) return immediatePonder;

    return new Promise((resolveWait) => {
      const waiter = {
        continuous,
        resolve: resolveWait,
        timer: setTimeout(() => {
          panel.ponderWaiters.delete(waiter);
          if (continuous) return resolveWait("WAIT timeout=true continuous=true");
          const s2 = panel.store.load(panel.matchId);
          const w2 = s2.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
          resolveWait(formatTurnResult(panel, s2, w2, { timeout: true }));
        }, timeoutMs),
      };
      panel.ponderWaiters.add(waiter);
    });
  }

  // Main live-turn player path (Optimizations A + B + C)
  let afterStep = null;
  let shouldHandoff = false;

  if (input.actionType === "ponder") {
    const rawPlan = input.ponderPlan || input.nextPlan || input;
    const saved = normalizePonderPlan(rawPlan, panel.pendingWaitingTable);
    if (saved) {
      panel.llmPonderPlan = saved;
      panel.lastPonderKey = saved.handKey;
    }
    const late = applyAutoOrPonderIfReady(panel, { fromLatePonder: true });
    if (late.applied) {
      clearLlmDeadline(panel);
      broadcastMatch(panel.matchId, panel.store);
      const wsAfter = late.state.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
      afterStep = wsAfter?.lastStep ?? -1;
    }
  } else if (input.actionType) {
    const prevState = panel.store.load(panel.matchId);
    const prevWs = prevState.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
    const liveStep = prevWs?.lastStep ?? -1;
    const targetStep = panel.lastSentBriefStep ?? liveStep;
    const deadlineInfo = panel.deadlineResolvedSteps?.get(targetStep) || null;
    const isStaleOrFallback = Boolean(deadlineInfo) || (panel.lastSentBriefStep !== null && targetStep !== liveStep);

    if (isStaleOrFallback) {
      afterStep = targetStep;
      if (
        deadlineInfo &&
        input.nextPlan &&
        panel.pendingWaitingTable &&
        deadlineInfo.actionType === "discard" &&
        deadlineInfo.tile === input.tile
      ) {
        const inlinePonder = normalizePonderPlan(input.nextPlan, panel.pendingWaitingTable);
        if (inlinePonder) {
          panel.llmPonderPlan = inlinePonder;
          panel.lastPonderKey = inlinePonder.handKey;
        }
      }
    } else {
      clearLlmDeadline(panel);
      afterStep = liveStep;
      const plannedState = panel.store.planAction(panel.matchId, {
        actionType: input.actionType,
        tile: input.tile,
        tileIndex: input.tileIndex,
        isTsumoTile: input.isTsumoTile,
        category: input.category,
        why: input.why,
        effect: input.effect,
      });
      if (plannedState.pendingPlan?.actionType === "discard" && plannedState.pendingPlan?.tile) {
        const waitingTable = safeDeriveWaitingTable(plannedState.table, plannedState.pendingPlan.tile);
        panel.pendingWaitingTable = waitingTable;
        panel.pendingPostCallDiscard = null;
        if (input.nextPlan && waitingTable) {
          const inlinePonder = normalizePonderPlan(input.nextPlan, waitingTable);
          panel.llmPonderPlan = inlinePonder;
          panel.lastPonderKey = inlinePonder ? inlinePonder.handKey : null;
        } else {
          panel.llmPonderPlan = null;
        }
      } else if (["pon", "chi"].includes(plannedState.pendingPlan?.actionType)) {
        // Retain post-call discard cue (e.g. `{ act: "p", q: ["2m"] }`) so the discard 75ms later runs in 0ms!
        const postQ = input.nextPlan?.discardQueue;
        panel.pendingPostCallDiscard = Array.isArray(postQ) && postQ.length > 0 ? String(postQ[0]).trim() : null;
        panel.llmPonderPlan = null;
        panel.pendingWaitingTable = null;
      } else if (plannedState.pendingPlan?.actionType !== "skip") {
        panel.pendingPostCallDiscard = null;
        panel.llmPonderPlan = null;
        panel.pendingWaitingTable = null;
      }
      broadcastMatch(panel.matchId, panel.store);
      // Wake dedicated Ponder worker IMMEDIATELY during opponents' 4s turn!
      notifyPonderWaiters(panel);

      // Short-context relay handoff (Optimization C): retire cleanly after `maxLiveTurns` live turns
      const agentId = typeof input.agentId === "string" && input.agentId.trim() ? input.agentId.trim() : null;
      const maxLive = Number(input.maxLiveTurns ?? 0);
      if (agentId && maxLive > 0) {
        const count = (panel.agentTurnCounts.get(agentId) || 0) + 1;
        panel.agentTurnCounts.set(agentId, count);
        if (count >= maxLive) {
          shouldHandoff = true;
        }
      }
    }
  }

  const curState = panel.store.load(panel.matchId);
  const curWs = curState.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
  if (shouldHandoff) {
    return formatTurnResult(panel, curState, curWs, { handoff: true });
  }

  const curBrief = buildCompactTurnBrief(curState, curWs, { ponderStats: panel.ponderStats });
  const endSignal = !continuous && (curBrief.roundEnded || curBrief.paused);
  if (
    endSignal ||
    (curBrief.awaitingLlmDecision && (afterStep === null || curBrief.step !== afterStep))
  ) {
    if (curBrief.awaitingLlmDecision && curBrief.step >= 0) {
      panel.lastSentBriefStep = curBrief.step;
    }
    return formatTurnResult(panel, curState, curWs);
  }

  if (!panel.ponderWaiters || panel.ponderWaiters.size === 0) {
    const ponderBrief = tryBuildPonderBrief(panel, curState, curWs);
    if (ponderBrief) {
      return ponderBrief;
    }
  }

  return new Promise((resolveWait) => {
    const waiter = {
      afterStep,
      continuous,
      resolve: resolveWait,
      timer: setTimeout(() => {
        panel.turnWaiters.delete(waiter);
        if (continuous) return resolveWait("WAIT timeout=true continuous=true");
        const st = panel.store.load(panel.matchId);
        const ws = st.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
        resolveWait(formatTurnResult(panel, st, ws, { timeout: true }));
      }, timeoutMs),
    };
    panel.turnWaiters.add(waiter);
  });
}

async function startPanelServer(initialMatchId, store) {
  const sseClients = new Set();
  const turnWaiters = new Set();
  const ponderWaiters = new Set();
  const bridgeToken = loadOrCreatePersistentBridgeToken();
  const entryRef = {
    matchId: initialMatchId,
    store,
    turnWaiters,
    ponderWaiters,
    deadlineTimer: null,
    deadlineStep: null,
    llmPonderPlan: null,
    pendingWaitingTable: null,
    lastPonderKey: null,
    turnArrivedAt: 0,
    directLlmInFlightStep: null,
    lastSentBriefStep: null,
    deadlineResolvedSteps: new Map(),
    agentTurnCounts: new Map(),
    currentRoundFrames: [],
    ponderStats: { hits: 0, misses: 0, autoFast: 0, deadlineFallbacks: 0 },
  };

  function trackRoundFrames(frames = []) {
    for (const f of frames) {
      const b64 = typeof f === "string" ? f : f?.b64;
      if (!b64) continue;
      let actions = [];
      try {
        actions = decodeWsFrameBatch(b64);
      } catch {
        actions = [];
      }
      if (actions.length === 0) continue;
      if (actions.some((a) => a.actionName === "ActionNewRound")) {
        entryRef.currentRoundFrames = [f];
      } else if (entryRef.currentRoundFrames.length > 0) {
        entryRef.currentRoundFrames.push(f);
        if (entryRef.currentRoundFrames.length > 400) entryRef.currentRoundFrames.shift();
      }
    }
  }

  const server = createServer(async (req, res) => {
    const matchId = entryRef.matchId;
    const activeStore = entryRef.store;
    const urlPath = (req.url || "/").split("?")[0];
    const sendJson = (status, data, extraHeaders = {}) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
      res.end(JSON.stringify(data));
    };

    try {
      const host = `127.0.0.1:${server.address().port}`;
      res.setHeader("Cache-Control", "no-store");

      // Authenticated local bridge for browser auto-play loop (Local / Mortal v4 / LLM)
      if (urlPath === "/api/ws-bridge") {
        const origin = req.headers.origin || "";
        const allowedOrigin =
          !origin || ALLOWED_WEB_ORIGINS.has(origin) || EXTENSION_ORIGIN_RE.test(origin);
        if (req.headers.host !== host || !allowedOrigin) {
          return sendJson(403, { error: "仅接受受信任雀魂页面或浏览器扩展的本地桥接请求" });
        }
        const corsHeaders = {
          ...(origin ? { "Access-Control-Allow-Origin": origin } : {}),
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Majsoul-Bridge-Token",
          "Access-Control-Allow-Private-Network": "true",
          Vary: "Origin",
        };
        if (req.method === "OPTIONS") {
          res.writeHead(204, corsHeaders);
          res.end();
          return;
        }
        if (req.method !== "POST") {
          return sendJson(405, { error: "Method Not Allowed" }, corsHeaders);
        }
        if (!tokenMatches(req.headers["x-majsoul-bridge-token"], bridgeToken)) {
          return sendJson(403, { error: "桥接鉴权令牌无效" }, corsHeaders);
        }

        const body = await readJsonBody(req);
        const wsFrames = Array.isArray(body.wsFrames) ? body.wsFrames : [];
        let state = activeStore.load(matchId);
        let wsStatus = state.wsStatus || activeStore.getWsTracker(matchId).getStatus();

        if (wsFrames.length > 0) {
          const updateArrivedAt = Date.now();
          let effectiveFrames = wsFrames;
          if (body.resetWsTracker) {
            mortalSyncedMatches.delete(matchId);
            const hasNewRoundInBatch = wsFrames.some((f) => {
              const b64 = typeof f === "string" ? f : f?.b64;
              if (!b64) return false;
              try {
                return decodeWsFrameBatch(b64).some((a) => a.actionName === "ActionNewRound");
              } catch {
                return false;
              }
            });
            if (!hasNewRoundInBatch && entryRef.currentRoundFrames.length > 0) {
              effectiveFrames = [...entryRef.currentRoundFrames, ...wsFrames];
            }
          }
          trackRoundFrames(effectiveFrames);
          state = activeStore.updateTable(
            matchId,
            {
              wsFrames: effectiveFrames,
              resetWsTracker: Boolean(body.resetWsTracker),
              timings: {
                ...(body.timings || {}),
                speculativeParallel: state.engine !== "llm",
                ...(state.engine !== "llm" ? { llmDecideMs: 0 } : {}),
              },
            },
            {
              updateArrivedAt,
              asyncPrecompute: state.engine === "local",
              skipWaitMetrics: true,
              onPrecomputeDone: () => broadcastMatch(matchId, activeStore),
            }
          );
          wsStatus = state.wsStatus || wsStatus;
          if (!wsStatus?.noOp) {
            if (wsStatus?.roundEnded) {
              clearLlmDeadline(entryRef);
              entryRef.llmPonderPlan = null;
              entryRef.pendingWaitingTable = null;
              entryRef.pendingPostCallDiscard = null;
              entryRef.lastPonderKey = null;
              entryRef.turnArrivedAt = 0;
              entryRef.directLlmInFlightStep = null;
              entryRef.lastSentBriefStep = null;
              entryRef.deadlineResolvedSteps.clear();
            } else if (wsStatus?.isMyTurn) {
              // Reset per-round step tracking cleanly when a new round begins (step <= 4)
              if ((wsStatus.lastStep ?? 99) <= 4 && (entryRef.lastSentBriefStep ?? -1) > 4) {
                entryRef.lastSentBriefStep = null;
                entryRef.deadlineResolvedSteps.clear();
                for (const w of entryRef.turnWaiters || []) w.afterStep = null;
              }
              clearLlmDeadline(entryRef);
              entryRef.turnArrivedAt = updateArrivedAt;
            }
            if (body.resetWsTracker) {
              mortalSyncedMatches.delete(matchId);
            }
            state = await syncMortalIfNeeded(matchId, activeStore, { forceReplay: Boolean(body.resetWsTracker) });
            const autoOrPonder = applyAutoOrPonderIfReady(entryRef);
            if (autoOrPonder.applied) {
              state = autoOrPonder.state;
            }
            const syncStart = performance.now();
            broadcastMatch(matchId, activeStore);
            const canvasSyncMs = Number((performance.now() - syncStart).toFixed(2));
            if (wsStatus?.isMyTurn) {
              activeStore.metrics.patchLastTurn(matchId, {
                canvasSyncMs,
                updateDoneAt: Date.now(),
                ...(autoOrPonder.applied ? { llmDecideMs: 0 } : {}),
              });
            }
            if (wsStatus?.isMyTurn && !wsStatus?.roundEnded && !autoOrPonder.applied) {
              armLlmDeadline(entryRef, wsStatus.lastStep ?? -1);
              triggerDirectLlmIfConfigured(entryRef);
            }
            notifyTurnWaiters(entryRef);
          }
        } else if (body.requestCurrentPlan) {
          if (state.engine === "mortal") {
            state = await syncMortalIfNeeded(matchId, activeStore, { forceReplay: !mortalSyncedMatches.has(matchId) });
            broadcastMatch(matchId, activeStore);
          } else if (
            state.engine === "local" &&
            state.mode === "auto" &&
            !state.paused &&
            state.table &&
            state.analysis &&
            !state.pendingPlan &&
            state.analysis.topAction &&
            state.analysis.topAction.type !== "wait"
          ) {
            state = activeStore.planAction(matchId, {});
            broadcastMatch(matchId, activeStore);
          }
        }

        const plan = state.pendingPlan?.status === "pending" ? state.pendingPlan : null;
        const isLlmMode = state.engine === "llm";
        const llmPlanReady = isLlmMode && Boolean(plan?.approvedByLlm);
        const awaitingLlmDecision =
          isLlmMode && !state.paused && Boolean(wsStatus?.isMyTurn) && !wsStatus?.roundEnded && !llmPlanReady;
        const canActNow =
          state.mode === "auto" &&
          !state.paused &&
          !wsStatus?.roundEnded &&
          Boolean(plan) &&
          (isLlmMode ? llmPlanReady : wsStatus?.isMyTurn || Boolean(body.requestCurrentPlan));

        const actTypeOut = plan?.actionType || state.mortalAdvice?.actionType || state.analysis?.topAction?.type || null;
        const needsBtnAnim = Boolean(actTypeOut && actTypeOut !== "discard");
        const isTsumogiriPlan = actTypeOut === "discard" && Boolean(plan?.isTsumoTile);
        const isOpeningDealTurn = (wsStatus?.lastStep ?? 99) <= 2;
        const baseAnimDelay = needsBtnAnim
          ? 950
          : isOpeningDealTurn
            ? 5500
            : isTsumogiriPlan
              ? 780
              : 450;
        const elapsedSinceTurn = entryRef.turnArrivedAt ? Math.max(0, Date.now() - entryRef.turnArrivedAt) : 0;
        const animDelayMs = canActNow ? Math.max(0, baseAnimDelay - elapsedSinceTurn) : baseAnimDelay;

        return sendJson(
          200,
          {
            shouldAct: canActNow,
            awaitingLlmDecision,
            needsResync: Boolean(!wsStatus?.hasRound && !wsStatus?.roundEnded),
            animDelayMs,
            engine: state.engine || "local",
            paused: state.paused,
            mode: state.mode,
            roundEnded: Boolean(wsStatus?.roundEnded),
            isMyTurn: Boolean(wsStatus?.isMyTurn),
            lastStep: wsStatus?.lastStep ?? -1,
            planId: plan?.id || null,
            actionType: actTypeOut,
            tile: plan?.tile || state.mortalAdvice?.tile || state.analysis?.topAction?.tile || null,
            steps: canActNow ? plan.steps : [],
            summary:
              (state.engine === "mortal" && state.mortalAdvice?.summary) ||
              state.analysis?.topAction?.summary ||
              "",
            learning: state.latestLearning || null,
            hud: buildHudPayload(state),
          },
          corsHeaders
        );
      }

      // Zero-click first-time auto-pairing exclusively for Chrome/Edge extension Service Worker / Popup.
      // Ordinary websites (http/https) CANNOT spoof chrome-extension:// or edge-extension:// Origin headers!
      if (urlPath === "/api/ext/pair") {
        const origin = req.headers.origin || "";
        const isExtOrigin = EXTENSION_ORIGIN_RE.test(origin);
        if (req.headers.host !== host || !isExtOrigin) {
          return sendJson(403, { error: "自动配对仅限 Chrome/Edge 扩展发起" });
        }
        const corsHeaders = {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Majsoul-Ext-Client",
          "Access-Control-Allow-Private-Network": "true",
          Vary: "Origin",
        };
        if (req.method === "OPTIONS") {
          res.writeHead(204, corsHeaders);
          res.end();
          return;
        }
        if (req.method !== "POST") {
          return sendJson(405, { error: "Method Not Allowed" }, corsHeaders);
        }
        if (req.headers["x-majsoul-ext-client"] !== "majsoul-agent-mv3") {
          return sendJson(403, { error: "缺少受信任扩展标识头" }, corsHeaders);
        }
        return sendJson(
          200,
          {
            ok: true,
            bridgeBaseUrl: `http://${host}`,
            bridgeToken,
          },
          corsHeaders
        );
      }

      // Authenticated local endpoints for Chrome/Edge browser extension popup & collapsible drawer
      if (urlPath === "/api/ext/state" || urlPath === "/api/ext/mode" || urlPath === "/api/ext/reset") {
        const origin = req.headers.origin || "";
        const isExtOrigin = !origin || EXTENSION_ORIGIN_RE.test(origin) || origin === `http://${host}`;
        if (req.headers.host !== host || !isExtOrigin) {
          return sendJson(403, { error: "仅接受受信任浏览器扩展的本地控制请求" });
        }
        const corsHeaders = {
          ...(origin ? { "Access-Control-Allow-Origin": origin } : {}),
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Majsoul-Bridge-Token",
          "Access-Control-Allow-Private-Network": "true",
          Vary: "Origin",
        };
        if (req.method === "OPTIONS") {
          res.writeHead(204, corsHeaders);
          res.end();
          return;
        }
        if (!tokenMatches(req.headers["x-majsoul-bridge-token"], bridgeToken)) {
          return sendJson(403, { error: "配对 Token 无效，请从 Copilot 面板重新复制配对码" }, corsHeaders);
        }
        if (urlPath === "/api/ext/state" && req.method === "GET") {
          const st = activeStore.load(matchId);
          return sendJson(200, { ok: true, ...buildPayload(st, activeStore, entryRef) }, corsHeaders);
        }
        if (urlPath === "/api/ext/mode" && req.method === "POST") {
          const body = await readJsonBody(req);
          let st = activeStore.setMode(matchId, body || {});
          if (body?.engine === "mortal") {
            st = await syncMortalIfNeeded(matchId, activeStore, { forceReplay: !mortalSyncedMatches.has(matchId) });
          }
          notifyTurnWaiters(entryRef);
          broadcastMatch(matchId, activeStore);
          return sendJson(200, { ok: true, ...buildPayload(st, activeStore, entryRef) }, corsHeaders);
        }
        if (urlPath === "/api/ext/reset" && req.method === "POST") {
          mortalSyncedMatches.delete(matchId);
          resetPanelRuntimeState(entryRef);
          entryRef.currentRoundFrames = [];
          const st = activeStore.resetMatch(matchId);
          broadcastMatch(matchId, activeStore);
          return sendJson(200, { ok: true, ...buildPayload(st, activeStore, entryRef) }, corsHeaders);
        }
        return sendJson(405, { error: "Method Not Allowed" }, corsHeaders);
      }

      if (
        req.headers.host !== host ||
        (req.method === "POST" &&
          (req.headers.origin !== `http://${host}` ||
            req.headers["content-type"]?.split(";")[0] !== "application/json"))
      ) {
        return sendJson(403, { error: "仅接受本面板请求" });
      }

      if (req.method === "GET" && urlPath === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderCanvasHtml(matchId));
        return;
      }

      if (req.method === "GET" && urlPath === "/api/state") {
        return sendJson(200, buildPayload(activeStore.load(matchId), activeStore, entryRef));
      }

      if (req.method === "GET" && urlPath === "/api/wait-turn") {
        const result = await submitAndWaitNextTurn(entryRef, { timeoutMs: 45_000 });
        return sendJson(200, result);
      }

      if (req.method === "GET" && urlPath === "/api/journal/export") {
        const jsonl = activeStore.journal.exportJsonl(matchId);
        res.writeHead(200, {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Content-Disposition": `attachment; filename="${matchId}.journal.jsonl"`,
        });
        res.end(jsonl);
        return;
      }

      if (req.method === "GET" && urlPath === "/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify(buildPayload(activeStore.load(matchId), activeStore, entryRef))}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (req.method === "POST") {
        const body = await readJsonBody(req);
        let state;
        if (urlPath === "/api/plan-and-wait") {
          const result = await submitAndWaitNextTurn(entryRef, body || {});
          return sendJson(200, result);
        }
        if (urlPath === "/api/mode") {
          state = activeStore.setMode(matchId, body);
          if (body.engine === "mortal") {
            state = await syncMortalIfNeeded(matchId, activeStore, { forceReplay: !mortalSyncedMatches.has(matchId) });
          }
          notifyTurnWaiters(entryRef);
        } else if (urlPath === "/api/viewport") {
          state = activeStore.calibrateViewport(matchId, body);
        } else if (urlPath === "/api/plan") {
          state = activeStore.planAction(matchId, body);
        } else if (urlPath === "/api/confirm") {
          state = activeStore.resolvePendingPlan(matchId, body.planId, body.decision, body.note, {
            gameActMs: body.gameActMs,
          });
        } else if (urlPath === "/api/reset") {
          mortalSyncedMatches.delete(matchId);
          resetPanelRuntimeState(entryRef);
          entryRef.currentRoundFrames = [];
          state = activeStore.resetMatch(matchId);
        } else if (urlPath === "/api/metrics/clear") {
          activeStore.clearMetrics(matchId);
          state = activeStore.load(matchId);
        } else if (urlPath === "/api/journal/clear") {
          activeStore.clearJournal(matchId);
          state = activeStore.load(matchId);
        } else if (urlPath === "/api/journal/annotate") {
          const notes = Array.isArray(body.notes) ? body.notes : [body];
          for (const n of notes) {
            if (n && typeof n === "object") {
              activeStore.journal.annotateTurn(matchId, n.step, n);
            }
          }
          state = activeStore.load(matchId);
          state.latestLearning = activeStore.journal.summarize(matchId).latest;
        } else {
          return sendJson(404, { error: `Unknown route: POST ${urlPath}` });
        }
        broadcastMatch(matchId, activeStore);
        return sendJson(200, buildPayload(state, activeStore, entryRef));
      }

      sendJson(404, { error: `Unknown route: ${req.method} ${urlPath}` });
    } catch (err) {
      sendJson(400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Prefer fixed local port 14720 so Chrome/Edge extension connects automatically across sessions;
  // fall back gracefully to an ephemeral port if 14720 is already in use.
  const tryListen = (p) =>
    new Promise((resolveListen, rejectListen) => {
      const onErr = (err) => {
        server.off("listening", onOk);
        rejectListen(err);
      };
      const onOk = () => {
        server.off("error", onErr);
        resolveListen();
      };
      server.once("error", onErr);
      server.once("listening", onOk);
      server.listen(p, "127.0.0.1");
    });

  try {
    await tryListen(DEFAULT_BRIDGE_PORT);
  } catch {
    await tryListen(0);
  }
  const port = server.address().port;
  entryRef.server = server;
  entryRef.url = `http://127.0.0.1:${port}/`;
  entryRef.bridgeToken = bridgeToken;
  entryRef.sseClients = sseClients;
  return entryRef;
}

function requirePanel(ctx) {
  const panel = panels.get(ctx.instanceId);
  if (!panel) {
    throw new CanvasError("panel_not_found", `Canvas instance "${ctx.instanceId}" is not open.`);
  }
  return panel;
}

const actionHandlers = {
  update_table: async (ctx) => {
    const panel = requirePanel(ctx);
    const updateArrivedAt = Date.now();
    try {
      const preState = panel.store.load(panel.matchId);
      const useAsyncPrecompute = preState.mode !== "auto" || preState.paused || preState.engine !== "local";
      if (ctx.input?.resetWsTracker) mortalSyncedMatches.delete(panel.matchId);
      let state = panel.store.updateTable(panel.matchId, ctx.input || {}, {
        updateArrivedAt,
        executedTile: ctx.input?.executedTile,
        timings: ctx.input?.timings,
        asyncPrecompute: useAsyncPrecompute,
        onPrecomputeDone: () => broadcastMatch(panel.matchId, panel.store),
      });
      if (Array.isArray(ctx.input?.wsFrames) && ctx.input.wsFrames.length > 0) {
        state = await syncMortalIfNeeded(panel.matchId, panel.store);
      }
      const syncStart = performance.now();
      broadcastMatch(panel.matchId, panel.store);
      const canvasSyncMs = Number((performance.now() - syncStart).toFixed(2));
      const updateDoneAt = Date.now();
      panel.store.metrics.patchLastTurn(panel.matchId, { canvasSyncMs, updateDoneAt });
      return {
        agentBrief: buildAgentBrief(state),
        pendingPlan: state.pendingPlan,
        nextFastMoves: panel.store.getNextFastMoves(panel.matchId),
        ...(state.wsStatus ? { wsStatus: state.wsStatus } : {}),
        metrics: panel.store.getMetrics(panel.matchId).summary,
      };
    } catch (err) {
      throw new CanvasError("invalid_table_state", err instanceof Error ? err.message : String(err));
    }
  },

  plan_action: async (ctx) => {
    const panel = requirePanel(ctx);
    try {
      const state = panel.store.planAction(panel.matchId, ctx.input || {});
      broadcastMatch(panel.matchId, panel.store);
      return {
        matchId: state.matchId,
        mode: state.mode,
        paused: state.paused,
        plan: state.pendingPlan,
      };
    } catch (err) {
      throw new CanvasError("plan_failed", err instanceof Error ? err.message : String(err));
    }
  },

  set_mode: async (ctx) => {
    const panel = requirePanel(ctx);
    try {
      let state = panel.store.setMode(panel.matchId, ctx.input || {});
      if (ctx.input?.engine === "mortal") {
        state = await syncMortalIfNeeded(panel.matchId, panel.store, {
          forceReplay: !mortalSyncedMatches.has(panel.matchId),
        });
      }
      broadcastMatch(panel.matchId, panel.store);
      return {
        matchId: state.matchId,
        mode: state.mode,
        paused: state.paused,
        engine: state.engine || "local",
        mortalAvailable: mortalClient.availability().available,
        profile: state.profile,
      };
    } catch (err) {
      throw new CanvasError("invalid_mode", err instanceof Error ? err.message : String(err));
    }
  },

  calibrate_viewport: async (ctx) => {
    const panel = requirePanel(ctx);
    try {
      const state = panel.store.calibrateViewport(panel.matchId, ctx.input || {});
      broadcastMatch(panel.matchId, panel.store);
      return {
        matchId: state.matchId,
        viewport: state.viewport,
        gameRect: computeGameRect(state.viewport),
        observationRegions: getObservationRegions(state.viewport),
      };
    } catch (err) {
      throw new CanvasError("invalid_viewport", err instanceof Error ? err.message : String(err));
    }
  },

  confirm_action: async (ctx) => {
    const panel = requirePanel(ctx);
    const { planId, decision, note, gameActMs } = ctx.input || {};
    try {
      const state = panel.store.resolvePendingPlan(panel.matchId, planId, decision, note || "", {
        gameActMs,
      });
      broadcastMatch(panel.matchId, panel.store);
      return {
        matchId: state.matchId,
        pendingPlan: state.pendingPlan,
        precomputeReady: Boolean(state.playbook),
      };
    } catch (err) {
      throw new CanvasError("invalid_plan_action", err instanceof Error ? err.message : String(err));
    }
  },

  get_state: async (ctx) => {
    const panel = requirePanel(ctx);
    const state = panel.store.load(panel.matchId);
    const metricsInfo = panel.store.getMetrics(panel.matchId);
    const journalInfo = panel.store.getJournal(panel.matchId);
    const wsStatus = state.wsStatus || panel.store.getWsTracker(panel.matchId).getStatus();
    const llmConfig = normalizeLlmConfig(state.llmConfig);
    const awaitingLlmDecision =
      (state.engine || "local") === "llm" &&
      !state.paused &&
      Boolean(wsStatus?.isMyTurn) &&
      !wsStatus?.roundEnded &&
      !(state.pendingPlan?.status === "pending" && state.pendingPlan?.approvedByLlm);
    return {
      matchId: state.matchId,
      mode: state.mode,
      paused: state.paused,
      hudEnabled: state.hudEnabled !== false,
      engine: state.engine || "local",
      llmConfig,
      awaitingLlmDecision,
      wsStatus,
      mortalAvailable: mortalClient.availability().available,
      profile: state.profile,
      viewport: state.viewport,
      gameRect: computeGameRect(state.viewport),
      observationRegions: getObservationRegions(state.viewport),
      agentBrief: buildAgentBrief(state),
      latestLearning: state.latestLearning || journalInfo.summary.latest || null,
      journal: journalInfo.summary,
      journalLogPath: journalInfo.logPath,
      pendingPlan: state.pendingPlan,
      nextFastMoves: panel.store.getNextFastMoves(panel.matchId),
      llmSubagentSpec: buildLlmSubagentSpec({
        instanceId: ctx.instanceId,
        matchId: state.matchId,
        llmConfig,
      }),
      ponderWorkerSpec: buildPonderWorkerSpec({
        instanceId: ctx.instanceId,
        matchId: state.matchId,
        llmConfig,
      }),
      bridge: {
        url: `${panel.url}api/ws-bridge`,
        token: panel.bridgeToken,
        autoLoopScript: buildBrowserAutoLoopScript({
          bridgeUrl: `${panel.url}api/ws-bridge`,
          bridgeToken: panel.bridgeToken,
        }),
      },
      metrics: metricsInfo.summary,
      metricsLogPath: metricsInfo.logPath,
      ponderStats: panel.ponderStats,
    };
  },
};

const [declaration] = manifest.canvases;

const toolHandlers = {
  majsoul_turn: async (args = {}) => {
    let panel = args.instanceId ? panels.get(args.instanceId) : null;
    if (!panel && panels.size > 0) {
      panel = panels.values().next().value;
    }
    if (!panel) {
      return JSON.stringify({ error: "尚未打开雀魂控制台面板（majsoul-table）" });
    }
    try {
      const brief = await submitAndWaitNextTurn(panel, args);
      return typeof brief === "string" ? brief : JSON.stringify(brief);
    } catch (err) {
      return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
    }
  },
  majsoul_annotate: async (args = {}) => {
    let panel = args.instanceId ? panels.get(args.instanceId) : null;
    if (!panel && panels.size > 0) {
      panel = panels.values().next().value;
    }
    if (!panel) {
      return JSON.stringify({ error: "尚未打开雀魂控制台面板（majsoul-table）" });
    }
    const notes = Array.isArray(args.notes) ? args.notes : [];
    let updated = 0;
    for (const n of notes) {
      if (n && typeof n === "object" && panel.store.journal.annotateTurn(panel.matchId, n.step, n)) {
        updated++;
      }
    }
    const st = panel.store.load(panel.matchId);
    st.latestLearning = panel.store.journal.summarize(panel.matchId).latest;
    broadcastMatch(panel.matchId, panel.store);
    return JSON.stringify({ ok: true, updated });
  },
};

await joinSession({
  tools: {
    definitions: (manifest.tools || []).map((t) => ({
      ...t,
      handler: toolHandlers[t.name],
    })),
  },
  canvases: {
    definitions: [
      createCanvas({
        ...declaration,
        actions: declaration.actions?.map((action) => ({
          ...action,
          handler: actionHandlers[action.name],
        })),
        open: async (ctx) => {
          const store = getStore(ctx);
          const matchId = sanitizeMatchId(ctx.input?.matchId || "default");
          const hadMatchFile = existsSync(store.filePathFor(matchId));
          const savedPrefs = store._loadPrefs();
          store.load(matchId);

          // Never overwrite an explicit user-saved `suggest` mode when re-opening or starting a new match!
          if (ctx.reason !== "rehydrate" && !hadMatchFile && (ctx.input?.mode || ctx.input?.profile || ctx.input?.engine)) {
            store.setMode(matchId, {
              ...(!savedPrefs.mode && ctx.input?.mode ? { mode: ctx.input.mode } : {}),
              ...(!savedPrefs.profile && ctx.input?.profile ? { profile: ctx.input.profile } : {}),
              ...(!savedPrefs.engine && ctx.input?.engine ? { engine: ctx.input.engine } : {}),
            });
          }

          let entry = panels.get(ctx.instanceId);
          if (!entry) {
            entry = await startPanelServer(matchId, store);
            panels.set(ctx.instanceId, entry);
          } else {
            if (entry.matchId !== matchId) {
              resetPanelRuntimeState(entry);
            }
            entry.matchId = matchId;
            entry.store = store;
            broadcastMatch(matchId, store);
          }

          return {
            title: `${declaration.displayName} (${matchId})`,
            url: entry.url,
          };
        },
        onClose: async (ctx) => {
          // Keep the local bridge (127.0.0.1:14720) and standby Sub-Agents alive even when
          // the user closes the Copilot side panel (they may be using the Chrome extension's
          // own collapsible `◀ Agent` drawer!). Only clean up the closed panel's SSE streams.
          const entry = panels.get(ctx.instanceId);
          if (!entry) return;
          for (const client of entry.sseClients) {
            try {
              client.end();
            } catch {}
          }
          entry.sseClients.clear();
        },
      }),
    ],
  },
});
