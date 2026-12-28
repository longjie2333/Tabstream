import { existsSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { Media } from './media.js'
import { changeBookmarks, restoreBookmarks } from './bookmarks.js'
import { pageBridge, findText } from './page.js'
import { parseAddress } from './security.js'
import { resolveTarget } from './policy.js'
import { watchNetwork } from './diagnostics.js'
import { WebAuthn } from './webauthn.js'

const ignore = () => {}
const allowed = /^https?:\/\//i
// A search can redirect to a regional result page. Never mask an unrelated destination.
function currentQuery({ url, query }) {
  if (!query || !URL.canParse(url)) return
  const result = new URL(url)
  if (
    ['https://www.bing.com', 'https://cn.bing.com', 'https://bing.com'].includes(result.origin) &&
    result.pathname === '/search' &&
    result.searchParams.get('q') === query
  )
    return query
}

export class Activation {
  revision = 0
  queue = Promise.resolve()
  request(tab, commit) {
    const revision = ++this.revision
    this.desired = tab
    const run = async () => {
      if (revision !== this.revision) return
      await tab.ready
      if (revision !== this.revision) return
      await tab.send('Page.bringToFront')
      if (revision === this.revision) commit(tab)
    }
    const result = this.queue.then(run)
    this.queue = result.catch(ignore)
    return result
  }
}
export class Browser {
  tabs = new Map()
  sessions = new Map()
  clients = new Set()
  dialogs = []
  downloads = new Map()
  activation = new Activation()
  media = new Media(this)
  history = []
  bookmarks = []
  constructor(cdp, dir) {
    this.cdp = cdp
    this.dir = dir
    this.webAuthn = new WebAuthn(this)
  }
  broadcast(m) {
    for (const client of this.clients) client.send(JSON.stringify(m))
  }
  state() {
    const { generation, mode, width, height, zoom } = this.media
    return {
      type: 'state',
      tabs: [...this.tabs.values()].map(({ id, title, url, query, loading, back, forward, error, icon }) => ({
        id,
        title,
        url,
        query: currentQuery({ url, query }),
        loading,
        back,
        forward,
        error,
        icon,
      })),
      active: this.active?.id,
      generation,
      mode,
      width,
      height,
      zoom,
      agent: !!this.lease,
      webAuthn: !!this.webAuthn.session,
      dialog: this.dialogs[0]?.view,
      downloads: [...this.downloads.values()].reverse(),
    }
  }
  publish() {
    this.webAuthn.checkPage()
    if (this.starting || this.cdp.closing || !this.tabs.has(this.active?.id)) return
    this.broadcast(this.state())
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => this.save(), 350)
  }
  save(bookmarks = this.bookmarks) {
    const tabs = [...this.tabs.values()]
    const state = {
      urls: tabs.map((t) => t.url),
      queries: tabs.map(currentQuery),
      index: tabs.indexOf(this.active),
      history: this.history,
      bookmarks,
      downloads: [...this.downloads.values()].filter((file) => file.state === 'completed'),
    }
    const path = this.dir + '/session.json'
    writeFileSync(path + '.tmp', JSON.stringify(state), { mode: 0o600 })
    renameSync(path + '.tmp', path)
  }
  updateHistory(items) {
    this.history = items
    this.broadcast({ type: 'history', items })
    this.publish()
  }
  visit(t, url) {
    t.visit = null
    if (!allowed.test(url)) return
    const entry = { url, title: '', time: Date.now() }
    t.visit = entry
    this.updateHistory([entry, ...this.history.filter((item) => item.url !== url)].slice(0, 200))
  }
  async start() {
    this.starting = true
    const cdp = this.cdp
    const on = (name, fn) =>
      cdp.on(name, (m, session) => {
        const tab = this.sessions.get(session)
        if (tab) Promise.resolve(fn(tab, m)).catch(ignore)
      })
    watchNetwork(on)
    cdp.on('Target.targetCreated', ({ targetInfo: t }) => {
      if (t.type !== 'page' || this.tabs.has(t.targetId)) return
      const tab = { id: t.targetId, title: '', url: allowed.test(t.url) ? t.url : '', loading: false }
      tab.send = (method, params) => cdp.send(method, params, tab.session)
      this.tabs.set(tab.id, tab)
      tab.ready = this.attach(tab)
      tab.ready.catch(() => this.remove(tab.id))
      if (!this.starting) this.activate(tab.id).catch(ignore)
    })
    cdp.on('Target.targetDestroyed', ({ targetId }) => this.remove(targetId))
    cdp.on('Target.targetInfoChanged', ({ targetInfo: t }) => {
      const tab = this.tabs.get(t.targetId)
      if (!tab) return
      if (!tab.pageTitle) tab.title = t.title
      if (allowed.test(t.url)) tab.url = t.url
      this.publish()
    })
    on('Page.screencastFrame', (tab, m) => this.media.frame(tab, m))
    on('Page.frameStartedLoading', (t, m) => {
      if (m.frameId === t.id) {
        t.loading = true
        this.publish()
      }
    })
    on('Page.frameStoppedLoading', (t, m) => {
      if (m.frameId === t.id) {
        t.loading = false
        this.sync(t)
        this.publish()
      }
    })
    on('Page.navigatedWithinDocument', (t, { frameId, url }) => {
      if (frameId !== t.id) return
      t.url = url
      this.visit(t, url)
      this.sync(t)
    })
    on('Page.frameNavigated', (t, { frame }) => {
      if (frame.parentId) return
      t.file = null
      t.visit = null
      t.document = frame.loaderId
      t.icon = ''
      t.pageTitle = false
      if (frame.unreachableUrl) {
        t.error ||= '页面加载失败，请检查网络或目标地址'
        t.url = frame.unreachableUrl
      } else if (allowed.test(frame.url)) {
        t.error = ''
        t.url = frame.url
        if (!t.restoring) this.visit(t, frame.url)
      } else if (frame.url === 'about:blank') {
        t.url = ''
      } else {
        t.error = '已阻止访问该协议'
        console.warn(t.error)
        t.send('Page.navigate', { url: 'about:blank' }).catch(ignore)
      }
      t.restoring = false
      if (t === this.active) this.media.restart()
      this.publish()
    })
    on('Fetch.requestPaused', async (t, m) => {
      const { requestId, request } = m
      try {
        await resolveTarget(new URL(request.url))
      } catch (e) {
        if (m.frameId === t.id) {
          t.error = e.status ? e.message : '无法解析目标地址'
          t.deniedStatus = e.status
          t.url = request.url
          t.retry = request.url
          this.publish()
        }
        return t.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      }
      return t.send('Fetch.continueRequest', { requestId })
    })
    on('Page.fileChooserOpened', async (t, m) => {
      if (t !== this.active) return
      try {
        const target = await this.fileTarget(t, m)
        if (target) this.onFile?.({ type: 'file', ...target })
      } catch {
        if (t === this.active) this.onFile?.({ type: 'toast', text: '无法读取文件框，请重新选择' })
      }
    })
    on('Page.javascriptDialogOpening', (t, m) =>
      this.ask(
        t,
        m.type,
        m.message,
        (accept) => t.send('Page.handleJavaScriptDialog', accept),
        m.defaultPrompt,
      ),
    )
    on('Page.javascriptDialogClosed', (t) => {
      this.dialogs = this.dialogs.filter((d) => d.tab !== t || d.view.kind === 'permission')
      this.publish()
    })
    on('Runtime.bindingCalled', (t, m) => this.binding(t, m))
    cdp.on('Browser.downloadWillBegin', ({ guid, suggestedFilename }) => {
      this.downloads.set(guid, {
        guid,
        name: suggestedFilename,
        state: 'inProgress',
        receivedBytes: 0,
        totalBytes: 0,
      })
      this.publish()
    })
    cdp.on('Browser.downloadProgress', ({ guid, state, receivedBytes, totalBytes }) => {
      const file = this.downloads.get(guid)
      if (file) {
        Object.assign(file, { state, receivedBytes, totalBytes })
        this.publish()
      }
    })
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName',
      downloadPath: this.dir + '/downloads',
      eventsEnabled: true,
    })
    await cdp.send('Target.setDiscoverTargets', { discover: true })
    let saved
    try {
      saved = JSON.parse(readFileSync(this.dir + '/session.json', 'utf8'))
    } catch {}
    if (!this.tabs.size) await this.create()
    this.bookmarks = restoreBookmarks(saved?.bookmarks)
    for (const file of saved?.downloads || []) {
      if (
        file.state === 'completed' &&
        /^[0-9a-f-]{36}$/i.test(file.guid) &&
        existsSync(this.dir + '/downloads/' + file.guid)
      )
        this.downloads.set(file.guid, file)
    }
    this.history = (saved?.history || []).map((item) =>
      typeof item === 'string' ? { url: item, title: '', time: 0 } : item,
    )
    if (saved?.urls?.length) {
      this.restored = saved.urls.some(Boolean) || saved.urls.length > 1
      for (let i = 0; i < saved.urls.length; i++) {
        const t = [...this.tabs.values()][i] || (await this.create())
        await t.ready
        if (saved.urls[i]) {
          t.restoring = true
          this.navigate(t, saved.urls[i], saved.queries?.[i]).catch(() => {
            t.restoring = false
          })
        }
      }
    }
    this.starting = false
    await this.activate(([...this.tabs.values()][saved?.index] || this.tabs.values().next().value).id)
  }
  async attach(tab) {
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId: tab.id, flatten: true })
    tab.session = sessionId
    this.sessions.set(sessionId, tab)
    await Promise.all([
      tab.send('Page.enable'),
      tab.send('Network.enable'),
      tab.send('Inspector.enable'),
      tab.send('Runtime.enable'),
      tab.send('Runtime.addBinding', { name: 'tabstreamEvent' }),
      tab.send('Page.setInterceptFileChooserDialog', { enabled: true }),
      tab.send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] }),
      tab.send('Page.addScriptToEvaluateOnNewDocument', {
        source: '(' + pageBridge + ')()',
        runImmediately: true,
      }),
    ])
  }
  async sync(t) {
    try {
      const navigation = t.navigation
      const { currentIndex, entries } = await t.send('Page.getNavigationHistory')
      if (navigation !== t.navigation) return
      t.back = currentIndex > 0
      t.forward = currentIndex < entries.length - 1
      // Identical URLs may be opened as a link or a search in different history entries.
      const entry = entries[currentIndex]
      if (entry && entry.url === t.url) {
        if (entry.id !== t.entryId && t.searches?.has(entry.id)) t.query = t.searches.get(entry.id)
        t.entryId = entry.id
        t.query = currentQuery(t)
        if (t.query) {
          t.searches ??= new Map()
          t.searches.set(entry.id, t.query)
          const ids = new Set(entries.map((item) => item.id))
          for (const id of t.searches.keys()) if (!ids.has(id)) t.searches.delete(id)
        } else t.searches?.delete(entry.id)
      }
      const title = await this.evaluate(t, 'document.title')
      if (title) {
        t.title = title
        t.pageTitle = true
        if (t.visit && this.history.includes(t.visit) && t.visit.title !== title) {
          t.visit.title = title.slice(0, 500)
          this.updateHistory(this.history)
        }
      }
      const icon = await this.evaluate(
        t,
        'document.querySelector(\'link[rel~="icon"]\')?.href || location.origin+"/favicon.ico"',
      )
      if (allowed.test(icon)) t.icon = icon
      this.publish()
    } catch {}
  }
  async create(url) {
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank' })
    const tab = this.tabs.get(targetId)
    if (!tab) throw new Error('新标签已关闭')
    await tab.ready
    if (url) await this.navigate(tab, url)
    return tab
  }
  activate(id) {
    const t = this.tabs.get(id)
    if (!t) throw new Error('标签已关闭')
    return this.activation.request(t, (tab) => {
      if (!this.tabs.has(tab.id)) return
      this.active = tab
      this.media.restart()
      this.publish()
    })
  }
  remove(id) {
    if (this.cdp.closing) return
    const t = this.tabs.get(id)
    if (!t) return
    const index = [...this.tabs.keys()].indexOf(id)
    this.tabs.delete(id)
    this.webAuthn.checkPage()
    this.sessions.delete(t.session)
    this.dialogs = this.dialogs.filter((d) => d.tab !== t)
    if (!this.tabs.size) {
      this.active = null
      this.create().catch(ignore)
      return
    }
    if (t === this.active || t === this.activation.desired) {
      const desired = this.activation.desired
      const next = this.tabs.has(desired?.id)
        ? desired
        : [...this.tabs.values()][Math.min(index, this.tabs.size - 1)]
      this.activate(next.id).catch(ignore)
    } else this.publish()
  }
  async navigate(tab, value, restoredQuery) {
    const seq = (tab.navigation = (tab.navigation || 0) + 1)
    try {
      const { url, query } = parseAddress(value)
      await resolveTarget(new URL(url))
      if (seq !== tab.navigation || !this.tabs.has(tab.id)) return
      tab.retry = ''
      tab.deniedStatus = undefined
      tab.error = ''
      tab.loading = true
      tab.url = url
      tab.query = query || restoredQuery
      this.publish()
      const { errorText } = await tab.send('Page.navigate', { url })
      if (errorText && errorText !== 'net::ERR_ABORTED') {
        if (tab.error && tab.deniedStatus && tab.navigation === seq)
          throw Object.assign(new Error(tab.error), { status: tab.deniedStatus })
        throw new Error('无法打开页面 · ' + errorText)
      }
    } catch (e) {
      if (tab.navigation === seq) {
        tab.loading = false
        tab.error = e.status ? e.message : '导航失败，请检查网址和网络'
        tab.retry = value
        this.publish()
      }
      throw e
    }
  }
  async evaluate(t, expression, contextId) {
    const { result } = await t.send('Runtime.evaluate', { expression, contextId, returnByValue: true })
    return result.value
  }
  ask(tab, kind, message, answer, initial) {
    this.dialogs.push({
      tab,
      view: { id: randomUUID(), kind, message, initial, origin: tab.url.split('/').slice(0, 3).join('/') },
      answer,
    })
    this.publish()
  }
  async binding(t, { payload, executionContextId }) {
    const { cursor, editing, blocked: denied, name, id, title } = JSON.parse(payload)
    if (typeof title === 'string' && title) {
      t.title = title.slice(0, 500)
      t.pageTitle = true
      this.publish()
    }
    if (t === this.active) {
      if (cursor || editing !== undefined) this.broadcast({ type: 'pointer', cursor, editing })
      if (denied) {
        console.warn('拒绝非 HTTP(S) 链接')
        this.broadcast({ type: 'toast', text: '已阻止非 HTTP(S) 链接' })
      }
    }
    const labels = new Map([
      ['notifications', '发送通知'],
      ['geolocation', '访问位置'],
      ['camera', '使用摄像头'],
      ['microphone', '使用麦克风'],
    ])
    if (!labels.has(name) || !Number.isInteger(id) || !t.url) return
    const origin = new URL(t.url).origin
    const source = await this.evaluate(t, 'location.origin', executionContextId)
    if (origin !== source)
      return this.evaluate(t, 'window.tabstreamResult(' + id + ',false)', executionContextId)
    this.ask(t, 'permission', '允许此网站' + labels.get(name) + '？', async ({ accept }) => {
      await this.cdp.send('Browser.setPermission', {
        permission: { name },
        setting: accept ? 'granted' : 'denied',
        origin,
      })
      await this.evaluate(t, 'window.tabstreamResult(' + id + ',' + Boolean(accept) + ')', executionContextId)
    })
  }
  async fileTarget(t, chooser) {
    const file = { id: randomUUID(), multiple: chooser?.mode === 'selectMultiple', accept: '' }
    t.file = file
    let target = { backendNodeId: chooser?.backendNodeId }
    if (!target.backendNodeId) {
      const { root } = await t.send('DOM.getDocument')
      const { nodeId } = await t.send('DOM.querySelector', {
        nodeId: root.nodeId,
        selector: 'input[type=file]:enabled',
      })
      if (!nodeId) throw new Error('请先在远程页面选择文件上传框')
      target = { nodeId }
    }
    const { node } = await t.send('DOM.describeNode', target)
    if (t.file !== file || t !== this.active) return
    file.backendNodeId = node.backendNodeId
    const attrs = node.attributes || []
    for (let i = 0; i < attrs.length; i += 2) {
      if (attrs[i] === 'accept') file.accept = attrs[i + 1]
      if (attrs[i] === 'multiple') file.multiple = true
    }
    return { id: file.id, tab: t.id, accept: file.accept, multiple: file.multiple }
  }
  async upload(t, files, file) {
    if (!file || t.file !== file || !file.backendNodeId || (!file.multiple && files.length > 1))
      throw new Error('文件选择已变化')
    await t.send('DOM.setFileInputFiles', { backendNodeId: file.backendNodeId, files })
    if (t.file === file) t.file = null
  }
  async action(m) {
    if (['addBookmark', 'deleteBookmark', 'addFolder', 'editBookmark', 'moveBookmark'].includes(m.type)) {
      const next = changeBookmarks(this.bookmarks, m, this.tabs.get(m.tab))
      if (next === this.bookmarks) return
      this.save(next)
      this.bookmarks = next
      this.broadcast({ type: 'bookmarks', items: next })
      return
    }
    if (m.type === 'deleteDownload') {
      const file = this.downloads.get(m.guid)
      if (!file) return
      if (file.state === 'inProgress') {
        try {
          await this.cdp.send('Browser.cancelDownload', { guid: file.guid })
        } catch (error) {
          if (file.state === 'inProgress') throw error
        }
      }
      const path = this.dir + '/downloads/' + file.guid
      rmSync(path, { force: true })
      rmSync(path + '.crdownload', { force: true })
      this.downloads.delete(file.guid)
      this.publish()
      return
    }
    if (m.type === 'deleteHistory') {
      this.updateHistory(m.all === true ? [] : this.history.filter((item) => item.url !== m.url))
      this.save()
      return
    }
    if (m.type === 'new') return { id: (await this.create(m.url)).id }
    if (m.type === 'activate') return this.activate(m.id)
    if (m.type === 'close') {
      if (this.tabs.has(m.id)) {
        this.remove(m.id)
        await this.cdp.send('Target.closeTarget', { targetId: m.id })
        await this.activation.queue
      }
      return
    }
    if (m.type === 'answer') {
      const d = this.dialogs[0]
      if (d && d.view.id === m.id) {
        this.dialogs.shift()
        this.publish()
        await d.answer({ accept: !!m.accept, promptText: String(m.value || '') })
      }
      return
    }
    if (m.type === 'navigate' && m.tab) await this.activation.queue
    const t = this.active
    if (!t || !this.tabs.has(t.id) || (m.tab && m.tab !== t.id)) return
    switch (m.type) {
      case 'navigate':
        t.restoring = false
        return this.navigate(t, m.url)
      case 'reload':
        if (t.error) return this.navigate(t, t.retry || t.url, t.retry ? undefined : currentQuery(t))
        return t.send('Page.reload')
      case 'stop':
        return t.send('Page.stopLoading')
      case 'back':
      case 'forward': {
        const { entries, currentIndex } = await t.send('Page.getNavigationHistory')
        const entry = entries[currentIndex + (m.type === 'back' ? -1 : 1)]
        if (entry) return t.send('Page.navigateToHistoryEntry', { entryId: entry.id })
        return
      }
      case 'mouse': {
        const { x, y, modifiers, button, buttons, clickCount, deltaX, deltaY, event } = m
        if (event === 'mouseWheel')
          t.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers }).catch(ignore)
        return t.send('Input.dispatchMouseEvent', {
          type: event,
          x,
          y,
          modifiers,
          button,
          buttons,
          clickCount,
          deltaX,
          deltaY,
        })
      }
      case 'key': {
        const { key, code, modifiers, event, text, keyCode } = m
        return t.send('Input.dispatchKeyEvent', {
          type: event,
          key,
          code,
          modifiers,
          text,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
        })
      }
      case 'text':
        return t.send('Input.insertText', { text: m.text })
      case 'copy':
        return {
          text: await this.evaluate(
            t,
            '(()=>{const a=document.activeElement;return typeof a?.selectionStart==="number"?a.value.slice(a.selectionStart,a.selectionEnd):String(getSelection())})()',
          ),
        }
      case 'find':
        return this.evaluate(
          t,
          '(' +
            findText +
            ')(' +
            JSON.stringify(String(m.query)) +
            ',' +
            Math.sign(Number(m.step) || 0) +
            ')',
        )
      default:
        throw new Error('不支持的命令')
    }
  }
}
