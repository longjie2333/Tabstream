#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $EUID == 0 ]] || { echo '请使用 sudo bash scripts/install.sh'; exit 1; }
root=/opt/tabstream
etc=/etc/tabstream
data=/var/lib/tabstream
runtime=$root/runtime
export PATH="$runtime/bin:$PATH"
export DEBIAN_FRONTEND=noninteractive
umask 022
mkdir -p "$runtime"
exec 9>"$root/install.lock"
flock -n 9 || { echo '安装已在运行'; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
. /etc/os-release
if ! command -v xvfb-run >/dev/null || ! command -v xauth >/dev/null || ! command -v Xvfb >/dev/null || ! command -v xprop >/dev/null;then
 apt-get update -qq
 apt-get install -y --no-install-recommends xvfb xauth x11-utils
fi
if [[ ! -e $runtime/deps-$VERSION_ID ]]; then
 apt-get update -qq
 apt-get install -y --no-install-recommends curl openssl ca-certificates xz-utils ffmpeg fonts-liberation fonts-noto-cjk fonts-dejavu-core iproute2 iptables unzip
 if [[ $ID == debian ]]; then
  apt-get install -y --no-install-recommends chromium chromium-sandbox
 else
  # Ubuntu's chromium-browser package delegates to snap (unavailable in containers).
  sound=libasound2
  if dpkg --compare-versions "$VERSION_ID" ge 24.04; then sound=libasound2t64; fi
  apt-get install -y --no-install-recommends libgtk-3-0 libnss3 libgbm1 "$sound" libxss1 libatk-bridge2.0-0 libxdamage1 libxrandr2 libxcomposite1 libxkbcommon0 libcups2 libdrm2
 fi
 touch "$runtime/deps-$VERSION_ID"
fi
arch=$(dpkg --print-architecture)
case "$arch" in amd64) cpu=x64;; arm64) cpu=arm64;; *) echo '不支持的架构';exit 1;; esac
if ! node -e 'const [major,minor]=process.versions.node.split(".").map(Number);if(major<22||(major===22&&minor<12))process.exit(1)' 2>/dev/null || ! command -v npm >/dev/null; then
 dist=https://nodejs.org/dist/latest-v22.x
 curl --retry 3 -fsSL "$dist/SHASUMS256.txt" -o "$work/sums"
 grep -- "-linux-$cpu.tar.xz$" "$work/sums" >"$work/check"
 pkg=$(awk '{print $2}' "$work/check")
 curl --retry 3 -fsSL "$dist/$pkg" -o "$work/$pkg"
 (cd "$work" && sha256sum -c check)
 tar xf "$work/$pkg" --strip-components=1 -C "$runtime"
fi
chrome=$(command -v chromium || true)
if [[ -z $chrome ]]; then
 [[ $arch == amd64 ]] || { echo '请安装原生 Chromium';exit 1; }
 chrome=$runtime/chrome-linux64/chrome
 if [[ ! -x $chrome ]];then
  version=$(curl --retry 3 -fsSL https://googlechromelabs.github.io/chrome-for-testing/LATEST_RELEASE_STABLE)
  curl --retry 3 -fsSL "https://storage.googleapis.com/chrome-for-testing-public/$version/linux64/chrome-linux64.zip" -o "$work/chrome.zip"
  unzip -q "$work/chrome.zip" -d "$work"
  mv "$work/chrome-linux64" "$runtime/"
 fi
fi
# tun2socks：透明出口用（把 tun0 流量转给上游 SOCKS5/HTTP 代理）。下载失败不阻塞安装，只是透明出口不可用。
t2s=$runtime/bin/tun2socks
if [[ ! -x $t2s ]];then
 t2s_arch=$(uname -m); case "$t2s_arch" in x86_64|amd64) t2s_arch=amd64;; aarch64|arm64) t2s_arch=arm64;; *) t2s_arch=;; esac
 if [[ -n $t2s_arch ]] && curl --retry 3 -fsSL "https://github.com/xjasonlyu/tun2socks/releases/download/v2.7.0/tun2socks-linux-$t2s_arch.zip" -o "$work/tun2socks.zip";then
  # 压缩包内文件名是 tun2socks-linux-amd64，解压后统一改名为 tun2socks。
  if unzip -q -o "$work/tun2socks.zip" -d "$work/t2s";then
   t2s_file=$(find "$work/t2s" -maxdepth 1 -type f -name 'tun2socks*' | head -n 1)
   [[ -n $t2s_file ]] && install -m 755 "$t2s_file" "$t2s" || rm -f "$t2s"
  fi
 fi
