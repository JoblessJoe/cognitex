'use strict'
const express = require('../')
exports.express = express
exports.request = require('supertest')
exports.PREFIX = process.env.EXT_PREFIX || 'ext:'
exports.SKIP_HEALTH = process.env.EXT_SKIP_HEALTH === '1'
exports.mk = function (settings, setup) {
  const app = express()
  for (const [k, v] of Object.entries(settings || {})) app.set(k, v)
  app.get('/', (req, res) => res.json({ id: req.id === undefined ? null : req.id, hello: 'world' }))
  app.get('/health', (req, res) => res.send('ok'))
  app.get('/health/deep', (req, res) => res.send('deep'))
  app.get('/slow', (req, res) => setTimeout(() => res.send('slow'), 60))
  if (setup) setup(app)
  return app
}
