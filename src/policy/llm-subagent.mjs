/**
 * Dedicated Mahjong-playing LLM Sub-Agent configuration & prompt builder.
 *
 * Keeps the main development session clean and fast by running LLM gameplay
 * in an isolated short-context sub-agent fed only compact WebSocket JSON
 * (`agentBrief`), defaulting to `gemini-4-neon` with `low` reasoning effort
 * and `default` context tier while supporting other Copilot models.
 */

export const SUPPORTED_LLM_MODELS = [
  { id: "gemini-4-neon", label: "Gemini 4 Neon（默认）", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "gpt-6-sol", label: "GPT-6 Sol（支持 none 无思考极速）", efforts: ["none", "low", "medium", "high", "xhigh", "max"] },
  { id: "mai-code-2-flash", label: "MAI Code 2 Flash（极速）", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "gpt-5.3-codex", label: "GPT-5.3 Codex", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "grok-4.7", label: "Grok 4.7", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "auto", label: "Auto（自动路由）", efforts: ["low", "medium", "high"] },
];

export const DEFAULT_LLM_CONFIG = {
  model: "gemini-4-neon",
  reasoningEffort: "low",
  contextTier: "default",
  includeLocalRef: true,
  includeMortalRef: false,
  autoSkipObviousCalls: true,
  autoFastTsumogiri: true,
  autoEarlyHonors: true,
  ponderEnabled: true,
  asyncPonder: false,
  compactTextBrief: true,
  splitCommentary: true,
  maxTurnsPerSubagent: 5,
  conciseOutput: true,
  maxLlmWaitMs: 8000,
  playstyle: "balanced",
  enabledSkills: null,
  customInstructions: "",
  autoPreload: true,
  directApi: {
    enabled: false,
    provider: "openai",
    baseUrl: "",
    model: "",
    apiKey: "",
    thinkingBudget: 0,
    timeoutMs: 15000,
  },
};

const MODEL_MAP = new Map(SUPPORTED_LLM_MODELS.map((m) => [m.id, m]));
const VALID_CONTEXT_TIERS = new Set(["default", "long_context"]);

