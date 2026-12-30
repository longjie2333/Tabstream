import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'

const base = process.env.TEST_URL
const tokenFile = process.env.TEST_TOKEN_FILE
const cdpPort = Number(process.env.TEST_CDP_PORT)
if (!base || !tokenFile || !cdpPort || !tokenFile.includes('tabstream-restart.'))
  throw new Error('需要独立的 tabstream-restart 测试实例')
const authorization = 'Bearer ' + readFileSync(tokenFile, 'utf8').trim()
async function request(path, body, extra = {}) {
  return fetch(base + '/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization, 'Content-Type': 'application/json', ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
async function json(path, body, extra) {
  const response = await request(path, body, extra)
  const result = await response.json()
  assert.equal(response.status, 200, path + ' ' + JSON.stringify(result))
  return result
}
const endpoint = 'http://127.0.0.1:' + cdpPort
const version = () => fetch(endpoint + '/json/version').then((response) => response.json())
const before = await json('health')
const chromeBefore = await version()
assert.equal((await fetch(base + '/api/restart', { method: 'POST' })).status, 401)
assert.equal((await request('restart')).status, 405)
assert.equal((await request('restart', {}, { origin: 'https://untrusted.example' })).status, 401)
const { lease } = await json('lease', {})
assert.equal((await request('restart', {})).status, 409, 'restart respects active lease')
await json('action', { type: 'new' }, { 'X-Lease': lease })
await json('action', { type: 'addFolder', title: 'Restart test' }, { 'X-Lease': lease })
await json('lease', { release: true }, { 'X-Lease': lease })
const tabsBefore = await json('tabs')
const config = await json('egress')
const target = {
  egress: { mode: 'policy-proxy' },
  identity: { ...config.identity, timezone: 'Asia/Tokyo', locale: 'ja-JP' },
}
assert.equal((await json('egress', target)).restartRequired, true)
const events = []
const socket = new WebSocket(base.replace('http', 'ws') + '/ws', { headers: { authorization } })
socket.on('message', (data, binary) => {
  if (!binary) events.push(JSON.parse(data))
})
await once(socket, 'open')
try {
  const authResponse = await request('health')
  const cookie = authResponse.headers.get('set-cookie').split(';')[0]
  const observer = await fetch(base + '/api/restart', { method: 'POST', headers: { cookie } })
  assert.equal(observer.status, 409, 'observer cannot restart')
  const restarts = await Promise.all([request('restart', {}), request('restart', {})])
  for (const response of restarts) {
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result))
    assert.equal(result.restartRequired, false)
    assert.equal(result.identity.timezone, 'Asia/Tokyo')
  }
  const chromeAfter = await version()
  assert.notEqual(chromeAfter.webSocketDebuggerUrl, chromeBefore.webSocketDebuggerUrl, 'Chrome restarted')
  assert.equal((await json('health')).pid, before.pid, 'HTTP server stays running')
  assert.equal((await json('tabs')).tabs.length, tabsBefore.tabs.length, 'tabs restored')
  for (
    let attempt = 0;
    attempt < 60 && events.filter((event) => event.type === 'hello').length < 2;
    attempt++
  )
    await wait(100)
  const hellos = events.filter((event) => event.type === 'hello')
  assert.equal(hellos.length, 2, 'concurrent requests cause one restart and one refreshed hello')
  assert.ok(
    hellos.at(-1).bookmarks.some((item) => item.title === 'Restart test'),
    'bookmarks restored',
  )
  const states = events.filter((event) => event.type === 'state')
  assert.ok(states.at(-1).generation > states[0].generation, 'new media generation')
  assert.equal(socket.readyState, WebSocket.OPEN, 'WebSocket stays open')
  const controlled = await fetch(base + '/api/restart', {
    method: 'POST',
    headers: { cookie, 'X-Client': hellos.at(-1).client },
  })
  assert.equal(controlled.status, 200, 'controlling browser can restart using its login cookie')
  const targets = await fetch(endpoint + '/json/list').then((response) => response.json())
  const page = targets.find((item) => item.type === 'page')
  const cdp = new WebSocket(page.webSocketDebuggerUrl)
  await once(cdp, 'open')
  const answer = once(cdp, 'message')
  cdp.send(
    JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: {
        expression:
          'JSON.stringify({timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,language:navigator.language})',
        returnByValue: true,
      },
    }),
  )
  const result = JSON.parse((await answer)[0])
  cdp.close()
  assert.deepEqual(JSON.parse(result.result.result.value), { timezone: 'Asia/Tokyo', language: 'ja-JP' })
  const failOnce = process.env.TEST_FAIL_ONCE_FILE
  if (failOnce) {
    assert.ok(failOnce.includes('tabstream-restart.'))
    const next = await json('egress')
    await json('egress', {
      egress: { mode: 'policy-proxy' },
      identity: { ...next.identity, timezone: 'Europe/London' },
    })
    writeFileSync(failOnce, '')
    const failure = await request('restart', {})
    assert.equal(failure.status, 503, 'failed launch is reported')
    assert.equal((await json('egress')).restartRequired, true, 'failed setting remains pending')
    assert.equal((await json('tabs')).tabs.length, tabsBefore.tabs.length, 'rollback restores tabs')
    assert.equal((await json('health')).pid, before.pid, 'service recovers after failed restart')
    assert.equal((await json('restart', {})).restartRequired, false, 'failed restart can be retried')
  }
  console.log(
    'Restart API passed: authorization, lease, concurrency, settings applied, session and WebSocket restored',
  )
} finally {
  socket.close()
}
