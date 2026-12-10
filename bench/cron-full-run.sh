#!/bin/sh
# One-shot (cron, 2026-12-11 06:00): the big `project` benchmark. Removes its own crontab line first so it never re-runs next year.
# While it runs, bench/.running exists: the heavy server cron jobs (site rebuild, backups, auto-update) are guarded to skip.
# Afterwards the two backups run once (delayed, not lost); the rebuild and auto-update simply resume on their next scheduled day.
export PATH=/home/jo/.nvm/versions/node/v22.23.4/bin:/usr/local/bin:/usr/bin:/bin
export HOME=/home/jo
cd /home/jo/dsh/cognitex || exit 1
crontab -l | grep -v 'bench/cron-full-run.sh' | crontab -
echo "$(date) starting full-project-1" >> bench/queue.log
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
node bench/bench.mjs run --tasks project,trap,repeat --windows 65536,131072,262144 --seeds 4 --arms baseline,on \
  --dsh-dir /home/jo/infra/deepseek-harness --name full-project-1 --timeout 7200 > bench/full-project-1.log 2>&1
restore
echo "$(date) benchmark finished; containers restarted; running delayed backups" >> bench/queue.log
/home/jo/infra/system-backups/backup_to_nas.sh >> /home/jo/misc/logs/cron-backup.log 2>&1
/home/jo/infra/system-backups/backup_nvme_to_nas.sh >> /home/jo/misc/logs/cron-nvme-backup.log 2>&1
echo "$(date) delayed backups done" >> bench/queue.log
