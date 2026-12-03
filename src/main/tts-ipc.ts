import { ipcMain } from 'electron'
import { synthesizeSpeech, type TtsAccent } from './tts'

/**
 * 朗读音频的 IPC 通道。
 *
 * 只收"要读的文字"和口音,别的什么都不接受:音频由主进程去取,渲染层拿不到
 * 任何可被引导的地址——这和模型密钥那条链路是同一个道理,一个被攻破的渲染层
 * 不该能拿着主进程的网络能力去打任意 URL。
 *
 * 返回的是 ArrayBuffer,渲染层自己转 Blob 播放;不在主进程里播,是因为
 * 播放要和页面翻页、暂停、语速同步,那是界面的事。
 */

/** 单段上限:渲染层按 180 字符切段送来,这里留一点余量兜住异常输入。 */
const MAX_TEXT_CHARS = 500

export interface TtsSpeakInput {
  text: string
  accent?: TtsAccent
}

export function registerTtsIpc(): void {
  ipcMain.handle(
    'tts:speak',
    async (_event, input: TtsSpeakInput): Promise<{ mime: string; data: ArrayBuffer; source: string }> => {
      if (!input || typeof input !== 'object') throw new Error('朗读参数无效')
      const { text } = input
      if (typeof text !== 'string' || text.trim().length === 0) throw new Error('没有可朗读的文字')
      if (Array.from(text).length > MAX_TEXT_CHARS) throw new Error('这段文字太长了,请分段朗读')
      const accent: TtsAccent = input.accent === 'uk' ? 'uk' : 'us'
      const audio = await synthesizeSpeech(text, accent)
      return { mime: audio.mime, data: audio.data, source: audio.source }
    }
  )
}
