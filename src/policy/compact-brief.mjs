/**
 * Ultra-compact Mahjong text brief & shorthand action expander (Optimization A + B).
 *
 * Cuts per-turn LLM input from ~400 JSON tokens to ~80 human-readable mpsz tokens
 * and eliminates index-counting CoT by resolving `tileIndex` / `isTsumoTile` on the server.
 */

import { doraIndicatorsToTiles, formatMpsz, parseSingleTile, parseTiles } from "../mahjong/tiles.mjs";

const SHORT_ACTION_MAP = {
  d: "discard",
  discard: "discard",
  r: "riichi",
  riichi: "riichi",
  s: "skip",
  skip: "skip",
  p: "pon",
  pon: "pon",
  c: "chi",
  chi: "chi",
  k: "kan",
  kan: "kan",
  t: "tsumo",
  tsumo: "tsumo",
  ron: "ron",
  ponder: "ponder",
};

const SEAT_CN = { self: "自", right: "下", across: "对", left: "上" };
const WIND_CN = { E: "东", S: "南", W: "西", N: "北" };

function groupMpsz(tiles) {
  const parsed = parseTiles(tiles);
  if (parsed.length === 0) return "";
  const buckets = { m: [], p: [], s: [], z: [] };
  for (const t of parsed) {
    const suit = t.code.slice(-1);
    const digit = t.code.slice(0, -1);
    if (buckets[suit]) buckets[suit].push(digit);
  }
  return ["m", "p", "s", "z"]
    .filter((s) => buckets[s].length > 0)
    .map((s) => `${buckets[s].join("")}${s}`)
    .join(" ");
}

/**
 * Automatically resolves `tileIndex` and `isTsumoTile` from `tile` (or `"tsumogiri"`)
 * against the live table/analysis so the LLM never needs to count 0-13 array indices.
 */
export function resolveTileSlot(table, analysis, rawTile, { tileIndex, isTsumoTile } = {}) {
  if (!rawTile || typeof rawTile !== "string") {
    return { tile: undefined, tileIndex, isTsumoTile };
  }
  const trimmed = rawTile.trim().toLowerCase();
  const slots = analysis?.handSlots || parseTiles(table?.hand || []);
  const tsumoCode = table?.tsumo ? parseSingleTile(table.tsumo).code : null;

  if (trimmed === "tsumogiri" || trimmed === "摸切") {
    if (!tsumoCode) return { tile: undefined, tileIndex, isTsumoTile };
    return { tile: tsumoCode, tileIndex: slots.length, isTsumoTile: true };
  }

  const code = parseSingleTile(trimmed).code;
  if (isTsumoTile === true && tsumoCode === code) {
    return { tile: code, tileIndex: slots.length, isTsumoTile: true };
  }
  if (
    typeof tileIndex === "number" &&
    Number.isInteger(tileIndex) &&
    tileIndex >= 0 &&
    tileIndex < slots.length &&
    slots[tileIndex]?.code === code
  ) {
    return { tile: code, tileIndex, isTsumoTile: false };
  }

  const foundIdx = slots.findIndex((s) => s.code === code);
  if (foundIdx >= 0) {
    return { tile: code, tileIndex: foundIdx, isTsumoTile: false };
  }
  if (tsumoCode === code) {
    return { tile: code, tileIndex: slots.length, isTsumoTile: true };
  }
  return { tile: code, tileIndex, isTsumoTile: Boolean(isTsumoTile) };
}

/**
 * Expands ultra-short LLM tool parameters (`act`, `q`, `sq`, `onDraw`) into canonical
 * `submitAndWaitNextTurn` input fields.
 */
