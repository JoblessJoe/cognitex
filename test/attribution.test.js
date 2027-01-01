import './helpers/test-home.js'
import assert from 'node:assert/strict'

// Attribution: harness-injected user-role blocks get a source label, so weak
// models stop reading repeated injections ("the user sent the same message
// for the 5th time") as user messages. See attribution.js + BUGS.md 2026-12-22.
{
  const { needsNoticeLabel, labelMessage, labelSurfaceInjections, noticePrefix, NOT_FROM_USER_MARKER } = await import('../src/context/attribution.js')
  const msg = (kind, text) => ({ role: 'user', source: kind === undefined ? undefined : { kind }, content: [{ type: 'text', text }] })

  // Which messages need the label.
  assert.equal(needsNoticeLabel(msg('user', 'fix the bug')), false, 'real user message untouched')
  for (const kind of ['user-rpc', 'user-approval', 'user-question-reply', 'schedule']) {
    assert.equal(needsNoticeLabel(msg(kind, 'x')), false, `${kind} is user-authored`)
  }
  assert.equal(needsNoticeLabel(msg(undefined, 'no source')), false, 'source-less = treated as the user')
  assert.equal(needsNoticeLabel({ role: 'assistant', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'x' }] }), false, 'non-user roles never labeled')
  for (const kind of ['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context', 'agent-message', 'subagent-settled', 'compact-checkpoint', 'dsh-restart-anywhere', 'team-message', 'webhook']) {
    assert.equal(needsNoticeLabel(msg(kind, 'injected text')), true, `${kind} gets labeled`)
  }
  // Already-framed text (cognitex's own anchor notice) is not re-labeled.
  const anchored = { role: 'user', source: { kind: 'cognitex-anchor' }, content: [{ type: 'text', text: `[task anchor — harness-injected system notice; ${NOT_FROM_USER_MARKER}] Goal: x` }] }
  assert.equal(needsNoticeLabel(anchored), false, 'anchor notice not double-framed')
  assert.equal(needsNoticeLabel(msg('agent-instructions', `baseline ${NOT_FROM_USER_MARKER}`)), false, 'first line carrying the marker is skipped')
  // Regression (live 2026-12-22, agent-instructions repl=0): the memory index
  // inside every agent-instructions baseline QUOTES the prefix mid-body. A
  // body-only match must NOT suppress the label, or the most-repeated
  // injection class is skipped by the fix itself.
  assert.equal(needsNoticeLabel(msg('agent-instructions', `instructions body\n- line quoting [harness-injected system notice — source: X; ${NOT_FROM_USER_MARKER}] verbatim`)), true, 'marker quoted mid-body does not suppress the label')
  assert.equal(needsNoticeLabel(msg('agent-instructions', '')), false, 'empty text has nothing to label')

  // The labeled copy: prefix leads, source identity + other blocks preserved.
  const original = { role: 'user', source: { kind: 'agent-instructions', baseline: true, baselineIdentity: 'x' }, content: [{ type: 'text', text: 'baseline instructions' }, { type: 'image', attachment: { attachmentId: 'a' } }] }
  const labeled = labelMessage(original, init => init)
  assert.ok(labeled.content[0].text.startsWith('[harness-injected system notice — source: agent-instructions;'), 'prefix names the source')
  assert.ok(labeled.content[0].text.includes(NOT_FROM_USER_MARKER), 'prefix states not-from-user')
  assert.deepEqual(labeled.source, original.source, 'source identity preserved (plugins match on it)')
  assert.deepEqual(labeled.content[1], original.content[0], 'original text block intact')
  assert.deepEqual(labeled.content[2], original.content[1], 'non-text blocks intact')
  assert.equal(labelMessage(msg('user', 'untouched'), () => { throw new Error('must not run') }).content[0].text, 'untouched', 'user message passes through')
  // 2026-12-27 review: a bare-string content (defensive; dsh always sends
  // blocks) is labeled instead of silently skipped.
  const stringy = { role: 'user', source: { kind: 'agent-instructions' }, content: 'injected text' }
  assert.equal(needsNoticeLabel(stringy), true, 'string content is labelable')
  const labeledStringy = labelMessage(stringy, init => init)
  assert.ok(labeledStringy.content[0].text.startsWith('[harness-injected system notice — source: agent-instructions;'), 'string-content prefix leads')
  assert.deepEqual(labeledStringy.content[1], { type: 'text', text: 'injected text' }, 'string content wrapped as a text block, not dropped')
  assert.ok(noticePrefix('subagent-settled').includes('source: subagent-settled'))

  // Surface walk: unlabeled injections get model-only labeled replacements;
  // user messages and already-labeled nodes are left alone; second pass is a
  // no-op; the durable log keeps the originals.
  const mkSession = () => {
    const events = []
    const surface = { nodes: [] }
    const append = (type, data, opts = {}) => {
      const event = { seq: events.length, type, data, ...(opts.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}) }
      events.push(event)
      const op = opts.surfaceOp
      if (op && op.op === 'replace') surface.nodes.splice(surface.nodes.indexOf(op.startSeq), 1, event.seq)
      else surface.nodes.push(event.seq)
      return event
    }
    append('system/message', { message: { role: 'system', content: [] } })
    append('user/message', msg('user', 'do the task'))
    append('user/message', msg('agent-instructions', 'baseline v1'))
    append('user/message', msg('agent-instructions', 'baseline v1'))
    append('user/message', msg('compact-checkpoint', 'This is an automatically generated checkpoint'))
    append('assistant/message', { message: { role: 'assistant', content: [] } })
    return { events, surface, append, eventAt: seq => events[seq] }
  }
  const session = mkSession()
  assert.equal(labelSurfaceInjections(session, init => init), 2, 'two injections labeled; compact-checkpoint is never replaced (dsh format rejects it)')
  const visible = session.surface.nodes.map(seq => session.eventAt(seq))
  const visibleUsers = visible.filter(e => e.type === 'user/message')
  assert.equal(visibleUsers.length, 4, 'user messages still four on the surface')
  visibleUsers.splice(visibleUsers.findIndex(e => e.data.source.kind === 'compact-checkpoint'), 1)
  assert.ok(visibleUsers.every(e => e.data.source.kind === 'user' || e.data.content[0].text.includes(NOT_FROM_USER_MARKER)), 'every visible injection is labeled')
  assert.equal(visibleUsers[0].data.content[0].text, 'do the task', 'the real user message is untouched')
  assert.equal(labelSurfaceInjections(session, init => init), 0, 'second pass is idempotent')
  assert.equal(session.events.filter(e => e.type === 'user/message').length, 6, 'originals stay in the durable log (4 + 2 replacements)')
  assert.ok(session.events.slice(6).every(e => e.type !== 'user/message' || e.sourceEventSeqs !== undefined), 'replacements cite what they shadow')
  console.log('attribution ok')
}
