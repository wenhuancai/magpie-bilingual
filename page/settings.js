export function providerChoices(value) {
  const entries = Array.isArray(value) ? value : value?.providers ?? value?.data ?? [];
  return entries.filter((entry) => entry && typeof entry.id === "string"
    && !/^(bilingual|group|auto)$/i.test(entry.id)).map(({ id, name }) => ({ id, name: name || id }));
}

export function splitTarget(target) {
  const slash = target.indexOf("/");
  return slash > 0 ? { provider: target.slice(0, slash), model: target.slice(slash + 1) }
    : { provider: "", model: "" };
}

export function normalizeBaseURL(value) {
  return String(value ?? "").trim().replace(/\/+$/, "").replace(/\/chat\/completions$/i, "").replace(/\/+$/, "");
}

export function resolveModelInput(provider, model, knownProviders = []) {
  const cleanProvider = String(provider ?? "").trim();
  const cleanModel = String(model ?? "").trim();
  const slash = cleanModel.indexOf("/");
  if (slash <= 0 || slash === cleanModel.length - 1) return { provider: cleanProvider, model: cleanModel };
  const prefix = cleanModel.slice(0, slash);
  const rest = cleanModel.slice(slash + 1);
  if (/\s|^\/|\/\//.test(rest)) return { provider: cleanProvider, model: cleanModel };
  if (prefix === cleanProvider || knownProviders.includes(prefix)) {
    return { provider: prefix, model: rest };
  }
  return { provider: cleanProvider, model: cleanModel };
}

export function routeAlias(target, targets) {
  const { provider, model } = splitTarget(target);
  const sanitize = (id) => id.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^[^a-zA-Z0-9]+/, "");
  const base = sanitize(model) || "model";
  const used = new Set(Object.keys(targets).map((alias) => alias.toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  const qualified = (sanitize(provider) || "provider") + "-" + base;
  let alias = qualified;
  for (let i = 2; used.has(alias.toLowerCase()); i++) alias = qualified + "-" + i;
  return alias;
}

export function manualRoute(form) {
  const alias = form.alias.trim();
  const provider = form.provider.trim();
  const model = form.model.trim();
  if (!/^[A-Za-z0-9][\w.-]*$/.test(alias)) {
    throw new Error("模型别名需以字母或数字开头，仅限字母、数字、点、下划线或短横线。");
  }
  if (!/^[a-zA-Z0-9][\w.-]*$/.test(provider) || ["bilingual", "group", "auto"].includes(provider.toLowerCase())) {
    throw new Error("请选择有效的工作模型供应商（不可选择双语翻译代理自身或分组路由）。");
  }
  if (!model) {
    throw new Error("请填写工作模型的模型 ID。");
  }
  if (/^bilingual\//i.test(model)) {
    throw new Error("请填写上游工作模型的 ID，而非 bilingual/ 虚拟别名。");
  }
  if (!/^[^/\s]+(?:\/[^/\s]+)*$/.test(model)) {
    throw new Error("模型 ID 不能包含空格或空路径段。");
  }
  return { [alias]: provider + "/" + model };
}

export function makeOptions(current, form) {
  const targetModels = form.targetModels ?? { ...current.targetModels, ...manualRoute(form) };
  const baseURL = normalizeBaseURL(form.baseURL);
  const translatorModel = form.translatorModel.trim();
  let parsed;
  try { parsed = new URL(baseURL); } catch { throw new Error("请填写有效的翻译服务接口地址（以 https:// 开头）。"); }
  if (parsed.protocol !== "https:") {
    throw new Error("出于隐私安全保护，翻译服务接口地址必须使用 https://。");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("接口地址仅填基础路径（如 https://api.deepseek.com），请勿包含账号密码、? 参数或 # 锚点。");
  }
  if (!translatorModel) {
    throw new Error("请填写翻译模型名称（例如 deepseek-flash）。");
  }
  const translator = { ...current.translator, baseURL, model: translatorModel,
    trustedOrigins: [parsed.origin] };
  const selected = new Set(Object.values(targetModels));
  const formerAliases = Object.fromEntries(Object.entries(current.formerAliases ?? {})
    .filter(([alias, target]) => selected.has(target) && !Object.hasOwn(targetModels, alias)));
  return {
    ...current,
    ...(current.formerAliases && { formerAliases }),
    targetModels,
    translator,
    enable: form.enable,
    previewInput: form.previewInput ?? false,
    persistentCache: form.persistentCache ?? current.persistentCache ?? false,
    inputTranslation: form.inputTranslation,
    outputTranslation: form.outputTranslation,
    streamMode: form.streamMode ?? current.streamMode ?? "balanced",
  };
}
