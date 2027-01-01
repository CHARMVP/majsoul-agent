/**
 * Computer Use (cua) action planner for Mahjong Soul (雀魂).
 *
 * Translates high-level Mahjong decisions (discard / riichi / tsumo / ron / pon / chi / kan / skip)
 * into auditable click coordinates. The host agent must verify and execute them.
 */

import {
  DEFAULT_VIEWPORT,
  getActionButtonTarget,
  getCallChoiceTarget,
  getHandTileTarget,
} from "./layout.mjs";
import { parseSingleTile, readHand, tileCodeToMeta, tilesToCounts } from "../mahjong/tiles.mjs";
import { calculateShanten, calculateUkeire, riichiAvailable } from "../mahjong/shanten.mjs";

/**
 * Formats a meld's tile codes into a compact shape like `345p` or `340p`.
 */
export function formatMeldShape(codes) {
  try {
    const parsed = (codes || []).map((c) => parseSingleTile(c)).sort((a, b) => a.id - b.id);
    if (parsed.length === 0) return null;
    const suit = parsed[0].code.slice(-1);
    if (parsed.every((p) => p.code.slice(-1) === suit)) {
      return `${parsed.map((p) => p.code.slice(0, -1)).join("")}${suit}`;
    }
    return parsed.map((p) => p.code).join("");
  } catch {
    return null;
  }
}

/**
 * Evaluates every candidate Chi / Pon combination (`["3p|5p", "5p|6p"]`) by simulating
 * the post-call hand + best post-call discard and picking the combo with lowest shanten,
 * highest ukeire, and Akadora (red 5) lock-in tie-break.
 */
export function selectBestCallCombination({
  combos = [],
  closedTiles = [],
  meldsCount = 0,
  preferredCombo = null,
} = {}) {
  if (!Array.isArray(combos) || combos.length === 0) return { index: 0, combo: null };
  if (combos.length === 1) return { index: 0, combo: combos[0] };

  if (preferredCombo) {
    const normTokens = (s) =>
      String(s || "")
        .split("|")
        .map((p) => p.replace(/[^0-9mpsz]/gi, "").toLowerCase())
        .filter(Boolean)
        .sort()
        .join("|");
    const normPref = normTokens(preferredCombo);
    const normFlat = String(preferredCombo).replace(/[^0-9mpsz]/gi, "").toLowerCase();
    const exact = combos.findIndex(
      (c) =>
        normTokens(c) === normPref ||
        String(c).replace(/[^0-9mpsz]/gi, "").toLowerCase() === normFlat
    );
    if (exact >= 0) return { index: exact, combo: combos[exact] };
  }

  let bestIdx = 0;
  let bestKey = null;

  for (let i = 0; i < combos.length; i++) {
    const comboStr = String(combos[i] || "");
    const parts = comboStr
      .split("|")
      .map((p) => p.trim())
      .filter(Boolean);
    const remaining = closedTiles.map((t) => ({ ...t }));
    let valid = true;
    for (const p of parts) {
      let code;
      try {
        code = parseSingleTile(p).code;
      } catch {
        valid = false;
        break;
      }
      const rmIdx = remaining.findIndex((t) => t.code === code);
      if (rmIdx < 0) {
        valid = false;
        break;
      }
      remaining.splice(rmIdx, 1);
    }
    if (!valid || remaining.length === 0) continue;

    // Try every possible post-call discard from the remaining tiles to measure true post-call strength
    let minSh = 99;
    let maxUke = -1;
    const triedCodes = new Set();
    const baseCounts = tilesToCounts(remaining);
    for (const disc of remaining) {
      if (triedCodes.has(disc.code)) continue;
      triedCodes.add(disc.code);
      baseCounts[disc.id]--;
      const shRes = calculateShanten(baseCounts, meldsCount + 1);
      if (shRes.shanten < minSh) {
        minSh = shRes.shanten;
        maxUke = calculateUkeire(baseCounts, baseCounts, meldsCount + 1).totalRemaining;
      } else if (shRes.shanten === minSh) {
        const uke = calculateUkeire(baseCounts, baseCounts, meldsCount + 1).totalRemaining;
        if (uke > maxUke) maxUke = uke;
      }
      baseCounts[disc.id]++;
    }

    const usesRed = parts.some((p) => /^0[mps]$/i.test(p)) ? 1 : 0;
    const key = [-minSh, maxUke, usesRed];
    if (
      !bestKey ||
      key[0] > bestKey[0] ||
      (key[0] === bestKey[0] && key[1] > bestKey[1]) ||
      (key[0] === bestKey[0] && key[1] === bestKey[1] && key[2] > bestKey[2])
    ) {
      bestKey = key;
      bestIdx = i;
    }
  }

  return { index: bestIdx, combo: combos[bestIdx] };
}

/**
 * Builds an executable Computer Use action plan for the given Mahjong decision.
 */
