import { join } from 'node:path'
import { app, BrowserWindow, Menu, MenuItem, safeStorage, type WebContents } from 'electron'
import { abortAllChats, database, registerIpc } from './ipc'
import { attachReadingStats, registerReadingStats } from './reading-stats'
import { initDataDir } from './paths'
import { initSecrets } from './secrets'
import { attachOnlineLibrary } from './online-library'

// 改应用显示名不能顺带换掉用户数据目录，否则旧书库会像被清空一样。
// 保留 v0.1 起一直使用的目录；品牌名仍由下面的 setName 控制。
app.setPath('userData', process.env.READER_USER_DATA || join(app.getPath('appData'), 'ai-reader'))
app.setName('墨问')

/**
 * 右键菜单：复制、剪切、粘贴、全选。
 *
 * 这不是锦上添花，是"不用键盘也能拿到正文"的那条路。Windows / Linux 上应用菜单
 * 是空的（见下面 setApplicationMenu(null)），系统不会替我们提供任何入口；
 * 正文又跑在 epub.js / PDF 的 iframe 里，右键默认什么也不会弹。于是用户划完一段
 * 话，除了 Ctrl+C 没有任何办法把文字拿出去——一旦哪次复制没成功，就等于彻底拿不
 * 出去。补上这个菜单之后，至少还有一条看得见的入口。
 *
 * 只在真有可用动作时才弹：空白处右键不应该弹出一个全是灰条的菜单。
 */
function attachContextMenu(webContents: WebContents | undefined): void {
  if (!webContents) return
  webContents.on('context-menu', (_event, params) => {
    const hasSelection = params.selectionText.trim().length > 0
    const items: MenuItem[] = []
    if (params.isEditable) {
      items.push(new MenuItem({ label: '剪切', role: 'cut', enabled: params.editFlags.canCut }))
    }
    items.push(new MenuItem({ label: '复制', role: 'copy', enabled: hasSelection || params.editFlags.canCopy }))
    if (params.isEditable) {
      items.push(new MenuItem({ label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste }))
    }
    items.push(new MenuItem({ label: '全选', role: 'selectAll' }))
    if (!hasSelection && !params.isEditable) return
    Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(webContents) ?? undefined })
  })
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: '墨问',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  attachContextMenu(win.webContents)
  attachOnlineLibrary(win)
  attachReadingStats(win, database)

  if (!process.env.READER_E2E) win.once('ready-to-show', () => win.show())

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  }
}

void app.whenReady().then(() => {
  // Windows / Linux 不需要 Electron 自动生成的开发菜单；macOS 保留系统菜单和快捷键。
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null)
  if (!app.isPackaged && process.platform === 'darwin') {
    app.dock?.setIcon(join(process.cwd(), 'build/icon.png'))
  }
  if (!process.env.READER_USER_DATA) {
    initDataDir(app.getPath('userData'))
  }
  initSecrets(safeStorage)
  registerIpc()
  registerReadingStats(database)
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// 应用真正要退出时(不只是最后一个窗口被关掉——macOS 上关窗不等于退出应用,
// 停在 Dock 里的进程仍可能在继续一个用户已经看不到界面的流式请求)才中止
// 所有还在跑的模型请求。选 before-quit 而不是 window-all-closed:后者在
// macOS 上触发时应用并不会退出,过早中止会打断一个用户可能只是切到别的
// 窗口、稍后还会回来看结果的请求;before-quit 只在进程确实要终止时触发,
// 这时继续跑的请求已经没有意义——它的 fetch 会在进程退出时被操作系统
// 直接杀掉,不中止的话就是悄悄泄漏一个连接,而不是体面地收尾。
app.on('before-quit', () => {
  abortAllChats()
})
