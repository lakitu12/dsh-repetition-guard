import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import {
  RepetitionDetector,
  streamHasRepetition,
  textHasRepetition,
} from '../lib/detector.js'

function repeat(unit, times) {
  return Array.from({ length: times }, () => unit).join('\n') + '\n'
}

function fakeContext(config = {}) {
  const listeners = new Map()
  const ctx = {
    logger: { info() {}, warn() {} },
    on(event, callback, options) {
      const list = listeners.get(event) ?? []
      list.push({ callback, options })
      listeners.set(event, list)
      return () => {}
    },
  }
  apply(ctx, config)
  return listeners
}

test('默认检测连续六个相同的思考链行', () => {
  const detector = new RepetitionDetector()
  const delta = text => ({ type: 'reasoning-delta', index: 0, text })
  for (let i = 0; i < 5; i += 1) {
    assert.equal(detector.push(delta('Let me check.\n')), null)
  }
  const hit = detector.push(delta('Let me check.\n'))
  assert.equal(hit?.kind, 'line')
  assert.equal(hit?.channel, 'reasoning')
  assert.equal(hit?.unit, 'Let me check.')
  assert.equal(hit?.count, 6)
})

test('空行不打断连续相同行计数', () => {
  const hit = textHasRepetition(Array(6).fill('same line\n\n').join(''), {}, 'text')
  assert.equal(hit?.kind, 'line')
  assert.equal(hit?.unit, 'same line')
})

test('检测无换行的连续六次相同后缀', () => {
  const hit = textHasRepetition(`前缀 ${'abc'.repeat(6)}`, {}, 'text')
  assert.equal(hit?.kind, 'suffix')
  assert.equal(hit?.unit, 'abc')
})

test('默认阈值容忍 hahahahaha（5 个 ha），出现第 6 个才判循环', () => {
  assert.equal(textHasRepetition('hahahahaha', {}, 'text'), null)
  const hit = textHasRepetition('hahahahahaha', {}, 'text')
  assert.equal(hit?.kind, 'suffix')
  assert.equal(hit?.unit, 'ha')
  assert.equal(hit?.count, 6)
})

test('repeatThreshold 可显式配置为 3', () => {
  const hit = textHasRepetition('hahahaha', { repeatThreshold: 3 }, 'text')
  assert.equal(hit?.kind, 'suffix')
  assert.equal(hit?.unit, 'ha')
})

test('C++ mangled 名里的单字符连续参数编码不触发', () => {
  const symbol = '符号 _Z18GameItem__GameItemffffffffP8GameItemjjjjjjjjj'
  assert.equal(textHasRepetition(symbol, {}, 'reasoning'), null)
  assert.equal(textHasRepetition('_ZN8GameItemC2E9kGameItemffffffff', {}, 'reasoning'), null)
})

test('分块流式输出 mangled 名时不误触发', () => {
  const detector = new RepetitionDetector()
  const pieces = ['推理中：', '_Z18GameItem', '__GameItemffff', 'ffffP8', 'GameItemjjjj', 'jjjjj']
  for (const piece of pieces) {
    assert.equal(detector.push({ type: 'reasoning-delta', index: 0, text: piece }), null)
  }
  assert.equal(detector.push({ type: 'finish' }), null)
})

test('含两种以上字符的后缀循环仍能命中', () => {
  const hit = textHasRepetition(`前缀 ${'ab'.repeat(6)}`, {}, 'text')
  assert.equal(hit?.kind, 'suffix')
  assert.equal(hit?.unit, 'ab')
})

test('printf 格式串连续 %02x 不触发后缀循环', () => {
  const full = `logf("BLEND obj=%s b=${'%02x'.repeat(8)}", x)`
  assert.equal(textHasRepetition(full, {}, 'reasoning'), null)
  // 流在格式串中途截断或从不同相位开始重复时也不触发。
  for (const unit of ['%02x', 'x%02', '02x%']) {
    assert.equal(textHasRepetition(`logf("... b=${unit.repeat(6)}`, {}, 'reasoning'), null, unit)
  }
})