export function normalizeLlmConfig(patch = {}, current = DEFAULT_LLM_CONFIG) {
  const base = { ...DEFAULT_LLM_CONFIG, ...(current || {}) };
  const model =
    typeof patch.model === "string" && patch.model.trim()
      ? patch.model.trim()
      : base.model;

  const modelMeta = MODEL_MAP.get(model);
  const allowedEfforts = modelMeta ? modelMeta.efforts : ["low", "medium", "high", "xhigh"];
  let reasoningEffort =
    typeof patch.reasoningEffort === "string" && patch.reasoningEffort.trim()
      ? patch.reasoningEffort.trim()
      : base.reasoningEffort;
  if (!allowedEfforts.includes(reasoningEffort)) {
    reasoningEffort = allowedEfforts.includes("low") ? "low" : allowedEfforts[0];
  }

  const contextTier =
    typeof patch.contextTier === "string" && VALID_CONTEXT_TIERS.has(patch.contextTier)
      ? patch.contextTier
      : base.contextTier;

  const baseDirect = { ...DEFAULT_LLM_CONFIG.directApi, ...(base.directApi || {}) };
  const patchDirect = patch.directApi && typeof patch.directApi === "object" ? patch.directApi : {};
  const directApi = {
    enabled: typeof patchDirect.enabled === "boolean" ? patchDirect.enabled : Boolean(baseDirect.enabled),
    provider:
      patchDirect.provider === "gemini" || patchDirect.provider === "openai"
        ? patchDirect.provider
        : baseDirect.provider === "openai"
          ? "openai"
          : "gemini",
    baseUrl:
      typeof patchDirect.baseUrl === "string" ? patchDirect.baseUrl.trim() : String(baseDirect.baseUrl || ""),
    model: typeof patchDirect.model === "string" ? patchDirect.model.trim() : String(baseDirect.model || ""),
    apiKey:
      typeof patchDirect.apiKey === "string" ? patchDirect.apiKey.trim() : String(baseDirect.apiKey || ""),
    thinkingBudget: Number.isFinite(Number(patchDirect.thinkingBudget))
      ? Number(patchDirect.thinkingBudget)
      : Number(baseDirect.thinkingBudget ?? 0),
    timeoutMs: Number.isFinite(Number(patchDirect.timeoutMs))
      ? Math.min(30_000, Math.max(2000, Number(patchDirect.timeoutMs)))
      : Number(baseDirect.timeoutMs || 15000),
  };

  return {
    model,
    reasoningEffort,
    contextTier,
    includeLocalRef:
      typeof patch.includeLocalRef === "boolean" ? patch.includeLocalRef : Boolean(base.includeLocalRef),
    includeMortalRef:
      typeof patch.includeMortalRef === "boolean" ? patch.includeMortalRef : Boolean(base.includeMortalRef),
    autoSkipObviousCalls:
      typeof patch.autoSkipObviousCalls === "boolean"
        ? patch.autoSkipObviousCalls
        : base.autoSkipObviousCalls !== false,
    autoFastTsumogiri:
      typeof patch.autoFastTsumogiri === "boolean"
        ? patch.autoFastTsumogiri
        : base.autoFastTsumogiri !== false,
    autoEarlyHonors:
      typeof patch.autoEarlyHonors === "boolean"
        ? patch.autoEarlyHonors
        : base.autoEarlyHonors !== false,
    ponderEnabled:
      typeof patch.ponderEnabled === "boolean" ? patch.ponderEnabled : base.ponderEnabled !== false,
    asyncPonder:
      typeof patch.asyncPonder === "boolean"
        ? patch.asyncPonder
        : reasoningEffort === "none" || model === "mai-code-2-flash",
    compactTextBrief:
      typeof patch.compactTextBrief === "boolean"
        ? patch.compactTextBrief
        : base.compactTextBrief !== false,
    splitCommentary:
      typeof patch.splitCommentary === "boolean" ? patch.splitCommentary : base.splitCommentary !== false,
    maxTurnsPerSubagent:
      patch.maxTurnsPerSubagent !== undefined && Number.isFinite(Number(patch.maxTurnsPerSubagent))
        ? Math.max(0, Math.min(30, Math.round(Number(patch.maxTurnsPerSubagent))))
        : Number(base.maxTurnsPerSubagent ?? 5),
    conciseOutput:
      typeof patch.conciseOutput === "boolean" ? patch.conciseOutput : base.conciseOutput !== false,
    maxLlmWaitMs:
      patch.maxLlmWaitMs !== undefined && Number.isFinite(Number(patch.maxLlmWaitMs))
        ? Number(patch.maxLlmWaitMs) <= 0
          ? 0
          : Math.min(30_000, Math.max(2500, Math.round(Number(patch.maxLlmWaitMs))))
        : Number(base.maxLlmWaitMs ?? 8000),
    playstyle:
      typeof patch.playstyle === "string" && ["balanced", "big-hand", "max-score", "defensive"].includes(patch.playstyle)
        ? patch.playstyle
        : typeof base.playstyle === "string" && ["balanced", "big-hand", "max-score", "defensive"].includes(base.playstyle)
          ? base.playstyle
          : "balanced",
    enabledSkills:
      patch.enabledSkills === null
        ? null
        : Array.isArray(patch.enabledSkills)
          ? [...new Set(patch.enabledSkills.map((s) => String(s || "").trim()).filter(Boolean))]
          : Array.isArray(base.enabledSkills)
            ? [...base.enabledSkills]
            : null,
    customInstructions:
      typeof patch.customInstructions === "string"
        ? patch.customInstructions.replace(/\r\n/g, "\n").trim().slice(0, 400)
        : typeof base.customInstructions === "string"
          ? base.customInstructions
          : "",
    autoPreload:
      typeof patch.autoPreload === "boolean" ? patch.autoPreload : base.autoPreload !== false,
    directApi,
  };
}

/**
 * Compact inlined Riichi Mahjong tactical rubric (mirrors `.github/skills/riichi-mahjong-coach/SKILL.md`)
 * so the real-time Sub-Agent starts at Turn 0 with zero file-read cold start.
 */
