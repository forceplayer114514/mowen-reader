import { app } from 'electron'
import type { Db } from '../db'
import { getSetting } from '../db/settings'
import {
  llmRequestHeaders,
  resolveProvider,
  type LlmProviderPreset
} from '../../shared/llm-providers'
import { opencodeSessionId } from './session-id'

/**
 * 这次请求该按哪个服务发、额外带什么头。
 *
 * 抽成独立模块是为了让所有走模型的地方都用同一份判断:对话(src/main/ipc.ts)和
 * 整本书的段落翻译(src/main/book-translation-ipc.ts)是两条独立的链路,但发往的是
 * 同一个接口、同一个套餐。少给一处补请求头,那一天就会变成"对话好使、翻译被拒"这种
 * 只在一半场景里出现的怪现象。
 *
 * 这里不碰密钥:密钥由调用方在地址绑定校验通过之后自己取。
 */
export interface LlmRequestContext {
  provider: LlmProviderPreset
  headers: Record<string, string>
}

/**
 * 版本号只用来在 UA 里报个名号,取不到也不该影响请求。
 * 单元测试里的 electron 替身没有 app 对象,这里兜一下。
 */
export function resolveAppVersion(): string {
  try {
    return app.getVersion()
  } catch {
    return '0.0.0'
  }
}

/**
 * @param scope 会话范围。同一个对话必须一直用同一个值,服务端才能把这几轮认成
 *   同一个对话去复用提示词缓存(见 session-id.ts)。
 */
export function llmRequestContext(
  db: Db,
  scope: string,
  appVersion: string = resolveAppVersion()
): LlmRequestContext {
  const provider = resolveProvider(getSetting(db, 'llmProvider'))
  const sessionId = provider.sessionHeader ? opencodeSessionId(scope) : null
  return { provider, headers: llmRequestHeaders(provider, { sessionId, appVersion }) }
}
