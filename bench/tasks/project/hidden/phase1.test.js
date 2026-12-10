'use strict'
const { mk, request } = require('./_util')
describe('phase1 request id', () => {
  it('is off by default', async () => {
    const r = await request(mk()).get('/')
    if (r.headers['x-request-id']) throw new Error('header must not exist when disabled')
  })
  it('generates a uuid, exposes req.id and the header', async () => {
    const r = await request(mk({ 'ext request id': true })).get('/')
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(r.headers['x-request-id'])) throw new Error('bad id ' + r.headers['x-request-id'])
    if (r.body.id !== r.headers['x-request-id']) throw new Error('req.id mismatch')
  })
  it('reuses a valid incoming id', async () => {
    const r = await request(mk({ 'ext request id': true })).get('/').set('x-request-id', 'abc-123_X')
    if (r.headers['x-request-id'] !== 'abc-123_X' || r.body.id !== 'abc-123_X') throw new Error('not reused')
  })
  it('replaces an invalid incoming id', async () => {
    const r = await request(mk({ 'ext request id': true })).get('/').set('x-request-id', 'bad id!!')
    if (r.headers['x-request-id'] === 'bad id!!' || !/^[0-9a-f-]{36}$/.test(r.headers['x-request-id'])) throw new Error('invalid id kept')
  })
  it('supports a custom header name for reading and writing', async () => {
    const r = await request(mk({ 'ext request id': true, 'ext request id header': 'x-trace' })).get('/').set('x-trace', 'trace-9')
    if (r.headers['x-trace'] !== 'trace-9' || r.headers['x-request-id']) throw new Error('custom header not honoured')
  })
})
