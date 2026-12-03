import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

process.env.READER_USER_DATA = mkdtempSync(join(tmpdir(), 'reader-tts-'))

import { __clearTtsCacheForTests, synthesizeSpeech } from '../../src/main/tts'

/** 足够长的假 mp3,过得了"小于 512 字节当空音频"那道检查。 */
function audioResponse(bytes = 4000): Response {
  return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'audio/mpeg' } })
}

function fakeFetch(): ReturnType<typeof vi.fn> {
  return vi.fn(async () => audioResponse())
}

beforeEach(() => {
  __clearTtsCacheForTests()
})

describe('朗读音频从哪来', () => {
  it('一个单词走有道真人录音,美音和英音用不同参数', async () => {
    const fetchImpl = fakeFetch()
    await synthesizeSpeech('ephemeral', 'us', { fetchImpl: fetchImpl as unknown as typeof fetch })
    const us = (fetchImpl.mock.calls[0] as unknown as [string])[0]
    expect(us).toContain('dict.youdao.com/dictvoice')
    expect(us).toContain('type=2')

    __clearTtsCacheForTests()
    await synthesizeSpeech('ephemeral', 'uk', { fetchImpl: fetchImpl as unknown as typeof fetch })
    const uk = (fetchImpl.mock.calls[1] as unknown as [string])[0]
    expect(uk).toContain('type=1')
  })

  it('整句不走词典接口,走合成音,并把文字编码进查询串', async () => {
    const fetchImpl = fakeFetch()
    const audio = await synthesizeSpeech('It was the best of times.', 'us', {
      fetchImpl: fetchImpl as unknown as typeof fetch
    })
    const [url] = fetchImpl.mock.calls[0] as unknown as [string]
    expect(url).toContain('translate.google.com/translate_tts')
    expect(url).toContain('tl=en')
    expect(url).toContain(encodeURIComponent('It was the best of times.').slice(0, 10))
    expect(audio.source).toBe('google')
    expect(audio.mime).toBe('audio/mpeg')
  })

  it('超长的一段会被截到接口能接受的长度', async () => {
    const fetchImpl = fakeFetch()
    await synthesizeSpeech('word '.repeat(200), 'us', { fetchImpl: fetchImpl as unknown as typeof fetch })
    const [url] = fetchImpl.mock.calls[0] as unknown as [string]
    const q = new URL(url).searchParams.get('q') ?? ''
    expect(Array.from(q).length).toBeLessThanOrEqual(190)
  })

  it('同一段文字第二次朗读直接命中缓存,不再联网', async () => {
    const fetchImpl = fakeFetch()
    await synthesizeSpeech('cached words here', 'us', { fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const again = await synthesizeSpeech('cached words here', 'us', {
      fetchImpl: fetchImpl as unknown as typeof fetch
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(again.data.byteLength).toBeGreaterThan(0)
  })

  it('单词的真人录音取不到时退回合成音,而不是让朗读失败', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('nope', { status: 500 }))
      .mockResolvedValueOnce(audioResponse())
    const audio = await synthesizeSpeech('ephemeral', 'us', {
      fetchImpl: fetchImpl as unknown as typeof fetch
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect((fetchImpl.mock.calls[1] as unknown as [string])[0]).toContain('translate.google.com')
    expect(audio.source).toBe('google')
  })

  it('返回的不是音频(错误页)时当失败处理,不把网页当声音放', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":1}', { headers: { 'content-type': 'application/json' } }))
    await expect(
      synthesizeSpeech('ephemeral', 'us', { fetchImpl: fetchImpl as unknown as typeof fetch })
    ).rejects.toThrow(/没有返回音频/)
  })

  it('空文字当场拒绝,不发请求', async () => {
    const fetchImpl = fakeFetch()
    await expect(
      synthesizeSpeech('   ', 'us', { fetchImpl: fetchImpl as unknown as typeof fetch })
    ).rejects.toThrow(/没有可朗读的文字/)
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
