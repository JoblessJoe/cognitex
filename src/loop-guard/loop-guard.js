/**
 * loop-guard.js — v2 loop detection for small local models.
 *
 * Why v2 over dsh-loop-breaker v1: v1 only catches the (maxRepeats+1)-th
 * EXACT-identical call. A small model loops by (a) repeating near-identical
 * calls with trivial string drift (`git status` vs `git status;` vs
 * `cd x && git status`), (b) oscillating A-B-A-B so no single call ever looks
 * like 3-in-a-row, and (c) retrying a call that keeps failing. v1 misses all
 * three. It also DENIES on the first over-threshold hit, which confuses a weak
 * model (it does not know why it was blocked and tries harder). v2 adds a
 * warn rung below the deny rung so the model gets a chance to self-correct.
 *
 * Detectors (all pure, all exported for tests):
 *   - exact:      same tool + byte-identical canonical args N× in window.
 *   - near:       same tool + NORMALIZED args N× in window (whitespace /
 *                 trailing `;&&|` / leading `./` collapsed) — catches drift.
 *   - alternation: the tail of the call sequence is a period-2 A-B-A-B run of
 *                 length >= `alternationMin` (default 4). WARN-ONLY. Because a
 *                 mutating call resets the tracker, `recent` only ever holds
 *                 read-only calls, so this never fires on a legitimate
 *                 read/edit rhythm — only on e.g. grep-X/grep-Y oscillation.
 *                 Runs longer than `alternationMin` are caught by the stronger
 *                 near/exact detectors first, so this mainly marks the 4-tail.
 *   - error-blind: the same normalized call has FAILED `errorRepeats`× in a
 *                 row — the model is retrying a dead end. Denies.
 *
 * Escalation per key: warn at `warnOn` strikes (call runs, a steer note is
 * appended to the result), deny at `denyOn` strikes. Once denied, the key is
 * sticky-denied until a reset (user message or a successful mutation), so a
 * model cannot oscillate allow/deny by sliding the window.
 *
 * The pure core (`createLoopGuard`) has no cordis dependency; `apply()` wires
 * it to tools/pre-execute (deny), tools/post-execute (warn + failure tally),
 * and agent/pre-step (reset on a fresh user message).
 */

import { record, errData } from '../infra/ledger.js'
import { MUTATING_TOOLS } from '../masking/reads.js'
import { maskedRecallIdForCall } from '../masking/mask.js'

/**
 * Tools whose success means the world changed: they clear the loop state.
 * `bash` is deliberately NOT here even though it can mutate: it is also the
 * most-used read/poll tool, and listing it would disable loop detection for
 * the class where small models actually loop. A repeated identical bash call
 * IS a loop (the deny reason tells the model how to change it materially);
 * a successful bash that changes the world clears the dead-end flags via
 * reportResult()'s soft clear (W11).
 */
const MUTATING = new Set(MUTATING_TOOLS)

// Obviously world-changing shell commands (conservative: a false positive only
// resets the loop state). Reads, test runs, `2>&1` and `> /dev/null` are not.
const BASH_MUTATING = [
  /\bsed\s+(?:-\S*\bi|-i|--in-place)/, /\bpatch\b/, /\bgit\s+(?:apply|checkout|restore|stash|reset|clean|commit|merge|rebase|pull|cherry-pick|mv|rm|am)\b/,
  /\btee\b/, /(?:^|[\s\w"'])>>?\s*[^\s&>]/, /(?:^|[;&|(\s])(?:mv|cp|rm|mkdir|touch|ln|chmod|chown|truncate)\s/,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|uninstall|ci|update|upgrade)\b/, /\bpip3?\s+(?:install|uninstall)\b/, /\b(?:apt|apt-get|brew|cargo)\s+(?:install|remove|add)\b/,
]
export function isMutatingBash(command) {
  if (typeof command !== 'string') return false
  const c = command.replace(/\d*>&\d+/g, '').replace(/&?>\s*\/dev\/null/g, '')
  return BASH_MUTATING.some(re => re.test(c))
}
const isMutatingCall = (name, args) => MUTATING.has(name) || (name === 'bash' && isMutatingBash(args?.command))

const DEFAULTS = {
  window: 15,          // how many recent calls to remember
  warnOn: 2,           // strikes before we warn (allow + steer)
  denyOn: 3,           // strikes before we deny
  errorRepeats: 3,     // consecutive failures of one call before we deny it
  alternationMin: 4,   // period-2 tail length that triggers the alternation warn
  // Tools never counted by any detector. A zero-parameter tool (like
  // `context_status`, whose own description tells the model to call it after
  // every finished step) is byte-identical on every call by construction, so
  // strike counting would deny it on the 3rd call of a window — the guard
  // would block the very tool that reports how full the context is.
  // (REVIEW-2026-12-16 B1.)
  ignoreTools: ['context_status'],
}

/** Collapse the trivial string drift that defeats exact matching. */
export function normalizeValue(value) {
  if (typeof value === 'string') {
    // Whitespace inside quoted strings is data (`grep 'a  b'` != `grep 'a b'`).
    return value
      .split(/("(?:[^"\\]|\\.)*"|'[^']*')/)
      .map((part, i) => (i % 2 ? part : part.replace(/\s+/g, ' ')))
      .join('')
      .replace(/^\.\//, '')       // leading ./ is the same path
      .replace(/[;\s]*(&&|\|\||;|\|)?\s*$/, '') // trailing ; && || | and spaces
      .trim()
  }
  if (Array.isArray(value)) return value.map(normalizeValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, normalizeValue(value[k])]))
  }
  return value
}

