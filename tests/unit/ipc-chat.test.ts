import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// ipc.ts 里的数据库句柄挂在模块作用域上、第一次用到时才打开,整个测试文件
// 共用同一份。import 会被提升到这行赋值之前执行,这里不需要"先于 import"——
// 数据目录是真正用到时才解析的,赶在第一次调用 handler 之前定下来就够了,
// 定下来之后不再更换。
process.env.READER_USER_DATA = mkdtempSync(join(tmpdir(), 'reader-ipc-'))

/**
 * 假的 electron:只截下 ipcMain.handle 注册的 handler,让测试能直接调用它们。
 * 必须用 vi.hoisted —— vi.mock 的工厂会被提升到所有 import 之前执行,
 * 普通的 const 那时还没初始化。
 */
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: never[]) => unknown>(),
  streamChat: vi.fn(),
  listModels: vi.fn(),
  fetchLlmUsage: vi.fn(),
  openExternal: vi.fn(async () => {})
}))

vi.mock('electron', () => ({
  webContents: { getAllWebContents: () => [] },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: never[]) => unknown): void => {
      mocks.handlers.set(channel, fn)
    }
  },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  shell: { openExternal: mocks.openExternal }
}))

vi.mock('../../src/main/llm/client', () => ({
  streamChat: (options: unknown) => mocks.streamChat(options),
  listModels: (options: unknown) => mocks.listModels(options),
  fetchLlmUsage: (options: unknown) => mocks.fetchLlmUsage(options)
}))

import { database, registerIpc } from '../../src/main/ipc'
import { insertBook } from '../../src/main/db/books'
import { __setSafeStorageForTests, clearApiKey, keyFilePath } from '../../src/main/secrets'

/** 可逆的字节反转冒充加密,和 secrets 的单元测试用的是同一个假实现。 */
const fakeSafeStorage = {
  isEncryptionAvailable: (): boolean => true,
  encryptString: (s: string): Buffer => Buffer.from(Buffer.from(s, 'utf8').reverse()),
  decryptString: (b: Buffer): string => Buffer.from(Buffer.from(b).reverse()).toString('utf8')
}

registerIpc()

it('下载网站通道忽略渲染层传入的任意地址，只打开固定 HTTPS 目标', async () => {
  await mocks.handlers.get('books:openDownloadSite')!({}, ...(['file:///etc/passwd'] as never[]))
  expect(mocks.openExternal).toHaveBeenCalledWith('https://z-library.bz/')
})

type Listener = (...args: unknown[]) => void

/** 假的 WebContents:记下发出去的事件,并能手动触发生命周期事件。 */
function fakeSender(): {
  sent: { channel: string; args: unknown[] }[]
  fire(event: string, ...args: unknown[]): void
} & Record<string, unknown> {
  const sent: { channel: string; args: unknown[] }[] = []
  const listeners = new Map<string, Set<Listener>>()
  const wrappers = new Map<Listener, Listener>()
  const bucket = (event: string): Set<Listener> => {
    let set = listeners.get(event)
    if (!set) {
      set = new Set()
      listeners.set(event, set)
    }
    return set
  }
  return {
    sent,
    isDestroyed: (): boolean => false,
    send: (channel: string, ...args: unknown[]): void => {
      sent.push({ channel, args })
    },
    on: (event: string, listener: Listener): void => {
      bucket(event).add(listener)
    },
    once: (event: string, listener: Listener): void => {
      const wrapper = (...args: unknown[]): void => {
        bucket(event).delete(wrapper)
        listener(...args)
      }
      wrappers.set(listener, wrapper)
      bucket(event).add(wrapper)
    },
    off: (event: string, listener: Listener): void => {
      const set = bucket(event)
      set.delete(listener)
      const wrapper = wrappers.get(listener)
      if (wrapper) set.delete(wrapper)
    },
    fire: (event: string, ...args: unknown[]): void => {
      for (const listener of [...bucket(event)]) listener(...args)
    }
  }
}

function call(channel: string, sender: unknown, ...args: unknown[]): unknown {
  const handler = mocks.handlers.get(channel)
  if (!handler) throw new Error(`没有注册这个通道:${channel}`)
  return handler({ sender } as unknown, ...(args as never[]))
}

/** 把宏任务队列推进一轮,让 chat:start 里 setImmediate 排的请求真正发出去。 */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

