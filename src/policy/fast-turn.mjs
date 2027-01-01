/**
 * Deterministic zero-wait fast-turn classifier for LLM mode (Optimization ②).
 *
 * Handles indisputable turns in <0.2ms without sacrificing tactical strength:
 *   0) Instant win (`tsumo` / `ron`)
 *   1) Forced tsumogiri while self is locked in Riichi (no win/kan)
 *   2) Clear no-yaku / low-EV call popup (`skip`)
 *   3) Unambiguous non-Riichi `instant_tsumogiri` (margin >= 4)
 *   4) Defensive folding 100% joint-genbutsu `tsumogiri` against opponent Riichi
 *   5) Early 3+ shanten obvious singleton guest wind / isolated terminal (`autoEarlyHonors`)
 */

import { doraIndicatorsToTiles, parseSingleTile, parseTiles } from "../mahjong/tiles.mjs";
import { normalizeLlmConfig } from "./llm-subagent.mjs";

const WIND_TO_CODE = { E: "1z", S: "2z", W: "3z", N: "4z" };

function isIsolatedTerminalInHand(code, handIds) {
  let meta;
  try {
    meta = parseSingleTile(code);
  } catch {
    return false;
  }
  if (meta.id >= 27) return false;
  const rank = meta.id % 9;
  const suitBase = Math.floor(meta.id / 9) * 9;
  if (rank === 0) {
    // 1m/1p/1s: isolated only if neither 2 nor 3 of same suit is in hand
    return !handIds.has(suitBase + 1) && !handIds.has(suitBase + 2);
  }
  if (rank === 8) {
    // 9m/9p/9s: isolated only if neither 7 nor 8 of same suit is in hand
    return !handIds.has(suitBase + 6) && !handIds.has(suitBase + 7);
  }
  return false;
}

function isStrictGuestWind(code, roundWind, seatWind) {
  if (!["1z", "2z", "3z", "4z"].includes(code)) return false;
  return code !== WIND_TO_CODE[roundWind] && code !== WIND_TO_CODE[seatWind];
}

function isPureHonorOrIsolatedTerminal(code, handIds) {
  return ["1z", "2z", "3z", "4z", "5z", "6z", "7z"].includes(code) || isIsolatedTerminalInHand(code, handIds);
}

/**
 * Checks whether an early high-shanten discard is an indisputable singleton
 * guest wind or isolated terminal that needs zero LLM deliberation.
 */