export function buildActionPlan({
  actionType,
  tile,
  tileIndex,
  isTsumoTile,
  tableState = {},
  viewport = DEFAULT_VIEWPORT,
  layoutOverrides = {},
}) {
  const normalizedType = String(actionType || "").toLowerCase();
  const discardStyle = viewport.discardStyle || "double_click";
  const steps = [];

  const makeButtonStep = (btn, description, delayMs = 250) =>
    discardStyle === "drag"
      ? {
          kind: "drag",
          x: btn.x,
          y: btn.y,
          toX: btn.x + 2,
          toY: btn.y,
          normX: btn.normX,
          normY: btn.normY,
          description,
          delayMs,
        }
      : {
          kind: "click",
          x: btn.x,
          y: btn.y,
          normX: btn.normX,
          normY: btn.normY,
          description,
          delayMs,
        };

  const makeDiscardStep = (target, description, delayMs = 220) => {
    if (discardStyle === "drag") {
      const rect = target.gameRect;
      const lift = Math.round(rect.height * 0.28);
      return {
        kind: "drag",
        x: target.x,
        y: target.y,
        toX: target.x,
        toY: Math.max(rect.y + 40, target.y - lift),
        normX: target.normX,
        normY: target.normY,
        description,
        delayMs,
      };
    }
    return {
      kind: discardStyle === "single_click" ? "click" : "double_click",
      x: target.x,
      y: target.y,
      normX: target.normX,
      normY: target.normY,
      description,
      delayMs,
    };
  };

  // Standalone UI utility buttons (round-end confirm & left-sidebar No-Call toggle)
  if (normalizedType === "confirm_dialog" || normalizedType === "toggle_no_call") {
    const btn = getActionButtonTarget({
      actionType: normalizedType,
      viewport,
      layoutOverrides,
    });
    const desc =
      normalizedType === "confirm_dialog"
        ? "点击【确认】进入下一局"
        : "切换左侧【鸣（不鸣牌）】开关";
    steps.push(makeButtonStep(btn, desc, 300));
    return {
      id: `plan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      actionType: normalizedType,
      tile: null,
      createdAt: new Date().toISOString(),
      status: "pending",
      viewport: {
        windowTitle: viewport.windowTitle || DEFAULT_VIEWPORT.windowTitle,
        width: viewport.width ?? DEFAULT_VIEWPORT.width,
        height: viewport.height ?? DEFAULT_VIEWPORT.height,
        discardStyle,
      },
      steps,
    };
  }

  const { closedTiles, drawn, allHandTiles, waitingCount } = readHand(tableState);
  const closedCount = closedTiles.length;
  const availableActions = tableState.availableActions || [];
  const discardTurn = allHandTiles.length === waitingCount + 1;
  if (normalizedType !== "discard" && !availableActions.includes(normalizedType)) {
    throw new Error(`未观测到操作按钮：${normalizedType}`);
  }
  if (
    (["pon", "chi", "ron"].includes(normalizedType) && discardTurn) ||
    (normalizedType === "tsumo" &&
      (!discardTurn ||
        calculateShanten(tilesToCounts(allHandTiles), tableState.melds?.self?.length).shanten !== -1))
  ) {
    throw new Error("操作和当前牌局阶段不符");
  }

  const resolveTileIndex = () => {
    if (!discardTurn) throw new Error("等待摸牌时不能切牌");
    const wanted = tile == null ? null : parseSingleTile(tile).code;
    const preferDraw = isTsumoTile === true || (isTsumoTile == null && drawn && drawn.code === wanted);
    const index = tileIndex ?? (preferDraw ? closedCount : closedTiles.findIndex((t) => t.code === wanted));
    const tsumo = Boolean(drawn) && index === closedCount;
    if (
      !Number.isInteger(index) ||
      !allHandTiles[index] ||
      (wanted && allHandTiles[index].code !== wanted) ||
      (isTsumoTile != null && tsumo !== isTsumoTile)
    ) {
      throw new Error("牌面与手牌槽位不符");
    }
    if (tableState.riichiPlayers?.includes("self") && !tsumo) throw new Error("立直后只能摸切");
    if (normalizedType === "riichi") {
      const counts = tilesToCounts(allHandTiles);
      counts[allHandTiles[index].id]--;
      if (!riichiAvailable(tableState) || calculateShanten(counts).shanten !== 0) {
        throw new Error("当前不能用这张牌立直");
      }
    }
    tile = allHandTiles[index].code;
    return { index, tsumo };
  };

  let chosenCombo = null;
  let consumedTiles = null;
  let meldShape = null;

  if (normalizedType === "discard") {
    const { index, tsumo } = resolveTileIndex();
    const target = getHandTileTarget({
      tileIndex: index,
      closedCount,
      isTsumoTile: tsumo,
      viewport,
      layoutOverrides,
    });
    const label = tile ? tileCodeToMeta(tile).label : `槽位 #${index + 1}`;
    steps.push(
      makeDiscardStep(target, `切出 ${label}（${tsumo ? "自摸位" : `手牌第 ${index + 1} 张`}）`, 220)
    );
  } else if (normalizedType === "riichi") {
    const riichiBtn = getActionButtonTarget({
      actionType: "riichi",
      availableActions,
      viewport,
      layoutOverrides,
    });
    steps.push(makeButtonStep(riichiBtn, "点击【立直】宣告按钮", 350));

    const { index, tsumo } = resolveTileIndex();
    const target = getHandTileTarget({
      tileIndex: index,
      closedCount,
      isTsumoTile: tsumo,
      viewport,
      layoutOverrides,
    });
    const label = tile ? tileCodeToMeta(tile).label : `槽位 #${index + 1}`;
    steps.push(makeDiscardStep(target, `立直宣言牌：切出 ${label}`, 250));
  } else if (["tsumo", "ron", "pon", "chi", "kan", "skip"].includes(normalizedType)) {
    const btn = getActionButtonTarget({
      actionType: normalizedType,
      availableActions,
      viewport,
      layoutOverrides,
    });
    steps.push(makeButtonStep(btn, `点击【${normalizedType.toUpperCase()}】操作按钮`, 350));

    // When Chi / Pon / Kan has >=2 combinations (e.g. `5p|6p` vs `0p|6p` eating `7p`),
    // Majsoul opens a centered combination picker popup after clicking the button -> click Step 2!
    if (["chi", "pon", "kan"].includes(normalizedType)) {
      let combos = Array.isArray(tableState.callCombinations?.[normalizedType])
        ? tableState.callCombinations[normalizedType].filter(Boolean)
        : [];
      // Fallback inference from hand + lastDiscard when callCombinations wasn't supplied
      if (combos.length === 0 && tableState.lastDiscard) {
        try {
          const target = parseSingleTile(tableState.lastDiscard);
          if (normalizedType === "chi" && target.id < 27) {
            const suit = target.code[1];
            const r = (target.id % 9) + 1;
            const codesOf = (num) => {
              if (num < 1 || num > 9) return [];
              const found = [];
              if (num === 5 && closedTiles.some((t) => t.code === `0${suit}`)) found.push(`0${suit}`);
              if (closedTiles.some((t) => t.code === `${num}${suit}`)) found.push(`${num}${suit}`);
              return found;
            };
            for (const [a, b] of [
              [r - 2, r - 1],
              [r - 1, r + 1],
              [r + 1, r + 2],
            ]) {
              for (const ca of codesOf(a)) {
                for (const cb of codesOf(b)) {
                  combos.push(`${ca}|${cb}`);
                }
              }
            }
          } else if (normalizedType === "pon" && target.id < 27 && (target.id % 9) === 4) {
            const suit = target.code[1];
            const redCnt = closedTiles.filter((t) => t.code === `0${suit}`).length;
            const normCnt = closedTiles.filter((t) => t.code === `5${suit}`).length;
            if (redCnt >= 1 && normCnt >= 2) {
              combos = [`0${suit}|5${suit}`, `5${suit}|5${suit}`];
            }
          }
        } catch {}
      }
      if (combos.length >= 1) {
        const picked = selectBestCallCombination({
          combos,
          closedTiles,
          meldsCount: tableState.melds?.self?.length || 0,
          preferredCombo: typeof tile === "string" && tile.includes("|") ? tile : null,
        });
        chosenCombo = picked.combo || null;
        consumedTiles = chosenCombo
          ? chosenCombo
              .split("|")
              .map((c) => c.trim())
              .filter(Boolean)
          : null;
        if (consumedTiles && consumedTiles.length > 0 && tableState.lastDiscard) {
          meldShape = formatMeldShape([...consumedTiles, tableState.lastDiscard]);
        }
        if (meldShape && steps[0]) {
          steps[0].meldShape = meldShape;
          steps[0].description = `点击【${normalizedType === "chi" ? "吃" : normalizedType === "pon" ? "碰" : normalizedType.toUpperCase()}】${meldShape}（用 ${(consumedTiles || []).join("")}）`;
        }
        if (combos.length >= 2) {
          const card = getCallChoiceTarget({
            comboCount: combos.length,
            comboIndex: picked.index,
            viewport,
            layoutOverrides,
          });
          const compactCombo = String(picked.combo || "").replace(/\|/g, "");
          steps.push({
            ...makeButtonStep(card, `选择【${normalizedType.toUpperCase()}】组合 (${picked.combo}${meldShape ? ` → ${meldShape}` : ""})`, 350),
            comboLabel: meldShape ? `${compactCombo}→${meldShape}` : compactCombo,
          });
        }
      }
    }
  } else {
    throw new Error(`Unsupported actionType: "${actionType}"`);
  }

  return {
    id: `plan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    actionType: normalizedType,
    tile: tile || null,
    ...(chosenCombo ? { chosenCombo } : {}),
    ...(consumedTiles ? { consumedTiles } : {}),
    ...(meldShape ? { meldShape } : {}),
    createdAt: new Date().toISOString(),
    status: "pending", // pending | confirmed | executed | cancelled
    viewport: {
      windowTitle: viewport.windowTitle || DEFAULT_VIEWPORT.windowTitle,
      width: viewport.width ?? DEFAULT_VIEWPORT.width,
      height: viewport.height ?? DEFAULT_VIEWPORT.height,
      discardStyle,
    },
    steps,
  };
}
