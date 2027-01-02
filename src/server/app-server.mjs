/**
 * Standalone local engine & UI server for the Mahjong Soul AI Desktop Client.
 *
 * Reuses 100% of the core engine (`MatchStore`, `MortalClient`, `LiqiTableTracker`,
 * `pickObviousAutoLlmMove`, `matchPonderPlan`, `callDirectLlm`, `buildBrowserAutoLoopScript`)
 * so the Electron desktop app runs completely independently with zero code duplication.
 */

import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MatchStore, buildAgentBrief, detectObservationWarnings, sanitizeMatchId } from "../state/store.mjs";
import { computeGameRect, getActionButtonTarget, getHandTileTarget } from "../computer-use/layout.mjs";
import { ALLOWED_WEB_ORIGINS, buildBrowserAutoLoopScript } from "../protocol/web-loop.mjs";
import { decodeWsFrameBatch } from "../protocol/liqi.mjs";
import { MortalClient } from "../policy/mortal.mjs";
import { SUPPORTED_LLM_MODELS, normalizeLlmConfig } from "../policy/llm-subagent.mjs";
import { buildPonderContext, computePonderHandKey, matchPonderPlan, normalizePonderPlan, safeDeriveWaitingTable } from "../policy/ponder.mjs";
import { pickObviousAutoLlmMove } from "../policy/fast-turn.mjs";
import {
  DIRECT_COACH_COMMENTARY_PROMPT,
  DIRECT_FAST_ACTION_PROMPT,
  DIRECT_ROUND_SUMMARY_PROMPT,
  callDirectLlm,
  callDirectRawText,
  parseCoachCommentaryJson,
  resolveDirectApiConfig,
  warmupDirectLlm,
} from "../policy/direct-llm.mjs";
import { PLAYSTYLE_PRESETS, composeAgentPrompts } from "../policy/skill-loader.mjs";
import { formatCompactPonderText, formatCompactTurnText } from "../policy/compact-brief.mjs";
import { doraIndicatorsToTiles, formatMpsz, parseTiles, tileCodeToMeta } from "../mahjong/tiles.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");
const DEFAULT_STATIC_DIR = join(REPO_ROOT, "desktop", "renderer");
const DEFAULT_DATA_DIR = join(REPO_ROOT, "desktop-data", "matches");

/**
 * Loads gitignored local-only `.env.local` defaults into `process.env` without
 * overriding explicitly set environment variables. Never logs or writes secrets.
 */
function loadLocalEnvFile(envPath = join(REPO_ROOT, ".env.local")) {
  if (!existsSync(envPath)) return;
  try {
    const lines = readFileSync(envPath, "utf-8").split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore unreadable local env file
  }
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};

