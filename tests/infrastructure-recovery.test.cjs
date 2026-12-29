const { test } = require("node:test");
const assert = require("node:assert/strict");
const { assessRecovery } = require("../scripts/assess-recovery.cjs");

test("S06 reprise simulée conserve les inconnues et interdit la réémission", () => {
  const snapshot = [
    ...["payment", "withdrawal", "refund"].map(kind => ({ kind, reference: kind, state: "UNKNOWN", amount: "10.00", currency: "CDF" })),
    { kind: "notification", reference: "notice", state: "SENT" }
  ];
  const evidence = [
    ...["payment", "withdrawal", "refund"].flatMap(kind => [
      { kind, reference: kind, state: "COMPLETED", amount: "10", currency: "CDF", source: "provider" },
      { kind, reference: kind, state: "COMPLETED", amount: "10.0000", currency: "CDF", source: "cabupay" }
    ]),
    { kind: "payment", reference: "missing-after-backup", state: "COMPLETED", amount: "2", currency: "CDF", source: "provider" },
    { kind: "refund", reference: "refund", state: "FAILED", amount: "10", currency: "CDF", source: "cabunets" }
  ];
  const result = assessRecovery(snapshot, evidence);
  assert.equal(result.find(r => r.kind === "payment" && r.reference === "payment").decision, "VERIFY_FINAL_WITH_OPERATOR");
  assert.equal(result.find(r => r.kind === "withdrawal").decision, "VERIFY_FINAL_WITH_OPERATOR");
  assert.equal(result.find(r => r.kind === "refund").decision, "MANUAL_REVIEW");
  assert.equal(result.find(r => r.reference === "notice").decision, "DO_NOT_RESEND");
  assert.deepEqual(result.find(r => r.reference === "missing-after-backup"),
    { kind: "payment", reference: "missing-after-backup", decision: "MANUAL_REVIEW", absentFromBackup: true });
});
