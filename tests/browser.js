import { chromium } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { fixture, inspect } from './fixture.js'

const { TEST_HOST: host, TEST_URL: base, TEST_UNIT: unit, TEST_TOKEN_FILE: tokenFile } = process.env
if (
  !base ||
  !host ||
  !unit ||
  !tokenFile ||
  !/^tabstream-check[\w-]*$/.test(unit) ||
  !/^\/[\w./-]+$/.test(tokenFile)
)
  throw Error('需要独立测试实例，参见 README')
const ssh = (command, input) =>
  execFileSync('ssh', ['-o', 'ConnectTimeout=6', '-o', 'ConnectionAttempts=3', host, command], {
    input,
    encoding: 'utf8',
    timeout: 30000,
  }).trim()
const cdpPort = Number(process.env.TEST_CDP_PORT || 9222)
if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) throw Error('CDP 端口无效')
const token = ssh('cat ' + tokenFile)
const headers = { authorization: 'Bearer ' + token }
const check = (ids, expression) =>
  JSON.parse(
    ssh(
      '/opt/tabstream/runtime/bin/node --input-type=module',
      fixture +
        '\n' +
        inspect +
        '\nconsole.log(JSON.stringify(await inspect(' +
        JSON.stringify(ids) +
        ',' +
        JSON.stringify(expression) +
        ',' +
        cdpPort +
        ')))',
    ),
  )
const api = async (path, data) => {
  const res = await fetch(base + '/api/' + path, {
    method: data ? 'POST' : 'GET',
    headers,
    body: JSON.stringify(data),
  })
  assert.equal(res.status, 200, path)
  return res.json()
}
const action = (data) => api('action', data)
async function until(fn, label, ms = 12000) {
  const end = Date.now() + ms
  do {
    if (await fn()) return
    await wait(150)
  } while (Date.now() < end)
  throw new Error('Timed out: ' + label)
}
const tabs = () => api('tabs')
const wsErrors = []
const secure = !!process.env.TEST_WEBCODECS
const browser = await chromium.launch({
  channel: process.env.TEST_BROWSER || 'msedge',
  args: secure ? ['--unsafely-treat-insecure-origin-as-secure=' + base] : [],
})
const context = await browser.newContext({ viewport: { width: 1280, height: 774 } })
const page = await context.newPage()
page.setDefaultTimeout(15000)
page.on('pageerror', (e) => wsErrors.push(e.message))
const btn = (name) => page.getByRole('button', { name, exact: true })
const click = async (name) => btn(name).click()
async function checkHeader(name) {
  const dialog = page.getByRole('dialog', { name, exact: true })
  const offset = await dialog.evaluate((el) => {
    const heading = el.querySelector('h2').getBoundingClientRect()
    const close = el.querySelector('button[aria-label="关闭"]').getBoundingClientRect()
    return heading.y + heading.height / 2 - close.y - close.height / 2
  })
  assert.ok(Math.abs(offset) < 1, name)
}
const menu = async (name) => {
  await click('菜单')
  await page.locator('.browser-menu').getByRole('button', { name, exact: true }).click()
}
const frame = page.getByLabel('远程浏览器', { exact: true })
const address = page.getByLabel('地址栏', { exact: true })
const active = page.locator('[role=tab][data-active]')
const tabTitle = () => active.getAttribute('aria-label')
const tabUrl = () => address.inputValue()
const tabId = () => active.getAttribute('data-id')
const point = (y, x = 65) => frame.click({ position: { x, y } })
const title = async (text) => until(async () => (await tabTitle()).includes(text), text)
const pixel = () => frame.evaluate((c) => Array.from(c.getContext('2d').getImageData(400, 15, 1, 1).data))
const red = async (value) =>
  until(async () => Math.abs((await pixel())[0] - value) < 8, 'frame color ' + value)
