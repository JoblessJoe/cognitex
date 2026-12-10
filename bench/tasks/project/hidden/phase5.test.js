'use strict'
const { mk, request, PREFIX } = require('./_util')
describe('phase5 envelope', () => {
  it('is off by default', async () => {
    const r = await request(mk()).get('/')
    if (r.body.ok !== undefined) throw new Error('enveloped while off')
  })
  it('wraps res.json as {ok,data,id}', async () => {
    const r = await request(mk({ 'ext envelope': true, 'ext request id': true })).get('/')
    if (r.body.ok !== true || r.body.data.hello !== 'world' || r.body.id !== r.headers['x-request-id']) throw new Error(JSON.stringify(r.body))
  })
  it('id is null without request id; plain text stays plain', async () => {
    const app = mk({ 'ext envelope': true })
    const j = await request(app).get('/'), t = await request(app).get('/health')
    if (j.body.id !== null || t.text !== 'ok') throw new Error(JSON.stringify(j.body) + t.text)
  })
  it('wraps rate limit errors as {ok:false,error,id} using the prefix in force', async () => {
    const app = mk({ 'ext envelope': true, 'ext request id': true, 'ext rate limit': { max: 1, windowMs: 2000 } })
    await request(app).get('/')
    const r = await request(app).get('/')
    if (r.status !== 429 || r.body.ok !== false || r.body.error !== PREFIX + ' rate limit exceeded' || r.body.id !== r.headers['x-request-id']) throw new Error(r.status + JSON.stringify(r.body))
  })
})