beforeEach(() => {
  __setSafeStorageForTests(fakeSafeStorage)
  clearApiKey()
  mocks.streamChat.mockReset()
  mocks.streamChat.mockResolvedValue(undefined)
  mocks.listModels.mockReset()
  mocks.listModels.mockResolvedValue({ models: ['gpt-test'], endpoint: 'https://api.openai.com/v1' })
  call('settings:set', null, 'llmEndpoint', 'https://api.openai.com/v1')
  call('settings:set', null, 'llmModel', 'gpt-4o-mini')
})

it('回答每块先落库再发送，关闭渲染器仍保留且只保存一条助手消息', async () => {
  insertBook(database(), { id: 'stream-book', title: '流式保存书', author: null, coverPath: null,
    filePath: '', sourcePath: '', addedAt: 0, lastReadAt: null, lastReadCfi: null })
  const conv = call('chat:createConversation', null, { bookId: 'stream-book',
    startCfi: 'epubcfi(/6/2!/4/2/1:0)', endCfi: 'epubcfi(/6/2!/4/2/1:12)', chapterLabel: '第一章', excerpt: '原文' }) as { id: string }
  call('secrets:setApiKey', null, 'test-stream-key')
  const sender = fakeSender()
  let release!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  mocks.streamChat.mockImplementation(async ({ onChunk }: { onChunk: (text: string) => void }) => {
    onChunk('第一块')
    expect(database().prepare('SELECT content FROM messages WHERE conversation_id = ?').get(conv.id)).toMatchObject({ content: '第一块' })
    onChunk('第二块')
    await pending
  })
  call('chat:start', sender, { conversationId: conv.id, messages: [{ role: 'user', content: '问题' }] })
  await flush()
  expect(call('chat:listMessages', null, conv.id)).toMatchObject([{ role: 'assistant', content: '第一块第二块' }])
  sender.fire('destroyed')
  release()
  await flush()
  expect(call('chat:listMessages', null, conv.id)).toHaveLength(1)
  expect(call('chat:listMessages', null, conv.id)).toMatchObject([{ content: '第一块第二块' }])
})

it('不存在的对话拒绝请求；损坏的位置缓存自动回退为重新计算', async () => {
  await expect(call('chat:start', fakeSender(), { conversationId: 'missing', messages: [] })).rejects.toThrow('对话不存在')
  expect(mocks.streamChat).not.toHaveBeenCalled()
  insertBook(database(), { id: 'cache-book', title: '缓存书', author: null, coverPath: null,
    filePath: '', sourcePath: '', addedAt: 0, lastReadAt: null, lastReadCfi: null })
  for (const invalid of ['{broken', 'null', '[]', '["bad-cfi"]']) {
    call('books:saveLocations', null, 'cache-book', invalid)
    expect(call('books:getLocations', null, 'cache-book')).toBeNull()
  }
  const valid = '["epubcfi(/6/2!/4/2/1:0)"]'
  call('books:saveLocations', null, 'cache-book', valid)
  expect(call('books:getLocations', null, 'cache-book')).toBe(valid)
})

it('注释 IPC 校验空内容/超长内容/非法定位，并提供可重试的更新错误', () => {
  insertBook(database(), { id: 'note-book', title: '笔记书', author: null, coverPath: null, filePath: '', sourcePath: '',
    addedAt: 0, lastReadAt: null, lastReadCfi: null })
  const input = { bookId: 'note-book', startCfi: 'epubcfi(/6/2!/4/2/1:0)',
    cfiRange: 'epubcfi(/6/2!/4/2,/1:0,/1:12)', quote: '原文', chapterLabel: null, content: '  注释  ' }
  for (const bad of [null, { ...input, content: '' }, { ...input, content: 'x'.repeat(20001) },
    { ...input, startCfi: 'bad' }, { ...input, cfiRange: 'bad' }, { ...input, quote: '' },
    { ...input, chapterLabel: 7 }, { ...input, bookId: 'missing' }]) {
    expect(() => call('annotations:create', null, bad)).toThrow()
  }
  const saved = call('annotations:create', null, input) as { id: string; content: string }
  expect(saved.content).toBe('注释')
  expect(() => call('annotations:update', null, saved.id, ' ')).toThrow()
  expect(() => call('annotations:update', null, 'missing', '内容')).toThrow('不存在')
  expect(call('annotations:update', null, saved.id, ' 重试成功 ')).toMatchObject({ id: saved.id, content: '重试成功' })
  call('annotations:delete', null, saved.id)
  expect(call('annotations:list', null, 'note-book')).toEqual([])
})