const INLINED_MAHJONG_RUBRIC = [
  "【内置立直麻将牌理精华】",
  "• 牌效五块理论：4面子+1雀头；搭子不足留3–7中张与宝牌周边、先切客风/19；搭子溢出拆边张/嵌张，保护两面、暗刻与宝牌复合形，1向听防振听。",
  "• 打点与副露：门清立直优先，无明确役种绝不副露；役牌/食断+宝牌≥2/混一色且能提速至1向听或听牌时果断鸣牌。",
  "• 立直vs默听：好形两面/多面先制果断立直；满贯愚形或尾巡对抗立直且领先时考虑默听保弹性。",
  "• 防守弃和梯队：现物/立直后通过牌(100%) > 4枚绝壁 > 死字/客风 > 筋牌(19>28>37) > 早巡外侧；他家副露且牌河某花色0现时防该花色染手生张。",
  "• 记号与宝牌红线：严格区分赤五(0m/0p/0s)与普通五(5m/5p/5s)，字牌1z–7z=东南西北白发中；牌局 JSON 中 `doraTiles` 才是真正宝牌，`doraIndicators` 仅为指示牌（切勿把指示牌误当宝牌！）。",
].join("\n");

/**
 * Builds the exact Copilot Sub-Agent (`task`) specification for a clean,
 * pre-warmable, 1-call-per-turn pure-JSON Mahjong player sub-agent.
 */
export function buildLlmSubagentSpec({
  instanceId = "majsoul-console-1",
  matchId = "default",
  llmConfig = DEFAULT_LLM_CONFIG,
  maxTurns = 30,
  agentId = "main-1",
  maxLiveTurns = null,
  roundGoal = "四人立直麻将一局（25000点一位目标），兼顾牌效、高打点与立直/副露防守",
} = {}) {
  const cfg = normalizeLlmConfig(llmConfig);
  const relayCap =
    maxLiveTurns !== null ? Number(maxLiveTurns) : Number(cfg.maxTurnsPerSubagent ?? 5);
  const refRules = [];
  if (cfg.includeLocalRef) refRules.push("参考 `推:` 本地进张/打点/安全度");
  else refRules.push("独立阅读手牌与牌河作答");
  if (cfg.includeMortalRef) refRules.push("参考 `Mortal:` 推荐");

  const splitMode = cfg.splitCommentary !== false;
  const actionRule = splitMode
    ? [
        `   - **只需极简 1 次调用** \`majsoul_turn({ instanceId: "${instanceId}", agentId: "${agentId}",${relayCap > 0 ? ` maxLiveTurns: ${relayCap},` : ""} act: "d", tile: "3z", q: ["9p","8s"] })\`：`,
        "     - `act`: `d`(切) | `r`(立直) | `p`(碰) | `c`(吃) | `k`(杠) | `t`(自摸) | `ron`(荣和) | `s`(跳过)；",
        "     - **免传 `tileIndex` / `isTsumoTile` / `why` / `effect`**（服务端自动反查槽位并秒级生成 HUD 解说，切勿数下标或写长文，把输出压到 <18 token！）；",
        "     - 无立直早中盘切牌时附 `q: [\"孤张1\",\"孤张2\"]`；**喊碰/吃时务必附 `q: [\"鸣牌后切牌\"]` 实现鸣牌后 0ms 秒切**；面对立直弃和时附 `sq: [\"现物1\",\"现物2\"]`。",
      ]
    : [
        `   - **只需 1 次调用** \`majsoul_turn({ instanceId: "${instanceId}", agentId: "${agentId}",${relayCap > 0 ? ` maxLiveTurns: ${relayCap},` : ""} act: "d", tile: "3z", category: "牌效", why: "...", effect: "...", q: ["9p","8s"] })\`（免传下标，\`why\`/\`effect\` 各 8–15 字）。`,
      ];

  const prompt = [
    `你是雀魂极速主脑 Sub-Agent（matchId="${matchId}"，agentId="${agentId}"）。目标：${roundGoal}。`,
    "零截图纯牌谱极速模式：禁读文件、禁截屏、禁 PowerShell，极简思考直出动作！",
    "",
    INLINED_MAHJONG_RUBRIC,
    "",
    "【单轮极速循环】",
    `1. 预热：若未展开 \`majsoul_turn\` 先调一次 \`tool_search_tool({ query: "majsoul_turn" })\`；立刻调 \`majsoul_turn({ instanceId: "${instanceId}", agentId: "${agentId}", timeoutMs: 55000 })\` 挂起等发牌。`,
    "2. 收到紧凑牌谱（如 `S42 东1 南家 余58 宝:6s(指5s) 2向 | 手:... 摸:... | 推:...`）：",
    "   - 若以 `END ` 开头（含 `roundEnded=true` / `handoff=true` / `paused=true` / `timeout=true`），立刻停止并输出 2 句精炼摘要；",
    `   - 否则结合牌谱决策（${refRules.join("；")}，仅当 \`可:\` 包含对应项才用 r/p/c/k/t/ron/s）；`,
    ...actionRule,
    `3. 最多 ${maxTurns} 次调用。立刻发起第一次 majsoul_turn 预热！`,
  ].join("\n");

  const spec = {
    agent_type: "general-purpose",
    name: `ms-${agentId}-${matchId}`.slice(0, 32),
    description: `Majsoul main (${cfg.model})`,
    model: cfg.model,
    context_tier: cfg.contextTier,
    prompt,
  };
  if (cfg.model !== "auto" && cfg.reasoningEffort) {
    spec.reasoning_effort = cfg.reasoningEffort;
  }
  return spec;
}

