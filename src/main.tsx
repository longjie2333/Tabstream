import { Component, useEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Download,
  Bookmark,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Copy,
  Ellipsis,
  Maximize,
  Minimize,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Signal,
  Activity,
  X,
  ClipboardPaste,
  History,
  RotateCcw,
  ChevronRight,
  Globe,
} from 'lucide-react'
import { ActionTooltip, IconButton, IconButtonProvider, Keys } from '@/components/ui/icon-button'
import { Button, buttonVariants } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { BrowserTabs } from './browser-tabs'
import { ToastProvider, Toaster } from '@/components/ui/toast'
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogBody,
} from '@/components/ui/dialog'
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
} from '@/components/ui/context-menu'
import { SettingsRow, SettingsSwitch } from '@/components/ui/settings-row'
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Bookmarks } from './bookmarks'
import { Diagnostics, HistoryList, Downloads, Upload } from './library'
import { ZoomControl } from '@/components/ui/zoom-control'
import { KeyValueList, KeyValue } from '@/components/ui/key-value-list'
import { ErrorState } from '@/components/ui/error-state'
import { Banner, BannerAction } from '@/components/ui/banner'
import { TopLoader } from '@/components/ui/top-loader'
import { Home } from './home'
import { EgressSettings } from './egress'
import { notifications, tell, useSession, type FileTarget } from './session'
import type { Prompt, Send } from './stream'
import './style.css'

