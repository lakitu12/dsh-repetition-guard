/**
 * 流式重复检测器。
 *
 * 在 reasoning / text 通道中检测：
 * 1. 连续 repeatThreshold 个（默认 6 个）相同的非空行（忽略首尾空白与空行）；
 * 2. 尾部连续 repeatThreshold 次相同的任意后缀单元（无换行时的句子、短语重复）。
 *
 * 触发单元必须包含至少两个 Unicode 字母（包含中文），且长度不小于 minUnitLength，
 * 避免把缩进、标点、纯数字等误判成循环。后缀单元要求两个字母是为了排除
 * printf 格式串里的连续 %02x 及其截断旋转形式（x%02、02x%、%02x 都只含
 * 一个字母 x），这类内容是合法技术文本，不是模型复读。
 * 后缀单元还必须至少包含两种不同字符：C++ mangled 名里的 `ffffffff`（8 个
 * float 参数）、`jjjjjjjjj`（9 个 unsigned int 参数）等单一字符长串是合法符号
 * 内容，不是循环复读。
 * 默认阈值取 6 以容忍 `hahahahaha`（5 个 ha）这类正常表述，再多才判循环。
 */

export const DEFAULT_OPTIONS = Object.freeze({
  repeatThreshold: 6,
  minUnitLength: 2,
  maxUnitLength: 500,
  detectReasoning: true,
  detectText: true,
  autoRetry: true,
  maxAutoRetries: 1,
})

const LETTER_RE = /\p{L}/u

function hasLetter(text) {
  return LETTER_RE.test(text)
}

function countLetters(text) {
  return (text.match(/\p{L}/gu) ?? []).length
}

function boundedInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) return fallback
  return number
}

/**
 * 规范化插件配置。非法值回退到默认值，避免坏配置让插件在启动时抛错。
 * @param {unknown} config
 * @returns {{repeatThreshold:number,minUnitLength:number,maxUnitLength:number,detectReasoning:boolean,detectText:boolean}}
 */
export function normalizeOptions(config) {
  const source = config && typeof config === 'object' ? config : {}
  const repeatThreshold = boundedInt(source.repeatThreshold, DEFAULT_OPTIONS.repeatThreshold, 2, 20)
  const minUnitLength = boundedInt(source.minUnitLength, DEFAULT_OPTIONS.minUnitLength, 1, 200)
  const maxUnitLength = boundedInt(source.maxUnitLength, DEFAULT_OPTIONS.maxUnitLength, minUnitLength, 5000)
  return {
    repeatThreshold,
    minUnitLength,
    maxUnitLength,
    detectReasoning: source.detectReasoning !== false,
    detectText: source.detectText !== false,
    autoRetry: source.autoRetry !== false,
    maxAutoRetries: boundedInt(source.maxAutoRetries, DEFAULT_OPTIONS.maxAutoRetries, 0, 10),
  }
}

export class RepetitionDetector {
  /**
   * @param {unknown} [config]
   */
  constructor(config) {
    this.options = normalizeOptions(config)
    this.maxTail = this.options.maxUnitLength * this.options.repeatThreshold
    /** @type {Map<string, {kind:'reasoning'|'text',index:number,line:string,lastLine:string,lineCount:number,tail:string,total:number}>} */
    this.channels = new Map()
  }

  reset() {
    this.channels.clear()
  }

  /** @param {'reasoning'|'text'} kind @param {number} index */
  channel(kind, index) {
    const key = `${kind}:${index}`
    let state = this.channels.get(key)
    if (state === undefined) {
      state = { kind, index, line: '', lastLine: '', lineCount: 0, tail: '', total: 0 }
      this.channels.set(key, state)
    }
    return state
  }

  /** @param {'reasoning'|'text'} kind */
  enabled(kind) {
    return kind === 'reasoning' ? this.options.detectReasoning : this.options.detectText
  }

  /**
   * 处理一条 LLM 流块；命中重复时返回命中信息，否则返回 null。
   * @param {any} chunk
   */
  push(chunk) {
    if (!chunk || typeof chunk !== 'object') return null
    switch (chunk.type) {
      case 'block-start': {
        if (chunk.blockType === 'reasoning' || chunk.blockType === 'text') {
          if (!this.enabled(chunk.blockType)) return null
          const state = this.channel(chunk.blockType, chunk.index)
          state.line = ''
          state.lastLine = ''
          state.lineCount = 0
          state.tail = ''
          state.total = 0
        }
        return null
      }
      case 'reasoning-delta':
        if (!this.options.detectReasoning) return null
        return this.feed('reasoning', chunk.index, chunk.text, false)
      case 'text-delta':
        if (!this.options.detectText) return null
        return this.feed('text', chunk.index, chunk.text, false)
      case 'block-end': {
        const block = chunk.block
        if (!block || (block.type !== 'reasoning' && block.type !== 'text')) return null
        if (!this.enabled(block.type)) return null
        const state = this.channel(block.type, chunk.index)
        // 兼容只发 block-end、不发 delta 的适配器。
        if (state.total === 0 && typeof block.text === 'string' && block.text.length > 0) {
          return this.feed(block.type, chunk.index, block.text, true)
        }
        return this.finishLine(state)
      }
      case 'finish':
        return this.finishAll()
      default:
        return null
    }
  }

