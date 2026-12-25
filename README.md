# Magpie 双语桥接

**v0.3.0** · 在 Magpie 里勾选已有的工作模型，用中文提问，按段阅读中文回复。DeepSeek Flash 默认负责中英互译，你选中的工作模型负责分析代码、调用工具和回答问题。

| 一次对话 | 插件如何处理 |
| --- | --- |
| 你输入「只分析报错，先别改代码」 | 将自然语言译成英文并保留操作限制，再发给工作模型 |
| 工作模型开始回复 | 默认每收到一个完整段落就翻译并显示，长段落可提前切分 |
| 工作模型返回代码、工具调用或思考内容 | 保护识别出的代码，原样转发工具调用、思考内容和推理签名 |

## 安装

先在 Magpie 中启用至少一个工作模型，并准备自己的 DeepSeek API Key。也可以使用其他兼容 OpenAI Chat Completions 的 HTTPS 翻译服务。

```sh
magpie plugin add github:wenhuancai/magpie-bilingual
```

macOS 上如果找不到 `magpie` 命令，可以直接使用应用内的可执行文件。

```sh
/Applications/magpie.app/Contents/MacOS/magpie plugin add github:wenhuancai/magpie-bilingual
```

本地安装也可以在 **插件 → 添加插件** 中选择解压后的仓库目录，或运行 `magpie plugin add /absolute/path/to/magpie-bilingual`。使用插件只需 Magpie 内置的运行环境。

## 首次配置

1. 打开 **插件 → 双语桥接 → 工作模型**，选择供应商，勾选需要代理的模型。切换供应商会保留已选项。搜索后，全选和取消选择只影响匹配项。
2. 在 **翻译服务** 中确认接口和模型。首次配置默认填入 `https://api.deepseek.com` 和 `deepseek-flash`。插件会自动拼接 `/chat/completions`，并为官方 Flash 请求关闭思考模式。
3. 在 **翻译规则** 中选择输入、输出方向和流式回复翻译模式，点击 **保存设置**。
4. 打开 **供应商 → 双语翻译代理**，填写自己的翻译服务 API Key。若首次保存时提示尚未确认同步，填写密钥后回到插件页再保存一次。
5. 在 Claude Code、T3 Code 或其他支持 Anthropic Messages API 的客户端中，选择模型列表右侧显示的 `bilingual/…` ID。

例如，勾选 `codex/gpt-5.4` 后，客户端通常会看到 `bilingual/gpt-5.4`。选择这个 ID 才会经过翻译代理。直接选择 `codex/gpt-5.4` 仍走原供应商。你的实际模型列表取决于本机 Magpie 配置。

### 模型选择与同步

- **模型变灰或缺失**时，先到对应供应商启用模型，再点 **刷新目录**。插件合并本机网关 `/v1/models` 和供应商缓存 `~/.cache/magpie/providers-state.json`（支持 `XDG_CACHE_HOME`）。网关在线时以网关为准，离线时页面会提示使用缓存。
- **多个供应商有同名模型**时，先选中的模型保留已有 ID，后加入的模型会加上供应商前缀。可在 **手动添加或修改映射** 中自定义别名。插件根据可用元数据继承模型名称、上下文长度、输入输出上限、图片支持和推理档位。
- **取消勾选并保存**会移除对应代理。保存时插件核对已发布的 ID。如果你曾手动限制双语翻译代理的可见模型，插件会将该供应商恢复为展示所有已勾选的模型。

## 流式回复翻译模式

v0.3.0 支持按句、按段或按完整文本块翻译。升级后默认使用**均衡**模式。想沿用旧版的整块翻译方式，可在 **翻译规则 → 流式回复翻译模式** 中选择**质量**，再保存设置。

