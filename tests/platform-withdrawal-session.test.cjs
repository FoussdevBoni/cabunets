const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm"), ts = require("typescript");
const { webcrypto } = require("node:crypto");
function setup(values = new Map()) {
  const storage = { getItem: k => values.get(k) ?? null, setItem: (k,v) => values.set(k,v), removeItem: k => values.delete(k) };
  const session = {}, compile = (file, jsx = false) => ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true }
  }).outputText;
  vm.runInNewContext(compile("src/utils/checkoutSession.ts"), { exports: session, sessionStorage: storage, crypto: webcrypto, Uint8Array });
  const slots = [], effects = [], calls = [], errors = [];
  let index = 0, first = true, send = async () => ({ success: true });
  const react = {
    useState(initial) { const i = index++; if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], v => { slots[i] = typeof v === "function" ? v(slots[i]) : v; }]; },
    useRef(initial) { const i = index++; return slots[i] || (slots[i] = { current: initial }); },
    useEffect(fn) { if (first) effects.push(fn); }
  };
  const mocks = {
    "../../../hooks/useFinancialFeeQuote": { useFinancialFeeQuote: () => ({ quote: null, loading: false, refresh() {} }) },
    react, "../../../utils/checkoutSession": session,
    "../../../hooks/retraits/useRetraits": { retraitsService: { retirerCommission: (...args) => { calls.push(args); return send(...args); } } },
    "../../../hooks/auth/useToken": { __esModule: true, default: () => ({ token: "test" }) },
    "../../../hooks/auth/useAuth": { useAuth: () => ({ user: { id: "admin-test" } }) },
    "../../../helpers/alertError": { alertError: e => errors.push(e) },
    "../../../utils/getPawapayErrors": { getPawapayError: () => "" },
    "../../ui/Modal": { __esModule: true, default: () => null }
  };
  const exports = {};
  vm.runInNewContext(compile("src/components/features/retraits/RetraitCommissionModal.tsx", true),
    { exports, require: name => mocks[name] || require(name), console });
  const props = { isOpen: true, onClose() {}, onSuccess() {}, montantDisponible: 100, devise: "USD" };
  function render() { index = 0; const tree = exports.default(props); if (first) { first = false; effects.splice(0).forEach(fn => fn()); } return tree; }
  function find(node, predicate) {
    if (!node || typeof node !== "object") return null;
    if (predicate(node)) return node;
    for (const child of [node.props?.children].flat(Infinity)) { const found = find(child, predicate); if (found) return found; }
    return null;
  }
  function change(predicate, value) { const node = find(render(), predicate); assert.ok(node); node.props.onChange({ target: { value } }); }
  function fill() {
    change(n => n.type === "input" && n.props.type === "number", "10");
    change(n => n.props?.placeholder === "+243...", "243812345678");
    change(n => n.props?.placeholder === "Nom du bénéficiaire", "Test");
  }
  function submit() { return find(render(), n => n.type === "form").props.onSubmit({ preventDefault() {} }); }
  return { storage, values, calls, errors, fill, submit, setSend: fn => send = fn };
}
test("un stockage indisponible empêche le retrait de commission", async () => {
  const app = setup(); app.fill(); app.storage.setItem = () => { throw Error("full"); };
  await app.submit(); assert.equal(app.calls.length, 0);
});
test("une réponse perdue puis une réouverture réutilisent la référence", async () => {
  const app = setup(); app.fill(); app.setSend(async () => { throw Error("offline"); });
  await app.submit(); const key = app.calls[0][2];
  const reopened = setup(app.values); reopened.fill();
  await reopened.submit(); assert.equal(reopened.calls[0][2], key);
  assert.equal(app.values.size, 0);
});
test("deux confirmations rapprochées partagent la référence de retrait", async () => {
  const app = setup(); app.fill();
  const resolves = [];
  app.setSend(() => new Promise(done => { resolves.push(done); }));
  const first = app.submit(), second = app.submit();
  assert.equal(app.calls.length, 2);
  assert.equal(app.calls[0][2], app.calls[1][2]);
  resolves.forEach(resolve => resolve({ success: false }));
  await Promise.all([first, second]);
});
