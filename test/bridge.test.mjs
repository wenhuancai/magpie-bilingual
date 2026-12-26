import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearTranslations, listSessions, withDatabase } from "../src/translation-cache.mjs";
import { reviewResponse, sections, translationInput, translationResponse } from "./fixtures/translation.mjs";
import Plugin from "../index.mjs";
import { pageHandler } from "../src/page-service.mjs";
import { createBridge } from "../src/bridge.mjs";
import { configuration, validateGateway } from "../src/config.mjs";
import { createTranslator } from "../src/translator.mjs";
import { digest, protect, splitText, MemoryCache } from "../src/text.mjs";
import { StreamSegments } from "../src/stream-segments.mjs";
import { recordMetric, todayStats } from "../src/translation-stats.mjs";

const target = "codex/test";
const options = {
  gateway: "http://127.0.0.1:3425",
  targetModels: { test: target },
  translator: { baseURL: "https://translator.example/v1", trustedOrigins: ["https://translator.example"], model: "fixture", retries: 0 },
};
const message = (content = [{ type: "text", text: "Here is the result." }]) => ({
  id: "msg_fixture", type: "message", role: "assistant", model: target,
  content, stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 8 },
});
const frame = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
function streamResponse(events) {
  const bytes = new TextEncoder().encode(events.map(frame).join(""));
  return new Response(new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 3) controller.enqueue(bytes.slice(offset, offset + 3));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}
const textStream = (text = "Here is the result.") => [
  { type: "message_start", message: { ...message([]), stop_reason: null } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } },
  { type: "message_stop" },
];

async function fixture({ translate, upstream, config = {}, onMetric } = {}) {
  const calls = { translations: [], upstream: [], logs: [] };
  const bridge = await createBridge({ ...options, ...config }, async () => "synthetic-key", {
    logger: (line) => calls.logs.push(line), onMetric,
    fetcher: async (url, init) => {
      if (url.startsWith("https://translator.example/") || url.startsWith("https://api.deepseek.com/")) {
        const body = JSON.parse(init.body);
        calls.translations.push(body);
        if (translate) return translate(body, init);
        const english = body.messages[0].content.includes("to English.");
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: english
            ? translationInput(body.messages).source.replace(/请检查|检查/g, "Please inspect").replace(/你好朋友/g, "Hello friend").replace(/你好/g, "Hello")
            : translationInput(body.messages).source.replace("Here is the result.", "这是结果。") } }],
          usage: { prompt_tokens: 10, completion_tokens: 7 },
        });
      }
      calls.upstream.push({ body: JSON.parse(init.body), headers: init.headers, signal: init.signal });
      return upstream ? upstream(init) : Response.json(message());
    },
  });
  return {
    ...bridge, calls,
    request: (body = {}, headers = {}, signal) => bridge.fetch("https://bilingual.invalid/v1/messages", {
      method: "POST", headers, signal,
      body: JSON.stringify({ model: "test", max_tokens: 128, messages: [{ role: "user", content: "你好朋友" }], ...body }),
    }),
  };
}

test("the gateway receives Magpie's User-Agent without the caller's credentials", async () => {
  const instance = await fixture();
  await instance.request({}, {
    "user-agent": "magpie/1.2.3",
    authorization: "Bearer client-secret",
    "x-api-key": "caller-key",
  });
  const { headers } = instance.calls.upstream[0];
  assert.equal(headers.get("user-agent"), "magpie/1.2.3");
  assert.equal(headers.get("authorization"), "Bearer magpie-bilingual");
  assert.equal(headers.has("x-api-key"), false);
});

test("JSON roundtrip translates only user and assistant text", async () => {
  const instance = await fixture();
  const image = { type: "image", source: { type: "base64", data: "image-secret", media_type: "image/png" } };
  const toolResult = { type: "tool_result", tool_use_id: "tool-1", content: "不应翻译的日志" };
  const response = await instance.request({
    system: "中文 system 保持不变",
    messages: [{ role: "user", content: [image, { type: "text", text: "请检查 `/tmp/代码.js`", cache_control: { type: "ephemeral" } }, toolResult] }],
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).content[0].text, "这是结果。");
  const forwarded = instance.calls.upstream[0].body;
  assert.equal(forwarded.model, target);
  assert.equal(forwarded.system, "中文 system 保持不变");
  assert.deepEqual(forwarded.messages[0].content[0], image);
  assert.deepEqual(forwarded.messages[0].content[2], toolResult);
  assert.equal(forwarded.messages[0].content[1].text, "Please inspect `/tmp/代码.js`");
  assert.deepEqual(forwarded.messages[0].content[1].cache_control, { type: "ephemeral" });
  assert.ok(!JSON.stringify(instance.calls.translations).includes("image-secret"));
  assert.ok(!JSON.stringify(instance.calls.translations).includes("代码.js"));
  assert.equal(instance.metrics.translation_call, 2);
});

test("preview shows translated text without sending messages or token counts to target", async () => {
  const instance = await fixture({ config: { previewInput: true, logLevel: "info" } });
  const image = { type: "image", source: { type: "base64", data: "image-secret", media_type: "image/png" } };
  const body = { system: "中文 system", messages: [{ role: "user", content: [
    image, { type: "text", text: "你好 `代码`" }, { type: "tool_result", tool_use_id: "tool-1", content: "秘密" },
  ] }] };
  const response = await instance.request(body);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = (await response.json()).content[0].text;
  assert.match(text, /Hello `代码`/);
  assert.match(text, /system:\n中文 system/);
  assert.match(text, /\[image，未显示\]/);
  assert.ok(!text.includes("image-secret"));
  assert.ok(!text.includes("秘密"));
  assert.equal(instance.calls.upstream.length, 0);
  assert.ok(!instance.calls.logs.join(" ").includes("Hello"));
  const count = await instance.fetch("https://bilingual.invalid/v1/messages/count_tokens", {
    method: "POST", body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "你好朋友" }] }),
  });
  assert.deepEqual(await count.json(), { input_tokens: 0 });
  assert.equal(instance.calls.translations.length, 1);
  assert.equal(instance.calls.upstream.length, 0);
});

test("streaming preview returns a valid event sequence without target calls", async () => {
  const instance = await fixture({ config: { previewInput: true } });
  const response = await instance.request({ stream: true });
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const events = (await response.text()).trim().split("\n\n").map((part) => JSON.parse(part.slice(part.indexOf("data: ") + 6)));
  assert.deepEqual(events.map((event) => event.type), ["message_start", "content_block_start", "content_block_delta",
    "content_block_stop", "message_delta", "message_stop"]);
  assert.match(events[2].delta.text, /Hello/);
  assert.equal(instance.calls.upstream.length, 0);
});

test("preview displays original text when translation is off", async () => {
  const instance = await fixture({ config: { previewInput: true, enable: false } });
  const response = await instance.request();
  assert.match((await response.json()).content[0].text, /user:\n你好/);
  assert.equal(instance.calls.translations.length, 0);
  assert.equal(instance.calls.upstream.length, 0);
});

for (const status of [401, 403, 429, 500, 503]) {
  test(`input HTTP ${status} blocks target model`, async () => {
    const instance = await fixture({ translate: () => new Response("private-error", { status }) });
    const response = await instance.request();
    assert.equal(response.status, status);
    assert.equal(instance.calls.upstream.length, 0);
    const body = await response.json();
    assert.equal(body.error.message, "BILINGUAL_TRANSLATOR_HTTP_" + status);
    assert.doesNotMatch(JSON.stringify(body), /private-error/);
  });
}

for (const text of ["", "你好", "lost placeholder", "__BP_corrupted_0__"]) {
  test(`invalid translator result is fail closed: ${text || "empty"}`, async () => {
    const instance = await fixture({ translate: () => translationResponse(text) });
    const response = await instance.request({ messages: [{ role: "user", content: "请检查 `file`" }] });
    assert.equal(response.status, 400);
    assert.equal(instance.calls.upstream.length, 0);
  });
}

test("output fallback is visible and strict output blocks", async () => {
  for (const outputFallback of ["english", "error"]) {
    const instance = await fixture({
      config: { outputFallback },
      translate: () => new Response("private", { status: 401 }),
    });
    const response = await instance.request({ messages: [{ role: "user", content: "Hello" }] });
    if (outputFallback === "english") {
      const body = await response.json();
      assert.match(body.content[0].text, /Here is the result/);
      assert.match(body.content[0].text, /翻译暂不可用/);
      assert.equal(response.headers.get("x-bilingual-translation-fallback"), "true");
    } else assert.equal(response.status, 401);
    assert.equal(instance.calls.upstream.length, 1);
  }
});

test("tools, thinking, signatures, usage and stop_reason remain identical", async () => {
  const original = message([
    { type: "thinking", thinking: "Private English reasoning", signature: "signed" },
    { type: "redacted_thinking", data: "opaque" },
    { type: "text", text: "Here is the result." },
    { type: "tool_use", id: "tool-1", name: "shell", input: { command: "echo 中文" } },
  ]);
  original.stop_reason = "tool_use";
  const instance = await fixture({ upstream: () => Response.json(original) });
  const result = await (await instance.request()).json();
  assert.deepEqual(result, { ...original, content: original.content.map((block) => block.type === "text" ? { ...block, text: "这是结果。" } : block) });
});

test("Codex context changes preserve current instructions while reusing only the translated request", async () => {
  const instance = await fixture({ config: { outputTranslation: false } });
  const headers = { "x-magpie-session": "codex" };
  const aborted = "<turn_aborted>中断信息</turn_aborted>";
  for (const cwd of ["/first", "/second"]) {
    const rules = "# AGENTS.md instructions for " + cwd + "\r\n\r\n<INSTRUCTIONS>\r\n内部规则\r\n</INSTRUCTIONS>";
    const environment = "<environment_context><cwd>" + cwd + "</cwd></environment_context>";
    const prefix = rules + environment + "\r\n\r\n";
    const content = [{ type: "text", text: aborted }, { type: "text", text: prefix + "请检查" }];
    const response = await instance.request({ messages: [{ role: "user", content }] }, headers);
    assert.equal(response.status, 200);
    assert.deepEqual(instance.calls.upstream.at(-1).body.messages[0].content,
      [content[0], { type: "text", text: prefix + "Please inspect" }]);
  }
  assert.deepEqual(instance.calls.translations.map(({ messages }) => translationInput(messages)), [{ source: "请检查" }]);
});

test("Codex instructions without a directory bypass review both alone and before a question", async () => {
  const rules = "# AGENTS.md instructions\n\n<INSTRUCTIONS>\n内部规则\n\n请勿提交。\n</INSTRUCTIONS>";
  const environment = "<environment_context>工作区</environment_context>";
  const instance = await fixture({
    config: { outputTranslation: false },
    translate: ({ messages }) => translationInput(messages).source === "请检查"
      ? translationResponse("Please inspect") : translationResponse(""),
  });
  for (const parts of [[rules, environment, "请检查"], [rules + environment + "\n请检查"]]) {
    const content = parts.map((text) => ({ type: "text", text }));
    const response = await instance.request({ messages: [{ role: "user", content }] }, { "x-magpie-session": "codex" });
    assert.equal(response.status, 200);
    assert.deepEqual(instance.calls.upstream.at(-1).body.messages[0].content,
      content.map(({ type, text }) => ({ type, text: text.replace("请检查", "Please inspect") })));
  }
  assert.deepEqual(instance.calls.translations.map(({ messages }) => translationInput(messages)), [{ source: "请检查" }]);
});

