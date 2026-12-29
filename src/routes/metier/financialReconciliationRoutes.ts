import { Router, Request, Response } from "express";
import { authMiddleware } from "../../middlewares/authMiddleware";
import { createReconciliation, getReconciliation, ReconciliationError } from "../../services/metier/financialReconciliationService";

const router = Router();
router.use(authMiddleware, (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  // Une session d'impersonation ne donne pas accès aux rapports financiers.
  if (req.user?.role !== "admin" || req.user?.impersonatedBy) return res.status(403).json({ message: "Accès réservé aux administrateurs." });
  next();
});
const fail = (res: Response, error: unknown) => {
  if (error instanceof ReconciliationError) return res.status(error.status).json({ message: error.message });
  return res.status(503).json({ message: "Rapprochement indisponible. Vérifiez la configuration et la disponibilité de la base." });
};
router.post("/runs", async (req, res) => {
  try { return res.json(await createReconciliation(req.body)); } catch (e) { return fail(res, e); }
});
const sections = ["issues", "movements", "sellerBalances", "fees", "gatewayChecks", "financialEvents", "temporalExclusions", "historicalDecisions"] as const;
function integer(value: unknown, fallback: number, max: number) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value) || Number(value) > max) throw new ReconciliationError(400, "Pagination invalide.");
  return Number(value);
}
router.get("/runs/:id", async (req: Request, res: Response) => {
  try {
    const run = await getReconciliation(req.params.id);
    const section = req.query.section;
    if (section === undefined) {
      const { issues, movements, sellerBalances, fees, financialEvents, temporalExclusions, historicalDecisions, gateway, ...summary } = run;
      return res.json({ ...summary, gateway: { ...gateway, checks: undefined },
        counts: { issues: issues.length, movements: movements.length, sellerBalances: sellerBalances.length, fees: fees.length,
        financialEvents: financialEvents?.length || 0, temporalExclusions: temporalExclusions?.length || 0,
        historicalDecisions: historicalDecisions?.length || 0 } });
    }
    if (typeof section !== "string" || !sections.includes(section as any)) throw new ReconciliationError(400, "Section invalide.");
    const offset = integer(req.query.offset, 0, 1000000), limit = integer(req.query.limit, 50, 200);
    if (!limit) throw new ReconciliationError(400, "Limite invalide.");
    let rows: any[] = section === "gatewayChecks" ? run.gateway?.checks || [] : run[section] || [];
    if (req.query.severity !== undefined || req.query.category !== undefined) {
      if (section !== "issues" || (req.query.severity !== undefined && !["critical", "important", "incomplete", "followup"].includes(String(req.query.severity))) ||
        (req.query.category !== undefined && (typeof req.query.category !== "string" || !/^[a-z_]{1,60}$/.test(req.query.category))))
        throw new ReconciliationError(400, "Filtre invalide.");
      rows = rows.filter(r => (!req.query.severity || r.severity === req.query.severity) && (!req.query.category || r.category === req.query.category));
    }
    return res.json({ section, total: rows.length, offset, limit, rows: rows.slice(offset, offset + limit) });
  } catch (e) { return fail(res, e); }
});
router.get("/runs/:id/export", async (req, res) => {
  try {
    const run = await getReconciliation(req.params.id);
    res.setHeader("Content-Disposition", 'attachment; filename="rapprochement-' + req.params.id + '.json"');
    return res.json(run);
  } catch (e) { return fail(res, e); }
});
export default router;
