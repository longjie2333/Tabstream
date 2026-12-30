import { useEffect, useRef, useState } from 'react'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import {
  SettingsGroup,
  SettingsRow,
  SettingsSelect,
  SettingsSwitch,
  useSaveStatus,
} from '@/components/ui/settings-row'
import { ErrorState } from '@/components/ui/error-state'
import { ScrollArea } from '@/components/ui/scroll-area'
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
const modeNames = { 'policy-proxy': '策略代理', transparent: '透明出口' }

// 二级菜单「菜单 → 出口与身份」：出口模式、上游代理、时区/语言对齐、站点权限与 profile 隔离。
// 所有项保存在服务端 DATA_DIR/settings.json（/api/egress），不在代码里写死。
export function EgressSettings({ onBack }: { onBack: () => void }) {
  const [state, setState] = useState<State | null>(null)
  const [error, setError] = useState('')
  const [revision, reload] = useState(0)
  const [upstream, setUpstream] = useState<string | null>(null)
  const [timezone, setTimezone] = useState('')
  const [locale, setLocale] = useState('')
  const [saveKey, setSaveKey] = useState('')
  const [saveError, setSaveError] = useState('')
  const saving = useRef(false)
  const saveStatus = useSaveStatus()
  const pending = saveStatus.status === 'saving'

  useEffect(() => {
    const controller = new AbortController()
    setError('')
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
  }, [revision])

  function save(key: string, patch: Patch, options: { upstream?: string } = {}) {
    if (!state || saving.current || pending) return
    saving.current = true
    setSaveKey(key)
    setSaveError('')
    const body = {
      // 上游代理只在用户改动后显式提交；不提交时后端保留原值。
      egress: {
        mode: patch.egress?.mode ?? state.egress.mode,
        ...(options.upstream !== undefined ? { upstream: options.upstream } : {}),
      },
      identity: patch.identity ? { ...state.identity, ...patch.identity } : state.identity,
    }
    const request = (async () => {
      try {
        const res = await fetch('/api/egress', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || '保存失败，请重试')
        setState(data)
        if (options.upstream !== undefined) {
          // Keep edits made while this request was in flight. null means the field is untouched.
          setUpstream((current) => (current === upstream ? null : current))
        }
      } catch (e) {
        setSaveError(e instanceof Error ? e.message : '保存失败，请重试')
        throw e
      } finally {
        saving.current = false
      }
    })()
    saveStatus.track(request, () => save(key, patch, options))
  }

  function feedback(key: string) {
    return {
      status: saveKey === key ? saveStatus.visible : ('idle' as const),
      errorText: saveError,
      onRetry: saveKey === key && saveStatus.canRetry ? saveStatus.retry : undefined,
    }
  }

  const header = (
    <div className="egress-head">
      <Button variant="ghost" size="sm" leadingIcon={<ChevronLeft />} onClick={onBack} aria-label="返回菜单">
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
        {error ? (
          <ErrorState
            className="m-3"
            heading={error}
            retryLabel="重试"
            onRetry={() => reload((value) => value + 1)}
          />
        ) : (
          <p className="egress-status" role="status">
            加载中…
          </p>
        )}
      </div>
    )
  }

  const transparent = state.transparent
  const identityDirty = timezone.trim() !== state.identity.timezone || locale.trim() !== state.identity.locale

  return (
    <div className="egress-panel">
      {header}
      <ScrollArea className="egress-scroll" contentClassName="egress-body" aria-label="出口与身份设置">
        {state.restartRequired && (
          <p className="egress-notice" role="status">
            配置已保存，重启 Tabstream 服务后生效。
          </p>
        )}
        <SettingsGroup title="网络出口" description="更改出口模式与上游代理后需重启服务。">
          <SettingsRow
            label="出口模式"
            description={'当前使用' + modeNames[state.activeMode]}
            {...feedback('mode')}
          >
            <SettingsSelect
              options={[
                { value: 'policy-proxy', label: '策略代理' },
                { value: 'transparent', label: '透明出口', disabled: !transparent.available },
              ]}
              value={state.egress.mode}
              disabled={pending}
              onValueChange={(mode) => save('mode', { egress: { mode: mode as Settings['egress']['mode'] } })}
            />
          </SettingsRow>
          <SettingsRow
            label="上游代理"
            className="egress-field"
            description={
              upstream === ''
                ? '留空保存将清除代理，改为直连'
                : state.egress.upstreamConfigured
                  ? '已保存 ' + state.egress.upstreamMasked
                  : '支持 socks5://、socks5h:// 与 http://'
            }
            {...feedback('upstream')}
          >
            <div className="egress-proxy-controls">
              <Input
                aria-label="上游代理地址"
                className="min-w-0 flex-1"
                placeholder="socks5://user:pass@host:1080"
                value={upstream ?? ''}
                onValueChange={setUpstream}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && upstream !== null)
                    save('upstream', {}, { upstream: upstream.trim() })
                }}
              />
              <Button
                variant="secondary"
                size="sm"
                loading={pending && saveKey === 'upstream'}
                disabled={pending ? saveKey !== 'upstream' : upstream === null}
                onClick={() => save('upstream', {}, { upstream: upstream?.trim() ?? '' })}
              >
                保存代理
              </Button>
            </div>
          </SettingsRow>
          {state.egress.mode === 'transparent' && !transparent.available && (
            <p className="egress-error" role="alert">
              透明出口不可用：{transparent.reason || '未安装 egressd'}
            </p>
          )}
        </SettingsGroup>

        <SettingsGroup title="身份环境" description="留空跟随服务器，更改后需重启服务。">
          <SettingsRow label="时区" description="IANA 时区">
            <Input
              aria-label="时区"
              className="w-56"
              placeholder="跟随服务器"
              value={timezone}
              onValueChange={setTimezone}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && identityDirty)
                  save('identity', { identity: { timezone: timezone.trim(), locale: locale.trim() } })
              }}
            />
          </SettingsRow>
          <SettingsRow label="语言" description="BCP 47 标签">
            <Input
              aria-label="语言"
              className="w-56"
              placeholder="跟随服务器"
              value={locale}
              onValueChange={setLocale}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && identityDirty)
                  save('identity', { identity: { timezone: timezone.trim(), locale: locale.trim() } })
              }}
            />
          </SettingsRow>
          <SettingsRow label="应用时区与语言" {...feedback('identity')}>
            <Button
              variant="secondary"
              size="sm"
              loading={pending && saveKey === 'identity'}
              disabled={pending ? saveKey !== 'identity' : !identityDirty}
              onClick={() =>
                save('identity', { identity: { timezone: timezone.trim(), locale: locale.trim() } })
              }
            >
              应用
            </Button>
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup title="站点权限" description="更改后即时生效。">
          {permissionLabels.map(([name, label]) => (
            <SettingsRow key={name} label={label} {...feedback(name)}>
              <SettingsSelect
                options={allowDeny}
                value={state.identity.permissions[name]}
                disabled={pending}
                onValueChange={(value) =>
                  save(name, { identity: { permissions: { ...state.identity.permissions, [name]: value } } })
                }
              />
            </SettingsRow>
          ))}
        </SettingsGroup>

        <SettingsGroup title="Profile 隔离">
          <SettingsRow
            label="Profile 模式"
            description={
              state.identity.profileMode === 'ephemeral' ? '每次启动清空，不保留登录态' : '跨重启持久保存'
            }
            {...feedback('profile')}
          >
            <SettingsSelect
              options={[
                { value: 'persistent', label: '持久' },
                { value: 'ephemeral', label: '临时' },
              ]}
              value={state.identity.profileMode}
              disabled={pending}
              onValueChange={(value) =>
                save('profile', { identity: { profileMode: value as Settings['identity']['profileMode'] } })
              }
            />
          </SettingsRow>
          <SettingsRow
            label="租约上下文隔离"
            description="新租约使用独立的临时 Profile"
            {...feedback('lease')}
          >
            <SettingsSwitch
              checked={state.identity.leaseContexts}
              disabled={pending}
              onCheckedChange={(checked) => save('lease', { identity: { leaseContexts: checked } })}
            />
          </SettingsRow>
        </SettingsGroup>
      </ScrollArea>
    </div>
  )
}
