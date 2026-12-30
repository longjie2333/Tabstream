import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import {
  acceptLanguage,
  defaultSettings,
  loadSettings,
  localeEnv,
  normalizeLocale,
  normalizeSettings,
  normalizeTimezone,
  publicSettings,
  sameLaunch,
  saveSettings,
} from '../server/settings.js'
import { connectViaProxy, encodeSocksAddress, ipv6Bytes, maskProxyValue, parseProxyUrl } from '../server/proxy.js'
import { answerAddresses, buildQuery, DnsForwarder, nxdomain, parseQuestion, servfail } from '../server/dns.js'
import { firewallRules, tun2socksArgs, tunProxyUrl, workareaScript } from '../server/egress.js'
import { chromeArgs, envFor, EXTENSIONS } from '../server/cdp.js'
import { compileHostCheck, compilePolicy } from '../server/policy.js'
import { routingCommands } from '../server/egressd.js'

test('proxy URLs: schemes, defaults, credentials, validation and masking', () => {
  assert.deepEqual(parseProxyUrl('socks5://u:p@Host.example:1081'), {
    protocol: 'socks5',
    host: 'host.example',
    port: 1081,
    username: 'u',
    password: 'p',
  })
  assert.deepEqual(parseProxyUrl('socks5h://[2001:db8::1]'), {
    protocol: 'socks5',
    host: '2001:db8::1',
    port: 1080,
    username: '',
    password: '',
  })
  assert.equal(parseProxyUrl('http://proxy.local').port, 8080)
  for (const bad of ['', 'ftp://x:21', 'socks5://', 'socks5://h:0', 'socks5://h:70000', 42])
    assert.throws(() => parseProxyUrl(bad), Error)
  assert.equal(maskProxyValue('socks5://user:secret@h:1080'), 'socks5://***:***@h:1080')
  assert.equal(maskProxyValue('http://h:8080'), 'http://h:8080/'.replace(/\/$/, ''))
  assert.equal(maskProxyValue('not a url'), '***')
})

test('SOCKS address encoding handles IPv4, IPv6 compression, IPv4-mapped IPv6 and domains', () => {
  assert.deepEqual([...encodeSocksAddress('1.2.3.4')], [1, 1, 2, 3, 4])
  assert.deepEqual([...encodeSocksAddress('example.org')], [3, 11, ...Buffer.from('example.org')])
  assert.deepEqual([...ipv6Bytes('::1')], [...Array(15).fill(0), 1])
  assert.deepEqual([...ipv6Bytes('2001:db8::ff')], [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff])
  assert.deepEqual([...ipv6Bytes('::ffff:10.0.0.1')], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 10, 0, 0, 1])
  assert.equal(encodeSocksAddress('2001:db8::1')[0], 4)
  assert.equal(encodeSocksAddress('2001:db8::1').length, 17)
})

test('connectViaProxy tunnels TCP through an HTTP CONNECT proxy with basic auth', async () => {
  const echo = net.createServer((socket) => socket.pipe(socket))
  await new Promise((r) => echo.listen(0, '127.0.0.1', r))
  const target = echo.address().port
  let seen
  const proxy = http.createServer()
  proxy.on('connect', (req, socket, head) => {
    seen = { url: req.url, auth: req.headers['proxy-authorization'] }
    if (req.headers['proxy-authorization'] !== 'Basic ' + Buffer.from('user:pass').toString('base64'))
      return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n', () => socket.destroy())
    const [host, port] = req.url.split(':')
    const upstream = net.connect(Number(port), host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    })
    upstream.on('error', () => socket.destroy())
  })
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r))
  const parsed = parseProxyUrl('http://user:pass@127.0.0.1:' + proxy.address().port)
  try {
    const socket = await connectViaProxy(parsed, '127.0.0.1', target, { timeout: 5000 })
    socket.write('ping')
    const [data] = await new Promise((r) => socket.once('data', (chunk) => r([chunk.toString()])))
    assert.equal(data, 'ping')
    assert.deepEqual(seen, {
      url: '127.0.0.1:' + target,
      auth: 'Basic ' + Buffer.from('user:pass').toString('base64'),
    })
    socket.destroy()
    // A wrong password is rejected with 407.
    const denied = await connectViaProxy(parseProxyUrl('http://user:nope@127.0.0.1:' + proxy.address().port), '127.0.0.1', target, { timeout: 5000 }).then(
      () => null,
      (e) => e,
    )
    assert.equal(denied.status, 407)
  } finally {
    proxy.closeAllConnections?.()
    proxy.close()
    echo.close()
    // 等待服务器真正关闭，避免句柄残留让测试进程挂起。
    await new Promise((r) => setTimeout(r, 20))
  }
})

