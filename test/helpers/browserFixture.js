'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { load } = require('cheerio');

// Bind the shipped scripts to the controls in their actual HTML. Layout, media
// decoding and the OS credential store are outside this offline interaction test.
function browserFixture(page, { storage = new Map(), desktop, navigator = {}, fetchData, search = '', hostname = '127.0.0.1' } = {}) {
  const dir = path.join(__dirname, '../../public');
  const html = load(fs.readFileSync(path.join(dir, page + '.html'), 'utf8'));
  const wrappers = new WeakMap();
  function element(node) {
    if (node && wrappers.has(node)) return wrappers.get(node);
    const attrs = node?.attribs || {};
    const classes = new Set((attrs.class || '').split(/\s+/));
    const events = new Map();
    const children = [];
    const dataset = Object.fromEntries(Object.entries(attrs).filter(([key]) => key.startsWith('data-'))
      .map(([key, val]) => [key.slice(5).replace(/-(.)/g, (_, c) => c.toUpperCase()), val]));
    const el = {
      value: attrs.value || '', dataset, children, options: children, paused: true, style: { setProperty() {} },
      classList: { add: (...xs) => xs.forEach(x => classes.add(x)), remove: (...xs) => xs.forEach(x => classes.delete(x)),
        contains: x => classes.has(x), toggle: (x, yes) => yes ? classes.add(x) : classes.delete(x) },
      setAttribute: (k, v) => { attrs[k] = v; }, getAttribute: k => attrs[k], removeAttribute: k => { delete attrs[k]; },
      addEventListener: (type, fn) => events.set(type, [...events.get(type) || [], fn]),
      fire(type, target = el) {
        return Promise.all((events.get(type) || []).map(fn => fn({ target, preventDefault() {} })));
      },
      querySelector: selector => element(node && html(node).find(selector)[0]),
      querySelectorAll: selector => node ? Array.from(html(node).find(selector), element) : [],
      appendChild: child => children.push(child), append: (...items) => children.push(...items),
      replaceChildren: (...items) => children.splice(0, children.length, ...items),
      focus() {}, contains: child => children.includes(child), closest: () => el,
      pause() { this.paused = true; }, load() {},
      play() { this.playCalls = (this.playCalls || 0) + 1; this.paused = false; return Promise.resolve(); },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 36 }),
    };
    if (node) wrappers.set(node, el);
    return el;
  }
  const find = selector => Array.from(html(selector), element);
  const document = { ...element(), getElementById: id => find('#' + id)[0], querySelectorAll: find,
    querySelector: selector => find(selector)[0], createElement: () => element(), createElementNS: () => element(),
    createTextNode: () => element(), createDocumentFragment: () => element(), documentElement: element(), body: element() };
  const window = { ...element(), location: { search, hostname }, history: { replaceState() {} }, setTimeout() {}, clearTimeout() {},
    scrollTo() {}, requestAnimationFrame() {}, innerWidth: 1024, innerHeight: 768,
    crypto: { getRandomValues: bytes => require('node:crypto').randomFillSync(bytes) }, InputSource: require('../../public/inputSource'), inkcastDesktop: desktop };
  const localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key) };
  async function fetch(url, opts) {
    const data = await fetchData(url, opts);
    if (data instanceof Response) return data;
    return { ok: true, status: 200, json: async () => ({ success: true, data }) };
  }
  const script = page === 'index' ? 'app.js' : 'mobile.js';
  const context = vm.createContext({ window, self: window, document, localStorage, navigator, URL, URLSearchParams,
    AbortController, TextEncoder, Uint8Array, atob, btoa, fetch, console });
  const libraries = [require.resolve('../../src/services/publicModel')];
  if (page === 'index') libraries.unshift(require.resolve('tweetnacl/nacl-fast.min.js'));
  for (const file of libraries) {
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: path.basename(file) });
  }
  vm.runInContext(fs.readFileSync(path.join(dir, script), 'utf8'), context, { filename: script });
  return { window, document, id: document.getElementById, find, start: () => window.fire('DOMContentLoaded') };
}

module.exports = { browserFixture };
