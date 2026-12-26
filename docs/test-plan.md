# 测试计划

[返回首页](../README.md) · [开发与测试](development.md) · [早期 P0 报告](archive/p0-report.md)

## 选择验证方式

| 入口 | 翻译端 | 工作模型 | 可验证的内容 |
| --- | --- | --- | --- |
| `npm test` | 预设响应 | 模拟或跳过 | JSON、SSE、校验、缓存、取消、设置页 |
| `npm run test:perf` | 预设译文 | 模拟 | 插件耗时、请求大小、分段和缓存复用 |
| `npm run test:host` | 跳过 | 跳过 | 隔离的 Magpie 实例加载插件、注册模型 |
| `npm run test:live -- provider/model` | 预设译文 | 真实 | 网关转发、流式回复、工具调用和结果回传 |
| [译文预览](translation.md#核对译文) | 按配置调用，缓存或本地规则命中时跳过 | 跳过 | 实际发出的英文请求内容 |
| [DeepSeek 双向抽测](#deepseek-翻译实测) | 真实 | 跳过 | 模型译文、插件校验和实际 Token 用量 |

离线测试在进程内构造响应，无需运行本地大模型。代码中的 `deepseek-flash` 和官方 URL 也用于核对请求格式。离线用例通过率衡量插件对已列场景的处理，评估翻译准确率还需逐条核对模型输出。[模拟响应](../test/fixtures/translation.mjs) · [工作模型集成测试的翻译端](../test/fixtures/host.mjs)

- `node --test test/translation-quality.test.mjs` 向校验器分别注入可接受的译文和人为改错的译文，检查误拦与漏检。
- `node --test test/dsh-prompt.test.mjs` 检查直接翻译、术语筛选、失败后的审校重译和三段式响应解析。

## DeepSeek 翻译实测

### 双向抽测

在仓库根目录运行以下示例。先通过环境变量 `DEEPSEEK_API_KEY` 提供自己的密钥。示例使用插件的翻译器向 DeepSeek 官方接口发送 4 条合成文本，每条最多重试 1 次，最多发送 8 次请求，按实际用量计费。只需检查中译英时，也可使用[译文预览](translation.md#核对译文)。

```sh
node --input-type=module <<'NODE'
import { configuration } from "./src/config.mjs";
import { createTranslator } from "./src/translator.mjs";

const key = process.env.DEEPSEEK_API_KEY;
if (!key) throw new Error("请先设置 DEEPSEEK_API_KEY");
const config = await configuration({
  translator: { model: "deepseek-flash", retries: 1, temperature: 0 },
  cacheEntries: 0,
});
const samples = [
  ["en", "修复后跑测试。"],
  ["en", "提交前先跑测试，提交后也别自动推送。"],
  ["zh", "I have committed but not pushed."],
  ["zh", "I only staged the changes. I have neither committed nor pushed them."],
];
async function inspectResponse(url, options) {
  const response = await fetch(url, options);
  if (response.ok) {
    const { choices, usage } = await response.clone().json();
    console.log({ raw: choices?.[0]?.message?.content, tokens: usage?.total_tokens });
  }
  return response;
}
const translate = createTranslator(config, async () => key, inspectResponse, (event, data) => {
  if (event === "translation_failure") console.log({ failure: data.reason });
});
for (const [direction, source] of samples) {
  console.log({ direction, source });
  try {
    const result = await translate(source, direction, AbortSignal.timeout(125000));
    console.log({ result });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
NODE
```

按顺序检查四项语义：修复后执行测试、提交前测试且禁止自动推送、已提交但未推送、仅暂存且两项操作均未执行。逐条对照模型原文 `raw`、每次失败原因 `failure` 和插件放行的译文 `result`。任一样本最终失败时，脚本跑完其余样本后以非零状态退出。

### 2026-12-26 实测记录

已安装的 B 方案使用 `deepseek-flash` 直接翻译，校验失败后请求 DSH 审校重译。以下数据来自一次独立批测，包含 36 条中译英和 32 条英译中记录，含重复输入。上面的 4 条抽测只覆盖其中部分场景。

| 阶段 | API 请求 | 通过本地校验 | 服务端报告的 Token |
| --- | ---: | ---: | ---: |
| 首次直接翻译 | 68 | 60 | 5,973 |
| 审校重译 | 8 | 2 | 2,433 |
| 合计 | 76 | 62 | 8,406 |

76 次请求均返回 HTTP 200。最终 62/68（91.2%）通过插件校验。其余 6 条中，5 条触发语义限制校验，1 条触发数字校验。逐条复核这 6 条原始响应，均发现等义译文被误拦。例如“提交后也别自动推送”已译出 “don't automatically push after committing either”。

“修复后跑测试”含标点变体共测了 3 次，均返回 “Run the tests after the fix.”。人工构造的 “Fix it.” 用于检查漏译时插件能否拦截。统计模型准确率时，应对全部样本独立判读，并单列插件误拦、漏检和服务错误。回放历史响应可复查规则，节省的 Token 只能按历史用量估算。

## 环境与原则

- 使用隔离的 MAGPIE HOME 测试插件加载，避免覆盖用户现有配置。
- 使用真实账号测试前确认目标模型。日志和测试报告中应隐去凭据。
- 使用固定可复现 fixture，覆盖 JSON、SSE 分帧边界和图片摘要对比。
- P0 先通过真实端到端闭环，再实现完整功能；所有失败必须保留测试编号。

## P0 核心测试

| 编号 | 测试输入 | 预期结果 |
|---|---|---|
| P0-01 | 安装虚拟 Provider 并请求其模型 | MAGPIE 加载成功，能触发插件 fetch |
| P0-02 | 插件通过 /v1/messages 调用原生工作模型 | MAGPIE 复用现有账号且不递归 |
| P0-03 | 中文 user.text | 发给工作模型的文本为英文 |
| P0-04 | 输入翻译在重试后仍返回 429 | 中止请求，工作模型调用次数为零 |
| P0-05 | 带 base64 图片和中文说明 | 图片字节摘要不变，说明为英文 |
| P0-06 | SSE 文本块拆为随机字节 chunk | 输出合法 SSE，中文可读 |
| P0-07 | tool_use / tool_result | IDs、顺序、JSON 参数完全一致 |
| P0-08 | 思考块、签名、缓存/usage 字段 | 不翻译、不篡改 |
| P0-09 | 流中断和取消 | AbortSignal 传播、资源释放 |
| P0-10 | bilingual 模型指向自身 | 安全阻断而非递归 |
| P0-11 | 非目标模型请求 | 不经过翻译层 |
| P0-12 | 翻译模型返回无效占位符 | 校验失败并阻断工作模型调用 |

## 流式翻译回归

- 在普通英文首句的句末空格后暂停上游输出。核对同段短句合并翻译，首段在空行后即可发出，旧模式设置均采用相同流程。
- 模拟 DeepSeek 在返回首个中文片段后暂停，确认客户端暂未收到该段译文。恢复流后核对段落顺序、缓存、空白和用量。模拟中断，确认半段译文被丢弃，重试耗尽后仅出现一次提示和原文。
- 开启持久化后重载插件，回放超过 500 条用户输入，核对新增或修改的翻译次数。验证 JSON 和 SSE 回复还原、相同译文的分支冲突、受保护内容遮蔽和旧翻译版本隔离。
- 编辑单条长消息的末尾与中间，核对相邻摘录变化时的重译范围、失败后的缓存状态与重启后的复用。
- 模拟闲置过期与容量淘汰。在另一请求仍在翻译时清理所选会话，确认旧结果无法写回且其他会话仍可复用。
- 将代码围栏、表格和多行 JSON 拆到多个事件中，检查拼接结果、引用顺序和工具参数。
- 在首段翻译期间取消请求，检查工作模型和翻译服务是否都收到取消信号。

## 离线性能基准

在仓库根目录运行 `npm run test:perf`。脚本通过 `/v1/messages` 入口回放合成数据，在进程内模拟翻译服务和工作模型。SQLite 使用独立临时目录，运行结束后自动清理。测试需要支持 `node:sqlite` 的 Node.js，建议使用 Node.js 22.13+ 或 24。[基准脚本及样本](../scripts/benchmark.mjs)

### 双向对话

下表记录提交 `208d05c` 在 macOS arm64、Node.js 24.24.0 上的一次运行。每个场景预热 10 次，再测 100 次，按耗时升序取第 50 和第 95 个值。计时从插件收到请求到读完最后一个 SSE 事件，包含本地模拟服务处理，线上网络和模型生成耗时需另测。

| 场景 | 每轮模拟翻译请求 | 请求体总字节 | P50 毫秒 | P95 毫秒 |
| --- | ---: | ---: | ---: | ---: |
| short · 普通问候 | 0 | 0 | 0.134 | 0.314 |
| approval · 只分析、等确认再提交 | 2 | 983 | 0.229 | 0.354 |
| stream · 检查项目状态、三段回复 | 3 | 1,559 | 0.284 | 0.491 |

每轮包含中文输入译英和英文回复译中。三个场景均使用流式工作模型回复，省略会话 ID 以避免跨轮复用。当前基准用预设纯文本译文模拟直接翻译，核对首次调用使用精简提示词。请求体字节和 Token 仅统计翻译端，译文修订和重试会增加实际用量。

### 复算 Token（可选）

将官方分词器 ZIP 保存到本机，在安装了 `tokenizers==0.22.2` 的 Python 环境中执行以下命令。计数脚本按 DeepSeek V4 关闭思考时的两条文本消息格式编码输入，输出按模拟响应正文计数。[官方分词器 ZIP](https://cdn.deepseek.com/api-docs/deepseek_v4_tokenizer.zip) · [计数脚本](../scripts/count-benchmark.py)

```sh
npm run --silent test:perf -- --json | python3 scripts/count-benchmark.py /path/to/deepseek_v4_tokenizer.zip
```

此前核对过的 ZIP 的 SHA-256 为 `e7310d1dafe0a86d8a5629fe78a7c763760f651db9b8682718a1781dcd6fe495`。离线分词估算仅用于比较提示词大小，实际用量以翻译服务返回的 `usage` 为准。

### 增量缓存回放

脚本分别复用同一个内存实例、开启 SQLite 并在每次请求前重建桥接实例。两种方式均逐轮核对工作模型收到的完整消息和翻译调用次数。

| 场景 | 依次执行的操作 | 内存调用次数 | SQLite 重载调用次数 |
| --- | --- | --- | --- |
| 14,415 字符，8 块 | 首次发送、修改末块开头、修改中间块开头、修改块内部、重复发送 | 8、2、2、1、0 | 8、2、2、1、0 |
| 500 条用户输入，穿插助手回复 | 首次发送、完整重放、修改第一条 | 500、0、1 | 500、0、1 |

修改分块开头会改变前一块所带的下文摘录，因此要重译两块。修改块内部且两侧摘录相同时，只重译本块。

## P1 质量与性能

- 100 条中文开发需求 + 50 条混合指令 + 30 条代码/JSON/Shell 样本。
- 比对翻译前后路径、变量、命令、HTTP 状态、数值、专有名词和 Markdown。
- 10/50/100 并发压力测试；测量翻译输入与输出 token、TTFT 增量、p50/p95、失败率。
- Codex 会话经 Magpie 的 `/v1/responses` 入口回放，检查环境变化、历史复用、工具调用和流式定稿。
- 安全测试：API Key 泄漏扫描、SSRF、恶意提示词令占位符失效、日志中隐私泄漏。

## 发布验收

按[原始需求](archive/prd.md)核对阻塞项，记录实际运行的命令、结果和待验证的场景。
