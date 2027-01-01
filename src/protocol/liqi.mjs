/**
 * Zero-dependency Mahjong Soul (`liqi`) WebSocket Protobuf decoder & table tracker.
 *
 * Passively decodes public in-game `ActionPrototype` frames (own hand, draws,
 * discards, melds, dora indicators, riichi flags, scores, available buttons)
 * into the exact payload consumed by `MatchStore.updateTable()`.
 *
 * Note: Only reads public game-state notifications that the client renders on
 * screen; never inspects credentials or hidden opponent hands.
 */

import { parseTiles, sortTiles } from "../mahjong/tiles.mjs";

const LIQI_XOR_KEYS = [0x84, 0x5e, 0x4e, 0x42, 0x39, 0xa2, 0x1f, 0x60, 0x1c];
const WINDS = ["E", "S", "W", "N"];
const WIND_ZH = ["东", "南", "西", "北"];
const REL_SEATS = ["self", "right", "across", "left"];
const HONOR_TO_MJAI = { "1z": "E", "2z": "S", "3z": "W", "4z": "N", "5z": "P", "6z": "F", "7z": "C" };
const MJAI_TO_HONOR = { E: "1z", S: "2z", W: "3z", N: "4z", P: "5z", F: "6z", C: "7z" };

export function tileToMjai(code) {
  if (!code || typeof code !== "string") return "?";
  const s = code.trim().toLowerCase();
  if (HONOR_TO_MJAI[s]) return HONOR_TO_MJAI[s];
  if (s === "0m") return "5mr";
  if (s === "0p") return "5pr";
  if (s === "0s") return "5sr";
  return /^[1-9][mps]$/.test(s) ? s : "?";
}

export function mjaiToTile(pai) {
  if (!pai || typeof pai !== "string") return null;
  const trimmed = pai.trim();
  if (MJAI_TO_HONOR[trimmed]) return MJAI_TO_HONOR[trimmed];
  const low = trimmed.toLowerCase();
  if (low === "5mr") return "0m";
  if (low === "5pr") return "0p";
  if (low === "5sr") return "0s";
  return /^[1-9][mps]$/.test(low) ? low : null;
}

// OptionalOperation.type -> internal availableActions key
const OP_TYPE_TO_ACTION = {
  2: "chi",
  3: "pon",
  4: "kan", // Ankan (concealed)
  5: "kan", // Minkan (open)
  6: "kan", // Kakan (added)
  7: "riichi",
  8: "tsumo",
  9: "ron",
};

const utf8Decoder = new TextDecoder();

export function readVarint(bytes, offset) {
  let value = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < bytes.length) {
    const b = bytes[pos++];
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7n;
  }
  return [Number(value), pos];
}

export function decodeProtobuf(bytes) {
  const fields = [];
  let pos = 0;
  while (pos < bytes.length) {
    const [tag, p1] = readVarint(bytes, pos);
    pos = p1;
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 0) break;
    if (wire === 0) {
      const [val, p2] = readVarint(bytes, pos);
      pos = p2;
      fields.push({ field, wire, value: val });
    } else if (wire === 2) {
      const [len, p2] = readVarint(bytes, pos);
      pos = p2;
      if (len < 0 || pos + len > bytes.length) break;
      const slice = bytes.subarray(pos, pos + len);
      pos += len;
      fields.push({ field, wire, bytes: slice });
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 1) {
      pos += 8;
    } else {
      break;
    }
  }
  return fields;
}

export function decodePackedVarints(bytes) {
  const out = [];
  let pos = 0;
  while (pos < bytes.length) {
    const [v, p2] = readVarint(bytes, pos);
    pos = p2;
    out.push(v);
  }
  return out;
}

export function xorDecodeLiqi(bytes) {
  const out = new Uint8Array(bytes.length);
  const len = bytes.length;
  for (let i = 0; i < len; i++) {
    const mask = ((23 ^ len) + 5 * i + LIQI_XOR_KEYS[i % LIQI_XOR_KEYS.length]) & 255;
    out[i] = bytes[i] ^ mask;
  }
  return out;
}

