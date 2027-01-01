/**
 * Per-turn performance metrics tracker & JSONL logger for Mahjong Soul Agent.
 *
 * Captures 8 fine-grained stages + wall-clock total:
 *   1. oppWaitMs      — Opponent turn / animation wait (prevActEndedAt -> captureStartedAt)
 *   2. captureMs      — Computer Use screenshot capture (captureStartedAt -> captureEndedAt)
 *   3. visionParseMs  — LLM Round 1: image recognition + JSON encoding (captureEndedAt -> updateArrivedAt)
 *   4. engineMs       — Local shanten/EV calculation + playbook lookup
 *   5. precomputeMs   — Next-turn 37-draw precomputation + nextFastMoves build
 *   6. canvasSyncMs   — Canvas state push / SSE broadcast
 *   7. llmDecideMs    — LLM Round 2: text-only decision & dispatch (prev.updateDoneAt -> prevActStartedAt; 0 on 1-round parallel fast-path)
 *   8. gameActMs      — In-game drag/click execution (prevActStartedAt -> prevActEndedAt)
 *   +  wallTurnMs     — True end-to-end turn wall-clock interval (prev.updateArrivedAt -> updateArrivedAt)
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const STAGE_KEYS = [
  "oppWaitMs",
  "captureMs",
  "visionParseMs",
  "engineMs",
  "precomputeMs",
  "canvasSyncMs",
  "llmDecideMs",
  "gameActMs",
  "totalMs",
  "wallTurnMs",
];

function numOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Number(v.toFixed(2)) : null;
}

function epochOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 1_000_000_000_000 ? Math.round(v) : null;
}

function diffMs(startEpoch, endEpoch) {
  const s = epochOrNull(startEpoch);
  const e = epochOrNull(endEpoch);
  if (s === null || e === null || e < s) return null;
  return Number((e - s).toFixed(2));
}

function computeTotalMs(rec) {
  const parts = [
    rec.oppWaitMs,
    rec.captureMs,
    rec.visionParseMs,
    rec.engineMs,
    rec.canvasSyncMs,
    rec.llmDecideMs,
    rec.gameActMs,
  ].filter((v) => typeof v === "number" && Number.isFinite(v));
  if (parts.length === 0) return null;
  return Number(parts.reduce((a, b) => a + b, 0).toFixed(2));
}

function calcStats(values) {
  if (values.length === 0) return { count: 0, avg: null, p50: null, p95: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  return {
    count: sorted.length,
    avg: Number((sum / sorted.length).toFixed(2)),
    p50: Number(pick(0.5).toFixed(2)),
    p95: Number(pick(0.95).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

export function summarizeMetrics(records = []) {
  const turns = records.length;
  const cacheHits = records.filter((r) => r.cacheHit).length;
  const skipLlmCount = records.filter((r) => r.skipLlm).length;
  const parallelFastCount = records.filter((r) => r.speculativeParallel).length;
  const stages = {};

  for (const key of STAGE_KEYS) {
    const vals = records.map((r) => r[key]).filter((v) => typeof v === "number" && Number.isFinite(v));
    stages[key] = calcStats(vals);
  }

  // Empirical pure-vision delta: compare LLM Round 1 (with screenshot) vs non-zero LLM Round 2 (text-only)
  const nonZeroDecides = records
    .map((r) => r.llmDecideMs)
    .filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
  const textRoundAvg = nonZeroDecides.length > 0 ? calcStats(nonZeroDecides).avg : null;
  const estimatedPureVisionMs =
    stages.visionParseMs.avg !== null && textRoundAvg !== null
      ? Number(Math.max(0, stages.visionParseMs.avg - textRoundAvg).toFixed(2))
      : null;

  return {
    turns,
    cacheHits,
    cacheHitRatePct: turns > 0 ? Number(((cacheHits / turns) * 100).toFixed(1)) : 0,
    skipLlmCount,
    skipLlmRatePct: turns > 0 ? Number(((skipLlmCount / turns) * 100).toFixed(1)) : 0,
    parallelFastCount,
    parallelFastRatePct: turns > 0 ? Number(((parallelFastCount / turns) * 100).toFixed(1)) : 0,
    textOnlyLlmAvgMs: textRoundAvg,
    estimatedPureVisionMs,
    stages,
    recent: records.slice(-8),
  };
}

export class MetricsStore {
  constructor(baseDir) {
    if (!baseDir) throw new Error("缺少 metrics 存储目录");
    this.baseDir = baseDir;
    this.cache = new Map();
    mkdirSync(this.baseDir, { recursive: true });
  }

  filePathFor(matchId) {
    return join(this.baseDir, `${matchId}.metrics.jsonl`);
  }

  load(matchId) {
    if (this.cache.has(matchId)) return this.cache.get(matchId);
    const filePath = this.filePathFor(matchId);
    const records = [];
    if (existsSync(filePath)) {
      const lines = readFileSync(filePath, "utf-8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        try {
          records.push(JSON.parse(line));
        } catch {
          // Skip malformed trailing line
        }
      }
    }
    this.cache.set(matchId, records);
    return records;
  }

  recordTurn(matchId, entry = {}) {
    const records = this.load(matchId);
    const prev = records.length > 0 ? records[records.length - 1] : null;
    const updateArrivedAt = epochOrNull(entry.updateArrivedAt) ?? Date.now();
    const updateDoneAt = epochOrNull(entry.updateDoneAt);

    // Auto-derive timestamps from CUA helper without extra round-trips
    const prevActStartedAt = epochOrNull(entry.prevActStartedAt);
    const prevActEndedAt = epochOrNull(entry.prevActEndedAt);
    const captureStartedAt = epochOrNull(entry.captureStartedAt);
    const captureEndedAt = epochOrNull(entry.captureEndedAt);

    const derivedPrevGameActMs =
      numOrNull(entry.prevGameActMs) ?? diffMs(prevActStartedAt, prevActEndedAt);

    // Auto-backfill previous turn's gameActMs and pure LLM Round-2 decision latency (llmDecideMs)
    if (prev) {
      const prevPatch = {};
      if (derivedPrevGameActMs !== null) prevPatch.gameActMs = derivedPrevGameActMs;
      if (prevActStartedAt !== null && prev.llmDecideMs === null) {
        if (prev.speculativeParallel) {
          prevPatch.llmDecideMs = 0;
        } else if (epochOrNull(prev.updateDoneAt) !== null) {
          // If action started before or right alongside updateDoneAt, it ran in 1-round parallel!
          const gap = prevActStartedAt - prev.updateDoneAt;
          prevPatch.llmDecideMs = gap <= 250 ? 0 : Number(gap.toFixed(2));
        }
      }
      if (Object.keys(prevPatch).length > 0) {
        this.patchLastTurn(matchId, prevPatch);
      }
    }

    const derivedOppWaitMs =
      numOrNull(entry.oppWaitMs) ?? diffMs(prevActEndedAt, captureStartedAt);
    const derivedCaptureMs =
      numOrNull(entry.captureMs) ?? diffMs(captureStartedAt, captureEndedAt);
    const derivedVisionParseMs =
      numOrNull(entry.visionParseMs) ?? diffMs(captureEndedAt, updateArrivedAt);
    const derivedWallTurnMs =
      prev && epochOrNull(prev.updateArrivedAt) !== null
        ? diffMs(prev.updateArrivedAt, updateArrivedAt)
        : prev?.at
          ? diffMs(Date.parse(prev.at), updateArrivedAt)
          : null;

    const speculativeParallel = Boolean(entry.speculativeParallel);
    const record = {
      turn: records.length + 1,
      at: new Date(updateArrivedAt).toISOString(),
      updateArrivedAt,
      updateDoneAt,
      roundLabel: entry.roundLabel || "",
      phase: entry.phase || "discard",
      actionType: entry.actionType || null,
      tile: entry.tile || null,
      cacheHit: Boolean(entry.cacheHit),
      fastPath: entry.fastPath || null,
      skipLlm: Boolean(entry.skipLlm),
      speculativeParallel,
      oppWaitMs: derivedOppWaitMs,
      captureMs: derivedCaptureMs,
      visionParseMs: derivedVisionParseMs,
      engineMs: numOrNull(entry.engineMs),
      precomputeMs: numOrNull(entry.precomputeMs),
      canvasSyncMs: numOrNull(entry.canvasSyncMs),
      llmDecideMs: speculativeParallel || entry.skipLlm ? 0 : numOrNull(entry.llmDecideMs),
      gameActMs: numOrNull(entry.gameActMs),
      wallTurnMs: derivedWallTurnMs,
      totalMs: null,
    };
    record.totalMs = computeTotalMs(record);

    records.push(record);
    mkdirSync(this.baseDir, { recursive: true });
    appendFileSync(this.filePathFor(matchId), JSON.stringify(record) + "\n", "utf-8");
    return record;
  }

  patchLastTurn(matchId, patch = {}) {
    const records = this.load(matchId);
    if (records.length === 0) return null;
    const last = records[records.length - 1];
    for (const key of [
      "oppWaitMs",
      "captureMs",
      "visionParseMs",
      "engineMs",
      "llmDecideMs",
      "canvasSyncMs",
      "gameActMs",
      "precomputeMs",
      "wallTurnMs",
    ]) {
      const val = numOrNull(patch[key]);
      if (val !== null) last[key] = val;
    }
    const doneAt = epochOrNull(patch.updateDoneAt);
    if (doneAt !== null) last.updateDoneAt = doneAt;
    if (typeof patch.actionType === "string" && patch.actionType) {
      last.actionType = patch.actionType;
    }
    if (patch.tile !== undefined) {
      last.tile = patch.tile || null;
    }
    if (typeof patch.speculativeParallel === "boolean") {
      last.speculativeParallel = patch.speculativeParallel;
      if (patch.speculativeParallel) last.llmDecideMs = 0;
    }
    last.totalMs = computeTotalMs(last);
    this._rewrite(matchId, records);
    return last;
  }

  clear(matchId) {
    this.cache.set(matchId, []);
    this._rewrite(matchId, []);
  }

  summarize(matchId) {
    return summarizeMetrics(this.load(matchId));
  }

  _rewrite(matchId, records) {
    mkdirSync(this.baseDir, { recursive: true });
    const body = records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : "");
    writeFileSync(this.filePathFor(matchId), body, "utf-8");
  }
}