/**
 * Builds the dedicated non-blocking background Ponder Sub-Agent specification (Optimization D).
 * Runs exclusively during opponent turns (`role: "ponder"`) and NEVER blocks the main player agent.
 */
export function buildPonderWorkerSpec({
  instanceId = "majsoul-console-1",
  matchId = "default",
  llmConfig = DEFAULT_LLM_CONFIG,
  maxTurns = 24,
} = {}) {
  const cfg = normalizeLlmConfig(llmConfig);
  const prompt = [
    `你是雀魂非阻塞预思考副脑 Sub-Agent（matchId="${matchId}"，role="ponder"）。`,
    "你只在对手出牌的 4 秒空窗期后台预判下巡摸牌方案，绝不阻塞主脑。禁读文件、禁 PowerShell。",
    "",
    INLINED_MAHJONG_RUBRIC,
    "",
    "【非阻塞预思考循环】",
    `1. 预热：若未展开 \`majsoul_turn\` 先调一次 \`tool_search_tool({ query: "majsoul_turn" })\`；立刻调 \`majsoul_turn({ instanceId: "${instanceId}", role: "ponder", timeoutMs: 60000 })\` 挂起等待 13 张待摸牌窗口。`,
    "2. 收到 `END ...` 时立即停止并简短回报；",
    "3. 收到 `PONDER S... | 13张:... | 参考默认:... 分支:...` 时，极速输出 1 次调用：",
    `   \`majsoul_turn({ instanceId: "${instanceId}", role: "ponder", act: "ponder", defaultDiscard: "<孤张或tsumogiri>", q: ["孤张1","孤张2"], onDraw: {"<关键进张>":"<切牌>"}, timeoutMs: 60000 })\``,
    "   （立直弃和时传 `sq: [\"现物1\",\"现物2\"]`；无需写 why/effect，思考极简越快越好！）",
    `4. 最多 ${maxTurns} 轮。立刻发起第一次 role="ponder" 预热！`,
  ].join("\n");

  const spec = {
    agent_type: "general-purpose",
    name: `ms-ponder-${matchId}`.slice(0, 32),
    description: `Majsoul ponder (${cfg.model})`,
    model: cfg.model,
    context_tier: cfg.contextTier,
    prompt,
  };
  if (cfg.model !== "auto" && cfg.reasoningEffort) {
    spec.reasoning_effort = cfg.reasoningEffort;
  }
  return spec;
}
