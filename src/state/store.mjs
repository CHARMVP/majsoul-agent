/**
 * Core durable match state store for Mahjong Soul (雀魂).
 *
 * Keyed by durable `matchId` (never by transient Canvas `instanceId`).
 * Handles observation normalization, silent waiting-phase precomputation,
 * Top-3 Agent decision brief generation, and auto/suggest plan guardrails.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { evaluateTable } from "../mahjong/shanten.mjs";
import { doraIndicatorsToTiles } from "../mahjong/tiles.mjs";
import { STRATEGY_PROFILES } from "../mahjong/yaku.mjs";
import { DEFAULT_VIEWPORT, computeGameRect } from "../computer-use/layout.mjs";
import { buildActionPlan } from "../computer-use/planner.mjs";
import {
  buildNextFastMoves,
  buildTurnPlaybook,
  cachedDrawAnalysis,
  computePlaybookFingerprint,
  lookupDrawDecision,
} from "../policy/precompute.mjs";
import { MetricsStore } from "./metrics.mjs";
import { JournalStore, synthesizeExplanation } from "./journal.mjs";
import { LiqiTableTracker } from "../protocol/liqi.mjs";
import { DEFAULT_LLM_CONFIG, normalizeLlmConfig } from "../policy/llm-subagent.mjs";
import { resolveDirectApiConfig, sanitizeDirectApiForDisk } from "../policy/direct-llm.mjs";
import { resolveTileSlot } from "../policy/compact-brief.mjs";

export const AGENT_MODES = ["suggest", "auto"];
export const DECISION_ENGINES = ["local", "mortal", "llm"];
export const ACTION_BUTTONS = ["chi", "pon", "kan", "riichi", "tsumo", "ron", "skip"];

export function sanitizeMatchId(matchId) {
  const raw = typeof matchId === "string" ? matchId.trim() : "";
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  return safe || "default";
}

export function normalizeTablePayload(raw = {}, previous = {}) {
  const base =
    raw.roundLabel !== undefined && raw.roundLabel !== previous.roundLabel ? {} : previous || {};
  const newTurn = ["hand", "tsumo", "lastDiscard"].some((k) => Object.hasOwn(raw, k));
  const actions = raw.availableActions ?? (newTurn ? [] : base.availableActions ?? []);
  if (
    !Array.isArray(actions) ||
    actions.some((a) => !ACTION_BUTTONS.includes(a)) ||
    new Set(actions).size !== actions.length
  ) {
    throw new Error("可用按钮列表无效");
  }

  const riichi = raw.riichiPlayers ?? base.riichiPlayers ?? [];
  if (
    !Array.isArray(riichi) ||
    riichi.some((s) => !["self", "right", "across", "left"].includes(s))
  ) {
    throw new Error("立直座位无效");
  }

  const prevDiscards = base.discards || { self: [], right: [], across: [], left: [] };
  const prevMelds = base.melds || { self: [], right: [], across: [], left: [] };
  const prevScores = base.scores || { self: 25000, right: 25000, across: 25000, left: 25000 };

  const discards = {
    self: raw.discards?.self ?? prevDiscards.self ?? [],
    right: raw.discards?.right ?? prevDiscards.right ?? [],
    across: raw.discards?.across ?? prevDiscards.across ?? [],
    left: raw.discards?.left ?? prevDiscards.left ?? [],
  };

  // Automatically record tiles discarded by any seat AFTER opponent(s) declared Riichi (100% safe furiten genbutsu)
  const opponentRiichi = riichi.filter((s) => s !== "self");
  const prevOppRiichi = (base.riichiPlayers || []).filter((s) => s !== "self");
  const safeSet = new Set(
    opponentRiichi.length > 0 ? [...(base.postRiichiSafeTiles || []), ...(raw.postRiichiSafeTiles || [])] : []
  );
  if (opponentRiichi.length > 0 && prevOppRiichi.length === opponentRiichi.length) {
    for (const seat of ["self", "right", "across", "left"]) {
      const oldLen = (prevDiscards[seat] || []).length;
      const curList = discards[seat] || [];
      if (curList.length > oldLen) {
        for (const t of curList.slice(oldLen)) safeSet.add(t);
      }
    }
  }

  return {
    roundLabel: raw.roundLabel ?? base.roundLabel ?? "东1局",
    roundWind: raw.roundWind ?? base.roundWind ?? "E",
    seatWind: raw.seatWind ?? base.seatWind ?? "E",
    honba: Number.isFinite(raw.honba) ? raw.honba : (base.honba ?? 0),
    riichiSticks: Number.isFinite(raw.riichiSticks) ? raw.riichiSticks : (base.riichiSticks ?? 0),
    remainingTiles: Number.isFinite(raw.remainingTiles)
      ? raw.remainingTiles
      : (base.remainingTiles ?? 70),
    doraIndicators: raw.doraIndicators ?? base.doraIndicators ?? [],
    hand: raw.hand ?? base.hand ?? [],
    tsumo: newTurn ? (raw.tsumo ?? null) : (base.tsumo ?? null),
    lastDiscard: newTurn ? (raw.lastDiscard ?? null) : (base.lastDiscard ?? null),
    riichiPlayers: riichi,
    postRiichiSafeTiles: [...safeSet],
    availableActions: actions,
    callCombinations: raw.callCombinations ?? (newTurn ? {} : base.callCombinations ?? {}),
    scores: { ...prevScores, ...(raw.scores || {}) },
    discards,
    melds: {
      self: raw.melds?.self ?? prevMelds.self ?? [],
      right: raw.melds?.right ?? prevMelds.right ?? [],
      across: raw.melds?.across ?? prevMelds.across ?? [],
      left: raw.melds?.left ?? prevMelds.left ?? [],
    },
  };
}

/**
 * Cross-checks an observed table against Majsoul UI invariants to catch vision misreads early
 * (e.g., auto-sort order violation or mathematical tenpai without a visible Riichi button).
 */
