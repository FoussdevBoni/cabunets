import test from "node:test";
import assert from "node:assert/strict";
import { reconcile } from "../src/services/metier/financialReconciliationEngine";
import { compareCabupay, validateScope } from "../src/services/metier/financialReconciliationService";

const setting = { baseCurrency: "USD", commissionRate: 10, exchangeRates: [{ currency: "CDF", rate: 100, isActive: true }] };
const order = (extra: any = {}) => ({ _id: "o1", vendeurId: "s1", price: 10000, currency: "CDF", status: "COMPLETED",
  depositId: "11111111-1111-4111-8111-111111111111", depositPaymentStatus: "COMPLETED",
  commercialSnapshot: { rate: 10, commission: 1000, sellerNet: 9000, currency: "CDF" },
  settlementSnapshot: { saleAmount: 10000, currency: "CDF", rate: 100, baseCurrency: "USD", baseAmount: 100, baseCommission: 10, baseSellerNet: 90 }, ...extra });
const withdrawal = (extra: any = {}) => ({ _id: "w1", vendeurId: "s1", type: "vendeur", amount: 2000, currency: "CDF",
  status: "PENDING", payoutInitiationState: "unknown", financialSnapshot: { amount: 2000, currency: "CDF", rate: 100, baseCurrency: "USD", baseAmount: 20 }, ...extra });
const run = (orders: any[] = [order()], withdrawals: any[] = [], openings: any[] = [], scope: any = {}) =>
  reconcile({ orders, withdrawals, openings, sellers: ["s1"], fees: [], setting }, scope);
const categories = (r: ReturnType<typeof run>) => r.issues.map(i => i.category);

