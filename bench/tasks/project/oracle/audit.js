'use strict'
exports.handle = function (app, req, res, next) {
  const fn = app.get('ext audit')
  if (!fn) return next()
  const t0 = process.hrtime.bigint()
  req.extFlagsSeen = []
  res.on('finish', () => {
    const entry = { id: req.id === undefined ? null : req.id, method: req.method, url: req.originalUrl || req.url, status: res.statusCode, ms: Number(process.hrtime.bigint() - t0) / 1e6 }
    if (global.__EXT_PHASE >= 6) entry.flags = req.extFlagsSeen.slice()
    try { fn(entry) } catch (e) { /* an audit hook must never break a request */ }
  })
  next()
}
