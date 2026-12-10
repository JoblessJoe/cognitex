'use strict'
exports.handle = function (app, req, res, next) {
  if (!app.get('ext timing')) return next()
  const t0 = process.hrtime.bigint()
  const writeHead = res.writeHead
  res.writeHead = function () {
    if (!res.headersSent && !res.getHeader('server-timing')) res.setHeader('server-timing', 'total;dur=' + (Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1))
    return writeHead.apply(this, arguments)
  }
  next()
}
