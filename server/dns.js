import dgram from 'node:dgram'
import net from 'node:net'
import { randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { connectViaProxy } from './proxy.js'

// ---------- DNS 报文（仅需解析问题名与 A/AAAA 应答，其余原样透传） ----------

function encodeName(name) {
  const labels = String(name).replace(/\.$/, '').split('.').filter(Boolean)
  const parts = []
  for (const label of labels) {
    const bytes = Buffer.from(label)
    if (!bytes.length || bytes.length > 63) throw new Error('域名标签无效')
    parts.push(Buffer.from([bytes.length]), bytes)
  }
  parts.push(Buffer.from([0]))
  return Buffer.concat(parts)
}

export function buildQuery(name, type = 1) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(randomInt(1, 0xffff), 0)
  header.writeUInt16BE(0x0100, 2) // RD
  header.writeUInt16BE(1, 4)
  return Buffer.concat([header, encodeName(name), Buffer.from([(type >> 8) & 0xff, type & 0xff, 0, 1])])
}

export function parseName(buf, offset) {
  const labels = []
  let next = offset
  let jumps = 0
  let cur = offset
  for (;;) {
    if (cur >= buf.length) throw new Error('DNS 名称越界')
    const len = buf[cur]
    if (len === 0) {
      if (next === offset) next = cur + 1
      break
    }
    if ((len & 0xc0) === 0xc0) {
      if (cur + 1 >= buf.length) throw new Error('DNS 指针越界')
      if (next === offset) next = cur + 2
      cur = buf.readUInt16BE(cur) & 0x3fff
      if (++jumps > 32) throw new Error('DNS 名称循环')
      continue
    }
    if (len > 63 || cur + 1 + len > buf.length) throw new Error('DNS 名称无效')
    labels.push(buf.subarray(cur + 1, cur + 1 + len).toString('latin1'))
    cur += 1 + len
  }
  return [labels.join('.'), next]
}

export function parseQuestion(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null
  if (buf.readUInt16BE(4) < 1) return null
  try {
    const [name, offset] = parseName(buf, 12)
    if (offset + 4 > buf.length) return null
    return {
      name: name.toLowerCase(),
      type: buf.readUInt16BE(offset),
      class: buf.readUInt16BE(offset + 2),
      end: offset + 4,
    }
  } catch {
    return null
  }
}

export function formatIPv6(bytes) {
  const groups = []
  for (let i = 0; i < 8; i++) groups.push(bytes.readUInt16BE(i * 2))
  let best = -1
  let bestLength = 1
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++
      continue
    }
    let j = i
    while (j < 8 && groups[j] === 0) j++
    if (j - i > bestLength) {
      best = i
      bestLength = j - i
    }
    i = j
  }
  const hex = groups.map((g) => g.toString(16))
  if (best < 0) return hex.join(':')
  return hex.slice(0, best).join(':') + '::' + hex.slice(best + bestLength).join(':')
}

// 只返回 IP 字符串（A/AAAA），CNAME 等其它记录忽略。
export function answerAddresses(buf) {
  const out = []
  if (!Buffer.isBuffer(buf) || buf.length < 12) return out
  const questions = buf.readUInt16BE(4)
  const answers = buf.readUInt16BE(6)
  try {
    let offset = 12
    for (let i = 0; i < questions; i++) {
      const [, next] = parseName(buf, offset)
      offset = next + 4
    }
    for (let i = 0; i < answers && offset + 10 <= buf.length; i++) {
      const [, next] = parseName(buf, offset)
      const type = buf.readUInt16BE(next)
      const length = buf.readUInt16BE(next + 8)
      const data = buf.subarray(next + 10, next + 10 + length)
      offset = next + 10 + length
      if (offset > buf.length) break
      if (type === 1 && length === 4) out.push(Array.from(data).join('.'))
      else if (type === 28 && length === 16) out.push(formatIPv6(data))
    }
  } catch {}
  return out
}

