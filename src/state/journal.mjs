/**
 * Structured per-turn Mahjong learning journal & explanation synthesizer.
 *
 * Records every decision (from Local Engine, Mortal v4, or LLM Sub-Agent) as
 * durable JSONL with:
 *   - `why`              — concrete tactical reason (tile efficiency, yaku, defense, score)
 *   - `effect`           — expected quantitative / situational impact
 *   - `category`         — tactical tag (牌效 / 打点 / 立直·默听 / 副露判断 / 防守弃和 / 场况顺位)
 *   - `disagreement`     — whether Mortal v4 and Local Engine picked different moves
 *   - `disagreementNote` — concise coaching & algorithm-improvement hint on disagreements
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tileCodeToMeta } from "../mahjong/tiles.mjs";

const ACTION_LABELS = {
  discard: "切牌",
  riichi: "立直",
  pon: "碰",
  chi: "吃",
  kan: "杠",
  tsumo: "自摸",
  ron: "荣和",
  skip: "跳过",
};

function fmtTile(code) {
  if (!code) return "";
  try {
    const m = tileCodeToMeta(code);
    return `${m.label}(${m.code})`;
  } catch {
    return String(code);
  }
}

function shantenLabel(sh) {
  if (sh === -1) return "和牌形";
  if (sh === 0) return "听牌";
  return typeof sh === "number" ? `${sh}向听` : "未知";
}

/**
 * Synthesizes concise, textbook-accurate Chinese `why`, `effect`, `category`,
 * and optional Mortal-vs-Local `disagreementNote` in <0.1ms.
 */