export function detectObservationWarnings(table, analysis) {
  if (!table || !analysis) return [];
  const warnings = [];
  const slots = analysis.handSlots || [];

  for (let i = 1; i < slots.length; i++) {
    if (slots[i].id < slots[i - 1].id) {
      warnings.push(
        `手牌第 ${i + 1} 张(${slots[i].code}) 小于前一张(${slots[i - 1].code})：若雀魂开启了自动理牌，可能读错牌面，请复核截图`
      );
      break;
    }
  }

  // Catch classic 6p<->8p misread: hand calculates as closed Tenpai on 14-tile turn, yet no Riichi button observed
  const selfEligibleForRiichi =
    analysis.phase === "discard" &&
    analysis.openMelds === 0 &&
    !(table.riichiPlayers || []).includes("self") &&
    (table.scores?.self ?? 25000) >= 1000 &&
    (table.remainingTiles ?? 70) >= 4;

  if (selfEligibleForRiichi && !(table.availableActions || []).includes("riichi")) {
    const tenpaiCut = (analysis.recommendations || []).find((r) => r.shanten === 0);
    if (tenpaiCut) {
      warnings.push(
        `数学计算切 ${tenpaiCut.label}(${tenpaiCut.code}) 后已听牌，但未观测到【立直】按钮！极可能读错某张手牌（常见筒/索混淆如 6p↔8p），请重新核对画面`
      );
    }
  }

  return warnings;
}

/**
 * Compact structured summary returned to the host Agent to assist high-level decisions.
 */
export function buildAgentBrief(state) {
  if (!state.table || !state.analysis) {
    return { matchId: state.matchId, ready: false, mode: state.mode, paused: state.paused, warnings: [] };
  }
  const { table, analysis } = state;
  return {
    matchId: state.matchId,
    ready: true,
    mode: state.mode,
    paused: state.paused,
    engine: state.engine || "local",
    llmConfig: normalizeLlmConfig(state.llmConfig),
    profile: state.profile,
    mortalAdvice: state.mortalAdvice || null,
    roundLabel: table.roundLabel,
    remainingTiles: table.remainingTiles,
    doraIndicators: table.doraIndicators,
    doraTiles: doraIndicatorsToTiles(table.doraIndicators),
    scores: table.scores,
    hand: analysis.handSlots.map((t) => t.code),
    tsumo: table.tsumo,
    lastDiscard: table.lastDiscard,
    riichiPlayers: table.riichiPlayers,
    postRiichiSafeTiles: table.postRiichiSafeTiles || [],
    availableActions: table.availableActions,
    phase: analysis.phase,
    posture: analysis.posture,
    shanten: analysis.currentShanten.shanten,
    topAction: analysis.topAction,
    fastPath: state.fastPath,
    callAdvice: analysis.callAdvice,
    warnings: detectObservationWarnings(table, analysis),
    candidates: analysis.recommendations.slice(0, 3).map((r) => ({
      tile: r.code,
      label: r.label,
      tileIndex: r.tileIndex,
      isTsumoTile: r.isTsumoTile,
      shanten: r.shanten,
      ukeireCount: r.ukeireCount,
      expectedPoints: r.value.expectedPoints,
      tier: r.value.tier,
      routes: r.value.routes.slice(0, 2).map((x) => x.name),
      safetyScore: r.safety.score,
      safetyReason: r.safety.reasons[0] || "",
      canRiichi: r.canRiichi,
      isFuriten: r.isFuriten,
      score: r.score,
    })),
  };
}

