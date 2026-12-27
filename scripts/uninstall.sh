#!/usr/bin/env bash
set -eu
[[ $EUID == 0 ]] || { echo '请使用 sudo bash uninstall.sh';exit 1; }
if [[ -d /run/systemd/system ]];then
 systemctl disable --now tabstream-tunnel tabstream 2>/dev/null || systemctl disable --now tabstream 2>/dev/null || true
 rm -f /etc/systemd/system/tabstream{,-tunnel}.service
 systemctl daemon-reload
elif [[ -f /var/lib/tabstream/service.pid ]];then
 pid=$(cat /var/lib/tabstream/service.pid)
 if [[ $(readlink "/proc/$pid/cwd" || true) == /opt/tabstream/app ]];then kill -TERM "$pid";fi
fi
rm -f /etc/cron.d/tabstream
rm -rf /opt/tabstream
echo '已卸载。浏览器数据保留在 /var/lib/tabstream，配置和令牌保留在 /etc/tabstream。'
