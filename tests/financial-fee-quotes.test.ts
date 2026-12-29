import test from "node:test";
import assert from "node:assert/strict";
import * as policies from "../src/services/metier/financialFeePolicies";
import { withdrawalFeeQuote } from "../src/services/metier/financialFeeQuotes";
import type { PolicyVersion } from "../src/services/metier/financialFeeEngine";

function fixture(mode: "A" | "B"): PolicyVersion {
  return { id: "fixture", state: "active", author: "test", reason: "test", at: "2020-01-01T00:00:00.000Z",
    events: [], policy: { payment: null, withdrawal: { mode, shares: { seller: 70, platform: 30 } },
      rules: [{ provider: "PAWAPAY", country: "COD", operator: "AIRTEL_COD", currency: "USD",
        kind: "withdrawal", from: "2020-01-01T00:00:00.000Z", until: null, source: "synthetic",
        sourceRef: "fixture", verification: "contract", basis: "principal", rounding: "half_up",
        taxPercent: "0", tiers: [{ from: "0", until: null, fixed: "2", percent: "2", min: null, max: null }] }] } };
}

test("maximum retrait respects wallet debit in both modes and for both owners", async t => {
  const active = t.mock.method(policies, "activePolicy", async () => fixture("A"));
  const input = { amount: 0, currency: "USD", correspondent: "AIRTEL_COD", available: 100 };
  const a = await withdrawalFeeQuote({ ...input, owner: "vendeur" });
  assert.equal(a.maxRetirable, 97.24);
  const platform = await withdrawalFeeQuote({ ...input, owner: "cabunet" });
  assert.equal(platform.maxRetirable, 96.08);
  active.mock.mockImplementation(async () => fixture("B"));
  const b = await withdrawalFeeQuote({ ...input, owner: "vendeur" });
  assert.equal(b.maxRetirable, 100);
  const tiny = await withdrawalFeeQuote({ ...input, available: 1, owner: "vendeur" });
  assert.equal(tiny.maxRetirable, 0);
});
