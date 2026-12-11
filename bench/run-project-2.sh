#!/bin/sh
# While it runs, bench/.running exists: the heavy server cron jobs (site rebuild, backups, auto-update) are guarded to skip.
# Afterwards the two backups run once (delayed, not lost); the rebuild and auto-update simply resume on their next scheduled day.
export PATH=/home/jo/.nvm/versions/node/v22.23.4/bin:/usr/local/bin:/usr/bin:/bin
export HOME=/home/jo
cd /home/jo/dsh/cognitex || exit 1
echo "$(date) starting full-project-2" >> bench/queue.log
if ps -eo args | grep 'node bench/bench.mjs run' | grep -v grep >/dev/null; then echo "$(date) another benchmark is running; aborted" >> bench/queue.log; exit 1; fi
touch bench/.running
# Idle-but-GPU-hungry job containers are stopped for the run and started again afterwards (even if this script dies).
STOP_LIST="immich_machine_learning comfyui comfyui2 comfyui3"
: > bench/.stopped-containers
for c in $STOP_LIST; do
  if docker ps --format '{{.Names}}' | grep -qx "$c"; then docker stop "$c" >/dev/null 2>&1 && echo "$c" >> bench/.stopped-containers; fi
done
echo "$(date) stopped: $(tr '\n' ' ' < bench/.stopped-containers)" >> bench/queue.log
restore() { rm -f bench/.running; while read -r c; do docker start "$c" >/dev/null 2>&1; done < bench/.stopped-containers; : > bench/.stopped-containers; }
trap restore EXIT
node bench/bench.mjs run --tasks project --windows 65536,131072 --seeds 4 --arms baseline,on-80 \
  --dsh-dir /home/jo/infra/deepseek-harness --name full-project-2 --timeout 7200 > bench/full-project-2.log 2>&1
restore