test('connectViaProxy performs a SOCKS5 handshake (no auth and username/password)', async () => {
  for (const auth of [false, true]) {
    const echo = net.createServer((socket) => socket.pipe(socket))
    await new Promise((r) => echo.listen(0, '127.0.0.1', r))
    const target = echo.address().port
    const seen = {}
    const socks = net.createServer((socket) => {
      let stage = 0
      let buffer = Buffer.alloc(0)
      socket.on('error', () => {})
      const pump = () => {
        for (;;) {
          if (stage === 0) {
            if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return
            seen.methods = [...buffer.subarray(2, 2 + buffer[1])]
            buffer = buffer.subarray(2 + buffer[1])
            stage = 1
            socket.write(Buffer.from(auth ? [5, 2] : [5, 0]))
            if (!auth) stage = 2
          } else if (stage === 1) {
            if (buffer.length < 2) return
            const ulen = buffer[1]
            if (buffer.length < 2 + ulen + 1) return
            const plen = buffer[2 + ulen]
            if (buffer.length < 3 + ulen + plen) return
            seen.user = buffer.subarray(2, 2 + ulen).toString()
            seen.pass = buffer.subarray(3 + ulen, 3 + ulen + plen).toString()
            buffer = buffer.subarray(3 + ulen + plen)
            stage = 2
            socket.write(Buffer.from([1, 0]))
          } else if (stage === 2) {
            if (buffer.length < 5) return
            const atyp = buffer[3]
            const len = atyp === 1 ? 10 : atyp === 3 ? 5 + buffer[4] + 2 : 0
            if (!len || buffer.length < len) return
            seen.host = atyp === 1 ? [...buffer.subarray(4, 8)].join('.') : buffer.subarray(5, 5 + buffer[4]).toString()
            seen.port = buffer.readUInt16BE(len - 2)
            const rest = buffer.subarray(len)
            buffer = Buffer.alloc(0)
            stage = 3
            const upstream = net.connect(seen.port, seen.host === 'example.test' ? '127.0.0.1' : seen.host, () => {
              socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
              if (rest.length) upstream.write(rest)
              socket.pipe(upstream).pipe(socket)
            })
            upstream.on('error', () => socket.destroy())
            return
          } else return
        }
      }
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        pump()
      })
    })
    await new Promise((r) => socks.listen(0, '127.0.0.1', r))
    try {
      const url = 'socks5://' + (auth ? 'alice:s3cret@' : '') + '127.0.0.1:' + socks.address().port
      const socket = await connectViaProxy(parseProxyUrl(url), 'example.test', target, { timeout: 5000 })
      socket.write('hello')
      const data = await new Promise((r) => socket.once('data', (c) => r(c.toString())))
      assert.equal(data, 'hello')
      socket.destroy()
      assert.equal(seen.host, 'example.test') // 域名交给代理解析
      assert.equal(seen.port, target)
      assert.deepEqual(seen.methods, auth ? [0, 2] : [0])
      if (auth) assert.deepEqual([seen.user, seen.pass], ['alice', 's3cret'])
    } finally {
      socks.closeAllConnections?.()
      socks.close()
      echo.close()
    }
  }
})

