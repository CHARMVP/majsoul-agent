/**
 * Riichi Mahjong shanten, ukeire (tile efficiency), defense safety, discard & call evaluator.
 */

import {
  YAOCHUU_IDS,
  doraIndicatorToDora,
  isHonor,
  isSimple,
  isTerminal,
  isTerminalOrHonor,
  parseTiles,
  readHand,
  sortTiles,
  visibleTiles,
  tileCodeToMeta,
  tileIdToCode,
  tilesToCounts,
  windCodeToTileId,
} from "./tiles.mjs";
import { STRATEGY_PROFILES, estimateHandValue } from "./yaku.mjs";

function analyzeSuit(suitCounts) {
  const c = suitCounts.slice();
  const maxT = [-1, -1, -1, -1, -1];

  function extractTaatsu(idx, t, bestRef) {
    while (idx < 9 && c[idx] === 0) idx++;
    if (idx === 9) {
      if (t > bestRef.best) bestRef.best = t;
      return;
    }
    let rem = 0;
    for (let i = idx; i < 9; i++) rem += c[i];
    if (t + (rem >> 1) <= bestRef.best) return;

    if (c[idx] >= 2) {
      c[idx] -= 2;
      extractTaatsu(idx, t + 1, bestRef);
      c[idx] += 2;
    }
    if (idx <= 7 && c[idx] >= 1 && c[idx + 1] >= 1) {
      c[idx]--;
      c[idx + 1]--;
      extractTaatsu(idx, t + 1, bestRef);
      c[idx]++;
      c[idx + 1]++;
    }
    if (idx <= 6 && c[idx] >= 1 && c[idx + 2] >= 1) {
      c[idx]--;
      c[idx + 2]--;
      extractTaatsu(idx, t + 1, bestRef);
      c[idx]++;
      c[idx + 2]++;
    }
    extractTaatsu(idx + 1, t, bestRef);
  }

  function extractMelds(idx, m) {
    while (idx < 9 && c[idx] === 0) idx++;
    if (idx === 9) {
      const bestRef = { best: maxT[m] };
      extractTaatsu(0, 0, bestRef);
      if (bestRef.best > maxT[m]) maxT[m] = bestRef.best;
      return;
    }
    if (c[idx] >= 3) {
      c[idx] -= 3;
      extractMelds(idx, m + 1);
      c[idx] += 3;
    }
    if (idx <= 6 && c[idx] >= 1 && c[idx + 1] >= 1 && c[idx + 2] >= 1) {
      c[idx]--;
      c[idx + 1]--;
      c[idx + 2]--;
      extractMelds(idx, m + 1);
      c[idx]++;
      c[idx + 1]++;
      c[idx + 2]++;
    }
    extractMelds(idx + 1, m);
  }

  extractMelds(0, 0);
  return maxT;
}

function analyzeHonors(counts) {
  let m = 0;
  let t = 0;
  for (let i = 27; i < 34; i++) {
    if (counts[i] >= 3) m++;
    else if (counts[i] === 2) t++;
  }
  return { m, t };
}

function combineSuitsShanten(suitTables, honorStats, hasPair, targetMelds) {
  let bestShanten = 2 * targetMelds;
  const t0 = suitTables[0];
  const t1 = suitTables[1];
  const t2 = suitTables[2];

  for (let m0 = 0; m0 <= 4; m0++) {
    if (t0[m0] < 0) continue;
    for (let m1 = 0; m1 <= 4 - m0; m1++) {
      if (t1[m1] < 0) continue;
      for (let m2 = 0; m2 <= 4 - m0 - m1; m2++) {
        if (t2[m2] < 0) continue;
        const m = m0 + m1 + m2 + honorStats.m;
        const cappedM = Math.min(m, targetMelds);
        const rawT = t0[m0] + t1[m1] + t2[m2] + honorStats.t;
        const usableT = Math.min(rawT, targetMelds - cappedM);
        const shanten = 2 * targetMelds - 2 * cappedM - usableT - hasPair;
        if (shanten < bestShanten) {
          bestShanten = shanten;
        }
      }
    }
  }
  return bestShanten;
}

