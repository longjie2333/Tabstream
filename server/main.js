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

process.umask(0o077)
const dir = resolve(process.env.DATA_DIR || join(homedir(), '.local/share/tabstream'))
for (const path of ['', 'uploads', 'downloads']) mkdirSync(join(dir, path), { recursive: true })
const file = process.env.TOKEN_FILE || join(dir, 'token')
if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 })
if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600)
const token = readFileSync(file, 'utf8').trim()
if (token.length < 32) throw new Error('访问令牌过短')
const authorized = auth(token)
const cdp = new Protocol()
await cdp.launch(dir, Number(process.env.CDP_PORT || 9222))
const browser = new Browser(cdp, dir)
await browser.start()
const started = new Date().toISOString()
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
let leaseTimer, controller
function updateWebAuthn() {
  browser.webAuthn.setController(!browser.lease && controller?.passkeys ? controller : undefined)
}
browser.onFile = (message) => {
  if (!browser.lease) controller?.send(JSON.stringify(message))
}
function setLease(value) {
  clearTimeout(leaseTimer)
  browser.lease = value
  updateWebAuthn()
  if (value) leaseTimer = setTimeout(() => setLease(null), 60000)
  browser.publish()
}
function canDrive(req) {
  return browser.lease && req.headers['x-lease'] === browser.lease
}
function human(req) {
  return !browser.lease && controller && controller.clientId === req.headers['x-client']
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
  if (path === '/api/diagnostics') {
    const { product } = await cdp.send('Browser.getVersion')
    const page = browser.active
    let storage
    if (page?.url && !page.error) {
      const { result } = await page
        .send('Runtime.evaluate', {
          expression: `(() => {
          let local = false
          try { local = window.localStorage.length >= 0 } catch {}
          return [navigator.cookieEnabled === true, local]
        })()`,
          returnByValue: true,
          timeout: 500,
        })
        .catch(() => ({}))
      if (result?.value?.length === 2)
        storage = { cookies: result.value[0] === true, local: result.value[1] === true }
    }
    return json(res, { display: cdp.display, product, storage, events })
  }
  if (path === '/api/health') {
    const { product } = await cdp.send('Browser.getVersion')
    return json(res, { ok: true, cdp: product, display: cdp.display, pid: process.pid, started })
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
    setLease(release ? null : browser.lease || randomUUID())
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
    if (controller === ws) control(browser.clients.values().next().value)
    if (!browser.clients.size) browser.media.restart()
  })
  ws.on('message', async (data) => {
    let m
    try {
      m = JSON.parse(data)
      if (m.type === 'received') return browser.media.received(ws)
      if (m.type === 'ping') return send({ type: 'pong', time: m.time, server: Date.now() })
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
  browser.save()
  clearTimeout(browser.saveTimer)
  browser.media.encoder?.close()
  server.close()
  cdp.send('Browser.close').catch(() => {})
  setTimeout(() => process.exit(0), 6000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
