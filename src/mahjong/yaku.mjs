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
 * Exact Riichi Mahjong scoring formula for Ron given (han, fu, isDealer).
 * - 25 fu (Chiitoitsu): 1600 / 3200 / 6400 (non-dealer), 2400 / 4800 / 9600 (dealer)
 * - 30 fu (Pinfu / sequence hands): 1000 / 2000 / 3900 / 7700 (non-dealer), 1500 / 2900 / 5800 / 11600 (dealer)
 * - 40 fu (standard closed Ron with wait/triplet fu): 1300 / 2600 / 5200 / 8000 (non-dealer), 2000 / 3900 / 7700 / 12000 (dealer)
 */
export function hanFuToPoints(han, fu = 30, isDealer = false) {
  if (!Number.isFinite(han) || han <= 0) return 0;
  const mult = isDealer ? 1.5 : 1.0;
  if (han >= 13) return Math.round(32000 * mult); // Yakuman
  if (han >= 11) return Math.round(24000 * mult); // Sanbaiman
  if (han >= 8) return Math.round(16000 * mult); // Baiman
  if (han >= 6) return Math.round(12000 * mult); // Haneman
  if (han === 5) return Math.round(8000 * mult); // Mangan
  const effFu = fu === 25 ? 25 : Math.max(30, Math.ceil(fu / 10) * 10);
  const base = effFu * Math.pow(2, han + 2);
  if (base >= 2000) return Math.round(8000 * mult); // Mangan cap (e.g. 4h40f, 3h70f)
  const raw = base * (isDealer ? 6 : 4);
  return Math.ceil(raw / 100) * 100;
}

/**
 * Backward-compatible wrapper converting Han (defaulting to 40 fu) to expected Ron points.
 */
export function hanToPoints(han, isDealer = false, fu = 40) {
  return hanFuToPoints(han, fu, isDealer);
}

export function getPointsTierLabel(points, isDealer = false) {
  if (!points || points <= 0) return "无役";
  const normalized = isDealer ? points / 1.5 : points;
  if (normalized >= 32000) return "役满";
  if (normalized >= 24000) return "三倍满";
  if (normalized >= 16000) return "倍满";
  if (normalized >= 12000) return "跳满";
  if (normalized >= 8000) return "满贯";
  if (normalized >= 5200) return "3番+";
  if (normalized >= 2600) return "2~3番";
  if (normalized >= 1500) return "2番";
  return "1番";
}

const GREEN_TILE_IDS = new Set([19, 20, 21, 23, 25, 32]); // 2s,3s,4s,6s,8s,6z(发)

function parseSelfMelds(selfMelds = [], openMeldTiles = [], openMelds = 0) {
  const parsed = [];
  if (Array.isArray(selfMelds) && selfMelds.length > 0) {
    for (const m of selfMelds) {
      const rawTiles = Array.isArray(m?.tiles) ? m.tiles : Array.isArray(m) ? m : [];
      const ids = rawTiles
        .map((t) => {
          if (typeof t === "number") return t;
          if (t && Number.isInteger(t.id)) return t.id;
          if (typeof t === "string") {
            const c = t.trim().toLowerCase();
            const n = c[0] === "0" ? 5 : Number(c[0]);
            const s = c[1];
            if (s === "m") return n - 1;
            if (s === "p") return 9 + n - 1;
            if (s === "s") return 18 + n - 1;
            if (s === "z") return 27 + n - 1;
          }
          return -1;
        })
        .filter((id) => id >= 0 && id < 34)
        .sort((a, b) => a - b);
      if (ids.length === 4 && ids.every((x) => x === ids[0])) {
        parsed.push({ kind: "kan", id: ids[0], open: m?.closed === true || m?.type === "ankan" ? false : true });
      } else if (ids.length === 3 && ids[0] === ids[1] && ids[1] === ids[2]) {
        parsed.push({ kind: "pon", id: ids[0], open: true });
      } else if (ids.length === 3 && ids[0] < 27 && ids[1] === ids[0] + 1 && ids[2] === ids[0] + 2) {
        parsed.push({ kind: "chi", id: ids[0], open: true });
      }
    }
    return parsed;
  }
  if (openMelds > 0 && Array.isArray(openMeldTiles) && openMeldTiles.length >= 3) {
    for (let i = 0; i + 2 < openMeldTiles.length; i += 3) {
      const ids = [openMeldTiles[i]?.id, openMeldTiles[i + 1]?.id, openMeldTiles[i + 2]?.id]
        .filter((x) => Number.isInteger(x))
        .sort((a, b) => a - b);
      if (ids.length !== 3) continue;
      if (ids[0] === ids[1] && ids[1] === ids[2]) parsed.push({ kind: "pon", id: ids[0], open: true });
      else if (ids[0] < 27 && ids[1] === ids[0] + 1 && ids[2] === ids[0] + 2) parsed.push({ kind: "chi", id: ids[0], open: true });
    }
  }
  return parsed;
}

