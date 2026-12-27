// Keep origins only. Query strings, paths, request headers and bodies can carry credentials.
export const events = []
export function record(kind, origin, message, details = {}) {
  const time = Date.now()
  const previous = events[0]
  if (
    previous &&
    previous.kind === kind &&
    previous.origin === origin &&
    previous.message === message &&
    previous.rule === details.rule &&
    previous.address === details.address &&
    previous.ray === details.ray &&
    time - previous.time < 2000
  ) {
    previous.count++
    previous.time = time
    return
  }
  events.unshift({ time, kind, origin, message, count: 1, ...details })
  if (events.length > 100) events.pop()
}

export function watchNetwork(on) {
  on('Runtime.exceptionThrown', (tab, { exceptionDetails }) => {
    const origin = URL.parse(exceptionDetails.url || tab.url)?.origin
    if (!origin || origin === 'null') return
    record('脚本', origin, '未捕获异常 · 第 ' + (exceptionDetails.lineNumber + 1) + ' 行')
  })
  on('Network.requestWillBeSent', (tab, { requestId, request, type }) => {
    if (!/^https?:\/\//i.test(request.url)) return
    const pending = (tab.requests ??= new Map())
    if (pending.size >= 512) pending.delete(pending.keys().next().value)
    pending.set(requestId, { origin: URL.parse(request.url)?.origin, type: type || 'Other' })
  })
  on('Network.loadingFinished', (tab, { requestId }) => tab.requests?.delete(requestId))
  on('Network.loadingFailed', (tab, { requestId, errorText, canceled, blockedReason }) => {
    const request = tab.requests?.get(requestId)
    tab.requests?.delete(requestId)
    if (
      !request ||
      canceled ||
      errorText === 'net::ERR_ABORTED' ||
      errorText === 'net::ERR_BLOCKED_BY_CLIENT'
    )
      return
    const code = /^net::ERR_[A-Z0-9_]+/.exec(errorText)?.[0] || '加载失败'
    record('网络', request.origin, request.type + ' · ' + (blockedReason || code))
  })
  on('Network.responseReceived', (tab, { response, type }) => {
    if (!/^https?:\/\//i.test(response.url)) return
    const challenge = Object.keys(response.headers).some(
      (name) => name.toLowerCase() === 'cf-mitigated' && response.headers[name] === 'challenge',
    )
    if (response.status < 400 && !challenge) return
    const ray = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'cf-ray')?.[1]
    record(
      challenge ? '网站验证' : 'HTTP',
      URL.parse(response.url)?.origin,
      type + ' · HTTP ' + response.status,
      {
        ray: /^[a-f0-9]{8,32}(?:-[a-z]{3})?$/i.test(ray) ? ray : undefined,
      },
    )
  })
  on('Inspector.targetCrashed', (tab) => record('浏览器', URL.parse(tab.url)?.origin, '标签页崩溃'))
}
