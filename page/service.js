// A page navigated to its local service still talks to the same sandbox parent.
(() => {
  if (parent === window) return;
  const endpoint = document.currentScript.dataset.catalog;
  let nextId = 0;
  const calls = new Map();
  function call(method, params) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject });
      parent.postMessage({ magpie: 1, method, id, params }, "*");
    });
  }
  function theme(data) {
    const root = document.documentElement;
    root.dataset.theme = data.dark ? "dark" : "light";
    root.style.colorScheme = root.dataset.theme;
    for (const [name, value] of Object.entries(data.tokens ?? {})) {
      root.style.setProperty("--magpie-" + name, value);
    }
  }
  addEventListener("message", ({ source, data }) => {
    if (source !== parent || data?.magpie !== 1) return;
    if (data.event === "theme") return theme(data.data);
    const pending = calls.get(data.id);
    if (!pending) return;
    calls.delete(data.id);
    if (data.error) pending.reject(new Error(data.error));
    else pending.resolve(data.result);
  });
  window.magpie = {
    ready: call("hello").then(theme),
    read: (name) => call("read", { name }),
    options: { get: () => call("options.get"), set: (options) => call("options.set", { options }) },
    async stats() {
      const response = await fetch(endpoint + "/stats", { redirect: "error", signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error("统计暂不可用");
      return response.json();
    },
    async cacheSessions() {
      const response = await fetch(endpoint + "/sessions", { redirect: "error", signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error("无法读取缓存会话");
      return response.json();
    },
    async clearTranslations(session = "") {
      const response = await fetch(endpoint + "/clear", { method: "POST", body: session, redirect: "error", signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error("清理失败");
    },
    async syncModels(targets) {
      const aliases = Object.keys(targets).sort();
      const body = JSON.stringify(aliases);
      const deadline = Date.now() + 15000;
      let pending = false;
      // options.set may restart Bun. The page and the gateway can recover at different times.
      for (let attempt = 0; attempt < 12 && Date.now() < deadline; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        try {
          const response = await fetch(endpoint + (pending ? "/sync?check" : "/sync"), {
            method: "POST", body, redirect: "error", signal: AbortSignal.timeout(12000),
          });
          if (!response.ok) continue;
          const state = await response.json();
          if (state === "ready") return true;
          if (state === "pending") pending = true;
          if (state === "failed" || state === "offline") return false;
        } catch { /* The service may still be starting. */ }
      }
      return false;
    },
    async catalog() {
      const request = () => fetch(endpoint, { redirect: "error", signal: AbortSignal.timeout(5000) });
      const response = await request().catch(async () => {
        await new Promise((resolve) => setTimeout(resolve, 750));
        return request();
      });
      if (!response.ok) throw new Error("模型目录暂不可用");
      return response.json();
    },
  };
})();