test('settings validate every field, persist to disk and hide upstream credentials', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tabstream-settings-'))
  try {
    assert.deepEqual(loadSettings(dir), defaultSettings())
    const defaults = defaultSettings()
    assert.throws(() => normalizeSettings({ extra: 1 }), /未知字段/)
    assert.throws(() => normalizeSettings({ egress: { mode: 'vpn' } }), /不支持的出口模式/)
    assert.throws(() => normalizeSettings({ egress: { upstream: 'ftp://h' } }), /仅支持/)
    assert.throws(() => normalizeSettings({ egress: { mode: 'transparent', upstream: 'http://h:8080' } }), /SOCKS5/)
    assert.equal(normalizeSettings({ egress: { mode: 'transparent', upstream: 'socks5://h:1080' } }).egress.mode, 'transparent')
    assert.throws(() => normalizeSettings({ identity: { timezone: 'Mars/Base' } }), /无法识别的时区/)
    assert.throws(() => normalizeSettings({ identity: { locale: 'not a locale' } }), /语言格式无效|无法识别/)
    assert.throws(() => normalizeSettings({ identity: { permissions: { camera: 'maybe' } } }), /权限策略无效/)
    assert.throws(() => normalizeSettings({ identity: { permissions: { speaker: 'allow' } } }), /未知字段/)
    assert.throws(() => normalizeSettings({ identity: { profileMode: 'shared' } }), /Profile/)
    assert.equal(normalizeTimezone(' Asia/Shanghai '), 'Asia/Shanghai')
    assert.equal(normalizeTimezone(''), '')
    assert.equal(normalizeLocale('zh_cn'), 'zh-CN')
    assert.equal(acceptLanguage('zh-CN'), 'zh-CN,zh')
    assert.equal(acceptLanguage('ja'), 'ja')
    assert.equal(acceptLanguage(''), '')
    assert.deepEqual(localeEnv('de-DE'), { LANG: 'de_DE.UTF-8', LANGUAGE: 'de_DE:de', LC_MESSAGES: 'de_DE.UTF-8' })

    const saved = saveSettings(dir, {
      egress: { mode: 'policy-proxy', upstream: 'socks5://u:topsecret@proxy.example:1080' },
      identity: { timezone: 'Europe/Berlin', locale: 'de-DE', permissions: { geolocation: 'allow' }, profileMode: 'ephemeral', leaseContexts: true },
    })
    assert.equal(saved.identity.permissions.notifications, 'deny')
    assert.equal(loadSettings(dir).identity.locale, 'de-DE')
    assert.equal(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).egress.upstream, 'socks5://u:topsecret@proxy.example:1080')
    const pub = publicSettings(saved)
    assert.equal(pub.egress.upstream, undefined)
    assert.equal(pub.egress.upstreamConfigured, true)
    assert.equal(pub.egress.upstreamMasked, 'socks5://***:***@proxy.example:1080')
    assert.ok(!JSON.stringify(pub).includes('topsecret'))
    const changed = normalizeSettings({ identity: { timezone: 'Asia/Tokyo' } }, saved)
    assert.equal(changed.egress.upstream, 'socks5://u:topsecret@proxy.example:1080') // 未提供的字段沿用旧值
    assert.equal(sameLaunch(saved, changed), false)
    assert.equal(sameLaunch(saved, normalizeSettings({ identity: { permissions: { camera: 'allow' } } }, saved)), true)
    writeFileSync(join(dir, 'settings.json'), '{broken')
    assert.deepEqual(loadSettings(dir), defaultSettings())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DNS wire format: build questions, parse compressed answers and generate error replies', () => {
  const query = buildQuery('Example.ORG', 1)
  const question = parseQuestion(query)
  assert.equal(question.name, 'example.org')
  assert.equal(question.type, 1)
  // Reply with a CNAME (compressed pointer) followed by an A record and an AAAA record.
  const header = Buffer.from([0, 0, 0x81, 0x80, 0, 1, 0, 2, 0, 0, 0, 0])
  const q = query.subarray(12)
  const cname = Buffer.from([0xc0, 0x0c, 0, 5, 0, 1, 0, 0, 0, 60, 0, 2, 0xc0, 0x0c])
  const a = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 93, 184, 216, 34])
  const reply = Buffer.concat([header, q, cname, a])
  assert.deepEqual(answerAddresses(reply), ['93.184.216.34'])
  const aaaa = Buffer.from([0xc0, 0x0c, 0, 28, 0, 1, 0, 0, 0, 60, 0, 16, 0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])
  const reply6 = Buffer.concat([header, q, aaaa])
  assert.deepEqual(answerAddresses(reply6), ['2001:db8::1'])
  const failed = servfail(query)
  assert.equal(failed.readUInt16BE(2) & 0xf, 2)
  assert.equal(nxdomain(query).readUInt16BE(2) & 0xf, 3)
  assert.equal(parseQuestion(Buffer.from([1, 2, 3])), null)
})

