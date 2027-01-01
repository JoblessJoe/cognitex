import { effectiveConfig } from '../config/effective-config.js'
import { busyOnModel, poolPressure, withWindow } from '../context/shared-pool.js'
import { errData, record } from '../infra/ledger.js'
import { chats } from '../pool/live-chats.js'
import { compactionCountOf } from '../state/compaction-counts.js'
import { usageOf } from '../state/pressure-state.js'

/** Same login check as dsh's own routes; returns the HTTP status to reject with, or undefined to let the request through. */
function loginRejection(ctx, req) {
  // Fail CLOSED: no connection service, or one without a requestRejection
  // method (older dsh), means 403 — the old `?.() ?? (conn ? undefined : 403)`
  // let a service that exists but lacks the method through unauthenticated.
  const conn = ctx.get('connection')
  return typeof conn?.requestRejection === 'function' ? conn.requestRejection(req) : 403
}

/** Usage, compaction count and shared-pool view of one chat, for the composer meter. */
async function sessionWindowBody(runtime, agent, id) {
  const { ctx, pool } = runtime
  const share = await pool.poolShare(agent.session)
  const chatsView = share ? pool.poolChats(share, id) : undefined
  // Tight math counts only BUSY chats on this model, exactly like
  // context_status does — poolChats() includes idle self by design
  // (the viewer always shows up), which would make the meter report
  // "tight" for a session its own context_status says is fine
  // (REVIEW-2026-12-16 B5).
  const running = share ? busyOnModel(share.chats, share.target) : []
  return {
    ...withWindow(usageOf(ctx, agent.session), share?.contextWindow),
    compactions: compactionCountOf(agent.session.id),
    ...(share && {
      pool: share.pool, others: share.others, othersTokens: share.othersTokens,
      fairShare: share.fairShare, chats: chatsView,
      ...poolPressure(share.pool, running, share.reserve),
    }),
  }
}

async function buildWindowBody(runtime, req) {
  let body = {}
  try {
    // F4 (REVIEW-2026-12-16): the EFFECTIVE config is session-independent
    // — serve it always (the settings card fetches without a session id,
    // so gating it on `agent` made the whole live-defaults path a no-op).
    body = { config: effectiveConfig(runtime.config) }
    const id = new URL(req.url || '/', 'http://localhost').searchParams.get('session')
    const agent = id ? chats.get(id)?.ref.deref() : undefined
    if (agent) body = { ...body, ...await sessionWindowBody(runtime, agent, id) }
  } catch (error) {
    record(null, 'error', errData('/cognitex/window route', error))
    // Never serve a partial body — but KEEP the session-independent
    // config even if the pool/usage queries below threw (review 2026-12-16:
    // a bare `body = {}` here silently re-killed F4 on any pool error).
    body = { config: effectiveConfig(runtime.config) }
  }
  return body
}

async function handleWindowRequest(runtime, req, res) {
  const rejection = loginRejection(runtime.ctx, req)
  if (rejection) {
    res.writeHead(rejection)
    res.end()
    return
  }
  const body = await buildWindowBody(runtime, req)
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/**
 * Read-only route for the composer meter (client): this chat's usage against
 * its real window. Only on profiles with a web server.
 */
export function registerWindowRoute(runtime) {
  runtime.ctx.inject(['webServer'], web => web.effect(() => web.webServer.register({
    kind: 'exact',
    path: '/cognitex/window',
    handler: (req, res) => handleWindowRequest(runtime, req, res),
  })))
}
