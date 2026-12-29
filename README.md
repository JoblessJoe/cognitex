<p align="center">
  <img src="https://raw.githubusercontent.com/JoblessJoe/cognitex/main/.github/assets/banner.svg?v=3" alt="cognitex: context engineering for local LLMs — goal anchor, loop guard, safe-point compaction" width="100%">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/cognitex"><img src="https://img.shields.io/npm/v/cognitex?color=a78bfa&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/cognitex"><img src="https://img.shields.io/npm/dm/cognitex?color=a78bfa" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/JoblessJoe/cognitex?color=a78bfa" alt="MIT license"></a>
  <a href="https://joblessjoe.com/cognitex"><img src="https://img.shields.io/badge/website-joblessjoe.com-a78bfa" alt="project page on joblessjoe.com"></a>
  <a href="https://github.com/awesome-dsh-plugin/awesome-dsh-plugin"><img src="https://img.shields.io/badge/awesome-dsh--plugin-fc60a8" alt="listed on awesome-dsh-plugin"></a>
</p>

# cognitex

Context engineering for [dsh](https://github.com/deepseek-ai/deepseek-harness) — get the most out of your local LLM on long agentic tasks.

Small local models degrade over long sessions: they lose the goal, repeat themselves, and fill up their context window. The conversation's own compaction doesn't fix this — the checkpoint is written by the same weak model, the original goal isn't pinned anywhere, and nothing re-anchors between compactions. cognitex moves the things that must survive **outside** the conversation.

## What it does

- **Goal anchor** — your first message is saved verbatim to `~/.dsh/anchors/<session>.md` at session start, while context is still small. The model fills in *why* the task exists; you can edit it. It is re-injected after every compaction and every ~15 steps, so the agent never drifts off-goal — the "suddenly doing random stuff" failure.
- **Loop guard** — catches what exact-match loop breakers miss: near-identical calls with trivial drift (`git status;` vs `git status`), A-B-A-B oscillation, and retrying calls that keep failing. Warns first, denies on the third strike; a fresh user message or a successful write resets it.
- **Safe-point compaction** — the model compacts its own memory when a job is done (a todo item completes), not mid-task at a random moment. Hard backstop past 85% so a chat never fills up.
- **Output masking** — old, big tool results are hidden to save context, with `recall_output` / `curate` tools to bring back or drop them on demand. An adaptive policy learns from your recall usage which output is safe to hide sooner.
- **Shared KV pool budget** — on a shared model server, each chat gets a fair window instead of fighting the whole pool.
- **Compaction count** — `context_status` and the context meter both report how many compactions a session has gone through; the counter is persisted per session, so it survives restarts.
- **Prompt trim + summary hints** — trims the system prompt and tells the summarizer to keep the goal verbatim, decisions *with their rationale*, and open questions.
- **Transparent by design** — everything cognitex tells the model is labeled and shown in chat: steering hints ride on tool results with a `[cognitex: …]` marker, loop-guard warnings/denials are attributed, and operator-relevant warnings (a safety feature died, a write failed, compaction got more aggressive than configured) are appended to the next tool result as a `[cognitex notice …]` block. Nothing happens invisibly.

## Install

```sh
dsh plugin add cognitex
```

or add `"cognitex"` to your profile's bundle list. No configuration required — everything is on by default.

## Configuration

All keys are optional; `false` disables a feature.

```yaml
# cordis.patch.yml (dsh profile)
- id: tool-compact-now
  name: 'cognitex'
  config:
    safePointRatio: 0.65      # compact on todo completion past this usage share
    hardRatio: 0.85           # compact at ANY step past this share
    anchor:
      everySteps: 15          # re-inject the anchor every N steps
      stallSteps: 8           # warn after N steps without plan progress
      goalReset: auto         # auto = a redirecting user message re-captures the Goal (old one kept under Previous goals); manual = never
      retainDays: 30          # delete anchor files older than this at startup
    loopGuard:
      warnOn: 2               # strikes before the steer-note warn
      denyOn: 3               # strikes before the call is blocked
      errorRepeats: 3         # consecutive failures before the call is blocked
    compactionCooldown:       # false = off; skip a compaction too soon after the last one
      steps: 6                # minimum steps between compactions (95%+ usage always compacts)
      minGain: 0.10           # a compaction that freed less than this share of the window backs off longer
```

Every action the plugin takes, skips or fails is written to a ledger (`~/.dsh/cognitex/ledger/`), see DETAILS.md. `recall_output` takes `offset` and `limit` to page long outputs.

Live settings edits take effect without a restart.

## How it fits together

```
first user message ──► anchor file (~/.dsh/anchors/<session>.md)
                          │  verbatim goal, your Why, live todo state
                          ▼
every step: scaffold ──► refresh at safe points ──► stall watch
compaction:  checkpoint written by the model ──► goal-survival check
                          │  goal paraphrased away? re-inject the anchor
                          ▼
context near limit: safe-point compaction ──► anchor re-injected at the end
```

## License

MIT — [Johannes Tebbert](https://joblessjoe.com)