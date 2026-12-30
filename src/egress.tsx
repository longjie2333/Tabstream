import { useEffect, useState } from 'react'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { SettingsGroup, SettingsRow, SettingsSelect, SettingsSwitch } from '@/components/ui/settings-row'
import { ChevronLeft, Globe } from '@/lib/icons'

// 与 server/settings.js 的 publicSettings() 返回结构一致（口令只返回是否已配置与打码地址）。
type Settings = {
  version: number
  egress: { mode: 'policy-proxy' | 'transparent'; upstreamConfigured: boolean; upstreamMasked: string }
  identity: {
    timezone: string
    locale: string
    permissions: Record<'notifications' | 'geolocation' | 'camera' | 'microphone', 'deny' | 'allow'>
    profileMode: 'persistent' | 'ephemeral'
    leaseContexts: boolean
  }
}
type State = Settings & {
  activeMode: 'policy-proxy' | 'transparent'
  restartRequired: boolean
  transparent: { available: boolean; reason?: string; checked?: boolean }
}
type Patch = { egress?: { mode?: Settings['egress']['mode'] }; identity?: Partial<Settings['identity']> }

const permissionLabels: [keyof Settings['identity']['permissions'], string][] = [
  ['notifications', '通知'],
  ['geolocation', '位置'],
  ['camera', '摄像头'],
  ['microphone', '麦克风'],
]
const allowDeny = [
  { value: 'deny', label: '拒绝' },
  { value: 'allow', label: '允许' },
]

