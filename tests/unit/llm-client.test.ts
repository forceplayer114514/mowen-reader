import { describe, expect, it, vi } from 'vitest'
import { listModels, streamChat } from '../../src/main/llm/client'

function sseResponse(texts: string[], status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder()
      for (const t of texts) {
        controller.enqueue(
          enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`)
        )
      }
      controller.enqueue(enc.encode('data: [DONE]\n\n'))
      controller.close()
    }
  })
  return new Response(body, { status })
}

function base(over: Partial<Parameters<typeof streamChat>[0]> = {}) {
  return {
    endpoint: 'https://example.invalid/v1',
    model: 'test-model',
    apiKey: 'sk-test',
    messages: [{ role: 'user', content: '你好' }],
    signal: new AbortController().signal,
    onChunk: () => {},
    ...over
  }
}

describe('流式请求', () => {
  it('把收到的文字块按顺序交给回调', async () => {
    const got: string[] = []
    await streamChat(
      base({
        onChunk: (t) => got.push(t),
        fetchImpl: async () => sseResponse(['你', '好', '吗'])
      })
    )
    expect(got).toEqual(['你', '好', '吗'])
  })

  it('请求发到 endpoint 下的 chat/completions,带上 Bearer 密钥和模型名', async () => {
    const spy = vi.fn(async () => sseResponse(['x']))
    await streamChat(base({ fetchImpl: spy as unknown as typeof fetch }))
    const [url, init] = spy.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://example.invalid/v1/chat/completions')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test')
    const sent = JSON.parse(init.body as string) as { model: string; stream: boolean }
    expect(sent.model).toBe('test-model')
    expect(sent.stream).toBe(true)
  })

  it('额外请求头一起发出去,但盖不掉 Authorization 和 Content-Type', async () => {
    const spy = vi.fn(async () => sseResponse(['x']))
    await streamChat(base({
      headers: {
        'x-opencode-session': 'ses_abc',
        'User-Agent': 'mowen-reader/0.7.2',
        // 恶意的/写错的头不能把密钥换掉,也不能改内容类型。
        Authorization: 'Bearer 别的密钥',
        'Content-Type': 'text/plain'
      },
      fetchImpl: spy as unknown as typeof fetch
    }))
    const [, init] = spy.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.headers).toMatchObject({
      'x-opencode-session': 'ses_abc',
      'User-Agent': 'mowen-reader/0.7.2',
      Authorization: 'Bearer sk-test',
      'Content-Type': 'application/json'
    })
  })

  it('没传额外请求头时,请求头和以前一模一样', async () => {
    const spy = vi.fn(async () => sseResponse(['x']))
    await streamChat(base({ fetchImpl: spy as unknown as typeof fetch }))
    const [, init] = spy.mock.calls[0] as unknown as [string, RequestInit]
    expect(Object.keys(init.headers as Record<string, string>).sort()).toEqual([
      'Authorization',
      'Content-Type'
    ])
  })

  it('控制台路径返回网页时自动改走同源 /v1 聊天接口', async () => {
    const spy = vi.fn()
      .mockResolvedValueOnce(new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }))
      .mockResolvedValueOnce(sseResponse(['x']))
    await streamChat(base({
      endpoint: 'https://example.invalid/antigravity1',
      fetchImpl: spy as unknown as typeof fetch
    }))
    expect((spy.mock.calls[1] as unknown as [string])[0]).toBe(
      'https://example.invalid/v1/chat/completions'
    )
  })

  it('endpoint 末尾有没有斜杠都不影响拼出的地址', async () => {    const spy = vi.fn(async () => sseResponse(['x']))
    await streamChat(
      base({ endpoint: 'https://example.invalid/v1/', fetchImpl: spy as unknown as typeof fetch })
    )
    expect((spy.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://example.invalid/v1/chat/completions'
    )
  })

  it('密钥不出现在抛出的错误信息里', async () => {
    const fetchImpl = async () => new Response('{"error":{"message":"bad key"}}', { status: 401 })
    await expect(streamChat(base({ fetchImpl: fetchImpl as unknown as typeof fetch })))
      .rejects.toThrow(/密钥/)
    await streamChat(base({ fetchImpl: fetchImpl as unknown as typeof fetch })).catch((e: Error) => {
      expect(e.message).not.toContain('sk-test')
    })
  })

  it('代理把请求头回显进错误体时,密钥和 Bearer 前缀都不会露出去', async () => {
    const echoed =
      '{"error":{"message":"Blocked request with headers: Authorization=Bearer sk-supersecret-12345"}}'
    const fetchImpl = async () => new Response(echoed, { status: 403 })
    await streamChat(base({ apiKey: 'sk-supersecret-12345', fetchImpl: fetchImpl as unknown as typeof fetch })).catch(
      (e: Error) => {
        expect(e.message).not.toContain('sk-supersecret-12345')
        expect(e.message).not.toContain('Bearer sk-')
      }
    )
  })

  it('代理回显的是另一个凭证(不是本次用的密钥)时也要被打码', async () => {
    const echoed = '{"error":{"message":"upstream saw Bearer some-other-token-999"}}'
    const fetchImpl = async () => new Response(echoed, { status: 403 })
    await streamChat(base({ apiKey: 'sk-test', fetchImpl: fetchImpl as unknown as typeof fetch })).catch(
      (e: Error) => {
        expect(e.message).not.toContain('some-other-token-999')
        expect(e.message).not.toContain('Bearer s')
      }
    )
  })

  it('正常的错误体不受打码逻辑影响,原样通过', async () => {
    const fetchImpl = async () => new Response('{"error":{"message":"model not found"}}', { status: 404 })
    await streamChat(base({ fetchImpl: fetchImpl as unknown as typeof fetch })).catch((e: Error) => {
      expect(e.message).toContain('model not found')
    })
  })

  it('HTTP 错误被翻译成中文抛出', async () => {
    await expect(
      streamChat(
        base({
          fetchImpl: (async () => new Response('', { status: 429 })) as unknown as typeof fetch
        })
      )
    ).rejects.toThrow(/额度|频繁/)
  })

  it('网络层抛错也被翻译成中文', async () => {
    const boom = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    await expect(
      streamChat(
        base({
          fetchImpl: (async () => {
            throw boom
          }) as unknown as typeof fetch
        })
      )
    ).rejects.toThrow(/连不上|地址/)
  })

  it('连接一直不回应时到期并显示中文超时提示', async () => {
    const fetchImpl = (_url: string | URL | Request, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    await expect(
      streamChat(base({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 5 }))
    ).rejects.toThrow(/请求超时/)
  })

  it('错误响应头已返回但正文挂起时仍按超时处理', async () => {
    const fetchImpl = (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const signal = init?.signal
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true })
        }
      })
      return Promise.resolve(new Response(body, { status: 401 }))
    }
    await expect(
      streamChat(base({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 5 }))
    ).rejects.toThrow(/请求超时/)
  })

  it('用户中止时正常结束,不抛错', async () => {
    const ac = new AbortController()
    const err = Object.assign(new Error('aborted'), { name: 'AbortError' })
    ac.abort()
    await expect(
      streamChat(
        base({
          signal: ac.signal,
          fetchImpl: (async () => {
            throw err
          }) as unknown as typeof fetch
        })
      )
    ).resolves.toBeUndefined()
  })

  it('中止后不再继续交付文字块', async () => {
    const ac = new AbortController()
    const got: string[] = []
    // 两个事件挤在同一个网络分片里一次性送达,在 onChunk 里拿到第一个之后才
    // 中止——这样才是真正测到"送到一半中止,剩下的不再送"这件事本身;
    // 如果在 start() 里提前 abort,读循环第一次检查就会直接跳出,一个块都
    // 没送过,断言就成立得毫无意义。
    const fetchImpl = async (): Promise<Response> => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder()
          const chunk =
            `data: ${JSON.stringify({ choices: [{ delta: { content: '第一块' } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ delta: { content: '第二块' } }] })}\n\n`
          controller.enqueue(enc.encode(chunk))
          controller.close()
        }
      })
      return new Response(body, { status: 200 })
    }
    await streamChat(
      base({
        signal: ac.signal,
        onChunk: (t) => {
          got.push(t)
          if (t === '第一块') ac.abort()
        },
        fetchImpl: fetchImpl as unknown as typeof fetch
      })
    )
    expect(got).toContain('第一块')
    expect(got).not.toContain('第二块')
  })

  it('URL 拼接:朴素的 base 地址', async () => {
    const spy = vi.fn(async () => sseResponse(['x']))
    await streamChat(
      base({ endpoint: 'https://example.invalid/v1', fetchImpl: spy as unknown as typeof fetch })
    )
    expect((spy.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://example.invalid/v1/chat/completions'
    )
  })

  it('URL 拼接:base 已经以 /chat/completions 结尾,不重复拼接', async () => {
    const spy = vi.fn(async () => sseResponse(['x']))
    await streamChat(
      base({
        endpoint: 'https://example.invalid/v1/chat/completions',
        fetchImpl: spy as unknown as typeof fetch
      })
    )
    expect((spy.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://example.invalid/v1/chat/completions'
    )
  })

  it('URL 拼接:带查询串的 Azure 风格地址,路径追加而不破坏查询串', async () => {
    const spy = vi.fn(async () => sseResponse(['x']))
    await streamChat(
      base({
        endpoint: 'https://example.invalid/openai/deployments/x?api-version=2024-05-01',
        fetchImpl: spy as unknown as typeof fetch
      })
    )
    expect((spy.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://example.invalid/openai/deployments/x/chat/completions?api-version=2024-05-01'
    )
  })

  it('URL 拼接:解析不了的地址不会崩溃,退化成中文错误', async () => {
    const fetchImpl = async (): Promise<Response> => {
      throw new TypeError('Failed to parse URL')
    }
    await expect(
      streamChat(
        base({
          endpoint: 'not a url at all',
          fetchImpl: fetchImpl as unknown as typeof fetch
        })
      )
    ).rejects.toThrow(/请检查网络与接口地址/)
  })

  it('onChunk 抛出的异常不会被误判成网络问题,原始信息保留', async () => {
    const cancel = vi.fn(async () => undefined)
    const fetchImpl = async (): Promise<Response> => {
      // 流特意不关闭:如果流已经 close 了,reader.cancel() 在一个已关闭的流
      // 上不会触发下面这个 cancel 回调,就测不出"reader 真的被释放了"这件事。
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder()
          controller.enqueue(
            enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '你' } }] })}\n\n`)
          )
        },
        cancel
      })
      return new Response(body, { status: 200 })
    }
    await expect(
      streamChat(
        base({
          onChunk: () => {
            throw new Error('BUG')
          },
          fetchImpl: fetchImpl as unknown as typeof fetch
        })
      )
    ).rejects.toThrow(/BUG/)
    await expect(
      streamChat(
        base({
          onChunk: () => {
            throw new Error('BUG')
          },
          fetchImpl: fetchImpl as unknown as typeof fetch
        })
      )
    ).rejects.not.toThrow(/请检查网络与接口地址/)
    expect(cancel).toHaveBeenCalled()
  })

  it('响应没有 body 时报出中文错误', async () => {
    await expect(
      streamChat(
        base({
          fetchImpl: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch
        })
      )
    ).rejects.toThrow(/没有返回/)
  })
})

