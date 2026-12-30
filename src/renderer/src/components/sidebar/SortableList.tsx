import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from 'react'
import { cn } from '@/lib/cn'

/**
 * Press-and-hold drag-to-reorder list with FLIP-style transform animation and a
 * sliding pill / floating background indicator.
 *
 * Interaction contract:
 * - A plain click/tap is untouched: dragging only activates after a ~200ms
 *   press-and-hold (moving early cancels activation, so scrolling still works).
 * - While dragging, the lifted item follows the pointer (scale 1.03 + shadow),
 *   siblings glide out of the way with GPU `transform` transitions on the
 *   shared spring curve, and the indicator pill slides to the slot the item
 *   will land in on release.
 * - Escape / pointer-cancel restores the original order without calling
 *   `onReorder`. Alt+ArrowUp/Down on a focused item reorders by keyboard.
 */

export interface SortableItemState {
  /** This item is currently lifted and following the pointer. */
  dragging: boolean
  /** Any item in this list is being dragged. */
  dragActive: boolean
}

interface SortableListProps<T> {
  items: T[]
  getId: (item: T) => string
  onReorder: (orderedIds: string[]) => void
  renderItem: (item: T, state: SortableItemState) => ReactNode
  className?: string
  /** Accessible label prefix used for the drag hint on each item. */
  itemLabel?: (item: T) => string
  longPressMs?: number
}

interface DragSession {
  pointerId: number
  dragId: string
  startClientY: number
  startScrollTop: number
  scrollEl: HTMLElement | null
  /** Original layout, captured at activation (relative to the container). */
  tops: Map<string, number>
  heights: Map<string, number>
  gap: number
  order: string[]
}

const SPRING = 'transform 340ms var(--ease-spring-glide)'

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null
  while (node) {
    const style = window.getComputedStyle(node)
    if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) {
      return node
    }
    node = node.parentElement
  }
  return null
}