fi
id tabstream &>/dev/null || useradd --system --home-dir "$data" --create-home --shell /usr/sbin/nologin tabstream
# 透明出口的 Chrome 专用用户：egressd 以它的 UID 启动浏览器，策略路由与 iptables 只匹配这个 UID。
id tabstream-chrome &>/dev/null || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin tabstream-chrome
install -d -m 700 -o tabstream -g tabstream "$data"
install -d -m 750 -g tabstream "$etc"
if [[ ! -s $etc/token ]];then (umask 077;openssl rand -hex 32 >"$etc/token");fi
chown tabstream:tabstream "$etc/token"
chmod 600 "$etc/token"
if [[ ! -f $etc/env ]];then
 cat >"$etc/env" <<ENV
HOST=127.0.0.1
PORT=8787
CDP_PORT=9222
DATA_DIR=$data
TOKEN_FILE=$etc/token
CHROME=$chrome
ENV
fi
chmod 600 "$etc/env"
if [[ ! -e $etc/access.json ]];then install -m 640 -g tabstream server/access.json "$etc/access.json";fi
if ! grep -q '^ACCESS_POLICY=' "$etc/env";then echo "ACCESS_POLICY=$etc/access.json" >>"$etc/env";fi
set -a
. "$etc/env"
set +a
mkdir "$work/app"
cp -r server package.json package-lock.json "$work/app/"
if [[ -f dist/index.html ]];then
 cp -r dist "$work/app/"
 (cd "$work/app" && npm ci --omit=dev --no-fund --no-audit)
else
 cp -r index.html tsconfig.json vite.config.ts src public "$work/app/"
 (cd "$work/app" && npm ci --include=dev --no-fund --no-audit && npm run build && npm prune --omit=dev --no-fund --no-audit)
fi
chmod -R u=rwX,go=rX "$work/app"
runuser -u tabstream -- test -r "$ACCESS_POLICY"
node "$work/app/server/policy.js"
nodebin=$(command -v node)
systemd=false
if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null;then systemd=true;fi
old=0
if $systemd;then
 old=$(systemctl show -p MainPID --value tabstream 2>/dev/null || true)
 systemctl stop tabstream 2>/dev/null || true
elif [[ -s $data/service.pid ]];then
 old=$(cat "$data/service.pid")
 if [[ $(readlink "/proc/$old/cwd" || true) == "$root/app" ]];then kill -TERM "$old";fi
fi
for i in {1..60};do
 if ! ss -H -ltn "( sport = :$PORT or sport = :$CDP_PORT )" | grep -q '127.0.0.1:\|0.0.0.0:\|\*:';then break;fi
 sleep .25
