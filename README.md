# Magpie 双语桥接

用中文提问，让 Magpie 里已有的模型处理任务，按段阅读中文回复。默认由 DeepSeek Flash 翻译自然语言，工具调用和思考内容原样透传。

## 快速开始

在 Magpie 中启用至少一个工作模型，准备好自己的 DeepSeek API Key，然后安装插件。

```sh
magpie plugin add github:wenhuancai/magpie-bilingual
```

1. 打开 **插件 → 双语桥接**，选择供应商，勾选工作模型，点击 **保存设置**。
2. 打开 **供应商 → 双语翻译代理**，填写翻译服务的 API Key。
3. 在客户端选择设置页右侧显示的 **`bilingual/…`** 模型，例如 `bilingual/gpt-5.4`。

选择原生模型 ID 会直接访问工作模型。使用代理时，待译文本会发送到你配置的翻译服务，可能产生额外费用。

## 详细文档

- [安装与模型选择](docs/setup.md) · macOS 安装、模型同步、别名和常见问题
- [翻译与隐私](docs/translation.md) · Codex 对话翻译与审校，译文预览和数据处理
- [配置参考](docs/configuration.md) · 自定义翻译服务、缓存、超时与重试
- [开发与测试](docs/development.md) · 目录结构、构建命令、测试计划和历史资料
- [DeepSeek 翻译实测](docs/test-plan.md#deepseek-翻译实测) · 双向抽测、校验误拦和 Token 用量

v0.3.0 · 基于 [0xtaosu/magpie-bilingual](https://github.com/0xtaosu/magpie-bilingual) 开发
