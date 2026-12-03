import { describe, expect, it } from 'vitest'
import { opencodeSessionId, opencodeSessionScope } from '../../src/main/llm/session-id'

describe('OpenCode 会话号', () => {
  it('同一个 scope 永远算出同一个号——换一次启动、换一台机器都一样', () => {
    const first = opencodeSessionId(opencodeSessionScope('conversation-1'))
    const second = opencodeSessionId(opencodeSessionScope('conversation-1'))
    expect(first).toBe(second)
    // 提示词缓存靠的就是这个稳定性,所以直接把形状也钉住。
    expect(first).toMatch(/^ses_[0-9a-f]{32}$/)
  })

  it('不同对话算出不同的号', () => {
    const a = opencodeSessionId(opencodeSessionScope('conversation-a'))
    const b = opencodeSessionId(opencodeSessionScope('conversation-b'))
    expect(a).not.toBe(b)
  })

  it('不属于任何对话的请求每次一个新号,免得互相顶掉对方的缓存', () => {
    expect(opencodeSessionScope(null)).not.toBe(opencodeSessionScope(null))
    expect(opencodeSessionScope(undefined).startsWith('one-off:')).toBe(true)
  })

  it('原始对话 id 不会原样进入这个头', () => {
    const scope = opencodeSessionScope('conversation-1')
    expect(scope).toContain('conversation-1')
    expect(opencodeSessionId(scope)).not.toContain('conversation-1')
  })
})
