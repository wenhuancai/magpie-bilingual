import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  providerChoices,
  routeAlias,
  splitTarget,
  normalizeBaseURL,
  resolveModelInput,
  makeOptions,
} from "../page/settings.js";
import { modelCatalog } from "../src/catalog.mjs";
import { configuration } from "../src/config.mjs";

test("settings page is declared with a scoped read permission", async () => {
  const packageInfo = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(packageInfo.magpie.page.file, "page/boot.html");
  assert.equal(packageInfo.magpie.page.service.option, "catalogPort");
  assert.equal(packageInfo.magpie.page.icon, "page/icon.svg");
  assert.deepEqual(packageInfo.magpie.permissions, ["providers:list"]);
  assert.ok(packageInfo.files.includes("page"));
});

test("provider choices exclude virtual routing and preserve names", () => {
  assert.deepEqual(providerChoices({ providers: [
    { id: "bilingual", name: "Bilingual" }, { id: "group" },
    { id: "codex", name: "Codex" }, { id: "agy-cli" },
  ] }), [{ id: "codex", name: "Codex" }, { id: "agy-cli", name: "agy-cli" }]);
  assert.deepEqual(splitTarget("codex/gpt-6-sol"), { provider: "codex", model: "gpt-6-sol" });
});

test("visual form saves a native model and translator without dropping other options", async () => {
  const current = {
    gateway: "http://127.0.0.1:3425", cacheTTL: 5000,
    targetModels: { coding: "codex/old", second: "grok/grok-4.7" },
    translator: { baseURL: "https://api.deepseek.com", model: "previous", retries: 2 },
  };
  const result = makeOptions(current, {
    alias: "coding", provider: "codex", model: "gpt-6-sol",
    baseURL: "https://api.deepseek.com/", translatorModel: "deepseek-flash",
    enable: true, inputTranslation: true, outputTranslation: false,
    previewInput: true,
  });
  assert.equal(result.targetModels.coding, "codex/gpt-6-sol");
  assert.equal(result.targetModels.second, "grok/grok-4.7");
  assert.equal(result.translator.model, "deepseek-flash");
  assert.equal(result.translator.retries, 2);
  assert.equal(result.cacheTTL, 5000);
  assert.equal(result.outputTranslation, false);
  assert.equal(result.previewInput, true);
  assert.deepEqual(result.translator.trustedOrigins, ["https://api.deepseek.com"]);
  await configuration(result);
  assert.equal(current.targetModels.coding, "codex/old");
});

test("changing translation provider replaces the old origin permission", async () => {
  const result = makeOptions({ translator: { trustedOrigins: ["https://old.example"] } }, {
    alias: "coding", provider: "codex", model: "gpt-6-sol",
    baseURL: "https://new.example/v1", translatorModel: "cheap-model",
    enable: true, inputTranslation: true, outputTranslation: true,
  });
  assert.deepEqual(result.translator.trustedOrigins, ["https://new.example"]);
  await configuration({ ...result, gateway: "http://127.0.0.1:3425" });
});

test("visual form blocks invalid routes and insecure translation URLs", () => {
  const input = { alias: "coding", provider: "codex", model: "gpt-6-sol",
    baseURL: "https://api.deepseek.com", translatorModel: "deepseek-flash",
    enable: true, inputTranslation: true, outputTranslation: true };
  for (const change of [
    { alias: "../invalid" }, { provider: "bilingual" }, { provider: "group" },
    { model: "nested//model" }, { model: "bilingual/coding" }, { baseURL: "http://127.0.0.1:8080" },
    { baseURL: "https://user:password@api.deepseek.com" }, { translatorModel: "" },
  ]) assert.throws(() => makeOptions({}, { ...input, ...change }));
});

test("helpers normalize pasted chat/completions endpoints and provider/model strings", () => {
  assert.equal(normalizeBaseURL("https://api.deepseek.com/chat/completions/"), "https://api.deepseek.com");
  assert.equal(normalizeBaseURL("https://api.openai.com/v1/chat/completions"), "https://api.openai.com/v1");
  assert.deepEqual(
    resolveModelInput("anthropic", "codex/gpt-5.4", ["anthropic", "codex"]),
    { provider: "codex", model: "gpt-5.4" },
  );
  assert.deepEqual(
    resolveModelInput("codex", "unknown/gpt-5.4", ["codex"]),
    { provider: "codex", model: "unknown/gpt-5.4" },
  );
  const saved = makeOptions({}, {
    alias: "coding",
    provider: "codex",
    model: "gpt-5.4",
    baseURL: "https://api.openai.com/v1/chat/completions",
    translatorModel: "gpt-4o-mini",
    enable: true,
    inputTranslation: true,
    outputTranslation: true,
  });
  assert.equal(saved.translator.baseURL, "https://api.openai.com/v1");
});

test("gateway selects active models while cached metadata fills unpicked rows without credentials", () => {
  const cache = [{ id: "work", key: "private", models: [
    { id: "org/model", name: "Previous", on: false, images: true, context: 4000, whole: 6000 },
    { id: "off", on: true, headers: { Authorization: "private" } },
  ] }, { id: "bilingual", models: [{ id: "coding" }] }];
  const models = modelCatalog(cache, [
    { id: "work/org/model", owned_by: "work", display_name: "New", reasoning_levels: ["low", "high"], max_output_tokens: 2000 },
    { id: "work/added" }, { id: "auto/added", owned_by: "work" }, { id: "group/fallback" }, { id: "bilingual/test" },
  ]);
  assert.deepEqual([...models.keys()], ["work/org/model", "work/off", "work/added"]);
  assert.deepEqual(models.get("work/org/model"), {
    target: "work/org/model", name: "New", context: 4000, whole: 6000, output: 2000,
    enabled: true, images: true, efforts: ["low", "high"],
  });
  assert.equal(models.get("work/off").enabled, false);
  assert.doesNotMatch(JSON.stringify([...models.values()]), /private/);
  assert.equal(modelCatalog(cache, null).get("work/off").enabled, true);
  assert.equal(modelCatalog(cache, []).get("work/off").enabled, false);
});

test("generated aliases avoid existing mappings and preserve nested model IDs", async () => {
  assert.deepEqual(resolveModelInput("work", "work/org/model"), { provider: "work", model: "org/model" });
  assert.equal(routeAlias("work/org/model", {}), "org-model");
  const first = { "org-model": "other/org/model" };
  assert.equal(routeAlias("work/org/model", first), "work-org-model");
  const alias = routeAlias("work/org/model", { ...first, "WORK-org-model": "old/model" });
  assert.equal(alias, "work-org-model-2");
  await configuration({ targetModels: { [alias]: "work/org/model" } });
  await assert.rejects(configuration({ targetModels: { bad: "auto/test" } }));
});
