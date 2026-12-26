# 配置参考

[返回首页](../README.md) · [安装与模型选择](setup.md) · [翻译与隐私](translation.md)

日常使用可在 **插件 → 双语桥接** 中完成设置。要调整缓存、并发、重试或失败处理方式，请编辑插件 Options。翻译密钥由 Magpie 的供应商登录功能管理。

## 手动配置（可选）

把下面的 `codex/REPLACE_WITH_ENABLED_MODEL_ID` 替换成已启用的完整模型 ID。这个示例自定义了别名 `coding`，客户端对应的 ID 为 `bilingual/coding`。[完整配置示例](../config.example.json)

```json
{
  "targetModels": {
    "coding": "codex/REPLACE_WITH_ENABLED_MODEL_ID"
  },
  "translator": {
    "baseURL": "https://api.deepseek.com",
    "model": "deepseek-flash"
  }
}
```

如果翻译服务要求 `/v1` 路径，请把它保留在 `baseURL` 中，并将服务的 HTTPS 来源加入 `translator.trustedOrigins`。例如 `https://example.com/v1` 对应的来源为 `https://example.com`。

保存 Options 后，可使用命令行登录翻译服务并启用代理模型，然后在 Magpie 中重新加载插件。

```sh
magpie plugin login bilingual
magpie provider models bilingual all
```

## 选项与默认值

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `enable` | `true` | 翻译总开关 |
| `inputTranslation` / `outputTranslation` | `true` | 分别控制输入译英、输出译中 |
| `translateSystem` | `false` | 是否翻译 `system` 提示词 |
| `previewInput` | `false` | 调试预览模式：仅回显处理后的请求文本，不调用工作模型 |
| `targetModels` | `{}` | 虚拟别名到原生 `provider/model` 的映射 |
| `formerAliases` | `{}` | 旧客户端 ID 到原生模型的映射，仅在该目标仍被选中时接受旧 ID，列表中只发布当前 ID |
| `catalogPort` | `34827` | 宿主内置设置页的本机端口，MAGPIE 可为插件分配其他端口 |
| `gateway` | 自动读取本地端口 | 仅允许回环 IP（如 `http://127.0.0.1:端口`） |
| `timeoutMs` | `120000` | 整个请求（含流与翻译）的总时限 |
| `maxTextChars` | `100000` | 单文本块最大字符数，输入译英时跳过完整的 Codex 上下文前缀 |
| `maxBodyBytes` | `20971520` | JSON 请求/响应体上限（含图片，约 20 MB） |
| `cacheTTL` / `cacheEntries` | `1800000` / `256` | 内存缓存有效期（毫秒）和普通内存缓存条数。任一设为 `0` 时同时关闭内存和持久化复用 |
| `persistentCache` | `false` | 保存同一会话的译文和英文回复，详见[缓存与清理](translation.md#并发与缓存) |
| `sessionIdleDays` | `30` | 持久化记录的会话闲置期限，1 至 365 天。会话再次使用时续期 |
| `cacheMaxMiB` | `128` | 翻译数据库的有效数据和索引总上限，1 至 4096 MiB。超出后按最近使用时间从早到晚移除整个会话 |
| `outputFallback` | `"english"` | 输出翻译失败时使用 `"english"`（回退原文）或 `"error"`（报错） |
| `logLevel` | `"error"` | 日志级别可选 `"silent"` / `"error"` / `"info"` |
| `translator.baseURL` | `https://api.deepseek.com` | OpenAI-compatible 翻译接口地址 |
| `translator.model` | 设置页预填 `deepseek-flash` | 翻译模型名称 |
| `translator.trustedOrigins` | `["https://api.deepseek.com"]` | 允许出站的 HTTPS origin 白名单 |
| `translator.timeoutMs` | `60000` | 单次翻译调用时限 |
| `translator.retries` | `1` | 每个待译分块的额外重试次数，上限 `3`。译文校验失败时改用带纠错提示的审校重译。设为 `0` 时关闭重试和审校重译。HTTP 429 和 5xx 可重试，按 Retry-After 等待。等待时间达到单次翻译时限时直接返回错误 |
| `translator.concurrency` | `3` | 长输入分块和流式输出共用的并发上限（1–16）。按原顺序组装，设为 1 可串行翻译 |
| `translator.chunkChars` | `2000` | 长文本切块大小（自动避开占位符边界） |
| `translator.temperature` | `0` | 翻译采样温度 |
| `translator.pricePerMillion` | `{ input: 0, output: 0 }` | 每百万 token 单价估算（今日运行统计与 `info` 日志使用配置的单价单位） |
