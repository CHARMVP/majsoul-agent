import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";

import {
  doraIndicatorToDora,
  doraIndicatorsToTiles,
  formatMpsz,
  parseSingleTile,
  parseTiles,
  sortTiles,
  tilesToCounts,
} from "../src/mahjong/tiles.mjs";
import { estimateHandValue, hanFuToPoints, hanToPoints } from "../src/mahjong/yaku.mjs";
import {
  calculateShanten,
  estimateTileSafety,
  evaluateTable,
} from "../src/mahjong/shanten.mjs";
import {
  computeGameRect,
  getActionButtonTarget,
  getHandTileTarget,
} from "../src/computer-use/layout.mjs";
import { buildActionPlan } from "../src/computer-use/planner.mjs";
import {
  buildNextFastMoves,
  buildTurnPlaybook,
  cachedDrawAnalysis,
  lookupDrawDecision,
} from "../src/policy/precompute.mjs";
import {
  buildPonderContext,
  matchPonderPlan,
  normalizePonderPlan,
  safeDeriveWaitingTable,
} from "../src/policy/ponder.mjs";
import { pickEarlyHonorFastDiscard, pickObviousAutoLlmMove } from "../src/policy/fast-turn.mjs";
import {
  DIRECT_FAST_ACTION_PROMPT,
  DIRECT_LLM_SYSTEM_PROMPT,
  buildDirectLlmRequest,
  callDirectLlm,
  parseCoachCommentaryJson,
  parseDirectLlmDecision,
  resolveDirectApiConfig,
} from "../src/policy/direct-llm.mjs";
import { startDesktopServer } from "../src/server/app-server.mjs";
import { MatchStore, buildAgentBrief, detectObservationWarnings } from "../src/state/store.mjs";
import { LiqiTableTracker, decodeWsFrame, decodeWsFrameBatch, mjaiToTile, tileToMjai, xorDecodeLiqi } from "../src/protocol/liqi.mjs";
import { ALLOWED_WEB_ORIGINS, buildBrowserAutoLoopScript } from "../src/protocol/web-loop.mjs";
import { MortalClient, getMortalAvailability, mapMjaiReactionToAction } from "../src/policy/mortal.mjs";
import {
  DEFAULT_LLM_CONFIG,
  SUPPORTED_LLM_MODELS,
  buildLlmSubagentSpec,
  buildPonderWorkerSpec,
  normalizeLlmConfig,
} from "../src/policy/llm-subagent.mjs";
import {
  expandTurnInput,
  formatCompactPonderText,
  formatCompactTurnText,
  resolveTileSlot,
} from "../src/policy/compact-brief.mjs";
import { renderCanvasHtml } from "../.github/extensions/majsoul-agent/ui.mjs";

const FIXTURES = {
  riichiPush: {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 52,
    doraIndicators: ["3p"],
    hand: ["2m", "3m", "4m", "9m", "9m", "0p", "6p", "7p", "3s", "4s", "6s", "7s", "8s"],
    tsumo: "1z",
    riichiPlayers: [],
    availableActions: ["riichi"],
    scores: { self: 25000, right: 25000, across: 25000, left: 25000 },
    discards: {
      self: ["9p", "1s", "4z", "7z"],
      right: ["1m", "9s", "3z", "5z"],
      across: ["2z", "9p", "1m", "6z"],
      left: ["1p", "9m", "4z", "2z"],
    },
    melds: { self: [], right: [], across: [], left: [] },
  },
  riichiFold: {
    roundLabel: "南2局 1本场",
    roundWind: "S",
    seatWind: "W",
    remainingTiles: 31,
    doraIndicators: ["7s"],
    hand: ["1m", "4m", "5m", "8m", "2p", "3p", "5p", "7p", "2s", "4s", "6s", "1z", "3z"],
    tsumo: "6p",
    riichiPlayers: ["right"],
    availableActions: [],
    scores: { self: 28400, right: 31200, across: 22100, left: 17300 },
    discards: {
      self: ["9s", "7z", "2z", "9p", "1s", "8p"],
      right: ["1z", "9m", "4p", "6z", "5z", "3m", "7s"],
      across: ["4z", "9s", "1p", "5z", "2z", "8s"],
      left: ["3z", "1m", "9p", "6z", "4z", "2m"],
    },
    melds: { self: [], right: [], across: [], left: [] },
  },
  yakuhaiPon: {
    roundLabel: "东3局 0本场",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 44,
    doraIndicators: ["4m"],
    hand: ["4m", "0m", "6m", "2p", "3p", "4p", "6p", "7p", "4s", "5s", "8s", "5z", "5z"],
    tsumo: null,
    lastDiscard: "5z",
    riichiPlayers: [],
    availableActions: ["pon", "skip"],
    scores: { self: 26800, right: 24200, across: 25500, left: 23500 },
    discards: {
      self: ["9m", "1p", "3z", "4z"],
      right: ["1s", "9p", "2z", "7z"],
      across: ["9s", "1m", "4z", "6z"],
      left: ["1p", "9m", "3z", "5z"],
    },
    melds: { self: [], right: [], across: [], left: [] },
  },
};

test("MPSZ tile parser supports red fives, honors, and dora indicator mapping", () => {
  const tiles = parseTiles("234m067p34678s99m1z");
  assert.equal(tiles.length, 14);
  assert.equal(tiles[3].code, "0p");
  assert.equal(tiles[3].isRed, true);
  assert.equal(formatMpsz(tiles), "23499m067p34678s1z");
  assert.equal(doraIndicatorToDora(parseSingleTile("9m").id), parseSingleTile("1m").id);
  assert.equal(doraIndicatorToDora(parseSingleTile("4z").id), parseSingleTile("1z").id);
  assert.equal(doraIndicatorToDora(parseSingleTile("7z").id), parseSingleTile("5z").id);
});

test("Shanten detects Agari (-1), Tenpai (0), Chiitoitsu, Kokushi, and four-copy waits", () => {
  assert.equal(calculateShanten(tilesToCounts(parseTiles("123m456p789s234s55z"))).shanten, -1);
  assert.equal(calculateShanten(tilesToCounts(parseTiles("234m067p34678s99m"))).shanten, 0);

  const chiitoi = calculateShanten(tilesToCounts(parseTiles("1133m5577p2299s1z")));
  assert.equal(chiitoi.shanten, 0);
  assert.equal(chiitoi.mode, "chiitoitsu");

  const kokushi = calculateShanten(tilesToCounts(parseTiles("19m19p19s1234567z")));
  assert.equal(kokushi.shanten, 0);
  assert.equal(kokushi.mode, "kokushi");

  assert.equal(evaluateTable({ hand: "1111z123m123s123p" }).currentShanten.shanten, 1);
  assert.throws(() => evaluateTable({ hand: "11111z123m123s12p" }), /四张/);
});

test("Yaku EV detects high-score flush routes and Riichi push/fold/pon decisions", () => {
  assert.equal(hanToPoints(5, false), 8000);
  assert.equal(hanToPoints(13, true), 48000);

  const val = estimateHandValue({
    counts: tilesToCounts(parseTiles("1234067892345p")),
    redDoraCount: 1,
    openMelds: 0,
    shanten: 1,
  });
  assert.ok(val.expectedPoints >= 12000);
  assert.ok(val.routes.some((r) => r.name.includes("清一色")));

  const push = evaluateTable(FIXTURES.riichiPush);
  assert.equal(push.topAction.type, "riichi");
  assert.equal(push.topAction.tile, "1z");
  assert.equal(push.recommendations[0].ukeireCount, 8);

  const fold = evaluateTable(FIXTURES.riichiFold);
  assert.equal(fold.posture, "fold");
  assert.equal(fold.topAction.tile, "1z");
  assert.equal(
    estimateTileSafety(parseSingleTile("1z").id, {
      riichiRivers: [parseTiles(FIXTURES.riichiFold.discards.right)],
    }).score,
    100
  );

  assert.equal(evaluateTable(FIXTURES.yakuhaiPon).callAdvice?.recommended, "pon");
});

test("Riichi lock, eligibility, furiten, and 16:9 click plans enforce exact slots and controls", () => {
  for (const override of [{ scores: { self: 900 } }, { remainingTiles: 3 }, { availableActions: [] }]) {
    assert.equal(evaluateTable({ ...FIXTURES.riichiPush, ...override }).topAction.type, "discard");
  }

  const locked = { ...FIXTURES.riichiPush, tsumo: "4p", riichiPlayers: ["self"], availableActions: [] };
  assert.equal(evaluateTable(locked).topAction.tile, "4p");
  assert.throws(() => buildActionPlan({ actionType: "discard", tile: "7p", tableState: locked }), /立直/);

  const riichiPlan = buildActionPlan({
    actionType: "riichi",
    tile: "1z",
    isTsumoTile: true,
    tableState: FIXTURES.riichiPush,
  });
  assert.equal(riichiPlan.steps.length, 2);
  assert.ok(riichiPlan.steps[0].normX < 0.8);
  assert.equal(riichiPlan.steps[1].kind, "double_click");

  const unordered = { hand: "99m234m067p34678s", tsumo: "1z", availableActions: [] };
  assert.equal(
    buildActionPlan({ tableState: unordered, actionType: "discard", tile: "9m" }).steps[0].x,
    getHandTileTarget({ tileIndex: 0 }).x
  );
  assert.throws(() => buildActionPlan({ tableState: unordered, actionType: "discard", tile: "5p" }), /槽位/);
  assert.throws(() => buildActionPlan({ tableState: unordered, actionType: "riichi", tile: "1z" }), /按钮/);

  const rect = computeGameRect({ x: 100, y: 50, width: 1920, height: 1180, insetTop: 100 });
  assert.deepEqual({ x: rect.x, y: rect.y, width: rect.width, height: rect.height }, {
    x: 100,
    y: 150,
    width: 1920,
    height: 1080,
  });
  assert.ok(
    getActionButtonTarget({ actionType: "skip", availableActions: ["pon", "skip"] }).x >
      getActionButtonTarget({ actionType: "pon", availableActions: ["pon", "skip"] }).x
  );
  assert.throws(() => computeGameRect({ width: 640, insetLeft: 641 }), /区域/);
});

test("Silent waiting precompute accelerates next draw and invalidates on sudden Riichi", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "majsoul-core-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  const id = "east-1";

  // 13-tile waiting sync automatically primes silent playbook
  const waiting = store.updateTable(id, {
    hand: "23499m067p34678s",
    tsumo: null,
    remainingTiles: 52,
    availableActions: [],
  });
  assert.ok(waiting.playbook);
  assert.equal(waiting.playbook.drawTable["0p"], undefined);
  assert.equal(waiting.playbook.drawTable["0s"].unseenCount, 1);

  // Switch to auto mode; drawing winning tile 2s reuses cached analysis & auto-plans tsumo
  store.setMode(id, { mode: "auto" });
  const won = store.updateTable(id, { tsumo: "2s", remainingTiles: 51, availableActions: ["tsumo"] });
  assert.equal(won.analysis, cachedDrawAnalysis(waiting.playbook, won.table, "balanced"));
  assert.equal(won.fastPath?.fastPath, "instant_win");
  assert.equal(won.fastPath?.skipLlm, true);
  assert.equal(won.pendingPlan?.actionType, "tsumo");
  assert.equal(won.pendingPlan?.autoGenerated, true);

  // Sudden opponent Riichi invalidates stale playbook
  const stale = lookupDrawDecision(waiting.playbook, {
    drawnTile: "2z",
    tableState: { ...waiting.table, tsumo: "2z", riichiPlayers: ["right"], availableActions: [] },
  });
  assert.equal(stale.hit, false);
  assert.equal(stale.stale, true);

  // Self-riichi forces 100% instant_tsumogiri on non-winning draws
  const selfRiichiBook = buildTurnPlaybook(
    { ...FIXTURES.riichiPush, riichiPlayers: ["self"] },
    { assumedDiscard: "1z" }
  );
  assert.equal(selfRiichiBook.instantCoveragePct, 100);
});

test("Suggest vs Auto guardrails, pause, persistence, and legacy file migration work cleanly", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "majsoul-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  const id = "guard";

  // Default mode is auto: updateTable automatically builds click plan
  const autoState = store.updateTable(id, FIXTURES.riichiPush);
  assert.equal(autoState.mode, "auto");
  assert.equal(autoState.pendingPlan?.autoGenerated, true);
  assert.equal(buildAgentBrief(autoState).candidates.length, 3);

  // Suggest mode never auto-creates pendingPlan on updateTable
  store.setMode(id, { mode: "suggest" });
  const suggested = store.updateTable(id, FIXTURES.riichiPush);
  assert.equal(suggested.mode, "suggest");
  assert.equal(suggested.pendingPlan, null);

  // Manual planAction creates a plan, pause clears it and blocks new plans
  const planned = store.planAction(id);
  const planId = planned.pendingPlan.id;
  assert.equal(planned.pendingPlan.actionType, "riichi");
  assert.equal(store.setMode(id, { paused: true }).pendingPlan, null);
  assert.throws(() => store.planAction(id), /暂停/);
  assert.throws(() => store.resolvePendingPlan(id, planId, "executed"), /失效/);

  // Executing a discard/riichi plan silently warms next-turn cache
  store.setMode(id, { paused: false, mode: "auto" });
  const resumed = store.updateTable(id, FIXTURES.riichiPush);
  assert.equal(resumed.pendingPlan.autoGenerated, true);
  const done = store.resolvePendingPlan(id, resumed.pendingPlan.id, "executed");
  assert.equal(done.pendingPlan.status, "executed");
  assert.ok(done.playbook);

  // Legacy persisted files migrate cleanly: advisor -> suggest, semi-auto -> auto
  writeFileSync(
    join(dir, "legacy-advisor.json"),
    JSON.stringify({ mode: "advisor", policy: { profile: "balanced" }, table: FIXTURES.riichiPush }),
    "utf-8"
  );
  const migratedAdvisor = new MatchStore(dir).load("legacy-advisor");
  assert.equal(migratedAdvisor.mode, "suggest");
  assert.equal(migratedAdvisor.profile, "balanced");
  assert.equal(migratedAdvisor.pendingPlan, null);

  writeFileSync(
    join(dir, "legacy-semi.json"),
    JSON.stringify({ mode: "semi-auto", table: FIXTURES.riichiPush }),
    "utf-8"
  );
  assert.equal(new MatchStore(dir).load("legacy-semi").mode, "auto");
});

