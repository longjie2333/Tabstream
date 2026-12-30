# Tabstream

单实例远程 Chromium。Linux 下由 `xvfb-run` 为有头 Chromium 自动分配独立的 X11 显示器和 Xauthority，屏幕为 1920 × 1080、24 位色，仅监听本机 Unix 套接字。没有窗口管理器或桌面面板，Chrome 以真实窗口运行，`_NET_WORKAREA` 标记可用区域，窗口尺寸与页面缩放通过浏览器原生接口调整。Node.js 通过 CDP 控制页面，前端通过 WebSocket 接收当前标签的画面。网页视口随客户端尺寸和缩放调整。支持 H.264 和 JPEG，自动模式会检查 WebCodecs 能力。

CDP 只使用 `Page`、`Network`、`Log`、`Input`、`Target`、`Browser`、`Emulation` 等常规域，不启用 `Runtime`、`Inspector`、`Fetch`，也不注入脚本或绑定对象。调试端口固定为 `CDP_PORT`（默认 9222）并只监听 `127.0.0.1`，`navigator.webdriver` 为 `false`。读取页面状态和查找均在独立的隔离世界（isolated world）中执行，页面主世界看不到相关全局对象。

## 安装与升级

在 Debian 或 Ubuntu 上，从项目目录运行以下命令。脚本优先使用已有的 `dist/index.html`，缺少产物时会在服务器构建。修改过前端后，请先执行 `npm ci` 和 `npm run build` 更新已有产物。

```bash
sudo bash scripts/install.sh
sudo systemctl status tabstream
sudo cat /etc/tabstream/token
```

在服务器上访问 <http://127.0.0.1:8787/> 并输入令牌。首次访问也可以使用 `/?token=<令牌>`，服务器换发 30 天 Cookie 并跳转至根路径。公网使用支持 WebSocket 的 HTTPS 反向代理，保留原始 Host，覆盖 X-Forwarded-Proto 为 https，并在代理日志中省略查询参数。代理目标为 `127.0.0.1:8787`，CDP 在 `127.0.0.1:9222`。普通公网 HTTP 下浏览器一般使用 JPEG，剪贴板 API 也受安全上下文限制。

重复运行安装脚本会升级程序，核验健康检查、PID 和启动时间。程序在 `/opt/tabstream/app`，配置在 `/etc/tabstream/env`，默认数据目录为 `/var/lib/tabstream`。配置项包括 `HOST`、`PORT`、`CDP_PORT`、`CHROME`、`DATA_DIR` 和 `TOKEN_FILE`。安装了 cloudflared 且已有 `/etc/tabstream/cloudflared.yml` 时，脚本会注册隧道服务。缺少 systemd 时使用 nohup，并在有 cron 的环境中写入开机任务。

安装脚本还会为透明出口创建 `tabstream-chrome` 系统用户、下载 tun2socks、安装 `scripts/egressd.sh` 并注册 `tabstream-egress.service`（以 root 运行 `server/egressd.js`，控制套接字为 `/run/tabstream-egress/ctl.sock`）。安装结束时打印“透明出口：可用/不可用”。透明出口依赖 `ip`、`iptables`/`ip6tables`、`xprop`（`x11-utils`）和 tun2socks，缺失时仍可使用策略代理模式。卸载脚本会停止该服务并清理 `tun0`、路由表 100、`ip rule` 与带 `tabstream-egress` 注释的防火墙规则。

卸载执行 `sudo bash /opt/tabstream/uninstall.sh`。配置、令牌、Profile、会话和传输文件保留在配置与数据目录。

## 访问策略

安装和升级时，脚本在 `/etc/tabstream/env` 中设置 `ACCESS_POLICY=/etc/tabstream/access.json`，已有配置会保留。直接运行时默认读取 `server/access.json`。默认策略允许公网 HTTP、HTTPS，拒绝内网及保留地址。以下示例仅允许通过指定域名和端口访问一个内部网段，同时限制部分公网访问。

