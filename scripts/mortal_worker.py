"""
Persistent local Mortal v4 (ONNX + libriichi) decision worker.

Reads line-delimited JSON commands from stdin and writes JSON responses to stdout:
  {"id": 1, "cmd": "ping"}
  {"id": 2, "cmd": "reset", "matchId": "default", "playerId": 0}
  {"id": 3, "cmd": "react", "matchId": "default", "playerId": 0, "events": [...]}

All diagnostic logs go to stderr so stdout remains clean JSON-lines.
"""

import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODEL_DIR = Path(os.environ.get("MAJSOUL_MORTAL_DIR", str(ROOT / "models" / "mortal")))
ONNX_PATH = Path(os.environ.get("MAJSOUL_MORTAL_ONNX", str(MODEL_DIR / "model.onnx")))

if str(MODEL_DIR) not in sys.path:
    sys.path.insert(0, str(MODEL_DIR))

import numpy as np
import onnxruntime as ort
from libriichi.mjai import Bot


class OnnxMortalEngine:
    def __init__(self, onnx_path: Path):
        self.engine_type = "mortal"
        self.is_oracle = False
        self.version = 4
        self.enable_quick_eval = True
        self.enable_rule_based_agari_guard = False
        self.name = "Mortal-S42-onnx"

        available = ort.get_available_providers()
        providers = [
            p
            for p in ("CUDAExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider")
            if p in available
        ]
        if not providers:
            providers = ["CPUExecutionProvider"]

        opts = ort.SessionOptions()
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.sess = ort.InferenceSession(str(onnx_path), sess_options=opts, providers=providers)
        self.active_providers = self.sess.get_providers()

    def react_batch(self, obs, masks, invisible_obs):
        obs_arr = np.stack(obs, axis=0).astype(np.float32)
        mask_arr = np.stack(masks, axis=0).astype(bool)
        q_out = self.sess.run(["q"], {"obs": obs_arr, "mask": mask_arr})[0]
        actions = np.argmax(q_out, axis=-1).tolist()
        is_greedy = [True] * obs_arr.shape[0]
        return actions, q_out.tolist(), mask_arr.tolist(), is_greedy


class MortalSession:
    def __init__(self, engine: OnnxMortalEngine):
        self.engine = engine
        self.player_id = None
        self.bot = None
        self.event_log = []

    def reset(self, player_id: int):
        self.player_id = int(player_id)
        self.bot = Bot(self.engine, self.player_id)
        start_ev = json.dumps(
            {"type": "start_game", "names": ["0", "1", "2", "3"], "id": self.player_id},
            separators=(",", ":"),
        )
        self.bot.react(start_ev)
        self.event_log = [start_ev]

    def _peek_reach_dahai(self):
        if self.player_id is None or not self.event_log:
            return None
        spec = Bot(self.engine, self.player_id)
        for ev_str in self.event_log:
            spec.react(ev_str)
        reach_str = json.dumps({"type": "reach", "actor": self.player_id}, separators=(",", ":"))
        raw = spec.react(reach_str)
        if not raw:
            return None
        parsed = json.loads(raw)
        return parsed if parsed.get("type") == "dahai" else None

    def react(self, events, player_id=None):
        if player_id is not None and (self.bot is None or self.player_id != int(player_id)):
            self.reset(int(player_id))
        if self.bot is None:
            return {"type": "none"}, None

        last_raw = None
        for ev in events:
            ev_type = ev.get("type")
            if ev_type == "start_game":
                self.reset(int(ev.get("id", 0)))
                continue
            if ev_type == "end_game":
                self.bot = None
                self.player_id = None
                self.event_log = []
                last_raw = '{"type":"none"}'
                continue
            if ev_type == "start_kyoku":
                # Always reset libriichi.Bot cleanly (<0.05ms) on every start_kyoku!
                # Mortal v4 reads bakaze/kyoku/honba/scores directly from start_kyoku, so a fresh Bot
                # preserves 100% strength while making cross-match transitions (e.g. 南4 -> 东1) crash-proof!
                self.reset(self.player_id)
            ev_str = json.dumps(ev, separators=(",", ":"))
            try:
                last_raw = self.bot.react(ev_str)
            except Exception:
                # Never leave Bot wedged after a desynced frame: reset state so next replay recovers cleanly
                self.bot = None
                self.event_log = []
                raise
            self.event_log.append(ev_str)

        reaction = json.loads(last_raw) if last_raw else {"type": "none"}
        reach_dahai = None
        if reaction.get("type") == "reach":
            try:
                reach_dahai = self._peek_reach_dahai()
            except Exception as exc:
                sys.stderr.write(f"[mortal_worker] reach peek failed: {exc}\n")
                sys.stderr.flush()
        return reaction, reach_dahai


def main():
    if not ONNX_PATH.is_file():
        sys.stdout.write(json.dumps({"ready": False, "error": f"Model not found: {ONNX_PATH}"}) + "\n")
        sys.stdout.flush()
        sys.exit(1)

    t_load0 = time.perf_counter()
    engine = OnnxMortalEngine(ONNX_PATH)
    load_ms = round((time.perf_counter() - t_load0) * 1000, 2)
    sessions = {}

    sys.stdout.write(
        json.dumps(
            {
                "ready": True,
                "model": engine.name,
                "providers": engine.active_providers,
                "loadMs": load_ms,
            }
        )
        + "\n"
    )
    sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            cmd = req.get("cmd")
            match_id = str(req.get("matchId") or "default")

            if cmd == "ping":
                resp = {"id": req_id, "ok": True, "model": engine.name, "providers": engine.active_providers}
            elif cmd == "reset":
                sess = sessions.setdefault(match_id, MortalSession(engine))
                sess.reset(int(req.get("playerId", 0)))
                resp = {"id": req_id, "ok": True}
            elif cmd == "react":
                sess = sessions.setdefault(match_id, MortalSession(engine))
                t0 = time.perf_counter()
                reaction, reach_dahai = sess.react(req.get("events") or [], req.get("playerId"))
                eval_ms = round((time.perf_counter() - t0) * 1000, 2)
                resp = {
                    "id": req_id,
                    "ok": True,
                    "reaction": reaction,
                    "reachDahai": reach_dahai,
                    "evalMs": eval_ms,
                }
            else:
                resp = {"id": req_id, "ok": False, "error": f"Unknown cmd: {cmd}"}
        except Exception as exc:
            resp = {"id": req_id, "ok": False, "error": str(exc)}

        sys.stdout.write(json.dumps(resp, separators=(",", ":")) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