export function pickEarlyHonorFastDiscard(table, analysis, cfg = {}) {
  if (cfg.autoEarlyHonors === false) return null;
  if (!table || !analysis || analysis.phase !== "discard" || !table.tsumo) return null;

  const avail = table.availableActions || [];
  if (
    (table.riichiPlayers || []).length > 0 ||
    avail.includes("riichi") ||
    avail.includes("kan") ||
    avail.includes("tsumo") ||
    avail.includes("ron")
  ) {
    return null;
  }

  const shanten = analysis.currentShanten?.shanten ?? 0;
  const rem = table.remainingTiles ?? 50;
  if (shanten < 3 || rem < 44) return null;

  const best = analysis.recommendations?.[0];
  const second = analysis.recommendations?.[1];
  if (!best) return null;

  // Never auto-cut a Dora tile!
  const doraSet = new Set(doraIndicatorsToTiles(table.doraIndicators));
  if (doraSet.has(best.code)) return null;

  // Objective specialty-hand guards directly from tile counts (no noisy heuristic route tags!):
  // defer to LLM only for genuine >=4-pair Chiitoitsu, >=9-unique Kokushi, or >=10-tile flush!
  const allTiles = [...parseTiles(table.hand), parseSingleTile(table.tsumo)];
  const counts = new Map();
  const idCounts = new Map();
  const handIds = new Set();
  const suitCnt = [0, 0, 0];
  let honorCnt = 0;
  let uniqueTermHonors = 0;
  for (const x of allTiles) {
    counts.set(x.code, (counts.get(x.code) || 0) + 1);
    idCounts.set(x.id, (idCounts.get(x.id) || 0) + 1);
    handIds.add(x.id);
    if (x.id >= 27) honorCnt++;
    else suitCnt[Math.floor(x.id / 9)]++;
  }
  let pairCount = 0;
  for (const [id, c] of idCounts.entries()) {
    if (c >= 2) pairCount++;
    if (id >= 27 || id % 9 === 0 || id % 9 === 8) uniqueTermHonors++;
  }
  if (pairCount >= 4 || uniqueTermHonors >= 9 || Math.max(...suitCnt) + honorCnt >= 10) {
    return null;
  }

  // Must be a pure singleton across all 14 tiles (never break pairs or triplets!)
  if ((counts.get(best.code) || 0) !== 1) return null;

  const margin = second ? best.score - second.score : 99;
  const bestIsGuestWind = isStrictGuestWind(best.code, table.roundWind, table.seatWind);
  const bestIsIsoTerm = isIsolatedTerminalInHand(best.code, handIds);
  const bestIsHonor = ["1z", "2z", "3z", "4z", "5z", "6z", "7z"].includes(best.code);
  const secondIsJunk = second ? isPureHonorOrIsolatedTerminal(second.code, handIds) : false;

  // Case A: Strict singleton guest wind (margin >= 3, or runner-up is also isolated junk)
  const allowGuestWind = bestIsGuestWind && (margin >= 3 || secondIsJunk);
  // Case B: Isolated terminal when runner-up is also isolated junk (e.g. 1p vs 3z at 3-shanten) or clear lead (margin >= 6)
  const allowIsoTerm = bestIsIsoTerm && (margin >= 6 || (secondIsJunk && best.ukeireCount >= (second?.ukeireCount ?? 0)));
  // Case C: Non-dora singleton value honor (e.g. singleton 7z / 1z) with decisive lead (margin >= 8) and top ukeire
  const allowDecisiveHonor =
    bestIsHonor && !bestIsGuestWind && margin >= 8 && best.ukeireCount >= (second?.ukeireCount ?? 0);

  if (!allowGuestWind && !allowIsoTerm && !allowDecisiveHonor) return null;

  const tag = bestIsGuestWind ? "孤张客风" : bestIsIsoTerm ? "孤张幺九" : "孤张字牌";
  const topWaits = (best.ukeireTiles || []).slice(0, 4).map((u) => u.label || u.code).join("、");
  return {
    actionType: "discard",
    tile: best.code,
    tileIndex: best.tileIndex,
    isTsumoTile: Boolean(best.isTsumoTile),
    category: "牌效",
    why: `${best.code} 为无靠${tag}，切出可保护中张搭子与手牌效率。`,
    effect: topWaits
      ? `维持 ${best.shanten} 向听，下一步重点等 ${topWaits} 等中张进张。`
      : `维持 ${best.shanten} 向听（${best.ukeireCount} 枚进张），继续整理孤张。`,
  };
}

/**
 * Unified zero-wait fast-turn selector used by `/api/ws-bridge` in `llm` mode.
 */
