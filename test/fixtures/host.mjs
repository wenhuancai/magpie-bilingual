import { translationInput, translationResponse } from "./translation.mjs";
import Plugin from "../../index.mjs";
import { createBridge } from "../../src/bridge.mjs";

export default async function HostFixture(input, options) {
  const hooks = await Plugin(input, { ...options, catalogPort: 0 });
  hooks.auth.loader = async () => {
    const bridge = await createBridge(options, async () => "fixture-not-a-secret", {
      fetcher: async (url, init) => {
        if (!url.startsWith("https://translator.example/")) return fetch(url, init);
        const request = JSON.parse(init.body);
        const source = translationInput(request.messages).source;
        const english = request.messages[0].content.includes("from Chinese to English");
        if (english && !["你好", "请调用工具"].includes(source.trim())) return new Response("", { status: 400 });
        const translated = english
          ? source.trim() === "请调用工具"
            ? "Call the provided tool with value 'Hello friend'. Do not respond with plain text before calling it. After the tool returns, reply with exactly: Hello friend."
            : "Reply with exactly: Hello friend."
          : "你好，朋友。";
        return translationResponse(translated);
      },
    });
    return { baseURL: "https://bilingual.invalid/v1", apiKey: "fixture", fetch: bridge.fetch };
  };
  return hooks;
}