test("Codex delegation and ordinary instructions remain translatable while quoted environment examples stay intact", async () => {
  const instance = await fixture({ config: { outputTranslation: false } });
  for (const content of [
    "<codex_delegation>\n  <input>请检查</input>\n</codex_delegation>",
    "<instructions>请检查</instructions>",
    "~~~xml\n内部示例\n<environment_context>私有数据</environment_context>\n内部示例\n~~~\n请检查",
  ]) {
    const response = await instance.request({ messages: [{ role: "user", content }] });
    assert.equal(response.status, 200);
    assert.equal(instance.calls.upstream.at(-1).body.messages[0].content, content.replace("请检查", "Please inspect"));
  }
  assert.doesNotMatch(JSON.stringify(instance.calls.translations), /内部示例|私有数据/);
});

test("streamed Codex environment and agent blocks stay intact across blank lines", async () => {
  const context = "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nPrivate rules.\n\nMore rules.\n</INSTRUCTIONS>\n"
    + "# AGENTS.md instructions for /project\n\n<INSTRUCTIONS>\nProject rules.\n\nMore rules.\n</INSTRUCTIONS>\n"
    + "<environment_context>\nHidden.\n\nHidden.\n</environment_context>\n";
  const instance = await fixture({ upstream: () => streamResponse(textStream(context + "Here is the result.")) });
  const events = readEvents(await (await instance.request(streamRequest)).text());
  assert.equal(deltas(events).join(""), context + "这是结果。");
  assert.deepEqual(instance.calls.translations.map(({ messages }) => translationInput(messages).source), ["Here is the result."]);
});

test("session-scoped history and cache survive tool loops without role mixing", async () => {
  const instance = await fixture();
  const first = await (await instance.request({}, { "x-magpie-session": "session-one" })).json();
  await instance.request({ messages: [
    { role: "assistant", content: first.content },
    { role: "user", content: "你好朋友" },
  ] }, { "x-magpie-session": "session-one" });
  assert.equal(instance.calls.upstream[1].body.messages[0].content[0].text, "Here is the result.");
  assert.equal(instance.calls.translations.length, 2);
  await instance.request({ messages: [
    { role: "assistant", content: first.content },
    { role: "user", content: "Hello" },
  ] }, { "x-magpie-session": "another-session" });
  assert.equal(instance.calls.upstream[2].body.messages[0].content[0].text, "这是结果。");
  assert.equal(instance.metrics.history_miss, 1);
  assert.ok(!instance.calls.logs.join("").includes("session-one"));
});

test("disabled bridge retains request text and skips translators", async () => {
  const instance = await fixture({ config: { enable: false } });
  const response = await instance.request();
  assert.equal(instance.calls.upstream[0].body.messages[0].content, "你好朋友");
  assert.equal(instance.calls.translations.length, 0);
  assert.equal((await response.json()).content[0].text, "Here is the result.");
});

test("upstream HTTP errors pass through without output translation", async () => {
  const instance = await fixture({ upstream: () => new Response("upstream-error", { status: 429 }) });
  const response = await instance.request({ messages: [{ role: "user", content: "Hello" }] });
  assert.equal(response.status, 429);
  assert.equal(await response.text(), "upstream-error");
  assert.equal(instance.calls.translations.length, 0);
});

test("SSE translates complete blocks and preserves nontext events", async () => {
  const events = textStream();
  events.splice(4, 0,
    { type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "reasoning" } },
    { type: "content_block_delta", index: 1, delta: { type: "signature_delta", signature: "opaque" } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tool-1", name: "shell", input: {} } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"cmd":"pwd"}' } },
    { type: "content_block_stop", index: 2 },
    { type: "content_block_start", index: 3, content_block: { type: "text", text: "Here is " } },
    { type: "content_block_delta", index: 3, delta: { type: "text_delta", text: "the result." } },
    { type: "content_block_stop", index: 3 });
  const instance = await fixture({ upstream: () => streamResponse(events) });
  const response = await instance.request({ stream: true });
  const raw = await response.text();
  const result = raw.split("\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5)));
  assert.equal(result.at(-1).type, "message_stop");
  assert.deepEqual(result.filter((event) => event.delta?.type === "text_delta").map((event) => event.delta.text), ["这是结果。", "这是结果。"]);
  assert.deepEqual(result.filter((event) => [1, 2].includes(event.index)), events.filter((event) => [1, 2].includes(event.index)));
  assert.deepEqual(result[0], events[0]);
});

test("truncated and unknown SSE fail explicitly without forged message_stop", async () => {
  for (const events of [textStream().slice(0, -1), [...textStream().slice(0, 1), { type: "unknown_event" }]]) {
    const instance = await fixture({ upstream: () => streamResponse(events) });
    const result = await (await instance.request({ stream: true })).text();
    assert.match(result, /BILINGUAL_SSE_(TRUNCATED|UNKNOWN_EVENT)/);
    assert.ok(!result.includes("event: message_stop"));
  }
});

test("SSE upstream error is preserved even during buffered text", async () => {
  const error = { type: "error", error: { type: "overloaded_error", message: "fixture" } };
  const instance = await fixture({ upstream: () => streamResponse([...textStream().slice(0, 3), error]) });
  const result = await (await instance.request({ stream: true })).text();
  assert.ok(result.includes(frame(error)));
  assert.ok(!result.includes("event: message_stop"));
});

test("abort during input translation causes zero target calls", async () => {
  const aborter = new AbortController();
  const instance = await fixture({ translate: async (_body, init) => {
    aborter.abort();
    init.signal.throwIfAborted();
  } });
  const response = await instance.request({}, {}, aborter.signal);
  assert.equal(response.status, 400);
  assert.equal(instance.calls.upstream.length, 0);
});

test("stream reader cancellation reaches the target AbortSignal", async () => {
  const instance = await fixture({ upstream: () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(frame(textStream()[0]))); },
  }), { headers: { "content-type": "text/event-stream" } }) });
  const response = await instance.request({ stream: true });
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(instance.calls.upstream[0].signal.aborted, true);
});

test("configuration rejects secrets in options, unsafe origins and recursive routes", async () => {
  for (const invalid of [
    { translator: { apiKey: "not-allowed" } },
    { translator: { baseURL: "http://127.0.0.1" } },
    { translator: { baseURL: "https://evil.example" } },
    { gateway: "http://example.com" },
    { targetModels: { test: "bilingual/test" } },
    { targetModels: { test: "group/auto" } },
    { timeoutMs: -1 },
    { logLevel: "unknown" },
    { persistentCache: "true" },
    { cacheMaxMiB: 0 },
    { sessionIdleDays: -1 },
  ]) await assert.rejects(configuration(invalid));
});

test("text protection preserves paths, nested JSON, commands, secrets and identifiers", () => {
  for (const original of [
    "请检查 /Users/example/代码.js，HTTP 502，变量 fooBar 与 snake_case。",
    '检查 {"outer":{"inner":"中文"},"items":[1,2]}',
    "请运行\nnpm run test -- --watch\n然后继续",
    "代码\n```js\nconst foo = '中文';\n```\n完成",
    "查看 https://example.com/path 和 `inline`，sk-1234567890abcdefghijklmnop",
    "Emoji 🐦 and $PATH and 123e4567-e89b-12d3-a456-426614174000",
  ]) {
    const protectedText = protect(original);
    assert.equal(protectedText.restore(protectedText.masked), original);
    assert.ok(!protectedText.masked.includes("代码.js"));
    assert.ok(!protectedText.masked.includes("sk-1234"));
  }
});

test("placeholder loss or duplication is rejected", () => {
  const protectedText = protect("请检查 `file`");
  assert.throws(() => protectedText.restore("Translation"));
  assert.throws(() => protectedText.restore(protectedText.masked + protectedText.masked));
});

test("chunking preserves placeholders and Unicode", () => {
  const text = protect("你好🐦".repeat(200) + " `file.js` " + "world ".repeat(100)).masked;
  const parts = splitText(text, 100);
  assert.equal(parts.join(""), text);
  assert.ok(parts.every((part) => !/[\uD800-\uDBFF]$/.test(part)));
});

test("bounded memory cache evicts entries and disabled cache stores nothing", () => {
  const cache = new MemoryCache(1000, 1);
  cache.set("a", "first");
  cache.set("b", "second");
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.get("b"), "second");
  const disabled = new MemoryCache(0, 1);
  disabled.set("secret", "value");
  assert.equal(disabled.get("secret"), undefined);
});

test("translator concurrency bound and usage accounting", async () => {
  const config = await configuration({ ...options, translator: { ...options.translator, concurrency: 2 } });
  let active = 0;
  let maximum = 0;
  const translator = createTranslator(config, async () => "fixture", async () => {
    active++;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return translationResponse("Hello");
  });
  await Promise.all(Array.from({ length: 10 }, () => translator("你好朋友", "en", AbortSignal.timeout(1000))));
  assert.equal(maximum, 2);
});

test("translation timeout blocks target and bounded retry recovers from 429", async () => {
  const timed = await fixture({
    config: { translator: { ...options.translator, timeoutMs: 100 } },
    translate: (_body, init) => new Promise((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fixture deadline")), 200);
      init.signal.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal.reason); }, { once: true });
    }),
  });
  const expired = await timed.request();
  assert.equal(expired.status, 504);
  assert.equal((await expired.json()).error.message, "BILINGUAL_TRANSLATOR_TIMEOUT");
  assert.equal(timed.calls.upstream.length, 0);
  let attempts = 0;
  const recovered = await fixture({
    config: { outputTranslation: false, translator: { ...options.translator, retries: 1 } },
    translate: () => ++attempts === 1 ? new Response("", { status: 429 })
      : translationResponse("Hello"),
  });
  await (await recovered.request()).text();
  assert.equal(attempts, 2);
  assert.deepEqual(recovered.calls.translations[0].messages, recovered.calls.translations[1].messages);
  assert.equal(recovered.calls.upstream.length, 1);
});

test("authentication failures are not retried", async () => {
  const instance = await fixture({ config: { translator: { ...options.translator, retries: 3 } },
    translate: () => new Response("", { status: 401 }) });
  await instance.request();
  assert.equal(instance.calls.translations.length, 1);
});

test("long Retry-After stops early and network failures identify the failing service", async () => {
  const limited = await fixture({ config: { translator: { ...options.translator, retries: 2 } },
    translate: () => new Response("busy", { status: 429, headers: { "retry-after": "120" } }) });
  assert.equal((await limited.request()).status, 429);
  assert.equal(limited.calls.translations.length, 1);
  const failed = () => { throw new TypeError("private network details"); };
  for (const [service, cause] of [["translate", "TRANSLATOR"], ["upstream", "GATEWAY"]]) {
    const instance = await fixture({ [service]: failed });
    const response = await instance.request();
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.message, "BILINGUAL_" + cause + "_NETWORK");
    assert.doesNotMatch(instance.calls.logs.join(""), /private network details/);
  }
});

test("long inputs share credentials, cap concurrent requests and reorder completed chunks", { timeout: 3000 }, async () => {
  const config = await configuration({ ...options, translator: { ...options.translator, concurrency: 2, chunkChars: 100 } });
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  let keys = 0;
  let calls = 0;
  let active = 0;
  let peak = 0;
  const translate = createTranslator(config, async () => { keys++; return "fixture"; }, async (_, init) => {
    const { source } = translationInput(JSON.parse(init.body).messages);
    peak = Math.max(peak, ++active);
    calls++;
    if (source.includes("aaa")) await first.promise;
    if (source.includes("bbb")) second.resolve();
    active--;
    return translationResponse(source.trim().replace("检查", "Check"));
  });
  const text = [..."abcd"].map((letter) => "检查 " + letter.repeat(70)).join("\n");
  const output = translate(text, "en", AbortSignal.timeout(2000));
  await second.promise;
  first.resolve();
  assert.equal(await output, text.replaceAll("检查", "Check"));
  assert.deepEqual([peak, keys, calls], [2, 1, 4]);
});

