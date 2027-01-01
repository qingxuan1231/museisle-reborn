import { BrowserWindow, ipcMain, screen, type IpcMainEvent } from 'electron'
import { IPC_CHANNELS, type TooltipPayload } from '@shared/ipc'

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function safeCssColor(value: string, fallback: string): string {
  return /^[#(),.%\sa-zA-Z0-9-]+$/.test(value) ? value : fallback
}

function buildTooltipHtml(payload: TooltipPayload): string {
  const background = safeCssColor(payload.colors.background, '#ffffff')
  const border = safeCssColor(payload.colors.border, '#d7dbe2')
  const color = safeCssColor(payload.colors.color, '#1f2328')
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; background: transparent; overflow: hidden; }
  body { padding: 8px; width: fit-content; height: fit-content; }
  #tip {
    display: inline-block;
    box-sizing: border-box;
    max-width: 300px;
    padding: 6px 10px;
    border-radius: 10px;
    border: 1px solid ${border};
    background: ${background};
    color: ${color};
    font-family: "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
    font-size: 11.5px;
    line-height: 1.45;
    font-weight: 500;
    letter-spacing: 0;
    white-space: pre-line;
    word-break: break-word;
    overflow-wrap: anywhere;
  }
</style>
</head>
<body><div id="tip">${escapeHtml(payload.text)}</div></body>
</html>`
}

/**
 * Renders styled hover tooltips in a small always-on-top transparent window. A fresh window is
 * created for each shown tooltip so the first painted frame always contains the new text (never
 * flashes the previous tooltip), and it is never covered by native Muse WebContentsViews.
 */
export class TooltipWindowManager {
  private win: BrowserWindow | null = null
  private seq = 0

  register(): void {
    ipcMain.on(IPC_CHANNELS.ui.tooltipShow, this.handleShow)
    ipcMain.on(IPC_CHANNELS.ui.tooltipHide, this.handleHide)
  }

  dispose(): void {
    ipcMain.removeListener(IPC_CHANNELS.ui.tooltipShow, this.handleShow)
    ipcMain.removeListener(IPC_CHANNELS.ui.tooltipHide, this.handleHide)
    this.seq += 1
    if (this.win && !this.win.isDestroyed()) this.win.destroy()
    this.win = null
  }

  private handleShow = (event: IpcMainEvent, rawPayload: unknown): void => {
    if (!rawPayload || typeof rawPayload !== 'object') return
    const payload = rawPayload as TooltipPayload
    if (typeof payload.text !== 'string' || !payload.text.trim() || !payload.anchor || !payload.colors) {
      return
    }
    void this.show(event, payload)
  }

  private handleHide = (): void => {
    this.seq += 1
    if (this.win && !this.win.isDestroyed()) {
      this.win.hide()
    }
  }

  private createWindow(): BrowserWindow {
    const win = new BrowserWindow({
      width: 380,
      height: 220,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      focusable: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    })
    win.setIgnoreMouseEvents(true, { forward: true })
    win.setAlwaysOnTop(true, 'pop-up-menu')
    return win
  }

  private async show(event: IpcMainEvent, payload: TooltipPayload): Promise<void> {
    const senderWin = BrowserWindow.fromWebContents(event.sender)
    if (!senderWin || senderWin.isDestroyed()) return
    const mySeq = ++this.seq

    if (this.win && !this.win.isDestroyed()) this.win.destroy()
    const win = this.createWindow()
    this.win = win

    try {
      const html = buildTooltipHtml(payload)
      const dataUrl = `data:text/html;charset=utf-8;base64,${Buffer.from(html, 'utf8').toString('base64')}`
      await win.loadURL(dataUrl)
      if (mySeq !== this.seq || win.isDestroyed()) return

      const size = (await win.webContents.executeJavaScript(
        `(() => {
          const rect = document.getElementById('tip').getBoundingClientRect();
          return { width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
        })()`,
        false
      )) as { width?: number; height?: number }
      if (mySeq !== this.seq || win.isDestroyed()) return

      const tipWidth = Math.max(24, Number(size.width) || 0)
      const tipHeight = Math.max(18, Number(size.height) || 0)
      const winWidth = tipWidth + 16
      const winHeight = tipHeight + 16

      const contentBounds = senderWin.getContentBounds()
      const anchorLeft = contentBounds.x + payload.anchor.left
      const anchorTop = contentBounds.y + payload.anchor.top
      const anchorWidth = payload.anchor.width
      const anchorBottom = anchorTop + payload.anchor.height
      let x = Math.round(anchorLeft + anchorWidth / 2 - winWidth / 2)
      let y = Math.round(anchorTop - winHeight + 4)

      const display = screen.getDisplayMatching({
        x: Math.round(anchorLeft),
        y: Math.round(anchorTop),
        width: Math.max(1, anchorWidth),
        height: Math.max(1, payload.anchor.height)
      })
      const work = display.workArea
      if (y < work.y) y = Math.round(anchorBottom - 4)
      if (y + winHeight > work.y + work.height) {
        y = Math.max(work.y, Math.round(work.y + work.height - winHeight))
      }
      x = Math.max(work.x, Math.min(x, work.x + work.width - winWidth))

      win.setBounds({ x, y, width: winWidth, height: winHeight })
      if (mySeq === this.seq && !win.isDestroyed()) {
        win.showInactive()
      }
    } catch {
      if (!win.isDestroyed()) win.destroy()
      if (this.win === win) this.win = null
    }
  }
}
