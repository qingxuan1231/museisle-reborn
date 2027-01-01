import { useEffect, useState } from 'react'
import { AlertCircle, CheckCircle2, Info, ShieldAlert, X } from 'lucide-react'
import { AccountModal } from '@/components/accounts/AccountModal'
import { VisibilityToggleModal } from '@/components/accounts/VisibilityToggleModal'
import { CommandPalette } from '@/components/common/CommandPalette'
import { TooltipLayer } from '@/components/common/TooltipLayer'
import { ApprovalToast } from '@/components/mcp/ApprovalToast'
import { MemoryView } from '@/components/memory/MemoryView'
import { MuseViewportHost } from '@/components/muse/MuseViewportHost'
import { OrchestratorView } from '@/components/orchestrator/OrchestratorView'
import { RoomsView } from '@/components/rooms/RoomsView'
import { SettingsView } from '@/components/settings/SettingsView'
import {
  Sidebar,
  SIDEBAR_COLLAPSED_EVENT,
  SIDEBAR_COLLAPSED_STORAGE_KEY
} from '@/components/sidebar/Sidebar'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'

function useSidebarCollapsedState(): boolean {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === '1'
    } catch {
      return false
    }
  })
  useEffect(() => {
    const onCollapsed = (event: Event): void => {
      const detail = (event as CustomEvent<boolean>).detail
      setCollapsed(Boolean(detail))
    }
    window.addEventListener(SIDEBAR_COLLAPSED_EVENT, onCollapsed)
    return () => window.removeEventListener(SIDEBAR_COLLAPSED_EVENT, onCollapsed)
  }, [])
  return collapsed
}

function ToastStack() {
  const toasts = useAppStore((s) => s.toasts)
  const dismissToast = useAppStore((s) => s.dismissToast)
  const sidebarCollapsed = useSidebarCollapsedState()

  if (toasts.length === 0) return null

  const toneCls = (tone: (typeof toasts)[number]['tone']): string =>
    tone === 'success'
      ? 'border-status-online/30 text-status-online-ink'
      : tone === 'error'
        ? 'border-status-error/35 text-status-error-ink'
        : tone === 'warning'
          ? 'border-status-attention/35 text-status-attention-ink'
          : 'border-line-strong text-accent-500'
  const iconFor = (tone: (typeof toasts)[number]['tone']): typeof Info =>
    tone === 'success'
      ? CheckCircle2
      : tone === 'error'
        ? AlertCircle
        : tone === 'warning'
          ? ShieldAlert
          : Info

  // When the sidebar is collapsed to 64px, a 244px toast overflows into the native
  // Muse WebContentsView which always paints above HTML overlays and clips it. Show the
  // latest toast as a compact pill inside the 46px DOM header band instead (never covered).
  if (sidebarCollapsed) {
    const toast = toasts[toasts.length - 1]
    const Icon = iconFor(toast.tone)
    const fullText = toast.detail ? `${toast.title} · ${toast.detail}` : toast.title
    return (
      <div className="pointer-events-none fixed top-[5px] left-1/2 z-[70] w-[min(440px,calc(100vw-120px))] -translate-x-1/2">
        <div
          title={fullText}
          className={cn(
            'animate-toast-in pointer-events-auto flex h-[36px] items-center gap-2 rounded-full border bg-surface px-3 shadow-toast',
            toneCls(toast.tone)
          )}
        >
          <Icon className="size-4 shrink-0" />
          <div className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-ink">
            {toast.title}
          </div>
          {toasts.length > 1 && (
            <span className="shrink-0 rounded-full bg-hover px-1.5 py-0.5 text-[10.5px] font-medium text-ink-secondary tabular-nums">
              +{toasts.length - 1}
            </span>
          )}
          <button
            type="button"
            onClick={() => dismissToast(toast.id)}
            className="shrink-0 rounded p-0.5 text-ink-faint hover:bg-hover hover:text-ink"
          >
            <X className="size-3.5" />
          </button>
        </div>
      </div>
    )
  }

  // Anchored inside the sidebar column (bottom-left, above the sidebar footer): the native
  // Muse WebContentsView covers the main area above HTML overlays, so top-right toasts were
  // partially hidden behind it. The sidebar is pure DOM, so toasts here are always fully visible.
  return (
    <div className="pointer-events-none fixed bottom-[46px] left-2 z-[70] flex max-h-[calc(100vh-64px)] w-[244px] flex-col gap-2 overflow-y-auto">
      {toasts.map((toast) => {
        const Icon = iconFor(toast.tone)
        return (
          <div
            key={toast.id}
            className={cn(
              'animate-toast-in pointer-events-auto flex items-start gap-2.5 rounded-xl border bg-surface px-3.5 py-2.5 shadow-toast',
              toneCls(toast.tone)
            )}
          >
            <Icon className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="break-words text-[12.5px] font-semibold text-ink">{toast.title}</div>
              {toast.detail && (
                <div className="mt-0.5 break-words text-[11.5px] leading-4 text-ink-secondary">
                  {toast.detail}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismissToast(toast.id)}
              className="rounded p-0.5 text-ink-faint hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" />
            </button>
          </div>
        )
      })}
    </div>
  )
}

export function App() {
  const activeRoute = useAppStore((s) => s.activeRoute)
  const bootstrap = useAppStore((s) => s.bootstrap)
  const subscribeEvents = useAppStore((s) => s.subscribeEvents)
  const openCommandPalette = useAppStore((s) => s.openCommandPalette)
  const closeCommandPalette = useAppStore((s) => s.closeCommandPalette)
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen)

  useEffect(() => {
    void bootstrap()
    const unsubscribe = subscribeEvents()
    return unsubscribe
  }, [bootstrap, subscribeEvents])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (commandPaletteOpen) {
          closeCommandPalette()
        } else {
          openCommandPalette()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [commandPaletteOpen, openCommandPalette, closeCommandPalette])

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-canvas text-ink">
      <Sidebar />

      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-main">
        {/* Keep MuseViewportHost mounted so it reliably calls views.hideAll() on route switches */}
        <div
          className={cn(
            'flex min-h-0 flex-1 flex-col',
            activeRoute !== 'muse' && 'hidden'
          )}
        >
          <MuseViewportHost />
        </div>

        {activeRoute === 'orchestrator' && <OrchestratorView />}
        {activeRoute === 'rooms' && <RoomsView />}
        {activeRoute === 'memory' && <MemoryView />}
        {activeRoute === 'settings' && <SettingsView />}
      </main>

      {/* Modals & Floating Overlays (all trigger native view hiding via MuseViewportHost) */}
      <AccountModal />
      <VisibilityToggleModal />
      <CommandPalette />
      <ApprovalToast />
      <ToastStack />
      <TooltipLayer />
    </div>
  )
}
