import { useLayoutEffect, useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  Clock3,
  Globe2,
  Image as Picture,
  KeyRound,
  Layers,
  LockKeyhole,
  LockKeyholeOpen,
  Plus,
  Search,
  X,
} from 'lucide-react'
import { FcGoogle } from 'react-icons/fc'
import { FaGithub, FaWikipediaW, FaYoutube } from 'react-icons/fa'
import { SiBilibili, SiZhihu } from 'react-icons/si'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { IconButton } from '@/components/ui/icon-button'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogBody,
  DialogHeader,
  DialogFooter,
} from '@/components/ui/dialog'

import { Popover, PopoverContent } from '@/components/ui/popover'
import { Spinner } from '@/components/ui/spinner'
import { ScrollArea } from '@/components/ui/scroll-area'
import type { Visit } from './stream'
export function Address({
  url = '',
  searchTerm,
  items,
  go,
  onDismiss,
  home = false,
  editing = false,
  loading,
  failed,
}: {
  url?: string
  searchTerm?: string
  items: Visit[]
  go: (q: string) => void
  onDismiss?: () => void
  home?: boolean
  editing?: boolean
  loading?: boolean
  failed?: boolean
}) {
  const [draft, edit] = useState<string | null>(null),
    [suggest, setSuggest] = useState<string[]>([]),
    [index, select] = useState(-1)
  const input = useRef<HTMLInputElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const options = useRef<HTMLDivElement>(null)
  const readOnly = !home && !editing
  const address = searchTerm || url
  const value = readOnly ? address : (draft ?? address)
  useLayoutEffect(() => {
    const field = input.current
    if (home || !field) return
    if (editing) {
      field.closest('[role=tab]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      edit(field.value)
      field.focus({ preventScroll: true })
      field.select()
    } else {
      edit(null)
      field.blur()
      field.scrollLeft = 0
    }
  }, [editing, home])
  const query = draft?.trim() || ''
  const history = items
    .filter((item) => (item.title + ' ' + item.url).toLowerCase().includes(query.toLowerCase()))
    .slice(0, 4)
    .map((item) => item.url)
  const choices =
    query && query === address
      ? []
      : [...new Set([...history, ...(query ? [query, ...suggest] : [])])].slice(0, 7)
  useEffect(() => {
    select(-1)
    setSuggest([])
    if (!query || query === address || query.includes('/') || query.includes('.')) return
    const abort = new AbortController()
    const timer = setTimeout(
      () =>
        fetch('/api/suggest?q=' + encodeURIComponent(query), { signal: abort.signal })
          .then((r) => (r.ok ? r.json() : []))
          .then(setSuggest)
          .catch(() => {}),
      300,
    )
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [query, address])
  const submit = (q: string) => {
    if (q.trim()) {
      go(q)
      input.current?.blur()
      edit(null)
    }
  }
  useEffect(() => {
    options.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [index])
  const secure = url.startsWith('https:') && !failed
  const status = failed ? '连接失败' : secure ? '连接安全' : '连接不安全'
  const list = draft !== null && !readOnly && choices.length > 0 && (
    <ScrollArea ref={options} role="listbox" onMouseDown={(e) => e.preventDefault()}>
      {choices.map((q, i) => (
        <Button
          key={q}
          variant="ghost"
          leadingIcon={history.includes(q) ? <Clock3 /> : <Search />}
          role="option"
          aria-selected={i === index}
          onPointerDown={(e) => e.preventDefault()}
          type="button"
          onClick={() => submit(q)}
        >
          {q}
        </Button>
      ))}
    </ScrollArea>
  )
  return (
    <form
      ref={form}
      className={home ? 'search' : 'address'}
      onKeyDown={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault()
        submit(choices[index] ?? value)
      }}
    >
      <Input
        ref={input}
        readOnly={readOnly}
        tabIndex={readOnly ? -1 : 0}
        dir="ltr"
        enterKeyHint="go"
        aria-label={home ? '搜索或输入网址' : '地址栏'}
        autoComplete="off"
        spellCheck={false}
        placeholder="搜索或输入网址"
        value={value}
        onValueChange={edit}
        prefix={
          home || (editing && searchTerm) ? (
            <Search />
          ) : loading ? (
            <Spinner size="sm" />
          ) : url ? (
            <span title={status} role="img" aria-label={status}>
              {secure ? <LockKeyhole /> : <LockKeyholeOpen className="text-warning" />}
            </span>
          ) : (
            <Search />
          )
        }
        suffix={
          home ? (
            <IconButton type="submit" label="前往">
              <ArrowRight />
            </IconButton>
          ) : null
        }
        onFocus={(e) => {
          if (readOnly) return
          edit(value)
          e.target.select()
        }}
        onBlur={() => {
          edit(null)
          select(-1)
          onDismiss?.()
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Escape') input.current?.blur()
          if (choices.length && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
            e.preventDefault()
            if (e.key === 'ArrowDown') select((index + 1) % choices.length)
            else select(index <= 0 ? choices.length - 1 : index - 1)
          }
        }}
      />
      {home ? (
        list && <div className="suggest">{list}</div>
      ) : (
        <Popover open={!!list}>
          <PopoverContent
            className="suggest tab-suggest"
            anchor={form}
            align="start"
            alignOffset={-12}
            arrow={false}
            initialFocus={false}
            finalFocus={false}
          >
            {list}
          </PopoverContent>
        </Popover>
      )}
    </form>
  )
}
const shortcuts = [
  { name: 'Google', url: 'https://www.google.com', icon: <FcGoogle /> },
  { name: 'YouTube', url: 'https://www.youtube.com', icon: <FaYoutube color="#f03" /> },
  { name: 'GitHub', url: 'https://github.com', icon: <FaGithub color="#16191f" /> },
  { name: 'Wikipedia', url: 'https://zh.wikipedia.org', icon: <FaWikipediaW color="#141821" /> },
  { name: '哔哩哔哩', url: 'https://www.bilibili.com', icon: <SiBilibili color="#ed6892" /> },
  { name: '知乎', url: 'https://www.zhihu.com', icon: <SiZhihu color="#1677ff" /> },
]
type Link = { name: string; url: string; icon?: React.ReactNode }
export function Home({ go, items, login }: { go: (value: string) => void; items: Visit[]; login: boolean }) {
  const [date, tick] = useState(new Date()),
    [lake, theme] = useState(localStorage.wallpaper === 'lake')
  const [adding, open] = useState(false),
    [custom, update] = useState<Link[]>(() => JSON.parse(localStorage.shortcuts || '[]'))
  const [invalid, error] = useState(false)
  useEffect(() => {
    const timer = setInterval(() => tick(new Date()), 1000)
    return () => clearInterval(timer)
  }, [])
  const save = (next: Link[]) => {
    update(next)
    localStorage.shortcuts = JSON.stringify(next)
  }
  return (
    <section className={'home ' + (lake ? 'lake' : 'night')}>
      {login ? (
        <form
          className="login"
          onSubmit={async (e) => {
            e.preventDefault()
            const token = new FormData(e.currentTarget).get('token')
            const result = await fetch('/api/health', {
              headers: { Authorization: 'Bearer ' + String(token).trim() },
            })
            if (result.ok) location.replace('/')
            else error(true)
          }}
        >
          <div className="flex items-center justify-center gap-3 text-3xl font-semibold mb-6">
            <Layers className="text-sky-300" size={34} /> Tabstream
          </div>
          <Input
            prefix={<KeyRound />}
            type="password"
            autoComplete="current-password"
            name="token"
            required
            placeholder="访问令牌"
            aria-label="访问令牌"
            invalid={invalid}
          />
          {invalid && <p className="text-rose-200">令牌无效，请重新输入</p>}
          <Button type="submit" trailingIcon={<ArrowRight />}>
            进入浏览器
          </Button>
        </form>
      ) : (
        <div className="start">
          <time>
            {date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}
          </time>
          <div className="date">
            {date.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })}　
            {date.toLocaleDateString('zh-CN', { weekday: 'long' })}
          </div>
          <Address home go={go} items={items} />
          <div className="shortcuts">
            {[...shortcuts, ...custom].map((s, i) => (
              <div key={i} className="relative group">
                <Button variant="ghost" className="quick" title={s.name} onClick={() => go(s.url)}>
                  <span className="quick-body">
                    <span>{s.icon || <Globe2 className="text-slate-700" />}</span>
                    <span className="w-full truncate">{s.name}</span>
                  </span>
                </Button>
                {!s.icon && (
                  <IconButton
                    className="remove"
                    label="移除快捷方式"
                    onClick={() => save(custom.filter((v) => v !== s))}
                  >
                    <X />
                  </IconButton>
                )}
              </div>
            ))}
            {custom.length < 5 && (
              <Button variant="ghost" className="quick add" onClick={() => open(true)}>
                <span className="quick-body">
                  <span>
                    <Plus />
                  </span>
                  添加
                </span>
              </Button>
            )}
          </div>
        </div>
      )}
      <IconButton
        className="wallpaper"
        label="切换壁纸"
        onClick={() => {
          localStorage.wallpaper = lake ? 'night' : 'lake'
          theme(!lake)
        }}
      >
        <Picture />
      </IconButton>
      <Dialog open={adding} onOpenChange={open}>
        <DialogContent size="sm" closeLabel="关闭">
          <form
            className="dialog-form"
            onSubmit={(e) => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              save([...custom, { name: String(data.get('name')), url: String(data.get('url')) }])
              open(false)
            }}
          >
            <DialogHeader>
              <DialogTitle>添加快捷方式</DialogTitle>
            </DialogHeader>
            <DialogBody className="grid gap-3">
              <Input required name="name" maxLength={10} placeholder="名称" />
              <Input required name="url" placeholder="网址" />
            </DialogBody>
            <DialogFooter>
              <Button type="submit">添加</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  )
}
