#!/usr/bin/env bash
# Run only on a dedicated test host.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/install.sh
old=$(systemctl show -p MainPID --value tabstream)
oldstart=$(systemctl show -p ExecMainStartTimestampMonotonic --value tabstream)
backup=$(mktemp)
trap 'rm -f "$backup"' EXIT
cp /etc/tabstream/token "$backup"
profile=$(stat -c %i /var/lib/tabstream/profile)
bash scripts/install.sh
cmp /etc/tabstream/token "$backup"
[[ $profile == "$(stat -c %i /var/lib/tabstream/profile)" ]]
[[ $old != "$(systemctl show -p MainPID --value tabstream)" ]]
[[ $oldstart -lt $(systemctl show -p ExecMainStartTimestampMonotonic --value tabstream) ]]
[[ $(stat -c %a /etc/tabstream/{token,env} | sort -u) == 600 ]]
for port in 8787 9222;do
 [[ $(ss -H -ltn "sport = :$port" | awk '{print $4}') == "127.0.0.1:$port" ]]
done