// 复制问题区并返回错误应答（RCODE：2 SERVFAIL / 3 NXDOMAIN）。
function errorReply(query, rcode) {
  const question = parseQuestion(query)
  if (!question) return null
  const header = Buffer.from(query.subarray(0, 12))
  const flags = 0x8080 | (query.readUInt16BE(2) & 0x0100) | (rcode & 0x0f) // QR + RA + 保留 RD
  header.writeUInt16BE(flags, 2)
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(0, 6)
  header.writeUInt16BE(0, 8)
  header.writeUInt16BE(0, 10)
  return Buffer.concat([header, query.subarray(12, question.end)])
}
export const servfail = (query) => errorReply(query, 2)
export const nxdomain = (query) => errorReply(query, 3)

// ---------- 传输：无上游时用系统解析器；有上游时全部经上游代理的 TCP 53 ----------

export function systemNameservers() {
  const servers = []
  try {
    for (const line of readFileSync('/etc/resolv.conf', 'utf8').split('\n')) {
      const match = /^\s*nameserver\s+([0-9a-fA-F:.]+)/.exec(line)
      if (match && net.isIP(match[1]) && !servers.includes(match[1])) servers.push(match[1])
    }
  } catch {}
  return servers.length ? servers : ['1.1.1.1', '8.8.8.8']
}

function directUdp(server, payload, timeout = 4000) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket(net.isIP(server) === 6 ? 'udp6' : 'udp4')
    const timer = setTimeout(() => done(null), timeout)
    const done = (value) => {
      clearTimeout(timer)
      try {
        socket.close()
      } catch {}
      resolve(value)
    }
    socket.once('error', () => done(null))
    socket.once('message', (message) => done(message))
    socket.send(payload, 53, server, (error) => error && done(null))
  })
}

// 在已连接的流上发送 length-prefixed 的 DNS 报文并等待应答。
function tcpExchange(socket, payload, timeout) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const finish = (error, value) => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', fail)
      socket.off('close', fail)
      socket.destroy()
      error ? reject(error) : resolve(value)
    }
    const fail = (error) => finish(error instanceof Error ? error : new Error('DNS 连接已关闭'))
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length < 2) return
      const length = buffer.readUInt16BE(0)
      if (buffer.length < 2 + length) return
      finish(null, buffer.subarray(2, 2 + length))
    }
    const timer = setTimeout(() => finish(new Error('DNS 查询超时')), timeout)
    socket.on('data', onData)
    socket.on('error', fail)
    socket.on('close', () => fail(new Error('DNS 连接已关闭')))
    const length = Buffer.alloc(2)
    length.writeUInt16BE(payload.length)
    socket.write(Buffer.concat([length, payload]))
  })
}

async function tcpDirect(server, payload, timeout = 4000) {
  const socket = net.connect({ host: server, port: 53 })
  const timer = setTimeout(() => socket.destroy(new Error('DNS 查询超时')), timeout)
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    clearTimeout(timer)
    return await tcpExchange(socket, payload, timeout)
  } catch {
    socket.destroy()
    return null
  } finally {
    clearTimeout(timer)
  }
}

export const DNS_SERVERS = ['1.1.1.1', '8.8.8.8', '9.9.9.9']

// 经上游代理（socks5:// 或 http:// 的 CONNECT）打到公共 DNS 的 TCP 53，避免本机 DNS 泄漏。
export async function queryViaProxy(proxy, payload, { servers = DNS_SERVERS, timeout = 5000 } = {}) {
  for (const server of servers) {
    let socket
    try {
      socket = await connectViaProxy(proxy, server, 53, { timeout })
      return await tcpExchange(socket, payload, timeout)
    } catch {
      socket?.destroy()
    }
  }
  return null
}

// 没有上游时直接询问系统 nameserver：先 UDP，被截断再走 TCP。
export async function queryDirect(payload, { servers = systemNameservers(), timeout = 4000 } = {}) {
  for (const server of servers) {
    let reply = await directUdp(server, payload, timeout)
    if (reply && reply.length >= 4 && reply.readUInt16BE(2) & 0x0200) reply = await tcpDirect(server, payload, timeout)
    if (reply) return reply
    reply = await tcpDirect(server, payload, timeout)
    if (reply) return reply
  }
  return null
}

