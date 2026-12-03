import { describe, expect, it, vi } from 'vitest'
import { createOnlineSpeech } from '../../src/renderer/reader/speech'

/** 假的音频元素:play/ended 由测试自己触发。 */
function fakeAudio() {
  const created: {
    playbackRate: number
    src: string
    play: ReturnType<typeof vi.fn>
    pause: ReturnType<typeof vi.fn>
    end: () => void
    fail: () => void
  }[] = []
  const createAudio = (url: string) => {
    const element = {
      src: url,
      playbackRate: 1,
      onended: null as (() => void) | null,
      onerror: null as (() => void) | null,
      play: vi.fn(async () => {}),
      pause: vi.fn(),
      end: () => element.onended?.(),
      fail: () => element.onerror?.()
    }
    created.push(element)
    return element
  }
  return { created, createAudio }
}

function deps(over: Partial<Parameters<typeof createOnlineSpeech>[1]> = {}) {
  const audio = fakeAudio()
  return {
    ...audio,
    deps: {
      fetchAudio: vi.fn(async () => ({ mime: 'audio/mpeg', data: new ArrayBuffer(2048) })),
      createAudio: audio.createAudio,
      createUrl: () => 'blob:fake',
      revokeUrl: vi.fn(),
      ...over
    }
  }
}

describe('在线朗读的播放器', () => {
  it('把音频放完才算这一段结束,语速写进播放器', async () => {
    const { created, deps: d } = deps()
    const player = createOnlineSpeech('us', d)
    const done = player.speak('hello', 1.5)
    await Promise.resolve()
    await Promise.resolve()
    expect(created).toHaveLength(1)
    expect(created[0].playbackRate).toBe(1.5)
    created[0].end()
    await expect(done).resolves.toBe(true)
  })

  it('被 stop() 打断时立刻返回 false,调用方据此停手', async () => {
    const { created, deps: d } = deps()
    const player = createOnlineSpeech('us', d)
    const done = player.speak('hello', 1)
    await Promise.resolve()
    await Promise.resolve()
    player.stop()
    await expect(done).resolves.toBe(false)
    expect(created[0].pause).toHaveBeenCalled()
  })

  it('暂停/继续打到正在播的那一段上', async () => {
    const { created, deps: d } = deps()
    const player = createOnlineSpeech('us', d)
    void player.speak('hello', 1)
    await Promise.resolve()
    await Promise.resolve()
    player.pause()
    player.resume()
    expect(created[0].pause).toHaveBeenCalled()
    expect(created[0].play).toHaveBeenCalledTimes(2)
  })

  it('音频放不出来时也不卡住整页——这一段当作结束', async () => {
    const { created, deps: d } = deps()
    const player = createOnlineSpeech('us', d)
    const done = player.speak('hello', 1)
    await Promise.resolve()
    await Promise.resolve()
    created[0].fail()
    await expect(done).resolves.toBe(true)
  })

  it('取音频失败要把错误抛出来,交给调用方退回系统语音', async () => {
    const { deps: d } = deps({ fetchAudio: vi.fn(async () => { throw new Error('断网') }) })
    const player = createOnlineSpeech('us', d)
    await expect(player.speak('hello', 1)).rejects.toThrow('断网')
  })

  it('口音跟着构造时的选择走', async () => {
    const fetchAudio = vi.fn(async () => ({ mime: 'audio/mpeg', data: new ArrayBuffer(8) }))
    const { deps: d } = deps({ fetchAudio })
    const player = createOnlineSpeech('uk', d)
    void player.speak('hello', 1)
    await Promise.resolve()
    await Promise.resolve()
    expect(fetchAudio).toHaveBeenCalledWith({ text: 'hello', accent: 'uk' })
  })
})
