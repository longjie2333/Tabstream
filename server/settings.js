import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { parseProxyUrl, maskProxyValue } from './proxy.js'

export const MODES = ['policy-proxy', 'transparent']
export const PERMISSIONS = ['notifications', 'geolocation', 'camera', 'microphone']
export const PERMISSION_VALUES = ['deny', 'allow']
export const PROFILE_MODES = ['persistent', 'ephemeral']

// 出口与身份的默认值。所有项都可以在网页「菜单 → 出口与身份」中修改并持久化。
export function defaultSettings() {
  return {
    version: 1,
    egress: {
      mode: 'policy-proxy',
      upstream: '',
    },
    identity: {
      timezone: '',
      locale: '',
      permissions: Object.fromEntries(PERMISSIONS.map((name) => [name, 'deny'])),
      profileMode: 'persistent',
      leaseContexts: false,
    },
  }
}

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(label + ' 需要 JSON 对象')
  return value
}
function onlyKeys(value, keys, label) {
  for (const key of Object.keys(value))
    if (!keys.includes(key)) throw new Error(label + ' 包含未知字段：' + key)
}

export function normalizeTimezone(value) {
  if (value === '' || value == null) return ''
  if (typeof value !== 'string' || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(value.trim()))
    throw new Error('时区格式无效，示例：Asia/Shanghai')
  const timezone = value.trim()
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(0)
  } catch {
    throw new Error('无法识别的时区：' + timezone)
  }
  return timezone
}

export function normalizeLocale(value) {
  if (value === '' || value == null) return ''
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{2,32}$/.test(value.trim()))
    throw new Error('语言格式无效，示例：zh-CN 或 en-US')
  const input = value.trim().replace(/_/g, '-')
  let canonical
  try {
    canonical = Intl.getCanonicalLocales(input)[0]
  } catch {
    throw new Error('无法识别的语言：' + input)
  }
  if (!canonical || !/^[A-Za-z]{2,3}(-[A-Za-z]{4})?(-([A-Z]{2}|\d{3}))?$/.test(canonical))
    throw new Error('语言需包含语言代码，可选地区，例如 zh-CN、en-US')
  return canonical
}

// 语言标签拆成 [language, script, region]：zh-Hans-CN / zh-CN / zh / es-419。
function parts(locale) {
  const [language, ...rest] = locale.split('-')
  const region = rest.find((part) => /^([A-Z]{2}|\d{3})$/.test(part)) || ''
  return { language, region }
}

export function acceptLanguage(locale) {
  if (!locale) return ''
  const { language, region } = parts(locale)
  return region ? language + '-' + region + ',' + language : language
}

// Linux 下 Chrome 读取 LANG/LC_* 决定界面和默认语言；不在代码里写死任何地区。
export function localeEnv(locale) {
  if (!locale) return {}
  const { language, region } = parts(locale)
  const unix = region ? language + '_' + region : language
  return {
    LANG: unix + '.UTF-8',
    LANGUAGE: region ? unix + ':' + language : language,
    LC_MESSAGES: unix + '.UTF-8',
  }
}

// 将任意输入合并到 base 上并校验。空字符串表示跟随服务器环境。
export function normalizeSettings(input, base = defaultSettings()) {
  const value = object(input, '配置')
  onlyKeys(value, ['version', 'egress', 'identity'], '配置')
  const egress = { ...base.egress, ...object(value.egress ?? {}, 'egress') }
  onlyKeys(egress, ['mode', 'upstream'], 'egress')
  if (!MODES.includes(egress.mode)) throw new Error('不支持的出口模式：' + egress.mode)
  if (typeof egress.upstream !== 'string' || egress.upstream.length > 2048)
    throw new Error('上游代理地址无效')
  egress.upstream = egress.upstream.trim()
  let upstreamProtocol = ''
  if (egress.upstream) upstreamProtocol = parseProxyUrl(egress.upstream).protocol
  if (egress.mode === 'transparent' && upstreamProtocol === 'http')
    throw new Error('透明出口的 UDP（WebRTC、DNS）需要 SOCKS5 上游，请填写 socks5:// 或留空直连')

  const identity = { ...base.identity, ...object(value.identity ?? {}, 'identity') }
  onlyKeys(identity, ['timezone', 'locale', 'permissions', 'profileMode', 'leaseContexts'], 'identity')
  identity.timezone = normalizeTimezone(identity.timezone)
  identity.locale = normalizeLocale(identity.locale)
  if (!PROFILE_MODES.includes(identity.profileMode))
    throw new Error('不支持的 Profile 模式：' + identity.profileMode)
  if (typeof identity.leaseContexts !== 'boolean') identity.leaseContexts = !!identity.leaseContexts
  const permissions = { ...base.identity.permissions, ...object(identity.permissions ?? {}, 'permissions') }
  onlyKeys(permissions, PERMISSIONS, 'permissions')
  for (const name of PERMISSIONS) {
    if (!PERMISSION_VALUES.includes(permissions[name]))
      throw new Error('权限策略无效：' + name)
  }
  identity.permissions = Object.fromEntries(PERMISSIONS.map((name) => [name, permissions[name]]))

  return {
    version: 1,
    egress: { mode: egress.mode, upstream: egress.upstream },
    identity,
  }
}

// 持久 profile 使用固定目录；临时 profile 每次启动清空，退出即删除。
export function profilePath(dir, settings) {
  return join(dir, settings.identity.profileMode === 'ephemeral' ? 'profile-ephemeral' : 'profile')
}

export function loadSettings(dir) {
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    return normalizeSettings(raw)
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('出口与身份配置无效，已使用默认值：' + error.message)
    return defaultSettings()
  }
}

export function saveSettings(dir, settings) {
  const normalized = normalizeSettings(settings)
  const path = join(dir, 'settings.json')
  writeFileSync(path + '.tmp', JSON.stringify(normalized, null, 2), { mode: 0o600 })
  renameSync(path + '.tmp', path)
  return normalized
}

// 返回给前端的状态中隐藏上游口令（只给出是否已配置与打码后的地址）。
export function publicSettings(settings) {
  return {
    version: settings.version,
    egress: {
      mode: settings.egress.mode,
      upstreamConfigured: !!settings.egress.upstream,
      upstreamMasked: maskProxyValue(settings.egress.upstream),
    },
    identity: settings.identity,
  }
}

// 影响浏览器进程启动的字段；站点权限可以热应用。
export function launchFields(settings) {
  return {
    mode: settings.egress.mode,
    upstream: settings.egress.upstream,
    timezone: settings.identity.timezone,
    locale: settings.identity.locale,
    profileMode: settings.identity.profileMode,
  }
}

export function sameLaunch(a, b) {
  const x = launchFields(a),
    y = launchFields(b)
  return Object.keys(x).every((key) => x[key] === y[key])
}
