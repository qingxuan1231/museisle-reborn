import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Compass,
  Lock,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  PanelLeftClose,
  PanelLeftOpen,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  X
} from 'lucide-react'
import type { AccountRuntimeSnapshot, MuseAccount, ProxySlot } from '@shared/types'
import { MuseAvatar, MuseIsleLogo } from '@/components/common/BrandIcons'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { translate, type MessageKey } from '@/lib/i18n'
import {
  computeMenuPosition,
  formatProxyBadge,
  getLiveStateMeta,
  partitionAccounts
} from '@/lib/uiHelpers'
import { useAppStore } from '@/store/useAppStore'
import { SortableList } from './SortableList'

interface AccountCardProps {
  account: MuseAccount
  proxySlot?: ProxySlot
  runtime?: AccountRuntimeSnapshot
  selected: boolean
  isSecondary: boolean
  compact?: boolean
  onSelect: (accountId: string) => void
}

function AccountCard({
  account,
  proxySlot,
  runtime,
  selected,
  isSecondary,
  compact = false,
  onSelect
}: AccountCardProps) {
  const updateAccount = useAppStore((s) => s.updateAccount)
  const deleteAccount = useAppStore((s) => s.deleteAccount)
  const quarantineAccount = useAppStore((s) => s.quarantineAccount)
  const restoreAccount = useAppStore((s) => s.restoreAccount)
  const openEditAccountModal = useAppStore((s) => s.openEditAccountModal)
  const openVisibilityModal = useAppStore((s) => s.openVisibilityModal)
  const setSecondaryAccount = useAppStore((s) => s.setSecondaryAccount)
  const acquireOverlayLock = useAppStore((s) => s.acquireOverlayLock)
  const pushToast = useAppStore((s) => s.pushToast)
  const locale = useAppStore((s) => s.settings.locale)

  const [menuOpen, setMenuOpen] = useState(false)
  const [menuAnchor, setMenuAnchor] = useState<
    { left: number; top: number; right: number; bottom: number; align: 'left' | 'right' } | null
  >(null)
  const [menuPos, setMenuPos] = useState<{ left: number; top: number; maxHeight: number } | null>(
    null
  )
  const [editingNote, setEditingNote] = useState(false)
  const [draftNote, setDraftNote] = useState(account.roleNote)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuTriggerRef = useRef<HTMLButtonElement>(null)
  const noteInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setDraftNote(account.roleNote)
  }, [account.roleNote])

  useEffect(() => {
    if (!menuOpen && !editingNote) return
    return acquireOverlayLock()
  }, [menuOpen, editingNote, acquireOverlayLock])

  useEffect(() => {
    if (editingNote) {
      noteInputRef.current?.focus()
      noteInputRef.current?.select()
    }
  }, [editingNote])

  const closeMenu = () => {
    setMenuOpen(false)
    setMenuAnchor(null)
    setMenuPos(null)
    setConfirmDelete(false)
  }

  const openMenuFromRect = (rect: {
    left: number
    top: number
    right: number
    bottom: number
  }, align: 'left' | 'right') => {
    setConfirmDelete(false)
    // Copy fields explicitly: DOMRect's left/top/right/bottom are prototype getters and are
    // lost when using object spread on a DOMRect from getBoundingClientRect().
    setMenuAnchor({
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      align
    })
    setMenuPos(null)
    setMenuOpen(true)
  }

  const openMenuAtPoint = (x: number, y: number) => {
    openMenuFromRect({ left: x, top: y, right: x, bottom: y }, 'left')
  }

  // Position the floating menu inside the viewport (flip above / clamp / internal scroll)
  // AFTER measuring it, so it is never clipped by the sidebar scroll area or window edge.
  useLayoutEffect(() => {
    if (!menuOpen || !menuAnchor) return
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const next = computeMenuPosition(
      menuAnchor,
      { width: rect.width || 224, height: el.scrollHeight || rect.height },
      { width: window.innerWidth, height: window.innerHeight },
      { align: menuAnchor.align, gap: menuAnchor.align === 'left' ? 2 : 6 }
    )
    setMenuPos(next)
  }, [menuOpen, menuAnchor, account.health, account.avatar, confirmDelete])

  useEffect(() => {
    if (!menuOpen) return
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (target && menuRef.current?.contains(target)) return
      if (target && menuTriggerRef.current?.contains(target)) return
      closeMenu()
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeMenu()
    }
    const handleViewportChange = (e: Event) => {
      // Scrolling inside the menu itself must not dismiss it.
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) return
      closeMenu()
    }
    window.addEventListener('mousedown', handleOutside)
    window.addEventListener('keydown', handleEsc)
    window.addEventListener('resize', handleViewportChange)
    window.addEventListener('scroll', handleViewportChange, true)
    return () => {
      window.removeEventListener('mousedown', handleOutside)
      window.removeEventListener('keydown', handleEsc)
      window.removeEventListener('resize', handleViewportChange)
      window.removeEventListener('scroll', handleViewportChange, true)
    }
  }, [menuOpen])

  const liveMeta = getLiveStateMeta(runtime?.liveState, account.health, locale)
  const proxyBadge = formatProxyBadge(account, proxySlot, runtime)
  const isStandalone = account.visibility === 'standalone'
  const compactRegion = proxyBadge.countryCode?.toUpperCase() || '—'

  const commitNote = async () => {
    const trimmed = draftNote.trim()
    setEditingNote(false)
    if (trimmed !== account.roleNote) {
      await updateAccount(account.id, { roleNote: trimmed })
    }
  }

  const runNetworkAudit = async () => {
    closeMenu()
    const api = getMuseIsleApi()
    if (!api) return
    try {
      // Live probe: refreshes exit IP / latency / proxy health (and heals a broken page view).
      const audit = await api.accounts.networkAudit(account.id)
      const ok = audit.proxyStatus === 'connected' || audit.proxyStatus === 'direct'
      pushToast({
        tone: ok ? 'success' : 'warning',
        title: `${ok ? '刷新状态与体检' : '状态刷新异常'} · ${account.name}`,
        detail:
          ok && audit.verifiedExitIp
            ? `出口 ${audit.verifiedExitIp} (${audit.verifiedCountry ?? '--'}) · 延迟 ${audit.latencyMs ?? '--'}ms${
                audit.relayActive ? ` · 经中转 ${audit.relayEndpoint ?? '已启用'}` : ''
              } · WebRTC/QUIC/DNS 防泄漏已就绪`
            : audit.lastError || `状态：${audit.proxyStatus}`
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '网络体检失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    }
  }

  const syncAvatar = async () => {
    closeMenu()
    const api = getMuseIsleApi()
    if (!api) return
    try {
      const res = await api.accounts.syncAvatar(account.id)
      if (res.updated) {
        pushToast({
          tone: 'success',
          title: `已同步 Muse 头像 · ${account.name}`,
          detail: '动态头像已缓存到本地文件，未登录时也会保留显示'
        })
      } else if (res.found) {
        pushToast({
          tone: 'info',
          title: `Muse 头像已是最新 · ${account.name}`
        })
      } else {
        pushToast({
          tone: 'warning',
          title: `未检测到 Muse 头像 · ${account.name}`,
          detail: res.reason
            ? `请确认该账号已登录 Muse 且页面加载完成（${res.reason}）`
            : '请先打开该账号视图并登录 Muse（右侧形象加载完成后会自动同步）'
        })
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '同步头像失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    }
  }

  const clearAvatar = async () => {
    closeMenu()
    const api = getMuseIsleApi()
    if (!api) return
    try {
      await api.accounts.clearAvatar(account.id)
      pushToast({
        tone: 'info',
        title: `已恢复默认图标 · ${account.name}`
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '清除缓存头像失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    }
  }

  return (
    <div
      className={cn('group relative', compact && 'flex justify-center')}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        openMenuAtPoint(e.clientX, e.clientY)
      }}
    >
      <div
        role="button"
        tabIndex={0}
        title={compact ? `${account.name} · ${liveMeta.label}` : undefined}
        aria-label={compact ? `${account.name} · ${liveMeta.label}` : undefined}
        onClick={() => {
          if (!editingNote) onSelect(account.id)
        }}
        onKeyDown={(e) => {
          if (!editingNote && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault()
            onSelect(account.id)
          }
        }}
        aria-current={selected ? 'page' : undefined}
        className={cn(
          'press flex text-left transition-all duration-[140ms]',
          compact
            ? 'size-11 items-center justify-center rounded-[12px]'
            : 'w-full items-center gap-2.5 rounded-[10px] px-2 py-2',
          selected
            ? 'bg-surface shadow-soft dark:bg-active dark:shadow-none'
            : isSecondary
              ? 'bg-accent-50 ring-1 ring-inset ring-line-strong'
              : 'hover:bg-hover',
          menuOpen && !selected && 'bg-hover'
        )}
      >
        <span className="relative inline-flex shrink-0">
          <MuseAvatar
            accountId={account.id}
            name={account.name}
            avatar={account.avatar}
            size={34}
            statusDotClass={liveMeta.dotClass}
            statusTitle={liveMeta.label}
            isStandalone={isStandalone}
            showStandalonePip={isStandalone && !compact}
          />
          {compact && (
            <>
              {account.pinned && (
                <span
                  title="已置顶常驻热保活"
                  aria-label="已置顶常驻热保活"
                  className="absolute -top-1 -left-1 z-20 grid size-[15px] place-items-center rounded-full border border-line-strong bg-surface text-ink-secondary shadow-soft"
                >
                  <Pin className="size-[9px]" />
                </span>
              )}
              <span
                title={`IP 地区：${compactRegion}`}
                aria-label={`IP 地区 ${compactRegion}`}
                className="absolute -bottom-1 -left-1 z-20 rounded-[5px] border border-line-strong bg-surface px-1 py-[1.5px] text-[8.5px] font-semibold leading-none text-ink-secondary shadow-soft"
              >
                {compactRegion}
              </span>
            </>
          )}
        </span>

        {!compact && (
          <div className="min-w-0 flex-1">
          {/* Line 1: Name + compact inline metadata */}
          <div className="flex items-center justify-between gap-1.5">
            <span className="truncate text-[13px] font-semibold leading-4 tracking-[-0.01em] text-ink">
              {account.name}
            </span>

            <div
              className={cn(
                'flex shrink-0 items-center gap-1 text-[11px] tabular-nums transition-opacity duration-120',
                menuOpen ? 'opacity-0' : 'group-hover:opacity-0'
              )}
            >
              {account.pinned && (
                <span title="已置顶常驻热保活" className="text-ink-muted">
                  <Pin className="size-2.5" />
                </span>
              )}
              {isSecondary && (
                <span
                  title="当前处于双屏右侧"
                  className="rounded bg-accent-100 px-1 py-0.5 text-[9.5px] font-semibold leading-none text-ink"
                >
                  右屏
                </span>
              )}
              <span
                title={proxyBadge.exitIp ? `出口 IP: ${proxyBadge.exitIp}` : proxyBadge.label}
                className={cn(
                  'inline-flex items-center gap-1',
                  proxyBadge.tone === 'error'
                    ? 'text-status-error-ink'
                    : proxyBadge.tone === 'warning'
                      ? 'text-status-attention-ink'
                      : 'text-ink-muted'
                )}
              >
                {proxyBadge.countryCode ? (
                  <>
                    <span className="text-[10px] font-semibold tracking-[0.02em] text-ink-secondary">
                      {proxyBadge.countryCode}
                    </span>
                    {typeof proxyBadge.latencyMs === 'number' &&
                      Number.isFinite(proxyBadge.latencyMs) && (
                        <span>{Math.round(proxyBadge.latencyMs)}ms</span>
                      )}
                  </>
                ) : (
                  <span className="max-w-[72px] truncate">{proxyBadge.label}</span>
                )}
              </span>
            </div>
          </div>

          {/* Line 2: Clean 1-line role note (inline editable, zero nested box) */}
          <div
            className="mt-0.5 flex items-center gap-1"
            onClick={(e) => {
              if (editingNote) e.stopPropagation()
            }}
          >
            {editingNote ? (
              <div className="flex w-full items-center gap-1 rounded-md border border-line-strong bg-surface px-1.5 py-0.5">
                <input
                  ref={noteInputRef}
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
                  placeholder="输入身份备注…"
                  className="min-w-0 flex-1 bg-transparent text-[11.5px] leading-4 text-ink placeholder:text-ink-faint"
                />
                <button
                  type="button"
                  aria-label="保存备注"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void commitNote()}
                  className="press-icon rounded p-0.5 text-status-online-ink hover:bg-hover"
                >
                  <Check className="size-3" />
                </button>
                <button
                  type="button"
                  aria-label="取消编辑"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setDraftNote(account.roleNote)
                    setEditingNote(false)
                  }}
                  className="press-icon rounded p-0.5 text-ink-muted hover:bg-hover"
                >
                  <X className="size-3" />
                </button>
              </div>
            ) : (
              <p
                title={account.roleNote || liveMeta.label}
                className={cn(
                  'min-w-0 flex-1 truncate text-[11.5px] leading-4',
                  account.roleNote ? 'text-ink-muted' : 'text-ink-faint'
                )}
              >
                {account.roleNote || liveMeta.label}
              </p>
            )}
          </div>
        </div>
        )}
      </div>

      {/* Hover Quick Actions (Edit note + Context menu) */}
      {!editingNote && !compact && (
        <div
          className={cn(
            'absolute top-2 right-1.5 flex items-center gap-0.5 transition-opacity duration-120',
            menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          )}
        >
          <button
            type="button"
            title="快速编辑身份备注"
            aria-label={`编辑 ${account.name} 的身份备注`}
            onClick={(e) => {
              e.stopPropagation()
              setDraftNote(account.roleNote)
              setEditingNote(true)
            }}
            className="press-icon grid size-6 place-items-center rounded-[6px] text-ink-muted hover:bg-active hover:text-ink"
          >
            <Pencil className="size-3" />
          </button>

          <button
            ref={menuTriggerRef}
            type="button"
            aria-label={`${account.name} 操作菜单`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(e) => {
              e.stopPropagation()
              if (menuOpen) {
                closeMenu()
              } else {
                openMenuFromRect(e.currentTarget.getBoundingClientRect(), 'right')
              }
            }}
            className={cn(
              'press-icon grid size-6 place-items-center rounded-[6px] text-ink-muted hover:bg-active hover:text-ink',
              menuOpen && 'bg-active text-ink'
            )}
          >
            <MoreHorizontal className="size-3.5" />
          </button>
        </div>
      )}

      {/* Context / Action Menu — rendered in a body portal so the sidebar scroll container
          and window edges can never clip it; auto-flips above the anchor / scrolls internally. */}
      {menuOpen &&
        menuAnchor &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={{
              left: menuPos ? menuPos.left : -9999,
              top: menuPos ? menuPos.top : 0,
              maxHeight: menuPos ? menuPos.maxHeight : undefined
            }}
            className={cn(
              'fixed z-[80] w-56 overflow-y-auto rounded-xl border border-line-strong bg-surface/95 p-1 shadow-pop backdrop-blur-xl',
              menuPos ? 'animate-pop-in' : 'pointer-events-none opacity-0'
            )}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => {
              e.preventDefault()
              e.stopPropagation()
            }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeMenu()
                openEditAccountModal(account.id)
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
            >
              <Pencil className="size-3.5 text-ink-secondary" />
              编辑信息与身份备注
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeMenu()
                openVisibilityModal(account.id, isStandalone ? 'team' : 'standalone')
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
            >
              {isStandalone ? (
                <Users className="size-3.5 text-ink-secondary" />
              ) : (
                <Lock className="size-3.5 text-ink-secondary" />
              )}
              {isStandalone ? '转为协作团队模式' : '切换为独立不可见'}
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeMenu()
                void updateAccount(account.id, { pinned: !account.pinned })
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
            >
              {account.pinned ? (
                <PinOff className="size-3.5 text-ink-secondary" />
              ) : (
                <Pin className="size-3.5 text-ink-secondary" />
              )}
              {account.pinned ? '取消置顶保活' : '置顶常驻热保活 (Pin)'}
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                closeMenu()
                void setSecondaryAccount(isSecondary ? null : account.id)
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
            >
              <Columns2 className="size-3.5 text-ink-secondary" />
              {isSecondary ? '移出双屏右侧' : '设为双屏右侧视图'}
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => void runNetworkAudit()}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
            >
              <ShieldCheck className="size-3.5 text-status-online-ink" />
              刷新状态与防泄漏体检
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => void syncAvatar()}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink hover:bg-hover"
            >
              <RefreshCw className="size-3.5 text-ink-secondary" />
              刷新同步 Muse 头像
            </button>

            {account.avatar && (
              <button
                type="button"
                role="menuitem"
                onClick={() => void clearAvatar()}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <Sparkles className="size-3.5 text-ink-muted" />
                清除缓存恢复默认图标
              </button>
            )}

            <div className="my-1 border-t border-line" />

            {account.health === 'quarantined' ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  closeMenu()
                  void restoreAccount(account.id)
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-status-online-ink hover:bg-hover"
              >
                <RotateCcw className="size-3.5" />
                解除隔离并恢复账号
              </button>
            ) : (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  closeMenu()
                  void quarantineAccount(account.id)
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-status-attention-ink hover:bg-hover"
              >
                <ShieldAlert className="size-3.5" />
                标记异常并隔离代理
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                if (!confirmDelete) {
                  setConfirmDelete(true)
                  return
                }
                closeMenu()
                void deleteAccount(account.id)
              }}
              className={cn(
                'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-status-error-ink',
                confirmDelete ? 'bg-status-error/15 font-medium' : 'hover:bg-status-error/10'
              )}
            >
              <Trash2 className="size-3.5" />
              {confirmDelete ? '再次点击确认永久删除' : '删除账号与分区'}
            </button>
          </div>,
          document.body
        )}
    </div>
  )
}

