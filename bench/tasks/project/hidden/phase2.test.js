'use strict'
const { mk, request } = require('./_util')
describe('phase2 timing', () => {
  it('is off by default', async () => {
    const r = await request(mk()).get('/')
    if (r.headers['server-timing']) throw new Error('unexpected header')
  })
  it('adds Server-Timing total;dur=<ms> to json responses', async () => {
    const r = await request(mk({ 'ext timing': true })).get('/')
    if (!/^total;dur=\d+(\.\d+)?$/.test(r.headers['server-timing'] || '')) throw new Error('bad header ' + r.headers['server-timing'])
  })
  it('measures real time', async () => {
    const r = await request(mk({ 'ext timing': true })).get('/slow')
    const dur = Number((r.headers['server-timing'] || '').split('=')[1])
    if (!(dur >= 50)) throw new Error('dur too small: ' + dur)
  })
  it('also covers 404s from the default handler', async () => {
    const r = await request(mk({ 'ext timing': true })).get('/nope')
    if (r.status !== 404 || !r.headers['server-timing']) throw new Error('404 without timing')
  })
})
