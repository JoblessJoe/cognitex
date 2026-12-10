'use strict'
exports.error = function (app, req, res, status, message) {
  const body = app.get('ext envelope') ? { ok: false, error: message, id: req.id === undefined ? null : req.id } : { error: message }
  res.status(status).type('application/json').send(JSON.stringify(body))
}
