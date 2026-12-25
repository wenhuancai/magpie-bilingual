import { randomUUID } from "node:crypto";
import { configuration } from "./config.mjs";
import { digest, hasChinese, MemoryCache } from "./text.mjs";
import { createTranslator, readLimited } from "./translator.mjs";
import {
  createPreviewResponse,
  passthroughResponse,
  transformAssistantPayload,
  transformRequestBody,
  translateStream,
} from "./protocol.mjs";

const failure = (code, status = 400) => Response.json({
  type: "error", error: { type: "invalid_request_error", message: code },
}, { status });

// A citation can arrive after the last text delta. Keep the original frames
// available until block stop for sources that can return citations.
function expectsCitations(body) {
  return body.tools?.some?.((tool) => tool.type?.startsWith("web_search") || tool.citations?.enabled)
    || body.messages.some(({ content }) => Array.isArray(content) && content.some((block) =>
      block.citations?.enabled || block.citations?.length || block.type === "web_search_tool_result"));
}

// DSH keeps paragraph separators outside the cache key. Limit reuse without
// a session ID to this response, including work that's still in flight.
function streamTranslator(translate, config, session, report) {
  if (!config.cacheEntries || !config.cacheTTL) return translate;
  const pending = new Map();
  const completed = session ? null : new MemoryCache(config.cacheTTL, config.cacheEntries);
  return async (text) => {
    // Preserve indentation on code lines. Fast mode often leaves a single
    // space in front of the next sentence after emitting punctuation.
    const prefix = text.match(/^ {1,3}(?=\S)/)?.[0] ?? "";
    const source = text.slice(prefix.length).trimEnd();
    if (!source) return text;
    const suffix = text.slice(prefix.length + source.length);
    const cached = completed?.get(source) ?? pending.get(source);
    if (cached !== undefined) {
      report("cache_hit");
      return prefix + (await cached) + suffix;
    }
    const task = translate(source);
    pending.set(source, task);
    try {
      const result = await task;
      completed?.set(source, result);
      return prefix + result + suffix;
    } finally {
      pending.delete(source);
    }
  };
}

function* inputTexts(body, translateSystem) {
  function* texts(content) {
    if (typeof content === "string") yield content;
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === "text" && typeof block.text === "string") yield block.text;
      }
    }
  }
  for (const message of body.messages) {
    if (message.role === "user") yield* texts(message.content);
  }
  if (translateSystem) yield* texts(body.system);
}

// Hash the client-visible prefix before translating or restoring any turns.
function historyContexts(body, session, target) {
  let prefix = digest(session + ":" + target);
  const contexts = [];
  for (const { role, content } of body.messages) {
    contexts.push(prefix);
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    const normalized = Array.isArray(blocks) ? blocks.map((block) =>
      block?.type === "text" ? ["text", block.text] : block) : blocks;
    prefix = digest(prefix + JSON.stringify([role, normalized]));
  }
  contexts.push(prefix);
  return contexts;
}

