'use strict'
exports.handle = function (app, req, res, next) {
  if (!app.get('ext envelope')) return next()
  const json = res.json
  res.json = function (obj) { return json.call(this, { ok: true, data: obj, id: req.id === undefined ? null : req.id }) }
  next()
}
