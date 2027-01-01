/**
 * Direct stateless lightweight LLM API client for Mahjong Soul (Optimization ①).
 *
 * Bypasses the heavy coding-agent Sub-Agent prompt, tool schemas, and multi-turn
 * history accumulation by sending a single <600-token stateless JSON request directly
 * to:
 *   - Google Gemini REST API (`provider: "gemini"`, supports `thinkingBudget: 0`), or
 *   - Any OpenAI-compatible `/chat/completions` endpoint (`provider: "openai"`, e.g.
 *     OpenAI, OpenRouter, DeepSeek, Groq, or local Ollama/vLLM/LM Studio).
 *
 * Security: API keys are read from environment variables or kept in memory only —
 * never persisted to durable match JSON files on disk.
 */

import { parseSingleTile } from "../mahjong/tiles.mjs";

const RIICHI_COACH_RUBRIC = [
  "【立直麻将实战牌理】",
  "• 五块理论(4面子+1雀头)：搭子不足留3-7中张与宝牌周边、先切孤张客风/19；搭子溢出拆边张/嵌张，保护两面、暗刻与宝牌复合形，1向听防振听。",
  "• 副露与打点：门清立直优先，无明确役种不鸣牌；役牌/食断+宝牌≥2/混一色且能提速至1向听或听牌时果断鸣牌。",
  "• 立直vs默听：先制两面/多面果断立直；满贯愚形或尾巡对抗立直且领先时考虑默听保弹性。",
  "• 防守梯队：现物(安100) > 4枚绝壁 > 死字/客风 > 筋牌(19>28>37) > 早巡外侧；他家副露且牌河某花色0现时防该花色染手生张。",
  "• 记号红线：`宝:`后是真宝牌，`(指...)`仅是指示牌；严格区分赤五(0m/0p/0s)与普通五(5m/5p/5s)；仅当`可:`含对应项才输出r/p/c/k/t/ron/s。",
].join("\n");

export const DIRECT_LLM_SYSTEM_PROMPT = [
  "你是日麻实战教练。输入为本巡精简牌谱（含客观向听/进张/安全度参考），严格输出一行合法JSON（禁止Markdown代码块）：",
  '{"act":"d|r|p|c|k|t|ron|s","tile":"7z","category":"牌效|打点|立直/默听|副露判断|防守弃和|场况顺位","why":"1句精炼牌理原因","effect":"1句下一步计划(等什么牌/怎么走)","q":["9p","8s"],"sq":["2m","4m"]}',
  RIICHI_COACH_RUBRIC,
  "点评铁律：`why`只讲麻将原因（禁提模型名、Mortal或自动跳过等词）；`effect`只讲下一步计划与具体等待牌；无立直切牌附`q`，立直弃和附`sq`。",
].join("\n");

/**
 * Ultra-fast hot-path prompt (~18 output tokens, ~1.5s) for split-action mode (#3).
 * Skips prose generation on the critical path; async coach fills rich Chinese commentary in parallel!
 */
export const DIRECT_FAST_ACTION_PROMPT = [
  "你是日麻极速决策引擎。只输出一行极简JSON动作（禁Markdown、禁why/effect长文）：",
  '{"act":"d|r|p|c|k|t|ron|s","tile":"7z","q":["9p","8s"],"sq":["2m","4m"]}',
  RIICHI_COACH_RUBRIC,
  "无立直早中盘切牌附2-3张孤张到`q`；碰/吃时务必附`q:[\"鸣牌后切牌\"]`实现0ms秒切；立直弃和附手牌100%现物到`sq`。",
].join("\n");

/**
 * Non-blocking background coach prompt (#3): writes concrete 1-sentence reason + 1-sentence next-step plan.
 */
export const DIRECT_COACH_COMMENTARY_PROMPT = [
  "你是日麻职业教练。根据本巡牌谱与已执行的动作，输出一行合法JSON（禁Markdown）：",
  '{"category":"牌效|打点|立直/默听|副露判断|防守弃和|场况顺位","why":"1句精炼麻将原因(紧扣手牌/宝牌/安全度)","effect":"1句下一步计划(具体等哪几张牌/朝什么役走/怎么防守)"}',
  "记号红线：`宝:`后才是真宝牌，`(指...)`仅是指示牌（严禁把指示牌误称为宝牌）；0m/0p/0s为赤五。",
  "铁律：绝对禁止出现任何模型名、Mortal、AI、自动跳过、兜底、等待时间等程序词；只讲纯麻将干货，各1句精炼中文。",
].join("\n");

