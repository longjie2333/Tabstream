import { useEffect, useRef, useState } from 'react'
import { Download, FileText, Globe2, RefreshCw, Search, Trash2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  Dropzone,
  formatBytes,
  validateFiles,
  summarizeRejections,
  describeAccept,
} from '@/components/ui/dropzone'
import { ProgressBar } from '@/components/ui/progress-bar'
import { tell, type FileTarget } from './session'
import type { State, Visit, Send } from './stream'

const day = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
function dayName(timestamp: number) {
  if (!timestamp) return '更早'
  const today = new Date()
  if (day.format(timestamp) === day.format(today)) return '今天'
  today.setDate(today.getDate() - 1)
  return day.format(timestamp) === day.format(today) ? '昨天' : day.format(timestamp)
}
type Diagnostic = {
  time: number
  kind: string
  origin?: string
  message: string
  rule?: string
  address?: string
  ray?: string
  count: number
}
export function Diagnostics() {
  const [data, setData] = useState<{
    display: string
    product: string
    storage?: { cookies: boolean; local: boolean }
    events: Diagnostic[]
  }>()
  const [revision, refresh] = useState(0)
  const [status, setStatus] = useState('加载中…')
  useEffect(() => {
    const controller = new AbortController()
    setStatus('加载中…')
    fetch('/api/diagnostics', { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error()
        return res.json()
      })
      .then((result) => {
        setData(result)
        setStatus(result.events.length ? '' : '暂无访问事件')
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus('获取诊断失败，请刷新重试')
      })
    return () => controller.abort()
  }, [revision])
  return (
    <DialogContent closeLabel="关闭" className="history-dialog">
      <DialogHeader>
        <DialogTitle>访问诊断</DialogTitle>
      </DialogHeader>
      <div className="history-actions">
        <div className="flex-1 text-xs text-fg-3">
          {data && data.product + ' · ' + data.display}
          {data?.storage && (
            <p>
              当前页 Cookie {data.storage.cookies ? '已启用' : '已禁用'} · 本地存储
              {data.storage.local ? '可读' : '不可读'}
            </p>
          )}
        </div>
        <IconButton label="刷新诊断" onClick={() => refresh((n) => n + 1)}>
          <RefreshCw />
        </IconButton>
      </div>
      <DialogBody>
        {status && (
          <p role="status" className="py-3 text-sm text-fg-3">
            {status}
          </p>
        )}
        {data?.events.map((event, index) => (
          <div className="py-2 text-sm break-all border-b border-line-2 last:border-0" key={index}>
            <div className="flex items-baseline gap-2">
              <strong className="shrink-0 font-medium">{event.kind}</strong>
              <span>{event.origin}</span>
              <time className="ml-auto shrink-0 text-xs tabular-nums text-fg-3">
                {new Date(event.time).toLocaleTimeString('zh-CN', { hour12: false })}
              </time>
            </div>
            <div className="text-fg-3">
              {[event.rule, event.message].filter(Boolean).join(' · ')}
              {event.count > 1 && ' ×' + event.count}
            </div>
            {event.ray && <div className="text-xs text-fg-3">Ray ID {event.ray}</div>}
            {event.address && <div className="text-xs text-fg-3">{event.address}</div>}
          </div>
        ))}
      </DialogBody>
    </DialogContent>
  )
}
export function HistoryList({
  items,
  go,
  send,
  busy,
}: {
  items: Visit[]
  go: (url: string) => void
  send: Send
  busy: boolean
}) {
  const [filter, search] = useState(''),
    [confirm, ask] = useState(false)
  const visible = items.filter((item) =>
    (item.url + ' ' + item.title).toLowerCase().includes(filter.trim().toLowerCase()),
  )
  const groups = new Map<string, Visit[]>()
  for (const item of visible) {
    const label = dayName(item.time)
    if (!groups.has(label)) groups.set(label, [])
    groups.get(label)!.push(item)
  }
  return (
    <DialogContent closeLabel="关闭" className="history-dialog">
      <DialogHeader>
        <DialogTitle>历史记录</DialogTitle>
      </DialogHeader>
      <div className="history-actions">
        {confirm ? (
          <>
            <span className="flex-1">清空所有历史记录？</span>
            <Button size="sm" onClick={() => ask(false)}>
              取消
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={busy}
              onClick={() => {
                send('deleteHistory', { all: true })
                ask(false)
                search('')
              }}
            >
              确认清空
            </Button>
          </>
        ) : (
          <>
            <Input
              className="flex-1 min-w-0"
              aria-label="搜索历史记录"
              placeholder="搜索历史记录"
              value={filter}
              onValueChange={search}
              prefix={<Search />}
              clearable
            />
            <Button
              variant="ghost"
              disabled={busy || !items.length}
              leadingIcon={<Trash2 />}
              onClick={() => ask(true)}
            >
              清空
            </Button>
          </>
        )}
      </div>
      <DialogBody className="history-list">
        {Array.from(groups, ([label, entries]) => (
          <section key={label}>
            {label && <h3>{label}</h3>}
            {entries.map(({ url, title, time: stamp }) => (
              <div className="history-entry" key={url}>
                <Button
                  variant="ghost"
                  className="history-link"
                  disabled={busy}
                  title={url}
                  onClick={() => go(url)}
                >
                  <span className="history-data">
                    <Globe2 />
                    <span className="min-w-0">
                      <strong>{title || new URL(url).hostname}</strong>
                      <span>{url}</span>
                    </span>
                    {stamp > 0 && <time>{time.format(stamp)}</time>}
                  </span>
                </Button>
                <IconButton label="删除记录" disabled={busy} onClick={() => send('deleteHistory', { url })}>
                  <X />
                </IconButton>
              </div>
            ))}
          </section>
        ))}
        {!visible.length && <p className="empty-list">{items.length ? '没有匹配的记录' : '暂无历史记录'}</p>}
      </DialogBody>
    </DialogContent>
  )
}
export function Downloads({
  downloads,
  send,
  busy,
}: {
  downloads: State['downloads']
  send: Send
  busy: boolean
}) {
  return (
    <DialogContent closeLabel="关闭">
      <DialogHeader className="library-header">
        <DialogTitle>下载</DialogTitle>
      </DialogHeader>
      <DialogBody className="history-list">
        {!downloads.length && <p className="empty-list">暂无下载</p>}
        {downloads.map((f) => (
          <div key={f.guid} className="history-entry">
            {f.state === 'completed' ? (
              <a
                className="download-link"
                href={'/api/download/' + f.guid}
                download
                title={'保存到本机 · ' + f.name}
              >
                <FileText />
                <span className="min-w-0">
                  <strong>{f.name}</strong>
                  <span>已完成 · {formatBytes(f.receivedBytes)}</span>
                </span>
                <Download className="ml-auto" />
              </a>
            ) : f.state === 'canceled' ? (
              <p className="flex-1 truncate p-2 text-fg-3">已取消 · {f.name}</p>
            ) : (
              <ProgressBar
                className="flex-1 p-2"
                label={f.name}
                value={f.totalBytes ? (100 * f.receivedBytes) / f.totalBytes : null}
                description={formatBytes(f.receivedBytes)}
              />
            )}
            <IconButton
              label={f.state === 'inProgress' ? '取消并删除下载' : '删除下载'}
              disabled={busy}
              onClick={() => send('deleteDownload', { guid: f.guid })}
            >
              <Trash2 />
            </IconButton>
          </div>
        ))}
      </DialogBody>
    </DialogContent>
  )
}