function AddAccountAvatarButton({
  mode,
  compact = false,
  onClick
}: {
  mode: 'team' | 'standalone'
  compact?: boolean
  onClick: () => void
}) {
  const label = mode === 'team' ? '添加协作 Muse 账号' : '新建独立不可见账号'
  const expandedLabel = mode === 'team' ? '添加协作 Muse 账号' : '添加独立空间账号'
  return (
    <div className={cn(compact && 'flex justify-center')}>
      <button
        type="button"
        title={label}
        aria-label={label}
        onClick={onClick}
        className={cn(
          'press group text-ink-muted transition-colors',
          compact
            ? 'grid size-11 place-items-center rounded-[12px] hover:bg-hover'
            : 'flex w-full items-center gap-2.5 rounded-[10px] px-2 py-2 text-left hover:bg-hover'
        )}
      >
        <span
          className={cn(
            'grid size-[34px] shrink-0 place-items-center rounded-full border-[1.5px] border-dashed border-line-strong bg-transparent text-ink-muted transition-colors',
            'group-hover:border-ink-muted group-hover:text-ink'
          )}
        >
          <Plus className="size-[15px]" strokeWidth={2} />
        </span>
        {!compact && <span className="text-[12.5px] text-ink-muted">{expandedLabel}</span>}
      </button>
    </div>
  )
}

