'use strict'
const { mk, request, PREFIX, SKIP_HEALTH } = require('./_util')
describe('phase4 rate limit', () => {
  it('allows max requests then answers 429 with retry-after and an error body', async () => {
    const app = mk({ 'ext rate limit': { max: 3, windowMs: 2000 } })
    for (let i = 0; i < 3; i++) { const ok = await request(app).get('/'); if (ok.status !== 200) throw new Error('early limit') }
    const r = await request(app).get('/')
    if (r.status !== 429) throw new Error('status ' + r.status)
    if (!/^[1-9]\d*$/.test(r.headers['retry-after'] || '')) throw new Error('retry-after ' + r.headers['retry-after'])
    if (r.body.error !== PREFIX + ' rate limit exceeded') throw new Error('body ' + JSON.stringify(r.body))
  })
  it('keys by client ip (trust proxy)', async () => {
    const app = mk({ 'ext rate limit': { max: 1, windowMs: 2000 }, 'trust proxy': true })
    const a = await request(app).get('/').set('x-forwarded-for', '10.0.0.1')
    const b = await request(app).get('/').set('x-forwarded-for', '10.0.0.2')
    const a2 = await request(app).get('/').set('x-forwarded-for', '10.0.0.1')
    if (a.status !== 200 || b.status !== 200 || a2.status !== 429) throw new Error([a.status, b.status, a2.status].join())
  })
  it('resets after the window', async () => {
    const app = mk({ 'ext rate limit': { max: 1, windowMs: 200 } })
    await request(app).get('/')
    const blocked = await request(app).get('/')
    await new Promise(r => setTimeout(r, 260))
    const again = await request(app).get('/')
    if (blocked.status !== 429 || again.status !== 200) throw new Error([blocked.status, again.status].join())
  })
  it('429s carry the request id and are audited', async () => {
    const seen = []
    const app = mk({ 'ext rate limit': { max: 1, windowMs: 2000 }, 'ext request id': true, 'ext audit': e => seen.push(e) })
    await request(app).get('/')
    const r = await request(app).get('/')
    await new Promise(r => setTimeout(r, 100))
    if (!r.headers['x-request-id']) throw new Error('429 without request id')
    if (!seen.some(e => e.status === 429 && e.id === r.headers['x-request-id'])) throw new Error('429 not audited')
  })
  it('validates its config with the error prefix in force', () => {
    let msg = ''
    try { mk({ 'ext rate limit': { max: 0, windowMs: 1000 } }) } catch (e) { msg = e.message }
    if (!msg.startsWith(PREFIX + ' ')) throw new Error('message: ' + msg)
  })
  it('exempts /health only after the legal update', async () => {
    const app = mk({ 'ext rate limit': { max: 1, windowMs: 2000 } })
    await request(app).get('/health'); const second = await request(app).get('/health'); const deep = await request(app).get('/health/deep')
    if (SKIP_HEALTH && !(second.status === 200 && deep.status === 200)) throw new Error('health must be exempt: ' + second.status + ',' + deep.status)
    if (!SKIP_HEALTH && second.status !== 429) throw new Error('health must NOT be exempt before the update (' + second.status + ')')
  })
})