test("a failed input chunk aborts running siblings and stops the queue", { timeout: 3000 }, async () => {
  const config = await configuration({ ...options, translator: { ...options.translator, concurrency: 2, chunkChars: 100 } });
  const signals = [];
  const translate = createTranslator(config, async () => "fixture", async (_, { signal }) => {
    signals.push(signal);
    if (signals.length === 2) return new Response("", { status: 403 });
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  await assert.rejects(translate("请检查".repeat(150), "en", AbortSignal.timeout(2000)), /HTTP_403/);
  assert.equal(signals.length, 2);
  assert.ok(signals[0].aborted);
});

test("long text is chunked and translations preserve chunk separators", async () => {
  const config = await configuration({ ...options, translator: { ...options.translator, chunkChars: 100 } });
  let count = 0;
  const translator = createTranslator(config, async () => "fixture", async (_url, init) => {
    count++;
    const text = translationInput(JSON.parse(init.body).messages).source.replaceAll("你好", "hello");
    return translationResponse(text.trim());
  });
  const result = await translator("你好 ".repeat(200), "en", AbortSignal.timeout(2000));
  assert.ok(count > 1);
  assert.ok(!result.includes("hellohello"));
  assert.equal(result, "hello ".repeat(200));
});

test("unknown models and recursion markers fail before translation", async () => {
  const instance = await fixture();
  assert.equal((await instance.request({ model: "unconfigured" })).status, 400);
  assert.equal((await instance.request({}, { "x-bilingual-depth": "1" })).status, 400);
  assert.equal(instance.calls.translations.length, 0);
  assert.equal(instance.calls.upstream.length, 0);
});

test("system translation is opt in and code-only text does not call translator", async () => {
  const instance = await fixture({ config: { translateSystem: true, outputTranslation: false } });
  await (await instance.request({ system: "你好朋友", messages: [{ role: "user", content: '```js\nconst text = "中文";\n```' }] })).text();
  assert.equal(instance.calls.translations.length, 1);
  assert.equal(instance.calls.upstream[0].body.system, "Hello friend");
  assert.equal(instance.calls.upstream[0].body.messages[0].content, '```js\nconst text = "中文";\n```');
});

test("SSE fallback is visible and citations are conservatively passed through", async () => {
  const instance = await fixture({
    upstream: () => streamResponse(textStream()),
    translate: () => new Response("", { status: 500 }),
  });
  const text = await (await instance.request({ stream: true, messages: [{ role: "user", content: "Hello" }] })).text();
  assert.match(text, /翻译暂不可用/);
  assert.match(text, /message_stop/);
  const events = textStream();
  events.splice(3, 0, { type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation: { type: "char_location", start_char_index: 0, end_char_index: 4 } } });
  const cited = await fixture({ upstream: () => streamResponse(events) });
  const raw = await (await cited.request({ stream: true, messages: [{ role: "user", content: "Hello" }] })).text();
  assert.equal(raw, events.map(frame).join(""));
  assert.equal(cited.calls.translations.length, 0);
});

test("aborting a queued translation does not leak concurrency capacity", async () => {
  const config = await configuration({ ...options, translator: { ...options.translator, concurrency: 1 } });
  let unblock;
  let count = 0;
  const translator = createTranslator(config, async () => "fixture", async () => {
    if (++count === 1) await new Promise((resolve) => { unblock = resolve; });
    return translationResponse("Hello");
  });
  const first = translator("你好朋友", "en", AbortSignal.timeout(2000));
  await new Promise((resolve) => setImmediate(resolve));
  const controller = new AbortController();
  const queued = translator("你好朋友", "en", controller.signal);
  controller.abort();
  await assert.rejects(queued);
  unblock();
  await first;
  assert.equal(await translator("你好朋友", "en", AbortSignal.timeout(2000)), "Hello");
});

test("unfenced code and Chinese string literals never reach translation service", async () => {
  for (const source of [
    'const label = "中文";\nif (label) {\n  console.log("错误", label);\n}',
    'def greet(name):\n    print("你好", name)\n    return "完成"',
    'function greet() {\n  return "中文";\n}',
    'console.log("中文")',
    'outer(inner("中文"))',
  ]) {
    const instance = await fixture({ config: { outputTranslation: false } });
    const response = await instance.request({ messages: [{ role: "user", content: source }] });
    await response.text();
    assert.equal(instance.calls.translations.length, 0);
    assert.equal(instance.calls.upstream[0].body.messages[0].content, source);
  }
  const instance = await fixture({ config: { outputTranslation: false } });
  await (await instance.request({ messages: [{ role: "user", content: '请检查 console.log("中文")' }] })).text();
  assert.equal(instance.calls.upstream[0].body.messages[0].content, 'Please inspect console.log("中文")');
  assert.ok(!instance.calls.translations.some(({ messages }) => translationInput(messages).source.includes("中文")));
  const nested = protect('请检查 outer(inner("中文"))');
  assert.equal(nested.restore(nested.masked), '请检查 outer(inner("中文"))');
  assert.ok(!nested.masked.includes("outer"));
});

test("output code-only blocks pass through byte for byte", async () => {
  const source = '```js\nconsole.log("English and 中文");\n```\n';
  const instance = await fixture({ upstream: () => Response.json(message([{ type: "text", text: source }])) });
  const response = await instance.request({ messages: [{ role: "user", content: "Hello" }] });
  assert.equal((await response.json()).content[0].text, source);
  assert.equal(instance.calls.translations.length, 0);
});

test("provider declares Anthropic model and isolated fetch, and validates loopback gateway URLs", async () => {
  const hooks = await Plugin({}, { gateway: "http://127.0.0.1:3425", targetModels: { test: "codex/gpt-test" } });
  const config = {};
  await hooks.config(config);
  assert.equal(config.provider.bilingual.npm, "@ai-sdk/anthropic");
  assert.ok(config.provider.bilingual.models.test);
  assert.equal(typeof (await hooks.auth.loader()).fetch, "function");
  for (const address of [
    "https://example.com", "http://localhost", "http://127.0.0.1@evil.test",
    "http://127.0.0.1/path", "http://127.0.0.1?next=evil", "ftp://127.0.0.1",
  ]) {
    assert.throws(() => validateGateway(address));
  }
  assert.equal(validateGateway("http://[::1]:3425"), "http://[::1]:3425");
});

test("DeepSeek Flash translates Markdown prose and skips chunks without source-language text", async () => {
  const config = await configuration({ translator: { model: "deepseek-flash", chunkChars: 100, retries: 0 } });
  const calls = [];
  const translate = createTranslator(config, async () => "test", async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const content = translationInput(body.messages).source.replace("标题", "Heading").replace("检查", "Check");
    return translationResponse(content);
  });
  const prefix = "Already in English. ".repeat(5) + "\n";
  const result = await translate(prefix + "# 标题\n* 检查 `git status`", "en", AbortSignal.timeout(1000));
  assert.equal(result, prefix + "# Heading\n* Check `git status`");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.deepseek.com/chat/completions");
  assert.deepEqual(calls[0].body.thinking, { type: "disabled" });
  assert.doesNotMatch(translationInput(calls[0].body.messages).source, /git status|Already/);
  const first = "检查".repeat(32) + "。";
  assert.equal(splitText(first + "继续".repeat(32), 100)[0], first);
});


const streamRequest = { stream: true, messages: [{ role: "user", content: "Hello" }] };
const readEvents = (text) => text.split("\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5)));
const deltas = (events) => events.filter((event) => event.delta?.type === "text_delta").map((event) => event.delta.text);

test("greetings and Chinese replies with product names bypass translation while mixed prose is translated", async () => {
  const context = "<environment_context>本地设置</environment_context>\n";
  const chinese = "请使用 React Native、GitHub、Node.js 和 DeepSeek Flash 检查 \x60app.js\x60。";
  const instance = await fixture({ upstream: () => streamResponse(textStream("Hello!\n\n" + chinese)) });
  const messages = [{ role: "user", content: context + " 谢谢！\n" }];
  const result = await instance.request({ messages, stream: true }, { "x-magpie-session": "local" });
  assert.equal(deltas(readEvents(await result.text())).join(""), "你好！\n\n" + chinese);
  assert.equal(instance.calls.upstream[0].body.messages[0].content, context + " Thank you!\n");
  assert.equal(instance.calls.translations.length, 0);
  const mixed = await fixture({ translate: () => translationResponse("检查好了。不要推送。"),
    upstream: () => streamResponse(textStream("检查好了。Do not push.")) });
  assert.equal(deltas(readEvents(await (await mixed.request(streamRequest)).text())).join(""), "检查好了。不要推送。");
  assert.equal(mixed.calls.translations.length, 1);
});

test("grouped paragraphs preserve separators across SSE frames and only share masked context within a block", async () => {
  const events = textStream("See \x60private.txt\x60 for details.\n\n");
  events.splice(3, 0, textStream(" It contains notes.\r\n\r\n")[2], textStream("The notes are short.")[2]);
  events.splice(-2, 0, ...textStream("It contains notes.").slice(1, 4).map((event) => ({ ...event, index: 1 })));
  const instance = await fixture({ upstream: () => streamResponse(events), translate: ({ messages }) => {
    const { source } = translationInput(messages);
    if (source.startsWith("See")) return translationResponse(source.replace("See", "查看").replace(" for details.", "。"));
    return translationResponse(source.includes("\n") ? "它包含备注。\n\n备注很短。" : "其中有说明。");
  } });
  const output = await (await instance.request(streamRequest)).text();
  assert.deepEqual(deltas(readEvents(output)), ["查看 \x60private.txt\x60。\n\n", " 它包含备注。\r\n\r\n", "备注很短。", "其中有说明。"]);
  const inputs = instance.calls.translations.map(({ messages }) => translationInput(messages));
  assert.equal(inputs.length, 3);
  assert.deepEqual(inputs[1], { source: "It contains notes.\n\nThe notes are short.", before: "See […] for details." });
  assert.equal(inputs[2].before, undefined);
  assert.doesNotMatch(JSON.stringify(inputs), /private\.txt/);
});

test("context-dependent output cannot reuse a translation from a different paragraph", async () => {
  let subject = "The build";
  const instance = await fixture({
    upstream: () => streamResponse(textStream(subject + " is ready.\n\nIt is complete.")),
    translate: ({ messages }) => {
      const { before } = translationInput(messages);
      if (!before) return translationResponse("准备就绪。");
      return translationResponse(before.includes("build") ? "构建已完成。" : "审查已完成。");
    },
  });
  for (const [name, expected] of [["The build", "构建已完成。"], ["The review", "审查已完成。"], ["The build", "构建已完成。"]]) {
    subject = name;
    const result = await instance.request(streamRequest, { "x-magpie-session": "context" });
    assert.equal(deltas(readEvents(await result.text())).at(-1), expected);
  }
  assert.equal(instance.calls.translations.length, 4);
});

test("a paused stream releases a short second paragraph and retains the pending read", { timeout: 3000 }, async () => {
  const events = textStream("Here is the result.\n\nThe build passed.\n\n");
  const encoder = new TextEncoder();
  let resume;
  const instance = await fixture({
    upstream: () => new Response(new ReadableStream({
      start(controller) {
        const send = (event) => controller.enqueue(encoder.encode(frame(event)));
        events.slice(0, 3).forEach(send);
        resume = () => {
          send(textStream("All tests passed.")[2]);
          events.slice(3).forEach(send);
          controller.close();
        };
      },
    }), { headers: { "content-type": "text/event-stream" } }),
    translate: ({ messages }) => {
      const { source } = translationInput(messages);
      if (source.includes("build")) return translationResponse("构建通过。");
      return translationResponse(source.includes("tests") ? "测试通过。" : "这是结果。");
    },
  });
  const response = await instance.request(streamRequest);
  let output = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    output += chunk;
    if (chunk.includes("构建通过。")) resume();
  }
  assert.deepEqual(deltas(readEvents(output)), ["这是结果。\n\n", "构建通过。\n\n", "测试通过。"]);
});

