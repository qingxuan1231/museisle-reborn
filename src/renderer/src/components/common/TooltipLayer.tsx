import { useEffect, useRef } from 'react'
import { getMuseIsleApi } from '@/lib/ipcClient'

const TOOLTIP_ATTR = 'data-muse-tooltip'
const SHOW_DELAY_MS = 260

/**
 * Global styled hover tooltip: converts native `title` attributes into `data-muse-tooltip` so the
 * browser can never render its own native tooltip (including nested ancestor titles), then shows
 * the nearest text in the project's rounded surface style via an always-on-top tooltip window.
 */
export function TooltipLayer() {
  const activeRef = useRef<{ el: Element } | null>(null)
  const pendingRef = useRef<{ el: Element; timer: number } | null>(null)

  useEffect(() => {
    const localizeTitle = (el: Element): void => {
      if (!el.hasAttribute('title')) return
      const title = el.getAttribute('title') ?? ''
      if (title.trim()) {
        el.setAttribute(TOOLTIP_ATTR, title)
      } else {
        el.removeAttribute(TOOLTIP_ATTR)
      }
      el.removeAttribute('title')
    }

    const scan = (root: Element): void => {
      localizeTitle(root)
      root.querySelectorAll('[title]').forEach(localizeTitle)
    }

    scan(document.documentElement)
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'attributes' && mutation.attributeName === 'title') {
          if (mutation.target instanceof Element) localizeTitle(mutation.target)
        } else if (mutation.type === 'childList') {
          mutation.addedNodes.forEach((node) => {
            if (node instanceof Element) scan(node)
          })
        }
      }
    })
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['title']
    })

    const hideActive = (): void => {
      if (!activeRef.current) return
      activeRef.current = null
      getMuseIsleApi()?.ui?.tooltipHide()
    }

    const clearPending = (): void => {
      const pending = pendingRef.current
      pendingRef.current = null
      if (pending) window.clearTimeout(pending.timer)
    }

    const showFor = (el: Element, text: string): void => {
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 && rect.height <= 0) return
      const api = getMuseIsleApi()
      if (!api?.ui?.tooltipShow) return
      activeRef.current = { el }
      const rootStyle = getComputedStyle(document.documentElement)
      const pick = (name: string, fallback: string): string => {
        const value = rootStyle.getPropertyValue(name).trim()
        return value || fallback
      }
      api.ui.tooltipShow({
        text,
        anchor: {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height
        },
        colors: {
          background: pick('--color-surface', '#ffffff'),
          border: pick('--color-line-strong', '#d7dbe2'),
          color: pick('--color-ink', '#1f2328')
        }
      })
    }

    const findTooltipElement = (target: EventTarget | null): Element | null => {
      if (!(target instanceof Element)) return null
      return target.closest(`[${TOOLTIP_ATTR}]`)
    }

    const handleOver = (event: MouseEvent): void => {
      const eventTarget = event.target instanceof Node ? event.target : null
      if (eventTarget && activeRef.current?.el.contains(eventTarget)) return
      if (eventTarget && pendingRef.current?.el.contains(eventTarget)) return

      const target = findTooltipElement(event.target)
      if (!target) {
        hideActive()
        clearPending()
        return
      }
      if (activeRef.current?.el === target) return
      if (pendingRef.current?.el === target) return
      hideActive()
      clearPending()
      const text = target.getAttribute(TOOLTIP_ATTR)?.trim()
      if (!text) return
      const timer = window.setTimeout(() => {
        const pending = pendingRef.current
        if (!pending || pending.el !== target) return
        pendingRef.current = null
        if (!target.isConnected) return
        const currentText = target.getAttribute(TOOLTIP_ATTR)?.trim()
        if (!currentText) return
        showFor(target, currentText)
      }, SHOW_DELAY_MS)
      pendingRef.current = { el: target, timer }
    }

    const handleOut = (event: MouseEvent): void => {
      const related = event.relatedTarget instanceof Node ? event.relatedTarget : null
      const active = activeRef.current
      if (active && (!related || !active.el.contains(related))) {
        hideActive()
      }
      const pending = pendingRef.current
      if (pending && (!related || !pending.el.contains(related))) {
        clearPending()
      }
    }

    const hideAll = (): void => {
      clearPending()
      hideActive()
    }

    document.addEventListener('mouseover', handleOver, true)
    document.addEventListener('mouseout', handleOut, true)
    document.addEventListener('mousedown', hideAll, true)
    document.addEventListener('scroll', hideAll, true)
    window.addEventListener('blur', hideAll)
    window.addEventListener('resize', hideAll)

    return () => {
      observer.disconnect()
      document.removeEventListener('mouseover', handleOver, true)
      document.removeEventListener('mouseout', handleOut, true)
      document.removeEventListener('mousedown', hideAll, true)
      document.removeEventListener('scroll', hideAll, true)
      window.removeEventListener('blur', hideAll)
      window.removeEventListener('resize', hideAll)
      hideAll()
    }
  }, [])

  return null
}