const canon = v => JSON.stringify(v)
// `description` is free text the model rewrites on every bash call; it must not make identical commands look different.
const keyArgs = (name, args) => {
  if (name === 'bash' && args && typeof args === 'object' && 'description' in args) { const { description: _d, ...rest } = args; return rest }
  return args
}
const rawKey = (name, args) => `${name}\u0000${canon(sortKeys(keyArgs(name, args)))}`
const nearKey = (name, args) => `${name}\u0000${canon(normalizeValue(keyArgs(name, args)))}`

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, sortKeys(v[k])]))
  return v
}

/**
 * Length of the period-2 alternating suffix of `seq` (A-B-A-B...), or 0 when
 * the tail does not alternate. `seq` is ordered oldest-first.
 */
export function alternatingTailLen(seq) {
  const n = seq.length
  if (n < 3) return 0
  for (let len = n; len >= 3; len -= 1) {
    const tail = seq.slice(n - len)
    if (tail[len - 1] === tail[len - 2]) continue // last two equal: not alternating
    let ok = true
    for (let j = 0; j + 2 < len; j += 1) if (tail[j] !== tail[j + 2]) { ok = false; break }
    if (ok) return len
  }
  return 0
}

/**
 * The pure loop guard. One instance per agent.
 * @param {Partial<typeof DEFAULTS>} [opts]
 */
