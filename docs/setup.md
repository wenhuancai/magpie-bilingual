# 安装与模型选择

[返回首页](../README.md) · [翻译模式与隐私](translation.md) · [配置参考](configuration.md)

## 选择安装方式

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

## 常见问题

### 模型变灰或找不到怎么办？

先在对应供应商启用模型，再回到插件页点击 **刷新目录**。插件合并本机网关 `/v1/models` 和供应商缓存 `~/.cache/magpie/providers-state.json`（支持 `XDG_CACHE_HOME`）。网关在线时以网关为准，离线时页面会提示使用缓存。

### 为什么两个供应商的模型 ID 不一样？

如果两个供应商都有 `gpt-5.4`，先选中的模型保留 `bilingual/gpt-5.4`，后选中的模型会加上供应商前缀。以设置页右侧显示的 ID 为准，也可以展开 **手动添加或修改映射** 自定义别名。

插件根据可用元数据继承原模型的名称、上下文长度、输入输出上限、图片支持和推理档位。

### 如何移除代理或暂停翻译？

取消勾选某个模型并保存即可移除它的代理。保存时插件会核对已发布的 ID。如果你曾手动限制双语翻译代理的可见模型，插件会将该供应商恢复为展示所有已勾选的模型。

要暂时停用所有翻译，取消勾选 **启用双语翻译** 并保存。此时代理 ID 仍然可用，请求会直接转发给对应的工作模型。
