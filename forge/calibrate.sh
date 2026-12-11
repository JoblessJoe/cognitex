#!/bin/sh
# Calibrate the polyglot dev/test split: baseline only, 2 trials per exercise (seeds 1..68 wrap over the 34 exercises).
# Needs the GPU free. ~68 runs x 2-5 min. Resume-safe. Then: node forge/split.mjs bench/results/forge-calibrate/runs.jsonl
cd "$(dirname "$0")/.." || exit 1
exec setsid nohup node bench/bench.mjs run --tasks polyglot --arms baseline --seeds 68 --windows 65536 \
  --compact-agent-instructions --dsh-dir /home/jo/infra/deepseek-harness --timeout 900 --name forge-calibrate \
  > forge/calibrate.log 2>&1 < /dev/null
