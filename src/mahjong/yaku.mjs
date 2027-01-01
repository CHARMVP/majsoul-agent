/**
 * Riichi Mahjong Yaku potential, Han/Points estimation, and Big-Hand route detector.
 *
 * Designed to pair with shanten/ukeire so the agent can evaluate expected points (EV)
 * and actively pursue Mangan / Haneman / Baiman / Yakuman routes when appropriate.
 */

import {
  YAOCHUU_IDS,
  isHonor,
  isSimple,
  isTerminal,
  isTerminalOrHonor,
} from "./tiles.mjs";

export const STRATEGY_PROFILES = {
  balanced: {
    id: "balanced",
    label: "段位均衡 (Balanced EV)",
    speedWeight: 1.0,
    pointsWeight: 0.9,
    bigHandWeight: 0.65,
    foldMultiplier: 1.0,
  },
  "big-hand": {
    id: "big-hand",
    label: "高打点进攻 (Big Hand)",
    speedWeight: 0.85,
    pointsWeight: 1.55,
    bigHandWeight: 1.4,
    foldMultiplier: 0.72,
  },
  "max-score": {
    id: "max-score",
    label: "极限大牌 / 役满倾向 (Max Score)",
    speedWeight: 0.65,
    pointsWeight: 2.2,
    bigHandWeight: 2.35,
    foldMultiplier: 0.45,
  },
};

/**
 * Converts Han (assuming standard 30-40 fu for non-mangan hands) to expected Ron/Tsumo points.
 */
export function hanToPoints(han, isDealer = false) {
  const mult = isDealer ? 1.5 : 1.0;
  if (han <= 0) return 0;
  if (han === 1) return Math.ceil((1300 * mult) / 100) * 100;
  if (han === 2) return Math.ceil((2600 * mult) / 100) * 100;
  if (han === 3) return Math.ceil((5200 * mult) / 100) * 100;
  if (han <= 5) return Math.round(8000 * mult); // Mangan
  if (han <= 7) return Math.round(12000 * mult); // Haneman
  if (han <= 10) return Math.round(16000 * mult); // Baiman
  if (han <= 12) return Math.round(24000 * mult); // Sanbaiman
  return Math.round(32000 * mult); // Yakuman
}

export function getPointsTierLabel(points, isDealer = false) {
  const normalized = isDealer ? points / 1.5 : points;
  if (normalized >= 32000) return "役满";
  if (normalized >= 24000) return "三倍满";
  if (normalized >= 16000) return "倍满";
  if (normalized >= 12000) return "跳满";
  if (normalized >= 8000) return "满贯";
  if (normalized >= 5200) return "3番";
  if (normalized >= 2600) return "2番";
  return "1番";
}

/**
 * Analyzes a remaining closed hand (`counts[34]`) + red dora count + context to estimate:
 * - Likely han & expected score
 * - Active high-value yaku/big-hand routes (Honitsu, Chinitsu, Sanshoku, Ittsu, Chiitoitsu, Toitoi, Yakuman)
 * - Route bonus score for discard ranking
 */
