import { blocked, resolveTarget } from './policy.js'
import { record } from './diagnostics.js'
import net from 'node:net'
import http from 'node:http'
import { timingSafeEqual, createHmac } from 'node:crypto'

export function auth(token) {
  const match = (value, expected) => {
    const a = Buffer.from(value || ''),
      b = Buffer.from(expected)
    return a.length === b.length && timingSafeEqual(a, b)
  }
  const sign = (expiry) =>
    createHmac('sha256', token)
      .update('session/' + expiry)
      .digest('base64url')
  return (req, res) => {
    const { headers } = req
    const https = !!req.socket?.encrypted || headers['x-forwarded-proto'] === 'https'
    const origin = headers.origin
    if (origin && origin !== (https ? 'https://' : 'http://') + headers.host) return false
    const url = new URL(req.url, 'http://localhost')
    if (match(url.searchParams.get('token'), token) || match(headers.authorization, 'Bearer ' + token)) {
      const expires = Date.now() + 2592000000
      res?.setHeader(
        'Set-Cookie',
        'ts=' +
          expires +
          '.' +
          sign(expires) +
          '; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax' +
          (https ? '; Secure' : ''),
      )
      return true
    }
    const [, expiry, mac] = headers.cookie?.match(/(?:^|; *)ts=(\d+)\.([\w-]+)/) || []
    return Number(expiry) > Date.now() && match(mac, sign(expiry))
  }
}
export function destination(value) {
  return parseAddress(value).url
}
export function parseAddress(value) {
  let input = String(value).trim()
  let query
  if (!input) throw new Error('请输入网址或搜索词')
  if (!/\s/.test(input) && /^(?:[^/:]+\.[^/:]+|localhost|\[[^\]]+\])(?::\d+)?(?:[/?#]|$)/i.test(input))
    input = 'https://' + input
  else if (!/^[a-z][\w+.-]*:/i.test(input)) {
    query = input
    input = 'https://www.bing.com/search?q=' + encodeURIComponent(input)
  }
  const url = new URL(input)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) blocked(url)
  return { url: url.href, query }
}
export function resolvePublic(hostname) {
  return resolveTarget(new URL('https://' + hostname))
}
// Use the checked address for the actual TCP connection, including redirects and subresources.
export async function proxy() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url)
      if (url.protocol !== 'http:') blocked(url)
      const hostname = await resolveTarget(url)
      const headers = { ...req.headers, host: url.host }
      delete headers['proxy-authorization']
      const upstream = http.request(
        {
          hostname,
          port: url.port || 80,
          path: url.pathname + url.search,
          method: req.method,
          headers,
          agent: false,
        },
        (response) => {
          res.writeHead(response.statusCode, response.headers)
          response.pipe(res)
        },
      )
      res.on('close', () => upstream.destroy())
      upstream.on('error', (error) => {
        record('连接', url.origin, error.code || '连接失败')
        res.destroy()
      })
      req.pipe(upstream)
    } catch (error) {
      res
        .writeHead(error.status || 403, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end(error.status ? error.message : 'Access denied')
    }
  })
  server.on('connect', async (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    try {
      const url = new URL('https://' + req.url)
      const host = await resolveTarget(url)
      if (socket.destroyed) return
      const upstream = net.connect(Number(url.port || 443), host, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) upstream.write(head)
        socket.pipe(upstream).pipe(socket)
      })
      upstream.on('error', (error) => {
        record('连接', url.origin, error.code || '连接失败')
        socket.destroy()
      })
      upstream.on('close', () => socket.destroy())
      socket.on('close', () => upstream.destroy())
    } catch (error) {
      socket.end(error.status === 502 ? 'HTTP/1.1 502 Bad Gateway\r\n\r\n' : 'HTTP/1.1 403 Forbidden\r\n\r\n')
    }
  })
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
  return server.address().port
}
