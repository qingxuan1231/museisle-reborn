import { useMemo, useState } from 'react'
import { RotateCcw, Shuffle } from 'lucide-react'
import { SortableList } from './SortableList'

/**
 * Development-only drag-to-reorder preview (`?dragPreview=1` in `npm run dev`).
 *
 * Uses the exact same SortableList as the real sidebar, fed with high-fidelity
 * edge-case data — long names/notes that wrap to several lines, empty notes,
 * emoji and symbol soup — so the FLIP animation and sliding pill can be
 * stress-tested without touching real accounts, partitions or proxies.
 * Never reachable in a packaged build (guarded by import.meta.env.DEV).
 */

interface PreviewAccount {
  id: string
  name: string
  note: string
  badge: string
}

const INITIAL: PreviewAccount[] = [
  { id: 'p01', name: '白酥酥', note: '空闲 · HK 316ms', badge: 'HK' },
  { id: 'p02', name: '晚晴妈妈', note: '离线 · 上次活跃 2 小时前', badge: 'JP' },
  { id: 'p03', name: '黑酥酥', note: '空闲 · 额度重置后恢复同步', badge: 'HK' },
  { id: 'p04', name: '玉米', note: '空闲', badge: 'US' },
  {
    id: 'p05',
    name: '负责长篇连载与世界观一致性维护的写作助手（第二分身）',
    note: '超长备注压测：这一条的说明故意写得很长很长，用来验证卡片高度不一致时滑动指示器和周围卡片的让位动画会不会错位、闪烁或者把落点算错，拖过它的时候请盯着指示器的高度变化。',
    badge: 'SG'
  },
  { id: 'p06', name: '代码审查', note: '忙碌 · 正在跑 CI', badge: 'DE' },
  { id: 'p07', name: 'A', note: '', badge: '--' },
  { id: 'p08', name: '数据分析 📊✨', note: '（括号）/斜杠/与 emoji 混排 ✓', badge: 'KR' },
  { id: 'p09', name: '翻译-日英中三语', note: '空闲 · TW 88ms', badge: 'TW' },
  {
    id: 'p10',
    name: 'Muse Research Assistant for Cross-Border E-Commerce Operations',
    note: 'Long English name + note wrapping test: the pill must resize smoothly while siblings glide.',
    badge: 'GB'
  },
  { id: 'p11', name: '客服值班', note: '', badge: 'HK' },
  { id: 'p12', name: '12345678901234567890', note: '长数字串 20261230142400', badge: 'FR' },
  { id: 'p13', name: '独立空间 · 私人', note: '对协调者与群聊不可见 · 零脚本注入', badge: 'NL' },
  { id: 'p14', name: '周末才上线的小助手', note: '离线', badge: 'AU' }
]

export function DragPreview() {
  const [order, setOrder] = useState<string[]>(INITIAL.map((item) => item.id))
  const items = useMemo(
    () => order.map((id) => INITIAL.find((item) => item.id === id)!).filter(Boolean),
    [order]
  )

  const shuffle = () => {
    const next = [...order]
    for (let i = next.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[next[i], next[j]] = [next[j]!, next[i]!]
    }
    console.info('[MuseIsle Reborn] drag preview shuffled:', next)
    setOrder(next)
  }

  return (
    <div className="flex h-full justify-center overflow-y-auto bg-canvas py-8">
      <div className="w-[340px] shrink-0">
        <div className="mb-3 flex items-center justify-between px-1">
          <div>
            <h1 className="text-[14px] font-semibold text-ink">拖动排序预览</h1>
            <p className="text-[11px] text-ink-muted">按住卡片 200ms 后拖动 · Esc 取消 · Alt+↑/↓</p>
          </div>
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={() => setOrder(INITIAL.map((item) => item.id))}
              className="press flex items-center gap-1 whitespace-nowrap rounded-[7px] border border-line bg-surface px-2 py-1 text-[11px] text-ink-secondary hover:text-ink"
            >
              <RotateCcw className="size-3" /> 重置数据
            </button>
            <button
              type="button"
              onClick={shuffle}
              className="press flex items-center gap-1 whitespace-nowrap rounded-[7px] border border-line bg-surface px-2 py-1 text-[11px] text-ink-secondary hover:text-ink"
            >
              <Shuffle className="size-3" /> 随机打乱
            </button>
          </div>
        </div>
        <SortableList
          items={items}
          getId={(item) => item.id}
          itemLabel={(item) => item.name}
          onReorder={(orderedIds) => {
            console.info('[MuseIsle Reborn] drag preview order:', orderedIds)
            setOrder(orderedIds)
          }}
          className="flex flex-col gap-0.5"
          renderItem={(item) => (
            <div className="flex items-start gap-2.5 rounded-[10px] px-2 py-2">
              <div className="grid size-[34px] shrink-0 place-items-center rounded-full bg-active text-[12px] font-semibold text-ink-secondary">
                {item.name.slice(0, 1)}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="text-[13px] leading-4 font-semibold break-words text-ink">
                    {item.name}
                  </span>
                  <span className="shrink-0 text-[10px] font-semibold text-ink-secondary">
                    {item.badge}
                  </span>
                </div>
                {item.note ? (
                  <p className="mt-0.5 text-[11.5px] leading-4 break-words text-ink-muted">
                    {item.note}
                  </p>
                ) : null}
              </div>
            </div>
          )}
        />
        <p className="mt-3 px-1 text-[11px] break-all text-ink-faint">
          当前顺序：{order.join(' → ')}
        </p>
      </div>
    </div>
  )
}