class Boundary extends Component<{ children: ReactNode }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? (
      <ErrorState heading="界面加载失败" retryLabel="重新载入" onRetry={() => location.reload()} />
    ) : (
      this.props.children
    )
  }
}
function Question({ dialog: d, send }: { dialog: Prompt; send: Send }) {
  const [value, set] = useState(d.initial || '')
  const answer = (accept: boolean) => send('answer', { id: d.id, accept, value })
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) answer(false)
      }}
    >
      <DialogContent size="sm" showCloseButton={false}>
        <form
          className="dialog-form"
          onSubmit={(e) => {
            e.preventDefault()
            answer(true)
          }}
        >
          <DialogHeader>
            <DialogTitle>{d.origin || '网页提示'}</DialogTitle>
          </DialogHeader>
          <DialogBody className="grid gap-3">
            <DialogDescription className="break-all whitespace-pre-wrap">{d.message}</DialogDescription>
            {d.kind === 'prompt' && <Input autoFocus value={value} onValueChange={set} />}
          </DialogBody>
          <DialogFooter>
            {d.kind !== 'alert' && (
              <Button type="button" variant="secondary" onClick={() => answer(false)}>
                {d.kind === 'permission' ? '拒绝' : '取消'}
              </Button>
            )}
            <Button type="submit">{d.kind === 'permission' ? '允许' : '确定'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
function MenuAction({
  icon,
  children,
  shortcut,
  hint,
  onClick,
}: {
  icon: ReactNode
  children: string
  shortcut?: string
  hint?: ReactNode
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className={buttonVariants({ variant: 'ghost' }) + ' menu-action'}
      aria-label={children}
      aria-haspopup={hint ? 'menu' : undefined}
      onClick={onClick}
    >
      {icon}
      {children}
      {shortcut && <Keys keys={shortcut} className="ml-auto" />}
      {hint && <span className="ml-auto flex items-center text-fg-3">{hint}</span>}
    </button>
  )
}
const modes: Record<string, string> = { auto: '自动', jpeg: 'JPEG', h264: 'H.264' }
function App() {
  const menu = useRef<HTMLButtonElement>(null)
  const menuAnchor = useRef<HTMLSpanElement>(null)
  const [target, setTarget] = useState<FileTarget>()
  const openFiles = (target: FileTarget) => {
    setTarget(target)
    show('上传文件')
  }
  const {
    state,
    status,
    stats,
    items,
    prefs,
    passkeyIssue,
    adjust,
    owned,
    send,
    zoom,
    dropFiles,
    bookmarks,
    clientId,
    result,
    active,
    choose,
    close,
    canvas,
    ime,
    area,
    retry,
  } = useSession(openFiles)
  const [panel, show] = useState(''),
    [query, find] = useState(''),
    [full, fullscreen] = useState(false),
    [pasteOpen, setPasteOpen] = useState(false),
    [pasteText, setPasteText] = useState('')
  const busy = state.agent || !owned
  const ready = status === 'ready'
  const home = !active?.url && !active?.error
  const go = (url: string) => {
    if (!busy) {
      send('navigate', { url, tab: active?.id })
      show('')
    }
  }
  const previousTabs = useRef(new Set<string>())
  const add = () => {
    if (busy || !ready) return
    previousTabs.current = new Set(state.tabs.map((tab) => tab.id))
    show('新建')
    send('new')
  }
  useEffect(() => {
    if (panel !== '新建' || !active || previousTabs.current.has(active.id)) return
    previousTabs.current.clear()
    show(active.url ? '' : active.id)
  }, [panel, active])
  const editAddress = (id: string) => {
    if (busy || !ready) return
    if (panel === id) document.querySelector<HTMLInputElement>('.address input')?.select()
    else show(id)
  }

  const search = (step = 0) => send('find', { query, step })
  const reload = () => send(active?.loading ? 'stop' : 'reload')
  // 异步剪贴板只在安全上下文（HTTPS 或 localhost）且获得授权时可用；普通 HTTP 或拒绝授权时，
  // 退回一个临时输入框：浏览器原生粘贴事件（Ctrl+V / ⌘V）不依赖安全上下文，粘贴后再发送到远程页面。
  const paste = async () => {
    if (window.isSecureContext && navigator.clipboard?.readText) {
      try {
        const text = await navigator.clipboard.readText()
        if (text) send('text', { text })
        return
      } catch {
        // 未授权或页面未聚焦，改为手动粘贴。
      }
    }
    setPasteText('')
    setPasteOpen(true)
  }
  const sendPasted = () => {
    const text = pasteText
    setPasteOpen(false)
    if (text) send('text', { text })
  }
  useEffect(() => {
    if (panel !== '查找') return
    const timer = setTimeout(() => search(), 140)
    return () => clearTimeout(timer)
  }, [query, panel, active?.id])
  useEffect(() => {
    if (panel === '查找') return () => send('find', { query: '' })
  }, [panel])
  useEffect(() => {
    const change = () => fullscreen(!!document.fullscreenElement)
    const handle = (e: KeyboardEvent) => {
      if (e.isComposing || !(e.ctrlKey || e.metaKey)) return
      switch (e.code) {
        case 'KeyT':
          add()
          break
        case 'KeyW':
          if (active) close(active.id)
          break
        case 'KeyD':
          if (ready && !busy && active?.url) {
            send('addBookmark', { tab: active.id, url: active.url })
            show('收藏夹')
          }
          break
        case 'KeyF':
          show('查找')
          break
        case 'KeyR':
          reload()
          break
        case 'KeyL':
          if (active) editAddress(active.id)
          break
        case 'Digit0':
          zoom(100)
          break
        case 'Equal':
          zoom(prefs.zoom + 10)
          break
        case 'Minus':
          zoom(prefs.zoom - 10)
          break
        default:
          return
      }
      e.preventDefault()
    }
    document.addEventListener('fullscreenchange', change)
    window.addEventListener('keydown', handle, true)
    return () => {
      document.removeEventListener('fullscreenchange', change)
      window.removeEventListener('keydown', handle, true)
    }
  })
  const toggle = (name: string) => (open: boolean) =>
    show((current) => (open ? name : current === name ? '' : current))
  // 二级菜单：仍在「菜单」这个弹层里，只是换了一页内容；关闭弹层或返回键回到主菜单。
  const menuPanel = panel === '菜单' ? '菜单' : panel === '出口与身份' ? '菜单' : ''
  const menuToggle = (open: boolean) => show((current) => (open ? (current === '出口与身份' ? current : '菜单') : current === '菜单' || current === '出口与身份' ? '' : current))
  useEffect(() => {
    if (state.dialog || busy || !ready) show('')
  }, [state.dialog?.id, busy, ready])
  useEffect(() => {
    if (panel !== '上传文件') setTarget(undefined)
    else if (target?.tab !== active?.id) show('')
  }, [panel, active?.id, target])
  const navigation = (
    <>
      <IconButton label="后退" disabled={!active?.back} tooltipSide="bottom" onClick={() => send('back')}>
        <ArrowLeft />
      </IconButton>
      <IconButton
        label="前进"
        disabled={!active?.forward}
        tooltipSide="bottom"
        onClick={() => send('forward')}
      >
        <ArrowRight />
      </IconButton>
      <IconButton label={active?.loading ? '停止' : '刷新'} tooltipSide="bottom" onClick={reload}>
        {active?.loading ? <X /> : <RotateCw />}
      </IconButton>
    </>
  )
  const header = (
    <header
      className="toolbar"
      onDoubleClick={(event) => {
        const target = event.target as Element
        if (
          !event.currentTarget.contains(target) ||
          event.clientY > event.currentTarget.getBoundingClientRect().bottom
        )
          return
        if (!target.closest('button, form, [role=scrollbar], [role=tab]')) add()
      }}
    >
      <div className="navigation">{navigation}</div>
      <BrowserTabs
        tabs={state.tabs}
        active={active}
        items={items}
        editing={!!active && panel === active.id}
        onEdit={editAddress}
        onDismiss={() => {
          if (active) toggle(active.id)(false)
        }}
        choose={choose}
        close={close}
        go={go}
      />
      <IconButton label="新建标签页" shortcut="Ctrl T" tooltipSide="bottom" onClick={add}>
        <Plus />
      </IconButton>
      <Popover open={panel === '性能统计'} onOpenChange={toggle('性能统计')}>
        <ActionTooltip content="性能统计" side="bottom">
          <PopoverTrigger className="status" variant="bare" aria-label="性能统计">
            <Signal size={15} className={ready ? 'text-emerald-400' : ''} />
            {ready ? (stats.rtt ? stats.rtt + ' ms' : '已连接') : status === 'login' ? '未登录' : '连接中'}
          </PopoverTrigger>
        </ActionTooltip>
        <PopoverContent
          align="end"
          size="sm"
          arrow={false}
          className="panel performance"
          aria-label="性能统计"
        >
          <ScrollArea contentClassName="px-3 py-1.5">
            <KeyValueList labelWidth={64} className="tabular-nums" data-testid="metrics">
              <KeyValue label="传输模式">{modes[state.mode]}</KeyValue>
              <KeyValue label="分辨率">
                {state.width} × {state.height}
              </KeyValue>
              <KeyValue label="帧率">{stats.fps} fps</KeyValue>
              <KeyValue label="码率">{stats.kbps} kbps</KeyValue>
              <KeyValue label="帧龄">{stats.age} ms</KeyValue>
              <KeyValue label="往返延迟">{stats.rtt} ms</KeyValue>
            </KeyValueList>
          </ScrollArea>
        </PopoverContent>
      </Popover>

      <div className="actions">
        <div className="mobile-navigation">{navigation}</div>
        <IconButton label="下载" tooltipSide="bottom" onClick={() => show('下载')}>
          <Download />
        </IconButton>
        <IconButton label="收藏夹" tooltipSide="bottom" onClick={() => show('收藏夹')}>
          <Bookmark
            fill={active?.url && bookmarks.some((item) => item.url === active.url) ? 'currentColor' : 'none'}
          />
        </IconButton>
        <Popover open={panel === '查找'} onOpenChange={toggle('查找')}>
          <PopoverContent
            anchor={menuAnchor}
            align="end"
            size="lg"
            arrow={false}
            className="panel"
            aria-label="查找"
            finalFocus={menu}
          >
            <ScrollArea contentClassName="p-2">
              <form
                className="flex items-center gap-1"
                onSubmit={(e) => {
                  e.preventDefault()
                  search(1)
                }}
              >
                <Input
                  className="min-w-0 flex-1"
                  autoFocus
                  aria-label="在页面中查找"
                  placeholder="在页面中查找"
                  value={query}
                  onValueChange={find}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && e.shiftKey) {
                      e.preventDefault()
                      search(-1)
                    }
                  }}
                  suffix={
                    query && result.query === query ? (
                      <span className="whitespace-nowrap">
                        {result.count ? result.index + '/' + result.count : '无结果'}
                      </span>
                    ) : null
                  }
                />
                <IconButton type="button" label="上一个" onClick={() => search(-1)}>
                  <ChevronUp />
                </IconButton>
                <IconButton type="submit" label="下一个">
                  <ChevronDown />
                </IconButton>
                <IconButton type="button" label="关闭查找" onClick={() => show('')}>
                  <X />
                </IconButton>
              </form>
            </ScrollArea>
          </PopoverContent>
        </Popover>
        <Popover open={!!menuPanel} onOpenChange={menuToggle}>
          <span ref={menuAnchor} className="inline-flex shrink-0">
            <PopoverTrigger
              ref={menu}
              variant="bare"
              render={
                <IconButton label="菜单" tooltipSide="bottom">
                  <Ellipsis />
                </IconButton>
              }
            />
          </span>
          <PopoverContent
            anchor={menuAnchor}
            align="end"
            className="panel browser-menu"
            arrow={false}
            aria-label="菜单"
            finalFocus={!panel ? menu : false}
          >
            {panel === '出口与身份' ? (
              <EgressSettings onBack={() => show('菜单')} clientId={clientId} />
            ) : (
            <ScrollArea contentClassName="p-1.5">
              <MenuAction icon={<Search />} shortcut="Ctrl F" onClick={() => show('查找')}>
                查找
              </MenuAction>
              <MenuAction
                icon={<X />}
                shortcut="Ctrl W"
                onClick={() => {
                  show('')
                  if (active) close(active.id)
                }}
              >
                关闭标签页
              </MenuAction>
              <MenuAction icon={<Plus />} shortcut="Ctrl T" onClick={add}>
                新建标签页
              </MenuAction>
              <MenuAction
                icon={full ? <Minimize /> : <Maximize />}
                onClick={() => {
                  show('')
                  if (full) document.exitFullscreen()
                  else document.documentElement.requestFullscreen()
                }}
              >
                {full ? '退出全屏' : '进入全屏'}
              </MenuAction>
              <MenuAction icon={<History />} onClick={() => show('历史记录')}>
                历史记录
              </MenuAction>
              <MenuAction icon={<Activity />} onClick={() => show('访问诊断')}>
                访问诊断
              </MenuAction>
              <MenuAction icon={<Globe />} onClick={() => show('出口与身份')} hint={<ChevronRight />}>
                出口与身份
              </MenuAction>
              <div className="preferences">
                <label>传输模式</label>
                <SegmentedControl
                  aria-label="传输模式"
                  fill
                  value={prefs.mode}
                  onValueChange={(mode) => {
                    adjust({ mode })
                    tell('已切换至' + modes[mode] + '模式')
                  }}
                >
                  {Object.entries(modes).map(([value, label]) => (
                    <SegmentedControlItem
                      key={value}
                      value={value}
                      disabled={value === 'h264' && !window.VideoDecoder}
                    >
                      {label}
                    </SegmentedControlItem>
                  ))}
                </SegmentedControl>
                {!window.VideoDecoder && <p className="text-xs text-fg-3">H.264 需要 HTTPS 和 WebCodecs</p>}
                <SettingsRow label="画质">
                  <IconButton size="sm" label="重置画质" onClick={() => adjust({ quality: 76 })}>
                    <RotateCcw />
                  </IconButton>
                  <ZoomControl
                    label="画质"
                    size="sm"
                    min={0.35}
                    max={0.95}
                    steps={[0.35, 0.45, 0.55, 0.65, 0.75, 0.85, 0.95]}
                    presets={[0.35, 0.55, 0.75, 0.95]}
                    value={prefs.quality / 100}
                    onValueChange={(v) => adjust({ quality: Math.round(v * 100) })}
                  />
                </SettingsRow>
                <SettingsRow label="页面缩放">
                  <IconButton size="sm" label="重置为 100%" onClick={() => zoom(100)}>
                    <RotateCcw />
                  </IconButton>
                  <ZoomControl
                    size="sm"
                    min={0.5}
                    max={2}
                    steps={[0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]}
                    value={prefs.zoom / 100}
                    onValueChange={(v) => zoom(v * 100)}
                  />
                </SettingsRow>
                <SettingsRow label="滚动预测">
                  <SettingsSwitch
                    checked={prefs.predict}
                    onCheckedChange={(predict) => adjust({ predict })}
                  />
                </SettingsRow>
                <SettingsRow
                  label="本机通行密钥"
                  disabled={!!passkeyIssue || busy}
                  description={passkeyIssue || undefined}
                >
                  <SettingsSwitch
                    checked={prefs.passkeys && !passkeyIssue}
                    onCheckedChange={(passkeys) => adjust({ passkeys })}
                  />
                </SettingsRow>
              </div>
            </ScrollArea>
            )}
          </PopoverContent>
        </Popover>
      </div>
      <TopLoader loading={!!active?.loading} position="absolute" />
    </header>
  )

  return (
    <IconButtonProvider delay={400}>
      {status !== 'login' && header}
      {busy && (
        <Banner
          dismissible={false}
          action={<BannerAction onClick={() => send('takeover')}>接管</BannerAction>}
        >
          {state.agent ? 'Agent 正在控制浏览器' : '另一窗口正在控制浏览器'}
        </Banner>
      )}
      <div
        className="area"
        ref={area}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          dropFiles(Array.from(e.dataTransfer.files))
        }}
      >
        <ContextMenu
          open={panel === 'context'}
          onOpenChange={(v) => show((current) => (v ? 'context' : current === 'context' ? '' : current))}
        >
          <ContextMenuTrigger className="surface">
            <canvas aria-label="远程浏览器" ref={canvas} />
            <canvas aria-hidden="true" className="edge" height="1" />
            {status === 'offline' ? (
              <ErrorState
                className="overlay"
                heading="连接已中断，正在重新连接"
                retryLabel="立即重试"
                onRetry={() => retry.current()}
              />
            ) : active?.error ? (
              <ErrorState
                className="overlay"
                heading={active.error}
                retryLabel="重试"
                onRetry={() => send('reload')}
              />
            ) : home ? (
              <Home go={go} items={items} login={status === 'login'} />
            ) : null}
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem icon={<ArrowLeft />} disabled={!active?.back} onClick={() => send('back')}>
              后退
            </ContextMenuItem>
            <ContextMenuItem
              icon={<ArrowRight />}
              disabled={!active?.forward}
              onClick={() => send('forward')}
            >
              前进
            </ContextMenuItem>
            <ContextMenuItem icon={<RefreshCw />} onClick={reload}>
              刷新
            </ContextMenuItem>
            <ContextMenuItem icon={<Copy />} onClick={() => send('copy')}>
              复制
            </ContextMenuItem>
            <ContextMenuItem icon={<ClipboardPaste />} onClick={paste}>
              粘贴
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
        <textarea
          ref={ime}
          className="ime"
          aria-label="远程键盘输入"
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      {state.dialog && !busy && <Question dialog={state.dialog} key={state.dialog.id} send={send} />}
      <Dialog
        open={pasteOpen}
        onOpenChange={(open) => {
          setPasteOpen(open)
          if (!open) setPasteText('')
        }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>粘贴到网页</DialogTitle>
          </DialogHeader>
          <DialogBody className="grid gap-3">
            <DialogDescription>
              当前页面无法直接读取本机剪贴板。请在下面的输入框中按 Ctrl+V（Mac 为 ⌘V）粘贴，再点击“粘贴到网页”。
            </DialogDescription>
            <textarea
              aria-label="粘贴内容"
              autoFocus
              className="min-h-24 w-full resize-y rounded-lg border border-line-2 bg-frame px-3 py-2 text-[13px] text-fg outline-none focus:border-fg-3"
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault()
                  sendPasted()
                }
              }}
            />
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setPasteOpen(false)}>
              取消
            </Button>
            <Button type="button" disabled={!pasteText} onClick={sendPasted}>
              粘贴到网页
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={panel === '历史记录'} onOpenChange={toggle('历史记录')}>
        <HistoryList items={items} send={send} go={go} busy={busy} />
      </Dialog>
      <Dialog open={panel === '访问诊断'} onOpenChange={toggle('访问诊断')}>
        <Diagnostics />
      </Dialog>
      <Dialog open={panel === '收藏夹'} onOpenChange={toggle('收藏夹')}>
        <DialogContent closeLabel="关闭" className="bookmark-dialog">
          <Bookmarks active={active} items={bookmarks} send={send} go={go} busy={busy} />
        </DialogContent>
      </Dialog>
      <Dialog open={panel === '下载'} onOpenChange={toggle('下载')}>
        <Downloads downloads={state.downloads} send={send} busy={busy} />
      </Dialog>
      {target && panel === '上传文件' && (
        <Dialog open onOpenChange={toggle('上传文件')}>
          <Upload
            key={target.id}
            target={target}
            clientId={clientId}
            onDone={() => toggle('上传文件')(false)}
          />
        </Dialog>
      )}
      <Toaster position="bottom-center" />
    </IconButtonProvider>
  )
}
createRoot(document.getElementById('root')!).render(
  <Boundary>
    <ToastProvider manager={notifications}>
      <App />
    </ToastProvider>
  </Boundary>,
)
