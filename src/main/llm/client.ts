import { classifyHttpError, classifyNetworkError, redactCredentials } from './errors'
import { createSseParser } from './sse'
import { parseLlmUsage, type LlmUsage } from '../../shared/llm-providers'

export interface StreamOptions {
  endpoint: string
  model: string
  apiKey: string
  messages: { role: string; content: string }[]
  signal: AbortSignal
  onChunk: (text: string) => void
  /**
   * 服务额外要求的请求头(见 shared/llm-providers.ts 的 llmRequestHeaders)。
   * 拼在 Authorization / Content-Type 之前,所以它永远盖不掉这两项——密钥和
   * 内容类型只能由这里决定,不能让一个预设把它们换掉。
   */
  headers?: Record<string, string>
  /** 仅测试注入;缺省用全局 fetch */
  fetchImpl?: typeof fetch
  /** 仅测试缩短期限;生产请求最多等待一分钟。 */
  timeoutMs?: number
}

export interface ListModelsOptions {
  endpoint: string
  apiKey: string
  /** 服务额外要求的请求头,同 StreamOptions.headers。 */
  headers?: Record<string, string>
  /**
   * 模型清单的绝对地址。缺省在 endpoint 后面接 /models。
   * OpenCode Go 这类"清单不在基址下面"的服务靠它指出正确位置。
   */
  modelsEndpoint?: string | null
  /** 仅测试注入;缺省用全局 fetch */
  fetchImpl?: typeof fetch
  /** 仅测试缩短期限;生产请求最多等待十五秒。 */
  timeoutMs?: number
}

export interface ModelsResult {
  models: string[]
  /** 实际可用的 OpenAI 兼容基址；通常与用户填写的一致。 */
  endpoint: string
}

export interface UsageOptions {
  /** 用量接口的绝对地址,由预设给出(见 shared/llm-providers.ts 的 usageUrl)。 */
  url: string
  apiKey: string
  headers?: Record<string, string>
  /** 仅测试注入;缺省用全局 fetch */
  fetchImpl?: typeof fetch
  /** 仅测试缩短期限;生产请求最多等待十五秒。 */
  timeoutMs?: number
}

const COMPLETIONS_PATH = '/chat/completions'
const REQUEST_TIMEOUT_MS = 60_000
const MODELS_TIMEOUT_MS = 15_000

/**
 * 拼出实际请求地址。
 *
 * 优先用 URL API 解析:地址本身已经以 /chat/completions 结尾就原样使用
 * (避免重复拼接),否则只在路径部分追加,查询串和 fragment 原样保留
 * (Azure 风格的 ?api-version=... 不会被路径追加破坏)。
 * 用户填的地址可能压根不是合法 URL(比如漏填协议头),这种输入不该让程序
 * 崩掉,所以解析失败时退回原来的字符串拼接方式。
 */
function chatUrl(endpoint: string): string {
  try {
    const url = new URL(endpoint)
    if (!url.pathname.endsWith(COMPLETIONS_PATH)) {
      url.pathname = `${url.pathname.replace(/\/+$/, '')}${COMPLETIONS_PATH}`
    }
    return url.toString()
  } catch {
    const stripped = endpoint.replace(/\/+$/, '')
    if (stripped.endsWith(COMPLETIONS_PATH)) return stripped
    return `${stripped}${COMPLETIONS_PATH}`
  }
}