function decomposeClosedMelds(counts, needMelds, startId = 0, acc = [], out = []) {
  if (acc.length === needMelds) {
    out.push(acc.slice());
    return;
  }
  let id = startId;
  while (id < 34 && counts[id] === 0) id++;
  if (id >= 34) return;
  if (counts[id] >= 3) {
    counts[id] -= 3;
    acc.push({ kind: "koutsu", id, open: false });
    decomposeClosedMelds(counts, needMelds, id, acc, out);
    acc.pop();
    counts[id] += 3;
  }
  if (id < 27 && id % 9 <= 6 && counts[id + 1] > 0 && counts[id + 2] > 0) {
    counts[id]--;
    counts[id + 1]--;
    counts[id + 2]--;
    acc.push({ kind: "shuntsu", id, open: false });
    decomposeClosedMelds(counts, needMelds, id, acc, out);
    acc.pop();
    counts[id]++;
    counts[id + 1]++;
    counts[id + 2]++;
  }
}

function enumerateStandardHands(counts14, needMelds) {
  const results = [];
  for (let pairId = 0; pairId < 34; pairId++) {
    if (counts14[pairId] < 2) continue;
    counts14[pairId] -= 2;
    const meldSets = [];
    decomposeClosedMelds(counts14, needMelds, 0, [], meldSets);
    counts14[pairId] += 2;
    for (const melds of meldSets) {
      results.push({ pairId, closedMelds: melds });
    }
  }
  return results;
}

function meldTileIds(m) {
  if (m.kind === "chi" || m.kind === "shuntsu") return [m.id, m.id + 1, m.id + 2];
  if (m.kind === "kan") return [m.id, m.id, m.id, m.id];
  return [m.id, m.id, m.id];
}