export function createLoopGuard(opts = {}) {
  const cfg = { ...DEFAULTS, ...opts }
  const ignored = new Set(cfg.ignoreTools ?? [])
  const isIgnored = name => ignored.has(name)
  /** @type {{ raw: string, near: string, name: string, callId?: string }[]} oldest-first; every observed call, denied included */
  let recent = []
  /** normalized key -> consecutive failure count */
  const failures = new Map()
  /** normalized keys whose failures made them dead ends; sticky until reset */
  const dead = new Map()

  return {
    /**
     * Inspect a call BEFORE it runs. Returns `{ action, reason, detector }`
     * where action is 'allow' | 'warn' | 'deny'. Every observed call is
     * recorded (denied ones included) so strikes stay monotonic while the
     * loop is hot and cool off naturally when the window slides past it.
     */
    observe(name, args, callId, maskedLookup) {
      if (isIgnored(name)) return { action: 'allow', detector: null }
      if (isMutatingCall(name, args)) { this.reset(); return { action: 'allow', detector: null } }
      const raw = rawKey(name, args)
      const near = nearKey(name, args)

      // Dead-end calls (failed errorRepeats× in a row) stay blocked until a
      // reset — a rejected call produces no result, so only a different call
      // or a fresh user message can free the model.
      if (dead.has(near)) {
        return { action: 'deny', reason: deadReason(name, dead.get(near)), detector: 'error-blind', strikes: dead.get(near) }
      }
      const failCount = failures.get(near) ?? 0
      if (failCount >= cfg.errorRepeats) {
        dead.set(near, failCount)
        return { action: 'deny', reason: deadReason(name, failCount), detector: 'error-blind', strikes: failCount }
      }

      recent.push({ raw, near, name, callId })
      if (recent.length > cfg.window) recent.shift()

      const exactCount = recent.filter(r => r.raw === raw).length
      const nearCount = recent.filter(r => r.near === near).length
      const strikes = Math.max(exactCount, nearCount)
      const detector = exactCount >= nearCount ? 'exact' : 'near'
      const altLen = alternatingTailLen(recent.map(r => r.near))

      if (strikes >= cfg.denyOn) {
        // Earlier identical calls: was their output hidden by the mask? Then
        // "already in your context" is false — point at recall_output instead.
        let maskedId
        if (maskedLookup) {
          for (const r of recent) {
            if (r.near !== near || r.callId === undefined || r.callId === callId) continue
            try { maskedId ??= maskedLookup(r.callId) } catch (error) { record(null, 'error', errData('loop-guard maskedLookup', error, { tool: name })) }
          }
        }
        return { action: 'deny', reason: denyReason(name, detector, altLen, cfg.alternationMin, maskedId), detector, strikes }
      }
      // Alternation is its own warn rung (shape-based, not strike-based) and
      // never denies — see header. Checked before the generic strike warn so a
      // clear A-B run gets the more specific "you are going in circles" note.
      if (altLen >= cfg.alternationMin) {
        return { action: 'warn', reason: alternationReason(name, altLen), detector: 'alternation', strikes }
      }
      if (strikes >= cfg.warnOn) {
        return { action: 'warn', reason: warnReason(name, detector, strikes), detector, strikes }
      }
      return { action: 'allow', detector: null }
    },

    /**
     * Record how a call ended (for the error-blind detector). Call after the
     * tool result is known.
     */
    reportResult(name, args, isError) {
      if (isIgnored(name)) return
      const near = nearKey(name, args)
      failures.set(near, isError ? (failures.get(near) ?? 0) + 1 : 0)
      if (!isError && name === 'bash') {
        // A successful bash call that differs from the repeated one means the
        // work moved on (build, fix, ...): drop the other bash keys' strike
        // history. ponytail: also blunts A-B bash alternation warns.
        recent = recent.filter(r => r.name !== 'bash' || r.near === near)
      }
      if (!isError) {
        // W11 soft clear (REVIEW-2026-12-16): a SUCCESSFUL call to this tool
        // means the world changed (e.g. `mkdir` fixed the path the dead
        // `cat` kept failing on), so previously dead calls to the SAME tool
        // may work now. Clears the dead flags AND failure tallies of this
        // tool's keys (observe() re-denies from the tally alone) and drops
        // the dead keys' strike history from the window — otherwise the
        // repeat counter would deny the retry on its own. A dead key of
        // ANOTHER tool stays dead until a user message.
        const prefix = `${name}\u0000`
        const cleared = []
        for (const key of dead.keys()) {
          if (key.startsWith(prefix)) { dead.delete(key); cleared.push(key) }
        }
        for (const key of failures.keys()) {
          if (key.startsWith(prefix)) failures.delete(key)
        }
        if (cleared.length > 0) {
          const clearedSet = new Set(cleared)
          recent = recent.filter(r => !clearedSet.has(r.near))
        }
      }
    },

    /** Clear everything: a fresh user message or a successful mutation. */
    reset() {
      recent = []
      failures.clear()
      dead.clear()
    },
  }
}

function denyReason(name, detector, altLen = 0, alternationMin = 6, maskedId) {
  const what = detector === 'near' ? 'near-identical' : detector === 'exact' ? 'identical' : 'repeated'
  // Mention the alternation whenever the run is long enough to have tripped
  // the alternation detector, not only at 6+ — a 4-5 long A-B-A-B that hits
  // the strike deny is exactly when the model needs the "you are cycling"
  // steer (BUGS.md 2026-12-10 nit).
  const alt = altLen >= alternationMin ? ` Your last ${altLen} calls have also been cycling between two actions.` : ''
  const where = maskedId !== undefined
    ? `its earlier output is hidden (call recall_output with id "${maskedId}" to read it)`
    : 'its output is already in your context above'
  return `cognitex loop-guard: this ${what} ${name} call has already run several times this turn — ${where}. `
    + 'NOT executed. Use that output, or take a DIFFERENT action. If you '
    + 'truly need fresh output (e.g. polling a log), change the command materially (different flags, a '
    + `different file, a \`date;\` prefix).${alt}`
}

function deadReason(name, failCount) {
  return `cognitex loop-guard: this ${name} call has failed ${failCount} times in a row — its failure is `
    + 'stable, not a fluke. Retrying it wastes your turn. NOT executed. Change the approach, read '
    + 'the error carefully, or ask the user.'
}

function warnReason(name, detector, strikes) {
  return `cognitex loop-guard note: you have made ${strikes} ${detector === 'near' ? 'near-identical' : 'identical'} `
    + `${name} calls now. The output is already in your context — if you are waiting on new information, `
    + 'stop repeating this and move to the next step, or change the call. One more identical call will be blocked.'
}

