import test from 'node:test'
import assert from 'node:assert/strict'
import { compilePolicy } from '../server/policy.js'
import { events, watchNetwork } from '../server/diagnostics.js'

function policy(rules, addresses, defaultAction = 'allow') {
  const resolve = compilePolicy({ rules, defaultAction }, async () =>
    addresses.map((address) => ({ address })),
  )
  return (input) => resolve(new URL(input))
}

test('policy orders rules, matches protocol, exact and wildcard domains and ports before DNS', async () => {
  const rules = [
    {
      name: '例外',
      domains: ['a.example.org'],
      protocols: ['https'],
      ports: [443, '8080-8082'],
      action: 'allow',
      message: '允许访问',
    },
    { name: '子域', domains: ['*.example.org', '中文.test'], action: 'deny', message: '限制站点' },
  ]
  const check = policy(rules, ['1.1.1.1'])
  assert.equal(await check('https://A.EXAMPLE.ORG.:8082'), '1.1.1.1')
  assert.equal(events[0].message, '允许访问')
  assert.equal(await check('https://example.org'), '1.1.1.1')
  for (const url of [
    'http://a.example.org',
    'https://a.example.org:8083',
    'https://中文.test',
    'https://a.b.example.org',
  ])
    await assert.rejects(check(url), /限制站点/)
  await assert.rejects(policy(rules, [], 'deny')('https://elsewhere.test'), { status: 403 })
})

test('all DNS results must pass; private addresses need explicit networks and sensitive ranges stay blocked', async () => {
  const allow = {
    name: '办公网',
    action: 'allow',
    domains: ['office.example'],
    networks: ['10.1.0.0/16', 'fd00::1-fd00::4'],
  }
  const url = 'https://office.example'
  for (const address of ['10.1.255.255', '::ffff:10.1.0.1', 'fd00::4'])
    assert.equal(await policy([allow], [address], 'deny')(url), address)
  for (const address of ['10.2.0.1', 'fd00::5', '127.0.0.1', '169.254.169.254', '::1', '168.63.129.16'])
    await assert.rejects(policy([allow], ['1.1.1.1', address])(url), { status: 403 })
  await assert.rejects(policy([{ ...allow, networks: ['0.0.0.0/0'] }], ['127.0.0.1'])(url), { status: 403 })
  await assert.rejects(
    policy([{ name: '仅域名', domains: ['office.example'], action: 'allow' }], ['10.1.0.1'])(url),
    { status: 403 },
  )
  const deny = { name: '禁止', action: 'deny', networks: ['1.1.1.1-1.1.1.3', '2606:4700::/32', '8.8.8.8'] }
  for (const address of ['1.1.1.1', '1.1.1.3', '2606:4700::1111', '8.8.8.8'])
    await assert.rejects(policy([deny], [address])(url), { status: 403 })
})

test('invalid policies fail at load time', () => {
  for (const bad of [
    { cidrs: ['10.0.0.0/8'] },
    { networks: ['1.1.1.1/33'] },
    { networks: ['::2-::1'] },
    { ports: [0] },
    { domains: ['*'] },
    { protocols: ['file'] },
    { action: 'ignore' },
    {},
  ])
    assert.throws(() => policy([{ name: '规则', action: 'deny', ...bad }], []), /rules\[0\]/)
})

test('diagnostics retain origins, status and ray id, omitting paths and credentials', () => {
  events.length = 0
  const handlers = {}
  watchNetwork((name, handler) => {
    handlers[name] = handler
  })
  const tab = {}
  const url = 'https://user:secret@example.org/private?token=secret'
  handlers['Network.requestWillBeSent'](tab, { requestId: 'id', type: 'Script', request: { url } })
  handlers['Network.loadingFailed'](tab, { requestId: 'id', errorText: 'net::ERR_CERT_DATE_INVALID' })
  assert.match(events[0].message, /ERR_CERT_DATE_INVALID/)
  assert.equal(tab.requests.size, 0)
  handlers['Network.responseReceived'](tab, {
    type: 'Document',
    response: { url, status: 403, headers: { 'CF-Ray': 'aabbccdd11223344-LAX', 'set-cookie': 'secret' } },
  })
  assert.equal(events[0].ray, 'aabbccdd11223344-LAX')
  handlers['Network.responseReceived'](tab, {
    type: 'Document',
    response: { url, status: 403, headers: { 'Cf-Mitigated': 'challenge' } },
  })
  assert.equal(events[0].kind, '网站验证')
  assert.equal(events[0].origin, 'https://example.org')
  assert.doesNotMatch(JSON.stringify(events), /secret|private/)
})
test('diagnostics identify the rejected answer in a mixed DNS response', async () => {
  await assert.rejects(policy([], ['1.1.1.1', '2001::1'])('https://example.org'), { status: 403 })
  assert.equal(events[0].address, '2001::1 · teredo')
})
