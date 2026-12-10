#!/bin/sh
# One-shot (cron, 2026-12-11 06:00): the big `project` benchmark. Removes its own crontab line first so it never re-runs next year.
export PATH=/home/jo/.nvm/versions/node/v22.23.4/bin:/usr/local/bin:/usr/bin:/bin
export HOME=/home/jo
cd /home/jo/dsh/cognitex || exit 1
crontab -l | grep -v 'bench/cron-full-run.sh' | crontab -
echo "$(date) starting full-project-1" >> bench/queue.log
if ps -eo args | grep 'node bench/bench.mjs run' | grep -v grep >/dev/null; then echo "$(date) another benchmark is running; aborted" >> bench/queue.log; exit 1; fi
exec node bench/bench.mjs run --tasks project,trap,repeat --windows 65536,131072,262144 --seeds 4 --arms baseline,on \
  --dsh-dir /home/jo/infra/deepseek-harness --name full-project-1 --timeout 7200 > bench/full-project-1.log 2>&1