function alternationReason(name, len) {
  return `cognitex loop-guard note: your last ${len} calls have been alternating between the same two actions. If `
    + 'that is deliberate (e.g. read then edit in a tight loop), ignore this. If you are stuck going in '
    + 'circles, re-read your goal and the anchor, and take a different action.'
}

/**
 * The per-process guard registry (REVIEW-2026-12-16 W13). A volatile settings
 * change remounts the plugin body, which used to wipe every agent's strikes,
 * dead-end flags and pending warns — a mid-run settings edit could re-arm a
 * loop the guard had already denied. The registry lives at module scope in
 * index.js, so the state survives remounts; when the loop-guard CONFIG
 * changes, the guards are recreated fresh (new policy, new strikes).
 */
export function createGuardRegistry() {
  let guards = new WeakMap()
  let pendingWarn = new WeakMap()
  let optsKey = null
  return {
    /** The guard for `agent`, recreated when `opts` change. */
    guardFor(agent, opts) {
      const key = JSON.stringify(opts)
      if (key !== optsKey) {
        optsKey = key
        guards = new WeakMap()
        pendingWarn = new WeakMap()
      }
      let g = guards.get(agent)
      if (!g) guards.set(agent, g = createLoopGuard(opts))
      return g
    },
    // Keyed by callId so parallel calls of one agent each keep their own warn.
    setPendingWarn(agent, callId, reason) {
      let m = pendingWarn.get(agent)
      if (!m) pendingWarn.set(agent, m = new Map())
      m.set(callId, reason)
    },
    /** The pending warn for this call, cleared once read. */
    takePendingWarn(agent, callId) {
      const m = pendingWarn.get(agent)
      const reason = m?.get(callId)
      m?.delete(callId)
      return reason
    },
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Partial<typeof DEFAULTS> & { enabled?: boolean }} [config]
 * @param {ReturnType<typeof createGuardRegistry>} [registry] - pass a
 *   module-scoped registry to survive settings remounts (W13).
 */
export function apply(ctx, config = {}, registry = createGuardRegistry()) {
  if (config.enabled === false) return
  const opts = { ...DEFAULTS, ...config }
  const guardFor = agent => registry.guardFor(agent, opts)

  // Deny rung: block a call before it runs when it is over the deny threshold
  // or a known-dead failure. Warn-level hits are recorded and let through.
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent) {
      try {
        const { action, reason, detector, strikes } = guardFor(exec.agent).observe(exec.name, exec.arguments, exec.callId, callId => maskedRecallIdForCall(exec.agent.session, callId))
        if (action === 'deny') {
          registry.takePendingWarn(exec.agent, exec.callId)
          record(exec.agent.session, 'loop-guard', { reason: 'deny', callId: exec.callId, tool: exec.name, detector, strikes, text: reason })
          return { kind: 'deny', reason }
        }
        if (action === 'warn') registry.setPendingWarn(exec.agent, exec.callId, { reason, detector, strikes })
      } catch (error) {
        record(exec.agent?.session, 'error', errData('loop-guard pre-execute', error, { tool: exec.name }))
      }
    }
    return next()
  })

  // Warn rung + failure tally: after the result is known, append the steer note
  // (same content-append pattern as the nudge) and record success/failure.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (!exec.agent) return decision
    try {
      guardFor(exec.agent).reportResult(exec.name, exec.arguments, result?.isError === true)
      const pending = registry.takePendingWarn(exec.agent, exec.callId)
      if (pending !== undefined) {
        const warn = pending.reason
        const content = decision?.content ?? result?.content
        if (Array.isArray(content) && decision?.kind !== 'deny') {
          record(exec.agent.session, 'loop-guard', { reason: 'warn', callId: exec.callId, tool: exec.name, detector: pending.detector, strikes: pending.strikes, text: warn })
          return { ...decision, content: [...content, { type: 'text', text: warn }] }
        }
        record(exec.agent.session, 'loop-guard', { reason: 'warn-dropped', callId: exec.callId, tool: exec.name, detector: pending.detector, strikes: pending.strikes, text: warn })
      }
    } catch (error) {
      record(exec.agent?.session, 'error', errData('loop-guard post-execute', error, { tool: exec.name }))
    }
    return decision
  })

  // A fresh user message is new intent: clear the loop state.
  ctx.on('agent/pre-step', ({ agent, messages }, next) => {
    if (agent && messages.some(m => m.source?.kind === 'user')) guardFor(agent).reset()
    return next()
  })
}