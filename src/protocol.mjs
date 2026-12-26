import { randomUUID } from "node:crypto";
import { StreamSegments } from "./stream-segments.mjs";
import { localGreeting, needsTranslation, protect } from "./text.mjs";

const encoder = new TextEncoder();
const frameFor = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

const ALLOWED_BLOCKS = new Set([
  "text", "thinking", "redacted_thinking", "tool_use", "server_tool_use",
  "web_search_tool_result", "web_fetch_tool_result", "code_execution_tool_result",
  "bash_code_execution_tool_result", "text_editor_code_execution_tool_result",
]);

export async function transformContent(content, transform) {
  if (typeof content === "string") return transform(content, 0);
  if (!Array.isArray(content)) throw new Error("BILINGUAL_INVALID_CONTENT");
  const result = [];
  for (const block of content) {
    if (!block || typeof block.type !== "string") throw new Error("BILINGUAL_INVALID_CONTENT");
    result.push(block.type === "text" && typeof block.text === "string"
      ? { ...block, text: await transform(block.text, result.length) }
      : block);
  }
  return result;
}

export async function transformRequestBody(body, { enable, inputTranslation, translateSystem, toEnglish, restoreEnglish }) {
  if (!enable) return;
  for (const [index, message] of body.messages.entries()) {
    if (message.role === "user" && inputTranslation) {
      message.content = await transformContent(message.content, toEnglish);
    } else if (message.role === "assistant") {
      message.content = await transformContent(message.content, (text, block) => restoreEnglish(text, index, block));
    }
  }
  if (translateSystem && inputTranslation && body.system !== undefined) {
    body.system = await transformContent(body.system, toEnglish);
  }
}

function previewText(content) {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return ["[非文本内容]"];
  return content.map((block) => (block.type === "text" && typeof block.text === "string"
    ? block.text
    : `[${block.type ?? "非文本内容"}，未显示]`));
}