export function calculateStandardShanten(counts, openMelds = 0) {
  const targetMelds = Math.max(0, 4 - openMelds);
  const work = counts.slice();

  const suitTables = [
    analyzeSuit(work.slice(0, 9)),
    analyzeSuit(work.slice(9, 18)),
    analyzeSuit(work.slice(18, 27)),
  ];
  const honorStats = analyzeHonors(work);

  let best = combineSuitsShanten(suitTables, honorStats, 0, targetMelds);

  for (let i = 0; i < 34; i++) {
    if (work[i] < 2) continue;
    work[i] -= 2;
    if (i < 27) {
      const s = Math.floor(i / 9);
      const prev = suitTables[s];
      suitTables[s] = analyzeSuit(work.slice(s * 9, s * 9 + 9));
      const candidate = combineSuitsShanten(suitTables, honorStats, 1, targetMelds);
      if (candidate < best) best = candidate;
      suitTables[s] = prev;
    } else {
      const newHonors = analyzeHonors(work);
      const candidate = combineSuitsShanten(suitTables, newHonors, 1, targetMelds);
      if (candidate < best) best = candidate;
    }
    work[i] += 2;
  }

  // A triplet and a singleton of the same tile cannot wait for a fifth copy.
  if (best === 0 && counts.includes(4) && counts.reduce((a, b) => a + b, 0) === 3 * targetMelds + 1) {
    for (let id = 0; id < 34; id++) {
      if (work[id] === 4) continue;
      work[id]++;
      if (calculateStandardShanten(work, openMelds) === -1) return 0;
      work[id]--;
    }
    return 1;
  }
  return best;
}

export function calculateChiitoitsuShanten(counts, openMelds = 0) {
  if (openMelds > 0) return 99;
  let pairs = 0;
  let unique = 0;
  for (let i = 0; i < 34; i++) {
    if (counts[i] >= 1) unique++;
    if (counts[i] >= 2) pairs++;
  }
  return 6 - pairs + Math.max(0, 7 - unique);
}

export function calculateKokushiShanten(counts, openMelds = 0) {
  if (openMelds > 0) return 99;
  let distinct = 0;
  let hasPair = 0;
  for (const id of YAOCHUU_IDS) {
    if (counts[id] >= 1) distinct++;
    if (counts[id] >= 2) hasPair = 1;
  }
  return 13 - distinct - hasPair;
}

export function calculateShanten(counts, openMelds = 0) {
  const standard = calculateStandardShanten(counts, openMelds);
  const chiitoitsu = calculateChiitoitsuShanten(counts, openMelds);
  const kokushi = calculateKokushiShanten(counts, openMelds);
  const shanten = Math.min(standard, chiitoitsu, kokushi);

  let mode = "standard";
  if (shanten === kokushi && kokushi < standard && kokushi <= chiitoitsu) {
    mode = "kokushi";
  } else if (shanten === chiitoitsu && chiitoitsu < standard) {
    mode = "chiitoitsu";
  }

  return { shanten, standard, chiitoitsu, kokushi, mode };
}

export function calculateUkeire(counts, visibleCounts, openMelds = 0) {
  const base = calculateShanten(counts, openMelds);
  const work = counts.slice();
  const tiles = [];
  let totalRemaining = 0;

  for (let id = 0; id < 34; id++) {
    const used = Math.max(work[id], visibleCounts ? visibleCounts[id] : work[id]);
    const remaining = Math.max(0, 4 - used);
    if (work[id] >= 4) continue;
    work[id]++;
    const next = calculateShanten(work, openMelds);
    work[id]--;
    if (next.shanten < base.shanten) {
      tiles.push({
        id,
        code: tileIdToCode(id),
        label: tileCodeToMeta(id).label,
        remaining,
      });
      totalRemaining += remaining;
    }
  }

  return {
    shanten: base.shanten,
    mode: base.mode,
    tiles,
    totalRemaining,
  };
}

/**
 * OPT-07: Detects dangerous suits for opponents with open melds (e.g., 1+ open melds
 * and >=5 discards with ZERO discards in a specific suit -> likely flush/suit concentration).
 */
export function detectOpenMeldSuitThreats(tableState = {}) {
  const threats = new Set(); // suit index 0=m, 1=p, 2=s
  for (const seat of ["right", "across", "left"]) {
    const seatMelds = tableState.melds?.[seat] || [];
    if (seatMelds.length === 0) continue;
    const river = parseTiles(tableState.discards?.[seat] || []);
    if (river.length < 5) continue;

    const riverSuitCounts = [0, 0, 0];
    for (const t of river) {
      if (t.id < 27) riverSuitCounts[Math.floor(t.id / 9)]++;
    }

    const meldSuits = new Set();
    for (const m of seatMelds) {
      for (const t of parseTiles(m.tiles || m)) {
        if (t.id < 27) meldSuits.add(Math.floor(t.id / 9));
      }
    }

    for (let s = 0; s < 3; s++) {
      // Zero discards in suit `s` after 5+ discards with an open meld (and no contradicting meld in other suits)
      const otherMeldSuit = [...meldSuits].some((ms) => ms !== s);
      if (riverSuitCounts[s] === 0 && !otherMeldSuit) {
        threats.add(s);
      }
    }
  }
  return threats;
}