test("Lean Canvas UI script initializes and renders core hand, advice, and click plan", async () => {
  const dir = mkdtempSync(join(tmpdir(), "majsoul-ui-"));
  try {
    const store = new MatchStore(dir);
    store.setMode("demo", { mode: "auto" });
    const state = store.updateTable("demo", FIXTURES.riichiPush);
    const html = renderCanvasHtml("demo");
    const elements = new Map(
      [...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, { style: {}, querySelector: () => null }])
    );
    elements.set("planActions", { append() {} });

    await runInNewContext(html.split("<script>")[1].split("</script>")[0], {
      document: {
        getElementById: (id) => elements.get(id),
        createElement: () => ({}),
      },
      fetch: async () => ({
        json: async () => ({
          state: { ...state, cacheCoveragePct: 96.2 },
          gameRect: computeGameRect(state.viewport),
        }),
      }),
      EventSource: class {},
    });

    assert.match(elements.get("handRow").innerHTML, /赤五筒/);
    assert.match(elements.get("recBody").innerHTML, /东/);
    assert.ok(elements.get("whyText").textContent.length > 5);
    assert.ok(elements.get("effectText").textContent.length > 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ISS-01 & ISS-04: Non-riichi opponent discards keep precompute hot and auto mode warms next turn", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "majsoul-iss01-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  const id = "live-cache";

  // 13-tile waiting sync primes playbook
  store.updateTable(id, {
    hand: "23499m067p34678s",
    tsumo: null,
    remainingTiles: 52,
    discards: { self: [], right: ["1m"], across: ["9p"], left: ["4z"] },
    availableActions: [],
  });

  // Non-riichi opponents each discard a new tile before our draw; fastPath MUST still hit!
  const hit = store.updateTable(id, {
    tsumo: "2s",
    remainingTiles: 48,
    discards: {
      self: [],
      right: ["1m", "7z"],
      across: ["9p", "3z"],
      left: ["4z", "1p"],
    },
    availableActions: ["tsumo"],
  });
  assert.equal(hit.fastPath?.fastPath, "instant_win");
  assert.equal(hit.fastPath?.skipLlm, true);

  // ISS-04: Auto mode warms next-turn playbook inside updateTable without needing confirm_action
  const autoTurn = store.updateTable(id, FIXTURES.riichiPush);
  assert.equal(autoTurn.pendingPlan?.actionType, "riichi");
  assert.ok(autoTurn.playbook);
  assert.equal(autoTurn.playbook.instantCoveragePct, 100);
});

test("ISS-02: Strategy protects completed ankou, recognizes kabe & post-riichi safe tiles, and blocks no-yaku dora pon", (t) => {
  // 2a: East-1 Turn 10 exact hand — must NOT break completed 222m ankou for fake Pinfu
  const turn10 = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 33,
    doraIndicators: ["8s"],
    hand: ["2m", "2m", "2m", "8m", "4p", "5p", "6p", "3s", "0s", "7s", "8s", "9s", "9s"],
    tsumo: "7m",
    riichiPlayers: [],
    availableActions: [],
    discards: { self: ["9m"], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const eval10 = evaluateTable(turn10, { profile: "big-hand" });
  assert.notEqual(eval10.topAction.tile, "2m");
  // Protects 222m ankou AND breaks furiten 78m (since 9m is in self river) by cutting 8m
  assert.equal(eval10.topAction.tile, "8m");

  // 2b: Kabe (777p meld + 3 visible 8p) makes 8p safe (78), and post-riichi safe tile scores 100
  const dir = mkdtempSync(join(tmpdir(), "majsoul-iss02-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  const s1 = store.updateTable("def", {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 14,
    doraIndicators: ["8s"],
    hand: ["2m", "2m", "2m", "7m", "8m", "4p", "5p", "8p", "0s", "7s", "8s", "9s", "9s"],
    tsumo: "6m",
    riichiPlayers: ["across"],
    availableActions: [],
    discards: {
      self: ["8p"],
      right: ["8p"],
      across: ["1z", "9p"],
      left: [],
    },
    melds: { self: [], right: [{ tiles: ["7p", "7p", "7p"] }], across: [], left: [] },
  });
  const rec8p = s1.analysis.recommendations.find((r) => r.code === "8p");
  assert.ok(rec8p.safety.score >= 78, `expected 8p kabe safety >= 78, got ${rec8p.safety.score}`);

  // Right discards 9s AFTER across's Riichi -> auto-tracked as 100% post-riichi safe tile!
  const s2 = store.updateTable("def", {
    hand: ["2m", "2m", "2m", "6m", "7m", "8m", "4p", "5p", "0s", "7s", "8s", "9s", "9s"],
    tsumo: "4m",
    remainingTiles: 10,
    discards: { self: ["8p"], right: ["8p", "9s"], across: ["1z", "9p", "3m"], left: [] },
  });
  assert.ok(s2.table.postRiichiSafeTiles.includes("9s"));
  const rec9s = s2.analysis.recommendations.find((r) => r.code === "9s");
  assert.equal(rec9s.safety.score, 100);

  // 2c: No-yaku dora pon trap (holding 99s with no yakuhai) must recommend skip
  const doraTrap = evaluateTable({
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 20,
    doraIndicators: ["8s"],
    hand: ["2m", "2m", "2m", "6m", "7m", "8m", "4p", "5p", "0s", "7s", "8s", "9s", "9s"],
    tsumo: null,
    lastDiscard: "9s",
    availableActions: ["pon", "skip"],
  });
  assert.equal(doraTrap.callAdvice?.recommended, "skip");
});

test("ISS-03 & ISS-05: Unity drag plans, confirm_dialog preset, and observation warnings work", () => {
  const dragViewport = { width: 1536, height: 896, insetTop: 32, discardStyle: "drag" };
  const riichiDrag = buildActionPlan({
    actionType: "riichi",
    tile: "1z",
    isTsumoTile: true,
    tableState: FIXTURES.riichiPush,
    viewport: dragViewport,
  });
  assert.equal(riichiDrag.steps.length, 2);
  assert.equal(riichiDrag.steps[0].kind, "drag");
  assert.equal(riichiDrag.steps[0].toX, riichiDrag.steps[0].x + 2);
  assert.equal(riichiDrag.steps[1].kind, "drag");
  assert.ok(riichiDrag.steps[1].toY < riichiDrag.steps[1].y - 150);

  const confirmPlan = buildActionPlan({ actionType: "confirm_dialog", viewport: dragViewport });
  assert.equal(confirmPlan.steps.length, 1);
  assert.equal(confirmPlan.steps[0].kind, "drag");

  // ISS-05: Missing Riichi button on mathematical closed tenpai triggers misread warning
  const misreadTable = { ...FIXTURES.riichiPush, availableActions: [] };
  const misreadWarnings = detectObservationWarnings(misreadTable, evaluateTable(misreadTable));
  assert.ok(misreadWarnings.some((w) => w.includes("立直")));

  // ISS-05: Out-of-order auto-sorted hand triggers monotonicity warning
  const badOrderTable = { ...FIXTURES.riichiPush, hand: ["2m", "5p", "3m", "9m", "9m", "0p", "6p", "7p", "3s", "4s", "6s", "7s", "8s"] };
  const orderWarnings = detectObservationWarnings(badOrderTable, evaluateTable(badOrderTable));
  assert.ok(orderWarnings.some((w) => w.includes("自动理牌")));
});

test("ISS-06..ISS-10: Accurate kanchan Riichi points, 1-shanten furiten guard, double-wind value, presets, and balanced default", (t) => {
  // ISS-06: Round-2 Turn 10 exact hand (kanchan 4m wait, no dora) -> 1 han dealer = 2000 pts, NOT 12000 Mangan!
  const r2Turn10 = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 36,
    doraIndicators: ["2z"],
    hand: ["3m", "5m", "6m", "6m", "6p", "6p", "7p", "1s", "2s", "3s", "6s", "7s", "8s"],
    tsumo: "5p",
    riichiPlayers: [],
    availableActions: ["riichi", "skip"],
    discards: { self: ["9p", "1z", "5z", "1m", "4z", "4p", "2m"], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const eval10 = evaluateTable(r2Turn10);
  const cut6p = eval10.recommendations.find((r) => r.code === "6p");
  assert.equal(cut6p.shanten, 0);
  assert.equal(cut6p.value.roundedHan, 1);
  assert.equal(cut6p.value.expectedPoints, 2000);
  assert.ok(!cut6p.value.routes.some((r) => r.name.includes("平和") || r.name.includes("三色")));

  // ISS-07: Round-2 Turn 9 exact hand (self river already has 1m) -> must cut 2m, NOT 5m (which leaves furiten 23m)!
  const r2Turn9 = {
    ...r2Turn10,
    remainingTiles: 40,
    tsumo: "2m",
    availableActions: [],
    discards: { self: ["9p", "1z", "5z", "1m", "4z", "4p"], right: [], across: [], left: [] },
  };
  const eval9 = evaluateTable(r2Turn9);
  assert.equal(eval9.topAction.tile, "2m");

  // ISS-08: Round-2 Turn 2 exact hand (dealer double-East 1z vs Green Dragon 6z) -> keeps 1z, cuts 6z!
  const r2Turn2 = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 65,
    doraIndicators: ["2z"],
    hand: ["1m", "3m", "5m", "6m", "6p", "7p", "1s", "2s", "3s", "6s", "8s", "1z", "6z"],
    tsumo: "8s",
    riichiPlayers: [],
    availableActions: [],
    discards: { self: ["9p"], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const eval2 = evaluateTable(r2Turn2);
  assert.equal(eval2.topAction.tile, "6z");

  // ISS-09: confirm_dialog updated to (0.91, 0.93) and toggle_no_call preset works
  const vp = { width: 1536, height: 896, insetTop: 32, discardStyle: "drag" };
  const confirmStep = buildActionPlan({ actionType: "confirm_dialog", viewport: vp }).steps[0];
  assert.equal(confirmStep.normX, 0.91);
  assert.equal(confirmStep.normY, 0.93);
  const noCallStep = buildActionPlan({ actionType: "toggle_no_call", viewport: vp }).steps[0];
  assert.equal(noCallStep.kind, "drag");
  assert.ok(noCallStep.x < 60);

  // ISS-10: Default profile is 'balanced' and resetMatch clears table while keeping viewport/mode
  const dir = mkdtempSync(join(tmpdir(), "majsoul-iss10-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  const init = store.load("fresh-match");
  assert.equal(init.profile, "balanced");
  assert.equal(init.mode, "auto");
  store.calibrateViewport("fresh-match", vp);
  store.updateTable("fresh-match", FIXTURES.riichiPush);
  const reset = store.resetMatch("fresh-match");
  assert.equal(reset.table, null);
  assert.equal(reset.viewport.discardStyle, "drag");
  assert.equal(reset.profile, "balanced");
});

test("Performance metrics log 6 stages to JSONL, compute P95/cache-hit stats, and support async precompute", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "majsoul-metrics-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  const id = "perf";

  // Turn 1: waiting state primes playbook asynchronously
  await new Promise((resolve) => {
    store.updateTable(
      id,
      {
        hand: "23499m067p34678s",
        tsumo: null,
        remainingTiles: 52,
        availableActions: [],
      },
      {
        timings: { captureMs: 320, visionParseMs: 2800 },
        asyncPrecompute: true,
        onPrecomputeDone: () => resolve(),
      }
    );
  });

  // Turn 2: winning draw hits precompute cache (skipLlm=true -> llmDecideMs=0) & backfills Turn 1 gameActMs
  store.updateTable(
    id,
    { tsumo: "2s", remainingTiles: 48, availableActions: ["tsumo"] },
    { timings: { captureMs: 290, visionParseMs: 2400, llmDecideMs: 999, prevGameActMs: 510 } }
  );

  const { summary, logPath } = store.getMetrics(id);
  assert.equal(summary.turns, 2);
  assert.equal(summary.cacheHits, 1);
  assert.equal(summary.cacheHitRatePct, 50);
  assert.equal(summary.skipLlmCount, 1);
  assert.equal(summary.recent[0].gameActMs, 510);
  assert.ok(summary.recent[0].precomputeMs > 0);
  assert.equal(summary.recent[1].llmDecideMs, 0);
  assert.ok(summary.stages.engineMs.avg >= 0);

  // Verify JSONL persistence on disk
  const lines = readFileSync(logPath, "utf-8").trim().split(/\r?\n/);
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).fastPath, "instant_win");

  // Clear resets metrics cleanly
  assert.equal(store.clearMetrics(id).summary.turns, 0);
});

test("ISS-11..ISS-13: executedTile warms override cache, ron skips precompute, and adjacent terminals are not isolated", (t) => {
  // ISS-13: 9s adjacent to 88s must NOT get the isolated-terminal bonus
  const r3Turn1 = {
    roundLabel: "东1局",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 69,
    doraIndicators: ["4m"],
    hand: ["2m", "3m", "7m", "7m", "8m", "9m", "7p", "8p", "2s", "3s", "8s", "8s", "9s"],
    tsumo: "7z",
    availableActions: [],
  };
  const ev1 = evaluateTable(r3Turn1);
  const rec9s = ev1.recommendations.find((r) => r.code === "9s");
  assert.ok(!rec9s.notes.some((n) => n.includes("孤张")));

  // ISS-11: Passing executedTile warms next-turn playbook for the overridden cut (7z instead of 9s)
  const dir = mkdtempSync(join(tmpdir(), "majsoul-iss11-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  const t1 = store.updateTable("r3", r3Turn1, { executedTile: "7z" });
  assert.ok(t1.playbook.waitingHand.includes("9s"));
  assert.ok(!t1.playbook.waitingHand.includes("7z"));

  // Next turn draws 8s (with 7z now in self river) -> MUST hit cache now!
  const t2 = store.updateTable("r3", {
    hand: ["2m", "3m", "7m", "7m", "8m", "9m", "7p", "8p", "2s", "3s", "8s", "8s", "9s"],
    tsumo: "8s",
    remainingTiles: 66,
    discards: { self: ["7z"] },
    availableActions: [],
  });
  assert.ok(t2.fastPath, "expected cache hit after executedTile warming");

  // ISS-12: Winning ron turn skips wasteful precomputation
  const ronTurn = store.updateTable("r3-ron", {
    hand: ["2m", "3m", "7m", "8m", "9m", "8p", "8p", "2s", "3s", "4s", "8s", "8s", "8s"],
    tsumo: null,
    lastDiscard: "1m",
    availableActions: ["ron", "skip"],
    riichiPlayers: ["self"],
  });
  assert.equal(ronTurn.playbook, null);
  assert.equal(store.getMetrics("r3-ron").summary.recent[0].precomputeMs, null);
});

test("OPT-07 & ISS-14..ISS-15: Open-meld suit threat avoids Round-4 6m deal-in, blocks premature Honitsu, and cuts 7p on Turn 4", () => {
  // Round-4 Turn 9 exact deal-in replay: right has open 222z meld & 7 discards with 0 manzu!
  const r4Turn9 = {
    roundLabel: "东1局",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 42,
    doraIndicators: ["6m"],
    hand: ["7m", "8m", "9m", "3p", "4p", "5p", "4s", "5s", "7s", "7s"],
    tsumo: "6m",
    availableActions: [],
    discards: {
      self: ["4z", "2z", "7z", "7p", "9s", "5s", "3z"],
      right: ["2s", "3z", "9p", "2s", "1p", "1s", "8p"],
      across: ["4z", "6z", "3z", "4p", "6p", "9s", "4z"],
      left: ["5z", "6z", "7z", "1p", "2m", "8s"],
    },
    melds: {
      self: [{ tiles: ["1z", "1z", "1z"] }],
      right: [{ tiles: ["2z", "2z", "2z"] }],
      across: [],
      left: [],
    },
  };
  const ev9 = evaluateTable(r4Turn9, { profile: "balanced" });
  assert.equal(ev9.topAction.tile, "9m");
  const rec9m = ev9.recommendations.find((r) => r.code === "9m");
  const rec6m = ev9.recommendations.find((r) => r.code === "6m");
  assert.ok(rec6m.safety.score <= 30, `expected 6m open-meld threat safety <= 30, got ${rec6m.safety.score}`);
  assert.ok(rec9m.score - rec6m.score >= 15, `expected 9m to beat 6m by >=15, got ${rec9m.score - rec6m.score}`);

  // ISS-14: Round-4 Turn 3 exact hand (off-suit dora 7m + 457p) must NOT falsely trigger Honitsu!
  const r4Turn3 = {
    roundLabel: "东1局",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 61,
    doraIndicators: ["6m"],
    hand: ["7m", "9m", "4p", "5p", "7p", "4s", "5s", "7s", "7s", "9s", "1z", "1z", "7z"],
    tsumo: "5s",
    availableActions: [],
  };
  const ev3 = evaluateTable(r4Turn3, { profile: "balanced" });
  assert.ok(!ev3.recommendations[0].value.routes.some((r) => r.name.includes("混一色")));
  // 2 confirmed han (Riichi + 1 Dora 7m, Dealer 40 fu = 3900; uncompleted 1z pair no longer inflates to 7800!)
  assert.equal(ev3.recommendations[0].value.expectedPoints, 3900);
  assert.ok(ev3.recommendations.slice(0, 2).some((r) => r.code === "7z"));

  // ISS-15: Round-4 Turn 4 exact hand -> cuts 7p (26 ukeire) over 9s (22 ukeire)!
  const r4Turn4 = {
    roundLabel: "东1局",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 57,
    doraIndicators: ["6m"],
    hand: ["7m", "9m", "4p", "5p", "7p", "4s", "5s", "5s", "7s", "7s", "9s", "1z", "1z"],
    tsumo: "8m",
    availableActions: [],
  };
  assert.equal(evaluateTable(r4Turn4, { profile: "balanced" }).topAction.tile, "7p");
});

test("OPT-08: Automatic epoch stage splitting and 1-round parallel nextFastMoves lookup", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "majsoul-opt08-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  const id = "split-speed";
  const vp = { width: 1536, height: 896, insetTop: 32, discardStyle: "drag" };
  store.calibrateViewport(id, vp);

  // Turn 1 (2-round mode, 1-shanten): screenshot ends at T0, update arrives at T0 + 14000ms (visionParseMs = 14000)
  const T0 = 1_760_000_000_000;
  store.updateTable(
    id,
    {
      roundLabel: "东1局",
      hand: ["2m", "3m", "4m", "6m", "7m", "9m", "3p", "4p", "5p", "2s", "5s", "7s", "9s"],
      tsumo: "1z",
      remainingTiles: 60,
      availableActions: [],
    },
    {
      updateArrivedAt: T0 + 14_000,
      timings: { captureStartedAt: T0 - 850, captureEndedAt: T0 },
    }
  );
  store.metrics.patchLastTurn(id, { canvasSyncMs: 0.2, updateDoneAt: T0 + 14_050 });

  // Verify nextFastMoves is compiled immediately with exact drag coordinates
  const fastMoves = store.getNextFastMoves(id);
  assert.ok(fastMoves);
  assert.ok(fastMoves.tsumogiri?.steps?.[0]?.kind === "drag");
  assert.ok(fastMoves.tsumogiri.onDraws.length > 0);
  assert.ok(buildNextFastMoves(store.load(id).playbook, vp).expectedHand.length === 13);

  // Turn 2 (2-round backfill for Turn 1 + Turn 2 executes in 1-round parallel fast-path!)
  // Turn 1 drag started 10,000ms after Turn 1 updateDoneAt -> Turn 1 llmDecideMs = 10000ms
  // Turn 1 drag took 1950ms -> oppWait 1200ms -> capture 870ms -> Turn 2 visionParse 13000ms
  const t1ActStart = T0 + 24_050;
  const t1ActEnd = t1ActStart + 1950;
  const t2CapStart = t1ActEnd + 1200;
  const t2CapEnd = t2CapStart + 870;
  const t2Arrive = t2CapEnd + 13_000;

  store.updateTable(
    id,
    {
      tsumo: "4z",
      remainingTiles: 56,
      discards: { self: ["1z"] },
      availableActions: [],
    },
    {
      updateArrivedAt: t2Arrive,
      timings: {
        prevActStartedAt: t1ActStart,
        prevActEndedAt: t1ActEnd,
        captureStartedAt: t2CapStart,
        captureEndedAt: t2CapEnd,
        speculativeParallel: true,
      },
    }
  );
  store.metrics.patchLastTurn(id, { canvasSyncMs: 0.2, updateDoneAt: t2Arrive + 45 });

  // Turn 3 backfills Turn 2's parallel action -> Turn 2 llmDecideMs MUST stay 0ms!
  const t2ActStart = t2Arrive + 10;
  const t2ActEnd = t2ActStart + 1980;
  const t3CapStart = t2ActEnd + 600;
  const t3CapEnd = t3CapStart + 840;
  const t3Arrive = t3CapEnd + 12_500;

  store.updateTable(
    id,
    {
      tsumo: "2z",
      remainingTiles: 52,
      discards: { self: ["1z", "4z"] },
      availableActions: [],
    },
    {
      updateArrivedAt: t3Arrive,
      timings: {
        prevActStartedAt: t2ActStart,
        prevActEndedAt: t2ActEnd,
        captureStartedAt: t3CapStart,
        captureEndedAt: t3CapEnd,
        speculativeParallel: true,
      },
    }
  );

  const { summary } = store.getMetrics(id);
  assert.equal(summary.turns, 3);
  // Turn 1 exact splits
  assert.equal(summary.recent[0].captureMs, 850);
  assert.equal(summary.recent[0].visionParseMs, 14_000);
  assert.equal(summary.recent[0].llmDecideMs, 10_000);
  assert.equal(summary.recent[0].gameActMs, 1950);
  // Turn 2 exact splits (1-round parallel -> llmDecideMs = 0, wallTurnMs dramatically drops!)
  assert.equal(summary.recent[1].oppWaitMs, 1200);
  assert.equal(summary.recent[1].captureMs, 870);
  assert.equal(summary.recent[1].visionParseMs, 13_000);
  assert.equal(summary.recent[1].llmDecideMs, 0);
  assert.equal(summary.recent[1].gameActMs, 1980);
  assert.ok(summary.recent[2].wallTurnMs < summary.recent[1].wallTurnMs - 8000);
  // Empirical pure-vision delta = avg(14000,13000,12500) - 10000 = 3166.67ms
  assert.equal(summary.textOnlyLlmAvgMs, 10_000);
  assert.equal(summary.estimatedPureVisionMs, 3166.67);
  assert.equal(summary.parallelFastCount, 2);
});

test("WebSocket liqi decoder & MatchStore wsFrames ingest decode live board state in sub-millisecond", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "majsoul-ws-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Minimal Protobuf encoder for building genuine XOR-encoded ActionPrototype Notify frames
  const encVarint = (n) => {
    const out = [];
    let v = BigInt(n);
    do {
      let b = Number(v & 0x7fn);
      v >>= 7n;
      if (v > 0n) b |= 0x80;
      out.push(b);
    } while (v > 0n);
    return out;
  };
  const fVarint = (num, val) => [...encVarint((num << 3) | 0), ...encVarint(val)];
  const fBytes = (num, buf) => [...encVarint((num << 3) | 2), ...encVarint(buf.length), ...buf];
  const fStr = (num, str) => fBytes(num, Buffer.from(str, "utf8"));
  const wrapAction = (step, actionName, innerBytes) => {
    const xorBytes = xorDecodeLiqi(Uint8Array.from(innerBytes)); // XOR is self-inverse
    const ap = [...fVarint(1, step), ...fStr(2, actionName), ...fBytes(3, xorBytes)];
    const top = [...fStr(1, ".lq.ActionPrototype"), ...fBytes(2, ap)];
    return Buffer.from([1, ...top]).toString("base64");
  };

  // Frame 1: ActionNewRound (East-1, 13 starting tiles for non-dealer seat 2, dora indicator 9p)
  const startTiles = ["1m", "2m", "3m", "5m", "6p", "9p", "3s", "4s", "6s", "1z", "2z", "6z", "7z"];
  const packedScores = [25000, 25000, 25000, 25000].flatMap(encVarint);
  const newRoundB64 = wrapAction(1, "ActionNewRound", [
    ...fVarint(1, 0),
    ...fVarint(2, 0),
    ...fVarint(3, 0),
    ...startTiles.flatMap((x) => fStr(4, x)),
    ...fBytes(6, packedScores),
    ...fVarint(8, 0),
    ...fVarint(13, 69),
    ...fStr(14, "9p"),
  ]);

  // Frame 2: Seat 0 (across from seat 2) discards 1s with Riichi
  const disc0B64 = wrapAction(2, "ActionDiscardTile", [
    ...fVarint(1, 0),
    ...fStr(2, "1s"),
    ...fVarint(3, 1),
  ]);

  // Frame 3: Seat 2 (self!) draws 0m -> auto-detects selfSeat = 2!
  const dealSelfB64 = wrapAction(3, "ActionDealTile", [
    ...fVarint(1, 2),
    ...fStr(2, "0m"),
    ...fVarint(3, 66),
  ]);

  // Frame 4: Seat 1 (left of seat 2) discards 6z with Pon operation for seat 2
  const opItem = [...fVarint(1, 3), ...fStr(2, "6z|6z")];
  const opList = [...fVarint(1, 2), ...fBytes(2, opItem)];
  const disc1PonB64 = wrapAction(4, "ActionDiscardTile", [
    ...fVarint(1, 1),
    ...fStr(2, "6z"),
    ...fVarint(3, 0),
    ...fBytes(4, opList),
  ]);

  // Verify standalone decoder
  const decodedNew = decodeWsFrame(newRoundB64);
  assert.equal(decodedNew.actionName, "ActionNewRound");
  assert.deepEqual(decodedNew.data.doras, ["9p"]);

  // Verify MatchStore ingests wsFrames directly and computes exact table state + sub-ms visionParseMs
  const store = new MatchStore(dir);
  const state = store.updateTable("ws-test", {
    wsFrames: [newRoundB64, disc0B64, dealSelfB64],
  });
  assert.equal(state.wsStatus.selfSeat, 2);
  assert.equal(state.wsStatus.isMyTurn, true);
  assert.equal(state.table.seatWind, "W");
  assert.equal(state.table.tsumo, "0m");
  assert.deepEqual(state.table.doraIndicators, ["9p"]);
  assert.deepEqual(state.table.riichiPlayers, ["across"]);
  assert.equal(state.table.scores.across, 24000);
  assert.ok(state.pendingPlan && state.pendingPlan.actionType === "discard");

  const { summary } = store.getMetrics("ws-test");
  assert.ok(summary.stages.visionParseMs.avg >= 0 && summary.stages.visionParseMs.avg < 50);

  // Verify Pon prompt parsing on next frame
  const tracker = new LiqiTableTracker();
  tracker.ingestBase64Frames([newRoundB64, disc1PonB64]);
  const ponPayload = tracker.toTablePayload();
  assert.equal(ponPayload.lastDiscard, "6z");
  assert.deepEqual(ponPayload.availableActions, ["pon", "skip"]);

  // Verify skipWaitMetrics avoids recording opponent-only frames as turns, and autoLoopScript compiles cleanly
  const waitStore = new MatchStore(dir);
  waitStore.updateTable("ws-wait", { wsFrames: [newRoundB64, disc0B64] }, { skipWaitMetrics: true });
  assert.equal(waitStore.getMetrics("ws-wait").summary.turns, 0);
  waitStore.updateTable("ws-wait", { wsFrames: [dealSelfB64] }, { skipWaitMetrics: true });
  assert.equal(waitStore.getMetrics("ws-wait").summary.turns, 1);

  assert.ok(ALLOWED_WEB_ORIGINS.has("https://game.maj-soul.com"));
  const loopSrc = buildBrowserAutoLoopScript({
    bridgeUrl: "http://127.0.0.1:50000/api/ws-bridge",
    bridgeToken: "abc123token",
    kickoffCurrentPlan: true,
  });
  assert.match(loopSrc, /X-Majsoul-Bridge-Token/);
  assert.match(loopSrc, /window\.__msAutoLoop/);
});

test("Mortal v4 mjai bridge, 3-engine switching (local/mortal/llm), and live ONNX worker decision", async (t) => {
  // 1. Tile notation round-trip
  for (const [mpsz, mjai] of [["0m", "5mr"], ["0p", "5pr"], ["0s", "5sr"], ["1z", "E"], ["5z", "P"], ["7z", "C"], ["4m", "4m"]]) {
    assert.equal(tileToMjai(mpsz), mjai);
    assert.equal(mjaiToTile(mjai), mpsz);
  }

  // 2. Non-dealer LiqiTableTracker buffers ActionNewRound until selfSeat is discovered, then emits full mjai stream
  const tracker = new LiqiTableTracker();
  tracker.applyAction({
    step: 1,
    actionName: "ActionNewRound",
    data: {
      chang: 0, ju: 0, ben: 0, liqibang: 0, leftTileCount: 69,
      scores: [25000, 25000, 25000, 25000], doras: ["4m"],
      tiles: ["2m", "3m", "4m", "9m", "9m", "0p", "6p", "7p", "3s", "4s", "6s", "7s", "8s"],
    },
  });
  tracker.applyAction({ step: 2, actionName: "ActionDiscardTile", data: { seat: 0, tile: "1z", isLiqi: false, moqie: false } });
  tracker.applyAction({ step: 3, actionName: "ActionDealTile", data: { seat: 1, tile: "2z", leftTileCount: 68 } });
  const mjaiEvents = tracker.drainMjaiEvents();
  assert.equal(mjaiEvents[0].type, "start_game");
  assert.equal(mjaiEvents[0].id, 1);
  assert.equal(mjaiEvents[1].type, "start_kyoku");
  assert.equal(mjaiEvents[1].tehais[1][5], "5pr");
  assert.equal(mjaiEvents[2].type, "dahai");
  assert.equal(mjaiEvents[3].type, "tsumo");
  assert.equal(mjaiEvents[3].pai, "S");

  // 3. MatchStore 3-engine mode switching persists cleanly
  const dir = mkdtempSync(join(tmpdir(), "majsoul-3brain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  assert.equal(store.load("b3").engine, "local");
  assert.equal(store.setMode("b3", { engine: "mortal" }).engine, "mortal");
  assert.equal(store.setMode("b3", { engine: "llm" }).engine, "llm");
  assert.equal(new MatchStore(dir).load("b3").engine, "llm");

  // 4. Reaction mapper handles reach + dahai peek
  const mappedReach = mapMjaiReactionToAction(
    { type: "reach", actor: 0, meta: { q_values: [1.42] } },
    { type: "dahai", actor: 0, pai: "E", tsumogiri: true },
    FIXTURES.riichiPush
  );
  assert.equal(mappedReach.actionType, "riichi");
  assert.equal(mappedReach.tile, "1z");
  assert.equal(mappedReach.isTsumoTile, true);

  // 5. Real local Mortal-S42 ONNX worker inference (runs whenever models/mortal is installed)
  if (getMortalAvailability().available) {
    const client = new MortalClient();
    t.after(() => client.close());
    const dealerEvents = [
      { type: "start_game", names: ["0", "1", "2", "3"], id: 0 },
      {
        type: "start_kyoku", bakaze: "E", dora_marker: "4m", kyoku: 1, honba: 0, kyotaku: 0, oya: 0,
        scores: [25000, 25000, 25000, 25000],
        tehais: [
          ["2m", "3m", "4m", "9m", "9m", "5pr", "6p", "7p", "3s", "4s", "6s", "7s", "8s"],
          new Array(13).fill("?"), new Array(13).fill("?"), new Array(13).fill("?"),
        ],
      },
      { type: "tsumo", actor: 0, pai: "E" },
    ];
    const res = await client.react("mortal-smoke", {
      playerId: 0,
      events: dealerEvents,
      table: FIXTURES.riichiPush,
      viewport: { width: 1002, height: 563, x: 0, y: 284, discardStyle: "drag" },
    });
    assert.equal(res.action.actionType, "riichi");
    assert.equal(res.action.tile, "1z");
    assert.equal(res.plan.steps.length, 2);
    assert.ok(res.evalMs > 0 && res.evalMs < 2000);
  }
});

test("LLM Sub-Agent workflow config defaults to gemini-4-neon, supports multiple models, and gates auto execution on plan_action", (t) => {
  // Default config
  const def = normalizeLlmConfig();
  assert.equal(def.model, "gemini-4-neon");
  assert.equal(def.reasoningEffort, "low");
  assert.equal(def.contextTier, "default");
  assert.ok(SUPPORTED_LLM_MODELS.some((m) => m.id === "gpt-6.3-astra"));
  assert.ok(SUPPORTED_LLM_MODELS.some((m) => m.id === "grok-4.7"));

  // Multi-model spec generation & unsupported effort normalization
  const geminiSpec = buildLlmSubagentSpec({ instanceId: "majsoul-console-1", matchId: "r9" });
  assert.equal(geminiSpec.model, "gemini-4-neon");
  assert.equal(geminiSpec.reasoning_effort, "low");
  assert.equal(geminiSpec.context_tier, "default");
  assert.match(geminiSpec.prompt, /majsoul_turn/);
  assert.match(geminiSpec.prompt, /五块理论/);
  assert.equal(def.autoSkipObviousCalls, true);

  const gptSpec = buildLlmSubagentSpec({
    instanceId: "majsoul-console-1",
    matchId: "r9",
    llmConfig: { model: "gpt-6.3-astra", reasoningEffort: "medium", includeMortalRef: true },
  });
  assert.equal(gptSpec.model, "gpt-6.3-astra");
  assert.equal(gptSpec.reasoning_effort, "medium");
  assert.match(gptSpec.prompt, /Mortal:/);

  const autoSpec = buildLlmSubagentSpec({ llmConfig: { model: "auto" } });
  assert.equal(autoSpec.model, "auto");
  assert.equal(autoSpec.reasoning_effort, undefined);

  // Store handoff: in 'llm' mode updateTable does NOT auto-approve pendingPlan; planAction approves it
  const dir = mkdtempSync(join(tmpdir(), "majsoul-llm-flow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  store.setMode("llm-m", {
    mode: "auto",
    engine: "llm",
    llmConfig: { model: "grok-4.7", reasoningEffort: "medium" },
  });
  const afterSync = store.updateTable("llm-m", FIXTURES.riichiPush);
  assert.equal(afterSync.pendingPlan, null);
  assert.equal(afterSync.llmConfig.model, "grok-4.7");

  const afterLlmPlan = store.planAction("llm-m", {
    actionType: "riichi",
    tile: "1z",
    isTsumoTile: true,
    category: "立直/默听",
    why: "两面听牌带赤五筒，先制立直收益最大。",
    effect: "锁定高打点并迫使他家弃和。",
  });
  assert.equal(afterLlmPlan.pendingPlan.approvedByLlm, true);
  assert.equal(afterLlmPlan.pendingPlan.actionType, "riichi");
  assert.equal(DEFAULT_LLM_CONFIG.model, "gemini-4-neon");
  assert.equal(afterLlmPlan.latestLearning.category, "立直/默听");
  assert.match(afterLlmPlan.latestLearning.why, /两面听牌/);
  assert.match(afterLlmPlan.latestLearning.effect, /高打点/);

  // Verify DecisionJournal persistence, disagreement detection, and HUD overlay toggle/script
  store.applyMortalDecision("llm-m", {
    action: { actionType: "discard", tile: "9m", tileIndex: 3, isTsumoTile: false, summary: "[Mortal v4] 推荐切 九万", qValue: 0.35 },
    plan: null,
    evalMs: 12.1,
  });
  const jSum = store.getJournal("llm-m").summary;
  assert.ok(jSum.totalTurns >= 1);
  assert.ok(jSum.disagreements >= 1);
  assert.match(jSum.latest.disagreementNote, /分歧/);
  assert.ok(Array.isArray(jSum.latest.metrics.ukeireTiles) && jSum.latest.metrics.ukeireTiles.length > 0);
  assert.equal(jSum.latest.tableSnapshot.tsumo, "1z");
  assert.equal(jSum.latest.tableSnapshot.hand.length, 13);
  // Snapshot must be directly replayable by evaluateTable()!
  assert.equal(evaluateTable(jSum.latest.tableSnapshot).phase, "discard");
  assert.equal(store.setMode("llm-m", { hudEnabled: false }).hudEnabled, false);
  const hudScript = buildBrowserAutoLoopScript({
    bridgeUrl: "http://127.0.0.1:50000/api/ws-bridge",
    bridgeToken: "tok",
  });
  assert.match(hudScript, /window\.__msHud/);
  assert.match(hudScript, /pointer-events:none/);
  assert.match(hudScript, /data\.animDelayMs/);
});

test("Opponent-turn Ponder & inline nextPlan matching, safety gating, and gpt-6-sol none effort", () => {
  // 1) gpt-6-sol supports reasoning_effort: "none" and ponder/fastTsumogiri defaults to true
  const fastCfg = normalizeLlmConfig({ model: "gpt-6-sol", reasoningEffort: "none" });
  assert.equal(fastCfg.model, "gpt-6-sol");
  assert.equal(fastCfg.reasoningEffort, "none");
  assert.equal(fastCfg.ponderEnabled, true);
  assert.equal(fastCfg.autoFastTsumogiri, true);
  assert.equal(fastCfg.conciseOutput, true);

  const fastSpec = buildLlmSubagentSpec({ instanceId: "majsoul-console-1", matchId: "p1", llmConfig: fastCfg });
  assert.equal(fastSpec.reasoning_effort, "none");
  assert.match(fastSpec.prompt, /q: \[/);
  assert.match(fastSpec.prompt, /sq: \[/);

  // 2) Derive 13-tile waiting table after Turn 1 discard ("6z") and build ponder context
  const turn1Table = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 64,
    doraIndicators: ["8m"],
    hand: ["1m", "2m", "4m", "5m", "0m", "7m", "9m", "2p", "3p", "8p", "3s", "4s", "3z"],
    tsumo: "6z",
    riichiPlayers: [],
    availableActions: [],
    discards: { self: [], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const waiting = safeDeriveWaitingTable(turn1Table, "6z");
  assert.equal(waiting.hand.length, 13);
  const pb = buildTurnPlaybook(waiting);
  const ctx = buildPonderContext(waiting, pb);
  assert.equal(ctx.waitingHand.length, 13);
  assert.ok(ctx.defaultHint);

  const plan = normalizePonderPlan(
    {
      defaultDiscard: "3z",
      onDraw: { "8m": "1m" },
      category: "牌效",
      why: "切孤张西保留两面",
      effect: "进张稳定",
    },
    waiting
  );
  assert.ok(plan);

  // 3a) Benign draw hits defaultDiscard ("3z") when shanten/ukeire safety holds
  const draw2s = { ...waiting, tsumo: "2s", availableActions: [] };
  const hitDefault = matchPonderPlan(plan, draw2s, evaluateTable(draw2s));
  assert.equal(hitDefault.hit, true);
  assert.equal(hitDefault.source, "ponder_default");
  assert.equal(hitDefault.move.tile, "3z");

  // 3b) Explicit onDraw branch ("8m" -> cut "1m") hits ponder_branch
  const draw8m = { ...waiting, tsumo: "8m", availableActions: [] };
  const hitBranch = matchPonderPlan(plan, draw8m, evaluateTable(draw8m));
  assert.equal(hitBranch.hit, true);
  assert.equal(hitBranch.source, "ponder_branch");
  assert.equal(hitBranch.move.tile, "1m");

  // 3c) Sudden opponent Riichi MUST invalidate ponder plan and wake live LLM!
  const drawRiichiOpp = { ...waiting, tsumo: "2s", riichiPlayers: ["right"], availableActions: [] };
  const missRiichi = matchPonderPlan(plan, drawRiichiOpp, evaluateTable(drawRiichiOpp));
  assert.equal(missRiichi.hit, false);
  assert.equal(missRiichi.reason, "riichi_changed");

  // 3d) Sudden Riichi availability for self MUST NOT auto-execute defaultDiscard
  const drawCanRiichi = { ...waiting, tsumo: "2s", availableActions: ["riichi"] };
  const missSelfRiichi = matchPonderPlan(plan, drawCanRiichi, evaluateTable(drawCanRiichi));
  assert.equal(missSelfRiichi.hit, false);
  assert.equal(missSelfRiichi.reason, "riichi_available");

  // 3e) Shanten-drop / rank-drop safety net rejects a bad defaultDiscard (e.g., breaking completed 234s sequence)
  const badPlan = normalizePonderPlan({ defaultDiscard: "3s" }, waiting);
  const missShanten = matchPonderPlan(badPlan, draw2s, evaluateTable(draw2s));
  assert.equal(missShanten.hit, false);
  assert.ok(["shanten_drop", "ukeire_gap", "shanten_or_rank_drop"].includes(missShanten.reason));

  // 4) Dora indicator -> real dora tile mapping + Ponder context separation
  assert.deepEqual(doraIndicatorsToTiles(["8m", "9p", "4z", "7z"]), ["9m", "1p", "1z", "5z"]);
  assert.deepEqual(ctx.doraIndicators, ["8m"]);
  assert.deepEqual(ctx.doraTiles, ["9m"]);
});

test("R14 audit fixes: doraTiles in agentBrief, metrics backfill on LLM override, and LLM-vs-Local disagreement", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "majsoul-r14-fix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  const id = "audit-fix";
  store.setMode(id, { mode: "auto", engine: "llm" });

  // Indicator 8m -> real Dora is 9m!
  const synced = store.updateTable(id, {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 58,
    doraIndicators: ["8m"],
    hand: ["2m", "5m", "6m", "7m", "4p", "5p", "6p", "7p", "1s", "2s", "3s", "3s", "7m"],
    tsumo: "1z",
    availableActions: [],
  });
  const brief = buildAgentBrief(synced);
  assert.deepEqual(brief.doraIndicators, ["8m"]);
  assert.deepEqual(brief.doraTiles, ["9m"]);

  // Local engine wants to cut 1z; suppose LLM overrides and cuts 2m instead
  assert.equal(synced.analysis.topAction.tile, "1z");
  store.planAction(id, {
    actionType: "discard",
    tile: "2m",
    tileIndex: 0,
    isTsumoTile: false,
    category: "牌效",
    why: "测试覆盖切牌",
    effect: "验证 metrics 回填与分歧检测",
  });

  // 1) metrics.jsonl MUST backfill actual LLM tile ('2m'), not stale local recommendation ('1z')
  const metricsRecent = store.getMetrics(id).summary.recent;
  assert.equal(metricsRecent[metricsRecent.length - 1].tile, "2m");
  assert.equal(metricsRecent[metricsRecent.length - 1].actionType, "discard");

  // 2) journal.jsonl MUST NOT fire fake rule-engine disagreement when Mortal is absent,
  //    and MUST fire 有分歧 (Agent vs Mortal v4) when Mortal disagrees!
  assert.equal(store.getJournal(id).summary.latest.disagreement, false);
  store.applyMortalDecision(id, {
    action: { actionType: "discard", tile: "7m", tileIndex: 3, isTsumoTile: false, summary: "切 七万", qValue: 0.42 },
    evalMs: 11.0,
  });
  const jLatest = store.getJournal(id).summary.latest;
  assert.equal(jLatest.disagreement, true);
  assert.match(jLatest.disagreementNote, /有分歧：Agent 选.*二万/);
  assert.match(jLatest.disagreementNote, /备选方案为.*七万/);
});

test("Multi-turn discardQueue and defensive Riichi safeQueue advance safely and invalidate on new Riichi", () => {
  // 1) Multi-turn early isolated-tile cleanup queue (replays R15 T1 -> T3 -> T4!)
  const t1Waiting = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 64,
    doraIndicators: ["5s"],
    hand: ["1m", "3m", "0m", "6p", "7p", "9p", "1s", "2s", "2s", "3s", "8s", "6z", "6z"],
    tsumo: null,
    riichiPlayers: [],
    availableActions: [],
    discards: { self: ["7z"], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const qPlan = normalizePonderPlan({ discardQueue: ["9p", "8s"] }, t1Waiting);
  assert.deepEqual(qPlan.discardQueue, ["9p", "8s"]);

  // Draw 5m -> pops "9p" and re-keys remainingPlan to ["8s"]!
  const draw5m = { ...t1Waiting, tsumo: "5m" };
  const h1 = matchPonderPlan(qPlan, draw5m, evaluateTable(draw5m));
  assert.equal(h1.hit, true);
  assert.equal(h1.source, "ponder_queue");
  assert.equal(h1.move.tile, "9p");
  assert.deepEqual(h1.remainingPlan.discardQueue, ["8s"]);

  // Next draw 3z on post-9p hand -> pops "8s" and empties queue!
  const post9p = safeDeriveWaitingTable(draw5m, "9p");
  const draw3z = { ...post9p, tsumo: "3z" };
  const h2 = matchPonderPlan(h1.remainingPlan, draw3z, evaluateTable(draw3z));
  assert.equal(h2.hit, true);
  assert.equal(h2.move.tile, "8s");
  assert.equal(h2.remainingPlan, null);

  // 2) Defensive safeQueue against opponent Riichi: 100% genbutsu tsumogiri preserves queue, hand genbutsu pops queue, unsafe tile rejected
  const foldWaiting = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 36,
    doraIndicators: ["5s"],
    hand: ["1m", "2m", "4m", "0m", "6p", "7p", "7p", "2s", "2s", "3s", "4s", "6z", "6z"],
    tsumo: null,
    riichiPlayers: ["left"],
    availableActions: [],
    discards: { self: ["7z", "9p", "8s", "3z", "1s", "3m"], right: [], across: [], left: ["2m", "4m", "6p", "3s"] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const safePlan = normalizePonderPlan({ safeQueue: ["6p", "3s", "7p"] }, foldWaiting);

  // Drawing 100% genbutsu (4m) -> tsumogiris 4m AND preserves safeQueue intact!
  const drawSafe = { ...foldWaiting, tsumo: "4m" };
  const sf1 = matchPonderPlan(safePlan, drawSafe, evaluateTable(drawSafe));
  assert.equal(sf1.hit, true);
  assert.equal(sf1.source, "ponder_safe_tsumo");
  assert.equal(sf1.move.tile, "4m");
  assert.equal(sf1.move.isTsumoTile, true);
  assert.deepEqual(sf1.remainingPlan.safeQueue, ["6p", "3s", "7p"]);

  // Drawing dangerous tile (5p) -> pops 100% genbutsu "6p" from safeQueue!
  const drawDanger = { ...foldWaiting, tsumo: "5p" };
  const sf2 = matchPonderPlan(sf1.remainingPlan, drawDanger, evaluateTable(drawDanger));
  assert.equal(sf2.hit, true);
  assert.equal(sf2.source, "ponder_safe_queue");
  assert.equal(sf2.move.tile, "6p");
  assert.deepEqual(sf2.remainingPlan.safeQueue, ["3s", "7p"]);

  // A NEW second player declares Riichi -> MUST invalidate safeQueue immediately so LLM re-evaluates!
  const drawDoubleRiichi = { ...foldWaiting, tsumo: "5p", riichiPlayers: ["left", "right"] };
  const sf3 = matchPonderPlan(safePlan, drawDoubleRiichi, evaluateTable(drawDoubleRiichi));
  assert.equal(sf3.hit, false);
  assert.equal(sf3.reason, "riichi_changed");
});

test("Optimization ① & ②: Stateless Direct LLM API client (Gemini/OpenAI + no key on disk) and autoEarlyHonors guards", async (t) => {
  // 1) Direct LLM client: Gemini native REST with thinkingBudget=0 & markdown-fenced JSON parsing
  const sampleBrief = {
    phase: "discard",
    round: "东1局",
    seatWind: "S",
    rem: 64,
    doraIndicators: ["5s"],
    doraTiles: ["6s"],
    hand: ["1m", "3m", "0m", "6p", "7p", "1s", "2s", "2s", "3s", "8s", "6z", "6z", "7z"],
    tsumo: "9p",
    avail: [],
  };
  const gemCfg = resolveDirectApiConfig({ enabled: true, provider: "gemini", model: "gemini-2.5-flash", apiKey: "test-key", thinkingBudget: 0 }, {});
  assert.equal(gemCfg.ready, true);
  const gemReq = buildDirectLlmRequest(sampleBrief, gemCfg);
  assert.match(gemReq.url, /gemini-2\.5-flash:generateContent/);
  assert.equal(gemReq.headers["x-goog-api-key"], "test-key");
  assert.equal(gemReq.body.generationConfig.thinkingConfig.thinkingBudget, 0);

  const gemRes = await callDirectLlm(sampleBrief, gemCfg, {
    env: {},
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '```json\n{"actionType":"discard","tile":"7z","category":"牌效","why":"先切孤张中","effect":"保留好形","nextPlan":{"discardQueue":["9p","8s"]}}\n```' }] } }],
      }),
    }),
  });
  assert.equal(gemRes.decision.actionType, "discard");
  assert.equal(gemRes.decision.tile, "7z");
  assert.equal(gemRes.decision.tileIndex, 12);
  assert.equal(gemRes.decision.isTsumoTile, false);
  assert.deepEqual(gemRes.decision.nextPlan.discardQueue, ["9p", "8s"]);

  // 2) OpenAI Responses API (/v1/responses) auto-clamps none -> low for gpt-6.1-sol & supports shorthand q/sq
  const sol61Cfg = resolveDirectApiConfig({ enabled: true, provider: "openai", baseUrl: "http://127.0.0.1:4141/v1", model: "gpt-6.1-sol", reasoningEffort: "none" }, {});
  const sol61Req = buildDirectLlmRequest(sampleBrief, sol61Cfg, { useResponsesApi: true });
  assert.match(sol61Req.url, /\/responses$/);
  assert.equal(sol61Req.body.reasoning.effort, "low");
  const sol61Res = await callDirectLlm(sampleBrief, sol61Cfg, {
    env: {},
    fetchImpl: async (url) => {
      assert.match(url, /\/responses$/);
      return {
        ok: true,
        json: async () => ({
          output_text: '{"act":"d","tile":"7z","why":"7z为无靠孤张字牌","effect":"保留中张搭子，重点等五万、八万进张","q":["9p","8s"]}',
        }),
      };
    },
  });
  assert.equal(sol61Res.decision.tile, "7z");
  assert.deepEqual(sol61Res.decision.nextPlan.discardQueue, ["9p", "8s"]);

  const ollamaCfg = resolveDirectApiConfig({ enabled: true, provider: "openai", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:14b" }, {});
  assert.equal(ollamaCfg.ready, true);
  assert.equal(ollamaCfg.isLocalEndpoint, true);
  const parsedTsumo = parseDirectLlmDecision('{"actionType":"discard","tile":"tsumogiri","category":"牌效","why":"摸切","effect":"等关键进张"}', sampleBrief);
  assert.equal(parsedTsumo.tile, "9p");
  assert.equal(parsedTsumo.isTsumoTile, true);
  assert.equal(parsedTsumo.tileIndex, 13);

  // 3) Security: MatchStore.save() MUST strip directApi.apiKey before writing JSON to disk!
  const dir = mkdtempSync(join(tmpdir(), "majsoul-direct-sec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  store.setMode("sec", {
    engine: "llm",
    llmConfig: { directApi: { enabled: true, provider: "gemini", model: "gemini-2.5-flash", apiKey: "SUPER_SECRET_KEY" } },
  });
  const onDisk = readFileSync(store.filePathFor("sec"), "utf-8");
  assert.ok(!onDisk.includes("SUPER_SECRET_KEY"));

  // 4) Optimization ②: autoEarlyHonors hits obvious Turn-1 singleton guest wind, rejects Dora / pairs / 2-shanten / Riichi
  const t1GuestWind = {
    roundLabel: "东1局",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 69,
    doraIndicators: ["8p"],
    hand: ["2m", "3m", "4m", "0m", "9m", "1p", "6p", "7p", "1s", "2s", "4s", "6s", "3z"],
    tsumo: "4s",
    riichiPlayers: [],
    availableActions: [],
    discards: { self: [], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const evT1 = evaluateTable(t1GuestWind);
  const fastT1 = pickEarlyHonorFastDiscard(t1GuestWind, evT1, { autoEarlyHonors: true });
  assert.ok(fastT1);
  assert.equal(fastT1.tile, "3z");

  // Guard A: if 3z IS the Dora (indicator 2z -> dora 3z), NEVER auto-cut 3z (and when forced top-1 is Dora, return null)!
  const t1DoraWind = { ...t1GuestWind, doraIndicators: ["2z"] };
  const evDoraWind = evaluateTable(t1DoraWind);
  assert.notEqual(pickEarlyHonorFastDiscard(t1DoraWind, evDoraWind, { autoEarlyHonors: true })?.tile, "3z");
  const forcedDoraEval = { ...evT1, recommendations: [{ ...evT1.recommendations[0], code: "3z" }] };
  assert.equal(pickEarlyHonorFastDiscard(t1DoraWind, forcedDoraEval, { autoEarlyHonors: true }), null);

  // Guard B: if an opponent has declared Riichi, NEVER auto-cut!
  const t1OppRiichi = { ...t1GuestWind, riichiPlayers: ["right"] };
  assert.equal(pickEarlyHonorFastDiscard(t1OppRiichi, evaluateTable(t1OppRiichi), { autoEarlyHonors: true }), null);

  // Guard C: disabled toggle -> returns null
  assert.equal(pickEarlyHonorFastDiscard(t1GuestWind, evT1, { autoEarlyHonors: false }), null);

  // Guard D: pickObviousAutoLlmMove routes early honor cleanly in llm auto mode
  const routed = pickObviousAutoLlmMove(
    { engine: "llm", mode: "auto", paused: false, table: t1GuestWind, analysis: evT1, llmConfig: { autoEarlyHonors: true } },
    { isMyTurn: true, roundEnded: false }
  );
  assert.equal(routed?.tile, "3z");

  // 5) Anytime Deadline Guard config clamping (defaults to 8000ms = 8s Mortal v4 fallback) & mortalAdvice freshness reset on new updateTable
  assert.equal(normalizeLlmConfig().maxLlmWaitMs, 8000);
  assert.equal(normalizeLlmConfig({ maxLlmWaitMs: 0 }).maxLlmWaitMs, 0);
  assert.equal(normalizeLlmConfig({ maxLlmWaitMs: 1000 }).maxLlmWaitMs, 2500);
  store.updateTable("sec", t1GuestWind);
  store.applyMortalDecision("sec", {
    action: { actionType: "discard", tile: "3z", tileIndex: 12, isTsumoTile: false, summary: "3z", qValue: 0.4 },
    evalMs: 11.2,
  });
  assert.equal(store.load("sec").mortalAdvice?.tile, "3z");
  store.updateTable("sec", { ...t1GuestWind, tsumo: "5s" });
  assert.equal(store.load("sec").mortalAdvice, null);
});

test("Pure-LLM Optimizations A+B+C+D: compact ~85-token brief, auto tileIndex, shorthand act/q/sq, async annotate, and dual ponder spec", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "majsoul-abcd-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  store.setMode("abcd", { mode: "auto", engine: "llm" });
  const state = store.updateTable("abcd", {
    roundLabel: "东1局",
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 58,
    doraIndicators: ["5s"],
    hand: ["1m", "3m", "0m", "6p", "7p", "1s", "2s", "2s", "3s", "8s", "6z", "6z", "7z"],
    tsumo: "9p",
    discards: { self: ["4z"], right: ["1p", "9s"], across: [], left: [] },
    availableActions: [],
  });

  // A: Ultra-compact text brief (<220 chars, explicit real Dora 6s vs indicator 5s)
  const txt = formatCompactTurnText(state, { lastStep: 42, isMyTurn: true, roundEnded: false });
  assert.ok(txt.length < 220, `expected compact brief <220 chars, got ${txt.length}: ${txt}`);
  assert.match(txt, /宝:6s\(指5s\)/);
  assert.match(txt, /手:130m 67p 12238s 667z 摸:9p/);
  assert.match(txt, /推:/);

  // A+B: Shorthand act/q/sq + server-side tileIndex/isTsumoTile resolution (zero index counting!)
  const expanded = expandTurnInput({ act: "d", tile: "7z", q: ["9p", "8s"] }, state);
  assert.equal(expanded.actionType, "discard");
  assert.equal(expanded.tile, "7z");
  assert.equal(expanded.tileIndex, 12);
  assert.equal(expanded.isTsumoTile, false);
  assert.deepEqual(expanded.nextPlan.discardQueue, ["9p", "8s"]);

  const tsumoSlot = resolveTileSlot(state.table, state.analysis, "tsumogiri");
  assert.equal(tsumoSlot.tile, "9p");
  assert.equal(tsumoSlot.tileIndex, 13);
  assert.equal(tsumoSlot.isTsumoTile, true);

  // PlanAction works without tileIndex/why/effect, then async annotateTurn enriches the journal!
  store.planAction("abcd", { actionType: "discard", tile: "7z" });
  const beforeAnn = store.getJournal("abcd").summary.latest;
  assert.ok(beforeAnn.why.length > 0);
  const afterAnn = store.journal.annotateTurn("abcd", beforeAnn.step, {
    category: "牌效",
    why: "异步教练点评：先切单张中保留赤五与发对子。",
    effect: "保持3向听最高进张。",
  });
  assert.equal(afterAnn.annotatedByLlm, true);
  assert.match(store.getJournal("abcd").summary.latest.why, /异步教练点评/);

  // C+D: Relay handoff prompt & dedicated non-blocking Ponder worker spec + compact Ponder text
  const mainSpec = buildLlmSubagentSpec({ instanceId: "majsoul-console-1", matchId: "abcd", agentId: "main-1", maxLiveTurns: 5 });
  assert.match(mainSpec.prompt, /maxLiveTurns: 5/);
  assert.match(mainSpec.prompt, /免传 `tileIndex`/);
  const ponderSpec = buildPonderWorkerSpec({ instanceId: "majsoul-console-1", matchId: "abcd" });
  assert.match(ponderSpec.prompt, /role: "ponder"/);
  const waiting = safeDeriveWaitingTable(state.table, "7z");
  const pTxt = formatCompactPonderText(waiting, buildPonderContext(waiting, buildTurnPlaybook(waiting)), 42);
  assert.match(pTxt, /^PONDER S42/);
  assert.ok(pTxt.length < 180);
});

test("R20 code-review fixes: onDraw Riichi guard, double-Riichi postRiichiSafeTiles reset, and opponent red-5 Ankan", () => {
  // 1) T21 Riichi-skip bug: plain string onDraw MUST NOT silently discard when Riichi button is available!
  const tenpaiWaiting = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "W",
    remainingTiles: 12,
    doraIndicators: ["8p"],
    hand: ["1m", "2m", "3m", "5m", "5m", "4p", "0p", "7p", "8p", "9p", "4s", "0s", "1z"],
    tsumo: null,
    riichiPlayers: [],
    availableActions: [],
    discards: { self: ["2z"], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const draw3sRiichi = { ...tenpaiWaiting, tsumo: "3s", availableActions: ["riichi", "skip"] };
  const ev3s = evaluateTable(draw3sRiichi);

  const plainPlan = normalizePonderPlan({ onDraw: { "3s": "1z" } }, tenpaiWaiting);
  const blocked = matchPonderPlan(plainPlan, draw3sRiichi, ev3s);
  assert.equal(blocked.hit, false);
  assert.equal(blocked.reason, "riichi_available");

  // Explicit shorthand "r:1z" or "立1z" authorizes Riichi cleanly!
  const explicitRiichiPlan = normalizePonderPlan({ onDraw: { "3s": "立1z" } }, tenpaiWaiting);
  const allowed = matchPonderPlan(explicitRiichiPlan, draw3sRiichi, ev3s);
  assert.equal(allowed.hit, true);
  assert.equal(allowed.move.actionType, "riichi");
  assert.equal(allowed.move.tile, "1z");

  // 2) Double-Riichi postRiichiSafeTiles reset: tile discarded before 2nd Riichi MUST NOT stay 100% safe!
  const tracker = new LiqiTableTracker();
  tracker.applyAction({
    step: 1,
    actionName: "ActionNewRound",
    data: {
      chang: 0, ju: 0, ben: 0, liqibang: 0, leftTileCount: 69,
      scores: [25000, 25000, 25000, 25000], doras: ["4m"],
      tiles: ["1m", "2m", "3m", "4m", "5m", "6m", "2p", "3p", "4p", "7p", "8p", "2s", "3s"],
    },
  });
  tracker.applyAction({ step: 2, actionName: "ActionDealTile", data: { seat: 1, tile: "9s", leftTileCount: 68 } });
  // Seat 0 declares 1st Riichi
  tracker.applyAction({ step: 3, actionName: "ActionDiscardTile", data: { seat: 0, tile: "1z", isLiqi: true, moqie: false } });
  // Seat 2 discards 5p after Seat 0's Riichi -> safe against Seat 0
  tracker.applyAction({ step: 4, actionName: "ActionDiscardTile", data: { seat: 2, tile: "5p", isLiqi: false, moqie: false } });
  assert.ok(tracker.toTablePayload().postRiichiSafeTiles.includes("5p"));
  // Seat 3 declares 2nd Riichi! 5p MUST be cleared from postRiichiSafeTiles!
  tracker.applyAction({ step: 5, actionName: "ActionDiscardTile", data: { seat: 3, tile: "2z", isLiqi: true, moqie: false } });
  assert.ok(!tracker.toTablePayload().postRiichiSafeTiles.includes("5p"));
  // Seat 2 discards 9p AFTER both Riichis -> now truly joint-safe!
  tracker.applyAction({ step: 6, actionName: "ActionDiscardTile", data: { seat: 2, tile: "9p", isLiqi: false, moqie: false } });
  assert.ok(tracker.toTablePayload().postRiichiSafeTiles.includes("9p"));

  // 3) Opponent Ankan on red 5 (0s) MUST build 1 red + 3 normal fives without throwing duplicate-red error!
  tracker.applyAction({ step: 7, actionName: "ActionAnGangAddGang", data: { seat: 0, type: 3, tile: "0s" } });
  const payloadAfterKan = tracker.toTablePayload();
  assert.equal(evaluateTable(payloadAfterKan).phase, "discard");
  const oppKan = payloadAfterKan.melds.left[0].tiles;
  assert.deepEqual(oppKan, ["0s", "5s", "5s", "5s"]);
});

test("Desktop standalone server serves modern SVG console, enforces bridge token auth, and manages match history", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "majsoul-desktop-srv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const srv = await startDesktopServer({
    dataDir: dir,
    matchId: "desk-1",
    initialMode: "suggest",
    loadEnv: false,
  });
  t.after(() => srv.close());

  // 1) Serves modern HTML & SVG tile renderer
  const html = await fetch(srv.url).then((r) => r.text());
  assert.match(html, /雀魂 AI 桌面控制台/);
  assert.match(html, /Agent 模式/);
  const svgJs = await fetch(`${srv.url}tiles-svg.js`).then((r) => r.text());
  assert.match(svgJs, /export function renderTileHtml/);

  // 2) State API defaults to Agent mode ("llm") with 8s Mortal v4 fallback
  const st0 = await fetch(`${srv.url}api/state`).then((r) => r.json());
  assert.equal(st0.state.matchId, "desk-1");
  assert.equal(st0.state.mode, "suggest");
  assert.equal(st0.state.engine, "llm");
  assert.equal(st0.state.llmConfig.maxLlmWaitMs, 8000);

  const st1 = await fetch(`${srv.url}api/mode`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      engine: "llm",
      llmConfig: {
        model: "gemini-4-neon",
        directApi: { enabled: true, provider: "openai", baseUrl: "http://127.0.0.1:4141/v1", model: "gemini-4-neon", apiKey: "SECRET_MEM_ONLY" },
      },
    }),
  }).then((r) => r.json());
  assert.equal(st1.state.engine, "llm");
  assert.equal(st1.state.activeModelName, "gemini-4-neon");
  assert.equal(st1.state.llmConfig.directApi.apiKey, undefined);
  assert.equal(st1.state.llmConfig.directApi.hasApiKey, true);

  // 3) Bridge rejects invalid token and accepts valid token from allowed Majsoul origin
  const badBridge = await fetch(srv.bridgeUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://game.maj-soul.com", "X-Majsoul-Bridge-Token": "wrong" },
    body: JSON.stringify({ wsFrames: [] }),
  });
  assert.equal(badBridge.status, 403);

  const okBridge = await fetch(srv.bridgeUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://game.maj-soul.com", "X-Majsoul-Bridge-Token": srv.bridgeToken },
    body: JSON.stringify({ wsFrames: [] }),
  });
  assert.equal(okBridge.status, 200);
  const okJson = await okBridge.json();
  assert.equal(okJson.hud.model, "gemini-4-neon");
});

