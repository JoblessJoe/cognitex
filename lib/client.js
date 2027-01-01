// cognitex client bundle (esbuild CJS + __ModuleLoader__ wrapper). Generated from src/client: do not edit.
window.__ModuleLoader__.load({id:"cognitex",factory:Pt=>{
var module={exports:{}},exports=module.exports,require=Pt;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/api.js
function createApi(manager, newId = () => globalThis.crypto.randomUUID()) {
  return {
    /** Newest stable update for `name`: { installed, registry, target, blocked } or null when none/not updatable. */
    async latest(name) {
      var _a;
      const answer = await manager.listVersions(name, {});
      if (!answer.ok || answer.value.status !== "listed") return null;
      const { installed, registry, versions } = answer.value;
      const stable = versions.filter((v) => !v.prerelease && v.bundle && !v.deprecated);
      if (stable.length === 0) return null;
      const usable = stable.find((v) => !v.incompatible);
      return { installed, registry, target: (_a = usable == null ? void 0 : usable.version) != null ? _a : null, newest: stable[0].version, blocked: usable === void 0 };
    },
    /** Install `version` over the installed copy. Resolves { ok, restart, message }; never throws. */
    async update(name, version, registry) {
      var _a;
      try {
        const answer = await manager.updateBundle(name, version, { registry, requestId: newId() });
        if (!answer.ok) return { ok: false, message: answer.error.message };
        const { step, result } = answer.value;
        const failed = result.application === "failed" || result.application === "cancelled";
        if (step !== "install" || failed) return { ok: false, message: `Update ${(_a = result.application) != null ? _a : "failed"} (${step})` };
        return { ok: true, restart: result.application === "restart-required" };
      } catch (e) {
        return { ok: false, message: `Update failed (${e.message})` };
      }
    }
  };
}
var init_api = __esm({
  "node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/api.js"() {
  }
});

// node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/css.js
function ensureCardStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const el2 = document.createElement("style");
  el2.id = STYLE_ID;
  el2.textContent = CSS;
  document.head.appendChild(el2);
}
var STYLE_ID, CSS;
var init_css = __esm({
  "node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/css.js"() {
    STYLE_ID = "dsuk-style";
    CSS = `
.dsuk-card { --dsuk-line: color-mix(in srgb, var(--dsw-alias-label-primary, #888) 12%, transparent);
  position: fixed; right: 16px; bottom: 16px; z-index: 9999; box-sizing: border-box; width: 348px; max-width: calc(100vw - 32px);
  max-height: min(60vh, 520px); overflow: auto; padding: 6px; border-radius: 16px; font: 13px/1.4 inherit; font-family: inherit;
  color: var(--dsw-alias-label-primary, #111); background: var(--dsw-alias-bg-base, #fff);
  border: 1px solid var(--dsuk-line); box-shadow: 0 12px 40px rgba(0,0,0,.22), 0 2px 8px rgba(0,0,0,.08);
  animation: dsuk-in 220ms cubic-bezier(.2,.8,.2,1); }
@keyframes dsuk-in { from { opacity: 0; transform: translateY(8px) scale(.98); } }
@media (prefers-reduced-motion: reduce) { .dsuk-card, .dsuk-spin, .dsuk-bar::after { animation: none !important; } }
.dsuk-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px 6px; font-weight: 600; font-size: 13px; }
.dsuk-head svg { flex: none; color: var(--dsw-alias-label-secondary, #666); }
.dsuk-count { margin-left: auto; min-width: 18px; padding: 0 6px; border-radius: 9px; text-align: center; font-size: 11.5px; font-weight: 600;
  background: var(--dsw-alias-bg-skeleton, rgba(127,127,127,.15)); color: var(--dsw-alias-label-secondary, #666); }
.dsuk-row { display: flex; flex-direction: column; gap: 8px; padding: 10px; border-radius: 12px; }
.dsuk-row + .dsuk-row { border-top: 1px solid var(--dsuk-line); border-radius: 0; }
.dsuk-main { display: flex; align-items: center; gap: 10px; min-width: 0; }
.dsuk-icon { flex: none; display: inline-flex; color: var(--dsw-alias-label-secondary, #666); }
.dsuk-ok { color: var(--dsw-alias-state-success-primary, #1a9d55); }
.dsuk-warn { color: var(--dsw-alias-state-warning-primary, #c77d0a); }
.dsuk-err { color: var(--dsw-alias-state-error-primary, #d33); }
.dsuk-text { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.dsuk-name { font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsuk-sub { font-size: 12px; color: var(--dsw-alias-label-caption, #888); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsuk-sub b { font-weight: 550; color: var(--dsw-alias-label-secondary, #666); font-variant-numeric: tabular-nums; }
.dsuk-actions { display: flex; justify-content: flex-end; gap: 6px; }
.dsuk-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 6px 12px; border-radius: 9px; border: 1px solid transparent;
  font: inherit; font-size: 12.5px; font-weight: 550; line-height: 1.2; cursor: pointer; white-space: nowrap;
  transition: background 120ms ease, opacity 120ms ease, color 120ms ease; }
.dsuk-btn:focus-visible { outline: 2px solid var(--dsw-alias-label-secondary, #666); outline-offset: 2px; }
.dsuk-btn:disabled { opacity: .4; cursor: default; }
.dsuk-primary { background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-label-primary, #111)); color: var(--dsw-alias-label-primary-inverted, var(--dsw-alias-bg-base, #fff)); }
.dsuk-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-label-primary, #111)); opacity: .88; }
.dsuk-ghost { background: transparent; color: var(--dsw-alias-label-secondary, #666); }
.dsuk-ghost:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12)); color: var(--dsw-alias-label-primary, #111); }
.dsuk-bar-actions { padding: 0 10px 8px; }
.dsuk-bar { position: relative; height: 3px; border-radius: 2px; overflow: hidden; background: var(--dsw-alias-bg-skeleton, rgba(127,127,127,.15)); }
.dsuk-bar::after { content: ''; position: absolute; inset: 0 auto 0 0; width: 38%; border-radius: 2px; background: var(--dsw-alias-label-primary, #111); opacity: .75;
  animation: dsuk-slide 1.1s ease-in-out infinite; }
@keyframes dsuk-slide { from { transform: translateX(-100%); } to { transform: translateX(270%); } }
.dsuk-spin { animation: dsuk-rot 900ms linear infinite; }
@keyframes dsuk-rot { to { transform: rotate(360deg); } }
.dsuk-note { font-size: 12px; color: var(--dsw-alias-label-secondary, #666); }
.dsuk-msg { font-size: 12px; color: var(--dsw-alias-state-error-primary, #d33); }
`;
  }
});

// node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/icons.js
function icon(name, cls = "") {
  const s = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({ width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) s.setAttribute(k, v);
  if (cls) s.setAttribute("class", cls);
  for (const d of PATHS[name]) {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d);
    s.append(p);
  }
  return s;
}
var NS, PATHS;
var init_icons = __esm({
  "node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/icons.js"() {
    NS = "http://www.w3.org/2000/svg";
    PATHS = {
      up: ["M12 19V5", "m5 12 7-7 7 7"],
      check: ["M20 6 9 17l-5-5"],
      spin: ["M21 12a9 9 0 1 1-6.2-8.55"],
      warn: ["M12 9v4", "M12 17h.01", "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"],
      restart: ["M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6"],
      error: ["M12 8v4", "M12 16h.01", "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z"]
    };
  }
});

// node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/card.js
function describe(name, r, a) {
  const later = button("Later", () => a.dismiss(name));
  switch (r.phase) {
    case "running":
      return { icon: ["spin", "", "dsuk-spin"], sub: sub("Updating\u2026"), bar: true };
    case "restarting":
      return { icon: ["spin", "", "dsuk-spin"], sub: sub("Restarting dsh\u2026"), bar: true };
    case "error":
      return { icon: ["error", "dsuk-err"], sub: sub(r.msg), foot: [later, button("Retry", () => a.update(name), "primary")] };
    case "done":
      return { icon: ["check", "dsuk-ok"], sub: sub("Updated to ", { b: r.from }, ". Reload to use it."), foot: [button("Reload", a.reload, "primary")] };
    case "restart":
      return {
        icon: ["restart", "dsuk-warn"],
        sub: sub("Updated to ", { b: r.from }, ". ", r.msg || "Restart dsh to apply it."),
        // With several waiting, one shared button in the header restarts for all of them.
        foot: a.sharedRestart ? void 0 : r.canRestart ? [button("Restart now", a.restartNow, "primary")] : [el("span", "dsuk-note", "Restart dsh yourself to apply this update.")]
      };
    default:
      if (r.blocked) return { icon: ["warn", "dsuk-warn"], sub: sub("Version ", { b: r.newest }, " needs a different dsh"), foot: [later] };
      return { icon: ["up", ""], sub: sub({ b: r.from }, " \u2192 ", { b: r.to }), foot: [later, button("Update", () => a.update(name), "primary")] };
  }
}
function buildRow(name, r, a) {
  var _a;
  const d = describe(name, r, a);
  const row2 = el("div", "dsuk-row");
  const main = el("div", "dsuk-main");
  const ic = el("span", `dsuk-icon ${(_a = d.icon[1]) != null ? _a : ""}`);
  ic.append(icon(d.icon[0], d.icon[2]));
  const title = el("span", "dsuk-name", name);
  title.title = name;
  const text = el("div", "dsuk-text");
  text.append(title, d.sub);
  main.append(ic, text);
  row2.append(main);
  if (d.bar) row2.append(el("div", "dsuk-bar"));
  if (d.foot) {
    const f = el("div", "dsuk-actions");
    f.append(...d.foot);
    row2.append(f);
  }
  return row2;
}
function headerActions(rows, a) {
  const all = [...rows.values()];
  const idle = all.filter((r) => r.phase === "idle" && !r.blocked).length;
  const restartable = all.filter((r) => r.phase === "restart");
  const out = [];
  if (idle >= 2) out.push(button("Update all", a.updateAll, "primary"));
  if (restartable.length >= 2 && restartable.every((r) => r.canRestart)) out.push(button("Restart now", a.restartNow, "primary"));
  return out;
}
function createCard() {
  let host = null;
  return {
    render({ rows, ...actions }) {
      if (rows.size === 0) {
        host == null ? void 0 : host.remove();
        host = null;
        return;
      }
      if (!host) {
        ensureCardStyles();
        host = el("div", "dsuk-card");
        host.setAttribute("role", "status");
        host.setAttribute("aria-live", "polite");
        host.dataset.dshUpdateKit = "";
        document.body.appendChild(host);
      }
      const head = el("div", "dsuk-head");
      head.append(icon("up"), el("span", "", "Plugin updates"), el("span", "dsuk-count", String(rows.size)));
      const bar = headerActions(rows, actions);
      const sharedRestart = bar.length > 0 && [...rows.values()].filter((r) => r.phase === "restart").length >= 2;
      const rowActions = { ...actions, sharedRestart };
      const toolbar = bar.length ? Object.assign(el("div", "dsuk-actions dsuk-bar-actions"), {}) : null;
      toolbar == null ? void 0 : toolbar.append(...bar);
      host.replaceChildren(head, ...toolbar ? [toolbar] : [], ...[...rows].map(([name, r]) => buildRow(name, r, rowActions)));
    },
    destroy() {
      host == null ? void 0 : host.remove();
      host = null;
    }
  };
}
var el, button, sub;
var init_card = __esm({
  "node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/card.js"() {
    init_css();
    init_icons();
    el = (tag, cls, text) => {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text !== void 0) e.textContent = text;
      return e;
    };
    button = (label, onClick, kind = "ghost") => {
      const b = el("button", `dsuk-btn dsuk-${kind}`, label);
      b.type = "button";
      b.onclick = onClick;
      return b;
    };
    sub = (...parts) => {
      const s = el("span", "dsuk-sub");
      for (const p of parts) s.append(typeof p === "string" ? p : Object.assign(el("b"), { textContent: p.b }));
      return s;
    };
  }
});

// node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/constants.js
var GLOBAL_KEY, DISMISS_KEY, FIRST_CHECK_MS, CHECK_EVERY_MS;
var init_constants = __esm({
  "node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/constants.js"() {
    GLOBAL_KEY = "__dshUpdateKit";
    DISMISS_KEY = "dshUpdateKit.dismissed";
    FIRST_CHECK_MS = 3e3;
    CHECK_EVERY_MS = 6 * 36e5;
  }
});

// node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/dismissed.js
function createDismissed(storage = globalThis.localStorage) {
  const read = () => {
    try {
      return JSON.parse(storage.getItem(DISMISS_KEY) || "{}");
    } catch {
      return {};
    }
  };
  return {
    has: (name, version) => read()[name] === version,
    add: (name, version) => {
      try {
        storage.setItem(DISMISS_KEY, JSON.stringify({ ...read(), [name]: version }));
      } catch {
      }
    }
  };
}
var init_dismissed = __esm({
  "node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/dismissed.js"() {
    init_constants();
  }
});

// node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/kit.js
function createKit({ api, restart, dismissed, view, reload = () => location.reload() }) {
  const names = /* @__PURE__ */ new Set();
  const rows = /* @__PURE__ */ new Map();
  let timer = 0;
  let dead = false;
  const render = () => {
    if (!dead) view.render({ rows, update, updateAll, dismiss, restartNow, reload });
  };
  const schedule = (ms) => {
    if (!dead) {
      clearTimeout(timer);
      timer = setTimeout(check, ms);
    }
  };
  async function checkOne(name) {
    var _a;
    const row2 = rows.get(name);
    if (row2 && row2.phase !== "idle") return;
    const found = await api.latest(name).catch(() => null);
    if (!found) return rows.delete(name);
    const shown = (_a = found.target) != null ? _a : found.newest;
    if (dismissed.has(name, shown)) return rows.delete(name);
    rows.set(name, { from: found.installed, to: found.target, newest: found.newest, registry: found.registry, blocked: found.blocked, phase: "idle" });
  }
  async function check() {
    if (dead) return;
    for (const name of [...names]) await checkOne(name);
    render();
    schedule(CHECK_EVERY_MS);
  }
  async function update(name) {
    const row2 = rows.get(name);
    if (!row2 || row2.phase === "running" || row2.blocked) return;
    Object.assign(row2, { phase: "running", msg: "" });
    render();
    const result = await api.update(name, row2.to, row2.registry);
    if (!result.ok) Object.assign(row2, { phase: "error", msg: result.message });
    else Object.assign(row2, { from: row2.to, phase: result.restart ? "restart" : "done", canRestart: result.restart && await restart.supported() });
    render();
  }
  async function updateAll() {
    for (const [name, row2] of [...rows]) if (row2.phase === "idle" && !row2.blocked) await update(name);
  }
  async function restartNow() {
    const waiting = [...rows.values()].filter((r) => r.phase === "restart");
    for (const r of waiting) Object.assign(r, { phase: "restarting", msg: "" });
    render();
    const result = await restart.run();
    if (result.ok) return reload();
    for (const r of waiting) Object.assign(r, { phase: "restart", msg: result.message });
    render();
  }
  function dismiss(name) {
    var _a;
    const row2 = rows.get(name);
    dismissed.add(name, (_a = row2.to) != null ? _a : row2.newest);
    rows.delete(name);
    render();
  }
  return {
    names,
    rows,
    check,
    render,
    add(name) {
      names.add(name);
      schedule(FIRST_CHECK_MS);
    },
    remove(name) {
      names.delete(name);
      rows.delete(name);
      render();
    },
    destroy() {
      dead = true;
      clearTimeout(timer);
      view.destroy();
    }
  };
}
var init_kit = __esm({
  "node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/kit.js"() {
    init_constants();
  }
});

// node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/restart.js
function createRestart(fetchFn = (...a) => fetch(...a), sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const info = async () => {
    try {
      const r = await fetchFn(RESTART_ROUTE, { cache: "no-store" });
      return r.ok ? await r.json() : null;
    } catch {
      return null;
    }
  };
  return {
    /** Does the host half exist and know how to restart this dsh? */
    supported: async () => {
      var _a;
      return ((_a = await info()) == null ? void 0 : _a.supported) === true;
    },
    /** Restart, then wait until a server with a different boot id answers. Resolves { ok, message? }. */
    async run() {
      var _a;
      const before = await info();
      let res;
      try {
        res = await fetchFn(RESTART_ROUTE, { method: "POST" });
      } catch (e) {
        return { ok: false, message: e.message };
      }
      if (!res.ok) return { ok: false, message: (_a = (await res.json().catch(() => ({}))).error) != null ? _a : `HTTP ${res.status}` };
      for (let i = 0; i < WAIT_TRIES; i++) {
        await sleep(1e3);
        const now = await info();
        if ((now == null ? void 0 : now.boot) && now.boot !== (before == null ? void 0 : before.boot)) return { ok: true };
      }
      return { ok: false, message: "dsh did not come back within 2 minutes" };
    }
  };
}
var RESTART_ROUTE, WAIT_TRIES;
var init_restart = __esm({
  "node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/restart.js"() {
    RESTART_ROUTE = "api/dsh-update-kit/restart";
    WAIT_TRIES = 120;
  }
});

// node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/index.js
var src_exports = {};
__export(src_exports, {
  registerUpdateNotice: () => registerUpdateNotice
});
function registerUpdateNotice(ctx, packageName) {
  var _a, _b, _c;
  const manager = (_a = ctx == null ? void 0 : ctx.remote) == null ? void 0 : _a.pluginManager;
  if (typeof document === "undefined" || !manager) return () => {
  };
  const kit = (_c = window[_b = GLOBAL_KEY]) != null ? _c : window[_b] = createKit({ api: createApi(manager), restart: createRestart(), dismissed: createDismissed(), view: createCard() });
  kit.add(packageName);
  return () => {
    kit.remove(packageName);
    if (kit.names.size === 0) {
      kit.destroy();
      delete window[GLOBAL_KEY];
    }
  };
}
var init_src = __esm({
  "node_modules/.pnpm/dsh-update-kit@0.1.1/node_modules/dsh-update-kit/src/index.js"() {
    init_api();
    init_card();
    init_constants();
    init_dismissed();
    init_kit();
    init_restart();
  }
});

// src/client/index.js
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
var React = require("react");
var { registerUpdateNotice: registerUpdateNotice2 } = (init_src(), __toCommonJS(src_exports));
var h = React.createElement;
var primitives = {};
try {
  primitives = require("@deepseek-ai/dsh-client-ui-primitives") || {};
} catch (e) {
}
var Tooltip = primitives.Tooltip || ((p) => p.children);
var useDismissOnOutsidePointer = primitives.useDismissOnOutsidePointer || (() => {
});
var useAnchoredPosition = primitives.useAnchoredPosition || (({ open, anchorRef }) => {
  const [pos, setPos] = React.useState(null);
  React.useLayoutEffect(() => {
    const el2 = anchorRef.current;
    if (!open || !el2) {
      setPos(null);
      return;
    }
    const b = el2.getBoundingClientRect();
    setPos({ left: Math.max(12, Math.min(b.left, window.innerWidth - 308)), bottom: window.innerHeight - b.top + 8 });
  }, [open]);
  return pos;
});
var createPortal = null;
try {
  createPortal = require("react-dom").createPortal;
} catch (e) {
}
var POLL_MS = 3e3;
var POLL_MS_IDLE = 15e3;
var RADIUS = 5.5;
var CIRCUMFERENCE = 2 * Math.PI * RADIUS;
var CSS2 = [
  'html[data-sc-ready] [data-composer-dock] > span:not([data-composer-stat]):not(.sc-meter):has(> button[aria-haspopup="dialog"] > svg){display:none}',
  ".sc-meter{display:inline-flex;flex:none}",
  ".sc-trigger{display:inline-flex;align-items:center;gap:6px;flex:none;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);font-variant-numeric:tabular-nums;line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap;cursor:pointer}",
  '.sc-trigger[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
  "@media (hover:hover){.sc-trigger:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}",
  ".sc-track{fill:none;stroke:var(--dsw-alias-border-l3);stroke-width:2}",
  ".sc-fill{fill:none;stroke:var(--dsw-alias-label-tertiary);stroke-width:2;stroke-linecap:round}",
  ".sc-panel{position:fixed;z-index:1100;box-sizing:border-box;width:min(296px,calc(100vw - 24px));padding:12px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary);cursor:default;max-width:var(--dsh-anchored-max-width,none);max-height:var(--dsh-anchored-max-height,none);overflow-x:hidden;overflow-y:auto}",
  ".sc-header{display:flex;align-items:center;gap:6px}",
  ".sc-figures{margin-left:auto;font-weight:500;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}",
  ".sc-percent{font-weight:500;color:var(--dsw-alias-label-primary)}",
  ".sc-headline{color:var(--dsw-alias-label-tertiary)}",
  ".sc-bar{display:flex;gap:1px;margin:10px 0 12px;height:4px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}",
  ".sc-segment{flex:none;min-width:2px;height:100%;border-radius:1px;background:var(--meter-tint,var(--dsw-alias-label-tertiary))}",
  ".sc-swatch{display:inline-block;margin-right:6px;width:8px;height:8px;border-radius:2px;background:var(--meter-tint);vertical-align:baseline}",
  ".sc-system{--meter-tint:var(--dsw-static-neutral-bluish-400)}",
  ".sc-tools{--meter-tint:rgb(167,139,250)}",
  ".sc-messages{--meter-tint:var(--dsw-static-blue-450)}",
  ".sc-others{--meter-tint:var(--dsw-alias-border-l3)}",
  ".sc-rows{margin:6px 0 0}",
  ".sc-poolbar{margin:8px 0 6px}",
  ".sc-chat dt{display:flex;align-items:center;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ".sc-chat dd{display:flex;align-items:center;gap:6px;white-space:nowrap}",
  ".sc-self dt{color:var(--dsw-alias-label-primary);font-weight:500}",
  ".sc-mini{display:inline-flex;width:36px;height:4px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}",
  ".sc-mini > span{display:block;height:100%;border-radius:999px;background:var(--meter-tint)}",
  ".sc-warn{margin-top:6px;padding:4px 6px;border-radius:var(--dsw-radius-sm);font-size:11px;line-height:16px;color:rgb(217,119,6);background:rgba(251,191,36,.12)}",
  ".sc-meter[data-tight] .sc-fill,.sc-meter[data-tight] .sc-trigger{stroke:rgb(245,158,11);color:rgb(217,119,6)}",
  ".sc-note{margin-top:6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}",
  ".sc-rule{margin:8px 0 2px;border-top:1px solid var(--dsw-alias-border-l2)}",
  ".sc-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:2px 0}",
  ".sc-row dt{color:var(--dsw-alias-label-secondary)}",
  ".sc-row dd{margin:0;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}"
].join("\n");
var ROWS = [
  { key: "systemTokens", label: "System prompt", color: "sc-system" },
  { key: "toolsTokens", label: "Tool definitions", color: "sc-tools" },
  { key: "messageTokens", label: "Messages", color: "sc-messages" }
];
function compact(n) {
  const scaled = (v) => v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
  if (n < 1e3) return String(n);
  if (n < 1e6) return scaled(n / 1e3) + "K";
  return scaled(n / 1e6) + "M";
}
var exact = (n) => Math.round(n).toLocaleString();
function row(key, label, value, color) {
  return h(
    "div",
    { key, className: "sc-row" },
    h("dt", null, color ? h("span", { className: "sc-swatch " + color, "aria-hidden": true }) : null, label),
    h("dd", null, value)
  );
}
var CHAT_TINTS = ["var(--dsw-static-blue-450)", "rgb(167,139,250)", "rgb(45,212,191)", "rgb(251,191,36)", "rgb(244,114,182)", "var(--dsw-static-neutral-bluish-400)"];
function poolView(share) {
  const chats = share.chats;
  const held = chats.reduce((sum, c) => sum + c.usedTokens, 0);
  return h(
    "div",
    { className: "sc-pool" },
    h("div", { className: "sc-rule" }),
    h(
      "div",
      { className: "sc-header" },
      h("span", { className: "sc-percent" }, "Shared pool"),
      h("span", { className: "sc-headline" }, chats.length + (chats.length === 1 ? " chat" : " chats")),
      h("span", { className: "sc-figures" }, "~" + compact(held) + " / " + compact(share.pool))
    ),
    h("div", { className: "sc-bar sc-poolbar" }, chats.map((c, i) => h("div", {
      key: i,
      className: "sc-segment",
      title: c.label,
      style: { width: 100 * c.usedTokens / share.pool + "%", "--meter-tint": CHAT_TINTS[i % CHAT_TINTS.length] }
    }))),
    h("dl", { className: "sc-rows" }, chats.map((c, i) => h(
      "div",
      { key: i, className: "sc-row sc-chat" + (c.self ? " sc-self" : "") },
      h(
        "dt",
        null,
        h("span", { className: "sc-swatch", style: { "--meter-tint": CHAT_TINTS[i % CHAT_TINTS.length] }, "aria-hidden": true }),
        (c.depth > 0 ? "\u21B3 " : "") + c.label
      ),
      h(
        "dd",
        null,
        h(
          "span",
          { className: "sc-mini", "aria-hidden": true },
          h("span", { style: { width: Math.min(100, 100 * c.usedTokens / c.contextWindow) + "%", "--meter-tint": CHAT_TINTS[i % CHAT_TINTS.length] } })
        ),
        "~" + compact(c.usedTokens) + " / " + compact(c.contextWindow)
      )
    ))),
    share.tight ? h("div", { className: "sc-warn" }, "Pool is tight: only ~" + compact(share.freeTokens) + " free for " + chats.length + " running chats. The bigger chats will compact to make room.") : null,
    h("div", { className: "sc-note" }, "Each running chat is guaranteed " + compact(share.fairShare) + "; unused room goes to whoever needs it.")
  );
}
function usePolledWindow(sessionId, open, setShare, setCompactionCount) {
  React.useEffect(() => {
    if (!sessionId) return void 0;
    let alive = true;
    let timer = null;
    const poll = () => fetch("/cognitex/window?session=" + encodeURIComponent(sessionId), { signal: AbortSignal.timeout(5e3) }).then((r) => r.json()).then((d) => {
      if (!alive) return;
      setShare(d && d.pool ? d : null);
      setCompactionCount(typeof (d == null ? void 0 : d.compactions) === "number" ? d.compactions : void 0);
    }).catch(() => {
    });
    const period = open ? POLL_MS : POLL_MS_IDLE;
    const start = () => {
      if (timer === null && !document.hidden) {
        poll();
        timer = setInterval(poll, period);
      }
    };
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      if (document.hidden) stop();
      else start();
    };
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [sessionId, open]);
}
function useCloseOnEscape(open, setOpen) {
  React.useEffect(() => {
    if (!open) return void 0;
    const onKey = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);
}
function useHideBuiltInMeter(available) {
  React.useEffect(() => {
    if (!available) return void 0;
    document.documentElement.setAttribute("data-sc-ready", "");
    return () => document.documentElement.removeAttribute("data-sc-ready");
  }, [available]);
}
function meterSegments(percent, breakdown) {
  const total = breakdown ? breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens : 0;
  return (total > 0 ? ROWS.map((r) => ({ key: r.key, color: r.color, width: percent * breakdown[r.key] / total })) : [{ key: "total", color: "", width: percent }]).filter((s) => s.width > 0);
}
function meterPanel({ panelRef, position, reading, used, window: window2, segments, breakdown, compactionCount, share }) {
  return h(
    "div",
    {
      ref: panelRef,
      className: "sc-panel",
      role: "dialog",
      "aria-label": "Context used",
      style: position || { visibility: "hidden", left: 0, top: 0 }
    },
    h(
      "div",
      { className: "sc-header" },
      h("span", { className: "sc-percent" }, reading),
      h("span", { className: "sc-headline" }, "of context used"),
      h("span", { className: "sc-figures" }, "~" + compact(used) + " / " + compact(window2))
    ),
    h("div", { className: "sc-bar" }, segments.map((s) => h("div", {
      key: s.key,
      className: "sc-segment " + s.color,
      style: { width: s.width + "%" }
    }))),
    h(
      "dl",
      { className: "sc-rows" },
      breakdown ? ROWS.map((r) => row(r.key, r.label, "~" + exact(breakdown[r.key]), r.color)) : null,
      typeof compactionCount === "number" ? row("compactions", "Compactions", exact(compactionCount)) : null,
      share ? null : h("div", { key: "rule1", className: "sc-rule" }),
      share ? null : row("used", "Used", "~" + exact(used)),
      share ? null : row("window", "Context window", exact(window2))
    ),
    share && share.chats ? poolView(share) : null
  );
}
function meterTrigger({ label, open, setOpen, percent, reading }) {
  return h(
    Tooltip,
    { label, side: "top", delayMs: 200, disabled: open, portal: true },
    h(
      "button",
      {
        type: "button",
        className: "sc-trigger",
        "aria-label": label,
        "aria-haspopup": "dialog",
        "aria-expanded": open,
        onClick: () => setOpen(!open)
      },
      h(
        "svg",
        { viewBox: "0 0 14 14", width: 14, height: 14, "aria-hidden": true },
        h("circle", { className: "sc-track", cx: 7, cy: 7, r: RADIUS }),
        h("circle", {
          className: "sc-fill",
          cx: 7,
          cy: 7,
          r: RADIUS,
          strokeDasharray: CIRCUMFERENCE * percent / 100 + " " + CIRCUMFERENCE,
          transform: "rotate(-90 7 7)"
        })
      ),
      h("span", null, reading)
    )
  );
}
function Meter(props) {
  const sessionId = props.sessionId;
  const pressure = props.useProjection ? props.useProjection("contextPressure") : void 0;
  const breakdown = props.useProjection ? props.useProjection("contextBreakdown") : void 0;
  const [share, setShare] = React.useState(null);
  const [compactionCount, setCompactionCount] = React.useState(void 0);
  const [open, setOpen] = React.useState(false);
  const rootRef = React.useRef(null);
  const panelRef = React.useRef(null);
  usePolledWindow(sessionId, open, setShare, setCompactionCount);
  const used = pressure && (pressure.projectedTokens !== void 0 ? pressure.projectedTokens : pressure.pressureTokens);
  const window2 = share ? share.contextWindow : pressure && pressure.contextWindow;
  const available = used !== void 0 && !!window2;
  const position = useAnchoredPosition({ open: open && available, anchorRef: rootRef, panelRef, side: "top", gap: 8, margin: 12 });
  useDismissOnOutsidePointer(rootRef, open && available, setOpen, panelRef);
  useCloseOnEscape(open, setOpen);
  useHideBuiltInMeter(available);
  if (!available) return null;
  const percent = Math.min(100, Math.round(used / window2 * 100));
  const reading = percent + "%";
  const label = reading + " of context used" + (share && share.tight ? " \u2014 shared pool is tight" : "");
  const segments = meterSegments(percent, breakdown);
  const panel = meterPanel({ panelRef, position, reading, used, window: window2, segments, breakdown, compactionCount, share });
  return h(
    "span",
    { ref: rootRef, className: "sc-meter", "data-tight": share && share.tight ? "" : void 0 },
    meterTrigger({ label, open, setOpen, percent, reading }),
    open ? createPortal ? createPortal(panel, document.body) : panel : null
  );
}
var NS2 = "cognitex";
var ENTRY = "tool-compact-now";
var D = { safe: 0.65, hard: 0.85, within: 0.15, step: 0.05, after: 4, minChars: 2e3, bash: 8e3, reply: 16384 };
var effective = null;
var loadEffective = (attempt) => fetch("/cognitex/window", { signal: AbortSignal.timeout(5e3) }).then((r) => r.json()).then((d) => {
  if (d && d.config) effective = d.config;
}).catch(() => {
}).then(() => {
  if (!effective && attempt < 2) setTimeout(() => loadEffective(attempt + 1), 3e3);
});
loadEffective(0);
var SCSS = `
.scs{display:flex;flex-direction:column;gap:36px;width:100%;color:var(--dsw-alias-label-primary);font-size:16px}
.scs-card{display:flex;flex-direction:column;gap:2px}
.scs-h{font-size:13px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);margin:0 0 10px 16px}
.scs-item{display:flex;gap:16px;align-items:center;justify-content:space-between;padding:16px 16px;border-radius:12px;transition:background .12s}
.scs-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.scs-item b{font-weight:500;display:block}
.scs-hint{color:var(--dsw-alias-label-tertiary);font-size:14px;line-height:1.4;display:block}
.scs-numw{display:inline-flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary);font-size:15px}
.scs-num{width:96px;font:inherit;font-variant-numeric:tabular-nums;padding:9px 12px;border-radius:10px;border:1px solid transparent;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);text-align:right}
.scs-num:hover:not(:disabled){border-color:var(--dsw-alias-border-l3)}
.scs-num:focus{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-1px}
.scs-num:disabled{opacity:.4}
.scs-sw{flex:none;width:46px;height:26px;border-radius:999px;border:0;padding:3px;cursor:pointer;background:var(--dsw-alias-border-l2);transition:background .15s}
.scs-sw[aria-checked=true]{background:var(--dsw-alias-state-business-primary)}
.scs-sw span{display:block;width:20px;height:20px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s}
.scs-sw[aria-checked=true] span{transform:translateX(20px)}
.scs-bar{position:sticky;bottom:0;display:flex;gap:12px;align-items:center;justify-content:flex-end;padding:12px 0;background:linear-gradient(transparent,var(--dsw-alias-bg-layer-1) 40%)}
.scs-btn{font:inherit;font-size:15px;border-radius:999px;padding:10px 24px;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary)}
.scs-btn.primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground)}
.scs-btn:disabled{opacity:.5}
.scs-err{color:var(--dsw-alias-state-error-primary);font-size:13px}`;
function Toggle(p) {
  return h("button", { type: "button", role: "switch", "aria-checked": !!p.on, "aria-label": p.label, className: "scs-sw", onClick: () => p.set(!p.on) }, h("span"));
}
function Row(p) {
  return h("div", { className: "scs-item" }, h("div", null, h("b", null, p.label), p.hint ? h("span", { className: "scs-hint" }, p.hint) : null), p.children);
}
function Num(p) {
  const input = h("input", {
    type: "number",
    className: "scs-num",
    value: p.value,
    min: p.min,
    max: p.max,
    step: p.step || 1,
    disabled: p.disabled,
    onChange: (e) => p.set(e.target.value === "" ? "" : Number(e.target.value))
  });
  return p.unit ? h("span", { className: "scs-numw" }, input, p.unit) : input;
}
function liveSettings(v, E) {
  return {
    auto: v.safePointRatio !== false,
    safe: Math.round((typeof v.safePointRatio === "number" ? v.safePointRatio : E.safe) * 100),
    hardOn: v.hardRatio !== false,
    hard: Math.round((typeof v.hardRatio === "number" ? v.hardRatio : E.hard) * 100),
    nudge: v.nudge !== false,
    within: Math.round((v.nudge && v.nudge.within || E.within) * 100),
    step: Math.round((v.nudge && v.nudge.step || E.step) * 100),
    mask: v.mask !== false,
    after: v.mask && v.mask.afterSteps || E.after,
    minChars: v.mask && v.mask.minChars || E.minChars,
    bashOn: v.bashMaxChars !== false,
    bash: typeof v.bashMaxChars === "number" ? v.bashMaxChars : E.bash,
    hints: v.summaryHints !== false,
    adaptive: v.adaptive !== false
  };
}
function settingOps(val, v, E) {
  const safe = val("safe") / 100;
  return [
    ["safePointRatio", val("auto") ? safe : false],
    ["hardRatio", val("hardOn") ? val("hard") / 100 : false],
    ["nudge", val("nudge") ? { threshold: val("auto") ? safe : E.nudgeThreshold !== void 0 ? E.nudgeThreshold : D.safe, within: val("within") / 100, step: val("step") / 100 } : false],
    ["mask", val("mask") ? Object.assign({}, v.mask && typeof v.mask === "object" ? v.mask : {}, { afterSteps: val("after"), minChars: val("minChars") }) : false],
    ["bashMaxChars", val("bashOn") ? val("bash") : false],
    ["summaryHints", val("hints")],
    ["adaptive", val("adaptive")]
  ].map(([k, value]) => ({ op: "set", path: [k], value }));
}
function whenToCompactSection(val, set) {
  return h(
    "section",
    { className: "scs-card" },
    h("h3", { className: "scs-h" }, "When to compact"),
    h(
      Row,
      { label: "Compact by itself", hint: "" },
      h(Toggle, { on: val("auto"), set: set("auto"), label: "Compact by itself" })
    ),
    h(
      Row,
      { label: "Threshold (% of window)", hint: "Default 65" },
      h(Num, { value: val("safe"), min: 20, max: 95, unit: "%", set: set("safe"), disabled: !val("auto") })
    ),
    h(
      Row,
      { label: "Emergency compaction", hint: "Any step, even mid-task" },
      h(Toggle, { on: val("hardOn"), set: set("hardOn"), label: "Emergency compaction" })
    ),
    h(
      Row,
      { label: "Emergency level (% of window)", hint: "Default 85" },
      h(Num, { value: val("hard"), min: 50, max: 98, unit: "%", set: set("hard"), disabled: !val("hardOn") })
    ),
    h(
      Row,
      { label: "Remind the agent", hint: "One-line note; the agent decides" },
      h(Toggle, { on: val("nudge"), set: set("nudge"), label: "Remind the agent" })
    ),
    h(
      Row,
      { label: "First reminder (% before threshold)", hint: "Default 15" },
      h(Num, { value: val("within"), min: 2, max: 50, unit: "%", set: set("within"), disabled: !val("nudge") })
    ),
    h(
      Row,
      { label: "Repeat every (%)", hint: "" },
      h(Num, { value: val("step"), min: 1, max: 25, unit: "%", set: set("step"), disabled: !val("nudge") })
    )
  );
}
function saveContextSection(val, set) {
  return h(
    "section",
    { className: "scs-card" },
    h("h3", { className: "scs-h" }, "Save context"),
    h(
      Row,
      { label: "Hide old tool output", hint: "Recallable by the agent" },
      h(Toggle, { on: val("mask"), set: set("mask"), label: "Hide old tool output" })
    ),
    h(
      Row,
      { label: "Old after (steps)", hint: "" },
      h(Num, { value: val("after"), min: 1, max: 50, unit: " steps", set: set("after"), disabled: !val("mask") })
    ),
    h(
      Row,
      { label: "Only if bigger than (characters)", hint: "" },
      h(Num, { value: val("minChars"), min: 100, step: 100, unit: " chars", set: set("minChars"), disabled: !val("mask") })
    ),
    h(
      Row,
      { label: "Cut long bash output", hint: "Full text saved to a file" },
      h(Toggle, { on: val("bashOn"), set: set("bashOn"), label: "Cut long bash output" })
    ),
    h(
      Row,
      { label: "Bash limit (characters)", hint: "" },
      h(Num, { value: val("bash"), min: 1e3, step: 500, unit: " chars", set: set("bash"), disabled: !val("bashOn") })
    )
  );
}
function summariesSection(val, set) {
  return h(
    "section",
    { className: "scs-card" },
    h("h3", { className: "scs-h" }, "Summaries"),
    h(
      Row,
      { label: "Guide the summary", hint: "" },
      h(Toggle, { on: val("hints"), set: set("hints"), label: "Guide the summary" })
    ),
    h(
      Row,
      { label: "Learn what to hide", hint: "" },
      h(Toggle, { on: val("adaptive"), set: set("adaptive"), label: "Learn what to hide" })
    )
  );
}
function saveBar({ dirty, note, busy, discard, save }) {
  return dirty || note ? h(
    "div",
    { className: "scs-bar" },
    note ? h("span", { className: note.startsWith("Not") ? "scs-err" : "scs-hint" }, note) : null,
    dirty ? h("button", { type: "button", className: "scs-btn", disabled: busy, onClick: discard }, "Discard") : null,
    dirty ? h("button", { type: "button", className: "scs-btn primary", disabled: busy, onClick: save }, "Save") : null
  ) : null;
}
function SettingsCard({ form }) {
  const snap = React.useSyncExternalStore((fn) => form.subscribe(fn), () => form.getSnapshot());
  const v = snap && snap.value || {};
  const E = effective || D;
  const live = liveSettings(v, E);
  const [draft, setDraft] = React.useState({});
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const val = (k) => k in draft ? draft[k] : live[k];
  const set = (k) => (x) => setDraft(Object.assign({}, draft, { [k]: x }));
  const dirty = Object.keys(draft).length > 0;
  const save = async () => {
    setBusy(true);
    setNote("");
    try {
      if (!await form.mutate(settingOps(val, v, E), form.getSnapshot().revision)) throw new Error("dsh refused the settings");
      setDraft({});
      setNote("Saved.");
    } catch (e) {
      setNote("Not saved: " + (e && e.message || e));
    }
    setBusy(false);
  };
  return h(
    "div",
    { className: "scs" },
    h("style", null, SCSS),
    whenToCompactSection(val, set),
    saveContextSection(val, set),
    summariesSection(val, set),
    saveBar({ dirty, note, busy, discard: () => setDraft({}), save })
  );
}
function apply(ctx) {
  ctx.effect(() => registerUpdateNotice2(ctx, "cognitex"), "cognitex: update notice");
  const style = document.createElement("style");
  style.setAttribute("data-plugin", "cognitex");
  style.textContent = CSS2;
  document.head.append(style);
  ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register(
    { name: "conversation.composer.dock", id: "cognitex-meter", order: 1e3, label: "Context" },
    (props) => h(Meter, props)
  ));
  if (ctx.configForms) {
    ctx.effect(() => {
      const form = ctx.configForms.get(ENTRY);
      const View = (p) => p.view === "summary" ? null : h(SettingsCard, { form });
      return ctx.configForms.whileServed([ENTRY], () => {
        const off = ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({ name: "plugins.bundle.config", key: NS2 }, View));
        return () => off();
      });
    }, "cognitex: settings card");
  }
}
exports.apply = apply;
exports.inject = ["slots", "configForms", "remote", "remote:pluginManager"];

return module.exports;
}});
