/**
 * dsh plugin: registers a `compact_now` tool on `ctx.tools` so the model can
 * voluntarily trigger compaction at a point it judges safe, instead of only
 * ever being interrupted by dsh's automatic token-threshold trigger. Also
 * registers `context_status`, so the model can check real, current token
 * usage against its actual context window on demand instead of guessing
 * whether "the conversation feels long" — see context-status.js.
 *
 * Calls `ctx.compaction.compactRegion()` directly — NOT `compactNow()` (what
 * the human `/compact` command uses). `compactRegion` doesn't require an
 * idle agent, which matters because a tool's `execute()` always runs during
 * an open turn; `compactNow()` would throw `busy` on every real call here.
 * See HANDOFF.md for the full research trail.
 *
 * @module dsh-compact-now
 */

import { existsSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join, dirname, isAbsolute, relative, resolve } from 'node:path'
import { toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import { compactRange } from './src/compaction/compact-range.js'
import {
  anchorPath, completedCountOf, createStallTracker, currentTodos, firstUserText,
  parseAnchorSections, renderAnchorFile, renderAnchorInjection, readAnchorFile,
  sectionBody, writeAnchorFile, latestHumanMessage, isRedirect, isCheckpointGoal, replaceAnchorSection, SEC_GOAL, SEC_WHY, SEC_SUCCESS, SEC_DECISIONS, ANCHOR_NOTICE,
} from './src/anchor/anchor.js'
import { apply as applyLoopGuard, createGuardRegistry } from './src/loop-guard/loop-guard.js'
import { summarizeContextUsage } from './src/context/context-usage.js'
import { selectCompactableRange } from './src/compaction/select-range.js'
import { completedCount, DEFAULT_SAFE_POINT_RATIO, HARD_BACKSTOP_RATIO, finishedStep, overSafePointRatio, createCompactionGate, ABSOLUTE_BACKSTOP_RATIO, COMPACTION_COOLDOWN_DEFAULTS } from './src/compaction/safe-point.js'
import { corePolicy, headroomCappedTrigger } from './src/compaction/headroom.js'
import { DEFAULT_SUMMARY_MAX_TOKENS, scaledSummaryMaxTokens, scaledSummaryCap, tunedConfig } from './src/compaction/engine-tune.js'
import { installTerseSummarizer, uninstallTerseSummarizer, createTerseCanary } from './src/compaction/terse-summary.js'
import { biggestVisible, curateCandidates, gateCurate, isMasked, liveRecallIds, MASK_DEFAULTS, maskResults, staleToolResults, textChars } from './src/masking/mask.js'
import { capBashText, supersededReads, toolCallsById, toolNameForCalls, DEFAULT_READ_TOOLS, DEFAULT_WRITE_TOOLS } from './src/masking/reads.js'
import { ADAPTIVE_DEFAULT_MIN_SAMPLES, ADAPTIVE_YOUNG_STEPS, adaptiveMasking, loadRecallLogSnapshot, saveRecallLogSnapshot } from './src/masking/adaptive.js'
import { DEFAULT_SUMMARY_HINTS, describeAssembly, trimAssembly, withSummaryHints } from './src/context/prompt-trim.js'
import { parseSeq, recallToolOutput } from './src/masking/recall.js'
import { NUDGE_DEFAULTS, nextNudge } from './src/context/nudge.js'
import { labelMessage, labelSurfaceInjections, needsNoticeLabel } from './src/context/attribution.js'
import { expireBusy, poolPressure, SHARED_BACKSTOP_RATIO, sharedWindow, withWindow } from './src/context/shared-pool.js'
import { cognitexHome, errData, noteStep, record, sha256, stepOf } from './src/infra/ledger.js'
import { appendSafe, assertOwnedPlain, ensureDir, writeFileSafe } from './src/infra/safe-fs.js'

export const name = 'tool-compact-now'
// `compaction` deliberately NOT in `inject`: that would make this plugin's
// boot depend on the service existing, and not every profile bundle ships a
// compaction backend (e.g. dsh-web-app doesn't) — a hard inject broke boot
// on any profile that lacks one. Looked up via `ctx.get()` at call time
// instead, same as core's own optional-sibling-service pattern
// (compaction-basic's own `toolResultPruner` lookup).
export const inject = ['tools']

/**
 * Settings, as the Plugins page sees them. Every key is optional: a missing
 * key means "use the default", and `false` (where allowed) means "off". Extra
 * keys (`prompt`, …) stay legal so hand-edited profiles keep working.
 */
const off = schema => z.union([z.const(false), schema])
// Every field is `.volatile()`: dsh builds settings forms from live fields only.
export const Config = z.object({
  hardRatio: off(z.number().min(0.5).max(0.98)).volatile()
    .description('Compact at ANY step past this share of the window, even mid-task. Default 0.85; false = off.'),
  safePointRatio: off(z.number().min(0.2).max(0.95)).volatile()
    .description('Compact on its own once usage passes this share of the window and a job just finished. Default 0.65; false = never.'),
  compactionCooldown: off(z.object({
    steps: z.natural().min(1),
    minGain: z.number().min(0).max(0.9),
  })).volatile().description(`Skip a compaction when fewer than \`steps\` steps (default ${COMPACTION_COOLDOWN_DEFAULTS.steps}) passed since this chat's last one, or when the last one freed less than \`minGain\` of the window (default ${COMPACTION_COOLDOWN_DEFAULTS.minGain}). Never applies above ${ABSOLUTE_BACKSTOP_RATIO * 100}% usage. false = off.`),
  nudge: off(z.object({
    threshold: z.number().min(0.2).max(0.95),
    within: z.number().min(0.02).max(0.5),
    step: z.number().min(0.01).max(0.25),
  })).volatile().description('Reminders to the agent near the threshold. false = off.'),
  mask: off(z.object({
    afterSteps: z.natural().min(1),
    minChars: z.natural().min(100),
    previewChars: z.natural().min(0),
    batchRatio: z.number().min(0.01).max(0.5),
    dedupeReads: z.boolean(),
    neverMask: z.array(z.string()).default([...MASK_DEFAULTS.neverMask]),
    readTools: z.array(z.string()).default([...DEFAULT_READ_TOOLS]),
    writeTools: z.array(z.string()).default([...DEFAULT_WRITE_TOOLS]),
  })).volatile().description('Hide old, big tool output (recallable). false = never.'),
  bashMaxChars: off(z.natural().min(1000)).volatile().description('Cut one bash result longer than this. Default 8000; false = no cap.'),
  bashCap: z.union([z.const('head-tail'), z.const('errors')]).volatile().description('How a long bash result is cut.'),
  bashCapPatterns: z.string().max(200).volatile().description('Regex for error lines when bashCap is "errors".'),
  maxOutputTokens: off(z.natural().min(1024)).volatile().description('Reply reserve per request. Default 16384; false = leave as is.'),
  summaryMaxTokens: off(z.natural().min(1024)).volatile().description('Force compaction headroom AND summary cap to this value. Default (unset): headroom ~5% of the window, summary cap ~12% (both 4096-16384); false = leave the engine alone.'),
  adaptive: z.union([z.boolean(), z.object({ minSamples: z.natural().min(1) })]).volatile().description('Learn from recall_output which output is safe to hide sooner.'),
  summaryHints: z.union([z.boolean(), z.string()]).volatile().description('Add a short hint telling the summarizer what to keep. false = off.'),
  terseSummary: z.boolean().volatile().description('Swap the compaction instruction for the terse variant (text-only role line, running tallies, copy-only numbers). Default true; false = core instruction.'),
  anchor: off(z.object({
    enabled: z.boolean(),
    dir: z.string(),
    everySteps: z.natural().min(3).max(200),
    stallSteps: z.natural().min(2).max(100),
    goalReset: z.union([z.const('auto'), z.const('manual')]),
    retainDays: z.natural().min(1).max(3650),
  })).volatile().description('Durable goal anchor: a Markdown file outside the conversation holding the verbatim goal + plan, re-injected after compaction and periodically so a long task cannot drift. goalReset: "auto" (default) re-captures the Goal when a new human message is a redirect (old goal kept under Previous goals); "manual" never changes it. retainDays (default 30): anchor files older than this are deleted at startup. false = off.'),
  loopGuard: off(z.object({
    window: z.natural().min(5).max(100),
    warnOn: z.natural().min(2).max(10),
    denyOn: z.natural().min(2).max(10),
    errorRepeats: z.natural().min(2).max(10),
    alternationMin: z.natural().min(3).max(20),
    ignoreTools: z.array(z.string()),
  })).volatile().description('Loop guard v2: warn then deny on repeated (near-)identical calls, alternating A-B-A-B runs, and retrying failed calls. false = off (dsh-loop-breaker v1 does not need to be installed).'),
  prompt: z.object({
    report: z.boolean(),
    dropSections: z.array(z.string()),
    sections: z.dict(z.string()),
    maxSectionChars: off(z.natural().min(1)),
    maxContextChars: off(z.natural().min(1)),
  }).volatile().description('System-prompt assembly: report section sizes, drop/replace sections, cap section/context size.'),
  attribution: z.boolean().volatile().description('Label harness-injected user-role messages (agent instructions, runtime context, subagent results, compaction checkpoints, ...) with their source and "NOT sent by the user", so weak models stop reading repeated injections as user messages. Default true; false = off.'),
})

/** Plain values of a config whose live fields are `Volatile` references (`.get()`); plain configs pass through. */
export function snapshot(config) {
  // Schema keys too: a live field that was unset at load may not be an own key yet.
  const keys = new Set([...Object.keys(Config.dict ?? {}), ...Object.keys(config ?? {})])
  const out = {}
  for (const k of keys) {
    const v = config?.[k]
    const value = typeof v?.get === 'function' ? v.get() : v
    if (value !== undefined) out[k] = value
  }
  return out
}

const DESCRIPTION =
  'Compact older conversation history, only when your current job is finished (e.g. a todo '
  + 'item just completed, nothing in progress) AND usage is high: roughly 65% of the window or '
  + 'more, or a reminder told you to. Do NOT call it at low or moderate usage — context is '
  + 'useful, and a summary loses detail you may still need (goals, exact paths, rules). '
  + 'Never mid-edit or with unfinished work. Exception: if the very next step is huge (a big '
  + 'file read, a subagent dispatch) and clearly will not fit in the room left, compact first. '
  + 'Call context_status first if unsure. It no-ops if there is not enough history to compact.'

/**
 * Compact the largest safe span of `agent`'s history. Shared by the
 * `compact_now` tool and the automatic safe-point trigger.
 * @returns {Promise<{ compacted: false } | { compacted: true, shadowedCount: number, shadowedTokenCount: number }>}
 */
async function compactAgent(ctx, compaction, agent, signal, window, cause = 'unknown') {
  const session = agent.session
  const usedBefore = usageOf(ctx, session).usedTokens ?? null
  const range = selectCompactableRange(session, toolPairingBalancedBefore, retainFor(ctx, compaction, session, window))
  if (range === null) {
    record(session, 'compaction', { reason: 'no-compactable-range', cause, tokensBefore: usedBefore, compacted: false })
    return { compacted: false }
  }
  try {
    const result = await compactRange(compaction, agent, range, signal)
    record(session, 'compaction', {
      reason: result.compacted ? 'compacted' : 'nothing-compacted', cause, compacted: result.compacted === true,
      tokensBefore: usedBefore, tokensAfter: usageOf(ctx, session).usedTokens ?? null,
      range, shadowedCount: result.shadowedCount ?? null, shadowedTokenCount: result.shadowedTokenCount ?? null,
    })
    return result
  } catch (error) {
    record(session, 'error', errData('compactAgent', error, { cause, range }))
    throw error
  }
}

/**
 * The compaction service `agent` runs with. Simple profiles mount it on the
 * host plane next to this plugin; dsh-web-app presets mount a private one
 * inside an isolated group, reachable only through the preset registry.
 */
function compactionFor(ctx, agent) {
  return ctx.get('compaction') ?? ctx.get('agentPresets')?.serviceFor(agent, 'compaction')
}

/**
 * Verbatim tail to keep when compacting: the engine's own `retainRatio` (core
 * default 0.16) of the window, priced by the token meter, like core's own
 * selection. Empty (= keep only the last node) when anything is unknown.
 * `window` overrides the reported window (a chat's share of a shared pool).
 */
function retainFor(ctx, compaction, session, sharedWindow) {
  const log = reason => {
    const msg = `cognitex: retainFor fell back to keep-last-node (${reason}); compaction will be more aggressive than retainRatio suggests`
    const logger = ctx.logger?.warn ?? console.warn
    logger.call(ctx.logger ?? console, msg)
    record(session, 'compaction-fallback', { reason: 'retain-keep-last-node', detail: reason })
    queueNotice(session, msg)
  }
  try {
    const meter = ctx.get('tokenMeter')
    const projections = ctx.get('sessionProjections')
    const window = sharedWindow ?? (projections ? pressureStateOf(projections, session)?.contextWindow : undefined)
    if (!meter || !window) {
      log(!meter ? 'token meter unavailable' : 'context window unknown')
      return {}
    }
    const ratio = typeof compaction?.config?.retainRatio === 'number' ? compaction.config.retainRatio : 0.16
    const retainTokens = typeof compaction?.config?.retainTokens === 'number'
      ? compaction.config.retainTokens
      : Math.floor(window * ratio)
    return { nodes: meter.measure(session).nodes, retainTokens }
  } catch (err) {
    record(session, 'error', errData('retainFor measurement', err))
    log(`measurement failed: ${err?.message ?? err}`)
    return {}
  }
}

/**
 * Memoized read of the `contextPressure` projection state, keyed by
 * (session id, session seq).
 *
 * Why not `projections.stateOf(session, key)` directly:
 *  - it is deprecated (one warning per key per registry, then removal risk);
 *  - it re-folds every registered unit to the session cursor on EVERY call,
 *    and `poolShare` reads it once per live chat on every pre-step.
 *
 * The state is a pure fold of committed events, so the same `session.seq`
 * always yields the same state — the memo is semantically identical, and
 * appending anything (masking, compaction, a step) moves the seq and busts
 * the cache for free. This is also the single choke point to rewrite when
 * upstream finally removes `stateOf` (BUGS.md 2026-12-13).
 * @param {any} projections - the `sessionProjections` service
 * @param {any} session
 */
const pressureMemo = new WeakMap()
/** Sessions remembered per registry; the oldest are dropped past this (Map order = insertion). */
const PRESSURE_MEMO_MAX_SESSIONS = 64
export function pressureStateOf(projections, session) {
  let bySession = pressureMemo.get(projections)
  if (!bySession) pressureMemo.set(projections, bySession = new Map())
  const cached = bySession.get(session.id)
  if (cached !== undefined && cached.seq === session.seq) return cached.state
  const state = projections.stateOf(session, 'contextPressure')
  if (bySession.size >= PRESSURE_MEMO_MAX_SESSIONS) {
    for (const id of bySession.keys()) {
      if (bySession.size < PRESSURE_MEMO_MAX_SESSIONS) break
      if (id !== session.id) bySession.delete(id)
    }
  }
  bySession.set(session.id, { seq: session.seq, state })
  return state
}

/** Current usage for `session`, via token-meter's contextPressure projection. */
function usageOf(ctx, session) {
  const projections = ctx.get('sessionProjections')
  if (!projections) return { available: false }
  return summarizeContextUsage(pressureStateOf(projections, session))
}

/**
 * Per-session compaction counter (session.id -> count), maintained from the
 * `compaction/end` events below and PERSISTED to
 * `~/.dsh/cognitex/compactions.json` so the count survives dsh restarts
 * (same durability pattern as the recall-log snapshot, F2). The count is the
 * number of successful compactions observed for that session id across all
 * process lifetimes. Bounded: oldest entries evict past the cap (both in
 * memory and on save).
 */
const compactionCounts = new Map()
const COMPACTION_COUNT_MAX_SESSIONS = 512
export const compactionCountsPath = () => join(cognitexHome(), 'compactions.json')

/**
 * Read the persisted counter snapshot. Returns an empty Map on any problem
 * (missing, corrupt, wrong shape) — the counter just starts fresh.
 * @param {string} [path]
 * @returns {Map<string, number>}
 */
export function loadCompactionCounts(path = compactionCountsPath()) {
  const out = new Map()
  let data
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') record(null, 'error', errData('loadCompactionCounts', error, { path }))
    return out
  }
  if (!data || data.version !== 1 || !data.counts || typeof data.counts !== 'object') return out
  for (const [id, count] of Object.entries(data.counts)) {
    if (typeof id === 'string' && id !== '' && Number.isSafeInteger(count) && count > 0) out.set(id, count)
    if (out.size >= COMPACTION_COUNT_MAX_SESSIONS) break
  }
  return out
}

