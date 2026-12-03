import { describe, expect, it } from 'vitest'
import { isWordLike, splitForSpeech } from '../../src/shared/tts'

describe('哪些文字算"一个词"', () => {
  it('单词、带连字符和撇号的词,以及两三个词的短语都算', () => {
    for (const text of ['ephemeral', 'well-known', "don't", 'naïve', 'give up', 'in the morning']) {
      expect(isWordLike(text), text).toBe(true)
    }
  })

  it('整句、长短语、纯标点都不算', () => {
    for (const text of ['The quick brown fox', 'It was the best of times.', '——', '123', '']) {
      expect(isWordLike(text), text).toBe(false)
    }
  })
})

describe('朗读切分', () => {
  it('长页面切成多段,拼回去一个字都不少', () => {
    const text = '你好🙂 hello '.repeat(100)
    const cleaned = text.replace(/\s+/g, ' ').trim()
    const parts = splitForSpeech(text)
    expect(parts.join('')).toBe(cleaned)
    expect(parts.every((part) => Array.from(part).length <= 180)).toBe(true)
  })

  it('优先在句子边界切,不会把一句话从中间劈开', () => {
    const sentence = 'This is the first sentence. This is the second sentence. This is the third one.'
    const parts = splitForSpeech(sentence, 40)
    expect(parts.join('')).toBe(sentence)
    // 除最后一段,每一段都应当以句末标点(和它后面的空格)收尾。
    for (const part of parts.slice(0, -1)) {
      expect(/[.!?]\s*$/.test(part), part).toBe(true)
    }
  })

  it('单句就超过上限时退到足够靠后的逗号处切,不硬切单词', () => {
    const sentence = 'alpha bravo charlie delta echo, foxtrot golf hotel india juliet kilo lima'
    const parts = splitForSpeech(sentence, 32)
    expect(parts.join('')).toBe(sentence)
    expect(parts.every((part) => Array.from(part).length <= 32)).toBe(true)
    expect(parts[0].endsWith(', ')).toBe(true)
  })

  it('逗号太靠前时宁可硬切,也不要切出一小截', () => {
    const sentence = 'a, bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb ccc'
    const parts = splitForSpeech(sentence, 30)
    expect(parts.join('')).toBe(sentence)
    expect(parts.every((part) => Array.from(part).length <= 30)).toBe(true)
  })

  it('英文缩写里的点不当句末:Mr. Smith、3.14、e.g. 都不许被劈开', () => {
    const text = 'Mr. Smith paid 3.14 dollars, e.g. for a coffee. Then he left.'
    const parts = splitForSpeech(text, 40)
    expect(parts.join('')).toBe(text)
    expect(parts.some((part) => part.includes('Mr. Smith'))).toBe(true)
    expect(parts.some((part) => part.includes('3.14'))).toBe(true)
    expect(parts.some((part) => part.includes('e.g.'))).toBe(true)
    // 反过来:没有哪一段是断在缩写后面的(那才是"把点当句末"的坏结果)。
    for (const part of parts) {
      expect(/(?:^|\s)(?:Mr|Mrs|Ms|Dr|e\.g|i\.e)\.\s*$/.test(part), part).toBe(false)
    }
  })

  it('中文句号也能断句;整块空白返回空数组', () => {
    const text = '第一句话在这里。第二句话在这里。第三句话在这里。'
    expect(splitForSpeech(text, 10)).toEqual(['第一句话在这里。', '第二句话在这里。', '第三句话在这里。'])
    expect(splitForSpeech('   \n  ')).toEqual([])
  })

  it('没有标点的超长文字仍然切成合法段,不丢字符', () => {
    const text = 'a'.repeat(500)
    const parts = splitForSpeech(text, 120)
    expect(parts.join('')).toBe(text)
    expect(parts.every((part) => Array.from(part).length <= 120)).toBe(true)
  })
})
