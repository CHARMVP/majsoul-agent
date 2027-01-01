/**
 * Opponent-turn speculative Ponder & inline `nextPlan` matcher for LLM gameplay.
 *
 * Allows the LLM Sub-Agent to either:
 *   1. Attach a lightweight `nextPlan` alongside its current discard (zero extra LLM calls), or
 *   2. Think in parallel during the 3.4-4.6s opponent-turn window (`phase: "ponder"`)
 *      and submit a `ponderPlan` for the 13-tile waiting hand.
 *
 * Every ponder hit is strictly safety-gated on the live board:
 *   - exact 13-tile hand + round + open melds + riichiPlayers match
 *   - never auto-plays over a newly available win (tsumo/ron) or call popup
 *   - never auto-discards a default when Riichi suddenly becomes available
 *   - shanten/ukeire safety net rejects `defaultDiscard` if an unlisted draw improves the hand
 */

import { doraIndicatorsToTiles, formatMpsz, parseSingleTile, parseTiles, sortTiles } from "../mahjong/tiles.mjs";
import { deriveWaitingTable } from "./precompute.mjs";

const DEFAULT_MAX_UKEIRE_GAP = 4;

export function computePonderHandKey(tableState = {}) {
  const closed = sortTiles(parseTiles(tableState.hand)).map((t) => t.code);
  const seats = ["self", "right", "across", "left"];
  const melds = seats.map((s) =>
    (tableState.melds?.[s] ?? []).map((m) => formatMpsz(parseTiles(m.tiles ?? m)))
  );
  return JSON.stringify([tableState.roundLabel || "", closed, melds]);
}

export function computeRiichiKey(tableState = {}) {
  return [...(tableState.riichiPlayers || [])].sort().join(",");
}

function normalizeTileCode(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "tsumogiri" || trimmed === "摸切") return "tsumogiri";
  try {
    return parseSingleTile(trimmed).code;
  } catch {
    return null;
  }
}

function normalizeDrawEntry(val, fallback) {
  if (typeof val === "string") {
    const raw = val.trim();
    const riichiMatch = raw.match(/^(?:riichi:|r:|立)(.+)$/i);
    const act = riichiMatch ? "riichi" : "discard";
    const tile = normalizeTileCode(riichiMatch ? riichiMatch[1] : raw);
    if (!tile) return null;
    return {
      actionType: act,
      tile,
      category: act === "riichi" ? "立直/默听" : fallback.category,
      why: fallback.why,
      effect: fallback.effect,
    };
  }
  if (val && typeof val === "object") {
    const act = val.actionType === "riichi" ? "riichi" : "discard";
    const tile = normalizeTileCode(val.tile);
    if (!tile) return null;
    return {
      actionType: act,
      tile,
      category: typeof val.category === "string" && val.category.trim() ? val.category.trim() : fallback.category,
      why: typeof val.why === "string" && val.why.trim() ? val.why.trim() : fallback.why,
      effect: typeof val.effect === "string" && val.effect.trim() ? val.effect.trim() : fallback.effect,
    };
  }
  return null;
}

function normalizeQueue(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList) {
    const code = normalizeTileCode(typeof item === "string" ? item : item?.tile);
    if (code && code !== "tsumogiri") out.push(code);
  }
  return out.slice(0, 6);
}

/**
 * Normalizes a `ponderPlan` or inline `nextPlan` against the exact 13-tile waiting table.
 * Supports single `defaultDiscard`, explicit `onDraw`, multi-turn `discardQueue`, and
 * defensive Riichi `safeQueue` (each pop re-keys the remaining queue automatically).
 */
export function normalizePonderPlan(raw, waitingTable) {
  if (!raw || typeof raw !== "object" || !waitingTable) return null;
  const handKey = computePonderHandKey(waitingTable);
  const riichiKey = computeRiichiKey(waitingTable);
  const baseMeta = {
    category: typeof raw.category === "string" && raw.category.trim() ? raw.category.trim() : "牌效",
    why: typeof raw.why === "string" && raw.why.trim() ? raw.why.trim() : "",
    effect: typeof raw.effect === "string" && raw.effect.trim() ? raw.effect.trim() : "",
  };

  const defaultDiscard = normalizeTileCode(raw.defaultDiscard ?? raw.default ?? raw.tile);
  const discardQueue = normalizeQueue(raw.discardQueue);
  const safeQueue = normalizeQueue(raw.safeQueue);
  const onDraw = {};
  if (raw.onDraw && typeof raw.onDraw === "object") {
    for (const [k, v] of Object.entries(raw.onDraw)) {
      const drawCode = normalizeTileCode(k);
      if (!drawCode || drawCode === "tsumogiri") continue;
      const entry = normalizeDrawEntry(v, baseMeta);
      if (entry) onDraw[drawCode] = entry;
    }
  }

  if (!defaultDiscard && discardQueue.length === 0 && safeQueue.length === 0 && Object.keys(onDraw).length === 0) {
    return null;
  }

  return {
    handKey,
    riichiKey,
    defaultDiscard,
    discardQueue,
    safeQueue,
    onDraw,
    category: safeQueue.length > 0 && baseMeta.category === "牌效" ? "防守弃和" : baseMeta.category,
    why: baseMeta.why,
    effect: baseMeta.effect,
    createdAt: Date.now(),
  };
}

