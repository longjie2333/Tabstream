# Tabstream

单实例远程 Chromium。Node.js 通过 CDP 控制页面，前端通过 WebSocket 接收当前标签的画面。支持 H.264 和 JPEG，自动模式会检查 WebCodecs 能力。

## 安装与升级

在 Debian 或 Ubuntu 上，从项目目录运行以下命令。脚本优先使用已有的 `dist/index.html`，缺少产物时会在服务器构建。修改过前端后，请先执行 `npm ci` 和 `npm run build` 更新已有产物。

```bash
sudo bash scripts/install.sh
sudo systemctl status tabstream
sudo cat /etc/tabstream/token
```

在服务器上访问 <http://127.0.0.1:8787/> 并输入令牌。首次访问也可以使用 `/?token=<令牌>`，服务器换发 30 天 Cookie 并跳转至根路径。公网使用支持 WebSocket 的 HTTPS 反向代理，保留原始 Host，覆盖 X-Forwarded-Proto 为 https，并在代理日志中省略查询参数。代理目标为 `127.0.0.1:8787`，CDP 在 `127.0.0.1:9222`。普通公网 HTTP 下浏览器一般使用 JPEG，剪贴板 API 也受安全上下文限制。

重复运行安装脚本会升级程序，核验健康检查、PID 和启动时间。程序在 `/opt/tabstream/app`，配置在 `/etc/tabstream/env`，默认数据目录为 `/var/lib/tabstream`。配置项包括 `HOST`、`PORT`、`CDP_PORT`、`CHROME`、`DATA_DIR` 和 `TOKEN_FILE`。安装了 cloudflared 且已有 `/etc/tabstream/cloudflared.yml` 时，脚本会注册隧道服务。缺少 systemd 时使用 nohup，并在有 cron 的环境中写入开机任务。

卸载执行 `sudo bash /opt/tabstream/uninstall.sh`。配置、令牌、Profile、会话和传输文件保留在配置与数据目录。

## 界面

- 单击标签切换页面。当前标签展开显示连接状态和网址或搜索词。通过地址栏或首页搜索后，再次单击当前标签或按 Ctrl+L 可直接编辑原搜索词。直接打开链接时显示完整网址。按 Enter 前往，按 Esc 或移开焦点取消编辑。双击顶部空白处会新建标签并聚焦输入框。
- 点击右上角的延迟数值查看性能统计。帧龄记录最近一帧从捕获到绘制的估计耗时，静止后帧率和媒体码率会回落至 0。
- 打开菜单即可调整传输模式、画质、页面缩放和滚动预测，也可查找页面内容或查看历史记录。历史记录按最近访问时间去重，最多 200 条。删除会同步更新地址建议。旧版仅含网址的记录归入“更早”。
- 点击远程网页的文件选择框后，可在上传窗口选择、粘贴或拖入文件。窗口沿用网页的单选、多选和文件类型限制，默认单选且允许所有类型。上传进度按文件显示。直接拖到页面时使用第一个可用的文件框。
- “下载”列出下载任务。已完成的下载随会话保存，点击文件可保存到本机。删除下载会取消进行中的任务并删除服务器上的文件。
- 在“收藏夹”中收藏或取消收藏当前页，Ctrl+D 可直接收藏。进入文件夹后可继续新建子文件夹。拖动收藏或文件夹可排序，拖到文件夹中央可移入，拖到返回按钮可移出。聚焦拖动手柄后可用上下键排序。编辑时可更改名称、网址和所在文件夹。搜索覆盖全部层级，收藏独立于历史记录保存在服务端。

## Agent API

所有请求使用 `Authorization: Bearer <令牌>` 或登录 Cookie。JSON 请求使用 `Content-Type: application/json`。

| 请求 | 用途 |
| --- | --- |
| `GET /api/health` | 返回 ok、cdp、pid 和 started |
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

本地构建需要 Node.js 22.12+。在 Linux 上启动还需要 Chromium 和带 libx264 的 FFmpeg。请以普通用户运行 `npm start`。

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
