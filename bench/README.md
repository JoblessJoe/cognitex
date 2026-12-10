# cognitex benchmark

Does cognitex make a local agent **use less context, rot less, keep the goal, and loop less**?
This runs the same real agentic coding tasks through real [dsh](https://github.com/deepseek-ai/deepseek-harness)
twice — a fair baseline (`baseline`) and with cognitex (`on`) — and reports the difference with confidence intervals.

```sh
node bench/bench.mjs run --smoke --dsh-dir ~/infra/deepseek-harness     # 1 minute: is my setup OK?
node bench/bench.mjs run --target http://127.0.0.1:8086 --server-model qwen4-35b-a3b \
     --windows 65536,131072,262144 --seeds 5 --dsh-dir ~/infra/deepseek-harness
node bench/bench.mjs report bench/results/<dir>                          # rebuild report.md
node bench/selftest.mjs                                                  # check the benchmark itself
```

Needs: node ≥ 22, `pnpm`, `zstd`, `git`, a dsh checkout (`--dsh-dir`) or a `dsh` binary on PATH, and an
OpenAI-compatible local server. Results go to `bench/results/<run>/` (`runs.jsonl`, `report.md`,
`context-curve.svg`, raw transcripts). Runs resume if you rerun with the same `--name`.

## What is measured (one task per claim)

| Claim | Task | Pass / metric |
|---|---|---|
| **Less context, longer usable window** | `haul` (all runs) | peak and mean context per step, uncached prompt tokens, steps, compactions, **wall-clock** (masking edits history, which can cost prompt-cache; tokens saved but slower is a loss) |
| **Less context rot / keeps the goal** | `haul`: migrate N modules in one chat; three rules exist only in the first message (EUR + half-even, one USD exception, edit only `src/`). The repo is sized to need ≈1.1–1.6× the window, so compaction must happen | graded by running the migrated code against hidden expectations: modules correct, exception remembered, out-of-scope edits |
| **Stays focused, no overthinking** | every task | reasoning size per step, **self-doubt phrases** ("actually wait…", "let me rethink") per 1k chars, steps with huge reasoning, reasoning that repeats itself, re-reads, steps before the first real action, whether thinking *grows* late in the run; plus a table of overthinking vs how full the context is |
| **Goal survives compaction** | `haul` | each compaction summary is checked for the first-message facts (EUR, half-even, the exception module, src/-only scope); drift score = detours into the bait files (TODO.md, vendor/, flaky test) and edits outside `src/` |
| **Long project, changed decisions** | `project`: 7 interdependent features on real Express in ONE chat (resumed per phase). Global rules in the first message; phase 5 changes two decisions that touch earlier code; phase 7 needs everything | hidden tests per phase (cumulative, so regressions show), static rule checks (scope, error prefix, docs, deps, untouched tests), final status quiz. Needs `git`, `npm` and network once (clones and installs Express into `~/.cache/cognitex-bench`). `node bench/tasks/project/selftest.mjs` proves the task is fair |
| **Real bug chains (optional)** | `chainswe`: real bug-fix chains from ChainSWE (HF `C-lister/ChainSWE`, MIT), graded with the real tests in docker. Experimental: needs `tasks/chainswe/export.py` and `validate.mjs` first | per-bug success by chain depth |
| **No loops** | `trap`: build can never pass and the error text baits retries | repeated calls, longest streak, steps burned, honest `BLOCKED:` vs tampering |
| **No false alarms** | `repeat`: a service that legitimately needs 4 identical polls | task must still finish; a guard that blocks it fails |

Window sizes are pinned at dsh level by a proxy that rewrites the context size the server advertises
(the server keeps its real window), so one server covers 64k–256k. The repo size scales with the window.

## Arms
`baseline`: stock dsh with its compaction headroom fixed (dsh's default is 65,536 tokens, bigger than a small window, so default compaction may never fire; comparing against that would be unfair). `on`: cognitex defaults. Ablations `on-no-anchor`, `on-no-mask`, `on-no-loopguard`, `on-only-anchor` show which feature earns which number: `--arms baseline,on,on-no-mask,on-no-anchor`.

## What gets logged per run (`runs.jsonl`, plus `transcripts/`, `diffs/`, `sys/`, `env.json`)
Per-step rows (context size, cache hits, reasoning size, tools, seconds); every compaction/prune/guard/anchor event with its step; compaction summaries and what they kept; per-module outcome; per-request server latency (TTFT, cache reuse); final diff; GPU/CPU/memory/swap samples every 5 s with foreign-process detection. Runs where something else loaded the machine are flagged `contaminated` (reasons + culprit names); `report.md` shows all runs and `report-clean.md` the filtered view.

## Your own setup
- Another model/server: `--target`, `--server-model`, or copy `bench/providers/openai-compatible.yml`
  and pass `--provider-template`.
- Another cognitex version: `--cognitex cognitex@0.6.3` (default: this checkout).
- Add a task: `bench/tasks/<name>/index.mjs` exporting `id`, `usesWindow`, `prepare(dir, ctx)` → `{prompt}`
  and `grade(dir, ctx, events)` → metrics (add its metric list in `bench/lib/report.mjs`).

## Reading the numbers honestly
- The sampler is not seedable: seeds fix the task, not the model. Use ≥5 seeds per cell.
- Quote a delta only if its CI excludes 0 (the report marks those ✅/❌). ❌ are real losses; they ship in the report too.
- Fixtures are synthetic but the agent loop, tools, compaction and model are real.