export async function createBridge(options, getKey, { fetcher = fetch, logger = console.warn, onMetric } = {}) {
  const config = await configuration(options);
  const routes = new Map(Object.entries({ ...config.formerAliases, ...config.targetModels }));
  const history = new MemoryCache(config.cacheTTL, config.cacheEntries);
  const uniqueHistory = new MemoryCache(config.cacheTTL, config.cacheEntries);
  const active = new Set();
  const metrics = {};
  function report(code, data = {}) {
    onMetric?.(code, data);
    metrics[code] = (metrics[code] ?? 0) + 1;
    for (const [key, value] of Object.entries(data)) {
      if (typeof value === "number" && Number.isFinite(value)) metrics[key] = (metrics[key] ?? 0) + value;
    }
    if (config.logLevel === "info" || config.logLevel === "error" && /failure|fallback|history_miss|passthrough/.test(code)) {
      logger(JSON.stringify({ component: "bilingual", code, ...data }));
    }
  }
  const translate = createTranslator(config, getKey, fetcher, report);
  async function bridgeFetch(input, init = {}) {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method !== "POST" || !["/v1/messages", "/v1/messages/count_tokens"].includes(path)) return failure("BILINGUAL_UNSUPPORTED_ENDPOINT");
    if (request.headers.has("x-bilingual-depth")) return failure("BILINGUAL_RECURSION_BLOCKED");
    const controller = new AbortController();
    const signal = AbortSignal.any([request.signal, controller.signal, AbortSignal.timeout(config.timeoutMs)]);
    const trace = request.headers.get("x-bilingual-trace") || randomUUID();
    if (active.has(trace) || active.size >= 100) return failure("BILINGUAL_RECURSION_OR_CAPACITY");
    active.add(trace);
    const finish = () => {
      active.delete(trace);
      signal.removeEventListener("abort", finish);
    };
    signal.addEventListener("abort", finish, { once: true });
    let streaming = false;
    try {
      const body = JSON.parse(await readLimited(request, config.maxBodyBytes, signal));
      if (!body || typeof body.model !== "string" || !Array.isArray(body.messages)) return failure("BILINGUAL_INVALID_REQUEST");
      const alias = body.model.replace(/^bilingual\//, "");
      const target = routes.get(alias);
      if (!target) return failure("BILINGUAL_UNKNOWN_MODEL");
      if (config.previewInput && path.endsWith("/count_tokens")) {
        return Response.json({ input_tokens: 0 }, { headers: { "cache-control": "no-store" } });
      }
      const sessionId = request.headers.get("x-magpie-session") || body.metadata?.user_id;
      const session = typeof sessionId === "string" && sessionId ? digest(sessionId) : "";
      const reuse = config.enable && session && config.cacheEntries && config.cacheTTL;
      const contexts = reuse && config.outputTranslation ? historyContexts(body, session, target) : [];
      const historyKey = (text) => session + ":" + target + ":" + digest(text);
      const restoreEnglish = (text, index, block) => {
        if (!session) { if (hasChinese(text)) report("history_session_missing"); return text; }
        const key = historyKey(text);
        const exact = history.get(contexts[index] + ":" + block + ":" + key);
        // A truncated history can lack the original prefix. Only use an unambiguous match.
        const previous = exact === undefined ? uniqueHistory.get(key) : exact;
        if (!previous && hasChinese(text)) report("history_miss");
        return previous ?? text;
      };
      const toEnglish = reuse && config.inputTranslation
        ? await translate.prepareInput(inputTexts(body, config.translateSystem), session, signal)
        : (text) => translate(text, "en", signal, session);
      await transformRequestBody(body, {
        enable: config.enable,
        inputTranslation: config.inputTranslation,
        translateSystem: config.translateSystem,
        toEnglish,
        restoreEnglish,
      });
      body.model = target;
      if (config.previewInput) return createPreviewResponse(body);
      const headers = new Headers({
        authorization: "Bearer magpie-bilingual",
        "content-type": "application/json",
        "anthropic-version": request.headers.get("anthropic-version") || "2023-06-01",
        "x-bilingual-depth": "1", "x-bilingual-trace": trace,
      });
      for (const name of ["anthropic-beta", "x-magpie-session"]) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }
      const response = await fetcher(`${config.gateway}${path}`, {
        method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error",
      });
      const outputHeaders = new Headers(response.headers);
      outputHeaders.delete("content-length");
      outputHeaders.delete("content-encoding");
      const remember = (text, result, block) => {
        if (!reuse || result === text) return;
        const key = historyKey(result);
        const location = contexts.at(-1) + ":" + block + ":" + key;
        for (const [cache, id] of [[history, location], [uniqueHistory, key]]) {
          const previous = cache.get(id);
          cache.set(id, previous === undefined || previous === text ? text : null);
        }
      };
      const streamMode = body.stream && !expectsCitations(body) ? config.streamMode : "quality";
      const translateReply = (text) => translate(text, "zh", signal, session, streamMode !== "quality");
      const translateOutput = body.stream ? streamTranslator(translateReply, config, session, report) : translateReply;
      const toChinese = async (text, block) => {
        let result;
        try {
          result = await translateOutput(text);
        } catch {
          signal.throwIfAborted();
          if (config.outputFallback === "error") throw new Error("BILINGUAL_OUTPUT_TRANSLATION_FAILED");
          report("translation_fallback");
          result = text + "\n\n[翻译暂不可用，以上为原文。]";
          outputHeaders.set("x-bilingual-translation-fallback", "true");
        }
        if (!body.stream) remember(text, result, block);
        return result;
      };
      if (!response.ok || !config.enable || !config.outputTranslation || path.endsWith("/count_tokens")) {
        streaming = Boolean(response.body);
        return passthroughResponse(response, outputHeaders, signal, () => controller.abort(), finish);
      }
      if (body.stream) {
        if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
          await response.body?.cancel();
          throw new Error("BILINGUAL_INVALID_SSE_RESPONSE");
        }
        streaming = true;
        return new Response(translateStream(response.body, toChinese, signal, config.maxTextChars, report,
          () => controller.abort(), finish, {
            streamMode,
            chunkChars: config.translator.chunkChars,
            concurrency: config.translator.concurrency,
            remember,
          }), { status: response.status, headers: outputHeaders });
      }
      const rawPayload = JSON.parse(await readLimited(response, config.maxBodyBytes, signal));
      const result = await transformAssistantPayload(rawPayload, toChinese, report);
      outputHeaders.set("content-type", "application/json");
      return new Response(JSON.stringify(result), { status: response.status, headers: outputHeaders });
    } catch (error) {
      report("request_failure");
      controller.abort();
      const code = signal.aborted && request.signal.aborted ? "BILINGUAL_CANCELLED"
        : /^BILINGUAL_[A-Z0-9_]+$/.test(error.message) ? error.message : "BILINGUAL_REQUEST_FAILED";
      return failure(code, 400);
    } finally {
      if (!streaming) finish();
    }
  }
  return { fetch: bridgeFetch, config, metrics };
}
