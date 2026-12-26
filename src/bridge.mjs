import { randomUUID } from "node:crypto";
import { configuration } from "./config.mjs";
import { digest, hasChinese, MemoryCache } from "./text.mjs";
import { historyKeys, encodeOriginal, decodeOriginal } from "./session-history.mjs";
import { createTranslator, readLimited } from "./translator.mjs";
import {
  createPreviewResponse,
  passthroughResponse,
  transformAssistantPayload,
  transformRequestBody,
  translateStream,
} from "./protocol.mjs";

function failure(code) {
  const http = /^BILINGUAL_TRANSLATOR_HTTP_([45]\d\d)$/.exec(code);
  let status = 400;
  if (http) status = Number(http[1]);
  else if (code.endsWith("_TIMEOUT")) status = 504;
  else if (code.endsWith("_NETWORK") || code.startsWith("BILINGUAL_GATEWAY_")
    || ["BILINGUAL_INVALID_RESPONSE", "BILINGUAL_INVALID_SSE_RESPONSE", "BILINGUAL_OUTPUT_TRANSLATION_FAILED"].includes(code)) {
    status = 502;
  } else if (code === "BILINGUAL_TRANSLATOR_BUSY") status = 503;
  else if (code === "BILINGUAL_BODY_TOO_LARGE") status = 413;
  const types = { 400: "invalid_request_error", 401: "authentication_error", 403: "permission_error",
    404: "not_found_error", 413: "request_too_large", 429: "rate_limit_error", 503: "overloaded_error" };
  return Response.json({ type: "error", error: { type: types[status] ?? "api_error", message: code } }, { status });
}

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
  return async (text, context) => {
    // Keep code indentation in the source while sharing equivalent paragraphs.
    const prefix = text.match(/^ {1,3}(?=\S)/)?.[0] ?? "";
    const source = text.slice(prefix.length).trimEnd();
    if (!source) return text;
    const suffix = text.slice(prefix.length + source.length);
    const key = JSON.stringify([source, context?.before, context?.grouped]);
    const cached = completed?.get(key) ?? pending.get(key);
    if (cached !== undefined) {
      report("cache_hit");
      return prefix + (await cached) + suffix;
    }
    const task = translate(source, context);
    pending.set(key, task);
    try {
      const result = await task;
      completed?.set(key, result);
      return prefix + result + suffix;
    } finally {
      pending.delete(key);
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
    const started = performance.now();
    let stage = "input";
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
      const historyPlan = reuse && config.outputTranslation ? historyKeys(body, session, target) : undefined;
      const prepared = reuse ? await translate.prepareSession(
        config.inputTranslation ? inputTexts(body, config.translateSystem) : [], session, signal,
        historyPlan ? [...historyPlan.keys.values()].flat() : [],
      ) : undefined;
      const restoreEnglish = (text, index, block) => {
        if (!session) { if (hasChinese(text)) report("history_session_missing"); return text; }
        const ids = historyPlan?.keys.get(index + ":" + block);
        if (!ids) return text;
        let previous;
        if (prepared.history) {
          const hit = ids.find((id) => prepared.history.has(id));
          if (hit) previous = decodeOriginal(prepared.history.get(hit), text);
        } else if (!config.persistentCache) {
          for (const id of ids) {
            previous = history.get(id);
            if (previous !== undefined) break;
          }
          if (previous === undefined && index === 0) previous = uniqueHistory.get(ids.at(-1));
        }
        if (previous) report("history_hit");
        else if (hasChinese(text)) report("history_miss");
        return previous ?? text;
      };
      const toEnglish = prepared?.toEnglish ?? ((text) => translate(text, "en", signal, session));
      await transformRequestBody(body, {
        enable: config.enable,
        inputTranslation: config.inputTranslation,
        translateSystem: config.translateSystem,
        toEnglish,
        restoreEnglish,
      });
      body.model = target;
      if (config.previewInput) return createPreviewResponse(body);
      const countOnly = path.endsWith("/count_tokens");
      if (!countOnly && config.enable && config.inputTranslation) {
        report("input_ready", { inputMs: performance.now() - started });
      }
      const headers = new Headers({
        authorization: "Bearer magpie-bilingual",
        "content-type": "application/json",
        "anthropic-version": request.headers.get("anthropic-version") || "2023-06-01",
        "x-bilingual-depth": "1", "x-bilingual-trace": trace,
      });
      for (const name of ["user-agent", "anthropic-beta", "x-magpie-session"]) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }
      stage = "gateway";
      const sent = performance.now();
      const response = await fetcher(`${config.gateway}${path}`, {
        method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error",
      });
      const outputHeaders = new Headers(response.headers);
      if (!response.ok) report("gateway_failure", { reason: "BILINGUAL_GATEWAY_HTTP_" + response.status });
      let firstToken = true;
      let firstTranslation = true;
      function modelContent() {
        if (!firstToken) return;
        firstToken = false;
        report("model_content", { modelMs: performance.now() - sent });
      }
      function translatedContent(original, result) {
        if (!firstTranslation || original === result || !hasChinese(result) || result.includes("[翻译暂不可用，以上为原文。]")) return;
        firstTranslation = false;
        report("first_translation", { firstMs: performance.now() - started });
      }
      outputHeaders.delete("content-length");
      outputHeaders.delete("content-encoding");
      const remember = async (text, result, block) => {
        if (!historyPlan || result === text || result.includes("[翻译暂不可用，以上为原文。]")) return;
        const { ids, shared } = historyPlan.pair(result, block);
        if (config.persistentCache) {
          await prepared.saveHistory?.([...ids, shared], encodeOriginal(text, result));
          return;
        }
        for (const id of [...ids, shared]) {
          const cache = id === shared ? uniqueHistory : history;
          const previous = cache.get(id);
          cache.set(id, previous === undefined || previous === text ? text : null);
        }
      };
      const streamParagraphs = body.stream && !expectsCitations(body);
      const translateReply = (text, context) => prepared
        ? prepared.toChinese(text, streamParagraphs, context)
        : translate(text, "zh", signal, session, streamParagraphs, context);
      const translateOutput = body.stream ? streamTranslator(translateReply, config, session, report) : translateReply;
      function fallback(error, text) {
        signal.throwIfAborted();
        if (config.outputFallback === "error") {
          if (!body.stream && error?.message?.startsWith("BILINGUAL_TRANSLATOR_")) throw error;
          throw new Error("BILINGUAL_OUTPUT_TRANSLATION_FAILED");
        }
        report("translation_fallback");
        outputHeaders.set("x-bilingual-translation-fallback", "true");
        return text + "\n\n[翻译暂不可用，以上为原文。]";
      }
      const toChinese = async (text, block, context) => {
        const result = await translateOutput(text, context).catch((error) => fallback(error, text));
        if (!body.stream) await remember(text, result, block);
        return result;
      };
      if (!response.ok || !config.enable || !config.outputTranslation || countOnly) {
        streaming = Boolean(response.body);
        return passthroughResponse(response, outputHeaders, signal, () => controller.abort(), finish);
      }
      if (body.stream) {
        if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
          await response.body?.cancel();
          throw new Error("BILINGUAL_INVALID_SSE_RESPONSE");
        }
        streaming = true;
        const translateParts = async (parts) => {
          if (parts.length > 1) {
            const source = parts.map(({ text }) => text.trim()).join("\n\n");
            try {
              const result = await translateOutput(source, { grouped: true, before: parts[0].before });
              const outputs = result.trim().split(/\r?\n[ \t]*\r?\n/);
              return parts.map(({ text }, index) => text.replace(text.trim(), () => outputs[index].trim()));
            } catch (error) {
              signal.throwIfAborted();
              if (!/_(?:MISMATCH|UNTRANSLATED_TEXT|INVALID_REVIEW|INVALID_TRANSLATION)$/.test(error.message)) {
                return [fallback(error, parts.map(({ text }) => text).join(""))];
              }
              // A merged review failed. Recheck each paragraph independently.
            }
          }
          const results = [];
          for (const { text, before } of parts) results.push(await toChinese(text, undefined, { before }));
          return results;
        };
        return new Response(translateStream(response.body, translateParts, signal, config.maxTextChars, report,
          () => controller.abort(), finish, {
            streamParagraphs,
            chunkChars: config.translator.chunkChars,
            concurrency: config.translator.concurrency,
            remember,
            modelContent,
            translatedContent,
          }), { status: response.status, headers: outputHeaders });
      }
      const rawPayload = JSON.parse(await readLimited(response, config.maxBodyBytes, signal));
      stage = "output";
      const result = await transformAssistantPayload(rawPayload, toChinese, report);
      outputHeaders.set("content-type", "application/json");
      return new Response(JSON.stringify(result), { status: response.status, headers: outputHeaders });
    } catch (error) {
      let code = error?.message;
      if (request.signal.aborted) code = "BILINGUAL_CANCELLED";
      else if (signal.aborted) code = "BILINGUAL_REQUEST_TIMEOUT";
      else if (!/^BILINGUAL_[A-Z0-9_]+$/.test(code)) {
        if (stage === "gateway") code = error instanceof SyntaxError ? "BILINGUAL_GATEWAY_INVALID_JSON" : "BILINGUAL_GATEWAY_NETWORK";
        else code = error instanceof SyntaxError ? "BILINGUAL_INVALID_JSON" : "BILINGUAL_REQUEST_FAILED";
      }
      report("request_failure", { reason: code });
      controller.abort();
      return failure(code);
    } finally {
      if (!streaming) finish();
    }
  }
  return { fetch: bridgeFetch, config, metrics };
}