export function expandTurnInput(raw = {}, state = null) {
  const input = { ...raw };
  const rawAct = input.actionType ?? input.act;
  if (typeof rawAct === "string" && rawAct.trim()) {
    let trimmed = rawAct.trim();
    // Also accept colon shorthand like "discard:9p", "d:9p", "riichi:8m", "r:8m", "chi:3p|5p"
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx > 0) {
      const actHead = trimmed.slice(0, colonIdx).trim();
      const actTail = trimmed.slice(colonIdx + 1).trim();
      trimmed = actHead;
      if (actTail && !input.tile) input.tile = actTail;
    }
    const lower = trimmed.toLowerCase();
    const mapped = SHORT_ACTION_MAP[lower] || (lower === "pass" ? "skip" : null);
    if (mapped) input.actionType = mapped;
  }

  // Expand shorthand `q` (discardQueue) & `sq` (safeQueue) into `nextPlan` / `ponderPlan`
  const hasShortPlan = Array.isArray(input.q) || Array.isArray(input.sq) || (input.onDraw && typeof input.onDraw === "object");
  if (hasShortPlan) {
    const built = {
      ...(Array.isArray(input.q) ? { discardQueue: input.q } : {}),
      ...(Array.isArray(input.sq) ? { safeQueue: input.sq } : {}),
      ...(input.onDraw && typeof input.onDraw === "object" ? { onDraw: input.onDraw } : {}),
      ...(typeof input.defaultDiscard === "string" ? { defaultDiscard: input.defaultDiscard } : {}),
    };
    if (input.actionType === "ponder") {
      input.ponderPlan = { ...built, ...(input.ponderPlan || {}) };
    } else {
      input.nextPlan = { ...built, ...(input.nextPlan || {}) };
    }
  }

  // Auto-resolve tileIndex & isTsumoTile on live discard/riichi
  if (
    state?.table &&
    (input.actionType === "discard" || input.actionType === "riichi") &&
    typeof input.tile === "string"
  ) {
    const resolved = resolveTileSlot(state.table, state.analysis, input.tile, {
      tileIndex: input.tileIndex,
      isTsumoTile: input.isTsumoTile,
    });
    input.tile = resolved.tile;
    input.tileIndex = resolved.tileIndex;
    input.isTsumoTile = resolved.isTsumoTile;
  }

  return input;
}

/**
 * Formats a live turn into a ~75-100 token ultra-compact Mahjong notation string.
 */