/**
 * Round-end review summary prompt (#4).
 */
export const DIRECT_ROUND_SUMMARY_PROMPT = [
  "你是日麻复盘教练。根据本局逐巡记录，用3句极简中文输出本局复盘总结（路线演进、关键转折或有分歧巡点评、下次可改进点），禁止出现模型名或程序术语，直接输出纯文本。",
].join("\n");

const ALLOWED_ACTIONS = new Set(["discard", "riichi", "pon", "chi", "kan", "tsumo", "ron", "skip"]);
const SHORT_ACT = { d: "discard", r: "riichi", p: "pon", c: "chi", k: "kan", t: "tsumo", s: "skip", ron: "ron" };
// Cache models whose API rejects reasoning.effort="none" so we clamp to "low" with zero retry overhead
const NO_NONE_EFFORT_MODELS = new Set(["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "gemini-4-neon", "mai-code-2-flash"]);

export function sanitizeDirectApiForDisk(directApi = {}) {
  if (!directApi || typeof directApi !== "object") return undefined;
  return {
    enabled: Boolean(directApi.enabled),
    provider: directApi.provider === "gemini" ? "gemini" : "openai",
    baseUrl: typeof directApi.baseUrl === "string" ? directApi.baseUrl.trim() : "",
    model: typeof directApi.model === "string" ? directApi.model.trim() : "",
    thinkingBudget: Number.isFinite(Number(directApi.thinkingBudget)) ? Number(directApi.thinkingBudget) : 0,
    timeoutMs: Number.isFinite(Number(directApi.timeoutMs)) ? Number(directApi.timeoutMs) : 15000,
    // Intentionally omit apiKey so secrets are never written to disk!
  };
}

export function resolveDirectApiConfig(directApi = {}, env = process.env) {
  const provider =
    directApi?.provider === "gemini" || env.MAJSOUL_LLM_PROVIDER === "gemini"
      ? "gemini"
      : directApi?.provider === "openai" || env.MAJSOUL_LLM_PROVIDER === "openai"
        ? "openai"
        : env.GEMINI_API_KEY && !env.MAJSOUL_LLM_API_URL
          ? "gemini"
          : "openai";

  const baseUrl =
    (typeof directApi?.baseUrl === "string" && directApi.baseUrl.trim()) ||
    (env.MAJSOUL_LLM_API_URL || "").trim() ||
    (provider === "gemini"
      ? "https://generativelanguage.googleapis.com/v1beta"
      : env.OLLAMA_HOST
        ? `${env.OLLAMA_HOST.replace(/\/$/, "")}/v1`
        : "https://api.openai.com/v1");

  const apiKey =
    (typeof directApi?.apiKey === "string" && directApi.apiKey.trim()) ||
    (env.MAJSOUL_LLM_API_KEY || "").trim() ||
    (provider === "gemini"
      ? (env.GEMINI_API_KEY || env.GOOGLE_API_KEY || "").trim()
      : (env.OPENAI_API_KEY || "").trim());

  const model =
    (typeof directApi?.model === "string" && directApi.model.trim()) ||
    (env.MAJSOUL_LLM_MODEL || "").trim() ||
    (provider === "gemini" ? "gemini-2.5-flash" : "gpt-4.1-mini");

  const isLocalEndpoint = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(baseUrl);
  const enabled = Boolean(directApi?.enabled || env.MAJSOUL_DIRECT_LLM === "1");
  const ready = enabled && Boolean(model) && (Boolean(apiKey) || isLocalEndpoint);

  return {
    enabled,
    ready,
    provider,
    baseUrl: baseUrl.replace(/\/$/, ""),
    apiKey,
    model,
    isLocalEndpoint,
    reasoningEffort:
      typeof directApi?.reasoningEffort === "string" && directApi.reasoningEffort.trim()
        ? directApi.reasoningEffort.trim()
        : (env.MAJSOUL_LLM_REASONING_EFFORT || "").trim() || "",
    thinkingBudget: Number.isFinite(Number(directApi?.thinkingBudget)) ? Number(directApi.thinkingBudget) : 0,
    timeoutMs: Math.min(30_000, Math.max(2000, Number(directApi?.timeoutMs) || 20_000)),
  };
}

function extractJsonObject(text) {
  if (!text || typeof text !== "string") throw new Error("Direct LLM returned empty response");
  const trimmed = text.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw new Error("Direct LLM response does not contain a JSON object");
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

/**
 * Validates and resolves a raw Direct LLM JSON response against the live turn brief,
 * auto-filling exact `tileIndex` and `isTsumoTile` so the model never needs to count indices.
 */
export function parseDirectLlmDecision(rawText, brief) {
  const parsed = typeof rawText === "string" ? extractJsonObject(rawText) : rawText;
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Direct LLM decision must be a JSON object");
  }

  const rawAct = typeof (parsed.actionType ?? parsed.act) === "string" ? String(parsed.actionType ?? parsed.act).trim().toLowerCase() : "";
  let actionType = SHORT_ACT[rawAct] || rawAct;
  if (!ALLOWED_ACTIONS.has(actionType)) {
    throw new Error(`Direct LLM returned invalid actionType "${actionType}"`);
  }

  const avail = Array.isArray(brief?.avail) ? brief.avail : [];
  if (["riichi", "pon", "chi", "kan", "tsumo", "ron", "skip"].includes(actionType) && !avail.includes(actionType)) {
    if (actionType === "riichi" && brief?.phase === "discard") {
      actionType = "discard";
    } else {
      throw new Error(`Direct LLM chose unavailable action "${actionType}"`);
    }
  }

  let tile = null;
  let tileIndex;
  let isTsumoTile = false;

  if (actionType === "discard" || actionType === "riichi") {
    const rawTile = typeof parsed.tile === "string" ? parsed.tile.trim() : "";
    if (!rawTile) throw new Error(`Direct LLM "${actionType}" missing tile`);
    const code = rawTile.toLowerCase() === "tsumogiri" && brief?.tsumo ? brief.tsumo : parseSingleTile(rawTile).code;
    const hand = Array.isArray(brief?.hand) ? brief.hand : [];
    const tsumoCode = brief?.tsumo || null;

    if (parsed.isTsumoTile === true && tsumoCode === code) {
      tile = code;
      tileIndex = hand.length;
      isTsumoTile = true;
    } else {
      const idx = hand.indexOf(code);
      if (idx >= 0) {
        tile = code;
        tileIndex = idx;
        isTsumoTile = false;
      } else if (tsumoCode === code) {
        tile = code;
        tileIndex = hand.length;
        isTsumoTile = true;
      } else {
        throw new Error(`Direct LLM tile "${code}" is not in current hand/tsumo`);
      }
    }
  }

  const rawNextPlan =
    parsed.nextPlan && typeof parsed.nextPlan === "object"
      ? parsed.nextPlan
      : Array.isArray(parsed.q) || Array.isArray(parsed.sq) || (parsed.onDraw && typeof parsed.onDraw === "object")
        ? {
            ...(Array.isArray(parsed.q) ? { discardQueue: parsed.q } : {}),
            ...(Array.isArray(parsed.sq) ? { safeQueue: parsed.sq } : {}),
            ...(parsed.onDraw && typeof parsed.onDraw === "object" ? { onDraw: parsed.onDraw } : {}),
            ...(typeof parsed.defaultDiscard === "string" ? { defaultDiscard: parsed.defaultDiscard } : {}),
          }
        : null;

  return {
    actionType,
    tile,
    tileIndex,
    isTsumoTile,
    category: typeof parsed.category === "string" && parsed.category.trim() ? parsed.category.trim() : "牌效",
    why: typeof parsed.why === "string" ? parsed.why.trim() : "",
    effect: typeof (parsed.effect ?? parsed.next) === "string" ? String(parsed.effect ?? parsed.next).trim() : "",
    nextPlan: rawNextPlan,
  };
}

function effectiveEffortForModel(model, effort) {
  if (!effort) return "";
  if (effort === "none" && NO_NONE_EFFORT_MODELS.has(String(model || "").toLowerCase())) {
    return "low";
  }
  return effort;
}

export function buildDirectLlmRequest(brief, cfg, { useResponsesApi = false, promptText = null, systemPrompt = DIRECT_LLM_SYSTEM_PROMPT } = {}) {
  const userContent = typeof promptText === "string" && promptText.trim() ? promptText : JSON.stringify(brief);
  if (cfg.provider === "gemini") {
    const url = `${cfg.baseUrl}/models/${encodeURIComponent(cfg.model)}:generateContent`;
    const headers = { "Content-Type": "application/json" };
    if (cfg.apiKey) headers["x-goog-api-key"] = cfg.apiKey;
    const generationConfig = {
      responseMimeType: "application/json",
      temperature: 0.2,
      maxOutputTokens: 256,
    };
    if (Number.isInteger(cfg.thinkingBudget) && cfg.thinkingBudget >= 0) {
      generationConfig.thinkingConfig = { thinkingBudget: cfg.thinkingBudget };
    }
    return {
      url,
      headers,
      apiKind: "gemini",
      body: {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userContent }] }],
        generationConfig,
      },
    };
  }

  const eff = effectiveEffortForModel(cfg.model, cfg.reasoningEffort);
  const headers = { "Content-Type": "application/json" };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  // OpenAI Responses API (/v1/responses — required by gpt-6.1-sol / gpt-6-sol / modern gateways)
  if (useResponsesApi) {
    const payload = {
      model: cfg.model,
      instructions: systemPrompt,
      input: userContent,
    };
    if (eff) payload.reasoning = { effort: eff };
    return {
      url: `${cfg.baseUrl}/responses`,
      headers,
      apiKind: "responses",
      body: payload,
    };
  }

  // OpenAI Chat Completions API (/v1/chat/completions — Ollama, vLLM, legacy OpenAI gateways)
  const payload = {
    model: cfg.model,
    temperature: 0.2,
    max_tokens: 1536,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent },
    ],
  };
  if (eff) payload.reasoning_effort = eff;
  return {
    url: `${cfg.baseUrl}/chat/completions`,
    headers,
    apiKind: "chat",
    body: payload,
  };
}

