const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm"), ts = require("typescript");
const { webcrypto } = require("node:crypto");
function setup(navigator) {
  const values = new Map(), exports = {};
  const storage = { getItem: key => values.get(key) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
  const source = ts.transpileModule(fs.readFileSync("src/utils/checkoutSession.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS }
  }).outputText;
  vm.runInNewContext(source, { exports, sessionStorage: storage, crypto: webcrypto, Uint8Array, navigator });
  return { session: exports, storage, values };
}
test("une reprise conserve sa référence et refuse une modification incertaine", () => {
  const { session } = setup();
  const first = session.beginSellerWithdrawal("seller", "USD:10");
  assert.equal(first.ok, true);
  const retry = session.beginSellerWithdrawal("seller", "USD:10");
  assert.equal(retry.key, first.key); assert.equal(retry.pending, true);
  assert.equal(session.beginSellerWithdrawal("seller", "CDF:10").conflict, true);
  assert.notEqual(session.beginSellerWithdrawal("other", "USD:10").key, first.key);
  assert.equal(session.finishSellerWithdrawal("seller", "wrong"), false);
  assert.equal(session.finishSellerWithdrawal("seller", first.key), true);
  assert.equal(session.beginSellerWithdrawal("seller", "CDF:10").ok, true);
});
test("stockage corrompu ou indisponible interdit une nouvelle demande", () => {
  const { session, storage, values } = setup();
  values.set("cabunets.seller-withdrawal.v1.seller", "{broken");
  assert.equal(session.beginSellerWithdrawal("seller", "x").ok, false);
  storage.getItem = () => { throw Error("unavailable"); };
  assert.equal(session.beginSellerWithdrawal("other", "x").ok, false);
  storage.getItem = () => null;
  storage.setItem = () => { throw Error("full"); };
  assert.equal(session.beginSellerWithdrawal("other", "x").ok, false);
});
test("une commande incertaine ne peut pas être remplacée par une autre référence", () => {
  const { session, values } = setup();
  const draft = { offerId: "offer", form: { rechargePhone: "", paymentPhone: "", correspondent: "" },
    currency: "USD", attempt: { key: "original", signature: "initial", uncertain: true } };
  assert.equal(session.writeCheckoutDraft(draft), true);
  assert.equal(session.writeCheckoutDraft({ ...draft, offerId: "other" }), false);
  assert.equal(session.writeCheckoutDraft({ ...draft, attempt: { ...draft.attempt, key: "new" } }), false);
  assert.equal(session.writeCheckoutDraft({ ...draft, attempt: { ...draft.attempt, signature: "changed" } }), false);
  assert.equal(session.readCheckoutDraft("offer").attempt.key, "original");
  values.set(session.CHECKOUT_DRAFT_KEY, "{broken");
  assert.equal(session.writeCheckoutDraft(draft), false);
  assert.equal(values.get(session.CHECKOUT_DRAFT_KEY), "{broken");
});
test("deux sessions d’onglets indépendantes produisent des références distinctes", () => {
  const a = setup().session.beginSellerWithdrawal("seller", "USD:10");
  const b = setup().session.beginSellerWithdrawal("seller", "USD:10");
  assert.equal(a.ok, true); assert.equal(b.ok, true);
  assert.notEqual(a.key, b.key);
});
test("les références de commission restent liées à leur administrateur", () => {
  const { session, values } = setup();
  const a = session.beginPlatformWithdrawal("admin-a", "USD:10");
  assert.equal(a.ok, true);
  assert.equal(session.beginPlatformWithdrawal("admin-a", "CDF:10").conflict, true);
  assert.notEqual(session.beginPlatformWithdrawal("admin-b", "USD:10").key, a.key);
  values.set("cabunets.platform-withdrawal-key", "ancienne-reference");
  assert.equal(session.beginPlatformWithdrawal("admin-a", "USD:10").ok, false);
  assert.equal(values.get("cabunets.platform-withdrawal-key"), "ancienne-reference");
});
test("une demande vendeur pour un tiers reste liée à l’acteur", () => {
  const { session } = setup();
  const a = session.beginSellerWithdrawal("seller", "USD:10", "admin-a");
  const b = session.beginSellerWithdrawal("seller", "USD:10", "admin-b");
  assert.notEqual(a.key, b.key);
  assert.equal(session.beginSellerWithdrawal("seller", "USD:10", "admin-a").key, a.key);
  assert.equal(session.finishSellerWithdrawal("seller", a.key, "admin-b"), false);
});
test("un verrou partagé refuse la répétition simultanée de la même référence", async () => {
  const held = new Set();
  const navigator = { locks: { async request(name, options, run) {
    assert.equal(options.ifAvailable, true);
    if (held.has(name)) return run(null);
    held.add(name);
    try { return await run({ name }); } finally { held.delete(name); }
  } } };
  const a = setup(navigator).session, b = setup(navigator).session;
  let complete, sends = 0;
  const first = a.withFinancialAttempt("seller", "same-key", () => {
    sends++; return new Promise(resolve => complete = resolve);
  });
  await assert.rejects(b.withFinancialAttempt("seller", "same-key", async () => ++sends), /autre onglet/);
  assert.equal(await b.withFinancialAttempt("seller", "other-key", async () => ++sends), 2);
  complete("ok"); assert.equal(await first, "ok");
  assert.equal(await b.withFinancialAttempt("seller", "same-key", async () => ++sends), 3);
});
