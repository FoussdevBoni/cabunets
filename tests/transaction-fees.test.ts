import test from "node:test";
import assert from "node:assert/strict";
import { allocateFees, validateShares, simulatePayment, simulateWithdrawal, compareFeeEvidence } from "../src/services/metier/transactionFees";

test("payment splits validate percentages and preserve cents", () => {
  for (const shares of [
    { client: 100, seller: 0, platform: 0 }, { client: 0, seller: 100, platform: 0 },
    { client: 0, seller: 0, platform: 100 }, { client: 33.33, seller: 33.33, platform: 33.34 },
  ]) {
    const parts = allocateFees("payment", 10.01, shares);
    assert.equal(Object.values(parts).reduce((s, n) => s + Math.round(n * 100), 0), 1001);
  }
  for (const shares of [
    { client: 30, seller: 20, platform: 40 }, { client: 50, seller: 30, platform: 30 },
    { client: -1, seller: 1, platform: 100 }, { client: 101, seller: 0, platform: 0 },
    { client: 0.001, seller: 0, platform: 99.999 }, { client: "100", seller: 0, platform: 0 },
  ]) assert.throws(() => validateShares("payment", shares));
  const example = simulatePayment(10000, 500, 1000, { client: 50, seller: 20, platform: 30 });
  assert.deepEqual(example, { parts: { client: 500, seller: 200, platform: 300 },
    customerTotal: 10500, sellerNet: 9300, platformAfterFees: 200 });
  assert.equal(example.customerTotal, example.sellerNet + example.platformAfterFees + 1000);
});

test("withdrawal alternatives and unknown actual fees remain explicit", () => {
  for (const shares of [{ seller: 100, platform: 0 }, { seller: 0, platform: 100 }, { seller: 70, platform: 30 }]) {
    for (const option of ["A", "B"] as const) {
      const result = simulateWithdrawal(100, 2, shares, option);
      assert.equal(Math.round((result.parts.seller + result.parts.platform) * 100), 200);
      assert.equal(Math.round((result.walletDebit - result.received) * 100), Math.round(result.parts.seller * 100));
    }
  }
  assert.deepEqual(simulateWithdrawal(100, 2, { seller: 70, platform: 30 }, "A"),
    { parts: { seller: 1.4, platform: 0.6 }, walletDebit: 101.4, received: 100 });
  assert.deepEqual(simulateWithdrawal(100, 2, { seller: 70, platform: 30 }, "B"),
    { parts: { seller: 1.4, platform: 0.6 }, walletDebit: 100, received: 98.6 });
  assert.deepEqual(compareFeeEvidence(2, null), { difference: null, reviewRequired: true });
  assert.deepEqual(compareFeeEvidence(2, 2.5), { difference: 0.5, reviewRequired: true });
  assert.deepEqual(compareFeeEvidence(0, 0), { difference: 0, reviewRequired: false });
});
