import test from "node:test";
import assert from "node:assert/strict";
import { financialTimeline } from "../src/services/metier/financialReconciliationDates";
import { compareOperationalBalance, reconcile } from "../src/services/metier/financialReconciliationEngine";

const dec = "2026-12-30T12:00:00.000Z", jan = "2027-01-01T00:00:00.000Z";
const order = (extra: any = {}) => ({ _id: "o1", vendeurId: "s1", price: 10000, currency: "CDF",
  status: "DELIVERED", depositPaymentStatus: "COMPLETED", paymentConfirmedAt: dec, deliveredAt: jan,
  commercialSnapshot: { rate: 10, commission: 1000, sellerNet: 9000, currency: "CDF" },
  settlementSnapshot: { saleAmount: 10000, currency: "CDF", rate: 100, baseCurrency: "USD", baseAmount: 100, baseCommission: 10, baseSellerNet: 90 }, ...extra });
const data = (orders: any[], withdrawals: any[] = []) => ({ orders, withdrawals, openings: [], fees: [] });
const december = { from: "2026-12-01T00:00:00Z", to: "2027-01-01T00:00:00Z" };
const january = { from: "2027-01-01T00:00:00Z", to: "2027-02-01T00:00:00Z" };

test("payment, seller income and commission follow confirmation; delivery is separate", () => {
  const source = data([order(), order({ _id: "o2", status: "COMPLETED", deliveredAt: undefined })]);
  const a = financialTimeline(source, december), b = financialTimeline(source, january);
  assert.deepEqual(a.events.map(e => e.kind), ["payment", "seller_income", "commission", "payment", "seller_income", "commission"]);
  assert.deepEqual(b.events.map(e => e.kind), ["delivery"]);
  assert.equal(a.events[1].amount, 9000);
  assert.equal(a.events[2].amount, 1000);
  const r = reconcile({ ...source, sellers: ["s1"], setting: { baseCurrency: "USD" } }, december);
  assert.equal(r.totalsByCurrency[0].recordedPaid, 20000);
  assert.equal(r.totalsByCurrency[0].recordedCommission, 2000);
});
test("missing confirmation is excluded even when creation or delivery is known", () => {
  const result = financialTimeline(data([order({ paymentConfirmedAt: undefined, createdAt: dec })]), january);
  assert.deepEqual(result.events.map(e => e.kind), ["delivery"]);
  assert.deepEqual(result.exclusions.map(e => e.kind), ["payment", "seller_income", "commission"]);
});
test("withdrawals retain their engagement, confirmation and release dates across boundaries", () => {
  const source = data([], [
    { _id: "completed", currency: "CDF", amount: 10, status: "COMPLETED", payoutInitiationAt: dec, validatedAt: jan },
    { _id: "uncertain", currency: "CDF", amount: 20, status: "PENDING", payoutInitiationState: "unknown", payoutInitiationAt: jan },
    { _id: "awaiting-approval", currency: "CDF", amount: 25, status: "PENDING", createdAt: jan },
    { _id: "released", currency: "CDF", amount: 30, status: "REJECTED", payoutInitiationAt: dec, rejectedAt: jan },
    { _id: "undated", currency: "CDF", amount: 40, status: "COMPLETED", createdAt: jan }
  ]);
  const result = financialTimeline(source, january);
  assert.deepEqual(result.events.map(e => [e.kind, e.id]), [["withdrawal_completed", "completed"], ["reservation", "uncertain"], ["reservation_release", "released"]]);
  assert.ok(result.exclusions.some(e => e.id === "undated" && e.kind === "withdrawal_completed"));
  assert.ok(!result.exclusions.some(e => e.id === "awaiting-approval" && e.kind === "reservation"));
  assert.equal(financialTimeline(source, december).events.filter(e => e.kind === "reservation").length, 2);
});
test("independent comparison separates clamp, rounding, unexplained and missing history", () => {
  assert.equal(compareOperationalBalance(90, 90, { available: 90 }).unexplainedDifference, 0);
  assert.equal(compareOperationalBalance(90, 90, { available: 95 }).unexplainedDifference, 5);
  assert.equal(compareOperationalBalance(90, 90, { available: 85 }).unexplainedDifference, -5);
  const negative = compareOperationalBalance(-20, 0, { available: 0 }, 0);
  assert.equal(negative.displayClampDifference, 20);
  assert.equal(negative.explainedDifference, 20);
  assert.equal(negative.unexplainedDifference, 0);
  const rounded = compareOperationalBalance(1.234, 1.23, { available: 1.23 }, 1.234);
  assert.ok(Math.abs(rounded.roundingDifference! + 0.004) < 1e-9);
  assert.equal(rounded.unexplainedDifference, 0);
  const unknown = compareOperationalBalance(null, null, { available: 42, reserved: 3 });
  assert.equal(unknown.operationalAvailable, 42);
  assert.equal(unknown.unexplainedDifference, null);
  assert.equal(unknown.reliability, "historical_incomplete");
});
test("seller and platform operational discrepancies are independently detected", () => {
  const source = data([order()]);
  const report = reconcile({ ...source, sellers: ["s1"], setting: { baseCurrency: "USD" },
    operational: { s1: { available: 95, reserved: 0 }, cabunet: { available: 8, reserved: 0 } } }, {});
  assert.equal(report.sellerBalances[0].unexplainedDifference, 5);
  assert.equal(report.platformBalance?.unexplainedDifference, -2);
  assert.equal(report.issues.filter(i => i.category === "wallet_difference").length, 2);
});
