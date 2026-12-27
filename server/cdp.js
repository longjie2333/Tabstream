import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'
import { proxy } from './security.js'

export class Protocol extends EventEmitter {
  pending = new Map()
  id = 0
  async launch(dir, port) {
    const proxyPort = await proxy()
    const endpoint = 'http://127.0.0.1:' + port + '/json/version'
    if (await fetch(endpoint).catch(() => null)) throw new Error('CDP 端口已被占用')
    const child = spawn(
      process.env.CHROME || 'chromium',
      [
        '--headless',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-sync',
        '--disable-quic',
        '--disable-extensions',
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
      { stdio: 'ignore' },
    )
    child.once('exit', () => process.exit(this.closing ? 0 : 1))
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
          if (!this.closing) child.kill()
        })
        return
      }
      await wait(100)
    }
    child.kill()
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
