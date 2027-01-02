/**
 * Riichi Mahjong (雀魂 / Majsoul) tile representation and MPSZ parser.
 *
 * Tile index mapping (0..33):
 *   0..8   -> 1m..9m (万子 Manzu)
 *   9..17  -> 1p..9p (筒子 Pinzu)
 *   18..26 -> 1s..9s (索子 Souzu)
 *   27..33 -> 1z..7z (字牌 Honors: 東南西北白發中)
 */

export const SUITS = ["m", "p", "s", "z"];

export const YAOCHUU_IDS = [0, 8, 9, 17, 18, 26, 27, 28, 29, 30, 31, 32, 33];

export const HONOR_LABELS = [
  { id: 27, code: "1z", zh: "东", jp: "東", en: "East", unicode: "🀀" },
  { id: 28, code: "2z", zh: "南", jp: "南", en: "South", unicode: "🀁" },
  { id: 29, code: "3z", zh: "西", jp: "西", en: "West", unicode: "🀂" },
  { id: 30, code: "4z", zh: "北", jp: "北", en: "North", unicode: "🀃" },
  { id: 31, code: "5z", zh: "白", jp: "白", en: "White", unicode: "🀆" },
  { id: 32, code: "6z", zh: "发", jp: "發", en: "Green", unicode: "🀅" },
  { id: 33, code: "7z", zh: "中", jp: "中", en: "Red", unicode: "🀄" },
];

const SUIT_ZH = { m: "万", p: "筒", s: "索", z: "" };
const NUM_ZH = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
const UNICODE_BASE = { m: 0x1f007, p: 0x1f019, s: 0x1f010 };

const HONOR_ALIAS_TO_ID = {
  E: 27,
  EAST: 27,
  东: 27,
  東: 27,
  S: 28,
  SOUTH: 28,
  南: 28,
  W: 29,
  WEST: 29,
  西: 29,
  N: 30,
  NORTH: 30,
  北: 30,
  P: 31,
  WH: 31,
  HAKU: 31,
  白: 31,
  F: 32,
  G: 32,
  HATSU: 32,
  发: 32,
  發: 32,
  C: 33,
  R: 33,
  CHUN: 33,
  中: 33,
};

export function tileIdToCode(id, isRed = false) {
  if (!Number.isInteger(id) || id < 0 || id > 33) {
    throw new RangeError(`Invalid tile id: ${id}`);
  }
  const suitIdx = Math.floor(id / 9);
  const suit = SUITS[suitIdx];
  const rank = (id % 9) + 1;
  if (isRed && suit !== "z" && rank === 5) {
    return `0${suit}`;
  }
  return `${rank}${suit}`;
}

export function parseSingleTile(token) {
  if (typeof token !== "string") {
    throw new TypeError(`Tile token must be a string, got ${typeof token}`);
  }
  const trimmed = token.trim();
  if (!trimmed) {
    throw new Error("Empty tile token");
  }

  const upper = trimmed.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(HONOR_ALIAS_TO_ID, upper)) {
    const id = HONOR_ALIAS_TO_ID[upper];
    return { id, isRed: false, code: tileIdToCode(id, false) };
  }
  if (Object.prototype.hasOwnProperty.call(HONOR_ALIAS_TO_ID, trimmed)) {
    const id = HONOR_ALIAS_TO_ID[trimmed];
    return { id, isRed: false, code: tileIdToCode(id, false) };
  }

  const m = trimmed.match(/^([0-9])([mpszMPSZ])(r)?$/);
  if (!m) {
    throw new Error(`Invalid tile code: "${token}"`);
  }
  const digit = Number(m[1]);
  const suit = m[2].toLowerCase();
  const explicitRed = Boolean(m[3]);
  if (explicitRed && (digit !== 5 || suit === "z")) {
    throw new Error(`Invalid red tile: "${token}"`);
  }

  if (suit === "z") {
    if (digit < 1 || digit > 7) {
      throw new Error(`Invalid honor tile: "${token}"`);
    }
    const id = 27 + (digit - 1);
    return { id, isRed: false, code: `${digit}z` };
  }

  const isRed = digit === 0 || (digit === 5 && explicitRed);
  const rank = digit === 0 ? 5 : digit;
  if (rank < 1 || rank > 9) {
    throw new Error(`Invalid suited tile: "${token}"`);
  }
  const suitIdx = SUITS.indexOf(suit);
  const id = suitIdx * 9 + (rank - 1);
  return { id, isRed, code: tileIdToCode(id, isRed) };
}

