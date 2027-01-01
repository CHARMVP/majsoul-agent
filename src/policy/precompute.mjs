/**
 * Silent waiting-phase precomputation cache for Mahjong Soul.
 *
 * When waiting on a 13-tile hand (or right after a discard), precomputes all unseen
 * draws (34 normal tiles + 3 red fives) so the next `update_table` can reuse cached
 * rankings and classify obvious plays (`skipLlm: true`) without waking the Agent.
 */

import {
  formatMpsz,
  parseSingleTile,
  parseTiles,
  readHand,
  sortTiles,
  tileCodeToMeta,
  tileIdToCode,
  tilesToCounts,
  visibleTiles,
} from "../mahjong/tiles.mjs";
import { evaluateTable } from "../mahjong/shanten.mjs";
import { DEFAULT_VIEWPORT } from "../computer-use/layout.mjs";
import { buildActionPlan } from "../computer-use/planner.mjs";

const AMBIGUITY_SCORE_MARGIN = 14;
const rankings = new WeakMap();

export function computePlaybookFingerprint(tableState = {}, profile = "balanced") {
  const closed = parseTiles(tableState.hand).map((t) => t.code);
  const riichiSorted = [...(tableState.riichiPlayers || [])].sort();
  const riichiSet = new Set(riichiSorted);
  const seats = ["self", "right", "across", "left"];
  return JSON.stringify([
    profile,
    closed,
    riichiSorted,
    tableState.roundLabel,
    tableState.roundWind,
    tableState.seatWind,
    tableState.honba,
    tableState.riichiSticks,
    (tableState.remainingTiles ?? 50) >= 4,
    (tableState.remainingTiles ?? 50) >= 35,
    formatMpsz(parseTiles(tableState.doraIndicators)),
    formatMpsz(parseTiles(tableState.discards?.self)),
    // Only active Riichi players' rivers affect defensive safety; benign non-riichi discards keep cache hot
    ...seats
      .filter((s) => s !== "self" && riichiSet.has(s))
      .map((s) => [s, formatMpsz(parseTiles(tableState.discards?.[s]))]),
    ...seats.map((s) =>
      (tableState.melds?.[s] ?? []).map((m) => formatMpsz(parseTiles(m.tiles ?? m)))
    ),
  ]);
}

function visibleSummaryKey(tableState = {}) {
  const seats = ["self", "right", "across", "left"];
  return seats.map((s) => formatMpsz(parseTiles(tableState.discards?.[s]))).join("|");
}

export function deriveWaitingTable(tableState = {}, assumedDiscard = null) {
  const { allHandTiles, drawn, waitingCount } = readHand(tableState);
  const waiting = { ...tableState, tsumo: null, lastDiscard: null, availableActions: [] };
  if (allHandTiles.length === waitingCount) {
    if (assumedDiscard != null) throw new Error("待摸牌状态不能再模拟切牌");
  } else {
    const code = assumedDiscard == null ? drawn?.code : parseSingleTile(assumedDiscard).code;
    const index = allHandTiles.findIndex((t) => t.code === code);
    if (index < 0 || (tableState.riichiPlayers?.includes("self") && code !== drawn?.code)) {
      throw new Error("请指定手牌中可切出的牌（赤五与普通五须区分）");
    }
    allHandTiles.splice(index, 1);
    const river = parseTiles(tableState.discards?.self).map((t) => t.code);
    waiting.discards = { ...tableState.discards, self: [...river, code] };
  }
  const slots = drawn || assumedDiscard ? sortTiles(allHandTiles) : allHandTiles;
  return { ...waiting, hand: slots.map((t) => t.code) };
}

export function cachedDrawAnalysis(book, table, profile) {
  if (
    !book ||
    !table.tsumo ||
    computePlaybookFingerprint(table, profile) !== book.fingerprint ||
    visibleSummaryKey(table) !== book.visibleKey
  ) {
    return null;
  }
  const analysis = rankings.get(book)?.get(parseSingleTile(table.tsumo).code);
  if (!analysis) return null;
  const buttons = table.availableActions ?? [];
  if (
    analysis.canTsumo !== buttons.includes("tsumo") ||
    (analysis.recommendations.some((r) => r.canRiichi) && !buttons.includes("riichi"))
  ) {
    return null;
  }
  return analysis;
}