export function SortableList<T>({
  items,
  getId,
  onReorder,
  renderItem,
  className,
  itemLabel,
  longPressMs = 200
}: SortableListProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef(new Map<string, HTMLDivElement>())
  const sessionRef = useRef<DragSession | null>(null)
  const pressTimerRef = useRef<number | null>(null)
  const pressStartRef = useRef<{ x: number; y: number; id: string; pointerId: number } | null>(
    null
  )
  const suppressClickRef = useRef(false)
  const autoScrollRafRef = useRef<number | null>(null)
  const lastClientYRef = useRef(0)

  const [dragId, setDragId] = useState<string | null>(null)
  const [dragDeltaY, setDragDeltaY] = useState(0)
  const [previewOrder, setPreviewOrder] = useState<string[] | null>(null)
  const [hoverId, setHoverId] = useState<string | null>(null)
  const [pill, setPill] = useState<{ top: number; height: number; strong: boolean } | null>(null)

  const ids = useMemo(() => items.map(getId), [items, getId])
  const itemById = useMemo(() => {
    const map = new Map<string, T>()
    for (const item of items) map.set(getId(item), item)
    return map
  }, [items, getId])

  const clearPressTimer = useCallback(() => {
    if (pressTimerRef.current !== null) {
      window.clearTimeout(pressTimerRef.current)
      pressTimerRef.current = null
    }
    pressStartRef.current = null
  }, [])

  const stopAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null) {
      cancelAnimationFrame(autoScrollRafRef.current)
      autoScrollRafRef.current = null
    }
  }, [])

  /** Top offset each id would occupy in `order`, from the captured layout. */
  const previewTops = useCallback((session: DragSession, order: string[]) => {
    const tops = new Map<string, number>()
    let cursor = Math.min(...session.order.map((id) => session.tops.get(id) ?? 0))
    for (const id of order) {
      tops.set(id, cursor)
      cursor += (session.heights.get(id) ?? 0) + session.gap
    }
    return tops
  }, [])

  const updateDragPosition = useCallback(
    (clientY: number) => {
      const session = sessionRef.current
      if (!session) return
      const scrollDelta = session.scrollEl
        ? session.scrollEl.scrollTop - session.startScrollTop
        : 0
      const delta = clientY - session.startClientY + scrollDelta
      setDragDeltaY(delta)

      // Pointer centre of the lifted item, in container coordinates.
      const dragTop = (session.tops.get(session.dragId) ?? 0) + delta
      const dragCentre = dragTop + (session.heights.get(session.dragId) ?? 0) / 2

      const without = session.order.filter((id) => id !== session.dragId)
      let insertAt = without.length
      let cursor = Math.min(...session.order.map((id) => session.tops.get(id) ?? 0))
      for (let i = 0; i < without.length; i += 1) {
        const id = without[i]!
        const height = session.heights.get(id) ?? 0
        if (dragCentre < cursor + height / 2) {
          insertAt = i
          break
        }
        cursor += height + session.gap
      }
      const nextOrder = [...without.slice(0, insertAt), session.dragId, ...without.slice(insertAt)]
      setPreviewOrder((prev) => {
        if (prev && prev.length === nextOrder.length && prev.every((id, i) => id === nextOrder[i])) {
          return prev
        }
        return nextOrder
      })
      const tops = previewTops(session, nextOrder)
      setPill({
        top: tops.get(session.dragId) ?? dragTop,
        height: session.heights.get(session.dragId) ?? 0,
        strong: true
      })
    },
    [previewTops]
  )

  const endDrag = useCallback(
    (commit: boolean) => {
      const session = sessionRef.current
      stopAutoScroll()
      if (!session) return
      sessionRef.current = null
      const finalOrder = previewOrder ?? session.order
      setDragId(null)
      setDragDeltaY(0)
      setPreviewOrder(null)
      setPill(null)
      document.body.style.cursor = ''
      if (commit) {
        suppressClickRef.current = true
        window.setTimeout(() => {
          suppressClickRef.current = false
        }, 0)
        if (finalOrder.some((id, i) => id !== session.order[i])) {
          console.info('[MuseIsle Reborn] new order:', finalOrder)
          onReorder(finalOrder)
        }
      }
    },
    [onReorder, previewOrder, stopAutoScroll]
  )

  const activateDrag = useCallback(
    (id: string, pointerId: number, clientY: number) => {
      const container = containerRef.current
      if (!container || ids.length < 2) return
      const tops = new Map<string, number>()
      const heights = new Map<string, number>()
      for (const itemId of ids) {
        const el = itemRefs.current.get(itemId)
        if (!el) return
        tops.set(itemId, el.offsetTop)
        heights.set(itemId, el.offsetHeight)
      }
      const first = ids[0]!
      const second = ids[1]!
      const gap = Math.max(0, (tops.get(second) ?? 0) - ((tops.get(first) ?? 0) + (heights.get(first) ?? 0)))
      const scrollEl = findScrollParent(container)
      sessionRef.current = {
        pointerId,
        dragId: id,
        startClientY: clientY,
        startScrollTop: scrollEl?.scrollTop ?? 0,
        scrollEl,
        tops,
        heights,
        gap,
        order: [...ids]
      }
      lastClientYRef.current = clientY
      setDragId(id)
      setDragDeltaY(0)
      setPreviewOrder([...ids])
      setPill({ top: tops.get(id) ?? 0, height: heights.get(id) ?? 0, strong: true })
      document.body.style.cursor = 'grabbing'
      try {
        itemRefs.current.get(id)?.setPointerCapture(pointerId)
      } catch {
        // Pointer capture is best-effort; window listeners below still track.
      }
    },
    [ids]
  )

  // Window-level tracking while a drag is active (pointer capture can be lost
  // when the lifted element re-renders, so do not rely on it alone).
  useEffect(() => {
    if (!dragId) return
    const onMove = (e: PointerEvent) => {
      lastClientYRef.current = e.clientY
      updateDragPosition(e.clientY)
    }
    const onUp = () => endDrag(true)
    const onCancel = () => endDrag(false)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        endDrag(false)
      }
    }
    const onTouchMove = (e: TouchEvent) => e.preventDefault()
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey)
    document.addEventListener('touchmove', onTouchMove, { passive: false })
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('touchmove', onTouchMove)
    }
  }, [dragId, endDrag, updateDragPosition])

  // Edge auto-scroll while dragging inside a scrollable sidebar.
  useEffect(() => {
    if (!dragId) return
    const tick = () => {
      const session = sessionRef.current
      const scrollEl = session?.scrollEl
      if (session && scrollEl) {
        const rect = scrollEl.getBoundingClientRect()
        const y = lastClientYRef.current
        const edge = 36
        let speed = 0
        if (y < rect.top + edge) speed = -Math.ceil((rect.top + edge - y) / 4)
        else if (y > rect.bottom - edge) speed = Math.ceil((y - (rect.bottom - edge)) / 4)
        if (speed !== 0) {
          scrollEl.scrollTop += speed
          updateDragPosition(y)
        }
      }
      autoScrollRafRef.current = requestAnimationFrame(tick)
    }
    autoScrollRafRef.current = requestAnimationFrame(tick)
    return stopAutoScroll
  }, [dragId, stopAutoScroll, updateDragPosition])

  useEffect(() => clearPressTimer, [clearPressTimer])

  const handlePointerDown = (e: ReactPointerEvent, id: string) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return
    if (ids.length < 2) return
    const target = e.target as HTMLElement
    // Buttons, inputs and explicitly opted-out regions keep their own behaviour.
    if (target.closest('button, input, textarea, select, a, [data-no-drag]')) return
    clearPressTimer()
    pressStartRef.current = { x: e.clientX, y: e.clientY, id, pointerId: e.pointerId }
    pressTimerRef.current = window.setTimeout(() => {
      const start = pressStartRef.current
      pressTimerRef.current = null
      pressStartRef.current = null
      if (start) activateDrag(start.id, start.pointerId, start.y)
    }, longPressMs)
  }

  const handlePointerMove = (e: ReactPointerEvent) => {
    const start = pressStartRef.current
    if (!start || sessionRef.current) return
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 6) {
      clearPressTimer()
    }
  }

  const handleHover = (id: string) => {
    if (sessionRef.current) return
    setHoverId(id)
    const el = itemRefs.current.get(id)
    if (el) setPill({ top: el.offsetTop, height: el.offsetHeight, strong: false })
  }

  const clearHover = () => {
    if (sessionRef.current) return
    setHoverId(null)
    setPill(null)
  }

  const handleKeyDown = (e: React.KeyboardEvent, id: string) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return
    e.preventDefault()
    const index = ids.indexOf(id)
    const swapWith = e.key === 'ArrowUp' ? index - 1 : index + 1
    if (index < 0 || swapWith < 0 || swapWith >= ids.length) return
    const next = [...ids]
    ;[next[index], next[swapWith]] = [next[swapWith]!, next[index]!]
    console.info('[MuseIsle Reborn] new order:', next)
    onReorder(next)
  }

  const session = sessionRef.current
  const activeOrder = previewOrder ?? ids
  const tops = session && dragId ? previewTops(session, activeOrder) : null

  return (
    <div
      ref={containerRef}
      className={cn('relative', className)}
      onPointerLeave={clearHover}
      onClickCapture={(e) => {
        if (suppressClickRef.current) {
          e.preventDefault()
          e.stopPropagation()
        }
      }}
    >
      {/* Sliding pill / floating background indicator */}
      <div
        aria-hidden
        className={cn(
          'pointer-events-none absolute right-0 left-0 rounded-[10px] will-change-transform',
          pill?.strong
            ? 'border border-dashed border-ink-faint/70 bg-hover'
            : 'bg-hover'
        )}
        style={{
          height: pill?.height ?? 0,
          opacity: pill ? 1 : 0,
          transform: `translate3d(0, ${pill?.top ?? 0}px, 0)`,
          transition:
            'transform 320ms var(--ease-spring-glide), height 320ms var(--ease-spring-glide), opacity 150ms ease'
        }}
      />
      {ids.map((id) => {
        const item = itemById.get(id)
        if (!item) return null
        const isDragging = dragId === id
        let transform: string | undefined
        if (session && dragId) {
          if (isDragging) {
            transform = `translate3d(0, ${dragDeltaY}px, 0)`
          } else if (tops) {
            const shift = (tops.get(id) ?? 0) - (session.tops.get(id) ?? 0)
            transform = `translate3d(0, ${shift}px, 0)`
          }
        }
        return (
          <div
            key={id}
            ref={(el) => {
              if (el) itemRefs.current.set(id, el)
              else itemRefs.current.delete(id)
            }}
            data-sortable-id={id}
            aria-label={
              itemLabel
                ? `${itemLabel(item)}，按住拖动调整位置，Alt 加上下方向键也可以`
                : '按住拖动调整位置，Alt 加上下方向键也可以'
            }
            className={cn('relative select-none', isDragging && 'z-30')}
            style={{
              transform,
              transition: isDragging ? 'none' : session ? SPRING : undefined,
              touchAction: dragId ? 'none' : 'pan-y',
              willChange: session ? 'transform' : undefined
            }}
            onPointerDown={(e) => handlePointerDown(e, id)}
            onPointerMove={handlePointerMove}
            onPointerUp={clearPressTimer}
            onPointerCancel={clearPressTimer}
            onPointerEnter={() => handleHover(id)}
            onKeyDown={(e) => handleKeyDown(e, id)}
            onContextMenu={() => clearPressTimer()}
          >
            <div
              className={cn(
                'transition-[scale,box-shadow] duration-200 ease-out',
                isDragging && 'scale-[1.03] rounded-[10px] shadow-pop'
              )}
              style={isDragging ? { background: 'var(--color-surface)' } : undefined}
            >
              {renderItem(item, { dragging: isDragging, dragActive: Boolean(dragId) })}
            </div>
          </div>
        )
      })}
      <span className="sr-only" aria-live="polite">
        {dragId ? '正在拖动，松手放下，按 Esc 取消' : hoverId ? '' : ''}
      </span>
    </div>
  )
}