describe('settings:set 只接受白名单里的键', () => {
  it('白名单里的键正常写入', () => {
    call('settings:set', null, 'llmModel', 'gpt-4o')
    expect(call('settings:get', null, 'llmModel')).toBe('gpt-4o')
  })

  it('名单外的键被拒绝,值也没写进去', () => {
    expect(() => call('settings:set', null, '随便什么键', '值')).toThrow(/随便什么键/)
    expect(call('settings:get', null, '随便什么键')).toBeNull()
  })

  it('阅读目标只接受界面提供的分钟数', () => {
    call('settings:set', null, 'readingGoalMinutes', '30')
    expect(call('settings:get', null, 'readingGoalMinutes')).toBe('30')
    expect(() => call('settings:set', null, 'readingGoalMinutes', '-1')).toThrow(/阅读目标无效/)
    expect(call('settings:get', null, 'readingGoalMinutes')).toBe('30')
  })
})

describe('secrets:setApiKey 把密钥绑到当时的接口地址上', () => {
  it('没填接口地址时不让存密钥', () => {
    call('settings:set', null, 'llmEndpoint', '')
    expect(() => call('secrets:setApiKey', null, 'sk-x')).toThrow(/接口地址/)
  })

  it('接口地址不安全时不让存密钥', () => {
    call('settings:set', null, 'llmEndpoint', 'http://api.example.com/v1')
    expect(() => call('secrets:setApiKey', null, 'sk-x')).toThrow(/http/)
  })

  it('不是字符串的密钥被当场拒绝,不会被写进文件', () => {
    // 写进去的话,下次读出来整段信封会被当成密钥、地址为空,报的却是
    // "这是旧版本存下的",把排查引向完全错误的方向。
    call('settings:set', null, 'llmEndpoint', 'https://api.openai.com/v1')
    expect(() => call('secrets:setApiKey', null, 42)).toThrow(/必须是一段文字/)
    // 断言文件根本没被写出来。查 hasApiKey 是不够的:密钥真被写进去时,落盘的
    // 是 key 不是字符串的信封,readApiKey 会掉进裸密钥兜底、origin 记成 null,
    // hasApiKey 照样答 false——这条断言在两种情况下都成立,分不出对错。
    expect(existsSync(keyFilePath())).toBe(false)
  })

  it('清除密钥不需要接口地址', () => {
    call('settings:set', null, 'llmEndpoint', '')
    expect(() => call('secrets:setApiKey', null, '')).not.toThrow()
  })
})

describe('secrets:hasApiKey 只报告绑定到当前接口的密钥', () => {
  it('当前接口地址未改变时为已设置', () => {
    call('secrets:setApiKey', null, 'sk-当前接口')
    expect(call('secrets:hasApiKey', null)).toBe(true)
  })

  it('接口地址改变后必须重新填写密钥', () => {
    call('secrets:setApiKey', null, 'sk-当前接口')
    call('settings:set', null, 'llmEndpoint', 'https://other.example/v1')
    expect(call('secrets:hasApiKey', null)).toBe(false)
  })
})

describe('chat:start 在取密钥之前先核对接口地址', () => {
  it('地址没变时正常发起请求,密钥进的是请求参数而不是返回值', async () => {
    call('secrets:setApiKey', null, 'sk-真的密钥')
    const sender = fakeSender()
    const id = await call('chat:start', sender, { messages: [{ role: 'user', content: '你好' }] })
    expect(typeof id).toBe('string')
    await flush()
    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
    const options = mocks.streamChat.mock.calls[0][0] as { apiKey: string; endpoint: string }
    expect(options.apiKey).toBe('sk-真的密钥')
    expect(options.endpoint).toBe('https://api.openai.com/v1')
    expect(JSON.stringify(id)).not.toContain('sk-真的密钥')
  })

  it('渲染层偷偷把地址改成别人家的,密钥不会被发出去', async () => {
    call('secrets:setApiKey', null, 'sk-真的密钥')
    // 被攻破的渲染层能做的就是这一步:地址仍然是 https,协议校验拦不住它
    call('settings:set', null, 'llmEndpoint', 'https://evil.example/v1')
    const sender = fakeSender()
    await expect(
      call('chat:start', sender, { messages: [] }) as Promise<string>
    ).rejects.toThrow(/evil\.example/)
    await flush()
    expect(mocks.streamChat).not.toHaveBeenCalled()
  })

  it('只改了端口也拦下来', async () => {
    call('settings:set', null, 'llmEndpoint', 'http://127.0.0.1:1234/v1')
    call('secrets:setApiKey', null, 'sk-本地')
    call('settings:set', null, 'llmEndpoint', 'http://127.0.0.1:11434/v1')
    await expect(
      call('chat:start', fakeSender(), { messages: [] }) as Promise<string>
    ).rejects.toThrow(/重新填写/)
    await flush()
    expect(mocks.streamChat).not.toHaveBeenCalled()
  })

  it('旧版本直接加密裸密钥存下的文件,要求重新填写而不是直接发出去', async () => {
    // 原样重建 v1 的落盘格式:密钥字符串本身加密后写进去,没有任何信封。
    writeFileSync(keyFilePath(), fakeSafeStorage.encryptString('sk-老版本存的'))
    await expect(
      call('chat:start', fakeSender(), { messages: [] }) as Promise<string>
    ).rejects.toThrow(/重新填写/)
    await flush()
    expect(mocks.streamChat).not.toHaveBeenCalled()
  })
})

