import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReaderEngine, VisibleRange } from './types'
import { splitForSpeech } from '@shared/tts'
import { createOnlineSpeech, type OnlineSpeech, type SpeechAccent } from './speech'

let speechOwner: (() => void) | null = null
/** A book or translation may speak, never both. Returns an owner-checked release. */
export function claimSpeech(stop: () => void): () => boolean {
  speechOwner?.()
  speechOwner = stop
  return () => {
    if (speechOwner !== stop) return false
    speechOwner = null
    return true
  }
}

/**
 * Chromium's speech engine is unreliable with very long utterances.
 *
 * 切分规则挪到了 `@shared/tts` 的 splitForSpeech:它按句子断,比按字数硬切
 * 听感上自然得多(硬切会把一个词劈成两半),同时仍然保证每段不超过 180 个字符。
 * 这里保留这个导出,是因为"朗读"和"朗读原文"两个入口都用它。
 */
export function speechChunks(text: string, size = 180): string[] {
  return splitForSpeech(text, size)
}

export type ReadAloudEngine = 'online' | 'system'

const ENGINE_SETTING = 'ttsEngine'
const ACCENT_SETTING = 'ttsAccent'

interface Props {
  visible: VisibleRange | null
  onNext: () => void
  engine: ReaderEngine | null
  unavailableReason?: string
  onPickPosition?: () => void
}

