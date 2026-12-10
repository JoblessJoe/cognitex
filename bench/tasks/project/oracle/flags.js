'use strict'
exports.handle = function (app, req, res, next) {
  const flags = app.get('ext flags')
  if (!flags) return next()
  const overrides = {}
  const hdr = app.get('ext flags header') ? req.headers['x-ext-flags'] : null
  if (typeof hdr === 'string') for (const part of hdr.split(',')) { const [k, v] = part.split('='); if (k) overrides[k.trim()] = v === '1' || v === 'true' }
  req.flag = function (name) {
    if (req.extFlagsSeen && !req.extFlagsSeen.includes(name)) req.extFlagsSeen.push(name)
    if (name in overrides) return overrides[name]
    return flags[name] === true
  }
  next()
}