  /**
   * @param {'reasoning'|'text'} kind
   * @param {number} index
   * @param {unknown} text
   * @param {boolean} finalize
   */
  feed(kind, index, text, finalize) {
    if (!this.enabled(kind)) return null
    const state = this.channel(kind, index)
    if (typeof text === 'string' && text.length > 0) {
      state.total += text.length
      state.tail = (state.tail + text).slice(-this.maxTail)
      let position = 0
      while (true) {
        const newline = text.indexOf('\n', position)
        if (newline === -1) {
          state.line += text.slice(position)
          break
        }
        state.line += text.slice(position, newline)
        const hit = this.checkLine(state, state.line)
        state.line = ''
        if (hit !== null) return hit
        position = newline + 1
      }
      const suffixHit = this.checkSuffix(state)
      if (suffixHit !== null) return suffixHit
    }
    if (finalize) return this.finishLine(state)
    return null
  }

  finishLine(state) {
    if (state.line.length === 0) return null
    const line = state.line
    state.line = ''
    return this.checkLine(state, line)
  }

  finishAll() {
    for (const state of this.channels.values()) {
      const hit = this.finishLine(state)
      if (hit !== null) return hit
    }
    return null
  }

  checkLine(state, rawLine) {
    const line = rawLine.trim()
    if (line === '') return null
    const qualifies = line.length >= this.options.minUnitLength && hasLetter(line)
    if (qualifies && line === state.lastLine) {
      state.lineCount += 1
    } else {
      state.lastLine = line
      state.lineCount = 1
    }
    if (qualifies && state.lineCount >= this.options.repeatThreshold) {
      return { kind: 'line', channel: state.kind, index: state.index, unit: line, count: state.lineCount }
    }
    return null
  }

  checkSuffix(state) {
    const tail = state.tail
    const threshold = this.options.repeatThreshold
    const minUnit = this.options.minUnitLength
    const length = tail.length
    if (length < threshold * minUnit) return null
    const maxUnit = Math.min(this.options.maxUnitLength, Math.floor(length / threshold))
    const lastChar = tail.charCodeAt(length - 1)
    for (let unitLength = maxUnit; unitLength >= minUnit; unitLength -= 1) {
      const start = length - unitLength * threshold
      let possible = true
      for (let block = 0; block < threshold - 1; block += 1) {
        if (tail.charCodeAt(start + (block + 1) * unitLength - 1) !== lastChar) {
          possible = false
          break
        }
      }
      if (!possible) continue
      const firstChar = tail.charCodeAt(start)
      for (let block = 1; block < threshold; block += 1) {
        if (tail.charCodeAt(start + block * unitLength) !== firstChar) {
          possible = false
          break
        }
      }
      if (!possible) continue
      const unit = tail.slice(length - unitLength)
      // printf 格式串如 %02x 连续出现只有 1 个字母，不能算复读。
      if (countLetters(unit) < 2) continue
      // 单一字符重复（如 mangled 名后缀 ffffffff / jjjjjjjjj）不是循环复读；
      // 只接受至少含两种不同字符的重复单元，避免正常符号名被误判。
      if (new Set(unit).size < 2) continue
      let same = true
      for (let block = 0; block < threshold - 1; block += 1) {
        if (tail.slice(start + block * unitLength, start + (block + 1) * unitLength) !== unit) {
          same = false
          break
        }
      }
      if (same) {
        return { kind: 'suffix', channel: state.kind, index: state.index, unit, count: threshold }
      }
    }
    return null
  }
}

/**
 * 检查一段文本是否包含连续重复输出。
 * @param {string} text
 * @param {unknown} [config]
 * @param {'reasoning'|'text'} [kind]
 */
export function textHasRepetition(text, config, kind = 'text') {
  const detector = new RepetitionDetector(config)
  const hit = detector.push({
    type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta',
    index: 0,
    text: String(text),
  })
  return hit ?? detector.push({ type: 'finish' })
}

/**
 * 检查持久化的 AssistantStreamRecord[] 中是否包含重复输出。
 * 用于识别 `assistant/attempt` 是否因循环被中断，从而过滤下一轮由
 * 其他插件（如 dsh-thinking-resume）生成的续接消息。
 * @param {readonly any[]} stream
 * @param {unknown} [config]
 */
export function streamHasRepetition(stream, config) {
  if (!Array.isArray(stream)) return null
  const detector = new RepetitionDetector(config)
  for (const record of stream) {
    if (!record || typeof record !== 'object') continue
    let hit = null
    if (record.type === 'reasoning-chunks' || record.type === 'text-chunks') {
      const texts = Array.isArray(record.texts) ? record.texts : []
      const kind = record.type === 'reasoning-chunks' ? 'reasoning' : 'text'
      hit = detector.push({
        type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta',
        index: Number.isInteger(record.index) ? record.index : 0,
        text: texts.join(''),
      })
    } else if (record.type === 'chunk') {
      hit = detector.push(record.chunk)
    }
    if (hit !== null) return hit
  }
  return detector.push({ type: 'finish' })
}
