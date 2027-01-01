/**
 * Dynamic Skill & Agent Configuration Preloader for Majsoul Desktop / Direct LLM.
 *
 * Automatically discovers `.github/skills/<name>/SKILL.md` (plus optional extra dirs),
 * distills each skill into a dense, low-token tactical rubric, and composes a single
 * shared System Prompt prefix combining:
 *   1. Enabled Skill files (e.g. `riichi-mahjong-coach`)
 *   2. Selected Playstyle preset (`balanced` | `big-hand` | `max-score` | `defensive`)
 *   3. Optional user custom instructions
 *
 * Using one consistent shared prefix across warmup, fast-action, ponder, and async-coach
 * calls maximizes upstream Prompt KV-Cache reuse and cuts Turn-1 cold-start latency.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = resolve(MODULE_DIR, "..", "..");

export const PLAYSTYLE_PRESETS = {
  balanced: {
    id: "balanced",
    label: "均衡实战（默认）",
    rule: "攻守均衡：门清立直与有效副露兼顾，按点差与余巡灵活判断攻守。",
  },
  "big-hand": {
    id: "big-hand",
    label: "高打点路线",
    rule: "偏重打点：优先保留赤五、宝牌连接、三色/混一色/平和高番路线，避免低打点无谓副露。",
  },
  "max-score": {
    id: "max-score",
    label: "激进进攻",
    rule: "积极进攻：抢占先制听牌与立直压制，手牌有打点时优先推进和牌，非极危生张不过早弃和。",
  },
  defensive: {
    id: "defensive",
    label: "铁壁防守",
    rule: "稳健守备：领先或面对立直/明显染手副露时果断提前兜牌弃和，优先保一位、极力压低放铳率。",
  },
};

const CORE_NOTATION_RUBRIC =
  "记号红线：`宝:`后是真宝牌，`(指...)`仅是指示牌（严禁把指示牌误称为宝牌）；严格区分赤五(0m/0p/0s)与普通五(5m/5p/5s)；字牌1z-7z=东南西北白发中；仅当`可:`含对应项才输出r/p/c/k/t/ron/s。";

function parseFrontmatter(raw) {
  const text = String(raw || "").replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) {
    return { meta: {}, body: text };
  }
  const endIdx = text.indexOf("\n---\n", 4);
  if (endIdx < 0) {
    return { meta: {}, body: text };
  }
  const metaBlock = text.slice(4, endIdx);
  const meta = {};
  for (const line of metaBlock.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    let val = line.slice(colon + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) meta[key] = val;
  }
  return { meta, body: text.slice(endIdx + 5) };
}

/**
 * Compresses a SKILL.md markdown body into dense, token-efficient tactical bullets
 * by stripping fenced JSON examples, divider rules, and prose filler while keeping
 * every heading and actionable rule intact.
 */
export function distillSkillMarkdown(body, maxChars = 450) {
  const noCode = String(body || "").replace(/```[\s\S]*?```/g, "");
  const lines = noCode.split("\n");
  const out = [];
  let inSection3 = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line === "---" || /^#\s+/.test(line)) continue;
    // Skip meta-sections aimed only at software self-iteration or JSON schema boilerplate
    if (/^##\s+1\.\s*结构化输出规范/.test(line)) {
      inSection3 = true;
      continue;
    }
    if (/^##\s+3\.\s*三脑分歧/.test(line)) {
      inSection3 = true;
      continue;
    }
    if (/^##\s+/.test(line)) {
      inSection3 = false;
      continue;
    }
    if (inSection3) continue;

    if (/^###\s+/.test(line)) {
      const heading = line.replace(/^###\s+/, "").replace(/（[^）]*）|\([^)]*\)/g, "").trim();
      if (heading) out.push(`【${heading}】`);
      continue;
    }
    if (/^[-*•]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      const clean = line
        .replace(/^[-*•]\s+/, "• ")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
      if (clean.length > 3) out.push(clean);
    }
  }

  let joined = out.join("\n");
  if (!joined) {
    joined = noCode
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
  }
  if (joined.length > maxChars) {
    joined = joined.slice(0, maxChars - 1).trimEnd() + "…";
  }
  return joined;
}

/**
 * Scans `.github/skills/<id>/SKILL.md` (and any optional extra skill directories).
 */
export function discoverSkills({ repoRoot = DEFAULT_REPO_ROOT, extraDirs = [] } = {}) {
  const dirsToScan = [join(repoRoot, ".github", "skills"), ...extraDirs.filter(Boolean)];
  const seen = new Set();
  const skills = [];

  for (const base of dirsToScan) {
    if (!existsSync(base)) continue;
    let entries = [];
    try {
      entries = readdirSync(base);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(base, entry);
      let skillFile = null;
      let id = entry;
      try {
        const st = statSync(full);
        if (st.isDirectory()) {
          const candidate = join(full, "SKILL.md");
          if (existsSync(candidate)) skillFile = candidate;
        } else if (st.isFile() && /\.md$/i.test(entry)) {
          skillFile = full;
          id = entry.replace(/\.md$/i, "");
        }
      } catch {
        continue;
      }
      if (!skillFile) continue;

      try {
        const raw = readFileSync(skillFile, "utf-8");
        const { meta, body } = parseFrontmatter(raw);
        const skillId = (meta.name || id).trim();
        if (!skillId || seen.has(skillId)) continue;
        seen.add(skillId);
        const summary = distillSkillMarkdown(body);
        skills.push({
          id: skillId,
          name: skillId,
          description: (meta.description || "").trim(),
          path: skillFile,
          summary,
          chars: summary.length,
        });
      } catch {
        // Ignore unreadable skill file
      }
    }
  }

  return skills;
}

