import { expect, test } from '@playwright/test'
import {
  chapterBodyText,
  chapterHighlightLines,
  chapterHighlights,
  chapterQuotes,
  chapterSelectionText,
  clickChapterHighlight,
  closeAllApps,
  enableSelectionStore,
  importBareNavFixture,
  importFixture,
  importLinkedFixture,
  importRealisticFixture,
  launch,
  dragSelectAcrossParagraphs,
  dragSelectInsideChapterLink,
  slowDragSelectInChapter,
  pressAndSettle,
  pressUntilPageChanges,
  waitForLocationsReady,
  waitForStableIndicator,
  type Harness
} from './helpers'

// 不管测试是正常跑完还是中途断言失败提前退出,都要把这个测试里 launch() 启动过的
// 所有 Electron app 关掉——否则一次失败就会在测试结束的那行 close() 之前直接跳出,
// 留下的进程和临时数据目录在 CI 上跑几次失败就会越攒越多。见 helpers.ts 里
// closeAllApps() 的注释:它对重复关闭是安全的,所以正文里为了验证"关掉重开"这类
// 场景而主动调用的 app.close() 不需要跟这里的收尾互相协调。
test.afterEach(async () => {
  await closeAllApps()
})

test('导入一本书后书架上能看到书名和作者', async () => {
  const h: Harness = await launch()
  await importFixture(h)
  // 没有封面图时,封面占位区会把书名当占位文字显示(book-card__cover),标题栏
  // (book-card__title)也显示同一个书名——两处文字完全相同是有意的封面兜底设计,
  // 所以这里用 class 定位到标题栏本身,而不是用 getByText 摸文字,否则会因为
  // 页面里同一段文字出现两次而撞上 strict mode violation。
  await expect(h.page.locator('.book-card__title')).toHaveText('测试之书')
  await expect(h.page.locator('.book-card__author')).toHaveText('测试作者 · EPUB')
})

test('书卡可用键盘打开，删除确认可用 Escape 取消', async () => {
  const h = await launch()
  await importFixture(h)
  await h.page.getByTestId('delete-book').click()
  await expect(h.page.getByTestId('confirm-delete')).toBeVisible()
  await h.page.keyboard.press('Escape')
  await expect(h.page.getByTestId('confirm-delete')).toHaveCount(0)
  await h.page.getByRole('button', { name: '打开《测试之书》' }).focus()
  await h.page.keyboard.press('Enter')
  await expect(h.page.getByTestId('reader-page')).toBeVisible()
})

