/**
 * 朗读用的纯函数:哪些文字算"一个词",以及长文本怎么切。
 *
 * 放在 shared 里,是因为切分既要在渲染层决定"下一段读什么",也要在主进程
 * 决定"这次请求要不要按整句走":两边用同一份规则,才不会出现渲染层按 180 字切、
 * 主进程又认为超过单词上限而退回系统语音这种自相矛盾的行为。
 */

/** 单词:字母,可以带连字符、撇号、重音符号(英文书名里常见的 those/naïve)。 */
const WORD_PATTERN = /^[\p{L}\p{M}]+(?:[-'’][\p{L}\p{M}]+)*$/u

/** 短语:最多这么多个词时仍当作"词典条目",走真人录音那条路。 */
const MAX_PHRASE_WORDS = 3

/**
 * 这段文字是不是一个"词或很短的短语"。
 *
 * 词典音频(有道)是按词条录的:给整句会直接 500,给两三个词的短语仍然是
 * 清楚的人声。所以这里以词数为界,而不是以字符数。
 */
export function isWordLike(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0 || words.length > MAX_PHRASE_WORDS) return false
  return words.every((word) => WORD_PATTERN.test(word))
}

/**
 * 把一段正文切成若干可以分别朗读的片段。
 *
 * 规则:
 * - 先按句子边界断句(`。！？!?.;;…` 以及换行),句子本身就是天然的停顿点,
 *   在句子中间切开听感上像被掐断;
 * - 单句仍然超过 max 时,再在逗号/空格处退一步切;
 * - 实在没有可断的地方才硬切。
 *
 * 不变的约定:所有片段按顺序拼起来,与清理过空白之后的原文完全相同——
 * 一个字符都不丢、不重复。渲染层按这个约定逐段播放,听感上就是从头读到尾。
 */
export function splitForSpeech(text: string, max = 180): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length === 0) return []
  const chars = Array.from(cleaned)
  if (chars.length <= max) return [cleaned]

  const out: string[] = []
  let buffer = ''
  const flush = (): void => {
    if (buffer.length > 0) out.push(buffer)
    buffer = ''
  }
  for (const sentence of splitSentences(chars)) {
    // 全程按"码点数组"来数,不能用 length 数:一个 emoji 在 JS 里是两个
    // UTF-16 单元,拿 length 当字数会在这种正文上把一个字符劈成两半。
    const pieces = Array.from(sentence)
    if (buffer.length + pieces.length <= max) {
      buffer += sentence
      continue
    }
    flush()
    if (pieces.length <= max) {
      buffer = sentence
      continue
    }
    // 单句就超长:先在逗号、分号、顿号、空格处退一步切,找不到合适的断点才硬切。
    let rest = pieces
    while (rest.length > max) {
      const head = rest.slice(0, max)
      const cut = Math.max(
        head.lastIndexOf('，'),
        head.lastIndexOf(','),
        head.lastIndexOf('；'),
        head.lastIndexOf(';'),
        head.lastIndexOf('、'),
        head.lastIndexOf(' ')
      )
      // 断点太靠前就不值得用:那样会切出一段极短的话,听感上反而更碎。
      const take = cut > Math.max(20, max / 3) ? cut + 1 : max
      out.push(head.slice(0, take).join(''))
      rest = rest.slice(take)
    }
    buffer = rest.join('')
  }
  flush()
  return out.filter((part) => part.length > 0)
}

/**
 * 按句末标点断句,并把标点与它后面的空格留在这一句里——这样拼回去才和原文一致。
 *
 * 中文的 。！？、英文的 ! ? ; 与省略号都是明确的句末;英文的 `.` 要多看一眼:
 * 「Mr. Smith」「e.g.」「3.14」「U.S.」里的点都不是句号,拿它断句会把一句话劈成
 * 两半、还会把数字读成两段。所以英文句点只在"后面跟着空格 + 大写字母/引号/数字,
 * 且前面那个词不是常见缩写"时才算句末。
 */
const SENTENCE_END = /[。！？!?;；…\n]/
const CONTINUATION = /[。！？!?;；….」』"'”’)\]]/
const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'eg', 'ie',
  'no', 'fig', 'inc', 'ltd', 'co', 'vol', 'pp', 'al', 'approx', 'dept', 'est'
])

function isEnglishPeriod(chars: string[], index: number): boolean {
  const next = chars[index + 1]
  const after = chars[index + 2]
  if (next !== ' ') return chars.length === index + 1
  const startsNew = after === undefined || /[A-Z0-9"'“‘(\[]/.test(after)
  if (!startsNew) return false
  // 往前取到空白为止,看看这个词是不是缩写。
  let start = index - 1
  while (start >= 0 && /[\p{L}.]/u.test(chars[start])) start--
  const word = chars.slice(start + 1, index).join('').replace(/\./g, '').toLowerCase()
  if (word.length === 0) return true
  if (ABBREVIATIONS.has(word)) return false
  // 「U.S」「e.g」这种单字母连写的也算缩写。
  return !/^([a-z]\.)+[a-z]$/.test(chars.slice(start + 1, index).join(''))
}

function splitSentences(chars: string[]): string[] {
  const out: string[] = []
  let current = ''
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index]
    current += char
    const ends = SENTENCE_END.test(char) || (char === '.' && isEnglishPeriod(chars, index))
    if (!ends) continue
    // 连续的标点(……、?!、。」)算同一处断点,不要切成两句。
    let next = index + 1
    while (next < chars.length && CONTINUATION.test(chars[next])) {
      current += chars[next]
      next++
    }
    out.push(current)
    current = ''
    index = next - 1
  }
  if (current.length > 0) out.push(current)
  return out
}
