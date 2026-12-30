import net from 'node:net'
import { isIPv6 } from 'node:net'

// 出口代理地址：支持 socks5://user:pass@host:port 与 http://user:pass@host:port。
export function parseProxyUrl(value) {
  if (typeof value !== 'string') throw new Error('代理地址无效')
  const input = value.trim()
  if (!input) throw new Error('代理地址为空')
  let url
  try {
    url = new URL(input)
  } catch {
    throw new Error('代理地址格式无效')
  }
  const scheme = url.protocol.slice(0, -1).toLowerCase()
  if (!['socks5', 'socks5h', 'http'].includes(scheme))
    throw new Error('仅支持 socks5://、socks5h:// 或 http:// 代理')
  if (!url.hostname) throw new Error('代理地址缺少主机名')
  const port = Number(url.port || (scheme === 'http' ? 8080 : 1080))
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('代理端口无效')
  return {
    protocol: scheme === 'http' ? 'http' : 'socks5',
    // URL 会保留主机名的大小写；DNS 与代理握手按小写处理。
    host: url.hostname.replace(/^\[|\]$/g, '').toLowerCase(),
    port,
    username: decodeURIComponent(url.username || ''),
    password: decodeURIComponent(url.password || ''),
  }
}

// 日志与接口中不暴露代理口令。
export function maskProxyValue(value) {
  if (!value) return ''
  try {
    const url = new URL(value)
    if (url.username || url.password) {
      url.username = url.username ? '***' : ''
      url.password = url.password ? '***' : ''
    }
    return url.toString().replace(/\/$/, '')
  } catch {
    return '***'
  }
}

function reader(socket) {
  let buffer = Buffer.alloc(0)
  let failure = null
  let wake = null
  const onData = (chunk) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
    wake?.()
    wake = null
  }
  const onEnd = (error) => {
    failure ??= error instanceof Error ? error : new Error('代理连接已关闭')
    wake?.()
    wake = null
  }
  socket.on('data', onData)
  socket.on('error', onEnd)
  socket.on('close', onEnd)
  const wait = () =>
    new Promise((resolve) => {
      wake = resolve
    })
  return {
    async readN(n) {
      while (buffer.length < n) {
        if (failure) throw failure
        await wait()
      }
      const out = buffer.subarray(0, n)
      buffer = buffer.subarray(n)
      return out
    },
    async readUntil(marker, limit = 16384) {
      for (;;) {
        const index = buffer.indexOf(marker)
        if (index >= 0) {
          const out = buffer.subarray(0, index)
          buffer = buffer.subarray(index + marker.length)
          return out
        }
        if (buffer.length > limit) throw new Error('代理响应过长')
        if (failure) throw failure
        await wait()
      }
    },
    detach() {
      socket.off('data', onData)
      socket.off('error', onEnd)
      socket.off('close', onEnd)
      if (buffer.length) socket.unshift(buffer)
      return socket
    },
  }
}

// 编码 SOCKS5 地址字段（ATYP + 地址）；域名保持原样，由代理端解析。
export function encodeSocksAddress(host) {
  const family = net.isIP(host)
  if (family === 4) {
    return Buffer.from([1, ...host.split('.').map(Number)])
  }
  if (family === 6) return Buffer.concat([Buffer.from([4]), ipv6Bytes(host)])
  const name = Buffer.from(host)
  if (name.length > 255) throw new Error('目标主机名过长')
  return Buffer.concat([Buffer.from([3, name.length]), name])
}

// 将 IPv6 文本规范化为 16 字节（支持 :: 压缩与 IPv4 映射后缀，如 ::ffff:1.2.3.4）。
export function ipv6Bytes(host) {
  if (!isIPv6(host)) throw new Error('无效的 IPv6 地址')
  let input = host
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(input)
  if (v4) {
    const [a, b, c, d] = v4[1].split('.').map(Number)
    input = input.slice(0, -v4[1].length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16)
  }
  const [left, right] = input.split('::')
  const l = left ? left.split(':') : []
  const r = right ? right.split(':') : []
  const parts = [...l, ...Array(8 - l.length - r.length).fill('0'), ...r]
  const out = Buffer.alloc(16)
  parts.forEach((part, i) => out.writeUInt16BE(parseInt(part, 16) || 0, i * 2))
  return out
}

