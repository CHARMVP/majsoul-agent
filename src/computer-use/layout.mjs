/**
 * Mahjong Soul (雀魂) 16:9 normalized table layout & screen-coordinate mapper.
 *
 * Majsoul renders inside a fixed 16:9 aspect ratio canvas, letterboxed or
 * pillarboxed inside the browser / Steam client window. All coordinates here
 * are normalized [0..1] relative to the inner 16:9 game canvas so they stay
 * accurate across 1080p, 1440p, 4K, and windowed browser viewports.
 */

export const DEFAULT_VIEWPORT = {
  windowTitle: "雀魂麻将 / Mahjong Soul",
  x: 0,
  y: 0,
  width: 1920,
  height: 1080,
  // Browser chrome / window title bar offsets (px) before the 16:9 game canvas
  insetTop: 0,
  insetBottom: 0,
  insetLeft: 0,
  insetRight: 0,
  discardStyle: "double_click", // "double_click" (Majsoul default) | "single_click"
};

/**
 * Default normalized coordinates (0..1) inside Majsoul's 16:9 game canvas,
 * calibrated against live Steam Mahjong Soul captures (1536x864 inner canvas).
 */
export const DEFAULT_NORMALIZED_LAYOUT = {
  handStartX: 0.1413,
  handTileStepX: 0.04924,
  handTsumoGapX: 0.015,
  handY: 0.9225,
  handTileWidth: 0.048,
  handTileHeight: 0.125,

  // Call/action button strip above the right side of the hand
  actionRowY: 0.759,
  actionButtonStepX: 0.155,
  actionButtons: {
    skip: { x: 0.68, y: 0.759, label: "跳过 (Pass)" },
    tsumo: { x: 0.525, y: 0.759, label: "自摸 (Tsumo)" },
    ron: { x: 0.525, y: 0.759, label: "和 (Ron)" },
    riichi: { x: 0.525, y: 0.759, label: "立直 (Riichi)" },
    pon: { x: 0.525, y: 0.759, label: "碰 (Pon)" },
    chi: { x: 0.525, y: 0.759, label: "吃 (Chi)" },
    kan: { x: 0.37, y: 0.759, label: "杠 (Kan)" },
    confirm_dialog: { x: 0.91, y: 0.93, label: "确认 (Next Round)" },
    toggle_no_call: { x: 0.022, y: 0.625, label: "不鸣牌开关 (鸣)" },
  },

  // Observation regions of interest (normalized boxes for vision cropping)
  regions: {
    hand: { x: 0.08, y: 0.83, width: 0.84, height: 0.17 },
    dora: { x: 0.015, y: 0.02, width: 0.18, height: 0.14 },
    centerInfo: { x: 0.39, y: 0.35, width: 0.22, height: 0.24 },
    actionBar: { x: 0.34, y: 0.69, width: 0.6, height: 0.15 },
    selfRiver: { x: 0.36, y: 0.59, width: 0.28, height: 0.21 },
  },
};

/**
 * Computes the exact 16:9 game canvas rectangle in screen/window coordinates.
 */
export function computeGameRect(viewportInput = {}) {
  const vp = { ...DEFAULT_VIEWPORT, ...viewportInput };
  const insets = [vp.insetLeft, vp.insetRight, vp.insetTop, vp.insetBottom];
  if (![vp.x, vp.y, vp.width, vp.height, ...insets].every(Number.isFinite) ||
      insets.some((n) => n < 0) || !["double_click", "single_click", "drag"].includes(vp.discardStyle)) {
    throw new Error("视口坐标、边距或点击方式无效");
  }
  const availX = Number(vp.x) + Number(vp.insetLeft || 0);
  const availY = Number(vp.y) + Number(vp.insetTop || 0);
  const availW = vp.width - vp.insetLeft - vp.insetRight;
  const availH = vp.height - vp.insetTop - vp.insetBottom;
  if (availW < 320 || availH < 180) throw new Error("视口可用区域过小");

  const targetRatio = 16 / 9;
  const currentRatio = availW / availH;

  let width = availW;
  let height = availH;
  let x = availX;
  let y = availY;

  if (currentRatio > targetRatio) {
    width = availH * targetRatio;
    x = availX + (availW - width) / 2;
  } else if (currentRatio < targetRatio) {
    height = availW / targetRatio;
    y = availY + (availH - height) / 2;
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    aspectRatio: Number((width / height).toFixed(4)),
    discardStyle: vp.discardStyle || "double_click",
  };
}

/**
 * Converts a normalized [0..1] point inside the 16:9 canvas to absolute pixel coordinates.
 */
export function normalizedToPixel(normX, normY, viewport = DEFAULT_VIEWPORT) {
  if (![normX, normY].every((n) => Number.isFinite(n) && n >= 0 && n < 1)) {
    throw new Error("点击目标不在游戏区域内");
  }
  const rect = computeGameRect(viewport);
  return {
    x: Math.round(rect.x + normX * rect.width),
    y: Math.round(rect.y + normY * rect.height),
    normX: Number(normX.toFixed(4)),
    normY: Number(normY.toFixed(4)),
    gameRect: rect,
  };
}

