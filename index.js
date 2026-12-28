/**
 * dsh-repetition-guard — 在模型思考链或正文连续重复六次时强制中断，
 * 并阻止这段循环输出进入模型上下文。
 *
 * 实现要点：
 * - 包装 `llm/stream`：逐块送入 RepetitionDetector，命中后把触发块照常
 *   yield 给循环（让 assistant/attempt 留存证据），再发一个错误 finish 终止
 *   本次请求；上游异步生成器在 finally 中被关闭，适配器随之中止 HTTP 流。
 * - 因为请求以错误 finish 结束，AgentLoop 只落 `assistant/attempt`（不出现在
 *   deriveMessages 的模型上下文里），重复内容不会成为 assistant/message。
 * - `agent/request-finish` 拦截 REPETITION_LOOP，按配置自动重试（默认 1 次）；
 *   重试耗尽后不调用 next()，跳过 thinking-resume 与 llm-retry 的处理。
 * - 如果 dsh-thinking-resume 在下一轮把含有重复的 attempt 作为续接消息
 *   注入，本插件在 `agent/pre-step` 外层检测并丢弃该消息，防止循环内容
 *   通过续接插件重新进入上下文。
 */

import {
  RepetitionDetector,
  normalizeOptions,
  streamHasRepetition,
} from './lib/detector.js'

const TAG = 'repetition-guard'

export const name = 'repetition-guard'
export const inject = ['llm']

function log(ctx, level, message) {
  try {
    const logger = ctx?.logger
    if (logger && typeof logger[level] === 'function') logger[level](`${TAG}: ${message}`)
    else if (level === 'warn' && typeof console !== 'undefined') console.warn(`${TAG}: ${message}`)
  } catch {
    // 日志永远不能让主流程失败。
  }
}

function loopFailure(hit, options) {
  const where = hit.channel === 'reasoning' ? '思考链' : '正文'
  return {
    message: `检测到${where}连续 ${options.repeatThreshold} 次完全相同输出，已强制中断本次生成`,
    code: 'REPETITION_LOOP',
  }
}

function loopErrorFinish(hit, options) {
  return { type: 'finish', reason: { kind: 'error', failure: loopFailure(hit, options) } }
}

function guardStream(ctx, next, options) {
  return (async function* guarded() {
    const iterator = next()[Symbol.asyncIterator]()
    const detector = new RepetitionDetector(options)
    let exhausted = false
    try {
      while (true) {
        const step = await iterator.next()
        if (step.done) {
          exhausted = true
          const hit = detector.push({ type: 'finish' })
          if (hit !== null) {
            log(ctx, 'warn', `流结束时命中${hit.channel}重复：${JSON.stringify(hit.unit.slice(0, 80))}`)
            yield loopErrorFinish(hit, options)
          }
          return
        }
        const chunk = step.value
        const hit = detector.push(chunk)
        if (hit !== null) {
          log(ctx, 'warn', `命中${hit.channel}连续重复：${JSON.stringify(hit.unit.slice(0, 80))}`)
          // 触发块仍交给循环落盘，这样 assistant/attempt 保留完整重复证据，
          // 下一轮的 pre-step 过滤器才能识别出由该 attempt 派生的续接消息。
          // 若触发在网关自己的 finish 块上，则用错误 finish 取代它，保证只有一个终点。
          if (chunk.type !== 'finish') yield chunk
          yield loopErrorFinish(hit, options)
          return
        }
        yield chunk
      }
    } finally {
      if (!exhausted) {
        try {
          const close = iterator.return
          if (typeof close === 'function') await close.call(iterator)
        } catch {
          // 上游清理失败不覆盖已经发出的错误 finish。
        }
      }
    }
  })()
}

function isObject(value) {
  return typeof value === 'object' && value !== null
}

/**
 * 判断一条 agent/pre-step 消息是否来自 dsh-thinking-resume，且其引用的
 * assistant/attempt 中包含连续重复输出。是则丢弃，防止重复内容回到上下文。
 */
function isLoopResumeMessage(session, message, options) {
  if (!isObject(message)) return false
  const source = message.source
  if (!isObject(source)) return false
  if (source.tag !== 'thinking-resume' && source.kind !== 'thinking-resume') return false
  const attemptSeq = source.attemptSeq
  if (!Number.isInteger(attemptSeq)) return false
  let attempt
  try {
    attempt = typeof session.eventAt === 'function' ? session.eventAt(attemptSeq) : undefined
  } catch {
    return false
  }
  if (!isObject(attempt) || attempt.type !== 'assistant/attempt') return false
  return streamHasRepetition(attempt.data?.stream, options) !== null
}

export function apply(ctx, config) {
  const options = normalizeOptions(config)
  /** 每个 session:turn:step 已经自动重试的次数。 */
  const retryCounts = new Map()

  ctx.on('llm/stream', (request, next) => {
    try {
      if (!isObject(request) || request.purpose !== undefined) return next()
      if (request.sessionId === undefined) return next()
      return guardStream(ctx, next, options)
    } catch (error) {
      log(ctx, 'warn', `无法挂载重复守卫，放行原请求：${String(error)}`)
      return next()
    }
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      const session = payload?.agent?.session
      if (!session) return decision
      const kept = decision.messages.filter(message => !isLoopResumeMessage(session, message, options))
      if (kept.length === decision.messages.length) return decision
      log(ctx, 'warn', `移除 ${decision.messages.length - kept.length} 条来自循环 attempt 的续接消息`)
      return { ...decision, messages: kept }
    } catch (error) {
      log(ctx, 'warn', `pre-step 过滤失败：${String(error)}`)
      return decision
    }
  }, { prepend: true })

  ctx.on('agent/request-finish', async (payload, next) => {
    try {
      // request-finish 在每次尝试结束时派发；只有 error/aborted 携带 failure。
      const reason = payload?.reason
      if (reason?.kind !== 'error' && reason?.kind !== 'aborted') return next()
      const { agent, turn, step } = payload ?? {}
      const failure = reason.failure
      if (failure?.code !== 'REPETITION_LOOP') return next()
      if (options.autoRetry && options.maxAutoRetries > 0) {
        const key = `${String(agent?.id ?? '')}:${Number(turn)}:${Number(step)}`
        const used = retryCounts.get(key) ?? 0
        if (used < options.maxAutoRetries) {
          retryCounts.set(key, used + 1)
          while (retryCounts.size > 500) retryCounts.delete(retryCounts.keys().next().value)
          log(ctx, 'warn', `检测到循环，自动重试 ${used + 1}/${options.maxAutoRetries}`)
          return { kind: 'retry' }
        }
        log(ctx, 'warn', `检测到循环，已达到自动重试上限 ${options.maxAutoRetries}`)
      }
      // 不调用 next()：跳过 thinking-resume 与 llm-retry，避免把循环内容续接回
      // 上下文，或让其他重试器继续放大请求。
      return undefined
    } catch (error) {
      log(ctx, 'warn', `request-finish 处理失败：${String(error)}`)
      return undefined
    }
  }, { prepend: true })
}
