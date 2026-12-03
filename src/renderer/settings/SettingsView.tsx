import { useEffect, useRef, useState } from 'react'
import TranslationSettings from './TranslationSettings'
import BackupSettings from './BackupSettings'
import {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_SYSTEM_PROMPT,
  SETTING_KEYS
} from './defaults'
import {
  CUSTOM_PROVIDER,
  LLM_PROVIDERS,
  isPresetEndpoint,
  resolveProvider,
  type LlmProviderId,
  type LlmUsage
} from '@shared/llm-providers'

interface Props {
  onBack: () => void
}

export const CONNECTION_TEST_TIMEOUT_MS = 15_000

function readLimit(value: string | null): number {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : DEFAULT_CONTEXT_LIMIT
}

/**
 * 读回设置时该把下拉定在哪个选项。
 *
 * 存了 provider 就信它;没有这个设置项(升级上来的老用户)时再看接口地址:
 * 地址正好等于某个预设自带的基址,就认成那个预设——手动把 Go 的地址贴进来
 * 的人,不应该因为没点过下拉就享受不到"每个会话带 session 头"这件事。
 */
function initialProvider(savedProvider: string | null, savedEndpoint: string | null): LlmProviderId {
  const saved = resolveProvider(savedProvider)
  if (saved.id !== CUSTOM_PROVIDER.id || savedProvider) return saved.id
  const byEndpoint = LLM_PROVIDERS.find(
    (item) => item.endpoint !== '' && item.endpoint === (savedEndpoint ?? '').trim()
  )
  return byEndpoint?.id ?? CUSTOM_PROVIDER.id
}

const USAGE_LABELS: { key: keyof LlmUsage; label: string }[] = [
  { key: 'rolling', label: '5 小时' },
  { key: 'weekly', label: '本周' },
  { key: 'monthly', label: '本月' }
]

function usageReset(meter: { resetsAt: string | null }): string {
  if (!meter.resetsAt) return ''
  const when = new Date(meter.resetsAt)
  if (Number.isNaN(when.getTime())) return ''
  const pad = (value: number): string => String(value).padStart(2, '0')
  return ` · ${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())} 重置`
}