test("Review regression fixes: cross-round annotateTurn step collision, Ponder queue tile-matched why, and Dora prompt rubric", async (t) => {
  const { DIRECT_COACH_COMMENTARY_PROMPT } = await import("../src/policy/direct-llm.mjs");

  // 1) Cross-round step collision: round 2 step=74 MUST annotate round 2, NEVER overwrite round 1 step=74!
  const dir = mkdtempSync(join(tmpdir(), "majsoul-ann-collision-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MatchStore(dir);
  store.journal.record("multi-round", {
    step: 74,
    roundLabel: "东1局 0本场",
    action: { type: "skip" },
    why: "第1局原始跳过理由",
    effect: "第1局下一步",
  });
  store.journal.record("multi-round", {
    step: 74,
    roundLabel: "东1局 1本场",
    action: { type: "riichi", tile: "3s" },
    why: "第2局立直占位理由",
    effect: "第2局立直占位计划",
  });
  const updated = store.journal.annotateTurn("multi-round", 74, {
    roundLabel: "东1局 1本场",
    why: "切3s立直听5p满贯。",
    effect: "专等5p和牌。",
  });
  assert.equal(updated.roundLabel, "东1局 1本场");
  const allEntries = store.journal.load("multi-round");
  assert.equal(allEntries.length, 2);
  assert.equal(allEntries[0].why, "第1局原始跳过理由");
  assert.equal(allEntries[1].why, "切3s立直听5p满贯。");

  // Also verify backward scan without roundLabel still targets the LATEST matching step!
  store.journal.annotateTurn("multi-round", 74, { why: "最新一局更新" });
  assert.equal(store.journal.load("multi-round")[0].why, "第1局原始跳过理由");
  assert.equal(store.journal.load("multi-round")[1].why, "最新一局更新");

  // 2) Ponder discardQueue MUST NOT slap single-tile prose ("先切多余的3p") onto a different popped tile (6p / 5m)!
  const waiting = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 34,
    doraIndicators: ["1z"],
    hand: ["5m", "7m", "9m", "9m", "3p", "4p", "4p", "4p", "6p", "4s", "5s", "4z", "4z"],
    tsumo: null,
    riichiPlayers: [],
    availableActions: [],
    discards: { self: ["2s", "9p", "6z", "7z"], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const liveDraw = { ...waiting, tsumo: "2m" };
  const ev = evaluateTable(liveDraw);
  const plan = normalizePonderPlan(
    {
      discardQueue: ["6p", "3p"],
      why: "先切多余的3p，保留筒子搭子、索子两面及字牌对子。",
      effect: "下一步等3s、6s改善牌形。",
    },
    waiting
  );
  const hit = matchPonderPlan(plan, liveDraw, ev);
  assert.equal(hit.hit, true);
  assert.equal(hit.move.tile, "6p");
  assert.equal(hit.move.why, "");
  assert.equal(hit.move.effect, "");
  assert.equal(hit.remainingPlan.why, "");
  assert.equal(hit.remainingPlan.effect, "");

  // When planAction runs with empty why/effect, synthesizeExplanation produces accurate 6p copy (not 3p!)
  store.setMode("ponder-copy", { mode: "auto", engine: "llm" });
  store.updateTable("ponder-copy", liveDraw);
  store.planAction("ponder-copy", hit.move);
  const latestJ = store.getJournal("ponder-copy").summary.latest;
  assert.ok(!latestJ.why.includes("3p"), `expected no stale 3p in why: ${latestJ.why}`);
  assert.ok(latestJ.why.length > 0);

  // 3) Async coach prompt explicitly distinguishes real Dora vs Dora indicator
  assert.match(DIRECT_COACH_COMMENTARY_PROMPT, /`宝:`后才是真宝牌/);
  assert.match(DIRECT_COACH_COMMENTARY_PROMPT, /指示牌/);
});

test("Mid-game ResSyncGame recovery (type=3), rubric injection, and async coach commentary parser", () => {
  // 1) Rubric injected into both standard & fast-action direct prompts
  assert.match(DIRECT_LLM_SYSTEM_PROMPT, /五块理论/);
  assert.match(DIRECT_FAST_ACTION_PROMPT, /防守梯队/);

  // 2) Async coach JSON parser
  const note = parseCoachCommentaryJson('{"category":"牌效","why":"单张中无靠，保留两面好形。","effect":"重点等二万、五万进张。"}');
  assert.equal(note.category, "牌效");
  assert.match(note.effect, /二万/);

  // 3) Genuine type=3 ResSyncGame Response frame restores full mid-game round on reload!
  const encVarint = (n) => { const out=[]; let v=BigInt(n); do{ let b=Number(v&0x7fn); v>>=7n; if(v>0n)b|=0x80; out.push(b);}while(v>0n); return out; };
  const fV = (num, val) => [...encVarint((num<<3)|0), ...encVarint(val)];
  const fB = (num, buf) => [...encVarint((num<<3)|2), ...encVarint(buf.length), ...buf];
  const fS = (num, str) => fB(num, Buffer.from(str, "utf8"));
  const makeAp = (step, name, inner) => [...fV(1, step), ...fS(2, name), ...fB(3, xorDecodeLiqi(Uint8Array.from(inner)))];

  const startTiles = ["1m","2m","3m","5m","6p","9p","3s","4s","6s","1z","2z","6z","7z"];
  const ap1 = makeAp(1, "ActionNewRound", [
    ...fV(1,0), ...fV(2,0), ...fV(3,0), ...startTiles.flatMap(t => fS(4,t)),
    ...fB(6, [25000,25000,25000,25000].flatMap(encVarint)), ...fV(13,69), ...fS(14,"9p"),
  ]);
  const ap2 = makeAp(2, "ActionDiscardTile", [...fV(1,0), ...fS(2,"1s"), ...fV(3,0)]);
  const ap3 = makeAp(3, "ActionDealTile", [...fV(1,2), ...fS(2,"0m"), ...fV(3,66)]);

  // GameRestore.actions = repeated field 2; ResSyncGame.game_restore = field 2; Wrapper.data = field 2; WS header = [3, idLo, idHi]
  const gameRestore = [...fB(2, ap1), ...fB(2, ap2), ...fB(2, ap3)];
  const resSyncGame = [...fB(2, gameRestore)];
  const wrapper = [...fB(2, resSyncGame)];
  const resB64 = Buffer.from([3, 7, 0, ...wrapper]).toString("base64");

  const batch = decodeWsFrameBatch(resB64);
  assert.equal(batch.length, 3);
  assert.equal(batch[0].actionName, "ActionNewRound");
  assert.equal(batch[2].actionName, "ActionDealTile");

  // 4) Real Majsoul ActionData format (field 1=name, field 2=RAW un-XOR'd protobuf!) in ResSyncGame
  const makeActionDataRaw = (name, inner) => [...fS(1, name), ...fB(2, inner)];
  const rawAd1 = makeActionDataRaw("ActionNewRound", [
    ...fV(1,0), ...fV(2,0), ...fV(3,0), ...startTiles.flatMap(t => fS(4,t)),
    ...fB(6, [25000,25000,25000,25000].flatMap(encVarint)), ...fV(13,69), ...fS(14,"9p"),
  ]);
  const rawAd2 = makeActionDataRaw("ActionDealTile", [...fV(1,2), ...fS(2,"0m"), ...fV(3,66)]);
  const rawSyncB64 = Buffer.from([3, 9, 0, ...fB(2, [...fB(2, [...fB(2, rawAd1), ...fB(2, rawAd2)])])]).toString("base64");
  const rawBatch = decodeWsFrameBatch(rawSyncB64);
  assert.equal(rawBatch.length, 2);
  assert.equal(rawBatch[0].data.tiles.length, 13);
  assert.equal(rawBatch[1].data.tile, "0m");

  const tracker = new LiqiTableTracker();
  tracker.ingestBase64Frames([resB64]);
  const restored = tracker.toTablePayload();
  assert.equal(tracker.selfSeat, 2);
  assert.equal(tracker.isMyTurn, true);
  assert.equal(restored.tsumo, "0m");
  assert.deepEqual(restored.doraIndicators, ["9p"]);
});

test("Model selection auto-preloads Skills, playstyle, custom rules, and runs lightweight KV-cache warmup", async (t) => {
  const { discoverSkills, composeAgentPrompts } = await import("../src/policy/skill-loader.mjs");

  // 1) Auto-discovers `.github/skills/riichi-mahjong-coach/SKILL.md`
  const skills = discoverSkills();
  assert.ok(skills.some((s) => s.id === "riichi-mahjong-coach"));

  // 2) Composes shared Skill + Playstyle + Custom Instructions prefix across all prompts
  const compiled = composeAgentPrompts({
    enabledSkills: ["riichi-mahjong-coach"],
    playstyle: "defensive",
    customInstructions: "东场领先坚决弃和，不碰无役宝牌",
  });
  assert.equal(compiled.loadedSkills.length, 1);
  assert.match(compiled.fastActionPrompt, /已加载Skill: riichi-mahjong-coach/);
  assert.match(compiled.fastActionPrompt, /铁壁防守/);
  assert.match(compiled.fastActionPrompt, /东场领先坚决弃和/);
  assert.ok(compiled.coachPrompt.startsWith(compiled.sharedPrefix));
  assert.ok(compiled.ponderPrompt.startsWith(compiled.sharedPrefix));

  // 3) Switching model via POST /api/mode auto-triggers warmupDirectLlm with the Skill-enriched system prompt!
  const dir = mkdtempSync(join(tmpdir(), "majsoul-preload-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const warmupCalls = [];
  const srv = await startDesktopServer({
    dataDir: dir,
    matchId: "preload-1",
    initialMode: "suggest",
    loadEnv: false,
    autoPreloadOnStart: false,
    preloadFetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      warmupCalls.push({ url, body });
      return {
        ok: true,
        json: async () => ({
          output_text: '{"ok":1}',
          usage: { input_tokens_details: { cached_tokens: 512 } },
        }),
      };
    },
  });
  t.after(() => srv.close());

  await fetch(`${srv.url}api/mode`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      engine: "llm",
      llmConfig: {
        model: "gpt-6-sol",
        reasoningEffort: "none",
        playstyle: "big-hand",
        enabledSkills: ["riichi-mahjong-coach"],
        customInstructions: "门清优先",
        directApi: {
          enabled: true,
          provider: "openai",
          baseUrl: "http://127.0.0.1:4141/v1",
          model: "gpt-6-sol",
          reasoningEffort: "none",
        },
      },
    }),
  });

  // Wait briefly for the background preload promise to settle
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(warmupCalls.length, 1);
  assert.match(warmupCalls[0].url, /\/responses$/);
  assert.equal(warmupCalls[0].body.model, "gpt-6-sol");
  assert.match(warmupCalls[0].body.instructions, /riichi-mahjong-coach/);
  assert.match(warmupCalls[0].body.instructions, /高打点路线/);
  assert.match(warmupCalls[0].body.instructions, /门清优先/);

  const st = await fetch(`${srv.url}api/state`).then((r) => r.json());
  assert.equal(st.state.preload.status, "ready");
  assert.equal(st.state.preload.model, "gpt-6-sol");
  assert.equal(st.state.preload.cachedTokens, 512);
  assert.equal(st.state.preload.loadedSkills[0].id, "riichi-mahjong-coach");

  // 4) Manual POST /api/model/preload forces a fresh reload & warmup
  const forceRes = await fetch(`${srv.url}api/model/preload`, { method: "POST" }).then((r) => r.json());
  assert.equal(forceRes.ok, true);
  assert.equal(warmupCalls.length, 2);
});

test("Web auto-loop protects 2-step Riichi from cancel-toggle retries and recovers on unpause/mode changes", () => {
  const script = buildBrowserAutoLoopScript({
    bridgeUrl: "http://127.0.0.1:14720/api/ws-bridge",
    bridgeToken: "tok-123",
    autoStart: false,
  });
  // Must parse cleanly as valid JS
  assert.doesNotThrow(() => new Function(script));
  // 1) Riichi / multi-combo Chi-Pon-Kan use longer inter-step delay and retry ONLY step 2 on odd retry to avoid tapping [取消]
  assert.match(script, /\["riichi", "chi", "pon", "kan"\]\.includes\(actionType\) \? 650 : 420/);
  assert.match(script, /isTwoStepPopup &&[\s\S]*loop\.retriesForStep % 2 === 1[\s\S]*\[loop\.lastActedSteps\[1\]\]/);
  // 2) Heartbeat polling + unpause / suggest->auto / planChanged re-arm prevents silent turn freezes
  assert.match(script, /const heartbeatPoll =/);
  assert.match(script, /const resumedToAuto =/);
  assert.match(script, /const planChanged =/);
});

test("Server retains currentRoundFrames across New Match & truncated resync, and exposes model dropdown list", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "majsoul-round-retain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const srv = await startDesktopServer({
    dataDir: dir,
    matchId: "retain-1",
    initialMode: "suggest",
    loadEnv: false,
    autoPreloadOnStart: false,
  });
  t.after(() => srv.close());

  // Build ActionNewRound + ActionDealTile frames
  const encVarint = (n) => { const out=[]; let v=BigInt(n); do{ let b=Number(v&0x7fn); v>>=7n; if(v>0n)b|=0x80; out.push(b);}while(v>0n); return out; };
  const fV = (num, val) => [...encVarint((num<<3)|0), ...encVarint(val)];
  const fB = (num, buf) => [...encVarint((num<<3)|2), ...encVarint(buf.length), ...buf];
  const fS = (num, str) => fB(num, Buffer.from(str, "utf8"));
  const wrapNotify = (step, name, inner) => {
    const ap = [...fV(1, step), ...fS(2, name), ...fB(3, xorDecodeLiqi(Uint8Array.from(inner)))];
    const top = [...fS(1, ".lq.ActionPrototype"), ...fB(2, ap)];
    return Buffer.from([1, ...top]).toString("base64");
  };
  const startTiles = ["1m","2m","3m","5m","6p","9p","3s","4s","6s","1z","2z","6z","7z"];
  const newRoundB64 = wrapNotify(1, "ActionNewRound", [
    ...fV(1,0), ...fV(2,0), ...fV(3,0), ...startTiles.flatMap(x => fS(4,x)),
    ...fB(6, [25000,25000,25000,25000].flatMap(encVarint)), ...fV(13,69), ...fS(14,"9p"),
  ]);
  const dealB64 = wrapNotify(2, "ActionDealTile", [...fV(1,2), ...fS(2,"0m"), ...fV(3,66)]);

  // 1) Feed live round into match "retain-1"
  await fetch(srv.bridgeUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://game.maj-soul.com", "X-Majsoul-Bridge-Token": srv.bridgeToken },
    body: JSON.stringify({ wsFrames: [{ b64: newRoundB64 }, { b64: dealB64 }] }),
  });

  // 2) Switch to New Match ("retain-2") -> MUST inherit active round instead of hasRound=false!
  const sel = await fetch(`${srv.url}api/match/select`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ matchId: "retain-2" }),
  }).then((r) => r.json());
  assert.equal(sel.state.wsStatus.hasRound, true);
  assert.equal(sel.state.table.tsumo, "0m");

  // 3) Truncated resync (resetWsTracker: true WITHOUT ActionNewRound) MUST still preserve the active round!
  const resyncRes = await fetch(srv.bridgeUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://game.maj-soul.com", "X-Majsoul-Bridge-Token": srv.bridgeToken },
    body: JSON.stringify({ wsFrames: [{ b64: dealB64 }], resetWsTracker: true }),
  }).then((r) => r.json());
  assert.equal(resyncRes.isMyTurn, true);

  // 4) Model dropdown `<select id="directModel">` & availableDirectModels list
  const html = await fetch(srv.url).then((r) => r.text());
  assert.match(html, /<select id="directModel"/);
  assert.ok(Array.isArray(sel.state.availableDirectModels));
  assert.ok(sel.state.availableDirectModels.includes("gpt-6-sol"));
});

