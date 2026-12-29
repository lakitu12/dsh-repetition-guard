# 重复输出守卫（dsh-repetition-guard）

检测模型主请求的思考链（`reasoning-delta`）和正文（`text-delta`），在连续出现六次完全相同的输出时强制中断请求，并保证这次循环输出不会作为 `assistant/message` 进入模型上下文。

## 判定规则

- 对 reasoning 和 text 两个通道分别跟踪，支持多个 block index。
- 连续 `repeatThreshold` 个（默认 6 个）相同的非空行（每行去除首尾空白后比较；空行不打断计数）。
- 或者：流尾出现某个单元连续 `repeatThreshold` 次，用于捕获无换行的短句/短语/词重复；单元长度限制在 `minUnitLength` 到 `maxUnitLength` 之间。
- 行级单元必须包含至少一个 Unicode 字母（包含中文），避免缩进、分隔线、纯数字等误触发。
- 后缀单元必须包含至少两个 Unicode 字母，并至少包含两种不同字符。printf 格式串里连续的 `%02x`（以及流截断旋转出的 `x%02`、`02x%`）只有一个字母 `x`，不会触发；单一字符连续重复（例如 C++ mangled 名 `_Z18GameItem__GameItemffffffffP8GameItemjjjjjjjjj` 里的 8 个 `f` 或 9 个 `j`）是合法的符号内容，不当作复读循环。行级重复仍按整行比较，不受此限制。
- 默认阈值取 6：`hahahahaha`（5 个 `ha`）这类正常表述不触发，出现第 6 个 `ha` 才判循环。

## 触发后的行为

1. 把触发块照常交给循环记录后发出错误 `finish`（`code = REPETITION_LOOP`），终止本次请求。
2. `llm/stream` 包装器的 `finally` 关闭上游流，适配器随之中止 HTTP 请求。
3. 这次请求只落为 `assistant/attempt`（仅日志/回放），不会生成 `assistant/message`，因此重复内容不进入后续请求上下文。
4. 默认自动重试 1 次：`agent/request-finish` 拦截 `REPETITION_LOOP` 并返回重试决策，AgentLoop 在同一个 turn/step 重新发送请求，重复内容仍不在上下文里。达到 `maxAutoRetries` 上限后以错误结束本轮。
5. 重试判断由本插件的 `agent/request-finish` 前置监听器独占：对 `REPETITION_LOOP` 不调用 `next()`，因此 `dsh-thinking-resume` 不会立即把失败 attempt 续接回上下文，`dsh-llm-retry` 也不会再次放大重试。
6. 与 `dsh-thinking-resume` 共存：如果下一轮它把包含重复输出的 `assistant/attempt` 作为续接消息注入，`agent/pre-step` 外层过滤器会识别 `source.tag = thinking-resume` 且对应 attempt 含有重复输出的消息并丢弃。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖 `repetition-guard` 这一行：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `repeatThreshold` | `6` | 连续相同次数，整数 2–20 |
| `minUnitLength` | `2` | 参与判定的最小单元长度，整数 1–200 |
| `maxUnitLength` | `500` | 后缀重复检测的最大单元长度，整数，必须不小于 `minUnitLength` |
| `detectReasoning` | `true` | 是否检测思考链 |
| `detectText` | `true` | 是否检测正文 |
| `autoRetry` | `true` | 命中重复循环后是否自动重试 |
| `maxAutoRetries` | `1` | 每个 `session:turn:step` 的最大自动重试次数，0–10；0 等效于不自动重试 |

非法配置会回退到默认值，不会阻止插件加载。

## 适用范围与限制

- 只处理主对话请求（`options.purpose === undefined` 且带 `sessionId`），不拦截标题生成、压缩摘要等辅助模型调用。
- 只检查单次请求流内 reasoning 与 text 的连续重复；不检测跨轮次的相同工具调用，也不检测纯工具参数重复。
- 不修改已经提交的历史消息；如果旧会话上下文里已经存在循环输出，请新建会话或执行压缩。
- 这是客户端侧护栏，模型仍可能继续生成循环；触发后本轮以错误结束，需要用户重试或发送下一条消息。
- 被丢弃的 attempt 本身仍保留在会话日志中用于诊断，但不会进入模型上下文。
