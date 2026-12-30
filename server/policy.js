import { readFileSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import ipaddr from 'ipaddr.js'
import { record } from './diagnostics.js'

function validate(ok, field) {
  if (!ok) throw new Error('访问策略配置无效 · ' + field)
}
function fields(value, keys) {
  validate(value && typeof value === 'object' && !Array.isArray(value), '需要 JSON 对象')
  for (const key of Object.keys(value)) validate(keys.includes(key), key)
}
function domainPattern(value) {
  validate(typeof value === 'string' && !/[\s/:@?#%\\]/.test(value), 'domains')
  const subdomains = value.startsWith('*.')
  const domain = domainToASCII(subdomains ? value.slice(2) : value).replace(/\.$/, '')
  validate(
    domain && !isIP(domain) && domain.split('.').every((label) => /^[a-z0-9_-]{1,63}$/.test(label)),
    'domains',
  )
  return (host) => (subdomains ? host.endsWith('.' + domain) : host === domain)
}
function networkPattern(value) {
  validate(typeof value === 'string' && !value.includes('%'), 'networks')
  const [start, end, extra] = value.split(/[/-]/)
  validate(isIP(start) && extra === undefined, 'networks')
  const ip = ipaddr.parse(start)
  const bits = ip.toByteArray().length * 8
  if (value.includes('-')) {
    validate(isIP(end) === isIP(start), 'networks 范围')
    const first = Buffer.from(ip.toByteArray())
    const last = Buffer.from(ipaddr.parse(end).toByteArray())
    validate(first.compare(last) <= 0, 'networks 范围')
    return (address) => {
      const bytes = Buffer.from(address.toByteArray())
      return bytes.length === first.length && bytes.compare(first) >= 0 && bytes.compare(last) <= 0
    }
  }
  const prefix = end === undefined ? bits : Number(end)
  validate(end === undefined || (/^\d+$/.test(end) && prefix <= bits), 'networks CIDR')
  return (address) => address.kind() === ip.kind() && address.match(ip, prefix)
}
function portPattern(value) {
  validate(Number.isInteger(value) || (typeof value === 'string' && /^\d+-\d+$/.test(value)), 'ports')
  const [first, last = first] = String(value).split('-').map(Number)
  validate(first > 0 && last <= 65535 && first <= last, 'ports')
  return (port) => port >= first && port <= last
}
function compileRule(rule) {
  fields(rule, ['name', 'action', 'message', 'domains', 'networks', 'protocols', 'ports'])
  validate(typeof rule.name === 'string' && rule.name.trim(), 'name')
  validate(['allow', 'deny'].includes(rule.action), 'action')
  validate(rule.message === undefined || typeof rule.message === 'string', 'message')
  for (const key of ['domains', 'networks', 'protocols', 'ports']) {
    if (key in rule) validate(Array.isArray(rule[key]) && rule[key].length, key)
  }
  const domains = rule.domains?.map(domainPattern)
  const networks = rule.networks?.map(networkPattern)
  const ports = rule.ports?.map(portPattern)
  const protocols = rule.protocols
  if (protocols)
    validate(
      protocols.every((p) => p === 'http' || p === 'https'),
      'protocols',
    )
  validate(domains || networks || ports || protocols, '规则需要匹配条件')
  return {
    ...rule,
    matches(host, protocol, port) {
      return (
        (!domains || domains.some((test) => test(host))) &&
        (!protocols || protocols.includes(protocol)) &&
        (!ports || ports.some((test) => test(port)))
      )
    },
    matchesIP(ip) {
      return !networks || networks.some((test) => test(ip))
    },
  }
}
export function blocked(url, message = '已阻止访问受限地址或协议', rule = '安全边界', address) {
  record('拒绝', url.origin === 'null' ? url.protocol : url.origin, message, { rule, address })
  throw Object.assign(new Error(message), { status: 403 })
}

function compileRules(config) {
  fields(config, ['defaultAction', 'defaultMessage', 'rules'])
  validate(['allow', 'deny'].includes(config.defaultAction), 'defaultAction')
  validate(config.defaultMessage === undefined || typeof config.defaultMessage === 'string', 'defaultMessage')
  validate(Array.isArray(config.rules), 'rules')
  const fallback = { name: '默认策略', action: config.defaultAction, message: config.defaultMessage }
  const rules = config.rules.map((rule, index) => {
    try {
      return compileRule(rule)
    } catch (error) {
      throw new Error('rules[' + index + '] ' + error.message)
    }
  })
  validate(new Set(rules.map((rule) => rule.name)).size === rules.length, '规则重名')
  return { rules, fallback }
}

function classify(ip) {
  const range = ip.range()
  return {
    range,
    publicIP: range === 'unicast' && (ip.kind() === 'ipv4' || ip.match(ipaddr.parse('2000::'), 3)),
    privateIP: ['private', 'uniqueLocal'].includes(range),
  }
}

// 对已解析的结果应用规则。不通过时抛出与 blocked() 相同的错误，并返回命中的规则。
function decide(url, host, answers, rules, fallback) {
  const candidates = rules.filter((rule) =>
    rule.matches(host, url.protocol.slice(0, -1), Number(url.port || (url.protocol === 'https:' ? 443 : 80))),
  )
  const deny = (rule, address) =>
    blocked(url, rule.message || '访问被策略阻止 · ' + rule.name, rule.name, address)
  // A terminal domain/protocol decision can reject a request without leaking it to DNS.
  const first = candidates[0] || fallback
  if (!first.networks && first.action === 'deny') deny(first)
  const local = /(^|\.)(local|internal)$/i.test(host)
  if (local && !candidates.some((rule) => rule.networks && rule.action === 'allow')) blocked(url)
  let selected
  for (const { address } of answers) {
    const ip = ipaddr.process(address)
    const rule = candidates.find((candidate) => candidate.matchesIP(ip)) || fallback
    if (rule.action === 'deny') deny(rule, address)
    // Domain-only allow rules must never authorize private addresses after a DNS change.
    const { range, publicIP, privateIP } = classify(ip)
    if (
      ip.toString() === '168.63.129.16' ||
      (!publicIP && !privateIP) ||
      ((privateIP || local) && !rule.networks)
    )
      blocked(url, '已阻止访问内网、元数据或保留地址', '安全边界', address + ' · ' + range)
    selected ??= rule
  }
  if (selected?.message) record('允许', url.origin, selected.message, { rule: selected.name })
  return selected
}

export function compilePolicy(config, resolve = lookup) {
  const { rules, fallback } = compileRules(config)
  return async function resolveTarget(url) {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) blocked(url)
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
    // Check rules that can decide before DNS (no networks condition).
    const candidates = rules.filter((rule) => rule.matches(host, url.protocol.slice(0, -1), port))
    const first = candidates[0] || fallback
    if (!first.networks && first.action === 'deny') denyFor(url, first)
    if (/(^|\.)localhost$/i.test(host) || !host || !port) blocked(url)
    const local = /(^|\.)(local|internal)$/i.test(host)
    if (local && !candidates.some((rule) => rule.networks && rule.action === 'allow')) blocked(url)
    let answers
    try {
      answers = await resolve(host, { all: true, order: 'ipv4first' })
      if (!answers.length) throw new Error('没有 DNS 结果')
    } catch (error) {
      record('DNS', url.origin, error.code || '无法解析目标地址')
      throw Object.assign(new Error('无法解析目标地址'), { status: 502 })
    }
    decide(url, host, answers, rules, fallback)
    return answers[0].address
  }
}

function denyFor(url, rule) {
  blocked(url, rule.message || '访问被策略阻止 · ' + rule.name, rule.name)
}

// 透明出口网关的 DNS 层校验：拿到解析结果后按主机名整体应用允许/拒绝规则。
// DNS 层看不到端口与协议，因此只要命中主机名的规则里有拒绝就拒绝（偏保守，不误放）。
// 返回 { ok, message, rule }，供转发器生成可读的拒绝应答与诊断记录。
export function compileHostCheck(config) {
  const { rules, fallback } = compileRules(config)
  return function check(hostname, addresses = []) {
    const deny = (rule) => ({
      ok: false,
      message: rule.message || '访问被策略阻止 · ' + rule.name,
      rule: rule.name,
    })
    let host
    try {
      host = domainToASCII(String(hostname || '').replace(/\.$/, '').toLowerCase())
    } catch {
      return deny(fallback)
    }
    if (!host) return deny(fallback)
    const candidates = rules.filter((rule) => rule.matches(host, 'https', 443) || rule.matches(host, 'http', 80))
    const local = /(^|\.)(local|internal)$/i.test(host)
    if (local && !candidates.some((rule) => rule.networks && rule.action === 'allow')) return deny(fallback)
    const first = candidates[0] || fallback
    if (!first.networks && first.action === 'deny') return deny(first)
    for (const address of addresses) {
      let ip
      try {
        ip = ipaddr.process(address)
      } catch {
        return deny(fallback)
      }
      const rule = candidates.find((candidate) => candidate.matchesIP(ip)) || fallback
      if (rule.action === 'deny') return deny(rule)
      const { range, publicIP, privateIP } = classify(ip)
      if (ip.toString() === '168.63.129.16' || (!publicIP && !privateIP) || ((privateIP || local) && !rule.networks))
        return { ok: false, message: '已阻止访问内网、元数据或保留地址', rule: '安全边界' }
    }
    return { ok: true, rule: first.name, message: first.message || '' }
  }
}

export const policyConfig = JSON.parse(readFileSync(process.env.ACCESS_POLICY || new URL('./access.json', import.meta.url), 'utf8'))
export const resolveTarget = compilePolicy(policyConfig)