export function encodeSocksPort(port) {
  const out = Buffer.alloc(2)
  out.writeUInt16BE(port)
  return out
}

// 通过上游代理建立到 host:port 的 TCP 隧道。返回已连接的 socket。
export async function connectViaProxy(proxy, host, port, { timeout = 20000 } = {}) {
  const socket = net.connect({ host: proxy.host, port: proxy.port })
  socket.setNoDelay(true)
  const timer = setTimeout(() => socket.destroy(new Error('连接代理超时')), timeout)
  const cleanup = () => clearTimeout(timer)
  socket.once('close', cleanup)
  socket.once('error', () => {})
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
      socket.once('close', () => reject(new Error('无法连接代理服务器')))
    })
    return proxy.protocol === 'http'
      ? await httpConnect(socket, proxy, host, port)
      : await socks5Connect(socket, proxy, host, port)
  } catch (error) {
    socket.destroy()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function httpConnect(socket, proxy, host, port) {
  const target = (net.isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port
  const lines = ['CONNECT ' + target + ' HTTP/1.1', 'Host: ' + target, 'Proxy-Connection: Keep-Alive']
  if (proxy.username || proxy.password) {
    const token = Buffer.from(proxy.username + ':' + proxy.password).toString('base64')
    lines.push('Proxy-Authorization: Basic ' + token)
  }
  const stream = reader(socket)
  socket.write(lines.join('\r\n') + '\r\n\r\n')
  const head = (await stream.readUntil(Buffer.from('\r\n\r\n'))).toString('latin1')
  const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(head.split('\r\n')[0] || '')
  if (!status) throw new Error('代理响应无效')
  const code = Number(status[1])
  if (code !== 200)
    throw Object.assign(new Error('代理拒绝连接（HTTP ' + code + '）'), { code: 'EPROXY', status: code })
  return stream.detach()
}

async function socks5Handshake(stream, socket, proxy) {
  const methods = proxy.username || proxy.password ? [0x00, 0x02] : [0x00]
  socket.write(Buffer.from([0x05, methods.length, ...methods]))
  const greeting = await stream.readN(2)
  if (greeting[0] !== 0x05) throw new Error('SOCKS5 代理响应无效')
  const method = greeting[1]
  if (method === 0xff) throw new Error('SOCKS5 代理不接受认证方式')
  if (method === 0x02) {
    const user = Buffer.from(proxy.username)
    const pass = Buffer.from(proxy.password)
    if (user.length > 255 || pass.length > 255) throw new Error('代理用户名或密码过长')
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]))
    const auth = await stream.readN(2)
    if (auth[1] !== 0x00) throw new Error('SOCKS5 代理认证失败')
  } else if (method !== 0x00) {
    throw new Error('SOCKS5 代理返回未知认证方式')
  }
}

async function socks5Connect(socket, proxy, host, port) {
  const stream = reader(socket)
  await socks5Handshake(stream, socket, proxy)
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), encodeSocksAddress(host), encodeSocksPort(port)]))
  const head = await stream.readN(4)
  if (head[0] !== 0x05) throw new Error('SOCKS5 代理响应无效')
  if (head[1] !== 0x00)
    throw Object.assign(new Error('SOCKS5 代理连接失败（代码 ' + head[1] + '）'), { code: 'EPROXY', status: head[1] })
  await stream.readN(await addressLength(stream, head[3]) + 2)
  return stream.detach()
}

async function addressLength(stream, atyp) {
  if (atyp === 0x01) return 4
  if (atyp === 0x04) return 16
  if (atyp === 0x03) return (await stream.readN(1))[0]
  throw new Error('SOCKS5 代理地址类型无效')
}