export default function ReadAloud({ visible, onNext, engine, unavailableReason, onPickPosition }: Props) {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<'stopped' | 'playing' | 'paused'>('stopped')
  const [rate, setRate] = useState(1)
  const [voiceUri, setVoiceUri] = useState('')
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([])
  const [notice, setNotice] = useState('')
  const [picking, setPicking] = useState(false)
  // 在线语音优先:系统语音读英文的质量就是这次要换掉的东西,只有在在线取不到
  // 音频、或者用户明确选了系统语音时才用它。
  const [speakEngine, setSpeakEngine] = useState<ReadAloudEngine>('online')
  const [accent, setAccent] = useState<SpeechAccent>('us')
  const token = useRef(0)
  const currentCfi = useRef('')
  const advanceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const active = useRef(false)
  const releaseSpeech = useRef<(() => boolean) | null>(null)
  const nextRef = useRef(onNext)
  nextRef.current = onNext
  const voiceRef = useRef(voiceUri)
  voiceRef.current = voiceUri
  const rateRef = useRef(rate)
  rateRef.current = rate
  const engineRef = useRef<ReadAloudEngine>(speakEngine)
  engineRef.current = speakEngine
  // 口音是用户的选择,播放器在创建时定死,所以换口音就换一个播放器。
  const accentRef = useRef(accent)
  accentRef.current = accent
  const onlineForAccent = useMemo<OnlineSpeech>(() => createOnlineSpeech(accent), [accent])

  useEffect(() => {
    void Promise.all([
      window.api.getSetting(ENGINE_SETTING),
      window.api.getSetting(ACCENT_SETTING)
    ]).then(([savedEngine, savedAccent]) => {
      if (savedEngine === 'system' || savedEngine === 'online') setSpeakEngine(savedEngine)
      if (savedAccent === 'uk' || savedAccent === 'us') setAccent(savedAccent)
    }).catch(() => {})
  }, [])

  function stop(): void {
    active.current = false
    token.current++
    if (advanceTimer.current) clearTimeout(advanceTimer.current)
    advanceTimer.current = null
    onlineForAccent.stop()
    if (releaseSpeech.current?.()) window.speechSynthesis?.cancel()
    releaseSpeech.current = null
    setPicking(false)
    setState('stopped')
  }

  /** 系统语音:保留原来的实现,作为在线取不到音频时的兜底。 */
  function speakWithSystem(chunks: string[], index: number, id: number): void {
    if (id !== token.current || !active.current) return
    if (index === chunks.length) return
    const utterance = new SpeechSynthesisUtterance(chunks[index])
    utterance.rate = rateRef.current
    utterance.voice = voices.find((voice) => voice.voiceURI === voiceRef.current) ?? null
    utterance.onend = () => speakWithSystem(chunks, index + 1, id)
    utterance.onerror = (event) => {
      if (id !== token.current || event.error === 'canceled' || event.error === 'interrupted') return
      stop()
      setNotice('朗读失败，请检查系统语音是否可用。')
    }
    window.speechSynthesis.speak(utterance)
  }

  function speakPage(page: VisibleRange, fromHere?: string): void {
    if (page.approximate) {
      stop()
      setNotice('此处跨章节，无法准确提取当前页文字。请翻一页后重试。')
      return
    }
    const chunks = speechChunks(fromHere ?? page.text)
    if (!chunks.length) {
      stop()
      setNotice('当前页没有可朗读的文字。')
      return
    }
    releaseSpeech.current = claimSpeech(stop)
    active.current = true
    const id = ++token.current
    window.speechSynthesis.cancel()
    currentCfi.current = page.startCfi
    setNotice('')
    setState('playing')

    /** 一页读完之后:该翻页就翻页,不该翻就收尾。 */
    function finishPage(): void {
      if (page.readProgress >= 1) { stop(); return }
      nextRef.current()
      // Last page can refuse to turn without emitting a relocation.
      advanceTimer.current = setTimeout(() => {
        if (id === token.current) stop()
      }, 2000)
    }

    async function speakOnline(index: number): Promise<void> {
      if (id !== token.current || !active.current) return
      if (index === chunks.length) { finishPage(); return }
      try {
        const played = await onlineForAccent.speak(chunks[index], rateRef.current)
        if (!played || id !== token.current) return
      } catch (error) {
        if (id !== token.current) return
        // 取不到音频(断网、接口变动)不该让朗读彻底不能用了:剩下的部分
        // 改用系统语音,并明确告诉用户发生了什么。
        setSpeakEngine('system')
        engineRef.current = 'system'
        setNotice(
          `在线朗读不可用，已改用系统语音。${error instanceof Error ? error.message : ''}`.trim()
        )
        speakWithSystem(chunks, index, id)
        return
      }
      await speakOnline(index + 1)
    }

    if (engineRef.current === 'online') void speakOnline(0)
    else speakWithSystem(chunks, 0, id)
  }

  useEffect(() => {
    if (!picking || !engine) return
    return engine.onReadPosition((text) => {
      if (!visible) return
      setPicking(false)
      speakPage(visible, text)
    })
  }, [picking, engine, visible])

  useEffect(() => {
    if (!('speechSynthesis' in window)) return
    const refresh = (): void => setVoices(window.speechSynthesis.getVoices())
    refresh()
    window.speechSynthesis.addEventListener('voiceschanged', refresh)
    return () => window.speechSynthesis.removeEventListener('voiceschanged', refresh)
  }, [])

  useEffect(() => {
    if (!active.current || !visible || visible.startCfi === currentCfi.current) return
    if (state === 'paused') { stop(); return }
    if (advanceTimer.current) clearTimeout(advanceTimer.current)
    advanceTimer.current = null
    speakPage(visible)
  }, [visible, state])

  useEffect(() => () => {
    active.current = false
    token.current++
    if (advanceTimer.current) clearTimeout(advanceTimer.current)
    onlineForAccent.stop()
    if (releaseSpeech.current?.()) window.speechSynthesis?.cancel()
  }, [])

  function toggle(): void {
    if (state === 'playing') {
      onlineForAccent.pause()
      window.speechSynthesis?.pause()
      setState('paused')
    } else if (state === 'paused') {
      onlineForAccent.resume()
      window.speechSynthesis?.resume()
      setState('playing')
    } else if (visible && 'speechSynthesis' in window) {
      speakPage(visible)
    }
  }

  function changeEngine(next: ReadAloudEngine): void {
    setSpeakEngine(next)
    engineRef.current = next
    void window.api.setSetting(ENGINE_SETTING, next).catch(() => {})
    if (state !== 'stopped') { stop(); setNotice('已切换朗读引擎，请重新开始朗读。') }
  }

  function changeAccent(next: SpeechAccent): void {
    setAccent(next)
    void window.api.setSetting(ACCENT_SETTING, next).catch(() => {})
    if (state !== 'stopped') { stop(); setNotice('已切换口音，请重新开始朗读。') }
  }

  const canPlay = Boolean(visible?.text.trim())
  return (
    <div className="read-aloud">
      <button type="button" className="button--ghost" data-testid="read-aloud-toggle" aria-expanded={open}
        disabled={Boolean(unavailableReason) && state === 'stopped'} title={unavailableReason}
        aria-pressed={state !== 'stopped'} onClick={() => setOpen((value) => !value)}>
        {state === 'playing' ? '朗读中' : state === 'paused' ? '已暂停' : '朗读'}
      </button>
      {open && <div className="read-aloud__panel" data-testid="read-aloud-panel">
        <div className="read-aloud__heading">
          语音朗读 <span>{speakEngine === 'online' ? '在线语音 · 连续翻页' : '系统语音 · 连续翻页'}</span>
        </div>
        <div className="read-aloud__actions">
          <button type="button" className="button--primary" data-testid="read-aloud-play"
            disabled={!canPlay || !('speechSynthesis' in window)} onClick={toggle}>
            {state === 'playing' ? '暂停' : state === 'paused' ? '继续' : '开始朗读'}
          </button>
          <button type="button" className="button--secondary" data-testid="read-aloud-stop" disabled={state === 'stopped'} onClick={stop}>停止</button>
        </div>
        <button type="button" className="button--secondary" data-testid="read-aloud-pick"
          disabled={!canPlay || !visible || visible.approximate || !engine || !('speechSynthesis' in window)}
          aria-pressed={picking}
          onClick={() => { if (picking) setPicking(false); else { stop(); onPickPosition?.(); setPicking(true); setNotice('请点击当前页要开始朗读的文字。') } }}>
          {picking ? '取消点选' : '点选正文起点'}
        </button>
        <label>引擎 <select aria-label="朗读引擎" data-testid="read-aloud-engine" value={speakEngine}
          onChange={(event) => changeEngine(event.target.value === 'system' ? 'system' : 'online')}>
          <option value="online">在线语音</option>
          <option value="system">系统语音</option>
        </select></label>
        <label>口音 <select aria-label="朗读口音" data-testid="read-aloud-accent" value={accent}
          onChange={(event) => changeAccent(event.target.value === 'uk' ? 'uk' : 'us')}>
          <option value="us">美音</option>
          <option value="uk">英音</option>
        </select></label>
        <label>语速 <select aria-label="朗读语速" value={rate} onChange={(event) => setRate(Number(event.target.value))}>
          <option value="0.75">0.75×</option><option value="1">1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="2">2×</option>
        </select></label>
        {speakEngine === 'system' && <label>声音 <select aria-label="朗读声音" value={voiceUri} onChange={(event) => setVoiceUri(event.target.value)}>
          <option value="">系统默认</option>
          {voices.map((voice) => <option key={voice.voiceURI} value={voice.voiceURI}>{voice.name} · {voice.lang}</option>)}
        </select></label>}
        {notice && <p role="status" className="read-aloud__notice">{notice}</p>}
      </div>}
    </div>
  )
}
