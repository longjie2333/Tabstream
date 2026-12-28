import type { State } from './stream'

type RemoteSource = { origin: string; sameOriginWithAncestors: boolean }
type Options = (PublicKeyCredentialRequestOptionsJSON | PublicKeyCredentialCreationOptionsJSON) & {
  extensions: { remoteDesktopClientOverride: RemoteSource }
}
export type PasskeyRequest = { id: string; tab: string; operation: 'get' | 'create'; options: Options }

export function passkeySupport() {
  if (location.protocol !== 'https:') return '请通过 HTTPS 访问 Tabstream'
  if (
    !navigator.credentials?.get ||
    !window.PublicKeyCredential?.parseRequestOptionsFromJSON ||
    !PublicKeyCredential.parseCreationOptionsFromJSON ||
    !PublicKeyCredential.prototype.toJSON
  )
    return '本机浏览器不支持远程通行密钥'

  // Web IDL reads supported members before checking the aborted signal. This only
  // detects API support. Chromium authorizes the origin on the actual request.
  let supported = false
  const extensions = {
    get remoteDesktopClientOverride() {
      supported = true
      return undefined
    },
  }
  navigator.credentials
    .get({
      signal: AbortSignal.abort(),
      publicKey: {
        challenge: new Uint8Array(32),
        extensions: extensions as AuthenticationExtensionsClientInputs,
      },
    })
    .catch(() => {})
  return supported ? '' : '需在本机浏览器策略中启用 WebAuthn 远程桌面支持'
}

async function authenticate({ operation, options }: PasskeyRequest, signal: AbortSignal) {
  // The standard JSON parsers can omit the browser-specific remote desktop extension.
  const extensions = { remoteDesktopClientOverride: options.extensions.remoteDesktopClientOverride }
  if (operation === 'create' && 'rp' in options) {
    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options)
    publicKey.extensions = { ...publicKey.extensions, ...extensions }
    return navigator.credentials.create({ publicKey, signal })
  }
  if (operation === 'get' && 'rpId' in options) {
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options)
    publicKey.extensions = { ...publicKey.extensions, ...extensions }
    return navigator.credentials.get({ publicKey, signal })
  }
  throw new DOMException('Invalid WebAuthn request', 'SecurityError')
}

export class Passkeys {
  private pending?: { id: string; controller: AbortController }

  cancel(id?: string) {
    if (!this.pending || (id && this.pending.id !== id)) return
    this.pending.controller.abort()
    this.pending = undefined
  }

  async handle(
    socket: WebSocket,
    request: PasskeyRequest,
    state: State,
    enabled: boolean,
    tell: (text: string) => void,
  ) {
    const { id, tab, options } = request
    const page = state.tabs.find((item) => item.id === tab)
    const source = options.extensions.remoteDesktopClientOverride
    const reply = (result: object) => {
      if (socket.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify({ type: 'passkeyResult', id, ...result }))
    }
    if (
      !enabled ||
      this.pending ||
      state.agent ||
      tab !== state.active ||
      !page?.url ||
      page.error ||
      source?.sameOriginWithAncestors !== true ||
      source.origin !== new URL(page.url).origin ||
      !source.origin.startsWith('https://') ||
      !document.hasFocus()
    ) {
      return reply({ error: 'NotAllowedError' })
    }
    const controller = new AbortController()
    this.pending = { id, controller }
    try {
      const credential = await authenticate(request, controller.signal)
      if (controller.signal.aborted) return
      if (!(credential instanceof PublicKeyCredential)) return reply({ error: 'NotAllowedError' })
      const data = JSON.parse(new TextDecoder().decode(credential.response.clientDataJSON))
      if (
        data.origin !== source.origin ||
        data.crossOrigin ||
        data.challenge !== options.challenge ||
        data.type !== 'webauthn.' + request.operation
      ) {
        throw new DOMException('WebAuthn client data mismatch', 'SecurityError')
      }
      reply({ responseJson: JSON.stringify(credential.toJSON()) })
    } catch (error) {
      if (controller.signal.aborted) return
      const name = error instanceof DOMException ? error.name : 'NotSupportedError'
      if (
        error instanceof DOMException &&
        name === 'NotAllowedError' &&
        error.message.includes('remoteDesktopClientOverride')
      ) {
        reply({ error: name, reason: 'policy' })
        tell('本机浏览器未授权 Tabstream 使用远程通行密钥，已暂停透传')
        return '请检查 ' + location.origin + ' 的远程桌面策略和浏览器账号的组织关联，授权后刷新页面'
      }
      if (name === 'SecurityError') tell('通行密钥请求未通过网站来源校验')
      if (name === 'NotSupportedError') tell('本机不支持此通行密钥请求')
      reply({ error: name })
    } finally {
      if (this.pending?.controller === controller) this.pending = undefined
    }
  }
}
