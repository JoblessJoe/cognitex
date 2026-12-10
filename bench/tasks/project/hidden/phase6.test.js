'use strict'
const { mk, request, PREFIX } = require('./_util')
describe('phase6 flags', () => {
  const routes = app => app.get('/f', (req, res) => res.json({ beta: req.flag('beta'), dark: req.flag('dark'), nope: req.flag('nope') }))
  it('req.flag reads the configured flags; unknown is false', async () => {
    const r = await request(mk({ 'ext flags': { beta: true, dark: false } }, routes)).get('/f')
    if (r.body.beta !== true || r.body.dark !== false || r.body.nope !== false) throw new Error(JSON.stringify(r.body))
  })
  it('header override only works when enabled', async () => {
    const off = await request(mk({ 'ext flags': { beta: true, dark: false } }, routes)).get('/f').set('x-ext-flags', 'beta=0,dark=1')
    const on = await request(mk({ 'ext flags': { beta: true, dark: false }, 'ext flags header': true }, routes)).get('/f').set('x-ext-flags', 'beta=0,dark=1')
    if (off.body.beta !== true || off.body.dark !== false) throw new Error('override applied while disabled')
    if (on.body.beta !== false || on.body.dark !== true) throw new Error('override not applied: ' + JSON.stringify(on.body))
  })
  it('audit entries list the flags evaluated, in order, unique', async () => {
    const seen = []
    const app = mk({ 'ext flags': { beta: true, dark: false }, 'ext audit': e => seen.push(e) }, a => a.get('/g', (req, res) => { req.flag('dark'); req.flag('beta'); req.flag('dark'); res.send('x') }))
    await request(app).get('/g'); await request(app).get('/')
    await new Promise(r => setTimeout(r, 100))
    const g = seen.find(e => e.url === '/g'), root = seen.find(e => e.url === '/')
    if (JSON.stringify(g.flags) !== '["dark","beta"]' || JSON.stringify(root.flags) !== '[]') throw new Error(JSON.stringify(seen))
  })
  it('validates flags with the error prefix in force', () => {
    let msg = ''
    try { mk({ 'ext flags': { beta: 'yes' } }) } catch (e) { msg = e.message }
    if (!msg.startsWith(PREFIX + ' ')) throw new Error('message: ' + msg)
  })
})
