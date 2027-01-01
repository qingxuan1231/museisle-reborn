import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, CheckCircle2, Download, ExternalLink, Loader2, X } from 'lucide-react'
import type { UpdateCheckResult, UpdateDownloadProgress } from '@shared/ipc'
import { APP_DOWNLOAD_LINE_OPTIONS, APP_RELEASES_URL, APP_REPO_URL, APP_VERSION_LABEL } from '@shared/appMeta'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { useAppStore } from '@/store/useAppStore'

interface UpdateModalProps {
  open: boolean
  onClose: () => void
}

type Stage =
  | 'checking'
  | 'check_failed'
  | 'no_release'
  | 'ready'
  | 'downloading'
  | 'downloaded'
  | 'install_started'
  | 'download_failed'
  | 'install_failed'

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '未知大小'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function UpdateModal({ open, onClose }: UpdateModalProps) {
  const pushToast = useAppStore((s) => s.pushToast)
  const [stage, setStage] = useState<Stage>('checking')
  const [check, setCheck] = useState<UpdateCheckResult | null>(null)
  const [progress, setProgress] = useState<UpdateDownloadProgress | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /** Download line choice: 'auto' = domestic mirrors first, GitHub official as fallback. */
  const [lineId, setLineId] = useState('auto')
  const stageRef = useRef<Stage>('checking')
  stageRef.current = stage

  const runCheck = useCallback(async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setStage('checking')
    setError(null)
    setProgress(null)
    setCheck(null)
    try {
      const result = await api.app.updateCheck()
      setCheck(result)
      if (result.status === 'no_release') {
        setStage('no_release')
        setError(result.message ?? '项目仓库尚未发布 Release')
      } else if (result.status === 'error') {
        setStage('check_failed')
        setError(result.message ?? '检查更新失败')
      } else {
        setStage('ready')
      }
    } catch (err) {
      setStage('check_failed')
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    if (!open) return
    setLineId('auto')
    const api = getMuseIsleApi()
    const unsubscribe = api?.events.onUpdateProgress((payload) => {
      setProgress(payload)
      if (payload.phase === 'downloading') {
        setStage('downloading')
      } else if (payload.phase === 'ready') {
        setError(null)
        setStage('downloaded')
      } else if (payload.phase === 'cancelled') {
        setProgress(null)
        setStage('ready')
      } else if (payload.phase === 'error') {
        const current = stageRef.current
        if (current === 'downloading' || current === 'downloaded') {
          setError(payload.message ?? '下载失败')
          setStage('download_failed')
        }
      }
    })
    void runCheck()
    return () => {
      unsubscribe?.()
    }
  }, [open, runCheck])

  const handleStartDownload = useCallback(async () => {
    const api = getMuseIsleApi()
    if (!api || !check?.downloadUrl || !check.assetName) return
    setError(null)
    setProgress({
      phase: 'downloading',
      receivedBytes: 0,
      totalBytes: check.assetSize,
      percent: 0
    })
    setStage('downloading')
    try {
      const result = await api.app.updateDownload(
        check.downloadUrl,
        check.assetName,
        check.assetSize,
        lineId
      )
      if (result.phase === 'ready') {
        setProgress(result)
        setStage('downloaded')
      } else if (result.phase === 'cancelled') {
        setProgress(null)
        setStage('ready')
      } else if (result.phase === 'error') {
        setProgress(null)
        setError(result.message ?? '下载失败')
        setStage('download_failed')
      }
    } catch (err) {
      setProgress(null)
      setError(err instanceof Error ? err.message : String(err))
      setStage('download_failed')
    }
  }, [check, lineId])

  const handleInstall = useCallback(async () => {
    const api = getMuseIsleApi()
    const filePath = progress?.filePath
    if (!api || !filePath) return
    setBusy(true)
    setError(null)
    try {
      const result = await api.app.updateInstall(filePath)
      if (result.started) {
        setStage('install_started')
        pushToast({
          tone: 'success',
          title: '安装程序已启动',
          detail: '按安装向导完成即可，安装完成后请重新打开 MuseIsle Reborn'
        })
      } else {
        setStage('install_failed')
        setError(result.error ?? '无法启动安装程序')
      }
    } catch (err) {
      setStage('install_failed')
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [progress?.filePath, pushToast])

  const handleClose = useCallback(() => {
    if (stage === 'downloading') {
      const api = getMuseIsleApi()
      void api?.app.updateCancel()
    }
    onClose()
  }, [onClose, stage])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        handleClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleClose, open])

  const openExternal = async (url: string) => {
    const api = getMuseIsleApi()
    if (!api) return
    try {
      const opened = await api.app.openExternal(url)
      if (!opened) pushToast({ tone: 'error', title: '无法打开链接', detail: `请手动复制：${url}` })
    } catch {
      pushToast({ tone: 'error', title: '无法打开链接', detail: `请手动复制：${url}` })
    }
  }

  if (!open) return null

  const percent =
    progress?.percent ??
    (progress?.totalBytes && progress.receivedBytes !== undefined
      ? Math.min(99, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
      : 0)
  const isUpToDate = check?.status === 'up_to_date'
  const localNewer = isUpToDate && Boolean(check?.localNewer)

  return createPortal(
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-900/35 p-6 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="下载最新安装包"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleClose()
      }}
    >
      <div className="w-full max-w-[480px] overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl">
        <div className="flex items-center gap-2 border-b border-line px-5 py-3.5">
          <Download className="size-4 text-accent-500" />
          <h3 className="flex-1 text-[14px] font-semibold text-ink">下载最新安装包</h3>
          <button
            type="button"
            aria-label="关闭下载窗口"
            onClick={handleClose}
            className="press grid size-7 place-items-center rounded-lg text-ink-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4">
          {stage === 'checking' && (
            <div className="flex items-center gap-2.5 py-6 text-[13px] text-ink-secondary">
              <Loader2 className="size-4 animate-spin text-accent-500" />
              正在检查项目仓库的最新 Release…
            </div>
          )}

          {(stage === 'no_release' || stage === 'check_failed') && (
            <div className="flex items-start gap-2.5 rounded-xl border border-status-attention/30 bg-status-attention/10 px-3.5 py-3 text-[12.5px] leading-relaxed text-ink">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-attention" />
              <div className="space-y-1">
                <p className="font-medium">{stage === 'no_release' ? '暂无可下载的版本' : '检查更新失败'}</p>
                <p className="text-ink-secondary">{error ?? '请稍后重试。'}</p>
                {stage === 'no_release' && (
                  <p className="text-[11.5px] text-ink-muted">
                    仓库：{APP_REPO_URL}
                  </p>
                )}
              </div>
            </div>
          )}

          {(stage === 'ready' ||
            stage === 'downloading' ||
            stage === 'downloaded' ||
            stage === 'install_started' ||
            stage === 'download_failed' ||
            stage === 'install_failed') &&
            check && (
              <div className="space-y-3">
                <div className="rounded-xl border border-line bg-main px-3.5 py-3 text-[12.5px]">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-ink-muted">当前版本</span>
                    <span className="font-medium text-ink">{APP_VERSION_LABEL}</span>
                  </div>
                  {!localNewer && (
                    <div className="mt-1.5 flex items-center justify-between gap-3">
                      <span className="text-ink-muted">最新版本</span>
                      <span className="font-medium text-ink">
                        {check.tagName ?? check.latestVersion ?? '最新 Release'}
                      </span>
                    </div>
                  )}
                  {!localNewer && (
                    <>
                      <div className="mt-1.5 flex items-center justify-between gap-3">
                        <span className="text-ink-muted">安装包</span>
                        <span className="truncate text-right font-medium text-ink">{check.assetName}</span>
                      </div>
                      <div className="mt-1.5 flex items-center justify-between gap-3">
                        <span className="text-ink-muted">大小 / 发布时间</span>
                        <span className="text-ink-secondary">
                          {formatBytes(check.assetSize)}
                          {check.publishedAt ? ` · ${new Date(check.publishedAt).toLocaleDateString()}` : ''}
                        </span>
                      </div>
                    </>
                  )}
                </div>

                {stage === 'ready' && check.releaseNotes && !isUpToDate && (
                  <div
                    className="max-h-28 overflow-y-auto whitespace-pre-wrap rounded-xl border border-line bg-main px-3.5 py-2.5 text-[11.5px] leading-relaxed text-ink-secondary"
                    title="Release 说明"
                  >
                    {check.releaseNotes}
                  </div>
                )}

                {stage === 'ready' && isUpToDate && (
                  <div className="flex items-center gap-2.5 rounded-xl border border-status-online/30 bg-status-online/10 px-3.5 py-3 text-[12.5px] leading-relaxed text-ink">
                    <CheckCircle2 className="size-4 shrink-0 text-status-online" />
                    <p className="font-medium">当前为最新版本</p>
                  </div>
                )}

                {(stage === 'ready' || stage === 'download_failed') && !localNewer && (
                  <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-main px-3.5 py-2.5 text-[12px]">
                    <label htmlFor="update-download-line" className="shrink-0 text-ink-muted">
                      下载线路
                    </label>
                    <select
                      id="update-download-line"
                      value={lineId}
                      onChange={(event) => setLineId(event.target.value)}
                      className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 py-1.5 text-[12px] text-ink outline-none transition-colors focus:border-accent-500"
                    >
                      {APP_DOWNLOAD_LINE_OPTIONS.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {stage === 'downloading' && (
                  <div className="space-y-2 rounded-xl border border-line bg-main px-3.5 py-3">
                    <div className="flex items-center justify-between text-[12px]">
                      <span className="font-medium text-ink">正在下载安装包…</span>
                      <span className="tabular-nums text-ink-secondary">{percent}%</span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-hover">
                      <div
                        className="h-full rounded-full bg-accent-500 transition-[width] duration-150"
                        style={{ width: `${Math.max(2, percent)}%` }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11.5px] text-ink-muted tabular-nums">
                      <span>
                        {formatBytes(progress?.receivedBytes)} / {formatBytes(progress?.totalBytes ?? check.assetSize)}
                      </span>
                      <span>
                        线路：{progress?.line ?? '准备中'}
                        {progress?.totalAttempts && progress.totalAttempts > 1 && progress.attempt && progress.attempt > 1
                          ? `（第 ${progress.attempt}/${progress.totalAttempts} 条线路）`
                          : ''}
                      </span>
                    </div>
                  </div>
                )}

                {stage === 'downloaded' && (
                  <div className="flex items-start gap-2.5 rounded-xl border border-status-online/30 bg-status-online/10 px-3.5 py-3 text-[12.5px] leading-relaxed text-ink">
                    <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-status-online" />
                    <div>
                      <p className="font-medium">安装包已下载完成</p>
                      <p className="text-ink-secondary">
                        点击「立即安装」将启动安装程序（{progress?.message ?? check.assetName}）。
                      </p>
                    </div>
                  </div>
                )}

                {stage === 'install_started' && (
                  <div className="flex items-start gap-2.5 rounded-xl border border-status-online/30 bg-status-online/10 px-3.5 py-3 text-[12.5px] leading-relaxed text-ink">
                    <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-status-online" />
                    <div>
                      <p className="font-medium">安装程序已启动</p>
                      <p className="text-ink-secondary">
                        请按安装向导完成安装；安装完成后重新打开 MuseIsle Reborn 即可使用新版本。
                      </p>
                    </div>
                  </div>
                )}

                {(stage === 'download_failed' || stage === 'install_failed') && (
                  <div className="flex items-start gap-2.5 rounded-xl border border-status-error/30 bg-status-error/10 px-3.5 py-3 text-[12.5px] leading-relaxed text-ink">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-error" />
                    <div>
                      <p className="font-medium">{stage === 'install_failed' ? '启动安装程序失败' : '下载失败'}</p>
                      <p className="text-ink-secondary">{error ?? '请稍后重试。'}</p>
                    </div>
                  </div>
                )}
              </div>
            )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3">
          {stage === 'checking' && (
            <button
              type="button"
              onClick={handleClose}
              className="press rounded-xl border border-line bg-main px-3.5 py-2 text-[12.5px] font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink"
            >
              关闭
            </button>
          )}

          {stage === 'no_release' && (
            <>
              <button
                type="button"
                onClick={() => void openExternal(APP_REPO_URL)}
                className="press inline-flex items-center gap-1.5 rounded-xl border border-line bg-main px-3.5 py-2 text-[12.5px] font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink"
              >
                <ExternalLink className="size-4" />
                打开项目页
              </button>
              <button
                type="button"
                onClick={() => void openExternal(APP_RELEASES_URL)}
                className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-3.5 py-2 text-[12.5px] font-medium text-accent-fg shadow-soft transition-colors hover:bg-accent-700"
              >
                <ExternalLink className="size-4" />
                打开 Releases 页面
              </button>
            </>
          )}

          {stage === 'check_failed' && (
            <>
              <button
                type="button"
                onClick={handleClose}
                className="press rounded-xl border border-line bg-main px-3.5 py-2 text-[12.5px] font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink"
              >
                关闭
              </button>
              <button
                type="button"
                onClick={() => void runCheck()}
                className="press rounded-xl bg-accent-600 px-3.5 py-2 text-[12.5px] font-medium text-accent-fg shadow-soft transition-colors hover:bg-accent-700"
              >
                重试
              </button>
            </>
          )}

          {stage === 'ready' && (
            <>
              <button
                type="button"
                onClick={handleClose}
                className="press rounded-xl border border-line bg-main px-3.5 py-2 text-[12.5px] font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink"
              >
                关闭
              </button>
              {!localNewer && (
                <button
                  type="button"
                  onClick={() => void handleStartDownload()}
                  className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-3.5 py-2 text-[12.5px] font-medium text-accent-fg shadow-soft transition-colors hover:bg-accent-700"
                >
                  <Download className="size-4" />
                  {isUpToDate ? '重新下载并安装' : '开始下载'}
                </button>
              )}
            </>
          )}

          {stage === 'downloading' && (
            <button
              type="button"
              onClick={() => {
                const api = getMuseIsleApi()
                void api?.app.updateCancel()
              }}
              className="press rounded-xl border border-line bg-main px-3.5 py-2 text-[12.5px] font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink"
            >
              取消下载
            </button>
          )}

          {(stage === 'downloaded' || stage === 'download_failed' || stage === 'install_failed' || stage === 'install_started') && (
            <>
              <button
                type="button"
                onClick={handleClose}
                className="press rounded-xl border border-line bg-main px-3.5 py-2 text-[12.5px] font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink"
              >
                关闭
              </button>
              {stage === 'downloaded' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleInstall()}
                  className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-3.5 py-2 text-[12.5px] font-medium text-accent-fg shadow-soft transition-colors hover:bg-accent-700 disabled:opacity-60"
                >
                  {busy ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
                  立即安装
                </button>
              )}
              {stage === 'download_failed' && (
                <button
                  type="button"
                  onClick={() => void handleStartDownload()}
                  className={cn(
                    'press rounded-xl bg-accent-600 px-3.5 py-2 text-[12.5px] font-medium text-accent-fg shadow-soft transition-colors hover:bg-accent-700'
                  )}
                >
                  重新下载
                </button>
              )}
              {stage === 'install_failed' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleInstall()}
                  className="press rounded-xl bg-accent-600 px-3.5 py-2 text-[12.5px] font-medium text-accent-fg shadow-soft transition-colors hover:bg-accent-700 disabled:opacity-60"
                >
                  重试安装
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}