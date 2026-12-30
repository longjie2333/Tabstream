#!/usr/bin/env bash
set -eu
[[ $EUID == 0 ]] || { echo '请使用 sudo bash uninstall.sh';exit 1; }
if [[ -d /run/systemd/system ]];then
 systemctl disable --now tabstream-tunnel tabstream tabstream-egress 2>/dev/null || true
 systemctl disable --now tabstream 2>/dev/null || true
 rm -f /etc/systemd/system/tabstream{,-tunnel,-egress}.service
 systemctl daemon-reload
else
 if [[ -f /var/lib/tabstream/service.pid ]];then
  pid=$(cat /var/lib/tabstream/service.pid)
  if [[ $(readlink "/proc/$pid/cwd" || true) == /opt/tabstream/app ]];then kill -TERM "$pid";fi
 fi
 pkill -TERM -f /opt/tabstream/app/server/egressd.js 2>/dev/null || true
fi
# 清理透明出口残留的按 UID 路由规则、iptables 规则与 tun0（失败可忽略）。
if command -v ip >/dev/null && id tabstream-chrome &>/dev/null;then
 uid=$(id -u tabstream-chrome)
 for i in {1..8};do ip rule del pref 100 uidrange "$uid-$uid" lookup 100 2>/dev/null || break;done
 ip route flush table 100 2>/dev/null || true
 ip link del dev tun0 2>/dev/null || true
fi
if command -v iptables >/dev/null;then
 for i in {1..64};do
  rule=$(iptables -S OUTPUT 2>/dev/null | grep -m1 -- '--comment tabstream-egress' || true)
  [[ -n $rule ]] || break
  iptables -D ${rule#-A } 2>/dev/null || break
 done
 for i in {1..32};do
  rule=$(iptables -t nat -S OUTPUT 2>/dev/null | grep -m1 -- '--comment tabstream-egress' || true)
  [[ -n $rule ]] || break
  iptables -t nat -D ${rule#-A } 2>/dev/null || break
 done
 if id tabstream-chrome &>/dev/null;then
  uid=$(id -u tabstream-chrome)
  for i in {1..4};do ip6tables -D OUTPUT -m owner --uid-owner "$uid" -j REJECT 2>/dev/null || break;done
 fi
fi
rm -rf /run/tabstream-egress
rm -f /etc/cron.d/tabstream
rm -rf /opt/tabstream
echo '已卸载。浏览器数据保留在 /var/lib/tabstream，配置和令牌保留在 /etc/tabstream。'