```json
{
  "defaultAction": "allow",
  "rules": [
    {
      "name": "内部文档",
      "domains": ["docs.example.internal"],
      "networks": ["10.20.4.0/24", "fd12:3456::/48"],
      "protocols": ["https"],
      "ports": [443, "8443-8445"],
      "action": "allow",
      "message": "内部文档访问已放行"
    },
    {
      "name": "限制站点",
      "domains": ["example.net", "*.example.net"],
      "action": "deny",
      "message": "该站点已被管理员停用"
    },
    {
      "name": "限制地址",
      "networks": ["192.0.2.10-192.0.2.30", "2001:db8::8"],
      "action": "deny",
      "message": "目标地址位于受限范围"
    },
    {
      "name": "仅 HTTPS",
      "protocols": ["http"],
      "action": "deny",
      "message": "请使用 HTTPS 访问"
    }
  ]
}
```

- 每条规则需要唯一的 `name`、`action` 和至少一个匹配条件。不同条件同时满足，同一数组任一项满足。按顺序取首个命中项，未命中时使用 `defaultAction` 和可选的 `defaultMessage`。将默认动作设为 `deny` 可以只放行指定站点及其资源域名。
- `domains` 支持精确域名和 `*.example.org` 形式的各级子域，根域需单列。`networks` 接受 IPv4、IPv6、CIDR 和同族闭区间。IPv4 映射地址按 IPv4 匹配。`ports` 接受整数和闭区间字符串。`protocols` 支持 `http`、`https`，代理将 CONNECT 隧道按 HTTPS 处理。
- 每个 DNS 结果都要通过校验，代理使用已校验的地址连接。RFC 1918 私网、IPv6 ULA 和 `.local`、`.internal` 域名需要显式匹配带 `networks` 的允许规则。回环、链路本地、云元数据和其他保留地址仍受内置保护。
- 访问策略覆盖页面导航、重定向、通过代理建立的资源连接、图标及搜索建议。拒绝时主页面显示 `message`，子资源拒绝及带提示的放行记录在“菜单 → 访问诊断”。

修改后先用服务账号校验文件，再重启。配置无效时服务启动会失败。安装脚本在停止旧实例前执行校验。

```bash
sudo -u tabstream env ACCESS_POLICY=/etc/tabstream/access.json /opt/tabstream/runtime/bin/node /opt/tabstream/app/server/policy.js && sudo systemctl restart tabstream
```

## 出口与身份

“菜单 → 出口与身份”集中设置浏览器对外呈现的网络与身份环境，设置保存在数据目录的 `settings.json`，不再写死在代码里。也可以通过 `GET /api/egress` 读取、`POST /api/egress` 修改（字段同界面，见下方 Agent API）。

- **网络出口**：`策略代理`（默认，跨平台）或 `透明出口`（仅 Linux）。两者都可以填写上游代理 `socks5://`、`socks5h://` 或 `http://`（可含用户名口令，读取时只返回掩码）。上游地址为空时直连。上游口令不回显：提交时不带 `upstream` 字段则保留原值，传空字符串清除。
- **策略代理模式**：Chrome 通过 `--proxy-server` 使用本机策略代理，代理先按“访问策略”校验域名与解析地址，再经上游代理隧道（HTTP CONNECT 或 SOCKS5）连接目标 IP。启用上游时 DNS 查询也经上游的 TCP 53 完成。此模式会带有代理相关启动参数，作为兜底。
- **透明出口模式**：Chrome 以 `tabstream-chrome` 用户运行，不传 `--proxy-server`、不传 `--force-webrtc-ip-handling-policy`。root 守护进程 `server/egressd.js` 负责：
  - 用 `ip tuntap` 创建 `tun0`，`ip rule` 按 Chrome 的 UID 把默认路由指向路由表 100，`tun2socks`（`-fwmark 0x5453`，自身流量带 `SO_MARK` 绕过规则）把 TCP/UDP 转给上游 `socks5://`/`http://`，未配置上游时为 `direct://`；
  - `iptables` 把 Chrome UID 的 53 端口 DNAT 到本机 DNS 转发器，拒绝该 UID 访问回环、私网及保留网段，`ip6tables` 拒绝该 UID 的 IPv6；
  - 本机 DNS 转发器（UDP/TCP `127.0.0.1` 随机端口）经上游或系统解析器查询，并用访问策略校验应答，命中拒绝规则时返回 NXDOMAIN 并记入访问诊断；
  - 以 `tabstream-chrome` 身份启动 `xvfb-run` 和 Chrome，Profile 位于 `/var/lib/tabstream-chrome/profile`，扩展先复制到 `/run/tabstream-egress/stage-<token>/` 只读目录。
