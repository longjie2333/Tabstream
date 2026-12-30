import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { Receiver, initial, type Prefs, type Visit, type BookmarkItem, type Send } from './stream'
import { bindInput } from './input'
import { Passkeys, passkeySupport, type PasskeyRequest } from './webauthn'
import { createToastManager } from '@/components/ui/toast'

export const notifications = createToastManager()
let last = '',
  when = 0
export function tell(title: string) {
  if (last === title && Date.now() - when < 2200) return
  last = title
  when = Date.now()
  notifications.add({ id: title, title, timeout: 2300 })
}
export type FileTarget = { id: string; tab: string; multiple: boolean; accept: string; files?: File[] }
// 写入本机剪贴板：安全上下文用异步剪贴板；普通 HTTP（如通过 IP/端口访问）退回 execCommand('copy')。
// 两种方式都要求由用户操作触发（点击菜单或按键）。
async function writeClipboard(text: string) {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {}
  }
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
  document.body.appendChild(area)
  area.select()
  const ok = document.execCommand('copy')
  area.remove()
  if (!ok) throw new Error('copy failed')
}
export function useSession(openFiles: (target: FileTarget) => void) {
  const canvas = useRef<HTMLCanvasElement>(null),
    ime = useRef<HTMLTextAreaElement>(null),
    area = useRef<HTMLDivElement>(null)
  const [state, set] = useState(initial),
    remote = useRef(initial)
  const [status, change] = useState('connecting'),
    [items, history] = useState<Visit[]>([]),
    [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]),
    [owned, own] = useState(true)
  const [stats, update] = useState({ fps: 0, kbps: 0, rtt: 0, age: 0 })
  const [prefs, save] = useState<Prefs>(() => ({
    mode: 'auto',
    quality: 76,
    zoom: 100,
    predict: true,
    passkeys: false,
    ...JSON.parse(localStorage.prefs || '{}'),
  }))
  const [passkeys] = useState(() => new Passkeys())
  const [localIssue, setLocalIssue] = useState(passkeySupport)
  const passkeyIssue = localIssue || (!state.webAuthn ? '远程通行密钥扩展不可用' : '')
  const enabled = prefs.passkeys && !passkeyIssue && owned && !state.agent && status === 'ready'
  const [result, match] = useState({ index: 0, count: 0, query: '' })
  const [selected, select] = useState('')
  const pending = useRef<{ seq: number; id: string } | null>(null),
    sequence = useRef(0),
    client = useRef(''),
    ws = useRef<WebSocket | null>(null),
    settings = useRef(prefs),
    configure = useRef(() => {}),
    retry = useRef(() => {})
  const active =
    state.tabs.find((t) => t.id === (selected || state.active)) ||
    state.tabs.find((t) => t.id === state.active)
  const send: Send = (type, data) => {
    if (ws.current?.readyState === 1) ws.current.send(JSON.stringify({ type, ...data }))
  }
  function choose(id: string) {
    if (!owned || state.agent) return false
    // A later click can return to the displayed tab before React commits an earlier switch.
    if ((pending.current?.id ?? active?.id) === id) return active?.id === id
    select(id)
    pending.current = { id, seq: ++sequence.current }
    send('activate', pending.current)
    return false
  }
  function close(id: string) {
    if (!owned || state.agent) return
    if (active?.id === id) {
      const i = state.tabs.indexOf(active)
      const next = (state.tabs[i + 1] || state.tabs[i - 1])?.id || ''
      select(next)
      pending.current = { id: next, seq: ++sequence.current }
    }
    send('close', { id, seq: active?.id === id ? pending.current?.seq : undefined })
  }
  function adjust(patch: Partial<Prefs>) {
    const next = { ...settings.current, ...patch }
    settings.current = next
    save(next)
    localStorage.prefs = JSON.stringify(next)
    if (patch.predict === undefined && patch.passkeys === undefined) configure.current()
  }
  const zoom = (n: number) => adjust({ zoom: Math.min(200, Math.max(50, Math.round(n))) })
  const handlePasskey = useEffectEvent(async (socket: WebSocket, request: PasskeyRequest) => {
    const issue = await passkeys.handle(socket, request, remote.current, enabled && !pending.current, tell)
    if (issue && socket === ws.current) setLocalIssue(issue)
  })
  async function dropFiles(files: File[]) {
    if (!files.length || !active || !owned || state.agent) return
    try {
      const res = await fetch('/api/file-target?tab=' + active.id, {
        method: 'POST',
        headers: { 'X-Client': client.current },
      })
      if (!res.ok) throw new Error()
      const target = await res.json()
      if (target.tab === remote.current.active) openFiles({ ...target, files })
    } catch {
      tell('请先在远程页面选择文件上传框')
    }
  }
  useEffect(() => {
    if (!enabled) return
    const socket = ws.current!
    let disposed = false
    PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()
      .catch(() => false)
      .then((platform) => {
        if (!disposed && socket.readyState === WebSocket.OPEN)
          socket.send(JSON.stringify({ type: 'passkeyConfig', enabled: true, platform }))
      })
    return () => {
      disposed = true
      passkeys.cancel()
      if (socket.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify({ type: 'passkeyConfig', enabled: false }))
    }
  }, [enabled, passkeys])
  useEffect(() => {
    let timer = 0,
      resize = 0,
      connected = false,
      disposed = false,
      capable = false,
      lastPing = 0
    const surface = canvas.current!,
      box = area.current!,
      field = ime.current!
    const receive = new Receiver(surface, () => {
      if (capable) {
        capable = false
        configure.current()
        tell('解码失败，已切换至 JPEG')
      }
    })
    configure.current = () => {
      clearTimeout(resize)
      resize = window.setTimeout(
        () =>
          send('config', {
            ...settings.current,
            ackFrames: true,
            h264: capable,
            width: box.clientWidth,
            height: box.clientHeight,
          }),
        75,
      )
    }
    const observer = new ResizeObserver(() => configure.current())
    observer.observe(box)
    const unbind = bindInput(
      surface,
      field,
      send,
      () => remote.current,
      () => settings.current,
      zoom,
    )
    async function connect() {
      clearTimeout(timer)
      change(connected ? 'offline' : 'connecting')
      try {
        const res = await fetch('/api/health', { signal: AbortSignal.timeout(6000) })
        if (disposed) return
        if (res.status === 401) return change('login')
        if (!res.ok) throw new Error()
        capable =
          !!window.VideoDecoder &&
          !!(await VideoDecoder.isConfigSupported({ codec: 'avc1.42c01f' }).catch(() => null))?.supported
      } catch {
        if (!disposed) {
          change('offline')
          timer = window.setTimeout(connect, 1600)
        }
        return
      }
      if (disposed) return
      const socket = new WebSocket(
        (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws',
      )
      ws.current = socket
      socket.binaryType = 'arraybuffer'
      socket.onopen = () => {
        lastPing = Date.now()
        send('ping', { time: lastPing })
        configure.current()
      }
      socket.onclose = () => {
        if (disposed || socket !== ws.current) return
        passkeys.cancel()
        change('offline')
        receive.reset(-1)
        timer = window.setTimeout(connect, 1100)
      }
      socket.onmessage = async (e) => {
        if (socket !== ws.current) return
        if (e.data instanceof ArrayBuffer) {
          send('received')
          // A static tab's only frame (including an AVC keyframe) may precede the action ack.
          const flags = new DataView(e.data).getUint8(0)
          if (!pending.current || flags === 1 || pending.current.id === remote.current.active)
            receive.feed(e.data)
          return
        }
        const m = JSON.parse(e.data)
        switch (m.type) {
          case 'hello':
            change('ready')
            client.current = m.client
            own(m.owned)
            history(m.history)
            setBookmarks(m.bookmarks || [])
            select('')
            pending.current = null
            if (m.restored) tell('会话已恢复')
            else if (connected) tell('连接已恢复')
            connected = true
            break
          case 'control':
            if (!m.owned) passkeys.cancel()
            own(m.owned)
            select('')
            pending.current = null
            break
          case 'bookmarks':
            setBookmarks(m.items)
            break
          case 'history':
            history(m.items)
            break
          case 'state': {
            if (m.agent) {
              select('')
              pending.current = null
            }
            if (m.active !== remote.current.active) {
              surface.style.cursor = 'default'
              delete surface.dataset.stream
            }
            if (m.generation !== receive.generation) receive.reset(m.generation)
            remote.current = m
            set(m)
            break
          }
          case 'ack':
            if (m.seq === pending.current?.seq) {
              pending.current = null
              select('')
            }
            break
          case 'pointer':
            if (m.cursor && /^[a-z-]+$/.test(m.cursor)) surface.style.cursor = m.cursor
            break
          case 'pong': {
            lastPing = Date.now()
            receive.rtt = lastPing - m.time
            receive.offset = m.server - m.time - receive.rtt / 2
            break
          }
          case 'passkey':
            await handlePasskey(socket, m)
            break
          case 'passkeyCancel':
            passkeys.cancel(m.id)
            break
          case 'file':
            if (!remote.current.agent) openFiles(m)
            break
          case 'find':
            match(m)
            break
          case 'copy':
            if (!m.text) return tell('请先选中要复制的内容')
            try {
              await writeClipboard(String(m.text))
              tell('已复制到本机')
            } catch {
              tell('无法写入剪贴板，请使用 HTTPS 并允许剪贴板权限')
            }
            break
          case 'toast':
            tell(m.text)
            break
        }
      }
    }
    retry.current = () => {
      passkeys.cancel()
      ws.current?.close()
      ws.current = null
      connect()
    }
    connect()
    const disconnect = () => ws.current?.close()
    window.addEventListener('offline', disconnect)
    const interval = setInterval(() => {
      if (ws.current?.readyState !== 1) return
      if (Date.now() - lastPing > 10000) return ws.current.close()
      update(receive.report())
      send('ping', { time: Date.now() })
    }, 1000)
    return () => {
      disposed = true
      window.removeEventListener('offline', disconnect)
      observer.disconnect()
      unbind()
      clearInterval(interval)
      clearTimeout(timer)
      clearTimeout(resize)
      ws.current?.close()
      receive.reset(-1)
    }
  }, [])
  return {
    state,
    status,
    stats,
    owned,
    items,
    prefs,
    passkeyIssue,
    adjust,
    send,
    zoom,
    dropFiles,
    clientId: client.current,
    bookmarks,
    result,
    active,
    choose,
    close,
    canvas,
    ime,
    area,
    retry,
  }
}
