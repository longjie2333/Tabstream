import http from 'node:http'
import https from 'node:https'
import {
  createReadStream,
  createWriteStream,
  readFileSync,
  mkdirSync,
  statSync,
  existsSync,
  writeFileSync,
  chmodSync,
  rmSync,
} from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { basename, extname, resolve, join } from 'node:path'
import { homedir } from 'node:os'
import { WebSocketServer } from 'ws'
import { Protocol } from './cdp.js'
import { Browser } from './browser.js'
import { auth } from './security.js'
import { resolveTarget } from './policy.js'
import { events } from './diagnostics.js'
import { loadSettings, saveSettings, publicSettings, sameLaunch, normalizeSettings } from './settings.js'
import { transparentStatus } from './egress.js'

process.umask(0o077)
const dir = resolve(process.env.DATA_DIR || join(homedir(), '.local/share/tabstream'))
for (const path of ['', 'uploads', 'downloads']) mkdirSync(join(dir, path), { recursive: true })
const file = process.env.TOKEN_FILE || join(dir, 'token')
if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 })
if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600)
const token = readFileSync(file, 'utf8').trim()
if (token.length < 32) throw new Error('访问令牌过短')
const authorized = auth(token)
let settings = loadSettings(dir)
let launchedSettings = settings
// 浏览器实例。identity.leaseContexts 开启时，每个新租约都会换成一个清空过的临时 profile（租约结束即丢弃），
// 不同会话的 cookie/存储互相隔离；关闭时共享一个持久 profile。
let cdp, browser, launchDir = dir, launchSettings = settings
let leaseTimer, controller
function updateWebAuthn() {
  browser.webAuthn.setController(!browser.lease && controller?.passkeys ? controller : undefined)
}
const wsClients = new Set()
async function startBrowser(instanceDir, instanceSettings) {
  const protocol = new Protocol()
  let instance
  try {
    await protocol.launch(instanceDir, process.env.CDP_PORT || 9222, instanceSettings)
    instance = new Browser(protocol, instanceDir, instanceSettings)
    instance.media.generation = (browser?.media.generation || 0) + 1
    await instance.start()
  } catch (error) {
    await stopBrowser(instance || { cdp: protocol }).catch(() => {})
    throw error
  }
  instance.onFile = (message) => {
    if (!instance.lease) controller?.send(JSON.stringify(message))
  }
  protocol.on('exit', () => {
    if (cdp !== protocol || protocol.closing) return
    console.error('浏览器意外退出，正在重新启动')
    restartBrowser().catch((error) => {
      console.error('浏览器重启失败', error.message)
      process.exit(1)
    })
  })
  launchDir = instanceDir
  launchSettings = instanceSettings
  // 保持连接，重新发送会话状态，客户端清除旧标签和帧的待确认状态。
  const old = browser
  cdp = protocol
  browser = instance
  for (const client of wsClients) {
    browser.clients.add(client)
    try {
      client.inFlight = []
      client.pendingBytes = 0
      client.send(
        JSON.stringify({
          type: 'hello',
          client: client.clientId,
          owned: client === controller,
          history: browser.history,
          bookmarks: browser.bookmarks,
        }),
      )
      client.send(JSON.stringify(browser.state()))
    } catch {}
  }
  if (old) old.cdp.closing = true
  updateWebAuthn()
  if (controller?.config) await browser.media.configure(controller.config).catch(() => {})
}
async function stopBrowser(instance) {
  if (!instance?.cdp) return
  const protocol = instance.cdp
  protocol.closing = true
  clearInterval(instance.titleTimer)
  clearTimeout(instance.saveTimer)
  instance.webAuthn?.setController(undefined)
  instance.media?.encoder?.close()
  clearTimeout(instance.media?.idle)
  clearTimeout(instance.media?.h264Timer)
  for (const client of instance.clients || []) clearTimeout(client.jpegTimer)
  instance.clients?.clear()
  if (protocol.ws?.readyState === 1) await protocol.send('Browser.close').catch(() => {})
  await protocol.stop?.()
  protocol.ws?.close()
  if (!protocol.stop) return
  for (let i = 0; i < 80; i++) {
    if (protocol.exited) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (protocol.stop && !protocol.exited) throw new Error('浏览器尚未退出，请重试')
}
// 用新的设置重启浏览器实例（保持前端 WS 连接不断开）。顺序执行，避免并发切换。
let switching = Promise.resolve()
function restartBrowser(instanceDir = launchDir, instanceSettings = launchSettings) {
  const run = async () => {
    if (!browser.cdp.closing) browser.save()
    await stopBrowser(browser)
    await startBrowser(instanceDir, instanceSettings)
    return browser
  }
  switching = switching.then(run, run)
  return switching
}
let applyingRestart
function applySettings() {
  if (applyingRestart) return applyingRestart
  const next = settings
  applyingRestart = (async () => {
    if (next.egress.mode === 'transparent') {
      const status = await transparentStatus()
      if (!status.available) throw new Error('透明出口不可用：' + status.reason)
    }
    const previous = launchedSettings
    try {
      await restartBrowser(dir, next)
      launchedSettings = next
    } catch (error) {
      // 启动失败时恢复原设置，保存的待应用配置仍可修改或重试。
      await restartBrowser(dir, previous).catch((recovery) => {
        console.error('恢复浏览器失败', recovery.message)
      })
      throw error
    }
    return egressState()
  })().finally(() => {
    applyingRestart = null
  })
  return applyingRestart
}
await startBrowser(dir, settings)
const started = new Date().toISOString()
let transparent = { available: process.platform === 'linux', reason: process.platform === 'linux' ? '' : '透明出口仅支持 Linux' }
transparentStatus().then((status) => (transparent = { ...status, checked: true }))
async function egressState() {
  if (process.platform === 'linux') transparent = await transparentStatus()
  return {
    ...publicSettings(settings),
    activeMode: cdp.mode,
    restartRequired: !sameLaunch(settings, launchedSettings),
    transparent,
  }
}
function setLease(value) {
  clearTimeout(leaseTimer)
  browser.lease = value
  updateWebAuthn()
  if (value) leaseTimer = setTimeout(() => setLease(null), 60000)
  browser.publish()
}
// 每个新租约开始前：若开启了租约上下文隔离，就重启成清空后的临时 profile（同一份出口/时区/语言设置）。
async function contextForLease() {
  if (!settings.identity.leaseContexts) return
  const ephemeral = { ...launchedSettings, identity: { ...launchedSettings.identity, profileMode: 'ephemeral' } }
  await restartBrowser(launchDir, ephemeral)
}
function canDrive(req) {
  return browser.lease && req.headers['x-lease'] === browser.lease
}
function human(req) {
  return !browser.lease && controller && controller.clientId === req.headers['x-client']
}
const types = {
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.woff2': 'font/woff2',
}
function sendFile(res, path, status = 200) {
  const stat = statSync(path)
  res.writeHead(status, {
    'Content-Type': types[extname(path)] || 'application/octet-stream',
    'Content-Length': stat.size,
  })
  return pipeline(createReadStream(path), res)
}
function json(res, data, status = 200) {
  res
    .writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    .end(JSON.stringify(data ?? { ok: true }))
}
async function body(req) {
  let bytes = 0
  const chunks = []
  for await (const b of req) {
    bytes += b.length
    if (bytes > 1024 * 1024) throw new Error('请求过大')
    chunks.push(b)
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}
}
async function external(input) {
  const url = new URL(input)
  const ip = await resolveTarget(url)
  const client = url.protocol === 'https:' ? https : http
  return new Promise((ok, fail) => {
    const get = client.get(
      url,
      {
        agent: false,
        autoSelectFamily: false,
        lookup: (_, opts, cb) => cb(null, ip, ip.includes(':') ? 6 : 4),
        signal: AbortSignal.timeout(4000),
      },
      (response) => {
        const chunks = []
        let size = 0
        response.on('error', fail)
        response.on('data', (chunk) => {
          size += chunk.length
          if (size > 256 * 1024) get.destroy(new Error('资源过大'))
          else chunks.push(chunk)
        })
        response.on('end', () =>
          ok({ data: Buffer.concat(chunks), type: response.headers['content-type'] || '' }),
        )
      },
    )
    get.on('error', fail)
  })
}
const uploads = new Map()
function discard(group, batch) {
  if (uploads.get(group) === batch) uploads.delete(group)
  clearTimeout(batch.timer)
  for (const folder of batch.folders) rmSync(folder, { recursive: true, force: true })
}
async function route(req, res) {
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  )
  const { pathname: path, searchParams: q } = new URL(req.url, 'http://localhost')
  if (/^\/(?:assets\/[\w.-]+\.(?:css|js|woff2)|(?:night|lake)\.jpg)$/.test(path))
    return sendFile(res, 'dist' + path)
  const valid = authorized(req, res)
  if (path === '/') {
    if (valid && q.has('token')) return res.writeHead(303, { Location: '/' }).end()
    return sendFile(res, 'dist/index.html', valid ? 200 : 401)
  }
  if (!valid) return json(res, { error: '请使用访问令牌登录' }, 401)
  if (path === '/api/restart') {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return res.writeHead(405).end()
    }
    if (browser.lease || (controller && !human(req) && req.headers.authorization !== 'Bearer ' + token))
      return json(res, { error: '需要浏览器控制权' }, 409)
    try {
      return json(res, await applySettings())
    } catch (error) {
      return json(res, { error: '重启失败：' + error.message }, 503)
    }
  }
  if (applyingRestart && req.method === 'POST')
    return json(res, { error: '浏览器正在重启，请稍后重试' }, 503)
  if (path === '/api/diagnostics') {
    const { product } = await cdp.send('Browser.getVersion')
    const page = browser.active
    let storage
    if (page?.url && !page.error) {
      const value = await browser
        .inspect(
          page,
          `(() => {
          let local = false
          try { local = window.localStorage.length >= 0 } catch {}
          return [navigator.cookieEnabled === true, local]
        })()`,
        )
        .catch(() => null)
      if (Array.isArray(value) && value.length === 2)
        storage = { cookies: value[0] === true, local: value[1] === true }
    }
    return json(res, { display: cdp.display, product, storage, events, egress: { mode: cdp.mode, ...publicSettings(settings).egress, timezone: settings.identity.timezone, locale: settings.identity.locale } })
  }
  if (path === '/api/health') {
    const { product } = await cdp.send('Browser.getVersion')
    return json(res, {
      ok: true,
      cdp: product,
      display: cdp.display,
      pid: process.pid,
      started,
      egress: cdp.mode,
      egressInfo: transparent,
    })
  }
  if (path === '/api/egress') {
    if (req.method === 'GET') return json(res, await egressState())
    if (req.method !== 'POST') return res.writeHead(405).end()
    const input = await body(req)
    if (input && typeof input === 'object' && input.egress && input.egress.upstream === undefined)
      input.egress.upstream = settings.egress.upstream
    let next
    try {
      next = normalizeSettings(input, settings)
      // 透明出口需要本机已安装并运行 egressd；不可用时直接告知，不保存一个用不了的配置。
      if (next.egress.mode === 'transparent') {
        const status = await transparentStatus()
        if (!status.available) return json(res, { error: '透明出口不可用：' + (status.reason || '未安装') }, 400)
      }
    } catch (error) {
      return json(res, { error: error.message }, 400)
    }
    // 上游代理口令不回显：请求里不带 upstream 时沿用原值；显式传空字符串表示清除。
    const saved = saveSettings(dir, next)
    settings = saved
    browser.settings = saved
    await browser.applyPermissions()
    return json(res, await egressState())
  }
  if (path === '/api/tabs') return json(res, browser.state())
  if (path === '/api/screenshot') {
    const { data } = await browser.active.send('Page.captureScreenshot', { format: 'png' })
    return res.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.from(data, 'base64'))
  }
  if (path === '/api/icon') {
    const icon = browser.tabs.get(q.get('id'))?.icon
    if (!icon) return res.writeHead(404).end()
    const { data, type } = await external(icon)
    if (!/^image\/(png|gif|webp|x-icon|vnd.microsoft.icon|jpeg|svg\+xml)\b/.test(type))
      return res.writeHead(415).end()
    return res
      .writeHead(200, {
        'Content-Type': type,
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private,max-age=3600',
      })
      .end(data)
  }
  if (path === '/api/suggest') {
    const { data } = await external(
      'https://api.bing.com/osjson.aspx?query=' + encodeURIComponent(q.get('q')?.slice(0, 120)),
    )
    return json(res, JSON.parse(data.toString())[1]?.slice(0, 5) || [])
  }
  if (path.startsWith('/api/download/')) {
    const f = browser.downloads.get(basename(path))
    if (f?.state !== 'completed') return res.writeHead(404).end()
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(f.name))
    return sendFile(res, join(dir, 'downloads', f.guid))
  }
  if (req.method !== 'POST') return res.writeHead(404).end()
  if (path === '/api/lease') {
    const { release } = await body(req)
    if (browser.lease && !canDrive(req)) return json(res, { error: '已有 Agent 控制浏览器' }, 409)
    if (release) {
      setLease(null)
      return json(res, { lease: browser.lease, ttl: 60 })
    }
    const fresh = !browser.lease
    if (fresh && settings.identity.leaseContexts) await contextForLease()
    setLease(browser.lease || randomUUID())
    return json(res, { lease: browser.lease, ttl: 60 })
  }
  if (path === '/api/file-target') {
    if (!human(req) || browser.active?.id !== q.get('tab')) return res.writeHead(409).end()
    const target = await browser.fileTarget(browser.active)
    if (!target) return res.writeHead(409).end()
    return json(res, target)
  }
  if (path === '/api/upload') {
    if (!human(req) && !canDrive(req)) return json(res, { error: '需要浏览器控制权' }, 409)
    const tab = browser.active
    const name = basename(q.get('name') || 'file').replace(/[\x00-\x1f\\/]/g, '_')
    if (!name || name === '.' || name === '..') throw new Error('文件名无效')
    if (!tab || (q.has('tab') && q.get('tab') !== tab.id)) return json(res, { error: '标签已变化' }, 409)
    const owner = canDrive(req) ? browser.lease : controller.clientId
    const group = owner + ':' + (q.get('group') || randomUUID())
    if (q.has('target') && q.get('target') !== tab.file?.id) return res.writeHead(409).end()
    if (!q.has('target') && !tab.file?.backendNodeId) {
      const target = await browser.fileTarget(tab)
      if (!target || target.id !== tab.file?.id) return res.writeHead(409).end()
    }
    const batch = uploads.get(group) || {
      tab,
      document: tab.document,
      target: tab.file,
      files: [],
      folders: [],
    }
    if (batch.writing) return json(res, { error: '请按顺序上传文件' }, 409)
    clearTimeout(batch.timer)
    uploads.set(group, batch)
    batch.writing = true
    try {
      if (!batch.target || batch.target !== tab.file || (q.get('more') === '1' && !batch.target.multiple))
        throw new Error('文件选择已变化')
      const folder = join(dir, 'uploads', randomUUID())
      mkdirSync(folder)
      batch.folders.push(folder)
      const path = join(folder, name)
      await pipeline(req, createWriteStream(path, { flags: 'wx' }))
      if (batch.tab !== browser.active || batch.document !== tab.document || (!human(req) && !canDrive(req)))
        throw new Error('控制权或页面已变化')
      batch.files.push(path)
      if (q.get('more') === '1') {
        batch.writing = false
        batch.timer = setTimeout(() => discard(group, batch), 600000).unref()
      } else {
        await browser.upload(tab, batch.files, batch.target)
        uploads.delete(group)
      }
    } catch (error) {
      discard(group, batch)
      throw error
    }
    return json(res, { ok: true })
  }
  if (path === '/api/action') {
    const action = await body(req)
    if (!canDrive(req)) return json(res, { error: '请先获得租约' }, 409)
    setLease(browser.lease)
    const result = await browser.action(action)
    await browser.activation.queue
    return json(res, result)
  }
  res.writeHead(404).end()
}