export function createInitialMatchState(matchId = "default") {
  return {
    matchId: sanitizeMatchId(matchId),
    mode: "auto", // auto | suggest
    paused: false,
    hudEnabled: true,
    engine: "local", // local | mortal | llm
    llmConfig: { ...DEFAULT_LLM_CONFIG },
    profile: "balanced", // balanced | big-hand | max-score
    viewport: { ...DEFAULT_VIEWPORT },
    table: null,
    analysis: null,
    mortalAdvice: null,
    latestLearning: null,
    playbook: null,
    fastPath: null,
    pendingPlan: null,
    updatedAt: new Date().toISOString(),
  };
}

export class MatchStore {
  constructor(baseDir) {
    if (!baseDir) throw new Error("缺少会话存储目录");
    this.baseDir = baseDir;
    this.cache = new Map();
    this.trackers = new Map();
    this.metrics = new MetricsStore(baseDir);
    this.journal = new JournalStore(baseDir);
    mkdirSync(this.baseDir, { recursive: true });
  }

  getJournal(matchId = "default") {
    const id = sanitizeMatchId(matchId);
    return {
      summary: this.journal.summarize(id),
      logPath: this.journal.filePathFor(id),
    };
  }

  clearJournal(matchId = "default") {
    const id = sanitizeMatchId(matchId);
    this.journal.clear(id);
    const cur = this.load(id);
    cur.latestLearning = null;
    this.save(cur);
    return this.getJournal(id);
  }

  getWsTracker(matchId = "default") {
    const id = sanitizeMatchId(matchId);
    let tracker = this.trackers.get(id);
    if (!tracker) {
      tracker = new LiqiTableTracker();
      this.trackers.set(id, tracker);
    }
    return tracker;
  }

  getMetrics(matchId = "default") {
    const id = sanitizeMatchId(matchId);
    return {
      summary: this.metrics.summarize(id),
      logPath: this.metrics.filePathFor(id),
    };
  }

  clearMetrics(matchId = "default") {
    const id = sanitizeMatchId(matchId);
    this.metrics.clear(id);
    return this.getMetrics(id);
  }

  filePathFor(matchId) {
    return join(this.baseDir, `${sanitizeMatchId(matchId)}.json`);
  }

  load(matchId = "default") {
    const id = sanitizeMatchId(matchId);
    if (this.cache.has(id)) return this.cache.get(id);

    const filePath = this.filePathFor(id);
    if (existsSync(filePath)) {
      const raw = JSON.parse(readFileSync(filePath, "utf-8"));
      const mode = raw.mode === "suggest" || raw.mode === "advisor" ? "suggest" : "auto";
      const engine = DECISION_ENGINES.includes(raw.engine) ? raw.engine : "local";
      const profileKey = raw.profile || raw.policy?.profile || "balanced";
      const profile = Object.hasOwn(STRATEGY_PROFILES, profileKey) ? profileKey : "balanced";
      const viewport = { ...DEFAULT_VIEWPORT, ...(raw.viewport || {}) };
      computeGameRect(viewport);
      const table = raw.table ? normalizeTablePayload(raw.table) : null;
      const analysis = table ? evaluateTable(table, { profile }) : null;

      const restored = {
        matchId: id,
        mode,
        paused: Boolean(raw.paused),
        hudEnabled: raw.hudEnabled !== false,
        engine,
        llmConfig: normalizeLlmConfig(raw.llmConfig),
        profile,
        viewport,
        table,
        analysis,
        mortalAdvice: null,
        latestLearning: this.journal.summarize(id).latest,
        playbook: null,
        fastPath: null,
        pendingPlan: null,
        updatedAt: raw.updatedAt || new Date().toISOString(),
      };
      this.cache.set(id, restored);
      return restored;
    }

    const prefs = this._loadPrefs();
    const initial = {
      ...createInitialMatchState(id),
      ...(prefs.mode && AGENT_MODES.includes(prefs.mode) ? { mode: prefs.mode } : {}),
      ...(typeof prefs.hudEnabled === "boolean" ? { hudEnabled: prefs.hudEnabled } : {}),
      ...(prefs.engine && DECISION_ENGINES.includes(prefs.engine) ? { engine: prefs.engine } : {}),
      ...(prefs.profile && Object.hasOwn(STRATEGY_PROFILES, prefs.profile) ? { profile: prefs.profile } : {}),
    };
    this.save(initial);
    return initial;
  }

