/**
 * Persistent Node.js bridge to the local Mortal v4 (ONNX + libriichi) Python worker.
 *
 * Keeps one warm child process running so each Mahjong decision runs in ~10-20ms
 * with zero per-turn model reload overhead, and maps `mjai` reactions cleanly into
 * our normalized `topAction` & 16:9 `buildActionPlan()` format.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { tileCodeToMeta } from "../mahjong/tiles.mjs";
import { buildActionPlan, formatMeldShape } from "../computer-use/planner.mjs";
import { mjaiToTile } from "../protocol/liqi.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");

export function resolveMortalPaths(rootDir = REPO_ROOT) {
  const pythonPath =
    process.env.MAJSOUL_MORTAL_PYTHON ||
    join(rootDir, ".venv-mortal", process.platform === "win32" ? "Scripts" : "bin", process.platform === "win32" ? "python.exe" : "python");
  const modelDir = process.env.MAJSOUL_MORTAL_DIR || join(rootDir, "models", "mortal");
  const onnxPath = process.env.MAJSOUL_MORTAL_ONNX || join(modelDir, "model.onnx");
  const libriichiPath = join(modelDir, process.platform === "win32" ? "libriichi.pyd" : "libriichi.so");
  const workerPath = join(rootDir, "scripts", "mortal_worker.py");
  return { pythonPath, modelDir, onnxPath, libriichiPath, workerPath };
}

export function getMortalAvailability(rootDir = REPO_ROOT) {
  const paths = resolveMortalPaths(rootDir);
  const missing = [];
  if (!existsSync(paths.pythonPath)) missing.push(".venv-mortal Python");
  if (!existsSync(paths.onnxPath)) missing.push("models/mortal/model.onnx");
  if (!existsSync(paths.libriichiPath)) missing.push("models/mortal/libriichi.pyd");
  if (!existsSync(paths.workerPath)) missing.push("scripts/mortal_worker.py");
  return {
    available: missing.length === 0,
    modelName: "Mortal-S42-onnx",
    missing,
    paths,
  };
}

/**
 * Translates an `mjai` reaction returned by Mortal into our internal action descriptor
 * (`actionType`, `tile`, `tileIndex`, `isTsumoTile`, `summary`) compatible with `buildActionPlan`.
 */
export function mapMjaiReactionToAction(reaction, reachDahai, table) {
  if (!reaction || !reaction.type) return null;
  const type = reaction.type;
  const hand = Array.isArray(table?.hand) ? table.hand : [];
  const tsumo = table?.tsumo || null;
  const avail = Array.isArray(table?.availableActions) ? table.availableActions : [];

  const qVals = Array.isArray(reaction.meta?.q_values) ? reaction.meta.q_values : [];
  const maxQ = qVals.length ? Math.max(...qVals.filter(Number.isFinite)) : null;
  const qNote = maxQ !== null ? ` (Q=${maxQ.toFixed(2)})` : "";

  const locateDiscard = (pai, tsumogiriFlag) => {
    const code = mjaiToTile(pai);
    if (!code) return null;
    if (tsumogiriFlag && tsumo === code) {
      return { tile: code, tileIndex: hand.length, isTsumoTile: true };
    }
    const idx = hand.indexOf(code);
    if (idx >= 0) return { tile: code, tileIndex: idx, isTsumoTile: false };
    if (tsumo === code) return { tile: code, tileIndex: hand.length, isTsumoTile: true };
    return { tile: code, tileIndex: 0, isTsumoTile: false };
  };

  if (type === "dahai") {
    const loc = locateDiscard(reaction.pai, Boolean(reaction.tsumogiri));
    if (!loc) return null;
    const meta = tileCodeToMeta(loc.tile);
    return {
      actionType: "discard",
      ...loc,
      summary: `[Mortal v4] 推荐切 ${meta.label}（${loc.tile}）${qNote}`,
      qValue: maxQ,
    };
  }

  if (type === "reach") {
    const loc = reachDahai ? locateDiscard(reachDahai.pai, Boolean(reachDahai.tsumogiri)) : null;
    if (!loc) return null;
    const meta = tileCodeToMeta(loc.tile);
    return {
      actionType: "riichi",
      ...loc,
      summary: `[Mortal v4] 推荐立直切 ${meta.label}（${loc.tile}）${qNote}`,
      qValue: maxQ,
    };
  }

  if (type === "hora") {
    const act = tsumo || avail.includes("tsumo") ? "tsumo" : "ron";
    return {
      actionType: act,
      tile: null,
      tileIndex: null,
      isTsumoTile: false,
      summary: `[Mortal v4] 推荐${act === "tsumo" ? "自摸和牌" : "荣和"}${qNote}`,
      qValue: maxQ,
    };
  }

  if (type === "pon" || type === "chi") {
    const consumedTiles = Array.isArray(reaction.consumed)
      ? reaction.consumed.map((c) => mjaiToTile(c)).filter(Boolean)
      : [];
    const chosenCombo = consumedTiles.length > 0 ? consumedTiles.join("|") : null;
    const targetPai = (reaction.pai ? mjaiToTile(reaction.pai) : null) || table?.lastDiscard || null;
    const meldShape =
      type === "chi" && consumedTiles.length > 0 && targetPai
        ? formatMeldShape([...consumedTiles, targetPai])
        : null;
    const cnAct = type === "pon" ? "碰" : "吃";
    const shapeText = meldShape
      ? `${cnAct} ${meldShape}${consumedTiles.length ? `（用 ${consumedTiles.join("")}）` : ""}`
      : chosenCombo
        ? `${cnAct}（用 ${consumedTiles.join("")}）`
        : cnAct;
    return {
      actionType: type,
      tile: chosenCombo,
      ...(chosenCombo ? { chosenCombo } : {}),
      ...(consumedTiles.length ? { consumedTiles } : {}),
      ...(meldShape ? { meldShape } : {}),
      tileIndex: null,
      isTsumoTile: false,
      summary: `[Mortal v4] 推荐【${shapeText}】${qNote}`,
      qValue: maxQ,
    };
  }

  if (type === "ankan" || type === "kakan" || type === "daiminkan") {
    return {
      actionType: "kan",
      tile: null,
      tileIndex: null,
      isTsumoTile: false,
      summary: `[Mortal v4] 推荐【杠】${qNote}`,
      qValue: maxQ,
    };
  }

  if (type === "none" && avail.includes("skip")) {
    return {
      actionType: "skip",
      tile: null,
      tileIndex: null,
      isTsumoTile: false,
      summary: `[Mortal v4] 推荐【跳过】${qNote}`,
      qValue: maxQ,
    };
  }

  return null;
}

