import { setTimeout as delay } from "node:timers/promises";
import { protect, splitText, hasChinese, digest, MemoryCache } from "./text.mjs";
import { DRAFT, reviewPromptFor, systemPromptFor, isPlainReply, rememberTerms, checkTranslation, RETRY_HINTS } from "./translation-rules.mjs";
import { needsReview } from "./translation-constraints.mjs";
import { readFrames } from "./protocol.mjs";
import { translationCache } from "./translation-cache.mjs";

const PLACEHOLDER_REGEX = /__BP_[a-f0-9]+_\d+__/g;
const MAX_RESPONSE_BYTES = 1024 * 1024;

async function readTranslation(response, signal, stream) {
  if (!stream || !response.headers.get("content-type")?.includes("text/event-stream")) {
    const body = JSON.parse(await readLimited(response, MAX_RESPONSE_BYTES, signal));
    const choice = body.choices?.[0];
    return { translated: choice?.message?.content, finish: choice?.finish_reason, usage: body.usage };
  }

  let translated = "";
  let finish;
  let usage;
  for await (const frame of readFrames(response.body, signal, MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES)) {
    const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart()).join("\n").trim();
    if (!data) continue;
    if (data === "[DONE]") {
      if (finish !== "stop") throw new Error("BILINGUAL_INVALID_TRANSLATION");
      return { translated, finish, usage };
    }
    const event = JSON.parse(data);
    if (event.error || !Array.isArray(event.choices)) throw new Error("BILINGUAL_INVALID_TRANSLATION");
    usage = event.usage ?? usage;
    const choice = event.choices[0];
    if (!choice) continue; // Usage-only event.
    const delta = choice.delta?.content ?? "";
    if (finish || typeof delta !== "string") throw new Error("BILINGUAL_INVALID_TRANSLATION");
    finish = choice.finish_reason;
    translated += delta;
  }
  throw new Error("BILINGUAL_SSE_TRUNCATED");
}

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

