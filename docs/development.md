# 开发与测试

[返回首页](../README.md) · [配置参考](configuration.md) · [测试计划](test-plan.md)

## 目录结构

| 路径 | 用途 |
| --- | --- |
| [index.mjs](../index.mjs) | 注册 Magpie 供应商、设置页服务和凭据加载逻辑 |
| [src/](../src/) | 请求路由、模型目录、翻译规则、文本保护与流式协议处理 |
| [src/dsh-prompt.mjs](../src/dsh-prompt.mjs) | 直接翻译提示、失败重译提示和三段式审校解析，术语由 [translation-rules.mjs](../src/translation-rules.mjs) 按需提供 |
| [page/](../page/) | 设置页源码、样式、图标和构建产物 |
| [scripts/](../scripts/) | 设置页构建、离线基准、隔离宿主测试和真实工作模型验证 |
| [test/](../test/) | Node.js 回归测试，模拟供应商集中在 [fixtures/](../test/fixtures/) |
| [config.example.json](../config.example.json) | 可复制的无密钥配置示例 |
| [docs/archive/](archive/) | 早期产品需求、可行性分析和验证记录 |

## 构建与验证

开发需要 Node.js 22 或更高版本。项目无需安装第三方 npm 依赖。在仓库根目录运行以下命令。

```sh
npm run build
npm test
npm run test:perf
npm run test:host
```

- 修改 `page/app.js` 或 `page/settings.js` 后，运行 `npm run build` 并一并提交生成的 `page/bundle.js`。
- `npm test` 使用 Node.js 内置测试框架和预设响应，验证插件逻辑。可用 `node --test test/bridge.test.mjs` 单独验证桥接逻辑。
- `npm run test:perf` 运行离线性能基准，测量翻译请求大小、桥接耗时和缓存复用。[复测步骤与样本结果](test-plan.md#离线性能基准)
- `npm run test:host` 在隔离的配置目录中验证插件加载。Linux 或自定义安装路径可通过 `MAGPIE_BIN` 指定 Magpie 可执行文件。

## 验证真实工作模型

将下面的 `YOUR_PROVIDER/MODEL` 替换为本机已启用的原生模型 ID。此命令使用模拟翻译服务，通过本机网关调用真实工作模型，会消耗相应额度。

```sh
npm run test:live -- YOUR_PROVIDER/MODEL
```

[测试宿主](../test/fixtures/host.mjs) 为翻译请求返回预设文本。即使工作模型选用 DeepSeek，这条命令也只验证网关转发、流式响应和工具调用。

## 验证真实翻译服务

检查中文请求发出前的英文译文，使用[译文预览](translation.md#核对译文)。修改提示词、术语或校验规则后，可按[DeepSeek 翻译实测](test-plan.md#deepseek-翻译实测)双向抽测，记录实际译文、校验结果和用量。两种方式均可单独调用翻译服务，按服务商规则计费。

## 历史资料

以下文档记录早期设计和验证结果。当前命令以上文和 [package.json](../package.json) 为准。

- [原始产品需求](archive/prd.md)
- [技术可行性分析](archive/feasibility.md)
- [P0 验证报告](archive/p0-report.md)

GitHub 仓库公开可读，`package.json` 中的 `"private": true` 用于防止意外发布到 npm。项目尚未指定开源许可证。
