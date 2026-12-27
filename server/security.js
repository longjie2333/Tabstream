import ipaddr from 'ipaddr.js'
import { lookup } from 'node:dns/promises'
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
export function blocked() {
  console.warn('已阻止访问受限地址或协议')
  throw Object.assign(new Error('已阻止访问内网、元数据地址或非 HTTP(S) 协议'), { status: 403 })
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
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) blocked()
  return { url: url.href, query }
}
export async function resolvePublic(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (/(^|\.)(localhost|local|internal)$/i.test(host)) blocked()
  const ips = await lookup(host, { all: true, order: 'ipv4first' })
  for (const { address } of ips) {
    const ip = ipaddr.process(address)
    if (
      ip.range() !== 'unicast' ||
      (ip.kind() === 'ipv6' && !ip.match(ipaddr.parse('2000::'), 3)) ||
      address === '168.63.129.16'
    )
      blocked()
  }
  return ips[0].address
}
// Use the checked address for the actual TCP connection, including redirects and subresources.
export async function proxy() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url)
      if (url.protocol !== 'http:') blocked()
      const hostname = await resolvePublic(url.hostname)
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
      upstream.on('error', () => res.destroy())
      req.pipe(upstream)
    } catch {
      res.writeHead(403).end('Access denied')
    }
  })
  server.on('connect', async (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    try {
      const url = new URL('https://' + req.url)
      const host = await resolvePublic(url.hostname)
      if (socket.destroyed) return
      const upstream = net.connect(Number(url.port || 443), host, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) upstream.write(head)
        socket.pipe(upstream).pipe(socket)
      })
      upstream.on('error', () => socket.destroy())
      upstream.on('close', () => socket.destroy())
      socket.on('close', () => upstream.destroy())
    } catch {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    }
  })
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
  return server.address().port
}
