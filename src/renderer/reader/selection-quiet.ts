/**
 * 把划选交给引用之后,浏览器里那段选区怎么处理。
 *
 * 之前的做法是松手就把选区清掉(`selection.removeAllRanges()`),为的是别让原生的
 * 蓝色选中块盖在随后画出来的高亮上。代价是 Ctrl+C 再也复制不出东西:清掉之后
 * 浏览器手里没有选区,复制命令拿不到一个字——用户拖选一段话、按 Ctrl+C,什么也
 * 不会发生,而界面上明明刚刚"选中过"。
 *
 * 现在反过来:选区留着(复制照旧走浏览器原生那条路,不经过我们),只把这一段时间
 * 里"选区怎么画"改掉——加一个类,规则里把 ::selection 画成透明。于是松手之后画面
 * 和以前一模一样(只剩自定义高亮),但那段文字其实还在选着,Ctrl+C 能拿到。
 *
 * 什么时候恢复上色:只要用户做了"下一次操作"就恢复。鼠标/触摸按下一定恢复——那是
 * 新一轮拖选的开始,新选区必须看得见;键盘上除了复制键以外任何一下都恢复,只有
 * Ctrl+C 例外——它就是这段选区还留着的目的,一边复制一边把高亮露出来反而闪。
 *
 * 放在单独的文件里,是为了能在 jsdom 里直接验:这份逻辑一旦坏了,坏的是"复制"
 * 这种每天都要用的事,不该只靠一个端到端用例兜着。
 */

/** 加在章节文档根元素上的类名,类在的时候选区不上色。 */
export const QUIET_SELECTION_CLASS = 'mowen-quiet-selection'

const STYLE_ID = 'mowen-selection-style'

/**
 * `:root.类名 ::selection` 而不是给每个元素加类:选区是浏览器自己画的,
 * 能改它的只有 ::selection 伪元素,而伪元素没法单独选中"这一段"。
 */
const QUIET_SELECTION_CSS = [
  `.${QUIET_SELECTION_CLASS}::selection,`,
  `.${QUIET_SELECTION_CLASS} ::selection {`,
  '  background-color: transparent !important;',
  '  color: inherit !important;',
  '}'
].join('\n')

/** 已经挂上解除逻辑的文档。用 WeakMap:文档没了就跟着没了,不需要谁记着来收。 */
const armed = new WeakMap<Document, () => void>()

/**
 * 往章节文档里塞一份"选区不上色"的样式,重复调用只会塞一次。
 *
 * 用 id 去重而不是记在闭包里:同一份文档会经由 hooks.content 和消费选区那条路
 * 各来一次,谁先谁后都可能,不幂等就会越攒越多。
 */
export function installSelectionStyle(doc: Document | null | undefined): void {
  if (!doc || typeof doc.createElement !== 'function') return
  const root = doc.documentElement
  if (!root) return
  // 书里的正文文档总会有 head(浏览器会给缺省的那份也建出来);单元测试的替身
  // 没有 DOM 结构,这里安静地跳过,不让它把划选本身搞崩。
  if (doc.getElementById?.(STYLE_ID)) return
  const head = doc.head ?? root
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent = QUIET_SELECTION_CSS
  head.appendChild(style)
}

/** 复制键(Ctrl+C / Cmd+C)。只有它不解除"选区不上色"这个状态。 */
function isCopyKey(event: KeyboardEvent): boolean {
  return (event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === 'c'
}

/**
 * 这段选区已经被用掉了:留着它给 Ctrl+C,但别让它在页面上再画一遍。
 *
 * 对同一份文档重复调用是安全的:上一次挂的解除逻辑会先跑掉,再挂新的。
 */
export function quietConsumedSelection(doc: Document | null | undefined): void {
  if (!doc || typeof doc.addEventListener !== 'function') return
  const root = doc.documentElement
  if (!root || typeof root.classList?.add !== 'function') return
  installSelectionStyle(doc)
  armed.get(doc)?.()
  root.classList.add(QUIET_SELECTION_CLASS)

  const listenerOptions = { capture: true } as const
  const disarm = (): void => {
    root.classList.remove(QUIET_SELECTION_CLASS)
    doc.removeEventListener('mousedown', disarm, listenerOptions)
    doc.removeEventListener('touchstart', disarm, listenerOptions)
    doc.removeEventListener('keydown', onKey, listenerOptions)
    if (armed.get(doc) === disarm) armed.delete(doc)
  }
  const onKey = (event: KeyboardEvent): void => {
    if (!isCopyKey(event)) disarm()
  }
  doc.addEventListener('mousedown', disarm, listenerOptions)
  doc.addEventListener('touchstart', disarm, listenerOptions)
  doc.addEventListener('keydown', onKey, listenerOptions)
  armed.set(doc, disarm)
}

/** 这份文档现在是不是"选区留着但不上色"的状态。给测试和排查用。 */
export function isSelectionQuiet(doc: Document | null | undefined): boolean {
  return Boolean(doc?.documentElement?.classList?.contains?.(QUIET_SELECTION_CLASS))
}
