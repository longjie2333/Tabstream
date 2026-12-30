#!/usr/bin/env node
// Tabstream 透明出口守护进程（仅 Linux，root）。
//
// Node 服务以 tabstream 用户运行；用户选择「透明出口」后，它把 Chrome 的启动命令交给本进程：
//   1. 建立内核 TUN 设备 tun0，只对 Chrome 专用 UID（tabstream-chrome）添加策略路由；
//   2. iptables 按该 UID 拦截私网/保留地址，并把 DNS（UDP/TCP 53）改写(DNAT)到本机转发器；
//   3. tun2socks 把 tun0 的流量转给上游 SOCKS5/HTTP 代理（或直连）；它自己的套接字带 SO_MARK 走主路由表；
//   4. 本地 DNS 转发器经上游代理解析，并用与策略代理模式同一份 access.json 校验解析结果。
// 全程不使用网络命名空间、窗口管理器或桌面。控制协议为 unix socket 上的单行 JSON。
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  chownSync,
  cpSync,
  existsSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DNS_SERVERS, DnsForwarder, queryDirect, queryViaProxy } from './dns.js'
import { firewallRules, PREF, SOCKET, STAGE_ROOT, TABLE, TUN, USER, tun2socksArgs, tun2socksBinary, workareaScript } from './egress.js'
import { compileHostCheck, policyConfig } from './policy.js'

const log = (...args) => console.log(new Date().toISOString(), ...args)

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 15000 })
  if (result.error) throw new Error(command + ': ' + result.error.message)
  if (result.status !== 0) {
    const message = (result.stderr || result.stdout || '').trim()
    throw new Error(command + ' ' + args.join(' ') + ' 失败：' + (message || 'exit ' + result.status))
  }
  return String(result.stdout || '').trim()
}
function attempt(command, args) {
  try {
    return run(command, args)
  } catch {
    return ''
  }
}

export function chromeUid(user = USER) {
  const uid = Number(attempt('id', ['-u', user]))
  if (!Number.isInteger(uid) || uid <= 0) throw new Error('未创建 Chrome 专用用户 ' + user + '，请重新运行安装脚本')
  return uid
}

export function within(root, path) {
  const base = root.endsWith('/') ? root : root + '/'
  return typeof path === 'string' && path.startsWith(base) && !path.split('/').includes('..')
}

// ---------- 网络配置（幂等：重复启动时先清掉本服务上次留下的规则） ----------

export function cleanupNetwork(uid) {
  for (let i = 0; i < 32; i++) {
    const line = attempt('iptables', ['-t', 'nat', '-S', 'OUTPUT'])
      .split('\n')
      .find((l) => l.startsWith('-A OUTPUT') && l.includes('--comment tabstream-egress'))
    if (!line) break
    attempt('iptables', ['-t', 'nat', '-D', ...line.split(' ').slice(1)])
  }
  for (let i = 0; i < 64; i++) {
    const line = attempt('iptables', ['-S', 'OUTPUT'])
      .split('\n')
      .find((l) => l.startsWith('-A OUTPUT') && l.includes('--comment tabstream-egress'))
    if (!line) break
    attempt('iptables', ['-D', ...line.split(' ').slice(1)])
  }
  for (let i = 0; i < 4; i++)
    if (!attempt('ip6tables', ['-D', 'OUTPUT', '-m', 'owner', '--uid-owner', String(uid), '-j', 'REJECT'])) break
  for (let i = 0; i < 8; i++)
    if (!attempt('ip', ['rule', 'del', 'pref', String(PREF), 'uidrange', `${uid}-${uid}`, 'lookup', String(TABLE)])) break
  // 兼容早期版本可能残留的旧规则。
  for (let i = 0; i < 4; i++)
    if (!attempt('ip', ['rule', 'del', 'pref', String(PREF), 'uidrange', `${uid}-${uid}`, 'iif', 'lo', 'lookup', 'main'])) break
  attempt('ip', ['route', 'flush', 'table', String(TABLE)])
  attempt('ip', ['link', 'set', TUN, 'down'])
  attempt('ip', ['tuntap', 'del', 'dev', TUN, 'mode', 'tun'])
  attempt('ip', ['tuntap', 'del', 'dev', TUN])
}