export function tileCodeToMeta(code) {
  const { id, isRed } =
    typeof code === "number" ? { id: code, isRed: false } : parseSingleTile(code);
  const suitIdx = Math.floor(id / 9);
  const suit = SUITS[suitIdx];
  const rank = (id % 9) + 1;

  if (suit === "z") {
    const h = HONOR_LABELS[id - 27];
    return {
      id,
      code: h.code,
      suit,
      rank,
      isRed: false,
      label: h.zh,
      jpLabel: h.jp,
      enLabel: h.en,
      unicode: h.unicode,
      isTerminalOrHonor: true,
      isHonor: true,
    };
  }

  const unicode = String.fromCodePoint(UNICODE_BASE[suit] + (rank - 1));
  return {
    id,
    code: isRed ? `0${suit}` : `${rank}${suit}`,
    suit,
    rank,
    isRed,
    label: `${isRed ? "赤" : ""}${NUM_ZH[rank]}${SUIT_ZH[suit]}`,
    jpLabel: `${isRed ? "赤" : ""}${rank}${SUIT_ZH[suit]}`,
    enLabel: `${isRed ? "Red " : ""}${rank}${suit}`,
    unicode,
    isTerminalOrHonor: rank === 1 || rank === 9,
    isHonor: false,
  };
}

/**
 * Parses compact MPSZ string (e.g. "123m406p789s1177z") or array of tile codes.
 * Returns array of `{ id, isRed, code }`.
 */
export function parseTiles(input) {
  if (input == null || input === "") return [];
  if (Array.isArray(input)) {
    const result = [];
    for (const item of input) {
      if (typeof item === "string" && item.trim().length > 0) {
        result.push(...parseTiles(item));
      } else if (item && typeof item === "object" && Number.isInteger(item.id)) {
        result.push({
          id: item.id,
          isRed: Boolean(item.isRed),
          code: tileIdToCode(item.id, Boolean(item.isRed)),
        });
      } else throw new TypeError("Invalid tile in array");
    }
    return result;
  }

  if (typeof input !== "string") {
    throw new TypeError(`Expected tile string or array, got ${typeof input}`);
  }

  const cleaned = input.replace(/[\s,]+/g, "");
  if (!cleaned) return [];

  const result = [];
  let pendingDigits = [];
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch >= "0" && ch <= "9") {
      pendingDigits.push(Number(ch));
      continue;
    }
    const lower = ch.toLowerCase();
    if (SUITS.includes(lower)) {
      if (pendingDigits.length === 0) {
        throw new Error(`Suit "${ch}" without preceding digits in "${input}"`);
      }
      for (const d of pendingDigits) {
        result.push(parseSingleTile(`${d}${lower}`));
      }
      pendingDigits = [];
      continue;
    }
    if (
      Object.prototype.hasOwnProperty.call(HONOR_ALIAS_TO_ID, ch.toUpperCase()) ||
      Object.prototype.hasOwnProperty.call(HONOR_ALIAS_TO_ID, ch)
    ) {
      if (pendingDigits.length > 0) {
        throw new Error(`Dangling digits before "${ch}" in "${input}"`);
      }
      result.push(parseSingleTile(ch));
      continue;
    }
    throw new Error(`Unexpected character "${ch}" in tile string "${input}"`);
  }

  if (pendingDigits.length > 0) {
    throw new Error(`Trailing digits without suit in "${input}"`);
  }
  return result;
}

export function sortTiles(tiles) {
  return [...tiles].sort((a, b) => {
    if (a.id !== b.id) return a.id - b.id;
    // Mahjong Soul sorts Akadora (0m/0p/0s) to the LEFT of normal 5 (5m/5p/5s)
    return (b.isRed ? 1 : 0) - (a.isRed ? 1 : 0);
  });
}