  _prefsPath() {
    return join(this.baseDir, "_prefs.json");
  }

  _loadPrefs() {
    try {
      const p = this._prefsPath();
      if (existsSync(p)) return JSON.parse(readFileSync(p, "utf-8")) || {};
    } catch {}
    return {};
  }

  _savePrefs(patch = {}) {
    try {
      const next = { ...this._loadPrefs(), ...patch };
      writeFileSync(this._prefsPath(), JSON.stringify(next, null, 2), "utf-8");
    } catch {}
  }

  save(state) {
    const id = sanitizeMatchId(state.matchId);
    state.matchId = id;
    state.updatedAt = new Date().toISOString();
    const filePath = this.filePathFor(id);
    const temp = `${filePath}.${randomUUID()}.tmp`;
    try {
      const { analysis, mortalAdvice, latestLearning, playbook, fastPath, pendingPlan, wsStatus, ...durable } = state;
      if (durable.llmConfig?.directApi) {
        durable.llmConfig = {
          ...durable.llmConfig,
          directApi: sanitizeDirectApiForDisk(durable.llmConfig.directApi),
        };
      }
      writeFileSync(temp, JSON.stringify(durable), "utf-8");
      renameSync(temp, filePath);
    } finally {
      rmSync(temp, { force: true });
    }
    this.cache.set(id, state);
    return state;
  }

