import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { proxy } from './security.js'

export class Protocol extends EventEmitter {
  pending = new Map()
  id = 0
  async launch(dir, port) {
    const proxyPort = await proxy()
    const endpoint = 'http://127.0.0.1:' + port + '/json/version'
    if (await fetch(endpoint).catch(() => null)) throw new Error('CDP 端口已被占用')
    const chrome = process.env.CHROME || 'chromium'
    const extension = fileURLToPath(new URL('./webauthn', import.meta.url))
    const xvfb = process.platform === 'linux'
    this.display = xvfb ? 'Xvfb' : 'Native'
    const child = spawn(
      xvfb ? 'xvfb-run' : chrome,
      [
        ...(xvfb ? ['-a', '-s', '-screen 0 1920x1080x24', chrome, '--ozone-platform=x11'] : []),
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-sync',
        '--disable-quic',
        '--disable-extensions-except=' + extension,
        '--load-extension=' + extension,
        '--disable-session-crashed-bubble',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--proxy-server=http://127.0.0.1:' + proxyPort,
        '--proxy-bypass-list=<-loopback>',
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=' + port,
        '--user-data-dir=' + dir + '/profile',
        '--password-store=basic',
        'about:blank',
      ],
      { stdio: 'ignore', detached: xvfb },
    )
    // xvfb-run owns both the X server and Chrome. Stop the entire group on startup/CDP failures.
    const stop = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode) return
      if (!xvfb) return child.kill()
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
    process.once('exit', stop)
    child.once('exit', async (code, signal) => {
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
      process.exit(this.closing ? 0 : 1)
    })
    await once(child, 'spawn')
    for (let i = 0; i < 120; i++) {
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
          if (!this.closing) stop()
        })
        return
      }
      await wait(100)
    }
    stop()
    throw new Error('Chromium 启动超时')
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
