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
import { calculateShanten, riichiAvailable } from "../mahjong/shanten.mjs";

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
      if (combos.length === 0 && normalizedType === "chi" && tableState.lastDiscard) {
        try {
          const target = parseSingleTile(tableState.lastDiscard);
          if (target.id < 27) {
            const suit = target.code[1];
            const r = (target.id % 9) + 1;
            const codesOf = (num) => {
              if (num < 1 || num > 9) return [];
              const found = [];
              if (num === 5 && closedTiles.some((t) => t.code === `0${suit}`)) found.push(`0${suit}`);
              if (closedTiles.some((t) => t.code === `${num}${suit}`)) found.push(`${num}${suit}`);
              return found;
            };
            const pairs = [
              [r - 2, r - 1],
              [r - 1, r + 1],
              [r + 1, r + 2],
            ];
            for (const [a, b] of pairs) {
              for (const ca of codesOf(a)) {
                for (const cb of codesOf(b)) {
                  combos.push(`${ca}|${cb}`);
                }
              }
            }
          }
        } catch {}
      }
      if (combos.length >= 2) {
        // Prefer combination containing a red five (`0m`/`0p`/`0s`) to lock in Akadora; else first option
        const redIdx = combos.findIndex((c) => /0[mps]/i.test(c));
        const chosenIdx = redIdx >= 0 ? redIdx : 0;
        const card = getCallChoiceTarget({
          comboCount: combos.length,
          comboIndex: chosenIdx,
          viewport,
          layoutOverrides,
        });
        steps.push(
          makeButtonStep(card, `选择【${normalizedType.toUpperCase()}】组合 (${combos[chosenIdx]})`, 350)
        );
      }
    }
  } else {
    throw new Error(`Unsupported actionType: "${actionType}"`);
  }

  return {
    id: `plan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    actionType: normalizedType,
    tile: tile || null,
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