// 只对 Chrome UID 生效：uidrange 规则查表 100 → tun0。回环/本地地址由优先级 0 的 local 表处理，
// tun2socks 以 root 运行不在该范围内，因此不受影响。
export function routingCommands(uid) {
  return [
    ['ip', ['tuntap', 'add', 'dev', TUN, 'mode', 'tun']],
    ['ip', ['link', 'set', TUN, 'mtu', '1500', 'up']],
    ['ip', ['addr', 'replace', '198.18.0.1/30', 'dev', TUN]],
    ['ip', ['rule', 'add', 'pref', String(PREF), 'uidrange', `${uid}-${uid}`, 'lookup', String(TABLE)]],
    ['ip', ['route', 'replace', 'default', 'dev', TUN, 'table', String(TABLE)]],
  ]
}

export function setupNetwork(uid, dnsPort) {
  cleanupNetwork(uid)
  for (const [command, args] of routingCommands(uid)) run(command, args)
  for (const [table, args] of firewallRules(uid, dnsPort))
    run('iptables', ['-t', table, ...args, '-m', 'comment', '--comment', 'tabstream-egress'])
  run('ip6tables', ['-A', 'OUTPUT', '-m', 'owner', '--uid-owner', String(uid), '-j', 'REJECT'])
}

// 把目录树中所有条目的属主交给 Chrome UID（不跟随符号链接）。
function claim(dir, uid) {
  let stat
  try {
    stat = lstatSync(dir)
  } catch {
    return
  }
  try {
    lchownSync(dir, uid, uid)
  } catch {}
  if (!stat.isDirectory() || stat.isSymbolicLink()) return
  for (const entry of readdirSync(dir)) claim(join(dir, entry), uid)
}

// 复制一个只读文件/目录给 Chrome UID；拒绝符号链接、特殊文件与超大文件。
function stageCopy(source, target, uid, limit = 4 * 1024 * 1024) {
  const stat = lstatSync(source)
  if (stat.isSymbolicLink()) throw new Error('暂存文件不能是符号链接')
  if (stat.isDirectory()) {
    mkdirSync(target, { recursive: true, mode: 0o755 })
    for (const entry of readdirSync(source)) stageCopy(join(source, entry), join(target, entry), uid, limit)
    lchownSync(target, uid, uid)
  } else if (stat.isFile() && stat.size <= limit) {
    cpSync(source, target)
    lchownSync(target, uid, uid)
    chmodSync(target, 0o444)
  } else throw new Error('暂存文件无效')
}

const pidKey = (child) => String(child.pid)

// 等待某个本机 TCP 端口不再被监听（旧 Chrome 退出后释放 CDP 端口）。
function waitPortClosed(port, timeout = 4000) {
  const probe = () =>
    new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port })
      const done = (closed) => {
        socket.destroy()
        resolve(closed)
      }
      socket.once('connect', () => done(false))
      socket.once('error', () => done(true))
      socket.setTimeout(300, () => done(true))
    })
  return (async () => {
    const end = Date.now() + timeout
    while (Date.now() < end) {
      if (await probe()) return true
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return false
  })()
}

class Daemon {
  children = new Map()
  worker = null
  forwarder = null
  dnsPort = 0
  upstream = ''
  configured = ''
  uid = 0
  root = STAGE_ROOT
  sourceRoot = dirname(fileURLToPath(import.meta.url))
  stored = new Map()
  stopping = false

  networkError = ''