/**
 * Write the counter snapshot atomically (tmp + rename). Never throws:
 * persistence is best-effort, never worth breaking a turn over.
 * @param {Map<string, number>} counts
 * @param {string} [path]
 * @returns {boolean} whether the write succeeded.
 */
export function saveCompactionCounts(counts, path = compactionCountsPath()) {
  try {
    // Merge-on-save: another process may have bumped other sessions since we loaded.
    // Per id the larger count wins; file-only ids go first (oldest) so the cap trims LRU.
    const merged = loadCompactionCounts(path)
    for (const [id, n] of counts) { const f = merged.get(id) ?? 0; merged.delete(id); merged.set(id, Math.max(n, f)) }
    while (merged.size > COMPACTION_COUNT_MAX_SESSIONS) merged.delete(merged.keys().next().value)
    counts.clear()
    for (const [id, n] of merged) counts.set(id, n)
    writeFileSafe(path, JSON.stringify({ version: 1, counts: Object.fromEntries(counts) }))
    return true
  } catch (error) {
    record(null, 'error', errData('saveCompactionCounts', error, { path }))
    return false
  }
}

/** Seed the in-memory counter from the persisted snapshot once per process. */
for (const [id, count] of loadCompactionCounts()) compactionCounts.set(id, count)

/**
 * Record one successful compaction for `id`; returns the new count.
 * @param {string} id - session id
 * @param {{ path?: string }} [opts] - snapshot path override (tests only)
 */
export function noteCompaction(id, opts = {}) {
  const count = (compactionCounts.get(id) ?? 0) + 1
  compactionCounts.delete(id) // delete then set: Map order is recency, so eviction below is LRU
  compactionCounts.set(id, count)
  while (compactionCounts.size > COMPACTION_COUNT_MAX_SESSIONS) {
    const oldest = compactionCounts.keys().next().value
    if (oldest === undefined) break
    compactionCounts.delete(oldest)
  }
  saveCompactionCounts(compactionCounts, opts.path)
  return count
}
/** Compactions counted so far for `id` (0 when never seen). */
export function compactionCountOf(id) {
  return compactionCounts.get(id) ?? 0
}

/**
 * Canary for the deprecated `agent/request` hook (BUGS.md 2026-12-10).
 *
 * The reply-reserve cap rides a hook dsh has deprecated with NO sanctioned
 * replacement for per-request control overrides — and dsh does not error on
 * listeners for removed events. If core ever drops the hook, the cap dies
 * silently and compaction-basic's trigger math silently changes (the
 * "~33% compaction" bug comes back with no signal). Every step issues
 * exactly one request, so `threshold` steps with zero hook fires means the
 * hook is dead: warn once. Pure; index.js wires the counters.
 * @param {{ threshold?: number, warn: () => void }} deps
 */
export function createCapCanary({ threshold = 8, warn }) {
  let steps = 0
  let fires = 0
  let warned = false
  return {
    noteStep() { steps += 1 },
    noteFire() { fires += 1 },
    /** @returns {boolean} true when the warning was just emitted. */
    check() {
      if (warned || steps < threshold || fires > 0) return false
      warned = true
      warn()
      return true
    },
  }
}

/**
 * Reap anchor files for sessions closed longer than `maxAgeMs`. Every session
 * with the anchor enabled leaves a `~/.dsh/anchors/<session>.md` behind; without
 * this they accumulate forever (one small file per chat, thousands over a
 * lifetime). Same reaping pattern as `reapFullOutputDir` for capped bash
 * output: age on mtime, regular files only, never throw into boot. The anchor
 * is per-session state, so a file older than 30 days belongs to a session
 * that is gone or archived — nothing reads it back.
 * @param {string} dir anchor directory
 * @param {{ maxAgeMs?: number, now?: number }} [options]
 * @returns {number} files removed
 */
export function reapAnchorFiles(dir, { maxAgeMs = ANCHOR_MAX_AGE_MS, now = Date.now() } = {}) {
  let removed = 0
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') record(null, 'error', errData('reapAnchorFiles readdir', error, { dir }))
    return 0 // no directory yet: nothing to reap
  }
  for (const entry of entries) {
    // Anchor files (`<session>.md`) and orphaned atomic-write temp files
    // (`<session>.md.tmp-<pid>`, left behind if a write crashed — B8).
    if (!entry.isFile() || !(entry.name.endsWith('.md') || /\.md\.tmp-\d+$/.test(entry.name))) continue
    const path = join(dir, entry.name)
    let stat
    try {
      stat = statSync(path)
    } catch (error) {
      record(null, 'error', errData('reapAnchorFiles stat', error, { path }))
      continue
    }
    if (now - stat.mtimeMs <= maxAgeMs) continue
    try {
      unlinkSync(path)
      removed += 1
    } catch (error) {
      record(null, 'error', errData('reapAnchorFiles unlink', error, { path })) // not worth breaking boot over
    }
  }
  return removed
}

/** Anchor files older than this are reaped at startup (30 days). */
export const ANCHOR_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
/** Whether the startup sweep of ~/.dsh/anchors already ran this process. */
let reapedAnchorDirs = false


// ---- dsh compatibility gate (S5) --------------------------------------------
/** History rewrites (masking, curate, attribution relabel) were only tested against this dsh-compaction range. */
export const TESTED_DSH_RANGE = { min: '0.2.0-rc.2', maxExclusive: '0.3.0' }

function parseVer(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.]+))?/.exec(String(v ?? ''))
  return m ? { n: [+m[1], +m[2], +m[3]], pre: m[4]?.split('.') } : null
}
/** semver-ish compare (prerelease < release; prerelease ids compared piecewise). */
function cmpVer(a, b) {
  for (let i = 0; i < 3; i += 1) if (a.n[i] !== b.n[i]) return a.n[i] < b.n[i] ? -1 : 1
  if (!a.pre && !b.pre) return 0
  if (!a.pre) return 1
  if (!b.pre) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    const x = a.pre[i]; const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x); const ny = /^\d+$/.test(y)
    if (nx && ny) return +x < +y ? -1 : 1
    if (nx !== ny) return nx ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}
/** @returns {{ ok: boolean, unknown?: boolean, version?: string }} unknown versions are allowed (recorded by the caller). */
export function checkDshCompat(version) {
  const v = parseVer(version)
  if (!v) return { ok: true, unknown: true }
  const ok = cmpVer(v, parseVer(TESTED_DSH_RANGE.min)) >= 0 && cmpVer(v, parseVer(TESTED_DSH_RANGE.maxExclusive)) < 0
  return { ok, version: String(version) }
}
let forcedDshVersion = null
/** Test seam: pretend this dsh version is installed (undefined resets to detection). */
export function setDshVersionForTest(v) { forcedDshVersion = v === undefined ? null : v }
/** Installed `@deepseek-ai/dsh-compaction` version, or undefined when it can't be found. */
function detectDshVersion() {
  if (forcedDshVersion !== null) return forcedDshVersion
  try {
    let dir = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-compaction')))
    for (let i = 0; i < 6; i += 1, dir = dirname(dir)) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
        if (pkg.name === '@deepseek-ai/dsh-compaction') return pkg.version
      } catch { /* ledger-exempt: no package.json at this level; keep walking up */ }
    }
  } catch { /* ledger-exempt: package not resolvable; version stays unknown and the caller records that */ }
  return undefined
}
let compatNoticed = false

// ---- bashCapPatterns validation (B12) ---------------------------------------
const BASH_PATTERN_MAX_LEN = 200
/** Heuristic ReDoS guard: a quantified group that itself contains a quantifier, e.g. (a+)+ or (.*)*. */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d)/
/**
 * Compile the user's error-line regex. Never throws: a bad value yields
 * `{ pattern: undefined, fallback: <reason> }` (the caller records it and the
 * default pattern is used). `undefined` input = nothing configured.
 * @returns {{ pattern?: RegExp, fallback: string | null }}
 */
export function compileBashCapPattern(value) {
  if (value === undefined) return { pattern: undefined, fallback: null }
  const source = value instanceof RegExp ? value.source : value
  if (typeof source !== 'string') return { pattern: undefined, fallback: 'wrong-type' }
  if (source.length > BASH_PATTERN_MAX_LEN) return { pattern: undefined, fallback: 'too-long' }
  if (NESTED_QUANTIFIER.test(source)) return { pattern: undefined, fallback: 'nested-quantifier' }
  try {
    return { pattern: value instanceof RegExp ? value : new RegExp(source, 'i'), fallback: null }
  } catch {
    return { pattern: undefined, fallback: 'invalid-regex' } // ledger-exempt: returned as `fallback`, the caller records it
  }
}

// ---- COGNITEX_TRACE (S8) ----------------------------------------------------
/**
 * Where a debug trace may be written: inside COGNITEX_HOME (dirs are ours), or
 * an existing/new plain file whose parent directory path has no symlinks. The
 * append itself is O_NOFOLLOW + owner-checked.
 * @returns {{ ok: boolean, path?: string, inside?: boolean, reason?: string }}
 */
