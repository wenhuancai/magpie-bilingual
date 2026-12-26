import { setTimeout as delay } from "node:timers/promises";
import { inputSource, protect, splitText, hasChinese, needsTranslation, localGreeting, digest, MemoryCache } from "./text.mjs";
import { terminology, rememberTerms, checkTranslation, RETRY_HINTS } from "./translation-rules.mjs";
import { directMessages, finalTranslation, promptRevision, reviewMessages } from "./dsh-prompt.mjs";
import { readFrames } from "./protocol.mjs";
import { translationCache } from "./translation-cache.mjs";

const PLACEHOLDER_REGEX = /__BP_[a-f0-9]+_\d+__/g;
const MAX_RESPONSE_BYTES = 1024 * 1024;

function retryDelay(header) {
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

async function readTranslation(response, signal, stream) {
  if (!stream || !response.headers.get("content-type")?.includes("text/event-stream")) {
    const body = JSON.parse(await readLimited(response, MAX_RESPONSE_BYTES, signal));
    const choice = body.choices?.[0];
    return { translated: choice?.message?.content, finish: choice?.finish_reason, usage: body.usage };
  }

  let translated = "";
  let finish;
  let usage;
  // A translation can span thousands of small SSE frames. Bound
  // both the transport (including framing) and the assembled text.
  let bytes = 0;
  for await (const frame of readFrames(response.body, signal, MAX_RESPONSE_BYTES, 8 * MAX_RESPONSE_BYTES)) {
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
    bytes += Buffer.byteLength(delta);
    if (bytes > MAX_RESPONSE_BYTES) throw new Error("BILINGUAL_BODY_TOO_LARGE");
    translated += delta;
  }
  throw new Error("BILINGUAL_SSE_TRUNCATED");
}

function validateChunkTranslation(chunk, translated, direction, protectedText, context = {}) {
  const { numericTokens, fenceTokens, grouped } = protectedText;
  // JSON and code fences in the original have already been masked. Reject
  // model-added wrappers before they can reach either the caller or the cache.
  if (/^\s*(?:\{\s*"|\x60{3}|~{3})/.test(translated)) {
    throw new Error("BILINGUAL_INVALID_TRANSLATION");
  }
  if ((context.before || context.after) && /^\s*(?:Context: \{|Text:\s*\r?\n)/i.test(translated)) {
    throw new Error("BILINGUAL_EXTRA_CONTEXT");
  }
  if (grouped) {
    const sources = chunk.split("\n\n");
    const outputs = translated.trim().split(/\r?\n[ \t]*\r?\n/);
    if (outputs.length !== sources.length || outputs.some((part) => /[\r\n]/.test(part))) {
      throw new Error("BILINGUAL_PARAGRAPH_MISMATCH");
    }
    return sources.map((source, index) => validateChunkTranslation(source, outputs[index], direction,
      { numericTokens, fenceTokens })).join("\n\n");
  }
  if ((context.before || context.after) && !/[\r\n]/.test(chunk.trim()) && /[\r\n]/.test(translated.trim())) {
    throw new Error("BILINGUAL_EXTRA_CONTEXT");
  }
  const sourceTokens = chunk.match(PLACEHOLDER_REGEX) ?? [];
  const resultTokens = translated.match(PLACEHOLDER_REGEX) ?? [];
  const actual = new Set(resultTokens);
  if (sourceTokens.length !== resultTokens.length || sourceTokens.some((token) => !actual.has(token))) {
    throw new Error("BILINGUAL_PLACEHOLDER_MISMATCH");
  }
  const numbers = (tokens) => tokens.filter((token) => numericTokens.has(token)).join(",");
  if (numbers(sourceTokens) !== numbers(resultTokens)) throw new Error("BILINGUAL_NUMBER_MISMATCH");
  if (/<\/?(?:translation|review|final)>/i.test(translated) && !/<\/?(?:translation|review|final)>/i.test(chunk)) {
    throw new Error("BILINGUAL_INVALID_REVIEW");
  }
  const natural = translated.replace(PLACEHOLDER_REGEX, " ");
  const sourceNatural = chunk.replace(PLACEHOLDER_REGEX, " ");
  if (natural.includes("__BP_")) throw new Error("BILINGUAL_PLACEHOLDER_MISMATCH");
  if ((direction === "en" && (hasChinese(natural) || !/[a-zA-Z]/.test(natural)))
    || (direction === "zh" && /[a-zA-Z]{2}/.test(sourceNatural) && !hasChinese(natural))) {
    throw new Error("BILINGUAL_UNTRANSLATED_TEXT");
  }
  checkTranslation(chunk, translated, direction, sourceNatural, natural, numericTokens, fenceTokens);
  return natural;
}

function adjacentContext(chunks, index, before) {
  const excerpt = (text) => text?.replace(PLACEHOLDER_REGEX, "[…]");
  return {
    before: excerpt(chunks[index - 1])?.slice(-240) ?? before,
    after: excerpt(chunks[index + 1])?.slice(0, 240),
  };
}

// Only a fixed command name may guide an adjacent 暂存 phrase. Keep the
// placeholder, arguments and all other protected content out of the glossary.
function stagingContext(source, protectedText) {
  return source.replace(PLACEHOLDER_REGEX, (token) => {
    const command = /^\x60git[ \t]+(add|stash)(?:[ \t]+[^\x60\n]*)?\x60$/.exec(protectedText.expand(token));
    return command ? " git " + command[1] + " " : " ";
  });
}

// Stable indices are local to the source span. Both disk records and reusable
// fragments must survive a new random placeholder prefix on the next request.
function stableTranslation(source, translated) {
  const tokens = source.match(PLACEHOLDER_REGEX) ?? [];
  const indices = new Map(tokens.map((token, index) => [token, index]));
  return translated.replace(PLACEHOLDER_REGEX, (token) => "__BP_0_" + indices.get(token) + "__");
}

function readTranslationEntry(source, stored, direction, protectedText, context) {
  const tokens = source.match(PLACEHOLDER_REGEX) ?? [];
  const text = stored.replace(/__BP_0_(\d+)__/g, (token, index) => tokens[Number(index)] ?? token);
  const natural = validateChunkTranslation(source, text, direction, protectedText, context);
  return { text, natural };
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
  const recipe = JSON.stringify(["direct-chat-v2", promptRevision, baseURL, model, temperature, chunkChars]);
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

  async function complete(key, signal, direction, input, stream, parse) {
    // Only a failed output check switches to review. Transport retries keep
    // the current prompt and share the same per-fragment retry budget.
    let reviewHint;
    let attempt = 0;
    while (true) {
      signal.throwIfAborted();
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(config.translator.timeoutMs)]);
      const started = Date.now();
      let receivedTranslation = false;
      try {
        report("translation_call", { retry: attempt > 0 });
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
            messages: reviewHint ? reviewMessages(direction, { ...input, retry: reviewHint })
              : directMessages(direction, input),
          }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          const error = new Error(`BILINGUAL_TRANSLATOR_HTTP_${response.status}`);
          error.retryable = response.status === 429 || response.status >= 500;
          error.retryAfterMs = retryDelay(response.headers.get("retry-after"));
          throw error;
        }
        const { translated, finish, usage } = await readTranslation(response, timeout, stream);
        receivedTranslation = true;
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
        const result = parse(reviewHint ? finalTranslation(translated) : translated);
        report("translation_success", { latencyMs: Date.now() - started });
        return result;
      } catch (cause) {
        const latencyMs = Date.now() - started;
        signal.throwIfAborted();
        let error = cause;
        if (timeout.aborted) error = new Error("BILINGUAL_TRANSLATOR_TIMEOUT");
        else if (cause instanceof SyntaxError) error = new Error("BILINGUAL_INVALID_TRANSLATION");
        else if (!/^BILINGUAL_[A-Z0-9_]+$/.test(cause?.message)) error = new Error("BILINGUAL_TRANSLATOR_NETWORK");
        report("translation_failure", { latencyMs, reason: error.message });
        const wait = Math.max(100 * 2 ** attempt, error.retryAfterMs ?? 0);
        if (error.retryable === false || error.message === "BILINGUAL_PARAGRAPH_MISMATCH" || attempt === config.translator.retries
          || error.retryAfterMs >= config.translator.timeoutMs) throw error;
        if (receivedTranslation && Object.hasOwn(RETRY_HINTS, error.message)) reviewHint = RETRY_HINTS[error.message];
        if (error.message === "BILINGUAL_EXTRA_CONTEXT") input = { source: input.source, terms: input.terms };
        await delay(wait, undefined, { signal });
        attempt++;
      }
    }
  }

  async function translateChunk(input, direction, key, signal, stream, protectedText) {
    const { source } = input;
    return complete(key, signal, direction, input, stream, (text) => {
      const natural = validateChunkTranslation(source, text, direction, protectedText, input);
      const prefix = source.match(/^\s*/)[0];
      const suffix = source.match(/\s*$/)[0];
      return { text: prefix + text.trim() + suffix, natural };
    });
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

  // Whole-turn hits stay on the fast path. On an edited long turn, look up
  // the individual requests in one batch, including their adjacent excerpts.
  function fragmentId(input, protectedText, session, direction) {
    const original = protectedText.expand(input.source);
    const identity = JSON.stringify([original, input.before, input.after, input.terms]);
    return cacheId(identity, session, direction + "-fragment");
  }

  async function prepareFragments(protectedText, direction, session, preferences, version, id, before) {
    const chunks = splitText(protectedText.masked, chunkChars);
    const reuseFragments = id && version !== null && chunks.length > 1;
    const fragments = chunks.map((source, index) => {
      const prose = source.replace(PLACEHOLDER_REGEX, " ");
      if (!needsTranslation(prose, direction)) return { source };
      const glossarySource = direction === "en" && prose.includes("暂存") ? stagingContext(source, protectedText) : prose;
      const input = {
        source,
        ...adjacentContext(chunks, index, before),
        terms: terminology(direction, glossarySource, preferences) || undefined,
      };
      const key = reuseFragments && fragmentId(input, protectedText, session, direction);
      return { source, prose, input, key };
    });
    const keys = fragments.map((part) => part.key).filter(Boolean);
    const entries = keys.length ? (await lookup(session, keys, false, [], version)).entries : new Map();
    return { fragments, entries };
  }

  async function runTranslation(protectedText, direction, signal, session, streaming, id, version, context) {
    const termKey = version + ":" + session;
    const preferences = new Map(session ? sessionTerms.get(termKey) : undefined);
    const { fragments, entries } = await prepareFragments(protectedText, direction, session, preferences, version, id, context.before);
    const updates = new Map();
    const stream = streaming && direction === "zh" && new URL(baseURL).origin === "https://api.deepseek.com";
    let keyPromise;
    async function request(input, requestSignal) {
      report("cache_miss");
      await acquire(requestSignal);
      try {
        keyPromise ??= getKey();
        const apiKey = await keyPromise;
        if (!apiKey || !model) throw new Error("BILINGUAL_TRANSLATOR_NOT_CONFIGURED");
        return await translateChunk(input, direction, apiKey, requestSignal, stream, protectedText);
      } finally { release(); }
    }

    const inFlight = new Map();
    async function processFragment(part, requestSignal) {
      const { source, input, prose } = part;
      if (!input) return { text: source };
      // An earlier fragment may have established a preferred local term.
      if (direction === "zh" && preferences.size) {
        const terms = terminology(direction, prose, preferences) || undefined;
        if (terms !== input.terms) {
          input.terms = terms;
          if (part.key) part.key = fragmentId(input, protectedText, session, direction);
        }
      }
      if (part.key && inFlight.has(part.key)) await inFlight.get(part.key);
      const stored = updates.get(part.key) ?? entries.get(part.key)?.masked;
      let result;
      if (stored) {
        try {
          result = readTranslationEntry(source, stored, direction, protectedText, input);
          report("cache_hit");
        } catch {
          report("cache_storage_failure");
        }
      }
      if (!result) {
        const task = request(input, requestSignal);
        if (part.key) inFlight.set(part.key, task);
        result = await task;
        inFlight.delete(part.key);
        if (part.key) updates.set(part.key, stableTranslation(source, result.text));
      }
      if (direction === "zh") rememberTerms(preferences, prose, result.natural);
      return result;
    }

    // Input terms depend only on source text. Learn preferences in source
    // order once all workers succeed. Output chunks use prior terms immediately.
    const results = [];
    const workers = direction === "en" ? Math.min(fragments.length, config.translator.concurrency) : 1;
    const stop = workers > 1 ? new AbortController() : undefined;
    const requestSignal = stop ? AbortSignal.any([signal, stop.signal]) : signal;
    let next = 0;
    async function worker() {
      while (next < fragments.length) {
        requestSignal.throwIfAborted();
        const index = next++;
        results[index] = await processFragment(fragments[index], requestSignal);
      }
    }
    try {
      if (workers === 1) await worker();
      else await Promise.all(Array.from({ length: workers }, worker));
    } catch (error) {
      stop?.abort(error);
      throw error;
    }
    if (direction === "en") {
      results.forEach(({ natural }, index) => {
        if (natural) rememberTerms(preferences, natural, fragments[index].prose);
      });
    }
    const masked = results.map(({ text }) => text).join("");
    const translated = protectedText.restore(masked);
    signal.throwIfAborted();
    const entry = { value: translated, expires: Date.now() + config.cacheTTL };
    if (id && version !== null) {
      for (const [key, value] of updates) cache.set(version + ":" + key, { masked: value, expires: entry.expires });
      if (disk) {
        updates.set(id, stableTranslation(protectedText.masked, masked));
        await disk.setMany(version, updates);
      }
      cache.set(version + ":" + id, entry);
    }
    if (session && preferences.size) {
      // Another request in this session may have learned a term while we were translating.
      const latest = sessionTerms.get(termKey) ?? new Map();
      for (const [term, value] of preferences) {
        if (!latest.has(term)) latest.set(term, value);
      }
      sessionTerms.set(termKey, latest);
    }
    return entry;
  }

  function cacheId(text, session, direction) {
    return digest(recipe + ":" + session + ":" + direction + ":" + text);
  }

  async function translate(original, direction, signal, session = "", streaming = false, context = {}) {
    const { batch, expected, before, grouped } = context;
    signal.throwIfAborted();
    const text = direction === "en" ? inputSource(original) : original;
    if (text.length > config.maxTextChars) throw new Error("BILINGUAL_TEXT_TOO_LARGE");
    if (!needsTranslation(text, direction)) return original;
    const local = localGreeting(text, direction);
    if (local) return original.slice(0, original.length - text.length) + local;
    if (/^\s*[\[{]/.test(text)) {
      try { JSON.parse(text); return original; } catch { /* Markdown or prose starting with a bracket. */ }
    }
    const id = enabled && session && (batch?.ids.get(text) ?? (before || grouped
      ? cacheId(JSON.stringify([text, before, grouped]), session, direction + "-paragraph")
      : cacheId(text, session, direction)));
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
      protectedText.grouped = grouped;
      if (!needsTranslation(protectedText.plain, direction)) return original;
    }
    if (entry?.masked) {
      try {
        const { text: masked } = readTranslationEntry(protectedText.masked, entry.masked, direction, protectedText, context);
        entry = { value: protectedText.restore(masked), expires: entry.expires };
        cache.set(key, entry);
      } catch {
        report("cache_storage_failure");
        entry = undefined;
      }
    }
    if (entry?.value) report("cache_hit");
    else {
      const run = (sharedSignal) => runTranslation(protectedText, direction, sharedSignal, session, streaming, id, version, context);
      entry = id ? await subscribe(key, signal, run) : await run(signal);
    }
    if (batch && version !== null) {
      batch.entries.set(id, entry);
      rememberInput(key, entry);
    }
    return original.slice(0, original.length - text.length) + entry.value;
  }

  translate.prepareSession = async (texts, session, signal, historyKeys) => {
    const ids = new Map();
    for (const text of texts) {
      const source = inputSource(text);
      if (hasChinese(source) && !ids.has(source) && !localGreeting(source, "en")) ids.set(source, cacheId(source, session, "en"));
    }
    const batch = await lookup(session, [...ids.values()], true, historyKeys);
    batch.ids = ids;
    return {
      toEnglish: (text) => translate(text, "en", signal, session, false, { batch }),
      toChinese: (text, stream, context) => translate(text, "zh", signal, session, stream, { ...context, expected: batch.version }),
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
