const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm"), ts = require("typescript");
function setup() {
  const slots = [], effects = [], calls = [];
  let index = 0, first = true, fail = false;
  const react = {
    useState(initial) { const i = index++; if (!(i in slots)) slots[i] = initial;
      return [slots[i], v => { slots[i] = typeof v === "function" ? v(slots[i]) : v; }]; },
    useCallback: fn => fn, useEffect(fn) { if (first) effects.push(fn); }
  };
  const axios = {
    async get() { return { data: { latest: { _id: 7, values: {
      payment: { client: 10, seller: 80, platform: 10 }, withdrawal: { seller: 75, platform: 25 }
    } }, history: [] } }; },
    async put(...args) { calls.push(args); if (fail) throw { response: { data: { message: "Version modifiée" } } }; }
  };
  const mocks = { react, axios: { __esModule: true, default: axios },
    "../../../hooks/auth/useToken": { __esModule: true, default: () => ({ token: "test" }) },
    "../../../utils/api": { API_URL: "/api" },
    "../../../utils/errorDetails": { getErrorDetails: e => e } };
  const code = ts.transpileModule(fs.readFileSync("src/components/features/settings/TransactionFeeDrafts.tsx", "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, require: name => mocks[name] || require(name) });
  function render() { index = 0; const tree = exports.default(); if (first) { first = false; effects.splice(0).forEach(fn => fn()); } return tree; }
  function find(node, predicate) {
    if (!node || typeof node !== "object") return null;
    if (predicate(node)) return node;
    for (const child of [node.props?.children].flat(Infinity)) { const found = find(child, predicate); if (found) return found; }
    return null;
  }
  const button = () => find(render(), n => n.type === "button" && n.props.children === "Enregistrer le brouillon");
  return { render, button, calls, status: () => find(render(), n => n.props?.role === "status"), fail: () => fail = true };
}
test("le brouillon conserve la version attendue et signale un conflit", async () => {
  const app = setup(); app.render(); await new Promise(resolve => setImmediate(resolve));
  const save = app.button(); assert.equal(save.props.disabled, false);
  app.fail(); save.props.onClick(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.calls.length, 1);
  assert.equal(app.calls[0][1].expectedVersion, 7);
  assert.equal(app.calls[0][1].kind, "payment");
  assert.equal(app.status().props.children, "Version modifiée");
});