test('DnsForwarder applies the access policy to resolved addresses and answers with NXDOMAIN when blocked', async () => {
  const check = compileHostCheck({
    defaultAction: 'allow',
    rules: [],
  })
  assert.deepEqual(check('example.org', ['93.184.216.34']), { ok: true, rule: '默认策略', message: '' })
  assert.equal(check('example.org', ['10.0.0.5']).ok, false)
  assert.equal(check('example.org', ['169.254.169.254']).ok, false)
  assert.equal(check('example.org', ['2001::1']).ok, false) // teredo 不是公共单播
  assert.equal(check('printer.local', ['192.168.1.5']).ok, false)
  const host = compileHostCheck({
    defaultAction: 'allow',
    rules: [{ name: '禁止', action: 'deny', domains: ['*.blocked.test'] }],
  })
  assert.equal(host('ads.blocked.test', ['93.184.216.34']).ok, false)
  assert.equal(host('ads.blocked.test', ['93.184.216.34']).rule, '禁止')
  const strict = compileHostCheck({ defaultAction: 'deny', rules: [{ name: '白名单', action: 'allow', domains: ['only.test'] }] })
  assert.equal(strict('only.test', ['93.184.216.34']).ok, true)
  assert.equal(strict('other.test', ['93.184.216.34']).ok, false)

  const blocked = []
  const forwarder = new DnsForwarder({
    forward: (q) => {
      const question = parseQuestion(q)
      const header = Buffer.from([0, 0, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0])
      const answer = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 10, 0, 0, 5])
      return Buffer.concat([header, q.subarray(12, question.end), answer])
    },
    check: (name, addresses) => check(name, addresses),
    onBlocked: (name, reply, result) => blocked.push([name, result.rule]),
  })
  assert.equal((await forwarder.handle(buildQuery('example.org'))).readUInt16BE(2) & 0xf, 3)
  assert.deepEqual(blocked, [['example.org', '安全边界']])
})

test('policy proxy dials validated addresses through an upstream HTTP CONNECT proxy', async () => {
  const sockets = new Set()
  const track = (server) => server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' })
    res.end('origin saw ' + req.url + ' host=' + req.headers.host)
  })
  track(origin)
  await new Promise((r) => origin.listen(0, '127.0.0.1', r))
  const originPort = origin.address().port
  const connects = []
  const upstream = http.createServer()
  track(upstream)
  upstream.on('connect', (req, socket, head) => {
    connects.push(req.url)
    const [host, port] = req.url.split(':')
    const out = net.connect(Number(port), host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) out.write(head)
      socket.pipe(out).pipe(socket)
    })
    out.on('error', () => socket.destroy())
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const { proxy } = await import('../server/security.js')
  const resolve = async (url) => (url.hostname === 'allowed.test' ? '127.0.0.1' : Promise.reject(Object.assign(new Error('已阻止'), { status: 403 })))
  let policyServer
  const port = await proxy({ upstream: 'http://127.0.0.1:' + upstream.address().port, resolve, onListen: (s) => (policyServer = s) })
  try {
    const res = await new Promise((resolveResult, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, agent: false, method: 'GET', path: 'http://allowed.test:' + originPort + '/hello?x=1', headers: { host: 'allowed.test:' + originPort, connection: 'close' } },
        (response) => {
          let body = ''
          response.on('data', (c) => (body += c))
          response.on('end', () => resolveResult({ status: response.statusCode, body }))
        },
      )
      req.on('error', reject)
      req.end()
    })
    assert.equal(res.status, 200)
    assert.equal(res.body, 'origin saw /hello?x=1 host=allowed.test:' + originPort)
    assert.ok(connects.includes('127.0.0.1:' + originPort))
    const before = connects.length
    const denied = await new Promise((resolveResult) => {
      const req = http.request({ host: '127.0.0.1', port, agent: false, path: 'http://blocked.test/', headers: { host: 'blocked.test', connection: 'close' } }, (response) => resolveResult(response.statusCode))
      req.on('error', () => resolveResult('error'))
      req.end()
    })
    assert.equal(denied, 403)
    assert.equal(connects.length, before)
  } finally {
    for (const s of sockets) s.destroy()
    policyServer.closeAllConnections?.()
    policyServer.close()
    origin.close()
    upstream.close()
  }
})

test('firewall rules keep DNS DNAT, DNS-forwarder ACCEPT and private-range REJECT for the Chrome UID', () => {
  const rules = firewallRules(1234, 5353)
  const text = rules.map(([table, args]) => table + ' ' + args.join(' '))
  assert.ok(text.includes('nat -A OUTPUT -m owner --uid-owner 1234 -p udp --dport 53 -j DNAT --to-destination 127.0.0.1:5353'))
  assert.ok(text.includes('filter -A OUTPUT -m owner --uid-owner 1234 -d 127.0.0.1/32 -p udp --dport 5353 -j ACCEPT'))
  assert.ok(text.includes('filter -A OUTPUT -m owner --uid-owner 1234 -d 10.0.0.0/8 -j REJECT --reject-with icmp-port-unreachable'))
  assert.ok(text.includes('filter -A OUTPUT -m owner --uid-owner 1234 -d 169.254.0.0/16 -j REJECT --reject-with icmp-port-unreachable'))
  // The DNS-forwarder ACCEPT rules must precede the 127/8 REJECT rule.
  const accept = rules.findIndex(([, args]) => args.includes('--dport') && args.includes('5353'))
  const reject = rules.findIndex(([, args]) => args.includes('127.0.0.0/8'))
  assert.ok(accept >= 0 && reject > accept)
  assert.equal(new Set(rules.map(([, args]) => args.join(' '))).size, rules.length)
})

