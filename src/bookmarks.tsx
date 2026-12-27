import { useEffect, useRef, useState, type PointerEvent } from 'react'
import {
  ArrowLeft,
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  Globe2,
  GripVertical,
  Pencil,
  Search,
  Trash2,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ScrollArea } from '@/components/ui/scroll-area'
import type { BookmarkItem, Send, Tab } from './stream'

type Props = {
  items: BookmarkItem[]
  active?: Tab
  go: (url: string) => void
  send: Send
  busy: boolean
}

function nameOf(item: BookmarkItem) {
  if (item.title && !/^https?:\/\//i.test(item.title)) return item.title
  return item.url ? new URL(item.url).hostname : item.title
}

function FolderPicker({
  items,
  exclude,
  parent,
  select,
}: {
  items: BookmarkItem[]
  exclude?: string
  parent: string
  select: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const folders = new Map(items.filter((item) => !item.url).map((item) => [item.id, item]))
  const choices = new Map([['', '收藏夹']])
  for (const folder of folders.values()) {
    const path: string[] = []
    let current: BookmarkItem | undefined = folder
    while (current && current.id !== exclude) {
      path.unshift(current.title)
      current = folders.get(current.parent)
    }
    if (!current) choices.set(folder.id, path.join(' / '))
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger aria-label="所在文件夹" className="w-full">
        <Folder size={16} />
        <span className="truncate flex-1 text-left">{choices.get(parent)}</span>
        <ChevronDown size={14} />
      </PopoverTrigger>
      <PopoverContent arrow={false} className="bookmark-folders">
        <ScrollArea>
          {Array.from(choices, ([id, title]) => (
            <button
              key={id}
              type="button"
              className="folder-choice"
              onClick={() => {
                select(id)
                setOpen(false)
              }}
            >
              <span className="truncate">{title}</span>
              {id === parent && <Check size={15} />}
            </button>
          ))}
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}

function BookmarkEditor({
  item,
  items,
  folder,
  send,
  close,
}: Pick<Props, 'items' | 'send'> & {
  item?: BookmarkItem
  folder: string
  close: () => void
}) {
  const [title, setTitle] = useState(item ? nameOf(item) : '')
  const [url, setUrl] = useState(item?.url || '')
  const [parent, setParent] = useState(item?.parent ?? folder)
  const [error, setError] = useState('')
  const name = useRef<HTMLInputElement>(null)
  function save() {
    let href = ''
    if (item?.url) {
      try {
        const address = new URL(url.trim())
        if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password)
          throw Error()
        href = address.href
      } catch {
        return setError('请输入有效的 HTTP 或 HTTPS 网址')
      }
      if (items.some((entry) => entry.id !== item.id && entry.url === href)) return setError('此网址已收藏')
    }
    send(item ? 'editBookmark' : 'addFolder', { id: item?.id, parent, title: title.trim(), url: href })
    close()
  }
  return (
    <DialogContent closeLabel="关闭" size="sm" initialFocus={name}>
      <DialogHeader>
        <DialogTitle>{!item ? '新建文件夹' : item.url ? '编辑收藏' : '编辑文件夹'}</DialogTitle>
      </DialogHeader>
      <form
        className="dialog-form"
        onSubmit={(event) => {
          event.preventDefault()
          save()
        }}
      >
        <DialogBody className="grid gap-3 text-[13px]">
          <label className="grid gap-1.5">
            名称
            <Input
              ref={name}
              maxLength={500}
              required
              value={title}
              onValueChange={setTitle}
              onFocus={(event) => event.target.select()}
            />
          </label>
          {item?.url && (
            <label className="grid gap-1.5">
              网址
              <Input
                required
                value={url}
                invalid={!!error}
                onValueChange={(value) => {
                  setUrl(value)
                  setError('')
                }}
              />
              {error && (
                <span role="alert" className="text-danger">
                  {error}
                </span>
              )}
            </label>
          )}
          <div className="grid min-w-0 gap-1.5">
            所在文件夹
            <FolderPicker items={items} exclude={item?.id} parent={parent} select={setParent} />
          </div>
        </DialogBody>
        <DialogFooter>
          <Button type="button" onClick={close}>
            取消
          </Button>
          <Button variant="primary" type="submit" disabled={!title.trim()}>
            保存
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  )
}

// Capture the pointer on the handle so touch and mouse can cross rows and scroll the same viewport.
function useBookmarkDrag(send: Send) {
  const cancel = useRef(() => {})
  useEffect(() => () => cancel.current(), [])
  return (event: PointerEvent<HTMLElement>, item: BookmarkItem) => {
    if (!event.isPrimary || event.button !== 0) return
    const handle = event.currentTarget
    const row = handle.closest<HTMLElement>('[data-bookmark]')!
    const viewport = row.closest<HTMLElement>('[data-scroll-viewport]')!
    const dialog = row.closest<HTMLElement>('.bookmark-dialog')!
    const { pointerId, clientX, clientY } = event
    let x = clientX,
      y = clientY,
      frame = 0
    let target: HTMLElement | null = null
    const controller = new AbortController()
    const options = { signal: controller.signal }
    const finish = () => {
      controller.abort()
      cancelAnimationFrame(frame)
      if (target) delete target.dataset.drop
      delete row.dataset.dragging
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
      cancel.current = () => {}
    }
    const locate = () => {
      if (target) delete target.dataset.drop
      target = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-bookmark], [data-up]') ?? null
      if (!target || target === row || !dialog.contains(target)) return
      const { top, height } = target.getBoundingClientRect()
      const fraction = (y - top) / height
      const inside =
        target.hasAttribute('data-up') ||
        (target.hasAttribute('data-folder') && fraction > 0.24 && fraction < 0.76)
      target.dataset.drop = inside ? 'inside' : fraction < 0.5 ? 'before' : 'after'
    }
    const scroll = () => {
      const { top, bottom, left, right } = viewport.getBoundingClientRect()
      if (x >= left && x <= right && y >= top && y <= bottom) {
        const speed = Math.max(0, y - bottom + 30) - Math.max(0, top + 30 - y)
        if (speed) {
          viewport.scrollTop += speed / 3
          locate()
        }
      }
      frame = requestAnimationFrame(scroll)
    }
    cancel.current()
    cancel.current = finish
    window.addEventListener(
      'pointermove',
      (e) => {
        if (e.pointerId !== pointerId) return
        x = e.clientX
        y = e.clientY
        if (!frame) {
          if (Math.hypot(x - clientX, y - clientY) < 5) return
          handle.setPointerCapture(pointerId)
          row.dataset.dragging = ''
          frame = requestAnimationFrame(scroll)
        }
        locate()
      },
      options,
    )
    window.addEventListener(
      'pointerup',
      (e) => {
        if (e.pointerId !== pointerId) return
        if (frame) {
          const drop = target?.dataset.drop
          if (drop === 'inside')
            send('moveBookmark', { id: item.id, parent: target?.dataset.up ?? target?.dataset.bookmark })
          else if (drop)
            send('moveBookmark', {
              id: item.id,
              parent: item.parent,
              relativeTo: target?.dataset.bookmark,
              after: drop === 'after',
            })
          // A drag starting on the title must not open it on release.
          handle.addEventListener('click', (click) => click.stopPropagation(), {
            capture: true,
            once: true,
            signal: AbortSignal.timeout(100),
          })
        }
        finish()
      },
      options,
    )
    window.addEventListener('pointercancel', finish, options)
    window.addEventListener('blur', finish, options)
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          finish()
        }
      },
      { ...options, capture: true },
    )
  }
}

