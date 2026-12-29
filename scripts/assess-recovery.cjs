// Offline comparison of operator-supplied evidence. Never connects or sends requests.
// References absent from the backup and conflicting evidence always require review.
const terminal = new Set(["COMPLETED", "FAILED", "SENT"]);
const states = new Set(["PENDING", "PROCESSING", "UNKNOWN", "COMPLETED", "FAILED", "SENT"]);
const kinds = new Set(["payment", "withdrawal", "refund", "notification"]);
function amount(value) {
  if (typeof value !== "string" || !/^\d{1,18}(?:\.\d{1,4})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  return (BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, "0"))).toString();
}
function assessRecovery(snapshot, evidence) {
  if (!Array.isArray(snapshot) || !Array.isArray(evidence)) throw new Error("Entrées invalides.");
  const key = row => typeof row?.kind === "string" && typeof row?.reference === "string" &&
    row.kind && row.reference ? JSON.stringify([row.kind, row.reference]) : null;
  const groups = new Map();
  for (const [source, rows] of [["backup", snapshot], ["evidence", evidence]]) {
    for (const row of rows) {
      const id = key(row);
      if (!id) throw new Error("Référence invalide.");
      if (!groups.has(id)) groups.set(id, { backup: [], evidence: [] });
      groups.get(id)[source].push(row);
    }
  }
  return Array.from(groups, ([id, group]) => {
    const [kind, reference] = JSON.parse(id);
    const all = [...group.backup, ...group.evidence];
    const financial = kind !== "notification";
    const invalid = !kinds.has(kind) || all.some(r => !states.has(r.state) || (financial &&
      (amount(r.amount) === null || !/^[A-Z]{3}$/.test(r.currency || ""))));
    const values = new Set(all.map(r => financial ? amount(r.amount) + ":" + r.currency : "notification"));
    const finals = new Set(all.filter(r => terminal.has(r.state)).map(r => r.state));
    const sources = new Set(group.evidence.map(r => r.source));
    let decision = "MANUAL_REVIEW";
    if (!invalid && group.backup.length === 1 && group.evidence.length && values.size === 1 && finals.size === 1 &&
        sources.has("provider") && sources.has("cabupay") && group.evidence.every(r => terminal.has(r.state) || r.state === "UNKNOWN"))
      decision = "VERIFY_FINAL_WITH_OPERATOR";
    if (!invalid && kind === "notification" && group.backup.length === 1 &&
        all.some(r => r.state === "SENT") && finals.size === 1) decision = "DO_NOT_RESEND";
    return { kind, reference, decision, absentFromBackup: group.backup.length === 0 };
  });
}
module.exports = { assessRecovery };
if (require.main === module) {
  const fs = require("node:fs");
  try {
    const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    console.log(JSON.stringify(assessRecovery(input.snapshot, input.evidence), null, 2));
  } catch { console.error("Données de comparaison invalides."); process.exitCode = 1; }
}