function scoreSingleStandardInterpretation({
  pairId,
  closedMelds,
  calledMelds,
  winId,
  waitRole,
  waitMeldIdx,
  doraHanOnWin,
  yakuMap,
  isDealer,
  assumeRiichi,
}) {
  const isClosed = calledMelds.every((m) => !m.open);
  const allMelds = [...closedMelds, ...calledMelds];
  const allIds = [pairId, pairId];
  for (const m of allMelds) allIds.push(...meldTileIds(m));

  const yakuNames = [];
  let yakumanHan = 0;

  // Triplet/quad classification (for Ron, a triplet completed by winId counts as open!)
  let closedTripletCount = 0;
  let totalTripletCount = 0;
  let dragonTriplets = 0;
  let windTriplets = 0;

  for (let i = 0; i < allMelds.length; i++) {
    const m = allMelds[i];
    const isSeq = m.kind === "chi" || m.kind === "shuntsu";
    if (!isSeq) {
      totalTripletCount++;
      const ronCompleted = waitRole === "shanpon" && i === waitMeldIdx;
      const isClosedTriplet = !m.open && !ronCompleted;
      if (isClosedTriplet) closedTripletCount++;
      if (m.id >= 31 && m.id <= 33) dragonTriplets++;
      if (m.id >= 27 && m.id <= 30) windTriplets++;
    }
  }

  // Yakuman checks
  if (isClosed && closedTripletCount === 4 && waitRole === "tanki") {
    yakumanHan += 13;
    yakuNames.push("四暗刻");
  }
  if (dragonTriplets === 3) {
    yakumanHan += 13;
    yakuNames.push("大三元");
  }
  if (windTriplets === 4) {
    yakumanHan += 13;
    yakuNames.push("大四喜");
  } else if (windTriplets === 3 && pairId >= 27 && pairId <= 30) {
    yakumanHan += 13;
    yakuNames.push("小四喜");
  }
  if (allIds.every((id) => isHonor(id))) {
    yakumanHan += 13;
    yakuNames.push("字一色");
  }
  if (allIds.every((id) => isTerminal(id))) {
    yakumanHan += 13;
    yakuNames.push("清老头");
  }
  if (allIds.every((id) => GREEN_TILE_IDS.has(id))) {
    yakumanHan += 13;
    yakuNames.push("绿一色");
  }
  if (yakumanHan > 0) {
    const points = hanFuToPoints(yakumanHan, 30, isDealer);
    return { han: yakumanHan, yakuHan: yakumanHan, fu: 30, points, yakuNames };
  }

  let yakuHan = 0;

  if (isClosed && assumeRiichi) {
    yakuHan += 1;
    yakuNames.push("立直");
  }

  // Tanyao (断幺九)
  if (allIds.every((id) => isSimple(id))) {
    yakuHan += 1;
    yakuNames.push("断幺九");
  }

  // Pinfu (平和): closed, 4 sequences, non-yakuhai pair, ryanmen wait
  const allSequences = allMelds.every((m) => m.kind === "chi" || m.kind === "shuntsu");
  const pairYakuhaiHan = yakuMap.get(pairId) || 0;
  const isPinfu = isClosed && allSequences && pairYakuhaiHan === 0 && waitRole === "ryanmen";
  if (isPinfu) {
    yakuHan += 1;
    yakuNames.push("平和");
  }

  // Iipeikou / Ryanpeikou (一杯口 / 两杯口)
  if (isClosed) {
    const seqFreq = new Map();
    for (const m of closedMelds) {
      if (m.kind === "shuntsu") seqFreq.set(m.id, (seqFreq.get(m.id) || 0) + 1);
    }
    let identicalPairs = 0;
    for (const cnt of seqFreq.values()) identicalPairs += Math.floor(cnt / 2);
    if (identicalPairs === 2) {
      yakuHan += 3;
      yakuNames.push("两杯口");
    } else if (identicalPairs === 1) {
      yakuHan += 1;
      yakuNames.push("一杯口");
    }
  }

  // Yakuhai triplets (役牌 / 连风 2 番)
  let yakuhaiTotal = 0;
  for (const m of allMelds) {
    if (m.kind !== "chi" && m.kind !== "shuntsu") {
      const h = yakuMap.get(m.id) || 0;
      if (h > 0) yakuhaiTotal += h;
    }
  }
  if (yakuhaiTotal > 0) {
    yakuHan += yakuhaiTotal;
    yakuNames.push(`役牌×${yakuhaiTotal}`);
  }

  // Shousangen (小三元)
  if (dragonTriplets === 2 && pairId >= 31 && pairId <= 33) {
    yakuHan += 2;
    yakuNames.push("小三元");
  }

  // Sanshoku Doujun (三色同顺) & Ittsu (一气通贯)
  const seqSet = new Set(allMelds.filter((m) => m.kind === "chi" || m.kind === "shuntsu").map((m) => m.id));
  for (let r = 0; r <= 6; r++) {
    if (seqSet.has(r) && seqSet.has(9 + r) && seqSet.has(18 + r)) {
      yakuHan += isClosed ? 2 : 1;
      yakuNames.push("三色同顺");
      break;
    }
  }
  for (let s = 0; s < 3; s++) {
    if (seqSet.has(s * 9) && seqSet.has(s * 9 + 3) && seqSet.has(s * 9 + 6)) {
      yakuHan += isClosed ? 2 : 1;
      yakuNames.push("一气通贯");
      break;
    }
  }

  // Sanshoku Doukou (三色同刻)
  const tripSet = new Set(allMelds.filter((m) => m.kind !== "chi" && m.kind !== "shuntsu" && m.id < 27).map((m) => m.id));
  for (let r = 0; r < 9; r++) {
    if (tripSet.has(r) && tripSet.has(9 + r) && tripSet.has(18 + r)) {
      yakuHan += 2;
      yakuNames.push("三色同刻");
      break;
    }
  }

  // Toitoi (对对和) & Sanankou (三暗刻)
  if (totalTripletCount === 4) {
    yakuHan += 2;
    yakuNames.push("对对和");
  }
  if (closedTripletCount >= 3) {
    yakuHan += 2;
    yakuNames.push("三暗刻");
  }

  // Honroutou / Junchan / Chanta (混老头 / 纯全 / 混全)
  const hasAnyHonor = allIds.some((id) => isHonor(id));
  if (allIds.every((id) => isTerminalOrHonor(id))) {
    yakuHan += 2;
    yakuNames.push("混老头");
  } else if (totalTripletCount < 4) {
    const pairTerm = isTerminal(pairId);
    const pairTermHon = isTerminalOrHonor(pairId);
    const allMeldTerm = allMelds.every((m) => meldTileIds(m).some((id) => isTerminal(id)));
    const allMeldTermHon = allMelds.every((m) => meldTileIds(m).some((id) => isTerminalOrHonor(id)));
    if (pairTerm && allMeldTerm && !hasAnyHonor) {
      yakuHan += isClosed ? 3 : 2;
      yakuNames.push("纯全带幺九");
    } else if (pairTermHon && allMeldTermHon) {
      yakuHan += isClosed ? 2 : 1;
      yakuNames.push("混全带幺九");
    }
  }

  // Chinitsu / Honitsu (清一色 / 混一色)
  const suitsUsed = new Set(allIds.filter((id) => id < 27).map((id) => Math.floor(id / 9)));
  if (suitsUsed.size === 1) {
    if (!hasAnyHonor) {
      yakuHan += isClosed ? 6 : 5;
      yakuNames.push("清一色");
    } else {
      yakuHan += isClosed ? 3 : 2;
      yakuNames.push("混一色");
    }
  }

  if (yakuHan <= 0) {
    return { han: 0, yakuHan: 0, fu: 30, points: 0, yakuNames: [] };
  }

  // Exact Ron Fu calculation
  let fu = 20;
  if (isClosed) fu += 10; // Menzen Ron (+10; Pinfu Ron stays 20+10 = 30 fu!)
  if (pairYakuhaiHan > 0) fu += 2 * pairYakuhaiHan; // +2 yakuhai pair, +4 double-wind pair (Majsoul rule)
  if (waitRole === "kanchan" || waitRole === "penchan" || waitRole === "tanki") fu += 2;
  for (let i = 0; i < allMelds.length; i++) {
    const m = allMelds[i];
    if (m.kind === "chi" || m.kind === "shuntsu") continue;
    const isTermHon = isTerminalOrHonor(m.id);
    const ronCompleted = waitRole === "shanpon" && i === waitMeldIdx;
    const closedMeld = !m.open && !ronCompleted;
    if (m.kind === "kan") {
      fu += closedMeld ? (isTermHon ? 32 : 16) : (isTermHon ? 16 : 8);
    } else {
      fu += closedMeld ? (isTermHon ? 8 : 4) : (isTermHon ? 4 : 2);
    }
  }
  const roundedFu = isPinfu ? 30 : Math.max(30, Math.ceil(fu / 10) * 10);
  const totalHan = yakuHan + doraHanOnWin;
  const points = hanFuToPoints(totalHan, roundedFu, isDealer);
  return { han: totalHan, yakuHan, fu: roundedFu, points, yakuNames };
}

