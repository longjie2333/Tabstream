// The host installs the binding in this worker's CDP session only.
const proxy = chrome.webAuthenticationProxy
let platformAvailable = false
let attached = false
let queue = Promise.resolve()

// Wake the worker when Chromium reuses an existing profile.
chrome.runtime.onStartup.addListener(() => {})

function configure(enabled, platform) {
  platformAvailable = platform
  queue = queue
    .then(async () => {
      if (enabled === attached) return true
      const error = await (enabled ? proxy.attach() : proxy.detach())
      if (error) return false
      attached = enabled
      return true
    })
    .catch(() => false)
  return queue
}

const messages = {
  AbortError: 'The remote WebAuthn request was aborted.',
  InvalidStateError: 'The authenticator already has a credential for this account.',
  NotAllowedError: 'The WebAuthn request was denied, canceled or timed out.',
  NotSupportedError: 'The local browser does not support this WebAuthn request.',
  SecurityError: 'WebAuthn origin validation failed.',
}

async function complete(operation, requestId, responseJson, name = 'NotAllowedError', message) {
  const finish = (details) =>
    operation === 'create' ? proxy.completeCreateRequest(details) : proxy.completeGetRequest(details)
  if (responseJson) {
    try {
      await finish({ requestId, responseJson })
      return
    } catch {
      // Invalid results leave the browser request pending. A canceled ID is already gone.
      message = 'The remote browser could not process the WebAuthn response.'
    }
  }
  const error = { name, message: message || messages[name] }
  await finish({ requestId, error }).catch(() => {})
}

function forward(operation, { requestId, requestDetailsJson }) {
  if (typeof tabstreamWebAuthn !== 'function') {
    if (operation !== 'cancel')
      complete(operation, requestId, null, 'AbortError', 'The WebAuthn proxy disconnected.')
    return
  }
  tabstreamWebAuthn(JSON.stringify({ operation, requestId, requestDetailsJson }))
}

proxy.onCreateRequest.addListener((request) => forward('create', request))
proxy.onGetRequest.addListener((request) => forward('get', request))
proxy.onIsUvpaaRequest.addListener(({ requestId }) => {
  proxy.completeIsUvpaaRequest({ requestId, isUvpaa: platformAvailable }).catch(() => {})
})
proxy.onRequestCanceled.addListener((requestId) => forward('cancel', { requestId }))