export function synthesizeExplanation({
  engine = "local",
  actionType,
  tile = null,
  table = null,
  analysis = null,
  mortalAdvice = null,
  customWhy = "",
  customEffect = "",
  customCategory = "",
} = {}) {
  const recs = analysis?.recommendations || [];
  const chosenRec = tile ? recs.find((r) => r.code === tile) || recs[0] : recs[0];
  const runnerUp = recs.find((r) => r !== chosenRec) || null;
  const localTop = analysis?.topAction
    ? {
        type: analysis.topAction.type,
        tile: analysis.topAction.tile || null,
        score: recs[0]?.score ?? null,
      }
    : null;
  const mortalTop = mortalAdvice
    ? {
        type: mortalAdvice.actionType,
        tile: mortalAdvice.tile || null,
        qValue: mortalAdvice.qValue ?? null,
      }
    : null;

  const actionsDiffer = (typeA, tileA, typeB, tileB) => {
    if (typeA !== typeB) return true;
    // For discard/riichi, compare exact tile; for calls (chi/pon/kan) or skip/ron/tsumo,
    // only compare tiles if BOTH sides specified a tile (Mortal chi/pon often leaves tile=null).
    if (typeA === "discard" || typeA === "riichi") {
      return (tileA || null) !== (tileB || null);
    }
    return Boolean(tileA && tileB && tileA !== tileB);
  };

  const llmVsMortalDiff = Boolean(
    engine === "llm" &&
      mortalTop &&
      actionType &&
      actionType !== "wait" &&
      actionsDiffer(actionType, tile, mortalTop.type, mortalTop.tile)
  );
  const mortalVsLocalDiff = Boolean(
    engine === "local" &&
      localTop &&
      mortalTop &&
      localTop.type !== "wait" &&
      actionsDiffer(localTop.type, localTop.tile, mortalTop.type, mortalTop.tile)
  );
  const disagreement = llmVsMortalDiff || mortalVsLocalDiff;

  let disagreementNote = "";
  if (disagreement) {
    const fmtAct = (type, t) => `${ACTION_LABELS[type] || type}${t ? " " + fmtTile(t) : ""}`;
    if (llmVsMortalDiff) {
      disagreementNote = `⚡ 有分歧：Agent 选「${fmtAct(actionType, tile)}」，备选方案为「${fmtAct(mortalTop.type, mortalTop.tile)}」；建议复盘对比牌效、打点与防守权衡。`;
    } else if (mortalVsLocalDiff) {
      const lDesc = fmtAct(localTop.type, localTop.tile);
      const mDesc = fmtAct(mortalTop.type, mortalTop.tile);
      disagreementNote = `⚡ 有分歧：当前选「${mDesc}」，另一思路为「${lDesc}」。`;
    }
  }

  const threats = analysis?.riichiThreatCount || 0;
  const rem = table?.remainingTiles ?? null;
  let category = customCategory || "牌效";
  let why = customWhy ? String(customWhy).trim() : "";
  let effect = customEffect ? String(customEffect).trim() : "";

  const formatUkeireTiles = (tiles = []) =>
    (Array.isArray(tiles) ? tiles : []).map((t) => ({
      tile: t.code,
      label: t.label || t.code,
      remaining: t.remaining,
    }));

  const formatTopWaits = (tilesList, limit = 4) =>
    formatUkeireTiles(tilesList)
      .slice(0, limit)
      .map((u) => u.label)
      .join("、");

  if (!why || !effect) {
    const doraLabels = (analysis?.dora || []).map((d) => d.label).join("/");
    const curSh = chosenRec?.shanten ?? analysis?.currentShanten?.shanten;
    const waitPreview = formatTopWaits(chosenRec?.ukeireTiles ?? analysis?.ukeire?.tiles, 4);

    if (actionType === "tsumo" || actionType === "ron") {
      category = customCategory || "打点";
      if (!why) why = `牌形已成且役种成立，符合${actionType === "tsumo" ? "自摸" : "荣和"}条件。`;
      if (!effect) effect = `直接收下本局得点，结束本局。`;
    } else if (actionType === "pon" || actionType === "chi" || actionType === "kan") {
      category = customCategory || "副露判断";
      if (!why) why = `鸣牌后向听缩短且有确定成役路线，抢先手收益大于门清。`;
      if (!effect) effect = waitPreview ? `提速推进，重点等 ${waitPreview} 进张听牌。` : `提速推进至听牌并争取早巡和出。`;
    } else if (actionType === "skip") {
      category = customCategory || "副露判断";
      if (!why) {
        why =
          threats > 0
            ? `他家立直压迫下副露会减少防守手牌，保持门清更安全。`
            : `当前${shantenLabel(curSh)}缺乏确定役种或门清立直打点更高，不宜破坏手牌完整度。`;
      }
      if (!effect) {
        effect =
          threats > 0
            ? `保留安牌余量，继续沿现物兜牌防守。`
            : waitPreview
              ? `保持门清推进${doraLabels ? `（留意宝牌 ${doraLabels}）` : ""}，重点等 ${waitPreview} 进张。`
              : `保持门清结构，等待中张好形进张推进向听。`;
      }
    } else if (actionType === "riichi") {
      category = customCategory || "立直/默听";
      const uke = chosenRec?.ukeireCount ?? 0;
      const pts = chosenRec?.value?.expectedPoints ?? 2000;
      const routes = (chosenRec?.value?.routes || []).slice(0, 2).map((x) => x.name).join("/");
      if (!why) {
        why = `切 ${fmtTile(tile)} 门清听牌（${uke} 枚有效${routes ? " · " + routes : ""}），先制立直打点与压迫力最优。`;
      }
      if (!effect) {
        effect = waitPreview
          ? `重点等 ${waitPreview}（共 ${uke} 枚，预估 ${pts} 点+）和牌。`
          : `锁定立直与里宝牌上限（预估 ${pts} 点+），后续摸切等和牌。`;
      }
    } else {
      // Discard
      const sh = chosenRec?.shanten;
      const uke = chosenRec?.ukeireCount ?? 0;
      const pts = chosenRec?.value?.expectedPoints ?? 1300;
      const routes = (chosenRec?.value?.routes || []).slice(0, 2).map((x) => x.name).join("/");
      const safety = chosenRec?.safety?.score ?? 58;
      const safetyReason = chosenRec?.safety?.reasons?.[0] || "";
      const isDefense = threats > 0 && (analysis?.posture === "fold" || safety >= 78);

      if (!customCategory) {
        if (isDefense) category = "防守弃和";
        else if (sh === 0) category = "立直/默听";
        else if (pts >= 5200) category = "打点";
        else category = "牌效";
      }

      if (!why) {
        if (isDefense) {
          why = `面对 ${threats} 家立直，${fmtTile(tile)} 为${safetyReason || `高安全度牌(${safety})` }，优先规避放铳。`;
        } else if (sh === 0) {
          why = `切 ${fmtTile(tile)} 保持听牌（${uke} 枚有效），暂不立直保留手牌变化弹性。`;
        } else if (runnerUp && uke > runnerUp.ukeireCount) {
          why = `切 ${fmtTile(tile)} 保留最佳搭子结构，进张比切 ${fmtTile(runnerUp.code)} 多 ${uke - runnerUp.ukeireCount} 枚。`;
        } else {
          why = `切出低价值孤张 ${fmtTile(tile)}，保护手牌好形搭子${routes ? `（兼顾 ${routes}）` : ""}。`;
        }
      }

      if (!effect) {
        if (isDefense) {
          effect = `继续沿现物与绝壁拆安牌兜底，非必要不冲生张。`;
        } else if (sh === 0) {
          effect = waitPreview ? `听 ${waitPreview}（共 ${uke} 枚），同时留意改良好形或高打点牌。` : `等待和牌进张或好形改良。`;
        } else {
          effect = waitPreview
            ? `保持 ${shantenLabel(sh)}，下一步重点等 ${waitPreview} 等进张（共 ${uke} 枚）。`
            : `保持 ${shantenLabel(sh)}（${uke} 枚进张），继续整理孤张向听牌推进。`;
        }
      }
    }
  }

  const tableSnapshot = table
    ? {
        roundLabel: table.roundLabel,
        roundWind: table.roundWind,
        seatWind: table.seatWind,
        honba: table.honba ?? 0,
        riichiSticks: table.riichiSticks ?? 0,
        remainingTiles: table.remainingTiles ?? null,
        doraIndicators: Array.isArray(table.doraIndicators) ? [...table.doraIndicators] : [],
        hand: Array.isArray(analysis?.handSlots)
          ? analysis.handSlots.map((x) => x.code)
          : Array.isArray(table.hand)
            ? [...table.hand]
            : table.hand,
        tsumo: table.tsumo ?? null,
        lastDiscard: table.lastDiscard ?? null,
        riichiPlayers: Array.isArray(table.riichiPlayers) ? [...table.riichiPlayers] : [],
        postRiichiSafeTiles: Array.isArray(table.postRiichiSafeTiles) ? [...table.postRiichiSafeTiles] : [],
        availableActions: Array.isArray(table.availableActions) ? [...table.availableActions] : [],
        scores: table.scores ? { ...table.scores } : null,
        discards: table.discards
          ? {
              self: [...(table.discards.self || [])],
              right: [...(table.discards.right || [])],
              across: [...(table.discards.across || [])],
              left: [...(table.discards.left || [])],
            }
          : null,
        melds: table.melds
          ? {
              self: (table.melds.self || []).map((m) => ({ tiles: [...(m.tiles || m)] })),
              right: (table.melds.right || []).map((m) => ({ tiles: [...(m.tiles || m)] })),
              across: (table.melds.across || []).map((m) => ({ tiles: [...(m.tiles || m)] })),
              left: (table.melds.left || []).map((m) => ({ tiles: [...(m.tiles || m)] })),
            }
          : null,
      }
    : null;

  return {
    category,
    why,
    effect,
    localTop,
    mortalTop,
    disagreement,
    disagreementNote,
    metrics: {
      shanten: chosenRec?.shanten ?? analysis?.currentShanten?.shanten ?? null,
      ukeireCount: chosenRec?.ukeireCount ?? analysis?.ukeire?.totalRemaining ?? null,
      ukeireTiles: formatUkeireTiles(chosenRec?.ukeireTiles ?? analysis?.ukeire?.tiles),
      expectedPoints: chosenRec?.value?.expectedPoints ?? null,
      safetyScore: chosenRec?.safety?.score ?? null,
      mortalQ: mortalTop?.qValue ?? null,
    },
    alternatives: recs
      .filter((r) => r.code !== tile)
      .slice(0, 2)
      .map((r) => ({
        tile: r.code,
        label: r.label,
        shanten: r.shanten,
        ukeireCount: r.ukeireCount,
        ukeireTiles: formatUkeireTiles(r.ukeireTiles),
        expectedPoints: r.value?.expectedPoints ?? null,
        safetyScore: r.safety?.score ?? null,
      })),
    tableSnapshot,
  };
}

