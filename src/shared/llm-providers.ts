/**
 * 模型服务的预设。
 *
 * 墨问本来就是"任何 OpenAI 兼容接口都能接",大多数服务确实只要填一个基址,
 * 但有几家在同一个 chat/completions 之外还有差别:模型清单不在基址下面、
 * 每个会话必须带一个自己的请求头、用量另有接口。这些差别不该让用户自己去猜,
 * 也不该在设置页和主进程里各写一份——写在一个两边都能 import 的模块里,
 * "设置页显示什么"和"请求实际怎么发"就永远是同一份事实,不会各自漂移。
 *
 * 这个文件不碰 node 的任何东西:渲染层要直接用它的常量和纯函数。
 */

export type LlmProviderId = 'custom' | 'opencode-go'

export interface LlmProviderPreset {
  id: LlmProviderId
  /** 设置页下拉里显示的名字。 */
  label: string
  /** 填进"接口地址"的那个 OpenAI 兼容基址。 */
  endpoint: string
  /**
   * 模型清单的绝对地址。null 表示"在 endpoint 后面接 /models"——
   * 这是 OpenAI 兼容服务最常见的样子,只有不合这个规律的才单独写地址。
   */
  modelsUrl: string | null
  /** 用量查询地址。null 表示这个服务没有可查的额度。 */
  usageUrl: string | null
  /**
   * 每个会话必须带上的请求头名(值由会话 id 填)。null 表示不需要。
   * OpenCode Go 用它把同一个会话的请求路由到同一处并复用提示词缓存,
   * 文档里明确写了"Go 要求这样做"。
   */
  sessionHeader: string | null
  /**
   * 请求时是否用自己的 User-Agent 报名号。Go 的文档要求客户端别用
   * SDK 或 HTTP 库的通用 UA,所以只有这类服务才改写 UA;自定义服务保持
   * 运行时默认值,免得把用户自己那头按 UA 分流的规则搞乱。
   */
  identifiesAsClient: boolean
  /** 该服务上能直接对话的模型 id。联网取不到清单时当候选用,也用来做下拉。 */
  models: readonly string[]
  /** 设置页上的一句话说明。 */
  summary: string
  /** 去哪儿拿密钥 / 看文档。 */
  docsUrl: string
}

/**
 * OpenCode Go 套餐。按官方文档:
 * - 基址 https://opencode.ai/inference/go,OpenAI Chat Completions 的路径是
 *   /openai/v1/chat/completions,所以"接口地址"填到 /openai/v1 为止,
 *   客户端自己接 /chat/completions 正好接上。
 * - 模型清单不在这个基址下面,而是 https://opencode.ai/inference/go/v1/models,
 *   而且不带密钥也能取到公开目录——设置页第一次"获取模型"之前就能有候选。
 * - 每个会话要带 x-opencode-session;它是"稳定会话 id",同一本书的同一次
 *   对话要一直是同一个值,否则提示词缓存失效,等于每轮都全额计费。
 *
 * 模型清单是 2026-12 从上面那个地址取下来的 chat 类型全量(Go 覆盖其中 27 个),
 * 顺序按实测体验排,常用的排在前面。真正可用与否仍以联网取回的为准。
 */
export const OPENCODE_GO_PROVIDER: LlmProviderPreset = {
  id: 'opencode-go',
  label: 'OpenCode Go 套餐',
  endpoint: 'https://opencode.ai/inference/go/openai/v1',
  modelsUrl: 'https://opencode.ai/inference/go/v1/models',
  usageUrl: 'https://opencode.ai/inference/go/v1/usage',
  sessionHeader: 'x-opencode-session',
  identifiesAsClient: true,
  models: [
    'kimi-k3',
    'glm-5.3',
    'deepseek-v4.1-flash',
    'qwen3.8-flash',
    'minimax-m3',
    'hy4-flash',
    'longcat-2.5',
    'step-5',
    'claude-haiku-5-5',
    'gpt-6-luna',
    'gpt-5.6-luna',
    'grok-4.7',
    'gemini-4-argon',
    'qwen4-max',
    'kimi-k3.1-pro',
    'deepseek-v4-pro',
    'glm-5.3-flash',
    'hy4',
    'hy4-preview',
    'hy3',
    'mimo-v2.6-pro',
    'mimo-v2.6-flash',
    'minimax-m3.1-flash',
    'qwen3.8-max',
    'qwen3.7-plus',
    'muse-spark-1.3-contributor',
    'muse-spark-1.2-contributor',
    'beam-contributor',
    'iceman-contributor-free'
  ],
  summary: '包月套餐,一个密钥按套餐额度调用上面这些模型;额度按 5 小时 / 每周 / 每月三段计算。',
  docsUrl: 'https://opencode.ai/console/go'
}