export function Bookmarks({ items, active, go, busy, send }: Props) {
  const [filter, search] = useState('')
  const [folderId, setFolder] = useState('')
  const [editor, edit] = useState<BookmarkItem | 'new' | null>(null)
  const [removing, remove] = useState<BookmarkItem | null>(null)
  const startDrag = useBookmarkDrag(send)
  const folder = items.find((item) => item.id === folderId)
  const parent = folder?.id ?? ''
  const saved = items.find((item) => item.url && item.url === active?.url)
  const query = filter.trim().toLowerCase()
  const visible = items.filter((item) =>
    query ? (item.title + ' ' + item.url).toLowerCase().includes(query) : item.parent === parent,
  )
  function enter(id: string) {
    setFolder(id)
    search('')
  }
  return (
    <>
      <DialogHeader className="library-header">
        {folder && (
          <IconButton label="返回上一级" data-up={folder.parent} onClick={() => enter(folder.parent)}>
            <ArrowLeft />
          </IconButton>
        )}
        <DialogTitle className="flex-1 truncate">{folder?.title || '收藏夹'}</DialogTitle>
        <Button
          variant="ghost"
          disabled={busy || !active?.url}
          leadingIcon={<Bookmark fill={saved ? 'currentColor' : 'none'} />}
          onClick={() => {
            if (saved) send('deleteBookmark', { id: saved.id })
            else {
              send('addBookmark', { tab: active?.id, url: active?.url, parent })
              search('')
            }
          }}
        >
          {saved ? '取消收藏' : '收藏此页'}
        </Button>
      </DialogHeader>
      <div className="history-actions">
        <Input
          className="flex-1"
          aria-label="搜索收藏夹"
          placeholder="搜索收藏夹"
          value={filter}
          onValueChange={search}
          prefix={<Search />}
          clearable
        />
        <IconButton label="新建文件夹" disabled={busy} onClick={() => edit('new')}>
          <FolderPlus />
        </IconButton>
      </div>
      <DialogBody key={parent} className="bookmark-list">
        {visible.map((item, index) => (
          <div
            key={item.id}
            className="bookmark-row"
            data-bookmark={item.id}
            data-folder={item.url ? undefined : ''}
          >
            {!query && (
              <button
                type="button"
                className="bookmark-grip"
                aria-label="拖动排序"
                disabled={busy}
                onPointerDown={(event) => startDrag(event, item)}
                onKeyDown={(event) => {
                  const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
                  if (!step) return
                  event.preventDefault()
                  const neighbor = visible[index + step]
                  if (neighbor)
                    send('moveBookmark', { id: item.id, parent, relativeTo: neighbor.id, after: step > 0 })
                }}
              >
                <GripVertical size={15} />
              </button>
            )}
            <button
              type="button"
              className="bookmark-link"
              disabled={busy}
              onPointerDown={(event) => {
                if (!query && event.pointerType === 'mouse') startDrag(event, item)
              }}
              onClick={() => (item.url ? go(item.url) : enter(item.id))}
            >
              {item.url ? <Globe2 /> : <Folder />}
              <span className="flex-1 truncate">{nameOf(item)}</span>
              {!item.url && <ChevronRight />}
            </button>
            <IconButton
              label={item.url ? '编辑收藏' : '编辑文件夹'}
              disabled={busy}
              onClick={() => edit(item)}
            >
              <Pencil />
            </IconButton>
            <IconButton
              label={item.url ? '删除收藏' : '删除文件夹'}
              disabled={busy}
              onClick={() => {
                if (!item.url && items.some((child) => child.parent === item.id)) remove(item)
                else send('deleteBookmark', { id: item.id })
              }}
            >
              <Trash2 />
            </IconButton>
          </div>
        ))}
        {!visible.length && (
          <p className="empty-list">{query ? '没有匹配的收藏' : folder ? '文件夹为空' : '暂无收藏'}</p>
        )}
      </DialogBody>
      <Dialog
        open={!!editor}
        onOpenChange={(open) => {
          if (!open) edit(null)
        }}
      >
        {editor && (
          <BookmarkEditor
            items={items}
            folder={parent}
            item={editor === 'new' ? undefined : editor}
            send={send}
            close={() => {
              edit(null)
              search('')
            }}
          />
        )}
      </Dialog>
      <Dialog
        open={!!removing}
        onOpenChange={(open) => {
          if (!open) remove(null)
        }}
      >
        <DialogContent size="sm" closeLabel="关闭">
          <DialogHeader>
            <DialogTitle>删除文件夹及其中的所有收藏？</DialogTitle>
          </DialogHeader>
          <DialogBody className="break-all text-sm">{removing?.title}</DialogBody>
          <DialogFooter>
            <Button onClick={() => remove(null)}>取消</Button>
            <Button
              variant="danger"
              onClick={() => {
                send('deleteBookmark', { id: removing?.id, recursive: true })
                remove(null)
              }}
            >
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