test('tun2socks arguments and proxy URL conversion (direct, socks5, socks5h, http with auth)', () => {
  // routingCommands 返回 [command, args]，args 必须是数组（曾因写成字符串导致 egressd 启动失败）。
  const commands = routingCommands(1234)
  assert.ok(commands.length >= 5)
  for (const entry of commands) {
    assert.equal(entry.length, 2)
    assert.equal(typeof entry[0], 'string')
    assert.ok(Array.isArray(entry[1]) && entry[1].every((part) => typeof part === 'string'))
  }
  assert.deepEqual(commands[0], ['ip', ['tuntap', 'add', 'dev', 'tun0', 'mode', 'tun']])
  assert.ok(commands.some(([c, a]) => c === 'ip' && a.join(' ') === 'rule add pref 100 uidrange 1234-1234 lookup 100'))
  assert.ok(commands.some(([c, a]) => c === 'ip' && a.join(' ') === 'route replace default dev tun0 table 100'))
  assert.equal(tunProxyUrl(''), 'direct://')
  assert.equal(tunProxyUrl('socks5://u:p@h:1080'), 'socks5://u:p@h:1080')
  assert.equal(tunProxyUrl('socks5h://h:1081'), 'socks5://h:1081')
  assert.equal(tunProxyUrl('http://u:p@h:8080'), 'http://u:p@h:8080')
  const args = tun2socksArgs({ upstream: 'socks5://u:p@h:1080' })
  assert.equal(args[args.indexOf('-device') + 1], 'tun://tun0')
  assert.equal(args[args.indexOf('-proxy') + 1], 'socks5://u:p@h:1080')
  assert.equal(args[args.indexOf('-fwmark') + 1], String(0x5453))
  assert.equal(tun2socksArgs({ upstream: '' })[tun2socksArgs({ upstream: '' }).indexOf('-proxy') + 1], 'direct://')
})