function readJsonBody(req) {
  return new Promise((resolveBody, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (raw.length > 4 * 1024 * 1024) return;
      raw += chunk;
      if (raw.length > 4 * 1024 * 1024) reject(new Error("Request body too large"));
    });
    req.on("end", () => {
      if (!raw.trim()) return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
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

function getActiveModelName(state) {
  const cfg = normalizeLlmConfig(state?.llmConfig);
  const direct = resolveDirectApiConfig(cfg.directApi);
  return (direct.ready && direct.model) || (cfg.directApi?.enabled && cfg.directApi?.model) || cfg.model || "gpt-6-sol";
}

const DIRECT_PONDER_SYSTEM_PROMPT = [
  "你是日麻后台预思考引擎。输入为13张待摸牌谱，趁对手回合提前输出下巡预案（只输出一行合法JSON，禁Markdown）：",
  '{"act":"d","tile":"<默认切牌或tsumogiri>","q":["孤张1","孤张2"],"sq":["现物1","现物2"],"onDraw":{"<关键进张>":"<切牌或立切牌>"},"why":"1句精炼牌理原因","effect":"1句下一步等什么牌"}',
  "规则：`宝:`后是真宝牌；绝不提模型名或自动词；无立直填q/default，立直弃和填sq。",
].join("\n");

function compactDiscardsMap(discards = {}) {
  const out = {};
  for (const seat of ["self", "right", "across", "left"]) {
    const list = discards?.[seat];
    if (Array.isArray(list) && list.length > 0) out[seat] = formatMpsz(parseTiles(list));
  }
  return out;
}

function buildDirectBrief(state, wsStatus) {
  const t = state.table;
  const a = state.analysis;
  const hasRiichi = Boolean(t.riichiPlayers?.length);
  const shanten = a.currentShanten?.shanten ?? null;
  return {
    phase: a.phase,
    step: wsStatus?.lastStep ?? -1,
    round: t.roundLabel,
    seatWind: t.seatWind,
    rem: t.remainingTiles,
    doraIndicators: t.doraIndicators,
    doraTiles: doraIndicatorsToTiles(t.doraIndicators),
    scores: t.scores,
    hand: (a.handSlots || []).map((x) => x.code),
    tsumo: t.tsumo,
    ...(t.lastDiscard ? { lastDiscard: t.lastDiscard } : {}),
    ...(t.availableActions?.length ? { avail: t.availableActions } : {}),
    ...(hasRiichi ? { riichiPlayers: t.riichiPlayers } : {}),
    discards: compactDiscardsMap(t.discards),
    shanten,
    top3: (a.recommendations || []).slice(0, 3).map((r) => ({
      tile: r.code,
      ...(r.isTsumoTile ? { isTsumo: true } : {}),
      sh: r.shanten,
      uke: r.ukeireCount,
      pts: r.value?.expectedPoints ?? null,
      ...(r.value?.exactTenpai && r.value.lowPoints !== r.value.highPoints
        ? { ptsRange: `${r.value.lowPoints}~${r.value.highPoints}` }
        : {}),
      ...(hasRiichi ? { safe: r.safety?.score ?? null } : {}),
      ...(r.canRiichi ? { canRiichi: true } : {}),
    })),
  };
}

function formatCleanActionLabel(actionType, tile) {
  const actMap = {
    discard: "切",
    riichi: "立直切",
    pon: "碰",
    chi: "吃",
    kan: "杠",
    tsumo: "自摸",
    ron: "荣和",
    skip: "跳过",
  };
  const prefix = actMap[actionType] || actionType || "";
  if (!tile) return prefix || "等待中...";
  try {
    const m = tileCodeToMeta(tile);
    return `${prefix} ${m.label} (${m.code})`;
  } catch {
    return `${prefix} ${tile}`;
  }
}

const fmtHudTile = (code) => {
  if (typeof code !== "string") return "";
  const m = code.trim().match(/^0([mps])$/i);
  return m ? `赤5${m[1].toLowerCase()}` : code;
};

function buildHudPayload(state) {
  if (state.hudEnabled === false) return { enabled: false };
  const t = state.table;
  const a = state.analysis;
  const engine = state.engine || "local";
  const plan = state.pendingPlan?.status === "pending" ? state.pendingPlan : null;
  const learning = state.latestLearning || null;
  const markers = [];

  if (t && a && !state.wsStatus?.roundEnded) {
    if (plan && Array.isArray(plan.steps) && plan.steps.length > 0) {
      for (const s of plan.steps) {
        const isTile =
          (typeof s.normY === "number" && s.normY >= 0.85 && s.normX >= 0.1 && s.normX <= 0.88) ||
          (s.kind === "drag" && typeof s.toY === "number" && s.toY < s.y - 30);
        const cnAct = { discard: "切", riichi: "立直", pon: "碰", chi: "吃", kan: "杠", tsumo: "自摸", ron: "荣和", skip: "跳过" }[plan.actionType] || plan.actionType || "";
        const tileText = fmtHudTile(plan.tile || "");
        markers.push({
          kind: isTile ? "tile" : "button",
          primary: true,
          normX: s.normX,
          normY: s.normY,
          label: isTile
            ? plan.actionType === "riichi"
              ? `▼ 立直切 ${tileText}`
              : `▼ 切 ${tileText}`
            : s.comboLabel
              ? `▼ 选 ${s.comboLabel}`
              : s.meldShape
                ? `▼ ${cnAct} ${s.meldShape}`
                : `▼ ${cnAct}`,
        });
      }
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
      // #5: When Agent & local ML disagree on action, discard tile, or Chi/Pon combo, overlay blue secondary marker!
      const ma = state.mortalAdvice;
      const cnMap = { discard: "切", riichi: "立直", pon: "碰", chi: "吃", kan: "杠", tsumo: "自摸", ron: "荣和", skip: "跳过" };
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
      if (engine === "llm" && mlDisagrees) {
        try {
          if (["discard", "riichi"].includes(ma.actionType) && ma.tile && typeof ma.tileIndex === "number") {
            const pt = getHandTileTarget({
              tileIndex: ma.tileIndex,
              closedCount: a.handSlots.length,
              isTsumoTile: Boolean(ma.isTsumoTile),
              viewport: state.viewport,
            });
            markers.push({
              kind: "tile",
              primary: false,
              normX: pt.normX,
              normY: pt.normY,
              label: ma.actionType === "riichi" ? `ML 立直${fmtHudTile(ma.tile)}` : `ML ${fmtHudTile(ma.tile)}`,
            });
          } else {
            const cnMa = cnMap[ma.actionType] || ma.actionType;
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
      try {
        const ma = state.mortalAdvice;
        const cnMap = { discard: "切", riichi: "立直", pon: "碰", chi: "吃", kan: "杠", tsumo: "自摸", ron: "荣和", skip: "跳过" };
        const cnMa = cnMap[ma.actionType] || ma.actionType;
        const mlIsPrimary = engine === "mortal";
        if (["discard", "riichi"].includes(ma.actionType) && ma.tile) {
          const pt = getHandTileTarget({
            tileIndex: ma.tileIndex,
            closedCount: a.handSlots.length,
            isTsumoTile: Boolean(ma.isTsumoTile),
            viewport: state.viewport,
          });
          markers.push({
            kind: "tile",
            primary: mlIsPrimary,
            normX: pt.normX,
            normY: pt.normY,
            label: mlIsPrimary ? `▼ ${ma.actionType === "riichi" ? "立直 " : "切 "}${fmtHudTile(ma.tile)}` : `ML ${fmtHudTile(ma.tile)}`,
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

  const isThinking =
    engine === "llm" &&
    !state.paused &&
    Boolean(state.wsStatus?.isMyTurn) &&
    !state.wsStatus?.roundEnded &&
    !plan;
  const activeHeadline = plan
    ? plan.actionType === "chi" && plan.meldShape
      ? `吃 ${plan.meldShape}${plan.consumedTiles?.length ? `（用 ${plan.consumedTiles.join("")}）` : ""}`
      : formatCleanActionLabel(plan.actionType, plan.tile)
    : isThinking
      ? "思考中..."
      : state.mortalAdvice?.actionType && state.mortalAdvice.actionType !== "wait"
        ? state.mortalAdvice.actionType === "chi" && state.mortalAdvice.meldShape
          ? `吃 ${state.mortalAdvice.meldShape}${state.mortalAdvice.consumedTiles?.length ? `（用 ${state.mortalAdvice.consumedTiles.join("")}）` : ""}`
          : formatCleanActionLabel(state.mortalAdvice.actionType, state.mortalAdvice.tile)
        : "等待牌局同步...";

  const curStep = state.wsStatus?.lastStep ?? null;
  const curShanten = a?.currentShanten?.shanten ?? null;
  const learningFresh = Boolean(
    learning &&
      (!learning.roundLabel || !t?.roundLabel || learning.roundLabel === t.roundLabel) &&
      (curStep === null || learning.step == null || (curStep >= learning.step && curStep - learning.step <= 4)) &&
      !(curShanten === 0 && typeof learning.metrics?.shanten === "number" && learning.metrics.shanten > 0)
  );
  const freshLearn = learningFresh ? learning : null;

  return {
    enabled: true,
    paused: Boolean(state.paused),
    engine,
    model: engine === "llm" ? getActiveModelName(state) : null,
    headline: activeHeadline,
    category: freshLearn?.category || "",
    why: freshLearn?.why || "",
    effect: freshLearn?.effect || "",
    disagreement: Boolean(freshLearn?.disagreement),
    markers,
  };
}

function listSavedMatches(dataDir, store) {
  if (!existsSync(dataDir)) return [];
  const ids = new Set();
  for (const name of readdirSync(dataDir)) {
    if (name.endsWith(".journal.jsonl")) ids.add(name.slice(0, -".journal.jsonl".length));
    else if (name.endsWith(".json")) ids.add(name.slice(0, -".json".length));
  }
  const items = [];
  for (const id of ids) {
    try {
      const jSum = store.journal.summarize(id);
      const mSum = store.metrics.summarize(id);
      const jPath = store.journal.filePathFor(id);
      const fPath = store.filePathFor(id);
      const mtime = existsSync(jPath)
        ? statSync(jPath).mtimeMs
        : existsSync(fPath)
          ? statSync(fPath).mtimeMs
          : 0;
      items.push({
        matchId: id,
        turns: jSum.totalTurns,
        disagreements: jSum.disagreements,
        avgWallMs: mSum.stages.wallTurnMs?.avg ?? null,
        avgLlmMs: mSum.stages.llmDecideMs?.avg ?? null,
        updatedAt: mtime ? new Date(mtime).toISOString() : null,
      });
    } catch {}
  }
  return items.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

/**
 * Starts the standalone local HTTP + SSE engine server.
 */
export async function startDesktopServer({
  dataDir = DEFAULT_DATA_DIR,
  matchId: initialMatchId = `match-${new Date().toISOString().slice(0, 10)}`,
  port = 0,
  staticDir = DEFAULT_STATIC_DIR,
  initialMode = "auto",
  initialEngine = "llm",
  loadEnv = true,
  autoPreloadOnStart = true,
  preloadFetchImpl = fetch,
} = {}) {
  if (loadEnv) loadLocalEnvFile();
  const store = new MatchStore(dataDir);
  const mortalClient = new MortalClient();
  const mortalSyncedMatches = new Set();
  const sseClients = new Set();
  const bridgeToken = randomBytes(16).toString("hex");
  const extraSkillDirs = [join(dataDir, "..", "skills")];

  const ctx = {
    matchId: sanitizeMatchId(initialMatchId),
    deadlineTimer: null,
    deadlineStep: null,
    llmPonderPlan: null,
    pendingWaitingTable: null,
    lastPonderKey: null,
    ponderInFlightKey: null,
    turnArrivedAt: 0,
    directLlmInFlightStep: null,
    lastDirectError: null,
    roundSummaries: new Map(), // matchId -> string
    summaryInFlightMatches: new Set(),
    ponderStats: { hits: 0, misses: 0, autoFast: 0, deadlineFallbacks: 0 },
    currentRoundFrames: [], // Server-retained active round WS frames so resync / New Match NEVER loses ActionNewRound!
    probedModels: [],
    compiledPrompts: null,
    preload: {
      status: "idle", // idle | loading | ready | error
      key: null,
      model: null,
      effectiveEffort: null,
      apiKind: null,
      latencyMs: null,
      cachedTokens: 0,
      loadedSkills: [],
      availableSkills: [],
      playstyle: "balanced",
      playstyleLabel: PLAYSTYLE_PRESETS.balanced.label,
      customInstructions: "",
      promptChars: 0,
      at: null,
      error: null,
    },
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
        ctx.currentRoundFrames = [f];
      } else if (ctx.currentRoundFrames.length > 0) {
        ctx.currentRoundFrames.push(f);
        if (ctx.currentRoundFrames.length > 400) ctx.currentRoundFrames.shift();
      }
    }
  }

  function buildAvailableModelsList(state) {
    const curModel =
      state?.llmConfig?.directApi?.model ||
      state?.llmConfig?.model ||
      process.env.MAJSOUL_LLM_MODEL ||
      "gpt-6-sol";
    const curated = [
      curModel,
      "gpt-6-sol",
      "gpt-5.6-sol-fast",
      "gpt-6.1-sol",
      "gemini-4-neon",
      "mai-code-2-flash",
      ...SUPPORTED_LLM_MODELS.map((m) => m.id),
      ...ctx.probedModels,
    ];
    return [...new Set(curated.map((m) => String(m || "").trim()).filter(Boolean))];
  }

  async function probeAvailableModelsSilent(matchId = ctx.matchId) {
    const state = store.load(matchId);
    const cfg = resolveDirectApiConfig(state?.llmConfig?.directApi || {});
    if (!cfg.ready) return [];
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const headers = {};
        if (cfg.provider === "openai") {
          if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
          const r = await preloadFetchImpl(`${cfg.baseUrl}/models`, { headers, signal: controller.signal });
          const json = await r.json().catch(() => ({}));
          if (r.ok && Array.isArray(json.data)) {
            ctx.probedModels = json.data.map((x) => x.id).filter(Boolean);
            broadcast(matchId);
            return ctx.probedModels;
          }
        } else {
          if (cfg.apiKey) headers["x-goog-api-key"] = cfg.apiKey;
          const r = await preloadFetchImpl(`${cfg.baseUrl}/models`, { headers, signal: controller.signal });
          const json = await r.json().catch(() => ({}));
          if (r.ok && Array.isArray(json.models)) {
            ctx.probedModels = json.models
              .map((m) => String(m.name || "").replace(/^models\//, ""))
              .filter(Boolean);
            broadcast(matchId);
            return ctx.probedModels;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {}
    return [];
  }

  function compilePromptsFor(state) {
    const cfg = normalizeLlmConfig(state?.llmConfig);
    const compiled = composeAgentPrompts({
      repoRoot: REPO_ROOT,
      extraDirs: extraSkillDirs,
      enabledSkills: cfg.enabledSkills,
      playstyle: cfg.playstyle,
      customInstructions: cfg.customInstructions,
    });
    ctx.compiledPrompts = compiled;
    ctx.preload.availableSkills = compiled.availableSkills;
    ctx.preload.loadedSkills = compiled.loadedSkills;
    ctx.preload.playstyle = compiled.playstyle;
    ctx.preload.playstyleLabel = compiled.playstyleLabel;
    ctx.preload.customInstructions = compiled.customInstructions;
    ctx.preload.promptChars = compiled.promptChars;
    return compiled;
  }

  function triggerModelPreload(matchId = ctx.matchId, { force = false } = {}) {
    const state = store.load(matchId);
    const compiled = compilePromptsFor(state);
    const cfg = normalizeLlmConfig(state.llmConfig);
    const eff = cfg.directApi?.reasoningEffort || cfg.reasoningEffort || "low";
    const resolved = resolveDirectApiConfig({ ...cfg.directApi, reasoningEffort: eff });
    if (!resolved.ready) {
      ctx.preload = {
        ...ctx.preload,
        status: "idle",
        key: null,
        model: resolved.model || null,
        effectiveEffort: eff,
        error: null,
      };
      return Promise.resolve(ctx.preload);
    }
    if (cfg.autoPreload === false && !force) {
      return Promise.resolve(ctx.preload);
    }

    const key = `${resolved.provider}|${resolved.baseUrl}|${resolved.model}|${eff}|${compiled.contextFingerprint}`;
    if (!force && ctx.preload.key === key && (ctx.preload.status === "ready" || ctx.preload.status === "loading")) {
      return Promise.resolve(ctx.preload);
    }

    ctx.preload = {
      ...ctx.preload,
      status: "loading",
      key,
      model: resolved.model,
      effectiveEffort: eff,
      apiKind: null,
      latencyMs: null,
      cachedTokens: 0,
      error: null,
    };
    broadcast(matchId);

    return warmupDirectLlm(
      { ...cfg.directApi, reasoningEffort: eff },
      { systemPrompt: compiled.fastActionPrompt, fetchImpl: preloadFetchImpl }
    )
      .then((res) => {
        if (ctx.preload.key !== key) return ctx.preload;
        ctx.preload = {
          ...ctx.preload,
          status: "ready",
          key,
          model: res.model,
          effectiveEffort: res.effectiveEffort,
          apiKind: res.apiKind,
          latencyMs: res.latencyMs,
          cachedTokens: res.cachedTokens || 0,
          promptChars: res.promptChars,
          at: new Date().toISOString(),
          error: null,
        };
        broadcast(matchId);
        return ctx.preload;
      })
      .catch((err) => {
        if (ctx.preload.key !== key) return ctx.preload;
        ctx.preload = {
          ...ctx.preload,
          status: "error",
          key,
          error: err instanceof Error ? err.message : String(err),
          at: new Date().toISOString(),
        };
        broadcast(matchId);
        return ctx.preload;
      });
  }

  // Default to Agent mode (with 8s Mortal v4 neural fallback & OpenAI-compatible proxy default)
  const initState = store.load(ctx.matchId);
  if (!initState.table) {
    const hasCustomDirect = Boolean(initState.llmConfig?.directApi?.baseUrl);
    store.setMode(ctx.matchId, {
      mode: initialMode,
      engine: initialEngine,
      ...(!hasCustomDirect
        ? {
            llmConfig: {
              maxLlmWaitMs: 8000,
              directApi: { provider: "openai" },
            },
          }
        : {}),
    });
  } else if (initState.engine === "local") {
    store.setMode(ctx.matchId, { engine: initialEngine });
  }
  compilePromptsFor(store.load(ctx.matchId));

  function clearLlmDeadline() {
    if (ctx.deadlineTimer) {
      clearTimeout(ctx.deadlineTimer);
      ctx.deadlineTimer = null;
    }
    ctx.deadlineStep = null;
  }

  function resetRuntime() {
    clearLlmDeadline();
    ctx.llmPonderPlan = null;
    ctx.pendingWaitingTable = null;
    ctx.pendingPostCallDiscard = null;
    ctx.lastPonderKey = null;
    ctx.ponderInFlightKey = null;
    ctx.turnArrivedAt = 0;
    ctx.directLlmInFlightStep = null;
    ctx.lastDirectError = null;
    ctx.ponderStats = { hits: 0, misses: 0, autoFast: 0, deadlineFallbacks: 0 };
  }

  function fireLlmDeadlineFallback(matchId, expectedStep) {
    ctx.deadlineTimer = null;
    ctx.deadlineStep = null;
    const state = store.load(matchId);
    const wsStatus = state.wsStatus || store.getWsTracker(matchId).getStatus();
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
    if (state.pendingPlan?.status === "pending" && state.pendingPlan?.approvedByLlm) return;

    const cfg = normalizeLlmConfig(state.llmConfig);
    const limitSec = ((cfg.maxLlmWaitMs || 8000) / 1000).toFixed(1);
    const freshMortal =
      state.mortalAdvice &&
      state.mortalAdvice.step === expectedStep &&
      state.mortalAdvice.actionType &&
      state.mortalAdvice.actionType !== "wait"
        ? state.mortalAdvice
        : null;

    let move;
    if (freshMortal) {
      // Keep why/effect empty so synthesizeExplanation generates pure Mahjong coaching (no model/fallback jargon!)
      move = {
        actionType: freshMortal.actionType,
        tile: freshMortal.tile || undefined,
        tileIndex: freshMortal.tileIndex,
        isTsumoTile: Boolean(freshMortal.isTsumoTile),
      };
    } else if (state.analysis?.topAction && state.analysis.topAction.type !== "wait") {
      const top = state.analysis.topAction;
      move = {
        actionType: top.type,
        tile: top.tile || undefined,
        tileIndex: top.tileIndex,
        isTsumoTile: Boolean(top.isTsumoTile),
      };
    } else {
      return;
    }

    try {
      const planned = store.planAction(matchId, move);
      const elapsedMs = ctx.turnArrivedAt ? Math.max(0, Date.now() - ctx.turnArrivedAt) : cfg.maxLlmWaitMs || 8000;
      store.metrics.patchLastTurn(matchId, { llmDecideMs: elapsedMs });
      ctx.ponderStats.deadlineFallbacks = (ctx.ponderStats.deadlineFallbacks || 0) + 1;
      if (planned.pendingPlan?.actionType === "discard" && planned.pendingPlan?.tile) {
        ctx.pendingWaitingTable = safeDeriveWaitingTable(planned.table, planned.pendingPlan.tile);
        ctx.llmPonderPlan = null;
        triggerDirectPonder(matchId);
      } else if (planned.pendingPlan?.actionType !== "skip") {
        ctx.pendingWaitingTable = null;
        ctx.llmPonderPlan = null;
      }
      broadcast(matchId);
    } catch {}
  }

  function armLlmDeadline(matchId, step) {
    if (step < 0) return;
    // CRITICAL: Do NOT reset an already-running deadline timer for the same step during 60ms browser polls!
    if (ctx.deadlineTimer && ctx.deadlineStep === step) return;
    clearLlmDeadline();
    const state = store.load(matchId);
    if (state.engine !== "llm" || state.mode !== "auto" || state.paused) return;
    const cfg = normalizeLlmConfig(state.llmConfig);
    const waitMs = Number(cfg.maxLlmWaitMs ?? 8000);
    if (!Number.isFinite(waitMs) || waitMs <= 0) return;
    ctx.deadlineStep = step;
    ctx.deadlineTimer = setTimeout(() => fireLlmDeadlineFallback(matchId, step), waitMs);
  }

  const mortalQueues = new Map();

  async function _syncMortalSerial(matchId, { forceReplay = false } = {}) {
    const state = store.load(matchId);
    if (!mortalClient.availability().available) return state;
    const tracker = store.getWsTracker(matchId);
    if (tracker.selfSeat === null) return state;
    const needMortal = state.engine === "mortal" || state.engine === "llm" || mortalSyncedMatches.has(matchId);
    if (!needMortal) return state;

    const events =
      forceReplay || !mortalSyncedMatches.has(matchId)
        ? (() => {
            const all = tracker.getRoundMjaiEvents();
            tracker.drainMjaiEvents();
            return all;
          })()
        : tracker.drainMjaiEvents();
    if (events.length === 0) return state;

    try {
      const res = await mortalClient.react(matchId, {
        playerId: tracker.selfSeat,
        events,
        table: state.table,
        viewport: state.viewport,
      });
      mortalSyncedMatches.add(matchId);
      ctx.lastMortalError = null;
      if (res.action) return store.applyMortalDecision(matchId, res);
    } catch (err) {
      ctx.lastMortalError = err?.message || String(err);
      console.error(`[mortal] react failed: ${ctx.lastMortalError}`);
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
            ctx.lastMortalError = null;
            if (retryRes.action) return store.applyMortalDecision(matchId, retryRes);
          } catch (retryErr) {
            ctx.lastMortalError = retryErr?.message || String(retryErr);
            console.error(`[mortal] replay failed: ${ctx.lastMortalError}`);
          }
        }
      }
    }
    return store.load(matchId);
  }

  function syncMortalIfNeeded(matchId, opts = {}) {
    const prev = mortalQueues.get(matchId) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => _syncMortalSerial(matchId, opts));
    mortalQueues.set(matchId, next);
    return next;
  }

  function buildPayload(matchId = ctx.matchId) {
    const state = store.load(matchId);
    const metrics = store.getMetrics(matchId).summary;
    const journal = store.getJournal(matchId).summary;
    const mortal = mortalClient.availability();
    const wsStatus = state.wsStatus || store.getWsTracker(matchId).getStatus();
    const llmConfig = normalizeLlmConfig(state.llmConfig);
    const directResolved = resolveDirectApiConfig(llmConfig.directApi);
    const awaitingLlmDecision =
      (state.engine || "local") === "llm" &&
      !state.paused &&
      Boolean(wsStatus?.isMyTurn) &&
      !wsStatus?.roundEnded &&
      !(state.pendingPlan?.status === "pending" && state.pendingPlan?.approvedByLlm);

    return {
      state: {
        matchId: state.matchId,
        mode: state.mode,
        paused: state.paused,
        hudEnabled: state.hudEnabled !== false,
        engine: state.engine || "local",
        activeModelName: getActiveModelName(state),
        llmConfig: {
          ...llmConfig,
          reasoningEffort:
            (llmConfig.directApi?.reasoningEffort || directResolved.reasoningEffort || llmConfig.reasoningEffort || "low"),
          directApi: {
            ...llmConfig.directApi,
            enabled: directResolved.enabled,
            provider: directResolved.provider,
            baseUrl: llmConfig.directApi?.baseUrl || (directResolved.ready ? directResolved.baseUrl : ""),
            model: llmConfig.directApi?.model || (directResolved.ready ? directResolved.model : ""),
            reasoningEffort: llmConfig.directApi?.reasoningEffort || directResolved.reasoningEffort || "",
            apiKey: undefined,
            hasApiKey: Boolean(directResolved.apiKey),
            ready: directResolved.ready,
          },
        },
        llmModels: SUPPORTED_LLM_MODELS,
        availableDirectModels: buildAvailableModelsList(state),
        playstylePresets: Object.values(PLAYSTYLE_PRESETS).map(({ id, label }) => ({ id, label })),
        preload: {
          status: ctx.preload.status,
          model: ctx.preload.model,
          effectiveEffort: ctx.preload.effectiveEffort,
          apiKind: ctx.preload.apiKind,
          latencyMs: ctx.preload.latencyMs,
          cachedTokens: ctx.preload.cachedTokens,
          loadedSkills: ctx.preload.loadedSkills,
          availableSkills: ctx.preload.availableSkills,
          playstyle: ctx.preload.playstyle,
          playstyleLabel: ctx.preload.playstyleLabel,
          customInstructions: ctx.preload.customInstructions,
          promptChars: ctx.preload.promptChars,
          at: ctx.preload.at,
          error: ctx.preload.error,
        },
        awaitingLlmDecision,
        directLlmError: ctx.lastDirectError,
        mortalAvailable: mortal.available,
        mortalModel: mortal.modelName,
        mortalError: ctx.lastMortalError || null,
        profile: state.profile,
        table: state.table,
        analysis: state.analysis,
        mortalAdvice: state.mortalAdvice || null,
        latestLearning: state.latestLearning || journal?.latest || null,
        roundSummary: ctx.roundSummaries.get(matchId) || null,
        journal,
        fastPath: state.fastPath,
        pendingPlan: state.pendingPlan,
        warnings: detectObservationWarnings(state.table, state.analysis),
        wsStatus,
        metrics,
        ponderStats: ctx.ponderStats,
        updatedAt: state.updatedAt,
      },
      matches: listSavedMatches(dataDir, store),
      brief: buildAgentBrief(state),
      gameRect: computeGameRect(state.viewport),
    };
  }

  function broadcast(matchId = ctx.matchId) {
    const frame = `data: ${JSON.stringify(buildPayload(matchId))}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function applyAutoOrPonder(matchId) {
    let state = store.load(matchId);
    const wsStatus = state.wsStatus || store.getWsTracker(matchId).getStatus();
    if (
      state.engine !== "llm" ||
      state.mode !== "auto" ||
      state.paused ||
      !wsStatus?.isMyTurn ||
      wsStatus?.roundEnded
    ) {
      return { applied: false, state };
    }
    if (state.pendingPlan?.status === "pending" && state.pendingPlan?.approvedByLlm) {
      return { applied: false, state };
    }

    // 0) Post-call 0ms discard pre-authorized when the LLM called Pon/Chi with q:["tile"]!
    if (ctx.pendingPostCallDiscard && state.analysis?.phase === "discard" && !state.table?.tsumo) {
      const wanted = ctx.pendingPostCallDiscard;
      ctx.pendingPostCallDiscard = null;
      const recs = state.analysis.recommendations || [];
      const best = recs[0] || null;
      const rec = recs.find((r) => r.code === wanted);
      if (rec && (!best || rec.shanten <= best.shanten)) {
        try {
          state = store.planAction(matchId, {
            actionType: "discard",
            tile: rec.code,
            tileIndex: rec.tileIndex,
            isTsumoTile: false,
          });
          ctx.ponderStats.hits++;
          ctx.pendingWaitingTable = safeDeriveWaitingTable(state.table, rec.code);
          store.metrics.patchLastTurn(matchId, { llmDecideMs: 0 });
          return { applied: true, state };
        } catch {}
      }
    }

    const autoMove = pickObviousAutoLlmMove(state, wsStatus);
    if (autoMove) {
      try {
        state = store.planAction(matchId, autoMove);
        ctx.ponderStats.autoFast++;
        const unchanged =
          autoMove.actionType === "skip" ||
          (autoMove.actionType === "discard" && Boolean(autoMove.isTsumoTile));
        if (!unchanged) ctx.llmPonderPlan = null;
        if (autoMove.actionType === "discard" && state.pendingPlan?.tile) {
          ctx.pendingWaitingTable = safeDeriveWaitingTable(state.table, state.pendingPlan.tile);
        } else if (autoMove.actionType !== "skip") {
          ctx.pendingWaitingTable = null;
        }
        store.metrics.patchLastTurn(matchId, { llmDecideMs: 0 });
        return { applied: true, state };
      } catch {}
    }

    if (ctx.llmPonderPlan) {
      const match = matchPonderPlan(ctx.llmPonderPlan, state.table, state.analysis);
      if (match.hit) {
        try {
          const ponderStep = wsStatus.lastStep ?? -1;
          const ponderRoundLabel = state.table?.roundLabel || null;
          const ponderPromptText =
            !match.move.why || !match.move.effect
              ? formatCompactTurnText(state, wsStatus, { includeLocalRef: true, includeMortalRef: false })
              : null;
          state = store.planAction(matchId, match.move);
          ctx.ponderStats.hits++;
          ctx.llmPonderPlan = match.remainingPlan || null;
          if (match.move.actionType === "discard" && state.pendingPlan?.tile) {
            ctx.pendingWaitingTable = safeDeriveWaitingTable(state.table, state.pendingPlan.tile);
          } else {
            ctx.pendingWaitingTable = null;
          }
          store.metrics.patchLastTurn(matchId, { llmDecideMs: 0 });
          if (ponderPromptText && ponderStep >= 0) {
            triggerAsyncCoachCommentary(
              matchId,
              ponderStep,
              ponderPromptText,
              state.pendingPlan?.actionType || match.move.actionType,
              state.pendingPlan?.tile || match.move.tile,
              ponderRoundLabel
            );
          }
          return { applied: true, state };
        } catch {}
      } else {
        ctx.llmPonderPlan = null;
        ctx.ponderStats.misses++;
      }
    }
    return { applied: false, state };
  }

  function triggerDirectPonder(matchId) {
    const state = store.load(matchId);
    const wsStatus = state.wsStatus || store.getWsTracker(matchId).getStatus();
    if (state.engine !== "llm" || state.mode !== "auto" || state.paused || wsStatus?.roundEnded) return;
    const cfg = normalizeLlmConfig(state.llmConfig);
    if (cfg.ponderEnabled === false) return;
    const resolved = resolveDirectApiConfig(cfg.directApi);
    if (!resolved.ready) return;

    const waitingTable = ctx.pendingWaitingTable;
    if (!waitingTable) return;
    if ((waitingTable.riichiPlayers || []).includes("self")) return;
    if ((waitingTable.remainingTiles ?? 50) < 4) return;

    const handKey = computePonderHandKey(waitingTable);
    if (ctx.llmPonderPlan && ctx.llmPonderPlan.handKey === handKey) return;
    if (ctx.lastPonderKey === handKey || ctx.ponderInFlightKey === handKey) return;

    const ponderCtx = buildPonderContext(waitingTable, state.playbook);
    const ponderText = formatCompactPonderText(waitingTable, ponderCtx, wsStatus?.lastStep ?? -1);
    if (!ponderText) return;

    ctx.lastPonderKey = handKey;
    ctx.ponderInFlightKey = handKey;
    const fakeBrief = { phase: "discard", hand: ponderCtx.waitingHand, tsumo: null, avail: [] };

    const compiled = ctx.compiledPrompts || compilePromptsFor(state);
    callDirectLlm(
      fakeBrief,
      {
        ...cfg.directApi,
        reasoningEffort: cfg.directApi?.reasoningEffort || cfg.reasoningEffort || "low",
      },
      { promptText: ponderText, systemPrompt: compiled.ponderPrompt || DIRECT_PONDER_SYSTEM_PROMPT }
    )
      .then(({ decision }) => {
        const rawPlan = {
          ...(decision.nextPlan || {}),
          ...(decision.tile ? { defaultDiscard: decision.tile } : {}),
          category: decision.category,
          why: decision.why,
          effect: decision.effect,
        };
        const saved = normalizePonderPlan(rawPlan, waitingTable);
        if (saved && ctx.pendingWaitingTable && computePonderHandKey(ctx.pendingWaitingTable) === handKey) {
          ctx.llmPonderPlan = saved;
          // If our draw ALREADY arrived while pondering, apply immediately!
          const late = applyAutoOrPonder(matchId);
          if (late.applied) {
            clearLlmDeadline();
            broadcast(matchId);
          }
        }
      })
      .catch(() => {
        // Non-fatal background speculation
      })
      .finally(() => {
        if (ctx.ponderInFlightKey === handKey) ctx.ponderInFlightKey = null;
      });
  }

  function triggerAsyncCoachCommentary(matchId, step, promptText, actionType, tile, roundLabel = null) {
    const state = store.load(matchId);
    const cfg = normalizeLlmConfig(state.llmConfig);
    const resolved = resolveDirectApiConfig(cfg.directApi);
    if (!resolved.ready || step == null || step < 0) return;
    const actDesc = `${actionType}${tile ? " " + tile : ""}`;
    const coachInput = `${promptText}\n本巡已执行动作：${actDesc}`;
    const compiled = ctx.compiledPrompts || compilePromptsFor(state);
    callDirectRawText(
      coachInput,
      {
        ...cfg.directApi,
        reasoningEffort: cfg.directApi?.reasoningEffort || cfg.reasoningEffort || "none",
      },
      { systemPrompt: compiled.coachPrompt || DIRECT_COACH_COMMENTARY_PROMPT }
    )
      .then(({ text }) => {
        const note = parseCoachCommentaryJson(text);
        if (!note.why && !note.effect) return;
        const updated = store.journal.annotateTurn(matchId, step, { ...note, roundLabel });
        if (updated) {
          const st = store.load(matchId);
          st.latestLearning = store.journal.summarize(matchId).latest;
          broadcast(matchId);
        }
      })
      .catch(() => {});
  }

  function triggerRoundEndSummary(matchId) {
    if (ctx.summaryInFlightMatches.has(matchId)) return;
    const state = store.load(matchId);
    const cfg = normalizeLlmConfig(state.llmConfig);
    const resolved = resolveDirectApiConfig(cfg.directApi);
    if (!resolved.ready) return;
    const entries = store.journal.load(matchId);
    if (entries.length < 3) return;

    ctx.summaryInFlightMatches.add(matchId);
    const timeline = entries
      .slice(-20)
      .map(
        (e) =>
          `#${e.turn} ${e.action?.type || ""}${e.action?.tile ? " " + e.action.tile : ""} (${e.category || ""})${e.disagreement ? " [有分歧]" : ""}: ${e.why || ""}`
      )
      .join("\n");
    const scores = state.table?.scores
      ? `终局点数: 自${state.table.scores.self}/下${state.table.scores.right}/对${state.table.scores.across}/上${state.table.scores.left}`
      : "";

    callDirectRawText(
      `${state.table?.roundLabel || "本局"} ${scores}\n${timeline}`,
      {
        ...cfg.directApi,
        reasoningEffort: cfg.directApi?.reasoningEffort || cfg.reasoningEffort || "none",
      },
      { systemPrompt: DIRECT_ROUND_SUMMARY_PROMPT }
    )
      .then(({ text }) => {
        if (text) {
          ctx.roundSummaries.set(matchId, text);
          broadcast(matchId);
        }
      })
      .catch(() => {})
      .finally(() => {
        ctx.summaryInFlightMatches.delete(matchId);
      });
  }

  function triggerDirectLlm(matchId) {
    const state = store.load(matchId);
    const wsStatus = state.wsStatus || store.getWsTracker(matchId).getStatus();
    if (state.engine !== "llm" || state.paused || !wsStatus?.isMyTurn || wsStatus?.roundEnded) return;
    if (state.pendingPlan?.status === "pending" && state.pendingPlan?.approvedByLlm) return;

    const cfg = normalizeLlmConfig(state.llmConfig);
    const resolved = resolveDirectApiConfig(cfg.directApi);
    if (!resolved.ready) return;

    const step = wsStatus.lastStep ?? -1;
    if (ctx.directLlmInFlightStep === step) return;
    ctx.directLlmInFlightStep = step;
    ctx.lastDirectError = null;

    const brief = buildDirectBrief(state, wsStatus);
    // #2: Provide objective mathematical calculator stats (shanten/ukeire/furiten/genbutsu safety)
    //     so zero-reasoning models never miscount waits or miss 100% safe tiles!
    const promptText = formatCompactTurnText(state, wsStatus, {
      includeLocalRef: true,
      includeMortalRef: false,
    });
    // #3: Ultra-fast hot path (~18 output tokens -> ~1.6s), sharing the exact preloaded Skill+Config prefix!
    const compiled = ctx.compiledPrompts || compilePromptsFor(state);
    callDirectLlm(
      brief,
      {
        ...cfg.directApi,
        reasoningEffort: cfg.directApi?.reasoningEffort || cfg.reasoningEffort || "low",
      },
      { promptText, systemPrompt: compiled.fastActionPrompt || DIRECT_FAST_ACTION_PROMPT }
    )
      .then(({ decision, evalMs }) => {
        const latest = store.load(matchId);
        const latestWs = latest.wsStatus || store.getWsTracker(matchId).getStatus();
        if (latest.paused || latestWs?.roundEnded || (latestWs?.lastStep ?? -1) !== step) return;
        // Guard against late reply after 8s Mortal v4 fallback already played this turn!
        if (latest.pendingPlan?.status === "pending" && latest.pendingPlan?.approvedByLlm) return;
        clearLlmDeadline();
        const planned = store.planAction(matchId, {
          actionType: decision.actionType,
          tile: decision.tile,
          tileIndex: decision.tileIndex,
          isTsumoTile: decision.isTsumoTile,
          category: decision.category,
          why: decision.why,
          effect: decision.effect,
        });
        store.metrics.patchLastTurn(matchId, { llmDecideMs: evalMs });
        if (planned.pendingPlan?.actionType === "discard" && planned.pendingPlan?.tile) {
          const wt = safeDeriveWaitingTable(planned.table, planned.pendingPlan.tile);
          ctx.pendingWaitingTable = wt;
          ctx.pendingPostCallDiscard = null;
          if (decision.nextPlan && wt) {
            ctx.llmPonderPlan = normalizePonderPlan(decision.nextPlan, wt);
          } else {
            ctx.llmPonderPlan = null;
            triggerDirectPonder(matchId);
          }
        } else if (["pon", "chi"].includes(planned.pendingPlan?.actionType)) {
          const postQ = decision.nextPlan?.discardQueue;
          ctx.pendingPostCallDiscard = Array.isArray(postQ) && postQ.length > 0 ? String(postQ[0]).trim() : null;
          ctx.llmPonderPlan = null;
          ctx.pendingWaitingTable = null;
        } else if (planned.pendingPlan?.actionType !== "skip") {
          ctx.pendingPostCallDiscard = null;
        }
        broadcast(matchId);
        // Fire non-blocking background coach commentary during opponents' 3.6s turns!
        if (!decision.why || !decision.effect) {
          triggerAsyncCoachCommentary(
            matchId,
            step,
            promptText,
            planned.pendingPlan?.actionType || decision.actionType,
            planned.pendingPlan?.tile || decision.tile,
            planned.table?.roundLabel || null
          );
        }
      })
      .catch((err) => {
        ctx.lastDirectError = err instanceof Error ? err.message : String(err);
        broadcast(matchId);
      })
      .finally(() => {
        if (ctx.directLlmInFlightStep === step) ctx.directLlmInFlightStep = null;
      });
  }

  const server = createServer(async (req, res) => {
    const matchId = ctx.matchId;
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const urlPath = urlObj.pathname;
    const sendJson = (status, data, extraHeaders = {}) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
      res.end(JSON.stringify(data));
    };

    try {
      const host = `127.0.0.1:${server.address().port}`;
      res.setHeader("Cache-Control", "no-store");

      // 1) Authenticated local WebSocket bridge for embedded Majsoul page
      if (urlPath === "/api/ws-bridge") {
        const origin = req.headers.origin || "";
        if (req.headers.host !== host || !ALLOWED_WEB_ORIGINS.has(origin)) {
          return sendJson(403, { error: "仅接受受信任雀魂页面的本地桥接请求" });
        }
        const corsHeaders = {
          "Access-Control-Allow-Origin": origin,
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
        if (req.method !== "POST") return sendJson(405, { error: "Method Not Allowed" }, corsHeaders);
        if (!tokenMatches(req.headers["x-majsoul-bridge-token"], bridgeToken)) {
          return sendJson(403, { error: "桥接鉴权令牌无效" }, corsHeaders);
        }

        const body = await readJsonBody(req);
        const wsFrames = Array.isArray(body.wsFrames) ? body.wsFrames : [];
        let state = store.load(matchId);
        let wsStatus = state.wsStatus || store.getWsTracker(matchId).getStatus();

        if (wsFrames.length > 0) {
          const updateArrivedAt = Date.now();
          let effectiveFrames = wsFrames;
          if (body.resetWsTracker) {
            mortalSyncedMatches.delete(matchId);
            // If browser's historyRing evicted ActionNewRound, fall back to server-retained currentRoundFrames!
            const hasNewRoundInBatch = wsFrames.some((f) => {
              const b64 = typeof f === "string" ? f : f?.b64;
              if (!b64) return false;
              try {
                return decodeWsFrameBatch(b64).some((a) => a.actionName === "ActionNewRound");
              } catch {
                return false;
              }
            });
            if (!hasNewRoundInBatch && ctx.currentRoundFrames.length > 0) {
              effectiveFrames = [...ctx.currentRoundFrames, ...wsFrames];
            }
          }
          trackRoundFrames(effectiveFrames);
          state = store.updateTable(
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
              onPrecomputeDone: () => broadcast(matchId),
            }
          );
          wsStatus = state.wsStatus || wsStatus;
          if (!wsStatus?.noOp) {
            if (wsStatus?.roundEnded) {
              clearLlmDeadline();
              ctx.llmPonderPlan = null;
              ctx.pendingWaitingTable = null;
              ctx.turnArrivedAt = 0;
              ctx.directLlmInFlightStep = null;
              triggerRoundEndSummary(matchId);
            } else if (wsStatus?.isMyTurn) {
              clearLlmDeadline();
              ctx.turnArrivedAt = updateArrivedAt;
            }
            if (body.resetWsTracker) {
              mortalSyncedMatches.delete(matchId);
            }
            state = await syncMortalIfNeeded(matchId, { forceReplay: Boolean(body.resetWsTracker) });
            const autoRes = applyAutoOrPonder(matchId);
            if (autoRes.applied) {
              state = autoRes.state;
              if (!ctx.llmPonderPlan && ctx.pendingWaitingTable) {
                triggerDirectPonder(matchId);
              }
            }
            broadcast(matchId);
            if (wsStatus?.isMyTurn && !wsStatus?.roundEnded && !autoRes.applied) {
              armLlmDeadline(matchId, wsStatus.lastStep ?? -1);
              triggerDirectLlm(matchId);
            }
          }
        } else if (body.requestCurrentPlan) {
          if (state.engine === "mortal") {
            state = await syncMortalIfNeeded(matchId, { forceReplay: !mortalSyncedMatches.has(matchId) });
            broadcast(matchId);
          } else if (state.engine === "llm" && wsStatus?.isMyTurn && !wsStatus?.roundEnded) {
            const autoRes = applyAutoOrPonder(matchId);
            if (autoRes.applied) {
              state = autoRes.state;
              broadcast(matchId);
            } else {
              armLlmDeadline(matchId, wsStatus.lastStep ?? -1);
              triggerDirectLlm(matchId);
            }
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
        const baseAnimDelay = needsBtnAnim ? 950 : isOpeningDealTurn ? 5500 : isTsumogiriPlan ? 780 : 450;
        const elapsed = ctx.turnArrivedAt ? Math.max(0, Date.now() - ctx.turnArrivedAt) : 0;
        const animDelayMs = canActNow ? Math.max(0, baseAnimDelay - elapsed) : baseAnimDelay;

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
            hud: buildHudPayload(state),
          },
          corsHeaders
        );
      }

      // 2) Strict same-host guard for local desktop console APIs
      if (req.headers.host !== host) {
        return sendJson(403, { error: "仅接受本机控制台请求" });
      }

      if (req.method === "GET" && urlPath === "/api/state") {
        return sendJson(200, buildPayload(matchId));
      }

      if (req.method === "GET" && urlPath === "/api/matches") {
        return sendJson(200, { activeMatchId: matchId, matches: listSavedMatches(dataDir, store) });
      }

      if (req.method === "GET" && urlPath.startsWith("/api/matches/") && urlPath.endsWith("/history")) {
        const targetId = sanitizeMatchId(decodeURIComponent(urlPath.slice("/api/matches/".length, -"/history".length)));
        return sendJson(200, {
          matchId: targetId,
          journal: store.journal.summarize(targetId),
          metrics: store.metrics.summarize(targetId),
        });
      }

      if (req.method === "GET" && urlPath === "/api/journal/export") {
        const exportId = sanitizeMatchId(urlObj.searchParams.get("matchId") || matchId);
        const jsonl = store.journal.exportJsonl(exportId);
        res.writeHead(200, {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Content-Disposition": `attachment; filename="${exportId}.journal.jsonl"`,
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
        res.write(`data: ${JSON.stringify(buildPayload(matchId))}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (req.method === "POST") {
        const body = await readJsonBody(req);
        if (urlPath === "/api/mode") {
          store.setMode(matchId, body);
          const updated = store.load(matchId);
          const curWs = updated.wsStatus || store.getWsTracker(matchId).getStatus();
          if (body.llmConfig || body.engine === "llm") {
            // Recompile Skills + Playstyle + Custom Rules and auto-preload/warmup the selected model!
            triggerModelPreload(matchId);
          }
          if (updated.engine === "mortal") {
            await syncMortalIfNeeded(matchId, { forceReplay: !mortalSyncedMatches.has(matchId) });
          } else if (updated.engine === "llm" && curWs?.isMyTurn && !curWs?.roundEnded) {
            const autoRes = applyAutoOrPonder(matchId);
            if (!autoRes.applied) {
              armLlmDeadline(matchId, curWs.lastStep ?? -1);
              triggerDirectLlm(matchId);
            }
          }
          broadcast(matchId);
          return sendJson(200, buildPayload(matchId));
        }
        if (urlPath === "/api/model/preload") {
          const preload = await triggerModelPreload(matchId, { force: true });
          return sendJson(200, { ok: preload.status === "ready", preload, ...buildPayload(matchId) });
        }
        if (urlPath === "/api/match/select") {
          const prev = store.load(ctx.matchId);
          const nextId = sanitizeMatchId(body.matchId || `match-${Date.now()}`);
          if (nextId !== ctx.matchId) {
            ctx.matchId = nextId;
            resetRuntime();
            const loaded = store.load(nextId);
            // Preserve current mode/engine/hud/llmConfig (including in-memory directApi key!) on new match
            if (!loaded.table) {
              store.setMode(nextId, {
                mode: prev.mode,
                hudEnabled: prev.hudEnabled,
                engine: prev.engine,
                profile: prev.profile,
                llmConfig: prev.llmConfig,
              });
              // Seamlessly inherit the active round from server-retained frames if mid-game!
              if (ctx.currentRoundFrames.length > 0) {
                store.updateTable(
                  nextId,
                  { wsFrames: ctx.currentRoundFrames, resetWsTracker: true },
                  { skipWaitMetrics: true }
                );
              }
            }
          }
          broadcast(ctx.matchId);
          return sendJson(200, buildPayload(ctx.matchId));
        }
        if (urlPath === "/api/reset") {
          mortalSyncedMatches.delete(matchId);
          resetRuntime();
          store.resetMatch(matchId);
          broadcast(matchId);
          return sendJson(200, buildPayload(matchId));
        }
        if (urlPath === "/api/journal/clear") {
          store.clearJournal(matchId);
          broadcast(matchId);
          return sendJson(200, buildPayload(matchId));
        }
        if (urlPath === "/api/metrics/clear") {
          store.clearMetrics(matchId);
          broadcast(matchId);
          return sendJson(200, buildPayload(matchId));
        }
        if (urlPath === "/api/direct-api/probe") {
          const cfg = resolveDirectApiConfig(body || {});
          const t0 = performance.now();
          if (cfg.provider === "openai") {
            const headers = {};
            if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
            const probeRes = await fetch(`${cfg.baseUrl}/models`, { headers });
            const json = await probeRes.json().catch(() => ({}));
            if (!probeRes.ok) {
              return sendJson(400, { error: json?.error?.message || `HTTP ${probeRes.status}` });
            }
            const models = (json.data || []).map((x) => x.id).filter(Boolean);
            ctx.probedModels = models;
            broadcast(matchId);
            return sendJson(200, {
              ok: true,
              latencyMs: Math.round(performance.now() - t0),
              models,
            });
          }
          // Gemini REST probe
          const headers = {};
          if (cfg.apiKey) headers["x-goog-api-key"] = cfg.apiKey;
          const probeRes = await fetch(`${cfg.baseUrl}/models`, { headers });
          const json = await probeRes.json().catch(() => ({}));
          if (!probeRes.ok) {
            return sendJson(400, { error: json?.error?.message || `HTTP ${probeRes.status}` });
          }
          const models = (json.models || [])
            .map((m) => String(m.name || "").replace(/^models\//, ""))
            .filter(Boolean);
          ctx.probedModels = models;
          broadcast(matchId);
          return sendJson(200, {
            ok: true,
            latencyMs: Math.round(performance.now() - t0),
            models,
          });
        }
        return sendJson(404, { error: `Unknown route: POST ${urlPath}` });
      }

      // 3) Static frontend assets (`desktop/renderer/`)
      if (req.method === "GET") {
        const relPath = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
        const safePath = resolve(staticDir, relPath);
        if (!safePath.startsWith(resolve(staticDir)) || !existsSync(safePath)) {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
        const mime = MIME_TYPES[extname(safePath)] || "application/octet-stream";
        res.writeHead(200, { "Content-Type": mime });
        res.end(readFileSync(safePath));
        return;
      }

      sendJson(405, { error: "Method Not Allowed" });
    } catch (err) {
      sendJson(400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolveListen);
  });

  const actualPort = server.address().port;
  const url = `http://127.0.0.1:${actualPort}/`;
  const bridgeUrl = `${url}api/ws-bridge`;

  // Automatically preload Skills + Playstyle + Warmup KV Cache & populate model dropdown on startup!
  if (autoPreloadOnStart) {
    probeAvailableModelsSilent(ctx.matchId).catch(() => {});
    triggerModelPreload(ctx.matchId).catch(() => {});
  }

  return {
    server,
    store,
    mortalClient,
    port: actualPort,
    url,
    bridgeUrl,
    bridgeToken,
    triggerModelPreload,
    getAutoLoopScript: () =>
      buildBrowserAutoLoopScript({
        bridgeUrl,
        bridgeToken,
        pollIntervalMs: 60,
        actionDelayMs: 450,
        buttonDelayMs: 950,
        retryAfterMs: 1500,
        maxRetriesPerStep: 6,
        autoStart: true,
        kickoffCurrentPlan: false,
      }),
    async close() {
      clearLlmDeadline();
      for (const res of sseClients) {
        try {
          res.end();
        } catch {}
      }
      sseClients.clear();
      mortalClient.close();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

// Allow running standalone via `node src/server/app-server.mjs`
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.MAJSOUL_PORT || 14720);
  const srv = await startDesktopServer({ port });
  console.log(`Majsoul AI Desktop Server listening at ${srv.url}`);
  process.once("SIGINT", async () => {
    await srv.close();
    process.exit(0);
  });
}