export function buildTurnPlaybook(tableState = {}, { profile = "balanced", assumedDiscard = null } = {}) {
  const startedAt = Date.now();
  const waitingTable = deriveWaitingTable(tableState, assumedDiscard);
  const baseEval = evaluateTable(waitingTable, { profile });
  const openMelds = baseEval.openMelds;
  const closedTiles = parseTiles(waitingTable.hand);
  const seen = visibleTiles(waitingTable, closedTiles);
  const remainingById = tilesToCounts(seen).map((n) => 4 - n);
  const redSeen = new Set(seen.filter((t) => t.isRed).map((t) => t.id));
  const riichiSet = new Set(waitingTable.riichiPlayers || []);
  const selfInRiichi = riichiSet.has("self");
  const opponentRiichiCount = ["right", "across", "left"].filter((s) => riichiSet.has(s)).length;
  const fingerprint = computePlaybookFingerprint(waitingTable, profile);

  const drawCodes = [];
  for (let id = 0; id < 34; id++) {
    drawCodes.push({ id, code: tileIdToCode(id, false), isRed: false });
  }
  for (const suit of ["m", "p", "s"]) {
    const red = parseSingleTile(`0${suit}`);
    drawCodes.push({ id: red.id, code: red.code, isRed: true });
  }

  const drawTable = {};
  const analyses = new Map();
  let totalUnseen = 0;
  let fastUnseen = 0;

  for (const draw of drawCodes) {
    const redLeft =
      draw.id < 27 && draw.id % 9 === 4 && !redSeen.has(draw.id) && remainingById[draw.id] > 0
        ? 1
        : 0;
    const rem = draw.isRed ? redLeft : remainingById[draw.id] - redLeft;
    if (rem <= 0) continue;

    const simTable = {
      ...waitingTable,
      tsumo: draw.code,
      availableActions: openMelds === 0 ? ["riichi", "tsumo"] : ["tsumo"],
    };
    const ev = evaluateTable(simTable, { profile });
    analyses.set(draw.code, ev);

    const top = ev.topAction;
    const best = ev.recommendations[0];
    const second = ev.recommendations[1];
    const scoreMargin = best && second ? Number((best.score - second.score).toFixed(1)) : 99;
    const meta = tileCodeToMeta(draw.code);

    let fastPath = "ask_agent";
    let skipLlm = false;
    let actionType = top?.type || "discard";
    let targetTile = top?.tile || draw.code;
    let isTsumoTile = Boolean(top?.isTsumoTile);
    let reason = top?.summary || "";

    if (ev.canTsumo || actionType === "tsumo") {
      fastPath = "instant_win";
      skipLlm = true;
      actionType = "tsumo";
      targetTile = null;
      reason = `摸到 ${meta.label} 直接自摸`;
    } else if (selfInRiichi) {
      fastPath = "instant_tsumogiri";
      skipLlm = true;
      actionType = "discard";
      targetTile = draw.code;
      isTsumoTile = true;
      reason = `自家立直中，摸切 ${meta.label}（${draw.code}）`;
    } else if (opponentRiichiCount > 0 && best && best.safety.score < 100) {
      fastPath = "ask_agent";
      skipLlm = false;
      reason = `他家立直，切 ${best.label} 安全度 ${best.safety.score}，交由 Agent 复核`;
    } else if (
      actionType === "discard" &&
      targetTile === draw.code &&
      isTsumoTile &&
      scoreMargin >= 4
    ) {
      fastPath = "instant_tsumogiri";
      skipLlm = true;
      reason = `无关进张，直接摸切 ${meta.label}（${draw.code}）`;
    } else if (
      actionType === "riichi" &&
      best &&
      best.shanten === 0 &&
      best.ukeireCount >= 4 &&
      opponentRiichiCount === 0 &&
      ((targetTile === draw.code && isTsumoTile && (!second || second.shanten > 0 || scoreMargin >= 5)) ||
        scoreMargin >= 8)
    ) {
      fastPath = "instant_riichi";
      skipLlm = true;
      reason = `好形听牌，立直切 ${best.label}（听 ${best.ukeireCount} 枚）`;
    } else if (
      actionType === "discard" &&
      scoreMargin >= AMBIGUITY_SCORE_MARGIN &&
      opponentRiichiCount === 0
    ) {
      fastPath = "precomputed_discard";
      skipLlm = true;
      reason = `手切 ${best.label} 优势明显（+${scoreMargin} 分）`;
    } else {
      fastPath = "ask_agent";
      skipLlm = false;
      reason = `关键变化牌（前两名分差 ${scoreMargin}），交由 Agent 决策`;
    }

    drawTable[draw.code] = {
      drawCode: draw.code,
      drawLabel: meta.label,
      unseenCount: rem,
      fastPath,
      skipLlm,
      actionType,
      tile: targetTile,
      isTsumoTile,
      shantenAfter: ev.canTsumo ? -1 : best.shanten,
      expectedPoints: ev.canTsumo ? null : best.value.expectedPoints,
      reason,
    };

    totalUnseen += rem;
    if (skipLlm) fastUnseen += rem;
  }

  const book = {
    createdAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    fingerprint,
    visibleKey: visibleSummaryKey(waitingTable),
    profile,
    selfInRiichi,
    opponentRiichiCount,
    waitingHand: waitingTable.hand,
    selfMelds: waitingTable.melds?.self ?? [],
    instantCoveragePct: totalUnseen > 0 ? Number(((fastUnseen / totalUnseen) * 100).toFixed(1)) : 0,
    drawTable,
  };
  rankings.set(book, analyses);
  return book;
}

/**
 * Compiles a precomputed playbook into a compact, coordinate-ready lookup table
 * so the Agent can execute ordinary `skipLlm: true` draws in ONE parallel LLM turn
 * (`update_table` + `CUA drag & capture` together, cutting `llmDecideMs` to 0 ms).
 */