export function createPreviewResponse(body) {
  const lines = [`预览：将发送给 ${body.model} 的文本（本次未调用工作模型）`, ""];
  if (body.system !== undefined) {
    lines.push("system:", ...previewText(body.system));
  }
  for (const entry of body.messages) {
    lines.push(`${entry.role}:`, ...previewText(entry.content));
  }
  lines.push(
    "",
    "注：代码保持原文；图片、工具结果等非文本内容未在此处展示，正常对话中会原样转发。排查完成后，请在插件设置中关闭「仅预览发出的译文」，保存并重新加载插件以恢复正常回复。",
  );
  const text = lines.join("\n");
  const result = {
    id: `msg_preview_${randomUUID()}`,
    type: "message",
    role: "assistant",
    model: body.model,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
  if (!body.stream) return Response.json(result, { headers: { "cache-control": "no-store" } });
  const events = [
    { type: "message_start", message: { ...result, content: [], stop_reason: null } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(frameFor).join(""), {
    headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
  });
}

export async function transformAssistantPayload(result, toChinese, report) {
  if (result?.type !== "message" || result.role !== "assistant" || !Array.isArray(result.content)) {
    throw new Error("BILINGUAL_INVALID_RESPONSE");
  }
  for (const [index, block] of result.content.entries()) {
    if (block.type === "text" && typeof block.text === "string") {
      if (block.citations?.length) report("citations_passthrough");
      else block.text = await toChinese(block.text, index);
    }
  }
  return result;
}

export function passthroughResponse(response, headers, signal, cancelUpstream, finish) {
  const reader = response.body?.getReader();
  if (!reader) return response;
  const cleanup = () => {
    signal.removeEventListener("abort", abort);
    finish();
  };
  const abort = () => {
    void reader.cancel().catch(() => {});
    finish();
  };
  signal.addEventListener("abort", abort, { once: true });
  return new Response(new ReadableStream({
    async pull(controller) {
      try {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) {
          cleanup();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        cleanup();
        controller.error(error);
      }
    },
    async cancel(reason) {
      cancelUpstream();
      cleanup();
      await reader.cancel(reason);
    },
  }), { status: response.status, statusText: response.statusText, headers });
}

export async function* readFrames(body, signal, maxFrameBytes, remainingBytes = Infinity) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      remainingBytes -= value?.byteLength ?? 0;
      if (remainingBytes < 0) throw new Error("BILINGUAL_BODY_TOO_LARGE");
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, match.index + match[0].length);
        buffer = buffer.slice(match.index + match[0].length);
        yield frame;
      }
      if (buffer.length > maxFrameBytes) throw new Error("BILINGUAL_TEXT_TOO_LARGE");
      if (done) break;
    }
    if (buffer.trim()) throw new Error("BILINGUAL_SSE_TRUNCATED");
  } finally {
    signal.removeEventListener("abort", abort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseFrame(raw) {
  let eventName = "";
  const data = [];
  for (const line of raw.trimEnd().split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator < 0 ? line : line.slice(0, separator);
    const value = separator < 0 ? "" : line.slice(separator + 1).replace(/^ /, "");
    if (field === "event") eventName = value;
    else if (field === "data") data.push(value);
    else if (!["id", "retry"].includes(field)) throw new Error("BILINGUAL_SSE_INVALID_FIELD");
  }
  if (!data.length) return { raw };
  const event = JSON.parse(data.join("\n"));
  if (typeof event?.type !== "string" || (eventName && eventName !== event.type)) {
    throw new Error("BILINGUAL_SSE_MISMATCH");
  }
  return { raw, event };
}

function* writeText(block, text) {
  if (!block.started) {
    block.started = true;
    yield frameFor({ ...block.start, content_block: { ...block.start.content_block, text: "" } });
  }
  if (text) {
    block.output += text;
    yield frameFor({ type: "content_block_delta", index: block.index, delta: { type: "text_delta", text } });
  }
}

function* streamText(block, text) {
  if (!block.segments) return;
  for (const piece of block.segments.append(text)) {
    block.raw = null;
    yield { block, text: piece };
  }
}

async function* streamEvents(body, signal, maxTextChars, report, { streamParagraphs, chunkChars, modelContent }) {
  let started = false;
  let stopped = false;
  let current;
  let lastIndex = -1;

  for await (const raw of readFrames(body, signal, Math.max(maxTextChars * 8, 65536))) {
    const { event } = parseFrame(raw);
    if (!event || event.type === "ping") { yield raw; continue; }
    if (stopped) throw new Error("BILINGUAL_SSE_AFTER_STOP");
    if (event.type === "error") {
      report("gateway_failure", { reason: "BILINGUAL_GATEWAY_STREAM_ERROR" });
      yield raw;
      return;
    }

    if (event.type === "message_start") {
      if (started || event.message?.role !== "assistant" || event.message.content?.length) {
        throw new Error("BILINGUAL_SSE_INVALID_START");
      }
      started = true;
      yield raw;
      continue;
    }
    if (!started) throw new Error("BILINGUAL_SSE_MISSING_START");

    if (event.type === "content_block_start") {
      if (current || !Number.isInteger(event.index) || event.index !== lastIndex + 1 || !event.content_block?.type) {
        throw new Error("BILINGUAL_SSE_INVALID_BLOCK");
      }
      lastIndex = event.index;
      const { type } = event.content_block;
      if (event.content_block.text || event.content_block.thinking || type === "tool_use") modelContent?.();
      if (!ALLOWED_BLOCKS.has(type)) throw new Error("BILINGUAL_SSE_UNKNOWN_BLOCK");
      current = {
        index: event.index,
        type,
        start: event,
        text: event.content_block.text ?? "",
        raw: [raw],
        bytes: raw.length,
        output: "",
        passthrough: Boolean(event.content_block.citations?.length),
      };
      if (type !== "text") yield raw;
      else if (typeof current.text !== "string" || current.text.length > maxTextChars) {
        throw new Error("BILINGUAL_TEXT_TOO_LARGE");
      } else if (streamParagraphs && event.content_block.citations == null) {
        current.segments = new StreamSegments(chunkChars);
        yield* streamText(current, current.text);
      }
      continue;
    }

    if (event.type === "content_block_delta") {
      if (!current || current.index !== event.index) throw new Error("BILINGUAL_SSE_INVALID_INDEX");
      if (event.delta?.text || event.delta?.thinking || event.delta?.partial_json) modelContent?.();
      if (current.type !== "text") {
        const allowed = current.type === "thinking"
          ? ["thinking_delta", "signature_delta"]
          : ["tool_use", "server_tool_use"].includes(current.type) ? ["input_json_delta"] : [];
        if (!allowed.includes(event.delta?.type)) throw new Error("BILINGUAL_SSE_UNKNOWN_DELTA");
        yield raw;
      } else {
        if (event.delta?.type === "text_delta" && typeof event.delta.text === "string") {
          if (Object.keys(event).some((key) => !["type", "index", "delta"].includes(key))
            || Object.keys(event.delta).some((key) => !["type", "text"].includes(key))) {
            throw new Error("BILINGUAL_SSE_UNKNOWN_TEXT_FIELDS");
          }
          current.text += event.delta.text;
        } else if (event.delta?.type === "citations_delta") {
          current.passthrough = true;
        } else {
          throw new Error("BILINGUAL_SSE_UNKNOWN_DELTA");
        }
        current.bytes += raw.length;
        if (current.text.length > maxTextChars || current.bytes > maxTextChars * 64) {
          throw new Error("BILINGUAL_TEXT_TOO_LARGE");
        }
        current.raw?.push(raw);
        if (current.passthrough) {
          // An unannounced citation may arrive after a prefix is already visible.
          // Flush the uncommitted source once, then preserve every remaining event.
          if (!current.raw) {
            if (current.segments) {
              yield { block: current, original: current.segments.tail() };
              current.segments = null;
            }
            yield { block: current, raw, original: event.delta.text ?? "" };
          }
        } else {
          yield* streamText(current, event.delta.text);
        }
      }
      continue;
    }

    if (event.type === "content_block_stop") {
      if (!current || current.index !== event.index) throw new Error("BILINGUAL_SSE_INVALID_INDEX");
      if (current.type === "text") {
        if (current.passthrough) {
          report("citations_passthrough");
          if (current.raw) yield* current.raw;
        } else {
          const tail = current.segments?.tail() ?? current.text;
          if (tail || current.raw) yield { block: current, text: tail };
        }
      }
      yield { block: current, stop: raw };
      current = undefined;
      continue;
    }

    if (event.type === "message_delta") {
      if (current) throw new Error("BILINGUAL_SSE_UNCLOSED_BLOCK");
      yield raw;
      continue;
    }

    if (event.type === "message_stop") {
      if (current) throw new Error("BILINGUAL_SSE_UNCLOSED_BLOCK");
      stopped = true;
      yield raw;
      continue;
    }

    throw new Error("BILINGUAL_SSE_UNKNOWN_EVENT");
  }

  if (!stopped) throw new Error("BILINGUAL_SSE_TRUNCATED");
}

function paragraphEvent(event) {
  const { block, text } = event;
  if (!block?.segments || !text?.trim()) return event;
  const source = text.trim();
  const before = block.previous;
  const first = !block.hasProse;
  block.previous = undefined;
  if (!needsTranslation(source, "zh") || localGreeting(text, "zh") || /^[\[{]/.test(source)) return event;
  const protectedText = protect(text);
  if (!needsTranslation(protectedText.plain, "zh")) return event;
  block.hasProse = true;
  const excerpt = protectedText.masked.replace(/__BP_[a-f0-9]+_\d+__/g, "[…]").trim();
  if (/\s/.test(excerpt)) block.previous = excerpt.slice(-240);
  const canGroup = !first && text.length <= 160 && source === excerpt
    && source.includes(" ") && /^[A-Za-z][A-Za-z ,.’'!?-]*[.!?]$/.test(source);
  return { ...event, before, canGroup };
}

// Only look ahead after the first paragraph. Keep one outstanding read when
// the deadline expires, so a slow upstream can neither stall nor lose a piece.
async function* groupParagraphs(events, chunkChars) {
  const read = () => events.next().then(({ value, done }) => done ? null : paragraphEvent(value));
  let next;
  try {
    while (true) {
      const head = await (next ?? read());
      if (!head) return;
      next = undefined;
      if (!head.canGroup) {
        yield head;
        continue;
      }
      const parts = [head];
      let length = head.text.length;
      let timer;
      const deadline = new Promise((resolve) => { timer = setTimeout(resolve, 40); });
      try {
        while (parts.length < 4 && length < chunkChars && /\n\s*\n\s*$/.test(parts.at(-1).text)) {
          next = read();
          const part = await Promise.race([next, deadline]);
          if (!part?.canGroup || part.block !== head.block || length + part.text.length + 2 > chunkChars
            || parts.some((other) => other.text.trim() === part.text.trim())) break;
          parts.push(part);
          length += part.text.length + 2;
          next = undefined;
        }
      } finally { clearTimeout(timer); }
      yield { ...head, parts };
    }
  } finally { void events.return().catch(() => {}); }
}

// Queue only a bounded number of reads. The head can be delivered even if
// the next upstream frame has not arrived, and only the consumer writes SSE.
async function* orderedFrames(events, translate, signal, { concurrency = 1, remember, translatedContent }) {
  const pending = [];
  let failed = false;
  function schedule() {
    const task = events.next().then(async ({ value, done }) => {
      signal.throwIfAborted();
      if (failed || done || !value.text) return value;
      const parts = value.parts ?? [value];
      return { block: value.block, parts, translations: await translate(parts) };
    });
    // Later jobs can fail before their turn. Observe the rejection immediately.
    pending.push(task.catch((error) => {
      failed = true;
      return { error };
    }));
  }
  try {
    schedule();
    while (pending.length) {
      const event = await pending.shift();
      signal.throwIfAborted();
      if (!event) return;
      if (event.error) throw event.error;
      if (typeof event === "string") {
        yield event;
      } else if (event.stop) {
        if (event.block.started) await remember?.(event.block.text, event.block.output, event.block.index);
        yield event.stop;
      } else if (event.raw) {
        event.block.output += event.original;
        yield event.raw;
      } else if (event.translations) {
        for (const [index, text] of event.translations.entries()) {
          translatedContent?.(event.parts[index].text, text);
          yield* writeText(event.block, text);
        }
      } else {
        yield* writeText(event.block, event.text ?? event.original);
      }
      while (!failed && pending.length < concurrency) schedule();
    }
  } finally {
    void events.return().catch(() => {});
  }
}

export function translateStream(body, translate, signal, maxTextChars, report, cancel, finish, options = {}) {
  const events = streamEvents(body, signal, maxTextChars, report, options);
  const iterator = orderedFrames(groupParagraphs(events, options.chunkChars), translate, signal, options);
  let cancelled = false;
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (cancelled) return;
        if (done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(encoder.encode(value));
        }
      } catch (error) {
        if (cancelled) return;
        let code = /^BILINGUAL_[A-Z0-9_]+$/.test(error?.message) ? error.message : "BILINGUAL_STREAM_FAILED";
        if (signal.reason?.name === "TimeoutError") code = "BILINGUAL_REQUEST_TIMEOUT";
        report("stream_failure", { reason: code });
        cancel();
        finish();
        controller.enqueue(encoder.encode(frameFor({
          type: "error",
          error: { type: "api_error", message: code },
        })));
        controller.close();
      }
    },
    async cancel() {
      cancelled = true;
      cancel();
      await iterator.return();
      finish();
    },
  });
}