test('Chrome launch arguments: no automation flags, fixed loopback debugging port, transport depends on egress mode', () => {
  const base = { port: 9222, profile: '/data/profile', linux: true }
  const proxy = chromeArgs({ ...base, settings: defaultSettings(), proxyPort: 4444 })
  assert.ok(proxy.includes('--proxy-server=http://127.0.0.1:4444'))
  assert.ok(proxy.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'))
  assert.ok(proxy.includes('--remote-debugging-port=9222'))
  assert.ok(proxy.includes('--remote-debugging-address=127.0.0.1'))
  assert.ok(proxy.includes('--force-device-scale-factor=1'))
  assert.ok(proxy.includes('--ozone-platform=x11'))
  assert.ok(proxy.includes('--disable-extensions-except=' + Object.values(EXTENSIONS).join(',')))
  assert.ok(proxy.includes('--load-extension=' + Object.values(EXTENSIONS).join(',')))
  for (const flag of [
    '--enable-automation',
    '--disable-blink-features=AutomationControlled',
    '--remote-debugging-pipe',
    '--disable-background-networking',
    '--disable-quic',
    '--disable-sync',
    '--disable-extensions',
  ]) {
    assert.ok(!proxy.some((a) => a === flag || a.startsWith(flag + '=')), flag)
  }
  assert.equal(proxy.at(-1), 'about:blank')
  assert.equal(chromeArgs({ ...base, settings: defaultSettings(), proxyPort: 0 }).some((a) => a.startsWith('--proxy-server=')), false)

  const s = normalizeSettings({ egress: { mode: 'transparent', upstream: 'socks5://h:1080' }, identity: { locale: 'ja-JP' } })
  const transparent = chromeArgs({ ...base, settings: s })
  assert.equal(transparent.some((a) => a.startsWith('--proxy-server=') || a.startsWith('--force-webrtc-ip-handling') || a.startsWith('--proxy-bypass')), false)
  assert.ok(transparent.includes('--accept-lang=ja-JP,ja'))
  assert.ok(transparent.includes('--window-position=80,60'))
  assert.equal(transparent.includes('--ozone-platform=x11'), true)
})

test('browser environment follows the configured timezone/locale without leaking server locale', () => {
  const settings = normalizeSettings({ identity: { timezone: 'Europe/Berlin', locale: 'de-DE' } })
  const env = envFor(settings, { PATH: '/bin', LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8', TZ: 'UTC', DISPLAY: ':99', SECRET: 'x' })
  assert.equal(env.TZ, 'Europe/Berlin')
  assert.equal(env.LANG, 'de_DE.UTF-8')
  assert.equal(env.LANGUAGE, 'de_DE:de')
  assert.equal(env.LC_ALL, undefined)
  assert.equal(env.SECRET, undefined)
  assert.equal(env.PATH, '/bin')
  // 留空跟随服务器环境：继承 /etc/tabstream/env 里的 TZ、LANG，而不是丢弃。
  const plain = envFor(defaultSettings(), { PATH: '/bin', TZ: 'Asia/Shanghai', LANG: 'en_US.UTF-8', LANGUAGE: 'en_US:en' })
  assert.equal(plain.TZ, 'Asia/Shanghai')
  assert.equal(plain.LANG, 'en_US.UTF-8')
  assert.equal(plain.LANGUAGE, 'en_US:en')
  const bare = envFor(defaultSettings(), { PATH: '/bin' })
  assert.equal(bare.TZ, undefined)
  assert.equal(bare.LANG, undefined)
  const script = workareaScript({ width: 1920, height: 1080, work: 1040 })
  assert.match(script, /_NET_WORKAREA 32c -set _NET_WORKAREA "0, 0, 1920, 1040"/)
  assert.match(script, /exec "\$@"/)
  assert.ok(!workareaScript({ width: '1; rm -rf /', height: 1, work: 1 }).includes('rm'))
})

test('policy refactor keeps behavior: compilePolicy and host check share the same rules', async () => {
  const config = { defaultAction: 'allow', rules: [{ name: '拒绝', action: 'deny', domains: ['bad.test'], message: '不允许' }] }
  const resolve = compilePolicy(config, async () => [{ address: '93.184.216.34' }])
  await assert.rejects(resolve(new URL('https://bad.test/')), /不允许/)
  assert.equal(await resolve(new URL('https://good.test/')), '93.184.216.34')
  const host = compileHostCheck(config)
  assert.equal(host('www.bad.test', ['93.184.216.34']).ok, true) // subdomain not matched by exact rule
  assert.equal(host('bad.test', ['93.184.216.34']).ok, false)
})

test('webauthn-style EventEmitter wiring: browser emits no Runtime.enable during attach', async () => {
  // Browser.attach must only enable Page/Network and the file chooser; the main world must stay untouched.
  const send = []
  const cdp = new EventEmitter()
  cdp.send = async (method, params, session) => {
    send.push([method, params])
    if (method === 'Target.attachToTarget') return { sessionId: 'S1' }
    return {}
  }
  const { Browser } = await import('../server/browser.js')
  const browser = new Browser(cdp, '/tmp/none', defaultSettings())
  const tab = { id: 'T1', send: (method, params) => cdp.send(method, params, 'S1') }
  await browser.attach(tab)
  assert.deepEqual(send.map(([m]) => m).sort(), ['Page.enable', 'Page.setInterceptFileChooserDialog', 'Network.enable', 'Target.attachToTarget'].sort())
  for (const forbidden of ['Runtime.enable', 'Runtime.addBinding', 'Inspector.enable', 'Fetch.enable', 'Page.addScriptToEvaluateOnNewDocument'])
    assert.ok(!send.some(([m]) => m === forbidden), forbidden)
})

test('Browser.applyPermissions sets browser-level defaults for all four permissions', async () => {
  const calls = []
  const cdp = new EventEmitter()
  cdp.send = async (method, params) => {
    calls.push([method, params])
    return {}
  }
  const { Browser } = await import('../server/browser.js')
  const settings = normalizeSettings({ identity: { permissions: { notifications: 'allow', camera: 'allow' } } })
  const browser = new Browser(cdp, '/tmp/none', settings)
  await browser.applyPermissions()
  assert.deepEqual(
    calls.map(([m, p]) => [m, p.permission.name, p.setting, p.origin]),
    [
      ['Browser.setPermission', 'notifications', 'granted', undefined],
      ['Browser.setPermission', 'geolocation', 'denied', undefined],
      ['Browser.setPermission', 'camera', 'granted', undefined],
      ['Browser.setPermission', 'microphone', 'denied', undefined],
    ],
  )
})
