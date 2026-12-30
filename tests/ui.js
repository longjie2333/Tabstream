import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { defaultSettings, normalizeSettings, publicSettings, sameLaunch } from '../server/settings.js'

const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 },
})
await server.listen()
let browser
try {
  browser = await chromium.launch({ channel: process.env.TEST_BROWSER || 'msedge' })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  let saved = defaultSettings()
  let launched = structuredClone(saved)
  let failLoad = true
  let loads = 0
  let nextSave
  let socket
  let nextRestart
  let restarts = 0
  const submissions = []
  const state = {
    type: 'state',
    active: 'one',
    tabs: [
      {
        id: 'one',
        title: 'Stealth UI 搜索结果',
        url: 'https://www.bing.com/search?q=Stealth%20UI',
        query: 'Stealth UI',
        loading: false,
        back: false,
        forward: false,
      },
    ],
    width: 1280,
    height: 720,
    zoom: 1,
    generation: 1,
    mode: 'jpeg',
    agent: false,
    webAuthn: false,
    downloads: [],
  }
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/health') return route.fulfill({ json: { ok: true } })
    if (path === '/api/diagnostics') return route.fulfill({ json: { events: [] } })
    if (path === '/api/suggest') return route.fulfill({ json: [] })
    if (path === '/api/restart') {
      assert.equal(route.request().method(), 'POST')
      assert.equal(route.request().headers()['x-client'], 'ui-test')
      restarts++
      const response = nextRestart
      nextRestart = undefined
      if (response && (await response) !== 200)
        return route.fulfill({ status: 503, json: { error: '重启失败，请重试' } })
      launched = structuredClone(saved)
    } else if (path !== '/api/egress') return route.fulfill({ status: 404 })
    else if (route.request().method() === 'GET') {
      loads++
      if (failLoad) return route.fulfill({ status: 500, json: { error: '读取失败' } })
    } else {
      const body = route.request().postDataJSON()
      submissions.push(body)
      const response = nextSave
      nextSave = undefined
      if (response && (await response) !== 200)
        return route.fulfill({ status: 400, json: { error: '保存失败，请重试' } })
      body.egress.upstream ??= saved.egress.upstream
      saved = normalizeSettings(body, saved)
    }
    return route.fulfill({
      json: {
        ...publicSettings(saved),
        activeMode: launched.egress.mode,
        restartRequired: !sameLaunch(saved, launched),
        transparent: { available: true, checked: true },
      },
    })
  })
  await page.routeWebSocket('**/ws', (ws) => {
    socket = ws
    ws.onMessage((raw) => {
      const message = JSON.parse(raw)
      if (message.type === 'ping')
        ws.send(JSON.stringify({ type: 'pong', time: message.time, server: Date.now() }))
    })
    ws.send(JSON.stringify({ type: 'hello', client: 'ui-test', owned: true, history: [], bookmarks: [] }))
    ws.send(JSON.stringify(state))
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const field = (name) => page.getByRole('textbox', { name, exact: true })
  const row = (name) =>
    page
      .locator('.egress-body [data-status]')
      .filter({ has: page.locator('label', { hasText: new RegExp('^' + name + '\\*?$') }) })
  const waitStatus = (name, status) =>
    row(name)
      .and(page.locator('[data-status=' + status + ']'))
      .waitFor()
  function holdSave() {
    let finish
    nextSave = new Promise((resolve) => {
      finish = resolve
    })
    return (status = 200) => finish(status)
  }
  async function openSettings() {
    await button('菜单').click()
    await button('出口与身份').click()
  }
  async function checkHeader(name) {
    const dialog = page.getByRole('dialog', { name, exact: true })
    await dialog.waitFor()
    const delta = await dialog.evaluate((element) => {
      const title = element.querySelector('h2').getBoundingClientRect()
      const close = element.querySelector('button[aria-label=关闭]').getBoundingClientRect()
      return title.y + title.height / 2 - close.y - close.height / 2
    })
    assert.ok(Math.abs(delta) < 1, name + ' header alignment')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  }

  const { port } = server.httpServer.address()
  await page.goto('http://127.0.0.1:' + port)
  await button('菜单').waitFor()
  assert.equal(await page.locator('.address input').inputValue(), 'Stealth UI')
  await page.keyboard.press('Control+l')
  assert.equal(await page.locator('.address input').inputValue(), 'Stealth UI')
  await page.keyboard.press('Escape')
  await openSettings()
  await page.getByRole('alert').filter({ hasText: '无法读取出口与身份配置' }).waitFor()
  failLoad = false
  await button('重试').click()
  const viewport = page.getByRole('region', { name: '出口与身份设置', exact: true })
  await viewport.waitFor()
  assert.equal(loads, 2, 'retry reads settings again')
  assert.equal(await viewport.getAttribute('data-scroll-viewport'), '', 'Stealth scroll viewport')
  const backOffset = await button('返回菜单').evaluate((element) => {
    const icon = element.querySelector('svg').getBoundingClientRect()
    const range = document.createRange()
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      if (node.textContent.trim() !== '返回') continue
      range.selectNode(node)
      break
    }
    const text = range.getBoundingClientRect()
    return icon.y + icon.height / 2 - text.y - text.height / 2
  })
  assert.ok(Math.abs(backOffset) < 1, 'back icon and text alignment')

  assert.equal(await page.locator('.restart-label sup').count(), 5)
  assert.equal(
    await page.locator('.egress-body section > header p').count(),
    1,
    'only permission group has descriptive text',
  )
  assert.equal(await row('出口模式').locator('p').count(), 0, 'mode description removed')
  await row('出口模式').getByRole('combobox').click()
  await page.getByRole('option', { name: '透明出口', exact: true }).click()
  await waitStatus('出口模式', 'saved')
  assert.equal(await button('重启浏览器').getAttribute('data-variant'), 'primary')
  assert.equal(saved.egress.mode, 'transparent')

  let finish = holdSave()
  await field('上游代理地址').fill('socks5://proxy-a.example:1080')
  await button('保存代理').click()
  await waitStatus('上游代理', 'saving')
  assert.equal(await button('保存代理').getAttribute('aria-busy'), 'true')
  const before = submissions.length
  await field('上游代理地址').fill('socks5://proxy-b.example:1080')
  await field('上游代理地址').press('Enter')
  assert.equal(submissions.length, before, 'only one save in flight')
  finish()
  await waitStatus('上游代理', 'saved')
  assert.equal(saved.egress.upstream, 'socks5://proxy-a.example:1080')
  assert.equal(
    await field('上游代理地址').inputValue(),
    'socks5://proxy-b.example:1080',
    'new draft survives old response',
  )
  await button('保存代理').click({ trial: true })

  finish = holdSave()
  await button('保存代理').click()
  await waitStatus('上游代理', 'saving')
  finish(400)
  await waitStatus('上游代理', 'error')
  assert.equal(await field('上游代理地址').inputValue(), 'socks5://proxy-b.example:1080')
  finish = holdSave()
  await row('上游代理').getByRole('button', { name: '重试', exact: true }).click()
  await waitStatus('上游代理', 'saving')
  finish()
  await waitStatus('上游代理', 'saved')
  assert.equal(saved.egress.upstream, 'socks5://proxy-b.example:1080')
  assert.equal(await field('上游代理地址').inputValue(), '', 'submitted draft clears after success')
  await field('上游代理地址').fill('clear')
  await field('上游代理地址').fill('')
  await button('保存代理').click()
  await waitStatus('上游代理', 'saved')
  assert.equal(saved.egress.upstream, '', 'explicit empty input clears saved proxy')

  finish = holdSave()
  await field('时区').fill('Asia/Shanghai')
  await button('应用').click()
  await waitStatus('应用时区与语言', 'saving')
  await field('时区').fill('Asia/Tokyo')
  finish()
  await waitStatus('应用时区与语言', 'saved')
  assert.equal(await field('时区').inputValue(), 'Asia/Tokyo')
  assert.equal(saved.identity.timezone, 'Asia/Shanghai')
  await button('应用').click({ trial: true })
  let finishRestart
  nextRestart = new Promise((resolve) => {
    finishRestart = resolve
  })
  await button('重启浏览器').click()
  await page.waitForFunction(
    () => document.querySelector('[aria-label=重启浏览器]').getAttribute('aria-busy') === 'true',
  )
  assert.equal(await button('应用').isDisabled(), true)
  finishRestart(503)
  await button('重试重启').waitFor()
  await button('重试重启').click()
  await page.waitForFunction(
    () => document.querySelector('[aria-label=重启浏览器]').getAttribute('data-variant') === 'ghost',
  )
  assert.equal(restarts, 2)
  assert.equal(await field('时区').inputValue(), 'Asia/Tokyo', 'restart preserves unsubmitted draft')

  for (const [width, height] of [
    [1440, 900],
    [375, 812],
    [320, 568],
  ]) {
    await page.setViewportSize({ width, height })
    await page.waitForFunction(() => {
      const panel = document.querySelector('.egress-panel').getBoundingClientRect()
      return panel.left >= 0 && panel.right <= innerWidth
    })
    const layout = await viewport.evaluate((element) => {
      const panel = element.closest('.egress-panel').getBoundingClientRect()
      const header = element.closest('.egress-panel').querySelector('.egress-head').getBoundingClientRect()
      return {
        width: element.clientWidth,
        content: element.scrollWidth,
        left: panel.left,
        right: panel.right,
        header: header.height,
      }
    })
    assert.ok(
      layout.content <= layout.width + 1,
      'no horizontal overflow at ' + width + ' ' + JSON.stringify(layout),
    )
    assert.ok(layout.left >= 0 && layout.right <= width, 'panel fits viewport at ' + width)
    assert.ok(layout.header >= 40, 'header retains height at ' + width)
    const centers = await page.locator('.egress-head').evaluate((element) =>
      [...element.children].map((child) => {
        const rect = child.getBoundingClientRect()
        return rect.y + rect.height / 2
      }),
    )
    assert.ok(
      Math.max(...centers) - Math.min(...centers) < 1,
      'header controls vertically centered at ' + width,
    )
    for (const permission of ['通知', '位置', '摄像头', '麦克风']) {
      const bounds = await row(permission).boundingBox()
      assert.ok(bounds.height <= 50, permission + ' remains compact at ' + width)
    }
    await page.getByRole('switch', { name: '租约上下文隔离', exact: true }).scrollIntoViewIfNeeded()
    const visible = await page
      .getByRole('switch', { name: '租约上下文隔离', exact: true })
      .evaluate((element) => {
        const bounds = element.getBoundingClientRect()
        const viewport = element.closest('[data-scroll-viewport]').getBoundingClientRect()
        return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom
      })
    assert.equal(visible, true, 'last setting reachable at ' + width)
    if (process.env.TEST_SCREENSHOTS) {
      await mkdir(process.env.TEST_SCREENSHOTS, { recursive: true })
      await viewport.evaluate((element) => {
        element.scrollTop = 0
      })
      await page.screenshot({
        path: join(process.env.TEST_SCREENSHOTS, 'tabstream-settings-' + width + '.png'),
      })
    }
  }
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '菜单')
  await button('菜单').click()
  await button('查找').click()
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '在页面中查找')
  await page.keyboard.press('Escape')
  await button('下载').click()
  await checkHeader('下载')
  await button('收藏夹').click()
  await checkHeader('收藏夹')
  socket.send(JSON.stringify({ type: 'file', id: 'upload-test', tab: 'one', multiple: false, accept: '' }))
  await checkHeader('上传文件')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await button('菜单').click()
  const duration = await page
    .locator('.browser-menu')
    .evaluate((element) => getComputedStyle(element).transitionDuration)
  assert.equal(duration, '0s')
  assert.deepEqual(errors, [])
  console.log(
    'UI checks passed: drafts, save feedback/retry, active mode, scrolling, layout, focus and dialog headers',
  )
} finally {
  await browser?.close()
  await server.close()
}