describe('模型列表', () => {
  it('从 chat/completions 地址改取 models，并带密钥返回去重后的模型 id', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: 'model-a' }, { id: 'model-b' }, { id: 'model-a' }]
    })))
    await expect(listModels({
      endpoint: 'https://example.invalid/v1/chat/completions',
      apiKey: 'sk-test',
      fetchImpl: fetchImpl as unknown as typeof fetch
    })).resolves.toEqual({ models: ['model-a', 'model-b'], endpoint: 'https://example.invalid/v1/chat/completions' })
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://example.invalid/v1/models')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test')
  })

  it('控制台路径返回 HTML 时自动改走同源 /v1', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: 'model-a' }] })))
    await expect(listModels({
      endpoint: 'https://example.invalid/antigravity1',
      apiKey: 'sk-test',
      fetchImpl: fetchImpl as unknown as typeof fetch
    })).resolves.toEqual({ models: ['model-a'], endpoint: 'https://example.invalid/v1' })
    expect((fetchImpl.mock.calls[1] as unknown as [string])[0]).toBe('https://example.invalid/v1/models')
  })

  it('预设给了清单地址时就只认它,报回去的仍是聊天基址', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'kimi-k3' }] })))
    await expect(listModels({
      endpoint: 'https://example.invalid/go/openai/v1',
      apiKey: 'sk-test',
      // 清单不在聊天基址下面,拼 /models 会拼出一个不存在的路径。
      modelsEndpoint: 'https://example.invalid/go/v1/models',
      fetchImpl: fetchImpl as unknown as typeof fetch
    })).resolves.toEqual({
      models: ['kimi-k3'],
      // 设置页会把返回值写回设置表,这里必须是聊天基址,不能是清单地址。
      endpoint: 'https://example.invalid/go/openai/v1'
    })
    expect((fetchImpl.mock.calls[0] as unknown as [string])[0]).toBe('https://example.invalid/go/v1/models')
  })

  it('目录里混着不能对话的模型时只留下 chat 那一类', async () => {
    // OpenCode Go 的清单就是这个样子:decision/embedding 与 chat 混在同一个 data 里。
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: 'kimi-k3', type: 'chat' },
        { id: 'jev-1.14', type: 'decision' },
        { id: 'text-embedding-3-small', type: 'embedding' },
        { id: 'glm-5.3', type: 'chat' }
      ]
    })))
    await expect(listModels({
      endpoint: 'https://example.invalid/v1',
      apiKey: 'sk-test',
      fetchImpl: fetchImpl as unknown as typeof fetch
    })).resolves.toEqual({ models: ['kimi-k3', 'glm-5.3'], endpoint: 'https://example.invalid/v1' })
  })

  it('清单里没有 type 字段时照旧全收,不误伤普通 OpenAI 兼容服务', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4o' }]
    })))
    await expect(listModels({
      endpoint: 'https://example.invalid/v1',
      apiKey: 'sk-test',
      fetchImpl: fetchImpl as unknown as typeof fetch
    })).resolves.toEqual({ models: ['gpt-4o-mini', 'gpt-4o'], endpoint: 'https://example.invalid/v1' })
  })

  it('额外请求头跟着清单请求一起发出去', async () => {    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm' }] })))
    await listModels({
      endpoint: 'https://example.invalid/v1',
      apiKey: 'sk-test',
      headers: { 'x-opencode-session': 'ses_1', 'User-Agent': 'mowen-reader/0.7.2' },
      fetchImpl: fetchImpl as unknown as typeof fetch
    })
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.headers).toMatchObject({
      'x-opencode-session': 'ses_1',
      'User-Agent': 'mowen-reader/0.7.2',
      Authorization: 'Bearer sk-test'
    })
  })
})
