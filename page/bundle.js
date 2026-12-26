(() => {
function providerChoices(value) {
  const entries = Array.isArray(value) ? value : value?.providers ?? value?.data ?? [];
  return entries.filter((entry) => entry && typeof entry.id === "string"
    && !/^(bilingual|group|auto)$/i.test(entry.id)).map(({ id, name }) => ({ id, name: name || id }));
}

function splitTarget(target) {
  const slash = target.indexOf("/");
  return slash > 0 ? { provider: target.slice(0, slash), model: target.slice(slash + 1) }
    : { provider: "", model: "" };
}

function normalizeBaseURL(value) {
  return String(value ?? "").trim().replace(/\/+$/, "").replace(/\/chat\/completions$/i, "").replace(/\/+$/, "");
}

function resolveModelInput(provider, model, knownProviders = []) {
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

function routeAlias(target, targets) {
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

function manualRoute(form) {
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

function makeOptions(current, form) {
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
  const options = { ...current };
  delete options.streamMode;
  return {
    ...options,
    ...(current.formerAliases && { formerAliases }),
    targetModels,
    translator,
    enable: form.enable,
    previewInput: form.previewInput ?? false,
    persistentCache: form.persistentCache ?? current.persistentCache ?? false,
    inputTranslation: form.inputTranslation,
    outputTranslation: form.outputTranslation,
  };
}


const element = (id) => document.getElementById(id);
const select = element("provider");
let current = {};
let targets = {};
let catalog = {};
let knownIds = [];
let baseline = "";
let editing = false;
let manualTarget = "";

function status(text, tone = "") {
  const node = element("status");
  node.textContent = text;
  node.dataset.error = String(tone === "error");
  node.dataset.tone = tone;
}

function readForm() {
  return {
    targetModels: { ...targets },
    baseURL: normalizeBaseURL(element("base-url").value),
    translatorModel: element("translator-model").value.trim(),
    enable: element("enabled").checked,
    previewInput: element("preview-input").checked,
    persistentCache: element("persistent-cache").checked,
    inputTranslation: element("input-translation").checked,
    outputTranslation: element("output-translation").checked,
  };
}

function syncForm() {
  const on = element("enabled").checked;
  const input = element("input-translation");
  const output = element("output-translation");
  input.disabled = output.disabled = !on;
  element("direction-group").dataset.disabled = String(!on);
  element("direction-hint").hidden = !on || input.checked || output.checked;
  const notice = element("preview-notice");
  const preview = element("preview-input").checked;
  notice.hidden = !preview && !current.previewInput;
  notice.textContent = preview
    ? "仅预览发出的译文。启用期间对话只返回译后文本，不调用工作模型。"
    : "保存设置后，恢复工作模型正常回复。";
  const dirty = editing || JSON.stringify(readForm()) !== baseline;
  status(dirty ? "有未保存的更改" : "", dirty ? "dirty" : "");
}

function updateProviders(available) {
  const previous = select.value;
  const providers = new Map(providerChoices(available).map(({ id, name }) => [id, name]));
  for (const target of [...Object.values(targets), ...catalog.models.map((model) => model.target)]) {
    const { provider } = splitTarget(target);
    if (!providers.has(provider)) providers.set(provider, provider);
  }
  knownIds = [...providers.keys()];
  select.replaceChildren();
  for (const [id, name] of providers) {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = name === id ? id : name + " (" + id + ")";
    select.append(option);
  }
  const first = Object.values(targets)[0] || catalog.models.find((model) => model.enabled)?.target || "";
  select.value = providers.has(previous) ? previous : splitTarget(first).provider || knownIds[0] || "";
  select.disabled = !knownIds.length;
}

function renderTabs() {
  const tabs = element("route-tabs");
  tabs.replaceChildren();
  tabs.hidden = !Object.keys(targets).length;
  if (tabs.hidden) return;
  const label = document.createElement("span");
  label.textContent = "编辑已有别名";
  tabs.append(label);
  for (const [alias, target] of Object.entries(targets)) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "bilingual/" + alias;
    button.addEventListener("click", () => {
      if (editing) {
        try { applyRoute(); } catch (error) { status(error.message, "error"); return; }
      }
      const { provider, model } = splitTarget(targets[alias] || target);
      select.value = provider;
      element("search").value = "";
      element("alias").value = alias;
      element("model").value = model;
      manualTarget = target;
      editing = false;
      renderModels();
      previewRoute();
      syncForm();
    });
    tabs.append(button);
  }
}

function manualInput() {
  const provider = select.value;
  const model = element("model").value.trim();
  // A catalog ID can itself start with a known provider, e.g. openrouter/openai/gpt.
  const target = provider + "/" + model;
  const exact = target === manualTarget || catalog.models.some((entry) => entry.target === target);
  const resolved = exact ? { provider, model } : resolveModelInput(provider, model, knownIds);
  return { alias: element("alias").value.trim(), ...resolved };
}

function previewRoute() {
  const { provider, model, alias } = manualInput();
  element("route-preview").textContent = model && alias
    ? "bilingual/" + alias + " → " + provider + "/" + model
    : "粘贴供应商/模型或填写模型 ID。同名别名将更新原映射。";
}

function applyRoute() {
  const form = manualInput();
  const route = manualRoute(form);
  if (catalog.models.some((item) => item.target === route[form.alias] && !item.enabled)
    && current.targetModels?.[form.alias] !== route[form.alias]) {
    throw new Error("请先在 MAGPIE 供应商中启用该模型，再刷新目录。");
  }
  Object.assign(targets, route);
  manualTarget = "";
  select.value = form.provider;
  element("search").value = element("model").value = "";
  element("alias").value = "";
  editing = false;
  renderModels();
  previewRoute();
  syncForm();
}

function modelRows() {
  const prefix = select.value + "/";
  const rows = new Map();
  for (const model of catalog.models) {
    if (model.target.startsWith(prefix)) rows.set(model.target, { ...model, aliases: [] });
  }
  // Keep saved aliases visible even when their provider is offline or the catalog changed.
  for (const [alias, target] of Object.entries({ ...current.targetModels, ...targets })) {
    if (!target.startsWith(prefix)) continue;
    if (!rows.has(target)) rows.set(target, { target, aliases: [], missing: true });
    rows.get(target).aliases.push(alias);
  }
  const query = element("search").value.trim().toLowerCase();
  const visible = [];
  for (const model of rows.values()) {
    for (const alias of model.aliases.length ? model.aliases : [""]) {
      if ([model.target, model.name, alias].join(" ").toLowerCase().includes(query)) {
        visible.push({ ...model, alias, checked: targets[alias] === model.target });
      }
    }
  }
  return visible.sort((a, b) => Number(!!b.enabled) - Number(!!a.enabled));
}

function toggle(row, checked) {
  if (!checked) delete targets[row.alias];
  else targets[row.alias || routeAlias(row.target, { ...current.formerAliases, ...current.targetModels, ...targets })] = row.target;
}

function renderModels() {
  const rows = modelRows();
  const list = element("model-list");
  const scroll = list.scrollTop;
  list.replaceChildren();
  for (const row of rows) {
    const label = document.createElement("label");
    label.className = "model-row";
    label.title = [row.target, row.context && "最大输入 " + row.context.toLocaleString(), row.output && "最大输出 " + row.output.toLocaleString(),
      row.efforts?.length && "推理档位 " + row.efforts.join(" / ")].filter(Boolean).join(" · ");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = row.checked;
    box.disabled = !row.enabled && !row.alias;
    box.addEventListener("change", () => {
      toggle(row, box.checked);
      renderModels();
      syncForm();
      list.children[rows.indexOf(row)]?.children?.[0]?.focus?.({ preventScroll: true });
    });
    label.append(box);
    const title = document.createElement("span");
    const id = splitTarget(row.target).model;
    title.textContent = row.name || id;
    const info = document.createElement("small");
    info.textContent = [row.name && row.name !== id && id,
      (row.whole || row.context) && (row.whole || row.context).toLocaleString() + " 上下文", row.images && "图片",
      row.missing ? "目录外映射" : !row.enabled && "请先在 MAGPIE 启用"].filter(Boolean).join(" · ");
    if (info.textContent) title.append(info);
    label.append(title);
    if (row.alias) {
      const alias = document.createElement("code");
      alias.textContent = "bilingual/" + row.alias;
      label.append(alias);
    }
    list.append(label);
  }
  list.scrollTop = scroll;
  const selected = rows.filter((row) => row.checked).length;
  const filtered = !!element("search").value.trim();
  element("select-all").textContent = filtered ? "全选匹配的可用模型" : "全选可用模型";
  element("clear").textContent = filtered ? "取消匹配项" : "取消选择";
  element("count").textContent = "已选 " + selected + " / " + rows.length + " · 全部供应商共 " + Object.keys(targets).length + " 条映射";
  element("select-all").disabled = !rows.some((row) => row.enabled && !row.checked);
  element("clear").disabled = !selected;
  const hints = [];
  if (!catalog.live) hints.push(catalog.cached ? "网关暂不可用，当前显示缓存。" : "目录暂不可用，可手动配置或刷新重试。");
  else if (!catalog.cached) hints.push("当前仅显示网关已启用的模型。");
  if (!rows.length && filtered) hints.push("没有匹配的模型。");
  else if (!rows.length && catalog.live) hints.push("当前供应商暂无模型。");
  element("catalog-hint").textContent = hints.join(" ");
  renderTabs();
}

async function refresh() {
  const button = element("refresh");
  button.disabled = true;
  button.textContent = "读取中…";
  try {
    const [available, result] = await Promise.allSettled([magpie.read("providers:list"), magpie.catalog?.()]);
    catalog = result.value ?? { models: catalog.models ?? [], cached: !!catalog.models?.length };
    updateProviders(available.value);
    renderModels();
  } finally {
    button.disabled = false;
    button.textContent = "刷新目录";
  }
}

async function save(event) {
  event.preventDefault();
  const button = element("save");
  if (button.disabled || !element("settings").reportValidity()) return;
  button.disabled = true;
  button.textContent = "保存中…";
  try {
    if (editing) {
      element("manual").open = true;
      applyRoute();
    }
    const form = readForm();
    const next = makeOptions(current, form);
    current = await magpie.options.set(next);
    baseline = JSON.stringify(form);
    renderModels();
    syncForm();
    status("设置已保存，正在同步代理模型…");
    const synced = await magpie.syncModels?.(current.targetModels);
    if (JSON.stringify(readForm()) === baseline && !editing) {
      element("base-url").value = form.baseURL;
      element("translator-model").value = form.translatorModel;
      if (synced) status("已同步 " + Object.keys(current.targetModels).length + " 个代理模型。", "success");
      else status("设置已保存，尚未确认同步。请检查「双语翻译代理」的 API Key 和网关后重新保存。", "error");
    } else syncForm();
  } catch (error) {
    status(error.message || "保存失败，请重试。", "error");
  } finally {
    button.disabled = false;
    button.textContent = "保存设置";
  }
}

function diagnosticMessage(code) {
  const match = /^BILINGUAL_(TRANSLATOR|GATEWAY)_HTTP_(\d+)$/.exec(code);
  if (match) {
    const source = match[1] === "TRANSLATOR" ? "翻译服务" : "工作模型";
    const reason = { 401: "认证失败，请检查密钥", 403: "拒绝访问，请检查供应商权限及网络",
      429: "请求限流，请稍后重试" }[match[2]] ?? "请求失败";
    return source + " " + match[2] + " · " + reason;
  }
  const reasons = {
    BILINGUAL_TRANSLATOR_TIMEOUT: "翻译服务超时",
    BILINGUAL_REQUEST_TIMEOUT: "请求超过总时限",
    BILINGUAL_GATEWAY_NETWORK: "无法连接工作模型网关",
    BILINGUAL_TRANSLATOR_NETWORK: "无法连接翻译服务",
    BILINGUAL_INVALID_REVIEW: "译文审校格式异常",
    BILINGUAL_TRANSLATOR_NOT_CONFIGURED: "请配置翻译模型和密钥",
    BILINGUAL_GATEWAY_STREAM_ERROR: "工作模型返回流式错误",
  };
  return reasons[code] ?? code;
}

function diagnosticControls() {
  const panel = element("diagnostics");
  const button = element("refresh-stats");
  const notice = element("stats-status");
  const duration = (ms) => ms == null ? "—" : ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(2) + " 秒";
  const percent = (value) => value == null ? "—" : value + "%";
  async function refreshStats() {
    if (!panel.open || button.disabled) return;
    button.disabled = true;
    notice.textContent = "正在读取统计…";
    try {
      const stats = await magpie.stats();
      element("stats-input").textContent = duration(stats.averageInputMs);
      element("stats-model").textContent = duration(stats.averageModelMs);
      element("stats-first").textContent = duration(stats.averageFirstMs);
      element("stats-hit").textContent = percent(stats.hitRate);
      element("stats-history").textContent = percent(stats.historyRate);
      element("stats-retry").textContent = percent(stats.retryRate);
      element("stats-calls").textContent = stats.calls + " 次 · 失败 " + stats.failures + " 次 · 回退原文 " + stats.fallbacks + " 次";
      element("stats-tokens").textContent = stats.reported
        ? "输入 " + stats.promptTokens.toLocaleString() + " · 输出 " + stats.completionTokens.toLocaleString()
        : "暂无用量";
      element("stats-cost").textContent = stats.priced
        ? stats.estimatedCost.toLocaleString(undefined, { maximumFractionDigits: 6 }) + "（已计价 " + stats.priced + " 次）"
        : "暂无计价数据";
      const error = element("stats-error");
      error.hidden = !stats.lastError;
      if (stats.lastError) {
        error.textContent = "最近异常 · " + new Date(stats.lastError.at).toLocaleTimeString() + " · " + diagnosticMessage(stats.lastError.code);
      }
      element("stats-body").hidden = false;
      notice.textContent = "今日平均耗时 · " + new Date().toLocaleTimeString() + " 更新";
    } catch {
      element("stats-body").hidden = true;
      notice.textContent = "统计暂不可用，请检查插件服务后重试。";
    } finally {
      button.disabled = false;
    }
  }
  button.disabled = false;
  panel.addEventListener("toggle", refreshStats);
  button.addEventListener("click", refreshStats);
}

function cacheControls() {
  const sessions = element("cache-session");
  const single = element("clear-session");
  const all = element("clear-cache");
  const advanced = element("advanced");
  element("cache-policy").textContent = "按最近使用时间排序。闲置 " + (current.sessionIdleDays ?? 30)
    + " 天后清理，超过 " + (current.cacheMaxMiB ?? 128) + " MiB 时优先移除最久未使用的会话。";
  let busy = false;
  async function refreshSessions() {
    if (!advanced.open || !magpie.cacheSessions || busy) return;
    busy = true;
    sessions.disabled = single.disabled = all.disabled = true;
    const prompt = document.createElement("option");
    prompt.value = "";
    prompt.textContent = "正在读取会话…";
    sessions.replaceChildren(prompt);
    try {
      const rows = await magpie.cacheSessions();
      prompt.textContent = rows.length ? "选择要清理的会话" : "暂无已保存的会话";
      for (const { id, touched } of rows) {
        const option = document.createElement("option");
        option.value = id;
        option.textContent = new Date(touched).toLocaleString("zh-CN") + " · " + id.slice(0, 8);
        sessions.append(option);
      }
      sessions.disabled = !rows.length;
    } catch {
      prompt.textContent = "读取失败，请重新展开后重试";
    } finally { busy = false; all.disabled = false; }
  }
  async function clear(id) {
    if (busy) return;
    busy = true;
    sessions.disabled = single.disabled = all.disabled = true;
    try {
      await magpie.clearTranslations(id);
      status(id ? "已清理所选会话的缓存。" : "已清理全部会话的缓存。", "success");
    } catch {
      status("清理失败，请检查插件服务后重试。", "error");
    } finally {
      busy = false;
      all.disabled = false;
      await refreshSessions();
    }
  }
  sessions.addEventListener("change", () => { single.disabled = !sessions.value; });
  single.addEventListener("click", () => { if (sessions.value) void clear(sessions.value); });
  all.addEventListener("click", () => clear(""));
  advanced.addEventListener("toggle", refreshSessions);
  void refreshSessions();
}

async function start() {
  await magpie.ready;
  current = await magpie.options.get() ?? {};
  targets = { ...current.targetModels };
  element("base-url").value = current.translator?.baseURL ?? "https://api.deepseek.com";
  element("translator-model").value = current.translator?.model ?? (element("base-url").value === "https://api.deepseek.com" ? "deepseek-flash" : "");
  element("enabled").checked = current.enable !== false;
  element("preview-input").checked = current.previewInput === true;
  element("persistent-cache").checked = current.persistentCache === true;
  element("advanced").open = current.previewInput === true;
  element("input-translation").checked = current.inputTranslation !== false;
  element("output-translation").checked = current.outputTranslation !== false;
  element("alias").value = "";
  baseline = JSON.stringify(readForm());
  await refresh();
  element("manual").open = !catalog.models.length;
  element("refresh").addEventListener("click", refresh);
  select.addEventListener("change", () => {
    const nextProvider = select.value;
    if (editing) {
      select.value = splitTarget(manualTarget).provider;
      try { applyRoute(); } catch (error) { status(error.message, "error"); return; }
      select.value = nextProvider;
    }
    element("search").value = "";
    manualTarget = "";
    element("model").value = "";
    element("alias").value = "";
    renderModels();
    previewRoute();
  });
  element("search").addEventListener("input", renderModels);
  for (const id of ["select-all", "clear"]) {
    element(id).addEventListener("click", () => {
      for (const row of modelRows()) {
        if (id === "clear" && row.checked) toggle(row, false);
        if (id === "select-all" && row.enabled && !row.checked) toggle(row, true);
      }
      renderModels();
      syncForm();
    });
  }
  for (const id of ["alias", "model"]) {
    const edit = () => {
      const form = manualInput();
      manualTarget = form.provider + "/" + form.model;
      editing = !!form.model && targets[form.alias] !== manualTarget;
      previewRoute();
      syncForm();
    };
    element(id).addEventListener("input", edit);
    element(id).addEventListener("change", () => {
      const { model, provider } = manualInput();
      select.value = provider;
      manualTarget = provider + "/" + model;
      element("model").value = model;
      renderModels();
      edit();
    });
  }
  element("apply-route").addEventListener("click", () => {
    try { applyRoute(); } catch (error) { status(error.message, "error"); }
  });
  cacheControls();
  diagnosticControls();
  for (const id of ["base-url", "translator-model", "enabled", "preview-input", "persistent-cache", "input-translation", "output-translation"]) {
    element(id).addEventListener("input", syncForm);
    element(id).addEventListener("change", syncForm);
  }
  element("settings").addEventListener("submit", save);
  element("save").addEventListener("click", save);
  element("save").disabled = false;
  previewRoute();
  syncForm();
}

start().catch((error) => status(error.message || "页面加载失败，请重新加载插件。", "error"));

})();
