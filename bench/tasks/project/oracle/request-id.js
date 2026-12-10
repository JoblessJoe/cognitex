'use strict'
const crypto = require('node:crypto')
exports.handle = function (app, req, res, next) {
  if (!app.get('ext request id')) return next()
  const header = String(app.get('ext request id header') || 'x-request-id').toLowerCase()
  const incoming = req.headers[header]
  const id = typeof incoming === 'string' && /^[\w-]{1,64}$/.test(incoming) ? incoming : crypto.randomUUID()
  req.id = id
  res.setHeader(header, id)
  next()
}
