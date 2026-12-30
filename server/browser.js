import { existsSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { Media } from './media.js'
import { changeBookmarks, restoreBookmarks } from './bookmarks.js'
import { findText } from './page.js'
import { parseAddress } from './security.js'
import { resolveTarget } from './policy.js'
import { watchNetwork, record } from './diagnostics.js'
import { WebAuthn } from './webauthn.js'
import { PERMISSIONS } from './settings.js'

const ZOOM_WORKER = '/tabstream-zoom.js'
const IGNORE = () => {}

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
  constructor(cdp, dir, settings) {
    this.cdp = cdp
    this.dir = dir
    this.settings = settings
    this.webAuthn = new WebAuthn(this)
    this.zoom = null
    this.zoomSession = null
    cdp.on('Target.targetCreated', ({ targetInfo }) => {
      if (targetInfo.type === 'service_worker' && targetInfo.url.endsWith(ZOOM_WORKER)) this.connectZoom(targetInfo.targetId)
    })
    cdp.on('Target.detachedFromTarget', ({ sessionId }) => {
      if (sessionId === this.zoomSession) {
        this.zoomSession = null
        this.zoom = null
      }
    })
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
      t.world = null
      t.worldDocument = null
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
      this.dialogs = this.dialogs.filter((d) => d.tab !== t)
      this.publish()
    })
    // 页面里没有任何注入脚本：非 HTTP(S) 链接只提示，不导航（浏览器对 mailto:/javascript:/data: 的默认行为本身有限）。
    const nonHttp = (url) => typeof url === 'string' && url && !allowed.test(url) && !url.startsWith('about:') && !url.startsWith('chrome')
    on('Page.frameRequestedNavigation', (t, m) => {
      if (m.frameId !== t.id || !nonHttp(m.url)) return
      console.warn('拒绝非 HTTP(S) 链接', m.url)
      this.toast(t, '已阻止非 HTTP(S) 链接')
    })
    // 有些协议（如 javascript:、被 beforeunload 取消的导航）只发 ScheduledNavigation。
    on('Page.frameScheduledNavigation', (t, m) => {
      if (m.frameId !== t.id || m.reason !== 'anchorClick' || !/^(javascript|data|file|vbscript|blob):/i.test(m.url || '')) return
      console.warn('拒绝非 HTTP(S) 链接', m.url)
      this.toast(t, '已阻止非 HTTP(S) 链接')
    })
    cdp.on('Target.targetCrashed', ({ targetId }) => {
      const tab = this.tabs.get(targetId)
      if (tab) {
        tab.error = '标签页已崩溃'
        record('浏览器', URL.parse(tab.url)?.origin, '标签页崩溃')
        this.publish()
      }
    })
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
    await this.applyPermissions()
    // 动态修改的 document.title 不会触发 targetInfoChanged；轻量轮询标题，保证标签页标题及时更新。
    this.titleTimer = setInterval(() => this.pollTitles(), 800)
    this.titleTimer.unref?.()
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
    // 只开启对页面主世界不可见的域：不调用 Runtime.enable、不 addBinding、不注入脚本、不拦截 Fetch、
    // 不启用 Inspector。页面求值一律在隔离世界（Page.createIsolatedWorld）里进行。
    await Promise.all([
      tab.send('Page.enable'),
      tab.send('Network.enable'),
      tab.send('Page.setInterceptFileChooserDialog', { enabled: true }),
    ])
  }
  // 从解析后的页面初始化权限策略：Browser.setPermission 不带 origin 即全局默认，原生 API 不会被改写。
  async applyPermissions() {
    const permissions = this.settings?.identity?.permissions || {}
    for (const name of PERMISSIONS) {
      const setting = permissions[name] === 'allow' ? 'granted' : 'denied'
      await this.cdp
        .send('Browser.setPermission', { permission: { name }, setting })
        .catch((error) => record('权限', '', name + ' · ' + error.message))
    }
  }
  async connectZoom(targetId) {
    try {
      const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true })
      this.zoomSession = sessionId
      await this.cdp.send('Runtime.evaluate', { expression: 'globalThis.tabstreamZoom', returnByValue: true }, sessionId)
      this.zoom = (factor) =>
        this.cdp
          .send('Runtime.evaluate', { expression: 'tabstreamZoom(' + Number(factor) + ')', awaitPromise: true, returnByValue: true }, sessionId)
          .then(() => true, () => false)
      // 重启后新开的标签页可能继承了按站点的旧缩放：统一重置到当前缩放级别。
      if (this.media?.zoom) await this.zoom(this.media.zoom)
    } catch (error) {
      if (!this.closing) record('缩放', '', '缩放扩展不可用')
    }
  }
  // 不经过 Emulation：用 Chrome 自己的窗口与 page zoom 得到真实视口。
  async prepareViewport(tab, width, height, zoom) {
    const factor = Math.min(2, Math.max(0.5, Number(zoom) || 1))
    if (this.zoom) await this.zoom(factor)
    const { windowId, bounds } = await this.cdp.send('Browser.getWindowForTarget', { targetId: tab.id })
    let inner = await this.viewport(tab)
    if (!inner) return
    const wantW = Math.round(width / factor) + (bounds.width - inner.width)
    const wantH = Math.round(height / factor) + (bounds.height - inner.height)
    if (Math.abs(wantW - bounds.width) > 1 || Math.abs(wantH - bounds.height) > 1) {
      // 位置偏移到 (80, 60) 这类非原点坐标，避免看起来像贴在 (0,0) 的虚拟窗口。
      await this.cdp.send('Browser.setWindowBounds', {
        windowId,
        bounds: { left: 80, top: 60, width: Math.max(220, wantW), height: Math.max(160, wantH) },
      })
      inner = (await this.viewport(tab)) || inner
    }
    // 屏幕装不下时窗口管理器/平台会限制尺寸：以实际视口为准，画面里不出现拉伸或黑边。
    tab.media = { innerWidth: inner.width, innerHeight: inner.height, zoom: factor }
  }
  async viewport(tab) {
    const value = await this.evaluate(
      tab,
      'JSON.stringify([innerWidth, innerHeight, outerWidth, outerHeight, devicePixelRatio])',
    ).catch(() => null)
    try {
      const [width, height, outerWidth, outerHeight, dpr] = JSON.parse(value)
      return { width, height, outerWidth, outerHeight, dpr }
    } catch {
      return null
    }
  }
  // 隔离世界求值：页面脚本看不到、也改不了这个世界的全局对象；不会触发 Runtime.enable。
  // 每次顶层文档导航（frameNavigated）都会把缓存置空：上下文 ID 在跨文档导航后失效。
  async world(tab) {
    if (tab.world) return tab.world
    const { frameTree } = await tab.send('Page.getFrameTree')
    const pending = (async () => {
      const { executionContextId } = await tab.send('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id,
        worldName: 'tabstream',
        grantUniveralAccess: false,
      })
      return executionContextId
    })()
    tab.worldPromise = pending
    try {
      const id = await pending
      if (tab.worldPromise === pending) tab.world = id
      return id
    } finally {
      if (tab.worldPromise === pending) tab.worldPromise = null
    }
  }
  async evaluate(t, expression, contextId) {
    // 未指定上下文时在隔离世界执行；诊断等需要页面真实全局的调用传 null 走主世界（不带 contextId）。
    const run = (id) =>
      t.send('Runtime.evaluate', {
        expression,
        ...(id == null ? {} : { contextId: id }),
        returnByValue: true,
        awaitPromise: true,
        silent: true,
      })
    try {
      let id = contextId
      if (id === undefined && typeof t.send === 'function' && t.id) id = await this.world(t)
      const { result, exceptionDetails } = await run(id)
      if (exceptionDetails && !result?.value) throw new Error(exceptionDetails.text || '页面求值失败')
      return result?.value
    } catch (error) {
      if (contextId === undefined && /context/i.test(error?.message || '')) {
        // 上下文在导航后已失效：重建一次隔离世界再试。
        t.world = null
        t.worldPromise = null
        const id = await this.world(t)
        const { result, exceptionDetails } = await run(id)
        if (exceptionDetails && !result?.value) throw new Error(exceptionDetails.text || '页面求值失败')
        return result?.value
      }
      throw error
    }
  }
  // 页面诊断用：在主世界求值少量只读状态。
  async inspect(t, expression) {
    return this.evaluate(t, expression, null)
  }
  toast(tab, text) {
    if (tab !== this.active || this.lease) return
    this.broadcast({ type: 'toast', text })
  }
  async pollTitles() {
    if (this.starting || this.cdp.closing || this.titleBusy) return
    this.titleBusy = true
    try {
      await Promise.all(
        [...this.tabs.values()]
          .filter((t) => t.document && !t.loading)
          .map(async (t) => {
            const title = await this.evaluate(t, 'document.title').catch(() => null)
            if (typeof title === 'string' && title && title !== t.title) {
              t.title = title.slice(0, 500)
              t.pageTitle = true
              if (t.visit && this.history.includes(t.visit) && t.visit.title !== title) {
                t.visit.title = title.slice(0, 500)
                this.updateHistory(this.history)
              }
              this.publish()
            }
          }),
      )
    } finally {
      this.titleBusy = false
    }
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
  ask(tab, kind, message, answer, initial) {
    this.dialogs.push({
      tab,
      view: { id: randomUUID(), kind, message, initial, origin: tab.url.split('/').slice(0, 3).join('/') },
      answer,
    })
    this.publish()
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
          t.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers, pointerType: 'mouse' }).catch(ignore)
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
          pointerType: 'mouse',
          ...(event === 'mouseWheel' ? { force: 0, tangentialPressure: 0 } : {}),
        })
      }
      case 'key': {
        const { key, code, modifiers, event, text, keyCode } = m
        // 可打印字符：在 keyDown 中带 text 会让 Chrome 自行生成 keypress/input（与真实键盘一致）。
        const printable = event === 'keyDown' && typeof text === 'string' && text.length === 1 && !modifiers
        return t.send('Input.dispatchKeyEvent', {
          type: event,
          key,
          code,
          modifiers,
          ...(text !== undefined && text !== null ? { text } : {}),
          ...(printable && key !== '\r' ? { unmodifiedText: text } : {}),
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
          ...(event === 'keyDown' && keyCode === 229 ? { isKeypad: false } : {}),
        })
      }
      case 'text':
        // 粘贴/输入法上屏等没有逐键事件的文本。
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