/**
 * Safely derives the 13-tile waiting table after discarding `assumedDiscard` (or uses current 13-tile table).
 */
export function safeDeriveWaitingTable(tableState, assumedDiscard = null) {
  if (!tableState) return null;
  try {
    return deriveWaitingTable(tableState, assumedDiscard);
  } catch {
    return null;
  }
}

/**
 * Evaluates whether a stored LLM ponder plan safely matches the newly arrived live turn.
 */
export function matchPonderPlan(plan, tableState, analysis, { maxUkeireGap = DEFAULT_MAX_UKEIRE_GAP } = {}) {
  if (!plan || !tableState || !analysis) {
    return { hit: false, reason: "no_plan" };
  }
  if (analysis.phase !== "discard" || !tableState.tsumo) {
    return { hit: false, reason: "not_discard_phase" };
  }
  const avail = tableState.availableActions || [];
  if (avail.includes("tsumo") || avail.includes("ron")) {
    return { hit: false, reason: "win_available" };
  }
  if (computeRiichiKey(tableState) !== plan.riichiKey) {
    return { hit: false, reason: "riichi_changed" };
  }
  if (computePonderHandKey(tableState) !== plan.handKey) {
    return { hit: false, reason: "hand_changed" };
  }

  let tsumoCode;
  try {
    tsumoCode = parseSingleTile(tableState.tsumo).code;
  } catch {
    return { hit: false, reason: "invalid_tsumo" };
  }

  const recs = analysis.recommendations || [];
  const bestRec = recs[0] || null;
  const slots = analysis.handSlots || [];
  const findRec = (targetCode) => {
    if (targetCode === "tsumogiri") {
      return recs.find((r) => r.isTsumoTile) || recs.find((r) => r.code === tsumoCode) || null;
    }
    return recs.find((r) => r.code === targetCode) || null;
  };
  const findSlot = (targetCode) => {
    if (targetCode === "tsumogiri" || targetCode === tsumoCode) {
      return { code: tsumoCode, tileIndex: slots.length, isTsumoTile: true };
    }
    const idx = slots.findIndex((s) => s.code === targetCode);
    return idx >= 0 ? { code: slots[idx].code, tileIndex: idx, isTsumoTile: false } : null;
  };

  // Guard against reusing a single-tile Ponder `why` on a different tile popped from discardQueue/safeQueue
  const planWhyMatchesTile = (text, targetCode, { requireMention = false } = {}) => {
    if (typeof text !== "string" || !text.trim()) return false;
    const mentioned = [...text.matchAll(/([0-9][mps]|[1-7]z)/gi)].map((m) => m[1].toLowerCase());
    const target = String(targetCode || "").toLowerCase();
    if (requireMention) return mentioned.includes(target);
    if (mentioned.length > 0 && !mentioned.includes(target)) return false;
    return true;
  };

  const buildRemainingPlan = (discardedTile, nextDiscardQueue, nextSafeQueue) => {
    if ((!nextDiscardQueue || nextDiscardQueue.length === 0) && (!nextSafeQueue || nextSafeQueue.length === 0)) {
      return null;
    }
    const nextWaiting = safeDeriveWaitingTable(tableState, discardedTile);
    if (!nextWaiting) return null;
    return {
      ...plan,
      handKey: computePonderHandKey(nextWaiting),
      riichiKey: computeRiichiKey(nextWaiting),
      defaultDiscard: null,
      onDraw: {},
      discardQueue: nextDiscardQueue || [],
      safeQueue: nextSafeQueue || [],
      why: "",
      effect: "",
    };
  };

  // 1) Explicit draw branch authored by the LLM (can override beyond Top-6)
  const explicit = plan.onDraw?.[tsumoCode];
  if (explicit) {
    if (explicit.actionType === "riichi" && !avail.includes("riichi")) {
      return { hit: false, reason: "riichi_unavailable" };
    }
    // Never silently discard over an available Riichi button unless the branch explicitly authorized Riichi!
    if (avail.includes("riichi") && explicit.actionType !== "riichi") {
      return { hit: false, reason: "riichi_available" };
    }
    const rec = findRec(explicit.tile);
    const slot = rec || findSlot(explicit.tile);
    if (!slot) return { hit: false, reason: "explicit_tile_missing" };
    // Guard against hallucinated Ponder `onDraw` discards (e.g. tearing apart 45s Ryanmen or dropping shanten!)
    if (explicit.actionType === "discard" && bestRec) {
      if (!rec) return { hit: false, reason: "explicit_rank_drop" };
      if (rec.shanten > bestRec.shanten) return { hit: false, reason: "explicit_shanten_drop" };
      if (bestRec.ukeireCount - rec.ukeireCount > maxUkeireGap) {
        return { hit: false, reason: "explicit_ukeire_gap" };
      }
    }
    const remDiscardQ = (plan.discardQueue || []).filter((c, idx) => !(idx === (plan.discardQueue || []).indexOf(slot.code)));
    return {
      hit: true,
      source: "ponder_branch",
      remainingPlan: explicit.actionType === "discard" ? buildRemainingPlan(slot.code, remDiscardQ, plan.safeQueue || []) : null,
      move: {
        actionType: explicit.actionType,
        tile: slot.code,
        tileIndex: slot.tileIndex,
        isTsumoTile: Boolean(slot.isTsumoTile),
        category: explicit.category || "牌效",
        why: explicit.why || `按预思考分支摸进 ${tsumoCode} 切 ${slot.code}。`,
        effect:
          explicit.effect ||
          (rec ? `保持 ${rec.shanten} 向听，进张 ${rec.ukeireCount} 枚。` : `执行预思考既定切牌路线。`),
      },
    };
  }

  // 2) Defensive Riichi fold queue (`safeQueue`): requires 100% joint safety against all active Riichi players
  if (Array.isArray(plan.safeQueue) && plan.safeQueue.length > 0 && (tableState.riichiPlayers || []).length > 0) {
    if (avail.includes("riichi")) {
      return { hit: false, reason: "riichi_available" };
    }
    // Prefer tsumogiri if the drawn tile itself is 100% safe (preserves hand's safeQueue untouched!)
    const tsumoRec = findRec("tsumogiri");
    if (tsumoRec && (tsumoRec.safety?.score ?? 0) >= 100) {
      return {
        hit: true,
        source: "ponder_safe_tsumo",
        remainingPlan: plan,
        move: {
          actionType: "discard",
          tile: tsumoRec.code,
          tileIndex: tsumoRec.tileIndex,
          isTsumoTile: true,
          category: "防守弃和",
          why: `面对立直摸进现物 ${tsumoRec.code}，切出无放铳风险。`,
          effect: "保留手中安牌余量，后续继续优先打现物防守。",
        },
      };
    }
    for (let i = 0; i < plan.safeQueue.length; i++) {
      const candCode = plan.safeQueue[i];
      const rec = findRec(candCode);
      if (rec && (rec.safety?.score ?? 0) >= 100) {
        const restSafe = [...plan.safeQueue.slice(0, i), ...plan.safeQueue.slice(i + 1)];
        const safeWhyOk = planWhyMatchesTile(plan.why, rec.code);
        return {
          hit: true,
          source: "ponder_safe_queue",
          remainingPlan: buildRemainingPlan(rec.code, [], restSafe),
          move: {
            actionType: "discard",
            tile: rec.code,
            tileIndex: rec.tileIndex,
            isTsumoTile: Boolean(rec.isTsumoTile),
            category: "防守弃和",
            why: safeWhyOk ? plan.why : `面对立直优先打出共同现物 ${rec.code} 避铳。`,
            effect:
              safeWhyOk && plan.effect
                ? plan.effect
                : restSafe.length
                  ? `下一步继续优先打手中安牌 ${restSafe.slice(0, 2).join("、")} 兜底。`
                  : "继续留意新现物与绝壁安全兜牌。",
          },
        };
      }
    }
    return { hit: false, reason: "no_100pct_safe_tile" };
  }

  // 3) Multi-turn isolated-tile cleanup queue (`discardQueue`) or single `defaultDiscard`
  const hasQueue = Array.isArray(plan.discardQueue) && plan.discardQueue.length > 0;
  const candidateTile = hasQueue ? plan.discardQueue[0] : plan.defaultDiscard;
  if (!candidateTile) {
    return { hit: false, reason: "unlisted_draw" };
  }
  if (avail.includes("riichi")) {
    return { hit: false, reason: "riichi_available" };
  }

  const rec = findRec(candidateTile);
  if (!rec) {
    return { hit: false, reason: "shanten_or_rank_drop" };
  }
  if (bestRec) {
    if (rec.shanten > bestRec.shanten) {
      return { hit: false, reason: "shanten_drop" };
    }
    if (bestRec.ukeireCount - rec.ukeireCount > maxUkeireGap) {
      return { hit: false, reason: "ukeire_gap" };
    }
  }

  // Guard against stale discardQueue tearing apart good middle shapes (e.g. 45s Ryanmen or pairs)
  // after a new draw changed hand structure!
  try {
    const meta = parseSingleTile(rec.code);
    const allLive = [...parseTiles(tableState.hand), parseSingleTile(tableState.tsumo)];
    const idCounts = new Map();
    for (const x of allLive) idCounts.set(x.id, (idCounts.get(x.id) || 0) + 1);
    const isHonor = meta.id >= 27;
    const rank = isHonor ? -1 : meta.id % 9;
    const suitBase = isHonor ? -1 : Math.floor(meta.id / 9) * 9;
    const isIsoTerm =
      !isHonor &&
      ((rank === 0 && !idCounts.has(suitBase + 1) && !idCounts.has(suitBase + 2)) ||
        (rank === 8 && !idCounts.has(suitBase + 6) && !idCounts.has(suitBase + 7)));
    const isPureJunk = (isHonor && (idCounts.get(meta.id) || 0) === 1) || isIsoTerm;

    if (!isPureJunk) {
      const count = idCounts.get(meta.id) || 0;
      const hasLeftRyanmen = !isHonor && rank >= 2 && rank <= 7 && (idCounts.get(meta.id - 1) || 0) >= 1;
      const hasRightRyanmen = !isHonor && rank >= 1 && rank <= 6 && (idCounts.get(meta.id + 1) || 0) >= 1;
      const breaksRyanmen = hasLeftRyanmen || hasRightRyanmen;
      const ukeGap = bestRec ? bestRec.ukeireCount - rec.ukeireCount : 0;
      const scoreGap = bestRec ? bestRec.score - rec.score : 0;
      if ((breaksRyanmen || count >= 2) && (ukeGap > 0 || scoreGap > 1.5)) {
        return { hit: false, reason: "breaks_ryanmen_or_pair" };
      }
      if (hasQueue && ukeGap > 1) {
        return { hit: false, reason: "queue_nonjunk_ukeire_gap" };
      }
    }
  } catch {}

  const restQueue = hasQueue ? plan.discardQueue.slice(1) : [];
  // For multi-turn discardQueue, never carry over prose written for a different tile;
  // leave why/effect empty so synthesizeExplanation + async coach write exact tile-matched text!
  const usePlanWhy = hasQueue
    ? planWhyMatchesTile(plan.why, rec.code, { requireMention: true })
    : planWhyMatchesTile(plan.why, rec.code);
  return {
    hit: true,
    source: hasQueue ? "ponder_queue" : "ponder_default",
    remainingPlan: buildRemainingPlan(rec.code, restQueue, []),
    move: {
      actionType: "discard",
      tile: rec.code,
      tileIndex: rec.tileIndex,
      isTsumoTile: Boolean(rec.isTsumoTile),
      category: plan.category || "牌效",
      why: usePlanWhy ? plan.why : "",
      effect: usePlanWhy ? plan.effect || "" : "",
    },
  };
}