export function traceTarget(path) {
  if (!path) return { ok: false, reason: 'unset' }
  const abs = resolve(path)
  const rel = relative(resolve(cognitexHome()), abs)
  const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  try {
    if (inside) { ensureDir(dirname(abs)); assertOwnedPlain(abs); return { ok: true, path: abs, inside } }
    if (realpathSync(dirname(abs)) !== dirname(abs)) return { ok: false, reason: 'symlinked-parent' }
    const st = assertOwnedPlain(abs)
    if (st && !st.isFile()) return { ok: false, reason: 'not-a-file' }
    return { ok: true, path: abs, inside }
  } catch (error) {
    return { ok: false, reason: error?.code === 'ESYMLINK' ? 'symlink' : String(error?.message ?? error) } // ledger-exempt: returned as `reason`, the caller records it
  }
}
let traceRejected = false
/** One trace line; any problem is recorded (rejection once per process). */
function traceWrite(session, obj) {
  const want = process.env.COGNITEX_TRACE
  if (!want) return
  const t = traceTarget(want)
  if (!t.ok) {
    if (!traceRejected) { traceRejected = true; record(session, 'notice', { reason: 'trace-path-rejected', path: want, why: t.reason }) }
    return
  }
  try {
    appendSafe(t.path, JSON.stringify({ t: Date.now(), ...obj }) + '\n', { mkdir: false })
  } catch (error) {
    record(session, 'error', errData('COGNITEX_TRACE write', error))
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{
 *   safePointRatio?: number | false,
 *   hardRatio?: number | false,
 *   summaryMaxTokens?: number | false,
 *   mask?: false | Partial<typeof MASK_DEFAULTS>,
 *   maxOutputTokens?: number | false,
 *   bashMaxChars?: number | false,
 *   bashCap?: 'head-tail' | 'errors',
 *   bashCapPatterns?: string | RegExp,
 *   adaptive?: boolean | { minSamples?: number },
 *   summaryHints?: boolean | string,
 *   nudge?: false | { threshold?: number, within?: number, step?: number },
 *   prompt?: object,
 * }} [config]
 *   - `nudge`: reminders appended to tool results as usage nears `threshold`
 *     (default `safePointRatio`): from `threshold - within` (0.15), every `step`
 *     (0.05). The model decides; `false` turns it off.
 *   - `safePointRatio`: usage fraction (0-1) at which finishing a todo item
 *     compacts automatically; `false` turns it off. Default 0.65.
 *   - `summaryMaxTokens`: force headroom AND summary cap onto the live
 *     compaction-basic engine; `false` leaves the engine alone. Default
 *     (unset): headroom ~5% of the window, summary cap ~12% (see
 *     engine-tune.js); measured summaries at 64k run p90 ~4.8k tokens.
 *   - `mask`: batched masking of stale tool output and outdated file reads;
 *     `false` turns it off.
 *   - `maxOutputTokens`: cap on each request's reply reserve; `false` = off. Default 16384.
 *   - `bashMaxChars`: cap on one `bash`/`job_output` result (the full output is
 *     saved to a temp file either way); `false` = off. Default 8000. `read`
 *     results are no longer capped (v0.5.0).
 *   - `bashCap`: how the bash cap cuts. `"head-tail"` (default) keeps the head
 *     and tail; `"errors"` keeps error lines + the last N, falling back to
 *     head-tail when that is smaller.
 *   - `bashCapPatterns`: regex (string or RegExp) for the error lines in
 *     `bashCap: "errors"`. Default matches error|fail|fatal|exception|traceback|✘.
 *   - `adaptive`: let the mask policy learn from `recall_output` usage (never
 *     recalled -> mask sooner; recalled >=2x -> keep longer); `false` disables.
 *     `{ minSamples }` sets the per-class sample floor. Default on, minSamples 3.
 *   - `summaryHints`: inject a conditional compaction-guidance section into the
 *     system prompt to steer summaries; `false` disables; a string replaces the
 *     default text. Default on.
 *   - `prompt`: `{ report, dropSections, sections, maxSectionChars, maxContextChars }`.
 */
export function apply(ctx, config = {}) {
  // Live settings: a volatile edit remounts the body with fresh values, no dsh restart.
  // Per-agent state (chats, loop-guard strikes, stall trackers, nudge levels,
  // recall log, safe-point flags) is module-scoped and survives the remount
  // (REVIEW-2026-12-16 W13); only per-mount bookkeeping like the assembly-size
  // log report resets.
  let live
  let mounted
  const mount = () => {
    const values = snapshot(config)
    const key = JSON.stringify(values)
    if (key === mounted) return // some other plugin's live field changed
    mounted = key
    live?.dispose()
    live = ctx.plugin({ name: 'cognitex-live', inject: ['tools'], apply: child => body(child, values) })
  }
  mount()
  ctx.on('loader/volatile-update', mount)
}

// ---- module-scoped per-agent / per-process state (REVIEW-2026-12-16 W13) ---
// A volatile settings edit remounts body() (dispose + re-apply). Everything
// below lives OUTSIDE body() so it survives that remount: loop-guard strikes,
// the stall tracker, nudge levels, the atSafePoint flags, the recall log and
// the live-chats registry no longer reset mid-run. Keyed by agent object /
// session id; WeakMap/WeakSet so closed agents are collected as before.
// The recall log is ALSO snapshotted to disk (adaptive.js) so the adaptive
// policy survives a full process restart (F2).
const chats = new Map() // session id -> { ref: WeakRef<agent>, busy, at: last event time (ms) }
const compactionGate = createCompactionGate()
const anchorState = new WeakMap() // agent -> { step, lastPercent, compactedFlag, goalFragment, stall, lastInjectStep, lastStallInject, lastCompleted }
const warnedHeadroom = new WeakMap() // compaction service -> Set<contextWindow>
const lastCompleted = new WeakMap() // agent -> last todo_write completed count
const atSafePoint = new WeakSet() // agents with a pending safe boundary
const nudgeState = new WeakMap() // agent -> { level, done }
const recallLog = new Map() // seq -> { name, count, masked } — the adaptive policy's only state
const guardRegistry = createGuardRegistry() // loop-guard state, recreated on config change

// Operator notices (2026-12-26 scan, INVISIBLE-OUTPUTS): things the plugin
// wants the OPERATOR to see — a safety feature died, a write failed,
// compaction got more aggressive than configured. Log-only `warn()` never
// reaches chat, so these are also queued and appended to the next tool result
// of the owning session as one labeled `[cognitex notice …]` block: the same
// transparent content-append the nudges use. Module-scoped like everything
// else here, so notices survive a settings remount. Telemetry (info()) stays
// log-only on purpose.
const pendingNotices = new Map() // session id -> [text]
const pendingGlobalNotices = [] // process-level notices with no owning session
export function queueNotice(session, msg) {
  const text = String(msg).replace(/^cognitex:\s*/, '')
  const id = session?.id
  const list = id ? (pendingNotices.get(id) ?? []) : pendingGlobalNotices
  if (list.length >= 5) {
    // A stuck warning loop must not flood chat; the overflow is counted and
    // ledgered, and the count rides on the next delivered block.
    droppedNotices.set(id ?? GLOBAL, (droppedNotices.get(id ?? GLOBAL) ?? 0) + 1)
    record(session, 'notice', { reason: 'dropped-queue-full', text })
    return
  }
  list.push(text)
  if (id) pendingNotices.set(id, list)
  record(session, 'notice', { reason: 'queued', text })
}
const GLOBAL = '\u0000global'
const droppedNotices = new Map() // session id | GLOBAL -> notices dropped past the cap since the last delivery
function formatNotices(list, dropped = 0) {
  const more = dropped > 0 ? ` (+${dropped} more notices dropped; see the cognitex ledger)` : ''
  return `[cognitex notice — plugin events you should see: ${list.join(' | ')}${more}]`
}
/** Pending notices of `session` (plus process-level ones) as one labeled block, or undefined. Does not drain. */
function deliverNotices(session) {
  const id = session?.id
  const list = id ? pendingNotices.get(id) : undefined
  if (list?.length) {
    pendingNotices.delete(id)
    const dropped = droppedNotices.get(id) ?? 0
    droppedNotices.delete(id)
    return { text: formatNotices(list, dropped), count: list.length, dropped }
  }
  if (pendingGlobalNotices.length) {
    const dropped = droppedNotices.get(GLOBAL) ?? 0
    droppedNotices.delete(GLOBAL)
    const items = pendingGlobalNotices.splice(0)
    return { text: formatNotices(items, dropped), count: items.length, dropped }
  }
  return undefined
}
export function takeNotices(session) {
  return deliverNotices(session)?.text
}
/**
 * The agent went idle: any notice still queued has no tool result to ride on
 * until the next turn. Ledger them now (a reviewer sees them even if the chat
 * ends here); they stay queued and are still delivered on the next result.
 */
function flushNoticesAtIdle(session) {
  const id = session?.id
  const list = id ? pendingNotices.get(id) : undefined
  const dropped = droppedNotices.get(id) ?? 0
  if (!list?.length && dropped === 0) return
  record(session, 'notice', { reason: 'undelivered-at-idle', count: list?.length ?? 0, dropped, text: (list ?? []).join(' | ') })
}

// Seed the recall log from the persisted snapshot once per process (F2). A
// corrupt/missing file simply starts fresh (loadRecallLogSnapshot never
// throws). Rows keep their masking-session binding (`session`, 2026-12-27
// review): a recall of a bare seq this session never masked does not bump
// another session's count. Pre-fix snapshots have no binding and still count
// (legacy behavior, one process generation).
for (const entry of loadRecallLogSnapshot()) {
  if (!recallLog.has(entry.seq)) recallLog.set(entry.seq, { name: entry.name, count: entry.count, masked: entry.masked, ...(entry.step !== undefined ? { step: entry.step } : {}), ...(entry.model ? { model: entry.model } : {}), ...(entry.session ? { session: entry.session } : {}) })
}

/** Throttled recall-log snapshot save (F2). Forced on every masking batch. */
let lastRecallLogSave = 0
function saveRecallLogSnapshotThrottled(force = false) {
  const now = Date.now()
  if (!force && now - lastRecallLogSave < RECALL_LOG_SAVE_THROTTLE_MS) return
  lastRecallLogSave = now
  saveRecallLogSnapshot([...recallLog.values()])
}
/** Min ms between two throttled snapshot saves. */
const RECALL_LOG_SAVE_THROTTLE_MS = 5_000

function body(ctx, config) {
  // --- 0. shared KV pool (see shared-pool.js) -----------------------------
  // Every chat and subagent in this process, by session id, and whether it is
  // running. WeakRef: a closed chat's session can still be garbage-collected.
  // (`chats` is module-scoped — W13 — so it survives a settings remount.)
  ctx.on('agent/status', ({ status, agent }, next) => {
    const id = agent?.session?.id
    if (id) {
      const fresh = !chats.has(id)
      chats.set(id, { ref: new WeakRef(agent), busy: status !== 'idle', at: Date.now() })
      // A subagent just got dispatched: warn when the pool has no room for it.
      if (fresh && status !== 'idle' && (agent.session.header?.delegationDepth ?? 0) > 0) {
        poolShare(agent.session).then(share => {
          if (!share) return
          const running = busyOnModel(share.chats, share.target)
          const { tight, freeTokens } = poolPressure(share.pool, running, share.reserve)
          if (tight) {
            const msg = `cognitex: subagent dispatched into a tight shared KV pool (${freeTokens} of ${share.pool} tokens free, ${running.length} running); the bigger chats will compact to make room`
            warn(msg)
            record(agent.session, 'pool-tight', { reason: 'subagent-dispatched', freeTokens, pool: share.pool, running: running.length })
            queueNotice(agent.session, msg)
          }
        }).catch(error => record(agent.session, 'error', errData('subagent pool check', error)))
      }
      if (status === 'idle') flushNoticesAtIdle(agent.session)
    }
    return next?.()
  })
  const liveChats = () => {
    expireBusy(chats, Date.now(), undefined, (id, idleMs) => {
      record(chats.get(id)?.ref.deref()?.session ?? null, 'chat-busy-expired', { reason: 'no-event-within-ttl', chatId: id, idleMs })
    })
    const out = []
    for (const [id, chat] of chats) {
      const agent = chat.ref.deref()
      if (agent) out.push({ id, agent, busy: chat.busy })
      else chats.delete(id)
    }
    return out
  }
  const routeOf = session => session.requestContext?.()
  // Room each running chat keeps free on a shared pool: its reply, or a compaction summary.
  // `false` means "off" — the cap is disabled, so the reply takes no pool room
  // (2026-12-27 review: the old code reserved the default size anyway,
  // contradicting false=off). A missing value falls back to the default.
  const poolReserve = Math.max(
    config.maxOutputTokens === false ? 0 : config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    config.summaryMaxTokens === false ? 0 : config.summaryMaxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS,
  )

  /** This chat's share of a shared KV pool, or undefined when its model has none. */
  async function poolShare(session) {
    const target = routeOf(session)
    const pools = ctx.get('llmContextPools')
    if (!target || typeof pools?.sharedPool !== 'function') return undefined
    const pool = await pools.sharedPool(target.provider, target.model).catch(error => {
      record(session, 'error', errData('sharedPool lookup', error, { provider: target.provider, model: target.model }))
      return undefined
    })
    if (!pool) return undefined
    const others = liveChats().map(({ id, agent, busy }) => ({
      id, busy, ...routeOf(agent.session), usedTokens: usageOf(ctx, agent.session).usedTokens,
    }))
    return { ...sharedWindow(pool, session.id, others, target, poolReserve), reserve: poolReserve, chats: others, target }
  }

  /**
   * Everyone on this chat's pool for the meter's split view: this chat plus
   * every running chat on the same model, each with its own fair window.
   */
  function poolChats(share, selfId) {
    const sameModel = share.chats.filter(c => c.provider === share.target.provider && c.model === share.target.model)
    // The viewer always shows up, idle or not (without changing anyone's budget).
    const viewerParent = chats.get(selfId)?.ref.deref()?.session.header?.parentSession
    return sameModel.filter(c => c.busy || c.id === selfId).map(c => {
      const header = chats.get(c.id)?.ref.deref()?.session.header ?? {}
      const depth = header.delegationDepth ?? 0
      return {
        self: c.id === selfId,
        label: depth > 0 ? (header.agentPreset ?? 'subagent')
          : c.id === selfId ? 'this chat' : c.id === viewerParent ? 'main chat' : 'other chat',
        depth,
        usedTokens: c.usedTokens ?? 0,
        contextWindow: sharedWindow(share.pool, c.id, sameModel, share.target, share.reserve).contextWindow,
      }
    }).sort((a, b) => Number(b.self) - Number(a.self) || a.depth - b.depth || b.usedTokens - a.usedTokens)
  }

  // Read-only route for the composer meter (client.js): this chat's usage
  // against its real window. Only on profiles with a web server.
  ctx.inject(['webServer'], web => web.effect(() => web.webServer.register({
    kind: 'exact',
    path: '/cognitex/window',
    handler: async (req, res) => {
      // Same login check as dsh's own routes. Fail CLOSED: no connection
      // service, or one without a requestRejection method (older dsh), means
      // 403 — the old `?.() ?? (conn ? undefined : 403)` let a service that
      // exists but lacks the method through unauthenticated.
      const conn = ctx.get('connection')
      const rejection = typeof conn?.requestRejection === 'function' ? conn.requestRejection(req) : 403
      if (rejection) {
        res.writeHead(rejection)
        res.end()
        return
      }
      let body = {}
      try {
        // F4 (REVIEW-2026-12-16): the EFFECTIVE config is session-independent
        // — serve it always (the settings card fetches without a session id,
        // so gating it on `agent` made the whole live-defaults path a no-op).
        body = { config: effectiveConfig(config) }
        const id = new URL(req.url || '/', 'http://localhost').searchParams.get('session')
        const agent = id ? chats.get(id)?.ref.deref() : undefined
        if (agent) {
          const share = await poolShare(agent.session)
          const chatsView = share ? poolChats(share, id) : undefined
          // Tight math counts only BUSY chats on this model, exactly like
          // context_status does — poolChats() includes idle self by design
          // (the viewer always shows up), which would make the meter report
          // "tight" for a session its own context_status says is fine
          // (REVIEW-2026-12-16 B5).
          const running = share ? busyOnModel(share.chats, share.target) : []
          body = {
            ...body,
            ...withWindow(usageOf(ctx, agent.session), share?.contextWindow),
            compactions: compactionCountOf(agent.session.id),
            ...(share && {
              pool: share.pool, others: share.others, othersTokens: share.othersTokens,
              fairShare: share.fairShare, chats: chatsView,
              ...poolPressure(share.pool, running, share.reserve),
            }),
          }
        }
      } catch (error) {
        record(null, 'error', errData('/cognitex/window route', error))
        // Never serve a partial body — but KEEP the session-independent
        // config even if the pool/usage queries below threw (review 2026-12-16:
        // a bare `body = {}` here silently re-killed F4 on any pool error).
        body = { config: effectiveConfig(config) }
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    },
  })))

  ctx.tools.register(defineTool({
    name: 'compact_now',
    description: DESCRIPTION,
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          compacted: { type: 'boolean', required: true },
          shadowedCount: { type: 'integer' },
          shadowedTokenCount: { type: 'integer' },
          recallIds: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.compacted
          ? `Compacted ${value.shadowedCount} history items (~${value.shadowedTokenCount} tokens). ${rehydrationHint(value.recallIds)}`
          : 'Not enough compactable history yet.',
      }],
    },
    async execute(_args, exec) {
      if (!exec.agent) {
        throw new Error('compact_now requires an owning agent session')
      }
      const compaction = compactionFor(ctx, exec.agent)
      if (!compaction) {
        throw new Error('compact_now: no compaction service is configured for this agent')
      }
      try {
        const result = await compactAgent(ctx, compaction, exec.agent, exec.signal, undefined, 'compact_now')
        if (result.compacted) anchorHooks.compacted(exec.agent)
        // T4: after a successful compaction, tell the model what it can still
        // recall — the ids of results still masked on the surface (append-only,
        // cache-safe; the summary prompt itself is owned by the engine).
        return { ...result, recallIds: result.compacted ? liveRecallIds(exec.agent.session) : [] }
      } catch (error) {
        record(exec.agent.session, 'error', errData('compact_now', error))
        throw new Error(`compact_now: compaction failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'context_status',
    description: CONTEXT_STATUS_DESCRIPTION,
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          available: { type: 'boolean', required: true },
          contextWindow: { type: 'integer' },
          usedTokens: { type: 'integer' },
          percentUsed: { type: 'number' },
          estimated: { type: 'boolean' },
          safePointRatio: { type: 'number' },
          poolTight: { type: 'boolean' },
          poolOthers: { type: 'integer' },
          bigOutputs: { type: 'string' },
          compactions: { type: 'integer' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderContextStatus(value) }],
    },
    async execute(_args, exec) {
      if (!exec.agent) {
        throw new Error('context_status requires an owning agent session')
      }
      const session = exec.agent.session
      const share = await poolShare(session)
      const usage = withWindow(usageOf(ctx, session), share?.contextWindow)
      // Attach the plugin's own knobs so the rendered advice matches config.
      const safePointRatio = safeRatio === false ? undefined : safeRatio
      const bigOutputs = bigOutputsLine(session, mask)
      const compactions = compactionCountOf(session.id)
      // dsh >= 0.4 rejects `undefined` property values (not lossless JSON): drop them.
      const lossless = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
      if (share === undefined) return lossless({ ...usage, safePointRatio, bigOutputs, compactions })
      const running = busyOnModel(share.chats, share.target)
      const { tight } = poolPressure(share.pool, running, share.reserve)
      return lossless({ ...usage, safePointRatio, poolTight: tight, poolOthers: running.length, bigOutputs, compactions })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'recall_output',
    description: RECALL_DESCRIPTION,
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'The number from the hidden-output marker, e.g. "1234".',
      },
      offset: { type: 'integer', description: 'Start at this character (to continue a cut recall).' },
      limit: { type: 'integer', description: 'At most this many characters (default 60000, also capped by the room left in the window).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          found: { type: 'boolean', required: true },
          text: { type: 'string', required: true },
          seq: { type: 'integer' },
          truncated: { type: 'boolean' },
          total: { type: 'integer' },
          offset: { type: 'integer' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('recall_output requires an owning agent session')
      // Room the window can still take: free tokens minus the reply reserve, at ~3 chars/token.
      const usage = usageOf(ctx, exec.agent.session)
      const reserve = config.maxOutputTokens === false ? 0 : config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
      const room = usage.contextWindow !== undefined && usage.usedTokens !== undefined
        ? Math.max(RECALL_MIN_ROOM_CHARS, (usage.contextWindow - usage.usedTokens - reserve) * 3)
        : undefined
      const result = recallToolOutput(exec.agent.session, args.id, { offset: args.offset, limit: args.limit, room })
      record(exec.agent.session, 'recall', { reason: result.found ? 'recalled' : 'not-found', id: String(args.id), callId: exec.callId, truncated: result.truncated ?? false, offset: args.offset ?? 0, limit: args.limit ?? null, room: room ?? null, after: result.text })
      // T6: the recall log is the policy's only state. Count a recall only for
      // a result we actually masked (its id is in the log); an id that was never
      // hidden has nothing for the policy to learn from. The row's `session`
      // binding (2026-12-27 review) keeps another session recalling the same
      // bare seq number from bumping this class's count; unbound legacy rows
      // (pre-fix snapshots) still count.
      const seq = result.seq !== undefined ? result.seq : parseSeq(args.id)
      const sessionId = exec.agent.session.id
      if (seq !== undefined && recallLog.has(seq)) {
        const entry = recallLog.get(seq)
        if (entry.session === undefined || entry.session === sessionId) {
          // Re-insert so a just-read-back id is the freshest entry and survives
          // pruneRecallLog's eviction longest (LRU).
          recallLog.delete(seq)
          recallLog.set(seq, { ...entry, count: entry.count + 1 })
          saveRecallLogSnapshotThrottled()
        }
      }
      return result
    },
  }))

  ctx.tools.register(defineTool({
    name: 'curate',
    description: CURATE_DESCRIPTION,
    parameters: {
      ids: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        // The per-call cap is enforced at runtime by splitCurateIds (the value
        // schema DSL does not support minItems/maxItems, so the limit lives in
        // the description, not the schema).
        description: `Recall ids to drop now — the numbers from the "[cognitex: … Call recall_output with id \\"N\\" …]" markers already visible in context (at most ${CURATE_MAX_IDS} per call; extras are reported back, not dropped silently).`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dropped: { type: 'integer', required: true },
          skipped: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
          tokensSaved: { type: 'integer', required: true },
          recallIds: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderCurate(value) }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('curate requires an owning agent session')
      return curate(exec.agent, args)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'anchor_update',
    description: ANCHOR_UPDATE_DESCRIPTION,
    parameters: {
      section: {
        type: 'string',
        required: true,
        enum: ['why', 'success', 'decisions'],
        description: 'Which anchor section to write: "why" (what outcome this serves), "success" (what done looks like), or "decisions" (key decisions + rationale, append-oriented).',
      },
      text: {
        type: 'string',
        required: true,
        description: 'The new body for that section (Markdown bullets encouraged). It REPLACES the section — there is no append mode, so include any old lines you want to keep (the anchor file is a regular file; read it first if unsure).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          updated: { type: 'boolean', required: true },
          section: { type: 'string' },
          reason: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.updated
          ? `Anchor section "${value.section}" updated.`
          : `Anchor not updated: ${value.reason ?? 'unknown reason'}`,
      }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('anchor_update requires an owning agent session')
      if (!anchorCfg.enabled) {
        return { updated: false, reason: 'the task anchor is disabled (anchor: false)' }
      }
      const path = anchorOf(exec.agent)
      const existing = readAnchorFile(path)
      if (existing === null) {
        return { updated: false, reason: `no anchor file yet at ${path} (it is scaffolded at the first step)` }
      }
      const name = { why: SEC_WHY, success: SEC_SUCCESS, decisions: SEC_DECISIONS }[args.section]
      const result = replaceAnchorSection(existing, name, args.text)
      if (!result.ok) return { updated: false, reason: result.reason }
      if (!writeAnchorFile(path, result.text)) {
        record(exec.agent.session, 'anchor', { reason: 'model-update-write-failed', section: args.section, callId: exec.callId, path })
        return { updated: false, reason: 'the anchor file could not be written (disk error?)' }
      }
      record(exec.agent.session, 'anchor', { reason: 'model-update', section: args.section, callId: exec.callId, before: existing, after: result.text })
      info(`cognitex: anchor section "${args.section}" updated by the model`)
      return { updated: true, section: args.section }
    },
  }))

  const safeRatio = config.safePointRatio ?? DEFAULT_SAFE_POINT_RATIO
  if (safeRatio !== false && (typeof safeRatio !== 'number' || !(safeRatio > 0 && safeRatio < 1))) {
    throw new Error(`cognitex: safePointRatio must be a number between 0 and 1, or false (got ${safeRatio})`)
  }
  // Hard backstop: past this share, compact at ANY step (no safe point needed), so a chat never fills up.
  const hardRatio = config.hardRatio ?? HARD_BACKSTOP_RATIO
  if (hardRatio !== false && (typeof hardRatio !== 'number' || !(hardRatio > 0 && hardRatio < 1))) {
    throw new Error(`cognitex: hardRatio must be a number between 0 and 1, or false (got ${hardRatio})`)
  }
  const summaryMaxTokens = config.summaryMaxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS
  if (summaryMaxTokens !== false && !(Number.isInteger(summaryMaxTokens) && summaryMaxTokens > 0)) {
    throw new Error(`cognitex: summaryMaxTokens must be a positive integer, or false (got ${summaryMaxTokens})`)
  }
  const dshVersion = detectDshVersion()
  const compat = checkDshCompat(dshVersion)
  const rewritesOk = compat.ok
  if (compat.unknown) record(null, 'compat', { reason: 'dsh-version-unknown', tested: TESTED_DSH_RANGE })
  if (!rewritesOk) {
    record(null, 'compat', { reason: 'dsh-version-untested', dshVersion, tested: TESTED_DSH_RANGE, disabled: ['mask', 'curate', 'attribution'] })
    if (!compatNoticed) {
      compatNoticed = true
      queueNotice(null, `cognitex: dsh ${dshVersion} is outside the tested range (>=${TESTED_DSH_RANGE.min} <${TESTED_DSH_RANGE.maxExclusive}); history rewrites (masking, attribution labels) are OFF. Compaction, anchor and loop guard still run.`)
    }
  }
  const mask = config.mask === false || !rewritesOk ? false : { ...MASK_DEFAULTS, ...(config.mask ?? {}) }
  const adaptive = parseAdaptiveConfig(config.adaptive)
  // T6: the recall log (module-scoped, W13) — one entry per masked id
  // (seq -> { name, count, masked }). The only state the adaptive policy
  // uses; now snapshotted to disk (F2), so it survives remounts AND restarts.
  const maxOutputTokens = config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
  if (maxOutputTokens !== false && !(Number.isInteger(maxOutputTokens) && maxOutputTokens > 0)) {
    throw new Error(`cognitex: maxOutputTokens must be a positive integer, or false (got ${maxOutputTokens})`)
  }
  // v0.5.0: the delivery-time cap now applies to bash/job_output only (`read`
  // results are left to dsh's own 51,200 cap); hence the renamed key.
  const bashMaxChars = config.bashMaxChars ?? DEFAULT_BASH_MAX_CHARS
  if (bashMaxChars !== false && !(Number.isInteger(bashMaxChars) && bashMaxChars >= 1000)) {
    throw new Error(`cognitex: bashMaxChars must be an integer >= 1000, or false (got ${bashMaxChars})`)
  }
  // T8: bash cap mode. "head-tail" (default) keeps head + tail; "errors" keeps
  // error lines + the last N (falling back to head-tail when that is smaller).
  const bashCap = config.bashCap ?? 'head-tail'
  if (bashCap !== 'head-tail' && bashCap !== 'errors') {
    throw new Error(`cognitex: bashCap must be "head-tail" or "errors" (got ${bashCap})`)
  }
  const compiled = compileBashCapPattern(config.bashCapPatterns)
  const bashCapPatterns = compiled.pattern
  if (compiled.fallback) {
    record(null, 'config', { reason: 'bashCapPatterns-fallback', why: compiled.fallback, length: String(config.bashCapPatterns?.source ?? config.bashCapPatterns ?? '').length })
    queueNotice(null, `cognitex: bashCapPatterns rejected (${compiled.fallback}); using the default error pattern.`)
  }
  const prompt = { report: true, ...(config.prompt ?? {}) }
  // T7: steer the compaction summary by injecting a conditional guidance
  // section into the system prompt. Default on; `false` disables; a string
  // replaces the default text.
  const summaryHints = parseSummaryHints(config.summaryHints)
  const warn = msg => (ctx.logger?.warn ?? console.warn).call(ctx.logger ?? console, msg)
  const info = msg => (ctx.logger?.info ?? console.log).call(ctx.logger ?? console, msg)

  // Drain operator notices onto the next tool result of the owning session
  // (queue + formatter live at module scope, above). Registered first, so
  // this listener is the outermost: the notice block lands after every other
  // steering append on the result.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      if (decision?.kind !== 'accept' || decision.value !== undefined) return decision
      const delivery = deliverNotices(exec.agent?.session)
      if (!delivery) return decision
      const content = decision.content ?? result?.content
      if (!Array.isArray(content)) {
        record(exec.agent?.session, 'notice', { reason: 'delivery-skipped-no-content', callId: exec.callId, count: delivery.count, text: delivery.text })
        return decision
      }
      record(exec.agent?.session, 'notice', { reason: 'delivered', callId: exec.callId, tool: exec.name, count: delivery.count, dropped: delivery.dropped, text: delivery.text })
      return { ...decision, content: [...content, { type: 'text', text: delivery.text }] }
    } catch (error) {
      record(exec.agent?.session, 'error', errData('notice delivery', error, { callId: exec.callId }))
      return decision
    }
  })

  // --- 0a. terse compaction instruction (see terse-summary.js) -------------
  // Swap the core COMPACTION_INSTRUCTION (final user message of the summarizer
  // call) for the terse variant: text-only role line, running tallies, copy-only
  // numbers. Only the tail message changes, so the summarizer call stays a
  // prefix-cache hit. Idempotent per llm service; default on.
  if (config.terseSummary !== false) {
    if (installTerseSummarizer(ctx)) {
      record(null, 'terse-summary', { reason: 'installed' })
      info('cognitex: terse compaction instruction installed')
    }
    // Restore llm.stream when this plugin mount is disposed (a remount re-installs).
    ctx.effect?.(() => () => { uninstallTerseSummarizer(ctx) })
  } else {
    // A live settings change can turn terse off; the wrapper (installed once
    // per llm service) stays but must pass through until the next install.
    installTerseSummarizer(ctx, false)
  }

  // --- 0b. task anchor (see anchor.js) -------------------------------------
  // The conversation's own compaction checkpoint is written by the weak session
  // model, and range selection does not pin the original goal message, so the
  // goal gets paraphrased away and the agent drifts. The anchor moves the goal
  // OUTSIDE the conversation: a Markdown file scaffolded verbatim at session
  // start (while context is small), refreshed at safe points, re-injected after
  // compaction and every `everySteps` steps, and checked for survival after
  // each compaction. The checkpoint/summaryHints stay as defense-in-depth.
  const anchorCfg = config.anchor === false
    ? { enabled: false }
    : { enabled: true, dir: join(homedir(), '.dsh', 'anchors'), everySteps: 15, stallSteps: 8, goalReset: 'auto', retainDays: 30, ...(config.anchor ?? {}) }
  // Reap anchor files from sessions closed long ago (once per process; a
  // settings remount must not sweep the directory again mid-session). Runs
  // even when the anchor is DISABLED, so profiles that turned it off still
  // clean up files older sessions left behind (REVIEW-2026-12-16 B10).
  if (!reapedAnchorDirs) {
    reapedAnchorDirs = true
    const dirs = new Set([join(homedir(), '.dsh', 'anchors')])
    if (anchorCfg.enabled && typeof anchorCfg.dir === 'string' && anchorCfg.dir !== '') dirs.add(anchorCfg.dir)
    let removed = 0
    for (const dir of dirs) removed += reapAnchorFiles(dir, { maxAgeMs: (anchorCfg.retainDays ?? 30) * 86_400_000 })
    if (removed > 0) {
      record(null, 'reap', { reason: 'stale-anchor-files', removed, dirs: [...dirs] })
      ctx.logger?.info?.(`cognitex: reaped ${removed} stale anchor file(s)`)
    }
  }
  if (anchorCfg.enabled) {
    if (!(Number.isInteger(anchorCfg.everySteps) && anchorCfg.everySteps >= 3)) {
      throw new Error(`cognitex: anchor.everySteps must be an integer >= 3 (got ${anchorCfg.everySteps})`)
    }
    if (!(Number.isInteger(anchorCfg.stallSteps) && anchorCfg.stallSteps >= 2)) {
      throw new Error(`cognitex: anchor.stallSteps must be an integer >= 2 (got ${anchorCfg.stallSteps})`)
    }
    if (typeof anchorCfg.dir !== 'string' || anchorCfg.dir === '') {
      throw new Error('cognitex: anchor.dir must be a non-empty string')
    }
  }
  // Per-agent anchor state (module-scoped, W13): last step, last seen usage
  // percent (to spot a compaction by its drop), the verbatim goal fragment (to
  // verify a summary kept it), the stall tracker, and injection bookkeeping.
  // Hooks filled in by the anchor section below (no-ops when anchor is off):
  // `tick(agent, step, isBoundary)` per pre-step; `compacted(agent)` after any
  // compaction so the next pre-step re-injects the anchor.
  const anchorHooks = { tick: () => {}, compacted: () => {} }
  const normalizeText = t => String(t ?? '').replace(/\s+/g, ' ').trim()
  const goalFragment = text => {
    const n = normalizeText(text)
    return n.length <= 80 ? n : n.slice(0, 80)
  }
  const anchorOf = agent => anchorPath(anchorCfg.dir, agent.session.id)

  // --- 1. engine tune (see engine-tune.js) --------------------------------
  // compaction-basic's 65,536-token headroom pulls its trigger down to ~33-45%
  // on 128k-class local models. Shrink it (and the summary cap) on the live
  // preset engine before its own pre-step check runs. An explicit
  // `summaryMaxTokens` still overrides both; by default the two budgets scale
  // independently (headroom ~5% = trigger fix, summary cap ~12% = output room,
  // measured summaries at 64k run p90 ~4.8k tokens).
  function tuneEngine(compaction, window) {
    if (summaryMaxTokens === false || !compaction) return
    const headroom = config.summaryMaxTokens ?? scaledSummaryMaxTokens(window)
    const cap = config.summaryMaxTokens ?? scaledSummaryCap(window)
    const next = tunedConfig(compaction.config, headroom, cap)
    if (next === undefined) return
    const changed = Object.keys(next).filter(k => JSON.stringify(next[k]) !== JSON.stringify(compaction.config?.[k]))
    record(null, 'engine-tune', {
      reason: 'headroom-and-summary-cap', contextWindow: window ?? null, headroom, cap,
      from: Object.fromEntries(changed.map(k => [k, compaction.config?.[k] ?? null])),
      to: Object.fromEntries(changed.map(k => [k, next[k]])),
    })
    compaction.config = next
    info(`cognitex: compaction headroom set to ${headroom} tokens, summary cap ${cap}`)
  }

  // --- 2. diagnosis (see headroom.js): only fires when the tune is off ----
  // (`warnedHeadroom` is module-scoped — W13.)
  function diagnose(compaction, agent, contextWindow) {
    const seen = warnedHeadroom.get(compaction) ?? new Set()
    if (seen.has(contextWindow)) return
    seen.add(contextWindow)
    warnedHeadroom.set(compaction, seen)
    const policy = corePolicy(compaction.config, agent.session.requestHeader?.()?.config)
    const capped = policy && headroomCappedTrigger(contextWindow, policy)
    if (!capped) return
    const msg = `cognitex: compaction-basic will auto-compact at <=${capped.triggerPercent}% `
      + `(~${capped.triggerTokens} tokens) of this model's ${contextWindow}-token window, not `
      + `${policy.thresholdRatio * 100}%: its headroomTokens (${policy.headroomTokens}) is sized for `
      + `large hosted windows. Set headroomTokens: ${capped.suggestedHeadroom} on the preset's `
      + 'compaction-basic row, or leave cognitex\'s summaryMaxTokens on.'
    warn(msg)
    record(agent.session, 'diagnose', { reason: 'headroom-caps-trigger', contextWindow, triggerPercent: capped.triggerPercent, triggerTokens: capped.triggerTokens, suggestedHeadroom: capped.suggestedHeadroom })
    queueNotice(agent.session, msg)
  }

  // --- 3. batched masking of stale tool output (see mask.js) -------------
  let maskChecked = false
  let maskBroken = false
  /**
   * First-use integrity self-check (S5): after the first mask in this mount,
   * every hidden result must be both live as a marker and recoverable (original
   * event still in the log). If not, masking switches itself off.
   */
  function firstMaskCheck(session, result) {
    if (maskChecked || !(result?.masked > 0)) return
    maskChecked = true
    try {
      const live = new Set(liveRecallIds(session, { max: Number.MAX_SAFE_INTEGER }))
      const bad = result.items.filter(i => !live.has(String(i.seq)) || !session.eventAt(i.seq)).map(i => i.seq)
      if (bad.length === 0) { record(session, 'compat', { reason: 'mask-selfcheck-ok', count: result.items.length }); return }
      maskBroken = true
      record(session, 'compat', { reason: 'mask-selfcheck-failed', badSeqs: bad.slice(0, 20), count: bad.length })
      queueNotice(session, 'cognitex: masking self-check failed (hidden output not recoverable); masking is OFF for this run.')
    } catch (error) {
      maskBroken = true
      record(session, 'error', errData('mask self-check', error))
    }
  }

  /**
   * Mask stale tool output. With `force`, mask whatever is stale; otherwise
   * only once it adds up to `batchRatio` of the window, so the prompt cache
   * is invalidated rarely.
   */
  function maskStale(agent, contextWindow, force) {
    if (mask === false || maskBroken) return { masked: 0, tokensSaved: 0 }
    const meter = ctx.get('tokenMeter')
    if (typeof meter?.estimateMessage !== 'function') return { masked: 0, tokensSaved: 0 }
    const session = agent.session
    // T6: fold the recall log into the fixed heuristic before scanning.
    const route = session.requestContext?.()
    const model = route?.provider && route?.model ? `${route.provider}/${route.model}` : undefined
    const currentStep = stepOf(session)
    const adaptiveParams = adaptive.enabled
      ? adaptiveMasking(recallLogEntries(recallLog), { minSamples: adaptive.minSamples, currentStep, model })
      : { afterStepsMultiplier: {}, weightBonus: {} }
    const policy = { adaptive: adaptive.enabled, minSamples: adaptive.minSamples, youngSteps: ADAPTIVE_YOUNG_STEPS, afterSteps: mask.afterSteps, afterStepsMultiplier: adaptiveParams.afterStepsMultiplier, weightBonus: adaptiveParams.weightBonus, model: model ?? null }
    const staleOptions = {
      ...mask,
      weightBonus: adaptiveParams.weightBonus,
      afterStepsByName: afterStepsByNameFor(mask.afterSteps, adaptiveParams.afterStepsMultiplier),
    }
    const stale = staleToolResults(session, staleOptions)
    const outdated = mask.dedupeReads === false
      ? []
      : supersededReads(session, { minChars: mask.dedupeMinChars, readTools: mask.readTools ?? DEFAULT_READ_TOOLS, writeTools: mask.writeTools ?? DEFAULT_WRITE_TOOLS, isMasked, cwd: session.cwd ?? session.header?.cwd })
    // An outdated read gets the clearer "outdated" marker even if it is also old.
    const bySeq = new Map(stale.map(c => [c.seq, c]))
    for (const c of outdated) bySeq.set(c.seq, c)
    const candidates = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
    if (candidates.length === 0) return { masked: 0, tokensSaved: 0 }
    if (!force) {
      const staleTokens = candidates.reduce((sum, c) => sum + meter.estimateMessage(c.message), 0)
      const batch = contextWindow ? contextWindow * mask.batchRatio : 8192
      if (staleTokens < batch) return { masked: 0, tokensSaved: 0 }
    }
    const result = maskResults(session, candidates, {
      previewChars: mask.previewChars,
      estimate: m => meter.estimateMessage(m),
      freeze: freezeMessage,
    })
    firstMaskCheck(session, result)
    if (result.masked > 0) {
      absorbUsageDrop(agent, usageOf(ctx, session).percentUsed)
      const outdatedItems = result.items.filter(i => i.outdated)
      const staleItems = result.items.filter(i => !i.outdated)
      if (staleItems.length > 0) record(session, 'mask', { reason: 'stale', trigger: force ? 'forced-at-compaction' : 'stale-batch', ...policy, count: staleItems.length, tokensBefore: sumOf(staleItems, 'tokensBefore'), tokensAfter: sumOf(staleItems, 'tokensAfter'), items: staleItems })
      if (outdatedItems.length > 0) record(session, 'outdated-read', { reason: 'outdated-read', trigger: force ? 'forced-at-compaction' : 'stale-batch', ...policy, count: outdatedItems.length, tokensBefore: sumOf(outdatedItems, 'tokensBefore'), tokensAfter: sumOf(outdatedItems, 'tokensAfter'), items: outdatedItems })
      // T6: remember what we just hid (name + recall count) so the policy can
      // learn from whether the model asks for it back. Stale candidates carry
      // .name, but outdated reads don't — build the call map once so the
      // fallback doesn't re-scan the surface per candidate (O(n²) → O(n)).
      const calls = toolCallsById(session)
      for (const c of candidates) {
        const name = c.name ?? toolNameForCalls(calls, c.message)
        // `session` binds the row to the masking session: seqs are small ints
        // and every session has its own seq 42, so a recall of an id this
        // session never masked must not bump another session's count
        // (2026-12-27 review).
        if (name !== undefined) recallLog.set(c.seq, { name, count: 0, masked: true, ...(currentStep !== undefined ? { step: currentStep } : {}), ...(model ? { model } : {}), ...(session.id ? { session: session.id } : {}) })
      }
      pruneRecallLog(recallLog)
      // A masking batch is rare and worth a snapshot regardless of throttle (F2).
      saveRecallLogSnapshotThrottled(true)
      info(`cognitex: hid ${result.masked} old tool outputs (~${result.tokensSaved} tokens); recall_output brings them back`)
    }
    return result
  }

  /**
   * Model-callable mid-task drop (the `curate` tool). The model names the
   * recall ids it has finished with; each is gated on size (`minChars`) and
   * batch (`batchRatio` × window) so a handful of small drops can't thrash
   * the prefix cache, then hidden through the same machinery safe-point
   * masking uses. This is a deliberate cache break — only worth it when the
   * freed tokens clearly exceed the re-prefill cost.
   * @returns {{ dropped: number, skipped: { id: string, reason: string }[], tokensSaved: number, recallIds: string[] }}
   */
  function curate(agent, args) {
    if (mask === false || maskBroken) {
      record(agent.session, 'curate', { reason: 'masking-disabled', requested: Array.isArray(args?.ids) ? args.ids.length : 0 })
      return {
        dropped: 0,
        skipped: (Array.isArray(args?.ids) ? args.ids : []).map(id => ({ id: String(id), reason: 'masking is disabled (mask: false)' })),
        tokensSaved: 0,
        recallIds: [],
      }
    }
    const session = agent.session
    const meter = ctx.get('tokenMeter')
    const estimate = typeof meter?.estimateMessage === 'function'
      ? m => meter.estimateMessage(m)
      : m => Math.ceil(textChars(m?.content) / 4)
    // Cap the ids processed per call (see splitCurateIds): an oversized batch
    // is almost always a misread of the markers and would free a large span in
    // one cache break. The overflow is reported, not silently dropped.
    const { ids, overflow } = splitCurateIds(args?.ids)
    const skipped = overflow.map(id => ({ id: String(id), reason: `over the per-call limit of ${CURATE_MAX_IDS}; call curate again with the remaining ids` }))
    const { found, skipped: skippedFound } = curateCandidates(session, ids, { minChars: mask.minChars })
    skipped.push(...skippedFound)

    // Batch gate: only pay a cache break when what we free is worth it. The
    // gate is a TOKEN comparison (batch = batchRatio × window, in tokens), so
    // size each candidate in tokens with the same estimate maskStale uses —
    // comparing raw chars against a token threshold was ~4× too loose.
    const sized = found.map(c => ({ ...c, tokens: estimate(c.message) }))
    const curateProjections = ctx.get('sessionProjections')
    const contextWindow = curateProjections ? pressureStateOf(curateProjections, session)?.contextWindow : undefined
    const batch = contextWindow ? contextWindow * mask.batchRatio : 8192
    const { toDrop, gated } = gateCurate(sized, { batch })
    for (const seq of gated) {
      skipped.push({ id: String(seq), reason: 'below the batch gate: not worth a cache break' })
    }

    const result = toDrop.length === 0
      ? { masked: 0, tokensSaved: 0, items: [] }
      : maskResults(session, toDrop, {
        previewChars: mask.previewChars,
        estimate,
        freeze: freezeMessage,
      })
    firstMaskCheck(session, result)
    record(session, 'curate', {
      reason: 'curate', outcome: result.masked > 0 ? 'dropped' : 'nothing-dropped', requested: Array.isArray(args?.ids) ? args.ids.length : 0,
      count: result.masked, tokensBefore: sumOf(result.items, 'tokensBefore'), tokensAfter: sumOf(result.items, 'tokensAfter'),
      skipped, items: result.items,
    })
    if (result.masked > 0) {
      absorbUsageDrop(agent, usageOf(ctx, session).percentUsed)
      // Log what we hid so the adaptive policy sees hand-curated classes too —
      // curate fires exactly when the model judges output consumed, the
      // strongest "safe to mask" signal there is (REVIEW-2026-12-16 B4).
      logCuratedMasks(recallLog, session, toDrop)
      // Hand-curated drops are worth a snapshot regardless of throttle (F2).
      saveRecallLogSnapshotThrottled(true)
      info(`cognitex: curate hid ${result.masked} tool output(s) (~${result.tokensSaved} tokens); recall_output brings them back`)
    }
    return {
      dropped: result.masked,
      skipped,
      tokensSaved: result.tokensSaved,
      recallIds: toDrop.map(c => String(c.seq)),
    }
  }

  // --- 4. reply reserve ---------------------------------------------------
  // Every request reserves `maxTokens` for the reply, and compaction-basic
  // subtracts that same reserve from its trigger. dsh's DeepSeek adapter
  // defaults it to 256,000 — more than a local window. Cap it, never raising
  // a lower value the request or the adapter's model entry already has.
  // Canary state shared by the agent/request handler below and the pre-step
  // counter (see createCapCanary). Null when the cap is off.
  // The session currently stepping (set by the pre-step handler below): the
  // canaries fire from there, so their notices ride that chat's next result.
  let steppingSession
  const capCanary = maxOutputTokens === false ? null : createCapCanary({
    warn: () => {
      const msg = 'cognitex: the agent/request hook has not fired across several steps — the reply-reserve cap (maxOutputTokens) is INACTIVE. dsh deprecated this hook with no per-request replacement; if it was removed, requests no longer carry the output reserve and compaction-basic\'s trigger math changes. Check that requests still carry a maxTokens reserve.'
      warn(msg)
      record(steppingSession, 'canary', { reason: 'agent-request-hook-silent', text: msg })
      queueNotice(steppingSession, msg)
    },
  })
  // One ledger line per distinct (session, proposed -> effective) pair, not per request.
  const lastReplyCap = new Map()
  function noteReplyCap(session, step, proposed, effective) {
    const key = `${proposed ?? 'unset'}->${effective}`
    const id = session?.id ?? GLOBAL
    if (lastReplyCap.get(id) === key) return
    lastReplyCap.delete(id)
    lastReplyCap.set(id, key)
    if (lastReplyCap.size > 256) lastReplyCap.delete(lastReplyCap.keys().next().value)
    record(session, 'reply-cap', { reason: 'maxTokens-capped', step, proposedMaxTokens: proposed ?? null, effectiveMaxTokens: effective })
  }
  if (maxOutputTokens !== false) {
    ctx.on('agent/request', async (payload, next) => {
      capCanary.noteFire()
      const proposed = await next()
      try {
        let cap = maxOutputTokens
        if (proposed.maxTokens === undefined) {
          // `modelInfo`, not `info`: the outer `info` is this plugin's logger.
          const modelInfo = await ctx.get('llm')?.resolveModelInfo?.(proposed.provider, proposed.model, payload.signal)
          if (typeof modelInfo?.defaultMaxTokens === 'number') cap = Math.min(cap, modelInfo.defaultMaxTokens)
        } else {
          cap = Math.min(cap, proposed.maxTokens)
        }
        if (cap !== proposed.maxTokens) noteReplyCap(payload.agent?.session, payload.step, proposed.maxTokens, cap)
        return cap === proposed.maxTokens ? proposed : { ...proposed, maxTokens: cap }
      } catch (error) {
        record(payload.agent?.session, 'error', errData('agent/request reply cap', error))
        return proposed
      }
    })
  }

  // W10 canary (REVIEW-2026-12-16): same silent-death insurance as the cap
  // canary above — if core rewords the compaction instruction marker, the
  // terse swap stops matching and summaries quietly revert to verbose. Warn
  // once when compaction requests flow but none matched the marker.
  const terseCanary = createTerseCanary({
    warn: () => {
      const msg = 'cognitex: compaction requests are flowing but none carried the known compaction instruction marker — the terse-summary swap is INACTIVE (core reworded the instruction?). Summaries will use the verbose core instruction until this is updated.'
      warn(msg)
      record(steppingSession, 'canary', { reason: 'terse-marker-unmatched', text: msg })
      queueNotice(steppingSession, msg)
    },
  })

  // --- 5. bash cap (see reads.js) -----------------------------------------
  // v0.5.0: caps bash/job_output only. `read` results are left to dsh's own
  // 51,200 cap (capReadText in reads.js is kept but dormant). The full output
  // is always saved to a temp file, so nothing is lost.
  if (bashMaxChars !== false) {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      // The cap must never break the session: capBashDecision is written not to
      // throw, and this try/catch is the backstop for anything it misses, so a
      // bad result shape passes the decision through untouched.
      try {
        return capBashDecision(exec, result, decision, {
          maxChars: bashMaxChars,
          mode: bashCap,
          ...(bashCapPatterns !== undefined ? { patterns: bashCapPatterns } : {}),
        })
      } catch (error) {
        record(exec.agent?.session, 'error', errData('bash cap', error, { callId: exec.callId }))
        return decision
      }
    })
  }

  // --- 6. system prompt (see prompt-trim.js) -----------------------------
  // Nothing is cut unless configured; the size report (once per distinct
  // layout) shows which section names are worth trimming.
  const reported = new Set()
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const out = await next()
    try {
      if (prompt.report !== false) {
        const line = describeAssembly(out)
        if (!reported.has(line)) {
          reported.add(line)
          record(null, 'system-prompt', { reason: 'assembly-report', line, summaryHints: summaryHints !== null, trimConfigured: Boolean(prompt.dropSections || prompt.sections || prompt.maxSectionChars || prompt.maxContextChars) })
          info(`cognitex: system prompt ${line}`)
        }
      }
      const trimmed = trimAssembly(out, prompt)
      // T7: append AFTER trimming so no prompt.trim config can cut it.
      return summaryHints ? withSummaryHints(trimmed, summaryHints) : trimmed
    } catch (error) {
      record(null, 'error', errData('system-prompt/assemble', error))
      return out
    }
  })

  // --- 7. safe-point compaction (see safe-point.js) ----------------------
  // A safe point is any clean boundary where the model is between units of
  // work: a todo item just flipped to completed (mid-turn), or an agent just
  // went idle (end of a turn — the default, so todo-less research sessions
  // still get a boundary). Past `safePointRatio` at a safe point, mask stale
  // output first; summarize only if that was not enough. History is rewritten
  // ONLY at these moments, so the KV prefix cache is invalidated at most once
  // per compaction — never mid-turn by per-step masking. Core's own trigger
  // stays the backstop. (`lastCompleted`/`atSafePoint` are module-scoped — W13.)

  // A todo item flipping to completed marks a mid-turn safe boundary.
  if (config.safePointBoundaries?.todo !== false) {
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.agent && exec.name === 'todo_write') {
        const done = completedCount(exec.arguments)
        if (finishedStep(lastCompleted.get(exec.agent), done)) {
          atSafePoint.add(exec.agent)
          record(exec.agent.session, 'safe-point', { reason: 'todo-completed', callId: exec.callId, completed: done })
        }
        lastCompleted.set(exec.agent, done)
      }
      return next()
    })
  }

  // An agent going idle is the universal safe boundary: it fires at the end of
  // every turn (the model just produced a full answer and is waiting), and it
  // carries the agent identity for free (the agent-loop fuses `agent` into
  // every agent-scoped event). This is the default boundary — it is what fires
  // for research/analysis sessions that never use todos (the gap that let a
  // session run to a 99.7% emergency compaction). The flag is consumed at the
  // agent's next pre-step, so compaction lands at the start of the following
  // turn, over history that is now fully stale. `agent/status` fires on every
  // transition; only the ->idle edge is a boundary.
  if (config.safePointBoundaries?.idle !== false) {
    ctx.on('agent/status', async ({ status, agent }, next) => {
      if (agent && status === 'idle') {
        atSafePoint.add(agent)
        record(agent.session, 'safe-point', { reason: 'agent-idle' })
      }
      return next()
    })
  }

  // Per-session compaction counter: EVERY successful `compaction/end` bumps
  // it (same event the anchor's compactedFlag rides — core appends it for
  // safe-point, compact_now, and emergency compactions alike; failed ones
  // carry `data.error` and rewrote nothing). Deliberately OUTSIDE the
  // anchor block so the count survives `anchor.enabled: false`.
  ctx.on('session/event', (session, event) => {
    try {
      const chat = chats.get(session.id)
      if (chat) chat.at = Date.now()
      if (event?.type !== 'compaction/end' || event.data?.error) return
      const count = noteCompaction(session.id)
      record(session, 'compaction-end', { reason: 'compaction/end observed', count })
    } catch (error) {
      record(session, 'error', errData('compaction counter', error))
    }
  }, { global: true })

  // --- 7b. task anchor: scaffold, refresh, stall watch (see anchor.js) -----
  if (anchorCfg.enabled) {
    /**
     * Per-step anchor bookkeeping, called from the prepend pre-step listener
     * (so it runs before compaction-basic's pressure check):
     *  - first step of a session: scaffold the file from the FIRST user message
     *    (verbatim, while context is still small and the model is sharp);
     *  - at a safe boundary (todo completed / agent idle): refresh Current
     *    step, success criteria and Updated — never the Goal or the model's
     *    Why/decisions, which only the user may change;
     *  - every step: feed the stall tracker (completed-count frozen).
     */
    const anchorTick = (agent, step, isBoundary) => {
      const session = agent.session
      let st = anchorState.get(agent)
      if (!st) {
        anchorState.set(agent, st = {
          step: 0, lastPercent: undefined, compactedFlag: false, goalFragment: null,
          stall: createStallTracker({ stallSteps: anchorCfg.stallSteps }),
          lastInjectStep: 0, lastStallInject: 0, lastCompleted: 0,
        })
      }
      st.step = step
      const path = anchorOf(agent)
      const todos = currentTodos(session)
      const existingFile = existsSync(path) ? readAnchorFile(path) : null
      if (existingFile === null) {
        const goal = firstUserText(session)
        if (goal) {
          st.goalFragment = goalFragment(goal)
          // F7 (REVIEW-2026-12-16): subagent anchors carry their parent's
          // session id, so cross-session drift tracing is a grep ("which
          // parent spawned this drifted child").
          const parent = session.header?.parentSession
          const ok = writeAnchorFile(path, renderAnchorFile({
            existing: null, goalText: goal, todos, step, now: Date.now(),
            ...(parent ? { lineage: parent } : {}),
          }))
          if (ok) {
            record(session, 'anchor', { reason: 'scaffold', path, step, after: goal, ...(parent ? { lineage: parent } : {}) })
            info(`cognitex: task anchor scaffolded at ${path}`)
          } else {
            const msg = `cognitex: could not write the task anchor at ${path}`
            warn(msg)
            record(session, 'anchor', { reason: 'scaffold-write-failed', path, step })
            queueNotice(session, msg)
          }
        }
      } else if (isCheckpointGoal(sectionBody(parseAnchorSections(existingFile).sections, SEC_GOAL))) {
        // Self-heal: a goal that is a compaction checkpoint preamble (early
        // bug scaffolded one) is re-captured from the real first message.
        const goal = firstUserText(session)
        if (goal) {
          st.goalFragment = goalFragment(goal)
          const ok = writeAnchorFile(path, renderAnchorFile({ existing: existingFile, goalText: goal, todos, step, now: Date.now() }))
          record(session, 'anchor', { reason: ok ? 'goal-recaptured' : 'goal-recapture-write-failed', path, step, before: existingFile, after: goal })
          info('cognitex: task anchor goal re-captured (was a checkpoint preamble)')
        }
      } else if (isBoundary) {
        const next = renderAnchorFile({ existing: existingFile, goalText: firstUserText(session), todos, step, now: Date.now() })
        if (next !== existingFile) {
          const ok = writeAnchorFile(path, next)
          record(session, 'anchor', { reason: ok ? 'refresh' : 'refresh-write-failed', path, step, before: existingFile, after: next })
        }
      }
      // Goal follows the user: a NEW human message that is a redirect re-captures the Goal.
      const human = latestHumanMessage(session)
      if (human && human.seq !== st.humanSeq) {
        const first = st.humanSeq === undefined
        st.humanSeq = human.seq
        const cur = readAnchorFile(path)
        if (!first && cur !== null) {
          if (!isRedirect(human.text, todos)) {
            record(session, 'anchor', { reason: 'goal-kept-not-redirect', step, path })
          } else if (anchorCfg.goalReset !== 'auto') {
            record(session, 'anchor', { reason: 'goal-reset-skipped-manual', step, path })
          } else {
            const next = renderAnchorFile({ existing: cur, goalText: human.text, resetGoal: true, todos, step, now: Date.now() })
            const ok = writeAnchorFile(path, next)
            if (ok) st.goalFragment = goalFragment(human.text)
            record(session, 'anchor', { reason: ok ? 'goal-reset' : 'goal-reset-write-failed', path, step, before: cur, after: next })
            info('cognitex: task anchor goal re-captured after a user redirect')
          }
        }
      }
      const completed = completedCountOf(todos)
      st.lastCompleted = completed
      // No todo list on the surface (e.g. compaction swept the todo/write
      // events away) is "no plan to measure", not "frozen progress" — a false
      // stall. Only observe when there is an actual list.
      if (Array.isArray(todos)) st.stalled = st.stall.observe(completed, step)
      else st.stalled = false
    }

    /**
     * What to inject this step, or null. Priority: post-compaction (the
     * checkpoint is exactly where the goal gets paraphrased away) > stall >
     * periodic. Compaction is detected by our own flag OR by a >15-point usage
     * drop (catches core's emergency compaction too).
     */
    const anchorInjection = (agent, step) => {
      const st = anchorState.get(agent)
      if (!st) return null
      const path = anchorOf(agent)
      const file = readAnchorFile(path)
      if (file === null) return null
      const usage = usageOf(ctx, agent.session)
      const percent = usage?.percentUsed
      // Structural signal only (compaction/end via session/event sets compactedFlag). A usage drop alone is NOT a
      // compaction: masking, curate and core compaction/prune all lower usage without a summary.
      const dropped = false
      if (typeof percent === 'number') st.lastPercent = percent
      const compacted = st.compactedFlag || dropped
      st.compactedFlag = false
      if (compacted) {
        // Verify the checkpoint actually kept the goal (and the recall ids we
        // told the model to remember); a small summarizer paraphrasing them
        // away is the exact failure this whole anchor exists for. The re-inject
        // below IS the recovery: the anchor rides along whatever the verdict.
        const liveIds = liveRecallIds(agent.session, { max: 20 })
        const survival = checkSurvival({ session: agent.session, fragment: st.goalFragment, liveIds })
        // Telemetry (F8): ONE verdict line per compaction (the summary-size
        // line is logged by the compaction/end listener). COGNITEX_TRACE
        // raises the level so verdicts become visible without tracing.
        const kept = `${liveIds.length - survival.idsLost.length}/${liveIds.length}`
        record(agent.session, 'anchor-survival', { reason: survival.ok ? 'survived' : 'FAILED', goalLost: survival.goalLost === true, idsLost: survival.idsLost, liveIds: liveIds.length })
        if (survival.ok) info(`cognitex: compaction survived — goal kept, ${kept} recall ids still named in the summary`)
        else {
          const msg = `cognitex: compaction summary check FAILED — goal ${survival.goalLost ? 'LOST' : 'kept'}, ${kept} recall ids still named in the summary`
          warn(msg)
          queueNotice(agent.session, msg)
        }
        if (survival.idsLost.length > 0) {
          const msg = `cognitex: recall ids no longer named by the summary: ${survival.idsLost.join(', ')} (still recallable via recall_output; the anchor injection below re-lists them)`
          warn(msg)
          queueNotice(agent.session, msg)
        }
        st.lastInjectStep = step
        return compactionAnchorText(file, liveIds)
      }
      // Stall + periodic anchors ride on the previous tool result (see post-execute
      // below), NOT a mid-turn user message: a new user turn makes Qwen's chat
      // template re-render every earlier assistant turn, which breaks the whole
      // llama.cpp prefix cache (measured: cacheRead collapses at step 15/30).
      return null
    }

    // Injection listener: NOT prepended, so it runs after the compaction
    // listener above has rewritten history; the anchor lands at the END of the
    // admitted batch (U-curve: edges get the model's attention). Same splice
    // pattern as dsh's own agent-instructions plugin.
    ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
      const decision = await next()
      try {
        if (!agent || signal?.aborted || decision.kind === 'reject') return decision
        const text = anchorInjection(agent, step)
        if (!text) return decision
        record(agent.session, 'anchor', { reason: 'inject-after-compaction', step, text, after: text })
        const message = createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'cognitex-anchor' },
        })
        const lastClaimed = decision.messages.findLastIndex(m => messages.includes(m))
        return { ...decision, messages: decision.messages.toSpliced(lastClaimed + 1, 0, message) }
      } catch (error) {
        record(agent?.session, 'error', errData('anchor injection', error, { step }))
        return decision
      }
    })

    ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      try {
        const st = exec.agent && anchorState.get(exec.agent)
        if (!st || exec.name === 'compact_now' || exec.name === 'context_status') return decision
        if (decision?.kind !== 'accept' || decision.value !== undefined || result?.isError) return decision
        // Renamed from `next` (2026-12-27 review): it shadowed the waterfall's
        // `next()` continuation, a readability trap if anyone adds a later path.
        const nextStep = st.step + 1
        const stall = st.stalled && nextStep - st.lastStallInject >= anchorCfg.stallSteps
        if (!stall && nextStep - st.lastInjectStep < anchorCfg.everySteps) return decision
        const content = decision.content ?? result?.content
        const file = readAnchorFile(anchorOf(exec.agent))
        if (!Array.isArray(content) || file === null) return decision
        st.lastInjectStep = nextStep
        if (stall) st.lastStallInject = nextStep
        const text = stall
          ? renderAnchorInjection(file, { mode: 'stall', stalledSteps: st.stall.stalledSteps, completed: st.lastCompleted })
          : renderAnchorInjection(file, { mode: 'periodic' })
        record(exec.agent.session, 'anchor', { reason: stall ? 'inject-stall' : 'inject-periodic', callId: exec.callId, tool: exec.name, step: nextStep, text })
        return { ...decision, content: [...content, { type: 'text', text }] }
      } catch (error) {
        record(exec.agent?.session, 'error', errData('anchor periodic/stall append', error, { callId: exec.callId }))
        return decision
      }
    })

    // Expose the two hooks for the compaction listener and the compact_now tool.
    anchorHooks.tick = anchorTick
    anchorHooks.compacted = agent => {
      const st = anchorState.get(agent)
      if (st) st.compactedFlag = true
    }

    // Structural compaction detection: core appends a `compaction/end` event
    // to the session for EVERY compaction (our own safe-point ones, compact_now,
    // and core's emergency trigger alike). The >15-point usage-drop heuristic
    // in anchorInjection misses a compaction that frees less than 15 points
    // (small summary, big retained tail); this flag closes that gap. Failed
    // compactions carry `data.error` and rewrote nothing, so they are ignored.
    // F8 telemetry (REVIEW-2026-12-16): every successful compaction also logs
    // ONE line — summary size in estimated tokens — so summary-cap tuning
    // across models is measurable instead of guesswork. The survival verdict
    // rides on the anchor injection line (checkSurvival), which is the only
    // place the goal fragment is known.
    ctx.on('session/event', (session, event) => {
      try {
        if (event?.type !== 'compaction/end' || event.data?.error) return
        const agent = chats.get(session.id)?.ref.deref()
        const st = agent && anchorState.get(agent)
        if (st) st.compactedFlag = true
        // Summary size: the newest surface user message carrying the
        // <compacted-summary> frame (core's frameSummary wrapper).
        const summary = latestSummaryText(session)
        if (summary !== undefined) {
          record(session, 'compaction-summary', { reason: 'summary-written', tokensAfter: Math.round(summary.length / 4), after: summary })
          info(`cognitex: compaction summary ~${Math.round(summary.length / 4)} tok (~${summary.length} chars)`)
        }
      } catch (error) {
        record(session, 'error', errData('compaction summary telemetry', error))
      }
    }, { global: true })
  }

  // --- 7c. loop guard (see loop-guard.js) ----------------------------------
  // v2 replaces dsh-loop-breaker v1: near-dup detection, a warn rung before
  // the deny rung, alternation (A-B-A-B) detection, and error-blind retries.
  // Listeners are registered on this plugin's own ctx, so a volatile settings
  // change (which remounts body()) disposes and re-registers them cleanly.
  if (config.loopGuard !== false) {
    try {
      applyLoopGuard(ctx, config.loopGuard ?? {}, guardRegistry)
    } catch (error) {
      const msg = `cognitex: loop guard failed to start: ${error instanceof Error ? error.message : String(error)}`
      warn(msg)
      record(null, 'error', errData('loop guard start', error))
      queueNotice(null, msg) // no session yet; rides the next tool result
    }
  }

  // --- 7d. attribution (see attribution.js) --------------------------------
  // dsh delivers agent instructions, runtime context, subagent results,
  // compaction checkpoints, restart wakes, ... as role:user records. They
  // repeat within a conversation (compaction re-injects the whole baseline),
  // and weak local models read the repetition literally: "the user sent the
  // same message for the 5th time" — observed verbatim across 7+ sessions
  // (BUGS.md 2026-12-22). Every non-user-authored user-role block gets one
  // leading line naming its source and stating it is not from the user.
  if (config.attribution !== false && rewritesOk) {
    // `prepend`: this must be the OUTERMOST pre-step listener. agent-instructions
    // dedups its reconciliation batches by deep-equality against
    // decision.messages inside ITS post-next() phase — if labels were applied
    // before that check, every batch would look "new" and re-inject. Outermost
    // means its check sees the unmarked messages, and this pass sees the final
    // decision (all other listeners' injections included) before core appends.
    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      const decision = await next()
      try {
        if (!agent || signal?.aborted || decision.kind === 'reject') return decision
        // 1. Fresh injections (this step's claimed batch + other listeners'
        //    splices) get labeled BEFORE core appends them to the session.
        let messages = decision.messages
        if (Array.isArray(messages) && messages.some(needsNoticeLabel)) {
          const kinds = messages.filter(needsNoticeLabel).map(m => m.source?.kind ?? 'unknown')
          record(agent.session, 'attribution', { reason: 'fresh-injection-labeled', step: undefined, count: kinds.length, sources: kinds })
          messages = messages.map(m => labelMessage(m, createUserMessage))
        }
        // 2. Older surface nodes — pre-fix history, post-compaction
        //    checkpoints, runtime-context snapshots appended outside decision
        //    messages — get model-only labeled replacement copies (the same
        //    surface-replace masking uses; the durable log keeps originals).
        const replaced = labelSurfaceInjections(agent.session, createUserMessage)
        if (replaced > 0) record(agent.session, 'attribution', { reason: 'surface-relabeled', count: replaced })
        if (replaced > 0) info(`cognitex: attribution — labeled ${replaced} harness injection(s) already on the surface`)
        return { ...decision, messages }
      } catch (error) {
        record(agent?.session, 'error', errData('attribution', error))
        return decision
      }
    }, { prepend: true })
  }

  // --- 8. nudges (see nudge.js) ------------------------------------------
  // Tell the model when it is close to the threshold; it picks the moment.
  if (config.nudge !== false) {
    const n = { ...NUDGE_DEFAULTS, threshold: safeRatio === false ? DEFAULT_SAFE_POINT_RATIO : safeRatio, ...(config.nudge ?? {}) }
    if (!(n.threshold > 0 && n.threshold < 1 && n.within > 0 && n.within < n.threshold && n.step > 0)) {
      throw new Error('cognitex: nudge needs 0 < threshold < 1, 0 < within < threshold, step > 0')
    }
    // (`nudgeState` is module-scoped — W13 — so nudge levels survive remounts.)
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      try {
        if (!exec.agent || exec.name === 'compact_now' || exec.name === 'context_status') return decision
        if (decision?.kind !== 'accept' || decision.value !== undefined || result?.isError) return decision
        const content = decision.content ?? result?.content
        if (!Array.isArray(content)) return decision
        let st = nudgeState.get(exec.agent)
        if (!st) nudgeState.set(exec.agent, st = { level: -1 })
        // A finished todo item is the "job done" boundary; below the threshold only that nudges.
        let boundary = false
        if (exec.name === 'todo_write') {
          const done = completedCount(exec.arguments)
          boundary = finishedStep(st.done, done)
          st.done = done
        }
        const text = nextNudge(st, usageOf(ctx, exec.agent.session).percentUsed, n, boundary)
        // F5 (REVIEW-2026-12-16): when the shared KV pool is tight, appending
        // the biggest visible outputs' curate ids lets the model free space
        // immediately — no context_status round-trip first. At most ONE such
        // line per chat, and only when there is actually something to curate
        // (burning the flag on an empty list would waste it); the pool query
        // is rate-limited to once per 30 s because this runs after every tool.
        let tightLine = ''
        if (!st.tightNudged && mask !== false) {
          const now = Date.now()
          if (!st.lastPoolCheck || now - st.lastPoolCheck > 30_000) {
            st.lastPoolCheck = now
            try {
              const share = await poolShare(exec.agent.session)
              if (share) {
                const running = busyOnModel(share.chats, share.target)
                const { tight } = poolPressure(share.pool, running, share.reserve)
                if (tight) {
                  const line = bigOutputsLine(exec.agent.session, mask)
                  if (line) {
                    tightLine = `[cognitex: pool tight — ${line} — curate them now if you are done with them]`
                    st.tightNudged = true
                  }
                }
              }
            } catch (error) {
              record(exec.agent.session, 'error', errData('nudge pool check', error))
            }
          }
        }
        const extra = text && tightLine ? `${text} ${tightLine}` : (text || tightLine)
        if (!extra) return decision
        record(exec.agent.session, tightLine && !text ? 'pool-tight' : 'nudge', { reason: text ? 'usage-threshold' : 'pool-tight-curate-hint', callId: exec.callId, tool: exec.name, percentUsed: usageOf(ctx, exec.agent.session).percentUsed ?? null, text: extra })
        return { ...decision, content: [...content, { type: 'text', text: extra }] }
      } catch (error) {
        record(exec.agent?.session, 'error', errData('nudge', error, { callId: exec.callId }))
        return decision
      }
    })
  }

  // `prepend`: everything here must land before compaction-basic's own
  // pre-step pressure check, so that check sees the tuned config and the
  // masked history (same ordering trick as dsh-compaction-policy).
  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    if (!agent || signal?.aborted) return next()
    steppingSession = agent.session // canaries queue their notices onto this chat
    noteStep(agent.session, step)
    let compaction
    let contextWindow
    try {
      capCanary?.noteStep()
      capCanary?.check()
      compaction = compactionFor(ctx, agent)
      const projections = ctx.get('sessionProjections')
      contextWindow = projections ? pressureStateOf(projections, agent.session)?.contextWindow : undefined
      tuneEngine(compaction, contextWindow)
      if (compaction && contextWindow) diagnose(compaction, agent, contextWindow)
      // Retry the terse-instruction install until the llm service is mounted
      // (idempotent per service via the WeakMap in terse-summary.js; carries
      // the live enabled flag so a `terseSummary: false` remount sticks).
      installTerseSummarizer(ctx, config.terseSummary !== false)
      terseCanary.check()
    } catch (error) {
      const msg = `cognitex: pre-step housekeeping failed: ${error instanceof Error ? error.message : String(error)}`
      warn(msg)
      record(agent.session, 'error', errData('pre-step housekeeping', error, { step }))
      queueNotice(agent.session, msg)
    }

    // Anchor bookkeeping runs first (before any compaction): scaffold on the
    // first step, refresh at a safe boundary, feed the stall tracker.
    const wasBoundary = atSafePoint.has(agent)
    // Debug trace (set COGNITEX_TRACE=/path/file.jsonl): one line per step with what this plugin sees.
    if (process.env.COGNITEX_TRACE) {
      try {
        const u = usageOf(ctx, agent.session)
        traceWrite(agent.session, { step, used: u.usedTokens, pct: u.percentUsed, window: u.contextWindow, estimated: u.estimated, safePoint: wasBoundary, safeRatio, hardRatio })
      } catch (error) {
        record(agent.session, 'error', errData('COGNITEX_TRACE write', error))
      }
    }
    try {
      anchorHooks.tick(agent, step, wasBoundary)
    } catch (error) {
      const msg = `cognitex: anchor tick failed: ${error instanceof Error ? error.message : String(error)}`
      warn(msg)
      record(agent.session, 'error', errData('anchor tick', error, { step }))
      queueNotice(agent.session, msg)
    }

    // Safe point: compact past safeRatio. On a shared KV pool also compact at
    // ANY step past the backstop ratio of this chat's share — core's own
    // trigger only knows the whole pool and would fire far too late.
    const safe = safeRatio !== false && atSafePoint.has(agent)
    atSafePoint.delete(agent)
    compactionGate.tick(agent.session.id)
    if (!compaction) return next()
    try {
      const share = await poolShare(agent.session)
      const ratio = safe ? safeRatio : share ? SHARED_BACKSTOP_RATIO : hardRatio === false ? undefined : hardRatio
      if (ratio === undefined) return next()
      const window = share?.contextWindow
      // On a shared pool, the reply/summary room comes out of this chat's window too.
      const budget = share ? Math.max(1, window - share.reserve) : undefined
      const usage = () => withWindow(usageOf(ctx, agent.session), budget)
      if (!overSafePointRatio(usage(), ratio)) return next()
      const percentBefore = usage().percentUsed ?? 0
      if (config.compactionCooldown !== false) {
        const gate = compactionGate.check(agent.session.id, percentBefore, config.compactionCooldown ?? {})
        if (gate.skip) {
          record(agent.session, 'compaction', { reason: gate.reason, cause: safe ? 'safe-point' : share ? 'shared-pool-backstop' : 'hard-backstop', ratio, step, compacted: false, percentUsed: percentBefore, sinceLastSteps: gate.sinceLast, lastGain: gate.lastGain })
          return next()
        }
      }
      // Mask only here, at the compaction moment: the summary rewrites the
      // whole range anyway, so the marginal cache cost of masking is ~0.
      const cause = safe ? 'safe-point' : share ? 'shared-pool-backstop' : 'hard-backstop'
      maskStale(agent, window ?? contextWindow, true)
      if (!overSafePointRatio(usage(), ratio)) {
        record(agent.session, 'compaction', { reason: 'averted-by-masking', cause, ratio, step, compacted: false, tokensAfter: usage().usedTokens ?? null })
        return next()
      }
      if (share) info(`cognitex: shared KV pool ${share.pool}, ${share.others} other running chat(s) hold ~${share.othersTokens} tokens; compacting against ${budget}`)
      traceWrite(agent.session, { event: 'cognitex-compaction', step, safe, ratio, used: usage().usedTokens })
      info(`cognitex: safe-point compaction (${safe ? 'safe point' : share ? 'shared-pool backstop' : 'hard backstop'}, ratio ${ratio})`)
      const result = await compactAgent(ctx, compaction, agent, signal, budget, cause)
      if (result?.compacted) {
        anchorHooks.compacted(agent)
        compactionGate.done(agent.session.id, Math.max(0, (percentBefore - (usage().percentUsed ?? percentBefore)) / 100))
      }
    } catch (error) {
      compactionGate.failed(agent.session.id)
      // Never break the turn: core's own pressure trigger is still the backstop.
      const msg = `cognitex: safe-point compaction failed: ${error instanceof Error ? error.message : String(error)}`
      warn(msg)
      record(agent.session, 'error', errData('safe-point compaction', error, { step }))
      queueNotice(agent.session, msg)
    }
    return next()
  }, { prepend: true })
}

