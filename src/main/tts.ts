import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isWordLike } from '../shared/tts'
import { resolveDataDir } from './paths'

/**
 * 朗读音频的来源。
 *
 * 为什么要换掉系统语音:Windows / macOS 自带的英文语音是上一代拼接式合成,
 * 读单词尤其糟——重音位置经常是错的,一句话里单词之间没有连读,听久了很累。
 * 这里改成两条免费来源:
 *
 * - **单词与短语**走有道词典的真人录音(dictvoice)。它本来就是为查词录的,
 *   一个词一条真人音频,质量比任何合成音都好,而且和"划选翻译"用的是同一家
 *   服务,不必新增密钥。局限也清楚:它只认词条,整句请求会直接 500。
 * - **整句和整页**走 Google 翻译的朗读接口(translate_tts)。免费、无需密钥,
 *   一次最多约 200 字符,所以由渲染层按句子切好再逐段请求。它读整句的语流
 *   明显好于系统语音,代价是语气偏平。
 *
 * 两条都没有密钥、都可以断网失败——失败时由渲染层退回系统语音,功能不会消失。
 * 音频落盘缓存:同一段文字第二次朗读不再联网,翻回去重听是即时的。
 */

const YOUDAO_VOICE = 'https://dict.youdao.com/dictvoice'
const GOOGLE_TTS = 'https://translate.google.com/translate_tts'

/** Google 的朗读接口一次能吃的上限;超过会被截断或者直接 400。 */
export const GOOGLE_MAX_CHARS = 190

/** 缓存目录里最多留多少个文件。一段话一个文件,几百个足够覆盖一本书的来回重读。 */
const CACHE_LIMIT = 400

export type TtsAccent = 'us' | 'uk'
export type TtsSource = 'youdao' | 'google'

export interface TtsAudio {
  mime: string
  data: ArrayBuffer
  source: TtsSource
}

export interface TtsOptions {
  /** 仅测试注入;缺省用全局 fetch */
  fetchImpl?: typeof fetch
  /** 仅测试缩短期限;单个片段的请求最多等十五秒。 */
  timeoutMs?: number
}

const TIMEOUT_MS = 15_000

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function ttsCacheDir(): string {
  const dir = join(resolveDataDir(), 'tts-cache')
  mkdirSync(dir, { recursive: true })
  return dir
}

function cachePath(text: string, accent: TtsAccent): string {
  const key = createHash('sha256').update(`${accent}:${text}`).digest('hex').slice(0, 40)
  return join(ttsCacheDir(), `${key}.mp3`)
}

/** 读缓存。读不到(或文件坏了)就当没有,不影响联网重取。 */
function readCache(path: string): ArrayBuffer | null {
  if (!existsSync(path)) return null
  try {
    const buf = readFileSync(path)
    if (buf.length === 0) return null
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
  } catch {
    return null
  }
}

/**
 * 写缓存并顺手清理:超过上限时按最后修改时间删掉最老的一批。
 * 朗读缓存只是省一次请求,删错了最多是下次重新下载,不会丢用户数据。
 */
function writeCache(path: string, data: ArrayBuffer): void {
  try {
    writeFileSync(path, new Uint8Array(data))
  } catch {
    return
  }
  try {
    const dir = ttsCacheDir()
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.mp3'))
      .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
    if (files.length <= CACHE_LIMIT) return
    files.sort((a, b) => a.at - b.at)
    for (const file of files.slice(0, files.length - CACHE_LIMIT)) {
      rmSync(join(dir, file.name), { force: true })
    }
  } catch {
    // 清理失败不影响这次朗读。
  }
}

async function fetchAudio(
  url: string,
  source: TtsSource,
  options: TtsOptions,
  signal: AbortSignal
): Promise<TtsAudio> {
  const doFetch = options.fetchImpl ?? fetch
  let response: Response
  try {
    response = await doFetch(url, {
      // 这两个接口都按 UA 决定给不给音频,默认的 undici UA 会被当成爬虫。
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; mowen-reader)', Accept: 'audio/mpeg,*/*' },
      signal
    })
  } catch (err) {
    throw new Error(`朗读音频取不到:${describe(err)}`)
  }
  if (!response.ok) {
    throw new Error(`朗读服务返回 ${response.status},稍后再试`)
  }
  const mime = response.headers.get('content-type') ?? ''
  // 有的服务在出错时也回 200,但内容是 JSON/HTML:只看内容类型,别把错误页当音频放。
  if (!mime.includes('audio') && !mime.includes('mpeg')) {
    throw new Error('朗读服务没有返回音频')
  }
  let data: ArrayBuffer
  try {
    data = await response.arrayBuffer()
  } catch (err) {
    throw new Error(`朗读音频没读完:${describe(err)}`)
  }
  if (data.byteLength < 512) throw new Error('朗读服务返回的音频是空的')
  return { mime: 'audio/mpeg', data, source }
}

/** 有道真人录音。词条不存在时它会给一段「查不到」的提示音,靠大小和时长区分不了,所以只当成功。 */
async function fetchYoudao(text: string, accent: TtsAccent, options: TtsOptions, signal: AbortSignal): Promise<TtsAudio> {
  const url = `${YOUDAO_VOICE}?audio=${encodeURIComponent(text)}&type=${accent === 'uk' ? 1 : 2}`
  return fetchAudio(url, 'youdao', options, signal)
}

async function fetchGoogle(text: string, options: TtsOptions, signal: AbortSignal): Promise<TtsAudio> {
  const chunk = Array.from(text).slice(0, GOOGLE_MAX_CHARS).join('')
  const url = `${GOOGLE_TTS}?ie=UTF-8&client=tw-ob&tl=en&q=${encodeURIComponent(chunk)}`
  return fetchAudio(url, 'google', options, signal)
}

/**
 * 取一段文字的朗读音频。
 *
 * 词/短语优先走真人录音;整句走合成音。单词那条路失败(网络、接口变动)时
 * 退回合成音而不是直接报错——用户要的是"听到",不是"必须听真人"。
 */
export async function synthesizeSpeech(
  text: string,
  accent: TtsAccent,
  options: TtsOptions = {}
): Promise<TtsAudio> {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  if (trimmed.length === 0) throw new Error('没有可朗读的文字')

  const cached = readCache(cachePath(trimmed, accent))
  if (cached) {
    // 缓存里不记来源,这里按同一套规则推断,只为把 source 报给界面。
    return { mime: 'audio/mpeg', data: cached, source: isWordLike(trimmed) ? 'youdao' : 'google' }
  }

  const signal = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS)
  if (isWordLike(trimmed)) {
    try {
      const audio = await fetchYoudao(trimmed, accent, options, signal)
      writeCache(cachePath(trimmed, accent), audio.data)
      return audio
    } catch {
      // 落到下面走合成音。
    }
  }
  const audio = await fetchGoogle(trimmed, options, AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS))
  writeCache(cachePath(trimmed, accent), audio.data)
  return audio
}

/** 仅测试使用:清掉缓存目录。 */
export function __clearTtsCacheForTests(): void {
  try {
    const dir = ttsCacheDir()
    for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true })
  } catch {
    // 目录不存在就是空的。
  }
}