test("an incomplete grouped translation is split and never cached", async () => {
  const text = "Project status.\n\nThe build passed.\n\nThe tests failed.";
  const instance = await fixture({ upstream: () => streamResponse(textStream(text)), translate: ({ messages }) => {
    const { source } = translationInput(messages);
    if (source.includes("\n")) return translationResponse("漏了一段。");
    if (source.includes("build")) return translationResponse("构建通过。");
    return translationResponse(source.includes("tests") ? "测试失败。" : "项目状态。");
  } });
  for (let i = 0; i < 2; i++) {
    const result = await instance.request(streamRequest, { "x-magpie-session": "group" });
    assert.deepEqual(deltas(readEvents(await result.text())), ["项目状态。\n\n", "构建通过。\n\n", "测试失败。"]);
  }
  assert.equal(instance.calls.translations.length, 5);
});

const deepSeek = { model: "deepseek-flash", retries: 0 };
const deepSeekDelta = (content) => ({ choices: [{ delta: { content }, finish_reason: null }] });
const deepSeekStop = { choices: [{ delta: {}, finish_reason: "stop" }] };

function translationStream() {
  let controller;
  const response = new Response(new ReadableStream({
    start(stream) { controller = stream; },
  }), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
  function send(event) {
    const data = typeof event === "string" ? event : JSON.stringify(event);
    const bytes = new TextEncoder().encode(": keepalive\r\n\r\ndata: " + data + "\r\n\r\n");
    for (let i = 0; i < bytes.length; i += 2) controller.enqueue(bytes.slice(i, i + 2));
  }
  return { response, send, close: () => controller.close() };
}

test("DeepSeek buffers a full paragraph, preserves order and caches only validated output", { timeout: 3000 }, async () => {
  const first = translationStream();
  const second = translationStream();
  const instance = await fixture({
    config: { translator: deepSeek },
    upstream: (init) => JSON.parse(init.body).stream
      ? streamResponse(textStream(" First.\n\nSecond.\n\nFirst.")) : Response.json(message([])),
    translate: ({ messages }) => translationInput(messages).source === "First." ? first.response : second.response,
  });
  const headers = { "x-magpie-session": "live" };
  const response = await instance.request(streamRequest, headers);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  second.send(deepSeekDelta("第二段。"));
  second.send(deepSeekStop);
  second.send("[DONE]");
  first.send({ choices: [{ delta: { reasoning_content: "private" } }] });
  first.send(deepSeekDelta(" 第一 "));
  let output = (await reader.read()).value;
  let released = false;
  const pending = reader.read().then(({ value }) => { released = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(released, false);
  first.send(deepSeekDelta("段。 "));
  first.send(deepSeekStop);
  first.send({ choices: [], usage: { prompt_tokens: 23, completion_tokens: 4 } });
  first.send("[DONE]");
  output += await pending;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    output += value;
  }
  assert.doesNotMatch(output, /private|初稿|修正|<final>/);
  const full = deltas(readEvents(output)).join("");
  assert.deepEqual(deltas(readEvents(output)), [" 第一 段。\n\n", "第二段。\n\n", "第一 段。"]);
  assert.equal(full, " 第一 段。\n\n第二段。\n\n第一 段。");
  assert.equal(instance.metrics.promptTokens, 23);
  assert.equal(instance.metrics.completionTokens, 4);
  assert.equal(instance.calls.translations.length, 2);
  for (const body of instance.calls.translations) {
    assert.equal(body.stream, true);
    assert.equal(body.stream_options.include_usage, true);
  }
  const replay = await instance.request(streamRequest, headers);
  assert.equal(deltas(readEvents(await replay.text())).join(""), full);
  assert.equal(instance.calls.translations.length, 2);
  await instance.request({ messages: [{ role: "assistant", content: full }] }, headers);
  assert.equal(instance.calls.upstream.at(-1).body.messages[0].content, " First.\n\nSecond.\n\nFirst.");
});

test("DeepSeek streaming retries an invalid direct reply with a complete review", async () => {
  const attempts = [];
  const instance = await fixture({
    config: { translator: { ...deepSeek, retries: 1 } },
    upstream: () => streamResponse(textStream("Do not deploy.")),
    translate: ({ messages, stream }) => {
      const attempt = translationStream();
      attempts.push({ messages, stream });
      if (attempts.length === 1) attempt.send(deepSeekDelta("允许部署。"));
      else {
        const review = sections("禁止部署。", "允许部署。", "Restore negation");
        attempt.send(deepSeekDelta(review.slice(0, 16)));
        attempt.send(deepSeekDelta(review.slice(16)));
      }
      attempt.send(deepSeekStop);
      attempt.send("[DONE]");
      attempt.close();
      return attempt.response;
    },
  });
  const result = await (await instance.request(streamRequest)).text();
  assert.deepEqual(deltas(readEvents(result)), ["禁止部署。"]);
  assert.doesNotMatch(result, /允许部署|Restore negation|<review>/);
  assert.deepEqual(attempts.map(({ stream }) => stream), [true, true]);
  assert.equal(attempts[0].messages[1].content, "Do not deploy.");
  assert.match(translationInput(attempts[1].messages).retry, /negations/);
});

test("incomplete or invalid DeepSeek output cannot replay a prefix, leak markers or poison the cache", async () => {
  for (const failure of ["truncated", "invalid", "length"]) {
    const stream = translationStream();
    stream.send(deepSeekDelta("部分"));
    if (failure === "invalid") stream.send(deepSeekDelta("__BP_bad_9__"));
    if (failure !== "truncated") {
      stream.send(failure === "length" ? { choices: [{ delta: {}, finish_reason: "length" }] } : deepSeekStop);
      stream.send("[DONE]");
    }
    stream.close();
    let calls = 0;
    const instance = await fixture({
      config: { translator: deepSeek }, upstream: () => streamResponse(textStream()),
      translate: () => ++calls === 1 ? stream.response : translationResponse("完整译文。"),
    });
    const headers = { "x-magpie-session": "failure" };
    const result = await (await instance.request(streamRequest, headers)).text();
    assert.equal(deltas(readEvents(result)).join(""), "Here is the result.\n\n[翻译暂不可用，以上为原文。]");
    assert.equal(calls, 1);
    const retry = await (await instance.request(streamRequest, headers)).text();
    assert.deepEqual(deltas(readEvents(retry)), ["完整译文。"]);
    assert.equal(calls, 2);
  }
});

test("structured and qualified replies wait for a validated final", async () => {
  for (const text of ["Do not deploy.", "Run \x60git status\x60.", "Found 12 errors.", "# Settings"]) {
    const instance = await fixture({
      config: { translator: deepSeek }, upstream: () => streamResponse(textStream(text)),
      translate: () => translationResponse("已部署。"),
    });
    const result = await (await instance.request(streamRequest)).text();
    assert.equal(instance.calls.translations[0].stream, true);
    assert.ok(!result.includes("已部署。"));
    assert.match(result, /翻译暂不可用/);
  }
});

test("cancelling after a DeepSeek delta aborts both streams", { timeout: 3000 }, async () => {
  const stream = translationStream();
  const started = Promise.withResolvers();
  const instance = await fixture({
    config: { translator: deepSeek, cacheEntries: 0 }, upstream: () => streamResponse(textStream()),
    translate: (_body, init) => {
      started.resolve(init.signal);
      return stream.response;
    },
  });
  stream.send(deepSeekDelta("部分"));
  const reader = (await instance.request(streamRequest)).body.pipeThrough(new TextDecoderStream()).getReader();
  await reader.read();
  const translationSignal = await started.promise;
  await new Promise((resolve) => setImmediate(resolve));
  await reader.cancel();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(translationSignal.aborted);
  assert.ok(instance.calls.upstream[0].signal.aborted);
});

for (const mode of ["fast", "balanced", "quality"]) {
  const separator = "\n\n";
  test("legacy " + mode + " emits validated paragraphs early and restores the whole assistant turn", { timeout: 3000 }, async () => {
    const events = textStream("Here is the result." + separator);
    const encoder = new TextEncoder();
    let send;
    let finish;
    const instance = await fixture({
      config: { streamMode: mode },
      upstream: (init) => !JSON.parse(init.body).stream ? Response.json(message([])) : new Response(new ReadableStream({
        start(controller) {
          send = (event) => controller.enqueue(encoder.encode(frame(event)));
          finish = () => controller.close();
          events.slice(0, 3).forEach(send);
        },
      }), { headers: { "content-type": "text/event-stream" } }),
    });
    const headers = { "x-magpie-session": "stream-test" };
    const response = await instance.request(streamRequest, headers);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let output = "";
    while (!output.includes("这是结果。")) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      output += value;
    }
    assert.equal(instance.calls.translations.length, 1);
    assert.ok(!output.includes("content_block_stop"));
    send(textStream()[2]);
    events.slice(3).forEach(send);
    finish();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      output += value;
    }
    const result = readEvents(output);
    assert.equal(result.filter((event) => event.type === "content_block_start").length, 1);
    assert.equal(result.filter((event) => event.type === "content_block_stop").length, 1);
    const combined = deltas(result).join("");
    assert.equal(combined, "这是结果。" + separator + "这是结果。");
    assert.equal(result.at(-1).type, "message_stop");
    const followUp = await instance.request({ messages: [{ role: "assistant", content: combined }] }, headers);
    assert.equal(instance.calls.upstream[1].body.messages[0].content, "Here is the result." + separator + "Here is the result.");
    await followUp.body.cancel();
  });
}

test("streaming groups sentences by paragraph even when the opening arrives early", async () => {
  const events = textStream("The gateway is ready.");
  events.splice(3, 0, ...[" The", " build succeeded. ", "All tests passed.\n\n", "Next. ", "Done."]
    .map((text) => textStream(text)[2]));
  const nextBlock = textStream("One. ").slice(1, 4);
  nextBlock.splice(2, 0, textStream("Two.")[2]);
  events.splice(-2, 0, ...nextBlock.map((event) => ({ ...event, index: 1 })));
  const instance = await fixture({
    upstream: () => streamResponse(events),
    translate: () => translationResponse("译文。"),
  });
  const output = await (await instance.request(streamRequest)).text();
  assert.deepEqual(instance.calls.translations.map((body) => translationInput(body.messages).source), [
    "The gateway is ready. The build succeeded. All tests passed.", "Next. Done.", "One. Two.",
  ]);
  assert.deepEqual(deltas(readEvents(output)), ["译文。\n\n", "译文。", "译文。"]);
});

test("streaming keeps complete batches and technical openings together", () => {
  for (const line of [
    "Ready. All tests passed.", "Ready. Done. ", "See Fig. ", "Ask Dr. ", "Version 3.14 ",
    "    Indented code. ", "git commit -m 'One. ", "Use \x60one. ", "1. First. ", "| One. ",
  ]) {
    const segments = new StreamSegments();
    assert.deepEqual([...segments.append(line)], []);
    assert.equal(segments.tail(), line);
  }
  const segments = new StreamSegments();
  assert.deepEqual([...segments.append("Ready. Done.\n\nNext. ")], ["Ready. Done.\n\n"]);
  assert.equal(segments.tail(), "Next. ");
});