test('打开书能看到正文,方向键会推进当前页码', async () => {
  const h = await launch()
  await importFixture(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()

  const indicator = h.page.getByTestId('page-indicator')
  await expect(indicator).toContainText('页', { timeout: 40_000 })
  await expect(indicator).not.toContainText('正在计算', { timeout: 60_000 })

  const indicatorBox = await indicator.boundingBox()
  const foot = await h.page.getByTestId('reader-foot').boundingBox()
  const reading = await h.page.locator('.reader__reading').boundingBox()
  const sidebar = await h.page.getByTestId('sidebar').boundingBox()
  expect(foot!.x + foot!.width).toBeLessThanOrEqual(sidebar!.x + 1)
  expect(
    Math.abs(indicatorBox!.x + indicatorBox!.width / 2 - (reading!.x + reading!.width / 2))
  ).toBeLessThan(2)

  const before = await indicator.textContent()
  const presses = await pressUntilPageChanges(h, 'ArrowRight')

  for (let i = 0; i < presses; i++) await h.page.keyboard.press('ArrowLeft')
  await expect(indicator).toHaveText(before!, { timeout: 15_000 })
})

test('目录列出三章,点第二章后底部章节名跟着变', async () => {
  const h = await launch()
  await importFixture(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)
  const totalBefore = /\/ (\d+) 页/.exec((await h.page.getByTestId('page-indicator').textContent()) ?? '')?.[1]

  await h.page.getByTestId('toggle-toc').click()
  const toc = h.page.getByTestId('toc')
  await expect(toc.getByText('第一章 开端')).toBeVisible()
  await expect(toc.getByText('第三章 归途')).toBeVisible()

  await toc.getByText('第二章 那个夏天').click()
  await expect(h.page.getByTestId('reader-foot')).toContainText('第二章 那个夏天', {
    timeout: 20_000
  })
  await expect(h.page.getByTestId('page-indicator')).toContainText(`/ ${totalBefore} 页`)
})

test('加入下一屏后第一次翻页会收回扩展并继续前进', async () => {
  const h = await launch()
  await importFixture(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)

  const merge = h.page.getByTestId('merge-next-page')
  const indicator = h.page.getByTestId('page-indicator')
  const before = await indicator.textContent()
  await merge.click()
  await expect(merge).toHaveText('取消扩展', { timeout: 20_000 })

  await h.page.keyboard.press('ArrowRight')
  await expect(merge).toHaveText('加入下一屏', { timeout: 20_000 })
  await expect(indicator).not.toHaveText(before!, { timeout: 20_000 })
})

// --- 以下用更接近真实排版的样本(fix 1)覆盖简单样本测不到的场景 ---

test('真实排版样本:目录链接带 ../ 前缀,页脚仍能显示章节名、目录跳转仍然生效', async () => {
  const h = await launch()
  await importRealisticFixture(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()

  // 这本样本的目录(EPUB 3 nav)把链接写成 "../Text/ch1.xhtml",而 spine 报告的
  // 章节路径是 "Text/ch1.xhtml"——按原始字符串比较的话,章节名永远匹配不上、
  // 页脚会一直空着。见 engine.ts 里 normalizeChapterHref 的用法。
  await expect(h.page.getByTestId('reader-foot')).toContainText('第一章 楔子', {
    timeout: 20_000
  })

  await h.page.getByTestId('toggle-toc').click()
  const toc = h.page.getByTestId('toc')
  await expect(toc.getByText('第一章 楔子')).toBeVisible()
  // 第二级目录条目(章节内的小节),验证多级目录能正常展开而不是被拍平。
  await expect(toc.getByText('第一节 起')).toBeVisible()
  await expect(toc.getByText('第三章 尾声')).toBeVisible()

  await toc.getByText('第二章 正文').click()
  await expect(h.page.getByTestId('reader-foot')).toContainText('第二章 正文', {
    timeout: 20_000
  })

  // 再跳到第一章里带 #锚点 的小节链接:应该落回第一章,而不是因为锚点导致匹配不上
  // 目录条目、章节名又变回空白。
  await h.page.getByTestId('toggle-toc').click()
  await h.page.getByTestId('toc').getByText('第一节 起').click()
  await expect(h.page.getByTestId('reader-foot')).toContainText('第一章 楔子', {
    timeout: 20_000
  })
})

test('裸文件名样本:导航文档和章节同目录、链接不带任何前缀,页脚仍能显示章节名、目录跳转仍然生效', async () => {
  const h = await launch()
  await importBareNavFixture(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()

  // 这本样本的目录(EPUB 3 nav)和它链接的章节放在同一目录下,链接直接写裸文件名
  // "ch1.xhtml",不带任何前缀——跟真实排版样本里 "../Text/ch1.xhtml" 那种字符串
  // 形态完全不同。只把 "."/".." 段拿掉的归一化对这种写法没用,必须先把 href
  // 解析到导航文档自己的目录下才能跟 spine 报告的 "Text/ch1.xhtml" 对上
  // (见 href.ts 的 resolveNavigationHref())。
  await expect(h.page.getByTestId('reader-foot')).toContainText('第一章 起点', {
    timeout: 20_000
  })

  await h.page.getByTestId('toggle-toc').click()
  const toc = h.page.getByTestId('toc')
  await expect(toc.getByText('第一章 起点')).toBeVisible()
  await expect(toc.getByText('第三章 终点')).toBeVisible()

  // 点目录里的第二章:如果解析不出章节,epub.js 会用 "No Section Found" 拒绝
  // display() 这个 promise,界面上什么反应都不会发生——这里断言真的跳转过去了。
  await toc.getByText('第二章 中途').click()
  await expect(h.page.getByTestId('reader-foot')).toContainText('第二章 中途', {
    timeout: 20_000
  })
})

test('真实排版样本:书架上渲染的是封面图,不是标题文字兜底', async () => {
  const h = await launch()
  await importRealisticFixture(h)

  // 简单样本没有封面,书架用书名文字兜底(见 LibraryView.tsx 的注释),两处文字
  // 相同是有意的设计。这本样本内嵌了封面图,提取 -> 经 IPC 传输 -> 写文件 ->
  // 读回来 -> 渲染,整条链路第一次真正跑起来——之前没有任何样本带封面,这条
  // 链路只有中间“写文件”那一步有单元测试覆盖过。
  const cover = h.page.locator('.book-card__cover').first()
  await expect(cover.locator('img')).toBeVisible({ timeout: 15_000 })
  await expect(cover).not.toHaveText('真实排版测试书')
})

test('关掉应用重开,回到上次读到的位置', async () => {
  const first = await launch()
  await importFixture(first)
  await first.page.getByTestId('book-card').first().click()
  await first.page.getByTestId('reader-page').waitFor()
  const indicator = first.page.getByTestId('page-indicator')
  await expect(indicator).not.toContainText('正在计算', { timeout: 60_000 })

  // pressAndSettle 逐次按键并等每一次翻页真正落地再按下一次,拿到的是 5 次
  // 翻页全部完成、已经落盘之后稳定下来的页码——不能一口气按 5 次键立刻读
  // textContent(),翻页要经过 iframe 排版和 epub.js 内部的异步队列才会生效,
  // 读早了拿到的只是没翻完时的旧文字,后面重启读到的持久化位置反而更靠后,
  // 两边对不上——这不是应用的缺陷,是测试自己没等稳定的时序问题。
  const stopped = await pressAndSettle(first, 'ArrowRight', 5)
  await first.page.waitForTimeout(1500)
  await first.app.close()

  const second = await launch(first.userData)
  await second.page.getByTestId('book-card').first().click()
  await expect(second.page.getByTestId('page-indicator')).toHaveText(stopped!, {
    timeout: 60_000
  })
})

// --- 以下是任务补充的风险场景,brief 的四个用例之外 ---

test('先点进书内正文(iframe 内部),方向键依然能翻页', async () => {
  const h = await launch()
  await importFixture(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)

  const indicator = h.page.getByTestId('page-indicator')
  const before = await indicator.textContent()

  // 正文渲染在 epub.js 生成的 iframe 里,按键事件的落点和外层窗口是两个不同的
  // document——先把焦点点进 iframe 内容本身,再模拟按键,才是真实用户翻页的路径。
  const frame = h.page.frameLocator('[data-testid="reader-page"] iframe')
  await frame.locator('body').click()

  await h.page.keyboard.press('ArrowRight')
  await expect(indicator).not.toHaveText(before!, { timeout: 15_000 })
})

test('字号改变会重算全书页数且阅读位置保持在当前文本', async () => {
  const h = await launch()
  await importFixture(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)

  // 先翻几页,离开第 1 页
  await pressAndSettle(h, 'ArrowRight', 5)

  const indicator = h.page.getByTestId('page-indicator')
  const foot = h.page.getByTestId('reader-foot')
  const beforeIndicator = await indicator.textContent()
  const beforeFoot = await foot.textContent()

  const totalOf = (text: string): number => Number(/(?:第|位置)?\s*\d+\s*\/\s*(\d+)/.exec(text)?.[1] ?? 0)
  const pageOf = (text: string): number => Number(/(?:第|位置)?\s*(\d+)\s*\//.exec(text)?.[1] ?? 0)
  const beforeTotal = totalOf(beforeIndicator!)
  const beforePage = pageOf(beforeIndicator!)

  // 放大后每屏能放的字变少，总页数应增加。
  await h.page.getByRole('button', { name: '放大字号' }).click()
  await h.page.waitForTimeout(800)

  const afterIndicator = await waitForStableIndicator(h)
  const afterFoot = await foot.textContent()
  expect(totalOf(afterIndicator)).toBeGreaterThan(beforeTotal)

  // 阅读位置保持在当前文本附近(同一章节、页码在邻近位置),绝不能跳回第 1 页或跳到别的章节
  expect(
    afterFoot?.slice(0, afterFoot.length - afterIndicator.length),
    '字号放大后章节名变了,阅读位置跳到了别的章节'
  ).toBe(beforeFoot?.slice(0, beforeFoot.length - beforeIndicator!.length))

  expect(
    Math.abs(pageOf(afterIndicator) - beforePage),
    `放大字号后稳定位置从 ${beforeIndicator} 变成了 ${afterIndicator},偏得太远`
  ).toBeLessThanOrEqual(2)

  for (let i = 0; i < 3; i++) await h.page.getByRole('button', { name: '缩小字号' }).click()
  await h.page.waitForTimeout(800)
  expect(totalOf(await waitForStableIndicator(h))).toBeLessThan(beforeTotal)
  for (let i = 0; i < 3; i++) await h.page.getByRole('button', { name: '放大字号' }).click()
  await h.page.waitForTimeout(800)

  // 从这里继续翻页/退回,应该还是正常的相邻页序列
  const stepsForward = await pressUntilPageChanges(h, 'ArrowRight')
  for (let i = 0; i < stepsForward; i++) await h.page.keyboard.press('ArrowLeft')
  const finalIndicator = await waitForStableIndicator(h)

  expect(
    Math.abs(pageOf(finalIndicator) - pageOf(afterIndicator)),
    `往前 ${stepsForward} 屏再往回 ${stepsForward} 屏之后,位置从 ${afterIndicator} 变成了 ${finalIndicator},偏得太远`
  ).toBeLessThanOrEqual(1)
})

test('书还在加载时就离开阅读界面,不崩溃且能回到书架', async () => {
  const h = await launch()
  await importFixture(h)

  const pageErrors: Error[] = []
  h.page.on('pageerror', (err) => pageErrors.push(err))

  await h.page.getByTestId('book-card').first().click()
  // 不等 reader-page / 位置索引就绪,立刻点返回——刻意打在 boot() 还没跑完的窗口上,
  // 用来验证 ReaderView 卸载时的 cancelled 标记和 engine.destroy() 清理路径。
  await h.page.getByRole('button', { name: '← 书架' }).click()

  await expect(h.page.getByTestId('library')).toBeVisible()
  await expect(h.page.getByTestId('book-card').first()).toBeVisible()

  // 返回书架后界面要仍然可用,不是卡死的空壳——能再次进入阅读界面。
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor({ timeout: 30_000 })

  expect(pageErrors, `不应该有未捕获的异常:${pageErrors.map((e) => e.message).join('; ')}`).toEqual(
    []
  )
})

test('切换主题后重启应用,设置仍然是切换后的主题', async () => {
  const first = await launch()
  await importFixture(first)
  await first.page.getByTestId('book-card').first().click()
  await first.page.getByTestId('reader-page').waitFor()

  const themeBefore = await first.page.evaluate(() => window.api.getSetting('theme'))
  expect(themeBefore).toBeNull() // 默认没存过,读出来是 null,ReaderView 里按 'light' 兜底

  await first.page.getByRole('button', { name: '夜间' }).click()
  await expect(first.page.getByRole('button', { name: '日间' })).toBeVisible()
  await expect
    .poll(() => first.page.evaluate(() => window.api.getSetting('theme')))
    .toBe('dark')

  await first.app.close()

  const second = await launch(first.userData)
  const themeAfterRestart = await second.page.evaluate(() => window.api.getSetting('theme'))
  expect(themeAfterRestart).toBe('dark')

  // 冷启动直接停在书架、还没点开任何一本书:书架本身也要按存储的主题渲染,
  // 不能停在浅色等用户先打开一本书才纠正过来——这是应用入口在渲染之前
  // 读一次设置的效果,覆盖的是书架这个场景,不依赖 ReaderView 是否挂载过。
  await expect(second.page.getByTestId('library')).toBeVisible()
  const shelfDataTheme = await second.page.evaluate(() => document.documentElement.dataset.theme)
  expect(shelfDataTheme).toBe('dark')

  // 重新打开书,阅读界面应该直接以深色主题呈现,而不是又回退到默认的浅色。
  await second.page.getByTestId('book-card').first().click()
  await second.page.getByTestId('reader-page').waitFor()
  await expect(second.page.getByRole('button', { name: '日间' })).toBeVisible()
  const dataTheme = await second.page.evaluate(() => document.documentElement.dataset.theme)
  expect(dataTheme).toBe('dark')

  // 从阅读界面退回书架,主题不应该被悄悄改回默认值——书架和阅读界面共用同一个
  // 全局 data-theme 属性,退回书架这个卸载动作本身不该触碰它。
  await second.page.getByRole('button', { name: '← 书架' }).click()
  await expect(second.page.getByTestId('library')).toBeVisible()
  const shelfDataThemeAfterBack = await second.page.evaluate(
    () => document.documentElement.dataset.theme
  )
  expect(shelfDataThemeAfterBack).toBe('dark')
})

test('主页主题与阅读同步，开书期间切换不会被旧设置覆盖', async () => {
  const h = await launch()
  await h.page.getByTestId('toggle-theme').click()
  await expect(h.page.getByTestId('toggle-theme')).toHaveText('日间模式')
  await importFixture(h)
  // 人为放慢文件读取，验证阅读器 boot 期间切换主题的时序。
  const bytes = await h.page.evaluate(async () => Array.from(new Uint8Array(
    await window.api.readBookFile((await window.api.listBooks())[0].id)
  )))
  await h.app.evaluate(({ ipcMain }, data) => {
    ipcMain.removeHandler('books:readFile')
    ipcMain.handle('books:readFile', async () => {
      await new Promise((resolve) => setTimeout(resolve, 500))
      return Uint8Array.from(data).buffer
    })
  }, bytes)
  await h.page.getByTestId('book-card').first().click()
  await expect(h.page.getByTestId('toggle-theme')).toHaveText('日间模式')
  await h.page.getByTestId('toggle-theme').click()
  await expect.poll(() => h.page.frames().find((frame) => frame !== h.page.mainFrame())
    ?.evaluate(() => getComputedStyle(document.body).backgroundColor))
    .toBe('rgb(255, 253, 249)')
  await h.page.getByRole('button', { name: '← 书架' }).click()
  await expect(h.page.getByTestId('toggle-theme')).toHaveText('夜间模式')
  await expect.poll(() => h.page.evaluate(() => window.api.getSetting('theme'))).toBe('light')
  await h.page.getByTestId('open-settings').click()
  expect(await h.page.evaluate(() => document.documentElement.dataset.theme)).toBe('light')
  await h.page.getByRole('button', { name: '← 返回书架' }).click()
  await h.page.getByTestId('toggle-theme').click()
  await h.page.getByTestId('open-conversations').click()
  expect(await h.page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
})

test('在线书库提供默认浏览器后备入口，失败有提示', async () => {
  const h = await launch()
  await h.app.evaluate(({ shell }) => {
    shell.openExternal = async (url: string) => {
      Object.assign(globalThis, { downloadSiteUrl: url })
    }
  })
  await h.page.getByTestId('download-books').click()
  await expect(h.page.getByTestId('online-library')).toBeVisible()
  await h.page.getByRole('button', { name: '用浏览器打开 ↗' }).click()
  await expect.poll(() => h.app.evaluate(() =>
    (globalThis as unknown as { downloadSiteUrl?: string }).downloadSiteUrl))
    .toBe('https://z-library.bz/')
  await h.app.evaluate(({ shell }) => {
    shell.openExternal = async () => { throw new Error('No default browser') }
  })
  await h.page.getByRole('button', { name: '用浏览器打开 ↗' }).click()
  await expect(h.page.getByRole('alert')).toContainText('操作失败')
})

test('夜间模式同时更新阅读外壳和书内正文', async () => {
  const h = await launch()
  await importRealisticFixture(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)
  const indicator = await waitForStableIndicator(h)
  const chapter = h.page.frames().find((frame) => frame !== h.page.mainFrame())!
  // 模拟常见的出版社显式黑字白底，不能仅测试 body 继承色。
  await chapter.evaluate(() => {
    const p = document.querySelector('p')!
    p.style.color = '#000'
    p.style.backgroundColor = '#fff'
  })
  const countRules = () => chapter.evaluate(() => Array.from(document.styleSheets)
    .filter((sheet) => sheet.ownerNode instanceof Element && sheet.ownerNode.id.startsWith('epubjs-inserted-css-'))
    .reduce((sum, sheet) => sum + sheet.cssRules.length, 0))
  const rulesBefore = await countRules()

  await h.page.getByRole('button', { name: '夜间' }).click()
  await expect(h.page.getByRole('button', { name: '日间' })).toBeVisible()
  await expect
    .poll(() => h.page.locator('.reader__page').evaluate((node) => getComputedStyle(node).backgroundColor))
    .toBe('rgb(27, 25, 22)')
  await expect
    .poll(() => {
      const chapter = h.page.frames().find((frame) => frame !== h.page.mainFrame())
      return chapter?.evaluate(() => getComputedStyle(document.body).backgroundColor)
    })
    .toBe('rgb(27, 25, 22)')

  await h.page.getByRole('button', { name: '日间' }).click()
  await expect
    .poll(() => {
      const chapter = h.page.frames().find((frame) => frame !== h.page.mainFrame())
      return chapter?.evaluate(() => getComputedStyle(document.body).backgroundColor)
    })
    .toBe('rgb(255, 253, 249)')

  // 两套样式会留在同一个章节里，多次来回切换也必须只有当前主题生效。
  for (const dark of [true, false, true, false]) {
    await h.page.getByRole('button', { name: dark ? '夜间' : '日间' }).click()
    await expect.poll(() => h.page.frames().find((frame) => frame !== h.page.mainFrame())
      ?.evaluate(() => getComputedStyle(document.body).backgroundColor))
      .toBe(dark ? 'rgb(27, 25, 22)' : 'rgb(255, 253, 249)')
    await expect.poll(() => chapter.evaluate(() => {
      const p = getComputedStyle(document.querySelector('p')!)
      return { color: p.color, background: p.backgroundColor,
        rootBackground: getComputedStyle(document.documentElement).backgroundColor }
    })).toEqual(dark
      ? { color: 'rgb(242, 235, 225)', background: 'rgba(0, 0, 0, 0)', rootBackground: 'rgb(27, 25, 22)' }
      : { color: 'rgb(0, 0, 0)', background: 'rgb(255, 255, 255)', rootBackground: 'rgb(255, 253, 249)' })
  }
  expect(await countRules()).toBe(rulesBefore)
  await expect(h.page.getByTestId('page-indicator')).toHaveText(indicator)
  await h.page.getByTestId('toggle-theme').click()
  await h.page.getByTestId('toggle-toc').click()
  await h.page.getByRole('button', { name: '第二章 正文', exact: true }).click()
  await expect.poll(() => h.page.frames().find((frame) => frame !== h.page.mainFrame())
    ?.evaluate(() => getComputedStyle(document.body).backgroundColor))
    .toBe('rgb(27, 25, 22)')
  await h.page.getByTestId('toggle-theme').click()
  await expect.poll(() => h.page.frames().find((frame) => frame !== h.page.mainFrame())
    ?.evaluate(() => getComputedStyle(document.body).backgroundColor))
    .toBe('rgb(255, 253, 249)')
})

test('书签会显示在目录中并跨重启保留,再次点击可删除', async () => {
  const first = await launch()
  await importFixture(first)
  await first.page.getByTestId('book-card').first().click()
  await expect(first.page.getByTestId('page-indicator')).not.toContainText('正在计算', {
    timeout: 60_000
  })

  const toggle = first.page.getByTestId('bookmark-toggle')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await first.page.getByTestId('toggle-toc').click()
  await expect(first.page.getByTestId('bookmark-entry')).toHaveCount(1)
  await first.app.close()

  const second = await launch(first.userData)
  await second.page.getByTestId('book-card').first().click()
  await expect(second.page.getByTestId('bookmark-toggle')).toHaveAttribute('aria-pressed', 'true', {
    timeout: 30_000
  })
  await second.page.getByTestId('toggle-toc').click()
  await expect(second.page.getByTestId('bookmark-entry')).toHaveCount(1)
  await second.page.getByTestId('toggle-toc').click()
  await second.page.getByTestId('bookmark-toggle').click()
  await expect(second.page.getByTestId('bookmark-toggle')).toHaveAttribute('aria-pressed', 'false')
})

test('目录可直接删除其他页的书签，不跳页；失败保留记录可重试，删除跨重启生效', async () => {
  const h = await launch()
  await importFixture(h)
  await h.page.getByTestId('book-card').first().click()
  await waitForLocationsReady(h)
  await h.page.getByTestId('bookmark-toggle').click()
  await h.page.getByTestId('toggle-toc').click()
  await h.page.getByRole('button', { name: '第二章' }).click()
  await waitForStableIndicator(h)
  await h.page.getByTestId('bookmark-toggle').click()
  await h.page.getByTestId('toggle-toc').click()
  await expect(h.page.getByTestId('bookmark-entry')).toHaveCount(2)
  const before = await waitForStableIndicator(h)
  await h.app.evaluate(({ ipcMain }) => {
    const handler = (ipcMain as any)._invokeHandlers.get('bookmarks:delete')
    let fail = true
    ipcMain.removeHandler('bookmarks:delete')
    ipcMain.handle('bookmarks:delete', (...args: unknown[]) => {
      if (fail) { fail = false; throw new Error('test disk failure') }
      return handler(...args)
    })
  })
  const removeFirst = h.page.getByRole('button', { name: '删除书签：第一章 开端', exact: true })
  await removeFirst.click()
  await expect(h.page.getByTestId('settings-error')).toContainText('书签删除失败')
  await expect(h.page.getByTestId('bookmark-entry')).toHaveCount(2)
  await removeFirst.click()
  await expect(h.page.getByTestId('bookmark-entry')).toHaveCount(1)
  await expect(h.page.getByTestId('toc')).toBeVisible()
  await expect(h.page.getByTestId('bookmark-toggle')).toHaveAttribute('aria-pressed', 'true')
  expect(await waitForStableIndicator(h)).toBe(before)
  await h.page.getByTestId('bookmark-delete').click()
  await expect(h.page.getByTestId('bookmark-entry')).toHaveCount(0)
  await expect(h.page.getByTestId('bookmark-toggle')).toHaveAttribute('aria-pressed', 'false')
  await h.app.close()
  const restarted = await launch(h.userData)
  await restarted.page.getByTestId('book-card').first().click()
  await waitForLocationsReady(restarted)
  await restarted.page.getByTestId('toggle-toc').click()
  await expect(restarted.page.getByTestId('bookmark-entry')).toHaveCount(0)
})

test('最小窗口收起对话栏会真正释放阅读空间并可再次展开', async () => {
  const h = await launch()
  await h.page.setViewportSize({ width: 900, height: 600 })
  await importFixture(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()

  const pageBefore = await h.page.getByTestId('reader-page').boundingBox()
  const frameBefore = await h.page.locator('[data-testid="reader-page"] iframe').boundingBox()
  const positionBefore = await waitForStableIndicator(h)
  expect(positionBefore).toMatch(/约第 1 \/ \d+ 页/)
  await h.page.getByRole('button', { name: '收起侧边栏' }).click()
  const sidebarCollapsed = await h.page.getByTestId('sidebar').boundingBox()
  const pageAfter = await h.page.getByTestId('reader-page').boundingBox()
  expect(sidebarCollapsed?.width).toBeLessThanOrEqual(50)
  expect(pageAfter!.width).toBeGreaterThan(pageBefore!.width + 200)
  await expect.poll(async () => (
    await h.page.locator('[data-testid="reader-page"] iframe').boundingBox()
  )?.width ?? 0).toBeGreaterThan(frameBefore!.width + 200)
  const positionAfter = await waitForStableIndicator(h)
  const totalOf = (value: string): number => Number(/\/ (\d+) 页/.exec(value)?.[1] ?? 0)
  expect(totalOf(positionAfter)).toBeLessThan(totalOf(positionBefore))

  await h.page.getByRole('button', { name: '展开侧边栏' }).click()
  await expect(h.page.getByRole('button', { name: '收起侧边栏' })).toBeVisible()
  expect((await h.page.getByTestId('sidebar').boundingBox())!.width).toBeGreaterThanOrEqual(280)
  await expect(h.page.getByTestId('page-indicator')).toHaveText(positionBefore)
})

test('删除书之后书架恢复空状态,重启也不会把它带回来', async () => {
  const h = await launch()
  await importFixture(h)
  await expect(h.page.getByTestId('book-card')).toHaveCount(1)

  // 删除按钮平时靠 hover 才会显示(见 theme.css 里 .book-card__delete 的
  // opacity 规则),但它本来就一直在 DOM 里,Playwright 点隐藏但存在的元素
  // 不需要真的先触发 hover。点删除按钮应该只弹出确认框,不应该直接把书删掉,
  // 也不应该顺带触发卡片本身的 onClick 把书打开。
  await h.page.getByTestId('delete-book').click()
  await expect(h.page.getByTestId('reader-page')).toHaveCount(0)

  const confirmDialog = h.page.getByTestId('confirm-delete')
  await expect(confirmDialog).toBeVisible()
  await expect(confirmDialog).toContainText('测试之书')

  // 先点取消:书应该还在,确认框应该消失。
  await h.page.getByRole('button', { name: '取消' }).click()
  await expect(confirmDialog).toHaveCount(0)
  await expect(h.page.getByTestId('book-card')).toHaveCount(1)

  // 再走一次真正的删除。
  await h.page.getByTestId('delete-book').click()
  await h.page.getByTestId('confirm-delete-yes').click()
  await expect(h.page.getByTestId('confirm-delete')).toHaveCount(0)
  await expect(h.page.getByText('书架是空的')).toBeVisible()
  await expect(h.page.getByTestId('book-card')).toHaveCount(0)

  await h.app.close()

  // 重启之后,删掉的书不应该因为某种缓存或者没落库而又冒出来。
  const second = await launch(h.userData)
  await expect(second.page.getByText('书架是空的')).toBeVisible()
  await expect(second.page.getByTestId('book-card')).toHaveCount(0)
})

// --- 以下八条覆盖划选与高亮(Task 8):它们只能在真实 EPUB + 真实 iframe 里跑,
// 单元测试那边的假引擎碰不到 epub.js 的选区、标注和 marks-pane。 ---

test('没有人消费划选时,拖选出来的文字不会被清掉', async () => {
  const h = await launch()
  await importFixture(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)

  // 这条用例里没有任何人消费划选,画不出高亮,所以不要求补发的那一下落在高亮里。
  await slowDragSelectInChapter(h, { clickLandsOnHighlight: false })
  // epub.js 那边的防抖是 250 毫秒,等得比它久,确保"到点之后会不会被清掉"已经发生过。
  await h.page.waitForTimeout(800)

  expect(
    (await chapterSelectionText(h)).trim().length,
    '侧边栏还没接进来,页面上没有任何人订阅划选;这时候把浏览器选区清掉,用户拖选一段话只会看到它自己消失,连复制都做不到'
  ).toBeGreaterThan(0)
})

test('一次拖选只留下一段引用和一块高亮——中途停住也不会变成两段', async () => {
  const h = await launch()
  await importFixture(h)
  await enableSelectionStore(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)

  await slowDragSelectInChapter(h)
  // epub.js 的 selected 是从最后一次选区变化起算 250 毫秒,等够久让"松手之后还会不会
  // 再补一段"这件事有机会发生,否则第二段还没冒出来就断言,红不了也说明不了问题。
  await h.page.waitForTimeout(1200)

  expect(
    await chapterQuotes(h),
    '拖到一半停住会让 epub.js 在鼠标还按着的时候先发一次 selected,如果那一次就当成了一次划选,松手后的完整范围会再进来一段,两段文字一长一短、互相重叠'
  ).toHaveLength(1)
  await expect(chapterHighlights(h)).toHaveCount(1)
  const chip = h.page.getByTestId('quote-chip')
  const translate = h.page.getByTestId('quote-translate')
  await expect(translate).toBeHidden()
  await chip.hover()
  await expect(translate).toBeVisible()
  const chipBox = await chip.boundingBox()
  const translateBox = await translate.boundingBox()
  expect(translateBox!.y + translateBox!.height).toBeLessThanOrEqual(chipBox!.y + 3)
})

test('松手之后浏览器补发的那一下 click 不会把刚画出来的高亮连同引用一起抹掉', async () => {
  const h = await launch()
  await importFixture(h)
  await enableSelectionStore(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)

  // slowDragSelectInChapter 的最后一步就是在松手那个点上补发一次 click ——
  // 真人拖选之后浏览器一定会补这一下。
  await slowDragSelectInChapter(h)

  expect(
    await chapterQuotes(h),
    '松手那一刻已经把这段文字变成引用、在同一片文字上画好了高亮,紧跟着补发的那一下 click 正落在这块新高亮里;marks-pane 按坐标把它转给高亮矩形,矩形上挂的正是「点它就取消」的回调,于是每一次普通的拖选都是画出来又立刻被自己抹掉'
  ).toHaveLength(1)
  await expect(chapterHighlights(h)).toHaveCount(1)

  // 吞掉的必须只有紧跟着的那一下。过一会儿真去点这块高亮,它还得取消得掉——
  // 否则"不被自己抹掉"就变成了"永远点不掉"。
  await clickChapterHighlight(h)
  await expect(chapterHighlights(h)).toHaveCount(0)
  expect(await chapterQuotes(h)).toHaveLength(0)
})

test('页面上已经有一块高亮之后再拖选一次,新画出来的那块同样不会被补发的 click 抹掉', async () => {
  const h = await launch()
  await importFixture(h)
  await enableSelectionStore(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)

  // 第一次拖选。marks-pane 的那层转发是画第一块高亮的时候才挂到章节文档上的
  // (epub.js 的 IframeView.highlight() 里 pane 是懒建的),在这之前它根本不存在。
  await slowDragSelectInChapter(h)
  await expect(chapterHighlights(h)).toHaveCount(1)

  // 第二次拖选另一片文字。**这一次才真正分得出捕获阶段和注册顺序**:marks-pane 的
  // 转发早就挂在文档上了,而引擎那份吞噬是在这一次松手时才挂上去的,注册顺序排在
  // 它后面。引擎要是挂在冒泡阶段,谁先注册谁先跑,marks-pane 会先收到补发的这一下
  // click,按坐标转给刚画出来的那块高亮,把它连同引用一起取消掉;挂在捕获阶段,
  // document 的捕获排在整条传播路径最前面,和注册顺序无关,引擎才稳赢。
  // 第一次拖选那几条用例证不到这一点:那时候引擎的监听本来就是文档上唯一的一个,
  // 换成冒泡阶段照样全绿。
  await dragSelectAcrossParagraphs(h)

  expect(
    await chapterQuotes(h),
    '页面上已经有高亮时,marks-pane 的转发比引擎的吞噬先注册;只有挂在捕获阶段才轮得到引擎先处理这一下 click,否则第二次拖选画出来就被自己抹掉'
  ).toHaveLength(2)
  await expect(chapterHighlights(h)).toHaveCount(2)
})

test('拖选一句话会画出高亮,点一下这块高亮就取消掉', async () => {
  const h = await launch()
  await importFixture(h)
  await enableSelectionStore(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)

  await slowDragSelectInChapter(h)

  const highlight = chapterHighlights(h)
  await expect(highlight).toHaveCount(1)
  expect((await chapterQuotes(h))[0]?.text).toBe('开端的第2段。这是一段用于测试分页与划选的正文,')
  // 配色是画在 <g> 元素的属性上的(marks-pane 把传进去的 styles 原样 setAttribute
  // 到这个元素上),不是给文字加背景色。
  await expect(highlight).toHaveAttribute('fill', '#f2c14e')
  // 选区留着(不然 Ctrl+C 复制不出东西),但已经被标记成"不上色":
  // 原生的蓝色选中块不会再压在自定义高亮上面。
  expect((await chapterSelectionText(h)).length).toBeGreaterThan(0)

  await clickChapterHighlight(h)

  await expect(highlight).toHaveCount(0)
  expect(await chapterQuotes(h)).toHaveLength(0)
})

test('划选跨两段的一片文字,高亮画成好几块矩形,点其中一块照样取消得掉', async () => {
  const h = await launch()
  await importFixture(h)
  await enableSelectionStore(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)

  await dragSelectAcrossParagraphs(h)
  await expect(chapterHighlights(h)).toHaveCount(1)

  // marks-pane 每行画一个矩形(marks.js 的 Highlight.render 遍历 getClientRects),
  // 跨了段就不止一个。这一条同时钉住了辅助函数瞄的是哪儿:它必须瞄其中一行的矩形,
  // 而不是整块高亮的外接框中心——后者在不止一行的高亮上会落在两行之间的缝里,
  // marks-pane 逐行那一关过不了,点下去什么也不会发生,看上去却像是"取消高亮坏了"。
  expect(await chapterHighlightLines(h)).toBeGreaterThan(1)

  await clickChapterHighlight(h, 1)

  await expect(chapterHighlights(h)).toHaveCount(0)
  expect(await chapterQuotes(h)).toHaveLength(0)
})

test('拖选一段整个落在书内链接里的文字,书不会跳走,那个链接本身照样还点得动', async () => {
  const h = await launch()
  await importLinkedFixture(h)
  await enableSelectionStore(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)

  await dragSelectInsideChapterLink(h)
  // 留出足够的时间让"真跳走了"这件事有机会发生完,否则还没跳完就断言,红不了。
  await h.page.waitForTimeout(800)

  expect(
    await chapterBodyText(h),
    '这一下 click 的目标是按下点和松开点的共同祖先,也就是这个 <a> 本身。只 stopImmediatePropagation 挡得住 epub.js 挂在链接上的那个拦截(它是个监听器),挡不住浏览器自己的默认跳转(它不是监听器):章节 iframe 会自己跳到链接指向的原始文档,正文没了、epub.js 的视图状态和屏幕上的东西对不上,界面上除了退回书架没有别的出路'
  ).toContain('交叉引用的第1段')
  expect(await chapterQuotes(h)).toHaveLength(1)
  await expect(chapterHighlights(h)).toHaveCount(1)
  await expect(h.page.getByTestId('reader-foot')).toContainText('第一章 交叉引用')

  // 吞掉的只有紧挨着松手的那一下。过一会儿真去点这个链接(高亮正盖在它上面,
  // 点的就是同一片地方),epub.js 自己那套书内跳转必须还在:页脚章节名跟着变成
  // 第二章,说明走的是它的 display(),而不是 iframe 自己跳到原始文档。
  await clickChapterHighlight(h)
  await expect(h.page.getByTestId('reader-foot')).toContainText('第二章 被引到的那一章', {
    timeout: 20_000
  })
})

test('松手之后选区还留着,Ctrl+C 能把这段文字复制走', async () => {
  const h = await launch()
  await importFixture(h)
  await enableSelectionStore(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)

  await slowDragSelectInChapter(h)
  await expect(chapterHighlights(h)).toHaveCount(1)

  // 一、选区还在。以前松手就 removeAllRanges(),浏览器手里没有选区,Ctrl+C 什么也拿不到;
  // 这条断言钉住的正是"复制的前提",它一旦红了,上面那套功能就等于不存在。
  const selected = (await chapterSelectionText(h)).trim()
  expect(selected, '松手之后选区必须还在,否则 Ctrl+C 复制不出任何东西').not.toBe('')

  // 二、选区还在,但不再上色:章节文档被标成 quiet,样式表里把 ::selection 画成透明。
  const paint = await h.page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('[data-testid="reader-page"] iframe')
    const doc = frame?.contentDocument
    if (!doc) return null
    return {
      className: doc.documentElement.className,
      style: doc.getElementById('mowen-selection-style')?.textContent ?? ''
    }
  })
  expect(paint?.className, '选区要留着,得先标成"不上色"').toContain('mowen-quiet-selection')
  expect(paint?.style).toContain('background-color: transparent')

  // 三、真的按一次 Ctrl+C,再从主进程剪贴板读回来。
  // 程序化 focus 不会动选区(只有点击才会把选区收成光标),所以这里可以先把焦点
  // 送进章节文档再按键——按键必须落到"手里握着选区"的那份文档上才会真的复制。
  await h.page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('[data-testid="reader-page"] iframe')
    frame?.contentWindow?.focus()
  })
  await h.page.keyboard.press('Control+c')
  const clipboard = await h.app.evaluate(({ clipboard }) => clipboard.readText())
  expect(clipboard, 'Ctrl+C 之后剪贴板里应该有这段正文').toContain(selected.slice(0, 8))
})

test('换主题时高亮按新配色重画,既不消失也不会叠成两块,点一下照样取消得掉', async () => {
  const h = await launch()
  await importFixture(h)
  await enableSelectionStore(h)
  await h.page.getByTestId('book-card').first().click()
  await h.page.getByTestId('reader-page').waitFor()
  await waitForLocationsReady(h)

  await slowDragSelectInChapter(h)
  const highlight = chapterHighlights(h)
  await expect(highlight).toHaveCount(1)
  await expect(highlight).toHaveAttribute('fill', '#f2c14e')

  await h.page.getByRole('button', { name: '夜间' }).click()
  await expect(h.page.getByRole('button', { name: '日间' })).toBeVisible()

  // 高亮的配色是创建那一刻写死在 SVG 属性上的,不会跟着主题走。浅色那块正片叠底的
  // 黄色落到夜间的深色背景上会被压得几乎看不见——用户选了几句话顺手点了「夜间」,
  // 选中标记就没了,但引用其实还在列表里。所以换主题要按新配色重画一遍,而且只能
  // 有一块:重画前没把旧的那层抹掉的话,marks-pane 上会留下一层再也摸不到的矩形。
  await expect(highlight).toHaveCount(1)
  await expect(highlight).toHaveAttribute('fill', '#7aa2f7')
  expect(await chapterQuotes(h)).toHaveLength(1)

  // 重画必须把原来的点击回调原样再传进去,否则重画出来的高亮点了不取消。
  await clickChapterHighlight(h)
  await expect(highlight).toHaveCount(0)
  expect(await chapterQuotes(h)).toHaveLength(0)
})