describe('llm:listModels 复用密钥地址绑定', () => {
  it('只把绑定到当前接口的密钥交给模型列表请求', async () => {
    call('secrets:setApiKey', null, 'sk-真的密钥')
    await expect(call('llm:listModels', null)).resolves.toEqual({ models: ['gpt-test'], endpoint: 'https://api.openai.com/v1' })
    expect(mocks.listModels).toHaveBeenCalledWith({
      endpoint: 'https://api.openai.com/v1',
      apiKey: 'sk-真的密钥',
      // 自定义服务不带任何额外请求头,也没有单独的清单地址。
      headers: {},
      modelsEndpoint: null
    })
  })

  it('选了 Go 之后只填密钥就行:地址留空也按套餐的接入点走', async () => {
    // 用户的实际顺序就是这样:选服务 → 贴密钥,根本不会去碰接入点。
    call('settings:set', null, 'llmProvider', 'opencode-go')
    call('settings:set', null, 'llmEndpoint', '')
    mocks.listModels.mockResolvedValueOnce({ models: ['kimi-k3'], endpoint: '' })

    // 存密钥这一步以前会因为"没有接口地址"直接拒绝;现在按预设解析出地址再绑定。
    expect(() => call('secrets:setApiKey', null, 'sk-go')).not.toThrow()
    expect(call('secrets:hasApiKey', null)).toBe(true)

    await call('llm:listModels', null)
    const options = mocks.listModels.mock.calls.at(-1)?.[0] as {
      endpoint: string
      modelsEndpoint: string
      headers: Record<string, string>
    }
    expect(options.endpoint).toBe('https://opencode.ai/inference/go/openai/v1')
    expect(options.modelsEndpoint).toBe('https://opencode.ai/inference/go/v1/models')
    expect(options.headers['x-opencode-session']).toMatch(/^ses_/)
  })

  it('地址留空时发对话也用预设的接入点', async () => {
    call('settings:set', null, 'llmProvider', 'opencode-go')
    call('settings:set', null, 'llmEndpoint', '')
    call('settings:set', null, 'llmModel', 'kimi-k3')
    call('secrets:setApiKey', null, 'sk-go')
    mocks.streamChat.mockImplementationOnce(() => Promise.resolve())
    await call('chat:start', fakeSender(), { messages: [{ role: 'user', content: '你好' }] })
    await flush()

    const options = mocks.streamChat.mock.calls.at(-1)?.[0] as {
      endpoint: string
      headers: Record<string, string>
    }
    expect(options.endpoint).toBe('https://opencode.ai/inference/go/openai/v1')
    expect(options.headers['x-opencode-session']).toMatch(/^ses_/)
  })

  it('换成 OpenCode Go 套餐之后,取模型走 Go 的清单地址并带上会话头', async () => {
    call('settings:set', null, 'llmProvider', 'opencode-go')
    call('settings:set', null, 'llmEndpoint', 'https://opencode.ai/inference/go/openai/v1')
    call('secrets:setApiKey', null, 'sk-go')
    await call('llm:listModels', null)

    const options = mocks.listModels.mock.calls.at(-1)?.[0] as {
      modelsEndpoint: string
      headers: Record<string, string>
    }
    expect(options.modelsEndpoint).toBe('https://opencode.ai/inference/go/v1/models')
    expect(options.headers['x-opencode-session']).toMatch(/^ses_[0-9a-f]{32}$/)
    expect(options.headers['User-Agent']).toMatch(/^mowen-reader\//)

    // 再取一次:同一个安装、同一处调用算出来的会话号必须还是它,否则提示词缓存永远命中不了。
    await call('llm:listModels', null)
    const again = mocks.listModels.mock.calls.at(-1)?.[0] as { headers: Record<string, string> }
    expect(again.headers['x-opencode-session']).toBe(options.headers['x-opencode-session'])
  })

  it('没有额度接口的服务查询用量时回一句人话,不当成请求失败', async () => {
    // 设置表在整个文件里是共用一份的,这里显式摆回自定义服务,
    // 不然上一条用例留下的 Go 预设会让这条测不到自己想测的东西。
    call('settings:set', null, 'llmProvider', 'custom')
    call('settings:set', null, 'llmEndpoint', 'https://api.openai.com/v1')
    call('secrets:setApiKey', null, 'sk-真的密钥')
    await expect(call('llm:usage', null) as Promise<unknown>).rejects.toThrow(/没有可查询的用量/)
    expect(mocks.fetchLlmUsage).not.toHaveBeenCalled()
  })

  it('Go 套餐查询用量走 Go 的用量接口,头里带着会话号', async () => {
    mocks.fetchLlmUsage.mockResolvedValueOnce({ rolling: null, weekly: null, monthly: null })
    call('settings:set', null, 'llmProvider', 'opencode-go')
    call('settings:set', null, 'llmEndpoint', 'https://opencode.ai/inference/go/openai/v1')
    call('secrets:setApiKey', null, 'sk-go')
    await call('llm:usage', null)

    const options = mocks.fetchLlmUsage.mock.calls.at(-1)?.[0] as {
      url: string
      apiKey: string
      headers: Record<string, string>
    }
    expect(options.url).toBe('https://opencode.ai/inference/go/v1/usage')
    expect(options.apiKey).toBe('sk-go')
    expect(options.headers['User-Agent']).toMatch(/^mowen-reader\//)
  })
})

describe('页面刷新之后不再往它发对话事件', () => {
  it('刷新过的页面收不到这次请求的 chat:done 和 chat:chunk', async () => {
    call('secrets:setApiKey', null, 'sk-真的密钥')
    let release = (): void => {}
    let capturedOnChunk: (text: string) => void = () => {}
    mocks.streamChat.mockImplementation((options: { onChunk: (t: string) => void }) => {
      capturedOnChunk = options.onChunk
      return new Promise<void>((resolve) => {
        release = resolve
      })
    })

    const sender = fakeSender()
    await call('chat:start', sender, { messages: [] })
    await flush()
    expect(mocks.streamChat).toHaveBeenCalledTimes(1)

    // 用户刷新了整个页面:WebContents 没被销毁,isDestroyed() 仍然是 false。
    // 事件形状按 Electron 现在支持的来:标志在第一个 details 对象上。
    sender.fire('did-start-navigation', { isMainFrame: true }, 'app://reload', false)

    // 中止之后才到达的文字块和收尾,都不该越过页面边界
    capturedOnChunk('迟到的文字')
    release()
    await flush()
    await flush()

    expect(sender.sent).toEqual([])
  })

  it('用户自己点停止时,chat:done 照样送得出去', async () => {
    // 封口开关只该在生命周期中止(页面真的走了)时按死。用户点停止走的是
    // chat:abort,页面还在等这条收尾——把它一起封掉的话,气泡会永远停在
    // "正在输入"上。
    call('secrets:setApiKey', null, 'sk-真的密钥')
    let release = (): void => {}
    mocks.streamChat.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )

    const sender = fakeSender()
    const id = await call('chat:start', sender, { messages: [] })
    await flush()

    call('chat:abort', null, id)
    release()
    await flush()
    await flush()

    expect(sender.sent.map((s) => s.channel)).toEqual(['chat:done'])
    expect(sender.sent[0].args[1]).toEqual({ status: 'stopped' })
  })

  it('同文档导航(# 片段跳转之类)不中止请求,也不封口', async () => {
    // 页面根本没换过,React 还在,请求 id 还攥在渲染层手里。当成"页面已经
    // 走了"会两头落空:请求被中止,而收尾又被封掉,界面永远等不到结果。
    call('secrets:setApiKey', null, 'sk-真的密钥')
    let release = (): void => {}
    mocks.streamChat.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )

    const sender = fakeSender()
    await call('chat:start', sender, { messages: [] })
    await flush()

    sender.fire(
      'did-start-navigation',
      { isMainFrame: true, isSameDocument: true },
      'app://index#settings',
      true
    )

    release()
    await flush()
    await flush()

    expect(sender.sent.map((s) => s.channel)).toEqual(['chat:done'])
    expect(sender.sent[0].args[1]).toEqual({ status: 'finished' })
  })

  it('页面没刷新时 chat:done 照常送达', async () => {
    call('secrets:setApiKey', null, 'sk-真的密钥')
    const sender = fakeSender()
    await call('chat:start', sender, { messages: [] })
    await flush()
    await flush()
    expect(sender.sent.map((s) => s.channel)).toEqual(['chat:done'])
    expect(sender.sent[0].args[1]).toEqual({ status: 'finished' })
  })
})
