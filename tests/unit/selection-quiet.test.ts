// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import {
  QUIET_SELECTION_CLASS,
  installSelectionStyle,
  isSelectionQuiet,
  quietConsumedSelection
} from '../../src/renderer/reader/selection-quiet'

/** 造一份"章节文档"的替身:真的 jsdom 文档,但没有正文,只要 documentElement/head。 */
function makeDoc(): Document {
  return document.implementation.createHTMLDocument('chapter')
}

function styleRules(doc: Document): string {
  return Array.from(doc.querySelectorAll('style'))
    .map((el) => el.textContent ?? '')
    .join('\n')
}

function keydown(key: string, modifiers: { ctrlKey?: boolean; metaKey?: boolean } = {}): KeyboardEvent {
  return new KeyboardEvent('keydown', { key, bubbles: true, ...modifiers })
}

describe('划选之后选区怎么画', () => {
  beforeEach(() => {
    document.head.innerHTML = ''
    document.body.innerHTML = ''
  })

  it('给文档塞一份让 ::selection 透明的样式,重复调用只塞一份', () => {
    const doc = makeDoc()
    installSelectionStyle(doc)
    installSelectionStyle(doc)
    const styles = doc.querySelectorAll('style')
    expect(styles.length).toBe(1)
    expect(styleRules(doc)).toContain(`.${QUIET_SELECTION_CLASS} ::selection`)
    expect(styleRules(doc)).toContain('background-color: transparent')
  })

  it('消费掉选区之后加上类:文字还在选着,只是不再上色', () => {
    const doc = makeDoc()
    quietConsumedSelection(doc)
    expect(doc.documentElement.classList.contains(QUIET_SELECTION_CLASS)).toBe(true)
    expect(isSelectionQuiet(doc)).toBe(true)
  })

  it('下一次按下就恢复上色——新一轮拖选必须看得见', () => {
    const doc = makeDoc()
    quietConsumedSelection(doc)
    doc.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(isSelectionQuiet(doc)).toBe(false)
  })

  it('手指按下同样恢复', () => {
    const doc = makeDoc()
    quietConsumedSelection(doc)
    doc.dispatchEvent(new Event('touchstart', { bubbles: true }))
    expect(isSelectionQuiet(doc)).toBe(false)
  })

  it('Ctrl+C 不恢复:那一下正是这段选区留着的目的', () => {
    const doc = makeDoc()
    quietConsumedSelection(doc)
    doc.dispatchEvent(keydown('c', { ctrlKey: true }))
    expect(isSelectionQuiet(doc)).toBe(true)
    doc.dispatchEvent(keydown('C', { metaKey: true }))
    expect(isSelectionQuiet(doc)).toBe(true)
  })

  it('除复制键以外的按键都恢复', () => {
    for (const key of ['ArrowRight', 'a', 'Escape', 'f']) {
      const doc = makeDoc()
      quietConsumedSelection(doc)
      doc.dispatchEvent(keydown(key, { ctrlKey: true }))
      expect(isSelectionQuiet(doc), `${key} 之后应该恢复上色`).toBe(false)
    }
  })

  it('对同一份文档重复消费不会叠出一堆解除逻辑', () => {
    const doc = makeDoc()
    quietConsumedSelection(doc)
    quietConsumedSelection(doc)
    expect(doc.querySelectorAll('style').length).toBe(1)
    doc.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(isSelectionQuiet(doc)).toBe(false)
  })

  it('没有 DOM 结构的替身文档直接跳过,不把划选本身搞崩', () => {
    const bare = new EventTarget() as unknown as Document
    expect(() => quietConsumedSelection(bare)).not.toThrow()
    expect(() => installSelectionStyle(bare)).not.toThrow()
    expect(isSelectionQuiet(bare)).toBe(false)
  })
})