  async boot() {
    this.uid = chromeUid()
    const check = compileHostCheck(policyConfig)
    this.forwarder = new DnsForwarder({
      forward: (query) => this.resolve(query),
      check: (host, addresses) => check(host, addresses),
    })
    this.dnsPort = await this.forwarder.start()
    mkdirSync(this.root, { recursive: true, mode: 0o755 })
    try {
      setupNetwork(this.uid, this.dnsPort)
    } catch (error) {
      // 容器里可能没有 /dev/net/tun 或缺少 CAP_NET_ADMIN：守护进程保持运行，但报告透明出口不可用，
      // 避免 systemd 反复重启；策略代理模式不受影响。
      this.networkError = error.message
      log('透明出口不可用：', error.message)
      return
    }
    log('egressd ready uid=' + this.uid + ' dns=127.0.0.1:' + this.dnsPort)
  }

  resolve(query) {
    // 上游代理存在时 DNS 也经它出去，避免本机 DNS 泄漏；校验在 DnsForwarder 里对解析结果进行。
    return this.upstream ? queryViaProxy(this.upstream, query, { servers: DNS_SERVERS }) : queryDirect(query)
  }

  async configure(upstream) {
    const next = String(upstream || '')
    if (this.worker && next === this.configured) return
    this.stopWorker()
    const binary = tun2socksBinary()
    if (!binary) throw new Error('未找到 tun2socks，请重新运行安装脚本')
    this.upstream = next
    this.configured = next
    const child = spawn(binary, tun2socksArgs({ upstream: next }), { stdio: ['ignore', 'ignore', 'pipe'] })
    this.worker = child
    let tail = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      tail = (tail + chunk).slice(-2000)
      log('tun2socks:', chunk.trimEnd())
    })
    child.on('error', (error) => log('tun2socks 启动失败', error.message))
    child.on('exit', (code, signal) => {
      if (this.worker === child) this.worker = null
      if (!this.stopping && code) log('tun2socks 意外退出', code, signal, tail.trim().split('\n').pop())
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    if (!this.worker) throw new Error('tun2socks 启动失败：' + (tail.trim().split('\n').pop() || '进程退出'))
  }

  stopWorker() {
    const child = this.worker
    this.worker = null
    if (child) {
      try {
        child.kill('SIGTERM')
      } catch {}
    }
  }

  // 暂存 Chrome 需要读取的文件（扩展目录、启动包装脚本）。root 与 token 都由服务端指定。
  stage(message) {
    const token = String(message.token || '')
    if (!/^[a-f0-9-]{8,64}$/.test(token)) throw new Error('暂存令牌无效')
    const dir = join(this.root, 'stage-' + token)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    const map = new Map()
    for (const [name, source] of Object.entries(message.files || {})) {
      if (!/^[a-z0-9_-]{1,32}$/.test(name)) throw new Error('暂存文件无效')
      // 只允许从本服务自己的安装目录（应用 server/）暂存只读文件，绝不信任客户端给出的根目录。
      if (!within(this.sourceRoot, source)) throw new Error('暂存路径无效')
      const target = join(dir, name)
      stageCopy(source, target, this.uid)
      map.set(name, target)
    }
    const entry = { dir, map }
    this.stored.set(token, entry)
    return { dir, map: Object.fromEntries(map) }
  }

  release(token) {
    const entry = this.stored.get(token)
    if (!entry) return
    this.stored.delete(token)
    rmSync(entry.dir, { recursive: true, force: true })
  }

  async launch(message) {
    const { token, chrome, xvfbArgs, args, env, upstream, profile, home, screen } = message
    if (typeof chrome !== 'string' || !chrome.startsWith('/') || !Array.isArray(args) || !Array.isArray(xvfbArgs))
      throw new Error('启动参数无效')
    if (!within(this.root, profile) || !within(this.root, home)) throw new Error('数据目录无效')
    if (screen && typeof screen !== 'object') throw new Error('屏幕参数无效')
    const staged = this.stored.get(String(token || ''))
    if (!staged) throw new Error('暂存已失效，请重试')
    // 同一时间只保留一个浏览器实例：新实例启动前先结束旧的（例如 Tabstream 服务重启后残留的 Chrome）。
    if (this.children.size) {
      for (const pid of [...this.children.keys()]) this.kill(pid)
      const port = Number((/^--remote-debugging-port=(\d+)$/.exec(args.find((a) => a.startsWith('--remote-debugging-port=')) || '') || [])[1] || 0)
      await waitPortClosed(port, 4000)
      for (const pid of [...this.children.keys()]) this.kill(pid)
    }
    await this.configure(upstream || '')
    if (message.ephemeral) rmSync(profile, { recursive: true, force: true })
    for (const dir of [profile, home, home + '/Downloads']) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      lchownSync(dir, this.uid, this.uid)
      chmodSync(dir, 0o700)
    }
    claim(profile, this.uid)
    claim(home + '/Downloads', this.uid)
    // 包装脚本由 egressd 用数值参数自行生成：附加 _NET_WORKAREA 属性后 exec Chrome。
    const wrapper = workareaScript({ width: Number(screen?.width) || 1920, height: Number(screen?.height) || 1080, work: Number(screen?.work) || 1040 })
    const child = spawn('xvfb-run', [...xvfbArgs, 'sh', '-c', wrapper, 'sh', chrome, ...args], {
      env: { ...env, HOME: home },
      stdio: 'ignore',
      detached: true,
      uid: this.uid,
      gid: this.uid,
      cwd: home,
    })
    child.on('error', (error) => log('Chrome 启动失败', error.message))
    this.children.set(pidKey(child), child)
    child.on('exit', () => this.children.delete(pidKey(child)))
    return { pid: child.pid }
  }

  kill(pid) {
    const child = this.children.get(String(pid))
    if (!child) return
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      try {
        process.kill(-child.pid, signal)
      } catch {}
    }
  }

  stop() {
    this.stopping = true
    for (const pid of [...this.children.keys()]) this.kill(pid)
    this.stopWorker()
    for (const token of [...this.stored.keys()]) this.release(token)
  }
}