  updateTable(matchId, payload, options = {}) {
    const id = sanitizeMatchId(matchId);
    const updateArrivedAt = options.updateArrivedAt ?? Date.now();
    const state = { ...this.load(id) };

    let effectivePayload = payload || {};
    let wsStatus = null;
    let wsTimingsPatch = {};

    if (payload?.resetWsTracker) {
      this.getWsTracker(id).reset();
    }
    if (Array.isArray(payload?.wsFrames)) {
      const wsStart = performance.now();
      const tracker = this.getWsTracker(id);
      const decodedActions = tracker.ingestBase64Frames(payload.wsFrames);
      const wsTable = tracker.toTablePayload();
      const wsParseMs = Number((performance.now() - wsStart).toFixed(2));
      wsStatus = { ...tracker.getStatus(), decodedActions, wsParseMs };
      if (!wsTable) {
        state.wsStatus = wsStatus;
        return state;
      }
      // Non-game WS frames (e.g. emojis/stickers NotifyGameBroadcast, connection notices, chat) produce
      // decodedActions.length === 0; never wipe mortalAdvice or pendingPlan on a no-op frame!
      if (decodedActions.length === 0 && !payload?.resetWsTracker && state.table && state.analysis) {
        state.wsStatus = { ...wsStatus, noOp: true };
        return state;
      }
      effectivePayload = { ...wsTable, ...(payload.roundLabel ? { roundLabel: payload.roundLabel } : {}) };
      wsTimingsPatch = {
        visionParseMs: wsParseMs,
        captureMs: payload?.timings?.captureMs ?? 0,
      };
    }

    const engineStart = performance.now();
    const table = normalizeTablePayload(effectivePayload, state.table || {});
    const profile = state.profile;

    const cached = cachedDrawAnalysis(state.playbook, table, profile);
    const lookup =
      table.tsumo && state.playbook
        ? lookupDrawDecision(state.playbook, {
            drawnTile: table.tsumo,
            tableState: table,
            profile,
            viewport: state.viewport,
          })
        : null;

    if (
      !cached &&
      state.playbook &&
      state.playbook.fingerprint !== computePlaybookFingerprint(table, profile)
    ) {
      state.playbook = null;
    }

    const prevRoundLabel = state.table?.roundLabel || null;
    const analysis = cached ?? evaluateTable(table, { profile });
    state.table = table;
    state.analysis = analysis;
    state.mortalAdvice = null;
    state.pendingPlan = null;
    if (prevRoundLabel && table.roundLabel && prevRoundLabel !== table.roundLabel) {
      state.latestLearning = null;
    }
    state.fastPath = lookup?.hit
      ? {
          fastPath: lookup.fastPath,
          skipLlm: lookup.skipLlm,
          actionType: lookup.actionType,
          tile: lookup.tile,
          reason: lookup.reason,
        }
      : null;

    // In auto mode (and not paused / not waiting on LLM Agent), automatically build click coordinates
    if (
      state.mode === "auto" &&
      !state.paused &&
      state.engine !== "llm" &&
      !wsStatus?.roundEnded &&
      analysis.topAction &&
      analysis.topAction.type !== "wait"
    ) {
      state.pendingPlan =
        lookup?.hit && lookup.plan
          ? { ...lookup.plan, autoGenerated: true }
          : {
              ...buildActionPlan({
                actionType: analysis.topAction.type,
                tile: analysis.topAction.tile,
                tileIndex: analysis.topAction.tileIndex,
                isTsumoTile: analysis.topAction.isTsumoTile,
                tableState: table,
                viewport: state.viewport,
              }),
              autoGenerated: true,
            };
    }

    const engineMs = Number((performance.now() - engineStart).toFixed(2));

    // Determine next-turn precomputation job (skip on winning ron/tsumo turns or ended rounds)
    let precomputeJob = null;
    const isWinTurn = wsStatus?.roundEnded || ["ron", "tsumo"].includes(analysis.topAction?.type);
    if (!isWinTurn && analysis.phase === "waiting") {
      precomputeJob = () => buildTurnPlaybook(table, { profile });
    } else if (!isWinTurn && analysis.phase === "discard") {
      const warmTile =
        options.executedTile ||
        payload?.executedTile ||
        (state.pendingPlan && ["discard", "riichi"].includes(state.pendingPlan.actionType)
          ? state.pendingPlan.tile
          : null);
      if (warmTile) {
        const isRiichiPlan = state.pendingPlan?.actionType === "riichi";
        const nextTable = isRiichiPlan
          ? { ...table, riichiPlayers: [...new Set([...table.riichiPlayers, "self"])] }
          : table;
        precomputeJob = () => buildTurnPlaybook(nextTable, { profile, assumedDiscard: warmTile });
      }
    }

    let precomputeMs = null;
    if (precomputeJob && !options.asyncPrecompute) {
      try {
        const t0 = performance.now();
        state.playbook = precomputeJob();
        precomputeMs = Number((performance.now() - t0).toFixed(2));
      } catch {
        // Keep existing playbook untouched if simulation fails
      }
    }

    state.wsStatus = wsStatus;
    const shouldLogMetrics = !wsStatus || wsStatus.isMyTurn || !options.skipWaitMetrics;
    // Only log an immediate local-engine journal entry in 'local' mode; in 'mortal'/'llm' modes,
    // wait for Mortal or Agent (planAction) so rule-engine guesses never masquerade as Agent decisions!
    if (
      (state.engine || "local") === "local" &&
      shouldLogMetrics &&
      analysis.topAction &&
      analysis.topAction.type !== "wait" &&
      !wsStatus?.roundEnded
    ) {
      state.latestLearning = this.journal.record(id, {
        step: wsStatus?.lastStep ?? null,
        roundLabel: table.roundLabel,
        remainingTiles: table.remainingTiles,
        engine: "local",
        action: {
          type: state.pendingPlan?.actionType || analysis.topAction.type,
          tile: state.pendingPlan?.tile || analysis.topAction.tile || null,
          isTsumoTile: Boolean(state.pendingPlan?.isTsumoTile ?? analysis.topAction.isTsumoTile),
        },
        ...synthesizeExplanation({
          engine: "local",
          actionType: state.pendingPlan?.actionType || analysis.topAction.type,
          tile: state.pendingPlan?.tile || analysis.topAction.tile || null,
          table,
          analysis,
          mortalAdvice: state.mortalAdvice,
        }),
      });
    }
    const saved = this.save(state);
    if (shouldLogMetrics) {
      const timings = { ...wsTimingsPatch, ...(options.timings || payload?.timings || {}) };
      if (wsTimingsPatch.visionParseMs !== undefined && payload?.timings?.visionParseMs === undefined) {
        timings.visionParseMs = wsTimingsPatch.visionParseMs;
      }
      this.metrics.recordTurn(id, {
        updateArrivedAt,
        roundLabel: table.roundLabel,
        phase: analysis.phase,
        actionType: state.pendingPlan?.actionType || analysis.topAction?.type || null,
        tile: state.pendingPlan?.tile || analysis.topAction?.tile || null,
        cacheHit: Boolean(cached || lookup?.hit),
        fastPath: state.fastPath?.fastPath || null,
        skipLlm: Boolean(state.fastPath?.skipLlm),
        speculativeParallel: Boolean(timings.speculativeParallel),
        engineMs,
        precomputeMs,
        oppWaitMs: timings.oppWaitMs,
        captureMs: timings.captureMs,
        visionParseMs: timings.visionParseMs,
        llmDecideMs: timings.llmDecideMs,
        canvasSyncMs: timings.canvasSyncMs,
        gameActMs: timings.gameActMs,
        prevGameActMs: timings.prevGameActMs,
        prevActStartedAt: timings.prevActStartedAt,
        prevActEndedAt: timings.prevActEndedAt,
        captureStartedAt: timings.captureStartedAt,
        captureEndedAt: timings.captureEndedAt,
      });
    }

    if (precomputeJob && options.asyncPrecompute) {
      const expectedUpdatedAt = saved.updatedAt;
      setImmediate(() => {
        try {
          const cur = this.load(id);
          if (cur.updatedAt !== expectedUpdatedAt) return;
          const t0 = performance.now();
          cur.playbook = precomputeJob();
          const ms = Number((performance.now() - t0).toFixed(2));
          this.metrics.patchLastTurn(id, { precomputeMs: ms });
          options.onPrecomputeDone?.(cur);
        } catch {
          // Ignore background precompute errors
        }
      });
    }

    return saved;
  }

