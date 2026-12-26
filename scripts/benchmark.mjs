import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridge } from "../src/bridge.mjs";
import { translationResponse, translationInput } from "../test/fixtures/translation.mjs";

const gateway = "http://127.0.0.1:3425";
const endpoint = "https://bilingual.invalid/v1/messages";
const cases = [
  {
    name: "short",
    expectedCalls: 0,
    question: ["你好", "Hello"],
    paragraphs: [["Hello!", "你好！"]],
  },
  {
    name: "approval",
    expectedCalls: 2,
    question: ["只分析，先别改代码，等我确认后再提交。",
      "Only analyze. Do not edit the code yet. Wait for my confirmation before committing."],
    paragraphs: [["I did not commit or push.", "我没有提交或推送。"]],
  },
  {
    name: "stream",
    expectedCalls: 3,
    question: ["检查项目状态。", "Check the project status."],
    paragraphs: [
      ["The build succeeded.", "构建成功。"],
      ["All tests passed.", "所有测试都通过了。"],
      ["The working tree is clean.", "工作树干净。"],
    ],
  },
];

function assistantStream(text) {
  const events = [
    { type: "message_start", message: { id: "msg", type: "message", role: "assistant", model: "fixture",
      content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return events.map((event) => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join("");
}

// All traffic stays inside this process, including requests with the official
// Flash URL. Capture only synthetic translation payloads for offline counting.
async function fixture(translate, upstream, persistentCache = false) {
  const calls = [];
  const bridge = await createBridge({
    gateway, persistentCache, targetModels: { fixture: "test/demo" },
    translator: { model: "deepseek-flash", retries: 0 }, logLevel: "silent",
  }, async () => "fixture", {
    async fetcher(url, init) {
      const { messages } = JSON.parse(init.body);
      if (url === gateway + "/v1/messages") return upstream(messages);
      assert.equal(url, "https://api.deepseek.com/chat/completions");
      assert.doesNotMatch(messages[0].content, /<review>/);
      const output = translate(translationInput(messages).source.trim());
      calls.push({ messages, output, bytes: Buffer.byteLength(init.body) });
      return translationResponse(output);
    },
  });
  return { bridge, calls };
}

async function measureChat({ name, question, paragraphs, expectedCalls }) {
  const translations = new Map([question, ...paragraphs]);
  const stream = assistantStream(paragraphs.map(([source]) => source).join("\n\n"));
  const expected = paragraphs.map(([, text]) => text).join("\n\n");
  const { bridge, calls } = await fixture((source) => {
    return source.split("\n\n").map((part) => {
      assert.ok(translations.has(part), part);
      return translations.get(part);
    }).join("\n\n");
  }, (messages) => {
    assert.equal(messages[0].content, question[1]);
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  const body = JSON.stringify({ model: "fixture", stream: true, max_tokens: 512,
    messages: [{ role: "user", content: question[0] }] });
  const times = [];
  for (let run = 0; run < 110; run++) {
    calls.length = 0;
    const start = performance.now();
    const response = await bridge.fetch(endpoint, { method: "POST", body });
    const raw = await response.text();
    const elapsed = performance.now() - start;
    assert.equal(response.status, 200, raw);
    const events = raw.split("\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5)));
    assert.equal(events.at(-1).type, "message_stop");
    assert.equal(events.map((event) => event.delta?.text ?? "").join(""), expected);
    assert.equal(calls.length, expectedCalls);
    if (run >= 10) times.push(elapsed);
  }
  times.sort((a, b) => a - b);
  return {
    name, calls,
    bytes: calls.reduce((sum, call) => sum + call.bytes, 0),
    p50Ms: Number(times[49].toFixed(3)),
    p95Ms: Number(times[94].toFixed(3)),
  };
}

async function measureReplay(persistentCache) {
  const labels = [..."甲乙丙丁戊己庚辛"];
  const lines = labels.map((label) => label + "，请检查会话的翻译记录。".repeat(150));
  const translate = (line) => {
    if (line.startsWith("请检查 ")) return line.replace("请检查 ", "Check ");
    assert.ok(labels.includes(line[0]));
    const name = String.fromCharCode(65 + labels.indexOf(line[0]));
    return "Check records for " + name + (line.includes("改") ? " again." : ".");
  };
  let expected;
  const build = () => fixture(translate, (messages) => {
    assert.deepEqual(messages, expected);
    return Response.json({ type: "message", role: "assistant", content: [], stop_reason: "end_turn" });
  }, persistentCache);
  let instance;
  async function replay(session, inputs, render) {
    // Simulate reloads with a fresh translator, including a fresh in-memory LRU.
    if (!instance || persistentCache) instance = await build();
    instance.calls.length = 0;
    const messages = [];
    expected = [];
    for (const content of inputs) {
      if (messages.length) {
        messages.push({ role: "assistant", content: "Done." });
        expected.push({ role: "assistant", content: "Done." });
      }
      messages.push({ role: "user", content });
      expected.push({ role: "user", content: render(content) });
    }
    const response = await instance.bridge.fetch(endpoint, {
      method: "POST", headers: { "x-magpie-session": session },
      body: JSON.stringify({ model: "fixture", messages, max_tokens: 128 }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.equal(instance.bridge.metrics.cache_storage_failure, undefined);
    return instance.calls.length;
  }

  const chunks = [];
  const chars = lines.join("\n").length;
  // Boundary edits change a neighbor's excerpt. An interior edit affects only its own chunk.
  for (const edit of [null, [7, 1], [3, 1], [5, 920], null]) {
    if (edit) {
      const [index, offset] = edit;
      const line = lines[index];
      lines[index] = line.slice(0, offset) + "改" + line.slice(offset + 1);
    }
    chunks.push(await replay("fragments", [lines.join("\n")], () => lines.map(translate).join("\n")));
  }
  assert.deepEqual(chunks, [8, 2, 2, 1, 0]);

  const turns = Array.from({ length: 500 }, (_, index) => "请检查 task " + index);
  const history = [];
  for (const edit of [false, false, true]) {
    if (edit) turns[0] = "请检查 revised task";
    history.push(await replay("history", turns, (text) => text.replace("请检查 ", "Check ")));
  }
  assert.deepEqual(history, [500, 0, 1]);
  return { cache: persistentCache ? "SQLite reload" : "memory", chars, chunks, history };
}

const sandbox = await mkdtemp(join(tmpdir(), "bilingual-benchmark-"));
const previous = process.env.XDG_CACHE_HOME;
try {
  process.env.XDG_CACHE_HOME = sandbox;
  const chat = [];
  for (const sample of cases) chat.push(await measureChat(sample));
  const replay = [await measureReplay(false), await measureReplay(true)];
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ chat, replay }));
  } else {
    console.table(chat.map(({ name, calls, bytes, p50Ms, p95Ms }) => ({
      name, calls: calls.length, bytes, p50Ms, p95Ms,
    })));
    console.table(replay.map(({ cache, chars, chunks, history }) => ({
      cache, chars, chunks: chunks.join(","), history: history.join(","),
    })));
  }
} finally {
  if (previous === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = previous;
  await rm(sandbox, { recursive: true, force: true });
}