export function estimateTileSafety(tileId, context = {}) {
  const {
    riichiRivers = [],
    visibleCounts = new Array(34).fill(0),
    postRiichiSafeIds = new Set(),
    openMeldThreatSuits = new Set(),
  } = context;

  const activeThreats = riichiRivers.filter((r) => Array.isArray(r));
  const reasons = [];

  if (activeThreats.length === 0) {
    let base = 60;
    if (isHonor(tileId)) {
      base = visibleCounts[tileId] >= 2 ? 85 : 70;
      reasons.push("字牌相对安全");
    } else if (isTerminal(tileId)) {
      base = 72;
      reasons.push("幺九牌危险度较低");
    } else {
      const suitIdx = Math.floor(tileId / 9);
      const rank = (tileId % 9) + 1;
      const isThreatSuit = openMeldThreatSuits.has(suitIdx);
      if (rank >= 4 && rank <= 6) {
        base = isThreatSuit ? 24 : 48;
        reasons.push(isThreatSuit ? "副露家该花色未现（高危中张，谨防放铳）" : "中张牌易放铳");
      } else {
        base = isThreatSuit ? 38 : 58;
        if (isThreatSuit) reasons.push("副露家该花色未现（警戒牌）");
      }
    }
    return { score: base, level: base >= 75 ? "safe" : base >= 55 ? "caution" : "danger", reasons };
  }

  // Tiles discarded by any player AFTER Riichi without being Ron'd are 100% safe (furiten genbutsu)
  if (postRiichiSafeIds.has(tileId)) {
    return {
      score: 100,
      level: "safe",
      reasons: ["立直后他家通过牌（100%安牌）"],
    };
  }

  let worstScore = 100;
  for (const river of activeThreats) {
    const riverIds = new Set(river.map((t) => (typeof t === "number" ? t : t.id)));
    let s = 35;

    if (riverIds.has(tileId)) {
      s = 100;
      reasons.push("该立直家的现物");
    } else if (isHonor(tileId)) {
      if (visibleCounts[tileId] >= 3) {
        s = 94;
        reasons.push("三现字牌（几乎绝对安全）");
      } else if (visibleCounts[tileId] === 2) {
        s = 82;
        reasons.push("两现字牌");
      } else if (visibleCounts[tileId] === 1) {
        s = 68;
        reasons.push("一现字牌");
      } else {
        s = 50;
        reasons.push("生张字牌（谨防双碰/单骑）");
      }
    } else {
      const suitBase = Math.floor(tileId / 9) * 9;
      const rank = (tileId % 9) + 1;
      const has = (r) => r >= 1 && r <= 9 && riverIds.has(suitBase + r - 1);
      const vis = (r) => (r >= 1 && r <= 9 ? visibleCounts[suitBase + r - 1] : 0);

      const sujiSafe =
        (rank === 1 && has(4)) ||
        (rank === 2 && has(5)) ||
        (rank === 3 && has(6)) ||
        (rank === 4 && has(1) && has(7)) ||
        (rank === 5 && has(2) && has(8)) ||
        (rank === 6 && has(3) && has(9)) ||
        (rank === 7 && has(4)) ||
        (rank === 8 && has(5)) ||
        (rank === 9 && has(6));

      // Kabe (wall / no-chance / one-chance) evaluation across 1/2/3 and 7/8/9
      let kabeScore = 0;
      let kabeReason = "";
      if (rank === 1) {
        if (vis(2) >= 4) { kabeScore = 88; kabeReason = "2绝壁（1无两面/嵌张）"; }
        else if (vis(3) >= 4) { kabeScore = 82; kabeReason = "3绝壁（1无两面）"; }
        else if (vis(2) >= 3 && vis(1) >= 3) { kabeScore = 80; kabeReason = "2强壁+1三现"; }
      } else if (rank === 9) {
        if (vis(8) >= 4) { kabeScore = 88; kabeReason = "8绝壁（9无两面/嵌张）"; }
        else if (vis(7) >= 4) { kabeScore = 82; kabeReason = "7绝壁（9无两面）"; }
        else if (vis(8) >= 3 && vis(9) >= 3) { kabeScore = 80; kabeReason = "8强壁+9三现"; }
      } else if (rank === 2) {
        if (vis(3) >= 4) { kabeScore = 86; kabeReason = "3绝壁（2无两面/嵌张）"; }
        else if (vis(3) >= 3 && vis(2) >= 3) { kabeScore = 78; kabeReason = "3壁+2三现（较安全）"; }
        else if (vis(4) >= 4) { kabeScore = 70; kabeReason = "4绝壁（2无34两面）"; }
      } else if (rank === 8) {
        if (vis(7) >= 4) { kabeScore = 86; kabeReason = "7绝壁（8无两面/嵌张）"; }
        else if (vis(7) >= 3 && vis(8) >= 3) { kabeScore = 78; kabeReason = "7壁+8三现（较安全）"; }
        else if (vis(6) >= 4) { kabeScore = 70; kabeReason = "6绝壁（8无67两面）"; }
      } else if (rank === 3 && vis(4) >= 4) {
        kabeScore = 74; kabeReason = "4绝壁（3无45两面）";
      } else if (rank === 7 && vis(6) >= 4) {
        kabeScore = 74; kabeReason = "6绝壁（7无56两面）";
      }

      if (sujiSafe && kabeScore >= 80) {
        s = Math.max(isTerminal(tileId) ? 86 : 80, kabeScore);
        reasons.push(`筋牌+${kabeReason}`);
      } else if (kabeScore >= (sujiSafe ? (isTerminal(tileId) ? 84 : 74) : 70)) {
        s = kabeScore;
        reasons.push(kabeReason);
      } else if (sujiSafe) {
        s = isTerminal(tileId) ? 84 : 74;
        reasons.push("筋牌（两面听牌安全）");
      } else if (isTerminal(tileId)) {
        s = 56;
        reasons.push("无筋幺九");
      } else if (rank >= 4 && rank <= 6) {
        s = 22;
        reasons.push("无筋中张456（高危）");
      } else {
        s = 34;
        reasons.push("无筋2378（中危）");
      }
    }

    if (s < worstScore) worstScore = s;
  }

  return {
    score: worstScore,
    level: worstScore >= 80 ? "safe" : worstScore >= 55 ? "caution" : "danger",
    reasons: [...new Set(reasons)],
  };
}

