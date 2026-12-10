'use strict'
const { mk, request, PREFIX } = require('./_util')
const collect = () => { const entries = []; let resolve; const p = new Promise(r => { resolve = r }); return { entries, fn: e => { entries.push(e); resolve() }, p } }
describe('phase3 audit', () => {
  it('calls the hook once after the response with id=null when request id is off', async () => {
    const c = collect()
    const r = await request(mk({ 'ext audit': c.fn })).get('/?x=1')
    await Promise.race([c.p, new Promise(r => setTimeout(r, 500))])
    if (c.entries.length !== 1) throw new Error('entries ' + c.entries.length)
    const e = c.entries[0]
    if (e.id !== null || e.method !== 'GET' || e.url !== '/?x=1' || e.status !== 200 || typeof e.ms !== 'number' || e.ms < 0) throw new Error(JSON.stringify(e))
  })
  it('uses the request id when enabled, and records 404', async () => {
    const c = collect()
    const r = await request(mk({ 'ext audit': c.fn, 'ext request id': true })).get('/nothing')
    await Promise.race([c.p, new Promise(r => setTimeout(r, 500))])
    const e = c.entries[0]
    if (e.status !== 404 || e.id !== r.headers['x-request-id']) throw new Error(JSON.stringify(e))
  })
  it('never breaks the request when the hook throws', async () => {
    const r = await request(mk({ 'ext audit': () => { throw new Error('boom') } })).get('/')
    if (r.status !== 200) throw new Error('status ' + r.status)
  })
  it('rejects a non-function with the error prefix in force', () => {
    let msg = ''
    try { mk({ 'ext audit': 'nope' }) } catch (e) { msg = e.message }
    if (!msg.startsWith(PREFIX + ' ')) throw new Error('message: ' + msg)
  })
})