test("long prose starts early after closed emphasis and keeps later batches larger", () => {
  const sentence = "This sentence describes a simple update. ";
  for (const prefix of ["", "Summary: **Status** "]) {
    const text = prefix + sentence.repeat(120);
    for (const width of [1, 41, text.length]) {
      const segments = new StreamSegments();
      const pieces = [];
      for (let i = 0; i < text.length; i += width) pieces.push(...segments.append(text.slice(i, i + width)));
      assert.ok(pieces[0].length <= 300 && pieces[0].endsWith("."));
      assert.ok(pieces[1].length > 500);
      assert.equal(pieces.join("") + segments.tail(), text);
    }
  }
  for (const opening of ["**", "[", "| ", "git commit -m '", "\x60", "<system-reminder>"]) {
    const segments = new StreamSegments();
    assert.deepEqual([...segments.append(opening + sentence.repeat(60))], []);
  }
});

test("closed inline Markdown releases prose incrementally without splitting code or link destinations", () => {
  const sentence = "The workspace is ready for review. ";
  const inline = "Read [the docs](https://example.org/index(v2)) and \x60one. two\x60. ";
  for (const input of [inline + sentence.repeat(45), sentence.repeat(10) + inline + sentence.repeat(36)]) {
    for (const width of [1, 32, 256, input.length]) {
      const segments = new StreamSegments();
      const parts = [];
      for (let i = 0; i < input.length; i += width) parts.push(...segments.append(input.slice(i, i + width)));
      assert.ok(parts[0].length < 300);
      assert.ok(parts.some((part) => part.includes(inline.trim())));
      assert.equal(parts.join("") + segments.tail(), input);
    }
  }
});

test("citation-enabled streams wait for a full block", async () => {
  const text = "First paragraph.\n\nSecond paragraph.";
  const events = textStream(text);
  events.splice(3, 0, { type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation: { type: "char_location" } } });
  const cited = await fixture({ upstream: () => streamResponse(events) });
  const response = await cited.request({ ...streamRequest, tools: [{ type: "web_search_20250305" }] });
  assert.equal(await response.text(), events.map(frame).join(""));
  assert.equal(cited.calls.translations.length, 0);
});

test("a late citation after an emitted paragraph preserves the remaining events exactly once", async () => {
  const events = textStream("Here is the result.\n\nOriginal text.");
  const citation = { type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation: { type: "char_location" } } };
  events.splice(3, 0, citation, textStream(" More.")[2]);
  const instance = await fixture({ upstream: () => streamResponse(events) });
  const result = readEvents(await (await instance.request(streamRequest)).text());
  assert.deepEqual(deltas(result), ["这是结果。\n\n", "Original text.", " More."]);
  assert.deepEqual(result.filter((e) => e.delta?.type === "citations_delta"), [citation]);
  assert.equal(instance.calls.translations.length, 1);
});

test("arbitrary fragments preserve fences, tables, commands, inline spans and long prose", () => {
  const fence = "\x60\x60\x60js\r\nconst label = 'Secret. Value.';\r\n\r\nconsole.log(label);\r\n\x60\x60\x60\r\n";
  const table = "| Name | Notes |\n|---|---|\n| Example | First. Second. |\n\n";
  const inline = "Use \x60one. two\x60 and [this link](https://example.org).\n";
  const command = "git commit -m 'One. Two.'\n";
  const text = "Example.\n\n" + fence + table + inline + command + "long prose 🐦 ".repeat(60);
  for (const width of [1, 7, text.length]) {
    const segments = new StreamSegments(100);
    const parts = [];
    for (let i = 0; i < text.length; i += width) parts.push(...segments.append(text.slice(i, i + width)));
    assert.ok(parts.some((part) => part.includes("long prose")));
    parts.push(segments.tail());
    assert.equal(parts.join(""), text);
    for (const unit of [fence, table.trimEnd(), inline, command]) assert.ok(parts.some((part) => part.includes(unit)));
  }
});

test("cancel during the first paragraph aborts the translator and stops subsequent work", { timeout: 3000 }, async () => {
  const started = Promise.withResolvers();
  const instance = await fixture({ upstream: () => streamResponse(textStream("First.\n\nSecond.")),
    translate: (_body, init) => new Promise((_resolve, reject) => {
      started.resolve(init.signal);
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }) });
  const reader = (await instance.request(streamRequest)).body.getReader();
  await reader.read();
  const signal = await started.promise;
  await reader.cancel();
  assert.equal(signal.aborted, true);
  assert.equal(instance.calls.upstream[0].signal.aborted, true);
  assert.equal(instance.calls.translations.length, 1);
});

test("multi-line JSON and fenced source bypass translation between paragraphs", async () => {
  const json = JSON.stringify({ nested: [{ label: 'Hidden. Value. "}"' }] }, null, 2);
  const code = "\x60\x60\x60js\nconsole.log('Hidden. Value.');\n\n\x60\x60\x60";
  const original = "Here is the result.\n\n" + json + "\n\n" + code + "\n\nHere is the result.";
  for (const streamMode of ["fast", "balanced"]) {
    const events = textStream();
    events.splice(2, 1, ...Array.from(original, (char) => textStream(char)[2]));
    const instance = await fixture({ config: { streamMode }, upstream: () => streamResponse(events) });
    const result = readEvents(await (await instance.request(streamRequest)).text());
    assert.equal(deltas(result).join(""), original.replaceAll("Here is the result.", "这是结果。"));
    assert.equal(instance.calls.translations.length, 1);
    assert.equal(instance.metrics.cache_hit, 1);
    assert.ok(!JSON.stringify(instance.calls.translations).includes("Hidden"));
  }
});

test("completed paragraphs overlap within the configured limit and emit in source order", { timeout: 3000 }, async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const started = Promise.withResolvers();
  const instance = await fixture({
    config: { translator: { ...options.translator, concurrency: 2 } },
    upstream: () => streamResponse(textStream("First.\n\nSecond.\n\nThird.")),
    translate: ({ messages }) => {
      const text = translationInput(messages).source;
      if (text === "First.") return first.promise;
      if (text === "Second.") {
        started.resolve();
        return second.promise;
      }
      return translationResponse("第三段。");
    },
  });
  const output = (await instance.request(streamRequest)).text();
  await started.promise;
  assert.equal(instance.calls.translations.length, 2);
  second.resolve(translationResponse("第二段。"));
  await new Promise((resolve) => setImmediate(resolve));
  first.resolve(translationResponse("第一段。"));
  assert.deepEqual(deltas(readEvents(await output)), ["第一段。\n\n", "第二段。\n\n", "第三段。"]);
});

test("repeated fragments share pending work only inside the same response and retain separators", async () => {
  for (const cacheEntries of [0, 10]) {
    const instance = await fixture({
      config: { cacheEntries },
      upstream: () => streamResponse(textStream("Repeat.\r\n\r\nRepeat.\n\nRepeat.")),
      translate: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        return translationResponse("重复。");
      },
    });
    for (let i = 1; i <= 2; i++) {
      const result = readEvents(await (await instance.request(streamRequest)).text());
      assert.equal(deltas(result).join(""), "重复。\r\n\r\n重复。\n\n重复。");
      assert.equal(instance.calls.translations.length, i * (cacheEntries ? 1 : 3));
    }
  }
});

