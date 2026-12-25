import { createBridge } from "./src/bridge.mjs";
import { configuration } from "./src/config.mjs";
import { proxyModels } from "./src/catalog.mjs";
import { recordMetric } from "./src/translation-stats.mjs";
import { startPageService } from "./src/page-service.mjs";

export default async function BilingualBridge(input, options = {}) {
  const settings = await configuration(options);
  const models = await proxyModels(settings.targetModels, settings.formerAliases);
  if (input?.project?.id === "magpie" && typeof Bun !== "undefined") {
    try {
      await startPageService(settings.gateway, options.catalogPort, Object.keys(models));
    } catch {
      console.warn("BILINGUAL_PAGE_SERVICE_UNAVAILABLE");
    }
  }
  return {
    config: async (config) => {
      config.provider ??= {};
      config.provider.bilingual ??= {
        name: "双语翻译代理",
        npm: "@ai-sdk/anthropic",
        api: "https://bilingual.invalid/v1",
        models,
      };
    },
    auth: {
      provider: "bilingual",
      methods: [{ type: "api", label: "翻译服务 API Key（用于中英互译，自然语言文本将发送至所选翻译接口）" }],
      loader: async (getAuth) => {
        const bridge = await createBridge(options, async () => {
          const auth = await getAuth();
          return auth?.type === "api" ? auth.key : undefined;
        }, { onMetric: recordMetric });
        return { baseURL: "https://bilingual.invalid/v1", apiKey: "bilingual-local", fetch: bridge.fetch };
      },
    },
  };
}