export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'museisle.sidebarCollapsed.v1'
export const SIDEBAR_COLLAPSED_EVENT = 'museisle:sidebar-collapsed'

export function Sidebar() {
  const locale = useAppStore((s) => s.settings.locale)
  const tr = (key: MessageKey): string => translate(locale, key)
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === '1'
    } catch {
      return false
    }
  })

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, sidebarCollapsed ? '1' : '0')
    } catch {
      // Ignore storage failures; collapse still works for this session.
    }
    try {
      window.dispatchEvent(new CustomEvent(SIDEBAR_COLLAPSED_EVENT, { detail: sidebarCollapsed }))
    } catch {
      // ignore event dispatch failures
    }
  }, [sidebarCollapsed])

  const activeRoute = useAppStore((s) => s.activeRoute)
  const setActiveRoute = useAppStore((s) => s.setActiveRoute)
  const openSettings = useAppStore((s) => s.openSettings)
  const accounts = useAppStore((s) => s.accounts)
  const proxies = useAppStore((s) => s.proxies)
  const rooms = useAppStore((s) => s.rooms)
  const selectedAccountId = useAppStore((s) => s.selectedAccountId)
  const secondaryAccountId = useAppStore((s) => s.secondaryAccountId)
  const splitViewEnabled = useAppStore((s) => s.splitViewEnabled)
  const selectAccount = useAppStore((s) => s.selectAccount)
  const reorderAccounts = useAppStore((s) => s.reorderAccounts)
  const standaloneCollapsed = useAppStore((s) => s.standaloneCollapsed)
  const toggleStandaloneCollapsed = useAppStore((s) => s.toggleStandaloneCollapsed)
  const openCreateAccountModal = useAppStore((s) => s.openCreateAccountModal)
  const openCommandPalette = useAppStore((s) => s.openCommandPalette)
  const runtimeStatus = useAppStore((s) => s.runtimeStatus)
  const mcpStatus = useAppStore((s) => s.mcpStatus)
  const pendingApprovals = useAppStore((s) => s.pendingApprovals)

  const { team, standalone } = useMemo(() => partitionAccounts(accounts), [accounts])
  const proxyMap = useMemo(() => {
    const map = new Map<string, ProxySlot>()
    for (const p of proxies) map.set(p.id, p)
    return map
  }, [proxies])

  const healthyProxyCount =
    runtimeStatus?.proxiesHealthy ??
    proxies.filter((p) => p.status === 'available' || p.status === 'assigned').length
  const totalProxyCount = runtimeStatus?.proxiesTotal ?? proxies.length
  const isolatedActiveCount = accounts.filter((a) => a.health === 'active').length
  const pendingCount = Math.max(pendingApprovals.length, mcpStatus.pendingApprovals ?? 0)

  return (
    <aside
      className={cn(
        'flex h-full shrink-0 flex-col border-r border-line bg-canvas select-none',
        sidebarCollapsed ? 'w-[64px]' : 'w-[260px]'
      )}
    >
      {/* Top Brand Header — Clean macOS Lockup */}
      <header
        className={cn(
          'drag-region flex h-[48px] shrink-0 items-center gap-2',
          sidebarCollapsed ? 'justify-center' : 'justify-between px-3'
        )}
      >
        {sidebarCollapsed ? (
          <button
            type="button"
            onClick={() => setSidebarCollapsed(false)}
            title={tr('sidebarExpand')}
            aria-label={tr('sidebarExpand')}
            className="no-drag press-icon grid size-9 place-items-center rounded-[8px] text-ink-secondary hover:bg-hover hover:text-ink"
          >
            <PanelLeftOpen className="size-[17px]" />
          </button>
        ) : (
          <>
            <div className="no-drag flex items-center gap-2">
              <MuseIsleLogo size={25} className="shrink-0" />
              <span className="font-display text-[14px] font-semibold tracking-[-0.02em] text-ink">
                MuseIsle Reborn
              </span>
            </div>

            <div className="no-drag flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => openCreateAccountModal('team')}
                title={tr('newAccount')}
                aria-label={tr('newAccount')}
                className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <Plus className="size-4" />
              </button>
              <button
                type="button"
                onClick={() => setSidebarCollapsed(true)}
                title={tr('sidebarCollapse')}
                aria-label={tr('sidebarCollapse')}
                className="press-icon grid size-7 place-items-center rounded-[7px] text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <PanelLeftClose className="size-4" />
              </button>
            </div>
          </>
        )}
      </header>

      {/* macOS Finder / Mail style Search Trigger */}
      {sidebarCollapsed ? (
        <div className="no-drag flex shrink-0 justify-center px-2 pb-2.5">
          <button
            type="button"
            onClick={() => openCommandPalette()}
            title={tr('quickSearch')}
            aria-label={tr('quickSearch')}
            className="press-icon grid size-10 place-items-center rounded-[10px] text-ink-muted hover:bg-hover hover:text-ink"
          >
            <Search className="size-4" />
          </button>
        </div>
      ) : (
        <div className="no-drag shrink-0 px-2.5 pb-2.5">
          <button
            type="button"
            onClick={() => openCommandPalette()}
            title={tr('quickSearch')}
            className="press flex h-[30px] w-full items-center gap-2 rounded-[8px] border border-line bg-surface/75 px-2.5 text-[12px] text-ink-muted transition-colors hover:border-line-strong hover:bg-surface hover:text-ink-secondary dark:bg-sunken/80 dark:hover:bg-surface"
          >
            <Search className="size-3.5 shrink-0 text-ink-muted" />
            <span className="min-w-0 flex-1 truncate text-left">{tr('quickSearch')}</span>
            <span className="shrink-0 rounded-[5px] border border-line bg-surface px-1.5 py-0.5 font-sans text-[10px] font-medium leading-none text-ink-muted shadow-hairline">
              Ctrl K
            </span>
          </button>
        </div>
      )}

      {/* Scrollable Navigation + Account Lists */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-2 pb-2">
        {/* Top Workspace Navigation — macOS Source List */}
        <nav className="space-y-0.5 pb-3">
          <button
            type="button"
            onClick={() => setActiveRoute('orchestrator')}
            aria-current={activeRoute === 'orchestrator' ? 'page' : undefined}
            title={sidebarCollapsed ? tr('navOrchestrator') : undefined}
            aria-label={sidebarCollapsed ? tr('navOrchestrator') : undefined}
            className={cn(
              'press flex h-8 w-full items-center rounded-[8px] text-left text-[13px] transition-all',
              sidebarCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5',
              activeRoute === 'orchestrator'
                ? 'bg-surface font-semibold text-ink shadow-soft dark:bg-active dark:shadow-none'
                : 'font-medium text-ink-secondary hover:bg-hover hover:text-ink'
            )}
          >
            <Compass
              className={cn(
                'size-[15px] shrink-0',
                activeRoute === 'orchestrator' ? 'text-ink' : 'text-ink-muted'
              )}
            />
            {!sidebarCollapsed && <span className="min-w-0 flex-1 truncate">{tr('navOrchestrator')}</span>}
          </button>

          <button
            type="button"
            onClick={() => setActiveRoute('rooms')}
            aria-current={activeRoute === 'rooms' ? 'page' : undefined}
            title={sidebarCollapsed ? tr('navRooms') : undefined}
            aria-label={sidebarCollapsed ? tr('navRooms') : undefined}
            className={cn(
              'press relative flex h-8 w-full items-center rounded-[8px] text-left text-[13px] transition-all',
              sidebarCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5',
              activeRoute === 'rooms'
                ? 'bg-surface font-semibold text-ink shadow-soft dark:bg-active dark:shadow-none'
                : 'font-medium text-ink-secondary hover:bg-hover hover:text-ink'
            )}
          >
            <MessageSquare
              className={cn(
                'size-[15px] shrink-0',
                activeRoute === 'rooms' ? 'text-ink' : 'text-ink-muted'
              )}
            />
            {!sidebarCollapsed && (
              <>
                <span className="min-w-0 flex-1 truncate">{tr('navRooms')}</span>
                {rooms.length > 0 && (
                  <span className="text-[11px] font-medium text-ink-muted tabular-nums">
                    {rooms.length}
                  </span>
                )}
              </>
            )}
            {sidebarCollapsed && rooms.length > 0 && (
              <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-accent-500" />
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveRoute('memory')}
            aria-current={activeRoute === 'memory' ? 'page' : undefined}
            title={sidebarCollapsed ? tr('navMemory') : undefined}
            aria-label={sidebarCollapsed ? tr('navMemory') : undefined}
            className={cn(
              'press flex h-8 w-full items-center rounded-[8px] text-left text-[13px] transition-all',
              sidebarCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5',
              activeRoute === 'memory'
                ? 'bg-surface font-semibold text-ink shadow-soft dark:bg-active dark:shadow-none'
                : 'font-medium text-ink-secondary hover:bg-hover hover:text-ink'
            )}
          >
            <BookOpen
              className={cn(
                'size-[15px] shrink-0',
                activeRoute === 'memory' ? 'text-ink' : 'text-ink-muted'
              )}
            />
            {!sidebarCollapsed && <span className="min-w-0 flex-1 truncate">{tr('navMemory')}</span>}
          </button>
        </nav>

        {/* Collaborative Team Section */}
        <section className={sidebarCollapsed ? 'mb-1' : 'mb-3'}>
          {!sidebarCollapsed && (
            <div className="mb-1 flex items-center justify-between px-2.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.01em] text-ink-muted">
                <span>协作团队</span>
                <span className="font-normal text-ink-faint tabular-nums">{team.length}</span>
              </div>
              <button
                type="button"
                title={tr('addTeamAccount')}
                aria-label={tr('addTeamAccount')}
                onClick={() => openCreateAccountModal('team')}
                className="press-icon grid size-5 place-items-center rounded-[5px] text-ink-muted hover:bg-hover hover:text-ink"
              >
                <Plus className="size-3.5" />
              </button>
            </div>
          )}

          {team.length === 0 ? (
            !sidebarCollapsed ? (
              <button
                type="button"
                onClick={() => openCreateAccountModal('team')}
                className="press mx-1 my-1 flex w-[calc(100%-8px)] flex-col items-center justify-center gap-1 rounded-[10px] border border-dashed border-line-strong bg-surface/60 px-3 py-3.5 text-center transition-colors hover:border-ink-muted hover:bg-surface"
              >
                <Plus className="size-4 text-ink-secondary" />
                <span className="text-[12px] font-medium text-ink">{tr('addTeamAccount')}</span>
                <span className="text-[10.5px] text-ink-muted">独立代理隔离 · 支持协调者与群聊</span>
              </button>
            ) : (
              <AddAccountAvatarButton
                mode="team"
                compact
                onClick={() => openCreateAccountModal('team')}
              />
            )
          ) : (
            <>
              {sidebarCollapsed && <div className="mx-auto my-1.5 h-px w-8 bg-line" />}
              <SortableList
                items={team}
                getId={(account) => account.id}
                itemLabel={(account) => account.name}
                onReorder={(orderedIds) => void reorderAccounts('team', orderedIds)}
                className={
                  sidebarCollapsed
                    ? 'flex flex-col items-center gap-1'
                    : 'flex flex-col gap-0.5'
                }
                renderItem={(account) => (
                  <AccountCard
                    account={account}
                    proxySlot={account.proxySlotId ? proxyMap.get(account.proxySlotId) : undefined}
                    runtime={runtimeStatus?.accounts[account.id]}
                    selected={activeRoute === 'muse' && selectedAccountId === account.id}
                    isSecondary={splitViewEnabled && secondaryAccountId === account.id}
                    compact={sidebarCollapsed}
                    onSelect={selectAccount}
                  />
                )}
              />
              <div className="mt-1">
                <AddAccountAvatarButton
                  mode="team"
                  compact={sidebarCollapsed}
                  onClick={() => openCreateAccountModal('team')}
                />
              </div>
            </>
          )}
        </section>

        {/* Standalone Airgapped Section */}
        <section>
          {!sidebarCollapsed && (
            <>
              <div className="mb-0.5 flex items-center justify-between px-2">
                <button
                  type="button"
                  onClick={toggleStandaloneCollapsed}
                  className="flex items-center gap-1 rounded px-0.5 py-0.5 text-[11px] font-semibold tracking-[0.01em] text-ink-muted hover:text-ink"
                >
                  {standaloneCollapsed ? (
                    <ChevronRight className="size-3" />
                  ) : (
                    <ChevronDown className="size-3" />
                  )}
                  <Lock className="size-2.5 text-ink-muted" />
                  <span>独立空间</span>
                  <span className="font-normal text-ink-faint tabular-nums">
                    {standalone.length}
                  </span>
                </button>
                <button
                  type="button"
                  title={tr('addStandaloneAccount')}
                  aria-label={tr('addStandaloneAccount')}
                  onClick={() => openCreateAccountModal('standalone')}
                  className="press-icon grid size-5 place-items-center rounded-[5px] text-ink-muted hover:bg-hover hover:text-ink"
                >
                  <Plus className="size-3.5" />
                </button>
              </div>

              {!standaloneCollapsed && (
                <>
                  <p className="px-2.5 pb-1.5 text-[10.5px] leading-4 text-ink-faint">
                    对协调者与群聊不可见 · 零脚本注入
                  </p>

                  {standalone.length === 0 ? (
                    <div className="px-2.5 py-1.5 text-[11.5px] text-ink-faint">
                      暂无独立空间账号
                    </div>
                  ) : (
                    <>
                      <SortableList
                        items={standalone}
                        getId={(account) => account.id}
                        itemLabel={(account) => account.name}
                        onReorder={(orderedIds) =>
                          void reorderAccounts('standalone', orderedIds)
                        }
                        className="flex flex-col gap-0.5"
                        renderItem={(account) => (
                          <AccountCard
                            account={account}
                            proxySlot={
                              account.proxySlotId ? proxyMap.get(account.proxySlotId) : undefined
                            }
                            runtime={runtimeStatus?.accounts[account.id]}
                            selected={activeRoute === 'muse' && selectedAccountId === account.id}
                            isSecondary={splitViewEnabled && secondaryAccountId === account.id}
                            onSelect={selectAccount}
                          />
                        )}
                      />
                      <div className="mt-1">
                        <AddAccountAvatarButton
                          mode="standalone"
                          onClick={() => openCreateAccountModal('standalone')}
                        />
                      </div>
                    </>
                  )}
                </>
              )}
            </>
          )}

          {/* Collapsed sidebar always shows every standalone avatar (even if the section was
              collapsed in expanded mode), so accounts stay one click away. */}
          {sidebarCollapsed && (
            <>
              {(team.length > 0 || standalone.length > 0) && (
                <div className="mx-auto my-1.5 h-px w-8 bg-line" />
              )}
              {standalone.length > 0 && (
                <SortableList
                  items={standalone}
                  getId={(account) => account.id}
                  itemLabel={(account) => account.name}
                  onReorder={(orderedIds) => void reorderAccounts('standalone', orderedIds)}
                  className="flex flex-col items-center gap-1"
                  renderItem={(account) => (
                    <AccountCard
                      account={account}
                      proxySlot={account.proxySlotId ? proxyMap.get(account.proxySlotId) : undefined}
                      runtime={runtimeStatus?.accounts[account.id]}
                      selected={activeRoute === 'muse' && selectedAccountId === account.id}
                      isSecondary={splitViewEnabled && secondaryAccountId === account.id}
                      compact
                      onSelect={selectAccount}
                    />
                  )}
                />
              )}
              <div className="mt-1">
                <AddAccountAvatarButton
                  mode="standalone"
                  compact
                  onClick={() => openCreateAccountModal('standalone')}
                />
              </div>
            </>
          )}
        </section>
      </div>

      {/* Bottom Global Status Bar — Minimal macOS Footer */}
      <footer
        className={cn(
          'no-drag flex h-[40px] shrink-0 items-center gap-1.5 border-t border-line bg-canvas',
          sidebarCollapsed ? 'justify-center px-0' : 'justify-between px-2.5'
        )}
      >
        {!sidebarCollapsed && (
          <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-muted">
            <span
              className="inline-flex items-center gap-1.5 truncate px-1"
              title={tr('isolatedCount')}
            >
              <span
                className={cn(
                  'size-[6.5px] shrink-0 rounded-full',
                  isolatedActiveCount > 0 ? 'bg-status-online' : 'bg-status-offline'
                )}
              />
              <span className="font-medium text-ink-secondary tabular-nums">
                {isolatedActiveCount} 隔离
              </span>
            </span>

            <button
              type="button"
              onClick={() => openSettings('proxies')}
              title={tr('proxyHealth')}
              className="truncate rounded-[6px] px-1.5 py-0.5 text-ink-muted tabular-nums transition-colors hover:bg-hover hover:text-ink"
            >
              代理 {healthyProxyCount}/{totalProxyCount}
            </button>

            <button
              type="button"
              onClick={() => openSettings('mcp')}
              title={
                mcpStatus.running
                  ? `本地 MCP 运行中 (127.0.0.1:${mcpStatus.port})`
                  : '本地 MCP 未开启'
              }
              className={cn(
                'relative inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium transition-colors',
                mcpStatus.running
                  ? 'bg-status-online/12 text-status-online-ink hover:bg-status-online/18'
                  : 'bg-hover text-ink-muted hover:bg-active hover:text-ink'
              )}
            >
              <span
                className={cn(
                  'size-1.5 rounded-full',
                  mcpStatus.running ? 'bg-status-online' : 'bg-status-offline'
                )}
              />
              <span>MCP</span>
              {pendingCount > 0 && (
                <span className="ml-0.5 grid min-w-3.5 place-items-center rounded-full bg-status-attention px-1 text-[9.5px] font-semibold text-white tabular-nums">
                  {pendingCount}
                </span>
              )}
            </button>
          </div>
        )}

        <button
          type="button"
          title={tr('globalSettings')}
          aria-label={tr('globalSettings')}
          onClick={() => openSettings()}
          className={cn(
            'press-icon grid size-7 shrink-0 place-items-center rounded-[7px] transition-colors',
            activeRoute === 'settings'
              ? 'bg-surface text-ink shadow-soft dark:bg-active dark:shadow-none'
              : 'text-ink-muted hover:bg-hover hover:text-ink'
          )}
        >
          <Settings className="size-[15px]" />
        </button>
      </footer>
    </aside>
  )
}