export function riichiAvailable(table) {
  return !table.melds?.self?.length && !table.riichiPlayers?.includes("self") &&
    (table.scores?.self ?? 25000) >= 1000 && (table.remainingTiles ?? 70) >= 4 &&
    table.availableActions?.includes("riichi") === true;
}

export function evaluateTable(tableState = {}, options = {}) {
  const profileKey = options.profile || tableState.profile || "balanced";
  if (!Object.hasOwn(STRATEGY_PROFILES, profileKey)) throw new Error(`无效策略：${profileKey}`);
  const profile = STRATEGY_PROFILES[profileKey];
  const { closedTiles, drawn, allHandTiles } = readHand(tableState);
  const handSlots = closedTiles.map((t) => tileCodeToMeta(t.code));
  const sortedHand = sortTiles(handSlots);
  const selfMelds = Array.isArray(tableState.melds?.self) ? tableState.melds.self : [];
  const openMelds = selfMelds.length;
  const openMeldTiles = selfMelds.flatMap((m) => parseTiles(m.tiles || m));
  const expectedClosed13 = 13 - openMelds * 3;
  const counts = tilesToCounts(allHandTiles);
  const visibleCounts = tilesToCounts(visibleTiles(tableState, allHandTiles));

  const doraIndicators = parseTiles(tableState.doraIndicators || []);
  const doraIds = doraIndicators.map((t) => doraIndicatorToDora(t.id));
  const roundWindId = windCodeToTileId(tableState.roundWind || "E");
  const seatWindId = windCodeToTileId(tableState.seatWind || "E");
  const isDealer = seatWindId === 27;
  const yakuhaiHanMap = new Map([
    [31, 1],
    [32, 1],
    [33, 1],
  ]);
  yakuhaiHanMap.set(roundWindId, (yakuhaiHanMap.get(roundWindId) || 0) + 1);
  yakuhaiHanMap.set(seatWindId, (yakuhaiHanMap.get(seatWindId) || 0) + 1);
  const yakuhaiIds = new Set(yakuhaiHanMap.keys());
  const totalRedDora =
    allHandTiles.filter((t) => t.isRed).length +
    openMeldTiles.filter((t) => t.isRed).length;
  const remainingTiles = Number.isFinite(tableState.remainingTiles)
    ? tableState.remainingTiles
    : 50;

  const riichiSeats = new Set(tableState.riichiPlayers || []);
  const opponentSeats = ["right", "across", "left"];
  const riichiRivers = opponentSeats
    .filter((seat) => riichiSeats.has(seat))
    .map((seat) => parseTiles(tableState.discards?.[seat] || []));

  const selfRiverIds = new Set(parseTiles(tableState.discards?.self || []).map((t) => t.id));
  const postRiichiSafeIds = new Set(parseTiles(tableState.postRiichiSafeTiles || []).map((t) => t.id));
  const openMeldThreatSuits = detectOpenMeldSuitThreats(tableState);
  const currentShantenInfo = calculateShanten(counts, openMelds);

  if (allHandTiles.length <= expectedClosed13) {
    const ukeire = calculateUkeire(counts, visibleCounts, openMelds);
    const isFuriten = ukeire.shanten === 0 && ukeire.tiles.some((t) => selfRiverIds.has(t.id));
    const handValue = estimateHandValue({
      counts,
      redDoraCount: totalRedDora,
      doraIds,
      yakuhaiIds,
      yakuhaiHanMap,
      openMelds,
      shanten: ukeire.shanten,
      mode: ukeire.mode,
      isDealer,
      remainingTiles,
      openMeldTiles,
      selfMelds,
      ukeireTiles: ukeire.tiles,
    });
    const waitPtsText =
      handValue.exactTenpai && handValue.lowPoints !== handValue.highPoints
        ? `${handValue.lowPoints}~${handValue.highPoints}`
        : `${handValue.expectedPoints}`;
    const callAdvice = evaluateCallOpportunity(tableState, {
      counts,
      visibleCounts,
      openMelds,
      openMeldTiles,
      doraIds,
      yakuhaiIds,
      riichiThreatCount: riichiRivers.length,
      profile,
    });
    return {
      phase: "waiting",
      profile: profile.id,
      posture: riichiRivers.length > 0 && ukeire.shanten >= 2 ? "fold" : "push",
      canTsumo: false,
      openMelds,
      handCount: allHandTiles.length,
      handSlots,
      sortedHand,
      tsumoTile: null,
      dora: doraIds.map((id) => tileCodeToMeta(id)),
      currentShanten: currentShantenInfo,
      handValue,
      ukeire,
      isFuriten,
      riichiThreatCount: riichiRivers.length,
      recommendations: [],
      callAdvice,
      topAction:
        callAdvice && tableState.availableActions?.includes(callAdvice.recommended)
          ? {
              type: callAdvice.recommended,
              summary: callAdvice.reason,
            }
          : ukeire.shanten === 0
            ? {
                type: "wait",
                summary: isFuriten
                  ? `听牌中（振听！仅可自摸），预估 ${waitPtsText} 点(${handValue.tier})，有效牌 ${ukeire.totalRemaining} 枚`
                  : `听牌中（预估 ${waitPtsText} 点·${handValue.tier}），等待 ${ukeire.tiles.map((t) => t.label).join(" / ")}（共 ${ukeire.totalRemaining} 枚）`,
              }
            : {
                type: "wait",
                summary: `${ukeire.shanten} 向听，预估 ${handValue.expectedPoints} 点(${handValue.tier})，有效进张 ${ukeire.totalRemaining} 枚`,
              },
    };
  }

  const canTsumo = currentShantenInfo.shanten === -1 && tableState.availableActions?.includes("tsumo") === true;
  const locked = riichiSeats.has("self");
  if (locked && !drawn) throw new Error("立直后请单独提供摸牌 tsumo");

  const seenKey = new Set();
  const candidates = [];

  // A confirmed win needs no discard ranking; after riichi only the draw can be cut.
  const firstSlot = locked ? closedTiles.length : 0;
  for (let idx = firstSlot; !canTsumo && idx < allHandTiles.length; idx++) {
    const tile = allHandTiles[idx];
    const dedupKey = `${tile.id}:${tile.isRed ? 1 : 0}`;
    if (seenKey.has(dedupKey)) continue;
    seenKey.add(dedupKey);

    const nextCounts = counts.slice();
    nextCounts[tile.id]--;
    const ukeire = calculateUkeire(nextCounts, visibleCounts, openMelds);

    const isFuriten =
      ukeire.shanten === 0 &&
      ukeire.tiles.some((u) => u.id === tile.id || selfRiverIds.has(u.id));

    const safety = estimateTileSafety(tile.id, {
      riichiRivers,
      visibleCounts,
      postRiichiSafeIds,
      openMeldThreatSuits,
    });

    const doraCountInDiscarded =
      doraIds.filter((d) => d === tile.id).length + (tile.isRed ? 1 : 0);

    const value = estimateHandValue({
      counts: nextCounts,
      redDoraCount: Math.max(0, totalRedDora - (tile.isRed ? 1 : 0)),
      doraIds,
      yakuhaiIds,
      yakuhaiHanMap,
      openMelds,
      shanten: ukeire.shanten,
      mode: ukeire.mode,
      isDealer,
      remainingTiles,
      openMeldTiles,
      selfMelds,
      ukeireTiles: ukeire.tiles,
    });

    let shapeBonus = 0;
    const notes = [];
    const yakuhaiHan = yakuhaiHanMap.get(tile.id) || 0;

    if (doraCountInDiscarded > 0) {
      shapeBonus -= doraCountInDiscarded * 16;
      notes.push(`会切出 ${doraCountInDiscarded} 番宝牌`);
    }
    if (counts[tile.id] === 3 && ukeire.shanten >= currentShantenInfo.shanten) {
      shapeBonus -= 22;
      notes.push("拆分已成型暗刻");
    }
    if (yakuhaiHan > 0 && counts[tile.id] >= 2) {
      shapeBonus -= yakuhaiHan >= 2 ? 18 : 10;
      notes.push(yakuhaiHan >= 2 ? "拆分连风役牌对子" : "拆分役牌对子");
    } else if (yakuhaiHan > 0 && counts[tile.id] === 1) {
      shapeBonus -= yakuhaiHan >= 2 ? 5 : 2;
      if (yakuhaiHan >= 2) notes.push("切出孤张连风牌（2番潜力）");
    }
    const hasAdjacentNeighbor =
      tile.id < 27 &&
      (((tile.id % 9) > 0 && counts[tile.id - 1] > 0) ||
        ((tile.id % 9) < 8 && counts[tile.id + 1] > 0));
    const hasTwoStepNeighbor =
      tile.id < 27 &&
      (((tile.id % 9) > 1 && counts[tile.id - 2] > 0) ||
        ((tile.id % 9) < 7 && counts[tile.id + 2] > 0));
    if (
      isTerminalOrHonor(tile.id) &&
      counts[tile.id] === 1 &&
      yakuhaiHan === 0 &&
      !hasAdjacentNeighbor
    ) {
      shapeBonus += 4;
      notes.push("整理孤张客风/幺九");
    }
    if (isSimple(tile.id) && counts[tile.id] === 1 && !hasAdjacentNeighbor && !hasTwoStepNeighbor) {
      shapeBonus -= 2;
    }
    if (isFuriten) {
      shapeBonus -= 18;
      notes.push("注意：振听风险");
    } else if (ukeire.shanten === 1) {
      // ISS-07: Penalize 1-shanten taatsu whose key draws are already in our own river (leads to furiten tenpai)
      const furitenWaitTiles = ukeire.tiles.filter(
        (u) => u.id === tile.id || selfRiverIds.has(u.id)
      );
      if (furitenWaitTiles.length > 0) {
        shapeBonus -= furitenWaitTiles.length * 10;
        notes.push("注意：潜在振听搭子");
      }
    }

    const facingRiichi = riichiRivers.length > 0;
    const facingOpenThreat = !facingRiichi && openMeldThreatSuits.size > 0;
    const baseFoldPressure =
      facingRiichi && ukeire.shanten >= 2
        ? 1.5
        : facingRiichi && ukeire.shanten === 1 && ukeire.totalRemaining < 12
          ? 0.9
          : facingRiichi
            ? 0.45
            : facingOpenThreat && ukeire.shanten === 0
              ? 0.35
              : facingOpenThreat
                ? 0.22
                : 0.12;
    const foldPressure = baseFoldPressure * profile.foldMultiplier;

    const shantenScore = (8 - ukeire.shanten) * 115 * profile.speedWeight;
    const ukeireUnit =
      ukeire.shanten === 0
        ? 5.0
        : facingRiichi && ukeire.shanten >= 2
          ? 0.6
          : 1.8;
    const ukeireScore = ukeire.totalRemaining * ukeireUnit * profile.speedWeight;
    // Expected points EV component (scaled so Mangan/Haneman/Baiman leaps matter clearly)
    const pointsScore = (value.expectedPoints / 260) * profile.pointsWeight;
    const bigHandScore = value.bigHandBonus * 0.45 * profile.bigHandWeight;
    const safetyScore = safety.score * foldPressure;

    const totalScore = Number(
      (shantenScore + ukeireScore + pointsScore + bigHandScore + safetyScore + shapeBonus).toFixed(1)
    );

    const canRiichi = riichiAvailable(tableState) && ukeire.shanten === 0;
    const isTsumoTile = Boolean(drawn) && idx === closedTiles.length;
    const meta = tileCodeToMeta(tile.code);

    candidates.push({
      tileIndex: idx,
      isTsumoTile,
      code: tile.code,
      id: tile.id,
      isRed: tile.isRed,
      label: meta.label,
      unicode: meta.unicode,
      shanten: ukeire.shanten,
      mode: ukeire.mode,
      ukeireCount: ukeire.totalRemaining,
      ukeireTiles: ukeire.tiles,
      isFuriten,
      canRiichi,
      safety,
      value,
      doraLost: doraCountInDiscarded,
      score: totalScore,
      notes,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];

  let posture = "push";
  if (canTsumo) {
    posture = "win";
  } else if (
    riichiRivers.length > 0 &&
    best &&
    best.shanten >= 2 &&
    !(profile.id === "max-score" && best.value.expectedPoints >= 12000)
  ) {
    posture = "fold";
  } else if (riichiRivers.length > 0 && best && best.shanten === 1 && best.ukeireCount < 10) {
    posture = "cautious";
  }

  const bestPtsText =
    best?.value?.exactTenpai && best.value.lowPoints !== best.value.highPoints
      ? `${best.value.lowPoints}~${best.value.highPoints}`
      : `${best?.value?.expectedPoints ?? 0}`;

  let topAction;
  if (canTsumo) {
    topAction = {
      type: "tsumo",
      summary: "已和牌（-1向听），建议立即点击【自摸】！",
    };
  } else if (currentShantenInfo.shanten === -1 && (openMelds === 0 || tableState.availableActions == null)) {
    topAction = { type: "wait", summary: "牌形已完成，请核实自摸按钮和役种" };
  } else if (best?.canRiichi && !best.isFuriten && best.ukeireCount >= 3) {
    topAction = {
      type: "riichi",
      tile: best.code,
      tileIndex: best.tileIndex,
      isTsumoTile: best.isTsumoTile,
      summary: `建议【立直】并切 ${best.label}（${best.code}）· 预估 ${bestPtsText}点(${best.value.tier})，听 ${best.ukeireTiles.map((t) => t.label).join("/")} 共 ${best.ukeireCount} 枚`,
    };
  } else if (posture === "fold" && best) {
    const safest = candidates.sort(
      (a, b) => b.safety.score - a.safety.score || b.score - a.score
    )[0];
    topAction = {
      type: "discard",
      tile: safest.code,
      tileIndex: safest.tileIndex,
      isTsumoTile: safest.isTsumoTile,
      summary: `他家立直且本手 ${best.shanten} 向听，建议弃和切最安全牌 ${safest.label}（安全度 ${safest.safety.score}）`,
    };
  } else if (best) {
    const routeText =
      best.value.routes.length > 0
        ? ` · 路线:${best.value.routes.slice(0, 2).map((r) => r.name).join("/")}`
        : "";
    topAction = {
      type: "discard",
      tile: best.code,
      tileIndex: best.tileIndex,
      isTsumoTile: best.isTsumoTile,
      summary: `推荐切 ${best.label}（${best.code}）→ ${best.shanten === 0 ? "听牌" : `${best.shanten}向听`}，预估 ${bestPtsText}点(${best.value.tier})，进张 ${best.ukeireCount} 枚${routeText}`,
    };
  } else {
    topAction = { type: "wait", summary: "手牌为空，请先同步牌桌状态" };
  }

  return {
    phase: "discard",
    profile: profile.id,
    posture,
    canTsumo,
    openMelds,
    handCount: allHandTiles.length,
    handSlots,
    sortedHand,
    tsumoTile: drawn ? tileCodeToMeta(drawn.code) : null,
    dora: doraIds.map((id) => tileCodeToMeta(id)),
    currentShanten: currentShantenInfo,
    riichiThreatCount: riichiRivers.length,
    recommendations: candidates.slice(0, 6),
    topAction,
    callAdvice: null,
  };
}

function hasOpenYakuPath(afterCounts, openMeldTiles, claimedId, yakuhaiIds) {
  const full = afterCounts.slice();
  for (const t of openMeldTiles) {
    if (t && Number.isInteger(t.id)) full[t.id]++;
  }
  // 1) Yakuhai triplet or pair already present
  for (const yId of yakuhaiIds) {
    if (full[yId] >= 2) return true;
  }
  // 2) Tanyao path: no terminal/honor in claimed tile or existing melds, and <= 1 terminal/honor left
  const meldHasYaochuu =
    isTerminalOrHonor(claimedId) || openMeldTiles.some((t) => isTerminalOrHonor(t.id));
  if (!meldHasYaochuu) {
    let closedYaochuu = 0;
    for (let id = 0; id < 34; id++) {
      if (isTerminalOrHonor(id)) closedYaochuu += afterCounts[id];
    }
    if (closedYaochuu <= 1) return true;
  }
  // 3) Honitsu / Chinitsu flush path (>= 10 tiles in one suit + honors including the call)
  const suitTotals = [0, 0, 0];
  let honorTotal = 0;
  for (let id = 0; id < 34; id++) {
    const c = full[id] + (id === claimedId ? 3 : 0);
    if (id < 27) suitTotals[Math.floor(id / 9)] += c;
    else honorTotal += c;
  }
  if (Math.max(...suitTotals) + honorTotal >= 11) return true;
  return false;
}

function evaluateCallOpportunity(tableState, ctx) {
  const actions = (tableState.availableActions || []).map((a) => String(a).toLowerCase());
  if (actions.length === 0) return null;

  if (actions.includes("ron")) {
    return {
      recommended: "ron",
      reason: "可荣和，优先直接和牌锁定点数。",
    };
  }
  const claimedTileList = parseTiles(tableState.lastDiscard ? [tableState.lastDiscard] : []);
  const claimed = claimedTileList[0];
  if (!claimed) return null;

  const baseShanten = calculateShanten(ctx.counts, ctx.openMelds).shanten;
  const openMeldTiles = ctx.openMeldTiles || [];

  if (actions.includes("pon") && ctx.counts[claimed.id] >= 2) {
    const afterPon = ctx.counts.slice();
    afterPon[claimed.id] -= 2;
    const ponShanten = calculateShanten(afterPon, ctx.openMelds + 1).shanten;
    const isYakuhai = ctx.yakuhaiIds.has(claimed.id);
    const isDora = ctx.doraIds.includes(claimed.id);

    if (isYakuhai && (ponShanten <= baseShanten || baseShanten <= 2)) {
      return {
        recommended: "pon",
        reason: `碰役牌 ${tileCodeToMeta(claimed.id).label} 直接确保有役，推进至 ${ponShanten} 向听。`,
      };
    }
    if (
      isDora &&
      ponShanten < baseShanten &&
      ctx.riichiThreatCount === 0 &&
      hasOpenYakuPath(afterPon, openMeldTiles, claimed.id, ctx.yakuhaiIds)
    ) {
      return {
        recommended: "pon",
        reason: `碰宝牌 ${tileCodeToMeta(claimed.id).label} 具备明确副露役种并推进至 ${ponShanten} 向听。`,
      };
    }
  }

  if (
    actions.includes("chi") &&
    ctx.openMelds > 0 &&
    baseShanten <= 2 &&
    ctx.riichiThreatCount === 0 &&
    hasOpenYakuPath(ctx.counts, openMeldTiles, claimed.id, ctx.yakuhaiIds)
  ) {
    return {
      recommended: "chi",
      reason: `副露有役推进速度，可考虑吃 ${tileCodeToMeta(claimed.id).label} 加速听牌。`,
    };
  }

  if (actions.some((a) => ["chi", "pon", "kan"].includes(a))) {
    return {
      recommended: "skip",
      reason:
        ctx.riichiThreatCount > 0
          ? "他家立直中，保持门清与防守灵活性，建议【跳过】。"
          : "副露缺乏明确役种或门清立直收益更高，建议【跳过】。",
    };
  }

  return null;
}
