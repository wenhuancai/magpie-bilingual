import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

test("classic page script initializes providers and saved switches", async () => {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: "", checked: false, disabled: true, dataset: {}, children: [],
      append(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      addEventListener() {},
    });
    return nodes.get(id);
  };
  const bundle = await readFile(new URL("../page/bundle.js", import.meta.url), "utf8");
  const html = await readFile(new URL("../page/index.html", import.meta.url), "utf8");
  assert.ok(html.includes('src="bundle.js" defer'));
  assert.doesNotMatch(html, /stream-mode|翻译模式/);
  runInNewContext(bundle, {
    document: { getElementById: node, createElement: () => ({ append() {}, addEventListener() {} }) },
    magpie: {
      ready: Promise.resolve(),
      options: { get: async () => ({ targetModels: { coding: "codex/test" }, enable: true }) },
      read: async () => [{ id: "codex", name: "Codex" }],
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(node("provider").children[0].textContent, "Codex (codex)");
  assert.equal(node("provider").value, "codex");
  assert.equal(node("provider").disabled, false);
  assert.equal(node("enabled").checked, true);
  assert.equal(node("input-translation").checked, true);
  assert.equal(node("persistent-cache").checked, false);
  assert.equal(node("save").disabled, false);
});

async function settingsPage(catalog, syncModels = async () => true, stats) {
  const nodes = new Map();
  const makeElement = () => {
    const listeners = new Map();
    return {
      value: "",
      checked: false,
      disabled: true,
      hidden: false,
      open: false,
      textContent: "",
      dataset: {},
      children: [],
      attributes: {},
      append(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      setAttribute(name, val) { this.attributes[name] = val; },
      addEventListener(type, fn) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      dispatch(type, extra = {}) {
        for (const fn of listeners.get(type) ?? []) fn({ preventDefault() {}, currentTarget: this, ...extra });
      },
      reportValidity() { return true; },
      checkValidity() { return true; },
    };
  };
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeElement());
    return nodes.get(id);
  };
  let savedPayload = null;
  const bundle = await readFile(new URL("../page/bundle.js", import.meta.url), "utf8");
  runInNewContext(bundle, {
    URL,
    document: { getElementById: node, createElement: () => makeElement() },
    magpie: {
      ready: Promise.resolve(),
      options: {
        get: async () => ({
          targetModels: { coding: "codex/gpt-5.4", review: "anthropic/claude-sonnet-4-6" },
          translator: { baseURL: "https://api.deepseek.com", model: "deepseek-chat" },
          enable: true,
          previewInput: true,
          streamMode: "quality",
        }),
        set: async (next) => { savedPayload = next; return next; },
      },
      catalog, syncModels, stats,
      read: async () => [{ id: "codex", name: "Codex" }, { id: "anthropic", name: "Anthropic" }],
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  return { node, saved: () => savedPayload };
}

test("diagnostics load on demand and recover after a failed refresh", async () => {
  let calls = 0;
  const { node } = await settingsPage(undefined, undefined, async () => {
    if (++calls === 2) throw new Error("offline");
    return { averageInputMs: 12, averageModelMs: 1000, averageFirstMs: 2250, hitRate: 0, historyRate: null,
      retryRate: 10, calls: 10, failures: 1, fallbacks: 0, reported: 9, promptTokens: 150, completionTokens: 50,
      priced: 9, estimatedCost: 0.0001, lastError: { code: "BILINGUAL_TRANSLATOR_HTTP_429", at: Date.now() } };
  });
  assert.equal(calls, 0);
  node("diagnostics").open = true;
  node("diagnostics").dispatch("toggle");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(node("stats-hit").textContent, "0%");
  assert.equal(node("stats-history").textContent, "—");
  assert.equal(node("stats-first").textContent, "2.25 秒");
  assert.match(node("stats-error").textContent, /翻译服务 429/);
  for (const hidden of [true, false]) {
    node("refresh-stats").dispatch("click");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(node("stats-body").hidden, hidden);
    assert.equal(node("refresh-stats").disabled, false);
  }
});

test("settings page links master switch, preview notice, route tabs, and dirty save flow", async () => {
  const { node, saved } = await settingsPage();
  assert.equal(node("advanced").open, true);
  assert.equal(node("preview-notice").hidden, false);
  assert.equal(node("route-tabs").hidden, false);
  assert.equal(node("route-tabs").children.length, 3);
  assert.equal(node("status").textContent, "");

  node("route-tabs").children[2].dispatch("click");
  assert.equal(node("alias").value, "review");
  assert.equal(node("provider").value, "anthropic");
  assert.equal(node("model").value, "claude-sonnet-4-6");

  node("enabled").checked = false;
  node("enabled").dispatch("change");
  assert.equal(node("input-translation").disabled, true);
  assert.equal(node("output-translation").disabled, true);
  assert.equal(node("status").dataset.tone, "dirty");

  node("enabled").checked = true;
  node("input-translation").checked = false;
  node("output-translation").checked = false;
  node("output-translation").dispatch("change");
  assert.equal(node("direction-hint").hidden, false);

  node("model").value = "codex/gpt-5.4-mini";
  node("model").dispatch("change");
  assert.equal(node("provider").value, "codex");
  assert.equal(node("model").value, "gpt-5.4-mini");

  node("preview-input").checked = false;
  node("preview-input").dispatch("change");
  assert.match(node("preview-notice").textContent, /恢复工作模型正常回复/);
  node("output-translation").checked = true;
  node("output-translation").dispatch("change");
  node("persistent-cache").checked = true;
  node("persistent-cache").dispatch("change");

  node("settings").dispatch("submit");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(saved().targetModels.review, "codex/gpt-5.4-mini");
  assert.equal(saved().previewInput, false);
  assert.equal(Object.hasOwn(saved(), "streamMode"), false);
  assert.equal(saved().persistentCache, true);
  assert.equal(node("preview-notice").hidden, true);
  assert.equal(node("status").dataset.tone, "success");
});

test("selecting, filtering and removing aliases across providers persists through the sandbox save button", async () => {
  const { node, saved } = await settingsPage(async () => ({ live: true, cached: true, models: [
    { target: "codex/gpt-5.4", enabled: true },
    { target: "codex/org/mini:free", enabled: true },
    { target: "codex/unpicked", enabled: false },
    { target: "anthropic/mini", enabled: true },
  ] }));
  const box = (index) => node("model-list").children[index].children[0];
  assert.equal(box(0).checked, true);
  assert.equal(box(2).disabled, true);
  node("select-all").dispatch("click");
  node("search").value = "5.4";
  node("search").dispatch("input");
  node("clear").dispatch("click");
  node("provider").value = "anthropic";
  node("provider").dispatch("change");
  box(0).checked = true;
  box(0).dispatch("change");
  node("refresh").dispatch("click");
  await new Promise((resolve) => setImmediate(resolve));
  node("save").dispatch("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual({ ...saved().targetModels }, {
    review: "anthropic/claude-sonnet-4-6", "org-mini-free": "codex/org/mini:free",
    mini: "anthropic/mini",
  });
  assert.equal(saved().translator.model, "deepseek-chat");
});

test("failed visibility sync preserves saved settings and allows retry", async () => {
  let attempts = 0;
  const { node, saved } = await settingsPage(undefined, async (targets) => {
    assert.equal(targets.coding, "codex/gpt-5.4");
    return ++attempts > 1;
  });
  node("save").dispatch("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(saved().targetModels.coding, "codex/gpt-5.4");
  assert.match(node("status").textContent, /尚未确认同步/);
  node("save").dispatch("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(node("status").textContent, /已同步 2/);
});
