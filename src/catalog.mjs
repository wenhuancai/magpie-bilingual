import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { readLimited } from "./translator.mjs";

const validProvider = (id) => typeof id === "string" && /^[\w.-]+$/.test(id) && !/^(auto|group|bilingual)$/i.test(id);
const validModel = (id) => typeof id === "string" && /^[^/\s]+(?:\/[^/\s]+)*$/.test(id);
const positive = (n) => Number.isSafeInteger(n) && n > 0 ? n : undefined;
const nameOf = (name, fallback) => typeof name === "string" && name.trim() ? name : fallback;

// The Providers view includes unpicked models. Only project model fields into the catalog.
async function cachedProviders() {
  const root = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  try {
    const state = JSON.parse(await readFile(join(root, "magpie", "providers-state.json"), "utf8"));
    const providers = state?.providers?.providers;
    if (Array.isArray(providers)) return providers;
  } catch {}
  return null;
}

function levels(value) {
  return Array.isArray(value) ? value.filter((v) => typeof v === "string" && /^[a-z0-9_-]+$/i.test(v)) : [];
}

export function modelCatalog(providers, live) {
  const models = new Map();
  for (const provider of providers ?? []) {
    if (!validProvider(provider?.id) || !Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      if (!validModel(model?.id)) continue;
      const target = provider.id + "/" + model.id;
      models.set(target, {
        target, name: nameOf(model.name, model.id),
        enabled: !live && !provider.off && provider.ready !== false && model.on === true,
        context: positive(model.context), whole: positive(model.whole), output: positive(model.output),
        images: typeof model.images === "boolean" ? model.images : undefined,
        efforts: levels(model.efforts),
      });
    }
  }
  for (const model of live ?? []) {
    const target = model?.id;
    if (typeof target !== "string") continue;
    const slash = target.indexOf("/");
    const provider = target.slice(0, slash);
    const id = target.slice(slash + 1);
    if (slash <= 0 || !validProvider(provider) || !validModel(id)
      || (model.owned_by && model.owned_by !== provider)) continue;
    const cached = models.get(target);
    models.set(target, {
      target, name: nameOf(model.display_name || model.name, cached?.name || id), enabled: true,
      context: positive(model.context_window) ?? cached?.context,
      whole: cached?.whole,
      output: positive(model.max_output_tokens) ?? cached?.output,
      images: Array.isArray(model.modalities?.input) ? model.modalities.input.includes("image") : cached?.images,
      efforts: levels(model.reasoning_levels ?? cached?.efforts),
    });
  }
  return models;
}

async function gatewayModels(gateway) {
  const signal = AbortSignal.timeout(2500);
  try {
    const response = await fetch(gateway + "/v1/models", {
      signal, redirect: "error", headers: { authorization: "Bearer magpie-bilingual" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const { data } = JSON.parse(await readLimited(response, 16 * 1024 * 1024, signal));
    if (Array.isArray(data)) return data;
  } catch {}
  return null;
}

export async function publishedAliases(gateway) {
  const live = await gatewayModels(gateway);
  return live?.filter((model) => typeof model?.id === "string" && model.id.startsWith("bilingual/"))
    .map((model) => model.id.slice("bilingual/".length));
}

export async function loadCatalog(gateway) {
  const [providers, live] = await Promise.all([cachedProviders(), gatewayModels(gateway)]);
  return { models: [...modelCatalog(providers, live).values()], cached: !!providers, live: !!live };
}

// Loading the plugin can precede gateway startup. Never call the gateway from config().
export async function proxyModels(targets, formerAliases = {}) {
  const cached = modelCatalog(await cachedProviders());
  const names = new Map();
  const byProvider = new Map();
  const entries = Object.entries(targets).map(([alias, target]) => {
    const [provider, ...parts] = target.split("/");
    const model = cached.get(target);
    const name = model?.name || parts.join("/");
    const key = provider + "/" + name;
    byProvider.set(key, (byProvider.get(key) ?? 0) + 1);
    names.set(name, (names.get(name) ?? 0) + 1);
    return { alias, target, model, name, provider };
  });
  return Object.fromEntries(entries.map(({ alias, target, model, name, provider }) => {
    const suffix = byProvider.get(provider + "/" + name) > 1 ? alias : provider;
    const descriptor = {
      name: names.get(name) > 1 ? name + " · " + suffix : name,
      tool_call: true,
      modalities: { input: model?.images === false ? ["text"] : ["text", "image"] },
    };
    const former = Object.keys(formerAliases).filter((old) => formerAliases[old] === target);
    if (former.length) descriptor.former = former;
    if (model?.context || model?.output || model?.whole) {
      descriptor.limit = { context: model.whole ?? model.context, input: model.context, output: model.output };
    }
    if (model?.efforts.length) {
      descriptor.reasoning = true;
      descriptor.variants = Object.fromEntries(model.efforts.map((level) => [level, {}]));
    }
    return [alias, descriptor];
  }));
}