| 模式 | 适用场景 | 翻译时机 |
| --- | --- | --- |
| 极速（`fast`） | 短问答、快速排查 | 普通英文遇到句末标点和后续空白时开始翻译，长句约 240 字符时尝试切分。短句多时请求次数会增加。 |
| **均衡**（`balanced`） | 日常编程、长回复 | 遇到段落空行就开始翻译。普通长段约 480 字符时优先在句末或词间空格切分。 |
| 质量（`quality`） | 需要更多上下文的技术说明 | 等工作模型发完一个文本块再翻译。超长文本仍按 `translator.chunkChars` 分块。 |

模式只影响流式回复的自然语言部分。插件按原顺序返回译文，遇到代码围栏、表格或多行 JSON 时会等结构完整或文本块结束。开启**模型回复译回中文**并关闭**仅预览发出的译文**后，才能切换模式。

启用文档引用或网页搜索的请求会等待完整文本块，以便原样转发带引用的内容。如果上游在部分译文发出后才首次声明引用，已发出的译文会保留，其余内容和引用事件按原文转发。

## 核对译文

在 **插件 → 双语桥接 → 高级与调试** 中勾选 **仅预览发出的译文（调试模式）** 并保存。用代理模型发送以下示例，检查英文是否保留了操作限制和行内命令。

> 请检查 `git status` 的输出。只分析，先别改代码，等我确认后再提交。

预览时，插件会调用翻译服务并直接返回处理后的请求文本，跳过工作模型。检查完毕后，**取消勾选并保存**即可恢复正常对话。

## 翻译规则与隐私

工作模型继续使用 Magpie 里已有的账号。启用翻译后，插件会将所选方向的自然语言文本发送到你配置的翻译服务，可能产生额外费用。**每位使用者都需要配置自己的翻译密钥**。请通过 Magpie 的供应商页面或 `magpie plugin login bilingual` 保存密钥，避免把它写入插件 Options、示例文件或仓库。

| 内容 | 处理方式 |
| --- | --- |
| 用户输入中的中文自然语言 | 译为英文。翻译失败或检测到未译中文时中止请求。 |
| 工作模型的英文回复 | 译为简体中文。翻译失败时默认显示对应英文原文和提示，可切换为严格报错。 |
| 代码块、行内代码、路径、命令、JSON、URL | 对识别出的内容使用占位符保护，恢复前核对数量与唯一性。粘贴多行源码时建议使用 Markdown 代码围栏。 |
| 图片、工具调用、工具结果、思考内容和推理签名 | 原样透传。界面中仍可能看到英文思考内容。 |
| `system` 提示词 | 默认保留原文，可用 `translateSystem: true` 开启翻译。 |

插件借鉴 DeepSeek Harness 的双语文档翻译规则，直接调用配置的翻译模型。每次请求只附上匹配的编程术语和当前方向的短例句。插件会检查数字顺序、常见 Markdown 结构，以及“先别改”“只分析”“等我确认”等限制。检测到异常时会根据错误类型提示模型重译。关键词检查只能识别部分漏译。 [DSH 翻译 Skill](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/skills/dsh-translate-docs/SKILL.md) · [技术翻译提示词](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/i18n/translation-prompt.md)

- **会话缓存**使用 `X-Magpie-Session` 或 `metadata.user_id` 区分会话。在同一会话内，插件复用已完成的译文、记住内置术语表中的用词，并按完整匹配恢复历史回复的英文原文。缓存只保存在内存中，重启插件后清空。
- **翻译接口**只接受 `translator.trustedOrigins` 允许的 HTTPS 地址，并拒绝重定向。每个未命中缓存且需要翻译的分块通常请求一次，重试会增加请求次数。
- **暂停翻译**时，取消勾选 **启用双语翻译** 并保存。使用代理 ID 的请求会直接转发给对应的工作模型。

## 手动配置（可选）

也可以直接在插件 Options 中填写映射。把下面的 `codex/REPLACE_WITH_ENABLED_MODEL_ID` 替换成已启用的完整模型 ID。这个示例自定义了别名 `coding`，客户端对应的 ID 为 `bilingual/coding`。[完整配置示例](config.example.json)