/**
 * A usage drop caused by our own masking/curate is not a compaction: move the
 * anchor's last-seen percent down so the >15-point drop heuristic (anchorInjection)
 * does not read it as one (false anchor re-injection and a false "goal LOST" notice).
 */
export function absorbUsageDrop(agent, percent) {
  const st = anchorState.get(agent)
  if (st && typeof percent === 'number') st.lastPercent = percent
}

/** Reply reserve per request. Room for reasoning plus a large edit, far below 256k. */
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384
/** A recall page is never smaller than this, even in a full window (it would be useless otherwise). */
const RECALL_MIN_ROOM_CHARS = 2000
/** Cap in characters (~1k tokens) for one `read` or `bash` result, vs dsh's own 51,200 bytes. */
const DEFAULT_BASH_MAX_CHARS = 8_000
/** How long a saved full bash output survives in $TMPDIR before it is reaped. */
export const FULL_OUTPUT_MAX_AGE_MS = 48 * 60 * 60 * 1000
/** Max recall ids a single `curate` call will process; extras are reported, not silently dropped. */
export const CURATE_MAX_IDS = 20
/** Max entries in the in-memory recall log; the oldest are evicted when it grows past this. */
export const RECALL_LOG_MAX_ENTRIES = 256

const RECALL_DESCRIPTION =
  'Get back the full original text of an older tool output that was hidden to save context. '
  + 'Hidden outputs show a short preview and a marker with an id; pass that id. Only call this '
  + 'when you actually need the hidden detail again — re-running a cheap command or re-reading '
  + 'a small file region is often better than restoring a huge output.'

