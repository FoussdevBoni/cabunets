import test from "node:test";
import assert from "node:assert/strict";
import { planRefundSeries } from "../src/services/metier/refundSeriesPlan";
import { refundFunding } from "../src/services/metier/refundAllocation";

test("Planification des remboursements partiels", () => {
  const base = { currency: "USD", paid: "100", requested: "33.33", sellerBase: "90", platformBase: "10",
    entries: [] as Parameters<typeof planRefundSeries>[0]["entries"] };
  assert.deepEqual(planRefundSeries(base), { completed: "0.00", remaining: "66.67",
    sellerBase: "30.00", platformBase: "3.33", final: false });
  const entries = [{ reference: "one", amount: "33.33", state: "COMPLETED" as const }];
  const last = planRefundSeries({ ...base, requested: "66.67", entries });
  assert.deepEqual(last, { completed: "33.33", remaining: "0.00", sellerBase: "60.00", platformBase: "6.67", final: true });
  assert.throws(() => planRefundSeries({ ...base, requested: "66.68", entries }), /supérieur/);
  for (const state of ["APPROVED", "PROCESSING", "UNKNOWN", "REVIEW"] as const)
    assert.throws(() => planRefundSeries({ ...base, entries: [{ ...entries[0], state }] }), /engagé/);
  assert.throws(() => planRefundSeries({ ...base, entries: [...entries, ...entries] }), /répétée/);
  assert.equal(planRefundSeries({ ...base, entries: [{ ...entries[0], state: "FAILED" }] }).completed, "0.00");
});

test("Financement explicite des déficits", () => {
  assert.throws(() => refundFunding(90, 10, 5, 30, 100, "block"), /vendeur/);
  assert.throws(() => refundFunding(90, 10, 5, 30, 74, "platform_loss"), /plateforme/);
  assert.deepEqual(refundFunding(90, 10, 5, 30, 75, "platform_loss"),
    { sellerReserve: 30, platformReserve: 75, deficit: 60, debt: 0 });
  assert.deepEqual(refundFunding(90, 10, 5, 30, 75, "platform_advance"),
    { sellerReserve: 30, platformReserve: 75, deficit: 60, debt: 60 });
});