/**
 * Builds a compact (<140 token) waiting-hand summary for opponent-turn `phase: "ponder"`.
 */
export function buildPonderContext(waitingTable, playbook) {
  if (!waitingTable) return null;
  const waitingHand = sortTiles(parseTiles(waitingTable.hand)).map((t) => t.code);
  const out = {
    waitingHand,
    handKey: computePonderHandKey(waitingTable),
    rem: waitingTable.remainingTiles,
    doraIndicators: waitingTable.doraIndicators,
    doraTiles: doraIndicatorsToTiles(waitingTable.doraIndicators),
  };
  const entries = playbook?.drawTable ? Object.values(playbook.drawTable) : [];
  if (entries.length > 0) {
    const counts = new Map();
    for (const e of entries) {
      if (e.actionType !== "discard") continue;
      const key = e.isTsumoTile ? "tsumogiri" : e.tile;
      if (!key) continue;
      counts.set(key, (counts.get(key) || 0) + (e.unseenCount || 1));
    }
    let defaultHint = "tsumogiri";
    let bestWeight = -1;
    for (const [k, w] of counts.entries()) {
      if (w > bestWeight) {
        bestWeight = w;
        defaultHint = k;
      }
    }
    out.defaultHint = defaultHint;
    out.keyDraws = entries
      .filter((e) => {
        const key = e.isTsumoTile ? "tsumogiri" : e.tile;
        return e.actionType === "riichi" || (e.actionType === "discard" && key && key !== defaultHint);
      })
      .sort((a, b) => (a.shantenAfter ?? 9) - (b.shantenAfter ?? 9) || (b.expectedPoints ?? 0) - (a.expectedPoints ?? 0))
      .slice(0, 6)
      .map((e) => ({
        draw: e.drawCode,
        act: e.actionType,
        tile: e.isTsumoTile ? "tsumogiri" : e.tile,
        sh: e.shantenAfter,
      }));
  }
  return out;
}
