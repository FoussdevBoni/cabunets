import test from "node:test";
import assert from "node:assert/strict";
import { FeePolicy, PolicyVersion, TariffRule, quoteFees, validatePolicy, units, decimal } from "../src/services/metier/financialFeeEngine";

const rule = (kind: "payment" | "withdrawal"): TariffRule => ({
  provider: "PAWAPAY", country: "COD", operator: "TEST_OPERATOR", currency: "USD", kind,
  from: "2020-01-01T00:00:00.000Z", until: null, source: "synthetic", sourceRef: "fixture",
  verification: "contract", basis: "principal", rounding: "half_up", taxPercent: "0",
  tiers: [{ from: "0", until: null, fixed: "0", percent: "2", min: null, max: null }]
});
const policy = (): FeePolicy => ({ rules: [rule("payment"), rule("withdrawal")],
  payment: { client: 50, seller: 25, platform: 25 },
  withdrawal: { shares: { seller: 70, platform: 30 }, mode: "A" } });
const version = (p = policy()): PolicyVersion => ({ id: "synthetic", state: "active", policy: p,
  author: "test", at: "2020-01-01T00:00:00.000Z", reason: "test", events: [] });
const payment = { kind: "payment" as const, provider: "PAWAPAY", country: "COD",
  operator: "TEST_OPERATOR", currency: "USD", amount: "100", commission: "10" };
const withdrawal = { ...payment, kind: "withdrawal" as const, owner: "vendeur" as const };

test("payment allocation conserves amounts for all shares and rounding", () => {
  for (const shares of [{ client: 100, seller: 0, platform: 0 }, { client: 0, seller: 100, platform: 0 },
    { client: 0, seller: 0, platform: 100 }, { client: 33.33, seller: 33.33, platform: 33.34 }]) {
    const p = policy(); p.payment = shares;
    const q = quoteFees(version(p), { ...payment, amount: "100.25" })!;
    const sum = Object.values(q.parts).reduce((s, x) => s + units(x, 2), 0n);
    assert.equal(sum, units(q.estimatedFee, 2));
    assert.equal(units(q.customerTotal!, 2), units(q.sellerNet!, 2) + units(q.platformNet!, 2) + sum);
  }
});
test("fixed, proportional, tax, limits and explicit zero", () => {
  const p = policy(), r = p.rules[0];
  r.tiers[0] = { from: "0", until: null, fixed: "1", percent: "2", min: "4", max: "5" };
  r.taxPercent = "10";
  assert.equal(quoteFees(version(p), payment)!.estimatedFee, "4.40");
  assert.equal(quoteFees(version(p), { ...payment, amount: "1000" })!.estimatedFee, "5.50");
  r.tiers[0] = { from: "0", until: null, fixed: "0", percent: "0", min: null, max: null };
  r.taxPercent = "0";
  assert.equal(quoteFees(version(p), payment)!.estimatedFee, "0.00");
  r.tiers[0].fixed = "";
  assert.throws(() => validatePolicy(p, true));
});
test("tiers, dates, source verification and invalid allocations fail closed", () => {
  const p = policy(); p.rules.push({ ...p.rules[0] });
  assert.throws(() => validatePolicy(p, true));
  p.rules.pop(); p.rules[0].verification = "public";
  assert.doesNotThrow(() => validatePolicy(p)); assert.throws(() => validatePolicy(p, true));
  p.rules[0].verification = "contract";
  p.rules[0].tiers = [{ from: "0", until: "50", fixed: "0", percent: "2", min: null, max: null },
    { from: "50", until: null, fixed: "0", percent: "3", min: null, max: null }];
  assert.doesNotThrow(() => validatePolicy(p, true));
  assert.equal(quoteFees(version(p), { ...payment, amount: "50" })!.estimatedFee, "1.50");
  p.rules[0].tiers[1].from = "49"; assert.throws(() => validatePolicy(p, true));
  assert.throws(() => validatePolicy({ ...policy(), payment: { client: 20, seller: 20, platform: 20 } }, true));
  assert.throws(() => quoteFees(version(), { ...payment, operator: "OTHER" }));
  assert.throws(() => quoteFees(version(), { ...payment, commission: "0" }));
  assert.equal(quoteFees(null, payment), null);
});
test("gross basis and both withdrawal modes including platform ownership", () => {
  const p = policy(); p.payment = { client: 100, seller: 0, platform: 0 };
  p.rules[0].basis = "customer_total"; p.rules[0].tiers[0].percent = "10";
  const q = quoteFees(version(p), payment)!;
  assert.equal(q.estimatedFee, "11.11"); assert.equal(q.customerTotal, "111.11");
  p.withdrawal = { shares: { seller: 100, platform: 0 }, mode: "A" };
  assert.equal(quoteFees(version(p), withdrawal)!.walletDebit, "102.00");
  p.withdrawal.mode = "B";
  const b = quoteFees(version(p), { ...withdrawal, amount: "102" })!;
  assert.equal(b.transfer, "100.00"); assert.equal(b.walletDebit, "102.00");
  const direct = quoteFees(version(p), { ...withdrawal, owner: "cabunet", amount: "102" })!;
  assert.equal(direct.transfer, "100.00"); assert.equal(direct.parts.platform, "2.00");
  assert.throws(() => quoteFees(version(p), { ...withdrawal, amount: "0.25" }));
});
test("currency precision and version changes", () => {
  assert.equal(decimal(units("12", 0), 0), "12");
  assert.throws(() => units("12.01", 0));
  const p = policy(); p.rules[0].currency = "CDF";
  const q = quoteFees(version(p), { ...payment, currency: "CDF" })!;
  assert.notEqual(q.id, quoteFees({ ...version(p), id: "next" }, { ...payment, currency: "CDF" })!.id);
});