/**
 * Composes dynamic System Prompts for all Direct LLM roles (fast action, async coach,
 * background ponder, full mode) sharing an identical Skill + Config prefix for KV caching.
 */
export function composeAgentPrompts({
  repoRoot = DEFAULT_REPO_ROOT,
  extraDirs = [],
  enabledSkills = null, // null => enable all discovered skills; array => explicit skill IDs
  playstyle = "balanced",
  customInstructions = "",
} = {}) {
  const availableSkills = discoverSkills({ repoRoot, extraDirs });
  const selectedSkills =
    Array.isArray(enabledSkills)
      ? availableSkills.filter((s) => enabledSkills.includes(s.id))
      : availableSkills;

  const styleObj = PLAYSTYLE_PRESETS[playstyle] || PLAYSTYLE_PRESETS.balanced;
  const customClean =
    typeof customInstructions === "string"
      ? customInstructions.replace(/\r\n/g, "\n").trim().slice(0, 400)
      : "";

  const prefixParts = [];
  if (selectedSkills.length > 0) {
    for (const sk of selectedSkills) {
      prefixParts.push(`【已加载Skill: ${sk.name}】\n${sk.summary}`);
    }
  } else {
    prefixParts.push(
      "【立直麻将实战牌理】\n• 五块理论(4面子+1雀头)：搭子不足留3-7中张与宝牌周边、先切孤张客风/19；搭子溢出拆边张/嵌张。\n• 门清立直优先，无明确役种不鸣牌；现物(安100)>绝壁>死字>筋牌。"
    );
  }
  prefixParts.push(`【打法风格: ${styleObj.label}】${styleObj.rule}`);
  if (customClean) {
    prefixParts.push(`【玩家自定义规则】${customClean}`);
  }
  prefixParts.push(CORE_NOTATION_RUBRIC);

  const sharedPrefix = prefixParts.join("\n");

  const fastActionPrompt = [
    sharedPrefix,
    "---",
    "你是日麻极速决策引擎。严格按以上Skill与打法配置决策，只输出一行极简JSON动作（禁Markdown、禁why/effect长文）：",
    '{"act":"d|r|p|c|k|t|ron|s","tile":"7z","q":["9p","8s"],"sq":["2m","4m"]}',
    "无立直早中盘切牌附2-3张孤张到`q`；碰/吃时务必附`q:[\"鸣牌后切牌\"]`实现0ms秒切；立直弃和附手牌100%现物到`sq`。",
  ].join("\n");

  const coachPrompt = [
    sharedPrefix,
    "---",
    "你是日麻职业教练。根据本巡牌谱与已执行的动作，输出一行合法JSON（禁Markdown）：",
    '{"category":"牌效|打点|立直/默听|副露判断|防守弃和|场况顺位","why":"1句精炼麻将原因(紧扣手牌/宝牌/安全度)","effect":"1句下一步计划(具体等哪几张牌/朝什么役走/怎么防守)"}',
    "铁律：绝对禁止出现任何模型名、Mortal、AI、自动跳过、兜底、等待时间等程序词；只讲纯麻将干货，各1句精炼中文。",
  ].join("\n");

  const ponderPrompt = [
    sharedPrefix,
    "---",
    "你是日麻预思考引擎。输入为我方13张待摸手牌，按以上Skill与风格输出一行合法JSON预案（禁Markdown）：",
    '{"act":"d","tile":"默认切牌","category":"牌效|防守弃和","q":["孤张1","孤张2"],"sq":["立直现物1"],"onDraw":{"关键进张":"切牌或r:切牌"}}',
    "有他家立直时优先填`sq`（手牌100%现物）；无立直填2-3张待清理孤张到`q`。",
  ].join("\n");

  const fullPrompt = [
    sharedPrefix,
    "---",
    "你是日麻实战教练。输入为本巡精简牌谱（含客观向听/进张/安全度参考），严格输出一行合法JSON（禁止Markdown代码块）：",
    '{"act":"d|r|p|c|k|t|ron|s","tile":"7z","category":"牌效|打点|立直/默听|副露判断|防守弃和|场况顺位","why":"1句精炼牌理原因","effect":"1句下一步计划(等什么牌/怎么走)","q":["9p","8s"],"sq":["2m","4m"]}',
    "点评铁律：`why`只讲麻将原因（禁提模型名、Mortal或自动跳过等词）；`effect`只讲下一步计划与具体等待牌；无立直切牌附`q`，立直弃和附`sq`。",
  ].join("\n");

  const contextFingerprint = createHash("sha1")
    .update(sharedPrefix)
    .digest("hex")
    .slice(0, 12);

  return {
    availableSkills: availableSkills.map(({ id, name, description, chars }) => ({
      id,
      name,
      description,
      chars,
    })),
    loadedSkills: selectedSkills.map(({ id, name, chars }) => ({ id, name, chars })),
    playstyle: styleObj.id,
    playstyleLabel: styleObj.label,
    customInstructions: customClean,
    sharedPrefix,
    fastActionPrompt,
    coachPrompt,
    ponderPrompt,
    fullPrompt,
    promptChars: fastActionPrompt.length,
    contextFingerprint,
  };
}