/** 兜底:用户自己有一台 OpenAI 兼容服务(官方 API、本地 Ollama、自建网关)。 */
export const CUSTOM_PROVIDER: LlmProviderPreset = {
  id: 'custom',
  label: '自定义(OpenAI 兼容)',
  endpoint: '',
  modelsUrl: null,
  usageUrl: null,
  sessionHeader: null,
  identifiesAsClient: false,
  models: [],
  summary: '任何兼容 OpenAI chat/completions 的服务都可以,接口地址填到 /v1 为止。',
  docsUrl: ''
}

export const LLM_PROVIDERS: readonly LlmProviderPreset[] = [CUSTOM_PROVIDER, OPENCODE_GO_PROVIDER]

/**
 * 把设置里存的 provider 字符串解析成预设。
 *
 * 认不出来的一律按"自定义"处理,而不是报错:老版本没有这个设置项,
 * 存下来的就是 null;用户手改坏了,也不该让整条对话链路直接罢工——
 * 自定义那套行为就是墨问原来的行为,退回去最多是少了额外请求头。
 */
export function resolveProvider(id: string | null | undefined): LlmProviderPreset {
  const found = LLM_PROVIDERS.find((provider) => provider.id === id)
  return found ?? CUSTOM_PROVIDER
}

/** 某个地址是不是某个预设自带的基址(设置页据此决定改预设时要不要覆盖输入框)。 */
export function isPresetEndpoint(endpoint: string): boolean {
  const trimmed = endpoint.trim()
  return LLM_PROVIDERS.some((provider) => provider.endpoint !== '' && provider.endpoint === trimmed)
}

/**
 * 组装这次请求要额外带的头。
 *
 * 只把预设自己声明的头放进去,不做任何"猜":自定义服务返回空对象,
 * 请求头和加这个功能之前一模一样。Authorization 不在这里——它由 client
 * 自己按密钥拼,放在这里的头永远盖不掉它。
 */
export function llmRequestHeaders(
  provider: LlmProviderPreset,
  options: { sessionId?: string | null; appVersion?: string | null } = {}
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (provider.identifiesAsClient) {
    headers['User-Agent'] = `mowen-reader/${options.appVersion || '0.0.0'}`
  }
  if (provider.sessionHeader && options.sessionId) {
    headers[provider.sessionHeader] = options.sessionId
  }
  return headers
}

/** 一次用量额度:`percent` 是已用百分比,`resetsAt` 是下次重置的 ISO 时间。 */
export interface LlmUsageMeter {
  status: string
  percent: number
  resetsAt: string | null
}

/** 用量快照。三段对应套餐文档里的滚动 5 小时 / 每周 / 每月;缺哪段就是 null。 */
export interface LlmUsage {
  rolling: LlmUsageMeter | null
  weekly: LlmUsageMeter | null
  monthly: LlmUsageMeter | null
}

const USAGE_METERS = ['rolling', 'weekly', 'monthly'] as const

/**
 * 校验并规整用量接口的响应。
 *
 * 返回值里的字段全都是服务端给的,渲染层要直接显示,所以先把形状钉死:
 * percent 必须是 0~100 的数,status 只留短字符串,resetsAt 只留能被 Date 解析的
 * 字符串。多出来的字段一个都不往下传。
 */
export function parseLlmUsage(payload: unknown): LlmUsage {
  const meters = (payload as { usage?: unknown } | null)?.usage
  const pick = (name: (typeof USAGE_METERS)[number]): LlmUsageMeter | null => {
    const raw = (meters as Record<string, unknown> | undefined)?.[name]
    if (!raw || typeof raw !== 'object') return null
    const { status, percent, resetsAt } = raw as { status?: unknown; percent?: unknown; resetsAt?: unknown }
    const used = typeof percent === 'number' && Number.isFinite(percent)
      ? Math.min(100, Math.max(0, Math.round(percent)))
      : 0
    const reset = typeof resetsAt === 'string' && !Number.isNaN(Date.parse(resetsAt)) ? resetsAt : null
    return {
      status: typeof status === 'string' ? status.slice(0, 40) : 'unknown',
      percent: used,
      resetsAt: reset
    }
  }
  return { rolling: pick('rolling'), weekly: pick('weekly'), monthly: pick('monthly') }
}