const ANCHOR_UPDATE_DESCRIPTION =
  'Update YOUR OWN task anchor — the small file that keeps your goal and plan alive across '
  + 'compactions. Use it when the plan is wrong, when you learn a decision worth remembering, or '
  + 'when "done" becomes clearer: write the new state down so a future compaction cannot lose it. '
  + 'Sections: "why" (what outcome this task serves), "success" (what done looks like), "decisions" '
  + '(key decisions and their rationale). The text REPLACES the chosen section — there is no append '
  + 'mode, so include any old lines you want to keep (read the anchor file first if unsure). The '
  + 'Goal section is verbatim and plugin-managed — you cannot and must not change it.'

const CURATE_DESCRIPTION =
  'Drop tool outputs you have just finished using, right now, to free context mid-task. Use it '
  + 'immediately after a large tool result (a long read, a big diff, verbose bash output) whose '
  + 'content you no longer need verbatim, so the freed space is available for the next step '
  + 'instead of waiting for a compaction boundary. Pass the recall ids (the numbers from the '
  + '"[cognitex: … Call recall_output with id \\"N\\" …]" markers) of the outputs to drop. '
  + 'Do NOT use it for results you are still working on, and do NOT use it as a substitute for '
  + 'compact_now at a task boundary — compact_now is for summarizing old history, curate is for '
  + 'hiding a specific output you are done with. Small outputs are skipped automatically: each '
  + 'drop must be large enough that freeing it is worth the one-time prompt-cache re-prefill, so '
  + 'curating a handful of tiny results is a no-op. Dropped outputs stay recallable via '
  + 'recall_output.'