  getNextFastMoves(matchId = "default") {
    const state = this.load(matchId);
    if (state.mode !== "auto" || state.paused || !state.playbook) return null;
    return buildNextFastMoves(state.playbook, state.viewport);
  }

  setMode(matchId, { mode, paused, hudEnabled, profile, engine, llmConfig } = {}) {
    const state = { ...this.load(matchId) };
    state.pendingPlan = null;
    const prefPatch = {};
    if (mode !== undefined) {
      if (!AGENT_MODES.includes(mode)) {
        throw new Error(`无效模式 "${mode}"，可选：${AGENT_MODES.join(", ")}`);
      }
      state.mode = mode;
      prefPatch.mode = mode;
    }
    if (typeof paused === "boolean") {
      state.paused = paused;
    }
    if (typeof hudEnabled === "boolean") {
      state.hudEnabled = hudEnabled;
      prefPatch.hudEnabled = hudEnabled;
    }
    if (engine !== undefined) {
      if (!DECISION_ENGINES.includes(engine)) {
        throw new Error(`无效决策引擎 "${engine}"，可选：${DECISION_ENGINES.join(", ")}`);
      }
      state.engine = engine;
      prefPatch.engine = engine;
    }
    if (llmConfig && typeof llmConfig === "object") {
      state.llmConfig = normalizeLlmConfig(llmConfig, state.llmConfig);
    }
    if (profile !== undefined) {
      if (!Object.hasOwn(STRATEGY_PROFILES, profile)) {
        throw new Error(`无效策略 "${profile}"`);
      }
      state.profile = profile;
      prefPatch.profile = profile;
      state.playbook = null;
      state.fastPath = null;
      if (state.table) {
        state.analysis = evaluateTable(state.table, { profile });
      }
    }
    if (Object.keys(prefPatch).length > 0) {
      this._savePrefs(prefPatch);
    }
    return this.save(state);
  }

