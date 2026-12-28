import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { auth, destination, parseAddress, resolvePublic } from '../server/security.js'
import { Activation } from '../server/browser.js'
import { changeBookmarks, restoreBookmarks } from '../server/bookmarks.js'
import { Media, packet, congested } from '../server/media.js'
import { spawnSync } from 'node:child_process'

test('token exchange, signed cookie, expiration, HTTPS and cross-origin rejection', () => {
  const token = randomBytes(32).toString('hex'),
    valid = auth(token)
  const headers = { host: 'example.org', origin: 'https://example.org', 'x-forwarded-proto': 'https' }
  let cookie
  assert.equal(valid({ url: '/', headers }), false)
  assert.ok(
    valid(
      { url: '/?token=' + token, headers },
      {
        setHeader: (name, v) => {
          assert.equal(name, 'Set-Cookie')
          cookie = v
        },
      },
    ),
  )
  assert.match(cookie, /Max-Age=2592000; HttpOnly; SameSite=Lax; Secure/)
  headers.cookie = cookie.split(';')[0]
  assert.ok(valid({ url: '/ws', headers }))
  assert.equal(valid({ url: '/ws', headers: { ...headers, origin: 'https://elsewhere.test' } }), false)
  assert.equal(valid({ url: '/', headers: { ...headers, cookie: headers.cookie + 'x' } }), false)
  assert.equal(
    valid({ url: '/', headers: { ...headers, cookie: headers.cookie.replace(/\d+/, '1') } }),
    false,
  )
})
test('navigation and SSRF policy', async () => {
  assert.equal(destination('example.org:123/a'), 'https://example.org:123/a')
  const terms = '中文 C++ & 100%'
  const search = parseAddress('  ' + terms + '  ')
  assert.equal(search.query, terms)
  assert.equal(new URL(search.url).searchParams.get('q'), terms)
  assert.equal(parseAddress(search.url).query, undefined)
  assert.equal(parseAddress('example.org/search?q=abc').query, undefined)
  assert.match(destination('中文 测试'), /^https:\/\/www.bing.com\/search/)
  for (const url of [
    'file:///tmp',
    'ftp://example.org',
    'javascript:alert(1)',
    'data:text/html,abc',
    'https://name:secret@example.org',
  ])
    assert.throws(() => destination(url), /阻止/)
  for (const host of [
    'localhost',
    '127.0.0.1',
    '10.0.0.1',
    '192.168.1.1',
    '172.16.0.5',
    '169.254.169.254',
    '[::1]',
    '[::ffff:a00:1]',
    '100.100.100.200',
    '[fd00::1]',
    '0.0.0.0',
    '168.63.129.16',
  ])
    await assert.rejects(resolvePublic(host), /阻止/)
  assert.equal(await resolvePublic('1.1.1.1'), '1.1.1.1')
})
test('only the latest live target may commit after a delayed bringToFront', async () => {
  const activation = new Activation(),
    calls = [],
    commits = []
  const pending = Promise.withResolvers()
  const activate = (i) =>
    activation.request(
      {
        id: i,
        send: () => {
          calls.push(i)
          if (i === 0) return pending.promise
        },
      },
      (tab) => commits.push(tab.id),
    )
  const first = activate(0)
  await new Promise((r) => setImmediate(r))
  const next = Array.from({ length: 10 }, (_, i) => activate(i + 1))
  pending.resolve()
  await Promise.all([first, ...next])
  assert.deepEqual(calls, [0, 10])
  assert.deepEqual(commits, [10])
})
test('legacy bookmarks keep identity, sibling order and valid ancestry across edits and restarts', () => {
  const original = { title: '旧收藏', url: 'https://example.org/', time: 1 }
  let items = restoreBookmarks([original])
  const page = items[0]
  assert.equal(page.parent, '')
  const change = (message) => {
    items = changeBookmarks(items, message, original)
  }
  change({ type: 'addFolder', title: '目录' })
  const folder = items[0].id
  change({ type: 'addFolder', parent: folder, title: '子目录' })
  const child = items[0].id
  change({ type: 'moveBookmark', id: page.id, parent: folder, relativeTo: child })
  assert.deepEqual(
    items.filter((item) => item.parent === folder).map((item) => item.id),
    [page.id, child],
  )
  change({ type: 'moveBookmark', id: page.id, parent: child })
  change({ type: 'addBookmark', url: original.url })
  assert.equal(items.length, 3)
  assert.throws(() => change({ type: 'moveBookmark', id: folder, parent: child }), /下级/)
  assert.throws(() => change({ type: 'moveBookmark', id: child, parent: page.id }), /不存在/)
  assert.throws(
    () => change({ type: 'editBookmark', id: page.id, title: '页面', url: 'file:///tmp' }),
    /网址/,
  )
  change({ type: 'editBookmark', id: page.id, title: '页面', url: 'https://example.org/edited' })
  assert.deepEqual(restoreBookmarks(JSON.parse(JSON.stringify(items))), items)
  assert.equal(items.find((item) => item.id === page.id).url, 'https://example.org/edited')
  assert.throws(() => change({ type: 'deleteBookmark', id: folder }), /确认/)
  change({ type: 'deleteBookmark', id: folder, recursive: true })
  assert.deepEqual(items, [])
})
test('JPEG and AVC packets preserve generation, timestamps, payloads', () => {
  for (const flag of [0, 1, 2, 3]) {
    const payload = randomBytes(400)
    const bytes = packet(420, 123456789.25, payload, flag)
    const view = new DataView(bytes.buffer, bytes.byteOffset)
    assert.equal(view.getUint8(0), flag)
    assert.equal(view.getUint32(1), 420)
    assert.equal(view.getFloat64(5), 123456789.25)
    assert.deepEqual(bytes.subarray(13), payload)
  }
})
test('frame window also limits unacknowledged media behind a forwarding proxy', () => {
  const peer = { bufferedAmount: 0, pendingBytes: 100000, inFlight: [50000, 50000] }
  assert.ok(congested(peer))
  peer.pendingBytes -= peer.inFlight.shift()
  assert.equal(congested(peer), false)
  peer.inFlight.push(1, 1, 1, 1, 1)
  assert.ok(congested(peer))
})
function mediaFixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 })
  const captures = []
  const active = {
    url: 'https://example.org/',
    async send(method, options) {
      if (method === 'Page.startScreencast' || method === 'Page.captureScreenshot') captures.push(options)
      return { data: Buffer.from('fallback').toString('base64') }
    },
  }
  const viewer = () => ({
    config: { ackFrames: true },
    bufferedAmount: 0,
    pendingBytes: 0,
    inFlight: [],
    frames: [],
    send(bytes) {
      this.frames.push(bytes.subarray(13).toString())
    },
  })
  const clients = new Set()
  const media = new Media({ active, clients, publish() {} })
  const frame = (text) => media.frame(active, { data: Buffer.from(text).toString('base64'), metadata: {} })
  return { media, frame, captures, clients, viewer }
}
test('JPEG keeps the capture settings and delivers the latest frame independently per viewer', async (t) => {
  const { media, frame, captures, clients, viewer } = mediaFixture(t)
  const fast = viewer(),
    slow = viewer()
  clients.add(fast).add(slow)
  await media.configure({ mode: 'jpeg', width: 1280, height: 720, quality: 85, zoom: 100 })
  const large = 'x'.repeat(100000)
  frame(large)
  t.mock.timers.tick(40)
  frame('skipped')
  media.received(fast)
  frame('intermediate')
  frame('final')
  t.mock.timers.tick(1000)
  assert.deepEqual(fast.frames, [large, 'skipped', 'final'])
  assert.deepEqual(slow.frames, [large])
  media.received(slow)
  assert.deepEqual(slow.frames, [large, 'final'])
  assert.equal(media.generation, 1)
  assert.deepEqual(captures, [
    { format: 'jpeg', quality: 85, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 },
  ])

  frame('old tab')
  await media.restart()
  t.mock.timers.tick(200)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(captures.at(-1).quality, 85)
  assert.deepEqual(slow.frames, [large, 'final', 'fallback'])
})
test('H.264 keeps capture quality and encodes the final change after congestion clears', async (t) => {
  const { media, frame, captures, clients, viewer } = mediaFixture(t)
  const peer = viewer()
  clients.add(peer)
  peer.pendingBytes = 100000
  peer.inFlight.push(100000)
  const encoded = []
  t.mock.method(media, 'startEncoder', () => {
    media.encoder = {
      write(data, time) {
        encoded.push([data.toString(), time])
        media.encoding = false
      },
      close() {},
    }
  })
  await media.configure({ mode: 'auto', h264: true, width: 1280, height: 720, quality: 76, zoom: 100 })
  frame('scrolling')
  t.mock.timers.tick(800)
  frame('latest')
  t.mock.timers.tick(1000)
  assert.equal(media.generation, 1)
  assert.deepEqual(encoded, [])
  media.received(peer)
  frame('intermediate')
  t.mock.timers.tick(10)
  frame('final')
  t.mock.timers.tick(1000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(encoded, [
    ['latest', 10800],
    ['final', 11810],
  ])
  assert.deepEqual(captures, [
    { format: 'jpeg', quality: 76, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 },
  ])

  peer.bufferedAmount = 300000
  frame('old tab')
  await media.restart()
  peer.bufferedAmount = 0
  t.mock.timers.tick(200)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(captures.at(-1).quality, 76)
  assert.deepEqual(encoded.slice(2), [['fallback', 13010]])
})
test('installer syntax', { skip: process.platform === 'win32' }, () => {
  for (const script of ['scripts/install.sh', 'scripts/uninstall.sh', 'tests/install.sh']) {
    const result = spawnSync('bash', ['-n', script], {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
  }
})