test("Chrome/Edge MV3 browser-extension manifest, scripts, icons, and Copilot pairing UI are valid", () => {
  const extDir = join(process.cwd(), "browser-extension");
  const manifest = JSON.parse(readFileSync(join(extDir, "manifest.json"), "utf-8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.service_worker, "background.js");
  assert.equal(manifest.content_scripts.length, 2);
  assert.equal(manifest.content_scripts[0].run_at, "document_start");
  assert.equal(manifest.content_scripts[0].world, "MAIN");
  assert.ok(manifest.content_scripts[0].matches.includes("https://game.maj-soul.com/*"));
  for (const rel of ["background.js", "main-world-hook.js", "content-bridge.js", "drawer.js", "popup.js"]) {
    const src = readFileSync(join(extDir, rel), "utf-8");
    assert.doesNotThrow(() => new Function(src), `syntax error in browser-extension/${rel}`);
  }
  for (const sz of [16, 48, 128]) {
    const png = readFileSync(join(extDir, "icons", `icon${sz}.png`));
    assert.equal(png[0], 137);
    assert.equal(png[1], 80);
  }
  const canvasHtml = renderCanvasHtml("pair-test");
  assert.match(canvasHtml, /配对插件/);
});

test("Speed & review fixes: no false chi disagreement, live LLM fast-tsumogiri without playbook, and tied early guest-wind 0ms cut", async () => {
  const { synthesizeExplanation } = await import("../src/state/journal.mjs");
  // 1) Agent chi:1p vs Mortal chi (tile:null) MUST NOT flag a false disagreement!
  const chiTable = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 51,
    doraIndicators: ["9p"],
    hand: ["6m", "6m", "7m", "2p", "3p", "4p", "0p", "6p", "2s", "5z", "5z", "7z", "7z"],
    tsumo: null,
    lastDiscard: "1p",
    riichiPlayers: [],
    availableActions: ["chi", "skip"],
    discards: { self: ["3s", "3z", "4z", "9p", "1z"], right: [], across: [], left: ["1p"] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const chiEval = evaluateTable(chiTable);
  const explainedChi = synthesizeExplanation({
    table: chiTable,
    analysis: chiEval,
    actionType: "chi",
    tile: "1p",
    engine: "llm",
    mortalAdvice: { actionType: "chi", tile: null, qValue: 1.2 },
  });
  assert.equal(explainedChi.disagreement, false);

  // 2) Fast-tsumogiri works in LLM mode even when state.fastPath is null!
  const tsumoJunkTable = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 45,
    doraIndicators: ["4p"],
    hand: ["2m", "3m", "4m", "6m", "7m", "8m", "3p", "4p", "5p", "3s", "4s", "6s", "6s"],
    tsumo: "9s",
    riichiPlayers: [],
    availableActions: [],
    discards: { self: ["1z", "3z"], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const evJunk = evaluateTable(tsumoJunkTable);
  const fastTsumo = pickObviousAutoLlmMove(
    {
      engine: "llm",
      mode: "auto",
      paused: false,
      table: tsumoJunkTable,
      analysis: evJunk,
      fastPath: null,
      mortalAdvice: { step: 20, actionType: "discard", tile: "9s" },
      llmConfig: { autoFastTsumogiri: true },
    },
    { isMyTurn: true, roundEnded: false, lastStep: 20 }
  );
  assert.equal(fastTsumo?.actionType, "discard");
  assert.equal(fastTsumo?.tile, "9s");
  assert.equal(fastTsumo?.isTsumoTile, true);

  // 3) Tied Turn-1 singleton guest winds (3z vs 4z) adopt Mortal's tie-break in 0ms!
  const t1TwoWinds = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "E",
    remainingTiles: 69,
    doraIndicators: ["9p"],
    hand: ["6m", "7m", "4p", "0p", "6p", "9p", "2s", "3s", "3z", "4z", "5z", "7z", "7z"],
    tsumo: "6m",
    riichiPlayers: [],
    availableActions: [],
    discards: { self: [], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const evT1Winds = evaluateTable(t1TwoWinds);
  const fastWind = pickObviousAutoLlmMove(
    {
      engine: "llm",
      mode: "auto",
      paused: false,
      table: t1TwoWinds,
      analysis: evT1Winds,
      mortalAdvice: { step: 1, actionType: "discard", tile: "3z" },
      llmConfig: { autoEarlyHonors: true },
    },
    { isMyTurn: true, roundEnded: false, lastStep: 1 }
  );
  assert.equal(fastWind?.actionType, "discard");
  assert.equal(fastWind?.tile, "3z");

  // 4) Cleanup of false Chiitoitsu heuristic: 2-pair 4-shanten hand (copilot-live-3 #1) MUST fire 0ms cut,
  //    while genuine 4-pair Chiitoitsu still defers to LLM!
  const twoPair4Shanten = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 68,
    doraIndicators: ["6s"],
    hand: ["2m", "5m", "7m", "7m", "4p", "9p", "1s", "8s", "2z", "3z", "4z", "5z", "5z"],
    tsumo: "7s",
    riichiPlayers: [],
    availableActions: [],
    discards: { self: [], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const ev2p = evaluateTable(twoPair4Shanten);
  const fast2p = pickObviousAutoLlmMove(
    {
      engine: "llm",
      mode: "auto",
      paused: false,
      table: twoPair4Shanten,
      analysis: ev2p,
      mortalAdvice: { step: 3, actionType: "discard", tile: "3z" },
      llmConfig: { autoEarlyHonors: true },
    },
    { isMyTurn: true, roundEnded: false, lastStep: 3 }
  );
  assert.equal(fast2p?.tile, "3z");

  const fourPairChiitoi = {
    ...twoPair4Shanten,
    hand: ["2m", "2m", "7m", "7m", "4p", "4p", "8s", "8s", "1s", "3z", "4z", "5z", "6z"],
    tsumo: "9p",
  };
  const ev4p = evaluateTable(fourPairChiitoi);
  assert.equal(
    pickObviousAutoLlmMove(
      { engine: "llm", mode: "auto", paused: false, table: fourPairChiitoi, analysis: ev4p, llmConfig: { autoEarlyHonors: true } },
      { isMyTurn: true, roundEnded: false, lastStep: 4 }
    ),
    null
  );

  // 5) MetricsStore MUST NOT overwrite explicit 0ms fast-turn llmDecideMs with Unity's 660ms animation sleep!
  const { MetricsStore } = await import("../src/state/metrics.mjs");
  const mDir = mkdtempSync(join(tmpdir(), "majsoul-m0-"));
  const ms = new MetricsStore(mDir);
  const t0 = Date.now();
  ms.recordTurn("m0", { updateArrivedAt: t0, updateDoneAt: t0 + 1, actionType: "discard", tile: "3z" });
  ms.patchLastTurn("m0", { llmDecideMs: 0 });
  ms.recordTurn("m0", {
    updateArrivedAt: t0 + 4400,
    prevActStartedAt: t0 + 665,
    prevActEndedAt: t0 + 785,
    actionType: "discard",
    tile: "4z",
  });
  assert.equal(ms.load("m0")[0].llmDecideMs, 0);
  rmSync(mDir, { recursive: true, force: true });

  // 6) Solo-Riichi Ankan fast-path: 0ms when no opponent is in Riichi, defers to LLM when opponent also Riichi'd!
  const soloRiichiKan = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "N",
    remainingTiles: 26,
    doraIndicators: ["5z"],
    hand: ["1m", "2m", "3m", "2p", "3p", "4p", "1s", "2s", "7s", "7s", "7s", "6z", "6z"],
    tsumo: "7s",
    riichiPlayers: ["self"],
    availableActions: ["kan", "skip"],
    discards: { self: ["2z", "3z", "7z", "1z", "6p", "6s"], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const evKan = evaluateTable(soloRiichiKan);
  const fastKan = pickObviousAutoLlmMove(
    {
      engine: "llm",
      mode: "auto",
      paused: false,
      table: soloRiichiKan,
      analysis: evKan,
      mortalAdvice: { step: 87, actionType: "kan", tile: null },
      llmConfig: {},
    },
    { isMyTurn: true, roundEnded: false, lastStep: 87 }
  );
  assert.equal(fastKan?.actionType, "kan");
  assert.equal(fastKan?.tile, "7s");

  // Guard: when an opponent ALSO declared Riichi, defer Ankan to LLM!
  const oppRiichiKan = { ...soloRiichiKan, riichiPlayers: ["self", "right"] };
  assert.equal(
    pickObviousAutoLlmMove(
      {
        engine: "llm",
        mode: "auto",
        paused: false,
        table: oppRiichiKan,
        analysis: evaluateTable(oppRiichiKan),
        mortalAdvice: { step: 87, actionType: "kan", tile: null },
        llmConfig: {},
      },
      { isMyTurn: true, roundEnded: false, lastStep: 87 }
    ),
    null
  );

  // 7) Narrow-margin agreed tsumogiri (copilot-live-6 #8: both math top-1 & local ML pick 2m*) fires 0ms!
  const agreedTsumo = {
    roundLabel: "东1局 0本场",
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 41,
    doraIndicators: ["4p"],
    hand: ["4m", "0m", "6p", "8p", "8p", "1s", "2s", "3s", "6s", "7s", "8s", "3z", "3z"],
    tsumo: "2m",
    riichiPlayers: [],
    availableActions: [],
    discards: { self: ["9m", "9s", "5z", "1m", "2m"], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const evAgreed = evaluateTable(agreedTsumo);
  const fastAgreed = pickObviousAutoLlmMove(
    {
      engine: "llm",
      mode: "auto",
      paused: false,
      table: agreedTsumo,
      analysis: evAgreed,
      mortalAdvice: { step: 59, actionType: "discard", tile: "2m" },
      llmConfig: { autoFastTsumogiri: true },
    },
    { isMyTurn: true, roundEnded: false, lastStep: 59 }
  );
  assert.equal(fastAgreed?.tile, "2m");
  assert.equal(fastAgreed?.isTsumoTile, true);

  // 8) Ponder discardQueue AND onDraw MUST NOT tear apart a 45s Ryanmen shape (#58 regression guard!)
  const ryanmenWaiting = {
    roundLabel: "东3局 1本场",
    roundWind: "E",
    seatWind: "W",
    remainingTiles: 51,
    doraIndicators: ["8p"],
    hand: ["1m", "1m", "5m", "6m", "8p", "4s", "5s", "8s", "8s", "9s", "2z", "2z", "2z"],
    tsumo: null,
    riichiPlayers: [],
    availableActions: [],
    discards: { self: ["4p"], right: [], across: [], left: [] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const live6p = { ...ryanmenWaiting, tsumo: "6p" };
  const evLive6p = evaluateTable(live6p);
  const badQueuePlan = normalizePonderPlan({ discardQueue: ["4s", "5s"] }, ryanmenWaiting);
  const blockedRyanmen = matchPonderPlan(badQueuePlan, live6p, evLive6p);
  assert.equal(blockedRyanmen.hit, false);
  // Even an explicit `onDraw: { "6p": "4s" }` hallucination MUST be rejected!
  const badOnDrawPlan = normalizePonderPlan({ onDraw: { "6p": "4s" } }, ryanmenWaiting);
  const blockedOnDraw = matchPonderPlan(badOnDrawPlan, live6p, evLive6p);
  assert.equal(blockedOnDraw.hit, false);
  assert.equal(blockedOnDraw.reason, "explicit_rank_drop");

  // 9) Multi-combination Chi (5p + 0p + 6p eating 7p -> 2 combinations) MUST emit 2 steps: button + picker card!
  const multiChiTable = {
    roundLabel: "东4局 0本场",
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 26,
    doraIndicators: ["4p"],
    hand: ["4m", "5m", "6m", "5p", "0p", "6p", "7p", "7p", "4s", "6s", "6s", "7s", "8s"],
    tsumo: null,
    lastDiscard: "7p",
    riichiPlayers: [],
    availableActions: ["chi", "pon", "skip"],
    callCombinations: { chi: ["5p|6p", "0p|6p"] },
    discards: { self: [], right: [], across: [], left: ["7p"] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const chiPlan = buildActionPlan({ actionType: "chi", tableState: multiChiTable });
  assert.equal(chiPlan.steps.length, 2);
  assert.match(chiPlan.steps[1].description, /0p\|6p/);
  assert.equal(chiPlan.meldShape, "067p");
  assert.deepEqual(chiPlan.consumedTiles, ["0p", "6p"]);
  assert.equal(chiPlan.steps[1].comboLabel, "0p6p→067p");

  // 10) Shanten/ukeire-optimal Chi combo selection: even when worse combo `5p|6p` is listed FIRST,
  //     planner MUST pick `3p|5p` (1-shanten, preserves 567p!) over `5p|6p` (2-shanten)!
  const optChiTable = {
    roundLabel: "东4局 0本场",
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 12,
    doraIndicators: ["2m"],
    hand: ["3m", "4m", "5m", "8m", "9m", "3p", "5p", "5p", "6p", "7p", "7p", "9p", "1z"],
    tsumo: null,
    lastDiscard: "4p",
    riichiPlayers: [],
    availableActions: ["chi", "skip"],
    callCombinations: { chi: ["5p|6p", "3p|5p"] },
    discards: { self: [], right: [], across: [], left: ["4p"] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const optChiPlan = buildActionPlan({ actionType: "chi", tableState: optChiTable });
  assert.equal(optChiPlan.steps.length, 2);
  assert.equal(optChiPlan.meldShape, "345p");
  assert.deepEqual(optChiPlan.consumedTiles, ["3p", "5p"]);
  assert.equal(optChiPlan.steps[0].meldShape, "345p");
  assert.equal(optChiPlan.steps[1].comboLabel, "3p5p→345p");
  assert.ok(optChiPlan.steps[1].normX > 0.5, "index 1 card must be on the right side");
  // Single-combination Chi keeps 1 step AND still annotates meldShape + consumedTiles!
  const singleChiPlan = buildActionPlan({
    actionType: "chi",
    tableState: { ...multiChiTable, hand: ["4m", "5m", "6m", "5p", "6p", "7p", "7p", "1s", "2s", "4s", "6s", "7s", "8s"], callCombinations: { chi: ["5p|6p"] } },
  });
  assert.equal(singleChiPlan.steps.length, 1);
  assert.equal(singleChiPlan.meldShape, "567p");
  assert.deepEqual(singleChiPlan.consumedTiles, ["5p", "6p"]);

  // 11) Dealer 14-tile ActionNewRound MUST sort all 14 tiles before splitting slot 13 so 3z sits at idx 12 & 5z at idx 13!
  const dealerTracker = new LiqiTableTracker();
  dealerTracker.applyAction({
    step: 0,
    actionName: "ActionNewRound",
    data: {
      chang: 0, ju: 3, ben: 0, liqibang: 0, leftTileCount: 69,
      scores: [25000, 25000, 25000, 25000], doras: ["1m"],
      // Raw dealt order has 5z before 3z at the 14th position (exact copilot-east-5 #3 bug!)
      tiles: ["1m", "5m", "6m", "7m", "3p", "5p", "5p", "6p", "9p", "1s", "1s", "2s", "5z", "3z"],
    },
  });
  const dealerPayload = dealerTracker.toTablePayload();
  assert.equal(dealerPayload.hand[12], "3z");
  assert.equal(dealerPayload.tsumo, "5z");

  // 12) User's explicit `suggest` mode preference persists across new matches & reloads (never flips back to auto!)
  const pDir = mkdtempSync(join(tmpdir(), "majsoul-prefs-"));
  const pStore1 = new MatchStore(pDir);
  pStore1.setMode("m1", { mode: "suggest", engine: "llm" });
  const pStore2 = new MatchStore(pDir);
  const nextMatch = pStore2.load("m2-brand-new");
  assert.equal(nextMatch.mode, "suggest");
  assert.equal(nextMatch.engine, "llm");
  rmSync(pDir, { recursive: true, force: true });

  // 13) Cross-match transition (南4 seat=3 -> new match 东1 seat=1) MUST reset selfSeat & keep Mortal v4 alive!
  const crossTracker = new LiqiTableTracker();
  const h1 = ["1m", "2m", "3m", "5m", "6p", "9p", "3s", "4s", "6s", "1z", "2z", "6z", "7z"];
  // Match 1: 南4局 (chang=1, ju=3), selfSeat=3 (dealer, 14 tiles)
  crossTracker.applyAction({
    step: 0,
    actionName: "ActionNewRound",
    data: { chang: 1, ju: 3, ben: 0, liqibang: 0, leftTileCount: 69, scores: [25000, 25000, 25000, 25000], doras: ["9p"], tiles: [...h1, "0m"] },
  });
  crossTracker.applyAction({ step: 1, actionName: "ActionHule", data: { ended: true } });
  const m1Events = crossTracker.drainMjaiEvents();
  // Match 2: brand-new 东1局 (chang=0, ju=0), non-dealer 13 tiles, actual seat=1!
  crossTracker.applyAction({
    step: 0,
    actionName: "ActionNewRound",
    data: { chang: 0, ju: 0, ben: 0, liqibang: 0, leftTileCount: 69, scores: [25000, 25000, 25000, 25000], doras: ["9p"], tiles: h1 },
  });
  assert.equal(crossTracker.selfSeat, null);
  crossTracker.applyAction({ step: 1, actionName: "ActionDiscardTile", data: { seat: 0, tile: "4z", isLiqi: false, moqie: false } });
  crossTracker.applyAction({ step: 2, actionName: "ActionDealTile", data: { seat: 1, tile: "0m", leftTileCount: 68 } });
  assert.equal(crossTracker.selfSeat, 1);
  const m2Events = crossTracker.drainMjaiEvents();
  assert.equal(m2Events[0].type, "start_game");
  assert.equal(m2Events[0].id, 1);

  const mcCross = new MortalClient();
  if (mcCross.availability().available) {
    try {
      const m1Tbl = { roundLabel: "南4局", roundWind: "S", seatWind: "E", remainingTiles: 69, doraIndicators: ["9p"], hand: h1, tsumo: "0m", discards: { self: [], right: [], across: [], left: [] }, melds: { self: [], right: [], across: [], left: [] }, riichiPlayers: [], availableActions: [] };
      await mcCross.react("cross-m", { playerId: 3, events: m1Events, table: m1Tbl });
      const rCross = await mcCross.react("cross-m", { playerId: 1, events: m2Events, table: crossTracker.toTablePayload() });
      assert.ok(rCross.action && rCross.action.actionType === "discard");
    } finally {
      mcCross.close();
    }
  }

  // 14) Mortal Chi reaction preserves exact consumed tiles, meldShape, and order-insensitive combo selection!
  const mlChiTable = {
    hand: ["1m", "2m", "3m", "3p", "0p", "5p", "6p", "7s", "8s", "9s", "1z", "1z", "2z"],
    tsumo: null,
    lastDiscard: "4p",
    availableActions: ["chi", "skip"],
    callCombinations: { chi: ["3p|5p", "3p|0p", "5p|6p"] },
    melds: { self: [], right: [], across: [], left: [] },
  };
  const mlChi = mapMjaiReactionToAction(
    { type: "chi", actor: 0, target: 3, pai: "4p", consumed: ["5pr", "3p"], meta: { q_values: [1.42] } },
    null,
    mlChiTable
  );
  assert.equal(mlChi.actionType, "chi");
  assert.equal(mlChi.meldShape, "340p");
  assert.deepEqual(mlChi.consumedTiles, ["0p", "3p"]);
  assert.equal(mlChi.chosenCombo, "0p|3p");
  assert.ok(mlChi.summary.includes("吃 340p"));
  const mlChiPlan = buildActionPlan({
    actionType: mlChi.actionType,
    tile: mlChi.tile,
    tableState: mlChiTable,
  });
  assert.equal(mlChiPlan.chosenCombo, "3p|0p");
  assert.equal(mlChiPlan.meldShape, "340p");
  assert.equal(mlChiPlan.steps.length, 2);
  assert.ok(mlChiPlan.steps[1].comboLabel.includes("3p0p→340p"));

  // 15) Non-game WS frames (e.g. emoji/sticker NotifyGameBroadcast) MUST NOT wipe mortalAdvice or pendingPlan!
  const emojiDir = mkdtempSync(join(tmpdir(), "majsoul-emoji-"));
  const emojiStore = new MatchStore(emojiDir);
  emojiStore.setMode("emoji-m", { engine: "llm", mode: "suggest" });
  emojiStore.updateTable("emoji-m", {
    roundLabel: "东3局 0本场",
    roundWind: "E",
    seatWind: "N",
    remainingTiles: 60,
    doraIndicators: ["6s"],
    hand: ["1m", "2m", "5m", "6m", "6m", "3p", "6p", "7p", "9p", "9s", "1z", "5z", "7z"],
    tsumo: "2z",
    availableActions: [],
  });
  emojiStore.applyMortalDecision("emoji-m", {
    action: { actionType: "discard", tile: "9p", tileIndex: 8, isTsumoTile: false, summary: "切9p" },
    plan: null,
    evalMs: 12,
  });
  emojiStore.planAction("emoji-m", { actionType: "discard", tile: "9p", tileIndex: 8, isTsumoTile: false, why: "孤张" });
  // Simulate an already-synced tracker receiving a non-action NotifyGameBroadcast (emoji) frame
  const emojiTracker = emojiStore.getWsTracker("emoji-m");
  emojiTracker.hasRound = true;
  emojiTracker.hand = ["1m", "2m", "5m", "6m", "6m", "3p", "6p", "7p", "9p", "9s", "1z", "5z", "7z"];
  emojiTracker.tsumo = "2z";
  emojiTracker.isMyTurn = true;
  const fakeEmojiFrame = Buffer.from([0x01, 0x0a, 0x16, ...Buffer.from(".lq.NotifyGameBroadcast")]).toString("base64");
  const afterEmoji = emojiStore.updateTable("emoji-m", { wsFrames: [fakeEmojiFrame] });
  assert.equal(afterEmoji.wsStatus?.noOp, true);
  assert.equal(afterEmoji.mortalAdvice?.tile, "9p");
  assert.equal(afterEmoji.pendingPlan?.tile, "9p");
  rmSync(emojiDir, { recursive: true, force: true });

  // 16) expandTurnInput accepts both `{ act: "d", tile: "9p" }` and colon shorthand `{ act: "discard:9p" }` / `{ act: "pass" }`
  const expColon = expandTurnInput({ act: "discard:9p" });
  assert.equal(expColon.actionType, "discard");
  assert.equal(expColon.tile, "9p");
  const expPass = expandTurnInput({ act: "pass" });
  assert.equal(expPass.actionType, "skip");
});

test("Exact Riichi Fu & Yaku scorer computes true 25/30/40 fu, tenpai low/high waits, Iipeikou, and open no-yaku 0 pts", () => {
  // 1) True Riichi Ron scoring table across 25 / 30 / 40 fu
  assert.equal(hanFuToPoints(2, 25, false), 1600);
  assert.equal(hanFuToPoints(3, 25, false), 3200);
  assert.equal(hanFuToPoints(4, 25, false), 6400);
  assert.equal(hanFuToPoints(2, 30, false), 2000);
  assert.equal(hanFuToPoints(3, 30, false), 3900);
  assert.equal(hanFuToPoints(4, 30, false), 7700);
  assert.equal(hanFuToPoints(4, 30, true), 11600);
  assert.equal(hanFuToPoints(4, 40, false), 8000);

  // 2) Tenpai low/high wait split: 234m 23p 567p 345s 88s waiting 1p (Riichi+Pinfu = 2000) vs 4p (Riichi+Pinfu+Tanyao = 3900)
  const lhEval = evaluateTable({
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 45,
    doraIndicators: ["9m"], // real dora 1m (0 in hand)
    hand: ["2m", "3m", "4m", "2p", "3p", "5p", "6p", "7p", "3s", "4s", "5s", "8s", "8s"],
    tsumo: null,
  });
  assert.equal(lhEval.handValue.exactTenpai, true);
  assert.equal(lhEval.handValue.fu, 30);
  assert.equal(lhEval.handValue.lowPoints, 2000);
  assert.equal(lhEval.handValue.highPoints, 3900);
  assert.equal(lhEval.handValue.damaPoints, 1500); // 1p Pinfu 1000 + 4p Pinfu+Tanyao 2000 -> avg 1500

  // 3) Tenpai Chiitoitsu (0 dora): fixed 25 fu -> 3200 Riichi / 1600 Dama (no longer inflated to 8000!)
  const chiiEval = evaluateTable({
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 40,
    doraIndicators: ["8s"], // real dora 9s (0 in hand)
    hand: ["2m", "2m", "4m", "4m", "6m", "6m", "1p", "1p", "9p", "9p", "3s", "3s", "7z"],
    tsumo: null,
  });
  assert.equal(chiiEval.handValue.exactTenpai, true);
  assert.equal(chiiEval.handValue.fu, 25);
  assert.equal(chiiEval.handValue.expectedPoints, 3200);
  assert.equal(chiiEval.handValue.damaPoints, 1600);

  // 4) Tenpai Iipeikou + Pinfu + Riichi (3 han 30 fu = 3900, dama 2000)
  const iipeiEval = evaluateTable({
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 40,
    doraIndicators: ["8m"], // real dora 9m (0 in hand)
    hand: ["2m", "2m", "3m", "3m", "4m", "4m", "5p", "6p", "7p", "3s", "4s", "9s", "9s"],
    tsumo: null,
  });
  assert.equal(iipeiEval.handValue.exactTenpai, true);
  assert.equal(iipeiEval.handValue.fu, 30);
  assert.equal(iipeiEval.handValue.expectedPoints, 3900);
  assert.ok(iipeiEval.handValue.routes.some((r) => r.name === "一杯口"));

  // 5) Open tenpai hand with 0 yaku (even with 2 Dora) MUST score 0 points ("无役"), not fake 1300/5200!
  const noYakuOpen = evaluateTable({
    roundWind: "E",
    seatWind: "S",
    remainingTiles: 40,
    doraIndicators: ["8s"], // real dora 9s (2 copies in hand!)
    hand: ["4p", "5p", "6p", "7p", "8p", "9p", "2s", "3s", "9s", "9s"],
    tsumo: null,
    melds: { self: [{ tiles: ["1m", "2m", "3m"] }], right: [], across: [], left: [] },
  });
  assert.equal(noYakuOpen.handValue.exactTenpai, true);
  assert.equal(noYakuOpen.handValue.expectedPoints, 0);
  assert.equal(noYakuOpen.handValue.tier, "无役");

  // 6) Mahjong Soul red-5 sort alignment: Akadora (0s) MUST sort LEFT of normal 5 (5s) so ML discard `5s` never highlights `0s`!
  const redSortHand = sortTiles(parseTiles("11789m11p350677s")).map((t) => t.code);
  assert.equal(redSortHand[8], "0s");
  assert.equal(redSortHand[9], "5s");
  const mlCutNormal5 = mapMjaiReactionToAction(
    { type: "dahai", pai: "5s", tsumogiri: false },
    null,
    { hand: redSortHand, tsumo: "8s", availableActions: [] }
  );
  assert.equal(mlCutNormal5.tile, "5s");
  assert.equal(mlCutNormal5.tileIndex, 9);
  const mlCutRed5 = mapMjaiReactionToAction(
    { type: "dahai", pai: "5sr", tsumogiri: false },
    null,
    { hand: redSortHand, tsumo: "8s", availableActions: [] }
  );
  assert.equal(mlCutRed5.tile, "0s");
  assert.equal(mlCutRed5.tileIndex, 8);
});