export class MortalClient {
  constructor(rootDir = REPO_ROOT) {
    this.rootDir = rootDir;
    this.proc = null;
    this.readyPromise = null;
    this.nextId = 1;
    this.pending = new Map();
    this.info = null;
  }

  availability() {
    return getMortalAvailability(this.rootDir);
  }

  async ensureStarted() {
    if (this.proc && this.readyPromise) return this.readyPromise;
    const avail = this.availability();
    if (!avail.available) {
      throw new Error(`本地 Mortal 环境不完整，缺少：${avail.missing.join(", ")}`);
    }

    const { pythonPath, workerPath, modelDir, onnxPath } = avail.paths;
    const proc = spawn(pythonPath, ["-u", workerPath], {
      cwd: this.rootDir,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        MAJSOUL_MORTAL_DIR: modelDir,
        MAJSOUL_MORTAL_ONNX: onnxPath,
      },
    });
    this.proc = proc;

    this.readyPromise = new Promise((resolveReady, rejectReady) => {
      let settled = false;
      const rl = createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!settled && Object.hasOwn(msg, "ready")) {
          settled = true;
          if (msg.ready) {
            this.info = msg;
            resolveReady(msg);
          } else {
            rejectReady(new Error(msg.error || "Mortal worker 初始化失败"));
          }
          return;
        }
        if (msg.id != null && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej, timer } = this.pending.get(msg.id);
          clearTimeout(timer);
          this.pending.delete(msg.id);
          if (msg.ok) res(msg);
          else rej(new Error(msg.error || "Mortal 推理失败"));
        }
      });

      proc.once("exit", (code) => {
        const err = new Error(`Mortal worker 退出 (code=${code})`);
        if (!settled) {
          settled = true;
          rejectReady(err);
        }
        for (const { reject: rej, timer } of this.pending.values()) {
          clearTimeout(timer);
          rej(err);
        }
        this.pending.clear();
        if (this.proc === proc) {
          this.proc = null;
          this.readyPromise = null;
        }
      });

      proc.once("error", (err) => {
        if (!settled) {
          settled = true;
          rejectReady(err);
        }
      });
    });

    return this.readyPromise;
  }

  async _send(payload, timeoutMs = 8000) {
    await this.ensureStarted();
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error("Mortal 推理超时"));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      this.proc.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
    });
  }

  async reset(matchId, playerId = 0) {
    return this._send({ cmd: "reset", matchId, playerId });
  }

  async react(matchId, { playerId, events, table, viewport }) {
    if (!Array.isArray(events) || events.length === 0) {
      return { action: null, plan: null, evalMs: 0, reaction: { type: "none" } };
    }
    const resp = await this._send({ cmd: "react", matchId, playerId, events });
    const action = mapMjaiReactionToAction(resp.reaction, resp.reachDahai, table);
    let plan = null;
    if (action && table && viewport) {
      try {
        plan = {
          ...buildActionPlan({
            actionType: action.actionType,
            tile: action.tile,
            tileIndex: action.tileIndex,
            isTsumoTile: action.isTsumoTile,
            tableState: table,
            viewport,
          }),
          autoGenerated: true,
          engine: "mortal",
        };
      } catch {
        // Never discard a valid Mortal decision just because a UI button/slot validation didn't match this frame!
        plan = null;
      }
    }
    return {
      action,
      plan,
      evalMs: resp.evalMs ?? 0,
      reaction: resp.reaction,
      reachDahai: resp.reachDahai ?? null,
    };
  }

  close() {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {}
      this.proc = null;
      this.readyPromise = null;
    }
  }
}
