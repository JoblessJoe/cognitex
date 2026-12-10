# cognitex benchmark — design (draft, not implemented)

## Goal
Prove four claims with numbers: **less context used**, **less context rot**, **keeps the goal**, **no loops**.
Method: same task, same model, same seeds — run **OFF** (stock dsh) vs **ON** (cognitex). Report the delta.

## Rig
- **Model:** local `Qwen3.8 27B` on Ollama (:11434) — the real target user. Optional 2nd model (Strata :8082) to show it generalises.
- **Driver:** real dsh agent loop with cognitex on/off (best, honest). Needs dsh checkout at `~/infra/deepseek-harness`.
  - Fallback if headless dsh is hard: a thin Node harness that feeds scripted tool results through cognitex's own pure modules (`mask.js`, `loop-guard.js`, `anchor.js`). Cheaper, deterministic, but not end-to-end — label it "simulated".
- **Style:** stdlib-only, one command, JSONL per run, one `report.md` — same as `infra/strata-tune/bench.py`.
- **Stats:** N≥10 seeds per cell, temperature fixed, report mean + 95% CI + paired test. Single runs prove nothing.

## 4 suites (one per claim)

### 1. Context use  (deterministic, no LLM judge)
- Replay a fixed long coding session (bash/grep/read-heavy, ~60 steps) on a fake repo.
- Metrics: peak tokens, tokens/step, total prompt tokens billed, % of window at step N, # compactions.
- **Wall-clock (required, not optional):** masking rewrites old history, which on llama.cpp
  breaks the prefix cache and forces a re-prefill. Record per-step **time-to-first-token** and
  **total run seconds** alongside tokens, ON vs OFF. A run that saves tokens but loses wall-clock
  is a loss, not a win — report both or the claim is incomplete. This is the one number that can
  flip the whole "less context = faster" story, so it goes in the headline table, not a footnote.
- **Headline:** "X% fewer prompt tokens, Y% lower peak, Z% wall-clock change". Cheap and very
  reliable — lead the marketing with this, but only once wall-clock is in.

### 2. Context rot / usable window  (needle test, auto-graded)
- Plant facts (a port, a decision + its reason, a file path) at step 3. Pad with realistic tool output up to 25/50/75/100% of window.
- Ask for the fact at the end. Score = exact-match recall.
- Plot accuracy vs fill level, ON vs OFF. **Headline:** "accuracy at 75% fill: 41% → 83%", or "usable window grows from X to Y tokens" (largest fill with ≥80% accuracy).
- Includes a `recall_output` arm: does the model fetch hidden output when it needs it? (Tests that masking doesn't lose info.)

### 3. Goal retention  (auto-graded)
- Task with a constraint in the first message ("only edit `src/`, never touch tests, use tabs"). Inject distractors/tangents every ~10 steps, force 1–3 compactions.
- Score: final diff satisfies constraint (programmatic check), task completed (test passes), drift events (edits outside scope).
- **Headline:** "constraint kept after compaction: 38% → 90%".

### 4. Loops  (auto-graded)
- Tasks built to trap a small model: a failing command with no fix, a flaky test, an ambiguous grep.
- Metrics: # of near-duplicate calls, steps wasted before escape, escaped-or-not, task success, **false positives** (guard blocks a legit repeat).
- **Headline:** "loops cut by X%, wasted steps −Y%, false-positive rate Z%". The FP rate is what makes the claim credible.

## Honest-numbers rules (so it survives scrutiny)
- Publish raw JSONL + the exact command. Fixed seeds. Report cells where ON loses.
- Ablations: each feature alone (anchor / loop guard / masking / safe-point) so we know what actually helps.
- Compare against dsh's own built-in compaction as the baseline, not a straw man (no compaction at all).
- Cost: 4 suites x 2 arms x 10 seeds x ~60 steps on a 27B local model = hours, not minutes. Suites 1 and 4 are cheap; 2 and 3 are the slow ones.

## Weaknesses / bugs spotted in cognitex (to fix or disclose)
1. **Defaults disagree:** README said `safePointRatio 0.75`, code `0.8`, notes `0.6`. ✅ FIXED 2026-12-10 — set to **0.65** in code, schema docs and README (commit `b7365d0`).
2. **Never validated end-to-end.** The 2026-11-13 note said "not yet run on a real dsh". The benchmark will be the first real test — may find bugs.
3. **`isMasked` is text-pattern based.** ✅ FIXED 2026-12-10 — replacements now carry a structural `source: { kind: 'cognitex' }` on the message; `isMaskedMessage()` checks that first, text pattern only as fallback for old sessions. A model quoting an old marker no longer false-positives.
4. **Read cap / dedupe assume tool is named `read`.** ✅ FIXED 2026-12-10 — `reads.js`/`trim.js` now match via `isReadToolName`/`isWriteToolName` against configurable `mask.readTools`/`mask.writeTools` (default `['read']`/`['write']`), so an aliased or replaced fs tool can be named instead of silently no-op'ing.
5. **Masking rewrites old history → llama.cpp KV cache miss** (prefix-only reuse). Net token savings may be real but *latency* could get worse. **Must measure wall-clock, not just tokens, or the marketing claim is incomplete** — see the wall-clock requirement in suite 1 below.
6. **`agent/request` hook is deprecated** (`maxOutputTokens` cap silently stops if removed).
7. **Loop guard may hurt:** legit polling (`job_output`, test re-runs after unrelated fixes) could be flagged. Needs the FP test above.
8. **Marketing risk:** the 38%/90% numbers above are placeholders. If goal-anchor only helps after compaction, and compaction rarely triggers on a 128k window in short tasks, the effect may be small. We should find out before we promise.

## Decisions I need from you
1. **Driver:** real dsh headless (honest, more setup) or simulated Node harness (fast, weaker claim)? I recommend real dsh for suites 2–3, simulated for 1 and 4.
2. **Model:** Qwen3.8 27B on Ollama only, or also a smaller one (where context rot hurts more)? Smaller usually gives bigger deltas.
3. **Context window to test at:** the real one (long runs) or an artificially small one, e.g. 16k (fast, hits compaction quickly, but less realistic)? I suggest both, labelled.
4. **Where it lives:** `bench/` inside this repo (shippable, reproducible by users) — OK?
