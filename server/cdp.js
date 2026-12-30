import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { proxy } from './security.js'
import { compilePolicy, policyConfig, resolveTarget } from './policy.js'
import { createLookup } from './dns.js'
import { acceptLanguage, localeEnv } from './settings.js'
import { EgressClient, workareaScript } from './egress.js'

const ext = (name) => fileURLToPath(new URL('./' + name, import.meta.url))
export const EXTENSIONS = { webauthn: ext('webauthn'), zoom: ext('zoom') }
export const EGRESS_HOME = '/var/lib/tabstream-chrome'

// 只传页面看不到或少见的参数。不传 --enable-automation，也不传 --disable-blink-features=AutomationControlled。
export function chromeArgs({
  port,
  linux = process.platform === 'linux',
  extensions = Object.values(EXTENSIONS),
  settings,
  proxyPort = 0,
  profile,
  start = 'about:blank',
}) {
  const args = [
    ...(linux ? ['--ozone-platform=x11'] : []),
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-session-crashed-bubble',
    // 固定 DPR=1；页面缩放走 chrome.tabs.setZoom，而不是 deviceScaleFactor。
    '--force-device-scale-factor=1',
  ]
  if (extensions?.length)
    args.push('--disable-extensions-except=' + extensions.join(','), '--load-extension=' + extensions.join(','))
  const language = acceptLanguage(settings?.identity?.locale)
  if (language) args.push('--accept-lang=' + language)
  if (settings?.egress?.mode === 'transparent') {
    // 透明出口由 egressd 在内核层按 UID 路由，Chrome 以为自己直连（WebRTC 也能正常拿到候选地址）。
    args.push('--window-position=80,60', '--window-size=1100,850')
  } else if (proxyPort) {
    // 策略代理模式：浏览器显式走本地策略代理（每个连接都做策略校验）。
    args.push(
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--proxy-server=http://127.0.0.1:' + proxyPort,
      '--proxy-bypass-list=<-loopback>',
    )
  }
  return [
    ...args,
    // 固定的回环调试端口让 Chrome 保持 navigator.webdriver=false；--remote-debugging-pipe 或端口 0 都会置为 true。
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profile,
    '--password-store=basic',
    start,
  ]
}

export function envFor(settings, base = process.env) {
  const keys = ['PATH', 'HOME', 'TMPDIR', 'USER', 'XDG_RUNTIME_DIR', 'FONTCONFIG_PATH', 'FONTCONFIG_FILE', 'LIBGL_ALWAYS_SOFTWARE', 'LD_LIBRARY_PATH']
  const env = {}
  for (const key of keys) if (base[key] !== undefined) env[key] = base[key]
  if (base.DISPLAY) env.DISPLAY = base.DISPLAY
  const locale = localeEnv(settings?.identity?.locale || '')
  if (locale.LANG) {
    env.LANG = locale.LANG
    env.LANGUAGE = locale.LANGUAGE
    env.LC_MESSAGES = locale.LC_MESSAGES
    // 继承环境里的 LC_ALL 会覆盖 LANG，导致界面语言与 Accept-Language 不一致。
    delete env.LC_ALL
  } else {
    // 留空跟随服务器环境（/etc/tabstream/env 里可能显式设置了 LANG、TZ）。
    for (const key of ['LANG', 'LANGUAGE', 'LC_MESSAGES', 'LC_ALL']) if (base[key] !== undefined) env[key] = base[key]
  }
  if (settings?.identity?.timezone) env.TZ = settings.identity.timezone
  else if (base.TZ !== undefined) env.TZ = base.TZ
  return env
}

export function screenGeometry(env = process.env) {
  return {
    width: Number(env.SCREEN_WIDTH || 1920),
    height: Number(env.SCREEN_HEIGHT || 1080),
    work: Number(env.SCREEN_WORKAREA || 1040),
  }
}