/**
 * Computes click coordinates for a tile in the player's hand.
 *
 * @param {object} params
 * @param {number} params.tileIndex 0-based index in the closed hand (or last index when `isTsumoTile` is true)
 * @param {number} [params.closedCount=13] Number of tiles in the sorted closed hand (excluding tsumo)
 * @param {boolean} [params.isTsumoTile=false] Whether clicking the newly drawn rightmost tile
 * @param {object} [params.viewport] Calibrated viewport
 * @param {object} [params.layoutOverrides] Optional normalized layout tweaks
 */
export function getHandTileTarget({
  tileIndex,
  closedCount = 13,
  isTsumoTile = false,
  viewport = DEFAULT_VIEWPORT,
  layoutOverrides = {},
}) {
  const layout = { ...DEFAULT_NORMALIZED_LAYOUT, ...layoutOverrides };
  if (!Number.isInteger(closedCount) || closedCount < 1 || closedCount > 14 ||
      !Number.isInteger(tileIndex) || tileIndex < 0 ||
      (isTsumoTile ? tileIndex !== closedCount || closedCount > 13 : tileIndex >= closedCount)) {
    throw new Error("手牌槽位越界");
  }

  let normX;
  if (isTsumoTile) {
    normX =
      layout.handStartX +
      closedCount * layout.handTileStepX +
      layout.handTsumoGapX;
  } else {
    normX = layout.handStartX + tileIndex * layout.handTileStepX;
  }

  return normalizedToPixel(normX, layout.handY, viewport);
}

/**
 * Computes click coordinates for a Majsoul action button (riichi/pon/chi/kan/tsumo/ron/skip).
 * When `availableActions` is provided, dynamically positions visible buttons from right to left
 * just like Majsoul's in-game HUD.
 */
export function getActionButtonTarget({
  actionType,
  availableActions = [],
  viewport = DEFAULT_VIEWPORT,
  layoutOverrides = {},
}) {
  const layout = {
    ...DEFAULT_NORMALIZED_LAYOUT,
    ...layoutOverrides,
    actionButtons: {
      ...DEFAULT_NORMALIZED_LAYOUT.actionButtons,
      ...(layoutOverrides.actionButtons || {}),
    },
  };

  const key = String(actionType || "").toLowerCase();
  const visible = availableActions.map((a) => String(a).toLowerCase());

  if (visible.length > 0 && visible.includes(key)) {
    // Majsoul always places "skip" at the rightmost slot whenever call/riichi/win buttons appear
    const ordered = [...visible.filter((a) => a !== "skip"), "skip"];
    const fromRightIndex = ordered.length - 1 - ordered.indexOf(key);
    const rightmostX = layout.actionButtons.skip.x;
    const stepX = layout.actionButtonStepX ?? 0.155;
    const normX = Math.max(0.2, rightmostX - fromRightIndex * stepX);
    return normalizedToPixel(normX, layout.actionRowY, viewport);
  }

  const preset = layout.actionButtons[key];
  if (!preset) {
    throw new Error(`Unknown Majsoul action button: "${actionType}"`);
  }
  return normalizedToPixel(preset.x, preset.y, viewport);
}

/**
 * Computes click coordinates for Majsoul's centered sub-picker card row shown after
 * clicking Chi / Pon / Kan when >=2 tile combinations are available (e.g. `5p|6p` vs `0p|6p`).
 */
export function getCallChoiceTarget({
  comboCount = 2,
  comboIndex = 0,
  viewport = DEFAULT_VIEWPORT,
  layoutOverrides = {},
}) {
  const count = Math.max(2, Math.min(5, Number(comboCount) || 2));
  const idx = Math.max(0, Math.min(count - 1, Number(comboIndex) || 0));
  const stepX = layoutOverrides.callChoiceStepX ?? (count >= 4 ? 0.115 : 0.14);
  const centerX = layoutOverrides.callChoiceCenterX ?? 0.5;
  const normY = layoutOverrides.callChoiceY ?? 0.725;
  const startX = centerX - ((count - 1) * stepX) / 2;
  const normX = Math.max(0.15, Math.min(0.85, startX + idx * stepX));
  return normalizedToPixel(normX, normY, viewport);
}

/**
 * Returns pixel bounding boxes for the key observation regions (hand, dora, centerInfo, actionBar).
 */
export function getObservationRegions(viewport = DEFAULT_VIEWPORT) {
  const rect = computeGameRect(viewport);
  const result = {};
  for (const [name, box] of Object.entries(DEFAULT_NORMALIZED_LAYOUT.regions)) {
    result[name] = {
      x: Math.round(rect.x + box.x * rect.width),
      y: Math.round(rect.y + box.y * rect.height),
      width: Math.round(box.width * rect.width),
      height: Math.round(box.height * rect.height),
    };
  }
  return result;
}
