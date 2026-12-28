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

async function complete(operation, requestId, responseJson, name) {
  const finish = (details) =>
    operation === 'create' ? proxy.completeCreateRequest(details) : proxy.completeGetRequest(details)
  if (responseJson) {
    try {
      await finish({ requestId, responseJson })
      return
    } catch {
      // Invalid results leave the browser request pending. A canceled ID is already gone.
    }
  }
  const error = { name: name || 'NotAllowedError', message: 'WebAuthn request failed' }
  await finish({ requestId, error }).catch(() => {})
}

function forward(operation, { requestId, requestDetailsJson }) {
  if (typeof tabstreamWebAuthn !== 'function') {
    if (operation !== 'cancel') complete(operation, requestId)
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
