#!/usr/bin/env node
/**
 * Standalone UTF-8 CLI helper for single-call Majsoul turn execution & waiting.
 *
 * Usage:
 *   # Pre-warm / wait for Turn 1 (blocks until awaitingLlmDecision or roundEnded)
 *   node scripts/turn.mjs --port 51894 --timeout 45000
 *
 *   # Submit current turn decision + structured commentary and block for next turn
 *   node scripts/turn.mjs --port 51894 --act discard --tile 1z --idx 12 --tsumo false \
 *     --cat "牌效" --why "切孤张东保留两面好形" --effect "保持1向听28枚进张"
 */

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[key] = next;
      i++;
    } else {
      args[key] = true;
    }
  }
  return args;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const port = Number(a.port || process.env.MAJSOUL_PANEL_PORT);
  if (!Number.isInteger(port) || port <= 0) {
    console.error("Usage: node scripts/turn.mjs --port <port> [--act discard --tile 1z --idx 12 --tsumo false --cat ... --why ... --effect ... --timeout 30000]");
    process.exit(2);
  }

  const origin = `http://127.0.0.1:${port}`;
  const timeoutMs = Number(a.timeout || 30000);
  const body = { timeoutMs };
  if (a.act) {
    body.actionType = String(a.act);
    if (a.tile) body.tile = String(a.tile);
    if (a.idx !== undefined) body.tileIndex = Number(a.idx);
    if (a.tsumo !== undefined) body.isTsumoTile = String(a.tsumo) === "true";
    if (a.cat) body.category = String(a.cat);
    if (a.why) body.why = String(a.why);
    if (a.effect) body.effect = String(a.effect);
    if (a["next-plan"]) body.nextPlan = JSON.parse(String(a["next-plan"]));
    if (a["ponder-plan"]) body.ponderPlan = JSON.parse(String(a["ponder-plan"]));
  }

  const res = await fetch(`${origin}/api/plan-and-wait`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Origin: origin,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  process.stdout.write(text + "\n");
  if (!res.ok) process.exit(1);
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