/**
 * Exact Riichi Mahjong Ron scorer for a single completed 14-tile hand (Takame / 高点法).
 */
export function scoreWinningHand({
  counts14,
  winId,
  calledMelds = [],
  baseDoraHan = 0,
  doraIds = [],
  yakuMap = new Map(),
  isDealer = false,
  assumeRiichi = true,
}) {
  const isClosed = calledMelds.every((m) => !m.open);
  const winDora = doraIds.filter((d) => d === winId).length;
  const doraHanOnWin = baseDoraHan + winDora;
  let best = { han: 0, yakuHan: 0, fu: 30, points: 0, yakuNames: [] };

  const consider = (cand) => {
    if (
      cand.points > best.points ||
      (cand.points === best.points && cand.han > best.han)
    ) {
      best = cand;
    }
  };

  // 1) Kokushi Musou
  if (isClosed && calledMelds.length === 0) {
    let allYao = true;
    let total = 0;
    for (let id = 0; id < 34; id++) {
      total += counts14[id];
      if (counts14[id] > 0 && !isTerminalOrHonor(id)) allYao = false;
    }
    if (allYao && total === 14 && YAOCHUU_IDS.every((id) => counts14[id] >= 1)) {
      consider({ han: 13, yakuHan: 13, fu: 30, points: hanFuToPoints(13, 30, isDealer), yakuNames: ["国士无双"] });
    }
  }

  // 2) Chiitoitsu (7 distinct pairs, fixed 25 fu)
  if (isClosed && calledMelds.length === 0) {
    let pairKinds = 0;
    let validChii = true;
    const presentIds = [];
    for (let id = 0; id < 34; id++) {
      if (counts14[id] === 2) {
        pairKinds++;
        presentIds.push(id);
      } else if (counts14[id] !== 0) {
        validChii = false;
      }
    }
    if (validChii && pairKinds === 7) {
      const yakuNames = ["七对子"];
      let yakuHan = 2;
      if (assumeRiichi) {
        yakuHan += 1;
        yakuNames.push("立直");
      }
      if (presentIds.every((id) => isSimple(id))) {
        yakuHan += 1;
        yakuNames.push("断幺九");
      }
      const hasHonor = presentIds.some((id) => isHonor(id));
      const suitsUsed = new Set(presentIds.filter((id) => id < 27).map((id) => Math.floor(id / 9)));
      if (presentIds.every((id) => isHonor(id))) {
        consider({ han: 13, yakuHan: 13, fu: 25, points: hanFuToPoints(13, 25, isDealer), yakuNames: ["字一色"] });
      } else {
        if (presentIds.every((id) => isTerminalOrHonor(id))) {
          yakuHan += 2;
          yakuNames.push("混老头");
        }
        if (suitsUsed.size === 1) {
          yakuHan += hasHonor ? 3 : 6;
          yakuNames.push(hasHonor ? "混一色" : "清一色");
        }
        const totalHan = yakuHan + doraHanOnWin;
        consider({ han: totalHan, yakuHan, fu: 25, points: hanFuToPoints(totalHan, 25, isDealer), yakuNames });
      }
    }
  }

  // 3) Standard 4-meld + 1-pair decompositions
  const needMelds = 4 - calledMelds.length;
  if (needMelds >= 0) {
    const decomps = enumerateStandardHands(counts14, needMelds);
    for (const { pairId, closedMelds } of decomps) {
      const roles = [];
      if (pairId === winId) roles.push({ waitRole: "tanki", waitMeldIdx: -1 });
      for (let i = 0; i < closedMelds.length; i++) {
        const m = closedMelds[i];
        if (m.kind === "koutsu" && m.id === winId) {
          roles.push({ waitRole: "shanpon", waitMeldIdx: i });
        } else if (m.kind === "shuntsu" && winId >= m.id && winId <= m.id + 2) {
          let waitRole = "ryanmen";
          if (winId === m.id + 1) waitRole = "kanchan";
          else if ((winId === m.id + 2 && m.id % 9 === 0) || (winId === m.id && m.id % 9 === 6)) {
            waitRole = "penchan";
          }
          roles.push({ waitRole, waitMeldIdx: i });
        }
      }
      for (const r of roles) {
        consider(
          scoreSingleStandardInterpretation({
            pairId,
            closedMelds,
            calledMelds,
            winId,
            waitRole: r.waitRole,
            waitMeldIdx: r.waitMeldIdx,
            doraHanOnWin,
            yakuMap,
            isDealer,
            assumeRiichi,
          })
        );
      }
    }
  }

  return best;
}