export class JournalStore {
  constructor(baseDir) {
    if (!baseDir) throw new Error("缺少 journal 存储目录");
    this.baseDir = baseDir;
    this.cache = new Map();
    mkdirSync(this.baseDir, { recursive: true });
  }

  filePathFor(matchId) {
    return join(this.baseDir, `${matchId}.journal.jsonl`);
  }

  load(matchId) {
    if (this.cache.has(matchId)) return this.cache.get(matchId);
    const filePath = this.filePathFor(matchId);
    const entries = [];
    if (existsSync(filePath)) {
      const lines = readFileSync(filePath, "utf-8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        try {
          entries.push(JSON.parse(line));
        } catch {
          // Ignore malformed line
        }
      }
    }
    this.cache.set(matchId, entries);
    return entries;
  }

  record(matchId, entry) {
    const entries = this.load(matchId);
    const step = typeof entry.step === "number" ? entry.step : null;
    const last = entries.length > 0 ? entries[entries.length - 1] : null;
    const sameRound = !entry.roundLabel || !last?.roundLabel || last.roundLabel === entry.roundLabel;
    // Upsert if updating the exact same WebSocket step within the same round (e.g. Mortal or LLM finalized after local sync)
    if (step !== null && step >= 0 && last && last.step === step && sameRound) {
      const merged = {
        ...last,
        ...entry,
        turn: last.turn,
        at: new Date().toISOString(),
      };
      entries[entries.length - 1] = merged;
      this._rewrite(matchId, entries);
      return merged;
    }

    const record = {
      turn: entries.length + 1,
      at: new Date().toISOString(),
      step,
      ...entry,
    };
    entries.push(record);
    mkdirSync(this.baseDir, { recursive: true });
    appendFileSync(this.filePathFor(matchId), JSON.stringify(record) + "\n", "utf-8");
    return record;
  }

  /**
   * Asynchronously enriches an existing turn entry with LLM coaching commentary
   * without blocking real-time discard execution (Optimization B).
   * Scans backwards and respects `roundLabel` so later rounds reusing the same
   * WebSocket `step` (e.g. S74 in 东1局1本场) never overwrite an earlier round's entry!
   */
  annotateTurn(matchId, step, { category, why, effect, roundLabel } = {}) {
    const entries = this.load(matchId);
    let idx = -1;
    if (step !== undefined && step !== null) {
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].step !== step) continue;
        if (roundLabel && entries[i].roundLabel && entries[i].roundLabel !== roundLabel) continue;
        idx = i;
        break;
      }
    } else {
      idx = entries.length - 1;
    }
    if (idx < 0) return null;
    const target = { ...entries[idx] };
    if (typeof category === "string" && category.trim()) target.category = category.trim();
    if (typeof why === "string" && why.trim()) target.why = why.trim();
    if (typeof effect === "string" && effect.trim()) target.effect = effect.trim();
    target.annotatedByLlm = true;
    entries[idx] = target;
    this._rewrite(matchId, entries);
    return target;
  }

  clear(matchId) {
    this.cache.set(matchId, []);
    this._rewrite(matchId, []);
  }

  summarize(matchId) {
    const entries = this.load(matchId);
    const disagreements = entries.filter((e) => e.disagreement).length;
    return {
      totalTurns: entries.length,
      disagreements,
      latest: entries.length ? entries[entries.length - 1] : null,
      entries: entries.slice(-40),
    };
  }

  exportJsonl(matchId) {
    const entries = this.load(matchId);
    return entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "");
  }

  _rewrite(matchId, entries) {
    mkdirSync(this.baseDir, { recursive: true });
    writeFileSync(this.filePathFor(matchId), this.exportJsonl(matchId), "utf-8");
  }
}
