import { useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Columns2,
  Languages,
  LoaderCircle,
  Lock,
  Pencil,
  Pin,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Users,
  X
} from 'lucide-react'
import type { AccountDownloadProgress } from '@shared/ipc'
import { clampMaxAccountsPerProxy, getSlotAssignedAccountIds } from '@shared/proxyPool'
import type { AccountRuntimeSnapshot, MuseAccount, ProxySlot } from '@shared/types'
import { MuseAvatar } from '@/components/common/BrandIcons'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { formatProxyBadge, getLiveStateMeta } from '@/lib/uiHelpers'
import { useAppStore } from '@/store/useAppStore'

interface MuseViewportHeaderProps {
  account: MuseAccount
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  slot: 'primary' | 'secondary'
  compact?: boolean
}

export function MuseViewportHeader({
  account,
  proxySlot,
  runtime,
  slot,
  compact = false
}: MuseViewportHeaderProps) {
  const updateAccount = useAppStore((s) => s.updateAccount)
  const openVisibilityModal = useAppStore((s) => s.openVisibilityModal)
  const toggleSplitView = useAppStore((s) => s.toggleSplitView)
  const splitViewEnabled = useAppStore((s) => s.splitViewEnabled)
  const setSecondaryAccount = useAppStore((s) => s.setSecondaryAccount)
  const quarantineAccount = useAppStore((s) => s.quarantineAccount)
  const settings = useAppStore((s) => s.settings)
  const pushToast = useAppStore((s) => s.pushToast)
  const acquireOverlayLock = useAppStore((s) => s.acquireOverlayLock)
  const downloads = useAppStore((s) => s.downloads)
  const locale = useAppStore((s) => s.settings.locale)

  const [editingNote, setEditingNote] = useState(false)
  const [draftNote, setDraftNote] = useState(account.roleNote)
  const [auditing, setAuditing] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [netPopoverOpen, setNetPopoverOpen] = useState(false)
  const [downloadPopoverOpen, setDownloadPopoverOpen] = useState(false)
  const [cancellingDownloads, setCancellingDownloads] = useState<Record<string, boolean>>({})
  const [translating, setTranslating] = useState(false)
  const [translationBusy, setTranslationBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const netPopoverRef = useRef<HTMLDivElement>(null)
  const downloadPopoverRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setDraftNote(account.roleNote)
    setNetPopoverOpen(false)
    setDownloadPopoverOpen(false)
  }, [account.roleNote, account.id])

  useEffect(() => {
    let active = true
    const api = getMuseIsleApi()
    if (!api) return
    void api.views
      .getTranslationStates()
      .then((states) => {
        if (active) setTranslating(Boolean(states[account.id]))
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [account.id])

  useEffect(() => {
    if (!editingNote && !netPopoverOpen && !downloadPopoverOpen) return
    return acquireOverlayLock()
  }, [editingNote, netPopoverOpen, downloadPopoverOpen, acquireOverlayLock])

  useEffect(() => {
    if (editingNote) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [editingNote])

  useEffect(() => {
    if (!netPopoverOpen) return
    const handleOutside = (e: MouseEvent) => {
      if (netPopoverRef.current && !netPopoverRef.current.contains(e.target as Node)) {
        setNetPopoverOpen(false)
      }
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNetPopoverOpen(false)
    }
    window.addEventListener('mousedown', handleOutside)
    window.addEventListener('keydown', handleEsc)
    return () => {
      window.removeEventListener('mousedown', handleOutside)
      window.removeEventListener('keydown', handleEsc)
    }
  }, [netPopoverOpen])

  useEffect(() => {
    if (!downloadPopoverOpen) return
    const handleOutside = (e: MouseEvent) => {
      if (downloadPopoverRef.current && !downloadPopoverRef.current.contains(e.target as Node)) {
        setDownloadPopoverOpen(false)
      }
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDownloadPopoverOpen(false)
    }
    window.addEventListener('mousedown', handleOutside)
    window.addEventListener('keydown', handleEsc)
    return () => {
      window.removeEventListener('mousedown', handleOutside)
      window.removeEventListener('keydown', handleEsc)
    }
  }, [downloadPopoverOpen])

  const accountDownloads = downloads.filter((entry) => entry.accountId === account.id)
  useEffect(() => {
    if (accountDownloads.length === 0) setDownloadPopoverOpen(false)
  }, [accountDownloads.length])

  const activeDownloads = accountDownloads.filter((entry) => entry.state === 'progressing')
  const activeDownloadTotal = activeDownloads.reduce((sum, item) => sum + Math.max(0, item.totalBytes), 0)
  const activeDownloadReceived = activeDownloads.reduce(
    (sum, item) => sum + Math.max(0, item.receivedBytes),
    0
  )
  const downloadAggregatePercent =
    activeDownloads.length > 0 && activeDownloadTotal > 0
      ? Math.min(100, Math.round((activeDownloadReceived / activeDownloadTotal) * 100))
      : undefined
  const focusDownload = activeDownloads.at(-1) ?? accountDownloads.at(-1)
  const focusDownloadStateText =
    focusDownload?.state === 'completed'
      ? '已完成'
      : focusDownload?.state === 'cancelled'
        ? '已取消'
        : focusDownload?.state === 'interrupted'
          ? '下载中断'
          : ''

  const cancelDownload = async (downloadId: string): Promise<void> => {
    const api = getMuseIsleApi()
    if (!api || cancellingDownloads[downloadId]) return
    setCancellingDownloads((prev) => ({ ...prev, [downloadId]: true }))
    try {
      await api.views.cancelDownload(account.id, downloadId)
    } finally {
      setCancellingDownloads((prev) => ({ ...prev, [downloadId]: false }))
    }
  }

  const liveMeta = getLiveStateMeta(runtime?.liveState, account.health, locale)
  const isLoading = reloading || runtime?.liveState === 'connecting'
  const isLoadError = !isLoading && runtime?.liveState === 'error'
  const proxyBadge = formatProxyBadge(account, proxySlot, runtime)
  const isStandalone = account.visibility === 'standalone'
  const maxAccountsPerProxy = clampMaxAccountsPerProxy(settings.isolation.maxAccountsPerProxy)
  const slotAssignedCount = proxySlot ? getSlotAssignedAccountIds(proxySlot).length : 0
  const relayActive =
    runtime?.network.relayActive ??
    Boolean(settings.isolation.relayProxyEnabled && settings.isolation.relayProxyUrl?.trim())
  const relayEndpoint =
    runtime?.network.relayEndpoint ||
    (settings.isolation.relayProxyEnabled ? settings.isolation.relayProxyUrl?.trim() : undefined)

  const commitNote = async () => {
    const trimmed = draftNote.trim()
    setEditingNote(false)
    if (trimmed !== account.roleNote) {
      await updateAccount(account.id, { roleNote: trimmed })
    }
  }

  const handleReload = async () => {
    const api = getMuseIsleApi()
    if (!api || reloading) return
    setReloading(true)
    try {
      // Reconnects if the proxy/bridge was fail-closed, explicitly re-navigates the page,
      // and refreshes exit IP / latency in the background.
      await api.views.reload(account.id)
    } catch (err) {
      pushToast({
        tone: 'error',
        title: `刷新失败 · ${account.name}`,
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setReloading(false)
    }
  }

  const handleToggleTranslation = async () => {
    const api = getMuseIsleApi()
    if (!api || translationBusy) return
    setTranslationBusy(true)
    try {
      const next = !translating
      const state = await api.views.setTranslation(account.id, next)
      setTranslating(state)
      pushToast({
        tone: 'success',
        title: state ? `已开启页面翻译 · ${account.name}` : `已恢复页面原文 · ${account.name}`,
        detail: state ? '目标语言跟随设置中的界面语言，新消息会自动翻译' : undefined
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '切换页面翻译失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setTranslationBusy(false)
    }
  }

  const handleAudit = async () => {
    const api = getMuseIsleApi()
    if (!api || auditing) return
    setAuditing(true)
    try {
      // Live probe: re-checks exit IP, country, latency and proxy health, then updates badges.
      const snapshot = await api.accounts.networkAudit(account.id)
      const ok = snapshot.proxyStatus === 'connected' || snapshot.proxyStatus === 'direct'
      pushToast({
        tone: ok ? 'success' : 'warning',
        title: `${ok ? '防泄漏体检' : '体检异常'} · ${account.name}`,
        detail:
          ok && snapshot.verifiedExitIp
            ? `出口 ${snapshot.verifiedExitIp} (${snapshot.verifiedCountry ?? '--'}) · 延迟 ${snapshot.latencyMs ?? '--'}ms${
                snapshot.relayActive ? ` · 经中转 ${snapshot.relayEndpoint ?? '已启用'}` : ''
              } · WebRTC/QUIC/DNS/CDP 正常`
            : snapshot.lastError || `状态：${snapshot.proxyStatus}`
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '网络体检异常',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setAuditing(false)
    }
  }

  const netDotClass =
    proxyBadge.tone === 'error'
      ? 'bg-status-error'
      : proxyBadge.tone === 'warning'
        ? 'bg-status-attention'
        : 'bg-status-online'

  return (
    <>
    <div className="relative z-10 flex h-[46px] shrink-0 items-center justify-between gap-2.5 border-b border-line bg-surface/95 px-3.5 backdrop-blur-md select-none">
      {(isLoading || isLoadError || activeDownloads.length > 0) && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden">
          {isLoading ? (
            <div className="loading-progress-bar h-full w-1/3 rounded-full bg-accent-600" />
          ) : isLoadError ? (
            <div className="h-full w-full bg-status-error/70" />
          ) : downloadAggregatePercent !== undefined ? (
            <div
              className="h-full rounded-full bg-accent-600 transition-[width] duration-200"
              style={{ width: `${Math.max(2, downloadAggregatePercent)}%` }}
            />
          ) : (
            <div className="loading-progress-bar h-full w-1/3 rounded-full bg-accent-600" />
          )}
        </div>
      )}
      {/* Left: Avatar + Account Name + Hairline Divider + Inline Editable Role Note */}
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <MuseAvatar
          accountId={account.id}
          name={account.name}
          avatar={account.avatar}
          size={24}
          statusDotClass={liveMeta.dotClass}
          statusTitle={liveMeta.label}
          isStandalone={isStandalone}
        />

        <span className="max-w-[148px] shrink-0 truncate text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
          {account.name}
        </span>

        <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-line-strong" />

        {editingNote ? (
          <div className="flex min-w-0 flex-1 max-w-[320px] items-center gap-1">
            <input
              ref={inputRef}
              value={draftNote}
              onChange={(e) => setDraftNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void commitNote()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setDraftNote(account.roleNote)
                  setEditingNote(false)
                }
              }}
              onBlur={() => void commitNote()}
              placeholder="添加角色分工备注（协调者选人依据）…"
              className="min-w-0 flex-1 rounded-[6px] border border-line-strong bg-surface px-2 py-0.5 text-[12px] text-ink shadow-hairline placeholder:text-ink-faint"
            />
            <button
              type="button"
              aria-label="保存备注"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void commitNote()}
              className="press-icon grid size-6 shrink-0 place-items-center rounded-[6px] text-status-online-ink hover:bg-hover"
            >
              <Check className="size-3.5" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              setDraftNote(account.roleNote)
              setEditingNote(true)
            }}
            title={account.roleNote || '点击添加该 Muse 的身份备注'}
            className="group/note flex min-w-0 max-w-[280px] items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-left text-[12px] text-ink-muted transition-colors hover:bg-sunken hover:text-ink-secondary"
          >
            <span className={cn('truncate', !account.roleNote && 'text-ink-faint')}>
              {account.roleNote || (compact ? '添加备注…' : '点击添加身份备注…')}
            </span>
            <Pencil className="size-3 shrink-0 text-ink-faint opacity-0 transition-opacity group-hover/note:opacity-100" />
          </button>
        )}
      </div>

      {/* Right: Compact Network Pill (with Popover) + Unified macOS Toolbar Controls */}
      <div className="flex shrink-0 items-center gap-1">
        {isLoading && (
          <span className="inline-flex h-[26px] items-center gap-1.5 rounded-full border border-line bg-sunken px-2.5 text-[11.5px] font-medium text-ink-secondary">
            <LoaderCircle className="loading-spin size-3.5 shrink-0 text-accent-600" />
            <span className="loading-pulse">正在加载页面…</span>
          </span>
        )}
        {isLoadError && (
          <span className="inline-flex h-[26px] items-center gap-1.5 rounded-full border border-status-error/30 bg-status-error/10 px-2.5 text-[11.5px] font-medium text-status-error-ink">
            <ShieldAlert className="size-3.5 shrink-0" />
            <span className="loading-pulse">加载失败 · 自动重试中</span>
          </span>
        )}
        {focusDownload && (
          <div ref={downloadPopoverRef} className="relative">
            <button
              type="button"
              onClick={() => {
                setNetPopoverOpen(false)
                setDownloadPopoverOpen((open) => !open)
              }}
              title={
                activeDownloads.length > 0
                  ? `正在下载 ${accountDownloads.length} 项，点击查看下载详情`
                  : `下载${focusDownloadStateText || '详情'}，点击查看`
              }
              className={cn(
                'press inline-flex h-[26px] max-w-[190px] items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] leading-none transition-colors',
                activeDownloads.length > 0
                  ? downloadPopoverOpen
                    ? 'border-accent-400 bg-accent-50 text-ink'
                    : 'border-line bg-sunken text-ink-secondary hover:border-line-strong hover:text-ink'
                  : focusDownload.state === 'completed'
                    ? 'border-status-online/30 bg-status-online/10 text-status-online-ink'
                    : 'border-status-attention/30 bg-status-attention/10 text-status-attention-ink'
              )}
            >
              {activeDownloads.length > 0 ? (
                <LoaderCircle className="loading-spin size-3.5 shrink-0 text-accent-600" />
              ) : focusDownload.state === 'completed' ? (
                <CheckCircle2 className="size-3.5 shrink-0" />
              ) : (
                <AlertCircle className="size-3.5 shrink-0" />
              )}
              <span className="min-w-0 truncate font-medium">
                {activeDownloads.length > 1
                  ? `下载 ${activeDownloads.length} 项`
                  : focusDownload.fileName}
              </span>
              <span className="shrink-0 text-ink-muted tabular-nums">
                {activeDownloads.length > 1
                  ? downloadAggregatePercent !== undefined
                    ? `${downloadAggregatePercent}%`
                    : '…'
                  : activeDownloads.length === 1
                    ? focusDownload.percent !== undefined
                      ? `${focusDownload.percent}%`
                      : '…'
                    : focusDownloadStateText}
              </span>
            </button>

            {downloadPopoverOpen && (
              <div className="animate-pop-in absolute top-[calc(100%+8px)] right-0 z-50 w-[370px] max-w-[calc(100vw-24px)] rounded-xl border border-line-strong bg-surface/95 p-3 shadow-pop backdrop-blur-xl">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-ink">
                    下载任务 · {accountDownloads.length} 项
                  </span>
                  <button
                    type="button"
                    aria-label="关闭下载详情"
                    onClick={() => setDownloadPopoverOpen(false)}
                    className="press grid size-5 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
                <div className="max-h-[320px] space-y-2 overflow-y-auto">
                  {accountDownloads.map((item) => {
                    const progressing = item.state === 'progressing'
                    const receivedText = formatDownloadBytes(item.receivedBytes)
                    const totalText =
                      item.totalBytes > 0 ? formatDownloadBytes(item.totalBytes) : ''
                    const speedText =
                      progressing && item.bytesPerSecond
                        ? formatDownloadBytes(item.bytesPerSecond, true)
                        : ''
                    const remainingText = formatDownloadRemaining(item)
                    const stateText =
                      item.state === 'completed'
                        ? '已完成'
                        : item.state === 'cancelled'
                          ? '已取消'
                          : item.state === 'interrupted'
                            ? '下载中断'
                            : ''
                    const cancellingThis = Boolean(cancellingDownloads[item.id])
                    return (
                      <div
                        key={item.id}
                        className="rounded-lg border border-line bg-main px-2.5 py-2 text-[11.5px]"
                      >
                        <div className="flex items-center gap-2">
                          {progressing ? (
                            <LoaderCircle className="loading-spin size-3.5 shrink-0 text-accent-600" />
                          ) : item.state === 'completed' ? (
                            <CheckCircle2 className="size-3.5 shrink-0 text-status-online-ink" />
                          ) : (
                            <AlertCircle className="size-3.5 shrink-0 text-status-attention" />
                          )}
                          <span className="min-w-0 flex-1 truncate font-medium text-ink">
                            {item.fileName}
                          </span>
                          {progressing ? (
                            <button
                              type="button"
                              disabled={cancellingThis}
                              title="取消下载并停止该文件传输"
                              onClick={() => void cancelDownload(item.id)}
                              className="press inline-flex h-5 shrink-0 items-center gap-1 rounded-[5px] border border-line bg-surface px-1.5 text-[11px] font-medium text-ink-secondary transition-colors hover:border-status-error/40 hover:bg-status-error/10 hover:text-status-error-ink disabled:opacity-50"
                            >
                              <X className="size-3" />
                              <span>{cancellingThis ? '取消中…' : '取消'}</span>
                            </button>
                          ) : (
                            <span className="shrink-0 text-ink-muted">{stateText}</span>
                          )}
                        </div>
                        {progressing && (
                          <div className="mt-1.5 flex items-center gap-2">
                            <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-hover">
                              {item.percent !== undefined ? (
                                <div
                                  className="h-full rounded-full bg-accent-600 transition-[width] duration-200"
                                  style={{ width: `${item.percent}%` }}
                                />
                              ) : (
                                <div className="loading-progress-bar h-full w-1/3 rounded-full bg-accent-600" />
                              )}
                            </div>
                            {item.percent !== undefined && (
                              <span className="w-9 shrink-0 text-right font-medium text-ink tabular-nums">
                                {item.percent}%
                              </span>
                            )}
                          </div>
                        )}
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-muted tabular-nums">
                          <span>
                            {totalText
                              ? `${receivedText} / ${totalText}`
                              : item.receivedBytes > 0
                                ? `已接收 ${receivedText}`
                                : '正在下载…'}
                          </span>
                          {speedText && <span>{speedText}</span>}
                          {remainingText && <span>{remainingText}</span>}
                        </div>
                        {item.savePath && (
                          <p className="mt-0.5 truncate text-[10.5px] text-ink-faint" title={item.savePath}>
                            保存到 {item.savePath}
                          </p>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Interactive Network / Proxy Pill */}
        <div ref={netPopoverRef} className="relative">
          <button
            type="button"
            onClick={() => {
              setDownloadPopoverOpen(false)
              setNetPopoverOpen((v) => !v)
            }}
            title={
              proxyBadge.exitIp
                ? `出口 IP: ${proxyBadge.exitIp}（点击查看防泄漏详情）`
                : '点击查看代理与防泄漏详情'
            }
            className={cn(
              'press inline-flex h-[26px] items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] leading-none tabular-nums transition-colors',
              proxyBadge.tone === 'error'
                ? 'border-status-error/30 bg-status-error/10 text-status-error-ink'
                : proxyBadge.tone === 'warning'
                  ? 'border-status-attention/30 bg-status-attention/10 text-status-attention-ink'
                  : netPopoverOpen
                    ? 'border-line-strong bg-hover text-ink'
                    : 'border-line bg-sunken text-ink-secondary hover:border-line-strong hover:text-ink'
            )}
          >
            <span className={cn('size-[6.5px] shrink-0 rounded-full', netDotClass)} />
            {proxyBadge.countryCode ? (
              <>
                <span className="font-semibold tracking-[0.02em] text-ink">
                  {proxyBadge.countryCode}
                </span>
                {typeof proxyBadge.latencyMs === 'number' &&
                  Number.isFinite(proxyBadge.latencyMs) && (
                    <span className="text-ink-muted">{Math.round(proxyBadge.latencyMs)}ms</span>
                  )}
              </>
            ) : (
              <span className="max-w-[96px] truncate">{proxyBadge.label}</span>
            )}
          </button>

          {netPopoverOpen && (
            <div className="animate-pop-in absolute top-[calc(100%+8px)] right-0 z-50 w-[296px] rounded-xl border border-line-strong bg-surface/95 p-3 shadow-pop backdrop-blur-xl">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <span className="text-[12px] font-semibold text-ink">代理与防泄漏隔离</span>
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[10.5px] font-semibold',
                    proxyBadge.tone === 'error'
                      ? 'bg-status-error/12 text-status-error-ink'
                      : proxyBadge.tone === 'warning'
                        ? 'bg-status-attention/15 text-status-attention-ink'
                        : 'bg-status-online/12 text-status-online-ink'
                  )}
                >
                  {proxyBadge.tone === 'error'
                    ? '隔离拦截'
                    : proxyBadge.tone === 'warning'
                      ? '待检测'
                      : '防泄漏正常'}
                </span>
              </div>

              <div className="grid grid-cols-[68px_1fr] gap-x-2 gap-y-1.5 text-[11.5px]">
                <span className="text-ink-muted">出口 IP</span>
                <span className="truncate font-mono text-[11px] text-ink">
                  {proxyBadge.exitIp || (proxySlot ? `${proxySlot.host}:${proxySlot.port}` : '未绑定')}
                </span>

                <span className="text-ink-muted">节点地区</span>
                <span className="truncate text-ink">
                  {proxyBadge.countryCode ? `${proxyBadge.countryCode}` : proxyBadge.label}
                  {typeof proxyBadge.latencyMs === 'number' &&
                  Number.isFinite(proxyBadge.latencyMs)
                    ? ` · ${Math.round(proxyBadge.latencyMs)}ms`
                    : ''}
                </span>

                <span className="text-ink-muted">指纹时区</span>
                <span className="truncate font-mono text-[11px] text-ink">
                  {account.fingerprint.timezone} ({account.fingerprint.locale})
                </span>

                <span className="text-ink-muted">隔离防护</span>
                <span className="truncate text-ink-secondary">
                  独立 Partition · WebRTC / QUIC / DNS
                </span>

                {proxySlot && (
                  <>
                    <span className="text-ink-muted">代理复用</span>
                    <span className="truncate text-ink-secondary tabular-nums">
                      {slotAssignedCount > 1
                        ? `共享中 (${slotAssignedCount}/${maxAccountsPerProxy} 账号)`
                        : maxAccountsPerProxy === 1
                          ? '1:1 独占 (1/1)'
                          : `当前独享 (${Math.max(1, slotAssignedCount)}/${maxAccountsPerProxy})`}
                    </span>
                  </>
                )}

                {relayActive && (
                  <>
                    <span className="text-ink-muted">前置中转</span>
                    <span className="truncate font-mono text-[11px] text-ink">
                      {relayEndpoint || '已启用'}
                    </span>
                  </>
                )}
              </div>

              <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-2.5">
                <span className="font-mono text-[10.5px] text-ink-faint">
                  persist:muse-{account.id.slice(0, 8)}
                </span>
                <button
                  type="button"
                  disabled={auditing}
                  onClick={() => void handleAudit()}
                  className="press inline-flex items-center gap-1 rounded-[7px] border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink shadow-hairline hover:bg-hover disabled:opacity-50"
                >
                  <ShieldCheck
                    className={cn('size-3.5 text-status-online-ink', auditing && 'animate-pulse')}
                  />
                  <span>{auditing ? '体检中…' : '防泄漏体检'}</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Visibility toggle pill */}
        <button
          type="button"
          onClick={() => openVisibilityModal(account.id, isStandalone ? 'team' : 'standalone')}
          title={
            isStandalone
              ? '独立空间（点击切换为协作团队）'
              : '协作团队（点击切换为独立不可见）'
          }
          className={cn(
            'press inline-flex h-[26px] items-center gap-1 rounded-[7px] border px-2 text-[11.5px] font-medium transition-colors',
            isStandalone
              ? 'border-[var(--color-standalone-border)] bg-[var(--color-standalone-bg)] text-[var(--color-standalone-ink)] hover:text-ink'
              : 'border-line bg-sunken text-ink-secondary hover:border-line-strong hover:text-ink'
          )}
        >
          {isStandalone ? <Lock className="size-3" /> : <Users className="size-3" />}
          <span>{isStandalone ? '独立' : '协作'}</span>
        </button>

        <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-line" />

        {/* Pin warm pool */}
        <button
          type="button"
          title={account.pinned ? '已置顶常驻热保活（点击取消）' : '置顶常驻热保活'}
          onClick={() => void updateAccount(account.id, { pinned: !account.pinned })}
          className={cn(
            'press-icon grid size-7 place-items-center rounded-[7px] transition-colors',
            account.pinned
              ? 'bg-accent-100 text-ink'
              : 'text-ink-muted hover:bg-hover hover:text-ink'
          )}
        >
          <Pin className="size-[14px]" />
        </button>

        {/* Split View toggle */}
        {slot === 'primary' ? (
          <button
            type="button"
            title={
              splitViewEnabled
                ? '关闭双屏分栏'
                : '开启左右双屏分栏（固定当前页到右侧，左侧可切换其他账号）'
            }
            onClick={() => void toggleSplitView()}
            className={cn(
              'press-icon grid size-7 place-items-center rounded-[7px] transition-colors',
              splitViewEnabled
                ? 'bg-accent-100 text-ink'
                : 'text-ink-muted hover:bg-hover hover:text-ink'
            )}
          >
            <Columns2 className="size-[14px]" />
          </button>
        ) : (
          <button
            type="button"
            title="关闭右侧分屏"
            onClick={() => void setSecondaryAccount(null)}
            className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-muted hover:bg-hover hover:text-ink"
          >
            <X className="size-[14px]" />
          </button>
        )}

        {/* Reload */}
        <button
          type="button"
          disabled={reloading}
          title="重新加载页面并刷新出口状态"
          onClick={() => void handleReload()}
          className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-60"
        >
          <RefreshCw className={cn('size-[14px]', (reloading || isLoading) && 'loading-spin')} />
        </button>

        {/* Translate embedded page */}
        <button
          type="button"
          disabled={translationBusy}
          aria-pressed={translating}
          title={translating ? '恢复网页原文' : '翻译网页（目标语言跟随界面语言）'}
          onClick={() => void handleToggleTranslation()}
          className={cn(
            'press-icon grid size-7 place-items-center rounded-[7px] transition-colors disabled:opacity-60',
            translating
              ? 'bg-accent-100 text-ink'
              : 'text-ink-muted hover:bg-hover hover:text-ink'
          )}
        >
          <Languages className="size-[14px]" />
        </button>

        {/* Network Audit quick icon */}
        {!compact && (
          <button
            type="button"
            disabled={auditing}
            title="刷新代理状态与防泄漏体检（实时检测出口 IP 与延迟）"
            onClick={() => void handleAudit()}
            className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-muted hover:bg-hover hover:text-status-online-ink"
          >
            <ShieldCheck className={cn('size-[14px]', auditing && 'animate-pulse')} />
          </button>
        )}

        {/* Quarantine */}
        {account.health !== 'quarantined' && (
          <button
            type="button"
            title="标记异常并熔断隔离代理"
            onClick={() => void quarantineAccount(account.id)}
            className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-muted hover:bg-status-error/10 hover:text-status-error-ink"
          >
            <ShieldAlert className="size-[14px]" />
          </button>
        )}
      </div>
    </div>
    </>
  )
}

function formatDownloadBytes(bytes: number, perSecond = false): string {
  const unit = perSecond ? 'B/s' : 'B'
  if (!Number.isFinite(bytes) || bytes <= 0) return `0 ${unit}`
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB${perSecond ? '/s' : ''}`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB${perSecond ? '/s' : ''}`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB${perSecond ? '/s' : ''}`
  return `${Math.round(bytes)} ${unit}`
}

function formatDownloadRemaining(item: AccountDownloadProgress): string | undefined {
  if (item.state !== 'progressing' || !item.bytesPerSecond || item.bytesPerSecond <= 0) return undefined
  if (item.totalBytes <= 0 || item.totalBytes <= item.receivedBytes) return undefined
  const seconds = Math.ceil((item.totalBytes - item.receivedBytes) / item.bytesPerSecond)
  if (seconds < 60) return `剩余 ${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return `剩余 ${minutes} 分 ${rest} 秒`
}
