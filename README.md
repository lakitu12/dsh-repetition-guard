# dsh-repetition-guard

DSH Host 插件：主请求的思考链或正文连续六次出现完全相同的输出时强制中断，并保持循环内容不进入模型上下文。

## 要求

- Node.js >= 20
- DSH `>=0.3.0-rc.4`
- profile 挂载 `llm` 服务
- 没有运行时依赖和构建步骤

## 安装

```sh
# 从 GitHub 安装
dsh plugin --profile web add github:lakitu12/dsh-repetition-guard

# 固定提交
dsh plugin --profile web add github:lakitu12/dsh-repetition-guard#<commit>

# 本地目录（开发）
dsh plugin --profile web add link:/path/to/dsh-repetition-guard
```

安装后重启正在运行的 `dsh web`，让 Host 侧插件加载。

## 功能

- 包装 `llm/stream`，在 `reasoning-delta` 和 `text-delta` 中检测连续六行相同输出或无换行的连续六次相同后缀。
- 默认阈值容忍 `hahahahaha`（5 个 ha）这类正常表述，第 6 次重复才判循环。
- 后缀重复单元至少包含两个 Unicode 字母和两种不同字符：不会把 C++ mangled 名里的 `ffffffff`、`jjjjjjjjj` 等单字符连续参数编码，或 printf 格式串里连续的 `%02x`（及其截断旋转形式 `x%02`、`02x%`）误判为复读。
- 命中后发出错误 finish 并中止上游流；本次尝试只落为 `assistant/attempt`，不生成模型可见的 `assistant/message`。
- 默认通过 `agent/request-finish` 自动重试 1 次（可配置 `autoRetry`、`maxAutoRetries`），重试耗尽后本轮报错结束。
- 兼容 `dsh-thinking-resume`：丢弃从含重复输出的 attempt 派生的续接消息。

## 配置

在 profile 的 `cordis.patch.yml` 中覆盖 `repetition-guard` 这一行：

```yaml
- id: repetition-guard
  config:
    repeatThreshold: 6
    minUnitLength: 2
    maxUnitLength: 500
    detectReasoning: true
    detectText: true
    autoRetry: true
    maxAutoRetries: 1
```

非法值自动回退默认值。

## 限制

只处理单次主请求流中的 reasoning/text 重复；不处理跨轮工具调用重复或已经提交的历史消息。自动重试耗尽后本轮以错误结束，插件不保证模型不再循环。

更完整的说明见 [`docs/DETAIL.md`](docs/DETAIL.md)。