// 解析实例用：上游存在时经代理的 TCP DNS 并行查询 A+AAAA，否则交给系统解析器。
export function answerLookup(upstream, { servers = DNS_SERVERS, timeout = 5000 } = {}) {
  if (!upstream) return (host, options) => lookup(host, options)
  return async (host) => {
    if (net.isIP(host)) return [{ address: host, family: net.isIP(host) }]
    const query = async (type) => {
      const reply = await queryViaProxy(upstream, buildQuery(host, type), { servers, timeout })
      return reply ? answerAddresses(reply) : []
    }
    const [v4, v6] = await Promise.all([query(1), query(28)])
    return [
      ...v4.filter((a) => net.isIP(a) === 4).map((address) => ({ address, family: 4 })),
      ...v6.filter((a) => net.isIP(a) === 6).map((address) => ({ address, family: 6 })),
    ]
  }
}

// 生成与 policy.compilePolicy 兼容的 lookup(host, {all}) → [{address, family}]。
// 有上游时用上游代理内的 TCP DNS（先 A 后 AAAA），否则用系统解析器。
export function createLookup(upstream, options) {
  const resolve = answerLookup(upstream, options)
  if (!upstream) return resolve
  return async (host) => {
    const answers = await resolve(host)
    if (!answers.length) throw Object.assign(new Error('没有 DNS 结果'), { code: 'ENOTFOUND' })
    return answers
  }
}

// ---------- 透明出口的本地 DNS 转发器：Chrome 的 53 端口被 iptables DNAT 到这里 ----------

export class DnsForwarder {
  sockets = []
  constructor({ forward, check, onBlocked }) {
    this.forward = forward // async (queryBuffer) => responseBuffer | null
    this.check = check // (hostname, addresses[]) => {ok, message, rule}
    this.onBlocked = onBlocked // (hostname, origin, result) => void
  }
  async handle(query) {
    const question = parseQuestion(query)
    if (!question) return null
    let reply
    try {
      reply = await this.forward(query)
    } catch {
      reply = null
    }
    if (!reply) return servfail(query)
    const addresses = answerAddresses(reply)
    if (addresses.length && this.check) {
      let result
      try {
        result = this.check(question.name, addresses, question.type)
      } catch {
        result = { ok: false, message: '访问校验失败', rule: '安全边界' }
      }
      if (!result?.ok) {
        this.onBlocked?.(question.name, reply, result, addresses)
        return nxdomain(query)
      }
    }
    return reply
  }
  async start() {
    const udp = dgram.createSocket('udp4')
    await new Promise((resolve, reject) => udp.once('error', reject).bind(0, '127.0.0.1', resolve))
    const port = udp.address().port
    udp.on('message', async (message, rinfo) => {
      const reply = await this.handle(message)
      if (reply && !udp.closed) udp.send(reply, rinfo.port, rinfo.address, () => {})
    })
    udp.on('error', () => {})
    const tcp = net.createServer((socket) => {
      socket.on('error', () => socket.destroy())
      let buffer = Buffer.alloc(0)
      socket.on('data', async (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        while (buffer.length >= 2) {
          const length = buffer.readUInt16BE(0)
          if (buffer.length < 2 + length) break
          const query = buffer.subarray(2, 2 + length)
          buffer = buffer.subarray(2 + length)
          const reply = await this.handle(query)
          if (reply) {
            const header = Buffer.alloc(2)
            header.writeUInt16BE(reply.length)
            socket.write(Buffer.concat([header, reply]))
          }
        }
      })
    })
    await new Promise((resolve, reject) => tcp.once('error', reject).listen(port, '127.0.0.1', resolve))
    this.sockets = [udp, tcp]
    this.port = port
    return port
  }
  close() {
    for (const s of this.sockets) {
      try {
        s.close()
      } catch {}
    }
    this.sockets = []
  }
}