try {
  for (const path of ['/', '/api/health', '/api/diagnostics', '/api/tabs', '/api/download/0', '/api/upload'])
    assert.equal((await fetch(base + path)).status, 401)
  const res = await page
    .goto(base + '/?token=' + token, { timeout: 45000, waitUntil: 'domcontentloaded' })
    .catch(() => {
      throw new Error('token navigation failed')
    })
  assert.equal(res.status(), 200)
  assert.equal(page.url(), base + '/')
  assert.equal((await context.cookies()).find((c) => c.name === 'ts').httpOnly, true)
  await active.waitFor()
  await wait(500)
  assert.ok((await page.getByText('会话已恢复').count()) <= 1)
  assert.equal((await page.goto(base)).status(), 200)
  await active.waitFor()
  assert.equal(await page.locator('[role=alert]').count(), 0)
  await wait(350)
  console.log('auth, cookie, redirect, initial state OK')
  const icons = await page
    .locator('.toolbar button:visible:not(.close, .status)')
    .evaluateAll((nodes) =>
      nodes.map((n) => [n.ariaLabel, n.querySelector('svg')?.getBoundingClientRect().y]),
    )
  assert.equal(icons.at(-1)[0], '菜单')
  assert.ok(icons.every(([, y]) => y === icons[0][1]))
  assert.ok((await page.locator('.toolbar').boundingBox()).height <= 44)
  assert.equal((await active.boundingBox()).height, 30)
  await page.mouse.move(200, 300)
  assert.deepEqual(
    icons.slice(-3).map(([name]) => name),
    ['下载', '收藏夹', '菜单'],
  )
  await btn('下载').hover()
  await page.getByText('下载', { exact: true }).waitFor()
  const menuButton = await btn('菜单').boundingBox()
  await btn('菜单').click({ delay: 120 })
  const menuPanel = page.locator('.browser-menu')
  await menuPanel.waitFor()
  const anchorEdges = await menuPanel.evaluate(async (panel) => {
    const edges = []
    for (let i = 0; i < 14; i++) {
      await new Promise(requestAnimationFrame)
      edges.push(panel.parentElement.getBoundingClientRect().right)
    }
    return edges
  })
  assert.ok(anchorEdges.every((x) => Math.abs(x - menuButton.x - menuButton.width) < 1))
  assert.deepEqual(await page.locator('.menu-action').evaluateAll((nodes) => nodes.map((n) => n.ariaLabel)), [
    '查找',
    '关闭标签页',
    '新建标签页',
    '进入全屏',
    '历史记录',
    '访问诊断',
    '出口与身份',
  ])
  await click('提高画质')
  await btn('画质 85%').waitFor()
  await click('重置画质')
  await btn('画质 76%').waitFor()
  await page.getByRole('radio', { name: 'JPEG' }).click()
  await wait(350)
  assert.equal(await page.getByText('已切换至JPEG模式').count(), 1)
  await click('性能统计')
  await page.getByTestId('metrics').waitFor()
  assert.ok((await page.getByTestId('metrics').boundingBox()).height <= 185)
  await page.getByRole('radio', { name: 'JPEG' }).waitFor({ state: 'hidden' })
  await page.keyboard.press('Escape')
  await page.getByTestId('metrics').waitFor({ state: 'hidden' })
  console.log('toolbar, tooltip, mutually exclusive panels, toast OK')
  headers['x-lease'] = (await api('lease', {})).lease
  await btn('接管').waitFor()
  const initial = await tabs()
  for (const t of initial.tabs.slice(1)) await action({ type: 'close', id: t.id })
  const id = initial.tabs[0].id
  await click('接管')
  await btn('接管').waitFor({ state: 'hidden' })
  await until(async () => (await page.getByRole('tab').count()) === 1, 'one tab')
  await menu('访问诊断')
  await page.getByText(/Chrome.*Xvfb/).waitFor()
  await click('刷新诊断')
  await page.keyboard.press('Escape')
  await btn('刷新诊断').waitFor({ state: 'hidden' })
  await page.locator('.tab-region').dblclick({ position: { x: 810, y: 15 } })
  await active.locator('input:read-write').waitFor()
  assert.equal(await page.getByRole('tab').count(), 2)
  assert.equal(await address.evaluate((input) => document.activeElement === input), true)
  assert.equal(await address.inputValue(), '')
  const terms = 'Tabstream 中文 C++ & 100%'
  await address.fill(terms)
  await address.press('Enter')
  await until(
    async () => (await tabUrl()) === terms && (await address.evaluate((el) => el.readOnly)),
    'search terms',
  )
  await active.click()
  assert.equal(await tabUrl(), terms)
  await address.fill('discard')
  await address.press('Escape')
  await page.keyboard.press('Control+l')
  assert.equal(await tabUrl(), terms)
  const direct = 'https://example.org/search?q=' + encodeURIComponent(terms)
  await address.fill(direct)
  await address.press('Enter')
  await until(async () => (await tabUrl()) === direct, 'direct search link')
  await active.click()
  assert.equal(await tabUrl(), direct)
  await address.fill('example.org/?from=editor')
  await address.press('Enter')
  await until(async () => (await tabUrl()) === 'https://example.org/?from=editor', 'navigate')
  await active.getByLabel('连接安全').waitFor()
  assert.ok(await address.evaluate((input) => input.readOnly))
  const inactive = page.locator('[role=tab]:not([data-active])')
  assert.ok((await active.boundingBox()).width > (await inactive.first().boundingBox()).width)
  assert.equal(await inactive.locator('.tab-title').count(), 1)
  const field = await address.elementHandle()
  await active.click()
  assert.ok(
    await field.evaluate((input) => input.isConnected && !input.readOnly && input === document.activeElement),
  )
  await address.fill('discard')
  await page.locator('.toolbar').click({ position: { x: 2, y: 2 } })
  assert.ok(await field.evaluate((input) => input.isConnected && input.readOnly))
  assert.equal(await tabUrl(), 'https://example.org/?from=editor')
  await page.keyboard.press('Control+l')
  await address.fill('https://example.org/?' + 'long'.repeat(60))
  await address.press('End')
  assert.ok(await address.evaluate((input) => input.scrollLeft > 0))
  await address.fill('example.org')
  await address.press('ArrowUp')
  const choices = page.locator('.tab-suggest [role=option]')
  assert.equal(await choices.last().getAttribute('aria-selected'), 'true')
  await address.press('Escape')
  await click('收藏夹')
  const bookmarks = page.locator('.bookmark-row')
  const searchBookmarks = page.getByLabel('搜索收藏夹')
  await searchBookmarks.waitFor()
  if (await btn('取消收藏').count()) await click('取消收藏')
  const testFolder = bookmarks.filter({ hasText: '回归目录' })
  if (await testFolder.count()) {
    await testFolder.getByLabel('删除文件夹').click()
    await until(async () => !(await testFolder.count()) || (await btn('确认删除').count()), 'folder deletion')
    if (await btn('确认删除').count()) await click('确认删除')
  }
  await click('收藏此页')
  await click('取消收藏')
  await click('收藏此页')
  await btn('取消收藏').waitFor()
  await searchBookmarks.fill('from=editor')
  assert.equal(await bookmarks.count(), 1)
  assert.ok(!(await bookmarks.innerText()).includes('from=editor'))
  await click('删除收藏')
  await page.getByText('没有匹配的收藏').waitFor()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+d')
  await btn('取消收藏').waitFor()
  await click('编辑收藏')
  const bookmarkName = page.getByLabel('名称', { exact: true })
  await bookmarkName.fill('回归页面')
  await page.getByLabel('网址', { exact: true }).fill('https://example.org/?saved=1&from=editor')
  await click('保存')
  await btn('回归页面').waitFor()
  await btn('收藏此页').waitFor()
  const createFolder = async (name) => {
    await click('新建文件夹')
    await bookmarkName.fill(name)
    await click('保存')
    await btn(name).waitFor()
  }
  await createFolder('回归目录')
  await btn('回归页面').dragTo(btn('回归目录'), { targetPosition: { x: 25, y: 3 } })
  await until(async () => (await bookmarks.first().innerText()) === '回归页面', 'drag reorder')
  await btn('回归页面').dragTo(btn('回归目录'))
  await btn('回归页面').waitFor({ state: 'hidden' })
  await click('回归目录')
  await createFolder('子目录')
  await click('编辑文件夹')
  await bookmarkName.fill('已重命名')
  await click('保存')
  await btn('已重命名').waitFor()
  await click('编辑收藏')
  await click('所在文件夹')
  await page.locator('.folder-choice').filter({ hasText: '已重命名' }).click()
  await click('保存')
  await btn('回归页面').waitFor({ state: 'hidden' })
  await searchBookmarks.fill('from=editor')
  await btn('回归页面').waitFor()
  await page.keyboard.press('Escape')
  await active.locator('.close').click()
  await until(async () => (await tabId()) === id, 'return to first tab')
  console.log('blank double-click, inline navigation, in-place editing, bookmarks, blur, Ctrl+L, Escape OK')
  headers['x-lease'] = (await api('lease', {})).lease
  await btn('接管').waitFor()
  const denied = await fetch(base + '/api/action', {
    method: 'POST',
    headers,
    body: JSON.stringify({ type: 'navigate', url: 'http://169.254.169.254/' }),
  })
  assert.equal(denied.status, 403)
  const diagnostics = await api('diagnostics')
  assert.ok(diagnostics.events.some((event) => event.kind === '拒绝' && event.origin === 'http://169.254.169.254'))
  await action({ type: 'navigate', url: 'https://example.org/?test=1' })
  const ids = [id]
  for (let i = 2; i <= 10; i++)
    ids.push((await action({ type: 'new', url: 'https://example.org/?test=' + i })).id)
  await until(
    async () => {
      const { tabs } = await api('tabs')
      return tabs.length === 10 && tabs.every((t) => !t.loading && t.url && !t.error)
    },
    'load all tabs',
    30000,
  )
  assert.equal(check(ids)[0], 'Test 1')
  await click('接管')
  await btn('接管').waitFor({ state: 'hidden' })
  assert.equal(
    (await fetch(base + '/api/action', { method: 'POST', headers, body: JSON.stringify({ type: 'new' }) }))
      .status,
    409,
  )
  await title('Test 10')
  await red(200)
  const strip = page.locator('.tab-region [data-scroll-viewport]')
  const bounds = await strip.boundingBox()
  const position = () => strip.evaluate((el) => el.scrollLeft)
  await page.mouse.move(bounds.x + 3, bounds.y + 15)
  await until(async () => (await position()) === 0, 'scroll to left edge')
  await page.mouse.move(bounds.x + bounds.width - 3, bounds.y + 15)
  await until(async () => (await position()) > 40, 'scroll to right edge')
  await page.mouse.move(220, 300)
  const stopped = await position()
  await wait(150)
  assert.equal(await position(), stopped)
  await page.locator('[data-id="' + id + '"]').click()
  await title('Test 1')
  assert.ok(await address.evaluate((input) => input.readOnly))
  await page.locator('[data-id="' + ids[9] + '"]').click()
  await title('Test 10')
  await red(200)
  const burst = (close) =>
    page.evaluate((close) => {
      const nodes = [...document.querySelectorAll('[role=tab]')]
      for (const i of [1, 2, 3, 4, 5, 6, 7, 8, 9, 0]) nodes[i].click()
      if (close) nodes[0].querySelector('.close').click()
    }, close)
  await burst(false)
  await wait(10000)
  assert.equal(await tabId(), id)
  assert.ok((await tabUrl()).endsWith('test=1'))
  await red(20)
  await burst(true)
  await until(async () => (await tabId()) === ids[1], 'close while activating')
  await red(40)
  console.log('lease, SSRF, 10-tab race +10s, close during switch, color OK')
  await menu('历史记录')
  const history = page.locator('.history-entry')
  await history.first().waitFor()
  const viewport = page.locator('.history-dialog [data-scroll-viewport]')
  await viewport.hover()
  await page.mouse.wheel(0, 350)
  await until(() => viewport.evaluate((el) => el.scrollTop > 0), 'history scroll')
  const search = page.getByLabel('搜索历史记录', { exact: true })
  await search.fill('test=10')
  assert.equal(await history.count(), 1)
  await click('删除记录')
  await page.getByText('没有匹配的记录').waitFor()
  await click('清空')
  await click('确认清空')
  await page.getByText('暂无历史记录').waitFor()
  await page.keyboard.press('Escape')
  await menu('查找')
  await page.getByLabel('在页面中查找', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  console.log('history scroll, delete, clear, menu find OK')
  const current = ids[1]
  await point(20)
  const local = await context.newCDPSession(page)
  await local.send('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 })
  await page.locator('.ime.preview').waitFor()
  await local.send('Input.insertText', { text: '中文输入' })
  await title('中文输入')
  await page.evaluate(() => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', '粘贴')
    document.activeElement.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    )
  })
  await title('中文输入粘贴')
  assert.deepEqual(check([current], 'document.querySelector("input").value'), ['中文输入粘贴'])
  await point(62)
  const fileInput = page.locator('[data-slot=dropzone] input[type=file]')
  await fileInput.waitFor({ state: 'attached' })
  await checkHeader('上传文件')
  assert.deepEqual(await fileInput.evaluate((el) => [el.multiple, el.accept]), [false, ''])
  const chooser = page.waitForEvent('filechooser')
  await click('选择文件上传')
  await (
    await chooser
  ).setFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('uploaded') })
  await title('uploaded')
  await page.locator('.area').evaluate((el) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File(['dropped'], 'drop.txt', { type: 'text/plain' }))
    el.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }))
  })
  await title('dropped')
  check(
    [current],
    'Object.assign(document.querySelector("#file"), {multiple:true,accept:".txt,image/*",onchange:e=>document.title=Array.from(e.target.files,f=>f.name).join(",")});true',
  )
  await point(62)
  await fileInput.waitFor({ state: 'attached' })
  assert.deepEqual(await fileInput.evaluate((el) => [el.multiple, el.accept]), [true, '.txt,image/*'])
  await fileInput.setInputFiles({ name: 'no.pdf', mimeType: 'application/pdf', buffer: Buffer.from('bad') })
  await page
    .getByText(/类型不支持/)
    .first()
    .waitFor()
  const throughput = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 512 * 1024 }
  await local.send('Network.emulateNetworkConditions', throughput)
  await fileInput.setInputFiles([
    { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.alloc(1024 * 1024) },
    { name: 'b.png', mimeType: 'image/png', buffer: Buffer.from('image') },
  ])
  const bars = page.getByRole('progressbar')
  await until(async () => {
    const values = await bars.evaluateAll((nodes) =>
      nodes.map((el) => Number(el.getAttribute('aria-valuenow'))),
    )
    return values.length === 2 && values[0] > 0 && values[0] < 100 && values[1] === 0
  }, 'per-file upload progress')
  await title('a.txt,b.png')
  await local.send('Network.emulateNetworkConditions', { ...throughput, uploadThroughput: -1 })
  await point(108)
  await click('下载')
  await checkHeader('下载')
  assert.equal(await page.locator('[data-slot=dropzone]').count(), 0)
  const link = page.locator('a[download]').first()
  await link.waitFor()
  const download = page.waitForEvent('download', { timeout: 20000 })
  await link.click()
  const stream = await (await download).createReadStream()
  let text = ''
  for await (const b of stream) text += b.toString()
  assert.equal(text, 'downloaded')
  const href = await link.getAttribute('href')
  await btn('删除下载').first().click()
  await page.locator('a[href="' + href + '"]').waitFor({ state: 'hidden' })
  assert.equal((await fetch(base + href, { headers })).status, 404)
  await page.keyboard.press('Escape')
  const existing = new Set((await tabs()).downloads.map((f) => f.guid))
  await point(108)
  const newDownload = async () =>
    (await tabs()).downloads.find((f) => !existing.has(f.guid) && f.state === 'completed')
  await until(newDownload, 'second download')
  const savedDownload = (await newDownload()).guid
  console.log('IME, paste, upload, download OK')
  await page.keyboard.press('Control+f')
  await page.getByLabel('在页面中查找', { exact: true }).fill('needle')
  await page.getByText('1/6', { exact: true }).waitFor()
  await click('下一个')
  await page.getByText('2/6', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await frame.click({ button: 'right' })
  await page.getByRole('menu').waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('menu').waitFor({ state: 'hidden' })
  await point(247)
  await page.getByText('first', { exact: true }).waitFor()
  await click('确定')
  await page.getByText('second', { exact: true }).waitFor()
  await page.locator('[role=dialog] input').fill('confirmed')
  await click('确定')
  await title('confirmed')
  // 站点权限由「菜单 → 出口与身份」在浏览器层设置（Browser.setPermission），不再弹窗或改写页面 API。
  await menu('出口与身份')
  await page.locator('.egress-panel .egress-body').waitFor()
  for (const [value, expected] of [
    ['allow', 'granted'],
    ['deny', 'denied'],
  ]) {
    await page.getByRole('combobox', { name: '通知', exact: true }).click()
    await page.getByRole('option', { name: value === 'allow' ? '允许' : '拒绝', exact: true }).click()
    await until(
      async () => {
        const res = await fetch(base + '/api/egress', { headers })
        return (await res.json()).identity.permissions.notifications === value
      },
      'permission ' + value,
    )
    check([current], 'Notification.requestPermission().then(value=>document.title=value);true')
    await title(expected)
  }
  await click('返回菜单')
  await page.keyboard.press('Escape')
  await page.locator('.browser-menu').waitFor({ state: 'hidden' })
  await point(155)
  await until(async () => (await tabs()).tabs.length === 10, 'popup')
  await until(async () => (await tabUrl()).endsWith('popup'), 'popup URL')
  await active.locator('.close').click()
  await page.locator('[data-id="' + current + '"]').click()
  await red(40)
  console.log('find, context menu, queued JS dialogs and popup OK')

  if (secure) {
    await click('菜单')
    await page.getByRole('radio', { name: 'H.264' }).click()
    await page.keyboard.press('Escape')
    await until(async () => {
      const s = await tabs()
      return s.mode === 'h264' && String(s.generation) === (await frame.getAttribute('data-stream'))
    }, 'AVC decode')
  }
  const record = async (label) => {
    await click('性能统计')
    const panel = page.getByTestId('metrics')
    await panel.waitFor()
    const info = (await panel.innerText()).replace(/\s+/g, ' ')
    console.log(label, info)
    if (label === 'scroll') assert.match(info, /[1-9]\d*(?:\.\d+)? fps/)
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'hidden' })
  }
  await wait(2700)
  await record('idle')
  for (const predict of [true, false]) {
    if (!predict) {
      await click('菜单')
      await page.getByRole('switch').click()
      await page.keyboard.press('Escape')
    }
    await page.mouse.move(480, 380)
    for (let i = 0; i < 100; i++) await page.mouse.wheel(0, 34)
    await title('scroll ')
    await record('scroll')
    await page.mouse.move(480, 380)
    await page.mouse.wheel(0, 50000)
    await until(async () => Number((await tabTitle()).split(' ')[1]) > 5000, 'reach bottom', 3500)
    const end = (await tabTitle()).trim()
    assert.ok(Number(end.split(' ')[1]) > 5000)
    await page.mouse.wheel(0, 400)
    await wait(460)
    assert.equal((await tabTitle()).trim(), end)
    assert.equal(await page.evaluate(() => scrollY), 0)
    assert.equal(await frame.evaluate((c) => c.style.transform), '')
    await page.mouse.wheel(0, -50000)
    await wait(750)
    await title('scroll 0')
  }
  await point(200)
  await until(async () => (await tabUrl()).endsWith('link'), 'link')
  await until(async () => (await pixel())[0] > 200, 'link screen')
  await context.setOffline(true)
  await page.getByText('连接已中断，正在重新连接').waitFor()
  await context.setOffline(false)
  await page.getByText('连接已恢复').waitFor()
  await until(
    async () => String((await tabs()).generation) === (await frame.getAttribute('data-stream')),
    'reconnected frame',
  )
  console.log('reconnected after offline OK')
  const before = await api('health')
  ssh('systemctl restart ' + unit)
  await until(
    async () => {
      try {
        return (await api('health')).pid !== before.pid
      } catch {
        return false
      }
    },
    'new PID',
    25000,
  )
  await until(
    async () => {
      const s = await tabs()
      return (
        s.tabs.length === 9 &&
        s.tabs.some((t) => t.url.endsWith('link') && !t.loading) &&
        String(s.generation) === (await frame.getAttribute('data-stream'))
      )
    },
    'restoration',
    30000,
  )
  const after = await tabs()
  assert.equal(check([after.active], "document.cookie.includes('tabstream_test=logged_in')")[0], true)
  await until(async () => (await tabId()) === after.active, 'restored active tab')
  await click('下载')
  const savedLink = '/api/download/' + savedDownload
  const rowLink = page.locator('a[href="' + savedLink + '"]')
  await rowLink.waitFor()
  assert.equal(await (await fetch(base + savedLink, { headers })).text(), 'downloaded')
  await page
    .locator('.history-entry')
    .filter({ has: rowLink })
    .getByRole('button', { name: '删除下载' })
    .click()
  await rowLink.waitFor({ state: 'hidden' })
  await page.keyboard.press('Escape')
  assert.equal(wsErrors.length, 0, wsErrors.join(','))
  await menu('历史记录')
  await history.first().waitFor()
  assert.equal(await history.filter({ hasText: 'test=10' }).count(), 0)
  await page.keyboard.press('Escape')
  await click('收藏夹')
  await click('回归目录')
  await click('已重命名')
  await click('回归页面')
  await until(
    async () => (await tabUrl()).endsWith('saved=1&from=editor'),
    'bookmark navigation after restart',
  )
  await click('收藏夹')
  await click('删除文件夹')
  await click('确认删除')
  await page.getByText('暂无收藏').waitFor()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 375, height: 730 })
  await wait(500)
  const row = await page.locator('.tab-region').boundingBox()
  const mobileTab = await active.boundingBox()
  assert.ok(mobileTab.x >= row.x - 1 && mobileTab.x + mobileTab.width <= row.x + row.width + 1)
  await active.click()
  const top = (await address.boundingBox()).y
  await address.fill('example.org')
  await page.locator('.suggest').waitFor()
  assert.equal((await address.boundingBox()).y, top)
  await page.keyboard.press('Escape')
  await click('菜单')
  await btn('提高画质').waitFor()
  await page.keyboard.press('Escape')
  console.log('scroll prediction, link, reconnect, tabs, profile, history persistence, narrow viewport OK')
} catch (e) {
  console.error((await page.locator('body').innerText()).slice(0, 450), wsErrors)
  throw e
} finally {
  await browser.close()
}
