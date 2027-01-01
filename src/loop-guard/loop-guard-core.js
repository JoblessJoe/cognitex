/**
 * loop-guard-core.js — v2 loop detection for small local models.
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
import { alternatingTailLen } from './alternation.js'
import { isMutatingCall } from './bash-mutation.js'
import { nearKey, rawKey } from './call-keys.js'
import { LOOP_GUARD_DEFAULTS } from './guard-defaults.js'
import { alternationReason, deadReason, denyReason, warnReason } from './guard-messages.js'

/**
 * Deny verdict for a call that is a known dead end (it failed `errorRepeats`
 * times in a row). A rejected call produces no result, so only a different
 * call or a fresh user message can free the model.
 */
function deadEndVerdict(state, cfg, name, near) {
  if (state.dead.has(near)) {
    return { action: 'deny', reason: deadReason(name, state.dead.get(near)), detector: 'error-blind', strikes: state.dead.get(near) }
  }
  const failCount = state.failures.get(near) ?? 0
  if (failCount >= cfg.errorRepeats) {
    state.dead.set(near, failCount)
    return { action: 'deny', reason: deadReason(name, failCount), detector: 'error-blind', strikes: failCount }
  }
  return undefined
}

/** Earlier identical calls: was their output hidden by the mask? Then "already in your context" is false — point at recall_output instead. */
function maskedIdOfEarlierCall(state, { name, near, callId, maskedLookup }) {
  if (!maskedLookup) return undefined
  let maskedId
  for (const r of state.recent) {
    if (r.near !== near || r.callId === undefined || r.callId === callId) continue
    try { maskedId ??= maskedLookup(r.callId) } catch (error) { record(null, 'error', errData('loop-guard maskedLookup', error, { tool: name })) }
  }
  return maskedId
}

/** Verdict for a call recorded in the window: deny past `denyOn`, then the alternation and strike warns, else allow. */
function strikeVerdict(state, cfg, { name, raw, near, callId, maskedLookup }) {
  const exactCount = state.recent.filter(r => r.raw === raw).length
  const nearCount = state.recent.filter(r => r.near === near).length
  const strikes = Math.max(exactCount, nearCount)
  const detector = exactCount >= nearCount ? 'exact' : 'near'
  const altLen = alternatingTailLen(state.recent.map(r => r.near))

  if (strikes >= cfg.denyOn) {
    const maskedId = maskedIdOfEarlierCall(state, { name, near, callId, maskedLookup })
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
}

/**
 * W11 soft clear (REVIEW-2026-12-16): a SUCCESSFUL call to this tool
 * means the world changed (e.g. `mkdir` fixed the path the dead
 * `cat` kept failing on), so previously dead calls to the SAME tool
 * may work now. Clears the dead flags AND failure tallies of this
 * tool's keys (observe() re-denies from the tally alone) and drops
 * the dead keys' strike history from the window — otherwise the
 * repeat counter would deny the retry on its own. A dead key of
 * ANOTHER tool stays dead until a user message.
 */
function clearDeadEndsOfTool(state, name) {
  const prefix = `${name}\u0000`
  const cleared = []
  for (const key of state.dead.keys()) {
    if (key.startsWith(prefix)) { state.dead.delete(key); cleared.push(key) }
  }
  for (const key of state.failures.keys()) {
    if (key.startsWith(prefix)) state.failures.delete(key)
  }
  if (cleared.length > 0) {
    const clearedSet = new Set(cleared)
    state.recent = state.recent.filter(r => !clearedSet.has(r.near))
  }
}

/**
 * The pure loop guard. One instance per agent.
 * @param {Partial<typeof LOOP_GUARD_DEFAULTS>} [opts]
 */
export function createLoopGuard(opts = {}) {
  const cfg = { ...LOOP_GUARD_DEFAULTS, ...opts }
  const ignored = new Set(cfg.ignoreTools ?? [])
  const isIgnored = name => ignored.has(name)
  const state = {
    /** @type {{ raw: string, near: string, name: string, callId?: string }[]} oldest-first; every observed call, denied included */
    recent: [],
    /** normalized key -> consecutive failure count */
    failures: new Map(),
    /** normalized keys whose failures made them dead ends; sticky until reset */
    dead: new Map(),
  }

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
      const deadEnd = deadEndVerdict(state, cfg, name, near)
      if (deadEnd) return deadEnd
      state.recent.push({ raw, near, name, callId })
      if (state.recent.length > cfg.window) state.recent.shift()
      return strikeVerdict(state, cfg, { name, raw, near, callId, maskedLookup })
    },

    /**
     * Record how a call ended (for the error-blind detector). Call after the
     * tool result is known.
     */
    reportResult(name, args, isError) {
      if (isIgnored(name)) return
      const near = nearKey(name, args)
      state.failures.set(near, isError ? (state.failures.get(near) ?? 0) + 1 : 0)
      if (!isError && name === 'bash') {
        // A successful bash call that differs from the repeated one means the
        // work moved on (build, fix, ...): drop the other bash keys' strike
        // history. ponytail: also blunts A-B bash alternation warns.
        state.recent = state.recent.filter(r => r.name !== 'bash' || r.near === near)
      }
      if (!isError) clearDeadEndsOfTool(state, name)
    },

    /** Clear everything: a fresh user message or a successful mutation. */
    reset() {
      state.recent = []
      state.failures.clear()
      state.dead.clear()
    },
  }
}