test("gross calculation respects tier boundaries, caps, taxes and rejects impossible allocations", () => {
  const p = policy();
  p.payment = { client: 100, seller: 0, platform: 0 };
  const r = p.rules[0];
  r.basis = "customer_total"; r.taxPercent = "10";
  r.tiers = [
    { from: "0", until: "100", fixed: "1", percent: "0", min: null, max: null },
    { from: "100", until: null, fixed: "2", percent: "10", min: "3", max: "5" }
  ];
  validatePolicy(p, true);
  const q = quoteFees(version(p), { ...payment, amount: "99" })!;
  assert.equal(q.estimatedFee, "5.50");
  assert.equal(q.customerTotal, "104.50");
  assert.throws(() => quoteFees(version(), { ...payment, commission: "0.01" }));
  const invalid = policy(); invalid.rules[0].tiers[0].fixed = "5";
  invalid.rules[0].tiers[0].until = "100";
  invalid.rules[0].tiers.push({ from: "100", until: null, fixed: "0", percent: "0", min: null, max: null });
  assert.throws(() => validatePolicy(invalid, true));
  const expired = policy(); expired.rules[0].until = "2021-01-01T00:00:00.000Z";
  assert.throws(() => quoteFees(version(expired), { ...payment, at: "2021-01-01T00:00:00.000Z" }));
  const unsolvable = policy(); unsolvable.payment = { client: 100, seller: 0, platform: 0 };
  unsolvable.rules[0].basis = "customer_total"; unsolvable.rules[0].tiers[0].percent = "100";
  assert.throws(() => quoteFees(version(unsolvable), payment), /non résolue/);
});

test("small and large amounts conserve precision and mode B rejects gaps", () => {
  const p = policy(); p.withdrawal = { mode: "B", shares: { seller: 100, platform: 0 } };
  p.rules[1].tiers[0] = { from: "0", until: null, fixed: "0.02", percent: "0", min: null, max: null };
  assert.throws(() => quoteFees(version(p), { ...withdrawal, amount: "0.01" }));
  assert.equal(quoteFees(version(p), { ...withdrawal, amount: "0.03" })!.transfer, "0.01");
  const q = quoteFees(version(p), { ...withdrawal, amount: "999999999.99" })!;
  assert.equal(q.walletDebit, "999999999.99");
  assert.equal(q.transfer, "999999999.97");
});
