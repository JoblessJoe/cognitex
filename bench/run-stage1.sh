#!/bin/sh
# While it runs, bench/.running exists: the heavy server cron jobs (site rebuild, backups, auto-update) are guarded to skip.
# Afterwards the two backups run once (delayed, not lost); the rebuild and auto-update simply resume on their next scheduled day.
export PATH=/home/jo/.nvm/versions/node/v22.23.4/bin:/usr/local/bin:/usr/bin:/bin
export HOME=/home/jo
cd /home/jo/dsh/cognitex || exit 1
echo "$(date) starting stage1" >> bench/queue.log
if ps -eo args | grep 'export COGNITEX_TRACE=/home/jo/dsh/cognitex/bench/results/stage1/trace.jsonl
mkdir -p bench/results/stage1
COMMON="--tasks project --windows 65536 --compact-agent-instructions --dsh-dir /home/jo/infra/deepseek-harness --name stage1 --timeout 7200"
node bench/bench.mjs run $COMMON --seeds 1 --arms baseline > bench/stage1.log 2>&1
node bench/bench.mjs run $COMMON --seeds 2 --arms on-sum16k,on-sum4k >> bench/stage1.log 2>&1
restore