function extractTextFromApiResponse(data, apiKind) {
  if (apiKind === "gemini") {
    return (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
  }
  if (apiKind === "responses") {
    if (typeof data?.output_text === "string" && data.output_text) return data.output_text;
    return (data?.output || [])
      .flatMap((o) => (Array.isArray(o?.content) ? o.content.map((c) => c?.text || "") : []))
      .join("");
  }
  return data?.choices?.[0]?.message?.content || "";
}

/**
 * Performs a stateless direct LLM text/JSON completion (used by async coaching & round summary).
 */
export async function callDirectRawText(
  promptText,
  directApiConfig,
  { fetchImpl = fetch, env = process.env, systemPrompt = DIRECT_COACH_COMMENTARY_PROMPT } = {}
) {
  const cfg = resolveDirectApiConfig(directApiConfig, env);
  if (!cfg.ready) {
    throw new Error("Direct LLM API is not enabled or missing API key/model");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const startedAt = performance.now();

  const sendOnce = async (useResponsesApi, overrideCfg = cfg) => {
    const reqSpec = buildDirectLlmRequest({}, overrideCfg, { useResponsesApi, promptText, systemPrompt });
    const res = await fetchImpl(reqSpec.url, {
      method: "POST",
      headers: reqSpec.headers,
      body: JSON.stringify(reqSpec.body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { res, data, apiKind: reqSpec.apiKind };
  };

  try {
    let attempt = await sendOnce(cfg.provider === "openai");
    if (
      !attempt.res.ok &&
      attempt.res.status === 400 &&
      /none.*not supported|invalid_reasoning_effort/i.test(String(attempt.data?.error?.message || ""))
    ) {
      NO_NONE_EFFORT_MODELS.add(String(cfg.model || "").toLowerCase());
      attempt = await sendOnce(cfg.provider === "openai", { ...cfg, reasoningEffort: "low" });
    }
    if (
      cfg.provider === "openai" &&
      !attempt.res.ok &&
      (attempt.res.status === 404 ||
        attempt.res.status === 405 ||
        /not accessible via.*responses|unknown.*responses/i.test(String(attempt.data?.error?.message || "")))
    ) {
      attempt = await sendOnce(false);
    }
    if (!attempt.res.ok) {
      const msg = attempt.data?.error?.message || attempt.data?.message || `HTTP ${attempt.res.status}`;
      throw new Error(`Direct LLM request failed: ${msg}`);
    }
    const text = extractTextFromApiResponse(attempt.data, attempt.apiKind);
    const cachedTokens =
      attempt.data?.usage?.input_tokens_details?.cached_tokens ??
      attempt.data?.usage?.prompt_tokens_details?.cached_tokens ??
      0;
    return {
      text: String(text || "").trim(),
      evalMs: Number((performance.now() - startedAt).toFixed(2)),
      apiKind: attempt.apiKind,
      model: cfg.model,
      effectiveEffort: effectiveEffortForModel(cfg.model, cfg.reasoningEffort),
      cachedTokens: Number(cachedTokens) || 0,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Preloads & warms up a newly selected model with the exact shared Skill + Playstyle +
 * Custom Rules System Prompt prefix so:
 *   1. TCP/TLS connection pool & gateway route are ready before Turn 1;
 *   2. `none`/`low` reasoning effort compatibility is auto-detected early;
 *   3. Upstream Prompt KV-Cache is primed with the Skill prefix to cut Turn-1 cold latency!
 */
export async function warmupDirectLlm(
  directApiConfig,
  { fetchImpl = fetch, env = process.env, systemPrompt = DIRECT_FAST_ACTION_PROMPT } = {}
) {
  const res = await callDirectRawText(
    'PRELOAD_ACK: 已加载以上日麻Skill与牌局配置，无需分析，仅回复 {"ok":1}',
    directApiConfig,
    { fetchImpl, env, systemPrompt }
  );
  return {
    ok: true,
    model: res.model,
    effectiveEffort: res.effectiveEffort,
    apiKind: res.apiKind,
    latencyMs: Math.round(res.evalMs),
    cachedTokens: res.cachedTokens,
    promptChars: String(systemPrompt || "").length,
  };
}

export function parseCoachCommentaryJson(rawText) {
  const parsed = extractJsonObject(rawText);
  return {
    category: typeof parsed.category === "string" && parsed.category.trim() ? parsed.category.trim() : "",
    why: typeof parsed.why === "string" ? parsed.why.trim() : "",
    effect: typeof (parsed.effect ?? parsed.next) === "string" ? String(parsed.effect ?? parsed.next).trim() : "",
  };
}

/**
 * Performs a single stateless direct LLM call and returns a validated decision + elapsed ms.
 * For OpenAI-compatible endpoints, tries `/responses` first and seamlessly falls back to
 * `/chat/completions` when a gateway only implements chat completions.
 */
export async function callDirectLlm(
  brief,
  directApiConfig,
  { fetchImpl = fetch, env = process.env, promptText = null, systemPrompt = DIRECT_LLM_SYSTEM_PROMPT } = {}
) {
  const cfg = resolveDirectApiConfig(directApiConfig, env);
  if (!cfg.ready) {
    throw new Error("Direct LLM API is not enabled or missing API key/model");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const startedAt = performance.now();

  const sendOnce = async (useResponsesApi, overrideCfg = cfg) => {
    const reqSpec = buildDirectLlmRequest(brief, overrideCfg, { useResponsesApi, promptText, systemPrompt });
    const res = await fetchImpl(reqSpec.url, {
      method: "POST",
      headers: reqSpec.headers,
      body: JSON.stringify(reqSpec.body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { res, data, apiKind: reqSpec.apiKind };
  };

  try {
    let attempt = await sendOnce(cfg.provider === "openai");

    // Auto-retry with effort="low" if a model rejects "none"
    if (
      !attempt.res.ok &&
      attempt.res.status === 400 &&
      /none.*not supported|invalid_reasoning_effort/i.test(String(attempt.data?.error?.message || ""))
    ) {
      NO_NONE_EFFORT_MODELS.add(String(cfg.model || "").toLowerCase());
      attempt = await sendOnce(cfg.provider === "openai", { ...cfg, reasoningEffort: "low" });
    }

    // Auto-fallback from /responses -> /chat/completions for gateways (e.g. Ollama) without /responses
    if (
      cfg.provider === "openai" &&
      !attempt.res.ok &&
      (attempt.res.status === 404 ||
        attempt.res.status === 405 ||
        /not accessible via.*responses|unknown.*responses/i.test(String(attempt.data?.error?.message || "")))
    ) {
      attempt = await sendOnce(false);
    }

    if (!attempt.res.ok) {
      const msg = attempt.data?.error?.message || attempt.data?.message || `HTTP ${attempt.res.status}`;
      throw new Error(`Direct LLM request failed: ${msg}`);
    }

    const rawText = extractTextFromApiResponse(attempt.data, attempt.apiKind);
    const decision = parseDirectLlmDecision(rawText, brief);
    const evalMs = Number((performance.now() - startedAt).toFixed(2));
    return { decision, evalMs, provider: cfg.provider, model: cfg.model, apiKind: attempt.apiKind };
  } finally {
    clearTimeout(timer);
  }
}
