#!/usr/bin/env bash
# 非 systemd 环境下手动启动/停止透明出口守护进程（需 root）。
set -euo pipefail
root=/opt/tabstream
nodebin=$(command -v node)
case "${1:-status}" in
 start)
  if [[ -S /run/tabstream-egress/ctl.sock ]];then echo 'egressd 已在运行';exit 0;fi
  PATH=$root/runtime/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin nohup "$nodebin" "$root/app/server/egressd.js" </dev/null >>/var/lib/tabstream/egressd.log 2>&1 &
  echo $! >/var/lib/tabstream/egressd.pid
  for i in {1..40};do [[ -S /run/tabstream-egress/ctl.sock ]] && { echo 'egressd 已启动';exit 0; }; sleep .25; done
  echo 'egressd 启动失败，请查看 /var/lib/tabstream/egressd.log';exit 1;;
 stop)
  pkill -TERM -f "$root/app/server/egressd.js" 2>/dev/null || true; echo 'egressd 已停止';;
 status)
  if [[ -S /run/tabstream-egress/ctl.sock ]];then echo 'egressd 运行中';else echo 'egressd 未运行';exit 1;fi;;
 *) echo "用法：$0 start|stop|status";exit 2;;
esac