function modelsUrl(endpoint: string): string {
  try {
    const url = new URL(endpoint)
    if (url.pathname.endsWith(COMPLETIONS_PATH)) {
      url.pathname = `${url.pathname.slice(0, -COMPLETIONS_PATH.length)}/models`
    } else if (!url.pathname.endsWith('/models')) {
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`
    }
    return url.toString()
  } catch {
    const stripped = endpoint.replace(/\/+$/, '')
    if (stripped.endsWith(COMPLETIONS_PATH)) {
      return `${stripped.slice(0, -COMPLETIONS_PATH.length)}/models`
    }
    return stripped.endsWith('/models') ? stripped : `${stripped}/models`
  }
}

/** 用 onChunk 自己的异常把网络异常路径区分开,不让两者混在一起被误判成网络问题。 */
class CallbackError extends Error {
  constructor(public readonly cause: unknown) {
    super('回调出错')
  }
}

class HtmlModelsResponse extends Error {}

function describeUnknown(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 向 OpenAI 兼容接口发起流式请求。
 *
 * 抛出的 Error 的 message 一律已经是可读中文——界面直接显示即可,不需要
 * 再做二次翻译。密钥只在这里进入请求头,绝不会出现在任何错误信息里。
 * 用户主动中止不算失败,正常 resolve,已经收到的文字块保留。
 */
export async function streamChat(options: StreamOptions): Promise<void> {
  const doFetch = options.fetchImpl ?? fetch
  const parser = createSseParser()
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS)
  const signal = AbortSignal.any([options.signal, timeoutSignal])
  const networkMessage = (err: unknown): string =>
    timeoutSignal.aborted && !options.signal.aborted
      ? classifyNetworkError(timeoutSignal.reason)
      : classifyNetworkError(err)

  const request = (endpoint: string): Promise<Response> => doFetch(chatUrl(endpoint), {
    method: 'POST',
    headers: {
      ...options.headers,
      'Content-Type': 'application/json',
      Authorization: `Bearer ${options.apiKey}`
    },
    body: JSON.stringify({
      model: options.model,
      messages: options.messages,
      stream: true
    }),
    signal
  })

  let response: Response
  try {
    response = await request(options.endpoint)
    const fallback = rootV1Endpoint(options.endpoint)
    if (fallback && response.headers.get('content-type')?.includes('text/html')) {
      response = await request(fallback)
    }
  } catch (err) {
    const message = networkMessage(err)
    if (message === '') return // 用户中止
    throw new Error(message)
  }

  if (!response.ok) {
    let body: string
    try {
      body = await response.text()
    } catch (err) {
      const message = networkMessage(err)
      if (message === '') return
      throw new Error(message)
    }
    // classifyHttpError 传入 apiKey 后,内部已经在截断服务端说明之前打过码;
    // 这里再对拼好的完整消息整体打码一遍,是不依赖 errors.ts 内部顺序的最后
    // 一道保险——即便以后 errors.ts 的实现改了、打码和截断的顺序又被颠倒,
    // 这里仍然兜底,密钥不会漏出去。
    throw new Error(
      redactCredentials(classifyHttpError(response.status, body, options.apiKey), options.apiKey)
    )
  }

  if (!response.body) {
    throw new Error('对方没有返回任何内容')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  try {
    for (;;) {
      if (signal.aborted) break
      const { done, value } = await reader.read()
      if (done) break
      if (signal.aborted) break
      for (const text of parser.push(decoder.decode(value, { stream: true }))) {
        if (signal.aborted) break
        try {
          options.onChunk(text)
        } catch (err) {
          throw new CallbackError(err)
        }
      }
    }
  } catch (err) {
    if (err instanceof CallbackError) {
      // 回调的内容是渲染层给的,今天不会带密钥,但也一律过一遍打码——
      // 不花什么代价,却能拆掉一个以后容易被忘记补上的陷阱。
      throw new Error(
        redactCredentials(`处理时出错(不是网络问题):${describeUnknown(err.cause)}`, options.apiKey)
      )
    }
    const message = networkMessage(err)
    if (message !== '') throw new Error(message)
  } finally {
    parser.done()
    await reader.cancel().catch(() => {})
  }
  if (timeoutSignal.aborted && !options.signal.aborted) {
    throw new Error(classifyNetworkError(timeoutSignal.reason))
  }
}

async function listModelsAt(options: ListModelsOptions, endpoint: string): Promise<string[]> {
  const doFetch = options.fetchImpl ?? fetch
  const signal = AbortSignal.timeout(options.timeoutMs ?? MODELS_TIMEOUT_MS)
  const networkMessage = (error: unknown): string =>
    classifyNetworkError(signal.aborted ? signal.reason : error)
  let response: Response
  try {
    response = await doFetch(modelsUrl(endpoint), {
      headers: { ...options.headers, Authorization: `Bearer ${options.apiKey}` },
      signal
    })
  } catch (error) {
    throw new Error(networkMessage(error) || '获取模型已停止')
  }

  let body: string
  try {
    body = await response.text()
  } catch (error) {
    throw new Error(networkMessage(error) || '获取模型已停止')
  }
  if (!response.ok) {
    throw new Error(
      redactCredentials(classifyHttpError(response.status, body, options.apiKey), options.apiKey)
    )
  }

  if (response.headers.get('content-type')?.includes('text/html') && /^\s*</.test(body)) {
    throw new HtmlModelsResponse()
  }

  try {
    const parsed = JSON.parse(body) as {
      data?: { id?: unknown; type?: unknown }[]
    }
    const models = [...new Set(
      (Array.isArray(parsed.data) ? parsed.data : [])
        // 目录里可能混着不属于对话的模型:OpenCode Go 的清单就同时返回
        // decision 与 embedding 两类,选中它们去聊天只会换来一个 400。
        // 没有 type 字段的服务照旧全收(OpenAI 原生清单就是这样)。
        .filter((item) => item?.type === undefined || item?.type === 'chat')
        .map((item) => item?.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    )]
    if (models.length === 0) throw new Error()
    return models
  } catch {
    throw new Error('接口返回的模型列表格式不正确')
  }
}

/**
 * 读一次套餐用量。密钥同样只在这里进入请求头,错误信息里一律打码。
 *
 * 解析交给 parseLlmUsage(shared/llm-providers.ts):形状不对时它给出全 null,
 * 设置页显示"这个服务没有回报用量"——比抛一个看不懂的解析错误有用。
 */
export async function fetchLlmUsage(options: UsageOptions): Promise<LlmUsage> {
  const doFetch = options.fetchImpl ?? fetch
  const signal = AbortSignal.timeout(options.timeoutMs ?? MODELS_TIMEOUT_MS)
  const networkMessage = (error: unknown): string =>
    classifyNetworkError(signal.aborted ? signal.reason : error)
  let response: Response
  try {
    response = await doFetch(options.url, {
      headers: { ...options.headers, Authorization: `Bearer ${options.apiKey}` },
      signal
    })
  } catch (error) {
    throw new Error(networkMessage(error) || '查询用量已停止')
  }

  let body: string
  try {
    body = await response.text()
  } catch (error) {
    throw new Error(networkMessage(error) || '查询用量已停止')
  }
  if (!response.ok) {
    throw new Error(
      redactCredentials(classifyHttpError(response.status, body, options.apiKey), options.apiKey)
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new Error('用量接口返回的内容格式不正确')
  }
  return parseLlmUsage(parsed)
}

function rootV1Endpoint(endpoint: string): string | null {
  try {
    const url = new URL(endpoint)
    const current = url.pathname.replace(/\/+$/, '')
    if (current === '/v1') return null
    url.pathname = '/v1'
    return url.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

/** 从 OpenAI 兼容接口读取模型 id；密钥仍只存在于主进程。 */
export async function listModels(options: ListModelsOptions): Promise<ModelsResult> {
  // 预设明确给了清单地址时只认它:那条路上的地址和聊天基址不是同一个前缀
  // (OpenCode Go 就是这样),拿聊天基址再拼一次只会拼出一个不存在的路径。
  // 报回去的 endpoint 仍然是用户填的聊天基址——设置页会把返回值写回设置表,
  // 不能让一个"取模型用的地址"偷偷顶掉真正要用的聊天地址。
  if (options.modelsEndpoint) {
    return { models: await listModelsAt(options, options.modelsEndpoint), endpoint: options.endpoint }
  }
  try {
    return { models: await listModelsAt(options, options.endpoint), endpoint: options.endpoint }
  } catch (error) {
    const fallback = rootV1Endpoint(options.endpoint)
    if (!(error instanceof HtmlModelsResponse) || !fallback) throw error
    return { models: await listModelsAt(options, fallback), endpoint: fallback }
  }
}