export function formatMpsz(tiles) {
  const sorted = sortTiles(tiles);
  const buckets = { m: [], p: [], s: [], z: [] };
  for (const t of sorted) {
    const suit = SUITS[Math.floor(t.id / 9)];
    const rank = (t.id % 9) + 1;
    buckets[suit].push(t.isRed && rank === 5 ? "0" : String(rank));
  }
  return SUITS.filter((s) => buckets[s].length > 0)
    .map((s) => `${buckets[s].join("")}${s}`)
    .join("");
}

export function tilesToCounts(tiles) {
  const counts = new Array(34).fill(0);
  for (const t of tiles) {
    counts[t.id]++;
  }
  return counts;
}

export function readHand(table) {
  const closedTiles = parseTiles(table.hand);
  const drawn = table.tsumo == null ? null : parseSingleTile(table.tsumo);
  const allHandTiles = drawn ? [...closedTiles, drawn] : closedTiles;
  const melds = table.melds?.self ?? [];
  if (!Array.isArray(melds) || melds.length > 4) throw new Error("副露数量无效");
  const waitingCount = 13 - melds.length * 3;
  if (closedTiles.length !== waitingCount && (drawn || closedTiles.length !== waitingCount + 1)) {
    throw new Error(`手牌数量无效：应为 ${waitingCount} 张加可选摸牌，或 ${waitingCount + 1} 张`);
  }
  if (tilesToCounts(allHandTiles).some((n) => n > 4)) throw new Error("同种手牌不能超过四张");
  return { closedTiles, drawn, allHandTiles, waitingCount };
}

export function visibleTiles(table, handTiles) {
  const tiles = [...handTiles, ...parseTiles(table.doraIndicators)];
  for (const seat of ["self", "right", "across", "left"]) {
    tiles.push(...parseTiles(table.discards?.[seat]));
    const melds = table.melds?.[seat] ?? [];
    if (!Array.isArray(melds) || melds.length > 4) throw new Error("副露数量无效");
    for (const meld of melds) {
      const group = sortTiles(parseTiles(meld?.tiles ?? meld));
      const same = group.every((t) => t.id === group[0].id);
      const sequence = group.length === 3 && group[0].id < 27 && group[0].id % 9 <= 6 &&
        group.every((t, i) => t.id === group[0].id + i);
      if (!sequence && !(same && [3, 4].includes(group.length))) throw new Error("副露牌组无效");
      tiles.push(...group);
    }
  }
  if (tilesToCounts(tiles).some((n) => n > 4)) throw new Error("同种可见牌超过四张，请检查牌河与副露");
  const reds = tiles.filter((t) => t.isRed);
  if (new Set(reds.map((t) => t.id)).size !== reds.length) throw new Error("同一花色赤五重复");
  return tiles;
}

export function doraIndicatorToDora(indicatorId) {
  if (indicatorId < 27) {
    const base = Math.floor(indicatorId / 9) * 9;
    const rank = indicatorId % 9;
    return base + ((rank + 1) % 9);
  }
  if (indicatorId <= 30) {
    return 27 + ((indicatorId - 27 + 1) % 4);
  }
  return 31 + ((indicatorId - 31 + 1) % 3);
}

export function doraIndicatorsToTiles(indicators) {
  return parseTiles(indicators).map((t) => tileIdToCode(doraIndicatorToDora(t.id), false));
}

export function isTerminal(id) {
  if (id >= 27) return false;
  const r = id % 9;
  return r === 0 || r === 8;
}

export function isHonor(id) {
  return id >= 27 && id <= 33;
}

export function isTerminalOrHonor(id) {
  return isHonor(id) || isTerminal(id);
}

export function isSimple(id) {
  return id < 27 && !isTerminal(id);
}

export function windCodeToTileId(wind) {
  const map = { E: 27, S: 28, W: 29, N: 30, 东: 27, 南: 28, 西: 29, 北: 30, 東: 27 };
  if (typeof wind !== "string") return 27;
  const key = wind.trim().toUpperCase();
  return map[key] ?? map[wind.trim()] ?? 27;
}