  applyMortalDecision(matchId, { action, plan, evalMs } = {}) {
    const id = sanitizeMatchId(matchId);
    const state = { ...this.load(id) };
    state.mortalAdvice = action
      ? {
          step: state.wsStatus?.lastStep ?? null,
          actionType: action.actionType,
          tile: action.tile,
          ...(action.chosenCombo ? { chosenCombo: action.chosenCombo } : {}),
          ...(action.consumedTiles ? { consumedTiles: action.consumedTiles } : {}),
          ...(action.meldShape ? { meldShape: action.meldShape } : {}),
          tileIndex: action.tileIndex,
          isTsumoTile: Boolean(action.isTsumoTile),
          summary: action.summary,
          qValue: action.qValue ?? null,
          evalMs: typeof evalMs === "number" ? evalMs : null,
        }
      : null;
    if (state.engine === "mortal" && state.mode === "auto" && !state.paused && plan) {
      state.pendingPlan = plan;
    }
    if (action && state.table && state.analysis && !state.wsStatus?.roundEnded) {
      const activeEngine = state.engine || "local";
      if (activeEngine === "mortal") {
        const expl = synthesizeExplanation({
          engine: "mortal",
          actionType: action.actionType,
          tile: action.tile || null,
          table: state.table,
          analysis: state.analysis,
          mortalAdvice: state.mortalAdvice,
        });
        state.latestLearning = this.journal.record(id, {
          step: state.wsStatus?.lastStep ?? null,
          roundLabel: state.table.roundLabel,
          remainingTiles: state.table.remainingTiles,
          engine: "mortal",
          source: "ml",
          action: {
            type: action.actionType,
            tile: action.tile || null,
            isTsumoTile: Boolean(action.isTsumoTile),
          },
          ...expl,
        });
      } else if (activeEngine === "llm") {
        // If Agent already logged a decision for this exact step, refresh its Agent-vs-Mortal disagreement note
        const latest = this.journal.summarize(id).latest;
        const curStep = state.wsStatus?.lastStep ?? null;
        if (latest && latest.engine === "llm" && latest.step === curStep && latest.action?.type) {
          const expl = synthesizeExplanation({
            engine: "llm",
            actionType: latest.action.type,
            tile: latest.action.tile || null,
            table: state.table,
            analysis: state.analysis,
            mortalAdvice: state.mortalAdvice,
            customWhy: latest.why,
            customEffect: latest.effect,
            customCategory: latest.category,
          });
          state.latestLearning = this.journal.record(id, {
            ...latest,
            ...expl,
          });
        }
      }
    }
    if (typeof evalMs === "number" && Number.isFinite(evalMs) && state.engine === "mortal") {
      this.metrics.patchLastTurn(id, { engineMs: evalMs });
    }
    return this.save(state);
  }

  calibrateViewport(matchId, viewportPatch = {}) {
    const state = { ...this.load(matchId) };
    const viewport = { ...state.viewport, ...viewportPatch };
    computeGameRect(viewport);
    state.viewport = viewport;
    state.pendingPlan = null;
    return this.save(state);
  }

  resetMatch(matchId) {
    const id = sanitizeMatchId(matchId);
    this.trackers.delete(id);
    const current = this.load(id);
    const fresh = {
      ...createInitialMatchState(id),
      mode: current.mode,
      hudEnabled: current.hudEnabled !== false,
      engine: current.engine || "local",
      llmConfig: normalizeLlmConfig(current.llmConfig),
      profile: current.profile,
      viewport: { ...current.viewport },
    };
    return this.save(fresh);
  }