async function serve() {
  if (process.platform !== 'linux' || (process.getuid?.() ?? -1) !== 0) {
    console.error('egressd 需要 root 在 Linux 上运行')
    process.exit(1)
  }
  const daemon = new Daemon()
  await daemon.boot()
  const socketPath = process.env.EGRESS_SOCKET || SOCKET
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o755 })
  if (existsSync(socketPath)) unlinkSync(socketPath)
  const server = net.createServer((socket) => {
    socket.on('error', () => {})
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', async (chunk) => {
      buffer += chunk
      const end = buffer.indexOf('\n')
      if (end < 0) return
      const line = buffer.slice(0, end)
      buffer = ''
      let reply
      try {
        const message = JSON.parse(line)
        if (message.op === 'status')
          reply = {
            ok: true,
            uid: daemon.uid,
            tun: TUN,
            running: !!daemon.worker,
            upstream: daemon.upstream ? 'set' : '',
            available: !daemon.networkError,
            error: daemon.networkError,
          }
        else if (message.op === 'config') {
          if (daemon.networkError) throw new Error(daemon.networkError)
          await daemon.configure(message.upstream)
          reply = { ok: true }
        } else if (message.op === 'stage') reply = { ok: true, ...daemon.stage(message) }
        else if (message.op === 'release') {
          daemon.release(String(message.token || ''))
          reply = { ok: true }
        } else if (message.op === 'launch') reply = { ok: true, ...(await daemon.launch(message)) }
        else if (message.op === 'kill') {
          daemon.kill(message.pid)
          reply = { ok: true }
        } else if (message.op === 'stop') {
          daemon.stop()
          reply = { ok: true }
        } else reply = { ok: false, error: '不支持的操作' }
      } catch (error) {
        reply = { ok: false, error: error.message }
      }
      socket.end(JSON.stringify(reply) + '\n')
    })
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve))
  chmodSync(socketPath, 0o660)
  attempt('chgrp', ['tabstream', socketPath])
  log('listening', socketPath)
  const shutdown = () => {
    daemon.stop()
    daemon.forwarder?.close()
    server.close()
    try {
      unlinkSync(socketPath)
    } catch {}
    setTimeout(() => process.exit(0), 300).unref()
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  serve().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