export function pickObviousAutoLlmMove(state, wsStatus) {
  if (
    state.engine !== "llm" ||
    state.mode !== "auto" ||
    state.paused ||
    !wsStatus?.isMyTurn ||
    wsStatus?.roundEnded ||
    !state.table ||
    !state.analysis
  ) {
    return null;
  }

  const cfg = normalizeLlmConfig(state.llmConfig);
  const t = state.table;
  const a = state.analysis;
  const avail = t.availableActions || [];

  // 0) Direct winning opportunity (tsumo / ron)
  if (avail.includes("tsumo") || avail.includes("ron")) {
    const winType = avail.includes("tsumo") ? "tsumo" : "ron";
    return {
      actionType: winType,
      category: "和牌",
      why: winType === "tsumo" ? "摸进和牌张且满足役种条件。" : "他家打出听牌张，满足荣和条件。",
      effect: "直接收下本局得点并结束本局。",
    };
  }

  const freshMortal =
    state.mortalAdvice && state.mortalAdvice.step === (wsStatus?.lastStep ?? null) ? state.mortalAdvice : null;

  // 1) Self is already in Riichi:
  //    - No kan available -> forced 0ms tsumogiri
  //    - Kan available with NO opponent in Riichi + freshMortal available -> 0ms safe solo-Riichi Ankan / tsumogiri
  //    - Kan available WHILE an opponent is also in Riichi -> defer to LLM (extra Dora/Uradora risk!)
  if (cfg.autoSkipObviousCalls !== false && (t.riichiPlayers || []).includes("self") && t.tsumo) {
    const waits = (a.ukeire?.tiles || []).slice(0, 4).map((u) => u.label || u.code).join("、");
    if (!avail.includes("kan")) {
      return {
        actionType: "discard",
        tile: t.tsumo,
        tileIndex: (a.handSlots || []).length,
        isTsumoTile: true,
        category: "立直/默听",
        why: `立直锁定中，摸进 ${t.tsumo} 非和牌张只能摸切。`,
        effect: waits ? `继续等 ${waits} 自摸或他家点炮。` : "保持听牌，继续等待和牌张。",
      };
    }
    const noOppRiichi = (t.riichiPlayers || []).every((p) => p === "self");
    if (noOppRiichi && freshMortal && (freshMortal.actionType === "kan" || freshMortal.actionType === "discard")) {
      if (freshMortal.actionType === "kan") {
        return {
          actionType: "kan",
          tile: t.tsumo,
          category: "打点",
          why: `我方单方立直且暗杠 ${t.tsumo} 不改变听牌结构，翻新宝牌与加符收益更高。`,
          effect: waits ? `争取岭上开花或新宝牌提打点，继续等 ${waits} 和牌。` : "翻新宝牌提升打点并争取岭上自摸。",
        };
      }
      return {
        actionType: "discard",
        tile: t.tsumo,
        tileIndex: (a.handSlots || []).length,
        isTsumoTile: true,
        category: "立直/默听",
        why: `立直中暗杠 ${t.tsumo} 收益有限且会翻开新宝牌，直接摸切更稳健。`,
        effect: waits ? `保持现有听牌，继续等 ${waits} 和牌。` : "保持听牌，继续等待和牌张。",
      };
    }
  }

  // 2) Clear no-yaku / low-EV call popup: NEVER auto-skip if Mortal v4 wants to call (Pon/Chi/Kan)!
  const mortalWantsCall = freshMortal && ["pon", "chi", "kan"].includes(freshMortal.actionType);
  if (
    cfg.autoSkipObviousCalls !== false &&
    a.phase === "waiting" &&
    avail.includes("skip") &&
    !avail.includes("riichi") &&
    !mortalWantsCall &&
    (freshMortal ? freshMortal.actionType === "skip" || freshMortal.actionType === "wait" : a.callAdvice?.recommended === "skip")
  ) {
    const sh = a.currentShanten?.shanten ?? 3;
    const waits = (a.ukeire?.tiles || []).slice(0, 4).map((u) => u.label || u.code).join("、");
    const threats = a.riichiThreatCount || 0;
    return {
      actionType: "skip",
      category: "副露判断",
      why:
        threats > 0
          ? "他家立直压迫下副露会削弱手牌防守弹性，保持门清更稳妥。"
          : `当前 ${sh} 向听且副露缺乏高打点役种，保留门清立直期望更高。`,
      effect:
        threats > 0
          ? "继续沿现物兜牌防守，避免无谓放铳。"
          : waits
            ? `保持门清，下一步重点等 ${waits} 进张推进向听。`
            : "保持门清手型，等待中张好形进张。",
    };
  }

  // 3) Safe, unambiguous non-Riichi tsumogiri:
  //    - When BOTH mathematical top-1 (non-Dora) AND local ML (`freshMortal`) agree on tsumogiri,
  //      fire in 0ms without arbitrary heuristic `margin >= 4` blocking (cuts 4-turn streaks like #8-#11!).
  //    - When local ML is unavailable, require a clear heuristic lead (`margin >= 4`).
  if (
    cfg.autoFastTsumogiri !== false &&
    a.phase === "discard" &&
    t.tsumo &&
    (t.riichiPlayers || []).length === 0 &&
    !avail.includes("riichi") &&
    !avail.includes("kan")
  ) {
    const best = a.recommendations?.[0];
    const second = a.recommendations?.[1];
    const margin = best && second ? best.score - second.score : 99;
    const doraSet = new Set(doraIndicatorsToTiles(t.doraIndicators));
    const tsumoIsDora = best ? doraSet.has(best.code) : false;
    const mortalConfirmedTsumo = Boolean(
      freshMortal && freshMortal.actionType === "discard" && best && freshMortal.tile === best.code
    );
    const allowFastTsumo = freshMortal
      ? mortalConfirmedTsumo && !tsumoIsDora
      : margin >= 4 && !tsumoIsDora;
    if (best && best.isTsumoTile && allowFastTsumo) {
      const waits = (best.ukeireTiles || []).slice(0, 4).map((u) => u.label || u.code).join("、");
      return {
        actionType: "discard",
        tile: best.code,
        tileIndex: best.tileIndex,
        isTsumoTile: true,
        category: "牌效",
        why: `摸进 ${best.code} 对当前搭子结构无改良价值，直接摸切不破坏原手牌。`,
        effect: waits
          ? `保持 ${best.shanten} 向听，重点等 ${waits} 等有效进张（共 ${best.ukeireCount} 枚）。`
          : `保持 ${best.shanten} 向听（${best.ukeireCount} 枚进张），等待有效牌听牌。`,
      };
    }
  }

  // 4) Defensive fold fast-tsumogiri against opponent Riichi (100% joint-genbutsu safe tile)
  if (
    cfg.autoFastTsumogiri !== false &&
    a.phase === "discard" &&
    t.tsumo &&
    (t.riichiPlayers || []).length > 0 &&
    !(t.riichiPlayers || []).includes("self") &&
    !avail.includes("riichi") &&
    !avail.includes("kan")
  ) {
    const isFolding =
      (a.currentShanten?.shanten ?? 0) >= 2 ||
      a.posture === "fold" ||
      state.latestLearning?.category === "防守弃和";
    const tsumoRec = (a.recommendations || []).find((r) => r.isTsumoTile);
    if (isFolding && tsumoRec && (tsumoRec.safety?.score ?? 0) >= 100) {
      return {
        actionType: "discard",
        tile: tsumoRec.code,
        tileIndex: tsumoRec.tileIndex,
        isTsumoTile: true,
        category: "防守弃和",
        why: `面对他家立直，摸进的 ${tsumoRec.code} 是现物安牌，直接切出无放铳风险。`,
        effect: "保留手牌原有安牌余量，后续继续优先打现物或绝壁弃和。",
      };
    }
  }

  // 5) Optimization ②: Early 3+ shanten indisputable singleton guest wind / isolated terminal
  //    If Mortal v4 is online and picks an equivalent tied singleton guest wind / isolated non-dora terminal
  //    (e.g. 3z vs 4z on Turn 1!), adopt Mortal's tie-break in 0ms instead of stalling 4s!
  const earlyHonor = pickEarlyHonorFastDiscard(t, a, cfg);
  if (earlyHonor) {
    if (!freshMortal || (freshMortal.actionType === "discard" && freshMortal.tile === earlyHonor.tile)) {
      return earlyHonor;
    }
    if (freshMortal.actionType === "discard" && freshMortal.tile) {
      const doraSet = new Set(doraIndicatorsToTiles(t.doraIndicators));
      const allTiles = [...parseTiles(t.hand), ...(t.tsumo ? [parseSingleTile(t.tsumo)] : [])];
      const counts = new Map();
      const handIds = new Set();
      for (const x of allTiles) {
        counts.set(x.code, (counts.get(x.code) || 0) + 1);
        handIds.add(x.id);
      }
      const mRec = (a.recommendations || []).find((r) => r.code === freshMortal.tile);
      const bestRec = a.recommendations?.[0];
      if (
        mRec &&
        bestRec &&
        !doraSet.has(mRec.code) &&
        (counts.get(mRec.code) || 0) === 1 &&
        mRec.shanten === bestRec.shanten &&
        bestRec.score - mRec.score <= 3 &&
        (isStrictGuestWind(mRec.code, t.roundWind, t.seatWind) || isIsolatedTerminalInHand(mRec.code, handIds))
      ) {
        const tag = isStrictGuestWind(mRec.code, t.roundWind, t.seatWind) ? "孤张客风" : "孤张幺九";
        const topWaits = (mRec.ukeireTiles || []).slice(0, 4).map((u) => u.label || u.code).join("、");
        return {
          actionType: "discard",
          tile: mRec.code,
          tileIndex: mRec.tileIndex,
          isTsumoTile: Boolean(mRec.isTsumoTile),
          category: "牌效",
          why: `${mRec.code} 为无靠${tag}，切出可保护中张搭子与手牌效率。`,
          effect: topWaits
            ? `维持 ${mRec.shanten} 向听，下一步重点等 ${topWaits} 等中张进张。`
            : `维持 ${mRec.shanten} 向听（${mRec.ukeireCount} 枚进张），继续整理孤张。`,
        };
      }
    }
  }

  return null;
}