test("paid then delivered counts once; recorded rates survive later changes", () => {
  const r = run([order({ status: "DELIVERED" })]);
  assert.equal(r.sellerBalances[0].available, 90);
  assert.equal(r.platformBalance?.available, 10);
  assert.equal(r.totalsByCurrency[0].eligibleSales, 10000);
  const changed = reconcile({ orders: [order()], withdrawals: [], openings: [], sellers: ["s1"],
    fees: [], setting: { ...setting, commissionRate: 30, exchangeRates: [{ currency: "CDF", rate: 200, isActive: true }] } }, {});
  assert.equal(changed.sellerBalances[0].available, 90);
  assert.deepEqual(categories(r), []);
});
test("unpaid, missing proof, duplicate reference, incorrect commission and reversal", () => {
  const r = run([order({ depositId: null }), order({ _id: "o2" }), order({ _id: "o3" }),
    order({ _id: "o4", status: "PENDING", depositPaymentStatus: "PENDING" }),
    order({ _id: "o5", status: "REFUNDED" }),
    order({ _id: "o6", commercialSnapshot: { rate: 10, commission: 2000, sellerNet: 8000, currency: "CDF" } })]);
  for (const c of ["payment_evidence_missing", "duplicate_reference", "reversal_review", "commission_mismatch"]) assert.ok(categories(r).includes(c), c);
  assert.equal(r.movements.filter(m => m.status === "PENDING")[0].confidence, "not_eligible");
});
test("reservations, completed withdrawals and negative balances", () => {
  const r = run([order()], [withdrawal(), withdrawal({ _id: "w2", status: "COMPLETED", amount: 10000,
    financialSnapshot: { amount: 10000, currency: "CDF", rate: 100, baseCurrency: "USD", baseAmount: 100 } }),
    withdrawal({ _id: "w3", status: "PENDING", payoutInitiationState: undefined }),
    withdrawal({ _id: "w4", status: "REJECTED", payoutInitiationState: "unknown" })]);
  assert.equal(r.sellerBalances[0].reserved, 20);
  assert.equal(r.sellerBalances[0].available, -30);
  assert.equal(r.sellerBalances[0].modeledWallet, 0);
  for (const c of ["negative_balance", "uncertain_reserved", "possible_early_release", "withdrawal_evidence_missing"]) assert.ok(categories(r).includes(c));
});
test("parallel reservations are summed; duplicate payout and contradictory results are flagged", () => {
  const r = run([order()], [withdrawal({ payoutId: "p" }), withdrawal({ _id: "w2", payoutId: "p" }),
    withdrawal({ _id: "w3", status: "COMPLETED", reconciliation: { lastVerifiedAt: new Date(), gatewayStatus: "FAILED" } })]);
  assert.equal(r.sellerBalances[0].reserved, 40);
  assert.ok(categories(r).includes("duplicate_reference"));
  assert.ok(categories(r).includes("withdrawal_status_conflict"));
});
test("opening replaces a sale; historical uncertainty never becomes a confirmed balance", () => {
  const opening = { orderId: "o1", vendeurId: "s1", currency: "CDF", commission: 1000, sellerNet: 9000,
    baseCurrency: "USD", baseAmount: 100, baseCommission: 10, baseSellerNet: 90 };
  const r = run([order(), order({ _id: "new", depositId: null })], [], [opening]);
  assert.equal(r.sellerBalances[0].opening, 90);
  assert.equal(r.sellerBalances[0].sales, 90);
  assert.equal(r.sellerBalances[0].available, 180);
  const legacy = run([order({ commercialSnapshot: undefined, settlementSnapshot: undefined })], [withdrawal({ financialSnapshot: undefined })]);
  assert.equal(legacy.sellerBalances[0].available, null);
  assert.ok(categories(legacy).includes("commercial_history_missing"));
  assert.ok(categories(legacy).includes("withdrawal_snapshot_missing"));
});
test("legacy sales remain modeled without automatic suspension in either mode", () => {
  const previous = process.env.HISTORICAL_FINANCE_ENABLED;
  try {
    const input = { orders: [order({ commercialSnapshot: undefined, settlementSnapshot: undefined })],
      withdrawals: [], openings: [], sellers: ["s1"], fees: [], setting };
    for (const flag of ["false", "true"]) {
      process.env.HISTORICAL_FINANCE_ENABLED = flag;
      const normal = reconcile(input, {}).sellerBalances[0];
      assert.equal(normal.historicalBlocked, false);
      assert.equal(normal.modeledWallet, 90);
      const held = reconcile({ ...input, historical: [{ _id: "hold1", owner: "vendeur:s1", kind: "hold" }] }, {}).sellerBalances[0];
      assert.equal(held.historicalBlocked, true);
      assert.equal(held.modeledWallet, 0);
    }
  } finally {
    if (previous === undefined) delete process.env.HISTORICAL_FINANCE_ENABLED;
    else process.env.HISTORICAL_FINANCE_ENABLED = previous;
  }
});
test("currencies remain separate, unknown rates and rounding are visible", () => {
  const usd = order({ _id: "usd", currency: "USD", price: 1.05, depositId: null,
    commercialSnapshot: { rate: 10, commission: 0.11, sellerNet: 0.94, currency: "USD" },
    settlementSnapshot: { saleAmount: 1.05, currency: "USD", rate: 1, baseCurrency: "USD", baseAmount: 1.05, baseCommission: 0.11, baseSellerNet: 0.94 } });
  const r = run([order(), usd, order({ _id: "unknown", currency: "XOF", commercialSnapshot: undefined, settlementSnapshot: undefined })]);
  assert.deepEqual(r.totalsByCurrency.map(x => x.currency).sort(), ["CDF", "USD", "XOF"]);
  assert.equal(r.sellerBalances[0].available, null);
  assert.equal(r.movements.find(m => m.id === "usd").baseAmount, 1.05);
});
test("period uses financial dates, excludes unknown dates, suppresses historical balances", () => {
  const r = run([order({ paymentConfirmedAt: new Date("2026-01-15T00:00:00Z") }), order({ _id: "undated", deliveredAt: new Date("2026-01-15T00:00:00Z") })],
    [withdrawal({ createdAt: new Date("2025-12-01"), status: "COMPLETED", validatedAt: new Date("2026-01-20") }),
      withdrawal({ _id: "later", status: "COMPLETED", validatedAt: new Date("2026-02-01") }),
      withdrawal({ _id: "reserved", payoutInitiationAt: new Date("2025-12-01") })],
    [], { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" });
  assert.deepEqual(r.movements.map(m => m.id), ["o1", "w1"]);
  assert.deepEqual(r.sellerBalances, []);
  assert.equal(r.platformBalance, null);
});
test("scope rejects unsafe input and incomplete balance requests", () => {
  for (const x of [{ seller: { $ne: null } }, { category: "bad" }, { from: "yesterday" }, { category: "balances", currency: "USD" },
    { from: "2026-02-01T00:00:00Z", to: "2026-01-01T00:00:00Z" }, { compareGateway: "true" }])
    assert.throws(() => validateScope(x));
});
test("cached gateway comparison handles identity, amount, currency, uncertainty and outage", async () => {
  const r = run([order(), order({ _id: "o2", depositId: "22222222-2222-4222-8222-222222222222" }),
    order({ _id: "o3", depositId: "33333333-3333-4333-8333-333333333333" }),
    order({ _id: "o4", depositId: "44444444-4444-4444-8444-444444444444" })]);
  let n = 0;
  const result = await compareCabupay(r, async (_kind, reference) => {
    n++;
    if (n === 4) throw Error("offline");
    return { success: true, data: { depositId: reference, clientReference: n === 3 ? "wrong" : n === 2 ? "o2" : "o1",
      amount: n === 2 ? "999" : "10000", currency: n === 2 ? "USD" : "CDF", status: n === 2 ? "PENDING" : "COMPLETED" } };
  });
  assert.equal(result.checked, 4);
  for (const c of ["gateway_amount_currency", "gateway_uncertain", "gateway_identity_mismatch", "gateway_unavailable"]) assert.ok(categories(r).includes(c));
});
test("fees are separate, confirmed evidence supersedes estimates without debiting platform", () => {
  const fee = (level: string, totals: any[]) => ({ kind: "deposit", transactionId: "d", state: "completed", payload: { level, totals } });
  const r = reconcile({ orders: [order()], withdrawals: [], openings: [], sellers: ["s1"], setting,
    fees: [fee("estimated", [{ currency: "USD", amount: "2" }]), fee("confirmed", [{ currency: "USD", amount: "3" }])] }, {});
  assert.equal(r.fees[0].level, "confirmed");
  assert.equal(r.fees[0].amount, "3");
  assert.equal(r.platformBalance?.available, 10);
});
test("missing gateway reference and malformed financial values remain explicit", async () => {
  const r = run([order(), order({ _id: "bad", depositId: null,
    settlementSnapshot: { saleAmount: 10000, currency: "CDF", rate: 1e-300, baseCurrency: "USD", baseAmount: 100, baseCommission: 10, baseSellerNet: 90 } })]);
  assert.equal(r.sellerBalances[0].available, null);
  await compareCabupay(r, async () => null);
  assert.ok(categories(r).includes("gateway_reference_not_found"));
});