done
if ss -H -ltn "( sport = :$PORT or sport = :$CDP_PORT )" | grep -q '127.0.0.1:\|0.0.0.0:\|\*:';then echo '服务或 CDP 端口未释放';exit 1;fi
rm -rf "$root/previous"
if [[ -d $root/app ]];then mv "$root/app" "$root/previous";fi
mv "$work/app" "$root/app"
cp scripts/uninstall.sh "$root/"
cp scripts/egressd.sh "$root/egressd.sh"
start=$(date +%s)
# 透明出口守护进程（root）：先于 Tabstream 启动；没有 tun2socks 时也启动（只有策略代理模式可用）。
cat > /etc/systemd/system/tabstream-egress.service <<UNIT
[Unit]
Description=Tabstream transparent egress daemon
After=network-online.target
Before=tabstream.service
[Service]
Type=simple
ExecStart=$nodebin $root/app/server/egressd.js
Restart=on-failure
RestartSec=2
KillMode=mixed
Environment=PATH=$runtime/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[Install]
WantedBy=multi-user.target
UNIT
if $systemd;then
 systemctl daemon-reload
 systemctl enable tabstream-egress.service
 systemctl restart tabstream-egress.service
 for i in {1..40};do [[ -S /run/tabstream-egress/ctl.sock ]] && break; sleep .25; done
 cat > /etc/systemd/system/tabstream.service <<UNIT
[Unit]
Description=Tabstream
After=network-online.target
[Service]
User=tabstream
Group=tabstream
EnvironmentFile=$etc/env
WorkingDirectory=$root/app
ExecStart=$nodebin server/main.js
Restart=on-failure
RestartSec=2
KillMode=mixed
TimeoutStopSec=12
UMask=0077
[Install]
WantedBy=multi-user.target
UNIT
 systemctl daemon-reload
 systemctl enable --now tabstream
 pid=$(systemctl show -p MainPID --value tabstream)
 if [[ -f $etc/cloudflared.yml ]] && command -v cloudflared >/dev/null;then
  cat > /etc/systemd/system/tabstream-tunnel.service <<UNIT
[Unit]
After=tabstream.service
[Service]
ExecStart=$(command -v cloudflared) tunnel --config $etc/cloudflared.yml run
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now tabstream-tunnel
 fi
else
 cat >"$root/start" <<SCRIPT
#!/bin/bash
set -a
. $etc/env
cd $root/app
exec runuser -u tabstream -- sh -c 'echo \$\$ >$data/service.pid; exec $nodebin server/main.js'
SCRIPT
 chmod 755 "$root/start"
 if [[ -S /run/tabstream-egress/ctl.sock ]];then
  [[ -f /run/tabstream-egress/egressd.pid ]] && kill -TERM "$(cat /run/tabstream-egress/egressd.pid)" 2>/dev/null || true
  sleep .5
 fi
 PATH=$runtime/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin nohup "$nodebin" "$root/app/server/egressd.js" </dev/null >>"$data/egressd.log" 2>&1 9>&- &
 echo $! >"$data/egressd.pid" 2>/dev/null || true
 for i in {1..40};do [[ -S /run/tabstream-egress/ctl.sock ]] && break; sleep .25; done
 nohup "$root/start" </dev/null >>"$data/service.log" 2>&1 9>&- &
 if [[ -d /etc/cron.d ]];then echo "@reboot root $root/start" >/etc/cron.d/tabstream;fi
 sleep 1
 pid=$(cat "$data/service.pid")
fi
[[ $pid != 0 && $pid != "$old" ]]
for i in {1..80};do
 if curl -fs --max-time 1 -H @- "http://127.0.0.1:$PORT/api/health" >"$work/health" <<<"Authorization: Bearer $(cat "$TOKEN_FILE")";then break;fi
 sleep .5
done
node -e 'const [file,pid,start]=process.argv.slice(1);const h=JSON.parse(require("fs").readFileSync(file));if(!h.ok||h.pid!==Number(pid)||Date.parse(h.started)<1000*Number(start))process.exit(1);console.log(h)' "$work/health" "$pid" "$start"
[[ $(curl -so /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/health") == 401 ]]
curl -fsS "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null
ps -p "$pid" -o pid,lstart,comm
ss -H -ltnp "( sport = :$PORT or sport = :$CDP_PORT )"
echo "访问令牌保存在 $TOKEN_FILE"
node -e 'const h=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log("透明出口：" + (h.egressInfo && h.egressInfo.available ? "可用" : "不可用（仅策略代理模式）"))' "$work/health" 2>/dev/null || true