/**
 * Analyzes a remaining closed hand (`counts[34]`) + red dora count + context to estimate:
 * - At tenpai (shanten === 0): exact wait-by-wait Ron scoring (true Fu + full Yaku + Dora on wait -> low/high/weighted points + Dama points)
 * - Pre-tenpai (shanten >= 1): honest confirmed-han estimate with realistic Fu (no fractional rounding jumps or +1.5 Chiitoitsu inflation)
 * - Active high-value yaku/big-hand routes & bonus score for discard ranking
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
  selfMelds = [],
  ukeireTiles = [],
}) {
  const calledMelds = parseSelfMelds(selfMelds, openMeldTiles, openMelds);
  const isClosed = openMelds === 0 || (calledMelds.length > 0 && calledMelds.every((m) => !m.open));
  const routes = [];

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

  if (doraHan > 0) {
    routes.push({ name: `宝牌×${doraHan}`, han: doraHan, weight: doraHan * 8 });
  }

  // Exact wait-by-wait scoring when Tenpai (shanten === 0) and ukeireTiles are known!
  const closedTotal = counts.reduce((a, b) => a + b, 0);
  const expectedClosed13 = 13 - calledMelds.length * 3;
  if (shanten === 0 && Array.isArray(ukeireTiles) && ukeireTiles.length > 0 && closedTotal === expectedClosed13) {
    const waitScores = [];
    const damaScores = [];
    let weightSum = 0;
    let weightedPtsSum = 0;
    let weightedDamaSum = 0;
    let weightedHanSum = 0;
    let repFu = 30;
    const seenYaku = new Set();

    for (const wt of ukeireTiles) {
      const winId = wt?.id;
      if (!Number.isInteger(winId) || winId < 0 || winId >= 34) continue;
      const w = Math.max(1, Number(wt.remaining ?? 1));
      const counts14 = counts.slice();
      counts14[winId]++;
      const riichiRes = scoreWinningHand({
        counts14,
        winId,
        calledMelds,
        baseDoraHan: doraHan,
        doraIds,
        yakuMap,
        isDealer,
        assumeRiichi: isClosed,
      });
      const damaRes = isClosed
        ? scoreWinningHand({
            counts14,
            winId,
            calledMelds,
            baseDoraHan: doraHan,
            doraIds,
            yakuMap,
            isDealer,
            assumeRiichi: false,
          })
        : riichiRes;

      waitScores.push({ winId, w, ...riichiRes });
      damaScores.push({ winId, w, ...damaRes });
      weightSum += w;
      weightedPtsSum += riichiRes.points * w;
      weightedDamaSum += damaRes.points * w;
      weightedHanSum += riichiRes.han * w;
      repFu = riichiRes.fu;
      for (const yn of riichiRes.yakuNames) seenYaku.add(yn);
    }

    if (waitScores.length > 0 && weightSum > 0) {
      const lowPoints = Math.min(...waitScores.map((x) => x.points));
      const highPoints = Math.max(...waitScores.map((x) => x.points));
      const avgRaw = weightedPtsSum / weightSum;
      // Pick the actual wait point value closest to weighted average (or round to 100) so single-wait hands are 100% exact
      const expectedPoints =
        lowPoints === highPoints ? lowPoints : Math.round(avgRaw / 100) * 100;
      const damaLow = Math.min(...damaScores.map((x) => x.points));
      const damaPoints =
        damaLow === Math.max(...damaScores.map((x) => x.points))
          ? damaLow
          : Math.round(weightedDamaSum / weightSum / 100) * 100;
      const avgHan = weightedHanSum / weightSum;
      const roundedHan = Math.round(avgHan);

      const bigYakuSet = new Set(["混一色", "清一色", "三色同顺", "一气通贯", "七对子", "对对和", "三暗刻", "小三元", "混老头", "纯全带幺九", "混全带幺九", "两杯口", "四暗刻", "大三元", "国士无双", "字一色", "绿一色", "清老头", "小四喜", "大四喜"]);
      for (const yn of seenYaku) {
        if (yn === "立直") continue;
        const isBig = bigYakuSet.has(yn);
        routes.push({
          name: yn === "平和" ? "平和好形" : yn,
          han: isBig ? 2 : 1,
          weight: isBig ? 20 : 10,
          ...(isBig ? { isBigHand: true } : {}),
        });
      }

      const tier = getPointsTierLabel(expectedPoints, isDealer);
      const bigHandBonus = routes.reduce((acc, r) => acc + (r.isBigHand ? r.weight : r.weight * 0.35), 0);
      return {
        estimatedHan: Number(avgHan.toFixed(1)),
        roundedHan,
        fu: repFu,
        expectedPoints,
        lowPoints,
        highPoints,
        damaPoints,
        exactTenpai: true,
        tier,
        doraHan,
        routes,
        bigHandBonus: Number(bigHandBonus.toFixed(1)),
      };
    }
  }

  // Pre-tenpai (shanten >= 1) OR fallback when tenpai waits weren't supplied:
  // Track confirmed han honestly (NO fractional rounding jumps, NO +1.5 Chiitoitsu inflation!)
  let confirmedYakuHan = 0;
  let routePotentialHan = 0;

  // Menzen Riichi baseline (+1 han when closed)
  if (isClosed) {
    confirmedYakuHan += 1;
  }

  // Yakuhai triplets (confirmed) vs pairs (route potential only, NOT rounded into fake extra han!)
  let yakuhaiTripletHan = 0;
  let yakuhaiPairHan = 0;
  for (const [yId, hanVal] of yakuMap.entries()) {
    if (fullCounts[yId] >= 3) yakuhaiTripletHan += hanVal;
    else if (counts[yId] === 2) yakuhaiPairHan += hanVal;
  }
  if (yakuhaiTripletHan > 0) {
    confirmedYakuHan += yakuhaiTripletHan;
    routes.push({
      name: `役牌×${yakuhaiTripletHan}`,
      han: yakuhaiTripletHan,
      weight: yakuhaiTripletHan * 10,
    });
  } else if (yakuhaiPairHan > 0) {
    routePotentialHan += 0.35 * yakuhaiPairHan;
  }

  // Tanyao (confirmed only when 0 terminals/honors in hand+melds)
  if (terminalOrHonorTotal === 0) {
    confirmedYakuHan += 1;
    routes.push({ name: "断幺九", han: 1, weight: 10 });
  }

  // Pinfu (only route hint at 1-shanten when sequence-pure; never inflates pre-tenpai han!)
  const isSequencePure = isClosed && triplets === 0 && yakuhaiPairHan === 0 && mode === "standard" && pairs <= 1 && honorTotal === 0;
  if (isSequencePure && shanten === 1) {
    routePotentialHan += 0.3;
  }

  // Flush routes: Chinitsu (6/5) & Honitsu (3/2)
  const maxSuitCount = Math.max(...suitTotals);
  const maxSuitIdx = suitTotals.indexOf(maxSuitCount);
  const suitNames = ["万", "筒", "索"];
  const totalHand = suitTotals[0] + suitTotals[1] + suitTotals[2] + honorTotal;
  const offSuitDora = doraIds.some(
    (dId) => dId < 27 && Math.floor(dId / 9) !== maxSuitIdx && fullCounts[dId] > 0
  );

  if (maxSuitCount >= 10 && honorTotal === 0) {
    const han = isClosed ? 6 : 5;
    if (maxSuitCount >= 11 || maxSuitCount === totalHand) confirmedYakuHan += han;
    else routePotentialHan += han * 0.6;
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
      if (purity >= 0.92) confirmedYakuHan += han;
      else routePotentialHan += han * 0.5;
      routes.push({
        name: `混一色(${suitNames[maxSuitIdx]})`,
        han,
        weight: 22 + Math.max(0, maxSuitCount + honorTotal - 9) * 8,
        isBigHand: true,
      });
    }
  }

  // Sanshoku Doujun (三色同顺): confirmed at 9/9, potential at 8/9
  let bestSanshokuCoverage = 0;
  let bestSanshokuStart = -1;
  for (let start = 0; start <= 6; start++) {
    let covered = 0;
    for (let s = 0; s < 3; s++) {
      const base = s * 9 + start;
      for (let off = 0; off < 3; off++) {
        if (fullCounts[base + off] > 0) covered++;
      }
    }
    if (covered > bestSanshokuCoverage) {
      bestSanshokuCoverage = covered;
      bestSanshokuStart = start + 1;
    }
  }
  if (bestSanshokuCoverage >= 8) {
    const han = isClosed ? 2 : 1;
    if (bestSanshokuCoverage === 9) confirmedYakuHan += han;
    else routePotentialHan += han * 0.4;
    routes.push({
      name: `三色同顺(${bestSanshokuStart}${bestSanshokuStart + 1}${bestSanshokuStart + 2})`,
      han,
      weight: bestSanshokuCoverage === 9 ? 22 : 15,
      isBigHand: true,
    });
  }

  // Ittsu (一气通贯): confirmed at 9/9, potential at 8/9
  for (let s = 0; s < 3; s++) {
    let distinctInSuit = 0;
    for (let r = 0; r < 9; r++) {
      if (fullCounts[s * 9 + r] > 0) distinctInSuit++;
    }
    if (distinctInSuit >= 8) {
      const han = isClosed ? 2 : 1;
      if (distinctInSuit === 9) confirmedYakuHan += han;
      else routePotentialHan += han * 0.4;
      routes.push({
        name: `一气通贯(${suitNames[s]})`,
        han,
        weight: distinctInSuit === 9 ? 22 : 14,
        isBigHand: true,
      });
    }
  }

  // Chiitoitsu (七对子): real 2 han + Riichi 1 han at 25 fu (NEVER inflate by +1.5!)
  let isChiitoiMode = false;
  if (isClosed && (pairs >= 4 || (mode === "chiitoitsu" && shanten <= 1))) {
    isChiitoiMode = pairs >= 5 || mode === "chiitoitsu";
    if (isChiitoiMode) {
      confirmedYakuHan = Math.max(confirmedYakuHan, 3); // Riichi(1) + Chiitoitsu(2)
    }
    routes.push({
      name: "七对子",
      han: 2,
      weight: 18 + Math.max(0, pairs - 4) * 7,
      isBigHand: doraHan >= 2,
    });
  }

  // Toitoi / Sanankou / Suuankou
  if (triplets >= 3 && isClosed) {
    const isSuuankouNear = triplets === 4 || (triplets === 3 && pairs >= 4);
    confirmedYakuHan += isSuuankouNear ? 13 : 2;
    routes.push({
      name: isSuuankouNear ? "四暗刻(役满路线)" : "三暗刻",
      han: isSuuankouNear ? 13 : 2,
      weight: isSuuankouNear ? 55 : 24,
      isBigHand: true,
    });
  } else if (pairs + triplets >= 5 && openMelds > 0) {
    confirmedYakuHan += 2;
    routes.push({ name: "对对和", han: 2, weight: 16, isBigHand: doraHan >= 2 });
  }

  // Daisangen / Shousangen
  const dragonPairs = [31, 32, 33].filter((id) => fullCounts[id] >= 2).length;
  const dragonTriplets = [31, 32, 33].filter((id) => fullCounts[id] >= 3).length;
  if (dragonPairs === 3) {
    const isYakuman = dragonTriplets >= 2;
    confirmedYakuHan += isYakuman ? 13 : 4;
    routes.push({
      name: isYakuman ? "大三元(役满路线)" : "小三元/大三元",
      han: isYakuman ? 13 : 4,
      weight: isYakuman ? 60 : 32,
      isBigHand: true,
    });
  }

  // Kokushi Musou
  if (isClosed) {
    const yaochuuDistinct = YAOCHUU_IDS.filter((id) => counts[id] >= 1).length;
    if (mode === "kokushi" || yaochuuDistinct >= 9) {
      confirmedYakuHan = Math.max(confirmedYakuHan, 13);
      routes.push({
        name: `国士无双(${yaochuuDistinct}/13)`,
        han: 13,
        weight: 45 + (yaochuuDistinct - 9) * 15,
        isBigHand: true,
      });
    }
  }

  // Open hand with 0 confirmed yaku: only count 1 han if a yakuhai pair exists as an active path, else 0 (无役)!
  const effectiveYakuHan =
    confirmedYakuHan > 0
      ? confirmedYakuHan
      : openMelds > 0 && yakuhaiPairHan > 0
        ? yakuhaiPairHan
        : 0;
  const totalConfirmedHan = effectiveYakuHan > 0 ? effectiveYakuHan + doraHan : 0;
  const estimatedHan = effectiveYakuHan > 0 ? totalConfirmedHan + Math.min(0.4, routePotentialHan * 0.25) : 0;
  const roundedHan = totalConfirmedHan;
  const estFu = isChiitoiMode ? 25 : isSequencePure ? 30 : 40;
  const expectedPoints = hanFuToPoints(roundedHan, estFu, isDealer);
  const tier = getPointsTierLabel(expectedPoints, isDealer);
  const bigHandBonus = routes.reduce((acc, r) => acc + (r.isBigHand ? r.weight : r.weight * 0.35), 0);

  return {
    estimatedHan: Number(estimatedHan.toFixed(1)),
    roundedHan,
    fu: estFu,
    expectedPoints,
    lowPoints: expectedPoints,
    highPoints: expectedPoints,
    damaPoints: isClosed ? hanFuToPoints(Math.max(0, roundedHan - 1), estFu, isDealer) : expectedPoints,
    exactTenpai: false,
    tier,
    doraHan,
    routes,
    bigHandBonus: Number(bigHandBonus.toFixed(1)),
  };
}
