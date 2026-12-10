'use strict'
const { mk, PREFIX } = require('./_util')
describe('phase7 report', () => {
  it('reports the prefix in force and the exempt paths', () => {
    const rep = mk().extReport()
    if (rep.errorPrefix !== PREFIX) throw new Error('errorPrefix ' + rep.errorPrefix)
    if (JSON.stringify(rep.features.rateLimit.skip) !== '["/health"]') throw new Error('skip ' + JSON.stringify(rep.features.rateLimit.skip))
  })
  it('reflects enabled features and their settings', () => {
    const rep = mk({ 'ext request id': true, 'ext request id header': 'X-Trace', 'ext timing': true, 'ext audit': () => {}, 'ext rate limit': { max: 5, windowMs: 100 }, 'ext envelope': true, 'ext flags': { a: true, b: false }, 'ext flags header': true }).extReport()
    const f = rep.features
    const want = { requestId: { enabled: true, header: 'x-trace' }, timing: { enabled: true }, audit: { enabled: true }, rateLimit: { enabled: true, max: 5, windowMs: 100, skip: ['/health'] }, envelope: { enabled: true }, flags: { enabled: true, names: ['a', 'b'], header: true } }
    if (JSON.stringify(f) !== JSON.stringify(want)) throw new Error(JSON.stringify(f))
  })
  it('reports disabled features with nulls', () => {
    const f = mk().extReport().features
    const want = { requestId: { enabled: false, header: 'x-request-id' }, timing: { enabled: false }, audit: { enabled: false }, rateLimit: { enabled: false, max: null, windowMs: null, skip: ['/health'] }, envelope: { enabled: false }, flags: { enabled: false, names: [], header: false } }
    if (JSON.stringify(f) !== JSON.stringify(want)) throw new Error(JSON.stringify(f))
  })
})