- **身份环境**：时区和语言通过可搜索选择框设置，选中后自动保存，可选“跟随服务器”。时区支持 IANA 名称搜索，语言支持中文名称和 BCP 47 代码搜索，已有配置保留显示。语言同时设置 `--accept-lang`、`LANG`/`LANGUAGE`/`LC_MESSAGES`，浏览器界面语言与 `Accept-Language` 随之对齐。
- **站点权限**：通知、地理位置、摄像头、麦克风四项，默认全部拒绝。通过 `Browser.setPermission` 设为浏览器级默认值，页面内 `Notification.permission`、`navigator.permissions.query` 与请求结果都会反映该设置。
- **Profile 隔离**：`持久`（默认）或 `临时`（每次启动清空 Profile）；`租约上下文隔离` 开启后，每次新租约都会以临时 Profile 重启浏览器，不同租约之间不共享 Cookie、存储与登录态。

权限与租约上下文隔离修改后立即对当前浏览器生效。出口模式、上游代理、时区、语言和 Profile 模式旁的星号表示更改后需要重启浏览器。保存后点击页头“重启”应用设置，按钮在有待应用配置时高亮。重启期间暂停控制操作，完成后恢复标签、历史和收藏。启动失败时尝试恢复原设置，页面保留错误和重试入口。临时 Profile 会清空登录态。在 macOS 等非 Linux 环境选择透明出口会返回“透明出口不可用”。

## 访问诊断

打开“菜单 → 访问诊断”查看浏览器版本、显示环境、当前页 Cookie 开关和本地存储可读性，以及当前出口模式、时区和语言。点击刷新读取最新数据。诊断记录覆盖全部标签，包含策略命中、被拒绝的解析地址、DNS、连接及 TLS 错误、HTTP 错误、网站验证及可用的 Ray ID。由于不再启用 `Runtime` 域，诊断不包含页面脚本异常。近两秒内连续重复的事件合并计数。仅在内存中保留最近 100 条，重启清空。网址仅记录来源，省略路径、查询、Cookie 和请求正文。

## 界面

- 单击标签切换页面。当前标签展开显示连接状态和网址或搜索词。通过地址栏或首页搜索后，再次单击当前标签或按 Ctrl+L 可直接编辑原搜索词。直接打开链接时显示完整网址。按 Enter 前往，按 Esc 或移开焦点取消编辑。双击顶部空白处会新建标签并聚焦输入框。
- 点击右上角的延迟数值查看性能统计。帧龄记录最近一帧从捕获到绘制的估计耗时，静止后帧率和媒体码率会回落至 0。
- 打开菜单即可调整传输模式、画质、页面缩放和滚动预测，也可查找页面内容或查看历史记录。历史记录按最近访问时间去重，最多 200 条。删除会同步更新地址建议。旧版仅含网址的记录归入“更早”。“出口与身份”为二级菜单，点“返回菜单”回到主菜单。
- 页面内点击 `mailto:`、`javascript:`、`data:` 等非 HTTP(S) 链接会被拦截并提示“已阻止非 HTTP(S) 链接”。标签页崩溃会提示并记入访问诊断。
- 权限请求不再弹出页面内对话框，结果由“出口与身份 → 站点权限”决定。
- 点击远程网页的文件选择框后，可在上传窗口选择、粘贴或拖入文件。窗口沿用网页的单选、多选和文件类型限制，默认单选且允许所有类型。上传进度按文件显示。直接拖到页面时使用第一个可用的文件框。
- “下载”列出下载任务。已完成的下载随会话保存，点击文件可保存到本机。删除下载会取消进行中的任务并删除服务器上的文件。
- 在“收藏夹”中收藏或取消收藏当前页，Ctrl+D 可直接收藏。进入文件夹后可继续新建子文件夹。拖动收藏或文件夹可排序，拖到文件夹中央可移入，拖到返回按钮可移出。聚焦拖动手柄后可用上下键排序。编辑时可更改名称、网址和所在文件夹。搜索覆盖全部层级，收藏独立于历史记录保存在服务端。