```json
{
  "targetModels": {
    "coding": "codex/REPLACE_WITH_ENABLED_MODEL_ID"
  },
  "streamMode": "balanced",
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

## 高级配置参考

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `enable` | `true` | 翻译总开关 |
| `inputTranslation` / `outputTranslation` | `true` | 分别控制输入译英、输出译中 |
| `translateSystem` | `false` | 是否翻译 `system` 提示词 |
| `streamMode` | `"balanced"` | 流式回复翻译模式，可选 `"fast"`、`"balanced"`、`"quality"` |
| `previewInput` | `false` | 调试预览模式：仅回显处理后的请求文本，不调用工作模型 |
| `targetModels` | `{}` | 虚拟别名到原生 `provider/model` 的映射 |
| `formerAliases` | `{}` | 旧客户端 ID 到原生模型的映射，仅在该目标仍被选中时接受旧 ID，列表中只发布当前 ID |
| `catalogPort` | `34827` | 宿主内置设置页的本机端口，MAGPIE 可为插件分配其他端口 |
| `gateway` | 自动读取本地端口 | 仅允许回环 IP（如 `http://127.0.0.1:端口`） |
| `timeoutMs` | `120000` | 整个请求（含流与翻译）的总时限 |
| `maxTextChars` | `100000` | 单文本块最大字符数 |
| `maxBodyBytes` | `20971520` | JSON 请求/响应体上限（含图片，约 20 MB） |
| `cacheTTL` / `cacheEntries` | `1800000` / `256` | 会话内存缓存有效期（ms）和最大条数；设为 `0` 可关闭 |
| `outputFallback` | `"english"` | 输出翻译失败时使用 `"english"`（回退原文）或 `"error"`（报错） |
| `logLevel` | `"error"` | 日志级别可选 `"silent"` / `"error"` / `"info"` |
| `translator.baseURL` | `https://api.deepseek.com` | OpenAI-compatible 翻译接口地址 |
| `translator.model` | 设置页预填 `deepseek-flash` | 翻译模型名称 |
| `translator.trustedOrigins` | `["https://api.deepseek.com"]` | 允许出站的 HTTPS origin 白名单 |
| `translator.timeoutMs` | `15000` | 单次翻译调用时限 |
| `translator.retries` | `1` | 额外重试次数，上限 `3`。鉴权或参数错误会直接返回 |
| `translator.concurrency` | `3` | 每个翻译账号的最大并发数 |
| `translator.chunkChars` | `2000` | 长文本切块大小（自动避开占位符边界） |
| `translator.temperature` | `0` | 翻译采样温度 |
| `translator.pricePerMillion` | `{ input: 0, output: 0 }` | 每百万 token 单价估算（仅用于 `info` 日志统计） |

## 本地开发与验证

开发需要 Node.js 22 或更高版本。项目无需安装第三方 npm 依赖。

```sh
npm run build                              # 修改设置页后重新生成 page/bundle.js
npm test                                   # 运行离线测试
npm run test:host                          # 在隔离环境中验证 Magpie 加载插件
npm run test:live -- YOUR_PROVIDER/MODEL   # 调用已启用的工作模型，会消耗相应额度
```

Linux 或自定义安装路径可通过 `MAGPIE_BIN` 指定 Magpie 可执行文件。

## 项目来源与文档

GitHub 仓库公开可读，`package.json` 中的 `"private": true` 用于防止意外发布到 npm。项目尚未指定开源许可证。本仓库基于 [0xtaosu/magpie-bilingual](https://github.com/0xtaosu/magpie-bilingual) 开发。

- [原始需求](PRD.md)
- [可行性与剩余验收](docs/feasibility.md)
- [测试计划](docs/test-plan.md)
- [早期 P0 验证报告](docs/p0-report.md)