  planAction(matchId, input = {}) {
    const state = { ...this.load(matchId) };
    if (state.paused) {
      throw new Error("当前已暂停，请先恢复后再生成执行计划");
    }
    if (input.actionType === "confirm_dialog" || input.actionType === "toggle_no_call") {
      state.pendingPlan = buildActionPlan({
        actionType: input.actionType,
        viewport: state.viewport,
      });
      return this.save(state);
    }
    if (!state.table || !state.analysis) {
      throw new Error("尚未同步牌局，无法生成点击计划");
    }

    let { actionType, tile, tileIndex, isTsumoTile } = input;
    if (!actionType) {
      const top = state.analysis.topAction;
      if (!top || top.type === "wait") {
        throw new Error("当前为等待状态，暂无可执行操作");
      }
      ({ type: actionType, tile, tileIndex, isTsumoTile } = top);
    } else if ((actionType === "discard" || actionType === "riichi") && typeof tile === "string") {
      const resolved = resolveTileSlot(state.table, state.analysis, tile, { tileIndex, isTsumoTile });
      tile = resolved.tile;
      tileIndex = resolved.tileIndex;
      isTsumoTile = resolved.isTsumoTile;
    }

    const resolvedSource =
      input.source || (state.engine === "mortal" ? "ml" : state.engine === "llm" ? "agent" : "local");
    state.pendingPlan = {
      ...buildActionPlan({
        actionType,
        tile,
        tileIndex,
        isTsumoTile,
        tableState: state.table,
        viewport: state.viewport,
      }),
      approvedByLlm: state.engine === "llm",
      engine: state.engine || "local",
      source: resolvedSource,
    };

    // Keep metrics.jsonl in sync with the actual planned action/tile (e.g. LLM override)
    this.metrics.patchLastTurn(state.matchId, {
      actionType: state.pendingPlan.actionType,
      tile: state.pendingPlan.tile || null,
    });

    // Record structured learning explanation (supports custom LLM why/effect/category!)
    const expl = synthesizeExplanation({
      engine: state.engine || "local",
      actionType: state.pendingPlan.actionType,
      tile: state.pendingPlan.tile || null,
      table: state.table,
      analysis: state.analysis,
      mortalAdvice: state.mortalAdvice,
      customWhy: input.why,
      customEffect: input.effect,
      customCategory: input.category,
    });
    const directResolved = (state.engine || "local") === "llm" ? resolveDirectApiConfig(state.llmConfig?.directApi) : null;
    const activeModel =
      (state.engine || "local") === "llm"
        ? (directResolved?.ready && directResolved.model) ||
          (state.llmConfig?.directApi?.enabled && state.llmConfig?.directApi?.model) ||
          state.llmConfig?.model ||
          "gemini-4-neon"
        : null;
    state.latestLearning = this.journal.record(state.matchId, {
      step: state.wsStatus?.lastStep ?? null,
      roundLabel: state.table.roundLabel,
      remainingTiles: state.table.remainingTiles,
      engine: state.engine || "local",
      source: resolvedSource,
      ...(activeModel ? { model: activeModel } : {}),
      action: {
        type: state.pendingPlan.actionType,
        tile: state.pendingPlan.tile || null,
        isTsumoTile: Boolean(isTsumoTile),
        ...(state.pendingPlan.meldShape ? { meldShape: state.pendingPlan.meldShape } : {}),
        ...(state.pendingPlan.chosenCombo ? { chosenCombo: state.pendingPlan.chosenCombo } : {}),
      },
      ...expl,
    });
    // ISS-11: Re-warm next-turn playbook when a manual/override discard plan is created
    if (
      state.analysis.phase === "discard" &&
      ["discard", "riichi"].includes(state.pendingPlan.actionType) &&
      state.pendingPlan.tile
    ) {
      try {
        const nextTable =
          state.pendingPlan.actionType === "riichi"
            ? { ...state.table, riichiPlayers: [...new Set([...state.table.riichiPlayers, "self"])] }
            : state.table;
        state.playbook = buildTurnPlaybook(nextTable, {
          profile: state.profile,
          assumedDiscard: state.pendingPlan.tile,
        });
      } catch {
        // Keep previous playbook on failure
      }
    }
    return this.save(state);
  }

  resolvePendingPlan(matchId, planId, decision, note = "", { gameActMs } = {}) {
    const id = sanitizeMatchId(matchId);
    const state = { ...this.load(id) };
    const plan = state.pendingPlan;
    if (!plan || plan.id !== planId || plan.status !== "pending") {
      throw new Error("计划已失效，请刷新牌局");
    }
    if (decision === "executed" && state.paused) {
      throw new Error("当前已暂停，不能标记为已执行");
    }
    if (!["executed", "cancelled"].includes(decision)) {
      throw new Error(`无效状态 "${decision}"`);
    }

    state.pendingPlan = {
      ...plan,
      status: decision,
      resolvedAt: new Date().toISOString(),
      note,
    };

    if (typeof gameActMs === "number" && Number.isFinite(gameActMs)) {
      this.metrics.patchLastTurn(id, { gameActMs });
    }

    // Silently warm next-turn cache right after a discard/riichi completes
    if (
      decision === "executed" &&
      state.table &&
      state.analysis?.phase === "discard" &&
      ["discard", "riichi"].includes(plan.actionType) &&
      plan.tile
    ) {
      try {
        const nextTable =
          plan.actionType === "riichi"
            ? {
                ...state.table,
                riichiPlayers: [...new Set([...state.table.riichiPlayers, "self"])],
              }
            : state.table;
        state.playbook = buildTurnPlaybook(nextTable, {
          profile: state.profile,
          assumedDiscard: plan.tile,
        });
      } catch {
        state.playbook = null;
      }
    }

    return this.save(state);
  }
}
