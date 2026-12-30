import net from 'node:net'
import { statSync } from 'node:fs'

// 透明出口（仅 Linux）：Chrome 以专用 UID（tabstream-chrome）运行，root 守护进程 egressd
// 用「按 UID 的策略路由 + 内核 TUN 设备 + iptables」把它的流量交给 tun2socks → 上游代理。
// Chrome 认为自己直连，不出现在 --proxy-server / WebRTC 限制参数。
export const USER = 'tabstream-chrome'
export const SOCKET = '/run/tabstream-egress/ctl.sock'
export const TUN = 'tun0'
export const TABLE = 100
export const PREF = 100
export const MARK = 0x5453 // 21587

// 与 policy.compilePolicy 的默认安全边界一致（见 policy.js）。
export const RESERVED = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/4',
  '240.0.0.0/4',
]

function executable(path) {
  try {
    return statSync(path).mode & 0o111 ? path : ''
  } catch {
    return ''
  }
}

export function tun2socksBinary(env = process.env) {
  for (const candidate of [env.TUN2SOCKS, '/opt/tabstream/runtime/bin/tun2socks', '/usr/local/bin/tun2socks', '/usr/bin/tun2socks'])
    if (candidate && executable(candidate)) return candidate
  return ''
}

// tun2socks 只识别 socks5:// 与 http://；socks5h:// 等同于 socks5://（域名由代理端解析）。
export function tunProxyUrl(value) {
  if (!value) return 'direct://'
  const url = new URL(value)
  const scheme = url.protocol === 'http:' ? 'http' : 'socks5'
  const auth = url.username || url.password ? url.username + (url.password ? ':' + url.password : '') + '@' : ''
  return scheme + '://' + auth + url.host
}

export function tun2socksArgs({ upstream = '', mark = MARK } = {}) {
  return [
    '-device',
    'tun://' + TUN,
    '-proxy',
    tunProxyUrl(upstream),
    '-fwmark',
    String(mark),
    '-loglevel',
    'warn',
    '-udp-timeout',
    '5m',
  ]
}

// 按 UID 生效的 iptables 规则（供 egressd 与单测复用）。顺序有意义：
//  1. nat OUTPUT：DNS（UDP/TCP 53）DNAT 到本地转发器；
//  2. filter OUTPUT：放行转发器自身（127.0.0.1:dnsPort），其余私网/保留地址 REJECT；
//  3. IPv6 全部 REJECT，避免绕过 IPv4 的限制。
// 返回 [{table, args}]，args 为 iptables 参数（不含 -t 与末尾注释）。
export function firewallRules(uid, dnsPort) {
  const owner = ['-m', 'owner', '--uid-owner', String(uid)]
  const rules = []
  for (const protocol of ['udp', 'tcp']) {
    rules.push(['nat', ['-A', 'OUTPUT', ...owner, '-p', protocol, '--dport', '53', '-j', 'DNAT', '--to-destination', '127.0.0.1:' + dnsPort]])
    rules.push(['filter', ['-A', 'OUTPUT', ...owner, '-d', '127.0.0.1/32', '-p', protocol, '--dport', String(dnsPort), '-j', 'ACCEPT']])
  }
  for (const cidr of RESERVED)
    rules.push(['filter', ['-A', 'OUTPUT', ...owner, '-d', cidr, '-j', 'REJECT', '--reject-with', 'icmp-port-unreachable']])
  return rules
}

// 裸 Xvfb（无 WM、无面板）上写入 _NET_WORKAREA，让 screen.availHeight < screen.height。
// 只使用数值参数，由 egressd 生成 shell 命令交 xvfb-run 执行。
export function workareaScript(screen) {
  const width = Math.max(1, Math.round(Number(screen.width) || 1920))
  const height = Math.max(1, Math.round(Number(screen.height) || 1080))
  const work = Math.max(1, Math.min(height, Math.round(Number(screen.work) || height)))
  return (
    'command -v xprop >/dev/null 2>&1 && xprop -root -f _NET_WORKAREA 32c -set _NET_WORKAREA "0, 0, ' +
    width +
    ', ' +
    work +
    '"; exec "$@"'
  )
}

// 与 egressd 通信的客户端（unix socket，单行 JSON 一问一答）。
// 主进程可写、Chrome 只能读的暂存目录（扩展目录、启动脚本等）：由 egressd 复制并 chown 给 Chrome UID。
export const STAGE_ROOT = '/run/tabstream-egress'

export class EgressClient {
  constructor(socket = process.env.EGRESS_SOCKET || SOCKET) {
    this.socket = socket
  }
  request(message, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(this.socket)
      let data = ''
      let settled = false
      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        error ? reject(error) : resolve(value)
      }
      const timer = setTimeout(() => finish(new Error('出口服务响应超时')), timeout)
      socket.on('error', () => finish(new Error('无法连接出口服务 egressd，请重新运行安装脚本或检查 tabstream-egress 服务')))
      socket.on('close', () => finish(new Error('出口服务已断开连接')))
      socket.on('connect', () => socket.write(JSON.stringify(message) + '\n'))
      socket.on('data', (chunk) => {
        data += chunk
        const end = data.indexOf('\n')
        if (end < 0) return
        let reply
        try {
          reply = JSON.parse(data.slice(0, end))
        } catch {
          return finish(new Error('出口服务响应无效'))
        }
        if (!reply.ok) finish(Object.assign(new Error(reply.error || '出口服务操作失败'), { status: reply.status || 502 }))
        else finish(null, reply)
      })
    })
  }
  status(timeout = 3000) {
    return this.request({ op: 'status' }, timeout)
  }
  launch(message) {
    return this.request({ op: 'launch', ...message }, 30000)
  }
  kill(pid) {
    return this.request({ op: 'kill', pid }, 5000).catch(() => {})
  }
  stage(token, files) {
    return this.request({ op: 'stage', token, files }, 30000)
  }
  release(token) {
    return this.request({ op: 'release', token }, 5000).catch(() => {})
  }
  clean(token) {
    return this.request({ op: 'clean', token }, 5000)
  }
  stop() {
    return this.request({ op: 'stop' }, 5000).catch(() => {})
  }
}

// 当前环境能否使用透明出口（Linux + 已安装并运行的 egressd）。
export async function transparentStatus(env = process.env) {
  if (process.platform !== 'linux') return { available: false, reason: '透明出口仅支持 Linux' }
  if (!tun2socksBinary(env)) return { available: false, reason: '未找到 tun2socks，请重新运行安装脚本' }
  try {
    const result = await new EgressClient(env.EGRESS_SOCKET || SOCKET).status()
    if (result.available === false)
      return { available: false, reason: result.error ? '透明出口网络初始化失败：' + result.error : '透明出口不可用' }
    return { available: true, uid: result.uid, tun: result.tun, running: result.running }
  } catch (error) {
    return { available: false, reason: error.message }
  }
}