const CONTEXT_STATUS_DESCRIPTION =
  'Check real, current context-window usage for this session: tokens used so far and the '
  + 'model\'s actual context-window size, whatever model this session happens to be running. '
  + 'Call this right after finishing any self-contained step — e.g. right after todo_write '
  + 'marks an item completed, never mid-edit or with unfinished work pending — instead of '
  + 'guessing whether the conversation "feels long." Use the result to judge whether what is '
  + 'left is enough for the next step specifically (a big file read, a long diff, a subagent '
  + 'dispatch), not just whether percentUsed has crossed some fixed number — a step that '
  + 'turns out larger than expected can still blow past a comfortable-looking percentage. '
  + 'Compact only when the job is done and usage is high (roughly 65%+, or past the safe '
  + 'point, or a reminder says so) — not at moderate usage; context is useful. Harmless to call anytime — read-only, never '
  + 'modifies the session.'

export function renderContextStatus(value) {
  if (!value.available) {
    return 'Context usage isn\'t available on this profile (no token-meter service mounted).'
  }
  if (value.contextWindow === undefined) {
    return `~${value.usedTokens} tokens used so far this session; context-window size isn't `
      + 'known yet (no model request has completed yet).'
  }
  const note = value.estimated ? ' (estimated — no confirmed usage sample yet)' : ''
  const head = `~${value.usedTokens.toLocaleString()} / ${value.contextWindow.toLocaleString()} tokens `
    + `used (${value.percentUsed}%)${note}.`
  const action = contextStatusAction(value)
  const out = action ? `${head} ${action}` : head
  const compactions = value.compactions ? ` ${value.compactions} compaction${value.compactions === 1 ? '' : 's'} so far this session.` : ''
  return value.bigOutputs ? `${out}${compactions} ${value.bigOutputs}` : out + compactions
}