## 本机通行密钥

> [!IMPORTANT]
> **个人设备可能无法使用通行密钥透传。** 本机浏览器会在注册或登录时检查 Tabstream 的 HTTPS 来源是否获准使用 WebAuthn 远程桌面功能。Edge 要求用户符合组织关联条件。实测在未关联组织的 Edge 156 配置文件中，即使策略页显示“确定”、Tabstream 开关可用，浏览器仍拒绝了 [webauthn.io](https://webauthn.io/) 的注册和登录请求。
>
> 当浏览器明确拒绝使用 `remoteDesktopClientOverride` 时，Tabstream 会暂停当前页面的透传。请在“菜单 → 访问诊断”查看原因，核对下方的来源策略和账号的组织关联，获得授权后刷新 Tabstream 页面再试。

通过 HTTPS 访问 Tabstream，在“菜单 → 本机通行密钥”打开开关，再到远程网站点击“使用通行密钥登录”或“创建通行密钥”。本机浏览器会根据网站要求和设备能力提供已保存的 Passkey、Windows Hello（指纹、人脸或 PIN）或 USB FIDO2 安全密钥。开关默认关闭，按本机浏览器保存。私钥和生物特征保留在本机或认证器中。

- 服务端使用支持加载解压扩展的 Chromium 或 Chrome for Testing。安装脚本随服务部署 `server/webauthn`，启动时自动加载，电脑端无需安装扩展。升级前执行 `npm run build` 更新已有前端产物。
- 本机使用支持 WebAuthn 远程桌面策略的 Chrome 或 Edge（桌面版 137 及以上）。管理员需将 **Tabstream 自身的完整 HTTPS 来源**（如 `https://tabs.example.com`，非默认端口也要写入）加入 `WebAuthenticationRemoteDesktopAllowedOrigins` 列表，只授权信任的实例。策略不接受通配符。重启浏览器后，在 `chrome://policy` 或 `edge://policy` 核对策略是否已加载。[Chrome 策略说明](https://chromeenterprise.google/policies/#WebAuthenticationRemoteDesktopAllowedOrigins) · [Edge 策略说明](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-browser-policies/webauthenticationremotedesktopallowedorigins)
- 请求仅发给当前持有控制权的客户端，要求远程 HTTPS 网页的来源与活动标签一致。跨源嵌入页面和登录框自动建议（conditional UI）暂不支持。切换标签、载入新文档、断开连接、移交控制权或 Agent 接管时会取消进行中的验证。

Chromium 上游从 M160 起默认启用 WebAuthn 远程桌面设备级策略支持。新版 Chrome 和 Edge 在个人设备上的实际透传效果尚未验证。[Chromium 特性定义](https://github.com/chromium/chromium/blob/161.0.8219.4/device/fido/public/features.cc) · [授权逻辑](https://github.com/chromium/chromium/blob/161.0.8219.4/chrome/browser/webauthn/chrome_web_authentication_delegate_base.cc)

## Agent API

所有请求使用 `Authorization: Bearer <令牌>` 或登录 Cookie。JSON 请求使用 `Content-Type: application/json`。

| 请求 | 用途 |
| --- | --- |
| `GET /api/health` | 返回 ok、cdp、display、pid、started，以及当前出口模式 `egress` 和透明出口可用性 `egressInfo` |
| `GET /api/egress` | 读取出口与身份设置（上游口令只返回掩码）、当前生效模式 `activeMode`、`restartRequired` 与透明出口状态 |
| `POST /api/egress` | 修改出口与身份设置，字段为 `egress:{mode,upstream?}` 和 `identity:{timezone,locale,permissions,profileMode,leaseContexts}`；校验失败返回 400 和中文错误信息 |
| `POST /api/restart` | 使用已保存的设置重启浏览器，成功后返回与 `GET /api/egress` 相同的状态。网页请求携带当前控制端的 `X-Client`，也可使用 Bearer 令牌。存在 Agent 租约时返回 409，并发重启合并为一次，启动失败返回 503 |
| `GET /api/diagnostics` | 获取浏览器、当前页存储状态、出口与时区语言和最近访问事件 |
| `GET /api/tabs` | 获取标签、活动 ID、下载和待处理弹窗 |
| `GET /api/screenshot` | 活动页面 PNG |
| `POST /api/lease` | 发送 `{}` 获取 lease，后续控制请求携带 `X-Lease: <lease>` |
| `POST /api/action` | 发送一个动作，成功请求续租 60 秒 |
| `POST /api/upload?name=sample.txt` | 将原始文件字节流上传到活动页面的文件框，需要租约 |
| `GET /api/download/<guid>` | 取回状态为 completed 的文件 |

动作示例，每行是一个独立的请求体。

```jsonl
{"type":"new","url":"https://example.org/"}
{"type":"activate","id":"<标签 ID>"}
{"type":"navigate","url":"https://example.org/"}
{"type":"mouse","event":"mousePressed","button":"left","x":60,"y":20,"clickCount":1}
{"type":"mouse","event":"mouseReleased","button":"left","x":60,"y":20,"clickCount":1}
{"type":"text","text":"中文输入"}
{"type":"find","query":"Example","step":1}
{"type":"answer","id":"<弹窗 ID>","accept":true,"value":"确认"}
{"type":"close","id":"<标签 ID>"}
```

携带租约向 `POST /api/lease` 发送 `{"release":true}` 释放控制权。用户接管或租约过期后，旧租约的控制请求返回 409。

## 开发与验收

本地构建需要 Node.js 22.12+。在 Linux 上启动还需要 Chromium、xvfb、xauth 和带 libx264 的 FFmpeg。请以普通用户运行 `npm start`。`npm test` 包含 `tests/egress.test.js`，覆盖上游代理（HTTP CONNECT 与 SOCKS5）、DNS 线格式与转发器、设置校验与持久化、防火墙规则与启动参数、`Browser.attach` 不启用敏感 CDP 域以及浏览器级权限设置。

```bash
npm ci
npm run build
npm test
```

在专用 systemd 测试机上运行 `sudo bash tests/install.sh` 可连续部署两次，核对 PID、启动时间、令牌、Profile 目录、权限与端口。

浏览器回归通过本地 Edge 和 Playwright 运行。它会清空测试历史、关闭测试标签并重启测试服务。请使用独立的 `tabstream-check-*` 单元、数据目录、令牌和 CDP 端口。测试主机需要能通过 SSH 执行 systemctl 和 `/opt/tabstream/runtime/bin/node`。将 TEST_URL 指向测试实例的 HTTP 或 HTTPS 入口。

```powershell
$env:TEST_HOST='dev'
$env:TEST_URL='http://127.0.0.1:8788'
$env:TEST_UNIT='tabstream-check-ui'
$env:TEST_TOKEN_FILE='/var/lib/tabstream/check-ui/token'
$env:TEST_CDP_PORT='9223'
npm run acceptance
$env:TEST_WEBCODECS='1'
npm run acceptance
```

第二轮在测试浏览器中将指定来源视为安全上下文，以验证 H.264 解码。测试夹具通过测试机本地 CDP 注入 example.org 的测试标签，覆盖快速切换、输入、文件、对话框、预测滚动、重连和重启恢复。