function getVarint(fields, num, fallback = 0) {
  const f = fields.find((x) => x.field === num && x.wire === 0);
  return f ? f.value : fallback;
}

function getString(fields, num, fallback = "") {
  const f = fields.find((x) => x.field === num && x.wire === 2);
  return f ? utf8Decoder.decode(f.bytes) : fallback;
}

function getStrings(fields, num) {
  return fields
    .filter((x) => x.field === num && x.wire === 2)
    .map((x) => utf8Decoder.decode(x.bytes))
    .filter(Boolean);
}

function getBytes(fields, num) {
  const f = fields.find((x) => x.field === num && x.wire === 2);
  return f ? f.bytes : null;
}

function getIntList(fields, num) {
  const out = [];
  for (const f of fields) {
    if (f.field !== num) continue;
    if (f.wire === 0) out.push(f.value);
    else if (f.wire === 2) out.push(...decodePackedVarints(f.bytes));
  }
  return out;
}

function toSignedInt32(u) {
  return u > 0x7fffffff ? u - 0x100000000 : u;
}

function normalizeTileCode(raw) {
  if (!raw || typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  return /^[0-9][mpsz]$/.test(s) ? s : null;
}

function parseOperationList(bytes) {
  if (!bytes || bytes.length === 0) return null;
  const fields = decodeProtobuf(bytes);
  const seat = getVarint(fields, 1, -1);
  const ops = [];
  for (const f of fields) {
    if (f.field === 2 && f.wire === 2) {
      const sub = decodeProtobuf(f.bytes);
      const type = getVarint(sub, 1, 0);
      const combination = getStrings(sub, 2);
      if (type > 0) ops.push({ type, combination });
    }
  }
  return { seat, ops };
}

const ACTION_HUD_ORDER = ["kan", "chi", "pon", "riichi", "tsumo", "ron", "skip"];

function mapOpsToAvailableActions(opList) {
  if (!opList || !Array.isArray(opList.ops) || opList.ops.length === 0) return [];
  const actions = new Set();
  for (const op of opList.ops) {
    const mapped = OP_TYPE_TO_ACTION[op.type];
    if (mapped) actions.add(mapped);
  }
  if (actions.size > 0) actions.add("skip");
  return ACTION_HUD_ORDER.filter((a) => actions.has(a));
}

function mapOpsToCallCombinations(opList) {
  const out = {};
  if (!opList || !Array.isArray(opList.ops)) return out;
  for (const op of opList.ops) {
    const mapped = OP_TYPE_TO_ACTION[op.type];
    if (!mapped || !["chi", "pon", "kan"].includes(mapped)) continue;
    const combos = Array.isArray(op.combination) ? op.combination.filter(Boolean) : [];
    if (combos.length > 0) {
      out[mapped] = [...(out[mapped] || []), ...combos];
    }
  }
  return out;
}

function parseActionFields(actionName, fields) {
  if (actionName === "ActionNewRound") {
    const scores = getIntList(fields, 6).map(toSignedInt32);
    const doraSingle = normalizeTileCode(getString(fields, 5));
    const doras = getStrings(fields, 14).map(normalizeTileCode).filter(Boolean);
    if (doras.length === 0 && doraSingle) doras.push(doraSingle);
    return {
      chang: getVarint(fields, 1, 0),
      ju: getVarint(fields, 2, 0),
      ben: getVarint(fields, 3, 0),
      tiles: getStrings(fields, 4).map(normalizeTileCode).filter(Boolean),
      scores: scores.length >= 4 ? scores.slice(0, 4) : [25000, 25000, 25000, 25000],
      liqibang: getVarint(fields, 8, 0),
      operation: parseOperationList(getBytes(fields, 10)),
      leftTileCount: getVarint(fields, 13, 69),
      doras,
    };
  }

  if (actionName === "ActionDealTile") {
    return {
      seat: getVarint(fields, 1, -1),
      tile: normalizeTileCode(getString(fields, 2)),
      leftTileCount: getVarint(fields, 3, -1),
      operation: parseOperationList(getBytes(fields, 4)),
      doras: getStrings(fields, 5).map(normalizeTileCode).filter(Boolean),
    };
  }

  if (actionName === "ActionDiscardTile") {
    return {
      seat: getVarint(fields, 1, -1),
      tile: normalizeTileCode(getString(fields, 2)),
      isLiqi: Boolean(getVarint(fields, 3, 0)),
      operation: parseOperationList(getBytes(fields, 4)),
      moqie: Boolean(getVarint(fields, 5, 0)),
      doras: getStrings(fields, 7).map(normalizeTileCode).filter(Boolean),
      isWliqi: Boolean(getVarint(fields, 8, 0)),
    };
  }

  if (actionName === "ActionChiPengGang") {
    return {
      seat: getVarint(fields, 1, -1),
      type: getVarint(fields, 2, 0), // 0=chi, 1=pon, 2=minkan
      tiles: getStrings(fields, 3).map(normalizeTileCode).filter(Boolean),
      froms: getIntList(fields, 4),
      operation: parseOperationList(getBytes(fields, 6)),
    };
  }

  if (actionName === "ActionAnGangAddGang") {
    return {
      seat: getVarint(fields, 1, -1),
      type: getVarint(fields, 2, 0), // 2=kakan, 3=ankan
      tile: normalizeTileCode(getString(fields, 3)),
      operation: parseOperationList(getBytes(fields, 4)),
      doras: getStrings(fields, 5).map(normalizeTileCode).filter(Boolean),
    };
  }

  if (actionName === "ActionHule" || actionName === "ActionNoTile" || actionName === "ActionLiuJu") {
    return { ended: true };
  }

  return {};
}

function isDecodedActionPlausible(actionName, data) {
  if (!data || typeof data !== "object") return false;
  if (actionName === "ActionNewRound") return Array.isArray(data.tiles) && data.tiles.length >= 13;
  if (actionName === "ActionDealTile") return data.seat >= 0 && data.seat <= 3 && (Boolean(data.tile) || data.leftTileCount >= 0);
  if (actionName === "ActionDiscardTile") return data.seat >= 0 && data.seat <= 3 && Boolean(data.tile);
  if (actionName === "ActionChiPengGang") return data.seat >= 0 && data.seat <= 3 && Array.isArray(data.tiles) && data.tiles.length >= 3;
  if (actionName === "ActionAnGangAddGang") return data.seat >= 0 && data.seat <= 3 && Boolean(data.tile);
  return true;
}

function parseActionPayload(actionName, rawBytes, { autoDetectXor = false } = {}) {
  const xored = parseActionFields(actionName, decodeProtobuf(xorDecodeLiqi(rawBytes)));
  if (!autoDetectXor || isDecodedActionPlausible(actionName, xored)) return xored;
  const raw = parseActionFields(actionName, decodeProtobuf(rawBytes));
  return isDecodedActionPlausible(actionName, raw) ? raw : xored;
}

export function decodeWsFrameBatch(input) {
  const bytes =
    typeof input === "string"
      ? Buffer.from(input, "base64")
      : input instanceof Uint8Array
        ? input
        : null;
  if (!bytes || bytes.length < 4) return [];

  const msgType = bytes[0]; // 1 = Notify, 2 = Req, 3 = Res
  if (msgType === 1) {
    const top = decodeProtobuf(bytes.subarray(1));
    const wrapperName = getString(top, 1);
    const wrapperData = getBytes(top, 2);
    if (wrapperName !== ".lq.ActionPrototype" || !wrapperData) return [];

    const ap = decodeProtobuf(wrapperData);
    const step = getVarint(ap, 1, -1);
    const actionName = getString(ap, 2);
    const actionData = getBytes(ap, 3);
    if (!actionName) return [];
    return [{ step, actionName, data: actionData ? parseActionPayload(actionName, actionData) : {} }];
  }

  // Reconnect ResSyncGame / ResAuthGame Response frame (type = 3):
  // Recursively scans nested length-delimited Protobuf envelopes (depth <= 5) to find
  // the action list containing `ActionNewRound` regardless of RPC wrapper depth or field ID,
  // supporting BOTH ActionPrototype (step=1, name=2, data=3) AND ActionData (name=1, data=2)
  // with automatic XOR vs raw-protobuf detection!
  if (msgType === 3 && bytes.length > 20) {
    try {
      const tryParseActionItem = (itemBytes, seq) => {
        const item = decodeProtobuf(itemBytes);
        if (!item.length) return null;
        // Variant A: ActionPrototype (field 1=step, field 2=name, field 3=data)
        let actionName = getString(item, 2);
        let actionData = getBytes(item, 3);
        let step = getVarint(item, 1, -1);
        // Variant B: ActionData (field 1=name, field 2=data)
        if (!actionName || !actionName.startsWith("Action")) {
          const name1 = getString(item, 1);
          const data2 = getBytes(item, 2);
          if (name1 && name1.startsWith("Action")) {
            actionName = name1;
            actionData = data2;
            step = seq;
          }
        }
        if (!actionName || !actionName.startsWith("Action")) return null;
        return {
          step,
          actionName,
          data: actionData ? parseActionPayload(actionName, actionData, { autoDetectXor: true }) : {},
        };
      };

      const scanEnvelope = (buf, depth) => {
        if (!buf || buf.length < 10 || depth > 5) return [];
        const fields = decodeProtobuf(buf);
        if (!fields.length) return [];

        // Check if this message itself holds repeated Action* entries
        const events = [];
        let seq = 0;
        for (const f of fields) {
          if (f.wire !== 2 || !f.bytes || f.bytes.length < 8) continue;
          const parsed = tryParseActionItem(f.bytes, seq);
          if (parsed) {
            events.push(parsed);
            seq++;
          }
        }
        if (events.some((e) => e.actionName === "ActionNewRound" && (e.data?.tiles?.length ?? 0) >= 13)) {
          return events;
        }

        // Otherwise recurse into nested length-delimited sub-messages
        for (const f of fields) {
          if (f.wire !== 2 || !f.bytes || f.bytes.length < 16) continue;
          const nested = scanEnvelope(f.bytes, depth + 1);
          if (nested.length > 0) return nested;
        }
        return [];
      };

      // Quick ASCII pre-filter: skip scanning huge non-game type=3 responses in microseconds
      const rawBuf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (!rawBuf.includes("ActionNewRound")) return [];

      const found = scanEnvelope(bytes.subarray(3), 0);
      if (found.length > 0) return found;
    } catch {
      return [];
    }
  }

  return [];
}

export function decodeWsFrame(input) {
  const list = decodeWsFrameBatch(input);
  return list.length > 0 ? list[0] : null;
}

function removeOneTile(list, tileCode) {
  const idx = list.indexOf(tileCode);
  if (idx >= 0) {
    list.splice(idx, 1);
    return true;
  }
  return false;
}

function sortTileCodes(codes) {
  if (!codes.length) return [];
  return sortTiles(parseTiles(codes)).map((t) => t.code);
}

/**
 * Stateful incremental tracker that reduces `ActionPrototype` events into
 * our normalized 4-player `MatchStore.updateTable` payload.
 */
export class LiqiTableTracker {
  constructor() {
    this.reset();
  }

  reset() {
    this.selfSeat = null;
    this.lastStep = -1;
    this.chang = 0;
    this.ju = 0;
    this.ben = 0;
    this.liqibang = 0;
    this.remainingTiles = 69;
    this.scores = [25000, 25000, 25000, 25000];
    this.doraIndicators = [];
    this.hand = [];
    this.tsumo = null;
    this.lastDiscard = null;
    this.discards = [[], [], [], []];
    this.melds = [[], [], [], []];
    this.riichiSeats = new Set();
    this.postRiichiSafeTiles = new Set();
    this.availableActions = [];
    this.callCombinations = {};
    this.isMyTurn = false;
    this.roundEnded = false;
    this.hasRound = false;
    // Standard mjai event queue for external RL engines (e.g. Mortal v4)
    this._mjaiQueue = [];
    this._mjaiRoundHistory = [];
    this._mjaiStartedSeat = null;
    this._pendingStartRound = null;
    this._pendingEarlyEvents = [];
    this._pendingReachSeat = null;
    this._emittedDoraCount = 0;
  }

  _enqueueMjai(ev) {
    if (ev.type === "start_kyoku") {
      this._mjaiRoundHistory = [ev];
    } else if (ev.type !== "start_game") {
      this._mjaiRoundHistory.push(ev);
    }
    this._mjaiQueue.push(ev);
  }

  _pushMjai(ev) {
    if (this._pendingStartRound) {
      this._pendingEarlyEvents.push(ev);
    } else {
      this._enqueueMjai(ev);
    }
  }

  _flushPendingMjaiStart() {
    if (!this._pendingStartRound || this.selfSeat === null) return;
    const init = this._pendingStartRound;
    this._pendingStartRound = null;
    const early = this._pendingEarlyEvents.splice(0, this._pendingEarlyEvents.length);

    if (this._mjaiStartedSeat !== this.selfSeat) {
      this._mjaiStartedSeat = this.selfSeat;
      this._enqueueMjai({ type: "start_game", names: ["0", "1", "2", "3"], id: this.selfSeat });
    }

    const tehais = Array.from({ length: 4 }, (_, s) =>
      s === this.selfSeat ? init.startHand13.map(tileToMjai) : new Array(13).fill("?")
    );
    this._enqueueMjai({
      type: "start_kyoku",
      bakaze: WINDS[init.chang % 4] || "E",
      dora_marker: tileToMjai(init.dora0),
      kyoku: init.ju + 1,
      honba: init.ben,
      kyotaku: init.liqibang,
      oya: init.ju,
      scores: [...init.scores],
      tehais,
    });
    this._emittedDoraCount = init.dora0 ? 1 : 0;
    if (init.dealerTsumo) {
      this._enqueueMjai({ type: "tsumo", actor: this.selfSeat, pai: tileToMjai(init.dealerTsumo) });
    }
    for (const ev of early) this._enqueueMjai(ev);
  }

  _emitNewDoras() {
    while (this.doraIndicators.length > this._emittedDoraCount) {
      const nextDora = this.doraIndicators[this._emittedDoraCount++];
      if (nextDora) this._pushMjai({ type: "dora", dora_marker: tileToMjai(nextDora) });
    }
  }

  _flushReachAccepted() {
    if (this._pendingReachSeat !== null) {
      this._pushMjai({ type: "reach_accepted", actor: this._pendingReachSeat });
      this._pendingReachSeat = null;
    }
  }

  drainMjaiEvents() {
    this._flushPendingMjaiStart();
    return this._mjaiQueue.splice(0, this._mjaiQueue.length);
  }

  getRoundMjaiEvents() {
    this._flushPendingMjaiStart();
    if (this.selfSeat === null || this._mjaiRoundHistory.length === 0) return [];
    return [
      { type: "start_game", names: ["0", "1", "2", "3"], id: this.selfSeat },
      ...this._mjaiRoundHistory,
    ];
  }

  ingestBase64Frames(frames = []) {
    const decoded = [];
    for (const item of frames) {
      const b64 = typeof item === "string" ? item : item?.b64;
      if (!b64) continue;
      const batch = decodeWsFrameBatch(b64);
      for (const ev of batch) {
        this.applyAction(ev);
        decoded.push({ step: ev.step, actionName: ev.actionName });
      }
    }
    return decoded;
  }

  applyAction(ev) {
    if (!ev || !ev.actionName) return;
    if (ev.actionName === "ActionNewRound") {
      this.lastStep = ev.step;
    } else if (ev.step >= 0 && ev.step <= this.lastStep) {
      return;
    } else if (ev.step >= 0) {
      this.lastStep = ev.step;
    }

    const { actionName, data } = ev;

    if (actionName === "ActionNewRound") {
      const nextChang = data.chang ?? 0;
      const nextJu = data.ju ?? 0;
      const nextBen = data.ben ?? 0;
      // Detect starting a brand-new match (e.g. 南4 -> 东1, or round counter moving backwards / fresh 东1 0本场)
      const isNewMatch =
        this.hasRound &&
        (nextChang < this.chang ||
          (nextChang === this.chang && nextJu < this.ju) ||
          (nextChang === 0 && nextJu === 0 && nextBen === 0 && (this.roundEnded || this.discards.some((d) => d.length > 0))));
      if (isNewMatch) {
        this.selfSeat = null;
        this._mjaiStartedSeat = null;
        this._mjaiRoundHistory = [];
      }

      this.hasRound = true;
      this.roundEnded = false;
      this.chang = nextChang;
      this.ju = nextJu;
      this.ben = nextBen;
      this.liqibang = data.liqibang ?? 0;
      this.remainingTiles = data.leftTileCount ?? 69;
      this.scores = [...(data.scores || [25000, 25000, 25000, 25000])];
      this.doraIndicators = [...(data.doras || [])];
      this.discards = [[], [], [], []];
      this.melds = [[], [], [], []];
      this.riichiSeats = new Set();
      this.postRiichiSafeTiles = new Set();
      this.lastDiscard = null;
      this._pendingReachSeat = null;
      this._pendingEarlyEvents = [];

      const startTiles = [...(data.tiles || [])];
      let dealerTsumo = null;
      if (startTiles.length === 14) {
        this.selfSeat = this.ju;
        // Majsoul auto-sorts all 14 dealer starting tiles together left-to-right!
        // Sorting BEFORE popping slot 13 guarantees exact 1:1 visual slot alignment (e.g. 3z at idx 12, 5z at idx 13).
        const sorted14 = sortTileCodes(startTiles);
        dealerTsumo = sorted14.pop();
        this.tsumo = dealerTsumo;
        this.hand = sorted14;
        this.isMyTurn = true;
        this.availableActions = mapOpsToAvailableActions(data.operation);
        this.callCombinations = mapOpsToCallCombinations(data.operation);
      } else {
        this.hand = sortTileCodes(startTiles);
        this.tsumo = null;
        this.isMyTurn = false;
        this.availableActions = [];
        this.callCombinations = {};
        if (data.operation && data.operation.seat >= 0) {
          this.selfSeat = data.operation.seat;
        }
      }

      this._pendingStartRound = {
        chang: this.chang,
        ju: this.ju,
        ben: this.ben,
        liqibang: this.liqibang,
        scores: [...this.scores],
        dora0: this.doraIndicators[0] || "1m",
        startHand13: [...this.hand],
        dealerTsumo,
      };
      this._flushPendingMjaiStart();
      return;
    }

    if (actionName === "ActionDealTile") {
      this._flushReachAccepted();
      if (data.leftTileCount >= 0) this.remainingTiles = data.leftTileCount;
      if (data.doras?.length) {
        this.doraIndicators = [...data.doras];
        this._emitNewDoras();
      }

      if (data.tile && data.seat >= 0) {
        this.selfSeat = data.seat;
        this._flushPendingMjaiStart();
        this.tsumo = data.tile;
        this.lastDiscard = null;
        this.isMyTurn = true;
        this.availableActions = mapOpsToAvailableActions(data.operation);
        this.callCombinations = mapOpsToCallCombinations(data.operation);
        this._pushMjai({ type: "tsumo", actor: data.seat, pai: tileToMjai(data.tile) });
      } else {
        this.isMyTurn = false;
        this.availableActions = [];
        this.callCombinations = {};
        if (data.seat >= 0) {
          this._pushMjai({ type: "tsumo", actor: data.seat, pai: "?" });
        }
      }
      return;
    }

    if (actionName === "ActionDiscardTile") {
      const seat = data.seat;
      const tile = data.tile;
      if (seat >= 0 && seat < 4 && tile) {
        this.discards[seat].push(tile);
        if (data.isLiqi || data.isWliqi) {
          // A new Riichi invalidates earlier post-riichi safe tiles for the newly declared player!
          this.postRiichiSafeTiles.clear();
          this.riichiSeats.add(seat);
          this.liqibang += 1;
          this.scores[seat] = (this.scores[seat] ?? 25000) - 1000;
          this._pushMjai({ type: "reach", actor: seat });
          this._pendingReachSeat = seat;
        } else if (this.riichiSeats.size > 0) {
          this.postRiichiSafeTiles.add(tile);
        }
        this._pushMjai({
          type: "dahai",
          actor: seat,
          pai: tileToMjai(tile),
          tsumogiri: Boolean(data.moqie),
        });
        if (data.doras?.length) {
          this.doraIndicators = [...data.doras];
          this._emitNewDoras();
        }

        if (this.selfSeat !== null && seat === this.selfSeat) {
          if (this.tsumo === tile && data.moqie) {
            this.tsumo = null;
          } else {
            const combined = this.tsumo ? [...this.hand, this.tsumo] : [...this.hand];
            removeOneTile(combined, tile);
            this.hand = sortTileCodes(combined);
            this.tsumo = null;
          }
          this.lastDiscard = null;
          this.isMyTurn = false;
          this.availableActions = [];
          this.callCombinations = {};
        } else if (data.operation && data.operation.ops.length > 0) {
          if (data.operation.seat >= 0) {
            this.selfSeat = data.operation.seat;
            this._flushPendingMjaiStart();
          }
          this.lastDiscard = tile;
          this.availableActions = mapOpsToAvailableActions(data.operation);
          this.callCombinations = mapOpsToCallCombinations(data.operation);
          this.isMyTurn = this.availableActions.length > 0;
        } else {
          this.lastDiscard = tile;
          this.availableActions = [];
          this.callCombinations = {};
          this.isMyTurn = false;
        }
      }
      return;
    }

    if (actionName === "ActionChiPengGang") {
      this._flushReachAccepted();
      const seat = data.seat;
      const tiles = data.tiles || [];
      const froms = data.froms || [];
      if (seat >= 0 && seat < 4 && tiles.length > 0) {
        this.melds[seat].push({ tiles: [...tiles] });
        let calledPai = tiles[tiles.length - 1];
        let targetSeat = (seat + 3) % 4;
        const consumed = [];
        for (let i = 0; i < tiles.length; i++) {
          const fromSeat = froms[i];
          if (fromSeat !== undefined && fromSeat !== seat && fromSeat >= 0 && fromSeat < 4) {
            calledPai = tiles[i];
            targetSeat = fromSeat;
            const river = this.discards[fromSeat];
            if (river.length > 0 && river[river.length - 1] === tiles[i]) {
              river.pop();
            }
          } else {
            consumed.push(tiles[i]);
          }
        }
        const mjaiCallType = data.type === 0 ? "chi" : data.type === 2 ? "daiminkan" : "pon";
        this._pushMjai({
          type: mjaiCallType,
          actor: seat,
          target: targetSeat,
          pai: tileToMjai(calledPai),
          consumed: consumed.map(tileToMjai),
        });

        if (this.selfSeat !== null && seat === this.selfSeat) {
          for (const ownTile of consumed) removeOneTile(this.hand, ownTile);
          this.hand = sortTileCodes(this.hand);
          this.tsumo = null;
          this.lastDiscard = null;
          this.isMyTurn = data.type !== 2;
          this.availableActions = mapOpsToAvailableActions(data.operation);
          this.callCombinations = mapOpsToCallCombinations(data.operation);
        } else {
          this.availableActions = [];
          this.callCombinations = {};
          this.isMyTurn = false;
        }
      }
      return;
    }

    if (actionName === "ActionAnGangAddGang") {
      const seat = data.seat;
      const tile = data.tile;
      if (seat >= 0 && seat < 4 && tile) {
        const baseNum = tile[0] === "0" ? "5" : tile[0];
        const suit = tile[1];
        if (data.type === 2) {
          const existing = this.melds[seat].find(
            (m) =>
              m.tiles.length === 3 &&
              m.tiles.every((t) => (t[0] === "0" ? "5" : t[0]) === baseNum && t[1] === suit)
          );
          const prevThree = existing ? [...existing.tiles] : [tile, tile, tile];
          if (existing) existing.tiles.push(tile);
          else this.melds[seat].push({ tiles: [tile, tile, tile, tile] });
          this._pushMjai({
            type: "kakan",
            actor: seat,
            pai: tileToMjai(tile),
            consumed: prevThree.map(tileToMjai),
          });
          if (this.selfSeat === seat) {
            const combined = this.tsumo ? [...this.hand, this.tsumo] : [...this.hand];
            removeOneTile(combined, tile);
            this.hand = sortTileCodes(combined);
            this.tsumo = null;
          }
        } else {
          const four = [];
          if (this.selfSeat === seat) {
            const combined = this.tsumo ? [...this.hand, this.tsumo] : [...this.hand];
            for (let i = combined.length - 1; i >= 0; i--) {
              const t = combined[i];
              if ((t[0] === "0" ? "5" : t[0]) === baseNum && t[1] === suit && four.length < 4) {
                four.push(t);
                combined.splice(i, 1);
              }
            }
            this.hand = sortTileCodes(combined);
            this.tsumo = null;
          }
          const finalFour =
            four.length === 4
              ? four
              : baseNum === "5" && suit !== "z"
                ? [`0${suit}`, `5${suit}`, `5${suit}`, `5${suit}`]
                : [tile, tile, tile, tile];
          this.melds[seat].push({ tiles: finalFour });
          this._pushMjai({
            type: "ankan",
            actor: seat,
            consumed: finalFour.map(tileToMjai),
          });
        }
        if (data.doras?.length) {
          this.doraIndicators = [...data.doras];
          this._emitNewDoras();
        }

        if (this.selfSeat !== null && seat !== this.selfSeat && data.operation?.ops?.length) {
          this.lastDiscard = tile;
          this.availableActions = mapOpsToAvailableActions(data.operation);
          this.callCombinations = mapOpsToCallCombinations(data.operation);
          this.isMyTurn = this.availableActions.length > 0;
        } else {
          this.availableActions = [];
          this.callCombinations = {};
          this.isMyTurn = false;
        }
      }
      return;
    }

    if (actionName === "ActionHule" || actionName === "ActionNoTile" || actionName === "ActionLiuJu") {
      this._pushMjai({ type: "end_kyoku" });
      this.roundEnded = true;
      this.isMyTurn = false;
      this.availableActions = [];
      this.callCombinations = {};
    }
  }

  getStatus() {
    return {
      hasRound: this.hasRound,
      selfSeat: this.selfSeat,
      lastStep: this.lastStep,
      isMyTurn: this.isMyTurn,
      roundEnded: this.roundEnded,
      handCount: this.hand.length + (this.tsumo ? 1 : 0),
    };
  }

  toTablePayload() {
    if (!this.hasRound) return null;
    const mySeat = this.selfSeat ?? 0;
    const relSeatOf = (absSeat) => REL_SEATS[(absSeat - mySeat + 4) % 4];

    const scores = {};
    const discards = {};
    const melds = {};
    const riichiPlayers = [];

    for (let abs = 0; abs < 4; abs++) {
      const rel = relSeatOf(abs);
      scores[rel] = this.scores[abs] ?? 25000;
      discards[rel] = [...this.discards[abs]];
      melds[rel] = this.melds[abs].map((m) => ({ tiles: [...m.tiles] }));
      if (this.riichiSeats.has(abs)) riichiPlayers.push(rel);
    }

    const seatWindIdx = (mySeat - this.ju + 4) % 4;
    const roundWind = WINDS[this.chang % 4] || "E";
    const seatWind = WINDS[seatWindIdx] || "E";
    const roundLabel = `${WIND_ZH[this.chang % 4] || "东"}${this.ju + 1}局 ${this.ben}本场`;

    return {
      roundLabel,
      roundWind,
      seatWind,
      honba: this.ben,
      riichiSticks: this.liqibang,
      remainingTiles: this.remainingTiles,
      doraIndicators: [...this.doraIndicators],
      hand: [...this.hand],
      tsumo: this.tsumo,
      lastDiscard: this.lastDiscard,
      riichiPlayers,
      postRiichiSafeTiles: [...this.postRiichiSafeTiles],
      availableActions: [...this.availableActions],
      callCombinations: { ...this.callCombinations },
      scores,
      discards,
      melds,
    };
  }
}
