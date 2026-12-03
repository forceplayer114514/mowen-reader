import { describe, expect, it } from 'vitest'
import {
  CUSTOM_PROVIDER,
  LLM_PROVIDERS,
  OPENCODE_GO_PROVIDER,
  isPresetEndpoint,
  llmRequestHeaders,
  parseLlmUsage,
  resolveProvider
} from '../../src/shared/llm-providers'

describe('模型服务预设', () => {
  it('OpenCode Go 的地址、清单和用量接口都按官方文档写死', () => {
    expect(OPENCODE_GO_PROVIDER.endpoint).toBe('https://opencode.ai/inference/go/openai/v1')
    // 清单不在聊天基址下面,单独记了一个地址——拼错这一条,设置页的“获取模型”就 404。
    expect(OPENCODE_GO_PROVIDER.modelsUrl).toBe('https://opencode.ai/inference/go/v1/models')
    expect(OPENCODE_GO_PROVIDER.usageUrl).toBe('https://opencode.ai/inference/go/v1/usage')
    expect(OPENCODE_GO_PROVIDER.sessionHeader).toBe('x-opencode-session')
    expect(OPENCODE_GO_PROVIDER.identifiesAsClient).toBe(true)
  })

  it('Go 的候选模型列表非空且不重复', () => {
    const models = OPENCODE_GO_PROVIDER.models
    expect(models.length).toBeGreaterThan(10)
    expect(new Set(models).size).toBe(models.length)
    for (const model of models) expect(model.trim()).toBe(model)
  })

  it('认不出来的 provider 一律退回自定义,不抛错', () => {
    expect(resolveProvider(null).id).toBe(CUSTOM_PROVIDER.id)
    expect(resolveProvider('').id).toBe(CUSTOM_PROVIDER.id)
    expect(resolveProvider('openai').id).toBe(CUSTOM_PROVIDER.id)
    expect(resolveProvider('opencode-go').id).toBe(OPENCODE_GO_PROVIDER.id)
  })

  it('自定义服务的请求头和加这个功能之前一样——一个都不多', () => {
    expect(llmRequestHeaders(CUSTOM_PROVIDER, { sessionId: 'ses_x', appVersion: '1.0.0' })).toEqual({})
  })

  it('Go 的请求头带上稳定的会话 id,并用墨问自己的 UA 报名号', () => {
    const headers = llmRequestHeaders(OPENCODE_GO_PROVIDER, {
      sessionId: 'ses_abc',
      appVersion: '0.7.2'
    })
    expect(headers).toEqual({ 'x-opencode-session': 'ses_abc', 'User-Agent': 'mowen-reader/0.7.2' })
  })

  it('没有会话 id 时不发这个头,而不是发一个空值', () => {
    const headers = llmRequestHeaders(OPENCODE_GO_PROVIDER, { sessionId: null, appVersion: '1' })
    expect(headers['x-opencode-session']).toBeUndefined()
  })

  it('地址等于某个预设自带的基址时才认得出', () => {
    expect(isPresetEndpoint(OPENCODE_GO_PROVIDER.endpoint)).toBe(true)
    expect(isPresetEndpoint(` ${OPENCODE_GO_PROVIDER.endpoint} `)).toBe(true)
    expect(isPresetEndpoint('https://api.openai.com/v1')).toBe(false)
    // 空地址是自定义服务的默认值,不能因为“空等于空”就把随便什么空串认成预设。
    expect(isPresetEndpoint('')).toBe(false)
  })

  it('预设表里每个 id 只出现一次', () => {
    const ids = LLM_PROVIDERS.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('用量响应', () => {
  it('把三段额度和重置时间读出来', () => {
    const usage = parseLlmUsage({
      usage: {
        rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
        weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-23T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 50, resetsAt: '2026-12-01T00:00:00.000Z' }
      }
    })
    expect(usage.rolling).toEqual({ status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' })
    expect(usage.weekly?.status).toBe('rate-limited')
    expect(usage.monthly?.percent).toBe(50)
  })

  it('缺哪段就是 null,缺整个 usage 也不抛错', () => {
    expect(parseLlmUsage({ usage: { rolling: { status: 'ok', percent: 1 } } })).toEqual({
      rolling: { status: 'ok', percent: 1, resetsAt: null },
      weekly: null,
      monthly: null
    })
    expect(parseLlmUsage({})).toEqual({ rolling: null, weekly: null, monthly: null })
    expect(parseLlmUsage(null)).toEqual({ rolling: null, weekly: null, monthly: null })
  })

  it('百分比被夹在 0~100 并取整,不认识的时间当没有', () => {
    const usage = parseLlmUsage({
      usage: { rolling: { status: 'ok', percent: 140.4, resetsAt: '不是时间' } }
    })
    expect(usage.rolling).toEqual({ status: 'ok', percent: 100, resetsAt: null })
    expect(parseLlmUsage({ usage: { rolling: { percent: -3 } } }).rolling).toEqual({
      status: 'unknown',
      percent: 0,
      resetsAt: null
    })
  })
})