export function buildNextFastMoves(playbook, viewport = DEFAULT_VIEWPORT) {
  if (!playbook?.drawTable) return null;

  const baseWaitingTable = {
    hand: playbook.waitingHand,
    melds: { self: playbook.selfMelds || [] },
    availableActions: [],
  };

  const tsumogiriDraws = [];
  let tsumogiriSteps = null;
  const cutGroups = new Map(); // key: `${tile}@${slotIndex}` -> { tile, tileIndex, steps, onDraws }

  for (const [drawCode, entry] of Object.entries(playbook.drawTable)) {
    if (!entry.skipLlm || entry.actionType !== "discard") continue;
    const simTable = { ...baseWaitingTable, tsumo: drawCode };

    if (entry.isTsumoTile) {
      tsumogiriDraws.push(drawCode);
      if (!tsumogiriSteps) {
        const plan = buildActionPlan({
          actionType: "discard",
          tile: drawCode,
          isTsumoTile: true,
          tableState: simTable,
          viewport,
        });
        tsumogiriSteps = plan.steps.map((s) => ({
          kind: s.kind,
          x: s.x,
          y: s.y,
          ...(s.toX != null ? { toX: s.toX, toY: s.toY } : {}),
        }));
      }
      continue;
    }

    const slotIdx = (playbook.waitingHand || []).indexOf(entry.tile);
    if (slotIdx < 0) continue;
    const key = `${entry.tile}@${slotIdx}`;
    let group = cutGroups.get(key);
    if (!group) {
      const plan = buildActionPlan({
        actionType: "discard",
        tile: entry.tile,
        tileIndex: slotIdx,
        isTsumoTile: false,
        tableState: simTable,
        viewport,
      });
      group = {
        tile: entry.tile,
        tileIndex: slotIdx,
        steps: plan.steps.map((s) => ({
          kind: s.kind,
          x: s.x,
          y: s.y,
          ...(s.toX != null ? { toX: s.toX, toY: s.toY } : {}),
        })),
        onDraws: [],
      };
      cutGroups.set(key, group);
    }
    group.onDraws.push(drawCode);
  }

  return {
    expectedHand: playbook.waitingHand,
    selfInRiichi: Boolean(playbook.selfInRiichi),
    opponentRiichiCount: playbook.opponentRiichiCount ?? 0,
    instantCoveragePct: playbook.instantCoveragePct ?? 0,
    tsumogiri: tsumogiriDraws.length > 0 ? { onDraws: tsumogiriDraws, steps: tsumogiriSteps } : null,
    cuts: [...cutGroups.values()],
    guard:
      "仅在手牌与 expectedHand 一致、无新增他家立直且无和牌/立直/鸣牌按钮时，命中 onDraws 可直接与 update_table 并行执行 steps（1-round 极速出牌）",
  };
}

export function lookupDrawDecision(
  playbook,
  { drawnTile, tableState, profile, viewport = DEFAULT_VIEWPORT } = {}
) {
  if (!playbook?.drawTable) {
    return { hit: false, skipLlm: false, reason: "无可用预计算缓存" };
  }
  if (
    (profile != null && profile !== playbook.profile) ||
    (tableState && computePlaybookFingerprint(tableState, playbook.profile) !== playbook.fingerprint)
  ) {
    return { hit: false, stale: true, skipLlm: false, reason: "牌局或策略已变化，缓存失效" };
  }

  const parsed = parseSingleTile(drawnTile);
  const entry = playbook.drawTable[parsed.code];
  if (!entry) {
    return { hit: false, skipLlm: false, reason: `未命中 ${parsed.code}` };
  }

  const actions = tableState?.availableActions ?? [];
  if (
    tableState &&
    (!tableState.tsumo ||
      parseSingleTile(tableState.tsumo).code !== parsed.code ||
      (entry.actionType !== "discard" && !actions.includes(entry.actionType)) ||
      (entry.actionType !== "tsumo" && actions.some((a) => !["skip", "riichi"].includes(a))))
  ) {
    return { hit: false, skipLlm: false, reason: "实际摸牌或可用按钮与预案不符" };
  }

  const execTable = tableState ?? {
    hand: playbook.waitingHand,
    melds: { self: playbook.selfMelds },
    tsumo: parsed.code,
    availableActions:
      entry.actionType === "tsumo"
        ? ["tsumo", "skip"]
        : entry.actionType === "riichi"
          ? ["riichi", "skip"]
          : [],
  };

  const plan = entry.skipLlm
    ? buildActionPlan({
        actionType: entry.actionType,
        tile: entry.tile,
        isTsumoTile: entry.isTsumoTile,
        tableState: execTable,
        viewport,
      })
    : null;

  return {
    hit: true,
    stale: false,
    drawnTile: parsed.code,
    fastPath: entry.fastPath,
    skipLlm: entry.skipLlm,
    actionType: entry.actionType,
    tile: entry.tile,
    reason: entry.reason,
    shantenAfter: entry.shantenAfter,
    expectedPoints: entry.expectedPoints,
    plan,
  };
}