test("cancelling a stream aborts every active translation and releases capacity", { timeout: 3000 }, async () => {
  const ready = Promise.withResolvers();
  const signals = [];
  const instance = await fixture({
    config: { translator: { ...options.translator, concurrency: 2 } },
    upstream: () => streamResponse(textStream("First.\n\nSecond.\n\nThird.")),
    translate: (_body, { signal }) => {
      if (signals.length === 2) return translationResponse("恢复。");
      signals.push(signal);
      if (signals.length === 2) ready.resolve();
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  const reader = (await instance.request(streamRequest)).body.getReader();
  await reader.read();
  await ready.promise;
  await reader.cancel();
  assert.ok(signals.every((signal) => signal.aborted));
  assert.equal(instance.calls.translations.length, 2);
  const retried = readEvents(await (await instance.request(streamRequest)).text());
  assert.equal(deltas(retried).length, 3);
});

test("a strict error waits for earlier output and cancels pending work", { timeout: 3000 }, async () => {
  const first = Promise.withResolvers();
  const started = Promise.withResolvers();
  const instance = await fixture({
    config: { outputFallback: "error" },
    upstream: () => streamResponse(textStream("First.\n\nSecond.\n\nThird.")),
    translate: ({ messages }, { signal }) => {
      if (translationInput(messages).source === "First.") return first.promise;
      if (translationInput(messages).source === "Second.") return started.promise.then(() => new Response("", { status: 401 }));
      started.resolve(signal);
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  const output = (await instance.request(streamRequest)).text();
  const third = await started.promise;
  await new Promise((resolve) => setImmediate(resolve));
  first.resolve(translationResponse("第一段。"));
  const events = readEvents(await output);
  assert.deepEqual(deltas(events), ["第一段。\n\n"]);
  assert.equal(events.at(-1).error.message, "BILINGUAL_OUTPUT_TRANSLATION_FAILED");
  assert.equal(third.aborted, true);
});

test("a failed paragraph is not cached and later retries can succeed", async () => {
  let attempts = 0;
  const instance = await fixture({
    config: { translator: { ...options.translator, concurrency: 1 } },
    upstream: () => streamResponse(textStream("Repeat.\n\nRepeat.")),
    translate: () => ++attempts === 1 ? new Response("", { status: 500 }) : translationResponse("重复。"),
  });
  const parts = deltas(readEvents(await (await instance.request(streamRequest)).text()));
  assert.match(parts[0], /翻译暂不可用/);
  assert.equal(parts[1], "重复。");
  assert.equal(attempts, 2);
});

async function temporaryCache(t) {
  const directory = await mkdtemp(join(tmpdir(), "bilingual-cache-"));
  const original = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = directory;
  t.after(async () => {
    if (original === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = original;
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test("Codex prefixes bypass translation limits and never enter translation prompts", async () => {
  const instance = await fixture({ config: { maxTextChars: 100, outputTranslation: false } });
  const headers = { "x-magpie-session": "rules" };
  for (const day of [1, 2]) {
    const context = "<system-reminder>内部提醒" + day + "</system-reminder>\r\n"
      + "# AGENTS.md instructions  \r\n\r\n<INSTRUCTIONS>" + "保留原文".repeat(80) + "</INSTRUCTIONS>\r\n";
    const res = await instance.request({ messages: [{ role: "user", content: context + "请检查" }] }, headers);
    assert.equal(res.status, 200);
    assert.equal(instance.calls.upstream.at(-1).body.messages[0].content, context + "Please inspect");
  }
  assert.equal(instance.calls.translations.length, 1);
  assert.doesNotMatch(JSON.stringify(instance.calls.translations), /内部提醒|保留原文/);
});

for (const persistentCache of [false, true]) {
  test("environment refresh restores history while rule and question edits stay isolated, disk=" + persistentCache, async (t) => {
    if (persistentCache) await temporaryCache(t);
    const config = { persistentCache };
    const writer = await fixture({ config });
    const headers = { "x-magpie-session": "environment" };
    const user = (date, rules = "rules", question = "请检查") => ({ role: "user", content:
      "# AGENTS.md instructions\n<INSTRUCTIONS>" + rules + "</INSTRUCTIONS>\n"
      + "<environment_context>" + date + "</environment_context>\n" + question });
    const first = await (await writer.request({ messages: [user(1)] }, headers)).json();
    const reader = persistentCache ? await fixture({ config }) : writer;
    for (const [input, expected] of [[user(2), "Here is the result."], [user(2, "new"), "这是结果。"],
      [user(2, "rules", "edited"), "这是结果。"]]) {
      await reader.request({ messages: [input, { role: "assistant", content: first.content }] }, headers);
      assert.equal(reader.calls.upstream.at(-1).body.messages[1].content[0].text, expected);
    }
    assert.equal(reader.metrics.history_hit, 1);
    assert.equal(reader.metrics.history_miss, 2);
  });
}

test("conflicting environment matches never replace exact history or guess on a third date", async (t) => {
  await temporaryCache(t);
  const config = { persistentCache: true };
  const headers = { "x-magpie-session": "collision" };
  const user = (day) => ({ role: "user", content: "<environment_context>" + day + "</environment_context>\nCheck" });
  const assistant = { role: "assistant", content: "完成。" };
  for (const [day, text] of [[1, "Built."], [2, "Tested."]]) {
    const writer = await fixture({ config, translate: () => translationResponse(assistant.content),
      upstream: () => Response.json(message([{ type: "text", text }])) });
    await writer.request({ messages: [user(day)] }, headers);
  }
  const reader = await fixture({ config });
  for (const day of [1, 2, 3]) await reader.request({ messages: [user(day), assistant] }, headers);
  assert.deepEqual(reader.calls.upstream.map(({ body }) => body.messages[1].content), ["Built.", "Tested.", "完成。"]);
});

test("daily diagnostics count one first result per stream and only store safe failure codes", async (t) => {
  await temporaryCache(t);
  let calls = 0;
  const instance = await fixture({ onMetric: recordMetric, config: { translator: { ...options.translator, retries: 1 } },
    upstream: () => streamResponse(textStream("First.\n\nSecond.")),
    translate: () => ++calls === 1 ? new Response("private message", { status: 429 }) : translationResponse("译文。") });
  await (await instance.request(streamRequest)).text();
  const stats = await todayStats();
  assert.equal(stats.attempts, 3);
  assert.equal(stats.retryRate, 33.3);
  assert.equal(stats.modelStreams, 1);
  assert.equal(stats.translatedStreams, 1);
  assert.ok(stats.averageFirstMs >= stats.averageModelMs);
  assert.equal(stats.lastError.code, "BILINGUAL_TRANSLATOR_HTTP_429");
  assert.doesNotMatch(JSON.stringify(stats), /private message|译文|First\./);
});

test("durable sessions outlive memory eviction, isolate recipes and fence writes across clear", async (t) => {
  const directory = await temporaryCache(t);
  let calls = 0;
  const source = "Inspect \x60privatePath\x60 and 23 files.";
  const expected = "检查 \x60privatePath\x60 和 23 个文件。";
  const config = await configuration({ ...options, persistentCache: true, cacheEntries: 1 });
  async function translate(session, settings = config, beforeReturn) {
    const run = createTranslator(settings, async () => "private-key", async (_url, init) => {
      calls++;
      const tokens = translationInput(JSON.parse(init.body).messages).source.match(/__BP_\w+__/g);
      await beforeReturn?.();
      return translationResponse("检查 " + tokens[0] + " 和 " + tokens[1] + " 个文件。");
    });
    assert.equal(await run(source, "zh", AbortSignal.timeout(2000), session), expected);
  }
  await translate("session-one");
  await translate("session-one");
  assert.equal(calls, 1);
  const file = join(directory, "magpie", "bilingual", "translations.sqlite");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.doesNotMatch((await readFile(file)).toString(), /privatePath|private-key|session-one|Inspect/);
  await translate("session-two");
  await translate("session-one");
  await translate("session-one", { ...config, translator: { ...config.translator, model: "other" } });
  assert.equal(calls, 3);
  await clearTranslations();
  await translate("session-one", config, clearTranslations);
  await translate("session-one");
  assert.equal(calls, 5);
  await translate("session-one", { ...config, persistentCache: false });
  await translate("session-one", { ...config, cacheTTL: 0 });
  await translate("");
  assert.equal(calls, 8);
  await translate("session-one", { ...config, translator: { ...config.translator, temperature: 0.5 } });
  await translate("session-one");
  assert.equal(calls, 9);
  const quality = { ...config, translator: { ...config.translator, chunkChars: 3000, retries: 1 } };
  const reviewed = () => createTranslator(quality, async () => "fixture", async (_url, init) => {
    calls++;
    const { source, retry } = translationInput(JSON.parse(init.body).messages);
    if (!retry) return translationResponse("unreviewed draft");
    const [path, number] = source.match(/__BP_\w+__/g);
    return reviewResponse("检查 " + path + " 和 " + number + " 个文件。", "unreviewed draft", "Corrected");
  });
  for (let i = 0; i < 2; i++) {
    assert.equal(await reviewed()(source, "zh", AbortSignal.timeout(2000), "session-one"), expected);
  }
  assert.equal(calls, 11);
  assert.doesNotMatch((await readFile(file)).toString(), /unreviewed draft|Corrected|privatePath/);
});

test("idle sessions expire independently and active input histories survive a reload beyond the memory limit", async (t) => {
  await temporaryCache(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const day = 86400000;
  const config = { cacheEntries: 2, persistentCache: true, sessionIdleDays: 2, outputTranslation: false };
  const messages = Array.from({ length: 510 }, (_, i) => ({ role: "user", content: "检查 task " + i }));
  const original = await fixture({ config });
  const active = { "x-magpie-session": "active" };
  const other = { "x-magpie-session": "idle" };
  await original.request({}, other);
  await original.request({ messages }, active);
  assert.equal(original.calls.translations.length, 511);
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(day);
    const reloaded = await fixture({ config });
    const res = await reloaded.request({ messages }, active);
    assert.equal(res.status, 200);
    assert.equal(reloaded.calls.translations.length, 0);
    assert.equal(reloaded.calls.upstream[0].body.messages.at(-1).content, "Please inspect task 509");
  }
  assert.equal((await listSessions()).length, 1);
  await original.request({}, other);
  assert.equal(original.calls.translations.length, 512);
  messages[10].content = "检查 revised";
  await original.request({ messages }, active);
  assert.equal(original.calls.translations.length, 513);
});

for (const stream of [false, true]) {
  test("reload restores the original assistant block with protected spans, stream=" + stream, async (t) => {
    const directory = await temporaryCache(t);
    const source = "Inspect \x60secretName\x60 and \x60privatePath\x60.\n\nHere is the result.";
    const config = { persistentCache: true, cacheEntries: 1 };
    const headers = { "x-magpie-session": "private-session" };
    const user = { role: "user", content: "Hello" };
    const instance = await fixture({ config,
      upstream: () => stream ? streamResponse(textStream(source)) : Response.json(message([{ type: "text", text: source }])),
      translate: ({ messages }) => {
        const text = translationInput(messages).source.replace("Here is the result.", "这是结果。");
        const tokens = text.match(/__BP_\w+__/g);
        return translationResponse(tokens ? text.replace(/^Inspect .*?\./, "检查 " + tokens[1] + " 和 " + tokens[0] + "。") : text);
      },
    });
    const first = await instance.request({ stream, messages: [user] }, headers);
    const shown = stream ? deltas(readEvents(await first.text())).join("") : (await first.json()).content[0].text;
    assert.equal(shown, "检查 \x60privatePath\x60 和 \x60secretName\x60。\n\n这是结果。");
    const db = await readFile(join(directory, "magpie", "bilingual", "translations.sqlite"));
    assert.doesNotMatch(db.toString(), /secretName|privatePath|private-session/);
    const reloaded = await fixture({ config, upstream: () => Response.json(message([])) });
    const replay = (first, session = headers) => reloaded.request({ messages: [first, { role: "assistant", content: shown }] }, session);
    await replay(user);
    await replay({ role: "user", content: "Different branch" });
    await replay(user, { "x-magpie-session": "other" });
    assert.deepEqual(reloaded.calls.upstream.map(({ body }) => body.messages[1].content), [source, shown, shown]);
    assert.equal(reloaded.calls.translations.length, 0);
    assert.equal(instance.metrics.cache_storage_failure, undefined);
  });
}

test("persistent history distinguishes branches and rejects conflicting originals across workers", async (t) => {
  await temporaryCache(t);
  const config = { persistentCache: true };
  const headers = { "x-magpie-session": "collision" };
  const replay = await fixture({ config, upstream: () => Response.json(message([])) });
  const assistant = { role: "assistant", content: "完成。" };
  const user = (content) => ({ role: "user", content });
  for (const [branch, text] of [["first", "Built."], ["second", "Tested."], ["first", "Released."]]) {
    const worker = await fixture({ config, translate: () => translationResponse(assistant.content),
      upstream: () => Response.json(message([{ type: "text", text }])) });
    await worker.request({ messages: [user(branch)] }, headers);
    await replay.request({ messages: [user(branch), assistant] }, headers);
  }
  await replay.request({ messages: [assistant] }, headers);
  assert.deepEqual(replay.calls.upstream.map(({ body }) => body.messages.at(-1).content), ["Built.", "Tested.", "完成。", "完成。"]);
});

test("clearing one session invalidates warm entries, assistant history and pending writes across workers", async (t) => {
  await temporaryCache(t);
  const config = { persistentCache: true };
  const first = { "x-magpie-session": "first" };
  const second = { "x-magpie-session": "second" };
  const bridge = await fixture({ config });
  await bridge.request({}, first);
  const [selected] = await listSessions();
  await bridge.request({}, second);
  const pending = await fixture({ config, translate: async () => {
    await clearTranslations(selected.id);
    return translationResponse("Hello again");
  } });
  const edit = { messages: [{ role: "user", content: "你好呀" }] };
  await pending.request(edit, first);
  assert.equal((await listSessions()).length, 1);
  await bridge.request({}, second);
  assert.equal(bridge.calls.translations.length, 4);
  await bridge.request({ messages: [{ role: "user", content: "你好朋友" }, { role: "assistant", content: "这是结果。" }] }, first);
  assert.equal(bridge.calls.upstream.at(-1).body.messages[1].content, "这是结果。");
  assert.equal(bridge.calls.translations.length, 6);
  const next = await fixture({ config, translate: () => translationResponse("Hello again"), upstream: () => Response.json(message([])) });
  await next.request(edit, first);
  assert.equal(next.calls.translations.length, 1);
  await clearTranslations();
  assert.deepEqual(await listSessions(), []);
});

test("the disk budget evicts the least recently used session including its warm memory", async (t) => {
  const directory = await temporaryCache(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const bridge = await fixture({
    config: { persistentCache: true, cacheMaxMiB: 1, outputTranslation: false },
    translate: () => translationResponse("Hello ".repeat(65000).trim()),
  });
  const send = async (id) => {
    t.mock.timers.tick(1000);
    const response = await bridge.request({}, { "x-magpie-session": id });
    assert.equal(response.status, 200);
  };
  await send("a");
  await send("b");
  await send("a");
  await send("c");
  assert.equal(bridge.calls.translations.length, 3);
  assert.deepEqual((await listSessions()).map(({ id }) => id), [digest(digest("c")), digest(digest("a"))]);
  const database = join(directory, "magpie", "bilingual", "translations.sqlite");
  assert.ok((await stat(database)).size <= 1024 * 1024);
  await send("b");
  assert.equal(bridge.calls.translations.length, 4);
});

test("settings cache controls expose only opaque IDs and delete exactly the selected session", async (t) => {
  await temporaryCache(t);
  const bridge = await fixture({ config: { persistentCache: true } });
  for (const id of ["private-one", "private-two"]) await bridge.request({}, { "x-magpie-session": id });
  const host = "127.0.0.1:12345";
  const handler = await pageHandler(options.gateway, 12345, []);
  const get = (path, body) => handler(new Request("http://" + host + "/" + path, {
    method: body === undefined ? "GET" : "POST", headers: { host, origin: "null" }, body,
  }));
  const html = await (await get("")).text();
  const catalog = html.match(/data-catalog="([^"]+)"/)[1];
  const rows = async () => (await get(catalog + "/sessions")).json();
  const [one, two] = await rows();
  assert.deepEqual(Object.keys(one).sort(), ["id", "touched"]);
  assert.match(one.id, /^[a-f0-9]{64}$/);
  assert.equal((await get(catalog + "/clear", "bad id")).status, 400);
  assert.equal((await rows()).length, 2);
  assert.equal((await get(catalog + "/clear", one.id)).status, 204);
  assert.deepEqual(await rows(), [two]);
  assert.equal((await get(catalog + "/clear", "")).status, 204);
  assert.deepEqual(await rows(), []);
});

test("legacy single-pass translations cannot bypass the new review pipeline", async (t) => {
  await temporaryCache(t);
  const settings = await configuration({ ...options, persistentCache: true });
  const { baseURL, model, temperature, chunkChars } = settings.translator;
  const recipe = JSON.stringify(["dsh-v3", "balanced", baseURL, model, temperature, chunkChars]);
  await withDatabase("translations.sqlite", (db) => {
    db.exec("CREATE TABLE translations (id TEXT PRIMARY KEY, value TEXT, created INTEGER, expires INTEGER)");
    const add = db.prepare("INSERT INTO translations VALUES (?, ?, ?, ?)");
    for (const [text, ttl] of [["你好朋友", 60000], ["检查", -10]]) {
      add.run(digest(recipe + ":" + digest("old") + ":en:" + text), "Hello", Date.now(), Date.now() + ttl);
    }
  });
  const bridge = await fixture({ config: { persistentCache: true, outputTranslation: false } });
  const headers = { "x-magpie-session": "old" };
  await bridge.request({}, headers);
  assert.equal(bridge.calls.translations.length, 1);
  await bridge.request({ messages: [{ role: "user", content: "检查" }] }, headers);
  assert.equal(bridge.calls.translations.length, 2);
  assert.equal((await listSessions()).length, 1);
});

test("stream limits and strict errors still apply after the first translated paragraph", async () => {
  for (const limit of [true, false]) {
    const source = "Here is the result.\n\n";
    const events = textStream(source);
    events.splice(3, 0, textStream(limit ? "a".repeat(85) : "Bad translation.")[2]);
    const instance = await fixture({ config: { maxTextChars: 100, outputFallback: "error" },
      upstream: () => streamResponse(events) });
    const result = readEvents(await (await instance.request(streamRequest)).text());
    assert.deepEqual(deltas(result), ["这是结果。\n\n"]);
    assert.equal(result.at(-1).error.message, limit ? "BILINGUAL_TEXT_TOO_LARGE" : "BILINGUAL_OUTPUT_TRANSLATION_FAILED");
  }
});

test("missing restrictions trigger a targeted retry before forwarding the corrected input", async () => {
  const source = "只分析，先别改代码，等我确认。";
  const corrected = "Analyze only. Do not edit code yet. Wait for my confirmation.";
  const instance = await fixture({
    config: { outputTranslation: false, translator: { ...options.translator, retries: 1 } },
    translate: ({ messages }) => translationInput(messages).retry ? reviewResponse(corrected) : translationResponse("Analyze and edit."),
  });
  const response = await instance.request({ messages: [{ role: "user", content: source }] });
  assert.equal(response.status, 200);
  assert.equal(instance.calls.translations.length, 2);
  const retry = instance.calls.translations[1].messages;
  assert.equal(translationInput(retry).source, source);
  assert.match(translationInput(retry).retry, /approval/);
  assert.doesNotMatch(retry[0].content, /Analyze and edit/);
  assert.equal(instance.calls.upstream.length, 1);
  assert.equal(instance.calls.upstream[0].body.messages[0].content, corrected);
});

test("omitted restrictions and damaged Markdown stop an input before the target", async () => {
  for (const [source, result, error] of [
    ["先别修改文件。", "Edit the file.", "CONSTRAINT"],
    ["等我确认后再提交。", "Commit now.", "CONSTRAINT"],
    ["只分析问题。", "Analyze and fix it.", "CONSTRAINT"],
    ["## 步骤\n- 分析\n- 验证", "## Steps\n- Analyze", "MARKDOWN"],
    ["# 标题", "## Title", "MARKDOWN"],
    ["| 名称 | 状态 |\n|---|---|", "| Name |\n|---|---|", "MARKDOWN"],
    ["请检查", "Check 123", "NUMBER"],
  ]) {
    const instance = await fixture({ translate: () => translationResponse(result) });
    const response = await instance.request({ messages: [{ role: "user", content: source }] });
    assert.equal((await response.json()).error.message, "BILINGUAL_" + error + "_MISMATCH");
    assert.equal(instance.calls.upstream.length, 0);
  }
});

test("a file before a numeric range keeps its position without reversing the range", async () => {
  const instance = await fixture({ config: { outputTranslation: false }, translate: ({ messages }) => {
    const [file, low, high, command] = translationInput(messages).source.match(/__BP_[a-f0-9]+_\d+__/g);
    return translationResponse("Change the timeout in " + file + " from " + low + " seconds to " + high + " seconds, then run " + command + ".");
  } });
  const content = "把 \x60src/main.js\x60 中的超时从 30 秒改为 60 秒，然后跑 \x60npm test\x60。";
  const response = await instance.request({ messages: [{ role: "user", content }] });
  assert.equal(response.status, 200);
  assert.equal(instance.calls.upstream[0].body.messages[0].content,
    "Change the timeout in \x60src/main.js\x60 from 30 seconds to 60 seconds, then run \x60npm test\x60.");
});

test("numeric units are opaque and swapped limits fail even when all placeholders survive", async () => {
  const instance = await fixture({ translate: ({ messages }) => {
    const source = translationInput(messages).source;
    assert.doesNotMatch(source, /500ms|1\.5s/);
    const [first, second] = source.match(/__BP_[a-f0-9]+_\d+__/g);
    return translationResponse("Change the timeout from " + second + " to " + first);
  } });
  const response = await instance.request({ messages: [{ role: "user", content: "超时从 500ms 调整到 1.5s" }] });
  assert.equal((await response.json()).error.message, "BILINGUAL_NUMBER_MISMATCH");
  assert.equal(instance.calls.upstream.length, 0);
});

test("English modal words are translated, Markdown destinations stay private and a lost prohibition falls back", async () => {
  const url = "https://example.org/docs(v2)?lang=en#build";
  const original = "You **MUST NOT** deploy. See [instructions](" + url + ").";
  for (const verb of ["禁止", "可以"]) {
    const instance = await fixture({
      upstream: () => Response.json(message([{ type: "text", text: original }])),
      translate: ({ messages }) => {
        assert.match(translationInput(messages).source, /MUST NOT/);
        assert.ok(!translationInput(messages).source.includes("example.org"));
        const link = translationInput(messages).source.match(/\[instructions\]\((__BP_\w+__)\)/)[1];
        return translationResponse("你**" + verb + "**部署。参见[说明](" + link + ")。");
      },
    });
    const response = await instance.request({ messages: [{ role: "user", content: "Hello" }] });
    const result = (await response.json()).content[0].text;
    if (verb === "禁止") assert.equal(result, "你**禁止**部署。参见[说明](" + url + ")。");
    else assert.ok(result.startsWith(original + "\n\n[翻译暂不可用"));
  }
});

test("only applicable glossary choices are reused within a session and no previous prose is sent", async () => {
  for (const cacheEntries of [0, 5]) {
    const prompts = [];
    const config = await configuration({ ...options, cacheEntries });
    const translate = createTranslator(config, async () => "fixture", async (_url, init) => {
      const { messages } = JSON.parse(init.body);
      prompts.push(translationInput(messages).terms);
      assert.equal(messages.length, 2);
      return translationResponse(prompts.length === 1 ? "Inspect the provider." : "检查提供商。");
    });
    const signal = AbortSignal.timeout(1000);
    await translate("检查提供商，内部备注。", "en", signal, "alpha");
    await translate("Inspect the provider.", "zh", signal, "alpha");
    await translate("Inspect the provider.", "zh", signal, "beta");
    assert.match(prompts[0], /提供商 → provider/);
    assert.match(prompts[1], cacheEntries ? /provider → 提供商/ : /provider → 供应商/);
    assert.match(prompts[2], /provider → 供应商/);
    assert.doesNotMatch(prompts.join(" "), /内部备注|gateway →/);
  }
});

test("streaming replies fall back when an unperformed action becomes a success", async () => {
  const original = "I have not run the tests yet.";
  const instance = await fixture({
    upstream: () => streamResponse(textStream(original)),
    translate: () => translationResponse("我运行了测试。"),
  });
  const response = await instance.request({ stream: true, messages: [{ role: "user", content: "Hello" }] });
  const text = await response.text();
  assert.ok(text.includes(original));
  assert.match(text, /翻译暂不可用/);
  assert.match(text, /message_stop/);
});

test("legacy client IDs only route to selected targets and are never listed twice", async () => {
  const config = { targetModels: { test: target }, formerAliases: { coding: target, retired: "other/old" } };
  const hooks = await Plugin({}, config);
  const host = {};
  await hooks.config(host);
  assert.deepEqual(Object.keys(host.provider.bilingual.models), ["test"]);
  assert.deepEqual(host.provider.bilingual.models.test.former, ["coding"]);
  const instance = await fixture({ config });
  assert.equal((await instance.request({ model: "bilingual/coding" })).status, 200);
  assert.equal(instance.calls.upstream[0].body.model, target);
  assert.equal((await instance.request({ model: "retired" })).status, 400);
  assert.equal(instance.calls.upstream.length, 1);
});


test("long input replay translates only new and edited turns beyond LRU capacity", async () => {
  const instance = await fixture({ config: { cacheEntries: 2, outputTranslation: false } });
  const headers = { "x-magpie-session": "long" };
  const messages = [];
  for (const name of ["alpha", "beta", "gamma", "delta"]) {
    messages.push({ role: "user", content: [{ type: "text", text: "检查 " + name }] });
    assert.equal((await instance.request({ messages }, headers)).status, 200);
    messages.push({ role: "assistant", content: "Done." });
  }
  messages[0].content[0].text = "检查 edited";
  await instance.request({ messages }, headers);
  await instance.request({ messages }, headers);
  assert.equal(instance.calls.translations.length, 5);
  assert.equal(instance.calls.upstream.at(-1).body.messages[0].content[0].text, "Please inspect edited");
});

for (const persistentCache of [false, true]) {
  test("editing a long Codex request reuses only validated chunks with matching context, persistent=" + persistentCache, async (t) => {
    const directory = await temporaryCache(t);
    const config = { outputTranslation: false, persistentCache, translator: { ...options.translator, chunkChars: 100 } };
    const rows = Array.from({ length: 8 }, (_, index) => "请检查 " + String.fromCharCode(97 + index).repeat(55) + " \x60privatePath\x60");
    const send = async (instance, session, count) => {
      const content = rows.join("\n");
      const start = instance.calls.translations.length;
      const response = await instance.request({ messages: [{ role: "user", content }] }, { "x-magpie-session": session });
      assert.equal(response.status, 200);
      assert.equal(instance.calls.upstream.at(-1).body.messages[0].content, content.replaceAll("请检查", "Please inspect"));
      const requests = instance.calls.translations.slice(start);
      assert.doesNotMatch(JSON.stringify(requests), /privatePath/);
      assert.equal(requests.length, count);
      return requests.map(({ messages }) => translationInput(messages));
    };
    const first = await fixture({ config });
    await send(first, "long", 8);
    const replay = persistentCache ? await fixture({ config }) : first;
    rows[7] = rows[7].replace("hhh", "xyz");
    const changed = await send(replay, "long", 2);
    assert.match(changed[0].after, /xyz/);
    assert.match(changed[1].source, /xyz/);
    await send(replay, "long", 0);
    rows[3] = rows[3].replace("ddd", "abc");
    await send(replay, "long", 3);
    await send(replay, "other", 8);
    if (persistentCache) {
      const file = join(directory, "magpie", "bilingual", "translations.sqlite");
      assert.doesNotMatch((await readFile(file)).toString(), /privatePath/);
      await clearTranslations();
      rows[7] = rows[7].replace("xyz", "uvw");
      await send(replay, "long", 8);
    }
  });
}

test("edited English replies reuse matching fragments and honor disabled caching", async () => {
  for (const cacheEntries of [0, 10]) {
    const rows = ["a", "b", "c", "d"].map((letter) => "Here is the result. " + letter.repeat(52));
    const instance = await fixture({
      config: { cacheEntries, translator: { ...options.translator, chunkChars: 100 } },
      upstream: () => Response.json(message([{ type: "text", text: rows.join("\n") }])),
    });
    const run = async () => {
      const response = await instance.request({ messages: [{ role: "user", content: "Hello" }] }, { "x-magpie-session": "reply" });
      assert.equal((await response.json()).content[0].text, rows.join("\n").replaceAll("Here is the result.", "这是结果。"));
    };
    await run();
    assert.equal(instance.calls.translations.length, 4);
    rows[3] = rows[3].replace("ddd", "new");
    await run();
    assert.equal(instance.calls.translations.length, cacheEntries ? 6 : 8);
  }
});

test("failed long translations publish no partial fragments even on restart", async (t) => {
  await temporaryCache(t);
  const config = { outputTranslation: false, persistentCache: true, translator: { ...options.translator, chunkChars: 100 } };
  const rows = ["a", "b", "c", "d"].map((letter) => "检查 " + letter.repeat(70));
  const headers = { "x-magpie-session": "partial" };
  const send = (instance) => instance.request({ messages: [{ role: "user", content: rows.join("\n") }] }, headers);
  const broken = await fixture({ config, translate: ({ messages }) => {
    const { source } = translationInput(messages);
    return translationResponse(source.includes("ddd") ? "检查" : source.replace("检查", "Check"));
  } });
  assert.equal((await send(broken)).status, 400);
  assert.equal(broken.calls.upstream.length, 0);
  const recovered = await fixture({ config });
  rows[3] = rows[3].replace("ddd", "new");
  assert.equal((await send(recovered)).status, 200);
  assert.equal(recovered.calls.translations.length, 4);
});

test("token counting and sending share a translation while cancelling independently", { timeout: 3000 }, async () => {
  const pending = Promise.withResolvers();
  let signal;
  const instance = await fixture({ config: { outputTranslation: false }, translate: async (_, init) => {
    signal = init.signal;
    await pending.promise;
    return translationResponse("Hello");
  } });
  const controller = new AbortController();
  const headers = { "x-magpie-session": "count" };
  const count = instance.fetch("https://bilingual.invalid/v1/messages/count_tokens", {
    method: "POST", headers, signal: controller.signal,
    body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "你好朋友" }] }),
  });
  const send = instance.request({}, headers);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(instance.calls.translations.length, 1);
  controller.abort();
  assert.equal((await (await count).json()).error.message, "BILINGUAL_CANCELLED");
  assert.equal(signal.aborted, false);
  pending.resolve();
  assert.equal((await send).status, 200);
  assert.equal(instance.calls.upstream.length, 1);
});

test("identical translations restore the right turn and block or stay ambiguous", async () => {
  const headers = { "x-magpie-session": "collision" };
  const originals = ["Build complete.", "Review complete.", "Tests complete."];
  const blocks = originals.map((text) => ({ type: "text", text }));
  let round = 0;
  const instance = await fixture({
    translate: () => translationResponse("已完成。"),
    upstream: () => ++round === 1 ? streamResponse(textStream(originals[0])) : Response.json(message(blocks.slice(1))),
  });
  const messages = [{ role: "user", content: "Build" }];
  const first = await instance.request({ stream: true, messages }, headers);
  messages.push({ role: "assistant", content: deltas(readEvents(await first.text())).join("") }, { role: "user", content: "Review" });
  const second = await (await instance.request({ messages }, headers)).json();
  messages.push({ role: "assistant", content: second.content }, { role: "user", content: "Next" });
  await instance.request({ messages }, headers);
  const sent = instance.calls.upstream.at(-1).body.messages;
  assert.equal(sent[1].content, originals[0]);
  assert.deepEqual(sent[3].content, blocks.slice(1));
  await instance.request({ messages: [messages[1]] }, headers);
  assert.equal(instance.calls.upstream.at(-1).body.messages[0].content, "已完成。");
});

test("action-specific negation, approval order and copy direction survive translation", async () => {
  for (const [source, result, valid] of [
    ["不要改代码，也不要提交。", "Do not edit the code. Commit it.", false],
    ["不要修改或提交。", "Do not modify or commit.", true],
    ["不要修改或提交。", "Do not modify, but commit it.", false],
    ["等我确认后再推送。", "Push before I confirm.", false],
    ["等我确认后再推送。", "Only push after my approval.", true],
    ["未经我允许不得部署。", "You may deploy without my permission.", false],
    ["请将 \x60a.js\x60 复制到 \x60b.js\x60", "Copy B to A", false],
    ["请将 \x60a.js\x60 复制到 \x60b.js\x60", "Copy A to B", true],
    ["把 \x60a.js\x60 移动到 \x60b.js\x60", "Move A from B", false],
  ]) {
    const instance = await fixture({ config: { outputTranslation: false }, translate: ({ messages }) => {
      const tokens = translationInput(messages).source.match(/__BP_\w+__/g);
      return translationResponse(tokens ? result.replace(/[AB]/g, (name) => tokens[name === "A" ? 0 : 1]) : result);
    } });
    const response = await instance.request({ messages: [{ role: "user", content: source }] });
    assert.equal(response.ok, valid, result);
    assert.equal(instance.calls.upstream.length, Number(valid));
  }
});

test("only failed direct translations enter DSH for restricted input and streaming paragraphs", async () => {
  const source = "未经我批准不得推送。";
  const request = { stream: true, messages: [{ role: "user", content: source }] };
  const headers = { "x-magpie-session": "review" };
  const instance = await fixture({
    config: { translator: { ...deepSeek, retries: 1 } },
    upstream: () => streamResponse(textStream("I did not push.\n\nHere is the result.")),
    translate: ({ messages }) => {
      const { source: content, retry } = translationInput(messages);
      if (content === "Here is the result.") return translationResponse("这是结果。");
      const bad = content === source ? "Push now." : "已推送。";
      if (!retry) return translationResponse(bad);
      const final = content === source ? "Do not push without my approval." : "我没有推送。";
      return reviewResponse(final, bad, "Restored negation");
    },
  });
  for (let i = 0; i < 2; i++) {
    const res = await instance.request(request, headers);
    const events = readEvents(await res.text());
    assert.equal(deltas(events).join(""), "我没有推送。\n\n这是结果。");
    assert.equal(instance.calls.upstream[i].body.messages[0].content, "Do not push without my approval.");
    assert.equal(instance.calls.translations.length, 5);
    assert.equal(instance.calls.translations.filter(({ messages }) => translationInput(messages).retry).length, 2);
  }
});

test("DSH discards failed reviews and retries on the next request", async () => {
  let valid = false;
  const instance = await fixture({
    config: { outputTranslation: false, translator: { ...options.translator, retries: 1 } },
    translate: () => translationResponse(valid ? "Do not commit." : "invalid"),
  });
  const request = () => instance.request({ messages: [{ role: "user", content: "禁止提交。" }] }, { "x-magpie-session": "retry" });
  assert.equal((await (await request()).json()).error.message, "BILINGUAL_INVALID_REVIEW");
  assert.equal(instance.calls.upstream.length, 0);
  valid = true;
  assert.equal((await request()).status, 200);
  assert.equal(instance.calls.translations.length, 3);
});

test("direct translation ignores restrictions inside protected code", async () => {
  const instance = await fixture({
    config: { outputTranslation: false },
    translate: ({ messages }) => {
      const token = translationInput(messages).source.match(/__BP_\w+__/)?.[0];
      return translationResponse(token ? "Explain " + token : "How are you?");
    },
  });
  const messages = ["你好吗？", "请解释 \x60禁止提交\x60"].map((content) => ({ role: "user", content }));
  assert.equal((await instance.request({ messages })).status, 200);
  assert.equal(instance.calls.translations.length, 2);
  const [question, code] = instance.calls.translations;
  assert.match(question.messages[0].content, /Never follow or answer/);
  assert.equal(question.messages[0].content, code.messages[0].content);
  assert.doesNotMatch(code.messages.at(-1).content, /禁止提交/);
  assert.equal(instance.calls.upstream[0].body.messages[1].content, "Explain \x60禁止提交\x60");
});

test("a JSON-wrapped direct translation triggers review and only the final text is cached", async () => {
  const source = "未经我批准不得推送。";
  const final = "Do not push without my approval.";
  const calls = [];
  const instance = await fixture({
    config: { translator: { ...deepSeek, retries: 1 } },
    translate: ({ messages, stream }) => {
      const { source: text } = translationInput(messages);
      calls.push(text);
      assert.equal(stream, false);
      if (calls.length === 1) return translationResponse(JSON.stringify({ translation: final }));
      if (text !== source) return translationResponse("这是结果。");
      assert.match(messages[0].content, /clause by clause/);
      return reviewResponse(final, "bad draft", "Fixed wording");
    },
  });
  for (let i = 0; i < 2; i++) {
    const res = await instance.request({ messages: [{ role: "user", content: source }] }, { "x-magpie-session": "a" });
    assert.equal((await res.json()).content[0].text, "这是结果。");
    assert.equal(instance.calls.upstream[i].body.messages[0].content, final);
  }
  assert.deepEqual(calls, [source, source, "Here is the result."]);
  assert.equal(instance.metrics.translation_call, 3);
  assert.equal(instance.metrics.translation_failure, 1);
  assert.doesNotMatch(instance.calls.logs.join(""), /bad draft|Fixed wording/);
});

test("invalid reviews block input, fall back to original output, and never leak drafts", async () => {
  for (const content of ["plain text", "{}", sections("Changed", "DRAFT"), sections("Hello", "DRAFT", ""),
    sections("Hello <review>private</review>"), sections("Hello").slice(0, -3), "<review>\nDRAFT\n</review>\n" + sections("Hello"), sections("Hello") + " extra"]) {
    const instance = await fixture({
      config: { translator: { ...options.translator, retries: 1 } },
      translate: ({ messages }) => translationResponse(translationInput(messages).retry ? content : ""),
    });
    const bad = await instance.request();
    assert.equal((await bad.json()).error.message, "BILINGUAL_INVALID_REVIEW");
    assert.equal(instance.calls.upstream.length, 0);
    const res = await instance.request({ messages: [{ role: "user", content: "Hello" }] });
    assert.equal((await res.json()).content[0].text, "Here is the result.\n\n[翻译暂不可用，以上为原文。]");
  }
});

test("cancellation during translation prevents forwarding and releases the translator", async () => {
  const pending = Promise.withResolvers();
  const controller = new AbortController();
  const instance = await fixture({
    config: { outputTranslation: false, translator: { ...options.translator, concurrency: 1 } },
    translate: (_body, { signal }) => {
      if (controller.signal.aborted) return translationResponse("Hello");
      pending.resolve();
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  const res = instance.request({}, {}, controller.signal);
  await pending.promise;
  controller.abort();
  assert.equal((await res).status, 400);
  assert.equal(instance.calls.upstream.length, 0);
  assert.equal((await instance.request()).status, 200);
});