function reviewedText(content, draft) {
  let review;
  try { review = JSON.parse(content); } catch { throw new Error("BILINGUAL_INVALID_REVIEW"); }
  const notes = Array.isArray(review?.review) ? review.review : [review?.review];
  if (!notes.length || !notes.every((note) => typeof note === "string" && note.trim())
    || typeof review.final !== "string" || !review.final.trim()
    || Object.keys(review).length !== 2
    || (notes.length === 1 && notes[0].trim() === "OK" && review.final.trim() !== draft.trim())
    || /<\/?(?:review|translation|final)>|^\s*\{\s*"(?:review|final)"\s*:/im.test(review.final)) {
    throw new Error("BILINGUAL_INVALID_REVIEW");
  }
  return review.final;
}

function adjacentContext(chunks, index) {
  const excerpt = (text) => text?.replace(PLACEHOLDER_REGEX, "[…]");
  return {
    before: excerpt(chunks[index - 1])?.slice(-240),
    after: excerpt(chunks[index + 1])?.slice(0, 240),
  };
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
  const disk = translationCache(config, report);
  const enabled = config.cacheEntries > 0 && config.cacheTTL > 0;
  const pending = new Map();
  // Keep recent input turns separate from the LRU used by both directions.
  // Bound both memory and entry count even when a conversation outgrows the LRU.
  const recent = new Map();
  let recentSize = 0;
  function rememberInput(id, entry) {
    if (recent.has(id)) {
      recentSize -= recent.get(id).value.length;
      recent.delete(id);
    }
    recent.set(id, entry);
    recentSize += entry.value.length;
    while (recentSize > 2 * 1024 * 1024 || recent.size > 8192) {
      const oldest = recent.keys().next().value;
      recentSize -= recent.get(oldest).value.length;
      recent.delete(oldest);
    }
  }
  const { baseURL, model, temperature, chunkChars } = config.translator;
  const recipe = JSON.stringify(["dsh-v3", config.streamMode, baseURL, model, temperature, chunkChars]);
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

  async function complete(key, signal, prompt, content, stream, parse) {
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
            stream,
            ...(stream ? { stream_options: { include_usage: true } } : {}),
            ...(new URL(config.translator.baseURL).origin === "https://api.deepseek.com"
              && config.translator.model === "deepseek-flash" ? { thinking: { type: "disabled" } } : {}),
            messages: [
              { role: "system", content: prompt + correction },
              { role: "user", content },
            ],
          }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          const error = new Error(`BILINGUAL_TRANSLATOR_HTTP_${response.status}`);
          error.retryable = response.status === 429 || response.status >= 500;
          throw error;
        }
        const { translated, finish, usage } = await readTranslation(response, timeout, stream);
        const promptTokens = Math.max(0, Number(usage?.prompt_tokens) || 0);
        const completionTokens = Math.max(0, Number(usage?.completion_tokens) || 0);
        report("translation_usage", {
          promptTokens,
          completionTokens,
          reported: Number.isFinite(usage?.prompt_tokens) && Number.isFinite(usage?.completion_tokens),
          priced: config.translator.prices.input > 0 || config.translator.prices.output > 0,
          estimatedCost: (promptTokens * config.translator.prices.input + completionTokens * config.translator.prices.output) / 1e6,
        });
        if (typeof translated !== "string" || !translated.trim() || (finish != null && finish !== "stop")) {
          throw new Error("BILINGUAL_INVALID_TRANSLATION");
        }
        const result = parse(translated);
        report("translation_success", { latencyMs: Date.now() - started });
        return result;
      } catch (error) {
        report("translation_failure", { latencyMs: Date.now() - started });
        signal.throwIfAborted();
        if (error.retryable === false || attempt === config.translator.retries) throw error;
        if (Object.hasOwn(RETRY_HINTS, error.message)) correction = "\nRetry: " + RETRY_HINTS[error.message];
        await delay(100 * 2 ** attempt, undefined, { signal });
      }
    }
    throw new Error("BILINGUAL_TRANSLATION_FAILED");
  }

  async function translateChunk({ chunks, index, prose, direction, key, signal, preferences, numericTokens, stream }) {
    const source = chunks[index];
    const review = config.streamMode === "quality" || (config.streamMode === "balanced" && needsReview(prose, direction));
    const prompt = systemPromptFor(direction, prose, preferences, source, review);
    function validate(text) {
      const natural = validateChunkTranslation(source, text, direction, numericTokens);
      const prefix = source.match(/^\s*/)[0];
      const suffix = source.match(/\s*$/)[0];
      return { text: prefix + text.trim() + suffix, natural };
    }
    if (!review) return complete(key, signal, prompt, source, stream, validate);

    // Reuse a complete draft across review retries. Only the final passes the
    // same checks as a single-pass translation and can reach the cache.
    const input = { source, ...adjacentContext(chunks, index) };
    const draft = await complete(key, signal, prompt + "\n" + DRAFT, JSON.stringify(input), false, (text) => text.trim());
    const reviewInput = JSON.stringify({ ...input, draft });
    return complete(key, signal, reviewPromptFor(direction, prose, preferences), reviewInput, false,
      (text) => validate(reviewedText(text, draft)));
  }

  // Read the session generation and all missing history rows in one transaction.
  // Snapshot hits before translating any misses so writes cannot evict later turns.
  async function lookup(session, ids, input, historyKeys, expected) {
    const entries = new Map();
    function missing(version) {
      const keys = [];
      for (const id of ids) {
        const key = version + ":" + id;
        const entry = (input && recent.get(key)) || cache.get(key);
        if (entry?.expires > Date.now()) entries.set(id, entry);
        else keys.push(id);
      }
      return keys;
    }
    if (!disk) missing(0);
    const saved = disk && await disk.getMany(session, missing, historyKeys, expected);
    if (saved) {
      const expires = Date.now() + config.cacheTTL;
      for (const [id, masked] of saved.rows) entries.set(id, { masked, expires });
    }
    return { version: saved?.version ?? (disk ? null : 0), entries, history: saved?.history };
  }

  function subscribe(key, signal, run) {
    let job = pending.get(key);
    if (!job) {
      const controller = new AbortController();
      job = { controller, subscribers: 0, promise: run(controller.signal) };
      pending.set(key, job);
    } else report("cache_hit");
    job.subscribers++;
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      job.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    }).finally(() => {
      if (--job.subscribers === 0) {
        pending.delete(key);
        job.controller.abort();
      }
    });
  }

  async function runTranslation(protectedText, direction, signal, session, streaming, id, version) {
    report("cache_miss");
    await acquire(signal);
    try {
      const key = await getKey();
      if (!key || !config.translator.model) throw new Error("BILINGUAL_TRANSLATOR_NOT_CONFIGURED");
      const outputs = [];
      const termKey = version + ":" + session;
      const preferences = new Map(session ? sessionTerms.get(termKey) : undefined);
      const chunks = splitText(protectedText.masked, config.translator.chunkChars);
      const stream = streaming && direction === "zh" && chunks.length === 1 && isPlainReply(protectedText.masked)
        && !/\d/.test(protectedText.masked)
        && new URL(config.translator.baseURL).origin === "https://api.deepseek.com";
      for (const [index, chunk] of chunks.entries()) {
        const natural = chunk.replace(PLACEHOLDER_REGEX, " ");
        if (!needsTranslation(natural, direction)) {
          outputs.push(chunk);
          continue;
        }
        const result = await translateChunk({
          chunks, index, prose: natural, direction, key, signal, preferences, numericTokens: protectedText.numericTokens, stream,
        });
        outputs.push(result.text);
        if (direction === "en") rememberTerms(preferences, result.natural, natural);
        else rememberTerms(preferences, natural, result.natural);
      }
      const masked = outputs.join("");
      const translated = protectedText.restore(masked);
      signal.throwIfAborted();
      const entry = { value: translated, expires: Date.now() + config.cacheTTL };
      if (id && version !== null) {
        if (disk) {
          const tokens = protectedText.masked.match(PLACEHOLDER_REGEX) ?? [];
          const indices = new Map(tokens.map((token, index) => [token, index]));
          const stable = masked.replace(PLACEHOLDER_REGEX, (token) => "__BP_0_" + indices.get(token) + "__");
          await disk.set(version, id, stable);
        }
        cache.set(version + ":" + id, entry);
      }
      if (session) {
        if (preferences.size) {
          // Another request in this session may have learned a term while we were translating.
          const latest = sessionTerms.get(termKey) ?? new Map();
          for (const [term, value] of preferences) {
            if (!latest.has(term)) latest.set(term, value);
          }
          sessionTerms.set(termKey, latest);
        }
      }
      return entry;
    } finally { release(); }
  }

  function cacheId(text, session, direction) {
    return digest(recipe + ":" + session + ":" + direction + ":" + text);
  }

  async function translate(text, direction, signal, session = "", streaming = false, batch, expected) {
    signal.throwIfAborted();
    if (text.length > config.maxTextChars) throw new Error("BILINGUAL_TEXT_TOO_LARGE");
    if (!needsTranslation(text, direction)) return text;
    if (/^\s*[\[{]/.test(text)) {
      try { JSON.parse(text); return text; } catch { /* Markdown or prose starting with a bracket. */ }
    }
    const id = enabled && session && (batch?.ids.get(text) ?? cacheId(text, session, direction));
    const snapshot = id && (batch ?? await lookup(session, [id], false, [], expected));
    signal.throwIfAborted();
    const version = snapshot?.version;
    const key = version + ":" + id;
    // A concurrent request may have finished since the batch was read.
    let entry = id && (snapshot.entries.get(id) ?? cache.get(key));
    if (entry && entry.expires <= Date.now()) entry = undefined;
    let protectedText;
    if (!entry?.value) {
      protectedText = protect(text);
      if (!needsTranslation(protectedText.plain, direction)) return text;
    }
    if (entry?.masked) {
      try {
        // Only masked text goes to disk. Rebind random placeholder IDs on each read.
        const tokens = protectedText.masked.match(PLACEHOLDER_REGEX) ?? [];
        const masked = entry.masked.replace(/__BP_0_(\d+)__/g, (token, index) => tokens[Number(index)] ?? token);
        validateChunkTranslation(protectedText.masked, masked, direction, protectedText.numericTokens);
        entry = { value: protectedText.restore(masked), expires: entry.expires };
        cache.set(key, entry);
      } catch {
        report("cache_storage_failure");
        entry = undefined;
      }
    }
    if (entry?.value) report("cache_hit");
    else {
      const run = (sharedSignal) => runTranslation(protectedText, direction, sharedSignal, session, streaming, id, version);
      entry = id ? await subscribe(key, signal, run) : await run(signal);
    }
    if (batch && version !== null) {
      batch.entries.set(id, entry);
      rememberInput(key, entry);
    }
    return entry.value;
  }

  translate.prepareSession = async (texts, session, signal, historyKeys) => {
    const ids = new Map();
    for (const text of texts) {
      if (hasChinese(text) && !ids.has(text)) ids.set(text, cacheId(text, session, "en"));
    }
    const batch = await lookup(session, [...ids.values()], true, historyKeys);
    batch.ids = ids;
    return {
      toEnglish: (text) => translate(text, "en", signal, session, false, batch),
      toChinese: (text, stream) => translate(text, "zh", signal, session, stream, undefined, batch.version),
      history: batch.history,
      saveHistory: disk && batch.version ? (keys, value) => disk.remember(batch.version, keys, value) : undefined,
    };
  };
  translate.prepareInput = async (texts, session, signal) => {
    const prepared = await translate.prepareSession(texts, session, signal, []);
    return prepared.toEnglish;
  };
  return translate;
}