/**
 * True when some message on the surface still contains the goal fragment.
 * Skips the plugin's OWN anchor injections (`cognitex-anchor`) and compaction
 * checkpoints (`compact-checkpoint`): both contain or restate goal text by
 * construction, so counting them would make the survival check pass trivially
 * no matter how badly a summary paraphrased the goal (REVIEW-2026-12-16 B2).
 * @param {any} session
 * @param {string | null} fragment
 * @returns {boolean}
 */
export function goalSurvivedOnSurface(session, fragment) {
  if (!fragment) return true
  const needle = fragment.toLowerCase()
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    const message = session.deriveEventMessage(event)
    if (!message || !Array.isArray(message.content)) continue
    const kind = message.source?.kind
    if (kind === 'cognitex-anchor' || kind === 'compact-checkpoint') continue
    const text = message.content
      // Periodic/stall injections ride on tool results (no source kind of
      // their own), so also skip blocks that ARE an anchor injection.
      .filter(b => b?.type === 'text' && typeof b.text === 'string' && !b.text.startsWith(ANCHOR_NOTICE))
      .map(b => b.text).join(' ').toLowerCase()
    if (text.includes(needle)) return true
  }
  return false
}

/**
 * Record freshly hand-curated (dropped) outputs in the recall log so the
 * adaptive masking policy learns from them exactly like auto-masked ones
 * (REVIEW-2026-12-16 B4). Pure over the log + session; prunes to the cap.
 * @param {Map<number, { name?: string, count: number, masked?: boolean }>} recallLog
 * @param {any} session
 * @param {{ seq: number, message: any }[]} toDrop - the candidates that were masked.
 */
export function logCuratedMasks(recallLog, session, toDrop) {
  const calls = toolCallsById(session)
  const route = session.requestContext?.()
  const model = route?.provider && route?.model ? `${route.provider}/${route.model}` : undefined
  for (const c of toDrop) {
    const name = toolNameForCalls(calls, c.message)
    if (name !== undefined) recallLog.set(c.seq, { name, count: 0, masked: true, ...(stepOf(session) !== undefined ? { step: stepOf(session) } : {}), ...(model ? { model } : {}), ...(session.id ? { session: session.id } : {}) })
  }
  pruneRecallLog(recallLog)
}

/**
 * The chats that actually hold KV right now: busy, same provider+model.
 * The tight/pool-pressure math must use THIS list, never the display list
 * (`poolChats` includes idle self by design — REVIEW-2026-12-16 B5).
 * @param {{ id: string, busy: boolean, provider?: string, model?: string, usedTokens?: number }[]} chats
 * @param {{ provider?: string, model?: string }} target
 */
export function busyOnModel(chats, target) {
  return chats.filter(c => c.busy && c.provider === target?.provider && c.model === target?.model)
}

/**
 * The EFFECTIVE configuration values the plugin actually acts on, with
 * defaults filled in — served on /cognitex/window so the settings card shows
 * real numbers instead of hardcoded defaults that drift from the host
 * (REVIEW-2026-12-16 F4, fixes B6's class permanently). Pure.
 * @param {any} config - the plugin's resolved config object.
 */
export function effectiveConfig(config) {
  const num = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
  const safePointRatio = config?.safePointRatio ?? DEFAULT_SAFE_POINT_RATIO
  const nudge = config?.nudge && typeof config.nudge === 'object' ? config.nudge : {}
  const mask = config?.mask === false ? false : { ...MASK_DEFAULTS, ...(config?.mask ?? {}) }
  // Keys match what the settings card (client.js) reads: safe/hard/within/
  // step/after/minChars/bash/reply. `false` values stay false so the card can
  // tell "off" from "unset".
  return {
    safe: safePointRatio === false ? false : num(safePointRatio, DEFAULT_SAFE_POINT_RATIO),
    hard: config?.hardRatio === false ? false : num(config?.hardRatio, HARD_BACKSTOP_RATIO),
    within: num(nudge.within, NUDGE_DEFAULTS.within),
    step: num(nudge.step, NUDGE_DEFAULTS.step),
    // The card's nudge-threshold fallback when auto-compact is off: the same
    // value the host's nudge listener uses (safeRatio, else the default).
    nudgeThreshold: safePointRatio === false ? DEFAULT_SAFE_POINT_RATIO : num(safePointRatio, DEFAULT_SAFE_POINT_RATIO),
    after: mask === false ? false : num(mask.afterSteps, MASK_DEFAULTS.afterSteps),
    minChars: mask === false ? false : num(mask.minChars, MASK_DEFAULTS.minChars),
    bash: config?.bashMaxChars === false ? false : num(config?.bashMaxChars, DEFAULT_BASH_MAX_CHARS),
    reply: config?.maxOutputTokens === false ? false : num(config?.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS),
    nudge: config?.nudge !== false && nudge.enabled !== false,
    mask: mask !== false,
    loopGuard: config?.loopGuard !== false,
    anchor: config?.anchor !== false,
  }
}

/**
 * The text of the most recent compaction summary still on the surface (the
 * `<compacted-summary>` … `</compacted-summary>` block core's summarizer
 * frames its output with), or undefined when none is present. Pure.
 * @param {any} session
 * @returns {string | undefined}
 */
export function latestSummaryText(session) {
  for (const seq of [...session.surface.nodes].reverse()) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    const message = session.deriveEventMessage(event)
    if (!message || !Array.isArray(message.content)) continue
    const text = message.content
      .filter(b => b?.type === 'text' && typeof b.text === 'string')
      .map(b => b.text).join('\n')
    const open = text.lastIndexOf('<compacted-summary>')
    if (open === -1) continue
    const close = text.indexOf('</compacted-summary>', open)
    return close === -1 ? text.slice(open + '<compacted-summary>'.length) : text.slice(open + '<compacted-summary>'.length, close)
  }
  return undefined
}