const server = http.createServer((req, res) =>
  route(req, res).catch((e) => {
    if (!res.headersSent)
      json(res, { error: e.status ? e.message : '操作失败，请检查请求和远程页面' }, e.status || 400)
    else res.destroy()
  }),
)
const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 })
server.on('upgrade', (req, socket, head) => {
  try {
    const url = new URL(req.url, 'http://localhost')
    if (
      url.pathname === '/ws' &&
      (req.headers.origin || url.searchParams.has('token') || req.headers.authorization) &&
      authorized(req)
    )
      return wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
  } catch {}
  socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
})
function control(ws) {
  controller = ws
  updateWebAuthn()
  for (const c of browser.clients) c.send(JSON.stringify({ type: 'control', owned: c === ws }))
  if (ws?.config) browser.media.configure(ws.config)
}
wss.on('connection', (ws, req) => {
  ws.clientId = randomUUID()
  ws.inFlight = []
  ws.pendingBytes = 0
  const send = (m) => ws.send(JSON.stringify(m))
  browser.clients.add(ws)
  wsClients.add(ws)
  if (!controller) controller = ws
  send({
    type: 'hello',
    client: ws.clientId,
    owned: controller === ws,
    restored: browser.restored,
    history: browser.history,
    bookmarks: browser.bookmarks,
  })
  browser.restored = false
  send(browser.state())
  ws.on('error', () => ws.terminate())
  ws.on('close', () => {
    browser.clients.delete(ws)
    wsClients.delete(ws)
    if (controller === ws) control(browser.clients.values().next().value)
    if (!browser.clients.size) browser.media.restart()
  })
  ws.on('message', async (data) => {
    let m
    try {
      m = JSON.parse(data)
      if (m.type === 'received') return browser.media.received(ws)
      if (m.type === 'ping') return send({ type: 'pong', time: m.time, server: Date.now() })
      if (applyingRestart) return
      if (m.type === 'passkeyConfig') {
        ws.passkeys = m.enabled === true && req.headers.origin?.startsWith('https://')
        ws.platform = m.platform === true
        updateWebAuthn()
        return
      }
      if (m.type === 'takeover') {
        control(ws)
        setLease(null)
        return
      }
      if (m.type === 'config') {
        ws.config = m
        if (ws === controller) await browser.media.configure(m)
        else browser.media.restart()
        return
      }
      if (controller !== ws || browser.lease) return
      if (m.type === 'passkeyResult') return browser.webAuthn.answer(ws, m)
      const result = await browser.action(m)
      if (m.type === 'copy' || m.type === 'find') send({ type: m.type, query: m.query, ...result })
    } catch (e) {
      if (m?.type !== 'navigate') send({ type: 'toast', text: e.status ? e.message : '操作失败，请重试' })
    } finally {
      if (m?.seq) send({ type: 'ack', seq: m.seq, active: browser.active?.id })
    }
  })
})
server.listen(Number(process.env.PORT || 8787), process.env.HOST || '127.0.0.1', () =>
  console.log('Tabstream ready', process.pid, started),
)
function shutdown() {
  if (cdp.closing) return
  cdp.closing = true
  clearInterval(browser.titleTimer)
  browser.save()
  clearTimeout(browser.saveTimer)
  browser.media.encoder?.close()
  server.close()
  cdp.send('Browser.close').catch(() => {})
  setTimeout(() => process.exit(0), 6000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