// 二级菜单「菜单 → 出口与身份」：出口模式、上游代理、时区/语言对齐、站点权限与 profile 隔离。
// 所有项保存在服务端 DATA_DIR/settings.json（/api/egress），不在代码里写死。
export function EgressSettings({ onBack }: { onBack: () => void }) {
  const [state, setState] = useState<State | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [upstream, setUpstream] = useState('')
  const [upstreamTouched, setUpstreamTouched] = useState(false)
  const [timezone, setTimezone] = useState('')
  const [locale, setLocale] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/egress', { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error('无法读取出口与身份配置')
        return res.json()
      })
      .then((data: State) => {
        setState(data)
        setTimezone(data.identity.timezone)
        setLocale(data.identity.locale)
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message || '加载失败')
      })
    return () => controller.abort()
  }, [])

  async function save(patch: Patch, options: { upstream?: string } = {}) {
    if (!state || pending) return
    setPending(true)
    setError('')
    const body = {
      // 上游代理只在用户改动后显式提交；不提交时后端保留原值。
      egress: {
        mode: patch.egress?.mode ?? state.egress.mode,
        ...(options.upstream !== undefined ? { upstream: options.upstream } : {}),
      },
      identity: patch.identity ? { ...state.identity, ...patch.identity } : state.identity,
    }
    try {
      const res = await fetch('/api/egress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '保存失败')
      setState(data)
      if (options.upstream !== undefined) {
        setUpstream('')
        setUpstreamTouched(false)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败')
    } finally {
      setPending(false)
    }
  }

  const header = (
    <div className="egress-head">
      <Button variant="ghost" size="sm" onClick={onBack} aria-label="返回菜单">
        <ChevronLeft />
        返回
      </Button>
      <strong>
        <Globe size={14} /> 出口与身份
      </strong>
    </div>
  )

  if (!state) {
    return (
      <div className="egress-panel">
        {header}
        <p className="egress-status" role="status">
          {error || '加载中…'}
        </p>
      </div>
    )
  }

  const transparent = state.transparent
  const identityDirty = timezone.trim() !== state.identity.timezone || locale.trim() !== state.identity.locale

  return (
    <div className="egress-panel">
      {header}
      <div className="egress-body">
        {state.restartRequired && (
          <p className="egress-notice" role="status">
            已保存。出口模式、上游代理、时区、语言或 Profile 模式的更改需要重启 Tabstream 服务后生效。
          </p>
        )}
        {error && (
          <p className="egress-error" role="alert">
            {error}
          </p>
        )}
        <SettingsGroup title="网络出口" description="浏览器流量从哪里出去。上游留空表示直连服务器网络。">
          <SettingsRow label="出口模式" description="策略代理即时生效；透明出口需要 Linux 上的 egressd">
            <SettingsSelect
              options={[
                { value: 'policy-proxy', label: '策略代理' },
                { value: 'transparent', label: '透明出口', disabled: !transparent.available },
              ]}
              value={state.egress.mode}
              disabled={pending}
              onValueChange={(mode) => save({ egress: { mode: mode as Settings['egress']['mode'] } })}
            />
          </SettingsRow>
          <SettingsRow
            label="上游代理"
            description={state.egress.upstreamConfigured ? '当前：' + state.egress.upstreamMasked : '未配置（直连）'}
          >
            <Input
              aria-label="上游代理地址"
              className="w-56"
              placeholder="socks5://user:pass@host:1080"
              value={upstream}
              onValueChange={(value) => {
                setUpstream(value)
                setUpstreamTouched(true)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && upstreamTouched) save({}, { upstream: upstream.trim() })
              }}
            />
          </SettingsRow>
          <SettingsRow
            label="保存上游代理"
            description={
              upstreamTouched
                ? upstream.trim()
                  ? '将通过上方填写的代理访问目标站点'
                  : '留空保存：清除上游代理，改为直连'
                : '支持 socks5://、socks5h:// 与 http://'
            }
          >
            <Button
              variant="secondary"
              size="sm"
              disabled={pending || !upstreamTouched}
              onClick={() => save({}, { upstream: upstream.trim() })}
            >
              保存代理
            </Button>
          </SettingsRow>
          {state.egress.mode === 'transparent' && !transparent.available && (
            <p className="egress-error" role="alert">
              透明出口不可用：{transparent.reason || '未安装 egressd'}
            </p>
          )}
        </SettingsGroup>

        <SettingsGroup
          title="身份环境"
          description="让浏览器的时区、语言与出口地区一致；留空跟随服务器。修改后需重启服务。"
        >
          <SettingsRow label="时区" description="IANA 时区，例如 Asia/Shanghai 或 America/Los_Angeles">
            <Input
              aria-label="时区"
              className="w-56"
              placeholder="跟随服务器"
              value={timezone}
              onValueChange={setTimezone}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && identityDirty) save({ identity: { timezone: timezone.trim(), locale: locale.trim() } })
              }}
            />
          </SettingsRow>
          <SettingsRow label="语言" description="BCP 47 语言标签，例如 zh-CN 或 en-US">
            <Input
              aria-label="语言"
              className="w-56"
              placeholder="跟随服务器"
              value={locale}
              onValueChange={setLocale}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && identityDirty) save({ identity: { timezone: timezone.trim(), locale: locale.trim() } })
              }}
            />
          </SettingsRow>
          <SettingsRow label="应用时区与语言" description="同时作用于 Intl、Accept-Language 与浏览器界面语言">
            <Button
              variant="secondary"
              size="sm"
              disabled={pending || !identityDirty}
              onClick={() => save({ identity: { timezone: timezone.trim(), locale: locale.trim() } })}
            >
              应用
            </Button>
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup
          title="站点权限"
          description="浏览器层面的默认权限：页面原生的通知/定位/摄像头/麦克风 API 直接得到对应结果，不改写页面脚本。即时生效。"
        >
          {permissionLabels.map(([name, label]) => (
            <SettingsRow key={name} label={label}>
              <SettingsSelect
                options={allowDeny}
                value={state.identity.permissions[name]}
                disabled={pending}
                onValueChange={(value) =>
                  save({ identity: { permissions: { ...state.identity.permissions, [name]: value } } })
                }
              />
            </SettingsRow>
          ))}
        </SettingsGroup>

        <SettingsGroup title="Profile 隔离" description="不同会话之间是否共用 Cookie、存储与指纹。">
          <SettingsRow
            label="Profile 模式"
            description={state.identity.profileMode === 'ephemeral' ? '每次启动清空，不保留登录态' : '跨重启持久保存'}
          >
            <SettingsSelect
              options={[
                { value: 'persistent', label: '持久' },
                { value: 'ephemeral', label: '临时' },
              ]}
              value={state.identity.profileMode}
              disabled={pending}
              onValueChange={(value) => save({ identity: { profileMode: value as Settings['identity']['profileMode'] } })}
            />
          </SettingsRow>
          <SettingsRow
            label="租约上下文隔离"
            description="每个新租约使用清空后的临时 profile，避免上一个会话的 Cookie 带到下一个会话"
          >
            <SettingsSwitch
              checked={state.identity.leaseContexts}
              disabled={pending}
              onCheckedChange={(checked) => save({ identity: { leaseContexts: checked } })}
            />
          </SettingsRow>
        </SettingsGroup>
      </div>
    </div>
  )
}