export function formatCompactTurnText(
  state,
  wsStatus,
  { timeout = false, handoff = false, ponderStats = null, includeLocalRef = true, includeMortalRef = false } = {}
) {
  const step = wsStatus?.lastStep ?? -1;
  if (wsStatus?.roundEnded || state.paused || timeout || handoff) {
    const flags = [];
    if (wsStatus?.roundEnded) flags.push("roundEnded=true");
    if (state.paused) flags.push("paused=true");
    if (timeout) flags.push("timeout=true");
    if (handoff) flags.push("handoff=true");
    const sc = state.table?.scores
      ? `点:自${state.table.scores.self}/下${state.table.scores.right}/对${state.table.scores.across}/上${state.table.scores.left}`
      : "";
    const st = ponderStats ? ` stats=${JSON.stringify(ponderStats)}` : "";
    return `END ${flags.join(" ")} step=${step}${sc ? " " + sc : ""}${st}`;
  }

  const t = state.table;
  const a = state.analysis;
  if (!t || !a) return `WAIT step=${step}`;

  const doraInd = (t.doraIndicators || []).join(",");
  const doraReal = doraIndicatorsToTiles(t.doraIndicators).join(",");
  const sh = a.currentShanten?.shanten;
  const shTxt = sh === -1 ? "和" : sh === 0 ? "听" : `${sh}向`;
  const hasRiichi = (t.riichiPlayers || []).length > 0;
  const riichiTxt = hasRiichi ? ` 立:${t.riichiPlayers.map((s) => SEAT_CN[s] || s).join(",")}` : "";

  const lines = [
    `S${step} ${t.roundLabel || "东1"} ${WIND_CN[t.seatWind] || t.seatWind}家 余${t.remainingTiles} 宝:${doraReal}(指${doraInd}) ${shTxt}${riichiTxt}`,
  ];

  const all25k =
    t.scores &&
    t.scores.self === 25000 &&
    t.scores.right === 25000 &&
    t.scores.across === 25000 &&
    t.scores.left === 25000;
  if (!all25k && t.scores) {
    lines[0] += ` 点:${t.scores.self}/${t.scores.right}/${t.scores.across}/${t.scores.left}`;
  }

  const handStr = groupMpsz((a.handSlots || []).map((x) => x.code));
  const tsumoPart = t.tsumo ? ` 摸:${t.tsumo}` : t.lastDiscard ? ` 他切:${t.lastDiscard}` : "";
  const availPart = t.availableActions?.length ? ` 可:${t.availableActions.join(",")}` : "";
  const chiCombos = Array.isArray(t.callCombinations?.chi) && t.callCombinations.chi.length >= 2
    ? ` 吃法:${t.callCombinations.chi.map((c) => String(c).replace(/\|/g, "")).join("/")}`
    : "";
  lines.push(`手:${handStr}${tsumoPart}${availPart}${chiCombos}`);

  // Rivers & Melds (omit empty seats)
  const riverParts = [];
  for (const s of ["self", "right", "across", "left"]) {
    const r = t.discards?.[s];
    if (r?.length) riverParts.push(`${SEAT_CN[s]}:${formatMpsz(parseTiles(r))}`);
  }
  const meldParts = [];
  for (const s of ["self", "right", "across", "left"]) {
    const m = t.melds?.[s];
    if (m?.length) meldParts.push(`${SEAT_CN[s]}[${m.map((x) => formatMpsz(parseTiles(x.tiles ?? x))).join("/")}]`);
  }
  if (riverParts.length || meldParts.length) {
    lines.push(`${riverParts.length ? "河 " + riverParts.join(" ") : ""}${meldParts.length ? " 副 " + meldParts.join(" ") : ""}`.trim());
  }

  // Compact Top-3 local reference (and optional Mortal reference)
  if (includeLocalRef && a.phase === "discard" && a.recommendations?.length) {
    const topStr = a.recommendations
      .slice(0, 3)
      .map((r) => {
        const star = r.isTsumoTile ? "*" : "";
        const safe = hasRiichi ? `/安${r.safety?.score ?? "?"}` : "";
        const riichi = r.canRiichi ? "/立" : "";
        const fur = r.isFuriten ? "/振" : "";
        const ptsDisp =
          r.value?.exactTenpai && r.value.lowPoints !== r.value.highPoints
            ? `${r.value.lowPoints}~${r.value.highPoints}`
            : `${r.value?.expectedPoints ?? ""}`;
        return `${r.code}${star}(${r.shanten}sh/${r.ukeireCount}/${ptsDisp}${safe}${riichi}${fur})`;
      })
      .join(" ");
    lines.push(`推:${topStr}`);
  } else if (a.phase === "waiting" && a.callAdvice) {
    lines.push(`副露建议:${a.callAdvice.recommended} (${a.callAdvice.reason || ""})`);
  }

  if (includeMortalRef && state.mortalAdvice?.actionType) {
    const m = state.mortalAdvice;
    const detail = m.meldShape
      ? ` ${m.meldShape}${m.consumedTiles?.length ? `(用${m.consumedTiles.join("")})` : ""}`
      : m.tile
        ? ` ${m.tile}`
        : "";
    lines.push(`Mortal:${m.actionType}${detail}${typeof m.qValue === "number" ? " Q=" + m.qValue.toFixed(2) : ""}`);
  }

  return lines.join("\n");
}

/**
 * Formats an opponent-turn 13-tile Ponder prompt in ~55 tokens for the background Ponder Sub-Agent.
 */
export function formatCompactPonderText(waitingTable, ponderCtx, step = -1) {
  if (!waitingTable || !ponderCtx) return null;
  const doraReal = (ponderCtx.doraTiles || doraIndicatorsToTiles(waitingTable.doraIndicators)).join(",");
  const handStr = groupMpsz(ponderCtx.waitingHand || waitingTable.hand);
  const hasRiichi = (waitingTable.riichiPlayers || []).length > 0;
  const riichiTxt = hasRiichi ? ` 立:${waitingTable.riichiPlayers.map((s) => SEAT_CN[s] || s).join(",")}` : "";
  const lines = [
    `PONDER S${step} ${waitingTable.roundLabel || "东1"} ${WIND_CN[waitingTable.seatWind] || waitingTable.seatWind}家 余${waitingTable.remainingTiles} 宝:${doraReal}${riichiTxt}`,
    `13张:${handStr}`,
  ];
  if (ponderCtx.defaultHint || ponderCtx.keyDraws?.length) {
    const keys = (ponderCtx.keyDraws || [])
      .slice(0, 5)
      .map((k) => `${k.draw}->${k.act === "riichi" ? "立" : ""}${k.tile}`)
      .join(" ");
    lines.push(`参考默认:${ponderCtx.defaultHint || "tsumogiri"}${keys ? " 分支:" + keys : ""}`);
  }
  return lines.join("\n");
}
