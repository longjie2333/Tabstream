import { useEffect, useRef, useState } from 'react'
import { Globe2, X } from 'lucide-react'
import { Tabs, TabsList, TabsTab } from '@/components/ui/tabs'
import { Spinner } from '@/components/ui/spinner'
import { Address } from './home'
import type { Tab, Visit } from './stream'

function useEdgeScroll(hasTabs: boolean) {
  const region = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const viewport = region.current?.querySelector<HTMLElement>('[data-scroll-viewport]')
    if (!viewport || !hasTabs) return
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    let frame = 0,
      lastFrame = 0,
      remainder = 0
    let lastX = 0,
      lastMove = 0,
      velocity = 0,
      edge = 0

    function stop() {
      cancelAnimationFrame(frame)
      frame = remainder = edge = lastMove = velocity = 0
    }
    const scroll = (now: number) => {
      const elapsed = Math.max(0, Math.min(now - lastFrame, 40))
      lastFrame = Math.max(now, lastFrame)
      // Fast approaches give a short boost. Holding the pointer still keeps a steady speed.
      const approach = Math.max(0, velocity * Math.sign(edge))
      const boost = reduced.matches ? 0 : Math.tanh(approach) * Math.exp((lastMove - now) / 240)
      const speed = (reduced.matches ? 0.32 : 0.62) + 0.94 * boost
      remainder += elapsed * edge * Math.abs(edge) * speed
      const pixels = Math.trunc(remainder)
      remainder -= pixels
      if (pixels) viewport.scrollLeft += pixels
      const limit = viewport.scrollWidth - viewport.clientWidth
      if (edge < 0 ? viewport.scrollLeft <= 0 : viewport.scrollLeft >= limit - 1) return stop()
      frame = requestAnimationFrame(scroll)
    }
    const move = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || event.buttons || viewport.scrollWidth <= viewport.clientWidth)
        return stop()
      const { left, right, width } = viewport.getBoundingClientRect()
      const zone = Math.min(64, width * 0.18)
      const x = event.clientX
      const now = performance.now()
      const dt = now - lastMove
      const dx = x - lastX
      if (lastMove && dt < 120) velocity = velocity * 0.4 + (0.6 * dx) / Math.max(dt, 4)
      else velocity = 0
      lastX = x
      lastMove = now
      edge = Math.max(0, 1 - (right - x) / zone) - Math.max(0, 1 - (x - left) / zone)
      if (!edge) {
        cancelAnimationFrame(frame)
        frame = remainder = 0
      } else if (!frame) {
        lastFrame = now + 70
        frame = requestAnimationFrame(scroll)
      }
    }
    const controller = new AbortController()
    const options = { signal: controller.signal }
    viewport.addEventListener('pointermove', move, options)
    for (const type of ['pointerleave', 'pointerdown', 'pointercancel', 'wheel', 'keydown'])
      viewport.addEventListener(type, stop, options)
    window.addEventListener('blur', stop, options)
    return () => {
      controller.abort()
      stop()
    }
  }, [hasTabs])
  return region
}

function SiteIcon({ tab }: { tab: Tab }) {
  const [failed, setFailed] = useState('')
  const src = tab.icon && '/api/icon?id=' + tab.id + '&v=' + encodeURIComponent(tab.icon.split('?')[0])
  return (
    <span className="site-icon">
      {tab.loading ? (
        <Spinner size="sm" />
      ) : src && src !== failed ? (
        <img width="16" height="16" alt="" src={src} onError={() => setFailed(src)} />
      ) : (
        <Globe2 />
      )}
    </span>
  )
}

type BrowserTabsProps = {
  tabs: Tab[]
  active?: Tab
  items: Visit[]
  editing: boolean
  onEdit: (id: string) => void
  onDismiss: () => void
  choose: (id: string) => boolean
  close: (id: string) => void
  go: (url: string) => void
}

export function BrowserTabs({
  tabs,
  active,
  items,
  editing,
  onEdit,
  onDismiss,
  choose,
  close,
  go,
}: BrowserTabsProps) {
  const region = useEdgeScroll(tabs.length > 0)
  return (
    <div className="tab-region" ref={region}>
      {tabs.length > 0 && (
        <Tabs
          variant="pill"
          value={active?.id}
          onValueChange={(id, details) => {
            if (details.event.type === 'keydown') choose(String(id))
          }}
        >
          <TabsList activateOnFocus={false} aria-label="标签页">
            {tabs.map((tab) => {
              const current = active?.id === tab.id
              const pageTitle = tab.title && tab.title !== 'about:blank' ? tab.title : tab.url
              const title = tab.url ? pageTitle : '新标签页'
              return (
                <TabsTab
                  key={tab.id}
                  value={tab.id}
                  render={<div />}
                  nativeButton={false}
                  data-id={tab.id}
                  aria-label={title}
                  className="tab"
                  onClick={() => {
                    if (choose(tab.id) && !editing) onEdit(tab.id)
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) close(tab.id)
                  }}
                >
                  {current ? (
                    <Address
                      url={tab.url}
                      searchTerm={tab.query}
                      loading={tab.loading}
                      failed={!!tab.error}
                      editing={editing}
                      go={go}
                      items={items}
                      onDismiss={onDismiss}
                    />
                  ) : (
                    <>
                      <SiteIcon tab={tab} />
                      <span className="tab-title flex-1 truncate" title={title}>
                        {title}
                      </span>
                    </>
                  )}
                  <button
                    type="button"
                    tabIndex={-1}
                    className="close"
                    aria-label="关闭标签页"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation()
                      onDismiss()
                      close(tab.id)
                    }}
                  >
                    <X />
                  </button>
                </TabsTab>
              )
            })}
          </TabsList>
        </Tabs>
      )}
    </div>
  )
}
