import { setTimeout as delay } from "node:timers/promises";
import { protect, splitText, hasChinese, digest, MemoryCache } from "./text.mjs";
import { systemPromptFor, rememberTerms, checkTranslation, RETRY_HINTS } from "./translation-rules.mjs";

const PLACEHOLDER_REGEX = /__BP_[a-f0-9]+_\d+__/g;

function needsTranslation(text, direction) {
  return direction === "en" ? hasChinese(text) : /[a-zA-Z]{2}/.test(text);
}

function validateChunkTranslation(chunk, translated, direction, numericTokens) {
  const sourceTokens = chunk.match(PLACEHOLDER_REGEX) ?? [];
  const resultTokens = translated.match(PLACEHOLDER_REGEX) ?? [];
  const actual = new Set(resultTokens);
  if (sourceTokens.length !== resultTokens.length || sourceTokens.some((token) => !actual.has(token))) {
    throw new Error("BILINGUAL_PLACEHOLDER_MISMATCH");
  }
  const numbers = (tokens) => tokens.filter((token) => numericTokens.has(token)).join(",");
  if (numbers(sourceTokens) !== numbers(resultTokens)) throw new Error("BILINGUAL_NUMBER_MISMATCH");
  const natural = translated.replace(PLACEHOLDER_REGEX, " ");
  const sourceNatural = chunk.replace(PLACEHOLDER_REGEX, " ");
  if (natural.includes("__BP_")) throw new Error("BILINGUAL_PLACEHOLDER_MISMATCH");
  if ((direction === "en" && (hasChinese(natural) || !/[a-zA-Z]/.test(natural)))
    || (direction === "zh" && /[a-zA-Z]{2}/.test(sourceNatural) && !hasChinese(natural))) {
    throw new Error("BILINGUAL_UNTRANSLATED_TEXT");
  }
  checkTranslation(chunk, translated, direction, sourceNatural, natural);
  return natural;
}

export async function readLimited(response, limit, signal) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let result = "";
  let size = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("BILINGUAL_BODY_TOO_LARGE");
      result += decoder.decode(value, { stream: true });
    }
    return result + decoder.decode();
  } finally {
    signal?.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createTranslator(config, getKey, fetcher = fetch, report = () => {}) {
  const cache = new MemoryCache(config.cacheTTL, config.cacheEntries);
  const sessionTerms = new MemoryCache(config.cacheTTL, config.cacheEntries);
  let active = 0;
  const waiters = [];
  async function acquire(signal) {
    signal.throwIfAborted();
    if (active < config.translator.concurrency) { active++; return; }
    if (waiters.length >= 100) throw new Error("BILINGUAL_TRANSLATOR_BUSY");
    await new Promise((resolve, reject) => {
      const item = { resolve: () => { signal.removeEventListener("abort", abort); resolve(); } };
      const abort = () => { waiters.splice(waiters.indexOf(item), 1); reject(signal.reason); };
      signal.addEventListener("abort", abort, { once: true });
      waiters.push(item);
    });
  }
  function release() {
    const item = waiters.shift();
    if (item) item.resolve();
    else active--;
  }

  async function translateChunk(chunk, direction, key, signal, prompt, numericTokens) {
    let correction = "";
    for (let attempt = 0; attempt <= config.translator.retries; attempt++) {
      signal.throwIfAborted();
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(config.translator.timeoutMs)]);
      const started = Date.now();
      try {
        report("translation_call");
        const response = await fetcher(`${config.translator.baseURL}/chat/completions`, {
          method: "POST",
          signal: timeout,
          redirect: "error",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: config.translator.model,
            temperature: config.translator.temperature,
            stream: false,
            ...(new URL(config.translator.baseURL).origin === "https://api.deepseek.com"
              && config.translator.model === "deepseek-flash" ? { thinking: { type: "disabled" } } : {}),
            messages: [
              { role: "system", content: prompt + correction },
              { role: "user", content: chunk },
            ],
          }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          const error = new Error(`BILINGUAL_TRANSLATOR_HTTP_${response.status}`);
          error.retryable = response.status === 429 || response.status >= 500;
          throw error;
        }
        const body = JSON.parse(await readLimited(response, 1024 * 1024, timeout));
        const translated = body.choices?.[0]?.message?.content;
        const promptTokens = Math.max(0, Number(body.usage?.prompt_tokens) || 0);
        const completionTokens = Math.max(0, Number(body.usage?.completion_tokens) || 0);
        report("translation_usage", {
          promptTokens,
          completionTokens,
          latencyMs: Date.now() - started,
          estimatedCost: (promptTokens * config.translator.prices.input + completionTokens * config.translator.prices.output) / 1e6,
        });
        if (typeof translated !== "string" || !translated.trim() || body.choices[0].finish_reason === "length") {
          throw new Error("BILINGUAL_INVALID_TRANSLATION");
        }
        const natural = validateChunkTranslation(chunk, translated, direction, numericTokens);
        report("translation_success");
        const text = (chunk.match(/^\s*/)?.[0] ?? "") + translated.trim() + (chunk.match(/\s*$/)?.[0] ?? "");
        return { text, natural };
      } catch (error) {
        report("translation_failure");
        signal.throwIfAborted();
        if (error.retryable === false || attempt === config.translator.retries) throw error;
        if (Object.hasOwn(RETRY_HINTS, error.message)) correction = "\nRetry: " + RETRY_HINTS[error.message];
        await delay(100 * 2 ** attempt, undefined, { signal });
      }
    }
    throw new Error("BILINGUAL_TRANSLATION_FAILED");
  }

  return async (text, direction, signal, session = "") => {
    signal.throwIfAborted();
    if (text.length > config.maxTextChars) throw new Error("BILINGUAL_TEXT_TOO_LARGE");
    if (/^\s*[\[{]/.test(text)) {
      try { JSON.parse(text); return text; } catch { /* Markdown or prose starting with a bracket. */ }
    }
    const protectedText = protect(text);
    if (!needsTranslation(protectedText.plain, direction)) return text;
    const cacheKey = digest(`${session}:${direction}:${text}`);
    const cached = session && cache.get(cacheKey);
    if (cached) { report("cache_hit"); return cached; }
    await acquire(signal);
    try {
      const key = await getKey();
      if (!key || !config.translator.model) throw new Error("BILINGUAL_TRANSLATOR_NOT_CONFIGURED");
      const outputs = [];
      const preferences = new Map(session ? sessionTerms.get(session) : undefined);
      for (const chunk of splitText(protectedText.masked, config.translator.chunkChars)) {
        const natural = chunk.replace(PLACEHOLDER_REGEX, " ");
        if (!needsTranslation(natural, direction)) {
          outputs.push(chunk);
          continue;
        }
        const prompt = systemPromptFor(direction, natural, preferences);
        const result = await translateChunk(chunk, direction, key, signal, prompt, protectedText.numericTokens);
        outputs.push(result.text);
        if (direction === "en") rememberTerms(preferences, result.natural, natural);
        else rememberTerms(preferences, natural, result.natural);
      }
      const translated = protectedText.restore(outputs.join(""));
      if (session) {
        cache.set(cacheKey, translated);
        if (preferences.size) {
          // Another request in this session may have learned a term while we were translating.
          const latest = sessionTerms.get(session) ?? new Map();
          for (const [term, value] of preferences) {
            if (!latest.has(term)) latest.set(term, value);
          }
          sessionTerms.set(session, latest);
        }
      }
      return translated;
    } finally { release(); }
  };
}
