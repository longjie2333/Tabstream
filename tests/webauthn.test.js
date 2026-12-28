import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { WebAuthn } from '../server/webauthn.js'
import { events } from '../server/diagnostics.js'

async function fixture() {
  const results = []
  const cdp = new EventEmitter()
  cdp.send = async (method, params, session) => {
    if (method === 'Target.attachToTarget') return { sessionId: 'worker' }
    assert.equal(session, 'worker')
    if (method === 'Runtime.callFunctionOn') results.push(params.arguments.map(({ value }) => value))
    return { result: { objectId: 'workerGlobal', value: true } }
  }
  const tab = { id: 'active', document: 'document', url: 'https://login.example.org/sign-in' }
  const browser = { cdp, active: tab, tabs: new Map([[tab.id, tab]]), publish() {} }
  const proxy = new WebAuthn(browser)
  await proxy.connect('extension')
  const messages = []
  const client = { send: (data) => messages.push(JSON.parse(data)) }
  proxy.setController(client)
  function request(operation, requestId, override = {}, session = 'worker') {
    const options = {
      challenge: 'AA',
      extensions: {
        remoteDesktopClientOverride: {
          origin: 'https://login.example.org',
          sameOriginWithAncestors: true,
          ...override,
        },
      },
    }
    const payload = JSON.stringify({ operation, requestId, requestDetailsJson: JSON.stringify(options) })
    cdp.emit('Runtime.bindingCalled', { name: 'tabstreamWebAuthn', payload }, session)
  }
  return { proxy, browser, client, messages, results, request }
}

test('only the extension worker and active origin can start a request, only its controller can answer once', async () => {
  const { proxy, client, messages, results, request } = await fixture()
  request('get', 1, {}, 'page')
  request('get', 2, { origin: 'https://other.example.org' })
  request('get', 3, { sameOriginWithAncestors: false })
  assert.equal(messages.length, 0)
  assert.deepEqual(
    results.map((args) => args[1]),
    [2, 3],
  )
  request('create', -4)
  const { id } = messages[0]
  const reply = { id, responseJson: '{"type":"public-key"}' }
  proxy.answer({}, reply)
  proxy.answer(client, { ...reply, id: 'old' })
  assert.equal(results.length, 2)
  proxy.answer(client, reply)
  proxy.answer(client, reply)
  assert.equal(results.length, 3)
  assert.deepEqual(results[2].slice(0, 3), ['create', -4, reply.responseJson])
})

test('navigation, control transfer and browser cancellation invalidate pending WebAuthn requests', async () => {
  const { proxy, browser, client, messages, results, request } = await fixture()
  request('get', 1)
  browser.active.document = 'reloaded'
  proxy.checkPage()
  assert.deepEqual(messages[1], { type: 'passkeyCancel', id: messages[0].id })
  request('create', 2)
  request('cancel', 2)
  assert.deepEqual(messages[3], { type: 'passkeyCancel', id: messages[2].id })
  request('get', 3)
  proxy.setController(undefined)
  assert.deepEqual(messages[5], { type: 'passkeyCancel', id: messages[4].id })
  proxy.answer(client, { id: messages[4].id, responseJson: '{}' })
  assert.deepEqual(results, [
    ['get', 1, null, 'AbortError'],
    ['get', 3, null, 'AbortError'],
  ])
})

test('a tab switch cancels the request even when both tabs show the same site', async () => {
  const { proxy, browser, client, messages, results, request } = await fixture()
  request('get', 1)
  browser.active = { ...browser.active, id: 'next' }
  browser.tabs.set('next', browser.active)
  proxy.answer(client, { id: messages[0].id, responseJson: '{}' })
  assert.deepEqual(messages[1], { type: 'passkeyCancel', id: messages[0].id })
  assert.deepEqual(results, [['get', 1, null, 'AbortError']])
})

test('remote desktop policy denial is distinguished from cancellation without forwarding client text', async () => {
  const { proxy, client, messages, results, request } = await fixture()
  const count = events.length
  request('get', 1)
  proxy.answer(client, { id: messages[0].id, error: 'NotAllowedError' })
  assert.equal(events.length, count)
  request('create', 2)
  proxy.answer(client, {
    id: messages[1].id,
    error: 'NotAllowedError',
    reason: 'policy',
    message: 'private browser details',
  })
  assert.equal(events[0].origin, 'https://login.example.org')
  assert.match(events[0].message, /WebAuthenticationRemoteDesktopAllowedOrigins/)
  assert.equal(results[1][3], 'NotAllowedError')
  assert.match(results[1][4], /did not authorize/)
  assert.doesNotMatch(JSON.stringify([events, results]), /private browser details/)
})