export default function SettingsView({ onBack }: Props) {
  const [endpoint, setEndpoint] = useState('')
  const [provider, setProvider] = useState<LlmProviderId>(CUSTOM_PROVIDER.id)
  const [model, setModel] = useState('')
  const [apiKey, setApiKeyInput] = useState('')
  const [prompt, setPrompt] = useState(DEFAULT_SYSTEM_PROMPT)
  const [limit, setLimit] = useState(String(DEFAULT_CONTEXT_LIMIT))
  const [keyConfigured, setKeyConfigured] = useState(false)
  const [models, setModels] = useState<string[]>([])
  const [usage, setUsage] = useState<LlmUsage | null>(null)
  const [usageBusy, setUsageBusy] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [fetchingModels, setFetchingModels] = useState(false)
  const [testing, setTesting] = useState(false)
  // 当前预设:地址留空、只填密钥、模型候选都要看它,所以放在最前面算一次。
  const activeProvider = resolveProvider(provider)
  const mounted = useRef(true)
  const testSequence = useRef(0)
  const testOperation = useRef<{
    token: number
    cancelled: boolean
    requestId: string | null
    timer: ReturnType<typeof setTimeout> | null
    offChunk: (() => void) | null
    offDone: (() => void) | null
    resolve: (() => void) | null
  } | null>(null)

  useEffect(() => {
    mounted.current = true
    let cancelled = false
    void Promise.all([
      window.api.getSetting(SETTING_KEYS.endpoint),
      window.api.getSetting(SETTING_KEYS.provider),
      window.api.getSetting(SETTING_KEYS.model),
      window.api.getSetting(SETTING_KEYS.systemPrompt),
      window.api.getSetting(SETTING_KEYS.contextLimit),
      window.api.hasApiKey()
    ]).then(([savedEndpoint, savedProvider, savedModel, savedPrompt, savedLimit, hasKey]) => {
      if (cancelled) return
      const nextProvider = initialProvider(savedProvider, savedEndpoint)
      setEndpoint(savedEndpoint ?? '')
      setProvider(nextProvider)
      // 预设自带的候选模型直接铺进下拉:用户只填一把密钥时,模型也得能选,
      // 不能逼他先点一次"获取模型"才能填完设置。
      setModels([...resolveProvider(nextProvider).models])
      setModel(savedModel ?? '')
      setPrompt(savedPrompt ?? DEFAULT_SYSTEM_PROMPT)
      setLimit(String(readLimit(savedLimit)))
      setKeyConfigured(hasKey)
    }).catch(() => {
      if (!cancelled) setStatus('设置读取失败，请稍后重试')
    })
    return () => {
      cancelled = true
      mounted.current = false
      const operation = testOperation.current
      if (operation) {
        operation.cancelled = true
        if (operation.requestId) void window.api.abortChat(operation.requestId).catch(() => {})
        cleanupTest(operation)
      }
    }
  }, [])

  async function save(): Promise<boolean> {
    const parsedLimit = Number(limit)
    // 带预设的服务(OpenCode Go)地址由套餐固定,输入框里根本不该由用户来填;
    // 只有"自定义"才真的需要他写一个地址。
    const endpointValue = activeProvider.endpoint || endpoint.trim()
    if (!endpointValue) {
      if (mounted.current) setStatus('请先选择服务,或自己填一个接口地址')
      return false
    }
    if (!model.trim()) {
      if (mounted.current) setStatus('请选择或填写模型名')
      return false
    }
    if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
      if (mounted.current) setStatus('上下文上限必须是大于 0 的数字')
      return false
    }

    if (mounted.current) {
      setBusy(true)
      setStatus(null)
    }
    try {
      // Keep this order: the secret is encrypted with the endpoint currently in
      // the main-process settings table. A blank key intentionally leaves it alone.
      // provider 先写:主进程按它决定请求头、模型清单地址,以及"地址留空时用哪个"。
      await window.api.setSetting(SETTING_KEYS.provider, provider)
      await window.api.setSetting(SETTING_KEYS.endpoint, endpointValue)
      if (apiKey.length > 0) {
        await window.api.setApiKey(apiKey)
        if (mounted.current) setApiKeyInput('')
      }
      await window.api.setSetting(SETTING_KEYS.model, model.trim())
      await window.api.setSetting(SETTING_KEYS.systemPrompt, prompt)
      await window.api.setSetting(SETTING_KEYS.contextLimit, String(parsedLimit))
      const configured = await window.api.hasApiKey()
      if (mounted.current) {
        setKeyConfigured(configured)
        setStatus('设置已保存')
      }
      return true
    } catch (error) {
      const configured = await window.api.hasApiKey().catch(() => false)
      if (mounted.current) {
        setKeyConfigured(configured)
        setStatus(error instanceof Error ? error.message : '设置保存失败')
      }
      return false
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  async function clearKey(): Promise<void> {
    if (!mounted.current) return
    setBusy(true)
    try {
      await window.api.clearApiKey()
      if (mounted.current) {
        setApiKeyInput('')
        setKeyConfigured(false)
        setStatus('API 密钥已清除')
      }
    } catch (error) {
      if (mounted.current) setStatus(error instanceof Error ? error.message : '清除密钥失败')
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  async function fetchModels(): Promise<void> {
    const value = activeProvider.endpoint || endpoint.trim()
    if (!value) {
      setStatus('请先选择服务,或自己填一个接口地址')
      return
    }
    setFetchingModels(true)
    setStatus('正在获取模型…')
    try {
      // 先写 provider 再写地址:主进程取清单时要按预设决定走哪个地址、带哪些头,
      // 只写地址的话下拉切换之后点"获取模型"用的还是上一次的预设。
      await window.api.setSetting(SETTING_KEYS.provider, provider)
      await window.api.setSetting(SETTING_KEYS.endpoint, value)
      if (apiKey.length > 0) {
        await window.api.setApiKey(apiKey)
        if (mounted.current) setApiKeyInput('')
      }
      const loaded = await window.api.listModels()
      const configured = await window.api.hasApiKey()
      if (!mounted.current) return
      // 预设服务的地址是固定的,不把"实际取清单用的地址"写回输入框——那会把
      // 一个只读字段改成别的值,用户下次看到的就是一个他没填过的地址。
      if (!activeProvider.endpoint && loaded.endpoint !== value) {
        await window.api.setSetting(SETTING_KEYS.endpoint, loaded.endpoint)
        setEndpoint(loaded.endpoint)
      }
      setModels(loaded.models)
      setKeyConfigured(configured)
      setStatus(`已获取 ${loaded.models.length} 个模型，请从下拉列表选择`)
    } catch (error) {
      if (mounted.current) setStatus(error instanceof Error ? error.message : '获取模型失败')
    } finally {
      if (mounted.current) setFetchingModels(false)
    }
  }

  /**
   * 换预设:把地址和候选模型换成这个预设自带的那套。
   *
   * 只在"地址是空的"或者"地址正好是某个预设的基址"时才覆盖输入框——
   * 用户自己手填过别的地址时,一次下拉切换不该把他填的东西悄悄抹掉。
   */
  function changeProvider(next: LlmProviderId): void {
    const preset = resolveProvider(next)
    setProvider(next)
    setUsage(null)
    setModels([...preset.models])
    setStatus(null)
    if (preset.endpoint && (endpoint.trim() === '' || isPresetEndpoint(endpoint))) {
      setEndpoint(preset.endpoint)
    }
    if (preset.models.length > 0 && !preset.models.includes(model)) {
      setModel(preset.models[0])
    }
  }

  /** 查一次套餐用量。没有额度接口的服务会在主进程那边就回一句人话。 */
  async function fetchUsage(): Promise<void> {
    if (usageBusy) return
    setUsageBusy(true)
    setStatus('正在查询用量…')
    try {
      const loaded = await window.api.llmUsage()
      if (!mounted.current) return
      setUsage(loaded)
      setStatus(
        loaded.rolling || loaded.weekly || loaded.monthly
          ? '用量已更新'
          : '这个服务没有回报用量'
      )
    } catch (error) {
      if (mounted.current) setStatus(error instanceof Error ? error.message : '查询用量失败')
    } finally {
      if (mounted.current) setUsageBusy(false)
    }
  }

  async function testConnection(): Promise<void> {
    if (testOperation.current || !mounted.current) return
    const operation = {
      token: ++testSequence.current,
      cancelled: false,
      requestId: null as string | null,
      timer: null as ReturnType<typeof setTimeout> | null,
      offChunk: null as (() => void) | null,
      offDone: null as (() => void) | null,
      resolve: null as (() => void) | null
    }
    testOperation.current = operation
    setTesting(true)
    setStatus('正在保存并测试连接…')
    try {
      if (!await save() || operation.cancelled || !mounted.current || testOperation.current !== operation) {
        cleanupTest(operation)
        if (mounted.current && !operation.cancelled) setTesting(false)
        return
      }
      const requestId = await window.api.startChat({
        messages: [{ role: 'user', content: '请只回复：连接成功。' }]
      })
      operation.requestId = requestId
      // The save/start handshake can outlive the component. Abort a late id,
      // but never attach listeners or update state for the abandoned operation.
      if (operation.cancelled || !mounted.current || testOperation.current !== operation) {
        void window.api.abortChat(requestId).catch(() => {})
        return
      }
      const done = new Promise<void>((resolve) => {
        operation.offChunk = window.api.onChatChunk((id) => {
          if (id !== operation.requestId || operation.cancelled) return
        })
        operation.offDone = window.api.onChatDone((id, result) => {
          if (id !== operation.requestId || operation.cancelled) return
          const current = mounted.current && testOperation.current === operation
          if (current) {
            if (result.status === 'finished') setStatus('连接成功')
            else if (result.status === 'stopped') setStatus('连接测试已停止')
            else setStatus(result.message)
          }
          cleanupTest(operation)
          if (current) setTesting(false)
        })
        operation.timer = setTimeout(() => {
          if (operation.cancelled || testOperation.current !== operation) return
          const current = mounted.current && testOperation.current === operation
          operation.cancelled = true
          if (operation.requestId) void window.api.abortChat(operation.requestId).catch(() => {})
          cleanupTest(operation)
          if (current) {
            setStatus('连接测试超时')
            setTesting(false)
          }
        }, CONNECTION_TEST_TIMEOUT_MS)
        operation.resolve = resolve
      })
      await done
    } catch (error) {
      const current = mounted.current && testOperation.current === operation
      if (current && !operation.cancelled) {
        setStatus(error instanceof Error ? error.message : '连接测试失败')
      }
      cleanupTest(operation)
      if (current) setTesting(false)
    }
  }

  function stopConnectionTest(): void {
    const operation = testOperation.current
    if (!operation) return
    operation.cancelled = true
    if (operation.requestId) void window.api.abortChat(operation.requestId).catch(() => {})
    cleanupTest(operation)
    if (mounted.current) {
      setStatus('连接测试已停止')
      setTesting(false)
    }
  }

  function cleanupTest(operation: NonNullable<typeof testOperation.current>): void {
    if (operation.timer !== null) clearTimeout(operation.timer)
    operation.timer = null
    operation.offChunk?.()
    operation.offDone?.()
    operation.offChunk = null
    operation.offDone = null
    const resolve = operation.resolve
    operation.resolve = null
    if (testOperation.current === operation) testOperation.current = null
    resolve?.()
  }

  return (
    <main className="settings" data-testid="settings-view">
      <header className="settings__header">
        <button type="button" className="button--ghost" onClick={onBack}>← 返回书架</button>
        <div>
          <p className="eyebrow">偏好设置</p>
          <h1>设置</h1>
        </div>
      </header>
      <section className="settings__form">
        <BackupSettings />
        <TranslationSettings />
        <div className="settings__section">
          <div className="settings__section-head"><div>
            <h2>扫描 PDF 选字</h2>
            <p>像普通文字一样拖选，不需要先点击识别按钮。</p>
          </div></div>
          <p className="settings__hint">鼠标停留在未识别的扫描页时，会在后台准备本页文字层；也可以直接拖选区域，自动识别并引用。首次使用需联网下载所选语言包，之后可离线使用。识别在本机完成，不上传书页；语言包与离线翻译词典互不替代。成功结果随书库保存，不改变原图排版或页码。</p>
        </div>
        <div className="settings__section">
          <div className="settings__section-head">
            <div>
              <h2>模型连接</h2>
              <p>连接任何兼容 OpenAI 格式的模型服务。</p>
            </div>
            <span className={`status-dot${keyConfigured ? ' status-dot--ready' : ''}`}>
              {keyConfigured ? '密钥已设置' : '尚未设置'}
            </span>
          </div>
          <div className="settings__fields">
            <label>
              <span>服务</span>
              <select
                data-testid="settings-provider"
                value={provider}
                onChange={(e) => changeProvider(e.target.value as LlmProviderId)}
              >
                {LLM_PROVIDERS.map((item) => (
                  <option value={item.id} key={item.id}>{item.label}</option>
                ))}
              </select>
              <small>{activeProvider.summary}</small>
            </label>
            <label>
              <span>接口地址</span>
              <input
                data-testid="settings-endpoint"
                value={activeProvider.endpoint || endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                // 预设服务的接入点由套餐固定,不需要也不应该让用户抄一遍;
                // 真要换成自建/代理地址,选「自定义」那边去填。
                readOnly={Boolean(activeProvider.endpoint)}
                placeholder="https://api.openai.com/v1"
              />
              <small>
                {activeProvider.endpoint
                  ? '由所选服务决定，不用填；要换地址请选「自定义」。'
                  : '填到 /v1 为止，程序自己接 /chat/completions。'}
              </small>
            </label>
            <label>
              <span>API 密钥</span>
              <div className="field-with-action">
                <input data-testid="settings-apikey" type="password" value={apiKey} onChange={(e) => setApiKeyInput(e.target.value)} autoComplete="new-password" placeholder={keyConfigured ? '留空以保留现有密钥' : '输入 API 密钥'} />
                <button type="button" className="button--ghost" data-testid="settings-clear" onClick={() => void clearKey()} disabled={busy || fetchingModels}>清除</button>
              </div>
              <small>密钥仅保存在本机的系统加密存储中。</small>
            </label>
            <label>
              <span>模型</span>
              <div className="field-with-action">
                {models.length > 0 ? (
                  <select data-testid="settings-model" value={model} onChange={(e) => setModel(e.target.value)}>
                    {!models.includes(model) && model && <option value={model}>{model}</option>}
                    {!model && <option value="">请选择模型</option>}
                    {models.map((item) => <option value={item} key={item}>{item}</option>)}
                  </select>
                ) : (
                  <input data-testid="settings-model" value={model} onChange={(e) => setModel(e.target.value)} placeholder="获取模型后选择，或手动输入" />
                )}
                <button type="button" className="button--secondary" data-testid="settings-fetch-models" onClick={() => void fetchModels()} disabled={busy || testing || fetchingModels}>
                  {fetchingModels ? '获取中…' : '获取模型'}
                </button>
              </div>
            </label>
          </div>
          {activeProvider.usageUrl && (
            <div className="settings__usage" data-testid="settings-usage">
              <div className="settings__usage-head">
                <span>套餐用量</span>
                <button
                  type="button"
                  className="button--ghost"
                  data-testid="settings-usage-refresh"
                  onClick={() => void fetchUsage()}
                  disabled={busy || usageBusy || !keyConfigured}
                >
                  {usageBusy ? '查询中…' : '查询用量'}
                </button>
              </div>
              {usage ? (
                <div className="settings__usage-meters">
                  {USAGE_LABELS.map(({ key, label }) => {
                    const meter = usage[key]
                    if (!meter) return null
                    return (
                      <div className="settings__usage-meter" key={key}>
                        <strong>{label}</strong>
                        <span data-testid={`settings-usage-${key}`}>
                          {meter.status === 'ok' ? `已用 ${meter.percent}%` : `已用满 ${meter.percent}%`}
                          {usageReset(meter)}
                        </span>
                        <div className="settings__usage-bar">
                          <span style={{ width: `${meter.percent}%` }} />
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <p className="settings__hint">
                  用量来自服务端的额度接口，需要先保存密钥。三段分别是滚动 5 小时、本周与本月额度。
                </p>
              )}
            </div>
          )}
          <p className="settings__hint">
            {activeProvider.id === 'opencode-go'
              ? '密钥在 OpenCode Console 的 Go 页面生成；模型清单来自 Go 的公开目录，点“获取模型”可刷新。接口地址改变后需重新填写 API 密钥。'
              : '接口地址改变后需重新填写 API 密钥；留空密钥并保存会保留原密钥。'}
          </p>
          <div className={`settings__status${status?.includes('失败') || status?.includes('错误') ? ' settings__status--error' : ''}`} data-testid="settings-status" role="status" aria-live="polite">
            {status ?? '填写连接信息后，可以先获取模型或测试连通性。'}
          </div>
        </div>

        <div className="settings__section">
          <div className="settings__section-head">
            <div>
              <h2>对话偏好</h2>
              <p>控制回答风格和每次对话可使用的上下文。</p>
            </div>
          </div>
          <div className="settings__fields">
            <label>
              <span>系统提示词</span>
              <textarea data-testid="settings-prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={7} />
              <button type="button" className="button--ghost settings__reset" onClick={() => setPrompt(DEFAULT_SYSTEM_PROMPT)}>恢复默认</button>
            </label>
            <label className="settings__compact-field">
              <span>上下文上限</span>
              <input data-testid="settings-limit" type="number" min="1" step="1" value={limit} onChange={(e) => setLimit(e.target.value)} />
              <small>按字符近似计算，超出时优先移除较早的问答。</small>
            </label>
          </div>
        </div>
        <div className="settings__actions">
          <button type="button" className="button--secondary" data-testid="settings-test" onClick={() => testing ? stopConnectionTest() : void testConnection()} disabled={busy || fetchingModels}>{testing ? '停止测试' : '测试连接'}</button>
          <button type="button" className="button--primary" data-testid="settings-save" onClick={() => void save()} disabled={busy || testing || fetchingModels}>保存设置</button>
        </div>
      </section>
    </main>
  )
}