test('流式分块输出 printf 格式串时不误触发', () => {
  const detector = new RepetitionDetector()
  const pieces = [
    'BLEND 格式串：logf("BLEND obj=%s b=',
    '%02x%02x',
    '%02x%02x',
    '%02x%02x',
    '%02x%02',
  ]
  for (const piece of pieces) {
    assert.equal(detector.push({ type: 'reasoning-delta', index: 0, text: piece }), null, piece)
  }
  assert.equal(detector.push({ type: 'finish' }), null)
})

test('含格式占位符的真实复读仍然命中', () => {
  const hit = textHasRepetition('值 %02x 继续'.repeat(6), {}, 'reasoning')
  assert.equal(hit?.kind, 'suffix')
  assert.equal(hit?.unit, '值 %02x 继续')
})

test('两次重复和普通文本不触发', () => {
  assert.equal(textHasRepetition('ok\nok\n', {}, 'text'), null)
  assert.equal(textHasRepetition('hello world, this is normal output.', {}, 'text'), null)
  assert.equal(textHasRepetition('----\n----\n----\n', {}, 'text'), null)
})

test('只发 block-end 的适配器也能触发', () => {
  const detector = new RepetitionDetector()
  const hit = detector.push({
    type: 'block-end',
    index: 1,
    block: { type: 'text', text: Array(6).fill('repeat me').join('\n') },
  })
  assert.equal(hit?.kind, 'line')
  assert.equal(hit?.channel, 'text')
})

test('llm/stream 包装器在第六次重复后中断并关闭上游', async () => {
  const listeners = fakeContext()
  const handler = listeners.get('llm/stream')[0].callback
  let closed = false
  const upstreamChunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    ...Array.from({ length: 6 }, () => ({ type: 'reasoning-delta', index: 0, text: 'Let me.\n' })),
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const upstream = (async function* () {
    try {
      for (const chunk of upstreamChunks) yield chunk
    } finally {
      closed = true
    }
  })()
  const guarded = handler({ sessionId: 's1', provider: 'p', model: 'm', messages: [] }, () => upstream)
  const received = []
  for await (const chunk of guarded) received.push(chunk)
  // 触发块也被交给循环记录，供后续识别和过滤续接消息。
  assert.equal(received.length, 8)
  const terminal = received.at(-1)
  assert.equal(terminal.type, 'finish')
  assert.equal(terminal.reason.kind, 'error')
  assert.equal(terminal.reason.failure.code, 'REPETITION_LOOP')
  assert.match(terminal.reason.failure.message, /检测到思考链连续 6 次完全相同输出/)
  assert.equal(closed, true)
})

test('触发在网关 finish 块上时不重复发出 finish', async () => {
  const listeners = fakeContext()
  const handler = listeners.get('llm/stream')[0].callback
  const upstreamChunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: Array(6).fill('AA').join('\n') },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const upstream = (async function* () {
    for (const chunk of upstreamChunks) yield chunk
  })()
  const guarded = handler({ sessionId: 's3', provider: 'p', model: 'm', messages: [] }, () => upstream)
  const received = []
  for await (const chunk of guarded) received.push(chunk)
  assert.equal(received.length, 3)
  assert.equal(received.at(-1).type, 'finish')
  assert.equal(received.at(-1).reason.kind, 'error')
  assert.equal(received.at(-1).reason.failure.code, 'REPETITION_LOOP')
})

test('正常流完整透传', async () => {
  const listeners = fakeContext()
  const handler = listeners.get('llm/stream')[0].callback
  const upstreamChunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'hello\n' },
    { type: 'text-delta', index: 0, text: 'hello\n' },
    { type: 'text-delta', index: 0, text: 'hello\n' },
    { type: 'text-delta', index: 0, text: 'hello\n' },
    { type: 'text-delta', index: 0, text: 'hello\n' },
    { type: 'text-delta', index: 0, text: 'world\n' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const upstream = (async function* () {
    for (const chunk of upstreamChunks) yield chunk
  })()
  const guarded = handler({ sessionId: 's2', provider: 'p', model: 'm', messages: [] }, () => upstream)
  const received = []
  for await (const chunk of guarded) received.push(chunk)
  assert.deepEqual(received, upstreamChunks)
})