export class Protocol extends EventEmitter {
  pending = new Map()
  id = 0
  mode = 'policy-proxy'
  restartable = false
  // 可重启实例（切换 profile/出口）不退出主进程，只通过 'exit' 事件通知。
  constructor() {
    super()
    this.restartable = true
  }
  async launch(dir, port, settings) {
    const mode = (this.mode = settings?.egress?.mode === 'transparent' ? 'transparent' : 'policy-proxy')
    const upstream = settings?.egress?.upstream || ''
    const endpoint = 'http://127.0.0.1:' + port + '/json/version'
    if (mode !== 'transparent' && (await fetch(endpoint).catch(() => null))) throw new Error('CDP 端口已被占用')
    const chrome = process.env.CHROME || (process.platform === 'darwin' ? 'google-chrome' : 'chromium')
    const xvfb = process.platform === 'linux'
    this.display = xvfb ? 'Xvfb' : 'Native'
    const screen = screenGeometry()
    const ephemeral = settings?.identity?.profileMode === 'ephemeral'
    const stop = mode === 'transparent'
      ? await this.launchTransparent({ port, chrome, settings, upstream, screen, ephemeral })
      : await this.launchDirect({ dir, port, chrome, settings, upstream, xvfb, screen, ephemeral })
    const stopOnce = () => {
      if (this.stopped) return
      this.stopped = true
      process.off('exit', stopOnce)
      return stop()
    }
    process.once('exit', stopOnce)
    this.stop = stopOnce
    for (let i = 0; i < 240; i++) {
      if (this.exited) throw new Error('Chromium 启动失败')
      const info = await fetch(endpoint)
        .then((r) => r.json())
        .catch(() => null)
      if (info) {
        this.ws = new WebSocket(info.webSocketDebuggerUrl, { maxPayload: 32 * 1024 * 1024 })
        this.ws.on('message', (data) => {
          const m = JSON.parse(data)
          if (!m.id) return this.emit(m.method, m.params, m.sessionId)
          const request = this.pending.get(m.id)
          if (!request) return
          clearTimeout(request.timer)
          this.pending.delete(m.id)
          if (m.error) request.reject(new Error(m.error.message))
          else request.resolve(m.result)
        })
        await once(this.ws, 'open')
        this.ws.on('error', () => this.ws.terminate())
        this.ws.once('close', () => {
          for (const request of this.pending.values()) {
            clearTimeout(request.timer)
            request.reject(new Error('浏览器连接已关闭'))
          }
          this.pending.clear()
          if (!this.closing) stop()
        })
        return
      }
      await wait(100)
    }
    stop()
    throw new Error('Chromium 启动超时')
  }
  async launchDirect({ dir, port, chrome, settings, upstream, xvfb, screen, ephemeral }) {
    // 上游存在时：DNS 也经上游（TCP 53），校验后再经上游 CONNECT 到已校验的 IP，避免本机 DNS 泄漏。
    const resolve = upstream ? compilePolicy(policyConfig, createLookup(upstream)) : resolveTarget
    let proxyServer
    const proxyPort = await proxy({
      upstream,
      resolve,
      onListen: (server) => {
        proxyServer = server
      },
    })
    const profile = dir + '/profile' + (ephemeral ? '-ephemeral' : '')
    if (ephemeral) rmSync(profile, { recursive: true, force: true })
    const args = chromeArgs({ port, linux: xvfb, settings, proxyPort, profile })
    const env = { ...envFor(settings) }
    // 策略代理模式：Chrome 以当前用户运行（Xvfb 也是）。透明出口模式由 egressd 以 Chrome 专用 UID 启动，
    // 并把环境里的 HOME 换成 /var/lib/tabstream-chrome。
    if (!xvfb && !env.HOME) env.HOME = process.env.HOME || ''
    const child = xvfb
      ? spawn(
          'xvfb-run',
          ['-a', '-s', '-screen 0 ' + screen.width + 'x' + screen.height + 'x24', 'sh', '-c', workareaScript(screen), 'sh', chrome, ...args],
          { stdio: 'ignore', detached: true, env },
        )
      : spawn(chrome, args, { stdio: 'ignore', env })
    // xvfb-run owns both the X server and Chrome. Stop the entire group on startup/CDP failures.
    const stop = () => {
      proxyServer.close()
      proxyServer.closeAllConnections()
      if (!child.pid || child.exitCode !== null || child.signalCode) return
      if (!xvfb) return child.kill()
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
    child.once('exit', async (code, signal) => {
      this.exited = true
      if (!this.closing) console.error('浏览器意外退出', this.display, signal || code)
      // xvfb-run sends SIGTERM without waiting. Let Xvfb remove its socket and lock
      // before systemd KillMode=mixed kills the remaining service processes.
      for (let i = 0; xvfb && i < 40; i++) {
        try {
          process.kill(-child.pid, 0)
        } catch {
          break
        }
        await wait(25)
      }
      this.exited = true
      if (this.restartable) return this.emit('exit', code, signal)
      process.exit(this.closing ? 0 : 1)
    })
    await once(child, 'spawn')
    return stop
  }
  async launchTransparent({ port, chrome, settings, upstream, screen, ephemeral }) {
    if (process.platform !== 'linux') throw new Error('透明出口仅支持 Linux')
    const client = (this.egress = new EgressClient())
    // 扩展目录位于应用目录（tabstream 用户可读、Chrome UID 不可读），请 egressd 暂存一份只读副本。
    const token = randomUUID()
    const staged = await client.stage(token, { ...EXTENSIONS })
    const home = process.env.EGRESS_HOME || EGRESS_HOME
    const profile = home + '/profile' + (ephemeral ? '-ephemeral' : '')
    const args = chromeArgs({
      port,
      linux: true,
      extensions: Object.keys(EXTENSIONS).map((name) => staged.map[name]),
      settings,
      profile,
    })
    const launched = await client.launch({
      token,
      chrome,
      home,
      profile,
      screen,
      ephemeral,
      xvfbArgs: ['-a', '-s', '-screen 0 ' + screen.width + 'x' + screen.height + 'x24'],
      args,
      env: envFor(settings),
      upstream,
    })
    const pid = launched.pid
    this.egressPid = pid
    // egressd 以 Chrome 专用 UID 启动 Chrome；Node 侧只监视存活性。
    const monitor = setInterval(() => {
      try {
        process.kill(pid, 0)
      } catch (error) {
        if (error.code === 'ESRCH') {
          clearInterval(monitor)
          if (this.exited) return
          this.exited = true
          if (!this.closing) {
            console.error('浏览器意外退出', this.display)
            this.emit('exit', 1, null)
          }
        }
      }
    }, 500)
    monitor.unref()
    return async () => {
      clearInterval(monitor)
      await client.kill(pid)
      await client.release(token)
      this.exited = true
    }
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('浏览器响应超时'))
      }, 15000)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params, sessionId }))
    })
  }
}
