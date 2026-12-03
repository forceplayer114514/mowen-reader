/**
 * 在线朗读的播放器。
 *
 * 为什么不在渲染层直接用 `speechSynthesis`:那套用的是操作系统自带的英文语音,
 * 词典式拼接合成,读单词重音经常错、整句没有连读——正是用户说的"太烂"。
 * 现在音频由主进程去取(单词是真人录音、整句是合成音,见 src/main/tts.ts),
 * 渲染层这边只剩"把这段音频放完"这一件事,并且要能被翻页、暂停、停止打断。
 *
 * 一次只放一段:调用 speak() 时上一段立刻停掉。返回 true 表示放完了,
 * false 表示被 stop() 打断(那种情况不算失败,调用方不该再往下走)。
 */

export type SpeechAccent = 'us' | 'uk'

export interface OnlineSpeech {
  /** 播一段;放完 resolve(true),被 stop() 打断 resolve(false),取不到音频则 reject。 */
  speak(text: string, rate: number): Promise<boolean>
  pause(): void
  resume(): void
  stop(): void
}

/** 取一段音频。抽出来是为了单元测试能替身掉真正的播放。 */
export type TtsFetcher = (input: { text: string; accent: SpeechAccent }) => Promise<{
  mime: string
  data: ArrayBuffer
}>

interface AudioLike {
  playbackRate: number
  onended: (() => void) | null
  onerror: (() => void) | null
  play(): Promise<void>
  pause(): void
  src: string
}

export interface OnlineSpeechDeps {
  fetchAudio?: TtsFetcher
  /** 造一个可播放对象。默认用 Audio;测试可以塞一个假的。 */
  createAudio?: (url: string) => AudioLike
  createUrl?: (blob: Blob) => string
  revokeUrl?: (url: string) => void
}

export function createOnlineSpeech(
  accent: SpeechAccent = 'us',
  deps: OnlineSpeechDeps = {}
): OnlineSpeech {
  const fetchAudio: TtsFetcher = deps.fetchAudio ?? ((input) => window.api.ttsSpeak(input))
  const createAudio = deps.createAudio ?? ((url: string) => new Audio(url) as unknown as AudioLike)
  const createUrl = deps.createUrl ?? ((blob: Blob) => URL.createObjectURL(blob))
  const revokeUrl = deps.revokeUrl ?? ((url: string) => URL.revokeObjectURL(url))

  let audio: AudioLike | null = null
  let objectUrl: string | null = null
  let stopped = false
  let release: (() => void) | null = null

  function cleanup(): void {
    if (audio) {
      audio.onended = null
      audio.onerror = null
      try { audio.pause() } catch { /* 已结束的音频暂停会抛,忽略 */ }
      audio = null
    }
    if (objectUrl) {
      revokeUrl(objectUrl)
      objectUrl = null
    }
  }

  function stop(): void {
    stopped = true
    cleanup()
    // 让正在 await 的 speak() 立刻结束,不要等下一帧。
    release?.()
    release = null
  }

  return {
    async speak(text: string, rate: number): Promise<boolean> {
      stop()
      stopped = false
      const audioBytes = await fetchAudio({ text, accent })
      if (stopped) return false
      objectUrl = createUrl(new Blob([audioBytes.data], { type: audioBytes.mime || 'audio/mpeg' }))
      const element = createAudio(objectUrl)
      audio = element
      element.playbackRate = Math.min(2, Math.max(0.5, rate))
      const finished = await new Promise<boolean>((resolve) => {
        release = () => resolve(false)
        element.onended = () => resolve(true)
        element.onerror = () => resolve(true) // 放不出来就当这段结束,别把整页卡死
        void element.play().catch(() => resolve(true))
      })
      release = null
      cleanup()
      return finished && !stopped
    },
    pause(): void {
      try { audio?.pause() } catch { /* 忽略 */ }
    },
    resume(): void {
      void audio?.play().catch(() => {})
    },
    stop
  }
}