export function estimateHandValue({
  counts,
  redDoraCount = 0,
  doraIds = [],
  yakuhaiIds = new Set(),
  yakuhaiHanMap = null,
  openMelds = 0,
  shanten = 2,
  mode = "standard",
  isDealer = false,
  remainingTiles = 50,
  openMeldTiles = [],
  ukeireTiles = [],
}) {
  const isClosed = openMelds === 0;
  const routes = [];
  let estimatedHan = 0;

  // Normalize yakuhai han weights (double wind = 2 han, single wind/dragon = 1 han)
  const yakuMap =
    yakuhaiHanMap instanceof Map
      ? yakuhaiHanMap
      : new Map([...yakuhaiIds].map((id) => [id, 1]));

  // Count total tiles by suit (including open melds for flush / tanyao detection)
  const fullCounts = counts.slice();
  for (const t of openMeldTiles) {
    if (t && Number.isInteger(t.id)) fullCounts[t.id]++;
  }

  let suitTotals = [0, 0, 0];
  let honorTotal = 0;
  let terminalOrHonorTotal = 0;
  let pairs = 0;
  let triplets = 0;
  let doraHan = redDoraCount;

  for (let id = 0; id < 34; id++) {
    const c = fullCounts[id];
    if (c === 0) continue;
    if (id < 27) {
      suitTotals[Math.floor(id / 9)] += c;
    } else {
      honorTotal += c;
    }
    if (isTerminalOrHonor(id)) terminalOrHonorTotal += c;
    if (counts[id] >= 2) pairs++;
    if (counts[id] >= 3) triplets++;
    for (const dId of doraIds) {
      if (dId === id) doraHan += c;
    }
  }

  estimatedHan += doraHan;
  if (doraHan > 0) {
    routes.push({ name: `宝牌×${doraHan}`, han: doraHan, weight: doraHan * 8 });
  }

  // True multi-wait check (Pinfu requires at least 2 suited wait types, never a single kanchan/penchan/tanki)
  const waitIds = new Set(ukeireTiles.map((t) => t.id));
  const isMultiSuitedWait = ukeireTiles.length >= 2 && ukeireTiles.every((t) => t.id < 27);

  // Menzen Riichi baseline: 1.0 han (+0.25 expected ippatsu/tsumo/uradora only on good multi-wait tenpai)
  if (isClosed) {
    estimatedHan += shanten === 0 && isMultiSuitedWait ? 1.25 : 1.0;
  }

  // Yakuhai (respecting 2-han double wind when roundWind === seatWind)
  let yakuhaiTripletHan = 0;
  let yakuhaiPairHan = 0;
  for (const [yId, hanVal] of yakuMap.entries()) {
    if (fullCounts[yId] >= 3) yakuhaiTripletHan += hanVal;
    else if (counts[yId] === 2) yakuhaiPairHan += hanVal;
  }
  if (yakuhaiTripletHan > 0) {
    estimatedHan += yakuhaiTripletHan;
    routes.push({
      name: `役牌×${yakuhaiTripletHan}`,
      han: yakuhaiTripletHan,
      weight: yakuhaiTripletHan * 10,
    });
  } else if (yakuhaiPairHan > 0) {
    estimatedHan += 0.45 * yakuhaiPairHan;
  }

  // Tanyao (All Simples)
  if (terminalOrHonorTotal === 0) {
    estimatedHan += 1;
    routes.push({ name: "断幺九", han: 1, weight: 10 });
  } else if (terminalOrHonorTotal <= 2 && shanten >= 1) {
    estimatedHan += 0.3;
  }

  // Pinfu: at tenpai, requires closed, no triplets/honors, single pair, and genuine multi-suited wait
  if (isClosed && triplets === 0 && yakuhaiPairHan === 0 && mode === "standard" && pairs <= 1 && honorTotal === 0) {
    if (shanten === 0 && isMultiSuitedWait) {
      estimatedHan += 1.0;
      routes.push({ name: "平和好形", han: 1, weight: 9 });
    } else if (shanten === 1) {
      estimatedHan += 0.3;
    }
  }

  // Flush routes: Chinitsu (清一色 6/5 han) & Honitsu (混一色 3/2 han)
  const maxSuitCount = Math.max(...suitTotals);
  const maxSuitIdx = suitTotals.indexOf(maxSuitCount);
  const suitNames = ["万", "筒", "索"];
  const totalHand = suitTotals[0] + suitTotals[1] + suitTotals[2] + honorTotal;
  const offSuitDora = doraIds.some(
    (dId) => dId < 27 && Math.floor(dId / 9) !== maxSuitIdx && fullCounts[dId] > 0
  );

  if (maxSuitCount >= 10 && honorTotal === 0) {
    const han = isClosed ? 6 : 5;
    estimatedHan += han * (maxSuitCount / Math.max(1, totalHand));
    routes.push({
      name: `清一色(${suitNames[maxSuitIdx]})`,
      han,
      weight: 34 + (maxSuitCount - 10) * 10,
      isBigHand: true,
    });
  } else if (
    maxSuitCount + honorTotal >= (offSuitDora ? 10 : 9) &&
    maxSuitCount >= 6
  ) {
    const han = isClosed ? 3 : 2;
    const purity = (maxSuitCount + honorTotal) / Math.max(1, totalHand);
    if (purity >= 0.77 || (purity >= 0.7 && !offSuitDora && remainingTiles >= 45)) {
      estimatedHan += han * purity;
      routes.push({
        name: `混一色(${suitNames[maxSuitIdx]})`,
        han,
        weight: 22 + Math.max(0, maxSuitCount + honorTotal - 9) * 8,
        isBigHand: true,
      });
    }
  }

  // Sanshoku Doujun (三色同顺 2/1 han): require real completion at tenpai, or >= 8/9 when 1+ shanten
  let bestSanshokuCoverage = 0;
  let bestSanshokuStart = -1;
  let bestSanshokuReady = false;
  for (let start = 0; start <= 6; start++) {
    let covered = 0;
    let missingId = -1;
    for (let s = 0; s < 3; s++) {
      const base = s * 9 + start;
      for (let off = 0; off < 3; off++) {
        if (fullCounts[base + off] > 0) covered++;
        else missingId = base + off;
      }
    }
    const readyAtTenpai = covered === 9 || (covered === 8 && waitIds.has(missingId));
    if (covered > bestSanshokuCoverage || (covered === bestSanshokuCoverage && readyAtTenpai && !bestSanshokuReady)) {
      bestSanshokuCoverage = covered;
      bestSanshokuStart = start + 1;
      bestSanshokuReady = readyAtTenpai;
    }
  }
  if (shanten === 0 ? bestSanshokuReady : bestSanshokuCoverage >= 8) {
    const han = isClosed ? 2 : 1;
    estimatedHan += shanten === 0 ? han : han * 0.45;
    routes.push({
      name: `三色同顺(${bestSanshokuStart}${bestSanshokuStart + 1}${bestSanshokuStart + 2})`,
      han,
      weight: shanten === 0 ? 22 : 15,
      isBigHand: true,
    });
  }

  // Ittsu (一气通贯 2/1 han): require real completion at tenpai, or >= 8/9 when 1+ shanten
  for (let s = 0; s < 3; s++) {
    let distinctInSuit = 0;
    let missingId = -1;
    for (let r = 0; r < 9; r++) {
      if (fullCounts[s * 9 + r] > 0) distinctInSuit++;
      else missingId = s * 9 + r;
    }
    const readyAtTenpai = distinctInSuit === 9 || (distinctInSuit === 8 && waitIds.has(missingId));
    if (shanten === 0 ? readyAtTenpai : distinctInSuit >= 8) {
      const han = isClosed ? 2 : 1;
      estimatedHan += shanten === 0 ? han : han * 0.45;
      routes.push({
        name: `一气通贯(${suitNames[s]})`,
        han,
        weight: shanten === 0 ? 22 : 14,
        isBigHand: true,
      });
    }
  }

  // Chiitoitsu (七对子 2 han + high uradora ceiling): require genuine >=4 pairs (or 1-shanten/tenpai chiitoitsu),
  // NEVER tag a 2-pair 4-shanten hand just because standard shanten tied at 4!
  if (isClosed && (pairs >= 4 || (mode === "chiitoitsu" && shanten <= 1))) {
    estimatedHan = Math.max(estimatedHan, 2 + doraHan + 1.5);
    routes.push({
      name: "七对子",
      han: 2,
      weight: 18 + Math.max(0, pairs - 4) * 7,
      isBigHand: doraHan >= 2,
    });
  }

  // Toitoi / Sanankou / Suuankou (对对和 / 三暗刻 / 四暗刻)
  if (triplets >= 3 && isClosed) {
    const isSuuankouNear = triplets === 4 || (triplets === 3 && pairs >= 4);
    estimatedHan += isSuuankouNear ? 8 : 2;
    routes.push({
      name: isSuuankouNear ? "四暗刻(役满路线)" : "三暗刻",
      han: isSuuankouNear ? 13 : 2,
      weight: isSuuankouNear ? 55 : 24,
      isBigHand: true,
    });
  } else if (pairs + triplets >= 5 && openMelds > 0) {
    estimatedHan += 2;
    routes.push({ name: "对对和", han: 2, weight: 16, isBigHand: doraHan >= 2 });
  }

  // Daisangen (大三元) / Shousangen (小三元)
  const dragonPairs = [31, 32, 33].filter((id) => fullCounts[id] >= 2).length;
  const dragonTriplets = [31, 32, 33].filter((id) => fullCounts[id] >= 3).length;
  if (dragonPairs === 3) {
    const isYakuman = dragonTriplets >= 2;
    estimatedHan += isYakuman ? 10 : 4;
    routes.push({
      name: isYakuman ? "大三元(役满路线)" : "小三元/大三元",
      han: isYakuman ? 13 : 4,
      weight: isYakuman ? 60 : 32,
      isBigHand: true,
    });
  }

  // Kokushi Musou (国士无双)
  if (isClosed) {
    const yaochuuDistinct = YAOCHUU_IDS.filter((id) => counts[id] >= 1).length;
    if (mode === "kokushi" || yaochuuDistinct >= 9) {
      estimatedHan = Math.max(estimatedHan, 13);
      routes.push({
        name: `国士无双(${yaochuuDistinct}/13)`,
        han: 13,
        weight: 45 + (yaochuuDistinct - 9) * 15,
        isBigHand: true,
      });
    }
  }

  const roundedHan = Math.max(1, Math.round(estimatedHan));
  const expectedPoints = hanToPoints(roundedHan, isDealer);
  const tier = getPointsTierLabel(expectedPoints, isDealer);
  const bigHandBonus = routes.reduce((acc, r) => acc + (r.isBigHand ? r.weight : r.weight * 0.35), 0);

  return {
    estimatedHan: Number(estimatedHan.toFixed(1)),
    roundedHan,
    expectedPoints,
    tier,
    doraHan,
    routes,
    bigHandBonus: Number(bigHandBonus.toFixed(1)),
  };
}