test('pre-step 过滤来自循环 attempt 的 thinking-resume 续接消息', async () => {
  const listeners = fakeContext()
  const preStep = listeners.get('agent/pre-step')[0]
  assert.equal(preStep.options?.prepend, true)

  const attemptSeq = 5
  const attempt = {
    type: 'assistant/attempt',
    seq: attemptSeq,
    data: {
      turn: 1,
      step: 1,
      stream: [{
        type: 'reasoning-chunks',
        time0: 0,
        index: 0,
        dt: [],
        texts: Array(6).fill('Let me.\n'),
      }],
    },
  }
  const goodAttempt = {
    type: 'assistant/attempt',
    seq: 6,
    data: {
      turn: 1,
      step: 2,
      stream: [{
        type: 'reasoning-chunks',
        time0: 0,
        index: 0,
        dt: [],
        texts: ['normal line\n'],
      }],
    },
  }
  const session = {
    eventAt(seq) {
      if (seq === attemptSeq) return attempt
      if (seq === 6) return goodAttempt
      return undefined
    },
  }
  const resumeFromLoop = {
    role: 'user',
    id: 'resume-bad',
    content: [{ type: 'text', text: '【中断续接】...' }],
    source: { kind: 'user', tag: 'thinking-resume', attemptSeq, turn: 1, step: 1 },
  }
  const resumeFromGood = {
    role: 'user',
    id: 'resume-good',
    content: [{ type: 'text', text: '【中断续接】...' }],
    source: { kind: 'user', tag: 'thinking-resume', attemptSeq: 6, turn: 1, step: 2 },
  }
  const userMessage = {
    role: 'user',
    id: 'user-next',
    content: [{ type: 'text', text: 'continue' }],
    source: { kind: 'user' },
  }

  const decision = await preStep.callback(
    { agent: { session } },
    async () => ({ kind: 'enter', messages: [resumeFromLoop, resumeFromGood, userMessage] }),
  )
  assert.deepEqual(decision.messages, [resumeFromGood, userMessage])
})

test('历史 stream 重复判定', () => {
  const hit = streamHasRepetition([
    {
      type: 'text-chunks',
      index: 0,
      texts: ['abc'.repeat(6)],
    },
  ])
  assert.equal(hit?.kind, 'suffix')
  assert.equal(hit?.unit, 'abc')
})

test('REPETITION_LOOP 默认自动重试一次，且跳过下游监听器', async () => {
  const listeners = fakeContext()
  const requestError = listeners.get('agent/request-finish')[0]
  assert.equal(requestError.options?.prepend, true)
  let nextCalls = 0
  const payload = {
    agent: { id: 's1' },
    turn: 2,
    step: 1,
    reason: { kind: 'error', failure: { code: 'REPETITION_LOOP', message: 'loop' } },
  }
  const first = await requestError.callback(payload, async () => {
    nextCalls += 1
    return { kind: 'retry' }
  })
  assert.deepEqual(first, { kind: 'retry' })
  assert.equal(nextCalls, 0)
  const second = await requestError.callback(payload, async () => {
    nextCalls += 1
    return { kind: 'retry' }
  })
  assert.equal(second, undefined)
  assert.equal(nextCalls, 0)
  const other = await requestError.callback(
    { ...payload, reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'x' } } },
    async () => {
      nextCalls += 1
      return { kind: 'retry' }
    },
  )
  assert.deepEqual(other, { kind: 'retry' })
  assert.equal(nextCalls, 1)
})

test('autoRetry=false 时不重试且跳过下游监听器', async () => {
  const listeners = fakeContext({ autoRetry: false })
  const requestError = listeners.get('agent/request-finish')[0].callback
  let nextCalls = 0
  const result = await requestError(
    { agent: { id: 's1' }, turn: 1, step: 1, reason: { kind: 'error', failure: { code: 'REPETITION_LOOP', message: 'loop' } } },
    async () => {
      nextCalls += 1
      return { kind: 'retry' }
    },
  )
  assert.equal(result, undefined)
  assert.equal(nextCalls, 0)
})
