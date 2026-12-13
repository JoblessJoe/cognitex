#!/bin/sh
# A2 verification run (2026-12-11): one project job, on arm, with request-body dumps.
# Checks: compaction summary requests now carry tools (prefix cache intact) and the
# post-checkpoint request shows cache reuse. Same guards as run-stage1.sh.
export PATH=/home/jo/.nvm/versions/node/v22.23.4/bin:/usr/local/bin:/usr/bin:/bin
export HOME=/home/jo
cd /home/jo/dsh/cognitex || exit 1
echo "$(date) starting a2-verify2" >> bench/queue.log
if ps -eo args | grep 'node bench/bench.mjs run' | grep -v grep >/dev/null; then echo "$(date) another benchmark is running; aborted" >> bench/queue.log; exit 1; fi
touch bench/.running
STOP_LIST="immich_machine_learning comfyui comfyui2 comfyui3"
: > bench/.stopped-containers
for c in $STOP_LIST; do
  if docker ps --format '{{.Names}}' | grep -qx "$c"; then docker stop "$c" >/dev/null 2>&1 && echo "$c" >> bench/.stopped-containers; fi
done
echo "$(date) stopped: $(tr '\n' ' ' < bench/.stopped-containers)" >> bench/queue.log
restore() { rm -f bench/.running; while read -r c; do docker start "$c" >/dev/null 2>&1; done < bench/.stopped-containers; : > bench/.stopped-containers; }
trap restore EXIT
mkdir -p bench/results/a2-verify2/dump
export CX_BODYDUMP=/home/jo/dsh/cognitex/bench/results/a2-verify2/dump
node bench/bench.mjs run --tasks project --windows 32768 --compact-agent-instructions --dsh-dir /home/jo/infra/deepseek-harness --name a2-verify2 --timeout 7200 --seeds 1 --arms on > bench/a2-verify2.log 2>&1
restore
echo "$(date) a2-verify2 finished" >> bench/queue.log