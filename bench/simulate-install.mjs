#!/usr/bin/env node
/**
 * End-to-end install simulation — what a REAL user gets.
 *
 * Reproduces the whole path from `npm pack` to a running plugin, without a
 * dsh-web restart:
 *
 *  1. `npm pack` the repo (the exact tarball npm would ship) and unpack it
 *     into a fresh directory.
 *  2. Provide the peer packages the way the host does (symlinked into the
 *     install dir's node_modules — cognitex itself has zero runtime deps).
 *  3. Point HOME at a temp dir, so `~/.dsh/anchors` and friends resolve
 *     inside the simulation. Seeded with one stale + one fresh anchor file
 *     to prove the startup reaper runs in the real flow.
 *  4. Import the unpacked `index.js` — this is the check that would have
 *     caught the missing-files[] bug (an incomplete tarball crashes here).
 *  5. `apply()` with a mock cordis context and DEFAULT config; assert the
 *     five tools (compact_now, context_status, recall_output, curate, anchor_update)
 *     register.
 *  6. Validate every registered tool against the REAL dsh `ToolsService`
 *     (Rule 8 pre-restart check — the 2026-11-19 outage class: a tool
 *     missing output { schema, render } makes dsh-web refuse to open).
 *  7. Fire lifecycle events with plausible payloads: agent/status,
 *     session/event (compaction/end), system-prompt/assemble (assert the
 *     cognitex guidance section survives trimming), agent/pre-step, and
 *     agent/request (assert the reply-reserve cap clamps maxTokens).
 *  8. Assert the terse compaction instruction swap is live on llm.stream,
 *     then re-apply with `terseSummary: false` and assert it passes through.
 *
 * Exits non-zero on the first failed check. Usage: `node bench/simulate-install.mjs`
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, utimesSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const DSH_TOOLS_LIB = (process.env.DSH_SRC ?? '') + '/packages/core/tools/lib/index.js'
const PEERS = ['cordis', 'dsh-compaction', 'dsh-llm', 'dsh-tools', 'schemastery']
const EXPECTED_TOOLS = ['compact_now', 'context_status', 'recall_output', 'curate', 'anchor_update']

const root = mkdtempSync(join(tmpdir(), 'cognitex-install-sim-'))
const fakeHome = join(root, 'home')
const anchorDir = join(fakeHome, '.dsh', 'anchors')
mkdirSync(anchorDir, { recursive: true })
const staleAnchor = join(anchorDir, 'stale-session.md')
const freshAnchor = join(anchorDir, 'fresh-session.md')
writeFileSync(staleAnchor, '# old goal\n')
writeFileSync(freshAnchor, '# current goal\n')
const past = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
utimesSync(staleAnchor, past, past)

// HOME must be isolated BEFORE anything resolves ~ paths.
process.env.HOME = fakeHome

const checks = []
const check = (name, fn) => {
  try {
    fn()
    checks.push(`PASS ${name}`)
  } catch (err) {
    checks.push(`FAIL ${name}: ${err.message}`)
    console.error(checks.join('\n'))
    rmSync(root, { recursive: true, force: true })
    process.exit(1)
  }
}

// --- 1-2. pack, unpack, host node_modules ----------------------------------
const cacheDir = join(repo, '.npm-cache-tmp')
mkdirSync(cacheDir, { recursive: true })
const packOut = execFileSync('npm', ['pack', '--pack-destination', root, '--cache', cacheDir], { cwd: repo, encoding: 'utf8' })
const tgz = join(root, packOut.trim().split('\n').pop())
const host = join(root, 'host')
mkdirSync(join(host, 'node_modules', '@deepseek-ai'), { recursive: true })
execFileSync('tar', ['-xzf', tgz, '-C', host])
rmSync(cacheDir, { recursive: true, force: true })
const pkgDir = join(host, 'package')
for (const peer of PEERS) {
  symlinkSync(join(repo, 'node_modules', '@deepseek-ai', peer), join(host, 'node_modules', '@deepseek-ai', peer))
}
check('tarball unpacks with an entry point', () => {
  assert.ok(existsSync(join(pkgDir, 'index.js')), 'index.js missing from tarball')
  assert.ok(existsSync(join(pkgDir, 'src/anchor/anchor.js')), 'src/anchor/anchor.js missing from tarball')
  assert.ok(existsSync(join(pkgDir, 'src/loop-guard/loop-guard.js')), 'src/loop-guard/loop-guard.js missing from tarball')
  assert.ok(existsSync(join(pkgDir, 'src/compaction/terse-summary.js')), 'src/compaction/terse-summary.js missing from tarball')
})

// --- 3-4. import from the unpacked copy (the files[] regression check) -----
const mod = await import(join(pkgDir, 'index.js'))
check('unpacked plugin imports cleanly (import closure complete)', () => {
  assert.equal(typeof mod.apply, 'function')
})

// --- 5. mock cordis ctx + apply() with default config -----------------------
const llmCalls = []
const routes = []
const services = {
  llm: {
    stream: options => { llmCalls.push(options); return undefined },
    resolveModelInfo: async () => ({}),
  },
  webServer: { register: route => { routes.push(route); return () => {} } },
  sessionProjections: {
    stateOf: () => ({ contextWindow: 131_072, pressureTokens: 10_000, surfaceTokens: 10_000, sampledSurfaceTokens: 10_000, baseline: { kind: 'none', tokens: 0 }, surfaceDeltaTokens: 0, totalTokens: 10_000, logRevision: 1, nodes: [] }),
  },
  tokenMeter: { measure: () => ({ nodes: [], totalTokens: 0 }) },
}
const logs = []
// cordis child contexts inherit the parent's event subscriptions; one shared
// bus for the whole simulated process.
const bus = { handlers: new Map() }
const makeCtx = registry => {
  const ctx = {
    tools: { register: tool => { registry.push(tool); return () => {} } },
    handlers: bus.handlers,
    on(event, handler) {
      if (!bus.handlers.has(event)) bus.handlers.set(event, [])
      bus.handlers.get(event).push(handler)
      return () => {}
    },
    get: name => services[name],
    // cordis inject: fire the callback once the listed services exist.
    inject(deps, fn) {
      if (!deps.every(d => services[d] !== undefined)) return () => {}
      const web = { effect: f => { f(); return () => {} }, ...services }
      fn(web)
      return () => {}
    },
    logger: {
      warn: m => logs.push(`warn ${m}`),
      info: m => logs.push(`info ${m}`),
      error: m => logs.push(`error ${m}`),
    },
    plugin(spec) { return spec.apply(makeCtx(registry)) },
  }
  return ctx
}
const fire = async (event, ...args) => {
  const next = async () => (event === 'system-prompt/assemble'
    ? { sections: [{ name: 'core', text: 'x'.repeat(200) }], contexts: [] }
    : event === 'agent/request'
      ? { maxTokens: 32_768, provider: 'p', model: 'm' }
      : event === 'agent/pre-step'
        ? { kind: 'accept', messages: [] }
        : undefined)
  for (const handler of bus.handlers.get(event) ?? []) {
    await handler(...args, next)
  }
}

const tools = []
const ctx = makeCtx(tools)
mod.apply(ctx, {}) // default config — the out-of-box experience
check('apply() registers the five tools', () => {
  const names = tools.map(t => t.name).sort()
  assert.deepEqual(names, [...EXPECTED_TOOLS].sort())
})
check('startup reaper removed the stale anchor, kept the fresh one', () => {
  assert.ok(!existsSync(staleAnchor), 'stale anchor survived the sweep')
  assert.ok(existsSync(freshAnchor), 'fresh anchor was reaped')
})

// --- 6. real ToolsService validation (Rule 8 / 2026-11-19 outage class) ----
const { ToolsService } = await import(DSH_TOOLS_LIB)
check('every tool passes the real ToolsService.register validation', () => {
  for (const tool of tools) {
    ToolsService.prototype.register.call({ layers: { effect: () => () => {} }, ctx: {} }, tool)
  }
})

// --- 7. lifecycle events ----------------------------------------------------
const agent = { session: { id: 'sim-session', seq: 1, header: {} } }
await fire('agent/status', { status: 'running', agent })
await fire('session/event', agent.session, { type: 'compaction/end', data: {} })
const assemblyOut = await (async () => {
  let result
  const handler = (ctx.handlers.get('system-prompt/assemble') ?? [])[0]
  result = await handler({ sections: [{ name: 'core', text: 'x'.repeat(200) }], contexts: [] }, {}, async () => ({ sections: [{ name: 'core', text: 'x'.repeat(200) }], contexts: [] }))
  return result
})()
check('system prompt keeps the cognitex guidance section', () => {
  const sections = (assemblyOut.sections ?? []).map(s => s.name)
  assert.ok(sections.some(n => n.includes('cognitex')), `no cognitex section in ${JSON.stringify(sections)}`)
})
const preStepOut = await (async () => {
  const handler = (ctx.handlers.get('agent/pre-step') ?? []).find(h => h.length >= 2)
  return handler ? await handler({ agent, messages: [], step: 1 }, async () => ({ kind: 'accept', messages: [] })) : { kind: 'accept', messages: [] }
})()
check('agent/pre-step survives a partial service set', () => {
  assert.ok(preStepOut && preStepOut.kind === 'accept')
})
const requestOut = await (async () => {
  const handler = (ctx.handlers.get('agent/request') ?? [])[0]
  return handler({ signal: undefined }, async () => ({ maxTokens: 32_768, provider: 'p', model: 'm' }))
})()
check('reply-reserve cap clamps an oversized maxTokens to 16384', () => {
  assert.equal(requestOut.maxTokens, 16_384)
})

// --- 7b. /cognitex/window route: fail-closed auth, then authenticated 200 ---
const windowRoute = routes.find(r => r.path === '/cognitex/window')
check('composer-meter route registered on webServer', () => {
  assert.ok(windowRoute, 'no /cognitex/window route')
})
const makeRes = () => {
  const res = { statusCode: null, body: '' }
  res.writeHead = code => { res.statusCode = code }
  res.end = chunk => { res.body = String(chunk ?? '') }
  return res
}
{
  // No connection service at all -> fail closed with 403.
  const res = makeRes()
  await windowRoute.handler({ url: '/cognitex/window?session=sim-session' }, res)
  check('window route fails closed without a connection service (403)', () => {
    assert.equal(res.statusCode, 403)
  })
}
{
  // Connection service that exists but lacks requestRejection (older dsh)
  // -> still fail closed (the pre-fix `?.() ?? ...` let this through).
  services.connection = {}
  const res = makeRes()
  await windowRoute.handler({ url: '/cognitex/window?session=sim-session' }, res)
  check('window route fails closed on a connection service without requestRejection (403)', () => {
    assert.equal(res.statusCode, 403)
  })
}
{
  // Authenticated -> 200 + JSON body, with the effective config (F4).
  services.connection = { requestRejection: () => undefined }
  const res = makeRes()
  await windowRoute.handler({ url: '/cognitex/window?session=sim-session' }, res)
  check('window route serves JSON + effective config to an authenticated request (200)', () => {
    assert.equal(res.statusCode, 200)
    const body = JSON.parse(res.body)
    assert.equal(typeof body, 'object')
    assert.equal(body.config.safe, 0.65, 'config served with the session view')
  })
  // The settings card fetches WITHOUT a session id (F4 review fix): config
  // must still be served — gating it on a resolved agent made it a no-op.
  const res2 = makeRes()
  await windowRoute.handler({ url: '/cognitex/window' }, res2)
  check('window route serves the effective config without a session id', () => {
    assert.equal(res2.statusCode, 200)
    const body = JSON.parse(res2.body)
    assert.equal(body.config.safe, 0.65, 'config served session-independently')
    assert.equal(body.config.hard, 0.85)
    assert.equal(body.config.reply, 16384)
  })
  // Pool-error path (review 2026-12-16, post-live-test): a session whose
  // pool query throws must STILL get the config — the old bare `body = {}`
  // in the catch silently re-killed F4 on any pool error.
  const boomAgent = {
    session: {
      id: 'pool-boom', seq: 2, header: {},
      requestContext: () => { throw new Error('boom') },
    },
  }
  await fire('agent/status', { status: 'running', agent: boomAgent })
  const res3 = makeRes()
  await windowRoute.handler({ url: '/cognitex/window?session=pool-boom' }, res3)
  check('window route keeps the config when the pool query throws', () => {
    assert.equal(res3.statusCode, 200)
    const body = JSON.parse(res3.body)
    assert.equal(body.config.safe, 0.65, 'config survives a pool-share failure')
  })
}
delete services.connection

// --- 8. terse swap live, then disabled via config ---------------------------
const { CORE_INSTRUCTION_MARKER } = await import(join(pkgDir, 'src/compaction/terse-summary.js'))
const corePrompt = { purpose: 'compaction', messages: [{ role: 'user', content: `${CORE_INSTRUCTION_MARKER} summarize the conversation` }] }
services.llm.stream(corePrompt)
check('terse compaction instruction swap is live on llm.stream', () => {
  const last = llmCalls.at(-1).messages.at(-1)
  const text = typeof last.content === 'string' ? last.content : last.content.map(b => b.text).join('')
  assert.ok(!text.startsWith(CORE_INSTRUCTION_MARKER), 'core instruction reached the wire un-swapped')
})
const tools2 = []
const ctx2 = makeCtx(tools2)
mod.apply(ctx2, { terseSummary: false })
services.llm.stream(corePrompt)
check('terseSummary:false passes the core instruction through', () => {
  const last = llmCalls.at(-1).messages.at(-1)
  const text = typeof last.content === 'string' ? last.content : last.content.map(b => b.text).join('')
  assert.ok(text.startsWith(CORE_INSTRUCTION_MARKER), 'swap still active after terseSummary:false')
})

console.log(checks.join('\n'))
console.log(`\ninstall simulation: ${checks.length}/${checks.length} checks passed`)
rmSync(root, { recursive: true, force: true })