import { randomUUID } from 'node:crypto'
import { record } from './diagnostics.js'

// The public key in webauthn/manifest.json fixes this ID across installations.
const workerURL = 'chrome-extension://glcnhhijiiihdofhemecpihfjnjejkmm/proxy.js'
const errors = new Set([
  'AbortError',
  'InvalidStateError',
  'NotSupportedError',
  'SecurityError',
  'NotAllowedError',
])

export class WebAuthn {
  constructor(browser) {
    this.browser = browser
    const { cdp } = browser
    cdp.on('Target.targetCreated', ({ targetInfo }) => {
      if (targetInfo.type !== 'service_worker' || targetInfo.url !== workerURL) return
      this.connect(targetInfo.targetId).catch(() => record('通行密钥', '', '远程扩展连接失败'))
    })
    cdp.on('Target.detachedFromTarget', ({ sessionId }) => {
      if (sessionId !== this.session) return
      this.session = undefined
      this.worker = undefined
      this.cancel(false)
      browser.publish()
    })
    cdp.on('Runtime.bindingCalled', ({ name, payload }, session) => {
      if (!session || session !== this.session || name !== 'tabstreamWebAuthn') return
      this.request(JSON.parse(payload))
    })
  }

  async connect(targetId) {
    const { cdp } = this.browser
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    await cdp.send('Runtime.addBinding', { name: 'tabstreamWebAuthn' }, sessionId)
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'globalThis' }, sessionId)
    this.worker = result.objectId
    this.session = sessionId
    this.configure()
    this.browser.publish()
  }

  setController(client) {
    if (this.client === client && this.platform === client?.platform) return
    this.cancel()
    this.client = client
    this.platform = client?.platform
    this.configure()
  }

  async configure() {
    if (!this.session) return
    const client = this.client
    try {
      const { result } = await this.browser.cdp.send(
        'Runtime.evaluate',
        {
          expression: 'configure(' + Boolean(client) + ',' + Boolean(this.platform) + ')',
          awaitPromise: true,
        },
        this.session,
      )
      if (result?.value === true) return
    } catch {}
    record('通行密钥', '', '远程扩展配置失败')
    if (client && client === this.client)
      client.send(JSON.stringify({ type: 'toast', text: '远程通行密钥扩展不可用' }))
  }

  request({ operation, requestId, requestDetailsJson }) {
    if (operation === 'cancel') {
      if (requestId === this.pending?.requestId) this.cancel(false)
      return
    }
    const tab = this.browser.active
    const request = { operation, requestId }
    if (requestDetailsJson.length > 1024 * 1024) return this.complete(request)
    const options = JSON.parse(requestDetailsJson)
    const source = options.extensions?.remoteDesktopClientOverride
    // Only Chromium supplies this origin. Cross-origin frames lack an unambiguous visible origin.
    if (
      !this.client ||
      this.browser.lease ||
      this.pending ||
      !tab?.document ||
      tab.error ||
      source?.sameOriginWithAncestors !== true ||
      !source.origin?.startsWith('https://') ||
      source.origin !== URL.parse(tab.url)?.origin
    ) {
      return this.complete(request)
    }
    const id = randomUUID()
    const timer = setTimeout(() => this.cancel(), 300000).unref()
    this.pending = { ...request, id, tab, document: tab.document, origin: source.origin, timer }
    this.client.send(JSON.stringify({ type: 'passkey', id, tab: tab.id, operation, options }))
  }

  checkPage() {
    if (!this.pending) return
    const { tab, document, origin } = this.pending
    if (
      tab !== this.browser.active ||
      !this.browser.tabs.has(tab.id) ||
      tab.document !== document ||
      tab.error ||
      URL.parse(tab.url)?.origin !== origin
    )
      this.cancel()
  }

  answer(client, { id, responseJson, error, reason }) {
    this.checkPage()
    if (!this.pending || this.pending.id !== id || client !== this.client || this.browser.lease) return
    const request = this.pending
    this.pending = undefined
    clearTimeout(request.timer)
    if (error === 'NotAllowedError' && reason === 'policy') {
      record(
        '通行密钥',
        request.origin,
        '本机浏览器拒绝远程验证，请检查 WebAuthenticationRemoteDesktopAllowedOrigins 和账号的组织关联',
      )
      return this.complete(
        request,
        null,
        error,
        'The local browser did not authorize WebAuthn for this remote desktop client.',
      )
    }
    if (errors.has(error)) return this.complete(request, null, error)
    this.complete(request, typeof responseJson === 'string' ? responseJson : null)
  }

  cancel(notifyBrowser = true) {
    const request = this.pending
    if (!request) return
    this.pending = undefined
    clearTimeout(request.timer)
    this.client.send(JSON.stringify({ type: 'passkeyCancel', id: request.id }))
    if (notifyBrowser) this.complete(request, null, 'AbortError')
  }

  complete({ operation, requestId }, response = null, error = 'NotAllowedError', message) {
    if (!this.session) return
    const args = [operation, requestId, response, error]
    if (message) args.push(message)
    this.browser.cdp
      .send(
        'Runtime.callFunctionOn',
        {
          objectId: this.worker,
          functionDeclaration: 'function (...args) { return this.complete(...args) }',
          arguments: args.map((value) => ({ value })),
          awaitPromise: true,
        },
        this.session,
      )
      .catch(() => record('通行密钥', '', '远程请求已中断'))
  }
}
