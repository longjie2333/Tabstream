// Installed before site scripts. Only structured UI requests cross this binding.
export function pageBridge() {
  const send = (message) => window.tabstreamEvent(JSON.stringify(message))
  if (window === top) {
    let previousTitle
    const watch = () => {
      const update = () => {
        if (document.title !== previousTitle) {
          previousTitle = document.title
          send({ title: document.title })
        }
      }
      new MutationObserver(update).observe(document.head || document, {
        subtree: true,
        childList: true,
        characterData: true,
      })
      update()
    }
    if (document.head) watch()
    else document.addEventListener('DOMContentLoaded', watch, { once: true })
  }
  let previous = ''
  document.addEventListener(
    'pointermove',
    (e) => {
      let cursor = getComputedStyle(e.target).cursor
      if (cursor === 'auto')
        cursor = e.target.closest('input,textarea,[contenteditable]') ? 'text' : 'default'
      if (cursor !== previous) {
        previous = cursor
        send({ cursor })
      }
    },
    true,
  )
  document.addEventListener('focusin', () =>
    send({ editing: document.activeElement.matches('input,textarea,[contenteditable]') }),
  )
  document.addEventListener('focusout', () => send({ editing: false }))
  document.addEventListener(
    'click',
    (e) => {
      const a = e.target.closest?.('a[href]')
      if (a && !a.hasAttribute('download') && !['https:', 'http:'].includes(a.protocol)) {
        e.preventDefault()
        send({ blocked: true })
      }
    },
    true,
  )
  const waiters = new Map()
  window.tabstreamResult = (id, ok) => {
    waiters.get(id)?.(ok)
    waiters.delete(id)
  }
  let count = 0
  const ask = (name) =>
    new Promise((resolve) => {
      const id = ++count
      waiters.set(id, resolve)
      send({ name, id })
    })
  if (window.Notification)
    Notification.requestPermission = async (callback) => {
      const value = (await ask('notifications')) ? 'granted' : 'denied'
      callback?.(value)
      return value
    }
  const geo = navigator.geolocation
  if (geo) {
    const get = geo.getCurrentPosition.bind(geo)
    geo.getCurrentPosition = (success, error, options) =>
      ask('geolocation').then((ok) =>
        ok ? get(success, error, options) : error?.({ code: 1, message: 'Permission denied' }),
      )
    const watch = geo.watchPosition.bind(geo),
      clear = geo.clearWatch.bind(geo),
      watches = new Map()
    geo.watchPosition = (success, error, options) => {
      const id = ++count
      watches.set(id, null)
      ask('geolocation').then((ok) => {
        if (!watches.has(id)) return
        if (ok) watches.set(id, watch(success, error, options))
        else error?.({ code: 1, message: 'Permission denied' })
      })
      return id
    }
    geo.clearWatch = (id) => {
      if (watches.get(id) != null) clear(watches.get(id))
      watches.delete(id)
    }
  }
  if (navigator.mediaDevices) {
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async (options) => {
      for (const [type, name] of [
        ['video', 'camera'],
        ['audio', 'microphone'],
      ]) {
        if (options[type] && !(await ask(name)))
          throw new DOMException('Permission denied', 'NotAllowedError')
      }
      return get(options)
    }
  }
}

export function findText(query, step) {
  const selection = getSelection()
  selection.removeAllRanges()
  CSS.highlights.delete('ts-all')
  CSS.highlights.delete('ts-current')
  if (!query) {
    window.tsQuery = ''
    return { count: 0, index: 0 }
  }
  const ranges = []
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  const needle = query.toLowerCase()
  let node
  while ((node = walker.nextNode())) {
    const value = node.data.toLowerCase()
    if (!value.includes(needle) || !node.parentElement.checkVisibility({ visibilityProperty: true })) continue
    let start = 0
    while ((start = value.indexOf(needle, start)) >= 0) {
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + query.length)
      if (range.getClientRects().length) ranges.push(range)
      start += query.length
    }
  }
  const count = ranges.length
  if (!count) return { count, index: 0 }
  if (!document.querySelector('#ts-find')) {
    const style = document.createElement('style')
    style.id = 'ts-find'
    style.textContent =
      '::highlight(ts-all){background:#ffe464;color:#111} ::highlight(ts-current){background:#ff9544;color:black}'
    document.head.append(style)
  }
  const current = window.tsQuery === query ? (window.tsIndex + step + count) % count : 0
  window.tsQuery = query
  window.tsIndex = current
  CSS.highlights.set('ts-all', new Highlight(...ranges.slice(0, 10000)))
  CSS.highlights.set('ts-current', new Highlight(ranges[current]))
  const rect = ranges[current].getBoundingClientRect()
  if (rect.y < 0 || rect.bottom > innerHeight)
    ranges[current].startContainer.parentElement.scrollIntoView({ block: 'center' })
  return { count, index: current + 1 }
}