export function Upload({
  target,
  clientId,
  onDone,
}: {
  target: FileTarget
  clientId: string
  onDone: () => void
}) {
  const [queue, setQueue] = useState<File[]>([])
  const [progress, update] = useState({ index: 0, sent: 0 })
  const request = useRef<XMLHttpRequest | null>(null)
  const multiple = target.multiple === true
  const accept = target.accept || ''
  async function upload(files: File[]) {
    if (request.current || !files.length) return
    const group = crypto.getRandomValues(new Uint32Array(4)).join('-')
    setQueue(files)
    try {
      for (const [index, file] of files.entries()) {
        const query = new URLSearchParams({
          name: file.name,
          tab: target.tab,
          target: target.id,
          group,
          more: index + 1 < files.length ? '1' : '0',
        })
        update({ index, sent: 0 })
        await new Promise<void>((resolve, reject) => {
          const xhr = new XMLHttpRequest()
          request.current = xhr
          xhr.upload.onprogress = (event) => update({ index, sent: event.loaded })
          xhr.onload = () => (xhr.status === 200 ? resolve() : reject())
          xhr.onerror = xhr.onabort = reject
          xhr.open('POST', '/api/upload?' + query)
          xhr.setRequestHeader('X-Client', clientId)
          xhr.send(file)
        })
      }
      tell('文件已上传')
      onDone()
    } catch {
      if (request.current) tell('上传失败，请重新选择文件')
      setQueue([])
    } finally {
      request.current = null
    }
  }
  useEffect(() => {
    if (target.files) {
      const { accepted, rejected } = validateFiles(target.files, { multiple, accept })
      if (rejected.length) tell(summarizeRejections(rejected))
      else upload(accepted)
    }
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [target.id])
  return (
    <DialogContent closeLabel={queue.length ? '取消上传' : '关闭'}>
      <DialogHeader className="library-header">
        <DialogTitle>上传文件</DialogTitle>
      </DialogHeader>
      <DialogBody className="grid gap-4">
        {queue.length === 0 && (
          <Dropzone
            multiple={multiple}
            accept={accept}
            onFilesAccepted={upload}
            title="点击或拖入文件上传"
            label="选择文件上传"
            paste="document"
            hint={[multiple ? '可多选' : '单选', describeAccept(accept) || '所有类型'].join(' · ')}
          />
        )}
        {queue.map((file, index) => {
          const sent = index < progress.index ? file.size : index === progress.index ? progress.sent : 0
          return (
            <ProgressBar
              key={index}
              label={file.name}
              value={(100 * sent) / file.size}
              description={formatBytes(sent) + ' / ' + formatBytes(file.size)}
            />
          )
        })}
      </DialogBody>
    </DialogContent>
  )
}