/**
 * Survival check after a compaction (REVIEW-2026-12-16 F3): does the summary
 * still carry what must survive? Compaction summaries measurably drop task
 * constraints (arXiv 2610.31778: ~1/3 of rules gone after the FIRST summary,
 * growing with every compaction), and the goal fragment is the plugin's core
 * guarantee — so verify it, don't assume it. Pure; index.js wires the warn.
 *
 * The goal counts as SURVIVED when EITHER the summary still carries the
 * fragment OR any retained (non-checkpoint, non-anchor) message does: the
 * summary replaced the shadowed history, so it is exactly the thing worth
 * verifying. goalSurvivedOnSurface alone would over-report — it skips
 * compact-checkpoint messages by design (B2), so a PERFECT summary whose
 * shadowing removed the only other copy of the goal would still read as
 * "lost". Recall ids are checked against the summary text alone (the
 * rehydration hint in the anchor injection always re-lists live ids, so
 * nothing is ever truly unreachable). When no summary is found (compaction
 * flagged by the usage-drop heuristic but no frame on the surface), the goal
 * falls back to the retained-content check and the id check is skipped.
 * @param {{ session: any, fragment: string | null, liveIds: string[] }} input
 * @param {(session: any, fragment: string) => boolean} [survivedFn] - injectable for tests; defaults to goalSurvivedOnSurface.
 * @returns {{ ok: boolean, goalLost: boolean, idsLost: string[] }}
 */
export function checkSurvival({ session, fragment, liveIds = [] }, survivedFn = goalSurvivedOnSurface) {
  const summary = latestSummaryText(session)
  const needle = (summary ?? '').toLowerCase()
  let goalLost = false
  if (fragment) {
    const inSummary = summary !== undefined && needle.includes(fragment.toLowerCase())
    goalLost = !inSummary && !survivedFn(session, fragment)
  }
  const idsLost = summary === undefined ? [] : liveIds.filter(id => !needle.includes(`id "${id}"`))
  return { ok: !goalLost && idsLost.length === 0, goalLost, idsLost }
}

/** Names the biggest visible outputs so `curate` has ids to work with; '' when none are worth it. */
export function bigOutputsLine(session, mask) {
  if (mask === false) return undefined
  const top = biggestVisible(session, { minChars: mask.minChars, neverMask: mask.neverMask })
  if (top.length === 0) return undefined
  return `Biggest visible outputs (curate ids): ${top.map(t => `${t.id} ${t.name ?? 'tool'} ~${t.tokens.toLocaleString()} tok`).join('; ')}.`
}

/**
 * T3: turn the numbers into ONE concrete next step, so the model never has to
 * guess what the percentage means for it. Uses the plugin's own knobs
 * (`safePointRatio`) and, when there is no safe point, the shared-pool pressure
 * that the plugin already budgets against.
 * @returns a short "Next: …" sentence, or '' when nothing actionable is known.
 */
export function contextStatusAction(value) {
  const ratio = value.safePointRatio
  if (typeof ratio === 'number') {
    if (value.percentUsed >= ratio * 100) {
      return `Next: call compact_now — you are past the safe point (${value.percentUsed}% of window).`
    }
    return 'Next: you have room — finish the current step, then check again after a task boundary.'
  }
  if (value.poolTight) {
    const others = value.poolOthers && value.poolOthers > 1 ? ` (${value.poolOthers - 1} other chat${value.poolOthers - 1 > 1 ? 's' : ''} sharing the pool)` : ''
    return `Next: the shared KV pool is tight${others} — prefer curate on consumed outputs over growing context.`
  }
  return 'Next: you have room — finish the current step.'
}

/**
 * Parse the T6 `adaptive` config: `true` (default on) or `false` to disable, or
 * `{ minSamples }` to raise the class-sample floor before a class is trusted.
 * @returns {{ enabled: boolean, minSamples: number }}
 */
export function parseAdaptiveConfig(value) {
  if (value === false) return { enabled: false, minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES }
  const isPlainObject = value !== null && typeof value === 'object' && !Array.isArray(value)
  // Absent (undefined), `true`, or a plain object are valid; anything else —
  // e.g. a YAML string "false", a number, an array — is a config error, not
  // silently "on by default" (matches the strictness of the other parsers).
  if (value !== undefined && value !== true && !isPlainObject) {
    throw new Error(`cognitex: adaptive must be true, false, or { minSamples } (got ${Array.isArray(value) ? 'array' : typeof value})`)
  }
  let minSamples = ADAPTIVE_DEFAULT_MIN_SAMPLES
  if (isPlainObject && value.minSamples !== undefined) {
    if (!Number.isInteger(value.minSamples) || value.minSamples < 1) {
      throw new Error(`cognitex: adaptive.minSamples must be a positive integer (got ${value.minSamples})`)
    }
    minSamples = value.minSamples
  }
  return { enabled: true, minSamples }
}

/** Sum of `key` over `rows`. */
function sumOf(rows, key) {
  return rows.reduce((total, row) => total + (row[key] ?? 0), 0)
}

/** Values of the T6 recall log Map, as the array `adaptiveMasking` expects. */
function recallLogEntries(log) {
  return [...log.values()]
}

/**
 * Keep the in-memory recall log bounded. It grows every masking batch and is
 * the adaptive policy's only state; a process restart resets it (intended), so
 * evicting the oldest entries is consistent with "re-learn from scratch". Map
 * iteration order is insertion order, and recallOutput refreshes an entry's
 * recency when it is read back, so the front of the map is the longest-ago
 * masked-and-untouched ids — evict those first. Returns the count evicted.
 * @param {Map<number, { name?: string, count: number, masked?: boolean }>} log
 * @param {number} [max]
 * @returns {number} entries evicted
 */
export function pruneRecallLog(log, max = RECALL_LOG_MAX_ENTRIES) {
  if (!log || log.size <= max) return 0
  let evicted = 0
  for (const key of log.keys()) {
    if (log.size <= max) break
    log.delete(key)
    evicted += 1
  }
  return evicted
}

/**
 * Parse the T7 `summaryHints` config: `true`/`undefined` -> default text,
 * `false` -> off, a non-empty string -> custom text.
 * @returns {string | null} the guidance text to inject, or `null` to disable.
 */
export function parseSummaryHints(value) {
  if (value === false || value === undefined || value === true) {
    return value === false ? null : DEFAULT_SUMMARY_HINTS
  }
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  throw new Error(`cognitex: summaryHints must be true, false, or a non-empty string (got ${typeof value})`)
}

/** Turn a per-class afterSteps multiplier into concrete per-class thresholds. */
function afterStepsByNameFor(base, multiplier) {
  const out = {}
  for (const [name, mult] of Object.entries(multiplier)) out[name] = base * mult
  return out
}

/**
 * T4: the one-line rehydration hint appended to a successful compact_now
 * result. Lists the recall ids still live so the model knows what it can get
 * back; "nothing masked yet" when there are none.
 * @param {string[]|undefined} recallIds - live recall ids (oldest first, ≤20).
 */
export function compactionAnchorText(file, recallIds) {
  const base = renderAnchorInjection(file, { mode: 'compaction' })
  return recallIds.length ? `${base} ${rehydrationHint(recallIds)}` : base
}

export function rehydrationHint(recallIds) {
  if (!Array.isArray(recallIds) || recallIds.length === 0) {
    return 'Nothing masked yet — no recall ids available.'
  }
  return `Recall ids still available via recall_output (oldest first): ${recallIds.join(', ')}.`
}

/**
 * The pure half of the bash-cap hook: decide whether `decision` (an accepted
 * bash/job_output result) should be capped, and return the capped decision or
 * the original untouched. Never throws: a missing or non-array `content` (or a
 * `capBashText` that yields nothing) just returns the decision as-is, so the
 * hook can rely on it and still wrap the call in a try/catch as a backstop.
 * @param {{ name?: string, callId?: string, agent?: { session?: { id?: string } } }} exec
 * @param {{ isError?: boolean, content?: unknown }} result
 * @param {any} decision
 * @param {{ maxChars: number, mode: string, patterns?: RegExp }} options
 * @returns {any} the (possibly capped) decision
 */
export function capBashDecision(exec, result, decision, options) {
  const isBash = exec?.name === 'bash' || exec?.name === 'job_output'
  if (!isBash || decision?.kind !== 'accept' || decision.value !== undefined) return decision
  const content = decision.content ?? result?.content
  if (!Array.isArray(content)) return decision
  const text = content.filter(b => b?.type === 'text').map(b => b.text).join('\n')
  if (text.length <= options.maxChars) return decision
  const saved = saveFullOutput(exec.agent?.session, exec.callId, text)
  const capped = capBashText(text, options.maxChars, saved?.path, {
    mode: options.mode,
    ...(options.patterns !== undefined ? { patterns: options.patterns } : {}),
  })
  if (capped === undefined) {
    record(exec.agent?.session, 'bash-cap', { reason: 'cap-not-applied', callId: exec.callId, tool: exec.name, chars: text.length })
    return decision
  }
  record(exec.agent?.session, 'bash-cap', {
    reason: saved ? 'capped' : 'capped-full-output-not-saved', ...(result?.isError ? { isError: true } : {}), ...(saved?.truncated ? { fullOutputTruncated: true, fullOutputOriginalBytes: saved.originalBytes } : {}), callId: exec.callId, tool: exec.name, mode: options.mode,
    before: text, after: capped, fullOutputPath: saved?.path ?? null, fullOutputBytes: saved?.bytes ?? null, fullOutputSha256: saved?.sha256 ?? null,
  })
  return { ...decision, content: [{ type: 'text', text: capped }, ...content.filter(b => b?.type !== 'text')] }
}

/**
 * Split a `curate` call's id list at the per-call limit. The first
 * `CURATE_MAX_IDS` ids are the ones to process; anything beyond is returned as
 * `overflow` so the caller can report it instead of silently dropping it. A
 * non-array (or empty) input yields two empty lists.
 * @param {unknown} ids
 * @returns {{ ids: unknown[], overflow: unknown[] }}
 */
export function splitCurateIds(ids) {
  const all = Array.isArray(ids) ? ids : []
  return { ids: all.slice(0, CURATE_MAX_IDS), overflow: all.slice(CURATE_MAX_IDS) }
}

/** One-line, phone-friendly curate result. */
function renderCurate(value) {
  const ids = value.recallIds.length > 0 ? ` (recall ids: ${value.recallIds.join(', ')})` : ''
  const head = value.dropped > 0
    ? `Curated: dropped ${value.dropped} output(s), ~${value.tokensSaved.toLocaleString()} tokens freed${ids}.`
    : 'Curated: nothing dropped.'
  if (value.skipped.length === 0) return head
  const skipped = value.skipped.map(s => `${s.id}: ${s.reason}`).join('; ')
  return `${head} Skipped ${value.skipped.length}: ${skipped}.`
}

/**
 * Reap saved full bash outputs older than `maxAgeMs` from `dir`. Each
 * `saveFullOutput` reaps, so the dedicated $TMPDIR directory can't grow without
 * bound (a session that never ends would otherwise leave one file per capped
 * bash call forever). Only regular files are touched; a missing or unreadable
 * directory is a no-op. Returns the count removed; errors on individual files
 * are ignored (a stale file we can't unlink is not worth breaking a save over).
 * @param {string} dir
 * @param {{ maxAgeMs?: number, now?: number }} [options]
 * @returns {number} files removed
 */
export function reapFullOutputDir(dir, { maxAgeMs = FULL_OUTPUT_MAX_AGE_MS, now = Date.now() } = {}) {
  let removed = 0
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') record(null, 'error', errData('reapFullOutputDir readdir', error, { dir }))
    return 0
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const path = join(dir, entry.name)
    let stat
    try {
      stat = statSync(path)
    } catch (error) {
      record(null, 'error', errData('reapFullOutputDir stat', error, { path }))
      continue
    }
    if (now - stat.mtimeMs > maxAgeMs) {
      try {
        rmSync(path, { force: true })
        removed += 1
      } catch (error) {
        record(null, 'error', errData('reapFullOutputDir unlink', error, { path })) // leave the stale file; keep saving
      }
    }
  }
  return removed
}

// Reaping is O(files) per scan; doing it on every capped bash call grew with
// uptime for no benefit (2026-12-27 review). At most one sweep per hour.
let lastFullOutputReap = 0
const FULL_OUTPUT_REAP_THROTTLE_MS = 3_600_000

/**
 * Full bash outputs live WITH the session, not in $TMPDIR: they are what the
 * model (and a reviewer) can no longer see once the result is capped, so they
 * are kept as long as the session's anchor file (30 days).
 */
export const OUTPUTS_MAX_AGE_MS = ANCHOR_MAX_AGE_MS
export const outputsRoot = () => join(cognitexHome(), 'outputs')

/**
 * Reap `<root>/<session>/*` files older than `maxAgeMs`, then empty session dirs.
 * @returns {number} files removed
 */
export function reapOutputTree(root, { maxAgeMs = OUTPUTS_MAX_AGE_MS, now = Date.now() } = {}) {
  let removed = 0
  let sessions
  try {
    sessions = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') record(null, 'error', errData('reapOutputTree readdir', error, { root }))
    return 0
  }
  for (const dirent of sessions) {
    if (!dirent.isDirectory()) continue
    const dir = join(root, dirent.name)
    removed += reapFullOutputDir(dir, { maxAgeMs, now })
    try {
      if (readdirSync(dir).length === 0) rmdirSync(dir)
    } catch (error) {
      record(null, 'error', errData('reapOutputTree rmdir', error, { dir }))
    }
  }
  return removed
}

/** Safe path segment from a session / call id. */
const segment = id => String(id ?? 'unknown').replace(/[^\w.-]/g, '_').slice(0, 120) || 'unknown'

/** Per saved bash output: bytes kept (tail). Per session: total bytes across its saved outputs. */
export const OUTPUT_MAX_BYTES = 5 * 1024 * 1024
export const OUTPUT_SESSION_MAX_BYTES = 100 * 1024 * 1024

function dirBytes(dir) {
  let total = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isFile()) total += statSync(join(dir, e.name)).size
  return total
}

/**
 * Save an uncapped bash output under `<home>/outputs/<session>/<callId>.txt`
 * (dir 0700, file 0600, `wx`: never overwrites — a repeated call id gets a
 * numeric suffix unless the bytes are identical; symlinks refused). Output over
 * `maxBytes` keeps its tail (`truncated`); a session over `sessionMaxBytes`
 * saves nothing more (ledgered). Returns where it went, or undefined if
 * nothing was written (every cause is ledgered).
 * @returns {{ path: string, bytes: number, sha256: string, truncated?: boolean, originalBytes?: number } | undefined}
 */
export function saveFullOutput(session, callId, text, { maxBytes = OUTPUT_MAX_BYTES, sessionMaxBytes = OUTPUT_SESSION_MAX_BYTES } = {}) {
  try {
    const root = outputsRoot()
    const dir = join(root, segment(session?.id))
    ensureDir(dir)
    const now = Date.now()
    if (now - lastFullOutputReap >= FULL_OUTPUT_REAP_THROTTLE_MS) {
      lastFullOutputReap = now
      const removed = reapOutputTree(root, { now }) + reapFullOutputDir(join(cognitexHome(), 'ledger'), { now }) + reapFullOutputDir(join(tmpdir(), 'cognitex-output'), { now })
      if (removed > 0) record(null, 'reap', { reason: 'old-bash-outputs', removed })
    }
    let body = text
    const originalBytes = Buffer.byteLength(text)
    const truncated = originalBytes > maxBytes
    if (truncated) body = `[cognitex: output truncated, last ${maxBytes} of ${originalBytes} bytes kept]\n` + Buffer.from(text).subarray(-maxBytes).toString('utf8')
    const size = Buffer.byteLength(body)
    if (dirBytes(dir) + size > sessionMaxBytes) {
      record(session, 'bash-cap', { reason: 'full-output-session-quota', callId, bytes: size, sessionMaxBytes })
      return undefined
    }
    const digest = sha256(body)
    for (let n = 0; n < 100; n += 1) {
      const file = join(dir, `${segment(callId)}${n === 0 ? '' : `-${n}`}.txt`)
      const result = { path: file, bytes: size, sha256: digest, ...(truncated ? { truncated, originalBytes } : {}) }
      try {
        writeFileSync(file, body, { flag: 'wx', mode: 0o600 })
        return result
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error // ledger-exempt: rethrown to the outer catch, which records it
        assertOwnedPlain(file)
        if (sha256(readFileSync(file, 'utf8')) === digest) return result
      }
    }
    throw new Error('too many saved outputs share one call id')
  } catch (error) {
    record(session, 'error', errData('saveFullOutput', error, { callId }))
    return undefined
  }
}
